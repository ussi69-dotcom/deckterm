// Session-list refresh timing (speed R3, audit row R3).
//
// The page keeps its session list fresh with GET /api/terminals (and
// /api/operators next to it): agent badges, attention, the live folder of
// each terminal, the "sessions available" count. Every request costs the
// server tmux and git work for every live session of the person, so this
// module decides WHEN the page asks:
//
// 1. The server's change signal. The page's terminal sockets are opened with
//    agents=1, and the server then sends them a content-free
//    {type:"agents_changed"} frame when something in the list changed: an
//    agent's screen status, a session of this person opened or closed (also
//    on another device), a notification escape that raised attention. The
//    server sends at most one per half second per person. On it the page
//    refreshes at once, visible or hidden (a hidden page still shows system
//    notifications). A signal that arrives while a refresh is in flight gets
//    one more refresh after it, because that refresh may have been answered
//    before the change.
// 2. Output, on a visible page only. Output can change what only the list
//    shows (the folder after "cd", a port a server printed). The first burst
//    after a quiet spell refreshes OUTPUT_REFRESH_DELAY_MS later, as before;
//    while output keeps coming, at most one refresh per
//    OUTPUT_REFRESH_MIN_GAP_MS. A hidden page never refreshes for output.
//    Output that answers a line the person just submitted (Enter, Ctrl-C,
//    Ctrl-D, Ctrl-Z within SUBMIT_ANSWER_WINDOW_MS) is the exception: it is
//    what changes the list (the folder after "cd", a port a just-started
//    server printed, a command that now runs). For it the page refreshes as
//    soon as the output has been quiet for OUTPUT_REFRESH_DELAY_MS, at the
//    latest INTERACTIVE_MAX_WAIT_MS after the answer began, and keeps
//    INTERACTIVE_MIN_GAP_MS from the last refresh. Typing alone (its echo)
//    stays under the 5 s rule. The server samples a tmux session's state
//    (folder, running command) at most every 2 s, so the first answer can
//    still be the old one: every submitted line also gets one refresh
//    SUBMIT_FOLLOW_UP_MS after it (rapid submits share one).
// 3. A fallback poll, for what no signal covers (sessions outside DeckTerm
//    in the Agents panel, a server or proxy that drops the frames): when no
//    refresh of any kind started for fallbackIntervalMs():
//      - visible page with an open terminal socket: FALLBACK_POLL_MS (15 s);
//      - visible page without one (no socket, so no signal): NO_SIGNAL_POLL_MS
//        (5 s, the old rate);
//      - hidden page: HIDDEN_POLL_MS (30 s, the old hidden rate).
//    A page that becomes visible refreshes once at once.
//
// The pure scheduler takes its clock and timers as arguments so Bun tests
// drive it without a browser.

const OUTPUT_REFRESH_DELAY_MS = 150;
const OUTPUT_REFRESH_MIN_GAP_MS = 5_000;
// Output within this long after a submitted line counts as its answer.
const SUBMIT_ANSWER_WINDOW_MS = 3_000;
const INTERACTIVE_MIN_GAP_MS = 1_000;
const INTERACTIVE_MAX_WAIT_MS = 1_000;
// One more look after a submitted line, past the server's 2 s sampling.
const SUBMIT_FOLLOW_UP_MS = 2_500;
const FALLBACK_POLL_MS = 15_000;
const NO_SIGNAL_POLL_MS = 5_000;
const HIDDEN_POLL_MS = 30_000;
// How often the fallback checks whether a refresh is due (no request).
const FALLBACK_TICK_MS = 1_000;

// Input that submits a line or interrupts a program: Enter, a line feed,
// Ctrl-C, Ctrl-D, Ctrl-Z. Plain typing and cursor keys are not.
function isSubmittingInput(data) {
  return typeof data === "string" && /[\r\n\x03\x04\x1a]/.test(data);
}

function defaultTimers() {
  return {
    setTimeout: (fn, ms) => setTimeout(fn, ms),
    clearTimeout: (id) => clearTimeout(id),
    setInterval: (fn, ms) => setInterval(fn, ms),
    clearInterval: (id) => clearInterval(id),
  };
}

/**
 * refresh(): start a refresh now (the caller ignores a second start while one
 * is in flight). isRefreshing(): one is in flight. lastRefreshAt(): when the
 * last refresh of any cause started (ms). isHidden(): the page is hidden.
 * hasSignalChannel(): at least one terminal socket is open.
 * The caller reports the end of every refresh with refreshDone().
 */
function createTelemetryRefreshScheduler({
  refresh,
  isRefreshing = () => false,
  lastRefreshAt = () => 0,
  isHidden = () => false,
  hasSignalChannel = () => false,
  now = () => Date.now(),
  timers = defaultTimers(),
} = {}) {
  let outputTimer = null;
  let ticker = null;
  let signalDuringRefresh = false;
  // When the person last submitted a line, and when the answer's pending
  // refresh began to wait (null: no answer refresh is waiting).
  let submittedAt = null;
  let answerWaitSince = null;
  let followUpTimer = null;

  function cancelFollowUp() {
    if (followUpTimer !== null) timers.clearTimeout(followUpTimer);
    followUpTimer = null;
  }

  function cancelOutputTimer() {
    if (outputTimer !== null) timers.clearTimeout(outputTimer);
    outputTimer = null;
    answerWaitSince = null;
  }

  function scheduleOutputRefresh(wait) {
    outputTimer = timers.setTimeout(() => {
      outputTimer = null;
      answerWaitSince = null;
      if (!isHidden()) refresh();
    }, wait);
  }

  function fallbackIntervalMs() {
    if (isHidden()) return HIDDEN_POLL_MS;
    return hasSignalChannel() ? FALLBACK_POLL_MS : NO_SIGNAL_POLL_MS;
  }

  function tick() {
    if (isRefreshing()) return;
    if (now() - (lastRefreshAt() || 0) >= fallbackIntervalMs()) refresh();
  }

  return {
    fallbackIntervalMs,
    tick,
    start() {
      if (ticker !== null) timers.clearInterval(ticker);
      ticker = timers.setInterval(tick, FALLBACK_TICK_MS);
    },
    stop() {
      if (ticker !== null) timers.clearInterval(ticker);
      ticker = null;
      cancelOutputTimer();
      cancelFollowUp();
    },
    onSubmit() {
      submittedAt = now();
      cancelFollowUp();
      followUpTimer = timers.setTimeout(() => {
        followUpTimer = null;
        if (!isHidden()) refresh();
      }, SUBMIT_FOLLOW_UP_MS);
    },
    onOutput() {
      if (isHidden()) return;
      const at = now();
      if (
        submittedAt !== null &&
        at - submittedAt <= SUBMIT_ANSWER_WINDOW_MS
      ) {
        // The answer to a submitted line: wait until it is quiet (every
        // chunk restarts the wait), but not past the latest moment, and not
        // before the gap from the last refresh has passed.
        const since = answerWaitSince ?? at;
        cancelOutputTimer();
        answerWaitSince = since;
        const quietAt = at + OUTPUT_REFRESH_DELAY_MS;
        const latest = since + INTERACTIVE_MAX_WAIT_MS;
        const earliest = (lastRefreshAt() || 0) + INTERACTIVE_MIN_GAP_MS;
        scheduleOutputRefresh(
          Math.max(Math.min(quietAt, latest), earliest) - at,
        );
        return;
      }
      if (outputTimer !== null) return;
      const sinceLast = at - (lastRefreshAt() || 0);
      scheduleOutputRefresh(
        Math.max(OUTPUT_REFRESH_DELAY_MS, OUTPUT_REFRESH_MIN_GAP_MS - sinceLast),
      );
    },
    onSignal() {
      cancelOutputTimer();
      if (isRefreshing()) {
        signalDuringRefresh = true;
        return;
      }
      refresh();
    },
    onVisibilityChange() {
      if (isHidden()) {
        cancelOutputTimer();
        return;
      }
      refresh();
    },
    refreshDone() {
      if (!signalDuringRefresh) return;
      signalDuringRefresh = false;
      refresh();
    },
    hasPendingOutputRefresh: () => outputTimer !== null,
  };
}

/**
 * Applies one poll's rows to the page's terminals and redraws once.
 * applyRow(terminal, id, row) updates one terminal without redrawing;
 * render() redraws the tabs once, after all rows.
 */
function applyTelemetryRows({ terminals, rows, applyRow, render }) {
  const byId = new Map();
  for (const row of Array.isArray(rows) ? rows : []) {
    if (row?.id) byId.set(row.id, row);
  }
  let applied = 0;
  terminals.forEach((terminal, id) => {
    const row = byId.get(id);
    if (!row) return;
    applyRow(terminal, id, row);
    applied += 1;
  });
  render();
  return applied;
}

const TelemetryRefresh = {
  OUTPUT_REFRESH_DELAY_MS,
  OUTPUT_REFRESH_MIN_GAP_MS,
  FALLBACK_POLL_MS,
  NO_SIGNAL_POLL_MS,
  HIDDEN_POLL_MS,
  FALLBACK_TICK_MS,
  SUBMIT_ANSWER_WINDOW_MS,
  INTERACTIVE_MIN_GAP_MS,
  INTERACTIVE_MAX_WAIT_MS,
  SUBMIT_FOLLOW_UP_MS,
  isSubmittingInput,
  createTelemetryRefreshScheduler,
  applyTelemetryRows,
};

if (typeof window !== "undefined") {
  window.TelemetryRefresh = TelemetryRefresh;
}

if (typeof module !== "undefined" && module.exports) {
  module.exports = TelemetryRefresh;
}
