// The detail of a run and of a card in the Monitor, and the address of what it shows
// (design: docs/plans/2026-12-24-host-monitor-details-design.md, both slices), as
// data. Pure; it touches neither the page nor the browser's history. Every rule about a
// run, a card or a comparison is one of web/host-monitor-data.js or of
// web/host-monitor-tabs.js; here is only what a detail says in which order.
//
// A figure that is not known reads "not known", never 0. Every text may hold words that a
// file or a command line gave: the page shows them as text, never as markup.
//
// ADDRESSES
//
// A place is what an address says of the Monitor:
//   { tab, detail, rangeS, mode, figure, model, time }
//   tab: the id of the shown tab; with a detail that of the tab under it.
//   detail: null, { kind: "run", ref }, { kind: "card", index }, { kind: "service", name }, which
//     is a service that the host defines (web/host-services.js), { kind: "events" }, which is
//     what needs a look and what happened, or { kind: "reads" }, which is what the Monitor reads
//     (web/host-monitor-reads.js). These two have nothing beside their kind.
//   rangeS: the chosen range in seconds, one of data.RANGES.
//   mode: which cards are chosen, as the view has it: "summary" (one line for all of them),
//     "cards" (a line for each) or the position of one. Whether there is such a card is not
//     known here.
//   figure: what the charts of the cards show, the id of one of data.CARD_FIGURES.
//   model: only where the Monitor is narrowed to one model: its full name, as data.modelNameOf()
//     gives it. Whether the shown range has such a model is not known here.
//   time: only where a stretch of time is chosen: { fromS, toS } in whole seconds, from a minute
//     to 30 days. The card that the Monitor is narrowed to is mode.
//   part: only in the place of an address of before that names a part of a tab: the place
//     (data.SERVICES_PLACE) to go to there. It is written into no address.
//
// parseAddress(search) -> a place, or null when the Monitor is closed.
//   search: location.search, with or without its "?". A value that is not in the design's
//   table counts as left out: the usual range, all cards together, their power, the tab
//   Overview, no detail, no model and no time. An address with one of the tabs of before (OLD_TABS) leads to where
//   that is now, and is never written again.
//   A reference in capital digits is the same one, as for the server; the place has it in
//   small digits, and so has every address that is written.
// writeAddress(search, place) -> the new query, "" or beginning with "?".
//   place: as above, where only tab is needed; null: the Monitor is closed. Every other
//   parameter of the page stays as it is written and in its order, ours stand behind them.
//   A reference that is not one, or a name that no service can have, is never written: the
//   address is then that of the tab. Whether there is such a service is not known here.
//
// PARTS OF A DETAIL
//
//   section: { id, heading, empty, parts, rows, link }
//     empty: the one line in place of everything else when the section has nothing to say,
//       else "". rows, link and, in the section "time", notes can be there beside it.
//     parts: [{ heading, facts, notes }], heading "" when it needs none.
//       facts: [{ id, label, text, detail }], detail being more to say of the text, or "".
//       notes: whole sentences, to be drawn below the facts.
//     rows: rows of runs, or in a card's section "holders" rows of holders (see there).
//     link: { text, tab } to a tab of the Monitor, or null.
//   row of a run: { key, ref, who, model, started, ended, duration }
//     key: the run's key in the band and in the lists. ref: what leads to its detail, null
//     when the server sent none: then it is plain text.
//   card: { index, label, mark, token }, as data.namedCard() gives it.
//
// FIGURES OVER TIME
//
// The section "time" of a detail that is given a history has two more fields:
//   { ..., asks, charts }
//     asks: [{ id, keys, fromS, toS, final, refreshMs }], the requests to
//       GET /api/host/history?keys=&fromS=&toS=, at most 16 keys and from one minute to 30
//       days each. id: stays the same while a run goes on. final: asked for once, as nothing
//       comes after toS; else again every refreshMs, the pace of a range of that length and
//       never under a minute, the shortest step of a span's answer.
//       When to ask is said by askDue(). None when there is nothing to ask for, or no more.
//     charts: [{ id, ask, series, title, sentence, sync, keys, mode, state, text, stale,
//       history, summary, runs, looks, limits }], none while empty is said.
//       id: "busy", "mem", "power", "temp" or "tokens". ask: the id of its request.
//       series, title, sentence: those of its panel, data.panelForSeries(series); only the
//         tokens have a sentence of their own, as they are what a port answered.
//       sync: the group whose charts share one cursor. It is the details' own and has to
//         replace the syncKey that data.chartInput() gives, which is the other charts'.
//       state: "drawn", or without a line "loading", "failed" or "nothing"; text says so in
//         words, "" when drawn. For "nothing" text is one of three: nothing was recorded, the
//         time is older than the history is kept, or nothing was recorded in the part of it
//         that is still kept. When every chart is "nothing", empty says it for all of them.
//         A chart that is drawn from later than asked for, as what is older is no longer kept,
//         has that in the notes.
//       looks: the look of every model of the shown runs (data.modelLooks) for a run's chart, by
//         which its line has the colour that the model has on the tabs; undefined for a card's.
//       stale: "", or that the answer behind the chart is an older one and until when it
//         reaches: the newest request failed, or the run ended and the answer until its end
//         is not here yet. The older answer stays drawn. The notes say it where there are
//         facts, or no charts, that are of such an answer.
//       history: the answer to draw, only when drawn, else null. With keys, mode, summary
//         and runs it is what data.chartInput() and data.legendFor() take. summary has only
//         the cards of this chart, so that limits and axis are not those of others.
//       limits: [{ card, value, label }], label being its name on the page. card: null when
//         every card of the chart is in the summary and has this same limit; else each is one
//         card's, to be named while that card is pointed at. One that is not named is not to
//         be drawn either: data.chartInput() knows only the cards that are left.
//   history, as both details take it: a Map from an ask's id to { ask, askedAtMs, failed,
//     answer, answered }: the request as it was sent last, when, whether the last one that
//     came back failed, the newest answer or null, and the request which that one is for;
//     without answered it is ask. To be kept while the detail is open, also for an ask that
//     is no longer listed, and emptied with it. Left out or null, the page draws no charts: a
//     run's section is then only a sentence and a card has none.
//   spansIgnored, as both take it: true once ignoresSpans() was true of an answer. Where there
//     would be something to ask for, the section then says so and asks for nothing.
//
// ignoresSpans(answer) -> whether an answer for a span is that of an older server, which
//   answers the last hour instead.
// askDue(ask, last, { nowMs, intervalMs }) -> whether to send it now.
//   last: what history has for its id, or undefined. A request that was given up has to be
//   taken out of history, or it counts as sent.
//
// A RUN
//
// findRun(answer, ref) -> { run, count }: the run with this reference in an answer for the
//   runs, null without one, and how many have it. The route for one run is to be asked
//   when count is not 1.
// runCase(run, answer) -> { id, line, why }
//   answer: the one that has the run. id: "both", "recorded" or "seen". line: the first
//   line of the detail. why: for "seen" why no record is known now; for "recorded" that
//   the run may also be listed as seen, where that can be; else "".
// runDetail(ref, { runs, range, one, oneRange, failed, figure, references, summary, history,
//   spansIgnored, reads })
//   runs: the newest answer for the runs of the chosen range, or null.
//   range: { rangeS, fromS, toS, old } of it, as data.runBand() is given it.
//   one: the answer of GET /api/host/run for this very reference, or null while there is
//     none. Whatever run it has is taken as the one meant, so an answer for an earlier
//     address must not be handed over. oneRange: as range, for it; left out it is the
//     answer's own.
//   failed: whether the last request for it could not be answered.
//   figure, references: what is chosen under Runs, as data.compareRuns() takes them.
//   summary: the newest one, or null; for the pace, the limits and the time of now.
//   history, spansIgnored: see above.
//   reads: the section "What the Monitor read meanwhile", as runReads() of
//     web/host-monitor-reads.js gives it, or a function (run, times) that returns it, called
//     with the run that is shown and with its times. null, or left out: no such section, as for
//     a server that does not tell its reads.
//   -> { state, text, ref, note, key, case, head, sections }
//   state: "shown", or without a run "loading", "failed" (it could not be read) or
//     "not-kept" (the server knows none, or could not look at every record; text says which).
//     text: the one line of those three, "" when shown. Without a run note is "", ref, key,
//     case and head are null and sections is empty.
//   ref: the shown run's own reference, the one that belongs into the address. It is another
//     than the one asked for when that was a record's and the Monitor has seen the record's
//     container since: the view then writes this one with replaceState, so that no entry is
//     added to the browser's history.
//   note: that another run has the same address, or "". key: the run's key. run: the run, only when shown.
//   case: runCase(). head: { title, facts, cards }, title being the heading, facts as in a
//     section, cards the cards that lead to their details, none when they are not known.
//   sections, always in this order: "result", "valid", "varied", "against", "cards", "time",
//     and last "reads", only when reads gives it.
//
// A CARD
//
// cardDetail(index, { summary, missedPolls, runs, range, told, events, lost, lastHeld, history,
//   spansIgnored })
//   summary: the newest one, or null. missedPolls: as everywhere on this page.
//   runs, range: as above. events: the newest answer for the events, or null.
//   told(id): whether runs can know this holder, as data.holderUsage() is given it. The view
//     must pass it: true only for a holder that has been listed without a break since before
//     runs was asked for. One that left and came back keeps its id, and the run without an
//     end that an older answer has of it is the earlier one. Left out, every holder counts
//     as known.
//   lost: { gpu, note } of a card that was seen before and is not in the reading, as
//     overview() is given it, or null.
//   lastHeld: { ids, atMs }, who held the card in the last list of holders that had somebody
//     on it, and the time of that list; null when there was none since the page opened. The
//     runs can be older than that: until they have the end of each of these holders, the
//     newest run that ended on the card is not its last release. An answer that was cut and
//     lacks one of them may never have it: that is no wait, and no release is told then.
//   history, spansIgnored: see above.
//   -> { index, head, sections }
//   head: { title, name, mark, token, state, text, note }. name: its model or "".
//     state: "held", "free", "unlisted" (in use with no process listed), "missing" (from
//     the reading) or "unknown". text: the same in words, by the rules of its tile.
//   sections, always in this order:
//     "holders": rows { key, ref, who, model, memory, running }, memory on this card; ref
//       is null until the answer for the runs can know the holder and has its run.
//     "release": one row, the run that was the last to hold the card, or its empty line.
//     "time": only with a history, and only when "release" has its row or waits for the
//       record of the newest release, which both then say; else the empty line of "release"
//       says why it is not there. Its facts "busy", "mem", "power" and "temp" are the server's
//       mean and highest value since that release, with how much was read as detail. Answered
//       in quarters of an hour they can begin a little before it, which a note then says.
//     "margins": the facts "temp", "power" and "mem", each with its distance as detail.
//     "runs": at most ten rows, the newest first, and the link to all of them.

// Wrapped so its helpers never leak into (or clash with) the other classic
// <script> globals; the public surface is the exported object below.
(function () {
  function resolveData() {
    if (typeof window !== "undefined" && window.HostMonitorData) return window.HostMonitorData;
    return typeof require !== "undefined" ? require("./host-monitor-data") : null;
  }

  function resolveTabs() {
    if (typeof window !== "undefined" && window.HostMonitorTabs) return window.HostMonitorTabs;
    return typeof require !== "undefined" ? require("./host-monitor-tabs") : null;
  }

  function resolveFilters() {
    if (typeof window !== "undefined" && window.HostMonitorFilters) return window.HostMonitorFilters;
    return typeof require !== "undefined" ? require("./host-monitor-filters") : null;
  }

  const data = resolveData();
  const tabs = resolveTabs();
  const filters = resolveFilters();
  const { known } = data;

  // ------------------------------------------------------------- addresses

  const PARAMETERS = ["monitor", "run", "card", "service", "from", "range", "cards", "figure", "model", "time"];
  const DETAIL_KINDS = ["run", "card", "service", "events", "reads"];
  const FIRST_TAB = "overview";
  // The names of the tabs that are gone, with the place that each leads to. Cards had every
  // card and all four of their charts: an address of it that names no card means that.
  const OLD_TABS = new Map([
    ["measuring", { tab: "runs" }],
    ["services", { tab: "overview", part: data.SERVICES_PLACE }],
    ["cards", { tab: "overview", mode: "cards", figure: "all" }],
    // As an address it is the detail of the same name.
    ["events", { tab: "overview" }],
  ]);
  // In an address each card has a word of its own, as "cards=cards" would say nothing.
  const EACH_CARD = "each";
  const USUAL_RANGE_S = data.RANGES.find(({ initial }) => initial).seconds;

  // As the server writes it.
  const isRef = (value) => typeof value === "string" && /^[0-9a-f]{12}$/.test(value);
  // As the server takes it: capital digits too, which it makes small. null: it is none.
  const refIn = (value) => (typeof value === "string" && isRef(value.toLowerCase()) ? value.toLowerCase() : null);
  // The position of a card, or null.
  const positionIn = (value) => (/^(0|[1-9]\d{0,3})$/.test(String(value)) ? Number(value) : null);
  // The name of a service, as the server and the host's helper take it.
  const isServiceName = (value) => typeof value === "string" && /^[a-z0-9][a-z0-9-]{0,39}$/.test(value);
  const tabIn = (value) => tabs.TABS.find(({ id }) => id === value)?.id ?? FIRST_TAB;
  const rangeIn = (value) => data.RANGES.find(({ seconds }) => String(seconds) === String(value))?.seconds ?? USUAL_RANGE_S;
  const modeIn = (value) => (value === "cards" ? value : (positionIn(value) ?? data.USUAL_MODE));
  const figureIn = (value) => data.figureNamed(value)?.id ?? data.USUAL_FIGURE;
  // The choice of cards that an address names; usual: what it means without one.
  function modeOfAddress(value, usual) {
    if (value === EACH_CARD) return "cards";
    return value === "summary" ? value : (positionIn(value) ?? usual);
  }

  function detailIn(kind, { ref, index, name }) {
    if (kind === "run" && refIn(ref) !== null) return { kind, ref: refIn(ref) };
    if (kind === "card" && positionIn(index) !== null) return { kind, index: positionIn(index) };
    if (kind === "service" && isServiceName(name)) return { kind, name };
    if (kind === "events" || kind === "reads") return { kind };
    return null;
  }

  function parseAddress(search) {
    const params = new URLSearchParams(search ?? "");
    if (!params.has("monitor")) return null;
    const named = params.get("monitor");
    const detail = detailIn(named, { ref: params.get("run"), index: params.get("card"), name: params.get("service") });
    const tab = DETAIL_KINDS.includes(named) ? params.get("from") : named;
    const { part = null, ...old } = OLD_TABS.get(tab) ?? { tab: tabIn(tab) };
    const [model, time] = [filters.modelIn(params.get("model")), filters.timeNamed(params.get("time"))];
    return {
      tab: old.tab,
      detail,
      rangeS: rangeIn(params.get("range")),
      mode: modeOfAddress(params.get("cards"), old.mode ?? data.USUAL_MODE),
      figure: params.has("figure") ? figureIn(params.get("figure")) : (old.figure ?? data.USUAL_FIGURE),
      ...(model !== null && { model }),
      ...(time !== null && { time }),
      // Under a detail the tab is shown as it is.
      ...(part !== null && detail === null && { part }),
    };
  }

  // The "&" keeps a "?" that belongs to the name.
  const nameOf = (pair) => [...new URLSearchParams(`&${pair}`).keys()][0];

  function writeAddress(search, place) {
    const pairs = String(search ?? "").replace(/^\?/, "").split("&");
    const written = pairs.filter((pair) => pair !== "" && !PARAMETERS.includes(nameOf(pair)));
    if (place) {
      const tab = tabIn(place.tab);
      const detail = detailIn(place.detail?.kind, place.detail ?? {});
      const [rangeS, mode, figure] = [rangeIn(place.rangeS), modeIn(place.mode), figureIn(place.figure)];
      written.push(`monitor=${detail?.kind ?? tab}`);
      const which = detail?.ref ?? detail?.index ?? detail?.name ?? null;
      if (which !== null) written.push(`${detail.kind}=${which}`);
      if (detail) written.push(`from=${tab}`);
      if (rangeS !== USUAL_RANGE_S) written.push(`range=${rangeS}`);
      if (mode !== data.USUAL_MODE) written.push(`cards=${mode === "cards" ? EACH_CARD : mode}`);
      if (figure !== data.USUAL_FIGURE) written.push(`figure=${figure}`);
      const [model, time] = [filters.modelIn(place.model), filters.timeIn(place.time)];
      if (model !== null) written.push(`model=${encodeURIComponent(model)}`);
      if (time !== null) written.push(`time=${filters.timeName(time)}`);
    }
    return written.length > 0 ? `?${written.join("&")}` : "";
  }

  // ----------------------------------------------------------------- parts

  const NOT_KNOWN = "not known";
  const NOT_NOW = "Not known now";
  // The server answers so many runs at most: what a cut answer lacks can still be there.
  const AMONG_ANSWERED = "among the runs that were answered; the server left some out";
  const NONE_ANSWERED = `None ${AMONG_ANSWERED}.`;

  const inWords = (text) => (text === null || text === undefined || text === "" || text === data.NOT_REPORTED ? NOT_KNOWN : text);
  const fact = (id, label, text, detail = "") => ({ id, label, text: inWords(text), detail });
  const part = (heading, facts, notes = []) => ({ heading, facts, notes });
  const section = (id, heading, { empty = "", parts = [], rows = [], link = null }) => ({ id, heading, empty, parts, rows, link });

  const runsIn = (answer) => (Array.isArray(answer?.runs) ? answer.runs : []);
  const recordedIn = (answer) => (Array.isArray(answer?.recorded) ? answer.recorded : []);
  // Only a run that the Monitor saw has a first sight.
  const isRecordedOnly = (run) => known(run.firstSeenS) === null;
  const keyOf = (run) => (isRecordedOnly(run) ? run.id : data.runKey(run));
  const refOf = (run) => (isRef(run?.ref) ? run.ref : null);
  const rangeOf = (answer, range) => range ?? { rangeS: answer.toS - answer.fromS, fromS: answer.fromS, toS: answer.toS };
  const rangeName = ({ rangeS }) => {
    const label = data.RANGES.find(({ seconds }) => seconds === rangeS)?.label;
    return label ? `the last ${label}` : "the chosen range";
  };

  // The end of a run that was seen, by data.runTimes().
  const endText = ({ state, ended }) =>
    ({ running: "not over yet", ended, unseen: `after ${ended}`, unread: `${NOT_KNOWN}, last seen ${ended}` })[state];

  function runRow(run, answer, range) {
    const times = data.runTimes(run, answer, range);
    return {
      key: data.runKey(run),
      ref: refOf(run),
      who: data.withLabel(run, data.holderName(run)),
      model: inWords(run.model),
      started: times.began,
      ended: endText(times),
      duration: inWords(times.length),
    };
  }

  // ----------------------------------------------------------------- a run

  function findRun(answer, ref) {
    const found = isRef(ref) ? [...runsIn(answer), ...recordedIn(answer)].filter((run) => run.ref === ref) : [];
    return { run: found[0] ?? null, count: found.length };
  }

  const READS_NONE = "This server reads no run records.";
  const NONE_NAMES_IT = "No record that is known now names this run's container.";
  const NO_CONTAINER = "A record is matched by its container, and this run is a process outside one.";

  function runCase(run, answer) {
    if (isRecordedOnly(run)) {
      return { id: "recorded", line: data.inCapital(data.FROM_RECORD), why: run.container ? "" : `${data.inCapital(data.NAMELESS)}.` };
    }
    if (run.record) return { id: "both", line: "Seen by the Monitor, with a record of its own", why: "" };
    let why = NO_CONTAINER;
    if (!answer?.records) why = READS_NONE;
    // More records could not help a process: none of them can name it.
    else if (run.kind === "container") why = [NONE_NAMES_IT, answer.records.incomplete ? data.INCOMPLETE_TEXT : ""].filter(Boolean).join(" ");
    return { id: "seen", line: "Seen by the Monitor; no record is known now", why };
  }

  function runHead(run, times, only) {
    // Without a known record nobody knows whether it was given one.
    const label = run.record ? run.record.label || "none given" : null;
    const cards = only ? [] : run.cards.map(data.namedCard);
    return {
      title: only ? data.recordedName(run) : data.withLabel(run, data.holderText(run)),
      facts: [
        fact("label", "Label", label),
        fact("engine", "Engine", run.engine),
        fact("model", "Model", run.model),
        fact("cards", "Cards", cards.map((card) => card.label).join(", ")),
        fact("account", "Account", run.account),
        fact("began", "Began", times.began, times.firstSeen ? `first seen ${times.firstSeen}` : ""),
        fact("ended", "Ended", only ? times.ended : endText(times)),
        fact("length", "Length", times.length),
      ],
      cards,
    };
  }

  const NO_STEADY = "No steady part is known of this run: a longest stretch at working power.";
  const NO_OWN_FIGURES = "The Monitor has no figures of its own for this run.";

  function resultSection({ run, answer, range, times, only }) {
    const build = (told) => section("result", "Result", told);
    const numbers = run.record ? data.recordNumbers(run.record) : [];
    const steady = only ? null : data.steadyFigures(run, answer, range);
    let why = NO_STEADY;
    if (only) why = NO_OWN_FIGURES;
    else if (times.state === "running") why = "Not over yet";
    else if (times.state === "unread") why = "No end seen yet";
    if (numbers.length === 0 && !steady) return build({ empty: why });
    const figures = steady ? steady.figures.map(({ name, label, text }) => fact(name, label, text)) : [];
    if (steady) figures.push(fact("when", "Time", steady.when));
    return build({
      parts: [
        ...(numbers.length > 0 ? [part("From its own record", numbers.map(({ name, label, text }) => fact(name, label, text)))] : []),
        part("Steady part, the longest stretch at working power", figures, steady ? [] : [why]),
      ],
    });
  }

  function validNotes({ run, why }) {
    if (!run.record) return ["Nothing says whether this run is valid.", why];
    const notCounted = data.whyNotByRecord(run);
    const { marks } = run.record;
    const unsaid = notCounted === null ? [] : data.unsaidByReason(run.record).filter(Boolean);
    return [
      notCounted === null ? "It counts by its record." : `Not counted: ${notCounted}.`,
      unsaid.length > 0 ? `Its record also says: ${unsaid.join("; ")}.` : "",
      marks.length > 0 ? `Marked: ${marks.join(", ")}.` : "",
    ];
  }

  // The beginning and the end that nobody saw, or that its record does not give.
  function endNotes({ run, times, only }) {
    if (only) {
      if (times.startS === null && times.endS === null) return ["Its record gives no usable times."];
      if (times.startS === null) return ["Its record gives no usable start."];
      return times.endS === null ? ["Its record gives no usable end."] : [];
    }
    const ends = {
      unseen: "Nobody saw its end: it ended while nothing was read.",
      unread: "No end seen yet: nothing was read since its last sight.",
    };
    return [run.beganUnseen ? "Nobody saw its beginning: it was already going when the Monitor first saw it." : "", ends[times.state] ?? ""];
  }

  function validSection(told) {
    const notes = [...validNotes(told), ...endNotes(told)].filter(Boolean);
    return section("valid", "Valid or not, and why", { parts: [part("", [], notes)] });
  }

  function variedSection({ run }) {
    const build = (told) => section("varied", "What was varied", told);
    const { record } = run;
    const settings = (run.settings ?? []).map(({ name, value }, place) => ({ id: `setting-${place}`, label: name, text: value, detail: "" }));
    const NO_SETTINGS = "No start settings are known.";
    const nothing = record ? "Its record names nothing that was varied." : "No record is known, so nothing says what was varied.";
    const hasAxis = Boolean(record) && record.axis !== null;
    if (!hasAxis && settings.length === 0) return build({ empty: `${nothing} ${NO_SETTINGS}` });
    const reference = hasAxis ? `By its record this run is ${record.reference ? "" : "not "}the reference there.` : nothing;
    const facts = hasAxis ? [fact("axis", "Varied", record.axis), fact("value", "Its value", record.value)] : [];
    return build({ parts: [part("", facts, [reference]), part("Started with", settings, settings.length > 0 ? [] : [NO_SETTINGS])] });
  }

  const PLACES = {
    above: "above every run of the reference",
    below: "below every run of the reference",
    within: "within the range of the reference's runs",
  };

  function againstSection({ run, times, runs, range, figure, references }) {
    const build = (told) => section("against", "Against the reference", told);
    if (!runs) return build({ empty: `${NOT_NOW}: the runs to compare with are not here.` });
    const drawn = rangeOf(runs, range);
    const among = `among the runs of ${rangeName(drawn)}`;
    // Either list that was cut can lack this run, or runs it would stand beside.
    const lacking = Boolean(runs.truncated || runs.recordedTruncated);
    const key = keyOf(run);
    if (![...runsIn(runs), ...recordedIn(runs)].some((each) => keyOf(each) === key)) {
      return build({ empty: `Not compared: it is not ${lacking ? AMONG_ANSWERED : among}.` });
    }
    const compared = data.compareRuns(runs, { figure, references, range: drawn });
    if (!compared) {
      const why = times.state === "running" ? "still running" : `there is nothing to compare ${lacking ? AMONG_ANSWERED : among}`;
      return build({ empty: `Not compared: ${why}.` });
    }
    const [found] = compared.models.flatMap(({ reference, configurations }) =>
      configurations.map(({ isReference, own }) => ({ reference, isReference, own: own.find((each) => each.key === key) })),
    ).filter((each) => each.own);
    if (!found) return build({ empty: `Not compared: ${compared.leftOut.find((each) => each.key === key).why}.` });
    const { reference, isReference, own } = found;
    const count = reference.statistics?.count ?? 0;
    let note = `Not compared: ${own.why}.`;
    if (own.why === null) {
      const distance = own.difference === null ? "" : `${own.difference} from the median of the reference, `;
      if (own.place === null) {
        note = `Not compared: no run of the reference counts${lacking ? ` ${AMONG_ANSWERED}` : ""}.`;
      } else {
        const where = `${distance}${PLACES[own.place]}`;
        note = lacking ? `${data.inCapital(where)}, ${AMONG_ANSWERED}.` : `${data.inCapital(among)}: ${where}.`;
      }
    }
    return build({
      parts: [
        part(
          "",
          [
            fact("figure", "Figure", compared.choices.find(({ name }) => name === compared.figure).label),
            fact("value", "This run", own.text),
            fact("reference", "Reference", reference.label, isReference ? "this run is one of its own" : ""),
            fact("count", "Its runs that count", String(count)),
            fact("middle", "Their median", reference.middle),
            fact("range", "Their range", count === 1 ? "one run" : reference.range),
          ],
          [note],
        ),
      ],
    });
  }

  function sharedNote(shared) {
    if (shared === true) return "In its steady part it shared a card with another run: busy, power, energy and hottest are not of this run alone.";
    if (shared === false) return "In its steady part it shared no card with another run.";
    return "It is not known whether its cards were shared.";
  }

  const WHOSE_FIGURES =
    "Busy, power, energy and hottest are the whole cards', whoever else held them; the most memory is this run's own, and the tokens are its engine's.";

  function cardsSection({ run, times, only }) {
    const build = (told) => section("cards", "Its cards", told);
    if (only) return build({ empty: "Nothing is known of its cards: all there is of this run is its record." });
    if (!run.usage && known(run.peakMemoryBytes) === null) return build({ empty: "What its cards did is not known." });
    const { busy, power, energy, hottest, covered, tokens, wrote } = data.usageFigures(run);
    const notes = [WHOSE_FIGURES, sharedNote(run.steady?.shared)];
    const whole = run.beganUnseen || run.endedUnseen ? "all the time between its first and last sight, or nearly" : "all of it, or nearly";
    if (times.state === "running") notes.unshift("So far: this run is not over yet.");
    return build({
      parts: [
        part(
          "",
          [
            fact("busy", "Busy", busy),
            fact("power", "Average power", power),
            fact("energy", "Energy", energy),
            fact("hottest", "Hottest", hottest),
            // Empty when it is (nearly) all of what was seen of the run.
            fact("covered", "Read for", run.usage ? covered || whole : null),
            fact("memory", "Most memory", data.FORMATS.bytes(run.peakMemoryBytes)),
            fact("tokens", "Tokens per second", tokens),
            fact("wrote", "Wrote", wrote),
          ],
          notes,
        ),
      ],
    });
  }

  // ------------------------------------------------------- figures over time

  // The cursor of the details' charts, apart from that of the Monitor's others.
  const SYNC_KEY = "host-monitor-detail";
  const MINUTE_S = 60;
  const QUARTER_S = 900;
  // The longest span the server takes, and as long as it keeps anything.
  const LONGEST_SPAN_S = 30 * 86_400;
  const USUAL_INTERVAL_MS = 5000;
  // The charts of the cards, in their order; the tokens stand behind them.
  const CARD_CHARTS = [
    { id: "busy", series: "gpus.util" },
    { id: "mem", series: "gpus.mem" },
    { id: "power", series: "gpus.power" },
    { id: "temp", series: "gpus.temp" },
  ];
  const TOKENS_CHART = {
    id: "tokens",
    series: data.ENGINE_PANEL.series,
    sentence: "What the port of its engine answered: the tokens that whichever engine was on it wrote, by that engine's own count.",
  };

  const NO_CHARTS = "Charts over a run's own time are not here yet: the server answers history only up to now.";
  const NO_FIGURES_SINCE = "Its figures since then are not here yet: the server answers history only up to now.";
  const NO_CHARTS_OF_RECORD = "There are no charts: all there is of this run is its record.";
  const NOTHING_TO_DRAW = "There are no charts: neither its cards nor its engine's port are known.";
  const NOTHING_RECORDED = "Nothing was recorded in that time.";
  const NO_LONGER_KEPT = "This time is older than the history is kept.";
  const nothingFrom = (when) => `Nothing was recorded from ${when} on, and what is older is no longer kept.`;
  const drawnFrom = (when) => `The charts of this time are drawn from ${when} on: what is older is no longer kept.`;
  const IN_QUARTERS =
    "The charts of this time are drawn in averages over quarters of an hour, because its beginning is older than the minutes are kept.";
  const WHOLE_STEPS =
    "The steps of these charts are whole minutes, or whole quarters of an hour: the first and the last can reach beyond the run.";
  const BEFORE_RELEASE =
    "The first step of these charts, and the peaks, can include up to a quarter of an hour from before the release.";
  const ONLY_30_DAYS = "Only the last 30 days are drawn: the history is kept no longer.";
  const NOT_BEGUN = "The first whole minute since then has not begun yet.";
  const FOUND_GONE = "Nobody saw the release itself: this counts from when the run was found gone.";
  const WAITS_FOR_RELEASE = "Waiting for the record of its newest release.";

  const minuteOf = (atS) => Math.floor(atS / MINUTE_S) * MINUTE_S;

  // The newest moment the server has told of. The runs can be older than the summary.
  const nowOf = (atS, summary) => Math.max(atS, (known(summary?.atMs) ?? 0) / 1000);

  // fromS, toS: whole minutes, at least one. The id has the beginning as it was before the
  // cut to 30 days, which moves with now.
  function askOf(keys, { fromS, toS, final }, summary) {
    const askedFromS = Math.max(fromS, toS - LONGEST_SPAN_S);
    // The pace of a range of that length, but never under a minute: a span is answered in
    // steps of a minute at the shortest, so asking more often would bring nothing new.
    const { refreshMs } = data.tierFor(toS - askedFromS, summary?.intervalMs || USUAL_INTERVAL_MS);
    return { id: `${fromS} ${keys.join()}`, keys, fromS: askedFromS, toS, final, refreshMs: Math.max(refreshMs, MINUTE_S * 1000) };
  }

  // Half an interval of slack, as for the other charts: a timer that fires a little early
  // must not cost a whole interval.
  function askDue(ask, last, { nowMs, intervalMs }) {
    if (!last) return true;
    if (last.failed || !ask.final) return nowMs - last.askedAtMs >= ask.refreshMs - intervalMs / 2;
    // What was asked for while the run went on can lack its end.
    return !last.ask.final || last.ask.toS !== ask.toS;
  }

  // An older server ignores the span and answers the last hour, without its ends.
  const ignoresSpans = (answer) => known(answer.fromS) === null;
  const lineIn = (answer, key) => answer.series.find((line) => line.key === key) ?? null;

  // Writes a moment as the other times of the detail are written: with the day in a longer
  // range, or when it is not that of now. range: that of the runs.
  const clockOf = ({ rangeS, toS }, summary) => (atS) =>
    data.recordedTimes({ startedAtS: null, endedAtS: atS }, { rangeS, toS: nowOf(toS, summary) }).ended;

  // What is to be said of an answer that is not the one it should be by now, else "".
  function staleText(last, ask, clock) {
    if (!last?.answer) return "";
    const answered = last.answered ?? last.ask;
    // As for askDue(): an answer from while the run went on can lack its end.
    const lacksEnd = ask.final && !(answered.final && answered.toS === ask.toS);
    if (!last.failed && !lacksEnd) return "";
    const why = last.failed ? "The newest figures could not be read. Trying again." : "The newest figures are not here yet.";
    return `${why} These reach until ${clock(last.answer.toS)}.`;
  }

  // How much of the time that was asked for the server still keeps: "all", "part" or "none".
  // It cuts a span at the first quarter of an hour that it keeps. One that begins where it was
  // asked for is not cut, also when it is empty because none of it was over yet; and up to
  // one step is only how the steps lie.
  function keptOf({ ask, answered, answer }) {
    const { fromS, toS } = answered ?? ask;
    const laterS = answer.fromS - fromS;
    if (laterS > 0 && answer.fromS >= Math.min(answer.toS, toS)) return "none";
    return laterS > answer.stepS ? "part" : "all";
  }

  function chartState(last, keys, clock) {
    const answer = last?.answer ?? null;
    if (answer === null) {
      return last?.failed
        ? { state: "failed", text: "The history of that time could not be read. Trying again.", history: null }
        : { state: "loading", text: "Loading", history: null };
    }
    const some = keys.some((key) => (lineIn(answer, key)?.avg ?? []).some((value) => known(value) !== null));
    const kept = keptOf(last);
    if (some && kept !== "none") return { state: "drawn", text: "", history: answer };
    const text = { all: NOTHING_RECORDED, part: nothingFrom(clock(answer.fromS)), none: NO_LONGER_KEPT }[kept];
    return { state: "nothing", text, history: null };
  }

  // Limits are not recorded: whenever the figures are from, it is the one of now. cards: all of
  // the chart; one that is gone from the summary has no limit that is known.
  function limitsNow(panel, summary, cards) {
    const own = cards.flatMap((card) => data.limitsFor(panel, { summary, mode: card }).map((limit) => ({ ...limit, card })));
    const ofNow = ({ card, value, label }) => ({ card, value, label: `${label}, the limit set now` });
    const shared = own.length === cards.length && new Set(own.map(({ value }) => Math.round(value))).size === 1;
    if (shared) return [ofNow({ ...own[0], card: null })];
    return own.map(({ card, value, label }) =>
      ofNow({ card, value, label: `${data.namedCard(card).label}: ${label[0].toLowerCase()}${label.slice(1)}` }),
    );
  }

  // cards: those of this chart. summary: with these cards only. clock: clockOf().
  function chartOf({ id, series, sentence = null }, keys, ask, { cards, summary, runs, looks, history, clock }) {
    const panel = data.panelForSeries(series);
    const last = history.get(ask.id);
    return {
      id, ask: ask.id, series, title: panel.title, sentence: sentence ?? panel.sentence, sync: SYNC_KEY, keys, mode: "cards",
      ...chartState(last, keys, clock),
      stale: staleText(last, ask, clock),
      summary, runs, looks, limits: limitsNow(panel, summary, cards),
    };
  }

  const withCards = (summary, cards) => summary && { ...summary, gpus: (summary.gpus ?? []).filter(({ index }) => cards.includes(index)) };

  const timeSection = (heading, { empty = "", parts = [], asks = [], charts = [] }) => ({
    ...section("time", heading, { empty, parts }), asks, charts,
  });

  // The section once it is known what is asked. span: as askOf() takes it. old: what is said
  // of a server that ignores spans. factsOf(): the facts beside the charts. notes: what is to
  // be said whatever the answers are. ofSteps: what is to be said of the steps of lines.
  // clock: clockOf().
  function askedSection(heading, { asks, charts, span, history, spansIgnored, old, clock, factsOf = () => [], notes = [], ofSteps = [] }) {
    const cameBack = asks.map(({ id }) => history.get(id)).filter((last) => last?.answer);
    const answers = cameBack.map(({ answer }) => answer);
    if (spansIgnored || answers.some(ignoresSpans)) return timeSection(heading, { empty: old });
    const stale = [...new Set(charts.map((chart) => chart.stale).filter(Boolean))];
    // Where the server kept less than was asked for, that is said instead of the 30 days.
    const only30Days = asks.some(({ fromS }) => fromS > span.fromS) && cameBack.every((last) => keptOf(last) === "all");
    const always = [...notes, ...(only30Days ? [ONLY_30_DAYS] : [])];
    const partsOf = (facts, told) => (facts.length + told.length > 0 ? [part("", facts, told)] : []);
    if (charts.every(({ state }) => state === "nothing")) {
      const texts = charts.map(({ text }) => text);
      const cut = texts.includes(NO_LONGER_KEPT) ? NO_LONGER_KEPT : texts.find((text) => text !== NOTHING_RECORDED);
      return timeSection(heading, { empty: cut ?? NOTHING_RECORDED, parts: partsOf([], [...stale, ...always]), asks });
    }
    const facts = factsOf();
    // A chart without a line says it of itself.
    const drawn = charts.filter(({ state }) => state === "drawn").map(({ ask }) => history.get(ask));
    const partFromS = drawn.filter((last) => keptOf(last) === "part").map(({ answer }) => answer.fromS);
    const told = [
      // Each chart says it of itself.
      ...(facts.length > 0 ? stale : []),
      ...always,
      ...(partFromS.length > 0 ? [drawnFrom(clock(Math.max(...partFromS)))] : []),
      ...(answers.some(({ stepS }) => stepS === QUARTER_S) ? [IN_QUARTERS] : []),
      ...(drawn.length > 0 ? ofSteps : []),
    ];
    return timeSection(heading, { parts: partsOf(facts, told), asks, charts });
  }

  // From the minute of a run's first sight to that of its last one, or of now.
  function runSpan(run, times, summary) {
    const going = times.state === "running";
    const lastS = going ? nowOf(times.toS, summary) : run.lastSeenS;
    return { fromS: minuteOf(run.firstSeenS), toS: minuteOf(Math.max(lastS, run.firstSeenS)) + MINUTE_S, final: !going };
  }

  // looks: those of the models of the shown runs (data.modelLooks), so that a model has the
  // colour here that it has on the tabs.
  function runTimeSection({ run, times, only, range }, { summary, history, spansIgnored, looks }) {
    const heading = "Over its time";
    if (history === null) return section("time", heading, { empty: NO_CHARTS });
    if (only) return timeSection(heading, { empty: NO_CHARTS_OF_RECORD });
    // A request has at most so many keys, and each chart is one request.
    const [cards = []] = data.chunk(run.cards);
    const runs = { runs: [run] };
    const keys = data.keysFor({ mode: "cards", cards, ports: data.enginePorts(null, runs) });
    const drawn = [...CARD_CHARTS, TOKENS_CHART].filter(({ series }) => keys[series].length > 0);
    if (drawn.length === 0) return timeSection(heading, { empty: NOTHING_TO_DRAW });
    const span = runSpan(run, times, summary);
    // Behind the port of a run that is over there can be another engine by now.
    const own = withCards(summary, cards);
    const shown = own && span.final ? { ...own, holders: null, engines: null } : own;
    const asks = drawn.map(({ series }) => askOf(keys[series], span, summary));
    const clock = clockOf(range, summary);
    const charts = drawn.map((chart, place) => chartOf(chart, keys[chart.series], asks[place], { cards, summary: shown, runs, looks, history, clock }));
    const left = run.cards.length - cards.length;
    const notes = left > 0 ? [`${left} of its ${run.cards.length} cards ${left === 1 ? "is" : "are"} not drawn: a chart has at most ${cards.length}.`] : [];
    return askedSection(heading, { asks, charts, span, history, spansIgnored, old: NO_CHARTS, clock, notes, ofSteps: [WHOLE_STEPS] });
  }

  // "9 of 13 min" when less than 90 % of the time was read, else "": by the rule for what
  // the cards of a run did.
  const partRead = (coveredS, { fromS, toS }) =>
    data.usageFigures({ firstSeenS: fromS, startedAtS: null, usage: { coveredS, lengthS: toS - fromS } }).covered;

  // The average and the peak of a line over the time, as the server worked them out.
  function figuresFact({ id, series, title, keys: [key] }, answer) {
    const figures = lineIn(answer, key)?.figures ?? null;
    if (figures === null) return fact(id, title, null);
    const { format } = data.panelForSeries(series);
    const read = partRead(figures.coveredS, answer);
    return fact(id, title, `average ${format(figures.avg)}, peak ${format(figures.max)}`, read ? `read for ${read}` : "");
  }

  // released: what lastRelease() gives. null: there is no such section.
  function cardTimeSection(index, { released: { run, drawn, waits }, summary, history, spansIgnored }) {
    if (history === null || (run === null && !waits)) return null;
    const heading = "Since its last release";
    if (waits) return timeSection(heading, { empty: WAITS_FOR_RELEASE });
    const nowS = nowOf(drawn.toS, summary);
    // Where nobody saw the end, the card was surely free from when the run was found gone.
    const fromS = Math.ceil(run.endedAtS / MINUTE_S) * MINUTE_S;
    if (fromS >= nowS) return timeSection(heading, { empty: NOT_BEGUN });
    const span = { fromS, toS: minuteOf(nowS) + MINUTE_S, final: false };
    const keys = data.keysFor({ mode: "cards", cards: [index] });
    // One request for all four lines.
    const ask = askOf(CARD_CHARTS.flatMap(({ series }) => keys[series]), span, summary);
    const own = withCards(summary, [index]);
    const clock = clockOf(drawn, summary);
    const charts = CARD_CHARTS.map((chart) => chartOf(chart, keys[chart.series], ask, { cards: [index], summary: own, runs: null, history, clock }));
    const answer = history.get(ask.id)?.answer ?? null;
    // The step that the time begins inside of is there as a whole, and counts for the highest.
    const early = answer?.stepS === QUARTER_S && Math.floor(answer.fromS / QUARTER_S) * QUARTER_S < run.endedAtS;
    return askedSection(heading, {
      asks: [ask], charts, span, history, spansIgnored, old: NO_FIGURES_SINCE, clock,
      factsOf: () => (answer === null ? [] : charts.map((chart) => figuresFact(chart, answer))),
      notes: run.endedUnseen ? [FOUND_GONE] : [],
      ofSteps: early ? [BEFORE_RELEASE] : [],
    });
  }

  // -------------------------------------------------------- the run's detail

  const NOT_KEPT = "No run with this address is kept here. Runs are kept for up to 30 days after their end.";
  const SAME_ADDRESS = "Another run has the same address; this is the newer one.";
  const NOT_FOUND = "No run with this address was found; not every run record could be read.";
  const withoutRun = (state, text) => ({ state, text, ref: null, note: "", key: null, case: null, head: null, sections: [] });

  function runDetail(ref, { runs = null, range = null, one = null, oneRange = null, failed = false, figure = null, references = new Map(), summary = null, history = null, spansIgnored = false, reads = null } = {}) {
    if (!isRef(ref)) return withoutRun("not-kept", NOT_KEPT);
    const listed = findRun(runs, ref);
    // Its run can have another reference than the one that was asked for.
    const [asked = null] = [...runsIn(one), ...recordedIn(one)];
    // Of two runs with one reference the server has said which is meant.
    const twice = asked !== null && one.unique === false;
    const inRange = listed.count === 1 && !twice;
    const run = inRange ? listed.run : asked;
    if (!run) {
      if (one) return withoutRun("not-kept", one.records?.incomplete ? NOT_FOUND : NOT_KEPT);
      return failed ? withoutRun("failed", "This run could not be read. Trying again.") : withoutRun("loading", "Loading");
    }
    const answer = inRange ? runs : one;
    const drawn = rangeOf(answer, inRange ? range : oneRange);
    const only = isRecordedOnly(run);
    const times = only ? data.recordedTimes(run, drawn) : data.runTimes(run, answer, drawn);
    const which = runCase(run, answer);
    const told = { run, answer, range: drawn, times, only, why: which.why };
    const readsTold = typeof reads === "function" ? reads(run, times) : reads;
    return {
      state: "shown",
      text: "",
      ref: refOf(run) ?? ref,
      note: twice ? SAME_ADDRESS : "",
      key: keyOf(run),
      run,
      case: which,
      head: runHead(run, times, only),
      sections: [
        resultSection(told),
        validSection(told),
        variedSection(told),
        againstSection({ ...told, runs, range, figure, references }),
        cardsSection(told),
        runTimeSection(told, { summary, history, spansIgnored, looks: data.modelLooks(runs, summary) }),
        ...(readsTold ? [readsTold] : []),
      ],
    };
  }

  // ---------------------------------------------------------------- a card

  // The states of data.stateLine() in which the reading is of now.
  const PRESENT = ["live", "pausing", "cannot-stop"];
  const MISSING = "Missing from the reading";
  const MOST_RUNS = 10;

  // present: whether the cards' own figures are of now. holdersKnown: whether it is known now
  // who holds the cards, which a card that is missing from the reading does not tell. gpu:
  // the card in the reading, or null. held: the rows of its holders.
  function cardNow(summary, index, { missedPolls }) {
    const present = PRESENT.includes(data.stateLine(summary, { missedPolls }).kind);
    const holdersKnown = present && summary.holders !== undefined && tabs.knowsHolders(summary, { missedPolls });
    const gpu = (summary?.gpus ?? []).find((each) => each.index === index) ?? null;
    const told = (state, text, { title = "", held = [] } = {}) => ({ state, text, title, held, present, holdersKnown, gpu });
    if (!present) return told("unknown", NOT_NOW);
    const line = gpu
      ? tabs.cardLine(summary, gpu, { missedPolls })
      : data.holderLine(summary.holders, index, { missing: true, unheld: data.unheldState(summary, index, { missedPolls }) });
    const held = data.holderRows(summary.holders).filter(({ cards }) => cards.some((card) => card.index === index));
    if (held.length > 0) return told("held", line.text, { title: line.title, held });
    if (!gpu) return told("missing", MISSING);
    if (line === null) return told("unknown", "This server does not say which processes are on its cards");
    if (!holdersKnown) return told("unknown", NOT_NOW);
    // As the line on top counts it: not free by its own figures, or by what the server
    // still says of it.
    return told(line.text === "Free" ? "free" : "unlisted", line.text, { title: line.title });
  }

  function holdersSection(now, index, { runs, told }) {
    const build = (content) => section("holders", "Processes on this card now", content);
    if (now.state !== "held") return build({ empty: now.title || now.text });
    const rows = now.held.map(({ id, who, model, cards, running }) => {
      const run = told(id) ? runsIn(runs).find((each) => each.id === id && known(each.endedAtS) === null) : undefined;
      return {
        key: id,
        ref: refOf(run),
        who: run ? data.withLabel(run, who) : who,
        model: inWords(model),
        memory: inWords(cards.find((card) => card.index === index).memory),
        running: inWords(running),
      };
    });
    return build({ rows, parts: now.gpu ? [] : [part("", [], [`${MISSING}.`])] });
  }

  // The runs that held this card, the newest first: those that go on, then by their end.
  function runsOn(index, runs) {
    const endS = ({ endedAtS }) => known(endedAtS) ?? Number.MAX_SAFE_INTEGER;
    return runsIn(runs)
      .filter(({ cards }) => cards.includes(index))
      .sort((a, b) => endS(b) - endS(a) || b.firstSeenS - a.firstSeenS || (a.id < b.id ? -1 : 1));
  }

  // The runs and the events are asked for every 15 seconds each: an answer for the events
  // that is no more than two such intervals behind is as new as that for the runs.
  const EVENTS_SLACK_S = 30;

  // Whether the server found the card busy without a listed process after it was released.
  function busyNote(index, releasedS, { summary, runs, events, missedPolls }) {
    // An answer that ends before the release says nothing of the time since then, also not by
    // a concern that has no end in it: that one can have ended before the release.
    const reaches = Boolean(events) && events.toS > releasedS;
    const isIt = ({ kind, subject }) => kind === "card-unheld" && subject.card === index;
    // A concern of the summary counts only when that was read after the release: one that an
    // older summary holds, or one of an unknown time, can have ended before it. Unless the
    // events have it after the release, they are behind the summary or end too early, and it
    // is not known for all of the time.
    const readAtMs = known(summary.atMs);
    const now = readAtMs !== null && readAtMs > releasedS * 1000 ? (summary.watch?.concerns ?? []).filter(isIt) : [];
    const before = (events?.concerns ?? [])
      .filter(isIt)
      .filter(({ id, endedAtS }) => !now.some((concern) => concern.id === id) && (known(endedAtS) === null ? reaches : endedAtS > releasedS));
    const found = [...before, ...now];
    if (found.length > 0) {
      const newest = found.reduce((last, concern) => (concern.beganAtS >= last.beganAtS ? concern : last));
      const more = found.length > 1 ? ` It was found so ${found.length} times.` : "";
      return `Since then: ${data.concernText(newest, summary, { missedPolls })}.${more}`;
    }
    // Without a list of holders the server cannot find a card busy without one.
    const unwatched = [...(events?.unknown ?? []), ...(events?.holdersUnread ?? [])];
    const watched =
      reaches &&
      events.fromS <= releasedS &&
      events.toS >= runs.toS - EVENTS_SLACK_S &&
      !events.truncated &&
      !unwatched.some(({ toS }) => toS > releasedS) &&
      !data.eventsBehind(events, summary);
    return watched
      ? "Since then the server has not found it busy without a listed process."
      : "Whether the server found it busy without a listed process since then is not known for all of the time.";
  }

  // Do the runs know how the holders ended who were on the card last? A run is never found
  // ended before the last list that had its holder; an end from before that list is of an
  // earlier run with the same id. Whoever is not in the answer and was last seen before it
  // begins had ended by then. lastHeld: as cardDetail() takes it.
  // "known", "waits", or "left-out": a cut answer lacks one of them, and as it lacks the runs
  // that ended first, the next answers can lack it too. One that is there without an end is
  // waited for all the same.
  function lastEnds(runs, lastHeld) {
    if (lastHeld === null) return "known";
    // The runs have whole seconds.
    const atS = Math.floor((known(lastHeld.atMs) ?? 0) / 1000);
    if (atS < runs.fromS) return "known";
    const goesOn = ({ endedAtS }) => known(endedAtS) === null;
    const found = lastHeld.ids.map((id) => runsIn(runs).filter((run) => run.id === id && (goesOn(run) || run.endedAtS >= atS)));
    if (found.every((own) => own.some((run) => !goesOn(run)))) return "known";
    const open = found.some((own) => own.length > 0 && own.every(goesOn));
    return runs.truncated && !open ? "left-out" : "waits";
  }

  // The card was released when a run on it ended and no other run held it then. While none
  // holds it that is the end of the run that ended last. run: that one, or null with the
  // reason in empty. drawn: the range of the runs. waits: whether a newer release than the
  // runs know has been seen.
  function lastRelease(now, index, { runs, range, lastHeld }) {
    const none = (empty, waits = false) => ({ empty, run: null, drawn: null, waits });
    if (now.state === "held") return none("Held now");
    // Whatever the card's own state: somebody could hold it now.
    if (!now.holdersKnown || !runs) return none(NOT_NOW);
    const [last] = runsOn(index, runs);
    // A run keeps every card it ever held, and the lists can be ahead of the runs.
    if (last && known(last.endedAtS) === null) {
      return none(`${NOT_NOW}: a run that held this card has no end yet, and when it let the card go is not told.`);
    }
    const ends = lastEnds(runs, lastHeld);
    if (ends === "waits") return none(WAITS_FOR_RELEASE, true);
    // Any other run that ended on this card can be an older one.
    if (ends === "left-out") return none(NONE_ANSWERED);
    // The runs that ended first are the ones a cut answer lacks.
    if (!last) return none(runs.truncated ? NONE_ANSWERED : "No release in this range");
    return { empty: "", run: last, drawn: rangeOf(runs, range), waits: false };
  }

  function releaseSection(now, index, { released, summary, runs, events, missedPolls }) {
    const build = (told) => section("release", "After the last release", told);
    const { empty, run: last, drawn } = released;
    if (last === null) return build({ empty });
    const row = runRow(last, runs, drawn);
    // Of an end that nobody saw it is only known that it came after the last sight.
    const sinceS = last.endedUnseen ? last.lastSeenS : last.endedAtS;
    const unread = data.unreadStretches(runs, drawn).some(({ toS }) => toS > sinceS);
    return build({
      rows: [row],
      parts: [
        part(
          "",
          [fact("released", "Released", row.ended), fact("now", "Reads now", now.text)],
          [
            ...(unread ? ["The processes on the cards were not read all the time since then."] : []),
            busyNote(index, sinceS, { summary, runs, events, missedPolls }),
          ],
        ),
      ],
    });
  }

  const MARGINS = [
    { id: "temp", label: "Temperature", series: "gpus.temp", of: ({ tempC }) => tempC },
    { id: "power", label: "Power", series: "gpus.power", of: ({ powerW }) => powerW },
    { id: "mem", label: "Memory", series: "gpus.mem", of: ({ memoryUsedBytes }) => memoryUsedBytes },
  ];

  function distanceTo(limit, value, format) {
    if (!limit) return "limit not known";
    if (value === null) return `${limit.label}, the limit set now`;
    const left = limit.value - value;
    if (left === 0) return `${limit.label}: nothing left against the limit set now`;
    // What rounds to nothing is still something.
    const size = format(Math.abs(left)).replace(/^0 .*$/, "next to nothing");
    return `${limit.label}: ${size} ${left > 0 ? "left against" : "over"} the limit set now`;
  }

  function marginsSection(now, index, { summary }) {
    const build = (told) => section("margins", "Margins", told);
    if (!now.present) return build({ empty: NOT_NOW });
    if (!now.gpu) return build({ empty: MISSING });
    const facts = MARGINS.map(({ id, label, series, of }) => {
      const panel = data.panelForSeries(series);
      const [limit = null] = data.limitsFor(panel, { summary, mode: index });
      const value = known(of(now.gpu));
      return fact(id, label, panel.format(value), distanceTo(limit, value, panel.format));
    });
    // That power may pass its limit for a moment.
    return build({ parts: [part("", facts, [`Power: ${data.panelForSeries("gpus.power").sentence}`])] });
  }

  function recentSection(index, { runs, range }) {
    const link = { text: "All under Runs", tab: "runs" };
    const build = (told) => section("runs", "Recent runs", { ...told, link });
    if (!runs) return build({ empty: NOT_NOW });
    const drawn = rangeOf(runs, range);
    const rows = runsOn(index, runs).slice(0, MOST_RUNS).map((run) => runRow(run, runs, drawn));
    if (rows.length === 0) return build({ empty: runs.truncated ? NONE_ANSWERED : `No run on ${data.namedCard(index).label} in this range` });
    // The newest are kept, so what was cut matters only where there are fewer than fit.
    const cut = runs.truncated && rows.length < MOST_RUNS ? data.CUT_TEXT : "";
    return build({ rows, parts: cut ? [part("", [], [cut])] : [] });
  }

  function cardDetail(index, { summary = null, missedPolls = 0, runs = null, range = null, told = () => true, events = null, lost = null, lastHeld = null, history = null, spansIgnored = false } = {}) {
    const now = cardNow(summary, index, { missedPolls });
    const { label, mark, token } = data.namedCard(index);
    const released = lastRelease(now, index, { runs, range, lastHeld });
    const given = { summary, missedPolls, runs, range, told, events, released, history, spansIgnored };
    const time = cardTimeSection(index, given);
    return {
      index,
      head: { title: label, name: now.gpu?.name || lost?.gpu?.name || "", mark, token, state: now.state, text: now.text, note: lost?.note ?? "" },
      sections: [
        holdersSection(now, index, given),
        releaseSection(now, index, given),
        ...(time === null ? [] : [time]),
        marginsSection(now, index, given),
        recentSection(index, given),
      ],
    };
  }

  const HostMonitorDetail = { askDue, cardDetail, findRun, ignoresSpans, parseAddress, runCase, runDetail, writeAddress };

  if (typeof window !== "undefined") {
    window.HostMonitorDetail = HostMonitorDetail;
  }

  if (typeof module !== "undefined" && module.exports) {
    module.exports = HostMonitorDetail;
  }
})();
