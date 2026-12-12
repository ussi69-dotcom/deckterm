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
const FALLBACK_POLL_MS = 15_000;
const NO_SIGNAL_POLL_MS = 5_000;
const HIDDEN_POLL_MS = 30_000;
// How often the fallback checks whether a refresh is due (no request).
const FALLBACK_TICK_MS = 1_000;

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

  function cancelOutputTimer() {
    if (outputTimer !== null) timers.clearTimeout(outputTimer);
    outputTimer = null;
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
    },
    onOutput() {
      if (isHidden() || outputTimer !== null) return;
      const sinceLast = now() - (lastRefreshAt() || 0);
      const wait = Math.max(
        OUTPUT_REFRESH_DELAY_MS,
        OUTPUT_REFRESH_MIN_GAP_MS - sinceLast,
      );
      outputTimer = timers.setTimeout(() => {
        outputTimer = null;
        if (!isHidden()) refresh();
      }, wait);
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
  createTelemetryRefreshScheduler,
  applyTelemetryRows,
};

if (typeof window !== "undefined") {
  window.TelemetryRefresh = TelemetryRefresh;
}

if (typeof module !== "undefined" && module.exports) {
  module.exports = TelemetryRefresh;
}
