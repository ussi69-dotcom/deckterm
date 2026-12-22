import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { existsSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { GpuProvider, GpuReading, HostReading, HostSummary } from "./host-monitor-types";
import {
  createHostMonitor,
  createHostReader,
  hostSeriesInfo,
  parseHostHistoryQuery,
} from "./host-monitor";
import { HOST_MONITOR_FILE, createHostMonitorStore } from "./host-monitor-store";
import { syntheticGpuReadings } from "./host-monitor-synthetic";

// "auto" is only ever used here with a provider of the test's own (or null),
// so that no test looks for a real card.

const T0 = 1_800_000_000_000;
const INTERVAL = 5_000;
const GIB = 1024 ** 3;

const HOST: HostReading = {
  cpuPercent: 12,
  memoryUsedBytes: 8 * GIB,
  memoryTotalBytes: 64 * GIB,
  load1: 1.5,
};

const card = (index: number, over: Partial<GpuReading> = {}): GpuReading => ({
  index,
  name: "Example GPU 48GB",
  utilPercent: 50,
  memoryUsedBytes: 10 * GIB,
  memoryTotalBytes: 48 * GIB,
  powerW: 100,
  powerLimitW: 300,
  tempC: 50,
  tempMarginC: 40,
  ...over,
});

let stateDir: string;
beforeEach(() => {
  stateDir = mkdtempSync(join(tmpdir(), "host-monitor-"));
});
afterEach(() => {
  rmSync(stateDir, { recursive: true, force: true });
});

function fakeClock() {
  let now = T0;
  let nextId = 1;
  const timers = new Map<number, { at: number; every: number | null; fn: () => void }>();
  const add = (fn: () => void, ms: number, every: number | null) => {
    timers.set(nextId, { at: now + ms, every, fn });
    return nextId++;
  };
  const drop = (id: unknown) => void timers.delete(id as number);
  return {
    timers,
    deps: {
      now: () => now,
      setTimer: (fn: () => void, ms: number): unknown => add(fn, ms, null),
      clearTimer: drop,
      setRepeat: (fn: () => void, ms: number): unknown => add(fn, ms, ms),
      clearRepeat: drop,
    },
    advance(ms: number) {
      const end = now + ms;
      for (;;) {
        const due = [...timers].filter(([, timer]) => timer.at <= end);
        due.sort((a, b) => a[1].at - b[1].at);
        const next = due[0];
        if (!next) break;
        const [id, timer] = next;
        now = timer.at;
        if (timer.every === null) timers.delete(id);
        else timer.at += timer.every;
        timer.fn();
      }
      now = end;
    },
  };
}

function fakeProvider() {
  let run: Parameters<GpuProvider["start"]>[0] | null = null;
  const calls: string[] = [];
  const provider: GpuProvider = {
    id: "nvidia-smi",
    start(opts) {
      calls.push("start");
      run = opts;
    },
    async stop() {
      calls.push("stop");
    },
  };
  return {
    provider,
    calls,
    // Also after stop: a late delivery must be ignored by the monitor itself.
    deliver: (gpus: GpuReading[], at: number) => run!.onReading(gpus, at),
    fail: (reason: string) => run!.onError(reason),
  };
}

type On = Extract<HostSummary, { enabled: true }>;
const on = (summary: HostSummary): On => {
  if (!summary.enabled) throw new Error("the monitor is off");
  return summary;
};

function setup(over: Partial<Parameters<typeof createHostMonitor>[0]> = {}) {
  const clock = fakeClock();
  const failures: string[] = [];
  const build = () =>
    createHostMonitor({
      mode: "auto",
      intervalMs: INTERVAL,
      stateDir,
      gpuProvider: null,
      readHost: () => HOST,
      logFailure: (tag, message) => failures.push(`${tag}: ${message}`),
      ...clock.deps,
      ...over,
    });
  const monitor = build();
  const summary = () => on(monitor.summary({ mayQuiet: true }));
  return { clock, failures, monitor, build, summary };
}

describe("off", () => {
  test("starts no timer, creates no file, answers only that it is off", async () => {
    const fake = fakeProvider();
    const dir = join(stateDir, "not-there-yet");
    const h = setup({ mode: "off", gpuProvider: fake.provider, stateDir: dir });
    await h.monitor.start();
    expect(h.monitor.mode).toBe("off");
    expect(h.clock.timers.size).toBe(0);
    expect(existsSync(dir)).toBe(false);
    expect(h.monitor.summary({ mayQuiet: true })).toEqual({ enabled: false });
    expect(await h.monitor.setQuiet(true)).toEqual({ quiet: false, quietSinceMs: null });
    expect(h.monitor.history(["host.cpu"], 3600).t).toEqual([]);
    await h.monitor.stop();
    expect(fake.calls).toEqual([]);
    expect(existsSync(dir)).toBe(false);
  });
});

describe("synthetic, end to end", () => {
  test("summary, totals and history come from the samples", async () => {
    const h = setup({ mode: "synthetic", gpuProvider: undefined });
    await h.monitor.start();
    h.clock.advance(10 * 60_000);
    const summary = h.summary();
    const at = T0 + 10 * 60_000;
    const gpus = syntheticGpuReadings(at);
    expect(summary).toMatchObject({
      provider: "synthetic",
      quiet: false,
      quietSinceMs: null,
      intervalMs: INTERVAL,
      atMs: at,
      stale: false,
      error: null,
      host: HOST,
      mayQuiet: true,
    });
    expect(summary.gpus).toHaveLength(4);
    expect(summary.gpus[0]!.tempLimitC).toBe(90);
    expect(summary.gpus[0]).not.toHaveProperty("tempMarginC");
    expect(summary.totals.count).toBe(4);
    expect(summary.totals.powerLimitW).toBe(1200);
    expect(summary.totals.memoryTotalBytes).toBe(4 * 48 * GIB);
    expect(summary.totals.hottestC).toBe(Math.max(...gpus.map((gpu) => gpu.tempC!)));

    const history = h.monitor.history(["gpu.0.util", "gpus.power", "host.cpu"], 600);
    expect(history.stepS).toBe(5);
    expect(history.series.map((series) => [series.kind, series.limit])).toEqual([
      ["percent", null],
      ["watts", 1200],
      ["percent", null],
    ]);
    expect(history.series[0]!.avg.at(-1)).toBe(gpus[0]!.utilPercent);
    expect(history.series[2]!.avg.at(-1)).toBe(12);
    expect(existsSync(join(stateDir, HOST_MONITOR_FILE))).toBe(true);

    await h.monitor.stop();
    expect(h.clock.timers.size).toBe(0);
  });

  test("the caller's right to flip the switch is passed through", async () => {
    const h = setup();
    await h.monitor.start();
    expect(on(h.monitor.summary({ mayQuiet: false })).mayQuiet).toBe(false);
    await h.monitor.stop();
  });
});

describe("totals", () => {
  test("only reported figures count; one card's limit is where it slows down", async () => {
    const fake = fakeProvider();
    const h = setup({ gpuProvider: fake.provider });
    await h.monitor.start();
    fake.deliver(
      [
        card(1, { utilPercent: 0, tempC: 61, tempMarginC: null, powerW: null }),
        card(0, { utilPercent: 90, tempC: 70, tempMarginC: 20 }),
        card(2, { utilPercent: null, tempC: null, memoryUsedBytes: null }),
      ],
      T0,
    );
    const { totals, gpus } = h.summary();
    expect(totals).toEqual({
      count: 3,
      utilPercent: 45,
      busyCount: 1,
      memoryUsedBytes: 20 * GIB,
      memoryTotalBytes: 144 * GIB,
      powerW: 200,
      powerLimitW: 900,
      hottestC: 70,
      hottestIndex: 0,
    });
    expect(gpus.map((gpu) => [gpu.index, gpu.tempLimitC])).toEqual([
      [0, 90],
      [1, null],
      [2, null],
    ]);
    const history = h.monitor.history(["gpus.util", "gpus.mem", "gpus.temp", "gpu.1.power"], 60);
    expect(history.series.map((series) => series.avg.at(-1))).toEqual([45, 20 * GIB, 70, null]);
    await h.monitor.stop();
  });

  test("a host without cards still samples itself", async () => {
    const h = setup();
    await h.monitor.start();
    h.clock.advance(60_000);
    const summary = h.summary();
    expect(summary.provider).toBe("none");
    expect(summary.stale).toBe(false);
    expect(summary.gpus).toEqual([]);
    expect(summary.totals).toEqual({
      count: 0,
      utilPercent: null,
      busyCount: null,
      memoryUsedBytes: null,
      memoryTotalBytes: null,
      powerW: null,
      powerLimitW: null,
      hottestC: null,
      hottestIndex: null,
    });
    expect(h.monitor.history(["host.load"], 60).series[0]!.avg.at(-1)).toBe(1.5);
    await h.monitor.stop();
  });
});

describe("the quiet switch", () => {
  test("stops the provider, keeps the server's own figures, and resumes", async () => {
    const fake = fakeProvider();
    let reads = 0;
    const h = setup({
      gpuProvider: fake.provider,
      readHost: () => {
        reads++;
        return HOST;
      },
    });
    await h.monitor.start();
    fake.deliver([card(0)], T0);
    h.clock.advance(INTERVAL);
    const quietAt = T0 + INTERVAL;
    expect(await h.monitor.setQuiet(true)).toEqual({ quiet: true, quietSinceMs: quietAt });
    expect(fake.calls).toEqual(["start", "stop"]);

    // A delivery that was already under way is not taken.
    fake.deliver([card(0, { utilPercent: 99 })], quietAt);
    const before = reads;
    h.clock.advance(10 * INTERVAL);
    expect(reads).toBe(before + 10);
    expect(h.summary()).toMatchObject({
      quiet: true,
      quietSinceMs: quietAt,
      stale: false,
      atMs: T0,
    });

    // A second "pause" keeps the first moment.
    expect((await h.monitor.setQuiet(true)).quietSinceMs).toBe(quietAt);
    expect(await h.monitor.setQuiet(false)).toEqual({ quiet: false, quietSinceMs: null });
    expect(fake.calls).toEqual(["start", "stop", "start"]);
    // The old reading is old because of the switch, not because the cards fell silent.
    expect(h.summary().stale).toBe(false);
    await h.monitor.stop();
  });

  test("survives a restart: the new monitor does not start the provider", async () => {
    const first = setup({ gpuProvider: fakeProvider().provider });
    await first.monitor.start();
    await first.monitor.setQuiet(true);
    await first.monitor.stop();

    const fake = fakeProvider();
    const second = setup({ gpuProvider: fake.provider });
    await second.monitor.start();
    expect(second.summary()).toMatchObject({ quiet: true, quietSinceMs: T0 });
    expect(fake.calls).toEqual([]);
    await second.monitor.setQuiet(false);
    expect(fake.calls).toEqual(["start"]);
    await second.monitor.stop();

    const third = setup({ gpuProvider: fake.provider });
    await third.monitor.start();
    expect(third.summary().quiet).toBe(false);
    await third.monitor.stop();
  });

  test("a monitor that starts quiet still names the cards, with no live figure", async () => {
    const before = fakeProvider();
    const first = setup({ gpuProvider: before.provider });
    await first.monitor.start();
    expect(first.summary().gpus).toEqual([]);
    before.deliver([card(0), card(1, { powerLimitW: null })], T0);
    // The newest list counts: a limit was changed.
    before.deliver([card(0, { powerLimitW: 250 }), card(1, { powerLimitW: null })], T0 + 5_000);
    await first.monitor.setQuiet(true);
    await first.monitor.stop();

    const fake = fakeProvider();
    const second = setup({ gpuProvider: fake.provider });
    await second.monitor.start();
    expect(fake.calls).toEqual([]);
    const unknown = { utilPercent: null, memoryUsedBytes: null, powerW: null, tempC: null, tempLimitC: null };
    const known = { name: "Example GPU 48GB", memoryTotalBytes: 48 * GIB, ...unknown };
    const summary = second.summary();
    expect(summary).toMatchObject({ quiet: true, atMs: null });
    expect(summary.gpus).toEqual([
      { index: 0, powerLimitW: 250, ...known },
      { index: 1, powerLimitW: null, ...known },
    ]);
    expect(summary.totals).toEqual({
      count: 2,
      utilPercent: null,
      busyCount: null,
      memoryUsedBytes: null,
      memoryTotalBytes: 96 * GIB,
      powerW: null,
      powerLimitW: 250,
      hottestC: null,
      hottestIndex: null,
    });

    // Resumed: the same until the reader answers.
    await second.monitor.setQuiet(false);
    expect(second.summary().gpus).toEqual(summary.gpus);
    fake.deliver([card(0)], T0);
    expect(second.summary().gpus.map((gpu) => gpu.utilPercent)).toEqual([50]);
    await second.monitor.stop();
  });

  test("remembered cards of another source, or of none, are not shown", async () => {
    const example = setup({ mode: "synthetic", gpuProvider: undefined });
    await example.monitor.start();
    expect(example.summary().gpus).toHaveLength(4);
    await example.monitor.stop();
    for (const gpuProvider of [fakeProvider().provider, null]) {
      const h = setup({ gpuProvider });
      await h.monitor.start();
      expect(h.summary().gpus).toEqual([]);
      await h.monitor.stop();
    }
  });

  test("a remembered list that does not parse is ignored", async () => {
    const store = createHostMonitorStore({ dir: stateDir });
    store.writeState("cards", "{broken");
    store.close();
    const h = setup({ gpuProvider: fakeProvider().provider });
    await h.monitor.start();
    expect(h.summary()).toMatchObject({ gpus: [], quiet: false });
    await h.monitor.stop();
  });

  test("a flip back while the provider still stops starts it only afterwards", async () => {
    const fake = fakeProvider();
    let finish!: () => void;
    fake.provider.stop = () => {
      fake.calls.push("stop");
      return new Promise((resolve) => {
        finish = () => {
          fake.calls.push("gone");
          resolve();
        };
      });
    };
    const h = setup({ gpuProvider: fake.provider });
    await h.monitor.start();
    const pausing = h.monitor.setQuiet(true);
    await Promise.resolve();
    const resuming = h.monitor.setQuiet(false);
    await Promise.resolve();
    finish();
    await pausing;
    await resuming;
    expect(fake.calls).toEqual(["start", "stop", "gone", "start"]);
    const stopping = h.monitor.stop();
    await new Promise((resolve) => setTimeout(resolve, 0));
    finish();
    await stopping;
  });

  test("a stop that hangs shows until the reader has ended", async () => {
    const fake = fakeProvider();
    let end!: { ok: () => void; broken: () => void };
    fake.provider.stop = () =>
      new Promise((resolve, reject) => {
        end = { ok: resolve, broken: () => reject(new Error("broken stop")) };
      });
    const underWay = () => new Promise((resolve) => setTimeout(resolve, 0));
    const h = setup({ gpuProvider: fake.provider });
    await h.monitor.start();
    fake.fail("exited");

    const pausing = h.monitor.setQuiet(true);
    await underWay();
    expect(h.summary()).toMatchObject({ quiet: true, error: "still stopping" });
    h.clock.advance(10 * INTERVAL);
    expect(h.summary().error).toBe("still stopping");
    end.ok();
    await pausing;
    expect(h.summary()).toMatchObject({ quiet: true, error: null });

    // Resumed while the old reader is still there: it says so as well.
    await h.monitor.setQuiet(false);
    const again = h.monitor.setQuiet(true);
    await underWay();
    const resuming = h.monitor.setQuiet(false);
    expect(h.summary()).toMatchObject({ quiet: false, error: "still stopping" });
    end.ok();
    await Promise.all([again, resuming]);
    expect(h.summary().error).toBeNull();

    // A stop that fails in the end leaves its own reason.
    const failing = h.monitor.setQuiet(true);
    await underWay();
    end.broken();
    await failing;
    expect(h.summary().error).toBe("cannot stop");

    await h.monitor.setQuiet(false);
    const stopping = h.monitor.stop();
    await underWay();
    expect(h.summary().error).toBe("still stopping");
    end.ok();
    await stopping;
    expect(h.summary().error).toBeNull();
  });

  test("a file that cannot be read keeps the cards paused, and the server runs on", async () => {
    writeFileSync(join(stateDir, HOST_MONITOR_FILE), "not a database, ".repeat(400));
    const fake = fakeProvider();
    const h = setup({ gpuProvider: fake.provider });
    await h.monitor.start();
    expect(fake.calls).toEqual([]);
    expect(h.summary().quiet).toBe(true);
    expect(h.summary().error).not.toBeNull();
    expect(h.failures).toHaveLength(1);
    expect(h.monitor.history(["host.cpu"], 60).series[0]!.avg.at(-1)).toBe(12);
    await h.monitor.setQuiet(false);
    expect(fake.calls).toEqual(["start"]);
    await h.monitor.stop();
  });
});

describe("when something fails", () => {
  test("a reading older than three intervals is stale, the next one is not", async () => {
    const fake = fakeProvider();
    const h = setup({ gpuProvider: fake.provider });
    await h.monitor.start();
    fake.deliver([card(0)], T0);
    h.clock.advance(3 * INTERVAL);
    expect(h.summary().stale).toBe(false);
    h.clock.advance(1);
    expect(h.summary().stale).toBe(true);
    fake.deliver([card(0)], T0 + 3 * INTERVAL + 1);
    expect(h.summary().stale).toBe(false);
    await h.monitor.stop();
  });

  test("cards that never answer are stale after three intervals", async () => {
    const h = setup({ gpuProvider: fakeProvider().provider });
    await h.monitor.start();
    expect(h.summary()).toMatchObject({ stale: false, atMs: null });
    h.clock.advance(3 * INTERVAL + 1);
    expect(h.summary()).toMatchObject({ stale: true, atMs: null });
    await h.monitor.stop();
  });

  test("a provider error is shown and logged, and gone after the next reading", async () => {
    const fake = fakeProvider();
    const h = setup({ gpuProvider: fake.provider });
    await h.monitor.start();
    fake.fail("exited");
    expect(h.summary().error).toBe("exited");
    expect(h.failures).toEqual(["host-monitor: card reader: exited"]);
    fake.deliver([card(0)], T0);
    expect(h.summary().error).toBeNull();
    await h.monitor.stop();
  });

  test("a provider that throws does not reach the caller", async () => {
    const provider: GpuProvider = {
      id: "nvidia-smi",
      start: () => {
        throw new Error("broken start");
      },
      stop: () => Promise.reject(new Error("broken stop")),
    };
    const h = setup({ gpuProvider: provider });
    await h.monitor.start();
    expect(h.summary().error).toBe("cannot start");
    expect((await h.monitor.setQuiet(true)).quiet).toBe(true);
    await h.monitor.setQuiet(false);
    await h.monitor.stop();
    expect(h.failures.length).toBeGreaterThan(0);
  });

  test("a store or a host read that throws does not leave the timer", async () => {
    const fake = fakeProvider();
    let hostFails = false;
    const h = setup({
      gpuProvider: fake.provider,
      readHost: () => {
        if (hostFails) throw new Error("no counters");
        return HOST;
      },
      createStore: (opts) => ({
        ...createHostMonitorStore({ ...opts, dir: null }),
        record: () => {
          throw new Error("disk full");
        },
        query: () => {
          throw new Error("disk full");
        },
        prune: () => {
          throw new Error("disk full");
        },
        writeState: () => {
          throw new Error("disk full");
        },
      }),
    });
    await h.monitor.start();
    expect(() => fake.deliver([card(0)], T0)).not.toThrow();
    hostFails = true;
    expect(() => h.clock.advance(2 * 3_600_000)).not.toThrow();
    // The newest figures are still there; what could not be read is "not reported".
    expect(h.summary().gpus).toHaveLength(1);
    expect(h.summary().host.cpuPercent).toBeNull();
    expect(h.monitor.history(["host.cpu"], 60)).toMatchObject({ t: [], series: [{ avg: [] }] });
    expect((await h.monitor.setQuiet(true)).quiet).toBe(true);
    expect(h.failures.length).toBeGreaterThan(0);
    await h.monitor.stop();
  });
});

test("old history is cleared at the start and once an hour, batch by batch", async () => {
  const prunes: number[] = [];
  let left = 12_000;
  const h = setup({
    createStore: (opts) => ({
      ...createHostMonitorStore({ ...opts, dir: null }),
      prune: () => {
        const gone = Math.min(5_000, left);
        left -= gone;
        prunes.push(gone);
        return gone;
      },
    }),
  });
  await h.monitor.start();
  expect(prunes).toEqual([5_000, 5_000, 2_000]);
  h.clock.advance(3_600_000);
  expect(prunes).toHaveLength(4);
  await h.monitor.stop();
});

test("a stopped monitor leaves no timer and can start again with its history", async () => {
  const h = setup();
  await h.monitor.start();
  await h.monitor.start();
  expect(h.clock.timers.size).toBe(2);
  h.clock.advance(60_000);
  await h.monitor.stop();
  expect(h.clock.timers.size).toBe(0);
  expect(readdirSync(stateDir)).toContain(HOST_MONITOR_FILE);
  await h.monitor.start();
  expect(h.monitor.history(["host.cpu"], 3600).series[0]!.avg.slice(-2)).toEqual([12, 12]);
  await h.monitor.stop();
});

describe("the server's own figures", () => {
  const cpu = (busy: number, idle: number) => ({ times: { user: busy, idle } });

  test("busy share between two reads, memory in use without what can be freed", () => {
    const cpus = [[cpu(100, 900)], [cpu(150, 950)]];
    const read = createHostReader({
      cpus: () => cpus.shift()!,
      meminfo: () => "MemTotal: 1000 kB\nMemFree: 100 kB\nMemAvailable:     600 kB\n",
      totalmem: () => 1000 * 1024,
      freemem: () => 100 * 1024,
      load1: () => 0.5,
    });
    expect(read()).toEqual({
      cpuPercent: null,
      memoryUsedBytes: 400 * 1024,
      memoryTotalBytes: 1000 * 1024,
      load1: 0.5,
    });
    expect(read().cpuPercent).toBe(50);
  });

  test("without /proc/meminfo the system's free memory counts", () => {
    const read = createHostReader({
      cpus: () => [],
      meminfo: () => {
        throw new Error("no such file");
      },
      totalmem: () => 1000,
      freemem: () => 100,
      load1: () => 0,
    });
    expect(read().memoryUsedBytes).toBe(900);
  });

  test("reads this machine", () => {
    const reading = createHostReader()();
    expect(reading.memoryTotalBytes!).toBeGreaterThan(0);
    expect(reading.memoryUsedBytes!).toBeLessThanOrEqual(reading.memoryTotalBytes!);
  });
});

describe("what a history request may ask", () => {
  test("one to sixteen plain keys, an hour by default", () => {
    expect(parseHostHistoryQuery("gpu.0.util,host.cpu", undefined)).toEqual({
      ok: true,
      keys: ["gpu.0.util", "host.cpu"],
      rangeS: 3600,
    });
    const sixteen = Array.from({ length: 16 }, (_, i) => `gpu.${i}.util`);
    expect(parseHostHistoryQuery(sixteen.join(","), "60")).toMatchObject({ ok: true, rangeS: 60 });
    expect(parseHostHistoryQuery([...sixteen, "host.cpu"].join(","), "60").ok).toBe(false);
    expect(parseHostHistoryQuery("host.cpu,host.cpu", "60")).toMatchObject({ keys: ["host.cpu"] });
  });

  test("anything else is refused", () => {
    for (const keys of [undefined, "", ",", "a,", "A", "a b", ".a", "a/b", "a'--", "a".repeat(65)]) {
      expect(parseHostHistoryQuery(keys, "3600")).toEqual({ ok: false, error: "invalid_keys" });
    }
    for (const range of ["", "59", "2592001", "60.5", "-60", "1e3", "0x100", " 60", "99999999999"]) {
      expect(parseHostHistoryQuery("host.cpu", range)).toEqual({
        ok: false,
        error: "invalid_range",
      });
    }
    expect(parseHostHistoryQuery("host.cpu", "2592000").ok).toBe(true);
  });
});

test("what a series measures, its top and the line worth drawing", () => {
  const latest = { gpus: [card(0), card(1, { tempC: 60, tempMarginC: 25 })], host: HOST };
  const facts = (key: string) => {
    const { kind, top, limit } = hostSeriesInfo(key, latest);
    return [kind, top, limit];
  };
  expect(facts("gpu.0.util")).toEqual(["percent", 100, null]);
  expect(facts("gpu.0.mem")).toEqual(["bytes", 48 * GIB, null]);
  expect(facts("gpu.0.power")).toEqual(["watts", null, 300]);
  expect(facts("gpu.1.temp")).toEqual(["celsius", null, 85]);
  expect(facts("gpus.util")).toEqual(["percent", 100, null]);
  expect(facts("gpus.mem")).toEqual(["bytes", 96 * GIB, null]);
  expect(facts("gpus.power")).toEqual(["watts", null, 600]);
  // Together: the first temperature at which any card slows down.
  expect(facts("gpus.temp")).toEqual(["celsius", null, 85]);
  expect(facts("host.cpu")).toEqual(["percent", 100, null]);
  expect(facts("host.mem")).toEqual(["bytes", 64 * GIB, null]);
  expect(facts("host.load")).toEqual(["load", null, null]);
  // A card that is not there: the kind is known, the rest is not.
  expect(facts("gpu.9.mem")).toEqual(["bytes", null, null]);
  expect(hostSeriesInfo("host.mem", { gpus: [], host: null }).top).toBeNull();
});
