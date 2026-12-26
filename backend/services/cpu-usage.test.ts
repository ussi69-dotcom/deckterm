import { describe, expect, test } from "bun:test";
import {
  cpuUsagePercentBetween,
  createCpuUsageMeter,
  sampleCpuTimes,
} from "./cpu-usage";

const cpu = (busy: number, idle: number) => ({
  times: { user: busy, nice: 0, sys: 0, idle, irq: 0 },
});

describe("cpu usage from deltas", () => {
  test("sums busy/idle time over all cores", () => {
    expect(sampleCpuTimes([cpu(10, 90), cpu(30, 70)])).toEqual({
      idle: 160,
      total: 200,
    });
  });

  test("usage is busy share of the elapsed window, not since boot", () => {
    // Since boot: 10% busy. In the last window: 50 busy of 100 → 50%.
    const previous = { idle: 900, total: 1000 };
    const next = { idle: 950, total: 1100 };
    expect(cpuUsagePercentBetween(previous, next)).toBe(50);
  });

  test("an empty or backwards window yields null", () => {
    expect(
      cpuUsagePercentBetween({ idle: 5, total: 10 }, { idle: 5, total: 10 }),
    ).toBeNull();
    expect(
      cpuUsagePercentBetween({ idle: 5, total: 10 }, { idle: 1, total: 4 }),
    ).toBeNull();
  });

  test("result is clamped to 0..100", () => {
    expect(
      cpuUsagePercentBetween({ idle: 0, total: 0 }, { idle: 0, total: 10 }),
    ).toBe(100);
    expect(
      cpuUsagePercentBetween({ idle: 0, total: 0 }, { idle: 12, total: 10 }),
    ).toBe(0);
  });
});

describe("createCpuUsageMeter", () => {
  test("measures between consecutive reads and keeps the last value for very short windows", async () => {
    let clock = 0;
    const samples = [
      [cpu(100, 900)], // first read
      [cpu(100, 900)], // after the priming wait
      [cpu(150, 950)], // +10 s: 50 busy / 100 → 50%
      // (+100 ms: too short a window — no sample taken, keeps 50)
      [cpu(160, 1040)], // +10 s: 10 busy of 100 since the 50% sample
    ];
    let index = 0;
    const waits: number[] = [];
    const meter = createCpuUsageMeter({
      readCpus: () => samples[Math.min(index++, samples.length - 1)]!,
      now: () => clock,
      wait: async (ms) => {
        waits.push(ms);
        clock += ms;
      },
      primeWindowMs: 200,
      minWindowMs: 1000,
    });

    // First read has no previous sample → measure over a short priming window.
    expect(await meter.read()).toBe(0);
    expect(waits).toEqual([200]);

    clock += 10_000;
    expect(await meter.read()).toBe(50);
    clock += 100;
    expect(await meter.read()).toBe(50);
    clock += 10_000;
    expect(await meter.read()).toBe(10);
    expect(index).toBe(4);
  });

  test("after a restart the next read measures over a short window of its own", async () => {
    let clock = 0;
    const samples = [
      [cpu(100, 900)], // first read
      [cpu(100, 900)], // after its priming wait
      [cpu(9_100, 1_900)], // ten hours later, 90 % busy all that time
      [cpu(9_130, 1_970)], // after the priming wait: 30 busy of 100
      [cpu(9_180, 2_020)], // +10 s: 50 busy of 100
    ];
    let index = 0;
    const waits: number[] = [];
    const meter = createCpuUsageMeter({
      readCpus: () => samples[index++]!,
      now: () => clock,
      wait: async (ms) => {
        waits.push(ms);
        clock += ms;
      },
    });
    await meter.read();
    clock += 36_000_000;
    meter.restart();
    expect(await meter.read()).toBe(30);
    expect(waits).toEqual([200, 200]);
    clock += 10_000;
    expect(await meter.read()).toBe(50);
    expect(waits).toHaveLength(2);
  });

  test("a restart while a read is under way leaves that read whole", async () => {
    const samples = [[cpu(100, 900)], [cpu(140, 960)]];
    let index = 0;
    let goOn = () => {};
    const meter = createCpuUsageMeter({
      readCpus: () => samples[index++]!,
      now: () => 0,
      wait: () => new Promise<void>((resolve) => (goOn = resolve)),
    });
    const reading = meter.read();
    meter.restart();
    goOn();
    expect(await reading).toBe(40);
  });

  test("after a restart the share of before is not told: without two samples that say one it is not known", async () => {
    let clock = 0;
    const samples = [
      [cpu(100, 900)], // first read
      [cpu(183, 917)], // after its priming wait: 83 busy of 100
      [cpu(5_000, 5_000)], // the first read after the restart
      [cpu(5_000, 5_000)], // after its priming wait: no time was counted
      // (+100 ms: too short a window, no sample taken)
      [cpu(5_030, 5_070)], // +10 s: 30 busy of 100
    ];
    let index = 0;
    const meter = createCpuUsageMeter({
      readCpus: () => samples[index++]!,
      now: () => clock,
      wait: async (ms) => void (clock += ms),
    });
    expect(await meter.read()).toBe(83);
    clock += 36_000_000;
    meter.restart();
    expect(await meter.read()).toBeNull();
    clock += 100;
    expect(await meter.read()).toBeNull();
    clock += 10_000;
    expect(await meter.read()).toBe(30);
    expect(index).toBe(5);
  });

  test("a measurement that was under way at a restart is neither shared with the next read nor kept", async () => {
    let clock = 0;
    const samples = [
      [cpu(100, 900)], // the old one begins
      [cpu(1_000, 1_000)], // the new one begins
      [cpu(1_030, 1_070)], // the new one ends: 30 busy of 100
      [cpu(1_130, 1_070)], // the old one ends
      [cpu(1_130, 1_170)], // +10 s: 100 busy of 200 since the end of the new one
    ];
    let index = 0;
    const goOn: Array<() => void> = [];
    const meter = createCpuUsageMeter({
      readCpus: () => samples[index++]!,
      now: () => clock,
      wait: () => new Promise<void>((resolve) => void goOn.push(resolve)),
    });
    const old = meter.read();
    meter.restart();
    const fresh = meter.read();
    expect(goOn).toHaveLength(2);
    goOn[1]!();
    expect(await fresh).toBe(30);
    goOn[0]!();
    expect(await old).toBe(86);
    clock = 100;
    expect(await meter.read()).toBe(30);
    clock = 10_000;
    expect(await meter.read()).toBe(50);
  });
});
