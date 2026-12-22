import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { mkdtempSync, readdirSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { HostSeriesInfo } from "./host-monitor-types";
import { HOST_MONITOR_FILE, createHostMonitorStore } from "./host-monitor-store";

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
