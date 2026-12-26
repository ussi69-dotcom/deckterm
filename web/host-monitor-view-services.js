// The Monitor's tab Services: who holds the cards, a row per holder with its settings,
// its engine and what its cards did so far. Its name leads to its run, its cards to theirs.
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
      Object.assign(row, { key: id, open: null, told: "", indexes: [], cardMemory: [], shownCards: "", shownSettings: "[]" });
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

    // Cards and settings get new elements only when they are other ones.
    function drawHolderCards(row, held) {
      const indexes = held.map(({ index }) => index);
      if (indexes.join() !== row.shownCards) {
        row.shownCards = indexes.join();
        row.indexes = indexes;
        row.cardMemory = held.map(() => element("span", "holder-card-memory"));
        const focused = row.cards.contains(doc.activeElement);
        row.cards.replaceChildren(
          ...held.map((card, place) => {
            const { index } = card;
            const el = button("holder-open", "", () => view.openDetail({ kind: "card", index }, el));
            el.dataset.opens = `holder ${row.key} card ${index}`;
            el.title = `Details of ${card.label}`;
            const name = cardName("holder-card", card);
            name.append(row.cardMemory[place]);
            el.append(name);
            return el;
          }),
        );
        if (focused) row.el.focus({ preventScroll: true });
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

    return { buildHolders, drawHolderSettings, drawHolders, showUsage, drawHolderUsage };
  }

  if (typeof window !== "undefined") {
    window.HostMonitorViewParts = { ...window.HostMonitorViewParts, services: servicesPart };
  }

  if (typeof module !== "undefined" && module.exports) {
    module.exports = servicesPart;
  }
})();
