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
  const RUNS_FAILED_TEXT = "The runs could not be read. Trying again.";
  const ENERGY_FAILED_TEXT = "The energy could not be read. Trying again.";
  const EVENTS_FAILED_TEXT = "The events could not be read. Trying again.";
  const NO_EVENT_TEXT = "No event in this range";
  const EVENTS_OLD_TEXT = "What happened is not known now.";
  const RUNS_SENTENCE =
    "From the list of holders, read every few seconds: times are that exact, and a very short run can be missing.";
  const USAGE_SENTENCE =
    "Busy and energy are the cards' figures over a run's time: holders that share a card are each told the whole card's.";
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

  // The columns of the holders' table: the part of a row and its header.
  const HOLDER_COLUMNS = [
    ["who", "Holder"],
    ["model", "Model"],
    ["cards", "Cards"],
    ["memory", "Memory"],
    ["account", "Account"],
    ["container", "Container"],
    ["running", "Running"],
    ["busy", "Busy"],
    ["energy", "Energy so far"],
    ["settings", "Settings"],
    // A line under the row, only for a holder whose engine is read.
    ["engine", "Engine"],
  ];

  // The same for the table of earlier runs.
  const RUN_COLUMNS = [
    ["who", "Run"],
    ["model", "Model"],
    ["cards", "Cards"],
    ["started", "Started"],
    ["ended", "Ended"],
    ["duration", "Duration"],
    ["memory", "Most memory"],
    ["busy", "Busy"],
    ["energy", "Energy"],
    ["tokens", "Tokens/s"],
    // These only on the cards of a narrow window; a wide row has them in its
    // title.
    ["power", "Mean power"],
    ["hottest", "Hottest"],
    ["covered", "Figures for"],
    ["wrote", "Wrote"],
    // A line under the row, only for a run that is known from its record alone.
    ["source", "Run record"],
  ];

  // The same for the configurations of one model.
  const COMPARE_COLUMNS = [
    ["who", "Configuration"],
    ["runs", "Runs"],
    ["middle", "Middle"],
    ["range", "Lowest to highest"],
    ["spread", "Spread"],
    ["against", "Against the reference"],
    // Its head has the two ends of the scale.
    ["strip", ""],
  ];

  // And for the runs of the one that is opened. The figure's name is the choice's.
  const COMPARED_COLUMNS = [
    ["started", "Started"],
    // Only when a run has a record of its own, which its harness wrote.
    ["label", "Label"],
    ["cards", "Cards"],
    ["figure", ""],
    ["steady", "Steady part"],
    ["said", "Remarks"],
  ];

  // The same for what happened.
  const EVENT_COLUMNS = [
    ["when", "When"],
    ["what", "What"],
    ["held", "How long"],
  ];

  // The same for who uses the server.
  const GROUP_COLUMNS = [
    ["who", "Who"],
    ["processors", "Processors in use"],
    ["memory", "Memory held"],
    ["tasks", "Tasks"],
  ];
  const TASKS_TITLE = "Processes and their threads.";

  // The same for the temperatures: the first head is the table's title too.
  const SENSOR_COLUMNS = [
    ["name", "Temperatures"],
    ["now", "Now"],
    ["limit", "Limit"],
    ["room", "To the limit"],
  ];

  // The columns that are there only when there are such figures.
  const USAGE_PARTS = ["busy", "energy", "power", "hottest", "covered"];
  const TOKEN_PARTS = ["tokens", "wrote"];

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
      placePanel(data.ENGINE_PANEL, view.readsEngines, view.ui.enginePanels);
      for (const panel of data.EXTRA_PANELS) placePanel(panel, view.extras.includes(panel), view.ui.extraPanels, "host.load");
      view.families = next.groups?.recorded.map(({ family }) => family) ?? view.families;
      placePanel(groupsPanel(), Boolean(next.groups), view.ui.server, "host.load", buildGroups);
      placeHealth(Boolean(next.health));
      if (view.seen.size !== before) drawModes();
      drawReading();
      drawHistory();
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
        drawWaiting();
        return;
      }
      // The runs of a new range name the engines that are gone by now: with
      // them known first, one request brings the lines of all.
      if (askingRuns && namesEngines() && view.runsRangeS !== view.rangeS) {
        historyRequest.drop();
        view.historyComing = { rangeS: view.rangeS, keys: null };
        drawWaiting();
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
      drawWaiting();
      const answers = await asking;
      if (!answers || !view.ui) return;
      view.historyComing = null;
      if (refused(answers)) return finish(REFUSED_TEXT);
      view.historyFailed = answers.some(({ ok, body }) => !ok || !Array.isArray(body?.t));
      if (view.historyFailed) {
        // Asked again with the next summary, whatever the range.
        view.historyAskedAtMs = -Infinity;
        if (view.history && view.historyRangeS !== askedRangeS) dropHistory();
        else drawWaiting();
        return;
      }
      const newRange = view.historyRangeS !== null && view.historyRangeS !== askedRangeS;
      view.history = data.mergeHistories(answers.map(({ body }) => body));
      view.historyRangeS = askedRangeS;
      view.historyKeys = askedKeys;
      if (newRange) {
        startAxes();
        // Two names for one motion: a change of the name starts it again.
        view.ui.view.dataset.fade = view.ui.view.dataset.fade === "a" ? "b" : "a";
      }
      drawHistory();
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
      drawRuns();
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
      if (view.runsRangeS === view.rangeS && !isAnswered(keys)) void askHistory();
      else drawHistory();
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
      drawEvents();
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
      drawEnergy();
    }

    // As the runs' answer, and for the same time.
    const eventsHoldForMs = () => holdForMs(view.eventsAnsweredAtMs, view.eventsRangeS, view.eventsFailedRangeS !== null);

    function waitForOldEvents() {
      if (view.eventsTimer !== null) clearTimer(view.eventsTimer);
      view.eventsTimer = null;
      if (view.noEvents || view.events === null || eventsHoldForMs() < 0) return;
      view.eventsTimer = setTimer(() => {
        waitForOldEvents();
        drawEvents();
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
        drawRuns();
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
      drawHistory();
    }

    // The lines of another range must not stand under the one that is chosen
    // now: empty charts over its time take their place.
    function dropHistory() {
      view.history = rangeEnds();
      view.historyRangeS = null;
      startAxes();
      drawHistory();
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

    function element(tag, name, text = "") {
      const el = doc.createElement(tag);
      el.className = `host-monitor-${name}`;
      if (text) el.textContent = text;
      return el;
    }

    function button(name, text, onPress) {
      const el = element("button", name, text);
      el.type = "button";
      if (onPress) el.addEventListener("click", onPress);
      return el;
    }

    function option(value, text) {
      const el = element("option", "option", text);
      el.value = String(value);
      return el;
    }

    function icon(name, fallback) {
      const el = element("i", "icon", fallback);
      el.setAttribute("data-lucide", name);
      el.setAttribute("aria-hidden", "true");
      return el;
    }

    // A card as it is named everywhere: its mark in its colour, then its number.
    function cardName(name, { mark, token, label }) {
      const el = element("span", name);
      const sign = element("span", "mark", mark);
      sign.style.color = `var(${token})`;
      el.append(sign, element("span", `${name}-label`, label));
      return el;
    }

    // Calls set(true) while el is pointed at or has the focus.
    function onPoint(el, set) {
      for (const type of ["mouseenter", "focus"]) el.addEventListener(type, () => set(true));
      for (const type of ["mouseleave", "blur"]) el.addEventListener(type, () => set(false));
    }

    // Brings the elements in parent in line with keys. An element stays the
    // same for as long as its key is there, and only a change of order moves
    // one: a moved element would lose the keyboard's focus.
    //   shown: key -> { el, ... } of what is there; build(key) makes a new one.
    function arrange(parent, shown, keys, build) {
      const wanted = new Set(keys);
      for (const [key, { el }] of shown) {
        if (wanted.has(key)) continue;
        el.remove();
        shown.delete(key);
      }
      return keys.map((key, place) => {
        const entry = shown.get(key) ?? build(key);
        shown.set(key, entry);
        const there = parent.children[place];
        if (there !== entry.el) parent.insertBefore(entry.el, there ?? null);
        return entry;
      });
    }

    // Writing the same text again would still make the browser lay it out.
    function write(el, text) {
      if (el.textContent !== text) el.textContent = text;
    }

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

    // A group of buttons of which one is chosen; the arrow keys go through them.
    // choices: { label, choose } of each.
    function buildRadios(group, name, title, choices) {
      const el = element("div", group);
      el.setAttribute("role", "radiogroup");
      el.setAttribute("aria-label", title);
      const buttons = choices.map(({ label, choose }, place) => {
        const radio = button(name, label, choose);
        radio.setAttribute("role", "radio");
        radio.addEventListener("keydown", (event) => {
          const step = { ArrowLeft: -1, ArrowUp: -1, ArrowRight: 1, ArrowDown: 1 }[event.key];
          if (!step) return;
          event.preventDefault();
          const next = (place + step + choices.length) % choices.length;
          choices[next].choose();
          buttons[next].focus();
        });
        return radio;
      });
      el.append(...buttons);
      return { el, buttons };
    }

    function markRadio(radio, chosen) {
      radio.setAttribute("aria-checked", String(chosen));
      radio.tabIndex = chosen ? 0 : -1;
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

    function startChart(entry) {
      entry.chart = createChart({
        el: entry.chartBox,
        onCursor: (_time, index) => moveCursor(entry, index),
      });
    }

    // A panel that is there only while the server has figures for it: the
    // engines', those of data.EXTRA_PANELS and who uses the server. neighbour: the
    // panel on the same tab that takes the keyboard when this one goes with it.
    function placePanel(panel, wanted, parent, neighbour = null, build = buildPanel) {
      const { series } = panel;
      const entry = view.ui.panels.get(series);
      if (wanted === Boolean(entry)) return;
      if (wanted) {
        const el = build(panel);
        parent.append(el);
        startChart(view.ui.panels.get(series));
        drawIcons(el);
        return;
      }
      leavePlace(entry.el, neighbour);
      dropPanel(entry);
      entry.el.remove();
    }

    // What an element that goes for good takes with it: the enlarged chart in it, and
    // the keyboard, which the panel of neighbour gets, or the chosen range without one.
    function leavePlace(el, neighbour = null) {
      if (view.enlarged !== null && el.contains(view.ui.panels.get(view.enlarged).el)) setEnlarged(null, { focus: false });
      if (!el.contains(doc.activeElement)) return;
      if (neighbour === null) focusRange();
      else view.ui.panels.get(neighbour).enlarge.focus({ preventScroll: true });
    }

    function dropPanel({ panel, chart }) {
      view.ui.panels.delete(panel.series);
      chart.destroy();
    }

    // How the server itself is, there only while it says so: behind the disks and the
    // network, before who uses it.
    function placeHealth(wanted) {
      if (wanted === (view.ui.health !== null)) return;
      const entries = () => data.HEALTH_PANELS.map(({ series }) => view.ui.panels.get(series));
      if (wanted) {
        view.ui.health = buildHealth();
        view.ui.server.insertBefore(view.ui.health.el, view.ui.panels.get(groupsPanel().series)?.el ?? null);
        entries().forEach(startChart);
        drawIcons(view.ui.health.el);
        return;
      }
      const { el } = view.ui.health;
      leavePlace(el, "host.load");
      entries().forEach(dropPanel);
      el.remove();
      view.ui.health = null;
    }

    function buildPanel(panel) {
      const el = element("section", "panel");
      el.dataset.series = panel.series;
      el.setAttribute("role", "group");
      const header = element("div", "panel-header");
      const value = element("span", "panel-value", "n/a");
      const enlarge = button("enlarge", "", () => {
        view.calledSeries = null;
        setEnlarged(view.enlarged === panel.series ? null : panel.series);
      });
      enlarge.append(icon("maximize-2", "⤢"));
      enlarge.setAttribute("aria-label", `Enlarge ${panel.title}`);
      enlarge.title = "Enlarge";
      header.append(element("h3", "panel-title", panel.title), value, enlarge);
      const frame = element("div", "chart-frame");
      const chartBox = element("div", "chart");
      chartBox.setAttribute("aria-hidden", "true");
      const limit = element("span", "limit");
      limit.hidden = true;
      const note = element("div", "chart-note", "Loading");
      frame.append(chartBox, limit, note);
      const legend = element("div", "legend");
      const sentence = element("p", "sentence", panel.sentence);
      el.append(header, frame, legend, sentence);
      const entry = {
        panel,
        el,
        value,
        enlarge,
        frame,
        sentence,
        chartBox,
        limit,
        note,
        legend,
        // The legend's entries by key, and the axis' top so far.
        lines: new Map(),
        top: null,
        chart: null,
      };
      view.ui.panels.set(panel.series, entry);
      return el;
    }

    // The energy of the range: a total, a row of bars that is one stop for the
    // keyboard, and every card, or where to find them. It has no chart, so it is none of ui.panels, and
    // nothing in it would gain from the whole area.
    function buildEnergy() {
      const { series, title, sentence, hint: hintText, apart: apartText } = data.ENERGY_PANEL;
      const el = element("section", "panel");
      el.dataset.series = series;
      el.setAttribute("role", "group");
      // It takes the focus when the bar that had it goes (drawEnergy).
      el.tabIndex = -1;
      const header = element("div", "panel-header");
      const value = element("span", "panel-value", "n/a");
      header.append(element("h3", "panel-title", title), value);
      const row = element("div", "energy-row");
      row.hidden = true;
      row.setAttribute("role", "group");
      row.addEventListener("keydown", onEnergyKey);
      const note = element("p", "energy-note", "Loading");
      const legend = element("div", "legend");
      const hint = element("p", "energy-hint", hintText);
      hint.hidden = true;
      const apart = element("p", "energy-apart", apartText);
      apart.hidden = true;
      el.append(header, row, note, legend, apart, hint, element("p", "sentence", sentence));
      view.ui.energy = {
        el, value, row, note, legend, apart, hint,
        bars: new Map(),
        cards: new Map(),
        texts: new Map(),
        // What stands below the bars while none is pointed at.
        words: "",
        // By their keys: the bar for the Tab key, and those that are pointed at.
        stop: null,
        hovered: null,
        focused: null,
      };
      return el;
    }

    // The panel with a switch for its chart and for the table below it.
    function buildGroups(panel) {
      const el = buildPanel(panel);
      const { frame, sentence } = view.ui.panels.get(panel.series);
      const names = Object.keys(data.GROUP_PANELS);
      const choices = names.map((name) => ({ label: data.GROUP_PANELS[name].choice, choose: () => setGroupChoice(name) }));
      const radios = buildRadios("groups-choices", "groups-choice", "What the chart and the table show", choices);
      const { table, list, heads } = buildTable("groups", "group-head", panel.title, GROUP_COLUMNS);
      heads.tasks.title = TASKS_TITLE;
      view.ui.groups = { table, list, rows: new Map(), names, buttons: radios.buttons };
      el.insertBefore(sentence, frame);
      el.insertBefore(radios.el, frame);
      el.append(table);
      return el;
    }

    // One panel with two charts of their own: what there is to say of the arrays and the
    // memory, the table of temperatures, and the charts.
    function buildHealth() {
      const el = element("section", "panel");
      el.dataset.series = data.HEALTH_SERIES;
      el.setAttribute("role", "group");
      el.setAttribute("aria-label", "Server health");
      // It takes the focus from the sentence that leads here.
      el.tabIndex = -1;
      const title = element("div", "health-title");
      title.append(element("h3", "panel-title", "Server health"));
      const factList = element("ul", "health-facts");
      factList.setAttribute("aria-label", "Arrays and memory errors");
      const { table, list } = buildTable("sensors", "sensor-head", "Temperatures", SENSOR_COLUMNS);
      const charts = element("div", "health-charts");
      charts.append(...data.HEALTH_PANELS.map((panel) => buildPanel(panel)));
      el.append(title, factList, table, charts);
      return { el, title, factList, table, list, facts: new Map(), rows: new Map() };
    }

    function buildServer() {
      view.ui.server = element("section", "server");
      const row = element("div", "server-row");
      row.append(element("h3", "server-title", "Server"));
      view.ui.serverValues = ["CPU", "Memory", "Load"].map((label) => {
        const item = element("span", "server-item");
        const value = element("span", "server-value", "n/a");
        item.append(element("span", "server-label", label), value);
        row.append(item);
        return value;
      });
      view.ui.serverPanels = element("div", "server-panels");
      view.ui.serverPanels.append(...data.PANELS.filter(data.isServerPanel).map(buildPanel));
      view.ui.extraPanels = element("div", "extra-panels");
      view.ui.server.append(row, view.ui.serverPanels, view.ui.extraPanels);
      return view.ui.server;
    }

    // Built like a table and told so: the layout is a grid, which would take
    // the meaning of a table away.
    function tablePart(tag, name, role) {
      const el = element(tag, name);
      el.setAttribute("role", role);
      return el;
    }

    // A section with a heading, hidden until there is something to say.
    function buildSection(name, title, label) {
      const el = element("section", name);
      el.hidden = true;
      el.setAttribute("role", "group");
      el.setAttribute("aria-label", label);
      const header = element("div", `${name}-header`);
      header.append(element("h3", `${name}-title`, title));
      el.append(header);
      return { el, header };
    }

    // name: of the parts of the table; cell: of the cells in its head.
    function buildTable(name, cell, label, columns) {
      const table = tablePart("table", `${name}-table`, "table");
      table.setAttribute("aria-label", label);
      const head = tablePart("thead", `${name}-head`, "rowgroup");
      const names = tablePart("tr", `${name}-names`, "row");
      // By the column's part, as the cells of a row are.
      const heads = {};
      for (const [part, text] of columns) {
        heads[part] = tablePart("th", cell, "columnheader");
        heads[part].dataset.part = part;
        heads[part].textContent = text;
        names.append(heads[part]);
      }
      head.append(names);
      const list = tablePart("tbody", `${name}-list`, "rowgroup");
      table.append(head, list);
      return { table, list, heads };
    }

    // A row with an empty cell per column, by the column's part. focusable: false
    // for one that does nothing when it is pointed at.
    function buildRow(name, cell, columns, { focusable = true } = {}) {
      const el = tablePart("tr", name, "row");
      if (focusable) el.tabIndex = 0;
      const row = { el };
      for (const [part, label] of columns) {
        row[part] = tablePart("td", `${cell}-${part}`, "cell");
        row[part].dataset.part = part;
        // The header of the column, for the narrow window's cards.
        row[part].dataset.label = label;
        el.append(row[part]);
      }
      return row;
    }

    function buildHolders() {
      const { el, header } = buildSection("holders", "Holders", "Who holds the cards");
      el.tabIndex = -1;
      view.ui.holdersNote = element("span", "holders-note");
      header.append(view.ui.holdersNote);
      const { table, list, heads } = buildTable("holders", "holder-head", "Holders", HOLDER_COLUMNS);
      Object.assign(view.ui, { holders: el, holderList: list, holderHeads: heads });
      el.append(table);
      return el;
    }

    // The runs that ended, behind a line that opens them.
    function buildEarlier() {
      view.ui.runsToggle = button("runs-toggle", "", () => {
        view.earlierOpen = !view.earlierOpen;
        drawPlaces();
      });
      view.ui.runsToggleText = element("span", "runs-toggle-text");
      view.ui.runsToggle.append(icon("chevron-right", "▸"), view.ui.runsToggleText);
      view.ui.earlier = element("div", "earlier");
      view.ui.earlier.id = "host-monitor-earlier";
      view.ui.runsToggle.setAttribute("aria-controls", view.ui.earlier.id);
      const { table, list, heads } = buildTable("earlier", "earlier-cell", "Earlier runs", RUN_COLUMNS);
      Object.assign(view.ui, { earlierList: list, earlierHeads: heads });
      view.ui.moreRuns = button("more-runs", "Show more", showMoreRuns);
      view.ui.earlierNote = element("p", "earlier-note", data.RECORDED_CUT_TEXT);
      view.ui.earlierNote.hidden = true;
      view.ui.earlier.append(table, view.ui.moreRuns, view.ui.earlierNote);
      return [view.ui.runsToggle, view.ui.earlier];
    }

    // The configurations beside each other, behind a line that opens them: the choice
    // of the figure, a table per group and what is to be said of them.
    function buildCompare() {
      view.ui.compareToggle = button("compare-toggle", "", () => {
        view.compareOpen = !view.compareOpen;
        drawPlaces();
      });
      view.ui.compareToggleText = element("span", "compare-toggle-text");
      view.ui.compareToggle.append(icon("chevron-right", "▸"), view.ui.compareToggleText);
      view.ui.compare = element("div", "compare");
      view.ui.compare.id = "host-monitor-compare";
      view.ui.compareToggle.setAttribute("aria-controls", view.ui.compare.id);
      view.ui.compareChoice = element("div", "compare-choice-row");
      view.ui.compareModels = element("div", "compare-models");
      view.ui.compareSentences = element("div", "compare-sentences");
      view.ui.compare.append(view.ui.compareChoice, view.ui.compareModels, view.ui.compareSentences);
      return [view.ui.compareToggle, view.ui.compare];
    }

    // The table of a group, a model or an axis of one, and below it the one of its
    // configurations that is opened.
    function buildComparedModel({ key, model, axis }) {
      // Without a model: runs that are known from their records alone.
      const name = [model ?? "Model not known", axis].filter((part) => part !== null).join(" · ");
      const el = element("section", "compare-model");
      const { table, list, heads } = buildTable("compare", "compare-cell", `Runs compared, ${name}`, COMPARE_COLUMNS);
      const scale = buildScaleEnds();
      heads.strip.append(scale.el);
      // The cells beside it say the same in words.
      heads.strip.setAttribute("aria-hidden", "true");
      const opened = buildOpened(key);
      const note = element("p", "compare-note");
      el.append(element("h4", "compare-model-name", name), note, table, opened.el);
      return { el, note, list, scale, opened, rows: new Map() };
    }

    function buildScaleEnds() {
      const el = element("span", "compare-ends");
      const ends = [element("span", "compare-end"), element("span", "compare-end")];
      el.append(...ends);
      return { el, ends };
    }

    // group: the key of the group it stands under.
    function buildOpened(group) {
      const el = element("div", "compared");
      view.ui.openedCount += 1;
      el.id = `host-monitor-compared-${view.ui.openedCount}`;
      el.setAttribute("role", "group");
      const title = element("p", "compared-title");
      const settings = element("div", "compared-settings");
      const none = element("p", "compared-none", "No settings were recorded.");
      const reference = button("compared-reference", "", () => {
        references.set(group, view.openedConfiguration);
        drawRuns();
      });
      const { table, list, heads } = buildTable("compared", "compared-cell", "", COMPARED_COLUMNS);
      el.append(title, settings, none, reference, table);
      return { el, title, settings, none, reference, table, list, heads, shownSettings: "[]", rows: new Map() };
    }

    // The band: a lane per card on the time of the charts, with a segment per
    // run, and the line under the charts' cursor over all of them.
    function buildRuns() {
      const { el, header } = buildSection("runs", "Runs", "Runs on the cards over time");
      view.ui.runs = el;
      view.ui.runsKey = element("span", "runs-key", "Not read");
      header.append(view.ui.runsKey);
      // Plain groups: the arrow keys work here without a role that promises
      // more. This one takes the focus when the last segment goes (keepFocus).
      view.ui.runBand = element("div", "run-band");
      view.ui.runBand.setAttribute("role", "group");
      view.ui.runBand.setAttribute("aria-label", "Runs per card");
      view.ui.runBand.tabIndex = -1;
      view.ui.runBand.addEventListener("keydown", onRunKey);
      view.ui.runsMessage = element("p", "runs-message");
      view.ui.runLanes = element("div", "run-lanes");
      view.ui.laneList = element("div", "run-list");
      const over = element("div", "run-over");
      over.setAttribute("aria-hidden", "true");
      view.ui.runCursor = element("span", "run-cursor");
      view.ui.runCursor.hidden = true;
      over.append(view.ui.runCursor);
      const edges = element("div", "run-edges");
      view.ui.runEdges = [element("span", "run-edge"), element("span", "run-edge")];
      edges.append(...view.ui.runEdges);
      view.ui.runNote = element("p", "run-note");
      view.ui.runNote.hidden = true;
      view.ui.runText = element("p", "run-text", RUNS_SENTENCE);
      const plot = element("div", "run-plot");
      plot.append(view.ui.laneList, over);
      view.ui.runLanes.append(plot, edges, view.ui.runNote, view.ui.runText);
      view.ui.runBand.append(view.ui.runsMessage, view.ui.runLanes);
      el.append(view.ui.runBand, ...buildCompare(), ...buildEarlier());
      return el;
    }

    // What needs a look in full: one line, and one sentence per thing.
    function buildLook() {
      view.ui.look = element("section", "look");
      view.ui.look.hidden = true;
      view.ui.look.setAttribute("aria-label", "What needs a look");
      const line = element("p", "look-line");
      view.ui.lookMark = element("span", "look-mark");
      view.ui.lookMark.setAttribute("aria-hidden", "true");
      view.ui.lookText = element("span", "look-text");
      line.append(view.ui.lookMark, view.ui.lookText);
      view.ui.lookList = element("ul", "look-list");
      view.ui.lookList.setAttribute("aria-label", "Things that need a look");
      view.ui.look.append(line, view.ui.lookList);
      return view.ui.look;
    }

    // What happened in the range, behind a line that opens it.
    function buildEvents() {
      view.ui.events = element("section", "events");
      view.ui.events.hidden = true;
      view.ui.events.setAttribute("aria-label", "Events");
      view.ui.eventsToggle = button("events-toggle", "", () => {
        view.eventsOpen = !view.eventsOpen;
        drawEvents();
      });
      view.ui.eventsToggleText = element("span", "events-toggle-text");
      view.ui.eventsToggle.append(icon("chevron-right", "▸"), view.ui.eventsToggleText);
      view.ui.eventsBox = element("div", "events-box");
      view.ui.eventsBox.id = "host-monitor-events";
      view.ui.eventsToggle.setAttribute("aria-controls", view.ui.eventsBox.id);
      view.ui.eventsMessage = element("p", "events-message");
      const { table, list } = buildTable("events", "event-head", "Events", EVENT_COLUMNS);
      Object.assign(view.ui, { eventsTable: table, eventsList: list });
      view.ui.moreEvents = button("more-events", "Show more", showMoreEvents);
      view.ui.eventsBox.append(view.ui.eventsMessage, table, view.ui.moreEvents);
      view.ui.events.append(view.ui.eventsToggle, view.ui.eventsBox);
      return view.ui.events;
    }

    // Who has the cards and what needs a look first, each a way to its place.
    function buildLine() {
      const line = element("div", "line");
      line.setAttribute("role", "group");
      line.setAttribute("aria-label", "Now");
      view.ui.lineCards = button("line-cards", "", () => {
        openPlace(tabs.cardsPart(view.summary, { missedPolls: view.missed }).tab === "cards" ? data.CARDS_PLACE : data.HOLDERS_PLACE);
      });
      view.ui.lineLook = button("line-look", "", () => openConcern(tabs.lookPart(view.summary, { missedPolls: view.missed }).panel));
      view.ui.lineMark = element("span", "look-mark");
      view.ui.lineMark.setAttribute("aria-hidden", "true");
      view.ui.lineText = element("span", "line-text");
      view.ui.lineLook.append(view.ui.lineMark, view.ui.lineText);
      view.ui.lineMore = button("line-more", "", openEvents);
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

    // The first tab: four sections of rows, each a way to the tab that has more.
    function buildOverview() {
      const part = (name) => {
        const el = element("section", `overview-${name}`);
        const heading = element("h3", "overview-title", HEADINGS[name]);
        heading.id = `host-monitor-overview-title-${name}`;
        el.setAttribute("aria-labelledby", heading.id);
        const none = element("p", "overview-none");
        const list = element("div", "overview-rows");
        el.append(heading, none, list);
        return { el, none, list, rows: new Map() };
      };
      view.ui.overview = Object.fromEntries(Object.keys(HEADINGS).map((name) => [name, part(name)]));
      const { running, look, server } = view.ui.overview;
      view.ui.moreGoing = button("overview-more-runs", "", () => showTab("measuring"));
      running.el.append(view.ui.moreGoing);
      view.ui.allConcerns = button("overview-all", "", openEvents);
      look.el.append(view.ui.allConcerns);
      view.ui.serverLine = button("overview-server-line", "", () => showTab("server"));
      view.ui.serverMark = element("span", "look-mark");
      view.ui.serverMark.setAttribute("aria-hidden", "true");
      view.ui.serverText = element("span", "overview-text");
      view.ui.serverLine.append(view.ui.serverMark, view.ui.serverText);
      server.none.hidden = true;
      server.list.append(view.ui.serverLine);
      return Object.values(view.ui.overview).map(({ el }) => el);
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
      view.ui.gpuPanels.append(...data.PANELS.filter((panel) => !data.isServerPanel(panel)).map(buildPanel));
      view.ui.enginePanels = element("div", "engine-panels");
      const parts = {
        overview: [buildEmpty("overview"), ...buildOverview()],
        measuring: [buildEmpty("measuring"), buildRuns()],
        services: [buildEmpty("services"), buildHolders(), view.ui.enginePanels],
        cards: [view.ui.tileRow, view.ui.gpuPanels],
        server: [buildServer(), buildEnergy()],
        events: [buildEmpty("events"), buildLook(), buildEvents()],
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
      for (const entry of view.ui.panels.values()) startChart(entry);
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
      drawHolders();
      drawHealth();
      drawPlaces();
      drawTiles();
      drawMarks();
      drawGroups();
      drawValues();
      drawLook();
      drawEvents();
      drawOverview();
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

    // The runs as they are of the present: none once they are too old for that.
    const runsNow = () => (view.runs !== null && !view.noRuns && runsHoldForMs() >= 0 ? view.runs : null);

    function drawOverview() {
      const held = doc.activeElement;
      const { cards: ofCards, running, look, server } = view.ui.overview;
      const inside = Object.values(view.ui.overview).some(({ el }) => el.contains(held));
      const line = data.stateLine(view.summary, { missedPolls: view.missed, nowMs: now() });
      const reported = new Set((view.summary?.gpus ?? []).map(({ index }) => index));
      const lost = offered().includes("cards") ? cards().filter((index) => !reported.has(index)) : [];
      const told = overview(view.summary, runsNow(), {
        missedPolls: view.missed,
        rangeS: view.runsRangeS,
        lost: lost.map((index) => ({
          gpu: { ...view.seen.get(index).gpu, ...NO_FIGURES },
          note: tileNote({ index, live: false }, false, line),
        })),
      });
      // Before the first summary nothing is told of, not even that it is not known.
      ofCards.el.hidden = view.summary === null || told.cards === null;
      running.el.hidden = ofCards.el.hidden || view.noRuns;
      look.el.hidden = view.summary === null;
      server.el.hidden = view.summary === null;
      drawOverviewCards(ofCards, told.cards ?? []);
      drawOverviewRuns(running, told.running);
      drawOverviewLook(look, told.look);
      server.el.dataset.state = told.server.state;
      write(view.ui.serverMark, { fine: "✓", look: WARNING_SIGN }[told.server.state] ?? "");
      write(view.ui.serverText, told.server.text);
      view.ui.serverLine.setAttribute("aria-label", `${told.server.text}. Opens Server.`);
      drawEmpty("overview", view.summary === null ? line.text : "");
      if (!inside) return;
      // A row that only changed its place gets the keyboard back.
      const stays = Object.values(view.ui.overview).some(({ el }) => el.contains(held));
      if (!stays) focusTab();
      else if (doc.activeElement !== held) held.focus({ preventScroll: true });
      keepKeyboard(held);
    }

    function writeNone({ none }, text) {
      write(none, text);
      none.hidden = text === "";
    }

    function drawOverviewCards({ none, list, rows: shown }, told) {
      none.hidden = true;
      const rows = arrange(list, shown, told.map(({ index }) => index), buildOverviewCard);
      told.forEach(({ index, name, busy, memory, power, temp, holder, note = "" }, place) => {
        const row = rows[place];
        for (const [part, text] of Object.entries({ busy, memory, power, temp })) write(row[part], text);
        write(row.model, name);
        row.model.title = name;
        write(row.holder, holder?.text ?? "");
        row.holder.title = holder?.title ?? "";
        write(row.note, note);
        row.note.hidden = note === "";
        row.el.setAttribute(
          "aria-label",
          `GPU ${index}${name && `, ${name}`}: busy ${busy}, memory ${memory}, power ${power}, temperature ${temp}` +
            `${holder ? `, ${holder.spoken}` : ""}.${note && ` ${note}.`} Opens Cards.`,
        );
      });
    }

    function buildOverviewCard(index) {
      const el = button("overview-card", "", () => openPlace(data.CARDS_PLACE));
      const row = { el, model: element("span", "overview-model") };
      el.append(cardName("overview-name", data.namedCard(index)), row.model);
      for (const [part, label] of [["busy", "Busy"], ["memory", "Memory"], ["power", "Power"], ["temp", "Temp"]]) {
        const cell = element("span", `overview-${part}`);
        row[part] = element("span", "overview-value");
        cell.append(element("span", "overview-label", label), row[part]);
        el.append(cell);
      }
      row.holder = element("span", "overview-holder");
      row.note = element("span", "overview-note");
      el.append(row.holder, row.note);
      return row;
    }

    // The runs that go on, or with none of them the last one that ended.
    function drawOverviewRuns(part, { known, rows: going = [], more = 0, last = null }) {
      writeNone(part, known ? (going.length === 0 ? "No run is going on" : "") : "Runs are not known now");
      const told = last ? [last] : going;
      const rows = arrange(part.list, part.rows, told.map(({ id }) => id), buildOverviewRun);
      told.forEach((run, place) => {
        const row = rows[place];
        row.el.dataset.state = last ? "ended" : "running";
        const on = (run.cards ?? []).map(({ label }) => label).join(" and ");
        write(row.who, last ? run.text : run.who);
        write(row.model, run.model ?? "");
        row.model.title = run.model ?? "";
        drawRunCards(row, run.cards ?? [], "overview-run-card");
        write(row.since, last ? "" : `since ${run.since}`);
        write(row.lasted, last ? "" : `for ${run.lasted}`);
        for (const name of ["model", "cards", "since", "lasted"]) row[name].hidden = last !== null;
        const words = last ? run.text : [run.who, run.model, on && `on ${on}`, `since ${run.since}`, `for ${run.lasted}`].filter(Boolean).join(", ");
        row.el.setAttribute("aria-label", `${words}. Opens this run under Measuring.`);
      });
      view.ui.moreGoing.hidden = more === 0;
      write(view.ui.moreGoing, more === 0 ? "" : `and ${more} more`);
      view.ui.moreGoing.setAttribute("aria-label", `and ${more} more. Opens Measuring.`);
    }

    function buildOverviewRun(key) {
      const row = { el: button("overview-run", "", () => openRun(key)), shownCards: null };
      for (const part of ["who", "model", "cards", "since", "lasted"]) row[part] = element("span", `overview-run-${part}`);
      row.el.append(row.who, row.model, row.cards, row.since, row.lasted);
      return row;
    }

    function drawOverviewLook(part, { known, items, more }) {
      writeNone(part, known ? (items.length === 0 ? "Nothing needs a look" : "") : "What needs a look is not known now");
      const rows = arrange(part.list, part.rows, items.map(({ id }) => id), () => {
        const row = { panel: null, text: element("span", "overview-text") };
        row.el = button("overview-concern", "", () => openConcern(row.panel));
        const mark = element("span", "look-mark", WARNING_SIGN);
        mark.setAttribute("aria-hidden", "true");
        row.el.append(mark, row.text);
        return row;
      });
      items.forEach(({ text, panel }, place) => {
        const row = rows[place];
        row.panel = panel;
        write(row.text, text);
        row.el.setAttribute("aria-label", `${text}. Opens ${tabs.TABS.find(({ id }) => id === tabOfConcern(panel)).label}.`);
      });
      const all = items.length + more;
      view.ui.allConcerns.hidden = all === 0;
      write(view.ui.allConcerns, `All ${all}`);
      view.ui.allConcerns.setAttribute("aria-label", `All ${all}. Opens Events.`);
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

    function drawLook() {
      const line = data.watchLine(view.summary, { missedPolls: view.missed });
      const focused = view.ui.look.contains(doc.activeElement);
      view.ui.look.hidden = line === null || view.enlarged !== null;
      if (line) writeLook(line);
      drawEmpties();
      // The sentences took the keyboard with them.
      if (focused && (view.ui.look.hidden || view.ui.lookList.hidden || !view.ui.look.contains(doc.activeElement))) focusRange();
    }

    // How much of the view what stays on top covers: the line, the tabs and the controls.
    const topHeight = () => view.ui.bar.offsetHeight;

    // Tells the style sheet the height it cannot know: where what is scrolled to must end.
    function measureTop() {
      if (view.ui) view.ui.view.style.setProperty("--host-monitor-top", `${topHeight()}px`);
    }

    function writeLook({ text, items }) {
      view.ui.look.dataset.clear = String(items.length === 0);
      write(view.ui.lookMark, items.length === 0 ? "✓" : WARNING_SIGN);
      write(view.ui.lookText, text);
      const rows = arrange(view.ui.lookList, view.ui.looks, items.map(({ id }) => id), () => {
        const row = { el: element("li", "look-item"), open: null };
        // It takes the keyboard from a press that leads here (openEvents).
        row.el.tabIndex = -1;
        return row;
      });
      items.forEach((item, at) => {
        const row = rows[at];
        const place = item.panel && placeOf(item.panel);
        const leads = Boolean(place && !place.hidden && offered().includes(tabs.tabOf(item.panel)));
        if (leads !== (row.open !== null)) {
          row.open = leads ? button("look-open", "", () => openPlace(item.panel)) : null;
          row.el.replaceChildren(...(leads ? [row.open] : []));
        }
        write(row.open ?? row.el, item.text);
      });
      view.ui.lookList.hidden = items.length === 0;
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

    // To the top of Events, and the keyboard to the first thing that needs a look, when
    // there is one.
    function openEvents() {
      showTab("events");
      view.ui.view.scrollTop = 0;
      const [first] = view.ui.lookList.children;
      if (first && !view.ui.look.hidden) (first.children[0] ?? first).focus({ preventScroll: true });
    }

    // Where something that needs a look leads: without a place to the list of all.
    function tabOfConcern(panel) {
      const home = panel === null ? null : tabs.tabOf(panel);
      return offered().includes(home) ? home : "events";
    }

    function openConcern(panel) {
      if (panel === null || tabOfConcern(panel) !== tabs.tabOf(panel)) openEvents();
      else openPlace(panel);
    }

    function buildEventRow() {
      const row = buildRow("event", "event", EVENT_COLUMNS, { focusable: false });
      row.sentence = element("span", "event-sentence");
      row.detail = element("span", "event-detail");
      row.what.append(row.sentence, row.detail);
      return row;
    }

    // Those of the chosen range or, until its answer is here, of the one before.
    function drawEvents() {
      const known = view.events !== null || view.eventsFailedRangeS !== null;
      const focused = view.ui.events.contains(doc.activeElement);
      view.ui.events.hidden = view.noEvents || !known || view.enlarged !== null;
      // It goes for good: the keyboard goes on to what is below it.
      if (focused && view.noEvents) view.ui.rangeButtons.find(({ tabIndex }) => tabIndex === 0).focus({ preventScroll: true });
      drawEmpties();
      if (view.ui.events.hidden) return;
      const failed = view.eventsFailedRangeS === view.rangeS;
      // An old answer says nothing of the present, so it is not shown as if it did.
      const old = view.events !== null && eventsHoldForMs() < 0;
      const told = old ? null : view.events;
      const all = data.eventRows(told, { rangeS: view.eventsRangeS, summary: view.summary, missedPolls: view.missed });
      const unwatched = data.unwatchedText(told, { rangeS: view.eventsRangeS });
      const mark = old ? "not known" : data.unwatchedMark(told, { rangeS: view.eventsRangeS });
      const count = told ? ` (${all.length}${told.truncated ? "+" : ""})` : "";
      write(view.ui.eventsToggleText, `Events${count}${mark ? ` · ${mark}` : ""}`);
      view.ui.eventsToggle.setAttribute("aria-expanded", String(view.eventsOpen));
      view.ui.eventsBox.hidden = !view.eventsOpen;
      view.ui.events.dataset.waiting = String(view.events !== null && view.eventsRangeS !== view.rangeS);
      const nothing = told !== null && all.length === 0 ? `${NO_EVENT_TEXT}.` : "";
      const cut = told?.truncated ? "Only the newest are shown: choose a shorter range." : "";
      const message = [failed ? EVENTS_FAILED_TEXT : "", old ? EVENTS_OLD_TEXT : "", nothing, cut, unwatched].filter(Boolean).join(" ");
      write(view.ui.eventsMessage, message);
      view.ui.eventsMessage.hidden = message === "";
      const next = all.slice(0, view.eventRowsShown);
      const rows = arrange(view.ui.eventsList, view.ui.eventRows, next.map(({ key }) => key), buildEventRow);
      next.forEach(({ when, what, held, detail }, place) => {
        const row = rows[place];
        write(row.when, when);
        write(row.sentence, what);
        write(row.detail, detail);
        row.detail.hidden = detail === "";
        write(row.held, held);
      });
      view.ui.eventsTable.hidden = next.length === 0;
      view.ui.moreEvents.hidden = all.length <= next.length;
    }

    function showMoreEvents() {
      const focused = doc.activeElement === view.ui.moreEvents;
      view.eventRowsShown += EVENT_ROWS;
      drawEvents();
      // The button took the focus with it.
      if (focused && view.ui.moreEvents.hidden) view.ui.eventsToggle.focus({ preventScroll: true });
    }

    // What an enlarged panel or a server without cards leaves in view.
    function drawPlaces() {
      const none = view.ui.view.dataset.cards === "none";
      const serverEnlarged = view.enlarged !== null && data.isServerPanel(data.panelForSeries(view.enlarged));
      const noTiles = none || view.enlarged !== null;
      const noHolders = noTiles || view.ui.rows.size === 0;
      // Before they are hidden: a browser may take the focus away with that.
      if (noTiles) leavePlace(view.ui.tileRow);
      if (noHolders) leavePlace(view.ui.holders);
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

    function buildTile(index) {
      const el = button("tile", "", () => setMode(view.mode === index ? "cards" : index));
      onPoint(el, (on) => setHighlight(on ? index : null));
      const tile = { el };
      const { mark, token } = data.cardStyle(index);
      const head = element("span", "tile-head");
      const sign = element("span", "mark", mark);
      sign.style.color = `var(${token})`;
      tile.busy = element("span", "tile-busy");
      head.append(sign, element("span", "tile-label", `GPU ${index}`), tile.busy);
      const bar = (name) => {
        const track = element("span", name);
        const fill = element("span", "fill");
        track.append(fill);
        return { track, fill };
      };
      const busyBar = bar("busy-bar");
      busyBar.fill.style.background = `var(${token})`;
      const memoryBar = bar("memory-bar");
      const row = (label, name = "tile-value") => {
        const line = element("span", "tile-row");
        const value = element("span", name);
        line.append(element("span", "tile-name", label), value);
        return { line, value };
      };
      const memory = row("Memory");
      const temperature = row("Temp");
      const power = row("Power");
      const held = row("Held by", "tile-holder");
      held.line.classList.toggle("host-monitor-tile-held", true);
      const degrees = element("span", "tile-figure");
      tile.slows = element("span", "tile-limit");
      temperature.value.append(degrees, tile.slows);
      tile.note = element("span", "tile-note");
      el.append(head, busyBar.track, memory.line, memoryBar.track, temperature.line, power.line, held.line, tile.note);
      Object.assign(tile, {
        busyFill: busyBar.fill,
        memoryFill: memoryBar.fill,
        memory: memory.value,
        temperature: degrees,
        power: power.value,
        held: held.line,
        holder: held.value,
      });
      return tile;
    }

    // What a tile says besides its figures: why they may not be the present
    // ones. With nothing to say the line names the card's model.
    function tileNote(tile, reported, line) {
      const { atMs } = view.seen.get(tile.index);
      const time = atMs === null ? "" : data.clockText(atMs);
      const parts = line.demo ? ["Example data"] : [];
      if (!reported) parts.push(time ? `Missing since ${time}` : "Missing");
      else if ((!tile.live || line.kind === "stale") && time) parts.push(`Last reading ${time}`);
      return parts.join(" · ");
    }

    function drawTiles() {
      const line = data.stateLine(view.summary, { missedPolls: view.missed, nowMs: now() });
      const reported = new Map((view.summary?.gpus || []).map((gpu) => [gpu.index, gpu]));
      const gpus = cards().map((index) => reported.get(index) ?? { ...view.seen.get(index).gpu, ...NO_FIGURES });
      if (gpus.length !== view.ui.tiles.size) {
        for (const { index } of gpus) if (!view.ui.tiles.has(index)) view.ui.tiles.set(index, buildTile(index));
        view.ui.tileRow.replaceChildren(...gpus.map(({ index }) => view.ui.tiles.get(index).el));
        view.ui.tileRow.dataset.count = String(gpus.length);
      } else if (gpus.length === 0) {
        write(view.ui.tileRow, view.summary ? "No card has reported yet" : line.text);
      }
      for (const tile of data.tiles({ gpus })) {
        const shown = view.ui.tiles.get(tile.index);
        const note = tileNote(tile, reported.has(tile.index), line);
        const holder = data.holderLine(view.summary?.holders, tile.index, {
          missing: !reported.has(tile.index),
          memoryUsedBytes: reported.get(tile.index)?.memoryUsedBytes,
          utilPercent: reported.get(tile.index)?.utilPercent,
          powerW: reported.get(tile.index)?.powerW,
          unheld: data.unheldState(view.summary, tile.index, { missedPolls: view.missed }),
        });
        write(shown.busy, tile.busy.text);
        write(shown.memory, tile.memory.text);
        write(shown.temperature, tile.temperature.text);
        write(shown.slows, tile.temperature.limit);
        write(shown.power, tile.power.text);
        shown.held.hidden = holder === null;
        write(shown.holder, holder?.text ?? "");
        shown.holder.title = holder?.title ?? "";
        write(shown.note, note || tile.name);
        shown.busyFill.style.width = `${tile.busy.share ?? 0}%`;
        shown.memoryFill.style.width = `${tile.memory.share ?? 0}%`;
        shown.el.dataset.live = String(tile.live);
        shown.el.title = tile.name;
        shown.el.setAttribute("aria-pressed", String(view.mode === tile.index));
        const slows = tile.temperature.limit ? ` (${tile.temperature.limit})` : "";
        shown.el.setAttribute(
          "aria-label",
          `${tile.label}: busy ${tile.busy.text}, memory ${tile.memory.text}, ` +
            `temperature ${tile.temperature.text}${slows}, power ${tile.power.text}${holder ? `, ${holder.spoken}` : ""}.${note ? ` ${note}.` : ""}`,
        );
      }
    }

    function buildHolderRow(id) {
      const row = buildRow("holder", "holder", HOLDER_COLUMNS);
      Object.assign(row, { indexes: [], cardMemory: [], shownCards: "", shownSettings: "[]" });
      onPoint(row.el, (on) => {
        view.pointedHolder = on ? id : null;
        drawMarks();
      });
      row.name = element("span", "holder-name");
      row.own = element("span", "holder-own", "you");
      row.own.title = "The account DeckTerm runs as";
      row.account.append(row.name, row.own);
      return row;
    }

    // Cards and settings get new elements only when they are other ones.
    function drawHolderCards(row, held) {
      const indexes = held.map(({ index }) => index);
      if (indexes.join() !== row.shownCards) {
        row.shownCards = indexes.join();
        row.indexes = indexes;
        row.cardMemory = held.map(() => element("span", "holder-card-memory"));
        row.cards.replaceChildren(
          ...held.map((card, place) => {
            const el = cardName("holder-card", card);
            el.append(row.cardMemory[place]);
            return el;
          }),
        );
      }
      held.forEach(({ memory }, place) => write(row.cardMemory[place], memory));
    }

    function drawHolderSettings(row, settings) {
      const next = JSON.stringify(settings);
      if (next === row.shownSettings) return;
      row.shownSettings = next;
      row.settings.replaceChildren(
        ...settings.map(({ name, value }) => {
          const el = element("span", "holder-setting");
          el.title = `${name} ${value}`;
          el.append(element("span", "holder-setting-name", name), element("span", "holder-setting-value", value));
          return el;
        }),
      );
    }

    function drawHolders() {
      const holders = view.summary?.holders;
      const next = data.holderRows(holders);
      // The list goes with its last row, which may have the keyboard.
      if (next.length === 0) leavePlace(view.ui.holders);
      const rows = arrange(view.ui.holderList, view.ui.rows, next.map(({ id }) => id), buildHolderRow);
      // Nothing says that the pointer left a row that is gone.
      if (!view.ui.rows.has(view.pointedHolder)) view.pointedHolder = null;
      next.forEach((holder, place) => {
        const row = rows[place];
        for (const part of ["who", "model", "memory", "container", "running"]) write(row[part], holder[part]);
        write(row.name, holder.account);
        // What a narrow column cuts.
        row.who.title = holder.who;
        row.model.title = holder.model;
        row.name.title = holder.account;
        row.own.hidden = !holder.own;
        drawHolderCards(row, holder.cards);
        drawHolderSettings(row, holder.settings);
        const line = data.engineLine(view.summary.engines, holder.id);
        row.engine.hidden = line === null;
        write(row.engine, line?.text ?? "");
        row.engine.title = line?.title ?? "";
      });
      view.ui.holderHeads.engine.hidden = rows.every(({ engine }) => engine.hidden);
      drawHolderUsage();
      // Old figures say so in the tiles; the list does it here.
      const old = view.ui.view.dataset.state === "stale" && next.length > 0;
      write(view.ui.holdersNote, old ? `Last read ${data.clockText(holders.atMs)}` : "");
    }

    function buildGroupRow() {
      const row = buildRow("group", "group", GROUP_COLUMNS, { focusable: false });
      row.name = element("span", "group-name");
      row.kind = element("span", "group-kind");
      row.runs = element("span", "group-runs");
      row.who.append(row.name, row.kind, row.runs);
      row.busy = element("span", "group-busy");
      row.processors.append(row.busy);
      row.held = element("span", "group-held");
      row.memory.append(row.held);
      // Stands with the figure that is chosen.
      row.bar = element("span", "group-bar");
      row.fill = element("span", "fill");
      row.bar.append(row.fill);
      return row;
    }

    function drawGroups() {
      const entry = view.ui.panels.get(groupsPanel().series);
      if (!entry) return;
      write(entry.sentence, data.groupsSentence(view.summary));
      const { table, list, rows: shown, names, buttons } = view.ui.groups;
      table.dataset.choice = view.groupChoice;
      names.forEach((name, place) => markRadio(buttons[place], name === view.groupChoice));
      const next = data.groupRows(view.summary, view.groupChoice);
      const rows = arrange(list, shown, next.map(({ id }) => id), buildGroupRow);
      next.forEach(({ who, kind, runs, busy, share, memory, tasks }, place) => {
        const row = rows[place];
        write(row.name, who);
        row.name.title = who;
        write(row.kind, kind);
        row.runs.hidden = runs === null;
        write(row.runs, runs?.text ?? "");
        row.runs.title = runs?.title ?? "";
        write(row.busy, busy);
        write(row.held, memory);
        write(row.tasks, tasks);
        // The columns are called as the choices are.
        const cell = row[view.groupChoice];
        if (!cell.contains(row.bar)) cell.append(row.bar);
        row.bar.hidden = share === null && view.groupChoice === "memory";
        row.fill.style.width = `${share ?? 0}%`;
      });
    }

    function buildFact() {
      const el = element("li", "health-fact");
      const mark = element("span", "health-mark");
      mark.setAttribute("aria-hidden", "true");
      const text = element("span", "health-text");
      el.append(mark, text);
      return { el, mark, text };
    }

    function drawHealth() {
      if (!view.ui.health) return;
      const { factList, facts, list, rows } = view.ui.health;
      const told = data.healthFacts(view.summary);
      const lines = arrange(factList, facts, told.map(({ key }) => key), buildFact);
      told.forEach(({ text, look }, place) => {
        const line = lines[place];
        line.el.dataset.look = String(look);
        write(line.mark, look ? WARNING_SIGN : "");
        write(line.text, text);
      });
      const next = data.sensorRows(view.summary);
      const shown = arrange(list, rows, next.map(({ id }) => id), () => buildRow("sensor", "sensor", SENSOR_COLUMNS, { focusable: false }));
      next.forEach((sensor, place) => {
        const row = shown[place];
        row.el.dataset.near = String(sensor.near);
        for (const part of ["name", "now", "limit", "room"]) write(row[part], sensor[part]);
      });
    }

    // Shows or hides the columns of what a run used, in the head and the rows.
    function showUsage(el, rows, shown) {
      el.dataset.usage = String(shown);
      for (const row of rows) {
        for (const part of USAGE_PARTS) if (row[part]) row[part].hidden = !shown;
      }
    }

    // What the cards of each holder did so far, from its run that is still
    // going: only while the answer about the runs is a fresh one, and only for
    // a holder that has been listed since before it was asked for.
    function drawHolderUsage() {
      const fresh = view.runs !== null && !view.noRuns && runsHoldForMs() >= 0;
      const used = data.holderUsage(view.summary?.holders, fresh ? view.runs : null, (id) => view.listedSince.get(id) <= view.runsAskedAfter);
      showUsage(view.ui.holders, [view.ui.holderHeads, ...view.ui.rows.values()], used !== null);
      if (!used) return;
      for (const [id, row] of view.ui.rows) {
        const { busy, energy, text } = used.get(id);
        write(row.busy, busy);
        write(row.energy, energy);
        row.busy.title = text;
        row.energy.title = text;
      }
    }

    // A card that is pointed at marks its holders' rows, and a row the tiles
    // of its cards.
    function drawMarks() {
      const pointed = view.ui.rows.get(view.pointedHolder)?.indexes ?? [];
      for (const [index, { el }] of view.ui.tiles) el.dataset.lit = String(pointed.includes(index));
      for (const { el, indexes } of view.ui.rows.values()) el.dataset.lit = String(indexes.includes(view.highlighted));
    }

    // The runs to show: those of the chosen range or, until its answer is here,
    // of the range the charts still show; without charts of the one before, unless the
    // new one could not be read.
    const shownRuns = () => {
      const before = asks().history ? view.runsRangeS === view.historyRangeS : view.runsFailedRangeS !== view.rangeS;
      return view.runs && (view.runsRangeS === view.rangeS || before) ? view.runs : null;
    };

    // The charts' own time, so that a moment has one place in both. The answer
    // may be a little newer: the last step of an average began earlier. old: the
    // band goes on to the present, also where the charts have no step for it yet.
    function runRange(answer) {
      const t = view.historyRangeS === view.runsRangeS ? view.history.t : [];
      const [fromS, chartsToS] = t.length > 1 ? [t[0], t.at(-1)] : [answer.fromS, answer.toS];
      const old = runsHoldForMs() < 0;
      const presentS = old ? answer.toS + (now() - view.runsAnsweredAtMs) / 1000 : answer.toS;
      return { rangeS: view.runsRangeS, fromS, toS: Math.max(chartsToS, presentS), old };
    }

    // Calls hover and focus with whether el is under the pointer and whether stop, which
    // is el or a control in it, has the focus.
    function pointAt(el, stop, hover, focus) {
      const on = (target, type, note) =>
        target.addEventListener(type, () => {
          note();
          drawRunMarks();
        });
      on(el, "mouseenter", () => hover(true));
      on(el, "mouseleave", () => hover(false));
      on(stop, "focus", () => focus(true));
      on(stop, "blur", () => focus(false));
    }

    function pointAtRun(el, key, stop = el) {
      pointAt(el, stop, (on) => (view.hoveredRun = on ? key : null), (on) => (view.focusedRun = on ? key : null));
    }

    function drawRuns() {
      const held = doc.activeElement;
      const focused = view.ui.runs.contains(held);
      const inCompare = [view.ui.compareToggle, view.ui.compare].some((part) => part.contains(held));
      const answer = shownRuns();
      const drawn = answer ? { ...runRange(answer), cards: typeof view.mode === "number" ? [view.mode] : cards() } : null;
      const waiting = answer !== null && view.runsRangeS !== view.rangeS;
      view.ui.view.dataset.waitingRuns = String(waiting);
      // A tab without charts waits for the runs only.
      if (!asks().history) view.ui.view.dataset.waiting = String(waiting && asks().runs);
      view.ui.runTexts.clear();
      drawBand(drawn && data.runBand(answer, drawn));
      drawEarlier(drawn ? data.runRows(answer, drawn) : [], {
        truncated: answer?.truncated,
        recordedTruncated: answer?.recordedTruncated,
        usage: data.tellsUsage(answer),
        tokens: data.tellsTokens(answer),
      });
      drawCompare(drawn && data.compareRuns(answer, { figure: view.compareFigure, references, range: drawn }));
      drawHolderUsage();
      // Nothing says that the pointer or the focus left a run that is gone.
      if (!view.ui.runTexts.has(view.hoveredRun)) view.hoveredRun = null;
      if (!view.ui.runTexts.has(view.focusedRun)) view.focusedRun = null;
      drawPlaces();
      if (focused) keepFocus(held, inCompare);
      drawRunMarks();
      drawRunCursor();
      drawOverview();
    }

    // The chosen range, which a narrow window has as a menu.
    function focusRange() {
      const chosen = view.ui.rangeButtons.find(({ tabIndex }) => tabIndex === 0);
      chosen.focus({ preventScroll: true });
      if (doc.activeElement !== chosen) view.ui.rangeMenu.focus({ preventScroll: true });
    }

    // The keyboard was in this panel, on held. A row that only changed its place gets
    // it back. When held is gone or hidden, it goes to the line of the comparison when
    // it was there, else to that of the earlier runs, or to the band when there is none.
    function keepFocus(held, inCompare) {
      const opened = [...view.ui.comparedModels.values()].map((model) => model.opened.el);
      const parts = [
        view.ui.runLanes, view.ui.compareToggle, view.ui.compare, view.ui.compareChoice, ...opened,
        view.ui.runsToggle, view.ui.earlier, view.ui.moreRuns,
      ];
      const isShown = (el) => view.ui.runs.contains(el) && !parts.some((part) => part.hidden && part.contains(el));
      if (isShown(doc.activeElement)) return;
      if (isShown(held)) {
        held.focus({ preventScroll: true });
        return;
      }
      // Not every browser says that the focus left an element that is removed.
      view.focusedRun = null;
      view.focusedConfiguration = null;
      const line = inCompare && !view.ui.compareToggle.hidden ? view.ui.compareToggle : view.ui.runsToggle;
      (line.hidden ? view.ui.runBand : line).focus({ preventScroll: true });
    }

    // band null: there is no answer for this range.
    function drawBand(band) {
      const waiting = view.runsFailedRangeS === view.rangeS ? RUNS_FAILED_TEXT : "Loading";
      const instead = band ? band.empty : waiting;
      const message = instead || band.note;
      write(view.ui.runsMessage, message);
      view.ui.runsMessage.hidden = message === "";
      view.ui.runLanes.hidden = instead !== "";
      view.ui.runsKey.hidden = !band?.unread;
      if (!band) return;
      // The name of that lane is longer than a card's.
      view.ui.runLanes.dataset.recorded = String(band.lanes.some(({ index }) => index === "recorded"));
      write(view.ui.runNote, band.recordedNote);
      view.ui.runNote.hidden = band.recordedNote === "";
      write(view.ui.runEdges[0], band.fromText);
      write(view.ui.runEdges[1], band.toText);
      // The key names the unread stretches: over a segment they take no pointer.
      view.ui.runsKey.title = band.lanes[0]?.unread.map(({ text }) => text).join(" ") ?? "";
      const named = new Map(band.lanes.map((lane) => [lane.index, lane]));
      const focused = view.ui.laneList.contains(doc.activeElement);
      view.ui.laneOrder = arrange(view.ui.laneList, view.ui.lanes, [...named.keys()], (index) => buildLane(named.get(index)));
      band.lanes.forEach((lane, place) => drawLane(view.ui.laneOrder[place], lane));
      drawRunStop(focused);
    }

    // Keeps the band's one stop for the Tab key on a segment that is there. It
    // follows its run; when that is gone, it goes to the neighbour in time.
    // focused: the keyboard was in the band before this drawing.
    function drawRunStop(focused = false) {
      const lanes = view.ui.laneOrder.filter(({ list }) => list.length > 0);
      const lane = lanes.find(({ index }) => index === view.runStop?.index) ?? lanes[0];
      const same = lane?.list.find(({ key }) => key === view.runStop?.key);
      const next = same ?? (view.runStop ? data.nearestInTime(lane?.list ?? [], view.runStop) : lane?.list[0]);
      view.runStop = next ? { ...next, index: lane.index } : null;
      for (const { index, segments } of view.ui.laneOrder) {
        for (const [key, { el }] of segments) {
          el.tabIndex = index === view.runStop.index && key === view.runStop.key ? 0 : -1;
        }
      }
      if (focused && next && !view.ui.laneList.contains(doc.activeElement)) {
        lane.segments.get(next.key).el.focus({ preventScroll: true });
      }
    }

    function onRunKey(event) {
      if (event.altKey || event.ctrlKey || event.metaKey || event.shiftKey || !view.runStop) return;
      const lanes = view.ui.laneOrder.filter(({ list }) => list.length > 0);
      const row = lanes.findIndex(({ index }) => index === view.runStop.index);
      const { list } = lanes[row];
      const place = list.findIndex(({ key }) => key === view.runStop.key);
      const inLane = (to) => [lanes[row], list[to]];
      const inOther = (to) => [lanes[to], lanes[to] && data.nearestInTime(lanes[to].list, view.runStop)];
      const target = {
        ArrowLeft: () => inLane(place - 1),
        ArrowRight: () => inLane(place + 1),
        Home: () => inLane(0),
        End: () => inLane(list.length - 1),
        ArrowUp: () => inOther(row - 1),
        ArrowDown: () => inOther(row + 1),
      }[event.key];
      if (!target) return;
      event.preventDefault();
      const [lane, next] = target();
      if (next) lane.segments.get(next.key).el.focus();
    }

    function buildLane(lane) {
      const el = element("div", "run-lane");
      el.setAttribute("role", "group");
      el.setAttribute("aria-label", lane.label);
      const track = element("div", "run-track");
      // The segments take their colour from here.
      track.style.color = `var(${lane.token})`;
      const gapList = element("div", "run-gaps");
      const segmentList = element("div", "run-segments");
      // What was not read lies over the runs that passed through it, too.
      track.append(segmentList, gapList);
      el.append(cardName("run-card", lane), track);
      // list: the segments as data, in the order of their start.
      return { el, index: lane.index, track, gapList, segmentList, gaps: new Map(), segments: new Map(), list: [] };
    }

    function drawLane(shown, { rows, segments, unread }) {
      shown.list = segments;
      shown.track.style.height = `calc(${rows} * (var(--run-row) + 2px) - 2px)`;
      const gaps = arrange(shown.gapList, shown.gaps, [...unread.keys()], () => {
        const el = element("span", "run-gap");
        el.setAttribute("role", "img");
        return { el };
      });
      unread.forEach(({ left, width, text }, place) => {
        const { el } = gaps[place];
        el.style.left = `min(${left}%, 100% - var(--run-least))`;
        el.style.width = `${width}%`;
        el.setAttribute("aria-label", text);
      });
      const entries = arrange(shown.segmentList, shown.segments, segments.map(({ key }) => key), (key) => {
        const el = button("run-segment", "", () => selectRun(el, key));
        const label = element("span", "run-label");
        el.append(label);
        pointAtRun(el, key);
        el.addEventListener("focus", () => {
          view.runStop = { ...shown.list.find((segment) => segment.key === key), index: shown.index };
          drawRunStop();
        });
        return { el, label };
      });
      segments.forEach(({ key, left, width, row, state, before, label, text }, place) => {
        const { el, label: name } = entries[place];
        // The shortest run is still seen, also at the right edge.
        el.style.left = `min(${left}%, 100% - var(--run-least))`;
        el.style.width = `${width}%`;
        el.style.top = `calc(${row} * (var(--run-row) + 2px))`;
        el.dataset.state = state;
        el.dataset.before = String(before);
        write(name, label);
        el.title = text;
        el.setAttribute("aria-label", text);
        view.ui.runTexts.set(key, text);
      });
    }

    function buildEarlierRow(key) {
      const row = buildRow("earlier-run", "earlier", RUN_COLUMNS);
      pointAtRun(row.el, key);
      row.shownCards = null;
      return row;
    }

    function drawRunCards(row, held, name) {
      const indexes = held.map(({ index }) => index).join();
      if (indexes === row.shownCards) return;
      row.shownCards = indexes;
      if (held.length > 0) row.cards.replaceChildren(...held.map((card) => cardName(name, card)));
      else row.cards.textContent = "n/a";
    }

    // truncated: older runs than these are not in the answer; recordedTruncated: the same
    // of those known from their record alone. usage, tokens: whether the answer says what
    // a run used and what its engine wrote.
    function drawEarlier(all, { truncated = false, recordedTruncated = false, usage = false, tokens = false }) {
      write(view.ui.runsToggleText, `Earlier runs (${all.length}${truncated || recordedTruncated ? "+" : ""})`);
      view.ui.earlierNote.hidden = !recordedTruncated;
      view.ui.earlierKeys = all.map(({ key }) => key);
      // Newer runs do not push the row with the focus off the list.
      const focusedRow = all.findIndex(({ key }) => {
        const row = view.ui.earlierRows.get(key);
        return row !== undefined && row.el === doc.activeElement;
      });
      const next = all.slice(0, Math.max(view.runRowsShown, focusedRow + 1));
      const rows = arrange(view.ui.earlierList, view.ui.earlierRows, next.map(({ key }) => key), buildEarlierRow);
      next.forEach((run, place) => {
        const row = rows[place];
        for (const part of ["who", "model", "started", "ended", "duration", "memory", "source", ...USAGE_PARTS, ...TOKEN_PARTS]) write(row[part], run[part]);
        row.source.hidden = run.source === "";
        drawRunCards(row, run.cards, "earlier-card");
        row.el.title = run.text;
        view.ui.runTexts.set(run.key, run.line);
      });
      view.ui.earlierHeads.source.hidden = next.every(({ source }) => source === "");
      showUsage(view.ui.earlier, [view.ui.earlierHeads, ...rows], usage);
      view.ui.earlier.dataset.tokens = String(tokens);
      for (const row of [view.ui.earlierHeads, ...rows]) {
        for (const part of TOKEN_PARTS) row[part].hidden = !tokens;
      }
      // Most runs are covered: only the others say how far. And not every run
      // has an engine that was read.
      next.forEach(({ covered, wrote }, place) => {
        if (covered === "") rows[place].covered.hidden = true;
        if (wrote === "") rows[place].wrote.hidden = true;
      });
      view.ui.runsSentence = usage ? `${RUNS_SENTENCE} ${USAGE_SENTENCE}` : RUNS_SENTENCE;
      view.ui.moreRuns.hidden = all.length <= next.length;
    }

    // compared: what data.compareRuns() answers; null: there is nothing to compare.
    function drawCompare(compared) {
      view.ui.compared = compared;
      const models = compared?.models ?? [];
      const all = models.flatMap(({ configurations }) => configurations);
      view.ui.comparedRuns = new Map(all.map(({ key, runKeys }) => [key, runKeys]));
      // Before a row is removed: its focus can be reported as lost while it goes, and
      // the runs are lit anew then.
      if (!view.ui.comparedRuns.has(view.hoveredConfiguration)) view.hoveredConfiguration = null;
      if (!view.ui.comparedRuns.has(view.focusedConfiguration)) view.focusedConfiguration = null;
      if (!compared) return;
      write(view.ui.compareToggleText, compared.line);
      drawCompareChoice(compared);
      const figure = compared.choices.find(({ name }) => name === compared.figure).label;
      const groups = new Map(models.map((group) => [group.key, group]));
      const shown = arrange(view.ui.compareModels, view.ui.comparedModels, [...groups.keys()], (key) => buildComparedModel(groups.get(key)));
      models.forEach((group, place) => drawComparedModel(shown[place], group, { figure, labels: compared.recorded }));
      const { sentences } = compared;
      const lines = arrange(view.ui.compareSentences, view.ui.sentences, [...sentences.keys()], () => ({ el: element("p", "compare-sentence") }));
      sentences.forEach((text, place) => write(lines[place].el, text));
      view.ui.compareChoice.hidden = models.length === 0;
    }

    // Other buttons only when there are other figures to choose from. The keyboard
    // stays on its figure, or goes to the chosen one when its own is not offered.
    function drawCompareChoice({ figure, choices }) {
      const names = choices.map(({ name }) => name);
      const renewed = names.join() !== view.ui.compareNames.join();
      const focused = view.ui.compareNames[view.ui.compareButtons.indexOf(doc.activeElement)];
      if (renewed) {
        const choose = (name) => {
          view.compareFigure = name;
          drawRuns();
        };
        const radios = buildRadios(
          "compare-choices",
          "compare-choice",
          "What is compared",
          choices.map(({ name, label }) => ({ label, choose: () => choose(name) })),
        );
        view.ui.compareNames = names;
        view.ui.compareButtons = radios.buttons;
        view.ui.compareChoice.replaceChildren(radios.el);
      }
      choices.forEach(({ name }, place) => markRadio(view.ui.compareButtons[place], name === figure));
      if (!renewed || !focused) return;
      const next = names.includes(focused) ? focused : figure;
      view.ui.compareButtons[names.indexOf(next)].focus({ preventScroll: true });
    }

    // said: the figure's name, and whether the runs have labels.
    function drawComparedModel(shown, { note, scale, configurations }, said) {
      write(shown.note, note);
      shown.note.hidden = note === "";
      drawScaleEnds(shown.scale, scale);
      const rows = arrange(shown.list, shown.rows, configurations.map(({ key }) => key), (key) => buildConfiguration(key, shown.opened.el.id));
      configurations.forEach((configuration, place) => {
        const row = rows[place];
        for (const part of ["runs", "middle", "range", "against"]) write(row[part], configuration[part]);
        write(row.spreadText, configuration.spread);
        write(row.apart, configuration.apart);
        write(row.name, configuration.label);
        row.name.title = configuration.title;
        row.name.setAttribute("aria-expanded", String(configuration.key === view.openedConfiguration));
        drawStrip(row, configuration.strip, scale);
      });
      const opened = configurations.find(({ key }) => key === view.openedConfiguration);
      shown.opened.el.hidden = !opened;
      if (opened) drawOpened(shown.opened, opened, said);
    }

    function drawScaleEnds({ el, ends }, scale) {
      el.hidden = scale === null;
      ends.forEach((end, place) => write(end, scale?.[place] ?? ""));
    }

    function buildConfiguration(key, openedId) {
      const row = buildRow("compare-row", "compare", COMPARE_COLUMNS, { focusable: false });
      row.name = button("compare-name", "", () => {
        view.openedConfiguration = view.openedConfiguration === key ? null : key;
        drawRuns();
      });
      row.name.setAttribute("aria-controls", openedId);
      row.who.append(row.name);
      row.spreadText = element("span", "compare-spread-text");
      row.apart = element("span", "compare-apart");
      row.spread.append(row.spreadText, row.apart);
      row.strip.setAttribute("aria-hidden", "true");
      row.track = element("span", "compare-track");
      row.bar = element("span", "compare-bar");
      row.mark = element("span", "compare-mark");
      row.dotList = element("span", "compare-dots");
      row.dots = new Map();
      row.track.append(row.bar, row.mark, row.dotList);
      // For the narrow window's cards, which show no head.
      row.scale = buildScaleEnds();
      row.strip.append(row.track, row.scale.el);
      const set = (on) => (on ? key : null);
      pointAt(row.el, row.name, (on) => (view.hoveredConfiguration = set(on)), (on) => (view.focusedConfiguration = set(on)));
      return row;
    }

    // strip: null when no run counts.
    function drawStrip(row, strip, scale) {
      row.track.hidden = strip === null;
      drawScaleEnds(row.scale, strip && scale);
      if (!strip) return;
      row.bar.style.left = `${strip.left}%`;
      row.bar.style.width = `${strip.width}%`;
      row.mark.style.left = `${strip.middle}%`;
      const dots = arrange(row.dotList, row.dots, strip.dots.map(({ key }) => key), () => ({ el: element("span", "compare-dot") }));
      strip.dots.forEach(({ left, apart }, place) => {
        dots[place].el.style.left = `${left}%`;
        dots[place].el.dataset.apart = String(apart);
      });
    }

    function drawOpened(shown, { label, settings, isReference, list }, { figure, labels }) {
      shown.el.setAttribute("aria-label", label);
      shown.table.setAttribute("aria-label", `Runs of ${label}`);
      write(shown.title, label);
      drawHolderSettings(shown, settings);
      shown.none.hidden = settings.length > 0;
      // It stays in place, and so does the keyboard that pressed it.
      write(shown.reference, isReference ? "This is the reference" : "Compare against this");
      shown.reference.setAttribute("aria-disabled", String(isReference));
      write(shown.heads.figure, figure);
      shown.table.dataset.labels = String(labels);
      shown.heads.label.hidden = !labels;
      const rows = arrange(shown.list, shown.rows, list.map(({ key }) => key), buildComparedRun);
      list.forEach((run, place) => {
        const row = rows[place];
        write(row.open, run.started);
        row.open.title = run.text;
        for (const part of ["label", "figure", "steady", "said"]) write(row[part], run[part]);
        row.label.hidden = !labels;
        row.said.hidden = run.said === "";
        row.figure.dataset.label = figure;
        drawRunCards(row, run.cards, "compared-card");
        view.ui.runTexts.set(run.key, run.text);
      });
    }

    function buildComparedRun(key) {
      const row = buildRow("compared-run", "compared", COMPARED_COLUMNS, { focusable: false });
      row.open = button("compared-open", "", () => selectRun(row.open, key));
      row.started.append(row.open);
      row.shownCards = null;
      pointAtRun(row.el, key, row.open);
      return row;
    }

    function showMoreRuns() {
      const before = view.ui.earlierRows.size;
      const focused = doc.activeElement === view.ui.moreRuns;
      view.runRowsShown += RUN_ROWS;
      drawRuns();
      // The button took the focus with it.
      if (focused && view.ui.moreRuns.hidden) view.ui.earlierList.children[before]?.focus();
    }

    // A run that ended is shown in the list of them, whatever hides it there.
    function selectRun(el, key) {
      // Not every browser gives the focus to a button that is pressed.
      el.focus({ preventScroll: true });
      const place = view.ui.earlierKeys.indexOf(key);
      if (place === -1) return;
      view.earlierOpen = true;
      view.runRowsShown = Math.max(view.runRowsShown, Math.ceil((place + 1) / RUN_ROWS) * RUN_ROWS);
      drawRuns();
      reveal(view.ui.earlierRows.get(key).el);
    }

    // From the first tab to a run: as a press on its segment in the band, or, without one,
    // at its row in the list. A choice of one card may hide its lane.
    function openRun(key) {
      showTab("measuring");
      const segmentOf = () => [...view.ui.lanes.values()].find(({ segments }) => segments.has(key))?.segments.get(key).el;
      if (!segmentOf() && typeof view.mode === "number") setMode("cards");
      const segment = segmentOf();
      if (segment) {
        selectRun(segment, key);
        if (!view.ui.earlierKeys.includes(key)) reveal(segment);
      } else if (view.ui.earlierKeys.includes(key)) {
        selectRun(view.ui.runsToggle, key);
        view.ui.earlierRows.get(key).el.focus({ preventScroll: true });
      }
    }

    // Scrolls the Monitor, and nothing around it, as far as el needs.
    function reveal(el) {
      const { top, bottom } = el.getBoundingClientRect();
      const above = view.ui.bar.getBoundingClientRect().bottom - top;
      const below = bottom - view.ui.view.getBoundingClientRect().bottom;
      if (above > 0) view.ui.view.scrollTop -= above + REVEAL_MARGIN_PX;
      else if (below > 0) view.ui.view.scrollTop += below + REVEAL_MARGIN_PX;
    }

    // The runs to light: the one that is pointed at, or all of a configuration. The
    // pointer goes before the focus.
    function pointedRuns() {
      if (view.hoveredRun !== null) return [view.hoveredRun];
      if (view.hoveredConfiguration !== null) return view.ui.comparedRuns.get(view.hoveredConfiguration) ?? [];
      if (view.focusedRun !== null) return [view.focusedRun];
      return view.ui.comparedRuns.get(view.focusedConfiguration) ?? [];
    }

    // A run is one thing on all its lanes and in the tables. What it is stands
    // below the lanes too: a title shows neither to the keyboard nor to a finger.
    // Of a configuration nothing is said there: more lines would move its row away
    // from the pointer.
    function drawRunMarks() {
      const pointed = pointedRuns();
      const pointedRun = view.hoveredRun ?? (view.hoveredConfiguration === null ? view.focusedRun : null);
      const lists = [
        view.ui.earlierRows,
        ...[...view.ui.lanes.values()].map(({ segments }) => segments),
        ...[...view.ui.comparedModels.values()].map(({ opened }) => opened.rows),
      ];
      for (const list of lists) {
        for (const [key, { el }] of list) el.dataset.lit = String(pointed.includes(key));
      }
      // That the runs are old counts for each of them.
      const failed = view.runsFailedRangeS === null ? "" : RUNS_FAILED_TEXT;
      const text = view.ui.runTexts.get(pointedRun) ?? (failed ? "" : view.ui.runsSentence);
      write(view.ui.runText, [failed, text].filter(Boolean).join(" "));
    }

    function drawRunCursor() {
      const answer = shownRuns();
      const at = answer && view.historyRangeS === view.runsRangeS && view.cursor !== null ? view.history.t[view.cursor] : undefined;
      view.ui.runCursor.hidden = at === undefined;
      if (at !== undefined) view.ui.runCursor.style.left = `${data.shareOfRange(at, runRange(answer))}%`;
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

    function drawChart(entry) {
      if (!view.history) return;
      const keys = keysNow()[entry.panel.series];
      // Without cards their panels are hidden; without engines or filesystems
      // theirs is empty.
      if (keys.length === 0 && data.isCardPanel(entry.panel)) return;
      const input = data.chartInput(entry.panel, {
        keys,
        history: view.history,
        summary: view.summary,
        runs: shownRuns(),
        volumes: view.volumes,
        mode: view.mode,
        // Only the cards' panels have a line per card.
        highlighted: data.isCardPanel(entry.panel) ? view.highlighted : null,
        top: entry.top,
      });
      entry.top = input.top;
      entry.chart.setData(input);
      drawLimit(entry);
    }

    // The name of the line across the chart; says whether it is another one now.
    function drawLimit({ panel, limit }) {
      const text = data.limitsFor(panel, { summary: view.summary, mode: view.mode, highlighted: view.highlighted })[0]?.label ?? "";
      if (limit.textContent === text) return false;
      write(limit, text);
      limit.hidden = text === "";
      return true;
    }

    function drawLegend(entry) {
      const keys = keysNow()[entry.panel.series];
      const items = data.legendFor(entry.panel, {
        keys,
        history: view.history,
        index: view.cursor,
        summary: view.summary,
        runs: shownRuns(),
        volumes: view.volumes,
      });
      // An engine's line takes its name and its look from who is on its port.
      const looks = ({ label, title, token, sample }) => JSON.stringify([label, title, token, sample]);
      const same = (item) => entry.lines.get(item.key)?.looks === looks(item);
      if (items.length !== entry.lines.size || !items.every(same)) {
        entry.lines.clear();
        entry.legend.replaceChildren(
          ...items.map((item) => {
            const { key, card, mark, token, label, title, sample } = item;
            const el = element("span", "legend-entry");
            const signs = [];
            if (mark) signs.push(element("span", "mark", mark));
            if (sample) {
              signs.push(element("span", "legend-sample"));
              signs.at(-1).style.background = sample;
            }
            for (const sign of signs) sign.style.color = `var(${token})`;
            const name = element("span", "legend-label", label);
            name.title = title;
            const value = element("span", "legend-value");
            const span = element("span", "legend-span");
            const detail = element("span", "legend-detail");
            el.append(...signs, name, value, span, detail);
            if (card !== null) {
              el.addEventListener("mouseenter", () => setHighlight(card));
              el.addEventListener("mouseleave", () => setHighlight(null));
            }
            entry.lines.set(key, { looks: looks(item), value, span, detail });
            return el;
          }),
        );
      }
      for (const { key, text, span, detail } of items) {
        const line = entry.lines.get(key);
        write(line.value, text);
        write(line.span, span);
        write(line.detail, detail);
        line.detail.hidden = detail === "";
      }
    }

    // What a chart says in place of lines.
    function drawNote({ panel, note }) {
      const keys = keysNow()[panel.series];
      const drawn = (view.history?.series || []).some(
        ({ key, avg }) => keys.includes(key) && avg.some((value) => value !== null),
      );
      // Which engines ran in the range is known by its runs.
      const named = panel !== data.ENGINE_PANEL || view.noRuns || view.runsRangeS === view.rangeS;
      const text = drawn ? "" : missingText(named && isAnswered(keys), panel.nothing);
      write(note, text);
      note.hidden = text === "";
    }

    // Is the history that is here the one of these keys and the chosen range?
    const isAnswered = (keys) => view.historyRangeS === view.rangeS && keys.every((key) => view.historyKeys.includes(key));

    // Why there is no figure of the history.
    function missingText(answered, nothing = "No data in this range") {
      // The newest try counts: an older answer with nothing in it is no longer what is known.
      if (view.historyFailed && !historyRequest.busy()) return "The history could not be read. Trying again.";
      return answered ? nothing : "Loading";
    }

    function drawEnergy() {
      const { energy } = view.ui;
      const { el, value, row, legend, apart, hint, bars, cards: lines, texts } = energy;
      const shown = view.energyShown;
      const text = shown?.value ?? "n/a";
      write(value, text);
      el.setAttribute("aria-label", `${data.ENERGY_PANEL.title}: ${text}`);
      energy.words = [view.energyFailed ? ENERGY_FAILED_TEXT : "", shown?.note].filter(Boolean).join(" ") || "Loading";
      // Those of another range stand back until the new ones are here.
      el.dataset.waiting = String(shown !== null && view.energyRangeS !== view.rangeS);

      const focused = row.contains(doc.activeElement);
      const next = shown?.known ? shown.bars : [];
      row.hidden = next.length === 0;
      row.setAttribute("aria-label", `Energy per ${data.barSpan(view.energyRangeS) ?? "hour"}`);
      texts.clear();
      const entries = arrange(row, bars, next.map(({ key }) => key), buildEnergyBar);
      next.forEach(({ key, state, share, text: name, label }, place) => {
        const bar = entries[place];
        texts.set(key, name);
        bar.el.dataset.state = state;
        bar.el.title = name;
        bar.el.setAttribute("aria-label", name);
        // At least nothing is not nothing: its mark stays without a height.
        bar.fill.hidden = !share && state !== "least";
        bar.fill.style.height = `${share ?? 0}%`;
        bar.gap.hidden = state !== "unknown";
        write(bar.label, label);
      });
      if (!texts.has(energy.stop)) energy.stop = next[0]?.key ?? null;
      // Nothing says that the pointer or the focus left a bar that is gone.
      if (!texts.has(energy.hovered)) energy.hovered = null;
      if (!texts.has(energy.focused)) energy.focused = null;
      drawEnergyStop();
      if (focused && !row.contains(doc.activeElement)) (bars.get(energy.stop)?.el ?? el).focus({ preventScroll: true });

      // Only with a line per card in the charts is each told here.
      const list = view.mode === "cards" ? (shown?.cards ?? []) : [];
      const cells = arrange(legend, lines, list.map(({ index }) => index), (index) => {
        const { mark, token, label } = list.find((card) => card.index === index);
        const entry = element("span", "legend-entry");
        const sign = element("span", "mark", mark);
        sign.style.color = `var(${token})`;
        const amount = element("span", "legend-value");
        entry.append(sign, element("span", "legend-label", label), amount);
        entry.addEventListener("mouseenter", () => setHighlight(index));
        entry.addEventListener("mouseleave", () => setHighlight(null));
        return { el: entry, amount };
      });
      list.forEach(({ text: told, title }, place) => {
        write(cells[place].amount, told);
        cells[place].el.title = title;
      });
      hint.hidden = view.mode === "cards" || !shown?.known;
      legend.hidden = !hint.hidden;
      apart.hidden = list.length === 0 || !shown.apart;
      drawEnergyNote();
    }

    function buildEnergyBar(key) {
      const el = element("div", "energy-bar");
      el.setAttribute("role", "img");
      const track = element("span", "energy-track");
      const fill = element("span", "energy-fill");
      const gap = element("span", "energy-gap", "?");
      const label = element("span", "energy-label");
      track.append(fill, gap);
      el.append(track, label);
      const on = (type, note) =>
        el.addEventListener(type, () => {
          note();
          drawEnergyNote();
        });
      on("mouseenter", () => (view.ui.energy.hovered = key));
      on("mouseleave", () => (view.ui.energy.hovered = null));
      on("blur", () => (view.ui.energy.focused = null));
      on("focus", () => {
        view.ui.energy.focused = key;
        view.ui.energy.stop = key;
        drawEnergyStop();
      });
      return { el, fill, gap, label };
    }

    function drawEnergyStop() {
      for (const [key, { el }] of view.ui.energy.bars) el.tabIndex = key === view.ui.energy.stop ? 0 : -1;
    }

    // The bar that is pointed at in words: a title shows neither to the keyboard
    // nor to a finger.
    function drawEnergyNote() {
      const { note, texts, hovered, focused, words } = view.ui.energy;
      write(note, texts.get(hovered ?? focused) ?? words);
    }

    function onEnergyKey(event) {
      if (event.altKey || event.ctrlKey || event.metaKey || event.shiftKey) return;
      const { bars, stop } = view.ui.energy;
      const list = [...view.ui.energy.texts.keys()];
      const place = list.indexOf(stop);
      const target = { ArrowLeft: place - 1, ArrowRight: place + 1, Home: 0, End: list.length - 1 }[event.key];
      if (target === undefined) return;
      event.preventDefault();
      bars.get(list[target])?.el.focus();
    }

    function drawWaiting() {
      drawControls();
      // Lines of another range stay, stepped back, until the new ones are here.
      if (asks().history) view.ui.view.dataset.waiting = String(view.historyRangeS !== null && view.historyRangeS !== view.rangeS);
      for (const entry of panelsHere()) drawNote(entry);
      drawEnergy();
      drawRuns();
    }

    function drawLegends() {
      for (const entry of panelsHere()) drawLegend(entry);
      const at = view.cursor === null ? null : (view.history?.t[view.cursor] ?? null);
      view.ui.view.dataset.cursor = String(at !== null);
      write(view.ui.time, at === null ? "Values now" : data.momentText(at, { stepS: view.history.stepS, rangeS: view.historyRangeS }));
      drawRunCursor();
    }

    // The charts of the other tabs are drawn when their tab is shown.
    function drawHistory() {
      for (const entry of panelsHere()) drawChart(entry);
      drawLegends();
      drawWaiting();
    }

    // The top of an automatic axis only grows, until other lines are drawn.
    // server: whether all panels get other lines, or only the cards'.
    function startAxes({ server = true } = {}) {
      view.cursor = null;
      for (const entry of view.ui.panels.values()) {
        if (server || data.isCardPanel(entry.panel)) entry.top = null;
      }
    }

    // ------------------------------------------------------------- choosing

    function setMode(next) {
      view.mode = next;
      startAxes({ server: false });
      drawTiles();
      drawValues();
      drawHistory();
      void askHistory();
    }

    function setRange(seconds) {
      if (seconds === view.rangeS) return;
      view.rangeS = seconds;
      view.runRowsShown = RUN_ROWS;
      view.eventRowsShown = EVENT_ROWS;
      void askHistory();
      drawEvents();
    }

    // The chart, the table and the value of who uses the server change together.
    function setGroupChoice(name) {
      if (name === view.groupChoice) return;
      view.groupChoice = name;
      const entry = view.ui.panels.get(groupsPanel().series);
      entry.panel = groupsPanel();
      entry.top = null;
      drawGroups();
      drawValues();
      drawHistory();
      void askHistory();
    }

    function setHighlight(index) {
      if (index === view.highlighted) return;
      view.highlighted = index;
      drawMarks();
      if (!view.history) return;
      for (const entry of view.ui.panels.values()) {
        if (!data.isCardPanel(entry.panel)) continue;
        // Cards with limits of their own: the highlighted one's is drawn.
        if (drawLimit(entry)) drawChart(entry);
        else entry.chart.highlight(index === null ? null : data.cardKey(entry.panel, index));
      }
    }

    function moveCursor(entry, index) {
      // The charts behind an enlarged one keep older samples, and charts that
      // were emptied have none.
      if (!view.ui || !isHere(entry.panel.series) || entry.el.hidden || view.historyRangeS === null || index === view.cursor) return;
      view.cursor = index;
      drawLegends();
    }

    // focus: false when nobody pressed a button, so the keyboard stays where it is.
    function setEnlarged(series, { focus = true } = {}) {
      const entry = view.ui.panels.get(series ?? view.enlarged);
      if (series !== null) view.ui.scrollTop = view.ui.view.scrollTop;
      view.enlarged = series;
      view.ui.view.dataset.enlarged = String(series !== null);
      for (const { panel, enlarge } of view.ui.panels.values()) {
        const large = view.enlarged === panel.series;
        enlarge.setAttribute("aria-label", large ? "Back to all charts" : `Enlarge ${panel.title}`);
        enlarge.title = large ? "Back to all charts (Esc)" : "Enlarge";
        const name = large ? "minimize-2" : "maximize-2";
        if (enlarge.dataset.icon !== name) {
          enlarge.dataset.icon = name;
          enlarge.replaceChildren(icon(name, large ? "⤡" : "⤢"));
          drawIcons(enlarge);
        }
      }
      drawPlaces();
      drawLook();
      drawEvents();
      if (energyDue()) void askEnergy();
      view.ui.view.scrollTop = series === null ? view.ui.scrollTop : 0;
      resize();
      if (focus) entry.enlarge.focus();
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
      if (view.enlarged !== null) setEnlarged(null, { focus: false });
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
      drawHistory();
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
      setHighlight(null);
      view.cursor = null;
      view.pointedHolder = null;
      view.hoveredRun = null;
      view.focusedRun = null;
      view.hoveredConfiguration = null;
      view.focusedConfiguration = null;
      Object.assign(view.ui.energy, { hovered: null, focused: null });
      drawMarks();
      drawRunMarks();
      drawEnergyNote();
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
      if (view.enlarged !== null && view.enlarged !== series) setEnlarged(null);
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
      } else if (view.enlarged !== null) setEnlarged(null);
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
        drawWaiting();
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
