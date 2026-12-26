import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { mkdtempSync, readdirSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { HostConcern, HostRun, HostRunSteady, HostRunUsage, HostSeriesInfo } from "./host-monitor-types";
import type { HostReadRow } from "./host-monitor-reads";
import { HOST_MONITOR_FILE, createHostMonitorStore, type HostMonitorStore } from "./host-monitor-store";

// A full hour, so that minute, quarter and merged steps all start here.
const T0 = 1_800_000_000_000;
const HOUR = 3_600_000;
const DAY = 24 * HOUR;

const info = (key: string): HostSeriesInfo => ({
  key,
  kind: "percent",
  top: 100,
  limit: null,
});

let dir: string;
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "host-monitor-"));
});
afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
});

function memoryStore() {
  let now = T0;
  const store = createHostMonitorStore({ dir: null, intervalMs: 5_000, now: () => now });
  return {
    store,
    at: (ms: number) => {
      now = ms;
    },
  };
}

describe("the raw hour", () => {
  test("a full hour has a value in every step, without min and max", () => {
    const { store, at } = memoryStore();
    for (let i = 0; i <= 720; i++) store.record(T0 + i * 5_000, { a: i % 100 });
    at(T0 + HOUR);
    const history = store.query(["a"], 3600, info);
    expect(history.stepS).toBe(6);
    expect(history.t).toHaveLength(600);
    expect(history.t.at(-1)).toBe((T0 + HOUR) / 1000);
    expect(history.t[1]! - history.t[0]!).toBe(6);
    const [a] = history.series;
    expect(a!.avg.at(-1)).toBe(20);
    expect(a!.avg.every((value) => value !== null)).toBe(true);
    expect(a!.min).toBeUndefined();
    expect(a!.max).toBeUndefined();
    expect(a).toMatchObject(info("a"));
  });

  test("of two samples in one step the later one is shown", () => {
    const { store, at } = memoryStore();
    for (let i = 0; i <= 60; i++) store.record(T0 + i * 5_000, { a: i });
    at(T0 + 300_000);
    const history = store.query(["a"], 60, info);
    expect(history.stepS).toBe(6);
    // The step at 270 s holds the samples 54 (270 s) and 55 (275 s).
    expect(history.series[0]!.avg).toEqual([50, 51, 52, 53, 55, 56, 57, 58, 59, 60]);
  });

  test("a long pause does not stretch the step", () => {
    const { store, at } = memoryStore();
    store.record(T0, { a: 1 });
    store.record(T0 + 600_000, { a: 2 });
    at(T0 + 600_000);
    const history = store.query(["a"], 900, info);
    expect(history.stepS).toBe(6);
    expect(history.series[0]!.avg.filter((value) => value !== null)).toEqual([1, 2]);
  });

  test("a reader a little slower than its interval leaves no step empty", () => {
    const { store, at } = memoryStore();
    // The interval is 5 s, and one query takes 80 ms.
    const count = Math.floor(600_000 / 5_080);
    for (let i = 0; i <= count; i++) store.record(T0 + i * 5_080, { a: i });
    at(T0 + count * 5_080);
    const { stepS, series } = store.query(["a"], 590, info);
    expect(stepS).toBe(6);
    expect(series[0]!.avg.length).toBeGreaterThan(95);
    expect(series[0]!.avg).not.toContain(null);
  });

  test.each([
    [1_000, 1.2],
    [2_500, 3],
    [5_000, 6],
    [60_000, 61],
  ])("with a sample every %p ms the step is %p s", (intervalMs, stepS) => {
    const now = T0 + 20 * intervalMs;
    const store = createHostMonitorStore({ dir: null, intervalMs, now: () => now });
    for (let i = 0; i <= 20; i++) store.record(T0 + i * intervalMs, { a: 1 });
    const history = store.query(["a"], Math.max(60, (15 * intervalMs) / 1000), info);
    expect(history.stepS).toBe(stepS);
    expect(history.t[1]! - history.t[0]!).toBeCloseTo(stepS, 5);
    expect(history.series[0]!.avg.slice(-12)).toEqual(Array(12).fill(1));
  });

  test("a step that a long range makes wider shows the mean of its samples", () => {
    const store = createHostMonitorStore({ dir: null, intervalMs: 1_000, now: () => T0 + 4_000 });
    for (let i = 0; i <= 4; i++) store.record(T0 + i * 1_000, { a: i });
    const history = store.query(["a"], 3600, info);
    expect(history.stepS).toBe(5);
    expect(history.series[0]!.avg.at(-1)).toBe(2);
  });

  test("the step follows the configured interval", () => {
    const store = createHostMonitorStore({ dir: null, intervalMs: 20_000, now: () => T0 + 60_000 });
    for (let i = 0; i <= 3; i++) store.record(T0 + i * 20_000, { a: i });
    const history = store.query(["a"], 84, info);
    expect(history.stepS).toBe(21);
    expect(history.series[0]!.avg).toEqual([0, 1, 2, 3]);
  });

  test("a sample that came a little early fills the empty step after it, and only that one", () => {
    const { store, at } = memoryStore();
    // Two samples in the step at 12 s, none in the steps at 18 and 24 s.
    [0, 6_000, 12_000, 17_900, 31_000].forEach((ms, i) => store.record(T0 + ms, { a: i }));
    at(T0 + 31_000);
    expect(store.query(["a"], 60, info).series[0]!.avg.slice(-6)).toEqual([0, 1, 2, 3, null, 4]);
  });

  test("a sample that is a step's only one is not shown a second time", () => {
    const { store, at } = memoryStore();
    [0, 6_000, 17_900, 31_000].forEach((ms, i) => store.record(T0 + ms, { a: i }));
    at(T0 + 31_000);
    expect(store.query(["a"], 60, info).series[0]!.avg.slice(-6)).toEqual([0, 1, 2, null, null, 3]);
  });

  test("a gap stays a gap, and null is not zero", () => {
    const { store, at } = memoryStore();
    for (let i = 0; i <= 60; i++) {
      const paused = i > 20 && i < 40;
      store.record(T0 + i * 5_000, { a: paused ? null : 0, b: 1 });
    }
    at(T0 + 300_000);
    const [a, b] = store.query(["a", "b"], 300, info).series;
    expect(a!.avg.filter((value) => value === null).length).toBe(16);
    expect(a!.avg.at(-1)).toBe(0);
    expect(b!.avg).not.toContain(null);
  });

  test("a figure that is not a number is treated as not reported", () => {
    const { store, at } = memoryStore();
    store.record(T0, { a: Number.NaN, b: Number.POSITIVE_INFINITY });
    at(T0);
    expect(store.seriesCount()).toBe(0);
  });
});

describe("a series with a rarer rhythm than the samples", () => {
  /** "rare" comes every 15 seconds, everything else every 5. */
  function rareStore() {
    let now = T0;
    const store = createHostMonitorStore({
      dir: null,
      intervalMs: 5_000,
      now: () => now,
      everyMsOf: (key) => (key === "rare" ? 15_000 : 5_000),
    });
    return {
      store,
      at: (ms: number) => {
        now = ms;
      },
    };
  }

  test("is a line without holes, and a gap in it stays a gap", () => {
    const { store, at } = rareStore();
    // A reader comes a little later than its interval says.
    for (let ms = 0; ms <= 10 * 15_700; ms += 15_700) store.record(T0 + ms, { rare: ms });
    at(T0 + 10 * 15_700);
    const line = () => store.query(["rare"], 120, info).series[0]!.avg;
    expect(line()).toHaveLength(20);
    expect(line()).not.toContain(null);
    expect(line().at(-1)).toBe(10 * 15_700);
    // Then nothing: its last figure stands for one interval of its own.
    at(T0 + 10 * 15_700 + 60_000);
    const after = line();
    const last = after.lastIndexOf(10 * 15_700);
    expect(after.slice(last + 1).length).toBeGreaterThanOrEqual(6);
    expect(new Set(after.slice(last + 1))).toEqual(new Set([null]));
    expect(after.filter((value) => value === 10 * 15_700).length).toBeLessThanOrEqual(3);
  });

  test("covers its own interval with every sample", () => {
    const { store, at } = rareStore();
    for (let ms = 0; ms < 120_000; ms += 5_000) {
      store.record(T0 + ms, { often: 1, rare: ms % 15_000 === 0 ? 7 : null });
    }
    at(T0 + 120_000);
    const figures = store.figuresIn(["often", "rare"], T0 / 1000, T0 / 1000 + 120);
    expect(figures.get("often")!.coveredS).toBe(120);
    expect(figures.get("rare")).toEqual({ avg: 7, max: 7, coveredS: 120 });
  });
});

describe("a series with one figure a minute", () => {
  test("an hour of it is answered from the samples, and begins with its line", () => {
    let now = T0;
    const store = createHostMonitorStore({
      dir: null,
      intervalMs: 5_000,
      now: () => now,
      everyMsOf: (key, every) => (key === "rare" ? 60_000 : every),
    });
    for (let ms = 0; ms < 3 * 3_600_000; ms += 5_000) {
      now = T0 + ms;
      store.record(now, { often: 1, rare: ms % 60_000 === 0 ? 7 : null });
      if (ms <= 2 * 3_600_000) continue;
      // Asked for alone, as in a request that has only such keys.
      const { stepS, series } = store.query(["rare"], 3_600, info);
      expect([ms, stepS]).toEqual([ms, 6]);
      expect(series[0]!.avg).not.toContain(null);
    }
    store.close();
  });
});

describe("a series rarer than the minutes", () => {
  test("its figure stands until the next one in the minutes too, and no longer", () => {
    let now = T0;
    const store = createHostMonitorStore({
      dir: null,
      intervalMs: 60_000,
      now: () => now,
      everyMsOf: (key, every) => (key === "rare" ? 3 * every : every),
    });
    for (let minute = 0; minute < 180; minute++) {
      now = T0 + minute * 60_000;
      // The reading of minute 120 failed, and from minute 150 on there is none.
      const read = minute % 3 === 0 && minute < 150 && minute !== 120;
      store.record(now, { often: minute, rare: read ? minute : null });
    }
    const { stepS, t, series } = store.query(["rare", "often"], 2 * 3_600, info);
    expect(stepS).toBe(60);
    const minuteOf = (at: number) => (at - T0 / 1000) / 60;
    // A figure stands for the two minutes before the next reading, and never in that one's own.
    const planned = t.map((at) => Math.floor(minuteOf(at) / 3) * 3);
    const expected = planned.map((minute) => (minute < 150 && minute !== 120 ? minute : null));
    expect(series[0]!.avg).toEqual(expected);
    expect([series[0]!.min, series[0]!.max]).toEqual([expected, expected]);
    expect(series[1]!.avg).toEqual(t.map(minuteOf));
    store.close();
  });

  test("with an interval that is no whole number of minutes there is no hole either", () => {
    let now = T0;
    const store = createHostMonitorStore({ dir: null, intervalMs: 90_000, now: () => now });
    for (let at = 0; at < 120; at++) {
      now = T0 + at * 90_000;
      store.record(now, { rare: at });
    }
    const { stepS, series } = store.query(["rare"], 2 * 3_600, info);
    expect(stepS).toBe(60);
    // The figure of the first minute came before the range.
    expect(series[0]!.avg.slice(1)).not.toContain(null);
    store.close();
  });
});

describe("the rows of another interval in the minutes", () => {
  const MINUTE = 60_000;
  /**
   * An hour with one interval and an hour with another; the figure is the minute.
   * lateMs: so long after the full minute the second one begins, and so do its samples.
   */
  function twoHours(first: number, second: number, recorded: (minute: number) => boolean, lateMs = 0) {
    let now = T0;
    const open = (intervalMs: number) =>
      createHostMonitorStore({ dir, intervalMs, now: () => now, everyMsOf: (_key, every) => 3 * every });
    let store = open(first);
    for (let minute = 0; minute < 120; minute++) {
      now = T0 + minute * MINUTE + (minute < 60 ? 0 : lateMs);
      if (minute === 60) {
        store.close();
        store = open(second);
      }
      if (recorded(minute)) store.record(now, { rare: minute });
    }
    const { t, series } = store.query(["rare"], 2 * 3_600, info);
    store.close();
    expect(t[0]).toBe(T0 / 1000);
    return series[0]!.avg;
  }
  const minutes = Array.from({ length: 120 }, (_, minute) => minute);

  test("rows from when the figure came every three minutes are a line after the interval was made shorter", () => {
    const drawn = twoHours(60_000, 5_000, (minute) => minute >= 60 || minute % 3 === 0);
    expect(drawn).toEqual(minutes.map((minute) => (minute < 60 ? minute - (minute % 3) : minute)));
  });

  test("rows from when it came every 15 seconds are not carried on after the interval was made longer", () => {
    const drawn = twoHours(5_000, 60_000, (minute) => (minute < 60 ? minute <= 57 : minute % 3 === 0));
    expect(drawn).toEqual(minutes.map((minute) => (minute < 60 ? (minute <= 57 ? minute : null) : minute - (minute % 3))));
  });

  test("nor is there a hole after it was made longer in the middle of a minute", () => {
    const drawn = twoHours(5_000, 60_000, (minute) => (minute < 60 ? minute <= 57 : minute % 3 === 0), 20_000);
    expect(drawn.slice(57)).toEqual([57, null, null, ...minutes.slice(60).map((minute) => minute - (minute % 3))]);
  });
});

describe("a figure and a stop behind it", () => {
  const S0 = T0 / 1000;
  const MINUTE = 60_000;

  describe("in the raw hour", () => {
    /** Ten steps of six seconds, the first six seconds after the figure 7; others: what came later, and when. */
    function steps(stops: number[] | undefined, others: Array<[number, number]> = []) {
      const store = createHostMonitorStore({
        dir: null,
        intervalMs: 5_000,
        now: () => T0 + MINUTE,
        everyMsOf: (key, every) => (key === "rare" ? MINUTE : every),
        ...(stops && { stopsMs: () => stops.map((ms) => T0 + ms) }),
      });
      for (const [ms, rare] of [[0, 7], ...others] as Array<[number, number]>) store.record(T0 + ms, { rare });
      const { stepS, t, series } = store.query(["rare"], 60, info);
      store.close();
      expect([stepS, t[0], t.at(-1)]).toEqual([6, S0 + 6, S0 + 60]);
      return series[0]!.avg;
    }
    const sevens = (count: number) => Array.from({ length: 10 }, (_, step) => (step < count ? 7 : null));

    test("without a stop it stands until the next one is due, as without the option", () => {
      expect(steps(undefined)).toEqual(sevens(10));
      expect(steps([])).toEqual(sevens(10));
    });

    test.each([
      ["just before the figure", -1, 10],
      ["at its moment", 0, 0],
      ["just before the beginning of a step", 23_999, 3],
      ["at the beginning of a step", 24_000, 3],
      ["just behind the beginning of a step", 24_001, 4],
      ["behind them all", 60_001, 10],
    ])("a stop %s", (_name, stopMs, count) => {
      expect(steps([stopMs])).toEqual(sevens(count));
      // An older one and one that lies ahead change nothing.
      expect(steps([-HOUR, stopMs, HOUR])).toEqual(sevens(count));
    });

    test("a figure that came after the stop stands again, and is shown in its own step", () => {
      expect(steps([20_000], [[36_000, 9]])).toEqual([7, 7, 7, null, null, 9, 9, 9, 9, 9]);
      expect(steps([20_000, 50_000], [[36_000, 9]])).toEqual([7, 7, 7, null, null, 9, 9, 9, null, null]);
    });
  });

  describe("in the rows of minutes", () => {
    /** Three minutes of a figure that comes every three: 10 and 30 in the first one. */
    function rows(stops: number[], others: Array<[number, number]> = []) {
      const store = createHostMonitorStore({
        dir: null,
        intervalMs: MINUTE,
        now: () => T0 + 3 * MINUTE,
        everyMsOf: (_key, every) => 3 * every,
        stopsMs: () => stops.map((ms) => T0 + ms),
      });
      for (const [ms, rare] of [[0, 10], [20_000, 30], ...others] as Array<[number, number]>) store.record(T0 + ms, { rare });
      const span = store.span(["rare"], S0, S0 + 180, info).series[0]!;
      const range = store.query(["rare"], 7_200, info).series[0]!;
      store.close();
      // A range has the same three steps, and the minute that goes on behind them.
      for (const column of ["min", "avg", "max"] as const) expect(range[column]!.slice(-4, -1)).toEqual(span[column]!);
      return [span.min, span.avg, span.max];
    }

    test.each([
      ["before the row", -1, 3],
      ["at the beginning of the row", 0, 1],
      ["inside the row", 30_000, 1],
      ["at the beginning of the next step", 60_000, 1],
      ["just behind it", 60_001, 2],
      ["inside the last step", 150_000, 3],
    ])("a stop %s: the lowest, the mean and the highest end alike", (_name, stopMs, count) => {
      const column = (value: number) => [0, 1, 2].map((step) => (step < count ? value : null));
      expect(rows([stopMs])).toEqual([column(10), column(20), column(30)]);
    });

    test("a figure of a later row stands again", () => {
      expect(rows([30_000], [[MINUTE, 50]])).toEqual([[10, 50, 50], [20, 50, 50], [30, 50, 50]]);
    });

    test("in a step of several rows the newest row counts, not the beginning of the step", () => {
      const drawn = (stopMs: number) => {
        const store = createHostMonitorStore({
          dir: null,
          intervalMs: 10 * MINUTE,
          now: () => T0 + 15 * MINUTE,
          stopsMs: () => [T0 + stopMs],
        });
        store.record(T0 + 3 * MINUTE, { rare: 5 });
        const { stepS, series } = store.query(["rare"], 2 * 86_400, info);
        store.close();
        expect(stepS).toBe(240);
        return series[0]!.avg.slice(-4);
      };
      expect(drawn(MINUTE)).toEqual([5, 5, 5, null]);
      expect(drawn(3 * MINUTE + 30_000)).toEqual([5, null, null, null]);
    });
  });

  test("a stretch without rows is null in every step, also in steps of several rows, whether there was a stop or not", () => {
    for (const stops of [[], [T0 + 4 * MINUTE]]) {
      const store = createHostMonitorStore({ dir: null, intervalMs: 5_000, now: () => T0 + 16 * MINUTE - 1, stopsMs: () => stops });
      for (let ms = 0; ms < 16 * MINUTE; ms += 5_000) {
        if (ms < 4 * MINUTE || ms >= 12 * MINUTE) store.record(T0 + ms, { a: ms < 4 * MINUTE ? 1 : 2 });
      }
      const merged = store.query(["a"], 2 * 86_400, info);
      expect(merged.stepS).toBe(240);
      const minutes = store.span(["a"], S0, S0 + 960, info);
      expect(minutes.stepS).toBe(60);
      for (const column of ["min", "avg", "max"] as const) {
        expect(merged.series[0]![column]!.slice(-4)).toEqual([1, null, null, 2]);
        expect(minutes.series[0]![column]).toEqual(Array.from({ length: 16 }, (_, minute) => (minute < 4 ? 1 : minute < 12 ? null : 2)));
      }
      store.close();
    }
  });
});

describe("how full a filesystem was, minute by minute", () => {
  test("a different figure in every minute, and one minute without", () => {
    let now = T0;
    const store = createHostMonitorStore({
      dir,
      intervalMs: 5_000,
      now: () => now,
      everyMsOf: (_key, every) => Math.max(60_000, every),
    });
    const KEY = "host.vol.data.fill";
    const MISSING = 7;
    // Fifteen figures in sixteen minutes: 60.25, 61.25, ... with the minute in each.
    const minutes = Array.from({ length: 16 }, (_, minute) => minute).filter((minute) => minute !== MISSING);
    const fillOf = (minute: number) => 60.25 + minute;
    for (const minute of minutes) {
      now = T0 + minute * 60_000;
      store.record(now, { [KEY]: fillOf(minute) });
    }

    const { t, stepS, series } = store.query([KEY], 900, info);
    expect(stepS).toBe(6);
    // Every figure stands until the next one; the seventh minute's is missing, so
    // the sixth one's ends a minute after it was read.
    const expected = t.map((at) => {
      const secondsIn = at - T0 / 1000;
      const minute = Math.floor(secondsIn / 60);
      if (minute === MISSING) return secondsIn === MISSING * 60 ? fillOf(MISSING - 1) : null;
      return fillOf(minute);
    });
    // The range begins one step after the first figure.
    expect(t[0]).toBe(T0 / 1000 + 6);
    expect(series[0]!.avg).toEqual(expected);
    expect(expected.filter((value) => value === null)).toHaveLength(9);
    store.close();

    const db = new Database(join(dir, HOST_MONITOR_FILE), { readonly: true });
    const rows = (table: string) =>
      db.query(`SELECT bucket, min, avg, max, count FROM ${table} ORDER BY bucket`).all();
    expect(rows("minutes")).toEqual(
      minutes.map((minute) => {
        const fill = fillOf(minute);
        return { bucket: T0 / 1000 + minute * 60, min: fill, avg: fill, max: fill, count: 1 };
      }),
    );
    // Fourteen figures in the first quarter: (0 + ... + 14 - 7) / 14 is 7.
    expect(rows("quarters")).toEqual([
      { bucket: T0 / 1000, min: 60.25, avg: 67.25, max: 74.25, count: 14 },
      { bucket: T0 / 1000 + 900, min: 75.25, avg: 75.25, max: 75.25, count: 1 },
    ]);
    db.close();
  });
});

describe("minutes and quarters", () => {
  test("a minute holds the lowest, the mean and the highest of its samples", () => {
    const { store, at } = memoryStore();
    [10, 20, 60].forEach((value, i) => store.record(T0 + i * 20_000, { a: value }));
    store.record(T0 + 60_000, { a: 5 });
    at(T0 + 60_000);
    const history = store.query(["a"], 7200, info);
    expect(history.stepS).toBe(60);
    expect(history.t).toHaveLength(120);
    expect(history.t.at(-1)).toBe(T0 / 1000 + 60);
    const [a] = history.series;
    expect([a!.min!.at(-2), a!.avg.at(-2), a!.max!.at(-2)]).toEqual([10, 30, 60]);
    expect([a!.min!.at(-1), a!.avg.at(-1), a!.max!.at(-1)]).toEqual([5, 5, 5]);
    expect([a!.min!.at(-3), a!.avg.at(-3), a!.max!.at(-3)]).toEqual([null, null, null]);
  });

  test("two days are merged to at most 720 steps, the mean weighted by samples", () => {
    const { store, at } = memoryStore();
    // Minute one: three samples of 10. Minute two: one sample of 50.
    for (let i = 0; i < 3; i++) store.record(T0 + i * 20_000, { a: 10 });
    store.record(T0 + 60_000, { a: 50 });
    at(T0 + 239_000);
    const history = store.query(["a"], 2 * 86_400, info);
    expect(history.stepS).toBe(240);
    expect(history.t).toHaveLength(720);
    const [a] = history.series;
    expect([a!.min!.at(-1), a!.avg.at(-1), a!.max!.at(-1)]).toEqual([10, 20, 50]);
  });

  test("more than two days come from the quarters", () => {
    const { store, at } = memoryStore();
    store.record(T0, { a: 10 });
    store.record(T0 + 14 * 60_000, { a: 20 });
    store.record(T0 + 15 * 60_000, { a: 90 });
    at(T0 + 20 * 60_000);
    const week = store.query(["a"], 7 * 86_400, info);
    expect(week.stepS).toBe(900);
    expect(week.t).toHaveLength(672);
    expect(week.series[0]!.avg.slice(-2)).toEqual([15, 90]);
    const month = store.query(["a"], 30 * 86_400, info);
    expect(month.stepS).toBe(3600);
    expect(month.t).toHaveLength(720);
    expect(month.series[0]!.max!.at(-1)).toBe(90);
  });

  test("every column of an answer has one entry per step, for any range", () => {
    const { store, at } = memoryStore();
    store.record(T0, { a: 1 });
    at(T0 + 1_234);
    for (const rangeS of [60, 61, 3599, 3600, 3601, 50_000, 172_800, 172_801, 2_592_000]) {
      const history = store.query(["a", "unknown"], rangeS, info);
      expect(history.t.length).toBeGreaterThan(0);
      expect(history.t.length).toBeLessThanOrEqual(720);
      for (const series of history.series) {
        expect(series.avg).toHaveLength(history.t.length);
        if (series.min) expect(series.min).toHaveLength(history.t.length);
        if (series.max) expect(series.max).toHaveLength(history.t.length);
      }
      expect(history.series[0]!.avg).toContain(1);
      expect(history.series[1]!.avg.every((value) => value === null)).toBe(true);
    }
    // Asking for an unknown series does not create it.
    expect(store.seriesCount()).toBe(1);
  });
});

describe("the figures of a stretch", () => {
  const S0 = T0 / 1000;
  const MINUTE = 60_000;
  /** A sample every 5 seconds from one moment until before another. */
  const fill = (
    store: ReturnType<typeof createHostMonitorStore>,
    fromMs: number,
    toMs: number,
    value: number,
  ) => {
    for (let ms = fromMs; ms < toMs; ms += 5_000) store.record(T0 + ms, { a: value });
  };

  test("the mean weighs every minute by its samples; a series without a row is absent", () => {
    const { store, at } = memoryStore();
    fill(store, 0, MINUTE, 10);
    fill(store, MINUTE, 1.5 * MINUTE, 40);
    store.record(T0 + 3 * MINUTE, { late: 1 });
    at(T0 + 2 * MINUTE);
    const figures = store.figuresIn(["a", "late", "unknown"], S0, S0 + 120);
    expect([...figures]).toEqual([["a", { avg: 20, max: 40, coveredS: 90 }]]);
    expect(store.seriesCount()).toBe(2);
  });

  test("of a minute at an edge only the part inside the stretch counts", () => {
    const { store, at } = memoryStore();
    fill(store, 0, MINUTE, 10);
    fill(store, MINUTE, 2 * MINUTE, 40);
    fill(store, 2 * MINUTE, 3 * MINUTE, 1_000);
    at(T0 + 3 * MINUTE);
    const figures = (fromS: number, toS: number) =>
      store.figuresIn(["a"], S0 + fromS, S0 + toS).get("a");
    expect(figures(30, 90)).toEqual({ avg: 25, max: 40, coveredS: 60 });
    expect(figures(45, 120)).toEqual({ avg: 34, max: 40, coveredS: 75 });
    // A few seconds have the figures of their minute.
    expect(figures(70, 85)).toEqual({ avg: 40, max: 40, coveredS: 15 });
    expect(figures(0, 60)).toEqual({ avg: 10, max: 10, coveredS: 60 });
    expect(figures(60, 60)).toBeUndefined();
    expect(figures(120, 60)).toBeUndefined();
  });

  test("a gap is not covered", () => {
    const { store, at } = memoryStore();
    fill(store, 0, MINUTE, 10);
    fill(store, 5 * MINUTE, 6 * MINUTE, 30);
    at(T0 + 6 * MINUTE);
    expect(store.figuresIn(["a"], S0, S0 + 360).get("a")).toEqual({
      avg: 20,
      max: 30,
      coveredS: 120,
    });
    expect(store.figuresIn(["a"], S0 + 60, S0 + 300).size).toBe(0);
  });

  test("the minute that is still running is in it", () => {
    const { store, at } = memoryStore();
    fill(store, 0, 20_000, 10);
    at(T0 + 20_000);
    expect(store.figuresIn(["a"], S0, S0 + 20).get("a")).toEqual({ avg: 10, max: 10, coveredS: 20 });
  });

  test("the minute that is still running covers no more than the time that has passed in it", () => {
    // The first figure comes a minute into the stretch, with a sample every minute.
    let now = T0 + 61_000;
    const store = createHostMonitorStore({ dir: null, intervalMs: MINUTE, now: () => now });
    store.record(T0 + MINUTE, { a: 360 });
    expect(store.figuresIn(["a"], S0, S0 + 61).get("a")).toEqual({ avg: 360, max: 360, coveredS: 1 });
    // The same row once its minute is over: the sample stands for all of it.
    now = T0 + 2 * MINUTE;
    expect(store.figuresIn(["a"], S0, S0 + 120).get("a")).toEqual({ avg: 360, max: 360, coveredS: 60 });
    // With the usual interval the running minute is short of nothing.
    const usual = memoryStore();
    fill(usual.store, 0, 62_000, 10);
    usual.at(T0 + 62_000);
    expect(usual.store.figuresIn(["a"], S0 + 30, S0 + 62).get("a")).toEqual({
      avg: 10,
      max: 10,
      coveredS: 32,
    });
  });

  test("told until when it was sampled, the running minute is measured by that and not by now", () => {
    const { store, at } = memoryStore();
    // Samples at 4 and 9 seconds; the next one is due at 14.
    for (const ms of [4_000, 9_000]) store.record(T0 + ms, { a: 10 });
    at(T0 + 13_000);
    const covered = (toS: number, untilS?: number) => store.figuresIn(["a"], S0, S0 + toS, untilS).get("a")!.coveredS;
    expect(covered(9, S0 + 9)).toBe(9);
    expect(covered(13)).toBe(10);
  });

  test("what the minutes no longer reach comes from the quarters, and nothing counts twice", () => {
    const { store, at } = memoryStore();
    fill(store, 0, 15 * MINUTE, 10);
    fill(store, 15 * MINUTE, 30 * MINUTE, 50);
    fill(store, 30 * MINUTE, 45 * MINUTE, 90);
    const whole = { avg: 50, max: 90, coveredS: 2_700 };
    const figures = () => {
      const { avg, ...rest } = store.figuresIn(["a"], S0, S0 + 2_700).get("a")!;
      return { avg: Math.round(avg * 1e6) / 1e6, ...rest };
    };
    const expected = { ...whole, avg: Math.round(whole.avg * 1e6) / 1e6 };
    at(T0 + 45 * MINUTE);
    expect(figures()).toEqual(expected);
    // Ten minutes, and then all of them, are older than 48 hours: before and after they went.
    for (const age of [10 * MINUTE, 50 * MINUTE]) {
      at(T0 + 2 * DAY + age);
      expect(figures()).toEqual(expected);
      expect(store.prune()).toBeGreaterThan(0);
      expect(figures()).toEqual(expected);
    }
    // Part of a quarter has the quarter's mean.
    expect(store.figuresIn(["a"], S0 + 300, S0 + 1_200).get("a")).toEqual({
      avg: (600 * 10 + 300 * 50) / 900,
      max: 50,
      coveredS: 900,
    });
  });

  test("an interval that does not divide a minute covers all of it, and never more than the stretch", () => {
    const store = createHostMonitorStore({
      dir: null,
      intervalMs: 45_000,
      now: () => T0 + 30 * MINUTE,
    });
    for (let i = 0; i < 40; i++) store.record(T0 + i * 45_000, { a: 1 });
    const covered = (lengthS: number) =>
      store.figuresIn(["a"], S0, S0 + lengthS).get("a")!.coveredS;
    expect(covered(1_800)).toBe(1_800);
    // Two of its samples fell into the first minute.
    expect(covered(60)).toBe(60);
    expect(covered(1)).toBe(1);
    // Half of the first minute's two samples and half of the last one's: nothing is lost at the edges.
    expect(store.figuresIn(["a"], S0 + 30, S0 + 210).get("a")).toEqual({
      avg: 1,
      max: 1,
      coveredS: 180,
    });
  });

  test("five whole minutes with a sample every 50 seconds are five minutes, whatever lies around them", () => {
    const store = createHostMonitorStore({ dir: null, intervalMs: 50_000, now: () => T0 + HOUR });
    for (let ms = 0; ms < 5 * MINUTE; ms += 50_000) store.record(T0 + ms, { a: 1 });
    expect(store.figuresIn(["a"], S0 - 300, S0 + 600).get("a")!.coveredS).toBe(300);
  });

  test("a sample that slips over a full minute is made up for by the row beside it", () => {
    const store = createHostMonitorStore({ dir: null, intervalMs: MINUTE, now: () => T0 + HOUR });
    // Two in the first minute, none in the second.
    for (const ms of [10, 59_990, 120_010, 180_010, 240_010]) store.record(T0 + ms, { a: 1 });
    expect(store.figuresIn(["a"], S0, S0 + 300).get("a")!.coveredS).toBe(300);
  });

  test("a row that a clock set back filled twice counts for one interval more than it is long at most", () => {
    const { store, at } = memoryStore();
    fill(store, 0, 15 * MINUTE, 10);
    fill(store, 0, 15 * MINUTE, 30);
    // Fifteen minutes, and later one quarter of an hour.
    for (const [later, coveredS] of [[HOUR, 15 * 65], [3 * DAY, 905]] as const) {
      at(T0 + later);
      expect(store.figuresIn(["a"], S0 - 3_600, S0 + 1_800).get("a")).toMatchObject({ max: 30, coveredS });
    }
  });

  test("the same with a sample every seven seconds", () => {
    const store = createHostMonitorStore({ dir: null, intervalMs: 7_000, now: () => T0 + HOUR });
    for (let ms = 0; ms < HOUR; ms += 7_000) store.record(T0 + ms, { a: 1 });
    for (const [fromS, toS] of [
      [0, 420],
      [30, 450],
      [420, 1_260],
    ] as const) {
      const { coveredS } = store.figuresIn(["a"], S0 + fromS, S0 + toS).get("a")!;
      expect([fromS, coveredS]).toEqual([fromS, toS - fromS]);
    }
  });

  describe("after the interval was changed", () => {
    /** One minute of samples per interval, one after another: 0, 100, 0, ... Then a minute without any. */
    function minutesWith(...intervals: number[]) {
      let now = T0;
      const open = (intervalMs: number) =>
        createHostMonitorStore({ dir, intervalMs, now: () => now });
      intervals.forEach((intervalMs, minute) => {
        now = T0 + minute * MINUTE;
        const store = open(intervalMs);
        for (let ms = 0; ms < MINUTE; ms += intervalMs) {
          store.record(now + ms, { a: minute % 2 === 0 ? 0 : 100 });
        }
        store.close();
      });
      now = T0 + (intervals.length + 1) * MINUTE;
      return (intervalMs: number) => {
        const store = open(intervalMs);
        const figures = store.figuresIn(["a"], S0, now / 1000).get("a");
        store.close();
        return figures;
      };
    }

    test.each([
      [5_000, 1_000],
      [1_000, 5_000],
    ])("every row has the weight of its own interval: %p, then %p", (first, second) => {
      const figures = minutesWith(first, second);
      expect(figures(second)).toEqual({ avg: 50, max: 100, coveredS: 120 });
      // Opened with the first one again: what is there keeps its weight.
      expect(figures(first)).toEqual({ avg: 50, max: 100, coveredS: 120 });
    });

    test("there and back again", () => {
      expect(minutesWith(5_000, 1_000, 5_000, 1_000)(1_000)).toEqual({
        avg: 50,
        max: 100,
        coveredS: 240,
      });
    });

    test.each([
      [60_000, 120, 960],
      [50_000, 110, 950],
    ])("a row in which it was made shorter counts for one interval more than it is long at most: from %p ms", (before, minuteS, quarterS) => {
      let now = T0;
      const open = (intervalMs: number) => createHostMonitorStore({ dir, intervalMs, now: () => now });
      const first = open(before);
      first.record(T0, { a: 7 });
      first.close();
      now = T0 + 20_000;
      const store = open(5_000);
      for (let ms = 20_000; ms < 15 * MINUTE; ms += 5_000) store.record(T0 + ms, { a: 7 });
      // From long before, so that the stretch itself is no limit.
      const figures = (toS: number) => store.figuresIn(["a"], S0 - 10_800, S0 + toS).get("a");
      now = T0 + 20 * MINUTE;
      expect(figures(60)).toEqual({ avg: 7, max: 7, coveredS: minuteS });
      now = T0 + 3 * DAY;
      expect(figures(900)).toEqual({ avg: 7, max: 7, coveredS: quarterS });
      store.close();
    });

    test.each([
      ["a file that does not know its intervals", "DELETE FROM state"],
      ["a list that cannot be read", "UPDATE state SET value = '[{\"sinceS\":1}]'"],
      ["no list at all", "UPDATE state SET value = '{broken'"],
    ])("%s takes the interval it is opened with", (_name, change) => {
      const figures = minutesWith(5_000, 5_000);
      const db = new Database(join(dir, HOST_MONITOR_FILE));
      db.run(change);
      db.close();
      expect(figures(5_000)).toEqual({ avg: 50, max: 100, coveredS: 120 });
      expect(figures(1_000)).toEqual({ avg: 50, max: 100, coveredS: 120 });
    });
  });
});

describe("a span of history", () => {
  const S0 = T0 / 1000;
  const MINUTE = 60_000;
  const QUARTER = 15 * MINUTE;
  type Store = ReturnType<typeof createHostMonitorStore>;
  /** A sample of a every 5 seconds from one moment until before another. */
  const fill = (store: Store, fromMs: number, toMs: number, value: number) => {
    for (let ms = fromMs; ms < toMs; ms += 5_000) store.record(T0 + ms, { a: value });
  };
  const spanOf = (store: Store, fromS: number, toS: number, keys = ["a"]) =>
    store.span(keys, S0 + fromS, S0 + toS, info);

  test("has every minute it touches, a gap as null, and the figures of the stretch itself", () => {
    const { store, at } = memoryStore();
    fill(store, 0, MINUTE, 10);
    store.record(T0 + MINUTE, { a: 20 });
    store.record(T0 + MINUTE + 5_000, { a: 60 });
    fill(store, 4 * MINUTE, 6 * MINUTE, 30);
    fill(store, 6 * MINUTE, 7 * MINUTE, 1_000);
    at(T0 + 20 * MINUTE);
    const answer = spanOf(store, 30, 330);
    // Within the last hour too: from the minutes, with their lowest and highest, not from the samples.
    expect(answer).toEqual({
      fromS: S0 + 30,
      toS: S0 + 330,
      stepS: 60,
      t: [0, 60, 120, 180, 240, 300].map((s) => S0 + s),
      series: [
        {
          ...info("a"),
          min: [10, 20, null, null, 30, 30],
          avg: [10, 40, null, null, 30, 30],
          max: [10, 60, null, null, 30, 30],
          // 30 s of 10, 10 s of 40 and 90 s of 30.
          figures: { avg: (30 * 10 + 10 * 40 + 90 * 30) / 130, max: 60, coveredS: 130 },
        },
      ],
    });
    expect(answer.series[0]!.figures).toEqual(store.figuresIn(["a"], S0 + 30, S0 + 330).get("a")!);
    // The end itself is not in it.
    expect(spanOf(store, 240, 360).t).toEqual([S0 + 240, S0 + 300]);
  });

  test("a series with nothing in it is null in every step and has no figures; an unknown one is not created", () => {
    const { store, at } = memoryStore();
    fill(store, 0, 2 * MINUTE, 0);
    store.record(T0 + 10 * MINUTE, { late: 1 });
    at(T0 + 10 * MINUTE);
    const { series } = spanOf(store, 0, 120, ["late", "a", "unknown"]);
    const nothing = { min: [null, null], avg: [null, null], max: [null, null], figures: null };
    expect(series).toEqual([
      { ...info("late"), ...nothing },
      { ...info("a"), min: [0, 0], avg: [0, 0], max: [0, 0], figures: { avg: 0, max: 0, coveredS: 120 } },
      { ...info("unknown"), ...nothing },
    ]);
    expect(store.seriesCount()).toBe(2);
  });

  test("an end in the future is cut at now, with the minute that is still running", () => {
    const { store, at } = memoryStore();
    fill(store, 0, MINUTE, 10);
    fill(store, MINUTE, 80_000, 40);
    at(T0 + 80_000);
    const answer = spanOf(store, 0, 86_400);
    expect(answer).toMatchObject({ fromS: S0, toS: S0 + 80, stepS: 60, t: [S0, S0 + 60] });
    expect(answer.series[0]).toMatchObject({ avg: [10, 40], figures: { avg: 17.5, max: 40, coveredS: 80 } });
    expect(answer.series[0]!.figures).toEqual(store.figuresIn(["a"], S0, S0 + 80).get("a")!);
    // Less than a minute is left of this one.
    const short = spanOf(store, 70, 200);
    expect(short).toMatchObject({ fromS: S0 + 70, toS: S0 + 80, t: [S0 + 60] });
    expect(short.series[0]).toMatchObject({ avg: [40], figures: { avg: 40, max: 40, coveredS: 10 } });
  });

  test("one that begins now or later has no step, and none of its ends lies ahead", () => {
    const { store, at } = memoryStore();
    fill(store, 0, 80_000, 10);
    at(T0 + 80_000);
    for (const fromS of [80, 81, 500]) {
      expect(spanOf(store, fromS, fromS + 600)).toEqual({
        fromS: S0 + 80,
        toS: S0 + 80,
        t: [],
        stepS: 60,
        series: [{ ...info("a"), avg: [], min: [], max: [], figures: null }],
      });
    }
  });

  test("comes from the minutes from the first full quarter on that has them all, else from the quarters alone", () => {
    const { store, at } = memoryStore();
    fill(store, 0, 10 * MINUTE, 10);
    fill(store, 10 * MINUTE, QUARTER, 40);
    fill(store, QUARTER, 2 * QUARTER, 60);
    const stepsAt = (ms: number, fromS: number) => {
      at(T0 + ms);
      return spanOf(store, fromS, 1_800).stepS;
    };
    expect(stepsAt(2 * DAY, -1)).toBe(900);
    expect(stepsAt(2 * DAY, 0)).toBe(60);
    // As soon as the first of its minutes is too old, the whole quarter is.
    for (const ms of [2 * DAY + 1, 2 * DAY + 1_000, 2 * DAY + QUARTER]) {
      expect([ms, stepsAt(ms, 0), stepsAt(ms, 899), stepsAt(ms, 900)]).toEqual([ms, 900, 900, 60]);
    }

    // Its later minutes are still there: none of them is among the steps, before and after the older ones went.
    at(T0 + 2 * DAY + 10 * MINUTE);
    for (const prune of [false, true]) {
      if (prune) expect(store.prune()).toBe(10);
      const answer = spanOf(store, 300, 1_500);
      expect(answer).toMatchObject({ fromS: S0 + 300, toS: S0 + 1_500, stepS: 900, t: [S0, S0 + 900] });
      expect(answer.series[0]).toMatchObject({ min: [10, 60], avg: [20, 60], max: [40, 60] });
      expect(answer.series[0]!.figures).toEqual(store.figuresIn(["a"], S0 + 300, S0 + 1_500).get("a")!);
      expect(answer.series[0]!.figures).toMatchObject({ max: 60, coveredS: 1_200 });
    }
    // What the minutes still have whole is answered from them.
    expect(spanOf(store, 900, 1_020)).toMatchObject({ stepS: 60, t: [S0 + 900, S0 + 960] });
  });

  test("one that begins in the last quarter before the minutes has quarters, and figures that fit them", () => {
    const { store, at } = memoryStore();
    fill(store, 0, 5 * MINUTE, 90);
    fill(store, 5 * MINUTE, QUARTER, 30);
    fill(store, QUARTER, 2 * QUARTER, 60);
    // Every minute of the span itself is still kept, but not every one of its first quarter.
    at(T0 + 2 * DAY + 10 * MINUTE);
    const answer = spanOf(store, 720, 1_500);
    expect(answer).toMatchObject({ fromS: S0 + 720, toS: S0 + 1_500, stepS: 900, t: [S0, S0 + 900] });
    const { min, avg, max, figures } = answer.series[0]!;
    expect({ min, avg, max }).toEqual({ min: [30, 60], avg: [50, 60], max: [90, 60] });
    expect(figures).toEqual(store.figuresIn(["a"], S0 + 720, S0 + 1_500).get("a")!);
    expect(figures).toMatchObject({ max: 90, coveredS: 780 });
    expect(figures!.avg).toBeCloseTo((180 * 50 + 600 * 60) / 780, 6);
  });

  test("the longest one has every quarter of its 30 days and is not merged", () => {
    const { store, at } = memoryStore();
    store.record(T0, { a: 1 });
    store.record(T0 + 30 * DAY - QUARTER, { a: 3 });
    at(T0 + 30 * DAY);
    const { t, stepS, series } = spanOf(store, 0, 30 * 86_400);
    expect([t.length, stepS, t[0], t.at(-1)]).toEqual([2_880, 900, S0, S0 + 30 * 86_400 - 900]);
    expect([series[0]!.avg[0], series[0]!.avg.at(-1)]).toEqual([1, 3]);
    expect(series[0]!.avg.filter((value) => value !== null)).toHaveLength(2);
  });

  test("thirty days that begin inside a quarter have no step more: they begin at the next one, and so do the figures", () => {
    const { store, at } = memoryStore();
    store.record(T0, { a: 100 });
    store.record(T0 + QUARTER, { a: 1 });
    store.record(T0 + 30 * DAY, { a: 3 });
    at(T0 + 30 * DAY + 400_000);
    const { fromS, toS, t, stepS, series } = spanOf(store, 400, 400 + 30 * 86_400);
    expect([fromS, toS, stepS]).toEqual([S0 + 900, S0 + 400 + 30 * 86_400, 900]);
    expect([t.length, t[0], t.at(-1)]).toEqual([2_880, S0 + 900, S0 + 30 * 86_400]);
    expect([series[0]!.avg[0], series[0]!.avg.at(-1)]).toEqual([1, 3]);
    // The hundred lies in the quarter that was dropped.
    expect(series[0]!.figures).toEqual({ avg: 2, max: 3, coveredS: 10 });
  });

  test("what is older than the quarters are kept for is cut, whether its rows are gone yet or not", () => {
    const { store, at } = memoryStore();
    [1, 2, 3].forEach((a, i) => store.record(T0 + i * QUARTER, { a }));
    // The second quarter is just old enough to stay.
    at(T0 + 30 * DAY + QUARTER);
    expect(spanOf(store, 0, 2_700)).toMatchObject({ fromS: S0 + 900, t: [S0 + 900, S0 + 1_800], series: [{ avg: [2, 3] }] });
    at(T0 + 30 * DAY + QUARTER + 1_000);
    for (const prune of [false, true]) {
      // The three minutes and the first two quarters.
      if (prune) expect(store.prune()).toBe(5);
      expect(spanOf(store, 0, 2_700)).toEqual({
        fromS: S0 + 1_800,
        toS: S0 + 2_700,
        t: [S0 + 1_800],
        stepS: 900,
        series: [{ ...info("a"), min: [3], avg: [3], max: [3], figures: { avg: 3, max: 3, coveredS: 5 } }],
      });
      // One that lies wholly before is empty, as one that lies ahead is.
      for (const toS of [900, 1_800]) {
        expect(spanOf(store, 0, toS)).toEqual({
          fromS: S0 + 1_800,
          toS: S0 + 1_800,
          t: [],
          stepS: 900,
          series: [{ ...info("a"), min: [], avg: [], max: [], figures: null }],
        });
      }
    }
  });

  test("steps and figures are of one moment, also when the minutes stop reaching as far meanwhile", () => {
    let moment = T0;
    let looks = 0;
    // Every look at the clock is a millisecond after the one before.
    const store = createHostMonitorStore({ dir: null, intervalMs: 5_000, now: () => moment + looks++ });
    fill(store, 0, 5 * MINUTE, 90);
    fill(store, 5 * MINUTE, QUARTER, 30);
    // The last moment in which the minutes of the first quarter are all kept.
    moment = T0 + 2 * DAY;
    looks = 0;
    const { stepS, series } = spanOf(store, 0, 300);
    expect(stepS).toBe(60);
    // The quarter's mean would be 50.
    expect(series[0]).toMatchObject({ avg: [90, 90, 90, 90, 90], figures: { avg: 90, max: 90, coveredS: 300 } });
  });

  test("a series that comes more rarely than the minutes is a line, as in a range", () => {
    let now = T0;
    const store = createHostMonitorStore({ dir: null, intervalMs: MINUTE, everyMsOf: () => 3 * MINUTE, now: () => now });
    for (const [ms, a] of [[0, 1], [3 * MINUTE, 2], [9 * MINUTE, 4]] as const) store.record(T0 + ms, { a });
    now = T0 + 12 * MINUTE;
    // The figure of the sixth minute did not come.
    expect(spanOf(store, 0, 720).series[0]!.avg).toEqual([1, 1, 1, 2, 2, 2, null, null, null, 4, 4, 4]);
  });
});

describe("the means of whole minutes", () => {
  const S0 = T0 / 1000;
  const MINUTE = 60_000;
  /** A sample every 5 seconds from one moment until before another: the minute's number, times ten for b. */
  const fill = (store: ReturnType<typeof createHostMonitorStore>, fromMs: number, toMs: number) => {
    for (let ms = fromMs; ms < toMs; ms += 5_000) {
      const minute = Math.floor(ms / MINUTE);
      store.record(T0 + ms, { a: minute + (ms % MINUTE < 30_000 ? 0 : 1), b: minute * 10 });
    }
  };
  const read = (store: ReturnType<typeof createHostMonitorStore>, keys: string[], fromS: number, toS: number) => {
    const { fromS: firstS, means } = store.minutesIn(keys, S0 + fromS, S0 + toS);
    // A mean is kept up sample by sample and can be a hair off.
    const tidy = (value: number | null) => value && Math.round(value * 1e6) / 1e6;
    return { fromS: firstS - S0, means: Object.fromEntries([...means].map(([key, column]) => [key, column.map(tidy)])) };
  };

  test("a minute that the stretch cuts at either end is left out", () => {
    const { store, at } = memoryStore();
    fill(store, 0, 6 * MINUTE);
    at(T0 + 6 * MINUTE);
    expect(read(store, ["a", "b"], 10, 290)).toEqual({ fromS: 60, means: { a: [1.5, 2.5, 3.5], b: [10, 20, 30] } });
    expect(read(store, ["b"], 60, 240)).toEqual({ fromS: 60, means: { b: [10, 20, 30] } });
    // No whole minute in it, or backwards.
    expect(read(store, ["b"], 70, 130).means).toEqual({ b: [] });
    expect(read(store, ["b"], 240, 60).means).toEqual({ b: [] });
  });

  test("a minute without a row is null, never 0, and so is all of an unknown series, which is not created", () => {
    const { store, at } = memoryStore();
    fill(store, 0, MINUTE);
    fill(store, 3 * MINUTE, 4 * MINUTE);
    at(T0 + 5 * MINUTE);
    expect(read(store, ["b", "unknown"], 0, 300).means).toEqual({
      b: [0, null, null, 30, null],
      unknown: [null, null, null, null, null],
    });
    expect(store.seriesCount()).toBe(2);
  });

  test("begins where the minutes are all still kept, on a full quarter, as the figures of a stretch do", () => {
    const { store, at } = memoryStore();
    fill(store, 0, 40 * MINUTE);
    // The rows are there until they are pruned; what they say is no longer taken.
    at(T0 + 2 * DAY + 20 * MINUTE);
    const { fromS, means } = read(store, ["b"], 0, 40 * 60);
    expect(fromS).toBe(30 * 60);
    expect(means.b).toEqual([300, 310, 320, 330, 340, 350, 360, 370, 380, 390]);
    at(T0 + 5 * DAY);
    expect(read(store, ["b"], 0, 40 * 60).means).toEqual({ b: [] });
  });
});

test("the keys of a kind of series, the oldest first, also from a reopened file", () => {
  const open = () => createHostMonitorStore({ dir, intervalMs: 5_000, now: () => T0 });
  const first = open();
  first.record(T0, { "group.z.cpu": 1, "host.cpu": 2 });
  first.record(T0, { "group.a.cpu": 1, "group.b.cpu": null });
  expect(first.seriesKeys("group.")).toEqual(["group.z.cpu", "group.a.cpu"]);
  first.close();
  const again = open();
  expect(again.seriesKeys("group.")).toEqual(["group.z.cpu", "group.a.cpu"]);
  expect(again.seriesKeys("engine.")).toEqual([]);
  again.close();
});

describe("a series with nothing left", () => {
  const opened = (now: () => number) => createHostMonitorStore({ dir, intervalMs: 5_000, now });

  test("is forgotten with the pruning, also in the file, and may come back as a new one", () => {
    let now = T0;
    const store = opened(() => now);
    store.record(now, { gone: 1, kept: 1 });
    // Without samples in memory and without minutes, but with a quarter of an hour.
    now = T0 + 29 * DAY;
    store.record(now, { kept: 2 });
    while (store.prune() > 0);
    expect(store.seriesKeys("")).toEqual(["gone", "kept"]);
    now = T0 + 31 * DAY;
    store.record(now, { kept: 3 });
    while (store.prune() > 0);
    expect([store.seriesKeys(""), store.seriesCount()]).toEqual([["kept"], 1]);
    expect(store.query(["gone"], 300, info).series[0]!.avg.every((value) => value === null)).toBe(true);
    store.record(now, { gone: 7 });
    expect(store.seriesKeys("")).toEqual(["kept", "gone"]);
    expect(store.query(["gone"], 300, info).series[0]!.avg.at(-1)).toBe(7);
    expect(store.query(["kept"], 300, info).series[0]!.avg.at(-1)).toBe(3);
    store.close();
    const again = opened(() => now);
    expect(again.seriesKeys("")).toEqual(["kept", "gone"]);
    again.close();
  });

  test("not while a sample of it is in memory; at the next start it is", () => {
    let now = T0;
    const store = opened(() => now);
    store.record(now, { a: 1 });
    now = T0 + 31 * DAY;
    expect(store.prune()).toBe(2);
    expect(store.seriesKeys("")).toEqual(["a"]);
    store.close();
    const again = opened(() => now);
    expect(again.seriesCount()).toBe(0);
    again.record(now, { b: 1 });
    expect(again.seriesKeys("")).toEqual(["b"]);
    again.close();
  });

  test("leaves its place to another when all 256 were taken", () => {
    const { store, at } = memoryStore();
    store.record(T0, Object.fromEntries(Array.from({ length: 256 }, (_, i) => [`s${i}`, i])));
    at(T0 + 31 * DAY);
    store.record(T0 + 31 * DAY, { s0: 1, next: 1 });
    expect([store.seriesCount(), store.ignoredCount()]).toEqual([256, 1]);
    while (store.prune() > 0);
    store.record(T0 + 31 * DAY, { next: 1 });
    expect(store.seriesKeys("")).toEqual(["s0", "next"]);
  });
});

test("at most 256 series are kept; further ones are ignored and counted", () => {
  const { store, at } = memoryStore();
  const values: Record<string, number> = {};
  for (let i = 0; i < 260; i++) values[`s${i}`] = i;
  store.record(T0, values);
  store.record(T0 + 5_000, { s0: 7, s259: 1 });
  at(T0 + 5_000);
  expect(store.seriesCount()).toBe(256);
  expect(store.ignoredCount()).toBe(5);
  const [kept, ignored] = store.query(["s0", "s259"], 60, info).series;
  expect(kept!.avg.at(-1)).toBe(7);
  expect(ignored!.avg.every((value) => value === null)).toBe(true);
});

describe("retention", () => {
  test("old rows go, at most 5000 at a time, newer ones stay", () => {
    let now = T0;
    const store = createHostMonitorStore({ dir, intervalMs: 5_000, now: () => now });
    const values: Record<string, number> = {};
    for (let i = 0; i < 100; i++) values[`s${i}`] = i;
    // 60 minutes of 100 series: 6000 minute rows, 400 quarter rows.
    for (let minute = 0; minute < 60; minute++) store.record(T0 + minute * 60_000, values);
    now = T0 + 2 * DAY - 60_000;
    expect(store.prune()).toBe(0);
    now = T0 + 3 * DAY;
    store.record(now, values);
    expect(store.prune()).toBe(5000);
    expect(store.prune()).toBe(1000);
    expect(store.prune()).toBe(0);
    const count = (table: string) => {
      const db = new Database(join(dir, HOST_MONITOR_FILE), { readonly: true });
      try {
        return (db.query(`SELECT count(*) AS n FROM ${table}`).get() as { n: number }).n;
      } finally {
        db.close();
      }
    };
    expect(count("minutes")).toBe(100);
    expect(count("quarters")).toBe(500);
    now = T0 + 31 * DAY;
    expect(store.prune()).toBe(500);
    expect(count("quarters")).toBe(100);
    store.close();
  });
});

describe("runs", () => {
  const S0 = T0 / 1000;
  const run = (id: string, firstSeenS: number, endedAtS: number | null): HostRun => ({
    id,
    kind: "container",
    container: "0a1b2c3d4e5f",
    account: "root",
    own: false,
    engine: "vLLM",
    model: "example-org/example-model",
    program: "vllm",
    settings: [{ name: "port", value: "8000" }],
    enginePort: 18_000,
    cards: [0, 1],
    startedAtS: null,
    firstSeenS,
    lastSeenS: endedAtS ?? firstSeenS,
    endedAtS,
    endedUnseen: endedAtS !== null,
    peakMemoryBytes: null,
    usage: null,
    steady: null,
  });
  const STEADY: HostRunSteady = {
    fromS: S0 - 960,
    toS: S0 - 600,
    utilPercent: 90.5,
    powerW: 570,
    hottestC: 71,
    coveredS: 355,
    tokensOutPerS: 1_840.5,
    tokensCoveredS: 345,
  };
  const USAGE: HostRunUsage = {
    utilPercent: 60.5,
    powerW: 400,
    energyWh: 11.67,
    hottestC: null,
    coveredS: 45,
    lengthS: 50,
    tokensOut: 4_500,
    tokensOutPerS: 100,
    tokensOutMore: false,
  };
  const save = (store: ReturnType<typeof createHostMonitorStore>, ...runs: HostRun[]) =>
    store.saveRuns({ runs, unread: [], listAtMs: T0 });

  test("a reopened file keeps the runs, the unread stretches and the time of the last list", () => {
    const first = createHostMonitorStore({ dir, intervalMs: 5_000, now: () => T0 });
    expect(first.lastListAtMs()).toBeNull();
    const ended = { ...run("c:a", S0 - 100, S0 - 50), usage: USAGE, steady: STEADY };
    const odd = {
      ...run("c:odd", S0 - 100, S0 - 50),
      usage: { ...USAGE, coveredS: USAGE.lengthS + 1 },
    };
    const open: HostRun = { ...run("c:b", S0 - 60, null), beganUnseen: true };
    first.saveRuns({
      runs: [run("c:a", S0 - 100, null), open],
      unread: [{ fromS: S0 - 90, toS: S0 - 50 }],
      listAtMs: T0 - 1,
    });
    // The same run again takes the place of its row.
    first.saveRuns({ runs: [ended, odd], unread: [], listAtMs: T0 });
    first.close();
    const second = createHostMonitorStore({ dir, intervalMs: 5_000, now: () => T0 });
    expect(second.lastListAtMs()).toBe(T0);
    expect(second.openRuns()).toEqual([open]);
    expect(second.runsIn(S0 - 3600, S0, 10)).toEqual([
      ended,
      { ...odd, usage: null },
      open,
    ]);
    expect(second.unreadIn(S0 - 3600, S0)).toEqual([{ fromS: S0 - 90, toS: S0 - 50 }]);
    second.close();
  });

  test("a range has what overlaps it; of too many the ones that ended last", () => {
    const { store } = memoryStore();
    save(
      store,
      run("c:before", S0, S0 + 9),
      run("c:into", S0, S0 + 10),
      run("c:open", S0 - 500, null),
      run("c:in", S0 + 12, S0 + 14),
      run("c:after", S0 + 21, null),
    );
    const ids = (limit: number) => store.runsIn(S0 + 10, S0 + 20, limit).map((found) => found.id);
    expect(ids(10)).toEqual(["c:open", "c:into", "c:in"]);
    expect(ids(2)).toEqual(["c:open", "c:in"]);
    store.saveRuns({
      runs: [],
      unread: [
        { fromS: S0, toS: S0 + 10 },
        { fromS: S0 + 11, toS: S0 + 30 },
        { fromS: S0 + 40, toS: S0 + 50 },
      ],
      listAtMs: T0,
    });
    expect(store.unreadIn(S0 + 10, S0 + 20)).toEqual([{ fromS: S0 + 11, toS: S0 + 30 }]);
  });

  test("a container is known by the beginning of its id for as long as one of its runs is kept", () => {
    const { store } = memoryStore();
    const long = (short: string) => `c:${short.padEnd(64, "0")}`;
    const [first, second, other] = ["a1a1a1a1a1a1", "b2b2b2b2b2b2", "c3c3c3c3c3c3"] as const;
    save(store, run(long(first), S0 - 100, S0 - 50), run(long(first), S0 - 40, null), run(`${long(second)}#2`, S0 - 90, S0 - 80));
    save(store, run("p:42:1000", S0 - 100, null), run(long("a1a1a1a1a1a0"), S0 - 100, null), run("c:c3c3c3", S0 - 100, null));
    expect(store.containersWithRuns([other, second, first, "a1a1a1a1a1af", "p:42"]).sort()).toEqual([first, second]);
    expect(store.containersWithRuns([])).toEqual([]);
  });

  test("one is read by its key; a row that is not a run's has a key and no run", () => {
    const store = createHostMonitorStore({ dir, intervalMs: 5_000, now: () => T0 });
    expect(store.runKeys()).toEqual([]);
    const [first, again, other] = [run("c:a", S0 - 90, S0 - 50), run("c:a", S0 - 40, null), run("c:b", S0 - 90, S0 - 80)];
    save(store, first, again, other, run("c:broken", S0 - 90, S0 - 80));
    const db = new Database(join(dir, HOST_MONITOR_FILE));
    db.query("UPDATE runs SET facts = 'no facts' WHERE id = 'c:broken'").run();
    db.close();
    const keys = store.runKeys().map(({ id, firstSeenS }) => `${id} ${firstSeenS - S0}`);
    expect(keys.sort()).toEqual(["c:a -40", "c:a -90", "c:b -90", "c:broken -90"]);
    // As the lists of runs have them, whenever they ended.
    expect([store.runAt("c:a", S0 - 90), store.runAt("c:a", S0 - 40)]).toEqual(
      store.runsIn(0, S0, 10).filter(({ id }) => id === "c:a"),
    );
    expect(store.runAt("c:b", S0 - 90)).toMatchObject({ id: "c:b", firstSeenS: S0 - 90, endedAtS: S0 - 80 });
    expect([store.runAt("c:b", S0 - 40), store.runAt("c:none", S0 - 90), store.runAt("c:broken", S0 - 90)]).toEqual([null, null, null]);
    store.close();
  });

  test("go 30 days after their end, as do unread stretches; an open one stays", () => {
    const { store, at } = memoryStore();
    store.saveRuns({
      runs: [run("c:a", S0, S0 + 10), run("c:b", S0, S0 + 20), run("c:open", S0, null)],
      unread: [
        { fromS: S0, toS: S0 + 10 },
        { fromS: S0 + 10, toS: S0 + 20 },
      ],
      listAtMs: T0,
    });
    at(T0 + 30 * DAY + 10_000);
    expect(store.prune()).toBe(0);
    at(T0 + 30 * DAY + 15_000);
    expect(store.prune()).toBe(2);
    expect(store.runsIn(0, S0 + 100, 10).map((found) => found.id)).toEqual(["c:b", "c:open"]);
    expect(store.unreadIn(0, S0 + 100)).toEqual([{ fromS: S0 + 10, toS: S0 + 20 }]);
    at(T0 + 90 * DAY);
    expect(store.prune()).toBe(2);
    expect(store.openRuns().map((found) => found.id)).toEqual(["c:open"]);
  });

  test("at most 5000 are kept: the ones that ended first go, never an open one", () => {
    const { store, at } = memoryStore();
    const runs = [run("c:open", S0 - 10, null)];
    for (let i = 0; i < 5_001; i++) runs.push(run(`c:${i}`, S0 + i, S0 + i + 1));
    save(store, ...runs);
    at(T0 + 6_000_000);
    expect(store.prune()).toBe(2);
    expect(store.prune()).toBe(0);
    const left = store.runsIn(0, S0 + 6_000, 10_000).map((found) => found.id);
    expect(left).toHaveLength(5_000);
    expect(left.slice(0, 2)).toEqual(["c:open", "c:2"]);
  });

  test("an unread stretch written again keeps its later end", () => {
    const { store } = memoryStore();
    const saved = (toS: number) =>
      store.saveRuns({ runs: [], unread: [{ fromS: S0, toS }], listAtMs: T0 });
    saved(S0 + 100);
    saved(S0 + 50);
    expect(store.unreadIn(S0, S0 + 200)).toEqual([{ fromS: S0, toS: S0 + 100 }]);
    saved(S0 + 150);
    expect(store.unreadIn(S0, S0 + 200)).toEqual([{ fromS: S0, toS: S0 + 150 }]);
  });

  describe("a row of another shape", () => {
    /** A good ended run and a good open one, each beside one whose facts are changed. */
    function withFacts(change: string) {
      const store = createHostMonitorStore({ dir, intervalMs: 5_000, now: () => T0 });
      save(
        store,
        run("c:good", S0 - 50, S0 - 40),
        run("c:odd", S0 - 50, S0 - 30),
        run("c:open", S0 - 50, null),
        run("c:odd-open", S0 - 50, null),
      );
      const db = new Database(join(dir, HOST_MONITOR_FILE));
      db.run(`UPDATE runs SET facts = ${change} WHERE id LIKE 'c:odd%'`);
      db.close();
      return store;
    }

    test("a key that is not a run's reaches no answer", () => {
      const store = withFacts(
        `json_set(facts, '$.commandLine', 'secret', '$.endedAtS', 1, '$.settings[0].extra', 'secret')`,
      );
      const { openRuns, runsIn } = store;
      expect(openRuns()).toContainEqual(run("c:odd-open", S0 - 50, null));
      expect(runsIn(S0 - 100, S0, 10)).toContainEqual(run("c:odd", S0 - 50, S0 - 30));
      expect(JSON.stringify([openRuns(), runsIn(S0 - 100, S0, 10)])).not.toContain("secret");
      store.close();
    });

    test.each([
      "'{broken'",
      "'null'",
      "'[]'",
      ...[
        ["kind", "'pod'"],
        ["container", "7"],
        ["account", "json('{}')"],
        ["own", "1"],
        ["engine", "json('[]')"],
        ["model", "json('true')"],
        ["program", "1"],
        ["settings", "'none'"],
        ["settings", "json('[{\"name\":\"port\"}]')"],
        ["settings", "json('[null]')"],
        ["cards", "'0,1'"],
        ["cards", "json('[0,-1]')"],
        ["cards", "json('[0.5]')"],
        ["startedAtS", "'today'"],
        ["peakMemoryBytes", "'much'"],
        ["enginePort", "'18000'"],
        ["enginePort", "0"],
        ["enginePort", "80.5"],
        ["enginePort", "65536"],
      ].map(([key, value]) => `json_set(facts, '$.${key}', ${value})`),
      "json_remove(facts, '$.account')",
    ])("is skipped, and the good ones beside it are not: %p", (change) => {
      const store = withFacts(change);
      expect(store.openRuns().map((found) => found.id)).toEqual(["c:open"]);
      const ids = (limit: number) => store.runsIn(S0 - 100, S0, limit).map((found) => found.id);
      expect(ids(10)).toEqual(["c:good", "c:open"]);
      // Nor does it take the place of a good one.
      expect(ids(2)).toEqual(["c:good", "c:open"]);
      store.close();
    });
  });

  test("a run of a file from before the port on this server stays one, and its port is not known", () => {
    const store = createHostMonitorStore({ dir, intervalMs: 5_000, now: () => T0 });
    const ended = { ...run("c:a", S0 - 100, S0 - 50), usage: USAGE };
    const open = { ...run("c:b", S0 - 60, null), enginePort: null };
    save(store, ended, open);
    expect(store.runsIn(S0 - 100, S0, 10)).toEqual([ended, open]);
    const db = new Database(join(dir, HOST_MONITOR_FILE));
    db.run("UPDATE runs SET facts = json_remove(facts, '$.enginePort')");
    db.close();
    expect(store.runsIn(S0 - 100, S0, 10)).toEqual([{ ...ended, enginePort: null }, open]);
    expect(store.openRuns()).toEqual([open]);
    store.close();
  });

  test("a run of a file from before the usage has none, and one that does not fit is dropped, not its run", () => {
    const store = createHostMonitorStore({ dir, intervalMs: 5_000, now: () => T0 });
    const ended = { ...run("c:a", S0 - 100, S0 - 50), usage: USAGE };
    save(store, ended);
    const answerAfter = (change: string) => {
      save(store, ended);
      const db = new Database(join(dir, HOST_MONITOR_FILE));
      db.run(`UPDATE runs SET facts = ${change}`);
      db.close();
      return store.runsIn(S0 - 100, S0, 10);
    };
    expect(answerAfter("json_set(facts, '$.usage.extra', 'secret')")).toEqual([ended]);
    for (const change of [
      "json_remove(facts, '$.usage')",
      "json_remove(facts, '$.usage.powerW')",
      "json_set(facts, '$.usage', 'much')",
      "json_set(facts, '$.usage', json('[]'))",
      "json_set(facts, '$.usage.utilPercent', '60')",
      "json_set(facts, '$.usage.energyWh', json('true'))",
      "json_set(facts, '$.usage.hottestC', json('{}'))",
      "json_set(facts, '$.usage.coveredS', null)",
      "json_set(facts, '$.usage.lengthS', -1)",
      "json_set(facts, '$.usage.coveredS', 51)",
      "json_set(facts, '$.usage.coveredS', -1)",
      // A share over the whole, and energy without power or power without energy.
      "json_set(facts, '$.usage.utilPercent', 100.5)",
      "json_set(facts, '$.usage.powerW', null)",
      "json_set(facts, '$.usage.energyWh', null)",
      ...["utilPercent", "powerW", "energyWh", "hottestC"].flatMap((figure) => [
        `json_set(facts, '$.usage.${figure}', -1)`,
        // Read as an infinite number.
        `json_set(facts, '$.usage.${figure}', json('1e999'))`,
      ]),
      "json_set(facts, '$.usage.tokensOut', '4500')",
      "json_set(facts, '$.usage.tokensOutPerS', json('[]'))",
      "json_set(facts, '$.usage.tokensOutMore', 'true')",
      "json_set(facts, '$.usage.tokensOutMore', 1)",
      "json_set(facts, '$.usage.tokensOutMore', null)",
      // More than a count that is not known.
      "json_set(facts, '$.usage.tokensOut', null, '$.usage.tokensOutMore', json('true'))",
    ]) {
      expect([change, answerAfter(change)]).toEqual([change, [{ ...ended, usage: null }]]);
    }
    // A row from before the engines' figures keeps the others.
    expect(answerAfter("json_remove(facts, '$.usage.tokensOut', '$.usage.tokensOutPerS', '$.usage.tokensOutMore')")).toEqual([
      { ...ended, usage: { ...USAGE, tokensOut: null, tokensOutPerS: null, tokensOutMore: false } },
    ]);
    // One with a count that does not say whether there may be more: there may. Its time, from an older row, is dropped.
    const without = "json_remove(facts, '$.usage.tokensOutMore')";
    for (const older of [without, `json_set(${without}, '$.usage.tokensOutAtS', ${S0 - 55})`]) {
      expect(answerAfter(older)).toEqual([{ ...ended, usage: { ...USAGE, tokensOutMore: true } }]);
    }
    expect(answerAfter("json_set(facts, '$.usage.tokensOutMore', json('true'))")).toEqual([
      { ...ended, usage: { ...USAGE, tokensOutMore: true } },
    ]);
    store.close();
  });

  test("a run without a steady part, or with one that does not fit, stays a run and has none", () => {
    const store = createHostMonitorStore({ dir, intervalMs: 5_000, now: () => T0 });
    const ended = { ...run("c:a", S0 - 1_100, S0 - 50), usage: USAGE, steady: STEADY };
    const answerAfter = (change: string) => {
      save(store, ended);
      const db = new Database(join(dir, HOST_MONITOR_FILE));
      db.run(`UPDATE runs SET facts = ${change}`);
      db.close();
      return store.runsIn(S0 - 100, S0, 10);
    };
    expect(answerAfter("json_set(facts, '$.steady.extra', 'secret')")).toEqual([ended]);
    for (const change of [
      "json_remove(facts, '$.steady')",
      "json_set(facts, '$.steady', null)",
      "json_set(facts, '$.steady', 'all of it')",
      "json_set(facts, '$.steady', json('[]'))",
      "json_set(facts, '$.steady.utilPercent', 100.5)",
      `json_set(facts, '$.steady.toS', ${STEADY.fromS})`,
      "json_set(facts, '$.steady.coveredS', 361)",
      "json_set(facts, '$.steady.tokensCoveredS', 361)",
      // A rate and the time it covers are not there without each other.
      "json_set(facts, '$.steady.tokensOutPerS', null)",
      "json_set(facts, '$.steady.tokensCoveredS', null)",
      ...["fromS", "toS", "coveredS", "tokensCoveredS"].map((key) => `json_set(facts, '$.steady.${key}', 0.5)`),
      ...["fromS", "toS", "coveredS"].map((key) => `json_set(facts, '$.steady.${key}', null)`),
      ...Object.keys(STEADY).flatMap((key) => [
        `json_remove(facts, '$.steady.${key}')`,
        `json_set(facts, '$.steady.${key}', '300')`,
        `json_set(facts, '$.steady.${key}', -1)`,
        `json_set(facts, '$.steady.${key}', json('1e999'))`,
      ]),
    ]) {
      expect([change, answerAfter(change)]).toEqual([change, [{ ...ended, steady: null }]]);
    }
    for (const figure of ["utilPercent", "powerW", "hottestC"]) {
      expect(answerAfter(`json_set(facts, '$.steady.${figure}', null)`)).toEqual([
        { ...ended, steady: { ...STEADY, [figure]: null } },
      ]);
    }
    expect(answerAfter("json_set(facts, '$.steady.tokensOutPerS', null, '$.steady.tokensCoveredS', null)")).toEqual([
      { ...ended, steady: { ...STEADY, tokensOutPerS: null, tokensCoveredS: null } },
    ]);
    store.close();
  });

  test("a label in the row is told, one that is no text is not", () => {
    const { store } = memoryStore();
    const labelled = { ...run("c:a", S0 - 100, S0 - 50), label: "variant two" };
    const emptied = { ...run("c:b", S0 - 90, null), label: null };
    save(store, labelled, emptied, { ...run("c:c", S0 - 80, S0 - 50), label: 7 as unknown as string });
    const found = store.runsIn(S0 - 100, S0, 10);
    expect(found).toEqual([labelled, emptied, run("c:c", S0 - 80, S0 - 50)]);
    expect(found[2]).not.toHaveProperty("label");
    expect(store.openRuns()).toEqual([emptied]);
  });

  describe("those that say nothing of a steady part", () => {
    /** As a run was written before there was one. */
    const older = (id: string, firstSeenS: number, endedAtS: number | null): HostRun => {
      const { steady, ...rest } = run(id, firstSeenS, endedAtS);
      return rest;
    };
    const DAY_S = DAY / 1000;

    test("are found while minutes are kept, those that ended last first; not an open one, nor one that has none", () => {
      const store = createHostMonitorStore({ dir, intervalMs: 5_000, now: () => T0 });
      save(
        store,
        older("c:gone", S0 - 2 * DAY_S - 600, S0 - 2 * DAY_S - 1),
        older("c:first", S0 - 2 * DAY_S - 600, S0 - 2 * DAY_S + 1),
        older("c:last", S0 - 700, S0 - 10),
        older("c:broken", S0 - 700, S0 - 20),
        older("c:odd", S0 - 700, S0 - 20),
        older("c:open", S0 - 700, null),
        run("c:none", S0 - 700, S0 - 5),
        { ...run("c:has", S0 - 1_100, S0 - 5), steady: STEADY },
      );
      const db = new Database(join(dir, HOST_MONITOR_FILE));
      db.run("UPDATE runs SET facts = '{broken' WHERE id = 'c:broken'");
      db.run("UPDATE runs SET facts = json_set(facts, '$.cards', 'all') WHERE id = 'c:odd'");
      db.close();
      expect(store.runsWithoutSteady(10)).toEqual([
        run("c:last", S0 - 700, S0 - 10),
        run("c:first", S0 - 2 * DAY_S - 600, S0 - 2 * DAY_S + 1),
      ]);
      expect(store.runsWithoutSteady(1).map(({ id }) => id)).toEqual(["c:last"]);
      store.close();
    });

    test("get it, or that there is none, and nothing else in their rows changes", () => {
      const { store } = memoryStore();
      const [one, two, other] = ["c:one", "c:two", "c:other"].map((id) => ({ ...older(id, S0 - 1_100, S0 - 10), usage: USAGE }));
      save(store, one!, two!, other!);
      store.saveSteady([
        { id: "c:one", firstSeenS: S0 - 1_100, steady: STEADY },
        { id: "c:two", firstSeenS: S0 - 1_100, steady: null },
        // Pruned meanwhile, or never there.
        { id: "c:other", firstSeenS: S0 - 1_099, steady: STEADY },
      ]);
      expect(store.runsIn(S0 - 100, S0, 10)).toEqual([
        { ...one!, steady: STEADY },
        { ...other!, steady: null },
        { ...two!, steady: null },
      ]);
      expect(store.runsWithoutSteady(10).map(({ id }) => id)).toEqual(["c:other"]);
      expect(store.lastListAtMs()).toBe(T0);
    });
  });

  test("what is saved together is saved whole or not at all", () => {
    const { store } = memoryStore();
    const broken = { ...run("c:b", S0, null), firstSeenS: null as unknown as number };
    expect(() =>
      store.saveRuns({ runs: [run("c:a", S0, null), broken], unread: [], listAtMs: T0 }),
    ).toThrow();
    expect(store.openRuns()).toEqual([]);
    expect(store.lastListAtMs()).toBeNull();
  });
});

describe("events", () => {
  const S0 = T0 / 1000;

  test.each(["null", "5", "[]", "no json"])("a row whose facts are %p is left out, whatever its kind, and breaks no list", (facts) => {
    const store = createHostMonitorStore({ dir, intervalMs: 5_000, now: () => T0 });
    const good: HostConcern = {
      id: "good",
      kind: "card-gone",
      subject: { card: 1 },
      beganAtS: S0 - 60,
      endedAtS: null,
      endedUnseen: false,
      figure: null,
    };
    store.saveEvents({ concerns: [good], happenings: [] });
    const db = new Database(join(dir, HOST_MONITOR_FILE));
    const kinds = ["card-hot", "card-gone", "volume-full", "engine-waiting", "run-began", "run-ended", "another-kind", "reader-silent", "memory-low"];
    for (const kind of kinds) db.run("INSERT INTO events VALUES (?, ?, ?, NULL, ?)", [kind, kind, S0 - 30, facts]);
    db.close();
    expect(store.openConcerns()).toEqual([good]);
    expect(store.eventsIn(S0 - 3_600, S0, 100)).toEqual({ concerns: [good], happenings: [] });
    store.close();
  });

  test("a card that reads busy while nothing holds it is kept with its card and its power; without a card it is left out", () => {
    const store = createHostMonitorStore({ dir, intervalMs: 5_000, now: () => T0 });
    const unheld: HostConcern = {
      id: "unheld",
      kind: "card-unheld",
      subject: { card: 2 },
      beganAtS: S0 - 300,
      endedAtS: null,
      endedUnseen: false,
      figure: 214.5,
    };
    const over: HostConcern = { ...unheld, id: "over", beganAtS: S0 - 900, endedAtS: S0 - 600, figure: null };
    store.saveEvents({ concerns: [over, unheld, { ...unheld, id: "odd", subject: {} }], happenings: [] });
    expect(store.openConcerns()).toEqual([unheld]);
    const { concerns } = store.eventsIn(S0 - 3_600, S0, 100);
    expect(concerns.sort((a, b) => a.beganAtS - b.beganAtS)).toEqual([over, unheld]);
    store.close();
  });

  test("a closed concern whose facts are broken text is not told as one whose end was seen: it is left out, the others stay", () => {
    const store = createHostMonitorStore({ dir, intervalMs: 5_000, now: () => T0 });
    const silent = (id: string, endedAtS: number): HostConcern => ({
      id,
      kind: "reader-silent",
      subject: {},
      beganAtS: endedAtS - 60,
      endedAtS,
      endedUnseen: true,
      figure: null,
    });
    const [older, odd, newer] = [silent("older", S0 - 600), silent("odd", S0 - 400), silent("newer", S0 - 200)];
    store.saveEvents({ concerns: [older, odd, newer], happenings: [] });
    const db = new Database(join(dir, HOST_MONITOR_FILE));
    db.run("UPDATE events SET facts = '{broken' WHERE id = 'odd'");
    db.close();
    const { concerns } = store.eventsIn(S0 - 3_600, S0, 100);
    expect(concerns.map(({ id }) => id).sort()).toEqual(["newer", "older"]);
    expect(concerns.every(({ endedUnseen }) => endedUnseen)).toBe(true);
    store.close();
  });
});

describe("the file", () => {
  test("a reopened file keeps its history, its series and its state", () => {
    const now = T0 + 120_000;
    const first = createHostMonitorStore({ dir, intervalMs: 5_000, now: () => now });
    first.record(T0, { a: 10 });
    first.record(T0 + 60_000, { a: 30 });
    first.writeState("x", "1");
    first.close();

    const second = createHostMonitorStore({ dir, intervalMs: 5_000, now: () => now });
    expect(second.seriesCount()).toBe(1);
    expect(second.readState("x")).toBe("1");
    second.writeState("x", null);
    expect(second.readState("x")).toBeNull();
    second.record(T0 + 65_000, { a: 50 });
    // The raw hour is gone with the process, so the last hour comes from the minutes.
    const history = second.query(["a"], 3600, info);
    expect(history.stepS).toBe(60);
    expect(history.series[0]!.avg.slice(-3)).toEqual([10, 40, null]);
    second.close();
  });

  test("only the service account may read it", () => {
    const store = createHostMonitorStore({ dir: join(dir, "state"), intervalMs: 5_000, now: () => T0 });
    store.record(T0, { a: 1 });
    const names = readdirSync(join(dir, "state"));
    expect(names).toContain(HOST_MONITOR_FILE);
    for (const name of names) {
      expect(statSync(join(dir, "state", name)).mode & 0o777).toBe(0o600);
    }
    store.close();
  });

  test("closing twice is harmless", () => {
    const store = createHostMonitorStore({ dir, intervalMs: 5_000, now: () => T0 });
    store.close();
    expect(() => store.close()).not.toThrow();
  });
});

describe("the counts of the reads", () => {
  const S0 = T0 / 1000;
  const MINUTE = 60_000;
  /** What ended at that time under one key. */
  const row = (ms: number, key: string, count: number, total: number, max: number): HostReadRow => ({
    atS: S0 + Math.floor(ms / MINUTE) * 60,
    key,
    count,
    total,
    max,
  });
  /** A sample every five seconds, each with one read of the server that took 2 ms. */
  const sample = (store: HostMonitorStore, fromMs: number, toMs: number) => {
    for (let ms = fromMs; ms < toMs; ms += 5_000) {
      store.record(T0 + ms, { "host.mem": 1 }, [row(ms, "reads.server", 1, 2, 2)]);
    }
  };

  test("each into the rows of its own minute; a window has the whole minutes inside it, and no more", () => {
    const { store, at } = memoryStore();
    sample(store, 0, 3 * MINUTE);
    // Reads of the minute before that come with the first sample of the next, some at once.
    store.record(T0 + 3 * MINUTE, {}, [row(2 * MINUTE, "reads.engines", 4, 10, 5), row(3 * MINUTE, "reads.engines", 1, 100, 100)]);
    store.record(T0 + 3 * MINUTE + 1, {}, [row(2 * MINUTE, "reads.engines", 2, 20, 15)]);
    sample(store, 3 * MINUTE, 10 * MINUTE);
    at(T0 + 10 * MINUTE);
    const { sums, ...all } = store.readsBetween(S0 + 20, S0 + 600);
    // The first minute was not asked for as a whole, and the last one may still get some.
    expect(all).toEqual({ fromS: S0 + 60, toS: S0 + 540, stepS: 60, sampledS: 480, othersCounted: false });
    expect(sums.get("reads.server")).toMatchObject({ count: 96, max: 2 });
    expect(sums.get("reads.server")!.total).toBeCloseTo(192, 6);
    expect(sums.get("reads.engines")).toMatchObject({ count: 7, max: 100 });
    expect(sums.get("reads.engines")!.total).toBeCloseTo(130, 6);
    const third = store.readsBetween(S0 + 120, S0 + 180).sums.get("reads.engines")!;
    expect([third.count, third.max]).toEqual([6, 15]);
    expect(third.total).toBeCloseTo(30, 6);
    // Nothing of this kind was read: there is no row, which is not a zero yet.
    expect(sums.has("reads.engines.failed")).toBe(false);
    store.close();
  });

  test("without a whole minute inside, or ahead of now, nothing is counted", () => {
    const { store, at } = memoryStore();
    sample(store, 0, 10 * MINUTE);
    at(T0 + 10 * MINUTE);
    for (const [fromS, toS, at] of [[70, 110, 120], [61, 179, 120], [120, 120, 120]] as const) {
      const { sums, ...none } = store.readsBetween(S0 + fromS, S0 + toS);
      expect([fromS, none]).toEqual([fromS, { fromS: S0 + at, toS: S0 + at, stepS: 60, sampledS: 0, othersCounted: false }]);
      expect(sums.size).toBe(0);
    }
    const ahead = store.readsBetween(S0 + 3_600, S0 + 7_200);
    expect([ahead.fromS, ahead.sampledS]).toEqual([ahead.toS, 0]);
    store.close();
  });

  test("quarters of an hour for all of it where the minutes do not reach any more", () => {
    const { store, at } = memoryStore();
    sample(store, 0, 60 * MINUTE);
    const now = 2 * DAY + 20 * MINUTE;
    // The first quarter whose minutes are all still kept begins half an hour after T0.
    store.record(T0 + now, {}, []);
    at(T0 + now);
    const { sums, ...old } = store.readsBetween(S0 + 60, S0 + 3_600);
    expect(old).toEqual({ fromS: S0 + 900, toS: S0 + 3_600, stepS: 900, sampledS: 2_700, othersCounted: false });
    expect(sums.get("reads.server")!.count).toBe(540);
    const { sums: minutes, ...recent } = store.readsBetween(S0 + 1_800, S0 + 1_860);
    expect(recent).toEqual({ fromS: S0 + 1_800, toS: S0 + 1_860, stepS: 60, sampledS: 60, othersCounted: false });
    expect(minutes.get("reads.server")!.count).toBe(12);
    // Less than a quarter, and before that border: no whole row.
    expect(store.readsBetween(S0 + 60, S0 + 900)).toMatchObject({ fromS: S0 + 900, toS: S0 + 900, stepS: 900, sampledS: 0 });
    store.close();
  });

  test("a time in which the monitor did not count is not sampled", () => {
    const { store, at } = memoryStore();
    sample(store, 0, 5 * MINUTE);
    // As one that ran, but did not count.
    for (let ms = 5 * MINUTE; ms < 10 * MINUTE; ms += 5_000) store.record(T0 + ms, { "host.mem": 1 });
    sample(store, 10 * MINUTE, 15 * MINUTE);
    store.record(T0 + 15 * MINUTE, {}, []);
    at(T0 + 15 * MINUTE);
    expect(store.readsBetween(S0, S0 + 900).sampledS).toBe(600);
    expect(store.readsBetween(S0 + 300, S0 + 600)).toMatchObject({ toS: S0 + 600, sampledS: 0 });
    store.close();
  });

  test("the rest of DeckTerm was counted only where every row of the server's own reads says so", () => {
    const { store, at } = memoryStore();
    /** The minutes from one to another, each with so many marks beside its 12 reads of the server. */
    const minutes = (from: number, to: number, marks: number) => {
      for (let minute = from; minute < to; minute++) {
        const ms = minute * MINUTE;
        const marker = marks > 0 ? [row(ms, "reads.deckterm", marks, marks, 1)] : [];
        store.record(T0 + ms, {}, [row(ms, "reads.server", 12, 24, 2), ...marker]);
      }
    };
    const counted = (from: number, to: number) => store.readsBetween(S0 + from * 60, S0 + to * 60).othersCounted;
    // An older version; the minute of the change to this one; this one; nothing at all; this one; an older one again.
    minutes(0, 20, 0);
    minutes(20, 21, 5);
    minutes(21, 35, 12);
    minutes(40, 60, 12);
    minutes(60, 75, 0);
    store.record(T0 + 75 * MINUTE, {}, []);
    at(T0 + 75 * MINUTE);
    expect([counted(0, 20), counted(20, 21), counted(21, 35), counted(35, 40)]).toEqual([false, false, true, false]);
    expect([counted(19, 35), counted(20, 35), counted(21, 60), counted(21, 61), counted(60, 75)]).toEqual([false, false, true, false, false]);
    // By quarters of an hour: the second one was counted only in part.
    const now = T0 + 3 * DAY;
    store.record(now, {}, []);
    at(now);
    expect(store.readsBetween(S0, S0 + 900).stepS).toBe(900);
    expect([counted(0, 15), counted(15, 30), counted(30, 60), counted(15, 60), counted(60, 75)]).toEqual([false, false, true, false, false]);
    store.close();
  });

  /** Reads of the server in the minute that begins there, all written at once. */
  const count = (store: HostMonitorStore, minute: number, times: number) =>
    store.record(T0 + minute * MINUTE, {}, times === 0 ? [] : [row(minute * MINUTE, "reads.server", times, 2 * times, 2)]);

  test("a minute that lacks one sample was counted as a whole, one that lacks more only for the time of its samples", () => {
    /** The seconds counted in an hour of minutes with 12 samples each, but for these. */
    const hourWith = (others: Record<number, number>) => {
      const { store, at } = memoryStore();
      for (let minute = 0; minute < 60; minute++) count(store, minute, others[minute] ?? 12);
      count(store, 60, 0);
      at(T0 + HOUR);
      const { sampledS, stepS } = store.readsBetween(S0, S0 + 3_600);
      store.close();
      return [stepS, sampledS];
    };
    // A timer that is a little late every time: no time in which nothing was counted.
    expect(hourWith({ 7: 11, 20: 11, 41: 11 })).toEqual([60, 3_600]);
    expect(hourWith({ 7: 11, 20: 11, 41: 10 })).toEqual([60, 3_590]);
    expect(hourWith({ 7: 11, 20: 11, 41: 6 })).toEqual([60, 3_570]);
    expect(hourWith({ 7: 11, 20: 11, 41: 0 })).toEqual([60, 3_540]);
    // One that was filled twice is no longer for it.
    expect(hourWith({ 7: 24, 41: 0 })).toEqual([60, 3_540]);
  });

  test("a quarter of an hour may lack two samples", () => {
    const { store, at } = memoryStore();
    count(store, 0, 178);
    count(store, 15, 170);
    const now = T0 + 2 * DAY + 20 * MINUTE;
    store.record(now, {}, []);
    at(now);
    const sampled = (fromS: number, toS: number) => store.readsBetween(S0 + fromS, S0 + toS);
    expect(sampled(0, 900)).toMatchObject({ stepS: 900, sampledS: 900 });
    expect(sampled(900, 1_800)).toMatchObject({ stepS: 900, sampledS: 850 });
    expect(sampled(0, 1_800)).toMatchObject({ stepS: 900, sampledS: 1_750 });
    store.close();
  });

  test("how many samples a row lacks goes by the interval of its own time", () => {
    const first = createHostMonitorStore({ dir, intervalMs: 5_000, now: () => T0 });
    for (let minute = 0; minute < 10; minute++) count(first, minute, minute === 4 ? 6 : 12);
    first.close();
    let now = T0 + 10 * MINUTE;
    const later = createHostMonitorStore({ dir, intervalMs: 20_000, now: () => now });
    for (let minute = 10; minute < 20; minute++) count(later, minute, minute === 14 ? 1 : 3);
    now = T0 + 20 * MINUTE;
    count(later, 20, 0);
    // Half a minute is missing of the fifth, and two of three samples of the fifteenth.
    expect(later.readsBetween(S0, S0 + 600).sampledS).toBe(570);
    expect(later.readsBetween(S0 + 600, S0 + 1_200).sampledS).toBe(560);
    expect(later.readsBetween(S0, S0 + 1_200).sampledS).toBe(1_130);
    later.close();
  });

  describe("with the marker that is written with every sample, also when nothing is read", () => {
    /** One minute that has so many reads of the server and so many marks. */
    const minuteOf = (store: HostMonitorStore, minute: number, reads: number, marks: number) => {
      const ms = minute * MINUTE;
      store.record(T0 + ms, {}, [
        ...(reads > 0 ? [row(ms, "reads.server", reads, 2 * reads, 2)] : []),
        ...(marks > 0 ? [row(ms, "reads.deckterm", marks, marks, 1)] : []),
      ]);
    };

    test("a minute counts by the larger of the two", () => {
      const { store, at } = memoryStore();
      /** Reads and marks, the seconds that were counted, and whether the rest of DeckTerm was. */
      const minutes: Array<[number, number, number, boolean]> = [
        // An older version; this one; a pause that begins in the minute; one that lasts; one in which the service stopped.
        [12, 0, 60, false],
        [12, 12, 60, true],
        [5, 12, 60, true],
        [0, 12, 60, true],
        [0, 6, 30, true],
        // The change from an older version, and one in which there were not enough of either.
        [12, 5, 60, false],
        [5, 3, 25, false],
        [0, 0, 0, false],
      ];
      minutes.forEach(([reads, marks], minute) => minuteOf(store, minute, reads, marks));
      store.record(T0 + 8 * MINUTE, {}, []);
      at(T0 + 8 * MINUTE);
      minutes.forEach(([reads, marks, sampledS, others], minute) => {
        const { sums, ...told } = store.readsBetween(S0 + minute * 60, S0 + (minute + 1) * 60);
        expect([minute, told.stepS, told.sampledS, told.othersCounted]).toEqual([minute, 60, sampledS, others]);
        // The marks are no reads of the server.
        expect([sums.get("reads.server")?.count ?? 0, sums.get("reads.deckterm")?.count ?? 0]).toEqual([reads, marks]);
      });
      expect(store.readsBetween(S0, S0 + 480)).toMatchObject({ sampledS: 355, othersCounted: false });
      expect(store.readsBetween(S0 + 60, S0 + 300)).toMatchObject({ sampledS: 210, othersCounted: true });
      store.close();
    });

    test("so does a quarter of an hour", () => {
      const { store, at } = memoryStore();
      // Five minutes until the pause; all of it in the pause; a part of it; an older version.
      for (let minute = 0; minute < 60; minute++) {
        const quarter = Math.floor(minute / 15);
        if (quarter === 0) minuteOf(store, minute, minute < 5 ? 12 : 0, 12);
        else if (quarter === 1) minuteOf(store, minute, 0, 12);
        else if (quarter === 2 && minute < 40) minuteOf(store, minute, 0, 10);
        else if (quarter === 3) minuteOf(store, minute, 12, 0);
      }
      const now = T0 + 3 * DAY;
      store.record(now, {}, []);
      at(now);
      const quarters = [0, 1, 2, 3].map((quarter) => {
        const { stepS, sampledS, othersCounted, sums } = store.readsBetween(S0 + quarter * 900, S0 + (quarter + 1) * 900);
        return [stepS, sampledS, othersCounted, sums.get("reads.server")?.count ?? 0];
      });
      expect(quarters).toEqual([
        [900, 900, true, 60],
        [900, 900, true, 0],
        [900, 500, true, 0],
        [900, 900, false, 180],
      ]);
      expect(store.readsBetween(S0, S0 + 3_600)).toMatchObject({ sampledS: 3_200, othersCounted: false });
      store.close();
    });

    test("a history that has the marker alone, or as the newest, is counted to its end, also reopened", () => {
      for (const read of [0, 1]) {
        const file = `from-${read}.sqlite`;
        const first = createHostMonitorStore({ dir, file, intervalMs: 5_000, now: () => T0 });
        for (let minute = 0; minute < 3; minute++) minuteOf(first, minute, minute < read ? 12 : 0, 12);
        first.close();
        const now = T0 + 10 * MINUTE;
        const again = createHostMonitorStore({ dir, file, intervalMs: 5_000, now: () => now });
        // The last minute counts only once something was written after it.
        expect(again.readsBetween(S0, S0 + 600)).toMatchObject({ fromS: S0, toS: S0 + 120, sampledS: 120, othersCounted: true });
        again.record(now, {}, []);
        const { sums, ...told } = again.readsBetween(S0, S0 + 600);
        expect(told).toEqual({ fromS: S0, toS: S0 + 600, stepS: 60, sampledS: 180, othersCounted: true });
        expect(sums.has("reads.server")).toBe(read > 0);
        again.close();
      }
    });
  });

  test("a write that fails leaves nothing of itself, and the window ends before it until it is made up for", () => {
    let now = T0;
    const store = createHostMonitorStore({ dir, intervalMs: 5_000, now: () => now });
    sample(store, 0, MINUTE);
    const other = new Database(join(dir, HOST_MONITOR_FILE));
    other.exec("CREATE TRIGGER full BEFORE INSERT ON quarters BEGIN SELECT RAISE(ABORT, 'disk full'); END");
    const late = [row(MINUTE, "reads.server", 1, 2, 2), row(MINUTE, "reads.flows", 1, 3, 3)];
    expect(() => store.record(T0 + 2 * MINUTE, { "host.mem": 1 }, late)).toThrow();
    now = T0 + 2 * MINUTE;
    expect(store.seriesKeys("reads.")).toEqual(["reads.server"]);
    expect(store.readsBetween(S0, S0 + 120)).toMatchObject({ fromS: S0, toS: S0, sampledS: 0 });
    other.exec("DROP TRIGGER full");
    other.close();
    store.record(T0 + 2 * MINUTE, { "host.mem": 1 }, late);
    const { sums, toS } = store.readsBetween(S0, S0 + 120);
    expect(toS).toBe(S0 + 120);
    expect(sums.get("reads.server")!.count).toBe(13);
    expect(sums.get("reads.flows")).toEqual({ count: 1, total: 3, max: 3 });
    store.close();
  });

  test("on a full file they have places of their own and take none; a key outside the list has none", () => {
    const { store } = memoryStore();
    store.record(T0, Object.fromEntries(Array.from({ length: 256 }, (_, i) => [`s${i}`, i])));
    store.record(T0 + 5_000, {}, [row(5_000, "reads.server", 1, 2, 2), row(5_000, "reads.unknown", 1, 2, 2)]);
    expect([store.seriesCount(), store.ignoredCount(), store.seriesKeys("reads.")]).toEqual([256, 0, ["reads.server"]]);
    store.record(T0 + 10_000, { next: 1 }, []);
    expect(store.ignoredCount()).toBe(1);
    store.close();

    // The other way round the counts leave all 256 to the others.
    const second = memoryStore().store;
    second.record(T0, {}, [row(0, "reads.server", 1, 2, 2), row(0, "reads.flows", 1, 2, 2)]);
    second.record(T0, Object.fromEntries(Array.from({ length: 256 }, (_, i) => [`s${i}`, i])));
    expect([second.seriesCount(), second.ignoredCount()]).toEqual([256, 0]);
    second.close();
  });

  test("a reopened file has its counts; the last minute counts only once something was written after it", () => {
    const first = createHostMonitorStore({ dir, intervalMs: 5_000, now: () => T0 });
    sample(first, 0, 150_000);
    first.close();
    const now = T0 + 10 * MINUTE;
    const again = createHostMonitorStore({ dir, intervalMs: 5_000, now: () => now });
    expect(again.readsBetween(S0, S0 + 600)).toMatchObject({ fromS: S0, toS: S0 + 120, sampledS: 120 });
    again.record(now, {}, []);
    const { sums, ...all } = again.readsBetween(S0, S0 + 600);
    expect(all).toEqual({ fromS: S0, toS: S0 + 600, stepS: 60, sampledS: 150, othersCounted: false });
    expect(sums.get("reads.server")!.count).toBe(30);
    again.close();
  });

  test("old counts go with the other rows", () => {
    const { store, at } = memoryStore();
    sample(store, 0, MINUTE);
    at(T0 + 31 * DAY);
    while (store.prune() > 0);
    expect(store.seriesKeys("reads.")).toEqual([]);
    store.close();
  });
});
