// The Monitor's Overview (docs/plans/2026-12-29-host-monitor-one-screen-design.md): the cards
// with a head over those of each holder, a lane per card, the engines' chart with the table of
// the models, the cards over time (host-monitor-view-cards.js), the services that the host
// defines (host-monitor-view-production.js), what needs a look and one line of the server. A press
// leads to a detail or to the tab that has more. What it says comes from
// web/host-monitor-overview.js, the lanes are drawn by host-monitor-view-measuring.js.
// A part of web/host-monitor-view.js, which joins it with the others.

// Wrapped so its helpers never leak into (or clash with) the other classic
// <script> globals; the public surface is the exported function below.
(function () {
  // The table of the models under the engines' chart. When: a bar over the range.
  const ENGINE_RUN_COLUMNS = [
    ["look", "Line"],
    ["who", "Model"],
    ["cards", "Cards"],
    ["when", "When"],
    ["from", "Started"],
    ["to", "Ended"],
    ["length", "Duration"],
    ["mean", "Average"],
    ["highest", "Peak"],
  ];

  function overviewPart(view, kit) {
    const {
      now, doc, data, tabs, HEADINGS, overview, WARNING_SIGN, NO_FIGURES, element, button, onPoint, arrange, write,
      buildSection, buildTable, buildRow,
    } = kit;

    // The parts from top to bottom. Lanes and charts have one time axis and one cursor.
    function buildOverview() {
      const part = (name) => {
        const el = element("section", `overview-${name}`);
        const heading = element("h3", "overview-title", HEADINGS[name]);
        heading.id = `host-monitor-overview-title-${name}`;
        el.setAttribute("aria-labelledby", heading.id);
        const none = element("p", "overview-none");
        const list = element("div", name === "now" ? "overview-map" : "overview-rows");
        el.append(heading, none, list);
        return { el, none, list, rows: new Map() };
      };
      view.ui.overview = Object.fromEntries(Object.keys(HEADINGS).map((name) => [name, part(name)]));
      const { now: running, lanes, look, server } = view.ui.overview;
      view.ui.lastRun = button("overview-last", "", () => openRunOf(view.ui.lastRun, view.ui.lastRunKey));
      view.ui.lastRun.dataset.opens = "overview last run";
      // It takes the focus from a sentence that leads here.
      running.el.tabIndex = -1;
      running.el.insertBefore(view.ui.lastRun, running.list);
      view.ui.overviewBand = view.buildBand({ label: "What ran on each card", press: openRunOf, opens: "lane" });
      lanes.el.insertBefore(view.ui.overviewBand.hatch, lanes.none);
      lanes.none.hidden = true;
      lanes.el.append(view.ui.overviewBand.el);
      view.ui.allConcerns = button("overview-all", "", () => view.openEvents(view.ui.allConcerns));
      view.ui.allConcerns.dataset.opens = "overview all concerns";
      view.leadTo(view.ui.allConcerns, { kind: "events" });
      look.el.append(view.ui.allConcerns);
      view.ui.serverLine = button("overview-server-line", "", () => view.showTab("server"));
      view.ui.serverMark = element("span", "look-mark");
      view.ui.serverMark.setAttribute("aria-hidden", "true");
      view.ui.serverText = element("span", "overview-text");
      view.ui.serverLine.append(view.ui.serverMark, view.ui.serverText);
      server.none.hidden = true;
      server.list.append(view.ui.serverLine);
      view.ui.enginePanels = element("div", "engine-panels");
      return [running.el, lanes.el, view.ui.enginePanels, buildEngineRuns(), view.buildOvertime(), view.buildProduction(), look.el, server.el];
    }

    // To the run's detail, or from a server that sends no reference to its row on Runs.
    function openRunOf(el, key) {
      const ref = view.refOf(key);
      if (ref === null) view.openRun(key);
      else view.openDetail({ kind: "run", ref }, el);
    }

    const opensRun = (key) => (view.refOf(key) === null ? "Opens this run under Runs." : "Opens this run.");

    // The runs as they are of the present: none once they are too old for that.
    const runsNow = () => (view.runs !== null && !view.noRuns && view.runsHoldForMs() >= 0 ? view.runs : null);

    function drawOverview() {
      const held = doc.activeElement;
      const { now: running, lanes, look, server } = view.ui.overview;
      const inside = Object.values(view.ui.overview).some(({ el }) => el.contains(held));
      const line = data.stateLine(view.summary, { missedPolls: view.missed, nowMs: now() });
      const read = data.tiles(view.summary);
      const reported = new Set(read.map(({ index }) => index));
      const lost = view.cards().filter((index) => !reported.has(index));
      const told = overview(view.summary, runsNow(), {
        missedPolls: view.missed,
        rangeS: view.runsRangeS ?? view.rangeS,
        told: view.runsKnow,
        looks: view.looksNow(),
        lost: lost.map((index) => ({
          gpu: { ...view.seen.get(index).gpu, ...NO_FIGURES },
          note: view.cardNote({ index, live: false }, false, line),
        })),
        notes: new Map(read.filter(({ index }) => view.seen.has(index)).map((card) => [card.index, view.cardNote(card, true, line)])),
      });
      // Before the first summary nothing is told of, not even that it is not known; and an
      // enlarged chart has the room for itself.
      const nothing = view.summary === null || view.enlarged !== null;
      running.el.hidden = nothing || told.running === null;
      lanes.el.hidden = nothing || view.cards().length === 0 || view.noRuns || (view.runs === null && view.runsFailedRangeS === null);
      look.el.hidden = nothing;
      server.el.hidden = nothing;
      if (told.running) drawRunning(running, told.running);
      drawOverviewLook(look, told.look);
      server.el.dataset.state = told.server.state;
      write(view.ui.serverMark, { fine: "✓", look: WARNING_SIGN }[told.server.state] ?? "");
      write(view.ui.serverText, told.server.text);
      view.ui.serverLine.setAttribute("aria-label", `${told.server.text}. Opens Server.`);
      const noCard = view.summary !== null && view.summary.provider !== "none" && view.cards().length === 0;
      view.drawEmpty("overview", view.summary === null ? line.text : noCard && view.enlarged === null ? "No card has reported yet" : "");
      if (!inside) return;
      // A row that only changed its place gets the keyboard back.
      const stays = Object.values(view.ui.overview).some(({ el }) => el.contains(held));
      if (!stays) view.focusTab();
      else if (doc.activeElement !== held) held.focus({ preventScroll: true });
      view.keepKeyboard(held);
    }

    function writeNone({ none }, text) {
      write(none, text);
      none.hidden = text === "";
    }

    // ----------------------------------------------- the cards and their heads

    // The places in the grid are for a wide window; in a narrow one the elements stand in
    // their order.
    function drawRunning(part, { columns, rows, parts, text, last }) {
      writeNone(part, text);
      view.ui.lastRunKey = last?.id ?? null;
      view.ui.lastRun.hidden = last === null;
      view.leadToRun(view.ui.lastRun, last && view.refOf(last.id));
      write(view.ui.lastRun, last?.text ?? "");
      if (last) view.ui.lastRun.setAttribute("aria-label", `${last.text}. ${opensRun(last.id)}`);
      part.list.style.setProperty("--columns", String(columns));
      const items = new Map(
        parts.flatMap(({ heads, cards }) => [
          ...heads.map((head) => [`head ${head.key}`, { head }]),
          ...cards.map((card) => [`card ${card.index}`, { card }]),
        ]),
      );
      const shown = arrange(part.list, part.rows, [...items.keys()], (key) => {
        const { head, card } = items.get(key);
        return head ? buildHead(head.key) : buildCard(card.index);
      });
      [...items.values()].forEach(({ head, card }, place) => {
        const { el } = shown[place];
        el.style.setProperty("--column", String((head?.from ?? card.column) + 1));
        el.style.setProperty("--row", String((head?.row ?? rows) + 1));
        if (head) drawHeadOver(shown[place], head);
        else drawCard(shown[place], card);
      });
    }

    function buildHead(key) {
      const row = { run: null, holder: null };
      row.el = button("overview-head", "", () => {
        if (row.run === null) view.openHolder(row.holder);
        else openRunOf(row.el, row.run);
      });
      row.el.dataset.opens = `overview head ${key}`;
      row.sample = element("span", "legend-sample");
      const first = element("span", "overview-head-line");
      const second = element("span", "overview-head-line");
      for (const part of ["name", "beside", "cards", "tokens", "queue", "first", "note", "since", "lasted"]) {
        row[part] = element("span", `overview-head-${part}`);
      }
      first.append(row.sample, row.name, row.beside, row.cards);
      second.append(row.tokens, row.queue, row.first, row.note, row.since, row.lasted);
      row.el.append(first, second);
      return row;
    }

    function drawHeadOver(row, { holder, run, count, name, beside, cards, title, token, sample, figures, since, lasted, spoken }) {
      Object.assign(row, { holder, run });
      view.leadToRun(row.el, run === null ? null : view.refOf(run));
      row.el.style.setProperty("--count", String(count));
      row.sample.style.color = `var(${token})`;
      row.sample.style.background = sample;
      const { tokens = "", queue = "", firstToken = "", note = "" } = figures ?? {};
      const words = { name, beside, cards, tokens, queue, first: firstToken, note, since, lasted };
      for (const [part, text] of Object.entries(words)) {
        write(row[part], text);
        row[part].hidden = text === "";
      }
      row.name.title = title;
      for (const part of [row.tokens, row.queue, row.first]) part.title = figures?.title ?? "";
      row.el.setAttribute("aria-label", `${spoken}. ${run === null ? "Opens Server." : opensRun(run)}`);
    }

    function buildCard(index) {
      const el = button("overview-card", "", () => view.openDetail({ kind: "card", index }, el));
      el.dataset.opens = `overview card ${index}`;
      view.leadTo(el, { kind: "card", index });
      // Its line in the charts below stands out meanwhile.
      onPoint(el, (on) => view.setHighlight(on ? index : null));
      const row = { el, fill: element("span", "fill") };
      const track = element("span", "busy-bar");
      track.append(row.fill);
      const [head, figures] = [element("span", "overview-card-line"), element("span", "overview-card-line")];
      for (const part of ["name", "busy", "memory", "power", "temp", "words", "note"]) row[part] = element("span", `overview-${part}`);
      head.append(row.name, row.busy);
      figures.append(row.memory, row.power, row.temp);
      el.append(head, track, figures, row.words, row.note);
      return row;
    }

    function drawCard(row, { label, name, busy, memory, power, temp, slows, token, words, title, note, spoken, apart }) {
      const texts = { name: label, busy: busy.text, memory: memory.text, power, temp, words, note };
      for (const [part, text] of Object.entries(texts)) write(row[part], text);
      row.words.hidden = words === "";
      row.words.title = title;
      row.note.hidden = note === "";
      // Without a model it has no colour that would mean one.
      row.fill.style.background = `var(${token ?? "--secondary"})`;
      row.fill.style.width = `${busy.share ?? 0}%`;
      row.el.dataset.apart = String(apart);
      row.el.title = [name, slows].filter(Boolean).join(" · ");
      row.el.setAttribute("aria-label", `${spoken} Opens this card.`);
    }

    // --------------------------------------------------------------- the lanes

    // answer, range: as drawRuns() has them, with the filter and the cards that have a lane.
    function drawOverviewLanes(answer, range) {
      const band = view.ui.overviewBand;
      const held = doc.activeElement;
      const inside = band.el.contains(held);
      const told = range && data.runBand(answer, { ...range, looks: view.looksNow() });
      view.drawBand(band, told, { failed: view.runsFailure() });
      // The segment with the keyboard went, and none is left to take it.
      if (inside && (band.lanes.hidden || !band.el.contains(doc.activeElement))) view.focusTab();
    }

    // ------------------------------------------------- which model ran when

    function buildEngineRuns() {
      const { el, header } = buildSection("engine-runs", "Which model ran when", "Which model ran when, and how fast it wrote");
      const note = element("span", "engine-runs-note");
      header.append(note);
      const { table, list } = buildTable("engine-runs", "engine-run-name", "Which model ran when", ENGINE_RUN_COLUMNS);
      const none = element("p", "engine-runs-none");
      none.hidden = true;
      el.append(none, table);
      // tells: whether there is a row, or that there is none is told.
      view.ui.engineRuns = { el, list, note, none, table, tells: false, rows: new Map() };
      return el;
    }

    function buildEngineRun(key) {
      const row = buildRow("engine-run", "engine-run", ENGINE_RUN_COLUMNS, { focusable: false });
      const sample = element("span", "legend-sample");
      const bar = element("span", "engine-run-bar");
      row.look.append(sample);
      row.when.append(bar);
      Object.assign(row, { key, open: null, line: null, sample, bar });
      // The line of the row that is pointed at stands out in the chart above.
      onPoint(row.el, (on) => view.ui.panels.get(data.ENGINE_PANEL.series)?.chart?.highlight(on ? row.line : null));
      return row;
    }

    // range: the charts' own, as the runs of the tab Runs have it; null without an answer.
    function drawEngineRuns(range) {
      const { list, note, none, table, rows } = view.ui.engineRuns;
      const answer = range && view.readsEngines ? view.shownRuns() : null;
      const keys = view.keysNow()[data.ENGINE_PANEL.series] ?? [];
      const told = data.engineRuns(answer, { ...range, keys, history: view.history, summary: view.summary, looks: view.looksNow() });
      const { nothing, knownFrom } = told;
      view.ui.engineRuns.tells = told.rows.length > 0 || nothing || knownFrom !== "";
      if (!view.ui.engineRuns.tells) view.leavePlace(view.ui.engineRuns.el);
      view.writeInstead(none, { nothing, text: knownFrom });
      none.hidden = !nothing && knownFrom === "";
      table.hidden = told.rows.length === 0;
      const drawn = arrange(list, rows, told.rows.map(({ key }) => key), buildEngineRun);
      told.rows.forEach((run, at) => {
        const row = drawn[at];
        row.line = run.line;
        view.writeWho(row, run.who, view.refOf(run.key), { place: "engine-run" });
        for (const part of ["cards", "from", "to", "length", "mean", "highest"]) write(row[part], run[part]);
        const colour = `var(${run.look.token})`;
        row.sample.style.color = colour;
        row.sample.style.background = run.look.sample;
        row.bar.style.color = colour;
        row.bar.style.left = `min(${run.place.left}%, 100% - 3px)`;
        row.bar.style.width = `${run.place.width}%`;
        row.bar.dataset.state = run.state;
        row.el.title = run.text;
      });
      const more = `${told.more}${told.cut ? "+" : ""} more under Runs`;
      write(note, told.more > 0 ? more : told.cut ? "Not every run of this range is shown: choose a shorter range." : "");
    }

    // --------------------------------------------------------- what needs a look

    function drawOverviewLook(part, { known, items, more, why = "Whether there are alerts is not known now" }) {
      writeNone(part, known ? (items.length === 0 ? "No alerts" : "") : why);
      const rows = arrange(part.list, part.rows, items.map(({ id }) => id), () => {
        const row = { panel: null, text: element("span", "overview-text") };
        row.el = button("overview-concern", "", () => view.openConcern(row.panel, row.el));
        const mark = element("span", "look-mark", WARNING_SIGN);
        mark.setAttribute("aria-hidden", "true");
        row.el.append(mark, row.text);
        return row;
      });
      items.forEach(({ id, text, panel }, place) => {
        const row = rows[place];
        row.panel = panel;
        row.el.dataset.opens = `overview concern ${id}`;
        write(row.text, text);
        const home = tabs.TABS.find((tab) => tab.id === view.tabOfConcern(panel));
        row.el.setAttribute("aria-label", `${text}. Opens ${home?.label ?? "the events"}.`);
      });
      const all = items.length + more;
      view.ui.allConcerns.hidden = all === 0;
      write(view.ui.allConcerns, `All ${all}`);
      view.ui.allConcerns.setAttribute("aria-label", `All ${all}. Opens the events.`);
    }

    return { buildOverview, drawOverview, drawOverviewLanes, drawEngineRuns };
  }

  if (typeof window !== "undefined") {
    window.HostMonitorViewParts = { ...window.HostMonitorViewParts, overview: overviewPart };
  }

  if (typeof module !== "undefined" && module.exports) {
    module.exports = overviewPart;
  }
})();
