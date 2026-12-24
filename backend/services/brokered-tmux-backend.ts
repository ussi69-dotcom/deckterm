import type { Subprocess } from "bun";
import {
  closeSync,
  constants as fsConstants,
  fstatSync,
  openSync,
  readSync,
} from "node:fs";
import { join } from "node:path";
import {
  resizeTmuxInOrder,
  TMUX_CLIENT_SIZES_FORMAT,
  tmuxClientsHaveSize,
  TmuxResizeRefusedError,
  type TmuxSize,
} from "../tmux-client-size";
import { buildTmuxSessionName } from "../tmux-session-names";
import {
  brokerExec,
  brokerKill,
  brokerRefusedStartFolder,
  BrokerStartFolderRefusedError,
  brokerSpawn,
  brokerSpeaksServerProof,
  brokerVerifyServer,
  type BrokerServerFacts,
} from "./broker-client";
import type {
  TerminalCreateSessionOptions,
  BrokeredExecContext,
  TerminalBackend,
  TerminalBackendAttachOptions,
  TerminalBackendAttachResult,
  TerminalBackendSession,
  TerminalScrollDirection,
} from "./terminal-backend";
import type {
  TmuxPipeDelta,
  TmuxSessionInfo,
  TmuxSessionLiveness,
} from "./tmux-terminal-backend";
import type { TmuxScrollState } from "./tmux-scroll-state";
import { completeUtf8Length, decodeLogBytes } from "./terminal-output-decoder";
import { PIPE_LOG_READ_CAP_BYTES, pipeLogReadsPerDrain } from "./pipe-log-drain";

/**
 * B2 brokered tmux backend (design §5). A per-uid `TerminalBackend` whose every
 * tmux invocation runs through the root-owned broker's `tmux` profile
 * (subcommand allowlist §3.5) as the mapped account, rather than a direct
 * `Bun.spawn(["tmux","-S",socket,…])` by the service account. The socket path
 * is broker-computed; the server never opens it. The reconnect spool is read
 * fd-safely from the broker-provisioned, service-group-readable capture dir.
 *
 * The tmux session NAME (e.g. `deckterm_<ns>_<uuid>`) doubles as the broker
 * `--session` id and the capture-dir key — it satisfies both the broker session
 * regex and the tmux `-t` target pattern, so no id⇄name mapping is needed.
 */
export type BrokeredTmuxBackendOptions = {
  namespace: string;
  captureRoot: string;
  exec: BrokeredExecContext;
  /** The protocol the installed broker reported at start-up (the version
   *  handshake); null when the handshake did not run. Only a broker of
   *  protocol 3 or newer is sent verify-server and the display-message
   *  formats; with anything else this backend behaves as it did before. */
  brokerProtocol?: () => number | null;
  /** The broker's verify-server; replaced only by tests. */
  verifyServer?: (uid: number) => Promise<BrokerServerFacts | null>;
  /** The file calls readPipeDelta makes; replaced only by tests, which make
   *  the log change between two of them as the capture program would. */
  pipeFs?: PipeLogFs;
};

/** The synchronous file calls readPipeDelta makes on the pipe log. */
export type PipeLogFs = {
  openSync: typeof openSync;
  fstatSync: typeof fstatSync;
  readSync: typeof readSync;
  closeSync: typeof closeSync;
};

const NODE_PIPE_LOG_FS: PipeLogFs = { openSync, fstatSync, readSync, closeSync };

// Fixed-shape fields first, the free-text path last and read whole; the
// command (also free text) is asked on its own (isolation plan I4 review A5).
const PANE_INFO_FORMAT =
  "#{window_width}\t#{window_height}\t#{pane_pid}\t#{pane_current_path}";
const PANE_COMMAND_FORMAT = "#{pane_current_command}";
const BROKERED_LIVENESS_TIMEOUT_MS = 5_000;
// Each request of a live terminal's resize, as TMUX_QUERY_TIMEOUT_MS bounds
// the shared server's: the next size waits behind it.
const BROKERED_RESIZE_TIMEOUT_MS = 5_000;
// How long a resize waits for tmux to take the attach client's new size.
const BROKERED_CLIENT_SIZE_WAIT_MS = 200;
// Isolation plan slice I10 (round 2): every answer comes from a tmux server
// the person controls, so what the service reads of it is capped. The
// history capture (capture()) gets 16 MiB; everything else 256 KiB (the
// default of control()).
export const BROKERED_CAPTURE_MAX_BYTES = 16 * 1024 * 1024;
export const BROKERED_CONTROL_MAX_BYTES = 256 * 1024;
// Round 3: the visible screen only (captureVisible), no history.
export const BROKERED_VISIBLE_CAPTURE_MAX_BYTES = 1024 * 1024;
// Isolation plan slice I6 (design 5.1): the fixed list-sessions format the
// creation time of a new session is read with. The broker's tmux schema
// already accepts `list-sessions -F <format>` (any format without `#(`);
// only this constant is ever sent, never a caller-chosen format.
export const SESSION_CREATED_FORMAT =
  "#{session_name}\t#{session_created}\t#{pid}";
const SESSION_CREATED_TIMEOUT_MS = 5_000;

/**
 * Reads tmux's creation time of `sessionName` from a
 * `list-sessions -F SESSION_CREATED_FORMAT` answer. Null unless exactly one
 * line names the session, its creation time is a positive whole number of
 * seconds and it is not later than `nowSeconds`. The answer comes from the
 * person's own tmux server, so a second line with the same name (which a
 * crafted session name could fake) is no answer at all.
 */
export function parseSessionCreated(
  stdout: string,
  sessionName: string,
  nowSeconds: number,
): number | null {
  let found: number | null = null;
  let matches = 0;
  for (const line of stdout.split("\n")) {
    if (line === "") continue;
    const fields = line.split("\t");
    if (fields.length !== 3 || fields[0] !== sessionName) continue;
    matches += 1;
    const [, createdText, pidText] = fields;
    if (!/^[1-9][0-9]{0,11}$/.test(createdText)) return null;
    if (!/^[1-9][0-9]{0,9}$/.test(pidText)) return null;
    found = Number(createdText);
  }
  if (matches !== 1 || found === null) return null;
  if (!Number.isSafeInteger(found) || found > nowSeconds) return null;
  return found;
}

/**
 * Reads `list-sessions -F "#{pid}\t#{session_name}"`: the server's pid (the
 * same on every line) and the session names. Null when the text does not have
 * that shape.
 */
function parseServerSessionList(
  stdout: string,
): { pid: number; names: string[] } | null {
  const lines = stdout.split("\n").filter((line) => line !== "");
  if (lines.length === 0) return null;
  let pid: number | null = null;
  const names: string[] = [];
  for (const line of lines) {
    const tab = line.indexOf("\t");
    if (tab <= 0) return null;
    const pidText = line.slice(0, tab);
    if (!/^[1-9][0-9]{0,9}$/.test(pidText)) return null;
    const linePid = Number(pidText);
    if (pid !== null && linePid !== pid) return null;
    pid = linePid;
    names.push(line.slice(tab + 1));
  }
  return pid === null ? null : { pid, names };
}

// The broker's session-id regex, re-asserted server-side before any path join
// so capture-path safety never rests solely on broker-side validation.
const BROKER_SESSION_RE = /^[a-z0-9][a-z0-9_-]{7,63}$/;

// Cap per-replay reads so a mapped user (who owns pipe.log) cannot force a
// huge/sparse allocation that pressures the service (Codex S3b size-safety).
// The same 1 MiB cap as the shared server's reader.
const MAX_PIPE_DELTA_BYTES = PIPE_LOG_READ_CAP_BYTES;

// Limits S11b (docs/plans/2026-12-12-isolated-pipe-log-bound-design.md): the
// capture program (scripts/broker/deckterm-capture, KEEP_BYTES) frees all but
// the newest this many bytes of a big log with a punched hole, which reads as
// zeros. A reader further behind than this cannot tell output from a hole, so
// readPipeDelta moves it to the newest MAX_PIPE_DELTA_BYTES. Must equal
// KEEP_BYTES in deckterm-capture (a test compares the two).
export const BROKERED_PIPE_KEEP_BYTES = 8 * 1024 * 1024;

// How many reads one drainTmuxPipe call makes of a brokered spool while it
// says more (docs/plans/2026-12-16-shared-reader-cap.md): the same rule as
// the shared reader, keep distance over the cap plus one (9). A read is the
// service's own guarded read of the spool (open, fstat, read; no root helper
// and no sudo), as cheap as the shared reader's. The spool's keep distance is
// this fixed 8 MiB, not half of DECKTERM_PIPE_LOG_MAX_MB, which does not apply
// under isolation.
export const BROKERED_PIPE_READS_PER_DRAIN = pipeLogReadsPerDrain(
  BROKERED_PIPE_KEEP_BYTES,
  MAX_PIPE_DELTA_BYTES,
);

// The folder sent to the root helper with every tmux call except new-session.
// A running tmux server ignores the folder of a client, so none of those calls
// needs one, and an older root helper enters the folder it is given for every
// tmux command and refuses the command (exit 71) once that folder is gone. The
// terminal's start folder, or after a restart its pane's folder, is often a
// task folder removed later; sending it made attaching to, asking about and
// ending such a session fail. "/" always exists and every account may enter it.
export const BROKERED_TMUX_CLIENT_CWD = "/";

export class BrokeredTmuxBackend implements TerminalBackend {
  readonly mode = "tmux" as const;
  // The broker refuses every display-message format operand, `goto-line` and
  // `copy-mode -q`, so the pane state can be neither read nor positioned:
  // touch drags use the plain scrollHistory below, scroll-to/scroll-latest are
  // ignored and no scroll-position frames are sent (no input barrier either).
  readonly supportsScrollControl = false;
  readonly namespace: string;
  readonly captureRoot: string;
  /** The mapped identity this backend is permanently bound to (per-uid cache
   *  key + tuple-consistency check in BrokeredTmuxBackendCache). */
  readonly exec: BrokeredExecContext;
  private readonly brokerProtocol: () => number | null;
  private readonly verifyServer: (
    uid: number,
  ) => Promise<BrokerServerFacts | null>;
  // Serializes check-and-arm per session, as TmuxTerminalBackend does: two
  // concurrent calls could both read pane_pipe=0 and both run the toggling
  // `pipe-pane -o`, closing the pipe the first one opened.
  private readonly pipeArmLocks = new Map<string, Promise<unknown>>();
  private readonly pipeFs: PipeLogFs;

  constructor(options: BrokeredTmuxBackendOptions) {
    this.pipeFs = options.pipeFs ?? NODE_PIPE_LOG_FS;
    this.namespace = options.namespace;
    this.captureRoot = options.captureRoot;
    this.exec = options.exec;
    this.brokerProtocol = options.brokerProtocol ?? (() => null);
    this.verifyServer =
      options.verifyServer ?? ((uid) => brokerVerifyServer(uid));
  }

  /** Whether the installed broker knows the protocol-3 requests, as the
   *  start-up handshake learned it. Never guessed from an error. */
  private speaksServerProof(): boolean {
    return brokerSpeaksServerProof(this.brokerProtocol());
  }

  private pipePathFor(sessionName: string): string {
    if (!BROKER_SESSION_RE.test(sessionName)) {
      throw new Error(`unsafe brokered session name: ${sessionName}`);
    }
    return join(this.captureRoot, sessionName, "pipe.log");
  }

  /** Run a tmux control subcommand through the broker's `exec` (non-PTY).
   *  `cwd` is the folder the root helper is given: only new-session passes
   *  the terminal's folder (BROKERED_TMUX_CLIENT_CWD explains why). */
  private async control(
    sessionName: string,
    tmuxArgs: string[],
    timeoutMs = 15_000,
    maxStdoutBytes = BROKERED_CONTROL_MAX_BYTES,
    cwd = BROKERED_TMUX_CLIENT_CWD,
  ): Promise<{ code: number; stdout: string; stderr: string }> {
    return brokerExec(
      {
        session: sessionName,
        username: this.exec.osUsername,
        uid: this.exec.uid,
        gid: this.exec.gid,
        cwd,
        profile: "tmux",
        profileArgs: tmuxArgs,
      },
      undefined,
      timeoutMs,
      { maxStdoutBytes, maxStderrBytes: BROKERED_CONTROL_MAX_BYTES },
    );
  }

  async createSession(
    id: string,
    cwd: string,
    cols: number,
    rows: number,
    ownerId: string,
    ownerEmail: string,
    options?: TerminalCreateSessionOptions,
  ): Promise<TerminalBackendSession> {
    if (options?.command) {
      throw new Error("A pane command needs the legacy tmux backend");
    }
    const sessionName = buildTmuxSessionName({
      namespace: this.namespace,
      terminalId: id,
    });

    // First new-session for this uid also starts the per-user tmux-server scope
    // and provisions the capture dir (both broker-side, design §3.5). The only
    // call that sends the terminal's folder: the root helper checks it as the
    // person and gives it to tmux as -c.
    const created = await this.control(
      sessionName,
      [
        "new-session",
        "-d",
        "-s",
        sessionName,
        "-x",
        String(cols),
        "-y",
        String(rows),
        "-c",
        cwd,
      ],
      undefined,
      undefined,
      cwd,
    );
    if (created.code !== 0) {
      // The root helper refused the folder (gone, or the person's account
      // cannot enter it): the create path answers that in plain words.
      if (brokerRefusedStartFolder(created.code, created.stderr)) {
        throw new BrokerStartFolderRefusedError(created.stderr);
      }
      throw new Error(
        `brokered tmux new-session failed (${created.code}): ${created.stderr}`,
      );
    }
    // Isolation plan slice I6: tmux's own creation time of this session,
    // read at once, for the binding the server writes after its re-check.
    const tmuxSessionCreated = await this.readSessionCreated(sessionName);

    // History (10,000 lines) and the other server options are set by the
    // broker itself when it starts the per-user server (protocol 3); a
    // `set-option -g` from here was always refused.
    await this.hideStatusBar(sessionName);
    await this.resizeWindowAndPane(sessionName, cols, rows);
    const { pipePath, pipeOffset } = await this.ensurePipeCapture(sessionName);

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
      tmuxSessionCreated,
    };
  }

  /**
   * tmux's `#{session_created}` of one session, asked as the mapped account
   * with the fixed SESSION_CREATED_FORMAT. Only a broker of protocol 3 or
   * newer is asked (the binding exists for adoption, which needs that
   * protocol); with an older broker, or no handshake, create sends exactly
   * the requests it sent before. Null when unreadable: the terminal still
   * works, it is only never adopted after a restart.
   */
  private async readSessionCreated(sessionName: string): Promise<number | null> {
    if (!this.speaksServerProof()) return null;
    try {
      const res = await this.control(
        sessionName,
        ["list-sessions", "-F", SESSION_CREATED_FORMAT],
        SESSION_CREATED_TIMEOUT_MS,
      );
      if (res.code !== 0) return null;
      return parseSessionCreated(
        res.stdout,
        sessionName,
        Math.floor(Date.now() / 1000),
      );
    } catch {
      return null;
    }
  }

  async attach(
    sessionName: string,
    options: TerminalBackendAttachOptions,
  ): Promise<TerminalBackendAttachResult> {
    await this.hideStatusBar(sessionName);
    await this.resizeWindowAndPane(sessionName, options.cols, options.rows);
    const { pipePath, pipeOffset } = await this.ensurePipeCapture(sessionName);

    // The attach client is a PTY: hand the server-owned terminal to the broker
    // `spawn` chain so the tmux client runs as the mapped user on our PTY.
    const proc = brokerSpawn({
      session: sessionName,
      username: this.exec.osUsername,
      uid: this.exec.uid,
      gid: this.exec.gid,
      // The attach client needs no folder (options.cwd is not sent).
      cwd: BROKERED_TMUX_CLIENT_CWD,
      profile: "tmux",
      cols: options.cols,
      rows: options.rows,
      profileArgs: ["attach-session", "-t", sessionName],
      terminal: options.terminal,
      onExit: options.onExit,
    });

    return { proc, pipePath, pipeOffset };
  }

  async capture(sessionName: string): Promise<string> {
    const res = await this.control(
      sessionName,
      ["capture-pane", "-e", "-p", "-S", "-10000", "-t", sessionName],
      undefined,
      BROKERED_CAPTURE_MAX_BYTES,
    );
    return res.code === 0 ? res.stdout : "";
  }

  // The broker's tmux schema already accepts `capture-pane -p -t <name>`
  // (backend/broker-tmux-schema.test.ts).
  async captureVisible(sessionName: string): Promise<string | null> {
    const res = await this.control(
      sessionName,
      ["capture-pane", "-p", "-t", sessionName],
      5_000,
      BROKERED_VISIBLE_CAPTURE_MAX_BYTES,
    );
    return res.code === 0 ? res.stdout : null;
  }

  /** Throws TmuxResizeRefusedError when tmux did not take the size. */
  async resize(
    sessionName: string,
    cols: number,
    rows: number,
    _options: { waitForClient?: boolean } = {},
  ): Promise<void> {
    const code = await this.resizeWindowAndPane(
      sessionName,
      cols,
      rows,
      BROKERED_RESIZE_TIMEOUT_MS,
    );
    if (code !== 0) throw new TmuxResizeRefusedError(code);
    // Client-size sync (tmux-client-size) opens the socket directly and is not
    // available in brokered mode; the resize-window/pane above bound the pane.
  }

  /**
   * TmuxTerminalBackend.resizeAttached for the person's own tmux server: the
   * same order (resizeTmuxInOrder), through requests the broker allows. The
   * attach client learns its new size from the kernel alone (the broker gives
   * it the PTY as its controlling terminal).
   */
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
          this.resizeWindowAndPane(
            sessionName,
            size.cols,
            size.rows,
            BROKERED_RESIZE_TIMEOUT_MS,
          ),
        resizeClient,
        waitForClient: () => this.waitForClientSize(sessionName, cols, rows),
      },
      { cols, rows },
    );
  }

  /** The window's size now; null when the server does not say. A broker
   *  before protocol 3 refuses the question, so it is not asked. */
  private async readWindowSize(sessionName: string): Promise<TmuxSize | null> {
    if (!this.speaksServerProof()) return null;
    const res = await this.control(
      sessionName,
      ["display-message", "-t", sessionName, "-p", PANE_INFO_FORMAT],
      BROKERED_RESIZE_TIMEOUT_MS,
    );
    const match = /^([1-9][0-9]{0,4})\t([1-9][0-9]{0,4})\t/.exec(res.stdout);
    if (res.code !== 0 || !match) return null;
    return { cols: Number(match[1]), rows: Number(match[2]) };
  }

  // Bounded by time, not by a number of questions: each one is a run of the
  // broker. Another view of the session keeps its own size, so with one open
  // this waits its full time.
  private async waitForClientSize(
    sessionName: string,
    cols: number,
    rows: number,
  ): Promise<void> {
    const deadline = Date.now() + BROKERED_CLIENT_SIZE_WAIT_MS;
    for (;;) {
      const res = await this.control(
        sessionName,
        ["list-clients", "-F", TMUX_CLIENT_SIZES_FORMAT, "-t", sessionName],
        BROKERED_RESIZE_TIMEOUT_MS,
      );
      if (tmuxClientsHaveSize(res.stdout, sessionName, cols, rows)) return;
      if (Date.now() >= deadline) return;
      await new Promise((resolve) => setTimeout(resolve, 25));
    }
  }

  /**
   * Sizes the window, then its active pane; answers the exit code of
   * resize-window alone, and without its success the pane is left. The window
   * is what has the terminal's size: a window with one pane gives it that size
   * at once, and resize-pane changes nothing there. In a window the person has
   * split it only gives the active pane as much of the window as it can, so its
   * failure leaves the window at the right size and the split as it was.
   */
  private async resizeWindowAndPane(
    sessionName: string,
    cols: number,
    rows: number,
    timeoutMs?: number,
  ): Promise<number> {
    const size = ["-t", sessionName, "-x", String(cols), "-y", String(rows)];
    const { code } = await this.control(
      sessionName,
      ["resize-window", ...size],
      timeoutMs,
    );
    if (code !== 0) return code;
    await this.control(sessionName, ["resize-pane", ...size], timeoutMs);
    return code;
  }

  async scrollHistory(
    sessionName: string,
    direction: TerminalScrollDirection,
    lines: number,
  ): Promise<boolean> {
    const count = Math.max(1, Math.min(100, Math.trunc(lines)));
    // Same guard as TmuxTerminalBackend.scrollHistory: the alternate screen
    // has no tmux history, and an empty copy-mode there steals input. Unlike
    // there, an unreadable state does not refuse: a broker before protocol 3
    // rejects every display-message format, and refusing on that would take
    // away the scrolling brokered terminals have with it.
    const altState = await this.control(sessionName, [
      "display-message",
      "-t",
      sessionName,
      "-p",
      "#{alternate_on}",
    ]);
    if (altState.code === 0 && altState.stdout.trim() === "1") return false;
    if (direction === "up") {
      const copyMode = await this.control(sessionName, [
        "copy-mode",
        "-e",
        "-t",
        sessionName,
      ]);
      if (copyMode.code !== 0) return false;
    }

    const scroll = await this.control(sessionName, [
      "send-keys",
      "-X",
      "-N",
      String(count),
      "-t",
      sessionName,
      direction === "up" ? "scroll-up" : "scroll-down",
    ]);
    return scroll.code === 0;
  }

  // supportsScrollControl is false: the controller never calls these. They
  // answer "unknown" without a broker round trip that would only be refused.
  async readScrollState(): Promise<TmuxScrollState | null> {
    return null;
  }

  async scrollToPosition(): Promise<boolean> {
    return false;
  }

  async exitScroll(): Promise<boolean> {
    return false;
  }

  async cancelScroll(): Promise<boolean> {
    return false;
  }

  async kill(sessionName: string): Promise<void> {
    const res = await this.control(sessionName, [
      "kill-session",
      "-t",
      sessionName,
    ]);
    if (res.code !== 0) {
      throw new Error(
        `brokered tmux kill-session returned ${res.code} for ${sessionName}: ${res.stderr}`,
      );
    }
  }

  /** Revocation teardown (design §3.5): stop the whole per-user server scope,
   *  which reaps every session for this uid. Used by killUserSessions. */
  async killServer(): Promise<void> {
    await brokerKill({ tmuxServerUid: this.exec.uid });
  }

  async listSessions(prefix?: string): Promise<string[]> {
    // A per-uid backend; any session name works as the broker --session key.
    const res = await this.control("deckterm_probe_listsessions", [
      "list-sessions",
      "-F",
      "#{session_name}",
    ]);
    if (res.code !== 0) return [];
    return res.stdout
      .trim()
      .split("\n")
      .filter(Boolean)
      .filter((name) => !prefix || name.startsWith(`${prefix}_`));
  }

  /**
   * Isolation plan slice I7: every session of this account's tmux server
   * with its creation time and the server's pid, read as the mapped account
   * with the fixed SESSION_CREATED_FORMAT (the same request slice I6 sends
   * after new-session). The raw answer, or null when the broker refused or
   * did not answer within timeoutMs. Start-up adoption reads it only after
   * verify-server proved the server, and parses it itself.
   */
  async listSessionsWithCreated(
    timeoutMs = SESSION_CREATED_TIMEOUT_MS,
  ): Promise<string | null> {
    try {
      const res = await this.control(
        "deckterm_probe_listsessions",
        ["list-sessions", "-F", SESSION_CREATED_FORMAT],
        timeoutMs,
      );
      return res.code === 0 ? res.stdout : null;
    } catch {
      return null;
    }
  }

  async sessionExists(sessionName: string): Promise<boolean> {
    const res = await this.control(sessionName, [
      "has-session",
      "-t",
      sessionName,
    ]);
    return res.code === 0;
  }

  /**
   * Tri-state liveness of one session, the same answers as
   * TmuxTerminalBackend.sessionLiveness. "missing" only on proof of absence:
   * the per-user server scope is inactive, or the server PROVEN to be the one
   * the broker started and recorded (verify-server: the socket's listener from
   * the kernel, its uid, its exact cgroup, its pid and start time against the
   * record of this boot) does not list the session. The session list is asked
   * only after that proof, and must come from the proven pid. Everything else
   * is "unknown": a broker before protocol 3 (no request is sent), no usable
   * verify-server answer (exit 71, timeout), a proof that is false or cannot
   * tell, or a list that cannot be read. "unknown" must never end a row.
   */
  async sessionLiveness(
    sessionName: string,
    timeoutMs = BROKERED_LIVENESS_TIMEOUT_MS,
  ): Promise<TmuxSessionLiveness> {
    if (!this.speaksServerProof()) return "unknown";
    let facts: BrokerServerFacts | null;
    try {
      facts = await this.verifyServer(this.exec.uid);
    } catch {
      return "unknown";
    }
    if (!facts) return "unknown";
    if (!facts.scopeActive) return "missing";
    if (facts.serverProven !== true || facts.listenerPid === null) return "unknown";
    let listed: { pid: number; names: string[] } | null = null;
    try {
      const res = await this.control(
        sessionName,
        ["list-sessions", "-F", "#{pid}\t#{session_name}"],
        timeoutMs,
      );
      if (res.code === 0) listed = parseServerSessionList(res.stdout);
    } catch {
      listed = null;
    }
    if (!listed || listed.pid !== facts.listenerPid) return "unknown";
    return listed.names.includes(sessionName) ? "alive" : "missing";
  }

  async getSessionInfo(sessionName: string): Promise<TmuxSessionInfo> {
    // No made-up folder: an answer of the wrong shape is "unknown" (cwd
    // empty). A broker before protocol 3 refuses the formats, so it is not
    // asked. The numbers come first and must be digits; the path is the rest
    // of the line, taken whole (a tab in a folder name cannot shift it).
    const unknown: TmuxSessionInfo = {
      cwd: "",
      cols: 120,
      rows: 30,
      panePid: 0,
      paneCurrentCommand: "",
    };
    if (!this.speaksServerProof()) return unknown;
    const res = await this.control(sessionName, [
      "display-message",
      "-t",
      sessionName,
      "-p",
      PANE_INFO_FORMAT,
    ]);
    if (res.code !== 0 || !res.stdout.endsWith("\n")) return unknown;
    const text = res.stdout.slice(0, -1);
    const fields: string[] = [];
    let at = 0;
    for (let i = 0; i < 3; i++) {
      const tab = text.indexOf("\t", at);
      if (tab < 0) return unknown;
      fields.push(text.slice(at, tab));
      at = tab + 1;
    }
    if (!fields.every((field) => /^[0-9]{1,10}$/.test(field))) return unknown;
    const command = await this.control(sessionName, [
      "display-message",
      "-t",
      sessionName,
      "-p",
      PANE_COMMAND_FORMAT,
    ]);
    return {
      cwd: text.slice(at),
      cols: Number(fields[0]) || 120,
      rows: Number(fields[1]) || 30,
      panePid: Number(fields[2]),
      paneCurrentCommand:
        command.code === 0 && command.stdout.endsWith("\n")
          ? command.stdout.slice(0, -1)
          : "",
    };
  }

  /**
   * fd-safe reconnect-spool read (design §3.5, Codex #5). The mapped user owns
   * (and can swap) the spool, so NEVER blindly follow `pipe.log`: open with
   * O_NOFOLLOW|O_NONBLOCK and fstat a regular file owned by the expected uid
   * with a single link. Any symlink / FIFO / hardlink / owner surprise ⇒ treat
   * as corrupt and skip (replay is best-effort, B1 §2.4).
   */
  async readPipeDelta(
    pipePath: string | null | undefined,
    currentOffset: number,
  ): Promise<TmuxPipeDelta> {
    if (!pipePath) return { chunk: "", offset: currentOffset };
    const { openSync, fstatSync, readSync, closeSync } = this.pipeFs;
    let fd: number | null = null;
    try {
      fd = openSync(
        pipePath,
        fsConstants.O_RDONLY | fsConstants.O_NOFOLLOW | fsConstants.O_NONBLOCK,
      );
      const st = fstatSync(fd);
      if (!st.isFile() || st.uid !== this.exec.uid || st.nlink !== 1) {
        return { chunk: "", offset: currentOffset };
      }
      let offset = currentOffset;
      // A spool shorter than the offset is another spool on the same path (or
      // this one emptied): read from its start, and that read does not
      // continue the last one, so it says skipped and the carries start
      // again, even when the spool is still empty.
      let restarted = false;
      if (st.size < offset) {
        offset = 0;
        restarted = true;
      }
      if (st.size === offset) {
        return restarted ? { chunk: "", offset, skipped: true } : { chunk: "", offset };
      }
      // Further behind than the part the capture program keeps: what lies
      // there may be a hole (zeros), and only a flood puts a reader that far
      // behind. Resume at the newest MAX_PIPE_DELTA_BYTES, so the reader is
      // at the end after this read and markers printed after the flood are
      // seen at once. What is skipped was output of that flood; the delta
      // says so (skipped), so the caller drops a partial escape it carried.
      let skipped = restarted;
      if (st.size - offset > BROKERED_PIPE_KEEP_BYTES) {
        offset = st.size - MAX_PIPE_DELTA_BYTES;
        skipped = true;
      }

      // The capture program is another process: between the fstat above and
      // the read it may add output and free the log's head. So after each
      // read the same descriptor is asked again. The writer only ever frees
      // [0, sizeThen - KEEP) with sizeThen no larger than the size seen after
      // the read (the file only grows), so a chunk that starts within the
      // newest KEEP bytes of THAT size was never freed before it was read.
      // A chunk that starts further back may hold freed bytes (zeros): it is
      // thrown away and the reader moves to the newest MAX_PIPE_DELTA_BYTES.
      // After two discarded reads (a flood outrunning every read) the reader
      // returns nothing at the new offset, without more: reading on at once
      // would only race the same flood again; the next poll goes on from
      // there. So one call makes at most three reads and returns at most one
      // piece; a drain (server.ts drainTmuxPipe) makes at most
      // BROKERED_PIPE_READS_PER_DRAIN calls while a returned piece says more.
      // A discarded read is dropped at once: one piece in memory at a time.
      let size = st.size;
      for (let discarded = 0; ; ) {
        // Bound the allocation: the mapped user controls pipe.log's size, so
        // read at most MAX_PIPE_DELTA_BYTES per call and advance the offset
        // by what we read; more tells the caller to read on at once.
        const length = Math.min(size - offset, MAX_PIPE_DELTA_BYTES);
        const buf = Buffer.allocUnsafe(length);
        const read = readSync(fd, buf, 0, length, offset);
        const sizeAfter = fstatSync(fd).size;
        if (sizeAfter - offset <= BROKERED_PIPE_KEEP_BYTES) {
          // Cut on character boundaries: an unfinished last character stays
          // for the next read, and after a skip the read does not begin with
          // the end of a character it skipped.
          // A restart at 0 begins at the new spool's first byte, not inside
          // a character: only a jump needs fromArbitraryOffset.
          const { text, consumed } = decodeLogBytes(buf.subarray(0, read), {
            fromArbitraryOffset: skipped && offset > 0,
          });
          const delta: TmuxPipeDelta = {
            chunk: text,
            offset: offset + consumed,
          };
          if (skipped) delta.skipped = true;
          if (offset + read < sizeAfter) delta.more = true;
          return delta;
        }
        offset = sizeAfter - MAX_PIPE_DELTA_BYTES;
        skipped = true;
        size = sizeAfter;
        if (++discarded >= 2) return { chunk: "", offset, skipped };
      }
    } catch {
      return { chunk: "", offset: currentOffset };
    } finally {
      if (fd !== null) {
        try {
          closeSync(fd);
        } catch {
          // already closed
        }
      }
    }
  }

  private async hideStatusBar(sessionName: string): Promise<void> {
    await this.control(sessionName, [
      "set-option",
      "-t",
      sessionName,
      "status",
      "off",
    ]);
  }

  private async ensurePipeCapture(
    sessionName: string,
  ): Promise<{ pipePath: string; pipeOffset: number }> {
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

  /**
   * `pipe-pane -o` toggles: a second call closes an open pipe, and this runs
   * on create and on every attach. With a protocol-3 broker the server must
   * first be proven the broker's own (verify-server), then the pane is asked
   * and the pipe is armed only when it reports none open ("0"); no proof or an
   * unreadable answer arms nothing. A broker before protocol 3 refuses those
   * questions, so the pipe is armed unconditionally, as before.
   */
  private async shouldArmPipe(sessionName: string): Promise<boolean> {
    if (!this.speaksServerProof()) return true;
    let facts: BrokerServerFacts | null;
    try {
      facts = await this.verifyServer(this.exec.uid);
    } catch {
      return false;
    }
    if (!facts || !facts.scopeActive || facts.serverProven !== true) return false;
    const state = await this.control(sessionName, [
      "display-message",
      "-t",
      sessionName,
      "-p",
      "#{pane_pipe}",
    ]);
    return state.code === 0 && state.stdout.trim() === "0";
  }

  private async ensurePipeCaptureLocked(
    sessionName: string,
  ): Promise<{ pipePath: string; pipeOffset: number }> {
    const pipePath = this.pipePathFor(sessionName);
    // The broker owns the capture command (helper path + session id); we pass
    // only the fixed -o flag and the validated -t target.
    if (await this.shouldArmPipe(sessionName)) {
      await this.control(sessionName, ["pipe-pane", "-o", "-t", sessionName]);
    }
    return { pipePath, pipeOffset: this.pipeStartOffset(pipePath) };
  }

  /**
   * Where a reader that starts fresh (a create, an attach, a restore after a
   * restart) begins: the end of the spool, before a character the capture
   * program has written only part of, as the shared-server reader does
   * (logTextEndOffset). Everything before it is output from before this
   * attach: read again, its markers, titles and "needs input" / "done"
   * escapes would act a second time (a repeated push notification). This
   * once started at what one read from 0 reached, which for a spool between
   * 1 MiB and 8 MiB was 1 MiB, not the end.
   *
   * The same guarded descriptor as readPipeDelta (O_NOFOLLOW, a regular file
   * of the expected owner with one link): a spool that fails the guards, or
   * none yet, gives 0. When only the read of the last bytes fails, the size:
   * never 0, which would read the whole spool again.
   */
  private pipeStartOffset(pipePath: string): number {
    const { openSync, fstatSync, readSync, closeSync } = this.pipeFs;
    let fd: number | null = null;
    try {
      fd = openSync(
        pipePath,
        fsConstants.O_RDONLY | fsConstants.O_NOFOLLOW | fsConstants.O_NONBLOCK,
      );
      const st = fstatSync(fd);
      if (!st.isFile() || st.uid !== this.exec.uid || st.nlink !== 1) return 0;
      const size = st.size;
      if (size <= 0) return 0;
      const from = Math.max(0, size - 3);
      try {
        const tail = Buffer.alloc(size - from);
        const read = readSync(fd, tail, 0, tail.length, from);
        // A short read (the spool changed under it): what the missing bytes
        // are is unknown, so no boundary is guessed from a part of them.
        if (read !== tail.length) return size;
        return from + completeUtf8Length(tail);
      } catch {
        return size;
      }
    } catch {
      return 0;
    } finally {
      if (fd !== null) {
        try {
          closeSync(fd);
        } catch {
          // already closed
        }
      }
    }
  }
}

/**
 * Per-uid cache of brokered tmux backends (design §5). The execution-context
 * resolver returns a uid; this hands back the one backend instance for that uid
 * so attach/resize/capture/kill all route to the same per-user server, and a
 * disabled user's teardown can stop that user's whole server scope.
 */
export class BrokeredTmuxBackendCache {
  private readonly namespace: string;
  private readonly captureRoot: string;
  private readonly brokerProtocol?: () => number | null;
  private readonly byUid = new Map<number, BrokeredTmuxBackend>();

  constructor(options: {
    namespace: string;
    captureRoot: string;
    brokerProtocol?: () => number | null;
  }) {
    this.namespace = options.namespace;
    this.captureRoot = options.captureRoot;
    this.brokerProtocol = options.brokerProtocol;
  }

  get(exec: BrokeredExecContext): BrokeredTmuxBackend {
    const existing = this.byUid.get(exec.uid);
    if (existing) {
      // A cached instance is reused ONLY when the full identity tuple still
      // matches (Codex S3b #2). If the mapping for this uid was deleted and the
      // uid re-issued to a different DeckTerm principal (gid/username changed),
      // the stale backend must never route the new principal's ops — build a
      // fresh one bound to the new identity and evict the old.
      if (
        existing.exec.gid === exec.gid &&
        existing.exec.osUsername === exec.osUsername
      ) {
        return existing;
      }
    }
    const backend = new BrokeredTmuxBackend({
      namespace: this.namespace,
      captureRoot: this.captureRoot,
      exec,
      brokerProtocol: this.brokerProtocol,
    });
    this.byUid.set(exec.uid, backend);
    return backend;
  }

  peek(uid: number): BrokeredTmuxBackend | undefined {
    return this.byUid.get(uid);
  }
}
