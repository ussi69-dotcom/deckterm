import { describe, expect, test } from "bun:test";
import {
  CARDS_PLACE,
  CARD_FIGURES,
  CARD_STYLES,
  ENERGY_PANEL,
  ENGINE_PANEL,
  EXTRA_PANELS,
  FORMATS,
  GROUP_PANELS,
  HEALTH_PANELS,
  HEALTH_SERIES,
  HOLDERS_PLACE,
  NEVER_PAUSED,
  NO_FILTER,
  PANELS,
  RANGES,
  SERVICES_PLACE,
  SUMMARY_STYLE,
  USUAL_FIGURE,
  USUAL_MODE,
  axisFor,
  cardStyle,
  cardsNow,
  cardsRest,
  chartInput,
  chunk,
  keysFor,
  clockText,
  compareRuns,
  configurationKey,
  datedClock,
  energyEdges,
  energyPanel,
  concernText,
  engineLine,
  enginePorts,
  engineRuns,
  eventRows,
  eventsInTime,
  extraPanels,
  figureNamed,
  figureOf,
  figureShows,
  groupRows,
  groupsSentence,
  healthFacts,
  heldValue,
  holderLine,
  holderRows,
  holderUsage,
  isFiltered,
  isServerPanel,
  knownFromText,
  unheldState,
  legendFor,
  limitsFor,
  mergeHistories,
  modelLooks,
  modelNameOf,
  momentText,
  newestValue,
  panelForSeries,
  nearestInTime,
  readUntil,
  readsEngines,
  recordNumbers,
  resolutionText,
  runBand,
  runRows,
  sensorRows,
  shareOfRange,
  spanStepS,
  stateLine,
  steadyFigures,
  tellsTokens,
  tellsUsage,
  tierFor,
  tiles,
  unwatchedMark,
  unwatchedText,
  valueAt,
  valueNow,
  watchLine,
  whyNotByRecord,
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

// What the summary has of a pause by the host's file, in each of its three states: the file is
// there, it could not be checked, and nobody has looked for it yet.
// fileEndedMs, switchEndedMs: when the last pause of that cause ended; null: none is known.
const pausedAs = (overrides = {}) => ({
  switchSinceMs: null, fileSinceMs: 990_000, fileEndedMs: null, switchEndedMs: null, file: "present", stillOpen: [], ...overrides,
});
const PRESENT = pausedAs();
const UNCHECKED = pausedAs({ file: "unknown" });
const FIRST_LOOK = pausedAs({ file: "unknown", fileSinceMs: null });
// The server's own figures while it holds, and the cards as they were read last.
const NO_HOST = {
  cpuPercent: null, memoryUsedBytes: null, memoryTotalBytes: null, load1: null,
  diskReadBytesPerS: null, diskWrittenBytesPerS: null, netReceivedBytesPerS: null, netSentBytesPerS: null,
};
// cardsStopped as the server says it where nothing but the cards' own reads is still open.
const heldSummary = (cause, { quietState = "on", ...overrides } = {}) => {
  const paused = cause && { cardsStopped: quietState === "on", ...cause };
  return summary({ quiet: true, quietState, paused, host: NO_HOST, volumes: null, groups: null, health: null, holders: null, engines: null, ...overrides });
};

describe("ranges", () => {
  test("seven ranges from five minutes to thirty days, 6 hours first shown", () => {
    expect(RANGES.map(({ label, seconds }) => [label, seconds])).toEqual([
      ["5 min", 300],
      ["15 min", 900],
      ["1 h", 3600],
      ["6 h", 21600],
      ["24 h", 86400],
      ["7 days", 604800],
      ["30 days", 2592000],
    ]);
    expect(RANGES.filter((range) => range.initial).map((range) => range.seconds)).toEqual([21_600]);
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

  test("while the pause file holds the server's say so, and the cards' and the engines' once that pause is in force", () => {
    // The summary keeps the cards' last figures all through a pause.
    const now = (s) => [...PANELS, ENGINE_PANEL].map((panel) => valueNow(panel, s, "cards"));
    const cards = ["Mean 50%", "48 / 192 GiB", "Hottest 53 °C · GPU 3", "Total 1.23 kW"];
    for (const [paused, text] of [
      [PRESENT, "Paused by the host"],
      [pausedAs({ switchSinceMs: 980_000 }), "Paused by the host"],
      [UNCHECKED, "Paused"],
      [FIRST_LOOK, "Not read yet"],
    ]) {
      expect(now(heldSummary(paused))).toEqual(Array(8).fill(text));
      // The server's from the moment it is asked for; the cards' reader may still deliver then.
      expect(now(heldSummary(paused, { quietState: "stopping" }))).toEqual([...cards, text, text, text, "n/a"]);
      expect(valueNow(PANELS[0], heldSummary(paused), 1)).toBe(text);
    }
    expect(heldValue(PANELS[0], heldSummary(PRESENT))).toEqual({ text: "Paused by the host", title: "GPU busy, not read while the host pauses" });
    expect(heldValue(PANELS[0], heldSummary(PRESENT, { quietState: "stopping" }))).toBeNull();
    // The switch alone leaves the server's figures on, and one that is not known is n/a. No
    // header has its words: the view shows the cards without figures then.
    const bySwitch = pausedAs({ file: "absent", fileSinceMs: null, switchSinceMs: 990_000 });
    expect(now(summary({ quiet: true, quietState: "on", paused: bySwitch })).slice(4, 7)).toEqual(now(summary()).slice(4, 7));
    expect(now(heldSummary(bySwitch)).slice(4)).toEqual(["n/a", "n/a", "n/a", "n/a"]);
    expect([...PANELS, ENGINE_PANEL].map((panel) => heldValue(panel, heldSummary(bySwitch)))).toEqual(Array(8).fill(null));
  });

  test("a pause is in force only when the server says both", () => {
    const rests = (quiet, quietState) => cardsRest(summary({ quiet, quietState }));
    expect([rests(true, "on"), rests(true, "stopping"), rests(true, "failed"), rests(true, undefined), rests(false, "off")]).toEqual([true, false, false, false, false]);
    expect(cardsRest(null)).toBe(false);
  });

  test("cards that the switch has stopped stay at rest while the pause file comes and another read of the server hangs", () => {
    const both = pausedAs({ switchSinceMs: 980_000, stillOpen: ["volumes"] });
    const hanging = heldSummary({ ...both, cardsStopped: true }, { quietState: "stopping" });
    expect(cardsRest(hanging)).toBe(true);
    expect(valueNow(PANELS[0], hanging, "cards")).toBe("Paused by the host");
    // Their reader has not ended, or one of their reads is open; and a server from before the field.
    expect(cardsRest(heldSummary({ ...both, stillOpen: ["card-list"], cardsStopped: false }, { quietState: "stopping" }))).toBe(false);
    expect(cardsRest(summary({ quiet: true, quietState: "stopping", paused: both }))).toBe(false);
    // Without the setting the whole pause of the switch is waited for, as before the field.
    const unset = { ...both, file: "none", fileSinceMs: null, stillOpen: ["records"], cardsStopped: true };
    expect(cardsRest(summary({ quiet: true, quietState: "stopping", paused: unset }))).toBe(false);
    // Without a pause the field is no pause: there may be no reader at all.
    expect(cardsRest(summary({ paused: pausedAs({ file: "absent", fileSinceMs: null, cardsStopped: true }) }))).toBe(false);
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
      axisWidth: 72,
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

  test("the time of a pause is a gap: a null for each step of it, and no 0", () => {
    const t = [0, 60, 120, 180, 240];
    const gap = (first, last) => [first, null, null, null, last];
    const answers = [
      { t, stepS: 60, series: [{ key: "gpu.0.power", avg: gap(100, 310) }] },
      { t, stepS: 60, series: [{ key: "host.load", avg: gap(3, 2), min: gap(1, 1), max: gap(5, 4) }, { key: "host.mem", avg: gap(42 * GIB, 40 * GIB) }] },
    ];
    const drawn = (series, key) => chart(series, [key], { history: mergeHistories(answers), summary: heldSummary(PRESENT) });
    expect(drawn("gpus.power", "gpu.0.power").series[0].values).toEqual(gap(100, 310));
    expect(drawn("host.load", "host.load").series[0]).toMatchObject({ values: gap(3, 2), min: gap(1, 1), max: gap(5, 4) });
    // The capacity is not known in the pause either: the axis follows the values.
    expect(drawn("host.mem", "host.mem")).toMatchObject({ yMax: 46.2, limits: [], series: [{ values: gap(42, 40) }] });
    // A finer answer on longer steps: only one that lies in the pause as a whole is empty.
    const coarse = { t: [0, 120], stepS: 120, series: [{ key: "host.cpu", avg: [30, 20] }] };
    const { series } = mergeHistories([coarse, { t: [0, 60, 120, 180], stepS: 60, series: [{ key: "host.load", avg: [3, null, null, null] }] }]);
    expect(series[1].avg).toEqual([3, null]);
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

  describe("while the pause file holds", () => {
    // In a long range the last figure before the pause is in one of the newest steps.
    const [SPACE, DISKS] = EXTRA_PANELS;
    const LINES = [
      [panelForSeries("gpus.util"), "gpu.0.util", "20% to 90%"],
      [panelForSeries("gpus.util"), "gpus.util", "20% to 90%"],
      [panelForSeries("host.cpu"), "host.cpu", "20% to 90%"],
      [SPACE, "host.vol.data.fill", "20% to 90%"],
      [DISKS, "host.disk.read", "20 B/s to 90 B/s"],
      [HEALTH_PANELS[0], "health.temp.cpu", "20 °C to 90 °C"],
      [GROUP_PANELS.memory, "group.example.mem", "20 B to 90 B"],
      [ENGINE_PANEL, "engine.8000.out", "20 to 90 tokens/s"],
    ];
    const told = (paused, index = null) =>
      LINES.map(([panel, key]) => {
        const own = { t: [0, 3600], stepS: 3600, series: [line(key, [50, 60], { min: [20, 55], max: [90, 65] })] };
        const [entry] = legendFor(panel, { keys: [key], history: own, index, summary: heldSummary(paused) });
        return [key, entry.text, entry.detail, entry.span];
      });

    test("no line of the machine has a newest value: the server's, the cards' and the engines'", () => {
      for (const paused of [PRESENT, UNCHECKED, FIRST_LOOK]) {
        expect(told(paused)).toEqual(LINES.map(([, key]) => [key, "n/a", "", ""]));
      }
    });

    test("under the cursor stands what was read then", () => {
      for (const [place, [key, text, , span]] of told(PRESENT, 0).entries()) {
        expect([key, text === "n/a", span]).toEqual([key, false, LINES[place][2]]);
      }
    });

    test("the counts of reads go on, and are of now", () => {
      const reads = { series: "reads.toolbar", format: FORMATS.requests };
      const counted = { t: [0, 60], stepS: 60, series: [line("reads.toolbar", [6, 0])] };
      expect(legendFor(reads, { keys: ["reads.toolbar"], history: counted, summary: heldSummary(PRESENT) })[0].text).toBe("0");
    });

    test("where such a file is set the cards and the engines have none in a pause by the switch either, and the server goes on", () => {
      const bySwitch = pausedAs({ file: "absent", fileSinceMs: null, switchSinceMs: 990_000 });
      const newest = (panel, key, overrides = {}) => {
        const own = { t: [0, 3600], stepS: 3600, series: [line(key, [50, 60])] };
        return legendFor(panel, { keys: [key], history: own, summary: heldSummary(bySwitch, { host: summary().host, ...overrides }) })[0].text;
      };
      for (const [panel, key, text] of [
        [panelForSeries("gpus.util"), "gpu.0.util", "60%"],
        [panelForSeries("gpus.util"), "gpus.util", "60%"],
        [ENGINE_PANEL, "engine.8000.out", "60 tokens/s"],
      ]) {
        expect([key, newest(panel, key)]).toEqual([key, "n/a"]);
        // Only asked for: the reader may still deliver.
        expect([key, newest(panel, key, { quietState: "stopping" })]).toEqual([key, text]);
      }
      expect(newest(panelForSeries("host.cpu"), "host.cpu")).toBe("60%");
    });

    test("with the switch alone and no such file, and with an older server, the newest value stays", () => {
      const bySwitch = pausedAs({ file: "none", fileSinceMs: null, switchSinceMs: 990_000 });
      for (const paused of [bySwitch, undefined]) {
        for (const series of ["gpus.util", "host.cpu"]) {
          const own = { t: [0, 5], stepS: 5, series: [line(series, [10, 20])] };
          expect(legendFor(panelForSeries(series), { keys: [series], history: own, summary: heldSummary(paused) })[0].text).toBe("20%");
        }
      }
    });
  });

  describe("after a pause", () => {
    const over = (overrides = {}) => summary({ paused: pausedAs({ file: "absent", fileSinceMs: null, cardsStopped: false }), ...overrides });
    // The newest step begins 1200 seconds after the epoch.
    const newest = (key, options) => {
      const own = { t: [600, 1200], stepS: 600, series: [line(key, [50, 60])] };
      return legendFor(panelForSeries(key), { keys: [key], history: own, summary: over(), ...options })[0].text;
    };

    test("until when the figures before it reach: the cards' by either cause, the server's by the file alone", () => {
      const bySwitch = heldSummary(pausedAs({ file: "absent", fileSinceMs: null, switchSinceMs: 900_000 }), { quietSinceMs: 900_000, atMs: 901_000 });
      const byFile = heldSummary(PRESENT, { quietSinceMs: 990_000, atMs: 985_000 });
      expect(readUntil(bySwitch)).toEqual({ cards: 901_000, server: -Infinity });
      expect(readUntil(byFile)).toEqual({ cards: 990_000, server: 990_000 });
      // The cards' reader may still deliver, the server's own figures are gone already.
      expect(readUntil(heldSummary(PRESENT, { quietState: "stopping", quietSinceMs: 990_000 }))).toEqual({ cards: -Infinity, server: 990_000 });
      // It is kept after the pause, and one that nobody looked for yet has no time.
      const known = readUntil(byFile);
      expect(readUntil(over(), known)).toEqual(known);
      expect(readUntil(heldSummary(FIRST_LOOK, { atMs: null }), known)).toEqual(known);
      // Without the setting nothing is noted.
      for (const paused of [undefined, pausedAs({ file: "none", fileSinceMs: null, switchSinceMs: 900_000 })]) {
        expect(readUntil(heldSummary(paused, { quietSinceMs: 900_000 }))).toEqual(NEVER_PAUSED);
      }
    });

    test("until when they reach by the ends that the server tells, for a page that saw nothing of the pause", () => {
      const ended = (ends, overrides = {}) => over({ paused: pausedAs({ file: "absent", fileSinceMs: null, cardsStopped: false, ...ends }), ...overrides });
      expect(readUntil(ended({ fileEndedMs: 995_000 }))).toEqual({ cards: 995_000, server: 995_000 });
      expect(readUntil(ended({ switchEndedMs: 995_000 }))).toEqual({ cards: 995_000, server: -Infinity });
      expect(readUntil(ended({ fileEndedMs: 995_000, switchEndedMs: 997_000 }))).toEqual({ cards: 997_000, server: 995_000 });
      expect(readUntil(ended({ fileEndedMs: 997_000, switchEndedMs: 995_000 }))).toEqual({ cards: 997_000, server: 997_000 });
      // The latest of all that is known, also while another pause goes on.
      expect(readUntil(ended({ fileEndedMs: 995_000 }), { cards: 996_000, server: 996_000 })).toEqual({ cards: 996_000, server: 996_000 });
      const again = heldSummary(pausedAs({ fileEndedMs: 500_000, switchEndedMs: 600_000 }), { quietSinceMs: 990_000, atMs: 985_000 });
      expect(readUntil(again)).toEqual({ cards: 990_000, server: 990_000 });
      // A server that does not send them, one that knows of none, and one without the setting.
      expect(readUntil(ended({ fileEndedMs: undefined, switchEndedMs: undefined }))).toEqual(NEVER_PAUSED);
      expect(readUntil(ended({}))).toEqual(NEVER_PAUSED);
      expect(readUntil(ended({ file: "none", switchEndedMs: 995_000 }))).toEqual(NEVER_PAUSED);
    });

    test("an engine's line that ends before a pause nobody saw here has no newest value, though the cards were read again", () => {
      const engineText = (ends) => {
        const now = over({ atMs: 1_310_000, paused: pausedAs({ file: "absent", fileSinceMs: null, cardsStopped: false, ...ends }) });
        const own = { t: [600, 1200, 1800], stepS: 600, series: [line("engine.8000.out", [50, 60, null])] };
        return legendFor(ENGINE_PANEL, { keys: ["engine.8000.out"], history: own, summary: now, readUntil: readUntil(now) })[0].text;
      };
      for (const cause of ["fileEndedMs", "switchEndedMs"]) {
        expect([cause, engineText({ [cause]: 1_300_000 })]).toEqual([cause, "n/a"]);
        expect([cause, engineText({ [cause]: 1_100_000 })]).toEqual([cause, "60 tokens/s"]);
      }
    });

    test("a step that begins before the end of what was read before it is not the newest value, one behind it is", () => {
      for (const [key, own, other] of [["gpus.util", "cards", "server"], ["host.cpu", "server", "cards"]]) {
        expect([key, newest(key, { readUntil: { ...NEVER_PAUSED, [own]: 1_200_000 } })]).toEqual([key, "n/a"]);
        expect([key, newest(key, { readUntil: { ...NEVER_PAUSED, [own]: 1_199_000 } })]).toEqual([key, "60%"]);
        expect([key, newest(key, { readUntil: { ...NEVER_PAUSED, [other]: 1_200_000 } })]).toEqual([key, "60%"]);
        // Under the cursor, and in the chart of a run that may be long over, it stays.
        expect([key, newest(key, { index: 1, readUntil: { cards: Infinity, server: Infinity } }), newest(key, {})]).toEqual([key, "60%", "60%"]);
      }
    });

    test("a page that did not see the pause waits for the first reading too", () => {
      const waits = (key, overrides) => newest(key, { summary: over(overrides), readUntil: NEVER_PAUSED });
      expect([waits("gpus.util", { atMs: null }), waits("gpus.util")]).toEqual(["n/a", "60%"]);
      expect([waits("host.cpu", { host: NO_HOST }), waits("host.cpu")]).toEqual(["n/a", "60%"]);
      const unset = { atMs: null, host: NO_HOST, paused: undefined };
      expect([waits("gpus.util", unset), waits("host.cpu", unset)]).toEqual(["60%", "60%"]);
    });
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

  describe("a pause whose cause the server tells", () => {
    const moment = (hour, minute, day = 3) => new Date(2026, 1, day, hour, minute, 2).getTime();
    const paused = (cause, { quietState = "on", nowMs = moment(10, 30) } = {}) =>
      state(
        { quiet: true, quietState, paused: { switchSinceMs: null, fileSinceMs: null, file: "absent", stillOpen: [], ...cause } },
        { nowMs },
      );
    const present = { file: "present", fileSinceMs: moment(10, 0) };

    test("each cause and both have their line, all of them paused", () => {
      const line = (text) => ({ kind: "paused", text, demo: false });
      expect(paused({ switchSinceMs: moment(10, 0) })).toEqual(line("GPU sampling paused"));
      expect(paused({ switchSinceMs: moment(10, 0), file: "none" })).toEqual(line("GPU sampling paused"));
      expect(paused(present)).toEqual(line("Paused by the host since 10:00"));
      expect(paused({ ...present, switchSinceMs: moment(9, 0) })).toEqual(line("Paused by the host and on this page"));
      for (const switchSinceMs of [null, moment(9, 0)]) {
        expect(paused({ file: "unknown", fileSinceMs: moment(10, 0), switchSinceMs })).toEqual(line("Paused: the pause file could not be checked"));
      }
    });

    test("since another day has its day, and a time that is not known is left out", () => {
      expect(paused(present, { nowMs: moment(8, 0, 4) }).text).toBe("Paused by the host since 3 Feb 10:00");
      expect(paused(present, { nowMs: null }).text).toBe("Paused by the host since 10:00");
      expect(paused({ file: "present" }).text).toBe("Paused by the host");
    });

    test("not in force yet, or a reader that cannot be stopped: no cause makes it a pause", () => {
      expect(paused(present, { quietState: "stopping" })).toMatchObject({ kind: "pausing", text: "Pausing for the host" });
      expect(paused({ ...present, switchSinceMs: moment(9, 0) }, { quietState: "stopping" }).text).toBe("Pausing for the host");
      expect(paused({ ...present, stillOpen: ["volumes"] })).toMatchObject({ kind: "pausing", text: "Pausing for the host" });
      // Of a file that could not be checked it is not said that the host pauses.
      for (const cause of [{ file: "unknown", fileSinceMs: moment(10, 0) }, { switchSinceMs: moment(10, 0) }]) {
        expect(paused(cause, { quietState: "stopping" }).text).toBe("Pausing GPU sampling");
      }
      expect(paused(present, { quietState: "failed" }).kind).toBe("cannot-stop");
    });

    test("before the first look: that the file is looked for", () => {
      for (const switchSinceMs of [null, moment(9, 0)]) {
        expect(paused({ file: "unknown", switchSinceMs })).toEqual({ kind: "paused", text: "Looking for the pause file", demo: false });
      }
    });

    test("without cards the host's pause comes first, and the switch says nothing", () => {
      const without = (cause, overrides = {}) =>
        state(
          { provider: "none", gpus: [], atMs: null, quiet: true, quietState: "on", paused: { switchSinceMs: null, fileSinceMs: null, file: "none", stillOpen: [], ...cause }, ...overrides },
          { nowMs: moment(10, 30) },
        );
      const unchecked = { file: "unknown", fileSinceMs: moment(10, 0) };
      expect(without(present)).toEqual({ kind: "paused", text: "Paused by the host since 10:00", demo: false });
      expect(without(present, { quietState: "stopping" })).toMatchObject({ kind: "pausing", text: "Pausing for the host" });
      expect(without(unchecked)).toMatchObject({ kind: "paused", text: "Paused: the pause file could not be checked" });
      expect(without({ file: "unknown" })).toMatchObject({ kind: "paused", text: "Looking for the pause file" });
      for (const cause of [{}, { file: "absent" }, { switchSinceMs: moment(9, 0) }]) expect(without(cause).text).toBe("No cards found on this server");
    });

    test("a server that tells no cause reads as before", () => {
      for (const none of [undefined, null]) expect(state({ quiet: true, quietState: "on", paused: none }).text).toBe("GPU sampling paused");
      expect(state({ paused: { switchSinceMs: null, fileSinceMs: null, file: "none", stillOpen: [] } }).kind).toBe("live");
    });
  });

  test("a clock time has its day unless it stands beside one of the same day", () => {
    const [morning, evening, next] = [new Date(2026, 1, 3, 8, 5, 9), new Date(2026, 1, 3, 23, 0), new Date(2026, 1, 4, 0, 1)].map((date) => date.getTime());
    expect(datedClock(morning)).toBe("3 Feb 08:05:09");
    expect(datedClock(morning, { besideMs: evening })).toBe("08:05:09");
    expect(datedClock(morning, { besideMs: next, seconds: false })).toBe("3 Feb 08:05");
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

  test("a card that needs a look because it reads busy and no process is listed on it: that, and its power in full", () => {
    const watch = (...concerns) => summary({ watch: { atMs: 1_000_000_000, concerns } });
    const unheld = { kind: "card-unheld", subject: { card: 2 }, endedAtS: null };
    const stuck = card(2, { memoryUsedBytes: 0, utilPercent: 100, powerW: 214.6 });
    const told = (value) => {
      const now = value && { ...value, gpus: [stuck], holders: holders() };
      return holderLine(holders(), 2, { ...stuck, unheld: unheldState(now, 2) });
    };
    expect(told(watch(unheld))).toEqual({
      text: "Busy, no process listed",
      title: "This card reads busy and draws 215 W, but no process is listed on it.",
      spoken: "reads busy, but no process is listed on it",
    });
    expect(holderLine(holders(), 2, { utilPercent: 100, powerW: null, unheld: "now" }).title).toBe("This card reads busy, but no process is listed on it.");
    // Another card, another kind, no answer about it.
    for (const value of [watch({ ...unheld, subject: { card: 1 } }), watch({ ...unheld, kind: "card-hot" }), watch(), summary({ watch: null }), summary(), null]) {
      expect(told(value).text).toBe("No process listed");
    }
  });

  test("a concern that what is read now does not bear out: the ordinary line with its mark", () => {
    const again = (list, own = {}) => holderLine(list, 0, { utilPercent: 100, ...own, unheld: "checked" });
    const CHECKED = "This card read busy with no process listed on it; being checked again.";
    expect(again(holders(holder()))).toEqual({
      text: "⚠\uFE0E vLLM · example-model-70b",
      title: `vLLM · example-org/example-model-70b. ${CHECKED}`,
      spoken: "held by vLLM · example-org/example-model-70b, read busy with no process listed on it, being checked again",
    });
    expect(again(holders(), { utilPercent: 0 })).toEqual({
      text: "⚠\uFE0E Free", title: CHECKED, spoken: "free, read busy with no process listed on it, being checked again",
    });
    expect(again(holders(), { utilPercent: 1 }).text).toBe("⚠\uFE0E No process listed");
    expect(again(null).text).toBe("⚠\uFE0E n/a");
    expect(again(holders(), { missing: true }).text).toBe("⚠\uFE0E n/a");
    // A server that does not say who holds the cards has no such line at all.
    expect(again(undefined)).toBeNull();
  });

  test("while the pause file holds nothing is checked again, and it is not said", () => {
    const unheld = { kind: "card-unheld", subject: { card: 2 }, endedAtS: null };
    const watch = { atMs: 1_000_000_000, concerns: [unheld] };
    for (const paused of [PRESENT, UNCHECKED, FIRST_LOOK]) {
      // Also while the last figures would bear it out.
      const now = heldSummary(paused, { gpus: [card(2, { utilPercent: 100 })], watch });
      expect([unheldState(now, 2), unheldState(now, 1), unheldState(now, 2, { missedPolls: 3 })]).toEqual(["past", null, null]);
      expect(holderLine(now.holders, 2, { utilPercent: 100, powerW: 215, unheld: unheldState(now, 2) })).toEqual({
        text: "⚠\uFE0E n/a",
        title: "This card read busy with no process listed on it.",
        spoken: "held by n/a, read busy with no process listed on it",
      });
    }
    const bySwitch = pausedAs({ file: "absent", fileSinceMs: null, switchSinceMs: 990_000 });
    expect(unheldState(heldSummary(bySwitch, { watch }), 2)).toBe("checked");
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

  test("a holder of a service has its name behind its own, joined by the container and never by the cards", () => {
    const service = (name, container, cards) => ({ name, container, cards });
    const services = [service("embed-small", "5f0c2a91be37", [0, 1]), service("chat-large", "3f2a9c1d7b4e", [5]), service("chat-old", null, [3])];
    const list = holders(holder(), plain());
    const [named, other] = holderRows(list, services);
    expect([named.who, other.who]).toEqual(["vLLM · service chat-large", "python"]);
    // Nothing else of a row changes, and without the services every row is as it was.
    const [before] = holderRows(list);
    expect(named).toEqual({ ...before, who: "vLLM · service chat-large" });
    for (const none of [undefined, null, [], services.slice(0, 1), [service("chat-large", "3f2a9c1d7b4", [0, 1])]]) {
      expect(holderRows(list, none)).toEqual(holderRows(list));
    }
    // The server may send more of the id than those characters.
    expect(holderRows(holders(holder({ container: "3f2a9c1d7b4e55aa" })), services)[0].who).toBe("vLLM · service chat-large");
    expect(holderRows(holders(holder({ container: "3f2a" })), [service("chat-large", "3f2a", [])])[0].who).toBe("vLLM");
  });

  test("in the order of their first card, whatever the order of the answer", () => {
    const second = holder({ id: "c:b", cards: [{ index: 0, memoryUsedBytes: 1, processes: 1 }] });
    const first = holder({ id: "c:a", cards: [{ index: 0, memoryUsedBytes: 1, processes: 1 }] });
    const ids = (...list) => holderRows(holders(...list)).map(({ id }) => id);
    expect(ids(plain(), second, first)).toEqual(["c:a", "c:b", "p:4242:77"]);
    expect(ids(first, plain(), second)).toEqual(["c:a", "c:b", "p:4242:77"]);
  });
});

describe("the choice of a figure for the cards' charts", () => {
  test("power is the usual one, for all cards together; the last choice has every chart of the cards", () => {
    expect([USUAL_MODE, USUAL_FIGURE]).toEqual(["summary", "power"]);
    expect(CARD_FIGURES.map(({ label }) => label)).toEqual(["Power", "Busy", "Memory", "Temperature", "All four"]);
    const ofCards = PANELS.filter((panel) => !isServerPanel(panel)).map(({ series }) => series);
    expect([...CARD_FIGURES.at(-1).series].sort()).toEqual(ofCards.sort());
  });

  test("which choice shows a chart alone, and which charts are in view with a choice", () => {
    expect(["gpus.power", "gpus.util", "gpus.mem", "gpus.temp", "host.cpu", "engines.out", "nothing"].map(figureOf)).toEqual([
      "power", "busy", "memory", "temperature", null, null, null,
    ]);
    const shown = (id) => [...PANELS, ENGINE_PANEL].map(({ series }) => series).filter((series) => figureShows(id, series));
    // The server's and the engines' charts do not follow it.
    const others = ["host.cpu", "host.mem", "host.load", "engines.out"];
    expect(shown("busy")).toEqual(["gpus.util", ...others]);
    expect(shown("all")).toEqual(["gpus.util", "gpus.mem", "gpus.temp", "gpus.power", ...others]);
    expect([figureNamed("memory")?.label, figureNamed("noise"), figureNamed(null)]).toEqual(["Memory", null, null]);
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
// What a harness wrote of a run it started.
const recordOf = (overrides = {}) => ({
  label: "16-02",
  kind: "measured",
  final: true,
  valid: true,
  why: [],
  marks: [],
  axis: "batch-size",
  value: "16",
  reference: false,
  numbers: [{ name: "tokens_per_s", value: 1840 }, { name: "first_token_s", value: 0.4217 }],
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

describe("what the Monitor is narrowed to", () => {
  const MODEL = "vLLM · example-org/example-model-70b";
  const other = run({ id: "c:two", model: "example-org/other", cards: [1], firstSeenS: at(14, 22), lastSeenS: at(14, 27, 50), endedAtS: at(14, 28) });
  const TIME = { fromS: at(14, 20), toS: at(14, 25) };
  const filterOf = (overrides = {}) => ({ ...NO_FILTER, ...overrides });
  const band = (filter, { runs = [run(), other], cards = [0, 1], ...overrides } = {}) =>
    runBand(answerOf(runs, overrides), { cards, rangeS: 900, filter: filterOf(filter) });
  const ids = (filter, overrides = {}) =>
    runRows(answerOf([run(), other], overrides), { rangeS: 900, filter: filterOf(filter) }).map(({ key }) => key.split("@")[0]);

  test("a filter holds with any of the three; card 0 is one", () => {
    expect(isFiltered(NO_FILTER)).toBe(false);
    expect([{ model: MODEL }, { card: 0 }, { time: TIME }].map((one) => isFiltered(filterOf(one)))).toEqual([true, true, true]);
  });

  test("a model has the name of its engine and its own; without one of them there is none", () => {
    expect([modelNameOf(run()), modelNameOf(run({ engine: null })), modelNameOf(run({ model: null })), modelNameOf(null)]).toEqual([MODEL, null, null, null]);
  });

  test("a model: the runs of others stay in the lanes as outlines and say so", () => {
    const { lanes, nothing } = band({ model: MODEL });
    expect(lanes[0].segments[0].faint).toBeUndefined();
    expect(lanes[1].segments[0].faint).toBe(true);
    expect(lanes[1].segments[0].text).toBe("vLLM · example-org/other on GPU 1. From 14:22:00 to 14:28:00, for 6 min. Not of the chosen model.");
    expect(nothing).toBe(false);
    const none = band({ model: "vLLM · example-org/nobody" });
    expect([none.nothing, none.bare, none.empty]).toEqual([true, false, ""]);
  });

  test("a time: the lanes are of it, with what ran in it", () => {
    const { lanes, fromText, toText } = band({ time: TIME });
    expect([fromText, toText]).toEqual(["14:20:00", "14:25:00"]);
    expect(lanes.map(({ segments }) => segments.map(({ left, width, before }) => [left, width, before]))).toEqual([[[0, 80, true]], [[40, 60, false]]]);
    expect(lanes[0].segments[0].text).toEndWith("Began before this range.");
    const quiet = band({ time: { fromS: at(14, 16), toS: at(14, 17) } });
    expect([quiet.nothing, quiet.bare, quiet.empty]).toEqual([true, true, ""]);
    // Without a run in the whole range it is no filter that leaves none.
    const free = band({ time: TIME }, { runs: [] });
    expect([free.nothing, free.empty]).toEqual([false, "No run in this range"]);
  });

  test("a time from before the answer: what is not told there is neither free nor nothing", () => {
    const told = "Runs are known here only from 14:15:00 on: what was before is not told.";
    const { lanes, note, nothing, unread } = band({ time: { fromS: at(14, 0), toS: at(14, 20) } }, { runs: [] });
    expect(lanes.map((lane) => lane.unread)).toEqual([[{ left: 0, width: 75, text: told }], [{ left: 0, width: 75, text: told }]]);
    expect([note, nothing, unread]).toEqual([told, false, true]);
    expect(knownFromText(answerOf([]), { rangeS: 900, time: { fromS: FROM_S - 60, toS: TO_S } }, "Runs")).toBe("");
    expect([knownFromText(null, { rangeS: 900, time: TIME }, "Runs"), knownFromText(answerOf([]), { rangeS: 900 }, "Runs")]).toEqual(["", ""]);
  });

  test("the list has the runs that pass all of them", () => {
    expect(ids()).toEqual(["c:two", "c:one"]);
    expect([ids({ model: MODEL }), ids({ card: 1 }), ids({ model: MODEL, card: 1 })]).toEqual([["c:one"], ["c:two"], []]);
    expect([ids({ time: TIME }), ids({ time: { fromS: at(14, 25), toS: at(14, 29) } })]).toEqual([["c:two", "c:one"], ["c:two"]]);
  });

  test("a run known from its record alone has neither a model nor a card, but a time", () => {
    const recorded = { recorded: [alone()] };
    expect([ids({ model: MODEL }, recorded), ids({ card: 0 }, recorded)]).toEqual([["c:one"], ["c:one"]]);
    expect(ids({ time: { fromS: at(14, 19), toS: at(14, 21) } }, recorded)).toContain("r:7b1e5a90c3d2");
    expect(ids({ time: { fromS: at(14, 25), toS: at(14, 27) } }, recorded)).toEqual(["c:two"]);
    expect(band({ card: 0 }, { cards: [0], ...recorded }).lanes.map(({ index }) => index)).toEqual([0]);
  });

  test("the rate of now is that of the engines that pass it", () => {
    const list = [holder({ id: "c:one", cards: [{ index: 1 }] }), holder({ id: "c:two", model: "example-org/other", cards: [{ index: 2 }] })];
    const s = summary({ holders: holders(...list), engines: [figures(), figures({ holderId: "c:two", port: 8001, tokensOutPerS: 90 })] });
    const now = (filter) => valueNow(ENGINE_PANEL, s, "cards", filterOf(filter));
    expect([now({ card: 2 }), now({ card: 5 })]).toEqual(["90 tokens/s", "n/a"]);
    expect(now({ model: modelNameOf(list[1]) })).toBe("90 tokens/s");
    // It is of now, whatever time is chosen.
    expect(now({ time: TIME })).toBe(valueNow(ENGINE_PANEL, s, "cards"));
  });

  test("the events of a time: what held or happened in it, and the part of a stretch without a look", () => {
    const answer = {
      fromS: FROM_S, toS: TO_S, truncated: false,
      concerns: [{ id: "over", beganAtS: at(14, 16), endedAtS: at(14, 18) }, { id: "holds", beganAtS: at(14, 19), endedAtS: null }, { id: "later", beganAtS: at(14, 26), endedAtS: null }],
      happenings: [{ id: "in", atS: at(14, 21) }, { id: "out", atS: at(14, 27) }],
      unknown: [{ fromS: at(14, 16), toS: at(14, 17) }, { fromS: at(14, 24), toS: at(14, 27) }],
    };
    const { concerns, happenings, unknown, holdersUnread, toS } = eventsInTime(answer, TIME);
    expect([concerns, happenings].map((list) => list.map(({ id }) => id))).toEqual([["holds"], ["in"]]);
    expect([unknown, holdersUnread, toS]).toEqual([[{ fromS: at(14, 24), toS: at(14, 25) }], undefined, TO_S]);
    expect([eventsInTime(answer, null) === answer, eventsInTime(null, TIME)]).toEqual([true, null]);
  });

  test("the steps that a time is answered in: minutes for as long as the server keeps them", () => {
    expect([spanStepS({ fromS: 0 }, 48 * 3600), spanStepS({ fromS: 0 }, 48 * 3600 + 1)]).toEqual([60, 900]);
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
      "for 6 min. Its cards: busy 87% on average, 192 Wh, average power 640 W, hottest 78 °C.",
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
    expect(row(none).text).toContain("Its cards: busy n/a, energy n/a, average power n/a, hottest n/a.");
    expect(row(usage({ utilPercent: 0 })).busy).toBe("0%");
  });

  test("less than nine tenths covered: at least that much, and how much the figures cover", () => {
    const partly = row(usage({ coveredS: 540, lengthS: 780 }));
    expect(partly).toMatchObject({ busy: "87%", energy: "at least 192 Wh", covered: "9 of 13 min" });
    expect(partly.text).toEndWith("at least 192 Wh, average power 640 W, hottest 78 °C. Figures for 9 of 13 min.");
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

  test("a run that began while nothing was read: its length counts from the first sight and is the least it can be", () => {
    // Its container is two days older, which says nothing of when it took the card.
    const began = (more = {}) => run({ beganUnseen: true, startedAtS: at(9, 0, 0, 20), usage: usage({ coveredS: 360, lengthS: 360 }), ...more });
    const told = (more) => runRows(answerOf([began(more)]), { rangeS: 900 })[0];
    expect(told()).toMatchObject({
      started: "before 14:18:00", ended: "14:24:00", duration: "at least 6 min", energy: "at least 192 Wh", covered: "",
    });
    expect(told().line).toBe(
      "vLLM · example-org/example-model-70b on GPU 0. From before 14:18:00 to 14:24:00, for at least 6 min. Its cards: busy 87% on average, at least 192 Wh.",
    );
    expect(told({ lastSeenS: at(14, 21), endedUnseen: true })).toMatchObject({ ended: "after 14:21:00", duration: "at least 3 min" });
    expect(bandOf([began({ ...held, usage: null })]).lanes[0].segments[0].text).toEndWith("Since before 14:18:00, for at least 12 min, still running.");
    // One that was seen from its start is told as before.
    expect(told({ beganUnseen: undefined })).toMatchObject({ started: "20 Dec, 09:00", duration: "2 d 5 h" });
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
      text: "Its cards so far: busy 87% on average, 192 Wh, average power 640 W, hottest 78 °C.",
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

  test("never more ports than fill one request with the power of all cards: those of now, then the newest runs'", () => {
    const many = answerOf(Array.from({ length: 40 }, (_, i) => run({ enginePort: 9000 + i })));
    const ports = enginePorts(both, many);
    expect(ports).toHaveLength(15);
    expect(ports.slice(0, 3)).toEqual([8000, 8001, 9027]);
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

  test("a line per port with something in the range, by its holder's name and in the colour of its model", () => {
    expect(legend(both, { index: 0 }).map(({ mark, token, label, text, span }) => [mark, token, label, text, span])).toEqual([
      ["", "--chart-gpu-0", "vLLM · example-model-70b", "100 tokens/s", "90 to 110 tokens/s"],
      ["", "--chart-gpu-1", "vLLM · another-model-8b", "1,000 tokens/s", ""],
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

  describe("engines that followed each other on a port", () => {
    const key = "engine.8000.out";
    const minutes = (from, count) => Array.from({ length: count }, (_, i) => at(14, from + i));
    const drawn = { t: minutes(16, 12), stepS: 60, series: [{ key, avg: [null, 9, 10, 11, 12, null, null, 50, 60, 70, 80, 90] }] };
    const first = run({ id: "c:a", model: "org/a", enginePort: 8000, firstSeenS: at(14, 18), lastSeenS: at(14, 20, 50), endedAtS: at(14, 21), usage: { tokensOutPerS: 11 } });
    const second = run({ ...held, id: "c:one", enginePort: 8000, firstSeenS: at(14, 23), cards: [3, 1, 2] });
    const s = reading([figures()], [vllm]);
    const input = (runs, more = {}) => chartInput(ENGINE_PANEL, { keys: [key], history: drawn, summary: s, runs: answerOf(runs), mode: "cards", ...more });
    const shape = ({ series }) => series.map(({ label, values }) => [label, values.map((value, i) => (value === null ? -1 : i)).filter((i) => i >= 0)]);

    test("each has a line of its own with its own steps, and a colour of its own", () => {
      const { series } = input([first, second]);
      expect(shape({ series })).toEqual([["vLLM · a", [1, 2, 3, 4]], ["vLLM · example-model-70b", [7, 8, 9, 10, 11]]]);
      expect(series.map(({ color }) => color)).toEqual(["--chart-gpu-0", "--chart-gpu-1"]);
      const shown = legendFor(ENGINE_PANEL, { keys: [key], history: drawn, summary: s, runs: answerOf([first, second]) });
      expect(shown.map(({ text, title }) => [text, title])).toEqual([["n/a", "vLLM · org/a"], ["90 tokens/s", "vLLM · example-org/example-model-70b"]]);
    });

    test("one that is on the port now and in no run yet has the steps after the last end", () => {
      expect(shape(input([first]))).toEqual([["vLLM · a", [1, 2, 3, 4]], ["vLLM · example-model-70b", [7, 8, 9, 10, 11]]]);
    });

    test("steps in which nobody is known on the port keep the port's name", () => {
      const late = { ...first, firstSeenS: at(14, 20) };
      expect(shape(input([late, second]))).toEqual([["port 8000", [1, 2]], ["vLLM · a", [3, 4]], ["vLLM · example-model-70b", [7, 8, 9, 10, 11]]]);
    });

    test("with a filter only what an engine of that model and on that card wrote, in the look it has without one", () => {
      const left = (filter) => {
        const { series } = input([first, second], { filter: { ...NO_FILTER, ...filter } });
        return [shape({ series }), series.map(({ color }) => color)];
      };
      const [ofFirst, ofSecond] = [[[["vLLM · a", [1, 2, 3, 4]]], ["--chart-gpu-0"]], [[["vLLM · example-model-70b", [7, 8, 9, 10, 11]]], ["--chart-gpu-1"]]];
      expect(left({ model: "vLLM · org/a" })).toEqual(ofFirst);
      expect(left({ model: "vLLM · example-org/example-model-70b" })).toEqual(ofSecond);
      expect([left({ card: 0 }), left({ card: 2 })]).toEqual([ofFirst, ofSecond]);
      expect(left({ card: 0, model: "vLLM · example-org/example-model-70b" })).toEqual([[], []]);
      const range = { rangeS: 900, fromS: FROM_S, toS: TO_S };
      const rows = (filter) => engineRuns(answerOf([first, second]), { keys: [key], history: drawn, summary: s, ...range, filter: { ...NO_FILTER, ...filter } });
      expect([rows({ card: 0 }).rows.map(({ who }) => who), rows({ card: 0 }).nothing]).toEqual([["vLLM · a"], false]);
      expect([rows({ card: 7 }).rows, rows({ card: 7 }).nothing]).toEqual([[], true]);
    });

    test("in a chosen time the port is not that of who came to it later", () => {
      const now = reading([figures()], [{ ...vllm, startedAtS: at(14, 23) }]);
      const time = { fromS: at(14, 16), toS: at(14, 28) };
      expect(shape(input([], { summary: now }))).toEqual([["vLLM · example-model-70b", [1, 2, 3, 4, 7, 8, 9, 10, 11]]]);
      expect(shape(input([], { summary: now, filter: { ...NO_FILTER, time } }))).toEqual([["port 8000", [1, 2, 3, 4]], ["vLLM · example-model-70b", [7, 8, 9, 10, 11]]]);
    });

    test("a row for each run whose engine was read, the newest first", () => {
      const range = { rangeS: 900, fromS: FROM_S, toS: TO_S };
      const told = (runs, more = {}) => engineRuns(answerOf(runs, more), { keys: [key], history: drawn, summary: s, ...range });
      const { rows, more } = told([first, second, run({ id: "c:none" })]);
      expect(rows.map(({ who, cards, to, length, mean, highest }) => [who, cards, to, length, mean, highest])).toEqual([
        ["vLLM · example-model-70b", "GPU 1 to 3", "still running", "7 min", "n/a", "90 tokens/s"],
        ["vLLM · a", "GPU 0", rows[1].to, "3 min", "11 tokens/s", "12 tokens/s"],
      ]);
      expect(rows[1].place).toEqual({ left: 20, width: 20 });
      expect(rows.map(({ look }) => look.token)).toEqual(["--chart-gpu-1", "--chart-gpu-0"]);
      expect(more).toBe(0);
      const many = Array.from({ length: 15 }, (_, i) => run({ id: `c:${i}`, enginePort: 8000 }));
      expect([told(many).rows.length, told(many).more]).toEqual([12, 3]);
      expect(engineRuns(null, { keys: [], history: null, summary: null })).toEqual({ rows: [], more: 0, cut: false, nothing: false, knownFrom: "" });
      expect(engineRuns(answerOf([first]), { keys: [key], history: null, summary: null, ...range }).rows[0]).toMatchObject({
        look: { token: "--chart-gpu-0", sample: "currentColor" }, highest: "n/a",
      });
    });
  });

  describe("a colour is a model", () => {
    const began = (model, minute, more = {}) =>
      run({ id: `c:${model}`, model, enginePort: 8000, firstSeenS: at(14, minute), lastSeenS: at(14, minute, 50), endedAtS: at(14, minute + 1), ...more });
    const tokens = (looks) => [...looks].map(([full, { style }]) => [full, style.token]);

    test("in the order in which each first began, whatever the order of the answer; those that no run has yet come last", () => {
      const runs = answerOf([began("org/late", 26), began("org/early", 17), began("org/early", 28, { id: "c:again" }), run({ id: "p:script", engine: null, model: null, program: "python", account: "demo", firstSeenS: at(14, 20) })]);
      expect(tokens(modelLooks(runs, both))).toEqual([
        ["vLLM · org/early", "--chart-gpu-0"],
        ["python · demo", "--chart-gpu-1"],
        ["vLLM · org/late", "--chart-gpu-2"],
        ["vLLM · example-org/example-model-70b", "--chart-gpu-3"],
        ["vLLM · example-org/another-model-8b", "--chart-gpu-4"],
      ]);
      expect([modelLooks(null, null).size, modelLooks(answerOf([]), summary({ holders: null })).size]).toEqual([0, 0]);
      // Of two on the cards that no run has yet, the one that started first.
      const list = [{ ...vllm, startedAtS: 500 }, { ...other, startedAtS: 400 }];
      expect(tokens(modelLooks(null, reading([], list))).map(([full]) => full)).toEqual(["vLLM · example-org/another-model-8b", "vLLM · example-org/example-model-70b"]);
    });

    test("the ninth has the first one's colour with another pattern", () => {
      const nine = Array.from({ length: 9 }, (_, i) => began(`org/m${i}`, 15 + i));
      const looks = [...modelLooks(answerOf(nine), null).values()].map(({ style: { token, dash } }) => [token, dash.join()]);
      expect([looks[0][0], looks[8][0]]).toEqual(["--chart-gpu-0", "--chart-gpu-0"]);
      expect(looks[8][1]).not.toBe(looks[0][1]);
    });

    test("the same in the chart, on the lanes, in the table and in the legend, also for a port with one engine", () => {
      const key = "engine.8000.out";
      const minutes = Array.from({ length: 15 }, (_, i) => at(14, 15 + i));
      // Something only in the minutes of the two runs on the first port.
      const history = { t: minutes, stepS: 60, series: [{ key, avg: minutes.map((_, i) => (i === 1 || i === 9 ? 5 : null)) }, { key: "engine.8001.out", avg: minutes.map(() => 7) }] };
      const keys = [key, "engine.8001.out"];
      // On port 8000 one after the other; on 8001 one alone, which began between them.
      const runs = answerOf([began("org/a", 16), began("org/b", 24), began("org/c", 20, { enginePort: 8001, cards: [2, 3] })]);
      const colourOf = { "vLLM · a": "--chart-gpu-0", "vLLM · c": "--chart-gpu-1", "vLLM · b": "--chart-gpu-2" };
      const free = reading([], []);
      const range = { rangeS: 900, fromS: FROM_S, toS: TO_S };
      const looks = modelLooks(runs, free);
      const ofChart = chartInput(ENGINE_PANEL, { keys, history, summary: free, runs, mode: "cards" }).series.map(({ label, color }) => [label, color]);
      const ofLegend = legendFor(ENGINE_PANEL, { keys, history, summary: free, runs }).map(({ label, token }) => [label, token]);
      const ofTable = engineRuns(runs, { keys, history, summary: free, ...range }).rows.map(({ who, look }) => [who, look.token]);
      const ofLanes = runBand(runs, { cards: [0, 1, 2, 3], ...range, looks }).lanes.flatMap(({ segments }) => segments.map(({ label, token }) => [label, token]));
      for (const told of [ofChart, ofLegend, ofTable, ofLanes]) expect(Object.fromEntries(told)).toEqual(colourOf);
      // On both of its cards.
      expect(ofLanes.filter(([label]) => label === "vLLM · c")).toHaveLength(2);
      // The band on Runs keeps the colour of each lane's card.
      expect(runBand(runs, { cards: [0], ...range }).lanes[0].segments[0]).not.toHaveProperty("token");
    });
  });

  test("the cards' charts as Overview opens with them: one line for all cards, with the total and its limit", () => {
    const POWER = panelForSeries("gpus.power");
    const s = summary({ totals: { count: 4, powerW: 350, powerLimitW: 1200 } });
    const history = { t: [0, 60], stepS: 60, series: [line("gpus.power", [300, 350])] };
    expect(keysFor({ mode: "summary", cards: [0, 1], ports: [8000] })).toMatchObject({ "gpus.power": ["gpus.power"], "engines.out": ["engine.8000.out"] });
    expect(valueNow(POWER, s, "summary")).toBe("Total 350 W");
    expect(limitsFor(POWER, { summary: s, mode: "summary" })).toEqual([{ value: 1200, label: "Limit 1.20 kW" }]);
    const input = chartInput(POWER, { keys: ["gpus.power"], history, summary: s, mode: "summary" });
    expect(input.series.map(({ label, color, values }) => [label, color, values])).toEqual([["All cards, total", "--chart-summary", [300, 350]]]);
    // All charts of Overview begin where its lanes do.
    for (const panel of PANELS.filter((each) => !isServerPanel(each))) {
      expect(panel.axisWidth).toBe(chartInput(ENGINE_PANEL, { keys: [], history, summary: s, mode: "summary" }).axisWidth);
    }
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

    test("one model on several ports: one colour, whichever cards it is on, and the patterns in the order of the ports", () => {
      const s = reading([], [onCard(1, 8000), onCard(2, 8001), onCard(1, 8002), onCard(1, 8003)]);
      expect(looks(s).lines).toEqual([
        ["--chart-gpu-0", []],
        ["--chart-gpu-0", LONG],
        ["--chart-gpu-0", SHORT],
        ["--chart-gpu-0", MIXED],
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
      ["--chart-gpu-0", [], 1.5],
      ["--chart-gpu-1", [9, 4], 1.5],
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
    // The panels stay while the pause file holds, and say why there is no figure.
    for (const [paused, text] of [[PRESENT, "Paused by the host"], [UNCHECKED, "Paused"], [FIRST_LOOK, "Not read yet"]]) {
      expect(extraPanels(heldSummary(paused))).toEqual(EXTRA_PANELS);
      expect(now(heldSummary(paused))).toEqual([text, text, text]);
    }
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

describe("the server's health", () => {
  const [TEMPS, PRESSURE] = HEALTH_PANELS;
  const sensor = (id, kind, name, celsius, limitC = null) => ({ id, kind, name, celsius, limitC });
  const array = (overrides = {}) => ({
    name: "md0", level: "raid1", devices: 2, missing: 0, running: true, action: "idle", progress: null, ...overrides,
  });
  const SENSORS = [
    sensor("cpu-0", "cpu", "CPU 1", 61.4, 100),
    sensor("cpu-1", "cpu", "CPU 2", 64.6, 100),
    sensor("nvme-nvme0", "nvme", "NVMe nvme0", 38.85, 84.85),
    sensor("nvme-nvme1", "nvme", "NVMe nvme1", 81, 84.85),
    sensor("other-example-0", "other", "example", 90),
  ];
  const waits = (overrides = {}) => ({ cpu: { some: 12.34 }, memory: { some: 0.42, full: 0 }, io: { some: 3.3, full: 0.03 }, ...overrides });
  const told = (overrides = {}) =>
    summary({
      health: {
        atMs: 1_000_000,
        incomplete: false,
        temperatures: SENSORS,
        arrays: [array()],
        memoryErrors: { corrected: 0, uncorrected: 0 },
        pressure: waits(),
        ...overrides,
      },
    });
  const texts = (overrides) => healthFacts(told(overrides)).map(({ text }) => text);
  const TEMP_KEYS = ["health.temp.cpu", "health.temp.nvme", "health.temp.nic"];
  const PRESSURE_KEYS = [
    "health.pressure.cpu.some", "health.pressure.memory.some", "health.pressure.memory.full", "health.pressure.io.some", "health.pressure.io.full",
  ];

  test("two charts of one place, there only while the server says how it is", () => {
    expect(HEALTH_PANELS.map(({ title, series }) => [title, series])).toEqual([
      ["Temperatures", "host.health.temp"],
      ["Pressure", "host.health.pressure"],
    ]);
    const shown = (s) => extraPanels(s).map(({ series }) => series);
    expect(shown(told())).toEqual(["host.health.temp", "host.health.pressure"]);
    expect([shown(summary()), shown(summary({ health: null })), shown(null)]).toEqual([[], [], []]);
    for (const panel of HEALTH_PANELS) {
      expect(isServerPanel(panel)).toBe(true);
      expect(panelForSeries(panel.series)).toBe(panel);
    }
    expect(PRESSURE.sentence).toBe(
      "Pressure is the share of the time in which programs waited for the processors, for memory or for the disks. " +
        "Waiting for the processors or the disks is ordinary during a build or while a model loads.",
    );
  });

  test("their keys: all three kinds of sensors, whichever there are now, and five of the pressure", () => {
    const all = keysFor({ mode: "cards", cards: [], extras: HEALTH_PANELS });
    expect([all["host.health.temp"], all["host.health.pressure"]]).toEqual([TEMP_KEYS, PRESSURE_KEYS]);
    expect(keysFor({ mode: "cards", cards: [0] })).not.toHaveProperty(["host.health.temp"]);
  });

  test("a line for what has a value in the range, also of a kind that is gone now; none for the rest", () => {
    const shown = (panel, keys, series) => {
      const options = { keys, history: { t: [0, 60], stepS: 60, series }, summary: told({ temperatures: SENSORS.slice(0, 2) }), mode: "cards" };
      const legend = legendFor(panel, options);
      expect(chartInput(panel, options).series.map(({ key }) => key)).toEqual(legend.map(({ key }) => key));
      return legend.map(({ label, text }) => [label, text]);
    };
    const temps = [line("health.temp.cpu", [50, 55]), line("health.temp.nvme", [40, null]), line("health.temp.nic", [null, null])];
    expect(shown(TEMPS, TEMP_KEYS, temps)).toEqual([["Hottest processor", "65 °C"], ["Hottest NVMe device", "n/a"]]);
    // Zero is a value.
    const waited = PRESSURE_KEYS.map((key, place) => line(key, place === 1 ? [0, 0] : [null, null]));
    expect(shown(PRESSURE, PRESSURE_KEYS, waited)).toEqual([["Memory, some", "0.4%"]]);
    expect(shown(TEMPS, TEMP_KEYS, TEMP_KEYS.map((key) => line(key, [null, null])))).toEqual([]);
  });

  test("an array in one sentence: how many of its devices, and what it does", () => {
    for (const [overrides, text, look = false] of [
      [{}, "md0: RAID 1, 2 of 2 devices, in order"],
      [{ level: "raid10", devices: 4 }, "md0: RAID 10, 4 of 4 devices, in order"],
      [{ level: "linear", devices: 1, action: null }, "md0: linear, 1 of 1 device, in order"],
      [{ missing: 1 }, "md0: RAID 1, 1 of 2 devices missing", true],
      [{ missing: 1, action: "recover", progress: 0.4299 }, "md0: RAID 1, 1 of 2 devices missing, rebuilding, 42 %", true],
      [{ action: "check", progress: 0.29 }, "md0: RAID 1, 2 of 2 devices, being checked, 29 %"],
      // Not ready before it is.
      [{ action: "resync", progress: 0.9999 }, "md0: RAID 1, 2 of 2 devices, being synchronised, 99 %"],
      [{ action: "resync", progress: 0.99997 }, "md0: RAID 1, 2 of 2 devices, being synchronised, 99 %"],
      [{ action: "resync", progress: 1 - 1e-12 }, "md0: RAID 1, 2 of 2 devices, being synchronised, 99 %"],
      [{ action: "resync", progress: 0.57999 }, "md0: RAID 1, 2 of 2 devices, being synchronised, 57 %"],
      [{ action: "resync", progress: 0.58 }, "md0: RAID 1, 2 of 2 devices, being synchronised, 58 %"],
      [{ action: "resync", progress: 1 }, "md0: RAID 1, 2 of 2 devices, being synchronised, 100 %"],
      [{ action: "repair" }, "md0: RAID 1, 2 of 2 devices, being repaired"],
      [{ action: "reshape", progress: 0 }, "md0: RAID 1, 2 of 2 devices, being reshaped, 0 %"],
      [{ action: "frozen" }, "md0: RAID 1, 2 of 2 devices, frozen"],
      [{ running: false }, "md0: RAID 1, 2 of 2 devices, not running", true],
      [{ running: false, level: null, devices: null, missing: null, action: null }, "md0: devices n/a, not running", true],
      [{ running: null }, "md0: RAID 1, 2 of 2 devices, state n/a"],
      // A level without redundancy can miss none, so it has no count of them.
      [{ level: "raid0", devices: 4, missing: null, action: null }, "md0: RAID 0, 4 devices, running"],
      [{ level: "linear", devices: 1, missing: null, action: null }, "md0: linear, 1 device, running"],
      [{ level: "raid0", devices: null, missing: null }, "md0: RAID 0, devices n/a, running"],
      [{ level: "raid0", devices: 4, missing: null, running: false }, "md0: RAID 0, 4 devices, not running", true],
      [{ level: "raid0", devices: 4, missing: null, running: null }, "md0: RAID 0, 4 devices, state n/a"],
      // At another level the count is one that could not be read.
      [{ missing: null }, "md0: RAID 1, n/a of 2 devices, running"],
      [{ missing: null, running: false }, "md0: RAID 1, n/a of 2 devices, not running", true],
      [{ missing: null, running: null }, "md0: RAID 1, n/a of 2 devices, state n/a"],
      [{ devices: null, missing: 2 }, "md0: RAID 1, 2 devices missing", true],
      [{ devices: null }, "md0: RAID 1, no device missing, in order"],
    ]) {
      expect(healthFacts(told({ arrays: [array(overrides)] }))[0]).toEqual({ key: "array md0", text, look });
    }
  });

  test("the memory's errors, since the server started", () => {
    const errors = (corrected, uncorrected) => healthFacts(told({ memoryErrors: { corrected, uncorrected } })).find(({ key }) => key === "memory-errors");
    expect(errors(0, 0)).toEqual({ key: "memory-errors", text: "No memory errors since the server started", look: false });
    expect(errors(3, 0)).toEqual({ key: "memory-errors", text: "Memory errors: 3 corrected, 0 uncorrected since the server started", look: false });
    expect(errors(1200, 2)).toMatchObject({ text: "Memory errors: 1,200 corrected, 2 uncorrected since the server started", look: true });
    // One that is not counted is never taken for none.
    expect(errors(0, null).text).toBe("Memory errors: 0 corrected, n/a uncorrected since the server started");
    expect(errors(null, null).text).toBe("Memory errors: n/a");
  });

  test("no array is nothing to say; what could not be read is n/a", () => {
    expect(texts({ arrays: [] })).toEqual(["No memory errors since the server started"]);
    expect(texts({ arrays: null, memoryErrors: null, incomplete: true })).toEqual([
      "Software arrays: n/a", "Memory errors: n/a", "Not everything could be read.",
    ]);
    expect(texts({ arrays: [array({ name: "md0" }), array({ name: "md1" })] })).toHaveLength(3);
    expect([healthFacts(summary()), healthFacts(summary({ health: null })), healthFacts(null)]).toEqual([[], [], []]);
  });

  test("the table of temperatures: now, the limit, and how far it is", () => {
    const rows = (...list) => sensorRows(told({ temperatures: list }));
    expect(sensorRows(told()).map(({ name, now, limit, room, near }) => [name, now, limit, room, near])).toEqual([
      ["CPU 1", "61 °C", "100 °C", "39 °C left", false],
      ["CPU 2", "65 °C", "100 °C", "36 °C left", false],
      ["NVMe nvme0", "39 °C", "85 °C", "46 °C left", false],
      ["NVMe nvme1", "81 °C", "85 °C", "close, 4 °C left", true],
      ["example", "90 °C", "n/a", "n/a", false],
    ]);
    const near = (celsius, limitC) => rows(sensor("a", "cpu", "CPU 1", celsius, limitC)).map(({ room, near: close }) => [room, close])[0];
    expect(near(85, 90)).toEqual(["close, 5 °C left", true]);
    expect(near(84.9, 90)).toEqual(["6 °C left", false]);
    // By the figures the summary carries, as the server does: they are rounded there.
    expect(near(75, 80)).toEqual(["close, 5 °C left", true]);
    expect(near(74.9, 80)).toEqual(["6 °C left", false]);
    // The distance to a hundredth, as the server rounds it: 64.4 - 5 is a hair more than 59.4.
    expect(near(59.4, 64.4)).toEqual(["close, 5 °C left", true]);
    expect(near(59.3, 64.4)).toEqual(["6 °C left", false]);
    expect(near(79.81, 84.85)).toEqual(["6 °C left", false]);    expect(near(89.8, 90)).toEqual(["close, 1 °C left", true]);
    expect(near(90, 90)).toEqual(["reached", true]);
    expect(near(95, 90)).toEqual(["reached", true]);
    expect(near(null, 90)).toEqual(["n/a", false]);
    expect(near(0, null)).toEqual(["n/a", false]);
    expect(rows(sensor("a", "nic", "Network card 1", null, null))[0]).toMatchObject({ id: "a", now: "n/a", limit: "n/a" });
    expect([sensorRows(summary()), rows()]).toEqual([[], []]);
  });

  test("the values now: the hottest that has a line, and the highest pressure", () => {
    const now = (s) => HEALTH_PANELS.map((panel) => valueNow(panel, s, "cards"));
    // The chip of no known kind has no line.
    expect(now(told())).toEqual(["Hottest 81 °C · NVMe nvme1", "Highest 12% · Processors"]);
    const low = waits({ cpu: { some: 0 }, io: { some: 0, full: 0 } });
    expect(now(told({ pressure: low }))[1]).toBe("Highest 0.4% · Memory, some");
    expect(now(told({ pressure: waits({ cpu: { some: 0 }, memory: { some: 0, full: 0 }, io: { some: 0, full: 0 } }) }))[1]).toBe("0%");
    const first = { cpu: { some: null }, memory: { some: null, full: null }, io: { some: null, full: null } };
    expect(now(told({ temperatures: [], pressure: first }))).toEqual(["n/a", "n/a"]);
    expect(now(told({ temperatures: [sensor("cpu-0", "cpu", "CPU 1", null)], pressure: null }))).toEqual(["n/a", "n/a"]);
    expect(now(summary({ health: null }))).toEqual(["n/a", "n/a"]);
  });

  test("pressure: a decimal below ten, and never a zero for something", () => {
    expect([0, 0.03, 0.05, 0.42, 9.94, 12.34, 100, null].map(PRESSURE.format)).toEqual([
      "0%", "under 0.1%", "0.1%", "0.4%", "9.9%", "12%", "100%", "n/a",
    ]);
  });

  test("the legends: now from the summary, under the cursor from the history", () => {
    const history = {
      t: [0, 60],
      stepS: 60,
      series: [line("health.temp.cpu", [50, 55]), line("health.temp.nvme", [40, null]), line("health.pressure.cpu.some", [7, 8])],
    };
    const legend = (panel, keys, index = null, s = told()) =>
      legendFor(panel, { keys, history, index, summary: s }).map(({ label, text }) => [label, text]);
    const temps = ["health.temp.cpu", "health.temp.nvme"];
    expect(legend(TEMPS, temps)).toEqual([["Hottest processor", "65 °C"], ["Hottest NVMe device", "81 °C"]]);
    expect(legend(TEMPS, temps, 1)).toEqual([["Hottest processor", "55 °C"], ["Hottest NVMe device", "n/a"]]);
    expect(legend(TEMPS, ["health.temp.nic"])).toEqual([["Hottest network card", "n/a"]]);
    expect(legend(PRESSURE, PRESSURE_KEYS)).toEqual([
      ["Processors", "12%"], ["Memory, some", "0.4%"], ["Memory, all", "0%"], ["Disks, some", "3.3%"], ["Disks, all", "under 0.1%"],
    ]);
    expect(legend(PRESSURE, PRESSURE_KEYS, 0)[0]).toEqual(["Processors", "7%"]);
    const looks = legendFor(PRESSURE, { keys: PRESSURE_KEYS, history, summary: told() });
    expect(looks.map(({ title }) => title)).toEqual([
      "Some programs waited for the processors",
      "Some programs waited for memory",
      "All programs waited for memory at the same time",
      "Some programs waited for the disks",
      "All programs waited for the disks at the same time",
    ]);
  });

  test("a colour of its own for every line, a dash beside it, the same in the legend and the chart", () => {
    const history = { t: [0], stepS: 60, series: [] };
    const looks = (panel, keys) => {
      const options = { keys, history, summary: told(), mode: "cards" };
      const shown = legendFor(panel, options);
      const { series } = chartInput(panel, options);
      expect(shown.map(({ token }) => token)).toEqual(series.map(({ color }) => color));
      expect(shown.map(({ sample }) => sample === "currentColor")).toEqual(series.map(({ dash }) => dash.length === 0));
      return series.map(({ color, dash }) => [color, dash]);
    };
    const [solid, long, short, mixed] = CARD_STYLES.map(({ dash }) => dash);
    expect(looks(PRESSURE, PRESSURE_KEYS)).toEqual([
      ["--chart-gpu-0", solid], ["--chart-gpu-1", long], ["--chart-gpu-2", short], ["--chart-gpu-3", mixed], ["--chart-gpu-4", solid],
    ]);
    const temps = ["health.temp.cpu", "health.temp.nvme", "health.temp.nic"];
    const all = looks(TEMPS, temps);
    expect(all).toEqual([["--chart-gpu-0", solid], ["--chart-gpu-1", long], ["--chart-gpu-2", short]]);
    // A kind looks the same whichever others there are.
    expect(looks(TEMPS, temps.slice(2))).toEqual(all.slice(2));
  });

  test("the axes: a little pressure looks little, and its top is never above 100 %", () => {
    const chart = (panel, key, values, more = {}) =>
      chartInput(panel, { keys: [key], history: { t: [0, 60], stepS: 60, series: values ? [line(key, values)] : [] }, summary: told(), mode: "cards", ...more });
    const pressure = (values, more) => chart(PRESSURE, "health.pressure.cpu.some", values, more);
    expect(pressure([0.2, 0.4])).toMatchObject({ yMin: 0, yMax: 10, limits: [], highlight: null });
    expect(pressure([20, 40]).yMax).toBe(44);
    expect(pressure([20, 99]).yMax).toBe(100);
    expect(pressure([1, 1], { top: 44 }).yMax).toBe(44);
    expect(pressure(null).yMax).toBe(10);
    expect([0, 2.5, 100].map(pressure([1, 1]).format)).toEqual(["0%", "2.5%", "100%"]);
    expect(chart(TEMPS, "health.temp.cpu", [12, 60])).toMatchObject({ yMin: 0, yMax: 66 });
    expect(chart(TEMPS, "health.temp.cpu", null).yMax).toBe(100);
  });

  describe("what of it needs a look", () => {
    const AT_S = 1_800_000_000;
    const concern = (kind, subject, figure, overrides = {}) => ({
      id: kind, kind, subject, figure, beganAtS: AT_S - 240, endedAtS: null, endedUnseen: false, ...overrides,
    });

    test("while it holds: the figure of now, else the worst", () => {
      const hot = { sensor: { id: "nvme-nvme1", name: "NVMe nvme1" } };
      const now = told({
        arrays: [array({ missing: 1 })],
        temperatures: [sensor("nvme-nvme1", "nvme", "NVMe nvme1", 93, 95)],
        memoryErrors: { corrected: 14, uncorrected: 2 },
        pressure: waits({ memory: { some: 40, full: 23.4 } }),
      });
      for (const [each, text, without] of [
        [concern("array-degraded", { array: "md0" }, 1), "The array md0 runs without 1 of its 2 devices", "The array md0 runs without 1 of its devices"],
        [concern("memory-uncorrected", {}, 3), "Memory errors that could not be corrected: 2 since the server started", "Memory errors that could not be corrected: 3 since the server started"],
        [concern("memory-corrected", {}, 14), "Memory errors were corrected: 14 lately", "Memory errors were corrected: 14 lately"],
        [concern("sensor-hot", hot, 94), "NVMe nvme1 is close to its limit: 93 °C", "NVMe nvme1 was close to its limit: 94 °C at most"],
        [concern("memory-pressure", {}, 31), "The server is short of memory: programs waited for it 23 % of the time", "The server is short of memory: programs waited for it up to 31 % of the time"],
      ]) {
        expect(concernText(each, now)).toBe(text);
        expect(concernText(each, summary({ health: null }))).toBe(without);
        expect(concernText(each)).toBe(without);
      }
    });

    test("an array that is not running, a limit that is reached, and figures nobody has", () => {
      const degraded = (figure, own) => concernText(concern("array-degraded", { array: "md0" }, figure), own && told({ arrays: [array(own)] }));
      expect(degraded(null)).toBe("The array md0 is not running");
      expect(degraded(1, { running: false, missing: 1 })).toBe("The array md0 is not running");
      expect(degraded(2, { missing: 2, devices: null })).toBe("The array md0 runs without 2 of its devices");
      // The summary's own reading is not the one the concern began with.
      expect(degraded(1, {})).toBe("The array md0 runs without 1 of its devices");
      const at = told({ temperatures: [sensor("cpu-0", "cpu", "CPU 1", 101, 100)] });
      expect(concernText(concern("sensor-hot", { sensor: { id: "cpu-0", name: "CPU 1" } }, 101), at)).toBe("CPU 1 is at or past its limit: 101 °C");
      expect(concernText(concern("sensor-hot", { sensor: { id: "cpu-0", name: "CPU 1" } }, null))).toBe("CPU 1 was close to its limit");
      expect(concernText(concern("memory-uncorrected", {}, null))).toBe("There were memory errors that could not be corrected");
      expect(concernText(concern("memory-corrected", {}, null))).toBe("Memory errors were corrected");
      expect(concernText(concern("memory-pressure", {}, null))).toBe("The server is short of memory: programs waited for it");
    });

    test("a sensor whose concern holds is told as close only while it is", () => {
      const hot = (figure, ...temperatures) =>
        concernText(concern("sensor-hot", { sensor: { id: "cpu-0", name: "CPU 1" } }, figure), told({ temperatures }));
      const cpu = (celsius, limitC = 90) => sensor("cpu-0", "cpu", "CPU 1", celsius, limitC);
      expect(hot(87, cpu(84))).toBe("CPU 1 was close to its limit: 87 °C at most, now 84 °C");
      expect(hot(null, cpu(84))).toBe("CPU 1 was close to its limit: now 84 °C");
      expect(hot(87, cpu(87))).toBe("CPU 1 is close to its limit: 87 °C");
      expect(hot(87, cpu(85))).toBe("CPU 1 is close to its limit: 85 °C");
      expect(hot(60, cpu(59.4, 64.4))).toBe("CPU 1 is close to its limit: 59 °C");
      // Not in the present answer, not read, or without a limit now.
      expect(hot(87, sensor("cpu-1", "cpu", "CPU 2", 88, 90))).toBe("CPU 1 was close to its limit: 87 °C at most");
      expect(hot(87, cpu(null))).toBe("CPU 1 was close to its limit: 87 °C at most");
      expect(hot(87, cpu(86, null))).toBe("CPU 1 was close to its limit: 87 °C at most, now 86 °C");
      expect(hot(null)).toBe("CPU 1 was close to its limit");
    });

    test("once it is over: in the past, with the worst", () => {
      const over = { endedAtS: AT_S };
      for (const [kind, subject, figure, text] of [
        ["array-degraded", { array: "md0" }, 1, "The array md0 ran without 1 of its devices"],
        ["array-degraded", { array: "md0" }, null, "The array md0 was not running"],
        ["memory-uncorrected", {}, 2, "Memory errors that could not be corrected: 2"],
        ["memory-corrected", {}, 14, "Memory errors were corrected: 14"],
        ["sensor-hot", { sensor: { id: "nvme-nvme1", name: "NVMe nvme1" } }, 93, "NVMe nvme1 was close to its limit: up to 93 °C"],
        ["memory-pressure", {}, 23, "The server was short of memory: programs waited for it up to 23 % of the time"],
      ]) {
        expect(concernText(concern(kind, subject, figure, over), told())).toBe(text);
      }
    });

    test("each kind names the part of the Monitor it leads to; one that the page does not know has none", () => {
      const kinds = ["array-degraded", "memory-uncorrected", "memory-corrected", "sensor-hot", "memory-pressure"];
      const subject = { array: "md0", sensor: { id: "cpu-0", name: "CPU 1" }, card: 1 };
      const older = {
        "card-hot": CARDS_PLACE,
        "card-gone": CARDS_PLACE,
        "card-unheld": CARDS_PLACE,
        "reader-silent": CARDS_PLACE,
        "volume-full": "host.volumes",
        "memory-low": "host.mem",
        "engine-waiting": HOLDERS_PLACE,
      };
      Object.assign(subject, { volume: "/data", engine: { holderId: "c:one", port: 8000, name: "vLLM", model: null } });
      const own = [...kinds, ...Object.keys(older), "a-newer-kind"].map((kind) => concern(kind, subject, 1));
      const { items } = watchLine(summary({ watch: { atMs: AT_S * 1000, concerns: own } }));
      expect(items.map(({ panel }) => panel)).toEqual([...kinds.map(() => HEALTH_SERIES), ...Object.values(older), undefined]);
      expect(items[2].text).toBe("Memory errors were corrected: 1 lately · for 4 min");
      expect(items.at(-1).text).toBe("Something else needs a look · for 4 min");
    });

    test("in the events with the others", () => {
      const answer = {
        fromS: AT_S - 3600, toS: AT_S, happenings: [], truncated: false, unknown: [],
        concerns: [concern("memory-corrected", {}, 14, { endedAtS: AT_S - 60 }), concern("array-degraded", { array: "md0" }, 1, { beganAtS: AT_S - 90 })],
      };
      const rows = eventRows(answer, { rangeS: 3600, summary: told({ arrays: [array({ missing: 1 })] }) });
      expect(rows.map(({ what, held }) => [what, held])).toEqual([
        ["The array md0 runs without 1 of its 2 devices", "still"],
        ["Memory errors were corrected: 14", "3 min"],
      ]);
    });
  });
});

describe("what needs a look", () => {
  const AT_S = 1_800_000_000;
  const engine = { holderId: "c:one", port: 8000, name: "vLLM", model: "example-org/example-model" };
  const concern = (kind, subject, figure, overrides = {}) => ({
    id: kind, kind, subject, figure, beganAtS: AT_S - 240, endedAtS: null, endedUnseen: false, ...overrides,
  });
  const watching = (concerns, overrides = {}) => summary({ watch: { atMs: AT_S * 1000, concerns }, ...overrides });

  test("the line for none, one and several; the oldest first, as the server has them", () => {
    expect(watchLine(watching([]))).toEqual({ text: "No alerts", items: [] });
    const gone = concern("card-gone", { card: 1 }, null, { beganAtS: AT_S - 180 });
    expect(watchLine(watching([gone]))).toEqual({
      text: "1 alert",
      items: [{ id: "card-gone", text: "GPU 1 is gone · for 3 min", panel: CARDS_PLACE }],
    });
    const silent = concern("reader-silent", {}, null, { beganAtS: AT_S - 40 });
    expect(watchLine(watching([gone, silent]))).toMatchObject({
      text: "2 alerts",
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
      gpus: [card(2, { tempC: 87, utilPercent: 100, powerW: 214.6 })],
      holders: { atMs: 1, list: [] },
      host: { memoryUsedBytes: 96.4 * GIB, memoryTotalBytes: 100 * GIB },
      volumes: { atMs: 1, list: [{ id: "data", mount: "/data", fillPercent: 92.3, usedBytes: 1, totalBytes: 2 }] },
      engines: [{ holderId: "c:one", port: 8000, requestsWaiting: 12 }],
    });
    const unknown = summary({ gpus: [card(2, NO_FIGURES)], host: {}, volumes: null, engines: null });
    for (const [each, text, without] of [
      [concern("card-hot", { card: 2 }, 88), "GPU 2 is hot: 87 °C, 3 °C under where it slows down", "GPU 2 is hot: up to 88 °C"],
      [concern("card-unheld", { card: 2 }, 231), "GPU 2 reads busy, but no process is listed on it: 215 W", "GPU 2 read busy with no process listed on it; being checked again"],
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

  describe("a busy card without a listed process", () => {
    const unheld = concern("card-unheld", { card: 2 }, 231);
    const AGAIN = "GPU 2 read busy with no process listed on it; being checked again";
    const reads = (gpu = {}, overrides = {}) =>
      watching([unheld], { gpus: [card(2, { utilPercent: 100, powerW: 214.6, ...gpu })], holders: holders(), ...overrides });
    const on = (index) => holders(holder({ cards: [{ index, memoryUsedBytes: GIB, processes: 1 }] }));
    const both = (value, options) => [concernText(unheld, value, options), unheldState(value, 2, options)];

    test("the present tense while the newest list names nobody on it and it is at least half busy", () => {
      const now = (power = "215 W") => [`GPU 2 reads busy, but no process is listed on it: ${power}`, "now"];
      expect(both(reads())).toEqual(now());
      expect(both(reads({ utilPercent: 50 }))).toEqual(now());
      expect(both(reads({ powerW: null }))).toEqual(now("up to 231 W"));
      // A process on another card says nothing of this one, nor do two requests without an answer.
      expect(both(reads({}, { holders: on(1) }))).toEqual(now());
      expect(both(reads(), { missedPolls: 2 })).toEqual(now());
    });

    test("else what was found last, and that it is checked again", () => {
      for (const [name, value] of [
        ["a process is listed on it again", reads({}, { holders: on(2) })],
        ["the lists fail", reads({}, { holders: null })],
        ["next to idle", reads({ utilPercent: 1 })],
        ["just under half busy", reads({ utilPercent: 49 })],
        ["its busy share is not known", reads({ utilPercent: null })],
        ["the card is not in the reading", reads({}, { gpus: [card(1)] })],
        ["the reading is old", reads({}, { stale: true })],
        ["the reader failed", reads({}, { error: "timeout" })],
      ]) {
        expect([name, ...both(value)]).toEqual([name, AGAIN, "checked"]);
      }
      expect(concernText(unheld)).toBe(AGAIN);
      expect(watchLine(reads({ utilPercent: 1 })).items[0].text).toBe(`${AGAIN} · for 4 min`);
    });

    test("a page without an answer for long knows neither", () => {
      expect(both(reads(), { missedPolls: 3 })).toEqual([AGAIN, null]);
    });

    test("in the events the same words", () => {
      const answer = { fromS: AT_S - 3600, toS: AT_S, happenings: [], truncated: false, unknown: [], concerns: [unheld] };
      const what = (value, options) => eventRows(answer, { rangeS: 3600, summary: value, ...options })[0].what;
      expect(what(reads())).toBe("GPU 2 reads busy, but no process is listed on it: 215 W");
      expect([what(reads({}, { holders: on(2) })), what(reads(), { missedPolls: 3 })]).toEqual([AGAIN, AGAIN]);
    });
  });

  describe("a service that should run and does not", () => {
    const down = (part, reason, overrides) => concern("service-down", { service: { name: "chat-large", part, reason } }, null, overrides);
    const TO_DO = "Start it under Defined services, or stop it there to leave it off";
    const ANEW = `chat-large should run and does not: the host was started anew, and nothing starts it by itself. ${TO_DO}`;
    const PAST = "chat-large should have run and did not";

    test("each of its sentences while it holds, by its part and its reason", () => {
      for (const [part, reason, text] of [
        ["instance", "host-restarted", ANEW],
        ["instance", "exited", `chat-large should run and does not: its program ended by itself. Nothing starts it by itself. ${TO_DO}`],
        ["instance", null, `chat-large should run and does not: the reason is not known. Nothing starts it by itself. ${TO_DO}`],
        ["instance", "a-newer-word", `chat-large should run and does not: the reason is not known. Nothing starts it by itself. ${TO_DO}`],
        ["instance", "start-timeout", "chat-large should run and has failed: it did not get ready in time. Nothing starts it again by itself"],
        ["model", "out-of-memory", "chat-large should run, but its model could not be loaded: there was not enough memory"],
      ]) {
        expect([reason, concernText(down(part, reason), summary())]).toEqual([reason, text]);
        expect(concernText(down(part, reason))).toBe(text);
      }
    });

    test("on top it leads to the part with the services, and says for how long", () => {
      expect(watchLine(watching([down("instance", "host-restarted")]))).toEqual({
        text: "1 alert",
        items: [{ id: "service-down", text: `${ANEW} · for 4 min`, panel: SERVICES_PLACE }],
      });
    });

    test("once it is over, and while the host pauses, in the words of the past", () => {
      for (const [part, reason] of [["instance", "host-restarted"], ["instance", "start-timeout"], ["model", null]]) {
        expect(concernText(down(part, reason, { endedAtS: AT_S }), summary())).toBe(PAST);
        for (const [paused, clause] of [[PRESENT, "while the host pauses"], [UNCHECKED, "until the pause file can be checked"]]) {
          expect(concernText(down(part, reason), heldSummary(paused))).toBe(`${PAST} · not read ${clause}`);
        }
      }
    });

    test("in the events with its length, or that it still holds", () => {
      const events = {
        fromS: AT_S - 3600, toS: AT_S, happenings: [], truncated: false, unknown: [],
        concerns: [down("instance", "host-restarted"), down("model", null, { id: "over", beganAtS: AT_S - 600, endedAtS: AT_S - 480 })],
      };
      const rows = (value) => eventRows(events, { rangeS: 3600, summary: value }).map(({ what, held }) => [what, held]);
      expect(rows(summary())).toEqual([[ANEW, "still"], [PAST, "2 min"]]);
      expect(rows(heldSummary(PRESENT))).toEqual([[`${PAST} · not read while the host pauses`, "not read now"], [PAST, "2 min"]]);
    });
  });

  test("the queue of now is that of the concern's engine, never of another one on its port", () => {
    const waiting = concern("engine-waiting", { engine }, 20);
    const now = (engines, holders = null) => concernText(waiting, summary({ engines, holders }));
    const own = { holderId: "c:one", port: 8000, requestsWaiting: 12 };
    const other = { holderId: "c:two", port: 8000, requestsWaiting: 0 };
    const [ofNow, worst] = ["12 requests", "up to 20 requests"].map(
      (count) => `vLLM · example-model has ${count} waiting and writes nothing`,
    );
    expect(now([other])).toBe(worst);
    // Two that share a page are both told its figures.
    expect(now([{ ...other, requestsWaiting: 12 }, own])).toBe(ofNow);
    expect(now([{ ...own, port: 8001 }])).toBe(worst);
    // Figures that name no holder: by who has the port, its engine and its model.
    const nameless = { port: 8000, requestsWaiting: 12 };
    const list = (overrides) => ({
      atMs: 1,
      list: [{ id: "c:one", enginePort: 8000, engine: engine.name, model: engine.model, cards: [], ...overrides }],
    });
    expect(now([nameless], list())).toBe(ofNow);
    expect(now([nameless], list({ model: "example-org/another-model" }))).toBe(worst);
    expect(now([nameless], list({ engine: "SGLang" }))).toBe(worst);
    expect(now([nameless], list({ enginePort: 8001 }))).toBe(worst);
    expect(now([nameless])).toBe(worst);
  });

  describe("figures that name no holder", () => {
    const waiting = concern("engine-waiting", { engine }, 20);
    const holder = (id, overrides = {}) => ({
      id, enginePort: 8000, engine: engine.name, model: engine.model, cards: [], ...overrides,
    });
    const now = (requestsWaiting, list) =>
      concernText(waiting, summary({ engines: [{ port: 8000, requestsWaiting }], holders: { atMs: 1, list } }));
    const worst = "vLLM · example-model has up to 20 requests waiting and writes nothing";

    test("another holder on the port with the same engine and model: its queue is not the concern's", () => {
      expect(now(0, [holder("c:one", { enginePort: null }), holder("c:two")])).toBe(worst);
    });

    test("two holders on the port: whose queue it is is not known, whatever their order", () => {
      const unknown = holder("c:two", { model: null });
      const own = holder("c:one");
      expect(now(12, [unknown, own])).toBe(worst);
      expect(now(12, [own, unknown])).toBe(worst);
    });
  });

  test("an engine of which no figure comes any more: that is said too, and that its page does not answer only when it was asked", () => {
    const silent = (figure, more = {}) => concern("engine-waiting", { engine }, figure, { noFigures: "unanswered", ...more });
    const text = "vLLM · example-model had up to 20 requests waiting and wrote nothing, and its figures page no longer answers";
    expect(concernText(silent(20), summary({ engines: [] }))).toBe(text);
    expect(concernText(silent(null))).toBe("vLLM · example-model had requests waiting and wrote nothing, and its figures page no longer answers");
    expect(watchLine(watching([silent(20)])).items[0].text).toBe(`${text} · for 4 min`);
    expect(concernText(silent(20, { noFigures: "unknown" }))).toBe(
      "vLLM · example-model had up to 20 requests waiting and wrote nothing, and its figures are not known now",
    );
  });

  test("once it is over the sentence is in the past, with the worst", () => {
    const over = { endedAtS: AT_S };
    for (const [kind, subject, figure, text] of [
      ["card-hot", { card: 2 }, 88, "GPU 2 was hot: up to 88 °C"],
      ["card-gone", { card: 1 }, null, "GPU 1 was gone"],
      ["card-unheld", { card: 2 }, 231, "GPU 2 read busy, but no process was listed on it: up to 231 W"],
      ["card-unheld", { card: 2 }, null, "GPU 2 read busy, but no process was listed on it"],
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

  describe("while the pause file holds", () => {
    const CLAUSES = [
      [PRESENT, "not read while the host pauses", "when the host paused"],
      [UNCHECKED, "not read until the pause file can be checked", "when reading paused"],
      [FIRST_LOOK, "not read until the pause file can be checked", "when reading paused"],
    ];
    const OPEN = [
      ["card-hot", { card: 2 }, 88, "GPU 2 was hot: up to 88 °C"],
      ["card-gone", { card: 1 }, null, "GPU 1 was gone"],
      ["card-unheld", { card: 2 }, 231, "GPU 2 read busy, but no process was listed on it: up to 231 W"],
      ["reader-silent", {}, null, "The cards' reader was silent"],
      ["volume-full", { volume: "/data" }, 92.1, "/data was up to 93 % full"],
      ["memory-low", {}, 2.5, "Memory was nearly used up: down to 2 % free"],
      ["engine-waiting", { engine }, 20, "vLLM · example-model had up to 20 requests waiting and wrote nothing"],
      ["array-degraded", { array: "md0" }, 1, "The array md0 ran without 1 of its devices"],
      ["memory-uncorrected", {}, 2, "Memory errors that could not be corrected: 2"],
      ["memory-corrected", {}, 14, "Memory errors were corrected: 14"],
      ["sensor-hot", { sensor: { id: "cpu-0", name: "CPU 1" } }, 97, "CPU 1 was close to its limit: up to 97 °C"],
      ["memory-pressure", {}, 12, "The server was short of memory: programs waited for it up to 12 % of the time"],
      ["a-newer-kind", {}, 1, "Something else needed a look"],
    ];
    const held = (paused, concerns) => heldSummary(paused, { gpus: [card(2, { tempC: 87, utilPercent: 100 })], watch: { atMs: AT_S * 1000, concerns } });
    const concerns = OPEN.map(([kind, subject, figure]) => concern(kind, subject, figure));

    test("every kind in the words of the past, with the reason, and no length that would stand still", () => {
      for (const [paused, clause, began] of CLAUSES) {
        const { text, items } = watchLine(held(paused, concerns));
        expect(text).toBe(`13 alerts ${began}`);
        expect(items.map((item) => item.text)).toEqual(OPEN.map(([, , , past]) => `${past} · ${clause}`));
        expect(items[0]).toMatchObject({ id: "card-hot", panel: CARDS_PLACE });
      }
      expect(watchLine(held(PRESENT, concerns.slice(0, 1))).text).toBe("1 alert when the host paused");
    });

    test("none is no line, and never that nothing needs a look", () => {
      for (const [paused] of CLAUSES) {
        expect(watchLine(held(paused, []))).toBeNull();
        expect(watchLine(heldSummary(paused, { watch: null }))).toBeNull();
        expect(watchLine(held(paused, concerns), { missedPolls: 3 })).toBeNull();
      }
    });

    test("in the events: an open one is not read now, one that is over stays as it is", () => {
      const over = concern("card-gone", { card: 0 }, null, { id: "over", beganAtS: AT_S - 3000, endedAtS: AT_S - 2960 });
      const events = { fromS: AT_S - 3600, toS: AT_S, happenings: [], truncated: false, unknown: [], concerns: [over, concerns[0]] };
      const rows = (value) => eventRows(events, { rangeS: 3600, summary: value }).map(({ what, held: last }) => [what, last]);
      for (const [paused, clause] of CLAUSES) {
        expect(rows(held(paused, concerns))).toEqual([[`GPU 2 was hot: up to 88 °C · ${clause}`, "not read now"], ["GPU 0 was gone", "40 s"]]);
      }
      const bySwitch = pausedAs({ file: "absent", fileSinceMs: null, switchSinceMs: 990_000 });
      // The switch leaves the server's own figures on.
      const goingOn = (paused, open) => ({ ...held(paused, open), host: summary().host, volumes: undefined, health: undefined });
      for (const paused of [bySwitch, undefined]) {
        expect(rows(goingOn(paused, concerns))[0]).toEqual(["GPU 2 is hot: 87 °C, 3 °C under where it slows down", "still"]);
        expect(watchLine(goingOn(paused, [concerns[1]]))).toMatchObject({ text: "1 alert", items: [{ text: "GPU 1 is gone · for 4 min" }] });
      }
    });

    describe("after it", () => {
      const GONE = pausedAs({ file: "absent", fileSinceMs: null });
      // The file is gone, and nothing was read since.
      // paused: left out, the file is gone; given, also as undefined (an older server), it is what the server says.
      const after = (overrides = {}, ...paused) =>
        heldSummary(paused.length > 0 ? paused[0] : GONE, { quiet: false, quietState: "off", atMs: null, watch: { atMs: AT_S * 1000, concerns }, ...overrides });
      const textOf = (value, kind) => watchLine(value).items.find(({ id }) => id === kind).text;

      test("until the first sample every kind stays in the words of the past, and is not called still open", () => {
        const { text, items } = watchLine(after());
        expect(text).toBe("13 alerts when last read");
        expect(items.map((item) => item.text)).toEqual(OPEN.map(([, , , past]) => `${past} · not read again yet`));
        const over = concern("card-gone", { card: 0 }, null, { id: "over", beganAtS: AT_S - 3000, endedAtS: AT_S - 2960 });
        const events = { fromS: AT_S - 3600, toS: AT_S, happenings: [], truncated: false, unknown: [], concerns: [over, concerns[4]] };
        expect(eventRows(events, { rangeS: 3600, summary: after() }).map(({ what, held: last }) => [what, last])).toEqual([
          ["/data was up to 93 % full · not read again yet", "not read yet"], ["GPU 0 was gone", "40 s"],
        ]);
      });

      test("each is told as of now once what it is about was read again", () => {
        const sampled = after({ host: summary().host });
        for (const kind of ["card-hot", "volume-full", "engine-waiting", "sensor-hot"]) expect(textOf(sampled, kind)).toEndWith(" · not read again yet");
        // Told by the samples themselves.
        for (const kind of ["memory-low", "reader-silent"]) expect(textOf(sampled, kind)).toEndWith(" · for 4 min");
        const volumes = { atMs: AT_S * 1000, list: [{ id: "data", mount: "/data", totalBytes: 100, usedBytes: 92, fillPercent: 92 }] };
        expect(textOf(after({ host: summary().host, volumes }), "volume-full")).toBe("/data is 92 % full · for 4 min");
        expect(textOf(after({ host: summary().host, atMs: AT_S * 1000 }), "card-gone")).toBe("GPU 1 is gone · for 4 min");
      });

      test("the count is of the past for as long as one that it counts is", () => {
        const [full, low] = [concerns[4], concerns[5]];
        const count = (open, overrides) => watchLine(after({ host: summary().host, watch: { atMs: AT_S * 1000, concerns: open }, ...overrides })).text;
        const volumes = { atMs: AT_S * 1000, list: [] };
        expect(count([full])).toBe("1 alert when last read");
        expect(count([full, low])).toBe("2 alerts when last read");
        expect(count([low])).toBe("1 alert");
        expect(count([full, low], { volumes })).toBe("2 alerts");
        expect(count(concerns)).toBe("13 alerts when last read");
      });

      test("its own read decides, also before the first sample of the server", () => {
        // Every figure of the server is still null.
        const holds = (kind, overrides) => {
          const now = after(overrides);
          const events = { fromS: AT_S - 3600, toS: AT_S, happenings: [], truncated: false, unknown: [], concerns: concerns.filter(({ id }) => id === kind) };
          const [{ held: last }] = eventRows(events, { rangeS: 3600, summary: now });
          return [textOf(now, kind).endsWith(" · not read again yet"), last];
        };
        const health = {
          atMs: AT_S * 1000, incomplete: false, temperatures: [], arrays: [], memoryErrors: null,
          pressure: { cpu: { some: 0 }, memory: { some: 20, full: 12 }, io: { some: 0, full: 0 } },
        };
        for (const [kinds, own] of [
          [["card-hot", "card-gone", "card-unheld"], { atMs: AT_S * 1000 }],
          [["volume-full"], { volumes: { atMs: AT_S * 1000, list: [] } }],
          [["engine-waiting"], { holders: { atMs: AT_S * 1000, list: [] } }],
          [["array-degraded", "memory-uncorrected", "memory-corrected", "sensor-hot", "memory-pressure"], { health }],
        ]) {
          for (const kind of kinds) {
            expect([kind, ...holds(kind, own)]).toEqual([kind, false, "still"]);
            expect([kind, ...holds(kind, {})]).toEqual([kind, true, "not read yet"]);
          }
          // The others wait for the sample all the same.
          for (const kind of ["memory-low", "reader-silent", "a-newer-kind"]) expect([kind, ...holds(kind, own)]).toEqual([kind, true, "not read yet"]);
        }
        // The first read of the health has no share of the time yet.
        const first = { ...health, pressure: { cpu: { some: null }, memory: { some: null, full: null }, io: { some: null, full: null } } };
        expect(holds("memory-pressure", { health: first })).toEqual([true, "not read yet"]);
        expect(holds("array-degraded", { health: first })).toEqual([false, "still"]);
      });

      test("cards that the switch kept paused as the file went were not read since; a later pause by the switch is as ever", () => {
        const hot = (switchSinceMs) => {
          const paused = pausedAs({ file: "absent", fileSinceMs: null, fileEndedMs: 990_000, switchSinceMs });
          return textOf(after({ quiet: true, quietState: "on", host: summary().host }, paused), "card-hot").endsWith(" · not read again yet");
        };
        expect([hot(900_000), hot(995_000)]).toEqual([true, false]);
      });

      test("without the setting, and with an older server, nothing of this is said", () => {
        for (const paused of [undefined, pausedAs({ file: "none", fileSinceMs: null })]) {
          expect(watchLine(after({}, paused)).text).toBe("13 alerts");
          expect(textOf(after({}, paused), "volume-full")).toBe("/data is full: up to 93 % · for 4 min");
        }
      });
    });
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
    // It began while the holders were not read, in a container that was up for three days.
    const old = { beganUnseen: true, startedAtS: AT_S - 3 * 86_400, firstSeenS: AT_S - 300 };
    expect(ended(old).what).toBe("A run ended after at least 5 min: vLLM · example-model");
    expect(ended({ ...old, endedUnseen: true }).what).toBe("A run ended unseen, after at least 4 min: vLLM · example-model");
    expect(ended({ ...old, beganUnseen: undefined }).what).toBe("A run ended after 3 d: vLLM · example-model");
    const usage = { utilPercent: 87, powerW: 600, energyWh: 192, hottestC: 78, coveredS: 4310, lengthS: 4310, tokensOut: null, tokensOutMore: false, tokensOutPerS: null };
    expect(ended({ usage }).detail).toBe("Its cards: busy 87% on average, 192 Wh.");
  });

  test("a run that was already going when the holders were read again", () => {
    const [row] = eventRows(answer({ happenings: [{ id: "e", kind: "run-began", atS: AT_S - 900, unseen: true, run: run() }] }), { rangeS: 3600 });
    expect(row.what).toBe("A run was already going: vLLM · example-model on GPU 0, GPU 1 (it began while the processes on the cards were not read)");
  });

  test("the time in which only the holders were not read has a sentence of its own", () => {
    const at = (s) => clockText((AT_S - s) * 1000);
    const stretch = (from, to) => ({ fromS: AT_S - from, toS: AT_S - to });
    const pause = answer({ holdersUnread: [stretch(2000, 1400)] });
    expect(unwatchedText(pause, { rangeS: 3600 })).toBe(
      `The processes on the cards were not read from ${at(2000)} to ${at(1400)}: runs that began or ended then are told later or not at all.`,
    );
    expect(unwatchedMark(pause, { rangeS: 3600 })).toBe("processes not read all the time");
    // Where nothing was watched the holders were not read either: that is said once.
    const both = answer({ unknown: [stretch(3600, 2000)], holdersUnread: [stretch(3600, 1970), stretch(900, 600)] });
    expect(unwatchedText(both, { rangeS: 3600 })).toBe(
      `Nothing was watched from ${at(3600)} to ${at(2000)}: what happened then is not known. ` +
        `The processes on the cards were not read from ${at(900)} to ${at(600)}: runs that began or ended then are told later or not at all.`,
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
  const iso = (atS) => new Date(atS * 1000).toISOString().slice(0, 16);
  // A figure as the server tells it: what was read, for all of the stretch from nine tenths on.
  const figure = (watts, coveredS, lengthS) => {
    const whole = coveredS > 0 && coveredS * 100 >= lengthS * 90;
    const energyWh = coveredS > 0 ? Math.round((watts * (whole ? lengthS : coveredS)) / 36) / 100 : null;
    return { energyWh, coveredS, whole };
  };
  // An answer to these edges. A line is { watts(fromS), read(fromS, toS) }: its power in
  // the stretch that begins then, and how many seconds of it were read.
  const steady = (watts = 100) => ({ watts: () => watts });
  const answerTo = (edges, { nowS = edges.at(-1), all = steady(), cards = {} } = {}) => {
    const cut = edges.slice(1).map((edgeS, i) => ({ fromS: edges[i], toS: Math.max(edges[i], Math.min(edgeS, nowS)) }));
    const lengthS = cut.reduce((sum, { fromS, toS }) => sum + toS - fromS, 0);
    const told = ({ watts, read = (fromS, toS) => toS - fromS }) =>
      cut.map(({ fromS, toS }) => figure(watts(fromS), read(fromS, toS), toS - fromS));
    const total = ({ watts, read = (fromS, toS) => toS - fromS }) => {
      const parts = cut.map(({ fromS, toS }) => ({ watts: watts(fromS), coveredS: read(fromS, toS) }));
      const coveredS = parts.reduce((sum, part) => sum + part.coveredS, 0);
      const mean = parts.reduce((sum, part) => sum + part.watts * part.coveredS, 0) / Math.max(1, coveredS);
      return { ...figure(mean, coveredS, lengthS), lengthS };
    };
    const lines = Object.entries(cards).map(([index, line]) => ({ index: Number(index), line, figures: told(line) }));
    const together = told(all);
    return {
      atS: nowS,
      stretches: cut.map((stretch, i) => ({
        ...stretch,
        all: together[i],
        cards: lines.map(({ index, figures }) => ({ index, ...figures[i] })),
      })),
      all: total(all),
      cards: lines.map(({ index, line }) => ({ index, ...total(line) })),
    };
  };
  const panelOf = (answer, options) => energyPanel(answer, { rangeS: DAY, timeZone: "UTC", ...options });
  // The panel of a range that ends then, asked for as the page does.
  const shownAt = (now, { rangeS = DAY, timeZone = "UTC", ...lines } = {}) =>
    panelOf(answerTo(energyEdges(at(now), rangeS, timeZone), lines), { rangeS, timeZone });
  const texts = ({ bars }) => bars.map(({ text }) => text);

  test("its sentence says what the figures are and promises no pace", () => {
    expect([ENERGY_PANEL.series, ENERGY_PANEL.title]).toEqual(["gpus.energy", "Energy"]);
    for (const said of ["estimate", "at the Monitor's sampling pace", "rest of the server", "nine tenths", '"at least" is what the readings give.']) {
      expect(ENERGY_PANEL.sentence).toContain(said);
    }
    expect(ENERGY_PANEL.sentence).not.toMatch(/seconds|\d/);
  });

  describe("the edges that are asked for", () => {
    const edgesAt = (now, rangeS, timeZone = "UTC") => energyEdges(at(now), rangeS, timeZone);

    test("up to 6 hours two: the start of the range on the next full minute, and now", () => {
      for (const { seconds } of RANGES.filter(({ seconds }) => seconds <= 6 * 3600)) {
        const nowS = at("2026-02-03T14:30:17Z");
        expect(energyEdges(nowS + 0.7, seconds, "UTC")).toEqual([nowS - seconds + 43, nowS]);
      }
      // One that begins on a minute stays.
      expect(edgesAt("2026-02-03T14:30:00Z", 900).map(iso)).toEqual(["2026-02-03T14:15", "2026-02-03T14:30"]);
    });

    test("24 hours: from the next quarter of an hour, then every hour of the clock", () => {
      const edges = edgesAt("2026-02-03T14:31:17Z", DAY);
      expect(edges.map(iso).slice(0, 3)).toEqual(["2026-02-02T14:45", "2026-02-02T15:00", "2026-02-02T16:00"]);
      expect(edges.map(iso).slice(-2)).toEqual(["2026-02-03T14:00", "2026-02-03T14:31"]);
      expect(edges).toHaveLength(26);
      expect(edges.at(-1)).toBe(at("2026-02-03T14:31:17Z"));
      // On the hour nothing is asked for twice.
      const whole = edgesAt("2026-02-03T14:00:00Z", DAY);
      expect([whole.length, whole[0], whole.at(-1)]).toEqual([25, at("2026-02-02T14:00:00Z"), at("2026-02-03T14:00:00Z")]);
    });

    test("7 and 30 days: every midnight on the wall of the zone, also of days of 23 and 25 hours", () => {
      const lengths = (now, rangeS, timeZone) => {
        const edges = edgesAt(now, rangeS, timeZone);
        return edges.slice(1, -1).map((edgeS, i) => (edges[i + 2] - edgeS) / 3600).slice(0, -1);
      };
      expect(edgesAt("2026-02-03T10:05:00Z", 7 * DAY).map(iso).slice(0, 3)).toEqual(["2026-01-27T10:15", "2026-01-28T00:00", "2026-01-29T00:00"]);
      expect(lengths("2026-03-31T10:00:00Z", 7 * DAY, "Europe/Berlin")).toEqual([24, 24, 24, 24, 23, 24]);
      expect(lengths("2026-10-27T10:00:00Z", 7 * DAY, "Europe/Berlin")).toEqual([24, 24, 24, 24, 25, 24]);
      expect(edgesAt("2026-03-31T10:00:00Z", 7 * DAY, "Europe/Berlin").map(iso).slice(1, -1)).toEqual([
        "2026-03-24T23:00", "2026-03-25T23:00", "2026-03-26T23:00", "2026-03-27T23:00", "2026-03-28T23:00", "2026-03-29T22:00", "2026-03-30T22:00",
      ]);
      // Midnight is at 18:30 UTC there.
      expect(edgesAt("2026-02-03T10:00:00Z", 7 * DAY, "Asia/Kolkata").map(iso)[1]).toBe("2026-01-27T18:30");
    });

    test("an hour that comes twice is asked for twice, one that is left out not at all", () => {
      const inside = (now) => edgesAt(now, DAY, "Europe/Berlin").slice(1, -1);
      for (const now of ["2026-10-25T10:20:00Z", "2026-03-29T10:20:00Z"]) {
        const edges = inside(now);
        expect(new Set(edges.slice(1).map((edgeS, i) => edgeS - edges[i]))).toEqual(new Set([3600]));
      }
      // A clock that moves by half an hour: every edge but one is an hour of the wall.
      const half = edgesAt("2026-04-05T10:20:00Z", DAY, "Australia/Lord_Howe");
      expect(half.slice(1).every((edgeS, i) => edgeS > half[i])).toBe(true);
    });

    test("never more than the server takes", () => {
      for (const timeZone of ["UTC", "Europe/Berlin", "Asia/Kathmandu", "Australia/Lord_Howe"]) {
        for (const now of ["2026-02-03T14:30:17Z", "2026-03-31T00:00:01Z", "2026-10-25T23:59:59Z"]) {
          for (const { seconds } of RANGES) {
            const edges = edgesAt(now, seconds, timeZone);
            expect(edges.length).toBeGreaterThanOrEqual(2);
            expect(edges.length).toBeLessThanOrEqual(33);
            expect(edges.every((edgeS, i) => Number.isInteger(edgeS) && (i === 0 || edgeS > edges[i - 1]))).toBe(true);
            expect(edges.at(-1) - edges[0]).toBeLessThanOrEqual(seconds);
          }
        }
      }
    });
  });

  describe("the hours and days", () => {
    test("up to 6 hours none, for 24 hours the hours of the clock, beyond that days", () => {
      const counts = RANGES.map(({ seconds }) => shownAt("2026-02-03T14:30:00Z", { rangeS: seconds }).bars.length);
      expect(counts).toEqual([0, 0, 0, 0, 25, 8, 31]);
    });

    test("the first and the last hour are only a part, and say so", () => {
      const edges = ["10:40", "11:00", "12:00", "13:00", "13:09"].map((time) => at(`2026-02-03T${time}:00Z`));
      const shown = panelOf(answerTo(edges, { all: steady(300) }));
      expect(texts(shown)).toEqual([
        "10:40 to 11:00 (part of the hour): 100 Wh",
        "11:00 to 12:00: 300 Wh",
        "12:00 to 13:00: 300 Wh",
        "13:00 to 13:09 (part of the hour): 45 Wh",
      ]);
      expect(shown.note).toBe("The first and the last bar are only a part of their hour.");
      expect([shown.value, shown.bars.map(({ share }) => share)]).toEqual(["Total 745 Wh", [33.333, 100, 100, 15]]);
      // A range that begins and ends on the hour has no part.
      const whole = panelOf(answerTo(edges.slice(1, 4)));
      expect(texts(whole)).toEqual(["11:00 to 12:00: 100 Wh", "12:00 to 13:00: 100 Wh"]);
      expect(whole.note).toBe("");
    });

    test("the end is the server's: an hour that has no sample yet has no bar", () => {
      const edges = ["11:00", "12:00", "13:00", "13:02"].map((time) => at(`2026-02-03T${time}:00Z`));
      const shown = panelOf(answerTo(edges, { nowS: at("2026-02-03T12:58:00Z") }));
      expect(texts(shown)).toEqual(["11:00 to 12:00: 100 Wh", "12:00 to 12:58 (part of the hour): 97 Wh"]);
    });

    test("days in the zone of the reader, also one of 23 and one of 25 hours", () => {
      const days = (now) => texts(shownAt(now, { rangeS: 7 * DAY, timeZone: "Europe/Berlin" }));
      expect(days("2026-03-30T22:00:00Z").slice(4)).toEqual([
        "Fri 27 Mar: 2.40 kWh", "Sat 28 Mar: 2.40 kWh", "Sun 29 Mar: 2.30 kWh", "Mon 30 Mar: 2.40 kWh",
      ]);
      expect(days("2026-10-26T23:00:00Z").slice(-3)).toEqual(["Sat 24 Oct: 2.40 kWh", "Sun 25 Oct: 2.50 kWh", "Mon 26 Oct: 2.40 kWh"]);
      // There the clock goes from midnight to one: the day begins at one, and is whole.
      const none = texts(shownAt("2026-03-30T10:00:00Z", { rangeS: 7 * DAY, timeZone: "Asia/Beirut" }));
      expect(none.slice(-2)).toEqual(["Sun 29 Mar: 2.30 kWh", "Mon 30 Mar, until 13:00 (part of the day): 1.30 kWh"]);
    });

    test("the hours around a change of the clock keep their length, and each has a bar of its own", () => {
      const hours = (now) => {
        const { bars } = shownAt(now, { timeZone: "Europe/Berlin" });
        expect(new Set(bars.map(({ key }) => key)).size).toBe(bars.length);
        return bars.map(({ text }) => text).slice(-3);
      };
      expect(hours("2026-03-29T02:00:00Z")).toEqual(["00:00 to 01:00: 100 Wh", "01:00 to 02:00: 100 Wh", "03:00 to 04:00: 100 Wh"]);
      expect(hours("2026-10-25T02:00:00Z")).toEqual(["01:00 to 02:00: 100 Wh", "02:00 to 03:00: 100 Wh", "02:00 to 03:00: 100 Wh"]);
    });

    test("the first and the last day say from when and until when", () => {
      const edges = ["02-02T14:15", "02-03T00:00", "02-04T00:00", "02-04T08:05"].map((time) => at(`2026-${time}:00Z`));
      const { bars, note } = panelOf(answerTo(edges), { rangeS: 7 * DAY });
      expect(bars.map(({ text }) => text)).toEqual([
        "Mon 2 Feb, from 14:15 (part of the day): 975 Wh",
        "Tue 3 Feb: 2.40 kWh",
        "Wed 4 Feb, until 08:05 (part of the day): 808 Wh",
      ]);
      expect(note).toBe("The first and the last bar are only a part of their day.");
      const one = panelOf(answerTo([at("2026-02-04T05:45:00Z"), at("2026-02-04T08:05:00Z")]), { rangeS: 7 * DAY });
      expect(texts(one)).toEqual(["Wed 4 Feb, 05:45 to 08:05 (part of the day): 233 Wh"]);
    });

    test("a bar keeps its key while the range moves on", () => {
      const keys = (now, rangeS) => shownAt(now, { rangeS }).bars.map(({ key }) => key);
      expect(keys("2026-02-03T14:20:00Z", DAY)).toEqual(keys("2026-02-03T14:40:00Z", DAY));
      expect(keys("2026-02-03T14:20:00Z", 7 * DAY)).toEqual(keys("2026-02-03T18:20:00Z", 7 * DAY));
    });

    test("a few labels: every sixth hour, every other day of a week, every seventh of a month", () => {
      const labels = (now, rangeS) => shownAt(now, { rangeS }).bars.map(({ label }) => label).filter(Boolean);
      expect(labels("2026-02-04T10:20:00Z", DAY)).toEqual(["12", "18", "00", "06"]);
      expect(labels("2026-02-04T10:00:00Z", 7 * DAY)).toEqual(["29 Jan", "31 Jan", "2 Feb", "4 Feb"]);
      expect(labels("2026-02-04T10:00:00Z", 30 * DAY)).toEqual(["7 Jan", "14 Jan", "21 Jan", "28 Jan", "4 Feb"]);
    });
  });

  describe("the panel", () => {
    const hours = (count) => Array.from({ length: count + 1 }, (_, i) => at("2026-02-03T12:00:00Z") + i * 3600);

    test("a total without bars for a short range, with a line that says where they are", () => {
      const shown = shownAt("2026-02-03T14:30:00Z", { rangeS: 6 * 3600, all: steady(570) });
      expect(shown).toMatchObject({ value: "Total 3.42 kWh", known: true, bars: [], cards: [], apart: false });
      expect(shown.note).toBe("Choose 24 h for a bar per hour, 7 days or 30 days for a bar per day.");
    });

    test("at least, with how long was read of how long, at the bar and below the total", () => {
      // The hours were read for 57 minutes, for half and not at all.
      const seconds = [3420, 1800, 0];
      const read = (fromS) => seconds[(fromS - hours(0)[0]) / 3600];
      const shown = panelOf(answerTo(hours(3), { all: { watts: () => 300, read } }));
      // The bar of the first hour stands for all of it, the total only for what was read.
      expect(shown.value).toBe("at least 435 Wh");
      expect(shown.note).toBe("Read for 1 h 27 min of 3 h.");
      expect(texts(shown)).toEqual([
        "12:00 to 13:00: 300 Wh",
        "13:00 to 14:00: at least 150 Wh, read for 30 min of 1 h",
        "14:00 to 15:00: not known",
      ]);
      expect(shown.bars.map(({ state, share }) => [state, share])).toEqual([["known", 100], ["least", 50], ["unknown", null]]);
      const short = (coveredS) => shownAt("2026-02-03T14:30:00Z", { rangeS: 6 * 3600, all: { watts: () => 300, read: () => coveredS } });
      expect(short(7800).note).toBe("Read for 2 h 10 min of 6 h. Choose 24 h for a bar per hour, 7 days or 30 days for a bar per day.");
      expect(short(7800).value).toBe("at least 650 Wh");
      const five = shownAt("2026-02-03T14:30:00Z", { rangeS: 300, all: { watts: () => 300, read: () => 200 } });
      expect(five.note).toStartWith("Read for 3 of 5 min. ");
    });

    test("a total that is whole says nothing of an hour that is not", () => {
      const read = (fromS, toS) => (fromS === hours(0)[0] ? 0 : toS - fromS);
      const shown = panelOf(answerTo(hours(12), { all: { watts: () => 100, read } }));
      expect([shown.value, shown.note, shown.bars[0].state]).toEqual(["Total 1.20 kWh", "", "unknown"]);
    });

    test("not known is n/a, and a zero stays a zero with bars of no height", () => {
      const none = panelOf(answerTo(hours(2), { all: { watts: () => 100, read: () => 0 }, cards: { 0: { watts: () => 100, read: () => 0 } } }));
      expect(none).toMatchObject({ value: "n/a", known: false, note: "No data in this range", apart: false });
      expect(none.cards.map(({ text, title }) => [text, title])).toEqual([["n/a", ""]]);
      const zero = panelOf(answerTo(hours(2), { all: steady(0) }));
      expect(zero).toMatchObject({ value: "Total 0 Wh", known: true });
      expect(zero.bars.map(({ state, share }) => [state, share])).toEqual([["known", 0], ["known", 0]]);
      const least = panelOf(answerTo(hours(1), { all: { watts: () => 0, read: () => 600 } }));
      expect(least.bars.map(({ state, share }) => [state, share])).toEqual([["least", 0]]);
    });

    test("each card under its own look, by the same words", () => {
      const cards = { 0: steady(100), 1: { watts: () => 200, read: () => 1800 }, 2: { watts: () => 0, read: () => 0 } };
      const shown = panelOf(answerTo(hours(1), { all: steady(200), cards }));
      expect(shown.cards.map(({ index, label, mark, token, text, title }) => [index, label, mark, token, text, title])).toEqual([
        [0, "GPU 0", "●", "--chart-gpu-0", "100 Wh", ""],
        [1, "GPU 1", "■", "--chart-gpu-1", "at least 100 Wh", "GPU 1: at least 100 Wh, read for 30 min of 1 h"],
        [2, "GPU 2", "▲", "--chart-gpu-2", "n/a", ""],
      ]);
      // They add up: what the second one drew unread is in neither.
      expect([shown.value, shown.apart]).toEqual(["Total 200 Wh", false]);
    });

    test("only more than a hundredth apart need the cards not add up to the total, and no cause is claimed", () => {
      const apart = (all, cards = { 0: steady(100), 1: steady(100) }) => panelOf(answerTo(hours(1), { all: steady(all), cards })).apart;
      expect([198.1, 200, 201.9].map((all) => apart(all))).toEqual([false, false, false]);
      expect([197, 203, 0].map((all) => apart(all))).toEqual([true, true, true]);
      // With no card told there is nothing to add up.
      expect(apart(300, {})).toBe(false);
      expect(ENERGY_PANEL.apart).toBe(
        "The cards' figures do not add up to the total: a card may have been read for less of the time, or the server has a card that is not listed here.",
      );
    });

    test("the total is the same whether cards are listed or not", () => {
      const all = { watts: () => 300, read: () => 1800 };
      const [listed, alone] = [{ 0: steady(100) }, {}].map((cards) => panelOf(answerTo(hours(2), { all, cards })));
      expect([listed.value, listed.note, texts(listed)]).toEqual([alone.value, alone.note, texts(alone)]);
      expect([listed.cards.length, alone.cards.length]).toEqual([1, 0]);
    });
  });
});

describe("a run's own record", () => {
  const RECORDS = { records: { readAtS: TO_S - 20, incomplete: false } };
  const rowOf = (record, more = {}) => runRows(answerOf([run({ record, ...more })], RECORDS), { rangeS: 900 })[0];
  const NAMED = "vLLM · example-org/example-model-70b on GPU 0. From 14:18:00 to 14:24:00, for 6 min.";

  test("whether a run counts by it, and the words when it does not", () => {
    const why = (overrides) => whyNotByRecord(run({ record: recordOf(overrides) }));
    expect([why(), why({ kind: null })]).toEqual([null, null]);
    expect(why({ final: false, valid: null, kind: "warm-up" })).toBe("its record is not finished");
    expect(why({ kind: "warm-up" })).toBe('its record says "warm-up"');
    expect(why({ valid: false })).toBe("its record says not valid");
    expect(why({ valid: false, why: ["two requests failed", "too short"] })).toBe("its record says not valid: two requests failed, too short");
    expect(why({ valid: null })).toBe("its record does not say that it is valid");
  });

  test("a run without one is not judged by it, whatever the server is", () => {
    expect([whyNotByRecord(run()), whyNotByRecord(run({ record: null }))]).toEqual([null, null]);
  });

  test("the label leads where the run is named", () => {
    const { who, line, text } = rowOf(recordOf());
    expect(who).toBe("16-02 · vLLM");
    expect(line).toBe(`16-02 · ${NAMED}`);
    expect(text).toStartWith(`16-02 · ${NAMED} `);
    expect(bandOf([run({ record: recordOf() })], RECORDS).lanes[0].segments[0].text).toBe(`16-02 · ${NAMED}`);
  });

  test("a run that does not count says so in a few words", () => {
    expect(rowOf(recordOf({ label: "warm-up", kind: "warm-up" })).line).toBe(`warm-up · ${NAMED} Not counted: its record says "warm-up".`);
    expect(rowOf(recordOf({ label: null, final: false })).line).toBe(`${NAMED} Not counted: its record is not finished.`);
  });

  test("the full text has one sentence with everything the record says", () => {
    const { text } = rowOf(recordOf({ reference: true, marks: ["one request was repeated", "short queue"] }));
    expect(text).toBe(
      `16-02 · ${NAMED} Its own record: 16-02; batch-size 16 (reference); it counts; tokens per s 1,840, first token s 0.422; marked: one request was repeated, short queue.`,
    );
    expect(rowOf(recordOf({ label: "warm-up", kind: "warm-up", axis: null, value: null, numbers: [] })).text).toBe(
      `warm-up · ${NAMED} Its own record: warm-up; not counted: its record says "warm-up".`,
    );
    // A value the harness did not give is not known, and a number below nothing keeps its sign.
    expect(rowOf(recordOf({ label: null, value: null, numbers: [{ name: "drift", value: -1234.5 }] })).text).toBe(
      `${NAMED} Its own record: batch-size n/a; it counts; drift −1,235.`,
    );
  });

  test("the harness's figures one by one, in the words of the sentence", () => {
    expect(recordNumbers(recordOf())).toEqual([
      { name: "tokens_per_s", label: "tokens per s", text: "1,840" },
      { name: "first_token_s", label: "first token s", text: "0.422" },
    ]);
    expect(recordNumbers(recordOf({ numbers: [] }))).toEqual([]);
  });

  test("without one everything reads as before", () => {
    const { record: _, ...before } = { ...rowOf(undefined) };
    expect(rowOf(null)).toEqual(before);
    expect([before.who, before.line, before.text]).toEqual(["vLLM", NAMED, NAMED]);
  });
});

// A run that no list of holders had: all that is known of it is what its harness wrote.
const alone = (overrides = {}, record = {}) => ({
  id: "r:7b1e5a90c3d2",
  startedAtS: at(14, 18),
  endedAtS: at(14, 24),
  container: "7b1e5a90c3d2",
  record: recordOf(record),
  ...overrides,
});
const ONLY = "from the record only: no run the Monitor recorded belongs to it";
const NO_CONTAINER = "Its record names no container, so the same run may also be listed as seen.";

describe("runs known from their record alone", () => {
  const FACTS = 'batch-size 16; it counts; kind "measured"; tokens per s 1,840, first token s 0.422';
  const rows = (runs, recorded, overrides = {}) => runRows(answerOf(runs, { recorded, ...overrides }), { rangeS: 900 });

  describe("the list", () => {
    test("they stand in order of time with the others", () => {
      const seen = [run({ id: "c:early", firstSeenS: at(14, 16), endedAtS: at(14, 17) }), run({ id: "c:late", endedAtS: at(14, 28) })];
      const recorded = [
        alone({ id: "r:start", startedAtS: at(14, 20), endedAtS: null }),
        alone({ id: "r:both" }),
        alone({ id: "r:end", startedAtS: null, endedAtS: at(14, 16, 30) }),
      ];
      expect(rows(seen, recorded).map(({ key }) => key.split("@")[0])).toEqual(["c:late", "r:both", "r:start", "c:early", "r:end"]);
    });

    test("a row says where it is from, and what the record says", () => {
      const [row] = rows([], [alone()]);
      expect(row).toMatchObject({ key: "r:7b1e5a90c3d2", who: "16-02", started: "14:18:00", ended: "14:24:00", duration: "6 min" });
      expect(row.source).toBe(`From the record only: no run the Monitor recorded belongs to it. Its own record: ${FACTS}.`);
      expect(row.text).toBe(`16-02, ${ONLY}. From 14:18:00 to 14:24:00, for 6 min. Its own record: ${FACTS}.`);
      expect(row.line).toBe(`16-02, ${ONLY}. From 14:18:00 to 14:24:00, for 6 min.`);
    });

    test("what only the Monitor could know is not known, beside a run of which it is", () => {
      const seen = run({ usage: usage({ coveredS: 360, lengthS: 360, tokensOutPerS: 1500, tokensOut: 540_000 }) });
      const own = rows([seen], [alone()]).find(({ key }) => key.startsWith("r:"));
      expect(own).toMatchObject({
        model: "n/a", cards: [], memory: "n/a", busy: "n/a", energy: "n/a", power: "n/a", hottest: "n/a", tokens: "n/a", covered: "", wrote: "",
      });
    });

    test("one time or none: the other is not known, and neither is the length", () => {
      const told = (overrides) => {
        const [{ started, ended, duration, line }] = rows([], [alone(overrides)]);
        return [started, ended, duration, line.replace(`16-02, ${ONLY}. `, "")];
      };
      expect(told({ endedAtS: null })).toEqual(["14:18:00", "n/a", "n/a", "Began 14:18:00, its record gives no usable end."]);
      expect(told({ startedAtS: null })).toEqual(["n/a", "14:24:00", "n/a", "Ended 14:24:00, its record gives no usable start."]);
      expect(told({ startedAtS: null, endedAtS: null })).toEqual(["n/a", "n/a", "n/a", "Its record gives no usable times."]);
      expect(told({ startedAtS: at(14, 0) })[3]).toBe("From 14:00:00 to 14:24:00, for 24 min. Began before this range.");
    });

    test("kind and validity are both said, whichever of them keeps it from counting", () => {
      const facts = (record) => rows([], [alone({}, { axis: null, value: null, numbers: [], ...record })])[0].source.split("Its own record: ")[1];
      expect(facts({ kind: null })).toBe("it counts.");
      expect(facts({ kind: "warm-up" })).toBe('not counted: its record says "warm-up"; valid.');
      expect(facts({ kind: "warm-up", valid: false, why: ["too short"] })).toBe('not counted: its record says "warm-up"; not valid: too short.');
      expect(facts({ valid: false, why: ["two requests failed", "too short"] })).toBe(
        'not counted: its record says not valid: two requests failed, too short; kind "measured".',
      );
      expect(facts({ final: false, valid: null, marks: ["short queue"] })).toBe(
        'not counted: its record is not finished; kind "measured"; not said whether valid; marked: short queue.',
      );
    });

    test("a record that names no container may be of a run that was seen, which is said wherever the run is", () => {
      const nameless = alone({ container: null });
      const [row] = rows([], [nameless]);
      expect(row.source).toBe(`From the record only: no run the Monitor recorded belongs to it. ${NO_CONTAINER} Its own record: ${FACTS}.`);
      const line = `16-02, ${ONLY}. ${NO_CONTAINER} From 14:18:00 to 14:24:00, for 6 min.`;
      expect([row.line, bandOf([], { recorded: [nameless] }).lanes[2].segments[0].text]).toEqual([line, line]);
      expect(row.text).toBe(`${line} Its own record: ${FACTS}.`);
    });

    test("without a label it is called by its container, or has no name", () => {
      const who = (overrides) => rows([], [alone(overrides, { label: null })])[0].who;
      expect([who(), who({ container: null })]).toEqual(["Container 7b1e5a90c3d2", "Unnamed run"]);
    });
  });

  describe("the lane", () => {
    const laneOf = (recorded, options = {}) => bandOf([run()], { recorded, ...options }).lanes[2];

    test("one more lane below the cards' lanes, with a stretch per run", () => {
      const { lanes, empty } = bandOf([run()], { recorded: [alone()] });
      expect(lanes.map(({ index, label }) => [index, label])).toEqual([[0, "GPU 0"], [1, "GPU 1"], ["recorded", "Recorded only"]]);
      expect(lanes[2].segments).toEqual([
        {
          key: "r:7b1e5a90c3d2", left: 20, width: 40, row: 0, state: "recorded", before: false, label: "16-02",
          text: `16-02, ${ONLY}. From 14:18:00 to 14:24:00, for 6 min.`,
        },
      ]);
      expect([lanes[2].rows, lanes[2].unread, empty]).toEqual([1, [], ""]);
      // Its look is no card's.
      expect(lanes.slice(0, 2).map(({ token }) => token)).not.toContain(lanes[2].token);
    });

    test("only runs with both times, inside the range", () => {
      const without = [
        alone({ endedAtS: null }), alone({ startedAtS: null }), alone({ startedAtS: null, endedAtS: null }),
        alone({ startedAtS: at(12, 0), endedAtS: at(12, 30) }), alone({ startedAtS: at(14, 24), endedAtS: at(14, 18) }),
      ];
      expect(laneOf(without)).toBeUndefined();
      expect(laneOf([...without, alone({ id: "r:cut", startedAtS: at(14, 0) })]).segments).toMatchObject([{ key: "r:cut", left: 0, width: 60, before: true }]);
    });

    test("runs at the same time lie below each other, in the order of their start", () => {
      const lane = laneOf([alone({ id: "r:c", startedAtS: at(14, 25), endedAtS: at(14, 26) }), alone({ id: "r:b", startedAtS: at(14, 20) }), alone({ id: "r:a" })]);
      expect(lane.segments.map(({ key, row }) => [key, row])).toEqual([["r:a", 0], ["r:b", 1], ["r:c", 0]]);
      expect(lane.rows).toBe(2);
    });

    test("beside the lane it is said when not all of them were answered", () => {
      const told = (options) => bandOf([run()], { recorded: [alone()], ...options }).recordedNote;
      expect(told({ recordedTruncated: true })).toBe("Not every run known from its record only is shown: choose a shorter range.");
      expect([told({ recordedTruncated: false }), told({})]).toEqual(["", ""]);
    });

    test("an unread stretch is on the cards' lanes only", () => {
      const { lanes } = bandOf([], { recorded: [alone()], unknown: [{ fromS: at(14, 18), toS: at(14, 24) }] });
      expect(lanes.map(({ unread }) => unread.length)).toEqual([1, 1, 0]);
    });

    test("without a lane nothing says that there was no run", () => {
      expect(bandOf([], { recorded: [alone({ endedAtS: null })] }).empty).toBe("The Monitor saw no run in this range");
      expect(bandOf([], { recorded: [alone()] }).empty).toBe("");
      expect(bandOf([], { recorded: [] }).empty).toBe("No run in this range");
    });
  });

  test("a server without the fields: as before", () => {
    const seen = [run(), run({ id: "c:two", ...held })];
    expect(bandOf(seen)).toEqual(bandOf(seen, { recorded: [], recordedTruncated: false }));
    expect(bandOf(seen).lanes).toHaveLength(2);
    expect(rows(seen, undefined)).toEqual(rows(seen, []));
    expect(rows(seen, undefined).map(({ source }) => source)).toEqual([""]);
  });
});

describe("runs compared", () => {
  const MIN = 60;
  const BASE_S = at(8, 0);
  const DAY = { rangeS: 6 * 3600, fromS: BASE_S, toS: TO_S };
  const setting = (name, value) => ({ name, value });
  // Nine steady minutes, with the figures of a run on two cards.
  const steadyFrom = (firstSeenS, overrides = {}) => ({
    fromS: firstSeenS + 3 * MIN,
    toS: firstSeenS + 12 * MIN,
    utilPercent: 90,
    powerW: 1000,
    hottestC: 70,
    coveredS: 9 * MIN,
    tokensOutPerS: null,
    tokensCoveredS: null,
    shared: false,
    ...overrides,
  });
  // The run that began i times 20 minutes after eight: thirteen minutes on two cards.
  const trial = (i, steady = {}, overrides = {}) => {
    const firstSeenS = BASE_S + i * 20 * MIN;
    return run({
      id: `c:${i}`,
      cards: [0, 1],
      settings: [setting("max-num-seqs", "128"), setting("port", String(8000 + i))],
      firstSeenS,
      lastSeenS: firstSeenS + 13 * MIN - 5,
      endedAtS: firstSeenS + 13 * MIN,
      steady: steady && steadyFrom(firstSeenS, steady),
      ...overrides,
    });
  };
  const other = { settings: [setting("max-num-seqs", "256"), setting("port", "8000")] };
  const tokens = (tokensOutPerS, more = {}) => ({ tokensOutPerS, tokensCoveredS: 9 * MIN, ...more });
  const compare = (runs, { figure = null, references = new Map(), range = DAY, ...overrides } = {}) =>
    compareRuns(answerOf(runs, { fromS: range.fromS, toS: range.toS, ...overrides }), { figure, references, range });
  const configurations = (compared) => compared.models.flatMap((model) => model.configurations);
  // One configuration whose runs have these figures of the kind.
  const only = (field, values, options = {}) =>
    configurations(compare(values.map((value, i) => trial(i, { [field]: value })), options))[0];

  describe("the same configuration", () => {
    const key = (overrides = {}) => configurationKey(trial(0, {}, overrides));

    test("what splits: the engine, the model, a value, a setting that is not set, the number of cards", () => {
      const settings = [setting("max-num-seqs", "128"), setting("dtype", "auto")];
      const keys = [
        key({ settings }),
        key({ settings, engine: "SGLang" }),
        key({ settings, model: "example-org/other" }),
        key({ settings: [setting("max-num-seqs", "0128"), settings[1]] }),
        key({ settings: [settings[0]] }),
        key({ settings: [...settings, setting("served-model-name", "variant")] }),
        key({ settings, cards: [0] }),
      ];
      expect(new Set(keys).size).toBe(keys.length);
    });

    test("what does not: the port, other cards, the container, the account, the order of the settings", () => {
      const settings = [setting("max-num-seqs", "128"), setting("dtype", "auto")];
      const same = [
        { settings },
        { settings: [settings[1], settings[0], setting("port", "9000")] },
        { settings, cards: [2, 3] },
        { settings, id: "c:else", container: "9999", account: "dev", program: "vllm" },
        { settings, label: null },
        { settings, label: " " },
      ];
      expect(new Set(same.map(key)).size).toBe(1);
    });

    test("a run's label is a part of it", () => {
      expect(new Set([key(), key({ label: "variant a" }), key({ label: "variant b" })]).size).toBe(3);
    });

    test("repeated values stay apart: twice the same name is not one value with a comma", () => {
      const twice = (...values) => ({ settings: values.map((value) => setting("served-model-name", value)) });
      expect(key(twice("blue", "green"))).not.toBe(key(twice("blue, green")));
      expect(configurations(compare([trial(0, {}, twice("blue", "green")), trial(1, {}, twice("blue, green"))]))).toHaveLength(2);
      const among = (...names) => ({ settings: names.map(([name, value]) => setting(name, value)) });
      const [blue, green, dtype] = [["served-model-name", "blue"], ["served-model-name", "green"], ["dtype", "auto"]];
      expect(key(among(blue, dtype, green, ["port", "9000"]))).toBe(key(among(dtype, blue, green)));
      const same = compare([trial(0, {}, twice("blue", "green")), trial(1, {}, twice("blue", "green"))]);
      expect(configurations(same).map(({ runs, settings }) => [runs, settings])).toEqual([["2", [setting("served-model-name", "blue, green")]]]);
    });

    test("none without a known engine and a known model", () => {
      expect([key({ engine: null }), key({ model: null })]).toEqual([null, null]);
      expect(typeof key()).toBe("string");
    });
  });

  describe("whether there is anything to compare", () => {
    test("not on a server that sends no steady part at all, nor without an answer", () => {
      const old = trial(0);
      delete old.steady;
      expect(compare([old])).toBeNull();
      expect(compareRuns(null, { figure: null, references: new Map(), range: DAY })).toBeNull();
      expect(compare([trial(0, null)])).not.toBeNull();
    });

    test("only with an ended run of a known engine and model", () => {
      const going = trial(3, null, { endedAtS: null });
      expect(compare([going])).toBeNull();
      expect(compare([trial(0, {}, { engine: null }), trial(1, {}, { model: null }), going])).toBeNull();
      // One that has only begun is none yet.
      expect(compare([trial(0), { ...going, ...other }]).line).toBe("Compare configurations (1)");
    });

    test("the line says how many configurations there are", () => {
      expect(compare([trial(0), trial(1)]).line).toBe("Compare configurations (1)");
      expect(compare([trial(0), trial(1, {}, other)]).line).toBe("Compare configurations (2)");
    });
  });

  describe("the names", () => {
    const labels = (...runs) => configurations(compare(runs)).map(({ label }) => label);
    const named = (settings, i) => trial(i, {}, { settings });

    test("one table per model, the oldest first run first", () => {
      const compared = compare([trial(2, {}, { model: "example-org/b" }), trial(1), trial(0, {}, { model: "example-org/b" })]);
      expect(compared.models.map(({ model }) => model)).toEqual(["example-org/b", "example-org/example-model-70b"]);
    });

    test("engine and cards alone where no setting differs", () => {
      expect(labels(trial(0), trial(1))).toEqual(["vLLM · 2 cards"]);
      expect(labels(trial(0), trial(1, {}, { cards: [1] }))).toEqual(["vLLM · 2 cards", "vLLM · 1 card"]);
    });

    test("the setting that differs, and that it is not set", () => {
      expect(labels(trial(0), trial(1, {}, other), trial(2, {}, { settings: [] }))).toEqual([
        "vLLM · 2 cards · max-num-seqs 128",
        "vLLM · 2 cards · max-num-seqs 256",
        "vLLM · 2 cards · max-num-seqs not set",
      ]);
    });

    test("at most three of them, then how many more; all are in the title", () => {
      const five = (value) => ["a", "b", "c", "d", "e"].map((name) => setting(name, value));
      const same = setting("dtype", "auto");
      const [first] = configurations(compare([named([same, ...five("1")], 0), named([same, ...five("2")], 1)]));
      expect(first.label).toBe("vLLM · 2 cards · a 1 · b 1 · c 1 and 2 more");
      expect(first.title).toBe("vLLM · example-org/example-model-70b · 2 cards · dtype auto · a 1 · b 1 · c 1 · d 1 · e 1");
      expect(first.settings).toEqual([same, ...five("1")]);
    });

    describe("no two read the same", () => {
      const letters = (values) => [...values].map((value, i) => setting("abcdef"[i], value));
      const written = (...all) => labels(...all.map((values, i) => named(letters(values), i)));

      test("those that the first three leave alike name further ones, the others do not", () => {
        expect(written("1111", "2222", "1112")).toEqual([
          "vLLM · 2 cards · a 1 · b 1 · c 1 · d 1",
          "vLLM · 2 cards · a 2 · b 2 · c 2 and 1 more",
          "vLLM · 2 cards · a 1 · b 1 · c 1 · d 2",
        ]);
      });

      test("in the same order and only as far as they need; the rest is still counted", () => {
        expect(written("111111", "222222", "111211", "111221")).toEqual([
          "vLLM · 2 cards · a 1 · b 1 · c 1 · d 1 and 2 more",
          "vLLM · 2 cards · a 2 · b 2 · c 2 and 3 more",
          "vLLM · 2 cards · a 1 · b 1 · c 1 · d 2 · e 1 and 1 more",
          "vLLM · 2 cards · a 1 · b 1 · c 1 · d 2 · e 2 and 1 more",
        ]);
      });

      test("three that tell everything apart are enough", () => {
        expect(written("1111", "2222", "1122")).toEqual([
          "vLLM · 2 cards · a 1 · b 1 · c 1 and 1 more",
          "vLLM · 2 cards · a 2 · b 2 · c 2 and 1 more",
          "vLLM · 2 cards · a 1 · b 1 · c 2 and 1 more",
        ]);
      });

      test("a label or the number of cards tells them apart already", () => {
        const settings = letters("1111");
        expect(labels(
          named(settings, 0),
          trial(1, {}, { settings, label: "variant a" }),
          trial(2, {}, { settings: letters("1112"), cards: [0] }),
          named(letters("2222"), 3),
        )).toEqual([
          "vLLM · 2 cards · a 1 · b 1 · c 1 and 1 more",
          "variant a · vLLM · 2 cards · a 1 · b 1 · c 1 and 1 more",
          "vLLM · 1 card · a 1 · b 1 · c 1 and 1 more",
          "vLLM · 2 cards · a 2 · b 2 · c 2 and 1 more",
        ]);
      });
    });

    test("the settings of another engine are not told as not set", () => {
      const llama = trial(1, {}, { engine: "llama.cpp", settings: [setting("ctx-size", "4096")] });
      expect(labels(trial(0), llama)).toEqual(["vLLM · 2 cards", "llama.cpp · 2 cards"]);
    });

    test("the label of a run comes first, and the sentence names it", () => {
      const compared = compare([trial(0), trial(1, {}, { label: "variant a" })]);
      expect(configurations(compared).map(({ label }) => label)).toEqual(["vLLM · 2 cards", "variant a · vLLM · 2 cards"]);
      expect(configurations(compared)[1].title).toStartWith("variant a · vLLM · ");
      expect(compared.sentences.join(" ")).toContain("Runs are put together by label, engine, model, number of cards");
    });
  });

  test("only the runs that pass a filter are compared", () => {
    const compared = (runs, filter) =>
      configurations({ models: compareRuns(answerOf(runs, { fromS: DAY.fromS, toS: DAY.toS }), { range: DAY, filter: { ...NO_FILTER, ...filter } })?.models ?? [] });
    const counts = (filter) => compared([trial(0), trial(1, {}, { model: "example-org/other" }), trial(2, {}, { cards: [2, 3] })], filter).map(({ runs }) => runs).sort();
    expect(counts({})).toEqual(["1", "2"]);
    expect(counts({ model: "vLLM · example-org/example-model-70b" })).toEqual(["2"]);
    expect([counts({ card: 2 }), counts({ card: 7 })]).toEqual([["1"], []]);
    expect(counts({ time: { fromS: BASE_S, toS: BASE_S + 10 * MIN } })).toEqual(["1"]);
    // One of two parts of an engine is no run of its own because the other one is not chosen.
    const part = (card) => trial(0, {}, { id: `p:${card}`, kind: "process", cards: [card] });
    expect(compared([part(0), part(1)], { card: 1 })).toEqual([]);
  });

  describe("the parts of one engine", () => {
    const process = (i, card, overrides = {}) => trial(i, {}, { id: `p:${i}:${card}`, kind: "process", cards: [card], ...overrides });
    const LEFT_OUT = "2 runs were left out: they ran at the same time with the same settings and look like parts of one engine.";

    test("processes with the same key and port that overlap for more than half of the shorter one", () => {
      const compared = compare([process(0, 0), process(0, 1), process(1, 0)]);
      expect(configurations(compared).map(({ runs }) => runs)).toEqual(["1"]);
      expect(compared.sentences).toContain(LEFT_OUT);
    });

    test("with nothing else to compare the line stays and says why", () => {
      const compared = compare([process(0, 0), process(0, 1)]);
      expect([compared.line, compared.models]).toEqual(["Compare configurations (0)", []]);
      expect(compared.sentences).toContain(LEFT_OUT);
    });

    test("not when they follow each other, have other ports or are containers", () => {
      const half = process(0, 1, { firstSeenS: BASE_S + 6.5 * MIN, endedAtS: BASE_S + 19.5 * MIN });
      const pairs = [
        [process(0, 0), process(1, 1)],
        [process(0, 0), half],
        [process(0, 0), process(0, 1, { settings: [setting("max-num-seqs", "128"), setting("port", "9000")] })],
        [process(0, 0), process(0, 1, { settings: [setting("max-num-seqs", "128")] })],
        [process(0, 0), process(0, 1, { kind: "container" })],
      ];
      for (const pair of pairs) {
        const compared = compare(pair);
        expect(configurations(compared).map(({ runs }) => runs)).toEqual(["2"]);
        expect(compared.sentences.join(" ")).not.toContain("left out");
      }
    });
  });

  describe("the figures", () => {
    const names = (compared) => compared.choices.map(({ name }) => name);

    test("tokens come first where a counted run has them", () => {
      const compared = compare([trial(0, tokens(1840)), trial(1)]);
      expect(compared.figure).toBe("tokens");
      expect(compared.choices.map(({ label }) => label)).toEqual([
        "Tokens per second", "Tokens per Wh", "Average power", "Busy", "Hottest",
      ]);
      expect(compared.sentences.join(" ")).not.toContain("engines' own figures");
    });

    test("without the engines' figures the choices with tokens are missing, and why", () => {
      const compared = compare([trial(0)], { figure: "tokens" });
      expect([compared.figure, names(compared)]).toEqual(["power", ["power", "busy", "hottest"]]);
      expect(compared.sentences).toContain(
        "No run here has tokens per second for its steady part (that takes a steady part, and the engines' own figures read while it lasted): power and busy share alone do not say which configuration is faster.",
      );
    });

    test("the same is said of runs that are too short for a steady part", () => {
      const compared = compare([trial(0, null)]);
      expect(compared.sentences).toContain(
        "No run here has tokens per second for its steady part (that takes a steady part, and the engines' own figures read while it lasted): power and busy share alone do not say which configuration is faster.",
      );
    });

    test("tokens that no run counts with are offered, not shown first", () => {
      const compared = compare([trial(0, tokens(1840, { tokensCoveredS: 60 }))]);
      expect([compared.figure, names(compared)[0]]).toEqual(["power", "tokens"]);
    });

    test("each in its unit, and its differences in percent, points or degrees", () => {
      const runs = [
        trial(0, tokens(1800, { utilPercent: 86.6, hottestC: 70 })),
        trial(1, tokens(1840, { utilPercent: 87.6, hottestC: 73 })),
        trial(2, tokens(1881, { utilPercent: 88, hottestC: 71, powerW: 1100 })),
      ];
      const told = (figure) => {
        const [{ middle, range, spread }] = configurations(compare(runs, { figure }));
        return [middle, range, spread];
      };
      expect(told("tokens")).toEqual(["1,840/s", "1,800 to 1,881/s", "4.4 %"]);
      expect(told("perWh")).toEqual(["6,480/Wh", "6,156 to 6,624/Wh", "7.2 %"]);
      expect(told("power")).toEqual(["1,000 W", "1,000 to 1,100 W", "10.0 %"]);
      expect(told("busy")).toEqual(["87.6%", "86.6 to 88%", "1.4 points"]);
      expect(told("hottest")).toEqual(["71 °C", "70 to 73 °C", "3 °C"]);
    });

    test("small rates keep three digits", () => {
      expect(only("powerW", [24.31, 24.52], { figure: "power" }).range).toBe("24.3 to 24.5 W");
    });
  });

  describe("the statistics", () => {
    const power = (values) => only("powerW", values);

    test("one run has its value and no spread", () => {
      const { runs, middle, range, spread, apart } = power([640]);
      expect([runs, middle, range, spread, apart]).toEqual(["1", "640 W", "–", "one run", ""]);
    });

    test("the middle of two, five and eight runs is the median", () => {
      expect(power([600, 700]).middle).toBe("650 W");
      expect(power([600, 610, 620, 630, 900]).middle).toBe("620 W");
      expect(power([600, 610, 620, 630, 640, 650, 660, 900]).middle).toBe("635 W");
    });

    test("a middle of 0 has no spread in percent; null beside 0 does not count", () => {
      const { runs, middle, spread, apart } = power([0, 0, null, 0, 0, 5]);
      expect([runs, middle, spread, apart]).toEqual(["5 of 6", "0 W", "n/a", ""]);
      expect(only("utilPercent", [0, 0, 5], { figure: "busy" }).spread).toBe("5 points");
    });

    describe("one run apart", () => {
      test("at either end, by at least two thirds of the whole", () => {
        expect(power([1000, 1001, 1002, 1010, 1100]).apart).toBe("highest run apart");
        expect(power([900, 1000, 1001, 1002, 1010]).apart).toBe("lowest run apart");
        expect(power([1000, 1010, 1020, 1030, 1090]).apart).toBe("highest run apart");
        expect(power([1000, 1010, 1020, 1031, 1090]).apart).toBe("");
      });

      test("it is still counted, and said at the run", () => {
        const told = power([1000, 1001, 900, 1002, 1010]);
        expect([told.runs, told.range]).toEqual(["5", "900 to 1,010 W"]);
        expect(told.list.map(({ said }) => said)).toEqual(["", "", "apart", "", ""]);
        expect(told.strip.dots.map(({ apart }) => apart)).toEqual([false, false, true, false, false]);
      });

      test("not with four runs, nor with a spread under 2", () => {
        expect(power([1000, 1001, 1002, 1100]).apart).toBe("");
        expect(power([1000, 1000, 1000, 1000, 1019]).apart).toBe("");
        expect(only("hottestC", [70, 70, 70, 70, 71], { figure: "hottest" }).apart).toBe("");
        expect(only("hottestC", [70, 70, 70, 70, 72], { figure: "hottest" }).apart).toBe("highest run apart");
      });

      test("a spread that is written as 2.0 counts as 2, one written as 1.9 does not", () => {
        const told = (highest) => {
          const { spread, apart } = power([80, 80, 80, 80.2, highest]);
          return [spread, apart];
        };
        expect(told(81.6)).toEqual(["2.0 %", "highest run apart"]);
        expect(told(81.5)).toEqual(["1.9 %", ""]);
      });

      test("a few runs far from each other are none", () => {
        expect(power([1, 2, 3, 100, 200]).apart).toBe("");
      });
    });

    test("the strips of a table have one scale, whose ends are told", () => {
      const compared = compare([trial(0, { powerW: 600 }), trial(1, { powerW: 700 }), trial(2, { powerW: 800 }, other), trial(3, { powerW: 1000 }, other)]);
      const [{ scale }] = compared.models;
      const [first, second] = configurations(compared).map(({ strip }) => strip);
      expect(scale).toEqual(["600 W", "1,000 W"]);
      expect(first).toMatchObject({ left: 0, width: 25, middle: 12.5 });
      expect(second).toMatchObject({ left: 50, width: 50, middle: 75 });
      expect(second.dots.map(({ left }) => left)).toEqual([50, 100]);
    });

    test("runs that are all the same stand in the middle of their strip", () => {
      const compared = compare([trial(0), trial(1)]);
      expect(compared.models[0].scale).toEqual(["1,000 W", "1,000 W"]);
      expect(configurations(compared)[0].strip).toMatchObject({ left: 50, width: 0, middle: 50 });
      expect(configurations(compared)[0].range).toBe("1,000 W");
    });
  });

  describe("which runs count", () => {
    const told = (runs, options) => configurations(compare(runs, options))[0];

    test("one that is still going does not, and is not in \"of\" either", () => {
      const going = trial(1, null, { endedAtS: null });
      const { runs, list } = told([trial(0), going]);
      expect(runs).toBe("1");
      expect(list.map(({ said, figure, steady }) => [said, figure, steady])).toEqual([
        ["", "1,000 W", "9 of 13 min, 08:03 to 08:12"],
        ["not counted: still running", "n/a", "n/a"],
      ]);
      // While nothing is read nobody knows that.
      const unread = told([trial(0), going], { unknown: [{ fromS: TO_S - 60, toS: TO_S }] });
      expect(unread.list[1].said).toBe("not counted: no end seen yet");
    });

    test("one without a steady part does not", () => {
      const { runs, list } = told([trial(0), trial(1, null)]);
      expect(runs).toBe("1 of 2");
      expect([list[1].said, list[1].figure, list[1].steady]).toEqual(["not counted: no steady part", "n/a", "none"]);
    });

    test("from nine tenths of the steady part on, by the figure's own readings", () => {
      const read = (figure, more) => told([trial(0, tokens(1840, more))], { figure });
      expect(read("power", { coveredS: 486 }).runs).toBe("1");
      expect(read("power", { coveredS: 485 }).runs).toBe("0 of 1");
      expect(read("power", { coveredS: 300 }).list[0].said).toBe("not counted: read for 5 of 9 min");
      expect(read("power", { tokensCoveredS: 300 }).runs).toBe("1");
      expect(read("tokens", { coveredS: 300 }).runs).toBe("1");
      expect(read("tokens", { tokensCoveredS: 300 }).list[0].said).toBe("not counted: read for 5 of 9 min");
      for (const field of ["coveredS", "tokensCoveredS"]) {
        expect(read("perWh", { [field]: 300 }).list[0].said).toBe("not counted: read for 5 of 9 min");
      }
    });

    test("a figure that is not known is n/a, never 0", () => {
      const { runs, middle, range, spread, against, strip, list } = told([trial(0, { powerW: null })]);
      expect([runs, middle, range, spread, strip]).toEqual(["0 of 1", "n/a", "n/a", "n/a", null]);
      expect(against).toBe("reference; no run counts: figure not known");
      expect([list[0].figure, list[0].said]).toEqual(["n/a", "not counted: figure not known"]);
      expect(told([trial(0, tokens(1840, { powerW: 0 }))], { figure: "perWh" }).middle).toBe("n/a");
    });

    test("a beginning or an end nobody saw counts and is said", () => {
      const { runs, list } = told([trial(0, {}, { beganUnseen: true }), trial(1, {}, { endedUnseen: true })]);
      expect(runs).toBe("2");
      expect(list.map(({ said }) => said)).toEqual(["beginning not seen", "end not seen"]);
      expect(list[0].started).toBe("before 08:00");
    });

    test("a shared card counts and is said when the server says so, whatever else is in the answer", () => {
      const beside = trial(0, null, { id: "c:beside", engine: null, model: null });
      const first = (steady, ...others) => {
        const { runs, list } = told([trial(0, steady), ...others]);
        return [runs, list[0].said];
      };
      expect(first({ shared: true })).toEqual(["1", "shared a card"]);
      expect(first({ shared: true }, beside)).toEqual(["1", "shared a card"]);
      // The answer holds only a part of the record: nothing is worked out from it.
      expect(first({ shared: false }, beside)).toEqual(["1", ""]);
      // From a server that does not say.
      expect(first({ shared: undefined }, beside)).toEqual(["1", ""]);
    });
  });

  describe("against the reference", () => {
    const against = (own, others, options = {}) => {
      const runs = [...own.map((value, i) => trial(i, { powerW: value })), ...others.map((value, i) => trial(i + own.length, { powerW: value }, other))];
      return configurations(compare(runs, options)).map((configuration) => configuration.against);
    };

    test("above, below, touching and overlapping", () => {
      expect(against([1000, 1010, 1020], [1040, 1050, 1060])).toEqual(["reference", "+4.0 %, every run above every run of the reference"]);
      expect(against([1000, 1010, 1020], [900, 910, 920])[1]).toBe("−9.9 %, every run below every run of the reference");
      expect(against([1000, 1010, 1020], [1020, 1030, 1040])[1]).toBe("+2.0 %, the runs overlap");
      expect(against([1000, 1010, 1020], [990, 1010, 1100])[1]).toBe("0.0 %, the runs overlap");
    });

    test("fewer than three on either side say no more than the difference", () => {
      expect(against([1000, 1010], [1040, 1050, 1060, 1070, 1080])[1]).toBe("+5.5 %, too few runs to say more");
      expect(against([1000, 1010, 1020], [1050])[1]).toBe("+4.0 %, too few runs to say more");
    });

    test("points and degrees; a reference of 0 has no percent", () => {
      const told = (figure, field, one, two) =>
        configurations(compare([trial(0, { [field]: one }), trial(1, { [field]: two }, other)], { figure }))[1].against;
      expect(told("busy", "utilPercent", 80, 81)).toBe("+1 point, too few runs to say more");
      expect(told("hottest", "hottestC", 70, 67.5)).toBe("−2.5 °C, too few runs to say more");
      expect(told("power", "powerW", 0, 5)).toBe("n/a, too few runs to say more");
    });

    test("no run that counts, in the reference or here", () => {
      expect(against([null], [1000])[1]).toBe("no run of the reference counts");
      expect(against([1000], [null])[1]).toBe("no run counts: figure not known");
    });

    test("another reference by choice, for as long as it is in the answer", () => {
      const runs = [trial(0, { powerW: 1000 }), trial(1, { powerW: 1100 }, other)];
      const references = new Map([[compare(runs).models[0].key, configurationKey(runs[1])]]);
      const told = (list) => configurations(compare(list, { references })).map(({ isReference }) => isReference);
      expect(told(runs)).toEqual([false, true]);
      expect(configurations(compare(runs, { references }))[0].against).toBe("−9.1 %, too few runs to say more");
      expect(told([runs[0]])).toEqual([true]);
    });
  });

  describe("what the detail of one run needs", () => {
    const keyOf = (i) => `c:${i}@${BASE_S + i * 20 * MIN}`;
    const power = (i, powerW, more = {}) => trial(i, { powerW }, more);

    test("the reference of a group by its name, with the middle and the range of its runs", () => {
      const runs = [power(0, 1000), power(1, 1010), power(2, 1020), power(3, 1050, other)];
      const [{ reference }] = compare(runs).models;
      expect(reference).toMatchObject({
        key: configurationKey(runs[0]),
        label: "vLLM · 2 cards · max-num-seqs 128",
        statistics: { count: 3, middle: 1010, lowest: 1000, highest: 1020 },
        middle: "1,010 W",
        range: "1,000 to 1,020 W",
      });
      const chosen = new Map([[compare(runs).models[0].key, configurationKey(runs[3])]]);
      expect(compare(runs, { references: chosen }).models[0].reference).toMatchObject({ key: configurationKey(runs[3]), middle: "1,050 W", range: "–" });
    });

    test("each run's own value, and how it stands against that reference", () => {
      const [first, second] = configurations(
        compare([power(0, 1000), power(1, 1010), power(2, 1020), power(3, 1050, other), power(4, null, other), power(5, 1010, other), power(6, 900, other)]),
      );
      expect(second.own).toEqual([
        { key: keyOf(3), value: 1050, text: "1,050 W", why: null, difference: "+4.0 %", place: "above" },
        { key: keyOf(4), value: null, text: "n/a", why: "figure not known", difference: null, place: null },
        { key: keyOf(5), value: 1010, text: "1,010 W", why: null, difference: "0.0 %", place: "within" },
        { key: keyOf(6), value: 900, text: "900 W", why: null, difference: "−10.9 %", place: "below" },
      ]);
      // Also a run of the reference itself.
      expect(first.own[0]).toEqual({ key: keyOf(0), value: 1000, text: "1,000 W", why: null, difference: "−1.0 %", place: "within" });
    });

    test("a run that has a value and does not count is not placed", () => {
      const short = trial(1, { powerW: 2000, coveredS: 300 }, other);
      expect(configurations(compare([power(0, 1000), short]))[1].own[0]).toEqual({
        key: keyOf(1), value: 2000, text: "2,000 W", why: "read for 5 of 9 min", difference: null, place: null,
      });
    });

    test("a reference without a run that counts, and one of 0", () => {
      const none = compare([power(0, null), power(1, 1000, other)]);
      expect(none.models[0].reference).toMatchObject({ statistics: null, middle: "n/a", range: "n/a" });
      expect(configurations(none)[1].own[0]).toMatchObject({ value: 1000, why: null, difference: null, place: null });
      const zero = compare([power(0, 0), power(1, 5, other)]);
      expect(configurations(zero)[1].own[0]).toMatchObject({ value: 5, difference: null, place: "above" });
    });

    test("why a run is in no group", () => {
      const twin = (id) => trial(3, {}, { id, kind: "process", container: null, settings: [setting("max-num-seqs", "64"), setting("port", "9000")] });
      const compared = compare([trial(0), trial(1, {}, { engine: null }), trial(2, null, { ...other, endedAtS: null }), twin("p:a"), twin("p:b")]);
      const PARTS = "it ran at the same time as another run with the same settings, and they look like parts of one engine";
      expect(compared.leftOut).toEqual([
        { key: keyOf(1), why: "its engine or model is not known" },
        { key: keyOf(2), why: "still running" },
        { key: `p:a@${BASE_S + 60 * MIN}`, why: PARTS },
        { key: `p:b@${BASE_S + 60 * MIN}`, why: PARTS },
      ]);
      expect(compare([trial(0)]).leftOut).toEqual([]);
    });

    test("the figures of a steady part, each with how much of it was read where that is not enough", () => {
      const told = (run) => steadyFigures(run, answerOf([]), DAY);
      expect(told(trial(0, tokens(1840, { coveredS: 300 })))).toEqual({
        figures: [
          { name: "tokens", label: "Tokens per second", text: "1,840/s" },
          { name: "power", label: "Average power", text: "1,000 W, read for 5 of 9 min" },
          { name: "busy", label: "Busy", text: "90%, read for 5 of 9 min" },
          { name: "hottest", label: "Hottest", text: "70 °C, read for 5 of 9 min" },
        ],
        when: "9 of 13 min, 08:03 to 08:12",
        shared: false,
      });
      expect(told(trial(0)).figures[0].text).toBe("n/a");
      expect(told(trial(0, null))).toBeNull();
    });
  });

  describe("the sentences", () => {
    test("two that are always there, and never a verdict", () => {
      const compared = compare([0, 1, 2, 3, 4, 5].map((i) => trial(i, { powerW: 1000 + i }, i % 2 ? other : {})));
      expect(compared.sentences).toContain(
        "Runs are put together by engine, model, number of cards and the settings listed here. Other flags, environment variables, the engine's version and the load are not seen: runs that differ only in those count as the same.",
      );
      expect(compared.sentences).toContain(
        "The runs show what was measured, not what is certain: with few runs a small difference can be chance.",
      );
      expect(JSON.stringify(compared)).not.toMatch(/significan|better/i);
    });

    test("how many ended runs have no known engine or model", () => {
      const sentence = (...runs) => compare([trial(0), ...runs]).sentences.find((text) => text.includes("not known"));
      expect(sentence()).toBeUndefined();
      expect(sentence(trial(1, {}, { engine: null }), trial(2, {}, { engine: null, endedAtS: null }))).toBe(
        "1 ended run was left out: its engine or model is not known.",
      );
      expect(sentence(trial(1, {}, { engine: null }), trial(2, {}, { model: null }))).toBe(
        "2 ended runs were left out: their engine or model is not known.",
      );
    });

    test("a longer range is proposed while no configuration has two that count, and there is one", () => {
      const LONGER = "Choose a longer range to compare more runs.";
      expect(compare([trial(0), trial(1, null), trial(2, {}, other)]).sentences).toContain(LONGER);
      expect(compare([trial(0), trial(1), trial(2, {}, other)]).sentences).not.toContain(LONGER);
      expect(compare([trial(0)], { range: { ...DAY, rangeS: 30 * 86_400 } }).sentences).not.toContain(LONGER);
    });
  });

  describe("with the runs' own records", () => {
    // A run of a harness: the i-th, on this value of its axis, with this many tokens per second.
    const recorded = (i, value, rate, overrides = {}, more = {}) =>
      trial(i, {}, {
        record: recordOf({ label: `${value}-0${i}`, value, numbers: [{ name: "tokens_per_s", value: rate }, { name: "first_token_s", value: 0.4 }], ...overrides }),
        ...more,
      });
    const records = { readAtS: TO_S - 20, incomplete: false };
    const comparing = (runs, options = {}) => compare(runs, { records, ...options });
    const FIGURE = "record:tokens_per_s";
    const SERIES = [recorded(0, "16", 1000), recorded(1, "8", 900, { reference: true }), recorded(2, "16", 1020), recorded(3, "8", 920, { reference: true })];

    describe("the same configuration", () => {
      const key = (record) => configurationKey(trial(0, {}, { record }));

      test("another axis or another value on it is another configuration", () => {
        const keys = [key(null), key(recordOf()), key(recordOf({ value: "32" })), key(recordOf({ axis: "queue-depth" })), key(recordOf({ value: null }))];
        expect(new Set(keys).size).toBe(keys.length);
      });

      test("runs without an axis stay together, and nothing else of a record splits", () => {
        const none = recordOf({ axis: null, value: null });
        expect(new Set([key(undefined), key(null), key(none), key({ ...none, label: "else", kind: "warm-up" })]).size).toBe(1);
        expect(key(recordOf({ label: "a", reference: true, numbers: [], valid: false }))).toBe(key(recordOf()));
      });
    });

    describe("the groups", () => {
      test("a model's runs without an axis first, then a group per axis", () => {
        const { model } = trial(0);
        const compared = comparing([
          recorded(0, "16", 1000),
          recorded(1, "4", 1000, { axis: "queue-depth" }),
          trial(2),
          recorded(3, "16", 1000, {}, { model: "example-org/other" }),
          recorded(4, "32", 1100),
        ]);
        expect(compared.line).toBe("Compare configurations (5)");
        expect(compared.models.map((group) => [group.model, group.axis, group.configurations.length])).toEqual([
          [model, null, 1], [model, "batch-size", 2], [model, "queue-depth", 1], ["example-org/other", "batch-size", 1],
        ]);
        const keys = compared.models.map((group) => group.key);
        // A choice that was made before there were records still holds.
        expect(keys[0]).toBe(compare([trial(2)]).models[0].key);
        expect(new Set(keys).size).toBe(4);
      });

      test("a model whose name reads like a model with its axis is a group of its own", () => {
        const [plain, varied] = [trial(0, {}, { model: '["m","x"]' }), recorded(1, "16", 1000, { axis: "x" }, { model: "m" })];
        const { models } = comparing([plain, varied]);
        expect(models.map(({ model, axis }) => [model, axis])).toEqual([['["m","x"]', null], ["m", "x"]]);
        expect(new Set(models.map(({ key }) => key)).size).toBe(2);
      });

      test("the reference is the configuration whose record says so, else the oldest", () => {
        const told = (runs, options) => configurations(comparing(runs, options)).map(({ label, isReference }) => [label, isReference]);
        const [SIXTEEN, EIGHT] = ["vLLM · 2 cards · 16", "vLLM · 2 cards · 8"];
        // It stands first, also when another was chosen.
        expect(told(SERIES)).toEqual([[EIGHT, true], [SIXTEEN, false]]);
        expect(told([recorded(0, "16", 1000), recorded(1, "8", 900)])).toEqual([[SIXTEEN, true], [EIGHT, false]]);
        const [group] = comparing(SERIES).models;
        expect(told(SERIES, { references: new Map([[group.key, configurationKey(SERIES[0])]]) })).toEqual([[EIGHT, false], [SIXTEEN, true]]);
        // What was chosen for the model's other group is not asked here.
        const [without] = compare([trial(0)]).models;
        expect(told(SERIES, { references: new Map([[without.key, configurationKey(SERIES[0])]]) })).toEqual([[EIGHT, true], [SIXTEEN, false]]);
      });

      describe("where not every configuration has a run that counts by its record", () => {
        const told = (runs) => configurations(comparing(runs)).map(({ label, isReference }) => [label.split(" · ").at(-1), isReference]);
        const said = { reference: true };
        const warm = { ...said, kind: "warm-up" };

        test("the reference is the first that the records name and that has one", () => {
          // The others keep their order behind it.
          expect(told([
            recorded(0, null, 1, { ...warm, numbers: [] }), recorded(1, "32", 1100), recorded(2, "16", 1000, said), recorded(3, "16", 1020, said),
          ])).toEqual([["16", true], ["n/a", false], ["32", false]]);
          // One that has not ended does not count yet.
          expect(told([recorded(0, "8", 1, warm), recorded(1, "8", 900, said, { endedAtS: null }), recorded(2, "16", 1000, said)])).toEqual([
            ["16", true], ["8", false],
          ]);
        });

        test("else the oldest that has one, and the order stays", () => {
          expect(told([recorded(0, "16", 1, warm), recorded(1, "8", 900), recorded(2, "4", 800)])).toEqual([["16", false], ["8", true], ["4", false]]);
          expect(told([recorded(0, "32", 1100), recorded(1, "16", 1000, { ...said, valid: false }), recorded(2, "8", 900, { ...said, final: false })])).toEqual([
            ["32", true], ["16", false], ["8", false],
          ]);
        });

        test("else the oldest", () => {
          expect(told([recorded(0, "32", 1, { kind: "warm-up" }), recorded(1, "16", 1, warm)])).toEqual([["32", true], ["16", false]]);
        });

        test("without an axis too, where the oldest has no record", () => {
          const none = { axis: null, value: null };
          const isReference = (runs) => configurations(comparing(runs)).map((one) => one.isReference);
          expect(isReference([trial(0), recorded(1, "16", 1000, none, other)])).toEqual([false, true]);
          expect(isReference([trial(0), recorded(1, "16", 1, { ...none, ...warm }, other)])).toEqual([true, false]);
        });

        test("a run whose record counts with another run of its container is none that counts", () => {
          // One container, on one card for two minutes and then on two for fifteen.
          const held = (i, minutes, cards) => {
            const endedAtS = BASE_S + (i * 20 + minutes) * MIN;
            return recorded(i, "16", 1000, { ...said, label: "16-01" }, { id: "c:again", cards, lastSeenS: endedAtS - 5, endedAtS });
          };
          const compared = configurations(comparing([held(0, 2, [0]), held(1, 15, [0, 1]), recorded(2, "8", 900)]));
          expect(compared.map(({ label, isReference }) => [label, isReference])).toEqual([
            ["vLLM · 2 cards · 16", true], ["vLLM · 1 card · 16", false], ["vLLM · 2 cards · 8", false],
          ]);
          expect(compared[2].against).toStartWith("−10.0 %");
        });
      });

      test("a name ends with the value, after the settings that differ; the title has the axis", () => {
        const [first, second, third] = configurations(comparing([
          recorded(0, "16", 1000),
          recorded(1, "8", 1000, {}, other),
          recorded(2, null, 1000),
        ]));
        expect(first.label).toBe("vLLM · 2 cards · max-num-seqs 128 · 16");
        expect(second.label).toBe("vLLM · 2 cards · max-num-seqs 256 · 8");
        expect(third.label).toBe("vLLM · 2 cards · max-num-seqs 128 · n/a");
        expect(first.title).toBe("vLLM · example-org/example-model-70b · 2 cards · max-num-seqs 128 · batch-size 16");
      });

      test("a name does not say the value twice", () => {
        // The i-th run, on this value, with these settings.
        const on = (i, value, values) =>
          recorded(i, value, 1000, {}, { settings: Object.entries(values).map(([name, set]) => setting(name, set)) });
        const labels = (runs) => configurations(comparing(runs)).map(({ label }) => label.replace("vLLM · 2 cards · ", ""));
        const pair = [on(0, "16", { "max-num-seqs": "16" }), on(1, "8", { "max-num-seqs": "8" })];
        expect(labels(pair)).toEqual(["max-num-seqs 16", "max-num-seqs 8"]);
        expect(configurations(comparing(pair))[0].title).toEndWith("max-num-seqs 16 · batch-size 16");
        // A setting that the name does not tell has not said it.
        expect(labels([on(0, "16", { a: "1", b: "1", c: "1", d: "16" }), on(1, "8", { a: "2", b: "2", c: "2", d: "8" })])).toEqual([
          "a 1 · b 1 · c 1 and 1 more · 16", "a 2 · b 2 · c 2 and 1 more · 8",
        ]);
        // Two that only the value tells apart keep it.
        expect(labels([on(0, "16", { a: "16", b: "8" }), on(1, "8", { a: "16", b: "8" }), on(2, "4", { a: "4", b: "4" })])).toEqual([
          "a 16 · b 8 · 16", "a 16 · b 8 · 8", "a 4 · b 4",
        ]);
      });
    });

    describe("the figures", () => {
      test("the records' numbers come first, by the order they were first seen, and the first that counts is shown", () => {
        const compared = comparing([recorded(0, "16", 1000), recorded(1, "8", 900, { numbers: [{ name: "wait_s", value: 3 }, { name: "tokens_per_s", value: 900 }] })]);
        expect(compared.choices).toEqual([
          { name: FIGURE, label: "tokens per s (run record)" },
          { name: "record:first_token_s", label: "first token s (run record)" },
          { name: "record:wait_s", label: "wait s (run record)" },
          { name: "power", label: "Average power" },
          { name: "busy", label: "Busy" },
          { name: "hottest", label: "Hottest" },
        ]);
        expect(compared.figure).toBe(FIGURE);
        expect(comparing([recorded(0, "16", 1000)], { figure: "busy" }).figure).toBe("busy");
      });

      test("a number whose name is that of another figure is a choice of its own", () => {
        const compared = comparing([recorded(0, "16", 1000, { numbers: [{ name: "power", value: 5 }] })]);
        expect(compared.choices.slice(0, 2)).toEqual([{ name: "record:power", label: "power (run record)" }, { name: "power", label: "Average power" }]);
        expect(configurations(compared)[0].middle).toBe("5");
      });

      test("one that no run counts for is not shown first; without any it is as before", () => {
        const warm = { kind: "warm-up", numbers: [{ name: "warm_s", value: 9 }] };
        expect(comparing([recorded(0, "16", 1, warm), recorded(1, "16", 1000)]).figure).toBe(FIGURE);
        expect(comparing([recorded(0, "16", 1, warm), trial(1, tokens(1840))]).figure).toBe("tokens");
        expect(comparing([recorded(0, "16", 1, warm), trial(1)]).figure).toBe("power");
      });

      test("twelve of them are offered, and a sentence says how many more there are", () => {
        // The first twelve are seen in two runs.
        const named = (from, to) => Array.from({ length: to - from }, (_, i) => ({ name: `figure_${from + i}`, value: 1 }));
        const naming = (count, options) =>
          comparing([recorded(0, "16", 1, { numbers: named(0, 8) }), recorded(1, "8", 1, { numbers: named(4, count) })], options);
        const offered = ({ choices }) => choices.map(({ name }) => name).filter((name) => name.startsWith("record:"));
        const more = ({ sentences }) => sentences.filter((sentence) => sentence.includes("not offered here"));
        const twelve = named(0, 12).map(({ name }) => `record:${name}`);
        expect([offered(naming(12)), more(naming(12))]).toEqual([twelve, []]);
        expect([offered(naming(13)), more(naming(13))]).toEqual([twelve, ["The records name 1 more figure that is not offered here."]]);
        expect([offered(naming(15)), more(naming(15))]).toEqual([twelve, ["The records name 3 more figures that are not offered here."]]);
        expect(naming(15, { figure: "record:figure_12" }).figure).toBe("record:figure_0");
      });

      test("those of the runs that count are offered before a warm-up's", () => {
        const many = Array.from({ length: 12 }, (_, i) => ({ name: `warm_${i}`, value: 1 }));
        const { choices, figure, sentences } = comparing([recorded(0, "16", 1, { kind: "warm-up", numbers: many }), recorded(1, "16", 1000)]);
        expect(choices.slice(0, 12).map(({ name }) => name)).toEqual([
          FIGURE, "record:first_token_s", ...many.slice(0, 10).map(({ name }) => `record:${name}`),
        ]);
        expect(figure).toBe(FIGURE);
        expect(sentences).toContain("The records name 2 more figures that are not offered here.");
      });

      test("written with three digits, without a unit, their differences in percent", () => {
        const [eight, sixteen] = configurations(comparing(SERIES));
        expect([sixteen.runs, sixteen.middle, sixteen.range, sixteen.spread]).toEqual(["2", "1,010", "1,000 to 1,020", "2.0 %"]);
        expect(sixteen.against).toBe("+11.0 %, too few runs to say more");
        expect([eight.middle, eight.against]).toEqual(["910", "reference"]);
        expect(configurations(comparing(SERIES, { figure: "record:first_token_s" }))[0].middle).toBe("0.4");
      });

      test("below nothing: more is still up", () => {
        const drift = (i, value, figure) => recorded(i, value, 0, { numbers: [{ name: "drift", value: figure }] });
        const [first, second] = configurations(comparing([drift(0, "16", -1000), drift(1, "8", -500), drift(2, "8", -600)]));
        expect([first.middle, second.against]).toEqual(["−1,000", "+45.0 %, too few runs to say more"]);
        expect(second.spread).toBe("18.2 %");
      });

      test("a percent without an end is not told, against the reference and in the spread", () => {
        const TINY = 1e-307;
        const drift = (i, value, figure) => recorded(i, value, 0, { numbers: [{ name: "drift", value: figure }] });
        const [, second] = configurations(comparing([drift(0, "16", TINY), drift(1, "8", 1)]));
        expect(second.against).toBe("n/a, too few runs to say more");
        const [spread] = configurations(comparing([-100, TINY, TINY, TINY, 1].map((figure, i) => drift(i, "16", figure))));
        expect([spread.spread, spread.apart]).toEqual(["n/a", ""]);
      });
    });

    describe("which runs count", () => {
      const said = (runs, options) => configurations(comparing(runs, options)).flatMap(({ list }) => list.map((entry) => [entry.said, entry.figure]));

      test("for a record's figure no steady part is needed, but an end, a record and the number", () => {
        const none = { axis: null, value: null };
        const runs = [
          recorded(0, "16", 1000, none, { steady: null }),
          recorded(1, "16", 1000, none, { endedAtS: null, steady: null }),
          trial(2, {}, { record: null }),
          recorded(3, "16", 1000, { ...none, kind: "warm-up" }),
          recorded(4, "16", 1000, { ...none, numbers: [{ name: "first_token_s", value: 1 }] }),
        ];
        expect(said(runs, { figure: FIGURE })).toEqual([
          ["", "1,000"],
          ["not counted: still running", "1,000"],
          ["not counted: no record", "n/a"],
          ['not counted: its record says "warm-up"', "1,000"],
          ["not counted: figure not in its record", "n/a"],
        ]);
        expect(configurations(comparing(runs, { figure: FIGURE }))[0].runs).toBe("1 of 4");
      });

      test("a run that does not count by its record counts for no figure, and stays in the list", () => {
        const runs = [recorded(0, "16", 1000), recorded(1, "16", 1000, { valid: false, why: ["too short"] })];
        for (const figure of [FIGURE, "power", "busy", "hottest"]) {
          expect(said(runs, { figure }).map(([text]) => text)).toEqual(["", "not counted: its record says not valid: too short"]);
          const [{ runs: count, strip }] = configurations(comparing(runs, { figure }));
          expect([count, strip.dots.length]).toEqual(["1 of 2", 1]);
        }
        const [alone] = configurations(comparing([recorded(0, "16", 1000, { kind: "warm-up" }, { steady: null })], { figure: "power" }));
        expect(alone.against).toBe('reference; no run counts: its record says "warm-up"');
      });

      describe("of the runs of one container, which have one record", () => {
        // The i-th run, so many minutes long, of the container that let its cards go and took them again.
        const taken = (i, minutes, record = {}, more = {}) => {
          const endedAtS = BASE_S + (i * 20 + minutes) * MIN;
          return recorded(i, "16", 1000, { label: "16-01", ...record }, { id: "c:again", lastSeenS: endedAtS - 5, endedAtS, ...more });
        };
        const OTHER = "not counted: its record counts with another run of this container";
        const reasons = (runs, figure = FIGURE) => said(runs, { figure }).map(([text]) => text);

        test("the longest counts for a record's figure, of equal ones the later", () => {
          const runs = [taken(0, 13), taken(1, 15), taken(2, 14), recorded(3, "16", 1100)];
          expect(said(runs, { figure: FIGURE })).toEqual([[OTHER, "1,000"], ["", "1,000"], [OTHER, "1,000"], ["", "1,100"]]);
          const [{ runs: count, middle, strip }] = configurations(comparing(runs, { figure: FIGURE }));
          expect([count, middle, strip.dots.length]).toEqual(["2 of 4", "1,050", 2]);
          expect(reasons([taken(0, 13), taken(1, 13)])).toEqual([OTHER, ""]);
        });

        test("also of a container that is listed twice, for two folders of its own", () => {
          const second = { id: "c:again#2" };
          expect(reasons([taken(0, 13), taken(0, 13, {}, second)])).toEqual([OTHER, ""]);
          expect(reasons([taken(0, 15), taken(1, 13, {}, second)])).toEqual(["", OTHER]);
          expect(reasons([taken(0, 15), taken(1, 13, {}, { id: "c:else#2" })])).toEqual(["", ""]);
          expect(reasons([taken(0, 13), taken(0, 13, {}, second)], "power")).toEqual(["", ""]);
        });

        test("each counts for the monitor's own figures", () => {
          for (const figure of ["power", "busy", "hottest"]) expect(reasons([taken(0, 13), taken(1, 15)], figure)).toEqual(["", ""]);
          const [{ runs: count }] = configurations(comparing([taken(0, 13), taken(1, 15)], { figure: "power" }));
          expect(count).toBe("2");
        });

        test("one that has not ended does not take the place of one that has", () => {
          expect(reasons([taken(0, 13), taken(1, 15, {}, { endedAtS: null })])).toEqual(["", "not counted: still running"]);
        });

        test("a record that does not count says its own reason in each", () => {
          const why = 'not counted: its record says "warm-up"';
          expect(reasons([taken(0, 13, { kind: "warm-up" }), taken(1, 15, { kind: "warm-up" })])).toEqual([why, why]);
        });

        test("also when they are of different configurations", () => {
          const [two, one] = configurations(comparing([taken(0, 13), taken(1, 15, {}, { cards: [0] })], { figure: FIGURE }));
          expect([two.against, one.against, one.runs]).toEqual(["no run counts: its record counts with another run of this container", "reference", "1"]);
        });
      });

      test("a run without a record counts for the other figures as before", () => {
        expect(said([trial(0, {}, { record: null }), recorded(1, "16", 1000)], { figure: "power" })).toEqual([["", "1,000 W"], ["", "1,000 W"]]);
      });
    });

    test("each run has its label and its marks", () => {
      const compared = comparing([recorded(0, "16", 1000, { marks: ["one request was repeated", "short queue"] }), recorded(1, "16", 1000, { label: null })]);
      expect(compared.recorded).toBe(true);
      expect(configurations(compared)[0].list.map(({ label, said }) => [label, said])).toEqual([
        ["16-00", "marked: one request was repeated, short queue"], ["n/a", ""],
      ]);
      expect(compare([trial(0)]).recorded).toBe(false);
    });

    describe("the sentences", () => {
      const OF_RECORD = "This figure is from each run's own record, written by the harness that started the run: it is of the harness's own measuring window, not of the steady part.";
      const OF_STEADY = "Every figure is of a run's steady part";
      const NO_TOKENS = "No run here has tokens per second";
      const text = (runs, options) => comparing(runs, options).sentences.join(" ");

      test("where the figure that is shown comes from", () => {
        expect(text(SERIES)).toContain(OF_RECORD);
        expect(text(SERIES)).not.toContain(OF_STEADY);
        expect(text(SERIES, { figure: "power" })).toContain(OF_STEADY);
        expect(text(SERIES, { figure: "power" })).not.toContain(OF_RECORD);
      });

      test("that no run has tokens per second only while no record has a figure", () => {
        expect(text(SERIES, { figure: "power" })).not.toContain(NO_TOKENS);
        expect(text([recorded(0, "16", 1, { numbers: [] })])).toContain(NO_TOKENS);
      });

      test("what runs are put together by: the axis and the value of their records", () => {
        expect(comparing(SERIES).sentences.at(-1)).toBe(
          "Runs are put together by engine, model, number of cards, the settings listed here, and the axis and value of their records. Other flags and environment variables are seen only where a record names them, the engine's version and the load not at all: runs that differ only in what is not seen count as the same.",
        );
        // Without an axis a record tells nothing apart.
        expect(comparing([recorded(0, "16", 1, { axis: null, value: null })]).sentences.at(-1)).toBe(compare([trial(0)]).sentences.at(-1));
      });

      test("that not every record was read", () => {
        const INCOMPLETE = "Not every run record could be read or kept: a run may lack its own here.";
        expect(text(SERIES)).not.toContain(INCOMPLETE);
        expect(text(SERIES, { records: { ...records, incomplete: true } })).toContain(INCOMPLETE);
      });
    });

    test("without records the comparison is what it was", () => {
      const before = [trial(0, tokens(1840)), trial(1, tokens(1900), other), trial(2, null)];
      const without = before.map((one) => ({ ...one, record: null }));
      expect(compare(without, { records: null })).toEqual(compare(before));
      expect(compare(before).models.map(({ axis }) => axis)).toEqual([null]);
    });
  });

  describe("with runs known from their record alone", () => {
    const RATE = "record:tokens_per_s";
    const numbers = (rate) => [{ name: "tokens_per_s", value: rate }];
    const seen = (i, value, rate, record = {}, more = {}) =>
      trial(i, {}, { record: recordOf({ label: `${value}-0${i}`, value, numbers: numbers(rate), ...record }), ...more });
    // The i-th of the same series, which belongs to no run that the monitor recorded.
    const missed = (i, value, rate, record = {}, more = {}) => {
      const startedAtS = BASE_S + i * 20 * MIN;
      return alone(
        { id: `r:${i}`, startedAtS, endedAtS: startedAtS + 13 * MIN, ...more },
        { label: `${value}-0${i}`, value, numbers: numbers(rate), ...record },
      );
    };
    const together = (runs, recorded, options = {}) => compare(runs, { records: { readAtS: TO_S, incomplete: false }, recorded, ...options });
    const table = (compared) => compared.models.map(({ model, axis, configurations: own }) => [model, axis, own.map(({ label, runs }) => [label, runs])]);
    const MODEL = "example-org/example-model-70b";
    const SEEN = [seen(0, "16", 1000), seen(2, "8", 900)];

    test("they are compared in a table of their own per axis, behind those of the runs that were seen", () => {
      const compared = together(SEEN, [missed(1, "16", 1020), missed(3, "8", 920), missed(4, "16", 1040)]);
      expect(compared.figure).toBe(RATE);
      expect(table(compared)).toEqual([
        [MODEL, "batch-size", [["vLLM · 2 cards · 16", "1"], ["vLLM · 2 cards · 8", "1"]]],
        [null, "batch-size", [["Recorded only · 16", "2"], ["Recorded only · 8", "1"]]],
      ]);
      const sixteen = configurations(compared)[2];
      expect([sixteen.middle, sixteen.range]).toEqual(["1,030", "1,020 to 1,040"]);
      expect(sixteen.runKeys).toEqual(["r:1", "r:4"]);
      expect(sixteen.list[0]).toEqual({
        key: "r:1", label: "16-01", cards: [], started: "08:20", figure: "1,020", steady: "n/a", said: ONLY,
        text: `16-01, ${ONLY}. From 08:20 to 08:33, for 13 min.`,
      });
    });

    test("the tables of the runs that were seen are the same with and without them", () => {
      const more = [...SEEN, seen(4, "16", 1010), seen(5, "8", 910)];
      const told = (recorded) => together(more, recorded).models.filter(({ model }) => model !== null);
      expect(told([missed(-1, "16", 1, { reference: true }), missed(3, "8", 9000)])).toEqual(told([]));
    });

    test("one whose record names no container says so among the remarks", () => {
      const [{ list }] = configurations(together([], [missed(0, "16", 1000, {}, { container: null })]));
      expect(list[0].said).toBe(`${ONLY}; its record names no container, so the same run may also be listed as seen`);
      expect(list[0].text).toContain(NO_CONTAINER);
    });

    describe("the reference", () => {
      const reference = (runs, recorded) => configurations(together(runs, recorded)).filter(({ isReference }) => isReference).map(({ label }) => label);
      const said = { reference: true };

      test("each kind of table has one of its own: the oldest, or the one its records name", () => {
        const runs = [seen(1, "16", 1000), seen(2, "8", 900)];
        const older = [missed(3, "64", 1200), missed(0, "32", 1100)];
        expect(reference(runs, older)).toEqual(["vLLM · 2 cards · 16", "Recorded only · 32"]);
        expect(table(together(runs, older))[1][2].map(([label]) => label)).toEqual(["Recorded only · 32", "Recorded only · 64"]);
        expect(reference(runs, [missed(0, "32", 1100), missed(3, "8", 890, said)])).toEqual(["vLLM · 2 cards · 16", "Recorded only · 8"]);
        expect(reference([runs[0], seen(2, "8", 900, said)], [missed(0, "8", 890)])).toEqual(["vLLM · 2 cards · 8", "Recorded only · 8"]);
      });
    });

    test("one line says how many of the compared runs they are", () => {
      const line = (runs, recorded, options) => together(runs, recorded, options).sentences.filter((text) => /record only|records only/.test(text));
      expect(line(SEEN, [missed(1, "16", 1020)])).toEqual([
        "1 of 3 compared runs is known from its record only: its engine, model and settings are not known, so it is compared in a table of its own, by its axis and value.",
      ]);
      expect(line(SEEN, [missed(1, "16", 1020), missed(3, "8", 920, { kind: "warm-up" })])).toEqual([
        "2 of 4 compared runs are known from their records only: their engine, model and settings are not known, so they are compared in tables of their own, by their axis and value.",
      ]);
      expect(line(SEEN, [])).toEqual([]);
    });

    test("the Monitor's own figures never take them, and say so", () => {
      const recorded = [missed(1, "16", 1020), missed(3, "32", 1100)];
      const own = together(SEEN, recorded, { figure: "power" });
      const before = together(SEEN, [], { figure: "power" });
      expect(own.models).toEqual(before.models);
      expect(own.line).toBe(before.line);
      expect(own.sentences).toContain("2 runs known from their records only are not compared by this figure: the Monitor has none of them.");
      expect(own.choices).toEqual(before.choices);
    });

    test("its row names no engine, and stands against the others of its kind", () => {
      const [, , first, second] = configurations(together(SEEN, [missed(1, "16", 1000), missed(3, "32", 1100)]));
      expect(second).toMatchObject({ title: "Recorded only · engine, model and settings not known · batch-size 32", settings: [] });
      expect([first.against, second.against]).toEqual(["reference", "+10.0 %, too few runs to say more"]);
    });

    test("another axis is another table, also where no run of it was seen", () => {
      expect(table(together(SEEN, [missed(1, "16", 1020), missed(3, "2", 700, { axis: "queue-depth" })])).slice(1)).toEqual([
        [null, "batch-size", [["Recorded only · 16", "1"]]], [null, "queue-depth", [["Recorded only · 2", "1"]]],
      ]);
    });

    test("their tables say when not all of them were answered, and no other table does", () => {
      const CUT = "Not every run known from its record only is shown: choose a shorter range.";
      const notes = (options) => together(SEEN, [missed(1, "16", 1020)], options).models.map(({ note }) => note);
      expect(notes({ recordedTruncated: true })).toEqual(["", CUT]);
      expect([notes({ recordedTruncated: false }), notes({ recordedTruncated: true, figure: "power" })]).toEqual([["", ""], [""]]);
    });

    test("why one of them is in no table", () => {
      const recorded = [
        missed(1, null, 1000, { axis: null }), missed(3, "16", 1020), missed(4, "64", 1, { final: false }, { endedAtS: null }),
      ];
      expect(together(SEEN, recorded).leftOut).toEqual([
        { key: "r:1", why: "its record names no axis" },
        { key: "r:4", why: "its record is not finished" },
      ]);
      const NO_FIGURE = "the Monitor has no such figure of a run known from its record only";
      expect(together(SEEN, recorded, { figure: "power" }).leftOut).toEqual([
        { key: "r:1", why: "its record names no axis" }, { key: "r:3", why: NO_FIGURE }, { key: "r:4", why: NO_FIGURE },
      ]);
    });

    test("a series that the Monitor missed as a whole is compared by its records, without the Monitor's figures", () => {
      const compared = together([], [missed(0, "16", 1000), missed(1, "8", 900, { reference: true }), missed(2, "16", 1020)]);
      expect(table(compared)).toEqual([[null, "batch-size", [["Recorded only · 8", "1"], ["Recorded only · 16", "2"]]]]);
      expect(compared.choices).toEqual([{ name: RATE, label: "tokens per s (run record)" }]);
      expect(compared.line).toBe("Compare configurations (2)");
      expect(configurations(compared)[0].isReference).toBe(true);
      // A figure chosen earlier that these runs do not have gives way.
      expect(together([], [missed(0, "16", 1000)], { figure: "busy" }).figure).toBe(RATE);
      // None of them counts: still a figure of theirs.
      expect(together([], [missed(0, "16", 1000, { kind: "warm-up" })]).figure).toBe(RATE);
    });

    test("one that does not count says why, and one that is not finished is only listed", () => {
      const [, sixteen] = configurations(together([seen(0, "16", 1000)], [
        missed(1, "16", 1, { valid: false, why: ["too short"] }),
        missed(2, "16", 1, { final: false }, { endedAtS: null }),
        missed(3, "16", 1040, {}, { endedAtS: null }),
      ]));
      expect([sixteen.runs, sixteen.middle]).toEqual(["1 of 2", "1,040"]);
      expect(sixteen.list.map(({ said }) => said)).toEqual([
        `${ONLY}; not counted: its record says not valid: too short`, `${ONLY}; not counted: its record is not finished`, ONLY,
      ]);
      expect(together([], [missed(2, "16", 1, { final: false }, { endedAtS: null })])).toBeNull();
    });

    test("a record without an axis stands in the list of runs only", () => {
      const none = missed(1, null, 1000, { axis: null });
      expect(together([], [none])).toBeNull();
      const compared = together(SEEN, [none]);
      expect(compared.models).toEqual(together(SEEN, []).models);
      expect(compared.sentences).toContain("1 run known from its record only was left out: its record names no axis.");
    });

    test("runs that the Monitor saw keep their own figure at first", () => {
      const compared = together([trial(0), trial(1)], [missed(2, "16", 1000)]);
      expect(compared.figure).toBe("power");
      expect(compared.choices[0].name).toBe(RATE);
      // Where none of those counts, the records' comes first.
      expect(together([trial(0, null)], [missed(2, "16", 1000)]).figure).toBe(RATE);
    });

    test("a server without the field: as before", () => {
      expect(together(SEEN, undefined)).toEqual(together(SEEN, []));
    });
  });

  test("the runs of a configuration, the oldest first, as the band knows them", () => {
    const [{ list, runKeys }] = configurations(compare([trial(2), trial(0), trial(1, {}, { cards: [2, 3] })]));
    expect(runKeys).toEqual([0, 1, 2].map((i) => `c:${i}@${BASE_S + i * 20 * MIN}`));
    expect(list.map(({ key }) => key)).toEqual(runKeys);
    expect(list[1].cards.map(({ label }) => label)).toEqual(["GPU 2", "GPU 3"]);
    expect(list[1].started).toBe("08:20");
    expect(list[0].text).toStartWith("vLLM · example-org/example-model-70b on GPU 0 and GPU 1. From 08:00 to 08:13, for 13 min.");
  });

  test("the steady part names the day where the range needs it, once", () => {
    const [{ list }] = configurations(compare([trial(0)], { range: { ...DAY, rangeS: 7 * 86_400 } }));
    expect(list[0].steady).toBe("9 of 13 min, 22 Dec, 08:03 to 08:12");
  });
});
