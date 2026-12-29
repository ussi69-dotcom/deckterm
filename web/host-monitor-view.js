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
// A line on top and three tabs (docs/plans/2026-12-24-host-monitor-tabs-design.md, and for
// what stands on them docs/plans/2026-12-29-host-monitor-one-screen-design.md): every
// part is built once and stands on the panel of its tab, and the panels of the other tabs
// are hidden. Beside the summary only what the shown tab needs is asked for. Which tabs
// there are, where a part lives and the words of the line and of the first tab come from
// web/host-monitor-tabs.js and web/host-monitor-overview.js.
// Overview is one screen for what runs on which cards and what ran there: beside the runs it
// asks for the history of the engines' lines and of the cards' lines that two menus choose
// (view.figure, view.mode), in as few requests as they fit into.
//
// A server whose summary has the field "slot" has a part "Reserved" first on Overview and
// first on Runs (docs/plans/2026-12-26-host-monitor-slot-design.md): who has reserved
// the cards. Nothing more is asked for; its words come from web/host-monitor-slot.js.
//
// A run and a card have a detail each (docs/plans/2026-12-24-host-monitor-details-design.md).
// Where the Monitor is wide enough it stands beside the tab's content, which goes on as without
// it; else it covers the content, which then asks for nothing (covered()). What is shown, with
// the range and the choice of cards, is a place: the page keeps it in its address, tells it to
// open() or goTo(), and is told by onPlace() when a person changed it here, or when it cannot be
// shown as it was named.
// So is what the Monitor is narrowed to: one model (view.model), one card (view.mode) and a
// stretch of time (view.time), which is asked for between its two moments; the rest is asked for
// by the range and cut on the page (docs/plans/2026-12-29-host-monitor-one-screen-design.md,
// "The filters"; host-monitor-view-filters.js).
// The events are such a place, of the kind "events": what needs a look and what happened in the
// range, which is asked for only while a detail tells of it.
// What the Monitor itself reads on the server is such a place too, of the kind "reads"
// (docs/plans/2026-12-24-host-monitor-reads-design.md), and a run's detail has a section of
// what was read meanwhile. Both are asked for only while they are open, and only from a server
// whose summary has the field "paused"; the first one also once by the Server tab while the
// host pauses, which names what is not read. Their words come from web/host-monitor-reads.js.
//
// A server whose summary has the field "services" has a part more on Overview and a detail of
// each service (docs/plans/2026-12-25-host-monitor-services-design.md): the list is asked for
// while a tab is shown that names them, one service while its detail is open. Their words come from
// web/host-services.js; what is pressed there, and the way to its result, is in the part
// "production".
//
// The code of the parts is in files of its own beside this one, host-monitor-view-<part>.js:
// the element helpers (dom), the chart panels (charts), who has reserved the cards (slot),
// one for each tab and one for the details. This one has what they share: the state, the
// requests and their timers, the line, the tabs, the controls and the way from place to place.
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
  // What the Monitor reads, while that place is open.
  const READS_EVERY_MS = 15_000;
  // The services that the host defines, or the one whose detail is open.
  const SERVICES_EVERY_MS = 15_000;
  // A chosen time that is not over yet: its shortest step is a minute.
  const SPAN_EVERY_MS = 60_000;
  // A timer that fires a little early must not cost a whole interval.
  const TIMER_SLACK_MS = 200;
  // How many earlier runs the table shows, and how many each press adds.
  const RUN_ROWS = 10;
  const EVENT_ROWS = 10;
  // The room left beside a row or a part that is scrolled to; for a part it is the
  // style sheet's scroll-margin.
  const REVEAL_MARGIN_PX = 12;
  // How long the panel a toolbar figure led to stays outlined.
  const CALLED_MS = 1600;
  // From this width of the Monitor on, its scrollbar included, a detail has room beside the
  // tab's content. The style sheet goes by data-beside, which follows from it.
  const BESIDE_FROM_PX = 1100;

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
    "From the list of processes on the cards, read every few seconds: times are that exact, and a very short run can be missing.";
  const NO_ANSWER_TEXT = "The switch got no answer from the server. Try again.";
  // Leads to the place of that, on top and in the question of the switch.
  const READS_TEXT = "Data sources";
  // The causes of a pause (data.pauseCause) that the switch cannot end.
  const HOST_CAUSES = ["host", "both", "unchecked", "first-look"];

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

  // A summary with nothing of the cards as if it were of now, for a pause that is in force: the
  // server goes on sending what was read last, for the toolbar. The cards' names,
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

  // The same of the server's own figures and of who has reserved the cards, which the host's
  // pause ends too. What an older server never sends stays so.
  function withoutServer(summary) {
    const unread = (part) => (part === undefined ? undefined : null);
    return {
      ...summary,
      host: Object.fromEntries(Object.keys(summary.host ?? {}).map((field) => [field, null])),
      volumes: unread(summary.volumes),
      groups: unread(summary.groups),
      health: unread(summary.health),
      slot: unread(summary.slot),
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

  function resolveSlot() {
    if (typeof window !== "undefined" && window.HostMonitorSlot) return window.HostMonitorSlot;
    return typeof require !== "undefined" ? require("./host-monitor-slot") : null;
  }

  function resolveDetails() {
    if (typeof window !== "undefined" && window.HostMonitorDetail) return window.HostMonitorDetail;
    return typeof require !== "undefined" ? require("./host-monitor-detail") : null;
  }

  function resolveFilters() {
    if (typeof window !== "undefined" && window.HostMonitorFilters) return window.HostMonitorFilters;
    return typeof require !== "undefined" ? require("./host-monitor-filters") : null;
  }

  // null: it did not load, and nothing of what is read is shown.
  function resolveReads() {
    if (typeof window !== "undefined" && window.HostMonitorReads) return window.HostMonitorReads;
    return typeof require !== "undefined" ? require("./host-monitor-reads") : null;
  }

  // null: it did not load, and nothing of the services that the host defines is shown.
  function resolveServices() {
    if (typeof window !== "undefined" && window.HostServices) return window.HostServices;
    return typeof require !== "undefined" ? require("./host-services") : null;
  }

  function resolveGuide() {
    if (typeof window !== "undefined" && window.FeatureGuide) return window.FeatureGuide;
    return typeof require !== "undefined" ? require("./feature-guide") : null;
  }

  // The files of the parts, in the order in which they are joined.
  const PARTS = {
    dom: () => require("./host-monitor-view-dom"),
    charts: () => require("./host-monitor-view-charts"),
    filters: () => require("./host-monitor-view-filters"),
    slot: () => require("./host-monitor-view-slot"),
    overview: () => require("./host-monitor-view-overview"),
    measuring: () => require("./host-monitor-view-measuring"),
    services: () => require("./host-monitor-view-services"),
    production: () => require("./host-monitor-view-production"),
    cards: () => require("./host-monitor-view-cards"),
    server: () => require("./host-monitor-view-server"),
    events: () => require("./host-monitor-view-events"),
    detail: () => require("./host-monitor-view-detail"),
  };

  // Each part is a script of its own, and one of them alone can fail to load.
  function resolvePart(name) {
    if (typeof window !== "undefined" && window.HostMonitorViewParts?.[name]) return window.HostMonitorViewParts[name];
    if (typeof require !== "undefined") return PARTS[name]();
    throw new Error(`The part "${name}" of the Monitor's view did not load`);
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

  //   root: an empty element that gives the view its size; its clientWidth says whether a
  //   detail has room beside the tab's content. While that is not known it has none;
  //   fetchSummary({ signal }), fetchHistory(keys, rangeS, { signal }),
  //   postQuiet(quiet): answers as fetch() gives them;
  //   fetchHistorySpan(keys, fromS, toS, { signal }): the same for the history between two
  //   moments; without it the details have no figures over time, and no time can be chosen;
  //   fetchRuns(rangeS, { signal }): the same for the runs; without it, or when
  //   the server has no such route, the view shows nothing of them;
  //   fetchRun(ref, { signal }): the same for one run, by its reference; without it a
  //   run that the runs' answer does not have cannot be shown, and its detail says so;
  //   fetchReads({ signal }): the same for what the Monitor reads; without it there is no
  //   way to that place, and its address shows the tab under it;
  //   fetchReadsWindow(fromS, toS, { signal }): the same for what it read between two
  //   moments; without it a run's detail has no section of that;
  //   fetchEvents(rangeS, { signal }): the same for what happened;
  //   fetchEnergy(edges, cards, { signal }): the same for the energy;
  //   fetchServices({ signal }), fetchService(name, { signal }): the same for the services that
  //   the host defines and for one of them; postServicePreview(name) and
  //   postServiceAct({ name, verb, preview }): the same for a look at what an action would do,
  //   and for the action. Without one of the four the view shows nothing of the services;
  //   onNotice({ text, action, place }): an action was answered after its detail was left. To be
  //   told once; action is the name of the button that leads to place, which has a tab and a
  //   detail;
  //   onState(line): the state line changed ({ kind, text, demo, error };
  //   kind "ended": this person or this server has no Monitor);
  //   onPlace(place, { added }): a person went to another place in the view: a tab, a
  //   range, a choice of cards (added: false) or a detail that opens (added: true, but false
  //   for one that takes the place of the one beside the tab's content). Also
  //   with added: false, and by nobody's doing, the place that is really shown: when a run
  //   turned out to have another reference, and when the place that was asked for names a
  //   card that is not here or a tab that is not offered (any more). The page writes that
  //   into its address in place of what is there, and does not answer it with goTo().
  //   place is what HostMonitorDetail.parseAddress() gives: { tab, detail, rangeS, mode, figure },
  //   and model and time where the Monitor is narrowed to them;
  //   onBack({ closes, keeps }): "Back", "Close" or Escape in a detail. The page answers with
  //   goTo(place). closes: every open detail is left at once, else one step. keeps: the tab,
  //   the range and what it is narrowed to stay as they are now, as they could be changed beside
  //   the detail or in it; else they are those of the step before, and none of them could be.
  function createHostMonitorView({
    root,
    fetchSummary,
    fetchHistory,
    fetchHistorySpan = null,
    fetchRuns = null,
    fetchRun = null,
    fetchReads = null,
    fetchReadsWindow = null,
    fetchEvents = null,
    fetchEnergy = null,
    fetchServices = null,
    fetchService = null,
    postServicePreview = null,
    postServiceAct = null,
    postQuiet,
    createChart = window.HostChart.createChart,
    setTimer = (fn, ms) => setTimeout(fn, ms),
    clearTimer = (id) => clearTimeout(id),
    now = Date.now,
    // A clock that nobody can set.
    steadyNow = () => performance.now(),
    isHidden = () => false,
    onState,
    onPlace = null,
    onBack = null,
    onNotice = null,
  }) {
    const doc = root.ownerDocument;
    const data = resolveData();
    const tabs = resolveTabs();
    const { HEADINGS, overview } = resolveOverview();
    const details = resolveDetails();
    const reads = resolveReads();
    const serviceWords = resolveServices();
    const filters = resolveFilters();
    const summaryRequest = createRequest();
    const historyRequest = createRequest();
    const runsRequest = createRequest();
    const runRequest = createRequest();
    const eventsRequest = createRequest();
    const energyRequest = createRequest();
    const quietRequest = createRequest();
    // The requests for the figures over time of the open detail: one for each ask's id.
    const spanRequests = new Map();
    // What the Monitor reads now, and what it read during the run of the open detail.
    const readsRequest = createRequest();
    const runReadsRequest = createRequest();

    const view = {
      // The elements in the page; null while closed.
      ui: null,
      // The one line that is left when there is nothing to show for good.
      ended: null,
      // The shown tab. It stays the chosen one until the page is loaded anew.
      tab: "overview",
      // This server does not tell the runs; that stays so until the page is loaded anew.
      noRuns: fetchRuns === null,
      // Nor one run by its reference.
      noOne: fetchRun === null,
      // This page cannot ask for the history between two moments.
      noSpans: fetchHistorySpan === null,
      // Nor for what the Monitor reads.
      noReads: fetchReads === null || reads === null,
      // The same for what happened.
      noEvents: fetchEvents === null,
      // And for the energy.
      noEnergy: fetchEnergy === null,
      // And for the services that the host defines, which need all of these.
      noServices: [serviceWords, fetchServices, fetchService, postServicePreview, postServiceAct].includes(null),
      pollTimer: null,
      // The pause the waiting timer was set with.
      pollEveryMs: null,
      calledTimer: null,
      runsTimer: null,
      eventsTimer: null,
      readsTimer: null,

      summary: undefined,
      missed: undefined,
      // Every card seen since opening, so one that disappears keeps its place:
      // index -> { gpu, atMs } of its last reading.
      seen: undefined,
      history: undefined,
      // What the history answers: its range (null: nothing yet) and its keys.
      historyRangeS: undefined,
      historyKeys: undefined,
      // The chosen time that it answers, or null for the range up to now; and when that was
      // asked for.
      historyTime: undefined,
      historyTimeAskedAtMs: undefined,
      historyFailed: undefined,
      historyAskedAtMs: undefined,
      // The lines of who uses the server and of its health that the last request asked
      // for; null: one that will have them all is still to be sent.
      laterLinesAsked: undefined,
      // What was asked for and has no answer yet: { rangeS, time, keys }, with keys null while it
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
      // Whether a detail has room beside the tab's content (BESIDE_FROM_PX).
      isWide: false,
      // The open detail, beside the tab's content or in its place: { kind: "run", ref },
      // { kind: "card", index }, { kind: "service", name }, { kind: "events" }, { kind: "reads" }
      // or null. And where
      // the open details were opened from, the tab first: each { place, scrollTop, row }, by the
      // names of nameOf() and the key of the pressed row.
      detail: undefined,
      trail: undefined,
      // What is still to be restored in the open detail, { scrollTop, row } as in trail, while
      // its run is asked for: after the way back to it (showPlace), or when the run left the
      // runs' answer under it (drawDetail). Until the run is here there is nothing to scroll
      // to and no row. null: nothing.
      unrestored: undefined,
      // What was asked for the figures over time of the open detail and what was answered,
      // by the ask's id: the history that runDetail() and cardDetail() take.
      spans: undefined,
      // Whether an answer showed that the server knows no spans: none is asked for again
      // until the Monitor is opened anew.
      spansIgnored: undefined,
      // What the Monitor reads, for that place: { askedAtMs, failed, answer } of the newest
      // request, answer being the newest one that came. The same with its ask for what it
      // read during the run of the detail, and with answered, the ask that the answer is for.
      // null: not asked for yet.
      readsNow: undefined,
      readsOfRun: undefined,
      // Until when the figures from before the newest pause reach, as data.readUntil() tells it:
      // no legend shows one of them as if it were of now.
      readUntil: undefined,
      // The newest answer about what the Monitor reads since it was opened, or null. It outlasts
      // that place: the Server tab takes from it what this server reads at all.
      readsKnown: undefined,
      // The services that the host defines, and the one whose detail is open:
      // { askedAtMs, failed, answer, at, heldMs } of the newest request, answer being the newest
      // one that came and at the moment of that (moment()); heldMs: how old it was when nobody
      // asked any more, else null. null: not asked for yet.
      servicesNow: undefined,
      serviceNow: undefined,
      // What was pressed in the open detail of a service, and what came of it, or null
      // (host-monitor-view-production.js).
      press: undefined,
      // The answer for the detail's run alone, or null; whether the newest request for it
      // failed; when and for which reference it was asked for, and when it came.
      one: undefined,
      oneFailed: undefined,
      oneAskedAtMs: undefined,
      oneAskedRef: undefined,
      oneAnsweredAtMs: undefined,
      // Whether an answer for the runs had that run, exactly once, while the newest request
      // for it alone was on its way: when that one's answer has no run, it is the older word.
      oneOvertaken: undefined,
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
      // For each card that somebody held since the Monitor was opened: { ids, atMs }, who was
      // on it in the last list that had anybody there, and the time of that list.
      lastHeld: undefined,
      // Who held the cards when they were asked for.
      runsAskedOf: undefined,
      // The run under the pointer and the one with the focus, by key, or null.
      hoveredRun: undefined,
      focusedRun: undefined,
      // The run whose segment in the band was pressed last, by key, or null.
      pressedRun: undefined,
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
      // Which cards the charts show, and which figure of them (data.CARD_FIGURES).
      mode: undefined,
      figure: undefined,
      // The menu that is open, or null (buildMenu).
      openedMenu: null,
      rangeS: undefined,
      // The model by its full name (data.modelNameOf) and the stretch of time { fromS, toS } that
      // the Monitor is narrowed to, or null. The card is a choice of mode.
      model: undefined,
      time: undefined,
      highlighted: undefined,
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
      fetchRun,
      fetchEvents,
      fetchEnergy,
      postQuiet,
      createChart,
      setTimer,
      clearTimer,
      now,
      isHidden,
      onState,
      onPlace,
      onBack,
      onNotice,
      postServicePreview,
      postServiceAct,
      createRequest,
      doc,
      data,
      tabs,
      details,
      reads,
      serviceWords,
      filters,
      slot: resolveSlot(),
      // The line of the feature guide for what has this key there.
      tooltipOf: (key) => resolveGuide()?.describeAction?.(key) ?? "",
      HEADINGS,
      overview,
      summaryRequest,
      historyRequest,
      runsRequest,
      runRequest,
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
    const { element, button, icon, write, buildRadios, markRadio, buildMenu, drawMenu, closeMenu } = kit;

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

    // The ranges with a button each in a wide window. After the parts, so that one that did not
    // load is named first.
    const OFTEN = data.RANGES.filter(({ seldom }) => !seldom);

    function noHistory() {
      view.history = null;
      view.historyRangeS = null;
      view.historyKeys = [];
      view.historyTime = null;
      view.historyTimeAskedAtMs = -Infinity;
      view.historyFailed = false;
      view.historyAskedAtMs = -Infinity;
      view.laterLinesAsked = null;
      view.historyComing = null;
    }

    // Nothing is known of the detail's run by itself, and nothing on its way is wanted.
    function dropOne() {
      runRequest.drop();
      view.one = null;
      view.oneFailed = false;
      view.oneAskedAtMs = -Infinity;
      view.oneAskedRef = null;
      view.oneAnsweredAtMs = -Infinity;
      view.oneOvertaken = false;
    }

    // Nothing is known of the detail's figures over time, and nothing on its way is wanted.
    function dropSpans() {
      for (const request of spanRequests.values()) request.drop();
      spanRequests.clear();
      view.spans = new Map();
    }

    // The same for what the Monitor reads and what it read during the detail's run.
    function dropReads() {
      if (view.readsTimer !== null) clearTimer(view.readsTimer);
      view.readsTimer = null;
      readsRequest.drop();
      runReadsRequest.drop();
      view.readsNow = null;
      view.readsOfRun = null;
    }

    // Once the newest answer for the runs has the detail's run, an older one for it alone
    // must not come back when a later answer lacks it: it is asked for anew then. One that is
    // still on its way is waited for: of two runs with one reference it says which is meant,
    // and then it goes on to decide. That it was overtaken is kept until it comes (askOne).
    function settleOne() {
      if (view.detail?.kind !== "run" || details.findRun(runsTold(), view.detail.ref).count !== 1) return;
      if (runRequest.busy()) view.oneOvertaken = true;
      else if (view.one?.unique !== false) dropOne();
    }

    function reset() {
      view.isWide = false;
      view.detail = null;
      view.trail = [];
      view.unrestored = null;
      dropOne();
      dropSpans();
      dropReads();
      view.readsKnown = null;
      view.servicesNow = null;
      view.serviceNow = null;
      view.press = null;
      view.spansIgnored = false;
      view.summary = null;
      view.readUntil = data.NEVER_PAUSED;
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
      view.lastHeld = new Map();
      view.runsAskedOf = "";
      view.hoveredRun = null;
      view.focusedRun = null;
      view.pressedRun = null;
      view.readsEngines = false;
      view.extras = [];
      view.volumes = [];
      view.groupChoice = "processors";
      view.families = [];
      view.calledSeries = null;
      view.calledTop = null;
      view.earlierOpen = true;
      view.runRowsShown = RUN_ROWS;
      view.compareOpen = false;
      view.compareFigure = null;
      view.openedConfiguration = null;
      view.hoveredConfiguration = null;
      view.focusedConfiguration = null;
      view.mode = data.USUAL_MODE;
      view.figure = data.USUAL_FIGURE;
      view.openedMenu = null;
      view.rangeS = data.RANGES.find((range) => range.initial).seconds;
      view.model = null;
      view.time = null;
      view.highlighted = null;
      view.cursor = null;
      view.enlarged = null;
      view.shownState = "";
    }

    // ------------------------------------------------------------ requests

    const intervalMs = () => view.summary?.intervalMs || DEFAULT_INTERVAL_MS;
    const cards = () => [...view.seen.keys()].sort((a, b) => a - b);
    const groupsPanel = () => data.GROUP_PANELS[view.groupChoice];
    const hasCard = (mode) => typeof mode !== "number" || view.seen.has(mode);
    // Does the history that is here answer this range and time, by default the chosen ones?
    const historyIsOf = (rangeS = view.rangeS, time = view.time) => view.historyRangeS === rangeS && filters.sameTime(view.historyTime, time);
    // The newest moment that the server has told of, in seconds; before that the page's own.
    const nowOfServer = () => {
      const told = [data.known(view.summary?.atMs) === null ? null : view.summary.atMs / 1000, data.known(view.runs?.toS)].filter((atS) => atS !== null);
      return told.length > 0 ? Math.max(...told) : now() / 1000;
    };
    // Does this detail stand in place of the tab's content? What the Monitor reads has wide
    // tables and does so at every width.
    const covers = (detail, wide = view.isWide) => detail !== null && (!wide || detail.kind === "reads");
    // Whether the open one does: the tab's content is hidden then, shows nothing and asks for
    // nothing. And whether it stands beside the content instead, which goes on as without it.
    const covered = () => covers(view.detail);
    const isBeside = () => view.detail !== null && !covered();
    // What scrolls the open detail.
    const detailScroller = () => (isBeside() ? view.ui.detail.el : view.ui.view);
    // The tabs there are now, what is asked for what is shown, and whether a part is
    // shown. What the Monitor reads is asked for by itself (readsDue).
    const offered = () => tabs.tabsFor(view.summary, { tellsRuns: !view.noRuns });
    const asks = () => {
      const ofTab = tabs.asksOf(covered() ? null : view.tab);
      if (view.detail === null) return ofTab;
      const { kind } = view.detail;
      return { ...ofTab, runs: ofTab.runs || !["events", "reads"].includes(kind), events: ["card", "events"].includes(kind) };
    };
    // Is this part in view, or its line to be asked for? Of the charts of the cards only those
    // of the chosen figure are.
    const isHere = (series) => !covered() && tabs.tabOf(series) === view.tab && data.figureShows(view.figure, series);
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
    // The look of each model, the same wherever it is drawn on the tabs.
    const looksNow = () => data.modelLooks(view.shownRuns(), view.summary);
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
    function takeSummary(given) {
      const next = data.cardsRest(given) ? withoutReadings(given) : given;
      // Who scrolled on meanwhile stays there.
      if (view.calledTop !== null && view.ui.view.scrollTop !== view.calledTop) view.calledSeries = null;
      view.summary = next;
      // From the summary as it was given, which has the time of the last reading.
      view.readUntil = data.readUntil(given, view.readUntil);
      // The server's word that the host pauses holds until the first summary behind it that
      // has no such pause, which can be over before any summary had it.
      if (view.ui.refusedByHost && !heldByHost()) {
        view.ui.refusedByHost = false;
        view.ui.error = "";
      }
      view.summariesTaken += 1;
      noteHolders();
      const before = view.seen.size;
      // As it was given: in a pause that is in force it has the time of the last reading.
      for (const gpu of given.gpus || []) {
        const { live } = data.tiles({ gpus: [gpu] })[0];
        if (live) view.seen.set(gpu.index, { gpu, atMs: given.atMs });
        else view.seen.set(gpu.index, { gpu, atMs: view.seen.get(gpu.index)?.atMs ?? null });
      }
      correctPlace();
      // Somebody else switched it: the question has no object any more.
      if (Boolean(next.quiet) === view.ui.askedQuiet) view.ui.confirm.hidden = true;
      view.readsEngines = data.readsEngines(next, view.readsEngines);
      view.extras = data.extraPanels(next);
      view.volumes = next.volumes?.list ?? view.volumes;
      view.placePanel(data.ENGINE_PANEL, view.readsEngines, view.ui.enginePanels);
      for (const panel of data.EXTRA_PANELS) view.placePanel(panel, view.extras.includes(panel), view.ui.extraPanels, "host.load");
      view.families = next.groups?.recorded.map(({ family }) => family) ?? view.families;
      placeServerParts();
      if (view.seen.size !== before) view.drawChoices();
      drawReading();
      askReadsWhenDue();
      askServicesWhenDue();
      view.drawHistory();
      if (runsBehind()) void askRuns();
      if (eventsBehind()) void askEvents();
      if (view.calledSeries !== null) focusSeries(view.calledSeries);
      return view.seen.size !== before;
    }

    // Who uses the server and its health are there only while the summary has them.
    function placeServerParts() {
      view.placePanel(groupsPanel(), Boolean(view.summary.groups), view.ui.server, "host.load", view.buildGroups);
      view.placeHealth(Boolean(view.summary.health));
    }

    // null: it is not known who holds the cards, which is not nobody.
    const holderIds = () =>
      tabs.knowsHolders(view.summary, { missedPolls: view.missed }) ? (view.summary.holders?.list ?? []).map(({ id }) => id).sort().join() : null;

    // A list that is not known lists nobody.
    function noteHolders() {
      const list = view.summary.holders?.list ?? [];
      const atMs = view.summary.holders?.atMs ?? null;
      view.listedSince = new Map(list.map(({ id }) => [id, view.listedSince.get(id) ?? view.summariesTaken]));
      const heldNow = new Map();
      for (const { id, cards: on } of list) {
        for (const { index } of on ?? []) heldNow.set(index, [...(heldNow.get(index) ?? []), id]);
      }
      for (const [index, ids] of heldNow) view.lastHeld.set(index, { ids, atMs });
    }

    // The first tab and a detail tell of the present: when somebody came or went, or it is
    // not known any more or known again, a long range does not wait for its next turn.
    function runsBehind() {
      const ofNow = view.detail !== null || view.tab === "overview";
      return ofNow && view.runsAskedRangeS !== null && view.runsAskedOf !== holderIds() && runsDue();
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
      if (oneDue()) void askOne();
      if (!asks().history) {
        view.drawWaiting();
        return;
      }
      // The runs of a new range name the engines that are gone by now: with
      // them known first, one request brings the lines of all.
      if (askingRuns && namesEngines() && view.runsRangeS !== view.rangeS) {
        historyRequest.drop();
        view.historyComing = { rangeS: view.rangeS, time: view.time, keys: null };
        view.drawWaiting();
        await askingRuns;
        if (!view.ui || turn !== view.historyTurn) return;
        view.historyComing = null;
        if (isHidden()) {
          view.historyAskedAtMs = -Infinity;
          return;
        }
      }
      const [askedRangeS, askedTime] = [view.rangeS, view.time];
      const askedKeys = keysHere();
      if (askedKeys.length === 0) {
        answerNothing();
        return;
      }
      view.laterLinesAsked = laterLines();
      if (timeIsAnswered(askedKeys)) {
        historyRequest.drop();
        view.historyComing = null;
        view.drawWaiting();
        return;
      }
      const askedAtMs = now();
      view.historyComing = { rangeS: askedRangeS, time: askedTime, keys: askedKeys };
      const fetchPart = (keys, signal) =>
        askedTime === null ? fetchHistory(keys, askedRangeS, { signal }) : fetchHistorySpan(keys, askedTime.fromS, askedTime.toS, { signal });
      const asking = historyRequest.send((signal) => data.chunk(askedKeys).map((keys) => fetchPart(keys, signal)));
      view.drawWaiting();
      const answers = await asking;
      if (!answers || !view.ui) return;
      view.historyComing = null;
      if (refused(answers)) return finish(REFUSED_TEXT);
      view.historyFailed = answers.some(({ ok, body }) => !ok || !Array.isArray(body?.t));
      if (view.historyFailed) {
        // Asked again with the next summary, whatever the range.
        view.historyAskedAtMs = -Infinity;
        if (view.history && !historyIsOf(askedRangeS, askedTime)) dropHistory();
        else view.drawWaiting();
        return;
      }
      if (askedTime !== null && answers.some(({ body }) => details.ignoresSpans(body))) {
        loseTime();
        return;
      }
      const newRange = view.historyRangeS !== null && !historyIsOf(askedRangeS, askedTime);
      const answer = data.mergeHistories(answers.map(({ body }) => body));
      // Of a time of which nothing is kept there is no step: the chart still has its axis.
      view.history = askedTime !== null && answer.t.length === 0 ? { ...rangeEnds(), stepS: answer.stepS } : answer;
      view.historyTime = askedTime;
      view.historyTimeAskedAtMs = askedAtMs;
      view.historyRangeS = askedRangeS;
      view.historyKeys = askedKeys;
      if (newRange) {
        view.startAxes();
        // Two names for one motion: a change of the name starts it again.
        view.ui.view.dataset.fade = view.ui.view.dataset.fade === "a" ? "b" : "a";
      }
      view.drawHistory();
    }

    // Is there nothing new to ask of the chosen time? One that is over does not change any more.
    // One that an address names can end in the future: that is asked for again every minute.
    function timeIsAnswered(keys) {
      if (view.time === null || view.historyFailed || !view.isAnswered(keys)) return false;
      return view.historyTimeAskedAtMs >= view.time.toS * 1000 || now() - view.historyTimeAskedAtMs < SPAN_EVERY_MS - TIMER_SLACK_MS;
    }

    // An older server answers the last hour instead of the chosen time, so none can be chosen
    // there: the range of before is shown again.
    function loseTime() {
      view.spansIgnored = true;
      takeTime(null);
      dropHistory();
      view.drawEvents();
      tellPlace();
      void askHistory();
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
      if (view.noRuns) correctPlace();
      const failed = !ok || !Array.isArray(body?.runs);
      view.runsFailedRangeS = failed ? askedRangeS : null;
      if (!failed) {
        view.runs = body;
        view.runsRangeS = askedRangeS;
        view.runsAnsweredAtMs = now();
        view.runsAskedAfter = askedAfter;
        settleOne();
      }
      view.drawRuns();
      waitForOldRuns();
      if (oneDue()) void askOne();
      if (namesEngines()) drawNamedLines();
    }

    // The runs as a detail tells of them, and whether those of the chosen range are still
    // to come.
    const runsTold = () => (view.noRuns ? null : view.shownRuns());
    const runsComing = () =>
      view.summary === null ||
      (!view.noRuns && cards().length > 0 && view.runsRangeS !== view.rangeS && view.runsFailedRangeS !== view.rangeS);

    const oneGoesOn = () => (view.one?.runs ?? []).some(({ endedAtS }) => data.known(endedAtS) === null);

    // The run of a detail is asked for by itself only when the newest answer for the runs
    // does not have it, or has two with its reference: once, and again as often as the
    // runs while it goes on or could not be read.
    function oneDue() {
      if (view.noOne || view.detail?.kind !== "run" || isHidden() || runsComing()) return false;
      if (details.findRun(runsTold(), view.detail.ref).count === 1) return false;
      if (view.oneAskedRef !== view.detail.ref) return true;
      if (runRequest.busy() || !(view.oneFailed || oneGoesOn())) return false;
      return now() - view.oneAskedAtMs >= RUNS_EVERY_MS - TIMER_SLACK_MS;
    }

    async function askOne() {
      const { ref } = view.detail;
      view.oneAskedAtMs = now();
      view.oneAskedRef = ref;
      view.oneOvertaken = false;
      const answers = await runRequest.send((signal) => [fetchRun(ref, { signal })]);
      // Closing the detail, or another one, gives it up (dropOne).
      if (!answers || !view.ui) return;
      if (refused(answers)) return finish(REFUSED_TEXT);
      const [{ ok, status, body }] = answers;
      view.noOne = status === 404;
      const failed = !ok || !Array.isArray(body?.runs);
      view.oneFailed = failed && !view.noOne;
      if (!failed) {
        view.one = body;
        view.oneAnsweredAtMs = now();
      }
      // That it knows no such run is older than an answer for the runs that had it. If the
      // runs lack it by now, it is asked for anew at once.
      const outdated = !failed && view.oneOvertaken && body.runs.length === 0 && !body.recorded?.length;
      if (outdated) dropOne();
      else settleOne();
      view.drawDetail();
      if (outdated && oneDue()) void askOne();
    }

    // Of what the open detail wants to be asked for its figures over time, sends what is due:
    // one request for each, and never a second one while the first is on its way.
    function askSpans(wanted) {
      if (view.noSpans || isHidden()) return;
      for (const ask of wanted) {
        if (spanRequests.get(ask.id)?.busy()) continue;
        if (details.askDue(ask, view.spans.get(ask.id), { nowMs: now(), intervalMs: intervalMs() })) void askSpan(ask);
      }
    }

    async function askSpan(ask) {
      if (!spanRequests.has(ask.id)) spanRequests.set(ask.id, createRequest());
      // Until this one is answered, what is known is what the one before brought.
      const { failed: failedBefore = false, answer = null, answered = null } = view.spans.get(ask.id) ?? {};
      const sent = { ask, askedAtMs: now(), failed: failedBefore, answer, answered };
      view.spans.set(ask.id, sent);
      const answers = await spanRequests.get(ask.id).send((signal) => [fetchHistorySpan(ask.keys, ask.fromS, ask.toS, { signal })]);
      // Closing the detail, or another one, gives it up (dropSpans); that can also come
      // between the end of the request and here, and the same ask can be there anew by then.
      if (!answers || !view.ui || view.spans.get(ask.id) !== sent) return;
      if (refused(answers)) return finish(REFUSED_TEXT);
      const [{ ok, body }] = answers;
      const failed = !ok || !Array.isArray(body?.t) || !Array.isArray(body.series);
      if (!failed && details.ignoresSpans(body)) {
        view.spansIgnored = true;
        dropSpans();
      } else view.spans.set(ask.id, failed ? { ...sent, failed } : { ...sent, failed, answer: body, answered: ask });
      view.drawDetail();
    }

    // An older server does not say what pauses it, and is not asked what it reads.
    const tellsReads = () => !view.noReads && Boolean(view.summary?.paused);
    const tellsRunReads = () => tellsReads() && fetchReadsWindow !== null;

    // Only while that place is open and the page is seen: at once, then every 15 seconds.
    const showsReads = () => view.detail?.kind === "reads" && tellsReads() && !isHidden();
    // While the host pauses the Server tab names what is not read, of which a server can have
    // parts switched off. One answer is enough for that: it stays so until the server starts anew.
    const lacksReads = () =>
      view.readsKnown === null && !covered() && view.tab === "server" && data.hostPauses(view.summary) && tellsReads() && !isHidden();
    function readsDue() {
      if (!(showsReads() || lacksReads()) || readsRequest.busy()) return false;
      return view.readsNow === null || now() - view.readsNow.askedAtMs >= READS_EVERY_MS - TIMER_SLACK_MS;
    }

    function askReadsWhenDue() {
      if (readsDue()) void askReads();
    }

    async function askReads() {
      // Until this one is answered, what is known is what the one before brought.
      const { failed: failedBefore = false, answer = null } = view.readsNow ?? {};
      const sent = { askedAtMs: now(), failed: failedBefore, answer };
      view.readsNow = sent;
      // The summaries can come less often than that.
      if (view.readsTimer !== null) clearTimer(view.readsTimer);
      view.readsTimer = setTimer(() => {
        view.readsTimer = null;
        askReadsWhenDue();
      }, READS_EVERY_MS);
      const answers = await readsRequest.send((signal) => [fetchReads({ signal })]);
      // Leaving the place gives it up (dropReads), also between the end of the request and here.
      if (!answers || !view.ui || view.readsNow !== sent) return;
      if (refused(answers)) return finish(REFUSED_TEXT);
      const [{ ok, body }] = answers;
      const failed = !ok || !Array.isArray(body?.reads);
      view.readsNow = failed ? { ...sent, failed } : { ...sent, failed, answer: body };
      if (!failed) view.readsKnown = body;
      view.drawDetail();
      view.drawUnread();
    }

    // What is known for this ask of runReads(), or undefined.
    const runReadsFor = (ask) => (ask !== null && view.readsOfRun?.ask.id === ask.id ? view.readsOfRun : undefined);

    // As for the figures over time: one request for an ask, and again when its pace says so.
    function askRunReads(ask) {
      if (ask === null || isHidden()) return;
      const last = runReadsFor(ask);
      if (last && runReadsRequest.busy()) return;
      if (details.askDue(ask, last, { nowMs: now(), intervalMs: intervalMs() })) void sendRunReads(ask);
    }

    async function sendRunReads(ask) {
      const { failed: failedBefore = false, answer = null, answered = null } = runReadsFor(ask) ?? {};
      const sent = { ask, askedAtMs: now(), failed: failedBefore, answer, answered };
      view.readsOfRun = sent;
      const answers = await runReadsRequest.send((signal) => [fetchReadsWindow(ask.fromS, ask.toS, { signal })]);
      if (!answers || !view.ui || view.readsOfRun !== sent) return;
      if (refused(answers)) return finish(REFUSED_TEXT);
      const [{ ok, body }] = answers;
      const failed = !ok || !Array.isArray(body?.reads) || data.known(body.fromS) === null;
      view.readsOfRun = failed ? { ...sent, failed } : { ...sent, failed, answer: body, answered: ask };
      view.drawDetail();
    }

    // A moment on the page, and how much time has passed on it since then: the longer one of two
    // clocks, as one can be set back and the other can stand still while the computer sleeps.
    const moment = () => ({ byDayMs: now(), steadyMs: steadyNow() });
    const passedSince = ({ byDayMs, steadyMs }) => Math.max(0, now() - byDayMs, steadyNow() - steadyMs);

    // The server's time of now by what is known of the services: that of the answer and what
    // passed on the page since it came. The browser's own time of day has no part in it.
    const serverNow = (told) => (told?.answer ? told.answer.atMs + (told.heldMs ?? passedSince(told.at)) : null);

    // An older server, or one where this is off, has no such field and is asked for nothing.
    const tellsServices = () => !view.noServices && Boolean(view.summary?.services);

    // One of the two questions about the services: once when what needs it is shown, then every
    // 15 seconds while it is, one request at a time.
    //   field: where view has what is known; isWanted(): whether that is shown now;
    //   start({ signal }): sends it; onAnswer({ failed }): it came, or could not be read.
    function createServicePoll({ field, isWanted, start, onAnswer }) {
      const request = createRequest();
      let timer = null;

      function stopTimer() {
        if (timer !== null) clearTimer(timer);
        timer = null;
      }

      // Nobody asks for a while, so what is known gets no older by it: that the server is
      // silent can be said only of one that was asked.
      function hold() {
        const told = view[field];
        if (told?.answer && told.heldMs === null) view[field] = { ...told, heldMs: passedSince(told.at) };
      }

      // What needs it was left: an answer on its way is given up, and the way back asks at once.
      function rest() {
        stopTimer();
        request.drop();
        hold();
        if (view[field]) view[field] = { ...view[field], askedAtMs: -Infinity };
      }

      function drop() {
        stopTimer();
        request.drop();
        view[field] = null;
      }

      function askWhenDue() {
        if (request.busy()) return;
        if (!isWanted()) {
          hold();
          return;
        }
        const sinceMs = view[field] === null ? Infinity : now() - view[field].askedAtMs;
        // Less than nothing: the computer's clock was set back.
        if (sinceMs < 0 || sinceMs >= SERVICES_EVERY_MS - TIMER_SLACK_MS) void send();
      }

      // In place of one that is on its way: that one is from before what happened.
      function askNow() {
        request.drop();
        if (view[field]) view[field] = { ...view[field], askedAtMs: -Infinity };
        askWhenDue();
      }

      async function send() {
        // Until this one is answered, what is known is what the one before brought.
        const { failed: failedBefore = false, answer = null, at = null, heldMs = null } = view[field] ?? {};
        const sent = { askedAtMs: now(), failed: failedBefore, answer, at, heldMs };
        view[field] = sent;
        stopTimer();
        // The summaries can come less often than that.
        timer = setTimer(() => {
          timer = null;
          askWhenDue();
        }, SERVICES_EVERY_MS);
        const answers = await request.send((signal) => [start({ signal })]);
        // Leaving gives it up, also between the end of the request and here.
        if (!answers || !view.ui || view[field] !== sent) return;
        if (refused(answers)) {
          finish(REFUSED_TEXT);
          return;
        }
        const [{ ok, status, body }] = answers;
        if (status === 404) {
          loseServices();
          return;
        }
        const failed = !ok || typeof body?.state !== "string" || data.known(body.atMs) === null;
        view[field] = failed ? { ...sent, failed, heldMs: null } : { ...sent, failed, answer: body, at: moment(), heldMs: null };
        onAnswer({ failed });
      }

      return { rest, drop, askWhenDue, askNow };
    }

    const listPoll = createServicePoll({
      field: "servicesNow",
      isWanted: () => Boolean(asks().services) && tellsServices() && !isHidden(),
      start: fetchServices,
      onAnswer: () => {
        view.drawProduction();
        // Their names stand in the table of the holders.
        view.drawHolders();
        drawPlaces();
      },
    });

    const servicePoll = createServicePoll({
      field: "serviceNow",
      isWanted: () => view.detail?.kind === "service" && tellsServices() && !isHidden(),
      start: (options) => fetchService(view.detail.name, options),
      onAnswer: ({ failed }) => {
        if (!failed) view.followPress();
        view.drawDetail();
      },
    });

    function askServicesWhenDue() {
      listPoll.askWhenDue();
      servicePoll.askWhenDue();
    }

    // This server has no such route: nothing of the services is there until the page is loaded
    // anew.
    function loseServices() {
      view.noServices = true;
      listPoll.drop();
      servicePoll.drop();
      correctPlace();
      view.drawHolders();
      drawPlaces();
    }

    // The time of that answer. As in the band, a run that goes on in it is taken to do so
    // only for a while. null: the answer's own time.
    function oneRange() {
      if (!oneGoesOn() || holdForMs(view.oneAnsweredAtMs, view.rangeS, view.oneFailed) >= 0) return null;
      const { fromS, toS } = view.one;
      return { rangeS: toS - fromS, fromS, toS: toS + (now() - view.oneAnsweredAtMs) / 1000, old: true };
    }

    // Does the shown tab have the lines of the engines that the runs name?
    const namesEngines = () => view.readsEngines && isHere(data.ENGINE_PANEL.series);

    // The runs can come behind the history, when the tab was chosen while they were on
    // their way: a line that nobody has asked for yet is asked for now, not with the next
    // turn of a long range.
    function drawNamedLines() {
      const keys = keysHere();
      const { rangeS: comingRangeS, time, keys: coming } = view.historyComing ?? {};
      if (comingRangeS === view.rangeS && filters.sameTime(time, view.time) && (coming === null || keys.every((key) => coming.includes(key)))) return;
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
      view.drawDetail();
      waitForOldEvents();
    }

    // Gives up an answer that is still on its way: who needs the events next asks at once.
    function dropEvents() {
      if (!eventsRequest.busy()) return;
      eventsRequest.drop();
      view.eventsAskedAtMs = -Infinity;
      view.eventsAskedRangeS = null;
    }

    // Every card is asked for, whichever is chosen: the sum of all is compared with the total.
    const energyQuestion = () => `${view.rangeS}: ${cards()}`;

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
      const answers = await energyRequest.send((signal) => [fetchEnergy(edges, cards(), { signal })]);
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

    // The two ends of the chosen range or time, without a line.
    function rangeEnds() {
      const nowS = now() / 1000;
      const { fromS, toS } = view.time ?? { fromS: nowS - view.rangeS, toS: nowS };
      return { t: [fromS, toS], stepS: 0, series: [] };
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
        historyTime: view.historyTime,
        historyTimeAskedAtMs: view.historyTimeAskedAtMs,
        historyFailed: view.historyFailed,
        askedAtMs,
        laterLinesAsked: view.laterLinesAsked,
      });
      noHistory();
    }

    // What the shown tab had when it was left; a tab without charts has nothing, and
    // neither has one that a detail covers.
    function takeHistory() {
      if (covered()) return;
      const kept = view.keptHistories.get(view.tab);
      if (!kept) return;
      ({
        history: view.history,
        historyRangeS: view.historyRangeS,
        historyKeys: view.historyKeys,
        historyTime: view.historyTime,
        historyTimeAskedAtMs: view.historyTimeAskedAtMs,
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
      view.history = { ...rangeEnds(), stepS: usualStepS() };
      view.historyRangeS = view.rangeS;
      view.historyTime = view.time;
      view.historyTimeAskedAtMs = now();
      view.drawHistory();
    }

    // The lines of another range must not stand under the one that is chosen
    // now: empty charts over its time take their place.
    function dropHistory() {
      view.history = rangeEnds();
      view.historyRangeS = null;
      view.historyTime = null;
      view.startAxes();
      view.drawHistory();
    }

    // The step that the chosen range or time will be answered in.
    const usualStepS = () => (view.time === null ? data.tierFor(view.rangeS, intervalMs()).stepS : data.spanStepS(view.time, nowOfServer()));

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
      // Nor is a run asked for with the runs that came while the page was hidden.
      if ((view.oneFailed || view.oneAskedRef !== view.detail?.ref) && oneDue()) void askOne();
      if (view.eventsFailedRangeS !== null && eventsDue()) void askEvents();
      askReadsWhenDue();
      askServicesWhenDue();
    }

    // Whether the host pauses, or its file could not be looked at: no switch ends that.
    const heldByHost = () => HOST_CAUSES.includes(data.pauseCause(view.summary?.paused));
    const mayQuiet = () => Boolean(view.summary?.mayQuiet) && view.summary.provider !== "none" && !heldByHost();

    async function setQuiet(quiet) {
      if (!mayQuiet()) return;
      view.ui.confirm.hidden = true;
      view.ui.error = "";
      view.ui.refusedByHost = false;
      const asking = quietRequest.send(() => [postQuiet(quiet)]);
      drawQuiet();
      drawState();
      const answers = await asking;
      if (!answers || !view.ui) return;
      if (refused(answers)) return finish(REFUSED_TEXT);
      const [{ ok, status, body }] = answers;
      if (!ok) view.ui.error = body?.error || NO_ANSWER_TEXT;
      // The host began to pause meanwhile: nothing was switched. A refusal that does not say
      // what pauses leaves that to the next summary.
      view.ui.refusedByHost = status === 409;
      const tells = typeof body?.quiet === "boolean" && (!view.ui.refusedByHost || Boolean(body.paused));
      // What the server says holds, not what was asked for.
      if (tells) {
        const { quietState, quietSinceMs } = body;
        view.summary = { ...view.summary, quiet: body.quiet, quietState, quietSinceMs, paused: body.paused ?? view.summary.paused };
        view.readUntil = data.readUntil(view.summary, view.readUntil);
        // Only a confirmed stop: any other reader may still be reading.
        if (data.cardsRest(view.summary)) view.summary = withoutReadings(view.summary);
        // The server's own figures go from the moment the host's pause is asked for.
        if (data.hostPauses(view.summary)) {
          view.summary = withoutServer(view.summary);
          placeServerParts();
        }
        noteHolders();
      }
      // A summary that was asked for before the switch may still tell the old state.
      if (tells || view.ui.refusedByHost) {
        summaryRequest.drop();
        void askSummary();
      }
      // What the open place says of now is from before this answer, whatever it is, and so is
      // one on its way to it. The place says that it loads: a request that fails must not
      // bring the old words back.
      readsRequest.drop();
      view.readsNow = null;
      if (showsReads()) void askReads();
      drawReading();
      // Without a pointer they tell of now too, and the next summary can be long in coming.
      view.drawLegends();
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

    // While it is paused the way out of that stands on the line itself.
    function buildResume() {
      view.ui.resume = button("resume", "Resume", () => {
        // Without a question only when the cards are known to be free.
        if (data.cardsNow(view.summary) === "free") void setQuiet(false);
        else askBeforeSwitch(false);
      });
      view.ui.resume.setAttribute("aria-label", "Resume GPU sampling");
      view.ui.resume.hidden = true;
      return view.ui.resume;
    }

    // What is needed seldom, on every tab (drawQuiet).
    function buildMore() {
      view.ui.more = buildMenu("more", "More");
      const { el, opener, words } = view.ui.more;
      opener.insertBefore(icon("ellipsis", "⋯"), words);
      opener.dataset.opens = "line reads";
      el.hidden = true;
      return el;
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
      // The question stays open meanwhile, for whoever wants to know before the answer.
      view.ui.confirmReads = button("confirm-reads", READS_TEXT, () => openReads(view.ui.confirmReads));
      view.ui.confirmReads.dataset.opens = "question reads";
      view.ui.confirmReads.hidden = true;
      words.append(view.ui.confirmText, view.ui.confirmRunning, view.ui.confirmReads);
      view.ui.confirm.append(words, actions);
      return view.ui.confirm;
    }

    function buildRanges() {
      const choices = OFTEN.map(({ label, seconds }) => ({ label, choose: () => setRange(seconds) }));
      const { el, buttons } = buildRadios("ranges", "range", "Time range", choices);
      const [others, all] = [buildMenu("other-ranges", "Other time range"), buildMenu("all-ranges", "Time range")];
      Object.assign(view.ui, { rangeButtons: buttons, otherRanges: others, allRanges: all });
      return [el, others.el, all.el];
    }

    // While a time is chosen none of them is what is shown.
    const isShownRange = (seconds) => view.time === null && seconds === view.rangeS;

    function drawRanges() {
      const entryOf = ({ label, seconds }) => ({ id: seconds, label, chosen: isShownRange(seconds), choose: () => setRange(seconds) });
      drawMenu(view.ui.otherRanges, data.RANGES.filter(({ seldom }) => seldom).map(entryOf), { resting: "Other" });
      drawMenu(view.ui.allRanges, data.RANGES.map(entryOf), { resting: "Range" });
      OFTEN.forEach(({ seconds }, place) => markRadio(view.ui.rangeButtons[place], isShownRange(seconds)));
      // With none of them chosen the group is still a stop of the Tab key.
      if (!OFTEN.some(({ seconds }) => isShownRange(seconds))) view.ui.rangeButtons[0].tabIndex = 0;
    }

    function buildControls() {
      const controls = element("div", "controls");
      // For the lanes on Runs, which have no charts with a menu of their own.
      view.ui.laneCards = view.buildCardsMenu("lane-cards");
      view.ui.resolution = element("span", "resolution");
      view.ui.time = element("span", "time", "Values now");
      controls.append(view.ui.laneCards.el, ...buildRanges(), view.buildFilterMenu(), view.ui.resolution, view.ui.time);
      return controls;
    }

    // Who has the cards and what needs a look first, each a way to its place.
    function buildLine() {
      const line = element("div", "line");
      line.setAttribute("role", "group");
      line.setAttribute("aria-label", "Now");
      view.ui.lineCards = button("line-cards", "", () => openPlace(data.CARDS_PLACE));
      view.ui.lineServices = button("line-services", "", () => openPlace(data.SERVICES_PLACE));
      view.ui.lineLook = button("line-look", "", () =>
        view.openConcern(tabs.lookPart(view.summary, { missedPolls: view.missed }).panel, view.ui.lineLook),
      );
      view.ui.lineLook.dataset.opens = "line look";
      view.ui.lineMark = element("span", "look-mark");
      view.ui.lineMark.setAttribute("aria-hidden", "true");
      view.ui.lineText = element("span", "line-text");
      view.ui.lineLook.append(view.ui.lineMark, view.ui.lineText);
      view.ui.lineMore = button("line-more", "", () => view.openEvents(view.ui.lineMore));
      view.ui.lineMore.dataset.opens = "line more";
      line.append(buildStatus(), buildResume(), buildMore(), view.ui.lineCards, view.ui.lineServices, view.ui.lineLook, view.ui.lineMore);
      return line;
    }

    function buildTabs() {
      view.ui.tabList = element("div", "tabs");
      view.ui.tabList.setAttribute("role", "tablist");
      view.ui.tabList.setAttribute("aria-label", "Monitor");
      view.ui.tabList.addEventListener("keydown", onTabKey);
      for (const { id, label } of tabs.TABS) {
        const el = button("tab", label, () => pressTab(id));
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
        // The part "Reserved" of each tab that has it.
        reserved: new Map(),
        panels: new Map(),
        // The menus of the cards beside the one of the charts (buildCardsMenu).
        cardsMenus: [],
        rows: new Map(),
        looks: new Map(),
        // The panel of the server's health while there is one.
        health: null,
        eventRows: new Map(),
        // The run that the button "Last run ended" leads to, by its key, or null.
        lastRunKey: null,
        // The rows of the earlier runs, and the keys of all of them.
        earlierRows: new Map(),
        earlierKeys: [],
        runTexts: new Map(),
        runsSentence: RUNS_SENTENCE,
        // What the comparison shows; null: there is none. Its radio buttons and the
        // figures they are for, its tables by group, its sentences, the runs of each
        // configuration by its key, and how many parts for an opened one were built.
        compared: null,
        // Whether it is a filter that leaves none of the compared and of the earlier runs.
        filteredOut: { compare: false, earlier: false },
        compareButtons: [],
        compareNames: [],
        comparedModels: new Map(),
        sentences: new Map(),
        comparedRuns: new Map(),
        openedCount: 0,
        // What the open question about the switch would set it to.
        askedQuiet: null,
        error: "",
        // Whether that is the server's word that the host pauses.
        refusedByHost: false,
        // The elements of what was pressed in a service's detail, once it was drawn.
        press: null,
      };
      view.ui.view = element("div", "view");
      view.ui.bar = element("div", "bar");
      view.ui.controls = buildControls();
      view.ui.bar.append(buildLine(), buildConfirm(), buildTabs(), view.ui.controls, view.buildChips());
      const parts = {
        overview: [buildEmpty("overview"), view.buildReserved("overview"), ...view.buildOverview()],
        // Who has reserved the cards is told also while there are no runs.
        runs: [view.buildReserved("runs"), buildEmpty("runs"), view.buildRuns()],
        server: [view.buildServer(), view.buildHolders(), view.buildEnergy()],
      };
      for (const [id, panel] of view.ui.tabPanels) panel.append(...parts[id]);
      const content = element("div", "content");
      // The shown tab's part of it: what a detail stands beside.
      view.ui.tabContent = element("div", "tab-content");
      view.ui.tabContent.append(...view.ui.tabPanels.values());
      content.append(view.ui.tabContent, view.buildDetail());
      view.ui.view.append(view.ui.bar, content);
      drawTabs();
      view.ui.view.addEventListener("keydown", onKeydown);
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

    // The switch, and the menu that has it while nothing is paused. What the Monitor reads is
    // told there too, also to who may not pause it.
    function drawQuiet() {
      const parts = [view.ui.resume, view.ui.more.el, view.ui.confirm];
      const hadKeyboard = parts.map((part) => part.contains(doc.activeElement));
      const [usable, busy, isPaused] = [mayQuiet(), quietRequest.busy(), Boolean(view.summary?.quiet)];
      const entries = [];
      if (tellsReads()) {
        entries.push({ id: "reads", label: READS_TEXT, title: kit.tooltipOf("monitor-reads"), choose: () => openReads(view.ui.more.opener) });
      }
      if (usable && !isPaused && !busy) entries.push({ id: "pause-cards", label: "Pause GPU sampling", choose: () => askBeforeSwitch(true) });
      drawMenu(view.ui.more, entries, { resting: "More" });
      view.ui.more.el.hidden = entries.length === 0;
      view.ui.resume.hidden = !usable || !isPaused;
      view.ui.resume.disabled = busy;
      view.ui.confirmReads.hidden = !tellsReads();
      if (!usable) view.ui.confirm.hidden = true;
      const words = CARDS_TEXT[data.cardsNow(view.summary)];
      write(view.ui.confirmRunning, words);
      view.ui.confirmRunning.hidden = !words;
      // What had the keyboard is gone, by the host's pause or by somebody else's press. While
      // an answer is waited for, setQuiet() gives it back after that.
      if (!busy && parts.some((part, place) => part.hidden && hadKeyboard[place])) focusQuiet();
    }

    // Everything the newest summary changes.
    function drawReading() {
      drawState();
      drawQuiet();
      view.ui.view.dataset.cards = view.summary?.provider === "none" && view.seen.size === 0 ? "none" : "some";
      drawTabs();
      drawLine();
      view.drawProduction();
      view.drawHolders();
      view.drawHealth();
      drawPlaces();
      view.drawGroups();
      drawValues();
      view.drawLook();
      view.drawEvents();
      view.drawReserved();
      view.drawOverview();
      view.drawDetail();
    }

    // Which tabs there are, which of them is shown, and what the bar has for it. A detail
    // that covers the chosen tab's panel takes the place of the controls too.
    function drawTabs() {
      const ids = offered();
      const isCovered = covered();
      for (const [id, el] of view.ui.tabButtons) {
        el.hidden = !ids.includes(id);
        el.setAttribute("aria-selected", String(id === view.tab));
        el.tabIndex = id === view.tab ? 0 : -1;
      }
      for (const [id, el] of view.ui.tabPanels) el.hidden = id !== view.tab || isCovered;
      view.ui.tabContent.hidden = isCovered;
      view.ui.detail.el.hidden = view.detail === null;
      view.ui.view.dataset.tab = view.tab;
      view.ui.view.dataset.beside = String(isBeside());
      // The events are those of the range, so its control stays when they cover the content.
      view.ui.controls.hidden = isCovered && view.detail.kind !== "events";
      view.placeChips();
      view.ui.laneCards.el.hidden = isCovered || view.ui.view.dataset.cards === "none" || view.tab !== "runs";
      view.ui.resolution.hidden = !asks().history;
      view.ui.time.hidden = !asks().history;
    }

    function drawLine() {
      const held = doc.activeElement;
      const who = tabs.cardsPart(view.summary, { missedPolls: view.missed });
      const defined = view.noServices ? null : tabs.servicesPart(view.summary, { missedPolls: view.missed });
      const look = tabs.lookPart(view.summary, { missedPolls: view.missed });
      view.ui.lineServices.hidden = defined === null;
      write(view.ui.lineServices, defined?.text ?? "");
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
      const { now: running, lanes, look } = view.ui.overview;
      const parts = [
        ...view.ui.tabPanels.values(), view.ui.detail.el, ...view.ui.tabButtons.values(), view.ui.controls, view.ui.laneCards.el,
        view.ui.filterMenu.el, view.ui.chips.el, view.ui.lineCards, view.ui.lineServices, view.ui.lineLook, view.ui.lineMore,
        running.el, view.ui.lastRun, lanes.el, view.ui.overtime.el, look.el, view.ui.allConcerns,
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
      // That there are no cards is how this server is, and nothing that passes.
      const noCards = view.summary?.provider === "none";
      const words = {
        runs: () => {
          if (!view.ui.runs.hidden) return "";
          if (noCards) return "This server has no cards, so there are no runs on cards to show.";
          return view.summary && cards().length === 0 ? "Runs are read with the cards, and no card is known here" : waiting;
        },
      };
      for (const [id, wordsOf] of Object.entries(words)) drawEmpty(id, view.enlarged === null ? wordsOf() : "");
    }

    // How much of the view what stays on top covers: the line, the tabs and the controls.
    const topHeight = () => view.ui.bar.offsetHeight;

    // Tells the style sheet the heights it cannot know: where what is scrolled to must end,
    // and that of the whole view, below whose top a detail beside the content fills the rest.
    function measureTop() {
      if (!view.ui) return;
      const { style, clientHeight } = view.ui.view;
      style.setProperty("--host-monitor-top", `${topHeight()}px`);
      style.setProperty("--host-monitor-height", `${clientHeight}px`);
    }

    // From a sentence to the part it is about, and the keyboard with it: to the
    // button of a chart's panel, else to the part itself. One that is not there now
    // leaves it where it is, and the top of its tab is shown.
    function openPlace(series) {
      focusSeries(series);
      if (!isHere(series)) return;
      if (isThere(series)) (view.ui.panels.get(series)?.enlarge ?? placeOf(series)).focus({ preventScroll: true });
      else view.ui.view.scrollTop = 0;
    }

    // Does this server have the part, whatever is hidden for now by an enlarged chart, by the
    // chosen figure or by another tab?
    function isThere(series) {
      const parts = {
        [data.CARDS_PLACE]: () => cards().length > 0,
        [data.HOLDERS_PLACE]: () => view.summary !== null && view.summary.holders !== undefined,
        [data.SERVICES_PLACE]: tellsServices,
        [data.HEALTH_SERIES]: () => view.ui.health !== null,
      };
      if (parts[series]) return parts[series]();
      return view.ui.panels.has(series) && (data.figureOf(series) === null || cards().length > 0);
    }

    // What an enlarged panel or a server without cards leaves in view.
    function drawPlaces() {
      const none = view.ui.view.dataset.cards === "none";
      const isEnlarged = (isKind) => view.enlarged !== null && isKind(data.panelForSeries(view.enlarged));
      // Before the first answer the server may have cards: their charts wait in their places. Left
      // first, as an enlarged chart of theirs ends with them, which decides the rest.
      const noOvertime = (view.summary !== null && cards().length === 0) || isEnlarged((panel) => !data.isCardPanel(panel));
      if (noOvertime) view.leavePlace(view.ui.overtime.el);
      const serverEnlarged = isEnlarged(data.isServerPanel);
      const noHolders = view.enlarged !== null || !isThere(data.HOLDERS_PLACE);
      const noEngineRuns = view.enlarged !== null || !view.ui.engineRuns.tells;
      const noProduction = view.enlarged !== null || !tellsServices();
      // Before they are hidden: a browser may take the focus away with that.
      if (noHolders) view.leavePlace(view.ui.holders);
      if (noEngineRuns) view.leavePlace(view.ui.engineRuns.el);
      if (noProduction) view.leavePlace(view.ui.production.el);
      view.ui.overtime.el.hidden = noOvertime;
      view.ui.holders.hidden = noHolders;
      view.ui.engineRuns.el.hidden = noEngineRuns;
      view.ui.production.el.hidden = noProduction;
      // With a filter that leaves none of them the lines stay, and say so.
      view.ui.compareToggle.hidden = view.ui.compared === null && !view.ui.filteredOut.compare;
      view.ui.compareToggle.setAttribute("aria-expanded", String(view.compareOpen));
      view.ui.compare.hidden = view.ui.compareToggle.hidden || !view.compareOpen;
      view.ui.runsToggle.hidden = view.ui.earlierRows.size === 0 && !view.ui.filteredOut.earlier;
      view.ui.runsToggle.setAttribute("aria-expanded", String(view.earlierOpen));
      view.ui.earlier.hidden = view.ui.runsToggle.hidden || !view.earlierOpen;
      // Nothing before the first answer: the server may not know the runs.
      view.ui.runs.hidden = none || view.enlarged !== null || view.noRuns || (view.runs === null && view.runsFailedRangeS === null);
      view.ui.server.hidden = view.enlarged !== null && !serverEnlarged;
      for (const [series, { el }] of view.ui.panels) {
        el.hidden = (view.enlarged !== null && view.enlarged !== series) || !data.figureShows(view.figure, series);
      }
      // One chart has the whole width.
      view.ui.overtime.panels.dataset.count = String([...view.ui.overtime.panels.children].filter((el) => !el.hidden).length);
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
      view.drawUnread();
      drawEmpties();
    }

    // The chosen range: its button, or the menu that has it. A narrow window has one for all.
    function focusRange() {
      const place = OFTEN.findIndex(({ seconds }) => isShownRange(seconds));
      const chosen = view.ui.rangeButtons[place] ?? view.ui.otherRanges.opener;
      chosen.focus({ preventScroll: true });
      if (doc.activeElement !== chosen) view.ui.allRanges.opener.focus({ preventScroll: true });
    }

    // Why no figure stands in this panel's header while the host pauses; "" where one can.
    const whyHeld = (panel) => data.heldValue(panel, view.summary)?.title ?? "";

    // The value now in every panel's header and in the server's row.
    function drawValues() {
      for (const { panel, el, value } of view.ui.panels.values()) {
        const text = data.valueNow(panel, view.summary, view.mode, view.filterNow());
        const why = whyHeld(panel);
        // Beside a line of a time that is over it says of when it is.
        write(value, view.time === null || why ? text : `now ${text.replace(/^[A-Z](?=[a-z])/, (first) => first.toLowerCase())}`);
        value.title = why;
        el.setAttribute("aria-label", why || `${panel.title}, now ${text}`);
      }
      data.PANELS.filter(data.isServerPanel).forEach((panel, place) => {
        const value = view.ui.serverValues[place];
        write(value, data.valueNow(panel, view.summary, view.mode));
        value.title = whyHeld(panel);
      });
    }

    function drawControls() {
      view.drawChoices();
      drawRanges();
      view.drawFilters();
      const stepS = historyIsOf() ? view.history.stepS : usualStepS();
      write(view.ui.resolution, data.resolutionText(stepS, intervalMs()));
    }

    // --------------------------------------------------- from place to place

    // What is shown, as the page writes it into its address.
    const placeNow = () => ({
      tab: view.tab, detail: view.detail && { ...view.detail }, rangeS: view.rangeS, mode: view.mode, figure: view.figure,
      ...(view.model !== null && { model: view.model }), ...(view.time !== null && { time: { ...view.time } }),
    });

    // Tells the page what is really shown, which is no change that a person made.
    const tellPlace = () => onPlace?.(placeNow(), { added: false });

    // Tells the page when change() leads to another place. One press can take several
    // steps, of which only the last is told. added: whether a detail opens with it.
    let untold = false;
    function byPerson(change, { added = false } = {}) {
      if (untold) {
        change();
        return;
      }
      const before = JSON.stringify(placeNow());
      untoldly(change);
      if (view.ui && JSON.stringify(placeNow()) !== before) onPlace?.(placeNow(), { added });
    }

    // For what the page itself asks for: it knows the place.
    function untoldly(change) {
      const outer = untold;
      untold = true;
      try {
        change();
      } finally {
        untold = outer;
      }
    }

    function takeMode(next) {
      view.mode = next;
      view.startAxes({ server: false });
      drawValues();
      view.drawHistory();
    }

    // Shows the charts of another figure of the cards, in the place of the ones before.
    function takeFigure(next) {
      view.figure = next;
      if (view.enlarged !== null && !data.figureShows(next, view.enlarged)) view.setEnlarged(null, { focus: false });
      view.startAxes({ server: false });
      drawPlaces();
      // Drawn or left while hidden, a chart has no width.
      for (const { panel, chart } of panelsHere()) if (data.isCardPanel(panel)) chart.resize();
      view.drawHistory();
    }

    function setFigure(next) {
      if (next === view.figure) return;
      byPerson(() => {
        takeFigure(next);
        void askHistory();
      });
    }

    function setMode(next) {
      if (next === view.mode) return;
      byPerson(() => {
        takeMode(next);
        void askHistory();
      });
    }

    function takeRange(seconds) {
      view.rangeS = seconds;
      view.runRowsShown = RUN_ROWS;
      view.eventRowsShown = EVENT_ROWS;
    }

    // A range takes the place of a chosen time.
    function setRange(seconds) {
      if (isShownRange(seconds)) return;
      byPerson(() => {
        takeRange(seconds);
        if (view.time !== null) takeTime(null);
        void askHistory();
        view.drawEvents();
      });
    }

    // null: no time but the range, up to now.
    function takeTime(next) {
      view.time = next;
      view.runRowsShown = RUN_ROWS;
      view.eventRowsShown = EVENT_ROWS;
      view.startAxes();
      drawValues();
      view.drawHistory();
    }

    function setTime(next) {
      if (filters.sameTime(next, view.time)) return;
      byPerson(() => {
        takeTime(next);
        void askHistory();
        view.drawEvents();
      });
    }

    // Everything of one model is here already: nothing is asked for.
    function takeModel(next) {
      view.model = next;
      view.startAxes();
      drawValues();
      view.drawHistory();
    }

    function setModel(next) {
      if (next !== view.model) byPerson(() => takeModel(next));
    }

    // Takes every filter away.
    function clearFilters() {
      byPerson(() => {
        setModel(null);
        if (typeof view.mode === "number") setMode(data.USUAL_MODE);
        setTime(null);
      });
    }

    // What the Monitor reads is one place, without a reference or a position.
    const nameOfDetail = ({ kind, ref, index, name }) => `${kind} ${ref ?? index ?? name ?? ""}`;
    const nameOf = (tab, detail) => (detail === null ? tab : nameOfDetail(detail));

    // Shows one tab or detail in place of the other, with what it needs: at once what is
    // due, and nothing for the one that is left. What stays in view goes on as it is: the tab's
    // content while a detail opens or closes beside it, and that detail while the tab beside it
    // changes. Says whether the tab's content was filled anew, or covered.
    //   pressed: the row that opens the detail; without it the way can lead back.
    //   focus: a detail that opens takes the keyboard from wherever it is on the page.
    //   instead: the detail takes the place of the one beside the content, also on the way back.
    //   wide: whether a detail has room beside the content from now on.
    function showPlace({ tab, detail = null }, { pressed = null, focus = false, instead = false, wide = view.isWide } = {}) {
      const [from, to] = [nameOf(view.tab, view.detail), nameOf(tab, detail)];
      const turns = from !== to;
      const [wasCovered, wasBeside, willCover] = [covered(), isBeside(), covers(detail, wide)];
      const contentStays = tab === view.tab && !wasCovered && !willCover;
      if (!turns && wasCovered && willCover) {
        if (tab !== view.tab) changeUnder(tab);
        return false;
      }
      if (!turns && contentStays) return false;
      const held = doc.activeElement;
      const nowhere = !held || held === doc.body;
      const inDetail = view.ui.detail.el.contains(held);
      const closes = view.detail !== null && detail === null;
      // Of a tab with an enlarged chart the place that it had without it.
      const { scrollTop: viewTop } = view.enlarged === null ? view.ui.view : view.ui;
      const scrollTop = wasBeside ? view.ui.detail.el.scrollTop : viewTop;
      if (!contentStays) {
        leavePointers();
        keepHistory();
      }
      // Once a detail covers the content, the way out of it leads to where that was scrolled to.
      if (wasBeside && willCover && tab === view.tab) wayToTab().scrollTop = viewTop;
      let origin = null;
      if (turns) {
        origin = takeOrigin(to, { tab, detail, back: pressed === null });
        // A detail that is left before it was whole hands on what it had still to restore. What
        // is held beside it is none of its rows.
        const left = view.unrestored ?? { scrollTop, row: view.rowOf(pressed ?? (wasBeside && !inDetail ? null : held)) };
        if (!origin && detail !== null && tab === view.tab && !instead) view.trail.push({ place: from, ...left });
        view.unrestored = null;
      } else if (tab !== view.tab) {
        // The details behind the open one stay, and lead back to it over the new tab.
        view.trail = view.trail.filter(({ place }) => place !== view.tab);
      }
      Object.assign(view, { tab, detail, isWide: wide });
      if (turns) {
        dropOne();
        dropSpans();
        dropReads();
        servicePoll.drop();
        // A look that is open is lost; an action under way is told where it was pressed.
        view.turnPress(detail?.kind === "service" ? detail.name : null);
        view.endDetailCharts();
        if (!asks().events) dropEvents();
      }
      if (!contentStays) {
        listPoll.rest();
        takeHistory();
        view.calledSeries = null;
        view.calledTop = null;
        if (view.enlarged !== null) view.setEnlarged(null, { focus: false });
      }
      drawTabs();
      drawEmpties();
      view.drawWayOut(closesAtOnce());
      if (turns && detail !== null) {
        view.resetDetail();
        view.drawDetail();
      }
      // The way back to a detail whose run is not here yet: drawDetail restores the rest.
      const early = origin !== null && detail !== null && !view.detailIsWhole();
      if (early) view.unrestored = { scrollTop: origin.scrollTop, row: nowhere || inDetail ? origin.row : null };
      if (!contentStays && !willCover) view.ui.view.scrollTop = (detail === null ? origin : wayFromTab())?.scrollTop ?? 0;
      if (detail !== null) detailScroller().scrollTop = !turns ? scrollTop : early ? 0 : (origin?.scrollTop ?? 0);
      if (turns && detail !== null && !origin) {
        // What was held in another detail is not in the page any more.
        if (pressed || focus || nowhere || inDetail || view.ui.view.contains(held)) view.focusDetail();
      } else if (closes || origin) {
        // Who is in the bar, in the tab beside the detail, or not in the Monitor at all, stays there.
        if ((nowhere || inDetail) && !view.focusRow(origin?.row ?? null)) (detail === null ? focusTab : view.focusDetail)();
      } else keepKeyboard(held);
      revealTab();
      measureTop();
      // Built or left while hidden, a chart has no width; beside a detail it has another one.
      if (!contentStays || wasBeside !== isBeside()) {
        for (const { chart } of panelsHere()) chart.resize();
      }
      if (!contentStays) fillTab();
      if (isBeside()) fillDetail();
      askReadsWhenDue();
      askServicesWhenDue();
      view.markLeads();
      return !contentStays;
    }

    // Where the tab was left for the first of the open details, or undefined: an address
    // opened that one, or the tab has changed beside it.
    const wayFromTab = () => view.trail.find(({ place }) => place === view.tab);

    // The same, and made where there is none.
    function wayToTab() {
      if (!wayFromTab()) view.trail.unshift({ place: view.tab, scrollTop: 0, row: null });
      return wayFromTab();
    }

    // Beside the tab's content a detail with no other one behind it is closed, and not left for
    // the step before.
    const closesAtOnce = () => isBeside() && view.trail.every(({ place }) => place === view.tab);

    // Where the detail that is left was opened from, when the way leads back there; the
    // details that were opened after it are forgotten. A detail that is opened anew is
    // one step further, also when it is one of those before.
    function takeOrigin(to, { tab, detail, back }) {
      if (tab !== view.tab) {
        view.trail = [];
        return null;
      }
      const at = back ? view.trail.map(({ place }) => place).lastIndexOf(to) : -1;
      if (at === -1) {
        if (detail === null) view.trail = [];
        return null;
      }
      const [origin] = view.trail.splice(at);
      return origin;
    }

    // Another tab under the same detail, which stays as it is.
    function changeUnder(tab) {
      const held = doc.activeElement;
      view.tab = tab;
      view.trail = [];
      drawTabs();
      keepKeyboard(held);
      revealTab();
    }

    // A person goes to a tab, out of a detail too. One beside the tab's content stays where the
    // next tab has rows of its kind.
    function show(tab) {
      const stays = isBeside() && (tab === view.tab || tabs.keepsDetail(tab, view.detail.kind));
      byPerson(() => showPlace({ tab, detail: stays ? view.detail : null }));
    }

    function showTab(id) {
      if (view.ui && offered().includes(id)) show(id);
    }

    // The chosen tab leads out of a detail that covers it as "Back" does.
    function pressTab(id) {
      if (covered() && id === view.tab) {
        goBack();
        return;
      }
      show(id);
      focusTab();
    }

    // el: the row or button that leads there; while that detail is open already, to its
    // beginning. Pressed in the tab beside an open one, the detail takes that one's place, and
    // closing it gives the keyboard to el.
    function openDetail(detail, el) {
      const instead = isBeside() && !covers(detail) && !view.ui.detail.el.contains(el);
      if (instead && closesAtOnce()) wayToTab().row = view.rowOf(el);
      if (view.detail !== null && nameOf(view.tab, view.detail) === nameOf(view.tab, detail)) {
        detailScroller().scrollTop = 0;
        view.focusDetail();
        return;
      }
      byPerson(() => showPlace({ tab: view.tab, detail }, { pressed: el, instead }), { added: !instead });
    }

    // From el to what the Monitor reads.
    const openReads = (el) => openDetail({ kind: "reads" }, el);

    // Out of a detail: the page knows the step before and answers with goTo().
    // The range can be changed beside a detail, and over the events also where they cover the tab;
    // a run and a card have the filters that lead to them alone.
    function goBack() {
      if (onBack) onBack({ closes: closesAtOnce(), keeps: isBeside() || ["events", "run", "card"].includes(view.detail?.kind) });
      else byPerson(() => showPlace({ tab: view.tab }));
    }

    // The detail's run has another reference than the one it was asked for with.
    function renameDetail(ref) {
      view.detail = { kind: "run", ref };
      view.oneAskedRef = ref;
      view.markLeads();
      tellPlace();
    }

    // Shows the place that the page names; onPlace is called for it only when another one
    // had to be taken. A tab, a range, a choice of cards or a figure that it does not name stays;
    // without a model or a time it is not narrowed to one.
    function goTo({ tab = view.tab, detail = null, rangeS = view.rangeS, mode = view.mode, figure = view.figure, model = null, time = null }, { focus = false } = {}) {
      if (!view.ui) return;
      // Which cards and tabs there are is known with the first summary (takeSummary).
      const nextMode = view.summary === null || hasCard(mode) ? mode : data.USUAL_MODE;
      const nextTab = offered().includes(tab) ? tab : "overview";
      const lacks = { reads: () => view.noReads, service: () => view.noServices || (view.summary !== null && !tellsServices()) };
      const nextDetail = lacks[detail?.kind]?.() ? null : detail;
      const nextTime = view.takesTime() ? time : null;
      untoldly(() => {
        const [oldRangeS, oldMode, oldFigure, oldTime] = [view.rangeS, view.mode, view.figure, view.time];
        if (rangeS !== oldRangeS) takeRange(rangeS);
        if (!filters.sameTime(nextTime, oldTime)) takeTime(nextTime);
        if (model !== view.model) takeModel(model);
        if (nextMode !== oldMode) takeMode(nextMode);
        if (figure !== oldFigure) takeFigure(figure);
        const moved = showPlace({ tab: nextTab, detail: nextDetail }, { focus });
        if (view.rangeS === oldRangeS && view.mode === oldMode && view.figure === oldFigure && filters.sameTime(view.time, oldTime)) return;
        drawControls();
        view.drawEvents();
        // Before the first summary there is nothing to ask for; it asks for the rest.
        if (!moved && view.summary !== null) void askHistory();
      });
      if (nextMode !== mode || nextTab !== tab || nextDetail !== detail || nextTime !== time) tellPlace();
    }

    // Which cards and tabs there are has changed. An address can name a card that is not
    // here: then all of them are shown together. The page is told once when the place is another one.
    function correctPlace() {
      const before = JSON.stringify(placeNow());
      if (!hasCard(view.mode)) view.mode = data.USUAL_MODE;
      // A server that tells no services has no detail of one: its address leads to the tab.
      if (view.detail?.kind === "service" && !tellsServices()) showPlace({ tab: view.tab });
      offerTabs();
      if (JSON.stringify(placeNow()) !== before) tellPlace();
    }

    // ------------------------------------------------------------ the tabs

    // When the chosen tab is not offered any more, the first one takes its place.
    // One that goes does not take the keyboard along, and with other tabs before it the
    // chosen one stays in sight.
    function offerTabs() {
      const ids = offered();
      if (!ids.includes(view.tab)) {
        showPlace({ tab: "overview", detail: view.detail });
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
      const holds = asks().history && historyIsOf() && keysHere().join() === view.historyKeys.join() && !historyDue();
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

    // The same for a detail beside the tab's content, which goes on asking for its own alone.
    function fillDetail() {
      if (view.summary === null) return;
      if (isHidden()) {
        // What asks for the history asks for these too.
        view.historyAskedAtMs = -Infinity;
        return;
      }
      if (eventsDue()) void askEvents();
      if (runsDue()) void askRuns();
      if (oneDue()) void askOne();
    }

    // Nothing says that the pointer left a part that is hidden now, a chart as little as a
    // row.
    function leavePointers() {
      view.setHighlight(null);
      view.cursor = null;
      view.hoveredRun = null;
      view.focusedRun = null;
      view.hoveredConfiguration = null;
      view.focusedConfiguration = null;
      Object.assign(view.ui.energy, { hovered: null, focused: null });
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
      pressTab(ids[(to + ids.length) % ids.length]);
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
      [data.CARDS_PLACE]: view.ui.overview.now.el,
      [data.HOLDERS_PLACE]: view.ui.holders,
      [data.SERVICES_PLACE]: view.ui.production.el,
      [data.HEALTH_SERIES]: view.ui.health?.el,
    });
    const placeOf = (series) => view.ui.panels.get(series)?.el ?? otherPlaces()[series];

    // Shows the tab of the place first, and of the charts of the cards the one that is meant.
    // One on a tab that is not offered leads nowhere.
    function focusSeries(series) {
      const home = tabs.tabOf(series);
      if (!view.ui || !offered().includes(home)) return;
      byPerson(() => {
        const wasHere = home === view.tab && !covered();
        const changes = !data.figureShows(view.figure, series);
        if (changes) takeFigure(data.figureOf(series));
        // A tab that is shown anew asks for its lines, by the figure it has now.
        show(home);
        if (changes && wasHere && view.summary !== null) void askHistory();
      });
      const called = placeOf(series);
      const isMissing = view.summary !== null && !isThere(series);
      // Which panels there are, and what stands above them, is known with the first answer.
      view.calledSeries = view.summary === null ? series : null;
      view.calledTop = view.ui.view.scrollTop;
      if (!called || isMissing) return;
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

    // To where the switch is now, or could be told of.
    function focusQuiet() {
      if (!view.ui.resume.hidden) view.ui.resume.focus();
      else if (!view.ui.more.el.hidden) view.ui.more.opener.focus();
      else focusTab();
    }

    // quiet: what the switch would be set to.
    function askBeforeSwitch(quiet) {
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
      const wasMenu = closeMenu({ focus: true });
      if (!wasMenu && !closeInnermost()) return;
      event.preventDefault();
      event.stopPropagation();
    }

    // Behind an open menu. Says whether there was something to close.
    function closeInnermost() {
      if (!view.ui.confirm.hidden) cancelSwitch();
      else if (view.enlarged !== null) view.setEnlarged(null);
      else if (view.detail !== null) {
        // In a service's detail it is the "Cancel" of an open look first.
        if (!view.cancelPress()) goBack();
      } else return false;
      return true;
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
      for (const request of [summaryRequest, historyRequest, runsRequest, runRequest, eventsRequest, energyRequest, quietRequest]) request.drop();
      dropSpans();
      dropReads();
      listPoll.drop();
      servicePoll.drop();
      view.turnPress(null);
      view.endDrag();
      if (!view.ui) return;
      closeMenu();
      view.endDetailCharts();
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

    // series: the part to show, and with it its tab; tab: else the tab to show; place: the
    // tab, the range, the choice of cards, the figure and the detail to show, and with part the
    // part of the tab to go to. An open Monitor that is given none of them stays as it is.
    function open({ series, tab: wanted, place = null } = {}) {
      if (view.ended !== null) {
        root.replaceChildren(element("p", "ended", view.ended));
        return;
      }
      const home = tabs.tabOf(series) ?? wanted;
      const led = series ?? place?.part;
      // The figure that the page takes to be shown.
      let figure = null;
      untoldly(() => {
        if (!view.ui) {
          reset();
          const first = home ?? place?.tab;
          if (offered().includes(first)) view.tab = first;
          build();
          fitWidth();
          view.drawChoices();
          drawReading();
          view.drawWaiting();
          revealTab();
          measureTop();
          tick();
        }
        if (place) goTo(place, { focus: true });
        figure = view.figure;
        showTab(home);
        if (led) focusSeries(led);
      });
      // The page takes it that this tab is shown now, without a detail, and with the figure
      // of before.
      if (home && (!offered().includes(home) || view.detail !== null || view.figure !== figure)) tellPlace();
    }

    // The page is seen again: asks at once for what a tick would ask for.
    function wake() {
      if (view.ui && !isHidden()) tick();
    }

    function close() {
      stop();
      root.replaceChildren();
    }

    // Whether a detail has room beside the tab's content; an open one stays open when that
    // changes. A width that is not known, as that of a page that is not shown, changes nothing.
    function fitWidth() {
      const { clientWidth } = root;
      if (!(clientWidth > 0)) return;
      const wide = clientWidth >= BESIDE_FROM_PX;
      if (view.detail !== null) showPlace({ tab: view.tab, detail: view.detail }, { wide });
      view.isWide = wide;
    }

    // The page's word that the Monitor has another size.
    function fit() {
      if (view.ui) fitWidth();
      resize();
    }

    function resize() {
      if (view.ui) revealTab();
      measureTop();
      for (const { chart } of view.ui?.panels.values() || []) chart.resize();
      if (view.ui) view.resizeDetailCharts();
    }

    // Those of this file that the parts call.
    share({
      cards, groupsPanel, offered, asks, isHere, panelsHere, keysNow, looksNow, askHistory, energyDue, askEnergy,
      isThere, isBeside, detailScroller, eventsHoldForMs, runsHoldForMs, runsTold, runsComing, oneRange, keepKeyboard, focusTab, drawEmpty,
      drawEmpties, openPlace, drawPlaces, focusRange, drawValues, drawControls, setMode, setFigure, setModel, setTime, clearFilters, historyIsOf, nowOfServer, showTab,
      byPerson, nameOfDetail, askSpans, tellsReads, tellsRunReads, runReadsFor, askReadsWhenDue, askRunReads, openDetail,
      renameDetail, goBack, placeOf, resize, moment, passedSince, serverNow, tellsServices, askServiceNow: servicePoll.askNow,
    });

    return { open, close, resize: fit, focusSeries, goTo: (place) => goTo(place), showTab, wake };
  }

  const HostMonitorView = { createHostMonitorView };

  if (typeof window !== "undefined") {
    window.HostMonitorView = HostMonitorView;
  }

  if (typeof module !== "undefined" && module.exports) {
    module.exports = HostMonitorView;
  }
})();
