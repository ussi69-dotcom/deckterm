// The Monitor's six tabs and its line on top (design:
// docs/plans/2026-12-24-host-monitor-tabs-design.md) as data: which tabs there are, on
// which one a part lives, what each asks the server for, and the words of the line.
// Pure; web/host-monitor-view.js draws it. The answers it reads are those of
// web/host-monitor-data.js, whose rules and texts it uses.

// Wrapped so its helpers never leak into (or clash with) the other classic
// <script> globals; the public surface is the exported object below.
(function () {
  function resolveData() {
    if (typeof window !== "undefined" && window.HostMonitorData) return window.HostMonitorData;
    return typeof require !== "undefined" ? require("./host-monitor-data") : null;
  }

  const data = resolveData();

  const TABS = [
    { id: "overview", label: "Overview" },
    { id: "measuring", label: "Measuring" },
    { id: "services", label: "Services" },
    { id: "cards", label: "Cards" },
    { id: "server", label: "Server" },
    { id: "events", label: "Events" },
  ];

  const cardsOf = (summary) => (Array.isArray(summary?.gpus) ? summary.gpus : []);

  // The ids that are offered. tellsRuns: whether this server answers for its runs.
  // Before the first summary nothing is known, so every tab is offered.
  function tabsFor(summary, { tellsRuns = false } = {}) {
    const offered = {
      measuring: () => tellsRuns,
      services: () => [summary.holders, summary.engines, summary.services].some((told) => told !== undefined),
      cards: () => cardsOf(summary).length > 0 || summary.provider !== "none",
    };
    return TABS.map(({ id }) => id).filter((id) => !summary || (offered[id]?.() ?? true));
  }

  // The parts that are none of the cards' and the server's panels, and the panels that
  // stand on another tab than their series says.
  const TAB_OF_PART = new Map([
    [data.CARDS_PLACE, "cards"],
    [data.HOLDERS_PLACE, "services"],
    [data.SERVICES_PLACE, "services"],
    [data.HEALTH_SERIES, "server"],
    [data.ENGINE_PANEL.series, "overview"],
    [data.TOTAL_POWER_PANEL.series, "overview"],
    [data.ENERGY_PANEL.series, "server"],
  ]);

  // place: a panel's series or one of the data module's places; null: it is neither.
  function tabOf(place) {
    if (TAB_OF_PART.has(place)) return TAB_OF_PART.get(place);
    const panel = data.panelForSeries(place);
    if (!panel) return null;
    return data.isCardPanel(panel) ? "cards" : "server";
  }

  // Beside the summary, which every tab asks for.
  const ASKS = new Map([
    ["overview", ["history", "runs"]],
    ["measuring", ["runs"]],
    ["services", ["runs", "services"]],
    ["cards", ["history", "runs"]],
    ["server", ["history", "runs", "energy"]],
    ["events", ["events"]],
  ]);

  function asksOf(tab) {
    const asks = (what) => (ASKS.get(tab) ?? []).includes(what);
    return { history: asks("history"), runs: asks("runs"), events: asks("events"), energy: asks("energy"), services: asks("services") };
  }

  // The tabs that have ways to a detail of each kind, by which it stays open beside the
  // content when the tab changes (web/host-monitor-view.js).
  const DETAIL_TABS = new Map([
    ["run", ["overview", "measuring", "services", "cards"]],
    ["card", ["overview", "measuring", "services", "cards"]],
    ["service", ["services"]],
  ]);
  const keepsDetail = (tab, kind) => (DETAIL_TABS.get(kind) ?? []).includes(tab);

  // What the tile of a card in the reading says of who holds it (holderLine).
  function cardLine(summary, { index, memoryUsedBytes, utilPercent, powerW }, { missedPolls = 0 } = {}) {
    const unheld = data.unheldState(summary, index, { missedPolls });
    return data.holderLine(summary.holders, index, { memoryUsedBytes, utilPercent, powerW, unheld });
  }

  // The states in which what was read last is not the present (stateLine).
  const OLD_STATES = ["stale", "paused"];

  // Is it known now who holds the cards? Not without a list, and not while what was read
  // last is not the present: an empty list says "nobody" only when it is of now.
  function knowsHolders(summary, { missedPolls = 0 } = {}) {
    if (!summary || summary.holders === null) return false;
    return !OLD_STATES.includes(data.stateLine(summary, { missedPolls }).kind);
  }

  // Who has the cards, and the tab that has more of it; null: there is nothing to say it
  // of, or the server does not tell. A card counts as held when a listed holder has it.
  function cardsPart(summary, { missedPolls = 0 } = {}) {
    const gpus = cardsOf(summary);
    if (gpus.length === 0 || summary.holders === undefined) return null;
    if (!knowsHolders(summary, { missedPolls })) {
      return { text: "Who has the cards is not known", title: "", tab: "services" };
    }
    // In the order of their first card, whatever the order of the answer.
    const holders = data.holderRows(summary.holders).map(({ id, cards }) => {
      const holder = summary.holders.list.find((each) => each.id === id);
      const indexes = cards.map(({ index }) => index);
      const where = cards.length > 0 ? ` on ${cards.map(({ label }) => label).join(", ")}` : "";
      return {
        short: data.holderText(holder, { short: true }),
        full: `${data.holderText(holder)}${where}`,
        held: gpus.filter(({ index }) => indexes.includes(index)).map(({ index }) => index),
      };
    });
    const title = holders.map(({ full }) => full).join("; ");
    const held = new Set(holders.flatMap((holder) => holder.held));
    // Not free by its own figures, or by what the server still says of it.
    const unlisted = gpus.filter((gpu) => !held.has(gpu.index) && cardLine(summary, gpu, { missedPolls }).text !== "Free").length;
    if (held.size === 0) {
      const text = unlisted === 0 ? "Cards free" : `${unlisted} of ${gpus.length} cards in use, no process listed`;
      return { text, title, tab: "cards" };
    }
    const most = holders.reduce((first, holder) => (holder.held.length > first.held.length ? holder : first));
    const more = holders.length > 1 ? ` +${holders.length - 1}` : "";
    const rest = unlisted > 0 ? ` · ${unlisted} with no process listed` : "";
    return { text: `${held.size} of ${gpus.length} cards held: ${most.short}${more}${rest}`, title, tab: "services" };
  }

  // The first thing that needs a look, the place it leads to, and how many more there
  // are; clear: nothing does. null: it is not known (watchLine).
  function lookPart(summary, { missedPolls = 0 } = {}) {
    const line = data.watchLine(summary, { missedPolls });
    if (!line) return null;
    const [first, ...others] = line.items;
    if (!first) return { clear: true, text: line.text, panel: null, more: 0 };
    return { clear: false, text: first.text, panel: first.panel ?? null, more: others.length };
  }

  const HostMonitorTabs = { TABS, asksOf, cardLine, cardsPart, keepsDetail, knowsHolders, lookPart, tabOf, tabsFor };

  if (typeof window !== "undefined") {
    window.HostMonitorTabs = HostMonitorTabs;
  }

  if (typeof module !== "undefined" && module.exports) {
    module.exports = HostMonitorTabs;
  }
})();
