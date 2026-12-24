// The Unix wall under per-user isolation (audit row M11; delivery record
// docs/plans/2026-12-12-unix-wall-for-admins.md). With DECKTERM_OS_ISOLATION=1
// each person's terminals, files, git and search run as that person's own Unix
// account, through the root helper. From then on the account's Unix
// permissions decide what the person can reach: a folder granted in
// Settings → Users that the account cannot enter does not work, and a folder
// NOT granted that the account can read is still readable from the person's
// shell. This module is the Setup doctor's side: for each person with an
// active link it compares the folders given to them by name with what their
// account may do, and warns about granted folders and homes open to every
// account. It reads only what the service account may already see: stat of
// each folder on the way (owner, group, mode bits) and the account's group
// list from the system's account database. It never runs anything as the
// person and never asks the root helper. Not read: POSIX ACLs, a network file
// server's own rules, and each hop of a chain of links: only the folders of
// the path as spelled and of its final real path are looked at, so when a link
// leads to another link that sits in a folder the account cannot pass, the
// doctor can say the account may enter a folder its terminal then refuses.

import { realpathSync, statSync } from "node:fs";
import type { DoctorCheck } from "../onboarding-doctor";

/** What stat says about one folder: permission bits (with the sticky and
 *  set-group-id bits), owner uid and group gid. */
export type FolderFacts = {
  mode: number;
  uid: number;
  gid: number;
  isDirectory: boolean;
};

/** The file-system reads this module makes, so tests can feed made-up ones.
 *  `stat` follows links, as the kernel does when a process changes into a
 *  folder; it throws with `code` ENOENT for a missing path and EACCES when
 *  the service account may not look there. */
export type UnixWallFs = {
  stat(path: string): FolderFacts;
  realpath(path: string): string;
};

export const nodeUnixWallFs: UnixWallFs = {
  stat(path) {
    const st = statSync(path);
    return {
      mode: st.mode & 0o7777,
      uid: st.uid,
      gid: st.gid,
      isDirectory: st.isDirectory(),
    };
  },
  realpath(path) {
    return realpathSync(path);
  },
};

/** A Unix account as the system's account database describes it: the
 *  numeric user id and every group id (primary and supplementary), the same
 *  set the root helper installs before it drops to the account. */
export type UnixAccount = { username: string; uid: number; groupGids: number[] };

export type FolderAccess =
  | { kind: "ok"; facts: FolderFacts; via: "owner" | "group" | "others" }
  /** The account may not pass `at` (a folder on the way, or the folder). */
  | { kind: "no_enter"; at: string; facts: FolderFacts }
  /** It may enter the folder but not list it. */
  | { kind: "no_read"; facts: FolderFacts }
  | { kind: "missing" }
  /** The service account may not look at `at`, so nothing can be said. */
  | { kind: "unseen"; at: string }
  /** Reading `at` failed for another reason (EIO, ELOOP, ENAMETOOLONG, a
   *  stale network handle): an operational fault, not a permission. */
  | { kind: "fault"; at: string; code: string };

type Probe =
  | { kind: "seen"; facts: FolderFacts }
  | { kind: "missing" }
  | { kind: "unseen" }
  | { kind: "fault"; code: string };

function probe(fs: UnixWallFs, path: string): Probe {
  try {
    const facts = fs.stat(path);
    return { kind: "seen", facts: { ...facts, mode: facts.mode & 0o7777 } };
  } catch (err) {
    const code = (err as NodeJS.ErrnoException)?.code;
    if (code === "ENOENT" || code === "ENOTDIR") return { kind: "missing" };
    if (code === "EACCES" || code === "EPERM") return { kind: "unseen" };
    return { kind: "fault", code: typeof code === "string" && code ? code : "an unknown error" };
  }
}

/** Every folder above `path`, from "/" down, as spelled. */
function ancestorsOf(path: string): string[] {
  const out = ["/"];
  let prefix = "";
  const segments = path.split("/").filter(Boolean);
  for (const segment of segments.slice(0, -1)) {
    prefix += `/${segment}`;
    out.push(prefix);
  }
  return out;
}

/** The folders a process passes on its way into `path`: those of the path
 *  as spelled and, when a link is on it, those of its real path too. */
function wayInto(path: string, fs: UnixWallFs): string[] {
  const way = ancestorsOf(path);
  let real = path;
  try {
    real = fs.realpath(path);
  } catch {
    // The walk below meets the same problem and reports it.
  }
  if (real !== path) {
    for (const folder of ancestorsOf(real)) {
      if (!way.includes(folder)) way.push(folder);
    }
  }
  return way;
}

/** The permission bits (read 4, write 2, search 1) that apply to the
 *  account: the owner's when it owns the folder, else the group's when it is
 *  in the folder's group, else the others'. Unix checks only the first class
 *  that matches. POSIX ACLs are not read. */
function classOf(
  facts: FolderFacts,
  account: UnixAccount,
): { bits: number; via: "owner" | "group" | "others" } {
  if (facts.uid === account.uid) return { bits: (facts.mode >> 6) & 7, via: "owner" };
  if (account.groupGids.includes(facts.gid)) {
    return { bits: (facts.mode >> 3) & 7, via: "group" };
  }
  return { bits: facts.mode & 7, via: "others" };
}

/** Can `account` enter and list the folder `path`, by the mode bits the
 *  service account can see? */
export function accountFolderAccess(
  account: UnixAccount,
  path: string,
  fs: UnixWallFs = nodeUnixWallFs,
): FolderAccess {
  for (const folder of wayInto(path, fs)) {
    const seen = probe(fs, folder);
    if (seen.kind === "missing") return { kind: "missing" };
    if (seen.kind === "unseen") return { kind: "unseen", at: folder };
    if (seen.kind === "fault") return { kind: "fault", at: folder, code: seen.code };
    if (!(classOf(seen.facts, account).bits & 1)) {
      return { kind: "no_enter", at: folder, facts: seen.facts };
    }
  }
  const target = probe(fs, path);
  if (target.kind === "missing") return { kind: "missing" };
  if (target.kind === "unseen") return { kind: "unseen", at: path };
  if (target.kind === "fault") return { kind: "fault", at: path, code: target.code };
  if (!target.facts.isDirectory) return { kind: "missing" };
  const { bits, via } = classOf(target.facts, account);
  if (!(bits & 1)) return { kind: "no_enter", at: path, facts: target.facts };
  if (!(bits & 4)) return { kind: "no_read", facts: target.facts };
  return { kind: "ok", facts: target.facts, via };
}

/** What every account on the server may do with `path`: "closed" when a
 *  folder on the way stops the others; "missing", "unseen" or "fault" when
 *  the service account cannot judge it. */
function openToEveryone(
  path: string,
  fs: UnixWallFs,
):
  | { kind: "judged"; facts: FolderFacts; readable: boolean; writable: boolean }
  | { kind: "closed" }
  | { kind: "missing" }
  | { kind: "unseen" }
  | { kind: "fault"; at: string; code: string } {
  for (const folder of wayInto(path, fs)) {
    const seen = probe(fs, folder);
    if (seen.kind === "fault") return { kind: "fault", at: folder, code: seen.code };
    if (seen.kind !== "seen") return { kind: seen.kind };
    if (!(seen.facts.mode & 1)) return { kind: "closed" };
  }
  const target = probe(fs, path);
  if (target.kind === "fault") return { kind: "fault", at: path, code: target.code };
  if (target.kind !== "seen") return { kind: target.kind };
  if (!target.facts.isDirectory) return { kind: "missing" };
  const others = target.facts.mode & 7;
  return {
    kind: "judged",
    facts: target.facts,
    readable: Boolean(others & 4),
    writable: Boolean(others & 2) && Boolean(others & 1),
  };
}

/** One person with an active link to a Unix account, and the folders given
 *  to them by name (a `root.use` grant on that folder; a new link gives the
 *  person's own home this way). `account` is null when the system's
 *  account database no longer matches the link, or, with `unchecked`, when
 *  the lookup of the account failed and says nothing about it. */
export type UnixWallPerson = {
  username: string;
  uid: number;
  role: "owner" | "admin" | "member";
  account: UnixAccount | null;
  unchecked?: true;
  home: string | null;
  folders: string[];
};

export type UnixWallInput = {
  users: Array<{ id: string; role: "owner" | "admin" | "member"; disabled: boolean }>;
  mappings: Array<{
    userId: string;
    osUsername: string;
    osUid: number;
    osGid: number;
    status: string;
  }>;
  grants: Array<{
    userId: string;
    capability: string;
    resourceType: string;
    resourceId: string;
  }>;
  roots: Array<{ id: string; path: string; status: string }>;
  /** The system's account database: passwd entry and every group id. Null
   *  when the account could not be checked. */
  lookup: (username: string) => {
    exists: boolean;
    uid: number;
    gid: number;
    home: string;
    groupGids: number[];
  } | null;
};

/** The people to check: every enabled person whose link is active. Owners
 *  and administrators may use every registered folder through their role;
 *  only the folders given to them by name are checked for them too. */
export function unixWallPeople(input: UnixWallInput): UnixWallPerson[] {
  const users = new Map(input.users.map((user) => [user.id, user]));
  const activeRoots = new Map(
    input.roots.filter((root) => root.status === "active").map((root) => [root.id, root.path]),
  );
  const people: UnixWallPerson[] = [];
  for (const mapping of input.mappings) {
    if (mapping.status !== "active") continue;
    const user = users.get(mapping.userId);
    if (!user || user.disabled) continue;
    const found = input.lookup(mapping.osUsername);
    const matches =
      found !== null && found.exists && found.uid === mapping.osUid && found.gid === mapping.osGid;
    if (!matches) {
      people.push({
        username: mapping.osUsername,
        uid: mapping.osUid,
        role: user.role,
        account: null,
        ...(found === null ? { unchecked: true as const } : {}),
        home: null,
        folders: [],
      });
      continue;
    }
    const folders: string[] = [];
    for (const grant of input.grants) {
      if (
        grant.userId !== mapping.userId ||
        grant.capability !== "root.use" ||
        grant.resourceType !== "root"
      ) {
        continue;
      }
      const path = activeRoots.get(grant.resourceId);
      if (path && !folders.includes(path)) folders.push(path);
    }
    people.push({
      username: mapping.osUsername,
      uid: mapping.osUid,
      role: user.role,
      account: {
        username: mapping.osUsername,
        uid: found.uid,
        groupGids: [...new Set([found.gid, ...found.groupGids])],
      },
      home: found.home || null,
      folders,
    });
  }
  return people.sort((a, b) => a.username.localeCompare(b.username));
}

const MAX_LINES = 12;

function modeText(facts: FolderFacts): string {
  return `mode ${(facts.mode & 0o7777).toString(8).padStart(4, "0")}, owner uid ${facts.uid}, group gid ${facts.gid}`;
}

function count(n: number, one: string, many: string): string {
  return `${n} ${n === 1 ? one : many}`;
}

function line(id: string, status: DoctorCheck["status"], message: string): DoctorCheck {
  return { id, status, message, raw: `${status.toUpperCase()}: ${message}`, source: "config" };
}

/**
 * The Setup doctor's lines for owners and administrators with isolation on.
 * One warning per mismatch (at most 12, then one line with the rest), and
 * one summary line `unix-wall` that says what was compared and what was
 * not. Empty with isolation off.
 */
export function unixWallDoctorChecks(
  isolation: boolean,
  people: UnixWallPerson[],
  fs: UnixWallFs = nodeUnixWallFs,
): DoctorCheck[] {
  if (!isolation) return [];
  if (people.length === 0) {
    return [
      line(
        "unix-wall",
        "ok",
        "no person has an active link to a Unix account, so there are no granted folders to compare with Unix permissions",
      ),
    ];
  }
  const problems: string[] = [];
  let mismatches = 0;
  // Each distinct folder that one of the three checks could not judge, and
  // why; a fault outranks "may not look", which outranks "not found".
  const unjudged = new Map<string, "fault" | "unseen" | "missing">();
  const rank = { fault: 3, unseen: 2, missing: 1 } as const;
  const notJudged = (path: string, why: "fault" | "unseen" | "missing") => {
    const was = unjudged.get(path);
    if (!was || rank[why] > rank[was]) unjudged.set(path, why);
  };
  // The folder whose stat failed, and the error code: one warning each.
  const faults = new Map<string, string>();
  const mismatch = (message: string) => {
    mismatches += 1;
    problems.push(message);
  };
  const checked = people.filter((p) => p.account);
  const grantedPaths: string[] = [];
  for (const p of checked) {
    for (const folder of p.folders) {
      if (!grantedPaths.includes(folder)) grantedPaths.push(folder);
    }
  }

  // 1. Each person against each folder given to them.
  for (const p of people) {
    const who = `the Unix account ${p.username} (uid ${p.uid})`;
    if (p.unchecked) {
      problems.push(
        `${who} linked to a person could not be checked just now (the system's account lookup failed), so its folders were not checked; open Setup again in a moment`,
      );
      continue;
    }
    if (!p.account) {
      mismatch(
        `${who} linked to a person no longer matches the system's account database (removed, or its user or group id changed), so its folders were not checked (docs/security-model.md, section 9.2)`,
      );
      continue;
    }
    for (const folder of p.folders) {
      const access = accountFolderAccess(p.account, folder, fs);
      if (access.kind === "unseen") notJudged(folder, "unseen");
      else if (access.kind === "missing") notJudged(folder, "missing");
      else if (access.kind === "fault") {
        notJudged(folder, "fault");
        if (!faults.has(access.at)) faults.set(access.at, access.code);
      } else if (access.kind === "no_enter" && access.at !== folder) {
        mismatch(
          `${who} cannot enter the folder ${folder} it was given: the folder ${access.at} on the way (${modeText(access.facts)}) does not let it pass. Give the account that folder's group, or take the folder away in Settings → Users`,
        );
      } else if (access.kind === "no_enter") {
        mismatch(
          `${who} cannot enter the folder ${folder} it was given (${modeText(access.facts)}). Give the account the folder's group, or take the folder away in Settings → Users`,
        );
      } else if (access.kind === "no_read") {
        mismatch(
          `${who} can enter but not list the folder ${folder} it was given (${modeText(access.facts)}). Give the account read permission on it, or take the folder away in Settings → Users`,
        );
      }
    }
  }

  // 2. Granted folders and homes that every account on the server may use.
  const homes = new Map<string, UnixWallPerson>();
  for (const p of checked) if (p.home) homes.set(p.home, p);
  const everyonePaths = [...new Set([...homes.keys(), ...grantedPaths])].sort();
  const worldReadable = new Set<string>();
  for (const path of everyonePaths) {
    const open = openToEveryone(path, fs);
    if (open.kind === "fault") {
      notJudged(path, "fault");
      if (!faults.has(open.at)) faults.set(open.at, open.code);
      continue;
    }
    if (open.kind === "unseen" || open.kind === "missing") {
      notJudged(path, open.kind);
      continue;
    }
    if (open.kind === "closed" || (!open.readable && !open.writable)) continue;
    if (open.readable) worldReadable.add(path);
    const owner = homes.get(path);
    const label = owner
      ? `the home folder of the Unix account ${owner.username} (uid ${owner.uid}) ${path}`
      : `the granted folder ${path}`;
    const can = [open.readable && "read", open.writable && "changed"].filter(Boolean).join(" and ");
    const sticky = Boolean(open.facts.mode & 0o1000);
    const writeText = sticky
      ? "add entries in it (the sticky bit stops them deleting or renaming other people's)"
      : "add, delete and rename entries in it";
    const effect =
      open.readable && open.writable
        ? `can still read it from their own terminal, as far as the files inside allow, and can ${writeText}`
        : open.readable
          ? "can still read it from their own terminal, as far as the files inside allow"
          : `can ${writeText} from their own terminal`;
    mismatch(
      `${label} can be ${can} by every account on the server (${modeText(open.facts)}): a colleague who was not given it in DeckTerm ${effect}. Remove the others' permissions (chmod o-rwx)`,
    );
  }

  // 3. Granted folders that members who were not given them can read anyway.
  for (const path of [...grantedPaths].sort()) {
    if (worldReadable.has(path)) continue;
    const readers: string[] = [];
    for (const p of checked) {
      if (p.role !== "member" || p.folders.includes(path)) continue;
      const access = accountFolderAccess(p.account!, path, fs);
      if (access.kind === "unseen" || access.kind === "missing") {
        notJudged(path, access.kind);
        continue;
      }
      if (access.kind === "fault") {
        notJudged(path, "fault");
        if (!faults.has(access.at)) faults.set(access.at, access.code);
        continue;
      }
      if (access.kind !== "ok") continue;
      const how =
        access.via === "owner"
          ? "as its owner"
          : access.via === "group"
            ? `through group gid ${access.facts.gid}`
            : "as one of all accounts";
      readers.push(`${p.username} (uid ${p.uid}, ${how})`);
    }
    if (readers.length > 0) {
      mismatch(
        `the granted folder ${path} can also be read by Unix accounts of people who were not given it in DeckTerm: ${readers.join(", ")}. Give them the folder in Settings → Users, or take their accounts out of the folder's group`,
      );
    }
  }

  // 4. Folders that could not be read at all: an operational fault.
  for (const [at, code] of faults) {
    problems.push(
      `the folder ${at} could not be read (stat failed with ${code}), so the folders given to people behind it could not be checked. That points to a fault such as a failing disk, a stale network mount or a loop of links, not to permissions`,
    );
  }

  const lines: DoctorCheck[] = problems
    .slice(0, MAX_LINES)
    .map((message, index) => line(`unix-wall-${index + 1}`, "warning", message));
  if (problems.length > MAX_LINES) {
    lines.push(
      line(
        `unix-wall-${MAX_LINES + 1}`,
        "warning",
        `and ${problems.length - MAX_LINES} more mismatches between granted folders and Unix permissions; fix the ones above and open Setup again`,
      ),
    );
  }
  const why = (kind: "fault" | "unseen" | "missing") =>
    [...unjudged.values()].filter((value) => value === kind).length;
  const unseen = why("unseen");
  const failed = why("fault");
  const missing = why("missing");
  const notChecked = [
    unseen > 0
      ? `; ${count(unseen, "folder", "folders")} could not be checked because the service account may not look inside the folder that holds ${unseen === 1 ? "it" : "them"} (normal inside a home closed to others)`
      : "",
    failed > 0
      ? `; ${count(failed, "folder", "folders")} could not be checked because reading a folder on the way failed (listed in this report)`
      : "",
    missing > 0 ? `; ${count(missing, "folder was", "folders were")} not found` : "",
  ].join("");
  const verdict =
    mismatches > 0
      ? `${count(mismatches, "mismatch", "mismatches")} listed in this report`
      : unjudged.size > 0 || people.some((p) => p.unchecked)
        ? "no mismatch in what could be checked"
        : "they agree";
  lines.push(
    line(
      "unix-wall",
      problems.length === 0 ? "ok" : "warning",
      `Unix permissions compared with the folders given by name to ${count(checked.length, "person", "people")} (${count(grantedPaths.length, "folder", "folders")}): ${verdict}${notChecked}. Read from owner, group and mode bits as the service account sees them; ACLs and a network file server's own rules are not read, and a shell still reaches whatever its account may (docs/install-dedicated-server.md, section 7)`,
    ),
  );
  return lines;
}
