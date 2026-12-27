import { afterEach, expect, test } from "bun:test";
import net from "node:net";
import { readFileSync } from "node:fs";
import { chmod, mkdir, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  TMUX_CLIENT_MODE_RESTORE,
  clientModeRestoreFor,
} from "./services/terminal-replay";

// A page is told that bracketed paste is on.
//
// tmux turns bracketed paste on for its own client when the client attaches
// (services/tmux-bracketed-paste.test.ts). DeckTerm's attach client starts
// before any page is connected, and a reconnecting page gets a text capture of
// the screen, so the page's terminal never saw that sequence: it pasted a
// two-line text as typed keys, a shell ran the first line at once and an agent
// read the line break as Enter. The server now sends the sequence to each page
// of a tmux-backed terminal when it connects and after each replay.
//
// Isolation as in attach-exit-liveness.test.ts: the server is a child process
// with a fully explicit environment started with `--no-env-file`; state
// folder, tmux socket and HOME live under a short mkdtemp root; the port comes
// from the OS; cleanup ends only processes whose command line names one of
// this file's temp roots.

const TMUX_AVAILABLE = Boolean(Bun.which("tmux"));
const REPO_ROOT = join(import.meta.dir, "..");

const childProcesses = new Set<Bun.Subprocess>();
const runRoots: string[] = [];
const tmuxSockets: string[] = [];

afterEach(async () => {
  for (const child of childProcesses) {
    child.kill("SIGTERM");
    try {
      await child.exited;
    } catch {
      // Ignore shutdown races during cleanup.
    }
  }
  childProcesses.clear();
  for (const socket of tmuxSockets.splice(0)) {
    await chmod(socket, 0o700).catch(() => {});
  }
  await killProcessesUnder(runRoots);
  await Promise.all(
    runRoots.splice(0).map((dir) => rm(dir, { recursive: true, force: true })),
  );
});

async function processesReferencing(roots: string[]): Promise<number[]> {
  const ps = Bun.spawn(["ps", "-eo", "pid=,args="], {
    stdout: "pipe",
    stderr: "ignore",
  });
  const out = await new Response(ps.stdout).text();
  await ps.exited;
  const pids: number[] = [];
  for (const line of out.split("\n")) {
    const match = line.match(/^\s*(\d+)\s+(.*)$/);
    if (!match) continue;
    const pid = Number(match[1]);
    if (pid === process.pid) continue;
    if (roots.some((root) => match[2].includes(`${root}/`))) pids.push(pid);
  }
  return pids;
}

/** Kills the tmux servers (and pipe-pane writers) these tests started. */
async function killProcessesUnder(roots: string[]): Promise<void> {
  if (roots.length === 0) return;
  for (const signal of ["SIGTERM", "SIGKILL"] as const) {
    const pids = await processesReferencing(roots);
    if (pids.length === 0) return;
    for (const pid of pids) {
      try {
        process.kill(pid, signal);
      } catch {
        // Already gone.
      }
    }
    await Bun.sleep(200);
  }
}

async function getFreePort(): Promise<number> {
  return await new Promise((resolve, reject) => {
    const srv = net.createServer();
    srv.on("error", reject);
    srv.listen(0, "127.0.0.1", () => {
      const address = srv.address();
      if (!address || typeof address === "string") {
        srv.close();
        reject(new Error("Failed to allocate free port"));
        return;
      }
      const port = address.port;
      srv.close((err) => (err ? reject(err) : resolve(port)));
    });
  });
}

interface Harness {
  port: number;
  root: string;
  stateDir: string;
  workRoot: string;
  home: string;
  namespace: string;
  socket: string;
  child: Bun.Subprocess;
  /** stdout+stderr of every server process this harness started. */
  output: string[];
}

function drain(
  stream: ReadableStream<Uint8Array> | number | undefined | null,
  sink: string[],
) {
  if (!stream || typeof stream === "number") return;
  void (async () => {
    const decoder = new TextDecoder();
    for await (const chunk of stream) {
      sink.push(decoder.decode(chunk, { stream: true }));
    }
  })().catch(() => {});
}

function spawnServer(h: Omit<Harness, "child">): Bun.Subprocess {
  // Fully explicit: nothing is inherited, and `--no-env-file` stops the
  // child's `bun run` from backfilling absent vars from the repo .env.
  const env: Record<string, string> = {
    HOME: h.home,
    USER: process.env.USER || "deckterm-test",
    PATH: process.env.PATH || "/usr/local/bin:/usr/bin:/bin",
    LANG: "C.UTF-8",
    SHELL: "/bin/bash",
    HOST: "127.0.0.1",
    PORT: String(h.port),
    TMUX_BACKEND: "1",
    TMUX_SESSION_NAMESPACE: h.namespace,
    TMUX_REQUIRE_EXTERNAL_SERVER: "0",
    DECKTERM_STATE_DIR: h.stateDir,
    ALLOWED_FILE_ROOTS: h.workRoot,
    DECKTERM_LEGACY_NO_BOOTSTRAP: "1",
    DECKTERM_RUNTIME_ENV: "development",
    DECKTERM_PUBLISH_MODE: "local",
    DECKTERM_OS_ISOLATION: "0",
    DECKTERM_RETENTION_DISABLED: "1",
    // Short, so a frozen-tmux restart still opens the port well inside
    // waitForHealth's window.
    DECKTERM_STARTUP_TMUX_TIMEOUT_MS: "3000",
    CF_ACCESS_REQUIRED: "0",
    CF_ACCESS_TEAM_NAME: "",
    CF_ACCESS_AUD: "",
  };
  const child = Bun.spawn(
    [process.execPath, "--no-env-file", "run", "backend/index.ts"],
    { cwd: REPO_ROOT, env, stdout: "pipe", stderr: "pipe" },
  );
  childProcesses.add(child);
  drain(child.stdout, h.output);
  drain(child.stderr, h.output);
  return child;
}

async function waitForHealth(h: Omit<Harness, "child">): Promise<void> {
  for (let attempt = 0; attempt < 150; attempt++) {
    try {
      const res = await fetch(`http://127.0.0.1:${h.port}/api/health`, {
        signal: AbortSignal.timeout(2000),
      });
      if (res.ok) return;
    } catch {
      // Not listening yet.
    }
    await Bun.sleep(100);
  }
  throw new Error(
    `Server on port ${h.port} never became healthy:\n${h.output.join("")}`,
  );
}

async function startHarness(): Promise<Harness> {
  const root = await mkdtemp(join(tmpdir(), "dtpm-"));
  runRoots.push(root);
  const port = await getFreePort();
  const namespace = `pm${port}`;
  const stateDir = join(root, "s");
  const base = {
    port,
    root,
    stateDir,
    workRoot: join(root, "w"),
    home: join(root, "h"),
    namespace,
    socket: join(stateDir, "tmux", `deckterm_${namespace}.sock`),
    output: [] as string[],
  };
  expect(base.socket.length).toBeLessThan(100);
  await mkdir(base.workRoot, { recursive: true });
  await mkdir(base.home, { recursive: true });
  tmuxSockets.push(base.socket);
  const child = spawnServer(base);
  await waitForHealth(base);
  return { ...base, child };
}


async function createTerminal(h: Harness, cwd = h.workRoot): Promise<string> {
  const res = await fetch(`http://127.0.0.1:${h.port}/api/terminals`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ cols: 80, rows: 24, cwd }),
  });
  expect(res.status).toBe(200);
  const body = (await res.json()) as { id: string };
  expect(typeof body.id).toBe("string");
  return body.id;
}


async function waitFor(
  check: () => boolean | Promise<boolean>,
  what: string,
  timeoutMs = 10_000,
): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await check()) return;
    await Bun.sleep(50);
  }
  throw new Error(`Timed out waiting for ${what}`);
}

interface WsHandle {
  ws: WebSocket;
  messages: string[];
  closed: Promise<void>;
  isClosed: () => boolean;
}


async function attachWs(h: Harness, id: string): Promise<WsHandle> {
  const ws = new WebSocket(`ws://127.0.0.1:${h.port}/ws/terminals/${id}`);
  const messages: string[] = [];
  const decoder = new TextDecoder();
  ws.addEventListener("message", (event) => {
    const data = event.data as unknown;
    if (typeof data === "string") messages.push(data);
    else if (data instanceof ArrayBuffer) messages.push(decoder.decode(data));
    else if (data instanceof Uint8Array) messages.push(decoder.decode(data));
  });
  let closedFlag = false;
  const closed = new Promise<void>((resolve) => {
    ws.addEventListener("close", () => {
      closedFlag = true;
      resolve();
    });
  });
  await new Promise<void>((resolve, reject) => {
    ws.addEventListener("open", () => resolve());
    ws.addEventListener("error", () => reject(new Error("WS failed to open")));
  });
  return { ws, messages, closed, isClosed: () => closedFlag };
}


const joined = (handle: WsHandle, from = 0) => handle.messages.slice(from).join("");

test("the restore is bracketed paste for a tmux-backed terminal and nothing without tmux", () => {
  expect(clientModeRestoreFor({ tmuxBacked: true })).toBe(TMUX_CLIENT_MODE_RESTORE);
  expect(clientModeRestoreFor({ tmuxBacked: false })).toBe("");
});

test("the server sends the restore at a page's first connection and after each replay, through the one helper", () => {
  const server = readFileSync(join(import.meta.dir, "server.ts"), "utf8");
  // Booleans, so a failure does not print the whole file.
  expect(server.includes("function sendClientModeRestore(")).toBe(true);
  expect(
    server.includes(
      "clientModeRestoreFor({\n    tmuxBacked: Boolean(TMUX_BACKEND && term.sessionName),\n  })",
    ),
  ).toBe(true);
  // Once in the socket's open handler (first connection), twice in the
  // reconnect replay (after the replay, and after its fallback).
  expect(server.split("sendClientModeRestore(ws, term);").length - 1).toBe(3);
});

test.skipIf(!TMUX_AVAILABLE)(
  "a page of a tmux-backed terminal is told bracketed paste is on: at its first connection and after a reconnect's replay",
  async () => {
    const h = await startHarness();
    const id = await createTerminal(h);

    const first = await attachWs(h, id);
    await waitFor(
      () => joined(first).includes(TMUX_CLIENT_MODE_RESTORE),
      "the bracketed-paste sequence on the first connection",
      5_000,
    );
    first.ws.close();
    await first.closed;

    // A second page of the same terminal: the server replays a capture of the
    // screen (it clears the page's screen first), then says the mode again.
    const second = await attachWs(h, id);
    await waitFor(
      () => joined(second).includes("replay-complete"),
      "the end of the reconnect replay",
      8_000,
    );
    const text = joined(second);
    const clear = text.indexOf("\x1b[2J\x1b[H");
    const restore = text.lastIndexOf(TMUX_CLIENT_MODE_RESTORE);
    expect(clear).toBeGreaterThanOrEqual(0);
    expect(restore).toBeGreaterThan(clear);
    expect(restore).toBeLessThan(text.indexOf("replay-complete"));
    second.ws.close();
    await second.closed;
  },
  60_000,
);

// The scrollback after a replay. The replay is the whole history of the tmux
// pane, and the page still holds the lines it had before the reconnect: the
// server clears them first, or each reconnect adds the history once more.
// The page's own xterm.js (web/vendor) takes what the server sends.

interface PageTerminal {
  write(data: string, done: () => void): void;
  buffer: {
    active: {
      baseY: number;
      length: number;
      getLine(y: number): { translateToString(trimRight: boolean): string } | undefined;
    };
  };
}

function pageTerminal(): PageTerminal {
  const source = readFileSync(join(REPO_ROOT, "web/vendor/xterm.min.js"), "utf8");
  const mod = { exports: {} as { Terminal?: new (options: object) => PageTerminal } };
  // No `navigator`: xterm.js then takes itself to run outside a browser.
  new Function("module", "exports", "self", "window", "navigator", source)(
    mod, mod.exports, {}, {}, undefined,
  );
  return new mod.exports.Terminal!({ cols: 80, rows: 24, scrollback: 10_000, allowProposedApi: true });
}

const linesOf = (page: PageTerminal) =>
  Array.from({ length: page.buffer.active.length }, (_, y) =>
    page.buffer.active.getLine(y)!.translateToString(true),
  );
const rowsOf = (page: PageTerminal) => linesOf(page).filter((line) => /^row-\d+-end$/.test(line));

/** Writes a connection's terminal output, from message `from` on, to the page. */
const show = (page: PageTerminal, handle: WsHandle, from = 0) =>
  new Promise<void>((done) =>
    page.write(
      handle.messages.slice(from).filter((message) => !message.startsWith('{"type":')).join(""),
      done,
    ),
  );

test.skipIf(!TMUX_AVAILABLE)(
  "a page that connects again holds each line of the history once, also under a full-screen program",
  async () => {
    const h = await startHarness();
    const id = await createTerminal(h);
    const page = pageTerminal();
    const type = (handle: WsHandle, data: string) =>
      handle.ws.send(JSON.stringify({ type: "input", data }));
    const reconnect = async (previous: WsHandle) => {
      previous.ws.close();
      await previous.closed;
      const next = await attachWs(h, id);
      await waitFor(() => joined(next).includes('"phase":"ready"'), "the end of the replay");
      await show(page, next);
      return next;
    };
    const rows = Array.from({ length: 60 }, (_, i) => `row-${i + 1}-end`);

    let handle = await attachWs(h, id);
    type(handle, "for i in $(seq 1 60); do echo row-$i-end; done\r");
    await waitFor(() => joined(handle).includes("row-60-end"), "the printed rows");
    await Bun.sleep(200);
    await show(page, handle);

    for (let i = 0; i < 3; i++) {
      handle = await reconnect(handle);
      expect(rowsOf(page)).toEqual(rows);
    }

    let from = handle.messages.length;
    type(handle, "printf '\\033[?1049h\\033[2J\\033[Hfull%s' screen; read -r _; printf '\\033[?1049l'\r");
    await waitFor(() => joined(handle, from).includes("fullscreen"), "the full-screen program");
    await Bun.sleep(200);
    await show(page, handle, from);
    handle = await reconnect(handle);
    // The program's screen, and nothing twice above it.
    const lines = linesOf(page);
    expect(lines.slice(page.buffer.active.baseY).filter(Boolean)).toEqual(["fullscreen"]);
    expect(rowsOf(page)).toEqual(rows.slice(0, rowsOf(page).length));

    // The program ends: tmux paints the shell's screen again.
    from = handle.messages.length;
    type(handle, "\r");
    await waitFor(() => joined(handle, from).includes("row-60-end"), "the shell's screen");
    await Bun.sleep(200);
    await show(page, handle, from);
    expect(rowsOf(page)).toEqual(rows);
    handle.ws.close();
    await handle.closed;
  },
  60_000,
);
