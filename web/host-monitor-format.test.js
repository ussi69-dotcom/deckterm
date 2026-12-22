import { describe, expect, test } from "bun:test";
import { describeHostSummary, figureTooltip } from "./host-monitor-format";

const GIB = 1024 * 1024 * 1024;

const card = (index, overrides = {}) => ({
  index,
  name: "Example GPU 48GB",
  utilPercent: 87,
  memoryUsedBytes: 40.75 * GIB,
  memoryTotalBytes: 48 * GIB,
  powerW: 275,
  powerLimitW: 600,
  tempC: 60,
  tempLimitC: 90,
  ...overrides,
});

// A whole answer of four cards; cards and totals can be changed separately,
// because the server computes the totals.
const summary = ({ gpus, totals, ...rest } = {}) => ({
  enabled: true,
  provider: "nvidia-smi",
  quiet: false,
  quietSinceMs: null,
  intervalMs: 5000,
  atMs: 1_000_000,
  stale: false,
  error: null,
  gpus: gpus || [card(0), card(1), card(2, { tempC: 74 }), card(3)],
  totals: {
    count: 4,
    utilPercent: 87,
    busyCount: 4,
    memoryUsedBytes: 163 * GIB,
    memoryTotalBytes: 192 * GIB,
    powerW: 1100,
    powerLimitW: 2400,
    hottestC: 74,
    hottestIndex: 2,
    ...totals,
  },
  host: { cpuPercent: 4, memoryUsedBytes: null, memoryTotalBytes: null, load1: null },
  mayQuiet: false,
  ...rest,
});

const figure = (input, id) =>
  describeHostSummary(input).figures.find((entry) => entry.id === id);

describe("when there is nothing to show", () => {
  test("no answer, the monitor off, and a host without cards give null", () => {
    expect(describeHostSummary(null)).toBeNull();
    expect(describeHostSummary(undefined)).toBeNull();
    expect(describeHostSummary({ enabled: false })).toBeNull();
    expect(describeHostSummary({ ...summary(), provider: "none", gpus: [] })).toBeNull();
    expect(describeHostSummary({ enabled: true })).toBeNull();
  });
});

describe("the four figures", () => {
  test("short values in a fixed order, each with its history series", () => {
    const view = describeHostSummary(summary());
    expect(view.state).toBe("live");
    expect(view.note).toBeNull();
    expect(view.synthetic).toBe(false);
    expect(view.figures.map((f) => [f.id, f.label, f.value, f.level, f.series])).toEqual([
      ["gpu-busy", "GPU", "87%", "normal", "gpus.util"],
      ["gpu-mem", "VRAM", "163/192G", "normal", "gpus.mem"],
      ["gpu-temp", "TEMP", "74°C", "normal", "gpus.temp"],
      ["gpu-power", "PWR", "1.1kW", "normal", "gpus.power"],
    ]);
  });

  test("a figure no card reports is n/a with a reason, never 0", () => {
    const silent = {
      utilPercent: null,
      memoryUsedBytes: null,
      powerW: null,
      tempC: null,
      tempLimitC: null,
    };
    const view = describeHostSummary(
      summary({
        gpus: [card(0, silent)],
        totals: {
          count: 1,
          utilPercent: null,
          busyCount: null,
          memoryUsedBytes: null,
          powerW: null,
          hottestC: null,
          hottestIndex: null,
        },
      }),
    );
    for (const entry of view.figures) {
      expect({ id: entry.id, value: entry.value, level: entry.level }).toEqual({
        id: entry.id,
        value: "n/a",
        level: "normal",
      });
      expect(entry.title).toContain("does not report");
    }
    expect(view.figures[0].bars).toEqual([null]);
    const several = summary({ totals: { utilPercent: null } });
    expect(figure(several, "gpu-busy").title).toBe("None of the cards reports how busy it is.");
  });

  test("a real zero is shown as zero", () => {
    const idle = summary({ totals: { utilPercent: 0, memoryUsedBytes: 0, powerW: 0 } });
    expect(figure(idle, "gpu-busy").value).toBe("0%");
    expect(figure(idle, "gpu-mem").value).toBe("0/192G");
    expect(figure(idle, "gpu-power").value).toBe("0W");
  });

  test("each figure keeps the room of its widest usual value", () => {
    const chars = (total) =>
      describeHostSummary(summary({ totals: { memoryTotalBytes: total === null ? null : total * GIB } })).figures.map(
        (f) => f.chars,
      );
    // "100%", "192/192G", "74°C", "1.1kW"
    expect(chars(192)).toEqual([4, 8, 4, 5]);
    // "9.9/48G" is longer than "48/48G".
    expect(chars(48)[1]).toBe(7);
    expect(chars(1128)[1]).toBe(10);
    expect(chars(null)[1]).toBe(5);
  });

  test("missing totals do not throw", () => {
    const view = describeHostSummary({ ...summary(), totals: undefined });
    expect(view.figures.map((f) => f.value)).toEqual(["n/a", "n/a", "n/a", "n/a"]);
  });
});

describe("busy", () => {
  test("one bar per card, kept between 0 and 100, null for a card that does not report", () => {
    const gpus = [
      card(0, { utilPercent: 100 }),
      card(1, { utilPercent: 0 }),
      card(2, { utilPercent: null }),
      card(3, { utilPercent: 104 }),
    ];
    const busy = figure(summary({ gpus }), "gpu-busy");
    expect(busy.bars).toEqual([100, 0, null, 100]);
    expect(busy.title).toContain("mean of 3 cards");
    expect(busy.title).toContain("Card by card: 100 %, 0 %, n/a, 100 %.");
    expect(busy.title).toContain("Only 3 of 4 cards report it.");
  });

  test("full load is the normal state, not a warning", () => {
    expect(figure(summary({ totals: { utilPercent: 100 } }), "gpu-busy").level).toBe("normal");
  });

  test("the title says what the share means, in whole sentences", () => {
    const { title } = figure(summary(), "gpu-busy");
    expect(title).toStartWith(
      "Busy share 87 %: the part of the last moment in which the cards ran anything, mean of 4 cards.",
    );
    expect(title).toContain("the bars show each card.");
  });

  test("one card has no mean and no comparison", () => {
    const { title } = figure(
      summary({ gpus: [card(0)], totals: { count: 1 } }),
      "gpu-busy",
    );
    expect(title).toBe("Busy share 87 %: the part of the last moment in which the card ran anything.");
  });
});

describe("memory held", () => {
  const held = (used, total = 192) =>
    figure(
      summary({
        totals: { memoryUsedBytes: used * GIB, memoryTotalBytes: total === null ? null : total * GIB },
      }),
      "gpu-mem",
    );

  test("one decimal below 10 GiB, none above", () => {
    expect(held(5.24, 48).value).toBe("5.2/48G");
    expect(held(9.97, 48).value).toBe("10/48G");
    expect(held(162.6).value).toBe("163/192G");
    expect(held(3, 8).value).toBe("3/8G");
  });

  test("warns from 90 %, danger from 98 %", () => {
    expect(held(89.9, 100).level).toBe("normal");
    expect(held(90, 100).level).toBe("warning");
    expect(held(97.9, 100).level).toBe("warning");
    expect(held(98, 100).level).toBe("danger");
  });

  test("a total the cards do not report is left out", () => {
    const entry = held(40, null);
    expect(entry.value).toBe("40G");
    expect(entry.level).toBe("normal");
    expect(entry.title).toContain("do not report how much they have");
  });
});

describe("the hottest card", () => {
  const hot = (tempC, tempLimitC) =>
    figure(
      summary({
        gpus: [card(0), card(1, { tempC, tempLimitC })],
        totals: { count: 2, hottestC: tempC, hottestIndex: 1 },
      }),
      "gpu-temp",
    );

  test("the level follows the margin to the slow-down point when it is known", () => {
    expect(hot(79, 90).level).toBe("normal");
    expect(hot(80, 90).level).toBe("warning");
    expect(hot(86, 90).level).toBe("warning");
    expect(hot(87, 90).level).toBe("danger");
    // A card built for more heat is not in danger at 93.
    expect(hot(93, 110).level).toBe("normal");
  });

  test("without a margin the level follows the temperature", () => {
    expect(hot(84, null).level).toBe("normal");
    expect(hot(85, null).level).toBe("warning");
    expect(hot(92, null).level).toBe("danger");
  });

  test("the title names the card and the degrees left", () => {
    expect(hot(74, 90).title).toBe(
      "Hottest card: card 1 (Example GPU 48GB) at 74 °C, 16 degrees before it slows itself down.",
    );
    expect(hot(89, 90).title).toContain("1 degree before");
    expect(hot(91, 90).title).toContain("past the point where it slows itself down");
    expect(hot(74, null).title).toBe(
      "Hottest card: card 1 (Example GPU 48GB) at 74 °C. It does not report when it would slow itself down.",
    );
  });
});

describe("power", () => {
  const drawn = (powerW, powerLimitW = 2400) =>
    figure(summary({ totals: { powerW, powerLimitW } }), "gpu-power");

  test("watts below a kilowatt, kilowatts with one decimal from there", () => {
    expect(drawn(870).value).toBe("870W");
    expect(drawn(999.6).value).toBe("1.0kW");
    expect(drawn(1149).value).toBe("1.1kW");
  });

  test("running at the limit is normal; more than 5 % above warns; never danger", () => {
    expect(drawn(2400).level).toBe("normal");
    expect(drawn(2520).level).toBe("normal");
    expect(drawn(2521).level).toBe("warning");
    expect(drawn(9000).level).toBe("warning");
    expect(drawn(9000, null).level).toBe("normal");
  });
});

describe("the state of the group", () => {
  const stateOf = (overrides, options) => {
    const { state, note } = describeHostSummary(summary(overrides), options);
    return { state, note };
  };

  test("the quiet switch pauses it, even when the last reading is old or failed", () => {
    expect(stateOf({ quiet: true, stale: true, error: "exited" })).toEqual({
      state: "paused",
      note: "Paused: nothing reads the cards",
    });
  });

  test("an old reading names its age limit, not a time the page cannot know", () => {
    expect(stateOf({ stale: true })).toEqual({
      state: "stale",
      note: "No fresh data for more than 15 s",
    });
    expect(stateOf({ stale: true, intervalMs: undefined }).note).toBe("No fresh data");
  });

  test("a failed read says so", () => {
    expect(stateOf({ error: "no answer" })).toEqual({
      state: "stale",
      note: "The card reader gives no answer",
    });
    expect(stateOf({ stale: true, error: "exited" }).note).toBe(
      "The card reader gives no answer (exited)",
    );
  });

  test("requests nobody answered make any last answer stale", () => {
    expect(stateOf({}, { missedPolls: 3 })).toEqual({
      state: "stale",
      note: "The server did not answer the last 3 requests",
    });
    expect(stateOf({ quiet: true }, { missedPolls: 4 }).state).toBe("stale");
  });
});

describe("figureTooltip", () => {
  test("a live figure is its title alone", () => {
    const view = describeHostSummary(summary());
    expect(figureTooltip(view, view.figures[3])).toBe(view.figures[3].title);
  });

  test("the state comes first, and old figures are called old", () => {
    const view = describeHostSummary(summary({ quiet: true }));
    expect(figureTooltip(view, view.figures[2])).toBe(
      "Paused: nothing reads the cards. These are the last figures read. " + view.figures[2].title,
    );
  });

  test("example figures are called example data", () => {
    const view = describeHostSummary(summary({ provider: "synthetic" }));
    expect(view.synthetic).toBe(true);
    expect(figureTooltip(view, view.figures[0])).toEndWith(
      "These figures are example data, not real cards.",
    );
  });
});
