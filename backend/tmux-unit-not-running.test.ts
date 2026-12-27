import { ApiRequest as Request } from "./test-support/api-request";
import { afterAll, beforeAll, expect, spyOn, test } from "bun:test";
import { Database } from "bun:sqlite";
import { chmodSync, existsSync, mkdirSync, readdirSync, writeFileSync } from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import net from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  markTerminalSessionEnded,
  recordAgentSession,
  recordTerminalSession,
} from "./services/foundation-state";

// TMUX_REQUIRE_EXTERNAL_SERVER=1 and no tmux server on the socket (the tmux
// unit is enabled but not started): every route through which a person opens
// a new terminal says so in one sentence, and DeckTerm starts no tmux server
// of its own. The real tmux is asked, on a socket in this file's own state
// folder where nothing ever runs.
//
// Foundation state is a module-level singleton in server.ts, so this file
// runs as its OWN chained `bun test` invocation in test:unit (CLAUDE.md).

const NOT_RUNNING = {
  error:
    "A new terminal cannot be opened: the tmux server of this DeckTerm is not running. An administrator has to start its unit (deckterm-tmux.service).",
  reason: "tmux_server_not_running",
};

const TEST_ENV_KEYS = [
  "DECKTERM_STATE_DIR",
  "ALLOWED_FILE_ROOTS",
  "CF_ACCESS_REQUIRED",
  "CF_ACCESS_TEAM_NAME",
  "CF_ACCESS_AUD",
  "DECKTERM_PUBLISH_MODE",
  "DECKTERM_LEGACY_NO_BOOTSTRAP",
  "DECKTERM_OS_ISOLATION",
  "DECKTERM_RUNTIME_ENV",
  "DECKTERM_OPERATOR_TMUX_DIR",
  "DECKTERM_OPERATOR_TMUX_BIN",
  "TMUX_BACKEND",
  "TMUX_REQUIRE_EXTERNAL_SERVER",
  "TMUX_SESSION_NAMESPACE",
] as const;
const previousEnv: Record<string, string | undefined> = {};

let root: string;
let stateDir: string;
let workRoot: string;
let operatorSocket: net.Server;
let app: { fetch: (req: Request) => Response | Promise<Response> };

function post(path: string, body: unknown): Promise<Response> {
  return Promise.resolve(
    app.fetch(
      new Request(`http://deckterm.test${path}`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(body),
      }),
    ),
  );
}

beforeAll(async () => {
  for (const key of TEST_ENV_KEYS) previousEnv[key] = process.env[key];
  // Short: the path of a tmux socket must stay under 100 characters.
  root = await mkdtemp(join(tmpdir(), "dtun-"));
  stateDir = join(root, "s");
  workRoot = join(root, "w");
  const operatorDir = join(root, "o");
  for (const dir of [workRoot, operatorDir]) mkdirSync(dir, { mode: 0o700 });

  // A stand-in for a running operator session: a socket, and a program that
  // answers for tmux with its one pane.
  const operatorTmux = join(root, "operator-tmux");
  writeFileSync(operatorTmux, `#!/bin/sh\nprintf '1\\t0\\t0\\t%s\\tdemo\\n' '${workRoot}'\n`);
  chmodSync(operatorTmux, 0o755);
  operatorSocket = net.createServer();
  await new Promise<void>((resolve) => operatorSocket.listen(join(operatorDir, "op-demo"), resolve));

  for (const key of TEST_ENV_KEYS) delete process.env[key];
  Object.assign(process.env, {
    DECKTERM_STATE_DIR: stateDir,
    ALLOWED_FILE_ROOTS: workRoot,
    CF_ACCESS_REQUIRED: "0",
    DECKTERM_LEGACY_NO_BOOTSTRAP: "1",
    DECKTERM_RUNTIME_ENV: "development",
    DECKTERM_OPERATOR_TMUX_DIR: operatorDir,
    DECKTERM_OPERATOR_TMUX_BIN: operatorTmux,
    TMUX_BACKEND: "1",
    TMUX_REQUIRE_EXTERNAL_SERVER: "1",
    TMUX_SESSION_NAMESPACE: "unitoff",
  });

  const serverModule = await import("./server");
  app = serverModule.createWebApp();
  await app.fetch(new Request("http://deckterm.test/api/foundation/status"));
});

afterAll(async () => {
  await new Promise((resolve) => operatorSocket.close(resolve));
  await rm(root, { recursive: true, force: true });
  for (const key of TEST_ENV_KEYS) {
    if (previousEnv[key] === undefined) delete process.env[key];
    else process.env[key] = previousEnv[key];
  }
});

test.skipIf(!Bun.which("tmux"))(
  "no tmux server where the unit has to supply it: New terminal, Resume and an operator's view answer 503 with the plain sentence",
  async () => {
    // An ended session with an agent conversation to resume.
    const ended = "11111111-2222-4333-8444-555555555555";
    const db = new Database(join(stateDir, "deckterm.db"));
    try {
      recordTerminalSession(db, { id: ended, actorUserId: "anonymous", cwd: workRoot, status: "active" });
      recordAgentSession(db, ended, {
        agentName: "claude",
        sessionId: "0f0e0d0c-1111-2222-3333-444455556666",
        cwd: workRoot,
      });
      markTerminalSessionEnded(db, ended);
    } finally {
      db.close();
    }

    const log = spyOn(console, "error").mockImplementation(() => {});
    const answers: Record<string, unknown> = {};
    let logged = "";
    try {
      for (const [path, body] of [
        ["/api/terminals", { cwd: workRoot, cols: 80, rows: 24 }],
        [`/api/terminals/${ended}/resume`, { cols: 80, rows: 24 }],
        ["/api/operators/demo/attach", { cols: 80, rows: 24 }],
      ] as const) {
        const res = await post(path, body);
        answers[path] = [res.status, await res.json()];
      }
      logged = log.mock.calls.map((call) => call.map(String).join(" ")).join("\n");
    } finally {
      log.mockRestore();
    }
    expect(answers).toEqual({
      "/api/terminals": [503, NOT_RUNNING],
      [`/api/terminals/${ended}/resume`]: [503, NOT_RUNNING],
      "/api/operators/demo/attach": [503, NOT_RUNNING],
    });

    // The server's log keeps which socket nobody answered on.
    expect(logged).toContain(`no tmux server on ${join(stateDir, "tmux")}`);
    // Nothing was opened, and no tmux server was started behind the unit's back.
    const list = await app.fetch(new Request("http://deckterm.test/api/terminals"));
    const rows = (await list.json()) as { id: string; sessionStatus?: string }[];
    expect(rows.filter((row) => row.sessionStatus !== "ended")).toEqual([]);
    const tmuxDir = join(stateDir, "tmux");
    const left = existsSync(tmuxDir) ? readdirSync(tmuxDir) : [];
    expect(left.filter((name) => name.endsWith(".sock"))).toEqual([]);
  },
  20_000,
);

test.skipIf(!Bun.which("tmux"))(
  "no tmux server where the unit has to supply it: starting a task's worker or judge answers the same, and the task stays as it was",
  async () => {
    const created = await post("/api/tasks", {
      title: "Unit off",
      description: "The tmux unit is not running.",
      projectRoot: workRoot,
      workerProvider: "claude",
      judgeProvider: "claude",
      useWorktree: false,
      checks: [],
    });
    expect(created.status).toBe(200);
    const task = (await created.json()) as { id: string; status: string };

    const log = spyOn(console, "error").mockImplementation(() => {});
    const answers: Record<string, unknown> = {};
    let logged: string[] = [];
    try {
      for (const action of ["start", "judge"]) {
        const res = await post(`/api/tasks/${task.id}/${action}`, {});
        answers[action] = [res.status, await res.json()];
      }
      logged = log.mock.calls.map((call) => call.map(String).join(" "));
    } finally {
      log.mockRestore();
    }
    expect(answers).toEqual({ start: [503, NOT_RUNNING], judge: [503, NOT_RUNNING] });
    // The answer has no socket path any more, so the log has to name it.
    const named = logged.filter((line) => line.includes(`no tmux server on ${join(stateDir, "tmux")}`));
    expect(named).toHaveLength(2);

    const after = await app.fetch(new Request(`http://deckterm.test/api/tasks/${task.id}`));
    expect(((await after.json()) as { status: string }).status).toBe(task.status);
  },
  20_000,
);
