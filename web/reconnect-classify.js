// Decides whether a failing terminal WebSocket reconnect is permanent (and the
// overlay should stop the "Reconnecting… N/10" loop) or genuinely transient.
//
// The browser WebSocket API does not expose the HTTP status of a failed upgrade
// (a 403 just surfaces as "Expected 101"), so we classify out-of-band from
// cheap HTTP probes the caller has already done:
//   - GET /api/terminals       → catalogOk / catalogStatus / terminalInCatalog
//   - GET /api/foundation/status → bootstrapped (null when the probe failed)
//
// Outcomes:
//   "gone"    — terminal no longer in the catalog → dead overlay.
//   "blocked" — access is locked: catalog returned 401/403, or the terminal is
//               present but the server isn't bootstrapped (the WS-attach gate
//               rejects permanently — if a bypass were active the socket would
//               have opened). Surface a setup/permission overlay, stop retrying.
//   "retry"   — anything ambiguous (server hiccup, unknown bootstrap state,
//               terminal present on a bootstrapped server) → keep reconnecting.
function classifyReconnectFailure({
  catalogOk,
  catalogStatus,
  terminalInCatalog,
  terminalEnded,
  bootstrapped,
}) {
  if (!catalogOk) {
    if (catalogStatus === 401 || catalogStatus === 403) return "blocked";
    return "retry";
  }
  if (!terminalInCatalog) return "gone";
  // Ended sessions stay listed in the catalog; a WS attach to one can never
  // succeed, so it is "gone" regardless of the bootstrap state.
  if (terminalEnded) return "gone";
  if (bootstrapped === false) return "blocked";
  return "retry";
}

// Overlay copy for the reconnecting state. Backoff is exponential (1s→30s
// cap), so without the countdown a user can stare at "attempt 6/10" for half
// a minute with no sign anything is happening.
// Graceful stop (backend/server.ts): the server closes every terminal socket
// with 1012 ("Service Restart") when it stops for a restart or a deploy. The
// page then reconnects at once and keeps trying quickly while the new server
// starts, without using up the normal retry budget. Older servers never send
// it; older pages treat it as any other close.
const SERVER_RESTART_CLOSE_CODE = 1012;

function isServerRestartClose(code) {
  return code === SERVER_RESTART_CLOSE_CODE;
}

// While the server restarts (close code 1012): quick, steady tries for up to
// a minute. Each try that fails while the new server is not up yet waits
// this long; the first one goes at once.
const RESTART_RECONNECT_DELAY_MS = 500;
const RESTART_RECONNECT_WINDOW_MS = 60_000;

/** The wait before the next try after a "restart" close: 0 for the first,
 *  then RESTART_RECONNECT_DELAY_MS until the window ends; null afterwards
 *  (back to the normal backoff). */
function restartReconnectDelay({ tries, sinceMs }) {
  if (sinceMs > RESTART_RECONNECT_WINDOW_MS) return null;
  return tries === 0 ? 0 : RESTART_RECONNECT_DELAY_MS;
}

function formatReconnectAttempt({ attempt, maxRetries, secondsLeft }) {
  const base = `Reconnecting... (attempt ${attempt}/${maxRetries}`;
  if (Number.isFinite(secondsLeft) && secondsLeft > 0) {
    return `${base}, next try in ${secondsLeft}s)`;
  }
  return `${base})`;
}

// Company sign-in (docs/plans/2026-12-12-company-sign-in-oidc-design.md,
// section 5.4): what a closed terminal socket means for the sign-in.
//   - 4401 is the server closing an established socket because its sign-in
//     session ended: "signin" (stop, show "Sign in again"), in every mode.
//   - A connect that never opened arrives as 1006 with no reason whether the
//     server refused the upgrade or the network is down, so in company
//     sign-in mode the caller asks GET /api/auth/me once ("probe") and passes
//     its status back: 401 is "signin", anything else (200, an error, no
//     answer) is "retry", the normal reconnect logic.
//   - Everything else, and every close outside company sign-in, is "retry".
//     (A 1012 close is "retry" here too; the socket asks
//     isServerRestartClose first, see below.)
function classifySocketClose({ code, opened, companySignIn, authMeStatus }) {
  if (code === 4401) return "signin";
  if (!companySignIn || opened || code !== 1006) return "retry";
  if (authMeStatus === undefined) return "probe";
  return authMeStatus === 401 ? "signin" : "retry";
}

// Limits S11: the server closes a terminal socket that fell too far behind on
// output with 1013 ("Try Again Later", reason "output-overflow"), instead of
// queueing without bound or dropping output silently. For the page it is an
// ordinary dropped connection ("retry" above): it reconnects, the reconnect
// redraws the screen, and input typed meanwhile waits in the input queue.
const OUTPUT_OVERFLOW_CLOSE_CODE = 1013;

const ReconnectClassify = {
  OUTPUT_OVERFLOW_CLOSE_CODE,
  classifyReconnectFailure,
  classifySocketClose,
  formatReconnectAttempt,
  isServerRestartClose,
  restartReconnectDelay,
  SERVER_RESTART_CLOSE_CODE,
};

if (typeof window !== "undefined") {
  window.ReconnectClassify = ReconnectClassify;
}

if (typeof module !== "undefined" && module.exports) {
  module.exports = ReconnectClassify;
}
