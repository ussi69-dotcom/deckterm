import type { Subprocess } from "bun";
import { constants as fsConstants } from "node:fs";
import { access, chmod, mkdir, readdir, rm, stat, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { basename, dirname, join, resolve } from "node:path";
import {
  isTmuxNoServerError,
  sanitizeTerminalEnv,
  readTmuxServerIdentity,
  scrubTmuxEnvironment,
  TmuxEnvironmentGuard,
  type TmuxCommandRunner,
  type TmuxScrubResult,
} from "./terminal-env";
import {
  parseTmuxWindowSize,
  resizeTmuxInOrder,
  syncTmuxSessionClients,
  TMUX_CLIENT_SIZES_FORMAT,
  tmuxClientsHaveSize,
  TmuxResizeRefusedError,
} from "../tmux-client-size";
import {
  buildTmuxSessionName,
  getTmuxSessionPrefix,
} from "../tmux-session-names";
import {
  tmuxArgumentLiteral,
  tmuxFormatLiteral,
  tmuxPipeCommandLiteral,
} from "../tmux-format";
import { runBoundedCommand, type BoundedCommandResult } from "./bounded-command";
import { countHostRead } from "./host-read-counter";
import { decodeLogBytes, logTextEndOffset } from "./terminal-output-decoder";
import { PIPE_LOG_READ_CAP_BYTES } from "./pipe-log-drain";
import {
  parseTmuxScrollState,
  TMUX_SCROLL_STATE_FORMAT,
  type TmuxScrollState,
} from "./tmux-scroll-state";
import type {
  TerminalBackend,
  TerminalBackendAttachOptions,
  TerminalBackendAttachResult,
  TerminalBackendSession,
  TerminalScrollCallOptions,
  TerminalScrollDirection,
  TerminalCreateSessionOptions,
} from "./terminal-backend";

export type TmuxSessionInfo = {
  cwd: string;
  cols: number;
  rows: number;
  panePid: number;
  paneCurrentCommand: string;
};

export type TmuxPipeDelta = {
  chunk: string;
  offset: number;
  /** True when the reader jumped over output it did not read (a log's
   *  freed part, or a reader further behind than the part kept), so the
   *  chunk does not continue the previous one: a caller drops any partial
   *  escape it carried. */
  skipped?: boolean;
  /** True when the log holds more than this read took (a read takes at most
   *  PIPE_LOG_READ_CAP_BYTES): the caller reads again at once. */
  more?: boolean;
};

/**
 * How far behind the end of its log a shared-server reader may be before it
 * jumps to the newest part, by default: half the default pipe log ceiling
 * (DECKTERM_PIPE_LOG_MAX_MB, 16), the part the trimmer keeps for an offset
 * held across a detach (services/pipe-log-trim.ts). The server passes the
 * half of the ceiling it runs with.
 */
export const DEFAULT_PIPE_LOG_KEEP_BYTES = 8 * 1024 * 1024;

export type TmuxSessionLiveness = "alive" | "missing" | "unknown";

// A healthy server answers has-session in milliseconds; a wedged one (e.g.
// SIGSTOPped) would otherwise block the caller forever.
export const TMUX_LIVENESS_TIMEOUT_MS = 5_000;

// Limits S11, part 3: every tmux call on the session list, start-up and
// attach paths is bounded. A healthy server answers in milliseconds; past this
// the tmux client (never the server) is killed and the call reports no answer.
export const TMUX_QUERY_TIMEOUT_MS = 5_000;

/** The tmux server did not answer within the time limit. "Cannot tell" is
 *  never "missing": a caller must not end a session because of this. */
export class TmuxNoAnswerError extends Error {
  constructor(what: string, timeoutMs: number) {
    super(`tmux did not answer ${what} within ${timeoutMs} ms (stopped or wedged server?)`);
    this.name = "TmuxNoAnswerError";
  }
}

/** What one list-sessions call says about every session at once. */
export type TmuxSessionListing =
  | { kind: "listed"; names: Set<string> }
  | { kind: "no_server" }
  | { kind: "unknown" };

/**
 * Classifies one `tmux has-session` run. tmux exits 1 both when the session
 * is gone and when it cannot reach the server at all, so the exit code alone
 * cannot tell "ended" from "unreachable". Only these messages prove absence:
 * - `can't find session: …` — the server answered without that session;
 * - `no server running on …` — the socket is stale (ECONNREFUSED);
 * - `error connecting to … (No such file or directory)` — no socket file,
 *   so no server (the same end-don't-adopt policy as an unrecoverable row).
 * Everything else — EACCES, protocol mismatch after a tmux upgrade, a lost
 * server, a probe we killed on timeout — is "unknown".
 */
export function classifyTmuxHasSession({
  exitCode,
  stderr,
  timedOut = false,
}: {
  exitCode: number | null;
  stderr: string;
  timedOut?: boolean;
}): TmuxSessionLiveness {
  if (timedOut) return "unknown";
  if (exitCode === 0) return "alive";
  if (
    /^can't find session/m.test(stderr) ||
    /^no server running on /m.test(stderr) ||
    /^error connecting to .* \(No such file or directory\)$/m.test(stderr)
  ) {
    return "missing";
  }
  return "unknown";
}

/**
 * The directory to spawn a `tmux attach-session` client in: the first
 * candidate that is an existing directory, else "/". The client's own cwd
 * does not matter to the tmux session it attaches to, but posix_spawn fails
 * with ENOENT for a missing cwd — and a terminal's recorded creation
 * directory (e.g. a removed task worktree) can vanish while its session
 * lives on, which would make the session impossible to re-attach.
 */
export async function resolveAttachSpawnCwd(
  candidates: Array<string | null | undefined>,
): Promise<string> {
  for (const candidate of candidates) {
    if (!candidate) continue;
    try {
      if ((await stat(candidate)).isDirectory()) return candidate;
    } catch {
      // Missing or unreadable: try the next one.
    }
  }
  return "/";
}

/**
 * The working folder of every tmux client DeckTerm starts (unless a call
 * names its own). A tmux server started by `new-session` keeps the folder of
 * the client that started it for as long as it runs, and it outlives DeckTerm
 * (KillMode=process). DeckTerm itself runs from a release folder that a later
 * deploy removes, so a server started from there ended up in a removed
 * folder, and tmux 3.8 then started every new pane there (see
 * buildPaneStartCommand). "/" is never removed.
 */
export const TMUX_CLIENT_CWD = "/";

/** The env program used to start the pane's first program in "/" (coreutils env -C). */
export const PANE_ENV_PROGRAM = "/usr/bin/env";

/** The POSIX shell that changes a new pane into its folder. */
export const PANE_SH_PROGRAM = "/bin/sh";

/**
 * The script of the start wrapper (`sh -c <script> deckterm-start <folder>
 * <command...>`). It does what tmux itself does when it can (spawn.c):
 * it changes into the folder asked for; when that is not an absolute path or
 * cannot be entered, into the home folder (only when that is an absolute
 * path), then into "/". Each change is `cd -P` (the real folder, as
 * chdir() does) with CDPATH empty for that one cd, so a CDPATH of the
 * pane's environment never picks another folder; the command still gets the
 * CDPATH it had. PWD is then the path that was asked for when that change
 * worked (as tmux sets it), else the home folder or "/". OLDPWD is
 * forgotten, and the shell replaces itself with the command, so the command
 * is still the pane's own process. Every argument arrives as its own argv
 * entry: no folder name or command is ever parsed by this shell.
 */
export const PANE_START_SCRIPT = [
  'if case "$1" in /*) CDPATH= cd -P -- "$1" 2>/dev/null;; *) false;; esac; then PWD=$1',
  'elif case "$HOME" in /*) CDPATH= cd -P -- "$HOME" 2>/dev/null;; *) false;; esac; then PWD=$HOME',
  "else cd /; PWD=/",
  "fi",
  'export PWD; unset OLDPWD; shift; exec "$@"',
].join("\n");

/**
 * The command a new pane runs, so that it never starts in the tmux server's
 * own folder.
 *
 * tmux 3.8 changes into the folder given with `new-session -c` only when it
 * can read its own working folder first (spawn.c reads it with getcwd() to
 * change back afterwards, and skips the change when that fails); it then
 * falls back to nothing, not even the home folder. A server that already
 * runs in a removed folder (production's has since a deploy removed its
 * release folder, and it must keep running: it holds the sessions) would
 * start every new pane in that removed folder, whatever -c says. So the pane
 * changes folder itself, in every case, through one small start wrapper
 * (PANE_START_SCRIPT, run by /bin/sh): one mechanism for an argument list, a
 * command line, a missing or relative folder, and any name a folder can
 * have.
 *
 * - The wrapper is started through `env -C /` when this machine's env has
 *   -C: the shell then starts in "/", which exists, instead of in the
 *   removed folder, where dash and bash print "getcwd() failed" before they
 *   run a single line. Without -C the wrapper still lands in the right
 *   folder; the shell may print that one warning line first.
 * - A command given as one string is a command line that tmux runs through
 *   its default shell (`<default-shell> -c <line>`, spawn.c); it is handed to
 *   that same shell the same way, so it keeps its meaning.
 * - Without /bin/sh (`shAvailable` false) the command stays as it is.
 */
export function buildPaneStartCommand({
  cwd,
  command,
  defaultShell,
  envCanChangeFolder,
  shAvailable,
}: {
  cwd: string;
  command: string[];
  /** The shell tmux would run a one-string command line with. */
  defaultShell: string;
  envCanChangeFolder: boolean;
  shAvailable: boolean;
}): string[] {
  if (!shAvailable || command.length === 0) return command;
  const program =
    command.length === 1 ? [defaultShell, "-c", command[0]] : command;
  return [
    ...(envCanChangeFolder ? [PANE_ENV_PROGRAM, "-C", "/"] : []),
    PANE_SH_PROGRAM,
    "-c",
    PANE_START_SCRIPT,
    "deckterm-start",
    cwd,
    ...program,
  ];
}

async function isExecutableFile(path: string): Promise<boolean> {
  try {
    await access(path, fsConstants.X_OK);
    return (await stat(path)).isFile();
  } catch {
    return false;
  }
}

/** tmux's checkshell (tmux.c): an absolute path to an executable that is not tmux. */
async function tmuxAcceptsShell(shell: string | undefined): Promise<boolean> {
  if (!shell || !shell.startsWith("/")) return false;
  if (basename(shell) === "tmux") return false;
  return isExecutableFile(shell);
}

/** True when this machine's env can change folder (`env -C`, coreutils 8.28+). */
async function envCanChangeFolder(): Promise<boolean> {
  try {
    // env -C needs a command: a second env, which prints the (empty) list.
    const proc = Bun.spawn([PANE_ENV_PROGRAM, "-i", "-C", "/", PANE_ENV_PROGRAM], {
      cwd: TMUX_CLIENT_CWD,
      stdin: "ignore",
      stdout: "ignore",
      stderr: "ignore",
    });
    return (await proc.exited) === 0;
  } catch {
    return false;
  }
}

export type TmuxTerminalBackendOptions = {
  namespace: string;
  socketPath: string;
  pipeDir?: string;
  shellCommandResolver: () => Promise<string[]>;
  env?: Record<string, string | undefined>;
  // When true, refuse to let tmux start the server implicitly. See
  // assertExternalServerRunning() for why that matters in production.
  requireExternalServer?: boolean;
  // tmux config file passed as `-f` to every tmux call (only the call that
  // starts the server reads it). Unset in production, which keeps tmux's
  // default config lookup; tests pass /dev/null so a private server never
  // loads the developer's own ~/.tmux.conf.
  configFile?: string;
  // Hard deadline for each tmux call the scroll controller makes; past it the
  // tmux client is killed (SIGKILL). Default SCROLL_TMUX_TIMEOUT_MS.
  scrollCommandTimeoutMs?: number;
  // Hard deadline for each other bounded tmux call (session info, capture,
  // listing, attach preparation). Default TMUX_QUERY_TIMEOUT_MS.
  queryTimeoutMs?: number;
  // How far behind the end of a pipe log a reader may be before readPipeDelta
  // moves it to the newest part (never less than one read cap). Default
  // DEFAULT_PIPE_LOG_KEEP_BYTES.
  pipeLogKeepBytes?: number;
  // Where the pipe log trimmer has freed a log up to (a punched hole, read as
  // zeros), or 0, for the log as it is now (its size): a record larger than
  // the size is of an earlier log on the same path and counts as 0.
  // readPipeDelta never reads below it. Default: nothing freed.
  pipeLogFreedTo?: (pipePath: string, size: number) => number;
};

// A tmux scroll call (display-message, copy-mode, send -X) answers in
// milliseconds; one that takes seconds is talking to a wedged server.
export const SCROLL_TMUX_TIMEOUT_MS = 3_000;

type ScrollTmuxResult = { code: number | null; stdout: string };

export class TmuxServerUnavailableError extends Error {
  readonly socketPath: string;

  constructor(socketPath: string) {
    super(
      `no tmux server on ${socketPath}. The server runs in its own systemd ` +
        `unit so that sessions survive a backend restart; starting it here ` +
        `would put it back inside deckterm.service's control group, where the ` +
        `next restart destroys every session. Start it with: ` +
        `systemctl --user start deckterm-tmux.service`,
    );
    this.name = "TmuxServerUnavailableError";
    this.socketPath = socketPath;
  }
}

/**
 * HTTP answer for a new terminal refused by TmuxServerUnavailableError, or
 * null for other errors. The error's own message names the socket and is for
 * the server's log only.
 */
export function tmuxServerUnavailableResponse(
  err: unknown,
): { status: 503; body: { error: string; reason: string } } | null {
  if (!(err instanceof TmuxServerUnavailableError)) return null;
  return {
    status: 503,
    body: {
      error:
        "A new terminal cannot be opened: the tmux server of this DeckTerm " +
        "is not running. An administrator has to start its unit " +
        "(deckterm-tmux.service).",
      reason: "tmux_server_not_running",
    },
  };
}

// tmux's own default is 2,000 lines (reasons on ensureServerOptions below).
// createSession also sets it in front of new-session, see there.
const TMUX_HISTORY_LIMIT_COMMAND: readonly string[] = Object.freeze([
  "set-option",
  "-g",
  "history-limit",
  "10000",
]);

// The server-wide options DeckTerm sets on its own tmux servers, as one tmux
// command sequence (ensureServerOptions, applyServerOptionsIfRunning; the
// reasons are on ensureServerOptions below). tmux ends a sequence at the
// first command that fails, so the three clipboard commands come first:
// nothing before them can keep them from running (S12b review point 1).
export const TMUX_SERVER_OPTION_COMMANDS: readonly string[] = Object.freeze([
  "set-option",
  "-sq",
  "get-clipboard",
  "off",
  ";",
  "set-option",
  "-s",
  "set-clipboard",
  "external",
  ";",
  "if-shell",
  "-F",
  "#{==:#{get-clipboard},off}",
  "set-option -s set-clipboard on",
  ";",
  ...TMUX_HISTORY_LIMIT_COMMAND,
  ";",
  "set-option",
  "-g",
  "mouse",
  "off",
  ";",
  "set-option",
  "-gq",
  "copy-mode-line-numbers",
  "off",
  ";",
  "set-option",
  "-gq",
  "theme",
  "terminal",
]);

export class TmuxTerminalBackend implements TerminalBackend {
  readonly mode = "tmux" as const;
  readonly supportsScrollControl = true;
  readonly namespace: string;
  readonly socketPath: string;
  readonly pipeDir: string;
  private readonly shellCommandResolver: () => Promise<string[]>;
  private readonly baseEnv: Record<string, string | undefined>;
  private readonly requireExternalServer: boolean;
  private readonly configFile: string | undefined;
  private readonly scrollCommandTimeoutMs: number;
  private readonly queryTimeoutMs: number;
  readonly pipeLogKeepBytes: number;
  private readonly pipeLogFreedTo: (pipePath: string, size: number) => number;
  private socketDirectoryReady: Promise<void> | null = null;
  // Asked once per process: whether env can change folder, and whether
  // /bin/sh is there (buildPaneStartCommand).
  private envChdirSupport: Promise<boolean> | null = null;
  private shSupport: Promise<boolean> | null = null;
  // Gate in front of new-session: refuses to create a shell while the
  // server's environment has not been verified free of service secrets.
  private readonly runTmuxCommand: TmuxCommandRunner = async (args) => {
    const proc = await this.spawnTmux(args, {
      stdout: "pipe",
      stderr: "pipe",
      stdin: "ignore",
    });
    const [stdout, stderr] = await Promise.all([
      new Response((proc as any).stdout).text(),
      new Response((proc as any).stderr).text(),
    ]);
    return { code: await proc.exited, stdout, stderr };
  };
  private readonly environmentGuard = new TmuxEnvironmentGuard(
    () => scrubTmuxEnvironment(this.runTmuxCommand),
    () => readTmuxServerIdentity(this.runTmuxCommand),
  );

  constructor(options: TmuxTerminalBackendOptions) {
    this.namespace = options.namespace;
    // Absolute, because every tmux call now runs from / (TMUX_CLIENT_CWD):
    // a relative path would be read against / instead of DeckTerm's folder.
    this.socketPath = resolve(options.socketPath);
    this.pipeDir = resolve(options.pipeDir || "/tmp/deckterm-tmux-pipes");
    this.shellCommandResolver = options.shellCommandResolver;
    this.baseEnv = options.env || process.env;
    this.requireExternalServer = options.requireExternalServer === true;
    this.configFile = options.configFile
      ? resolve(options.configFile)
      : undefined;
    this.scrollCommandTimeoutMs =
      options.scrollCommandTimeoutMs ?? SCROLL_TMUX_TIMEOUT_MS;
    this.queryTimeoutMs = options.queryTimeoutMs ?? TMUX_QUERY_TIMEOUT_MS;
    this.pipeLogKeepBytes = Math.max(
      PIPE_LOG_READ_CAP_BYTES,
      options.pipeLogKeepBytes ?? DEFAULT_PIPE_LOG_KEEP_BYTES,
    );
    this.pipeLogFreedTo = options.pipeLogFreedTo ?? (() => 0);
  }

  /**
   * baseEnv minus the service-only variables (terminal-env.ts). Everything
   * that can start the tmux server or reach a shell uses this. Computed per
   * call so it follows baseEnv (process.env by default) like before.
   */
  private get shellEnv(): Record<string, string | undefined> {
    return sanitizeTerminalEnv(this.baseEnv);
  }

  /**
   * Fails fast when the tmux server is expected to be supplied by its own
   * systemd unit but is not running.
   *
   * Only `new-session` starts a tmux server implicitly, so this is the one
   * place that needs the check — and it is exactly the place where an implicit
   * start would silently reintroduce the bug this design exists to prevent: a
   * server parented by the backend, inside deckterm.service's control group,
   * destroyed together with the service on the next restart.
   *
   * `list-sessions` exits 0 against a running server even when it holds no
   * sessions (the unit sets `exit-empty off` precisely so an idle server stays
   * up), and nonzero when no server answers the socket.
   */
  private async assertExternalServerRunning(): Promise<void> {
    if (!this.requireExternalServer) {
      return;
    }
    const proc = await this.spawnTmux(["list-sessions"], {
      stdout: "pipe",
      stderr: "pipe",
    });
    if ((await proc.exited) !== 0) {
      throw new TmuxServerUnavailableError(this.socketPath);
    }
  }

  async createSession(
    id: string,
    cwd: string,
    cols: number,
    rows: number,
    ownerId: string,
    ownerEmail: string,
    options: TerminalCreateSessionOptions = {},
  ): Promise<TerminalBackendSession> {
    const sessionName = buildTmuxSessionName({
      namespace: this.namespace,
      terminalId: id,
    });
    // An operator's attached view (design 2026-11-14) runs a server-built
    // argv instead of the shell: more than one argument, so tmux execs it
    // directly and no shell parses it.
    const command = options.command;
    if (command && (command.length < 2 || command.some((arg) => typeof arg !== "string"))) {
      throw new Error("A pane command must be an argv of two or more strings");
    }
    const shellCommand = command ?? (await this.shellCommandResolver());
    // A first word that starts with a dash would be read as an option (by
    // tmux when the command is passed as it is, by the wrapper's exec).
    if (typeof shellCommand[0] === "string" && shellCommand[0].startsWith("-")) {
      throw new Error("A pane command cannot start with a dash: its first word must be the program to run");
    }
    await this.assertExternalServerRunning();
    // Throws TmuxEnvironmentUnverifiedError (HTTP 503) when the server may
    // still hold service secrets; the next create tries again. Re-scrubs
    // whenever a different server answers the socket than the one verified.
    // Known gap (operator decision 2026-10-22): BrokeredTmuxBackend (per-uid
    // servers, DECKTERM_OS_ISOLATION=1, off on dev and prod) has no such
    // gate; the broker builds each child environment from scratch.
    await this.environmentGuard.ensureVerified();
    // The pane changes into its folder itself, so it never starts in the
    // tmux server's own folder, even when that was removed
    // (buildPaneStartCommand).
    this.envChdirSupport ??= envCanChangeFolder();
    this.shSupport ??= isExecutableFile(PANE_SH_PROGRAM);
    const paneCommand = buildPaneStartCommand({
      cwd,
      command: shellCommand,
      defaultShell:
        shellCommand.length === 1 ? await this.paneDefaultShell() : PANE_SH_PROGRAM,
      envCanChangeFolder: await this.envChdirSupport,
      shAvailable: await this.shSupport,
    });
    const createProc = await this.spawnTmux(
      [
        // A window's history limit is read when the window is made, and a
        // tmux before 3.8 never applies a later change to a window that
        // exists. When this new-session starts the server, the options set
        // after it (ensureServerOptions) come too late for its first window,
        // which would keep tmux's 2,000 lines for its whole life: the first
        // terminal after a restart, often an agent that runs for days. So
        // the limit goes first, in the same tmux invocation, before the
        // session exists. On a running server it repeats today's value.
        ...TMUX_HISTORY_LIMIT_COMMAND,
        ";",
        "new-session",
        "-d",
        "-s",
        sessionName,
        "-x",
        String(cols),
        "-y",
        String(rows),
        "-c",
        // tmux expands -c as a format: a folder name must arrive literally.
        // Every argument from here on is data, and tmux reads one that ends
        // in ";" as the end of its command: tmuxArgumentLiteral escapes it.
        tmuxArgumentLiteral(tmuxFormatLiteral(cwd)),
        ...paneCommand.map(tmuxArgumentLiteral),
      ],
      {
        // new-session is the call that may start the tmux server, and the
        // server hands its environment to every pane it ever creates.
        env: {
          ...this.shellEnv,
          TERM: "xterm-256color",
          COLORTERM: "truecolor",
        },
      },
    );
    const createCode = await createProc.exited;

    if (options.noPipe) {
      // Before the pipe is armed below: ensurePipeCapture reads this and
      // never writes a transcript of this session. Fail closed: a mark that
      // cannot be set and read back ends the session instead of letting a
      // transcript start.
      const markProc = await this.spawnTmux(
        ["set-option", "-t", sessionName, NO_PIPE_OPTION, "1"],
        { stdout: "pipe", stderr: "pipe" },
      );
      const markCode = await markProc.exited;
      const readProc = await this.spawnTmux(
        ["show-options", "-v", "-t", sessionName, NO_PIPE_OPTION],
        { stdout: "pipe", stderr: "pipe" },
      );
      const readBack = (
        await new Response((readProc as any).stdout).text()
      ).trim();
      await readProc.exited;
      if (markCode !== 0 || readBack !== "1") {
        const killProc = await this.spawnTmux(
          ["kill-session", "-t", sessionName],
          { stdout: "pipe", stderr: "pipe" },
        );
        await killProc.exited;
        throw new Error("Could not mark the session as transcript-free");
      }
    }

    let pipe: { pipePath: string | null; pipeOffset: number };
    try {
      await this.hideStatusBar(sessionName);
      await this.ensureServerOptions();
      await this.resizeSession(sessionName, cols, rows);
      pipe = await this.ensurePipeCapture(sessionName);
    } catch (err) {
      // The caller records nothing for a create that failed, so a session
      // this call has just made would run on with no row and no view of it.
      // End it (bounded, best effort; only when new-session itself
      // succeeded, so a session that was there before is never touched).
      if (createCode === 0) {
        await this.runBoundedTmux(["kill-session", "-t", sessionName], {
          timeoutMs: this.queryTimeoutMs,
        }).catch(() => undefined);
      }
      throw err;
    }
    const { pipePath, pipeOffset } = pipe;

    return {
      id,
      mode: this.mode,
      sessionName,
      cwd,
      cols,
      rows,
      ownerId,
      ownerEmail,
      pipePath,
      pipeOffset,
    };
  }

  async attach(
    sessionName: string,
    options: TerminalBackendAttachOptions,
  ): Promise<TerminalBackendAttachResult> {
    await this.hideStatusBar(sessionName);
    await this.resizeSession(sessionName, options.cols, options.rows);
    const { pipePath, pipeOffset } = await this.ensurePipeCapture(sessionName);

    const spawnCwd = await resolveAttachSpawnCwd([
      options.cwd,
      this.baseEnv.HOME,
      process.env.HOME,
    ]);
    const proc = await this.spawnTmux(["attach-session", "-t", sessionName], {
      cwd: spawnCwd,
      env: {
        ...this.shellEnv,
        ...options.env,
        TERM: "xterm-256color",
        COLORTERM: "truecolor",
        COLUMNS: String(options.cols),
        LINES: String(options.rows),
      },
      terminal: options.terminal,
      onExit: options.onExit,
    } as any);

    await this.resizeSession(sessionName, options.cols, options.rows, {
      waitForClient: options.waitForClient,
    });

    return { proc, pipePath, pipeOffset };
  }

  /** Throws TmuxNoAnswerError when the server does not answer in time. */
  async capture(sessionName: string): Promise<string> {
    const res = await this.queryTmux(
      ["capture-pane", "-ep", "-S", "-10000", "-t", sessionName],
      "capture-pane",
    );
    return res.stdout;
  }

  // Bounded like the scroll commands: a wedged tmux server must not stall the
  // pipe pump that calls this every tick.
  async captureVisible(sessionName: string): Promise<string | null> {
    const res = await this.runScrollTmux([
      "capture-pane",
      "-p",
      "-t",
      sessionName,
    ]);
    return res.code === 0 ? res.stdout : null;
  }

  /** Throws TmuxResizeRefusedError when tmux did not take the size. */
  async resize(
    sessionName: string,
    cols: number,
    rows: number,
    options: { waitForClient?: boolean } = {},
  ): Promise<void> {
    const code = await this.resizeSession(sessionName, cols, rows, options);
    if (code !== 0) throw new TmuxResizeRefusedError(code);
  }

  // Sizes the window and every client attached to it; answers the
  // exit code of the window's resize. A create or an attach goes on whatever
  // it is: when the session is not there, the attach client itself ends.
  private async resizeSession(
    sessionName: string,
    cols: number,
    rows: number,
    options: { waitForClient?: boolean } = {},
  ): Promise<number | null> {
    const code = await this.resizeWindow(sessionName, cols, rows);

    await syncTmuxSessionClients(sessionName, cols, rows, {
      waitForClient: options.waitForClient,
      socketPath: this.socketPath,
      timeoutMs: this.queryTimeoutMs,
      env: this.shellEnv,
    });
    return code;
  }

  // Resize for a live attach client without tmux ever seeing a window
  // smaller than the client (that draws a '│···' fill frame at the client
  // size, which wraps into the browser's scrollback when the xterm has
  // already shrunk — bug R1). Order: grow the window where it grows, resize
  // the client PTY and wait until tmux has taken the new client size, then
  // set the window to the final size (resizeTmuxInOrder). Callers serialize per
  // terminal. Throws TmuxResizeRefusedError when tmux did not take the size,
  // and TmuxNoAnswerError when it does not answer: a page that reconnects waits
  // for this before its replay.
  async resizeAttached(
    sessionName: string,
    cols: number,
    rows: number,
    resizeClient: () => void,
  ): Promise<void> {
    await resizeTmuxInOrder(
      {
        readWindowSize: () => this.readWindowSize(sessionName),
        resizeWindow: (size) =>
          this.resizeWindow(sessionName, size.cols, size.rows),
        resizeClient,
        waitForClient: async () => {
          await syncTmuxSessionClients(sessionName, cols, rows, {
            socketPath: this.socketPath,
            timeoutMs: this.queryTimeoutMs,
            env: this.shellEnv,
          });
          await this.waitForClientSize(sessionName, cols, rows);
        },
      },
      { cols, rows },
    );
  }

  private async readWindowSize(
    sessionName: string,
  ): Promise<{ cols: number; rows: number } | null> {
    const { stdout } = await this.queryTmux(
      [
        "display-message",
        "-p",
        "-t",
        sessionName,
        "#{window_width} #{window_height}",
      ],
      "display-message window size",
    );
    return parseTmuxWindowSize(stdout);
  }

  // tmux learns a client's new size from SIGWINCH asynchronously; bounded
  // wait (about 200 ms) so a stuck client never stalls the resize queue.
  private async waitForClientSize(
    sessionName: string,
    cols: number,
    rows: number,
  ): Promise<void> {
    for (let attempt = 0; attempt < 8; attempt++) {
      const { stdout } = await this.queryTmux(
        ["list-clients", "-F", TMUX_CLIENT_SIZES_FORMAT],
        "list-clients",
      );
      if (tmuxClientsHaveSize(stdout, sessionName, cols, rows)) return;
      await new Promise((resolve) => setTimeout(resolve, 25));
    }
  }

  /**
   * Sizes the window and answers the exit code. The panes are left to tmux: a
   * single pane always fills its window, and a split keeps its layout. Sizing
   * the active pane as well (resize-pane) would squeeze the other panes of a
   * split window and end a pane's zoom.
   */
  private async resizeWindow(
    sessionName: string,
    cols: number,
    rows: number,
  ): Promise<number | null> {
    const { code } = await this.queryTmux(
      ["resize-window", "-t", sessionName, "-x", String(cols), "-y", String(rows)],
      "resize-window",
    );
    return code;
  }

  /**
   * One tmux call for the scroll controller, with a hard timeout and the
   * caller's abort signal: either one kills the tmux client (SIGKILL), and
   * the result only arrives once the process is gone. A signal that is
   * already aborted spawns nothing. code null = not run, killed or failed.
   */
  private async runScrollTmux(
    args: string[],
    options: TerminalScrollCallOptions = {},
  ): Promise<ScrollTmuxResult> {
    const res = await this.runBoundedTmux(args, {
      timeoutMs: this.scrollCommandTimeoutMs,
      signal: options.signal,
    });
    return { code: res.code, stdout: res.stdout };
  }

  /**
   * One tmux call with a hard timeout (and the caller's abort signal): either
   * kills the tmux client (SIGKILL), never the server, and the result only
   * arrives once the client is gone. The client hands its stdout to the
   * server, so a client killed while the server is wedged leaves the pipe
   * open: the read after exit is bounded too (services/bounded-command.ts).
   *
   * Here and in spawnTmux the host monitor's counts of the questions to DeckTerm's own tmux
   * server are taken (host-read-counter.ts). The tmux servers of people with accounts of their
   * own are asked through the root helper (brokered-tmux-backend.ts); those are not counted.
   */
  private async runBoundedTmux(
    args: string[],
    {
      timeoutMs,
      signal,
      stderr = false,
    }: { timeoutMs: number; signal?: AbortSignal; stderr?: boolean },
  ): Promise<BoundedCommandResult> {
    await this.ensureSocketDirectory();
    const config = this.configFile ? ["-f", this.configFile] : [];
    // With a signal that is aborted already no program is started.
    const read = signal?.aborted ? null : countHostRead("own-tmux");
    let outcome: "whole" | "part" | "failed" = "failed";
    try {
      const res = await runBoundedCommand(["tmux", ...config, "-S", this.socketPath, ...args], {
        env: this.shellEnv,
        // From / like every tmux client (TMUX_CLIENT_CWD).
        cwd: TMUX_CLIENT_CWD,
        timeoutMs,
        signal,
        stderr,
      });
      // Any exit code is tmux's answer. One that its caller called off did not fail.
      if (res.code !== null) outcome = "whole";
      else if (signal?.aborted && !res.timedOut) outcome = "part";
      return res;
    } finally {
      read?.end(outcome);
    }
  }

  /** A bounded tmux call that throws TmuxNoAnswerError on no answer. */
  private async queryTmux(
    args: string[],
    what: string,
    { stderr = false }: { stderr?: boolean } = {},
  ): Promise<BoundedCommandResult> {
    const res = await this.runBoundedTmux(args, {
      timeoutMs: this.queryTimeoutMs,
      stderr,
    });
    if (res.timedOut) throw new TmuxNoAnswerError(what, this.queryTimeoutMs);
    return res;
  }

  async scrollHistory(
    sessionName: string,
    direction: TerminalScrollDirection,
    lines: number,
    options: TerminalScrollCallOptions = {},
  ): Promise<boolean> {
    const count = Math.max(1, Math.min(100, Math.trunc(lines)));
    // Alternate-screen panes have no tmux history: copy-mode there is an
    // empty [0/0] dead end that also steals subsequent input. Refuse.
    const paneState = await this.runScrollTmux(
      ["display-message", "-p", "-t", sessionName, "#{alternate_on}"],
      options,
    );
    if (paneState.code !== 0 || paneState.stdout.trim() === "1") return false;
    if (direction === "up") {
      const copyMode = await this.runScrollTmux(
        ["copy-mode", "-e", "-t", sessionName],
        options,
      );
      if (copyMode.code !== 0) return false;
    }

    const scroll = await this.runScrollTmux(
      [
        "send-keys",
        "-X",
        "-N",
        String(count),
        "-t",
        sessionName,
        direction === "up" ? "scroll-up" : "scroll-down",
      ],
      options,
    );
    return scroll.code === 0;
  }

  async readScrollState(
    sessionName: string,
    options: TerminalScrollCallOptions = {},
  ): Promise<TmuxScrollState | null> {
    const res = await this.runScrollTmux(
      ["display-message", "-p", "-t", sessionName, TMUX_SCROLL_STATE_FORMAT],
      options,
    );
    if (res.code !== 0) return null;
    return parseTmuxScrollState(res.stdout);
  }

  // `goto-line N` puts the view N lines above the live bottom (tmux clamps it
  // to the history), as long as copy-mode-line-numbers stays off (pinned in
  // ensureServerOptions). It never leaves copy-mode itself, even at 0, so 0
  // exits explicitly.
  async scrollToPosition(
    sessionName: string,
    position: number,
    options: TerminalScrollCallOptions = {},
  ): Promise<boolean> {
    const target = Math.trunc(position);
    if (!Number.isFinite(target) || target <= 0) {
      return this.exitScroll(sessionName, options);
    }
    const state = await this.readScrollState(sessionName, options);
    // Same dead end as scrollHistory: no copy-mode on the alternate screen.
    if (!state || state.altScreen) return false;
    const res = await this.runScrollTmux(
      [
        "copy-mode",
        "-e",
        "-t",
        sessionName,
        ";",
        "send-keys",
        "-X",
        "-t",
        sessionName,
        "goto-line",
        String(target),
      ],
      options,
    );
    return res.code === 0;
  }

  // `copy-mode -q` exits every mode and returns 0 when there is none, unlike
  // `send -X cancel` (rc 1 "not in a mode").
  async exitScroll(
    sessionName: string,
    options: TerminalScrollCallOptions = {},
  ): Promise<boolean> {
    const res = await this.runScrollTmux(
      ["copy-mode", "-q", "-t", sessionName],
      options,
    );
    return res.code === 0;
  }

  async cancelScroll(
    sessionName: string,
    options: TerminalScrollCallOptions = {},
  ): Promise<boolean> {
    const res = await this.runScrollTmux(
      ["send-keys", "-X", "-t", sessionName, "cancel"],
      options,
    );
    return res.code === 0;
  }

  async kill(sessionName: string): Promise<void> {
    // `=` asks for an exact name: a bare target also matches the start of
    // another session's name when this one is gone.
    const killProc = await this.spawnTmux(["kill-session", "-t", `=${sessionName}`]);
    const exitCode = await killProc.exited;
    if (exitCode !== 0) {
      throw new Error(
        `tmux kill-session returned ${exitCode} for ${sessionName}`,
      );
    }
    // The log is a full transcript of the session; once the session is gone
    // nothing reads it again, and it used to accumulate forever.
    await rm(this.getPipePath(sessionName), { force: true });
  }

  /**
   * Ends one session by its exact name, with its own limit: the tmux client
   * is killed (SIGKILL) at the limit, never the server
   * (services/bounded-command.ts). "ended": tmux ended it, and its pipe log
   * is deleted as kill() does; "failed": tmux refused (no such session, or
   * no server); "no_answer": no answer within the limit.
   */
  async stopSessionExact(
    sessionName: string,
    timeoutMs: number,
  ): Promise<"ended" | "failed" | "no_answer"> {
    const res = await this.runBoundedTmux(
      ["kill-session", "-t", `=${sessionName}`],
      { timeoutMs },
    );
    if (res.timedOut) return "no_answer";
    if (res.code !== 0) return "failed";
    await this.deletePipeLog(sessionName);
    return "ended";
  }

  /**
   * Deletes the pipe log of one session that is proven gone. The log is a full
   * transcript of the session, and nothing reads it again. One that cannot be
   * deleted now is left to pruneOrphanPipeLogs.
   */
  async deletePipeLog(sessionName: string): Promise<void> {
    await rm(this.getPipePath(sessionName), { force: true }).catch(() => {});
  }

  /**
   * Deletes this namespace's `<session prefix>_*.log` pipe logs whose tmux
   * session no longer exists. Sessions that ended while the service was down
   * (or before logs were deleted on kill) leave these behind. Does nothing
   * unless the tmux server answers: an unreachable server lists no sessions,
   * which must not be read as "every log is an orphan". Returns the count.
   */
  async pruneOrphanPipeLogs(): Promise<number> {
    const listing = await this.runBoundedTmux(
      ["list-sessions", "-F", "#{session_name}"],
      { timeoutMs: this.queryTimeoutMs },
    );
    if (listing.code !== 0) return 0;
    const output = listing.stdout;
    const live = new Set(
      output
        .trim()
        .split("\n")
        .filter(Boolean)
        .map((name) => `${name}.log`),
    );
    let entries: string[];
    try {
      entries = await readdir(this.pipeDir);
    } catch {
      return 0;
    }
    const prefix = `${getTmuxSessionPrefix(this.namespace)}_`;
    let removed = 0;
    for (const entry of entries) {
      if (!entry.startsWith(prefix) || !entry.endsWith(".log")) {
        continue;
      }
      if (live.has(entry)) continue;
      await rm(join(this.pipeDir, entry), { force: true });
      removed += 1;
    }
    return removed;
  }

  /** Throws TmuxNoAnswerError when the server does not answer in time. */
  async listSessions(prefix?: string): Promise<string[]> {
    const result = await this.queryTmux(
      ["list-sessions", "-F", "#{session_name}"],
      "list-sessions",
    );
    const output = result.stdout;
    return output
      .trim()
      .split("\n")
      .filter(Boolean)
      .filter((sessionName) => !prefix || sessionName.startsWith(`${prefix}_`));
  }

  /**
   * Every session at once, from one bounded list-sessions call (start-up
   * reconciliation: one call for all rows instead of one has-session per
   * row). The same proof rule as sessionLiveness: only an answering server
   * without the name, or no server at all, proves a session missing; a server
   * that does not answer, or any other failure, is "unknown". Never starts a
   * server.
   */
  async listSessionLiveness(
    timeoutMs = TMUX_LIVENESS_TIMEOUT_MS,
  ): Promise<TmuxSessionListing> {
    const res = await this.runBoundedTmux(
      ["list-sessions", "-F", "#{session_name}"],
      { timeoutMs, stderr: true },
    );
    if (res.timedOut || res.code === null) return { kind: "unknown" };
    if (res.code === 0) {
      return {
        kind: "listed",
        names: new Set(res.stdout.split("\n").map((line) => line.trim()).filter(Boolean)),
      };
    }
    return classifyTmuxHasSession({ exitCode: res.code, stderr: res.stderr }) ===
      "missing"
      ? { kind: "no_server" }
      : { kind: "unknown" };
  }

  /** Paths of this namespace's pipe logs in the pipe folder (none: []). */
  async listPipeLogs(): Promise<string[]> {
    let entries: string[];
    try {
      entries = await readdir(this.pipeDir);
    } catch {
      return [];
    }
    const prefix = `${getTmuxSessionPrefix(this.namespace)}_`;
    return entries
      .filter((entry) => entry.startsWith(prefix) && entry.endsWith(".log"))
      .map((entry) => join(this.pipeDir, entry));
  }

  async sessionExists(sessionName: string): Promise<boolean> {
    return (await this.sessionLiveness(sessionName)) === "alive";
  }

  /**
   * Tri-state liveness of one session. Only "missing" is proof that a catalog
   * row may be ended; "unknown" (server unreachable, wedged, or the probe
   * could not run) must leave it alone. Never starts a server.
   */
  async sessionLiveness(
    sessionName: string,
    timeoutMs = TMUX_LIVENESS_TIMEOUT_MS,
  ): Promise<TmuxSessionLiveness> {
    let proc: Subprocess<"ignore", "ignore", "pipe">;
    try {
      // `=` asks for an exact name: a bare target also matches a prefix.
      proc = (await this.spawnTmux(["has-session", "-t", `=${sessionName}`], {
        stdin: "ignore",
        stdout: "ignore",
        stderr: "pipe",
      })) as Subprocess<"ignore", "ignore", "pipe">;
    } catch {
      return "unknown";
    }
    let timedOut = false;
    const timer = setTimeout(() => {
      timedOut = true;
      proc.kill("SIGKILL");
    }, timeoutMs);
    try {
      const [exitCode, stderr] = await Promise.all([
        proc.exited,
        new Response(proc.stderr).text().catch(() => ""),
      ]);
      return classifyTmuxHasSession({ exitCode, stderr, timedOut });
    } catch {
      return "unknown";
    } finally {
      clearTimeout(timer);
    }
  }

  /** The liveness question of the start-up lane for terminals opened before
   *  isolation (backend/services/legacy-shared-session.ts), through the
   *  bounded runner: the client is killed at the limit and its output,
   *  stderr included, is awaited for at most the limit again
   *  (services/bounded-command.ts). Same classifier as sessionLiveness;
   *  `timedOut` says the limit was reached, so the lane asks nothing more. */
  async sessionLivenessWithin(
    sessionName: string,
    timeoutMs: number,
  ): Promise<{ liveness: TmuxSessionLiveness; timedOut: boolean }> {
    // `=` asks for an exact name: a bare target also matches a prefix.
    const res = await this.runBoundedTmux(["has-session", "-t", `=${sessionName}`], {
      timeoutMs,
      stderr: true,
    });
    return {
      liveness: classifyTmuxHasSession({ exitCode: res.code, stderr: res.stderr, timedOut: res.timedOut }),
      timedOut: res.timedOut,
    };
  }

  /** Throws TmuxNoAnswerError when the server does not answer in time, so a
   *  caller never takes the fallback values below for the pane's own. */
  async getSessionInfo(sessionName: string): Promise<TmuxSessionInfo> {
    const infoResult = await this.queryTmux(
      [
        "display-message",
        "-t",
        sessionName,
        "-p",
        "#{pane_current_path}\t#{window_width}\t#{window_height}\t#{pane_pid}\t#{pane_current_command}",
      ],
      "display-message",
    );
    const infoOutput = infoResult.stdout;
    const [
      cwd = homedir(),
      colsStr = "120",
      rowsStr = "30",
      panePidStr = "0",
      paneCurrentCommand = "",
    ] = infoOutput.trim().split("\t");
    return {
      cwd,
      cols: parseInt(colsStr, 10) || 120,
      rows: parseInt(rowsStr, 10) || 30,
      panePid: parseInt(panePidStr, 10) || 0,
      paneCurrentCommand,
    };
  }

  async readPipeDelta(
    pipePath: string | null | undefined,
    currentOffset: number,
  ): Promise<TmuxPipeDelta> {
    if (!pipePath) return { chunk: "", offset: currentOffset };

    try {
      const { size } = await stat(pipePath);
      let offset = currentOffset;
      // A log shorter than the offset is another log on the same path (made
      // again, or emptied by hand): it is read from its start, and that read
      // does not continue the last one, so it says skipped and the carries
      // start again, even when the new log is still empty.
      let restarted = false;
      if (size < offset) {
        offset = 0;
        restarted = true;
      }
      if (size === offset) {
        return restarted ? { chunk: "", offset, skipped: true } : { chunk: "", offset };
      }

      // docs/plans/2026-12-16-shared-reader-cap.md. A reader further behind
      // than the keep distance (half the pipe log ceiling) moves to the newest
      // read cap of the log. Only a flood puts a live reader that far behind
      // (the pump reads every 2 s and the caller reads again at once while
      // there is more), and an offset held across a detach that far back is
      // one the trimmer does not protect either: it may lie in a freed range,
      // and without trimming (a file system that cannot punch holes) its lag
      // has no bound. What is skipped was output of that flood or that
      // absence; the delta says so (skipped).
      let skipped = restarted;
      if (size - offset > this.pipeLogKeepBytes) {
        offset = size - PIPE_LOG_READ_CAP_BYTES;
        skipped = true;
      }
      // Never read a range the trimmer freed: it reads as zeros, which would
      // be decoded as that many NUL characters. No reader the trimmer counts
      // is ever below it; this catches one it did not count. A record past the
      // size is of an earlier log on this path (pipeLogFreedTo gives 0).
      const freedTo = this.pipeLogFreedTo(pipePath, size);
      if (freedTo <= size && offset < freedTo) {
        offset = freedTo;
        skipped = true;
        if (offset === size) return { chunk: "", offset, skipped };
      }

      // At most one read cap into memory; the caller reads again at once
      // when there is more (more). tmux appends output in the pieces it read
      // it in, and the cap falls anywhere, so a read can end inside a
      // character: the read stops before it, and the next read takes it
      // whole. After a jump the read does not begin with the end of a
      // character it skipped (fromArbitraryOffset).
      const end = Math.min(size, offset + PIPE_LOG_READ_CAP_BYTES);
      const bytes = await Bun.file(pipePath).slice(offset, end).bytes();
      // A restart at 0 begins at the new log's first byte, not inside a
      // character: only a jump needs fromArbitraryOffset.
      const { text, consumed } = decodeLogBytes(bytes, {
        fromArbitraryOffset: skipped && offset > 0,
      });
      const delta: TmuxPipeDelta = { chunk: text, offset: offset + consumed };
      if (skipped) delta.skipped = true;
      if (end < size) delta.more = true;
      return delta;
    } catch {
      return { chunk: "", offset: currentOffset };
    }
  }

  /**
   * At most `maxBytes` of the pane log before `end` (what a new attach does
   * not read), and whether that is the whole log up to there. Empty when the
   * log cannot be read.
   */
  async readPipeTail(
    pipePath: string | null | undefined,
    end: number,
    maxBytes: number,
  ): Promise<{ text: string; wholeLog: boolean }> {
    if (!pipePath || !(end > 0)) return { text: "", wholeLog: true };
    try {
      const size = (await stat(pipePath)).size;
      const stop = Math.min(end, size);
      const start = Math.max(0, stop - maxBytes);
      const text = await Bun.file(pipePath).slice(start, stop).text();
      return { text, wholeLog: start === 0 };
    } catch {
      return { text: "", wholeLog: true };
    }
  }

  /**
   * Removes the service-only variables (terminal-env.ts) from this tmux
   * server's global environment and from every session's own environment, so
   * panes created from now on do not inherit them. Needed for a server started
   * before environment hygiene existed — tmux keeps the environment it was
   * started with. Never throws: `ok: false` means the server could not be
   * verified, and createSession then re-runs the scrub and refuses until it
   * succeeds.
   */
  scrubServerEnvironment(): Promise<TmuxScrubResult> {
    return this.environmentGuard.run();
  }

  /** True once a scrub verified a running server clean. */
  get environmentVerified(): boolean {
    return this.environmentGuard.isVerified;
  }

  /**
   * The shell tmux would run a one-string command line with: the running
   * server's default-shell, or, when no server answers (this create starts
   * one), what a new server would choose (tmux.c getshell: SHELL of the
   * starting client, else /bin/sh), checked the way spawn.c checks it.
   */
  private async paneDefaultShell(): Promise<string> {
    let shell: string | undefined;
    try {
      const res = await this.runBoundedTmux(
        ["show-options", "-gqv", "default-shell"],
        { timeoutMs: this.queryTimeoutMs },
      );
      if (res.code === 0) shell = res.stdout.trim() || undefined;
    } catch {
      // No answer: decide as a new server would.
    }
    if (shell === undefined) shell = this.shellEnv.SHELL;
    return (await tmuxAcceptsShell(shell)) ? shell! : PANE_SH_PROGRAM;
  }

  private async spawnTmux(args: string[], options?: any): Promise<Subprocess> {
    await this.ensureSocketDirectory();
    // Callers that pass no env still get the sanitized one: a tmux client
    // never needs the service secrets, and new-session (the only implicit
    // server start) must not hand them to the server.
    // Callers that name no folder run from / (TMUX_CLIENT_CWD): a server that
    // new-session starts keeps the folder of the client that started it.
    const spawnOptions = {
      ...options,
      cwd: options?.cwd ?? TMUX_CLIENT_CWD,
      env: options?.env ?? this.shellEnv,
    };
    const config = this.configFile ? ["-f", this.configFile] : [];
    // The attach client lives as long as its terminal is open: it is no question.
    const read = args[0] === "attach-session" ? null : countHostRead("own-tmux");
    let proc: Subprocess;
    try {
      proc = Bun.spawn(
        ["tmux", ...config, "-S", this.socketPath, ...args],
        spawnOptions,
      );
    } catch (err) {
      read?.end("failed");
      throw err;
    }
    if (read) {
      proc.exited.then(
        () => read.end(proc.signalCode == null ? "whole" : "failed"),
        () => read.end("failed"),
      );
    }
    return proc;
  }

  private async ensureSocketDirectory(): Promise<void> {
    if (!this.socketDirectoryReady) {
      this.socketDirectoryReady = (async () => {
        const socketDir = dirname(this.socketPath);
        await mkdir(socketDir, { recursive: true });
        await chmod(socketDir, 0o700);
      })();
    }
    return this.socketDirectoryReady;
  }

  private async hideStatusBar(sessionName: string): Promise<void> {
    await this.queryTmux(
      ["set-option", "-t", sessionName, "status", "off"],
      "set-option status",
    );
  }

  // Server-wide options DeckTerm depends on. -g applies server-wide, so this
  // is a no-op once set but safe to repeat on every session create.
  // - history-limit: tmux's default (2000 lines) is far below the frontend's
  //   xterm.js scrollback (10000, see web/app.js) and gets exhausted within a
  //   single long-lived agent session, silently evicting old output
  //   (including completed Codex/Claude responses).
  // - mouse off: tmux 3.8 turned mouse on by default, which sends wheel and
  //   drag to tmux copy mode instead of DeckTerm's own scrollback/selection.
  // - copy-mode-line-numbers off: tmux 3.8 can number copy-mode lines from
  //   the top of history instead, which changes what `goto-line` (the scroll
  //   indicator's absolute jump) means. -q: tmux < 3.8 has no such option.
  // - set-clipboard on: tmux's default (external) drops OSC 52 written by
  //   programs in a pane, and a tmux attached inside a DeckTerm terminal is
  //   such a program, so its copies never reached the browser. With "on",
  //   program output can ask to write the browser clipboard, as it can on
  //   the raw backend; the page takes a copy only from the terminal the
  //   person is looking at (web/terminal-clipboard.js).
  // - get-clipboard off: with set-clipboard on, a program can also ASK for
  //   the clipboard (OSC 52 with "?") and tmux would answer with its newest
  //   paste buffer, which holds what any pane of this tmux server copied.
  //   Off: tmux ignores the request (the page never answers one either).
  //   A tmux without the option cannot refuse the read, so set-clipboard
  //   is first set to external (tmux then neither answers a read nor takes a
  //   program's copy) and goes on only when this tmux reports get-clipboard
  //   off: the if-shell -F below asks tmux itself (a format, no shell), so
  //   the decision follows what the running tmux can do, not its version
  //   number. Start-up and the doctors say what is lost on such a tmux
  //   (tmuxClipboardFinding in backend/tmux-version.ts). Measured in
  //   docs/plans/2026-12-12-terminal-clipboard-design.md.
  // - theme terminal: tmux 3.8 re-colours its own UI by default; -q keeps
  //   tmux < 3.8 (no such option) quiet. Last in the chain on purpose.
  private async ensureServerOptions(): Promise<void> {
    // Review point 1: the exit code is read. A failure costs one error line
    // (until the options are next applied), never the terminal: a server
    // DeckTerm started itself keeps tmux's own default, set-clipboard
    // external, under which tmux answers no clipboard read.
    try {
      const proc = await this.spawnTmux([...TMUX_SERVER_OPTION_COMMANDS], {
        stdout: "pipe",
        stderr: "pipe",
      });
      const [, stderr, code] = await Promise.all([
        new Response((proc as any).stdout).text(),
        new Response((proc as any).stderr).text(),
        proc.exited,
      ]);
      this.noteServerOptions(code === 0, `exit ${code}`, stderr);
    } catch (err) {
      this.noteServerOptions(false, "tmux could not be run", String(err));
    }
  }

  /** True once the option sequence was applied to the running server. */
  private serverOptionsApplied = false;
  private serverOptionsFailureLogged = false;

  private noteServerOptions(ok: boolean, what: string, said: string): void {
    if (ok) {
      this.serverOptionsApplied = true;
      this.serverOptionsFailureLogged = false;
      return;
    }
    if (this.serverOptionsFailureLogged) return;
    this.serverOptionsFailureLogged = true;
    const firstLine = said.trim().split("\n")[0]?.slice(0, 200) ?? "";
    console.error(
      `[tmux] server options: tmux refused them (${what}${firstLine ? `: ${firstLine}` : ""}). New terminals are still created; logged once until the options are applied again.`,
    );
  }

  /**
   * S12b: the same option sequence, applied at start-up to this instance's
   * tmux server only when it is already running. The server outlives a
   * restart of the service (KillMode=process), and ensureServerOptions runs
   * only when a terminal is created, so after an upgrade an old server would
   * keep answering a program's clipboard read until the next new terminal.
   * Never starts a server (`list-sessions` and `set-option` do not), ends no
   * session, and never throws: every call is bounded like the other start-up
   * tmux calls, and the caller logs the outcome.
   */
  async applyServerOptionsIfRunning(): Promise<
    "applied" | "no_server" | "no_answer" | "failed"
  > {
    try {
      const running = await this.runBoundedTmux(["list-sessions"], {
        timeoutMs: this.queryTimeoutMs,
        stderr: true,
      });
      if (running.timedOut) return "no_answer";
      if (running.code !== 0) {
        // Re-check of review point 1: a failed question is "no server" only
        // with proof that nobody listens: the socket file is missing, or
        // tmux says so in its own words (a stale socket). Any other failure
        // (a lost answer, a refused permission, a client that could not
        // start) is "failed", so the caller tries again; an old server that
        // runs must not be taken for none.
        // Only "no such file" proves the socket missing; a path that cannot
        // be read (a refused permission, a disk error) proves nothing.
        const socketMissing = await stat(this.socketPath).then(
          () => false,
          (err: unknown) => (err as { code?: string } | null)?.code === "ENOENT",
        );
        return socketMissing || isTmuxNoServerError(running.stderr)
          ? "no_server"
          : "failed";
      }
      const applied = await this.runBoundedTmux([...TMUX_SERVER_OPTION_COMMANDS], {
        timeoutMs: this.queryTimeoutMs,
      });
      if (applied.timedOut) return "no_answer";
      if (applied.code !== 0) return "failed";
      this.serverOptionsApplied = true;
      this.serverOptionsFailureLogged = false;
      return "applied";
    } catch {
      return "failed";
    }
  }

  /**
   * Review point 1: when the start-up application did not succeed (no answer,
   * tmux refused, or the question whether a server runs failed without proof
   * that none does), it is tried again in the background until it has
   * succeeded once: every `intervalMs`, at most `attempts` times. It stops
   * early when a terminal's creation applied the options meanwhile, or when
   * no tmux server runs any more (a new one gets the options when a terminal
   * starts it). One log line when it ends. Never throws.
   */
  async retryServerOptions({
    intervalMs = 30_000,
    attempts = 10,
  }: { intervalMs?: number; attempts?: number } = {}): Promise<
    "applied" | "applied_elsewhere" | "no_server" | "gave_up"
  > {
    const wait = (ms: number) =>
      new Promise<void>((resolve) => {
        const timer = setTimeout(resolve, ms);
        (timer as { unref?: () => void }).unref?.();
      });
    for (let attempt = 1; attempt <= attempts; attempt++) {
      await wait(intervalMs);
      if (this.serverOptionsApplied) {
        console.log(
          "[tmux] server options: applied when a terminal was created; the start-up retry stops.",
        );
        return "applied_elsewhere";
      }
      const outcome = await this.applyServerOptionsIfRunning();
      if (outcome === "applied") {
        console.log(
          `[tmux] server options: applied to the running tmux server on try ${attempt} after start-up (a program's clipboard read is never answered).`,
        );
        return "applied";
      }
      if (outcome === "no_server") {
        console.log(
          "[tmux] server options: no tmux server runs any more; the next one gets them when a terminal starts it.",
        );
        return "no_server";
      }
    }
    console.error(
      `[tmux] server options: gave up after ${attempts} tries since start-up; they are set again when the next terminal is created.`,
    );
    return "gave_up";
  }

  private getPipePath(sessionName: string): string {
    return join(this.pipeDir, `${sessionName}.log`);
  }

  // Serializes check-and-arm per session: two concurrent ensurePipeCapture
  // calls could both read pane_pipe=0 and both run the TOGGLING `pipe-pane
  // -o`, closing the pipe the first call just opened (Codex Phase-3 review).
  private pipeArmLocks = new Map<string, Promise<unknown>>();

  private async ensurePipeCapture(
    sessionName: string,
  ): Promise<{ pipePath: string | null; pipeOffset: number }> {
    const prev = this.pipeArmLocks.get(sessionName) ?? Promise.resolve();
    const run = prev.then(
      () => this.ensurePipeCaptureLocked(sessionName),
      () => this.ensurePipeCaptureLocked(sessionName),
    );
    const guard = run.then(
      () => undefined,
      () => undefined,
    );
    this.pipeArmLocks.set(sessionName, guard);
    try {
      return await run;
    } finally {
      if (this.pipeArmLocks.get(sessionName) === guard) {
        this.pipeArmLocks.delete(sessionName);
      }
    }
  }

  private async ensurePipeCaptureLocked(
    sessionName: string,
  ): Promise<{ pipePath: string | null; pipeOffset: number }> {
    // Pipe logs are full terminal transcripts: keep them private.
    await mkdir(this.pipeDir, { recursive: true, mode: 0o700 });
    await chmod(this.pipeDir, 0o700);
    const pipePath = this.getPipePath(sessionName);
    // `pipe-pane -o` TOGGLES on tmux 3.4: a second call closes an open pipe.
    // Since this runs on both create() and attach(), the pipe used to end up
    // CLOSED after any create→attach sequence, silently dropping every
    // shell-integration marker in tmux mode (S9 spike finding). Only arm the
    // pipe when the pane reports none is open.
    // Bounded: no answer throws (the attach fails and is retried later)
    // instead of reading "no pipe" and toggling an open one shut.
    const check = await this.queryTmux(
      ["display-message", "-p", "-t", sessionName, `#{pane_pipe} #{${NO_PIPE_OPTION}}`],
      "display-message pane_pipe",
    );
    const [pipeState = "", noPipe = ""] = check.stdout.trim().split(" ");
    // A failed question (an exit code other than 0, or a program that could
    // not be started and so said nothing) is not "no pipe": reading it so
    // would start a transcript on an operator's view, or toggle an open pipe
    // shut. Fail before any file or pipe-pane call; the attach or create is
    // tried again later, as after no answer.
    if (check.code !== 0 || (pipeState !== "0" && pipeState !== "1")) {
      throw new Error(
        `tmux did not report the pipe state of session ${sessionName} (exit code ${check.code})`,
      );
    }
    // An operator's attached view: no transcript, ever. Close a pipe that is
    // open anyway (an older release armed it) and report none.
    if (noPipe === "1") {
      if (pipeState === "1") {
        await this.queryTmux(["pipe-pane", "-t", sessionName], "pipe-pane close");
      }
      return { pipePath: null, pipeOffset: 0 };
    }
    // The log file is created below before the pipe is armed, so an open pipe
    // with no file here means the pane still writes somewhere else — an older
    // release's /tmp location. Close that pipe and re-arm it here.
    const pipeOpenHere = pipeState === "1" && (await fileExists(pipePath));
    if (pipeState === "1" && !pipeOpenHere) {
      await this.queryTmux(["pipe-pane", "-t", sessionName], "pipe-pane close");
    }
    if (!pipeOpenHere) {
      await writeFile(pipePath, "", { flag: "a", mode: 0o600 });
      await this.queryTmux(
        [
          "pipe-pane",
          "-o",
          "-t",
          sessionName,
          // tmux expands the pipe command as a format and as a time format.
          // The writer opens the log with O_APPEND (`>>`): the pipe-log trim
          // (services/pipe-log-trim.ts) relies on that. The writer outlives
          // DeckTerm and would otherwise keep the tmux server's own folder,
          // which on an older server is a removed release folder: it moves
          // to / first (the log path is absolute).
          tmuxPipeCommandLiteral(`cd /; umask 077; exec cat >> ${shellQuote(pipePath)}`),
        ],
        "pipe-pane",
      );
    }

    try {
      // From the end of the log, but before a character tmux has written
      // only part of, so the first read does not begin inside it.
      const size = (await stat(pipePath)).size;
      return { pipePath, pipeOffset: await logTextEndOffset(pipePath, size) };
    } catch {
      return { pipePath, pipeOffset: 0 };
    }
  }
}

async function fileExists(path: string): Promise<boolean> {
  try {
    await stat(path);
    return true;
  } catch {
    return false;
  }
}

/** tmux user option of a session that must never get a pipe-pane transcript. */
const NO_PIPE_OPTION = "@deckterm_nopipe";

function shellQuote(value: string): string {
  return `'${value.replace(/'/g, `'\\''`)}'`;
}
