// The Monitor's tab Server: the server's own values and panels, its health, who uses it,
// and the energy of the range with its bars. The processes on the cards stand between the last
// two (host-monitor-view-services.js).
// A part of web/host-monitor-view.js, which joins it with the others.

// Wrapped so its helpers never leak into (or clash with) the other classic
// <script> globals; the public surface is the exported function below.
(function () {
  const ENERGY_FAILED_TEXT = "The energy could not be read. Trying again.";

  // The columns of each table: the part of a row and its header.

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

  // The states of a kind that this server does not read, whoever pauses.
  const NEVER_READ = ["off", "not-there"];

  // What takes the place of the health and of who uses the server while the pause file holds,
  // as both are gone then. held: the clauses of data.heldWords(), null without such a pause;
  // reads: the answer about what the Monitor reads. Without one it is not known which of the
  // two this server has at all, so none is named and nothing is said to come back.
  function unreadText(held, reads) {
    if (held === null) return "";
    if (!reads) return `The server is not read ${held.during}.`;
    const isRead = (kind) => !NEVER_READ.includes(reads.reads.find((read) => read.kind === kind)?.state);
    const [health, groups] = [isRead("health"), isRead("groups")];
    const parts = "Temperatures, software arrays, memory errors and pressure";
    const back = "They and their charts come back after it.";
    if (health && groups) return `${parts}, and who uses the server, are not read ${held.during}. ${back}`;
    if (health) return `${parts} are not read ${held.during}. ${back}`;
    return groups ? `Who uses the server is not read ${held.during}. It and its chart come back after it.` : "";
  }

  function serverPart(view, kit) {
    const {
      doc, data, WARNING_SIGN, drawIcons, element, arrange, write, buildRadios, markRadio, buildTable,
      buildRow,
    } = kit;

    // How the server itself is, there only while it says so: behind the disks and the
    // network, before who uses it.
    function placeHealth(wanted) {
      if (wanted === (view.ui.health !== null)) return;
      const entries = () => data.HEALTH_PANELS.map(({ series }) => view.ui.panels.get(series));
      if (wanted) {
        view.ui.health = buildHealth();
        view.ui.server.insertBefore(view.ui.health.el, view.ui.panels.get(view.groupsPanel().series)?.el ?? null);
        entries().forEach(view.startChart);
        drawIcons(view.ui.health.el);
        return;
      }
      const { el } = view.ui.health;
      view.leavePlace(el, "host.load");
      entries().forEach(view.dropPanel);
      el.remove();
      view.ui.health = null;
    }

    // The energy of the range: a total, a row of bars that is one stop for the
    // keyboard, and every card, or the one that the menu in its head chooses. It has no chart,
    // so it is none of ui.panels, and nothing in it would gain from the whole area.
    function buildEnergy() {
      const { series, title, sentence, apart: apartText } = data.ENERGY_PANEL;
      const el = element("section", "panel");
      el.dataset.series = series;
      el.setAttribute("role", "group");
      // It takes the focus when the bar that had it goes (drawEnergy).
      el.tabIndex = -1;
      const header = element("div", "panel-header");
      const value = element("span", "panel-value", "n/a");
      const menu = view.buildCardsMenu("energy-cards");
      header.append(element("h3", "panel-title", title), menu.el, value);
      const row = element("div", "energy-row");
      row.hidden = true;
      row.setAttribute("role", "group");
      row.addEventListener("keydown", onEnergyKey);
      const note = element("p", "energy-note", "Loading");
      const legend = element("div", "legend");
      const apart = element("p", "energy-apart", apartText);
      apart.hidden = true;
      // What of the filter does not hold here (drawFilters).
      const narrowed = element("p", "energy-narrowed");
      narrowed.hidden = true;
      el.append(header, narrowed, row, note, legend, apart, element("p", "sentence", sentence));
      view.ui.energy = {
        el, value, row, note, legend, apart, narrowed,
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
      const el = view.buildPanel(panel);
      const { frame, sentence } = view.ui.panels.get(panel.series);
      const names = Object.keys(data.GROUP_PANELS);
      const choices = names.map((name) => ({ label: data.GROUP_PANELS[name].choice, choose: () => setGroupChoice(name) }));
      const radios = buildRadios("groups-choices", "groups-choice", "What the chart and the table show", choices);
      const { table, list, heads } = buildTable("groups", "group-head", panel.title, GROUP_COLUMNS);
      heads.tasks.title = TASKS_TITLE;
      view.ui.groups = { table, list, rows: new Map(), names, buttons: radios.buttons };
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
      charts.append(...data.HEALTH_PANELS.map((panel) => view.buildPanel(panel)));
      el.append(title, factList, table, charts);
      return { el, title, factList, table, list, facts: new Map(), rows: new Map() };
    }

    function buildServer() {
      view.ui.server = element("section", "server");
      const row = element("div", "server-row");
      row.append(element("h3", "server-title", "Server"));
      view.ui.serverValues = ["CPU", "Memory", "Load"].map((label) => {
        const item = element("span", "server-item");
        const value = element("span", "server-value", "n/a");
        item.append(element("span", "server-label", label), value);
        row.append(item);
        return value;
      });
      view.ui.serverPanels = element("div", "server-panels");
      view.ui.serverPanels.append(...data.PANELS.filter(data.isServerPanel).map(view.buildPanel));
      view.ui.extraPanels = element("div", "extra-panels");
      // That a chosen model does not narrow them (drawFilters).
      view.ui.serverNote = element("p", "server-note");
      view.ui.serverNote.hidden = true;
      view.ui.server.append(row, view.ui.serverNote, view.ui.serverPanels, view.ui.extraPanels);
      // In the page only while it says something (drawUnread).
      view.ui.unread = element("p", "unread host-monitor-sentence");
      return view.ui.server;
    }

    // Stands where the health and who uses the server were, below all charts.
    function drawUnread() {
      const { server, unread } = view.ui;
      const text = view.enlarged === null ? unreadText(data.heldWords(view.summary), view.readsKnown) : "";
      write(unread, text);
      const isThere = server.contains(unread);
      if (text !== "" && !isThere) server.append(unread);
      else if (text === "" && isThere) unread.remove();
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
      const entry = view.ui.panels.get(view.groupsPanel().series);
      if (!entry) return;
      write(entry.sentence, data.groupsSentence(view.summary));
      const { table, list, rows: shown, names, buttons } = view.ui.groups;
      table.dataset.choice = view.groupChoice;
      names.forEach((name, place) => markRadio(buttons[place], name === view.groupChoice));
      const next = data.groupRows(view.summary, view.groupChoice);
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
        const cell = row[view.groupChoice];
        if (!cell.contains(row.bar)) cell.append(row.bar);
        row.bar.hidden = share === null && view.groupChoice === "memory";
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
      if (!view.ui.health) return;
      const { factList, facts, list, rows } = view.ui.health;
      const told = data.healthFacts(view.summary);
      const lines = arrange(factList, facts, told.map(({ key }) => key), buildFact);
      told.forEach(({ text, look }, place) => {
        const line = lines[place];
        line.el.dataset.look = String(look);
        write(line.mark, look ? WARNING_SIGN : "");
        write(line.text, text);
      });
      const next = data.sensorRows(view.summary);
      const shown = arrange(list, rows, next.map(({ id }) => id), () => buildRow("sensor", "sensor", SENSOR_COLUMNS, { focusable: false }));
      next.forEach((sensor, place) => {
        const row = shown[place];
        row.el.dataset.near = String(sensor.near);
        for (const part of ["name", "now", "limit", "room"]) write(row[part], sensor[part]);
      });
    }

    function drawEnergy() {
      const { energy } = view.ui;
      const { el, value, row, legend, apart, bars, cards: lines, texts } = energy;
      const shown = view.energyShown;
      const text = shown?.value ?? "n/a";
      write(value, text);
      el.setAttribute("aria-label", `${data.ENERGY_PANEL.title}: ${text}`);
      energy.words = [view.energyFailed ? ENERGY_FAILED_TEXT : "", shown?.note].filter(Boolean).join(" ") || "Loading";
      // Those of another range stand back until the new ones are here.
      el.dataset.waiting = String(shown !== null && view.energyRangeS !== view.rangeS);

      const focused = row.contains(doc.activeElement);
      const next = shown?.known ? shown.bars : [];
      row.hidden = next.length === 0;
      row.setAttribute("aria-label", `Energy per ${data.barSpan(view.energyRangeS) ?? "hour"}`);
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

      const list = (shown?.cards ?? []).filter(({ index }) => typeof view.mode !== "number" || index === view.mode);
      const cells = arrange(legend, lines, list.map(({ index }) => index), (index) => {
        const { mark, token, label } = list.find((card) => card.index === index);
        const entry = element("span", "legend-entry");
        const sign = element("span", "mark", mark);
        sign.style.color = `var(${token})`;
        const amount = element("span", "legend-value");
        entry.append(sign, element("span", "legend-label", label), amount);
        entry.addEventListener("mouseenter", () => view.setHighlight(index));
        entry.addEventListener("mouseleave", () => view.setHighlight(null));
        return { el: entry, amount };
      });
      list.forEach(({ text: told, title }, place) => {
        write(cells[place].amount, told);
        cells[place].el.title = title;
      });
      // Said of all cards together, so only beside all of them.
      apart.hidden = list.length === 0 || typeof view.mode === "number" || !shown.apart;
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
      on("mouseenter", () => (view.ui.energy.hovered = key));
      on("mouseleave", () => (view.ui.energy.hovered = null));
      on("blur", () => (view.ui.energy.focused = null));
      on("focus", () => {
        view.ui.energy.focused = key;
        view.ui.energy.stop = key;
        drawEnergyStop();
      });
      return { el, fill, gap, label };
    }

    function drawEnergyStop() {
      for (const [key, { el }] of view.ui.energy.bars) el.tabIndex = key === view.ui.energy.stop ? 0 : -1;
    }

    // The bar that is pointed at in words: a title shows neither to the keyboard
    // nor to a finger.
    function drawEnergyNote() {
      const { note, texts, hovered, focused, words } = view.ui.energy;
      write(note, texts.get(hovered ?? focused) ?? words);
    }

    function onEnergyKey(event) {
      if (event.altKey || event.ctrlKey || event.metaKey || event.shiftKey) return;
      const { bars, stop } = view.ui.energy;
      const list = [...view.ui.energy.texts.keys()];
      const place = list.indexOf(stop);
      const target = { ArrowLeft: place - 1, ArrowRight: place + 1, Home: 0, End: list.length - 1 }[event.key];
      if (target === undefined) return;
      event.preventDefault();
      bars.get(list[target])?.el.focus();
    }

    // The chart, the table and the value of who uses the server change together.
    function setGroupChoice(name) {
      if (name === view.groupChoice) return;
      view.groupChoice = name;
      const entry = view.ui.panels.get(view.groupsPanel().series);
      entry.panel = view.groupsPanel();
      entry.top = null;
      drawGroups();
      view.drawValues();
      view.drawHistory();
      void view.askHistory();
    }

    return {
      placeHealth, buildEnergy, buildGroups, buildServer, drawUnread, drawGroups, drawHealth, drawEnergy,
      drawEnergyNote,
    };
  }

  if (typeof window !== "undefined") {
    window.HostMonitorViewParts = { ...window.HostMonitorViewParts, server: serverPart };
  }

  if (typeof module !== "undefined" && module.exports) {
    module.exports = serverPart;
  }
})();
