// Company sign-in (OpenID Connect with Microsoft Entra ID), slice O6: terminal
// WebSockets bound to a sign-in session (docs/plans/2026-12-12-company-sign-in-oidc-design.md
// sections 5.3 and 5.4; docs/plans/2026-12-12-company-sign-in-oidc.md, 12.6).
// server.ts only wires this in, and only in OIDC mode: a socket of another
// mode (Cloudflare Access, the tunnel, the legacy development mode) is never
// registered here, so nothing here ever closes or checks it.
//
// - validateSocketSession: the one validity rule of auth-sessions.ts (the
//   HTTP gate's lookup, by the session's row id), and a session without a
//   person (before the first owner) never has a socket.
// - The record of sessions with open terminal sockets. Per session it keeps,
//   in memory, the absolute and idle expiry and the last activity time, and
//   one timer set to the earlier expiry. When the timer fires the session is
//   read again: ended, its sockets are closed; still good (sign-in activity
//   over HTTP may have moved the idle expiry), the timer moves.
// - A socket is added to its session's list first and checked right after,
//   so a session that ended between the upgrade and the registration closes
//   the socket at once (design 5.4, "Race after registration").
// - Before a message is handled: input after the session ended is not
//   delivered and closes the socket. Only input extends the idle time,
//   through the atomic touch, at most once a minute; zero changed rows closes
//   the socket without delivering. Resize, ping and output never extend it.
// - Sign-out and disabling a person end their sessions' sockets at once
//   (endSession, endSessionsOfUser). The sweep, every 60 seconds, is only the
//   backstop for a missed timer.
//
// Ending a socket closes it with 4401 "session_ended"; a refused upgrade is a
// plain HTTP 401 elsewhere. Closing a socket is a detach: nothing here stops a
// terminal. Only session row ids are held here, never a handle.

import type { Database } from "bun:sqlite";
import {
  AUTH_SESSION_TOUCH_INTERVAL_MS,
  lookupSessionById,
  touchSession,
  type AuthSession,
  type AuthSessionEndReason,
} from "./auth-sessions";

/** The close code of an established socket whose sign-in session ended
 * (design 5.4). The browser treats it like a 401: no reconnect, "Sign in
 * again". */
export const SESSION_ENDED_CLOSE_CODE = 4401;
export const SESSION_ENDED_CLOSE_REASON = "session_ended";
/** The backstop sweep's period (design 5.4, "Backstop only"). */
export const SOCKET_SESSION_SWEEP_MS = 60 * 1000;
/** setTimeout's longest delay; a longer one fires early and is set again. */
const LONGEST_TIMER_MS = 2_147_483_647;

export type SocketSessionCheck =
  | Readonly<{ ok: true; session: AuthSession }>
  | Readonly<{ ok: false; reason: AuthSessionEndReason | "bootstrap_required" }>;

/**
 * Whether the sign-in session with this row id may carry a terminal socket
 * now: the same rule as every HTTP request (lookupSessionById: live, not
 * revoked, before both expiries, person enabled and still mapped, same
 * configuration fingerprint), and never a session without a person.
 * Changes nothing.
 */
export function validateSocketSession(
  db: Database,
  sessionId: string,
  opts: { now: Date; fingerprint: string },
): SocketSessionCheck {
  const check = lookupSessionById(db, sessionId, opts);
  if (!check.ok) return check;
  if (check.session.userId === null) {
    return { ok: false, reason: "bootstrap_required" };
  }
  return check;
}

/**
 * Whether a terminal socket's message delivers at least one character to the
 * terminal, in the same reading as server.ts's message handler (review round
 * 2): binary data that decodes to at least one character; text that is not JSON, or JSON whose
 * ".type" cannot be read (null), which the handler writes as it is, when not
 * empty; JSON whose type is "input" with a non-empty string as data (the
 * handler drops any other data). Resize, ping, scroll and resume messages,
 * other JSON values and empty input are not input (design 5.3: they never
 * extend the idle time).
 */
export function isTerminalInputMessage(
  message: string | ArrayBuffer | ArrayBufferView,
): boolean {
  // The handler writes the decoded text: bytes that decode to nothing (a lone
  // byte-order mark) deliver no character.
  if (typeof message !== "string") {
    return message.byteLength > 0 && new TextDecoder().decode(message).length > 0;
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(message);
  } catch {
    return message.length > 0;
  }
  if (parsed === null) return message.length > 0;
  const { type, data } = parsed as { type?: unknown; data?: unknown };
  return type === "input" && typeof data === "string" && data.length > 0;
}

/**
 * The sign-in session a terminal socket is tied to (review of the integrated
 * sign-in pass, F2: fail closed). With company sign-in on, the upgrade's actor
 * must be an "oidc" actor carrying its session row id, or the upgrade is
 * refused (ok: false); the socket carries only that id. With company sign-in
 * off nothing is tied and nothing is refused.
 */
export function terminalSocketSessionBinding(
  signInMode: boolean,
  actor: Readonly<{ source: string; sessionId?: string }> | undefined,
): { ok: true; authSessionId?: string } | { ok: false } {
  if (!signInMode) return { ok: true };
  if (actor?.source !== "oidc" || !actor.sessionId) return { ok: false };
  return { ok: true, authSessionId: actor.sessionId };
}

/** What this module needs of a socket. */
export type SessionSocket = { close(code?: number, reason?: string): void };

export type SocketSessionsDeps = Readonly<{
  db: Database;
  /** The configuration fingerprint of this server (design 5.6). */
  fingerprint: string;
  /** DECKTERM_SESSION_IDLE_MINUTES in milliseconds. */
  idleTimeoutMs: number;
  /** The session gate's clock. */
  clock: () => Date;
  /** Tests pass their own timers; the default does not keep the process
   * alive. */
  setTimer?: (run: () => void, ms: number) => unknown;
  clearTimer?: (timer: unknown) => void;
}>;

export type SocketSessions = Readonly<{
  /** Adds the socket to its session's list, then checks the session. False
   * (and the socket is closed with 4401) when the session is not good. */
  register(sessionId: string, socket: SessionSocket): boolean;
  /** The socket closed: forgets it, and the session's timer with its last
   * socket. */
  unregister(sessionId: string, socket: SessionSocket): void;
  /** Before a message of this socket is handled. False: do not handle it;
   * the session ended and its sockets are being closed. Only input
   * (isInput) extends the idle time. */
  allowMessage(sessionId: string, socket: SessionSocket, isInput: boolean): boolean;
  /** The session was ended (sign-out, revoke): closes its sockets at once.
   * Returns how many were open. */
  endSession(sessionId: string): number;
  /** The person was disabled: closes the sockets of all their sessions. */
  endSessionsOfUser(userId: string): number;
  /** The backstop: reads every session with open sockets again and closes
   * the sockets of those that ended. Returns how many sessions ended. */
  sweep(): number;
  /** How many sessions have open sockets (tests and diagnostics). */
  size(): number;
}>;

type Entry = {
  userId: string;
  sockets: Set<SessionSocket>;
  lastActivityAt: number;
  idleExpiresAt: number;
  expiresAt: number;
  timer: unknown;
};

function defaultSetTimer(run: () => void, ms: number): unknown {
  const timer = setTimeout(run, ms);
  (timer as { unref?: () => void }).unref?.();
  return timer;
}

function defaultClearTimer(timer: unknown): void {
  clearTimeout(timer as ReturnType<typeof setTimeout>);
}

function closeEnded(socket: SessionSocket): void {
  try {
    socket.close(SESSION_ENDED_CLOSE_CODE, SESSION_ENDED_CLOSE_REASON);
  } catch {
    // already closed
  }
}

export function createSocketSessions(deps: SocketSessionsDeps): SocketSessions {
  const entries = new Map<string, Entry>();
  const setTimer = deps.setTimer ?? defaultSetTimer;
  const clearTimer = deps.clearTimer ?? defaultClearTimer;

  function end(sessionId: string): number {
    const entry = entries.get(sessionId);
    if (!entry) return 0;
    entries.delete(sessionId);
    if (entry.timer !== null) clearTimer(entry.timer);
    entry.timer = null;
    for (const socket of entry.sockets) closeEnded(socket);
    return entry.sockets.size;
  }

  function schedule(sessionId: string, entry: Entry): void {
    if (entry.timer !== null) clearTimer(entry.timer);
    const due = Math.min(entry.idleExpiresAt, entry.expiresAt);
    const delay = Math.min(
      LONGEST_TIMER_MS,
      Math.max(0, due - deps.clock().getTime()),
    );
    entry.timer = setTimer(() => {
      if (entries.get(sessionId) !== entry) return;
      entry.timer = null;
      recheck(sessionId);
    }, delay);
  }

  /** Reads the session again: ended, its sockets are closed; good, the
   * in-memory state is refreshed and the timer moved. Fails closed. */
  function recheck(sessionId: string): boolean {
    const entry = entries.get(sessionId);
    if (!entry) return false;
    let check: SocketSessionCheck;
    try {
      check = validateSocketSession(deps.db, sessionId, {
        now: deps.clock(),
        fingerprint: deps.fingerprint,
      });
    } catch {
      end(sessionId);
      return false;
    }
    if (!check.ok) {
      end(sessionId);
      return false;
    }
    entry.userId = check.session.userId as string;
    entry.lastActivityAt = check.session.lastActivityAt;
    entry.idleExpiresAt = check.session.idleExpiresAt;
    entry.expiresAt = check.session.expiresAt;
    schedule(sessionId, entry);
    return true;
  }

  return Object.freeze({
    register(sessionId: string, socket: SessionSocket): boolean {
      let entry = entries.get(sessionId);
      if (!entry) {
        entry = {
          userId: "",
          sockets: new Set(),
          lastActivityAt: 0,
          idleExpiresAt: 0,
          expiresAt: 0,
          timer: null,
        };
        entries.set(sessionId, entry);
      }
      entry.sockets.add(socket);
      return recheck(sessionId);
    },

    unregister(sessionId: string, socket: SessionSocket): void {
      const entry = entries.get(sessionId);
      if (!entry) return;
      entry.sockets.delete(socket);
      if (entry.sockets.size > 0) return;
      entries.delete(sessionId);
      if (entry.timer !== null) clearTimer(entry.timer);
      entry.timer = null;
    },

    allowMessage(sessionId: string, socket: SessionSocket, isInput: boolean): boolean {
      const entry = entries.get(sessionId);
      if (!entry || !entry.sockets.has(socket)) {
        // Not (or no longer) registered: its session ended.
        closeEnded(socket);
        return false;
      }
      const now = deps.clock().getTime();
      if (now >= entry.expiresAt) {
        end(sessionId);
        return false;
      }
      if (!isInput) {
        // Past the idle expiry held here: activity over HTTP may have moved
        // it, so the session is read again (this extends nothing).
        return now < entry.idleExpiresAt || recheck(sessionId);
      }
      if (
        now >= entry.idleExpiresAt ||
        now - entry.lastActivityAt >= AUTH_SESSION_TOUCH_INTERVAL_MS
      ) {
        let touched: ReturnType<typeof touchSession>;
        try {
          touched = touchSession(deps.db, sessionId, {
            now: new Date(now),
            fingerprint: deps.fingerprint,
            idleTimeoutMs: deps.idleTimeoutMs,
          });
        } catch {
          end(sessionId);
          return false;
        }
        if (!touched.ok) {
          end(sessionId);
          return false;
        }
        entry.lastActivityAt = now;
        entry.idleExpiresAt = touched.idleExpiresAt;
        schedule(sessionId, entry);
      }
      return true;
    },

    endSession(sessionId: string): number {
      return end(sessionId);
    },

    endSessionsOfUser(userId: string): number {
      let closed = 0;
      for (const [sessionId, entry] of [...entries]) {
        if (entry.userId === userId) closed += end(sessionId);
      }
      return closed;
    },

    sweep(): number {
      let ended = 0;
      for (const sessionId of [...entries.keys()]) {
        if (!recheck(sessionId)) ended += 1;
      }
      return ended;
    },

    size(): number {
      return entries.size;
    },
  });
}
