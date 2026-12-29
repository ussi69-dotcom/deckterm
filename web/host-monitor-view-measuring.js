// The Monitor's tab Runs: the band of runs with a lane per card, the comparison of
// configurations and the list of earlier runs, with the run that is pointed at in all
// of them. The lanes on Overview are a band of the same code (buildBand, drawBand).
// A part of web/host-monitor-view.js, which joins it with the others.

// Wrapped so its helpers never leak into (or clash with) the other classic
// <script> globals; the public surface is the exported function below.
(function () {
  const RUNS_FAILED_TEXT = "The runs could not be read. Trying again.";
  const USAGE_SENTENCE =
    "Busy and energy are the cards' figures over a run's time: runs that share a card are each told the whole card's.";

  // The columns of each table: the part of a row and its header.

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
    ["power", "Average power"],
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
    ["middle", "Median"],
    ["range", "Lowest–highest"],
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

  // The columns that are there only when there are such figures.
  const TOKEN_PARTS = ["tokens", "wrote"];

  function measuringPart(view, kit) {
    const {
      now, doc, data, filters, references, RUN_ROWS, REVEAL_MARGIN_PX, RUNS_SENTENCE, USAGE_PARTS, element,
      button, icon, cardName, arrange, write, buildRadios, markRadio, buildSection, buildTable,
      buildRow,
    } = kit;

    // The runs that ended, behind a line that closes and opens them.
    function buildEarlier() {
      view.ui.runsToggle = button("runs-toggle", "", () => {
        view.earlierOpen = !view.earlierOpen;
        view.drawPlaces();
      });
      view.ui.runsToggleText = element("span", "runs-toggle-text");
      view.ui.runsToggle.append(icon("chevron-right", "▸"), view.ui.runsToggleText);
      view.ui.earlier = element("div", "earlier");
      view.ui.earlier.id = "host-monitor-earlier";
      view.ui.runsToggle.setAttribute("aria-controls", view.ui.earlier.id);
      const { table, list, heads } = buildTable("earlier", "earlier-cell", "Run history", RUN_COLUMNS);
      Object.assign(view.ui, { earlierTable: table, earlierList: list, earlierHeads: heads, earlierNone: element("p", "earlier-none") });
      view.ui.earlierNone.hidden = true;
      view.ui.moreRuns = button("more-runs", "Show more", showMoreRuns);
      view.ui.earlierNote = element("p", "earlier-note", data.RECORDED_CUT_TEXT);
      view.ui.earlierNote.hidden = true;
      view.ui.earlier.append(view.ui.earlierNone, table, view.ui.moreRuns, view.ui.earlierNote);
      return [view.ui.runsToggle, view.ui.earlier];
    }

    // The configurations beside each other, behind a line that opens them: the choice
    // of the figure, a table per group and what is to be said of them.
    function buildCompare() {
      view.ui.compareToggle = button("compare-toggle", "", () => {
        view.compareOpen = !view.compareOpen;
        view.drawPlaces();
      });
      view.ui.compareToggleText = element("span", "compare-toggle-text");
      view.ui.compareToggle.append(icon("chevron-right", "▸"), view.ui.compareToggleText);
      view.ui.compare = element("div", "compare");
      view.ui.compare.id = "host-monitor-compare";
      view.ui.compareToggle.setAttribute("aria-controls", view.ui.compare.id);
      view.ui.compareChoice = element("div", "compare-choice-row");
      view.ui.compareModels = element("div", "compare-models");
      view.ui.compareSentences = element("div", "compare-sentences");
      view.ui.compareNone = element("p", "compare-none");
      view.ui.compareNone.hidden = true;
      view.ui.compare.append(view.ui.compareNone, view.ui.compareChoice, view.ui.compareModels, view.ui.compareSentences);
      return [view.ui.compareToggle, view.ui.compare];
    }

    // The table of a group, a model or an axis of one, and below it the one of its
    // configurations that is opened.
    function buildComparedModel({ key, model, axis }) {
      // Without a model: runs that are known from their records alone.
      const name = [model ?? "Model not known", axis].filter((part) => part !== null).join(" · ");
      const el = element("section", "compare-model");
      const { table, list, heads } = buildTable("compare", "compare-cell", `Compare configurations, ${name}`, COMPARE_COLUMNS);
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

    // A band: a lane per card on the time of the charts, with a segment per run, and the
    // line under the charts' cursor over all of them. Two tabs have one each.
    //   label: its name for who hears it; press(el, key): a segment was pressed;
    //   opens: the name of the list for the way back from a detail (data-opens), or null;
    //   marks: whether a lane's name has the mark of its card, as the cards in the tables of
    //   its tab have. Without the card's colour: a colour is a model here.
    function buildBand({ label, press, opens = null, marks = false }) {
      // Plain groups: the arrow keys work here without a role that promises
      // more. This one takes the focus when the last segment goes (keepFocus).
      const el = element("div", "run-band");
      el.setAttribute("role", "group");
      el.setAttribute("aria-label", label);
      el.tabIndex = -1;
      const message = element("p", "runs-message");
      const lanes = element("div", "run-lanes");
      const list = element("div", "run-list");
      const over = element("div", "run-over");
      over.setAttribute("aria-hidden", "true");
      const cursor = element("span", "run-cursor");
      cursor.hidden = true;
      over.append(cursor);
      const plot = element("div", "run-plot");
      plot.append(list, over);
      const edgeRow = element("div", "run-edges");
      const edges = [element("span", "run-edge"), element("span", "run-edge")];
      edgeRow.append(...edges);
      const note = element("p", "run-note");
      note.hidden = true;
      lanes.append(plot, edgeRow, note);
      el.append(message, lanes);
      view.letDrag(plot, () => bandAxis(over));
      const band = {
        el, message, lanes, list, cursor, edges, note, press, opens, marks,
        // Says what the hatch is. It stands in the heading, which is not the band's.
        hatch: element("span", "runs-key", "Not read"),
        // The lanes by their names, and from top to bottom.
        shown: new Map(),
        order: [],
        // The segment that is the band's one stop for the Tab key: { index, key, left,
        // width } of its lane, its run and its place; null before the first.
        stop: null,
      };
      el.addEventListener("keydown", (event) => onRunKey(band, event));
      return band;
    }

    function buildRuns() {
      const { el, header } = buildSection("runs", "Runs", "Runs on the cards over time");
      view.ui.runs = el;
      // A press shows the run's row, and the button below the lanes names the run.
      const press = (segment, key) => {
        view.pressedRun = key;
        drawRunDetails();
        selectRun(segment, key);
      };
      view.ui.band = buildBand({ label: "Runs per card", press, marks: true });
      header.append(view.ui.band.hatch);
      view.ui.runText = element("p", "run-text", RUNS_SENTENCE);
      view.ui.runDetails = button("run-details", "", () => {
        view.openDetail({ kind: "run", ref: view.refOf(view.pressedRun) }, view.ui.runDetails);
      });
      view.ui.runDetails.hidden = true;
      view.ui.band.lanes.append(view.ui.runText, view.ui.runDetails);
      el.append(view.ui.band.el, ...buildCompare(), ...buildEarlier());
      return el;
    }

    // Where the time of a band lies on the page, for a time that is chosen by dragging over it.
    // over: what lies over the lanes, beside their names.
    function bandAxis(over) {
      const answer = shownRuns();
      if (!answer) return null;
      const { fromS, toS } = view.time ?? runRange(answer);
      const { left, width } = over.getBoundingClientRect();
      return { left, width, fromS, toS };
    }

    // Overview's is drawn first: the texts of the runs are those of Runs where both have one.
    const bands = () => [view.ui.overviewBand, view.ui.band];

    // The runs to show: those of the chosen range or, until its answer is here,
    // of the range the charts still show; without charts of the one before, unless the
    // new one could not be read.
    const shownRuns = () => {
      const before = view.asks().history ? view.runsRangeS === view.historyRangeS : view.runsFailedRangeS !== view.rangeS;
      return view.runs && (view.runsRangeS === view.rangeS || before) ? view.runs : null;
    };

    // The charts' own time, so that a moment has one place in both. The answer
    // may be a little newer: the last step of an average began earlier. old: the
    // band goes on to the present, also where the charts have no step for it yet. With a chosen
    // time the charts have steps of that alone, and the lanes are drawn on it (data.runBand).
    function runRange(answer) {
      const ofRange = view.time === null && view.historyTime === null && view.historyRangeS === view.runsRangeS;
      const t = ofRange ? view.history.t : [];
      const [fromS, chartsToS] = t.length > 1 ? [t[0], t.at(-1)] : [answer.fromS, answer.toS];
      const old = view.runsHoldForMs() < 0;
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
      const looks = view.looksNow();
      const filter = view.filterNow();
      const drawn = answer ? { ...runRange(answer), cards: filter.card === null ? view.cards() : [filter.card], filter } : null;
      const waiting = answer !== null && view.runsRangeS !== view.rangeS;
      view.ui.view.dataset.waitingRuns = String(waiting);
      // A tab without charts waits for the runs only.
      if (!view.asks().history) view.ui.view.dataset.waiting = String(waiting && view.asks().runs);
      view.ui.runTexts.clear();
      view.drawOverviewLanes(answer, drawn);
      drawBand(view.ui.band, drawn && data.runBand(answer, { ...drawn, looks }));
      const rows = drawn ? data.runRows(answer, drawn) : [];
      const compared = drawn && data.compareRuns(answer, { figure: view.compareFigure, references, range: drawn, filter });
      const isLess = drawn !== null && view.isNarrowed();
      view.ui.filteredOut = {
        earlier: isLess && rows.length === 0 && data.runRows(answer, { ...drawn, filter: data.NO_FILTER }).length > 0,
        compare: isLess && !compared?.models.length && Boolean(data.compareRuns(answer, { references, range: drawn })?.models.length),
      };
      // Of a time before the answer it is not known whether there was a run.
      const knownFrom = drawn ? data.knownFromText(answer, { rangeS: drawn.rangeS, time: filter.time }, "Runs") : "";
      drawEarlier(rows, {
        truncated: answer?.truncated,
        recordedTruncated: answer?.recordedTruncated,
        usage: data.tellsUsage(answer),
        tokens: data.tellsTokens(answer),
        knownFrom,
      });
      drawCompare(compared, { knownFrom });
      view.drawHolderUsage();
      view.drawEngineRuns(drawn);
      // Nothing says that the pointer or the focus left a run that is gone.
      if (!view.ui.runTexts.has(view.hoveredRun)) view.hoveredRun = null;
      if (!view.ui.runTexts.has(view.focusedRun)) view.focusedRun = null;
      view.drawPlaces();
      if (focused) keepFocus(held, inCompare);
      drawRunMarks();
      drawRunCursor();
      view.drawOverview();
      view.drawDetail();
    }

    // The keyboard was in this panel, on held. A row that only changed its place gets
    // it back. When held is gone or hidden, it goes to the line of the comparison when
    // it was there, else to that of the earlier runs, or to the band when there is none.
    function keepFocus(held, inCompare) {
      const opened = [...view.ui.comparedModels.values()].map((model) => model.opened.el);
      const parts = [
        view.ui.band.lanes, view.ui.runDetails, view.ui.compareToggle, view.ui.compare, view.ui.compareChoice, ...opened,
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
      (line.hidden ? view.ui.band.el : line).focus({ preventScroll: true });
    }

    // told: what data.runBand() gives; null: there is no answer for this range. failed: what
    // is said beside older runs when the newest request failed.
    function drawBand(band, told, { failed = "" } = {}) {
      const waiting = view.runsFailedRangeS === view.rangeS ? RUNS_FAILED_TEXT : "Loading";
      const instead = told ? told.empty : waiting;
      const message = instead || [failed, told.note].filter(Boolean).join(" ");
      const nothing = told !== null && told.nothing;
      view.writeInstead(band.message, { nothing, text: message });
      band.message.hidden = message === "" && !nothing;
      // Runs of other models stay as outlines, and a stretch that was not read stays hatched.
      band.lanes.hidden = instead !== "" || (nothing && told.bare);
      band.hatch.hidden = !told?.unread;
      if (!told) return;
      // The name of that lane is longer than a card's.
      band.lanes.dataset.recorded = String(told.lanes.some(({ index }) => index === "recorded"));
      write(band.note, told.recordedNote);
      band.note.hidden = told.recordedNote === "";
      write(band.edges[0], told.fromText);
      write(band.edges[1], told.toText);
      // The key names the unread stretches: over a segment they take no pointer.
      band.hatch.title = told.lanes[0]?.unread.map(({ text }) => text).join(" ") ?? "";
      const named = new Map(told.lanes.map((lane) => [lane.index, lane]));
      const focused = band.list.contains(doc.activeElement);
      band.order = arrange(band.list, band.shown, [...named.keys()], (index) => buildLane(band, named.get(index)));
      told.lanes.forEach((lane, place) => drawLane(band, band.order[place], lane));
      drawRunStop(band, focused);
      if (band === view.ui.band) drawRunDetails();
    }

    // The way from the band to a detail: a press on a segment shows the run's row, and
    // this button names the run. It does not follow the pointer or the focus, which leave
    // the segment on the way to it.
    function drawRunDetails() {
      const pressed = view.ui.band.order.flatMap(({ list }) => list).find(({ key }) => key === view.pressedRun);
      const leads = pressed !== undefined && view.refOf(pressed.key) !== null;
      view.ui.runDetails.hidden = !leads;
      if (!leads) return;
      view.ui.runDetails.dataset.opens = `band ${pressed.key}`;
      view.leadToRun(view.ui.runDetails, view.refOf(pressed.key));
      view.ui.runDetails.title = pressed.text;
      write(view.ui.runDetails, `Details of ${pressed.label}`);
    }

    // Keeps the band's one stop for the Tab key on a segment that is there. It
    // follows its run; when that is gone, it goes to the neighbour in time.
    // focused: the keyboard was in the lanes before this drawing.
    function drawRunStop(band, focused = false) {
      const lanes = band.order.filter(({ list }) => list.length > 0);
      const lane = lanes.find(({ index }) => index === band.stop?.index) ?? lanes[0];
      const same = lane?.list.find(({ key }) => key === band.stop?.key);
      const next = same ?? (band.stop ? data.nearestInTime(lane?.list ?? [], band.stop) : lane?.list[0]);
      band.stop = next ? { ...next, index: lane.index } : null;
      for (const { index, segments } of band.order) {
        for (const [key, { el }] of segments) {
          el.tabIndex = index === band.stop.index && key === band.stop.key ? 0 : -1;
        }
      }
      if (focused && next && !band.list.contains(doc.activeElement)) {
        lane.segments.get(next.key).el.focus({ preventScroll: true });
      }
    }

    function onRunKey(band, event) {
      if (event.altKey || event.ctrlKey || event.metaKey || event.shiftKey || !band.stop) return;
      // "Details" below the lanes stands in the band too, and has no neighbours.
      if (event.target === view.ui.runDetails) return;
      const lanes = band.order.filter(({ list }) => list.length > 0);
      const row = lanes.findIndex(({ index }) => index === band.stop.index);
      const { list } = lanes[row];
      const place = list.findIndex(({ key }) => key === band.stop.key);
      const inLane = (to) => [lanes[row], list[to]];
      const inOther = (to) => [lanes[to], lanes[to] && data.nearestInTime(lanes[to].list, band.stop)];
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

    function buildLane({ marks }, lane) {
      const el = element("div", "run-lane");
      el.setAttribute("role", "group");
      el.setAttribute("aria-label", lane.label);
      const track = element("div", "run-track");
      // That of a segment without a model, which is known from its record alone.
      track.style.color = "var(--secondary)";
      const gapList = element("div", "run-gaps");
      const segmentList = element("div", "run-segments");
      // What was not read lies over the runs that passed through it, too.
      track.append(segmentList, gapList);
      el.append(marks ? cardName("run-card", { ...lane, token: "--secondary" }) : element("span", "run-card", lane.label), track);
      // list: the segments as data, in the order of their start.
      return { el, index: lane.index, track, gapList, segmentList, gaps: new Map(), segments: new Map(), list: [] };
    }

    function drawLane(band, shown, { rows, segments, unread }) {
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
        const el = button("run-segment", "", () => band.press(el, key));
        // One run has a segment on each of its lanes.
        if (band.opens !== null) el.dataset.opens = `${band.opens} ${shown.index} ${key}`;
        const label = element("span", "run-label");
        el.append(label);
        pointAtRun(el, key);
        el.addEventListener("focus", () => {
          band.stop = { ...shown.list.find((segment) => segment.key === key), index: shown.index };
          drawRunStop(band);
        });
        return { el, label };
      });
      segments.forEach(({ key, left, width, row, state, before, label, text, token = null, faint = false }, place) => {
        const { el, label: name } = entries[place];
        view.leadToRun(el, view.refOf(key));
        if (token !== null) el.style.color = `var(${token})`;
        // The shortest run is still seen, also at the right edge.
        el.style.left = `min(${left}%, 100% - var(--run-least))`;
        el.style.width = `${width}%`;
        el.style.top = `calc(${row} * (var(--run-row) + 2px))`;
        el.dataset.state = state;
        el.dataset.before = String(before);
        el.dataset.faint = String(faint);
        write(name, label);
        el.title = text;
        el.setAttribute("aria-label", text);
        view.ui.runTexts.set(key, text);
      });
    }

    function buildEarlierRow(key) {
      const row = buildRow("earlier-run", "earlier", RUN_COLUMNS);
      pointAtRun(row.el, key);
      return Object.assign(row, { key, open: null, shownCards: null });
    }

    // The run's name, which opens its detail and is then the row's stop for the Tab key; a
    // server that sends no reference leaves that to the row.
    function drawEarlierWho(row, who) {
      const ref = view.refOf(row.key);
      row.el.tabIndex = ref === null ? 0 : -1;
      const made = (el) => {
        for (const [type, key] of [["focus", row.key], ["blur", null]]) {
          el.addEventListener(type, () => {
            view.focusedRun = key;
            drawRunMarks();
          });
        }
      };
      view.writeWho(row, who, ref, { place: "earlier", made });
    }

    const stopOf = (row) => row.open ?? row.el;

    function drawRunCards(row, held, name) {
      const indexes = held.map(({ index }) => index).join();
      if (indexes === row.shownCards) return;
      row.shownCards = indexes;
      if (held.length > 0) row.cards.replaceChildren(...held.map((card) => cardName(name, card)));
      else row.cards.textContent = "n/a";
    }

    // truncated: older runs than these are not in the answer; recordedTruncated: the same
    // of those known from their record alone. usage, tokens: whether the answer says what
    // a run used and what its engine wrote. knownFrom: what data.knownFromText() says of them.
    function drawEarlier(all, { truncated = false, recordedTruncated = false, usage = false, tokens = false, knownFrom = "" }) {
      write(view.ui.runsToggleText, `Run history (${all.length}${truncated || recordedTruncated ? "+" : ""})`);
      view.ui.earlierNote.hidden = !recordedTruncated;
      view.ui.earlierKeys = all.map(({ key }) => key);
      // Newer runs do not push the row with the focus off the list.
      const focusedRow = all.findIndex(({ key }) => {
        const row = view.ui.earlierRows.get(key);
        return row !== undefined && row.el.contains(doc.activeElement);
      });
      const next = all.slice(0, Math.max(view.runRowsShown, focusedRow + 1));
      const rows = arrange(view.ui.earlierList, view.ui.earlierRows, next.map(({ key }) => key), buildEarlierRow);
      next.forEach((run, place) => {
        const row = rows[place];
        drawEarlierWho(row, run.who);
        for (const part of ["model", "started", "ended", "duration", "memory", "source", ...USAGE_PARTS, ...TOKEN_PARTS]) write(row[part], run[part]);
        row.source.hidden = run.source === "";
        drawRunCards(row, run.cards, "earlier-card");
        row.el.title = run.text;
        view.ui.runTexts.set(run.key, run.line);
      });
      view.ui.earlierHeads.source.hidden = next.every(({ source }) => source === "");
      view.showUsage(view.ui.earlier, [view.ui.earlierHeads, ...rows], usage);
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
      view.ui.earlierTable.hidden = all.length === 0;
      drawFilteredOut(view.ui.earlierNone, view.ui.filteredOut.earlier, knownFrom, filters.NONE_ENDED_TEXT);
    }

    // In place of what the filter leaves nothing of.
    function drawFilteredOut(el, isOut, knownFrom, told) {
      view.writeInstead(el, { nothing: isOut && knownFrom === "", text: isOut ? knownFrom : "", told });
      el.hidden = !isOut;
    }

    // compared: what data.compareRuns() answers; null: there is nothing to compare.
    function drawCompare(compared, { knownFrom }) {
      const isOut = view.ui.filteredOut.compare;
      drawFilteredOut(view.ui.compareNone, isOut, knownFrom);
      for (const part of [view.ui.compareChoice, view.ui.compareModels, view.ui.compareSentences]) part.hidden = isOut;
      if (isOut) write(view.ui.compareToggleText, "Compare configurations (0)");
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
      view.drawHolderSettings(shown, settings);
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
        view.leadToRun(row.open, view.refOf(run.key));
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
      row.open = button("compared-open", "", () => {
        const ref = view.refOf(key);
        if (ref === null) selectRun(row.open, key);
        else view.openDetail({ kind: "run", ref }, row.open);
      });
      row.open.dataset.opens = `compared ${key}`;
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
      const next = view.ui.earlierRows.get(view.ui.earlierKeys[before]);
      if (focused && view.ui.moreRuns.hidden && next) stopOf(next).focus();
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

    // From the first tab to a run without a reference: as a press on its segment in the
    // band, or, without one, at its row in the list. A filter may have taken it out of both.
    function openRun(key) {
      view.byPerson(() => showRun(key));
    }

    function showRun(key) {
      view.showTab("runs");
      const segmentOf = () => [...view.ui.band.shown.values()].find(({ segments }) => segments.has(key))?.segments.get(key).el;
      if (!segmentOf() && !view.ui.earlierKeys.includes(key) && view.isNarrowed()) view.clearFilters();
      const segment = segmentOf();
      if (segment) {
        selectRun(segment, key);
        if (!view.ui.earlierKeys.includes(key)) reveal(segment);
      } else if (view.ui.earlierKeys.includes(key)) {
        selectRun(view.ui.runsToggle, key);
        stopOf(view.ui.earlierRows.get(key)).focus({ preventScroll: true });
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
        ...bands().flatMap(({ shown }) => [...shown.values()].map(({ segments }) => segments)),
        ...[...view.ui.comparedModels.values()].map(({ opened }) => opened.rows),
      ];
      for (const list of lists) {
        for (const [key, { el }] of list) el.dataset.lit = String(pointed.includes(key));
      }
      // That the runs are old counts for each of them.
      const failed = runsFailure();
      const text = view.ui.runTexts.get(pointedRun) ?? (failed ? "" : view.ui.runsSentence);
      write(view.ui.runText, [failed, text].filter(Boolean).join(" "));
    }

    function drawRunCursor() {
      const answer = shownRuns();
      // The charts and the lanes are of the same time.
      const same = view.historyIsOf(view.runsRangeS);
      const at = answer && same && view.cursor !== null ? view.history.t[view.cursor] : undefined;
      for (const { cursor } of bands()) {
        cursor.hidden = at === undefined;
        if (at !== undefined) cursor.style.left = `${data.shareOfRange(at, view.time ?? runRange(answer))}%`;
      }
    }

    // Why the runs that are shown are old, or "".
    const runsFailure = () => (view.runsFailedRangeS === null ? "" : RUNS_FAILED_TEXT);

    return { buildBand, drawBand, buildRuns, shownRuns, runRange, drawRuns, runsFailure, openRun, drawRunMarks, drawRunCursor };
  }

  if (typeof window !== "undefined") {
    window.HostMonitorViewParts = { ...window.HostMonitorViewParts, measuring: measuringPart };
  }

  if (typeof module !== "undefined" && module.exports) {
    module.exports = measuringPart;
  }
})();
