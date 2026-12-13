import { afterEach, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { TMUX_CLIENT_MODE_RESTORE } from "./terminal-replay";
import { TmuxTerminalBackend } from "./tmux-terminal-backend";

// What tmux does with bracketed paste, on the tmux this run finds (3.8 on the
// development host, the distribution's 3.4 in CI). DeckTerm relies on it when
// it tells each page that bracketed paste is on (TMUX_CLIENT_MODE_RESTORE):
//
// - tmux turns bracketed paste on for its OWN client once, when the client
//   attaches, whether or not the program in the pane asked for it;
// - a paste that arrives from the client between the paste markers reaches a
//   pane that asked for bracketed paste with its markers, once;
// - the same paste reaches a pane that did not ask as plain text, no markers.
//
// Real private tmux servers (one per test, -f /dev/null, temp HOME, short
// socket folder, stopped by PID), with the attach client on a Bun.Terminal
// PTY like DeckTerm's.

const TMUX_AVAILABLE = Boolean(Bun.which("tmux"));
const BunTerminal = (Bun as any).Terminal as
  | (new (opts: {
      cols: number;
      rows: number;
      data: (terminal: unknown, data: string | Uint8Array) => void;
    }) => { write(data: string): void; close(): void })
  | undefined;
const CAN_ATTACH = TMUX_AVAILABLE && typeof BunTerminal === "function";

const PASTE_START = "\x1b[200~";
const PASTE_END = "\x1b[201~";

type Fixture = {
  root: string;
  socket: string;
  session: string;
  backend: TmuxTerminalBackend;
  serverPid: number;
  clientOutput: string[];
  attach?: {
    proc: { kill(): void };
    pty: { write(d: string): void; close(): void };
  };
};
const fixtures: Fixture[] = [];

afterEach(() => {
  for (const fx of fixtures.splice(0)) {
    try {
      fx.attach?.proc.kill();
      fx.attach?.pty.close();
    } catch {
      // already gone
    }
    if (fx.serverPid > 0) {
      try {
        process.kill(fx.serverPid, "SIGTERM");
      } catch {
        // already gone
      }
    }
    rmSync(fx.root, { recursive: true, force: true });
  }
});

function tmuxEnv(root: string) {
  return {
    HOME: root,
    PATH: process.env.PATH ?? "/usr/bin:/bin",
    LANG: "C.UTF-8",
    TERM: "xterm-256color",
  };
}

async function waitFor<T>(
  probe: () => T | Promise<T>,
  ok: (value: T) => boolean,
  timeoutMs = 5_000,
): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  let value = await probe();
  while (!ok(value) && Date.now() < deadline) {
    await Bun.sleep(25);
    value = await probe();
  }
  return value;
}

function startPane(command: (root: string) => string): Fixture {
  const root = mkdtempSync(join(tmpdir(), "dtbp-"));
  const socket = join(root, "s");
  const session = "dtbp_pane";
  const created = Bun.spawnSync(
    [
      "tmux",
      "-f",
      "/dev/null",
      "-S",
      socket,
      "new-session",
      "-d",
      "-s",
      session,
      "-x",
      "80",
      "-y",
      "20",
      "sh",
      "-c",
      command(root),
    ],
    { stdout: "pipe", stderr: "pipe", env: tmuxEnv(root) },
  );
  expect(created.exitCode).toBe(0);
  const pid = Bun.spawnSync(
    ["tmux", "-S", socket, "display-message", "-p", "#{pid}"],
    { stdout: "pipe", stderr: "pipe", env: tmuxEnv(root) },
  );
  const backend = new TmuxTerminalBackend({
    namespace: "dtbp",
    socketPath: socket,
    pipeDir: join(root, "pipes"),
    shellCommandResolver: async () => ["/bin/sh"],
    env: tmuxEnv(root),
  });
  const fx: Fixture = {
    root,
    socket,
    session,
    backend,
    serverPid: Number(new TextDecoder().decode(pid.stdout)),
    clientOutput: [],
  };
  fixtures.push(fx);
  return fx;
}

async function attachClient(fx: Fixture) {
  const decoder = new TextDecoder();
  const pty = new BunTerminal!({
    cols: 80,
    rows: 20,
    data: (_terminal, data) => {
      fx.clientOutput.push(
        typeof data === "string" ? data : decoder.decode(data, { stream: true }),
      );
    },
  });
  const { proc } = await fx.backend.attach(fx.session, {
    cwd: fx.root,
    cols: 80,
    rows: 20,
    terminal: pty,
    env: tmuxEnv(fx.root),
    waitForClient: true,
  });
  fx.attach = { proc, pty };
  return pty;
}

function readLatin1(path: string): string {
  try {
    return readFileSync(path, "latin1");
  } catch {
    return "";
  }
}

test("the mode DeckTerm restores on a page is bracketed paste, and nothing else", () => {
  expect(TMUX_CLIENT_MODE_RESTORE).toBe("\x1b[?2004h");
});

test.skipIf(!CAN_ATTACH)(
  "tmux turns bracketed paste on for its own client at attach, also when the pane never asked",
  async () => {
    const fx = startPane(() => "stty raw -echo; exec cat > /dev/null");
    await attachClient(fx);
    const seen = await waitFor(
      () => fx.clientOutput.join(""),
      (text) => text.includes("\x1b[?2004h"),
    );
    expect(seen).toContain(TMUX_CLIENT_MODE_RESTORE);
  },
);

test.skipIf(!CAN_ATTACH)(
  "a paste between the markers reaches a pane that asked for bracketed paste with its markers, once",
  async () => {
    const fx = startPane(
      (root) =>
        `printf '\\033[?2004h'; stty raw -echo; exec cat > ${root}/in.bin`,
    );
    const out = join(fx.root, "in.bin");
    const pty = await attachClient(fx);
    await waitFor(
      () => fx.clientOutput.join(""),
      (text) => text.includes("\x1b[?2004h"),
    );
    // What xterm sends for a pasted "one<newline>two" while its bracketed
    // paste mode is on.
    pty.write(`${PASTE_START}one\rtwo${PASTE_END}`);
    pty.write("X");
    const received = await waitFor(
      () => readLatin1(out),
      (text) => text.endsWith("X"),
    );
    expect(received).toBe(`${PASTE_START}one\rtwo${PASTE_END}X`);
  },
);

test.skipIf(!CAN_ATTACH)(
  "the same paste reaches a pane that did not ask as plain text, without markers",
  async () => {
    const fx = startPane(
      (root) => `stty raw -echo; exec cat > ${root}/in.bin`,
    );
    const out = join(fx.root, "in.bin");
    const pty = await attachClient(fx);
    await waitFor(
      () => fx.clientOutput.join(""),
      (text) => text.includes("\x1b[?2004h"),
    );
    pty.write(`${PASTE_START}one\rtwo${PASTE_END}`);
    pty.write("X");
    const received = await waitFor(
      () => readLatin1(out),
      (text) => text.endsWith("X"),
    );
    expect(received).not.toContain("\x1b[20");
    expect(received.replace(/[\r\n]/g, "|")).toBe("one|twoX");
  },
);
