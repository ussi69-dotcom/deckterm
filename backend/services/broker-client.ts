import type { Subprocess } from "bun";
import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";
import { resolve } from "node:path";
import { sanitizeTerminalEnv } from "./terminal-env";

/**
 * B2 broker client (design §4.1). Thin typed wrapper over the root-owned
 * launch broker, always invoked as `sudo -n <BROKER_PATH> …` with argv ARRAYS
 * (never a shell string). The broker is the security boundary; this module
 * only assembles the fixed contract and classifies exit codes.
 */

const DEFAULT_BROKER_PATH = "/usr/local/lib/deckterm/deckterm-broker";

/**
 * Resolve the broker binary path. A `DECKTERM_BROKER_PATH` override is honored
 * ONLY in dev/test envs (invariant §7.9) so production can never be pointed at
 * an attacker-controlled binary via the environment.
 */
export function resolveBrokerPath(
  env: Record<string, string | undefined> = process.env,
): string {
  const override = env.DECKTERM_BROKER_PATH;
  const isDevOrTest =
    env.DECKTERM_RUNTIME_ENV === "development" ||
    env.DECKTERM_RUNTIME_ENV === "dev" ||
    env.NODE_ENV === "test" ||
    env.BUN_ENV === "test" ||
    env.CI === "true";
  if (override && isDevOrTest) return override;
  return DEFAULT_BROKER_PATH;
}

export type BrokerExecContext = {
  session: string;
  username: string;
  uid: number;
  gid: number;
  cwd: string;
};

export type BrokerSpawnOptions = BrokerExecContext & {
  profile: "pty" | "tmux" | "fs" | "git" | "search";
  cols?: number;
  rows?: number;
  /**
   * For `git`/`search` profiles: the subdirectory (relative to the granted root
   * passed as `cwd`) the tool runs in. The broker resolves it fd-safely beneath
   * the root as the dropped user, so a symlinked component can't escape the root.
   */
  reldir?: string;
  /** Extra profile args (e.g. tmux subcommand / git argv). Never a shell string. */
  profileArgs?: string[];
  /**
   * For `exec_stdin` profiles (B4 `fs` helper): a single request payload written
   * to the child's stdin. The whole request travels over stdin, so there is no
   * argv attack surface. Ignored by `spawn` (which hands the child a PTY).
   */
  stdin?: string;
  /** The PTY handle to hand the child. */
  terminal?: Bun.Terminal;
  /** Bun.spawn's exit callback: no exit code after a signal, and the signal
   *  as a number or a name. */
  onExit?: (
    proc: Subprocess,
    exitCode: number | null,
    signalCode: number | NodeJS.Signals | null,
  ) => void;
};

/**
 * Build the argv for a broker `spawn`/`exec` invocation. Pure + exported so the
 * command assembly is unit-testable without spawning (invariant §7.2/§7.6:
 * argv arrays only, no shell, the client never invents uid/username).
 */
export function buildBrokerArgv(
  brokerPath: string,
  verb: "spawn" | "exec",
  opts: BrokerSpawnOptions,
): string[] {
  const argv = [
    "sudo",
    "-n",
    brokerPath,
    verb,
    "--session",
    opts.session,
    "--username",
    opts.username,
    "--uid",
    String(opts.uid),
    "--gid",
    String(opts.gid),
    "--cwd",
    opts.cwd,
    "--profile",
    opts.profile,
  ];
  if (opts.reldir != null) argv.push("--reldir", opts.reldir);
  if (opts.cols != null) argv.push("--cols", String(opts.cols));
  if (opts.rows != null) argv.push("--rows", String(opts.rows));
  if (opts.profileArgs && opts.profileArgs.length > 0) {
    argv.push("--", ...opts.profileArgs);
  }
  return argv;
}

export function buildKillArgv(
  brokerPath: string,
  target: { session: string } | { tmuxServerUid: number },
): string[] {
  if ("session" in target) {
    return ["sudo", "-n", brokerPath, "kill", "--session", target.session];
  }
  return [
    "sudo",
    "-n",
    brokerPath,
    "kill",
    "--tmux-server",
    "--uid",
    String(target.tmuxServerUid),
  ];
}

/**
 * Spawn a PTY (or tmux client) through the broker, handing it the server PTY.
 * The returned Subprocess' stdio IS the PTY (the server keeps the master side).
 */
export function brokerSpawn(
  opts: BrokerSpawnOptions,
  env: Record<string, string | undefined> = process.env,
): Subprocess {
  const argv = buildBrokerArgv(resolveBrokerPath(env), "spawn", opts);
  return Bun.spawn(argv, {
    // The broker constructs the child env from the target account and sudoers
    // env_reset strips ours; the sanitized env is defense in depth so service
    // secrets never reach sudo even if env_reset were misconfigured.
    env: sanitizeTerminalEnv(process.env),
    terminal: opts.terminal,
    onExit: opts.onExit,
  });
}

export type BrokerExecResult = {
  code: number;
  stdout: string;
  stderr: string;
};

/** What `brokerExec` answers when the broker printed more than the caller's
 *  byte limit: it was killed, and its output is thrown away. The broker never
 *  exits 125 itself. */
export const BROKER_OUTPUT_TOO_LARGE = 125;

/** Byte limits for what `brokerExec` reads (isolation plan slice I10, round
 *  2): the answer may come from a server the person controls. */
export type BrokerOutputLimits = {
  maxStdoutBytes?: number;
  maxStderrBytes?: number;
};

/** Reads a stream to the end, or stops once it holds more than `maxBytes`
 *  (then null). Without a limit it reads everything, as before. With one, the
 *  bytes go into one buffer that doubles as needed and never grows past the
 *  limit (round 3), so however small the chunks, the memory held stays within
 *  about twice the limit. `cancels` collects a way to stop this read, so that
 *  going over on one stream stops the other too. */
export async function readLimited(
  stream: ReadableStream<Uint8Array>,
  maxBytes: number | undefined,
  onOver: () => void,
  cancels: Array<() => void> = [],
): Promise<string | null> {
  if (maxBytes === undefined) return new Response(stream).text();
  const reader = stream.getReader();
  cancels.push(() => {
    reader.cancel().catch(() => {});
  });
  let buffer = Buffer.allocUnsafe(Math.min(maxBytes, 64 * 1024));
  let used = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      const total = used + value.byteLength;
      if (total > maxBytes) {
        // Stop this source here too, whatever the callback does (also when
        // it throws): a caller whose `onOver` does not run the `cancels`
        // must not leave it producing.
        try {
          onOver();
        } finally {
          reader.cancel().catch(() => {});
        }
        return null;
      }
      if (total > buffer.length) {
        const grown = Buffer.allocUnsafe(
          Math.min(maxBytes, Math.max(buffer.length * 2, total)),
        );
        buffer.copy(grown, 0, 0, used);
        buffer = grown;
      }
      buffer.set(value, used);
      used = total;
    }
  } finally {
    reader.releaseLock();
  }
  return buffer.subarray(0, used).toString("utf8");
}

/** Round 3: after a SIGTERM (over the limit, or the timeout when limits were
 *  given), a broker that has not exited is sent SIGKILL this much later. */
export const BROKER_KILL_AFTER_TERM_MS = 2_000;

/**
 * Run a non-PTY broker `exec` (e.g. a tmux control command), capturing output.
 * A hard timeout (default 30s) kills a hung invocation (design §3.3). With
 * `limits`, a broker that prints more than a limit on stdout or stderr is
 * killed and answered as BROKER_OUTPUT_TOO_LARGE with empty output, at once:
 * both reads are stopped, the broker gets SIGTERM, and SIGKILL 2 s later if it
 * has not exited. With limits the timeout escalates the same way; without
 * them everything behaves as before.
 */
export async function brokerExec(
  opts: BrokerSpawnOptions,
  env: Record<string, string | undefined> = process.env,
  timeoutMs = 30_000,
  limits: BrokerOutputLimits = {},
): Promise<BrokerExecResult> {
  const argv = buildBrokerArgv(resolveBrokerPath(env), "exec", opts);
  const proc = Bun.spawn(argv, {
    // A stdin payload (fs helper request) is handed as the child's stdin; the
    // whole request travels over stdin so no request data reaches argv. When
    // absent, close stdin so a control command (e.g. tmux) can't block on it.
    stdin: opts.stdin != null ? Buffer.from(opts.stdin, "utf8") : "ignore",
    stdout: "pipe",
    stderr: "pipe",
    env: sanitizeTerminalEnv(process.env),
  });
  const limited =
    limits.maxStdoutBytes !== undefined || limits.maxStderrBytes !== undefined;
  let exited = false;
  proc.exited.then(
    () => {
      exited = true;
    },
    () => {
      exited = true;
    },
  );
  // SIGTERM (sudo passes it on to the broker); with limits, SIGKILL follows
  // when the broker has not exited 2 s later. That timer outlives the call.
  const terminate = () => {
    try {
      proc.kill();
    } catch {
      // already gone
    }
    if (!limited) return;
    const killTimer = setTimeout(() => {
      if (exited) return;
      try {
        proc.kill("SIGKILL");
      } catch {
        // already gone
      }
    }, BROKER_KILL_AFTER_TERM_MS);
    (killTimer as { unref?: () => void }).unref?.();
  };
  const timer = setTimeout(terminate, timeoutMs);
  // Past a limit: stop both reads (the cancelled pipes make the writer fail
  // on its next write), end the broker, and answer at once, without waiting
  // for the rest.
  let tooLarge = false;
  let markTooLarge!: () => void;
  const overLimit = new Promise<null>((resolve) => {
    markTooLarge = () => resolve(null);
  });
  const cancels: Array<() => void> = [];
  const stop = () => {
    if (tooLarge) return;
    tooLarge = true;
    for (const cancel of cancels) cancel();
    terminate();
    markTooLarge();
  };
  try {
    // With a limit on either stream, both are read through the loop that
    // can be stopped: a stream without a limit of its own must still end
    // when the other one goes over.
    const bound = (limit: number | undefined) =>
      limited ? (limit ?? Number.POSITIVE_INFINITY) : undefined;
    const read = Promise.all([
      readLimited(proc.stdout, bound(limits.maxStdoutBytes), stop, cancels),
      readLimited(proc.stderr, bound(limits.maxStderrBytes), stop, cancels),
      proc.exited,
    ]);
    const done = await Promise.race([read, overLimit]);
    if (done === null || tooLarge || done[0] === null || done[1] === null) {
      read.catch(() => {});
      return { code: BROKER_OUTPUT_TOO_LARGE, stdout: "", stderr: "" };
    }
    const [stdout, stderr, code] = done;
    return { code, stdout, stderr };
  } finally {
    clearTimeout(timer);
  }
}

/** How long `brokerKill` waits for the broker (isolation plan I5 follow-up;
 *  the same limit as the start-up broker calls). */
export const BROKER_KILL_TIMEOUT_MS = 10_000;
/** What `brokerKill` answers when the broker did not finish in time and was
 *  killed (the exit code `timeout(1)` uses). The broker never exits 124. */
export const BROKER_KILL_TIMED_OUT = 124;

export async function brokerKill(
  target: { session: string } | { tmuxServerUid: number },
  env: Record<string, string | undefined> = process.env,
  timeoutMs = BROKER_KILL_TIMEOUT_MS,
  spawn: (argv: string[]) => { exited: Promise<number>; kill(signal?: number | string): void } =
    (argv) => Bun.spawn(argv, { stdout: "ignore", stderr: "pipe" }),
): Promise<number> {
  const argv = buildKillArgv(resolveBrokerPath(env), target);
  const proc = spawn(argv);
  let timedOut = false;
  const timer = setTimeout(() => {
    timedOut = true;
    try {
      proc.kill("SIGKILL");
    } catch {
      // already gone
    }
  }, timeoutMs);
  try {
    const code = await proc.exited;
    return timedOut ? BROKER_KILL_TIMED_OUT : code;
  } finally {
    clearTimeout(timer);
  }
}

/** Health probe (design §4.4): the broker's `check` verb. */
export async function brokerCheck(
  env: Record<string, string | undefined> = process.env,
): Promise<boolean> {
  try {
    const proc = Bun.spawn(["sudo", "-n", resolveBrokerPath(env), "check"], {
      stdout: "ignore",
      stderr: "ignore",
      stdin: "ignore",
    });
    return (await proc.exited) === 0;
  } catch {
    return false;
  }
}

// ---------------------------------------------------------------------------
// Version handshake (isolation plan slice I2, audit M13;
// docs/plans/2026-12-12-isolation-survives-restart-design.md section 5.2).
// Under isolation, start-up asks the installed broker `check --json` for the
// protocol it speaks and the oldest protocol it still serves, and compares
// the installed files with this release's own scripts/broker copies. A broker
// from before the handshake has no `--json` and answers plain `check` with
// `ok`; it counts as protocol 1.
// ---------------------------------------------------------------------------

/** The broker protocol this server needs. Slice I4 raised the broker to 3;
 *  from slice I7 on the server requires 3: start-up adoption asks
 *  verify-server, and with an older broker every session that passed the
 *  local checks would stay recorded as active and never be given back. */
export const REQUIRED_BROKER_PROTOCOL = 3;

/** The broker's refusal of a granted folder whose path goes through a link
 *  that another account could change (isolation plan slice I14, fix round 1:
 *  resolve_granted_path in scripts/broker/deckterm-broker). The broker exits
 *  before anything starts and writes `deckterm-broker: cwd_link_untrusted: …`
 *  to its error output; file, git and search routes answer it with this
 *  reason and sentence. */
export const BROKER_LINK_UNTRUSTED_REASON = "cwd_link_untrusted";
export const BROKER_LINK_UNTRUSTED_MESSAGE =
  "This folder is reached through a link that another account could change. Ask an administrator to grant the folder by its real path.";

/** The exit status of every refusal the root helper makes itself: `die` in
 *  scripts/broker/deckterm-broker ends with it unless a caller names another,
 *  in every release of the helper (backend/broker-version.test.ts keeps the
 *  number in step with the helper). The two refusals below are recognised by
 *  this status together with the helper's own line. A command the helper runs
 *  for a person ends with that command's own status (tmux and grep end with 1
 *  or 2), so a person's program that only prints the helper's line into the
 *  error output of a command that then fails is not taken for the helper. */
export const BROKER_REFUSAL_EXIT_STATUS = 71;

/** True when a failed broker call is that refusal: the helper's own exit
 *  status, and the broker's own line at the start of a line, never the words
 *  elsewhere. */
export function brokerRefusedUntrustedLink(code: unknown, stderr: unknown): boolean {
  return (
    code === BROKER_REFUSAL_EXIT_STATUS &&
    typeof stderr === "string" &&
    /^deckterm-broker: cwd_link_untrusted:/m.test(stderr)
  );
}

/** The broker's refusal of a terminal's folder: before tmux's new-session
 *  runs, the root helper enters the folder as the person
 *  (scripts/broker/deckterm-broker, do_drop), and when the folder no longer
 *  exists or the person's account cannot enter it, it exits before anything
 *  starts and writes `deckterm-broker: chdir('<folder>') failed as user: …`
 *  (helpers before and after the start-folder fix write the same line). The
 *  terminal create path answers it with this reason and sentence, which name
 *  no folder and no account. A removed folder is ordinary (a task folder
 *  deleted in the Files panel), so the words are calm. */
export const BROKER_START_FOLDER_REASON = "terminal_folder_unavailable";
export const BROKER_START_FOLDER_MESSAGE =
  "This folder no longer exists or your account cannot enter it. Choose another folder.";

/** True when a failed broker call is that refusal: the helper's own exit
 *  status, and the broker's own line, at the start of a line, about a folder
 *  other than "/" (the helper's own change to "/" before the exec is not the
 *  person's folder). */
export function brokerRefusedStartFolder(code: unknown, stderr: unknown): boolean {
  return (
    code === BROKER_REFUSAL_EXIT_STATUS &&
    typeof stderr === "string" &&
    /^deckterm-broker: chdir\((?!'\/'\))[^\n]*\) failed as user:/m.test(stderr)
  );
}

/** Thrown by the brokered tmux backend's createSession for that refusal. */
export class BrokerStartFolderRefusedError extends Error {
  constructor(stderr: string) {
    super(`root helper refused the terminal's folder: ${stderr.trim().slice(0, 300)}`);
    this.name = "BrokerStartFolderRefusedError";
  }
}

/** The installed files the broker hashes (broker.json is rewritten by the
 *  installer and never compared). Same list as INSTALLED_FILES in the broker. */
export const BROKER_INSTALLED_FILES = [
  "deckterm-broker",
  "deckterm-capture",
  "deckterm-fs-helper",
] as const;

const RELEASE_BROKER_DIR = resolve(import.meta.dir, "../../scripts/broker");
const BROKER_INSTALLER = "scripts/broker/install-broker.sh";
const BROKER_CHECK_TIMEOUT_MS = 10_000;

export type BrokerCheckReport = {
  protocol: number;
  compatibleFrom: number;
  /** The broker configuration's namespace; null for an old broker. */
  namespace: string | null;
  /** sha256 per installed file (null: the broker could not hash it); null as
   *  a whole for an old broker that only says `ok`. */
  files: Record<string, string | null> | null;
};

export type BrokerCompatibility =
  | { decision: "start" }
  | { decision: "start_warn"; reason: "files_differ"; differing: string[] }
  | { decision: "refuse"; reason: "broker_too_old" | "broker_too_new" };

export type BrokerHandshakeResult = {
  report: BrokerCheckReport;
  required: number;
  compatibility: BrokerCompatibility;
};

function isProtocolNumber(value: unknown): value is number {
  return Number.isSafeInteger(value) && (value as number) >= 1;
}

/**
 * Reads the broker's answer to `check --json`, or to plain `check` (exactly
 * `ok`: protocol 1). Anything else is null: not a usable answer.
 */
export function parseBrokerCheckOutput(stdout: string): BrokerCheckReport | null {
  const text = stdout.trim();
  if (text === "ok") {
    return { protocol: 1, compatibleFrom: 1, namespace: null, files: null };
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    return null;
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return null;
  const body = parsed as Record<string, unknown>;
  if (
    body.ok !== true ||
    !isProtocolNumber(body.protocol) ||
    !isProtocolNumber(body.compatible_from)
  ) {
    return null;
  }
  let files: Record<string, string | null> | null = null;
  if (body.files && typeof body.files === "object" && !Array.isArray(body.files)) {
    files = {};
    for (const [name, hash] of Object.entries(body.files as Record<string, unknown>)) {
      files[name] =
        typeof hash === "string" && /^[0-9a-f]{64}$/.test(hash) ? hash : null;
    }
  }
  return {
    protocol: body.protocol,
    compatibleFrom: body.compatible_from,
    namespace: typeof body.namespace === "string" ? body.namespace : null,
    files,
  };
}

type BrokerCheckRunner = (
  args: string[],
  env: Record<string, string | undefined>,
) => Promise<{ code: number; stdout: string }>;

async function runBrokerCheckCommand(
  args: string[],
  env: Record<string, string | undefined>,
): Promise<{ code: number; stdout: string }> {
  try {
    const proc = Bun.spawn(["sudo", "-n", resolveBrokerPath(env), ...args], {
      stdout: "pipe",
      stderr: "ignore",
      stdin: "ignore",
      env: sanitizeTerminalEnv(process.env),
    });
    const timer = setTimeout(() => {
      try {
        proc.kill();
      } catch {
        // already gone
      }
    }, BROKER_CHECK_TIMEOUT_MS);
    try {
      const [stdout, code] = await Promise.all([
        new Response(proc.stdout).text(),
        proc.exited,
      ]);
      return { code, stdout };
    } finally {
      clearTimeout(timer);
    }
  } catch {
    return { code: -1, stdout: "" };
  }
}

/**
 * The broker's self-check with its version: `check --json` first; when that
 * fails (an old broker refuses the flag), plain `check`, which must print
 * exactly `ok`. Null when the broker fails both, as `brokerCheck` is false.
 */
export async function brokerCheckDetailed(
  env: Record<string, string | undefined> = process.env,
  run: BrokerCheckRunner = runBrokerCheckCommand,
): Promise<BrokerCheckReport | null> {
  const detailed = await run(["check", "--json"], env);
  if (detailed.code === 0) return parseBrokerCheckOutput(detailed.stdout);
  const plain = await run(["check"], env);
  if (plain.code === 0 && plain.stdout.trim() === "ok") {
    return parseBrokerCheckOutput(plain.stdout);
  }
  return null;
}

/**
 * The handshake decision. Pure. The protocol decides first: too old when the
 * broker speaks less than `required`, too new when it no longer serves
 * `required`. Inside the range, a file whose hash differs from this
 * release's copy, or that either side could not hash, is a warning only.
 */
export function decideBrokerCompatibility(
  report: BrokerCheckReport,
  required: number,
  releaseFiles: Record<string, string | null>,
): BrokerCompatibility {
  if (report.protocol < required) {
    return { decision: "refuse", reason: "broker_too_old" };
  }
  if (report.compatibleFrom > required) {
    return { decision: "refuse", reason: "broker_too_new" };
  }
  const differing = BROKER_INSTALLED_FILES.filter((name) => {
    const ours = releaseFiles[name] ?? null;
    const theirs = report.files?.[name] ?? null;
    return ours === null || theirs === null || ours !== theirs;
  });
  if (differing.length > 0) {
    return { decision: "start_warn", reason: "files_differ", differing };
  }
  return { decision: "start" };
}

/** sha256 of this release's own copies of the installed broker files; null
 *  for a file that cannot be read. */
export async function hashReleaseBrokerFiles(
  dir: string = RELEASE_BROKER_DIR,
): Promise<Record<string, string | null>> {
  const out: Record<string, string | null> = {};
  for (const name of BROKER_INSTALLED_FILES) {
    try {
      out[name] = createHash("sha256")
        .update(await readFile(resolve(dir, name)))
        .digest("hex");
    } catch {
      out[name] = null;
    }
  }
  return out;
}

/** A start-up refusal because of the broker's version. backend/index.ts
 *  prints it as plain lines without a stack trace, like StartupConfigError. */
export class BrokerStartupError extends Error {
  readonly reason: "broker_too_old" | "broker_too_new";
  constructor(
    reason: "broker_too_old" | "broker_too_new",
    report: BrokerCheckReport,
    required: number,
    brokerPath: string,
  ) {
    const reinstall = `as root, run ${BROKER_INSTALLER} --service-user <the account DeckTerm runs as> from this release, then start DeckTerm again.`;
    const problem =
      reason === "broker_too_old"
        ? `The launch broker at ${brokerPath} speaks protocol ${report.protocol}; this release needs protocol ${required}.`
        : `The launch broker at ${brokerPath} speaks protocol ${report.protocol} and no longer serves anything older than protocol ${report.compatibleFrom}; this release needs protocol ${required}.`;
    const fix =
      reason === "broker_too_old"
        ? `Fix: ${reinstall}`
        : `Fix: ${reinstall} Or run the DeckTerm release that installed this broker.`;
    super(
      [
        "DeckTerm did not start: the installed launch broker does not fit this release. Reinstall it and start again.",
        `- ${reason}: ${problem} ${fix}`,
      ].join("\n"),
    );
    this.name = "BrokerStartupError";
    this.reason = reason;
  }
}

export type BrokerAuditRow = {
  decision: "allow" | "deny";
  reason: string;
  data: Record<string, unknown>;
};

/**
 * Start-up under isolation: run the check, decide, and act. Returns null when
 * the broker check itself failed (the caller keeps its own refusal for that);
 * throws BrokerStartupError after a deny audit row when the protocol is out
 * of range; prints one warning line and writes an allow audit row
 * (files_differ) when only the files differ. A failing audit write is
 * reported as a warning and never changes the decision.
 */
export async function enforceBrokerHandshake(deps: {
  check: () => Promise<BrokerCheckReport | null>;
  releaseFiles: () => Promise<Record<string, string | null>>;
  audit: (row: BrokerAuditRow) => void | Promise<void>;
  warn: (line: string) => void;
  brokerPath: string;
  required?: number;
}): Promise<BrokerHandshakeResult | null> {
  const report = await deps.check();
  if (!report) return null;
  const required = deps.required ?? REQUIRED_BROKER_PROTOCOL;
  const compatibility = decideBrokerCompatibility(
    report,
    required,
    await deps.releaseFiles(),
  );
  const audit = async (row: BrokerAuditRow) => {
    try {
      await deps.audit(row);
    } catch (err) {
      deps.warn(
        `[broker] warning: could not write the broker.version audit row: ${err instanceof Error ? err.message : String(err)}`,
      );
    }
  };
  const data = {
    protocol: report.protocol,
    compatibleFrom: report.compatibleFrom,
    required,
  };
  if (compatibility.decision === "refuse") {
    await audit({ decision: "deny", reason: compatibility.reason, data });
    throw new BrokerStartupError(
      compatibility.reason,
      report,
      required,
      deps.brokerPath,
    );
  }
  if (compatibility.decision === "start_warn") {
    deps.warn(
      `[broker] warning: the installed launch broker's files differ from this release's copy (${compatibility.differing.join(", ")}). Protocol ${report.protocol} fits this release, so DeckTerm starts. Fix: as root, run ${BROKER_INSTALLER} from this release to install the matching files.`,
    );
    await audit({
      decision: "allow",
      reason: "files_differ",
      data: { ...data, differing: compatibility.differing },
    });
  }
  return { report, required, compatibility };
}

// ---------------------------------------------------------------------------
// Protocol 3 (isolation plan slice I4; design
// docs/plans/2026-12-12-isolation-survives-restart-design.md section 5.3):
// `verify-server`, three fixed `display-message` formats, and fixed options
// when the broker starts a person's tmux server. The server sends these
// requests only to a broker whose start-up handshake reported protocol 3 or
// newer; with an older broker, or when the handshake did not run, it keeps the
// behaviour it had before (see BrokeredTmuxBackend).
// ---------------------------------------------------------------------------

/** The first broker protocol that knows the requests above. */
export const BROKER_PROTOCOL_SERVER_PROOF = 3;

/** Whether a broker that reported `protocol` at start-up knows the protocol-3
 *  requests. Null or undefined (the handshake did not run) is no. */
export function brokerSpeaksServerProof(
  protocol: number | null | undefined,
): boolean {
  return (
    typeof protocol === "number" &&
    Number.isSafeInteger(protocol) &&
    protocol >= BROKER_PROTOCOL_SERVER_PROOF
  );
}

/** Same bound as the broker's verify-server. */
const VERIFY_UID_MAX = 2_147_483_647;
const VERIFY_SERVER_TIMEOUT_MS = 5_000;

/**
 * The broker's answer to `verify-server --uid N`. The broker reads the tmux
 * socket's listener from the kernel itself and compares it with the record it
 * wrote when it started that server; the server never passes a pid. Each
 * fact other than scopeActive is true, false or null ("cannot tell").
 */
export type BrokerServerFacts = {
  /** deckterm-tmuxsrv-<uid>.scope is active (false: systemd says it is not). */
  scopeActive: boolean;
  /** True only when every fact below is true; false when one was read and
   *  does not hold; null when one could not be read. */
  serverProven: boolean | null;
  /** The listener's pid as the kernel reports it (SO_PEERCRED). */
  listenerPid: number | null;
  /** The listener runs as <uid> (kernel credentials and real uid). */
  processUidMatches: boolean | null;
  /** The listener's cgroup is exactly the unit's ControlGroup. */
  processInScope: boolean | null;
  /** The broker has a record of a controlled start for this uid. */
  recordPresent: boolean | null;
  /** The record was written in this boot. */
  recordBootMatches: boolean | null;
  /** The listener is the recorded process (same pid and start time). */
  processIsRecorded: boolean | null;
};

function isBoundedPositiveInteger(value: unknown, max: number): value is number {
  return Number.isSafeInteger(value) && (value as number) >= 1 && (value as number) <= max;
}

/** argv of `verify-server`. Throws on a uid the broker would refuse, so a bad
 *  number never reaches sudo. No pid is ever passed. */
export function buildVerifyServerArgv(brokerPath: string, uid: number): string[] {
  if (!isBoundedPositiveInteger(uid, VERIFY_UID_MAX)) {
    throw new Error(`verify-server: bad uid ${uid}`);
  }
  return ["sudo", "-n", brokerPath, "verify-server", "--uid", String(uid)];
}

const PROOF_FACT_KEYS = [
  "process_uid_matches",
  "process_in_scope",
  "record_present",
  "record_boot_matches",
  "process_is_recorded",
] as const;

/**
 * Reads the broker's `verify-server` answer: one JSON object that echoes the
 * uid and carries the facts above. Anything else (another shape, another uid,
 * a fact that is neither a boolean nor null, or a proof that is true while one
 * of its facts is not) is null: no usable answer.
 */
export function parseVerifyServerOutput(
  stdout: string,
  uid: number,
): BrokerServerFacts | null {
  let parsed: unknown;
  try {
    parsed = JSON.parse(stdout.trim());
  } catch {
    return null;
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return null;
  const body = parsed as Record<string, unknown>;
  if (body.uid !== uid || typeof body.scope_active !== "boolean") return null;
  const triState = (value: unknown): value is boolean | null =>
    value === null || typeof value === "boolean";
  if (!triState(body.server_proven)) return null;
  for (const key of PROOF_FACT_KEYS) {
    if (!triState(body[key])) return null;
  }
  const listenerPid = body.listener_pid;
  if (listenerPid !== null && !isBoundedPositiveInteger(listenerPid, 4_194_304)) {
    return null;
  }
  if (
    body.server_proven === true &&
    (!body.scope_active ||
      listenerPid === null ||
      PROOF_FACT_KEYS.some((key) => body[key] !== true))
  ) {
    return null;
  }
  return {
    scopeActive: body.scope_active,
    serverProven: body.server_proven,
    listenerPid: listenerPid as number | null,
    processUidMatches: body.process_uid_matches as boolean | null,
    processInScope: body.process_in_scope as boolean | null,
    recordPresent: body.record_present as boolean | null,
    recordBootMatches: body.record_boot_matches as boolean | null,
    processIsRecorded: body.process_is_recorded as boolean | null,
  };
}

export type BrokerCommandRunner = (
  argv: string[],
  timeoutMs: number,
) => Promise<{ code: number | null; stdout: string }>;

/**
 * Runs a broker command and reads its stdout, bounded by `timeoutMs` as a
 * whole: when the limit passes, the wait itself ends, the stdout read is
 * cancelled and the process is killed, and the result is { code: null }
 * ("unknown"). Killing sudo alone would not do: a child that keeps stdout
 * open would keep the read waiting.
 */
export async function runBrokerCommand(
  argv: string[],
  timeoutMs: number,
): Promise<{ code: number | null; stdout: string }> {
  let proc: ReturnType<typeof Bun.spawn>;
  try {
    proc = Bun.spawn(argv, {
      stdout: "pipe",
      stderr: "ignore",
      stdin: "ignore",
      env: sanitizeTerminalEnv(process.env),
    });
  } catch {
    return { code: null, stdout: "" };
  }
  const reader = (proc.stdout as ReadableStream<Uint8Array>).getReader();
  const decoder = new TextDecoder();
  let stdout = "";
  const readAll = (async () => {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) return;
      stdout += decoder.decode(value, { stream: true });
    }
  })();
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timedOut = new Promise<"timeout">((resolveTimeout) => {
    timer = setTimeout(() => resolveTimeout("timeout"), timeoutMs);
  });
  try {
    const outcome = await Promise.race([
      Promise.all([readAll, proc.exited]).then(([, code]) => code),
      timedOut,
    ]);
    if (outcome === "timeout") {
      try {
        proc.kill("SIGKILL");
      } catch {
        // already gone
      }
      reader.cancel().catch(() => {});
      readAll.catch(() => {});
      return { code: null, stdout: "" };
    }
    return { code: outcome, stdout: stdout + decoder.decode() };
  } catch {
    return { code: null, stdout: "" };
  } finally {
    clearTimeout(timer);
  }
}

/**
 * Asks the broker (protocol 3) whether uid's tmux server is the one it
 * started and recorded. Null when there is no usable answer: a refusal (exit
 * 71, including "systemd could not tell"), a timeout, a broker that does not
 * know the request, or output that does not parse. Callers treat null, and a
 * proof that is not true, as "unknown", never as "missing".
 */
export async function brokerVerifyServer(
  uid: number,
  env: Record<string, string | undefined> = process.env,
  timeoutMs = VERIFY_SERVER_TIMEOUT_MS,
  run: BrokerCommandRunner = runBrokerCommand,
): Promise<BrokerServerFacts | null> {
  let argv: string[];
  try {
    argv = buildVerifyServerArgv(resolveBrokerPath(env), uid);
  } catch {
    return null;
  }
  const result = await run(argv, timeoutMs);
  if (result.code !== 0) return null;
  return parseVerifyServerOutput(result.stdout, uid);
}

// ---------------------------------------------------------------------------
// uid-idle (protocol 3, isolation hardening H1 round 3, review G1): before a
// mapping delete frees a Unix account, whether anything of that account still
// runs anywhere on the machine, also outside DeckTerm's own units.
// ---------------------------------------------------------------------------

const UID_IDLE_TIMEOUT_MS = 5_000;

/** argv of `uid-idle`. Throws on a uid the broker would refuse. */
export function buildUidIdleArgv(brokerPath: string, uid: number): string[] {
  if (!isBoundedPositiveInteger(uid, VERIFY_UID_MAX)) {
    throw new Error(`uid-idle: bad uid ${uid}`);
  }
  return ["sudo", "-n", brokerPath, "uid-idle", "--uid", String(uid)];
}

/** The broker's answer. `idle` is true only on a clear yes (exit 0).
 *  `processes` is set (above 0) only on a clear "processes exist" answer.
 *  `refusal` says why there is no clear answer otherwise: "cannot_tell"
 *  (the broker could not find out), "unknown_request" (an older broker that
 *  does not know the verb: argparse's usage exit), "timeout", "bad_uid", or
 *  "exit_<code>" for any other refusal (sudo refused, for example). */
export type BrokerUidIdleAnswer = {
  idle: boolean;
  processes: number | null;
  refusal: string | null;
};

/** Reads the count from the broker's one JSON line, or null. */
export function parseUidIdleOutput(stdout: string, uid: number): number | null {
  try {
    const body = JSON.parse(stdout.trim()) as Record<string, unknown>;
    if (
      body &&
      typeof body === "object" &&
      body.uid === uid &&
      Number.isSafeInteger(body.processes) &&
      (body.processes as number) >= 0
    ) {
      return body.processes as number;
    }
  } catch {
    // no usable count
  }
  return null;
}

/**
 * Asks the broker whether no process on the machine has `uid` as any of its
 * uids. Anything but exit 0 (processes found, "cannot tell", a timeout, a
 * broker that does not know the request) is not idle.
 */
export async function brokerUidIdle(
  uid: number,
  env: Record<string, string | undefined> = process.env,
  timeoutMs = UID_IDLE_TIMEOUT_MS,
  run: BrokerCommandRunner = runBrokerCommand,
): Promise<BrokerUidIdleAnswer> {
  let argv: string[];
  try {
    argv = buildUidIdleArgv(resolveBrokerPath(env), uid);
  } catch {
    return { idle: false, processes: null, refusal: "bad_uid" };
  }
  const result = await run(argv, timeoutMs);
  if (result.code === 0) return { idle: true, processes: 0, refusal: null };
  if (result.code === null) {
    return { idle: false, processes: null, refusal: "timeout" };
  }
  if (result.code === 71) {
    const processes = parseUidIdleOutput(result.stdout, uid);
    if (processes !== null && processes > 0) {
      return { idle: false, processes, refusal: null };
    }
    return { idle: false, processes: null, refusal: "cannot_tell" };
  }
  if (result.code === 2) {
    return { idle: false, processes: null, refusal: "unknown_request" };
  }
  return { idle: false, processes: null, refusal: `exit_${result.code}` };
}
