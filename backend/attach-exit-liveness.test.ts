import { Database } from "bun:sqlite";
import { afterEach, expect, test } from "bun:test";
import net from "node:net";
import { chmod, mkdir, mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  bootstrapFirstAdmin,
  createInvitedUser,
  createOsMapping,
  grantScopedCapability,
  initializeFoundationState,
  markTerminalSessionEnded,
  recordLinkedViewSession,
  recordTerminalSession,
  setUserDisabled,
} from "./services/foundation-state";

// False-ended catalog race (backlog P1, "Restart/session lifecycle REOPENED
// 2026-07-19"). In tmux mode the PTY DeckTerm holds is a `tmux attach-session`
// CLIENT, not the shell. That client can exit while its tmux session keeps
// running — `tmux detach-client`, a stray or child-first kill, the OOM killer
// — and that is a DETACH, not a terminal exit: the catalog row must stay
// active, no exit frame may reach the browser, and the very same pane must be
// re-attachable now and after the next restart. Likewise a tmux server that is
// alive but unreachable at startup (EACCES, protocol mismatch) is "unknown",
// never "missing". Only proof that the session is gone may end a row.
//
// Isolation: every server is a child process with a fully explicit
// environment (no ...process.env) started with `--no-env-file`, so neither the
// repo .env nor a DeckTerm-hosted shell can point it at a live state dir or
// tmux namespace. State dir, tmux socket and HOME live under a short
// mkdtemp root in the OS temp dir (unix socket paths max out at 108 bytes);
// ports come from the OS. Cleanup kills only processes whose command line
// references one of this file's temp roots (the tmux servers the children
// started, and their pipe-pane writers).

const TMUX_AVAILABLE = Boolean(Bun.which("tmux"));
// chmod 000 does not stop root from connecting to the socket.
const RUNNING_AS_ROOT =
  typeof process.getuid === "function" && process.getuid() === 0;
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
  /** The program the server is started from. */
  entry: string;
  /** Added to the server's environment. */
  env?: Record<string, string>;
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
    ...h.env,
  };
  const child = Bun.spawn(
    [process.execPath, "--no-env-file", "run", h.entry],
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

// Starts the server with short limits for the stop of a session, so that a
// tmux server that does not answer costs a test less than a second.
const QUICK_STOP_ENTRY = [
  `import * as server from ${JSON.stringify(join(REPO_ROOT, "backend", "server.ts"))};`,
  "server.setSessionEndSeamsForTests?.({ limits: { sharedStopMs: 400, livenessMs: 400 } });",
  "await server.startWebServer(process.env.HOST, Number(process.env.PORT));",
  "",
].join("\n");

async function startHarness({ quickStop = false } = {}): Promise<Harness> {
  const root = await mkdtemp(join(tmpdir(), "dtlc-"));
  runRoots.push(root);
  const port = await getFreePort();
  const namespace = `lc${port}`;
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
    entry: quickStop ? join(root, "server-entry.ts") : "backend/index.ts",
  };
  if (quickStop) await Bun.write(base.entry, QUICK_STOP_ENTRY);
  expect(base.socket.length).toBeLessThan(100);
  await mkdir(base.workRoot, { recursive: true });
  await mkdir(base.home, { recursive: true });
  tmuxSockets.push(base.socket);
  const child = spawnServer(base);
  await waitForHealth(base);
  return { ...base, child };
}

async function stopServer(h: Harness): Promise<void> {
  h.child.kill("SIGTERM");
  await h.child.exited;
  childProcesses.delete(h.child);
}

async function restartServer<T extends Harness>(h: T): Promise<T> {
  const child = spawnServer(h);
  await waitForHealth(h);
  return { ...h, child };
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

type ListedTerminal = { id: string; status?: string; sessionStatus?: string };

async function listTerminals(h: Harness): Promise<ListedTerminal[]> {
  const res = await fetch(`http://127.0.0.1:${h.port}/api/terminals`);
  expect(res.status).toBe(200);
  return (await res.json()) as ListedTerminal[];
}

function dbStatus(h: Harness, id: string): string | undefined {
  const db = new Database(join(h.stateDir, "deckterm.db"), { readonly: true });
  try {
    const row = db
      .query("SELECT status FROM terminal_sessions WHERE id = ?")
      .get(id) as { status: string } | null;
    return row?.status;
  } finally {
    db.close();
  }
}

const sessionName = (h: Pick<Harness, "namespace">, id: string) => `deckterm_${h.namespace}_${id}`;

async function tmux(
  h: Harness,
  args: string[],
): Promise<{ code: number; out: string; err: string }> {
  const proc = Bun.spawn(["tmux", "-S", h.socket, ...args], {
    stdout: "pipe",
    stderr: "pipe",
    env: { PATH: process.env.PATH || "/usr/bin:/bin", HOME: h.home },
  });
  const code = await proc.exited;
  return {
    code,
    out: (await new Response(proc.stdout).text()).trim(),
    err: (await new Response(proc.stderr).text()).trim(),
  };
}

async function tmuxHasSession(h: Harness, id: string): Promise<boolean> {
  return (
    (await tmux(h, ["has-session", "-t", `=${sessionName(h, id)}`])).code === 0
  );
}

async function panePidOf(h: Harness, id: string): Promise<string> {
  const { code, out, err } = await tmux(h, [
    "display-message",
    "-p",
    "-t",
    // A pane target needs the trailing colon for an exact session match.
    `=${sessionName(h, id)}:`,
    "#{pane_pid}",
  ]);
  if (code !== 0) throw new Error(`display-message failed: ${err}`);
  expect(out).toMatch(/^\d+$/);
  return out;
}

async function attachClientPids(h: Harness, id: string): Promise<number[]> {
  const { out } = await tmux(h, [
    "list-clients",
    "-t",
    `=${sessionName(h, id)}`,
    "-F",
    "#{client_pid}",
  ]);
  return out
    .split("\n")
    .map((line) => Number.parseInt(line, 10))
    .filter((pid) => pid > 0);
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

async function attachClientPid(h: Harness, id: string): Promise<number> {
  let pids: number[] = [];
  await waitFor(async () => {
    pids = await attachClientPids(h, id);
    return pids.length > 0;
  }, "the tmux attach client");
  expect(pids).toHaveLength(1);
  return pids[0];
}

/** Whether the server still keeps the log of what this session printed. */
const hasPipeLog = (h: Harness, id: string): Promise<boolean> =>
  Bun.file(join(h.stateDir, "tmux", "pipes", `${sessionName(h, id)}.log`)).exists();

interface WsHandle {
  ws: WebSocket;
  messages: string[];
  closed: Promise<void>;
  isClosed: () => boolean;
}

async function attachWs(
  h: Harness,
  id: string,
  headers: Record<string, string> = {},
): Promise<WsHandle> {
  const ws = new WebSocket(`ws://127.0.0.1:${h.port}/ws/terminals/${id}`, {
    headers,
  } as unknown as string[]);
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

function receivedExitFrame(handle: WsHandle): boolean {
  return handle.messages.some((raw) => {
    try {
      return JSON.parse(raw)?.type === "exit";
    } catch {
      return false;
    }
  });
}

async function pingPong(handle: WsHandle): Promise<void> {
  const seen = handle.messages.length;
  handle.ws.send(JSON.stringify({ type: "ping" }));
  await waitFor(
    () =>
      handle.messages.slice(seen).some((raw) => {
        try {
          return JSON.parse(raw)?.type === "pong";
        } catch {
          return false;
        }
      }),
    "a pong on the re-attached WebSocket",
    5_000,
  );
}

/** Proves input reaches the pane and its output comes back on this socket. */
async function expectShellRoundTrip(handle: WsHandle): Promise<void> {
  // The typed text contains `$((40+2))`; only the shell's output contains
  // the evaluated marker, so the terminal's own echo cannot satisfy this.
  handle.ws.send(
    JSON.stringify({ type: "input", data: "echo lc_$((40+2))_mark\r" }),
  );
  await waitFor(
    () => handle.messages.join("").includes("lc_42_mark"),
    "shell output on the re-attached WebSocket",
  );
}

const ATTACH_CLIENT_EXITS: Array<
  [string, (h: Harness, id: string) => Promise<void>]
> = [
  [
    "tmux detach-client",
    async (h, id) => {
      const { code, err } = await tmux(h, [
        "detach-client",
        "-s",
        `=${sessionName(h, id)}`,
      ]);
      if (code !== 0) throw new Error(`detach-client failed: ${err}`);
    },
  ],
  [
    "SIGTERM to the attach client",
    async (h, id) => {
      process.kill(await attachClientPid(h, id), "SIGTERM");
    },
  ],
  [
    "SIGKILL to the attach client",
    async (h, id) => {
      process.kill(await attachClientPid(h, id), "SIGKILL");
    },
  ],
];

for (const [label, exitAttachClient] of ATTACH_CLIENT_EXITS) {
  test.skipIf(!TMUX_AVAILABLE)(
    `attach client exit via ${label} while the tmux session lives is a detach: row stays active, same pane re-attaches, restart recovers it`,
    async () => {
      let h = await startHarness();
      const id = await createTerminal(h);
      const panePid = await panePidOf(h, id);
      const first = await attachWs(h, id);
      await attachClientPid(h, id);

      await exitAttachClient(h, id);

      // The dead attach's socket is closed so the browser reconnects...
      await waitFor(first.isClosed, "the server to close the socket");
      // ...and no async ended-write may land late.
      await Bun.sleep(500);
      expect(await tmuxHasSession(h, id)).toBe(true);
      expect(receivedExitFrame(first)).toBe(false);
      expect(dbStatus(h, id)).toBe("active");
      expect(h.output.join("")).toContain(
        `[lifecycle] attach client for ${id} exited`,
      );

      // The reconnect lands in the SAME live pane, through one attach client.
      const again = await attachWs(h, id);
      await pingPong(again);
      await expectShellRoundTrip(again);
      expect(await panePidOf(h, id)).toBe(panePid);
      expect(await attachClientPids(h, id)).toHaveLength(1);
      expect(
        (await listTerminals(h)).find((terminal) => terminal.id === id)?.status,
      ).toBe("active");
      again.ws.close();

      // The next restart recovers it instead of skipping an ended row.
      await stopServer(h);
      h = await restartServer(h);
      expect(dbStatus(h, id)).toBe("active");
      expect(
        (await listTerminals(h)).find((terminal) => terminal.id === id)?.status,
      ).toBe("active");
      expect(await panePidOf(h, id)).toBe(panePid);
    },
    60_000,
  );
}

test.skipIf(!TMUX_AVAILABLE)(
  "a real tmux session end still sends exit and ends the row",
  async () => {
    const h = await startHarness();
    const id = await createTerminal(h);
    const ws = await attachWs(h, id);
    await attachClientPid(h, id);

    const killed = await tmux(h, [
      "kill-session",
      "-t",
      `=${sessionName(h, id)}`,
    ]);
    expect(killed.code).toBe(0);

    await waitFor(ws.isClosed, "the server to close the socket");
    await waitFor(() => dbStatus(h, id) === "ended", "the row to end");
    expect(receivedExitFrame(ws)).toBe(true);
    expect(
      (await listTerminals(h)).find((terminal) => terminal.id === id)
        ?.sessionStatus,
    ).toBe("ended");
  },
  60_000,
);

test.skipIf(!TMUX_AVAILABLE)(
  "when a shell exits, the log of its session is deleted and a running session keeps its own",
  async () => {
    const h = await startHarness();
    const running = await createTerminal(h);
    const id = await createTerminal(h);
    const ws = await attachWs(h, id);
    await expectShellRoundTrip(ws);
    expect([await hasPipeLog(h, id), await hasPipeLog(h, running)]).toEqual([true, true]);

    ws.ws.send(JSON.stringify({ type: "input", data: "exit\r" }));
    await waitFor(() => dbStatus(h, id) === "ended", "the row to end");
    await waitFor(async () => !(await hasPipeLog(h, id)), "the log of the ended session to go");
    expect([dbStatus(h, running), await hasPipeLog(h, running)]).toEqual(["active", true]);
  },
  60_000,
);

test.skipIf(!TMUX_AVAILABLE)(
  "the journal has one line for every terminal that ends, and it tells an end that was asked for from a session that went by itself",
  async () => {
    const h = await startHarness();
    const linesOf = (id: string) =>
      h.output
        .join("")
        .split("\n")
        .filter((line) => line.startsWith("[sessions] ") && line.includes(id));
    const [asked, exited, missing, killed] = [
      await createTerminal(h),
      await createTerminal(h),
      await createTerminal(h),
      await createTerminal(h),
    ];

    expect(
      (await fetch(`http://127.0.0.1:${h.port}/api/terminals/${asked}`, { method: "DELETE" })).status,
    ).toBe(200);

    const ws = await attachWs(h, exited);
    await expectShellRoundTrip(ws);
    ws.ws.send(JSON.stringify({ type: "input", data: "exit\r" }));
    await waitFor(() => linesOf(exited).length > 0, "the line of the shell that exited");

    // The attach client goes and nobody is there; then the session goes too,
    // so only the next look for it finds out.
    await tmux(h, ["set-option", "-g", "exit-empty", "off"]);
    const client = await attachClientPid(h, missing);
    process.kill(client, "SIGKILL");
    await waitFor(
      () => h.output.join("").includes(`[lifecycle] attach client for ${missing} exited`),
      "the detach",
    );
    expect((await tmux(h, ["kill-session", "-t", `=${sessionName(h, missing)}`])).code).toBe(0);
    await waitFor(async () => {
      await listTerminals(h);
      return dbStatus(h, missing) === "ended";
    }, "the row of the missing session to end");

    const serverPid = Number.parseInt((await tmux(h, ["display-message", "-p", "#{pid}"])).out, 10);
    expect(serverPid).toBeGreaterThan(0);
    process.kill(serverPid, "SIGKILL");
    await waitFor(() => linesOf(killed).length > 0, "the line of the session whose tmux server died");

    // No second line comes late.
    await Bun.sleep(500);
    expect(linesOf(asked)).toEqual([`[sessions] Ended terminal ${asked}, as its person asked`]);
    expect(linesOf(exited)).toEqual([
      `[sessions] Terminal ${exited} is gone, not ended by DeckTerm (tmux client exited: code 0, signal none)`,
    ]);
    expect(linesOf(missing)).toHaveLength(1);
    expect(linesOf(missing)[0]).toStartWith(
      `[sessions] Terminal ${missing} is gone, not ended by DeckTerm (`,
    );
    expect(linesOf(killed)).toEqual([
      `[sessions] Terminal ${killed} is gone, not ended by DeckTerm (tmux client exited: code 1, signal none)`,
    ]);
  },
  60_000,
);

test.skipIf(!TMUX_AVAILABLE)(
  "a dead tmux server (stale socket) still sends exit and ends the row",
  async () => {
    const h = await startHarness();
    const id = await createTerminal(h);
    const ws = await attachWs(h, id);
    await attachClientPid(h, id);
    const serverPid = Number.parseInt(
      (await tmux(h, ["display-message", "-p", "#{pid}"])).out,
      10,
    );
    expect(serverPid).toBeGreaterThan(0);

    // SIGKILL leaves the socket file behind: "no server running on ...".
    process.kill(serverPid, "SIGKILL");

    await waitFor(ws.isClosed, "the server to close the socket");
    await waitFor(() => dbStatus(h, id) === "ended", "the row to end");
    expect(receivedExitFrame(ws)).toBe(true);
  },
  60_000,
);

test.skipIf(!TMUX_AVAILABLE)(
  "DELETE still ends the row and the tmux session",
  async () => {
    const h = await startHarness();
    const id = await createTerminal(h);
    const ws = await attachWs(h, id);
    await attachClientPid(h, id);

    const res = await fetch(`http://127.0.0.1:${h.port}/api/terminals/${id}`, {
      method: "DELETE",
    });
    expect(res.status).toBe(200);

    await waitFor(ws.isClosed, "the server to close the socket");
    expect(dbStatus(h, id)).toBe("ended");
    expect(await tmuxHasSession(h, id)).toBe(false);
    // The late attach-exit handling must not resurrect or re-attach it.
    await Bun.sleep(500);
    expect(dbStatus(h, id)).toBe("ended");
    expect(
      (await listTerminals(h)).find((terminal) => terminal.id === id)
        ?.sessionStatus,
    ).toBe("ended");
  },
  60_000,
);

test.skipIf(!TMUX_AVAILABLE)(
  "a resize moves the window and the attach client of the shared tmux server; one it refuses is answered and logged as a failure",
  async () => {
    const h = await startHarness();
    const id = await createTerminal(h);
    const name = sessionName(h, id);
    const resize = (cols: number, rows: number) =>
      fetch(`http://127.0.0.1:${h.port}/api/terminals/${id}/resize`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ cols, rows }),
      });
    const sizes = async () =>
      (
        await tmux(h, [
          "list-clients",
          "-F",
          "#{window_width}x#{window_height} #{client_width}x#{client_height}",
        ])
      ).out;
    for (const [cols, rows] of [[140, 45], [70, 20]] as const) {
      const res = await resize(cols, rows);
      expect(res.status).toBe(200);
      expect((await res.json()) as unknown).toEqual({ ok: true, cols, rows });
      expect(await sizes()).toBe(`${cols}x${rows} ${cols}x${rows}`);
    }
    const { ws } = await attachWs(h, id);
    ws.send(JSON.stringify({ type: "resize", cols: 91, rows: 31 }));
    await waitFor(async () => (await sizes()) === "91x31 91x31", "the socket's resize");
    ws.close();

    // The session under another name: tmux has none by the terminal's own.
    expect((await tmux(h, ["rename-session", "-t", `=${name}`, "elsewhere"])).code).toBe(0);
    const refused = await resize(100, 30);
    expect(refused.status).toBe(502);
    expect(((await refused.json()) as { ok?: boolean }).ok).toBeUndefined();
    await waitFor(
      () => h.output.join("").includes(`[terminal] resize failed for ${id}: `),
      "the failure's log line",
    );
    expect((await tmux(h, ["rename-session", "-t", "=elsewhere", name])).code).toBe(0);
    expect((await resize(100, 30)).status).toBe(200);
    expect(await sizes()).toBe("100x30 100x30");
  },
  60_000,
);

test.skipIf(!TMUX_AVAILABLE)(
  "a page that reconnects while a larger view of its session is open draws no fill frame in that view",
  async () => {
    const h = await startHarness();
    const id = await createTerminal(h);
    const view = await openView(h, id);
    const page = await attachWs(h, id);
    const larger = await attachWs(h, view);
    await waitFor(
      async () => (await attachClientPids(h, id)).length === 2,
      "both attach clients",
    );
    const windowSize = async () =>
      (
        await tmux(h, [
          "display-message",
          "-p",
          "-t",
          `=${sessionName(h, id)}:`,
          "#{window_width}x#{window_height}",
        ])
      ).out;
    larger.ws.send(JSON.stringify({ type: "resize", cols: 140, rows: 45 }));
    await waitFor(async () => (await windowSize()) === "140x45", "the view's size");
    await expectShellRoundTrip(larger);
    page.ws.close();
    await page.closed;

    const before = larger.messages.length;
    const again = await attachWs(h, id);
    again.ws.send(JSON.stringify({ type: "resume-ready" }));
    await waitFor(
      () => again.messages.some((raw) => raw.includes('"replay-complete"')),
      "the replay",
    );
    expect(await windowSize()).toBe("80x24");
    // What tmux still draws in the view has arrived with the answer to this.
    await pingPong(larger);
    await Bun.sleep(300);
    // tmux fills the part of a client that its window does not cover with dots.
    expect(larger.messages.slice(before).filter((raw) => raw.includes("·"))).toHaveLength(0);
  },
  60_000,
);

test.skipIf(!TMUX_AVAILABLE)(
  "a linked view cannot be re-attached by id, so its attach exit still ends only the view",
  async () => {
    const h = await startHarness();
    const id = await createTerminal(h);
    const res = await fetch(
      `http://127.0.0.1:${h.port}/api/terminals/${id}/linked-view`,
      { method: "POST" },
    );
    expect(res.status).toBe(200);
    const viewId = ((await res.json()) as { id: string }).id;
    const primary = await attachWs(h, id);
    const view = await attachWs(h, viewId);
    await waitFor(
      async () => (await attachClientPids(h, id)).length === 2,
      "both attach clients",
    );

    // Detaches EVERY client of the shared session: the primary's and the view's.
    const detached = await tmux(h, [
      "detach-client",
      "-s",
      `=${sessionName(h, id)}`,
    ]);
    expect(detached.code).toBe(0);

    await waitFor(view.isClosed, "the view's socket to close");
    await waitFor(primary.isClosed, "the primary's socket to close");
    await waitFor(() => dbStatus(h, viewId) === "ended", "the view to end");
    expect(receivedExitFrame(view)).toBe(true);
    expect(receivedExitFrame(primary)).toBe(false);
    expect(dbStatus(h, id)).toBe("active");
    expect(await tmuxHasSession(h, id)).toBe(true);
  },
  60_000,
);

test.skipIf(!TMUX_AVAILABLE || RUNNING_AS_ROOT)(
  "an unreachable (alive but EACCES) tmux server at startup leaves live rows active",
  async () => {
    let h = await startHarness();
    const id = await createTerminal(h);
    const panePid = await panePidOf(h, id);
    await stopServer(h);

    // The tmux server keeps running; connect() now fails with EACCES.
    await chmod(h.socket, 0o000);
    try {
      h = await restartServer(h);
      expect(dbStatus(h, id)).toBe("active");
      // The catalog poll cannot restore it either, and must not end it.
      const listed = (await listTerminals(h)).find(
        (terminal) => terminal.id === id,
      );
      expect(listed?.sessionStatus).toBe("active");
      expect(dbStatus(h, id)).toBe("active");
      expect(h.output.join("")).toContain("unknown");
      await stopServer(h);
    } finally {
      await chmod(h.socket, 0o700);
    }

    h = await restartServer(h);
    expect(dbStatus(h, id)).toBe("active");
    expect(
      (await listTerminals(h)).find((terminal) => terminal.id === id)?.status,
    ).toBe("active");
    expect(await panePidOf(h, id)).toBe(panePid);
  },
  60_000,
);

test.skipIf(!TMUX_AVAILABLE || RUNNING_AS_ROOT)(
  "opening a terminal while the tmux server cannot be reached answers 503 session_unavailable, and the same pane attaches once it can",
  async () => {
    let h = await startHarness();
    const id = await createTerminal(h);
    const panePid = await panePidOf(h, id);
    await stopServer(h);
    const sentence =
      "This session is still running, but DeckTerm cannot open it right now.";
    const socketUrl = () => `http://127.0.0.1:${h.port}/ws/terminals/${id}`;

    // The tmux server keeps running; connect() now fails with EACCES.
    await chmod(h.socket, 0o000);
    try {
      h = await restartServer(h);
      const refused = await fetch(socketUrl(), {
        headers: { connection: "Upgrade", upgrade: "websocket" },
        signal: AbortSignal.timeout(10_000),
      });
      expect([refused.status, await refused.text()]).toEqual([503, sentence]);
      // The page asks why its socket was refused.
      const asked = await fetch(socketUrl(), {
        method: "POST",
        signal: AbortSignal.timeout(10_000),
      });
      expect([asked.status, (await asked.json()) as unknown]).toEqual([
        503,
        {
          error: "Session not available",
          reason: "session_unavailable",
          message: sentence,
        },
      ]);
      expect(dbStatus(h, id)).toBe("active");
      // Both asks together: one line about this session.
      expect(
        h.output.join("").split("not restoring it now, row stays active"),
      ).toHaveLength(2);
    } finally {
      await chmod(h.socket, 0o700);
    }

    const again = await attachWs(h, id);
    await pingPong(again);
    expect(await panePidOf(h, id)).toBe(panePid);
    expect(dbStatus(h, id)).toBe("active");
    again.ws.close();
  },
  60_000,
);

test.skipIf(!TMUX_AVAILABLE)(
  "a truly missing tmux session still reconciles to ended at startup",
  async () => {
    let h = await startHarness();
    const kept = await createTerminal(h);
    const gone = await createTerminal(h);
    await stopServer(h);
    const killed = await tmux(h, [
      "kill-session",
      "-t",
      `=${sessionName(h, gone)}`,
    ]);
    expect(killed.code).toBe(0);

    h = await restartServer(h);
    expect(dbStatus(h, kept)).toBe("active");
    expect(dbStatus(h, gone)).toBe("ended");
  },
  60_000,
);

test.skipIf(!TMUX_AVAILABLE)(
  "concurrent catalog polls and a WebSocket upgrade restore ONE managed terminal",
  async () => {
    const h = await startHarness();
    const id = await createTerminal(h);
    const first = await attachWs(h, id);
    await attachClientPid(h, id);

    // Leave the row active and the session alive with nothing in memory:
    // the next requests must lazily restore it.
    const detached = await tmux(h, [
      "detach-client",
      "-s",
      `=${sessionName(h, id)}`,
    ]);
    expect(detached.code).toBe(0);
    await waitFor(first.isClosed, "the server to close the socket");
    await waitFor(
      async () => (await attachClientPids(h, id)).length === 0,
      "the old attach client to go away",
    );
    expect(dbStatus(h, id)).toBe("active");

    const [ws, ...lists] = await Promise.all([
      attachWs(h, id),
      ...Array.from({ length: 6 }, () => listTerminals(h)),
    ]);
    for (const list of lists) {
      expect(list.find((terminal) => terminal.id === id)?.status).toBe(
        "active",
      );
    }
    await pingPong(ws);
    await Bun.sleep(500);
    // One managed terminal = one tmux attach client. Duplicates would leave
    // orphaned attach clients behind that nothing ever cleans up.
    expect(await attachClientPids(h, id)).toHaveLength(1);
    await expectShellRoundTrip(ws);
    ws.ws.close();
  },
  60_000,
);

test.skipIf(!TMUX_AVAILABLE)(
  "a live session whose recorded cwd was deleted still re-attaches, and never 500s the catalog",
  async () => {
    // A task worktree removed under a running terminal: the recorded
    // creation cwd is gone, the tmux session lives on.
    const h = await startHarness();
    const doomed = join(h.workRoot, "worktree");
    await mkdir(doomed, { recursive: true });
    const id = await createTerminal(h, doomed);
    const healthy = await createTerminal(h);
    const panePid = await panePidOf(h, id);
    const first = await attachWs(h, id);
    await attachClientPid(h, id);

    await rm(doomed, { recursive: true, force: true });
    const detached = await tmux(h, [
      "detach-client",
      "-s",
      `=${sessionName(h, id)}`,
    ]);
    expect(detached.code).toBe(0);
    await waitFor(first.isClosed, "the server to close the socket");

    // The catalog keeps answering and lists both rows as live.
    for (let i = 0; i < 3; i++) {
      const listed = await listTerminals(h);
      expect(listed.find((t) => t.id === healthy)?.sessionStatus).toBe(
        "active",
      );
      expect(listed.find((t) => t.id === id)?.sessionStatus).toBe("active");
    }

    // The same pane re-attaches although its creation directory is gone.
    const again = await attachWs(h, id);
    await pingPong(again);
    await expectShellRoundTrip(again);
    expect(await panePidOf(h, id)).toBe(panePid);
    expect(dbStatus(h, id)).toBe("active");
    again.ws.close();
  },
  60_000,
);

test.skipIf(!TMUX_AVAILABLE)(
  "with no browser, a dead attach is re-attached server-side and output written in the gap is still processed",
  async () => {
    const h = await startHarness();
    const id = await createTerminal(h);
    const panePid = await panePidOf(h, id);
    const oldClient = await attachClientPid(h, id);

    // No WebSocket and no catalog poll from here on: only the server can
    // bring the attach back.
    process.kill(oldClient, "SIGKILL");
    await waitFor(
      () => h.output.join("").includes(`[lifecycle] attach client for ${id}`),
      "the detach to be handled",
    );
    // A notification the pane prints while nothing is attached. Only the
    // shell's output contains the evaluated marker, not the typed echo.
    const typed = await tmux(h, [
      "send-keys",
      "-t",
      `=${sessionName(h, id)}:`,
      "printf '\\033]9;%s\\007' lc_gap_$((40+2))",
      "Enter",
    ]);
    expect(typed.code).toBe(0);

    // The server re-attaches on its own (first retry after about 1 s).
    await waitFor(
      async () => {
        const pids = await attachClientPids(h, id);
        return pids.length === 1 && pids[0] !== oldClient;
      },
      "a server-side re-attach",
      8_000,
    );
    expect(await panePidOf(h, id)).toBe(panePid);
    expect(dbStatus(h, id)).toBe("active");

    // The gap's notification reached the re-attached handle (pump or poll).
    await waitFor(
      async () =>
        JSON.stringify(
          (await listTerminals(h)).find((terminal) => terminal.id === id),
        ).includes("lc_gap_42"),
      "the gap notification on the re-attached terminal",
      8_000,
    );
    expect(await attachClientPids(h, id)).toHaveLength(1);
  },
  60_000,
);

test.skipIf(!TMUX_AVAILABLE)(
  "a session kept for a linked view is not left running unseen after its source closes and the service restarts",
  async () => {
    let h = await startHarness();
    const source = await createTerminal(h);
    const res = await fetch(
      `http://127.0.0.1:${h.port}/api/terminals/${source}/linked-view`,
      { method: "POST" },
    );
    expect(res.status).toBe(200);
    const view = ((await res.json()) as { id: string }).id;
    expect(view).not.toBe(source);

    // Closing the source keeps its tmux session: the linked view still uses it.
    const closed = await fetch(
      `http://127.0.0.1:${h.port}/api/terminals/${source}`,
      { method: "DELETE" },
    );
    expect(closed.ok).toBe(true);
    expect(dbStatus(h, source)).toBe("ended");
    expect(await tmuxHasSession(h, source)).toBe(true);

    // After a restart nothing can reach that session any more (the view's
    // row ends, the source's row is ended), so it must not keep running.
    await stopServer(h);
    h = await restartServer(h);
    expect(dbStatus(h, view)).toBe("ended");
    expect(dbStatus(h, source)).toBe("ended");
    expect(await tmuxHasSession(h, source)).toBe(false);
  },
  60_000,
);

test.skipIf(!TMUX_AVAILABLE)(
  "a frozen tmux server does not keep the service from starting",
  async () => {
    let h = await startHarness();
    const id = await createTerminal(h);
    const { code, out } = await tmux(h, ["display-message", "-p", "#{pid}"]);
    expect(code).toBe(0);
    const tmuxPid = Number(out);
    expect(tmuxPid).toBeGreaterThan(0);
    await stopServer(h);

    // The socket file stays, the server never answers.
    process.kill(tmuxPid, "SIGSTOP");
    try {
      h = await restartServer(h);
      const health = await fetch(`http://127.0.0.1:${h.port}/api/health`);
      expect(health.status).toBe(200);
      // Nothing proved the session gone: its row stays active.
      expect(dbStatus(h, id)).toBe("active");
    } finally {
      process.kill(tmuxPid, "SIGCONT");
    }
  },
  60_000,
);

// The session title (review of the session-title slice): an agent's title,
// shown on its tab and Agents row in place of the folder name, must survive
// the server re-attaching to the running tmux session, after an attach
// client exit and after a service restart. A plain shell still gets none.
async function startTitledAgent(h: Harness): Promise<{ agent: string; shell: string }> {
  // A stand-in agent: a script named claude that prints the start marker
  // DeckTerm's wrapper prints, sets its title and keeps running.
  const bin = join(h.root, "bin");
  await mkdir(bin, { recursive: true });
  const script = join(bin, "claude");
  await Bun.write(
    script,
    [
      "#!/bin/bash",
      "printf '\\033]9;9;deckterm;agent;claude;start\\a'",
      "sleep 0.3",
      "printf '\\033]0;\u2733 Fix the login bug\\a'",
      "while :; do sleep 1; done",
      "",
    ].join("\n"),
  );
  await chmod(script, 0o755);
  const agent = await createTerminal(h);
  const shell = await createTerminal(h);
  await attachClientPid(h, agent);
  // Past the shell's first prompt, so the typed line runs as a command.
  await Bun.sleep(1_000);
  for (const [id, line] of [
    [agent, script],
    [shell, "printf '\\033]0;user@host: ~/plain\\a'"],
  ]) {
    const typed = await tmux(h, ["send-keys", "-t", `=${sessionName(h, id)}:`, line, "Enter"]);
    expect(typed.code).toBe(0);
  }
  await waitFor(
    async () =>
      (await listTerminals(h)).some(
        (t) => t.id === agent && (t as { agentTitle?: string }).agentTitle === "Fix the login bug",
      ),
    "the agent's title in the session list",
  );
  return { agent, shell };
}

function titledRow(list: ListedTerminal[], id: string) {
  const row = list.find((t) => t.id === id) as
    | (ListedTerminal & { agentName?: string | null; agentTitle?: string | null })
    | undefined;
  return { agentName: row?.agentName ?? null, agentTitle: row?.agentTitle ?? null };
}

test.skipIf(!TMUX_AVAILABLE)(
  "an agent's session title survives a service restart; a plain shell still has none",
  async () => {
    let h = await startHarness();
    const { agent, shell } = await startTitledAgent(h);
    expect(titledRow(await listTerminals(h), shell)).toEqual({ agentName: null, agentTitle: null });

    await stopServer(h);
    h = await restartServer(h);
    const list = await listTerminals(h);
    expect(titledRow(list, agent)).toEqual({ agentName: "claude", agentTitle: "Fix the login bug" });
    expect(titledRow(list, shell)).toEqual({ agentName: null, agentTitle: null });
  },
  60_000,
);

test.skipIf(!TMUX_AVAILABLE)(
  "an agent's session title survives the server re-attaching after an attach client exit",
  async () => {
    const h = await startHarness();
    const { agent } = await startTitledAgent(h);
    const oldClient = await attachClientPid(h, agent);
    process.kill(oldClient, "SIGKILL");
    await waitFor(
      async () => {
        const pids = await attachClientPids(h, agent);
        return pids.length === 1 && pids[0] !== oldClient;
      },
      "a server-side re-attach",
      8_000,
    );
    expect(titledRow(await listTerminals(h), agent)).toEqual({
      agentName: "claude",
      agentTitle: "Fix the login bug",
    });
  },
  60_000,
);

// Ending a session: it is recorded as ended only once tmux proved it gone.

const STOP_FAILED_SENTENCE =
  "This session could not be ended: the server did not get proof that it stopped, so it may still be running. Try again in a moment.";

async function endTerminal(
  h: Harness,
  id: string,
): Promise<{ status: number; body: unknown }> {
  const res = await fetch(`http://127.0.0.1:${h.port}/api/terminals/${id}`, {
    method: "DELETE",
    signal: AbortSignal.timeout(8_000),
  });
  return { status: res.status, body: (await res.json()) as unknown };
}

const stopFailed = (detail: string) => ({
  status: 503,
  body: {
    error: "Session not ended",
    reason: "session_stop_failed",
    message: STOP_FAILED_SENTENCE,
    detail,
  },
});

test.skipIf(!TMUX_AVAILABLE)(
  "DELETE while the tmux server does not answer: 503 session_stop_failed, the row stays active and the terminal stays open",
  async () => {
    const h = await startHarness({ quickStop: true });
    const id = await createTerminal(h);
    const ws = await attachWs(h, id);
    await attachClientPid(h, id);
    const tmuxPid = Number((await tmux(h, ["display-message", "-p", "#{pid}"])).out);
    expect(tmuxPid).toBeGreaterThan(0);

    process.kill(tmuxPid, "SIGSTOP");
    try {
      expect(await endTerminal(h, id)).toEqual(stopFailed("no_answer"));
      expect(dbStatus(h, id)).toBe("active");
      expect(ws.isClosed()).toBe(false);
      expect(receivedExitFrame(ws)).toBe(false);
      await pingPong(ws);
      expect(h.output.join("")).toContain(`[sessions] could not end ${id} (no_answer)`);
    } finally {
      process.kill(tmuxPid, "SIGCONT");
    }

    // tmux may still read the stop it was sent while it was frozen; if it
    // does, the session is over before the second DELETE.
    const again = await endTerminal(h, id);
    expect([200, 404]).toContain(again.status);
    await waitFor(() => dbStatus(h, id) === "ended", "the row to end");
    expect(await tmuxHasSession(h, id)).toBe(false);
  },
  60_000,
);

test.skipIf(!TMUX_AVAILABLE || RUNNING_AS_ROOT)(
  "DELETE while the tmux server cannot be reached changes nothing, and a second DELETE ends the session once it can",
  async () => {
    const h = await startHarness();
    const id = await createTerminal(h);
    const panePid = await panePidOf(h, id);
    const ws = await attachWs(h, id);
    await attachClientPid(h, id);

    await chmod(h.socket, 0o000);
    try {
      expect(await endTerminal(h, id)).toEqual(stopFailed("unknown"));
    } finally {
      await chmod(h.socket, 0o700);
    }
    expect(dbStatus(h, id)).toBe("active");
    expect(await panePidOf(h, id)).toBe(panePid);
    expect(ws.isClosed()).toBe(false);
    await expectShellRoundTrip(ws);
    expect(await attachClientPids(h, id)).toHaveLength(1);

    expect(await endTerminal(h, id)).toEqual({ status: 200, body: { ok: true } });
    expect(dbStatus(h, id)).toBe("ended");
    expect(await tmuxHasSession(h, id)).toBe(false);
    await waitFor(ws.isClosed, "the server to close the socket");
    // It has ended: a further DELETE finds nothing.
    expect((await endTerminal(h, id)).status).toBe(404);
  },
  60_000,
);

test.skipIf(!TMUX_AVAILABLE || RUNNING_AS_ROOT)(
  "DELETE ends an active session that has no terminal in the server, on the same proof",
  async () => {
    let h = await startHarness();
    const id = await createTerminal(h);
    await stopServer(h);
    // Started while the tmux server cannot be reached: the row stays active
    // and nothing is attached to its session.
    await chmod(h.socket, 0o000);
    try {
      h = await restartServer(h);
      expect(await endTerminal(h, id)).toEqual(stopFailed("unknown"));
      expect(dbStatus(h, id)).toBe("active");
    } finally {
      await chmod(h.socket, 0o700);
    }
    expect(await tmuxHasSession(h, id)).toBe(true);

    expect(await endTerminal(h, id)).toEqual({ status: 200, body: { ok: true } });
    expect(dbStatus(h, id)).toBe("ended");
    expect(await tmuxHasSession(h, id)).toBe(false);
  },
  60_000,
);

test.skipIf(!TMUX_AVAILABLE)(
  "a terminal and its linked view closed at the same moment leave no session behind",
  async () => {
    const h = await startHarness();
    // Another terminal keeps the tmux server running.
    await createTerminal(h);
    const source = await createTerminal(h);
    const res = await fetch(
      `http://127.0.0.1:${h.port}/api/terminals/${source}/linked-view`,
      { method: "POST" },
    );
    expect(res.status).toBe(200);
    const view = ((await res.json()) as { id: string }).id;

    const answers = await Promise.all([endTerminal(h, source), endTerminal(h, view)]);
    // Whichever goes first leaves the session to the other one and says so.
    expect(answers.map((a) => a.status)).toEqual([200, 200]);
    expect(answers.map((a) => a.body)).toContainEqual({ ok: true, sessionKept: true });
    expect(answers.map((a) => a.body)).toContainEqual({ ok: true });
    expect(dbStatus(h, source)).toBe("ended");
    expect(dbStatus(h, view)).toBe("ended");
    expect(await tmuxHasSession(h, source)).toBe(false);
  },
  60_000,
);

test.skipIf(!TMUX_AVAILABLE)(
  "a terminal whose session stays open in another view and whose row cannot be written: 503 end_not_recorded says that nothing was stopped, and both terminals stay",
  async () => {
    const h = await startHarness();
    const source = await createTerminal(h);
    const res = await fetch(
      `http://127.0.0.1:${h.port}/api/terminals/${source}/linked-view`,
      { method: "POST" },
    );
    expect(res.status).toBe(200);
    const view = ((await res.json()) as { id: string }).id;
    const db = new Database(join(h.stateDir, "deckterm.db"));
    try {
      db.exec(
        `CREATE TRIGGER no_end_in_this_test BEFORE UPDATE OF status ON terminal_sessions
         WHEN NEW.id = '${source}' AND NEW.status = 'ended'
         BEGIN SELECT RAISE(ABORT, 'not now'); END`,
      );
      expect(await endTerminal(h, source)).toEqual({
        status: 503,
        body: {
          error: "Session end not recorded",
          reason: "end_not_recorded",
          message:
            "This terminal's end could not be recorded. Its session is still open in another view. Try again.",
        },
      });
      expect(await tmuxHasSession(h, source)).toBe(true);
      expect(await attachClientPids(h, source)).toHaveLength(2);
      const listed = await listTerminals(h);
      for (const id of [source, view]) {
        expect([id, dbStatus(h, id)]).toEqual([id, "active"]);
        expect(listed.find((terminal) => terminal.id === id)?.status).toBe("active");
      }
      db.exec("DROP TRIGGER no_end_in_this_test");
    } finally {
      db.close();
    }
    expect(await endTerminal(h, source)).toEqual({
      status: 200,
      body: { ok: true, sessionKept: true },
    });
    expect(dbStatus(h, source)).toBe("ended");
    expect(await tmuxHasSession(h, source)).toBe(true);
  },
  60_000,
);

// Taking a person's access away: they lose it at once, and each of their
// sessions is recorded as ended only once tmux proved it gone.
//
// The server runs with real accounts here: a request carries a sign-in token
// made with a key of this file, and the program below serves its public half
// where the server looks for it. "tmux" on the server's path is a script that
// notes every call and, when a file asks for it, holds or refuses it; all else
// goes to the real tmux.

const TEAM = "test-team";
const AUD = "our-app";
const OWNER = "owner-sub";

type PeopleHarness = Harness & {
  /** What each stand-in switch does: "silent" (no answer to a stop or a
   *  question), "hang-stop" (a stop waits), "refuse-stop" (a stop fails),
   *  "late-stop" (a stop is carried out, its answer does not come),
   *  "hang-start" (a new session waits), "hang-resize" (the sizing of a
   *  window waits, which an attach asks for before and after its client). */
  set: (
    name: "silent" | "hang-stop" | "refuse-stop" | "late-stop" | "hang-start" | "hang-resize",
    on: boolean,
  ) => Promise<void>;
  /** Moves the clock that paces the tries to this minute. */
  clockAt: (minute: number) => Promise<void>;
  /** Lets a stop of this one session wait, or go on. */
  hold: (id: string, on: boolean) => Promise<void>;
  /** Every call to tmux, one line each. */
  calls: () => Promise<string>;
  /** The session names the server asked tmux to end, in order. */
  stopsAsked: () => Promise<string[]>;
  signedIn: (sub: string) => Promise<Record<string, string>>;
  as: (sub: string, path: string, init?: RequestInit) => Promise<Response>;
  db: Database;
  /** A person who may open terminals; returns the id of their account. */
  person: (sub: string) => string;
};

async function startPeopleHarness({ stopMs = 400, withTmux = true } = {}): Promise<PeopleHarness> {
  const root = await mkdtemp(join(tmpdir(), "dtlc-"));
  runRoots.push(root);
  const port = await getFreePort();
  const namespace = `lc${port}`;
  const stateDir = join(root, "s");
  const control = join(root, "c");
  const bin = join(root, "b");
  const workRoot = join(root, "w");
  const home = join(root, "h");
  for (const dir of [control, bin, workRoot, home]) await mkdir(dir, { recursive: true });
  await Bun.write(
    join(bin, "tmux"),
    [
      "#!/bin/bash",
      `control='${control}'`,
      `printf '%s\\n' "$*" >> "$control/calls"`,
      'case " $* " in',
      '  *" kill-session "*|*" has-session "*|*" list-sessions "*)',
      '    while [ -e "$control/silent" ]; do sleep 0.05; done;;',
      "esac",
      'case " $* " in',
      '  *" new-session "*) while [ -e "$control/hang-start" ]; do sleep 0.05; done;;',
      '  *" resize-window "*) while [ -e "$control/hang-resize" ]; do sleep 0.05; done;;',
      '  *" kill-session "*)',
      '    while [ -e "$control/hang-stop" ] || [ -e "$control/hold${!#}" ]; do sleep 0.05; done',
      '    if [ -e "$control/refuse-stop" ]; then echo "not now" >&2; exit 1; fi',
      '    if [ -e "$control/late-stop" ]; then',
      `      '${Bun.which("tmux")}' "$@"`,
      '      while [ -e "$control/late-stop" ]; do sleep 0.05; done',
      "      exit 0",
      "    fi;;",
      "esac",
      `exec '${Bun.which("tmux")}' "$@"`,
      "",
    ].join("\n"),
  );
  await chmod(join(bin, "tmux"), 0o755);
  // The root helper is called through sudo: here it only says yes.
  await Bun.write(join(bin, "sudo"), "#!/bin/sh\nexit 0\n");
  await chmod(join(bin, "sudo"), 0o755);

  const pair = await crypto.subtle.generateKey(
    {
      name: "RSASSA-PKCS1-v1_5",
      modulusLength: 2048,
      publicExponent: new Uint8Array([1, 0, 1]),
      hash: "SHA-256",
    },
    true,
    ["sign", "verify"],
  );
  const jwk = {
    ...(await crypto.subtle.exportKey("jwk", pair.publicKey)),
    kid: "key-1",
    use: "sig",
  };
  const entry = join(root, "server-entry.ts");
  await Bun.write(
    entry,
    [
      'import { readFileSync } from "node:fs";',
      "const realFetch = globalThis.fetch;",
      "globalThis.fetch = (async (input, init) =>",
      `  String(input) === "https://${TEAM}.cloudflareaccess.com/cdn-cgi/access/certs"`,
      `    ? Response.json({ keys: [${JSON.stringify(jwk)}] })`,
      "    : realFetch(input, init)) as typeof fetch;",
      "const minute = () => {",
      `  try { return Number(readFileSync(${JSON.stringify(join(control, "minute"))}, "utf8")); }`,
      "  catch { return 0; }",
      "};",
      `const server = await import(${JSON.stringify(join(REPO_ROOT, "backend", "server.ts"))});`,
      "server.setSessionEndSeamsForTests({",
      `  limits: { sharedStopMs: ${stopMs}, livenessMs: 400, processExitMs: ${stopMs} },`,
      "  now: () => minute() * 60_000,",
      "});",
      "await server.startWebServer(process.env.HOST, Number(process.env.PORT));",
      "",
    ].join("\n"),
  );

  const seed = await initializeFoundationState({
    stateDir,
    allowedFileRoots: [workRoot],
    env: {},
  });
  const token = (await readFile(join(stateDir, "bootstrap-token"), "utf8")).trim();
  const bootstrapped = await bootstrapFirstAdmin({
    state: seed,
    stateDir,
    actorUserId: OWNER,
    actorEmail: `${OWNER}@example.test`,
    token,
    authIdentity: { provider: "cloudflare_access", providerSubject: OWNER },
    env: {},
  });
  if (!bootstrapped.ok) throw new Error(`bootstrap failed: ${bootstrapped.error}`);
  seed.db.close();

  const base = {
    port,
    root,
    stateDir,
    workRoot,
    home,
    namespace,
    socket: join(stateDir, "tmux", `deckterm_${namespace}.sock`),
    output: [] as string[],
    entry,
    env: {
      PATH: `${bin}:${process.env.PATH || "/usr/bin:/bin"}`,
      TMUX_BACKEND: withTmux ? "1" : "0",
      DECKTERM_LEGACY_NO_BOOTSTRAP: "",
      DECKTERM_TRUSTED_TEAM: "1",
      CF_ACCESS_REQUIRED: "1",
      CF_ACCESS_TEAM_NAME: TEAM,
      CF_ACCESS_AUD: AUD,
      TRUSTED_ORIGINS: `http://127.0.0.1:${port}`,
      // The timer for closed tabs, which also tries the kept sessions again,
      // looks at least twice per window.
      DECKTERM_TAB_CLOSE_GRACE_MS: "500",
    },
  };
  expect(base.socket.length).toBeLessThan(100);
  tmuxSockets.push(base.socket);
  const child = spawnServer(base);
  await waitForHealth(base);

  const encode = (value: unknown) => Buffer.from(JSON.stringify(value)).toString("base64url");
  const signedIn = async (sub: string) => {
    const now = Math.floor(Date.now() / 1000);
    const content = `${encode({ alg: "RS256", kid: "key-1" })}.${encode({
      sub,
      email: `${sub}@example.test`,
      iss: `https://${TEAM}.cloudflareaccess.com`,
      aud: [AUD],
      iat: now,
      exp: now + 3600,
    })}`;
    const signature = await crypto.subtle.sign(
      "RSASSA-PKCS1-v1_5",
      pair.privateKey,
      Buffer.from(content),
    );
    return {
      origin: `http://127.0.0.1:${port}`,
      "x-deckterm-request": "1",
      "cf-access-jwt-assertion": `${content}.${Buffer.from(signature).toString("base64url")}`,
    };
  };
  const db = new Database(join(stateDir, "deckterm.db"));
  db.exec("PRAGMA busy_timeout = 5000");
  return {
    ...base,
    child,
    db,
    signedIn,
    set: async (name, on) => {
      if (on) await Bun.write(join(control, name), "");
      else await rm(join(control, name), { force: true });
    },
    clockAt: async (minute) => {
      await Bun.write(join(control, "minute"), String(minute));
    },
    hold: async (id, on) => {
      const name = join(control, `hold=${sessionName(base, id)}`);
      if (on) await Bun.write(name, "");
      else await rm(name, { force: true });
    },
    calls: () => readFile(join(control, "calls"), "utf8"),
    stopsAsked: async () =>
      (await readFile(join(control, "calls"), "utf8"))
        .split("\n")
        .flatMap((line) => line.match(/ kill-session -t =(\S+)/)?.[1] ?? []),
    as: async (sub, path, init = {}) =>
      fetch(`http://127.0.0.1:${port}${path}`, {
        ...init,
        headers: {
          ...(init.body ? { "content-type": "application/json" } : {}),
          ...(await signedIn(sub)),
        },
      }),
    person: (sub) =>
      createInvitedUser(db, {
        provider: "cloudflare_access",
        issuer: TEAM,
        subject: sub,
        role: "admin",
      }).user.id,
  };
}

async function openTerminal(h: PeopleHarness, sub: string): Promise<string> {
  const res = await h.as(sub, "/api/terminals", {
    method: "POST",
    body: JSON.stringify({ cols: 80, rows: 24, cwd: h.workRoot }),
  });
  const body = (await res.json()) as { id: string };
  expect([res.status, body]).toEqual([200, expect.objectContaining({ id: expect.any(String) })]);
  return body.id;
}

/** A running session with an active row that no terminal of the server
 *  belongs to. `userId` null: it belongs to no person. */
async function sessionWithoutTerminal(
  h: PeopleHarness,
  id: string,
  userId: string | null,
): Promise<string> {
  const made = await tmux(h, ["new-session", "-d", "-s", sessionName(h, id), "sleep 600"]);
  expect(made).toMatchObject({ code: 0 });
  recordTerminalSession(h.db, {
    id,
    actorUserId: userId,
    cwd: h.workRoot,
    status: "active",
    execKind: "legacy",
  });
  return id;
}

async function setDisabled(h: PeopleHarness, userId: string, disabled: boolean) {
  const res = await h.as(OWNER, `/api/users/${userId}`, {
    method: "PATCH",
    body: JSON.stringify({ disabled }),
  });
  return { status: res.status, revocation: ((await res.json()) as any).revocation };
}

function revokedRows(h: PeopleHarness, id: string) {
  return (
    h.db
      .query(
        `SELECT decision, reason, data_json FROM audit_events
         WHERE action = 'terminal.revoked' AND resource_id = ? ORDER BY rowid`,
      )
      .all(id) as Array<{ decision: string; reason: string; data_json: string }>
  ).map(({ decision, reason, data_json }) => ({
    decision,
    reason,
    data: JSON.parse(data_json),
  }));
}

const ENDED_AFTER_DISABLE = { decision: "allow", reason: "user_disabled" };
const keptAfterDisable = (detail: string) => ({
  decision: "deny",
  reason: "session_stop_failed",
  data: expect.objectContaining({ detail, revocationReason: "user_disabled" }),
});

test.skipIf(!TMUX_AVAILABLE)(
  "disabling a person ends their session that no terminal belongs to, on the shared tmux server; a session of nobody and another person's go on",
  async () => {
    const h = await startPeopleHarness();
    const ada = h.person("ada-sub");
    const othersOpen = await openTerminal(h, OWNER);
    const open = await openTerminal(h, "ada-sub");
    const lost = await sessionWithoutTerminal(h, "ada-lost", ada);
    const nobodys = await sessionWithoutTerminal(h, "nobodys", null);
    // Its session has ended already: nothing is left to stop.
    recordTerminalSession(h.db, {
      id: "ada-gone",
      actorUserId: ada,
      cwd: h.workRoot,
      status: "active",
      execKind: "legacy",
    });

    expect((await setDisabled(h, ada, true)).status).toBe(200);

    for (const id of [open, lost, "ada-gone"]) {
      expect([id, dbStatus(h, id)]).toEqual([id, "ended"]);
    }
    expect(await tmuxHasSession(h, open)).toBe(false);
    expect(await tmuxHasSession(h, lost)).toBe(false);
    expect((await h.stopsAsked()).sort()).toEqual(
      [sessionName(h, open), sessionName(h, lost)].sort(),
    );
    expect(revokedRows(h, open)).toEqual([{ ...ENDED_AFTER_DISABLE, data: {} }]);
    for (const id of [lost, "ada-gone"]) {
      expect(revokedRows(h, id)).toEqual([
        { ...ENDED_AFTER_DISABLE, data: { attached: false, revocationReason: "user_disabled" } },
      ]);
    }
    for (const id of [othersOpen, nobodys]) {
      expect([id, dbStatus(h, id), await tmuxHasSession(h, id)]).toEqual([id, "active", true]);
      expect(revokedRows(h, id)).toEqual([]);
    }
  },
  60_000,
);

test.skipIf(!TMUX_AVAILABLE)(
  "the pages of a person who is disabled close with 4403 user_disabled, on their own session and on one of nobody, and nothing is written into the terminal",
  async () => {
    const h = await startPeopleHarness();
    const ada = h.person("ada-sub");
    const own = await openTerminal(h, "ada-sub");
    const nobodys = await sessionWithoutTerminal(h, "nobodys", null);
    const pages = [];
    for (const id of [own, nobodys]) {
      const page = await attachWs(h, id, await h.signedIn("ada-sub"));
      const closed = new Promise<[number, string]>((resolve) =>
        page.ws.addEventListener("close", ({ code, reason }) => resolve([code, reason])),
      );
      pages.push({ page, closed });
    }

    expect((await setDisabled(h, ada, true)).status).toBe(200);

    for (const { page, closed } of pages) {
      expect(await closed).toEqual([4403, "user_disabled"]);
      expect(page.messages.join("")).not.toContain("user_disabled");
    }
  },
  60_000,
);

test.skipIf(!TMUX_AVAILABLE)(
  "a stop whose answer does not come ends the row and deletes the session's log once tmux says the session is gone; a running session keeps its log",
  async () => {
    const h = await startPeopleHarness();
    h.person("ada-sub");
    const running = await openTerminal(h, OWNER);
    const id = await openTerminal(h, "ada-sub");
    expect([await hasPipeLog(h, id), await hasPipeLog(h, running)]).toEqual([true, true]);

    await h.set("late-stop", true);
    const ended = await h.as("ada-sub", `/api/terminals/${id}`, { method: "DELETE" });
    expect([ended.status, (await ended.json()) as unknown]).toEqual([200, { ok: true }]);
    expect([dbStatus(h, id), await tmuxHasSession(h, id)]).toEqual(["ended", false]);
    expect(await hasPipeLog(h, id)).toBe(false);
    expect([dbStatus(h, running), await hasPipeLog(h, running)]).toEqual(["active", true]);
  },
  60_000,
);

test.skipIf(!TMUX_AVAILABLE)(
  "a person who is disabled loses access before the first stop is answered",
  async () => {
    const h = await startPeopleHarness({ stopMs: 10_000 });
    const ada = h.person("ada-sub");
    const first = await openTerminal(h, "ada-sub");
    const second = await openTerminal(h, "ada-sub");
    const sockets: WsHandle[] = [];
    for (const id of [first, second]) {
      sockets.push(await attachWs(h, id, await h.signedIn("ada-sub")));
    }

    await h.set("hang-stop", true);
    let answered = false;
    const disabled = setDisabled(h, ada, true).finally(() => (answered = true));
    await waitFor(async () => (await h.stopsAsked()).length > 0, "the first stop to be asked");
    await waitFor(() => sockets.every((ws) => ws.isClosed()), "both sockets to close");
    const refused = await h.as("ada-sub", "/api/terminals", {
      method: "POST",
      body: JSON.stringify({ cols: 80, rows: 24, cwd: h.workRoot }),
    });
    expect(refused.status).toBe(403);
    expect(answered).toBe(false);
    expect([dbStatus(h, first), dbStatus(h, second)]).toEqual(["active", "active"]);

    await h.set("hang-stop", false);
    expect((await disabled).status).toBe(200);
    expect([dbStatus(h, first), dbStatus(h, second)]).toEqual(["ended", "ended"]);
  },
  60_000,
);

test.skipIf(!TMUX_AVAILABLE)(
  "a disabled person's session is kept while tmux gives no answer, and the answer says so",
  async () => {
    const h = await startPeopleHarness();
    const ada = h.person("ada-sub");
    const id = await openTerminal(h, "ada-sub");

    await h.set("silent", true);
    expect(await setDisabled(h, ada, true)).toEqual({
      status: 200,
      revocation: { stopped: false, keptSessions: 1, retry: "automatic" },
    });
    expect(dbStatus(h, id)).toBe("active");
    expect(revokedRows(h, id)).toEqual([keptAfterDisable("no_answer")]);
    expect(h.output.join("")).toContain(`[revocation] could not end ${id} (no_answer)`);
    // One question for all sessions, and no stop after it got no answer.
    expect(await h.stopsAsked()).toEqual([]);

    // Asked again, the stop is tried again.
    await h.set("silent", false);
    expect(await setDisabled(h, ada, true)).toEqual({
      status: 200,
      revocation: { stopped: true, keptSessions: 0, retry: "automatic" },
    });
    expect(dbStatus(h, id)).toBe("ended");
    expect(await tmuxHasSession(h, id)).toBe(false);
  },
  60_000,
);

test.skipIf(!TMUX_AVAILABLE)(
  "the session a disable left behind is ended by the timer once tmux answers, with one refused row for all failed tries",
  async () => {
    const h = await startPeopleHarness();
    const ada = h.person("ada-sub");
    const id = await openTerminal(h, "ada-sub");
    await h.set("refuse-stop", true);
    expect((await setDisabled(h, ada, true)).revocation).toEqual({
      stopped: false,
      keptSessions: 1,
      retry: "automatic",
    });
    expect(await h.stopsAsked()).toHaveLength(1);
    // Not before a minute has passed.
    await Bun.sleep(1_000);
    expect(await h.stopsAsked()).toHaveLength(1);

    await h.clockAt(1);
    await waitFor(async () => (await h.stopsAsked()).length === 2, "the second try");
    await Bun.sleep(1_000);
    expect(await h.stopsAsked()).toHaveLength(2);
    expect(dbStatus(h, id)).toBe("active");
    expect(revokedRows(h, id)).toEqual([keptAfterDisable("still_running")]);

    await h.set("refuse-stop", false);
    await h.clockAt(6);
    await waitFor(() => dbStatus(h, id) === "ended", "the row to end");
    expect(await tmuxHasSession(h, id)).toBe(false);
    await waitFor(() => revokedRows(h, id).length === 2, "the row of the end");
    expect(revokedRows(h, id)).toEqual([
      keptAfterDisable("still_running"),
      {
        ...ENDED_AFTER_DISABLE,
        data: { attached: false, revocationReason: "user_disabled" },
      },
    ]);
    expect(
      h.db
        .query("SELECT count(*) AS n FROM audit_events WHERE action = 'terminal.end' AND resource_id = ?")
        .get(id),
    ).toEqual({ n: 0 });
  },
  60_000,
);

test.skipIf(!TMUX_AVAILABLE)(
  "a disabled person's linked view is ended with the session it shows, by its name, also by a later try",
  async () => {
    const h = await startPeopleHarness();
    const ada = h.person("ada-sub");
    const source = await openTerminal(h, "ada-sub");
    const linked = await h.as("ada-sub", `/api/terminals/${source}/linked-view`, {
      method: "POST",
    });
    expect(linked.status).toBe(200);
    const view = ((await linked.json()) as { id: string }).id;
    const closed = await h.as("ada-sub", `/api/terminals/${source}`, { method: "DELETE" });
    expect(await closed.json()).toEqual({ ok: true, sessionKept: true });

    await h.set("refuse-stop", true);
    expect((await setDisabled(h, ada, true)).revocation).toEqual({
      stopped: false,
      keptSessions: 1,
      retry: "automatic",
    });
    expect(await h.stopsAsked()).toEqual([sessionName(h, source)]);
    expect(dbStatus(h, view)).toBe("active");
    expect(await tmuxHasSession(h, source)).toBe(true);

    await h.set("refuse-stop", false);
    await h.clockAt(1);
    await waitFor(() => dbStatus(h, view) === "ended", "the view's row to end");
    expect(await h.stopsAsked()).toEqual([sessionName(h, source), sessionName(h, source)]);
    expect(await tmuxHasSession(h, source)).toBe(false);
  },
  60_000,
);

test.skipIf(!TMUX_AVAILABLE)(
  "enabling a person again stops the tries, and the kept session opens again",
  async () => {
    const h = await startPeopleHarness();
    const ada = h.person("ada-sub");
    const id = await openTerminal(h, "ada-sub");
    const panePid = await panePidOf(h, id);
    await h.set("refuse-stop", true);
    expect((await setDisabled(h, ada, true)).revocation).toMatchObject({ keptSessions: 1 });
    await h.clockAt(1);
    await waitFor(async () => (await h.stopsAsked()).length === 2, "the second try");

    // The answer to this request took no access away, so it says nothing.
    expect(await setDisabled(h, ada, false)).toEqual({ status: 200, revocation: undefined });
    await h.set("refuse-stop", false);
    await h.clockAt(60);
    await Bun.sleep(1_000);
    expect(await h.stopsAsked()).toHaveLength(2);
    expect(dbStatus(h, id)).toBe("active");
    const ws = await attachWs(h, id, await h.signedIn("ada-sub"));
    await expectShellRoundTrip(ws);
    expect(await panePidOf(h, id)).toBe(panePid);
  },
  60_000,
);

test.skipIf(!TMUX_AVAILABLE)(
  "a disabled person gets no list of terminals, and tmux is asked nothing for it; enabled again they get the kept session",
  async () => {
    const h = await startPeopleHarness();
    const ada = h.person("ada-sub");
    const id = await openTerminal(h, "ada-sub");
    await h.set("refuse-stop", true);
    expect((await setDisabled(h, ada, true)).revocation).toMatchObject({ keptSessions: 1 });
    const tmuxCalls = () => readFile(join(h.root, "c", "calls"), "utf8");
    const before = await tmuxCalls();

    const refused = await h.as("ada-sub", "/api/terminals");
    expect([refused.status, ((await refused.json()) as { reason?: string }).reason]).toEqual([
      403,
      "user_disabled",
    ]);
    expect(await tmuxCalls()).toBe(before);
    expect(await attachClientPids(h, id)).toEqual([]);
    expect(dbStatus(h, id)).toBe("active");

    expect((await setDisabled(h, ada, false)).status).toBe(200);
    const listed = await h.as("ada-sub", "/api/terminals");
    expect(listed.status).toBe(200);
    expect(await listed.json()).toEqual([
      expect.objectContaining({ id, sessionStatus: "active" }),
    ]);
    expect(await attachClientPids(h, id)).toHaveLength(1);
  },
  60_000,
);

test.skipIf(!TMUX_AVAILABLE)(
  "a disabled person's session is not attached again when it is asked for, and is ended by the timer",
  async () => {
    const h = await startPeopleHarness();
    const ada = h.person("ada-sub");
    await openTerminal(h, OWNER);
    const id = await sessionWithoutTerminal(h, "ada-lost", ada);
    await h.set("refuse-stop", true);
    // As after a server that stopped in the middle of the disable.
    setUserDisabled(h.db, { userId: ada, disabled: true });
    const asked = await h.as("ada-sub", `/ws/terminals/${id}`, { method: "POST" });
    expect(asked.status).toBe(403);
    expect((await h.as(OWNER, `/ws/terminals/${id}`, { method: "POST" })).status).toBe(403);
    expect(await attachClientPids(h, id)).toEqual([]);
    expect(h.output.join("")).not.toContain("Failed to restore");
    expect(dbStatus(h, id)).toBe("active");

    await waitFor(async () => (await h.stopsAsked()).length === 1, "the timer's first try");
    expect(await h.stopsAsked()).toEqual([sessionName(h, id)]);
    await h.set("refuse-stop", false);
    // The server notes a failed try at the clock's time once tmux has answered,
    // which can be after this line. So the clock goes on, a minute with every
    // look, until the next try is due.
    let minute = 0;
    await waitFor(async () => {
      minute += 1;
      await h.clockAt(minute);
      return dbStatus(h, id) === "ended";
    }, "the row to end");
    expect(await tmuxHasSession(h, id)).toBe(false);
  },
  60_000,
);

test.skipIf(!TMUX_AVAILABLE)(
  "without per-user isolation the kind of sign-in refuses nobody: the development person's session is brought back for its socket",
  async () => {
    const h = await startHarness();
    await createTerminal(h);
    const id = "dev-lost";
    expect(await tmux(h, ["new-session", "-d", "-s", sessionName(h, id), "sleep 600"])).toMatchObject({ code: 0 });
    inDatabase(h, (db) =>
      recordTerminalSession(db, {
        id,
        actorUserId: "anonymous",
        cwd: h.workRoot,
        status: "active",
        execKind: "legacy",
      }),
    );
    expect(await attachClientPids(h, id)).toEqual([]);
    await attachWs(h, id);
    expect(await attachClientPids(h, id)).toHaveLength(1);
  },
  60_000,
);

test.skipIf(!TMUX_AVAILABLE)(
  "a caller without a right, and a disabled person, bring no session back: tmux is asked nothing about it, and its person opens it",
  async () => {
    const h = await startPeopleHarness();
    const ada = h.person("ada-sub");
    h.person("bob-sub");
    const eve = h.person("eve-sub");
    await openTerminal(h, OWNER);
    const id = await sessionWithoutTerminal(h, "ada-lost", ada);
    setUserDisabled(h.db, { userId: eve, disabled: true });
    for (const sub of [OWNER, "bob-sub", "eve-sub"]) {
      expect([sub, await askFor(h, sub, id)]).toEqual([sub, 403]);
      await expect(attachWs(h, id, await h.signedIn(sub))).rejects.toThrow("WS failed to open");
    }
    const aboutIt = (await h.calls()).split("\n").filter((line) => line.includes(sessionName(h, id)));
    expect(aboutIt).toEqual([]);
    expect(await attachClientPids(h, id)).toEqual([]);
    expect(dbStatus(h, id)).toBe("active");
    // Only the disabled person gets 403 for a terminal that nobody recorded.
    expect(await askFor(h, "eve-sub", "nobody-recorded")).toBe(403);
    expect(await askFor(h, "bob-sub", "nobody-recorded")).toBe(404);

    await attachWs(h, id, await h.signedIn("ada-sub"));
    expect(await attachClientPids(h, id)).toHaveLength(1);
  },
  60_000,
);

test.skipIf(!TMUX_AVAILABLE)(
  "a session of no person is brought back for an administrator and for a person with a grant; who loses the right meanwhile is refused",
  async () => {
    const h = await startPeopleHarness();
    const ada = h.person("ada-sub");
    const carl = createInvitedUser(h.db, {
      provider: "cloudflare_access",
      issuer: TEAM,
      subject: "carl-sub",
      role: "member",
    }).user.id;
    await openTerminal(h, OWNER);
    for (const id of ["nobodys-1", "nobodys-2", "nobodys-3"]) {
      await sessionWithoutTerminal(h, id, null);
    }
    grantScopedCapability(h.db, {
      userId: carl,
      capability: "terminal.attach",
      resourceType: "terminal",
      resourceId: "nobodys-2",
    });
    for (const [id, sub] of [["nobodys-1", "ada-sub"], ["nobodys-2", "carl-sub"]] as const) {
      await attachWs(h, id, await h.signedIn(sub));
      expect([id, (await attachClientPids(h, id)).length]).toEqual([id, 1]);
    }

    const id = "nobodys-3";
    expect(await askFor(h, "carl-sub", id)).toBe(403);
    await h.set("silent", true);
    const answer = attachWs(h, id, await h.signedIn("ada-sub")).then(
      () => "opened",
      () => "refused",
    );
    await waitFor(
      async () => (await h.calls()).includes(` has-session -t =${sessionName(h, id)}`),
      "the restore to ask for the session",
    );
    h.db.query("UPDATE users SET role = 'member' WHERE id = ?").run(ada);
    await h.set("silent", false);
    expect(await answer).toBe("refused");
    expect(
      h.db
        .query(
          `SELECT decision, reason FROM audit_events
           WHERE action = 'terminal.attach' AND actor_user_id = ? AND resource_id = ?`,
        )
        .all(ada, id),
    ).toEqual([{ decision: "deny", reason: "missing_capability" }]);
  },
  60_000,
);

test.skipIf(!TMUX_AVAILABLE)(
  "a terminal of a person who was disabled while it started is recorded as ended only once its session is proven stopped",
  async () => {
    const h = await startPeopleHarness();
    const ada = h.person("ada-sub");
    await h.set("refuse-stop", true);
    await h.set("hang-start", true);
    const created = h.as("ada-sub", "/api/terminals", {
      method: "POST",
      body: JSON.stringify({ cols: 80, rows: 24, cwd: h.workRoot }),
    });
    await waitFor(
      async () =>
        (await readFile(join(h.root, "c", "calls"), "utf8").catch(() => "")).includes("new-session"),
      "the new session to be asked for",
    );
    // Nothing of theirs is recorded yet.
    expect((await setDisabled(h, ada, true)).revocation).toEqual({
      stopped: true,
      keptSessions: 0,
      retry: "automatic",
    });
    await h.set("hang-start", false);
    const refused = await created;
    expect([refused.status, ((await refused.json()) as { reason: string }).reason]).toEqual([
      403,
      "user_disabled_postcheck",
    ]);
    const { id } = h.db
      .query("SELECT id FROM terminal_sessions WHERE actor_user_id = ?")
      .get(ada) as { id: string };
    expect([dbStatus(h, id), await tmuxHasSession(h, id)]).toEqual(["active", true]);
    expect(await attachClientPids(h, id)).toEqual([]);
    expect(revokedRows(h, id)).toEqual([
      {
        decision: "deny",
        reason: "session_stop_failed",
        data: { detail: "still_running", revocationReason: "user_disabled_postcheck" },
      },
    ]);

    await h.set("refuse-stop", false);
    await h.clockAt(1);
    await waitFor(() => dbStatus(h, id) === "ended", "the row to end");
    expect(await tmuxHasSession(h, id)).toBe(false);
  },
  60_000,
);

test.skipIf(!TMUX_AVAILABLE)(
  "a page that reconnects while its person's sessions are being stopped is refused at once, also when the person stays enabled",
  async () => {
    const h = await startPeopleHarness({ stopMs: 10_000 });
    const ada = h.person("ada-sub");
    createOsMapping(h.db, {
      userId: ada,
      osUsername: "dk-ada-x",
      osUid: 61201,
      osGid: 61201,
      createdBy: "test",
    });
    // Four sessions are stopped at once, so the fifth waits for its turn.
    const ids: string[] = [];
    for (let n = 0; n < 5; n++) ids.push(await openTerminal(h, "ada-sub"));
    await h.set("hang-stop", true);
    const suspended = h.as(OWNER, `/api/os-mappings/${ada}/suspend`, {
      method: "POST",
      body: "{}",
    });
    await waitFor(async () => (await h.stopsAsked()).length === 4, "four stops to be asked");
    const asked = await h.stopsAsked();
    const waiting = ids.find((id) => !asked.includes(sessionName(h, id)))!;

    for (const id of [waiting, ids.find((other) => other !== waiting)!]) {
      const since = Date.now();
      const question = await h.as("ada-sub", `/ws/terminals/${id}`, { method: "POST" });
      expect([question.status, ((await question.json()) as { reason?: string }).reason]).toEqual([
        503,
        "session_unavailable",
      ]);
      await expect(attachWs(h, id, await h.signedIn("ada-sub"))).rejects.toThrow(
        "WS failed to open",
      );
      expect(Date.now() - since).toBeLessThan(2_000);
    }
    expect(await attachClientPids(h, waiting)).toEqual([]);
    expect(await h.stopsAsked()).toHaveLength(4);
    expect(ids.map((id) => dbStatus(h, id))).toEqual(ids.map(() => "active"));

    await h.set("hang-stop", false);
    const answer = await suspended;
    expect([answer.status, ((await answer.json()) as any).revocation]).toEqual([
      200,
      { stopped: true, keptSessions: 0, retry: "manual" },
    ]);
    for (const id of ids) {
      expect([dbStatus(h, id), await tmuxHasSession(h, id)]).toEqual(["ended", false]);
      expect(revokedRows(h, id)).toEqual([
        { decision: "allow", reason: "os_mapping_suspended:owner_suspended", data: {} },
      ]);
    }

    const later = await openTerminal(h, "ada-sub");
    await expectShellRoundTrip(await attachWs(h, later, await h.signedIn("ada-sub")));
  },
  60_000,
);

/** Puts a program into the terminal that only SIGKILL ends; returns its pid. */
async function runStubbornProgram(handle: WsHandle): Promise<number> {
  handle.ws.send(
    JSON.stringify({
      type: "input",
      data: "trap '' TERM HUP; echo pid_$$_; exec sleep 60\r",
    }),
  );
  const pid = () => handle.messages.join("").match(/pid_(\d+)_/)?.[1];
  await waitFor(() => pid() !== undefined, "the program to say its pid");
  await waitFor(
    async () => (await readFile(`/proc/${pid()}/comm`, "utf8")).trim() === "sleep",
    "the program to run",
  );
  return Number(pid());
}

test("without tmux: a page that reconnects while its person's terminal is being stopped is refused at once, also when the person stays enabled", async () => {
  const h = await startPeopleHarness({ stopMs: 20_000, withTmux: false });
  const ada = h.person("ada-sub");
  createOsMapping(h.db, {
    userId: ada,
    osUsername: "dk-ada-y",
    osUid: 61202,
    osGid: 61202,
    createdBy: "test",
  });
  const others = await openTerminal(h, OWNER);
  const programs: number[] = [];
  const openStubborn = async () => {
    const id = await openTerminal(h, "ada-sub");
    const page = await attachWs(h, id, await h.signedIn("ada-sub"));
    const pid = await runStubbornProgram(page);
    programs.push(pid);
    return { id, page, pid };
  };
  const reconnect = async (id: string) => {
    const since = Date.now();
    const question = await h.as("ada-sub", `/ws/terminals/${id}`, { method: "POST" });
    const { reason } = (await question.json()) as { reason?: string };
    await expect(attachWs(h, id, await h.signedIn("ada-sub"))).rejects.toThrow(
      "WS failed to open",
    );
    expect(Date.now() - since).toBeLessThan(2_000);
    return [question.status, reason];
  };
  try {
    const first = await openStubborn();
    let answered = false;
    const suspended = h
      .as(OWNER, `/api/os-mappings/${ada}/suspend`, { method: "POST", body: "{}" })
      .finally(() => (answered = true));
    await first.page.closed;
    expect(await reconnect(first.id)).toEqual([503, "session_unavailable"]);
    // Another person's terminal opens as before.
    await expectShellRoundTrip(await attachWs(h, others, await h.signedIn(OWNER)));
    expect([answered, dbStatus(h, first.id)]).toEqual([false, "active"]);

    process.kill(first.pid, "SIGKILL");
    const answer = await suspended;
    expect([answer.status, ((await answer.json()) as any).revocation]).toEqual([
      200,
      { stopped: true, keptSessions: 0, retry: "manual" },
    ]);
    expect(dbStatus(h, first.id)).toBe("ended");

    // A new terminal of the person opens; a disabled person is refused as such.
    const second = await openStubborn();
    const disabled = setDisabled(h, ada, true);
    await second.page.closed;
    expect((await reconnect(second.id))[0]).toBe(403);
    expect(dbStatus(h, second.id)).toBe("active");
    process.kill(second.pid, "SIGKILL");
    expect((await disabled).revocation).toMatchObject({ stopped: true, keptSessions: 0 });
    expect(dbStatus(h, second.id)).toBe("ended");
  } finally {
    for (const pid of programs) {
      try {
        process.kill(pid, "SIGKILL");
      } catch {
        // it has ended
      }
    }
  }
}, 60_000);

// Linked views: a second terminal on another terminal's tmux session. The
// record of a view names that session, so the server finds it without a
// terminal in memory. A view is never opened again after a restart: when
// nothing else uses its session, the session is stopped, and only then the
// view's row ends.

async function openView(
  h: Harness,
  source: string,
  headers: Record<string, string> = {},
): Promise<string> {
  const res = await fetch(`http://127.0.0.1:${h.port}/api/terminals/${source}/linked-view`, {
    method: "POST",
    headers,
  });
  const body = (await res.json()) as { id: string };
  expect([res.status, body]).toEqual([200, expect.objectContaining({ id: expect.any(String) })]);
  return body.id;
}

function inDatabase<T>(h: Harness, use: (db: Database) => T): T {
  const db = new Database(join(h.stateDir, "deckterm.db"));
  try {
    db.exec("PRAGMA busy_timeout = 5000");
    return use(db);
  } finally {
    db.close();
  }
}

/** A line of the server's log is read a moment after the server wrote it. */
const waitForLog = (h: Harness, line: string) =>
  waitFor(() => h.output.join("").includes(line), `the log line "${line}"`);

/** The recorded views, the oldest first: [view, source, tmux session]. */
const viewRecords = (h: Harness) =>
  inDatabase(h, (db) =>
    db
      .query(
        "SELECT terminal_id, source_terminal_id, tmux_session_name FROM terminal_linked_views ORDER BY rowid",
      )
      .values(),
  );

test.skipIf(!TMUX_AVAILABLE)(
  "a linked view is recorded with the tmux session it shows, a view of a view with the session of the first terminal",
  async () => {
    const h = await startHarness();
    const source = await createTerminal(h);
    const view = await openView(h, source);
    const second = await openView(h, view);
    expect(viewRecords(h)).toEqual([
      [view, source, sessionName(h, source)],
      [second, view, sessionName(h, source)],
    ]);
    expect([dbStatus(h, view), dbStatus(h, second)]).toEqual(["active", "active"]);
  },
  60_000,
);

test.skipIf(!TMUX_AVAILABLE)(
  "a linked view that cannot be recorded is not opened: 503, no row, no second client, and the source goes on",
  async () => {
    const h = await startHarness();
    const source = await createTerminal(h);
    const ws = await attachWs(h, source);
    const client = await attachClientPid(h, source);
    inDatabase(h, (db) =>
      db.exec(
        `CREATE TRIGGER no_record_in_this_test BEFORE INSERT ON terminal_linked_views
         BEGIN SELECT RAISE(ABORT, 'not now'); END`,
      ),
    );
    const refused = await fetch(
      `http://127.0.0.1:${h.port}/api/terminals/${source}/linked-view`,
      { method: "POST" },
    );
    expect([refused.status, (await refused.json()) as unknown]).toEqual([
      503,
      { error: "The linked view was not opened, because it could not be recorded. Try again." },
    ]);
    await waitForLog(h, "[sessions] recording the linked view failed for ");
    await waitFor(
      async () => (await attachClientPids(h, source)).length === 1,
      "the view's client to go",
    );
    expect(await attachClientPids(h, source)).toEqual([client]);
    expect((await listTerminals(h)).map((terminal) => terminal.id)).toEqual([source]);
    await expectShellRoundTrip(ws);

    inDatabase(h, (db) => db.exec("DROP TRIGGER no_record_in_this_test"));
    const view = await openView(h, source);
    expect(viewRecords(h)).toEqual([[view, source, sessionName(h, source)]]);
  },
  60_000,
);

test.skipIf(!TMUX_AVAILABLE)(
  "a start deletes the record of a linked view whose row is gone and keeps the others",
  async () => {
    let h = await startHarness();
    const source = await createTerminal(h);
    const kept = await openView(h, source);
    const gone = await openView(h, source);
    await stopServer(h);
    inDatabase(h, (db) => db.query("DELETE FROM terminal_sessions WHERE id = ?").run(gone));
    h = await restartServer(h);
    expect(viewRecords(h)).toEqual([[kept, source, sessionName(h, source)]]);
  },
  60_000,
);

/** A linked view of this person whose source was closed: nothing else uses the
 *  session, which goes by the source's name. */
async function lastView(h: PeopleHarness, sub: string): Promise<{ source: string; view: string }> {
  const source = await openTerminal(h, sub);
  const view = await openView(h, source, await h.signedIn(sub));
  const closed = await h.as(sub, `/api/terminals/${source}`, { method: "DELETE" });
  expect(await closed.json()).toEqual({ ok: true, sessionKept: true });
  return { source, view };
}

/** The active row of a linked view that no terminal of the server belongs to. */
function viewWithoutTerminal(
  h: PeopleHarness,
  id: string,
  userId: string,
  source: string,
): string {
  recordLinkedViewSession(h.db, {
    id,
    actorUserId: userId,
    cwd: h.workRoot,
    status: "active",
    execKind: "legacy",
    sourceTerminalId: source,
    sourceSessionName: sessionName(h, source),
  });
  return id;
}

/** The same for a view whose source has ended while the session runs on. */
async function lastViewWithoutTerminal(h: PeopleHarness, id: string, userId: string) {
  const source = await sessionWithoutTerminal(h, `${id}-source`, userId);
  markTerminalSessionEnded(h.db, source);
  return { source, view: viewWithoutTerminal(h, id, userId, source) };
}

async function askFor(h: PeopleHarness, sub: string, id: string): Promise<number> {
  return (await h.as(sub, `/ws/terminals/${id}`, { method: "POST" })).status;
}

const failedEndRows = (h: PeopleHarness, id: string) =>
  (
    h.db
      .query(
        `SELECT data_json FROM audit_events
         WHERE action = 'terminal.end' AND reason = 'change_failed' AND resource_id = ?
         ORDER BY rowid`,
      )
      .all(id) as Array<{ data_json: string }>
  ).map((row) => JSON.parse(row.data_json));

async function listedFor(h: PeopleHarness, sub: string, id: string) {
  const list = (await (await h.as(sub, "/api/terminals")).json()) as Array<
    ListedTerminal & { endFailed?: boolean }
  >;
  return list.find((terminal) => terminal.id === id);
}

test.skipIf(!TMUX_AVAILABLE)(
  "after a restart a linked view whose source is still open is ended alone: the session and the source go on",
  async () => {
    let h = await startPeopleHarness();
    h.person("ada-sub");
    const source = await openTerminal(h, "ada-sub");
    const view = await openView(h, source, await h.signedIn("ada-sub"));
    const panePid = await panePidOf(h, source);
    await stopServer(h);
    h = await restartServer(h);
    expect([dbStatus(h, view), dbStatus(h, source)]).toEqual(["ended", "active"]);
    expect(await h.stopsAsked()).toEqual([]);
    expect(await panePidOf(h, source)).toBe(panePid);
    const ws = await attachWs(h, source, await h.signedIn("ada-sub"));
    await expectShellRoundTrip(ws);
  },
  60_000,
);

test.skipIf(!TMUX_AVAILABLE)(
  "after a restart the last linked view of a session keeps its row while the stop is refused, and the next start stops the session and ends the row",
  async () => {
    let h = await startPeopleHarness();
    h.person("ada-sub");
    // Another terminal keeps the tmux server running.
    await openTerminal(h, OWNER);
    const { source, view } = await lastView(h, "ada-sub");
    await stopServer(h);
    await h.set("refuse-stop", true);
    h = await restartServer(h);
    expect([dbStatus(h, view), dbStatus(h, source)]).toEqual(["active", "ended"]);
    expect(await tmuxHasSession(h, source)).toBe(true);
    // Nothing is attached to it, and one stop was asked, by the session's name.
    expect(await attachClientPids(h, source)).toEqual([]);
    expect(await h.stopsAsked()).toEqual([sessionName(h, source)]);
    await waitForLog(h, `[sessions] could not end ${view} (still_running)`);
    expect(failedEndRows(h, view)).toEqual([{ by: "linked-view", detail: "still_running" }]);

    await stopServer(h);
    await h.set("refuse-stop", false);
    h = await restartServer(h);
    expect(dbStatus(h, view)).toBe("ended");
    expect(await tmuxHasSession(h, source)).toBe(false);
    expect(await h.stopsAsked()).toEqual([sessionName(h, source), sessionName(h, source)]);
  },
  60_000,
);

test.skipIf(!TMUX_AVAILABLE)(
  "a start while tmux gives no answer keeps the row of the last linked view; once tmux answers, asking for the list stops the session and ends the row",
  async () => {
    let h = await startPeopleHarness();
    h.person("ada-sub");
    await openTerminal(h, OWNER);
    const { source, view } = await lastView(h, "ada-sub");
    await stopServer(h);
    await h.set("silent", true);
    h = await restartServer({
      ...h,
      env: { ...h.env, DECKTERM_STARTUP_TMUX_TIMEOUT_MS: "800" },
    });
    expect(dbStatus(h, view)).toBe("active");
    await h.set("silent", false);
    expect(await tmuxHasSession(h, source)).toBe(true);

    await listedFor(h, "ada-sub", view);
    await waitFor(() => dbStatus(h, view) === "ended", "the view's row to end");
    expect(await tmuxHasSession(h, source)).toBe(false);
  },
  60_000,
);

test.skipIf(!TMUX_AVAILABLE)(
  "a linked view without a terminal that is asked for again is ended alone while its source is active",
  async () => {
    const h = await startPeopleHarness();
    const ada = h.person("ada-sub");
    const source = await openTerminal(h, "ada-sub");
    const panePid = await panePidOf(h, source);
    const view = viewWithoutTerminal(h, "ada-view", ada, source);
    await askFor(h, "ada-sub", view);
    await waitFor(() => dbStatus(h, view) === "ended", "the view's row to end");
    expect(await askFor(h, "ada-sub", view)).toBe(404);
    expect(dbStatus(h, source)).toBe("active");
    expect(await panePidOf(h, source)).toBe(panePid);
    expect(await attachClientPids(h, source)).toHaveLength(1);
    expect(await h.stopsAsked()).toEqual([]);
  },
  60_000,
);

test.skipIf(!TMUX_AVAILABLE)(
  "the last linked view of a session that is asked for again is not opened: its session is stopped, then its row ends",
  async () => {
    const h = await startPeopleHarness();
    const ada = h.person("ada-sub");
    await openTerminal(h, OWNER);
    const { source, view } = await lastViewWithoutTerminal(h, "ada-view", ada);
    await h.set("refuse-stop", true);
    expect(await askFor(h, "ada-sub", view)).toBe(503);
    await waitForLog(h, `[sessions] could not end ${view} (still_running)`);
    // Asked again at once, no second stop is tried; the list says it is kept.
    expect(await askFor(h, "ada-sub", view)).toBe(503);
    expect(await listedFor(h, "ada-sub", view)).toMatchObject({
      status: "detached",
      sessionStatus: "active",
      endFailed: true,
    });
    expect(await h.stopsAsked()).toEqual([sessionName(h, source)]);
    expect(await attachClientPids(h, source)).toEqual([]);
    expect(await tmuxHasSession(h, source)).toBe(true);

    await h.set("refuse-stop", false);
    await h.clockAt(1);
    await waitFor(() => dbStatus(h, view) === "ended", "the view's row to end");
    expect(await tmuxHasSession(h, source)).toBe(false);
    expect(await askFor(h, "ada-sub", view)).toBe(404);
    await waitForLog(h, `[sessions] Ended linked view ${view}`);

    // One whose stop is refused can also be ended by its person.
    const second = await lastViewWithoutTerminal(h, "ada-other", ada);
    await h.set("refuse-stop", true);
    await askFor(h, "ada-sub", second.view);
    await waitFor(() => failedEndRows(h, second.view).length === 1, "the failed stop");
    await h.set("refuse-stop", false);
    const ended = await h.as("ada-sub", `/api/terminals/${second.view}`, { method: "DELETE" });
    expect([ended.status, await ended.json()]).toEqual([200, { ok: true }]);
    expect(dbStatus(h, second.view)).toBe("ended");
    expect(await tmuxHasSession(h, second.source)).toBe(false);
  },
  60_000,
);

test.skipIf(!TMUX_AVAILABLE)(
  "the request of somebody who may not open a linked view does not end it; its person's own request does",
  async () => {
    const h = await startPeopleHarness();
    const ada = h.person("ada-sub");
    h.person("bob-sub");
    await openTerminal(h, OWNER);
    const { source, view } = await lastViewWithoutTerminal(h, "ada-view", ada);
    for (const sub of [OWNER, "bob-sub"]) {
      expect([sub, await askFor(h, sub, view)]).toEqual([sub, 403]);
    }
    await Bun.sleep(400);
    expect(await h.stopsAsked()).toEqual([]);
    expect([dbStatus(h, view), await tmuxHasSession(h, source)]).toEqual(["active", true]);

    await askFor(h, "ada-sub", view);
    await waitFor(() => dbStatus(h, view) === "ended", "the view's row to end");
    expect(await tmuxHasSession(h, source)).toBe(false);
  },
  60_000,
);

test.skipIf(!TMUX_AVAILABLE)(
  "a linked view that a disable could not end is ended with its session when the person is enabled again and asks for it",
  async () => {
    const h = await startPeopleHarness();
    const ada = h.person("ada-sub");
    await openTerminal(h, OWNER);
    const { source, view } = await lastView(h, "ada-sub");
    await h.set("refuse-stop", true);
    expect((await setDisabled(h, ada, true)).revocation).toMatchObject({ keptSessions: 1 });
    await setDisabled(h, ada, false);
    await h.set("refuse-stop", false);
    expect(dbStatus(h, view)).toBe("active");
    expect(await tmuxHasSession(h, source)).toBe(true);

    await h.clockAt(1);
    await askFor(h, "ada-sub", view);
    await waitFor(() => dbStatus(h, view) === "ended", "the view's row to end");
    expect(await tmuxHasSession(h, source)).toBe(false);
  },
  60_000,
);

test.skipIf(!TMUX_AVAILABLE)(
  "a linked view's end that waits for its turn asks for no stop once its person's access is being taken away",
  async () => {
    const h = await startPeopleHarness({ stopMs: 20_000 });
    const ada = h.person("ada-sub");
    const bob = h.person("bob-sub");
    createOsMapping(h.db, {
      userId: ada,
      osUsername: "dk-ada-x",
      osUid: 61201,
      osGid: 61201,
      createdBy: "test",
    });
    await openTerminal(h, OWNER);
    // Four ends run at once; bob's take all places, and their stops wait.
    const bobs: Array<{ source: string; view: string }> = [];
    for (let n = 1; n <= 4; n++) bobs.push(await lastViewWithoutTerminal(h, `bob-${n}`, bob));
    // Taking ada's access away stops her four older sessions first.
    const adas: string[] = [];
    for (let n = 1; n <= 4; n++) adas.push(await openTerminal(h, "ada-sub"));
    const { source, view } = await lastViewWithoutTerminal(h, "ada-view", ada);
    for (const id of [...bobs.map((b) => b.source), ...adas]) await h.hold(id, true);

    await h.as("bob-sub", "/api/terminals");
    await waitFor(async () => (await h.stopsAsked()).length === 4, "bob's four stops");
    await askFor(h, "ada-sub", view);
    const suspended = h.as(OWNER, `/api/os-mappings/${ada}/suspend`, {
      method: "POST",
      body: "{}",
    });
    await waitFor(async () => (await h.stopsAsked()).length === 8, "ada's four stops");
    // The places are free: her view's end has its turn, while the request that
    // takes her access away has not come to that session yet.
    for (const { source } of bobs) await h.hold(source, false);
    await waitFor(() => bobs.every((b) => dbStatus(h, b.view) === "ended"), "bob's views to end");
    await Bun.sleep(400);
    expect(await h.stopsAsked()).not.toContain(sessionName(h, source));
    expect(dbStatus(h, view)).toBe("active");

    for (const id of adas) await h.hold(id, false);
    expect(((await (await suspended).json()) as any).revocation).toEqual({
      stopped: true,
      keptSessions: 0,
      retry: "manual",
    });
    expect(dbStatus(h, view)).toBe("ended");
    expect(await tmuxHasSession(h, source)).toBe(false);
    expect(revokedRows(h, view)).toEqual([
      expect.objectContaining({ decision: "allow", reason: "os_mapping_suspended:owner_suspended" }),
    ]);
  },
  60_000,
);

test.skipIf(!TMUX_AVAILABLE)(
  "when the attach client of the last linked view dies, the session is stopped with it and the view's page is told that it ended",
  async () => {
    const h = await startHarness();
    await createTerminal(h);
    const source = await createTerminal(h);
    const view = await openView(h, source);
    const ws = await attachWs(h, view);
    expect(await endTerminal(h, source)).toEqual({
      status: 200,
      body: { ok: true, sessionKept: true },
    });
    await waitFor(
      async () => (await attachClientPids(h, source)).length === 1,
      "the source's client to go",
    );
    process.kill(await attachClientPid(h, source), "SIGKILL");

    await waitFor(ws.isClosed, "the view's socket to close");
    await waitFor(() => dbStatus(h, view) === "ended", "the view's row to end");
    expect(receivedExitFrame(ws)).toBe(true);
    expect(await tmuxHasSession(h, source)).toBe(false);
  },
  60_000,
);

test.skipIf(!TMUX_AVAILABLE)(
  "when the attach client of the last linked view dies and the stop is refused, the row stays active without a terminal and a later try ends both",
  async () => {
    const h = await startPeopleHarness();
    h.person("ada-sub");
    await openTerminal(h, OWNER);
    const { source, view } = await lastView(h, "ada-sub");
    const ws = await attachWs(h, view, await h.signedIn("ada-sub"));
    await waitFor(
      async () => (await attachClientPids(h, source)).length === 1,
      "the source's client to go",
    );
    await h.set("refuse-stop", true);
    process.kill(await attachClientPid(h, source), "SIGKILL");

    await waitFor(ws.isClosed, "the view's socket to close");
    expect(receivedExitFrame(ws)).toBe(false);
    expect(dbStatus(h, view)).toBe("active");
    expect(await tmuxHasSession(h, source)).toBe(true);
    expect(await listedFor(h, "ada-sub", view)).toMatchObject({
      status: "detached",
      sessionStatus: "active",
      endFailed: true,
    });
    expect(failedEndRows(h, view)).toEqual([{ by: "linked-view", detail: "still_running" }]);
    expect(await h.stopsAsked()).toEqual([sessionName(h, source)]);

    await h.set("refuse-stop", false);
    await h.clockAt(1);
    await waitFor(() => dbStatus(h, view) === "ended", "the view's row to end");
    expect(await tmuxHasSession(h, source)).toBe(false);
  },
  60_000,
);

test.skipIf(!TMUX_AVAILABLE)(
  "when the shell of the last linked view exits, the page gets its exit frame and the row ends",
  async () => {
    const h = await startPeopleHarness();
    h.person("ada-sub");
    await openTerminal(h, OWNER);
    const { source, view } = await lastView(h, "ada-sub");
    const ws = await attachWs(h, view, await h.signedIn("ada-sub"));
    await expectShellRoundTrip(ws);
    ws.ws.send(JSON.stringify({ type: "input", data: "exit\r" }));
    await waitFor(ws.isClosed, "the view's socket to close");
    await waitFor(() => dbStatus(h, view) === "ended", "the view's row to end");
    expect(receivedExitFrame(ws)).toBe(true);
    expect(await tmuxHasSession(h, source)).toBe(false);
    expect(failedEndRows(h, view)).toEqual([]);
    expect(h.output.join("")).not.toContain("could not end");
    await waitFor(async () => !(await hasPipeLog(h, source)), "the log of the session to go");
  },
  60_000,
);

test.skipIf(!TMUX_AVAILABLE)(
  "without per-user isolation a session started under it is left alone, at a start and when it is asked for: its row stays active and tmux is asked nothing about it",
  async () => {
    let h = await startPeopleHarness();
    const ada = h.person("ada-sub");
    const id = "ada-walled";
    recordTerminalSession(h.db, {
      id,
      actorUserId: ada,
      cwd: h.workRoot,
      status: "active",
      execKind: "brokered",
      osUid: 61201,
    });
    const view = "ada-walled-view";
    recordLinkedViewSession(h.db, {
      id: view,
      actorUserId: ada,
      cwd: h.workRoot,
      status: "active",
      execKind: "brokered",
      osUid: 61201,
      sourceTerminalId: id,
      sourceSessionName: sessionName(h, id),
    });
    const open = await openTerminal(h, "ada-sub");
    await stopServer(h);
    h = await restartServer(h);
    expect([id, view, open].map((each) => dbStatus(h, each))).toEqual([
      "active",
      "active",
      "active",
    ]);

    expect(await listedFor(h, "ada-sub", id)).toMatchObject({ sessionStatus: "active" });
    expect(await askFor(h, "ada-sub", id)).toBe(503);
    expect(await askFor(h, "ada-sub", view)).toBe(503);
    expect([id, view].map((each) => dbStatus(h, each))).toEqual(["active", "active"]);
    expect(await h.calls()).not.toContain(sessionName(h, id));
  },
  60_000,
);

test.skipIf(!TMUX_AVAILABLE)(
  "a session whose row has ended and that nothing uses is stopped at a start; a refused stop is logged and the next start tries again",
  async () => {
    let h = await startPeopleHarness();
    const ada = h.person("ada-sub");
    await openTerminal(h, OWNER);
    const id = await sessionWithoutTerminal(h, "ada-left", ada);
    markTerminalSessionEnded(h.db, id);
    await stopServer(h);
    await h.set("refuse-stop", true);
    h = await restartServer(h);
    expect(await tmuxHasSession(h, id)).toBe(true);
    expect(dbStatus(h, id)).toBe("ended");
    expect(await h.stopsAsked()).toEqual([sessionName(h, id)]);
    await waitForLog(h, `[tmux] could not end ${sessionName(h, id)} (still_running)`);

    await stopServer(h);
    await h.set("refuse-stop", false);
    h = await restartServer(h);
    expect(await tmuxHasSession(h, id)).toBe(false);
    expect(await h.stopsAsked()).toEqual([sessionName(h, id), sessionName(h, id)]);
  },
  60_000,
);

test.skipIf(!TMUX_AVAILABLE)(
  "a disabled person's session is not attached at a start, and the look for the sessions of disabled people ends it",
  async () => {
    let h = await startPeopleHarness();
    const ada = h.person("ada-sub");
    const others = await openTerminal(h, OWNER);
    const id = await sessionWithoutTerminal(h, "ada-lost", ada);
    await stopServer(h);
    // As after a server that stopped in the middle of the disable.
    setUserDisabled(h.db, { userId: ada, disabled: true });
    await h.set("refuse-stop", true);
    h = await restartServer(h);
    await waitFor(async () => (await h.stopsAsked()).length === 1, "the look's first try");
    expect(await h.stopsAsked()).toEqual([sessionName(h, id)]);
    expect(dbStatus(h, id)).toBe("active");
    await waitForLog(h, `Recovered session: ${sessionName(h, others)} `);
    expect(h.output.join("")).not.toContain(`Recovered session: ${sessionName(h, id)} `);

    await h.set("refuse-stop", false);
    // The failed try is noted once tmux has answered, which can be after this
    // line. So the clock goes on, a minute with every look, until the next try
    // is due.
    let minute = 0;
    await waitFor(async () => {
      minute += 1;
      await h.clockAt(minute);
      return dbStatus(h, id) === "ended";
    }, "the row to end");
    expect(await tmuxHasSession(h, id)).toBe(false);
    // The server writes this row right after the session's own.
    await waitFor(() => revokedRows(h, id).length > 0, "the audit row");
    expect(revokedRows(h, id)).toEqual([
      expect.objectContaining(ENDED_AFTER_DISABLE),
    ]);
  },
  60_000,
);

test.skipIf(!TMUX_AVAILABLE)(
  "a linked view whose person is disabled while its client starts is refused as a new terminal is: only its client goes, nothing of it is recorded, and the source goes on",
  async () => {
    const h = await startPeopleHarness();
    const ada = h.person("ada-sub");
    // A session of nobody, which an administrator may open: it does not end
    // with the person.
    const source = await sessionWithoutTerminal(h, "of-nobody", null);
    await attachWs(h, source, await h.signedIn("ada-sub"));
    const client = await attachClientPid(h, source);
    const panePid = await panePidOf(h, source);
    await h.set("hang-resize", true);
    const asked = async () => (await h.calls()).split(" resize-window ").length;
    const before = await asked();
    const opened = h.as("ada-sub", `/api/terminals/${source}/linked-view`, { method: "POST" });
    await waitFor(async () => (await asked()) > before, "the view's client to start");
    expect((await setDisabled(h, ada, true)).status).toBe(200);
    await h.set("hang-resize", false);
    const refused = await opened;
    expect([refused.status, ((await refused.json()) as { reason?: string }).reason]).toEqual([
      403,
      "user_disabled_postcheck",
    ]);
    expect(viewRecords(h)).toEqual([]);
    expect(
      h.db.query("SELECT id FROM terminal_sessions WHERE actor_user_id = ?").all(ada),
    ).toEqual([]);
    await waitFor(
      async () => (await attachClientPids(h, source)).length === 1,
      "the view's client to go",
    );
    expect(await attachClientPids(h, source)).toEqual([client]);
    expect(dbStatus(h, source)).toBe("active");
    expect(await panePidOf(h, source)).toBe(panePid);
    expect(await h.stopsAsked()).toEqual([]);
  },
  60_000,
);

test.skipIf(!TMUX_AVAILABLE)(
  "the list names the session a linked view without a terminal shows, not one made from the view's own id",
  async () => {
    const h = await startPeopleHarness();
    const ada = h.person("ada-sub");
    await openTerminal(h, OWNER);
    const { source, view } = await lastViewWithoutTerminal(h, "ada-view", ada);
    await h.set("refuse-stop", true);
    await askFor(h, "ada-sub", view);
    await waitFor(() => failedEndRows(h, view).length === 1, "the failed stop");
    expect(await listedFor(h, "ada-sub", view)).toMatchObject({
      sessionStatus: "active",
      sharedSessionKey: sessionName(h, source),
    });
  },
  60_000,
);

test.skipIf(!TMUX_AVAILABLE)(
  "output that looks like a message of the server arrives as text through tmux too, live and after a reconnect",
  async () => {
    // backend/untrusted-output.test.ts has the same rule for a terminal
    // without tmux and the list of all the types the page knows; here are
    // those that would end the page's view of a session.
    const printed = [
      "exit",
      "terminal_dead",
      "terminal_ended",
      "idle_timeout",
      "session_handoff",
    ].map((type) => JSON.stringify({ type, printed: true }));
    const h = await startHarness();
    await Bun.write(
      join(h.workRoot, "play.sh"),
      [
        "stty -echo",
        "printf '\\033[2J\\033[H'",
        "sleep 0.5",
        // Each one alone, with a pause, so that it arrives as its own read.
        ...printed.map(
          (text) => "printf '%s' '" + text + "'; sleep 0.2; printf '\\n'; sleep 0.2",
        ),
        ": > played",
        "exec sleep 60",
        "",
      ].join("\n"),
    );
    const id = await createTerminal(h);
    const first = await attachWs(h, id);
    await expectShellRoundTrip(first);
    first.ws.send(JSON.stringify({ type: "input", data: "exec sh ./play.sh\r" }));
    await waitFor(() => Bun.file(join(h.workRoot, "played")).exists(), "the script to end");
    await Bun.sleep(300);

    // No message of the server has the "printed" field.
    const printedObjects = (handle: WsHandle) =>
      handle.messages.filter((raw) => {
        try {
          return JSON.parse(raw)?.printed === true;
        } catch {
          return false;
        }
      });
    const shown = (handle: WsHandle) =>
      printed.filter((text) => handle.messages.join("").includes(text));
    expect(printedObjects(first)).toEqual([]);
    expect(shown(first)).toEqual(printed);
    await pingPong(first);
    expect(receivedExitFrame(first)).toBe(false);
    first.ws.close();
    await first.closed;

    const again = await attachWs(h, id);
    again.ws.send(JSON.stringify({ type: "resume-ready" }));
    await waitFor(() => shown(again).length === printed.length, "the replayed screen");
    await pingPong(again);
    expect(printedObjects(again)).toEqual([]);
    again.ws.close();
  },
  60_000,
);
