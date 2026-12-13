// Company sign-in slice O6 (docs/plans/2026-12-12-company-sign-in-oidc.md,
// 12.6; design 5.3 and 5.4; invariants I6, I7, I16): the record of sign-in
// sessions with open terminal sockets. In-memory databases with the real
// migrations, a clock the tests move and timers that fire only when a test
// says so (the 60-second sweep is never run unless a test calls it). Pure (no
// foundation singleton), so it runs in the first list of test:unit.
import { Database } from "bun:sqlite";
import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { migrateFoundationDb } from "./foundation-state";
import { createSession, revokeSession } from "./auth-sessions";
import {
  SESSION_ENDED_CLOSE_CODE,
  SESSION_ENDED_CLOSE_REASON,
  createSocketSessions,
  isTerminalInputMessage,
  terminalSocketSessionBinding,
  validateSocketSession,
} from "./oidc-socket-sessions";

const ISSUER = "https://login.microsoftonline.com/11111111-2222-3333-4444-555555555555/v2.0";
const FP = "a".repeat(64);
const OTHER_FP = "b".repeat(64);
const T0 = Date.parse("2026-12-12T08:00:00.000Z");
const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const IDLE = 120 * MINUTE;
const MAX = 12 * HOUR;

function freshDb(): Database {
  const db = new Database(":memory:");
  db.exec("PRAGMA foreign_keys = ON");
  migrateFoundationDb(db);
  return db;
}

function addPerson(db: Database, userId: string, objectId: string) {
  const now = new Date(T0).toISOString();
  db.query(
    `INSERT INTO users (id, email, display_name, role, disabled, created_at, updated_at)
     VALUES (?, ?, ?, 'member', 0, ?, ?)`,
  ).run(userId, `${userId}@example.test`, userId, now, now);
  db.query(
    `INSERT INTO auth_identities (id, provider, issuer, provider_subject, user_id, email, created_at, updated_at)
     VALUES (?, 'oidc', ?, ?, ?, NULL, ?, ?)`,
  ).run(`ident_${userId}`, ISSUER, `oid:${objectId}`, userId, now, now);
  return { provider: "oidc", issuer: ISSUER, subject: `oid:${objectId}` };
}

const OID_A = "1111aaaa-2222-4333-8444-55555555cafe";
const OID_B = "66666666-7777-4888-8999-aaaaaaaaaaaa";

/** A clock the test moves and timers that fire only in advance(). */
function harness() {
  const db = freshDb();
  let now = T0;
  let nextId = 1;
  const timers = new Map<number, { at: number; run: () => void }>();
  const clock = () => new Date(now);
  const sessions = createSocketSessions({
    db,
    fingerprint: FP,
    idleTimeoutMs: IDLE,
    clock,
    setTimer: (run, ms) => {
      const id = nextId++;
      timers.set(id, { at: now + ms, run });
      return id;
    },
    clearTimer: (id) => {
      timers.delete(id as number);
    },
  });
  /** Moves the clock; with fire, runs every timer that is due, in order. */
  function advance(ms: number, fire = true) {
    const target = now + ms;
    if (fire) {
      for (;;) {
        const due = [...timers.entries()]
          .filter(([, t]) => t.at <= target)
          .sort((a, b) => a[1].at - b[1].at)[0];
        if (!due) break;
        timers.delete(due[0]);
        now = Math.max(now, due[1].at);
        due[1].run();
      }
    }
    now = target;
  }
  function signIn(userId: string | null, identity: { provider: string; issuer: string; subject: string }, extra: { maxLifetimeMs?: number; fingerprint?: string } = {}) {
    const created = createSession(db, {
      userId,
      identity,
      fingerprint: extra.fingerprint ?? FP,
      now: clock(),
      idleTimeoutMs: IDLE,
      maxLifetimeMs: extra.maxLifetimeMs ?? MAX,
    });
    if (!created.ok) throw new Error(`session refused: ${created.reason}`);
    return created.session;
  }
  function row(id: string) {
    return db
      .query("SELECT idle_expires_at, last_activity_at FROM auth_sessions WHERE id = ?")
      .get(id) as { idle_expires_at: number; last_activity_at: number };
  }
  return { db, sessions, advance, signIn, row, timers, clock };
}

function socket() {
  const closes: Array<{ code?: number; reason?: string }> = [];
  return {
    closes,
    close(code?: number, reason?: string) {
      closes.push({ code, reason });
    },
  };
}

function expectEnded(s: ReturnType<typeof socket>) {
  expect(s.closes.length).toBeGreaterThanOrEqual(1);
  expect(s.closes[0]).toEqual({
    code: SESSION_ENDED_CLOSE_CODE,
    reason: SESSION_ENDED_CLOSE_REASON,
  });
}

test("validateSocketSession is the HTTP rule by row id, and a waiting session never qualifies", () => {
  const h = harness();
  // A session without a person exists only before anyone is added.
  const waiting = h.signIn(null, { provider: "oidc", issuer: ISSUER, subject: `oid:${OID_B}` });
  const a = addPerson(h.db, "user_a", OID_A);
  const good = h.signIn("user_a", a);
  const opts = { now: h.clock(), fingerprint: FP };
  const ok = validateSocketSession(h.db, good.id, opts);
  expect(ok.ok).toBe(true);
  expect(ok.ok && ok.session.userId).toBe("user_a");

  expect(validateSocketSession(h.db, good.id, { ...opts, fingerprint: OTHER_FP })).toEqual({ ok: false, reason: "config_changed" });
  expect(validateSocketSession(h.db, good.id, { ...opts, now: new Date(T0 + IDLE) })).toEqual({ ok: false, reason: "idle" });
  expect(validateSocketSession(h.db, "asess_unknown", opts)).toEqual({ ok: false, reason: "not_found" });

  expect(validateSocketSession(h.db, waiting.id, opts)).toEqual({ ok: false, reason: "bootstrap_required" });

  h.db.query("UPDATE users SET disabled = 1 WHERE id = 'user_a'").run();
  expect(validateSocketSession(h.db, good.id, opts)).toEqual({ ok: false, reason: "user_disabled" });
  h.db.query("UPDATE users SET disabled = 0 WHERE id = 'user_a'").run();
  revokeSession(h.db, good.id, { now: h.clock(), reason: "signed_out" });
  expect(validateSocketSession(h.db, good.id, opts)).toEqual({ ok: false, reason: "revoked" });
});

test("revoked session ⇒ close 4401: at once through endSession, and by the sweep when another writer revoked it", () => {
  const h = harness();
  const a = addPerson(h.db, "user_a", OID_A);
  const first = h.signIn("user_a", a);
  const second = h.signIn("user_a", a);
  const [s1, s2, s3] = [socket(), socket(), socket()];
  expect(h.sessions.register(first.id, s1)).toBe(true);
  expect(h.sessions.register(first.id, s2)).toBe(true);
  expect(h.sessions.register(second.id, s3)).toBe(true);

  // Sign-out: the store revokes, the route ends the sockets at once.
  revokeSession(h.db, first.id, { now: h.clock(), reason: "signed_out" });
  expect(h.sessions.endSession(first.id)).toBe(2);
  expectEnded(s1);
  expectEnded(s2);
  expect(s3.closes).toEqual([]);
  // Input on a closed session's socket is never delivered.
  expect(h.sessions.allowMessage(first.id, s1, true)).toBe(false);

  // A revoke the record was not told about: the backstop sweep finds it.
  revokeSession(h.db, second.id, { now: h.clock(), reason: "admin" });
  expect(s3.closes).toEqual([]);
  expect(h.sessions.sweep()).toBe(1);
  expectEnded(s3);
  expect(h.sessions.size()).toBe(0);
});

test("input after expiry is not delivered and closes the socket", () => {
  // Idle expiry, with no timer run (a late timer must not matter).
  {
    const h = harness();
    const a = addPerson(h.db, "user_a", OID_A);
    const session = h.signIn("user_a", a);
    const s = socket();
    expect(h.sessions.register(session.id, s)).toBe(true);
    h.advance(IDLE - 1, false);
    expect(s.closes).toEqual([]);
    h.advance(1, false);
    expect(h.sessions.allowMessage(session.id, s, true)).toBe(false);
    expectEnded(s);
    // The idle expiry did not move: the refused input extended nothing.
    expect(h.row(session.id).idle_expires_at).toBe(session.idleExpiresAt);
  }
  // Absolute expiry, with recent input keeping the idle time far away.
  {
    const h = harness();
    const a = addPerson(h.db, "user_a", OID_A);
    const session = h.signIn("user_a", a, { maxLifetimeMs: 30 * MINUTE });
    const s = socket();
    expect(h.sessions.register(session.id, s)).toBe(true);
    h.advance(29 * MINUTE, false);
    expect(h.sessions.allowMessage(session.id, s, true)).toBe(true);
    h.advance(MINUTE, false);
    expect(h.sessions.allowMessage(session.id, s, true)).toBe(false);
    expectEnded(s);
  }
  // A disabled person: the due touch changes zero rows, nothing is delivered.
  {
    const h = harness();
    const a = addPerson(h.db, "user_a", OID_A);
    const session = h.signIn("user_a", a);
    const s = socket();
    expect(h.sessions.register(session.id, s)).toBe(true);
    h.db.query("UPDATE users SET disabled = 1 WHERE id = 'user_a'").run();
    h.advance(MINUTE, false);
    expect(h.sessions.allowMessage(session.id, s, true)).toBe(false);
    expectEnded(s);
  }
});

test("session ended between upgrade and registration ⇒ socket closed right after registration", () => {
  const h = harness();
  const a = addPerson(h.db, "user_a", OID_A);
  const session = h.signIn("user_a", a);
  // The upgrade saw a good session ...
  expect(validateSocketSession(h.db, session.id, { now: h.clock(), fingerprint: FP }).ok).toBe(true);
  // ... and it was signed out before the socket was registered.
  revokeSession(h.db, session.id, { now: h.clock(), reason: "signed_out" });
  const s = socket();
  expect(h.sessions.register(session.id, s)).toBe(false);
  expectEnded(s);
  expect(h.sessions.size()).toBe(0);
  expect(h.timers.size).toBe(0);
  expect(h.sessions.allowMessage(session.id, s, true)).toBe(false);

  // A waiting session (no person, before the first owner) never keeps a
  // socket either.
  const before = harness();
  const waiting = before.signIn(null, { provider: "oidc", issuer: ISSUER, subject: `oid:${OID_B}` });
  const w = socket();
  expect(before.sessions.register(waiting.id, w)).toBe(false);
  expectEnded(w);
});

test("timer closes sockets at idle expiry with the sweep disabled", () => {
  const h = harness();
  const a = addPerson(h.db, "user_a", OID_A);
  const session = h.signIn("user_a", a);
  const [s1, s2] = [socket(), socket()];
  h.sessions.register(session.id, s1);
  h.sessions.register(session.id, s2);
  // One timer per session, not per socket.
  expect(h.timers.size).toBe(1);
  // Output and pings over two hours extend nothing.
  for (let minute = 1; minute < 120; minute += 1) {
    h.advance(MINUTE);
    expect(h.sessions.allowMessage(session.id, s1, false)).toBe(true);
  }
  expect(s1.closes).toEqual([]);
  h.advance(MINUTE - 1);
  expect(s1.closes).toEqual([]);
  h.advance(1);
  expectEnded(s1);
  expectEnded(s2);
  expect(h.sessions.size()).toBe(0);
  expect(h.timers.size).toBe(0);
});

test("timer moves when input extends the idle time", () => {
  const h = harness();
  const a = addPerson(h.db, "user_a", OID_A);
  const session = h.signIn("user_a", a);
  const s = socket();
  h.sessions.register(session.id, s);
  h.advance(90 * MINUTE);
  expect(h.sessions.allowMessage(session.id, s, true)).toBe(true);
  const moved = h.row(session.id).idle_expires_at;
  expect(moved).toBe(T0 + 90 * MINUTE + IDLE);
  // The old expiry passes without a close.
  h.advance(31 * MINUTE);
  expect(s.closes).toEqual([]);
  expect(h.timers.size).toBe(1);
  // The new one closes it.
  h.advance(moved - (T0 + 121 * MINUTE));
  expectEnded(s);
});

test("a timer that finds the idle time moved over HTTP sets itself again", () => {
  const h = harness();
  const a = addPerson(h.db, "user_a", OID_A);
  const session = h.signIn("user_a", a);
  const s = socket();
  h.sessions.register(session.id, s);
  // The page's activity header moved the idle time (the HTTP gate's touch).
  h.db
    .query("UPDATE auth_sessions SET last_activity_at = ?, idle_expires_at = ? WHERE id = ?")
    .run(T0 + 100 * MINUTE, T0 + 100 * MINUTE + IDLE, session.id);
  h.advance(IDLE);
  expect(s.closes).toEqual([]);
  // The timer read the session again: a message past the old expiry goes through.
  expect(h.sessions.allowMessage(session.id, s, false)).toBe(true);
  h.advance(100 * MINUTE);
  expectEnded(s);
});

test("resize, ping, output and empty input do not extend, input does (at most once a minute)", () => {
  // How the server tells input from the rest of a terminal socket's messages.
  expect(isTerminalInputMessage(JSON.stringify({ type: "input", data: "ls\r" }))).toBe(true);
  expect(isTerminalInputMessage("plain text")).toBe(true);
  expect(isTerminalInputMessage(new Uint8Array([108, 115]))).toBe(true);
  for (const type of ["resize", "ping", "scrollback", "scroll-to", "resume-ready"]) {
    expect(isTerminalInputMessage(JSON.stringify({ type, cols: 80, rows: 24 }))).toBe(false);
  }
  // Review round 2: input that delivers nothing is not activity.
  const emptyInput = JSON.stringify({ type: "input", data: "" });
  expect(isTerminalInputMessage(emptyInput)).toBe(false);
  expect(isTerminalInputMessage(new Uint8Array(0))).toBe(false);

  const h = harness();
  const a = addPerson(h.db, "user_a", OID_A);
  const session = h.signIn("user_a", a);
  const s = socket();
  h.sessions.register(session.id, s);
  const before = h.row(session.id);
  h.advance(10 * MINUTE);
  for (let i = 0; i < 5; i += 1) {
    expect(h.sessions.allowMessage(session.id, s, false)).toBe(true);
  }
  expect(h.row(session.id)).toEqual(before);
  // Empty input, read as the server reads it, does not extend either.
  expect(h.sessions.allowMessage(session.id, s, isTerminalInputMessage(emptyInput))).toBe(true);
  expect(h.row(session.id)).toEqual(before);

  expect(h.sessions.allowMessage(session.id, s, true)).toBe(true);
  const touched = h.row(session.id);
  expect(touched.last_activity_at).toBe(T0 + 10 * MINUTE);
  expect(touched.idle_expires_at).toBe(T0 + 10 * MINUTE + IDLE);
  // Within the minute: delivered, no second write.
  h.advance(59 * 1000);
  expect(h.sessions.allowMessage(session.id, s, true)).toBe(true);
  expect(h.row(session.id)).toEqual(touched);
  h.advance(1000);
  expect(h.sessions.allowMessage(session.id, s, true)).toBe(true);
  expect(h.row(session.id).last_activity_at).toBe(T0 + 11 * MINUTE);
});

test("disable closes the sockets of every session of that person, and only theirs", () => {
  const h = harness();
  const a = addPerson(h.db, "user_a", OID_A);
  const b = addPerson(h.db, "user_b", OID_B);
  const [a1, a2, b1] = [socket(), socket(), socket()];
  h.sessions.register(h.signIn("user_a", a).id, a1);
  h.sessions.register(h.signIn("user_a", a).id, a2);
  const bSession = h.signIn("user_b", b);
  h.sessions.register(bSession.id, b1);
  expect(h.sessions.endSessionsOfUser("user_a")).toBe(2);
  expectEnded(a1);
  expectEnded(a2);
  expect(b1.closes).toEqual([]);
  expect(h.sessions.size()).toBe(1);
  expect(h.sessions.allowMessage(bSession.id, b1, true)).toBe(true);
});

test("Cloudflare-mode sockets are never touched by timers or the sweep", () => {
  // A socket of another mode carries no sign-in session, so the server never
  // registers it; whatever happens to the sign-in sockets beside it, it is
  // never closed from here.
  const h = harness();
  const a = addPerson(h.db, "user_a", OID_A);
  const session = h.signIn("user_a", a);
  const signedIn = socket();
  const cloudflare = socket();
  h.sessions.register(session.id, signedIn);
  h.sessions.sweep();
  h.advance(IDLE);
  h.sessions.sweep();
  h.sessions.endSessionsOfUser("user_a");
  h.sessions.endSession(session.id);
  expectEnded(signedIn);
  expect(cloudflare.closes).toEqual([]);
  // With no sign-in socket nothing is held and no timer is set.
  const empty = harness();
  expect(empty.sessions.sweep()).toBe(0);
  expect(empty.timers.size).toBe(0);
  expect(empty.sessions.size()).toBe(0);
});

test("a closed socket is forgotten, and the session's timer goes with its last socket", () => {
  const h = harness();
  const a = addPerson(h.db, "user_a", OID_A);
  const session = h.signIn("user_a", a);
  const [s1, s2] = [socket(), socket()];
  h.sessions.register(session.id, s1);
  h.sessions.register(session.id, s2);
  h.sessions.unregister(session.id, s1);
  expect(h.sessions.size()).toBe(1);
  expect(h.timers.size).toBe(1);
  expect(h.sessions.allowMessage(session.id, s1, true)).toBe(false);
  h.sessions.unregister(session.id, s2);
  expect(h.sessions.size()).toBe(0);
  expect(h.timers.size).toBe(0);
});

// Review of slice O6: in server.ts the session check must come before the
// message is looked at in any other way. A read-only socket's input is
// discarded early; placed after that, the check would not close the socket of
// an ended session on such a message. And input that is discarded must never
// extend the idle time. (The window is the few milliseconds between an expiry
// and its timer, so the order is pinned here, in the source.)
test("server.ts checks the session before it discards a read-only socket's message, and a read-only socket never counts as input", () => {
  const source = readFileSync(join(import.meta.dir, "..", "server.ts"), "utf8");
  const start = source.indexOf("message(ws: ServerWebSocket<WsData>, message) {");
  expect(start).toBeGreaterThan(-1);
  const handler = source.slice(start, source.indexOf("close(ws: ServerWebSocket<WsData>) {", start));
  const check = handler.indexOf("oidcSocketSessions?.allowMessage(");
  const readOnlyFilter = handler.indexOf('data.mode === "read"');
  expect(check).toBeGreaterThan(-1);
  expect(readOnlyFilter).toBeGreaterThan(-1);
  expect(check).toBeLessThan(readOnlyFilter);
  expect(handler.slice(check, check + 220)).toContain(
    'data.mode !== "read" && isTerminalInputMessage(message)',
  );
  // One check only.
  expect(handler.split("oidcSocketSessions?.allowMessage(").length).toBe(2);
});

// Review of the integrated sign-in pass (F2): with company sign-in on, a
// terminal socket is always tied to the sign-in session it came through. An
// actor without a session id (which the upgrade cannot produce today) gets the
// answer an upgrade without a valid session gets, and open() closes a socket
// without the tie should one ever arrive. With company sign-in off nothing
// changes: no tie and no refusal.
test("in company sign-in mode an upgrade whose actor has no session id is refused (fail closed); with sign-in off nothing changes", () => {
  const actor = {
    id: "user_0123456789ab",
    email: "a@example.test",
    source: "oidc" as const,
    issuer: ISSUER,
    subject: `oid:${OID_A}`,
  };
  expect(terminalSocketSessionBinding(true, { ...actor, sessionId: "auth_1" })).toEqual({
    ok: true,
    authSessionId: "auth_1",
  });
  for (const unbound of [
    actor,
    { ...actor, sessionId: "" },
    { ...actor, source: "cloudflare_access" as const, sessionId: "auth_1" },
    undefined,
  ]) {
    expect(terminalSocketSessionBinding(true, unbound)).toEqual({ ok: false });
  }
  const cloudflare = { id: "a@example.test", email: "a@example.test", source: "cloudflare_access" as const };
  expect(terminalSocketSessionBinding(false, cloudflare)).toEqual({ ok: true });
  expect(terminalSocketSessionBinding(false, undefined)).toEqual({ ok: true });

  // server.ts uses it: the refusal comes right after authentication, with the
  // answer of an upgrade without a valid session, and the socket carries only
  // the session id it returned.
  const source = readFileSync(join(import.meta.dir, "..", "server.ts"), "utf8");
  const fetchStart = source.indexOf('if (url.pathname.startsWith("/ws/terminals/")) {');
  const upgradeAt = source.indexOf("server.upgrade(req, {", fetchStart);
  const route = source.slice(fetchStart, upgradeAt);
  const binding = route.indexOf("terminalSocketSessionBinding(");
  expect(binding).toBeGreaterThan(route.indexOf("authenticateWebSocketRequest(req)"));
  // The route answers through refuse(): an upgrade gets the plain text with
  // the status, and a check request (M8b) the same status as JSON with the
  // reason.
  expect(route.slice(binding, binding + 400)).toContain(
    'return refuse(401, "signin_required", {',
  );
  expect(route).toContain(": new Response(text, { status });");
  const data = source.slice(upgradeAt, source.indexOf("if (success) return undefined;", upgradeAt));
  expect(data).toContain("authSessionId: socketBinding.authSessionId");
  expect(data).not.toContain("auth.actor.sessionId");
  // open(): in sign-in mode a socket without the tie closes with 4401 before
  // it does anything.
  const openStart = source.indexOf("open(ws: ServerWebSocket<WsData>) {");
  const open = source.slice(openStart, source.indexOf("handoffTmuxSession(", openStart));
  expect(open).toContain("data.authSessionId === undefined");
  expect(open).toContain("ws.close(SESSION_ENDED_CLOSE_CODE, SESSION_ENDED_CLOSE_REASON)");
});

// Review round 2 of the integrated sign-in pass (P1-2): a message counts as
// activity exactly when the message handler in server.ts writes at least one
// character to the terminal. Read against the handler line by line: binary is
// decoded and written; text that is not JSON is written as it is (the catch);
// JSON null makes the handler's ".type" read throw, so its catch writes the
// text as it is; JSON whose type is "input" writes its data, and the handler
// drops an input whose data is not a string; everything else (other JSON
// values, resize, ping, scroll, resume) writes nothing.
test("only a message that delivers at least one character counts as input", () => {
  const cases: Array<[string, string | Uint8Array, boolean]> = [
    ["empty binary", new Uint8Array(0), false],
    ["one byte", new Uint8Array([97]), true],
    // The handler writes the decoded text, and a lone byte-order mark decodes
    // to nothing.
    ["a lone byte-order mark", new Uint8Array([0xef, 0xbb, 0xbf]), false],
    ["a byte-order mark and one character", new Uint8Array([0xef, 0xbb, 0xbf, 97]), true],
    ["empty text", "", false],
    ["plain text", "ls -la", true],
    ["JSON null", "null", true],
    ["JSON number", "5", false],
    ["JSON string", JSON.stringify("x"), false],
    ["JSON array", "[]", false],
    ["JSON object", "{}", false],
    ["input with an empty string", JSON.stringify({ type: "input", data: "" }), false],
    ["input with one character", JSON.stringify({ type: "input", data: "a" }), true],
    ["input with a number", JSON.stringify({ type: "input", data: 5 }), false],
    ["input with an object", JSON.stringify({ type: "input", data: { a: 1 } }), false],
    ["input without data", JSON.stringify({ type: "input" }), false],
    ["resize", JSON.stringify({ type: "resize", cols: 80, rows: 24 }), false],
    ["ping", JSON.stringify({ type: "ping" }), false],
  ];
  const answers = cases.map(([name, message]) => [name, isTerminalInputMessage(message)]);
  expect(answers).toEqual(cases.map(([name, , expected]) => [name, expected]));

  // server.ts drops an input message whose data is not a string before it
  // touches the terminal (no activity time, no prompt state, no write).
  const source = readFileSync(join(import.meta.dir, "..", "server.ts"), "utf8");
  const branch = source.indexOf('if (parsed.type === "input") {');
  expect(branch).toBeGreaterThan(-1);
  const body = source.slice(branch, source.indexOf("writeTerminalInput(", branch));
  const guard = body.indexOf('if (typeof parsed.data !== "string") return;');
  expect(guard).toBeGreaterThan(-1);
  expect(guard).toBeLessThan(body.indexOf("term.lastActivityAt = Date.now();"));
});
