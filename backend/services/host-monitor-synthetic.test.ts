import { describe, expect, test } from "bun:test";
import type { GpuReading } from "./host-monitor-types";
import {
  SYNTHETIC_CYCLE_MS,
  createSyntheticGpuProvider,
  syntheticGpuReadings,
} from "./host-monitor-synthetic";

const GIB = 1024 ** 3;
const MIB = 1024 ** 2;
const MINUTE = 60_000;
// The start of a cycle.
const START = SYNTHETIC_CYCLE_MS * 1_000;

const wholeCycle = (): GpuReading[][] => {
  const samples: GpuReading[][] = [];
  for (let at = START; at < START + SYNTHETIC_CYCLE_MS; at += 1_000) {
    samples.push(syntheticGpuReadings(at));
  }
  return samples;
};

describe("synthetic card figures", () => {
  test("the same time gives the same figures, another time other ones", () => {
    const at = START + 8 * MINUTE;
    expect(syntheticGpuReadings(at)).toEqual(syntheticGpuReadings(at));
    expect(syntheticGpuReadings(at)).not.toEqual(syntheticGpuReadings(at + 5_000));
  });

  test("four example cards by default, or as many as asked for", () => {
    const gpus = syntheticGpuReadings(START);
    expect(gpus.map((gpu) => gpu.index)).toEqual([0, 1, 2, 3]);
    for (const gpu of gpus) {
      expect(gpu.name).toBe("Example GPU 48GB");
      expect(gpu.memoryTotalBytes).toBe(48 * GIB);
      expect(gpu.powerLimitW).toBe(300);
    }
    expect(syntheticGpuReadings(START, 2)).toHaveLength(2);
    expect(syntheticGpuReadings(START, 0)).toEqual([]);
  });

  test("every figure stays inside its bounds over a whole cycle", () => {
    for (const gpu of wholeCycle().flat()) {
      expect(gpu.utilPercent!).toBeGreaterThanOrEqual(0);
      expect(gpu.utilPercent!).toBeLessThanOrEqual(100);
      expect(gpu.memoryUsedBytes!).toBeGreaterThan(0);
      expect(gpu.memoryUsedBytes!).toBeLessThan(0.9 * 48 * GIB);
      expect(gpu.powerW!).toBeGreaterThan(20);
      expect(gpu.powerW!).toBeLessThan(315);
      expect(gpu.tempC!).toBeGreaterThanOrEqual(30);
      expect(gpu.tempC!).toBeLessThanOrEqual(78);
      expect(gpu.tempMarginC).toBe(90 - gpu.tempC!);
    }
  });

  test("a cycle goes from idle over loading and serving back to cool", () => {
    const idle = syntheticGpuReadings(START + 1 * MINUTE);
    for (const gpu of idle) {
      expect(gpu.utilPercent).toBe(0);
      expect(gpu.memoryUsedBytes!).toBeLessThan(600 * MIB);
      expect(gpu.powerW!).toBeLessThan(40);
      expect(gpu.tempC!).toBeLessThan(40);
    }

    const loadingEarly = syntheticGpuReadings(START + 3.5 * MINUTE);
    const loadingLate = syntheticGpuReadings(START + 4.8 * MINUTE);
    loadingLate.forEach((gpu, i) => {
      expect(gpu.memoryUsedBytes!).toBeGreaterThan(loadingEarly[i]!.memoryUsedBytes!);
      expect(gpu.utilPercent!).toBeLessThan(30);
    });

    const serving = syntheticGpuReadings(START + 14 * MINUTE);
    expect(serving[0]!.utilPercent!).toBeGreaterThanOrEqual(80);
    expect(serving[3]!.utilPercent!).toBeLessThan(80);
    expect(serving[0]!.memoryUsedBytes! / (48 * GIB)).toBeCloseTo(0.85, 1);
    expect(serving[0]!.tempC!).toBeGreaterThan(70);

    const cooled = syntheticGpuReadings(START + 19.9 * MINUTE);
    for (const gpu of cooled) {
      expect(gpu.memoryUsedBytes!).toBeLessThan(600 * MIB);
      expect(gpu.tempC!).toBeLessThan(40);
    }
  });

  test("power crosses the limit now and then, not all the time", () => {
    const first = wholeCycle().map((gpus) => gpus[0]!);
    const above = first.filter((gpu) => gpu.powerW! > gpu.powerLimitW!).length;
    expect(above).toBeGreaterThan(0);
    expect(above).toBeLessThan(first.length / 4);
  });
});

describe("synthetic provider", () => {
  function harness() {
    let now = START;
    const timers = new Map<number, { fn: () => void; ms: number }>();
    let nextId = 1;
    const provider = createSyntheticGpuProvider({
      cards: 2,
      now: () => now,
      setTimer: (fn, ms) => {
        timers.set(nextId, { fn, ms });
        return nextId++;
      },
      clearTimer: (id) => {
        timers.delete(id as number);
      },
    });
    const fire = () => {
      const due = [...timers.values()];
      timers.clear();
      for (const timer of due) {
        now += timer.ms;
        timer.fn();
      }
    };
    return { provider, timers, fire };
  }

  test("delivers at once and then every interval", () => {
    const h = harness();
    const seen: Array<{ at: number; gpus: GpuReading[] }> = [];
    expect(h.provider.id).toBe("synthetic");
    expect(h.timers.size).toBe(0);
    h.provider.start({
      intervalMs: 5_000,
      onReading: (gpus, at) => seen.push({ at, gpus }),
      onError: () => {},
    });
    h.fire();
    h.fire();
    expect(seen.map((s) => s.at)).toEqual([START, START + 5_000, START + 10_000]);
    expect(seen[1]!.gpus).toEqual(syntheticGpuReadings(START + 5_000, 2));
  });

  test("after stop nothing is delivered and no timer is left", async () => {
    const h = harness();
    let count = 0;
    h.provider.start({ intervalMs: 5_000, onReading: () => count++, onError: () => {} });
    await h.provider.stop();
    expect(h.timers.size).toBe(0);
    h.fire();
    expect(count).toBe(1);
  });

  test("a stop from inside a delivery is final", async () => {
    const h = harness();
    h.provider.start({
      intervalMs: 5_000,
      onReading: () => void h.provider.stop(),
      onError: () => {},
    });
    expect(h.timers.size).toBe(0);
  });
});
