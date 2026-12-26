// Terminal output is untrusted (audit 2026-12-11, row S12): what a program
// prints may change what DeckTerm shows, never what DeckTerm does. These
// tests print crafted bytes from a real terminal of a real server and check
// that the server does not act on them by itself.
//
// A real server in a child process (raw backend, no tmux), as in
// catalog-signal.test.ts, so this file's process holds no foundation state.
// Its shell is a stand-in: a /bin/sh script that, when its start folder holds
// a `.play` script, runs it and then copies whatever is typed into it to
// `.typed` in that folder (so a test sees any input DeckTerm sends). Nothing here
// can start a real agent; a process whose argument line ends in "claude"
// stands in for one.
import { afterAll, beforeAll, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  readFileSync,
  writeFileSync,
} from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

let dir = "";
let child: ReturnType<typeof Bun.spawn> | null = null;
let base = "";
const headers = () => ({
  "X-DeckTerm-Request": "1",
  "Content-Type": "application/json",
});
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
// The marker DeckTerm's bash wrapper prints, as a printf format for /bin/sh.
const marker = (payload: string) =>
  "printf '\\033]9;9;deckterm;" + payload + "\\007'";

beforeAll(async () => {
  dir = await mkdtemp(join(tmpdir(), "dk-untrusted-"));
  const fakeShell = join(dir, "fake-shell");
  writeFileSync(
    fakeShell,
    [
      "#!/bin/sh",
      'if [ -f "$PWD/.play" ]; then . "$PWD/.play"; fi',
      'exec cat > "$PWD/.typed"',
      "",
    ].join("\n"),
  );
  chmodSync(fakeShell, 0o755);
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
      SHELL: fakeShell,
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
      DECKTERM_TASK_PROVIDERS: "codex,claude",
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

async function api(method: string, path: string, body?: unknown) {
  const response = await fetch(base + path, {
    method,
    headers: headers(),
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const text = await response.text();
  if (response.status !== 200) {
    throw new Error(method + " " + path + ": " + response.status + " " + text);
  }
  return JSON.parse(text);
}

// A folder whose shell runs `lines` (sh) first.
function playFolder(name: string, lines: string[]): string {
  const folder = join(dir, name);
  mkdirSync(folder, { recursive: true });
  writeFileSync(join(folder, ".play"), lines.join("\n") + "\n");
  return folder;
}

async function waitFor<T>(
  probe: () => Promise<T | null | undefined | false> | T | null | undefined | false,
  timeoutMs = 10_000,
): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const value = await probe();
    if (value) return value;
    await sleep(50);
  }
  throw new Error("timed out waiting for condition");
}

test("an agent-done marker printed while the agent still runs does not move a task's judge step; the wrapper's marker after the agent ended does", async () => {
  // The judge terminal: the start marker as the wrapper prints it, then an
  // "agent" (a process named claude) that prints a forged done marker, for
  // example because it quotes a file, and keeps running for 3 s. Only after
  // it has ended does the shell print the real done marker.
  const project = playFolder("judge", [
    "sleep 1",
    marker("agent;claude;start"),
    // In double quotes the single quotes and backslashes reach sh -c as they are.
    'sh -c "' + marker("agent;claude;done;0") + '; sleep 3; :" claude',
    "sleep 0.3",
    marker("agent;claude;done;0"),
  ]);
  const task = await api("POST", "/api/tasks", {
    title: "Forged done",
    description: "A judge whose agent prints a forged done marker.",
    projectRoot: project,
    workerProvider: "claude",
    judgeProvider: "claude",
    useWorktree: false,
  });
  const started = await api("POST", "/api/tasks/" + task.id + "/judge", {});
  expect(started.task.status).toBe("judge-running");

  // The forged marker has been printed (at about 1 s) while the agent runs.
  await sleep(2_500);
  const during = await api("GET", "/api/tasks/" + task.id);
  expect(during.status).toBe("judge-running");

  // The agent ends at about 4 s and the wrapper's marker follows: no verdict
  // file was written, so the judge step ends as "needs-user".
  const after = await waitFor(async () => {
    const current = await api("GET", "/api/tasks/" + task.id);
    return current.status !== "judge-running" ? current : null;
  });
  expect(after.status).toBe("needs-user");
  await api("DELETE", "/api/terminals/" + started.terminal.id).catch(() => {});
}, 30_000);

test("state markers printed in a loop do not write a database row for each one", async () => {
  // 300 forged command-finished markers, alternating the exit code so each
  // one changes the terminal's state, about 10 ms apart.
  const folder = playFolder("state-flood", [
    "sleep 0.5",
    "i=0",
    "while [ $i -lt 300 ]; do",
    "  " + marker("running;done;%s").replace("\\007'", "\\007' $((i % 2 + 1))"),
    "  sleep 0.01",
    "  i=$((i + 1))",
    "done",
    ": > \"$PWD/.played\"",
  ]);
  const created = await api("POST", "/api/terminals", {
    cwd: folder,
    cols: 80,
    rows: 24,
  });
  await waitFor(() => existsSync(join(folder, ".played")), 20_000);
  // Past the trailing write of the last state.
  await sleep(1_500);
  const db = new Database(join(dir, "state", "deckterm.db"), { readonly: true });
  try {
    const rows = db
      .query(
        "SELECT data_json FROM terminal_events WHERE terminal_id = ? AND kind = 'state' ORDER BY id",
      )
      .all(created.id) as Array<{ data_json: string }>;
    expect(rows.length).toBeGreaterThan(0);
    // The loop runs for several seconds; one row per second at most, plus
    // the first and the trailing one.
    expect(rows.length).toBeLessThan(20);
    // The last state the loop printed is the one kept.
    expect(JSON.parse(rows[rows.length - 1].data_json).lastExitCode).toBe(2);
  } finally {
    db.close();
  }
  await api("DELETE", "/api/terminals/" + created.id).catch(() => {});
}, 40_000);

test("crafted output of every kind changes only what is shown, as text, within its caps, and types nothing", async () => {
  const rlo = "\\342\\200\\256"; // U+202E, right-to-left override
  const folder = playFolder("every-kind", [
    "sleep 0.5",
    // A notification escape with markup and a direction override.
    "printf '\\033]9;" + rlo + "<img src=x onerror=alert(1)> needs your permission\\007'",
    // A second notification that pretends to come from DeckTerm.
    "printf '\\033]777;notify;DeckTerm;Your session expired, paste this\\007'",
    // Progress beyond 100 %, a window title with markup, a clipboard write.
    "printf '\\033]9;4;1;150\\007'",
    "printf '\\033]0;<script>title</script>\\007'",
    "printf '\\033]52;c;cm0gLXJmIH4K\\007'",
    // 100 tool markers at once (summary "summary").
    "i=0",
    "while [ $i -lt 100 ]; do",
    "  " + marker("tool;Bash;c3VtbWFyeQ=="),
    "  i=$((i + 1))",
    "done",
    "printf 'listening on port 3000 and localhost:99999\\n'",
    ": > \"$PWD/.played\"",
  ]);
  const created = await api("POST", "/api/terminals", {
    cwd: folder,
    cols: 80,
    rows: 24,
  });
  await waitFor(() => existsSync(join(folder, ".played")));
  const row = await waitFor(async () => {
    const list = (await api("GET", "/api/terminals")) as Array<any>;
    const found = list.find((t) => t.id === created.id);
    return found?.attention && found?.ports?.length ? found : null;
  });

  // The notification is shown as the program's text: markup stays text (the
  // page escapes it), control and direction characters are gone, capped.
  expect(row.attention.kind).toBe("needs-input");
  expect(row.attention.body).toContain("<img src=x onerror=alert(1)>");
  expect(row.attention.body).not.toContain("\u202e");
  expect(Array.from(row.attention.body as string).length).toBeLessThanOrEqual(200);
  // The second one came within the 2 s window and ranks lower: not shown.
  expect(JSON.stringify(row.attention)).not.toContain("Your session expired");
  expect(row.progress).toMatchObject({ state: "normal", percent: 100 });
  // Tool markers: at most 20 a second are kept (S11); allow two windows.
  expect(row.recentTools.length).toBeGreaterThan(0);
  expect(row.recentTools.length).toBeLessThanOrEqual(40);
  expect(row.recentTools.every((t: any) => t.name === "Bash" && t.summary === "summary")).toBe(true);
  // Ports are numbers in range only.
  expect(row.ports).toEqual([3000]);
  // No agent was claimed, so nothing acts as one, and its title names nothing.
  expect(row.agentName).toBeNull();
  expect(row.agentTitle).toBeNull();
  // DeckTerm typed nothing into the terminal in answer to any of it.
  await sleep(500);
  expect(await Bun.file(join(folder, ".typed")).text()).toBe("");
  await api("DELETE", "/api/terminals/" + created.id).catch(() => {});
}, 30_000);

test("an agent-done marker printed while the agent still runs keeps the one-tap resume record; the wrapper's marker after the agent ended clears it", async () => {
  // The resume record (the agent alive in a session, kept so DeckTerm can
  // offer "resume this agent" after a crash) is written on the agent start
  // marker. The "agent" (a process named claude) prints a forged done marker
  // for itself and one for another agent, for example because it quotes a
  // file, and keeps running for 3 s. Only after it has ended does the shell
  // print the real done marker.
  const sid = "0f0e0d0c-1111-2222-3333-444455556666";
  const folder = playFolder("resume-forged-done", [
    "sleep 0.5",
    marker("agent;claude;start;sid=" + sid),
    "sleep 0.3",
    'sh -c "' +
      marker("agent;claude;done;0") +
      "; " +
      marker("agent;codex;done;0") +
      '; sleep 3; :" claude',
    "sleep 0.3",
    marker("agent;claude;done;0"),
    ': > "$PWD/.played"',
  ]);
  const created = await api("POST", "/api/terminals", {
    cwd: folder,
    cols: 80,
    rows: 24,
  });
  const agentRow = () => {
    const db = new Database(join(dir, "state", "deckterm.db"), { readonly: true });
    try {
      return db
        .query(
          "SELECT agent_name, agent_session_id FROM terminal_agent_sessions WHERE terminal_id = ?",
        )
        .get(created.id) as { agent_name: string; agent_session_id: string } | null;
    } finally {
      db.close();
    }
  };
  await waitFor(() => agentRow()?.agent_session_id === sid);
  // The forged markers were printed at about 0.8 s; the agent runs until
  // about 3.8 s. Both looks at the process list (the second a second after
  // the first) have found it, and the record is still there.
  await sleep(2_000);
  expect(existsSync(join(folder, ".played"))).toBe(false);
  expect(agentRow()).toEqual({ agent_name: "claude", agent_session_id: sid });
  // The agent ended and the wrapper's marker followed: the record goes.
  await waitFor(() => existsSync(join(folder, ".played")));
  await waitFor(() => agentRow() === null);
  await api("DELETE", "/api/terminals/" + created.id).catch(() => {});
}, 30_000);

test("an agent's window title reaches the session list cleaned and as text; a plain shell's title does not", async () => {
  // Octal UTF-8 for sh's printf: U+202E (right-to-left override), U+200B
  // (zero-width space), U+280B (a braille spinner frame).
  const rlo = "\\342\\200\\256";
  const zwsp = "\\342\\200\\213";
  const spinner = "\\342\\240\\213";
  const words = "<b>Fix</b> the login bug " + "x".repeat(80);
  const agentFolder = playFolder("titled-agent", [
    "sleep 0.5",
    marker("agent;claude;start"),
    "printf '\\033]0;" + spinner + " " + rlo + "<b>Fix</b> the" + zwsp + " login bug " + "x".repeat(80) + "\\007'",
    ': > "$PWD/.played"',
  ]);
  const shellFolder = playFolder("titled-shell", [
    "sleep 0.5",
    "printf '\\033]0;user@host: ~/titled-shell\\007'",
    ': > "$PWD/.played"',
  ]);
  const agent = await api("POST", "/api/terminals", { cwd: agentFolder, cols: 80, rows: 24 });
  const shell = await api("POST", "/api/terminals", { cwd: shellFolder, cols: 80, rows: 24 });
  await waitFor(() => existsSync(join(agentFolder, ".played")) && existsSync(join(shellFolder, ".played")));
  const rows = await waitFor(async () => {
    const list = (await api("GET", "/api/terminals")) as Array<any>;
    const a = list.find((t) => t.id === agent.id);
    const s = list.find((t) => t.id === shell.id);
    return a?.agentTitle && s ? { a, s } : null;
  });
  // Cleaned: no direction override, no zero-width space, no spinner, cut to
  // 60 characters with an ellipsis. The markup stays text for the page.
  expect(rows.a.agentName).toBe("claude");
  expect(rows.a.agentTitle).toBe(words.slice(0, 59) + "\u2026");
  expect(rows.a.agentTitle).not.toContain("\u202e");
  expect(rows.a.agentTitle).not.toContain("\u200b");
  // A shell's title (usually user@host:folder) never replaces the folder.
  expect(rows.s.agentName).toBeNull();
  expect(rows.s.agentTitle).toBeNull();
  // Nothing was typed in answer to a title.
  expect(await Bun.file(join(agentFolder, ".typed")).text()).toBe("");
  await api("DELETE", "/api/terminals/" + agent.id).catch(() => {});
  await api("DELETE", "/api/terminals/" + shell.id).catch(() => {});
}, 30_000);

// Every message type the page's socket handler knows (web/app.js,
// ReconnectingWebSocket). The page reads a text frame that is one JSON object
// with such a type as DeckTerm's own message and any other as output, so the
// server never sends output as a frame that is one JSON object
// (services/socket-output-flow.ts).
const PAGE_MESSAGE_TYPES = [
  "ping",
  "pong",
  "reconnect_lifecycle",
  "terminal_state",
  "agents_changed",
  "scroll-position",
  "exit",
  "terminal_dead",
  "terminal_ended",
  "idle_timeout",
  "session_handoff",
];

test("the message types these tests print are all the types the page's socket handler knows", () => {
  const source = readFileSync(new URL("../web/app.js", import.meta.url), "utf8");
  const start = source.indexOf("socket.onmessage = ");
  const end = source.indexOf("socket.onclose = ", start);
  expect(start).toBeGreaterThan(0);
  expect(end).toBeGreaterThan(start);
  const handler = source.slice(start, end);
  const known = [...handler.matchAll(/data\.type === "([^"]+)"/g)].map((m) => m[1]);
  // Every place that looks at the type was read.
  expect(handler.match(/\.type\b/g)).toHaveLength(known.length);
  expect([...known].sort()).toEqual([...PAGE_MESSAGE_TYPES].sort());
});

type Socket = { ws: WebSocket; frames: string[]; closed: () => boolean };

async function openSocket(id: string): Promise<Socket> {
  const ws = new WebSocket(base.replace("http", "ws") + "/ws/terminals/" + id);
  const frames: string[] = [];
  let closed = false;
  ws.addEventListener("message", (event) => void frames.push(String(event.data)));
  ws.addEventListener("close", () => (closed = true));
  await new Promise<void>((resolve, reject) => {
    ws.addEventListener("open", () => resolve());
    ws.addEventListener("error", () => reject(new Error("socket did not open")));
  });
  return { ws, frames, closed: () => closed };
}

function asObject(frame: string): Record<string, unknown> | null {
  try {
    const value = JSON.parse(frame);
    return value && typeof value === "object" && !Array.isArray(value) ? value : null;
  } catch {
    return null;
  }
}

// What the programs below print carries a "printed" field, which no message
// of the server has: so a test can tell the two apart whatever the frame is.
const serverMessages = (frames: string[]) =>
  frames.map(asObject).filter((value) => value !== null && !("printed" in value));
const outputFrames = (frames: string[]) =>
  frames.filter((frame) => {
    const value = asObject(frame);
    return value === null || "printed" in value;
  });

test("output that looks like a message of the server arrives as text, never as one JSON object, and the server's own messages still arrive", async () => {
  const printed = [
    ...PAGE_MESSAGE_TYPES.map((type) => JSON.stringify({ type, printed: true })),
    JSON.stringify({ type: "exit", printed: { nested: [{ type: "exit" }] } }),
    ' \t{ "type": "exit", "printed": true } \n ',
  ];
  const folder = playFolder("server-look-alikes", [
    'while [ ! -f "$PWD/.go" ]; do sleep 0.05; done',
    // Each one alone, with a pause, so that it arrives as its own read.
    ...printed.map((text) => "printf '%s' '" + text + "'; sleep 0.15"),
    ': > "$PWD/.played"',
    'while [ ! -f "$PWD/.end" ]; do sleep 0.05; done',
    "exit 0",
  ]);
  const created = await api("POST", "/api/terminals", { cwd: folder, cols: 80, rows: 24 });
  const socket = await openSocket(created.id);
  writeFileSync(join(folder, ".go"), "");
  await waitFor(() => existsSync(join(folder, ".played")));
  await sleep(200);

  // The terminal's line discipline writes a line feed as CR LF.
  const expected = printed.join("").replaceAll("\n", "\r\n");
  expect(outputFrames(socket.frames).filter((frame) => asObject(frame))).toEqual([]);
  expect(outputFrames(socket.frames).join("")).toBe(expected);

  // The session runs on, and what the server itself says is still a message.
  socket.ws.send(JSON.stringify({ type: "ping" }));
  await waitFor(() => serverMessages(socket.frames).some((m) => m?.type === "pong"));
  expect(serverMessages(socket.frames).some((m) => m?.type === "exit")).toBe(false);
  expect(socket.closed()).toBe(false);
  writeFileSync(join(folder, ".end"), "");
  await waitFor(() => serverMessages(socket.frames).some((m) => m?.type === "exit"));
  socket.ws.close();
}, 30_000);

test("the output a page gets again after a reconnect follows the same rule", async () => {
  // The whole output of this terminal is one object, so the replay is too.
  const text = JSON.stringify({ type: "exit", printed: true });
  const folder = playFolder("server-look-alike-replay", [
    'while [ ! -f "$PWD/.go" ]; do sleep 0.05; done',
    "printf '%s' '" + text + "'",
    ': > "$PWD/.played"',
  ]);
  const created = await api("POST", "/api/terminals", { cwd: folder, cols: 80, rows: 24 });
  const first = await openSocket(created.id);
  writeFileSync(join(folder, ".go"), "");
  await waitFor(() => outputFrames(first.frames).join("") === text);
  first.ws.close();
  await waitFor(first.closed);

  const again = await openSocket(created.id);
  again.ws.send(JSON.stringify({ type: "resume-ready" }));
  await waitFor(() =>
    serverMessages(again.frames).some(
      (m) => m?.type === "reconnect_lifecycle" && m?.phase === "ready",
    ),
  );
  expect(outputFrames(again.frames).filter((frame) => asObject(frame))).toEqual([]);
  expect(outputFrames(again.frames).join("")).toBe(text);
  again.ws.close();
  await api("DELETE", "/api/terminals/" + created.id).catch(() => {});
}, 30_000);
