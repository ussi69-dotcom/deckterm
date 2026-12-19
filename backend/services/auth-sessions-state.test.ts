// Company sign-in slice O3 (docs/plans/2026-12-12-company-sign-in-oidc.md,
// 12.3): the session and login-transaction store. In-memory databases with
// the real migrations; every clock is passed in. Pure (no foundation
// singleton), so it runs in the first list of test:unit.
import { Database } from "bun:sqlite";
import { afterEach, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { join } from "node:path";
import { migrateFoundationDb } from "./foundation-state";
import {
  AUTH_SESSION_IDLE_TIMEOUT_MS,
  AUTH_SESSION_MAX_LIFETIME_MS,
  AUTH_SESSION_RETENTION_MS,
  LOGIN_TRANSACTION_CAP,
  LOGIN_TRANSACTION_LIFETIME_MS,
  consumeLoginTransaction,
  createLoginTransaction,
  createSession,
  lookupSession,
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

function txValues() {
  return { state: randomValue(), nonce: randomValue(), codeVerifier: randomValue() };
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
  const tx = txValues();
  const login = createLoginTransaction(db, { transaction: tx, fingerprint: FP, now: T0 });
  if (!login.ok) throw new Error(login.reason);
  expect(login.handle).toMatch(/^[A-Za-z0-9_-]{43}$/);
  expect(login.handle === created.handle).toBe(false);

  const cells = allCells(db);
  expect(cells.length).toBeGreaterThan(0);
  for (const raw of [created.handle, login.handle]) {
    // Compared as booleans, so a failure never prints a handle.
    expect(cells.some((cell) => cell.includes(raw))).toBe(false);
  }
  const sha = (value: string) => createHash("sha256").update(value).digest("hex");
  expect(
    (db.query("SELECT handle_hash FROM auth_sessions").get() as { handle_hash: string }).handle_hash ===
      sha(created.handle),
  ).toBe(true);
  expect(
    (db.query("SELECT handle_hash FROM oidc_login_transactions").get() as { handle_hash: string })
      .handle_hash === sha(login.handle),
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

test("a login transaction can be consumed once", () => {
  const db = freshDb();
  const tx = txValues();
  const login = createLoginTransaction(db, { transaction: tx, returnTo: "/work", fingerprint: FP, now: T0 });
  if (!login.ok) throw new Error(login.reason);
  expect(login.expiresAt).toBe(T0.getTime() + LOGIN_TRANSACTION_LIFETIME_MS);
  const first = consumeLoginTransaction(db, login.handle, { now: at(MINUTE), fingerprint: FP, state: tx.state });
  expect(first.ok).toBe(true);
  if (first.ok) {
    expect(first.transaction.state === tx.state).toBe(true);
    expect(first.transaction.nonce === tx.nonce).toBe(true);
    expect(first.transaction.codeVerifier === tx.codeVerifier).toBe(true);
    expect(first.returnTo).toBe("/work");
  }
  expect(consumeLoginTransaction(db, login.handle, { now: at(MINUTE), fingerprint: FP, state: tx.state })).toEqual({
    ok: false,
    reason: "not_found",
  });
  db.close();

  // Two connections to one database file, each taking the same transaction:
  // exactly one gets it.
  const dir = mkdtempSync(join(process.env.TMPDIR || "/tmp", "dk-as-"));
  dirs.push(dir);
  const path = join(dir, "deckterm.db");
  const a = new Database(path);
  a.exec("PRAGMA journal_mode = WAL; PRAGMA busy_timeout = 5000");
  migrateFoundationDb(a);
  const b = new Database(path);
  b.exec("PRAGMA busy_timeout = 5000");
  const sharedTx = txValues();
  const shared = createLoginTransaction(a, { transaction: sharedTx, fingerprint: FP, now: T0 });
  if (!shared.ok) throw new Error(shared.reason);
  const results = [a, b].map((conn) =>
    consumeLoginTransaction(conn, shared.handle, { now: at(MINUTE), fingerprint: FP, state: sharedTx.state }).ok,
  );
  expect(results.filter(Boolean)).toHaveLength(1);
  a.close();
  b.close();
});

test("expired transaction refused", () => {
  const db = freshDb();
  const loginTx = txValues();
  const login = createLoginTransaction(db, { transaction: loginTx, fingerprint: FP, now: T0 });
  if (!login.ok) throw new Error(login.reason);
  expect(
    consumeLoginTransaction(db, login.handle, {
      now: at(LOGIN_TRANSACTION_LIFETIME_MS),
      fingerprint: FP,
      state: loginTx.state,
    }),
  ).toEqual({ ok: false, reason: "expired" });
  // Refused and gone.
  expect((db.query("SELECT COUNT(*) AS n FROM oidc_login_transactions").get() as { n: number }).n).toBe(0);
  const freshTx = txValues();
  const fresh = createLoginTransaction(db, { transaction: freshTx, fingerprint: FP, now: T0 });
  if (!fresh.ok) throw new Error(fresh.reason);
  expect(
    consumeLoginTransaction(db, fresh.handle, {
      now: at(LOGIN_TRANSACTION_LIFETIME_MS - 1),
      fingerprint: FP,
      state: freshTx.state,
    }).ok,
  ).toBe(true);
  // Malformed values are never stored.
  expect(
    createLoginTransaction(db, { transaction: { ...txValues(), codeVerifier: "short" }, fingerprint: FP, now: T0 }),
  ).toEqual({ ok: false, reason: "transaction_invalid" });
  db.close();
});

test("transaction table cap: expired rows go first, then the oldest sign-in in progress makes room", () => {
  const db = freshDb();
  expect(LOGIN_TRANSACTION_CAP).toBe(1000);
  const count = () => (db.query("SELECT COUNT(*) AS n FROM oidc_login_transactions").get() as { n: number }).n;
  // 400 made at T0 (expired by T0 + 10 min), 600 made five minutes later,
  // each a millisecond after the one before, so "the oldest" is one row.
  for (let i = 0; i < 400; i++) {
    expect(createLoginTransaction(db, { transaction: txValues(), fingerprint: FP, now: T0 }).ok).toBe(true);
  }
  const live: Array<{ handle: string; state: string }> = [];
  for (let i = 0; i < 600; i++) {
    const values = txValues();
    const made = createLoginTransaction(db, { transaction: values, fingerprint: FP, now: at(5 * MINUTE + i) });
    if (!made.ok) throw new Error(made.reason);
    expect(made.evicted).toBe(0);
    live.push({ handle: made.handle, state: values.state });
  }
  expect(count()).toBe(1000);

  // A full table never refuses a new sign-in, or a handful of addresses that
  // keep it full would lock everybody out. The oldest sign-in in progress
  // makes room: here one of the 400 made at T0, none of them expired yet.
  const newcomerValues = txValues();
  const newcomer = createLoginTransaction(db, {
    transaction: newcomerValues,
    fingerprint: FP,
    now: at(6 * MINUTE),
  });
  if (!newcomer.ok) throw new Error(newcomer.reason);
  expect(newcomer.evicted).toBe(1);
  expect(count()).toBe(1000);
  expect(
    (db.query("SELECT COUNT(*) AS n FROM oidc_login_transactions WHERE created_at = ?").get(T0.getTime()) as {
      n: number;
    }).n,
  ).toBe(399);

  // Once the rows made at T0 have expired they are deleted first, and nobody
  // is evicted while that leaves room.
  const later = at(10 * MINUTE);
  for (let i = 0; i < 399; i++) {
    const made = createLoginTransaction(db, { transaction: txValues(), fingerprint: FP, now: later });
    if (!made.ok) throw new Error(made.reason);
    expect(made.evicted).toBe(0);
  }
  expect(count()).toBe(1000);
  // Full of live rows: the next sign-in takes the place of the oldest one,
  // and of no other.
  const next = createLoginTransaction(db, { transaction: txValues(), fingerprint: FP, now: later });
  if (!next.ok) throw new Error(next.reason);
  expect(next.evicted).toBe(1);
  expect(count()).toBe(1000);
  expect(
    consumeLoginTransaction(db, live[0].handle, { now: later, fingerprint: FP, state: live[0].state }),
  ).toEqual({ ok: false, reason: "not_found" });
  for (const { handle, state } of live.slice(1, 6)) {
    expect(consumeLoginTransaction(db, handle, { now: later, fingerprint: FP, state }).ok).toBe(true);
  }
  expect(
    consumeLoginTransaction(db, newcomer.handle, { now: later, fingerprint: FP, state: newcomerValues.state }).ok,
  ).toBe(true);
  db.close();
});

test("start-up revokes sessions and deletes transactions with another fingerprint", () => {
  const db = freshDb();
  const alice = addPerson(db, "user_alice", "aaaaaaaa-0000-0000-0000-000000000001");
  const old = signIn(db, "user_alice", alice, { fingerprint: OTHER_FP });
  const current = signIn(db, "user_alice", alice);
  if (!old.ok || !current.ok) throw new Error("setup");
  const oldValues = txValues();
  const currentValues = txValues();
  const oldTx = createLoginTransaction(db, { transaction: oldValues, fingerprint: OTHER_FP, now: T0 });
  const currentTx = createLoginTransaction(db, { transaction: currentValues, fingerprint: FP, now: T0 });
  if (!oldTx.ok || !currentTx.ok) throw new Error("setup");

  // The callback refuses a transaction from another configuration on its own.
  const probeValues = txValues();
  const probe = createLoginTransaction(db, { transaction: probeValues, fingerprint: OTHER_FP, now: T0 });
  if (!probe.ok) throw new Error("setup");
  expect(
    consumeLoginTransaction(db, probe.handle, { now: at(MINUTE), fingerprint: FP, state: probeValues.state }),
  ).toEqual({
    ok: false,
    reason: "config_changed",
  });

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
  expect(
    consumeLoginTransaction(db, oldTx.handle, { now: at(2 * MINUTE), fingerprint: OTHER_FP, state: oldValues.state }),
  ).toEqual({
    ok: false,
    reason: "not_found",
  });
  expect(
    consumeLoginTransaction(db, currentTx.handle, { now: at(2 * MINUTE), fingerprint: FP, state: currentValues.state }).ok,
  ).toBe(true);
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
  createLoginTransaction(db, { transaction: txValues(), fingerprint: FP, now: T0 });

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

test("sweepExpired keeps live and recently ended sessions and removes expired transactions", () => {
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
  // The second is made before the first expires, so neither is cleared on
  // creation; at `now` only the first has expired.
  const oldTx = createLoginTransaction(db, { transaction: txValues(), fingerprint: FP, now: at(31 * DAY - 10 * MINUTE - 30_000) });
  const newValues = txValues();
  const newTx = createLoginTransaction(db, { transaction: newValues, fingerprint: FP, now: at(31 * DAY - 10 * MINUTE + 10_000) });
  if (!oldTx.ok || !newTx.ok) throw new Error("setup");

  expect(AUTH_SESSION_RETENTION_MS).toBe(30 * DAY);
  expect(sweepExpired(db, { now })).toEqual({ sessionsDeleted: 2, loginTransactionsDeleted: 1 });
  const left = (db.query("SELECT id FROM auth_sessions ORDER BY id").all() as Array<{ id: string }>).map((r) => r.id);
  expect(left.sort()).toEqual([live, recent].sort());
  expect(left.includes(idleLongAgo)).toBe(false);
  expect(consumeLoginTransaction(db, newTx.handle, { now, fingerprint: FP, state: newValues.state }).ok).toBe(true);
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

// Review R3 (F6): the state from the issuer's answer is part of the key, so
// another tab's sign-in or a made-up callback address cannot use up or end
// the sign-in in progress.
test("a login transaction is taken only with its own state; another state or none leaves it as it is", () => {
  const db = freshDb();
  const tx = txValues();
  const login = createLoginTransaction(db, { transaction: tx, returnTo: "/work", fingerprint: FP, now: T0 });
  if (!login.ok) throw new Error(login.reason);
  const row = () =>
    db
      .query("SELECT state, expires_at FROM oidc_login_transactions WHERE handle_hash = ?")
      .get(createHash("sha256").update(login.handle).digest("hex"));
  const before = row();
  expect(before).not.toBeNull();
  for (const state of [txValues().state, null, undefined, "", "short", tx.state + "x"]) {
    expect(consumeLoginTransaction(db, login.handle, { now: at(MINUTE), fingerprint: FP, state })).toEqual({
      ok: false,
      reason: "state_invalid",
    });
    expect(row()).toEqual(before);
  }
  // An unknown handle is not found, whatever the state.
  expect(consumeLoginTransaction(db, "Z".repeat(43), { now: at(MINUTE), fingerprint: FP, state: tx.state })).toEqual({
    ok: false,
    reason: "not_found",
  });
  // Its own state takes it, once.
  const taken = consumeLoginTransaction(db, login.handle, { now: at(MINUTE), fingerprint: FP, state: tx.state });
  expect(taken.ok).toBe(true);
  expect(row()).toBeNull();
  expect(consumeLoginTransaction(db, login.handle, { now: at(MINUTE), fingerprint: FP, state: tx.state })).toEqual({
    ok: false,
    reason: "not_found",
  });
  db.close();
});
