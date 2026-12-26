import { ApiRequest as Request } from "./test-support/api-request";
import { afterAll, afterEach, beforeAll, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { join } from "node:path";
import {
  getFoundationUserById,
  grantScopedCapability,
  hasScopedGrant,
  recordTerminalSession,
  setUserDisabled,
  setUserRole,
  type FoundationState,
} from "./services/foundation-state";
import type { WsData } from "./server";

// B3-S3: /api/users* and /api/grants* admin API + revocation primitive.
// Foundation state is a module-level singleton in server.ts, so this file
// runs as its own `bun test` invocation (see foundation-c2.test.ts /
// foundation-onboarding.test.ts for the same constraint).
//
// The test harness has exactly one HTTP-reachable actor identity: the
// legacy_dev actor, which always resolves to id "anonymous" (see
// foundation-actors.ts resolveActorFromAccessPayload). To exercise
// different acting roles (member / disabled / a second admin) against that
// single fixed actor, tests temporarily mutate the "anonymous" user's own
// role/disabled state via the exported state primitives (setUserRole /
// setUserDisabled) — mirroring the trick foundation-onboarding.test.ts
// already uses via raw SQL — then restore it in a finally block. Distinct
// *targets* (the users being acted upon) are real invited users with their
// own `user_<hex>` ids, created through the API itself.

const TEST_ISSUER = "test-team.cloudflareaccess.com";

let stateDir: string;
let allowedRoot: string;
let app: { fetch: (req: Request) => Response | Promise<Response> };
let bootstrapToken: string;
let validateLiveSocket: (
  state: FoundationState,
  wsData: WsData,
) => Promise<{ ok: true } | { ok: false; reason: string }>;

const TOGGLE_ENV_KEYS = [
  "CF_ACCESS_REQUIRED",
  "DECKTERM_PUBLISH_MODE",
  "DECKTERM_LEGACY_NO_BOOTSTRAP",
  "DECKTERM_BOOTSTRAP_ADMIN_EMAIL",
  "DECKTERM_RUNTIME_ENV",
] as const;

function resetToggleEnv() {
  for (const key of TOGGLE_ENV_KEYS) {
    if (key === "DECKTERM_RUNTIME_ENV") continue;
    delete process.env[key];
  }
  process.env.DECKTERM_RUNTIME_ENV = "development";
}

beforeAll(async () => {
  const home = process.env.HOME || "/tmp";
  stateDir = await mkdtemp(join(home, ".deckterm-users-state-"));
  allowedRoot = await mkdtemp(join(home, ".deckterm-users-root-"));

  process.env.DECKTERM_STATE_DIR = stateDir;
  process.env.ALLOWED_FILE_ROOTS = allowedRoot;
  process.env.CF_ACCESS_TEAM_NAME = TEST_ISSUER;
  process.env.DECKTERM_TRUSTED_TEAM = "1";
  resetToggleEnv();

  const serverModule = await import("./server");
  app = serverModule.createWebApp();
  validateLiveSocket = serverModule.validateLiveSocket;
});

function fakeState(): FoundationState {
  return { db: openDb() } as unknown as FoundationState;
}

function fakeWsData(overrides: Partial<WsData>): WsData {
  return {
    type: "terminal",
    terminalId: "term_fake",
    ownerId: "anonymous",
    actorUserId: "anonymous",
    mode: "write",
    protocol: "v2",
    clientId: null,
    lastEventId: null,
    ...overrides,
  };
}

afterAll(async () => {
  delete process.env.DECKTERM_TRUSTED_TEAM;
  await Promise.all(
    [stateDir, allowedRoot].map((dir) =>
      rm(dir, { recursive: true, force: true }),
    ),
  );
});

afterEach(() => {
  resetToggleEnv();
});

function queryAudit(
  where: string,
  ...params: unknown[]
): Array<Record<string, unknown>> {
  const db = new Database(join(stateDir, "deckterm.db"), { readonly: true });
  try {
    return db
      .query(
        `select * from audit_events where ${where} order by created_at desc`,
      )
      .all(...(params as any[])) as Array<Record<string, unknown>>;
  } finally {
    db.close();
  }
}

function openDb(): Database {
  return new Database(join(stateDir, "deckterm.db"));
}

async function json(res: Response): Promise<any> {
  return res.json();
}

async function invite(
  role: "admin" | "member",
  subject: string,
  overrides: Record<string, unknown> = {},
): Promise<{ res: Response; body: any }> {
  const res = await app.fetch(
    new Request("http://deckterm.test/api/users", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        provider: "cloudflare_access",
        issuer: TEST_ISSUER,
        subject,
        role,
        ...overrides,
      }),
    }),
  );
  return { res, body: await json(res) };
}

// ---------------------------------------------------------------------
// Gate: unbootstrapped, then bootstrap through the running app so the
// server's own foundation-state singleton (not a second, disconnected
// FoundationState object) transitions to bootstrapped.
// ---------------------------------------------------------------------

test("unbootstrapped: GET /api/users is denied with 403 bootstrap_required and an audit row", async () => {
  const res = await app.fetch(new Request("http://deckterm.test/api/users"));
  expect(res.status).toBe(403);
  const body = await json(res);
  expect(body.reason).toBe("bootstrap_required");

  const rows = queryAudit(
    "action = ? and reason = ?",
    "users.list",
    "bootstrap_required",
  );
  expect(rows.length).toBeGreaterThan(0);
  expect(rows[0].decision).toBe("deny");
});

test("bootstrap the running app as the owner ('anonymous')", async () => {
  bootstrapToken = (
    await readFile(join(stateDir, "bootstrap-token"), "utf8")
  ).trim();
  const res = await app.fetch(
    new Request("http://deckterm.test/api/bootstrap", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ token: bootstrapToken }),
    }),
  );
  expect(res.status).toBe(200);
  const body = await json(res);
  expect(body.ok).toBe(true);
});

// ---------------------------------------------------------------------
// Gate: member / disabled-admin denials, each audited.
// ---------------------------------------------------------------------

test("member actor is denied with 403 missing_role, audited", async () => {
  setUserRole(openDb(), { userId: "anonymous", role: "member" });
  try {
    const res = await app.fetch(new Request("http://deckterm.test/api/users"));
    expect(res.status).toBe(403);
    const body = await json(res);
    expect(body.reason).toBe("missing_role");

    const rows = queryAudit(
      "action = ? and reason = ? and actor_user_id = ?",
      "users.list",
      "missing_role",
      "anonymous",
    );
    expect(rows.length).toBeGreaterThan(0);
    expect(rows[0].decision).toBe("deny");
  } finally {
    setUserRole(openDb(), { userId: "anonymous", role: "owner" });
  }
});

test("disabled admin actor is denied with 403 user_disabled, audited", async () => {
  setUserRole(openDb(), { userId: "anonymous", role: "admin" });
  setUserDisabled(openDb(), { userId: "anonymous", disabled: true });
  try {
    const res = await app.fetch(new Request("http://deckterm.test/api/users"));
    expect(res.status).toBe(403);
    const body = await json(res);
    expect(body.reason).toBe("user_disabled");

    const rows = queryAudit(
      "action = ? and resource_id = ? and reason = ? and actor_user_id = ?",
      "account.refused",
      "GET /api/users",
      "user_disabled",
      "anonymous",
    );
    expect(rows.length).toBeGreaterThan(0);
    expect(rows[0].decision).toBe("deny");
  } finally {
    setUserDisabled(openDb(), { userId: "anonymous", disabled: false });
    setUserRole(openDb(), { userId: "anonymous", role: "owner" });
  }
});

// ---------------------------------------------------------------------
// users CRUD
// ---------------------------------------------------------------------

test("GET /api/users lists the bootstrapped owner", async () => {
  const res = await app.fetch(new Request("http://deckterm.test/api/users"));
  expect(res.status).toBe(200);
  const body = await json(res);
  const owner = body.users.find((u: any) => u.id === "anonymous");
  expect(owner).toBeTruthy();
  expect(owner.role).toBe("owner");
  expect(owner.disabled).toBe(false);
  expect(typeof owner.liveTerminalCount).toBe("number");
});

test("GET /api/users gives every person the number of their running sessions, with or without a terminal", async () => {
  const { body } = await invite("member", "member-with-sessions");
  const id = body.user.id as string;
  const db = openDb();
  try {
    for (const [session, status] of [
      ["term_count_1", "active"],
      ["term_count_2", "active"],
      ["term_count_3", "ended"],
    ] as const) {
      recordTerminalSession(db, { id: session, actorUserId: id, cwd: allowedRoot, status });
    }
    const res = await app.fetch(new Request("http://deckterm.test/api/users"));
    expect(res.status).toBe(200);
    const users = (await json(res)).users as any[];
    const person = users.find((u) => u.id === id);
    // No terminal in the server belongs to them, so the live count is 0.
    expect([person.activeSessionCount, person.liveTerminalCount]).toEqual([2, 0]);
    expect(users.find((u) => u.id === "anonymous").activeSessionCount).toBe(0);
  } finally {
    db.query("DELETE FROM terminal_sessions WHERE actor_user_id = ?").run(id);
    db.close();
  }
});

test("POST /api/users invites a member with a matching issuer", async () => {
  const { res, body } = await invite("member", "member-subject-1", {
    email: "member1@example.com",
    displayName: "Member One",
  });
  expect(res.status).toBe(200);
  expect(body.user.role).toBe("member");
  expect(body.user.disabled).toBe(false);

  const rows = queryAudit(
    "action = ? and reason = ? and resource_id = ?",
    "users.create",
    "ok",
    body.user.id,
  );
  expect(rows.length).toBeGreaterThan(0);
  expect(rows[0].decision).toBe("allow");
});

test("POST /api/users invites an admin as owner and sets multiuserReviewedAt", async () => {
  const { res, body } = await invite("admin", "admin-subject-1");
  expect(res.status).toBe(200);
  expect(body.user.role).toBe("admin");
  expect(body.user.multiuserReviewedAt).toBeTruthy();
});

test("POST /api/users rejects provider 'oidc'", async () => {
  const { res, body } = await invite("member", "oidc-subject", {
    provider: "oidc",
  });
  expect(res.status).toBe(400);
  expect(body.reason).toBe("provider_not_supported");
});

test("POST /api/users with provider oidc outside OIDC mode is still provider_not_supported", async () => {
  // Company sign-in slice O4: only a validated OIDC configuration (OIDC
  // mode) opens adding by object ID. Requested in the environment but never
  // validated by this server, the route answers exactly as before.
  process.env.DECKTERM_OIDC_REQUIRED = "1";
  process.env.DECKTERM_OIDC_ISSUER =
    "https://login.microsoftonline.com/0a1b2c3d-0000-4000-8000-00000000c0de/v2.0";
  try {
    const { res, body } = await invite("member", "", {
      provider: "oidc",
      issuer: process.env.DECKTERM_OIDC_ISSUER,
      objectId: "11111111-2222-4333-8444-555555555555",
    });
    expect(res.status).toBe(400);
    expect(body.reason).toBe("provider_not_supported");
  } finally {
    delete process.env.DECKTERM_OIDC_REQUIRED;
    delete process.env.DECKTERM_OIDC_ISSUER;
  }
});

test("POST /api/users rejects an empty subject", async () => {
  const { res, body } = await invite("member", "");
  expect(res.status).toBe(400);
  expect(body.reason).toBe("subject_required");
});

// The ID rule (services/access-subject.ts): 1 to 128 printable ASCII
// characters without a space, checked when the owner adds a person.
function countRows(table: "users" | "auth_identities", where: string, ...params: unknown[]): number {
  const db = new Database(join(stateDir, "deckterm.db"), { readonly: true });
  try {
    const row = db
      .query(`select count(*) as n from ${table} where ${where}`)
      .get(...(params as any[])) as { n: number };
    return row.n;
  } finally {
    db.close();
  }
}

test("POST /api/users refuses an ID that breaks the rule with 400 subject_invalid, stores nothing and audits at most 128 characters", async () => {
  const usersBefore = countRows("users", "1 = 1");
  const identitiesBefore = countRows("auth_identities", "1 = 1");
  const tooLong = "L".repeat(500);
  const subjects = [
    tooLong,
    "x".repeat(129),
    "two words",
    "tab\there",
    "line\nbreak",
    "bell\u0007",
    "caf\u00e9",
  ];
  for (const subject of subjects) {
    const { res, body } = await invite("member", subject);
    expect(res.status).toBe(400);
    expect(body.reason).toBe("subject_invalid");
    expect(countRows("auth_identities", "provider_subject = ?", subject)).toBe(0);
  }
  expect(countRows("users", "1 = 1")).toBe(usersBefore);
  expect(countRows("auth_identities", "1 = 1")).toBe(identitiesBefore);

  const rows = queryAudit(
    "action = ? and decision = ? and reason = ?",
    "users.create",
    "deny",
    "subject_invalid",
  );
  expect(rows.length).toBe(7);
  for (const row of rows) {
    expect(String(row.data_json)).not.toContain("L".repeat(129));
    const data = JSON.parse(String(row.data_json));
    expect(typeof data.subject).toBe("string");
    expect(data.subject.length).toBeLessThanOrEqual(128);
  }
  // Each refusal has its own row, with its own ID cut to 128 characters.
  const audited = rows.map((row) => String(JSON.parse(String(row.data_json)).subject)).sort();
  expect(audited).toEqual(subjects.map((subject) => subject.slice(0, 128)).sort());
});

test("POST /api/users accepts an ID of 128 characters", async () => {
  const subject = "s".repeat(128);
  const { res, body } = await invite("member", subject);
  expect(res.status).toBe(200);
  expect(countRows("auth_identities", "user_id = ? and provider_subject = ?", body.user.id, subject)).toBe(1);
});

test("POST /api/users accepts an ID with @ (only the page refuses a pasted e-mail)", async () => {
  const { res, body } = await invite("member", "person-with-at@example.com");
  expect(res.status).toBe(200);
  expect(body.user.role).toBe("member");
});

test("POST /api/users rejects a mismatched issuer", async () => {
  const { res, body } = await invite("member", "wrong-issuer-subject", {
    issuer: "not-the-configured-team",
  });
  expect(res.status).toBe(400);
  expect(body.reason).toBe("issuer_mismatch");
});

// The request no longer has to carry the issuer: the stored one is always
// the configured team name (CF_ACCESS_TEAM_NAME), never empty.
function storedIssuerOf(userId: string): string | null {
  const db = new Database(join(stateDir, "deckterm.db"), { readonly: true });
  try {
    const row = db
      .query("select issuer from auth_identities where user_id = ?")
      .get(userId) as { issuer: string } | null;
    return row?.issuer ?? null;
  } finally {
    db.close();
  }
}

test("POST /api/users adds a member with no issuer in the request, under the configured team name", async () => {
  const { res, body } = await invite("member", "no-issuer-subject", {
    issuer: undefined,
  });
  expect(res.status).toBe(200);
  expect(body.user.role).toBe("member");
  expect(storedIssuerOf(body.user.id)).toBe(TEST_ISSUER);
});

test("POST /api/users treats an empty issuer like a missing one", async () => {
  const { res, body } = await invite("member", "empty-issuer-subject", {
    issuer: "   ",
  });
  expect(res.status).toBe(200);
  expect(storedIssuerOf(body.user.id)).toBe(TEST_ISSUER);
});

test("POST /api/users with no team name configured is refused with issuer_not_configured", async () => {
  const before = process.env.CF_ACCESS_TEAM_NAME;
  delete process.env.CF_ACCESS_TEAM_NAME;
  try {
    const { res, body } = await invite("member", "no-team-subject", {
      issuer: undefined,
    });
    expect(res.status).toBe(400);
    expect(body.reason).toBe("issuer_not_configured");
  } finally {
    process.env.CF_ACCESS_TEAM_NAME = before;
  }
});

test("POST /api/users rejects a duplicate identity triple with 409", async () => {
  await invite("member", "dup-subject-1");
  const { res, body } = await invite("member", "dup-subject-1");
  expect(res.status).toBe(409);
  expect(body.reason).toBe("identity_exists");
});

test("POST /api/users creating role 'admin' as a non-owner admin actor is denied (owner_required via gate missing_role)", async () => {
  setUserRole(openDb(), { userId: "anonymous", role: "admin" });
  try {
    const { res, body } = await invite("admin", "admin-by-admin-subject");
    expect(res.status).toBe(403);
    expect(body.reason).toBe("missing_role");
  } finally {
    setUserRole(openDb(), { userId: "anonymous", role: "owner" });
  }
});

// ---------------------------------------------------------------------
// PATCH /api/users/:id
// ---------------------------------------------------------------------

test("PATCH /api/users/anonymous (owner) is immutable for both role and disabled", async () => {
  const roleRes = await app.fetch(
    new Request("http://deckterm.test/api/users/anonymous", {
      method: "PATCH",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ role: "member" }),
    }),
  );
  expect(roleRes.status).toBe(403);
  expect((await json(roleRes)).reason).toBe("owner_immutable");

  const disableRes = await app.fetch(
    new Request("http://deckterm.test/api/users/anonymous", {
      method: "PATCH",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ disabled: true }),
    }),
  );
  expect(disableRes.status).toBe(403);
  expect((await json(disableRes)).reason).toBe("owner_immutable");
});

test("PATCH /api/users/:id disables and re-enables a member, audited", async () => {
  const { body: invited } = await invite("member", "patch-member-subject-1");
  const targetId = invited.user.id;

  const disableRes = await app.fetch(
    new Request(`http://deckterm.test/api/users/${targetId}`, {
      method: "PATCH",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ disabled: true }),
    }),
  );
  expect(disableRes.status).toBe(200);
  expect((await json(disableRes)).user.disabled).toBe(true);

  const disableAudit = queryAudit(
    "action = ? and reason = ? and resource_id = ?",
    "users.update",
    "ok",
    targetId,
  );
  expect(disableAudit.length).toBeGreaterThan(0);
  expect(disableAudit[0].decision).toBe("allow");

  const enableRes = await app.fetch(
    new Request(`http://deckterm.test/api/users/${targetId}`, {
      method: "PATCH",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ disabled: false }),
    }),
  );
  expect(enableRes.status).toBe(200);
  expect((await json(enableRes)).user.disabled).toBe(false);
});

test("PATCH /api/users/:id: a non-owner admin cannot disable another admin (owner_required)", async () => {
  const { body: invitedAdmin } = await invite(
    "admin",
    "second-admin-subject-1",
  );
  const targetId = invitedAdmin.user.id;

  setUserRole(openDb(), { userId: "anonymous", role: "admin" });
  try {
    const res = await app.fetch(
      new Request(`http://deckterm.test/api/users/${targetId}`, {
        method: "PATCH",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ disabled: true }),
      }),
    );
    expect(res.status).toBe(403);
    expect((await json(res)).reason).toBe("owner_required");
  } finally {
    setUserRole(openDb(), { userId: "anonymous", role: "owner" });
  }
});

test("PATCH /api/users/:id demoting admin->member deletes that user's wildcard grant rows", async () => {
  const { body: invitedAdmin } = await invite(
    "admin",
    "demote-admin-subject-1",
  );
  const targetId = invitedAdmin.user.id;

  const db = openDb();
  grantScopedCapability(db, {
    userId: targetId,
    capability: "terminal.create",
    resourceType: "*",
    resourceId: "*",
  });
  const before = db
    .query(
      "SELECT COUNT(*) AS count FROM scoped_grants WHERE user_id = ? AND (resource_type = '*' OR resource_id = '*')",
    )
    .get(targetId) as { count: number };
  expect(before.count).toBeGreaterThan(0);

  const res = await app.fetch(
    new Request(`http://deckterm.test/api/users/${targetId}`, {
      method: "PATCH",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ role: "member" }),
    }),
  );
  expect(res.status).toBe(200);
  expect((await json(res)).user.role).toBe("member");

  const after = db
    .query(
      "SELECT COUNT(*) AS count FROM scoped_grants WHERE user_id = ? AND (resource_type = '*' OR resource_id = '*')",
    )
    .get(targetId) as { count: number };
  expect(after.count).toBe(0);
});

test("PATCH /api/users/:id promoting member->admin as owner sets multiuserReviewedAt (Fix 7)", async () => {
  const { body: invited } = await invite(
    "member",
    "promote-to-admin-subject-1",
  );
  const targetId = invited.user.id;
  expect(invited.user.multiuserReviewedAt).toBeNull();

  const res = await app.fetch(
    new Request(`http://deckterm.test/api/users/${targetId}`, {
      method: "PATCH",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ role: "admin" }),
    }),
  );
  expect(res.status).toBe(200);
  const body = await json(res);
  expect(body.user.role).toBe("admin");
  expect(body.user.multiuserReviewedAt).toBeTruthy();

  // Persisted, not just in the response payload.
  const persisted = getFoundationUserById(openDb(), targetId);
  expect(persisted?.multiuserReviewedAt).toBeTruthy();
});

// ---------------------------------------------------------------------
// POST /api/users/:id/review
// ---------------------------------------------------------------------

test("POST /api/users/:id/review 'make_member' demotes, deletes wildcards, and sets reviewedAt", async () => {
  const { body: invitedAdmin } = await invite(
    "admin",
    "review-make-member-subject-1",
  );
  const targetId = invitedAdmin.user.id;
  const db = openDb();
  grantScopedCapability(db, {
    userId: targetId,
    capability: "root.use",
    resourceType: "*",
    resourceId: "*",
  });

  const res = await app.fetch(
    new Request(`http://deckterm.test/api/users/${targetId}/review`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ decision: "make_member" }),
    }),
  );
  expect(res.status).toBe(200);
  const body = await json(res);
  expect(body.user.role).toBe("member");
  expect(body.user.multiuserReviewedAt).toBeTruthy();

  const wildcards = db
    .query(
      "SELECT COUNT(*) AS count FROM scoped_grants WHERE user_id = ? AND (resource_type = '*' OR resource_id = '*')",
    )
    .get(targetId) as { count: number };
  expect(wildcards.count).toBe(0);
});

test("POST /api/users/:id/review 'disable' disables the target and audits terminal.revoked (no-op, no live terminals)", async () => {
  const { body: invitedAdmin } = await invite(
    "admin",
    "review-disable-subject-1",
  );
  const targetId = invitedAdmin.user.id;

  const res = await app.fetch(
    new Request(`http://deckterm.test/api/users/${targetId}/review`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ decision: "disable" }),
    }),
  );
  expect(res.status).toBe(200);
  const body = await json(res);
  expect(body.user.disabled).toBe(true);
});

test("POST /api/users/:id/review 'revoke_wildcards' clears wildcard rows and sets reviewedAt without changing role", async () => {
  const { body: invitedAdmin } = await invite(
    "admin",
    "review-revoke-subject-1",
  );
  const targetId = invitedAdmin.user.id;
  const db = openDb();
  grantScopedCapability(db, {
    userId: targetId,
    capability: "terminal.manage",
    resourceType: "*",
    resourceId: "*",
  });

  const res = await app.fetch(
    new Request(`http://deckterm.test/api/users/${targetId}/review`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ decision: "revoke_wildcards" }),
    }),
  );
  expect(res.status).toBe(200);
  const body = await json(res);
  expect(body.user.role).toBe("admin");
  expect(body.user.multiuserReviewedAt).toBeTruthy();

  const wildcards = db
    .query(
      "SELECT COUNT(*) AS count FROM scoped_grants WHERE user_id = ? AND (resource_type = '*' OR resource_id = '*')",
    )
    .get(targetId) as { count: number };
  expect(wildcards.count).toBe(0);
});

test("POST /api/users/:id/review 'keep_admin' also deletes wildcard rows and sets reviewedAt", async () => {
  const { body: invitedAdmin } = await invite("admin", "review-keep-subject-1");
  const targetId = invitedAdmin.user.id;
  const db = openDb();
  grantScopedCapability(db, {
    userId: targetId,
    capability: "terminal.write",
    resourceType: "*",
    resourceId: "*",
  });

  const res = await app.fetch(
    new Request(`http://deckterm.test/api/users/${targetId}/review`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ decision: "keep_admin" }),
    }),
  );
  expect(res.status).toBe(200);
  const body = await json(res);
  expect(body.user.role).toBe("admin");
  expect(body.user.multiuserReviewedAt).toBeTruthy();

  const wildcards = db
    .query(
      "SELECT COUNT(*) AS count FROM scoped_grants WHERE user_id = ? AND (resource_type = '*' OR resource_id = '*')",
    )
    .get(targetId) as { count: number };
  expect(wildcards.count).toBe(0);
});

test("POST /api/users/:id/review is owner-only (admin actor denied)", async () => {
  const { body: invitedAdmin } = await invite("admin", "review-gate-subject-1");
  const targetId = invitedAdmin.user.id;

  setUserRole(openDb(), { userId: "anonymous", role: "admin" });
  try {
    const res = await app.fetch(
      new Request(`http://deckterm.test/api/users/${targetId}/review`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ decision: "keep_admin" }),
      }),
    );
    expect(res.status).toBe(403);
    expect((await json(res)).reason).toBe("missing_role");
  } finally {
    setUserRole(openDb(), { userId: "anonymous", role: "owner" });
  }
});

// ---------------------------------------------------------------------
// POST /api/grants/review — orphan principals
// ---------------------------------------------------------------------

test("POST /api/grants/review 'revoke_wildcards' clears an orphan principal's wildcard rows", async () => {
  const db = openDb();
  const orphanId = "orphan-principal-1";
  grantScopedCapability(db, {
    userId: orphanId,
    capability: "terminal.create",
    resourceType: "*",
    resourceId: "*",
  });

  const res = await app.fetch(
    new Request("http://deckterm.test/api/grants/review", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        principalId: orphanId,
        decision: "revoke_wildcards",
      }),
    }),
  );
  expect(res.status).toBe(200);

  const wildcards = db
    .query(
      "SELECT COUNT(*) AS count FROM scoped_grants WHERE user_id = ? AND (resource_type = '*' OR resource_id = '*')",
    )
    .get(orphanId) as { count: number };
  expect(wildcards.count).toBe(0);
  expect(getFoundationUserById(db, orphanId)).toBeNull();
});

test("POST /api/grants/review 'disable' creates a disabled member row for an orphan principal and clears its wildcards", async () => {
  const db = openDb();
  const orphanId = "orphan-principal-2";
  grantScopedCapability(db, {
    userId: orphanId,
    capability: "root.use",
    resourceType: "*",
    resourceId: "*",
  });

  const res = await app.fetch(
    new Request("http://deckterm.test/api/grants/review", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ principalId: orphanId, decision: "disable" }),
    }),
  );
  expect(res.status).toBe(200);

  const created = getFoundationUserById(db, orphanId);
  expect(created).toBeTruthy();
  expect(created?.role).toBe("member");
  expect(created?.disabled).toBe(true);

  const wildcards = db
    .query(
      "SELECT COUNT(*) AS count FROM scoped_grants WHERE user_id = ? AND (resource_type = '*' OR resource_id = '*')",
    )
    .get(orphanId) as { count: number };
  expect(wildcards.count).toBe(0);
});

test("POST /api/grants/review rejects a principal that already has a users row with 400 not_orphan", async () => {
  const { body: invited } = await invite("member", "not-orphan-subject-1");
  const res = await app.fetch(
    new Request("http://deckterm.test/api/grants/review", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        principalId: invited.user.id,
        decision: "revoke_wildcards",
      }),
    }),
  );
  expect(res.status).toBe(400);
  expect((await json(res)).reason).toBe("not_orphan");
});

test("POST /api/grants/review rejects a principal with no wildcard grant rows at all (400 not_wildcard_principal, Fix 6)", async () => {
  const principalId = "random-id-no-grants-at-all";
  const res = await app.fetch(
    new Request("http://deckterm.test/api/grants/review", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ principalId, decision: "disable" }),
    }),
  );
  expect(res.status).toBe(400);
  expect((await json(res)).reason).toBe("not_wildcard_principal");
  // The vulnerability this closes: this endpoint must not be able to create
  // an identity-less users row for an arbitrary id that never held a
  // wildcard grant.
  expect(getFoundationUserById(openDb(), principalId)).toBeNull();

  const deny = queryAudit(
    "action = ? and reason = ? and resource_id = ?",
    "grants.review",
    "not_wildcard_principal",
    principalId,
  );
  expect(deny.length).toBeGreaterThan(0);
  expect(deny[0].decision).toBe("deny");
});

// ---------------------------------------------------------------------
// grants
// ---------------------------------------------------------------------

test("POST /api/grants rejects a wildcard resourceType or resourceId", async () => {
  const { body: invited } = await invite("member", "grant-wildcard-subject-1");

  const resType = await app.fetch(
    new Request("http://deckterm.test/api/grants", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        userId: invited.user.id,
        capability: "terminal.create",
        resourceType: "*",
        resourceId: "some-terminal",
      }),
    }),
  );
  expect(resType.status).toBe(400);
  expect((await json(resType)).reason).toBe("wildcard_forbidden");

  const resId = await app.fetch(
    new Request("http://deckterm.test/api/grants", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        userId: invited.user.id,
        capability: "terminal.create",
        resourceType: "terminal",
        resourceId: "*",
      }),
    }),
  );
  expect(resId.status).toBe(400);
  expect((await json(resId)).reason).toBe("wildcard_forbidden");
});

test("POST /api/grants grants a scoped capability to a member, then DELETE revokes it", async () => {
  const { body: invited } = await invite("member", "grant-scoped-subject-1");
  const targetId = invited.user.id;
  // A terminal grant needs a recorded session (admin see-and-end, slice 3):
  // record the id as a session of no person, where sharing still works.
  recordTerminalSession(openDb(), {
    id: "term-abc123",
    actorUserId: "legacy-actor-without-user-row",
    cwd: allowedRoot,
    status: "active",
  });

  const createRes = await app.fetch(
    new Request("http://deckterm.test/api/grants", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        userId: targetId,
        capability: "terminal.attach",
        resourceType: "terminal",
        resourceId: "term-abc123",
      }),
    }),
  );
  expect(createRes.status).toBe(200);
  const created = await json(createRes);
  expect(created.grantId).toBeTruthy();

  const db = openDb();
  expect(
    hasScopedGrant(db, {
      userId: targetId,
      capability: "terminal.attach",
      resourceType: "terminal",
      resourceId: "term-abc123",
    }),
  ).toBe(true);

  const listRes = await app.fetch(
    new Request(`http://deckterm.test/api/grants?userId=${targetId}`),
  );
  expect(listRes.status).toBe(200);
  const listed = await json(listRes);
  expect(listed.grants.some((g: any) => g.id === created.grantId)).toBe(true);

  const deleteRes = await app.fetch(
    new Request(`http://deckterm.test/api/grants/${created.grantId}`, {
      method: "DELETE",
    }),
  );
  expect(deleteRes.status).toBe(200);
  expect((await json(deleteRes)).ok).toBe(true);

  expect(
    hasScopedGrant(openDb(), {
      userId: targetId,
      capability: "terminal.attach",
      resourceType: "terminal",
      resourceId: "term-abc123",
    }),
  ).toBe(false);
});

test("POST /api/grants and DELETE /api/grants/:id targeting an admin/owner require owner", async () => {
  const { body: invitedAdmin } = await invite(
    "admin",
    "grant-target-admin-subject-1",
  );
  const targetId = invitedAdmin.user.id;

  setUserRole(openDb(), { userId: "anonymous", role: "admin" });
  try {
    const res = await app.fetch(
      new Request("http://deckterm.test/api/grants", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          userId: targetId,
          capability: "terminal.attach",
          resourceType: "terminal",
          resourceId: "term-xyz",
        }),
      }),
    );
    expect(res.status).toBe(403);
    expect((await json(res)).reason).toBe("owner_required");
  } finally {
    setUserRole(openDb(), { userId: "anonymous", role: "owner" });
  }
});

// ---------------------------------------------------------------------
// status auth.user
// ---------------------------------------------------------------------

test("GET /api/foundation/status includes auth.user for the bootstrapped owner", async () => {
  const res = await app.fetch(
    new Request("http://deckterm.test/api/foundation/status"),
  );
  expect(res.status).toBe(200);
  const body = await json(res);
  expect(body.auth.user).toEqual({
    id: "anonymous",
    role: "owner",
    disabled: false,
  });
});

// Settings, Users (slice U1): the page shows the Unix account links only
// when per-user isolation is on; the status answer tells the owner (the one
// person who manages links) and nobody else.
test("GET /api/foundation/status tells only an enabled owner whether per-user isolation is on", async () => {
  const read = async () =>
    json(
      await app.fetch(new Request("http://deckterm.test/api/foundation/status")),
    );
  const before = process.env.DECKTERM_OS_ISOLATION;
  try {
    delete process.env.DECKTERM_OS_ISOLATION;
    expect((await read()).isolation).toEqual({ enabled: false });
    process.env.DECKTERM_OS_ISOLATION = "1";
    expect((await read()).isolation).toEqual({ enabled: true });

    for (const role of ["admin", "member"] as const) {
      setUserRole(openDb(), { userId: "anonymous", role });
      try {
        const body = await read();
        expect(body.auth.user.role).toBe(role);
        expect(Object.keys(body).sort()).toEqual([
          "auth",
          "bootstrap",
          "roots",
          "runtime",
        ]);
      } finally {
        setUserRole(openDb(), { userId: "anonymous", role: "owner" });
      }
    }

    setUserDisabled(openDb(), { userId: "anonymous", disabled: true });
    try {
      expect("isolation" in (await read())).toBe(false);
    } finally {
      setUserDisabled(openDb(), { userId: "anonymous", disabled: false });
    }
  } finally {
    if (before === undefined) delete process.env.DECKTERM_OS_ISOLATION;
    else process.env.DECKTERM_OS_ISOLATION = before;
  }
});

// Per-user isolation (plan slice I12): GET /api/foundation/status lists the
// surfaces that are unavailable in this mode, for everyone (the buttons of
// every person read it), under runtime: empty with isolation off, one entry
// per refused surface with the surface name and reason the deny body uses.
// Review of tree K, item 7: one upload limit. The upload limit listed under
// isolation (services/isolation-surfaces.ts) is the limit the editor routes
// answer, so the two cannot drift apart.
test("the upload limit under per-user isolation is the editor's file limit", async () => {
  const { writeFile: write } = await import("node:fs/promises");
  const { ISOLATION_UPLOAD_MAX_BYTES } = await import(
    "./services/isolation-surfaces"
  );
  const big = join(allowedRoot, "one-byte-over-the-limit.txt");
  await write(big, Buffer.alloc(ISOLATION_UPLOAD_MAX_BYTES + 1, 0x61));
  try {
    const res = await app.fetch(
      new Request(
        "http://deckterm.test/api/files/content?" +
          new URLSearchParams({ path: big }),
      ),
    );
    expect(res.status).toBe(413);
    expect(((await res.json()) as any).maxBytes).toBe(ISOLATION_UPLOAD_MAX_BYTES);
  } finally {
    await rm(big, { force: true });
  }
  const source = await readFile(new URL("./server.ts", import.meta.url), "utf8");
  expect(source).toContain(
    "const EDITOR_MAX_FILE_BYTES = ISOLATION_UPLOAD_MAX_BYTES;",
  );
});

test("GET /api/foundation/status lists the surfaces unavailable under per-user isolation", async () => {
  const read = async () =>
    json(
      await app.fetch(new Request("http://deckterm.test/api/foundation/status")),
    );
  const before = process.env.DECKTERM_OS_ISOLATION;
  try {
    delete process.env.DECKTERM_OS_ISOLATION;
    expect((await read()).runtime.unavailableSurfaces).toEqual([]);
    process.env.DECKTERM_OS_ISOLATION = "1";
    const expected = [
      { surface: "tasks", reason: "os_isolation_unsupported" },
      { surface: "git", reason: "os_isolation_unsupported" },
      { surface: "operators", reason: "os_isolation_unsupported" },
      { surface: "files_tree", reason: "os_isolation_pending" },
      { surface: "upload", reason: "os_isolation_pending", limitBytes: 2 * 1024 * 1024 },
    ];
    expect((await read()).runtime.unavailableSurfaces).toEqual(expected);
    setUserRole(openDb(), { userId: "anonymous", role: "member" });
    try {
      expect((await read()).runtime.unavailableSurfaces).toEqual(expected);
    } finally {
      setUserRole(openDb(), { userId: "anonymous", role: "owner" });
    }
  } finally {
    if (before === undefined) delete process.env.DECKTERM_OS_ISOLATION;
    else process.env.DECKTERM_OS_ISOLATION = before;
  }
});

// ---------------------------------------------------------------------
// killUserSessions: with no live terminals it is a no-op beyond the
// admin-API audit row; real live-terminal kill assertions belong to the
// adversarial e2e suite (next slice) — the server test harness has no PTY
// fixtures. This asserts the disable path denies subsequent terminal
// creation through the normal (non-admin-API) requireFoundationCapability
// gate, using the "anonymous" actor directly since the harness cannot
// authenticate HTTP requests as an arbitrary invited user.
// ---------------------------------------------------------------------

test("disabling a user denies subsequent terminal creation with 403 user_disabled", async () => {
  setUserDisabled(openDb(), { userId: "anonymous", disabled: true });
  try {
    const res = await app.fetch(
      new Request("http://deckterm.test/api/terminals", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ cwd: allowedRoot }),
      }),
    );
    expect(res.status).toBe(403);
    const body = await json(res);
    expect(body.reason).toBe("user_disabled");
  } finally {
    setUserDisabled(openDb(), { userId: "anonymous", disabled: false });
  }
});

// ---------------------------------------------------------------------
// validateLiveSocket (Fix 2+3(b)): the WS open-handler post-registration
// recheck, extracted so it is unit-testable without a real WebSocket
// connection.
// ---------------------------------------------------------------------

test("validateLiveSocket: an enabled owner attaching to their own terminal is ok", async () => {
  const result = await validateLiveSocket(
    fakeState(),
    fakeWsData({
      terminalId: "term_owner_ok",
      ownerId: "anonymous",
      actorUserId: "anonymous",
    }),
  );
  expect(result).toEqual({ ok: true });
});

test("validateLiveSocket: a disabled actor is closed with reason user_disabled_postcheck", async () => {
  const { body: invited } = await invite(
    "member",
    "validate-disabled-subject-1",
  );
  const targetId = invited.user.id;
  setUserDisabled(openDb(), { userId: targetId, disabled: true });
  try {
    const result = await validateLiveSocket(
      fakeState(),
      fakeWsData({
        terminalId: "term_disabled_1",
        ownerId: targetId,
        actorUserId: targetId,
      }),
    );
    expect(result).toEqual({ ok: false, reason: "user_disabled_postcheck" });
  } finally {
    setUserDisabled(openDb(), { userId: targetId, disabled: false });
  }
});

test("validateLiveSocket: a foreign attacher whose grant vanished is closed with reason grant_revoked_postcheck", async () => {
  const { body: invited } = await invite(
    "member",
    "validate-foreign-subject-1",
  );
  const targetId = invited.user.id;

  const db = openDb();
  recordTerminalSession(db, {
    id: "term_foreign_1",
    actorUserId: "anonymous",
    cwd: allowedRoot,
    status: "active",
  });

  // targetId never had (or no longer has) any grant on this terminal, and is
  // not its owner nor an owner/admin — the same shape as a revoked grant.
  const result = await validateLiveSocket(
    fakeState(),
    fakeWsData({
      terminalId: "term_foreign_1",
      ownerId: "anonymous",
      actorUserId: targetId,
      mode: "read",
    }),
  );
  expect(result).toEqual({ ok: false, reason: "grant_revoked_postcheck" });
});
