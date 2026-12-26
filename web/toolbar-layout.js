// Toolbar decisions that do not need a DOM: the desktop width budget that
// picks the toolbar density tier, which load and GPU figures have room, the
// connection dot state, and the saved workspace-tab order.
// TerminalManager in app.js measures the elements and applies the result.

// Wrapped so its helpers never leak into (or clash with) the other classic
// <script> globals; the public surface is the exported object below.
(function () {
  // Roomiest first. The same tiers drive .desktop-primary-actions[data-density]
  // and .toolbar[data-tab-density] (IDE button, server-load chips, tab labels).
  const TOOLBAR_DENSITY_TIERS = ["normal", "compact", "tight", "icon-only"];

  const TAB_GAP = 4;
  const COMFORTABLE_TAB_WIDTH = 144;
  // Mirrors getDesktopTabLayout(): wrapThresholdWidth / minTabWidth.
  const SINGLE_ROW_MIN_TAB_WIDTH = 118;
  const WRAPPED_MIN_TAB_WIDTH = 96;
  // The min-width of .tabs in styles.css.
  const MIN_TAB_STRIP_WIDTH = 140;

  function widthForColumns(columns, tabWidth, gap = TAB_GAP) {
    return columns * tabWidth + Math.max(0, columns - 1) * gap;
  }

  // Width the tab strip should keep before the toolbar spends space on
  // fuller action labels. Four tabs stay comfortable (144px). Five must fit
  // one row at the wrap threshold, so the density tier gives way before the
  // fifth tab wraps. From six on the strip wraps anyway; reserve what the
  // two-row layout needs at its 96px minimum.
  function getDesktopTabReserveWidth(tabCount) {
    const count = Math.max(0, Math.trunc(Number(tabCount) || 0));
    if (!count) return 0;
    const comfortable = widthForColumns(
      Math.min(count, 4),
      COMFORTABLE_TAB_WIDTH,
    );
    if (count <= 4) return comfortable;
    if (count === 5) {
      return Math.max(
        comfortable,
        widthForColumns(5, SINGLE_ROW_MIN_TAB_WIDTH),
      );
    }
    return Math.max(
      widthForColumns(5, SINGLE_ROW_MIN_TAB_WIDTH),
      widthForColumns(Math.ceil(count / 2), WRAPPED_MIN_TAB_WIDTH),
    );
  }

  // Sum the per-tier widths of every toolbar group that shrinks with the
  // density tier (primary actions, IDE toggle, server-load chips).
  function sumTierWidths(groups) {
    const total = {};
    for (const tier of TOOLBAR_DENSITY_TIERS) total[tier] = 0;
    for (const group of Array.isArray(groups) ? groups : []) {
      if (!group || typeof group !== "object") continue;
      for (const tier of TOOLBAR_DENSITY_TIERS) {
        const width = Number(group[tier]);
        if (Number.isFinite(width) && width > 0) total[tier] += width;
      }
    }
    return total;
  }

  // The brand group of the desktop toolbar: the mark (decoration) and the
  // instance name (DECKTERM_INSTANCE_NAME, information). Both keep their
  // place while the tab strip has its reserve at the chosen density tier
  // (every other elastic group has shrunk by then). When the strip is short,
  // they give way in this order, each step only if the ones before did not
  // free enough room:
  //   1. the mark hides;
  //   2. the name shrinks to its compact width (ellipsis; the full name stays
  //      in its tooltip and the tab title);
  //   3. the name hides, but only when that keeps the tabs in one row (the
  //      wrap threshold, SINGLE_ROW_MIN_TAB_WIDTH a tab). When they wrap
  //      anyway, hiding the name would only widen them a little, and the
  //      name is worth more: it stays, as small as it gets.
  // Every width is measured with both shown in full and includes the toolbar
  // gap the element takes, so the plan depends only on the room and never
  // flips back and forth at a boundary. Without a name labelWidth is 0 and
  // the mark keeps its old rule (without it a fifth tab wrapped at 1400px).
  // Returns { brand: "shown" | "hidden", label: "full" | "compact" | "hidden" }.
  function planToolbarBrand({
    tabsWidth,
    reserveWidth,
    brandWidth = 0,
    labelWidth = 0,
    labelCompactWidth = 0,
    tabCount = 0,
  } = {}) {
    const keep = { brand: "shown", label: "full" };
    const tabs = Number(tabsWidth);
    const reserve = Number(reserveWidth);
    if (!Number.isFinite(tabs) || !Number.isFinite(reserve)) return keep;
    const short = reserve - tabs;
    if (short <= 0) return keep;
    const width = (value) => {
      const number = Number(value);
      return Number.isFinite(number) && number > 0 ? number : 0;
    };
    const brand = width(brandWidth);
    const label = width(labelWidth);
    const compact = Math.min(width(labelCompactWidth), label);
    const brandState = brand > 0 ? "hidden" : "shown";
    if (short <= brand || label === 0) return { brand: brandState, label: "full" };
    const saving = compact > 0 && compact < label ? label - compact : 0;
    const smallest = saving > 0 ? "compact" : "full";
    if (short <= brand + saving) return { brand: brandState, label: smallest };
    const count = Math.max(0, Math.trunc(Number(tabCount) || 0));
    const oneRow = count
      ? widthForColumns(count, SINGLE_ROW_MIN_TAB_WIDTH)
      : Infinity;
    const savesRow = tabs + brand + saving < oneRow && tabs + brand + label >= oneRow;
    return { brand: brandState, label: savesRow ? "hidden" : smallest };
  }

  // The part of the tab strip that no tab uses: one row whose tabs have reached
  // their preferred width. Wrapped and overflowing tabs leave nothing.
  function getFreeTabStripWidth({ tabsWidth, tabCount = 0, tabWidth, rowCount = 1 } = {}) {
    const strip = Number(tabsWidth);
    const count = Math.max(0, Math.trunc(Number(tabCount) || 0));
    const used = count ? widthForColumns(count, Number(tabWidth)) : 0;
    if (!Number.isFinite(strip) || !Number.isFinite(used) || rowCount !== 1) return 0;
    return Math.max(0, strip - Math.max(used, MIN_TAB_STRIP_WIDTH));
  }

  // The parts of the load strip in the order they get room: the busy share of
  // the cards (or the quiet switch's state in its place, whose bars are then a
  // part of their own), the group's marks (another state, "demo"), the load
  // chips, then the other GPU figures. A part is shown whole, with its label,
  // or not at all, and the last of the list is the first to go. The chips are
  // known by their element id, the GPU figures by their history series.
  const STRIP_CHIPS = ["stat-cpu", "stat-ram", "stat-disk"];
  const STRIP_PARTS = [
    "gpus.util",
    "bars",
    "state",
    "demo",
    ...STRIP_CHIPS,
    "gpus.mem",
    "gpus.temp",
    "gpus.power",
  ];
  // The parts that are no figure of their own.
  const STRIP_EXTRAS = ["bars", "state", "demo"];
  // The browser's fractional widths may add up to a hair more than their sum.
  const WIDTH_TOLERANCE = 0.1;

  // Which parts of the strip show in the given room.
  //   widths: the width of each part that is there, all measured as shown;
  //   chipGap: between two chips, and between the chips and the GPU group;
  //   groupLead: what the group keeps free before it when it follows a chip;
  //   groupEdge: the group's own outline.
  // The answer depends on the room alone, never on what was shown before, and
  // less room never brings a part back, so it cannot flip back and forth. The
  // first part stays whatever the room.
  // Returns { shown: [part], width }.
  function planStripFigures({
    room,
    widths,
    chipGap = 0,
    groupLead = 0,
    groupEdge = 0,
  } = {}) {
    const parts = STRIP_PARTS.filter((part) => Number(widths?.[part]) > 0);
    const limit = Number.isFinite(room) ? room + WIDTH_TOLERANCE : Infinity;
    const shown = [];
    let width = 0;
    let chips = 0;
    let grouped = 0;
    for (const part of parts) {
      let next = width + Number(widths[part]);
      const isChip = STRIP_CHIPS.includes(part);
      if (isChip) {
        if (chips > 0) next += chipGap;
        else if (grouped > 0) next += chipGap + groupLead;
      } else if (grouped === 0) {
        next += groupEdge + (chips > 0 ? chipGap + groupLead : 0);
      }
      if (shown.length > 0 && next > limit) break;
      shown.push(part);
      width = next;
      if (isChip) chips += 1;
      else grouped += 1;
    }
    return { shown, width };
  }

  // The whole strip: which parts show, and whether the load chips keep their
  // boxes. They drop them where that shows more figures, and where the last
  // figure, which stays whatever the room, does not fit with its box.
  //   boxed, plain: the strip's measures (planStripFigures) with the boxes and
  //     without, taken with numbers of one width, never with the digits of now;
  //   chipsRoom: what the three chips take without the group;
  //   freeRoom: the part of the tab strip no tab uses, of which freeReserve is
  //     left alone: it is what the chips' numbers may still grow by.
  // Returns { shown: [part], width, boxes }.
  function planLoadStrip({ chipsRoom, freeRoom = 0, freeReserve = 0, boxed, plain } = {}) {
    const room = chipsRoom + Math.max(0, freeRoom - freeReserve);
    const figures = ({ shown }) =>
      shown.filter((part) => !STRIP_EXTRAS.includes(part)).length;
    const tooWide = ({ width }) =>
      width > room + WIDTH_TOLERANCE ? width - room : 0;
    const withBoxes = planStripFigures({ ...boxed, room });
    const without = planStripFigures({ ...plain, room });
    const dropBoxes =
      figures(without) > figures(withBoxes) ||
      (tooWide(withBoxes) > 0 && tooWide(without) <= tooWide(withBoxes));
    return dropBoxes ? { ...without, boxes: false } : { ...withBoxes, boxes: true };
  }

  const STATUS_LABELS = {
    connected: "Connected",
    connecting: "Connecting",
    reconnecting: "Reconnecting",
    disconnected: "Disconnected",
    idle: "No terminals open",
  };

  // The toolbar dot reports the active terminal's connection. With no
  // terminal at all there is nothing to be disconnected from: show a neutral
  // idle dot instead of the red error state. A terminal that is still
  // (re)connecting keeps its state even before it is registered.
  function getToolbarStatusIndicator({ status, terminalCount } = {}) {
    const normalized = String(status || "")
      .trim()
      .toLowerCase();
    let state = "disconnected";
    if (
      normalized === "connected" ||
      normalized === "connecting" ||
      normalized === "reconnecting"
    ) {
      state = normalized;
    } else if (Number(terminalCount) === 0) {
      state = "idle";
    }
    return { state, label: STATUS_LABELS[state] };
  }

  // Workspace tabs are re-created one by one on reload in whatever order the
  // server lists the sessions, so the visual order is saved (workspace ids)
  // and each restored tab is inserted at its saved rank.
  const TAB_ORDER_STORAGE_KEY = "deckterm-tab-order";
  const TAB_ORDER_LIMIT = 200;

  function normalizeTabOrder(value) {
    if (!Array.isArray(value)) return [];
    const seen = new Set();
    const order = [];
    for (const id of value) {
      if (typeof id !== "string" || !id || seen.has(id)) continue;
      seen.add(id);
      order.push(id);
      if (order.length >= TAB_ORDER_LIMIT) break;
    }
    return order;
  }

  // Index in existingIds (current visual order) before which newId belongs.
  // Tabs without a saved rank (created this session) sort last.
  function getTabInsertionIndex(savedOrder, existingIds, newId) {
    const order = Array.isArray(savedOrder) ? savedOrder : [];
    const existing = Array.isArray(existingIds) ? existingIds : [];
    const rank = order.indexOf(newId);
    if (rank === -1) return existing.length;
    for (let index = 0; index < existing.length; index += 1) {
      const otherRank = order.indexOf(existing[index]);
      if (otherRank === -1 || otherRank > rank) return index;
    }
    return existing.length;
  }

  function loadTabOrder(storage) {
    try {
      const raw = storage?.getItem?.(TAB_ORDER_STORAGE_KEY);
      return raw ? normalizeTabOrder(JSON.parse(raw)) : [];
    } catch {
      return [];
    }
  }

  function saveTabOrder(storage, ids) {
    try {
      storage?.setItem?.(
        TAB_ORDER_STORAGE_KEY,
        JSON.stringify(normalizeTabOrder(ids)),
      );
    } catch {
      // storage full or blocked: order simply is not remembered
    }
  }

  const ToolbarLayout = {
    TOOLBAR_DENSITY_TIERS,
    getDesktopTabReserveWidth,
    sumTierWidths,
    planToolbarBrand,
    getFreeTabStripWidth,
    planStripFigures,
    planLoadStrip,
    getToolbarStatusIndicator,
    TAB_ORDER_STORAGE_KEY,
    normalizeTabOrder,
    getTabInsertionIndex,
    loadTabOrder,
    saveTabOrder,
  };

  if (typeof window !== "undefined") {
    window.ToolbarLayout = ToolbarLayout;
  }

  if (typeof module !== "undefined" && module.exports) {
    module.exports = ToolbarLayout;
  }
})();
