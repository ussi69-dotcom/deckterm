import { describe, expect, test } from "bun:test";
import {
  IDE_MIN_PANEL_ROWS,
  clampPanelHeightPercent,
  estimateTerminalGrid,
  minPanelHeightPx,
  minTerminalRows,
  normalizeTerminalGrid,
  planTileResize,
  predictInitialTilePixels,
} from "./terminal-sizing";

test("predictInitialTilePixels uses full container size for a fresh workspace", () => {
  expect(
    predictInitialTilePixels({
      containerWidth: 1440,
      containerHeight: 900,
      split: false,
    }),
  ).toEqual({ width: 1440, height: 900 });
});

test("predictInitialTilePixels halves width when splitting a wide tile", () => {
  expect(
    predictInitialTilePixels({
      containerWidth: 1440,
      containerHeight: 900,
      split: true,
      activeTileWidth: 1000,
      activeTileHeight: 500,
    }),
  ).toEqual({ width: 500, height: 500 });
});

test("predictInitialTilePixels halves height when splitting a tall tile", () => {
  expect(
    predictInitialTilePixels({
      containerWidth: 1440,
      containerHeight: 900,
      split: true,
      activeTileWidth: 500,
      activeTileHeight: 1000,
    }),
  ).toEqual({ width: 500, height: 500 });
});

test("estimateTerminalGrid converts pixel bounds into terminal columns and rows", () => {
  expect(
    estimateTerminalGrid({
      width: 1400,
      height: 850,
      cellWidth: 8.4,
      cellHeight: 21,
      horizontalPadding: 16,
      verticalPadding: 16,
      fallbackCols: 120,
      fallbackRows: 30,
    }),
  ).toEqual({ cols: 164, rows: 39 });
});

test("estimateTerminalGrid falls back when font metrics are unavailable", () => {
  expect(
    estimateTerminalGrid({
      width: 0,
      height: 0,
      cellWidth: 0,
      cellHeight: 0,
      fallbackCols: 120,
      fallbackRows: 30,
    }),
  ).toEqual({ cols: 120, rows: 30 });
});

test("normalizeTerminalGrid caps oversized desktop terminals", () => {
  expect(
    normalizeTerminalGrid({
      cols: 311,
      rows: 66,
      maxCols: 240,
      maxRows: 60,
    }),
  ).toEqual({ cols: 240, rows: 60 });
});

test("normalizeTerminalGrid preserves smaller mobile terminal sizes", () => {
  expect(
    normalizeTerminalGrid({
      cols: 44,
      rows: 36,
      maxCols: 240,
      maxRows: 60,
    }),
  ).toEqual({ cols: 44, rows: 36 });
});

// --- minTerminalRows (R2: phone landscape + keyboard clipped the prompt) ----

test("minTerminalRows keeps the 8-row floor outside a touch keyboard", () => {
  expect(minTerminalRows({ touch: false, keyboardOpen: false })).toBe(8);
  expect(minTerminalRows({ touch: true, keyboardOpen: false })).toBe(8);
  // A desktop never has a virtual keyboard; a stray flag must not shrink it.
  expect(minTerminalRows({ touch: false, keyboardOpen: true })).toBe(8);
  expect(minTerminalRows()).toBe(8);
});

test("minTerminalRows allows 3 rows on touch while the keyboard is open", () => {
  expect(minTerminalRows({ touch: true, keyboardOpen: true })).toBe(3);
});

test("a touch terminal with the keyboard open fits its rows in a 96px box", () => {
  // Phone landscape 852x393 with the keyboard up: #terminal-container is
  // 96px high (visual-after landscape2-12-keyboard). The fit there used to be
  // clamped to 8 rows, which pushed the prompt below the clip.
  const containerHeight = 96;
  for (const cellHeight of [14, 15, 17, 19]) {
    const fitted = estimateTerminalGrid({
      width: 852,
      height: containerHeight,
      cellWidth: 8,
      cellHeight,
      verticalPadding: 16,
      minRows: 1,
    });
    const { rows } = normalizeTerminalGrid({
      cols: fitted.cols,
      rows: fitted.rows,
      minRows: minTerminalRows({ touch: true, keyboardOpen: true }),
    });
    expect(rows).toBeGreaterThanOrEqual(3);
    expect(rows * cellHeight).toBeLessThanOrEqual(containerHeight);
  }
});

// --- minPanelHeightPx (bug A3c: IDE terminal panel must fit >= 24 rows) ----

test("minPanelHeightPx computes exact 24-row floor at a real cell height", () => {
  expect(minPanelHeightPx({ cellHeight: 21, minRows: 24, chrome: 0 })).toBe(
    21 * 24,
  );
});

test("minPanelHeightPx adds chrome (borders/padding) on top of the row floor", () => {
  expect(minPanelHeightPx({ cellHeight: 21, minRows: 24, chrome: 17 })).toBe(
    21 * 24 + 17,
  );
});

test("minPanelHeightPx falls back to a conservative cell height when metrics are unavailable", () => {
  expect(
    minPanelHeightPx({
      cellHeight: 0,
      minRows: 24,
      chrome: 0,
      fallbackCellHeight: 20,
    }),
  ).toBe(20 * 24);
});

test("minPanelHeightPx ignores a non-finite/negative cellHeight and uses the fallback", () => {
  expect(
    minPanelHeightPx({
      cellHeight: -5,
      minRows: 24,
      fallbackCellHeight: 18,
    }),
  ).toBe(18 * 24);
  expect(
    minPanelHeightPx({
      cellHeight: NaN,
      minRows: 24,
      fallbackCellHeight: 18,
    }),
  ).toBe(18 * 24);
});

test("minPanelHeightPx defaults minRows to 24 when omitted", () => {
  expect(minPanelHeightPx({ cellHeight: 20 })).toBe(20 * 24);
});

// --- IDE_MIN_PANEL_ROWS (IDE bottom panel gets its own, smaller floor) -----

test("IDE_MIN_PANEL_ROWS is much smaller than the tiled-terminal invariant", () => {
  expect(IDE_MIN_PANEL_ROWS).toBeLessThan(24);
  expect(IDE_MIN_PANEL_ROWS).toBeGreaterThan(0);
});

test("minPanelHeightPx honors IDE_MIN_PANEL_ROWS when passed explicitly", () => {
  expect(
    minPanelHeightPx({
      cellHeight: 21,
      minRows: IDE_MIN_PANEL_ROWS,
      chrome: 0,
    }),
  ).toBe(21 * IDE_MIN_PANEL_ROWS);
});

// --- clampPanelHeightPercent (bug A3c: default + drag-min share one clamp) -

test("clampPanelHeightPercent leaves a percentage untouched when it already clears the pixel floor", () => {
  // 60% of 900px = 540px, which already clears the 504px (24-row) floor.
  expect(
    clampPanelHeightPercent({
      pct: 60,
      containerHeightPx: 900,
      minHeightPx: 504, // 24 rows * 21px
    }),
  ).toBe(60);
});

test("clampPanelHeightPercent raises a too-small percentage up to the pixel floor", () => {
  // 504px floor over a 900px column is 56%; the stored 35% default must be
  // raised to it rather than silently under-shooting 24 rows.
  const result = clampPanelHeightPercent({
    pct: 35,
    containerHeightPx: 900,
    minHeightPx: 504,
  });
  expect(result).toBeCloseTo(56, 5);
});

test("clampPanelHeightPercent never exceeds maxPct even when the floor demands more", () => {
  const result = clampPanelHeightPercent({
    pct: 35,
    containerHeightPx: 300,
    minHeightPx: 504, // floor alone would be 168%
    maxPct: 100,
  });
  expect(result).toBe(100);
});

test("clampPanelHeightPercent is a no-op passthrough when container geometry isn't available yet", () => {
  expect(
    clampPanelHeightPercent({
      pct: 35,
      containerHeightPx: 0,
      minHeightPx: 504,
    }),
  ).toBe(35);
});

test("clampPanelHeightPercent is a no-op passthrough when there is no pixel floor to enforce", () => {
  expect(
    clampPanelHeightPercent({
      pct: 35,
      containerHeightPx: 900,
      minHeightPx: 0,
    }),
  ).toBe(35);
});

// Tile resize with push on a two-by-two grid: top-left (TL), top-right
// (TR), bottom-left (BL) and bottom-right (BR), each 50 by 50 percent.
describe("planTileResize", () => {
  const TL = { x: 0, y: 0, width: 50, height: 50 };
  const TR = { x: 50, y: 0, width: 50, height: 50 };
  const BL = { x: 0, y: 50, width: 50, height: 50 };
  const BR = { x: 50, y: 50, width: 50, height: 50 };
  const limits = { minWidth: 10, minHeight: 10 };
  const byIndex = (plan) =>
    Object.fromEntries(plan.pushes.map(({ index, bounds }) => [index, bounds]));

  test("a plain right edge pushes only the tile beside it", () => {
    const plan = planTileResize({
      bounds: TL,
      newBounds: { x: 0, y: 0, width: 60, height: 50 },
      edge: "right",
      others: [TR, BL, BR],
      ...limits,
    });
    expect(byIndex(plan)).toEqual({
      0: { x: 60, y: 0, width: 40, height: 50 },
    });
  });

  test("the bottom-right corner of the top-left tile pushes the right tile sideways and the lower tile down", () => {
    const plan = planTileResize({
      bounds: TL,
      newBounds: { x: 0, y: 0, width: 60, height: 60 },
      edge: "bottom-right",
      others: [TR, BL, BR],
      ...limits,
    });
    expect(plan).not.toBeNull();
    expect(byIndex(plan)).toEqual({
      0: { x: 60, y: 0, width: 40, height: 60 },
      1: { x: 0, y: 60, width: 60, height: 40 },
      2: { x: 60, y: 60, width: 40, height: 40 },
    });
  });

  test("the top-left corner of the bottom-right tile shrinks the left tile's width and the upper tile's height", () => {
    const plan = planTileResize({
      bounds: BR,
      newBounds: { x: 40, y: 40, width: 60, height: 60 },
      edge: "top-left",
      others: [TL, TR, BL],
      ...limits,
    });
    expect(plan).not.toBeNull();
    expect(byIndex(plan)).toEqual({
      0: { x: 0, y: 0, width: 40, height: 40 },
      1: { x: 40, y: 0, width: 60, height: 40 },
      2: { x: 0, y: 40, width: 40, height: 60 },
    });
  });

  test("a left edge push is measured from the tile's bounds before the step", () => {
    const plan = planTileResize({
      bounds: BR,
      newBounds: { x: 45, y: 50, width: 55, height: 50 },
      edge: "left",
      others: [TL, TR, BL],
      ...limits,
    });
    expect(byIndex(plan)).toEqual({
      2: { x: 0, y: 50, width: 45, height: 50 },
    });
  });

  test("a push that would leave a neighbour below the minimum refuses the resize", () => {
    expect(
      planTileResize({
        bounds: TL,
        newBounds: { x: 0, y: 0, width: 95, height: 50 },
        edge: "right",
        others: [TR, BL, BR],
        ...limits,
      }),
    ).toBeNull();
  });
});

// Where four tiles meet in one point, a corner drag moves that point for all
// four: the tile diagonal to the dragged one used to stay put and be covered.
describe("planTileResize where four tiles meet", () => {
  const TL = { x: 0, y: 0, width: 50, height: 50 };
  const TR = { x: 50, y: 0, width: 50, height: 50 };
  const BL = { x: 0, y: 50, width: 50, height: 50 };
  const BR = { x: 50, y: 50, width: 50, height: 50 };
  const grid = { TL, TR, BL, BR };
  const limits = { minWidth: 10, minHeight: 10 };
  // The inner corner of each tile is the grid's middle point.
  const innerCorner = { TL: "bottom-right", TR: "bottom-left", BL: "top-right", BR: "top-left" };
  // The four tiles with the middle point moved to (px, py).
  const expected = (px, py) => ({
    TL: { x: 0, y: 0, width: px, height: py },
    TR: { x: px, y: 0, width: 100 - px, height: py },
    BL: { x: 0, y: py, width: px, height: 100 - py },
    BR: { x: px, y: py, width: 100 - px, height: 100 - py },
  });
  const dragTo = (name, px, py) => {
    const names = Object.keys(grid).filter((n) => n !== name);
    const plan = planTileResize({
      bounds: grid[name],
      newBounds: expected(px, py)[name],
      edge: innerCorner[name],
      others: names.map((n) => grid[n]),
      ...limits,
    });
    if (!plan) return null;
    const result = { [name]: expected(px, py)[name] };
    for (const { index, bounds } of plan.pushes) result[names[index]] = bounds;
    return result;
  };
  const area = (b) => b.width * b.height;
  const overlap = (a, b) =>
    Math.max(0, Math.min(a.x + a.width, b.x + b.width) - Math.max(a.x, b.x)) *
    Math.max(0, Math.min(a.y + a.height, b.y + b.height) - Math.max(a.y, b.y));

  for (const name of ["TL", "TR", "BL", "BR"]) {
    for (const [px, py, how] of [
      [60, 65, "out and down"],
      [35, 40, "in and up"],
      [62, 30, "one way on each axis"],
    ]) {
      test(`dragging the inner corner of ${name} ${how} moves the point for all four, with no gap and no overlap`, () => {
        const result = dragTo(name, px, py);
        expect(result).toEqual(expected(px, py));
        const tiles = Object.values(result);
        expect(tiles.reduce((sum, b) => sum + area(b), 0)).toBe(100 * 100);
        for (let i = 0; i < tiles.length; i++) {
          for (let j = i + 1; j < tiles.length; j++) {
            expect(overlap(tiles[i], tiles[j])).toBe(0);
          }
        }
      });
    }
  }

  test("a corner drag that would leave any of the four below the minimum is refused for all", () => {
    // The tiles across and diagonal would be 5 high.
    expect(dragTo("TL", 60, 95)).toBeNull();
    // The tile beside and the diagonal one would be 5 wide.
    expect(dragTo("BR", 5, 50)).toBeNull();
    // Exactly at the limit still moves.
    expect(dragTo("TL", 90, 90)).toEqual(expected(90, 90));
  });

  test("a T shape keeps today's pushes", () => {
    // Left column split in two, one tall tile on the right: three tiles
    // meet at the left column's split point, not four.
    const top = { x: 0, y: 0, width: 50, height: 50 };
    const bottom = { x: 0, y: 50, width: 50, height: 50 };
    const tall = { x: 50, y: 0, width: 50, height: 100 };
    const plan = planTileResize({
      bounds: top,
      newBounds: { x: 0, y: 0, width: 60, height: 60 },
      edge: "bottom-right",
      others: [bottom, tall],
      ...limits,
    });
    expect(plan.pushes).toEqual([
      { index: 0, bounds: { x: 0, y: 60, width: 50, height: 40 } },
      { index: 1, bounds: { x: 60, y: 0, width: 40, height: 100 } },
    ]);
  });
});

// TileManager.handleTileResize (web/app.js) applies every push of the plan,
// so a corner drag where four tiles meet moves all four tiles.
test("handleTileResize applies a plan that moves four tiles", async () => {
  const { readFileSync } = await import("node:fs");
  const app = readFileSync(new URL("./app.js", import.meta.url), "utf8");
  const head = "\n  handleTileResize(tile, newBounds, edge) {\n";
  const start = app.indexOf(head);
  expect(start).toBeGreaterThan(0);
  const bodyStart = start + head.length;
  const body = app.slice(bodyStart, app.indexOf("\n  }\n", bodyStart));
  const handleTileResize = new Function(
    "window",
    "TILE_CONFIG",
    `return function (tile, newBounds, edge) {\n${body}\n};`,
  )({ TerminalSizing: { planTileResize } }, { MIN_WIDTH: 100, MIN_HEIGHT: 100 });
  const tiles = {
    TL: { bounds: { x: 0, y: 0, width: 50, height: 50 } },
    TR: { bounds: { x: 50, y: 0, width: 50, height: 50 } },
    BL: { bounds: { x: 0, y: 50, width: 50, height: 50 } },
    BR: { bounds: { x: 50, y: 50, width: 50, height: 50 } },
  };
  const manager = {
    container: { getBoundingClientRect: () => ({ width: 1000, height: 1000 }) },
    normalizeBounds: (b) => ({ ...b }),
    getWorkspaceTiles: () => Object.values(tiles),
    normalizeWorkspaceTiles: () => {},
  };
  handleTileResize.call(manager, tiles.TL, { x: 0, y: 0, width: 60, height: 60 }, "bottom-right");
  expect(tiles.TL.bounds).toEqual({ x: 0, y: 0, width: 60, height: 60 });
  expect(tiles.TR.bounds).toEqual({ x: 60, y: 0, width: 40, height: 60 });
  expect(tiles.BL.bounds).toEqual({ x: 0, y: 60, width: 60, height: 40 });
  expect(tiles.BR.bounds).toEqual({ x: 60, y: 60, width: 40, height: 40 });
});
