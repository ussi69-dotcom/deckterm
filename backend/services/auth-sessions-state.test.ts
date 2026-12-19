// Company sign-in slice O3 (docs/plans/2026-12-12-company-sign-in-oidc.md,
// 12.3): the session and login-transaction store. In-memory databases with
// the real migrations; every clock is passed in. Pure (no foundation
// singleton), so it runs in the first list of test:unit.
import { Database } from "bun:sqlite";
import { afterEach, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { rmSync } from "node:fs";
import { join } from "node:path";
import { migrateFoundationDb } from "./foundation-state";
import {
  AUTH_SESSION_IDLE_TIMEOUT_MS,
  AUTH_SESSION_MAX_LIFETIME_MS,
  AUTH_SESSION_RETENTION_MS,
  createSession,
  lookupSession,
  lookupSessionPerson,
  revokeAllSessions,
  revokeAllSessionsForUser,
  revokeForeignFingerprints,
  revokeSession,
  sweepExpired,
  touchSession,
} from "./auth-sessions";

const ISSUER = "https://login.microsoftonline.com/11111111-2222-3333-4444-555555555555/v2.0";
const FP = "a".repeat(64);
const OTHER_FP = "b".repeat(64);
const T0 = new Date("2026-12-12T08:00:00.000Z");
const at = (ms: number) => new Date(T0.getTime() + ms);
const MINUTE = 60_000;
const HOUR = 60 * MINUTE;

const dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function freshDb(): Database {
  const db = new Database(":memory:");
  db.exec("PRAGMA foreign_keys = ON");
  migrateFoundationDb(db);
  return db;
}

/** A user row plus its oidc identity row, written directly. */
function addPerson(db: Database, userId: string, objectId: string, disabled = false) {
  const now = T0.toISOString();
  db.query(
    `INSERT INTO users (id, email, display_name, role, disabled, created_at, updated_at)
     VALUES (?, ?, ?, ?, ?, ?, ?)`,
  ).run(userId, `${userId}@example.test`, userId, "member", disabled ? 1 : 0, now, now);
  db.query(
    `INSERT INTO auth_identities (id, provider, issuer, provider_subject, user_id, email, created_at, updated_at)
     VALUES (?, 'oidc', ?, ?, ?, NULL, ?, ?)`,
  ).run(`ident_${userId}`, ISSUER, `oid:${objectId}`, userId, now, now);
  return { provider: "oidc", issuer: ISSUER, subject: `oid:${objectId}` };
}

function signIn(db: Database, userId: string | null, identity: { provider: string; issuer: string; subject: string }, extra: Partial<Parameters<typeof createSession>[1]> = {}) {
  return createSession(db, {
    userId,
    identity,
    email: "display@example.test",
    userAgent: "Test browser",
    fingerprint: FP,
    now: T0,
    ...extra,
  });
}

function sessionRow(db: Database, id: string) {
  return db.query("SELECT * FROM auth_sessions WHERE id = ?").get(id);
}

function randomValue() {
  return Buffer.from(crypto.getRandomValues(new Uint8Array(32))).toString("base64url");
}

/**
 * A row of the table of sign-ins in progress as earlier releases wrote it
 * (nothing writes it now; the revoke, start-up and retention steps still
 * delete such rows). Returns its handle hash.
 */
function oldSigninRow(db: Database, opts: { fingerprint?: string; createdAt?: Date; expiresAt?: Date } = {}): string {
  const createdAt = opts.createdAt ?? T0;
  const expiresAt = opts.expiresAt ?? new Date(createdAt.getTime() + 10 * MINUTE);
  const hash = createHash("sha256").update(randomValue()).digest("hex");
  db.query(
    `INSERT INTO oidc_login_transactions
      (handle_hash, state, nonce, code_verifier, return_to, config_fingerprint, created_at, expires_at)
     VALUES (?, ?, ?, ?, NULL, ?, ?, ?)`,
  ).run(hash, randomValue(), randomValue(), randomValue(), opts.fingerprint ?? FP, createdAt.getTime(), expiresAt.getTime());
  return hash;
}

function hasOldSigninRow(db: Database, hash: string): boolean {
  return db.query("SELECT 1 FROM oidc_login_transactions WHERE handle_hash = ?").get(hash) !== null;
}

function allCells(db: Database): string[] {
  const tables = (
    db.query("SELECT name FROM sqlite_master WHERE type = 'table'").all() as Array<{ name: string }>
  ).map((row) => row.name);
  const cells: string[] = [];
  for (const table of tables) {
    for (const row of db.query(`SELECT * FROM "${table}"`).all() as Array<Record<string, unknown>>) {
      for (const value of Object.values(row)) {
        if (value === null || value === undefined) continue;
        cells.push(value instanceof Uint8Array ? Buffer.from(value).toString("latin1") : String(value));
      }
    }
  }
  return cells;
}

test("migration 14 adds the two tables, records its own row and does not need 13", () => {
  const db = new Database(":memory:");
  migrateFoundationDb(db);
  migrateFoundationDb(db);
  const tables = (
    db.query("SELECT name FROM sqlite_master WHERE type = 'table'").all() as Array<{ name: string }>
  ).map((row) => row.name);
  expect(tables).toEqual(expect.arrayContaining(["auth_sessions", "oidc_login_transactions"]));
  const versions = (
    db.query("SELECT version FROM schema_migrations ORDER BY version").all() as Array<{ version: number }>
  ).map((row) => row.version);
  expect(versions).toContain(14);
  expect(versions.filter((v) => v === 14)).toHaveLength(1);
  const columns = (table: string) =>
    (db.query(`PRAGMA table_info(${table})`).all() as Array<{ name: string }>).map((c) => c.name);
  expect(columns("auth_sessions")).toEqual([
    "id", "handle_hash", "user_id", "provider", "issuer", "subject", "email", "user_agent",
    "config_fingerprint", "created_at", "last_activity_at", "idle_expires_at", "expires_at",
    "revoked_at", "revoke_reason",
  ]);
  expect(columns("oidc_login_transactions")).toEqual([
    "handle_hash", "state", "nonce", "code_verifier", "return_to", "config_fingerprint",
    "created_at", "expires_at",
  ]);

  // Another slice's migration 13 landing first (or later) changes nothing here.
  const other = new Database(":memory:");
  other.exec("CREATE TABLE schema_migrations (version INTEGER PRIMARY KEY, applied_at TEXT NOT NULL)");
  other.query("INSERT INTO schema_migrations VALUES (13, '2026-12-12T00:00:00.000Z')").run();
  migrateFoundationDb(other);
  const otherVersions = (
    other.query("SELECT version FROM schema_migrations WHERE version IN (13, 14) ORDER BY version").all() as Array<{ version: number }>
  ).map((row) => row.version);
  expect(otherVersions).toEqual([13, 14]);
  db.close();
  other.close();
});

test("raw handle never stored (scan every column)", () => {
  const db = freshDb();
  const alice = addPerson(db, "user_alice", "aaaaaaaa-0000-0000-0000-000000000001");
  const created = signIn(db, "user_alice", alice);
  if (!created.ok) throw new Error(created.reason);
  expect(created.handle).toMatch(/^[A-Za-z0-9_-]{43}$/);

  const cells = allCells(db);
  expect(cells.length).toBeGreaterThan(0);
  // Compared as a boolean, so a failure never prints a handle.
  expect(cells.some((cell) => cell.includes(created.handle))).toBe(false);
  const sha = (value: string) => createHash("sha256").update(value).digest("hex");
  expect(
    (db.query("SELECT handle_hash FROM auth_sessions").get() as { handle_hash: string }).handle_hash ===
      sha(created.handle),
  ).toBe(true);
  // The returned session describes the row and carries no handle or hash.
  expect(JSON.stringify(created.session).includes(created.handle)).toBe(false);
  expect(JSON.stringify(created.session).includes(sha(created.handle))).toBe(false);
  db.close();
});

test("lookup after revoke fails", () => {
  const db = freshDb();
  const alice = addPerson(db, "user_alice", "aaaaaaaa-0000-0000-0000-000000000001");
  const created = signIn(db, "user_alice", alice);
  if (!created.ok) throw new Error(created.reason);
  const good = lookupSession(db, created.handle, { now: at(MINUTE), fingerprint: FP });
  expect(good.ok).toBe(true);
  if (good.ok) {
    expect(good.session.userId).toBe("user_alice");
    expect(good.session.subject).toBe(alice.subject);
  }
  expect(revokeSession(db, created.session.id, { now: at(2 * MINUTE), reason: "signed_out" })).toBe(true);
  expect(revokeSession(db, created.session.id, { now: at(3 * MINUTE), reason: "signed_out" })).toBe(false);
  expect(lookupSession(db, created.handle, { now: at(4 * MINUTE), fingerprint: FP })).toEqual({
    ok: false,
    reason: "revoked",
  });
  expect(sessionRow(db, created.session.id)).toMatchObject({
    revoked_at: at(2 * MINUTE).getTime(),
    revoke_reason: "signed_out",
  });
  // Unknown and malformed handles are simply not found.
  expect(lookupSession(db, "x".repeat(43), { now: T0, fingerprint: FP })).toEqual({ ok: false, reason: "not_found" });
  expect(lookupSession(db, "short", { now: T0, fingerprint: FP })).toEqual({ ok: false, reason: "not_found" });
  db.close();
});

test("idle and absolute expiry with an injected clock", () => {
  const db = freshDb();
  const alice = addPerson(db, "user_alice", "aaaaaaaa-0000-0000-0000-000000000001");
  expect(AUTH_SESSION_MAX_LIFETIME_MS).toBe(12 * HOUR);
  expect(AUTH_SESSION_IDLE_TIMEOUT_MS).toBe(2 * HOUR);

  // Idle: untouched for two hours ends the session.
  const idle = signIn(db, "user_alice", alice);
  if (!idle.ok) throw new Error(idle.reason);
  expect(idle.session.expiresAt).toBe(T0.getTime() + 12 * HOUR);
  expect(idle.session.idleExpiresAt).toBe(T0.getTime() + 2 * HOUR);
  expect(lookupSession(db, idle.handle, { now: at(2 * HOUR - 1), fingerprint: FP }).ok).toBe(true);
  expect(lookupSession(db, idle.handle, { now: at(2 * HOUR), fingerprint: FP })).toEqual({ ok: false, reason: "idle" });

  // Touching keeps it alive, but never past the absolute lifetime.
  const busy = signIn(db, "user_alice", alice);
  if (!busy.ok) throw new Error(busy.reason);
  for (let hour = 1; hour < 12; hour++) {
    expect(touchSession(db, busy.session.id, { now: at(hour * HOUR), fingerprint: FP })).toEqual({
      ok: true,
      idleExpiresAt: at(hour * HOUR + 2 * HOUR).getTime(),
    });
  }
  expect(lookupSession(db, busy.handle, { now: at(12 * HOUR - 1), fingerprint: FP }).ok).toBe(true);
  expect(lookupSession(db, busy.handle, { now: at(12 * HOUR), fingerprint: FP })).toEqual({ ok: false, reason: "expired" });
  expect(touchSession(db, busy.session.id, { now: at(12 * HOUR), fingerprint: FP })).toEqual({ ok: false, reason: "expired" });
  expect((sessionRow(db, busy.session.id) as { expires_at: number }).expires_at).toBe(T0.getTime() + 12 * HOUR);

  // Configured lengths replace the defaults.
  const short = signIn(db, "user_alice", alice, { maxLifetimeMs: HOUR, idleTimeoutMs: 10 * MINUTE });
  if (!short.ok) throw new Error(short.reason);
  expect(lookupSession(db, short.handle, { now: at(10 * MINUTE), fingerprint: FP })).toEqual({ ok: false, reason: "idle" });
  db.close();
});

test("touch on a revoked, expired, idle or disabled-user session changes nothing and reports it", () => {
  const db = freshDb();
  const alice = addPerson(db, "user_alice", "aaaaaaaa-0000-0000-0000-000000000001");
  const bob = addPerson(db, "user_bob", "bbbbbbbb-0000-0000-0000-000000000002");
  addPerson(db, "user_carol", "cccccccc-0000-0000-0000-000000000003");
  const make = (userId: string, identity: typeof alice) => {
    const created = signIn(db, userId, identity);
    if (!created.ok) throw new Error(created.reason);
    return created.session.id;
  };

  const revoked = make("user_alice", alice);
  revokeSession(db, revoked, { now: at(MINUTE), reason: "admin" });
  const expired = make("user_alice", alice);
  db.query("UPDATE auth_sessions SET expires_at = ? WHERE id = ?").run(at(5 * MINUTE).getTime(), expired);
  const idle = make("user_alice", alice);
  const disabled = make("user_bob", bob);
  db.query("UPDATE users SET disabled = 1 WHERE id = 'user_bob'").run();
  const remapped = make("user_alice", alice);
  const deletedUser = make("user_alice", alice);
  const otherConfig = make("user_alice", alice);
  db.query("UPDATE auth_sessions SET config_fingerprint = ? WHERE id = ?").run(OTHER_FP, otherConfig);

  const cases: Array<[string, string, Date]> = [
    [revoked, "revoked", at(10 * MINUTE)],
    [expired, "expired", at(10 * MINUTE)],
    [idle, "idle", at(2 * HOUR + MINUTE)],
    [disabled, "user_disabled", at(10 * MINUTE)],
    [otherConfig, "config_changed", at(10 * MINUTE)],
  ];
  const check = (id: string, reason: string, now: Date) => {
    const before = sessionRow(db, id);
    expect(touchSession(db, id, { now, fingerprint: FP })).toEqual({ ok: false, reason: reason as never });
    expect(sessionRow(db, id)).toEqual(before);
  };
  for (const [id, reason, now] of cases) check(id, reason, now);

  // The identity now maps to another person.
  db.query("UPDATE auth_identities SET user_id = 'user_carol' WHERE provider_subject = ?").run(alice.subject);
  check(remapped, "identity_changed", at(10 * MINUTE));
  db.query("UPDATE auth_identities SET user_id = 'user_alice' WHERE provider_subject = ?").run(alice.subject);

  // The person was deleted (their identity rows go with them).
  db.query("PRAGMA foreign_keys = ON").run();
  db.query("DELETE FROM users WHERE id = 'user_alice'").run();
  check(deletedUser, "user_missing", at(10 * MINUTE));

  expect(touchSession(db, "asess_missing", { now: T0, fingerprint: FP })).toEqual({ ok: false, reason: "not_found" });
  db.close();
});

test("createSession refuses a disabled user and an identity re-mapped to another user, leaving no row", () => {
  const db = freshDb();
  const alice = addPerson(db, "user_alice", "aaaaaaaa-0000-0000-0000-000000000001");
  const bob = addPerson(db, "user_bob", "bbbbbbbb-0000-0000-0000-000000000002", true);
  addPerson(db, "user_carol", "cccccccc-0000-0000-0000-000000000003");
  const count = () => (db.query("SELECT COUNT(*) AS n FROM auth_sessions").get() as { n: number }).n;

  expect(signIn(db, "user_bob", bob)).toEqual({ ok: false, reason: "user_disabled" });
  expect(count()).toBe(0);

  db.query("UPDATE auth_identities SET user_id = 'user_carol' WHERE provider_subject = ?").run(alice.subject);
  expect(signIn(db, "user_alice", alice)).toEqual({ ok: false, reason: "identity_changed" });
  expect(count()).toBe(0);

  expect(signIn(db, "user_nobody", alice)).toEqual({ ok: false, reason: "user_missing" });
  expect(signIn(db, "user_carol", { ...alice, subject: "aaaaaaaa-0000-0000-0000-000000000001" })).toEqual({
    ok: false,
    reason: "identity_invalid",
  });
  expect(signIn(db, "user_carol", { ...alice, provider: "cloudflare_access" })).toEqual({
    ok: false,
    reason: "identity_invalid",
  });
  // A session without a person only while the server has no owner.
  expect(signIn(db, null, alice)).toEqual({ ok: false, reason: "bootstrap_complete" });
  expect(count()).toBe(0);

  // The identity mapped back: now it works.
  db.query("UPDATE auth_identities SET user_id = 'user_alice' WHERE provider_subject = ?").run(alice.subject);
  expect(signIn(db, "user_alice", alice).ok).toBe(true);
  expect(count()).toBe(1);

  // Before the first owner, the pre-bootstrap session is allowed.
  const empty = freshDb();
  const pending = signIn(empty, null, alice);
  expect(pending.ok).toBe(true);
  if (pending.ok) {
    expect(pending.session.userId).toBeNull();
    expect(lookupSession(empty, pending.handle, { now: at(MINUTE), fingerprint: FP }).ok).toBe(true);
  }
  db.close();
  empty.close();
});

test("start-up revokes sessions and deletes rows of sign-ins in progress with another fingerprint", () => {
  const db = freshDb();
  const alice = addPerson(db, "user_alice", "aaaaaaaa-0000-0000-0000-000000000001");
  const old = signIn(db, "user_alice", alice, { fingerprint: OTHER_FP });
  const current = signIn(db, "user_alice", alice);
  if (!old.ok || !current.ok) throw new Error("setup");
  const oldRow = oldSigninRow(db, { fingerprint: OTHER_FP });
  const currentRow = oldSigninRow(db, { fingerprint: FP });

  expect(revokeForeignFingerprints(db, { now: at(MINUTE), fingerprint: FP })).toEqual({
    sessionsRevoked: 1,
    loginTransactionsDeleted: 1,
  });
  expect(sessionRow(db, old.session.id)).toMatchObject({
    revoked_at: at(MINUTE).getTime(),
    revoke_reason: "config_changed",
  });
  expect(lookupSession(db, old.handle, { now: at(2 * MINUTE), fingerprint: OTHER_FP })).toEqual({
    ok: false,
    reason: "revoked",
  });
  expect(lookupSession(db, current.handle, { now: at(2 * MINUTE), fingerprint: FP }).ok).toBe(true);
  expect(hasOldSigninRow(db, oldRow)).toBe(false);
  expect(hasOldSigninRow(db, currentRow)).toBe(true);
  // Running it again finds nothing more.
  expect(revokeForeignFingerprints(db, { now: at(3 * MINUTE), fingerprint: FP })).toEqual({
    sessionsRevoked: 0,
    loginTransactionsDeleted: 0,
  });
  db.close();
});

test("revoking all sessions of one person, or of everyone", () => {
  const db = freshDb();
  const alice = addPerson(db, "user_alice", "aaaaaaaa-0000-0000-0000-000000000001");
  const bob = addPerson(db, "user_bob", "bbbbbbbb-0000-0000-0000-000000000002");
  const a1 = signIn(db, "user_alice", alice);
  const a2 = signIn(db, "user_alice", alice);
  const b1 = signIn(db, "user_bob", bob);
  if (!a1.ok || !a2.ok || !b1.ok) throw new Error("setup");
  oldSigninRow(db);

  expect(revokeAllSessionsForUser(db, "user_alice", { now: at(MINUTE), reason: "user_disabled" })).toBe(2);
  expect(lookupSession(db, a1.handle, { now: at(MINUTE), fingerprint: FP })).toEqual({ ok: false, reason: "revoked" });
  expect(lookupSession(db, b1.handle, { now: at(MINUTE), fingerprint: FP }).ok).toBe(true);

  expect(revokeAllSessions(db, { now: at(2 * MINUTE), reason: "command_line" })).toEqual({
    sessionsRevoked: 1,
    loginTransactionsDeleted: 1,
  });
  expect(lookupSession(db, b1.handle, { now: at(2 * MINUTE), fingerprint: FP })).toEqual({ ok: false, reason: "revoked" });
  // An earlier revocation keeps its own time and reason.
  expect(sessionRow(db, a1.session.id)).toMatchObject({ revoke_reason: "user_disabled" });
  expect(() => revokeSession(db, a1.session.id, { now: T0, reason: "whatever" as never })).toThrow();
  db.close();
});

test("sweepExpired keeps live and recently ended sessions and removes expired rows of sign-ins in progress", () => {
  const db = freshDb();
  const alice = addPerson(db, "user_alice", "aaaaaaaa-0000-0000-0000-000000000001");
  const make = () => {
    const created = signIn(db, "user_alice", alice);
    if (!created.ok) throw new Error(created.reason);
    return created.session.id;
  };
  const revokedLongAgo = make();
  revokeSession(db, revokedLongAgo, { now: at(MINUTE), reason: "signed_out" });
  const idleLongAgo = make();
  const live = make();
  const recent = make();
  const DAY = 24 * HOUR;
  const now = at(31 * DAY);
  db.query("UPDATE auth_sessions SET last_activity_at = ?, idle_expires_at = ?, expires_at = ? WHERE id IN (?, ?)").run(
    now.getTime() - HOUR,
    now.getTime() + HOUR,
    now.getTime() + 5 * HOUR,
    live,
    recent,
  );
  revokeSession(db, recent, { now: at(30 * DAY), reason: "signed_out" });
  // Two rows an earlier release left: at `now` only the first has expired.
  const oldRow = oldSigninRow(db, { createdAt: at(31 * DAY - 10 * MINUTE - 30_000) });
  const newRow = oldSigninRow(db, { createdAt: at(31 * DAY - 10 * MINUTE + 10_000) });

  expect(AUTH_SESSION_RETENTION_MS).toBe(30 * DAY);
  expect(sweepExpired(db, { now })).toEqual({ sessionsDeleted: 2, loginTransactionsDeleted: 1 });
  const left = (db.query("SELECT id FROM auth_sessions ORDER BY id").all() as Array<{ id: string }>).map((r) => r.id);
  expect(left.sort()).toEqual([live, recent].sort());
  expect(left.includes(idleLongAgo)).toBe(false);
  expect(hasOldSigninRow(db, oldRow)).toBe(false);
  expect(hasOldSigninRow(db, newRow)).toBe(true);
  db.close();
});

// Review R2 (A1): one rule for the subject everywhere, isOidcObjectIdSubject
// (foundation-actors.ts): "oid:" plus a lower-case GUID.
test("createSession refuses a subject that is not oid:<lower-case GUID> and leaves no row", () => {
  const db = freshDb();
  const guid = "abcdef12-3456-4789-8abc-def123456789";
  addPerson(db, "user_r2a1", guid);
  for (const subject of ["oid:xyz", `oid:${guid.toUpperCase()}`, guid, `sub:${guid}`, `oid:${guid} `]) {
    for (const userId of [null, "user_r2a1"]) {
      expect(
        signIn(db, userId, { provider: "oidc", issuer: ISSUER, subject }),
      ).toEqual({ ok: false, reason: "identity_invalid" });
    }
  }
  expect(db.query("SELECT count(*) AS n FROM auth_sessions").get()).toEqual({ n: 0 });
  // The proper form still works (a person exists, so with that person).
  expect(signIn(db, "user_r2a1", { provider: "oidc", issuer: ISSUER, subject: `oid:${guid}` }).ok).toBe(true);
});

test("lookupSessionPerson names the person of a row in any state, and nothing else; it writes nothing", () => {
  const db = freshDb();
  // Before the first person exists, a session without a person.
  const waitingIdentity = { provider: "oidc", issuer: ISSUER, subject: "oid:dddddddd-0000-0000-0000-000000000004" };
  const waiting = signIn(db, null, waitingIdentity);
  if (!waiting.ok) throw new Error(waiting.reason);
  const alice = addPerson(db, "user_alice", "aaaaaaaa-0000-0000-0000-000000000001");
  const live = signIn(db, "user_alice", alice);
  const revoked = signIn(db, "user_alice", alice);
  const expired = signIn(db, "user_alice", alice);
  const otherConfig = signIn(db, "user_alice", alice);
  if (!live.ok || !revoked.ok || !expired.ok || !otherConfig.ok) throw new Error("session refused");
  revokeSession(db, revoked.session.id, { now: at(MINUTE), reason: "admin" });
  db.query("UPDATE auth_sessions SET expires_at = ?, idle_expires_at = ? WHERE id = ?").run(
    at(MINUTE).getTime(),
    at(MINUTE).getTime(),
    expired.session.id,
  );
  db.query("UPDATE auth_sessions SET config_fingerprint = ? WHERE id = ?").run(OTHER_FP, otherConfig.session.id);

  const rows = () => JSON.stringify(db.query("SELECT * FROM auth_sessions ORDER BY id").all());
  const changes = () => (db.query("SELECT total_changes() AS n").get() as { n: number }).n;
  const rowsBefore = rows();
  const changesBefore = changes();

  const person = { issuer: ISSUER, subject: alice.subject };
  expect(lookupSessionPerson(db, live.handle)).toEqual(person);
  // An ended row still names its person: revoked, expired, another configuration.
  expect(lookupSessionPerson(db, revoked.handle)).toEqual(person);
  expect(lookupSessionPerson(db, expired.handle)).toEqual(person);
  expect(lookupSessionPerson(db, otherConfig.handle)).toEqual(person);
  expect(lookupSession(db, revoked.handle, { now: at(2 * MINUTE), fingerprint: FP }).ok).toBe(false);
  // A row without a person names nobody.
  expect(lookupSessionPerson(db, waiting.handle)).toBeNull();
  // An unknown handle of the right shape, and handles of the wrong shape.
  expect(lookupSessionPerson(db, "x".repeat(43))).toBeNull();
  for (const malformed of ["", "short", "x".repeat(42), "x".repeat(44), "=".repeat(43), live.handle + " "]) {
    expect([malformed.length, lookupSessionPerson(db, malformed)]).toEqual([malformed.length, null]);
  }
  expect(lookupSessionPerson(db, 42 as never)).toBeNull();

  // Nothing was written: the rows are as they were and the connection made no change.
  expect(rows()).toBe(rowsBefore);
  expect(changes()).toBe(changesBefore);
  db.close();
});
