import { ApiRequest as Request } from "./test-support/api-request";
import { afterAll, beforeAll, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { chmod, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  bootstrapFirstAdmin,
  createInvitedUser,
  grantScopedCapability,
  initializeFoundationState,
} from "./services/foundation-state";

// Round 2, operator decision B (audit 2026-12-11): task records are keyed by
// the raw actor id, terminals by the canonical users.id. Until tasks are
// re-keyed, start, judge, run-checks and messages refuse (409
// tasks_identity_mismatch) when the two differ, before any side effect.
//
// A different admin is bootstrapped, then the legacy_dev "anonymous" actor is
// invited as a member (users.id user_<hex>), so its canonical id differs from
// the id the task routes key on ("anonymous"). Foundation state is a
// module-level singleton in server.ts, so this file runs as its own chained
// `bun test` invocation.

let workDir: string;
let stateDir: string;
let allowedRoot: string;
let app: { fetch: (req: Request) => Response | Promise<Response> };
let invitedId: string;

const MISMATCH_MESSAGE =
  "Tasks are available only to the account that set up this server for now.";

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

function withDb<T>(fn: (db: Database) => T): T {
  const db = new Database(join(stateDir, "deckterm.db"));
  try {
    return fn(db);
  } finally {
    db.close();
  }
}

function auditMark(): number {
  return withDb(
    (db) =>
      (db.query("SELECT COALESCE(MAX(rowid), 0) AS m FROM audit_events").get() as {
        m: number;
      }).m,
  );
}

function mismatchDenials(mark: number): number {
  return withDb(
    (db) =>
      (db
        .query(
          "SELECT COUNT(*) AS n FROM audit_events WHERE rowid > ? AND decision = 'deny' AND reason = 'tasks_identity_mismatch'",
        )
        .get(mark) as { n: number }).n,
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

async function send(path: string, method = "POST", body?: unknown) {
  return app.fetch(
    new Request(`http://deckterm.test${path}`, {
      method,
      headers: { "content-type": "application/json" },
      body: body === undefined ? undefined : JSON.stringify(body),
    }),
  );
}

async function expectMismatch(res: Response, mark: number) {
  expect(res.status).toBe(409);
  const body = (await res.json()) as { reason: string; error: string };
  expect(body.reason).toBe("tasks_identity_mismatch");
  expect(body.error).toBe(MISMATCH_MESSAGE);
  expect(mismatchDenials(mark)).toBe(1);
}

async function createTask(checks: Array<{ label: string; command: string }>) {
  const res = await send("/api/tasks", "POST", {
    title: "Identity task",
    description: "Exercise the identity refusal.",
    projectRoot: allowedRoot,
    workerProvider: "claude",
    judgeProvider: "claude",
    useWorktree: false,
    checks,
  });
  expect(res.status).toBe(200);
  return (await res.json()) as { id: string; status: string; ownerId: string };
}

beforeAll(async () => {
  for (const key of PRESERVED_ENV) previousEnv[key] = process.env[key];
  workDir = await mkdtemp(join(tmpdir(), "dk-taskid-"));
  stateDir = join(workDir, "state");
  allowedRoot = join(workDir, "root");
  await mkdir(allowedRoot);
  const stubShell = join(workDir, "stub-shell");
  await writeFile(stubShell, "#!/bin/sh\nexec cat >/dev/null\n");
  await chmod(stubShell, 0o755);

  process.env.DECKTERM_STATE_DIR = stateDir;
  process.env.ALLOWED_FILE_ROOTS = allowedRoot;
  delete process.env.CF_ACCESS_TEAM_NAME;
  process.env.CF_ACCESS_REQUIRED = "0";
  delete process.env.CF_ACCESS_AUD;
  delete process.env.DECKTERM_BOOTSTRAP_ADMIN_EMAIL;
  delete process.env.DECKTERM_PUBLISH_MODE;
  delete process.env.DECKTERM_LEGACY_NO_BOOTSTRAP; // non-bypass: real authz
  delete process.env.DECKTERM_OS_ISOLATION;
  process.env.DECKTERM_RUNTIME_ENV = "development";
  process.env.TMUX_BACKEND = "0";
  process.env.SHELL = stubShell;

  const state = await initializeFoundationState({
    stateDir,
    allowedFileRoots: [allowedRoot],
    env: {},
  });
  const token = (await readFile(join(stateDir, "bootstrap-token"), "utf8")).trim();
  const bootstrapped = await bootstrapFirstAdmin({
    state,
    stateDir,
    actorUserId: "admin@example.com",
    actorEmail: "admin@example.com",
    token,
    authIdentity: {
      provider: "cloudflare_access",
      providerSubject: "admin@example.com",
    },
    env: {},
  });
  if (!bootstrapped.ok) throw new Error(`bootstrap failed: ${bootstrapped.error}`);
  // The legacy_dev actor's identity triple is (legacy, "", anonymous).
  invitedId = createInvitedUser(state.db, {
    provider: "legacy",
    issuer: "",
    subject: "anonymous",
    role: "member",
  }).user.id;
  const rootId = (
    state.db
      .query("SELECT id FROM project_roots WHERE path = ?")
      .get(allowedRoot) as { id: string }
  ).id;
  for (const capability of ["terminal.create", "root.use"] as const) {
    grantScopedCapability(state.db, {
      userId: invitedId,
      capability,
      resourceType: "root",
      resourceId: rootId,
    });
  }
  state.db.close();

  const { createWebApp } = await import("./server");
  app = createWebApp();
});

afterAll(async () => {
  await rm(workDir, { recursive: true, force: true });
  for (const key of PRESERVED_ENV) {
    if (previousEnv[key] === undefined) delete process.env[key];
    else process.env[key] = previousEnv[key];
  }
});

test("an invited member's task actions are refused with tasks_identity_mismatch", async () => {
  expect(invitedId).not.toBe("anonymous");
  const marker = join(allowedRoot, "identity.marker");
  const task = await createTask([{ label: "marker", command: `touch ${marker}` }]);
  expect(task.ownerId).toBe("anonymous");
  const sessionsBefore = sessionCount();

  let mark = auditMark();
  await expectMismatch(await send(`/api/tasks/${task.id}/start`), mark);
  expect(sessionCount()).toBe(sessionsBefore);

  mark = auditMark();
  await expectMismatch(await send(`/api/tasks/${task.id}/run-checks`), mark);
  expect(existsSync(marker)).toBe(false);

  const patched = await send(`/api/tasks/${task.id}`, "PATCH", {
    status: "needs-judge",
  });
  expect(patched.status).toBe(200);
  mark = auditMark();
  await expectMismatch(await send(`/api/tasks/${task.id}/judge`), mark);
  expect(sessionCount()).toBe(sessionsBefore);

  mark = auditMark();
  await expectMismatch(
    await send(`/api/tasks/${task.id}/messages`, "POST", {
      to: "worker",
      body: "hello",
    }),
    mark,
  );
  const list = await send(`/api/tasks/${task.id}/messages`, "GET");
  expect(((await list.json()) as { messages: unknown[] }).messages).toHaveLength(0);

  const fresh = await send(`/api/tasks/${task.id}`, "GET");
  expect(((await fresh.json()) as { status: string }).status).toBe("needs-judge");
});

test("under the legacy bypass the ids are equal and start still works", async () => {
  process.env.DECKTERM_LEGACY_NO_BOOTSTRAP = "1";
  try {
    const task = await createTask([{ label: "noop", command: "true" }]);
    const res = await send(`/api/tasks/${task.id}/start`);
    expect(res.status).toBe(200);
    const body = (await res.json()) as {
      task: { status: string };
      terminal: { id: string };
    };
    expect(body.task.status).toBe("worker-running");
    await send(`/api/terminals/${body.terminal.id}`, "DELETE");
  } finally {
    delete process.env.DECKTERM_LEGACY_NO_BOOTSTRAP;
  }
});
