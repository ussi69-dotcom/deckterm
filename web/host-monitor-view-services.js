// The Monitor's part "Processes on the cards" on Server: a row per holder with its cards, its
// settings, its engine and what its cards did so far. Its name leads to its run, its cards to
// theirs. What each card does now stands on Overview, over which the same holders have their
// heads. A holder that belongs to a service of the host (host-monitor-view-production.js) has
// the name of that here too.
// A part of web/host-monitor-view.js, which joins it with the others.

// Wrapped so its helpers never leak into (or clash with) the other classic
// <script> globals; the public surface is the exported function below.
(function () {
  const TITLE = "Processes on the cards";
  // The columns of the holders' table: the part of a row and its header.
  const HOLDER_COLUMNS = [
    ["who", "Process"],
    ["model", "Model"],
    ["cards", "Cards"],
    ["memory", "Memory"],
    ["account", "Account"],
    ["container", "Container"],
    ["running", "Running"],
    ["busy", "Busy"],
    ["energy", "Energy used"],
    ["settings", "Settings"],
    // A line under the row, only for a holder whose engine is read.
    ["engine", "Engine"],
  ];

  function servicesPart(view, kit) {
    const {
      doc, data, tabs, USAGE_PARTS, element, button, cardName, arrange, write, buildSection, buildTable,
      buildRow,
    } = kit;

    function buildHolders() {
      const { el, header } = buildSection("holders", TITLE, TITLE);
      el.tabIndex = -1;
      view.ui.holdersNote = element("span", "holders-note");
      header.append(view.ui.holdersNote);
      const { table, list, heads } = buildTable("holders", "holder-head", TITLE, HOLDER_COLUMNS);
      // Why there is no row.
      const none = element("p", "holders-none");
      Object.assign(view.ui, { holders: el, holdersNone: none, holderTable: table, holderList: list, holderHeads: heads });
      el.append(none, table);
      return el;
    }

    function buildHolderRow(id) {
      const row = buildRow("holder", "holder", HOLDER_COLUMNS, { focusable: false });
      // It takes the keyboard from a head on Overview that leads here (openHolder).
      row.el.tabIndex = -1;
      Object.assign(row, { key: id, open: null, told: "", takesKeyboard: true, shownCards: "", shownSettings: "[]" });
      row.name = element("span", "holder-name");
      row.own = element("span", "holder-own", "you");
      row.own.title = "The account DeckTerm runs as";
      row.account.append(row.name, row.own);
      return row;
    }

    // The cards it has, each a way to its detail, and of how many. They get new elements only
    // when they are other ones.
    function drawHolderCards(row, held) {
      const all = new Set([...view.cards(), ...held.map(({ index }) => index)]).size;
      const next = [...held.map(({ index }) => index), all].join();
      // What this holder has on each of them: another one can have memory there too.
      row.memory.title = held.map(({ label, memory }) => `${label}: ${memory}`).join(", ");
      if (next === row.shownCards) return;
      row.shownCards = next;
      const focused = row.cards.contains(doc.activeElement);
      const links = held.map((card) => {
        const { index, label } = card;
        const el = button("holder-open", "", () => view.openDetail({ kind: "card", index }, el));
        el.dataset.opens = `holder ${row.key} card ${index}`;
        view.leadTo(el, { kind: "card", index });
        el.title = `Details of ${label}`;
        el.append(cardName("holder-card", card));
        return el;
      });
      row.cards.replaceChildren(...links, element("span", "holder-count", `${held.length} of ${all}`));
      if (focused) row.el.focus({ preventScroll: true });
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

    // Why no process is listed: "" while there are some.
    function noneText(rows) {
      if (rows.length > 0) return "";
      if (view.summary?.provider === "none") return "This server has no cards, so nothing holds one.";
      return tabs.knowsHolders(view.summary, { missedPolls: view.missed }) ? "No process is listed on the cards" : "Which processes are on the cards is not known now";
    }

    function drawHolders() {
      const holders = view.summary?.holders;
      const next = data.holderRows(holders, view.definedServices());
      const none = noneText(next);
      write(view.ui.holdersNone, none);
      view.ui.holdersNone.hidden = none === "";
      // The table goes with its last row, which may have the keyboard.
      if (none !== "" && view.ui.holderTable.contains(doc.activeElement)) view.ui.holders.focus({ preventScroll: true });
      view.ui.holderTable.hidden = none !== "";
      const rows = arrange(view.ui.holderList, view.ui.rows, next.map(({ id }) => id), buildHolderRow);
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
        drawHolderCards(row, holder.cards);
        drawHolderSettings(row, holder.settings);
        const line = data.engineLine(view.summary.engines, holder.id);
        row.engine.hidden = line === null;
        write(row.engine, line?.text ?? "");
        row.engine.title = line?.title ?? "";
      });
      view.ui.holderHeads.engine.hidden = rows.every(({ engine }) => engine.hidden);
      drawHolderUsage();
      // Old figures say so on Overview's cards; the list does it here.
      const old = view.ui.view.dataset.state === "stale" && next.length > 0;
      write(view.ui.holdersNote, old ? `Last read ${data.clockText(holders.atMs)}` : "");
    }

    // From a head on Overview whose run is not known to the holder's row, or to the part when
    // that is gone.
    function openHolder(id) {
      view.openPlace(data.HOLDERS_PLACE);
      const row = view.ui.rows.get(id);
      if (!row || !view.isHere(data.HOLDERS_PLACE)) return;
      row.el.scrollIntoView({ block: "nearest" });
      row.el.focus({ preventScroll: true });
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

    return { buildHolders, openHolder, drawHolderSettings, drawHolders, showUsage, drawHolderUsage };
  }

  if (typeof window !== "undefined") {
    window.HostMonitorViewParts = { ...window.HostMonitorViewParts, services: servicesPart };
  }

  if (typeof module !== "undefined" && module.exports) {
    module.exports = servicesPart;
  }
})();
