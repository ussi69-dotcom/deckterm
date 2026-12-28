// A person whose account is turned off gets one early answer from every /api
// address: 403 user_disabled. server.ts asks refusedPersonId in front of all
// routes, before a body is read or anything is started. This file holds what
// that decision needs and nothing of the server: the routes that stay open,
// the order of the questions, how a refused request is named in the audit
// trail and how often it gets a row there.
//
// The checks in the routes stay as they are. They look again right before a
// side effect, for an account that is turned off while a request is under way.

/** What stays open: the health answer (deploy, installer, doctor and the
 *  page's release check read it) and the status, from which the page learns
 *  that the account is turned off. It names no folder to such a person. */
const OPEN_ROUTES: ReadonlySet<string> = new Set([
  "GET /api/health",
  "GET /api/foundation/status",
]);

/** Only company sign-in has these two routes: whoever still has a session can
 *  see whose it is and end it. */
const OPEN_ROUTES_OF_COMPANY_SIGN_IN: ReadonlySet<string> = new Set([
  "GET /api/auth/me",
  "POST /api/auth/logout",
]);

/** How a terminal socket of a person closes whose account is turned off. The
 *  page then reads the status before it connects again
 *  (web/reconnect-classify.js, isAccountOffClose). */
export const ACCOUNT_OFF_CLOSE = { code: 4403, reason: "user_disabled" } as const;

const isReadMethod = (method: string): boolean => method === "GET" || method === "HEAD";

/** Exact method and path; a HEAD request counts as the GET that answers it. */
export function isOpenToDisabledPerson(
  method: string,
  path: string,
  { companySignIn }: { companySignIn: boolean },
): boolean {
  const route = `${method === "HEAD" ? "GET" : method} ${path}`;
  return OPEN_ROUTES.has(route) || (companySignIn && OPEN_ROUTES_OF_COMPANY_SIGN_IN.has(route));
}

/**
 * The id of the turned-off person this request is refused for, or null when
 * it goes on to its route. The open list comes first, because the health
 * answer must not open a state folder, and the development bypass second, for
 * the same reason.
 *
 * findPerson answers null for a request that is nobody's here: one without an
 * identity, with an identity conflict, or of a login without a person. The
 * route has its own answer for each of them. An error of findPerson is thrown
 * on: whether the account is turned off is not known then, and the request
 * does not go on.
 */
export async function refusedPersonId(
  request: { method: string; path: string },
  facts: {
    companySignIn: boolean;
    legacyBypass: () => boolean;
    findPerson: () => Promise<{ id: string; disabled: boolean } | null>;
  },
): Promise<string | null> {
  if (isOpenToDisabledPerson(request.method, request.path, facts)) return null;
  if (facts.legacyBypass()) return null;
  const person = await facts.findPerson();
  return person?.disabled ? person.id : null;
}

/** How a refused request to an address without a route is named. */
export const UNREGISTERED_API_PATH = "/api/ (no such route)";

const MAX_ID_LENGTH = 128;

export type RefusedRoute = {
  /** The pattern of the route, for example "POST /api/terminals/:id/resize". */
  route: string;
  /** The id in the address, or null when the pattern has none. */
  id: string | null;
  isRead: boolean;
};

/**
 * Names a refused request by its route, so that a row never holds a path that
 * somebody made up. `matched` is what matchedRoutes(c) of hono/route lists: the
 * middlewares (method ALL, or a pattern with *) and the routes of the address.
 */
export function refusedRoute(
  request: { method: string; path: string },
  matched: ReadonlyArray<{ method: string; path: string }>,
): RefusedRoute {
  const isRead = isReadMethod(request.method);
  // Of two routes on one address the first registered one answers.
  const route = matched.find((entry) => entry.method !== "ALL" && !entry.path.includes("*"));
  if (!route) return { route: UNREGISTERED_API_PATH, id: null, isRead };
  const at = route.path.split("/").findIndex((part) => part.startsWith(":"));
  const id = at < 0 ? null : (request.path.split("/")[at]?.slice(0, MAX_ID_LENGTH) ?? null);
  return { route: `${route.method} ${route.path}`, id, isRead };
}

/** A refused change has one row per person and route in this time. */
export const REFUSED_CHANGE_ROW_EVERY_MS = 10 * 60_000;
/** All refused reads of a person share one row in this time: an open page
 *  asks for its lists again and again. */
export const REFUSED_READ_ROW_EVERY_MS = 60 * 60_000;

export function refusalRowEveryMs({ isRead }: Pick<RefusedRoute, "isRead">): number {
  return isRead ? REFUSED_READ_ROW_EVERY_MS : REFUSED_CHANGE_ROW_EVERY_MS;
}

export type RefusalPace = {
  /**
   * Calls `write` when the person's last row about `what` is `everyMs` old or
   * there is none, with the number of refusals held back since then; counts
   * the refusal otherwise. An error of `write` is thrown on, and the next
   * refusal tries again.
   */
  record(personId: string, what: string, everyMs: number, write: (heldBack: number) => void): void;
  /** Forgets everything, and goes by `now` from here on: for tests. */
  reset(now?: () => number): void;
};

/**
 * How often refusals are written down. Kept in memory and forgotten at a
 * restart; it holds one small entry per person and route, so it cannot grow
 * with the number of requests. The number held back shows with the next row,
 * so the last refusals of a burst are counted only when another one comes. The
 * clock is the process's own (it does not follow the wall clock); one that
 * went backwards gets a row at once rather than a silence.
 */
export function createRefusalPace(clock: () => number = () => performance.now()): RefusalPace {
  let now = clock;
  const entries = new Map<string, { writtenAt: number | null; heldBack: number }>();
  return {
    record(personId, what, everyMs, write) {
      const key = JSON.stringify([personId, what]);
      const entry = entries.get(key) ?? { writtenAt: null, heldBack: 0 };
      entries.set(key, entry);
      const at = now();
      const heldBack = entry.heldBack;
      entry.heldBack += 1;
      if (entry.writtenAt !== null && at >= entry.writtenAt && at - entry.writtenAt < everyMs) return;
      write(heldBack);
      entry.writtenAt = at;
      entry.heldBack = 0;
    },
    reset(nextClock = clock) {
      now = nextClock;
      entries.clear();
    },
  };
}

/** The pace of this process, shared by everything that refuses a turned-off
 *  person. */
export const disabledPersonPace = createRefusalPace();
