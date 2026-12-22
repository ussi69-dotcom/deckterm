import { describe, expect, test } from "bun:test";
import {
  CARD_STYLES,
  PANELS,
  RANGES,
  SUMMARY_STYLE,
  axisFor,
  cardStyle,
  chartInput,
  chunk,
  keysFor,
  clockText,
  legendFor,
  limitsFor,
  mergeHistories,
  momentText,
  newestValue,
  panelForSeries,
  resolutionText,
  stateLine,
  tierFor,
  tiles,
  valueAt,
  valueNow,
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
