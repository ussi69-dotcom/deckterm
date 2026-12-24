// The Monitor: what the cards and the server do now and did in the last
// minutes, hours and days, drawn into one container element
// (design: docs/plans/2026-12-22-host-monitor-view-design.md). It knows
// nothing of the window or sheet around it. The texts, limits and keys come
// from web/host-monitor-data.js, the charts from web/host-chart.js.
//
// While it is open and the page visible it asks for the summary every sample
// interval and for history as often as the range has new points. The server
// answers from what it recorded; nothing here causes a query of the cards.
// With the history it asks which runs held the cards (design:
// docs/plans/2026-12-22-host-monitor-runs-design.md). The engines' own figures
// come with these answers (design:
// docs/plans/2026-12-22-host-monitor-engines-design.md), and so do the disks and
// the network (docs/plans/2026-12-23-host-monitor-disks-design.md) and who uses the
// server (docs/plans/2026-12-23-host-monitor-groups-design.md). What needs a look is
// in the summary; what happened in the range is asked for with the history
// (docs/plans/2026-12-23-host-monitor-watch-design.md). The server's health is in the
// summary too, and its lines in the history. The energy of the
// range is asked for by itself (docs/plans/2026-12-23-host-monitor-energy-design.md).
// The runs of one configuration are compared with what the runs' answer says
// (docs/plans/2026-12-23-host-monitor-compare-design.md): nothing more is asked for.
//
// A line on top and six tabs (docs/plans/2026-12-24-host-monitor-tabs-design.md): every
// part is built once and stands on the panel of its tab, and the panels of the other tabs
// are hidden. Beside the summary only what the shown tab needs is asked for. Which tabs
// there are, where a part lives and the words of the line and of the first tab come from
// web/host-monitor-tabs.js and web/host-monitor-overview.js.
//
// The code of the parts is in files of its own beside this one, host-monitor-view-<part>.js:
// the element helpers (dom), the chart panels (charts) and one for each tab. This one has what
// they share: the state, the requests and their timers, the line, the tabs and the controls.
// Each part is a function that is given two objects and returns its functions: view, which has
// everything that changes and every function that another file calls, and kit, which has what
// never changes. They are joined when the view is made (createHostMonitorView).

// Wrapped so its helpers never leak into (or clash with) the other classic
// <script> globals; the public surface is the exported object below.
(function () {
  // Until the first summary says how often the server samples.
  const DEFAULT_INTERVAL_MS = 5000;
  // The runs change with the lists of holders, which are read about this often.
  const RUNS_EVERY_MS = 15_000;
  // The events come with the runs' lists and with every sample.
  const EVENTS_EVERY_MS = 15_000;
  // The energy of a range with bars, and any that could not be read.
  const ENERGY_EVERY_MS = 30_000;
  // For this long after an answer its open runs are taken to go on. Later
  // nobody knows, and the page must not say that they do.
  const RUNS_HOLD_MS = 45_000;
  // A timer that fires a little early must not cost a whole interval.
  const TIMER_SLACK_MS = 200;
  // How many earlier runs the table shows, and how many each press adds.
  const RUN_ROWS = 10;
  const EVENT_ROWS = 10;
  // The tabs with something that follows the choice of cards: the lanes of the band, the
  // charts and tiles, and the energy.
  const MODE_TABS = ["measuring", "cards", "server"];
  // The room left beside a row or a part that is scrolled to; for a part it is the
  // style sheet's scroll-margin.
  const REVEAL_MARGIN_PX = 12;
  // How long the panel a toolbar figure led to stays outlined.
  const CALLED_MS = 1600;

  const REFUSED_TEXT = "The Monitor is not available for this sign-in.";
  const OFF_TEXT = "The host monitor is off on this server.";
  const CONFIRM_TEXT =
    "This pauses GPU readings for everyone and leaves a gap in the history. The server's own figures go on.";
  const RESUME_TEXT = "This starts the GPU readings again for everyone.";
  // As a character of the text, not as a picture.
  const WARNING_SIGN = "\u26A0\uFE0E";
  // What the question adds, by what runs on the cards now.
  const CARDS_TEXT = {
    running: "Something is running on the cards now. Switching the reader changes the conditions inside a running job.",
    unknown:
      "It is not known whether something is running on the cards. If a job is running, switching the reader changes the conditions inside it.",
    free: "",
  };
  const RUNS_SENTENCE =
    "From the list of holders, read every few seconds: times are that exact, and a very short run can be missing.";
  const NO_ANSWER_TEXT = "The switch got no answer from the server. Try again.";

  // What a card and all cards together report while nothing reads them.
  const NO_FIGURES = { utilPercent: null, memoryUsedBytes: null, powerW: null, tempC: null, tempLimitC: null };
  const NO_TOTALS = {
    utilPercent: null,
    busyCount: null,
    memoryUsedBytes: null,
    memoryTotalBytes: null,
    powerW: null,
    powerLimitW: null,
    hottestC: null,
    hottestIndex: null,
  };

  // The columns that are there only when there are such figures.
  const USAGE_PARTS = ["busy", "energy", "power", "hottest", "covered"];

  // A summary as the server gives it once the reader has stopped: names,
  // capacities and power limits stay, and so do the server's own figures.
  // Who holds the cards and what their engines do is not known then; a server
  // that never said stays so.
  function withoutReadings(summary) {
    return {
      ...summary,
      atMs: null,
      gpus: (summary.gpus || []).map((gpu) => ({ ...gpu, ...NO_FIGURES })),
      totals: { ...summary.totals, ...NO_TOTALS },
      holders: summary.holders === undefined ? undefined : null,
      engines: summary.engines === undefined ? undefined : null,
    };
  }

  function resolveData() {
    if (typeof window !== "undefined" && window.HostMonitorData) return window.HostMonitorData;
    return typeof require !== "undefined" ? require("./host-monitor-data") : null;
  }

  function resolveTabs() {
    if (typeof window !== "undefined" && window.HostMonitorTabs) return window.HostMonitorTabs;
    return typeof require !== "undefined" ? require("./host-monitor-tabs") : null;
  }

  function resolveOverview() {
    if (typeof window !== "undefined" && window.HostMonitorOverview) return window.HostMonitorOverview;
    return typeof require !== "undefined" ? require("./host-monitor-overview") : null;
  }

  // The files of the parts, in the order in which they are joined.
  const PARTS = {
    dom: () => require("./host-monitor-view-dom"),
    charts: () => require("./host-monitor-view-charts"),
    overview: () => require("./host-monitor-view-overview"),
    measuring: () => require("./host-monitor-view-measuring"),
    services: () => require("./host-monitor-view-services"),
    cards: () => require("./host-monitor-view-cards"),
    server: () => require("./host-monitor-view-server"),
    events: () => require("./host-monitor-view-events"),
  };

  function resolvePart(name) {
    if (typeof window !== "undefined" && window.HostMonitorViewParts?.[name]) return window.HostMonitorViewParts[name];
    return typeof require !== "undefined" ? PARTS[name]() : null;
  }

  function drawIcons(root) {
    if (typeof window !== "undefined") window.lucide?.createIcons?.({ root });
  }

  // One request at a time, which may be several fetches that belong together.
  // drop() gives it up: its answer is never delivered. send() resolves with
  // { ok, status, body } per fetch (status 0: no answer), or null when dropped.
  function createRequest() {
    let current = null;

    function drop() {
      current?.controller?.abort();
      current = null;
    }

    async function read(fetching) {
      try {
        const res = await fetching;
        const body = await res.json().catch(() => null);
        return { ok: res.ok, status: res.status, body };
      } catch {
        return { ok: false, status: 0, body: null };
      }
    }

    async function send(start) {
      drop();
      const own = { controller: typeof AbortController === "function" ? new AbortController() : null };
      current = own;
      const answers = await Promise.all(start(own.controller?.signal).map(read));
      if (current !== own) return null;
      current = null;
      return answers;
    }

    return { send, drop, busy: () => current !== null };
  }

  //   root: an empty element that gives the view its size;
  //   fetchSummary({ signal }), fetchHistory(keys, rangeS, { signal }),
  //   postQuiet(quiet): answers as fetch() gives them;
  //   fetchRuns(rangeS, { signal }): the same for the runs; without it, or when
  //   the server has no such route, the view shows nothing of them;
  //   fetchEvents(rangeS, { signal }): the same for what happened;
  //   fetchEnergy(edges, cards, { signal }): the same for the energy;
  //   onState(line): the state line changed ({ kind, text, demo, error };
  //   kind "ended": this person or this server has no Monitor).
  function createHostMonitorView({
    root,
    fetchSummary,
    fetchHistory,
    fetchRuns = null,
    fetchEvents = null,
    fetchEnergy = null,
    postQuiet,
    createChart = window.HostChart.createChart,
    setTimer = (fn, ms) => setTimeout(fn, ms),
    clearTimer = (id) => clearTimeout(id),
    now = Date.now,
    isHidden = () => false,
    onState,
  }) {
    const doc = root.ownerDocument;
    const data = resolveData();
    const tabs = resolveTabs();
    const { HEADINGS, overview } = resolveOverview();
    const summaryRequest = createRequest();
    const historyRequest = createRequest();
    const runsRequest = createRequest();
    const eventsRequest = createRequest();
    const energyRequest = createRequest();
    const quietRequest = createRequest();

    const view = {
      // The elements in the page; null while closed.
      ui: null,
      // The one line that is left when there is nothing to show for good.
      ended: null,
      // The shown tab. It stays the chosen one until the page is loaded anew.
      tab: "overview",
      // This server does not tell the runs; that stays so until the page is loaded anew.
      noRuns: fetchRuns === null,
      // The same for what happened.
      noEvents: fetchEvents === null,
      // And for the energy.
      noEnergy: fetchEnergy === null,
      pollTimer: null,
      // The pause the waiting timer was set with.
      pollEveryMs: null,
      calledTimer: null,
      runsTimer: null,
      eventsTimer: null,

      summary: undefined,
      missed: undefined,
      // Every card seen since opening, so one that disappears keeps its place:
      // index -> { gpu, atMs } of its last reading.
      seen: undefined,
      history: undefined,
      // What the history answers: its range (null: nothing yet) and its keys.
      historyRangeS: undefined,
      historyKeys: undefined,
      historyFailed: undefined,
      historyAskedAtMs: undefined,
      // The lines of who uses the server and of its health that the last request asked
      // for; null: one that will have them all is still to be sent.
      laterLinesAsked: undefined,
      // What was asked for and has no answer yet: { rangeS, keys }, with keys null while it
      // waits for the runs that name the engines; null: nothing is on its way.
      historyComing: undefined,
      // All of this for each tab with charts that was left: what it had is drawn when it is
      // shown again (keepHistory).
      keptHistories: undefined,
      // Counts the times the history was asked for: an older one that still waits
      // for the runs gives way.
      historyTurn: 0,
      // The newest answer about the runs, and the range it is for.
      runs: undefined,
      runsRangeS: undefined,
      // The range of the newest request when that failed, else null.
      runsFailedRangeS: undefined,
      runsAskedAtMs: undefined,
      runsAskedRangeS: undefined,
      // When the newest answer came, and the timer for the moment it gets old.
      runsAnsweredAtMs: undefined,
      // The same of the events.
      events: undefined,
      eventsRangeS: undefined,
      eventsFailedRangeS: undefined,
      eventsAskedAtMs: undefined,
      eventsAskedRangeS: undefined,
      eventsAnsweredAtMs: undefined,
      // The newest answer about the energy as the panel shows it (null: none), and the
      // range it is for; whether the newest request failed; when and what was asked.
      energyShown: undefined,
      energyRangeS: undefined,
      energyFailed: undefined,
      energyAskedAtMs: undefined,
      energyAsked: undefined,
      // The list of events: whether it is open, and how many rows it has.
      eventsOpen: undefined,
      eventRowsShown: undefined,
      // The summaries so far; the one since which each holder has been listed
      // without a break, by id; and how many there were when the newest answer
      // about the runs was asked for. A holder that came back is another run.
      summariesTaken: undefined,
      listedSince: undefined,
      runsAskedAfter: undefined,
      // Who held the cards when they were asked for.
      runsAskedOf: undefined,
      // The run under the pointer and the one with the focus, by key, or null.
      hoveredRun: undefined,
      focusedRun: undefined,
      // The segment that is the band's one stop for the Tab key: { index, key,
      // left, width } of its lane, its run and its place; null before the first.
      runStop: undefined,
      // Whether this server reads engines, as far as it has said.
      readsEngines: undefined,
      // The panels it has figures for beside the usual ones, and the filesystems of
      // the newest answer that names them: their lines stay while it cannot say.
      extras: undefined,
      volumes: undefined,
      // Which of data.GROUP_PANELS is shown, and the families the history has.
      groupChoice: undefined,
      families: undefined,
      // The panel a toolbar figure asked for before the first answer, which may
      // bring it and puts more above it; and where the view stood after that, with
      // or without a jump: elsewhere means that somebody has scrolled since.
      calledSeries: undefined,
      calledTop: undefined,
      // The list of earlier runs: whether it is open, and how many rows it has.
      earlierOpen: undefined,
      runRowsShown: undefined,
      // The comparison: whether it is open, the figure that was chosen (null: none yet),
      // and by their keys the configuration that is opened and those under the pointer
      // and with the focus.
      compareOpen: undefined,
      compareFigure: undefined,
      openedConfiguration: undefined,
      hoveredConfiguration: undefined,
      focusedConfiguration: undefined,
      mode: undefined,
      rangeS: undefined,
      highlighted: undefined,
      // The holder whose row is pointed at, by id, or null.
      pointedHolder: undefined,
      // The step under the shared cursor, or null.
      cursor: undefined,
      enlarged: undefined,
      shownState: undefined,
    };
    // The configuration that was chosen as the reference of a group, which is a model or
    // an axis of one: the group's key -> its own. Also kept until the page is loaded anew.
    const references = new Map();

    // What never changes and is there before any part is made. The element helpers are the
    // first part and go in here, because all the others take them from here.
    const kit = {
      root,
      fetchSummary,
      fetchHistory,
      fetchRuns,
      fetchEvents,
      fetchEnergy,
      postQuiet,
      createChart,
      setTimer,
      clearTimer,
      now,
      isHidden,
      onState,
      doc,
      data,
      tabs,
      HEADINGS,
      overview,
      summaryRequest,
      historyRequest,
      runsRequest,
      eventsRequest,
      energyRequest,
      quietRequest,
      references,
      RUN_ROWS,
      EVENT_ROWS,
      REVEAL_MARGIN_PX,
      WARNING_SIGN,
      RUNS_SENTENCE,
      NO_FIGURES,
      USAGE_PARTS,
      drawIcons,
    };
    Object.assign(kit, resolvePart("dom")(view, kit));
    Object.freeze(kit);
    const { element, button, option, icon, write, buildRadios, markRadio } = kit;

    // Puts functions on view, for the other files to call. Never over what is there: a piece
    // of the state, or a function of another file.
    function share(functions) {
      for (const [name, fn] of Object.entries(functions)) {
        if (name in view) throw new Error(`The Monitor's view already has "${name}"`);
        view[name] = fn;
      }
    }

    // A part only defines its functions here: what they call is on view before the first of
    // them is called.
    for (const name of Object.keys(PARTS)) {
      if (name !== "dom") share(resolvePart(name)(view, kit));
    }

    function noHistory() {
      view.history = null;
      view.historyRangeS = null;
      view.historyKeys = [];
      view.historyFailed = false;
      view.historyAskedAtMs = -Infinity;
      view.laterLinesAsked = null;
      view.historyComing = null;
    }

    function reset() {
      view.summary = null;
      view.missed = 0;
      view.seen = new Map();
      noHistory();
      view.keptHistories = new Map();
      view.runs = null;
      view.runsRangeS = null;
      view.runsFailedRangeS = null;
      view.runsAskedAtMs = -Infinity;
      view.runsAskedRangeS = null;
      view.runsAnsweredAtMs = -Infinity;
      view.events = null;
      view.eventsRangeS = null;
      view.eventsFailedRangeS = null;
      view.eventsAskedAtMs = -Infinity;
      view.eventsAskedRangeS = null;
      view.eventsAnsweredAtMs = -Infinity;
      view.energyShown = null;
      view.energyRangeS = null;
      view.energyFailed = false;
      view.energyAskedAtMs = -Infinity;
      view.energyAsked = null;
      view.eventsOpen = true;
      view.eventRowsShown = EVENT_ROWS;
      view.summariesTaken = 0;
      view.listedSince = new Map();
      view.runsAskedAfter = 0;
      view.runsAskedOf = "";
      view.hoveredRun = null;
      view.focusedRun = null;
      view.runStop = null;
      view.readsEngines = false;
      view.extras = [];
      view.volumes = [];
      view.groupChoice = "processors";
      view.families = [];
      view.calledSeries = null;
      view.calledTop = null;
      view.earlierOpen = false;
      view.runRowsShown = RUN_ROWS;
      view.compareOpen = false;
      view.compareFigure = null;
      view.openedConfiguration = null;
      view.hoveredConfiguration = null;
      view.focusedConfiguration = null;
      view.mode = "cards";
      view.rangeS = data.RANGES.find((range) => range.initial).seconds;
      view.highlighted = null;
      view.pointedHolder = null;
      view.cursor = null;
      view.enlarged = null;
      view.shownState = "";
    }

    // ------------------------------------------------------------ requests

    const intervalMs = () => view.summary?.intervalMs || DEFAULT_INTERVAL_MS;
    const cards = () => [...view.seen.keys()].sort((a, b) => a - b);
    const groupsPanel = () => data.GROUP_PANELS[view.groupChoice];
    // The tabs there are now, what the shown one asks for, and whether a part is on it.
    const offered = () => tabs.tabsFor(view.summary, { tellsRuns: !view.noRuns });
    const asks = () => tabs.asksOf(view.tab);
    const isHere = (series) => tabs.tabOf(series) === view.tab;
    const panelsHere = () => [...view.ui.panels.values()].filter(({ panel }) => isHere(panel.series));
    const keysNow = () =>
      data.keysFor({
        mode: view.mode,
        cards: cards(),
        ports: view.readsEngines ? data.enginePorts(view.summary, view.runs) : null,
        extras: view.extras,
        volumes: view.volumes,
        groups: view.summary?.groups ? { panel: groupsPanel(), families: view.families } : null,
      });
    // Those of the shown tab's panels: only they are asked for.
    const keysHere = () => Object.entries(keysNow()).flatMap(([series, keys]) => (isHere(series) ? keys : []));
    // The lines that a later summary may bring.
    const laterLines = () => {
      const keys = keysNow();
      return [groupsPanel(), ...data.HEALTH_PANELS].flatMap(({ series }) => (isHere(series) && keys[series]) || []);
    };
    // Is there one that the last request did not have?
    const newLaterLines = () => view.laterLinesAsked !== null && laterLines().some((key) => !view.laterLinesAsked.includes(key));
    const refused = (answers) => answers.some(({ status }) => status === 401 || status === 403);

    async function askSummary() {
      const answers = await summaryRequest.send((signal) => [fetchSummary({ signal })]);
      if (!answers || !view.ui) return;
      if (refused(answers)) return finish(REFUSED_TEXT);
      const [{ ok, body }] = answers;
      if (ok && body?.enabled === false) return finish(OFF_TEXT);
      if (!ok || body?.enabled !== true) {
        view.missed += 1;
        drawReading();
        return;
      }
      view.missed = 0;
      const first = view.summary === null;
      const newCards = takeSummary(body);
      // The first pause was planned before the server had said its interval.
      if (intervalMs() !== view.pollEveryMs) arm();
      if (first || newCards || newLaterLines()) void askHistory();
    }

    // Says whether it names a card that was not known before.
    function takeSummary(next) {
      // Who scrolled on meanwhile stays there.
      if (view.calledTop !== null && view.ui.view.scrollTop !== view.calledTop) view.calledSeries = null;
      view.summary = next;
      view.summariesTaken += 1;
      noteHolders();
      const before = view.seen.size;
      for (const gpu of next.gpus || []) {
        const { live } = data.tiles({ gpus: [gpu] })[0];
        if (live) view.seen.set(gpu.index, { gpu, atMs: next.atMs });
        else view.seen.set(gpu.index, { gpu, atMs: view.seen.get(gpu.index)?.atMs ?? null });
      }
      offerTabs();
      // Somebody else switched it: the question has no object any more.
      if (Boolean(next.quiet) === view.ui.askedQuiet) view.ui.confirm.hidden = true;
      view.readsEngines = data.readsEngines(next, view.readsEngines);
      view.extras = data.extraPanels(next);
      view.volumes = next.volumes?.list ?? view.volumes;
      view.placePanel(data.ENGINE_PANEL, view.readsEngines, view.ui.enginePanels);
      for (const panel of data.EXTRA_PANELS) view.placePanel(panel, view.extras.includes(panel), view.ui.extraPanels, "host.load");
      view.families = next.groups?.recorded.map(({ family }) => family) ?? view.families;
      view.placePanel(groupsPanel(), Boolean(next.groups), view.ui.server, "host.load", view.buildGroups);
      view.placeHealth(Boolean(next.health));
      if (view.seen.size !== before) drawModes();
      drawReading();
      view.drawHistory();
      if (runsBehind()) void askRuns();
      if (eventsBehind()) void askEvents();
      if (view.calledSeries !== null) focusSeries(view.calledSeries);
      return view.seen.size !== before;
    }

    // null: it is not known who holds the cards, which is not nobody.
    const holderIds = () =>
      tabs.knowsHolders(view.summary, { missedPolls: view.missed }) ? (view.summary.holders?.list ?? []).map(({ id }) => id).sort().join() : null;

    // A list that is not known lists nobody.
    function noteHolders() {
      const list = view.summary.holders?.list ?? [];
      view.listedSince = new Map(list.map(({ id }) => [id, view.listedSince.get(id) ?? view.summariesTaken]));
    }

    // The first tab tells of the present: when somebody came or went, or it is not known
    // any more or known again, a long range does not wait for its next turn.
    function runsBehind() {
      return view.tab === "overview" && view.runsAskedRangeS !== null && view.runsAskedOf !== holderIds() && runsDue();
    }

    // The list must not say "still" of what is over: it is asked again at once.
    function eventsBehind() {
      if (view.noEvents || !asks().events || eventsRequest.busy()) return false;
      return view.eventsRangeS === view.rangeS && data.eventsBehind(view.events, view.summary);
    }

    // Asks for what the shown tab has over the range: a tab without charts keeps the
    // same pace, and asks for the rest only.
    async function askHistory() {
      view.historyTurn += 1;
      const turn = view.historyTurn;
      if (isHidden()) {
        view.historyAskedAtMs = -Infinity;
        return;
      }
      view.historyAskedAtMs = now();
      view.laterLinesAsked = null;
      if (eventsDue()) void askEvents();
      if (energyDue()) void askEnergy();
      const askingRuns = runsDue() ? askRuns() : null;
      if (!asks().history) {
        view.drawWaiting();
        return;
      }
      // The runs of a new range name the engines that are gone by now: with
      // them known first, one request brings the lines of all.
      if (askingRuns && namesEngines() && view.runsRangeS !== view.rangeS) {
        historyRequest.drop();
        view.historyComing = { rangeS: view.rangeS, keys: null };
        view.drawWaiting();
        await askingRuns;
        if (!view.ui || turn !== view.historyTurn) return;
        view.historyComing = null;
        if (isHidden()) {
          view.historyAskedAtMs = -Infinity;
          return;
        }
      }
      const askedRangeS = view.rangeS;
      const askedKeys = keysHere();
      if (askedKeys.length === 0) {
        answerNothing();
        return;
      }
      view.laterLinesAsked = laterLines();
      view.historyComing = { rangeS: askedRangeS, keys: askedKeys };
      const asking = historyRequest.send((signal) =>
        data.chunk(askedKeys).map((keys) => fetchHistory(keys, askedRangeS, { signal })),
      );
      view.drawWaiting();
      const answers = await asking;
      if (!answers || !view.ui) return;
      view.historyComing = null;
      if (refused(answers)) return finish(REFUSED_TEXT);
      view.historyFailed = answers.some(({ ok, body }) => !ok || !Array.isArray(body?.t));
      if (view.historyFailed) {
        // Asked again with the next summary, whatever the range.
        view.historyAskedAtMs = -Infinity;
        if (view.history && view.historyRangeS !== askedRangeS) dropHistory();
        else view.drawWaiting();
        return;
      }
      const newRange = view.historyRangeS !== null && view.historyRangeS !== askedRangeS;
      view.history = data.mergeHistories(answers.map(({ body }) => body));
      view.historyRangeS = askedRangeS;
      view.historyKeys = askedKeys;
      if (newRange) {
        view.startAxes();
        // Two names for one motion: a change of the name starts it again.
        view.ui.view.dataset.fade = view.ui.view.dataset.fade === "a" ? "b" : "a";
      }
      view.drawHistory();
    }

    // For another range at once; for the same one not faster than it changes.
    function runsDue() {
      if (view.noRuns || !asks().runs || cards().length === 0) return false;
      if (view.runsAskedRangeS !== view.rangeS) return true;
      return !runsRequest.busy() && now() - view.runsAskedAtMs >= RUNS_EVERY_MS - TIMER_SLACK_MS;
    }

    async function askRuns() {
      const askedRangeS = view.rangeS;
      view.runsAskedAtMs = now();
      view.runsAskedRangeS = askedRangeS;
      const askedAfter = view.summariesTaken;
      view.runsAskedOf = holderIds();
      const answers = await runsRequest.send((signal) => [fetchRuns(askedRangeS, { signal })]);
      if (!answers || !view.ui) return;
      if (refused(answers)) return finish(REFUSED_TEXT);
      const [{ ok, status, body }] = answers;
      view.noRuns = status === 404;
      if (view.noRuns) offerTabs();
      const failed = !ok || !Array.isArray(body?.runs);
      view.runsFailedRangeS = failed ? askedRangeS : null;
      if (!failed) {
        view.runs = body;
        view.runsRangeS = askedRangeS;
        view.runsAnsweredAtMs = now();
        view.runsAskedAfter = askedAfter;
      }
      view.drawRuns();
      waitForOldRuns();
      if (namesEngines()) drawNamedLines();
    }

    // Does the shown tab have the lines of the engines that the runs name?
    const namesEngines = () => view.readsEngines && isHere(data.ENGINE_PANEL.series);

    // The runs can come behind the history, when the tab was chosen while they were on
    // their way: a line that nobody has asked for yet is asked for now, not with the next
    // turn of a long range.
    function drawNamedLines() {
      const keys = keysHere();
      const { rangeS: comingRangeS, keys: coming } = view.historyComing ?? {};
      if (comingRangeS === view.rangeS && (coming === null || keys.every((key) => coming.includes(key)))) return;
      if (view.runsRangeS === view.rangeS && !view.isAnswered(keys)) void askHistory();
      else view.drawHistory();
    }

    // By the same rules as the runs, also on a server without cards.
    function eventsDue() {
      if (view.noEvents || !asks().events) return false;
      if (view.eventsAskedRangeS !== view.rangeS) return true;
      return !eventsRequest.busy() && now() - view.eventsAskedAtMs >= EVENTS_EVERY_MS - TIMER_SLACK_MS;
    }

    async function askEvents() {
      const askedRangeS = view.rangeS;
      view.eventsAskedAtMs = now();
      view.eventsAskedRangeS = askedRangeS;
      const answers = await eventsRequest.send((signal) => [fetchEvents(askedRangeS, { signal })]);
      if (!answers || !view.ui) return;
      if (refused(answers)) return finish(REFUSED_TEXT);
      const [{ ok, status, body }] = answers;
      view.noEvents = status === 404;
      const failed = !ok || !Array.isArray(body?.concerns) || !Array.isArray(body?.happenings);
      view.eventsFailedRangeS = failed && !view.noEvents ? askedRangeS : null;
      if (!failed) {
        view.events = body;
        view.eventsRangeS = askedRangeS;
        view.eventsAnsweredAtMs = now();
      }
      view.drawEvents();
      waitForOldEvents();
    }

    // Each card is told only where the charts have a line of each too.
    const energyCards = () => (view.mode === "cards" ? cards() : []);
    const energyQuestion = () => `${view.rangeS}: ${energyCards()}`;

    // Only while its panel is in view: another question at once, the same one with
    // the points of a short range, and every 30 seconds for one with bars.
    function energyDue() {
      if (view.noEnergy || !asks().energy || view.summary === null || isHidden() || cards().length === 0 || view.enlarged !== null) return false;
      if (view.energyAsked !== energyQuestion()) return true;
      const hasBars = data.barSpan(view.rangeS) !== null;
      const { refreshMs } = data.tierFor(view.rangeS, intervalMs());
      const everyMs = hasBars ? ENERGY_EVERY_MS : view.energyFailed ? Math.min(ENERGY_EVERY_MS, refreshMs) : refreshMs;
      return !energyRequest.busy() && now() - view.energyAskedAtMs >= everyMs - TIMER_SLACK_MS;
    }

    async function askEnergy() {
      const askedRangeS = view.rangeS;
      const question = energyQuestion();
      if (question !== view.energyAsked) view.energyFailed = false;
      view.energyAsked = question;
      view.energyAskedAtMs = now();
      const edges = data.energyEdges(now() / 1000, askedRangeS);
      const answers = await energyRequest.send((signal) => [fetchEnergy(edges, energyCards(), { signal })]);
      // What was chosen meanwhile, on a hidden page, is asked for when it is due.
      if (!answers || !view.ui || question !== energyQuestion()) return;
      if (refused(answers)) return finish(REFUSED_TEXT);
      const [{ ok, status, body }] = answers;
      view.noEnergy = status === 404;
      if (view.noEnergy) {
        const focused = view.ui.energy.el.contains(doc.activeElement);
        drawPlaces();
        if (focused) focusRange();
        return;
      }
      view.energyFailed = !ok || !Array.isArray(body?.stretches);
      if (!view.energyFailed) {
        view.energyShown = data.energyPanel(body, { rangeS: askedRangeS });
        view.energyRangeS = askedRangeS;
      } else if (view.energyRangeS !== askedRangeS) {
        // Figures of another range must not stand under this one.
        view.energyShown = null;
        view.energyRangeS = null;
      }
      view.drawEnergy();
    }

    // As the runs' answer, and for the same time.
    const eventsHoldForMs = () => holdForMs(view.eventsAnsweredAtMs, view.eventsRangeS, view.eventsFailedRangeS !== null);

    function waitForOldEvents() {
      if (view.eventsTimer !== null) clearTimer(view.eventsTimer);
      view.eventsTimer = null;
      if (view.noEvents || view.events === null || eventsHoldForMs() < 0) return;
      view.eventsTimer = setTimer(() => {
        waitForOldEvents();
        view.drawEvents();
      }, eventsHoldForMs() + 1);
    }

    // How much longer what the newest answer says of the present holds (the runs
    // that are open in it, the concerns that hold), by the page's own clock: the history of a long range has no new step for up
    // to an hour. A range that is asked for less often than every 15 seconds
    // gets the difference on top, or a page that is well would call the time
    // between two regular requests unread; not once a request has failed.
    function holdForMs(answeredAtMs, answeredRangeS, failed) {
      const { refreshMs } = data.tierFor(answeredRangeS, intervalMs());
      const pause = failed ? 0 : Math.max(0, refreshMs - RUNS_EVERY_MS);
      return answeredAtMs + RUNS_HOLD_MS + pause - now();
    }

    const runsHoldForMs = () => holdForMs(view.runsAnsweredAtMs, view.runsRangeS, view.runsFailedRangeS !== null);

    // Draws the band once more when that time is over; asks for nothing.
    function waitForOldRuns() {
      if (view.runsTimer !== null) clearTimer(view.runsTimer);
      view.runsTimer = null;
      if (view.noRuns || view.runs === null || runsHoldForMs() < 0) return;
      view.runsTimer = setTimer(() => {
        waitForOldRuns();
        view.drawRuns();
      }, runsHoldForMs() + 1);
    }

    // The chosen range's two ends, without a line.
    function rangeEnds() {
      const nowS = now() / 1000;
      return { t: [nowS - view.rangeS, nowS], stepS: 0, series: [] };
    }

    // Before another tab is shown: this one keeps what it has. An answer that is still on
    // its way is given up, and asked for on the way back.
    function keepHistory() {
      const askedAtMs = view.historyComing === null ? view.historyAskedAtMs : -Infinity;
      historyRequest.drop();
      view.historyTurn += 1;
      if (asks().history) view.keptHistories.set(view.tab, {
        history: view.history,
        historyRangeS: view.historyRangeS,
        historyKeys: view.historyKeys,
        historyFailed: view.historyFailed,
        askedAtMs,
        laterLinesAsked: view.laterLinesAsked,
      });
      noHistory();
    }

    // What the shown tab had when it was left; a tab without charts has nothing.
    function takeHistory() {
      const kept = view.keptHistories.get(view.tab);
      if (!kept) return;
      ({
        history: view.history,
        historyRangeS: view.historyRangeS,
        historyKeys: view.historyKeys,
        historyFailed: view.historyFailed,
        askedAtMs: view.historyAskedAtMs,
        laterLinesAsked: view.laterLinesAsked,
      } = kept);
    }

    // Its charts have no line to ask for, which is an answer.
    function answerNothing() {
      historyRequest.drop();
      view.historyComing = null;
      view.historyFailed = false;
      view.historyKeys = [];
      view.history = { ...rangeEnds(), stepS: data.tierFor(view.rangeS, intervalMs()).stepS };
      view.historyRangeS = view.rangeS;
      view.drawHistory();
    }

    // The lines of another range must not stand under the one that is chosen
    // now: empty charts over its time take their place.
    function dropHistory() {
      view.history = rangeEnds();
      view.historyRangeS = null;
      view.startAxes();
      view.drawHistory();
    }

    // Half an interval of slack: a timer that fires a little early must not
    // cost the range a whole interval.
    function historyDue() {
      const { refreshMs } = data.tierFor(view.rangeS, intervalMs());
      return now() - view.historyAskedAtMs >= refreshMs - intervalMs() / 2;
    }

    function arm() {
      if (view.pollTimer !== null) clearTimer(view.pollTimer);
      view.pollEveryMs = intervalMs();
      view.pollTimer = setTimer(tick, view.pollEveryMs);
    }

    function tick() {
      arm();
      if (isHidden()) return;
      if (view.summary) drawState();
      if (!summaryRequest.busy()) void askSummary();
      if (view.summary && !historyRequest.busy() && historyDue()) void askHistory();
      if (energyDue()) void askEnergy();
      // The history of a long range is asked for too rarely to try again with it.
      if (view.runsFailedRangeS !== null && runsDue()) void askRuns();
      if (view.eventsFailedRangeS !== null && eventsDue()) void askEvents();
    }

    const mayQuiet = () => Boolean(view.summary?.mayQuiet) && view.summary.provider !== "none";

    async function setQuiet(quiet) {
      if (!mayQuiet()) return;
      view.ui.confirm.hidden = true;
      closeMenu();
      view.ui.error = "";
      const asking = quietRequest.send(() => [postQuiet(quiet)]);
      drawQuiet();
      drawState();
      const answers = await asking;
      if (!answers || !view.ui) return;
      if (refused(answers)) return finish(REFUSED_TEXT);
      const [{ ok, body }] = answers;
      if (!ok) view.ui.error = body?.error || NO_ANSWER_TEXT;
      // What the server says holds, not what was asked for. A summary that was
      // asked for before the switch may still tell the old state.
      if (typeof body?.quiet === "boolean") {
        const { quietState, quietSinceMs } = body;
        view.summary = { ...view.summary, quiet: body.quiet, quietState, quietSinceMs };
        // Only a confirmed stop: any other reader may still be reading.
        if (body.quiet && quietState === "on") view.summary = withoutReadings(view.summary);
        noteHolders();
        summaryRequest.drop();
        void askSummary();
      }
      drawReading();
      // The button gave the focus away while it was disabled.
      if (!doc.activeElement || doc.activeElement === doc.body) focusQuiet();
    }

    // ------------------------------------------------------------- elements

    function buildStatus() {
      const status = element("div", "status");
      const dot = element("span", "dot");
      dot.setAttribute("aria-hidden", "true");
      view.ui.stateText = element("span", "state-text");
      view.ui.demo = element("span", "demo", "Example data");
      view.ui.demo.hidden = true;
      view.ui.stateError = element("span", "state-error");
      view.ui.announcement = element("span", "announcement");
      view.ui.announcement.setAttribute("role", "status");
      status.append(dot, view.ui.stateText, view.ui.demo, view.ui.stateError, view.ui.announcement);
      return status;
    }

    function buildQuiet() {
      view.ui.quiet = element("div", "quiet");
      view.ui.quiet.hidden = true;
      view.ui.more = button("more", "", () => (view.ui.quiet.dataset.menu === "open" ? closeMenu() : openMenu()));
      view.ui.more.append(icon("ellipsis", "⋯"));
      view.ui.more.setAttribute("aria-label", "More");
      view.ui.more.setAttribute("aria-expanded", "false");
      view.ui.quietButton = button("quiet-button", "Pause GPU sampling", () => {
        // Resuming goes without a question only when the cards are known to be free.
        if (view.summary.quiet && data.cardsNow(view.summary) === "free") void setQuiet(false);
        else askBeforeSwitch(!view.summary.quiet);
      });
      view.ui.quiet.append(view.ui.more, view.ui.quietButton);
      return view.ui.quiet;
    }

    function buildConfirm() {
      view.ui.confirm = element("div", "confirm");
      view.ui.confirm.hidden = true;
      view.ui.confirm.setAttribute("role", "group");
      view.ui.confirmCancel = button("confirm-cancel", "Cancel", cancelSwitch);
      view.ui.confirmSwitch = button("confirm-pause", "", () => void setQuiet(view.ui.askedQuiet));
      const actions = element("div", "confirm-actions");
      actions.append(view.ui.confirmCancel, view.ui.confirmSwitch);
      view.ui.confirmText = element("p", "confirm-text");
      view.ui.confirmRunning = element("p", "confirm-running");
      const words = element("div", "confirm-words");
      words.append(view.ui.confirmText, view.ui.confirmRunning);
      view.ui.confirm.append(words, actions);
      return view.ui.confirm;
    }

    function buildRanges() {
      const choices = data.RANGES.map(({ label, seconds }) => ({ label, choose: () => setRange(seconds) }));
      const { el, buttons } = buildRadios("ranges", "range", "Time range", choices);
      Object.assign(view.ui, { ranges: el, rangeButtons: buttons });
      view.ui.rangeMenu = element("select", "range-menu");
      view.ui.rangeMenu.setAttribute("aria-label", "Time range");
      view.ui.rangeMenu.append(...data.RANGES.map(({ label, seconds }) => option(seconds, label)));
      view.ui.rangeMenu.addEventListener("change", () => setRange(Number(view.ui.rangeMenu.value)));
      return [view.ui.ranges, view.ui.rangeMenu];
    }

    function buildControls() {
      const controls = element("div", "controls");
      view.ui.mode = element("select", "mode");
      view.ui.mode.setAttribute("aria-label", "What the GPU charts show");
      view.ui.mode.addEventListener("change", () => {
        const { value } = view.ui.mode;
        setMode(/^\d+$/.test(value) ? Number(value) : value);
      });
      view.ui.resolution = element("span", "resolution");
      view.ui.time = element("span", "time", "Values now");
      controls.append(view.ui.mode, ...buildRanges(), view.ui.resolution, view.ui.time);
      return controls;
    }

    // Who has the cards and what needs a look first, each a way to its place.
    function buildLine() {
      const line = element("div", "line");
      line.setAttribute("role", "group");
      line.setAttribute("aria-label", "Now");
      view.ui.lineCards = button("line-cards", "", () => {
        openPlace(tabs.cardsPart(view.summary, { missedPolls: view.missed }).tab === "cards" ? data.CARDS_PLACE : data.HOLDERS_PLACE);
      });
      view.ui.lineLook = button("line-look", "", () => view.openConcern(tabs.lookPart(view.summary, { missedPolls: view.missed }).panel));
      view.ui.lineMark = element("span", "look-mark");
      view.ui.lineMark.setAttribute("aria-hidden", "true");
      view.ui.lineText = element("span", "line-text");
      view.ui.lineLook.append(view.ui.lineMark, view.ui.lineText);
      view.ui.lineMore = button("line-more", "", view.openEvents);
      line.append(buildStatus(), buildQuiet(), view.ui.lineCards, view.ui.lineLook, view.ui.lineMore);
      return line;
    }

    function buildTabs() {
      view.ui.tabList = element("div", "tabs");
      view.ui.tabList.setAttribute("role", "tablist");
      view.ui.tabList.setAttribute("aria-label", "Monitor");
      view.ui.tabList.addEventListener("keydown", onTabKey);
      for (const { id, label } of tabs.TABS) {
        const el = button("tab", label, () => {
          show(id);
          focusTab();
        });
        const panel = element("div", "tabpanel");
        el.id = `host-monitor-tab-${id}`;
        panel.id = `host-monitor-tabpanel-${id}`;
        el.dataset.tab = id;
        panel.dataset.tab = id;
        el.setAttribute("role", "tab");
        el.setAttribute("aria-controls", panel.id);
        panel.setAttribute("role", "tabpanel");
        panel.setAttribute("aria-labelledby", el.id);
        view.ui.tabButtons.set(id, el);
        view.ui.tabPanels.set(id, panel);
      }
      view.ui.tabList.append(...view.ui.tabButtons.values());
      return view.ui.tabList;
    }

    // What a tab says while none of its parts is there.
    function buildEmpty(id) {
      const el = element("p", "empty");
      el.hidden = true;
      view.ui.empty.set(id, el);
      return el;
    }

    function build() {
      view.ui = {
        tabButtons: new Map(),
        tabPanels: new Map(),
        empty: new Map(),
        panels: new Map(),
        tiles: new Map(),
        rows: new Map(),
        looks: new Map(),
        // The panel of the server's health while there is one.
        health: null,
        eventRows: new Map(),
        lanes: new Map(),
        // The lanes from top to bottom, and the keys of all earlier runs.
        laneOrder: [],
        earlierRows: new Map(),
        earlierKeys: [],
        runTexts: new Map(),
        runsSentence: RUNS_SENTENCE,
        // What the comparison shows; null: there is none. Its radio buttons and the
        // figures they are for, its tables by group, its sentences, the runs of each
        // configuration by its key, and how many parts for an opened one were built.
        compared: null,
        compareButtons: [],
        compareNames: [],
        comparedModels: new Map(),
        sentences: new Map(),
        comparedRuns: new Map(),
        openedCount: 0,
        // What the open question about the switch would set it to.
        askedQuiet: null,
        error: "",
      };
      view.ui.view = element("div", "view");
      view.ui.bar = element("div", "bar");
      view.ui.controls = buildControls();
      view.ui.bar.append(buildLine(), buildConfirm(), buildTabs(), view.ui.controls);
      view.ui.tileRow = element("div", "tiles", "Loading");
      view.ui.tileRow.setAttribute("role", "group");
      view.ui.tileRow.setAttribute("aria-label", "Cards");
      // It takes the focus from a sentence that leads here, as the holders do.
      view.ui.tileRow.tabIndex = -1;
      view.ui.gpuPanels = element("div", "gpu-panels");
      view.ui.gpuPanels.append(...data.PANELS.filter((panel) => !data.isServerPanel(panel)).map(view.buildPanel));
      view.ui.enginePanels = element("div", "engine-panels");
      const parts = {
        overview: [buildEmpty("overview"), ...view.buildOverview()],
        measuring: [buildEmpty("measuring"), view.buildRuns()],
        services: [buildEmpty("services"), view.buildHolders(), view.ui.enginePanels],
        cards: [view.ui.tileRow, view.ui.gpuPanels],
        server: [view.buildServer(), view.buildEnergy()],
        events: [buildEmpty("events"), view.buildLook(), view.buildEvents()],
      };
      for (const [id, panel] of view.ui.tabPanels) panel.append(...parts[id]);
      const content = element("div", "content");
      content.append(...view.ui.tabPanels.values());
      view.ui.view.append(view.ui.bar, content);
      drawTabs();
      view.ui.view.addEventListener("keydown", onKeydown);
      view.ui.view.addEventListener("click", (event) => {
        if (!view.ui?.quiet.contains(event.target)) closeMenu();
      });
      root.replaceChildren(view.ui.view);
      for (const entry of view.ui.panels.values()) view.startChart(entry);
      drawIcons(view.ui.view);
      // The bar gets another row with the question of the switch, or a longer state.
      view.ui.topObserver = typeof ResizeObserver === "function" ? new ResizeObserver(measureTop) : null;
      view.ui.topObserver?.observe(view.ui.bar);
    }

    // -------------------------------------------------------------- drawing

    function drawState() {
      const line = data.stateLine(view.summary, { missedPolls: view.missed, nowMs: now() });
      const next = JSON.stringify([line, view.ui.error]);
      if (next === view.shownState) return;
      const before = view.ui.view.dataset.state;
      view.shownState = next;
      view.ui.view.dataset.state = line.kind;
      write(view.ui.stateText, line.text);
      write(view.ui.stateError, view.ui.error);
      view.ui.demo.hidden = !line.demo;
      // Only a change of state is worth interrupting someone who listens.
      if (before && before !== "loading" && before !== line.kind) write(view.ui.announcement, line.text);
      if (view.ui.error) write(view.ui.announcement, view.ui.error);
      onState?.({ ...line, error: view.ui.error });
    }

    function drawQuiet() {
      const usable = mayQuiet();
      view.ui.quiet.hidden = !usable;
      if (!usable) {
        view.ui.confirm.hidden = true;
        closeMenu();
      }
      const words = CARDS_TEXT[data.cardsNow(view.summary)];
      write(view.ui.confirmRunning, words);
      view.ui.confirmRunning.hidden = !words;
      write(view.ui.quietButton, view.summary?.quiet ? "Resume GPU sampling" : "Pause GPU sampling");
      view.ui.quietButton.disabled = quietRequest.busy();
    }

    // Everything the newest summary changes.
    function drawReading() {
      drawState();
      drawQuiet();
      view.ui.view.dataset.cards = view.summary?.provider === "none" && view.seen.size === 0 ? "none" : "some";
      drawTabs();
      drawLine();
      view.drawHolders();
      view.drawHealth();
      drawPlaces();
      view.drawTiles();
      view.drawMarks();
      view.drawGroups();
      drawValues();
      view.drawLook();
      view.drawEvents();
      view.drawOverview();
    }

    // Which tabs there are, which of them is shown, and what the bar has for it.
    function drawTabs() {
      const ids = offered();
      for (const [id, el] of view.ui.tabButtons) {
        el.hidden = !ids.includes(id);
        el.setAttribute("aria-selected", String(id === view.tab));
        el.tabIndex = id === view.tab ? 0 : -1;
      }
      for (const [id, el] of view.ui.tabPanels) el.hidden = id !== view.tab;
      view.ui.view.dataset.tab = view.tab;
      view.ui.controls.hidden = view.tab === "overview";
      view.ui.mode.hidden = view.ui.view.dataset.cards === "none" || !MODE_TABS.includes(view.tab);
      view.ui.resolution.hidden = !asks().history;
      view.ui.time.hidden = !asks().history;
    }

    function drawLine() {
      const held = doc.activeElement;
      const who = tabs.cardsPart(view.summary, { missedPolls: view.missed });
      const look = tabs.lookPart(view.summary, { missedPolls: view.missed });
      view.ui.lineCards.hidden = who === null;
      write(view.ui.lineCards, who?.text ?? "");
      view.ui.lineCards.title = who?.title ?? "";
      view.ui.lineLook.hidden = look === null;
      view.ui.lineLook.dataset.clear = String(look?.clear ?? true);
      // What a narrow line cuts.
      view.ui.lineLook.title = look?.text ?? "";
      write(view.ui.lineMark, look?.clear ? "✓" : WARNING_SIGN);
      write(view.ui.lineText, look?.text ?? "");
      view.ui.lineMore.hidden = !look?.more;
      write(view.ui.lineMore, look?.more ? `+${look.more} more` : "");
      keepKeyboard(held);
    }

    // The keyboard was on held: when that is gone or hidden now, the shown tab gets it.
    function keepKeyboard(held) {
      if (!held || held === doc.body) return;
      const { cards: rows, running, look } = view.ui.overview;
      const parts = [
        ...view.ui.tabPanels.values(), ...view.ui.tabButtons.values(), view.ui.controls, view.ui.mode,
        view.ui.lineCards, view.ui.lineLook, view.ui.lineMore,
        rows.el, running.el, look.el, view.ui.moreGoing, view.ui.allConcerns,
      ];
      if (parts.some((part) => part.hidden && part.contains(held))) focusTab();
    }

    function focusTab() {
      view.ui.tabButtons.get(view.tab).focus({ preventScroll: true });
    }

    function drawEmpty(id, text) {
      const el = view.ui.empty.get(id);
      write(el, text);
      el.hidden = text === "";
    }

    // Why a tab has none of its parts to show.
    function drawEmpties() {
      const waiting = view.summary === null ? data.stateLine(null, { missedPolls: view.missed }).text : "Loading";
      const words = {
        measuring: () => {
          if (!view.ui.runs.hidden) return "";
          return view.summary && cards().length === 0 ? "Runs are read with the cards, and no card is known here" : waiting;
        },
        services: () => {
          if (!view.ui.holders.hidden) return "";
          if (view.summary === null) return waiting;
          if (view.summary.holders === undefined) return "";
          return tabs.knowsHolders(view.summary, { missedPolls: view.missed }) ? "No process is listed on the cards" : "Who holds the cards is not known now";
        },
        events: () => {
          if (!view.ui.look.hidden || !view.ui.events.hidden) return "";
          return view.summary && view.noEvents ? "This server does not tell what happened" : waiting;
        },
      };
      for (const [id, wordsOf] of Object.entries(words)) drawEmpty(id, view.enlarged === null ? wordsOf() : "");
    }

    // How much of the view what stays on top covers: the line, the tabs and the controls.
    const topHeight = () => view.ui.bar.offsetHeight;

    // Tells the style sheet the height it cannot know: where what is scrolled to must end.
    function measureTop() {
      if (view.ui) view.ui.view.style.setProperty("--host-monitor-top", `${topHeight()}px`);
    }

    // From a sentence to the part it is about, and the keyboard with it: to the
    // button of a chart's panel, else to the part itself. One that is not there now
    // leaves it where it is, and the top of its tab is shown.
    function openPlace(series) {
      focusSeries(series);
      if (!isHere(series)) return;
      const place = placeOf(series);
      if (!place || place.hidden) view.ui.view.scrollTop = 0;
      else (view.ui.panels.get(series)?.enlarge ?? place).focus({ preventScroll: true });
    }

    // What an enlarged panel or a server without cards leaves in view.
    function drawPlaces() {
      const none = view.ui.view.dataset.cards === "none";
      const serverEnlarged = view.enlarged !== null && data.isServerPanel(data.panelForSeries(view.enlarged));
      const noTiles = none || view.enlarged !== null;
      const noHolders = noTiles || view.ui.rows.size === 0;
      // Before they are hidden: a browser may take the focus away with that.
      if (noTiles) view.leavePlace(view.ui.tileRow);
      if (noHolders) view.leavePlace(view.ui.holders);
      view.ui.tileRow.hidden = noTiles;
      view.ui.holders.hidden = noHolders;
      view.ui.compareToggle.hidden = view.ui.compared === null;
      view.ui.compareToggle.setAttribute("aria-expanded", String(view.compareOpen));
      view.ui.compare.hidden = view.ui.compareToggle.hidden || !view.compareOpen;
      view.ui.runsToggle.hidden = view.ui.earlierRows.size === 0;
      view.ui.runsToggle.setAttribute("aria-expanded", String(view.earlierOpen));
      view.ui.earlier.hidden = view.ui.runsToggle.hidden || !view.earlierOpen;
      // Nothing before the first answer: the server may not know the runs.
      view.ui.runs.hidden = view.ui.tileRow.hidden || view.noRuns || (view.runs === null && view.runsFailedRangeS === null);
      view.ui.gpuPanels.hidden = none || serverEnlarged;
      view.ui.server.hidden = view.enlarged !== null && !serverEnlarged;
      for (const [series, { el }] of view.ui.panels) el.hidden = view.enlarged !== null && view.enlarged !== series;
      if (view.ui.health) {
        // A chart of it that is enlarged stands alone in it.
        const { el, title, factList, table, rows } = view.ui.health;
        el.hidden = view.enlarged !== null && !el.contains(view.ui.panels.get(view.enlarged).el);
        title.hidden = view.enlarged !== null;
        factList.hidden = view.enlarged !== null;
        table.hidden = view.enlarged !== null || rows.size === 0;
      }
      view.ui.energy.el.hidden = view.noEnergy || view.enlarged !== null || (view.summary !== null && cards().length === 0);
      // An empty row would take room from the panel in view.
      for (const row of [view.ui.serverPanels, view.ui.extraPanels, view.ui.enginePanels]) row.hidden = [...row.children].every((el) => el.hidden);
      drawEmpties();
    }

    // The chosen range, which a narrow window has as a menu.
    function focusRange() {
      const chosen = view.ui.rangeButtons.find(({ tabIndex }) => tabIndex === 0);
      chosen.focus({ preventScroll: true });
      if (doc.activeElement !== chosen) view.ui.rangeMenu.focus({ preventScroll: true });
    }

    // The value now in every panel's header and in the server's row.
    function drawValues() {
      for (const { panel, el, value } of view.ui.panels.values()) {
        const text = data.valueNow(panel, view.summary, view.mode);
        write(value, text);
        el.setAttribute("aria-label", `${panel.title}, now ${text}`);
      }
      data.PANELS.filter(data.isServerPanel).forEach((panel, place) => {
        write(view.ui.serverValues[place], data.valueNow(panel, view.summary, view.mode));
      });
    }

    function drawModes() {
      const choices = [
        ["cards", "Cards"],
        ["summary", "Summary"],
        ...cards().map((index) => [index, `GPU ${index}`]),
      ];
      view.ui.mode.replaceChildren(...choices.map(([value, text]) => option(value, text)));
      view.ui.mode.value = String(view.mode);
    }

    function drawControls() {
      view.ui.mode.value = String(view.mode);
      view.ui.rangeMenu.value = String(view.rangeS);
      data.RANGES.forEach(({ seconds }, place) => {
        markRadio(view.ui.rangeButtons[place], seconds === view.rangeS);
      });
      const answered = view.historyRangeS === view.rangeS;
      const { stepS } = answered ? view.history : data.tierFor(view.rangeS, intervalMs());
      write(view.ui.resolution, data.resolutionText(stepS, intervalMs()));
    }

    // ------------------------------------------------------------- choosing

    function setMode(next) {
      view.mode = next;
      view.startAxes({ server: false });
      view.drawTiles();
      drawValues();
      view.drawHistory();
      void askHistory();
    }

    function setRange(seconds) {
      if (seconds === view.rangeS) return;
      view.rangeS = seconds;
      view.runRowsShown = RUN_ROWS;
      view.eventRowsShown = EVENT_ROWS;
      void askHistory();
      view.drawEvents();
    }

    // ------------------------------------------------------------ the tabs

    // Shows one tab in place of the other, with what it needs: at once what is due, and
    // nothing for the one that is left. The keyboard goes along only when what it was on
    // is hidden now.
    function show(next) {
      if (next === view.tab) return;
      const held = doc.activeElement;
      leavePointers();
      keepHistory();
      view.tab = next;
      takeHistory();
      view.calledSeries = null;
      view.calledTop = null;
      if (view.enlarged !== null) view.setEnlarged(null, { focus: false });
      drawTabs();
      drawEmpties();
      keepKeyboard(held);
      view.ui.view.scrollTop = 0;
      revealTab();
      measureTop();
      // Built or left while hidden, a chart has no width.
      for (const { chart } of panelsHere()) chart.resize();
      fillTab();
    }

    function showTab(id) {
      if (view.ui && offered().includes(id)) show(id);
    }

    // When the chosen tab is not offered any more, the first one takes its place.
    // One that goes does not take the keyboard along, and with other tabs before it the
    // chosen one stays in sight.
    function offerTabs() {
      const ids = offered();
      if (!ids.includes(view.tab)) {
        show("overview");
        return;
      }
      const held = doc.activeElement;
      const same = [...view.ui.tabButtons].every(([id, el]) => el.hidden !== ids.includes(id));
      drawTabs();
      keepKeyboard(held);
      // Without a change the row stays where somebody scrolled it to.
      if (!same) revealTab();
    }

    function fillTab() {
      view.drawHistory();
      // The first answer asks for the rest, and so does a page that is seen again.
      if (view.summary === null) return;
      // What the tab had when it was left is still what it needs, and not due yet.
      const holds = asks().history && view.historyRangeS === view.rangeS && keysHere().join() === view.historyKeys.join() && !historyDue();
      if (isHidden()) {
        if (!holds) view.historyAskedAtMs = -Infinity;
        return;
      }
      if (eventsBehind()) void askEvents();
      if (!holds) {
        void askHistory();
        return;
      }
      if (energyDue()) void askEnergy();
      if (runsDue()) void askRuns();
    }

    // Nothing says that the pointer left a part that is hidden now, a chart as little as a
    // row.
    function leavePointers() {
      view.setHighlight(null);
      view.cursor = null;
      view.pointedHolder = null;
      view.hoveredRun = null;
      view.focusedRun = null;
      view.hoveredConfiguration = null;
      view.focusedConfiguration = null;
      Object.assign(view.ui.energy, { hovered: null, focused: null });
      view.drawMarks();
      view.drawRunMarks();
      view.drawEnergyNote();
    }

    function onTabKey(event) {
      if (event.altKey || event.ctrlKey || event.metaKey || event.shiftKey) return;
      const ids = offered();
      const place = ids.indexOf(view.tab);
      const last = ids.length - 1;
      const to = { ArrowLeft: place - 1, ArrowRight: place + 1, Home: 0, End: last }[event.key];
      if (to === undefined) return;
      event.preventDefault();
      // A key that is held down would ask for tab after tab.
      if (event.repeat) return;
      show(ids[(to + ids.length) % ids.length]);
      focusTab();
    }

    // Scrolls the row of tabs, and nothing around it, to the chosen one.
    function revealTab() {
      const { left, right } = view.ui.tabButtons.get(view.tab).getBoundingClientRect();
      const row = view.ui.tabList.getBoundingClientRect();
      if (left < row.left) view.ui.tabList.scrollLeft -= row.left - left;
      else if (right > row.right) view.ui.tabList.scrollLeft += right - row.right;
    }

    // The parts that a jump can lead to beside the panels with a chart, by their names;
    // the server's health has two charts in it.
    const otherPlaces = () => ({
      [data.CARDS_PLACE]: view.ui.tileRow,
      [data.HOLDERS_PLACE]: view.ui.holders,
      [data.HEALTH_SERIES]: view.ui.health?.el,
    });
    const placeOf = (series) => view.ui.panels.get(series)?.el ?? otherPlaces()[series];

    // Shows the tab of the place first. One on a tab that is not offered leads nowhere.
    function focusSeries(series) {
      const home = tabs.tabOf(series);
      if (!view.ui || !offered().includes(home)) return;
      show(home);
      const called = placeOf(series);
      // Which panels there are, and what stands above them, is known with the first answer.
      view.calledSeries = view.summary === null ? series : null;
      view.calledTop = view.ui.view.scrollTop;
      if (!called) return;
      if (view.enlarged !== null && view.enlarged !== series) view.setEnlarged(null);
      if (view.calledTimer !== null) clearTimer(view.calledTimer);
      const places = [...[...view.ui.panels.values()].map(({ el }) => el), ...Object.values(otherPlaces())];
      for (const el of places) el?.classList.toggle("is-called", el === called);
      measureTop();
      // One that does not fit is shown from its title on.
      const fits = called.offsetHeight + 2 * REVEAL_MARGIN_PX <= view.ui.view.clientHeight - topHeight();
      called.scrollIntoView({ block: fits ? "nearest" : "start" });
      view.calledTop = view.ui.view.scrollTop;
      view.calledTimer = setTimer(() => {
        view.calledTimer = null;
        called.classList.toggle("is-called", false);
      }, CALLED_MS);
    }

    // ---------------------------------------------------- the quiet switch

    function openMenu() {
      view.ui.quiet.dataset.menu = "open";
      view.ui.more.setAttribute("aria-expanded", "true");
    }

    function closeMenu() {
      if (!view.ui) return;
      view.ui.quiet.dataset.menu = "closed";
      view.ui.more.setAttribute("aria-expanded", "false");
    }

    // On a narrow window the button is in the closed menu and cannot take it.
    function focusQuiet() {
      view.ui.quietButton.focus();
      if (doc.activeElement !== view.ui.quietButton) view.ui.more.focus();
    }

    // quiet: what the switch would be set to.
    function askBeforeSwitch(quiet) {
      closeMenu();
      view.ui.askedQuiet = quiet;
      view.ui.confirm.setAttribute("aria-label", quiet ? "Pause GPU sampling?" : "Resume GPU sampling?");
      write(view.ui.confirmText, quiet ? CONFIRM_TEXT : RESUME_TEXT);
      write(view.ui.confirmSwitch, quiet ? "Pause sampling" : "Resume sampling");
      view.ui.confirm.hidden = false;
      view.ui.confirmCancel.focus();
    }

    function cancelSwitch() {
      view.ui.confirm.hidden = true;
      focusQuiet();
    }

    // Escape closes the innermost thing that is open here; with nothing open
    // it is left to the window around the view.
    function onKeydown(event) {
      if (event.key !== "Escape" || event.isComposing) return;
      if (!view.ui.confirm.hidden) cancelSwitch();
      else if (view.ui.quiet.dataset.menu === "open") {
        closeMenu();
        focusQuiet();
      } else if (view.enlarged !== null) view.setEnlarged(null);
      else return;
      event.preventDefault();
      event.stopPropagation();
    }

    // ------------------------------------------------------- opening, closing

    function stop() {
      view.historyTurn += 1;
      if (view.pollTimer !== null) clearTimer(view.pollTimer);
      if (view.calledTimer !== null) clearTimer(view.calledTimer);
      if (view.runsTimer !== null) clearTimer(view.runsTimer);
      view.pollTimer = null;
      view.pollEveryMs = null;
      view.calledTimer = null;
      view.runsTimer = null;
      if (view.eventsTimer !== null) clearTimer(view.eventsTimer);
      view.eventsTimer = null;
      for (const request of [summaryRequest, historyRequest, runsRequest, eventsRequest, energyRequest, quietRequest]) request.drop();
      if (!view.ui) return;
      const { panels, topObserver } = view.ui;
      topObserver?.disconnect();
      view.ui = null;
      for (const { chart } of panels.values()) chart.destroy();
    }

    function finish(text) {
      view.ended = text;
      stop();
      root.replaceChildren(element("p", "ended", text));
      onState?.({ kind: "ended", text, demo: false, error: "" });
    }

    // series: the part to show, and with it its tab; tab: else the tab to show.
    function open({ series, tab: wanted } = {}) {
      if (view.ended !== null) {
        root.replaceChildren(element("p", "ended", view.ended));
        return;
      }
      const home = tabs.tabOf(series) ?? wanted;
      if (!view.ui) {
        reset();
        if (offered().includes(home)) view.tab = home;
        build();
        drawModes();
        drawReading();
        view.drawWaiting();
        revealTab();
        measureTop();
        tick();
      }
      showTab(home);
      if (series) focusSeries(series);
    }

    // The page is seen again: asks at once for what a tick would ask for.
    function wake() {
      if (view.ui && !isHidden()) tick();
    }

    function close() {
      stop();
      root.replaceChildren();
    }

    function resize() {
      if (view.ui) revealTab();
      measureTop();
      for (const { chart } of view.ui?.panels.values() || []) chart.resize();
    }

    // Those of this file that the parts call.
    share({
      cards, groupsPanel, offered, asks, isHere, panelsHere, keysNow, askHistory, energyDue, askEnergy,
      eventsHoldForMs, runsHoldForMs, keepKeyboard, focusTab, drawEmpty, drawEmpties, openPlace,
      drawPlaces, focusRange, drawValues, drawControls, setMode, showTab, placeOf, resize,
    });

    return { open, close, resize, focusSeries, showTab, wake };
  }

  const HostMonitorView = { createHostMonitorView };

  if (typeof window !== "undefined") {
    window.HostMonitorView = HostMonitorView;
  }

  if (typeof module !== "undefined" && module.exports) {
    module.exports = HostMonitorView;
  }
})();
