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
//   /api/auth/*, /api/bootstrap and /api/foundation/status (design 5.3).
// - Only a request that carries "X-DeckTerm-Active: 1" moves the idle expiry,
//   through the one-statement touch, at most once a minute (design 5.3).
// - GET /api/auth/me and POST /api/auth/logout.
// - One helper writes the session cookie and clears it (slice O5b reuses it
//   when the callback signs a person in).
// - Disabling a person and a configuration change end sessions.
//
// Nothing here logs, stores or answers a raw handle except the Set-Cookie
// header that hands a new one to its browser.

import type { Database } from "bun:sqlite";
import { createHash } from "node:crypto";
import type { Context, Hono, MiddlewareHandler } from "hono";
import {
  AUTH_SESSION_TOUCH_INTERVAL_MS,
  createSession,
  lookupSession,
  revokeAllSessionsForUser,
  revokeForeignFingerprints,
  revokeSession,
  touchSession,
  type AuthSession,
} from "./auth-sessions";
import type { DeckTermActor } from "./foundation-actors";
import { getFoundationUserById, writeAuditEvent } from "./foundation-state";
import type { OidcConfig } from "./oidc-config";

/** The session cookie (design 5.3). The __Host- prefix makes the browser
 * refuse it unless it is Secure, host-only and on Path=/. */
export const OIDC_SESSION_COOKIE = "__Host-deckterm_session";
/** The sign-in-in-progress cookie of slice O5b (design 5.2 step 1); sign-out
 * clears it too (design 5.5). */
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

export type OidcHttpDeps = Readonly<{
  config: OidcConfig;
  db: () => Promise<Database>;
  /** The gate's clock; tests pass one they move. */
  clock: () => Date;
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

/** Clears the sign-in-in-progress cookie with the attributes O5b sets it with. */
export function clearedLoginCookieHeader(): string {
  return `${OIDC_LOGIN_COOKIE}=; Max-Age=0; ${COOKIE_ATTRIBUTES}`;
}

/** The session handle from a Cookie header: exactly one cookie of that name,
 * or none (two values are refused rather than guessed between). */
export function readSessionHandle(
  cookieHeader: string | null | undefined,
): string | null {
  if (!cookieHeader) return null;
  const values: string[] = [];
  for (const part of cookieHeader.split(";")) {
    const separator = part.indexOf("=");
    if (separator < 0) continue;
    if (part.slice(0, separator).trim() !== OIDC_SESSION_COOKIE) continue;
    values.push(part.slice(separator + 1).trim());
  }
  return values.length === 1 && values[0] ? values[0] : null;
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
 * routes and versioned static assets. */
export function isOidcOpenPath(path: string): boolean {
  return (
    path === "/api/health" ||
    path.startsWith("/auth/") ||
    path.startsWith("/assets/")
  );
}

/** The only paths a session without a person may reach (design 5.3). */
export function isPreBootstrapPath(path: string): boolean {
  return (
    path === "/api/bootstrap" ||
    path === "/api/foundation/status" ||
    path.startsWith("/api/auth/")
  );
}

function noStore(c: Context): void {
  c.header("Cache-Control", "no-store");
}

/** No good session: an API call gets 401 signin_required, anything else is
 * sent to sign in. */
export function signInRequired(c: Context): Response {
  noStore(c);
  if (c.req.path.startsWith("/api/")) {
    return c.json({ error: "Sign-in required", reason: "signin_required" }, 401);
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
  app.post("/api/auth/logout", async (c) => {
    const session = requestSession(c);
    if (!session) return signInRequired(c);
    const db = await deps.db();
    const now = deps.clock();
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
    c.header("Set-Cookie", sessionCookieHeader(null), { append: true });
    c.header("Set-Cookie", clearedLoginCookieHeader(), { append: true });
    return c.json({ ok: true });
  });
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
 * called from server.ts's killUserSessions. Writes one audit row when any
 * session ended. */
export function revokeSessionsOfDisabledUser(
  db: Database,
  userId: string,
  now: Date = new Date(),
): number {
  const revoked = revokeAllSessionsForUser(db, userId, {
    now,
    reason: "user_disabled",
  });
  if (revoked > 0) {
    writeAuditEvent(db, {
      actorUserId: null,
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
}

/**
 * Start-up step in OIDC mode (design 5.6): ends every session and deletes
 * every sign-in in progress of another configuration, with one audit row
 * when anything ended.
 */
export function revokeSessionsOfOtherConfigurations(
  db: Database,
  opts: { fingerprint: string; now: Date },
): { sessionsRevoked: number; loginTransactionsDeleted: number } {
  const result = revokeForeignFingerprints(db, opts);
  if (result.sessionsRevoked > 0 || result.loginTransactionsDeleted > 0) {
    writeAuditEvent(db, {
      actorUserId: null,
      action: "auth.sessions.revoke",
      resourceType: "auth_session",
      decision: "allow",
      reason: "config_changed",
      data: { ...result },
      now: opts.now,
    });
  }
  return result;
}
