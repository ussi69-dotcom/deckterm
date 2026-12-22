// The Monitor: what the cards and the server do now and did in the last
// minutes, hours and days, drawn into one container element
// (design: docs/plans/2026-12-22-host-monitor-view-design.md). It knows
// nothing of the window or sheet around it. The texts, limits and keys come
// from web/host-monitor-data.js, the charts from web/host-chart.js.
//
// While it is open and the page visible it asks for the summary every sample
// interval and for history as often as the range has new points. The server
// answers from what it recorded; nothing here causes a query of the cards.

// Wrapped so its helpers never leak into (or clash with) the other classic
// <script> globals; the public surface is the exported object below.
(function () {
  // Until the first summary says how often the server samples.
  const DEFAULT_INTERVAL_MS = 5000;
  // How long the panel a toolbar figure led to stays outlined.
  const CALLED_MS = 1600;

  const REFUSED_TEXT = "The Monitor is not available for this sign-in.";
  const OFF_TEXT = "The host monitor is off on this server.";
  const CONFIRM_TEXT =
    "This pauses GPU readings for everyone and leaves a gap in the history. The server's own figures go on.";
  const NO_ANSWER_TEXT = "The switch got no answer from the server. Try again.";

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

  // The columns of the holders' table: the part of a row and its header.
  const HOLDER_COLUMNS = [
    ["who", "Holder"],
    ["model", "Model"],
    ["cards", "Cards"],
    ["memory", "Memory"],
    ["account", "Account"],
    ["container", "Container"],
    ["running", "Running"],
    ["settings", "Settings"],
  ];

  // A summary as the server gives it once the reader has stopped: names,
  // capacities and power limits stay, and so do the server's own figures.
  // Who holds the cards is not known then; a server that never said stays so.
  function withoutReadings(summary) {
    return {
      ...summary,
      atMs: null,
      gpus: (summary.gpus || []).map((gpu) => ({ ...gpu, ...NO_FIGURES })),
      totals: { ...summary.totals, ...NO_TOTALS },
      holders: summary.holders === undefined ? undefined : null,
    };
  }

  function resolveData() {
    if (typeof window !== "undefined" && window.HostMonitorData) return window.HostMonitorData;
    return typeof require !== "undefined" ? require("./host-monitor-data") : null;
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

  //   root: an empty element that gives the view its size;
  //   fetchSummary({ signal }), fetchHistory(keys, rangeS, { signal }),
  //   postQuiet(quiet): answers as fetch() gives them;
  //   onState(line): the state line changed ({ kind, text, demo, error };
  //   kind "ended": this person or this server has no Monitor).
  function createHostMonitorView({
    root,
    fetchSummary,
    fetchHistory,
    postQuiet,
    createChart = window.HostChart.createChart,
    setTimer = (fn, ms) => setTimeout(fn, ms),
    clearTimer = (id) => clearTimeout(id),
    now = Date.now,
    isHidden = () => false,
    onState,
  }) {
    const doc = root.ownerDocument;
    const data = resolveData();
    const summaryRequest = createRequest();
    const historyRequest = createRequest();
    const quietRequest = createRequest();

    // The elements in the page; null while closed.
    let ui = null;
    // The one line that is left when there is nothing to show for good.
    let ended = null;
    let pollTimer = null;
    // The pause the waiting timer was set with.
    let pollEveryMs = null;
    let calledTimer = null;

    let summary;
    let missed;
    // Every card seen since opening, so one that disappears keeps its place:
    // index -> { gpu, atMs } of its last reading.
    let seen;
    let history;
    // What the history answers: its range (null: nothing yet) and its keys.
    let historyRangeS;
    let historyKeys;
    let historyFailed;
    let historyAskedAtMs;
    let mode;
    let rangeS;
    let highlighted;
    // The holder whose row is pointed at, by id, or null.
    let pointedHolder;
    // The step under the shared cursor, or null.
    let cursor;
    let enlarged;
    let shownState;

    function reset() {
      summary = null;
      missed = 0;
      seen = new Map();
      history = null;
      historyRangeS = null;
      historyKeys = [];
      historyFailed = false;
      historyAskedAtMs = -Infinity;
      mode = "cards";
      rangeS = data.RANGES.find((range) => range.initial).seconds;
      highlighted = null;
      pointedHolder = null;
      cursor = null;
      enlarged = null;
      shownState = "";
    }

    // ------------------------------------------------------------ requests

    const intervalMs = () => summary?.intervalMs || DEFAULT_INTERVAL_MS;
    const cards = () => [...seen.keys()].sort((a, b) => a - b);
    const keysNow = () => data.keysFor({ mode, cards: cards() });
    const refused = (answers) => answers.some(({ status }) => status === 401 || status === 403);

    async function askSummary() {
      const answers = await summaryRequest.send((signal) => [fetchSummary({ signal })]);
      if (!answers || !ui) return;
      if (refused(answers)) return finish(REFUSED_TEXT);
      const [{ ok, body }] = answers;
      if (ok && body?.enabled === false) return finish(OFF_TEXT);
      if (!ok || body?.enabled !== true) {
        missed += 1;
        drawReading();
        return;
      }
      missed = 0;
      const first = summary === null;
      const newCards = takeSummary(body);
      // The first pause was planned before the server had said its interval.
      if (intervalMs() !== pollEveryMs) arm();
      if (first || newCards) void askHistory();
    }

    // Says whether it names a card that was not known before.
    function takeSummary(next) {
      summary = next;
      const before = seen.size;
      for (const gpu of next.gpus || []) {
        const { live } = data.tiles({ gpus: [gpu] })[0];
        if (live) seen.set(gpu.index, { gpu, atMs: next.atMs });
        else seen.set(gpu.index, { gpu, atMs: seen.get(gpu.index)?.atMs ?? null });
      }
      if (next.quiet) ui.confirm.hidden = true;
      if (seen.size !== before) drawModes();
      drawReading();
      drawHistory();
      return seen.size !== before;
    }

    async function askHistory() {
      if (isHidden()) {
        historyAskedAtMs = -Infinity;
        return;
      }
      historyAskedAtMs = now();
      const askedRangeS = rangeS;
      const askedKeys = Object.values(keysNow()).flat();
      const asking = historyRequest.send((signal) =>
        data.chunk(askedKeys).map((keys) => fetchHistory(keys, askedRangeS, { signal })),
      );
      drawWaiting();
      const answers = await asking;
      if (!answers || !ui) return;
      if (refused(answers)) return finish(REFUSED_TEXT);
      historyFailed = answers.some(({ ok, body }) => !ok || !Array.isArray(body?.t));
      if (historyFailed) {
        // Asked again with the next summary, whatever the range.
        historyAskedAtMs = -Infinity;
        if (history && historyRangeS !== askedRangeS) dropHistory();
        else drawWaiting();
        return;
      }
      const newRange = historyRangeS !== null && historyRangeS !== askedRangeS;
      history = data.mergeHistories(answers.map(({ body }) => body));
      historyRangeS = askedRangeS;
      historyKeys = askedKeys;
      if (newRange) {
        startAxes();
        // Two names for one motion: a change of the name starts it again.
        ui.view.dataset.fade = ui.view.dataset.fade === "a" ? "b" : "a";
      }
      drawHistory();
    }

    // The lines of another range must not stand under the one that is chosen
    // now: empty charts over its time take their place.
    function dropHistory() {
      const nowS = now() / 1000;
      history = { t: [nowS - rangeS, nowS], stepS: 0, series: [] };
      historyRangeS = null;
      startAxes();
      drawHistory();
    }

    // Half an interval of slack: a timer that fires a little early must not
    // cost the range a whole interval.
    function historyDue() {
      const { refreshMs } = data.tierFor(rangeS, intervalMs());
      return now() - historyAskedAtMs >= refreshMs - intervalMs() / 2;
    }

    function arm() {
      if (pollTimer !== null) clearTimer(pollTimer);
      pollEveryMs = intervalMs();
      pollTimer = setTimer(tick, pollEveryMs);
    }

    function tick() {
      arm();
      if (isHidden()) return;
      if (summary) drawState();
      if (!summaryRequest.busy()) void askSummary();
      if (summary && !historyRequest.busy() && historyDue()) void askHistory();
    }

    const mayQuiet = () => Boolean(summary?.mayQuiet) && summary.provider !== "none";

    async function setQuiet(quiet) {
      if (!mayQuiet()) return;
      ui.confirm.hidden = true;
      closeMenu();
      ui.error = "";
      const asking = quietRequest.send(() => [postQuiet(quiet)]);
      drawQuiet();
      drawState();
      const answers = await asking;
      if (!answers || !ui) return;
      if (refused(answers)) return finish(REFUSED_TEXT);
      const [{ ok, body }] = answers;
      if (!ok) ui.error = body?.error || NO_ANSWER_TEXT;
      // What the server says holds, not what was asked for. A summary that was
      // asked for before the switch may still tell the old state.
      if (typeof body?.quiet === "boolean") {
        const { quietState, quietSinceMs } = body;
        summary = { ...summary, quiet: body.quiet, quietState, quietSinceMs };
        // Only a confirmed stop: any other reader may still be reading.
        if (body.quiet && quietState === "on") summary = withoutReadings(summary);
        summaryRequest.drop();
        void askSummary();
      }
      drawReading();
      // The button gave the focus away while it was disabled.
      if (!doc.activeElement || doc.activeElement === doc.body) focusQuiet();
    }

    // ------------------------------------------------------------- elements

    function element(tag, name, text = "") {
      const el = doc.createElement(tag);
      el.className = `host-monitor-${name}`;
      if (text) el.textContent = text;
      return el;
    }

    function button(name, text, onPress) {
      const el = element("button", name, text);
      el.type = "button";
      if (onPress) el.addEventListener("click", onPress);
      return el;
    }

    function option(value, text) {
      const el = element("option", "option", text);
      el.value = String(value);
      return el;
    }

    function icon(name, fallback) {
      const el = element("i", "icon", fallback);
      el.setAttribute("data-lucide", name);
      el.setAttribute("aria-hidden", "true");
      return el;
    }

    // Writing the same text again would still make the browser lay it out.
    function write(el, text) {
      if (el.textContent !== text) el.textContent = text;
    }

    function buildStatus() {
      const status = element("div", "status");
      const dot = element("span", "dot");
      dot.setAttribute("aria-hidden", "true");
      ui.stateText = element("span", "state-text");
      ui.demo = element("span", "demo", "Example data");
      ui.demo.hidden = true;
      ui.stateError = element("span", "state-error");
      ui.announcement = element("span", "announcement");
      ui.announcement.setAttribute("role", "status");
      status.append(dot, ui.stateText, ui.demo, ui.stateError, ui.announcement);
      return status;
    }

    function buildQuiet() {
      ui.quiet = element("div", "quiet");
      ui.quiet.hidden = true;
      ui.more = button("more", "", () => (ui.quiet.dataset.menu === "open" ? closeMenu() : openMenu()));
      ui.more.append(icon("ellipsis", "⋯"));
      ui.more.setAttribute("aria-label", "More");
      ui.more.setAttribute("aria-expanded", "false");
      ui.quietButton = button("quiet-button", "Pause GPU sampling", () => {
        if (summary.quiet) void setQuiet(false);
        else askBeforePause();
      });
      ui.quiet.append(ui.more, ui.quietButton);
      return ui.quiet;
    }

    function buildConfirm() {
      ui.confirm = element("div", "confirm");
      ui.confirm.hidden = true;
      ui.confirm.setAttribute("role", "group");
      ui.confirm.setAttribute("aria-label", "Pause GPU sampling?");
      ui.confirmCancel = button("confirm-cancel", "Cancel", cancelPause);
      const actions = element("div", "confirm-actions");
      actions.append(ui.confirmCancel, button("confirm-pause", "Pause sampling", () => void setQuiet(true)));
      ui.confirm.append(element("p", "confirm-text", CONFIRM_TEXT), actions);
      return ui.confirm;
    }

    function buildRanges() {
      ui.ranges = element("div", "ranges");
      ui.ranges.setAttribute("role", "radiogroup");
      ui.ranges.setAttribute("aria-label", "Time range");
      ui.rangeButtons = data.RANGES.map(({ label, seconds }, place) => {
        const el = button("range", label, () => setRange(seconds));
        el.setAttribute("role", "radio");
        el.addEventListener("keydown", (event) => {
          const step = { ArrowLeft: -1, ArrowUp: -1, ArrowRight: 1, ArrowDown: 1 }[event.key];
          if (!step) return;
          event.preventDefault();
          const next = (place + step + data.RANGES.length) % data.RANGES.length;
          setRange(data.RANGES[next].seconds);
          ui.rangeButtons[next].focus();
        });
        return el;
      });
      ui.ranges.append(...ui.rangeButtons);
      ui.rangeMenu = element("select", "range-menu");
      ui.rangeMenu.setAttribute("aria-label", "Time range");
      ui.rangeMenu.append(...data.RANGES.map(({ label, seconds }) => option(seconds, label)));
      ui.rangeMenu.addEventListener("change", () => setRange(Number(ui.rangeMenu.value)));
      return [ui.ranges, ui.rangeMenu];
    }

    function buildControls() {
      const controls = element("div", "controls");
      ui.mode = element("select", "mode");
      ui.mode.setAttribute("aria-label", "What the GPU charts show");
      ui.mode.addEventListener("change", () => {
        const { value } = ui.mode;
        setMode(/^\d+$/.test(value) ? Number(value) : value);
      });
      ui.resolution = element("span", "resolution");
      ui.time = element("span", "time", "Values now");
      controls.append(ui.mode, ...buildRanges(), ui.resolution, ui.time);
      return controls;
    }

    function buildPanel(panel) {
      const el = element("section", "panel");
      el.dataset.series = panel.series;
      el.setAttribute("role", "group");
      const header = element("div", "panel-header");
      const value = element("span", "panel-value", "n/a");
      const enlarge = button("enlarge", "", () => setEnlarged(enlarged === panel.series ? null : panel.series));
      enlarge.append(icon("maximize-2", "⤢"));
      enlarge.setAttribute("aria-label", `Enlarge ${panel.title}`);
      enlarge.title = "Enlarge";
      header.append(element("h3", "panel-title", panel.title), value, enlarge);
      const frame = element("div", "chart-frame");
      const chartBox = element("div", "chart");
      chartBox.setAttribute("aria-hidden", "true");
      const limit = element("span", "limit");
      limit.hidden = true;
      const note = element("div", "chart-note", "Loading");
      frame.append(chartBox, limit, note);
      const legend = element("div", "legend");
      el.append(header, frame, legend, element("p", "sentence", panel.sentence));
      const entry = {
        panel,
        el,
        value,
        enlarge,
        chartBox,
        limit,
        note,
        legend,
        // The legend's entries by key, and the axis' top so far.
        lines: new Map(),
        top: null,
        chart: null,
      };
      ui.panels.set(panel.series, entry);
      return el;
    }

    function buildServer() {
      ui.server = element("section", "server");
      const row = element("div", "server-row");
      row.append(element("h3", "server-title", "Server"));
      ui.serverValues = ["CPU", "Memory", "Load"].map((label) => {
        const item = element("span", "server-item");
        const value = element("span", "server-value", "n/a");
        item.append(element("span", "server-label", label), value);
        row.append(item);
        return value;
      });
      const panels = element("div", "server-panels");
      panels.append(...data.PANELS.filter(data.isServerPanel).map(buildPanel));
      ui.server.append(row, panels);
      return ui.server;
    }

    // Built like a table and told so: the layout is a grid, which would take
    // the meaning of a table away.
    function tablePart(tag, name, role) {
      const el = element(tag, name);
      el.setAttribute("role", role);
      return el;
    }

    function buildHolders() {
      ui.holders = element("section", "holders");
      ui.holders.hidden = true;
      ui.holders.setAttribute("role", "group");
      ui.holders.setAttribute("aria-label", "Who holds the cards");
      const header = element("div", "holders-header");
      ui.holdersNote = element("span", "holders-note");
      header.append(element("h3", "holders-title", "Holders"), ui.holdersNote);
      const table = tablePart("table", "holders-table", "table");
      table.setAttribute("aria-label", "Holders");
      const head = tablePart("thead", "holders-head", "rowgroup");
      const names = tablePart("tr", "holders-names", "row");
      names.append(
        ...HOLDER_COLUMNS.map(([part, label]) => {
          const cell = tablePart("th", "holder-head", "columnheader");
          cell.dataset.part = part;
          cell.textContent = label;
          return cell;
        }),
      );
      head.append(names);
      ui.holderList = tablePart("tbody", "holders-list", "rowgroup");
      table.append(head, ui.holderList);
      ui.holders.append(header, table);
      return ui.holders;
    }

    function build() {
      ui = { panels: new Map(), tiles: new Map(), rows: new Map(), error: "" };
      ui.view = element("div", "view");
      const bar = element("div", "bar");
      bar.append(buildStatus(), buildQuiet(), buildControls(), buildConfirm());
      ui.tileRow = element("div", "tiles", "Loading");
      ui.gpuPanels = element("div", "gpu-panels");
      ui.gpuPanels.append(...data.PANELS.filter((panel) => !data.isServerPanel(panel)).map(buildPanel));
      const charts = element("div", "charts");
      charts.append(ui.gpuPanels, buildServer());
      const content = element("div", "content");
      content.append(ui.tileRow, buildHolders(), charts);
      ui.view.append(bar, content);
      ui.view.addEventListener("keydown", onKeydown);
      ui.view.addEventListener("click", (event) => {
        if (!ui?.quiet.contains(event.target)) closeMenu();
      });
      root.replaceChildren(ui.view);
      for (const entry of ui.panels.values()) {
        entry.chart = createChart({
          el: entry.chartBox,
          onCursor: (_time, index) => moveCursor(entry, index),
        });
      }
      drawIcons(ui.view);
    }

    // -------------------------------------------------------------- drawing

    function drawState() {
      const line = data.stateLine(summary, { missedPolls: missed, nowMs: now() });
      const next = JSON.stringify([line, ui.error]);
      if (next === shownState) return;
      const before = ui.view.dataset.state;
      shownState = next;
      ui.view.dataset.state = line.kind;
      write(ui.stateText, line.text);
      write(ui.stateError, ui.error);
      ui.demo.hidden = !line.demo;
      // Only a change of state is worth interrupting someone who listens.
      if (before && before !== "loading" && before !== line.kind) write(ui.announcement, line.text);
      if (ui.error) write(ui.announcement, ui.error);
      onState?.({ ...line, error: ui.error });
    }

    function drawQuiet() {
      const usable = mayQuiet();
      ui.quiet.hidden = !usable;
      if (!usable) {
        ui.confirm.hidden = true;
        closeMenu();
      }
      write(ui.quietButton, summary?.quiet ? "Resume GPU sampling" : "Pause GPU sampling");
      ui.quietButton.disabled = quietRequest.busy();
    }

    // Everything the newest summary changes.
    function drawReading() {
      drawState();
      drawQuiet();
      const none = summary?.provider === "none" && seen.size === 0;
      // Its button back would go with the GPU panels.
      if (none && enlarged !== null && !data.isServerPanel(data.panelForSeries(enlarged))) {
        setEnlarged(null, { focus: false });
      }
      ui.view.dataset.cards = none ? "none" : "some";
      ui.mode.hidden = none;
      drawHolders();
      drawPlaces();
      drawTiles();
      drawMarks();
      drawValues();
    }

    // What an enlarged panel or a server without cards leaves in view.
    function drawPlaces() {
      const none = ui.view.dataset.cards === "none";
      const serverEnlarged = enlarged !== null && data.isServerPanel(data.panelForSeries(enlarged));
      ui.tileRow.hidden = none || enlarged !== null;
      ui.holders.hidden = ui.tileRow.hidden || ui.rows.size === 0;
      ui.gpuPanels.hidden = none || serverEnlarged;
      ui.server.hidden = enlarged !== null && !serverEnlarged;
      for (const [series, { el }] of ui.panels) el.hidden = enlarged !== null && enlarged !== series;
    }

    function buildTile(index) {
      const el = button("tile", "", () => setMode(mode === index ? "cards" : index));
      el.addEventListener("mouseenter", () => setHighlight(index));
      el.addEventListener("mouseleave", () => setHighlight(null));
      el.addEventListener("focus", () => setHighlight(index));
      el.addEventListener("blur", () => setHighlight(null));
      const tile = { el };
      const { mark, token } = data.cardStyle(index);
      const head = element("span", "tile-head");
      const sign = element("span", "mark", mark);
      sign.style.color = `var(${token})`;
      tile.busy = element("span", "tile-busy");
      head.append(sign, element("span", "tile-label", `GPU ${index}`), tile.busy);
      const bar = (name) => {
        const track = element("span", name);
        const fill = element("span", "fill");
        track.append(fill);
        return { track, fill };
      };
      const busyBar = bar("busy-bar");
      busyBar.fill.style.background = `var(${token})`;
      const memoryBar = bar("memory-bar");
      const row = (label, name = "tile-value") => {
        const line = element("span", "tile-row");
        const value = element("span", name);
        line.append(element("span", "tile-name", label), value);
        return { line, value };
      };
      const memory = row("Memory");
      const temperature = row("Temp");
      const power = row("Power");
      const held = row("Held by", "tile-holder");
      held.line.classList.toggle("host-monitor-tile-held", true);
      const degrees = element("span", "tile-figure");
      tile.slows = element("span", "tile-limit");
      temperature.value.append(degrees, tile.slows);
      tile.note = element("span", "tile-note");
      el.append(head, busyBar.track, memory.line, memoryBar.track, temperature.line, power.line, held.line, tile.note);
      Object.assign(tile, {
        busyFill: busyBar.fill,
        memoryFill: memoryBar.fill,
        memory: memory.value,
        temperature: degrees,
        power: power.value,
        held: held.line,
        holder: held.value,
      });
      return tile;
    }

    // What a tile says besides its figures: why they may not be the present
    // ones. With nothing to say the line names the card's model.
    function tileNote(tile, reported, line) {
      const { atMs } = seen.get(tile.index);
      const time = atMs === null ? "" : data.clockText(atMs);
      const parts = line.demo ? ["Example data"] : [];
      if (!reported) parts.push(time ? `Missing since ${time}` : "Missing");
      else if ((!tile.live || line.kind === "stale") && time) parts.push(`Last reading ${time}`);
      return parts.join(" · ");
    }

    function drawTiles() {
      const line = data.stateLine(summary, { missedPolls: missed, nowMs: now() });
      const reported = new Map((summary?.gpus || []).map((gpu) => [gpu.index, gpu]));
      const gpus = cards().map((index) => reported.get(index) ?? { ...seen.get(index).gpu, ...NO_FIGURES });
      if (gpus.length !== ui.tiles.size) {
        for (const { index } of gpus) if (!ui.tiles.has(index)) ui.tiles.set(index, buildTile(index));
        ui.tileRow.replaceChildren(...gpus.map(({ index }) => ui.tiles.get(index).el));
        ui.tileRow.dataset.count = String(gpus.length);
      } else if (gpus.length === 0) {
        write(ui.tileRow, summary ? "No card has reported yet" : line.text);
      }
      for (const tile of data.tiles({ gpus })) {
        const shown = ui.tiles.get(tile.index);
        const note = tileNote(tile, reported.has(tile.index), line);
        const holder = data.holderLine(summary?.holders, tile.index, {
          missing: !reported.has(tile.index),
          memoryUsedBytes: reported.get(tile.index)?.memoryUsedBytes,
          utilPercent: reported.get(tile.index)?.utilPercent,
        });
        write(shown.busy, tile.busy.text);
        write(shown.memory, tile.memory.text);
        write(shown.temperature, tile.temperature.text);
        write(shown.slows, tile.temperature.limit);
        write(shown.power, tile.power.text);
        shown.held.hidden = holder === null;
        write(shown.holder, holder?.text ?? "");
        shown.holder.title = holder?.title ?? "";
        write(shown.note, note || tile.name);
        shown.busyFill.style.width = `${tile.busy.share ?? 0}%`;
        shown.memoryFill.style.width = `${tile.memory.share ?? 0}%`;
        shown.el.dataset.live = String(tile.live);
        shown.el.title = tile.name;
        shown.el.setAttribute("aria-pressed", String(mode === tile.index));
        const slows = tile.temperature.limit ? ` (${tile.temperature.limit})` : "";
        shown.el.setAttribute(
          "aria-label",
          `${tile.label}: busy ${tile.busy.text}, memory ${tile.memory.text}, ` +
            `temperature ${tile.temperature.text}${slows}, power ${tile.power.text}${holder ? `, ${holder.spoken}` : ""}.${note ? ` ${note}.` : ""}`,
        );
      }
    }

    function buildHolderRow(id) {
      const el = tablePart("tr", "holder", "row");
      el.tabIndex = 0;
      const point = (next) => () => {
        pointedHolder = next;
        drawMarks();
      };
      el.addEventListener("mouseenter", point(id));
      el.addEventListener("mouseleave", point(null));
      el.addEventListener("focus", point(id));
      el.addEventListener("blur", point(null));
      const row = { el, indexes: [], cardMemory: [], shownCards: "", shownSettings: "[]" };
      for (const [part, label] of HOLDER_COLUMNS) {
        const cell = tablePart("td", `holder-${part}`, "cell");
        cell.dataset.part = part;
        // The header of the column, for the narrow window's cards.
        cell.dataset.label = label;
        row[part] = cell;
        el.append(cell);
      }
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
        row.cards.replaceChildren(
          ...held.map(({ mark, token, label }, place) => {
            const el = element("span", "holder-card");
            const sign = element("span", "mark", mark);
            sign.style.color = `var(${token})`;
            el.append(sign, element("span", "holder-card-label", label), row.cardMemory[place]);
            return el;
          }),
        );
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

    // A row stays the same element for as long as its holder lives, and only a
    // change of order moves one: a moved row would lose the keyboard's focus.
    function drawHolders() {
      const holders = summary?.holders;
      const next = data.holderRows(holders);
      const ids = new Set(next.map(({ id }) => id));
      for (const [id, { el }] of ui.rows) {
        if (ids.has(id)) continue;
        el.remove();
        ui.rows.delete(id);
        // Nothing says that the pointer left a row that is gone.
        if (pointedHolder === id) pointedHolder = null;
      }
      next.forEach((holder, place) => {
        const row = ui.rows.get(holder.id) ?? buildHolderRow(holder.id);
        ui.rows.set(holder.id, row);
        const there = ui.holderList.children[place];
        if (there !== row.el) ui.holderList.insertBefore(row.el, there ?? null);
        for (const part of ["who", "model", "memory", "container", "running"]) write(row[part], holder[part]);
        write(row.name, holder.account);
        // What a narrow column cuts.
        row.who.title = holder.who;
        row.model.title = holder.model;
        row.name.title = holder.account;
        row.own.hidden = !holder.own;
        drawHolderCards(row, holder.cards);
        drawHolderSettings(row, holder.settings);
      });
      // Old figures say so in the tiles; the list does it here.
      const old = ui.view.dataset.state === "stale" && next.length > 0;
      write(ui.holdersNote, old ? `Last read ${data.clockText(holders.atMs)}` : "");
    }

    // A card that is pointed at marks its holders' rows, and a row the tiles
    // of its cards.
    function drawMarks() {
      const pointed = ui.rows.get(pointedHolder)?.indexes ?? [];
      for (const [index, { el }] of ui.tiles) el.dataset.lit = String(pointed.includes(index));
      for (const { el, indexes } of ui.rows.values()) el.dataset.lit = String(indexes.includes(highlighted));
    }

    // The value now in every panel's header and in the server's row.
    function drawValues() {
      for (const { panel, el, value } of ui.panels.values()) {
        const text = data.valueNow(panel, summary, mode);
        write(value, text);
        el.setAttribute("aria-label", `${panel.title}, now ${text}`);
      }
      data.PANELS.filter(data.isServerPanel).forEach((panel, place) => {
        write(ui.serverValues[place], data.valueNow(panel, summary, mode));
      });
    }

    function drawModes() {
      const choices = [
        ["cards", "Cards"],
        ["summary", "Summary"],
        ...cards().map((index) => [index, `GPU ${index}`]),
      ];
      ui.mode.replaceChildren(...choices.map(([value, text]) => option(value, text)));
      ui.mode.value = String(mode);
    }

    function drawControls() {
      ui.mode.value = String(mode);
      ui.rangeMenu.value = String(rangeS);
      data.RANGES.forEach(({ seconds }, place) => {
        const chosen = seconds === rangeS;
        ui.rangeButtons[place].setAttribute("aria-checked", String(chosen));
        ui.rangeButtons[place].tabIndex = chosen ? 0 : -1;
      });
      const answered = historyRangeS === rangeS;
      const { stepS } = answered ? history : data.tierFor(rangeS, intervalMs());
      write(ui.resolution, data.resolutionText(stepS, intervalMs()));
    }

    function drawChart(entry) {
      if (!history) return;
      const keys = keysNow()[entry.panel.series];
      if (keys.length === 0) return;
      const input = data.chartInput(entry.panel, {
        keys,
        history,
        summary,
        mode,
        // Only the GPU panels have a line per card.
        highlighted: data.isServerPanel(entry.panel) ? null : highlighted,
        top: entry.top,
      });
      entry.top = input.top;
      entry.chart.setData(input);
      drawLimit(entry);
    }

    // The name of the line across the chart; says whether it is another one now.
    function drawLimit({ panel, limit }) {
      const text = data.limitsFor(panel, { summary, mode, highlighted })[0]?.label ?? "";
      if (limit.textContent === text) return false;
      write(limit, text);
      limit.hidden = text === "";
      return true;
    }

    function drawLegend(entry) {
      const keys = keysNow()[entry.panel.series];
      const items = data.legendFor(entry.panel, { keys, history, index: cursor });
      if (items.length !== entry.lines.size || items.some(({ key }) => !entry.lines.has(key))) {
        entry.lines.clear();
        entry.legend.replaceChildren(
          ...items.map(({ key, card, mark, token, label }) => {
            const el = element("span", "legend-entry");
            const sign = element("span", "mark", mark);
            sign.style.color = `var(${token})`;
            const value = element("span", "legend-value");
            const span = element("span", "legend-span");
            el.append(sign, element("span", "legend-label", label), value, span);
            if (card !== null) {
              el.addEventListener("mouseenter", () => setHighlight(card));
              el.addEventListener("mouseleave", () => setHighlight(null));
            }
            entry.lines.set(key, { value, span });
            return el;
          }),
        );
      }
      for (const { key, text, span } of items) {
        const line = entry.lines.get(key);
        write(line.value, text);
        write(line.span, span);
      }
    }

    // What a chart says in place of lines.
    function drawNote({ panel, note }) {
      const keys = keysNow()[panel.series];
      const drawn = (history?.series || []).some(
        ({ key, avg }) => keys.includes(key) && avg.some((value) => value !== null),
      );
      const answered = historyRangeS === rangeS && keys.every((key) => historyKeys.includes(key));
      let text = "";
      if (!drawn) {
        // The newest try counts: an older answer with nothing in it is no longer what is known.
        if (historyFailed && !historyRequest.busy()) text = "The history could not be read. Trying again.";
        else if (answered) text = "No data in this range";
        else text = "Loading";
      }
      write(note, text);
      note.hidden = text === "";
    }

    function drawWaiting() {
      drawControls();
      // Lines of another range stay, stepped back, until the new ones are here.
      ui.view.dataset.waiting = String(historyRangeS !== null && historyRangeS !== rangeS);
      for (const entry of ui.panels.values()) drawNote(entry);
    }

    function drawLegends() {
      for (const entry of ui.panels.values()) drawLegend(entry);
      const at = cursor === null ? null : (history?.t[cursor] ?? null);
      ui.view.dataset.cursor = String(at !== null);
      write(ui.time, at === null ? "Values now" : data.momentText(at, { stepS: history.stepS, rangeS: historyRangeS }));
    }

    function drawHistory() {
      for (const entry of ui.panels.values()) drawChart(entry);
      drawLegends();
      drawWaiting();
    }

    // The top of an automatic axis only grows, until other lines are drawn.
    // server: whether the server's panels get other lines too.
    function startAxes({ server = true } = {}) {
      cursor = null;
      for (const entry of ui.panels.values()) {
        if (server || !data.isServerPanel(entry.panel)) entry.top = null;
      }
    }

    // ------------------------------------------------------------- choosing

    function setMode(next) {
      mode = next;
      startAxes({ server: false });
      drawTiles();
      drawValues();
      drawHistory();
      void askHistory();
    }

    function setRange(seconds) {
      if (seconds === rangeS) return;
      rangeS = seconds;
      void askHistory();
    }

    function setHighlight(index) {
      if (index === highlighted) return;
      highlighted = index;
      drawMarks();
      if (!history) return;
      for (const entry of ui.panels.values()) {
        if (data.isServerPanel(entry.panel)) continue;
        // Cards with limits of their own: the highlighted one's is drawn.
        if (drawLimit(entry)) drawChart(entry);
        else entry.chart.highlight(index === null ? null : data.cardKey(entry.panel, index));
      }
    }

    function moveCursor(entry, index) {
      // The charts behind an enlarged one keep older samples, and charts that
      // were emptied have none.
      if (!ui || entry.el.hidden || historyRangeS === null || index === cursor) return;
      cursor = index;
      drawLegends();
    }

    // focus: false when nobody pressed a button, so the keyboard stays where it is.
    function setEnlarged(series, { focus = true } = {}) {
      const entry = ui.panels.get(series ?? enlarged);
      if (series !== null) ui.scrollTop = ui.view.scrollTop;
      enlarged = series;
      ui.view.dataset.enlarged = String(series !== null);
      for (const { panel, enlarge } of ui.panels.values()) {
        const large = enlarged === panel.series;
        enlarge.setAttribute("aria-label", large ? "Back to all charts" : `Enlarge ${panel.title}`);
        enlarge.title = large ? "Back to all charts (Esc)" : "Enlarge";
        const name = large ? "minimize-2" : "maximize-2";
        if (enlarge.dataset.icon !== name) {
          enlarge.dataset.icon = name;
          enlarge.replaceChildren(icon(name, large ? "⤡" : "⤢"));
          drawIcons(enlarge);
        }
      }
      drawPlaces();
      ui.view.scrollTop = series === null ? ui.scrollTop : 0;
      resize();
      if (focus) entry.enlarge.focus();
    }

    function focusSeries(series) {
      const entry = ui?.panels.get(series);
      if (!entry) return;
      if (enlarged !== null && enlarged !== series) setEnlarged(null);
      if (calledTimer !== null) clearTimer(calledTimer);
      for (const { el } of ui.panels.values()) el.classList.toggle("is-called", el === entry.el);
      entry.el.scrollIntoView({ block: "nearest" });
      calledTimer = setTimer(() => {
        calledTimer = null;
        entry.el.classList.toggle("is-called", false);
      }, CALLED_MS);
    }

    // ---------------------------------------------------- the quiet switch

    function openMenu() {
      ui.quiet.dataset.menu = "open";
      ui.more.setAttribute("aria-expanded", "true");
    }

    function closeMenu() {
      if (!ui) return;
      ui.quiet.dataset.menu = "closed";
      ui.more.setAttribute("aria-expanded", "false");
    }

    // On a narrow window the button is in the closed menu and cannot take it.
    function focusQuiet() {
      ui.quietButton.focus();
      if (doc.activeElement !== ui.quietButton) ui.more.focus();
    }

    function askBeforePause() {
      closeMenu();
      ui.confirm.hidden = false;
      ui.confirmCancel.focus();
    }

    function cancelPause() {
      ui.confirm.hidden = true;
      focusQuiet();
    }

    // Escape closes the innermost thing that is open here; with nothing open
    // it is left to the window around the view.
    function onKeydown(event) {
      if (event.key !== "Escape" || event.isComposing) return;
      if (!ui.confirm.hidden) cancelPause();
      else if (ui.quiet.dataset.menu === "open") {
        closeMenu();
        focusQuiet();
      } else if (enlarged !== null) setEnlarged(null);
      else return;
      event.preventDefault();
      event.stopPropagation();
    }

    // ------------------------------------------------------- opening, closing

    function stop() {
      if (pollTimer !== null) clearTimer(pollTimer);
      if (calledTimer !== null) clearTimer(calledTimer);
      pollTimer = null;
      pollEveryMs = null;
      calledTimer = null;
      for (const request of [summaryRequest, historyRequest, quietRequest]) request.drop();
      if (!ui) return;
      const { panels } = ui;
      ui = null;
      for (const { chart } of panels.values()) chart.destroy();
    }

    function finish(text) {
      ended = text;
      stop();
      root.replaceChildren(element("p", "ended", text));
      onState?.({ kind: "ended", text, demo: false, error: "" });
    }

    function open({ series } = {}) {
      if (ended !== null) {
        root.replaceChildren(element("p", "ended", ended));
        return;
      }
      if (!ui) {
        reset();
        build();
        drawModes();
        drawReading();
        drawWaiting();
        tick();
      }
      if (series) focusSeries(series);
    }

    // The page is seen again: asks at once for what a tick would ask for.
    function wake() {
      if (ui && !isHidden()) tick();
    }

    function close() {
      stop();
      root.replaceChildren();
    }

    function resize() {
      for (const { chart } of ui?.panels.values() || []) chart.resize();
    }

    return { open, close, resize, focusSeries, wake };
  }

  const HostMonitorView = { createHostMonitorView };

  if (typeof window !== "undefined") {
    window.HostMonitorView = HostMonitorView;
  }

  if (typeof module !== "undefined" && module.exports) {
    module.exports = HostMonitorView;
  }
})();
