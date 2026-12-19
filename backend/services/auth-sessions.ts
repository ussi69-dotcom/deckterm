// Company sign-in (OpenID Connect with Microsoft Entra ID), slice O3: the
// server-side store of sign-in sessions and of sign-ins in progress
// (docs/plans/2026-12-12-company-sign-in-oidc-design.md sections 5.1, 5.2,
// 5.3, 5.6, 6.1 and 10; docs/plans/2026-12-12-company-sign-in-oidc.md, 12.3).
//
// Two tables (foundation-state.ts, migration 14):
//   auth_sessions            one row per signed-in browser. The browser holds
//                            a random handle in a cookie; the row holds only
//                            the SHA-256 of that handle.
//   oidc_login_transactions  one row per sign-in in progress: state, nonce and
//                            the PKCE verifier that the OIDC client hands back,
//                            keyed by the SHA-256 of a second random handle.
//
// Rules this module keeps:
// - A raw handle exists in memory once, when it is made, and is returned
//   once. It is never written to the database, logged or returned again.
// - Whether a session is still good is decided by one SQL statement: the
//   lookup is one SELECT, the touch one UPDATE, both with the same
//   conditions (not revoked, same configuration fingerprint, before the
//   absolute and the idle expiry, and for a session with a person: that
//   person exists and is enabled, and the identity still maps to them).
//   When the touch changes nothing, a read afterwards only names the reason.
// - Creating a session re-checks the person and the identity inside the
//   insert's own transaction; a refusal leaves no row.
// - A login transaction is taken by one DELETE ... RETURNING, so it can be
//   used once, also by two callers at the same time.
// - No function here reads the clock: every caller passes `now`.
//
// No route uses this module yet: slice O5 adds sign-in, sign-out and the
// session gate, and wires revokeForeignFingerprints into start-up. With
// company sign-in not configured both tables stay empty.

import type { Database } from "bun:sqlite";
import { createHash } from "node:crypto";
import { isOidcObjectIdSubject } from "./foundation-actors";
import { foundationHasOwner } from "./foundation-state";
import { OIDC_SESSION_DEFAULTS } from "./oidc-config";

// ── fixed values (design 5.1 and 5.3) ─────────────────────────────────────

/** Absolute session lifetime when the caller passes none (design 5.3: 12 h,
 * DECKTERM_SESSION_MAX_HOURS). */
export const AUTH_SESSION_MAX_LIFETIME_MS =
  OIDC_SESSION_DEFAULTS.maxHours * 60 * 60 * 1000;

/** Idle time after which a session ends when the caller passes none (design
 * 5.3: 2 h, DECKTERM_SESSION_IDLE_MINUTES). */
export const AUTH_SESSION_IDLE_TIMEOUT_MS =
  OIDC_SESSION_DEFAULTS.idleMinutes * 60 * 1000;

/** Callers touch a session at most this often (design 5.3: "at most once a
 * minute per session"). The store itself does not throttle. */
export const AUTH_SESSION_TOUCH_INTERVAL_MS = 60 * 1000;

/** A sign-in in progress expires after 10 minutes (design 5.1). */
export const LOGIN_TRANSACTION_LIFETIME_MS = 10 * 60 * 1000;

/** At most this many sign-ins in progress exist at once (design 5.1). */
export const LOGIN_TRANSACTION_CAP = 1_000;

/** How long an ended session row (revoked or expired) is kept before the
 * retention sweep deletes it. The design names no period; 30 days matches the
 * default for ended terminal sessions (DECKTERM_SESSION_RETENTION_DAYS). Audit
 * rows are separate and are never deleted here. */
export const AUTH_SESSION_RETENTION_MS = 30 * 24 * 60 * 60 * 1000;

/** Longest user-agent text kept on a session row (design 5.3: "short"). */
export const AUTH_SESSION_USER_AGENT_MAX = 200;

/** Why a session was revoked (design 5.3, "Revocation"). */
export const AUTH_SESSION_REVOKE_REASONS = [
  "signed_out",
  "user_disabled",
  "admin",
  "config_changed",
  "command_line",
  "rotated",
  // The first owner was made (slice O4): the sign-ins that were waiting
  // without a person at that moment end, so nobody stays half-signed-in.
  "bootstrap_complete",
] as const;
export type AuthSessionRevokeReason =
  (typeof AUTH_SESSION_REVOKE_REASONS)[number];

/** Why a session is not (or no longer) good. */
export type AuthSessionEndReason =
  | "not_found"
  | "revoked"
  | "config_changed"
  | "expired"
  | "idle"
  | "user_missing"
  | "user_disabled"
  | "identity_changed"
  /** Only if another writer changed the row between the refused touch and
   * the read that explains it; one process owns the state folder, so this
   * is not expected. The refusal stands either way. */
  | "ended";

export type AuthSessionCreateRefusal =
  | "identity_invalid"
  | "user_missing"
  | "user_disabled"
  | "identity_changed"
  /** A session without a person exists only before the first owner. */
  | "bootstrap_complete";

export type AuthSession = Readonly<{
  id: string;
  userId: string | null;
  provider: string;
  issuer: string;
  subject: string;
  email: string | null;
  userAgent: string | null;
  createdAt: number;
  lastActivityAt: number;
  idleExpiresAt: number;
  expiresAt: number;
}>;

/** The three values the OIDC client's startSignIn returns (slice O2's
 * OidcLoginTransaction), repeated here so this module does not import the
 * client. */
export type LoginTransactionValues = Readonly<{
  state: string;
  nonce: string;
  codeVerifier: string;
}>;

// ── helpers ───────────────────────────────────────────────────────────────

const HANDLE = /^[A-Za-z0-9_-]{43}$/;
/** A configuration fingerprint: SHA-256, lower-case hex. */
export const FINGERPRINT = /^[0-9a-f]{64}$/;
/** state and nonce as the OIDC client makes them (base64url). The sign-in
 * cookie (signin-cookie.ts) checks the values it opens with these too. */
export const RANDOM_VALUE = /^[A-Za-z0-9_-]{43,128}$/;
/** A PKCE verifier (RFC 7636 section 4.1: 43 to 128 unreserved characters). */
export const CODE_VERIFIER = /^[A-Za-z0-9._~-]{43,128}$/;

function millis(now: Date): number {
  const value = now instanceof Date ? now.getTime() : Number.NaN;
  if (!Number.isFinite(value)) throw new TypeError("now must be a valid Date");
  return value;
}

function positiveMs(value: number, name: string): number {
  if (!Number.isSafeInteger(value) || value <= 0) {
    throw new TypeError(`${name} must be a positive whole number of milliseconds`);
  }
  return value;
}

function requireFingerprint(fingerprint: string): string {
  if (typeof fingerprint !== "string" || !FINGERPRINT.test(fingerprint)) {
    throw new TypeError("fingerprint must be the configuration's SHA-256 hex");
  }
  return fingerprint;
}

/** 32 random bytes, base64url: the raw handle a cookie carries. */
function newHandle(): string {
  const bytes = new Uint8Array(32);
  crypto.getRandomValues(bytes);
  const handle = Buffer.from(bytes).toString("base64url");
  bytes.fill(0);
  return handle;
}

/**
 * SHA-256 (hex) of a raw handle: what the tables store. A plain hash is
 * enough here because the handle is 256 bits from a cryptographic random
 * source: nobody can guess it or search a list for it, which is what slow
 * password hashes or a salt would protect against. A keyed hash would help
 * only an attacker who can read the database but not the key, and both would
 * sit in the same state folder. The design (5.2, 5.3) asks for SHA-256.
 */
export function hashHandle(handle: string): string {
  return createHash("sha256").update(handle, "utf8").digest("hex");
}

function newSessionId(): string {
  const bytes = new Uint8Array(12);
  crypto.getRandomValues(bytes);
  return `asess_${Buffer.from(bytes).toString("hex")}`;
}

function shortUserAgent(value: string | null | undefined): string | null {
  if (typeof value !== "string") return null;
  const text = value.replace(/[\u0000-\u001f\u007f]/g, " ").trim();
  return text ? text.slice(0, AUTH_SESSION_USER_AGENT_MAX) : null;
}

type SessionRowRaw = {
  id: string;
  user_id: string | null;
  provider: string;
  issuer: string;
  subject: string;
  email: string | null;
  user_agent: string | null;
  created_at: number;
  last_activity_at: number;
  idle_expires_at: number;
  expires_at: number;
};

type SessionFlags = SessionRowRaw & {
  revoked: number;
  same_fingerprint: number;
  before_expiry: number;
  before_idle: number;
  user_exists: number;
  user_enabled: number;
  identity_maps: number;
};

function mapSession(row: SessionRowRaw): AuthSession {
  return Object.freeze({
    id: row.id,
    userId: row.user_id,
    provider: row.provider,
    issuer: row.issuer,
    subject: row.subject,
    email: row.email,
    userAgent: row.user_agent,
    createdAt: Number(row.created_at),
    lastActivityAt: Number(row.last_activity_at),
    idleExpiresAt: Number(row.idle_expires_at),
    expiresAt: Number(row.expires_at),
  });
}

// The one definition of "still good" (design 5.3). The touch uses it as its
// WHERE clause; the lookup reads the same conditions as flags.
const USER_ENABLED = `EXISTS (SELECT 1 FROM users u
    WHERE u.id = s.user_id AND u.disabled = 0)`;
const IDENTITY_MAPS = `EXISTS (SELECT 1 FROM auth_identities i
    WHERE i.provider = s.provider AND i.issuer = s.issuer
      AND i.provider_subject = s.subject AND i.user_id = s.user_id)`;
const LIVE = `s.revoked_at IS NULL
  AND s.config_fingerprint = $fingerprint
  AND s.expires_at > $now
  AND s.idle_expires_at > $now
  AND (s.user_id IS NULL OR (${USER_ENABLED} AND ${IDENTITY_MAPS}))`;

const FLAGS_SELECT = `SELECT s.id, s.user_id, s.provider, s.issuer, s.subject,
    s.email, s.user_agent, s.created_at, s.last_activity_at,
    s.idle_expires_at, s.expires_at,
    (s.revoked_at IS NOT NULL) AS revoked,
    (s.config_fingerprint = $fingerprint) AS same_fingerprint,
    (s.expires_at > $now) AS before_expiry,
    (s.idle_expires_at > $now) AS before_idle,
    EXISTS (SELECT 1 FROM users u WHERE u.id = s.user_id) AS user_exists,
    ${USER_ENABLED} AS user_enabled,
    ${IDENTITY_MAPS} AS identity_maps
  FROM auth_sessions s`;

/** The first reason in a fixed order, or null when the session is good. */
function endReason(flags: SessionFlags): AuthSessionEndReason | null {
  if (flags.revoked) return "revoked";
  if (!flags.same_fingerprint) return "config_changed";
  if (!flags.before_expiry) return "expired";
  if (!flags.before_idle) return "idle";
  if (flags.user_id !== null) {
    if (!flags.user_exists) return "user_missing";
    if (!flags.user_enabled) return "user_disabled";
    if (!flags.identity_maps) return "identity_changed";
  }
  return null;
}

// ── sessions ──────────────────────────────────────────────────────────────

export type CreateSessionInput = {
  /** null only for the pre-bootstrap session (design 5.3). */
  userId: string | null;
  /** The identity triple (design 6.1): ('oidc', issuer, 'oid:<object id>'). */
  identity: Readonly<{ provider: string; issuer: string; subject: string }>;
  /** Display only, never a lookup key. */
  email?: string | null;
  userAgent?: string | null;
  fingerprint: string;
  now: Date;
  maxLifetimeMs?: number;
  idleTimeoutMs?: number;
};

export type CreateSessionResult =
  | Readonly<{
      ok: true;
      /** The raw handle for the cookie. Returned this once; never stored. */
      handle: string;
      session: AuthSession;
    }>
  | Readonly<{ ok: false; reason: AuthSessionCreateRefusal }>;

/**
 * Creates a session in one immediate transaction that first re-checks, at
 * that moment, that the person exists and is enabled and that the identity
 * triple still maps to them (design 5.2 step 7), or, for a session without a
 * person, that the server has no owner yet. Any refusal leaves no row.
 */
export function createSession(
  db: Database,
  input: CreateSessionInput,
): CreateSessionResult {
  const now = millis(input.now);
  const fingerprint = requireFingerprint(input.fingerprint);
  const maxLifetime = positiveMs(
    input.maxLifetimeMs ?? AUTH_SESSION_MAX_LIFETIME_MS,
    "maxLifetimeMs",
  );
  const idleTimeout = positiveMs(
    input.idleTimeoutMs ?? AUTH_SESSION_IDLE_TIMEOUT_MS,
    "idleTimeoutMs",
  );
  const { provider, issuer, subject } = input.identity ?? ({} as never);
  if (
    provider !== "oidc" ||
    typeof issuer !== "string" ||
    issuer === "" ||
    !isOidcObjectIdSubject(subject) ||
    (input.userId !== null &&
      (typeof input.userId !== "string" || input.userId === ""))
  ) {
    return { ok: false, reason: "identity_invalid" };
  }

  const create = db.transaction((): CreateSessionResult => {
    if (input.userId === null) {
      if (foundationHasOwner(db)) return { ok: false, reason: "bootstrap_complete" };
    } else {
      const user = db
        .query("SELECT disabled FROM users WHERE id = ?")
        .get(input.userId) as { disabled: number } | null;
      if (!user) return { ok: false, reason: "user_missing" };
      if (user.disabled) return { ok: false, reason: "user_disabled" };
      const mapped = db
        .query(
          `SELECT 1 FROM auth_identities
           WHERE provider = ? AND issuer = ? AND provider_subject = ? AND user_id = ?`,
        )
        .get(provider, issuer, subject, input.userId);
      if (!mapped) return { ok: false, reason: "identity_changed" };
    }

    const handle = newHandle();
    const row: SessionRowRaw = {
      id: newSessionId(),
      user_id: input.userId,
      provider,
      issuer,
      subject,
      email: typeof input.email === "string" && input.email ? input.email : null,
      user_agent: shortUserAgent(input.userAgent),
      created_at: now,
      last_activity_at: now,
      idle_expires_at: now + idleTimeout,
      expires_at: now + maxLifetime,
    };
    db.query(
      `INSERT INTO auth_sessions
        (id, handle_hash, user_id, provider, issuer, subject, email, user_agent,
         config_fingerprint, created_at, last_activity_at, idle_expires_at,
         expires_at, revoked_at, revoke_reason)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, NULL, NULL)`,
    ).run(
      row.id,
      hashHandle(handle),
      row.user_id,
      row.provider,
      row.issuer,
      row.subject,
      row.email,
      row.user_agent,
      fingerprint,
      row.created_at,
      row.last_activity_at,
      row.idle_expires_at,
      row.expires_at,
    );
    return { ok: true, handle, session: mapSession(row) };
  });
  return create.immediate();
}

export type SessionCheck =
  | Readonly<{ ok: true; session: AuthSession }>
  | Readonly<{ ok: false; reason: AuthSessionEndReason }>;

/**
 * Finds the session for a raw handle (the cookie value) and says whether it
 * is good now. One SELECT reads the row and every condition together, so
 * the answer describes one moment. Changes nothing.
 */
export function lookupSession(
  db: Database,
  handle: string,
  opts: { now: Date; fingerprint: string },
): SessionCheck {
  const now = millis(opts.now);
  const fingerprint = requireFingerprint(opts.fingerprint);
  if (typeof handle !== "string" || !HANDLE.test(handle)) {
    return { ok: false, reason: "not_found" };
  }
  const flags = db
    .query(`${FLAGS_SELECT} WHERE s.handle_hash = $hash`)
    .get({ $hash: hashHandle(handle), $now: now, $fingerprint: fingerprint }) as
    | SessionFlags
    | null;
  if (!flags) return { ok: false, reason: "not_found" };
  const reason = endReason(flags);
  return reason ? { ok: false, reason } : { ok: true, session: mapSession(flags) };
}

/**
 * The same check as lookupSession, for a session's row id instead of its
 * handle (slice O6: a terminal socket carries only the row id, design 5.4).
 * The same SELECT and the same conditions; changes nothing.
 */
export function lookupSessionById(
  db: Database,
  sessionId: string,
  opts: { now: Date; fingerprint: string },
): SessionCheck {
  const now = millis(opts.now);
  const fingerprint = requireFingerprint(opts.fingerprint);
  if (typeof sessionId !== "string" || sessionId === "") {
    return { ok: false, reason: "not_found" };
  }
  const flags = db
    .query(`${FLAGS_SELECT} WHERE s.id = $id`)
    .get({ $id: sessionId, $now: now, $fingerprint: fingerprint }) as
    | SessionFlags
    | null;
  if (!flags) return { ok: false, reason: "not_found" };
  const reason = endReason(flags);
  return reason ? { ok: false, reason } : { ok: true, session: mapSession(flags) };
}

export type TouchResult =
  | Readonly<{ ok: true; idleExpiresAt: number }>
  | Readonly<{ ok: false; reason: AuthSessionEndReason }>;

/**
 * Records real activity (design 5.3): one UPDATE that moves the idle expiry
 * only when the session is good at this moment. When it changes no row the
 * session has ended and the caller refuses the request or input; a read
 * afterwards names the reason and changes nothing. The absolute expiry never
 * moves.
 */
export function touchSession(
  db: Database,
  sessionId: string,
  opts: { now: Date; fingerprint: string; idleTimeoutMs?: number },
): TouchResult {
  const now = millis(opts.now);
  const fingerprint = requireFingerprint(opts.fingerprint);
  const idleTimeout = positiveMs(
    opts.idleTimeoutMs ?? AUTH_SESSION_IDLE_TIMEOUT_MS,
    "idleTimeoutMs",
  );
  const idleExpiresAt = now + idleTimeout;
  const changed = db
    .query(
      `UPDATE auth_sessions AS s
       SET last_activity_at = $now, idle_expires_at = $idle
       WHERE s.id = $id AND ${LIVE}`,
    )
    .run({
      $now: now,
      $idle: idleExpiresAt,
      $id: sessionId,
      $fingerprint: fingerprint,
    }).changes;
  if (changed === 1) return { ok: true, idleExpiresAt };
  const flags = db
    .query(`${FLAGS_SELECT} WHERE s.id = $id`)
    .get({ $id: sessionId, $now: now, $fingerprint: fingerprint }) as
    | SessionFlags
    | null;
  if (!flags) return { ok: false, reason: "not_found" };
  return { ok: false, reason: endReason(flags) ?? "ended" };
}

function requireRevokeReason(reason: AuthSessionRevokeReason): string {
  if (!AUTH_SESSION_REVOKE_REASONS.includes(reason)) {
    throw new TypeError("unknown revoke reason");
  }
  return reason;
}

/** Revokes one session by its row id. True when it was not revoked before. */
export function revokeSession(
  db: Database,
  sessionId: string,
  opts: { now: Date; reason: AuthSessionRevokeReason },
): boolean {
  const now = millis(opts.now);
  const reason = requireRevokeReason(opts.reason);
  return (
    db
      .query(
        `UPDATE auth_sessions SET revoked_at = ?, revoke_reason = ?
         WHERE id = ? AND revoked_at IS NULL`,
      )
      .run(now, reason, sessionId).changes === 1
  );
}

/** Revokes every not yet revoked session of one person; returns how many. */
export function revokeAllSessionsForUser(
  db: Database,
  userId: string,
  opts: { now: Date; reason: AuthSessionRevokeReason },
): number {
  const now = millis(opts.now);
  const reason = requireRevokeReason(opts.reason);
  return db
    .query(
      `UPDATE auth_sessions SET revoked_at = ?, revoke_reason = ?
       WHERE user_id = ? AND revoked_at IS NULL`,
    )
    .run(now, reason, userId).changes;
}

/**
 * Revokes every not yet revoked session (expired ones included, so none can
 * come back if the clock is set back) and deletes every sign-in in progress,
 * in one transaction. Used by scripts/auth-sessions-revoke.ts (design 7.1).
 */
export function revokeAllSessions(
  db: Database,
  opts: { now: Date; reason: AuthSessionRevokeReason },
): { sessionsRevoked: number; loginTransactionsDeleted: number } {
  const now = millis(opts.now);
  const reason = requireRevokeReason(opts.reason);
  return db.transaction(() => ({
    sessionsRevoked: db
      .query(
        `UPDATE auth_sessions SET revoked_at = ?, revoke_reason = ?
         WHERE revoked_at IS NULL`,
      )
      .run(now, reason).changes,
    loginTransactionsDeleted: db
      .query("DELETE FROM oidc_login_transactions")
      .run().changes,
  })).immediate();
}

/**
 * Start-up step (design 5.6): revokes every session (reason config_changed)
 * and deletes every sign-in in progress whose configuration fingerprint is
 * not the current one. Nothing calls it yet; slice O5 runs it at start-up
 * when company sign-in is on.
 */
export function revokeForeignFingerprints(
  db: Database,
  opts: { now: Date; fingerprint: string },
): { sessionsRevoked: number; loginTransactionsDeleted: number } {
  const now = millis(opts.now);
  const fingerprint = requireFingerprint(opts.fingerprint);
  return db.transaction(() => ({
    sessionsRevoked: db
      .query(
        `UPDATE auth_sessions SET revoked_at = ?, revoke_reason = 'config_changed'
         WHERE revoked_at IS NULL AND config_fingerprint != ?`,
      )
      .run(now, fingerprint).changes,
    loginTransactionsDeleted: db
      .query("DELETE FROM oidc_login_transactions WHERE config_fingerprint != ?")
      .run(fingerprint).changes,
  })).immediate();
}

/**
 * Retention (called by the daily prune in retention.ts): deletes every
 * expired sign-in in progress, and every session row that ended (revoked,
 * past its absolute expiry or past its idle expiry) longer ago than the
 * retention period. Live sessions are never touched. Audit rows are in
 * another table and stay.
 */
export function sweepExpired(
  db: Database,
  opts: { now: Date; retentionMs?: number },
): { sessionsDeleted: number; loginTransactionsDeleted: number } {
  const now = millis(opts.now);
  const cutoff =
    now - positiveMs(opts.retentionMs ?? AUTH_SESSION_RETENTION_MS, "retentionMs");
  return db.transaction(() => ({
    sessionsDeleted: db
      .query(
        `DELETE FROM auth_sessions
         WHERE (revoked_at IS NOT NULL AND revoked_at < $cutoff)
            OR expires_at < $cutoff
            OR idle_expires_at < $cutoff`,
      )
      .run({ $cutoff: cutoff }).changes,
    loginTransactionsDeleted: db
      .query("DELETE FROM oidc_login_transactions WHERE expires_at <= ?")
      .run(now).changes,
  })).immediate();
}

// ── sign-ins in progress (login transactions) ─────────────────────────────

export type CreateLoginTransactionResult =
  | Readonly<{
      ok: true;
      /** The raw handle for the transaction cookie. Returned this once. */
      handle: string;
      expiresAt: number;
      /** How many sign-ins in progress were removed to make room (0 unless
       * the table was full of live rows). */
      evicted: number;
    }>
  | Readonly<{ ok: false; reason: "transaction_invalid" }>;

/**
 * Stores one sign-in in progress (design 5.2 step 1). In one immediate
 * transaction: expired rows are deleted first; if LOGIN_TRANSACTION_CAP live
 * rows remain, the oldest of them is deleted to make room; then the new row
 * is written. "Oldest" is by created_at, the time the route read when the
 * request arrived, and rows of one millisecond go in the order of their
 * handle hashes: close to the order of arrival, not exactly it. The table never holds more than the cap, and a full table
 * never refuses a new sign-in: a refusal would let anyone who keeps the
 * table full (20 requests a minute from a handful of addresses are enough)
 * lock every person out. What an attacker can still do is push out a
 * sign-in that is in progress, and for that a thousand newer rows have to
 * arrive while it runs; the person whose row went is told to sign in again.
 *
 * state, nonce and the PKCE verifier are stored as they are, because the
 * callback needs them back as they are: the verifier is sent to the token
 * endpoint, state and nonce are compared with what comes back. Only the
 * transaction handle is stored hashed. A reader of the database learns
 * nothing it can use without the authorization code, which never reaches
 * the database, and the row lives at most ten minutes and is deleted when
 * used.
 */
export function createLoginTransaction(
  db: Database,
  input: {
    transaction: LoginTransactionValues;
    /** Where to go after sign-in; slice O5 checks it is a same-site path
     * before storing it and again before using it. */
    returnTo?: string | null;
    fingerprint: string;
    now: Date;
  },
): CreateLoginTransactionResult {
  const now = millis(input.now);
  const fingerprint = requireFingerprint(input.fingerprint);
  const t = input.transaction;
  if (
    !t ||
    typeof t.state !== "string" ||
    !RANDOM_VALUE.test(t.state) ||
    typeof t.nonce !== "string" ||
    !RANDOM_VALUE.test(t.nonce) ||
    typeof t.codeVerifier !== "string" ||
    !CODE_VERIFIER.test(t.codeVerifier) ||
    (input.returnTo != null && typeof input.returnTo !== "string")
  ) {
    return { ok: false, reason: "transaction_invalid" };
  }
  const handle = newHandle();
  const expiresAt = now + LOGIN_TRANSACTION_LIFETIME_MS;
  const evicted = db
    .transaction(() => {
      db.query("DELETE FROM oidc_login_transactions WHERE expires_at <= ?").run(now);
      const live = (
        db.query("SELECT COUNT(*) AS n FROM oidc_login_transactions").get() as {
          n: number;
        }
      ).n;
      // Room for one: the oldest rows go (more than one only if the table
      // was ever over the cap). The handle hash settles a tie in time.
      const gone =
        live < LOGIN_TRANSACTION_CAP
          ? 0
          : db
              .query(
                `DELETE FROM oidc_login_transactions WHERE handle_hash IN (
                   SELECT handle_hash FROM oidc_login_transactions
                   ORDER BY created_at ASC, handle_hash ASC LIMIT ?)`,
              )
              .run(live - LOGIN_TRANSACTION_CAP + 1).changes;
      db.query(
        `INSERT INTO oidc_login_transactions
          (handle_hash, state, nonce, code_verifier, return_to,
           config_fingerprint, created_at, expires_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
      ).run(
        hashHandle(handle),
        t.state,
        t.nonce,
        t.codeVerifier,
        input.returnTo ?? null,
        fingerprint,
        now,
        expiresAt,
      );
      return gone;
    })
    .immediate();
  return { ok: true, handle, expiresAt, evicted };
}

export type ConsumeLoginTransactionResult =
  | Readonly<{
      ok: true;
      transaction: LoginTransactionValues;
      returnTo: string | null;
    }>
  | Readonly<{
      ok: false;
      reason: "not_found" | "state_invalid" | "expired" | "config_changed";
    }>;

/**
 * Takes a sign-in in progress for the callback (design 5.2 step 3). One
 * DELETE ... RETURNING removes the row and hands back its values only when
 * both the handle (from the browser's cookie) and the state (from the
 * issuer's answer) match, so only one caller ever gets them and a replay
 * finds nothing. A handle whose row holds another state is refused as
 * state_invalid and its row is left as it is: another tab's sign-in, or a
 * callback address made up by someone else, does not end the sign-in in
 * progress (review R3, F6). Once taken, the row is gone whatever happens
 * next; an expired row or one from another configuration is then refused.
 */
export function consumeLoginTransaction(
  db: Database,
  handle: string,
  opts: { now: Date; fingerprint: string; state: string | null | undefined },
): ConsumeLoginTransactionResult {
  const now = millis(opts.now);
  const fingerprint = requireFingerprint(opts.fingerprint);
  if (typeof handle !== "string" || !HANDLE.test(handle)) {
    return { ok: false, reason: "not_found" };
  }
  const hash = hashHandle(handle);
  const state = opts.state;
  if (typeof state !== "string" || !RANDOM_VALUE.test(state)) {
    return db
      .query("SELECT 1 FROM oidc_login_transactions WHERE handle_hash = ?")
      .get(hash)
      ? { ok: false, reason: "state_invalid" }
      : { ok: false, reason: "not_found" };
  }
  const row = db
    .query(
      `DELETE FROM oidc_login_transactions WHERE handle_hash = ? AND state = ?
       RETURNING state, nonce, code_verifier, return_to, config_fingerprint, expires_at`,
    )
    .get(hash, state) as {
    state: string;
    nonce: string;
    code_verifier: string;
    return_to: string | null;
    config_fingerprint: string;
    expires_at: number;
  } | null;
  if (!row) {
    return db
      .query("SELECT 1 FROM oidc_login_transactions WHERE handle_hash = ?")
      .get(hash)
      ? { ok: false, reason: "state_invalid" }
      : { ok: false, reason: "not_found" };
  }
  if (Number(row.expires_at) <= now) return { ok: false, reason: "expired" };
  if (row.config_fingerprint !== fingerprint) {
    return { ok: false, reason: "config_changed" };
  }
  return {
    ok: true,
    transaction: Object.freeze({
      state: row.state,
      nonce: row.nonce,
      codeVerifier: row.code_verifier,
    }),
    returnTo: row.return_to,
  };
}
