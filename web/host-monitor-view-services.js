// The Monitor's tab Services: who holds the cards, a row per holder with its settings,
// its engine and what its cards did so far, and under it the server's cards side by side:
// those it holds with what they do now, the others dim. Its name leads to its run, its cards to theirs.
// In front of it stand the services that the host defines (host-monitor-view-production.js);
// a holder that belongs to one has its name here too.
// A part of web/host-monitor-view.js, which joins it with the others.

// Wrapped so its helpers never leak into (or clash with) the other classic
// <script> globals; the public surface is the exported function below.
(function () {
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
    // Below it, over the whole width: a place per card of the server.
    ["strip", "Each card"],
  ];

  // The table of the models under the engines' chart. When: a bar over the range.
  const ENGINE_RUN_COLUMNS = [
    ["look", "Line"],
    ["who", "Model"],
    ["cards", "Cards"],
    ["when", "When"],
    ["from", "From"],
    ["to", "To"],
    ["length", "Duration"],
    ["mean", "Mean"],
    ["highest", "Highest"],
  ];

  function servicesPart(view, kit) {
    const {
      doc, data, USAGE_PARTS, element, button, cardName, onPoint, arrange, write, buildSection, buildTable,
      buildRow,
    } = kit;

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

    function buildHolderRow(id) {
      const row = buildRow("holder", "holder", HOLDER_COLUMNS);
      Object.assign(row, { key: id, open: null, told: "", indexes: [], places: [], shownCards: "", shownSettings: "[]" });
      onPoint(row.el, (on) => {
        view.pointedHolder = on ? id : null;
        view.drawMarks();
      });
      row.name = element("span", "holder-name");
      row.own = element("span", "holder-own", "you");
      row.own.title = "The account DeckTerm runs as";
      row.account.append(row.name, row.own);
      return row;
    }

    // A place in the strip: a button to the card's detail. Only a held card has figures.
    function buildPlace(row, card) {
      const { index, token, held } = card;
      const el = button("holder-open", "", () => view.openDetail({ kind: "card", index }, el));
      el.classList.toggle("host-monitor-holder-place", true);
      el.dataset.opens = `holder ${row.key} card ${index}`;
      el.dataset.held = String(held);
      const head = cardName("holder-card", card);
      const note = element("span", "holder-place-note");
      const place = { el, note };
      el.append(head);
      if (held) {
        const bar = (name) => {
          const track = element("span", name);
          const fill = element("span", "fill");
          track.append(fill);
          return { track, fill };
        };
        const line = (label, name) => {
          const whole = element("span", "holder-place-line");
          const value = element("span", name);
          whole.append(element("span", "holder-place-name", label), value);
          return { whole, value };
        };
        const [busyBar, memoryBar] = [bar("busy-bar"), bar("memory-bar")];
        busyBar.fill.style.background = `var(${token})`;
        const memory = line("Memory", "holder-card-memory");
        const power = line("Power", "holder-card-power");
        place.busy = element("span", "holder-card-busy");
        head.append(place.busy);
        el.append(busyBar.track, memory.whole, memoryBar.track, power.whole);
        Object.assign(place, { busyFill: busyBar.fill, memory: memory.value, memoryFill: memoryBar.fill, power: power.value });
      }
      el.append(note);
      return place;
    }

    // Cards and settings get new elements only when they are other ones.
    function drawHolderCards(row, strip) {
      const indexes = strip.filter(({ held }) => held).map(({ index }) => index);
      write(row.cards, `${indexes.length} of ${strip.length}`);
      const shown = strip.map(({ index, held }) => `${index} ${held}`).join();
      if (shown !== row.shownCards) {
        row.shownCards = shown;
        row.indexes = indexes;
        const focused = row.strip.contains(doc.activeElement);
        row.places = strip.map((card) => buildPlace(row, card));
        row.strip.replaceChildren(...row.places.map(({ el }) => el));
        if (focused) row.el.focus({ preventScroll: true });
      }
      strip.forEach(({ label, held, busy, memory, power, note, spoken }, at) => {
        const place = row.places[at];
        write(place.note, note);
        place.el.title = note ? `${note}. Details of ${label}` : `Details of ${label}`;
        place.el.setAttribute("aria-label", `${spoken}. Opens this card.`);
        if (!held) return;
        write(place.busy, busy.text);
        write(place.memory, memory.text);
        write(place.power, power);
        place.busyFill.style.width = `${busy.share ?? 0}%`;
        place.memoryFill.style.width = `${memory.share ?? 0}%`;
      });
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
      const next = data.holderRows(holders, view.definedServices());
      // The list goes with its last row, which may have the keyboard.
      if (next.length === 0) view.leavePlace(view.ui.holders);
      const rows = arrange(view.ui.holderList, view.ui.rows, next.map(({ id }) => id), buildHolderRow);
      // Nothing says that the pointer left a row that is gone.
      if (!view.ui.rows.has(view.pointedHolder)) view.pointedHolder = null;
      next.forEach((holder, place) => {
        const row = rows[place];
        for (const part of ["model", "memory", "container", "running"]) write(row[part], holder[part]);
        row.told = holder.who;
        write(row.name, holder.account);
        // What a narrow column cuts.
        row.who.title = holder.who;
        row.model.title = holder.model;
        row.name.title = holder.account;
        row.own.hidden = !holder.own;
        drawHolderCards(row, data.holderStrip(view.summary, holder.id, view.cards(), { missedPolls: view.missed }));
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

    // Shows or hides the columns of what a run used, in the head and the rows.
    function showUsage(el, rows, shown) {
      el.dataset.usage = String(shown);
      for (const row of rows) {
        for (const part of USAGE_PARTS) if (row[part]) row[part].hidden = !shown;
      }
    }

    // The runs come by themselves, and with them the way from a holder to its run.
    function drawHolderNames() {
      for (const [id, row] of view.ui.rows) view.writeWho(row, row.told, view.refOfHolder(id), { place: "holder" });
    }

    // What the cards of each holder did so far, from its run that is still
    // going: only while the answer about the runs is a fresh one, and only for
    // a holder that has been listed since before it was asked for.
    function drawHolderUsage() {
      drawHolderNames();
      const fresh = view.runs !== null && !view.noRuns && view.runsHoldForMs() >= 0;
      const used = data.holderUsage(view.summary?.holders, fresh ? view.runs : null, view.runsKnow);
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

    // ------------------------------------------------- which model ran when

    function buildEngineRuns() {
      const { el, header } = buildSection("engine-runs", "Which model ran when", "Which model ran when, and how fast it wrote");
      const note = element("span", "engine-runs-note");
      header.append(note);
      const { table, list } = buildTable("engine-runs", "engine-run-name", "Which model ran when", ENGINE_RUN_COLUMNS);
      el.append(table);
      view.ui.engineRuns = { el, list, note, rows: new Map() };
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

    // range: the charts' own, as the runs of the tab Measuring have it; null without an answer.
    function drawEngineRuns(range) {
      const { list, note, rows } = view.ui.engineRuns;
      const answer = range && view.readsEngines ? view.shownRuns() : null;
      const keys = view.keysNow()[data.ENGINE_PANEL.series] ?? [];
      const told = data.engineRuns(answer, { ...range, keys, history: view.history, summary: view.summary });
      if (told.rows.length === 0) view.leavePlace(view.ui.engineRuns.el);
      const drawn = arrange(list, rows, told.rows.map(({ key }) => key), buildEngineRun);
      told.rows.forEach((run, at) => {
        const row = drawn[at];
        row.line = run.line;
        view.writeWho(row, run.who, view.refOf(run.key), { place: "engine-run" });
        for (const part of ["cards", "from", "to", "length", "mean", "highest"]) write(row[part], run[part]);
        const colour = run.look ? `var(${run.look.token})` : "var(--secondary)";
        row.sample.style.color = colour;
        row.sample.style.background = run.look?.sample || "currentColor";
        row.bar.style.color = colour;
        row.bar.style.left = `min(${run.place.left}%, 100% - 3px)`;
        row.bar.style.width = `${run.place.width}%`;
        row.bar.dataset.state = run.state;
        row.el.title = run.text;
      });
      const more = `${told.more}${told.cut ? "+" : ""} more under Measuring`;
      write(note, told.more > 0 ? more : told.cut ? "Not every run of this range is shown: choose a shorter range." : "");
    }

    return { buildHolders, drawHolderSettings, drawHolders, showUsage, drawHolderUsage, buildEngineRuns, drawEngineRuns };
  }

  if (typeof window !== "undefined") {
    window.HostMonitorViewParts = { ...window.HostMonitorViewParts, services: servicesPart };
  }

  if (typeof module !== "undefined" && module.exports) {
    module.exports = servicesPart;
  }
})();
