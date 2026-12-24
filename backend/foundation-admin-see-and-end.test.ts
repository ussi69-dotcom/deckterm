import { ApiRequest as Request } from "./test-support/api-request";
import { afterAll, beforeAll, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { join } from "node:path";
import {
  grantScopedCapability,
  recordAgentSession,
  recordTerminalSession,
  setUserRole,
  type FoundationState,
} from "./services/foundation-state";
import type { WsData } from "./server";

// An administrator sees and ends, but never reads or types
// (docs/plans/2026-12-12-admin-see-and-end.md, slices 1-5, API tests).
//
// Foundation state is a module-level singleton in server.ts, so this file runs
// as its own chained `bun test` invocation (CLAUDE.md). It runs in NON-bypass
// mode (real DB authorization). The one HTTP-reachable actor is the
// legacy_dev "anonymous" user (the bootstrapped owner; its role is switched
// with setUserRole where a test needs an admin or a member). "Another person"
// is made the way the plan describes: the terminal is created by "anonymous",
// a second person is invited, and the recorded owner of the terminal
// (terminal_sessions.actor_user_id) is pointed at that person, because every
// terminal check reads the recorded row.

// A bare team name: startWebServer builds the Access verifier from it, which
// accepts only letters, digits and hyphens. Invites must name the same issuer.
const TEST_ISSUER = "test-team";
const ALLOWED_ADMIN_SESSION_KEYS = [
  "agentName",
  "attached",
  "displayName",
  "email",
  "folder",
  "id",
  "lastActivityAt",
  "running",
  "startedAt",
  "status",
  "userId",
].sort();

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
  "DECKTERM_TRUSTED_TEAM",
  "TMUX_BACKEND",
  "TRUSTED_ORIGINS",
  "PORT",
  "SHELL",
] as const;
const previousEnv: Record<string, string | undefined> = {};

let baseDir: string;
let stateDir: string;
let allowedRoot: string;
let app: { fetch: (req: Request) => Response | Promise<Response> };
let server: { url: URL; stop: () => void } | null = null;
let serverModule: any;
let personB: string;
let personC: string;
let sharedForeignId: string | null = null;
const liveTerminalIds = new Set<string>();

function openDb(): Database {
  return new Database(join(stateDir, "deckterm.db"));
}

async function json(res: Response): Promise<any> {
  return res.json();
}

function setAnonymousRole(role: "owner" | "admin" | "member") {
  const db = openDb();
  try {
    setUserRole(db, { userId: "anonymous", role });
  } finally {
    db.close();
  }
}

async function asRole<T>(
  role: "owner" | "admin" | "member",
  run: () => Promise<T>,
): Promise<T> {
  setAnonymousRole(role);
  try {
    return await run();
  } finally {
    setAnonymousRole("owner");
  }
}

function auditRows(where: string, ...params: unknown[]) {
  const db = new Database(join(stateDir, "deckterm.db"), { readonly: true });
  try {
    return (
      db
        .query(
          `SELECT action, resource_id, decision, reason, data_json FROM audit_events
           WHERE ${where} ORDER BY created_at, rowid`,
        )
        .all(...(params as any[])) as Array<{
        action: string;
        resource_id: string | null;
        decision: string;
        reason: string | null;
        data_json: string;
      }>
    ).map((row) => ({ ...row, data: JSON.parse(row.data_json) }));
  } finally {
    db.close();
  }
}

function sessionRow(id: string) {
  const db = openDb();
  try {
    return db
      .query("SELECT actor_user_id, status FROM terminal_sessions WHERE id = ?")
      .get(id) as { actor_user_id: string | null; status: string } | null;
  } finally {
    db.close();
  }
}

function setRecordedOwner(id: string, ownerId: string) {
  const db = openDb();
  try {
    db.query("UPDATE terminal_sessions SET actor_user_id = ? WHERE id = ?").run(
      ownerId,
      id,
    );
  } finally {
    db.close();
  }
}

async function invite(subject: string): Promise<string> {
  const res = await app.fetch(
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
  expect(res.status).toBe(200);
  return (await json(res)).user.id;
}

async function createOwnTerminal(): Promise<string> {
  const res = await app.fetch(
    new Request("http://deckterm.test/api/terminals", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ cwd: allowedRoot, cols: 80, rows: 24 }),
    }),
  );
  expect(res.status).toBe(200);
  const id = (await json(res)).id as string;
  liveTerminalIds.add(id);
  return id;
}

/** A live terminal whose recorded owner is person B. */
async function createForeignTerminal(): Promise<string> {
  const id = await createOwnTerminal();
  setRecordedOwner(id, personB);
  return id;
}

async function sharedForeignTerminal(): Promise<string> {
  if (!sharedForeignId) sharedForeignId = await createForeignTerminal();
  return sharedForeignId;
}

async function deleteTerminal(id: string): Promise<Response> {
  const res = await app.fetch(
    new Request(`http://deckterm.test/api/terminals/${id}`, {
      method: "DELETE",
    }),
  );
  if (res.status === 200) liveTerminalIds.delete(id);
  return res;
}

function agentRowExists(id: string): boolean {
  const db = openDb();
  try {
    return Boolean(
      db
        .query("SELECT 1 FROM terminal_agent_sessions WHERE terminal_id = ?")
        .get(id),
    );
  } finally {
    db.close();
  }
}

beforeAll(async () => {
  for (const key of PRESERVED_ENV) previousEnv[key] = process.env[key];
  const tmp = process.env.TMPDIR || "/tmp";
  baseDir = await mkdtemp(join(tmp, "dk-see-end-"));
  // A state folder that does not exist yet (a pre-made one changes how the
  // foundation state starts).
  stateDir = join(baseDir, "state");
  allowedRoot = await mkdtemp(join(tmp, "dk-see-end-root-"));

  process.env.DECKTERM_STATE_DIR = stateDir;
  process.env.ALLOWED_FILE_ROOTS = allowedRoot;
  process.env.CF_ACCESS_TEAM_NAME = TEST_ISSUER;
  process.env.CF_ACCESS_REQUIRED = "0";
  delete process.env.CF_ACCESS_AUD;
  delete process.env.DECKTERM_BOOTSTRAP_ADMIN_EMAIL;
  delete process.env.DECKTERM_PUBLISH_MODE;
  delete process.env.DECKTERM_LEGACY_NO_BOOTSTRAP; // non-bypass: real authz
  delete process.env.DECKTERM_OS_ISOLATION;
  process.env.DECKTERM_RUNTIME_ENV = "development";
  // Without isolation a second person needs the trusted-team declaration.
  process.env.DECKTERM_TRUSTED_TEAM = "1";
  process.env.TMUX_BACKEND = "0";
  process.env.TRUSTED_ORIGINS = "http://localhost:4174";
  process.env.PORT = "4174";
  process.env.SHELL = "/bin/bash";

  serverModule = await import("./server");
  app = serverModule.createWebApp();
  // Start the real server before any terminal exists: its start-up
  // reconciliation ends every active row in raw mode.
  server = await serverModule.startWebServer("127.0.0.1", 0);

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

  personB = await invite("see-end-person-b");
  personC = await invite("see-end-person-c");
});

afterAll(async () => {
  for (const id of [...liveTerminalIds]) {
    try {
      setRecordedOwner(id, "anonymous");
      await deleteTerminal(id);
    } catch {
      // best-effort cleanup
    }
  }
  server?.stop();
  await Promise.all(
    [baseDir, allowedRoot].map((dir) =>
      rm(dir, { recursive: true, force: true }),
    ),
  );
  for (const key of PRESERVED_ENV) {
    if (previousEnv[key] === undefined) delete process.env[key];
    else process.env[key] = previousEnv[key];
  }
});

// ---------------------------------------------------------------------------
// Slice 1: the start-up count. First in the file, so the state is known: one
// recorded session of person B and one grant to person C on it.
// ---------------------------------------------------------------------------

test("start-up: announceAdminPolicyAtBoot writes one policy.admin_see_and_end row with the counts", async () => {
  const db = openDb();
  try {
    recordTerminalSession(db, {
      id: "term_a12_b",
      actorUserId: personB,
      cwd: allowedRoot,
      status: "active",
    });
    grantScopedCapability(db, {
      userId: personC,
      capability: "terminal.attach",
      resourceType: "terminal",
      resourceId: "term_a12_b",
    });
  } finally {
    db.close();
  }
  const before = auditRows("action = ?", "policy.admin_see_and_end").length;

  const logged: string[] = [];
  const originalLog = console.log;
  console.log = (...args: unknown[]) => {
    logged.push(args.map(String).join(" "));
  };
  try {
    await serverModule.announceAdminPolicyAtBoot();
  } finally {
    console.log = originalLog;
  }

  const rows = auditRows("action = ?", "policy.admin_see_and_end");
  expect(rows.length).toBe(before + 1);
  const row = rows[rows.length - 1];
  expect(row.decision).toBe("allow");
  expect(row.reason).toBe("counted");
  expect(row.data).toEqual({
    foreignSessions: 1,
    perAdmin: { anonymous: 1 },
    ignoredGrants: 1,
  });
  expect(logged).toContain(
    "[admin-policy] sessions of other people, per administrator: anonymous=1; terminal grants on other people's terminals: 1",
  );
});

// ---------------------------------------------------------------------------
// Slice 2: the rule at the chokepoint.
// ---------------------------------------------------------------------------

test("resize of another person's terminal is refused 403 foreign_person_terminal and audited", async () => {
  const id = await sharedForeignTerminal();
  const res = await asRole("admin", async () =>
    app.fetch(
      new Request(`http://deckterm.test/api/terminals/${id}/resize`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ cols: 100, rows: 30 }),
      }),
    ),
  );
  expect(res.status).toBe(403);
  expect((await json(res)).reason).toBe("foreign_person_terminal");

  const rows = auditRows(
    "action = ? AND resource_id = ? AND decision = 'deny'",
    "terminal.manage",
    id,
  );
  expect(rows.length).toBeGreaterThan(0);
  const last = rows[rows.length - 1];
  expect(last.reason).toBe("foreign_person_terminal");
  expect(last.data.sessionOwnerId).toBe(personB);
});

test("close-later POST and DELETE on another person's terminal are refused 403", async () => {
  const id = await sharedForeignTerminal();
  await asRole("admin", async () => {
    const schedule = await app.fetch(
      new Request(`http://deckterm.test/api/terminals/${id}/close-later`, {
        method: "POST",
      }),
    );
    expect(schedule.status).toBe(403);
    expect((await json(schedule)).reason).toBe("foreign_person_terminal");

    const cancel = await app.fetch(
      new Request(`http://deckterm.test/api/terminals/${id}/close-later`, {
        method: "DELETE",
      }),
    );
    expect(cancel.status).toBe(403);
    expect((await json(cancel)).reason).toBe("foreign_person_terminal");
  });
});

test("linked view of another person's terminal is refused 403 before anything else", async () => {
  const id = await sharedForeignTerminal();
  const res = await asRole("admin", async () =>
    app.fetch(
      new Request(`http://deckterm.test/api/terminals/${id}/linked-view`, {
        method: "POST",
      }),
    ),
  );
  expect(res.status).toBe(403);
  expect((await json(res)).reason).toBe("foreign_person_terminal");
});

test("an admin ends another person's terminal: 200; audit terminal.end allow role_end with data.sessionOwnerId; row ended", async () => {
  const id = await createForeignTerminal();
  const res = await asRole("admin", () => deleteTerminal(id));
  expect(res.status).toBe(200);

  const rows = auditRows(
    "action = ? AND resource_id = ?",
    "terminal.end",
    id,
  );
  expect(rows.length).toBe(1);
  expect(rows[0].decision).toBe("allow");
  expect(rows[0].reason).toBe("role_end");
  expect(rows[0].data.sessionOwnerId).toBe(personB);
  expect(sessionRow(id)?.status).toBe("ended");
});

test("validateLiveSocket: an admin socket on another person's terminal is closed (grant_revoked_postcheck)", async () => {
  const db = openDb();
  try {
    recordTerminalSession(db, {
      id: "term_a11_b",
      actorUserId: personB,
      cwd: allowedRoot,
      status: "active",
    });
  } finally {
    db.close();
  }
  const wsData: WsData = {
    type: "terminal",
    terminalId: "term_a11_b",
    ownerId: personB,
    actorUserId: "anonymous",
    mode: "read",
    protocol: "v2",
    clientId: null,
    lastEventId: null,
  };
  const result = await asRole("admin", async () => {
    const state = { db: openDb() } as unknown as FoundationState;
    try {
      return await serverModule.validateLiveSocket(state, wsData);
    } finally {
      state.db.close();
    }
  });
  expect(result).toEqual({ ok: false, reason: "grant_revoked_postcheck" });
});

test("real WebSocket: an admin's upgrade on another person's terminal answers 403 and audits foreign_person_terminal", async () => {
  const id = await sharedForeignTerminal();
  const status = await asRole("admin", async () => {
    const res = await fetch(new URL(`/ws/terminals/${id}`, server!.url), {
      headers: {
        Origin: "http://localhost:4174",
        connection: "Upgrade",
        upgrade: "websocket",
      },
      signal: AbortSignal.timeout(3000),
    });
    return res.status;
  });
  expect(status).toBe(403);

  const rows = auditRows(
    "action = ? AND resource_id = ? AND decision = 'deny'",
    "terminal.attach",
    id,
  );
  expect(rows.map((row) => row.reason)).toContain("foreign_person_terminal");
});

// ---------------------------------------------------------------------------
// Slice 3: no new grants on another person's terminal.
// ---------------------------------------------------------------------------

async function postGrant(resourceId: string): Promise<Response> {
  return app.fetch(
    new Request("http://deckterm.test/api/grants", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        userId: personC,
        capability: "terminal.attach",
        resourceType: "terminal",
        resourceId,
      }),
    }),
  );
}

test("POST /api/grants on another person's terminal is refused foreign_person_terminal; on an unrecorded id terminal_session_not_found", async () => {
  const db = openDb();
  try {
    recordTerminalSession(db, {
      id: "term_a7_b",
      actorUserId: personB,
      cwd: allowedRoot,
      status: "active",
    });
  } finally {
    db.close();
  }

  const foreign = await postGrant("term_a7_b");
  expect(foreign.status).toBe(403);
  expect((await json(foreign)).reason).toBe("foreign_person_terminal");

  const unrecorded = await postGrant("term_a7_not_recorded");
  expect(unrecorded.status).toBe(400);
  expect((await json(unrecorded)).reason).toBe("terminal_session_not_found");

  const reasons = auditRows(
    "action = 'grants.create' AND decision = 'deny'",
  ).map((row) => row.reason);
  expect(reasons).toContain("foreign_person_terminal");
  expect(reasons).toContain("terminal_session_not_found");
});

test("POST /api/grants on a terminal of no person still works", async () => {
  const db = openDb();
  try {
    recordTerminalSession(db, {
      id: "term_a8_no_person",
      actorUserId: "legacy-actor-without-user-row",
      cwd: allowedRoot,
      status: "active",
    });
  } finally {
    db.close();
  }
  const res = await postGrant("term_a8_no_person");
  expect(res.status).toBe(200);
  expect((await json(res)).grantId).toBeTruthy();
});

// ---------------------------------------------------------------------------
// Slice 4: ending someone else's session is fair to them.
// ---------------------------------------------------------------------------

test("ending another person's terminal keeps their agent Resume data", async () => {
  const id = await createForeignTerminal();
  const db = openDb();
  try {
    expect(
      recordAgentSession(db, id, {
        agentName: "claude",
        sessionId: crypto.randomUUID(),
        cwd: allowedRoot,
      }),
    ).toBe(true);
  } finally {
    db.close();
  }
  const res = await asRole("admin", () => deleteTerminal(id));
  expect(res.status).toBe(200);
  expect(sessionRow(id)?.status).toBe("ended");
  expect(agentRowExists(id)).toBe(true);
});

test("a person ending their own terminal still clears Resume data", async () => {
  const id = await createOwnTerminal();
  const db = openDb();
  try {
    expect(
      recordAgentSession(db, id, {
        agentName: "claude",
        sessionId: crypto.randomUUID(),
        cwd: allowedRoot,
      }),
    ).toBe(true);
  } finally {
    db.close();
  }
  const res = await deleteTerminal(id);
  expect(res.status).toBe(200);
  expect(sessionRow(id)?.status).toBe("ended");
  expect(agentRowExists(id)).toBe(false);
});

// ---------------------------------------------------------------------------
// Slice 5: the administrator's session list.
// ---------------------------------------------------------------------------

test("GET /api/admin/sessions: admin sees another person's session with only allow-listed fields; member gets 403 missing_role; both audited sessions.list", async () => {
  const id = await sharedForeignTerminal();

  const listed = await asRole("admin", async () => {
    const res = await app.fetch(
      new Request("http://deckterm.test/api/admin/sessions"),
    );
    return { status: res.status, body: await json(res) };
  });
  expect(listed.status).toBe(200);
  const row = listed.body.sessions.find((entry: any) => entry.id === id);
  expect(row).toBeTruthy();
  expect(Object.keys(row).sort()).toEqual(ALLOWED_ADMIN_SESSION_KEYS);
  expect(row.userId).toBe(personB);
  expect(row.folder).toBe(allowedRoot.split("/").pop());
  for (const entry of listed.body.sessions) {
    expect(Object.keys(entry).sort()).toEqual(ALLOWED_ADMIN_SESSION_KEYS);
  }
  expect(JSON.stringify(listed.body)).not.toContain(allowedRoot);

  const refused = await asRole("member", async () => {
    const res = await app.fetch(
      new Request("http://deckterm.test/api/admin/sessions"),
    );
    return { status: res.status, body: await json(res) };
  });
  expect(refused.status).toBe(403);
  expect(refused.body.reason).toBe("missing_role");

  const audited = auditRows("action = ?", "sessions.list").map(
    (entry) => `${entry.decision}:${entry.reason}`,
  );
  expect(audited).toContain("allow:role_admin");
  expect(audited).toContain("deny:missing_role");
});

test("doctor: the admin-see-and-end check reaches an administrator, never a member", async () => {
  const doctorCheckIds = async (): Promise<string[]> => {
    const res = await app.fetch(
      new Request("http://deckterm.test/api/onboarding/doctor"),
    );
    expect(res.status).toBe(200);
    const body = await json(res);
    expect(Array.isArray(body.checks)).toBe(true);
    return body.checks.map((check: { id: string }) => check.id);
  };

  expect(await doctorCheckIds()).toContain("admin-see-and-end");
  expect(await asRole("admin", doctorCheckIds)).toContain("admin-see-and-end");

  const asMember = await asRole("member", async () => {
    const res = await app.fetch(
      new Request("http://deckterm.test/api/onboarding/doctor"),
    );
    return { status: res.status, body: await json(res) };
  });
  expect(asMember.status).toBe(200);
  expect(asMember.body.checks.map((check: { id: string }) => check.id)).not.toContain(
    "admin-see-and-end",
  );
  expect(JSON.stringify(asMember.body)).not.toContain("per administrator");
});

// ---------------------------------------------------------------------------
// M8b: the page asks why its terminal socket was refused. A POST to the
// socket's own URL runs the upgrade's checks and answers the reason as JSON
// (the browser cannot read a refused upgrade); it never opens a socket and
// never changes the session. The upgrade's own answers stay as they were.
// ---------------------------------------------------------------------------

async function checkSocket(id: string, headers: Record<string, string> = {}) {
  const res = await fetch(new URL(`/ws/terminals/${id}?clientId=c1`, server!.url), {
    method: "POST",
    headers: { Origin: "http://localhost:4174", ...headers },
    signal: AbortSignal.timeout(3000),
  });
  const text = await res.text();
  let body: any = null;
  try {
    body = JSON.parse(text);
  } catch {}
  return { status: res.status, body, text };
}

test("M8b: the socket check on another person's terminal answers 403 foreign_person_terminal as JSON and audits it as a check", async () => {
  const id = await sharedForeignTerminal();
  const before = auditRows("action = ? AND resource_id = ?", "terminal.attach", id).length;
  const answer = await asRole("admin", () => checkSocket(id));
  expect(answer.status).toBe(403);
  expect(answer.body).toMatchObject({
    reason: "foreign_person_terminal",
    capability: "terminal.attach",
    resourceType: "terminal",
  });
  const rows = auditRows("action = ? AND resource_id = ?", "terminal.attach", id).slice(before);
  expect(rows.map((row) => [row.decision, row.reason, row.data])).toEqual([
    ["deny", "foreign_person_terminal", { check: true }],
  ]);
});

test("M8b: the socket check on the caller's own terminal answers ok, writes no allow row and leaves a scheduled close alone", async () => {
  const id = await createOwnTerminal();
  const later = await app.fetch(
    new Request(`http://deckterm.test/api/terminals/${id}/close-later`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({}),
    }),
  );
  expect(later.status).toBe(200);
  const scheduledBefore = (() => {
    const db = openDb();
    try {
      return (
        db.query("SELECT termination_scheduled_at AS at FROM terminal_sessions WHERE id = ?").get(id) as {
          at: string | null;
        }
      ).at;
    } finally {
      db.close();
    }
  })();
  expect(scheduledBefore).not.toBe(null);
  const before = auditRows("action = ? AND resource_id = ?", "terminal.attach", id).length;

  const answer = await checkSocket(id);
  expect(answer).toMatchObject({ status: 200, body: { ok: true } });
  expect(auditRows("action = ? AND resource_id = ?", "terminal.attach", id).length).toBe(before);
  const db = openDb();
  try {
    const row = db
      .query("SELECT termination_scheduled_at AS at FROM terminal_sessions WHERE id = ?")
      .get(id) as { at: string | null };
    expect(row.at).toBe(scheduledBefore);
  } finally {
    db.close();
  }
  await deleteTerminal(id);
});

test("M8b: the socket check of a missing terminal answers 404 JSON; without a trusted Origin it is refused like an upgrade", async () => {
  const missing = await checkSocket("term_m8b_missing");
  expect(missing.status).toBe(404);
  expect(missing.body).toEqual({ error: "Terminal not found" });

  const id = await sharedForeignTerminal();
  const untrusted = await checkSocket(id, { Origin: "https://evil.example" });
  expect(untrusted).toMatchObject({ status: 403, text: "Untrusted WebSocket origin" });
});

test("without tmux nothing can be brought back: a missing terminal, an ended one and an active row with no terminal behind it answer 404, to its owner and to another person", async () => {
  const db = openDb();
  try {
    for (const [id, actorUserId, status] of [
      ["term_attach_ended", "anonymous", "ended"],
      ["term_attach_ended_b", personB, "ended"],
      ["term_attach_lost", "anonymous", "active"],
      ["term_attach_lost_b", personB, "active"],
    ] as const) {
      recordTerminalSession(db, { id, actorUserId, cwd: allowedRoot, status });
    }
  } finally {
    db.close();
  }
  for (const id of [
    "term_attach_missing",
    "term_attach_ended",
    "term_attach_ended_b",
    "term_attach_lost",
    "term_attach_lost_b",
  ]) {
    const checked = await checkSocket(id);
    expect([id, checked.status, checked.body]).toEqual([id, 404, { error: "Terminal not found" }]);
    const res = await fetch(new URL(`/ws/terminals/${id}`, server!.url), {
      headers: { Origin: "http://localhost:4174", connection: "Upgrade", upgrade: "websocket" },
      signal: AbortSignal.timeout(3000),
    });
    expect([id, res.status, await res.text()]).toEqual([id, 404, "Terminal not found"]);
    expect(auditRows("action = ? AND resource_id = ?", "terminal.attach", id)).toEqual([]);
  }
});

test("M8b: the upgrade's own refusal keeps its plain answer", async () => {
  const id = await sharedForeignTerminal();
  const res = await asRole("admin", () =>
    fetch(new URL(`/ws/terminals/${id}`, server!.url), {
      headers: { Origin: "http://localhost:4174", connection: "Upgrade", upgrade: "websocket" },
      signal: AbortSignal.timeout(3000),
    }),
  );
  expect(res.status).toBe(403);
  expect(await res.text()).toBe("Forbidden");
});

test("M8b: the status answer's auth.maySetup is the onboarding gate's decision (owner and admin yes, member no)", async () => {
  const may = async () =>
    (await json(await app.fetch(new Request("http://deckterm.test/api/foundation/status")))).auth.maySetup;
  expect(await may()).toBe(true);
  expect(await asRole("admin", may)).toBe(true);
  expect(await asRole("member", may)).toBe(false);
  const refused = await asRole("member", async () =>
    app.fetch(
      new Request("http://deckterm.test/api/onboarding/remediate", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ remediationId: "m8b-not-a-real-fix" }),
      }),
    ),
  );
  expect(refused.status).toBe(403);
  expect((await json(refused)).reason).toBe("missing_role");
});
