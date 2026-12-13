import { ApiRequest as Request } from "./test-support/api-request";
import { afterAll, beforeAll, expect, spyOn, test } from "bun:test";
import { Database } from "bun:sqlite";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { join } from "node:path";
import {
  createInvitedUser,
  getFoundationUserById,
  grantScopedCapability,
  listScopedGrants,
  revokeScopedCapability,
  setUserDisabled,
  setUserRole,
} from "./services/foundation-state";

// Slice I1 (isolation plan §5.9, M2): with isolation off, adding a person,
// granting to a non-owner or re-enabling a user is refused with 409
// team_requires_isolation unless DECKTERM_TRUSTED_TEAM=1. Existing members keep
// working.
//
// Foundation state is a module-level singleton in server.ts, so this file runs
// as its own chained `bun test` invocation. It runs WITHOUT the legacy bypass
// (real DB authz), because the guard does not apply under the bypass. The one
// HTTP-reachable actor is the legacy_dev "anonymous" user, bootstrapped as the
// owner; its role is toggled with setUserRole for the member case (same trick
// as foundation-terminal-member.test.ts). The guard reads the environment per
// request, so the three cases (undeclared, declared, isolation on) are
// sequential tests in one process.

const TEST_ISSUER = "test-team.cloudflareaccess.com";
let stateDir: string;
let allowedRoot: string;
let allowedRootId: string;
let memberId: string;
let disabledId: string;
let app: { fetch: (req: Request) => Response | Promise<Response> };
let announceTrustedTeamAtBoot: () => Promise<boolean>;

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
  "DECKTERM_TRUSTED_TEAM",
  "DECKTERM_RUNTIME_ENV",
  "TMUX_BACKEND",
  "SHELL",
] as const;
const previousEnv: Record<string, string | undefined> = {};

function openDb(): Database {
  return new Database(join(stateDir, "deckterm.db"));
}

function queryAudit(
  where: string,
  ...params: unknown[]
): Array<Record<string, unknown>> {
  const db = new Database(join(stateDir, "deckterm.db"), { readonly: true });
  try {
    return db
      .query(`select * from audit_events where ${where} order by created_at desc`)
      .all(...(params as any[])) as Array<Record<string, unknown>>;
  } finally {
    db.close();
  }
}

function userCount(): number {
  const db = openDb();
  try {
    return (db.query("SELECT count(*) AS n FROM users").get() as { n: number })
      .n;
  } finally {
    db.close();
  }
}

function rootIdForPath(path: string): string {
  const db = openDb();
  try {
    const row = db
      .query("SELECT id FROM project_roots WHERE path = ?")
      .get(path) as { id: string } | null;
    if (!row) throw new Error(`no project_roots row for ${path}`);
    return row.id;
  } finally {
    db.close();
  }
}

// A person added before the guard existed: written straight into the database,
// as an older release would have left it.
function seedUser(subject: string): string {
  const db = openDb();
  try {
    return createInvitedUser(db, {
      provider: "cloudflare_access",
      issuer: TEST_ISSUER,
      subject,
      role: "member",
    }).user.id;
  } finally {
    db.close();
  }
}

async function invite(subject: string): Promise<Response> {
  return app.fetch(
    new Request("http://deckterm.test/api/users", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        provider: "cloudflare_access",
        issuer: TEST_ISSUER,
        subject,
        role: "member",
      }),
    }),
  );
}

async function grantTo(
  userId: string,
  capability = "terminal.attach",
): Promise<Response> {
  return app.fetch(
    new Request("http://deckterm.test/api/grants", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        userId,
        capability,
        resourceType: "root",
        resourceId: allowedRootId,
      }),
    }),
  );
}

async function setDisabled(userId: string, disabled: boolean) {
  return app.fetch(
    new Request(`http://deckterm.test/api/users/${userId}`, {
      method: "PATCH",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ disabled }),
    }),
  );
}

beforeAll(async () => {
  for (const key of PRESERVED_ENV) previousEnv[key] = process.env[key];
  const tmp = process.env.TMPDIR || "/tmp";
  stateDir = await mkdtemp(join(tmp, "dk-team-guard-state-"));
  allowedRoot = await mkdtemp(join(tmp, "dk-team-guard-root-"));

  process.env.DECKTERM_STATE_DIR = stateDir;
  process.env.ALLOWED_FILE_ROOTS = allowedRoot;
  process.env.CF_ACCESS_TEAM_NAME = TEST_ISSUER;
  process.env.CF_ACCESS_REQUIRED = "0";
  delete process.env.CF_ACCESS_AUD;
  delete process.env.DECKTERM_BOOTSTRAP_ADMIN_EMAIL;
  delete process.env.DECKTERM_PUBLISH_MODE;
  delete process.env.DECKTERM_LEGACY_NO_BOOTSTRAP; // non-bypass: the guard applies
  delete process.env.DECKTERM_OS_ISOLATION;
  delete process.env.DECKTERM_TRUSTED_TEAM;
  process.env.DECKTERM_RUNTIME_ENV = "development";
  process.env.TMUX_BACKEND = "0";
  process.env.SHELL = "/bin/bash";

  const serverModule = await import("./server");
  app = serverModule.createWebApp();
  announceTrustedTeamAtBoot = serverModule.announceTrustedTeamAtBoot;

  await app.fetch(new Request("http://deckterm.test/api/foundation/status"));
  const token = (
    await readFile(join(stateDir, "bootstrap-token"), "utf8")
  ).trim();
  const res = await app.fetch(
    new Request("http://deckterm.test/api/bootstrap", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ token }),
    }),
  );
  expect(res.status).toBe(200);
  allowedRootId = rootIdForPath(allowedRoot);

  memberId = seedUser("member-before@example.com");
  disabledId = seedUser("disabled-before@example.com");
  const db = openDb();
  try {
    setUserDisabled(db, { userId: disabledId, disabled: true });
  } finally {
    db.close();
  }
});

afterAll(async () => {
  const db = openDb();
  try {
    for (const g of listScopedGrants(db, { userId: "anonymous" })) {
      revokeScopedCapability(db, g.id);
    }
  } finally {
    db.close();
  }
  await Promise.all(
    [stateDir, allowedRoot].map((dir) =>
      rm(dir, { recursive: true, force: true }),
    ),
  );
  for (const key of PRESERVED_ENV) {
    if (previousEnv[key] === undefined) delete process.env[key];
    else process.env[key] = previousEnv[key];
  }
});

// --- isolation off, no declaration -----------------------------------------

test("undeclared boot writes no team.trusted_declared row", async () => {
  expect(await announceTrustedTeamAtBoot()).toBe(false);
  expect(queryAudit("action = ?", "team.trusted_declared")).toHaveLength(0);
});

test("isolation off, no declaration: POST /api/users is 409 team_requires_isolation with an audit deny row", async () => {
  const before = userCount();
  const res = await invite("new-person@example.com");
  expect(res.status).toBe(409);
  const body = await res.json();
  expect(body.reason).toBe("team_requires_isolation");
  expect(userCount()).toBe(before);

  const rows = queryAudit(
    "action = ? and reason = ?",
    "users.create",
    "team_requires_isolation",
  );
  expect(rows).toHaveLength(1);
  expect(rows[0].decision).toBe("deny");
});

test("isolation off, no declaration: a grant to a member is 409 team_requires_isolation with an audit deny row", async () => {
  const res = await grantTo(memberId);
  expect(res.status).toBe(409);
  expect((await res.json()).reason).toBe("team_requires_isolation");
  expect(listScopedGrants(openDb(), { userId: memberId })).toHaveLength(0);

  const rows = queryAudit(
    "action = ? and reason = ?",
    "grants.create",
    "team_requires_isolation",
  );
  expect(rows).toHaveLength(1);
  expect(rows[0].decision).toBe("deny");
});

test("isolation off, no declaration: re-enabling a disabled user is 409 team_requires_isolation with an audit deny row", async () => {
  const res = await setDisabled(disabledId, false);
  expect(res.status).toBe(409);
  expect((await res.json()).reason).toBe("team_requires_isolation");
  expect(getFoundationUserById(openDb(), disabledId)?.disabled).toBe(true);

  const rows = queryAudit(
    "action = ? and reason = ? and resource_id = ?",
    "users.update",
    "team_requires_isolation",
    disabledId,
  );
  expect(rows).toHaveLength(1);
  expect(rows[0].decision).toBe("deny");
});

test("isolation off, no declaration: a grant to the owner is not guarded", async () => {
  const res = await grantTo("anonymous");
  expect(res.status).toBe(200);
});

test("isolation off, no declaration: a member created before keeps creating terminals", async () => {
  // The member's grants were written before the guard (straight into the
  // database), so they stand; only new grants are refused.
  for (const capability of ["terminal.create", "root.use"]) {
    grantScopedCapability(openDb(), {
      userId: "anonymous",
      capability: capability as never,
      resourceType: "root",
      resourceId: allowedRootId,
    });
  }
  setUserRole(openDb(), { userId: "anonymous", role: "member" });
  let createdId: string | null = null;
  try {
    const res = await app.fetch(
      new Request("http://deckterm.test/api/terminals", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ cwd: allowedRoot, cols: 80, rows: 24 }),
      }),
    );
    expect(res.status).toBe(200);
    createdId = ((await res.json()) as { id: string }).id;
  } finally {
    setUserRole(openDb(), { userId: "anonymous", role: "owner" });
    if (createdId) {
      await app.fetch(
        new Request(`http://deckterm.test/api/terminals/${createdId}`, {
          method: "DELETE",
        }),
      );
    }
  }
});

// --- DECKTERM_TRUSTED_TEAM=1 -------------------------------------------------

test("with DECKTERM_TRUSTED_TEAM=1 boot writes team.trusted_declared and a log line, and all three succeed", async () => {
  process.env.DECKTERM_TRUSTED_TEAM = "1";
  const logSpy = spyOn(console, "log");
  try {
    expect(await announceTrustedTeamAtBoot()).toBe(true);
    const logged = logSpy.mock.calls.map((args) => args.join(" "));
    expect(
      logged.some((line) => line.includes("DECKTERM_TRUSTED_TEAM=1")),
    ).toBe(true);
  } finally {
    logSpy.mockRestore();
  }
  const declared = queryAudit("action = ?", "team.trusted_declared");
  expect(declared).toHaveLength(1);
  expect(declared[0].decision).toBe("allow");

  try {
    const inviteRes = await invite("declared-person@example.com");
    expect(inviteRes.status).toBe(200);

    const grantRes = await grantTo(memberId);
    expect(grantRes.status).toBe(200);

    const enableRes = await setDisabled(disabledId, false);
    expect(enableRes.status).toBe(200);
    expect(getFoundationUserById(openDb(), disabledId)?.disabled).toBe(false);
  } finally {
    delete process.env.DECKTERM_TRUSTED_TEAM;
  }
});

// --- DECKTERM_OS_ISOLATION=1 -------------------------------------------------

test("with DECKTERM_OS_ISOLATION=1 and no declaration the guard is not consulted", async () => {
  const db = openDb();
  try {
    setUserDisabled(db, { userId: disabledId, disabled: true });
  } finally {
    db.close();
  }
  delete process.env.DECKTERM_TRUSTED_TEAM;
  process.env.DECKTERM_OS_ISOLATION = "1";
  try {
    const inviteRes = await invite("isolated-person@example.com");
    expect(inviteRes.status).toBe(200);

    const grantRes = await grantTo(memberId, "terminal.write");
    expect(grantRes.status).toBe(200);

    const enableRes = await setDisabled(disabledId, false);
    expect(enableRes.status).toBe(200);
  } finally {
    delete process.env.DECKTERM_OS_ISOLATION;
  }
  expect(
    queryAudit("reason = ?", "team_requires_isolation").length,
  ).toBe(3);
});

// --- Round 3: raising a role -------------------------------------------------

async function setRoleOf(userId: string, role: string) {
  return app.fetch(
    new Request(`http://deckterm.test/api/users/${userId}`, {
      method: "PATCH",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ role }),
    }),
  );
}

test("isolation off, no declaration: raising a member to admin is 409 team_requires_isolation with an audit deny row", async () => {
  delete process.env.DECKTERM_TRUSTED_TEAM;
  delete process.env.DECKTERM_OS_ISOLATION;
  expect(getFoundationUserById(openDb(), memberId)?.role).toBe("member");
  const before = queryAudit(
    "action = ? and reason = ? and resource_id = ?",
    "users.update",
    "team_requires_isolation",
    memberId,
  ).length;
  const res = await setRoleOf(memberId, "admin");
  expect(res.status).toBe(409);
  expect((await res.json()).reason).toBe("team_requires_isolation");
  expect(getFoundationUserById(openDb(), memberId)?.role).toBe("member");
  const rows = queryAudit(
    "action = ? and reason = ? and resource_id = ?",
    "users.update",
    "team_requires_isolation",
    memberId,
  );
  expect(rows.length).toBe(before + 1);
  expect(rows[0].decision).toBe("deny");
});

test("isolation off, no declaration: lowering an admin to member stays allowed", async () => {
  setUserRole(openDb(), { userId: memberId, role: "admin" });
  const res = await setRoleOf(memberId, "member");
  expect(res.status).toBe(200);
  expect(getFoundationUserById(openDb(), memberId)?.role).toBe("member");
});

test("with DECKTERM_TRUSTED_TEAM=1 raising a member to admin succeeds", async () => {
  process.env.DECKTERM_TRUSTED_TEAM = "1";
  try {
    const res = await setRoleOf(memberId, "admin");
    expect(res.status).toBe(200);
    expect(getFoundationUserById(openDb(), memberId)?.role).toBe("admin");
  } finally {
    delete process.env.DECKTERM_TRUSTED_TEAM;
    setUserRole(openDb(), { userId: memberId, role: "member" });
  }
});
