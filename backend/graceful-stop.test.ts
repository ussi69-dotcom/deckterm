import { Database } from "bun:sqlite";
import { afterEach, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import net from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";

// Graceful stop (audit of 11 December, item R2; plan note
// docs/plans/2026-12-12-operator-visibility.md). A real child server:
//   - on SIGTERM it closes every terminal socket with 1012 "server
//     restarting", lets a request in flight finish, and exits 0 within
//     DECKTERM_SHUTDOWN_GRACE_MS; tmux sessions and their rows survive;
//   - a request that never finishes holds the exit only up to the bound;
//   - a second signal exits at once;
//   - the host monitor's card reader is told to end and its end is awaited, at
//     most 3 s;
//   - the host monitor's switches for the engines and for who uses the server
//     reach it as they are set.
// The child's state folder is pinned to a folder of this test that does not
// exist yet (Bun's .env auto-load would otherwise fill it in from the
// checkout's settings file).

const repo = join(import.meta.dir, "..");
const TMUX_AVAILABLE = Boolean(Bun.which("tmux"));
const children = new Set<Bun.Subprocess>();
const dirs: string[] = [];
const sockets: string[] = [];

afterEach(async () => {
  for (const child of children) {
    child.kill("SIGKILL");
    await child.exited.catch(() => {});
  }
  children.clear();
  for (const socket of sockets.splice(0)) {
    await Bun.spawn(["tmux", "-S", socket, "kill-server"], {
      stdout: "ignore",
      stderr: "ignore",
    }).exited.catch(() => {});
  }
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

async function freePort(): Promise<number> {
  return await new Promise((resolve, reject) => {
    const srv = net.createServer();
    srv.on("error", reject);
    srv.listen(0, "127.0.0.1", () => {
      const address = srv.address();
      const port = typeof address === "object" && address ? address.port : 0;
      srv.close(() => resolve(port));
    });
  });
}

type Child = {
  child: Bun.Subprocess<"ignore", "pipe", "pipe">;
  port: number;
  stateDir: string;
  workRoot: string;
  tmuxSocket: string;
  output: () => string;
};

async function startChild(opts: {
  tmux: boolean;
  graceMs: number;
  /** Runs the host monitor with a stand-in reader that needs this long to end
   *  (null: it never does; "fails": every stop is refused). No real card reader
   *  is involved. */
  readerEndsAfterMs?: number | null | "fails";
  /** Tells what the host monitor, which stays off, is made with. */
  tellMonitor?: boolean;
  /** Settings beside those of every child here. */
  settings?: Record<string, string>;
}): Promise<Child> {
  const dir = mkdtempSync(join(tmpdir(), "dk-stop-"));
  dirs.push(dir);
  const stateDir = join(dir, "state");
  const workRoot = join(dir, "work");
  mkdirSync(workRoot);
  const port = await freePort();
  const tmuxSocket = join(stateDir, "tmux", `deckterm_gs${port}.sock`);
  if (opts.tmux) sockets.push(tmuxSocket);
  const withReader = opts.readerEndsAfterMs !== undefined;
  const preload = join(dir, "stand-in.ts");
  if (withReader) writeFileSync(preload, standInReader(opts.readerEndsAfterMs ?? null));
  if (opts.tellMonitor) writeFileSync(preload, tellingMonitor());
  // --no-env-file: a checkout's .env must not add settings to this child.
  const start = withReader || opts.tellMonitor ? ["--preload", preload] : ["run"];
  const child = Bun.spawn(["bun", "--no-env-file", ...start, "backend/index.ts"], {
    cwd: repo,
    env: {
      HOME: process.env.HOME,
      PATH: process.env.PATH,
      LANG: "C.UTF-8",
      TMPDIR: process.env.TMPDIR,
      HOST: "127.0.0.1",
      PORT: String(port),
      DECKTERM_STATE_DIR: stateDir,
      ALLOWED_FILE_ROOTS: workRoot,
      TMUX_BACKEND: opts.tmux ? "1" : "0",
      TMUX_SESSION_NAMESPACE: `gs${port}`,
      CF_ACCESS_REQUIRED: "0",
      CF_ACCESS_TEAM_NAME: "",
      CF_ACCESS_AUD: "",
      DECKTERM_PUBLISH_MODE: "local",
      DECKTERM_RUNTIME_ENV: "development",
      DECKTERM_LEGACY_NO_BOOTSTRAP: "1",
      DECKTERM_OS_ISOLATION: "0",
      DECKTERM_RETENTION_DISABLED: "1",
      DECKTERM_SHUTDOWN_GRACE_MS: String(opts.graceMs),
      DECKTERM_HOST_MONITOR: withReader ? "synthetic" : "off",
      ...opts.settings,
    },
    stdin: "ignore",
    stdout: "pipe",
    stderr: "pipe",
  });
  children.add(child);
  let text = "";
  const decoder = new TextDecoder();
  for (const stream of [child.stdout, child.stderr]) {
    void (async () => {
      for await (const chunk of stream) text += decoder.decode(chunk);
    })().catch(() => {});
  }
  for (let i = 0; i < 150; i++) {
    try {
      const res = await fetch(`http://127.0.0.1:${port}/api/health`, {
        signal: AbortSignal.timeout(1000),
      });
      if (res.ok) break;
    } catch {
      // not listening yet
    }
    if (i === 149) throw new Error(`server never became healthy:\n${text}`);
    await Bun.sleep(100);
  }
  // The server answers before the last part of its start: a signal sent then
  // would end it at once, by the system's default.
  for (let i = 0; !handlesSigterm(child.pid); i++) {
    if (i === 100) throw new Error(`server never took over SIGTERM:\n${text}`);
    await Bun.sleep(50);
  }
  return { child, port, stateDir, workRoot, tmuxSocket, output: () => text };
}

/** Whether a process has a handler of its own for SIGTERM (bit 14 of SigCgt in /proc). */
function handlesSigterm(pid: number): boolean {
  const caught = /^SigCgt:\s*([0-9a-f]+)$/m.exec(readFileSync(`/proc/${pid}/status`, "utf8"));
  return caught !== null && (BigInt(`0x${caught[1]}`) & (1n << 14n)) !== 0n;
}

/** Expects a text in the child's output, which may arrive a moment after what caused it. */
async function said(h: Child, text: string) {
  for (let i = 0; i < 100 && !h.output().includes(text); i++) await Bun.sleep(50);
  expect(h.output()).toContain(text);
}

/**
 * Replaces the example cards in the child by a reader that ends slowly and says
 * so. Only the provider is replaced: the rest of the example module stays as it
 * is, whatever else the monitor takes from it.
 */
function standInReader(endsAfterMs: number | null | "fails"): string {
  const standIn = `
    export const createSyntheticGpuProvider = () => ({
      id: "synthetic",
      start() { console.log("[reader] started"); },
      stop() {
        console.log("[reader] asked to end");
        if (${JSON.stringify(endsAfterMs)} === "fails") return Promise.reject(new Error("refused"));
        return new Promise((resolve) => {
          if (${JSON.stringify(endsAfterMs)} === null) return;
          setTimeout(() => { console.log("[reader] ended"); resolve(); }, ${JSON.stringify(endsAfterMs)});
        });
      },
    });`;
  return replacing("host-monitor-synthetic", "createSyntheticGpuProvider", standIn);
}

/** The host monitor as it is; it only says which mode and switches it was made with. */
function tellingMonitor(): string {
  return replacing("host-monitor", "createHostMonitor", `
    export const createHostMonitor = (options) => {
      const { mode, engines, groups, health, runRecords } = options;
      console.log("[monitor] " + JSON.stringify({ mode, engines, groups, health, runRecords }));
      return replacedByTest(options);
    };`);
}

/** A preload that puts code in the place of one function of a module under services/; the code may call it as replacedByTest. */
function replacing(module: string, name: string, code: string): string {
  const real = readFileSync(join(import.meta.dir, "services", `${module}.ts`), "utf8");
  const declared = `export function ${name}(`;
  if (!real.includes(declared)) {
    throw new Error(`${module}.ts no longer declares ${name} as this test expects`);
  }
  const contents = real.replace(declared, () => "function replacedByTest(") + code;
  return `Bun.plugin({
    name: "stand-in",
    setup(build) {
      build.onLoad({ filter: /services\\/${module}\\.ts$/ }, () => ({
        loader: "ts",
        contents: ${JSON.stringify(contents)},
      }));
    },
  });\n`;
}

/** Writes the head of a PUT /api/settings and part of its body; the rest is
 *  sent by finish(). The server is inside the request until then. */
async function requestInFlight(port: number) {
  const body = JSON.stringify({ settings: { "graceful.stop": "kept" } });
  const socket = net.connect(port, "127.0.0.1");
  await new Promise<void>((resolve, reject) => {
    socket.once("connect", () => resolve());
    socket.once("error", reject);
  });
  let response = "";
  socket.on("data", (chunk) => {
    response += chunk.toString("utf8");
  });
  const ended = new Promise<void>((resolve) => socket.on("close", () => resolve()));
  socket.write(
    `PUT /api/settings HTTP/1.1\r\nHost: 127.0.0.1:${port}\r\nContent-Type: application/json\r\nContent-Length: ${body.length}\r\nConnection: close\r\n\r\n` +
      body.slice(0, 5),
  );
  await Bun.sleep(150);
  return {
    finish: () => socket.write(body.slice(5)),
    response: async () => {
      await ended;
      return response;
    },
    destroy: () => socket.destroy(),
  };
}

async function exitWithin(child: Bun.Subprocess, ms: number): Promise<number | null> {
  return await Promise.race([
    child.exited,
    Bun.sleep(ms).then(() => null),
  ]);
}

test.skipIf(!TMUX_AVAILABLE)(
  "SIGTERM tells the open page the server is restarting (1012), exits 0 at once when nothing is in flight, and the tmux session and its row survive",
  async () => {
    const h = await startChild({ tmux: true, graceMs: 3000 });
    const created = await fetch(`http://127.0.0.1:${h.port}/api/terminals`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ cols: 80, rows: 24, cwd: h.workRoot }),
    });
    expect(created.status).toBe(200);
    const { id } = (await created.json()) as { id: string };
    const ws = new WebSocket(`ws://127.0.0.1:${h.port}/ws/terminals/${id}`);
    const closed = new Promise<{ code: number; reason: string }>((resolve) =>
      ws.addEventListener("close", (e) => resolve({ code: e.code, reason: e.reason })),
    );
    const messages: string[] = [];
    ws.addEventListener("message", (e) => {
      if (typeof e.data === "string") messages.push(e.data);
    });
    await new Promise<void>((resolve, reject) => {
      ws.addEventListener("open", () => resolve());
      ws.addEventListener("error", () => reject(new Error("socket refused")));
    });
    await Bun.sleep(300);

    const sentAt = Date.now();
    h.child.kill("SIGTERM");
    expect(await closed).toEqual({ code: 1012, reason: "server restarting" });
    // Never an exit message: the page reconnects into the same session.
    expect(messages.some((m) => m.includes('"type":"exit"'))).toBe(false);
    expect(await exitWithin(h.child, 3000)).toBe(0);
    expect(Date.now() - sentAt).toBeLessThan(3000);
    await said(h, "[shutdown] SIGTERM: detaching 1 terminal(s) (tmux sessions preserved)");
    await said(h, "told 1 open page(s) to reconnect; requests and writes in flight finished");
    expect(existsSync(join(h.stateDir, "runtime.json"))).toBe(false);

    const has = Bun.spawnSync(["tmux", "-S", h.tmuxSocket, "list-sessions", "-F", "#{session_name}"]);
    expect(has.exitCode).toBe(0);
    expect(has.stdout.toString()).toContain(id);
    const db = new Database(join(h.stateDir, "deckterm.db"), { readonly: true });
    try {
      const row = db.query("SELECT status FROM terminal_sessions WHERE id = ?").get(id) as {
        status: string;
      } | null;
      expect(row?.status).toBe("active");
    } finally {
      db.close();
    }
  },
  60_000,
);

test("a request in flight when the signal arrives is finished and answered before the exit", async () => {
  const h = await startChild({ tmux: false, graceMs: 5000 });
  const request = await requestInFlight(h.port);
  h.child.kill("SIGTERM");
  await Bun.sleep(400);
  // Still waiting for the request: not exited yet.
  expect(await exitWithin(h.child, 10)).toBe(null);
  request.finish();
  const response = await request.response();
  expect(response.split("\r\n")[0]).toBe("HTTP/1.1 200 OK");
  expect(await exitWithin(h.child, 4000)).toBe(0);
  await said(h, "requests and writes in flight finished");
  // The write the request made is in the database.
  const db = new Database(join(h.stateDir, "deckterm.db"), { readonly: true });
  try {
    const row = db
      .query("SELECT value_json FROM user_settings WHERE key = 'graceful.stop'")
      .get() as { value_json: string } | null;
    expect(row?.value_json).toBe('"kept"');
  } finally {
    db.close();
  }
}, 60_000);

test("a request that never finishes holds the exit only up to DECKTERM_SHUTDOWN_GRACE_MS", async () => {
  const h = await startChild({ tmux: false, graceMs: 1500 });
  const request = await requestInFlight(h.port);
  const sentAt = Date.now();
  h.child.kill("SIGTERM");
  expect(await exitWithin(h.child, 6000)).toBe(0);
  const took = Date.now() - sentAt;
  expect(took).toBeGreaterThanOrEqual(1400);
  expect(took).toBeLessThan(4500);
  await said(h, "stopped waiting after 1500 ms");
  request.destroy();
}, 60_000);

test("a second signal while waiting exits at once", async () => {
  const h = await startChild({ tmux: false, graceMs: 20_000 });
  const request = await requestInFlight(h.port);
  h.child.kill("SIGTERM");
  await Bun.sleep(300);
  expect(await exitWithin(h.child, 10)).toBe(null);
  const secondAt = Date.now();
  h.child.kill("SIGINT");
  expect(await exitWithin(h.child, 3000)).toBe(1);
  expect(Date.now() - secondAt).toBeLessThan(2000);
  await said(h, "[shutdown] second SIGINT: stopping at once");
  expect(existsSync(join(h.stateDir, "runtime.json"))).toBe(false);
  request.destroy();
}, 60_000);

test("the exit waits until the card reader has ended", async () => {
  const h = await startChild({ tmux: false, graceMs: 5000, readerEndsAfterMs: 1200 });
  await said(h, "[reader] started");
  const sentAt = Date.now();
  h.child.kill("SIGTERM");
  expect(await exitWithin(h.child, 6000)).toBe(0);
  expect(Date.now() - sentAt).toBeGreaterThanOrEqual(1100);
  await said(h, "[reader] ended");
}, 60_000);

test("a card reader that never ends holds the exit for 3 s, not longer", async () => {
  const h = await startChild({ tmux: false, graceMs: 1000, readerEndsAfterMs: null });
  const sentAt = Date.now();
  h.child.kill("SIGTERM");
  expect(await exitWithin(h.child, 8000)).toBe(0);
  const took = Date.now() - sentAt;
  expect(took).toBeGreaterThanOrEqual(2900);
  expect(took).toBeLessThan(5000);
  await said(h, "the card reader had not ended after 3000 ms");
}, 60_000);

test("a card reader that refuses to stop is asked again and holds the exit for 3 s", async () => {
  const h = await startChild({ tmux: false, graceMs: 1000, readerEndsAfterMs: "fails" });
  const sentAt = Date.now();
  h.child.kill("SIGTERM");
  expect(await exitWithin(h.child, 8000)).toBe(0);
  const took = Date.now() - sentAt;
  expect(took).toBeGreaterThanOrEqual(2900);
  expect(took).toBeLessThan(5000);
  expect(h.output().split("[reader] asked to end").length - 1).toBeGreaterThan(3);
  await said(h, "the card reader had not ended after 3000 ms");
}, 60_000);

test("a second signal while the card reader ends exits at once; the reader was already told", async () => {
  const h = await startChild({ tmux: false, graceMs: 1000, readerEndsAfterMs: null });
  h.child.kill("SIGTERM");
  await said(h, "[reader] asked to end");
  const secondAt = Date.now();
  h.child.kill("SIGTERM");
  expect(await exitWithin(h.child, 3000)).toBe(1);
  expect(Date.now() - secondAt).toBeLessThan(2000);
}, 60_000);

test("the switches for the engines, for who uses the server, for its health and for a harness's records reach the host monitor, each its own", async () => {
  for (const [settings, made] of [
    [{}, { mode: "off", engines: "off", groups: "auto", health: "auto", runRecords: null }],
    [
      { DECKTERM_HOST_MONITOR_ENGINES: "auto", DECKTERM_HOST_MONITOR_GROUPS: "off" },
      { mode: "off", engines: "auto", groups: "off", health: "auto", runRecords: null },
    ],
    [
      { DECKTERM_HOST_MONITOR_HEALTH: "off" },
      { mode: "off", engines: "off", groups: "auto", health: "off", runRecords: null },
    ],
    [
      { DECKTERM_HOST_MONITOR_RUN_RECORDS: "/example/runs" },
      { mode: "off", engines: "off", groups: "auto", health: "auto", runRecords: "/example/runs" },
    ],
  ] as const) {
    const h = await startChild({ tmux: false, graceMs: 1000, tellMonitor: true, settings });
    const line = `[monitor] ${JSON.stringify(made)}\n`;
    await said(h, line);
    h.child.kill("SIGTERM");
    expect(await exitWithin(h.child, 5000)).toBe(0);
  }
}, 60_000);
