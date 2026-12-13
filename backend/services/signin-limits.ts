// Company sign-in (OpenID Connect with Microsoft Entra ID), slice O5b: the
// limits on the two sign-in routes (docs/plans/2026-12-12-company-sign-in-oidc-design.md
// section 5.1, "Limits on the sign-in routes"; invariant I8).
//
// - Which address a request counts against: the connection's peer; behind
//   the local reverse proxy (DECKTERM_PUBLISH_MODE=nginx with a loopback
//   peer) the RIGHTMOST X-Forwarded-For entry, the one that proxy appended.
//   A forged header can only move a request into another bucket, never make
//   an identity.
// - At most 20 /auth/login and 20 /auth/callback requests per address per
//   minute; the route answers the 21st with 429.
// - Deny audit rows: at most 5 per address and 60 overall per minute; what is
//   held back is counted and reported once, in one auth.signin.suppressed row
//   for that minute.
//
// Everything is in memory (one process owns the state folder), like the
// terminal rate limiter, and every decision reads an injected clock. A
// "minute" starts with the first request it counts, so a burst is never cut
// in two by the wall clock.

export const SIGNIN_WINDOW_MS = 60 * 1000;
export const SIGNIN_ATTEMPTS_PER_ADDRESS = 20;
export const SIGNIN_DENY_ROWS_PER_ADDRESS = 5;
export const SIGNIN_DENY_ROWS_OVERALL = 60;
/** Addresses tracked at once; past this, new addresses share one bucket
 * per route, so a spray of addresses cannot grow memory without bound. */
export const SIGNIN_TRACKED_ADDRESSES_MAX = 10_000;
/** The bucket an address goes to when it cannot be told, or when the table
 * is full. */
export const SIGNIN_UNKNOWN_ADDRESS = "unknown";
const SHARED_ADDRESS = "shared";

export type SigninRoute = "login" | "callback";

/** An IPv4 or IPv6 address as text; anything else is not used as a key. */
const ADDRESS = /^[0-9A-Fa-f:.]{2,45}$/;

function isLoopbackPeer(address: string): boolean {
  const a = address.toLowerCase();
  return /^127\./.test(a) || a === "::1" || /^::ffff:127\./.test(a);
}

/**
 * The address one sign-in request counts against. The peer is the
 * connection's own address (Bun's server.requestIP). Only in nginx mode and
 * only with a loopback peer is X-Forwarded-For read, and then only its last
 * entry: the local proxy appends the address it saw, while every entry
 * before it came from the client.
 */
export function signinClientAddress(input: {
  peer: string | null | undefined;
  forwardedFor: string | null | undefined;
  publishMode: string | null | undefined;
}): string {
  const peer =
    typeof input.peer === "string" && ADDRESS.test(input.peer)
      ? input.peer.toLowerCase()
      : null;
  if (!peer) return SIGNIN_UNKNOWN_ADDRESS;
  if (input.publishMode !== "nginx" || !isLoopbackPeer(peer)) return peer;
  const entries = (input.forwardedFor ?? "").split(",");
  const rightmost = entries[entries.length - 1]?.trim() ?? "";
  return ADDRESS.test(rightmost) ? rightmost.toLowerCase() : peer;
}

type Window = { start: number; count: number };

export type SigninLimits = {
  /** Counts one request on a route; false once this address has made
   * SIGNIN_ATTEMPTS_PER_ADDRESS of them in its current minute. */
  allowAttempt(route: SigninRoute, address: string): boolean;
  /** Whether a deny audit row may be written for this address now. A false
   * answer is counted for the auth.signin.suppressed row. */
  allowDenyRow(address: string): boolean;
  /** How many deny rows were held back in a minute that has ended, once;
   * null when there is nothing to report. */
  takeSuppressedCount(): number | null;
};

export function createSigninLimits(options: { now: () => number }): SigninLimits {
  const attempts = new Map<string, Window>();
  const denyRows = new Map<string, Window>();
  let overall: Window = { start: Number.NEGATIVE_INFINITY, count: 0 };
  let suppressedNow = 0;
  let suppressedEnded = 0;

  const ended = (window: Window, now: number) =>
    now - window.start >= SIGNIN_WINDOW_MS;

  /** The window of one key, with old windows dropped when the table fills;
   * past that, new keys use sharedKey (one per route, review R3 F7). */
  function windowFor(
    table: Map<string, Window>,
    key: string,
    sharedKey: string,
    now: number,
  ): Window {
    let window = table.get(key);
    if (window && !ended(window, now)) return window;
    if (!window && table.size >= SIGNIN_TRACKED_ADDRESSES_MAX) {
      for (const [k, w] of table) if (ended(w, now)) table.delete(k);
      if (table.size >= SIGNIN_TRACKED_ADDRESSES_MAX) {
        key = sharedKey;
        window = table.get(key);
        if (window && !ended(window, now)) return window;
      }
    }
    window = { start: now, count: 0 };
    table.set(key, window);
    return window;
  }

  function rollOverall(now: number): void {
    if (!ended(overall, now)) return;
    suppressedEnded += suppressedNow;
    suppressedNow = 0;
    overall = { start: now, count: 0 };
  }

  return {
    allowAttempt(route, address) {
      const now = options.now();
      const window = windowFor(
        attempts,
        `${route} ${address}`,
        `${route} ${SHARED_ADDRESS}`,
        now,
      );
      if (window.count >= SIGNIN_ATTEMPTS_PER_ADDRESS) return false;
      window.count += 1;
      return true;
    },
    allowDenyRow(address) {
      const now = options.now();
      rollOverall(now);
      const own = windowFor(denyRows, address, SHARED_ADDRESS, now);
      if (
        own.count >= SIGNIN_DENY_ROWS_PER_ADDRESS ||
        overall.count >= SIGNIN_DENY_ROWS_OVERALL
      ) {
        suppressedNow += 1;
        return false;
      }
      own.count += 1;
      overall.count += 1;
      return true;
    },
    takeSuppressedCount() {
      rollOverall(options.now());
      if (suppressedEnded === 0) return null;
      const count = suppressedEnded;
      suppressedEnded = 0;
      return count;
    },
  };
}
