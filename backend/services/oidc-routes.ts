// Company sign-in (OpenID Connect with Microsoft Entra ID), slice O5a: the
// HTTP side of a sign-in session (docs/plans/2026-12-12-company-sign-in-oidc-design.md
// sections 5.1, 5.3, 5.5, 5.6 and 7; docs/plans/2026-12-12-company-sign-in-oidc.md,
// 12.5). server.ts only wires these in, and only when the server is in OIDC
// mode at the moment its app is built; with company sign-in off nothing here
// runs.
//
// - The session gate: every request is bound to a session that is good at
//   that moment (lookupSession), or it is refused: an API call answers 401
//   signin_required, anything else 302 to /auth/login. /api/health, /auth/*
//   and /assets/* need no session (design 7).
// - A session without a person (before the first owner) reaches only
//   /api/auth/logout, /api/bootstrap and /api/foundation/status (design 5.3).
// - Only a request that carries "X-DeckTerm-Active: 1" moves the idle expiry,
//   through the one-statement touch, at most once a minute (design 5.3).
// - GET /api/auth/me and POST /api/auth/logout.
// - One helper writes the session cookie and clears it (slice O5b reuses it
//   when the callback signs a person in).
// - Disabling a person and a configuration change end sessions.
//
// Slice O5b adds the way in (design 5.1, 5.2, 5.5, 6.3): GET /auth/login,
// GET /auth/callback, GET /auth/signed-out, the issuer's sign-out address on
// sign-out, the limits of signin-limits.ts, and the server-rendered "not
// invited", "too many attempts", "busy" and "signed out" pages.
//
// Nothing here logs, stores or answers a raw handle except the Set-Cookie
// header that hands a new one to its browser. A sign-in in progress travels
// only sealed, in its own browser's cookie (signin-cookie.ts); its values are
// never logged, stored or answered. The callback logs nothing at all, so its
// query string (code, state) never reaches a log.

import type { Database } from "bun:sqlite";
import { createHash } from "node:crypto";
import type { Context, Hono, MiddlewareHandler } from "hono";
import {
  AUTH_SESSION_TOUCH_INTERVAL_MS,
  LOGIN_TRANSACTION_LIFETIME_MS,
  revokeAllSessions,
  createSession,
  lookupSession,
  lookupSessionPerson,
  revokeAllSessionsForUser,
  revokeForeignFingerprints,
  revokeSession,
  touchSession,
  type AuthSession,
  type LoginTransactionValues,
} from "./auth-sessions";
import type { DeckTermActor } from "./foundation-actors";
import {
  foundationHasOwner,
  getFoundationUserById,
  resolveUserForActor,
  writeAuditEvent,
} from "./foundation-state";
import type { OidcConfig } from "./oidc-config";
import { sameSecret } from "./same-secret";
import {
  SIGNIN_COOKIE,
  createSigninCookieSealer,
  createSigninReplayList,
  sameSigninState,
  signinCookieHeader,
} from "./signin-cookie";
import {
  createSigninLimits,
  signinAddressKey,
  signinClientAddress,
} from "./signin-limits";
import { allowSlowAnswer } from "./slow-answers";

/** The session cookie (design 5.3). The __Host- prefix makes the browser
 * refuse it unless it is Secure, host-only and on Path=/. */
export const OIDC_SESSION_COOKIE = "__Host-deckterm_session";
/** The sign-in-in-progress cookie of earlier releases: a handle to a row in
 * a table on the server. Nothing sets it any more; a browser that still
 * brings one (a sign-in started before the upgrade) is told to sign in again
 * and the cookie is cleared, and sign-out clears it too (design 5.5). The
 * cookie that replaced it is SIGNIN_COOKIE (signin-cookie.ts). */
export const OIDC_LOGIN_COOKIE = "__Host-deckterm_login";
/** Sent by the page only within 60 s of a real input event (design 5.3). It
 * grants nothing; it only lets the request extend the idle time. */
export const OIDC_ACTIVITY_HEADER = "X-DeckTerm-Active";
/** The actor id of a session without a person (design 6.1): a shape no user
 * row can have, followed by 16 hex characters derived from the session row id
 * (stable for that session, without showing the row id). */
export const OIDC_PENDING_ACTOR_PREFIX = "oidc_pending_";

/** What the gate found for this request. session is null only on the paths
 * that need no session. */
export type OidcRequestState = Readonly<{ session: AuthSession | null }>;

declare module "hono" {
  interface ContextVariableMap {
    oidcRequest: OidcRequestState;
  }
}

/**
 * What the sign-in routes need from the OIDC client of slice O2
 * (backend/services/oidc-client.ts, createOidcClient, which has this shape).
 * Written here as a shape, as auth-sessions.ts does for the transaction
 * values, so that this module does not import the client: whoever builds the
 * app hands one in.
 */
export type OidcSignInClient = {
  startSignIn(): Promise<
    | Readonly<{
        ok: true;
        authorizationUrl: string;
        transaction: LoginTransactionValues;
      }>
    | Readonly<{ ok: false; reason: string }>
  >;
  completeCallback(
    callback: string,
    transaction: LoginTransactionValues,
  ): Promise<
    | Readonly<{
        ok: true;
        identity: Readonly<{
          issuer: string;
          subject: string;
          email: string | null;
          displayName: string | null;
        }>;
      }>
    | Readonly<{ ok: false; reason: string }>
  >;
  signOutUrl(postLogoutRedirectUri: string): Promise<string | null>;
};

export type OidcHttpDeps = Readonly<{
  config: OidcConfig;
  db: () => Promise<Database>;
  /** The gate's clock; tests pass one they move. */
  clock: () => Date;
  /** The OIDC client. Without one, /auth/login and /auth/callback are not
   * registered and sign-out answers no issuer address. */
  client?: OidcSignInClient | null;
  /** DECKTERM_PUBLISH_MODE, read per request (signin-limits.ts). */
  publishMode?: () => string | undefined;
  /** Tests only: runs in the callback after the person is resolved and
   * before the session is inserted, so a test can change the person in
   * between (design 5.2 step 7). */
  beforeSessionInsert?: () => void | Promise<void>;
  /** Slice O6: told the row id of a session sign-out just ended, so that its
   * terminal sockets close at once (design 5.4, 5.5). */
  sessionEnded?: (sessionId: string) => void;
  /** Tests only: how many taken sign-ins the replay list remembers (default
   * SIGNIN_REPLAY_LIST_MAX, 200,000), so a test can make it forget one. */
  signinReplayMax?: number;
}>;

const COOKIE_ATTRIBUTES = "Path=/; HttpOnly; Secure; SameSite=Lax";
const HANDLE = /^[A-Za-z0-9_-]{43}$/;
const NO_SESSION: OidcRequestState = Object.freeze({ session: null });

function idleTimeoutMs(config: OidcConfig): number {
  return config.sessionIdleMinutes * 60 * 1000;
}

function maxLifetimeMs(config: OidcConfig): number {
  return config.sessionMaxHours * 60 * 60 * 1000;
}

// ── the cookie ────────────────────────────────────────────────────────────

/**
 * The Set-Cookie value for the session cookie: with a handle it sets the
 * cookie for at most the session's remaining absolute lifetime (design 5.3:
 * "no Max-Age beyond the absolute lifetime"); with null it clears it, with
 * the same attributes. No Domain, ever.
 */
export function sessionCookieHeader(
  value: Readonly<{ handle: string; expiresAt: number; now: number }> | null,
): string {
  if (value === null) {
    return `${OIDC_SESSION_COOKIE}=; Max-Age=0; ${COOKIE_ATTRIBUTES}`;
  }
  if (!HANDLE.test(value.handle)) throw new TypeError("not a session handle");
  const maxAge = Math.max(0, Math.floor((value.expiresAt - value.now) / 1000));
  return `${OIDC_SESSION_COOKIE}=${value.handle}; Max-Age=${maxAge}; ${COOKIE_ATTRIBUTES}`;
}

/** Clears the old sign-in-in-progress cookie (OIDC_LOGIN_COOKIE) with the
 * attributes earlier releases set it with. */
export function clearedLoginCookieHeader(): string {
  return `${OIDC_LOGIN_COOKIE}=; Max-Age=0; ${COOKIE_ATTRIBUTES}`;
}

/** Whether a Cookie header carries any cookie of this name. */
function hasCookie(cookieHeader: string | null | undefined, name: string): boolean {
  if (!cookieHeader) return false;
  return cookieHeader.split(";").some((part) => {
    const separator = part.indexOf("=");
    return separator >= 0 && part.slice(0, separator).trim() === name;
  });
}

/** The one value of a cookie, or null when it is missing or there are two. */
function readSingleCookie(
  cookieHeader: string | null | undefined,
  name: string,
): string | null {
  if (!cookieHeader) return null;
  const values: string[] = [];
  for (const part of cookieHeader.split(";")) {
    const separator = part.indexOf("=");
    if (separator < 0) continue;
    if (part.slice(0, separator).trim() !== name) continue;
    values.push(part.slice(separator + 1).trim());
  }
  return values.length === 1 && values[0] ? values[0] : null;
}

/** The session handle from a Cookie header: exactly one cookie of that name,
 * or none (two values are refused rather than guessed between). */
export function readSessionHandle(
  cookieHeader: string | null | undefined,
): string | null {
  return readSingleCookie(cookieHeader, OIDC_SESSION_COOKIE);
}

// ── where a refused browser is sent ───────────────────────────────────────

/**
 * A return_to value is used only when it is a same-site path: it starts with
 * a single "/", has no backslash and no control character (design 5.2 step 7,
 * invariant I13). Anything else becomes "/".
 */
export function safeReturnTo(value: unknown): string {
  if (
    typeof value !== "string" ||
    value.length > 2048 ||
    !value.startsWith("/") ||
    value.startsWith("//") ||
    value.includes("\\") ||
    /[\u0000-\u001f\u007f]/.test(value)
  ) {
    return "/";
  }
  return value;
}

/** /auth/login, with the page the browser asked for as return_to (design 7). */
export function loginRedirectLocation(requestUrl: string): string {
  const url = new URL(requestUrl);
  const back = safeReturnTo(url.pathname + url.search);
  return back === "/"
    ? "/auth/login"
    : `/auth/login?return_to=${encodeURIComponent(back)}`;
}

// ── the actor ─────────────────────────────────────────────────────────────

/**
 * The request's actor in OIDC mode, built only from the server-side session
 * row the gate looked up (design 6.1, delivery record of O4): never from a
 * header, cookie value, query or body.
 */
export function oidcActorFromSession(session: AuthSession): DeckTermActor {
  return {
    id:
      session.userId ??
      OIDC_PENDING_ACTOR_PREFIX +
        createHash("sha256").update(session.id).digest("hex").slice(0, 16),
    email: session.email ?? "",
    source: "oidc",
    issuer: session.issuer,
    subject: session.subject,
    sessionId: session.id,
  };
}

// ── the gate ──────────────────────────────────────────────────────────────

/** Paths that need no session (design 7): the health check, the sign-in
 * routes, versioned static assets, and the sign-in page with its script and
 * the app's stylesheet (slice O5b; none of them holds anything private). */
export function isOidcOpenPath(path: string): boolean {
  return (
    path === "/api/health" ||
    path.startsWith("/auth/") ||
    path.startsWith("/assets/") ||
    path === "/signin.html" ||
    path === "/signin.js" ||
    path === "/styles.css"
  );
}

/** The only paths a session without a person may reach (design 5.3 and
 * invariant I8): sign-out, the status and bootstrap (review R3, F3). */
export function isPreBootstrapPath(path: string): boolean {
  return (
    path === "/api/auth/logout" ||
    path === "/api/bootstrap" ||
    path === "/api/foundation/status"
  );
}

function noStore(c: Context): void {
  c.header("Cache-Control", "no-store");
}

/** The request modes a browser names in Sec-Fetch-Mode for a request that
 * is not a navigation (W3C Fetch Metadata Request Headers, section 2.2). */
const NOT_A_NAVIGATION = new Set(["cors", "no-cors", "same-origin", "websocket"]);

/**
 * No good session: an API call gets 401 signin_required. A request that says
 * it is not a navigation (a script, a picture, a stylesheet, the service
 * worker's file, a fetch) gets a plain 401 too: a redirect to /auth/login
 * would start a sign-in nobody sees, count against the sign-in allowance and
 * set a new sign-in cookie, which a browser stores even on the answer to a
 * script (RFC 6265 section 3) and which would then replace the cookie of a
 * sign-in under way in another tab. Everything else is sent to sign in: a
 * navigation, a request without Sec-Fetch-Mode (an older browser, a
 * command-line client, a plain-HTTP address, where browsers do not send it)
 * and a value that is not one of the known modes, which the specification
 * says to ignore.
 */
export function signInRequired(c: Context): Response {
  noStore(c);
  if (c.req.path.startsWith("/api/")) {
    return c.json({ error: "Sign-in required", reason: "signin_required" }, 401);
  }
  const mode = c.req.header("sec-fetch-mode");
  if (mode !== undefined && NOT_A_NAVIGATION.has(mode)) {
    return c.text("Sign-in required.", 401);
  }
  return c.redirect(loginRedirectLocation(c.req.url), 302);
}

/**
 * The session gate (design 5.3 and 7), installed before every route and the
 * static handler. It records what it found in the context ("oidcRequest");
 * getCurrentActor builds the actor from that and from nothing else.
 */
export function createOidcSessionGate(deps: OidcHttpDeps): MiddlewareHandler {
  return async (c, next) => {
    const path = c.req.path;
    if (isOidcOpenPath(path)) {
      c.set("oidcRequest", NO_SESSION);
      return next();
    }
    const handle = readSessionHandle(c.req.header("cookie"));
    if (!handle) return signInRequired(c);
    const db = await deps.db();
    const now = deps.clock();
    const fingerprint = deps.config.fingerprint;
    const check = lookupSession(db, handle, { now, fingerprint });
    if (!check.ok) return signInRequired(c);
    const session = check.session;
    if (session.userId === null && !isPreBootstrapPath(path)) {
      noStore(c);
      return c.json(
        { error: "Bootstrap required", reason: "bootstrap_required" },
        403,
      );
    }
    // Real activity only (design 5.3): the header, at most once a minute,
    // and never for /api/auth/me, which "does not count as activity".
    if (
      c.req.header(OIDC_ACTIVITY_HEADER) === "1" &&
      path !== "/api/auth/me" &&
      now.getTime() - session.lastActivityAt >= AUTH_SESSION_TOUCH_INTERVAL_MS
    ) {
      const touched = touchSession(db, session.id, {
        now,
        fingerprint,
        idleTimeoutMs: idleTimeoutMs(deps.config),
      });
      if (!touched.ok) return signInRequired(c);
    }
    c.set("oidcRequest", Object.freeze({ session }));
    return next();
  };
}

/**
 * Whether the request carries the cookie of a session that is good now AND
 * has a person: the gate's own lookup, without a touch. A waiting session
 * (before the first owner) has no person and reaches only sign-out, status
 * and bootstrap (invariant I8), so it does not count. For an open path, which
 * the gate lets through without looking (review of the integrated pass, F7
 * and round 2: /api/health).
 */
export async function requestHasPersonSession(
  c: Context,
  deps: OidcHttpDeps,
): Promise<boolean> {
  const handle = readSessionHandle(c.req.header("cookie"));
  if (!handle) return false;
  const check = lookupSession(await deps.db(), handle, {
    now: deps.clock(),
    fingerprint: deps.config.fingerprint,
  });
  return check.ok && check.session.userId !== null;
}

/** Every /auth/* and /api/auth/* response (design 5.1, "Hygiene"). Installed
 * before every other middleware, so the refusals of the browser boundary and
 * of the gate get the headers too. */
export const oidcAuthResponseHygiene: MiddlewareHandler = async (c, next) => {
  await next();
  c.header("Cache-Control", "no-store");
  c.header("Referrer-Policy", "no-referrer");
};

// ── routes ────────────────────────────────────────────────────────────────

function requestSession(c: Context): AuthSession | null {
  return c.get("oidcRequest")?.session ?? null;
}

/** GET /api/auth/me and POST /api/auth/logout (design 5.1, 5.5). */
export function registerOidcAuthRoutes(app: Hono, deps: OidcHttpDeps): void {
  // Who the browser is. Never the handle, a token, the fingerprint or the
  // session row id.
  app.get("/api/auth/me", async (c) => {
    const session = requestSession(c);
    if (!session) return signInRequired(c);
    const user = session.userId
      ? getFoundationUserById(await deps.db(), session.userId)
      : null;
    return c.json({
      displayName: user?.displayName ?? null,
      email: session.email ?? user?.email ?? null,
      // null: signed in, but the server has no owner yet (bootstrap).
      role: user?.role ?? null,
      expiresAt: new Date(session.expiresAt).toISOString(),
      idleExpiresAt: new Date(session.idleExpiresAt).toISOString(),
    });
  });

  // Sign-out: the browser boundary already refused a call without the
  // request marker (403), and the gate one without a good session (401).
  // With a client, the answer also names the issuer's sign-out address
  // (design 5.5), which brings the browser back to /auth/signed-out.
  app.post("/api/auth/logout", async (c) => {
    const session = requestSession(c);
    if (!session) return signInRequired(c);
    const db = await deps.db();
    const now = deps.clock();
    // The revoke and its audit row are one transaction (invariant I18,
    // review round 2); the session's sockets close whatever it did.
    try {
      db.transaction(() => {
        revokeSession(db, session.id, { now, reason: "signed_out" });
        writeAuditEvent(db, {
          actorUserId: oidcActorFromSession(session).id,
          action: "auth.signout",
          resourceType: "auth_session",
          resourceId: session.id,
          decision: "allow",
          reason: "signed_out",
          now,
        });
      }).immediate();
    } catch {
      noStore(c);
      return c.json({ error: "Sign-out failed", reason: "internal_error" }, 500);
    } finally {
      deps.sessionEnded?.(session.id);
    }
    // Both sign-in-in-progress cookies, the current one and the one of
    // earlier releases.
    c.header("Set-Cookie", sessionCookieHeader(null), { append: true });
    c.header("Set-Cookie", signinCookieHeader(null), { append: true });
    c.header("Set-Cookie", clearedLoginCookieHeader(), { append: true });
    const redirect = deps.client
      ? await deps.client.signOutUrl(signedOutAddress(deps.config))
      : null;
    return c.json(redirect ? { ok: true, redirect } : { ok: true });
  });
}

/** Where the issuer sends the browser after sign-out: the configured origin
 * (never the request's Host) plus /auth/signed-out (design 5.5, 9). */
export function signedOutAddress(config: Pick<OidcConfig, "redirectUri">): string {
  return `${new URL(config.redirectUri).origin}/auth/signed-out`;
}

/**
 * After a successful bootstrap through a session without a person: the
 * waiting session was revoked as "rotated" (slice O4), so the new owner gets
 * a fresh session and handle, with the absolute expiry of the sign-in it
 * replaces (design 5.3, "Rotation"). When none can be made the cookie is
 * cleared and the owner signs in again.
 */
export async function issueOwnerSessionAfterBootstrap(
  c: Context,
  deps: OidcHttpDeps,
  ownerId: string,
): Promise<void> {
  const previous = requestSession(c);
  if (!previous || previous.userId !== null) return;
  const db = await deps.db();
  const now = deps.clock();
  const remaining = previous.expiresAt - now.getTime();
  const created =
    remaining > 0
      ? createSession(db, {
          userId: ownerId,
          identity: {
            provider: previous.provider,
            issuer: previous.issuer,
            subject: previous.subject,
          },
          email: previous.email,
          userAgent: c.req.header("user-agent") ?? null,
          fingerprint: deps.config.fingerprint,
          now,
          maxLifetimeMs: Math.min(remaining, maxLifetimeMs(deps.config)),
          idleTimeoutMs: idleTimeoutMs(deps.config),
        })
      : null;
  c.header(
    "Set-Cookie",
    created?.ok
      ? sessionCookieHeader({
          handle: created.handle,
          expiresAt: created.session.expiresAt,
          now: now.getTime(),
        })
      : sessionCookieHeader(null),
    { append: true },
  );
}

// ── ending sessions ───────────────────────────────────────────────────────

/** Disabling a person ends all their sign-in sessions (design 5.3, 6.3);
 * called from server.ts's killUserSessions, and again inside the transaction
 * that enables the person, so a session whose revoke failed at the disable
 * never comes back (review round 2, re-check). Writes one audit row when any
 * session ended, with the canonical id of the person who disabled them
 * (invariant I18, review of the integrated pass F4); null when the system
 * itself disables (start-up's reconcile). */
export function revokeSessionsOfDisabledUser(
  db: Database,
  userId: string,
  now: Date = new Date(),
  actorUserId: string | null = null,
): number {
  // One transaction with its audit row (invariant I18, review round 2).
  return db.transaction(() => {
    const revoked = revokeAllSessionsForUser(db, userId, {
      now,
      reason: "user_disabled",
    });
    if (revoked > 0) {
      writeAuditEvent(db, {
        actorUserId,
        action: "auth.sessions.revoke",
        resourceType: "user",
        resourceId: userId,
        decision: "allow",
        reason: "user_disabled",
        data: { sessionsRevoked: revoked },
        now,
      });
    }
    return revoked;
  }).immediate();
}

/** A start-up revoke and its one audit row (when anything ended) in one
 * transaction (invariant I18, review round 2). */
function revokeWithAuditRow(
  db: Database,
  revoke: () => { sessionsRevoked: number; loginTransactionsDeleted: number },
  reason: string,
  now: Date,
): { sessionsRevoked: number; loginTransactionsDeleted: number } {
  return db.transaction(() => {
    const result = revoke();
    if (result.sessionsRevoked > 0 || result.loginTransactionsDeleted > 0) {
      writeAuditEvent(db, {
        actorUserId: null,
        action: "auth.sessions.revoke",
        resourceType: "auth_session",
        decision: "allow",
        reason,
        data: { ...result },
        now,
      });
    }
    return result;
  }).immediate();
}

/**
 * Start-up step in OIDC mode (design 5.6): ends every session of another
 * configuration and deletes the rows of another configuration that earlier
 * releases left in the table of sign-ins in progress, with one audit row
 * when anything ended. A sign-in in progress in a cookie cannot outlive the
 * start: the process makes a new key (signin-cookie.ts).
 */
export function revokeSessionsOfOtherConfigurations(
  db: Database,
  opts: { fingerprint: string; now: Date },
): { sessionsRevoked: number; loginTransactionsDeleted: number } {
  return revokeWithAuditRow(
    db,
    () => revokeForeignFingerprints(db, opts),
    "config_changed",
    opts.now,
  );
}

/**
 * Start-up step of a server whose company sign-in is OFF (design 7.1, review
 * R3 F2): ends every sign-in session that is not yet revoked (reason
 * config_changed: the sign-in configuration changed, to none) and deletes
 * every row earlier releases left in the table of sign-ins in progress, with
 * one audit row when anything ended. So a session cannot come back when
 * sign-in is later switched on again with the same configuration (same
 * fingerprint). On a server that never used company
 * sign-in both tables are empty: one read each, no write, no audit row.
 */
export function revokeSessionsWithoutSignIn(
  db: Database,
  opts: { now: Date },
): { sessionsRevoked: number; loginTransactionsDeleted: number } {
  const anything =
    db.query("SELECT 1 FROM auth_sessions WHERE revoked_at IS NULL LIMIT 1").get() ||
    db.query("SELECT 1 FROM oidc_login_transactions LIMIT 1").get();
  if (!anything) return { sessionsRevoked: 0, loginTransactionsDeleted: 0 };
  return revokeWithAuditRow(
    db,
    () => revokeAllSessions(db, { now: opts.now, reason: "config_changed" }),
    "signin_off",
    opts.now,
  );
}

// ── the way in: /auth/login, /auth/callback, /auth/signed-out (O5b) ────────

/** The static sign-in page every refusal of the callback ends on
 * (web/signin.html; its script turns the reason into a sentence). */
export const SIGNIN_PAGE_PATH = "/signin.html";

/** Printable ASCII only: a return_to that becomes a Location header. */
const PRINTABLE_ASCII = /^[\x20-\x7e]*$/;

/** Escapes text for HTML element content and attribute values. */
export function escapeHtml(value: string): string {
  return value.replace(
    /[&<>"']/g,
    (ch) =>
      ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[
        ch
      ] as string,
  );
}

/**
 * One server-rendered sign-in page: plain, calm, the app's own stylesheet and
 * the external web/signin.js (no inline script or style, design 7). Every
 * value is escaped by the caller's use of escapeHtml; paragraphs are trusted
 * HTML built in this file only.
 */
function signinPageHtml(page: {
  title: string;
  paragraphs: string[];
  action: { href: string; label: string };
}): string {
  return [
    "<!doctype html>",
    '<html lang="en">',
    "<head>",
    '<meta charset="utf-8">',
    '<meta name="viewport" content="width=device-width, initial-scale=1">',
    '<meta name="referrer" content="no-referrer">',
    `<title>${escapeHtml(page.title)} - DeckTerm</title>`,
    '<link rel="stylesheet" href="/styles.css">',
    '<script src="/signin.js" defer></script>',
    "</head>",
    '<body class="signin-body">',
    '<main class="signin-page">',
    '<section class="signin-card" aria-labelledby="signin-title">',
    `<h1 id="signin-title">${escapeHtml(page.title)}</h1>`,
    ...page.paragraphs.map((html) => `<p>${html}</p>`),
    `<p class="signin-actions"><a class="btn btn-primary" href="${escapeHtml(page.action.href)}">${escapeHtml(page.action.label)}</a></p>`,
    "</section>",
    "</main>",
    "</body>",
    "</html>",
    "",
  ].join("\n");
}

const SIGN_IN_AGAIN = { href: "/auth/login", label: "Sign in again" };

/** GET /auth/signed-out: the address the issuer returns to after sign-out. */
export function signedOutPageHtml(): string {
  return signinPageHtml({
    title: "You are signed out",
    paragraphs: [
      "You have signed out of DeckTerm. Programs you started in your terminals keep running on the server.",
      "To use DeckTerm again, sign in.",
    ],
    action: { href: "/auth/login", label: "Sign in" },
  });
}

/** 429 on /auth/login and /auth/callback (design 5.1). */
export function tooManyAttemptsPageHtml(): string {
  return signinPageHtml({
    title: "Too many sign-in attempts",
    paragraphs: [
      "DeckTerm received too many sign-in attempts from your network in the last minute.",
      "Wait one minute, then sign in again.",
    ],
    action: SIGN_IN_AGAIN,
  });
}

/**
 * 403 after bootstrap for a person DeckTerm does not know (design 5.2 step 6,
 * 6.3): their name and object ID, escaped, in this answer only, with a Copy
 * button that web/signin.js shows and runs.
 */
export function notInvitedPageHtml(person: {
  displayName: string | null;
  objectId: string;
}): string {
  const who = person.displayName
    ? `You signed in as <strong>${escapeHtml(person.displayName)}</strong>, but nobody has added you to this DeckTerm yet.`
    : "You signed in with your company account, but nobody has added you to this DeckTerm yet.";
  return signinPageHtml({
    title: "You do not have a DeckTerm account yet",
    paragraphs: [
      who,
      `Your object ID: <code id="signin-object-id">${escapeHtml(person.objectId)}</code> <button type="button" class="btn" data-copy-target="signin-object-id" data-copy-note="signin-copy-note" hidden>Copy</button> <span id="signin-copy-note" class="signin-note" role="status"></span>`,
      "Send this object ID to the DeckTerm owner, who can add you. When they have, sign in again.",
    ],
    action: SIGN_IN_AGAIN,
  });
}

/** Every refusal of the callback (and of a sign-in that could not start)
 * ends here, with exactly one reason code in the address. */
function signinFailureLocation(reason: string): string {
  return `${SIGNIN_PAGE_PATH}?reason=${encodeURIComponent(reason)}`;
}

/** The connection's peer address, when the app runs inside Bun.serve (the
 * server is the app's env, server.ts passes it to app.fetch). */
function peerAddress(c: Context): string | null {
  const server = c.env as
    | { requestIP?: (request: Request) => { address?: string } | null }
    | undefined;
  try {
    return typeof server?.requestIP === "function"
      ? (server.requestIP(c.req.raw)?.address ?? null)
      : null;
  } catch {
    return null;
  }
}

type CallbackOutcome =
  | { kind: "refused"; reason: string }
  | { kind: "not_invited"; displayName: string | null; objectId: string }
  | {
      kind: "signed_in";
      session: AuthSession;
      handle: string;
      location: string;
    };

/**
 * GET /auth/login, GET /auth/callback and GET /auth/signed-out (design 5.1,
 * 5.2). /auth/signed-out is always there in OIDC mode; the two sign-in
 * routes only when the app has an OIDC client. None of them reads an actor:
 * the gate lets /auth/* through without a session.
 */
export function registerOidcSignInRoutes(app: Hono, deps: OidcHttpDeps): void {
  app.get("/auth/signed-out", (c) => c.html(signedOutPageHtml()));

  const client = deps.client;
  if (!client) return;
  const limits = createSigninLimits({ now: () => deps.clock().getTime() });
  // One key ring and one replay list per set of routes: one per process in
  // production, so a restart ends every sign-in in progress (its cookie can
  // no longer be opened: server_restarted).
  const sealer = createSigninCookieSealer({ now: () => deps.clock().getTime() });
  const replay = createSigninReplayList({ max: deps.signinReplayMax });

  /** The key a sign-in request counts against (signin-limits.ts): its
   * client address, an IPv6 address by its /64. The deny-row caps count
   * against the same key. */
  const keyOf = (c: Context) =>
    signinAddressKey(
      signinClientAddress({
        peer: peerAddress(c),
        forwardedFor: c.req.header("x-forwarded-for"),
        publishMode: deps.publishMode?.(),
        gateAddresses: deps.config.signinGateAddresses,
      }),
    );

  /** The person whose extra sign-in allowance a request may use once its key's
   * own allowance is spent (signin-limits.ts, allowAttempt): from the session
   * cookie the browser brings, the person of that handle's row in any state
   * (live, expired, revoked), as "person " and the SHA-256 (hex) of the JSON
   * array of issuer and subject, so no subject is ever a table key or part of
   * a log line. null for no cookie, two of them, a value that is not a
   * handle, a row without a person or no row, and for any database error:
   * then the request is refused as one without a cookie. Called only when the
   * key's allowance is spent, so an ordinary request makes no lookup. */
  const personOf = (c: Context, db: Database) => (): string | null => {
    try {
      const handle = readSessionHandle(c.req.header("cookie"));
      if (handle === null) return null;
      const person = lookupSessionPerson(db, handle);
      if (person === null) return null;
      const digest = createHash("sha256")
        .update(JSON.stringify([person.issuer, person.subject]), "utf8")
        .digest("hex");
      return `person ${digest}`;
    } catch {
      return null;
    }
  };

  /** One auth.signin.suppressed row for a minute that ended with deny rows
   * held back (design 5.1). */
  function reportSuppressed(db: Database, now: Date): void {
    const suppressed = limits.takeSuppressedCount();
    if (suppressed === null) return;
    writeAuditEvent(db, {
      actorUserId: null,
      action: "auth.signin.suppressed",
      resourceType: "auth_session",
      decision: "deny",
      reason: "audit_capped",
      data: { suppressed },
      now,
    });
  }

  /** A deny row with the reason only (never a code, state, name or object
   * ID), within the caps of signin-limits.ts. */
  function auditRefusal(db: Database, key: string, reason: string, now: Date): void {
    if (!limits.allowDenyRow(key)) return;
    writeAuditEvent(db, {
      actorUserId: null,
      action: "auth.signin",
      resourceType: "auth_session",
      decision: "deny",
      reason,
      now,
    });
  }

  app.get("/auth/login", async (c) => {
    const db = await deps.db();
    const now = deps.clock();
    const key = keyOf(c);
    reportSuppressed(db, now);
    if (!limits.allowAttempt("login", key, personOf(c, db))) {
      auditRefusal(db, key, "rate_limited", now);
      return c.html(tooManyAttemptsPageHtml(), 429);
    }
    const start = await client.startSignIn();
    if (!start.ok) {
      auditRefusal(db, key, start.reason, now);
      return c.redirect(signinFailureLocation(start.reason), 302);
    }
    // Kept only when it is a same-site path (I13) in plain ASCII.
    const requested = c.req.query("return_to");
    const returnTo =
      typeof requested === "string" &&
      requested !== "/" &&
      safeReturnTo(requested) === requested &&
      PRINTABLE_ASCII.test(requested)
        ? requested
        : null;
    // The sign-in in progress goes to this browser only, sealed: nothing is
    // stored on the server, so no other request can push it out or end it.
    // A return_to of the allowed length whose characters JSON must escape
    // (double quotes, say) can make the sealed value too long for the cookie;
    // then the sign-in goes on without it and the person lands on "/". Only
    // when sealing without it fails too is the sign-in refused.
    let sealed: string | null = null;
    const createdAt = now.getTime();
    for (const keptReturnTo of returnTo === null ? [null] : [returnTo, null]) {
      try {
        sealed = await sealer.seal(
          {
            state: start.transaction.state,
            nonce: start.transaction.nonce,
            codeVerifier: start.transaction.codeVerifier,
            returnTo: keptReturnTo,
            createdAt,
            expiresAt: createdAt + LOGIN_TRANSACTION_LIFETIME_MS,
          },
          deps.config.fingerprint,
        );
        break;
      } catch {
        // Tried once more without the return_to, if there was one.
      }
    }
    if (sealed === null) {
      auditRefusal(db, key, "internal_error", now);
      return c.redirect(signinFailureLocation("internal_error"), 302);
    }
    c.header("Set-Cookie", signinCookieHeader(sealed), { append: true });
    // The cookie of a sign-in started before an upgrade can never be used.
    if (hasCookie(c.req.header("cookie"), OIDC_LOGIN_COOKIE)) {
      c.header("Set-Cookie", clearedLoginCookieHeader(), { append: true });
    }
    return c.redirect(start.authorizationUrl, 302);
  });

  /** Design 5.2 steps 3 to 7; one outcome, never a throw. progress.ended is
   * set when the sign-in in progress is over and its cookie must go. key is
   * what the callback's allowance counts against; only a callback about to
   * ask the identity provider uses it. */
  async function completeSignIn(
    c: Context,
    db: Database,
    key: string,
    progress: { ended: boolean },
  ): Promise<CallbackOutcome> {
    const refused = (reason: string): CallbackOutcome => ({ kind: "refused", reason });
    try {
      const fingerprint = deps.config.fingerprint;
      const cookieHeader = c.req.header("cookie");
      const sealed = readSingleCookie(cookieHeader, SIGNIN_COOKIE);
      if (!sealed) {
        // No usable sign-in cookie. A browser that brings the cookie of a
        // sign-in started before an upgrade is told that DeckTerm restarted
        // (the route clears that cookie); anything else is state_invalid. A
        // sign-in cookie that is there but cannot be used (an empty value, or
        // two of them) can never complete a sign-in, so it is cleared too.
        if (hasCookie(cookieHeader, SIGNIN_COOKIE)) progress.ended = true;
        return refused(
          hasCookie(cookieHeader, OIDC_LOGIN_COOKIE) ? "server_restarted" : "state_invalid",
        );
      }
      const opened = await sealer.open(sealed);
      if (!opened.ok) {
        // Sealed by a key this process does not hold: DeckTerm restarted
        // since the sign-in started. Anything else can never work. Either
        // way the cookie goes.
        progress.ended = true;
        return refused(opened.reason === "unknown_key" ? "server_restarted" : "state_invalid");
      }
      const signin = opened.values;
      // The answer must carry this sign-in's own state. Another tab's answer
      // or an address someone made up leaves the sign-in and its cookie in
      // place (review R3, F6).
      if (!sameSigninState(new URL(c.req.url).searchParams.get("state"), signin.state)) {
        return refused("state_invalid");
      }
      const openedAt = deps.clock().getTime();
      if (openedAt >= signin.expiresAt) {
        progress.ended = true;
        return refused("transaction_expired");
      }
      if (!sameSecret(signin.fingerprint, fingerprint)) {
        progress.ended = true;
        return refused("config_changed");
      }
      // The allowance (signin-limits.ts) is used only here, by a callback
      // whose own sealed sign-in got this far: every refusal above costs as
      // little as any request and uses none of it. A refusal here leaves the
      // sign-in in progress as it is: its cookie stays and its state is not
      // taken. After the minute the same callback is let through to the
      // identity provider; whether its code is still good then is the
      // provider's rule.
      // A returning person's extra allowance applies here too: their session
      // cookie rides along on this top-level navigation (SameSite=Lax).
      if (!limits.allowAttempt("callback", key, personOf(c, db))) return refused("rate_limited");
      // A state the replay list holds is refused before any call to the
      // identity provider, and two callbacks with one cookie at the same
      // moment end in at most one code exchange (take() checks and adds in one
      // synchronous step; what the list keeps and what it does not is said in
      // services/signin-cookie.ts). From here the cookie goes, whatever
      // happens next.
      progress.ended = true;
      if (!replay.take(signin.state, signin.expiresAt, openedAt)) return refused("state_invalid");
      // Only now, with the sign-in flow's own state proven (this browser's
      // sealed sign-in, not on the replay list); no person is signed in yet, that is
      // known only after the three calls to the identity provider below,
      // which may outlast Bun's 10 s idle rule (services/slow-answers.ts).
      allowSlowAnswer(c, "GET /auth/callback");
      // The configured redirect address plus this request's query string,
      // never the request's Host (delivery record of O1 and O2).
      const callbackUrl = deps.config.redirectUri + new URL(c.req.url).search;
      const result = await client!.completeCallback(
        callbackUrl,
        Object.freeze({
          state: signin.state,
          nonce: signin.nonce,
          codeVerifier: signin.codeVerifier,
        }),
      );
      if (!result.ok) return refused(result.reason);
      const identity = result.identity;

      // Section 6: only the exact identity triple finds a person.
      const resolved = resolveUserForActor(
        db,
        {
          id: "",
          email: identity.email ?? "",
          source: "oidc",
          issuer: identity.issuer,
          subject: identity.subject,
        },
        process.env,
      );
      if (resolved?.user.disabled) return refused("user_disabled");
      if (!resolved && foundationHasOwner(db)) {
        return {
          kind: "not_invited",
          displayName: identity.displayName,
          objectId: identity.subject.replace(/^oid:/, ""),
        };
      }
      await deps.beforeSessionInsert?.();
      // Re-checks the person and the identity inside the insert's own
      // transaction; before bootstrap it makes the waiting session.
      const now = deps.clock();
      // The session and its "auth.signin" row are one transaction (invariant
      // I18, review round 2): when the row cannot be written no session
      // stays, and the catch below answers internal_error.
      const created = db.transaction(() => {
        const made = createSession(db, {
          userId: resolved?.user.id ?? null,
          identity: {
            provider: "oidc",
            issuer: identity.issuer,
            subject: identity.subject,
          },
          email: identity.email,
          userAgent: c.req.header("user-agent") ?? null,
          fingerprint,
          now,
          maxLifetimeMs: maxLifetimeMs(deps.config),
          idleTimeoutMs: idleTimeoutMs(deps.config),
        });
        if (made.ok) {
          writeAuditEvent(db, {
            actorUserId: oidcActorFromSession(made.session).id,
            action: "auth.signin",
            resourceType: "auth_session",
            resourceId: made.session.id,
            decision: "allow",
            reason: made.session.userId === null ? "bootstrap_pending" : "signed_in",
            now,
          });
        }
        return made;
      }).immediate();
      if (!created.ok) return refused(created.reason);
      return {
        kind: "signed_in",
        session: created.session,
        handle: created.handle,
        // Before bootstrap the only place a waiting session can go is the
        // bootstrap form on the sign-in page (every other page is 403).
        location:
          created.session.userId === null
            ? SIGNIN_PAGE_PATH
            : safeReturnTo(signin.returnTo),
      };
    } catch {
      return refused("internal_error");
    }
  }

  app.get("/auth/callback", async (c) => {
    const db = await deps.db();
    const now = deps.clock();
    const key = keyOf(c);
    reportSuppressed(db, now);
    const progress = { ended: false };
    const outcome = await completeSignIn(c, db, key, progress);
    // The sign-in cookie is cleared only when its sign-in ended here: taken,
    // used before, expired, of another configuration, or a value that can
    // never be opened or used (empty, or two of them). A wrong or missing
    // state leaves the sign-in in progress (and its cookie) alone.
    if (progress.ended) {
      c.header("Set-Cookie", signinCookieHeader(null), { append: true });
    }
    // The cookie of a sign-in started before an upgrade can never be used.
    if (hasCookie(c.req.header("cookie"), OIDC_LOGIN_COOKIE)) {
      c.header("Set-Cookie", clearedLoginCookieHeader(), { append: true });
    }
    if (outcome.kind === "refused") {
      auditRefusal(db, key, outcome.reason, now);
      // A redirect, not a page at this address, also for rate_limited: the
      // code and state the issuer put in it must not stay in the address bar
      // (review R3, F4).
      return c.redirect(signinFailureLocation(outcome.reason), 302);
    }
    if (outcome.kind === "not_invited") {
      // Nothing about the person is stored: the row has the reason only.
      auditRefusal(db, key, "user_unknown", now);
      return c.html(notInvitedPageHtml(outcome), 403);
    }
    const signedInAt = deps.clock();
    c.header(
      "Set-Cookie",
      sessionCookieHeader({
        handle: outcome.handle,
        expiresAt: outcome.session.expiresAt,
        now: signedInAt.getTime(),
      }),
      { append: true },
    );
    return c.redirect(outcome.location, 302);
  });
}
