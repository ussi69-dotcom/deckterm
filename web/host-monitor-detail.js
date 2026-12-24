// The detail of a run and of a card in the Monitor, and the address of what it shows
// (design: docs/plans/2026-12-24-host-monitor-details-design.md, its first slice), as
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
//   { tab, detail, rangeS, mode }
//   tab: the id of the shown tab; with a detail that of the tab under it.
//   detail: null, { kind: "run", ref } or { kind: "card", index }.
//   rangeS: the chosen range in seconds, one of data.RANGES.
//   mode: which cards are chosen, as the view has it: "cards" (all), "summary" or the
//     position of one card. Whether there is such a card is not known here.
//
// parseAddress(search) -> a place, or null when the Monitor is closed.
//   search: location.search, with or without its "?". A value that is not in the design's
//   table counts as left out: the usual range, all cards, the tab Overview, no detail.
//   A reference in capital digits is the same one, as for the server; the place has it in
//   small digits, and so has every address that is written.
// writeAddress(search, place) -> the new query, "" or beginning with "?".
//   place: as above, where only tab is needed; null: the Monitor is closed. Every other
//   parameter of the page stays as it is written and in its order, ours stand behind them.
//   A reference that is not one is never written: the address is then that of the tab.
//
// PARTS OF A DETAIL
//
//   section: { id, heading, empty, parts, rows, link }
//     empty: the one line in place of everything else when the section has nothing to say,
//       else "". rows and link can be there beside it.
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
// A RUN
//
// findRun(answer, ref) -> { run, count }: the run with this reference in an answer for the
//   runs, null without one, and how many have it. The route for one run is to be asked
//   when count is not 1.
// runCase(run, answer) -> { id, line, why }
//   answer: the one that has the run. id: "both", "recorded" or "seen". line: the first
//   line of the detail. why: for "seen" why no record is known now; for "recorded" that
//   the run may also be listed as seen, where that can be; else "".
// runDetail(ref, { runs, range, one, oneRange, failed, figure, references })
//   runs: the newest answer for the runs of the chosen range, or null.
//   range: { rangeS, fromS, toS, old } of it, as data.runBand() is given it.
//   one: the answer of GET /api/host/run for this very reference, or null while there is
//     none. Whatever run it has is taken as the one meant, so an answer for an earlier
//     address must not be handed over. oneRange: as range, for it; left out it is the
//     answer's own.
//   failed: whether the last request for it could not be answered.
//   figure, references: what is chosen under Measuring, as data.compareRuns() takes them.
//   -> { state, text, ref, note, key, case, head, sections }
//   state: "shown", or without a run "loading", "failed" (it could not be read) or
//     "not-kept" (the server knows none, or could not look at every record; text says which).
//     text: the one line of those three, "" when shown. Without a run note is "", ref, key,
//     case and head are null and sections is empty.
//   ref: the shown run's own reference, the one that belongs into the address. It is another
//     than the one asked for when that was a record's and the Monitor has seen the record's
//     container since: the view then writes this one with replaceState, so that no entry is
//     added to the browser's history.
//   note: that another run has the same address, or "". key: the run's key.
//   case: runCase(). head: { title, facts, cards }, title being the heading, facts as in a
//     section, cards the cards that lead to their details, none when they are not known.
//   sections, always in this order: "result", "valid", "varied", "against", "cards", "time".
//
// A CARD
//
// cardDetail(index, { summary, missedPolls, runs, range, told, events, lost })
//   summary: the newest one, or null. missedPolls: as everywhere on this page.
//   runs, range: as above. events: the newest answer for the events, or null.
//   told(id): whether runs can know this holder, as data.holderUsage() is given it. The view
//     must pass it: true only for a holder that has been listed without a break since before
//     runs was asked for. One that left and came back keeps its id, and the run without an
//     end that an older answer has of it is the earlier one. Left out, every holder counts
//     as known.
//   lost: { gpu, note } of a card that was seen before and is not in the reading, as
//     overview() is given it, or null.
//   -> { index, head, sections }
//   head: { title, name, mark, token, state, text, note }. name: its model or "".
//     state: "held", "free", "unlisted" (in use with no process listed), "missing" (from
//     the reading) or "unknown". text: the same in words, by the rules of its tile.
//   sections, always in this order:
//     "holders": rows { key, ref, who, model, memory, running }, memory on this card; ref
//       is null until the answer for the runs can know the holder and has its run.
//     "release": one row, the run that was the last to hold the card, or its empty line.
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

  const data = resolveData();
  const tabs = resolveTabs();
  const { known } = data;

  // ------------------------------------------------------------- addresses

  const PARAMETERS = ["monitor", "run", "card", "from", "range", "cards"];
  const DETAIL_KINDS = ["run", "card"];
  const FIRST_TAB = "overview";
  const USUAL_RANGE_S = data.RANGES.find(({ initial }) => initial).seconds;

  // As the server writes it.
  const isRef = (value) => typeof value === "string" && /^[0-9a-f]{12}$/.test(value);
  // As the server takes it: capital digits too, which it makes small. null: it is none.
  const refIn = (value) => (typeof value === "string" && isRef(value.toLowerCase()) ? value.toLowerCase() : null);
  // The position of a card, or null.
  const positionIn = (value) => (/^(0|[1-9]\d{0,3})$/.test(String(value)) ? Number(value) : null);
  const tabIn = (value) => tabs.TABS.find(({ id }) => id === value)?.id ?? FIRST_TAB;
  const rangeIn = (value) => data.RANGES.find(({ seconds }) => String(seconds) === String(value))?.seconds ?? USUAL_RANGE_S;
  const modeIn = (value) => (value === "summary" ? value : (positionIn(value) ?? "cards"));

  function detailIn(kind, { ref, index }) {
    if (kind === "run" && refIn(ref) !== null) return { kind, ref: refIn(ref) };
    if (kind === "card" && positionIn(index) !== null) return { kind, index: positionIn(index) };
    return null;
  }

  function parseAddress(search) {
    const params = new URLSearchParams(search ?? "");
    if (!params.has("monitor")) return null;
    const named = params.get("monitor");
    return {
      tab: tabIn(DETAIL_KINDS.includes(named) ? params.get("from") : named),
      detail: detailIn(named, { ref: params.get("run"), index: params.get("card") }),
      rangeS: rangeIn(params.get("range")),
      mode: modeIn(params.get("cards")),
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
      const [rangeS, mode] = [rangeIn(place.rangeS), modeIn(place.mode)];
      written.push(`monitor=${detail?.kind ?? tab}`);
      if (detail) written.push(`${detail.kind}=${detail.ref ?? detail.index}`, `from=${tab}`);
      if (rangeS !== USUAL_RANGE_S) written.push(`range=${rangeS}`);
      if (mode !== "cards") written.push(`cards=${mode}`);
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
      const distance = own.difference === null ? "" : `${own.difference} from the middle of the reference, `;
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
            fact("middle", "Their middle", reference.middle),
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
            fact("power", "Mean power", power),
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

  const NO_CHARTS = "Charts over a run's own time are not here yet: the server answers history only up to now.";

  const NOT_KEPT = "No run with this address is kept here. Runs are kept for up to 30 days after their end.";
  const SAME_ADDRESS = "Another run has the same address; this is the newer one.";
  const NOT_FOUND = "No run with this address was found; not every run record could be read.";
  const withoutRun = (state, text) => ({ state, text, ref: null, note: "", key: null, case: null, head: null, sections: [] });

  function runDetail(ref, { runs = null, range = null, one = null, oneRange = null, failed = false, figure = null, references = new Map() } = {}) {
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
    return {
      state: "shown",
      text: "",
      ref: refOf(run) ?? ref,
      note: twice ? SAME_ADDRESS : "",
      key: keyOf(run),
      case: which,
      head: runHead(run, times, only),
      sections: [
        resultSection(told),
        validSection(told),
        variedSection(told),
        againstSection({ ...told, runs, range, figure, references }),
        cardsSection(told),
        section("time", "Over its time", { empty: NO_CHARTS }),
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
    if (line === null) return told("unknown", "This server does not say who holds its cards");
    if (!holdersKnown) return told("unknown", NOT_NOW);
    // As the line on top counts it: not free by its own figures, or by what the server
    // still says of it.
    return told(line.text === "Free" ? "free" : "unlisted", line.text, { title: line.title });
  }

  function holdersSection(now, index, { runs, told }) {
    const build = (content) => section("holders", "Who holds it now", content);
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

  // The card was released when a run on it ended and no other run held it then. While none
  // holds it that is the end of the run that ended last.
  function releaseSection(now, index, { summary, runs, range, events, missedPolls }) {
    const build = (told) => section("release", "After the last release", told);
    if (now.state === "held") return build({ empty: "Held now" });
    // Whatever the card's own state: somebody could hold it now.
    if (!now.holdersKnown || !runs) return build({ empty: NOT_NOW });
    const [last] = runsOn(index, runs);
    // The runs that ended first are the ones a cut answer lacks.
    if (!last) return build({ empty: runs.truncated ? NONE_ANSWERED : "No release in this range" });
    // A run keeps every card it ever held, and the lists can be ahead of the runs.
    if (known(last.endedAtS) === null) {
      return build({ empty: `${NOT_NOW}: a run that held this card has no end yet, and when it let the card go is not told.` });
    }
    const drawn = rangeOf(runs, range);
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
            ...(unread ? ["Who held the cards was not read all the time since then."] : []),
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
    const link = { text: "All under Measuring", tab: "measuring" };
    const build = (told) => section("runs", "Recent runs", { ...told, link });
    if (!runs) return build({ empty: NOT_NOW });
    const drawn = rangeOf(runs, range);
    const rows = runsOn(index, runs).slice(0, MOST_RUNS).map((run) => runRow(run, runs, drawn));
    if (rows.length === 0) return build({ empty: runs.truncated ? NONE_ANSWERED : `No run on ${data.namedCard(index).label} in this range` });
    // The newest are kept, so what was cut matters only where there are fewer than fit.
    const cut = runs.truncated && rows.length < MOST_RUNS ? data.CUT_TEXT : "";
    return build({ rows, parts: cut ? [part("", [], [cut])] : [] });
  }

  function cardDetail(index, { summary = null, missedPolls = 0, runs = null, range = null, told = () => true, events = null, lost = null } = {}) {
    const now = cardNow(summary, index, { missedPolls });
    const { label, mark, token } = data.namedCard(index);
    const given = { summary, missedPolls, runs, range, told, events };
    return {
      index,
      head: { title: label, name: now.gpu?.name || lost?.gpu?.name || "", mark, token, state: now.state, text: now.text, note: lost?.note ?? "" },
      sections: [holdersSection(now, index, given), releaseSection(now, index, given), marginsSection(now, index, given), recentSection(index, given)],
    };
  }

  const HostMonitorDetail = { cardDetail, findRun, parseAddress, runCase, runDetail, writeAddress };

  if (typeof window !== "undefined") {
    window.HostMonitorDetail = HostMonitorDetail;
  }

  if (typeof module !== "undefined" && module.exports) {
    module.exports = HostMonitorDetail;
  }
})();
