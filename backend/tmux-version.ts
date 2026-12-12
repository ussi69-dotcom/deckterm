// The tmux version rule, in one place (installer plan, slice 9:
// docs/plans/2026-12-12-first-run-and-installer.md). Start-up
// (backend/startup-config.ts, with the facts gathered in backend/server.ts),
// the Setup panel's doctor (backend/onboarding-doctor.ts), the command-line
// doctor (scripts/doctor.ts) and the installer (scripts/install.ts) all read
// the minimum, the parser and the verdicts from here.
//
// Why a version split matters: a tmux client of one version cannot reliably
// talk to a tmux server of another (measured in
// docs/plans/2026-10-13-tmux-3.8-upgrade.md: a 3.4 client fails against a 3.8
// server, and a 3.8 client cannot attach to a 3.4 server). DeckTerm attaches
// on every terminal open, so client and server must be the same version.
//
// This module only asks: it never starts, stops or reconfigures a tmux
// server. It imports no package (the installer runs without node_modules).

import { lstatSync } from "node:fs";

/** The oldest tmux DeckTerm supports (Ubuntu 24.04's version). */
export const TMUX_MINIMUM = { major: 3, minor: 4 } as const;

const MINIMUM_TEXT = `${TMUX_MINIMUM.major}.${TMUX_MINIMUM.minor}`;

/** How long start-up and the doctors wait for one tmux command. */
export const TMUX_VERSION_TIMEOUT_MS = 2_000;

export type TmuxVersion = { major: number; minor: number; text: string };

/** Reads the output of `tmux -V`: "tmux 3.4", "tmux 3.8a", "tmux next-3.9".
 *  Anything else (for example "tmux master") is null: unknown. */
export function parseTmuxVersion(output: string): TmuxVersion | null {
  const match = /^tmux\s+(?:next-)?(\d+)\.(\d+)([a-z]?)\s*$/.exec(output.trim());
  if (!match) return null;
  return {
    major: Number(match[1]),
    minor: Number(match[2]),
    text: `${match[1]}.${match[2]}${match[3] || ""}`,
  };
}

export function isBelowTmuxMinimum(version: TmuxVersion): boolean {
  return (
    version.major < TMUX_MINIMUM.major ||
    (version.major === TMUX_MINIMUM.major && version.minor < TMUX_MINIMUM.minor)
  );
}

export type TmuxVerdict = { status: "ok" | "warning" | "failed"; message: string };

/** The doctors' verdict on the tmux the service would start; null when the
 *  version could not be read (the caller decides whether that is worth a line). */
export function tmuxVersionVerdict(output: string): TmuxVerdict | null {
  const version = parseTmuxVersion(output);
  if (!version) return null;
  return isBelowTmuxMinimum(version)
    ? {
        status: "failed",
        message: `tmux ${version.text} is older than ${MINIMUM_TEXT}, the oldest version DeckTerm supports; install tmux ${MINIMUM_TEXT} or newer first on the service's PATH`,
      }
    : { status: "ok", message: `tmux ${version.text} meets the minimum ${MINIMUM_TEXT}` };
}

// --- Facts: what asking tmux found ------------------------------------------

/** What `tmux -V` of the first tmux on the PATH answered. */
export type TmuxClientFact =
  | { status: "missing" }
  | { status: "answered"; output: string }
  /** It did not answer in time, or could not be run. */
  | { status: "no_answer" };

/** What the tmux server already running on DeckTerm's socket answered. */
export type TmuxServerFact =
  /** No server: no socket file, or a stale one. */
  | { status: "none" }
  /** The server's `#{version}`. */
  | { status: "answered"; version: string }
  /** The client could not talk to it at all (for example "server exited
   *  unexpectedly"): the usual sign of a server of another version. */
  | { status: "unreachable" }
  | { status: "no_answer" };

export type TmuxFacts = { client: TmuxClientFact; server: TmuxServerFact | null };

type RunResult = { exitCode: number | null; stdout: string; stderr: string; timedOut: boolean };

async function runBounded(
  argv: string[],
  env: Record<string, string | undefined>,
  timeoutMs: number,
): Promise<RunResult> {
  let proc: ReturnType<typeof Bun.spawn>;
  try {
    proc = Bun.spawn(argv, { env, stdin: "ignore", stdout: "pipe", stderr: "pipe" });
  } catch {
    return { exitCode: null, stdout: "", stderr: "", timedOut: false };
  }
  let timer: ReturnType<typeof setTimeout> | undefined;
  const done = Promise.all([
    new Response(proc.stdout as ReadableStream).text(),
    new Response(proc.stderr as ReadableStream).text(),
    proc.exited,
  ]);
  const timeout = new Promise<null>((resolve) => {
    timer = setTimeout(() => resolve(null), timeoutMs);
  });
  const result = await Promise.race([done, timeout]);
  clearTimeout(timer);
  if (!result) {
    try {
      proc.kill("SIGKILL");
    } catch {
      // Already gone.
    }
    return { exitCode: null, stdout: "", stderr: "", timedOut: true };
  }
  const [stdout, stderr, exitCode] = result;
  return { exitCode, stdout, stderr, timedOut: false };
}

/**
 * Asks `tmux -V` of the first tmux on `path`: the same lookup the server's
 * own `tmux` calls make. `env` is the environment the command runs with
 * (start-up passes the one the backend gives tmux); by default only PATH.
 */
export async function askTmuxClientVersion({
  path,
  env,
  timeoutMs = TMUX_VERSION_TIMEOUT_MS,
}: {
  path: string;
  env?: Record<string, string | undefined>;
  timeoutMs?: number;
}): Promise<{ binary: string | null; fact: TmuxClientFact }> {
  const binary = Bun.which("tmux", { PATH: path });
  if (!binary) return { binary: null, fact: { status: "missing" } };
  const run = await runBounded([binary, "-V"], env ?? { PATH: path }, timeoutMs);
  if (run.timedOut || run.exitCode === null) return { binary, fact: { status: "no_answer" } };
  return { binary, fact: { status: "answered", output: run.stdout } };
}

function isSocket(path: string): boolean {
  try {
    return lstatSync(path).isSocket();
  } catch {
    return false;
  }
}

/**
 * Asks the tmux server already running on `socketPath` for its version, with
 * a fixed format. Without a socket file nothing is run. `display-message`
 * never starts a server, so this only ever asks.
 */
export async function askTmuxServerVersion({
  binary,
  socketPath,
  env,
  timeoutMs = TMUX_VERSION_TIMEOUT_MS,
}: {
  binary: string;
  socketPath: string;
  env: Record<string, string | undefined>;
  timeoutMs?: number;
}): Promise<TmuxServerFact> {
  if (!isSocket(socketPath)) return { status: "none" };
  const run = await runBounded(
    [binary, "-S", socketPath, "display-message", "-p", "#{version}"],
    env,
    timeoutMs,
  );
  if (run.timedOut) return { status: "no_answer" };
  if (run.exitCode === 0 && run.stdout.trim()) return { status: "answered", version: run.stdout.trim() };
  const said = `${run.stderr}\n${run.stdout}`;
  // Only these say that no server is there (a stale socket file).
  if (
    /^no server running on /m.test(said) ||
    /^error connecting to .*\((No such file or directory|Connection refused)\)/m.test(said)
  ) {
    return { status: "none" };
  }
  return { status: "unreachable" };
}

/**
 * Start-up's facts: the client version, and the running server's version
 * when the client's could be read. Called by backend/server.ts before the
 * pure configuration check.
 */
export async function gatherTmuxFacts({
  env,
  socketPath,
  timeoutMs = TMUX_VERSION_TIMEOUT_MS,
}: {
  env: Record<string, string | undefined>;
  socketPath: string;
  timeoutMs?: number;
}): Promise<TmuxFacts> {
  const { binary, fact: client } = await askTmuxClientVersion({ path: env.PATH ?? "", env, timeoutMs });
  const readable = client.status === "answered" && parseTmuxVersion(client.output) !== null;
  return {
    client,
    server: binary && readable ? await askTmuxServerVersion({ binary, socketPath, env, timeoutMs }) : null,
  };
}

// --- Verdicts on the facts ------------------------------------------------

export type TmuxClientCheck =
  | { kind: "supported"; version: TmuxVersion }
  | { kind: "too_old"; version: TmuxVersion }
  | { kind: "unknown"; reason: "unreadable" | "no_answer" }
  | { kind: "missing" };

export function checkTmuxClient(fact: TmuxClientFact): TmuxClientCheck {
  if (fact.status === "missing") return { kind: "missing" };
  if (fact.status === "no_answer") return { kind: "unknown", reason: "no_answer" };
  const version = parseTmuxVersion(fact.output);
  if (!version) return { kind: "unknown", reason: "unreadable" };
  return isBelowTmuxMinimum(version) ? { kind: "too_old", version } : { kind: "supported", version };
}

/** One finding in start-up's shape (the caller adds the setting name). */
export type TmuxFinding = { level: "error" | "warning"; problem: string; fix: string };

/** The finding on the client: a refusal below the minimum, a warning when
 *  the version could not be read, nothing when tmux is missing or fine. */
export function tmuxClientFinding(check: TmuxClientCheck): TmuxFinding | null {
  const fix = `Run tmux -V as the service account; DeckTerm needs tmux ${MINIMUM_TEXT} or newer first on the service's PATH.`;
  switch (check.kind) {
    case "too_old":
      return {
        level: "error",
        problem: `tmux ${check.version.text} is older than ${MINIMUM_TEXT}, the oldest version DeckTerm supports (TMUX_BACKEND=1 keeps every terminal in tmux).`,
        fix: `Install tmux ${MINIMUM_TEXT} or newer and put it first on the service's PATH (Ubuntu 24.04's package is ${MINIMUM_TEXT}; scripts/build-tmux.sh builds a newer one in the home folder without root), then start again.`,
      };
    case "unknown":
      return {
        level: "warning",
        problem:
          check.reason === "no_answer"
            ? `tmux -V did not answer within ${TMUX_VERSION_TIMEOUT_MS} ms, so the tmux version was not checked.`
            : "The tmux version could not be read (tmux -V printed something unexpected), so it was not checked.",
        fix,
      };
    default:
      return null;
  }
}

/** A server version as it may be printed: a version-like word only. */
function shownServerVersion(version: string): string {
  const parsed = parseTmuxVersion(`tmux ${version}`);
  if (parsed) return `tmux ${parsed.text}`;
  return /^[A-Za-z0-9.+-]{1,32}$/.test(version) ? `tmux ${version}` : "an unknown version";
}

/** The finding on a client/server version split, or null when there is
 *  none (no server, or the same version). Always a warning: sessions in that
 *  server keep running, and refusing to start would not help them. */
export function tmuxSplitFinding(client: TmuxVersion, server: TmuxServerFact): TmuxFinding | null {
  const clientText = `tmux ${client.text}`;
  if (server.status === "none") return null;
  if (server.status === "answered") {
    const parsed = parseTmuxVersion(`tmux ${server.version}`);
    if (parsed && parsed.text === client.text) return null;
    const serverText = shownServerVersion(server.version);
    return {
      level: "warning",
      problem: `The tmux server already running on DeckTerm's socket is ${serverText}, but the tmux first on the service's PATH is ${clientText}; a tmux client cannot reliably attach to a server of another version, so terminals in that server may not open.`,
      fix: `Stop that tmux server before switching tmux versions (its sessions end), or put ${serverText === "an unknown version" ? "the tmux that started it" : serverText} first on the service's PATH.`,
    };
  }
  if (server.status === "unreachable") {
    return {
      level: "warning",
      problem: `${clientText}, the first on the service's PATH, cannot talk to the tmux server already running on DeckTerm's socket; that is what happens when the server is another tmux version.`,
      fix: "Stop that tmux server before switching tmux versions (its sessions end), or put the tmux that started it first on the service's PATH.",
    };
  }
  return {
    level: "warning",
    problem: `The tmux server already running on DeckTerm's socket did not answer within ${TMUX_VERSION_TIMEOUT_MS} ms, so its version was not compared with ${clientText}.`,
    fix: "Check whether that tmux server is stopped or stuck; DeckTerm needs a client and a server of the same tmux version.",
  };
}

/** The split as one doctor line (the command-line doctor and the Setup
 *  panel print the same text, so the panel shows it once). */
export function tmuxSplitMessage(client: TmuxVersion, server: TmuxServerFact): string | null {
  const finding = tmuxSplitFinding(client, server);
  return finding ? `${finding.problem} ${finding.fix}` : null;
}
