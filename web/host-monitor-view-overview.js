// The Monitor's Overview: its four sections of rows, each a way to a detail or to the tab
// that has more. What it says comes from web/host-monitor-overview.js.
// A part of web/host-monitor-view.js, which joins it with the others.

// Wrapped so its helpers never leak into (or clash with) the other classic
// <script> globals; the public surface is the exported function below.
(function () {
  function overviewPart(view, kit) {
    const {
      now, doc, data, tabs, HEADINGS, overview, WARNING_SIGN, NO_FIGURES, element, button, cardName,
      arrange, write,
    } = kit;

    // The first tab: four sections of rows, each a way to a detail or to the tab that has more.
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
      view.ui.moreGoing = button("overview-more-runs", "", () => view.showTab("measuring"));
      running.el.append(view.ui.moreGoing);
      view.ui.allConcerns = button("overview-all", "", view.openEvents);
      look.el.append(view.ui.allConcerns);
      view.ui.serverLine = button("overview-server-line", "", () => view.showTab("server"));
      view.ui.serverMark = element("span", "look-mark");
      view.ui.serverMark.setAttribute("aria-hidden", "true");
      view.ui.serverText = element("span", "overview-text");
      view.ui.serverLine.append(view.ui.serverMark, view.ui.serverText);
      server.none.hidden = true;
      server.list.append(view.ui.serverLine);
      return Object.values(view.ui.overview).map(({ el }) => el);
    }

    // The runs as they are of the present: none once they are too old for that.
    const runsNow = () => (view.runs !== null && !view.noRuns && view.runsHoldForMs() >= 0 ? view.runs : null);

    function drawOverview() {
      const held = doc.activeElement;
      const { cards: ofCards, running, look, server } = view.ui.overview;
      const inside = Object.values(view.ui.overview).some(({ el }) => el.contains(held));
      const line = data.stateLine(view.summary, { missedPolls: view.missed, nowMs: now() });
      const reported = new Set((view.summary?.gpus ?? []).map(({ index }) => index));
      const lost = view.offered().includes("cards") ? view.cards().filter((index) => !reported.has(index)) : [];
      const told = overview(view.summary, runsNow(), {
        missedPolls: view.missed,
        rangeS: view.runsRangeS,
        lost: lost.map((index) => ({
          gpu: { ...view.seen.get(index).gpu, ...NO_FIGURES },
          note: view.tileNote({ index, live: false }, false, line),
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
      view.drawEmpty("overview", view.summary === null ? line.text : "");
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
            `${holder ? `, ${holder.spoken}` : ""}.${note && ` ${note}.`} Opens this card.`,
        );
      });
    }

    function buildOverviewCard(index) {
      const el = button("overview-card", "", () => view.openDetail({ kind: "card", index }, el));
      el.dataset.opens = `overview card ${index}`;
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
        view.drawRunCards(row, run.cards ?? [], "overview-run-card");
        write(row.since, last ? "" : `since ${run.since}`);
        write(row.lasted, last ? "" : `for ${run.lasted}`);
        for (const name of ["model", "cards", "since", "lasted"]) row[name].hidden = last !== null;
        const words = last ? run.text : [run.who, run.model, on && `on ${on}`, `since ${run.since}`, `for ${run.lasted}`].filter(Boolean).join(", ");
        const where = view.refOf(run.id) === null ? "this run under Measuring" : "this run";
        row.el.setAttribute("aria-label", `${words}. Opens ${where}.`);
      });
      view.ui.moreGoing.hidden = more === 0;
      write(view.ui.moreGoing, more === 0 ? "" : `and ${more} more`);
      view.ui.moreGoing.setAttribute("aria-label", `and ${more} more. Opens Measuring.`);
    }

    // To the run's detail, or from a server that sends no reference to its row on Measuring.
    function buildOverviewRun(key) {
      const el = button("overview-run", "", () => {
        const ref = view.refOf(key);
        if (ref === null) view.openRun(key);
        else view.openDetail({ kind: "run", ref }, el);
      });
      el.dataset.opens = `overview run ${key}`;
      const row = { el, shownCards: null };
      for (const part of ["who", "model", "cards", "since", "lasted"]) row[part] = element("span", `overview-run-${part}`);
      row.el.append(row.who, row.model, row.cards, row.since, row.lasted);
      return row;
    }

    function drawOverviewLook(part, { known, items, more, why = "What needs a look is not known now" }) {
      writeNone(part, known ? (items.length === 0 ? "Nothing needs a look" : "") : why);
      const rows = arrange(part.list, part.rows, items.map(({ id }) => id), () => {
        const row = { panel: null, text: element("span", "overview-text") };
        row.el = button("overview-concern", "", () => view.openConcern(row.panel));
        const mark = element("span", "look-mark", WARNING_SIGN);
        mark.setAttribute("aria-hidden", "true");
        row.el.append(mark, row.text);
        return row;
      });
      items.forEach(({ text, panel }, place) => {
        const row = rows[place];
        row.panel = panel;
        write(row.text, text);
        row.el.setAttribute("aria-label", `${text}. Opens ${tabs.TABS.find(({ id }) => id === view.tabOfConcern(panel)).label}.`);
      });
      const all = items.length + more;
      view.ui.allConcerns.hidden = all === 0;
      write(view.ui.allConcerns, `All ${all}`);
      view.ui.allConcerns.setAttribute("aria-label", `All ${all}. Opens Events.`);
    }

    return { buildOverview, drawOverview };
  }

  if (typeof window !== "undefined") {
    window.HostMonitorViewParts = { ...window.HostMonitorViewParts, overview: overviewPart };
  }

  if (typeof module !== "undefined" && module.exports) {
    module.exports = overviewPart;
  }
})();
