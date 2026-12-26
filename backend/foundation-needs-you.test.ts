import { ApiRequest as Request } from "./test-support/api-request";
import { afterAll, beforeAll, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { chmod, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  grantScopedCapability,
  revokeScopedCapability,
  setUserDisabled,
  setUserRole,
} from "./services/foundation-state";

// POST /api/terminals/:id/needs-you, the answer to a "needs you" card
// (docs/plans/2026-12-12-needs-you-card-design.md, section 5): authorised
// exactly like typing into the terminal (terminal.write with its audit row),
// rate limited, and every outcome audited as terminal.answer.
//
// Foundation state is a module-level singleton in server.ts, so this file runs
// as its own chained `bun test` invocation. The one HTTP actor is the
// legacy_dev "anonymous" user, bootstrapped as owner; its role, grants and
// disabled flag are toggled in the DB. TMUX_BACKEND is off (raw PTY) and
// SHELL is a stub that swallows its input: a raw terminal has no tmux pane
// to capture, so an allowed answer ends at "screen_unreadable" with nothing
// written. The screen check itself is covered by needs-you-answer.test.ts.

let stateDir: string;
let workDir: string;
let allowedRoot: string;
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
const FINGERPRINT = "0123456789abcdef0123456789abcdef";

function withDb<T>(fn: (db: Database) => T): T {
  const db = new Database(join(stateDir, "deckterm.db"));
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
  resource_id: string | null;
  decision: string;
  reason: string | null;
};

function auditSince(mark: number): AuditRow[] {
  return withDb(
    (db) =>
      db
        .query(
          "SELECT action, resource_id, decision, reason FROM audit_events WHERE rowid > ? ORDER BY rowid",
        )
        .all(mark) as AuditRow[],
  );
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

async function createTerminal(): Promise<string> {
  setRole("owner");
  setDisabled(false);
  const res = await post("/api/terminals", { cwd: allowedRoot, cols: 80, rows: 24 });
  expect(res.status).toBe(200);
  return ((await res.json()) as { id: string }).id;
}

async function killAllTerminals() {
  setRole("owner");
  setDisabled(false);
  const res = await app.fetch(new Request("http://deckterm.test/api/terminals"));
  if (!res.ok) return;
  const items = (await res.json()) as Array<{ id: string }>;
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
  workDir = await mkdtemp(join(tmpdir(), "dk-needsyou-"));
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

test("someone without the right to type is refused and audited", async () => {
  const id = await createTerminal();
  // A terminal of no person, seen by a member who may watch but not type.
  withDb((db) => {
    db.query("UPDATE terminal_sessions SET actor_user_id = NULL WHERE id = ?").run(id);
    grantScopedCapability(db, {
      userId: "anonymous",
      capability: "terminal.attach",
      resourceType: "terminal",
      resourceId: id,
    });
  });
  setRole("member");
  const mark = auditMark();
  try {
    const res = await post(`/api/terminals/${id}/needs-you`, {
      choice: "1",
      fingerprint: FINGERPRINT,
    });
    expect(res.status).toBe(403);
    const body = (await res.json()) as { reason: string; capability: string };
    expect(body.reason).toBe("missing_capability");
    expect(body.capability).toBe("terminal.write");
    const rows = auditSince(mark);
    expect(rows).toContainEqual({
      action: "terminal.write",
      resource_id: id,
      decision: "deny",
      reason: "missing_capability",
    });
    // Refused before anything else: no answer was looked at.
    expect(rows.some((row) => row.action === "terminal.answer")).toBe(false);
  } finally {
    ungrantAll();
    setRole("owner");
  }
});

test("a disabled person is refused", async () => {
  const id = await createTerminal();
  setDisabled(true);
  const mark = auditMark();
  try {
    const res = await post(`/api/terminals/${id}/needs-you`, {
      choice: "1",
      fingerprint: FINGERPRINT,
    });
    expect(res.status).toBe(403);
    expect(((await res.json()) as { reason: string }).reason).toBe("user_disabled");
    expect(auditSince(mark)).toContainEqual({
      action: "account.refused",
      resource_id: "POST /api/terminals/:id/needs-you",
      decision: "deny",
      reason: "user_disabled",
    });
  } finally {
    setDisabled(false);
  }
});

test("allowed, but no question on screen: nothing written, the outcome audited", async () => {
  const id = await createTerminal();
  const mark = auditMark();
  const res = await post(`/api/terminals/${id}/needs-you`, {
    choice: "1",
    fingerprint: FINGERPRINT,
  });
  expect(res.status).toBe(503);
  const body = (await res.json()) as { reason: string; needsYou: unknown };
  expect(body.reason).toBe("screen_unreadable");
  expect(body.needsYou).toBeNull();
  const rows = auditSince(mark);
  expect(rows).toContainEqual({
    action: "terminal.write",
    resource_id: id,
    decision: "allow",
    reason: "owner",
  });
  expect(rows).toContainEqual({
    action: "terminal.answer",
    resource_id: id,
    decision: "deny",
    reason: "screen_unreadable",
  });
});

test("a body that is not one choice and a fingerprint is refused", async () => {
  const id = await createTerminal();
  for (const body of [
    { choice: "1\r", fingerprint: FINGERPRINT },
    { choice: "enter", fingerprint: FINGERPRINT },
    { choice: "1" },
    {},
  ]) {
    const res = await post(`/api/terminals/${id}/needs-you`, body);
    expect(res.status).toBe(400);
    expect(((await res.json()) as { reason: string }).reason).toBe("invalid_answer");
  }
});

test("an unknown terminal is not found", async () => {
  const res = await post("/api/terminals/no-such-terminal/needs-you", {
    choice: "1",
    fingerprint: FINGERPRINT,
  });
  expect(res.status).toBe(404);
});

test("the terminal list carries no card while no agent waits", async () => {
  const id = await createTerminal();
  const res = await app.fetch(new Request("http://deckterm.test/api/terminals"));
  const rows = (await res.json()) as Array<{ id: string; needsYou?: unknown }>;
  const row = rows.find((r) => r.id === id);
  expect(row).toBeDefined();
  expect(row?.needsYou).toBeNull();
});

test("answers are rate limited per person, and the refusal is audited", async () => {
  const id = await createTerminal();
  const mark = auditMark();
  let limited: Response | null = null;
  for (let i = 0; i < 12 && !limited; i++) {
    const res = await post(`/api/terminals/${id}/needs-you`, {
      choice: "2",
      fingerprint: FINGERPRINT,
    });
    if (res.status === 429) limited = res;
  }
  expect(limited).not.toBeNull();
  expect(((await limited!.json()) as { message: string }).message).toContain("Wait a moment");
  expect(auditSince(mark)).toContainEqual({
    action: "terminal.answer",
    resource_id: id,
    decision: "deny",
    reason: "rate_limited",
  });
});
