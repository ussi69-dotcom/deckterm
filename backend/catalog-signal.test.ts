// The change signal the page listens to (audit row R3): the server sends a
// content-free {type:"agents_changed"} frame to a person's terminal sockets
// that opted in with agents=1. Before speed R3 it was sent only when an
// agent's screen status changed. The page now refreshes its session list on
// this frame instead of after every burst of output, so the frame must also
// come when one of the person's sessions opens or closes (another device),
// and when a notification escape (OSC 9/777/99) raises attention. Plain
// output must not send it.
//
// A real server in a child process (raw backend, no tmux), as in
// ws-auth-boundary.test.ts, so this file's process holds no foundation state.
import { afterAll, beforeAll, expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

let dir = "";
let child: ReturnType<typeof Bun.spawn> | null = null;
let base = "";
// No Origin header: a same-host tool, as the server's own trusted origins
// name the configured port, and this server listens on a free one.
const headers = () => ({
  "X-DeckTerm-Request": "1",
  "Content-Type": "application/json",
});

beforeAll(async () => {
  dir = await mkdtemp(join(tmpdir(), "dk-signal-"));
  const serverPath = new URL("./server.ts", import.meta.url).pathname;
  const script =
    "const {startWebServer} = await import(" + JSON.stringify(serverPath) + ");" +
    "try {const server=await startWebServer('127.0.0.1',0); console.log('READY:'+server.port);" +
    " setInterval(()=>{},1000);} catch(e) {console.error(e);process.exit(1)}";
  child = Bun.spawn([process.execPath, "-e", script], {
    env: {
      HOME: dir,
      PATH: process.env.PATH || "/usr/bin:/bin",
      LANG: "C.UTF-8",
      SHELL: "/bin/bash",
      DECKTERM_STATE_DIR: join(dir, "state"),
      ALLOWED_FILE_ROOTS: dir,
      HOST: "127.0.0.1",
      PORT: "0",
      DECKTERM_RUNTIME_ENV: "development",
      DECKTERM_PUBLISH_MODE: "local",
      DECKTERM_LEGACY_NO_BOOTSTRAP: "1",
      DECKTERM_OS_ISOLATION: "0",
      CF_ACCESS_REQUIRED: "0",
      TMUX_BACKEND: "0",
      DECKTERM_PREFLIGHT: "0",
    },
    stdout: "pipe",
    stderr: "pipe",
  });
  const reader = (child.stdout as ReadableStream<Uint8Array>).getReader();
  let text = "";
  let port = 0;
  const deadline = Date.now() + 20_000;
  while (!port) {
    if (Date.now() > deadline) throw new Error("fixture server did not start");
    const result = await reader.read();
    if (result.done) throw new Error("fixture server failed to start");
    text += new TextDecoder().decode(result.value);
    port = Number(/READY:(\d+)/.exec(text)?.[1] || 0);
  }
  reader.releaseLock();
  base = "http://127.0.0.1:" + port;
});

afterAll(async () => {
  child?.kill("SIGKILL");
  await child?.exited;
  if (dir) await rm(dir, { recursive: true, force: true });
});

async function createTerminal(): Promise<string> {
  const response = await fetch(base + "/api/terminals", {
    method: "POST",
    headers: headers(),
    body: JSON.stringify({ cwd: dir, cols: 80, rows: 24 }),
  });
  if (response.status !== 200) {
    throw new Error("create failed: " + response.status + " " + (await response.text()));
  }
  return String(((await response.json()) as { id: string }).id);
}

async function endTerminal(id: string) {
  const response = await fetch(base + "/api/terminals/" + id, {
    method: "DELETE",
    headers: headers(),
  });
  expect(response.status).toBe(200);
}

function openSocket(id: string) {
  const frames: string[] = [];
  const ws = new WebSocket(
    base.replace("http", "ws") + "/ws/terminals/" + id + "?clientId=signal-test&agents=1",
  );
  ws.onmessage = (event) => {
    const data = String(event.data);
    try {
      if (JSON.parse(data)?.type === "agents_changed") frames.push(data);
    } catch {
      // terminal output, not a frame
    }
  };
  const opened = new Promise<void>((resolve, reject) => {
    ws.onopen = () => resolve();
    ws.onerror = () => reject(new Error("socket failed"));
  });
  return { ws, frames, opened };
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

async function waitForFrame(frames: string[], timeoutMs = 3_000): Promise<boolean> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (frames.length > 0) return true;
    await sleep(25);
  }
  return false;
}

let watched = "";
let socket: ReturnType<typeof openSocket>;

async function settleAndClear() {
  // Past the server's coalescing window (500 ms).
  await sleep(1_000);
  socket.frames.length = 0;
}

test("a watched terminal's socket opts in to the signal", async () => {
  watched = await createTerminal();
  socket = openSocket(watched);
  await socket.opened;
  // The shell's first prompt is plain output too.
  await sleep(1_500);
  await settleAndClear();
});

test("plain output sends no signal", async () => {
  socket.ws.send(JSON.stringify({ type: "input", data: "echo plain-output\r" }));
  await sleep(1_500);
  expect(socket.frames).toEqual([]);
});

test("a plain shell's window title sends no signal", async () => {
  await settleAndClear();
  socket.ws.send(
    JSON.stringify({
      type: "input",
      data: "printf '\\033]0;user@host: ~/project\\a'\r",
    }),
  );
  await sleep(1_500);
  expect(socket.frames).toEqual([]);
});

// The session title (audit 2026-12-11, H3): an agent's window title rides on
// the session list, so a new title wakes the pages, but at most once per
// AGENT_TITLE_SIGNAL_INTERVAL_MS (5 s) per session, and the glyph agents
// animate in front of it is no change at all.
const startMarker = "printf '\\033]9;9;deckterm;agent;claude;start\\a'";
const doneMarker = "printf '\\033]9;9;deckterm;agent;claude;done;0\\a'";
const typeLine = (line: string) =>
  socket.ws.send(JSON.stringify({ type: "input", data: line + "\r" }));

test("an agent's new session title sends the signal", async () => {
  typeLine(startMarker);
  // Past the agent's start (its status grace is 3 s) and its own signals.
  await sleep(4_000);
  await settleAndClear();
  typeLine("printf '\\033]0;\u2733 Fix the login bug\\a'");
  expect(await waitForFrame(socket.frames)).toBe(true);
}, 15_000);

test("the glyph an agent animates in front of its title sends no signal", async () => {
  // Past the title signal's interval, so a change would signal at once.
  await sleep(5_000);
  await settleAndClear();
  typeLine(
    "for g in \u280b \u2819 \u2839 \u2838 \u2733 \u280b \u2819 \u2839 \u2838 \u2733; do printf '\\033]0;%s Fix the login bug\\a' $g; sleep 0.1; done",
  );
  await sleep(2_000);
  expect(socket.frames).toEqual([]);
}, 15_000);

test("a title whose words change twenty times a second sends at most two signals in four seconds", async () => {
  await sleep(5_000);
  await settleAndClear();
  typeLine(
    "for i in $(seq 1 60); do printf '\\033]0;\u280b Step %s of the migration\\a' $i; sleep 0.05; done",
  );
  await sleep(4_000);
  // Without the pacing the per-person half-second window alone would let
  // about seven through.
  expect(socket.frames.length).toBeGreaterThanOrEqual(1);
  expect(socket.frames.length).toBeLessThanOrEqual(2);
  typeLine(doneMarker);
  await sleep(500);
}, 15_000);

test("a session of the same person opening elsewhere sends the signal", async () => {
  await settleAndClear();
  const other = await createTerminal();
  const arrived = await waitForFrame(socket.frames);
  await endTerminal(other);
  expect(arrived).toBe(true);
});

test("a session of the same person closing elsewhere sends the signal", async () => {
  const other = await createTerminal();
  await settleAndClear();
  await endTerminal(other);
  expect(await waitForFrame(socket.frames)).toBe(true);
});

test("a notification escape (OSC 777) sends the signal", async () => {
  await settleAndClear();
  socket.ws.send(
    JSON.stringify({
      type: "input",
      data: "printf '\\033]777;notify;Build;finished\\a'\r",
    }),
  );
  expect(await waitForFrame(socket.frames)).toBe(true);
  socket.ws.close();
  await endTerminal(watched);
});
