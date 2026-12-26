import { afterEach, expect, test } from "bun:test";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { join } from "node:path";
import {
  bootstrapFirstAdmin,
  cancelTerminalSessionTermination,
  countActiveSessionsByPerson,
  countActiveTerminalSessions,
  createInvitedUser,
  getFoundationUserById,
  getTerminalSession,
  listActiveSessionIds,
  listActiveSharedSessionIds,
  listSessionIdsDueToClose,
  listSharedSessionsOfDisabledPeople,
  grantScopedCapability,
  hasScopedGrant,
  initializeFoundationState,
  markTerminalSessionEnded,
  recordTerminalSession,
  scheduleTerminalSessionTermination,
  setUserDisabled,
} from "./services/foundation-state";
import {
  authorizeTerminalSessionAccess,
  getRouteCapability,
  isLegacyBootstrapBypassAllowed,
  roleImpliesCapability,
} from "./services/foundation-authorization";

const tempDirs: string[] = [];

async function createTempDir(prefix: string) {
  const dir = await mkdtemp(join(process.env.HOME || "/tmp", prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(async () => {
  await Promise.all(
    tempDirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })),
  );
});

test("foundation C1 migrates auth identity and scoped grant tables", async () => {
  const stateDir = await createTempDir(".deckterm-c1-state-");

  const state = await initializeFoundationState({
    stateDir,
    allowedFileRoots: [],
    env: {},
    now: new Date("2026-05-12T21:00:00Z"),
  });

  const tables = state.db
    .query("select name from sqlite_master where type = 'table' order by name")
    .all()
    .map((row) => (row as { name: string }).name);

  expect(tables).toEqual(
    expect.arrayContaining(["auth_identities", "scoped_grants"]),
  );
  state.db.close();
});

// B3 S2 removed the bootstrap-time grant materialization (ensureDefaultAdmin
// Grants): a bootstrapped owner acts via the check-time role bundle
// (roleImpliesCapability) instead of materialized `*/*` scoped_grants rows.
// This test now asserts that behavior directly rather than the (now-absent)
// grant rows.
test("foundation C1 bootstraps admin identity as owner, acting via the check-time role bundle (no materialized grants)", async () => {
  const stateDir = await createTempDir(".deckterm-c1-state-");
  const state = await initializeFoundationState({
    stateDir,
    allowedFileRoots: [],
    env: {},
    now: new Date("2026-05-12T21:00:00Z"),
  });
  const token = (
    await readFile(join(stateDir, "bootstrap-token"), "utf8")
  ).trim();

  const result = await bootstrapFirstAdmin({
    state,
    stateDir,
    actorUserId: "user_admin",
    actorEmail: "admin@example.com",
    token,
    authIdentity: {
      provider: "cloudflare_access",
      providerSubject: "cf-sub-admin",
    },
    env: {},
    now: new Date("2026-05-12T21:01:00Z"),
  });

  expect(result.ok).toBe(true);

  const identity = state.db
    .query(
      "SELECT user_id, email FROM auth_identities WHERE provider = ? AND provider_subject = ?",
    )
    .get("cloudflare_access", "cf-sub-admin") as {
    user_id: string;
    email: string;
  };
  expect(identity).toEqual({
    user_id: "user_admin",
    email: "admin@example.com",
  });

  const admin = getFoundationUserById(state.db, "user_admin");
  expect(admin?.role).toBe("owner");
  expect(admin?.disabled).toBe(false);

  for (const capability of [
    "terminal.create",
    "terminal.attach",
    "terminal.manage",
    "root.use",
  ] as const) {
    // No materialized grant row for any of them...
    expect(
      hasScopedGrant(state.db, {
        userId: "user_admin",
        capability,
        resourceType: "*",
        resourceId: "*",
      }),
    ).toBe(false);
    // ...yet the owner role bundle implies every one of them at check time.
    expect(roleImpliesCapability(admin!.role, capability)).toBe(true);
  }
  expect(
    hasScopedGrant(state.db, {
      userId: "user_other",
      capability: "terminal.create",
      resourceType: "*",
      resourceId: "*",
    }),
  ).toBe(false);

  state.db.close();
});

test("foundation C1 records and ends terminal session metadata", async () => {
  const stateDir = await createTempDir(".deckterm-c1-session-state-");
  const projectRoot = await createTempDir(".deckterm-c1-session-root-");
  const now = new Date("2026-05-13T10:00:00Z");
  const state = await initializeFoundationState({
    stateDir,
    allowedFileRoots: [projectRoot],
    env: {},
    now,
  });
  const rootId = state.roots[0]?.id;
  expect(rootId).toBeTruthy();

  recordTerminalSession(state.db, {
    id: "term_abc",
    actorUserId: "user_admin",
    rootId,
    cwd: projectRoot,
    status: "active",
    now,
  });

  expect(getTerminalSession(state.db, "term_abc")).toEqual({
    id: "term_abc",
    actorUserId: "user_admin",
    rootId,
    cwd: projectRoot,
    status: "active",
    createdAt: "2026-05-13T10:00:00.000Z",
    updatedAt: "2026-05-13T10:00:00.000Z",
    endedAt: null,
    terminationScheduledAt: null,
    lastEventId: 0,
    execKind: null,
    osUid: null,
    agentName: null,
    agentSessionId: null,
    agentCwd: null,
    agentSessionUpdatedAt: null,
    agentResumeReservedAt: null,
  });

  scheduleTerminalSessionTermination(
    state.db,
    "term_abc",
    new Date("2026-05-13T10:15:00Z"),
    new Date("2026-05-13T10:01:00Z"),
  );
  expect(getTerminalSession(state.db, "term_abc")).toMatchObject({
    terminationScheduledAt: "2026-05-13T10:15:00.000Z",
  });
  recordTerminalSession(state.db, {
    id: "term_abc",
    actorUserId: "user_admin",
    rootId,
    cwd: projectRoot,
    status: "active",
    now: new Date("2026-05-13T10:01:30Z"),
  });
  expect(getTerminalSession(state.db, "term_abc")).toMatchObject({
    terminationScheduledAt: "2026-05-13T10:15:00.000Z",
  });
  cancelTerminalSessionTermination(
    state.db,
    "term_abc",
    new Date("2026-05-13T10:02:00Z"),
  );
  expect(getTerminalSession(state.db, "term_abc")).toMatchObject({
    terminationScheduledAt: null,
  });

  markTerminalSessionEnded(
    state.db,
    "term_abc",
    new Date("2026-05-13T10:05:00Z"),
  );
  expect(getTerminalSession(state.db, "term_abc")).toMatchObject({
    id: "term_abc",
    status: "ended",
    updatedAt: "2026-05-13T10:05:00.000Z",
    endedAt: "2026-05-13T10:05:00.000Z",
  });

  state.db.close();
});

test("foundation C1 authorizes terminal session access by owner or scoped grant", async () => {
  const stateDir = await createTempDir(".deckterm-c1-attach-state-");
  const projectRoot = await createTempDir(".deckterm-c1-attach-root-");
  const state = await initializeFoundationState({
    stateDir,
    allowedFileRoots: [projectRoot],
    env: {},
    now: new Date("2026-05-13T11:00:00Z"),
  });
  recordTerminalSession(state.db, {
    id: "term_owned",
    actorUserId: "user_owner",
    rootId: state.roots[0]?.id,
    cwd: projectRoot,
    now: new Date("2026-05-13T11:01:00Z"),
  });
  state.db
    .query(
      `INSERT INTO users (id, email, display_name, role, created_at, updated_at)
       VALUES (?, ?, ?, 'member', ?, ?)`,
    )
    .run(
      "user_other",
      "other@example.com",
      "other@example.com",
      "2026-05-13T11:01:00.000Z",
      "2026-05-13T11:01:00.000Z",
    );

  expect(
    authorizeTerminalSessionAccess(state.db, {
      actorUserId: "user_owner",
      terminalId: "term_owned",
      capability: "terminal.manage",
    }),
  ).toEqual({ allow: true, reason: "owner" });

  expect(
    authorizeTerminalSessionAccess(state.db, {
      actorUserId: "user_other",
      terminalId: "term_owned",
      capability: "terminal.manage",
    }),
  ).toEqual({ allow: false, reason: "missing_capability" });

  grantScopedCapability(state.db, {
    userId: "user_other",
    capability: "terminal.attach",
    resourceType: "terminal",
    resourceId: "term_owned",
    now: new Date("2026-05-13T11:02:00Z"),
  });
  expect(
    authorizeTerminalSessionAccess(state.db, {
      actorUserId: "user_other",
      terminalId: "term_owned",
      capability: "terminal.attach",
    }),
  ).toEqual({ allow: true, reason: "granted" });

  expect(
    authorizeTerminalSessionAccess(state.db, {
      actorUserId: "user_other",
      terminalId: "term_owned",
      capability: "terminal.manage",
    }),
  ).toEqual({ allow: false, reason: "missing_capability" });

  grantScopedCapability(state.db, {
    userId: "user_other",
    capability: "terminal.manage",
    resourceType: "terminal",
    resourceId: "term_owned",
    now: new Date("2026-05-13T11:03:00Z"),
  });
  expect(
    authorizeTerminalSessionAccess(state.db, {
      actorUserId: "user_other",
      terminalId: "term_owned",
      capability: "terminal.manage",
    }),
  ).toEqual({ allow: true, reason: "granted" });

  state.db.close();
});

test("foundation C1 exposes a minimal route capability registry", () => {
  expect(getRouteCapability("POST", "/api/terminals")).toEqual({
    capability: "terminal.create",
    resourceType: "terminal",
  });
  expect(getRouteCapability("GET", "/ws/terminals/term_123")).toEqual({
    capability: "terminal.attach",
    resourceType: "terminal",
    resourceId: "term_123",
  });
  expect(getRouteCapability("POST", "/api/terminals/term_123/resize")).toEqual({
    capability: "terminal.manage",
    resourceType: "terminal",
    resourceId: "term_123",
  });
  expect(
    getRouteCapability("POST", "/api/terminals/term_123/close-later"),
  ).toEqual({
    capability: "terminal.manage",
    resourceType: "terminal",
    resourceId: "term_123",
  });
  expect(
    getRouteCapability("DELETE", "/api/terminals/term_123/close-later"),
  ).toEqual({
    capability: "terminal.manage",
    resourceType: "terminal",
    resourceId: "term_123",
  });
  expect(getRouteCapability("DELETE", "/api/terminals/term_123")).toEqual({
    capability: "terminal.end",
    resourceType: "terminal",
    resourceId: "term_123",
  });
  expect(getRouteCapability("POST", "/api/terminals/term_123/resume")).toEqual({
    capability: "terminal.create",
    resourceType: "terminal",
    resourceId: "term_123",
  });
  // The operator attached view is a new terminal (design 2026-11-14).
  expect(
    getRouteCapability("POST", "/api/operators/aispend-operator/attach"),
  ).toEqual({
    capability: "terminal.create",
    resourceType: "terminal",
    resourceId: "operator:aispend-operator",
  });
  expect(getRouteCapability("GET", "/api/operators")).toBeNull();
  expect(getRouteCapability("POST", "/api/operators/x/detach")).toBeNull();
  expect(getRouteCapability("GET", "/api/health")).toBe(null);
});

test("foundation C1 allows legacy bootstrap bypass only in CI/test/dev contexts", () => {
  expect(
    isLegacyBootstrapBypassAllowed({
      DECKTERM_LEGACY_NO_BOOTSTRAP: "1",
      NODE_ENV: "production",
    }),
  ).toBe(false);
  expect(
    isLegacyBootstrapBypassAllowed({
      DECKTERM_LEGACY_NO_BOOTSTRAP: "1",
      CI: "true",
      NODE_ENV: "production",
    }),
  ).toBe(true);
  expect(
    isLegacyBootstrapBypassAllowed({
      DECKTERM_LEGACY_NO_BOOTSTRAP: "1",
      DECKTERM_RUNTIME_ENV: "development",
    }),
  ).toBe(true);
  expect(isLegacyBootstrapBypassAllowed({ CI: "true" })).toBe(false);
});

test("foundation C1 ignores the legacy anonymous user when deciding bootstrap completion", async () => {
  const stateDir = await createTempDir(".deckterm-c1-state-");

  // Simulate a DB from the legacy/tunnel era: the only user row is the
  // implicit `anonymous` admin, which was never created by a real bootstrap.
  const seeded = await initializeFoundationState({
    stateDir,
    allowedFileRoots: [],
    env: {},
    now: new Date("2026-05-12T21:00:00Z"),
  });
  seeded.db
    .query(
      `INSERT INTO users (id, email, display_name, role, created_at, updated_at)
       VALUES ('anonymous', 'anonymous', 'anonymous', 'admin', ?, ?)`,
    )
    .run("2026-05-12T21:00:00Z", "2026-05-12T21:00:00Z");
  seeded.db.close();

  const state = await initializeFoundationState({
    stateDir,
    allowedFileRoots: [],
    env: { DECKTERM_BOOTSTRAP_ADMIN_EMAIL: "owner@example.com" },
    now: new Date("2026-06-12T19:00:00Z"),
  });

  expect(state.bootstrap.bootstrapped).toBe(false);
  expect(state.bootstrap.mode).toBe("env_admin");

  const result = await bootstrapFirstAdmin({
    state,
    stateDir,
    actorUserId: "cf-sub-uuid",
    actorEmail: "owner@example.com",
    env: {},
    now: new Date("2026-06-12T19:00:00Z"),
  });
  expect(result.ok).toBe(true);
  // No boot-time/bootstrap-time grant materialization (B3 S2): the new
  // owner acts via the check-time role bundle, not a materialized row.
  expect(
    hasScopedGrant(state.db, {
      userId: "cf-sub-uuid",
      capability: "terminal.create",
      resourceType: "*",
      resourceId: "*",
    }),
  ).toBe(false);
  expect(getFoundationUserById(state.db, "cf-sub-uuid")?.role).toBe("owner");
  expect(
    roleImpliesCapability(
      getFoundationUserById(state.db, "cf-sub-uuid")!.role,
      "terminal.create",
    ),
  ).toBe(true);
  state.db.close();
});

test("the active sessions are listed, the oldest first, and counted per person; ended ones and those of nobody count for no one", async () => {
  const stateDir = await createTempDir(".deckterm-c1-active-state-");
  const projectRoot = await createTempDir(".deckterm-c1-active-root-");
  const { db } = await initializeFoundationState({
    stateDir,
    allowedFileRoots: [projectRoot],
    env: {},
  });
  expect(listActiveSessionIds(db)).toEqual([]);
  expect(countActiveSessionsByPerson(db)).toEqual(new Map());
  for (const [id, actorUserId, minute] of [
    ["second", "user_a", "02"],
    ["first", "user_b", "01"],
    ["third", "user_a", "03"],
    ["nobodys", null, "04"],
    ["ended", "user_a", "00"],
    ["only_ended", "user_c", "00"],
  ] as const) {
    recordTerminalSession(db, {
      id,
      actorUserId,
      cwd: projectRoot,
      status: "active",
      now: new Date(`2026-05-13T10:${minute}:00Z`),
    });
  }
  markTerminalSessionEnded(db, "ended");
  markTerminalSessionEnded(db, "only_ended");
  expect(listActiveSessionIds(db)).toEqual(["first", "second", "third", "nobodys"]);
  expect(countActiveSessionsByPerson(db)).toEqual(new Map([["user_a", 2], ["user_b", 1]]));
  db.close();
});

test("the sessions due to close are the active ones whose deadline has passed, the longest overdue first", async () => {
  const stateDir = await createTempDir(".deckterm-c1-due-state-");
  const projectRoot = await createTempDir(".deckterm-c1-due-root-");
  const { db } = await initializeFoundationState({
    stateDir,
    allowedFileRoots: [projectRoot],
    env: {},
  });
  const at = (time: string) => new Date(`2026-05-13T${time}Z`);
  for (const id of ["none", "later", "due", "overdue", "exact", "ended"]) {
    recordTerminalSession(db, { id, cwd: projectRoot, status: "active" });
  }
  scheduleTerminalSessionTermination(db, "later", at("10:15:01"));
  scheduleTerminalSessionTermination(db, "due", at("10:14:00"));
  scheduleTerminalSessionTermination(db, "overdue", at("09:00:00"));
  scheduleTerminalSessionTermination(db, "exact", at("10:15:00"));
  scheduleTerminalSessionTermination(db, "ended", at("09:00:00"));
  markTerminalSessionEnded(db, "ended");
  expect(listSessionIdsDueToClose(db, at("10:15:00"))).toEqual(["overdue", "due", "exact"]);
  cancelTerminalSessionTermination(db, "due");
  expect(listSessionIdsDueToClose(db, at("10:15:00"))).toEqual(["overdue", "exact"]);
  db.close();
});

test("the active sessions of a person, and those of disabled people that are not brokered", async () => {
  const stateDir = await createTempDir(".deckterm-c1-revoked-state-");
  const { db } = await initializeFoundationState({ stateDir, allowedFileRoots: [], env: {} });
  const person = (subject: string) =>
    createInvitedUser(
      db,
      { provider: "cloudflare_access", issuer: "test-team", subject, role: "member" },
      {},
    ).user.id;
  const ada = person("ada-sub");
  const bob = person("bob-sub");
  const row = (
    id: string,
    actorUserId: string | null,
    execKind: "legacy" | "brokered" | null = null,
  ) => recordTerminalSession(db, { id, actorUserId, cwd: "/tmp", status: "active", execKind });
  row("a-old", ada);
  row("a-shared", ada, "legacy");
  row("a-brokered", ada, "brokered");
  row("a-ended", ada, "legacy");
  markTerminalSessionEnded(db, "a-ended");
  row("b-shared", bob, "legacy");
  row("nobody", null, "legacy");
  row("no-account", "someone-without-a-row", "legacy");

  expect(listActiveSharedSessionIds(db, ada).sort()).toEqual(["a-old", "a-shared"]);
  expect(countActiveTerminalSessions(db, ada)).toBe(3);
  expect(countActiveTerminalSessions(db, "someone-else")).toBe(0);

  expect(listSharedSessionsOfDisabledPeople(db)).toEqual([]);
  setUserDisabled(db, { userId: ada, disabled: true });
  expect(
    listSharedSessionsOfDisabledPeople(db).sort((a, b) => a.id.localeCompare(b.id)),
  ).toEqual([
    { id: "a-old", userId: ada },
    { id: "a-shared", userId: ada },
  ]);
  setUserDisabled(db, { userId: ada, disabled: false });
  expect(listSharedSessionsOfDisabledPeople(db)).toEqual([]);
  db.close();
});
