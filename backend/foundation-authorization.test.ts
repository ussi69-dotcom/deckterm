import { afterEach, expect, test } from "bun:test";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { join } from "node:path";
import {
  bootstrapFirstAdmin,
  createInvitedUser,
  grantScopedCapability,
  hasScopedGrant,
  initializeFoundationState,
  recordTerminalSession,
  setUserDisabled,
  setUserRole,
} from "./services/foundation-state";
import {
  authorizeTerminalSessionAccess,
  getRouteCapability,
  isTrustedActorSourceForIsolation,
  resolveExecutionContext,
  roleImpliesCapability,
} from "./services/foundation-authorization";

// Direct-DB tests for B3 S2 (precedence wiring): only foundation-state +
// foundation-authorization are imported — never server.ts — mirroring
// foundation-users-state.test.ts's style so this file has no dependency on
// the foundationStatePromise singleton and can run in the first (big)
// test:unit invocation alongside every other non-server.ts-importing file.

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

// ---------------------------------------------------------------------------
// roleImpliesCapability: pure function, 5 capabilities x 3 roles + an
// unknown capability.
// ---------------------------------------------------------------------------

const FIVE_CAPABILITIES = [
  "terminal.create",
  "terminal.attach",
  "terminal.write",
  "terminal.manage",
  "root.use",
] as const;

test("roleImpliesCapability: owner and admin imply exactly the five bundle capabilities; member implies none", () => {
  for (const capability of FIVE_CAPABILITIES) {
    expect(roleImpliesCapability("owner", capability)).toBe(true);
    expect(roleImpliesCapability("admin", capability)).toBe(true);
    expect(roleImpliesCapability("member", capability)).toBe(false);
  }
});

test("roleImpliesCapability: an unknown capability is false for every role", () => {
  expect(roleImpliesCapability("owner", "os_mapping.manage")).toBe(false);
  expect(roleImpliesCapability("admin", "os_mapping.manage")).toBe(false);
  expect(roleImpliesCapability("member", "os_mapping.manage")).toBe(false);
});

// ---------------------------------------------------------------------------
// authorizeTerminalSessionAccess precedence matrix.
// ---------------------------------------------------------------------------

test("authorizeTerminalSessionAccess: disabled owner is denied their own terminal (user_disabled wins over the owner short-circuit)", async () => {
  const stateDir = await createTempDir(".deckterm-b3-authz-disabled-owner-");
  const state = await initializeFoundationState({
    stateDir,
    allowedFileRoots: [],
    env: {},
    now: new Date(),
  });
  const token = (
    await readFile(join(stateDir, "bootstrap-token"), "utf8")
  ).trim();
  const bootstrapped = await bootstrapFirstAdmin({
    state,
    stateDir,
    actorUserId: "user_owner_disabled_test",
    actorEmail: "owner@example.com",
    token,
    env: {},
    now: new Date(),
  });
  expect(bootstrapped.ok).toBe(true);
  const ownerId = "user_owner_disabled_test";

  recordTerminalSession(state.db, {
    id: "term_owned",
    actorUserId: ownerId,
    cwd: "/tmp",
    now: new Date(),
  });

  // Enabled: owner short-circuit allows.
  expect(
    authorizeTerminalSessionAccess(state.db, {
      actorUserId: ownerId,
      terminalId: "term_owned",
      capability: "terminal.attach",
    }),
  ).toEqual({ allow: true, reason: "owner" });

  setUserDisabled(state.db, { userId: ownerId, disabled: true });

  // Disabled: denied even though they own the terminal.
  expect(
    authorizeTerminalSessionAccess(state.db, {
      actorUserId: ownerId,
      terminalId: "term_owned",
      capability: "terminal.attach",
    }),
  ).toEqual({ allow: false, reason: "user_disabled" });

  state.db.close();
});

test("authorizeTerminalSessionAccess: enabled owner is allowed their own terminal", async () => {
  const stateDir = await createTempDir(".deckterm-b3-authz-owner-");
  const state = await initializeFoundationState({
    stateDir,
    allowedFileRoots: [],
    env: {},
    now: new Date("2026-07-03T14:10:00Z"),
  });
  const { user } = createInvitedUser(state.db, {
    provider: "cloudflare_access",
    issuer: "team.cloudflareaccess.com",
    subject: "cf-owner-sub-2",
    role: "member",
  });
  recordTerminalSession(state.db, {
    id: "term_owned",
    actorUserId: user.id,
    cwd: "/tmp",
    now: new Date("2026-07-03T14:11:00Z"),
  });

  expect(
    authorizeTerminalSessionAccess(state.db, {
      actorUserId: user.id,
      terminalId: "term_owned",
      capability: "terminal.manage",
    }),
  ).toEqual({ allow: true, reason: "owner" });

  state.db.close();
});

// Admin see-and-end rule (docs/plans/2026-12-12-admin-see-and-end.md, U1):
// replaces "admin with NO materialized grants is allowed via role_bundle for
// attach/write/manage" — the terminal belongs to an existing person, so the
// role bundle no longer reaches its content.
test("authorizeTerminalSessionAccess: admin is refused attach/write/manage on another person's terminal (foreign_person_terminal)", async () => {
  const stateDir = await createTempDir(".deckterm-b3-authz-admin-bundle-");
  const state = await initializeFoundationState({
    stateDir,
    allowedFileRoots: [],
    env: {},
    now: new Date("2026-07-03T14:20:00Z"),
  });
  const { user: admin } = createInvitedUser(state.db, {
    provider: "cloudflare_access",
    issuer: "team.cloudflareaccess.com",
    subject: "cf-admin-sub",
    role: "admin",
  });
  const { user: owner } = createInvitedUser(state.db, {
    provider: "cloudflare_access",
    issuer: "team.cloudflareaccess.com",
    subject: "cf-owner-sub-3",
    role: "member",
  });
  recordTerminalSession(state.db, {
    id: "term_of_owner",
    actorUserId: owner.id,
    cwd: "/tmp",
    now: new Date("2026-07-03T14:21:00Z"),
  });

  for (const capability of [
    "terminal.attach",
    "terminal.write",
    "terminal.manage",
  ] as const) {
    expect(
      authorizeTerminalSessionAccess(state.db, {
        actorUserId: admin.id,
        terminalId: "term_of_owner",
        capability,
      }),
    ).toEqual({ allow: false, reason: "foreign_person_terminal" });
  }

  state.db.close();
});

// Admin see-and-end: on another existing person's terminal the reason is now
// foreign_person_terminal (as U9); a terminal of no person keeps
// missing_capability.
test("authorizeTerminalSessionAccess: member without a grant is denied (foreign_person_terminal on another person's terminal, missing_capability on a terminal of no person)", async () => {
  const stateDir = await createTempDir(".deckterm-b3-authz-member-denied-");
  const state = await initializeFoundationState({
    stateDir,
    allowedFileRoots: [],
    env: {},
    now: new Date("2026-07-03T14:30:00Z"),
  });
  const { user: member } = createInvitedUser(state.db, {
    provider: "cloudflare_access",
    issuer: "team.cloudflareaccess.com",
    subject: "cf-member-sub",
    role: "member",
  });
  const { user: owner } = createInvitedUser(state.db, {
    provider: "cloudflare_access",
    issuer: "team.cloudflareaccess.com",
    subject: "cf-owner-sub-4",
    role: "member",
  });
  recordTerminalSession(state.db, {
    id: "term_of_owner_2",
    actorUserId: owner.id,
    cwd: "/tmp",
    now: new Date("2026-07-03T14:31:00Z"),
  });
  recordTerminalSession(state.db, {
    id: "term_of_no_person_2",
    actorUserId: "legacy-raw-actor",
    cwd: "/tmp",
    now: new Date("2026-07-03T14:31:00Z"),
  });

  expect(
    authorizeTerminalSessionAccess(state.db, {
      actorUserId: member.id,
      terminalId: "term_of_owner_2",
      capability: "terminal.attach",
    }),
  ).toEqual({ allow: false, reason: "foreign_person_terminal" });
  expect(
    authorizeTerminalSessionAccess(state.db, {
      actorUserId: member.id,
      terminalId: "term_of_no_person_2",
      capability: "terminal.attach",
    }),
  ).toEqual({ allow: false, reason: "missing_capability" });

  state.db.close();
});

// U6: replaces "member with an exact scoped grant is allowed", whose
// terminal belongs to an existing member: such a grant no longer counts.
test("authorizeTerminalSessionAccess: a grant on another person's terminal does not count (foreign_person_terminal)", async () => {
  const stateDir = await createTempDir(".deckterm-b3-authz-member-granted-");
  const state = await initializeFoundationState({
    stateDir,
    allowedFileRoots: [],
    env: {},
    now: new Date("2026-07-03T14:40:00Z"),
  });
  const { user: member } = createInvitedUser(state.db, {
    provider: "cloudflare_access",
    issuer: "team.cloudflareaccess.com",
    subject: "cf-member-sub-2",
    role: "member",
  });
  const { user: owner } = createInvitedUser(state.db, {
    provider: "cloudflare_access",
    issuer: "team.cloudflareaccess.com",
    subject: "cf-owner-sub-5",
    role: "member",
  });
  recordTerminalSession(state.db, {
    id: "term_of_owner_3",
    actorUserId: owner.id,
    cwd: "/tmp",
    now: new Date("2026-07-03T14:41:00Z"),
  });
  grantScopedCapability(state.db, {
    userId: member.id,
    capability: "terminal.attach",
    resourceType: "terminal",
    resourceId: "term_of_owner_3",
  });

  expect(
    authorizeTerminalSessionAccess(state.db, {
      actorUserId: member.id,
      terminalId: "term_of_owner_3",
      capability: "terminal.attach",
    }),
  ).toEqual({ allow: false, reason: "foreign_person_terminal" });

  state.db.close();
});

test("authorizeTerminalSessionAccess: a disabled member with a matching grant is still denied", async () => {
  const stateDir = await createTempDir(".deckterm-b3-authz-disabled-member-");
  const state = await initializeFoundationState({
    stateDir,
    allowedFileRoots: [],
    env: {},
    now: new Date("2026-07-03T14:50:00Z"),
  });
  const { user: member } = createInvitedUser(state.db, {
    provider: "cloudflare_access",
    issuer: "team.cloudflareaccess.com",
    subject: "cf-member-sub-3",
    role: "member",
  });
  const { user: owner } = createInvitedUser(state.db, {
    provider: "cloudflare_access",
    issuer: "team.cloudflareaccess.com",
    subject: "cf-owner-sub-6",
    role: "member",
  });
  recordTerminalSession(state.db, {
    id: "term_of_owner_4",
    actorUserId: owner.id,
    cwd: "/tmp",
    now: new Date("2026-07-03T14:51:00Z"),
  });
  grantScopedCapability(state.db, {
    userId: member.id,
    capability: "terminal.attach",
    resourceType: "terminal",
    resourceId: "term_of_owner_4",
  });
  setUserDisabled(state.db, { userId: member.id, disabled: true });

  expect(
    authorizeTerminalSessionAccess(state.db, {
      actorUserId: member.id,
      terminalId: "term_of_owner_4",
      capability: "terminal.attach",
    }),
  ).toEqual({ allow: false, reason: "user_disabled" });

  state.db.close();
});

test("authorizeTerminalSessionAccess: an actor with no users row but a grant row keyed on its id is still allowed on a terminal of no person (grandfathered path unchanged, granted)", async () => {
  const stateDir = await createTempDir(".deckterm-b3-authz-grandfathered-");
  const state = await initializeFoundationState({
    stateDir,
    allowedFileRoots: [],
    env: {},
    now: new Date("2026-07-03T15:00:00Z"),
  });
  recordTerminalSession(state.db, {
    id: "term_of_owner_5",
    actorUserId: "legacy-raw-actor",
    cwd: "/tmp",
    now: new Date("2026-07-03T15:01:00Z"),
  });

  // A grant row keyed on a raw actor id with no corresponding `users` row —
  // the pre-B3 shape for an actor that was never bootstrapped/invited.
  // scoped_grants has FK(user_id) REFERENCES users(id); this simulates a
  // legacy DB where that constraint predates the FK (or was relaxed).
  state.db.exec("PRAGMA foreign_keys = OFF");
  grantScopedCapability(state.db, {
    userId: "orphan_actor_id",
    capability: "terminal.attach",
    resourceType: "terminal",
    resourceId: "term_of_owner_5",
  });
  state.db.exec("PRAGMA foreign_keys = ON");

  expect(
    authorizeTerminalSessionAccess(state.db, {
      actorUserId: "orphan_actor_id",
      terminalId: "term_of_owner_5",
      capability: "terminal.attach",
    }),
  ).toEqual({ allow: true, reason: "granted" });

  state.db.close();
});

// Admin see-and-end (design 5A): the same grandfathered grant on an existing
// person's terminal no longer counts.
test("authorizeTerminalSessionAccess: an actor with no users row and a grant row keyed on its id is refused on an existing person's terminal (foreign_person_terminal)", async () => {
  const stateDir = await createTempDir(".deckterm-b3-authz-grandfathered-person-");
  const state = await initializeFoundationState({
    stateDir,
    allowedFileRoots: [],
    env: {},
    now: new Date("2026-07-03T15:00:00Z"),
  });
  const { user: owner } = createInvitedUser(state.db, {
    provider: "cloudflare_access",
    issuer: "team.cloudflareaccess.com",
    subject: "cf-owner-sub-7",
    role: "member",
  });
  recordTerminalSession(state.db, {
    id: "term_of_owner_5",
    actorUserId: owner.id,
    cwd: "/tmp",
    now: new Date("2026-07-03T15:01:00Z"),
  });

  // A grant row keyed on a raw actor id with no corresponding `users` row —
  // the pre-B3 shape for an actor that was never bootstrapped/invited.
  // scoped_grants has FK(user_id) REFERENCES users(id); this simulates a
  // legacy DB where that constraint predates the FK (or was relaxed).
  state.db.exec("PRAGMA foreign_keys = OFF");
  grantScopedCapability(state.db, {
    userId: "orphan_actor_id",
    capability: "terminal.attach",
    resourceType: "terminal",
    resourceId: "term_of_owner_5",
  });
  state.db.exec("PRAGMA foreign_keys = ON");

  expect(
    authorizeTerminalSessionAccess(state.db, {
      actorUserId: "orphan_actor_id",
      terminalId: "term_of_owner_5",
      capability: "terminal.attach",
    }),
  ).toEqual({ allow: false, reason: "foreign_person_terminal" });

  state.db.close();
});

// ---------------------------------------------------------------------------
// Admin see-and-end rule (docs/plans/2026-12-12-admin-see-and-end.md, slice 2):
// on another existing person's terminal, owner and admin may end it but not
// attach, write or manage; terminals of no person keep today's rules.
// ---------------------------------------------------------------------------

async function setupPeople(prefix: string) {
  const stateDir = await createTempDir(prefix);
  const state = await initializeFoundationState({
    stateDir,
    allowedFileRoots: [],
    env: {},
    now: new Date("2026-12-12T09:00:00Z"),
  });
  const person = (subject: string, role: "admin" | "member" | "owner") => {
    const { user } = createInvitedUser(state.db, {
      provider: "cloudflare_access",
      issuer: "team.cloudflareaccess.com",
      subject,
      role: role === "owner" ? "member" : role,
    });
    if (role === "owner") setUserRole(state.db, { userId: user.id, role: "owner" });
    return user.id;
  };
  const terminal = (id: string, actorUserId: string) =>
    recordTerminalSession(state.db, {
      id,
      actorUserId,
      cwd: "/tmp",
      now: new Date("2026-12-12T09:01:00Z"),
    });
  return { state, person, terminal };
}

const CONTENT_CAPABILITIES = [
  "terminal.attach",
  "terminal.write",
  "terminal.manage",
] as const;

test("authorizeTerminalSessionAccess: owner role is refused attach/write/manage on another person's terminal", async () => {
  const { state, person, terminal } = await setupPeople(
    ".deckterm-see-end-u2-",
  );
  const owner = person("u2-owner", "owner");
  const member = person("u2-member", "member");
  terminal("term_u2", member);

  for (const capability of CONTENT_CAPABILITIES) {
    expect(
      authorizeTerminalSessionAccess(state.db, {
        actorUserId: owner,
        terminalId: "term_u2",
        capability,
      }),
    ).toEqual({ allow: false, reason: "foreign_person_terminal" });
  }
  state.db.close();
});

test("authorizeTerminalSessionAccess: owner and admin may end another person's terminal (terminal.end, role_end)", async () => {
  const { state, person, terminal } = await setupPeople(
    ".deckterm-see-end-u3-",
  );
  const owner = person("u3-owner", "owner");
  const admin = person("u3-admin", "admin");
  const member = person("u3-member", "member");
  terminal("term_u3", member);

  for (const actorUserId of [owner, admin]) {
    expect(
      authorizeTerminalSessionAccess(state.db, {
        actorUserId,
        terminalId: "term_u3",
        capability: "terminal.end",
      }),
    ).toEqual({ allow: true, reason: "role_end" });
  }
  state.db.close();
});

test("authorizeTerminalSessionAccess: the terminal's own person passes attach, write, manage and end", async () => {
  const { state, person, terminal } = await setupPeople(
    ".deckterm-see-end-u4-",
  );
  const member = person("u4-member", "member");
  terminal("term_u4", member);

  for (const capability of [...CONTENT_CAPABILITIES, "terminal.end"] as const) {
    expect(
      authorizeTerminalSessionAccess(state.db, {
        actorUserId: member,
        terminalId: "term_u4",
        capability,
      }),
    ).toEqual({ allow: true, reason: "owner" });
  }
  state.db.close();
});

test("authorizeTerminalSessionAccess: a terminal of no person keeps the role bundle for attach, write and manage", async () => {
  const { state, person, terminal } = await setupPeople(
    ".deckterm-see-end-u5-",
  );
  const owner = person("u5-owner", "owner");
  const admin = person("u5-admin", "admin");
  // Legacy row, test actor and tunnel actor: no users row behind them.
  terminal("term_u5_legacy", "legacy-raw-actor");
  terminal("term_u5_e2e", "e2e-run:abc123:anonymous");
  terminal("term_u5_tunnel", "tunnel");

  for (const terminalId of ["term_u5_legacy", "term_u5_e2e", "term_u5_tunnel"]) {
    for (const actorUserId of [owner, admin]) {
      for (const capability of CONTENT_CAPABILITIES) {
        expect(
          authorizeTerminalSessionAccess(state.db, {
            actorUserId,
            terminalId,
            capability,
          }),
        ).toEqual({ allow: true, reason: "role_bundle" });
      }
    }
  }
  state.db.close();
});

test("authorizeTerminalSessionAccess: a grant on a terminal of no person still counts", async () => {
  const { state, person, terminal } = await setupPeople(
    ".deckterm-see-end-u7-",
  );
  const member = person("u7-member", "member");
  terminal("term_u7", "legacy-raw-actor");
  grantScopedCapability(state.db, {
    userId: member,
    capability: "terminal.attach",
    resourceType: "terminal",
    resourceId: "term_u7",
  });

  expect(
    authorizeTerminalSessionAccess(state.db, {
      actorUserId: member,
      terminalId: "term_u7",
      capability: "terminal.attach",
    }),
  ).toEqual({ allow: true, reason: "granted" });
  state.db.close();
});

test("authorizeTerminalSessionAccess: a terminal.manage grant on a terminal of no person passes terminal.end", async () => {
  const { state, person, terminal } = await setupPeople(
    ".deckterm-see-end-u8-",
  );
  const owner = person("u8-owner", "owner");
  const member = person("u8-member", "member");
  terminal("term_u8", "legacy-raw-actor");
  grantScopedCapability(state.db, {
    userId: member,
    capability: "terminal.manage",
    resourceType: "terminal",
    resourceId: "term_u8",
  });

  expect(
    authorizeTerminalSessionAccess(state.db, {
      actorUserId: member,
      terminalId: "term_u8",
      capability: "terminal.end",
    }),
  ).toEqual({ allow: true, reason: "granted" });
  // The role bundle passes end on a terminal of no person too.
  expect(
    authorizeTerminalSessionAccess(state.db, {
      actorUserId: owner,
      terminalId: "term_u8",
      capability: "terminal.end",
    }),
  ).toEqual({ allow: true, reason: "role_bundle" });
  state.db.close();
});

test("authorizeTerminalSessionAccess: a member is refused terminal.end on another person's terminal (foreign_person_terminal)", async () => {
  const { state, person, terminal } = await setupPeople(
    ".deckterm-see-end-u9-",
  );
  const member = person("u9-member", "member");
  const other = person("u9-other", "member");
  terminal("term_u9", other);
  // Even a manage grant does not make a member able to end it.
  grantScopedCapability(state.db, {
    userId: member,
    capability: "terminal.manage",
    resourceType: "terminal",
    resourceId: "term_u9",
  });

  expect(
    authorizeTerminalSessionAccess(state.db, {
      actorUserId: member,
      terminalId: "term_u9",
      capability: "terminal.end",
    }),
  ).toEqual({ allow: false, reason: "foreign_person_terminal" });
  state.db.close();
});

test("authorizeTerminalSessionAccess: disabled wins over terminal.end", async () => {
  const { state, person, terminal } = await setupPeople(
    ".deckterm-see-end-u10-",
  );
  const admin = person("u10-admin", "admin");
  const member = person("u10-member", "member");
  terminal("term_u10_foreign", member);
  terminal("term_u10_own", admin);
  setUserDisabled(state.db, { userId: admin, disabled: true });

  for (const terminalId of ["term_u10_foreign", "term_u10_own"]) {
    expect(
      authorizeTerminalSessionAccess(state.db, {
        actorUserId: admin,
        terminalId,
        capability: "terminal.end",
      }),
    ).toEqual({ allow: false, reason: "user_disabled" });
  }
  state.db.close();
});

test("getRouteCapability: DELETE /api/terminals/:id asks for terminal.end; resize and close-later keep terminal.manage", () => {
  expect(getRouteCapability("DELETE", "/api/terminals/term_1")).toEqual({
    capability: "terminal.end",
    resourceType: "terminal",
    resourceId: "term_1",
  });
  for (const [method, path] of [
    ["POST", "/api/terminals/term_1/resize"],
    ["POST", "/api/terminals/term_1/close-later"],
    ["DELETE", "/api/terminals/term_1/close-later"],
  ] as const) {
    expect(getRouteCapability(method, path)).toEqual({
      capability: "terminal.manage",
      resourceType: "terminal",
      resourceId: "term_1",
    });
  }
});

// ---------------------------------------------------------------------------
// Boot-time / bootstrap-time regrant removal (plan §3.3).
// ---------------------------------------------------------------------------

test("initializeFoundationState no longer regrants: a pre-seeded admin user without grant rows stays without grant rows", async () => {
  const stateDir = await createTempDir(".deckterm-b3-no-regrant-");
  const state1 = await initializeFoundationState({
    stateDir,
    allowedFileRoots: [],
    env: {},
    now: new Date("2026-07-03T15:10:00Z"),
  });
  const { user: admin } = createInvitedUser(state1.db, {
    provider: "cloudflare_access",
    issuer: "team.cloudflareaccess.com",
    subject: "cf-preseed-admin",
    role: "admin",
  });
  const rowCountBefore = (
    state1.db.query("SELECT COUNT(*) AS c FROM scoped_grants").get() as {
      c: number;
    }
  ).c;
  expect(rowCountBefore).toBe(0);
  state1.db.close();

  // Re-running initializeFoundationState over the same state dir must not
  // materialize any grant rows for the pre-seeded admin (no boot-time
  // ensureExistingAdminGrants call left to run).
  const state2 = await initializeFoundationState({
    stateDir,
    allowedFileRoots: [],
    env: {},
    now: new Date("2026-07-03T15:11:00Z"),
  });
  const rowCountAfter = (
    state2.db.query("SELECT COUNT(*) AS c FROM scoped_grants").get() as {
      c: number;
    }
  ).c;
  expect(rowCountAfter).toBe(0);
  expect(
    hasScopedGrant(state2.db, {
      userId: admin.id,
      capability: "terminal.create",
      resourceType: "*",
      resourceId: "*",
    }),
  ).toBe(false);
  state2.db.close();
});

// Company sign-in, slice O4 (design 6.4): an oidc actor is server-verified
// (DeckTerm checked the signed ID token itself and holds the session on the
// server), so isolation may map it to a Unix account, as for Cloudflare
// Access. The unverified sources stay refused.
test("isTrustedActorSourceForIsolation trusts oidc next to cloudflare_access, and no other source", () => {
  expect(isTrustedActorSourceForIsolation("oidc")).toBe(true);
  expect(isTrustedActorSourceForIsolation("cloudflare_access")).toBe(true);
  expect(isTrustedActorSourceForIsolation("cloudflare_tunnel")).toBe(false);
  expect(isTrustedActorSourceForIsolation("tunnel_default")).toBe(false);
  expect(isTrustedActorSourceForIsolation("legacy_dev")).toBe(false);
});

test("with isolation on, an oidc actor reaches the identity check instead of the trust refusal", async () => {
  const stateDir = await createTempDir(".deckterm-o4-isolation-");
  const state = await initializeFoundationState({
    stateDir,
    allowedFileRoots: [],
    env: {},
    now: new Date("2026-12-12T09:00:00Z"),
  });
  const env = {
    DECKTERM_OS_ISOLATION: "1",
    DECKTERM_OIDC_REQUIRED: "1",
    DECKTERM_OIDC_ISSUER:
      "https://login.microsoftonline.com/0a1b2c3d-0000-4000-8000-00000000c0de/v2.0",
  };
  // An unknown oidc person: trusted source, but no user and no mapping.
  expect(
    resolveExecutionContext(state.db, {
      actor: {
        id: "oidc_pending_1",
        email: "person-a@example.test",
        source: "oidc",
        issuer: env.DECKTERM_OIDC_ISSUER,
        subject: "oid:11111111-2222-4333-8444-555555555555",
      },
      env,
    }),
  ).toEqual({ kind: "deny", reason: "os_mapping_required" });
  expect(
    resolveExecutionContext(state.db, {
      actor: { id: "tunnel", email: "tunnel", source: "tunnel_default" },
      env,
    }),
  ).toEqual({ kind: "deny", reason: "actor_source_untrusted" });
  state.db.close();
});
