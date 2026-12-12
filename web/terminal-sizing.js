const DEFAULT_TERMINAL_COLS = 120;
const DEFAULT_TERMINAL_ROWS = 30;

function predictInitialTilePixels({
  containerWidth = 0,
  containerHeight = 0,
  split = false,
  activeTileWidth = 0,
  activeTileHeight = 0,
} = {}) {
  const safeContainerWidth = Math.max(0, Number(containerWidth) || 0);
  const safeContainerHeight = Math.max(0, Number(containerHeight) || 0);
  const safeActiveWidth = Math.max(0, Number(activeTileWidth) || 0);
  const safeActiveHeight = Math.max(0, Number(activeTileHeight) || 0);

  if (!split || safeActiveWidth <= 0 || safeActiveHeight <= 0) {
    return {
      width: safeContainerWidth,
      height: safeContainerHeight,
    };
  }

  if (safeActiveWidth >= safeActiveHeight) {
    return {
      width: Math.floor(safeActiveWidth / 2),
      height: safeActiveHeight,
    };
  }

  return {
    width: safeActiveWidth,
    height: Math.floor(safeActiveHeight / 2),
  };
}

function estimateTerminalGrid({
  width = 0,
  height = 0,
  cellWidth = 0,
  cellHeight = 0,
  horizontalPadding = 16,
  verticalPadding = 16,
  fallbackCols = DEFAULT_TERMINAL_COLS,
  fallbackRows = DEFAULT_TERMINAL_ROWS,
  minCols = 20,
  minRows = 8,
} = {}) {
  const safeCellWidth = Number(cellWidth);
  const safeCellHeight = Number(cellHeight);
  const safeWidth = Math.max(0, Number(width) || 0);
  const safeHeight = Math.max(0, Number(height) || 0);
  const usableWidth = Math.max(
    0,
    safeWidth - Math.max(0, Number(horizontalPadding) || 0),
  );
  const usableHeight = Math.max(
    0,
    safeHeight - Math.max(0, Number(verticalPadding) || 0),
  );

  if (
    !Number.isFinite(safeCellWidth) ||
    !Number.isFinite(safeCellHeight) ||
    safeCellWidth <= 0 ||
    safeCellHeight <= 0 ||
    usableWidth <= 0 ||
    usableHeight <= 0
  ) {
    return { cols: fallbackCols, rows: fallbackRows };
  }

  const cols = Math.max(minCols, Math.floor(usableWidth / safeCellWidth));
  const rows = Math.max(minRows, Math.floor(usableHeight / safeCellHeight));

  return { cols, rows };
}

function normalizeTerminalGrid({
  cols = DEFAULT_TERMINAL_COLS,
  rows = DEFAULT_TERMINAL_ROWS,
  minCols = 20,
  minRows = 8,
  maxCols = Number.POSITIVE_INFINITY,
  maxRows = Number.POSITIVE_INFINITY,
} = {}) {
  const safeCols = Math.max(1, Number(cols) || DEFAULT_TERMINAL_COLS);
  const safeRows = Math.max(1, Number(rows) || DEFAULT_TERMINAL_ROWS);
  const safeMinCols = Math.max(1, Number(minCols) || 1);
  const safeMinRows = Math.max(1, Number(minRows) || 1);
  const safeMaxCols = Number.isFinite(Number(maxCols))
    ? Math.max(safeMinCols, Number(maxCols))
    : Number.POSITIVE_INFINITY;
  const safeMaxRows = Number.isFinite(Number(maxRows))
    ? Math.max(safeMinRows, Number(maxRows))
    : Number.POSITIVE_INFINITY;

  return {
    cols: Math.max(safeMinCols, Math.min(safeMaxCols, safeCols)),
    rows: Math.max(safeMinRows, Math.min(safeMaxRows, safeRows)),
  };
}

// Row floor for a fitted terminal. 8 rows everywhere, except on a touch
// layout while the on-screen keyboard is open: a phone in landscape then has
// about 96px of terminal, and an 8-row xterm overflowed that box and hid the
// prompt and cursor (R2). 3 rows keep the prompt line plus some context.
const DEFAULT_MIN_TERMINAL_ROWS = 8;
const KEYBOARD_MIN_TERMINAL_ROWS = 3;

function minTerminalRows({ touch = false, keyboardOpen = false } = {}) {
  return touch && keyboardOpen
    ? KEYBOARD_MIN_TERMINAL_ROWS
    : DEFAULT_MIN_TERMINAL_ROWS;
}

// Conservative cell-height estimate (px) used only when no terminal is
// mounted yet and no live renderer metrics are available — deliberately a bit
// generous so the resulting minimum height errs large rather than letting a
// panel render under the row floor.
const DEFAULT_MIN_PANEL_CELL_HEIGHT = 20;
const DEFAULT_MIN_PANEL_ROWS = 24;

// IDE bottom terminal panel gets its own, much smaller row floor: it behaves
// like a VS Code integrated terminal (routinely a handful of rows), not a
// full-bleed/split tiled terminal tile — the invariant DEFAULT_MIN_PANEL_ROWS
// above protects a different UI (bug A3c) and must stay untouched.
const IDE_MIN_PANEL_ROWS = 6;

// Pure pixel-height floor for a terminal panel that must fit at least
// `minRows` rows at the given cell height, plus any non-terminal chrome
// (borders, internal padding) the caller measured around it. Never throws on
// bad input — falls back to a conservative cell-height estimate so callers
// can use it unconditionally during a resize/drag without guarding first.
function minPanelHeightPx({
  cellHeight = 0,
  minRows = DEFAULT_MIN_PANEL_ROWS,
  chrome = 0,
  fallbackCellHeight = DEFAULT_MIN_PANEL_CELL_HEIGHT,
} = {}) {
  const safeMinRows = Math.max(1, Number(minRows) || DEFAULT_MIN_PANEL_ROWS);
  const safeChrome = Math.max(0, Number(chrome) || 0);
  const numericCellHeight = Number(cellHeight);
  const safeCellHeight =
    Number.isFinite(numericCellHeight) && numericCellHeight > 0
      ? numericCellHeight
      : Math.max(
          1,
          Number(fallbackCellHeight) || DEFAULT_MIN_PANEL_CELL_HEIGHT,
        );

  return safeMinRows * safeCellHeight + safeChrome;
}

// Clamp a candidate panel-height percentage so it never resolves to fewer
// pixels than `minHeightPx` against the given container height, without ever
// exceeding `maxPct`. Pure — the caller supplies live geometry (container
// height, computed pixel floor); this only does the percent arithmetic, which
// is what makes both the default height and the sash-drag minimum go through
// one testable code path (bug A3c).
function clampPanelHeightPercent({
  pct = 0,
  containerHeightPx = 0,
  minHeightPx = 0,
  maxPct = 100,
} = {}) {
  const safeMaxPct = Math.max(0, Number(maxPct) || 100);
  const safePct = Math.min(safeMaxPct, Math.max(0, Number(pct) || 0));
  const safeContainerHeightPx = Math.max(0, Number(containerHeightPx) || 0);
  const safeMinHeightPx = Math.max(0, Number(minHeightPx) || 0);

  // No usable geometry (container not laid out yet, or no floor to enforce):
  // fall back to just the plain clamped percentage.
  if (safeContainerHeightPx <= 0 || safeMinHeightPx <= 0) {
    return safePct;
  }

  const minPct = (safeMinHeightPx / safeContainerHeightPx) * 100;
  return Math.min(safeMaxPct, Math.max(safePct, minPct));
}

// Tile resize with push (TileManager.handleTileResize). Bounds are percent of
// the tile area: { x, y, width, height }. Each dragged side pushes the tiles
// that touch it (within `tolerance`) and overlap it along that side. A corner
// ("bottom-right") drags two sides, and each neighbour is pushed only by the
// side it touches: the tile beside moves sideways, the tile below moves down.
// The amounts come from the tile's bounds before this step (`bounds`).
// Where four tiles meet in the dragged corner (a two-by-two grid), the
// meeting point moves for all four instead: each of the three other tiles
// moves its own corner at that point to the new corner, so the four still
// fill the same area (fourTileCornerPlan). A T shape keeps the pushes above.
// Returns { pushes: [{ index, bounds }] } with the new bounds of each pushed
// tile (`index` into `others`), or null when a push would leave a tile
// smaller than the minimum (the resize is refused).
function planTileResize({
  bounds,
  newBounds,
  edge = "",
  others = [],
  minWidth = 0,
  minHeight = 0,
  tolerance = 2,
} = {}) {
  if (!bounds || !newBounds) return null;
  const sides = ["right", "left", "bottom", "top"].filter((side) =>
    String(edge).includes(side),
  );
  const corner = fourTileCornerPlan({
    bounds,
    newBounds,
    sides,
    others,
    tolerance,
  });
  const overlapsVertically = (a, b) =>
    !(a.y + a.height <= b.y || b.y + b.height <= a.y);
  const overlapsHorizontally = (a, b) =>
    !(a.x + a.width <= b.x || b.x + b.width <= a.x);
  const pushes = [];
  for (let index = 0; index < others.length; index++) {
    const other = others[index];
    if (!other) continue;
    let next = null;
    for (const side of sides) {
      const current = next || other;
      let amount = 0;
      if (side === "right") {
        if (Math.abs(other.x - (bounds.x + bounds.width)) >= tolerance) {
          continue;
        }
        if (!overlapsVertically(bounds, other)) continue;
        amount = newBounds.x + newBounds.width - current.x;
        if (amount !== 0) {
          next = {
            ...current,
            x: current.x + amount,
            width: current.width - amount,
          };
        }
      } else if (side === "left") {
        if (Math.abs(other.x + other.width - bounds.x) >= tolerance) continue;
        if (!overlapsVertically(bounds, other)) continue;
        amount = bounds.x - newBounds.x;
        if (amount !== 0) next = { ...current, width: current.width - amount };
      } else if (side === "bottom") {
        if (Math.abs(other.y - (bounds.y + bounds.height)) >= tolerance) {
          continue;
        }
        if (!overlapsHorizontally(bounds, other)) continue;
        amount = newBounds.y + newBounds.height - current.y;
        if (amount !== 0) {
          next = {
            ...current,
            y: current.y + amount,
            height: current.height - amount,
          };
        }
      } else if (side === "top") {
        if (Math.abs(other.y + other.height - bounds.y) >= tolerance) continue;
        if (!overlapsHorizontally(bounds, other)) continue;
        amount = bounds.y - newBounds.y;
        if (amount !== 0) {
          next = { ...current, height: current.height - amount };
        }
      }
    }
    if (corner && corner.has(index)) next = corner.get(index);
    if (!next) continue;
    if (next.width < minWidth || next.height < minHeight) return null;
    pushes.push({ index, bounds: next });
  }
  return { pushes };
}

// The three other tiles of a four-tile meeting point at the dragged corner,
// each with its corner at that point moved to the new corner: Map(index ->
// bounds). null when the corner is not one where exactly four tiles meet
// (a plain edge, a T shape, a tile at the edge of the area).
function fourTileCornerPlan({ bounds, newBounds, sides, others, tolerance }) {
  const xSide = sides.find((side) => side === "right" || side === "left");
  const ySide = sides.find((side) => side === "bottom" || side === "top");
  if (!xSide || !ySide) return null;
  const near = (a, b) => Math.abs(a - b) < tolerance;
  const px = xSide === "right" ? bounds.x + bounds.width : bounds.x;
  const py = ySide === "bottom" ? bounds.y + bounds.height : bounds.y;
  const qx = xSide === "right" ? newBounds.x + newBounds.width : newBounds.x;
  const qy = ySide === "bottom" ? newBounds.y + newBounds.height : newBounds.y;
  // The dragged tile lies on the far side of the point from the side it
  // drags; the others are named by the side of the point they lie on.
  const draggedRight = xSide === "left";
  const draggedBelow = ySide === "top";
  const found = new Map(); // "beside" | "across" | "diagonal" -> index
  for (let index = 0; index < others.length; index++) {
    const other = others[index];
    if (!other) continue;
    const startsAtX = near(other.x, px);
    const endsAtX = near(other.x + other.width, px);
    const startsAtY = near(other.y, py);
    const endsAtY = near(other.y + other.height, py);
    if (!(startsAtX || endsAtX) || !(startsAtY || endsAtY)) continue;
    const sameX = startsAtX === draggedRight;
    const sameY = startsAtY === draggedBelow;
    if (sameX && sameY) continue;
    const role = sameY ? "beside" : sameX ? "across" : "diagonal";
    if (found.has(role)) return null;
    found.set(role, index);
  }
  if (found.size !== 3) return null;
  const moved = new Map();
  for (const index of found.values()) {
    const other = others[index];
    const next = { ...other };
    if (near(other.x, px)) {
      next.x = qx;
      next.width = other.x + other.width - qx;
    } else {
      next.width = qx - other.x;
    }
    if (near(other.y, py)) {
      next.y = qy;
      next.height = other.y + other.height - qy;
    } else {
      next.height = qy - other.y;
    }
    moved.set(index, next);
  }
  return moved;
}

const TerminalSizing = {
  DEFAULT_TERMINAL_COLS,
  DEFAULT_TERMINAL_ROWS,
  DEFAULT_MIN_PANEL_ROWS,
  IDE_MIN_PANEL_ROWS,
  predictInitialTilePixels,
  estimateTerminalGrid,
  normalizeTerminalGrid,
  minTerminalRows,
  minPanelHeightPx,
  clampPanelHeightPercent,
  planTileResize,
};

if (typeof window !== "undefined") {
  window.TerminalSizing = TerminalSizing;
}

if (typeof module !== "undefined" && module.exports) {
  module.exports = TerminalSizing;
}

if (typeof exports !== "undefined") {
  exports.DEFAULT_TERMINAL_COLS = DEFAULT_TERMINAL_COLS;
  exports.DEFAULT_TERMINAL_ROWS = DEFAULT_TERMINAL_ROWS;
  exports.DEFAULT_MIN_PANEL_ROWS = DEFAULT_MIN_PANEL_ROWS;
  exports.IDE_MIN_PANEL_ROWS = IDE_MIN_PANEL_ROWS;
  exports.predictInitialTilePixels = predictInitialTilePixels;
  exports.estimateTerminalGrid = estimateTerminalGrid;
  exports.normalizeTerminalGrid = normalizeTerminalGrid;
  exports.minTerminalRows = minTerminalRows;
  exports.minPanelHeightPx = minPanelHeightPx;
  exports.clampPanelHeightPercent = clampPanelHeightPercent;
}
