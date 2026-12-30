import { ApiRequest as Request } from "./test-support/api-request";
import { afterAll, beforeAll, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import {
  chmod,
  mkdir,
  mkdtemp,
  readFile,
  readdir,
  realpath,
  rename,
  rm,
  symlink,
  writeFile,
} from "node:fs/promises";
import { existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  grantScopedCapability,
  revokeScopedCapability,
  setUserDisabled,
  setUserRole,
} from "./services/foundation-state";

// S1 (audit 2026-12-11): POST /api/tasks/:id/start and /judge spawn an agent
// terminal, and /run-checks runs each check as `bash -lc` — all as the service
// account. They must pass the same gate as POST /api/terminals (terminal.create
// + root.use on the task's root, disabled/bootstrap checks, audit rows).
//
// Foundation state is a module-level singleton in server.ts, so this file runs
// as its own chained `bun test` invocation. The one HTTP actor is the legacy_dev
// "anonymous" user, bootstrapped as owner; its role, grants and disabled flag
// are toggled in the DB (same trick as foundation-terminal-member.test.ts).
// TMUX_BACKEND is off (raw PTY) and SHELL is a stub that swallows its input, so
// the typed agent command never runs anything.

let stateDir: string;
let workDir: string;
let allowedRoot: string;
let allowedRootId: string;
let app: { fetch: (req: Request) => Response | Promise<Response> };

const PRESERVED_ENV = [
  "DECKTERM_STATE_DIR",
  "ALLOWED_FILE_ROOTS",
  "CF_ACCESS_TEAM_NAME",
  "CF_ACCESS_REQUIRED",
  "CF_ACCESS_AUD",
  "DECKTERM_BOOTSTRAP_ADMIN_EMAIL",
  "DECKTERM_PUBLISH_MODE",
  "DECKTERM_LEGACY_NO_BOOTSTRAP",
  "DECKTERM_OS_ISOLATION",
  "DECKTERM_RUNTIME_ENV",
  "TMUX_BACKEND",
  "SHELL",
] as const;
const previousEnv: Record<string, string | undefined> = {};

function openDb(): Database {
  return new Database(join(stateDir, "deckterm.db"));
}

function withDb<T>(fn: (db: Database) => T): T {
  const db = openDb();
  try {
    return fn(db);
  } finally {
    db.close();
  }
}

function setRole(role: "owner" | "member") {
  withDb((db) => setUserRole(db, { userId: "anonymous", role }));
}

function setDisabled(disabled: boolean) {
  withDb((db) => setUserDisabled(db, { userId: "anonymous", disabled }));
}

function grant(capability: string) {
  withDb((db) =>
    grantScopedCapability(db, {
      userId: "anonymous",
      capability: capability as never,
      resourceType: "root",
      resourceId: allowedRootId,
    }),
  );
}

function ungrantAll() {
  withDb((db) => {
    const rows = db
      .query("SELECT id FROM scoped_grants WHERE user_id = 'anonymous'")
      .all() as Array<{ id: string }>;
    for (const r of rows) revokeScopedCapability(db, r.id);
  });
}

function auditMark(): number {
  return withDb(
    (db) =>
      (db.query("SELECT COALESCE(MAX(rowid), 0) AS m FROM audit_events").get() as {
        m: number;
      }).m,
  );
}

type AuditRow = {
  action: string;
  resource_type: string;
  resource_id: string | null;
  decision: string;
  reason: string | null;
};

function auditSince(mark: number): AuditRow[] {
  return withDb(
    (db) =>
      db
        .query(
          "SELECT action, resource_type, resource_id, decision, reason FROM audit_events WHERE rowid > ? ORDER BY rowid",
        )
        .all(mark) as AuditRow[],
  );
}

function sessionCount(): number {
  return withDb(
    (db) =>
      (db.query("SELECT COUNT(*) AS n FROM terminal_sessions").get() as {
        n: number;
      }).n,
  );
}

function sessionRow(id: string) {
  return withDb((db) =>
    db
      .query("SELECT id, actor_user_id, root_id FROM terminal_sessions WHERE id = ?")
      .get(id),
  ) as { id: string; actor_user_id: string; root_id: string } | null;
}

async function post(path: string, body?: unknown): Promise<Response> {
  return app.fetch(
    new Request(`http://deckterm.test${path}`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: body === undefined ? undefined : JSON.stringify(body),
    }),
  );
}

async function createTask(checks: Array<{ label: string; command: string }>) {
  setRole("owner");
  const res = await post("/api/tasks", {
    title: "Gate task",
    description: "Exercise the task terminal gate.",
    projectRoot: allowedRoot,
    workerProvider: "claude",
    judgeProvider: "claude",
    useWorktree: false,
    checks,
  });
  expect(res.status).toBe(200);
  return (await res.json()) as { id: string; status: string };
}

async function taskStatus(id: string): Promise<string> {
  setRole("owner");
  setDisabled(false);
  const res = await app.fetch(new Request(`http://deckterm.test/api/tasks/${id}`));
  expect(res.status).toBe(200);
  return ((await res.json()) as { status: string }).status;
}

async function killAllTerminals() {
  setRole("owner");
  setDisabled(false);
  const res = await app.fetch(new Request("http://deckterm.test/api/terminals"));
  if (!res.ok) return;
  const list = (await res.json()) as Array<{ id: string }> | { terminals?: Array<{ id: string }> };
  const items = Array.isArray(list) ? list : list.terminals || [];
  for (const term of items) {
    try {
      await app.fetch(
        new Request(`http://deckterm.test/api/terminals/${term.id}`, {
          method: "DELETE",
        }),
      );
    } catch {
      // best-effort cleanup
    }
  }
}

beforeAll(async () => {
  for (const key of PRESERVED_ENV) previousEnv[key] = process.env[key];
  workDir = await mkdtemp(join(tmpdir(), "dk-taskgate-"));
  stateDir = join(workDir, "state");
  allowedRoot = await mkdtemp(join(workDir, "root-"));
  const stubShell = join(workDir, "stub-shell");
  await writeFile(stubShell, "#!/bin/sh\nexec cat >/dev/null\n");
  await chmod(stubShell, 0o755);

  process.env.DECKTERM_STATE_DIR = stateDir;
  process.env.ALLOWED_FILE_ROOTS = allowedRoot;
  process.env.CF_ACCESS_TEAM_NAME = "test-team.cloudflareaccess.com";
  process.env.CF_ACCESS_REQUIRED = "0";
  delete process.env.CF_ACCESS_AUD;
  delete process.env.DECKTERM_BOOTSTRAP_ADMIN_EMAIL;
  delete process.env.DECKTERM_PUBLISH_MODE;
  delete process.env.DECKTERM_LEGACY_NO_BOOTSTRAP; // non-bypass: real authz
  delete process.env.DECKTERM_OS_ISOLATION;
  process.env.DECKTERM_RUNTIME_ENV = "development";
  process.env.TMUX_BACKEND = "0";
  process.env.SHELL = stubShell;

  const serverModule = await import("./server");
  app = serverModule.createWebApp();
  await app.fetch(new Request("http://deckterm.test/api/foundation/status"));
  const token = (await readFile(join(stateDir, "bootstrap-token"), "utf8")).trim();
  const res = await post("/api/bootstrap", { token });
  expect(res.status).toBe(200);
  allowedRootId = withDb((db) => {
    const row = db
      .query("SELECT id FROM project_roots WHERE path = ?")
      .get(allowedRoot) as { id: string } | null;
    if (!row) throw new Error(`no project_roots row for ${allowedRoot}`);
    return row.id;
  });
});

afterAll(async () => {
  await killAllTerminals();
  ungrantAll();
  await rm(workDir, { recursive: true, force: true });
  for (const key of PRESERVED_ENV) {
    if (previousEnv[key] === undefined) delete process.env[key];
    else process.env[key] = previousEnv[key];
  }
});

test("member with file grants only cannot start a task worker", async () => {
  const task = await createTask([{ label: "noop", command: "true" }]);
  const sessionsBefore = sessionCount();
  setRole("member");
  ungrantAll();
  grant("root.use");
  const mark = auditMark();
  try {
    const res = await post(`/api/tasks/${task.id}/start`);
    expect(res.status).toBe(403);
    const body = (await res.json()) as { reason: string; capability: string };
    expect(body.reason).toBe("missing_capability");
    expect(body.capability).toBe("terminal.create");
    expect(
      auditSince(mark).some(
        (row) =>
          row.action === "terminal.create" &&
          row.decision === "deny" &&
          row.reason === "missing_capability",
      ),
    ).toBe(true);
    expect(sessionCount()).toBe(sessionsBefore);
  } finally {
    ungrantAll();
    await killAllTerminals();
  }
  expect(await taskStatus(task.id)).toBe("ready");
});

test("member with file grants only cannot run task checks", async () => {
  const marker = join(allowedRoot, "checks-ran.marker");
  const task = await createTask([
    { label: "marker", command: `touch ${marker}` },
  ]);
  setRole("member");
  ungrantAll();
  grant("root.use");
  const mark = auditMark();
  try {
    const res = await post(`/api/tasks/${task.id}/run-checks`);
    expect(res.status).toBe(403);
    expect(((await res.json()) as { reason: string }).reason).toBe(
      "missing_capability",
    );
    expect(existsSync(marker)).toBe(false);
    expect(
      auditSince(mark).some(
        (row) =>
          row.action === "terminal.create" &&
          row.decision === "deny" &&
          row.reason === "missing_capability",
      ),
    ).toBe(true);
  } finally {
    ungrantAll();
  }
  expect(await taskStatus(task.id)).toBe("ready");
});

test("a disabled user cannot start a task worker", async () => {
  const task = await createTask([{ label: "noop", command: "true" }]);
  const sessionsBefore = sessionCount();
  setRole("owner");
  setDisabled(true);
  const mark = auditMark();
  try {
    const res = await post(`/api/tasks/${task.id}/start`);
    expect(res.status).toBe(403);
    expect(((await res.json()) as { reason: string }).reason).toBe(
      "user_disabled",
    );
    expect(
      auditSince(mark).some(
        (row) =>
          row.action === "account.refused" &&
          row.decision === "deny" &&
          row.reason === "user_disabled",
      ),
    ).toBe(true);
    expect(sessionCount()).toBe(sessionsBefore);
  } finally {
    setDisabled(false);
    await killAllTerminals();
  }
  expect(await taskStatus(task.id)).toBe("ready");
});

test("member with file grants only cannot start the judge", async () => {
  const task = await createTask([{ label: "noop", command: "true" }]);
  // Reach needs-judge as the owner first; an allowed check run is audited.
  const checksMark = auditMark();
  const checks = await post(`/api/tasks/${task.id}/run-checks`);
  expect(checks.status).toBe(200);
  expect(((await checks.json()) as { status: string }).status).toBe(
    "needs-judge",
  );
  expect(
    auditSince(checksMark).some(
      (row) =>
        row.action === "task.run-checks" &&
        row.decision === "allow" &&
        row.resource_id === task.id,
    ),
  ).toBe(true);
  const sessionsBefore = sessionCount();
  setRole("member");
  ungrantAll();
  grant("root.use");
  const mark = auditMark();
  try {
    const res = await post(`/api/tasks/${task.id}/judge`);
    expect(res.status).toBe(403);
    const body = (await res.json()) as { reason: string; capability: string };
    expect(body.reason).toBe("missing_capability");
    expect(body.capability).toBe("terminal.create");
    expect(
      auditSince(mark).some(
        (row) =>
          row.action === "terminal.create" &&
          row.decision === "deny" &&
          row.reason === "missing_capability",
      ),
    ).toBe(true);
    expect(sessionCount()).toBe(sessionsBefore);
  } finally {
    ungrantAll();
    await killAllTerminals();
  }
  expect(await taskStatus(task.id)).toBe("needs-judge");
});

test("owner still starts a task worker: allow audit row and recorded session", async () => {
  const task = await createTask([{ label: "noop", command: "true" }]);
  setRole("owner");
  const mark = auditMark();
  try {
    const res = await post(`/api/tasks/${task.id}/start`);
    expect(res.status).toBe(200);
    const body = (await res.json()) as {
      task: { status: string; terminalId: string };
      terminal: { id: string };
    };
    expect(body.task.status).toBe("worker-running");
    expect(body.task.terminalId).toBe(body.terminal.id);
    expect(
      auditSince(mark).some(
        (row) =>
          row.action === "terminal.create" &&
          row.decision === "allow" &&
          row.resource_type === "terminal" &&
          row.resource_id === body.terminal.id,
      ),
    ).toBe(true);
    const session = sessionRow(body.terminal.id);
    expect(session?.actor_user_id).toBe("anonymous");
    expect(session?.root_id).toBe(allowedRootId);
  } finally {
    await killAllTerminals();
  }
});

test("member with terminal.create and root.use on the root starts a task worker", async () => {
  const task = await createTask([{ label: "noop", command: "true" }]);
  setRole("member");
  ungrantAll();
  grant("terminal.create");
  grant("root.use");
  try {
    const res = await post(`/api/tasks/${task.id}/start`);
    expect(res.status).toBe(200);
    const body = (await res.json()) as { task: { status: string } };
    expect(body.task.status).toBe("worker-running");
  } finally {
    ungrantAll();
    await killAllTerminals();
  }
});

// ---------------------------------------------------------------------------
// Round 2 (operator decisions A, D, E, F, H).
// ---------------------------------------------------------------------------

function git(args: string[]) {
  const result = Bun.spawnSync(["git", ...args], {
    stdout: "pipe",
    stderr: "pipe",
  });
  if (result.exitCode !== 0) {
    throw new Error(`git ${args.join(" ")} failed: ${result.stderr.toString()}`);
  }
}

async function createRepo(name: string): Promise<string> {
  const repo = join(allowedRoot, name);
  await mkdir(repo);
  git(["init", "-q", repo]);
  git([
    "-C",
    repo,
    "-c",
    "user.email=test@example.com",
    "-c",
    "user.name=test",
    "commit",
    "-q",
    "--allow-empty",
    "-m",
    "init",
  ]);
  return repo;
}

// Has git start `program` when `git status` runs in this repository: a clean
// filter for a changed file. The judge's git calls switch fsmonitor and hooks
// off, a filter still runs.
async function startOnGitStatus(repo: string, program: string) {
  await writeFile(join(repo, "seen.txt"), "one\n");
  git(["-C", repo, "add", "seen.txt"]);
  await mkdir(join(repo, ".git", "info"), { recursive: true });
  await writeFile(join(repo, ".git", "info", "attributes"), "seen.txt filter=probe\n");
  git(["-C", repo, "config", "filter.probe.clean", program]);
  await writeFile(join(repo, "seen.txt"), "two\n");
}

type TaskBody = {
  id: string;
  status: string;
  taskDir: string;
  workingDirectory: string;
  projectRoot: string;
};

async function createTaskWith(
  body: Record<string, unknown>,
  expectStatus = 200,
): Promise<{ res: Response; task: TaskBody | null }> {
  const res = await post("/api/tasks", {
    title: "Gate task",
    description: "Exercise the task terminal gate.",
    workerProvider: "claude",
    judgeProvider: "claude",
    checks: [{ label: "noop", command: "true" }],
    ...body,
  });
  expect(res.status).toBe(expectStatus);
  return {
    res,
    task: res.status === 200 ? ((await res.json()) as TaskBody) : null,
  };
}

async function worktreeEntries(): Promise<string[]> {
  try {
    return await readdir(join(stateDir, "worktrees", "anonymous"));
  } catch {
    return [];
  }
}

test("A: owner starts a worktree task although the state folder is outside every allowed root", async () => {
  const repo = await createRepo("repo-a1");
  setRole("owner");
  const { task } = await createTaskWith({ projectRoot: repo, useWorktree: true });
  if (!task) throw new Error("no task");
  const worktree = await realpath(task.workingDirectory);
  expect(worktree.startsWith(await realpath(join(stateDir, "worktrees")))).toBe(true);
  try {
    const res = await post(`/api/tasks/${task.id}/start`);
    expect(res.status).toBe(200);
    const body = (await res.json()) as {
      task: { status: string };
      terminal: { id: string; cwd: string };
    };
    expect(body.task.status).toBe("worker-running");
    expect(body.terminal.cwd).toBe(worktree);
    const session = withDb((db) =>
      db
        .query("SELECT cwd, root_id FROM terminal_sessions WHERE id = ?")
        .get(body.terminal.id),
    ) as { cwd: string; root_id: string } | null;
    expect(session?.cwd).toBe(worktree);
    expect(session?.root_id).toBe(allowedRootId);
  } finally {
    await killAllTerminals();
  }
});

test("A: member with terminal.create and root.use on the project root starts a worktree task", async () => {
  const repo = await createRepo("repo-a2");
  setRole("owner");
  const { task } = await createTaskWith({ projectRoot: repo, useWorktree: true });
  if (!task) throw new Error("no task");
  setRole("member");
  ungrantAll();
  grant("terminal.create");
  grant("root.use");
  try {
    const res = await post(`/api/tasks/${task.id}/start`);
    expect(res.status).toBe(200);
    expect(((await res.json()) as { task: { status: string } }).task.status).toBe(
      "worker-running",
    );
  } finally {
    ungrantAll();
    await killAllTerminals();
  }
});

test("A: a worktree task whose recorded folder lies outside the worktrees folder and the root is not spawned or checked there", async () => {
  const repo = await createRepo("repo-a3");
  setRole("owner");
  const { task } = await createTaskWith({
    projectRoot: repo,
    useWorktree: true,
    checks: [{ label: "marker", command: "touch tampered.marker" }],
  });
  if (!task) throw new Error("no task");
  const outside = join(workDir, "outside-a3");
  await mkdir(outside);
  const recordPath = join(task.taskDir, "task.json");
  const record = JSON.parse(await readFile(recordPath, "utf8"));
  record.workingDirectory = outside;
  await writeFile(recordPath, JSON.stringify(record, null, 2));

  const sessionsBefore = sessionCount();
  const mark = auditMark();
  const res = await post(`/api/tasks/${task.id}/start`);
  expect(res.status).toBe(409);
  expect(((await res.json()) as { reason: string }).reason).toBe(
    "task_folder_unavailable",
  );
  expect(sessionCount()).toBe(sessionsBefore);
  expect(
    auditSince(mark).some(
      (row) => row.decision === "deny" && row.reason === "task_folder_unavailable",
    ),
  ).toBe(true);

  const checks = await post(`/api/tasks/${task.id}/run-checks`);
  expect(checks.status).toBe(409);
  expect(existsSync(join(outside, "tampered.marker"))).toBe(false);
  expect(await taskStatus(task.id)).toBe("ready");
});

test("H: a task whose folder no longer exists is not started in a fallback folder", async () => {
  const folder = join(allowedRoot, "gone-h");
  await mkdir(folder);
  setRole("owner");
  const { task } = await createTaskWith({ projectRoot: folder, useWorktree: false });
  if (!task) throw new Error("no task");
  await rm(folder, { recursive: true, force: true });
  const sessionsBefore = sessionCount();
  try {
    const res = await post(`/api/tasks/${task.id}/start`);
    expect(res.status).toBe(409);
    expect(((await res.json()) as { reason: string }).reason).toBe(
      "task_folder_unavailable",
    );
    expect(sessionCount()).toBe(sessionsBefore);
  } finally {
    await killAllTerminals();
  }
  expect(await taskStatus(task.id)).toBe("ready");
});

test("H: a task whose folder is a plain file by now is not started in the folder that holds it", async () => {
  const folder = join(allowedRoot, "file-h");
  await mkdir(folder);
  setRole("owner");
  const { task } = await createTaskWith({ projectRoot: folder, useWorktree: false });
  if (!task) throw new Error("no task");
  await rm(folder, { recursive: true, force: true });
  await writeFile(folder, "a file");
  const sessionsBefore = sessionCount();
  try {
    for (const action of ["start", "run-checks"]) {
      const res = await post(`/api/tasks/${task.id}/${action}`);
      const { reason } = (await res.json()) as { reason: string };
      expect([action, res.status, reason]).toEqual([action, 409, "task_folder_unavailable"]);
    }
    expect(sessionCount()).toBe(sessionsBefore);
  } finally {
    await killAllTerminals();
    await rm(folder, { force: true });
  }
  expect(await taskStatus(task.id)).toBe("ready");
});

test("D: a denied judge makes the server run nothing (no git before the gate)", async () => {
  const repo = await createRepo("repo-d");
  setRole("owner");
  const { task } = await createTaskWith({ projectRoot: repo, useWorktree: false });
  if (!task) throw new Error("no task");
  const checks = await post(`/api/tasks/${task.id}/run-checks`);
  expect(checks.status).toBe(200);
  // git runs this program on `git status`: a marker proves git ran.
  const marker = join(workDir, "git-ran-d.marker");
  const hook = join(workDir, "git-ran-d.sh");
  await writeFile(hook, `#!/bin/sh\ntouch ${marker}\nexit 1\n`);
  await chmod(hook, 0o755);
  await startOnGitStatus(repo, hook);
  setRole("member");
  ungrantAll();
  grant("root.use");
  try {
    const res = await post(`/api/tasks/${task.id}/judge`);
    expect(res.status).toBe(403);
    expect(((await res.json()) as { reason: string }).reason).toBe(
      "missing_capability",
    );
    expect(existsSync(marker)).toBe(false);
    git(["-C", repo, "status", "--porcelain", "-b"]);
    expect(existsSync(marker)).toBe(true);
  } finally {
    ungrantAll();
    await killAllTerminals();
  }
  expect(await taskStatus(task.id)).toBe("needs-judge");
});

test("E: a member with file grants only cannot create a worktree task (git never runs)", async () => {
  const repo = await createRepo("repo-e1");
  const before = await worktreeEntries();
  setRole("member");
  ungrantAll();
  grant("root.use");
  const mark = auditMark();
  try {
    const { res } = await createTaskWith(
      { projectRoot: repo, useWorktree: true },
      403,
    );
    expect(((await res.json()) as { reason: string }).reason).toBe(
      "missing_capability",
    );
    expect(await worktreeEntries()).toEqual(before);
    expect(
      auditSince(mark).some(
        (row) =>
          row.action === "terminal.create" &&
          row.decision === "deny" &&
          row.reason === "missing_capability",
      ),
    ).toBe(true);
  } finally {
    ungrantAll();
  }
});

test("E: a member with file grants only cannot delete a worktree task (git never runs)", async () => {
  const repo = await createRepo("repo-e2");
  setRole("owner");
  const { task } = await createTaskWith({ projectRoot: repo, useWorktree: true });
  if (!task) throw new Error("no task");
  setRole("member");
  ungrantAll();
  grant("root.use");
  try {
    const res = await app.fetch(
      new Request(`http://deckterm.test/api/tasks/${task.id}`, {
        method: "DELETE",
      }),
    );
    expect(res.status).toBe(403);
    expect(((await res.json()) as { reason: string }).reason).toBe(
      "missing_capability",
    );
    expect(existsSync(task.workingDirectory)).toBe(true);
  } finally {
    ungrantAll();
  }
  setRole("owner");
  const ownerDelete = await app.fetch(
    new Request(`http://deckterm.test/api/tasks/${task.id}`, {
      method: "DELETE",
    }),
  );
  expect(ownerDelete.status).toBe(200);
  expect(existsSync(task.workingDirectory)).toBe(false);
});

test("E: a task without a worktree keeps today's rule for create and delete", async () => {
  const folder = join(allowedRoot, "plain-e3");
  await mkdir(folder);
  setRole("member");
  ungrantAll();
  grant("root.use");
  try {
    const { task } = await createTaskWith({ projectRoot: folder, useWorktree: false });
    if (!task) throw new Error("no task");
    const res = await app.fetch(
      new Request(`http://deckterm.test/api/tasks/${task.id}`, {
        method: "DELETE",
      }),
    );
    expect(res.status).toBe(200);
  } finally {
    ungrantAll();
  }
});

async function startRunningTask(): Promise<{ taskId: string; terminalId: string }> {
  const task = await createTask([{ label: "noop", command: "true" }]);
  setRole("owner");
  const res = await post(`/api/tasks/${task.id}/start`);
  expect(res.status).toBe(200);
  const body = (await res.json()) as { terminal: { id: string } };
  return { taskId: task.id, terminalId: body.terminal.id };
}

async function messageCount(taskId: string): Promise<number> {
  setRole("owner");
  setDisabled(false);
  const res = await app.fetch(
    new Request(`http://deckterm.test/api/tasks/${taskId}/messages`),
  );
  expect(res.status).toBe(200);
  return ((await res.json()) as { messages: unknown[] }).messages.length;
}

test("F: a disabled user cannot type a task message into the worker terminal", async () => {
  const { taskId } = await startRunningTask();
  setDisabled(true);
  const mark = auditMark();
  try {
    const res = await post(`/api/tasks/${taskId}/messages`, {
      to: "worker",
      body: "hello",
    });
    expect(res.status).toBe(403);
    expect(((await res.json()) as { reason: string }).reason).toBe(
      "user_disabled",
    );
    expect(
      auditSince(mark).some(
        (row) =>
          row.action === "account.refused" &&
          row.decision === "deny" &&
          row.reason === "user_disabled",
      ),
    ).toBe(true);
  } finally {
    setDisabled(false);
  }
  expect(await messageCount(taskId)).toBe(0);
  await killAllTerminals();
});

test("F: a member without terminal.write on the recorded session cannot type a task message", async () => {
  const { taskId, terminalId } = await startRunningTask();
  // A session recorded for another user: only terminal.write would let this
  // member type into it (the session owner always may).
  withDb((db) =>
    db
      .query("UPDATE terminal_sessions SET actor_user_id = 'someone-else' WHERE id = ?")
      .run(terminalId),
  );
  setRole("member");
  ungrantAll();
  const mark = auditMark();
  try {
    const res = await post(`/api/tasks/${taskId}/messages`, {
      to: "worker",
      body: "hello",
    });
    expect(res.status).toBe(403);
    expect(((await res.json()) as { reason: string }).reason).toBe(
      "missing_capability",
    );
    expect(
      auditSince(mark).some(
        (row) =>
          row.action === "terminal.write" &&
          row.decision === "deny" &&
          row.reason === "missing_capability",
      ),
    ).toBe(true);
  } finally {
    withDb((db) =>
      db
        .query("UPDATE terminal_sessions SET actor_user_id = 'anonymous' WHERE id = ?")
        .run(terminalId),
    );
  }
  expect(await messageCount(taskId)).toBe(0);
  await killAllTerminals();
});

// ---------------------------------------------------------------------------
// Round 3 (security review of the whole diff).
// ---------------------------------------------------------------------------

test("R3-1: a deleted project root never authorizes on its parent root: start, judge, run-checks and delete are refused", async () => {
  const repo = await createRepo("repo-r3-1");
  setRole("owner");
  const { task } = await createTaskWith({
    projectRoot: repo,
    useWorktree: true,
    checks: [{ label: "marker", command: "touch r3-fallback.marker" }],
  });
  if (!task) throw new Error("no task");
  await rm(repo, { recursive: true, force: true });
  // The caller holds both grants on the parent allowed root, so a fallback
  // to that root would pass the capability checks.
  setRole("member");
  ungrantAll();
  grant("terminal.create");
  grant("root.use");
  const sessionsBefore = sessionCount();
  try {
    for (const action of ["start", "run-checks"]) {
      const res = await post(`/api/tasks/${task.id}/${action}`);
      expect(res.status).toBe(409);
      expect(((await res.json()) as { reason: string }).reason).toBe(
        "task_folder_unavailable",
      );
    }
    const patched = await app.fetch(
      new Request(`http://deckterm.test/api/tasks/${task.id}`, {
        method: "PATCH",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ status: "needs-judge" }),
      }),
    );
    expect(patched.status).toBe(200);
    const judge = await post(`/api/tasks/${task.id}/judge`);
    expect(judge.status).toBe(409);
    expect(((await judge.json()) as { reason: string }).reason).toBe(
      "task_folder_unavailable",
    );
    const del = await app.fetch(
      new Request(`http://deckterm.test/api/tasks/${task.id}`, {
        method: "DELETE",
      }),
    );
    expect(del.status).toBe(409);
    expect(((await del.json()) as { reason: string }).reason).toBe(
      "task_folder_unavailable",
    );
    expect(sessionCount()).toBe(sessionsBefore);
    expect(existsSync(join(task.workingDirectory, "r3-fallback.marker"))).toBe(
      false,
    );
    expect(existsSync(task.workingDirectory)).toBe(true);
  } finally {
    ungrantAll();
    await killAllTerminals();
  }
});

test("R3-2: a record pointing at another task's or another owner's worktree is refused", async () => {
  const repo = await createRepo("repo-r3-2");
  setRole("owner");
  const first = await createTaskWith({ projectRoot: repo, useWorktree: true });
  const second = await createTaskWith({ projectRoot: repo, useWorktree: true });
  if (!first.task || !second.task) throw new Error("no task");
  const foreignOwner = join(stateDir, "worktrees", "someone-else", "theirs-12345678");
  await mkdir(foreignOwner, { recursive: true });
  const recordPath = join(second.task.taskDir, "task.json");
  const original = await readFile(recordPath, "utf8");
  const sessionsBefore = sessionCount();
  try {
    for (const target of [first.task.workingDirectory, foreignOwner]) {
      const record = JSON.parse(original);
      record.workingDirectory = target;
      await writeFile(recordPath, JSON.stringify(record, null, 2));
      const res = await post(`/api/tasks/${second.task.id}/start`);
      expect(res.status).toBe(409);
      expect(((await res.json()) as { reason: string }).reason).toBe(
        "task_folder_unavailable",
      );
      expect(sessionCount()).toBe(sessionsBefore);
    }
  } finally {
    await writeFile(recordPath, original);
    await killAllTerminals();
  }
});

test("R3-3a: a grant revoked between the first authorization and the launch leaves no terminal", async () => {
  const repo = await createRepo("repo-r3-3");
  setRole("owner");
  const { task } = await createTaskWith({ projectRoot: repo, useWorktree: false });
  if (!task) throw new Error("no task");
  const checks = await post(`/api/tasks/${task.id}/run-checks`);
  expect(checks.status).toBe(200);
  // Building the judge prompt runs `git status` after the first
  // authorization; git runs this program then, and it revokes the
  // member's terminal.create grant at exactly that moment.
  const revoke = join(workDir, "revoke-r3.ts");
  await writeFile(
    revoke,
    `import { Database } from "bun:sqlite";
const db = new Database(${JSON.stringify(join(stateDir, "deckterm.db"))});
db.query("DELETE FROM scoped_grants WHERE user_id = 'anonymous' AND capability = 'terminal.create'").run();
db.close();
`,
  );
  const hook = join(workDir, "git-ran-r3.sh");
  await writeFile(hook, `#!/bin/sh\n${process.execPath} ${revoke}\nexit 1\n`);
  await chmod(hook, 0o755);
  await startOnGitStatus(repo, hook);
  setRole("member");
  ungrantAll();
  grant("terminal.create");
  grant("root.use");
  const sessionsBefore = sessionCount();
  try {
    const res = await post(`/api/tasks/${task.id}/judge`);
    expect(res.status).toBe(403);
    expect(((await res.json()) as { reason: string }).reason).toBe(
      "missing_capability",
    );
    expect(sessionCount()).toBe(sessionsBefore);
  } finally {
    git(["-C", repo, "config", "--unset", "filter.probe.clean"]);
    ungrantAll();
    await killAllTerminals();
  }
  expect(await taskStatus(task.id)).toBe("needs-judge");
});

// ---------------------------------------------------------------------------
// Links in the worktree path, a folder gone at spawn time, and checks that
// re-verify before each command.
// ---------------------------------------------------------------------------

// Two worktree tasks of one repo; the second one's assigned folder is then
// tampered with by `tamper` and restored by `restore`.
async function expectLinkedWorktreeRefused(
  name: string,
  tamper: (paths: { first: string; second: string; ownerDir: string; outside: string }) => Promise<void>,
  restore: (paths: { first: string; second: string; ownerDir: string; outside: string }) => Promise<void>,
) {
  const repo = await createRepo(name);
  setRole("owner");
  const first = await createTaskWith({ projectRoot: repo, useWorktree: true });
  const second = await createTaskWith({
    projectRoot: repo,
    useWorktree: true,
    checks: [{ label: "marker", command: "touch r4-link.marker" }],
  });
  if (!first.task || !second.task) throw new Error("no task");
  const paths = {
    first: first.task.workingDirectory,
    second: second.task.workingDirectory,
    ownerDir: join(stateDir, "worktrees", "anonymous"),
    outside: join(workDir, `outside-${name}`),
  };
  await mkdir(paths.outside);
  const sessionsBefore = sessionCount();
  await tamper(paths);
  try {
    const mark = auditMark();
    const res = await post(`/api/tasks/${second.task.id}/start`);
    expect(res.status).toBe(409);
    expect(((await res.json()) as { reason: string }).reason).toBe(
      "task_folder_unavailable",
    );
    expect(sessionCount()).toBe(sessionsBefore);
    expect(
      auditSince(mark).some(
        (row) =>
          row.decision === "deny" && row.reason === "task_folder_unavailable",
      ),
    ).toBe(true);
    const checks = await post(`/api/tasks/${second.task.id}/run-checks`);
    expect(checks.status).toBe(409);
    expect(existsSync(join(paths.first, "r4-link.marker"))).toBe(false);
    expect(existsSync(join(paths.outside, "r4-link.marker"))).toBe(false);
  } finally {
    await restore(paths);
    await killAllTerminals();
  }
  expect(await taskStatus(second.task.id)).toBe("ready");
}

test("R4-1a: a task's worktree replaced by a link to another task's worktree is refused", async () => {
  await expectLinkedWorktreeRefused(
    "repo-r4-1a",
    async ({ first, second }) => {
      await rename(second, `${second}.moved`);
      await symlink(first, second);
    },
    async ({ second }) => {
      await rm(second, { force: true });
      await rename(`${second}.moved`, second);
    },
  );
});

test("R4-1b: a task's worktree replaced by a link to a folder outside the worktrees folder is refused", async () => {
  await expectLinkedWorktreeRefused(
    "repo-r4-1b",
    async ({ second, outside }) => {
      await rename(second, `${second}.moved`);
      await symlink(outside, second);
    },
    async ({ second }) => {
      await rm(second, { force: true });
      await rename(`${second}.moved`, second);
    },
  );
});

test("R4-1c: an owner folder that is a link is refused", async () => {
  const ownerMoved = join(workDir, "owner-r4-1c");
  await expectLinkedWorktreeRefused(
    "repo-r4-1c",
    async ({ ownerDir }) => {
      await rename(ownerDir, ownerMoved);
      await symlink(ownerMoved, ownerDir);
    },
    async ({ ownerDir }) => {
      await rm(ownerDir, { force: true });
      await rename(ownerMoved, ownerDir);
    },
  );
});

test("R4-1d: an untouched worktree still starts", async () => {
  const repo = await createRepo("repo-r4-1d");
  setRole("owner");
  const { task } = await createTaskWith({ projectRoot: repo, useWorktree: true });
  if (!task) throw new Error("no task");
  try {
    const res = await post(`/api/tasks/${task.id}/start`);
    expect(res.status).toBe(200);
    expect(
      ((await res.json()) as { terminal: { cwd: string } }).terminal.cwd,
    ).toBe(await realpath(task.workingDirectory));
  } finally {
    await killAllTerminals();
  }
});

test("R4-2: a task folder removed after the gate and before the spawn opens no terminal (never the home folder)", async () => {
  const repo = await createRepo("repo-r4-2");
  setRole("owner");
  // The judge writes its prompt file after the last authorization and right
  // before the spawn. The prompt file is replaced by a named pipe and the
  // prompt is larger than a pipe's buffer, so the server's write waits on
  // the reader below, which removes the task's folder before it reads.
  const { task } = await createTaskWith({
    projectRoot: repo,
    useWorktree: false,
    description: `Remove the folder mid-launch. ${"x".repeat(512 * 1024)}`,
  });
  if (!task) throw new Error("no task");
  const checks = await post(`/api/tasks/${task.id}/run-checks`);
  expect(checks.status).toBe(200);
  const recorded = JSON.parse(
    await readFile(join(task.taskDir, "task.json"), "utf8"),
  ) as { controlFiles: { judgePromptFile: string } };
  const promptFile = recorded.controlFiles.judgePromptFile;
  await rm(promptFile, { force: true });
  const fifo = Bun.spawnSync(["mkfifo", promptFile]);
  expect(fifo.exitCode).toBe(0);
  const reader = Bun.spawn(
    [
      "sh",
      "-c",
      'exec 3<"$2"; rm -rf "$1"; cat <&3 >/dev/null',
      "sh",
      repo,
      promptFile,
    ],
    { stdout: "ignore", stderr: "ignore" },
  );
  const liveTerminals = async () => {
    const list = await app.fetch(new Request("http://deckterm.test/api/terminals"));
    const items = (await list.json()) as
      | Array<{ id: string }>
      | { terminals?: Array<{ id: string }> };
    return (Array.isArray(items) ? items : items.terminals || []).length;
  };
  const terminalsBefore = await liveTerminals();
  const sessionsBefore = sessionCount();
  const mark = auditMark();
  try {
    const res = await post(`/api/tasks/${task.id}/judge`);
    expect(res.status).toBe(409);
    expect(((await res.json()) as { reason: string }).reason).toBe(
      "task_folder_unavailable",
    );
    expect(sessionCount()).toBe(sessionsBefore);
    const denies = auditSince(mark).filter((row) => row.decision === "deny");
    expect(denies).toEqual([
      {
        action: "task.judge",
        resource_type: "task",
        resource_id: task.id,
        decision: "deny",
        reason: "task_folder_unavailable",
      },
    ]);
    expect(await liveTerminals()).toBe(terminalsBefore);
  } finally {
    reader.kill();
    await reader.exited;
    await rm(promptFile, { force: true });
    await killAllTerminals();
  }
  expect(existsSync(repo)).toBe(false);
  expect(await taskStatus(task.id)).toBe("needs-judge");
});

test("R4-3: checks stop when the folder is swapped between two commands", async () => {
  const repo = await createRepo("repo-r4-3");
  const elsewhere = join(workDir, "elsewhere-r4-3");
  await mkdir(elsewhere);
  setRole("owner");
  const { task } = await createTaskWith({
    projectRoot: repo,
    useWorktree: false,
    checks: [
      {
        label: "swap",
        command: `mv ${JSON.stringify(repo)} ${JSON.stringify(`${repo}.moved`)} && ln -s ${JSON.stringify(elsewhere)} ${JSON.stringify(repo)}`,
      },
      { label: "marker", command: "touch r4-swap.marker" },
    ],
  });
  if (!task) throw new Error("no task");
  try {
    const res = await post(`/api/tasks/${task.id}/run-checks`);
    expect(res.status).toBe(200);
    const body = (await res.json()) as {
      status: string;
      lastCheckRun: { success: boolean; results: Array<{ exitCode: number; stderr: string }> };
    };
    expect(body.status).toBe("needs-user");
    expect(body.lastCheckRun.success).toBe(false);
    expect(body.lastCheckRun.results.map((r) => r.exitCode)).toEqual([0, 126]);
    expect(body.lastCheckRun.results[1]?.stderr).toBe(
      "Not run: the task's folder changed while the checks were running",
    );
    expect(existsSync(join(elsewhere, "r4-swap.marker"))).toBe(false);
    expect(existsSync(join(`${repo}.moved`, "r4-swap.marker"))).toBe(false);
  } finally {
    await rm(repo, { force: true });
    await rename(`${repo}.moved`, repo).catch(() => {});
  }
});

test("R4-4: checks stop when access is withdrawn between two commands, with one deny row", async () => {
  const repo = await createRepo("repo-r4-4");
  const revoke = join(workDir, "revoke-r4.ts");
  await writeFile(
    revoke,
    `import { Database } from "bun:sqlite";
const db = new Database(${JSON.stringify(join(stateDir, "deckterm.db"))});
db.query("DELETE FROM scoped_grants WHERE user_id = 'anonymous' AND capability = 'terminal.create'").run();
db.close();
`,
  );
  setRole("owner");
  const { task } = await createTaskWith({
    projectRoot: repo,
    useWorktree: false,
    checks: [
      { label: "revoke", command: `${process.execPath} ${revoke}` },
      { label: "marker", command: "touch r4-withdrawn.marker" },
    ],
  });
  if (!task) throw new Error("no task");
  setRole("member");
  ungrantAll();
  grant("terminal.create");
  grant("root.use");
  const mark = auditMark();
  try {
    const res = await post(`/api/tasks/${task.id}/run-checks`);
    expect(res.status).toBe(200);
    const body = (await res.json()) as {
      status: string;
      lastCheckRun: { success: boolean; results: Array<{ exitCode: number; stderr: string }> };
    };
    expect(body.status).toBe("needs-user");
    expect(body.lastCheckRun.results.map((r) => r.exitCode)).toEqual([0, 126]);
    expect(body.lastCheckRun.results[1]?.stderr).toBe(
      "Not run: access to this folder was withdrawn while the checks were running",
    );
    expect(existsSync(join(repo, "r4-withdrawn.marker"))).toBe(false);
    const denies = auditSince(mark).filter((row) => row.decision === "deny");
    expect(denies).toEqual([
      {
        action: "task.run-checks",
        resource_type: "task",
        resource_id: task.id,
        decision: "deny",
        reason: "missing_capability",
      },
    ]);
  } finally {
    ungrantAll();
  }
});

test("R4-5: deleting a task whose record names another task's worktree leaves that worktree alone", async () => {
  const repo = await createRepo("repo-r4-5");
  setRole("owner");
  const first = await createTaskWith({ projectRoot: repo, useWorktree: true });
  const second = await createTaskWith({ projectRoot: repo, useWorktree: true });
  if (!first.task || !second.task) throw new Error("no task");
  const recordPath = join(second.task.taskDir, "task.json");
  const record = JSON.parse(await readFile(recordPath, "utf8"));
  record.workingDirectory = first.task.workingDirectory;
  await writeFile(recordPath, JSON.stringify(record, null, 2));
  try {
    const del = await app.fetch(
      new Request(`http://deckterm.test/api/tasks/${second.task.id}`, {
        method: "DELETE",
      }),
    );
    expect(del.status).toBe(200);
    expect(existsSync(first.task.workingDirectory)).toBe(true);
    expect(existsSync(second.task.workingDirectory)).toBe(true);
    expect(existsSync(second.task.taskDir)).toBe(false);
    const gone = await app.fetch(
      new Request(`http://deckterm.test/api/tasks/${second.task.id}`),
    );
    expect(gone.status).toBe(404);
    expect(await taskStatus(first.task.id)).toBe("ready");
  } finally {
    await killAllTerminals();
  }
});

// -- Tasks freeze (audit 2026-12-11, R13, F7) ---------------------------------
// A check run can take minutes (each check up to 120 s). A client that sends
// "Prefer: respond-async" gets 202 with the claimed task as soon as the run is
// claimed; the result then shows in the task list. Without the header the
// answer is unchanged (200 after the checks, the tests above).

async function postPreferAsync(path: string): Promise<Response> {
  return app.fetch(
    new Request(`http://deckterm.test${path}`, {
      method: "POST",
      headers: { "content-type": "application/json", prefer: "respond-async" },
    }),
  );
}

async function waitForTaskStatus(id: string, status: string): Promise<void> {
  for (let i = 0; i < 200; i += 1) {
    if ((await taskStatus(id)) === status) return;
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
  expect(await taskStatus(id)).toBe(status);
}

test("F7: with Prefer: respond-async, run-checks answers 202 with the claimed task while the checks still run", async () => {
  const release = join(workDir, "f7-release");
  const task = await createTask([
    {
      label: "wait",
      command: `while [ ! -e ${JSON.stringify(release)} ]; do sleep 0.05; done; echo f7-done`,
    },
  ]);
  const mark = auditMark();
  const res = await postPreferAsync(`/api/tasks/${task.id}/run-checks`);
  expect(res.status).toBe(202);
  expect(res.headers.get("preference-applied")).toBe("respond-async");
  const body = (await res.json()) as { id: string; status: string; lastCheckRun?: unknown };
  expect(body.id).toBe(task.id);
  expect(body.status).toBe("checks-running");
  expect(body.lastCheckRun ?? null).toBeNull();
  expect(
    auditSince(mark).some(
      (row) =>
        row.action === "task.run-checks" &&
        row.decision === "allow" &&
        row.resource_id === task.id,
    ),
  ).toBe(true);
  // The check is still waiting; the list shows the run as running.
  expect(await taskStatus(task.id)).toBe("checks-running");
  await writeFile(release, "");
  await waitForTaskStatus(task.id, "needs-judge");
  const done = await app.fetch(new Request(`http://deckterm.test/api/tasks/${task.id}`));
  const record = (await done.json()) as {
    lastCheckRun: { success: boolean; results: Array<{ stdout: string }> };
  };
  expect(record.lastCheckRun.success).toBe(true);
  expect(record.lastCheckRun.results[0]?.stdout).toContain("f7-done");
});

test("F7: a refusal before the claim still answers at once with the refusal, also with Prefer: respond-async", async () => {
  const release = join(workDir, "f7-release-busy");
  const task = await createTask([
    { label: "wait", command: `while [ ! -e ${JSON.stringify(release)} ]; do sleep 0.05; done` },
  ]);
  const first = await postPreferAsync(`/api/tasks/${task.id}/run-checks`);
  expect(first.status).toBe(202);
  const second = await postPreferAsync(`/api/tasks/${task.id}/run-checks`);
  expect(second.status).toBe(409);
  expect(second.headers.get("preference-applied")).toBeNull();
  await writeFile(release, "");
  await waitForTaskStatus(task.id, "needs-judge");
});

test("F7: access withdrawn during an accepted (202) run stops the later checks and writes the one deny row", async () => {
  const repo = await createRepo("repo-f7-withdrawn");
  const revoke = join(workDir, "revoke-f7.ts");
  await writeFile(
    revoke,
    `import { Database } from "bun:sqlite";
const db = new Database(${JSON.stringify(join(stateDir, "deckterm.db"))});
db.query("DELETE FROM scoped_grants WHERE user_id = 'anonymous' AND capability = 'terminal.create'").run();
db.close();
`,
  );
  setRole("owner");
  const { task } = await createTaskWith({
    projectRoot: repo,
    useWorktree: false,
    checks: [
      { label: "revoke", command: `${process.execPath} ${revoke}` },
      { label: "marker", command: "touch f7-withdrawn.marker" },
    ],
  });
  if (!task) throw new Error("no task");
  setRole("member");
  ungrantAll();
  grant("terminal.create");
  grant("root.use");
  const mark = auditMark();
  try {
    const res = await postPreferAsync(`/api/tasks/${task.id}/run-checks`);
    expect(res.status).toBe(202);
    expect(((await res.json()) as { status: string }).status).toBe("checks-running");
    // Only read the database while the run goes on: the run itself re-checks
    // this member's grants, and the revoke script writes the same database.
    for (let i = 0; i < 250; i += 1) {
      if (auditSince(mark).some((row) => row.decision === "deny")) break;
      await new Promise((resolve) => setTimeout(resolve, 20));
    }
    await new Promise((resolve) => setTimeout(resolve, 100));
    expect(existsSync(join(repo, "f7-withdrawn.marker"))).toBe(false);
    const denies = auditSince(mark).filter((row) => row.decision === "deny");
    expect(denies).toEqual([
      {
        action: "task.run-checks",
        resource_type: "task",
        resource_id: task.id,
        decision: "deny",
        reason: "missing_capability",
      },
    ]);
  } finally {
    ungrantAll();
  }
  expect(await taskStatus(task.id)).toBe("needs-user");
});
