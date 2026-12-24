import { spawnSync, type SpawnSyncReturns } from "node:child_process";
import { numberSettingOrDefault } from "../settings-check";
import { lstatSync, realpathSync, statSync } from "node:fs";
import { resolveTrustedPath } from "./trusted-path";

/**
 * B2 OS-isolation account eligibility (design: docs/plans/2026-07-03-b2-run-as-user-broker.md
 * §2; B1 §2.1). A DeckTerm user may only be mapped to a unix account that positively passes
 * EVERY rule below. The rules are expressed over NUMERIC uid/gids — never group names alone —
 * so a renamed group can't slip past (Codex #2).
 *
 * The module is split into a PURE decision core (`evaluateOsAccountEligibility`, a fully
 * testable matrix over already-gathered facts) and a SYSTEM probe (`gatherOsAccountFacts`,
 * which shells out to `getent`/stat). The same policy is enforced in three independent places
 * (Codex #2): app mapping-time, app use-time re-probe, and the root broker on every call — this
 * module is the app-side half; the broker re-implements the identical checks in Python.
 */

export type OsAccountFacts = {
  /** Did the account resolve at all (getpwnam succeeded). */
  exists: boolean;
  username: string;
  uid: number;
  /** Primary gid. */
  gid: number;
  loginShell: string;
  /** The account's passwd home directory (used by B4-S6 default-root provisioning). */
  home: string;
  /** All group gids (primary + supplementary), numeric. */
  groupGids: number[];
  /**
   * True if the account can write ANY DeckTerm-protected path (state dir, repo/config,
   * broker binary, /etc/deckterm, sudoers drop-in). Derived by ownership/mode inspection —
   * NOT an access(2) probe as the service account (Codex #2). Fail-closed: if writeability
   * cannot be positively disproven, this is true.
   */
  canWriteProtectedPath: boolean;
};

export type EligibilityPolicy = {
  /** Floor for a mappable uid (default 1000). */
  minUid: number;
  /** gid of the required opt-in group (`deckterm-users`); must be a group member. */
  requiredGroupGid: number;
  /** The DeckTerm service account's uid — never mappable. */
  serviceUid: number;
  /** The service account's primary gid — no mapped account may have it as a group. */
  servicePrimaryGid: number;
  /** gids that make an account privileged: root(0), sudo, wheel, admin, + configured. */
  privilegedGids: number[];
  /** Login shells that mean "no interactive login" — reject them. */
  nologinShells: string[];
};

export type EligibilityReason =
  | "account_missing"
  | "uid_zero"
  | "uid_below_min"
  | "gid_zero"
  | "is_service_account"
  | "service_group_member"
  | "nologin_shell"
  | "missing_required_group"
  | "privileged_group_member"
  | "protected_path_writable";

export type EligibilityResult =
  { ok: true } | { ok: false; reason: EligibilityReason };

/**
 * Pure eligibility matrix. Every rule must hold; the FIRST failing rule's reason is returned
 * (order chosen so the most security-load-bearing checks surface first). No I/O — feed it
 * facts from `gatherOsAccountFacts` (app) or the equivalent Python probe (broker).
 */
export function evaluateOsAccountEligibility(
  facts: OsAccountFacts,
  policy: EligibilityPolicy,
): EligibilityResult {
  if (!facts.exists) return { ok: false, reason: "account_missing" };
  if (facts.uid === 0) return { ok: false, reason: "uid_zero" };
  if (facts.uid < policy.minUid) return { ok: false, reason: "uid_below_min" };
  if (facts.gid === 0) return { ok: false, reason: "gid_zero" };

  if (facts.uid === policy.serviceUid) {
    return { ok: false, reason: "is_service_account" };
  }
  // The service account's primary group must not appear anywhere in the target's group set —
  // otherwise the mapped user shares the service account's group-readable/writable surface.
  if (facts.groupGids.includes(policy.servicePrimaryGid)) {
    return { ok: false, reason: "service_group_member" };
  }

  const shell = facts.loginShell.trim();
  if (!shell || policy.nologinShells.some((s) => shell.endsWith(s))) {
    return { ok: false, reason: "nologin_shell" };
  }

  if (!facts.groupGids.includes(policy.requiredGroupGid)) {
    return { ok: false, reason: "missing_required_group" };
  }

  if (facts.groupGids.some((g) => policy.privilegedGids.includes(g))) {
    return { ok: false, reason: "privileged_group_member" };
  }

  if (facts.canWriteProtectedPath) {
    return { ok: false, reason: "protected_path_writable" };
  }

  return { ok: true };
}

// ---------------------------------------------------------------------------
// System probe (impure) — kept out of the pure core so the matrix is testable
// without root or real accounts.
// ---------------------------------------------------------------------------

/**
 * A lookup of the system's account database has three answers: the account
 * (or group) is there, it is not there, or it could not be checked. The
 * functions below return the entry for the first, null for the second, and
 * throw this error for the third, so that no caller can read a lookup that
 * failed as an account that is gone: whoever does not catch it changes
 * nothing. The message names the program and what went wrong, never the
 * account.
 *
 * What counts as which answer (getent of glibc 2.39 and id of coreutils 9.4,
 * their manual pages and a trial with names that do not exist):
 * - `getent passwd|group <name>` exits 0 and prints the entry when it is
 *   there, and exits 2 without output when the key was not found (spaces and
 *   line ends alone count as no output). 1 (missing
 *   arguments or unknown database) and 3 (no enumeration) say nothing about
 *   the account.
 * - `id -G <name>` exits 0 and prints the group ids. It exits 1 for a name
 *   that does not exist and for every other error alike, so its failure never
 *   means "no groups"; it is asked only after getent found the account.
 * - Each of the three prints exactly one line; an answer of several lines is
 *   not an entry.
 * - Everything else could not be checked: a program that could not be
 *   started, was ended by a signal or by the time limit, exited with another
 *   status or printed something that is not an entry.
 *
 * One limit stays: a directory service that is down in a way that makes
 * getent itself answer "not found" (or id print fewer groups with exit 0)
 * cannot be told from an account that is gone or changed.
 */
export class OsAccountUncheckedError extends Error {
  constructor(detail: string) {
    super(detail);
    this.name = "OsAccountUncheckedError";
  }
}

/**
 * How long one lookup may take. A lookup normally answers within
 * milliseconds, and one that asks a directory server over the network within
 * a second or so. The call blocks the whole server while it waits, so the
 * limit is kept to a few seconds; a slow directory usually has the answer
 * ready when the person tries again. The first lookup that fails ends the
 * check, so one check waits for this limit at most once.
 */
const OS_LOOKUP_TIMEOUT_MS = 3000;

/**
 * A lookup that ran into the time limit is not started again for this long.
 * It blocked the whole server while it waited, and an open page asks again
 * every few seconds, so without this pause one hanging directory would hold
 * up everybody. It is kept per program and arguments: an account from the
 * local files still answers while the directory hangs. Only a time-out is
 * remembered. A lookup that failed at once costs nothing to repeat, and an
 * answer is never kept, because every request must check the live account.
 * All it can do is refuse a person for up to ten seconds longer than the
 * directory was silent.
 */
const OS_LOOKUP_PAUSE_MS = 10_000;

/** The lookups that ran into the time limit, each with the moment from which
 *  it may be started again. */
const pausedLookups = new Map<string, number>();
// Monotonic, so a change of the system's clock never makes a pause longer.
const monotonicClock = () => performance.now();
let lookupClock: () => number = monotonicClock;

/** Tests move the clock of the pause; without an argument the real one is
 *  back. Either way every pause is forgotten. */
export function setOsLookupClockForTests(now?: () => number): void {
  pausedLookups.clear();
  lookupClock = now ?? monotonicClock;
}

function pauseLookup(key: string): void {
  const now = lookupClock();
  for (const [other, until] of pausedLookups) {
    if (until <= now) pausedLookups.delete(other);
  }
  pausedLookups.set(key, now + OS_LOOKUP_PAUSE_MS);
}

function runLookup(
  program: "getent" | "id",
  args: [string, string],
): { status: number; stdout: string; unchecked: (what: string) => Error } {
  const unchecked = (what: string) =>
    new OsAccountUncheckedError(`${program} ${args[0]}: ${what}`);
  const key = JSON.stringify([program, ...args]);
  if (lookupClock() < (pausedLookups.get(key) ?? -Infinity)) {
    throw unchecked(
      `not started again yet, it gave no answer in the last ${OS_LOOKUP_PAUSE_MS / 1000} seconds`,
    );
  }
  let res: SpawnSyncReturns<string>;
  try {
    res = spawnSync(program, args, {
      encoding: "utf8",
      timeout: OS_LOOKUP_TIMEOUT_MS,
      // A lookup stuck in a directory client may not react to SIGTERM.
      killSignal: "SIGKILL",
    });
  } catch {
    throw unchecked("could not be started");
  }
  if (res.error) {
    const code = (res.error as NodeJS.ErrnoException).code;
    if (code === "ETIMEDOUT") {
      pauseLookup(key);
      throw unchecked(`no answer within ${OS_LOOKUP_TIMEOUT_MS} ms`);
    }
    throw unchecked(`could not be run (${code ?? "unknown error"})`);
  }
  if (res.status === null) {
    throw unchecked(`ended by ${res.signal ?? "a signal"}`);
  }
  return { status: res.status, stdout: res.stdout ?? "", unchecked };
}

const NUMERIC_ID = /^\d+$/;

/** The one line a lookup that worked prints, or null when it printed none or
 *  several. */
function onlyLine(stdout: string): string | null {
  const line = stdout.replace(/\n$/, "");
  return line.trim() === "" || line.includes("\n") ? null : line.trim();
}

/** One entry of a getent database, split at its colons; null when getent says
 *  that the key is not there. */
function getentEntry(
  database: "passwd" | "group",
  key: string,
  fields: number,
  numeric: number[],
): string[] | null {
  // getent, not /etc/passwd parsing, so NSS-backed accounts (LDAP/SSSD) resolve too.
  const { status, stdout, unchecked } = runLookup("getent", [database, key]);
  if (status === 2 && stdout.trim() === "") return null;
  if (status !== 0) throw unchecked(`exit status ${status}`);
  const parts = onlyLine(stdout)?.split(":");
  if (
    !parts ||
    parts.length < fields ||
    numeric.some((index) => !NUMERIC_ID.test(parts[index]!))
  ) {
    throw unchecked("unreadable output");
  }
  return parts;
}

function getentPasswd(username: string): {
  uid: number;
  gid: number;
  shell: string;
  home: string;
} | null {
  // name:passwd:uid:gid:gecos:home:shell
  const parts = getentEntry("passwd", username, 7, [2, 3]);
  if (!parts) return null;
  return {
    uid: Number(parts[2]),
    gid: Number(parts[3]),
    home: parts[5] ?? "",
    shell: parts[6] ?? "",
  };
}

/** The account's home folder from its passwd entry alone, for a caller that
 *  needs nothing about its groups; null when the account is not there or its
 *  entry names no home. Throws OsAccountUncheckedError when that could not be
 *  checked. */
export function lookupOsAccountHome(username: string): string | null {
  return getentPasswd(username)?.home || null;
}

/** Resolve a group NAME to its numeric gid via getent; null if it doesn't
 *  exist. Throws OsAccountUncheckedError when that could not be checked. */
export function resolveGroupGid(groupName: string): number | null {
  // name:passwd:gid:members
  const parts = getentEntry("group", groupName, 4, [2]);
  return parts ? Number(parts[2]) : null;
}

/** Asked only for an account getent has just found, so a failure is "could
 *  not be checked", never "no groups". */
function memberGroupGids(username: string, primaryGid: number): number[] {
  // `id -G` prints all group ids (primary + supplementary) space-separated.
  const { status, stdout, unchecked } = runLookup("id", ["-G", username]);
  if (status !== 0) throw unchecked(`exit status ${status}`);
  const tokens = onlyLine(stdout)?.split(/\s+/);
  if (!tokens || tokens.some((token) => !NUMERIC_ID.test(token))) {
    throw unchecked("unreadable output");
  }
  return [...new Set([primaryGid, ...tokens.map(Number)])];
}

/**
 * True if `account` (uid/gids) can write `path`, derived from ownership+mode (Codex #2): the
 * account is the owner with an owner-write bit, OR is in the owning group with a group-write
 * bit, OR the path is world-writable. Fail-closed: if the path can't be stat'd we return TRUE
 * for a path that EXISTS but errored; a genuinely-absent path is not writable-through-here.
 */
function accountCanWritePath(
  path: string,
  uid: number,
  groupGids: number[],
): boolean {
  let st;
  try {
    st = statSync(path);
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code;
    // ENOENT ⇒ the protected path isn't present on this host ⇒ not a write surface.
    if (code === "ENOENT") return false;
    // EACCES/EPERM ⇒ the SERVICE account itself cannot even traverse to the
    // path — it lives in a root-restricted subtree (e.g. /etc/sudoers.d, 0750
    // root:root). An unprivileged mapped account cannot reach it either, and
    // the ROOT broker re-checks every protected path authoritatively on each
    // call (Codex #2, the "three places" rule), so this is not a
    // service-account-provable write surface. Treating it as writable here
    // would fail-closed so hard that NO account is ever mappable.
    if (code === "EACCES" || code === "EPERM") return false;
    // Any other stat error ⇒ we cannot prove non-writability ⇒ fail closed.
    return true;
  }
  const mode = st.mode;
  if (mode & 0o002) return true; // world-writable
  if (st.uid === uid && mode & 0o200) return true; // owner + owner-write
  if (groupGids.includes(st.gid) && mode & 0o020) return true; // group + group-write
  return false;
}

/**
 * Gather the system facts the pure matrix needs. `protectedPaths` are the DeckTerm-protected
 * locations the account must not be able to write (state dir, config/repo dir, broker binary,
 * /etc/deckterm, sudoers drop-in). Returns `exists:false` facts (which the matrix rejects) if
 * the account is not there, and throws OsAccountUncheckedError when the account or its groups
 * could not be checked.
 *
 * `linked` is the uid and gid a person's link records. When the passwd entry already differs
 * from them, the account has changed whatever its groups are, so they are not looked up and a
 * failure there cannot hide the change. Those facts name the primary group only and count as
 * able to write protected paths, so they never pass as eligible.
 */
export function gatherOsAccountFacts(
  username: string,
  protectedPaths: string[],
  linked?: { uid: number; gid: number },
): OsAccountFacts {
  const pw = getentPasswd(username);
  if (!pw) {
    return {
      exists: false,
      username,
      uid: -1,
      gid: -1,
      loginShell: "",
      home: "",
      groupGids: [],
      canWriteProtectedPath: true,
    };
  }
  if (linked && (pw.uid !== linked.uid || pw.gid !== linked.gid)) {
    return {
      exists: true,
      username,
      uid: pw.uid,
      gid: pw.gid,
      loginShell: pw.shell,
      home: pw.home,
      groupGids: [pw.gid],
      canWriteProtectedPath: true,
    };
  }
  const groupGids = memberGroupGids(username, pw.gid);
  const canWriteProtectedPath = protectedPaths.some((p) =>
    accountCanWritePath(p, pw.uid, groupGids),
  );
  return {
    exists: true,
    username,
    uid: pw.uid,
    gid: pw.gid,
    loginShell: pw.shell,
    home: pw.home,
    groupGids,
    canWriteProtectedPath,
  };
}

/**
 * Build the eligibility policy from env + the live process identity. The service account is the
 * uid the server runs as (`process.getuid()`), never a client-supplied value. Throws
 * OsAccountUncheckedError when the required group or one of the privileged groups could not be
 * checked: without the gid of a privileged group its members would pass as ordinary accounts.
 */
export function resolveEligibilityPolicy(
  env: Record<string, string | undefined> = process.env,
  getuid: () => number = () => process.getuid?.() ?? -1,
  getgid: () => number = () => process.getgid?.() ?? -1,
): EligibilityPolicy {
  const minUid = numberSettingOrDefault(env, "DECKTERM_MIN_UID");
  const requiredGroupName = env.DECKTERM_OS_USERS_GROUP || "deckterm-users";
  const requiredGroupGid = resolveGroupGid(requiredGroupName) ?? -1;

  const privilegedGids = new Set<number>([0]);
  for (const name of ["sudo", "wheel", "admin"]) {
    const gid = resolveGroupGid(name);
    if (gid !== null) privilegedGids.add(gid);
  }
  for (const tok of (env.DECKTERM_PRIVILEGED_GIDS || "").split(",")) {
    const g = Number(tok.trim());
    if (tok.trim() && Number.isInteger(g)) privilegedGids.add(g);
  }

  return {
    minUid: Number.isInteger(minUid) ? minUid : 1000,
    requiredGroupGid,
    serviceUid: getuid(),
    servicePrimaryGid: getgid(),
    privilegedGids: [...privilegedGids],
    nologinShells: ["/nologin", "nologin", "/false", "false"],
  };
}

// ---------------------------------------------------------------------------
// Mapped home folder (isolation plan slice I3). When a mapping is created the
// account's home becomes a root of that user, but only if the folder passes
// this check; at start-up a recorded home is loaded back only if it still
// passes. One check for both places, so a home is never treated more loosely
// after a restart than when it was mapped.
// ---------------------------------------------------------------------------

/** DeckTerm-protected locations besides the state folder (same list the
 *  mapping routes pass to `gatherOsAccountFacts`). */
const OS_MAPPING_FIXED_PROTECTED_PATHS = [
  "/usr/local/lib/deckterm/deckterm-broker",
  "/etc/deckterm",
  "/etc/deckterm/broker.json",
  "/etc/sudoers.d/deckterm-broker",
];

export function osMappingProtectedPathsFor(stateDir: string): string[] {
  return [stateDir, ...OS_MAPPING_FIXED_PROTECTED_PATHS];
}

export type MappedHomeReason =
  | "not_absolute"
  | "protected_path"
  | "temporary_folder"
  | "folder_missing"
  | "not_directory"
  | "wrong_owner"
  | "group_or_world_writable";

/** What `lstat` says about the folder itself (null: it could not be read). */
export type MappedHomeEntry = {
  isDirectory: boolean;
  isSymbolicLink: boolean;
  uid: number;
  mode: number;
};

/**
 * Pure home-folder check: absolute and not `/`, not inside or around a
 * protected path, not under /tmp, a real directory (not a symbolic link)
 * owned by the account's uid, and not group- or world-writable.
 */
export function evaluateMappedHome(
  home: string,
  ownerUid: number,
  protectedPaths: string[],
  entry: MappedHomeEntry | null,
): { ok: true } | { ok: false; reason: MappedHomeReason } {
  if (!home || !home.startsWith("/") || home === "/") {
    return { ok: false, reason: "not_absolute" };
  }
  if (
    protectedPaths.some(
      (p) => home === p || home.startsWith(p + "/") || p.startsWith(home + "/"),
    )
  ) {
    return { ok: false, reason: "protected_path" };
  }
  if (home === "/tmp" || home.startsWith("/tmp/")) {
    return { ok: false, reason: "temporary_folder" };
  }
  if (!entry) return { ok: false, reason: "folder_missing" };
  if (!entry.isDirectory || entry.isSymbolicLink) {
    return { ok: false, reason: "not_directory" };
  }
  if (entry.uid !== ownerUid) return { ok: false, reason: "wrong_owner" };
  if (entry.mode & 0o0022) {
    return { ok: false, reason: "group_or_world_writable" };
  }
  return { ok: true };
}

/** `evaluateMappedHome` over the real folder (lstat: a link is not followed). */
export function inspectMappedHome(
  home: string,
  ownerUid: number,
  protectedPaths: string[],
): { ok: true } | { ok: false; reason: MappedHomeReason } {
  let entry: MappedHomeEntry | null = null;
  if (home && home.startsWith("/")) {
    try {
      const st = lstatSync(home);
      entry = {
        isDirectory: st.isDirectory(),
        isSymbolicLink: st.isSymbolicLink(),
        uid: st.uid,
        mode: st.mode,
      };
    } catch {
      entry = null;
    }
  }
  return evaluateMappedHome(home, ownerUid, protectedPaths, entry);
}

/**
 * The mapping route's home check on the REAL path: the account database's
 * home is resolved first (a failure means not eligible), then checked, and
 * the resolved path is the one to provision. A home whose real path lies
 * under /tmp or a protected path is refused even when the given path is
 * not; a home reached through a linked parent (say a linked /home) whose
 * real path passes is accepted under its real path, which is what start-up
 * checks again.
 */
export function resolveMappedHome(
  home: string,
  ownerUid: number,
  protectedPaths: string[],
  /** isolation: under per-user isolation (slice I14, fix round 2) the path
   *  provisioned is resolved only through links the root helper would follow
   *  (root and the person are the trusted owners); a home behind another
   *  link keeps its spelling, so the root helper refuses it on every
   *  request. Its real folder is checked either way. */
  opts: { isolation?: boolean } = {},
):
  | { ok: true; path: string }
  | { ok: false; reason: MappedHomeReason } {
  if (!home || !home.startsWith("/") || home === "/") {
    return { ok: false, reason: "not_absolute" };
  }
  let real: string;
  try {
    real = realpathSync(home);
  } catch {
    return { ok: false, reason: "folder_missing" };
  }
  const checked = inspectMappedHome(real, ownerUid, protectedPaths);
  if (!checked.ok) return checked;
  if (!opts.isolation) return { ok: true, path: real };
  const walk = resolveTrustedPath(home, { trustedUids: [0, ownerUid] });
  if (walk.kind === "unsafe") return { ok: false, reason: "folder_missing" };
  if (walk.kind === "resolved") return { ok: true, path: walk.path };
  const spelled = inspectMappedHome(home, ownerUid, protectedPaths);
  return spelled.ok ? { ok: true, path: home } : spelled;
}
