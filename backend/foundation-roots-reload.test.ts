import { ApiRequest as Request } from "./test-support/api-request";
import { afterEach, expect, mock, spyOn, test } from "bun:test";
import {
  chmodSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  renameSync,
  rmSync,
  symlinkSync,
} from "node:fs";
import { Database } from "bun:sqlite";
import { tmpdir, userInfo } from "node:os";
import { join } from "node:path";
import {
  bootstrapFirstAdmin,
  createInvitedUser,
  createOsMapping,
  deleteOsMapping,
  grantScopedCapability,
  initializeFoundationState,
  provisionProjectRoot,
  reactivateOsMapping,
  revokeRootUseGrant,
  suspendOsMapping,
  writeAuditEvent,
  type FoundationState,
} from "./services/foundation-state";

/**
 * Isolation plan slice I3 (part of M3, audit R7 c): a mapped person's home
 * folder is loaded back as a root from the database when DeckTerm starts with
 * isolation on, and only when every condition still holds at that moment. A
 * stored record is never the permission itself: the real folder is checked
 * again (owner, permissions, no symbolic link on the way), the mapping must be
 * active and the root.use grant must still exist.
 *
 * Foundation-bearing and the last test imports the server, so this file runs
 * as its own chained `bun test` call in test:unit. The broker client is
 * mocked for the whole file: the mapping delete route asks the broker to stop
 * the account's tmux server, and a test must never reach the real broker.
 */

const realBrokerClient = await import("./services/broker-client");
const brokerCalls: string[] = [];
mock.module("./services/broker-client", () => ({
  ...realBrokerClient,
  brokerKill: async () => {
    brokerCalls.push("brokerKill");
    return 0;
  },
  brokerExec: async () => {
    brokerCalls.push("brokerExec");
    return { code: 1, stdout: "", stderr: "mocked" };
  },
  brokerSpawn: () => {
    throw new Error("brokerSpawn must not run in this test");
  },
  // Hardening H1 round 3: the account of a deleted mapping is idle here.
  brokerUidIdle: async () => ({ idle: true, processes: 0, refusal: null }),
}));

const HOME = process.env.HOME || "/tmp";
const ME = {
  name: userInfo().username,
  uid: process.getuid?.() ?? -1,
  gid: process.getgid?.() ?? -1,
};
const ISOLATION_ON = { DECKTERM_OS_ISOLATION: "1", HOME };
const ISOLATION_OFF = { HOME };

const ENV_KEYS = [
  "DECKTERM_STATE_DIR",
  "ALLOWED_FILE_ROOTS",
  "DECKTERM_RUNTIME_ENV",
  "DECKTERM_PUBLISH_MODE",
  "DECKTERM_LEGACY_NO_BOOTSTRAP",
  "DECKTERM_OS_ISOLATION",
  "CF_ACCESS_REQUIRED",
  "TMUX_BACKEND",
] as const;
const previousEnv: Record<string, string | undefined> = {};
for (const key of ENV_KEYS) previousEnv[key] = process.env[key];

const dirs: string[] = [];
afterEach(() => {
  for (const key of ENV_KEYS) {
    if (previousEnv[key] === undefined) delete process.env[key];
    else process.env[key] = previousEnv[key];
  }
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

/** A state folder in the short TMPDIR; it must not exist yet. */
function stateFolder(): string {
  const parent = mkdtempSync(join(tmpdir(), "dk-roots-"));
  dirs.push(parent);
  return join(parent, "s");
}

/** A home folder: under HOME, since the home check refuses /tmp. 0700, mine. */
function homeFolder(prefix = ".dk-home-"): string {
  const dir = mkdtempSync(join(HOME, prefix));
  dirs.push(dir);
  return dir;
}

function plainFolder(): string {
  const dir = mkdtempSync(join(tmpdir(), "dk-allowed-"));
  dirs.push(dir);
  return dir;
}

async function init(
  stateDir: string,
  allowedFileRoots: string[],
  env: Record<string, string>,
): Promise<FoundationState> {
  return initializeFoundationState({ stateDir, allowedFileRoots, env });
}

function member(state: FoundationState, subject: string): string {
  return createInvitedUser(state.db, {
    provider: "cloudflare_access",
    issuer: "",
    subject,
    role: "member",
  }).user.id;
}

/**
 * What the mapping route did before this slice: map the account, provision
 * its home as a root, grant root.use on it and write the root.provision audit
 * row. No provenance row: the first start with isolation on backfills it.
 */
async function mapWithHome(
  state: FoundationState,
  userId: string,
  home: string,
  account = ME,
): Promise<string> {
  createOsMapping(state.db, {
    userId,
    osUsername: account.name,
    osUid: account.uid,
    osGid: account.gid,
    createdBy: "test-owner",
  });
  const { rootId } = await provisionProjectRoot(state, home, ISOLATION_OFF);
  grantScopedCapability(state.db, {
    userId,
    capability: "root.use",
    resourceType: "root",
    resourceId: rootId,
  });
  writeAuditEvent(state.db, {
    actorUserId: "test-owner",
    action: "root.provision",
    resourceType: "root",
    resourceId: rootId,
    decision: "allow",
    data: { userId, home, osUsername: account.name },
  });
  return rootId;
}

function rootIds(state: FoundationState): string[] {
  return state.roots.map((root) => root.id);
}

function provenanceRows(state: FoundationState, userId?: string): number {
  const row = (
    userId
      ? state.db
          .query("SELECT COUNT(*) AS n FROM os_mapping_roots WHERE user_id = ?")
          .get(userId)
      : state.db.query("SELECT COUNT(*) AS n FROM os_mapping_roots").get()
  ) as { n: number };
  return row.n;
}

test("isolation on: a mapped home is loaded again after re-initialise, as an active root", async () => {
  const stateDir = stateFolder();
  const allowed = plainFolder();
  const home = homeFolder();
  const first = await init(stateDir, [allowed], ISOLATION_ON);
  const alice = member(first, "alice-sub");
  const homeRootId = await mapWithHome(first, alice, home);
  first.db.close();

  const again = await init(stateDir, [allowed], ISOLATION_ON);
  const loaded = again.roots.find((root) => root.id === homeRootId);
  expect(loaded).toBeDefined();
  expect(loaded?.path).toBe(home);
  expect(loaded?.status).toBe("active");
  // The first start with isolation on recorded where the root came from.
  expect(provenanceRows(again, alice)).toBe(1);
  again.db.close();

  // A third start loads it once, not twice.
  const third = await init(stateDir, [allowed], ISOLATION_ON);
  expect(rootIds(third).filter((id) => id === homeRootId)).toHaveLength(1);
  expect(provenanceRows(third, alice)).toBe(1);
  third.db.close();
});

test("a suspended mapping's home is not loaded; reactivated, it is again", async () => {
  const stateDir = stateFolder();
  const allowed = plainFolder();
  const home = homeFolder();
  const first = await init(stateDir, [allowed], ISOLATION_ON);
  const alice = member(first, "alice-sub");
  const homeRootId = await mapWithHome(first, alice, home);
  first.db.close();

  const active = await init(stateDir, [allowed], ISOLATION_ON);
  expect(rootIds(active)).toContain(homeRootId);
  suspendOsMapping(active.db, { userId: alice, reason: "test" });
  active.db.close();

  const suspended = await init(stateDir, [allowed], ISOLATION_ON);
  expect(rootIds(suspended)).not.toContain(homeRootId);
  // The record stays, so reactivation needs no new mapping.
  expect(provenanceRows(suspended, alice)).toBe(1);
  reactivateOsMapping(suspended.db, { userId: alice });
  suspended.db.close();

  const reactivated = await init(stateDir, [allowed], ISOLATION_ON);
  expect(rootIds(reactivated)).toContain(homeRootId);
  reactivated.db.close();
});

test("a root dropped from ALLOWED_FILE_ROOTS does not return, even with a root.use grant", async () => {
  const stateDir = stateFolder();
  const keep = plainFolder();
  // Owned by this account and not group-writable: it would pass the home
  // check, so only the missing provenance keeps it out.
  const dropped = homeFolder(".dk-dropped-");
  const home = homeFolder();
  const first = await init(stateDir, [keep, dropped], ISOLATION_ON);
  const droppedRootId = first.roots.find((root) => root.path === dropped)?.id;
  expect(droppedRootId).toBeDefined();
  const alice = member(first, "alice-sub");
  const homeRootId = await mapWithHome(first, alice, home);
  grantScopedCapability(first.db, {
    userId: alice,
    capability: "root.use",
    resourceType: "root",
    resourceId: droppedRootId as string,
  });
  // An old provision record for another account does not count either.
  writeAuditEvent(first.db, {
    actorUserId: "test-owner",
    action: "root.provision",
    resourceType: "root",
    resourceId: droppedRootId as string,
    decision: "allow",
    data: { userId: alice, home: dropped, osUsername: "another-account" },
  });
  first.db.close();

  const again = await init(stateDir, [keep], ISOLATION_ON);
  const ids = rootIds(again);
  expect(ids).toContain(homeRootId);
  expect(ids).not.toContain(droppedRootId);
  expect(again.roots.some((root) => root.path === dropped)).toBe(false);
  expect(provenanceRows(again, alice)).toBe(1);
  again.db.close();
});

test("a home that became group-writable is not loaded, with one log line that names no path", async () => {
  const stateDir = stateFolder();
  const allowed = plainFolder();
  const home = homeFolder();
  const first = await init(stateDir, [allowed], ISOLATION_ON);
  const alice = member(first, "alice-sub");
  const homeRootId = await mapWithHome(first, alice, home);
  first.db.close();

  const before = await init(stateDir, [allowed], ISOLATION_ON);
  expect(rootIds(before)).toContain(homeRootId);
  before.db.close();

  chmodSync(home, 0o770);
  const warn = spyOn(console, "warn").mockImplementation(() => {});
  let lines: string[] = [];
  try {
    const after = await init(stateDir, [allowed], ISOLATION_ON);
    expect(rootIds(after)).not.toContain(homeRootId);
    after.db.close();
    lines = warn.mock.calls.map((call) => call.map(String).join(" "));
  } finally {
    warn.mockRestore();
  }
  const about = lines.filter((line) => line.includes(homeRootId));
  expect(about).toHaveLength(1);
  expect(about[0]).toContain("group_or_world_writable");
  expect(lines.some((line) => line.includes(home))).toBe(false);
});

test("a symbolic link on the way to the home stops it loading", async () => {
  const stateDir = stateFolder();
  const allowed = plainFolder();
  const base = homeFolder(".dk-sym-");
  const realParent = join(base, "real");
  mkdirSync(realParent, { mode: 0o700 });
  const home = join(realParent, "home");
  mkdirSync(home, { mode: 0o700 });
  const first = await init(stateDir, [allowed], ISOLATION_ON);
  const alice = member(first, "alice-sub");
  const homeRootId = await mapWithHome(first, alice, home);
  first.db.close();

  const before = await init(stateDir, [allowed], ISOLATION_ON);
  expect(rootIds(before)).toContain(homeRootId);
  before.db.close();

  // The folder itself is unchanged (a directory, mine, 0700); only a parent
  // on the way is now a symbolic link to somewhere else.
  renameSync(realParent, join(base, "moved"));
  symlinkSync(join(base, "moved"), realParent);
  const after = await init(stateDir, [allowed], ISOLATION_ON);
  expect(rootIds(after)).not.toContain(homeRootId);
  after.db.close();
});

test("a home now owned by another uid than the mapping's is not loaded", async () => {
  const stateDir = stateFolder();
  const allowed = plainFolder();
  const home = homeFolder();
  const first = await init(stateDir, [allowed], ISOLATION_ON);
  const alice = member(first, "alice-sub");
  const homeRootId = await mapWithHome(first, alice, home);
  first.db.close();

  const before = await init(stateDir, [allowed], ISOLATION_ON);
  expect(rootIds(before)).toContain(homeRootId);
  // Re-mapped to a different uid: the folder's owner no longer matches.
  createOsMapping(before.db, {
    userId: alice,
    osUsername: ME.name,
    osUid: ME.uid + 7919,
    osGid: ME.gid,
    createdBy: "test-owner",
  });
  before.db.close();

  const after = await init(stateDir, [allowed], ISOLATION_ON);
  expect(rootIds(after)).not.toContain(homeRootId);
  after.db.close();
});

test("a home whose root.use grant was revoked is not loaded", async () => {
  const stateDir = stateFolder();
  const allowed = plainFolder();
  const home = homeFolder();
  const first = await init(stateDir, [allowed], ISOLATION_ON);
  const alice = member(first, "alice-sub");
  const homeRootId = await mapWithHome(first, alice, home);
  first.db.close();

  const before = await init(stateDir, [allowed], ISOLATION_ON);
  expect(rootIds(before)).toContain(homeRootId);
  expect(revokeRootUseGrant(before.db, alice, homeRootId)).toBe(true);
  before.db.close();

  const after = await init(stateDir, [allowed], ISOLATION_ON);
  expect(rootIds(after)).not.toContain(homeRootId);
  after.db.close();
});

test("with isolation off nothing extra loads and no provenance row is written", async () => {
  const stateDir = stateFolder();
  const allowed = plainFolder();
  const home = homeFolder();
  const first = await init(stateDir, [allowed], ISOLATION_OFF);
  const alice = member(first, "alice-sub");
  const homeRootId = await mapWithHome(first, alice, home);
  first.db.close();

  const off = await init(stateDir, [allowed], ISOLATION_OFF);
  expect(off.roots.map((root) => root.path)).toEqual([allowed]);
  expect(provenanceRows(off)).toBe(0);
  off.db.close();

  // The same database with isolation switched on loads the home.
  const on = await init(stateDir, [allowed], ISOLATION_ON);
  expect(rootIds(on)).toContain(homeRootId);
  on.db.close();
});

// ── Review fixes (A1-A4) ────────────────────────────────────────────────

function exactGrant(state: FoundationState, userId: string, rootId: string) {
  return state.db
    .query(
      `SELECT 1 FROM scoped_grants
       WHERE user_id = ? AND capability = 'root.use'
         AND resource_type = 'root' AND resource_id = ?`,
    )
    .get(userId, rootId);
}

test("A1: a provision row from an earlier mapping of the same account is not backfilled", async () => {
  const stateDir = stateFolder();
  const allowed = plainFolder();
  const oldHome = homeFolder();
  const newHome = homeFolder();
  const first = await init(stateDir, [allowed], ISOLATION_OFF);
  const alice = member(first, "alice-sub");
  const mapAt = (iso: string) =>
    createOsMapping(first.db, {
      userId: alice,
      osUsername: ME.name,
      osUid: ME.uid,
      osGid: ME.gid,
      createdBy: "test-owner",
      now: new Date(iso),
    });
  const provisionAt = async (home: string, iso: string) => {
    const { rootId } = await provisionProjectRoot(first, home, ISOLATION_OFF);
    grantScopedCapability(first.db, {
      userId: alice,
      capability: "root.use",
      resourceType: "root",
      resourceId: rootId,
    });
    writeAuditEvent(first.db, {
      actorUserId: "test-owner",
      action: "root.provision",
      resourceType: "root",
      resourceId: rootId,
      decision: "allow",
      data: { userId: alice, home, osUsername: ME.name },
      now: new Date(iso),
    });
    return rootId;
  };
  // The earlier mapping: its home grant was never revoked when it went.
  mapAt("2026-01-01T00:00:00.000Z");
  const oldRootId = await provisionAt(oldHome, "2026-01-01T00:00:01.000Z");
  deleteOsMapping(first.db, alice);
  // The account was recreated and the person mapped again, later.
  mapAt("2026-02-01T00:00:00.000Z");
  const newRootId = await provisionAt(newHome, "2026-02-01T00:00:01.000Z");
  first.db.close();

  const again = await init(stateDir, [allowed], ISOLATION_ON);
  expect(rootIds(again)).toContain(newRootId);
  expect(rootIds(again)).not.toContain(oldRootId);
  expect(provenanceRows(again, alice)).toBe(1);
  again.db.close();
});

test("A2b: start-up revokes the grant of a home record whose mapping is gone", async () => {
  const stateDir = stateFolder();
  const allowed = plainFolder();
  const home = homeFolder();
  const first = await init(stateDir, [allowed], ISOLATION_ON);
  const alice = member(first, "alice-sub");
  const homeRootId = await mapWithHome(first, alice, home);
  first.db.close();

  const recorded = await init(stateDir, [allowed], ISOLATION_ON);
  expect(rootIds(recorded)).toContain(homeRootId);
  // A delete that stopped after removing the mapping row, before the revoke.
  deleteOsMapping(recorded.db, alice);
  recorded.db.close();

  const after = await init(stateDir, [allowed], ISOLATION_ON);
  expect(rootIds(after)).not.toContain(homeRootId);
  expect(exactGrant(after, alice, homeRootId)).toBeNull();
  expect(provenanceRows(after, alice)).toBe(0);
  const revoked = after.db
    .query(
      "SELECT reason, data_json FROM audit_events WHERE action = 'root.revoke' AND resource_id = ?",
    )
    .all(homeRootId) as Array<{ reason: string; data_json: string }>;
  expect(revoked.map((row) => row.reason)).toEqual([
    "os_mapping_missing_at_startup",
  ]);
  expect(revoked[0].data_json).not.toContain(home);
  after.db.close();
});

test("A3: the backfill records a suspended mapping's home too; loading stays for active ones", async () => {
  const stateDir = stateFolder();
  const allowed = plainFolder();
  const home = homeFolder();
  const first = await init(stateDir, [allowed], ISOLATION_OFF);
  const alice = member(first, "alice-sub");
  const homeRootId = await mapWithHome(first, alice, home);
  suspendOsMapping(first.db, { userId: alice, reason: "test" });
  first.db.close();

  const suspended = await init(stateDir, [allowed], ISOLATION_ON);
  expect(rootIds(suspended)).not.toContain(homeRootId);
  expect(provenanceRows(suspended, alice)).toBe(1);
  // So a later delete finds the home even after a restart (here: the
  // start-up clean-up of a record whose mapping is gone).
  deleteOsMapping(suspended.db, alice);
  suspended.db.close();
  const deleted = await init(stateDir, [allowed], ISOLATION_ON);
  expect(exactGrant(deleted, alice, homeRootId)).toBeNull();
  deleted.db.close();
});

test("A4: a home behind a linked parent is checked and provisioned on its real path, and loads after a restart", async () => {
  const { resolveMappedHome, osMappingProtectedPathsFor } = await import(
    "./services/os-mapping-eligibility"
  );
  const stateDir = stateFolder();
  const allowed = plainFolder();
  const base = homeFolder(".dk-linked-");
  mkdirSync(join(base, "real"), { mode: 0o700 });
  const realHome = join(base, "real", "home");
  mkdirSync(realHome, { mode: 0o700 });
  symlinkSync(join(base, "real"), join(base, "link"));
  const givenHome = join(base, "link", "home");

  const resolved = resolveMappedHome(
    givenHome,
    ME.uid,
    osMappingProtectedPathsFor(stateDir),
  );
  expect(resolved).toEqual({ ok: true, path: realHome });

  const first = await init(stateDir, [allowed], ISOLATION_ON);
  const alice = member(first, "alice-sub");
  const homeRootId = await mapWithHome(first, alice, realHome);
  first.db.close();
  const again = await init(stateDir, [allowed], ISOLATION_ON);
  expect(rootIds(again)).toContain(homeRootId);
  again.db.close();
});

test("A4: a home whose real path is under /tmp or a protected path is refused at mapping time", async () => {
  const { resolveMappedHome, inspectMappedHome, osMappingProtectedPathsFor } =
    await import("./services/os-mapping-eligibility");
  const stateDir = stateFolder();
  const state = await init(stateDir, [plainFolder()], ISOLATION_OFF);
  state.db.close();
  const protectedPaths = osMappingProtectedPathsFor(stateDir);

  // Real folder under /tmp, reached through a linked parent under HOME.
  const tmpReal = mkdtempSync("/tmp/dk-realhome-");
  dirs.push(tmpReal);
  mkdirSync(join(tmpReal, "home"), { mode: 0o700 });
  const viaTmp = homeFolder(".dk-viatmp-");
  symlinkSync(tmpReal, join(viaTmp, "link"));
  const tmpHome = join(viaTmp, "link", "home");
  // The lexical path alone passes: that was the gap.
  expect(inspectMappedHome(tmpHome, ME.uid, protectedPaths).ok).toBe(true);
  expect(resolveMappedHome(tmpHome, ME.uid, protectedPaths)).toEqual({
    ok: false,
    reason: "temporary_folder",
  });

  // Real folder inside the state folder.
  mkdirSync(join(stateDir, "home"), { mode: 0o700 });
  const viaState = homeFolder(".dk-viastate-");
  symlinkSync(stateDir, join(viaState, "link"));
  const stateHome = join(viaState, "link", "home");
  expect(resolveMappedHome(stateHome, ME.uid, protectedPaths)).toEqual({
    ok: false,
    reason: "protected_path",
  });

  // A home that does not resolve is not eligible either.
  expect(
    resolveMappedHome(join(viaState, "nothing-here"), ME.uid, protectedPaths),
  ).toEqual({ ok: false, reason: "folder_missing" });
});

// The only test in this file that loads the server (one foundation-state
// singleton per process): the delete route, after a restart.
test("deleting a mapping after a restart revokes the home's root.use grant", async () => {
  const stateDir = stateFolder();
  // Not the account's passwd home: the route can only find the home root
  // through the provenance table, not by looking the account up again.
  const allowed = plainFolder();
  const home = homeFolder();
  process.env.DECKTERM_STATE_DIR = stateDir;
  process.env.ALLOWED_FILE_ROOTS = allowed;
  process.env.DECKTERM_RUNTIME_ENV = "development";
  process.env.CF_ACCESS_REQUIRED = "0";
  process.env.TMUX_BACKEND = "0";
  delete process.env.DECKTERM_PUBLISH_MODE;
  delete process.env.DECKTERM_LEGACY_NO_BOOTSTRAP;

  const seed = await init(stateDir, [allowed], ISOLATION_OFF);
  const token = readFileSync(join(stateDir, "bootstrap-token"), "utf8").trim();
  const bootstrapped = await bootstrapFirstAdmin({
    state: seed,
    stateDir,
    actorUserId: "anonymous",
    actorEmail: "anonymous",
    token,
    authIdentity: { provider: "cloudflare_access", providerSubject: "anonymous" },
    env: {},
  });
  if (!bootstrapped.ok) throw new Error(`bootstrap failed: ${bootstrapped.error}`);
  const ownerId = bootstrapped.user.id;
  // The development request actor is `legacy_dev`; give the owner that
  // identity so the owner-only route resolves it (as foundation-os-isolation).
  const ts = new Date().toISOString();
  seed.db
    .query(
      `INSERT INTO auth_identities (id, provider, issuer, provider_subject, user_id, email, created_at, updated_at)
       VALUES ('ident_legacy_owner', 'legacy', '', 'anonymous', ?, 'anonymous', ?, ?)`,
    )
    .run(ownerId, ts, ts);
  const alice = member(seed, "alice-sub");
  const homeRootId = await mapWithHome(seed, alice, home);
  seed.db.close();

  // "Restart": the server's own first initialisation, with isolation on.
  process.env.DECKTERM_OS_ISOLATION = "1";
  const { createWebApp } = await import("./server");
  const app = createWebApp();

  // A2a: a failure half-way through the delete (here: the grant revoke is
  // refused by a trigger) leaves the mapping, the grant and the record as
  // they were, never a deleted mapping with its grant left behind.
  const raw = new Database(join(stateDir, "deckterm.db"));
  raw.exec(`CREATE TRIGGER fail_root_revoke BEFORE DELETE ON scoped_grants
    WHEN OLD.capability = 'root.use'
    BEGIN SELECT RAISE(ABORT, 'test: revoke refused'); END;`);
  const failed = await app.fetch(
    new Request(`http://deckterm.test/api/os-mappings/${alice}`, {
      method: "DELETE",
    }),
  );
  expect(failed.status).toBe(500);
  const mappingRow = () =>
    raw.query("SELECT 1 FROM user_os_mappings WHERE user_id = ?").get(alice);
  expect(mappingRow()).not.toBeNull();
  expect(
    raw
      .query(
        `SELECT 1 FROM scoped_grants WHERE user_id = ? AND capability = 'root.use'
         AND resource_type = 'root' AND resource_id = ?`,
      )
      .get(alice, homeRootId),
  ).not.toBeNull();
  expect(
    raw.query("SELECT 1 FROM os_mapping_roots WHERE user_id = ?").get(alice),
  ).not.toBeNull();
  raw.exec("DROP TRIGGER fail_root_revoke");

  const res = await app.fetch(
    new Request(`http://deckterm.test/api/os-mappings/${alice}`, {
      method: "DELETE",
    }),
  );
  expect(res.status).toBe(200);
  expect(brokerCalls).toContain("brokerKill");

  const check = await init(stateDir, [allowed], ISOLATION_OFF);
  const grant = check.db
    .query(
      `SELECT 1 FROM scoped_grants
       WHERE user_id = ? AND capability = 'root.use'
         AND resource_type = 'root' AND resource_id = ?`,
    )
    .get(alice, homeRootId);
  expect(grant).toBeNull();
  expect(provenanceRows(check, alice)).toBe(0);
  const revoked = check.db
    .query(
      "SELECT reason FROM audit_events WHERE action = 'root.revoke' AND resource_id = ?",
    )
    .all(homeRootId) as Array<{ reason: string }>;
  expect(revoked.map((row) => row.reason)).toEqual(["os_mapping_deleted"]);
  expect(mappingRow()).toBeNull();
  raw.close();
  check.db.close();
});
