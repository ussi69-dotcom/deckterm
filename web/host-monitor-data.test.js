import { describe, expect, test } from "bun:test";
import {
  CARD_STYLES,
  ENERGY_PANEL,
  ENGINE_PANEL,
  EXTRA_PANELS,
  FORMATS,
  GROUP_PANELS,
  PANELS,
  RANGES,
  SUMMARY_STYLE,
  axisFor,
  cardStyle,
  cardsNow,
  chartInput,
  chunk,
  keysFor,
  clockText,
  energyKeys,
  energyOver,
  energyPanel,
  concernText,
  engineLine,
  enginePorts,
  eventRows,
  extraPanels,
  groupRows,
  groupsSentence,
  holderLine,
  holderRows,
  holderUsage,
  legendFor,
  limitsFor,
  mergeHistories,
  momentText,
  newestValue,
  panelForSeries,
  nearestInTime,
  readsEngines,
  resolutionText,
  runBand,
  runRows,
  shareOfRange,
  stateLine,
  tellsTokens,
  tellsUsage,
  tierFor,
  tiles,
  unwatchedMark,
  unwatchedText,
  valueAt,
  valueNow,
  watchLine,
} from "./host-monitor-data";

const GIB = 1024 * 1024 * 1024;

const card = (index, overrides = {}) => ({
  index,
  name: "Example GPU 48GB",
  utilPercent: 50,
  memoryUsedBytes: 12 * GIB,
  memoryTotalBytes: 48 * GIB,
  powerW: 100,
  powerLimitW: 300,
  tempC: 50 + index,
  tempLimitC: 90,
  ...overrides,
});

const NO_FIGURES = {
  utilPercent: null,
  memoryUsedBytes: null,
  powerW: null,
  tempC: null,
  tempLimitC: null,
};

const summary = (overrides = {}) => ({
  enabled: true,
  provider: "nvidia-smi",
  quiet: false,
  quietState: "off",
  quietSinceMs: null,
  intervalMs: 5000,
  atMs: 1_000_000,
  stale: false,
  error: null,
  gpus: [0, 1, 2, 3].map((index) => card(index)),
  totals: {
    count: 4,
    utilPercent: 50.4,
    busyCount: 4,
    memoryUsedBytes: 48 * GIB,
    memoryTotalBytes: 192 * GIB,
    powerW: 1234,
    powerLimitW: 1200,
    hottestC: 53,
    hottestIndex: 3,
  },
  host: { cpuPercent: 32.2, memoryUsedBytes: 42 * GIB, memoryTotalBytes: 128 * GIB, load1: 3.236 },
  mayQuiet: true,
  ...overrides,
});

const line = (key, avg, more = {}) => ({ key, kind: "percent", top: 100, limit: null, avg, ...more });

describe("ranges", () => {
  test("seven ranges from five minutes to thirty days, 15 minutes first shown", () => {
    expect(RANGES.map(({ label, seconds }) => [label, seconds])).toEqual([
      ["5 min", 300],
      ["15 min", 900],
      ["1 h", 3600],
      ["6 h", 21600],
      ["24 h", 86400],
      ["7 d", 604800],
      ["30 d", 2592000],
    ]);
    expect(RANGES.filter((range) => range.initial).map((range) => range.seconds)).toEqual([900]);
  });

  // The rule of query() in backend/services/host-monitor-store.ts: samples up
  // to an hour, minutes up to two days, quarters beyond, never more than 720 steps.
  test("the tier, its step and how often it is worth asking again", () => {
    const plan = (seconds, intervalMs) => {
      const { stepS, refreshMs } = tierFor(seconds, intervalMs);
      return [stepS, refreshMs, resolutionText(stepS, intervalMs)];
    };
    expect(RANGES.map(({ seconds }) => plan(seconds, 5000))).toEqual([
      [6, 5000, "5 s samples"],
      [6, 5000, "5 s samples"],
      [6, 5000, "5 s samples"],
      [60, 60_000, "1 min averages"],
      [120, 60_000, "2 min averages"],
      [900, 300_000, "15 min averages"],
      [3600, 300_000, "1 h averages"],
    ]);
    // A sample a second: an hour of them is more than 720 steps.
    expect(plan(300, 1000)).toEqual([1.2, 1000, "1 s samples"]);
    expect(plan(3600, 1000)).toEqual([5, 1000, "5 s averages"]);
    expect(plan(300, 60_000)).toEqual([61, 60_000, "1 min samples"]);
  });
});

// Local times: built from local parts, so the test holds in every time zone.
test("the moment under the cursor in local time, with the day in long ranges", () => {
  const atS = new Date(2026, 1, 3, 14, 22, 5).getTime() / 1000;
  expect(clockText(atS * 1000)).toBe("14:22:05");
  expect(momentText(atS, { stepS: 5, rangeS: 900 })).toBe("14:22:05");
  const onTheMinute = atS - 5;
  expect(momentText(onTheMinute, { stepS: 60, rangeS: 21600 })).toBe("14:22 to 14:23");
  expect(momentText(onTheMinute, { stepS: 900, rangeS: 604800 })).toBe("Tue 3 Feb, 14:22 to 14:37");
});

describe("history keys", () => {
  test("one line per card, one for all cards, or one card; the server's lines always", () => {
    const host = { "host.cpu": ["host.cpu"], "host.mem": ["host.mem"], "host.load": ["host.load"] };
    expect(keysFor({ mode: "cards", cards: [0, 2] })).toEqual({
      "gpus.util": ["gpu.0.util", "gpu.2.util"],
      "gpus.mem": ["gpu.0.mem", "gpu.2.mem"],
      "gpus.temp": ["gpu.0.temp", "gpu.2.temp"],
      "gpus.power": ["gpu.0.power", "gpu.2.power"],
      ...host,
    });
    expect(keysFor({ mode: "summary", cards: [0, 2] })).toEqual({
      "gpus.util": ["gpus.util"],
      "gpus.mem": ["gpus.mem"],
      "gpus.temp": ["gpus.temp"],
      "gpus.power": ["gpus.power"],
      ...host,
    });
    expect(keysFor({ mode: 2, cards: [0, 2] })["gpus.power"]).toEqual(["gpu.2.power"]);
    // Without cards there is nothing to ask about them.
    expect(keysFor({ mode: "summary", cards: [] })).toEqual({
      "gpus.util": [],
      "gpus.mem": [],
      "gpus.temp": [],
      "gpus.power": [],
      ...host,
    });
  });

  test("eight cards make three requests of at most 16 keys", () => {
    const keys = Object.values(keysFor({ mode: "cards", cards: [0, 1, 2, 3, 4, 5, 6, 7] })).flat();
    expect(chunk(keys, 16).map((part) => part.length)).toEqual([16, 16, 3]);
    expect(chunk(keys, 16).flat()).toEqual(keys);
    expect(chunk([], 16)).toEqual([]);
  });

  test("a step may be a fraction of a second", () => {
    const merged = mergeHistories([
      { t: [1.2, 2.4], stepS: 1.2, series: [line("a", [1, 2])] },
      { t: [2.4, 3.6], stepS: 1.2, series: [line("b", [3, 4])] },
    ]);
    expect(merged.t).toEqual([1.2, 2.4, 3.6]);
    expect(merged.series.map((s) => s.avg)).toEqual([
      [1, 2, null],
      [null, 3, 4],
    ]);
  });

  test("answers with the same times are put side by side", () => {
    const merged = mergeHistories([
      { t: [10, 15], stepS: 5, series: [line("a", [1, 2])] },
      { t: [10, 15], stepS: 5, series: [line("b", [3, null])] },
    ]);
    expect(merged.t).toEqual([10, 15]);
    expect(merged.stepS).toBe(5);
    expect(merged.series.map((s) => [s.key, s.avg])).toEqual([
      ["a", [1, 2]],
      ["b", [3, null]],
    ]);
    expect(mergeHistories([])).toEqual({ t: [], stepS: 0, series: [] });
  });

  test("answers a step apart meet on all times, with a gap where one has nothing", () => {
    const merged = mergeHistories([
      { t: [60, 120], stepS: 60, series: [line("a", [1, 2], { min: [0, 1], max: [5, 6] })] },
      { t: [120, 180], stepS: 60, series: [line("b", [3, 4])] },
    ]);
    expect(merged.t).toEqual([60, 120, 180]);
    expect(merged.series[0]).toEqual(line("a", [1, 2, null], { min: [0, 1, null], max: [5, 6, null] }));
    expect(merged.series[1]).toEqual(line("b", [null, 3, 4]));
  });

  // After a restart the server may answer one group of keys in samples and
  // another in minutes. On all times together every minute would stand alone
  // between two gaps and no line would be drawn.
  test("answers of different steps meet on the coarser one", () => {
    const merged = mergeHistories([
      { t: [60, 80, 100, 120, 140], stepS: 20, series: [line("a", [1, 2, 6, null, null])] },
      { t: [0, 60, 120], stepS: 60, series: [line("b", [7, 8, 9])] },
    ]);
    expect(merged.t).toEqual([0, 60, 120]);
    expect(merged.stepS).toBe(60);
    expect(merged.series[0]).toEqual(line("a", [null, 3, null], { min: [null, 1, null], max: [null, 6, null] }));
    expect(merged.series[1].avg).toEqual([7, 8, 9]);
  });

  test("the lowest and highest value of a step leave out what was not reported", () => {
    const { series } = mergeHistories([
      {
        t: [0, 20, 60, 80],
        stepS: 20,
        series: [line("a", [40, 50, 10, 20], { min: [null, 45, null, null], max: [null, -5, null, null] })],
      },
      { t: [0, 60], stepS: 60, series: [line("b", [1, 2])] },
    ]);
    expect(series[0]).toEqual(line("a", [45, 15], { min: [45, null], max: [-5, null] }));
  });

  test("a finer answer keeps a reading whose step only one of the coarser answers has", () => {
    const fine = { t: [100, 120], stepS: 20, series: [line("fine", [5, 7])] };
    const early = { t: [0, 60], stepS: 60, series: [line("early", [1, 2])] };
    const late = { t: [60, 120], stepS: 60, series: [line("late", [3, 4])] };
    for (const answers of [
      [early, late, fine],
      [fine, late, early],
    ]) {
      const merged = mergeHistories(answers);
      expect(merged.t).toEqual([0, 60, 120]);
      expect(Object.fromEntries(merged.series.map(({ key, avg }) => [key, avg]))).toEqual({
        early: [1, 2, null],
        late: [null, 3, 4],
        fine: [null, 5, 7],
      });
    }
  });
});

describe("values of a line", () => {
  const history = {
    t: [0, 5, 10, 15, 20, 25, 30],
    stepS: 5,
    series: [
      line("live", [1, 2, null, 4, 5, 6, null]),
      line("ended", [1, 2, 3, null, null, null, null]),
      line("never", [null, null, null, null, null, null, null]),
    ],
  };
  test("under the cursor: the value, and nothing in a gap or outside", () => {
    expect(valueAt(history, "live", 1)).toBe(2);
    expect(valueAt(history, "live", 2)).toBeNull();
    expect(valueAt(history, "live", 99)).toBeNull();
    expect(valueAt(history, "nobody", 1)).toBeNull();
    expect(valueAt(null, "live", 1)).toBeNull();
  });
  // The step that holds "now" is often still empty, so one empty step is no
  // gap; a line that ended earlier has no newest value.
  test("the newest value is a fresh one or none", () => {
    expect(newestValue(history, "live")).toBe(6);
    expect(newestValue(history, "ended")).toBeNull();
    expect(newestValue(history, "never")).toBeNull();
    expect(newestValue(null, "live")).toBeNull();
  });
});

describe("the seven panels", () => {
  test("names, sentences and the figure of the toolbar each belongs to", () => {
    expect(PANELS.map(({ title, series }) => [title, series])).toEqual([
      ["GPU busy", "gpus.util"],
      ["GPU memory", "gpus.mem"],
      ["Temperature", "gpus.temp"],
      ["Power", "gpus.power"],
      ["Server CPU", "host.cpu"],
      ["Server memory", "host.mem"],
      ["Load", "host.load"],
    ]);
    expect(PANELS.every((panel) => panel.sentence.endsWith("."))).toBe(true);
    expect(panelForSeries("gpus.temp").title).toBe("Temperature");
    expect(panelForSeries("nothing")).toBeNull();
  });

  test("units", () => {
    const texts = (id, ...values) => values.map((value) => panelForSeries(id).format(value));
    expect(texts("gpus.util", 0, 49.6, null)).toEqual(["0%", "50%", "n/a"]);
    expect(texts("gpus.mem", 0, 9.94 * GIB, 9.96 * GIB, 21.3 * GIB)).toEqual(["0 GiB", "9.9 GiB", "10 GiB", "21 GiB"]);
    expect(texts("gpus.power", 298.4, 999.4, 999.6, 1234)).toEqual(["298 W", "999 W", "1.00 kW", "1.23 kW"]);
    expect(texts("gpus.temp", 73.6)).toEqual(["74 °C"]);
    expect(texts("host.load", 3.236)).toEqual(["3.24"]);
  });

  test("the value now, for all cards and for one", () => {
    const now = (mode, s = summary()) => PANELS.map((panel) => valueNow(panel, s, mode));
    const host = ["32%", "42 / 128 GiB", "3.24"];
    expect(now("cards")).toEqual(["Mean 50%", "48 / 192 GiB", "Hottest 53 °C · GPU 3", "Total 1.23 kW", ...host]);
    expect(now("summary")).toEqual(now("cards"));
    expect(now(1)).toEqual(["GPU 1 · 50%", "GPU 1 · 12 / 48 GiB", "GPU 1 · 51 °C", "GPU 1 · 100 W", ...host]);
    expect(now(7).slice(0, 4)).toEqual(["GPU 7 · n/a", "GPU 7 · n/a", "GPU 7 · n/a", "GPU 7 · n/a"]);
    expect(now("cards", null)).toEqual(Array(7).fill("n/a"));
    // One card alone is neither a mean nor a total.
    const one = summary({ gpus: [card(0)], totals: { ...summary().totals, count: 1, hottestIndex: 0 } });
    expect(now("cards", one).slice(0, 4)).toEqual(["50%", "48 / 192 GiB", "53 °C", "1.23 kW"]);
  });

  test("used memory without a known total says so", () => {
    const s = summary({ host: { cpuPercent: null, memoryUsedBytes: 42 * GIB, memoryTotalBytes: null, load1: null } });
    expect(valueNow(panelForSeries("host.mem"), s, "cards")).toBe("42 GiB");
    expect(valueNow(panelForSeries("host.cpu"), s, "cards")).toBe("n/a");
  });
});

describe("limits and axes", () => {
  const at = (id, s, mode = "cards", highlighted = null) =>
    limitsFor(panelForSeries(id), { summary: s, mode, highlighted }).map(({ value, label }) => [value, label]);

  test("a limit all shown cards share is drawn once", () => {
    expect(at("gpus.power", summary())).toEqual([[300, "Limit 300 W"]]);
    expect(at("gpus.temp", summary())).toEqual([[90, "Slows down at 90 °C"]]);
    expect(at("gpus.mem", summary())).toEqual([[48 * GIB, "Capacity 48 GiB"]]);
    expect(at("host.mem", summary())).toEqual([[128 * GIB, "Capacity 128 GiB"]]);
    expect(at("gpus.util", summary())).toEqual([]);
    expect(at("host.load", summary())).toEqual([]);
    expect(at("gpus.power", null)).toEqual([]);
  });

  test("different limits: only the highlighted card's, with its number", () => {
    const mixed = summary({ gpus: [card(0), card(1, { powerLimitW: 250 }), card(2, { powerLimitW: null })] });
    expect(at("gpus.power", mixed)).toEqual([]);
    expect(at("gpus.power", mixed, "cards", 1)).toEqual([[250, "GPU 1: limit 250 W"]]);
    expect(at("gpus.power", mixed, "cards", 2)).toEqual([]);
    expect(at("gpus.power", mixed, 1)).toEqual([[250, "Limit 250 W"]]);
    // A card that reports no limit does not hide the one the others share.
    const silent = summary({ gpus: [card(0), card(1, { tempLimitC: null })] });
    expect(at("gpus.temp", silent)).toEqual([[90, "Slows down at 90 °C"]]);
  });

  test("the summary line gets the limits that hold for it", () => {
    expect(at("gpus.power", summary(), "summary")).toEqual([[1200, "Limit 1.20 kW"]]);
    expect(at("gpus.mem", summary(), "summary")).toEqual([[192 * GIB, "Capacity 192 GiB"]]);
    // A card without a limit: the total has it, and no line stands for all.
    const some = summary({ gpus: [card(0), card(1, { powerLimitW: null })], totals: { ...summary().totals, count: 2, powerW: 350, powerLimitW: null } });
    expect(at("gpus.power", some, "summary")).toEqual([]);
    expect(valueNow(panelForSeries("gpus.power"), some, "summary")).toBe("Total 350 W");
    // The hottest card's line may belong to any card: the lowest point counts.
    const mixed = summary({ gpus: [card(0), card(1, { tempLimitC: 83 })] });
    expect(at("gpus.temp", mixed, "summary")).toEqual([[83, "First card slows down at 83 °C"]]);
  });

  test("the axis: 0 to 100, 0 to the capacity shown, or automatic with the limit in view", () => {
    const axis = (id, mode = "cards", s = summary()) => axisFor(panelForSeries(id), { summary: s, mode });
    expect(axis("gpus.util")).toEqual({ min: 0, max: 100 });
    expect(axis("host.cpu")).toEqual({ min: 0, max: 100 });
    const mixed = summary({ gpus: [card(0), card(1, { memoryTotalBytes: 80 * GIB })] });
    expect(axis("gpus.mem", "cards", mixed)).toEqual({ min: 0, max: 80 * GIB });
    expect(axis("gpus.mem", 0, mixed)).toEqual({ min: 0, max: 48 * GIB });
    expect(axis("gpus.mem", "summary")).toEqual({ min: 0, max: 192 * GIB });
    expect(axis("host.mem")).toEqual({ min: 0, max: 128 * GIB });
    expect(axis("gpus.power")).toEqual({ min: 0, max: null });
    expect(axis("host.load")).toEqual({ min: 0, max: null });
    // A card is never as cold as the room's zero: the lines get the space.
    expect(axis("gpus.temp")).toEqual({ min: 20, max: null });
    // Nothing known of the capacity: the axis follows the values.
    expect(axis("gpus.mem", "cards", null)).toEqual({ min: 0, max: null });
  });
});

describe("what a chart is given", () => {
  const history = {
    t: [0, 60],
    stepS: 60,
    series: [
      { key: "gpu.0.mem", avg: [12 * GIB, null], min: [6 * GIB, null], max: [24 * GIB, null] },
      { key: "gpu.0.power", avg: [100, 310] },
    ],
  };
  const chart = (series, keys, more = {}) =>
    chartInput(panelForSeries(series), { keys, history, summary: summary(), mode: "cards", ...more });

  test("the lines with their looks, the axis, the limit and the shared cursor", () => {
    const { format, ...input } = chart("gpus.power", ["gpu.0.power", "gpu.1.power"], { highlighted: 1 });
    expect(input).toEqual({
      t: [0, 60],
      series: [
        { key: "gpu.0.power", label: "GPU 0", color: "--chart-gpu-0", dash: [], width: 1.5, values: [100, 310] },
        // The history does not know this card: a line without a reading.
        { key: "gpu.1.power", label: "GPU 1", color: "--chart-gpu-1", dash: [9, 4], width: 1.5, values: [null, null] },
      ],
      yMin: 0,
      yMax: 341,
      top: 341,
      // The name is written beside the chart: inside it, it would lie over lines.
      limits: [{ value: 300, label: "" }],
      syncKey: "host-monitor",
      highlight: "gpu.1.power",
    });
    expect(format(1500)).toBe("1.50 kW");
  });

  test("an automatic top leaves a tenth of room and never sinks below the one before", () => {
    const top = (more) => chart("gpus.power", ["gpu.0.power"], more).yMax;
    expect(top()).toBe(341);
    expect(top({ top: 500 })).toBe(500);
    expect(top({ top: 200 })).toBe(341);
    // The limit of every card shown counts, so that the axis stays where it is
    // while the pointer moves from card to card.
    const mixed = summary({ gpus: [card(0), card(1, { powerLimitW: 400 })] });
    expect(top({ summary: mixed })).toBe(440);
    expect(top({ summary: mixed, mode: 0 })).toBe(341);
    // An averaged step counts with its highest value.
    const averaged = { t: [0], stepS: 60, series: [{ key: "host.load", avg: [1], min: [0], max: [20] }] };
    expect(chart("host.load", ["host.load"], { history: averaged }).yMax).toBe(22);
    // Nothing to draw: an axis with sensible labels, and nothing to hold on to.
    const empty = { history: { t: [0], stepS: 6, series: [] }, summary: null };
    expect(chart("host.load", ["host.load"], empty)).toMatchObject({ yMax: 1, top: null });
    expect(chart("gpus.temp", ["gpu.0.temp"], empty)).toMatchObject({ yMin: 20, yMax: 100, top: null });
    expect(chart("gpus.mem", ["gpu.0.mem"], empty)).toMatchObject({ yMax: 1, top: null });
  });

  // The library puts its labels at round numbers of what it is given: round
  // GiB, not round bytes.
  test("memory is drawn in GiB", () => {
    const input = chart("gpus.mem", ["gpu.0.mem"]);
    expect(input.series[0]).toMatchObject({ values: [12, null], min: [6, null], max: [24, null] });
    expect(input).toMatchObject({ yMax: 48, limits: [{ value: 48, label: "" }], highlight: null });
    expect(input.top).toBeNull();
    expect(input.format(20)).toBe("20 GiB");
  });
});

describe("legend", () => {
  const history = {
    t: [0, 5],
    stepS: 5,
    series: [line("gpu.0.util", [10, 20]), line("gpu.1.util", [null, 40]), line("gpus.util", [5, 30])],
  };
  const legend = (keys, index) =>
    legendFor(panelForSeries("gpus.util"), { keys, history, index }).map(({ mark, label, text }) => [mark, label, text]);

  test("each line with its mark and its value under the cursor, else the newest", () => {
    expect(legend(["gpu.0.util", "gpu.1.util"], 0)).toEqual([
      ["●", "GPU 0", "10%"],
      ["■", "GPU 1", "n/a"],
    ]);
    expect(legend(["gpu.0.util", "gpu.1.util"], null)).toEqual([
      ["●", "GPU 0", "20%"],
      ["■", "GPU 1", "40%"],
    ]);
    expect(legend(["gpus.util"], null)).toEqual([["—", "All cards, mean", "30%"]]);
  });

  test("averages come with the lowest and highest value of the step", () => {
    const averaged = {
      t: [0],
      stepS: 60,
      series: [line("gpu.0.util", [50], { min: [10], max: [90] }), line("gpu.1.util", [50], { min: [50], max: [50] })],
    };
    const spans = legendFor(panelForSeries("gpus.util"), {
      keys: ["gpu.0.util", "gpu.1.util", "gpu.2.util"],
      history: averaged,
      index: 0,
    }).map((entry) => entry.span);
    expect(spans).toEqual(["10% to 90%", "", ""]);
  });
});

describe("the state line", () => {
  const state = (overrides, options = {}) => stateLine(summary(overrides), { nowMs: 1_003_000, ...options });

  test("live, with the age of the newest reading", () => {
    expect(state({})).toEqual({ kind: "live", text: "Live · 3 s ago", demo: false });
    expect(state({ provider: "synthetic" }).demo).toBe(true);
    // The clocks of the server and the browser differ: no age is better than a wrong one.
    expect(state({ atMs: 2_000_000 }).text).toBe("Live");
    expect(state({}, { nowMs: 1_100_000 }).text).toBe("Live");
  });

  test("paused is said only for a stop the server confirms", () => {
    const kinds = ["on", "stopping", "failed"].map((quietState) => {
      const { kind, text } = state({ quiet: true, quietState });
      return [kind, text];
    });
    expect(kinds).toEqual([
      ["paused", "GPU sampling paused"],
      ["pausing", "Pausing GPU sampling"],
      ["cannot-stop", "Cannot stop the reader: it may still be reading the cards"],
    ]);
  });

  test("a pause asked for without word of the reader is no pause yet", () => {
    expect(state({ quiet: true, quietState: undefined }).kind).toBe("pausing");
    expect(state({ quiet: false, quietState: undefined }).kind).toBe("live");
  });

  test("no fresh data, with its age when the clocks allow it", () => {
    expect(state({ stale: true }, { nowMs: 1_040_000 })).toMatchObject({
      kind: "stale",
      text: "No fresh data for 40 s",
    });
    expect(state({ stale: true }, { nowMs: 1_600_000 }).text).toBe("No fresh data for 10 min");
    expect(state({ stale: true }, { nowMs: 900_000 }).text).toBe("No fresh data for more than 15 s");
    expect(state({ error: "timeout" })).toMatchObject({
      kind: "stale",
      text: "The card reader gives no answer (timeout)",
    });
  });

  test("requests the server did not answer count from the third on", () => {
    expect(state({}, { missedPolls: 2 }).kind).toBe("live");
    expect(state({}, { missedPolls: 3 })).toMatchObject({
      kind: "stale",
      text: "The server did not answer the last 3 requests",
    });
    // Before the first answer there is nothing to call old.
    expect(stateLine(null, { missedPolls: 3 })).toMatchObject({ kind: "loading", text: "The server does not answer. Trying again." });
  });

  test("before the first answer, before the first reading and without cards", () => {
    expect(stateLine(null, {})).toEqual({ kind: "loading", text: "Loading", demo: false });
    expect(state({ atMs: null, gpus: [card(0, NO_FIGURES)] })).toMatchObject({
      kind: "waiting",
      text: "Waiting for the first reading",
    });
    // The source is there and has not named a card yet: nothing says "none".
    expect(state({ atMs: null, gpus: [] }).kind).toBe("waiting");
    expect(state({ atMs: null, gpus: [], quiet: true, quietState: "on" }).kind).toBe("paused");
    expect(state({ provider: "none", gpus: [], atMs: null })).toEqual({
      kind: "none",
      text: "No cards found on this server",
      demo: false,
    });
    // The server's own figures go on being read, so missed polls still show.
    expect(state({ provider: "none", gpus: [], atMs: null }, { missedPolls: 3 }).kind).toBe("stale");
  });
});

describe("tiles", () => {
  test("a card's figures with their limits", () => {
    const [tile] = tiles(summary({ gpus: [card(2, { utilPercent: 96.4, powerW: 298, tempC: 74 })] }));
    expect(tile).toMatchObject({
      index: 2,
      label: "GPU 2",
      name: "Example GPU 48GB",
      mark: "▲",
      token: "--chart-gpu-2",
      busy: { text: "96%", share: 96.4 },
      memory: { text: "12 / 48 GiB", share: 25 },
      temperature: { text: "74 °C", limit: "slows at 90 °C" },
      power: { text: "298 / 300 W" },
      live: true,
    });
  });

  test("n/a for anything a card does not report, never zero", () => {
    const [partly, silent] = tiles(
      summary({
        gpus: [card(0, { tempC: null, tempLimitC: null, powerLimitW: null, memoryTotalBytes: null }), card(1, NO_FIGURES)],
      }),
    );
    expect(partly).toMatchObject({
      memory: { text: "12 GiB", share: null },
      temperature: { text: "n/a", limit: "" },
      power: { text: "100 W" },
      live: true,
    });
    expect(silent).toMatchObject({
      busy: { text: "n/a", share: null },
      memory: { text: "n/a / 48 GiB", share: null },
      temperature: { text: "n/a", limit: "" },
      power: { text: "n/a / 300 W" },
      live: false,
    });
  });

  test("a share stays inside its bar, and watts and kilowatts keep their own units", () => {
    const [tile] = tiles(summary({ gpus: [card(0, { utilPercent: 104, powerW: 980, powerLimitW: 1200 })] }));
    expect(tile.busy.share).toBe(100);
    expect(tile.power.text).toBe("980 W / 1.20 kW");
  });

  test("one to eight cards, each with its own mark, in the order of their numbers", () => {
    const eight = tiles(summary({ gpus: [7, 6, 5, 4, 3, 2, 1, 0].map((index) => card(index)) }));
    expect(eight.map((tile) => tile.index)).toEqual([0, 1, 2, 3, 4, 5, 6, 7]);
    expect(eight.map((tile) => tile.mark).join("")).toBe("●■▲◆✚×▼⬡");
    expect(tiles(null)).toEqual([]);
    expect(tiles(summary({ provider: "none", gpus: [] }))).toEqual([]);
  });
});

// The list of the example provider's busy phase.
const holder = (overrides = {}) => ({
  id: "c:3f2a9c1d7b4e",
  kind: "container",
  container: "3f2a9c1d7b4e",
  account: "root",
  own: false,
  startedAtS: 1_000_000 - 11_100,
  engine: "vLLM",
  model: "example-org/example-model-70b",
  program: "python3",
  settings: [
    { name: "tensor-parallel-size", value: "2" },
    { name: "port", value: "8000" },
  ],
  enginePort: 8000,
  cards: [
    { index: 0, memoryUsedBytes: 41 * GIB, processes: 1 },
    { index: 1, memoryUsedBytes: 40.5 * GIB, processes: 1 },
  ],
  ...overrides,
});
const plain = (overrides = {}) =>
  holder({
    id: "p:4242:77",
    kind: "process",
    container: null,
    account: "demo",
    own: true,
    engine: null,
    model: null,
    program: "python",
    settings: [],
    enginePort: null,
    cards: [{ index: 3, memoryUsedBytes: 6 * GIB, processes: 1 }],
    ...overrides,
  });
const holders = (...list) => ({ atMs: 1_000_000_000, list });

describe("who holds a card, in a tile's line", () => {
  const text = (value, index = 0, options) => holderLine(value, index, options)?.text;

  test("no line from a server that does not say, n/a when it does not know", () => {
    expect(holderLine(undefined, 0)).toBeNull();
    expect(holderLine(null, 0)).toEqual({ text: "n/a", title: "", spoken: "held by n/a" });
  });

  test("free only when the list is known and nobody in it has the card", () => {
    expect(holderLine(holders(), 0)).toEqual({ text: "Free", title: "", spoken: "free" });
    expect(text(holders(holder()), 2)).toBe("Free");
    expect(text(holders(holder()), 1)).toBe("vLLM · example-model-70b");
  });

  test("a card in use that no listed process holds is not called free", () => {
    const reports = (memoryUsedBytes, utilPercent) => holderLine(holders(), 0, { memoryUsedBytes, utilPercent });
    for (const memory of [undefined, null, 0, GIB - 1]) {
      for (const busy of [undefined, null, 0]) expect(reports(memory, busy).text).toBe("Free");
    }
    // Memory alone, both, and busy alone: the list is read less often than the
    // figures, so it may be older than the work.
    for (const [memory, busy] of [[GIB, 0], [44 * GIB, null], [44 * GIB, 95], [GIB / 2, 95], [null, 1]]) {
      expect(reports(memory, busy)).toEqual({
        text: "No process listed",
        title: "This card is in use, but no process is listed for it.",
        spoken: "in use, but no process is listed",
      });
    }
    // A listed holder and a list that is not known come first.
    const inUse = { memoryUsedBytes: 44 * GIB, utilPercent: 95 };
    expect(text(holders(holder()), 0, inUse)).toBe("vLLM · example-model-70b");
    expect(text(null, 0, inUse)).toBe("n/a");
  });

  test("the tile names the model without what stands before its last slash", () => {
    const line = (model) => holderLine(holders(holder({ model })), 0);
    expect(line("/data/models/example-model/")).toMatchObject({
      text: "vLLM · example-model",
      title: "vLLM · /data/models/example-model/",
    });
    expect(line("example-model-q4.gguf").text).toBe("vLLM · example-model-q4.gguf");
    expect(line("/").text).toBe("vLLM · /");
  });

  test("a card that is missing from the reading is not called free", () => {
    expect(text(holders(), 0, { missing: true })).toBe("n/a");
    expect(text(holders(holder()), 0, { missing: true })).toBe("vLLM · example-model-70b");
  });

  test("what is known of the holder: engine, program, container", () => {
    const of = (value) => text(holders({ ...value, cards: [{ index: 0, memoryUsedBytes: 1, processes: 1 }] }));
    expect(of(holder({ model: null }))).toBe("vLLM");
    expect(of(plain())).toBe("python · demo");
    expect(of(plain({ account: null }))).toBe("python");
    expect(of(holder({ engine: null, model: null }))).toBe("python3 · root");
    expect(of(holder({ engine: null, model: null, program: null }))).toBe("Container 3f2a9c1d7b4e");
    expect(of(plain({ program: null }))).toBe("Process · demo");
    expect(of(plain({ program: null, account: null }))).toBe("Process");
  });

  test("the title and the spoken line are the full text", () => {
    expect(holderLine(holders(holder()), 0)).toEqual({
      text: "vLLM · example-model-70b",
      title: "vLLM · example-org/example-model-70b",
      spoken: "held by vLLM · example-org/example-model-70b",
    });
  });

  test("several on one card are counted, and named in the title", () => {
    const shared = holders(holder(), plain({ cards: [{ index: 0, memoryUsedBytes: null, processes: 2 }] }));
    expect(holderLine(shared, 0)).toEqual({
      text: "2 holders",
      title: "2 holders: vLLM · example-org/example-model-70b; python · demo",
      spoken: "held by vLLM · example-org/example-model-70b; python · demo",
    });
    expect(text(shared, 1)).toBe("vLLM · example-model-70b");
  });
});

describe("the rows of the holders' table", () => {
  test("none when the list is absent, not known or empty", () => {
    expect([undefined, null, holders()].map((value) => holderRows(value))).toEqual([[], [], []]);
  });

  test("a container on two cards, with everything known", () => {
    expect(holderRows(holders(holder()))).toEqual([
      {
        id: "c:3f2a9c1d7b4e",
        who: "vLLM",
        model: "example-org/example-model-70b",
        cards: [
          { index: 0, label: "GPU 0", mark: "●", token: "--chart-gpu-0", memory: "41 GiB" },
          { index: 1, label: "GPU 1", mark: "■", token: "--chart-gpu-1", memory: "41 GiB" },
        ],
        memory: "82 GiB",
        account: "root",
        own: false,
        container: "3f2a9c1d7b4e",
        running: "3 h 5 min",
        settings: [
          { name: "tensor-parallel-size", value: "2" },
          { name: "port", value: "8000" },
        ],
      },
    ]);
  });

  test("a plain process has no container; what is not known is n/a", () => {
    expect(holderRows(holders(plain()))[0]).toMatchObject({
      who: "python",
      model: "n/a",
      account: "demo",
      own: true,
      container: "–",
      memory: "6 GiB",
      settings: [],
    });
    const unknown = plain({ program: null, account: null, own: false, startedAtS: null });
    expect(holderRows(holders(unknown))[0]).toMatchObject({ who: "Process", account: "n/a", running: "n/a" });
    const bare = holder({ engine: null, program: null, model: null });
    expect(holderRows(holders(bare))[0].who).toBe("Container 3f2a9c1d7b4e");
  });

  test("memory of one card not reported: no total that would be too small", () => {
    const cards = [
      { index: 0, memoryUsedBytes: 41 * GIB, processes: 1 },
      { index: 1, memoryUsedBytes: null, processes: 1 },
    ];
    const [row] = holderRows(holders(holder({ cards })));
    expect(row.cards.map(({ memory }) => memory)).toEqual(["41 GiB", "n/a"]);
    expect(row.memory).toBe("n/a");
  });

  test("the running time in plain words, by the server's own clock", () => {
    const running = (seconds) => holderRows(holders(plain({ startedAtS: 1_000_000 - seconds })))[0].running;
    expect([-2, 0, 59, 60, 720, 3600, 11_100, 86_399, 86_400, 187_200].map(running)).toEqual([
      "under 1 min",
      "under 1 min",
      "under 1 min",
      "1 min",
      "12 min",
      "1 h",
      "3 h 5 min",
      "23 h 59 min",
      "1 d",
      "2 d 4 h",
    ]);
  });

  test("in the order of their first card, whatever the order of the answer", () => {
    const second = holder({ id: "c:b", cards: [{ index: 0, memoryUsedBytes: 1, processes: 1 }] });
    const first = holder({ id: "c:a", cards: [{ index: 0, memoryUsedBytes: 1, processes: 1 }] });
    const ids = (...list) => holderRows(holders(...list)).map(({ id }) => id);
    expect(ids(plain(), second, first)).toEqual(["c:a", "c:b", "p:4242:77"]);
    expect(ids(first, plain(), second)).toEqual(["c:a", "c:b", "p:4242:77"]);
  });
});

test("colours, marks and dashes: a token per card, four dash patterns, one summary line", () => {
  expect(CARD_STYLES.map((style) => style.token)).toEqual([0, 1, 2, 3, 4, 5, 6, 7].map((i) => `--chart-gpu-${i}`));
  const dashes = CARD_STYLES.map((style) => JSON.stringify(style.dash));
  expect(dashes[0]).toBe("[]");
  expect(new Set(dashes.slice(0, 4)).size).toBe(4);
  expect(dashes.slice(4)).toEqual(dashes.slice(0, 4));
  expect(SUMMARY_STYLE).toEqual({ token: "--chart-summary", mark: "—", dash: [], width: 3 });
  // A ninth card wears the first one's again, and its number tells them apart.
  expect(cardStyle(8)).toEqual(CARD_STYLES[0]);
});

// A quarter of an hour that ends at half past two.
const at = (hour, minute, second = 0, day = 22) => new Date(2026, 11, day, hour, minute, second).getTime() / 1000;
const TO_S = at(14, 30);
const FROM_S = TO_S - 900;
const run = (overrides = {}) => ({
  id: "c:one",
  kind: "container",
  container: "3f2a9c1d7b4e",
  account: "root",
  own: false,
  engine: "vLLM",
  model: "example-org/example-model-70b",
  program: "python3",
  settings: [],
  enginePort: null,
  cards: [0],
  startedAtS: null,
  firstSeenS: at(14, 18),
  lastSeenS: at(14, 23, 45),
  endedAtS: at(14, 24),
  endedUnseen: false,
  peakMemoryBytes: 41 * GIB,
  ...overrides,
});
const answerOf = (runs, overrides = {}) => ({ fromS: FROM_S, toS: TO_S, runs, truncated: false, unknown: [], ...overrides });
const bandOf = (runs, { cards = [0, 1], ...overrides } = {}) =>
  runBand(answerOf(runs, overrides), { cards, rangeS: 900 });
const held = { endedAtS: null, lastSeenS: TO_S - 5 };

describe("the band of runs", () => {
  test("a run inside the range: its place, its label and its full text", () => {
    const { lanes, fromText, toText, note, empty, unread } = bandOf([run()]);
    expect(lanes.map(({ index, label, mark, token }) => [index, label, mark, token])).toEqual([
      [0, "GPU 0", "●", "--chart-gpu-0"],
      [1, "GPU 1", "■", "--chart-gpu-1"],
    ]);
    expect(lanes[0].segments).toEqual([
      {
        key: `c:one@${at(14, 18)}`,
        left: 20,
        width: 40,
        row: 0,
        state: "ended",
        before: false,
        label: "vLLM · example-model-70b",
        text: "vLLM · example-org/example-model-70b on GPU 0. From 14:18:00 to 14:24:00, for 6 min.",
      },
    ]);
    expect(lanes[1]).toMatchObject({ segments: [], unread: [], rows: 1 });
    expect([fromText, toText, note, empty, unread]).toEqual(["14:15:00", "14:30:00", "", "", false]);
  });

  test("a run seen before the range begins at the left edge and says so", () => {
    const [{ segments }] = bandOf([run({ firstSeenS: at(13, 0) })]).lanes;
    expect(segments[0]).toMatchObject({ left: 0, width: 60, before: true });
    expect(segments[0].text).toBe(
      "vLLM · example-org/example-model-70b on GPU 0. From 13:00:00 to 14:24:00, for 1 h 24 min. Began before this range.",
    );
  });

  test("a run that is still held reaches the right edge", () => {
    const [{ segments }] = bandOf([run(held)]).lanes;
    expect(segments[0]).toMatchObject({ left: 20, width: 80, state: "running" });
    expect(segments[0].text).toEndWith("Since 14:18:00, for 12 min, still running.");
  });

  test("the holder's own start is named when it is older than the monitor's first sight", () => {
    const own = (startedAtS) => bandOf([run({ ...held, startedAtS })]).lanes[0].segments[0];
    const older = own(at(9, 0, 0, 20));
    // The place stays the monitor's own sight.
    expect(older.left).toBe(20);
    expect(older.text).toEndWith("Since 20 Dec, 09:00, for 2 d 5 h, still running. First seen 14:18:00.");
    // Within a minute it is the same moment, and a start that is younger is not believed.
    expect(own(at(14, 17, 50)).text).toEndWith("Since 14:17:50, for 12 min, still running.");
    expect(own(at(14, 20)).text).toEndWith("Since 14:18:00, for 12 min, still running.");
  });

  test("a run that ended unseen reaches to where it was last seen, and into the unread stretch", () => {
    const gap = { fromS: at(14, 21), toS: at(14, 27) };
    const { lanes, unread } = bandOf(
      [run({ lastSeenS: gap.fromS, endedAtS: gap.toS, endedUnseen: true })],
      { unknown: [gap] },
    );
    expect(lanes[0].segments[0]).toMatchObject({ left: 20, width: 20, state: "unseen" });
    expect(lanes[0].segments[0].text).toEndWith(
      "From 14:18:00, last seen 14:21:00, for at least 3 min, ended while nothing was read.",
    );
    // Every lane says that nothing was read.
    expect(unread).toBe(true);
    for (const lane of lanes) {
      expect(lane.unread).toEqual([{ left: 40, width: 40, text: "Nothing was read from 14:21:00 to 14:27:00." }]);
    }
  });

  test("a run seen once and gone unseen has a place and claims no length", () => {
    const once = run({ lastSeenS: at(14, 18), endedUnseen: true });
    const [segment] = bandOf([once]).lanes[0].segments;
    expect([segment.left, segment.width]).toEqual([20, 0]);
    expect(segment.text).toEndWith("From 14:18:00, last seen 14:18:00, ended while nothing was read.");
    const [soon] = bandOf([{ ...once, lastSeenS: at(14, 18, 30) }]).lanes[0].segments;
    expect(soon.text).toContain("for at least 30 s,");
  });

  test("while nothing is read an open run ends where knowledge ends", () => {
    const unknown = [{ fromS: at(14, 24), toS: TO_S }];
    const [{ segments, unread }] = bandOf([run({ endedAtS: null, lastSeenS: at(14, 24) })], { unknown }).lanes;
    expect(segments[0]).toMatchObject({ left: 20, width: 40, state: "unread" });
    expect(segments[0].text).toEndWith("From 14:18:00, last seen 14:24:00, for at least 6 min, nothing was read since.");
    expect(unread).toMatchObject([{ left: 60, width: 40 }]);
    // An earlier stretch it lived through takes nothing from it.
    const through = bandOf([run(held)], { unknown: [{ fromS: at(14, 20), toS: at(14, 22) }] });
    expect(through.lanes[0].segments[0]).toMatchObject({ left: 20, width: 80, state: "running" });
  });

  test("a run on two cards is on both lanes, under one key", () => {
    const { lanes } = bandOf([run({ cards: [0, 2] })], { cards: [0, 1, 2] });
    expect(lanes.map(({ segments }) => segments.length)).toEqual([1, 0, 1]);
    expect(lanes[0].segments).toEqual(lanes[2].segments);
    expect(lanes[0].segments[0].text).toContain(" on GPU 0 and GPU 2. ");
    const three = bandOf([run({ cards: [0, 1, 3] })]);
    expect(three.lanes[0].segments[0].text).toContain(" on GPU 0, GPU 1 and GPU 3. ");
  });

  test("two runs in a row share a row of the lane; two at the same time do not", () => {
    const first = run();
    const second = run({ id: "c:two", firstSeenS: first.endedAtS, ...held });
    const rows = (...runs) => {
      const [lane] = bandOf(runs).lanes;
      return [lane.rows, lane.segments.map(({ key, row }) => [key.split("@")[0], row])];
    };
    expect(rows(first, second)).toEqual([1, [["c:one", 0], ["c:two", 0]]]);
    const beside = run({ id: "p:three", firstSeenS: at(14, 20), ...held });
    expect(rows(first, beside, { ...second, id: "c:two" })).toEqual([2, [["c:one", 0], ["p:three", 1], ["c:two", 0]]]);
    // The same id seen again later is another run.
    const again = run({ firstSeenS: at(14, 26), ...held });
    expect(new Set(bandOf([first, again]).lanes[0].segments.map(({ key }) => key)).size).toBe(2);
  });

  test("the label is the tile's line of the holder", () => {
    const label = (overrides) => bandOf([run(overrides)]).lanes[0].segments[0].label;
    const bare = { engine: null, model: null };
    expect(label({ model: null })).toBe("vLLM");
    expect(label({ ...bare, account: null })).toBe("python3");
    expect(label({ ...bare, program: null })).toBe("Container 3f2a9c1d7b4e");
    expect(label({ ...bare, program: null, kind: "process", container: null, account: null })).toBe("Process");
  });

  test("the lanes take the charts' range: later than the answer, the open ends go on", () => {
    const open = { cards: [0], rangeS: 900, fromS: FROM_S + 30, toS: TO_S + 30 };
    const running = runBand(answerOf([run(held)]), open).lanes[0].segments[0];
    expect(running.left + running.width).toBe(100);
    const paused = answerOf([], { unknown: [{ fromS: at(14, 0), toS: TO_S }] });
    expect(runBand(paused, open).lanes[0].unread).toMatchObject([{ left: 0, width: 100 }]);
    // A long range ends minutes after an answer that still holds.
    expect(runBand(answerOf([run(held)]), { ...open, toS: TO_S + 330 }).lanes[0]).toMatchObject({ unread: [], segments: [{ state: "running" }] });
    // An old one says nothing about the time since.
    const [old] = runBand(answerOf([run(held)]), { ...open, toS: TO_S + 330, old: true }).lanes;
    expect(old.unread).toMatchObject([{ width: 27.5 }]);
    expect(old.segments[0]).toMatchObject({ state: "unread", width: 60 });
  });

  test("what lies outside the range is left out", () => {
    const before = run({ firstSeenS: at(13, 0), lastSeenS: at(14, 14), endedAtS: at(14, 20), endedUnseen: true });
    const stretches = [{ fromS: at(13, 0), toS: FROM_S }, { fromS: at(14, 10), toS: at(14, 18) }];
    const [lane] = bandOf([before], { unknown: stretches }).lanes;
    expect(lane.segments).toEqual([]);
    expect(lane.unread).toEqual([{ left: 0, width: 20, text: "Nothing was read from 14:10:00 to 14:18:00." }]);
  });

  test("no run says so in one line; an unread stretch is not an empty range", () => {
    expect(bandOf([]).empty).toBe("No run in this range");
    expect(bandOf([run()], { cards: [1] }).empty).toBe("No run on GPU 1 in this range");
    expect(bandOf([], { unknown: [{ fromS: at(14, 20), toS: at(14, 22) }] }).empty).toBe("");
  });

  test("an open run of an old answer ends where the answer did", () => {
    const later = (seconds, unknown = []) =>
      runBand(answerOf([run(held)], { unknown }), { cards: [0], rangeS: 900, fromS: FROM_S, toS: TO_S + seconds, old: true });
    const [far] = later(100).lanes;
    // It ends where the answer did, and the rest was not read.
    expect(far.segments[0]).toMatchObject({ state: "unread", left: 18, width: 72 });
    expect(far.segments[0].text).toEndWith("last seen 14:29:55, for at least 11 min, nothing was read since.");
    expect(far.unread).toEqual([{ left: 90, width: 10, text: "Nothing was read from 14:30:00 to 14:31:40." }]);
    // Also where less than a pixel of a long range is left for it.
    const month = { cards: [0], rangeS: 2_592_000, fromS: TO_S - 2_592_000, toS: TO_S + 46, old: true };
    const { unread, lanes } = runBand(answerOf([run(held)]), month);
    expect([unread, lanes[0].segments[0].state]).toEqual([true, "unread"]);
    // An earlier stretch changes nothing of it.
    expect(later(100, [{ fromS: at(14, 16), toS: at(14, 17) }]).lanes[0].unread).toHaveLength(2);
  });

  test("an answer that was cut makes no claim about what is not in it", () => {
    const cut = "Not every run of this range is shown: choose a shorter range.";
    const some = bandOf([run()], { truncated: true });
    expect([some.note, some.empty]).toEqual([cut, ""]);
    expect(bandOf([run()], { truncated: true, cards: [1] }).empty).toBe(cut);
    expect(bandOf([], { truncated: true }).empty).toBe(cut);
    expect(bandOf([run()]).note).toBe("");
  });

  test("an open run first seen after the end of the range stands at the right edge", () => {
    // The server's clock was set back.
    const ahead = run({ id: "c:ahead", firstSeenS: TO_S + 300, lastSeenS: TO_S + 330, endedAtS: null });
    const [lane] = bandOf([run(held), ahead]).lanes;
    expect(lane.segments[1]).toMatchObject({ key: `c:ahead@${TO_S + 300}`, left: 100, width: 0, state: "running", before: false });
    expect(lane.segments[1].text).toEndWith("Since 14:35:00, still running.");
    // Not over the run that reaches the edge too.
    expect([lane.rows, lane.segments.map(({ row }) => row)]).toEqual([2, [0, 1]]);
    // The same while the answer is old: its end lies before its beginning.
    const old = { cards: [0], rangeS: 900, fromS: FROM_S, toS: TO_S + 100, old: true };
    expect(runBand(answerOf([ahead]), old).lanes[0].segments[0]).toMatchObject({ left: 100, width: 0 });
    const between = run({ firstSeenS: TO_S + 50, lastSeenS: TO_S + 50, endedAtS: null });
    expect(runBand(answerOf([between]), old).lanes[0].segments[0]).toMatchObject({ left: 95, width: 0 });
  });

  test("a range of a day names the day", () => {
    const { fromText, toText, lanes } = runBand(answerOf([run()], { fromS: TO_S - 86_400 }), { cards: [0], rangeS: 86_400 });
    expect([fromText, toText]).toEqual(["21 Dec, 14:30", "22 Dec, 14:30"]);
    expect(lanes[0].segments[0].text).toEndWith("From 22 Dec, 14:18 to 22 Dec, 14:24, for 6 min.");
  });

  test("a moment as its share of the range, never outside it", () => {
    const share = (atS) => shareOfRange(atS, { fromS: 100, toS: 200 });
    expect([90, 100, 125, 200, 210].map(share)).toEqual([0, 0, 25, 100, 100]);
  });
});

describe("the segment nearest in time", () => {
  const segment = (key, left, width) => ({ key, left, width });
  const nearest = (list, from) => nearestInTime(list, from)?.key;

  test("one that overlaps before one that does not, then the nearer middle", () => {
    const list = [segment("a", 0, 10), segment("b", 20, 20), segment("c", 40, 50)];
    expect(nearest(list, segment("x", 12, 2))).toBe("a");
    expect(nearest(list, segment("x", 17, 1))).toBe("b");
    // Its middle is nearer to b, but it shares its time with c.
    expect(nearest(list, segment("x", 41, 2))).toBe("c");
    expect(nearest(list, segment("x", 0, 100))).toBe("c");
    expect(nearest([segment("a", 0, 10), segment("b", 30, 40), segment("c", 90, 10)], segment("x", 0, 100))).toBe("b");
    expect(nearest([], segment("x", 0, 1))).toBeUndefined();
  });
});

describe("the rows of earlier runs", () => {
  const rows = (runs, options = {}) => runRows(answerOf(runs), { rangeS: 900, ...options });

  test("the ended ones, newest first", () => {
    const later = run({ id: "c:two", firstSeenS: at(14, 24), endedAtS: at(14, 28), cards: [1, 2], peakMemoryBytes: null, model: null });
    const list = rows([run(), later, run({ id: "c:three", ...held })]);
    expect(list.map(({ key }) => key.split("@")[0])).toEqual(["c:two", "c:one"]);
    expect(list[1]).toMatchObject({
      key: `c:one@${at(14, 18)}`,
      who: "vLLM",
      model: "example-org/example-model-70b",
      cards: [{ index: 0, label: "GPU 0", mark: "●", token: "--chart-gpu-0" }],
      started: "14:18:00",
      ended: "14:24:00",
      duration: "6 min",
      memory: "41 GiB",
      text: "vLLM · example-org/example-model-70b on GPU 0. From 14:18:00 to 14:24:00, for 6 min.",
    });
    expect(list[0]).toMatchObject({ model: "n/a", memory: "n/a" });
    expect(list[0].cards.map(({ mark, label }) => mark + label)).toEqual(["■GPU 1", "▲GPU 2"]);
  });

  test("an end nobody saw is after the last sight, and the length is the least it can be", () => {
    const [unseen] = rows([run({ lastSeenS: at(14, 21), endedUnseen: true })]);
    expect(unseen).toMatchObject({ ended: "after 14:21:00", duration: "at least 3 min" });
    const [once] = rows([run({ lastSeenS: at(14, 18), endedUnseen: true })]);
    expect(once.duration).toBe("n/a");
  });

  test("the start is the holder's own when it is older, as in the table of holders", () => {
    const [row] = rows([run({ startedAtS: at(12, 0) })]);
    expect(row).toMatchObject({ started: "12:00:00", duration: "2 h 24 min" });
  });

  test("none without an answer", () => {
    expect([rows([]), runRows(null, { rangeS: 900 })]).toEqual([[], []]);
  });
});

// What the cards of a run did: eighteen minutes, all of them covered.
const usage = (overrides = {}) => ({
  utilPercent: 86.6,
  powerW: 640.4,
  energyWh: 192.12,
  hottestC: 78,
  coveredS: 1080,
  lengthS: 1080,
  ...overrides,
});

describe("what a run used", () => {
  const row = (value) => runRows(answerOf([run({ usage: value })]), { rangeS: 900 })[0];
  const energy = (energyWh) => row(usage({ energyWh })).energy;

  test("the figures of a row, each with its unit, and all of them in its text", () => {
    expect(row(usage())).toMatchObject({ busy: "87%", energy: "192 Wh", power: "640 W", hottest: "78 °C", covered: "" });
    expect(row(usage()).text).toEndWith(
      "for 6 min. Its cards: busy 87% on average, 192 Wh, mean power 640 W, hottest 78 °C.",
    );
  });

  test("energy in watt-hours below a kilowatt-hour, in kilowatt-hours from there", () => {
    expect([0, 0.02, 0.44, 9.96, 192.4, 999.4].map(energy)).toEqual(["0 Wh", "0.1 Wh", "0.4 Wh", "10 Wh", "192 Wh", "999 Wh"]);
    expect([999.4, 999.6, 1234, 9994, 9996, 12_345].map(energy)).toEqual(["999 Wh", "1.00 kWh", "1.23 kWh", "9.99 kWh", "10.0 kWh", "12.3 kWh"]);
    expect([99_940, 99_960, 250_000, 1_234_567].map(energy)).toEqual(["99.9 kWh", "100 kWh", "250 kWh", "1,235 kWh"]);
  });

  test("what is not known is n/a, never zero and never empty", () => {
    const nothing = { busy: "n/a", energy: "n/a", power: "n/a", hottest: "n/a", covered: "" };
    expect(row(null)).toMatchObject(nothing);
    expect(row(null).text).toEndWith("for 6 min. Its cards: n/a.");
    const none = usage({ utilPercent: null, powerW: null, energyWh: null, hottestC: null, coveredS: 0 });
    expect(row(none)).toMatchObject({ ...nothing, covered: "none of 18 min" });
    expect(row(none).text).toContain("Its cards: busy n/a, energy n/a, mean power n/a, hottest n/a.");
    expect(row(usage({ utilPercent: 0 })).busy).toBe("0%");
  });

  test("less than nine tenths covered: at least that much, and how much the figures cover", () => {
    const partly = row(usage({ coveredS: 540, lengthS: 780 }));
    expect(partly).toMatchObject({ busy: "87%", energy: "at least 192 Wh", covered: "9 of 13 min" });
    expect(partly.text).toEndWith("at least 192 Wh, mean power 640 W, hottest 78 °C. Figures for 9 of 13 min.");
    const covered = (coveredS, lengthS) => row(usage({ coveredS, lengthS })).covered;
    expect(covered(900, 1000)).toBe("");
    expect(covered(899, 1000)).toBe("14 of 16 min");
    expect(covered(20, 70)).toBe("20 of 70 s");
    expect(covered(30, 600)).toBe("under 1 min of 10 min");
    expect(covered(3600, 11_100)).toBe("1 h of 3 h 5 min");
    // Nothing to be at least of.
    expect(row(usage({ energyWh: null, coveredS: 540, lengthS: 780 })).energy).toBe("n/a");
  });

  test("an end nobody saw: the energy is at least what it was at the last sight, the busy share stays", () => {
    const unseen = (value) => runRows(answerOf([run({ usage: value, lastSeenS: at(14, 21), endedUnseen: true })]), { rangeS: 900 })[0];
    expect(unseen(usage())).toMatchObject({ busy: "87%", energy: "at least 192 Wh", covered: "", duration: "at least 3 min" });
    expect(unseen(usage()).line).toEndWith("Its cards: busy 87% on average, at least 192 Wh.");
    expect(unseen(usage({ energyWh: null })).energy).toBe("n/a");
    expect(unseen(null).energy).toBe("n/a");
  });

  test("a run that began before the monitor saw it used more than the figures say", () => {
    const early = (startedAtS) => runRows(answerOf([run({ usage: usage(), startedAtS })]), { rangeS: 900 })[0];
    // The duration beside it counts from there too.
    expect(early(at(12, 0))).toMatchObject({ duration: "2 h 24 min", energy: "at least 192 Wh", covered: "18 min of 2 h 36 min" });
    // Until the next list is read is no such time.
    expect(early(at(14, 17, 10))).toMatchObject({ energy: "192 Wh", covered: "" });
    const going = run({ ...held, usage: usage(), startedAtS: at(12, 0) });
    expect(holderUsage(holders(holder({ id: "c:one" })), answerOf([going])).get("c:one").energy).toBe("at least 192 Wh");
  });

  test("the band says it in one sentence, and nothing without figures", () => {
    const text = (value, more = {}) => bandOf([run({ usage: value, ...more })]).lanes[0].segments[0].text;
    expect(text(usage())).toEndWith("for 6 min. Its cards: busy 87% on average, 192 Wh.");
    expect(text(usage({ coveredS: 60 }), held)).toEndWith("still running. Its cards: busy 87% on average, at least 192 Wh.");
    expect(text(usage({ utilPercent: null, energyWh: null }))).toEndWith("Its cards: busy n/a, energy n/a.");
    for (const none of [null, undefined]) expect(text(none)).toEndWith("for 6 min.");
    // The line under the lanes says the same of a run that has no lane.
    expect(row(usage()).line).toBe(text(usage()));
    // What it used comes before where it began: a short line cuts the end.
    expect(text(usage(), { firstSeenS: at(13, 0) })).toEndWith("192 Wh. Began before this range.");
  });

  test("a server from before this has no such figures, which is not n/a", () => {
    expect(tellsUsage(answerOf([run()]))).toBe(false);
    expect([null, answerOf([])].map((value) => tellsUsage(value))).toEqual([false, false]);
    expect(tellsUsage(answerOf([run({ usage: null })]))).toBe(true);
    expect(runRows(answerOf([run()]), { rangeS: 900 })[0].text).toEndWith("for 6 min.");
  });
});

describe("what a holder has used so far", () => {
  const list = holders(holder({ id: "c:one" }), plain({ id: "p:two" }));
  const going = (overrides = {}) => run({ ...held, usage: usage(), ...overrides });

  test("the figures of its run that is still going", () => {
    const used = holderUsage(list, answerOf([run({ usage: usage({ utilPercent: 1 }) }), going({ firstSeenS: at(14, 25) })]));
    expect(used.get("c:one")).toEqual({
      busy: "87%",
      energy: "192 Wh",
      text: "Its cards so far: busy 87% on average, 192 Wh, mean power 640 W, hottest 78 °C.",
    });
    // A holder newer than the answer.
    expect(used.get("p:two")).toEqual({ busy: "n/a", energy: "n/a", text: "" });
  });

  test("a start that moved since the run began takes no figures away", () => {
    // A container goes on when its oldest process ends; the run keeps its first start.
    const later = holders(holder({ id: "c:one", startedAtS: at(14, 26) }));
    expect(holderUsage(later, answerOf([going({ startedAtS: at(14, 18) })])).get("c:one").energy).toBe("192 Wh");
  });

  test("a holder that is not among those to tell has no figures", () => {
    const both = answerOf([going(), going({ id: "p:two" })]);
    const used = holderUsage(list, both, (id) => id === "p:two");
    expect([used.get("c:one").energy, used.get("p:two").energy]).toEqual(["n/a", "192 Wh"]);
    expect(holderUsage(list, both, () => false)).toBeNull();
  });

  test("nothing at all where no holder has a figure", () => {
    const answers = [null, answerOf([]), answerOf([run({ usage: usage() })]), answerOf([going({ usage: undefined })]), answerOf([going({ usage: null })])];
    for (const answer of answers) expect(holderUsage(list, answer)).toBeNull();
    expect(holderUsage(null, answerOf([going()]))).toBeNull();
  });
});

describe("whether something runs on the cards", () => {
  const now = (value, ...utils) =>
    cardsNow({ holders: value, gpus: utils.map((utilPercent, index) => ({ index, utilPercent })) });

  test("running: someone holds them, or a card is busy, whatever the list says", () => {
    expect(now(holders(holder()), 0)).toBe("running");
    expect(now(holders(holder()), null)).toBe("running");
    for (const list of [holders(), null, undefined]) expect(now(list, 0, 3)).toBe("running");
  });

  test("free: only by an answered, empty list and no busy card", () => {
    expect(now(holders(), 0, 0)).toBe("free");
    expect(now(holders(), null)).toBe("free");
  });

  test("not known: no list, and no card known to be busy", () => {
    for (const list of [null, undefined]) {
      expect(now(list, 0, 0)).toBe("unknown");
      expect(now(list, 0, null)).toBe("unknown");
    }
    expect(cardsNow(null)).toBe("unknown");
  });
});

// ------------------------------------------------- the engines' own figures

const figures = (overrides = {}) => ({
  holderId: "c:one",
  port: 8000,
  atMs: 1_000_000_000,
  requestsRunning: 6,
  requestsWaiting: 2,
  tokensOutPerS: 150.2,
  tokensInPerS: 1240,
  firstTokenS: 0.3,
  cachePercent: 37.4,
  ...overrides,
});
const NO_ENGINE_FIGURES = {
  requestsRunning: null,
  requestsWaiting: null,
  tokensOutPerS: null,
  tokensInPerS: null,
  firstTokenS: null,
  cachePercent: null,
};

test("a format for every kind of series", () => {
  expect(Object.keys(FORMATS)).toEqual(["percent", "bytes", "watts", "celsius", "load", "tokens", "requests", "seconds", "bytesPerS", "processors"]);
  for (const format of Object.values(FORMATS)) expect([format(null), format(undefined)]).toEqual(["n/a", "n/a"]);
  expect([0, 0.3, 149.6, 1240, 12_400, 1_234_567].map(FORMATS.tokens)).toEqual([
    "0 tokens/s", "under 1 tokens/s", "150 tokens/s", "1,240 tokens/s", "12,400 tokens/s", "1,234,567 tokens/s",
  ]);
  expect([0, 6, 1200].map(FORMATS.requests)).toEqual(["0", "6", "1,200"]);
  expect([0.3, 1.256, 9.994, 9.996, 12.34].map(FORMATS.seconds)).toEqual(["0.30 s", "1.26 s", "9.99 s", "10.0 s", "12.3 s"]);
});

describe("an engine's line under its holder", () => {
  const text = (overrides) => engineLine([figures(overrides)], "c:one").text;

  test("all figures, with the waiting requests before the time to first token", () => {
    expect(text()).toBe(
      "6 running · 2 waiting · 150 tokens/s out · 1,240 tokens/s in · first token 0.30 s · cache 37%",
    );
    expect(engineLine([figures()], "c:one").title).toContain("while requests wait it looks better than it is");
  });

  test("a figure that is not known is left out, a zero is not", () => {
    // The first read of a page: no rates yet.
    expect(text({ tokensOutPerS: null, tokensInPerS: null, firstTokenS: null })).toBe("6 running · 2 waiting · cache 37%");
    expect(text({ requestsRunning: 0, requestsWaiting: 0, tokensOutPerS: 0, tokensInPerS: 0, firstTokenS: null, cachePercent: 0 })).toBe(
      "0 running · 0 waiting · 0 tokens/s out · 0 tokens/s in · cache 0%",
    );
    expect(text({ requestsRunning: null, requestsWaiting: null, firstTokenS: null })).toBe(
      "150 tokens/s out · 1,240 tokens/s in · cache 37%",
    );
  });

  test("running and waiting are both named when one of them is known", () => {
    expect(text({ ...NO_ENGINE_FIGURES, requestsRunning: 6, firstTokenS: 0.3 })).toBe("6 running · n/a waiting · first token 0.30 s");
    expect(text({ ...NO_ENGINE_FIGURES, requestsWaiting: 2 })).toBe("n/a running · 2 waiting");
  });

  test("nothing known: one plain sentence", () => {
    expect(engineLine([figures(NO_ENGINE_FIGURES)], "c:one")).toEqual({
      text: "The engine's figures are not known right now.",
      title: "",
    });
  });

  test("no line for a holder without an entry, nor where engines are not read or not told of", () => {
    expect(engineLine([figures()], "c:two")).toBeNull();
    for (const none of [[], null, undefined]) expect(engineLine(none, "c:one")).toBeNull();
  });
});

describe("the engines' panel", () => {
  const vllm = holder({ id: "c:one", enginePort: 8000, cards: [{ index: 1, memoryUsedBytes: GIB, processes: 1 }] });
  const other = holder({
    id: "c:two",
    model: "example-org/another-model-8b",
    enginePort: 8001,
    cards: [{ index: 2, memoryUsedBytes: GIB, processes: 1 }],
  });
  const reading = (engines, list = [vllm, other]) => summary({ holders: holders(...list), engines });
  const both = reading([figures(), figures({ holderId: "c:two", port: 8001, tokensOutPerS: 1200 })]);

  test("whether the server reads engines; what is not known changes nothing", () => {
    expect(readsEngines(reading([]))).toBe(true);
    expect(readsEngines(reading(null), true)).toBe(false);
    expect(readsEngines(summary(), true)).toBe(false);
    // Without a list of holders the server cannot say it.
    const paused = summary({ holders: null, engines: null });
    expect([readsEngines(paused, true), readsEngines(paused, false), readsEngines(paused)]).toEqual([true, false, false]);
  });

  test("beside the seven, never one of them", () => {
    expect([ENGINE_PANEL.title, ENGINE_PANEL.series]).toEqual(["Tokens per second", "engines.out"]);
    expect(ENGINE_PANEL.sentence).toEndWith(".");
    expect(PANELS).not.toContain(ENGINE_PANEL);
    expect(panelForSeries("engines.out")).toBe(ENGINE_PANEL);
  });

  test("the ports of the engines now and of the runs with a port, each once", () => {
    const runs = answerOf([run({ enginePort: 9000 }), run({ enginePort: 8000 }), run()]);
    expect(enginePorts(both, runs)).toEqual([8000, 8001, 9000]);
    expect(enginePorts(both, null)).toEqual([8000, 8001]);
    expect(enginePorts(summary({ engines: null }), runs)).toEqual([8000, 9000]);
    expect(enginePorts(null, null)).toEqual([]);
  });

  test("a port is a whole number from 1 to 65535; anything else is none", () => {
    for (const enginePort of [null, 0, -1, 80.5, 65_536, NaN, "8000", "8000,gpu.0.util", [8000], {}]) {
      expect([enginePort, enginePorts(null, answerOf([run({ enginePort })]))]).toEqual([enginePort, []]);
    }
    expect(enginePorts(null, answerOf([run({ enginePort: 1 }), run({ enginePort: 65_535 })]))).toEqual([1, 65_535]);
  });

  test("the port setting says nothing of this server: an answer without the field has no port", () => {
    const settings = [{ name: "port", value: "8000" }];
    const older = ({ enginePort, ...rest }) => ({ ...rest, settings });
    expect(enginePorts(null, answerOf([older(run()), run({ settings })]))).toEqual([]);
    expect(legend(reading([], [older(vllm)]))[0].label).toBe("port 8000");
    expect(legend(reading([], [vllm]), { runs: answerOf([older(run({ model: "org/a" }))]) })[0].label).toBe("vLLM · example-model-70b");
    // The holder's row still shows what the command line said.
    expect(holderRows(holders({ ...vllm, settings, enginePort: 18_000 }))[0].settings).toEqual(settings);
  });

  test("never more ports than fill one request: those of now, then the newest runs'", () => {
    const many = answerOf(Array.from({ length: 40 }, (_, i) => run({ enginePort: 9000 + i })));
    const ports = enginePorts(both, many);
    expect(ports).toHaveLength(16);
    expect(ports.slice(0, 3)).toEqual([8000, 8001, 9026]);
    expect(ports.at(-1)).toBe(9039);
  });

  test("its keys are asked for behind the others, and only with ports", () => {
    const keys = keysFor({ mode: 0, cards: [0], ports: [8000, 8001] });
    expect(keys["engines.out"]).toEqual(["engine.8000.out", "engine.8001.out"]);
    expect(Object.values(keys).flat().slice(-3)).toEqual(["host.load", "engine.8000.out", "engine.8001.out"]);
    expect(keysFor({ mode: 0, cards: [0], ports: [] })["engines.out"]).toEqual([]);
    expect(keysFor({ mode: 0, cards: [0] })).not.toHaveProperty(["engines.out"]);
  });

  test("the sum now; with an engine that is not known at least that much", () => {
    const now = (...engines) => valueNow(ENGINE_PANEL, summary({ engines }), 1);
    const known = figures();
    const unknown = figures({ holderId: "c:two", port: 8001, tokensOutPerS: null });
    expect(now(known)).toBe("150 tokens/s");
    expect(valueNow(ENGINE_PANEL, both, "cards")).toBe("Total 1,350 tokens/s");
    expect(now(known, unknown)).toBe("At least 150 tokens/s");
    expect([now(unknown), now()]).toEqual(["n/a", "n/a"]);
    // Processes that share a page are told one rate, which counts once.
    const alike = figures({ holderId: "p:two" });
    expect(now(known, alike)).toBe("150 tokens/s");
    expect(now(known, alike, figures({ holderId: "c:three", port: 8001, tokensOutPerS: 1200 }))).toBe("Total 1,350 tokens/s");
    expect(now(known, alike, unknown, { ...unknown, holderId: "p:four" })).toBe("At least 150 tokens/s");
    expect(now(unknown, { ...unknown, holderId: "p:four" })).toBe("n/a");
    expect([valueNow(ENGINE_PANEL, null, "cards"), valueNow(ENGINE_PANEL, summary({ engines: null }), "cards")]).toEqual(["n/a", "n/a"]);
  });

  const history = {
    t: [0, 60],
    stepS: 60,
    series: [
      { key: "engine.8000.out", kind: "tokens", avg: [100, 150], min: [90, 140], max: [110, 160] },
      { key: "engine.8001.out", kind: "tokens", avg: [1000, null] },
      { key: "engine.9000.out", kind: "tokens", avg: [50, null] },
      { key: "engine.9001.out", kind: "tokens", avg: [null, null] },
    ],
  };
  const keys = ["engine.8000.out", "engine.8001.out", "engine.9000.out", "engine.9001.out", "engine.9002.out"];
  const legend = (s, options = {}) => legendFor(ENGINE_PANEL, { keys, history, summary: s, ...options });

  test("a line per port with something in the range, by its holder's name and first card", () => {
    expect(legend(both, { index: 0 }).map(({ mark, token, label, text, span }) => [mark, token, label, text, span])).toEqual([
      ["■", "--chart-gpu-1", "vLLM · example-model-70b", "100 tokens/s", "90 to 110 tokens/s"],
      ["▲", "--chart-gpu-2", "vLLM · another-model-8b", "1,000 tokens/s", ""],
      ["", "--chart-summary", "port 9000", "50 tokens/s", ""],
    ]);
    expect(legend(both).map(({ card }) => card)).toEqual([null, null, null]);
    expect(legend(null).map(({ label }) => label)).toEqual(["port 8000", "port 8001", "port 9000"]);
    expect(legendFor(ENGINE_PANEL, { keys, history: null, summary: both })).toEqual([]);
  });

  test("the holder whose page was read on the port comes before another that has it", () => {
    const names = (engines) => legend(reading(engines, [holder({ id: "c:zero", engine: "llama.cpp", enginePort: 8000 }), vllm]))[0].label;
    expect(names([figures()])).toBe("vLLM · example-model-70b");
    expect(names([])).toBe("llama.cpp · example-model-70b");
  });

  test("two engines of one name are told apart by their ports", () => {
    const twin = { ...other, model: vllm.model };
    expect(legend(reading([figures()], [vllm, twin])).map(({ label }) => label)).toEqual([
      "vLLM · example-model-70b, port 8000",
      "vLLM · example-model-70b, port 8001",
      "port 9000",
    ]);
  });

  describe("who was on a port in the range", () => {
    const old = (model, minute, more = {}) =>
      run({ model, enginePort: 8000, firstSeenS: at(14, minute - 1), lastSeenS: at(14, minute), endedAtS: at(14, minute), ...more });
    const named = (s, ...runs) => {
      const [{ label, title }] = legend(s, { runs: answerOf(runs) });
      return [label, title];
    };
    const free = reading([], []);
    const one = reading([figures()], [vllm]);

    test("one engine and model: its name, whether it is there now, is gone or was started again", () => {
      const name = ["vLLM · example-model-70b", "vLLM · example-org/example-model-70b"];
      expect(named(one)).toEqual(name);
      expect(named(free, old(vllm.model, 20))).toEqual(name);
      expect(named(one, old(vllm.model, 18), old(vllm.model, 20), run({ ...held, enginePort: 8000 }))).toEqual(name);
      // Runs on other ports, or without one, say nothing of this one.
      expect(named(one, old("other", 20, { enginePort: 8001 }), old("other", 20, { enginePort: null }))).toEqual(name);
    });

    test("several: how many, and all of them in the title, the newest first", () => {
      expect(named(one, old("org/a", 16), old("org/b", 20, { engine: "SGLang" }), old("org/a", 18))).toEqual([
        "port 8000 · 3 engines",
        "vLLM · example-org/example-model-70b; SGLang · org/b; vLLM · org/a",
      ]);
      // One that is still held is newer than any that ended.
      expect(named(free, old("org/a", 16, held), old("org/b", 20))).toEqual(["port 8000 · 2 engines", "vLLM · org/a; vLLM · org/b"]);
      // The same short name from two places is still two models.
      expect(named(free, old("one/a", 16), old("two/a", 20))[0]).toBe("port 8000 · 2 engines");
    });

    test("at most five in the title, and how many more", () => {
      const runs = (count) => Array.from({ length: count }, (_, i) => old(`m${i}`, 16 + i));
      expect(named(free, ...runs(5))).toEqual(["port 8000 · 5 engines", "vLLM · m4; vLLM · m3; vLLM · m2; vLLM · m1; vLLM · m0"]);
      expect(named(free, ...runs(7))).toEqual([
        "port 8000 · 7 engines",
        "vLLM · m6; vLLM · m5; vLLM · m4; vLLM · m3; vLLM · m2 and 2 more",
      ]);
    });

    test("a cut answer may lack some of them", () => {
      const runs = answerOf([old("org/a", 16), old("org/b", 20)], { truncated: true });
      expect(legend(free, { runs })[0].label).toBe("port 8000 · 2+ engines");
    });

    test("nobody known: the port alone, without a title", () => {
      expect(named(free)).toEqual(["port 8000", ""]);
    });

    test("the value beside the name stays the newest reading", () => {
      expect(legend(one, { runs: answerOf([old("org/a", 16)]) })[0].text).toBe("150 tokens/s");
    });

    test("the chart's lines have the same names", () => {
      const input = chartInput(ENGINE_PANEL, { keys, history, summary: one, runs: answerOf([old("org/a", 16)]), mode: "cards" });
      expect(input.series[0].label).toBe("port 8000 · 2 engines");
    });
  });

  describe("lines that would look the same", () => {
    const LONG = [9, 4];
    const SHORT = [3, 3];
    const MIXED = [9, 3, 2, 3];
    const looks = (s, count = 5) => {
      const own = Array.from({ length: count }, (_, i) => `engine.${8000 + i}.out`);
      const drawn = { t: [0], stepS: 6, series: own.map((key) => line(key, [1])) };
      const { series } = chartInput(ENGINE_PANEL, { keys: own, history: drawn, summary: s, mode: "cards" });
      const shown = legendFor(ENGINE_PANEL, { keys: own, history: drawn, summary: s });
      expect(shown.map(({ token }) => token)).toEqual(series.map(({ color }) => color));
      return { lines: series.map(({ color, dash }) => [color, dash]), samples: shown.map(({ sample }) => sample) };
    };
    const onCard = (index, number) =>
      holder({ id: `c:${number}`, enginePort: number, cards: [{ index, memoryUsedBytes: GIB, processes: 1 }] });

    test("get the patterns of the set in the order of their ports, the first keeps the card's", () => {
      const s = reading([], [onCard(1, 8000), onCard(2, 8001), onCard(1, 8002), onCard(1, 8003)]);
      expect(looks(s).lines).toEqual([
        ["--chart-gpu-1", LONG],
        ["--chart-gpu-2", SHORT],
        ["--chart-gpu-1", SHORT],
        ["--chart-gpu-1", MIXED],
        ["--chart-summary", []],
      ]);
    });

    test("ports without a holder too; the set begins again after four", () => {
      expect(looks(null).lines.map(([, dash]) => dash)).toEqual([[], LONG, SHORT, MIXED, []]);
      expect(new Set(looks(null).lines.map(([color]) => color))).toEqual(new Set(["--chart-summary"]));
    });

    test("the legend shows each line's own pattern, in the lengths of the chart", () => {
      expect(looks(null).samples.slice(0, 4)).toEqual([
        "currentColor",
        "repeating-linear-gradient(90deg, currentColor 0px 9px, transparent 9px 13px)",
        "repeating-linear-gradient(90deg, currentColor 0px 3px, transparent 3px 6px)",
        "repeating-linear-gradient(90deg, currentColor 0px 9px, transparent 9px 12px, currentColor 12px 14px, transparent 14px 17px)",
      ]);
      // The other panels' marks say it already.
      expect(legendFor(panelForSeries("host.cpu"), { keys: ["host.cpu"], history: null })[0].sample).toBe("");
    });
  });

  test("what its chart is given", () => {
    const chart = (more = {}) => chartInput(ENGINE_PANEL, { keys, history, summary: both, mode: "cards", ...more });
    const { format, series, ...input } = chart();
    expect(series.map(({ color, dash, width }) => [color, dash, width])).toEqual([
      ["--chart-gpu-1", [9, 4], 1.5],
      ["--chart-gpu-2", [3, 3], 1.5],
      ["--chart-summary", [], 1.5],
    ]);
    expect(series[0]).toMatchObject({ values: [100, 150], min: [90, 140], max: [110, 160] });
    expect(input).toMatchObject({ yMin: 0, yMax: 1100, top: 1100, limits: [], highlight: null });
    // The title says the unit; a step below one keeps its fraction.
    expect([0, 2.5, 1500].map(format)).toEqual(["0", "2.5", "1,500"]);
    expect(chart({ keys: [] })).toMatchObject({ series: [], yMax: 10, top: null });
  });
});

describe("the disks and the network", () => {
  const TIB = 1024 * GIB;
  const KIB = 1024;
  const MIB = 1024 * KIB;
  const [SPACE, DISKS, NETWORK] = EXTRA_PANELS;
  const root = { id: "root", mount: "/", totalBytes: 440 * GIB, usedBytes: 180 * GIB, fillPercent: 43.16 };
  const data = { id: "data", mount: "/data", totalBytes: 7.3 * TIB, usedBytes: 5.2 * TIB, fillPercent: 71.23 };
  const flows = (overrides = {}) => ({
    ...summary().host,
    diskReadBytesPerS: 1.5 * GIB,
    diskWrittenBytesPerS: 12 * KIB,
    netReceivedBytesPerS: 0,
    netSentBytesPerS: 512,
    ...overrides,
  });
  const reading = (list, host = flows()) => summary({ host, volumes: list && { atMs: 1_000_000, list } });
  const both = reading([root, data]);
  const keys = ["host.vol.root.fill", "host.vol.data.fill"];

  test("three panels beside the others, each with its sentence", () => {
    expect(EXTRA_PANELS.map(({ title, series }) => [title, series])).toEqual([
      ["Disk space", "host.volumes"],
      ["Disk activity", "host.disk"],
      ["Network", "host.net"],
    ]);
    for (const panel of EXTRA_PANELS) {
      expect(panel.sentence).toEndWith(".");
      expect(PANELS).not.toContain(panel);
      expect(panelForSeries(panel.series)).toBe(panel);
    }
  });

  test("a panel is there when the summary has its field, whatever is in it", () => {
    const shown = (s) => extraPanels(s).map(({ series }) => series);
    expect(shown(both)).toEqual(["host.volumes", "host.disk", "host.net"]);
    const none = flows({ diskReadBytesPerS: null, diskWrittenBytesPerS: null, netReceivedBytesPerS: null, netSentBytesPerS: null });
    expect(shown(reading(null, none))).toEqual(["host.volumes", "host.disk", "host.net"]);
    // An older server, and before the first answer.
    expect([shown(summary()), shown(null)]).toEqual([[], []]);
    expect(shown(reading([], summary().host))).toEqual(["host.volumes"]);
  });

  test("their keys: a line per volume, and two for each kind of traffic", () => {
    const asked = (options) => keysFor({ mode: "cards", cards: [0], ...options });
    const all = asked({ extras: EXTRA_PANELS, volumes: [root, data], ports: [8000] });
    expect([all["host.volumes"], all["host.disk"], all["host.net"]]).toEqual([
      keys,
      ["host.disk.read", "host.disk.written"],
      ["host.net.received", "host.net.sent"],
    ]);
    expect(Object.values(all).flat().slice(-8)).toEqual(["host.load", ...keys, ...all["host.disk"], ...all["host.net"], "engine.8000.out"]);
    expect(asked({ extras: [DISKS], volumes: [root] })).not.toHaveProperty(["host.volumes"]);
    expect(asked({ extras: EXTRA_PANELS })["host.volumes"]).toEqual([]);
    expect(Object.keys(asked({}))).toHaveLength(7);
  });

  test("bytes per second: no more than three digits before the unit, and never a zero for something", () => {
    const { format } = DISKS;
    expect([0, 0.2, 5.44, 512, 999.6, 9.94 * KIB, 12.4 * MIB, 999 * MIB, 1000 * MIB, 3.42 * GIB, null].map(format)).toEqual([
      "0 B/s", "under 1 B/s", "5.4 B/s", "512 B/s", "1 KiB/s", "9.9 KiB/s", "12 MiB/s", "999 MiB/s", "1 GiB/s", "3.4 GiB/s", "n/a",
    ]);
    expect(FORMATS.bytesPerS).toBe(format);
  });

  test("a share is rounded up, as df does: nothing looks emptier than it is", () => {
    const { format } = SPACE;
    expect([0, 0.01, 0.5, 71, 71.004, 71.01, 71.23, 71.99, 99.01, 100, null].map(format)).toEqual([
      "0%", "1%", "1%", "71%", "71%", "72%", "72%", "72%", "100%", "100%", "n/a",
    ]);
    // Every other share of the Monitor goes to the nearest one.
    expect([FORMATS.percent(71.23), panelForSeries("host.cpu").format(71.23)]).toEqual(["71%", "71%"]);
  });

  test("the value now: one volume with its sizes, of several the fullest; both ways together", () => {
    const now = (s) => EXTRA_PANELS.map((panel) => valueNow(panel, s, 1));
    expect(now(both)).toEqual(["Fullest 72% · /data", "Total 1.5 GiB/s", "Total 512 B/s"]);
    expect(now(reading([root]))[0]).toBe("44% · 180 / 440 GiB");
    expect([now(reading([]))[0], now(reading(null))[0]]).toEqual(["n/a", "n/a"]);
    expect(now(reading(null, flows({ diskReadBytesPerS: null, netSentBytesPerS: 0 })))).toEqual(["n/a", "n/a", "Total 0 B/s"]);
    expect(now(null)).toEqual(["n/a", "n/a", "n/a"]);
  });

  describe("the legend", () => {
    const history = {
      t: [0, 60],
      stepS: 60,
      series: [
        line("host.vol.root.fill", [40.2, 43.16], { min: [39.1, 43.16], max: [41.5, 43.16] }),
        line("host.vol.data.fill", [null, 71]),
        line("host.disk.read", [2 * MIB, 5 * MIB]),
      ],
    };
    const legend = (panel, own, options = {}) =>
      legendFor(panel, { keys: own, history, summary: both, volumes: [root, data], ...options });
    const said = (entries) => entries.map(({ label, text, detail }) => [label, text, detail]);

    test("every volume by its mount point: now with its sizes, under the cursor its share then", () => {
      expect(said(legend(SPACE, keys))).toEqual([
        ["/", "44%", "180 / 440 GiB"],
        ["/data", "72%", "5.2 / 7.3 TiB"],
      ]);
      expect(said(legend(SPACE, keys, { index: 0 }))).toEqual([
        ["/", "41%", ""],
        ["/data", "n/a", ""],
      ]);
      expect(legend(SPACE, keys, { index: 0 })[0].span).toBe("40% to 42%");
      expect(legend(SPACE, keys).map(({ title }) => title)).toEqual(["/", "/data"]);
    });

    test("a small part of a large volume has a unit of its own", () => {
      const small = { ...data, usedBytes: 312 * GIB, fillPercent: 4.17 };
      expect(legend(SPACE, keys, { summary: reading([root, small]) })[1].detail).toBe("312 GiB / 7.3 TiB");
    });

    test("what is not known now is n/a, whatever the history has; the names stay", () => {
      expect(said(legend(SPACE, keys, { summary: reading(null) }))).toEqual([
        ["/", "n/a", ""],
        ["/data", "n/a", ""],
      ]);
    });

    test("the two ways of the traffic: now as the header has them, under the cursor from the history", () => {
      const ways = ["host.disk.read", "host.disk.written"];
      expect(said(legend(DISKS, ways))).toEqual([
        ["Read", "1.5 GiB/s", ""],
        ["Written", "12 KiB/s", ""],
      ]);
      expect(said(legend(DISKS, ways, { index: 1 }))).toEqual([
        ["Read", "5 MiB/s", ""],
        ["Written", "n/a", ""],
      ]);
      expect(said(legend(NETWORK, ["host.net.received", "host.net.sent"]))).toEqual([
        ["Received", "0 B/s", ""],
        ["Sent", "512 B/s", ""],
      ]);
      // Not known now, whatever the history has.
      const unknown = reading(null, flows({ diskReadBytesPerS: null }));
      expect(said(legend(DISKS, ways, { summary: unknown }))[0]).toEqual(["Read", "n/a", ""]);
      expect(said(legend(DISKS, ways, { summary: null })).map(([, text]) => text)).toEqual(["n/a", "n/a"]);
      expect(legend(NETWORK, ["host.net.received", "host.net.sent"]).map(({ label }) => label)).toEqual(["Received", "Sent"]);
    });

    test("lines without a mark: the pattern says which, and no two look the same", () => {
      const twelve = Array.from({ length: 12 }, (_, i) => ({ ...data, id: `v${i}`, mount: `/v${i}` }));
      const own = keysFor({ mode: "cards", cards: [], extras: [SPACE], volumes: twelve })["host.volumes"];
      const { series } = chartInput(SPACE, { keys: own, history, summary: both, volumes: twelve, mode: "cards" });
      expect(new Set(series.map(({ color, dash }) => JSON.stringify([color, dash]))).size).toBe(12);
      // Four and fewer are the server's own colour, as the other lines of it.
      expect(new Set(series.slice(0, 4).map(({ color }) => color))).toEqual(new Set(["--chart-summary"]));
      const entries = legend(DISKS, ["host.disk.read", "host.disk.written"]);
      expect(entries.map(({ mark, sample }) => [mark, sample])).toEqual([
        ["", "currentColor"],
        ["", "repeating-linear-gradient(90deg, currentColor 0px 9px, transparent 9px 13px)"],
      ]);
    });
  });

  test("the charts: a share from 0 to 100, traffic in one round unit", () => {
    const history = {
      t: [0, 60],
      stepS: 60,
      series: [line("host.vol.root.fill", [40, 43]), line("host.disk.read", [0, 2 * GIB]), line("host.disk.written", [null, MIB])],
    };
    const chart = (panel, own, more = {}) =>
      chartInput(panel, { keys: own, history, summary: both, volumes: [root, data], mode: "cards", ...more });
    const space = chart(SPACE, keys);
    expect(space).toMatchObject({ yMin: 0, yMax: 100, top: null, limits: [], highlight: null });
    expect(space.series.map(({ label, values }) => [label, values])).toEqual([["/", [40, 43]], ["/data", [null, null]]]);
    expect([0, 50, 100].map(space.format)).toEqual(["0%", "50%", "100%"]);

    const own = ["host.disk.read", "host.disk.written"];
    const busy = chart(DISKS, own);
    expect(busy).toMatchObject({ yMin: 0, limits: [], highlight: null });
    expect(busy.yMax).toBeCloseTo(2.2, 5);
    expect(busy.series[0].values).toEqual([0, 2]);
    expect(busy.series[1].values).toEqual([null, 1 / 1024]);
    // On the axis every label has the same unit.
    expect([0, 0.5, 1.5].map(busy.format)).toEqual(["0", "0.5 GiB/s", "1.5 GiB/s"]);
    // The top is told in bytes and only grows, also into another unit.
    const quiet = { ...history, series: [line("host.disk.read", [0, 300 * KIB])] };
    expect(chart(DISKS, own, { history: quiet, top: busy.top }).yMax).toBeCloseTo(2.2, 5);
    expect(chart(DISKS, own, { history: quiet }).format(100)).toBe("100 KiB/s");
    const nothing = { t: [0], stepS: 6, series: [] };
    expect(chart(DISKS, own, { history: nothing })).toMatchObject({ yMax: 1, top: null });
  });
});

describe("who uses the server", () => {
  const MIB = 1024 ** 2;
  const { processors: BUSY, memory: HELD } = GROUP_PANELS;
  const group = (kind, label, family, processorsBusy, memoryBytes, tasks = 3) => ({
    id: `${kind}:${label}`, kind, label, family, processorsBusy, memoryBytes, tasks,
  });
  const LIST = [
    group("container", "3f9a1c2b4d5e", "containers", 6.44, 38 * GIB, 58),
    group("account", "Dev.One", "account-dev-one_a1b2c3", 0.914, 14 * GIB, 96),
    group("service", "job-20260101T000000Z.service", "unit-job-t-z-service_0a1b2c", 0.004, 50 * GIB, null),
    group("other", "machine.slice", "unit-machine-slice", null, null, 0),
  ];
  const RECORDED = [
    { family: "containers", label: "Containers" },
    { family: "account-dev-one_a1b2c3", label: "Dev.One" },
    { family: "unit-web-service", label: "web.service" },
    { family: "unit-job-t-z-service_0a1b2c", label: "job-*T*Z.service" },
    { family: "account-lab", label: "lab" },
  ];
  const told = (overrides = {}, own = {}) =>
    summary({
      groups: {
        atMs: 1_000_000,
        processors: 64,
        list: LIST,
        more: { count: 12, processorsBusy: 0.02, memoryBytes: 300 * MIB },
        restProcessorsBusy: 0.25,
        truncated: false,
        recorded: RECORDED,
        ...overrides,
      },
      ...own,
    });

  test("two panels of one place: the same name, each with its lines and its format", () => {
    expect(Object.values(GROUP_PANELS).map(({ series, title, choice }) => [series, title, choice])).toEqual([
      ["host.groups", "Who uses the server", "Processors"],
      ["host.groups", "Who uses the server", "Memory"],
    ]);
    expect(panelForSeries("host.groups")).toBe(BUSY);
    for (const panel of [BUSY, HELD]) expect([...PANELS, ...EXTRA_PANELS]).not.toContain(panel);
  });

  test("its keys: a line per family the history has, of the figure that is chosen", () => {
    const families = ["containers", "account-dev"];
    const asked = (options) => keysFor({ mode: "cards", cards: [], ...options });
    expect(asked({ groups: { panel: BUSY, families } })["host.groups"]).toEqual(["group.containers.cpu", "group.account-dev.cpu"]);
    expect(asked({ groups: { panel: HELD, families } })["host.groups"]).toEqual(["group.containers.mem", "group.account-dev.mem"]);
    expect(asked({})).not.toHaveProperty(["host.groups"]);
  });

  test("processors: two decimals below 1, one from there; sizes in the unit that fits", () => {
    expect([0, 0.004, 0.005, 0.5, 0.994, 0.996, 1, 6.44, 63.96, null].map(BUSY.format)).toEqual([
      "0.00", "under 0.01", "0.01", "0.50", "0.99", "1.0", "1.0", "6.4", "64.0", "n/a",
    ]);
    expect(FORMATS.processors).toBe(BUSY.format);
    expect([0, 300 * MIB, 1.4 * GIB, 38 * GIB, null].map(HELD.format)).toEqual(["0 B", "300 MiB", "1.4 GiB", "38 GiB", "n/a"]);
  });

  test("the table by processors: the busiest first, unknown last, then the others and the rest", () => {
    const rows = groupRows(told(), "processors");
    expect(rows.map(({ who, kind, busy, memory, tasks }) => [who, kind, busy, memory, tasks])).toEqual([
      ["3f9a1c2b4d5e", "container", "6.4", "38 GiB", "58"],
      ["Dev.One", "account", "0.91", "14 GiB", "96"],
      ["job-20260101T000000Z.service", "service", "under 0.01", "50 GiB", "n/a"],
      ["machine.slice", "other", "n/a", "n/a", "0"],
      ["12 others", "", "0.02", "300 MiB", "–"],
      ["Kernel and the rest", "", "0.25", "–", "–"],
    ]);
    expect(rows[0].share).toBeCloseTo((6.44 / 64) * 100, 9);
    expect(rows[3].share).toBeNull();
    expect(new Set(rows.map(({ id }) => id)).size).toBe(6);
  });

  test("the table by memory: the largest first, and no row for the rest", () => {
    expect(groupRows(told(), "memory").map(({ who }) => who)).toEqual([
      "job-20260101T000000Z.service", "3f9a1c2b4d5e", "Dev.One", "machine.slice", "12 others",
    ]);
  });

  test("the bar is the share of what is chosen: of the processors, or of the server's memory", () => {
    const sharesOf = (choice, host) => {
      const own = told({}, { host: { ...summary().host, ...host } });
      return groupRows(own, choice).map(({ share }) => (share === null ? null : Math.round(share * 100) / 100));
    };
    const total = { memoryTotalBytes: 512 * GIB };
    expect(sharesOf("processors", total)).toEqual([10.06, 1.43, 0.01, null, 0.03, 0.39]);
    expect(sharesOf("memory", total)).toEqual([9.77, 7.42, 2.73, null, 0.06]);
    expect(sharesOf("memory", { memoryTotalBytes: null })).toEqual([null, null, null, null, null]);
    expect(groupRows(told({}, { host: undefined }), "memory").map(({ share }) => share)).toEqual([null, null, null, null, null]);
  });

  test("a container that holds a card says which engine and model run in it, as the holders' part does", () => {
    const holder = (overrides) => ({
      id: "c:one", kind: "container", container: "3f9a1c2b4d5e", account: "root", program: "python3",
      engine: "vLLM", model: "example-org/example-model-70b", cards: [{ index: 0, memoryUsedBytes: GIB, processes: 1 }], ...overrides,
    });
    const runs = (holders) => groupRows(told({}, { holders }), "processors").map((row) => row.runs);
    const list = (...own) => ({ atMs: 1_000_000, list: own });
    const none = [null, null, null, null, null, null];
    const said = { text: "vLLM · example-model-70b", title: "vLLM · example-org/example-model-70b" };
    expect(runs(list(holder({ id: "c:two", container: "7c0de1f2a3b4", engine: "llama.cpp" }), holder()))).toEqual([said, ...none.slice(1)]);
    expect(runs(list(holder({ model: null })))[0]).toEqual({ text: "vLLM", title: "vLLM" });
    // Another container, an engine that is not known, a process, and nothing known of the holders.
    for (const holders of [
      list(), null, undefined, list(holder({ container: "7c0de1f2a3b4" })), list(holder({ engine: null, model: null })),
      list(holder({ id: "p:1", kind: "process", container: null })),
    ]) {
      expect(runs(holders)).toEqual(none);
    }
    // Only a container's row: an account may be called like one.
    const alike = told({ list: [group("account", "3f9a1c2b4d5e", "account-x", 1, GIB)] }, { holders: list(holder()) });
    expect(groupRows(alike, "processors")[0].runs).toBeNull();
  });

  test("one other, none, a sum that is not known, and nothing at all", () => {
    const last = (overrides, figure = "processors") => {
      const { who, busy, memory } = groupRows(told(overrides), figure).at(-1);
      return [who, busy, memory];
    };
    expect(last({ more: { count: 1, processorsBusy: null, memoryBytes: null } }, "memory")).toEqual(["1 other", "n/a", "n/a"]);
    expect(last({ more: null }, "memory")[0]).toBe("machine.slice");
    expect(last({ restProcessorsBusy: null })).toEqual(["Kernel and the rest", "n/a", "–"]);
    expect([groupRows(summary(), "processors"), groupRows(null, "memory")]).toEqual([[], []]);
  });

  test("the value now names the one that uses most", () => {
    expect([valueNow(BUSY, told(), "cards"), valueNow(HELD, told(), 1)]).toEqual([
      "Most 6.4 · 3f9a1c2b4d5e", "Most 50 GiB · job-20260101T000000Z.service",
    ]);
    expect(valueNow(BUSY, told({ list: [LIST[3]] }), "cards")).toBe("n/a");
    expect([valueNow(BUSY, told({ list: [] }), "cards"), valueNow(BUSY, summary(), "cards")]).toEqual(["n/a", "n/a"]);
  });

  test("the sentence: where it comes from, what 1.0 is, when there is a line", () => {
    expect(groupsSentence(told())).toBe(
      "From the system's own accounting of its control groups: programs that start and end within seconds are counted too, " +
        "1.0 is one processor fully busy (this server has 64), and a line is drawn only while a group uses enough to be recorded.",
    );
    expect(groupsSentence(told({ truncated: true }))).toEndWith("There are more groups than are read: the others are in the rest.");
    // A folder with too many entries: then the rest is not known either.
    expect(groupsSentence(told({ truncated: true, restProcessorsBusy: null }))).toEndWith(
      "There are more groups than are read: the sums cover only the groups that were read.",
    );
    expect(groupsSentence(told({ restProcessorsBusy: null }))).toBe(groupsSentence(told()));
  });

  describe("the lines", () => {
    const keys = BUSY.keys(RECORDED.map(({ family }) => family));
    const history = {
      t: [0, 60],
      stepS: 60,
      series: [
        line("group.containers.cpu", [6, 6.5], { min: [5.96, 6.5], max: [6.3, 6.5] }),
        line("group.account-dev-one_a1b2c3.cpu", [0.9, null]),
        line("group.unit-web-service.cpu", [null, null]),
        line("group.unit-job-t-z-service_0a1b2c.cpu", [null, 8]),
      ],
    };
    const legend = (options = {}) => legendFor(BUSY, { keys, history, summary: told(), ...options });

    test("one per family with something in the range, by the name of what it is", () => {
      expect(legend().map(({ label, text }) => [label, text])).toEqual([
        ["Containers", "6.5"], ["Dev.One", "0.90"], ["job-*T*Z.service", "8.0"],
      ]);
      expect(legend({ index: 0 }).map(({ text }) => text)).toEqual(["6.0", "0.90", "n/a"]);
      expect(legend({ index: 0 })[0].span).toBe("6.0 to 6.3");
      // What the family is made of now, else the name of the line, as the server says it.
      expect(legend().map(({ title }) => title)).toEqual(["3f9a1c2b4d5e", "Dev.One", "job-20260101T000000Z.service"]);
      expect(legend({ summary: told({ list: [] }) }).map(({ label, title }) => [label, title])[1]).toEqual(["Dev.One", "Dev.One"]);
    });

    test("processors below 0.01 say so: the history has them as 0, memory as it is", () => {
      const own = BUSY.keys(["containers", "account-lab"]);
      const small = {
        t: [0, 60],
        stepS: 60,
        series: [line(own[0], [0.5, 0], { min: [0, 0], max: [2, 0] }), line(own[1], [0.01, null])],
      };
      const told0 = (options) => legendFor(BUSY, { keys: own, history: small, summary: told(), ...options }).map(({ text, span }) => [text, span]);
      expect(told0()).toEqual([["under 0.01", ""], ["0.01", ""]]);
      expect(told0({ index: 0 })[0]).toEqual(["0.50", "under 0.01 to 2.0"]);
      expect(told0({ index: 1 })[1][0]).toBe("n/a");
      const held = HELD.keys(["containers"]);
      const none = { t: [0], stepS: 60, series: [line(held[0], [0])] };
      expect(legendFor(HELD, { keys: held, history: none, summary: told() })[0].text).toBe("0 B");
    });

    test("a line keeps its look when others come and go", () => {
      const look = (entry) => [entry.token, entry.sample];
      const [containers, , job] = legend().map(look);
      const alone = { ...history, series: [history.series[3]] };
      expect(legend({ history: alone }).map(look)).toEqual([job]);
      expect(job).not.toEqual(containers);
    });

    test("32 families: no two look the same", () => {
      const many = BUSY.keys(Array.from({ length: 32 }, (_, i) => `unit-w${i}`));
      const full = { t: [0], stepS: 6, series: many.map((key) => line(key, [1])) };
      const { series } = chartInput(BUSY, { keys: many, history: full, summary: told(), mode: "cards" });
      expect(new Set(series.map(({ color, dash }) => JSON.stringify([color, dash]))).size).toBe(32);
    });

    test("two lines of one name have their whole one", () => {
      const own = BUSY.keys(["account-web", "unit-web", "unit-web_0a1b2c"]);
      const full = { t: [0], stepS: 6, series: own.map((key) => line(key, [1])) };
      const named = (...names) => {
        const recorded = names.map((label, i) => ({ family: ["account-web", "unit-web", "unit-web_0a1b2c"][i], label }));
        return legendFor(BUSY, { keys: own, history: full, summary: told({ list: [], recorded }) }).map(({ label }) => label);
      };
      expect(named("web", "web", "Web")).toEqual(["account-web", "unit-web", "Web"]);
      // One the answer does not name, as between two answers.
      expect(named("web", "Web")).toEqual(["web", "Web", "unit-web_0a1b2c"]);
    });

    test("what the charts are given: processors as they are, memory in one round unit", () => {
      const chart = (panel, own, more = {}) => chartInput(panel, { keys: own, history, summary: told(), mode: "cards", ...more });
      const busy = chart(BUSY, keys);
      expect(busy).toMatchObject({ yMin: 0, yMax: 8.8, top: 8.8, limits: [], highlight: null });
      expect(busy.series.map(({ values }) => values)).toEqual([[6, 6.5], [0.9, null], [null, 8]]);
      expect([0, 2.5, 8].map(busy.format)).toEqual(["0", "2.5", "8"]);
      const own = HELD.keys(["containers"]);
      const sizes = { ...history, series: [line(own[0], [20 * GIB, 40 * GIB])] };
      const held = chart(HELD, own, { history: sizes });
      expect(held.yMax).toBeCloseTo(44, 9);
      expect(held.series[0].values).toEqual([20, 40]);
      expect([0, 20].map(held.format)).toEqual(["0", "20 GiB"]);
      const nothing = { t: [0], stepS: 6, series: [] };
      expect(chart(BUSY, keys, { history: nothing })).toMatchObject({ series: [], yMax: 1, top: null });
      expect(chart(HELD, own, { history: nothing }).format(1)).toBe("1 GiB");
    });
  });
});

describe("what a run wrote", () => {
  // 1.2 M tokens in 8000 s.
  const wrote = (overrides = {}) =>
    usage({
      energyWh: 187.5, coveredS: 8000, lengthS: 8000,
      tokensOut: 1_200_000, tokensOutPerS: 150, tokensOutMore: false, ...overrides,
    });
  const row = (value, more = {}) => runRows(answerOf([run({ usage: value, ...more })]), { rangeS: 900 })[0];
  const SENTENCE = "Wrote 1.2 M tokens, 150 tokens/s on average, 6.4 k tokens per Wh.";

  test("a sentence behind what its cards did, and the mean for the column", () => {
    expect(row(wrote())).toMatchObject({ tokens: "150", wrote: SENTENCE.slice(6, -1) });
    expect(row(wrote()).text).toEndWith(`hottest 78 °C. ${SENTENCE}`);
    expect(row(wrote()).line).toEndWith(`188 Wh. ${SENTENCE}`);
    expect(bandOf([run({ usage: wrote() })]).lanes[0].segments[0].text).toBe(row(wrote()).line);
  });

  test("how much: whole numbers, then thousands and millions with one decimal", () => {
    const amount = (tokensOut) => row(wrote({ tokensOut, tokensOutPerS: null, energyWh: null })).wrote;
    expect([0, 1, 950, 999.6, 12_400, 999_960, 1_234_567, 2_500_000_000].map(amount)).toEqual([
      "0 tokens", "1 tokens", "950 tokens", "1 k tokens", "12.4 k tokens", "1 M tokens", "1.2 M tokens", "2.5 B tokens",
    ]);
    expect(row(wrote({ tokensOutPerS: 1240 })).tokens).toBe("1,240");
    expect(row(wrote({ tokensOut: 100, tokensOutPerS: 0.0125, energyWh: 187.5 })).wrote).toBe(
      "100 tokens, under 1 tokens/s on average, 0.5 tokens per Wh",
    );
  });

  test("not known: n/a in the column and nothing in the sentence", () => {
    for (const none of [null, usage(), wrote({ tokensOut: null, tokensOutPerS: null })]) {
      expect(row(none)).toMatchObject({ tokens: "n/a", wrote: "" });
      expect(row(none).text).not.toContain("Wrote");
    }
  });

  test("at least that much exactly when the run says that its engine may have written more", () => {
    const least = "at least 1.2 M tokens, 150 tokens/s on average";
    expect(row(wrote({ tokensOutMore: true })).wrote).toBe(least);
    expect(row(wrote({ tokensOutMore: true }), { endedUnseen: true })).toMatchObject({ wrote: least, energy: "at least 188 Wh" });
    // The length of its history says nothing of the count: an engine loads its model first.
    expect(row(wrote({ lengthS: 16_000, coveredS: 16_000 })).wrote).toBe(SENTENCE.slice(6, -1));
  });

  test("and so for a run that is still going", () => {
    const text = (tokensOutMore) => bandOf([run({ ...held, usage: wrote({ tokensOutMore }) })]).lanes[0].segments[0].text;
    expect(text(false)).toEndWith(SENTENCE);
    expect(text(true)).toEndWith("Wrote at least 1.2 M tokens, 150 tokens/s on average.");
  });

  test("without a rate the count stands alone, and a rate without a count is only in the column", () => {
    expect(row(wrote({ tokensOutPerS: null }))).toMatchObject({ tokens: "n/a", wrote: "1.2 M tokens, 6.4 k tokens per Wh" });
    expect(row(wrote({ tokensOut: null }))).toMatchObject({ tokens: "150", wrote: "" });
  });

  test("per watt-hour only when neither of the two is a part", () => {
    const without = "1.2 M tokens, 150 tokens/s on average";
    expect(row(wrote({ energyWh: null })).wrote).toBe(without);
    expect(row(wrote({ energyWh: 0 })).wrote).toBe(without);
    expect(row(wrote({ coveredS: 4000 }))).toMatchObject({ energy: "at least 188 Wh", wrote: without });
    expect(row(wrote({ tokensOut: 0, tokensOutPerS: 0 })).wrote).toBe("0 tokens, 0 tokens/s on average, 0 tokens per Wh");
  });

  test("whether any run of the answer has it", () => {
    expect(tellsTokens(answerOf([run({ usage: null }), run({ usage: wrote() })]))).toBe(true);
    expect(tellsTokens(answerOf([run({ usage: wrote({ tokensOut: 0, tokensOutPerS: 0 }) })]))).toBe(true);
    // A run whose page was read once has a count and no rate.
    expect(tellsTokens(answerOf([run({ usage: wrote({ tokensOutPerS: null }) })]))).toBe(true);
    for (const none of [null, answerOf([]), answerOf([run(), run({ usage: usage() }), run({ usage: null })])]) {
      expect(tellsTokens(none)).toBe(false);
    }
  });
});

describe("what needs a look", () => {
  const AT_S = 1_800_000_000;
  const engine = { port: 8000, name: "vLLM", model: "example-org/example-model" };
  const concern = (kind, subject, figure, overrides = {}) => ({
    id: kind, kind, subject, figure, beganAtS: AT_S - 240, endedAtS: null, endedUnseen: false, ...overrides,
  });
  const watching = (concerns, overrides = {}) => summary({ watch: { atMs: AT_S * 1000, concerns }, ...overrides });

  test("the line for none, one and several; the oldest first, as the server has them", () => {
    expect(watchLine(watching([]))).toEqual({ text: "Nothing needs a look", items: [] });
    const gone = concern("card-gone", { card: 1 }, null, { beganAtS: AT_S - 180 });
    expect(watchLine(watching([gone]))).toEqual({
      text: "1 thing needs a look",
      items: [{ id: "card-gone", text: "GPU 1 is gone · for 3 min" }],
    });
    const silent = concern("reader-silent", {}, null, { beganAtS: AT_S - 40 });
    expect(watchLine(watching([gone, silent]))).toMatchObject({
      text: "2 things need a look",
      items: [{}, { text: "The cards' reader is silent · for 40 s" }],
    });
  });

  test("not known is no line: an older server, no sample yet, no answer for a while", () => {
    expect(watchLine(null)).toBeNull();
    expect(watchLine(summary())).toBeNull();
    expect(watchLine(summary({ watch: null }))).toBeNull();
    expect(watchLine(watching([]), { missedPolls: 2 })).not.toBeNull();
    expect(watchLine(watching([]), { missedPolls: 3 })).toBeNull();
  });

  test("while it holds the figure is that of now; the worst where that is not known", () => {
    const now = summary({
      gpus: [card(2, { tempC: 87 })],
      host: { memoryUsedBytes: 96.4 * GIB, memoryTotalBytes: 100 * GIB },
      volumes: { atMs: 1, list: [{ id: "data", mount: "/data", fillPercent: 92.3, usedBytes: 1, totalBytes: 2 }] },
      engines: [{ port: 8000, requestsWaiting: 12 }],
    });
    const unknown = summary({ gpus: [card(2, NO_FIGURES)], host: {}, volumes: null, engines: null });
    for (const [each, text, without] of [
      [concern("card-hot", { card: 2 }, 88), "GPU 2 is hot: 87 °C, 3 °C under where it slows down", "GPU 2 is hot: up to 88 °C"],
      [concern("volume-full", { volume: "/data" }, 95), "/data is 93 % full", "/data is full: up to 95 %"],
      [concern("memory-low", {}, 2.5), "Memory is nearly used up: 3 % free", "Memory is nearly used up: down to 2 % free"],
      [concern("engine-waiting", { engine }, 20), "vLLM · example-model has 12 requests waiting and writes nothing", "vLLM · example-model has up to 20 requests waiting and writes nothing"],
    ]) {
      expect(concernText(each, now)).toBe(text);
      expect(concernText(each, unknown)).toBe(without);
      expect(concernText(each)).toBe(without);
    }
    expect(concernText(concern("card-hot", { card: 2 }, 91), summary({ gpus: [card(2, { tempC: 90 })] }))).toBe(
      "GPU 2 is hot: 90 °C, at or past where it slows down",
    );
  });

  test("once it is over the sentence is in the past, with the worst", () => {
    const over = { endedAtS: AT_S };
    for (const [kind, subject, figure, text] of [
      ["card-hot", { card: 2 }, 88, "GPU 2 was hot: up to 88 °C"],
      ["card-gone", { card: 1 }, null, "GPU 1 was gone"],
      ["reader-silent", {}, null, "The cards' reader was silent"],
      ["volume-full", { volume: "/data" }, 92.1, "/data was up to 93 % full"],
      ["memory-low", {}, 0.4, "Memory was nearly used up: down to under 1 % free"],
      ["engine-waiting", { engine }, 1, "vLLM · example-model had up to 1 request waiting and wrote nothing"],
      ["engine-waiting", { engine: { port: 8000, name: null, model: null } }, null, "The engine on port 8000 had requests waiting and wrote nothing"],
      ["a-newer-kind", {}, 1, "Something else needs a look"],
    ]) {
      expect(concernText(concern(kind, subject, figure, over), summary())).toBe(text);
    }
    // It did not come back: the monitor gave it up.
    const givenUp = concern("card-gone", { card: 1 }, null, { ...over, beganAtS: AT_S - 7 * 86_400, noLongerExpected: true });
    expect(concernText(givenUp, summary())).toBe("GPU 1 was gone and is no longer expected");
  });

  const run = (overrides = {}) => ({
    id: "c:one", kind: "container", container: "one", account: "root", ...{ engine: "vLLM", model: "example-org/example-model" }, program: "vllm",
    cards: [0, 1], startedAtS: AT_S - 4320, firstSeenS: AT_S - 4310, lastSeenS: AT_S - 15, endedAtS: AT_S, endedUnseen: false, usage: null, ...overrides,
  });
  const answer = (overrides = {}) => ({ fromS: AT_S - 3600, toS: AT_S, concerns: [], happenings: [], truncated: false, unknown: [], ...overrides });

  test("the list: the newest beginning first, with how long each held", () => {
    const rows = eventRows(
      answer({
        concerns: [
          concern("card-gone", { card: 0 }, null, { id: "a", beganAtS: AT_S - 3000, endedAtS: AT_S - 2960 }),
          concern("card-gone", { card: 1 }, null, { id: "b", beganAtS: AT_S - 2000, endedAtS: AT_S - 1000, endedUnseen: true }),
          concern("card-gone", { card: 2 }, null, { id: "c", beganAtS: AT_S - 100 }),
        ],
        happenings: [
          { id: "d", kind: "run-began", atS: AT_S - 2500, run: run() },
          { id: "e", kind: "run-ended", atS: AT_S, run: run() },
        ],
      }),
      { rangeS: 3600 },
    );
    expect(rows.map(({ key, what, held }) => [key, what, held])).toEqual([
      ["e", "A run ended after 1 h 12 min: vLLM · example-model", "–"],
      ["c", "GPU 2 is gone", "still"],
      ["b", "GPU 1 was gone", "ended unseen"],
      ["d", "A run began: vLLM · example-model on GPU 0, GPU 1", "–"],
      ["a", "GPU 0 was gone", "40 s"],
    ]);
    expect(rows[1].when).toBe(clockText((AT_S - 100) * 1000));
    expect(eventRows(null, { rangeS: 3600 })).toEqual([]);
  });

  test("a run that ended unseen says so, and what it used is told when it is known", () => {
    const ended = (overrides) => eventRows(answer({ happenings: [{ id: "e", kind: "run-ended", atS: AT_S, run: run(overrides) }] }), { rangeS: 3600 })[0];
    expect(ended({ endedUnseen: true }).what).toBe("A run ended unseen, after at least 1 h 11 min: vLLM · example-model");
    expect(ended({ endedUnseen: true, startedAtS: null, lastSeenS: AT_S - 4310 }).what).toBe("A run ended unseen: vLLM · example-model");
    expect(ended({ startedAtS: null, firstSeenS: AT_S - 30 }).what).toBe("A run ended after 30 s: vLLM · example-model");
    expect(ended().detail).toBe("");
    const usage = { utilPercent: 87, powerW: 600, energyWh: 192, hottestC: 78, coveredS: 4310, lengthS: 4310, tokensOut: null, tokensOutMore: false, tokensOutPerS: null };
    expect(ended({ usage }).detail).toBe("Its cards: busy 87% on average, 192 Wh.");
  });

  test("a run that was already going when the holders were read again", () => {
    const [row] = eventRows(answer({ happenings: [{ id: "e", kind: "run-began", atS: AT_S - 900, unseen: true, run: run() }] }), { rangeS: 3600 });
    expect(row.what).toBe("A run was already going: vLLM · example-model on GPU 0, GPU 1 (it began while the holders were not read)");
  });

  test("the time in which only the holders were not read has a sentence of its own", () => {
    const at = (s) => clockText((AT_S - s) * 1000);
    const stretch = (from, to) => ({ fromS: AT_S - from, toS: AT_S - to });
    const pause = answer({ holdersUnread: [stretch(2000, 1400)] });
    expect(unwatchedText(pause, { rangeS: 3600 })).toBe(
      `Who held the cards was not read from ${at(2000)} to ${at(1400)}: runs that began or ended then are told later or not at all.`,
    );
    expect(unwatchedMark(pause, { rangeS: 3600 })).toBe("holders not read all the time");
    // Where nothing was watched the holders were not read either: that is said once.
    const both = answer({ unknown: [stretch(3600, 2000)], holdersUnread: [stretch(3600, 1970), stretch(900, 600)] });
    expect(unwatchedText(both, { rangeS: 3600 })).toBe(
      `Nothing was watched from ${at(3600)} to ${at(2000)}: what happened then is not known. ` +
        `Who held the cards was not read from ${at(900)} to ${at(600)}: runs that began or ended then are told later or not at all.`,
    );
    expect(unwatchedMark(both, { rangeS: 3600 })).toBe("not watched all the time");
    expect(unwatchedMark(answer({ holdersUnread: [] }), { rangeS: 3600 })).toBe("");
    expect(unwatchedMark(null, { rangeS: 3600 })).toBe("");
  });

  test("the time nobody watched, at most three stretches by name", () => {
    const at = (s) => clockText((AT_S - s) * 1000);
    const unknown = [3000, 2000, 1000, 500].map((s) => ({ fromS: AT_S - s, toS: AT_S - s + 60 }));
    expect(unwatchedText(answer(), { rangeS: 3600 })).toBe("");
    expect(unwatchedText(answer({ unknown: unknown.slice(0, 1) }), { rangeS: 3600 })).toBe(
      `Nothing was watched from ${at(3000)} to ${at(2940)}: what happened then is not known.`,
    );
    expect(unwatchedText(answer({ unknown }), { rangeS: 3600 })).toStartWith("Nothing was watched 1 earlier time, from ");
  });
});

describe("energy over time", () => {
  const DAY = 86_400;
  const at = (text) => Date.parse(text) / 1000;
  const power = (index, avg) => line(`gpu.${index}.power`, avg, { kind: "watts" });
  // count steps from fromS on; watts: of each card the power at a step, by the step's start.
  // server: the server's own line of all cards, by a step's start.
  const drawn = ({ fromS, stepS, count, watts = [() => 100], server = null }) => {
    const t = Array.from({ length: count }, (_, i) => fromS + i * stepS);
    const together = server ? [line("gpus.power", t.map(server), { kind: "watts" })] : [];
    return { t, stepS, series: [...watts.map((of, index) => power(index, t.map(of))), ...together] };
  };
  // From one moment to another, both on a step.
  const between = (from, to, stepS, ...watts) => {
    const [fromS, toS] = [at(from), at(to)];
    return { ...drawn({ fromS, stepS, count: (toS - fromS) / stepS, ...(watts.length ? { watts } : {}) }), toS };
  };
  const over = ({ toS, ...history }, options) => energyOver(history, { cards: [0], timeZone: "UTC", toS, intervalMs: 5000, ...options });
  const panelOf = ({ toS, ...history }, options) => energyPanel(history, { cards: [0], timeZone: "UTC", toS, intervalMs: 5000, ...options });
  const amounts = (list) => list?.map(({ energyWh, least }) => [energyWh === null ? null : Math.round(energyWh * 100) / 100, least]);

  test("the lines it needs: the server's own of all cards, and each card's where the charts have them", () => {
    expect(energyKeys([0, 2], "cards")).toEqual(["gpu.0.power", "gpu.2.power", "gpus.power"]);
    for (const mode of ["summary", 2]) expect(energyKeys([0, 2], mode)).toEqual(["gpus.power"]);
    expect(energyKeys([], "cards")).toEqual([]);
    expect([ENERGY_PANEL.series, ENERGY_PANEL.title]).toEqual(["gpus.energy", "Energy"]);
  });

  test("its sentence says what the figures are and promises no pace", () => {
    for (const said of ["estimate", "records at its sampling pace", "rest of the server", "at least"]) {
      expect(ENERGY_PANEL.sentence).toContain(said);
    }
    expect(ENERGY_PANEL.sentence).not.toMatch(/seconds|\d/);
  });

  describe("the sum", () => {
    test("steady power over the time: 300 W for a quarter of an hour are 75 Wh", () => {
      const found = over(drawn({ fromS: 0, stepS: 6, count: 150, watts: [() => 300] }), { rangeS: 900 });
      expect(amounts([found?.total])).toEqual([[75, false]]);
      expect(found.buckets).toEqual([]);
    });

    test("a step without a figure adds nothing, and from a tenth of the time on it is at least", () => {
      const missing = (count) =>
        amounts([over(drawn({ fromS: 0, stepS: 60, count: 60, watts: [(s) => (s < count * 60 ? null : 600)] }), { rangeS: 3600 })?.total]);
      expect(missing(0)).toEqual([[600, false]]);
      // The first step with a figure may have been read in part: it counts as missing too.
      expect(missing(5)).toEqual([[540, false]]);
      expect(missing(6)).toEqual([[530, true]]);
      expect(missing(60)).toEqual([[null, false]]);
    });

    test("a real zero is zero", () => {
      expect(amounts([over(drawn({ fromS: 0, stepS: 60, count: 60, watts: [() => 0] }), { rangeS: 3600 })?.total])).toEqual([[0, false]]);
    });

    test("the step that is still going counts for the time that has passed in it", () => {
      const history = drawn({ fromS: 0, stepS: 3600, count: 2, watts: [() => 100] });
      const total = (toS) => amounts([over({ ...history, toS }, { rangeS: 7200 })?.total])[0][0];
      expect([5400, 7200].map(total)).toEqual([150, 200]);
      // A page whose clock is ahead, or behind.
      expect([99_999, 60].map(total)).toEqual([200, 100]);
    });

    test("each card and all of them; one that is covered in part makes the sum at least", () => {
      const watts = [() => 100, (s) => (s < 1800 ? null : 200), () => null];
      const found = over(drawn({ fromS: 0, stepS: 60, count: 60, watts }), { cards: [0, 1], rangeS: 3600 });
      expect(amounts(found?.cards)).toEqual([[100, false], [96.67, true]]);
      expect(found.cards.map(({ index }) => index)).toEqual([0, 1]);
      expect(amounts([found.total])).toEqual([[196.67, true]]);
      // A card nobody read is not known, and what it took is missing in the sum.
      const third = over(drawn({ fromS: 0, stepS: 60, count: 60, watts }), { cards: [0, 2], rangeS: 3600 });
      expect(amounts([...third.cards, third.total])).toEqual([[100, false], [null, false], [100, true]]);
    });

    test("without every card's own line only the sum of the server is told", () => {
      const t = [0, 60];
      const together = { t, stepS: 60, series: [power(1, [60, 60]), line("gpus.power", [600, 600])] };
      const found = over({ ...together, toS: 120 }, { cards: [0, 1], rangeS: 300 });
      expect([amounts([found?.total]), found?.cards]).toEqual([[[20, false]], []]);
      expect(over({ t, stepS: 60, series: [power(1, [60, 60])], toS: 120 }, { cards: [0, 1], rangeS: 300 })).toBeNull();
    });

    test("nothing without cards, and nothing without a history", () => {
      expect(over(drawn({ fromS: 0, stepS: 60, count: 5 }), { cards: [], rangeS: 300 })).toBeNull();
      for (const history of [null, { t: [], stepS: 0, series: [] }, { t: [0, 900], stepS: 0, series: [] }]) {
        expect(energyOver(history, { cards: [0], rangeS: 900 })).toBeNull();
        expect(energyPanel(history, { cards: [0], rangeS: 900 })).toBeNull();
      }
    });
  });

  describe("never more than was measured", () => {
    // Steps from the start of a range to now, in which readings came only between the given moments.
    const read = ({ now, stepS, rangeS, from, to = now, watts = 300 }) => {
      const nowS = at(now);
      const lastS = Math.floor(nowS / stepS) * stepS;
      const count = rangeS / stepS;
      const inside = (s) => s + stepS > at(from) && s < Math.min(at(to), nowS);
      return { ...drawn({ fromS: lastS - (count - 1) * stepS, stepS, count, watts: [(s) => (inside(s) ? watts : null)] }), toS: nowS };
    };

    test("a monitor that began at 13:50 with 300 W: at 14:30 no more than the 200 Wh of its 40 minutes", () => {
      const told = [[DAY, 120], [7 * DAY, 900], [30 * DAY, 3600]].map(([rangeS, stepS]) => {
        const history = read({ now: "2026-02-03T14:30:00Z", stepS, rangeS, from: "2026-02-03T13:50:00Z" });
        const { value, bars } = panelOf(history, { rangeS });
        return [value, bars.at(-1).text];
      });
      expect(told).toEqual([
        ["at least 190 Wh", "14:00 to 14:30 (part of the hour): 150 Wh"],
        ["at least 150 Wh", "Tue 3 Feb, until 14:30 (part of the day): at least 150 Wh"],
        ["at least 150 Wh", "Tue 3 Feb, until 14:30 (part of the day): at least 150 Wh"],
      ]);
    });

    test("a pause inside a day of the 30 days: the hours at its edges do not count", () => {
      const pause = [at("2026-02-03T10:20:00Z"), at("2026-02-03T14:40:00Z")];
      const watts = (s) => (s >= pause[0] && s + 3600 <= pause[1] ? null : 100);
      const history = between("2026-02-02T00:00:00Z", "2026-02-05T00:00:00Z", 3600, watts);
      const { bars } = panelOf(history, { rangeS: 30 * DAY });
      // 19 hours and 40 minutes were read of the day; three hours have no figure at all.
      expect(bars.map(({ text }) => text)).toEqual(["Mon 2 Feb: 2.40 kWh", "Tue 3 Feb: at least 1.90 kWh", "Wed 4 Feb: 2.40 kWh"]);
    });

    test("only a neighbour inside the range makes an edge, and one step between two gaps is not told", () => {
      const steps = (avg, options) => {
        const history = { t: avg.map((_, i) => i * 3600), stepS: 3600, series: [power(0, avg)], toS: avg.length * 3600 };
        return amounts([over(history, { rangeS: 3600, ...options })?.total])[0];
      };
      expect(steps([100, 100])).toEqual([200, false]);
      expect(steps([100])).toEqual([100, false]);
      expect(steps([100, null, null, 100, 100])).toEqual([100, true]);
      expect(steps([null, 100, null])).toEqual([null, false]);
      // The last step is an edge like any other.
      expect(steps([100, 100, null, 100])).toEqual([100, true]);
    });

    test("readings that are too few for a figure are said to be so", () => {
      const few = panelOf(read({ now: "2026-02-03T14:30:00Z", stepS: 3600, rangeS: 30 * DAY, from: "2026-02-03T14:10:00Z" }), { rangeS: 30 * DAY });
      expect([few.value, few.known, few.note]).toEqual(["n/a", false, "Too few readings in this range for a figure."]);
      const none = panelOf(drawn({ fromS: 0, stepS: 60, count: 60, watts: [() => null] }), { rangeS: 3600 });
      expect([none.value, none.known, none.note]).toEqual(["n/a", false, null]);
    });
  });

  describe("ordinary sampling is not missing time", () => {
    const steps = ({ avg, stepS, toS, intervalMs, rangeS = 300 }) =>
      amounts([over({ t: avg.map((_, i) => i * stepS), stepS, series: [power(0, avg)], toS }, { rangeS, intervalMs })?.total])[0];

    test("a sample every 60 seconds on the 5 minutes: the steps that have none yet do not count", () => {
      const avg = [600, 600, 600, null, null];
      // The last two steps began 85 and 24 seconds ago.
      expect(steps({ avg, stepS: 61, toS: 268, intervalMs: 60_000 })).toEqual([30.5, false]);
      // From 90 seconds on a step should have had one.
      expect(steps({ avg, stepS: 61, toS: 273, intervalMs: 60_000 })).toEqual([20.33, true]);
      expect(steps({ avg: [600, 600, 600, 600, null], stepS: 61, toS: 300, intervalMs: 60_000 })).toEqual([40.67, false]);
    });

    test("an hour that has just begun has no bar before its first reading", () => {
      const watts = (s) => (s < at("2026-02-03T12:00:00Z") ? 100 : null);
      const history = { ...between("2026-02-03T10:00:00Z", "2026-02-03T12:02:00Z", 120, watts), toS: at("2026-02-03T12:00:04Z") };
      expect(panelOf(history, { rangeS: DAY }).bars.map(({ text }) => text)).toEqual(["10:00 to 11:00: 100 Wh", "11:00 to 12:00: 100 Wh"]);
      const later = panelOf({ ...history, toS: at("2026-02-03T12:01:00Z") }, { rangeS: DAY });
      expect(later.bars.at(-1).text).toBe("12:00 to 12:01 (part of the hour): not known");
    });

    test("a single sample that came late is taken as read; two in a row are a gap", () => {
      const of = (avg, stepS = 6) => steps({ avg, stepS, toS: avg.length * stepS, intervalMs: 5000 });
      // 3600 W, so that a step of six seconds is 6 Wh.
      expect(of([3600, 3600, null, 7200, 7200])).toEqual([6 + 6 + 9 + 12 + 12, false]);
      expect(of([3600, 3600, null, null, 3600, 3600])).toEqual([12, true]);
      expect(of([3600, null, 3600, null, 3600])).toEqual([30, false]);
      // Beside the range's own ends nothing says what was drawn.
      expect(of([null, 3600, 3600, 3600])).toEqual([12, true]);
      // A step of two intervals and more is not empty because of one late sample.
      expect(of([3600, 3600, null, 3600, 3600], 10)).toEqual([20, true]);
    });
  });

  describe("the server's own line of all cards", () => {
    const hour = { fromS: 0, stepS: 60, count: 60 };

    test("a card the summary does not list is not lost, and the total is at least", () => {
      // It was there for the first quarter of an hour.
      const history = drawn({ ...hour, watts: [() => 100], server: (s) => (s < 900 ? 300 : 100) });
      const found = over(history, { rangeS: 3600 });
      expect(amounts([found.total, ...found.cards])).toEqual([[150, true], [100, false]]);
    });

    test("only the hour in which the two differ says so", () => {
      const from = at("2026-02-03T10:00:00Z");
      const history = drawn({ fromS: from, stepS: 120, count: 90, watts: [() => 100], server: (s) => (s < from + 240 ? 200 : 100) });
      const { bars, value } = panelOf(history, { rangeS: DAY });
      expect(bars.map(({ state }) => state)).toEqual(["least", "known", "known"]);
      expect(value).toBe("at least 307 Wh");
    });

    test("up to one percent apart they are the same", () => {
      const total = (server) => amounts([over(drawn({ ...hour, watts: [() => 100, () => 100], server: () => server }), { cards: [0, 1], rangeS: 3600 }).total])[0];
      expect([198, 200, 202].map(total)).toEqual([[198, false], [200, false], [202, false]]);
      expect([197, 203].map(total)).toEqual([[197, true], [203, true]]);
    });

    test("a card that left in the middle of a step counts there with what was read of it", () => {
      // The second card was read for half of the second hour: the server's line has it.
      const history = {
        t: [0, 3600, 7200], stepS: 3600, toS: 10_800,
        series: [power(0, [100, 100, 100]), power(1, [200, 200, null]), line("gpus.power", [300, 200, 100])],
      };
      const found = over(history, { cards: [0, 1], rangeS: 3600 });
      expect(amounts([found.total, ...found.cards])).toEqual([[600, true], [300, false], [200, true]]);
    });

    test("it is the total where a card was read for a part of a step, which the cards' lines do not tell", () => {
      // 100 W for the whole hour and 200 W for half of it.
      const history = { t: [0], stepS: 3600, toS: 3600, series: [power(0, [100]), power(1, [200]), line("gpus.power", [200])] };
      const found = over(history, { cards: [0, 1], rangeS: 3600 });
      expect(amounts([found.total, ...found.cards])).toEqual([[200, true], [100, false], [200, false]]);
      const shown = panelOf(history, { cards: [0, 1], rangeS: DAY });
      expect([shown.value, shown.apart, shown.bars[0].text]).toEqual(["at least 200 Wh", true, "00:00 to 01:00: at least 200 Wh"]);
    });

    test("only where the two differ need the cards not add up to the total", () => {
      const apart = (server, watts = () => 100) => panelOf(drawn({ ...hour, watts: [watts, watts], server }), { cards: [0, 1], rangeS: 3600 }).apart;
      expect([200, 202, 198].map((all) => apart(() => all))).toEqual([false, false, false]);
      expect([300, 150].map((all) => apart(() => all))).toEqual([true, true]);
      expect(apart((s) => (s === 600 ? 150 : 200))).toBe(true);
      // Without the server's line the total is their sum, and without a total there is nothing to add up to.
      expect(apart(null)).toBe(false);
      expect(apart((s) => (s === 600 ? 300 : null), (s) => (s === 600 ? 100 : null))).toBe(false);
      expect(ENERGY_PANEL.apart).toBe("The cards' figures need not add up to the total: not every card was read all the time.");
    });

    test("a step without it takes the sum of the cards' lines", () => {
      const total = (server) => {
        const series = [power(0, [100, 100, 100, 100]), power(1, [200, 200, 200, 200]), ...(server ? [line("gpus.power", server)] : [])];
        return amounts([over({ t: [0, 3600, 7200, 10_800], stepS: 3600, toS: 14_400, series }, { cards: [0, 1], rangeS: 3600 }).total])[0];
      };
      expect(total(null)).toEqual([1200, false]);
      // Of its own steps the one beside the gap does not count.
      expect(total([null, 300, 300, 300])).toEqual([900, true]);
    });

    test("without the cards' lines it stands alone", () => {
      const history = drawn({ ...hour, watts: [], server: () => 400 });
      const shown = panelOf(history, { cards: [], rangeS: 3600 });
      expect([shown?.value, shown?.cards]).toEqual(["Total 400 Wh", []]);
    });
  });

  describe("the hours and days", () => {
    test("up to 6 hours none, for 24 hours the hours of the clock, beyond that days", () => {
      const kinds = RANGES.map(({ seconds }) => over(drawn({ fromS: 0, stepS: 900, count: 192 }), { rangeS: seconds })?.buckets.length);
      expect(kinds).toEqual([0, 0, 0, 0, 48, 2, 2]);
    });

    test("the first and the last hour are only a part", () => {
      const history = between("2026-02-03T10:40:00Z", "2026-02-03T13:10:00Z", 120, () => 300);
      const { buckets } = over({ ...history, toS: at("2026-02-03T13:09:00Z") }, { rangeS: DAY }) ?? {};
      expect(amounts(buckets)).toEqual([[100, false], [300, false], [300, false], [45, false]]);
      expect(panelOf({ ...history, toS: at("2026-02-03T13:09:00Z") }, { rangeS: DAY }).bars.map(({ text }) => text)).toEqual([
        "10:40 to 11:00 (part of the hour): 100 Wh",
        "11:00 to 12:00: 300 Wh",
        "12:00 to 13:00: 300 Wh",
        "13:00 to 13:09 (part of the hour): 45 Wh",
      ]);
      // A range that begins and ends on the hour has no part.
      const whole = panelOf(between("2026-02-03T10:00:00Z", "2026-02-03T12:00:00Z", 120), { rangeS: DAY });
      expect(whole.bars.map(({ text }) => text)).toEqual(["10:00 to 11:00: 100 Wh", "11:00 to 12:00: 100 Wh"]);
      expect(whole.note).toBe("");
    });

    test("each knows how much of it is covered: 95 percent, 50 percent, nothing", () => {
      // Of 12:00 to 13:00 three minutes are missing, of the next hour half, of the last all.
      const watts = (s) => {
        const minute = (s - at("2026-02-03T12:00:00Z")) / 60;
        if (minute >= 120 || (minute >= 57 && minute < 60) || (minute >= 60 && minute < 90)) return null;
        return 300;
      };
      // The minutes beside what is missing do not count either.
      const history = between("2026-02-03T12:00:00Z", "2026-02-03T15:00:00Z", 60, watts);
      const found = over(history, { rangeS: DAY });
      expect(amounts(found?.buckets)).toEqual([[280, false], [140, true], [null, false]]);
      expect(amounts([found.total])).toEqual([[420, true]]);
      const { bars, value } = panelOf(history, { rangeS: DAY });
      expect(value).toBe("at least 420 Wh");
      expect(bars.map(({ text }) => text)).toEqual([
        "12:00 to 13:00: 280 Wh",
        "13:00 to 14:00: at least 140 Wh",
        "14:00 to 15:00: not known",
      ]);
      expect(bars.map(({ state, share }) => [state, share])).toEqual([["known", 100], ["least", 50], ["unknown", null]]);
    });

    test("a part of an hour is measured by its own time, not by a whole hour", () => {
      const history = between("2026-02-03T12:50:00Z", "2026-02-03T14:00:00Z", 60, () => 60);
      expect(amounts(over(history, { rangeS: DAY })?.buckets)).toEqual([[10, false], [60, false]]);
    });

    test("days in the zone of the reader, also one of 23 and one of 25 hours", () => {
      const zone = { rangeS: 7 * DAY, timeZone: "Europe/Berlin" };
      const spring = panelOf(between("2026-03-26T23:00:00Z", "2026-03-30T22:00:00Z", 900), zone);
      expect(spring?.bars.map(({ text }) => text)).toEqual([
        "Fri 27 Mar: 2.40 kWh",
        "Sat 28 Mar: 2.40 kWh",
        "Sun 29 Mar: 2.30 kWh",
        "Mon 30 Mar: 2.40 kWh",
      ]);
      const autumn = panelOf(between("2026-10-23T22:00:00Z", "2026-10-26T23:00:00Z", 900), zone);
      expect(autumn?.bars.map(({ text }) => text)).toEqual([
        "Sat 24 Oct: 2.40 kWh",
        "Sun 25 Oct: 2.50 kWh",
        "Mon 26 Oct: 2.40 kWh",
      ]);
    });

    test("the hours around a change of the clock keep their length", () => {
      const hours = (from, to) => {
        const { bars } = panelOf(between(from, to, 120), { rangeS: DAY, timeZone: "Europe/Berlin" }) ?? {};
        expect(new Set(bars?.map(({ key }) => key)).size).toBe(bars?.length);
        return bars?.map(({ text }) => text);
      };
      expect(hours("2026-03-29T00:00:00Z", "2026-03-29T02:00:00Z")).toEqual(["01:00 to 02:00: 100 Wh", "03:00 to 04:00: 100 Wh"]);
      expect(hours("2026-10-25T00:00:00Z", "2026-10-25T02:00:00Z")).toEqual(["02:00 to 03:00: 100 Wh", "02:00 to 03:00: 100 Wh"]);
    });

    test("a step belongs to the day it begins in, also where no step begins at midnight", () => {
      // Midnight is at 18:30 UTC there, and the steps are whole hours.
      const history = between("2026-02-01T19:00:00Z", "2026-02-03T19:00:00Z", 3600);
      const zone = { rangeS: 30 * DAY, timeZone: "Asia/Kolkata" };
      expect(panelOf(history, zone)?.bars.map(({ text }) => text)).toEqual(["Mon 2 Feb: 2.40 kWh", "Tue 3 Feb: 2.40 kWh"]);
    });

    test("the first and the last day say from when and until when", () => {
      const history = between("2026-02-02T14:15:00Z", "2026-02-04T08:15:00Z", 900);
      const { bars, note } = panelOf({ ...history, toS: at("2026-02-04T08:05:00Z") }, { rangeS: 7 * DAY }) ?? {};
      expect(bars?.map(({ text }) => text)).toEqual([
        "Mon 2 Feb, from 14:15 (part of the day): 975 Wh",
        "Tue 3 Feb: 2.40 kWh",
        "Wed 4 Feb, until 08:05 (part of the day): 808 Wh",
      ]);
      expect(note).toBe("The first and the last bar are only a part of their day.");
      const open = panelOf({ ...history, toS: at("2026-02-04T08:05:00Z"), t: history.t.slice(-10), series: [power(0, Array(10).fill(100))] }, { rangeS: 7 * DAY });
      expect(open.bars.map(({ text }) => text)).toEqual(["Wed 4 Feb, 05:45 to 08:05 (part of the day): 233 Wh"]);
    });
  });

  describe("the panel", () => {
    test("a total without bars for a short range, with a line that says where they are", () => {
      const shown = panelOf(drawn({ fromS: 0, stepS: 60, count: 360, watts: [() => 570] }), { rangeS: 6 * 3600 });
      expect(shown).toMatchObject({ value: "Total 3.42 kWh", known: true, bars: [] });
      expect(shown.note).toBe("Choose 24 h for a bar per hour, 7 d or 30 d for a bar per day.");
    });

    test("not known is n/a, and a zero stays a zero with bars of no height", () => {
      const history = (watts) => between("2026-02-03T10:00:00Z", "2026-02-03T12:00:00Z", 120, () => watts);
      expect(panelOf(history(null), { rangeS: DAY })).toMatchObject({ value: "n/a", known: false });
      const zero = panelOf(history(0), { rangeS: DAY });
      expect(zero).toMatchObject({ value: "Total 0 Wh", known: true });
      expect(zero.bars.map(({ state, share }) => [state, share])).toEqual([["known", 0], ["known", 0]]);
    });

    test("each card under its own look", () => {
      const watts = [() => 100, (s) => (s < 1800 ? null : 200), () => null];
      const { cards } = panelOf(drawn({ fromS: 0, stepS: 60, count: 60, watts }), { cards: [0, 1, 2], rangeS: 3600 }) ?? {};
      expect(cards?.map(({ index, label, mark, token, text }) => [index, label, mark, token, text])).toEqual([
        [0, "GPU 0", "●", "--chart-gpu-0", "100 Wh"],
        [1, "GPU 1", "■", "--chart-gpu-1", "at least 97 Wh"],
        [2, "GPU 2", "▲", "--chart-gpu-2", "n/a"],
      ]);
    });

    test("a few labels: every sixth hour, every other day of a week, every seventh of a month", () => {
      const labels = (from, to, stepS, rangeS) =>
        (panelOf(between(from, to, stepS), { rangeS })?.bars ?? []).map(({ label }) => label).filter(Boolean);
      expect(labels("2026-02-03T10:20:00Z", "2026-02-04T10:20:00Z", 120, DAY)).toEqual(["12", "18", "00", "06"]);
      expect(labels("2026-01-28T10:00:00Z", "2026-02-04T10:00:00Z", 900, 7 * DAY)).toEqual(["29 Jan", "31 Jan", "2 Feb", "4 Feb"]);
      expect(labels("2026-01-05T10:00:00Z", "2026-02-04T10:00:00Z", 3600, 30 * DAY)).toEqual(["7 Jan", "14 Jan", "21 Jan", "28 Jan", "4 Feb"]);
    });
  });
});
