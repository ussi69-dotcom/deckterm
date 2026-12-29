// Slow answers and Bun's idle rule.
//
// Bun.serve closes a connection that has sent and received nothing for its
// `idleTimeout` (10 s by default, at most 255 s; server.ts sets none). Measured
// with Bun 1.3.5 on 16 December 2026 (docs/plans/2026-12-16-slow-answers.md):
//
// - A request WITHOUT a body (a GET, a DELETE, a POST with an empty body)
//   whose handler needs longer than that before its first byte is cut after
//   about 12 s (Bun's timer ticks every few seconds): the page gets no answer
//   at all while the work goes on in the server.
// - An upgrade to a WebSocket is not cut by this limit (Bun 1.4.5 was still
//   waiting after 20 s). The socket of a terminal therefore has a limit of its
//   own for the session it waits for (UPGRADE_RESTORE_WAIT_MS in server.ts).
// - A request whose body stops arriving for that long (an upload from a phone
//   that changes cells) is cut the same way, before DeckTerm's own upload rule
//   (UPLOAD_IDLE_TIMEOUT_MS, 30 s) can answer 408 "Upload timed out".
// - A request whose body has fully arrived is NOT cut while its handler waits
//   (a POST with a JSON body answered after 40 s), and server.timeout() does
//   not change that. Those routes are therefore not listed here.
//
// The cure: server.timeout(request, seconds) gives one request a longer limit.
// Only the routes below get one, each the sum of its own waits (the timeouts
// of the calls it makes one after another, at their worst) plus a margin.
// What a number covers: those timeouts, on the assumption that each call ends
// when its timeout fires, and the work around them taking less than the 5 s
// margin. It does not cover a wait with no timeout of its own (a lock, a
// child process that keeps its output pipe open after it is told to stop) or
// more work than the arithmetic counts; such a request can still be cut by
// Bun as before. Three routes whose waits grow with the work and can pass Bun's
// maximum of 255 s (unlinking or suspending an account with many terminals, a
// check run without "Prefer: respond-async") get their bound from the route itself
// through allowAnswerWithin() below: past 255 s no idle limit until their own
// bound has passed, then Bun's 10 s again.
//
// Where the limit is set: after the checks that can refuse the request (sign-
// in, permission, input checks, the transfer slot), right before its first
// slow call, so a refused request keeps Bun's 10 s. Two exceptions:
// - The uploads: the upload middleware in server.ts sets it after the sign-in
//   gates, the transfer slot and the declared-length check, but before the
//   route's own checks (the folder's grant, the clipboard writer), because
//   those can be slow as well (under per-user isolation each asks the root
//   helper) while the client's body may already pause. It is harmless there:
//   the middleware reads no body, the route reads it only after its checks,
//   so a refused upload is answered as soon as they are done and holds no
//   bytes and no slot; the 35 s matter only while the server itself is slow.
// - GET /auth/callback: what is proven there is the sign-in flow's own state
//   (the login transaction from the cookie, single use); the person is known
//   only after the calls to the identity provider that the limit is for.
// Every other request keeps Bun's 10 s: an idle connection costs a
// socket, and DeckTerm may listen on more than the loopback address. The
// limit holds for that one request only; the next request on the same kept-
// alive connection is back on the 10 s rule (measured). A limit of 0 (no
// limit, allowAnswerWithin) is different: it also stays on the idle kept-
// alive connection after the answer, so the route puts the 10 s back first,
// and a timer puts them back once the request's own bound has passed.

// Only transfers.ts is imported: the sign-in routes import this module, and
// they must not reach oidc-client.ts (services/oidc-client.test.ts). The
// timeouts of other modules are copied below; slow-answers.test.ts checks
// that each copy still equals its source.
import { UPLOAD_IDLE_TIMEOUT_MS } from "./transfers";

/** Bun.serve's own idle limit when `idleTimeout` is not set. */
export const BUN_IDLE_TIMEOUT_SECONDS = 10;
/** The largest limit Bun accepts, for one request or for the server. */
export const BUN_MAX_IDLE_TIMEOUT_SECONDS = 255;
/** Added to every route's own bound: room for the work around the waits
 *  (the checks, the audit row, writing the answer). */
export const SLOW_ANSWER_MARGIN_SECONDS = 5;

const MARGIN = SLOW_ANSWER_MARGIN_SECONDS;
/** One git call: runGit's default timeout in server.ts (10,000 ms). */
const GIT_CALL = 10;
/** One call of the state-folder rule that every git route asks first without
 *  per-user isolation (GIT_STATE_FOLDER_CALL_MS in git-readonly.ts, 2,000 ms). */
const GIT_STATE_FOLDER_CALL = 2;
/** That rule at its worst: the top folder, the ignore question and the
 *  tracked-files question, one after another. */
const GIT_STATE_FOLDER_RULE = 3 * GIT_STATE_FOLDER_CALL;
/** The folders of a path that GET /api/git/show asks git for at most, one
 *  after another (gitFoldersUnreadable in server.ts). With 20 the route's
 *  bound stays below Bun's maximum. */
export const GIT_SHOW_FOLDERS_AT_MOST = 20;
/** One call to the root helper without a timeout of its own: brokerExec's
 *  default (services/broker-client.ts, 30,000 ms). Under per-user isolation
 *  every file read, folder list and stat is one such call. */
const BROKER_CALL = 30;
/** One tmux command through the root helper: the brokered backend's control
 *  default (services/brokered-tmux-backend.ts, 15,000 ms). */
const BROKER_TMUX_CALL = 15;
/** One of the two requests that ask a person's tmux server whether a session
 *  is still there (SESSION_STOP_LIMITS.livenessMs in session-stop.ts, 5,000
 *  ms). BROKER_TMUX_CALL is its helperStopMs. */
const SESSION_LIVENESS_CALL = 5;
/** One stop in DeckTerm's own tmux server (SESSION_STOP_LIMITS.sharedStopMs). */
const SHARED_SESSION_STOP = 5;
/** What one end of a session may wait for before its own stop: another end of
 *  the same tmux session, or a restore (LONGEST_STOP_MS in server.ts). */
const SESSION_END_AHEAD = BROKER_TMUX_CALL + 2 * SESSION_LIVENESS_CALL;
/** Sessions of one person that are ended at the same time
 *  (AUTOMATIC_ENDS_AT_ONCE in server.ts). */
const SESSION_ENDS_AT_ONCE = 4;
/** brokerKill's limit (BROKER_KILL_TIMEOUT_MS, services/broker-client.ts). */
const BROKER_KILL = 10;
/** One call to the identity provider (OIDC_REQUEST_TIMEOUT_MS,
 *  services/oidc-client.ts). */
const IDENTITY_PROVIDER_CALL = 8;
const UPLOAD_IDLE = UPLOAD_IDLE_TIMEOUT_MS / 1000; // 30
/** Terminals one person may have by default (MAX_TERMINALS_PER_USER). */
const TERMINALS_PER_PERSON = 10;

/** The copied timeouts, in milliseconds, for the test that compares them
 *  with their sources. */
export const COPIED_TIMEOUTS_MS = {
  BROKER_KILL_TIMEOUT_MS: BROKER_KILL * 1000,
  OIDC_REQUEST_TIMEOUT_MS: IDENTITY_PROVIDER_CALL * 1000,
  BROKER_EXEC_DEFAULT_MS: BROKER_CALL * 1000,
  GIT_STATE_FOLDER_CALL_MS: GIT_STATE_FOLDER_CALL * 1000,
  SESSION_STOP_HELPER_MS: BROKER_TMUX_CALL * 1000,
  SESSION_LIVENESS_MS: SESSION_LIVENESS_CALL * 1000,
  SHARED_SESSION_STOP_MS: SHARED_SESSION_STOP * 1000,
} as const;

/** Each listed route and the seconds its request may stay silent. */
export const SLOW_ANSWER_SECONDS = {
  // The body may pause for up to the upload idle rule; then DeckTerm answers
  // 408 "Upload timed out" itself: 30 + 5 = 35.
  "POST /api/files/upload": UPLOAD_IDLE + MARGIN,
  "POST /api/clipboard/image": UPLOAD_IDLE + MARGIN,
  // Setup wizard: two systemctl calls (3 s each, person-limits.ts), the
  // health checks (2 s, in parallel), scripts/doctor.sh (15 s,
  // onboarding-doctor.ts) and the tmux version (3 s): 3 + 3 + 2 + 15 + 3 = 26,
  // + 5 = 31.
  "GET /api/onboarding/doctor": 3 + 3 + 2 + 15 + 3 + MARGIN,
  // Company sign-in: discovery, token exchange and the key set download, one
  // after another, 8 s each: 24 + 5 = 29.
  "GET /auth/callback": 3 * IDENTITY_PROVIDER_CALL + MARGIN,
  // Git panel reads. Each starts with the state-folder rule (3 x 2 = 6).
  // status: then the status call and the two calls that decide the top
  // folder (6 + 3 x 10 = 36, + 5 = 41); diff: two top-folder calls, the
  // diff, a status and a --no-index diff (6 + 5 x 10 = 56, + 5 = 61); log
  // with a path: two top-folder calls, the log and, when that fails, a status
  // (6 + 4 x 10 = 46, + 5 = 51); commit-files (a merge)
  // may ask a second call (6 + 2 x 10 + 5 = 31); show (a missing file) up to
  // two more for the commit and one for each folder of the path, at most 20
  // (6 + 3 x 10 + 20 x 10 + 5 = 241; for a commit that is not there two more
  // for its place in the history, and none for a folder); the others make one call
  // (6 + 10 + 5 = 21).
  "GET /api/git/status": GIT_STATE_FOLDER_RULE + 3 * GIT_CALL + MARGIN,
  "GET /api/git/diff": GIT_STATE_FOLDER_RULE + 5 * GIT_CALL + MARGIN,
  "GET /api/git/log": GIT_STATE_FOLDER_RULE + 4 * GIT_CALL + MARGIN,
  "GET /api/git/branches": GIT_STATE_FOLDER_RULE + GIT_CALL + MARGIN,
  "GET /api/git/show":
    GIT_STATE_FOLDER_RULE + (3 + GIT_SHOW_FOLDERS_AT_MOST) * GIT_CALL + MARGIN,
  "GET /api/git/commit-files": GIT_STATE_FOLDER_RULE + 2 * GIT_CALL + MARGIN,
  "GET /api/git/stash": GIT_STATE_FOLDER_RULE + GIT_CALL + MARGIN,
  // Files under per-user isolation, through the root helper: content is a
  // stat and a read (2 x 30 = 60, + 5 = 65); a download and a folder list
  // one call each (30 + 5 = 35). Without isolation they are local and fast;
  // the longer limit then never matters.
  "GET /api/files/content": 2 * BROKER_CALL + MARGIN,
  "GET /api/files/download": BROKER_CALL + MARGIN,
  "GET /api/browse": BROKER_CALL + MARGIN,
  // Ending a terminal, at its slowest under per-user isolation: one
  // kill-session through the root helper and, when that failed, the question
  // whether the session is still there (15 + 2 x 5 = 25). It may first wait as
  // long again for another end of the same tmux session (a linked view) or
  // for a restore that is under way: 25 + 25 + 5 = 55.
  "DELETE /api/terminals/:id":
    2 * (BROKER_TMUX_CALL + 2 * SESSION_LIVENESS_CALL) + MARGIN,
  // Unlinking a Unix account (owner only): waiting for creates in progress
  // (10 s, BROKERED_CREATE_WAIT_MS in server.ts), the session sweep, the
  // server stop and a second pass (3 x 10) and the uid check (5 s,
  // broker-client.ts): 45, plus one kill per terminal of the person (10 x 10
  // by default): 145, + 5 = 150. More terminals than the default cap, or a
  // second account action holding the account's lock, can take longer.
  // The route raises it with unlinkAnswerSeconds() when the person has more.
  "DELETE /api/os-mappings/:userId":
    10 + 3 * BROKER_KILL + 5 + TERMINALS_PER_PERSON * BROKER_KILL + MARGIN,
} as const satisfies Record<string, number>;

export type SlowAnswerRoute = keyof typeof SLOW_ANSWER_SECONDS;

/** The limit of one route ("METHOD /path" as registered), or null for a
 *  route that is not listed: it keeps Bun's own limit. */
export function slowAnswerSeconds(route: string): number | null {
  return Object.prototype.hasOwnProperty.call(SLOW_ANSWER_SECONDS, route)
    ? SLOW_ANSWER_SECONDS[route as SlowAnswerRoute]
    : null;
}

type TimeoutServer = { timeout(request: Request, seconds: number): void };

/**
 * Gives this request its route's longer limit. Call it only after the route's
 * own sign-in and permission checks have passed. `c.env` is the Bun server
 * (server.ts hands it to app.fetch); in tests that call app.fetch without a
 * server it is absent and nothing happens. Returns the seconds set, or null.
 */
export function allowSlowAnswer(
  c: { env?: unknown; req: { raw: Request } },
  route: SlowAnswerRoute,
): number | null {
  const server = c.env as Partial<TimeoutServer> | undefined;
  if (!server || typeof server.timeout !== "function") return null;
  const seconds = SLOW_ANSWER_SECONDS[route];
  server.timeout(c.req.raw, seconds);
  return seconds;
}

/** The unlink route's bound for a person with `terminals` terminals: the
 *  table's entry (counted for the default cap of 10) plus one root-helper
 *  kill for each terminal over that. Never less than the table's entry. */
export function unlinkAnswerSeconds(terminals: number): number {
  const extra = Number.isFinite(terminals)
    ? Math.max(0, Math.ceil(terminals) - TERMINALS_PER_PERSON)
    : 0;
  return SLOW_ANSWER_SECONDS["DELETE /api/os-mappings/:userId"] + extra * BROKER_KILL;
}

/** The suspend route's bound without per-user isolation, for a person with
 *  `sessions` active sessions: a restore under way (5), the question which
 *  sessions there are (5), then for each four of them what runs ahead, the stop
 *  and the question after it (25 + 5 + 5), and the stop of the account's own
 *  tmux server (10). Only a request without a body needs it (see above). The
 *  other requests that take a person's access away always have one. */
export function suspendAnswerSeconds(sessions: number): number {
  const rounds = Math.max(1, Math.ceil(sessions / SESSION_ENDS_AT_ONCE));
  return (
    2 * SESSION_LIVENESS_CALL +
    rounds * (SESSION_END_AHEAD + SHARED_SESSION_STOP + SESSION_LIVENESS_CALL) +
    BROKER_KILL +
    MARGIN
  );
}

/** The timers that end a request's "no limit" once its own bound has passed,
 *  one per request that got 0 from allowAnswerWithin. */
const noLimitTimers = new WeakMap<Request, ReturnType<typeof setTimeout>>();

/** server.timeout without throwing: the request may have ended meanwhile.
 *  Says whether the limit was set. */
function setRequestLimit(
  server: TimeoutServer,
  request: Request,
  seconds: number,
): boolean {
  try {
    server.timeout(request, seconds);
    return true;
  } catch (err) {
    console.warn("[slow-answers] could not set a request's time limit:", err);
    return false;
  }
}

/**
 * For a request whose own bound depends on its work (the caller adds up the
 * seconds its waits can take, margin included): sets that bound when it is
 * at most Bun's maximum of 255 s, and NO idle limit (0) when it is more.
 * Returns what it set, or null when nothing was set: no Bun server (a test),
 * a bound that is not a number, or one Bun's own 10 s already covers (that
 * limit then stays).
 *
 * "No limit" means: none until the bound has passed. With 0 the function also
 * arms one timer for the bound; when it fires, Bun's own 10 s are put back on
 * the request, so a request that outlives its own bound (a check whose child
 * keeps its output pipes open, an account lock held by something stuck) is
 * cut about 10 s later, as it was before such requests got 0. Measured with
 * Bun 1.3.5: a request with 0 that never answers, given 10 s again after
 * 20 s, was cut at 32 s. Call it only after the route's sign-in and
 * permission checks.
 *
 * A limit of 0 also stays on the kept-alive connection after the answer:
 * measured with Bun 1.3.5, an idle connection that is otherwise closed after
 * about 10 s stayed open for as long as the client kept it (over 45 s), and
 * a "Connection: close" header on the answer did not close it, nor did a
 * 10 s limit set after the answer. So a route that got 0 must call
 * restoreBunIdleLimit() right before it answers (a `finally` around the
 * waits): the connection is then closed about 10 s after the answer, as
 * every other one, and the timer is cleared.
 *
 * `timerMs` is the timer's delay, the bound in milliseconds; tests pass a
 * short one.
 */
export function allowAnswerWithin(
  c: { env?: unknown; req: { raw: Request } },
  seconds: number,
  timerMs: number = seconds * 1000,
): number | null {
  const server = c.env as Partial<TimeoutServer> | undefined;
  if (!server || typeof server.timeout !== "function") return null;
  // A bound Bun's own limit already covers sets nothing: setting it would
  // only shorten the request's limit.
  if (
    typeof seconds !== "number" ||
    !Number.isFinite(seconds) ||
    seconds <= BUN_IDLE_TIMEOUT_SECONDS
  ) {
    return null;
  }
  const limit =
    seconds > BUN_MAX_IDLE_TIMEOUT_SECONDS ? 0 : Math.ceil(seconds);
  const request = c.req.raw;
  // Never throws: the unlink route calls this a second time in the middle of
  // stopping a person's sessions, which a refused limit must not interrupt.
  // A limit that could not be set changes nothing: the earlier limit and
  // its timer (if the request holds "no limit") stay as they are.
  if (!setRequestLimit(server as TimeoutServer, request, limit)) return null;
  // A second call for the same request starts over: an earlier timer is
  // cleared, and a number instead of 0 needs none.
  clearTimeout(noLimitTimers.get(request));
  noLimitTimers.delete(request);
  if (limit === 0) {
    const bunServer = server as TimeoutServer;
    const timer = setTimeout(() => {
      noLimitTimers.delete(request);
      setRequestLimit(bunServer, request, BUN_IDLE_TIMEOUT_SECONDS);
    }, timerMs);
    // The timer must never keep the server process alive.
    (timer as { unref?: () => void }).unref?.();
    noLimitTimers.set(request, timer);
  }
  return limit;
}

/** Puts Bun's own 10 s back on this request if it holds "no limit" (the last
 *  allowAnswerWithin for it set 0 and its timer has not fired yet), and
 *  clears the timer; for any other request it does nothing, so a route calls
 *  it in its `finally` without remembering what it set. Call it right before
 *  the answer: without it the kept-alive connection would never be closed
 *  for silence (see above). */
export function restoreBunIdleLimit(c: {
  env?: unknown;
  req: { raw: Request };
}): void {
  const request = c.req.raw;
  const timer = noLimitTimers.get(request);
  if (timer === undefined) return;
  clearTimeout(timer);
  noLimitTimers.delete(request);
  const server = c.env as Partial<TimeoutServer> | undefined;
  if (!server || typeof server.timeout !== "function") return;
  setRequestLimit(server as TimeoutServer, request, BUN_IDLE_TIMEOUT_SECONDS);
}
