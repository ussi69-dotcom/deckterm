// The Monitor's chart panels, which several tabs share: building and removing one, its
// lines, limit, legend and note, the cursor and the highlighted card over all of them,
// and the enlarged one. A part of web/host-monitor-view.js, which joins it with the others.

// Wrapped so its helpers never leak into (or clash with) the other classic
// <script> globals; the public surface is the exported function below.
(function () {
  function chartsPart(view, kit) {
    const { createChart, doc, data, historyRequest, drawIcons, element, button, icon, write } = kit;

    function startChart(entry) {
      entry.chart = createChart({
        el: entry.chartBox,
        onCursor: (_time, index) => moveCursor(entry, index),
      });
    }

    // A panel that is there only while the server has figures for it: the
    // engines', those of data.EXTRA_PANELS and who uses the server. neighbour: the
    // panel on the same tab that takes the keyboard when this one goes with it.
    function placePanel(panel, wanted, parent, neighbour = null, build = buildPanel) {
      const { series } = panel;
      const entry = view.ui.panels.get(series);
      if (wanted === Boolean(entry)) return;
      if (wanted) {
        const el = build(panel);
        parent.append(el);
        startChart(view.ui.panels.get(series));
        drawIcons(el);
        return;
      }
      leavePlace(entry.el, neighbour);
      dropPanel(entry);
      entry.el.remove();
    }

    // What an element that goes for good takes with it: the enlarged chart in it, and
    // the keyboard, which the panel of neighbour gets, or the chosen range without one.
    function leavePlace(el, neighbour = null) {
      if (view.enlarged !== null && el.contains(view.ui.panels.get(view.enlarged).el)) setEnlarged(null, { focus: false });
      if (!el.contains(doc.activeElement)) return;
      if (neighbour === null) view.focusRange();
      else view.ui.panels.get(neighbour).enlarge.focus({ preventScroll: true });
    }

    function dropPanel({ panel, chart }) {
      view.ui.panels.delete(panel.series);
      chart.destroy();
    }

    function buildPanel(panel) {
      const el = element("section", "panel");
      el.dataset.series = panel.series;
      el.setAttribute("role", "group");
      const header = element("div", "panel-header");
      const value = element("span", "panel-value", "n/a");
      const enlarge = button("enlarge", "", () => {
        view.calledSeries = null;
        setEnlarged(view.enlarged === panel.series ? null : panel.series);
      });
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
      const sentence = element("p", "sentence", panel.sentence);
      el.append(header, frame, legend, sentence);
      const entry = {
        panel,
        el,
        value,
        enlarge,
        frame,
        sentence,
        chartBox,
        limit,
        note,
        legend,
        // The legend's entries by key, and the axis' top so far.
        lines: new Map(),
        top: null,
        chart: null,
      };
      view.ui.panels.set(panel.series, entry);
      return el;
    }

    function drawChart(entry) {
      if (!view.history) return;
      const keys = view.keysNow()[entry.panel.series];
      // Without cards their panels are hidden; without engines or filesystems
      // theirs is empty.
      if (keys.length === 0 && data.isCardPanel(entry.panel)) return;
      const input = data.chartInput(entry.panel, {
        keys,
        history: view.history,
        summary: view.summary,
        runs: view.shownRuns(),
        volumes: view.volumes,
        mode: view.mode,
        // Only the cards' panels have a line per card.
        highlighted: data.isCardPanel(entry.panel) ? view.highlighted : null,
        top: entry.top,
      });
      entry.top = input.top;
      entry.chart.setData(input);
      drawLimit(entry);
    }

    // The name of the line across the chart; says whether it is another one now.
    function drawLimit({ panel, limit }) {
      const text = data.limitsFor(panel, { summary: view.summary, mode: view.mode, highlighted: view.highlighted })[0]?.label ?? "";
      if (limit.textContent === text) return false;
      write(limit, text);
      limit.hidden = text === "";
      return true;
    }

    function drawLegend(entry) {
      const keys = view.keysNow()[entry.panel.series];
      const items = data.legendFor(entry.panel, {
        keys,
        history: view.history,
        index: view.cursor,
        summary: view.summary,
        runs: view.shownRuns(),
        volumes: view.volumes,
      });
      // An engine's line takes its name and its look from who is on its port.
      const looks = ({ label, title, token, sample }) => JSON.stringify([label, title, token, sample]);
      const same = (item) => entry.lines.get(item.key)?.looks === looks(item);
      if (items.length !== entry.lines.size || !items.every(same)) {
        entry.lines.clear();
        entry.legend.replaceChildren(
          ...items.map((item) => {
            const { key, card, mark, token, label, title, sample } = item;
            const el = element("span", "legend-entry");
            const signs = [];
            if (mark) signs.push(element("span", "mark", mark));
            if (sample) {
              signs.push(element("span", "legend-sample"));
              signs.at(-1).style.background = sample;
            }
            for (const sign of signs) sign.style.color = `var(${token})`;
            const name = element("span", "legend-label", label);
            name.title = title;
            const value = element("span", "legend-value");
            const span = element("span", "legend-span");
            const detail = element("span", "legend-detail");
            el.append(...signs, name, value, span, detail);
            if (card !== null) {
              el.addEventListener("mouseenter", () => setHighlight(card));
              el.addEventListener("mouseleave", () => setHighlight(null));
            }
            entry.lines.set(key, { looks: looks(item), value, span, detail });
            return el;
          }),
        );
      }
      for (const { key, text, span, detail } of items) {
        const line = entry.lines.get(key);
        write(line.value, text);
        write(line.span, span);
        write(line.detail, detail);
        line.detail.hidden = detail === "";
      }
    }

    // What a chart says in place of lines.
    function drawNote({ panel, note }) {
      const keys = view.keysNow()[panel.series];
      const drawn = (view.history?.series || []).some(
        ({ key, avg }) => keys.includes(key) && avg.some((value) => value !== null),
      );
      // Which engines ran in the range is known by its runs.
      const named = panel !== data.ENGINE_PANEL || view.noRuns || view.runsRangeS === view.rangeS;
      const text = drawn ? "" : missingText(named && isAnswered(keys), panel.nothing);
      write(note, text);
      note.hidden = text === "";
    }

    // Is the history that is here the one of these keys and the chosen range?
    const isAnswered = (keys) => view.historyRangeS === view.rangeS && keys.every((key) => view.historyKeys.includes(key));

    // Why there is no figure of the history.
    function missingText(answered, nothing = "No data in this range") {
      // The newest try counts: an older answer with nothing in it is no longer what is known.
      if (view.historyFailed && !historyRequest.busy()) return "The history could not be read. Trying again.";
      return answered ? nothing : "Loading";
    }

    function drawWaiting() {
      view.drawControls();
      // Lines of another range stay, stepped back, until the new ones are here.
      if (view.asks().history) view.ui.view.dataset.waiting = String(view.historyRangeS !== null && view.historyRangeS !== view.rangeS);
      for (const entry of view.panelsHere()) drawNote(entry);
      view.drawEnergy();
      view.drawRuns();
    }

    function drawLegends() {
      for (const entry of view.panelsHere()) drawLegend(entry);
      const at = view.cursor === null ? null : (view.history?.t[view.cursor] ?? null);
      view.ui.view.dataset.cursor = String(at !== null);
      write(view.ui.time, at === null ? "Values now" : data.momentText(at, { stepS: view.history.stepS, rangeS: view.historyRangeS }));
      view.drawRunCursor();
    }

    // The charts of the other tabs are drawn when their tab is shown.
    function drawHistory() {
      for (const entry of view.panelsHere()) drawChart(entry);
      drawLegends();
      drawWaiting();
    }

    // The top of an automatic axis only grows, until other lines are drawn.
    // server: whether all panels get other lines, or only the cards'.
    function startAxes({ server = true } = {}) {
      view.cursor = null;
      for (const entry of view.ui.panels.values()) {
        if (server || data.isCardPanel(entry.panel)) entry.top = null;
      }
    }

    function setHighlight(index) {
      if (index === view.highlighted) return;
      view.highlighted = index;
      view.drawMarks();
      if (!view.history) return;
      for (const entry of view.ui.panels.values()) {
        if (!data.isCardPanel(entry.panel)) continue;
        // Cards with limits of their own: the highlighted one's is drawn.
        if (drawLimit(entry)) drawChart(entry);
        else entry.chart.highlight(index === null ? null : data.cardKey(entry.panel, index));
      }
    }

    function moveCursor(entry, index) {
      // The charts behind an enlarged one keep older samples, and charts that
      // were emptied have none.
      if (!view.ui || !view.isHere(entry.panel.series) || entry.el.hidden || view.historyRangeS === null || index === view.cursor) return;
      view.cursor = index;
      drawLegends();
    }

    // focus: false when nobody pressed a button, so the keyboard stays where it is.
    function setEnlarged(series, { focus = true } = {}) {
      const entry = view.ui.panels.get(series ?? view.enlarged);
      if (series !== null) view.ui.scrollTop = view.ui.view.scrollTop;
      view.enlarged = series;
      view.ui.view.dataset.enlarged = String(series !== null);
      for (const { panel, enlarge } of view.ui.panels.values()) {
        const large = view.enlarged === panel.series;
        enlarge.setAttribute("aria-label", large ? "Back to all charts" : `Enlarge ${panel.title}`);
        enlarge.title = large ? "Back to all charts (Esc)" : "Enlarge";
        const name = large ? "minimize-2" : "maximize-2";
        if (enlarge.dataset.icon !== name) {
          enlarge.dataset.icon = name;
          enlarge.replaceChildren(icon(name, large ? "⤡" : "⤢"));
          drawIcons(enlarge);
        }
      }
      view.drawPlaces();
      view.drawLook();
      view.drawEvents();
      if (view.energyDue()) void view.askEnergy();
      view.ui.view.scrollTop = series === null ? view.ui.scrollTop : 0;
      view.resize();
      if (focus) entry.enlarge.focus();
    }

    return {
      startChart, placePanel, leavePlace, dropPanel, buildPanel, isAnswered, drawWaiting, drawHistory,
      startAxes, setHighlight, setEnlarged,
    };
  }

  if (typeof window !== "undefined") {
    window.HostMonitorViewParts = { ...window.HostMonitorViewParts, charts: chartsPart };
  }

  if (typeof module !== "undefined" && module.exports) {
    module.exports = chartsPart;
  }
})();
