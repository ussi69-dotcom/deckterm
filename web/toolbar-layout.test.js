import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import {
  TOOLBAR_DENSITY_TIERS,
  getDesktopTabReserveWidth,
  sumTierWidths,
  planToolbarBrand,
  getFreeTabStripWidth,
  planStripFigures,
  planLoadStrip,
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

describe("getFreeTabStripWidth", () => {
  const free = (tabsWidth, tabCount, tabWidth, rowCount = 1) =>
    getFreeTabStripWidth({ tabsWidth, tabCount, tabWidth, rowCount });

  test("what one row of tabs leaves empty", () => {
    expect(free(485, 1, 280)).toBe(205);
    expect(free(661, 4, 160)).toBe(661 - 4 * 160 - 3 * 4);
    expect(free(172, 1, 172)).toBe(0);
  });

  test("nothing where the tabs fill, wrap or overflow the strip", () => {
    expect(free(407, 4, 201, 2)).toBe(0);
    expect(free(167, 4, 96)).toBe(0);
  });

  test("a strip without tabs keeps its smallest width", () => {
    expect(free(500, 0, 160)).toBe(360);
    expect(free(140, 0, 160)).toBe(0);
  });

  test("an unknown width frees nothing", () => {
    expect(free(NaN, 1, 280)).toBe(0);
    expect(free(485, 1, undefined)).toBe(0);
    expect(getFreeTabStripWidth()).toBe(0);
  });
});

describe("planStripFigures", () => {
  // Widths near the ones measured in the browser with four cards.
  const CHIPS = { "stat-cpu": 48, "stat-ram": 48, "stat-disk": 52 };
  const GROUP = { "gpus.util": 91, "gpus.mem": 104, "gpus.temp": 74, "gpus.power": 74 };
  const plan = (room, widths = { ...CHIPS, ...GROUP }) =>
    planStripFigures({ room, widths, chipGap: 8, groupLead: 4, groupEdge: 2 });
  // The order in which figures leave: the last of these goes first.
  const ORDER = ["gpus.util", "stat-cpu", "stat-ram", "stat-disk", "gpus.mem", "gpus.temp", "gpus.power"];
  const ALL = 48 + 48 + 52 + 3 * 8 + 4 + 2 + 91 + 104 + 74 + 74;

  test("everything shows while it fits, to the pixel", () => {
    expect(plan(ALL)).toEqual({ shown: ORDER, width: ALL });
    expect(plan(ALL - 1).shown).toEqual(ORDER.slice(0, -1));
  });

  test("figures leave one at a time in their order, and never come back in a narrower room", () => {
    let count = ORDER.length;
    const seen = new Set();
    for (let room = ALL + 20; room >= 0; room -= 1) {
      const { shown, width } = plan(room);
      expect(shown).toEqual(ORDER.slice(0, shown.length));
      expect(shown.length).toBeLessThanOrEqual(count);
      if (shown.length > 1) expect(width).toBeLessThanOrEqual(room);
      count = shown.length;
      seen.add(count);
    }
    expect([...seen]).toEqual([7, 6, 5, 4, 3, 2, 1]);
  });

  test("the busy share stays on a host with cards, CPU on one without", () => {
    expect(plan(0).shown).toEqual(["gpus.util"]);
    expect(plan(0, CHIPS).shown).toEqual(["stat-cpu"]);
  });

  test("without the group the chips have the room to themselves", () => {
    expect(plan(164, CHIPS)).toEqual({ shown: ["stat-cpu", "stat-ram", "stat-disk"], width: 164 });
    expect(plan(107, CHIPS)).toEqual({ shown: ["stat-cpu", "stat-ram"], width: 104 });
  });

  test("the group alone needs no gap before it", () => {
    expect(plan(100).width).toBe(93);
    expect(plan(93 + 12 + 48)).toEqual({ shown: ["gpus.util", "stat-cpu"], width: 153 });
    expect(plan(93 + 12 + 47).shown).toEqual(["gpus.util"]);
  });

  test("a mark goes in whole right after the busy share, or not at all", () => {
    const marked = { ...CHIPS, ...GROUP, state: 40, demo: 32 };
    expect(plan(93, marked).shown).toEqual(["gpus.util"]);
    expect(plan(93 + 40, marked).shown).toEqual(["gpus.util", "state"]);
    expect(plan(93 + 72, marked).shown).toEqual(["gpus.util", "state", "demo"]);
    expect(plan(93 + 72 + 60, marked).shown).toEqual(["gpus.util", "state", "demo", "stat-cpu"]);
  });

  // Measured in a 1440 px window with one tab, an instance name and real cards:
  // the strip has the room of the three chips and nothing more, because the tab
  // fills its own. RAM is 30 px short there without any mark in the group.
  test("a 1440 px window with the chips' boxes: CPU and the busy share, and RAM from 246 px on", () => {
    const widths = {
      "stat-cpu": 66.2,
      "stat-ram": 68,
      "stat-disk": 69.9,
      "gpus.util": 89.8,
      "gpus.mem": 106,
      "gpus.temp": 76.2,
      "gpus.power": 77.7,
    };
    const at = (room, extra = {}) =>
      planStripFigures({
        room,
        widths: { ...widths, ...extra },
        chipGap: 6,
        groupLead: 8,
        groupEdge: 2,
      }).shown;
    expect(at(216.2)).toEqual(["gpus.util", "stat-cpu"]);
    expect(at(216.2, { demo: 32.5 })).toEqual(["gpus.util", "demo", "stat-cpu"]);
    expect(at(245)).toEqual(["gpus.util", "stat-cpu"]);
    expect(at(246)).toEqual(["gpus.util", "stat-cpu", "stat-ram"]);
  });

  // While the quiet switch is not off, the busy figure holds its state in words
  // ("GPU cannot stop") and its bars are a part of their own.
  test("the switch's word stays at the least room; its bars give way after every figure", () => {
    const word = { ...CHIPS, ...GROUP, "gpus.util": 96, bars: 22, demo: 32 };
    expect(plan(0, word).shown).toEqual(["gpus.util"]);
    expect(plan(107, word)).toEqual({ shown: ["gpus.util"], width: 98 });
    expect(plan(98 + 22, word)).toEqual({ shown: ["gpus.util", "bars"], width: 120 });
    expect(plan(120 + 32 + 60, word).shown).toEqual(["gpus.util", "bars", "demo", "stat-cpu"]);
    for (let room = 0; room <= 900; room += 1) expect(plan(room, word).shown[0]).toBe("gpus.util");
  });

  test("a part without a width is not there, and an unknown room hides nothing", () => {
    expect(plan(1000, { ...CHIPS, "gpus.util": 91, demo: 0, state: NaN }).shown).toEqual([
      "gpus.util",
      "stat-cpu",
      "stat-ram",
      "stat-disk",
    ]);
    expect(plan(NaN).shown).toEqual(ORDER);
    expect(planStripFigures()).toEqual({ shown: [], width: 0 });
  });

  test("a rounding error of the browser's widths costs no figure", () => {
    expect(plan(ALL - 0.05).shown).toEqual(ORDER);
  });
});

describe("planLoadStrip", () => {
  // Measured at the "normal" tier with four real cards: the chips in their
  // boxes and without them. The group is the same in both.
  const GROUP = { "gpus.util": 89.8, "gpus.mem": 106, "gpus.temp": 76.2, "gpus.power": 77.7 };
  const boxed = {
    widths: { "stat-cpu": 66.2, "stat-ram": 68, "stat-disk": 69.9, ...GROUP },
    chipGap: 6,
    groupLead: 8,
    groupEdge: 2,
  };
  const plain = {
    widths: { "stat-cpu": 47.2, "stat-ram": 49.1, "stat-disk": 50.8, ...GROUP },
    chipGap: 8,
    groupLead: 8,
    groupEdge: 2,
  };
  const at = (chipsRoom, freeRoom = 0, extra = {}) =>
    planLoadStrip({
      chipsRoom,
      freeRoom,
      freeReserve: 21,
      boxed: { ...boxed, widths: { ...boxed.widths, ...extra } },
      plain: { ...plain, widths: { ...plain.widths, ...extra } },
    });

  test("without their boxes the chips make room for one more figure at 1440 px", () => {
    expect(at(216.2)).toEqual({
      shown: ["gpus.util", "stat-cpu", "stat-ram"],
      width: expect.closeTo(212.1, 5),
      boxes: false,
    });
  });

  test("the example mark takes the room of that figure, so the boxes stay", () => {
    const { shown, boxes } = at(216.2, 0, { demo: 32.5 });
    expect([shown, boxes]).toEqual([["gpus.util", "demo", "stat-cpu"], true]);
  });

  test("the boxes stay where they cost no figure", () => {
    expect(at(1000).boxes).toBe(true);
    expect(at(1000).shown).toHaveLength(7);
    // One figure either way; a mark or the bars alone are no figure.
    expect(at(92).boxes).toBe(true);
    expect(at(125, 0, { demo: 32.5 }).boxes).toBe(true);
    const chips = ["stat-cpu", "stat-ram", "stat-disk"];
    const only = (look) => ({
      chipGap: look.chipGap,
      widths: Object.fromEntries(chips.map((chip) => [chip, look.widths[chip]])),
    });
    // Without the group the three chips have exactly their own room.
    expect(
      planLoadStrip({ chipsRoom: 216.1, boxed: only(boxed), plain: only(plain) }),
    ).toMatchObject({ shown: chips, boxes: true });
  });

  // The last figure stays whatever the room, so a plan may be wider than the
  // room; then the look that is less too wide is the better one.
  test("a last figure that does not fit with its box goes without it", () => {
    const only = (look) => ({ chipGap: look.chipGap, widths: { "stat-cpu": look.widths["stat-cpu"] } });
    const cpuAt = (chipsRoom) => planLoadStrip({ chipsRoom, boxed: only(boxed), plain: only(plain) });
    const without = { shown: ["stat-cpu"], width: 47.2, boxes: false };
    // Without the box it fits, or is at least less too wide.
    expect(cpuAt(60)).toEqual(without);
    expect(cpuAt(47.2)).toEqual(without);
    expect(cpuAt(40)).toEqual(without);
    expect(cpuAt(0)).toEqual(without);
    expect(cpuAt(-10)).toEqual(without);
    // The box is back as soon as it fits, to the pixel.
    expect(cpuAt(66.2)).toEqual({ shown: ["stat-cpu"], width: 66.2, boxes: true });
    expect(cpuAt(66)).toEqual(without);
  });

  test("the last figure of a host with cards stays without room too, with the switch's word", () => {
    for (const room of [0, -10, 60]) {
      expect(at(room)).toEqual({ shown: ["gpus.util"], width: 91.8, boxes: false });
      const word = { "gpus.util": 96, bars: 22, demo: 32.5 };
      expect(at(room, 0, word)).toEqual({ shown: ["gpus.util"], width: 98, boxes: false });
    }
  });

  test("never fewer figures than with the boxes, and the plan fits", () => {
    for (let room = 92; room < 700; room += 1) {
      const chosen = at(room);
      const withBoxes = planStripFigures({ ...boxed, room }).shown;
      expect(chosen.shown.length).toBeGreaterThanOrEqual(withBoxes.length);
      expect(chosen.boxes).toBe(chosen.shown.length === withBoxes.length);
      expect(chosen.width).toBeLessThanOrEqual(room + 0.1);
    }
  });

  test("the plan at a threshold is the same on every call, growing and shrinking across it", () => {
    // The room at which RAM comes in without the boxes, and with them.
    for (const [threshold, before, after] of [
      [212.1, { count: 2, boxes: true }, { count: 3, boxes: false }],
      [246, { count: 3, boxes: false }, { count: 3, boxes: true }],
    ]) {
      const seen = (room) => {
        const { shown, boxes } = at(room);
        return { count: shown.length, boxes };
      };
      for (let call = 0; call < 5; call += 1) expect(seen(threshold)).toEqual(after);
      const rooms = [threshold - 2, threshold - 0.2, threshold, threshold + 2];
      const growing = rooms.map(seen);
      const shrinking = [...rooms].reverse().map(seen).reverse();
      expect(growing).toEqual([before, before, after, after]);
      expect(shrinking).toEqual(growing);
    }
  });

  test("of the tabs' free room it leaves what the numbers may still grow by", () => {
    expect(at(200, 21).shown).toEqual(at(200).shown);
    expect(at(200, 21 + 12.1).shown).toEqual(["gpus.util", "stat-cpu", "stat-ram"]);
    expect(at(200, 21 + 12).shown).toEqual(["gpus.util", "stat-cpu", "stat-ram"]);
    expect(at(200, 21 + 11).shown).toEqual(["gpus.util", "stat-cpu"]);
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
