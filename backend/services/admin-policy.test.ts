import { Database } from "bun:sqlite";
import { expect, test } from "bun:test";
import {
  grantScopedCapability,
  markTerminalSessionEnded,
  migrateFoundationDb,
  recordTerminalSession,
} from "./foundation-state";
import {
  adminPolicyBootLine,
  countAdminPolicy,
  countForeignPersonSessions,
  countIgnoredTerminalGrants,
  evaluateAdminPolicyCheck,
  serializeRecordedSessionForAdmin,
  serializeSessionForAdmin,
  terminalEndedFrame,
} from "./admin-policy";

// Pure tests for the "an administrator sees and ends" slices
// (docs/plans/2026-12-12-admin-see-and-end.md): a plain in-memory database,
// no server, no foundation singleton.

function freshDb(): Database {
  const db = new Database(":memory:");
  migrateFoundationDb(db);
  return db;
}

function addUser(
  db: Database,
  id: string,
  role: "owner" | "admin" | "member",
  disabled = false,
) {
  const now = new Date("2026-12-12T09:00:00Z").toISOString();
  db.query(
    `INSERT INTO users (id, email, display_name, role, disabled, created_at, updated_at)
     VALUES (?, NULL, ?, ?, ?, ?, ?)`,
  ).run(id, `Name of ${id}`, role, disabled ? 1 : 0, now, now);
}

function addSession(db: Database, id: string, actorUserId: string | null) {
  recordTerminalSession(db, { id, actorUserId, cwd: "/srv/work" });
}

// ---------------------------------------------------------------------------
// Slice 1: counting.
// ---------------------------------------------------------------------------

test("countForeignPersonSessions: 0 on a one-person state with legacy, test-actor and own rows", () => {
  const db = freshDb();
  addUser(db, "owner_1", "owner");
  addSession(db, "t_own", "owner_1");
  addSession(db, "t_legacy", "legacy-raw-actor");
  addSession(db, "t_null", null);
  addSession(db, "t_e2e", "e2e-run:abc123:anonymous");
  addSession(db, "t_tunnel", "tunnel");

  const result = countForeignPersonSessions(db, [
    { id: "t_own", ownerId: "owner_1" },
    { id: "t_live_unrecorded_own", ownerId: "owner_1" },
    { id: "t_live_e2e", ownerId: "e2e-run:abc123:anonymous" },
  ]);
  expect(result).toEqual({ total: 0, perAdmin: { owner_1: 0 } });
  expect(countIgnoredTerminalGrants(db)).toBe(0);
  // The start-up line names the count per administrator (user ids only).
  expect(
    adminPolicyBootLine(
      countAdminPolicy(db, [{ id: "t_own", ownerId: "owner_1" }]),
    ),
  ).toBe(
    "[admin-policy] sessions of other people, per administrator: owner_1=0; terminal grants on other people's terminals: 0",
  );
  db.close();
});

test("countForeignPersonSessions: counts another person's live and active rows per owner and admin, never ended rows", () => {
  const db = freshDb();
  addUser(db, "owner_1", "owner");
  addUser(db, "admin_1", "admin");
  addUser(db, "admin_off", "admin", true);
  addUser(db, "member_1", "member");
  addSession(db, "t_member_active", "member_1");
  addSession(db, "t_member_ended", "member_1");
  markTerminalSessionEnded(db, "t_member_ended");
  addSession(db, "t_admin_active", "admin_1");
  addSession(db, "t_owner_active", "owner_1");
  addSession(db, "t_legacy", "legacy-raw-actor");

  const result = countForeignPersonSessions(db, [
    // Live and recorded: counted once.
    { id: "t_member_active", ownerId: "member_1" },
    // Live, not recorded (yet): the live owner counts.
    { id: "t_member_live", ownerId: "member_1" },
  ]);
  // owner_1: t_member_active, t_member_live, t_admin_active.
  // admin_1: t_member_active, t_member_live, t_owner_active.
  // A disabled admin is not counted; the ended and legacy rows never are.
  expect(result).toEqual({
    total: 4,
    perAdmin: { owner_1: 3, admin_1: 3 },
  });

  // Without live terminals (a copy of a database, no server): rows only.
  expect(countForeignPersonSessions(db)).toEqual({
    total: 3,
    perAdmin: { owner_1: 2, admin_1: 2 },
  });
  // The start-up line and the audit row carry the same per-administrator
  // numbers, in user id order; the total stays in the audit row only.
  const counts = countAdminPolicy(db, [
    { id: "t_member_active", ownerId: "member_1" },
    { id: "t_member_live", ownerId: "member_1" },
  ]);
  expect(counts).toEqual({
    foreignSessions: 4,
    perAdmin: { owner_1: 3, admin_1: 3 },
    ignoredGrants: 0,
  });
  expect(adminPolicyBootLine(counts)).toBe(
    "[admin-policy] sessions of other people, per administrator: admin_1=3, owner_1=3; terminal grants on other people's terminals: 0",
  );
  db.close();
});

test("countIgnoredTerminalGrants: counts attach, write and manage grants on another existing person's terminal, not on terminals of no person", () => {
  const db = freshDb();
  addUser(db, "owner_1", "owner");
  addUser(db, "member_1", "member");
  addUser(db, "member_2", "member");
  addSession(db, "t_member_1", "member_1");
  addSession(db, "t_member_2", "member_2");
  addSession(db, "t_legacy", "legacy-raw-actor");

  const grant = (userId: string, capability: string, resourceId: string) =>
    grantScopedCapability(db, {
      userId,
      capability: capability as never,
      resourceType: "terminal",
      resourceId,
    });
  // Counted: another existing person's terminal.
  grant("member_2", "terminal.attach", "t_member_1");
  grant("member_2", "terminal.write", "t_member_1");
  grant("member_1", "terminal.manage", "t_member_2");
  // Not counted: the grantee's own terminal, a terminal of no person, a
  // capability the rule does not touch, a terminal id that is not recorded.
  grant("member_1", "terminal.attach", "t_member_1");
  grant("member_2", "terminal.attach", "t_legacy");
  grant("member_2", "terminal.create", "t_member_1");
  grant("member_2", "terminal.attach", "t_not_recorded");
  grantScopedCapability(db, {
    userId: "member_2",
    capability: "root.use",
    resourceType: "root",
    resourceId: "root_1",
  });

  expect(countIgnoredTerminalGrants(db)).toBe(3);
  db.close();
});

test("evaluateAdminPolicyCheck: ok at zero, warning naming both counts otherwise", () => {
  const zero = evaluateAdminPolicyCheck({
    foreignSessions: 0,
    perAdmin: { owner_1: 0 },
    ignoredGrants: 0,
    isolation: false,
    personCount: 1,
    names: { owner_1: "Owner One" },
  });
  expect(zero.id).toBe("admin-see-and-end");
  expect(zero.status).toBe("ok");

  // A leftover admin row beside the owner: the numbers per administrator
  // show whose view the sessions are foreign to. The detail names each
  // administrator by display name and user id, never by e-mail address.
  const counted = evaluateAdminPolicyCheck({
    foreignSessions: 2,
    perAdmin: { owner_1: 0, admin_old: 2 },
    ignoredGrants: 5,
    isolation: false,
    personCount: 3,
    names: { owner_1: "Owner One", admin_old: null },
  });
  expect(counted.id).toBe("admin-see-and-end");
  expect(counted.status).toBe("warning");
  expect(counted.message).toContain(
    "sessions of other people, per administrator: admin_old=2, Owner One (owner_1)=0",
  );
  expect(counted.message).toContain(
    "terminal grants on other people's terminals: 5",
  );
  expect(counted.raw).toBe(
    "sessions of other people, per administrator: admin_old=2, owner_1=0; terminal grants on other people's terminals: 5",
  );

  // Design section 6: with per-user isolation on and more than one person,
  // the rule is the intended state, so the counts are reported as ok.
  const isolated = evaluateAdminPolicyCheck({
    foreignSessions: 2,
    perAdmin: { owner_1: 0, admin_old: 2 },
    ignoredGrants: 5,
    isolation: true,
    personCount: 3,
    names: { owner_1: "Owner One", admin_old: null },
  });
  expect(isolated.status).toBe("ok");
  expect(isolated.message).toContain(
    "sessions of other people, per administrator: admin_old=2, Owner One (owner_1)=0",
  );
});

// ---------------------------------------------------------------------------
// Slice 4: the frame the person's sockets get.
// ---------------------------------------------------------------------------

test("terminalEndedFrame: names the administrator and nothing else", () => {
  const frame = terminalEndedFrame("administrator");
  expect(typeof frame).toBe("string");
  const parsed = JSON.parse(frame);
  expect(parsed).toEqual({ type: "terminal_ended", by: "administrator" });
  expect(Object.keys(parsed).sort()).toEqual(["by", "type"]);
});

test("terminalEndedFrame: names another person when the caller is not an administrator, and nothing else", () => {
  const parsed = JSON.parse(terminalEndedFrame("another-person"));
  expect(parsed).toEqual({ type: "terminal_ended", by: "another-person" });
  expect(Object.keys(parsed).sort()).toEqual(["by", "type"]);
  // Anything else never reaches the frame as written.
  expect(
    JSON.parse(terminalEndedFrame("SECRET-free-text" as never)).by,
  ).toBe("another-person");
});

// ---------------------------------------------------------------------------
// Slice 5: the administrator's session list.
// ---------------------------------------------------------------------------

const ALLOWED_KEYS = [
  "agentName",
  "attached",
  "connected",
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

function richTerminal(overrides: Record<string, unknown> = {}) {
  return {
    id: "term_1",
    cwd: "/srv/projects/client-a/src",
    cols: 120,
    rows: 40,
    createdAt: 1_765_530_000_123,
    lastActivityAt: 1_765_530_100_000,
    lastOutputAt: 1_765_530_190_999,
    ownerId: "member_1",
    ownerEmail: "SECRET-owner-email",
    sessionName: "SECRET-session-name",
    running: true,
    lastExitCode: 42,
    agentName: "claude",
    agentState: "responding",
    agentStatusRecord: {
      agentName: "claude",
      status: "blocked",
      rule: "SECRET-rule",
      changedAt: 1,
      rulesVersion: "v1",
    },
    attention: { attention: "SECRET-attention", progress: "SECRET-progress" },
    agentOscTitle: "SECRET-title",
    agentOscProgress: "4;1;77",
    recentTools: [{ name: "SECRET-tool", summary: "SECRET-summary", at: 1 }],
    ports: [31337],
    scrollback: ["SECRET-scrollback"],
    lastTmuxCapture: "SECRET-capture",
    attachedOperator: "SECRET-operator",
    ...overrides,
  };
}

const ROOTS = [
  { name: "home", path: "/srv" },
  { name: "projects", path: "/srv/projects" },
];

const PERSON = {
  id: "member_1",
  displayName: "Member One",
  email: null,
  role: "member",
  disabled: false,
};

test("serializeSessionForAdmin: emits exactly the allow-listed keys", () => {
  const row = serializeSessionForAdmin(richTerminal() as never, {
    ownerId: "member_1",
    person: PERSON as never,
    roots: ROOTS,
    attached: true,
  });
  expect(Object.keys(row).sort()).toEqual(ALLOWED_KEYS);
  expect(row).toEqual({
    id: "term_1",
    userId: "member_1",
    displayName: "Member One",
    email: null,
    startedAt: 1_765_530_000_123,
    // max(lastActivityAt, lastOutputAt), rounded down to the minute.
    lastActivityAt: 1_765_530_180_000,
    agentName: "claude",
    status: "needs-you",
    running: true,
    folder: "projects",
    attached: true,
    connected: true,
  });
  const text = JSON.stringify(row);
  expect(text).not.toContain("SECRET");
  expect(text).not.toContain("31337");
  expect(text).not.toContain("4;1;77");
  expect(text).not.toContain("/srv");
});

test("serializeRecordedSessionForAdmin: a session no terminal is connected to has the same keys, with what its row holds", () => {
  const recorded = {
    id: "term_2",
    actorUserId: "member_1",
    rootId: "SECRET-root-id",
    cwd: "/srv/projects/client-a/src",
    status: "active",
    createdAt: "2026-12-12T10:00:00.123Z",
    updatedAt: "2026-12-12T10:05:59.999Z",
    endedAt: null,
    terminationScheduledAt: "2026-12-12T11:00:00.000Z",
    lastEventId: 31337,
    execKind: "brokered",
    osUid: 31337,
    agentName: "codex",
    agentSessionId: "SECRET-conversation",
    agentCwd: "/srv/SECRET-agent-folder",
    agentSessionUpdatedAt: "2026-12-12T10:04:00.000Z",
    agentResumeReservedAt: null,
  };
  const row = serializeRecordedSessionForAdmin(recorded as never, {
    person: PERSON as never,
    roots: ROOTS,
  });
  expect(Object.keys(row).sort()).toEqual(ALLOWED_KEYS);
  expect(row).toEqual({
    id: "term_2",
    userId: "member_1",
    displayName: "Member One",
    email: null,
    startedAt: Date.parse("2026-12-12T10:00:00.123Z"),
    // The row's last change, rounded down to the minute.
    lastActivityAt: Date.parse("2026-12-12T10:05:00.000Z"),
    agentName: "codex",
    status: null,
    running: false,
    folder: "projects",
    attached: false,
    connected: false,
  });
  const text = JSON.stringify(row);
  expect(text).not.toContain("SECRET");
  expect(text).not.toContain("31337");
  expect(text).not.toContain("/srv");

  // A session of nobody, with an agent name and times nobody can read.
  const bare = serializeRecordedSessionForAdmin(
    { ...recorded, actorUserId: null, agentName: "SECRET-agent", createdAt: "", updatedAt: "" } as never,
    { person: null, roots: [] },
  );
  expect(bare).toEqual({
    id: "term_2",
    userId: "",
    displayName: null,
    email: null,
    startedAt: 0,
    lastActivityAt: 0,
    agentName: null,
    status: null,
    running: false,
    folder: null,
    attached: false,
    connected: false,
  });
});

test("serializeSessionForAdmin: folder is the allowed root's name, never the path", () => {
  const folderOf = (cwd: string) =>
    serializeSessionForAdmin(richTerminal({ cwd }) as never, {
      ownerId: "member_1",
      person: null,
      roots: ROOTS,
      attached: false,
    }).folder;
  expect(folderOf("/srv/projects/client-a/src")).toBe("projects");
  expect(folderOf("/srv/projects")).toBe("projects");
  expect(folderOf("/srv/projects-old/x")).toBe("home");
  expect(folderOf("/srv")).toBe("home");
  expect(folderOf("/elsewhere/private")).toBeNull();
  expect(folderOf("")).toBeNull();

  // A root's name is carried only as a plain label: no slash, no backslash,
  // at most 64 characters (the filesystem root is named "/").
  const labelOf = (name: string) =>
    serializeSessionForAdmin(richTerminal({ cwd: "/data/x" }) as never, {
      ownerId: "member_1",
      person: null,
      roots: [{ name, path: "/data" }],
      attached: false,
    }).folder;
  expect(labelOf("/")).toBeNull();
  expect(labelOf("srv/data")).toBeNull();
  expect(labelOf("C:\\data")).toBeNull();
  expect(labelOf("a".repeat(65))).toBeNull();
  expect(labelOf("a".repeat(64))).toBe("a".repeat(64));
  expect(labelOf("data")).toBe("data");
});

test("serializeSessionForAdmin: status is working, needs-you, idle or null", () => {
  const statusOf = (overrides: Record<string, unknown>) =>
    serializeSessionForAdmin(richTerminal(overrides) as never, {
      ownerId: "member_1",
      person: null,
      roots: ROOTS,
      attached: false,
    }).status;
  const record = (status: unknown, agentName: unknown = "claude") => ({
    agentStatusRecord: { agentName, status, rule: null, changedAt: null },
  });
  expect(statusOf(record("working"))).toBe("working");
  expect(statusOf(record("blocked"))).toBe("needs-you");
  expect(statusOf(record("idle"))).toBe("idle");
  // No committed screen status yet: the output phase decides.
  expect(statusOf({ ...record(null), agentState: "thinking" })).toBe("working");
  expect(statusOf({ ...record(null), agentState: null })).toBeNull();
  // No agent at all.
  expect(
    statusOf({ ...record(null, null), agentName: null, agentState: null }),
  ).toBeNull();
  // Anything outside the enum never passes through.
  expect(statusOf(record("SECRET-free-text"))).toBeNull();
});
