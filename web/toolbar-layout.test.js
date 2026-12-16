import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import {
  TOOLBAR_DENSITY_TIERS,
  getDesktopTabReserveWidth,
  sumTierWidths,
  planToolbarBrand,
  getToolbarStatusIndicator,
  normalizeTabOrder,
  getTabInsertionIndex,
  loadTabOrder,
  saveTabOrder,
  TAB_ORDER_STORAGE_KEY,
} from "./toolbar-layout";

function memoryStorage(initial = {}) {
  const data = { ...initial };
  return {
    data,
    getItem: (key) => (key in data ? data[key] : null),
    setItem: (key, value) => {
      data[key] = String(value);
    },
    removeItem: (key) => {
      delete data[key];
    },
  };
}

describe("getDesktopTabReserveWidth", () => {
  test("reserves nothing without tabs", () => {
    expect(getDesktopTabReserveWidth(0)).toBe(0);
    expect(getDesktopTabReserveWidth(undefined)).toBe(0);
  });

  test("keeps four comfortable 144px tabs", () => {
    expect(getDesktopTabReserveWidth(1)).toBe(144);
    expect(getDesktopTabReserveWidth(4)).toBe(4 * 144 + 3 * 4);
  });

  // The single-row/wrap decision (getDesktopTabLayoutByWidth) wraps when a
  // tab would drop under 118px. The reserve that picks the action density
  // must therefore cover five 118px tabs, or the toolbar keeps wider action
  // labels while the fifth tab already wraps.
  test("reserves at least the single-row wrap threshold for five tabs", () => {
    expect(getDesktopTabReserveWidth(5)).toBeGreaterThanOrEqual(
      5 * 118 + 4 * 4,
    );
  });

  test("never shrinks as tabs are added", () => {
    let previous = 0;
    for (let count = 1; count <= 12; count += 1) {
      const width = getDesktopTabReserveWidth(count);
      expect(width).toBeGreaterThanOrEqual(previous);
      previous = width;
    }
  });
});

describe("sumTierWidths", () => {
  test("adds the per-tier widths of every elastic toolbar group", () => {
    const actions = { normal: 344, compact: 300, tight: 250, "icon-only": 148 };
    const stats = { normal: 205, compact: 205, tight: 120, "icon-only": 111 };
    expect(sumTierWidths([actions, stats])).toEqual({
      normal: 549,
      compact: 505,
      tight: 370,
      "icon-only": 259,
    });
  });

  test("skips missing groups and non-numeric entries", () => {
    const actions = { normal: 10, compact: 8, tight: 6, "icon-only": 4 };
    expect(sumTierWidths([actions, null, undefined, { normal: "x" }])).toEqual(
      actions,
    );
  });

  test("lists the tiers from roomiest to tightest", () => {
    expect(TOOLBAR_DENSITY_TIERS).toEqual([
      "normal",
      "compact",
      "tight",
      "icon-only",
    ]);
  });
});

describe("planToolbarBrand", () => {
  // The brand mark is decoration, the instance name (DECKTERM_INSTANCE_NAME)
  // is information. When the tab strip is short of its reserve at the chosen
  // tier, the mark gives way first; then the name shrinks to its compact
  // width (ellipsis; the full name stays in its tooltip and the tab title);
  // only then does the name hide. Every width is measured with both shown in
  // full and includes the toolbar gap the element takes.
  const MARK = 30; // 22px mark + 8px gap
  const LABEL = 90; // a long name: 82px label + 8px gap
  const COMPACT = 64; // 56px compact label + 8px gap
  const plan = (tabsWidth, reserveWidth, extra = {}) =>
    planToolbarBrand({
      tabsWidth,
      reserveWidth,
      brandWidth: MARK,
      labelWidth: LABEL,
      labelCompactWidth: COMPACT,
      ...extra,
    });

  test("the mark and the name stay while the tab strip has its reserve", () => {
    expect(plan(600, 600)).toEqual({ brand: "shown", label: "full" });
    expect(plan(700, 600)).toEqual({ brand: "shown", label: "full" });
  });

  test("the mark gives way first, while the name stays in full", () => {
    expect(plan(599, 600)).toEqual({ brand: "hidden", label: "full" });
    expect(plan(600 - MARK, 600)).toEqual({ brand: "hidden", label: "full" });
  });

  test("then the name shrinks to its compact width", () => {
    expect(plan(600 - MARK - 1, 600)).toEqual({ brand: "hidden", label: "compact" });
    expect(plan(600 - MARK - (LABEL - COMPACT), 600)).toEqual({
      brand: "hidden",
      label: "compact",
    });
  });

  // Past its compact width the name hides only when that keeps the tabs in
  // one row (the wrap threshold of toolbar-layout's tab layout: 118px a tab).
  // When they wrap anyway, hiding it would only widen them a little, and the
  // name is worth more: it stays, compact. Measured in the browser: at
  // 1280 x 800 five tabs wrap even with mark and name hidden.
  test("past its compact width the name hides only when that keeps the tabs in one row", () => {
    // Five tabs need 606px for one row.
    expect(plan(520, 606, { tabCount: 5 })).toEqual({ brand: "hidden", label: "hidden" });
    expect(plan(400, 606, { tabCount: 5 })).toEqual({ brand: "hidden", label: "compact" });
    // Eight tabs never fit one row at these widths: the name stays.
    expect(plan(560, 606, { tabCount: 8 })).toEqual({ brand: "hidden", label: "compact" });
    // An unknown tab count never hides the name.
    expect(plan(520, 606)).toEqual({ brand: "hidden", label: "compact" });
  });

  test("a short name already within the compact width stays in full unless hiding it saves a row", () => {
    const short = { labelWidth: 50, labelCompactWidth: 64 };
    expect(plan(570, 600, short)).toEqual({ brand: "hidden", label: "full" });
    expect(plan(569, 606, { ...short, tabCount: 5 })).toEqual({ brand: "hidden", label: "hidden" });
    expect(plan(400, 606, { ...short, tabCount: 5 })).toEqual({ brand: "hidden", label: "full" });
  });

  // Without a name the label is hidden and measures 0: the mark behaves as
  // it did before the name existed. Measured at a 1400px window: the strip
  // is 589px wide with the mark shown.
  test("no name: the mark keeps its old rule", () => {
    const noName = { labelWidth: 0, labelCompactWidth: 0 };
    expect(plan(589, getDesktopTabReserveWidth(4), noName)).toEqual({
      brand: "shown",
      label: "full",
    });
    expect(plan(589, getDesktopTabReserveWidth(5), noName)).toEqual({
      brand: "hidden",
      label: "full",
    });
  });

  test("nothing changes when a width is unknown", () => {
    expect(plan(NaN, 606)).toEqual({ brand: "shown", label: "full" });
    expect(plan(100, undefined)).toEqual({ brand: "shown", label: "full" });
    expect(planToolbarBrand()).toEqual({ brand: "shown", label: "full" });
  });

  // The decision only works with its two other halves: the toolbar code that
  // measures with both shown and applies the plan, and the style rules that
  // only draw it (no second copy of the rule in the stylesheet or app.js).
  test("the toolbar measures with both shown, applies the plan, and the styles only draw it", () => {
    const read = (name) =>
      readFileSync(new URL(`./${name}`, import.meta.url), "utf8");
    const app = read("app.js");
    expect(app).toContain("planToolbarBrand?.({");
    expect(app).not.toContain("shouldToolbarBrandGiveWay");
    const sync = app.slice(app.indexOf("  syncDesktopToolbarDensity() {"));
    const body = sync.slice(0, sync.indexOf("\n  }\n"));
    // Both attributes go before anything is measured, so the room is always
    // measured as if mark and name were shown, and the decision cannot flip.
    const cleared = body.indexOf("delete toolbar.dataset.instance");
    expect(cleared).toBeGreaterThan(-1);
    expect(cleared).toBeLessThan(body.indexOf("measureDesktopActionWidthsByTier"));
    expect(body).toContain('toolbar.dataset.brand = "hidden"');
    expect(body).toContain("toolbar.dataset.instance = plan.label");
    expect(body).toMatch(/planToolbarBrand\?\.\(\{[\s\S]*?tabCount,[\s\S]*?\}\)/);
    const css = read("styles.css")
      .replace(/\/\*[\s\S]*?\*\//g, "")
      .replace(/\s+/g, " ");
    expect(css).toContain(
      '.toolbar[data-brand="hidden"] .toolbar-brand { display: none; }',
    );
    expect(css).toContain(
      '.toolbar[data-instance="hidden"] .toolbar-instance { display: none; }',
    );
    expect(css).toMatch(
      /\.toolbar\[data-instance="compact"\] \.toolbar-instance \{[^}]*max-width: var\(--toolbar-instance-compact-width\);/,
    );
    // The name no longer hides with the mark.
    expect(css).not.toContain('.toolbar[data-brand="hidden"] .toolbar-instance');
  });
});

describe("getToolbarStatusIndicator", () => {
  test("shows a neutral idle state when there are no terminals", () => {
    expect(
      getToolbarStatusIndicator({ status: "disconnected", terminalCount: 0 }),
    ).toEqual({ state: "idle", label: "No terminals open" });
  });

  test("keeps the real state while terminals exist", () => {
    expect(
      getToolbarStatusIndicator({ status: "disconnected", terminalCount: 1 }),
    ).toEqual({ state: "disconnected", label: "Disconnected" });
    expect(
      getToolbarStatusIndicator({ status: "connected", terminalCount: 2 }),
    ).toEqual({ state: "connected", label: "Connected" });
    expect(
      getToolbarStatusIndicator({ status: "exited", terminalCount: 1 }).state,
    ).toBe("disconnected");
  });

  test("a terminal that is still connecting is never shown as idle", () => {
    expect(
      getToolbarStatusIndicator({ status: "connecting", terminalCount: 0 }),
    ).toEqual({ state: "connecting", label: "Connecting" });
    expect(
      getToolbarStatusIndicator({ status: "Reconnecting", terminalCount: 0 })
        .state,
    ).toBe("reconnecting");
  });
});

describe("tab order persistence", () => {
  test("normalizeTabOrder keeps unique non-empty string ids", () => {
    expect(normalizeTabOrder(["ws-2", "", "ws-1", "ws-2", 4, null])).toEqual([
      "ws-2",
      "ws-1",
    ]);
    expect(normalizeTabOrder("nope")).toEqual([]);
    expect(normalizeTabOrder(null)).toEqual([]);
  });

  test("insertion index restores the saved order whatever the attach order", () => {
    const saved = ["ws-1", "ws-2", "ws-3"];
    // Server hands the sessions back as ws-3, ws-1, ws-2.
    const tabs = [];
    for (const id of ["ws-3", "ws-1", "ws-2"]) {
      tabs.splice(getTabInsertionIndex(saved, tabs, id), 0, id);
    }
    expect(tabs).toEqual(["ws-1", "ws-2", "ws-3"]);
  });

  test("unknown tabs are appended after the restored ones", () => {
    const saved = ["ws-1", "ws-2"];
    expect(getTabInsertionIndex(saved, ["ws-1", "ws-2"], "ws-9")).toBe(2);
    expect(getTabInsertionIndex([], ["ws-1"], "ws-2")).toBe(1);
    // A known tab goes before a tab created this session (unknown rank).
    expect(getTabInsertionIndex(saved, ["ws-9"], "ws-1")).toBe(0);
  });

  test("load/save round-trip through storage and survive bad data", () => {
    const storage = memoryStorage();
    saveTabOrder(storage, ["ws-2", "ws-1"]);
    expect(JSON.parse(storage.data[TAB_ORDER_STORAGE_KEY])).toEqual([
      "ws-2",
      "ws-1",
    ]);
    expect(loadTabOrder(storage)).toEqual(["ws-2", "ws-1"]);

    storage.setItem(TAB_ORDER_STORAGE_KEY, "{not json");
    expect(loadTabOrder(storage)).toEqual([]);
    expect(loadTabOrder(null)).toEqual([]);
    expect(() => saveTabOrder(null, ["ws-1"])).not.toThrow();
    const throwing = {
      getItem() {
        throw new Error("denied");
      },
      setItem() {
        throw new Error("quota");
      },
    };
    expect(loadTabOrder(throwing)).toEqual([]);
    expect(() => saveTabOrder(throwing, ["ws-1"])).not.toThrow();
  });
});
