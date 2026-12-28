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
//   "signin"  — the catalog answered 401 and the caller says that 401 means
//               the sign-in ended on this open page (`signInEnded`: the
//               answer was written by Cloudflare Access in front of DeckTerm,
//               or this page's sign-in happens there). Stop; the overlay and
//               the page's one notice say "Your sign-in has ended".
//   "blocked" — access is locked: catalog returned 401/403, or the terminal is
//               present but the server isn't bootstrapped (the WS-attach gate
//               rejects permanently — if a bypass were active the socket would
//               have opened). Surface a setup/permission overlay, stop retrying.
//   "waiting" — the server did not say why it refused the connection
//               (`checkUnanswered`, see createRefusalCheckGate), but its list
//               has the terminal as running with nothing attached to it
//               (`terminalDetached`): the server cannot open the session right
//               now. Wait for it (planWaitingTry).
//   "retry"   — anything ambiguous (server hiccup, unknown bootstrap state,
//               terminal present on a bootstrapped server) → keep reconnecting.
function classifyReconnectFailure({
  catalogOk,
  catalogStatus,
  terminalInCatalog,
  terminalEnded,
  terminalDetached = false,
  checkUnanswered = false,
  bootstrapped,
  signInEnded = false,
}) {
  if (!catalogOk) {
    if (catalogStatus === 401 && signInEnded) return "signin";
    if (catalogStatus === 401 || catalogStatus === 403) return "blocked";
    return "retry";
  }
  if (!terminalInCatalog) return "gone";
  // Ended sessions stay listed in the catalog; a WS attach to one can never
  // succeed, so it is "gone" regardless of the bootstrap state.
  if (terminalEnded) return "gone";
  if (bootstrapped === false) return "blocked";
  if (checkUnanswered && terminalDetached) return "waiting";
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

// Look polish B: the seconds the reconnect overlay names before the next
// try, true at the moment they are shown. A wait longer than a second is
// counted down in whole seconds (rounded up; the overlay asks again once a
// second, and 0.1 s of slack keeps a timer that fires a little early from
// naming the same second twice). A wait of a second or less (the first try,
// and the half-second tries while the server restarts, which used to show a
// "1s" that never changed) and a wait that is over (the try is under way)
// give 0: formatReconnectAttempt then names the attempt without a number.
function reconnectSecondsLeft({ delayMs, elapsedMs = 0 } = {}) {
  const delay = Number(delayMs);
  if (!Number.isFinite(delay) || delay <= 1000) return 0;
  const elapsed = Math.max(0, Number(elapsedMs) || 0);
  return Math.max(0, Math.ceil((delay - elapsed - 100) / 1000));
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

// The person's account was turned off (ACCOUNT_OFF_CLOSE in
// backend/services/disabled-person-gate.ts). The page reads the status before
// it connects again. Older pages treat it as any other close.
const ACCOUNT_OFF_CLOSE_CODE = 4403;

function isAccountOffClose(code) {
  return code === ACCOUNT_OFF_CLOSE_CODE;
}

// Limits S11: the server closes a terminal socket that fell too far behind on
// output with 1013 ("Try Again Later", reason "output-overflow"), instead of
// queueing without bound or dropping output silently. For the page it is an
// ordinary dropped connection ("retry" above): it reconnects, the reconnect
// redraws the screen, and input typed meanwhile waits in the input queue.
const OUTPUT_OVERFLOW_CLOSE_CODE = 1013;


// M8b: why a terminal's connection was refused. A refused WebSocket upgrade
// reaches the browser with no status and no reason (a 1006 close), so after
// the third failed try of a series (where the page already starts asking the
// server, see classifyReconnectFailure) it asks once: a POST to the socket's
// own path and query, which the server answers with the upgrade's own checks
// as JSON and never opens (backend/server.ts, the /ws/terminals/ branch).
// Asked at most once per series: an open connection or a manual Retry starts
// a new one. Never in a loop, with two exceptions: a session the page waits
// for ("waiting" below), where every try asks again, and the quick tries while
// the server restarts, where every failed try asks whether the session can be
// opened now, so that the wait starts as soon as the new server says no.

/** The path and query of a terminal socket URL, for the POST that asks why
 *  it was refused; null for a value that is not a URL. */
function refusalCheckUrl(wsUrl) {
  try {
    const url = new URL(String(wsUrl));
    return `${url.pathname}${url.search}`;
  } catch {
    return null;
  }
}

/** One check per failed series: take() is true once, until reset(). note()
 *  keeps what the check brought, and unanswered() says for the rest of the
 *  series whether the server left the question open: no answer at all, or a
 *  503 whose body is not DeckTerm's JSON (a proxy that writes its own page
 *  for a 503 hides the reason). */
function createRefusalCheckGate() {
  let asked = false;
  let open = false;
  return {
    take() {
      if (asked) return false;
      asked = true;
      return true;
    },
    note({ status, payload } = {}) {
      const code = Number(status) || 0;
      open = code === 0 || (code === 503 && !payload);
    },
    unanswered() {
      return open;
    },
    reset() {
      asked = false;
      open = false;
    },
  };
}

// The check's time limit. It covers the request and reading its body, so a
// connection that stays open without an answer cannot hold up the older
// probes: at the limit the check counts as no answer (status 0, "retry").
const REFUSAL_CHECK_TIMEOUT_MS = 5000;

/** Ask the server why the socket at `wsUrl` was refused. Resolves
 *  { status, payload }: status 0 and payload null when there was no answer,
 *  also when none came within REFUSAL_CHECK_TIMEOUT_MS (the request is then
 *  aborted). `setTimer` / `clearTimer` are for tests. */
async function askWhyRefused(
  fetchImpl,
  wsUrl,
  {
    timeoutMs = REFUSAL_CHECK_TIMEOUT_MS,
    setTimer = setTimeout,
    clearTimer = clearTimeout,
  } = {},
) {
  const noAnswer = { status: 0, payload: null };
  const target = refusalCheckUrl(wsUrl);
  if (!target || typeof fetchImpl !== "function") return noAnswer;
  const controller =
    typeof AbortController === "function" ? new AbortController() : null;
  let timer = null;
  const limit = new Promise((resolve) => {
    timer = setTimer(() => {
      try {
        controller?.abort();
      } catch {}
      resolve(noAnswer);
    }, timeoutMs);
  });
  const ask = (async () => {
    try {
      const res = await fetchImpl(target, {
        method: "POST",
        credentials: "same-origin",
        ...(controller ? { signal: controller.signal } : {}),
      });
      let payload = null;
      try {
        payload = await res.json();
      } catch {
        payload = null;
      }
      return { status: Number(res.status) || 0, payload };
    } catch {
      return noAnswer;
    }
  })();
  try {
    return await Promise.race([ask, limit]);
  } finally {
    clearTimer(timer);
  }
}

// What the check's answer means for the reconnect loop:
//   "signin"  - 401 in company sign-in mode: stop, show "Sign in again".
//   "refused" - a 403 with a reason (another person's session, a session
//               that is not yours, a turned-off account, an identity
//               conflict), or a 401 outside company sign-in: permanent,
//               stop and show the reason.
//   "blocked" - bootstrap_required: no owner yet (the setup overlay).
//   "gone"    - 404: the terminal is not there any more.
//   "waiting" - 503 with the reason session_unavailable: the session still
//               runs, but the server cannot open it right now. Wait for it
//               (planWaitingTry).
//   "retry"   - no answer, 200 (the server would accept it now), a server
//               error or a 403 without a reason: today's reconnecting.
function classifyRefusalCheck({ status, payload, companySignIn }) {
  const code = Number(status) || 0;
  if (code === 401) return companySignIn ? "signin" : "refused";
  if (code === 404) return "gone";
  const reason =
    payload && typeof payload === "object" && typeof payload.reason === "string"
      ? payload.reason
      : "";
  if (code === 503 && reason === "session_unavailable") return "waiting";
  if (code === 403) {
    if (reason === "bootstrap_required") return "blocked";
    return reason ? "refused" : "retry";
  }
  return "retry";
}

// Waiting for a session that runs but cannot be opened right now: one try
// every 30 seconds for up to an hour. Each try asks the server again, so the
// terminal opens as soon as it can, and only a 404 says that it is gone.
// While the server says that it is still bringing the session back
// (`restoring` in its answer), the tries of the first 6 seconds, at most two,
// come after 3 seconds.
const WAITING_TRY_DELAY_MS = 30_000;
const WAITING_SOON_DELAY_MS = 3000;
const WAITING_SOON_WINDOW_MS = 2 * WAITING_SOON_DELAY_MS;
const WAITING_WINDOW_MS = 60 * 60_000;

/** The step after a failed try that ended in "waiting". `waitingSince` is
 *  when the wait began (null: now), `retryCount` the count with this try in
 *  it. The try is taken off the count again, so a wait of any length leaves
 *  the ten tries of a real outage untouched. After the hour it gives up like
 *  a series whose tries are used up ("Connection lost" with Retry). */
function planWaitingTry({
  waitingSince,
  now,
  retryCount,
  maxRetries,
  restoring = false,
}) {
  const since = waitingSince ?? now;
  if (now - since >= WAITING_WINDOW_MS) {
    return {
      giveUp: true,
      delay: null,
      waitingSince: null,
      retryCount: maxRetries,
    };
  }
  return {
    giveUp: false,
    delay:
      restoring && now - since < WAITING_SOON_WINDOW_MS
        ? WAITING_SOON_DELAY_MS
        : WAITING_TRY_DELAY_MS,
    waitingSince: since,
    retryCount: Math.max(0, retryCount - 1),
  };
}

// The page asks the server why from the third failed try of a series on.
const ASK_FROM_TRY = 3;

/** The number of failed tries a manual Retry starts from: none, but while the
 *  page waits for a session the next failed try asks the server at once. */
function retryStartCount({ waiting = false } = {}) {
  return waiting ? ASK_FROM_TRY - 1 : 0;
}

/** The overlay's sentence while the page waits for a session. */
function formatWaitingForSession({ secondsLeft } = {}) {
  const next =
    Number.isFinite(secondsLeft) && secondsLeft > 0
      ? `in ${secondsLeft} s`
      : "now";
  return `This session is still running, but DeckTerm cannot open it right now. Trying again ${next}.`;
}

/** The overlay's sentence for a terminal that has ended: why, when the server
 *  said so (`reason`: the type of its frame). */
function endedOverlayMessage(ended) {
  if (ended?.reason === "idle_timeout") {
    return "This session was ended because nothing happened in it for a long time.";
  }
  return "Terminal no longer exists";
}

/** The overlay's sentence for a refused connection: refusalText's (web/
 *  access-denied.js) with the terminal scope, or one plain line without it. */
function refusedOverlayMessage({ status, payload }, refusalText) {
  if (typeof refusalText === "function") {
    return refusalText(payload, { status, scope: "terminal" });
  }
  return "The server refused this terminal's connection.";
}

// Coming back after a network drop (phone walk 2026-12-11, finding 5): when
// the browser reports it is online again, or the page becomes visible again,
// what one terminal's socket does:
//   "now"   - it waits for its next try: it tries now. The retry counter
//             goes on counting this series, so the backoff and the limit of
//             tries stay as they are.
//   "again" - it has given up (every try of the series failed): it starts a
//             new series, as the overlay's Retry does.
//   "none"  - anything else: a try is under way or it is connected; it was
//             closed on purpose (the person closed it, the session ended,
//             the sign-in ended, the server refused it or another device
//             took it over), and those never reconnect by themselves; or
//             the person turned automatic reconnect off.
function reconnectNowDecision({
  closedOnPurpose,
  behavior,
  socketClosed,
  waitingForTry,
  retryCount,
  maxRetries,
}) {
  if (closedOnPurpose) return "none";
  if ((behavior || "auto") !== "auto") return "none";
  if (!socketClosed) return "none";
  if (waitingForTry) return "now";
  if (retryCount >= maxRetries) return "again";
  return "none";
}

// The reconnecting chip on a terminal's tile (look slice 15, design 5.2 row
// "Reconnecting"): while the socket reconnects the chip names the attempt
// ("Reconnecting · attempt 3 of 10"), and `fade` flips between "a" and "b"
// on every later try, so the stylesheet fades the words in once per try (the
// first try has no fade: the chip itself appears then). `previous` is what
// the chip showed before this status change, or null. Only for showing: it
// never decides when or how often the socket reconnects.
//   - not reconnecting (connected, failed, closed...): no chip state;
//   - reconnecting without an attempt number (the replay after a new socket
//     opened): the chip keeps what it showed.
function nextReconnectChip(previous, { status, attempt, maxRetries } = {}) {
  if (status !== "reconnecting") return null;
  if (!Number.isInteger(attempt) || attempt < 1) return previous || null;
  const label =
    Number.isInteger(maxRetries) && maxRetries > 0
      ? `Reconnecting · attempt ${attempt} of ${maxRetries}`
      : `Reconnecting · attempt ${attempt}`;
  const fade = previous ? (previous.fade === "a" ? "b" : "a") : "";
  return { attempt, maxRetries: maxRetries ?? null, label, fade };
}

const ReconnectClassify = {
  ASK_FROM_TRY,
  OUTPUT_OVERFLOW_CLOSE_CODE,
  REFUSAL_CHECK_TIMEOUT_MS,
  askWhyRefused,
  classifyRefusalCheck,
  classifyReconnectFailure,
  classifySocketClose,
  createRefusalCheckGate,
  endedOverlayMessage,
  formatReconnectAttempt,
  formatWaitingForSession,
  isAccountOffClose,
  isServerRestartClose,
  nextReconnectChip,
  planWaitingTry,
  reconnectNowDecision,
  reconnectSecondsLeft,
  refusalCheckUrl,
  refusedOverlayMessage,
  restartReconnectDelay,
  retryStartCount,
  SERVER_RESTART_CLOSE_CODE,
};

if (typeof window !== "undefined") {
  window.ReconnectClassify = ReconnectClassify;
}

if (typeof module !== "undefined" && module.exports) {
  module.exports = ReconnectClassify;
}
