import { Database } from "bun:sqlite";
import { afterEach, expect, test } from "bun:test";
import net from "node:net";
import { chmod, mkdir, mkdtemp, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

// Limits S11 end to end: one runaway command or one stuck part must not stop
// the service for everyone. Each test starts a real DeckTerm server as a child
// process with a fully explicit environment (no ...process.env, --no-env-file),
// its state, tmux socket and HOME under a short temp root, on a port the OS
// picks. `tmux` on its PATH is a small wrapper around the real tmux that,
// while the file <root>/hang exists, does not answer (it waits) — a stand-in
// for a stopped or wedged tmux server that never stops, ends or restarts a
// real one. `tmux -V` always answers, as it does with a wedged server.
// Cleanup kills only processes whose command line names this file's temp
// roots (the wrapper, the tmux server the child started, its pipe writers).

const REPO_ROOT = join(import.meta.dir, "..");
const REAL_TMUX = Bun.which("tmux");
const childProcesses = new Set<Bun.Subprocess>();
const runRoots: string[] = [];

afterEach(async () => {
  for (const child of childProcesses) {
    child.kill("SIGTERM");
    await child.exited.catch(() => {});
  }
  childProcesses.clear();
  for (const root of runRoots) await rm(join(root, "hang"), { force: true });
  await killProcessesUnder(runRoots);
  await Promise.all(runRoots.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
});

async function processesReferencing(roots: string[]): Promise<number[]> {
  const ps = Bun.spawn(["ps", "-eo", "pid=,args="], { stdout: "pipe", stderr: "ignore" });
  const out = await new Response(ps.stdout).text();
  await ps.exited;
  const pids: number[] = [];
  for (const line of out.split("\n")) {
    const match = line.match(/^\s*(\d+)\s+(.*)$/);
    if (!match) continue;
    const pid = Number(match[1]);
    if (pid === process.pid) continue;
    if (roots.some((root) => match[2]!.includes(`${root}/`))) pids.push(pid);
  }
  return pids;
}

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
      if (!address || typeof address === "string") return reject(new Error("no port"));
      const port = address.port;
      srv.close((err) => (err ? reject(err) : resolve(port)));
    });
  });
}

type Harness = {
  port: number;
  root: string;
  stateDir: string;
  workRoot: string;
  home: string;
  namespace: string;
  bin: string;
  extraEnv: Record<string, string>;
  output: string[];
  child?: Bun.Subprocess;
};

function drain(stream: ReadableStream<Uint8Array> | number | undefined | null, sink: string[]) {
  if (!stream || typeof stream === "number") return;
  void (async () => {
    const decoder = new TextDecoder();
    for await (const chunk of stream) sink.push(decoder.decode(chunk, { stream: true }));
  })().catch(() => {});
}

async function makeHarness(extraEnv: Record<string, string> = {}): Promise<Harness> {
  const root = await mkdtemp(join(tmpdir(), "dtrl-"));
  runRoots.push(root);
  const port = await getFreePort();
  const h: Harness = {
    port,
    root,
    stateDir: join(root, "s"),
    workRoot: join(root, "w"),
    home: join(root, "h"),
    namespace: `rl${port}`,
    bin: join(root, "bin"),
    extraEnv,
    output: [],
  };
  await mkdir(h.workRoot, { recursive: true });
  await mkdir(h.home, { recursive: true });
  await mkdir(h.bin, { recursive: true });
  await writeFile(
    join(h.bin, "tmux"),
    [
      "#!/bin/sh",
      `case "$1" in -V) exec "${REAL_TMUX}" "$@";; esac`,
      `while [ -e "${root}/hang" ]; do sleep 0.1; done`,
      `exec "${REAL_TMUX}" "$@"`,
      "",
    ].join("\n"),
  );
  await chmod(join(h.bin, "tmux"), 0o755);
  return h;
}

function startServer(h: Harness): void {
  const env: Record<string, string> = {
    HOME: h.home,
    USER: process.env.USER || "deckterm-test",
    PATH: `${h.bin}:${process.env.PATH || "/usr/local/bin:/usr/bin:/bin"}`,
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
    DECKTERM_STARTUP_TMUX_TIMEOUT_MS: "3000",
    CF_ACCESS_REQUIRED: "0",
    CF_ACCESS_TEAM_NAME: "",
    CF_ACCESS_AUD: "",
    ...h.extraEnv,
  };
  const child = Bun.spawn([process.execPath, "--no-env-file", "run", "backend/index.ts"], {
    cwd: REPO_ROOT,
    env,
    stdout: "pipe",
    stderr: "pipe",
  });
  childProcesses.add(child);
  drain(child.stdout, h.output);
  drain(child.stderr, h.output);
  h.child = child;
}

async function waitForHealth(h: Harness, budgetMs: number): Promise<number> {
  const started = Date.now();
  while (Date.now() - started < budgetMs) {
    try {
      const res = await fetch(`http://127.0.0.1:${h.port}/api/health`, { signal: AbortSignal.timeout(1000) });
      if (res.ok) return Date.now() - started;
    } catch {
      // Not listening yet.
    }
    await Bun.sleep(100);
  }
  throw new Error(`no health answer within ${budgetMs} ms:\n${h.output.join("")}`);
}

async function stopServer(h: Harness): Promise<void> {
  h.child!.kill("SIGTERM");
  await h.child!.exited;
  childProcesses.delete(h.child!);
}

async function createTerminal(h: Harness): Promise<string> {
  const res = await fetch(`http://127.0.0.1:${h.port}/api/terminals`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ cols: 80, rows: 24, cwd: h.workRoot }),
  });
  expect(res.status).toBe(200);
  return ((await res.json()) as { id: string }).id;
}

type Listed = { id: string; status?: string; stale?: boolean };

async function listTerminals(h: Harness, timeoutMs = 10_000): Promise<{ rows: Listed[]; tookMs: number }> {
  const started = Date.now();
  const res = await fetch(`http://127.0.0.1:${h.port}/api/terminals`, { signal: AbortSignal.timeout(timeoutMs) });
  expect(res.status).toBe(200);
  return { rows: (await res.json()) as Listed[], tookMs: Date.now() - started };
}

function dbStatuses(h: Harness): Record<string, string> {
  const db = new Database(join(h.stateDir, "deckterm.db"), { readonly: true });
  try {
    const rows = db.query("SELECT id, status FROM terminal_sessions").all() as { id: string; status: string }[];
    return Object.fromEntries(rows.map((row) => [row.id, row.status]));
  } finally {
    db.close();
  }
}

async function waitFor(check: () => boolean | Promise<boolean>, what: string, timeoutMs = 15_000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await check()) return;
    await Bun.sleep(100);
  }
  throw new Error(`timed out waiting for ${what}`);
}

function openSocket(h: Harness, id: string) {
  const ws = new WebSocket(`ws://127.0.0.1:${h.port}/ws/terminals/${id}`);
  const received: string[] = [];
  ws.addEventListener("message", (event) => received.push(String(event.data)));
  const opened = new Promise<void>((resolve, reject) => {
    ws.addEventListener("open", () => resolve());
    ws.addEventListener("error", () => reject(new Error("socket did not open")));
  });
  return { ws, received, opened };
}

test.skipIf(!REAL_TMUX)(
  "a tmux server that does not answer: the session list answers in time, marked stale, and no session is ended",
  async () => {
    const h = await makeHarness();
    startServer(h);
    await waitForHealth(h, 20_000);
    const id = await createTerminal(h);
    const before = await listTerminals(h);
    expect(before.rows.find((row) => row.id === id)?.stale).toBeUndefined();

    await writeFile(join(h.root, "hang"), "");
    // Past the 2 s in which polls share one earlier runtime sync result.
    await Bun.sleep(2_500);
    // Twice: the second poll must not hang on the first one's stuck work.
    for (let i = 0; i < 2; i++) {
      const during = await listTerminals(h, 9_000);
      expect(during.tookMs).toBeLessThan(6_000);
      const row = during.rows.find((r) => r.id === id);
      expect(row?.stale).toBe(true);
      expect(row?.status).toBe("active");
    }
    expect(dbStatuses(h)[id]).toBe("active");

    // tmux answers again: the list is fresh again, the session the same.
    await rm(join(h.root, "hang"), { force: true });
    await waitFor(async () => {
      const after = await listTerminals(h);
      const row = after.rows.find((r) => r.id === id);
      return row?.status === "active" && row.stale === undefined;
    }, "a fresh list after tmux answers again");
    expect(dbStatuses(h)[id]).toBe("active");
  },
  60_000,
);

test.skipIf(!REAL_TMUX)(
  "a restart while tmux does not answer: the port opens in time, the fault is reported with the health line, and every row stays active",
  async () => {
    const h = await makeHarness();
    startServer(h);
    await waitForHealth(h, 20_000);
    const ids: string[] = [];
    for (let i = 0; i < 4; i++) ids.push(await createTerminal(h));
    await stopServer(h);

    await writeFile(join(h.root, "hang"), "");
    h.output.length = 0;
    startServer(h);
    // Before limits S11 start-up probed each of the 4 rows for up to 5 s in
    // turn, before the other tmux steps: well past this budget.
    const tookMs = await waitForHealth(h, 20_000);
    expect(tookMs).toBeLessThan(20_000);
    await waitFor(
      () => h.output.join("").includes("Health check tmux: degraded"),
      "the start-up report of the tmux fault",
      10_000,
    );
    expect(h.output.join("")).toContain("[startup] tmux did not answer during session reconciliation");
    const statuses = dbStatuses(h);
    for (const id of ids) expect(statuses[id]).toBe("active");

    // tmux answers again: the sessions are given back, none was ended.
    await rm(join(h.root, "hang"), { force: true });
    await waitFor(async () => {
      const { rows } = await listTerminals(h);
      return ids.every((id) => rows.find((r) => r.id === id)?.status === "active" && !rows.find((r) => r.id === id)?.stale);
    }, "the sessions after tmux answers again", 30_000);
    const after = dbStatuses(h);
    for (const id of ids) expect(after[id]).toBe("active");
  },
  90_000,
);

test.skipIf(!REAL_TMUX)(
  "a flood of output: the pipe log stays near its ceiling on disk",
  async () => {
    const h = await makeHarness({ DECKTERM_PIPE_LOG_MAX_MB: "1" });
    startServer(h);
    await waitForHealth(h, 20_000);
    const id = await createTerminal(h);
    const log = join(h.stateDir, "tmux", "pipes", `deckterm_${h.namespace}_${id}.log`);
    const socket = openSocket(h, id);
    await socket.opened;
    // About 24 MB of output through the real tmux pipe-pane writer.
    socket.ws.send(
      JSON.stringify({ type: "input", data: "head -c 24000000 /dev/zero | tr '\\0' a; echo; echo flood_$((6*7))_done\r" }),
    );
    await waitFor(async () => {
      try {
        return (await stat(log)).size > 24_000_000;
      } catch {
        return false;
      }
    }, "the flood in the pipe log", 60_000);
    // A few pump ticks (every 2 s) read and trim.
    await Bun.sleep(5_000);
    const info = await stat(log);
    expect(info.size).toBeGreaterThan(24_000_000);
    expect(info.blocks * 512).toBeLessThan(4 * 1024 * 1024);
    socket.ws.close();
  },
  120_000,
);

test(
  "a client that stops reading is closed with 1013 instead of queueing without bound, and its reconnect gets a fresh screen",
  async () => {
    // Raw mode: every byte the shell prints goes to the socket, so a paused
    // client really falls behind.
    const h = await makeHarness({ TMUX_BACKEND: "0" });
    startServer(h);
    await waitForHealth(h, 20_000);
    const id = await createTerminal(h);
    // A raw WebSocket client that stops reading after the handshake.
    const client = net.connect(h.port, "127.0.0.1");
    await new Promise<void>((resolve) => client.once("connect", () => resolve()));
    client.write(
      [
        `GET /ws/terminals/${id} HTTP/1.1`,
        `Host: 127.0.0.1:${h.port}`,
        "Upgrade: websocket",
        "Connection: Upgrade",
        "Sec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==",
        "Sec-WebSocket-Version: 13",
        "",
        "",
      ].join("\r\n"),
    );
    await new Promise<void>((resolve) => client.once("data", () => resolve()));
    // Typed through a second, reading socket; output goes to both.
    const reader = openSocket(h, id);
    await reader.opened;
    client.pause();
    reader.ws.send(JSON.stringify({ type: "input", data: "head -c 60000000 /dev/zero | tr '\\0' b; echo\r" }));
    await waitFor(
      () => h.output.join("").includes("fell more than its output limit behind"),
      "the slow client to be closed",
      60_000,
    );
    // Read what the paused client got: it ends with a close frame, code 1013.
    const tail: Buffer[] = [];
    client.on("data", (chunk) => tail.push(Buffer.from(chunk)));
    const ended = new Promise<void>((resolve) => client.once("end", () => resolve()));
    client.resume();
    await Promise.race([ended, Bun.sleep(20_000)]);
    const all = Buffer.concat(tail);
    const closeAt = all.lastIndexOf(Buffer.from([0x88]));
    expect(closeAt).toBeGreaterThanOrEqual(0);
    expect(all.readUInt16BE(closeAt + 2)).toBe(1013);
    client.destroy();
    reader.ws.close();
    // A reconnect (what the page does) gets the screen replayed.
    const again = openSocket(h, id);
    await again.opened;
    await waitFor(() => again.received.join("").includes("b"), "a replay on the new socket", 10_000);
    again.ws.close();
  },
  120_000,
);

test("a per-person cap above the server-wide one still starts, says so once, and the smaller cap applies with a plain refusal", async () => {
  const h = await makeHarness({ TMUX_BACKEND: "0", MAX_TERMINALS_PER_USER: "5", OPENCODE_WEB_MAX_TERMINALS: "2" });
  startServer(h);
  await waitForHealth(h, 20_000);
  const log = h.output.join("");
  expect(log).toContain("MAX_TERMINALS_PER_USER (5) is above the server-wide cap OPENCODE_WEB_MAX_TERMINALS (2)");
  expect(log.split("MAX_TERMINALS_PER_USER (5) is above").length - 1).toBe(1);
  await createTerminal(h);
  await createTerminal(h);
  const third = await fetch(`http://127.0.0.1:${h.port}/api/terminals`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ cols: 80, rows: 24, cwd: h.workRoot }),
  });
  expect(third.status).toBe(429);
  const body = (await third.json()) as { error: string; reason: string; limit: number; hint: string };
  expect(body.error).toBe("Maximum terminals per user (2) reached.");
  expect(body.reason).toBe("terminal_cap_per_person");
  expect(body.limit).toBe(2);
  expect(body.hint).toContain("ask an administrator");
}, 60_000);
