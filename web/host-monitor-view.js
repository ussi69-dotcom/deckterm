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

    // The elements in the page; null while closed.
    let ui = null;
    // The one line that is left when there is nothing to show for good.
    let ended = null;
    // The shown tab. It stays the chosen one until the page is loaded anew.
    let tab = "overview";
    // This server does not tell the runs; that stays so until the page is loaded anew.
    let noRuns = fetchRuns === null;
    // The same for what happened.
    let noEvents = fetchEvents === null;
    // And for the energy.
    let noEnergy = fetchEnergy === null;
    // The configuration that was chosen as the reference of a group, which is a model or
    // an axis of one: the group's key -> its own. Also kept until the page is loaded anew.
    const references = new Map();
    let pollTimer = null;
    // The pause the waiting timer was set with.
    let pollEveryMs = null;
    let calledTimer = null;
    let runsTimer = null;
    let eventsTimer = null;

    let summary;
    let missed;
    // Every card seen since opening, so one that disappears keeps its place:
    // index -> { gpu, atMs } of its last reading.
    let seen;
    let history;
    // What the history answers: its range (null: nothing yet) and its keys.
    let historyRangeS;
    let historyKeys;
    let historyFailed;
    let historyAskedAtMs;
    // The lines of who uses the server and of its health that the last request asked
    // for; null: one that will have them all is still to be sent.
    let laterLinesAsked;
    // What was asked for and has no answer yet: { rangeS, keys }, with keys null while it
    // waits for the runs that name the engines; null: nothing is on its way.
    let historyComing;
    // All of this for each tab with charts that was left: what it had is drawn when it is
    // shown again (keepHistory).
    let keptHistories;
    // Counts the times the history was asked for: an older one that still waits
    // for the runs gives way.
    let historyTurn = 0;
    // The newest answer about the runs, and the range it is for.
    let runs;
    let runsRangeS;
    // The range of the newest request when that failed, else null.
    let runsFailedRangeS;
    let runsAskedAtMs;
    let runsAskedRangeS;
    // When the newest answer came, and the timer for the moment it gets old.
    let runsAnsweredAtMs;
    // The same of the events.
    let events;
    let eventsRangeS;
    let eventsFailedRangeS;
    let eventsAskedAtMs;
    let eventsAskedRangeS;
    let eventsAnsweredAtMs;
    // The newest answer about the energy as the panel shows it (null: none), and the
    // range it is for; whether the newest request failed; when and what was asked.
    let energyShown;
    let energyRangeS;
    let energyFailed;
    let energyAskedAtMs;
    let energyAsked;
    // The list of events: whether it is open, and how many rows it has.
    let eventsOpen;
    let eventRowsShown;
    // The summaries so far; the one since which each holder has been listed
    // without a break, by id; and how many there were when the newest answer
    // about the runs was asked for. A holder that came back is another run.
    let summariesTaken;
    let listedSince;
    let runsAskedAfter;
    // Who held the cards when they were asked for.
    let runsAskedOf;
    // The run under the pointer and the one with the focus, by key, or null.
    let hoveredRun;
    let focusedRun;
    // The segment that is the band's one stop for the Tab key: { index, key,
    // left, width } of its lane, its run and its place; null before the first.
    let runStop;
    // Whether this server reads engines, as far as it has said.
    let readsEngines;
    // The panels it has figures for beside the usual ones, and the filesystems of
    // the newest answer that names them: their lines stay while it cannot say.
    let extras;
    let volumes;
    // Which of data.GROUP_PANELS is shown, and the families the history has.
    let groupChoice;
    let families;
    // The panel a toolbar figure asked for before the first answer, which may
    // bring it and puts more above it; and where the view stood after that, with
    // or without a jump: elsewhere means that somebody has scrolled since.
    let calledSeries;
    let calledTop;
    // The list of earlier runs: whether it is open, and how many rows it has.
    let earlierOpen;
    let runRowsShown;
    // The comparison: whether it is open, the figure that was chosen (null: none yet),
    // and by their keys the configuration that is opened and those under the pointer
    // and with the focus.
    let compareOpen;
    let compareFigure;
    let openedConfiguration;
    let hoveredConfiguration;
    let focusedConfiguration;
    let mode;
    let rangeS;
    let highlighted;
    // The holder whose row is pointed at, by id, or null.
    let pointedHolder;
    // The step under the shared cursor, or null.
    let cursor;
    let enlarged;
    let shownState;

    function noHistory() {
      history = null;
      historyRangeS = null;
      historyKeys = [];
      historyFailed = false;
      historyAskedAtMs = -Infinity;
      laterLinesAsked = null;
      historyComing = null;
    }

    function reset() {
      summary = null;
      missed = 0;
      seen = new Map();
      noHistory();
      keptHistories = new Map();
      runs = null;
      runsRangeS = null;
      runsFailedRangeS = null;
      runsAskedAtMs = -Infinity;
      runsAskedRangeS = null;
      runsAnsweredAtMs = -Infinity;
      events = null;
      eventsRangeS = null;
      eventsFailedRangeS = null;
      eventsAskedAtMs = -Infinity;
      eventsAskedRangeS = null;
      eventsAnsweredAtMs = -Infinity;
      energyShown = null;
      energyRangeS = null;
      energyFailed = false;
      energyAskedAtMs = -Infinity;
      energyAsked = null;
      eventsOpen = true;
      eventRowsShown = EVENT_ROWS;
      summariesTaken = 0;
      listedSince = new Map();
      runsAskedAfter = 0;
      runsAskedOf = "";
      hoveredRun = null;
      focusedRun = null;
      runStop = null;
      readsEngines = false;
      extras = [];
      volumes = [];
      groupChoice = "processors";
      families = [];
      calledSeries = null;
      calledTop = null;
      earlierOpen = false;
      runRowsShown = RUN_ROWS;
      compareOpen = false;
      compareFigure = null;
      openedConfiguration = null;
      hoveredConfiguration = null;
      focusedConfiguration = null;
      mode = "cards";
      rangeS = data.RANGES.find((range) => range.initial).seconds;
      highlighted = null;
      pointedHolder = null;
      cursor = null;
      enlarged = null;
      shownState = "";
    }

    // ------------------------------------------------------------ requests

    const intervalMs = () => summary?.intervalMs || DEFAULT_INTERVAL_MS;
    const cards = () => [...seen.keys()].sort((a, b) => a - b);
    const groupsPanel = () => data.GROUP_PANELS[groupChoice];
    // The tabs there are now, what the shown one asks for, and whether a part is on it.
    const offered = () => tabs.tabsFor(summary, { tellsRuns: !noRuns });
    const asks = () => tabs.asksOf(tab);
    const isHere = (series) => tabs.tabOf(series) === tab;
    const panelsHere = () => [...ui.panels.values()].filter(({ panel }) => isHere(panel.series));
    const keysNow = () =>
      data.keysFor({
        mode,
        cards: cards(),
        ports: readsEngines ? data.enginePorts(summary, runs) : null,
        extras,
        volumes,
        groups: summary?.groups ? { panel: groupsPanel(), families } : null,
      });
    // Those of the shown tab's panels: only they are asked for.
    const keysHere = () => Object.entries(keysNow()).flatMap(([series, keys]) => (isHere(series) ? keys : []));
    // The lines that a later summary may bring.
    const laterLines = () => {
      const keys = keysNow();
      return [groupsPanel(), ...data.HEALTH_PANELS].flatMap(({ series }) => (isHere(series) && keys[series]) || []);
    };
    // Is there one that the last request did not have?
    const newLaterLines = () => laterLinesAsked !== null && laterLines().some((key) => !laterLinesAsked.includes(key));
    const refused = (answers) => answers.some(({ status }) => status === 401 || status === 403);

    async function askSummary() {
      const answers = await summaryRequest.send((signal) => [fetchSummary({ signal })]);
      if (!answers || !ui) return;
      if (refused(answers)) return finish(REFUSED_TEXT);
      const [{ ok, body }] = answers;
      if (ok && body?.enabled === false) return finish(OFF_TEXT);
      if (!ok || body?.enabled !== true) {
        missed += 1;
        drawReading();
        return;
      }
      missed = 0;
      const first = summary === null;
      const newCards = takeSummary(body);
      // The first pause was planned before the server had said its interval.
      if (intervalMs() !== pollEveryMs) arm();
      if (first || newCards || newLaterLines()) void askHistory();
    }

    // Says whether it names a card that was not known before.
    function takeSummary(next) {
      // Who scrolled on meanwhile stays there.
      if (calledTop !== null && ui.view.scrollTop !== calledTop) calledSeries = null;
      summary = next;
      summariesTaken += 1;
      noteHolders();
      const before = seen.size;
      for (const gpu of next.gpus || []) {
        const { live } = data.tiles({ gpus: [gpu] })[0];
        if (live) seen.set(gpu.index, { gpu, atMs: next.atMs });
        else seen.set(gpu.index, { gpu, atMs: seen.get(gpu.index)?.atMs ?? null });
      }
      offerTabs();
      // Somebody else switched it: the question has no object any more.
      if (Boolean(next.quiet) === ui.askedQuiet) ui.confirm.hidden = true;
      readsEngines = data.readsEngines(next, readsEngines);
      extras = data.extraPanels(next);
      volumes = next.volumes?.list ?? volumes;
      placePanel(data.ENGINE_PANEL, readsEngines, ui.enginePanels);
      for (const panel of data.EXTRA_PANELS) placePanel(panel, extras.includes(panel), ui.extraPanels, "host.load");
      families = next.groups?.recorded.map(({ family }) => family) ?? families;
      placePanel(groupsPanel(), Boolean(next.groups), ui.server, "host.load", buildGroups);
      placeHealth(Boolean(next.health));
      if (seen.size !== before) drawModes();
      drawReading();
      drawHistory();
      if (runsBehind()) void askRuns();
      if (eventsBehind()) void askEvents();
      if (calledSeries !== null) focusSeries(calledSeries);
      return seen.size !== before;
    }

    // null: it is not known who holds the cards, which is not nobody.
    const holderIds = () =>
      tabs.knowsHolders(summary, { missedPolls: missed }) ? (summary.holders?.list ?? []).map(({ id }) => id).sort().join() : null;

    // A list that is not known lists nobody.
    function noteHolders() {
      const list = summary.holders?.list ?? [];
      listedSince = new Map(list.map(({ id }) => [id, listedSince.get(id) ?? summariesTaken]));
    }

    // The first tab tells of the present: when somebody came or went, or it is not known
    // any more or known again, a long range does not wait for its next turn.
    function runsBehind() {
      return tab === "overview" && runsAskedRangeS !== null && runsAskedOf !== holderIds() && runsDue();
    }

    // The list must not say "still" of what is over: it is asked again at once.
    function eventsBehind() {
      if (noEvents || !asks().events || eventsRequest.busy()) return false;
      return eventsRangeS === rangeS && data.eventsBehind(events, summary);
    }

    // Asks for what the shown tab has over the range: a tab without charts keeps the
    // same pace, and asks for the rest only.
    async function askHistory() {
      historyTurn += 1;
      const turn = historyTurn;
      if (isHidden()) {
        historyAskedAtMs = -Infinity;
        return;
      }
      historyAskedAtMs = now();
      laterLinesAsked = null;
      if (eventsDue()) void askEvents();
      if (energyDue()) void askEnergy();
      const askingRuns = runsDue() ? askRuns() : null;
      if (!asks().history) {
        drawWaiting();
        return;
      }
      // The runs of a new range name the engines that are gone by now: with
      // them known first, one request brings the lines of all.
      if (askingRuns && namesEngines() && runsRangeS !== rangeS) {
        historyRequest.drop();
        historyComing = { rangeS, keys: null };
        drawWaiting();
        await askingRuns;
        if (!ui || turn !== historyTurn) return;
        historyComing = null;
        if (isHidden()) {
          historyAskedAtMs = -Infinity;
          return;
        }
      }
      const askedRangeS = rangeS;
      const askedKeys = keysHere();
      if (askedKeys.length === 0) {
        answerNothing();
        return;
      }
      laterLinesAsked = laterLines();
      historyComing = { rangeS: askedRangeS, keys: askedKeys };
      const asking = historyRequest.send((signal) =>
        data.chunk(askedKeys).map((keys) => fetchHistory(keys, askedRangeS, { signal })),
      );
      drawWaiting();
      const answers = await asking;
      if (!answers || !ui) return;
      historyComing = null;
      if (refused(answers)) return finish(REFUSED_TEXT);
      historyFailed = answers.some(({ ok, body }) => !ok || !Array.isArray(body?.t));
      if (historyFailed) {
        // Asked again with the next summary, whatever the range.
        historyAskedAtMs = -Infinity;
        if (history && historyRangeS !== askedRangeS) dropHistory();
        else drawWaiting();
        return;
      }
      const newRange = historyRangeS !== null && historyRangeS !== askedRangeS;
      history = data.mergeHistories(answers.map(({ body }) => body));
      historyRangeS = askedRangeS;
      historyKeys = askedKeys;
      if (newRange) {
        startAxes();
        // Two names for one motion: a change of the name starts it again.
        ui.view.dataset.fade = ui.view.dataset.fade === "a" ? "b" : "a";
      }
      drawHistory();
    }

    // For another range at once; for the same one not faster than it changes.
    function runsDue() {
      if (noRuns || !asks().runs || cards().length === 0) return false;
      if (runsAskedRangeS !== rangeS) return true;
      return !runsRequest.busy() && now() - runsAskedAtMs >= RUNS_EVERY_MS - TIMER_SLACK_MS;
    }

    async function askRuns() {
      const askedRangeS = rangeS;
      runsAskedAtMs = now();
      runsAskedRangeS = askedRangeS;
      const askedAfter = summariesTaken;
      runsAskedOf = holderIds();
      const answers = await runsRequest.send((signal) => [fetchRuns(askedRangeS, { signal })]);
      if (!answers || !ui) return;
      if (refused(answers)) return finish(REFUSED_TEXT);
      const [{ ok, status, body }] = answers;
      noRuns = status === 404;
      if (noRuns) offerTabs();
      const failed = !ok || !Array.isArray(body?.runs);
      runsFailedRangeS = failed ? askedRangeS : null;
      if (!failed) {
        runs = body;
        runsRangeS = askedRangeS;
        runsAnsweredAtMs = now();
        runsAskedAfter = askedAfter;
      }
      drawRuns();
      waitForOldRuns();
      if (namesEngines()) drawNamedLines();
    }

    // Does the shown tab have the lines of the engines that the runs name?
    const namesEngines = () => readsEngines && isHere(data.ENGINE_PANEL.series);

    // The runs can come behind the history, when the tab was chosen while they were on
    // their way: a line that nobody has asked for yet is asked for now, not with the next
    // turn of a long range.
    function drawNamedLines() {
      const keys = keysHere();
      const { rangeS: comingRangeS, keys: coming } = historyComing ?? {};
      if (comingRangeS === rangeS && (coming === null || keys.every((key) => coming.includes(key)))) return;
      if (runsRangeS === rangeS && !isAnswered(keys)) void askHistory();
      else drawHistory();
    }

    // By the same rules as the runs, also on a server without cards.
    function eventsDue() {
      if (noEvents || !asks().events) return false;
      if (eventsAskedRangeS !== rangeS) return true;
      return !eventsRequest.busy() && now() - eventsAskedAtMs >= EVENTS_EVERY_MS - TIMER_SLACK_MS;
    }

    async function askEvents() {
      const askedRangeS = rangeS;
      eventsAskedAtMs = now();
      eventsAskedRangeS = askedRangeS;
      const answers = await eventsRequest.send((signal) => [fetchEvents(askedRangeS, { signal })]);
      if (!answers || !ui) return;
      if (refused(answers)) return finish(REFUSED_TEXT);
      const [{ ok, status, body }] = answers;
      noEvents = status === 404;
      const failed = !ok || !Array.isArray(body?.concerns) || !Array.isArray(body?.happenings);
      eventsFailedRangeS = failed && !noEvents ? askedRangeS : null;
      if (!failed) {
        events = body;
        eventsRangeS = askedRangeS;
        eventsAnsweredAtMs = now();
      }
      drawEvents();
      waitForOldEvents();
    }

    // Each card is told only where the charts have a line of each too.
    const energyCards = () => (mode === "cards" ? cards() : []);
    const energyQuestion = () => `${rangeS}: ${energyCards()}`;

    // Only while its panel is in view: another question at once, the same one with
    // the points of a short range, and every 30 seconds for one with bars.
    function energyDue() {
      if (noEnergy || !asks().energy || summary === null || isHidden() || cards().length === 0 || enlarged !== null) return false;
      if (energyAsked !== energyQuestion()) return true;
      const hasBars = data.barSpan(rangeS) !== null;
      const { refreshMs } = data.tierFor(rangeS, intervalMs());
      const everyMs = hasBars ? ENERGY_EVERY_MS : energyFailed ? Math.min(ENERGY_EVERY_MS, refreshMs) : refreshMs;
      return !energyRequest.busy() && now() - energyAskedAtMs >= everyMs - TIMER_SLACK_MS;
    }

    async function askEnergy() {
      const askedRangeS = rangeS;
      const question = energyQuestion();
      if (question !== energyAsked) energyFailed = false;
      energyAsked = question;
      energyAskedAtMs = now();
      const edges = data.energyEdges(now() / 1000, askedRangeS);
      const answers = await energyRequest.send((signal) => [fetchEnergy(edges, energyCards(), { signal })]);
      // What was chosen meanwhile, on a hidden page, is asked for when it is due.
      if (!answers || !ui || question !== energyQuestion()) return;
      if (refused(answers)) return finish(REFUSED_TEXT);
      const [{ ok, status, body }] = answers;
      noEnergy = status === 404;
      if (noEnergy) {
        const focused = ui.energy.el.contains(doc.activeElement);
        drawPlaces();
        if (focused) focusRange();
        return;
      }
      energyFailed = !ok || !Array.isArray(body?.stretches);
      if (!energyFailed) {
        energyShown = data.energyPanel(body, { rangeS: askedRangeS });
        energyRangeS = askedRangeS;
      } else if (energyRangeS !== askedRangeS) {
        // Figures of another range must not stand under this one.
        energyShown = null;
        energyRangeS = null;
      }
      drawEnergy();
    }

    // As the runs' answer, and for the same time.
    const eventsHoldForMs = () => holdForMs(eventsAnsweredAtMs, eventsRangeS, eventsFailedRangeS !== null);

    function waitForOldEvents() {
      if (eventsTimer !== null) clearTimer(eventsTimer);
      eventsTimer = null;
      if (noEvents || events === null || eventsHoldForMs() < 0) return;
      eventsTimer = setTimer(() => {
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

    const runsHoldForMs = () => holdForMs(runsAnsweredAtMs, runsRangeS, runsFailedRangeS !== null);

    // Draws the band once more when that time is over; asks for nothing.
    function waitForOldRuns() {
      if (runsTimer !== null) clearTimer(runsTimer);
      runsTimer = null;
      if (noRuns || runs === null || runsHoldForMs() < 0) return;
      runsTimer = setTimer(() => {
        waitForOldRuns();
        drawRuns();
      }, runsHoldForMs() + 1);
    }

    // The chosen range's two ends, without a line.
    function rangeEnds() {
      const nowS = now() / 1000;
      return { t: [nowS - rangeS, nowS], stepS: 0, series: [] };
    }

    // Before another tab is shown: this one keeps what it has. An answer that is still on
    // its way is given up, and asked for on the way back.
    function keepHistory() {
      const askedAtMs = historyComing === null ? historyAskedAtMs : -Infinity;
      historyRequest.drop();
      historyTurn += 1;
      if (asks().history) keptHistories.set(tab, { history, historyRangeS, historyKeys, historyFailed, askedAtMs, laterLinesAsked });
      noHistory();
    }

    // What the shown tab had when it was left; a tab without charts has nothing.
    function takeHistory() {
      const kept = keptHistories.get(tab);
      if (!kept) return;
      ({ history, historyRangeS, historyKeys, historyFailed, askedAtMs: historyAskedAtMs, laterLinesAsked } = kept);
    }

    // Its charts have no line to ask for, which is an answer.
    function answerNothing() {
      historyRequest.drop();
      historyComing = null;
      historyFailed = false;
      historyKeys = [];
      history = { ...rangeEnds(), stepS: data.tierFor(rangeS, intervalMs()).stepS };
      historyRangeS = rangeS;
      drawHistory();
    }

    // The lines of another range must not stand under the one that is chosen
    // now: empty charts over its time take their place.
    function dropHistory() {
      history = rangeEnds();
      historyRangeS = null;
      startAxes();
      drawHistory();
    }

    // Half an interval of slack: a timer that fires a little early must not
    // cost the range a whole interval.
    function historyDue() {
      const { refreshMs } = data.tierFor(rangeS, intervalMs());
      return now() - historyAskedAtMs >= refreshMs - intervalMs() / 2;
    }

    function arm() {
      if (pollTimer !== null) clearTimer(pollTimer);
      pollEveryMs = intervalMs();
      pollTimer = setTimer(tick, pollEveryMs);
    }

    function tick() {
      arm();
      if (isHidden()) return;
      if (summary) drawState();
      if (!summaryRequest.busy()) void askSummary();
      if (summary && !historyRequest.busy() && historyDue()) void askHistory();
      if (energyDue()) void askEnergy();
      // The history of a long range is asked for too rarely to try again with it.
      if (runsFailedRangeS !== null && runsDue()) void askRuns();
      if (eventsFailedRangeS !== null && eventsDue()) void askEvents();
    }

    const mayQuiet = () => Boolean(summary?.mayQuiet) && summary.provider !== "none";

    async function setQuiet(quiet) {
      if (!mayQuiet()) return;
      ui.confirm.hidden = true;
      closeMenu();
      ui.error = "";
      const asking = quietRequest.send(() => [postQuiet(quiet)]);
      drawQuiet();
      drawState();
      const answers = await asking;
      if (!answers || !ui) return;
      if (refused(answers)) return finish(REFUSED_TEXT);
      const [{ ok, body }] = answers;
      if (!ok) ui.error = body?.error || NO_ANSWER_TEXT;
      // What the server says holds, not what was asked for. A summary that was
      // asked for before the switch may still tell the old state.
      if (typeof body?.quiet === "boolean") {
        const { quietState, quietSinceMs } = body;
        summary = { ...summary, quiet: body.quiet, quietState, quietSinceMs };
        // Only a confirmed stop: any other reader may still be reading.
        if (body.quiet && quietState === "on") summary = withoutReadings(summary);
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
      ui.stateText = element("span", "state-text");
      ui.demo = element("span", "demo", "Example data");
      ui.demo.hidden = true;
      ui.stateError = element("span", "state-error");
      ui.announcement = element("span", "announcement");
      ui.announcement.setAttribute("role", "status");
      status.append(dot, ui.stateText, ui.demo, ui.stateError, ui.announcement);
      return status;
    }

    function buildQuiet() {
      ui.quiet = element("div", "quiet");
      ui.quiet.hidden = true;
      ui.more = button("more", "", () => (ui.quiet.dataset.menu === "open" ? closeMenu() : openMenu()));
      ui.more.append(icon("ellipsis", "⋯"));
      ui.more.setAttribute("aria-label", "More");
      ui.more.setAttribute("aria-expanded", "false");
      ui.quietButton = button("quiet-button", "Pause GPU sampling", () => {
        // Resuming goes without a question only when the cards are known to be free.
        if (summary.quiet && data.cardsNow(summary) === "free") void setQuiet(false);
        else askBeforeSwitch(!summary.quiet);
      });
      ui.quiet.append(ui.more, ui.quietButton);
      return ui.quiet;
    }

    function buildConfirm() {
      ui.confirm = element("div", "confirm");
      ui.confirm.hidden = true;
      ui.confirm.setAttribute("role", "group");
      ui.confirmCancel = button("confirm-cancel", "Cancel", cancelSwitch);
      ui.confirmSwitch = button("confirm-pause", "", () => void setQuiet(ui.askedQuiet));
      const actions = element("div", "confirm-actions");
      actions.append(ui.confirmCancel, ui.confirmSwitch);
      ui.confirmText = element("p", "confirm-text");
      ui.confirmRunning = element("p", "confirm-running");
      const words = element("div", "confirm-words");
      words.append(ui.confirmText, ui.confirmRunning);
      ui.confirm.append(words, actions);
      return ui.confirm;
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
      Object.assign(ui, { ranges: el, rangeButtons: buttons });
      ui.rangeMenu = element("select", "range-menu");
      ui.rangeMenu.setAttribute("aria-label", "Time range");
      ui.rangeMenu.append(...data.RANGES.map(({ label, seconds }) => option(seconds, label)));
      ui.rangeMenu.addEventListener("change", () => setRange(Number(ui.rangeMenu.value)));
      return [ui.ranges, ui.rangeMenu];
    }

    function buildControls() {
      const controls = element("div", "controls");
      ui.mode = element("select", "mode");
      ui.mode.setAttribute("aria-label", "What the GPU charts show");
      ui.mode.addEventListener("change", () => {
        const { value } = ui.mode;
        setMode(/^\d+$/.test(value) ? Number(value) : value);
      });
      ui.resolution = element("span", "resolution");
      ui.time = element("span", "time", "Values now");
      controls.append(ui.mode, ...buildRanges(), ui.resolution, ui.time);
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
      const entry = ui.panels.get(series);
      if (wanted === Boolean(entry)) return;
      if (wanted) {
        const el = build(panel);
        parent.append(el);
        startChart(ui.panels.get(series));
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
      if (enlarged !== null && el.contains(ui.panels.get(enlarged).el)) setEnlarged(null, { focus: false });
      if (!el.contains(doc.activeElement)) return;
      if (neighbour === null) focusRange();
      else ui.panels.get(neighbour).enlarge.focus({ preventScroll: true });
    }

    function dropPanel({ panel, chart }) {
      ui.panels.delete(panel.series);
      chart.destroy();
    }

    // How the server itself is, there only while it says so: behind the disks and the
    // network, before who uses it.
    function placeHealth(wanted) {
      if (wanted === (ui.health !== null)) return;
      const entries = () => data.HEALTH_PANELS.map(({ series }) => ui.panels.get(series));
      if (wanted) {
        ui.health = buildHealth();
        ui.server.insertBefore(ui.health.el, ui.panels.get(groupsPanel().series)?.el ?? null);
        entries().forEach(startChart);
        drawIcons(ui.health.el);
        return;
      }
      const { el } = ui.health;
      leavePlace(el, "host.load");
      entries().forEach(dropPanel);
      el.remove();
      ui.health = null;
    }

    function buildPanel(panel) {
      const el = element("section", "panel");
      el.dataset.series = panel.series;
      el.setAttribute("role", "group");
      const header = element("div", "panel-header");
      const value = element("span", "panel-value", "n/a");
      const enlarge = button("enlarge", "", () => {
        calledSeries = null;
        setEnlarged(enlarged === panel.series ? null : panel.series);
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
      ui.panels.set(panel.series, entry);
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
      ui.energy = {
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
      const { frame, sentence } = ui.panels.get(panel.series);
      const names = Object.keys(data.GROUP_PANELS);
      const choices = names.map((name) => ({ label: data.GROUP_PANELS[name].choice, choose: () => setGroupChoice(name) }));
      const radios = buildRadios("groups-choices", "groups-choice", "What the chart and the table show", choices);
      const { table, list, heads } = buildTable("groups", "group-head", panel.title, GROUP_COLUMNS);
      heads.tasks.title = TASKS_TITLE;
      ui.groups = { table, list, rows: new Map(), names, buttons: radios.buttons };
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
      ui.server = element("section", "server");
      const row = element("div", "server-row");
      row.append(element("h3", "server-title", "Server"));
      ui.serverValues = ["CPU", "Memory", "Load"].map((label) => {
        const item = element("span", "server-item");
        const value = element("span", "server-value", "n/a");
        item.append(element("span", "server-label", label), value);
        row.append(item);
        return value;
      });
      ui.serverPanels = element("div", "server-panels");
      ui.serverPanels.append(...data.PANELS.filter(data.isServerPanel).map(buildPanel));
      ui.extraPanels = element("div", "extra-panels");
      ui.server.append(row, ui.serverPanels, ui.extraPanels);
      return ui.server;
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
      ui.holdersNote = element("span", "holders-note");
      header.append(ui.holdersNote);
      const { table, list, heads } = buildTable("holders", "holder-head", "Holders", HOLDER_COLUMNS);
      Object.assign(ui, { holders: el, holderList: list, holderHeads: heads });
      el.append(table);
      return el;
    }

    // The runs that ended, behind a line that opens them.
    function buildEarlier() {
      ui.runsToggle = button("runs-toggle", "", () => {
        earlierOpen = !earlierOpen;
        drawPlaces();
      });
      ui.runsToggleText = element("span", "runs-toggle-text");
      ui.runsToggle.append(icon("chevron-right", "▸"), ui.runsToggleText);
      ui.earlier = element("div", "earlier");
      ui.earlier.id = "host-monitor-earlier";
      ui.runsToggle.setAttribute("aria-controls", ui.earlier.id);
      const { table, list, heads } = buildTable("earlier", "earlier-cell", "Earlier runs", RUN_COLUMNS);
      Object.assign(ui, { earlierList: list, earlierHeads: heads });
      ui.moreRuns = button("more-runs", "Show more", showMoreRuns);
      ui.earlierNote = element("p", "earlier-note", data.RECORDED_CUT_TEXT);
      ui.earlierNote.hidden = true;
      ui.earlier.append(table, ui.moreRuns, ui.earlierNote);
      return [ui.runsToggle, ui.earlier];
    }

    // The configurations beside each other, behind a line that opens them: the choice
    // of the figure, a table per group and what is to be said of them.
    function buildCompare() {
      ui.compareToggle = button("compare-toggle", "", () => {
        compareOpen = !compareOpen;
        drawPlaces();
      });
      ui.compareToggleText = element("span", "compare-toggle-text");
      ui.compareToggle.append(icon("chevron-right", "▸"), ui.compareToggleText);
      ui.compare = element("div", "compare");
      ui.compare.id = "host-monitor-compare";
      ui.compareToggle.setAttribute("aria-controls", ui.compare.id);
      ui.compareChoice = element("div", "compare-choice-row");
      ui.compareModels = element("div", "compare-models");
      ui.compareSentences = element("div", "compare-sentences");
      ui.compare.append(ui.compareChoice, ui.compareModels, ui.compareSentences);
      return [ui.compareToggle, ui.compare];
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
      ui.openedCount += 1;
      el.id = `host-monitor-compared-${ui.openedCount}`;
      el.setAttribute("role", "group");
      const title = element("p", "compared-title");
      const settings = element("div", "compared-settings");
      const none = element("p", "compared-none", "No settings were recorded.");
      const reference = button("compared-reference", "", () => {
        references.set(group, openedConfiguration);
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
      ui.runs = el;
      ui.runsKey = element("span", "runs-key", "Not read");
      header.append(ui.runsKey);
      // Plain groups: the arrow keys work here without a role that promises
      // more. This one takes the focus when the last segment goes (keepFocus).
      ui.runBand = element("div", "run-band");
      ui.runBand.setAttribute("role", "group");
      ui.runBand.setAttribute("aria-label", "Runs per card");
      ui.runBand.tabIndex = -1;
      ui.runBand.addEventListener("keydown", onRunKey);
      ui.runsMessage = element("p", "runs-message");
      ui.runLanes = element("div", "run-lanes");
      ui.laneList = element("div", "run-list");
      const over = element("div", "run-over");
      over.setAttribute("aria-hidden", "true");
      ui.runCursor = element("span", "run-cursor");
      ui.runCursor.hidden = true;
      over.append(ui.runCursor);
      const edges = element("div", "run-edges");
      ui.runEdges = [element("span", "run-edge"), element("span", "run-edge")];
      edges.append(...ui.runEdges);
      ui.runNote = element("p", "run-note");
      ui.runNote.hidden = true;
      ui.runText = element("p", "run-text", RUNS_SENTENCE);
      const plot = element("div", "run-plot");
      plot.append(ui.laneList, over);
      ui.runLanes.append(plot, edges, ui.runNote, ui.runText);
      ui.runBand.append(ui.runsMessage, ui.runLanes);
      el.append(ui.runBand, ...buildCompare(), ...buildEarlier());
      return el;
    }

    // What needs a look in full: one line, and one sentence per thing.
    function buildLook() {
      ui.look = element("section", "look");
      ui.look.hidden = true;
      ui.look.setAttribute("aria-label", "What needs a look");
      const line = element("p", "look-line");
      ui.lookMark = element("span", "look-mark");
      ui.lookMark.setAttribute("aria-hidden", "true");
      ui.lookText = element("span", "look-text");
      line.append(ui.lookMark, ui.lookText);
      ui.lookList = element("ul", "look-list");
      ui.lookList.setAttribute("aria-label", "Things that need a look");
      ui.look.append(line, ui.lookList);
      return ui.look;
    }

    // What happened in the range, behind a line that opens it.
    function buildEvents() {
      ui.events = element("section", "events");
      ui.events.hidden = true;
      ui.events.setAttribute("aria-label", "Events");
      ui.eventsToggle = button("events-toggle", "", () => {
        eventsOpen = !eventsOpen;
        drawEvents();
      });
      ui.eventsToggleText = element("span", "events-toggle-text");
      ui.eventsToggle.append(icon("chevron-right", "▸"), ui.eventsToggleText);
      ui.eventsBox = element("div", "events-box");
      ui.eventsBox.id = "host-monitor-events";
      ui.eventsToggle.setAttribute("aria-controls", ui.eventsBox.id);
      ui.eventsMessage = element("p", "events-message");
      const { table, list } = buildTable("events", "event-head", "Events", EVENT_COLUMNS);
      Object.assign(ui, { eventsTable: table, eventsList: list });
      ui.moreEvents = button("more-events", "Show more", showMoreEvents);
      ui.eventsBox.append(ui.eventsMessage, table, ui.moreEvents);
      ui.events.append(ui.eventsToggle, ui.eventsBox);
      return ui.events;
    }

    // Who has the cards and what needs a look first, each a way to its place.
    function buildLine() {
      const line = element("div", "line");
      line.setAttribute("role", "group");
      line.setAttribute("aria-label", "Now");
      ui.lineCards = button("line-cards", "", () => {
        openPlace(tabs.cardsPart(summary, { missedPolls: missed }).tab === "cards" ? data.CARDS_PLACE : data.HOLDERS_PLACE);
      });
      ui.lineLook = button("line-look", "", () => openConcern(tabs.lookPart(summary, { missedPolls: missed }).panel));
      ui.lineMark = element("span", "look-mark");
      ui.lineMark.setAttribute("aria-hidden", "true");
      ui.lineText = element("span", "line-text");
      ui.lineLook.append(ui.lineMark, ui.lineText);
      ui.lineMore = button("line-more", "", openEvents);
      line.append(buildStatus(), buildQuiet(), ui.lineCards, ui.lineLook, ui.lineMore);
      return line;
    }

    function buildTabs() {
      ui.tabList = element("div", "tabs");
      ui.tabList.setAttribute("role", "tablist");
      ui.tabList.setAttribute("aria-label", "Monitor");
      ui.tabList.addEventListener("keydown", onTabKey);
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
        ui.tabButtons.set(id, el);
        ui.tabPanels.set(id, panel);
      }
      ui.tabList.append(...ui.tabButtons.values());
      return ui.tabList;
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
      ui.overview = Object.fromEntries(Object.keys(HEADINGS).map((name) => [name, part(name)]));
      const { running, look, server } = ui.overview;
      ui.moreGoing = button("overview-more-runs", "", () => showTab("measuring"));
      running.el.append(ui.moreGoing);
      ui.allConcerns = button("overview-all", "", openEvents);
      look.el.append(ui.allConcerns);
      ui.serverLine = button("overview-server-line", "", () => showTab("server"));
      ui.serverMark = element("span", "look-mark");
      ui.serverMark.setAttribute("aria-hidden", "true");
      ui.serverText = element("span", "overview-text");
      ui.serverLine.append(ui.serverMark, ui.serverText);
      server.none.hidden = true;
      server.list.append(ui.serverLine);
      return Object.values(ui.overview).map(({ el }) => el);
    }

    // What a tab says while none of its parts is there.
    function buildEmpty(id) {
      const el = element("p", "empty");
      el.hidden = true;
      ui.empty.set(id, el);
      return el;
    }

    function build() {
      ui = {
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
      ui.view = element("div", "view");
      ui.bar = element("div", "bar");
      ui.controls = buildControls();
      ui.bar.append(buildLine(), buildConfirm(), buildTabs(), ui.controls);
      ui.tileRow = element("div", "tiles", "Loading");
      ui.tileRow.setAttribute("role", "group");
      ui.tileRow.setAttribute("aria-label", "Cards");
      // It takes the focus from a sentence that leads here, as the holders do.
      ui.tileRow.tabIndex = -1;
      ui.gpuPanels = element("div", "gpu-panels");
      ui.gpuPanels.append(...data.PANELS.filter((panel) => !data.isServerPanel(panel)).map(buildPanel));
      ui.enginePanels = element("div", "engine-panels");
      const parts = {
        overview: [buildEmpty("overview"), ...buildOverview()],
        measuring: [buildEmpty("measuring"), buildRuns()],
        services: [buildEmpty("services"), buildHolders(), ui.enginePanels],
        cards: [ui.tileRow, ui.gpuPanels],
        server: [buildServer(), buildEnergy()],
        events: [buildEmpty("events"), buildLook(), buildEvents()],
      };
      for (const [id, panel] of ui.tabPanels) panel.append(...parts[id]);
      const content = element("div", "content");
      content.append(...ui.tabPanels.values());
      ui.view.append(ui.bar, content);
      drawTabs();
      ui.view.addEventListener("keydown", onKeydown);
      ui.view.addEventListener("click", (event) => {
        if (!ui?.quiet.contains(event.target)) closeMenu();
      });
      root.replaceChildren(ui.view);
      for (const entry of ui.panels.values()) startChart(entry);
      drawIcons(ui.view);
      // The bar gets another row with the question of the switch, or a longer state.
      ui.topObserver = typeof ResizeObserver === "function" ? new ResizeObserver(measureTop) : null;
      ui.topObserver?.observe(ui.bar);
    }

    // -------------------------------------------------------------- drawing

    function drawState() {
      const line = data.stateLine(summary, { missedPolls: missed, nowMs: now() });
      const next = JSON.stringify([line, ui.error]);
      if (next === shownState) return;
      const before = ui.view.dataset.state;
      shownState = next;
      ui.view.dataset.state = line.kind;
      write(ui.stateText, line.text);
      write(ui.stateError, ui.error);
      ui.demo.hidden = !line.demo;
      // Only a change of state is worth interrupting someone who listens.
      if (before && before !== "loading" && before !== line.kind) write(ui.announcement, line.text);
      if (ui.error) write(ui.announcement, ui.error);
      onState?.({ ...line, error: ui.error });
    }

    function drawQuiet() {
      const usable = mayQuiet();
      ui.quiet.hidden = !usable;
      if (!usable) {
        ui.confirm.hidden = true;
        closeMenu();
      }
      const words = CARDS_TEXT[data.cardsNow(summary)];
      write(ui.confirmRunning, words);
      ui.confirmRunning.hidden = !words;
      write(ui.quietButton, summary?.quiet ? "Resume GPU sampling" : "Pause GPU sampling");
      ui.quietButton.disabled = quietRequest.busy();
    }

    // Everything the newest summary changes.
    function drawReading() {
      drawState();
      drawQuiet();
      ui.view.dataset.cards = summary?.provider === "none" && seen.size === 0 ? "none" : "some";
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
      for (const [id, el] of ui.tabButtons) {
        el.hidden = !ids.includes(id);
        el.setAttribute("aria-selected", String(id === tab));
        el.tabIndex = id === tab ? 0 : -1;
      }
      for (const [id, el] of ui.tabPanels) el.hidden = id !== tab;
      ui.view.dataset.tab = tab;
      ui.controls.hidden = tab === "overview";
      ui.mode.hidden = ui.view.dataset.cards === "none" || !MODE_TABS.includes(tab);
      ui.resolution.hidden = !asks().history;
      ui.time.hidden = !asks().history;
    }

    function drawLine() {
      const held = doc.activeElement;
      const who = tabs.cardsPart(summary, { missedPolls: missed });
      const look = tabs.lookPart(summary, { missedPolls: missed });
      ui.lineCards.hidden = who === null;
      write(ui.lineCards, who?.text ?? "");
      ui.lineCards.title = who?.title ?? "";
      ui.lineLook.hidden = look === null;
      ui.lineLook.dataset.clear = String(look?.clear ?? true);
      // What a narrow line cuts.
      ui.lineLook.title = look?.text ?? "";
      write(ui.lineMark, look?.clear ? "✓" : WARNING_SIGN);
      write(ui.lineText, look?.text ?? "");
      ui.lineMore.hidden = !look?.more;
      write(ui.lineMore, look?.more ? `+${look.more} more` : "");
      keepKeyboard(held);
    }

    // The keyboard was on held: when that is gone or hidden now, the shown tab gets it.
    function keepKeyboard(held) {
      if (!held || held === doc.body) return;
      const { cards: rows, running, look } = ui.overview;
      const parts = [
        ...ui.tabPanels.values(), ...ui.tabButtons.values(), ui.controls, ui.mode, ui.lineCards, ui.lineLook, ui.lineMore,
        rows.el, running.el, look.el, ui.moreGoing, ui.allConcerns,
      ];
      if (parts.some((part) => part.hidden && part.contains(held))) focusTab();
    }

    function focusTab() {
      ui.tabButtons.get(tab).focus({ preventScroll: true });
    }

    // The runs as they are of the present: none once they are too old for that.
    const runsNow = () => (runs !== null && !noRuns && runsHoldForMs() >= 0 ? runs : null);

    function drawOverview() {
      const held = doc.activeElement;
      const { cards: ofCards, running, look, server } = ui.overview;
      const inside = Object.values(ui.overview).some(({ el }) => el.contains(held));
      const line = data.stateLine(summary, { missedPolls: missed, nowMs: now() });
      const reported = new Set((summary?.gpus ?? []).map(({ index }) => index));
      const lost = offered().includes("cards") ? cards().filter((index) => !reported.has(index)) : [];
      const told = overview(summary, runsNow(), {
        missedPolls: missed,
        rangeS: runsRangeS,
        lost: lost.map((index) => ({
          gpu: { ...seen.get(index).gpu, ...NO_FIGURES },
          note: tileNote({ index, live: false }, false, line),
        })),
      });
      // Before the first summary nothing is told of, not even that it is not known.
      ofCards.el.hidden = summary === null || told.cards === null;
      running.el.hidden = ofCards.el.hidden || noRuns;
      look.el.hidden = summary === null;
      server.el.hidden = summary === null;
      drawOverviewCards(ofCards, told.cards ?? []);
      drawOverviewRuns(running, told.running);
      drawOverviewLook(look, told.look);
      server.el.dataset.state = told.server.state;
      write(ui.serverMark, { fine: "✓", look: WARNING_SIGN }[told.server.state] ?? "");
      write(ui.serverText, told.server.text);
      ui.serverLine.setAttribute("aria-label", `${told.server.text}. Opens Server.`);
      drawEmpty("overview", summary === null ? line.text : "");
      if (!inside) return;
      // A row that only changed its place gets the keyboard back.
      const stays = Object.values(ui.overview).some(({ el }) => el.contains(held));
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
      ui.moreGoing.hidden = more === 0;
      write(ui.moreGoing, more === 0 ? "" : `and ${more} more`);
      ui.moreGoing.setAttribute("aria-label", `and ${more} more. Opens Measuring.`);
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
      ui.allConcerns.hidden = all === 0;
      write(ui.allConcerns, `All ${all}`);
      ui.allConcerns.setAttribute("aria-label", `All ${all}. Opens Events.`);
    }

    function drawEmpty(id, text) {
      const el = ui.empty.get(id);
      write(el, text);
      el.hidden = text === "";
    }

    // Why a tab has none of its parts to show.
    function drawEmpties() {
      const waiting = summary === null ? data.stateLine(null, { missedPolls: missed }).text : "Loading";
      const words = {
        measuring: () => {
          if (!ui.runs.hidden) return "";
          return summary && cards().length === 0 ? "Runs are read with the cards, and no card is known here" : waiting;
        },
        services: () => {
          if (!ui.holders.hidden) return "";
          if (summary === null) return waiting;
          if (summary.holders === undefined) return "";
          return tabs.knowsHolders(summary, { missedPolls: missed }) ? "No process is listed on the cards" : "Who holds the cards is not known now";
        },
        events: () => {
          if (!ui.look.hidden || !ui.events.hidden) return "";
          return summary && noEvents ? "This server does not tell what happened" : waiting;
        },
      };
      for (const [id, wordsOf] of Object.entries(words)) drawEmpty(id, enlarged === null ? wordsOf() : "");
    }

    function drawLook() {
      const line = data.watchLine(summary, { missedPolls: missed });
      const focused = ui.look.contains(doc.activeElement);
      ui.look.hidden = line === null || enlarged !== null;
      if (line) writeLook(line);
      drawEmpties();
      // The sentences took the keyboard with them.
      if (focused && (ui.look.hidden || ui.lookList.hidden || !ui.look.contains(doc.activeElement))) focusRange();
    }

    // How much of the view what stays on top covers: the line, the tabs and the controls.
    const topHeight = () => ui.bar.offsetHeight;

    // Tells the style sheet the height it cannot know: where what is scrolled to must end.
    function measureTop() {
      if (ui) ui.view.style.setProperty("--host-monitor-top", `${topHeight()}px`);
    }

    function writeLook({ text, items }) {
      ui.look.dataset.clear = String(items.length === 0);
      write(ui.lookMark, items.length === 0 ? "✓" : WARNING_SIGN);
      write(ui.lookText, text);
      const rows = arrange(ui.lookList, ui.looks, items.map(({ id }) => id), () => {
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
      ui.lookList.hidden = items.length === 0;
    }

    // From a sentence to the part it is about, and the keyboard with it: to the
    // button of a chart's panel, else to the part itself. One that is not there now
    // leaves it where it is, and the top of its tab is shown.
    function openPlace(series) {
      focusSeries(series);
      if (!isHere(series)) return;
      const place = placeOf(series);
      if (!place || place.hidden) ui.view.scrollTop = 0;
      else (ui.panels.get(series)?.enlarge ?? place).focus({ preventScroll: true });
    }

    // To the top of Events, and the keyboard to the first thing that needs a look, when
    // there is one.
    function openEvents() {
      showTab("events");
      ui.view.scrollTop = 0;
      const [first] = ui.lookList.children;
      if (first && !ui.look.hidden) (first.children[0] ?? first).focus({ preventScroll: true });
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
      const known = events !== null || eventsFailedRangeS !== null;
      const focused = ui.events.contains(doc.activeElement);
      ui.events.hidden = noEvents || !known || enlarged !== null;
      // It goes for good: the keyboard goes on to what is below it.
      if (focused && noEvents) ui.rangeButtons.find(({ tabIndex }) => tabIndex === 0).focus({ preventScroll: true });
      drawEmpties();
      if (ui.events.hidden) return;
      const failed = eventsFailedRangeS === rangeS;
      // An old answer says nothing of the present, so it is not shown as if it did.
      const old = events !== null && eventsHoldForMs() < 0;
      const told = old ? null : events;
      const all = data.eventRows(told, { rangeS: eventsRangeS, summary, missedPolls: missed });
      const unwatched = data.unwatchedText(told, { rangeS: eventsRangeS });
      const mark = old ? "not known" : data.unwatchedMark(told, { rangeS: eventsRangeS });
      const count = told ? ` (${all.length}${told.truncated ? "+" : ""})` : "";
      write(ui.eventsToggleText, `Events${count}${mark ? ` · ${mark}` : ""}`);
      ui.eventsToggle.setAttribute("aria-expanded", String(eventsOpen));
      ui.eventsBox.hidden = !eventsOpen;
      ui.events.dataset.waiting = String(events !== null && eventsRangeS !== rangeS);
      const nothing = told !== null && all.length === 0 ? `${NO_EVENT_TEXT}.` : "";
      const cut = told?.truncated ? "Only the newest are shown: choose a shorter range." : "";
      const message = [failed ? EVENTS_FAILED_TEXT : "", old ? EVENTS_OLD_TEXT : "", nothing, cut, unwatched].filter(Boolean).join(" ");
      write(ui.eventsMessage, message);
      ui.eventsMessage.hidden = message === "";
      const next = all.slice(0, eventRowsShown);
      const rows = arrange(ui.eventsList, ui.eventRows, next.map(({ key }) => key), buildEventRow);
      next.forEach(({ when, what, held, detail }, place) => {
        const row = rows[place];
        write(row.when, when);
        write(row.sentence, what);
        write(row.detail, detail);
        row.detail.hidden = detail === "";
        write(row.held, held);
      });
      ui.eventsTable.hidden = next.length === 0;
      ui.moreEvents.hidden = all.length <= next.length;
    }

    function showMoreEvents() {
      const focused = doc.activeElement === ui.moreEvents;
      eventRowsShown += EVENT_ROWS;
      drawEvents();
      // The button took the focus with it.
      if (focused && ui.moreEvents.hidden) ui.eventsToggle.focus({ preventScroll: true });
    }

    // What an enlarged panel or a server without cards leaves in view.
    function drawPlaces() {
      const none = ui.view.dataset.cards === "none";
      const serverEnlarged = enlarged !== null && data.isServerPanel(data.panelForSeries(enlarged));
      const noTiles = none || enlarged !== null;
      const noHolders = noTiles || ui.rows.size === 0;
      // Before they are hidden: a browser may take the focus away with that.
      if (noTiles) leavePlace(ui.tileRow);
      if (noHolders) leavePlace(ui.holders);
      ui.tileRow.hidden = noTiles;
      ui.holders.hidden = noHolders;
      ui.compareToggle.hidden = ui.compared === null;
      ui.compareToggle.setAttribute("aria-expanded", String(compareOpen));
      ui.compare.hidden = ui.compareToggle.hidden || !compareOpen;
      ui.runsToggle.hidden = ui.earlierRows.size === 0;
      ui.runsToggle.setAttribute("aria-expanded", String(earlierOpen));
      ui.earlier.hidden = ui.runsToggle.hidden || !earlierOpen;
      // Nothing before the first answer: the server may not know the runs.
      ui.runs.hidden = ui.tileRow.hidden || noRuns || (runs === null && runsFailedRangeS === null);
      ui.gpuPanels.hidden = none || serverEnlarged;
      ui.server.hidden = enlarged !== null && !serverEnlarged;
      for (const [series, { el }] of ui.panels) el.hidden = enlarged !== null && enlarged !== series;
      if (ui.health) {
        // A chart of it that is enlarged stands alone in it.
        const { el, title, factList, table, rows } = ui.health;
        el.hidden = enlarged !== null && !el.contains(ui.panels.get(enlarged).el);
        title.hidden = enlarged !== null;
        factList.hidden = enlarged !== null;
        table.hidden = enlarged !== null || rows.size === 0;
      }
      ui.energy.el.hidden = noEnergy || enlarged !== null || (summary !== null && cards().length === 0);
      // An empty row would take room from the panel in view.
      for (const row of [ui.serverPanels, ui.extraPanels, ui.enginePanels]) row.hidden = [...row.children].every((el) => el.hidden);
      drawEmpties();
    }

    function buildTile(index) {
      const el = button("tile", "", () => setMode(mode === index ? "cards" : index));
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
      const { atMs } = seen.get(tile.index);
      const time = atMs === null ? "" : data.clockText(atMs);
      const parts = line.demo ? ["Example data"] : [];
      if (!reported) parts.push(time ? `Missing since ${time}` : "Missing");
      else if ((!tile.live || line.kind === "stale") && time) parts.push(`Last reading ${time}`);
      return parts.join(" · ");
    }

    function drawTiles() {
      const line = data.stateLine(summary, { missedPolls: missed, nowMs: now() });
      const reported = new Map((summary?.gpus || []).map((gpu) => [gpu.index, gpu]));
      const gpus = cards().map((index) => reported.get(index) ?? { ...seen.get(index).gpu, ...NO_FIGURES });
      if (gpus.length !== ui.tiles.size) {
        for (const { index } of gpus) if (!ui.tiles.has(index)) ui.tiles.set(index, buildTile(index));
        ui.tileRow.replaceChildren(...gpus.map(({ index }) => ui.tiles.get(index).el));
        ui.tileRow.dataset.count = String(gpus.length);
      } else if (gpus.length === 0) {
        write(ui.tileRow, summary ? "No card has reported yet" : line.text);
      }
      for (const tile of data.tiles({ gpus })) {
        const shown = ui.tiles.get(tile.index);
        const note = tileNote(tile, reported.has(tile.index), line);
        const holder = data.holderLine(summary?.holders, tile.index, {
          missing: !reported.has(tile.index),
          memoryUsedBytes: reported.get(tile.index)?.memoryUsedBytes,
          utilPercent: reported.get(tile.index)?.utilPercent,
          powerW: reported.get(tile.index)?.powerW,
          unheld: data.unheldState(summary, tile.index, { missedPolls: missed }),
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
        shown.el.setAttribute("aria-pressed", String(mode === tile.index));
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
        pointedHolder = on ? id : null;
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
      const holders = summary?.holders;
      const next = data.holderRows(holders);
      // The list goes with its last row, which may have the keyboard.
      if (next.length === 0) leavePlace(ui.holders);
      const rows = arrange(ui.holderList, ui.rows, next.map(({ id }) => id), buildHolderRow);
      // Nothing says that the pointer left a row that is gone.
      if (!ui.rows.has(pointedHolder)) pointedHolder = null;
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
        const line = data.engineLine(summary.engines, holder.id);
        row.engine.hidden = line === null;
        write(row.engine, line?.text ?? "");
        row.engine.title = line?.title ?? "";
      });
      ui.holderHeads.engine.hidden = rows.every(({ engine }) => engine.hidden);
      drawHolderUsage();
      // Old figures say so in the tiles; the list does it here.
      const old = ui.view.dataset.state === "stale" && next.length > 0;
      write(ui.holdersNote, old ? `Last read ${data.clockText(holders.atMs)}` : "");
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
      const entry = ui.panels.get(groupsPanel().series);
      if (!entry) return;
      write(entry.sentence, data.groupsSentence(summary));
      const { table, list, rows: shown, names, buttons } = ui.groups;
      table.dataset.choice = groupChoice;
      names.forEach((name, place) => markRadio(buttons[place], name === groupChoice));
      const next = data.groupRows(summary, groupChoice);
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
        const cell = row[groupChoice];
        if (!cell.contains(row.bar)) cell.append(row.bar);
        row.bar.hidden = share === null && groupChoice === "memory";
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
      if (!ui.health) return;
      const { factList, facts, list, rows } = ui.health;
      const told = data.healthFacts(summary);
      const lines = arrange(factList, facts, told.map(({ key }) => key), buildFact);
      told.forEach(({ text, look }, place) => {
        const line = lines[place];
        line.el.dataset.look = String(look);
        write(line.mark, look ? WARNING_SIGN : "");
        write(line.text, text);
      });
      const next = data.sensorRows(summary);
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
      const fresh = runs !== null && !noRuns && runsHoldForMs() >= 0;
      const used = data.holderUsage(summary?.holders, fresh ? runs : null, (id) => listedSince.get(id) <= runsAskedAfter);
      showUsage(ui.holders, [ui.holderHeads, ...ui.rows.values()], used !== null);
      if (!used) return;
      for (const [id, row] of ui.rows) {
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
      const pointed = ui.rows.get(pointedHolder)?.indexes ?? [];
      for (const [index, { el }] of ui.tiles) el.dataset.lit = String(pointed.includes(index));
      for (const { el, indexes } of ui.rows.values()) el.dataset.lit = String(indexes.includes(highlighted));
    }

    // The runs to show: those of the chosen range or, until its answer is here,
    // of the range the charts still show; without charts of the one before, unless the
    // new one could not be read.
    const shownRuns = () => {
      const before = asks().history ? runsRangeS === historyRangeS : runsFailedRangeS !== rangeS;
      return runs && (runsRangeS === rangeS || before) ? runs : null;
    };

    // The charts' own time, so that a moment has one place in both. The answer
    // may be a little newer: the last step of an average began earlier. old: the
    // band goes on to the present, also where the charts have no step for it yet.
    function runRange(answer) {
      const t = historyRangeS === runsRangeS ? history.t : [];
      const [fromS, chartsToS] = t.length > 1 ? [t[0], t.at(-1)] : [answer.fromS, answer.toS];
      const old = runsHoldForMs() < 0;
      const presentS = old ? answer.toS + (now() - runsAnsweredAtMs) / 1000 : answer.toS;
      return { rangeS: runsRangeS, fromS, toS: Math.max(chartsToS, presentS), old };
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
      pointAt(el, stop, (on) => (hoveredRun = on ? key : null), (on) => (focusedRun = on ? key : null));
    }

    function drawRuns() {
      const held = doc.activeElement;
      const focused = ui.runs.contains(held);
      const inCompare = [ui.compareToggle, ui.compare].some((part) => part.contains(held));
      const answer = shownRuns();
      const drawn = answer ? { ...runRange(answer), cards: typeof mode === "number" ? [mode] : cards() } : null;
      const waiting = answer !== null && runsRangeS !== rangeS;
      ui.view.dataset.waitingRuns = String(waiting);
      // A tab without charts waits for the runs only.
      if (!asks().history) ui.view.dataset.waiting = String(waiting && asks().runs);
      ui.runTexts.clear();
      drawBand(drawn && data.runBand(answer, drawn));
      drawEarlier(drawn ? data.runRows(answer, drawn) : [], {
        truncated: answer?.truncated,
        recordedTruncated: answer?.recordedTruncated,
        usage: data.tellsUsage(answer),
        tokens: data.tellsTokens(answer),
      });
      drawCompare(drawn && data.compareRuns(answer, { figure: compareFigure, references, range: drawn }));
      drawHolderUsage();
      // Nothing says that the pointer or the focus left a run that is gone.
      if (!ui.runTexts.has(hoveredRun)) hoveredRun = null;
      if (!ui.runTexts.has(focusedRun)) focusedRun = null;
      drawPlaces();
      if (focused) keepFocus(held, inCompare);
      drawRunMarks();
      drawRunCursor();
      drawOverview();
    }

    // The chosen range, which a narrow window has as a menu.
    function focusRange() {
      const chosen = ui.rangeButtons.find(({ tabIndex }) => tabIndex === 0);
      chosen.focus({ preventScroll: true });
      if (doc.activeElement !== chosen) ui.rangeMenu.focus({ preventScroll: true });
    }

    // The keyboard was in this panel, on held. A row that only changed its place gets
    // it back. When held is gone or hidden, it goes to the line of the comparison when
    // it was there, else to that of the earlier runs, or to the band when there is none.
    function keepFocus(held, inCompare) {
      const opened = [...ui.comparedModels.values()].map((model) => model.opened.el);
      const parts = [ui.runLanes, ui.compareToggle, ui.compare, ui.compareChoice, ...opened, ui.runsToggle, ui.earlier, ui.moreRuns];
      const isShown = (el) => ui.runs.contains(el) && !parts.some((part) => part.hidden && part.contains(el));
      if (isShown(doc.activeElement)) return;
      if (isShown(held)) {
        held.focus({ preventScroll: true });
        return;
      }
      // Not every browser says that the focus left an element that is removed.
      focusedRun = null;
      focusedConfiguration = null;
      const line = inCompare && !ui.compareToggle.hidden ? ui.compareToggle : ui.runsToggle;
      (line.hidden ? ui.runBand : line).focus({ preventScroll: true });
    }

    // band null: there is no answer for this range.
    function drawBand(band) {
      const waiting = runsFailedRangeS === rangeS ? RUNS_FAILED_TEXT : "Loading";
      const instead = band ? band.empty : waiting;
      const message = instead || band.note;
      write(ui.runsMessage, message);
      ui.runsMessage.hidden = message === "";
      ui.runLanes.hidden = instead !== "";
      ui.runsKey.hidden = !band?.unread;
      if (!band) return;
      // The name of that lane is longer than a card's.
      ui.runLanes.dataset.recorded = String(band.lanes.some(({ index }) => index === "recorded"));
      write(ui.runNote, band.recordedNote);
      ui.runNote.hidden = band.recordedNote === "";
      write(ui.runEdges[0], band.fromText);
      write(ui.runEdges[1], band.toText);
      // The key names the unread stretches: over a segment they take no pointer.
      ui.runsKey.title = band.lanes[0]?.unread.map(({ text }) => text).join(" ") ?? "";
      const named = new Map(band.lanes.map((lane) => [lane.index, lane]));
      const focused = ui.laneList.contains(doc.activeElement);
      ui.laneOrder = arrange(ui.laneList, ui.lanes, [...named.keys()], (index) => buildLane(named.get(index)));
      band.lanes.forEach((lane, place) => drawLane(ui.laneOrder[place], lane));
      drawRunStop(focused);
    }

    // Keeps the band's one stop for the Tab key on a segment that is there. It
    // follows its run; when that is gone, it goes to the neighbour in time.
    // focused: the keyboard was in the band before this drawing.
    function drawRunStop(focused = false) {
      const lanes = ui.laneOrder.filter(({ list }) => list.length > 0);
      const lane = lanes.find(({ index }) => index === runStop?.index) ?? lanes[0];
      const same = lane?.list.find(({ key }) => key === runStop?.key);
      const next = same ?? (runStop ? data.nearestInTime(lane?.list ?? [], runStop) : lane?.list[0]);
      runStop = next ? { ...next, index: lane.index } : null;
      for (const { index, segments } of ui.laneOrder) {
        for (const [key, { el }] of segments) {
          el.tabIndex = index === runStop.index && key === runStop.key ? 0 : -1;
        }
      }
      if (focused && next && !ui.laneList.contains(doc.activeElement)) {
        lane.segments.get(next.key).el.focus({ preventScroll: true });
      }
    }

    function onRunKey(event) {
      if (event.altKey || event.ctrlKey || event.metaKey || event.shiftKey || !runStop) return;
      const lanes = ui.laneOrder.filter(({ list }) => list.length > 0);
      const row = lanes.findIndex(({ index }) => index === runStop.index);
      const { list } = lanes[row];
      const place = list.findIndex(({ key }) => key === runStop.key);
      const inLane = (to) => [lanes[row], list[to]];
      const inOther = (to) => [lanes[to], lanes[to] && data.nearestInTime(lanes[to].list, runStop)];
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
          runStop = { ...shown.list.find((segment) => segment.key === key), index: shown.index };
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
        ui.runTexts.set(key, text);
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
      write(ui.runsToggleText, `Earlier runs (${all.length}${truncated || recordedTruncated ? "+" : ""})`);
      ui.earlierNote.hidden = !recordedTruncated;
      ui.earlierKeys = all.map(({ key }) => key);
      // Newer runs do not push the row with the focus off the list.
      const focusedRow = all.findIndex(({ key }) => {
        const row = ui.earlierRows.get(key);
        return row !== undefined && row.el === doc.activeElement;
      });
      const next = all.slice(0, Math.max(runRowsShown, focusedRow + 1));
      const rows = arrange(ui.earlierList, ui.earlierRows, next.map(({ key }) => key), buildEarlierRow);
      next.forEach((run, place) => {
        const row = rows[place];
        for (const part of ["who", "model", "started", "ended", "duration", "memory", "source", ...USAGE_PARTS, ...TOKEN_PARTS]) write(row[part], run[part]);
        row.source.hidden = run.source === "";
        drawRunCards(row, run.cards, "earlier-card");
        row.el.title = run.text;
        ui.runTexts.set(run.key, run.line);
      });
      ui.earlierHeads.source.hidden = next.every(({ source }) => source === "");
      showUsage(ui.earlier, [ui.earlierHeads, ...rows], usage);
      ui.earlier.dataset.tokens = String(tokens);
      for (const row of [ui.earlierHeads, ...rows]) {
        for (const part of TOKEN_PARTS) row[part].hidden = !tokens;
      }
      // Most runs are covered: only the others say how far. And not every run
      // has an engine that was read.
      next.forEach(({ covered, wrote }, place) => {
        if (covered === "") rows[place].covered.hidden = true;
        if (wrote === "") rows[place].wrote.hidden = true;
      });
      ui.runsSentence = usage ? `${RUNS_SENTENCE} ${USAGE_SENTENCE}` : RUNS_SENTENCE;
      ui.moreRuns.hidden = all.length <= next.length;
    }

    // compared: what data.compareRuns() answers; null: there is nothing to compare.
    function drawCompare(compared) {
      ui.compared = compared;
      const models = compared?.models ?? [];
      const all = models.flatMap(({ configurations }) => configurations);
      ui.comparedRuns = new Map(all.map(({ key, runKeys }) => [key, runKeys]));
      // Before a row is removed: its focus can be reported as lost while it goes, and
      // the runs are lit anew then.
      if (!ui.comparedRuns.has(hoveredConfiguration)) hoveredConfiguration = null;
      if (!ui.comparedRuns.has(focusedConfiguration)) focusedConfiguration = null;
      if (!compared) return;
      write(ui.compareToggleText, compared.line);
      drawCompareChoice(compared);
      const figure = compared.choices.find(({ name }) => name === compared.figure).label;
      const groups = new Map(models.map((group) => [group.key, group]));
      const shown = arrange(ui.compareModels, ui.comparedModels, [...groups.keys()], (key) => buildComparedModel(groups.get(key)));
      models.forEach((group, place) => drawComparedModel(shown[place], group, { figure, labels: compared.recorded }));
      const { sentences } = compared;
      const lines = arrange(ui.compareSentences, ui.sentences, [...sentences.keys()], () => ({ el: element("p", "compare-sentence") }));
      sentences.forEach((text, place) => write(lines[place].el, text));
      ui.compareChoice.hidden = models.length === 0;
    }

    // Other buttons only when there are other figures to choose from. The keyboard
    // stays on its figure, or goes to the chosen one when its own is not offered.
    function drawCompareChoice({ figure, choices }) {
      const names = choices.map(({ name }) => name);
      const renewed = names.join() !== ui.compareNames.join();
      const focused = ui.compareNames[ui.compareButtons.indexOf(doc.activeElement)];
      if (renewed) {
        const choose = (name) => {
          compareFigure = name;
          drawRuns();
        };
        const radios = buildRadios(
          "compare-choices",
          "compare-choice",
          "What is compared",
          choices.map(({ name, label }) => ({ label, choose: () => choose(name) })),
        );
        ui.compareNames = names;
        ui.compareButtons = radios.buttons;
        ui.compareChoice.replaceChildren(radios.el);
      }
      choices.forEach(({ name }, place) => markRadio(ui.compareButtons[place], name === figure));
      if (!renewed || !focused) return;
      const next = names.includes(focused) ? focused : figure;
      ui.compareButtons[names.indexOf(next)].focus({ preventScroll: true });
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
        row.name.setAttribute("aria-expanded", String(configuration.key === openedConfiguration));
        drawStrip(row, configuration.strip, scale);
      });
      const opened = configurations.find(({ key }) => key === openedConfiguration);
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
        openedConfiguration = openedConfiguration === key ? null : key;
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
      pointAt(row.el, row.name, (on) => (hoveredConfiguration = set(on)), (on) => (focusedConfiguration = set(on)));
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
        ui.runTexts.set(run.key, run.text);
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
      const before = ui.earlierRows.size;
      const focused = doc.activeElement === ui.moreRuns;
      runRowsShown += RUN_ROWS;
      drawRuns();
      // The button took the focus with it.
      if (focused && ui.moreRuns.hidden) ui.earlierList.children[before]?.focus();
    }

    // A run that ended is shown in the list of them, whatever hides it there.
    function selectRun(el, key) {
      // Not every browser gives the focus to a button that is pressed.
      el.focus({ preventScroll: true });
      const place = ui.earlierKeys.indexOf(key);
      if (place === -1) return;
      earlierOpen = true;
      runRowsShown = Math.max(runRowsShown, Math.ceil((place + 1) / RUN_ROWS) * RUN_ROWS);
      drawRuns();
      reveal(ui.earlierRows.get(key).el);
    }

    // From the first tab to a run: as a press on its segment in the band, or, without one,
    // at its row in the list. A choice of one card may hide its lane.
    function openRun(key) {
      showTab("measuring");
      const segmentOf = () => [...ui.lanes.values()].find(({ segments }) => segments.has(key))?.segments.get(key).el;
      if (!segmentOf() && typeof mode === "number") setMode("cards");
      const segment = segmentOf();
      if (segment) {
        selectRun(segment, key);
        if (!ui.earlierKeys.includes(key)) reveal(segment);
      } else if (ui.earlierKeys.includes(key)) {
        selectRun(ui.runsToggle, key);
        ui.earlierRows.get(key).el.focus({ preventScroll: true });
      }
    }

    // Scrolls the Monitor, and nothing around it, as far as el needs.
    function reveal(el) {
      const { top, bottom } = el.getBoundingClientRect();
      const above = ui.bar.getBoundingClientRect().bottom - top;
      const below = bottom - ui.view.getBoundingClientRect().bottom;
      if (above > 0) ui.view.scrollTop -= above + REVEAL_MARGIN_PX;
      else if (below > 0) ui.view.scrollTop += below + REVEAL_MARGIN_PX;
    }

    // The runs to light: the one that is pointed at, or all of a configuration. The
    // pointer goes before the focus.
    function pointedRuns() {
      if (hoveredRun !== null) return [hoveredRun];
      if (hoveredConfiguration !== null) return ui.comparedRuns.get(hoveredConfiguration) ?? [];
      if (focusedRun !== null) return [focusedRun];
      return ui.comparedRuns.get(focusedConfiguration) ?? [];
    }

    // A run is one thing on all its lanes and in the tables. What it is stands
    // below the lanes too: a title shows neither to the keyboard nor to a finger.
    // Of a configuration nothing is said there: more lines would move its row away
    // from the pointer.
    function drawRunMarks() {
      const pointed = pointedRuns();
      const pointedRun = hoveredRun ?? (hoveredConfiguration === null ? focusedRun : null);
      const lists = [
        ui.earlierRows,
        ...[...ui.lanes.values()].map(({ segments }) => segments),
        ...[...ui.comparedModels.values()].map(({ opened }) => opened.rows),
      ];
      for (const list of lists) {
        for (const [key, { el }] of list) el.dataset.lit = String(pointed.includes(key));
      }
      // That the runs are old counts for each of them.
      const failed = runsFailedRangeS === null ? "" : RUNS_FAILED_TEXT;
      const text = ui.runTexts.get(pointedRun) ?? (failed ? "" : ui.runsSentence);
      write(ui.runText, [failed, text].filter(Boolean).join(" "));
    }

    function drawRunCursor() {
      const answer = shownRuns();
      const at = answer && historyRangeS === runsRangeS && cursor !== null ? history.t[cursor] : undefined;
      ui.runCursor.hidden = at === undefined;
      if (at !== undefined) ui.runCursor.style.left = `${data.shareOfRange(at, runRange(answer))}%`;
    }

    // The value now in every panel's header and in the server's row.
    function drawValues() {
      for (const { panel, el, value } of ui.panels.values()) {
        const text = data.valueNow(panel, summary, mode);
        write(value, text);
        el.setAttribute("aria-label", `${panel.title}, now ${text}`);
      }
      data.PANELS.filter(data.isServerPanel).forEach((panel, place) => {
        write(ui.serverValues[place], data.valueNow(panel, summary, mode));
      });
    }

    function drawModes() {
      const choices = [
        ["cards", "Cards"],
        ["summary", "Summary"],
        ...cards().map((index) => [index, `GPU ${index}`]),
      ];
      ui.mode.replaceChildren(...choices.map(([value, text]) => option(value, text)));
      ui.mode.value = String(mode);
    }

    function drawControls() {
      ui.mode.value = String(mode);
      ui.rangeMenu.value = String(rangeS);
      data.RANGES.forEach(({ seconds }, place) => {
        markRadio(ui.rangeButtons[place], seconds === rangeS);
      });
      const answered = historyRangeS === rangeS;
      const { stepS } = answered ? history : data.tierFor(rangeS, intervalMs());
      write(ui.resolution, data.resolutionText(stepS, intervalMs()));
    }

    function drawChart(entry) {
      if (!history) return;
      const keys = keysNow()[entry.panel.series];
      // Without cards their panels are hidden; without engines or filesystems
      // theirs is empty.
      if (keys.length === 0 && data.isCardPanel(entry.panel)) return;
      const input = data.chartInput(entry.panel, {
        keys,
        history,
        summary,
        runs: shownRuns(),
        volumes,
        mode,
        // Only the cards' panels have a line per card.
        highlighted: data.isCardPanel(entry.panel) ? highlighted : null,
        top: entry.top,
      });
      entry.top = input.top;
      entry.chart.setData(input);
      drawLimit(entry);
    }

    // The name of the line across the chart; says whether it is another one now.
    function drawLimit({ panel, limit }) {
      const text = data.limitsFor(panel, { summary, mode, highlighted })[0]?.label ?? "";
      if (limit.textContent === text) return false;
      write(limit, text);
      limit.hidden = text === "";
      return true;
    }

    function drawLegend(entry) {
      const keys = keysNow()[entry.panel.series];
      const items = data.legendFor(entry.panel, { keys, history, index: cursor, summary, runs: shownRuns(), volumes });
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
      const drawn = (history?.series || []).some(
        ({ key, avg }) => keys.includes(key) && avg.some((value) => value !== null),
      );
      // Which engines ran in the range is known by its runs.
      const named = panel !== data.ENGINE_PANEL || noRuns || runsRangeS === rangeS;
      const text = drawn ? "" : missingText(named && isAnswered(keys), panel.nothing);
      write(note, text);
      note.hidden = text === "";
    }

    // Is the history that is here the one of these keys and the chosen range?
    const isAnswered = (keys) => historyRangeS === rangeS && keys.every((key) => historyKeys.includes(key));

    // Why there is no figure of the history.
    function missingText(answered, nothing = "No data in this range") {
      // The newest try counts: an older answer with nothing in it is no longer what is known.
      if (historyFailed && !historyRequest.busy()) return "The history could not be read. Trying again.";
      return answered ? nothing : "Loading";
    }

    function drawEnergy() {
      const { energy } = ui;
      const { el, value, row, legend, apart, hint, bars, cards: lines, texts } = energy;
      const shown = energyShown;
      const text = shown?.value ?? "n/a";
      write(value, text);
      el.setAttribute("aria-label", `${data.ENERGY_PANEL.title}: ${text}`);
      energy.words = [energyFailed ? ENERGY_FAILED_TEXT : "", shown?.note].filter(Boolean).join(" ") || "Loading";
      // Those of another range stand back until the new ones are here.
      el.dataset.waiting = String(shown !== null && energyRangeS !== rangeS);

      const focused = row.contains(doc.activeElement);
      const next = shown?.known ? shown.bars : [];
      row.hidden = next.length === 0;
      row.setAttribute("aria-label", `Energy per ${data.barSpan(energyRangeS) ?? "hour"}`);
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
      const list = mode === "cards" ? (shown?.cards ?? []) : [];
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
      hint.hidden = mode === "cards" || !shown?.known;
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
      on("mouseenter", () => (ui.energy.hovered = key));
      on("mouseleave", () => (ui.energy.hovered = null));
      on("blur", () => (ui.energy.focused = null));
      on("focus", () => {
        ui.energy.focused = key;
        ui.energy.stop = key;
        drawEnergyStop();
      });
      return { el, fill, gap, label };
    }

    function drawEnergyStop() {
      for (const [key, { el }] of ui.energy.bars) el.tabIndex = key === ui.energy.stop ? 0 : -1;
    }

    // The bar that is pointed at in words: a title shows neither to the keyboard
    // nor to a finger.
    function drawEnergyNote() {
      const { note, texts, hovered, focused, words } = ui.energy;
      write(note, texts.get(hovered ?? focused) ?? words);
    }

    function onEnergyKey(event) {
      if (event.altKey || event.ctrlKey || event.metaKey || event.shiftKey) return;
      const { bars, stop } = ui.energy;
      const list = [...ui.energy.texts.keys()];
      const place = list.indexOf(stop);
      const target = { ArrowLeft: place - 1, ArrowRight: place + 1, Home: 0, End: list.length - 1 }[event.key];
      if (target === undefined) return;
      event.preventDefault();
      bars.get(list[target])?.el.focus();
    }

    function drawWaiting() {
      drawControls();
      // Lines of another range stay, stepped back, until the new ones are here.
      if (asks().history) ui.view.dataset.waiting = String(historyRangeS !== null && historyRangeS !== rangeS);
      for (const entry of panelsHere()) drawNote(entry);
      drawEnergy();
      drawRuns();
    }

    function drawLegends() {
      for (const entry of panelsHere()) drawLegend(entry);
      const at = cursor === null ? null : (history?.t[cursor] ?? null);
      ui.view.dataset.cursor = String(at !== null);
      write(ui.time, at === null ? "Values now" : data.momentText(at, { stepS: history.stepS, rangeS: historyRangeS }));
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
      cursor = null;
      for (const entry of ui.panels.values()) {
        if (server || data.isCardPanel(entry.panel)) entry.top = null;
      }
    }

    // ------------------------------------------------------------- choosing

    function setMode(next) {
      mode = next;
      startAxes({ server: false });
      drawTiles();
      drawValues();
      drawHistory();
      void askHistory();
    }

    function setRange(seconds) {
      if (seconds === rangeS) return;
      rangeS = seconds;
      runRowsShown = RUN_ROWS;
      eventRowsShown = EVENT_ROWS;
      void askHistory();
      drawEvents();
    }

    // The chart, the table and the value of who uses the server change together.
    function setGroupChoice(name) {
      if (name === groupChoice) return;
      groupChoice = name;
      const entry = ui.panels.get(groupsPanel().series);
      entry.panel = groupsPanel();
      entry.top = null;
      drawGroups();
      drawValues();
      drawHistory();
      void askHistory();
    }

    function setHighlight(index) {
      if (index === highlighted) return;
      highlighted = index;
      drawMarks();
      if (!history) return;
      for (const entry of ui.panels.values()) {
        if (!data.isCardPanel(entry.panel)) continue;
        // Cards with limits of their own: the highlighted one's is drawn.
        if (drawLimit(entry)) drawChart(entry);
        else entry.chart.highlight(index === null ? null : data.cardKey(entry.panel, index));
      }
    }

    function moveCursor(entry, index) {
      // The charts behind an enlarged one keep older samples, and charts that
      // were emptied have none.
      if (!ui || !isHere(entry.panel.series) || entry.el.hidden || historyRangeS === null || index === cursor) return;
      cursor = index;
      drawLegends();
    }

    // focus: false when nobody pressed a button, so the keyboard stays where it is.
    function setEnlarged(series, { focus = true } = {}) {
      const entry = ui.panels.get(series ?? enlarged);
      if (series !== null) ui.scrollTop = ui.view.scrollTop;
      enlarged = series;
      ui.view.dataset.enlarged = String(series !== null);
      for (const { panel, enlarge } of ui.panels.values()) {
        const large = enlarged === panel.series;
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
      ui.view.scrollTop = series === null ? ui.scrollTop : 0;
      resize();
      if (focus) entry.enlarge.focus();
    }

    // ------------------------------------------------------------ the tabs

    // Shows one tab in place of the other, with what it needs: at once what is due, and
    // nothing for the one that is left. The keyboard goes along only when what it was on
    // is hidden now.
    function show(next) {
      if (next === tab) return;
      const held = doc.activeElement;
      leavePointers();
      keepHistory();
      tab = next;
      takeHistory();
      calledSeries = null;
      calledTop = null;
      if (enlarged !== null) setEnlarged(null, { focus: false });
      drawTabs();
      drawEmpties();
      keepKeyboard(held);
      ui.view.scrollTop = 0;
      revealTab();
      measureTop();
      // Built or left while hidden, a chart has no width.
      for (const { chart } of panelsHere()) chart.resize();
      fillTab();
    }

    function showTab(id) {
      if (ui && offered().includes(id)) show(id);
    }

    // When the chosen tab is not offered any more, the first one takes its place.
    // One that goes does not take the keyboard along, and with other tabs before it the
    // chosen one stays in sight.
    function offerTabs() {
      const ids = offered();
      if (!ids.includes(tab)) {
        show("overview");
        return;
      }
      const held = doc.activeElement;
      const same = [...ui.tabButtons].every(([id, el]) => el.hidden !== ids.includes(id));
      drawTabs();
      keepKeyboard(held);
      // Without a change the row stays where somebody scrolled it to.
      if (!same) revealTab();
    }

    function fillTab() {
      drawHistory();
      // The first answer asks for the rest, and so does a page that is seen again.
      if (summary === null) return;
      // What the tab had when it was left is still what it needs, and not due yet.
      const holds = asks().history && historyRangeS === rangeS && keysHere().join() === historyKeys.join() && !historyDue();
      if (isHidden()) {
        if (!holds) historyAskedAtMs = -Infinity;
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
      cursor = null;
      pointedHolder = null;
      hoveredRun = null;
      focusedRun = null;
      hoveredConfiguration = null;
      focusedConfiguration = null;
      Object.assign(ui.energy, { hovered: null, focused: null });
      drawMarks();
      drawRunMarks();
      drawEnergyNote();
    }

    function onTabKey(event) {
      if (event.altKey || event.ctrlKey || event.metaKey || event.shiftKey) return;
      const ids = offered();
      const place = ids.indexOf(tab);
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
      const { left, right } = ui.tabButtons.get(tab).getBoundingClientRect();
      const row = ui.tabList.getBoundingClientRect();
      if (left < row.left) ui.tabList.scrollLeft -= row.left - left;
      else if (right > row.right) ui.tabList.scrollLeft += right - row.right;
    }

    // The parts that a jump can lead to beside the panels with a chart, by their names;
    // the server's health has two charts in it.
    const otherPlaces = () => ({
      [data.CARDS_PLACE]: ui.tileRow,
      [data.HOLDERS_PLACE]: ui.holders,
      [data.HEALTH_SERIES]: ui.health?.el,
    });
    const placeOf = (series) => ui.panels.get(series)?.el ?? otherPlaces()[series];

    // Shows the tab of the place first. One on a tab that is not offered leads nowhere.
    function focusSeries(series) {
      const home = tabs.tabOf(series);
      if (!ui || !offered().includes(home)) return;
      show(home);
      const called = placeOf(series);
      // Which panels there are, and what stands above them, is known with the first answer.
      calledSeries = summary === null ? series : null;
      calledTop = ui.view.scrollTop;
      if (!called) return;
      if (enlarged !== null && enlarged !== series) setEnlarged(null);
      if (calledTimer !== null) clearTimer(calledTimer);
      const places = [...[...ui.panels.values()].map(({ el }) => el), ...Object.values(otherPlaces())];
      for (const el of places) el?.classList.toggle("is-called", el === called);
      measureTop();
      // One that does not fit is shown from its title on.
      const fits = called.offsetHeight + 2 * REVEAL_MARGIN_PX <= ui.view.clientHeight - topHeight();
      called.scrollIntoView({ block: fits ? "nearest" : "start" });
      calledTop = ui.view.scrollTop;
      calledTimer = setTimer(() => {
        calledTimer = null;
        called.classList.toggle("is-called", false);
      }, CALLED_MS);
    }

    // ---------------------------------------------------- the quiet switch

    function openMenu() {
      ui.quiet.dataset.menu = "open";
      ui.more.setAttribute("aria-expanded", "true");
    }

    function closeMenu() {
      if (!ui) return;
      ui.quiet.dataset.menu = "closed";
      ui.more.setAttribute("aria-expanded", "false");
    }

    // On a narrow window the button is in the closed menu and cannot take it.
    function focusQuiet() {
      ui.quietButton.focus();
      if (doc.activeElement !== ui.quietButton) ui.more.focus();
    }

    // quiet: what the switch would be set to.
    function askBeforeSwitch(quiet) {
      closeMenu();
      ui.askedQuiet = quiet;
      ui.confirm.setAttribute("aria-label", quiet ? "Pause GPU sampling?" : "Resume GPU sampling?");
      write(ui.confirmText, quiet ? CONFIRM_TEXT : RESUME_TEXT);
      write(ui.confirmSwitch, quiet ? "Pause sampling" : "Resume sampling");
      ui.confirm.hidden = false;
      ui.confirmCancel.focus();
    }

    function cancelSwitch() {
      ui.confirm.hidden = true;
      focusQuiet();
    }

    // Escape closes the innermost thing that is open here; with nothing open
    // it is left to the window around the view.
    function onKeydown(event) {
      if (event.key !== "Escape" || event.isComposing) return;
      if (!ui.confirm.hidden) cancelSwitch();
      else if (ui.quiet.dataset.menu === "open") {
        closeMenu();
        focusQuiet();
      } else if (enlarged !== null) setEnlarged(null);
      else return;
      event.preventDefault();
      event.stopPropagation();
    }

    // ------------------------------------------------------- opening, closing

    function stop() {
      historyTurn += 1;
      if (pollTimer !== null) clearTimer(pollTimer);
      if (calledTimer !== null) clearTimer(calledTimer);
      if (runsTimer !== null) clearTimer(runsTimer);
      pollTimer = null;
      pollEveryMs = null;
      calledTimer = null;
      runsTimer = null;
      if (eventsTimer !== null) clearTimer(eventsTimer);
      eventsTimer = null;
      for (const request of [summaryRequest, historyRequest, runsRequest, eventsRequest, energyRequest, quietRequest]) request.drop();
      if (!ui) return;
      const { panels, topObserver } = ui;
      topObserver?.disconnect();
      ui = null;
      for (const { chart } of panels.values()) chart.destroy();
    }

    function finish(text) {
      ended = text;
      stop();
      root.replaceChildren(element("p", "ended", text));
      onState?.({ kind: "ended", text, demo: false, error: "" });
    }

    // series: the part to show, and with it its tab; tab: else the tab to show.
    function open({ series, tab: wanted } = {}) {
      if (ended !== null) {
        root.replaceChildren(element("p", "ended", ended));
        return;
      }
      const home = tabs.tabOf(series) ?? wanted;
      if (!ui) {
        reset();
        if (offered().includes(home)) tab = home;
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
      if (ui && !isHidden()) tick();
    }

    function close() {
      stop();
      root.replaceChildren();
    }

    function resize() {
      if (ui) revealTab();
      measureTop();
      for (const { chart } of ui?.panels.values() || []) chart.resize();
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
