import { Database } from "bun:sqlite";
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { readdir } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { HOST_HELD_KINDS, createHostHold, type HostHeldKind, type HostHoldReason } from "./host-hold";
import type {
  GpuProvider,
  GpuReading,
  HostConcern,
  HostFlows,
  HostGroup,
  HostHealth,
  HostHolder,
  HostHolders,
  HostPaused,
  HostPauseSpan,
  HostReadKind,
  HostReading,
  HostRecordedRun,
  HostRun,
  HostSummary,
  HostVolume,
  HostVolumes,
  QuietState,
} from "./host-monitor-types";
import {
  ENDED_BY_FILE,
  createHostMonitor,
  createHostReader,
  hostEnergy,
  hostRunSteady,
  hostRunUsage,
  hostSeriesInfo,
  parseHostEnergyQuery,
  parseHostHistoryQuery,
  parseHostRangeS,
  parseHostReadsQuery,
  parseHostRunRef,
  quietNotSavedText,
  quietRefusedText,
  steadyPart,
  type HostServicesPart,
} from "./host-monitor";
import { createFlowReader, createVolumeReader } from "./host-monitor-disks";
import { createGroupReader, groupFamily, type GroupReader, type GroupReading } from "./host-monitor-groups";
import { createHostHealthReader } from "./host-monitor-health";
import { readStart } from "./host-monitor-holders";
import { createNvidiaSmiProvider, type SpawnFn } from "./host-monitor-nvidia";
import {
  HOST_READER_STATE_FILE,
  createHostReaderStateFile,
  createPauseFileLook,
  type HostReaderState,
} from "./host-monitor-pause";
import { createSlotFileRead, type HostSlotSeen } from "./host-monitor-slot";
import {
  HOST_PAUSE_GOES_ON,
  HOST_READ_KINDS,
  MAX_PAUSES,
  OTHERS_COUNTED_SERIES,
  createHostReadsLedger,
} from "./host-monitor-reads";
import { createRunRecordsReader } from "./host-monitor-records";
import {
  HOST_MONITOR_FILE,
  HOST_MONITOR_SYNTHETIC_FILE,
  createHostMonitorStore,
} from "./host-monitor-store";
import {
  syntheticEngineFigures,
  syntheticFlows,
  syntheticGpuReadings,
  syntheticGroups,
  syntheticHealth,
  syntheticHolders,
  syntheticHost,
  syntheticRunRecord,
  syntheticSlot,
  syntheticVolumes,
} from "./host-monitor-synthetic";
import { createHostServices, type HostServicesAudit, type HostServicesPause } from "./host-services";
import {
  createExampleHelper,
  createExampleHost,
  createExampleProvider,
  exampleServiceCards,
} from "./host-services-example";

// "auto" is only ever used here with a provider of the test's own (or null) and
// with readers of its own for the disks, the network, the control groups and the health,
// so that no test looks for a real card or reads the machine's mounts, counters, groups
// and sensors.

const T0 = 1_800_000_000_000;
const INTERVAL = 5_000;
const GIB = 1024 ** 3;

const HOST: Omit<HostReading, keyof HostFlows> = {
  cpuPercent: 12,
  memoryUsedBytes: 8 * GIB,
  memoryTotalBytes: 64 * GIB,
  load1: 1.5,
};
const FLOWS: HostFlows = {
  diskReadBytesPerS: 2 * GIB,
  diskWrittenBytesPerS: 0,
  netReceivedBytesPerS: 1_000,
  netSentBytesPerS: 250,
};
const NO_FLOWS: HostFlows = {
  diskReadBytesPerS: null,
  diskWrittenBytesPerS: null,
  netReceivedBytesPerS: null,
  netSentBytesPerS: null,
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

/** What an answer says of the pauses where no pause file is set. cardsStopped: by default as when the reader has ended with the pause. */
const pausedBySwitch = (switchSinceMs: number | null, cardsStopped = switchSinceMs !== null): HostPaused => ({
  switchSinceMs,
  fileSinceMs: null,
  file: "none",
  stillOpen: [],
  cardsStopped,
  fileEndedMs: null,
  switchEndedMs: null,
});

/** The reference of a run as the design has it, worked out without the monitor's own function. */
const refOf = (key: string) => createHash("sha256").update(key).digest("hex").slice(0, 12);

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
    holdersEveryMs: () => run!.holdersEveryMs,
    deliverHolders: (holders: HostHolders | null) => run!.onHolders!(holders),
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
      readFlows: () => NO_FLOWS,
      readVolumes: async () => null,
      createGroups: () => async () => null,
      createHealth: () => ({ read: () => new Promise(() => {}) }),
      logFailure: (tag, message) => failures.push(`${tag}: ${message}`),
      ...clock.deps,
      ...over,
    });
  const monitor = build();
  const summary = () => on(monitor.summary({ mayQuiet: true }));
  return { clock, failures, monitor, build, summary };
}

/** Somebody who may act, and a trail that keeps nothing: what the rows say is tested beside the service. */
const PERSON = { id: "person-1", mayAct: true, whyNot: null, auditActorId: "person-1" };
const NO_TRAIL: HostServicesAudit = { write: () => {}, of: () => [], allowedSince: () => [] };

/** The part "services" over an example host of its own. */
function exampleServices(now: () => number) {
  const host = createExampleHost({ now });
  // No measurement of the example stands against a start here.
  host.world.signs.byClock = false;
  const helper = createExampleHelper({ host, now });
  const provider = createExampleProvider(helper);
  /** What every answer of the helper waits for. */
  let until: Promise<void> = Promise.resolve();
  const part: HostServicesPart = {
    create: (ports) =>
      createHostServices({
        ...ports,
        mode: "example",
        audit: NO_TRAIL,
        provider: {
          id: "example",
          async ask(line, limitMs) {
            const answer = await provider.ask(line, limitMs);
            await until;
            return answer;
          },
        },
      }),
    cards: { cards: 2, at: exampleServiceCards(host) },
  };
  return {
    host,
    helper,
    part,
    holdBack: (gate: Promise<void>) => {
      until = gate;
    },
  };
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
    expect(await h.monitor.setQuiet(true)).toEqual({
      requested: true,
      quiet: false,
      quietState: "off",
      quietSinceMs: null,
      saved: false,
      refused: null,
      // There is no reader.
      paused: pausedBySwitch(null, true),
    });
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
      quietState: "off",
      quietSinceMs: null,
      intervalMs: INTERVAL,
      atMs: at,
      stale: false,
      error: null,
      host: { ...syntheticHost(at), ...syntheticFlows(at) },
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
    expect(history.stepS).toBe(6);
    expect(history.series.map((series) => [series.kind, series.limit])).toEqual([
      ["percent", null],
      ["watts", 1200],
      ["percent", null],
    ]);
    expect(history.series[0]!.avg.at(-1)).toBe(gpus[0]!.utilPercent);
    expect(history.series[2]!.avg.at(-1)).toBeCloseTo(syntheticHost(at).cpuPercent!, 1);
    // Example figures never get into the file of the real cards.
    expect(existsSync(join(stateDir, HOST_MONITOR_SYNTHETIC_FILE))).toBe(true);
    expect(existsSync(join(stateDir, HOST_MONITOR_FILE))).toBe(false);

    await h.monitor.stop();
    expect(h.clock.timers.size).toBe(0);
  });

  test("a span of the example cards comes from the minutes, cut at now, with its figures", async () => {
    const h = setup({ mode: "synthetic", gpuProvider: undefined });
    await h.monitor.start();
    h.clock.advance(10 * 60_000);
    const S0 = T0 / 1000;
    const { series, ...rest } = h.monitor.historySpan(["gpu.0.util", "gpus.power"], S0 + 60, S0 + 86_400)!;
    expect(rest).toEqual({
      fromS: S0 + 60,
      toS: S0 + 600,
      stepS: 60,
      t: Array.from({ length: 9 }, (_, i) => S0 + 60 + i * 60),
    });
    expect(series.map(({ key, kind, top, limit }) => [key, kind, top, limit])).toEqual([
      ["gpu.0.util", "percent", 100, null],
      ["gpus.power", "watts", null, 1200],
    ]);
    for (const { avg, max, figures } of series) {
      expect([avg.length, avg.includes(null)]).toEqual([9, false]);
      expect(figures!.coveredS).toBe(540);
      expect(figures!.max).toBeCloseTo(Math.max(...(max as number[])), 1);
      expect(figures!.avg).toBeCloseTo((avg as number[]).reduce((sum, value) => sum + value, 0) / 9, 1);
    }
    await h.monitor.stop();
  });

  test("the caller's right to flip the switch is passed through", async () => {
    const h = setup();
    await h.monitor.start();
    expect(on(h.monitor.summary({ mayQuiet: false })).mayQuiet).toBe(false);
    await h.monitor.stop();
  });
});

describe("totals", () => {
  test("a sum is over the cards that report the figure, and its limit over the same cards", async () => {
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
      memoryTotalBytes: 96 * GIB,
      powerW: 200,
      powerLimitW: 600,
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

  test("a card that reports a figure without its limit is in the sum, and then there is no limit of all", async () => {
    const fake = fakeProvider();
    const h = setup({ gpuProvider: fake.provider });
    await h.monitor.start();
    fake.deliver(
      [
        card(0),
        card(1, { powerW: 150, powerLimitW: null, memoryUsedBytes: 5 * GIB, memoryTotalBytes: null }),
        card(2, { powerW: null, memoryUsedBytes: null }),
      ],
      T0,
    );
    expect(h.summary().totals).toMatchObject({
      memoryUsedBytes: 15 * GIB,
      memoryTotalBytes: null,
      powerW: 250,
      powerLimitW: null,
    });
    // The line of all cards is the sum of the cards' own, which the energy panel compares it with.
    const { series } = h.monitor.history(["gpus.power", "gpu.0.power", "gpu.1.power", "gpu.2.power", "gpus.mem"], 60);
    expect(series.map(({ avg }) => avg.at(-1))).toEqual([250, 100, 150, null, 15 * GIB]);
    expect(series.map(({ top, limit }) => [top, limit])).toEqual([[null, null], [null, 300], [null, null], [null, 300], [null, null]]);
    await h.monitor.stop();
  });

  test("when no card reports a figure, neither the sum nor its limit is there", async () => {
    const fake = fakeProvider();
    const h = setup({ gpuProvider: fake.provider });
    await h.monitor.start();
    fake.deliver([card(0, { powerW: null, memoryUsedBytes: null })], T0);
    expect(h.summary().totals).toMatchObject({
      memoryUsedBytes: null,
      memoryTotalBytes: null,
      powerW: null,
      powerLimitW: null,
    });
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
    expect(await h.monitor.setQuiet(true)).toEqual({
      requested: true,
      quiet: true,
      quietState: "on",
      quietSinceMs: quietAt,
      saved: true,
      refused: null,
      paused: pausedBySwitch(quietAt),
    });
    expect(fake.calls).toEqual(["start", "stop"]);

    // A delivery that was already under way is not taken.
    fake.deliver([card(0, { utilPercent: 99 })], quietAt);
    const before = reads;
    h.clock.advance(10 * INTERVAL);
    expect(reads).toBe(before + 10);
    expect(h.summary()).toMatchObject({
      quiet: true,
      quietState: "on",
      quietSinceMs: quietAt,
      stale: false,
      atMs: T0,
    });

    // A second "pause" keeps the first moment.
    expect((await h.monitor.setQuiet(true)).quietSinceMs).toBe(quietAt);
    expect(await h.monitor.setQuiet(false)).toEqual({
      requested: false,
      quiet: false,
      quietState: "off",
      quietSinceMs: null,
      saved: true,
      refused: null,
      paused: { ...pausedBySwitch(null), switchEndedMs: quietAt + 10 * INTERVAL },
    });
    expect(fake.calls).toEqual(["start", "stop", "start"]);
    await h.monitor.stop();
  });

  test("after a resume the old figures are gone until the reader answers", async () => {
    const fake = fakeProvider();
    const h = setup({ gpuProvider: fake.provider });
    await h.monitor.start();
    fake.deliver([card(0)], T0);
    await h.monitor.setQuiet(true);
    h.clock.advance(3_600_000);
    await h.monitor.setQuiet(false);
    const resumed = h.summary();
    expect(resumed).toMatchObject({ atMs: null, stale: false });
    expect(resumed.gpus).toEqual([
      {
        index: 0,
        name: "Example GPU 48GB",
        utilPercent: null,
        memoryUsedBytes: null,
        memoryTotalBytes: 48 * GIB,
        powerW: null,
        powerLimitW: 300,
        tempC: null,
        tempLimitC: null,
      },
    ]);
    h.clock.advance(3 * INTERVAL);
    expect(h.summary().stale).toBe(false);
    h.clock.advance(1);
    expect(h.summary()).toMatchObject({ atMs: null, stale: true });
    const at = T0 + 3_600_000 + 3 * INTERVAL + 1;
    fake.deliver([card(0)], at);
    expect(h.summary()).toMatchObject({ atMs: at, stale: false });
    expect(h.summary().gpus[0]!.utilPercent).toBe(50);

    // The same when the whole monitor starts again.
    await h.monitor.stop();
    await h.monitor.start();
    expect(h.summary()).toMatchObject({ atMs: null, stale: false });
    expect(h.summary().gpus[0]).toMatchObject({ utilPercent: null, memoryTotalBytes: 48 * GIB });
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
      memoryTotalBytes: null,
      powerW: null,
      powerLimitW: null,
      hottestC: null,
      hottestIndex: null,
    });

    // A chart of the past still has its top and its line; not one of all cards when a card has no limit.
    expect(
      second.monitor
        .history(["gpus.mem", "gpus.power", "gpu.0.power"], 60)
        .series.map((series) => [series.top, series.limit]),
    ).toEqual([
      [96 * GIB, null],
      [null, null],
      [null, 250],
    ]);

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
    const store = createHostMonitorStore({ dir: stateDir, intervalMs: INTERVAL });
    store.writeState("cards", "{broken");
    store.close();
    const h = setup({ gpuProvider: fakeProvider().provider });
    await h.monitor.start();
    expect(h.summary()).toMatchObject({ gpus: [], quiet: false });
    await h.monitor.stop();
  });

  /** A provider whose stop ends only when the test says so. */
  function lateProvider() {
    const fake = fakeProvider();
    const ends: Array<{ ok: () => void; broken: () => void }> = [];
    fake.provider.stop = () => {
      fake.calls.push("stop");
      return new Promise((resolve, reject) => {
        ends.push({
          ok: () => {
            fake.calls.push("gone");
            resolve();
          },
          broken: () => reject(new Error("broken stop")),
        });
      });
    };
    return { ...fake, end: () => ends.shift()! };
  }

  test("stopping, stopped and failed are told apart", async () => {
    const fake = lateProvider();
    const h = setup({ gpuProvider: fake.provider });
    await h.monitor.start();
    fake.fail("exited");
    expect(h.summary()).toMatchObject({ quiet: false, quietState: "off", error: "exited" });

    const pausing = h.monitor.setQuiet(true);
    expect(h.summary()).toMatchObject({
      quiet: true,
      quietState: "stopping",
      error: "still stopping",
    });
    fake.end().ok();
    expect(await pausing).toMatchObject({ quiet: true, quietState: "on", saved: true });
    expect(h.summary()).toMatchObject({ quiet: true, quietState: "on", error: null });

    await h.monitor.setQuiet(false);
    const failing = h.monitor.setQuiet(true);
    fake.end().broken();
    expect(await failing).toMatchObject({ quiet: true, quietState: "failed", saved: true });
    expect(h.summary()).toMatchObject({ quiet: true, quietState: "failed", error: "cannot stop" });
    expect(h.failures.at(-1)).toBe("host-monitor: the card reader could not be stopped");

    // Asking once more tries once more.
    const again = h.monitor.setQuiet(true);
    expect(h.summary().quietState).toBe("stopping");
    fake.end().ok();
    expect(await again).toMatchObject({ quietState: "on" });
    expect(h.summary().error).toBeNull();
    await h.monitor.stop();
  });

  test("the answer waits for the reader's end only so long, and then says stopping", async () => {
    const fake = lateProvider();
    const h = setup({ gpuProvider: fake.provider, stopWaitMs: 3_000 });
    await h.monitor.start();
    const timers = h.clock.timers.size;
    let answer: unknown = null;
    const pausing = h.monitor.setQuiet(true).then((result) => {
      answer = result;
    });
    h.clock.advance(2_999);
    await Promise.resolve();
    expect(answer).toBeNull();
    h.clock.advance(1);
    await pausing;
    expect(answer).toEqual({
      requested: true,
      quiet: true,
      quietState: "stopping",
      quietSinceMs: T0,
      saved: true,
      refused: null,
      paused: pausedBySwitch(T0, false),
    });
    expect(h.clock.timers.size).toBe(timers);
    // It ends after all: now, and only now, the pause is confirmed.
    fake.end().ok();
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(h.summary()).toMatchObject({ quietState: "on", error: null });
    await h.monitor.stop();
  });

  test("many flips during one stop share it, and only the newest wish is carried out", async () => {
    const fake = lateProvider();
    const h = setup({ gpuProvider: fake.provider });
    await h.monitor.start();
    const flips = [];
    for (let i = 0; i <= 50; i++) flips.push(h.monitor.setQuiet(i % 2 === 0));
    expect(fake.calls).toEqual(["start", "stop"]);
    flips.push(h.monitor.setQuiet(false));
    // Resumed, but the old reader is still there and its end is awaited.
    expect(h.summary()).toMatchObject({
      quiet: false,
      quietState: "off",
      stale: false,
      error: "still stopping",
    });
    fake.end().ok();
    const results = await Promise.all(flips);
    expect(fake.calls).toEqual(["start", "stop", "gone", "start"]);
    expect(results.at(-1)).toMatchObject({ quiet: false, quietState: "off", saved: true });
    expect(h.summary().error).toBeNull();
    const stopping = h.monitor.stop();
    fake.end().ok();
    await stopping;
  });

  test("a stop of the monitor asks the reader at once and waits for its end", async () => {
    const fake = lateProvider();
    const h = setup({ gpuProvider: fake.provider });
    await h.monitor.start();
    let ended = false;
    const stopping = h.monitor.stop().then(() => {
      ended = true;
    });
    // Before anything was awaited: an exit right now has already sent the kill.
    expect(fake.calls).toEqual(["start", "stop"]);
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(ended).toBe(false);
    expect(h.summary().error).toBe("still stopping");
    fake.end().ok();
    await stopping;
    expect(h.summary().error).toBeNull();
    expect(h.clock.timers.size).toBe(0);
  });

  /** Lets time pass in small steps, with everything that waits for it. */
  async function pass(clock: ReturnType<typeof fakeClock>, ms: number) {
    for (let left = ms; left > 0; left -= 50) {
      await new Promise((resolve) => setTimeout(resolve, 0));
      clock.advance(Math.min(50, left));
    }
    await new Promise((resolve) => setTimeout(resolve, 0));
  }

  test("a reader that cannot be stopped holds the monitor's stop for the whole wait, and is asked again", async () => {
    for (const refuse of [
      () => Promise.reject(new Error("broken stop")),
      () => {
        throw new Error("broken stop");
      },
    ]) {
      const fake = fakeProvider();
      fake.provider.stop = () => {
        fake.calls.push("stop");
        return refuse();
      };
      const h = setup({ gpuProvider: fake.provider, stopWaitMs: 3_000 });
      await h.monitor.start();
      let ended = false;
      const stopping = h.monitor.stop().then(() => {
        ended = true;
      });
      await pass(h.clock, 2_950);
      expect(ended).toBe(false);
      expect(fake.calls.filter((call) => call === "stop").length).toBeGreaterThan(3);
      await pass(h.clock, 50);
      await stopping;
      expect(h.failures.at(-1)).toBe("host-monitor: the card reader had not ended after 3000 ms");
      expect(h.clock.timers.size).toBe(0);
    }
  });

  test("a stop that works at a later try ends the wait", async () => {
    const fake = lateProvider();
    const h = setup({ gpuProvider: fake.provider, stopWaitMs: 3_000 });
    await h.monitor.start();
    // It failed already during a pause; the monitor's stop asks once more.
    const pausing = h.monitor.setQuiet(true);
    fake.end().broken();
    expect((await pausing).quietState).toBe("failed");
    let ended = false;
    const stopping = h.monitor.stop().then(() => {
      ended = true;
    });
    fake.end().broken();
    await pass(h.clock, 1_000);
    expect(ended).toBe(false);
    fake.end().ok();
    await stopping;
    expect(h.summary().error).toBeNull();
    expect(h.clock.timers.size).toBe(0);
  });

  test("a reader that never ends holds the monitor's stop for the wait, not longer", async () => {
    const fake = lateProvider();
    const h = setup({ gpuProvider: fake.provider, stopWaitMs: 3_000 });
    await h.monitor.start();
    const stopping = h.monitor.stop();
    await pass(h.clock, 3_000);
    await stopping;
    expect(fake.calls).toEqual(["start", "stop"]);
    expect(h.failures.at(-1)).toBe("host-monitor: the card reader had not ended after 3000 ms");
  });

  test("each of two overlapping requests is told whether its own wish was saved", async () => {
    const fake = lateProvider();
    let broken = false;
    const createStore: typeof createHostMonitorStore = (opts) => {
      const store = createHostMonitorStore(opts);
      return {
        ...store,
        writeState: (key, value) => {
          if (broken) throw new Error("disk full");
          store.writeState(key, value);
        },
      };
    };
    const h = setup({ gpuProvider: fake.provider, createStore });
    await h.monitor.start();
    const pausing = h.monitor.setQuiet(true);
    broken = true;
    const resuming = h.monitor.setQuiet(false);
    fake.end().ok();
    const now = { quiet: false, quietState: "off" as const, quietSinceMs: null, refused: null, paused: { ...pausedBySwitch(null), switchEndedMs: T0 } };
    expect(await pausing).toEqual({ requested: true, saved: true, ...now });
    expect(await resuming).toEqual({ requested: false, saved: false, ...now });
    const stopping = h.monitor.stop();
    fake.end().ok();
    await stopping;

    // The file still holds the pause, as the second answer said.
    const next = setup({ gpuProvider: fakeProvider().provider });
    await next.monitor.start();
    expect(next.summary().quiet).toBe(true);
    await next.monitor.stop();
  });

  test("a stop of the monitor during a pause that hangs waits for the same stop", async () => {
    const fake = lateProvider();
    const h = setup({ gpuProvider: fake.provider });
    await h.monitor.start();
    const pausing = h.monitor.setQuiet(true);
    const stopping = h.monitor.stop();
    expect(fake.calls).toEqual(["start", "stop"]);
    fake.end().ok();
    await Promise.all([pausing, stopping]);
    expect(fake.calls).toEqual(["start", "stop", "gone"]);
  });

  test("a state that was not saved is told, and asking again repairs it", async () => {
    const fake = fakeProvider();
    let broken = true;
    const createStore: typeof createHostMonitorStore = (opts) => {
      const store = createHostMonitorStore(opts);
      return {
        ...store,
        writeState: (key, value) => {
          if (broken) throw new Error("disk full");
          store.writeState(key, value);
        },
      };
    };
    const h = setup({ gpuProvider: fake.provider, createStore });
    await h.monitor.start();
    expect(await h.monitor.setQuiet(true)).toEqual({
      requested: true,
      quiet: true,
      quietState: "on",
      quietSinceMs: T0,
      saved: false,
      refused: null,
      paused: pausedBySwitch(T0),
    });
    // In force all the same.
    expect(fake.calls).toEqual(["start", "stop"]);
    broken = false;
    h.clock.advance(1_000);
    expect(await h.monitor.setQuiet(true)).toMatchObject({ quietSinceMs: T0, saved: true });
    await h.monitor.stop();

    const next = setup({ gpuProvider: fake.provider });
    await next.monitor.start();
    expect(next.summary()).toMatchObject({ quiet: true, quietState: "on", quietSinceMs: T0 });
    await next.monitor.stop();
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
    // Kept in memory only, so no answer may claim that it was written down.
    expect(await h.monitor.setQuiet(false)).toMatchObject({ quiet: false, saved: false });
    expect(fake.calls).toEqual(["start"]);
    await h.monitor.stop();
  });

  test("the example cards and the real ones have a switch and a history of their own", async () => {
    const example = setup({ mode: "synthetic", gpuProvider: undefined });
    await example.monitor.start();
    await example.monitor.setQuiet(true);
    await example.monitor.stop();
    const real = setup({ gpuProvider: fakeProvider().provider });
    await real.monitor.start();
    expect(real.summary()).toMatchObject({ quiet: false, gpus: [] });
    expect(real.monitor.history(["gpus.util"], 172_800).series[0]!.avg.some((v) => v !== null)).toBe(false);
    await real.monitor.stop();
  });
});

describe("who holds the cards", () => {
  const holder: HostHolder = {
    id: "p:42:4200",
    kind: "process",
    container: null,
    account: "demo",
    own: true,
    startedAtS: 1_700_000_000,
    engine: null,
    model: null,
    program: "python",
    settings: [],
    enginePort: null,
    enginePage: false,
    cards: [{ index: 0, memoryUsedBytes: 10 * GIB, processes: 1 }],
  };
  const listAt = (atMs: number, list: HostHolder[] = [holder]): HostHolders => ({ atMs, list });

  test("asked for every 15 seconds, or with every sample when those are rarer", async () => {
    for (const [intervalMs, every] of [
      [1_000, 15_000],
      [5_000, 15_000],
      [60_000, 60_000],
    ] as const) {
      const fake = fakeProvider();
      const h = setup({ gpuProvider: fake.provider, intervalMs });
      await h.monitor.start();
      expect(fake.holdersEveryMs()).toBe(every);
      await h.monitor.stop();
    }
  });

  test("not known before the first list; the newest one counts, an empty one too", async () => {
    const fake = fakeProvider();
    const h = setup({ gpuProvider: fake.provider });
    await h.monitor.start();
    fake.deliver([card(0)], T0);
    expect(h.summary().holders).toBeNull();
    fake.deliverHolders(listAt(T0));
    expect(h.summary().holders).toEqual(listAt(T0));
    fake.deliverHolders(listAt(T0 + 1, []));
    expect(h.summary().holders).toEqual(listAt(T0 + 1, []));
    await h.monitor.stop();
    expect(h.summary().holders).toBeNull();
  });

  test("not known after a read that failed, until the next list", async () => {
    const fake = fakeProvider();
    const h = setup({ gpuProvider: fake.provider });
    await h.monitor.start();
    fake.deliverHolders(listAt(T0));
    fake.fail("process list: timeout");
    fake.deliverHolders(null);
    expect(h.summary()).toMatchObject({ holders: null, error: "process list: timeout" });
    fake.deliverHolders(listAt(T0 + 1));
    expect(h.summary().holders).toEqual(listAt(T0 + 1));
    await h.monitor.stop();
  });

  test("a list older than three of its intervals is no longer true", async () => {
    const fake = fakeProvider();
    const h = setup({ gpuProvider: fake.provider });
    await h.monitor.start();
    fake.deliverHolders(listAt(T0));
    h.clock.advance(45_000);
    expect(h.summary().holders).not.toBeNull();
    h.clock.advance(1);
    expect(h.summary().holders).toBeNull();
    await h.monitor.stop();
  });

  test("not known from the moment a pause is asked for until the reader answers again", async () => {
    const fake = fakeProvider();
    let end!: { ok: () => void; broken: () => void };
    fake.provider.stop = () =>
      new Promise((resolve, reject) => {
        end = { ok: resolve, broken: () => reject(new Error("broken stop")) };
      });
    const h = setup({ gpuProvider: fake.provider });
    await h.monitor.start();
    fake.deliverHolders(listAt(T0));

    const pausing = h.monitor.setQuiet(true);
    expect(h.summary()).toMatchObject({ quietState: "stopping", holders: null });
    fake.deliverHolders(listAt(T0));
    expect(h.summary().holders).toBeNull();
    end.broken();
    expect((await pausing).quietState).toBe("failed");
    expect(h.summary().holders).toBeNull();
    const again = h.monitor.setQuiet(true);
    end.ok();
    expect((await again).quietState).toBe("on");
    expect(h.summary().holders).toBeNull();

    // Resumed: the list from before the pause does not come back.
    await h.monitor.setQuiet(false);
    expect(h.summary().holders).toBeNull();
    fake.deliverHolders(listAt(T0));
    expect(h.summary().holders).not.toBeNull();
    const stopping = h.monitor.stop();
    expect(h.summary().holders).toBeNull();
    end.ok();
    await stopping;
  });

  test("a host without cards has no list", async () => {
    const h = setup();
    await h.monitor.start();
    h.clock.advance(60_000);
    expect(h.summary().holders).toBeNull();
    await h.monitor.stop();
  });

  test("the example provider's holders reach the summary", async () => {
    const h = setup({ mode: "synthetic", gpuProvider: undefined });
    await h.monitor.start();
    // T0 is the start of a cycle.
    h.clock.advance(10 * 60_000);
    const at = T0 + 10 * 60_000;
    expect(h.summary().holders).toEqual({ atMs: at, list: syntheticHolders(at) });
    expect(h.summary().holders!.list).toHaveLength(3);
    h.clock.advance(7 * 60_000);
    expect(h.summary().holders!.list).toEqual([]);
    await h.monitor.stop();
    expect(h.clock.timers.size).toBe(0);
  });
});

describe("the engines' own figures", () => {
  const S0 = T0 / 1000;
  const holder = (id: string, port: number, over: Partial<HostHolder> = {}): HostHolder => ({
    id,
    kind: "container",
    container: id.slice(2),
    account: "root",
    own: false,
    startedAtS: S0 - 60,
    engine: "vLLM",
    model: "example-org/example-model",
    program: "vllm",
    // The port inside its container: nobody asks that one.
    settings: [{ name: "port", value: "8999" }],
    enginePort: port,
    enginePage: true,
    cards: [{ index: 0, memoryUsedBytes: 10 * GIB, processes: 1 }],
    ...over,
  });
  const page = (tokens: number) =>
    ["num_requests_running 4", "num_requests_waiting 1", "kv_cache_usage_perc 0.5", `generation_tokens_total ${tokens}`]
      .map((line) => `vllm:${line}\n`)
      .join("");
  const settle = () => new Promise((resolve) => setTimeout(resolve, 0));

  /** Pages with 100 tokens a second, by the test's clock; held back while hold is true. */
  function engines(over: Partial<Parameters<typeof createHostMonitor>[0]> = {}) {
    const fake = fakeProvider();
    const requests: Array<{ port: number; signal: AbortSignal; answer: () => void }> = [];
    const state = { hold: false, broken: false };
    const h = setup({
      gpuProvider: fake.provider,
      engines: "auto",
      engineClock: () => h.clock.deps.now() - T0,
      fetchEnginePage: (port, signal) => {
        const text = page((h.clock.deps.now() - T0) / 10);
        return new Promise((resolve, reject) => {
          const answer = () => (state.broken ? reject(new Error("broken")) : resolve(text));
          requests.push({ port, signal, answer });
          if (!state.hold) answer();
        });
      },
      ...over,
    });
    const deliver = async (...list: HostHolder[]) => {
      fake.deliverHolders({ atMs: h.clock.deps.now(), list });
      await settle();
    };
    return { ...h, fake, requests, state, deliver };
  }

  test("off unless it is asked for: no request, and the summary says that nothing is read", async () => {
    for (const over of [{ engines: undefined }, { engines: "off" as const }]) {
      const h = engines(over);
      await h.monitor.start();
      await h.deliver(holder("c:a", 8000));
      expect(h.summary().holders).not.toBeNull();
      expect(h.summary().engines).toBeNull();
      expect(h.requests).toEqual([]);
      await h.monitor.stop();
    }
  });

  test("the reader of real cards tells the engines' ports exactly when the engines are read", async () => {
    for (const [engines, enginePorts] of [["auto", true], ["off", false], [undefined, false]] as const) {
      const asked: unknown[] = [];
      const h = setup({
        gpuProvider: undefined,
        engines,
        createCardReader: (opts) => {
          asked.push(opts.enginePorts);
          return null;
        },
      });
      expect(asked).toEqual([enginePorts]);
      expect(h.summary().provider).toBe("none");
    }
    // The example provider reads no process at all.
    setup({
      mode: "synthetic",
      gpuProvider: undefined,
      engines: "auto",
      createCardReader: () => {
        throw new Error("no reader of real cards here");
      },
    });
  });

  test("an engine whose port on this server is not known is not asked, whatever its command line says", async () => {
    const h = engines();
    await h.monitor.start();
    await h.deliver({ ...holder("c:a", 8000), enginePort: null });
    expect(h.requests).toEqual([]);
    expect(h.summary().engines).toEqual([]);
    await h.monitor.stop();
  });

  test("a concern about an engine says whether its page was asked and did not answer, or was not asked", async () => {
    let answers = true;
    // One request waits, and the count of tokens stands still.
    const h = engines({ fetchEnginePage: async () => (answers ? page(5) : null) });
    await h.monitor.start();
    const lists = async (count: number, over: Partial<HostHolder> = {}) => {
      for (let i = 0; i < count; i++) {
        h.clock.advance(15_000);
        await h.deliver(holder("c:a", 8000, over));
      }
      // The stand-in for the cards' reader gives no cards, which is a concern of its own.
      const told = h.summary().watch!.concerns.filter(({ kind }) => kind === "engine-waiting");
      return told.map(({ kind, noFigures }) => [kind, noFigures]);
    };
    expect(await lists(10)).toEqual([["engine-waiting", undefined]]);
    answers = false;
    expect(await lists(9)).toEqual([["engine-waiting", undefined]]);
    expect(await lists(1)).toEqual([["engine-waiting", "unanswered"]]);
    expect(await lists(1, { enginePort: null })).toEqual([["engine-waiting", "unknown"]]);
    expect(await lists(1)).toEqual([["engine-waiting", "unanswered"]]);
    await h.monitor.stop();
  });

  test("read right after each list, and at no other time", async () => {
    const h = engines();
    await h.monitor.start();
    expect(h.summary().engines).toBeNull();
    h.clock.advance(60_000);
    expect(h.requests).toEqual([]);
    await h.deliver(holder("c:a", 8000), holder("c:b", 8001, { engine: "llama.cpp" }));
    expect(h.requests.map(({ port }) => port)).toEqual([8000]);
    const first = {
      holderId: "c:a",
      port: 8000,
      atMs: T0 + 60_000,
      requestsRunning: 4,
      requestsWaiting: 1,
      tokensOutPerS: null,
      tokensInPerS: null,
      firstTokenS: null,
      cachePercent: 50,
      tokensOutTotal: 6_000,
      tokensOutGrowth: null,
    };
    expect(h.summary().engines).toEqual([first]);
    h.clock.advance(15_000);
    expect(h.requests).toHaveLength(1);
    await h.deliver(holder("c:a", 8000));
    expect(h.summary().engines).toEqual([
      { ...first, atMs: T0 + 75_000, tokensOutPerS: 100, tokensOutTotal: 7_500, tokensOutGrowth: 1_500 },
    ]);
    await h.monitor.stop();
    expect(h.summary().engines).toBeNull();
  });

  test("not known while the holders are not; none where no engine has a page", async () => {
    const h = engines();
    await h.monitor.start();
    await h.deliver();
    expect(h.summary().engines).toEqual([]);
    await h.deliver(holder("c:a", 8000));
    expect(h.summary().engines).toHaveLength(1);
    h.fake.deliverHolders(null);
    expect(h.summary().engines).toBeNull();
    expect(h.requests).toHaveLength(1);
    // The next list does not bring the old figures back.
    h.state.hold = true;
    await h.deliver(holder("c:a", 8000));
    expect(h.summary().engines).toEqual([]);
    await h.monitor.stop();
  });

  test("during a round the figures of the last one stand, of those who are still there and not for ever", async () => {
    const h = engines();
    await h.monitor.start();
    await h.deliver(holder("c:a", 8000), holder("c:b", 8001));
    h.state.hold = true;
    h.clock.advance(15_000);
    await h.deliver(holder("c:b", 8001));
    expect(h.summary().engines).toMatchObject([{ holderId: "c:b", atMs: T0 }]);
    h.clock.advance(15_000);
    await h.deliver(holder("c:b", 8001));
    // The new list has ended the round: never two requests at once to that engine.
    expect(h.requests.map(({ port, signal }) => [port, signal.aborted])).toEqual([
      [8000, false],
      [8001, false],
      [8001, true],
      [8001, false],
    ]);
    expect(h.summary().engines).toMatchObject([{ holderId: "c:b", atMs: T0 }]);
    // Nor of one that is on another port by now.
    await h.deliver(holder("c:b", 8002));
    expect(h.summary().engines).toEqual([]);
    await h.deliver(holder("c:b", 8001));
    expect(h.summary().engines).toHaveLength(1);
    h.clock.advance(15_001);
    await h.deliver(holder("c:b", 8001));
    expect(h.summary().engines).toEqual([]);
    await h.monitor.stop();
  });

  test("what a round brings for a holder that has gone meanwhile is neither told nor recorded", async () => {
    const h = engines();
    await h.monitor.start();
    h.clock.advance(15_000);
    h.state.hold = true;
    await h.deliver(holder("c:a", 8000), holder("c:b", 8001));
    h.clock.advance(1_000);
    await h.deliver(holder("c:b", 8001));
    for (const { answer } of h.requests) answer();
    await settle();
    expect(h.summary().engines).toMatchObject([{ holderId: "c:b", requestsRunning: 4 }]);
    const { series } = h.monitor.history(["engine.8000.running", "engine.8001.running"], 60);
    expect(series.map(({ avg }) => avg.some((value) => value !== null))).toEqual([false, true]);
    expect(h.monitor.runs(60).runs.map(({ id, usage }) => [id, usage!.tokensOut])).toEqual([
      ["c:a", null],
      // Read after the newer list: the round before it was ended.
      ["c:b", 1_600],
    ]);
    // Nor when the newest list could not be read.
    h.clock.advance(15_000);
    await h.deliver(holder("c:b", 8001));
    h.fake.deliverHolders(null);
    h.requests.at(-1)!.answer();
    await settle();
    await h.deliver(holder("c:b", 8001));
    expect(h.summary().engines).toEqual([]);
    await h.monitor.stop();
  });

  test("a round that ends just as a newer list comes puts nothing under a port its holder has left", async () => {
    // The list comes one step later each time, so that one of them falls between
    // the end of the round and the taking of its figures.
    for (let steps = 0; steps < 30; steps++) {
      let newer = false;
      const late: string[] = [];
      const h = engines({
        stateDir: join(stateDir, String(steps)),
        createStore: (opts) => {
          const store = createHostMonitorStore({ ...opts, dir: null });
          return {
            ...store,
            record: (atMs, values) => {
              if (newer) late.push(...Object.keys(values).filter((key) => key.startsWith("engine.")));
              store.record(atMs, values);
            },
          };
        },
      });
      await h.monitor.start();
      h.state.hold = true;
      await h.deliver(holder("c:a", 8000));
      h.requests[0]!.answer();
      for (let i = 0; i < steps; i++) await Promise.resolve();
      newer = true;
      await h.deliver(holder("c:a", 8001));
      expect([steps, late]).toEqual([steps, []]);
      await h.monitor.stop();
    }
  });

  test("a list that could not be read ends the round as well, and nothing it counted is lost", async () => {
    const h = engines();
    await h.monitor.start();
    h.clock.advance(10_000);
    await h.deliver(holder("c:a", 8000));
    h.state.hold = true;
    h.clock.advance(15_000);
    await h.deliver(holder("c:a", 8000));
    h.fake.deliverHolders(null);
    expect(h.requests[1]!.signal.aborted).toBe(true);
    h.requests[1]!.answer();
    await settle();
    h.state.hold = false;
    h.clock.advance(15_000);
    await h.deliver(holder("c:a", 8000));
    // Grown since the read that was taken, not since the one that was not.
    expect(h.summary().engines).toMatchObject([{ tokensOutPerS: 100, tokensOutTotal: 4_000, tokensOutGrowth: 3_000 }]);
    expect(h.monitor.runs(60).runs).toMatchObject([{ usage: { tokensOut: 4_000 } }]);
    await h.monitor.stop();
  });

  test.each([
    ["stopped answering", true],
    ["goes on answering", false],
  ])("a run still going whose engine %s while its cards go on", async (_name, broken) => {
    const h = engines();
    await h.monitor.start();
    for (let i = 0; i < 6; i++) {
      h.clock.advance(15_000);
      h.state.broken = broken && i >= 2;
      h.fake.deliver([card(0)], h.clock.deps.now());
      await h.deliver(holder("c:a", 8000));
    }
    expect(h.monitor.runs(3600).runs).toMatchObject([
      { endedAtS: null, usage: { powerW: 100, tokensOut: broken ? 3_000 : 9_000, tokensOutMore: broken } },
    ]);
    await h.monitor.stop();
  });

  test("two processes of one engine: both are told its figures, and the history has its rate once", async () => {
    /** Every time a rate was recorded under the port, and the rate. */
    const recorded: Array<[afterMs: number, rate: number | null]> = [];
    const h = engines({
      createStore: (opts) => {
        const store = createHostMonitorStore(opts);
        return {
          ...store,
          record: (atMs, values) => {
            if ("engine.8000.out" in values) recorded.push([atMs - T0, values["engine.8000.out"]!]);
            store.record(atMs, values);
          },
        };
      },
    });
    const process = (id: string) => holder(id, 8000, { kind: "process", container: null });
    await h.monitor.start();
    const rates = () => h.summary().engines!.map((each) => [each.holderId, each.tokensOutPerS]);
    const next = async (...ids: string[]) => {
      await h.deliver(...ids.map(process));
      h.clock.advance(15_000);
    };
    await next("p:1:1", "p:2:1");
    await next("p:1:1", "p:2:1");
    expect(rates()).toEqual([["p:1:1", 100], ["p:2:1", 100]]);
    expect(recorded).toEqual([[0, null], [15_000, 100]]);
    expect(h.requests).toHaveLength(2);
    // One that joins has no rate, and neither has the page: a first read for all of them.
    await next("p:1:1", "p:2:1", "p:3:1");
    expect(rates().map(([, rate]) => rate)).toEqual([null, null, null]);
    await next("p:1:1", "p:2:1", "p:3:1");
    expect(rates().map(([, rate]) => rate)).toEqual([100, 100, 100]);
    expect(recorded.slice(2)).toEqual([[30_000, null], [45_000, 100]]);
    await h.monitor.stop();
  });

  test("a page that fails takes its engine's figures away and reaches nobody", async () => {
    const h = engines();
    await h.monitor.start();
    await h.deliver(holder("c:a", 8000));
    h.state.broken = true;
    h.clock.advance(15_000);
    await h.deliver(holder("c:a", 8000));
    expect(h.summary()).toMatchObject({ engines: [], error: null });
    expect(h.summary().holders!.list).toHaveLength(1);
    expect(h.failures).toEqual([]);
    await h.monitor.stop();
  });

  test("never asked in any state of the pause but off, and a request in flight is abandoned at once", async () => {
    let end!: { ok: () => void; broken: () => void };
    const h = engines();
    h.fake.provider.stop = () =>
      new Promise((resolve, reject) => {
        end = { ok: resolve, broken: () => reject(new Error("broken stop")) };
      });
    await h.monitor.start();
    h.state.hold = true;
    await h.deliver(holder("c:a", 8000));
    expect(h.requests).toHaveLength(1);
    expect(h.requests[0]!.signal.aborted).toBe(false);

    const pausing = h.monitor.setQuiet(true);
    expect(h.requests[0]!.signal.aborted).toBe(true);
    expect(h.summary()).toMatchObject({ quietState: "stopping", engines: null });
    await h.deliver(holder("c:a", 8000));
    end.broken();
    expect((await pausing).quietState).toBe("failed");
    await h.deliver(holder("c:a", 8000));
    expect(h.summary().engines).toBeNull();
    const again = h.monitor.setQuiet(true);
    end.ok();
    // The reader has ended, and the abandoned request has not let go yet.
    expect((await again).quietState).toBe("stopping");
    await h.deliver(holder("c:a", 8000));
    h.clock.advance(600_000);
    // An answer that comes after all is not taken.
    h.requests[0]!.answer();
    await settle();
    expect(h.summary().quietState).toBe("on");
    expect(h.summary().engines).toBeNull();
    expect(h.requests).toHaveLength(1);
    expect(h.monitor.history(["engine.8000.running"], 3600).series[0]!.avg.every((value) => value === null)).toBe(true);

    // Resumed: a first read, with no rate over the pause.
    h.state.hold = false;
    await h.monitor.setQuiet(false);
    expect(h.requests).toHaveLength(1);
    await h.deliver(holder("c:a", 8000));
    expect(h.requests).toHaveLength(2);
    expect(h.summary().engines).toMatchObject([{ requestsRunning: 4, tokensOutPerS: null }]);

    // The monitor's own stop abandons them too.
    h.state.hold = true;
    await h.deliver(holder("c:a", 8000));
    const stopping = h.monitor.stop();
    expect(h.requests[2]!.signal.aborted).toBe(true);
    end.ok();
    await stopping;
    await h.deliver(holder("c:a", 8000));
    expect(h.requests).toHaveLength(3);
  });

  test.each([
    ["a monitor that starts paused asks nothing", true, { quietState: "on", calls: [], asked: [] }],
    ["the same one without the pause does", false, { quietState: "off", calls: ["start"], asked: [8000] }],
  ])("%s", async (_name, paused, expected) => {
    const h = engines();
    // A reader that has a list with an engine at once, should it ever be started.
    const { start } = h.fake.provider;
    h.fake.provider.start = (opts) => {
      start(opts);
      opts.onHolders!({ atMs: h.clock.deps.now(), list: [holder("c:a", 8000)] });
    };
    await h.monitor.start();
    await h.monitor.setQuiet(paused);
    await h.monitor.stop();
    await settle();
    h.requests.length = 0;
    h.fake.calls.length = 0;
    const next = h.build();
    await next.start();
    h.clock.advance(15_000);
    await settle();
    expect({
      quietState: on(next.summary({ mayQuiet: true })).quietState,
      calls: h.fake.calls,
      asked: h.requests.map(({ port }) => port),
    }).toEqual({ ...expected, quietState: expected.quietState as QuietState });
    await next.stop();
  });

  test("every round goes into the history, and a run is told what its engine wrote", async () => {
    const h = engines();
    await h.monitor.start();
    for (let i = 0; i < 21; i++) {
      h.fake.deliver([card(0)], h.clock.deps.now());
      await h.deliver(holder("c:a", 8000), holder("c:b", 8001, { engine: "llama.cpp" }));
      h.clock.advance(15_000);
    }
    const keys = ["out", "in", "running", "waiting", "first", "cache"].map((figure) => `engine.8000.${figure}`);
    const { series } = h.monitor.history(keys, 240);
    expect(series.map(({ kind, avg }) => [kind, [...new Set(avg)]])).toEqual([
      ["tokens", [100]],
      ["tokens", [null]],
      ["requests", [4]],
      ["requests", [1]],
      ["seconds", [null]],
      ["percent", [50]],
    ]);
    expect(h.monitor.history(["engine.8001.running"], 240).series[0]!.avg.every((value) => value === null)).toBe(true);

    await h.deliver();
    const [run, other] = h.monitor.runs(3600).runs;
    // 315 seconds, and no rate from the first read.
    expect(run!.usage!.lengthS).toBe(315);
    expect(run!.usage!.tokensOutPerS).toBe(100);
    // The engine's own count at the last list the run was in.
    expect(run!.usage).toMatchObject({ tokensOut: 30_000, tokensOutMore: false });
    expect(other!.usage).toMatchObject({ tokensOut: null, tokensOutPerS: null, tokensOutMore: false });
    await h.monitor.stop();
  });

  test("a history that cannot be written is logged, and the figures are there", async () => {
    const h = engines({
      createStore: (opts) => {
        const store = createHostMonitorStore({ ...opts, dir: null });
        return {
          ...store,
          record: (atMs, values) => {
            if ("engine.8000.out" in values) throw new Error("disk full");
            store.record(atMs, values);
          },
        };
      },
    });
    await h.monitor.start();
    await h.deliver(holder("c:a", 8000));
    expect(h.summary().engines).toHaveLength(1);
    expect(h.failures).toEqual(["host-monitor: a sample was not recorded"]);
    await h.monitor.stop();
  });

  test("the example provider has figures of its own and never asks, whatever the setting says", async () => {
    for (const engines of ["off", "auto"] as const) {
      const asked: number[] = [];
      const h = setup({
        mode: "synthetic",
        gpuProvider: undefined,
        engines,
        stateDir: join(stateDir, engines),
        fetchEnginePage: async (port) => {
          asked.push(port);
          return page(1);
        },
      });
      await h.monitor.start();
      expect(h.summary().engines).toEqual([]);
      h.clock.advance(10 * 60_000);
      await settle();
      const at = T0 + 10 * 60_000;
      const figures = syntheticEngineFigures({ atMs: at, list: syntheticHolders(at) });
      expect(figures).toHaveLength(1);
      expect(h.summary().engines).toEqual(figures);
      const { avg } = h.monitor.history(["engine.8000.out"], 240).series[0]!;
      expect(avg).not.toContain(null);
      h.clock.advance(7 * 60_000);
      expect(h.summary().engines).toEqual([]);
      await h.monitor.stop();
      expect(asked).toEqual([]);
    }
  });
});

describe("the disks and the network", () => {
  const MINUTE = 60_000;
  const volume = (id: string, fillPercent: number): HostVolume => ({
    id,
    mount: id === "root" ? "/" : `/${id}`,
    totalBytes: 100 * GIB,
    usedBytes: fillPercent * GIB,
    fillPercent,
  });
  const turn = () => new Promise((resolve) => setTimeout(resolve, 0));
  /** The reader of the volumes as a stand-in: list says what is there, null: not to be read. */
  function volumesAt(list: () => HostVolume[] | null) {
    const readAt: number[] = [];
    const read = async (atMs: number): Promise<HostVolumes | null> => {
      readAt.push(atMs - T0);
      const now = list();
      return now && { atMs, list: now };
    };
    return { read, readAt };
  }
  /** Goes on interval by interval, so that what was read arrives in between. */
  async function pass(h: ReturnType<typeof setup>, ms: number, step = INTERVAL) {
    for (let left = ms; left > 0; left -= step) {
      h.clock.advance(Math.min(left, step));
      await turn();
    }
  }

  test("the flows come with every read of the server's own figures", async () => {
    let flows = NO_FLOWS;
    const h = setup({ readFlows: () => flows });
    await h.monitor.start();
    expect(h.summary().host).toEqual({ ...HOST, ...NO_FLOWS });
    flows = FLOWS;
    h.clock.advance(INTERVAL);
    expect(h.summary().host).toEqual({ ...HOST, ...FLOWS });
    const keys = ["host.disk.read", "host.disk.written", "host.net.received", "host.net.sent"];
    const { series } = h.monitor.history(keys, 60);
    expect(series.map(({ avg }) => avg.at(-1))).toEqual([2 * GIB, 0, 1_000, 250]);
    // The first sample had none: a gap, not a zero.
    expect(series[1]!.avg.filter((value) => value !== null)).toEqual([0]);
    await h.monitor.stop();
  });

  test("a reader that throws takes only its own figures away", async () => {
    const broken = () => {
      throw new Error("no such file");
    };
    const h = setup({ readFlows: broken, readVolumes: broken });
    await h.monitor.start();
    expect(h.summary()).toMatchObject({ host: { ...HOST, ...NO_FLOWS }, volumes: null });
    expect(h.failures).toHaveLength(2);
    await h.monitor.stop();

    const late = setup({ readHost: broken, readFlows: () => FLOWS, readVolumes: () => Promise.reject(new Error("no")) });
    await late.monitor.start();
    await turn();
    expect(late.summary()).toMatchObject({ host: { cpuPercent: null, ...FLOWS }, volumes: null });
    expect(late.failures).toHaveLength(2);
    await late.monitor.stop();
  });

  test("the volumes are read at the start and once in every minute", async () => {
    let list: HostVolume[] | null = [volume("root", 40), volume("data", 70)];
    const reader = volumesAt(() => list);
    const h = setup({ readVolumes: reader.read });
    // Half a minute before the next one begins.
    h.clock.advance(MINUTE / 2);
    const starting = h.monitor.start();
    expect(h.summary().volumes).toBeNull();
    await starting;
    await turn();
    expect(h.summary().volumes).toEqual({ atMs: T0 + MINUTE / 2, list });
    await pass(h, 3 * MINUTE);
    expect(reader.readAt.map((ms) => ms / MINUTE)).toEqual([0.5, 1, 2, 3]);

    // One that is gone is gone from the summary, and nothing is recorded for it.
    list = [volume("root", 41)];
    await pass(h, MINUTE);
    expect(h.summary().volumes!.list.map(({ id }) => id)).toEqual(["root"]);
    const [root, data] = h.monitor.history(["host.vol.root.fill", "host.vol.data.fill"], 300).series;
    expect([root!.kind, root!.top]).toEqual(["percent", 100]);
    // Its last figure stood for the minute after it.
    expect([root!.avg.at(-1), data!.avg.at(-1), data!.avg.includes(70)]).toEqual([41, null, true]);

    // A mount table that cannot be read: not known, at once.
    list = null;
    await pass(h, MINUTE);
    expect(h.summary().volumes).toBeNull();
    await h.monitor.stop();
  });

  test("their line has no holes, in the samples and in the minutes, whatever the interval", async () => {
    for (const intervalMs of [1_000, 7_000, 25_000, 60_000]) {
      const reader = volumesAt(() => [volume("root", 40)]);
      const h = setup({ intervalMs, stateDir: join(stateDir, String(intervalMs)), readVolumes: reader.read });
      h.clock.advance(17_300);
      await h.monitor.start();
      await pass(h, 20 * MINUTE, intervalMs);
      for (const [rangeS, stepS] of [[900, null], [2 * 3_600, 60]] as const) {
        const history = h.monitor.history(["host.vol.root.fill"], rangeS);
        if (stepS !== null) expect(history.stepS).toBe(stepS);
        const { avg } = history.series[0]!;
        // The newest step may not have been read yet.
        const drawn = avg.slice(avg.findIndex((value) => value !== null), -1);
        expect(drawn.length).toBeGreaterThan(10);
        expect([intervalMs, rangeS, drawn.filter((value) => value === null)]).toEqual([intervalMs, rangeS, []]);
      }
      await h.monitor.stop();
    }
  });

  test("a list older than three minutes is no longer true", async () => {
    let answers = true;
    const h = setup({
      readVolumes: () =>
        answers ? Promise.resolve({ atMs: T0, list: [volume("root", 40)] }) : new Promise<null>(() => {}),
    });
    await h.monitor.start();
    await turn();
    answers = false;
    h.clock.advance(3 * MINUTE);
    expect(h.summary().volumes).not.toBeNull();
    h.clock.advance(1);
    expect(h.summary().volumes).toBeNull();
    await h.monitor.stop();
  });

  test("what comes back after a stop is neither told nor written, also when it runs again", async () => {
    const releases: Array<(value: HostVolumes) => void> = [];
    const recorded: string[] = [];
    const h = setup({
      readVolumes: () => new Promise((resolve) => releases.push(resolve)),
      createStore: (opts) => {
        const store = createHostMonitorStore({ ...opts, dir: null });
        return {
          ...store,
          record: (atMs, values) => {
            recorded.push(...Object.keys(values));
            store.record(atMs, values);
          },
        };
      },
    });
    await h.monitor.start();
    await h.monitor.stop();
    await h.monitor.start();
    expect(releases).toHaveLength(2);
    releases[0]!({ atMs: T0, list: [volume("old", 1)] });
    await turn();
    expect(h.summary().volumes).toBeNull();
    releases[1]!({ atMs: T0, list: [volume("root", 40)] });
    await turn();
    expect(h.summary().volumes!.list).toHaveLength(1);
    h.clock.advance(MINUTE);
    await h.monitor.stop();
    expect(h.summary().volumes).toBeNull();
    releases[2]!({ atMs: T0 + MINUTE, list: [volume("late", 1)] });
    await turn();
    expect(h.summary().volumes).toBeNull();
    expect(recorded.filter((key) => key.startsWith("host.vol."))).toEqual(["host.vol.root.fill"]);
    expect(h.failures).toEqual([]);
  });

  test("only the newest read counts: an older one that comes back later is dropped", async () => {
    const releases: Array<(value: HostVolumes) => void> = [];
    const h = setup({ readVolumes: () => new Promise((resolve) => releases.push(resolve)) });
    await h.monitor.start();
    h.clock.advance(MINUTE);
    expect(releases).toHaveLength(2);
    const newest = { atMs: T0 + MINUTE, list: [volume("root", 41)] };
    releases[1]!(newest);
    await turn();
    releases[0]!({ atMs: T0, list: [volume("root", 40), volume("old", 1)] });
    await turn();
    expect(h.summary().volumes).toEqual(newest);
    const [root, old] = h.monitor.history(["host.vol.root.fill", "host.vol.old.fill"], 300).series;
    expect([new Set(root!.avg), new Set(old!.avg)]).toEqual([new Set([null, 41]), new Set([null])]);

    // Also while the newest one has not come back yet.
    h.clock.advance(2 * MINUTE);
    expect(releases).toHaveLength(4);
    releases[2]!({ atMs: T0 + 2 * MINUTE, list: [volume("old", 1)] });
    await turn();
    expect(h.summary().volumes).toEqual(newest);
    await h.monitor.stop();
  });

  test("a read that fails: not known from then on, and the log does not say where", async () => {
    const said: unknown[][] = [];
    const failures = [
      () => {
        throw new Error("no such folder: /mnt/models");
      },
      () => Promise.reject(new Error("no such folder: /mnt/models")),
    ];
    for (const [i, fail] of failures.entries()) {
      let fails = false;
      const h = setup({
        stateDir: join(stateDir, String(i)),
        readVolumes: (atMs) => (fails ? fail() : Promise.resolve({ atMs, list: [volume("root", 40)] })),
        logFailure: (...args) => said.push(args),
      });
      await h.monitor.start();
      await turn();
      expect(h.summary().volumes).not.toBeNull();
      fails = true;
      await pass(h, MINUTE);
      expect(h.summary().volumes).toBeNull();
      fails = false;
      await pass(h, MINUTE);
      expect(h.summary().volumes).not.toBeNull();
      await h.monitor.stop();
    }
    const line = ["host-monitor", "the filesystems could not be read"];
    expect(said).toEqual([line, line]);
  });

  test("an older read that fails does not take the newest one's list away", async () => {
    const waiting: Array<{ resolve: (value: HostVolumes) => void; reject: (err: Error) => void }> = [];
    const h = setup({
      readVolumes: () => new Promise((resolve, reject) => waiting.push({ resolve, reject })),
    });
    await h.monitor.start();
    h.clock.advance(MINUTE);
    waiting[1]!.resolve({ atMs: T0 + MINUTE, list: [volume("root", 40)] });
    await turn();
    waiting[0]!.reject(new Error("late"));
    await turn();
    expect(h.summary().volumes!.list).toHaveLength(1);
    await h.monitor.stop();
  });

  test("a list from the future of a clock that was set back does not count", async () => {
    let backMs = 0;
    const h: ReturnType<typeof setup> = setup({
      now: () => h.clock.deps.now() - backMs,
      readVolumes: async (atMs) => ({ atMs, list: [volume("root", 40)] }),
    });
    await h.monitor.start();
    await turn();
    expect(h.summary().volumes).not.toBeNull();
    backMs = 1;
    expect(h.summary().volumes).toBeNull();
    // The next sample is in another minute, and reads them again.
    backMs = 60 * MINUTE;
    await pass(h, INTERVAL);
    expect(h.summary().volumes).toEqual({ atMs: T0 - backMs + INTERVAL, list: [volume("root", 40)] });
    await h.monitor.stop();
  });

  test("the first sample after a stop and a start has no rate, however short the time between", async () => {
    const sent = (bytes: number) => {
      mkdirSync(join(stateDir, "proc/net"), { recursive: true });
      writeFileSync(join(stateDir, "proc/net/dev"), `eth0:0 0 0 0 0 0 0 0 ${bytes}\n`);
    };
    mkdirSync(join(stateDir, "sys/class/net/eth0/device"), { recursive: true });
    const h: ReturnType<typeof setup> = setup({
      readFlows: undefined,
      createFlows: ({ intervalMs }) =>
        createFlowReader({
          intervalMs,
          procRoot: join(stateDir, "proc"),
          sysRoot: join(stateDir, "sys"),
          clock: () => h.clock.deps.now(),
        }),
    });
    const rate = () => h.summary().host.netSentBytesPerS;
    sent(0);
    await h.monitor.start();
    sent(5_000);
    h.clock.advance(INTERVAL);
    expect(rate()).toBe(1_000);
    await h.monitor.stop();
    sent(1_000_000);
    h.clock.advance(INTERVAL);
    await h.monitor.start();
    expect(rate()).toBeNull();
    sent(1_005_000);
    h.clock.advance(INTERVAL);
    expect(rate()).toBe(1_000);
    await h.monitor.stop();
  });

  test("the pause of the cards does not touch them", async () => {
    const reader = volumesAt(() => [volume("root", 40)]);
    const h = setup({
      gpuProvider: fakeProvider().provider,
      readFlows: () => FLOWS,
      readVolumes: reader.read,
    });
    await h.monitor.start();
    await h.monitor.setQuiet(true);
    await pass(h, 2 * MINUTE);
    expect(reader.readAt).toEqual([0, MINUTE, 2 * MINUTE]);
    expect(h.summary()).toMatchObject({ quietState: "on", host: FLOWS, volumes: { atMs: T0 + 2 * MINUTE } });
    await h.monitor.stop();
  });

  test("the example figures are made up, and nothing of this server is read for them", async () => {
    const real = () => {
      throw new Error("not to be read");
    };
    const h = setup({
      mode: "synthetic",
      gpuProvider: undefined,
      groups: "auto",
      readHost: real,
      readFlows: real,
      createFlows: real,
      readVolumes: real,
      createGroups: real,
      health: "auto",
      createHealth: real,
    });
    await h.monitor.start();
    expect(h.summary().volumes).toEqual(syntheticVolumes(T0));
    h.clock.advance(4 * MINUTE);
    const at = T0 + 4 * MINUTE;
    expect(h.summary().host).toEqual({ ...syntheticHost(at), ...syntheticFlows(at) });
    expect(h.summary().volumes).toEqual(syntheticVolumes(at));
    const { series } = h.monitor.history(["host.disk.read", "host.vol.data.fill"], 300);
    for (const { avg } of series) expect(avg.at(-1)!).toBeGreaterThan(0);
    expect(h.failures).toEqual([]);
    await h.monitor.stop();
  });
});

describe("who uses the server", () => {
  const MIB = 1024 ** 2;
  const MINUTE = 60_000;
  const turn = () => new Promise((resolve) => setTimeout(resolve, 0));
  const group = (label: string, processorsBusy: number | null, memoryBytes: number | null = 0): HostGroup => ({
    id: `service:${label}`,
    kind: "service",
    label,
    family: `unit-${label}`,
    processorsBusy,
    memoryBytes,
    tasks: 2,
  });
  const reading = (atMs: number, groups: HostGroup[], unread: string[] | null = []): GroupReading => ({
    atMs,
    processors: 64,
    groups,
    restProcessorsBusy: 0.2,
    truncated: false,
    unread,
  });
  /** The reader as a stand-in: list says what is there, null: nothing this time; unread: what could not be read. */
  function groupsAt(list: () => HostGroup[] | null, unread: () => string[] | null = () => []) {
    const readAt: number[] = [];
    const everyMs: number[] = [];
    const createGroups = (opts: { everyMs: number }): GroupReader => {
      everyMs.push(opts.everyMs);
      return async (atMs) => {
        readAt.push(atMs - T0);
        const now = list();
        return now && reading(atMs, now, unread());
      };
    };
    return { createGroups, readAt, everyMs };
  }
  async function pass(h: ReturnType<typeof setup>, ms: number, step = INTERVAL) {
    for (let left = ms; left > 0; left -= step) {
      h.clock.advance(Math.min(left, step));
      await turn();
    }
  }
  const values = (h: ReturnType<typeof setup>, key: string, rangeS = 600) =>
    h.monitor.history([key], rangeS).series[0]!.avg.filter((value) => value !== null);

  test("switched off nothing is read or recorded, whatever the mode; so it is unless asked for", async () => {
    const real = () => {
      throw new Error("not to be read");
    };
    for (const [i, over] of ([
      { groups: "off" },
      {},
      { groups: "off", mode: "synthetic", gpuProvider: undefined },
    ] as const).entries()) {
      const h = setup({ createGroups: real, stateDir: join(stateDir, String(i)), ...over });
      await h.monitor.start();
      await pass(h, MINUTE);
      expect(h.summary().groups).toBeNull();
      expect(values(h, "group.account-dev.cpu")).toEqual([]);
      expect(h.failures).toEqual([]);
      await h.monitor.stop();
    }
  });

  test("with the sampler, not more often than every 15 seconds and every third sample", async () => {
    for (const [intervalMs, everyMs] of [[1_000, 15_000], [4_000, 16_000], [5_000, 15_000], [7_000, 21_000], [60_000, 180_000]] as const) {
      const reader = groupsAt(() => []);
      const h = setup({ intervalMs, stateDir: join(stateDir, String(intervalMs)), groups: "auto", createGroups: reader.createGroups });
      await h.monitor.start();
      await pass(h, 3 * everyMs, intervalMs);
      expect([intervalMs, reader.readAt]).toEqual([intervalMs, [0, everyMs, 2 * everyMs, 3 * everyMs]]);
      expect(reader.everyMs).toEqual([everyMs]);
      await h.monitor.stop();
      expect(h.clock.timers.size).toBe(0);
    }
  });

  test("told as soon as it was read, while a read fails, and until it is older than three intervals", async () => {
    let list: HostGroup[] | null = [group("idle", 0, MIB), group("web", 2, GIB)];
    const reader = groupsAt(() => list);
    const h = setup({ groups: "auto", createGroups: reader.createGroups });
    const starting = h.monitor.start();
    expect(h.summary().groups).toBeNull();
    await starting;
    await turn();
    const told = {
      atMs: T0,
      processors: 64,
      list: [list[1]!],
      more: { count: 1, processorsBusy: 0, memoryBytes: MIB },
      restProcessorsBusy: 0.2,
      truncated: false,
      recorded: [{ family: "unit-web", label: "web" }],
    };
    expect(h.summary().groups).toEqual(told);
    list = null;
    await pass(h, 45_000);
    expect(reader.readAt).toHaveLength(4);
    expect(h.summary().groups).toEqual(told);
    h.clock.advance(1);
    expect(h.summary().groups).toBeNull();
    expect(h.failures).toEqual([]);
    await h.monitor.stop();
  });

  test("no tree of version 2: nothing, and nothing in the log", async () => {
    const h = setup({ groups: "auto", createGroups: groupsAt(() => null).createGroups });
    await h.monitor.start();
    await pass(h, MINUTE);
    expect([h.summary().groups, h.failures]).toEqual([null, []]);
    await h.monitor.stop();
  });

  test("a figure from the future of a clock that was set back does not count", async () => {
    let backMs = 0;
    const h: ReturnType<typeof setup> = setup({
      now: () => h.clock.deps.now() - backMs,
      groups: "auto",
      createGroups: groupsAt(() => [group("web", 1)]).createGroups,
    });
    await h.monitor.start();
    await turn();
    expect(h.summary().groups).not.toBeNull();
    backMs = 1;
    expect(h.summary().groups).toBeNull();
    await h.monitor.stop();
  });

  test("a line per family from the first use worth one until clearly less; unknown is no row", async () => {
    let busy: number | null = null;
    const h = setup({ groups: "auto", createGroups: groupsAt(() => [group("web", busy, 600 * MIB), group("small", 0.04)]).createGroups });
    await h.monitor.start();
    await turn();
    expect([values(h, "group.unit-web.cpu"), values(h, "group.unit-web.mem")]).toEqual([[], [600 * MIB]]);
    busy = 1.25;
    await pass(h, 15_000);
    expect(new Set(values(h, "group.unit-web.cpu"))).toEqual(new Set([1.25]));
    expect(values(h, "group.unit-small.cpu")).toEqual([]);
    const { series } = h.monitor.history(["group.unit-web.cpu", "group.unit-web.mem"], 60);
    expect(series.map(({ kind, top, limit }) => [kind, top, limit])).toEqual([["processors", null, null], ["bytes", null, null]]);
    await h.monitor.stop();
  });

  test("their line has no holes, in the samples and in the minutes, whatever the interval", async () => {
    for (const intervalMs of [1_000, 7_000, 25_000, 60_000]) {
      const h = setup({
        intervalMs,
        stateDir: join(stateDir, String(intervalMs)),
        groups: "auto",
        createGroups: groupsAt(() => [group("web", 2)]).createGroups,
      });
      h.clock.advance(17_300);
      await h.monitor.start();
      await pass(h, 30 * MINUTE, intervalMs);
      for (const rangeS of [900, 2 * 3_600]) {
        const { avg } = h.monitor.history(["group.unit-web.cpu"], rangeS).series[0]!;
        const drawn = avg.slice(avg.findIndex((value) => value !== null), -1);
        expect(drawn.length).toBeGreaterThan(10);
        expect([intervalMs, rangeS, drawn.filter((value) => value !== 2)]).toEqual([intervalMs, rangeS, []]);
      }
      await h.monitor.stop();
    }
  });

  test("a sum that may be missing a part is neither written nor told, and its line goes on at the next read", async () => {
    const box = (label: string, busy: number): HostGroup => ({ ...group(label, busy, 0), kind: "container", family: "containers" });
    for (const [i, unread] of [["containers"], null].entries()) {
      let list = [box("a", 2), box("b", 1), group("idle", 0, MIB)];
      let left: string[] | null = [];
      const h = setup({
        stateDir: join(stateDir, String(i)),
        groups: "auto",
        createGroups: groupsAt(() => list, () => left).createGroups,
      });
      const written = () => new Set(values(h, "group.containers.cpu"));
      const told = () => h.summary().groups!;
      await h.monitor.start();
      await turn();
      expect([written(), told().more]).toEqual([new Set([3]), { count: 1, processorsBusy: 0, memoryBytes: MIB }]);
      list = [box("a", 2), group("idle", 0, MIB)];
      left = unread;
      await pass(h, 15_000);
      expect([written(), told().more]).toEqual([new Set([3]), { count: 1, processorsBusy: null, memoryBytes: null }]);
      expect(told().recorded).toEqual([{ family: "containers", label: "Containers" }]);
      // Enough to go on, not to begin.
      list = [box("a", 0.02), box("b", 0.01), group("idle", 0, MIB)];
      left = [];
      await pass(h, 15_000);
      expect([written(), told().more]).toEqual([new Set([3, 0.03]), { count: 1, processorsBusy: 0, memoryBytes: MIB }]);
      await h.monitor.stop();
    }
  });

  test("after a listing that was cut a unit gets no real name: another one of its family may be left out", async () => {
    const root = join(stateDir, "tree");
    const put = (path: string, text: string) => {
      mkdirSync(dirname(join(root, path)), { recursive: true });
      writeFileSync(join(root, path), text);
    };
    put("cgroup.controllers", "cpu memory pids\n");
    put("cpu.stat", "usage_usec 0\n");
    // By name: web1.service is among the first 512 of the 600, web2.service is the last one.
    const numbered = (name: string, count: number) =>
      Array.from({ length: count }, (_, i) => `${name}${String(i).padStart(3, "0")}.service`);
    for (const name of [...numbered("job", 398), "web1.service", ...numbered("web1x", 200), "web2.service"]) {
      put(`system.slice/${name}/cpu.stat`, "usage_usec 0\n");
      put(`system.slice/${name}/memory.current`, `${/^web\d\./.test(name) ? GIB : 0}\n`);
    }
    const h = setup({
      groups: "auto",
      createGroups: ({ everyMs }) => createGroupReader({ root, passwdPath: join(root, "passwd"), everyMs }),
    });
    await h.monitor.start();
    for (let i = 0; i < 400 && !h.summary().groups; i++) await new Promise((resolve) => setTimeout(resolve, 5));
    const { list, recorded, truncated } = h.summary().groups!;
    expect([list.map(({ label }) => label), truncated]).toEqual([["web1.service"], true]);
    expect(recorded.map(({ label }) => label)).toEqual(["web*.service"]);
    await h.monitor.stop();
  });

  test("never more than 64 series of groups, counted from the file, also after a restart", async () => {
    let first = 0;
    const make = () => Array.from({ length: 16 }, (_, i) => group(`w${first + i}`, 1));
    const h = setup({ groups: "auto", createGroups: groupsAt(make).createGroups });
    const recorded = () => h.summary().groups!.recorded.map(({ family }) => family);
    await h.monitor.start();
    await turn();
    expect(recorded()).toHaveLength(16);
    first = 100;
    await pass(h, 15_000);
    expect(recorded()).toHaveLength(32);
    first = 200;
    await pass(h, 15_000);
    expect(recorded()).toHaveLength(32);
    // The table still has them.
    expect(h.summary().groups!.list[0]!.label).toBe("w200");
    expect(values(h, "group.unit-w200.cpu")).toEqual([]);
    await h.monitor.stop();
    await h.monitor.start();
    await turn();
    expect(recorded()).toHaveLength(32);
    // The oldest first, so that a line keeps its look.
    expect([recorded()[0], recorded()[16]]).toEqual(["unit-w0", "unit-w100"]);
    first = 100;
    await pass(h, 15_000);
    expect(values(h, "group.unit-w100.cpu").length).toBeGreaterThan(0);
    await h.monitor.stop();
    const file = createHostMonitorStore({ dir: stateDir, intervalMs: INTERVAL });
    expect(file.seriesKeys("group.")).toHaveLength(64);
    file.close();
  });

  test("a new family leaves 64 places to the series that are not of groups", async () => {
    const h = setup({
      groups: "auto",
      createGroups: groupsAt(() => [group("web", 2), group("mail", 1)]).createGroups,
      // 190 of others: one family fits beside them.
      createStore: (opts) => {
        const store = createHostMonitorStore({ ...opts, dir: null });
        return { ...store, seriesCount: () => 190 + store.seriesKeys("group.").length };
      },
    });
    await h.monitor.start();
    await turn();
    await pass(h, 15_000);
    expect(h.summary().groups!.recorded.map(({ family }) => family)).toEqual(["unit-web"]);
    expect([values(h, "group.unit-web.mem").length > 0, values(h, "group.unit-mail.cpu"), values(h, "group.unit-mail.mem")]).toEqual([true, [], []]);
    await h.monitor.stop();
  });

  test("a line keeps the name it had in this run; after a restart it has what its key says until its group is back", async () => {
    const job: HostGroup = { ...group("job-20260101T000000Z.service", 1), family: "unit-job-t-z-service_0a1b2c" };
    let list = [job];
    const h = setup({ groups: "auto", createGroups: groupsAt(() => list).createGroups });
    const label = () => h.summary().groups!.recorded.map((line) => line.label);
    await h.monitor.start();
    await turn();
    expect(label()).toEqual(["job-20260101T000000Z.service"]);
    list = [];
    await pass(h, 15_000);
    expect([h.summary().groups!.list, label()]).toEqual([[], ["job-20260101T000000Z.service"]]);
    await h.monitor.stop();
    await h.monitor.start();
    await turn();
    expect(label()).toEqual(["job-t-z-service"]);
    list = [job];
    await pass(h, 15_000);
    expect(label()).toEqual(["job-20260101T000000Z.service"]);
    await h.monitor.stop();
  });

  test("a line whose name changes between two reads stays one line of the history", async () => {
    const unit = (name: string, busy: number): HostGroup => ({ ...group(name, busy), family: groupFamily("service", name) });
    const [web1, web2] = [unit("web1.service", 1), unit("web2.service", 3)];
    let list = [web1];
    const h = setup({ groups: "auto", createGroups: groupsAt(() => list).createGroups });
    const { family } = web1;
    const names: string[] = [];
    await h.monitor.start();
    await turn();
    for (const next of [[web1, web2], [web1], [web2]]) {
      names.push(...h.summary().groups!.recorded.map((line) => `${line.family} ${line.label}`));
      list = next;
      await pass(h, 15_000);
    }
    names.push(...h.summary().groups!.recorded.map((line) => `${line.family} ${line.label}`));
    expect(names).toEqual(["web1.service", "web*.service", "web1.service", "web2.service"].map((name) => `${family} ${name}`));
    expect(new Set(values(h, `group.${family}.cpu`))).toEqual(new Set([1, 4, 3]));
    await h.monitor.stop();
  });

  test("what comes back after a stop is neither told nor written; every start has a reader of its own", async () => {
    const releases: Array<(value: GroupReading) => void> = [];
    let readers = 0;
    const recorded: string[] = [];
    const h = setup({
      groups: "auto",
      createGroups: () => {
        readers++;
        return () => new Promise((resolve) => releases.push(resolve));
      },
      createStore: (opts) => {
        const store = createHostMonitorStore({ ...opts, dir: null });
        return {
          ...store,
          record: (atMs, sample) => {
            recorded.push(...Object.keys(sample));
            store.record(atMs, sample);
          },
        };
      },
    });
    await h.monitor.start();
    await h.monitor.stop();
    releases[0]!(reading(T0, [group("late", 1)]));
    await turn();
    expect(h.summary().groups).toBeNull();
    await h.monitor.start();
    expect([readers, releases.length]).toEqual([2, 2]);
    await turn();
    expect(h.summary().groups).toBeNull();
    releases[1]!(reading(T0, [group("web", 1)]));
    await turn();
    expect(h.summary().groups!.list).toHaveLength(1);
    await h.monitor.stop();
    expect(h.summary().groups).toBeNull();
    expect(recorded.filter((key) => key.startsWith("group."))).toEqual(["group.unit-web.cpu", "group.unit-web.mem"]);
    expect(h.failures).toEqual([]);
  });

  test("a reader that fails takes nothing else away, and the log does not repeat its text", async () => {
    const said: unknown[][] = [];
    const h = setup({
      groups: "auto",
      createGroups: () => () => Promise.reject(new Error("no such folder: web.service")),
      logFailure: (...args) => said.push(args),
    });
    await h.monitor.start();
    await turn();
    expect(h.summary()).toMatchObject({ groups: null, host: HOST });
    expect(said).toEqual([["host-monitor", "who uses the server could not be read"]]);
    await h.monitor.stop();
  });

  test("the pause of the cards does not touch them", async () => {
    const reader = groupsAt(() => [group("web", 1)]);
    const h = setup({ gpuProvider: fakeProvider().provider, groups: "auto", createGroups: reader.createGroups });
    await h.monitor.start();
    await h.monitor.setQuiet(true);
    await pass(h, 30_000);
    expect(reader.readAt).toEqual([0, 15_000, 30_000]);
    expect(h.summary()).toMatchObject({ quietState: "on", groups: { atMs: T0 + 30_000 } });
    await h.monitor.stop();
  });

  test("the example server has groups of its own, and lines for them", async () => {
    const h = setup({ mode: "synthetic", gpuProvider: undefined, groups: "auto" });
    await h.monitor.start();
    h.clock.advance(20 * MINUTE);
    const at = T0 + 20 * MINUTE;
    const { groups } = syntheticGroups(at);
    const told = h.summary().groups!;
    expect(told).toMatchObject({ atMs: at, processors: 64 });
    expect(told.list.every((each) => groups.some(({ id }) => id === each.id))).toBe(true);
    expect(told.recorded).toContainEqual({ family: "account-dev", label: "dev" });
    expect(told.recorded).toContainEqual({ family: "containers", label: "Containers" });
    // The build is one short peak in the line of its account.
    const line = values(h, "group.account-dev.cpu", 1_200);
    expect(Math.max(...line)).toBeGreaterThan(8);
    expect(line.filter((value) => value > 7).length).toBeLessThan(line.length / 10);
    await h.monitor.stop();
  });
});

describe("the server's health", () => {
  const MINUTE = 60_000;
  const turn = () => new Promise((resolve) => setTimeout(resolve, 0));
  const hot = (id: string, kind: "cpu" | "nvme" | "nic" | "other", celsius: number | null) => ({
    id, kind, name: id, celsius, limitC: 100,
  });
  const reading = (atMs: number, over: Partial<HostHealth> = {}): HostHealth => ({
    atMs,
    incomplete: false,
    temperatures: [hot("cpu-0", "cpu", 50), hot("cpu-1", "cpu", 61.5), hot("nvme-nvme0", "nvme", 40), hot("other-example-0", "other", 90)],
    arrays: [],
    memoryErrors: { corrected: 0, uncorrected: 0 },
    pressure: { cpu: { some: 12.5 }, memory: { some: 2, full: 1 }, io: { some: 4, full: null } },
    ...over,
  });
  /** The reader as a stand-in. */
  function healthAt(over: () => Partial<HostHealth> = () => ({})) {
    const readAt: number[] = [];
    const everyMs: Array<number | undefined> = [];
    const createHealth: typeof createHostHealthReader = (opts = {}) => {
      everyMs.push(opts.everyMs);
      return {
        read: async () => {
          const atMs = opts.now!();
          readAt.push(atMs - T0);
          return reading(atMs, over());
        },
      };
    };
    return { createHealth, readAt, everyMs };
  }
  async function pass(h: ReturnType<typeof setup>, ms: number, step = INTERVAL) {
    for (let left = ms; left > 0; left -= step) {
      h.clock.advance(Math.min(left, step));
      await turn();
    }
  }
  const values = (h: ReturnType<typeof setup>, key: string, rangeS = 600) =>
    h.monitor.history([key], rangeS).series[0]!.avg.filter((value) => value !== null);
  const real = () => {
    throw new Error("not to be read");
  };

  test("switched off nothing is read or recorded, whatever the mode; so it is unless asked for", async () => {
    for (const [i, over] of ([{ health: "off" }, {}, { health: "off", mode: "synthetic", gpuProvider: undefined }] as const).entries()) {
      const h = setup({ createHealth: real, stateDir: join(stateDir, String(i)), ...over });
      await h.monitor.start();
      await pass(h, MINUTE);
      expect(h.summary().health).toBeNull();
      expect(values(h, "health.temp.cpu")).toEqual([]);
      expect(h.failures).toEqual([]);
      await h.monitor.stop();
    }
  });

  test("with the sampler, every 30 seconds and with every sample at most, beside the groups or alone", async () => {
    for (const [intervalMs, everyMs] of [[1_000, 30_000], [4_000, 32_000], [5_000, 30_000], [7_000, 35_000], [60_000, 60_000]] as const) {
      for (const groups of ["off", "auto"] as const) {
        const reader = healthAt();
        const h = setup({ intervalMs, stateDir: join(stateDir, groups + intervalMs), health: "auto", groups, createHealth: reader.createHealth });
        await h.monitor.start();
        await pass(h, 3 * everyMs, intervalMs);
        expect([intervalMs, reader.readAt]).toEqual([intervalMs, [0, everyMs, 2 * everyMs, 3 * everyMs]]);
        expect(reader.everyMs).toEqual([everyMs]);
        await h.monitor.stop();
        expect(h.clock.timers.size).toBe(0);
      }
    }
  });

  test("told as soon as it was read, until it is older than three intervals; not from the future", async () => {
    let answers = true;
    let backMs = 0;
    const h: ReturnType<typeof setup> = setup({
      health: "auto",
      now: () => h.clock.deps.now() - backMs,
      createHealth: (opts) => ({ read: () => (answers ? Promise.resolve(reading(opts!.now!())) : new Promise(() => {})) }),
    });
    const starting = h.monitor.start();
    expect(h.summary().health).toBeNull();
    await starting;
    await turn();
    expect(h.summary().health).toEqual(reading(T0));
    backMs = 1;
    expect(h.summary().health).toBeNull();
    backMs = 0;
    answers = false;
    await pass(h, 90_000);
    expect(h.summary().health).toEqual(reading(T0));
    h.clock.advance(1);
    expect(h.summary().health).toBeNull();
    expect(h.failures).toEqual([]);
    await h.monitor.stop();
  });

  test("eight lines: the hottest of a kind and the pressure; none of what is not known or not there", async () => {
    let over: Partial<HostHealth> = {};
    const h = setup({ health: "auto", createHealth: healthAt(() => over).createHealth });
    await h.monitor.start();
    await turn();
    const keys = [
      ...["cpu", "nvme", "nic"].map((kind) => `health.temp.${kind}`),
      ...["cpu.some", "memory.some", "memory.full", "io.some", "io.full"].map((name) => `health.pressure.${name}`),
    ];
    const lines = () => Object.fromEntries(keys.map((key) => [key, [...new Set(values(h, key))]]));
    const first = {
      "health.temp.cpu": [61.5],
      "health.temp.nvme": [40],
      "health.temp.nic": [],
      "health.pressure.cpu.some": [12.5],
      "health.pressure.memory.some": [2],
      "health.pressure.memory.full": [1],
      "health.pressure.io.some": [4],
      "health.pressure.io.full": [],
    };
    expect(lines()).toEqual(first);
    const { series } = h.monitor.history(keys, 600);
    expect(series.map(({ kind, top, limit }) => `${kind} ${top} ${limit}`)).toEqual([
      ...keys.slice(0, 3).map(() => "celsius null null"),
      ...keys.slice(3).map(() => "percent 100 null"),
    ]);
    over = { temperatures: [hot("cpu-0", "cpu", null), hot("cpu-1", "cpu", 55), hot("nic-0", "nic", null)], pressure: null };
    await pass(h, 30_000);
    expect(lines()).toEqual({ ...first, "health.temp.cpu": [61.5, 55] });
    await h.monitor.stop();
    const file = createHostMonitorStore({ dir: stateDir, intervalMs: INTERVAL });
    expect(file.seriesKeys("health.").sort()).toEqual(keys.filter((key) => first[key as keyof typeof first].length > 0).sort());
    file.close();
  });

  test("their lines have no holes, in the samples and in the minutes, whatever the interval", async () => {
    for (const intervalMs of [1_000, 7_000, 25_000, 60_000]) {
      const h = setup({ intervalMs, stateDir: join(stateDir, String(intervalMs)), health: "auto", createHealth: healthAt().createHealth });
      h.clock.advance(17_300);
      await h.monitor.start();
      await pass(h, 30 * MINUTE, intervalMs);
      for (const rangeS of [900, 2 * 3_600]) {
        const { avg } = h.monitor.history(["health.temp.cpu"], rangeS).series[0]!;
        const drawn = avg.slice(avg.findIndex((value) => value !== null), -1);
        expect(drawn.length).toBeGreaterThan(10);
        expect([intervalMs, rangeS, drawn.filter((value) => value !== 61.5)]).toEqual([intervalMs, rangeS, []]);
      }
      await h.monitor.stop();
    }
  });

  test("what comes back after a stop is neither told nor written; every start has a reader of its own", async () => {
    const releases: Array<(value: HostHealth) => void> = [];
    let readers = 0;
    const h = setup({
      health: "auto",
      createHealth: () => {
        readers++;
        return { read: () => new Promise((resolve) => releases.push(resolve)) };
      },
    });
    await h.monitor.start();
    await h.monitor.stop();
    releases[0]!(reading(T0, { memoryErrors: { corrected: 0, uncorrected: 1 } }));
    await turn();
    expect(h.summary().health).toBeNull();
    await h.monitor.start();
    await turn();
    expect([readers, releases.length, h.summary().health]).toEqual([2, 2, null]);
    releases[1]!(reading(T0));
    await turn();
    expect(h.summary().health).not.toBeNull();
    expect(h.monitor.events(3_600).concerns).toEqual([]);
    await h.monitor.stop();
    expect(h.summary().health).toBeNull();
    expect(h.failures).toEqual([]);
  });

  test("a reader that fails takes nothing else away, and the log does not repeat its text", async () => {
    const said: unknown[][] = [];
    const h = setup({
      health: "auto",
      createHealth: () => ({ read: () => Promise.reject(new Error("no such folder: md0")) }),
      logFailure: (...args) => said.push(args),
    });
    await h.monitor.start();
    await turn();
    expect(h.summary()).toMatchObject({ health: null, host: HOST });
    expect(said).toEqual([["host-monitor", "the server's health could not be read"]]);
    await h.monitor.stop();
  });

  test("the pause of the cards does not touch it", async () => {
    const reader = healthAt();
    const h = setup({ gpuProvider: fakeProvider().provider, health: "auto", createHealth: reader.createHealth });
    await h.monitor.start();
    await h.monitor.setQuiet(true);
    await pass(h, MINUTE);
    expect(reader.readAt).toEqual([0, 30_000, MINUTE]);
    expect(h.summary()).toMatchObject({ quietState: "on", health: { atMs: T0 + MINUTE } });
    await h.monitor.stop();
  });

  test("what needs a look is told, also by an interval that is not the usual one, and is closed where it is no longer read", async () => {
    const array = { name: "md0", level: "raid1", devices: 2, missing: 1, running: true, action: "idle", progress: null };
    const over = { arrays: [array], pressure: { ...reading(T0).pressure!, memory: { some: 40, full: 30 } } };
    const h = setup({ intervalMs: 60_000, health: "auto", createHealth: healthAt(() => over).createHealth });
    await h.monitor.start();
    await turn();
    await pass(h, 2 * MINUTE, 60_000);
    const kinds = () => h.summary().watch?.concerns.map(({ kind }) => kind);
    expect(kinds()).toEqual(["array-degraded", "memory-pressure"]);
    await h.monitor.stop();
    const off = setup({ health: "off" });
    await off.monitor.start();
    expect(off.summary().watch?.concerns ?? []).toEqual([]);
    // Both began in the same second.
    expect(off.monitor.events(3_600).concerns.map(({ kind, endedUnseen }) => `${kind} ${endedUnseen}`).sort()).toEqual([
      "array-degraded true",
      "memory-pressure true",
    ]);
    await off.monitor.stop();
  });

  test("the reader of the machine is one for a folder of the test's own here: what it reads is what is told", async () => {
    const root = join(stateDir, "root");
    const put = (path: string, text: string) => {
      mkdirSync(dirname(join(root, path)), { recursive: true });
      writeFileSync(join(root, path), text);
    };
    put("sys/class/hwmon/hwmon0/name", "k10temp\n");
    put("sys/class/hwmon/hwmon0/temp1_input", "48500\n");
    mkdirSync(join(root, "sys/block"));
    const h = setup({ health: "auto", createHealth: (opts) => createHostHealthReader({ ...opts, root }) });
    await h.monitor.start();
    for (let i = 0; i < 400 && !h.summary().health; i++) await new Promise((resolve) => setTimeout(resolve, 5));
    expect(h.summary().health).toEqual({
      atMs: T0,
      incomplete: false,
      temperatures: [{ id: "cpu-0", kind: "cpu", name: "CPU 1", celsius: 48.5, limitC: null }],
      arrays: [],
      memoryErrors: null,
      pressure: null,
    });
    await h.monitor.stop();
  });

  test("the example server has a health of its own, and lines for it", async () => {
    const h = setup({ mode: "synthetic", gpuProvider: undefined, health: "auto", createHealth: real });
    await h.monitor.start();
    expect(h.summary().health).toEqual(syntheticHealth(T0));
    h.clock.advance(20 * MINUTE);
    expect(h.summary().health).toEqual(syntheticHealth(T0 + 20 * MINUTE));
    for (const key of ["health.temp.cpu", "health.temp.nvme", "health.temp.nic", "health.pressure.io.some"]) {
      expect(values(h, key, 1_200).length).toBeGreaterThan(20);
    }
    expect(h.monitor.events(3_600).concerns.filter(({ kind }) => kind !== "card-hot")).toEqual([]);
    expect(h.failures).toEqual([]);
    await h.monitor.stop();
  });
});

describe("a run's own record", () => {
  const MINUTE = 60_000;
  const turn = () => new Promise((resolve) => setTimeout(resolve, 0));
  const ID = "a1".repeat(32);
  const holder = (id: string, kind: HostHolder["kind"] = "container"): HostHolder => ({
    ...{ id, kind, container: kind === "container" ? id.slice(2, 14) : null, account: "root", own: false, startedAtS: null },
    ...{ engine: "vLLM", model: "example-org/example-model", program: "vllm", settings: [], enginePort: null, enginePage: true },
    cards: [{ index: 0, memoryUsedBytes: GIB, processes: 1 }],
  });
  const LIST = [holder(`c:${ID}`), holder("p:42:1000", "process")];
  const never = () => {
    throw new Error("not to be read");
  };
  /** The reader as a stand-in: when it was asked, and how many were told to end. */
  function standIn(read: () => Promise<void> = async () => {}, recorded: HostRecordedRun[] = []) {
    const calls = { roots: [] as string[], readAt: [] as number[], ended: 0, ranges: [] as Array<[number, number]> };
    const createRecords: typeof createRunRecordsReader = ({ root, now }) => {
      calls.roots.push(root);
      let readAtS: number | null = null;
      return {
        read: async () => {
          calls.readAt.push(now!() - T0);
          await read();
          readAtS = now!() / 1000;
        },
        end: () => void calls.ended++,
        recordOf: () => null,
        recordedIn: (fromS, toS) => {
          calls.ranges.push([fromS, toS]);
          return recorded;
        },
        state: () => ({ readAtS, incomplete: false }),
      };
    };
    return { calls, createRecords };
  }
  async function pass(h: ReturnType<typeof setup>, ms: number, step = INTERVAL) {
    for (let left = ms; left > 0; left -= step) {
      h.clock.advance(Math.min(left, step));
      await turn();
    }
  }

  test("without a folder nothing is read, and the answer says that there are no records", async () => {
    const fake = fakeProvider();
    const h = setup({ gpuProvider: fake.provider, createRecords: never });
    await h.monitor.start();
    fake.deliverHolders({ atMs: T0, list: LIST });
    await pass(h, 2 * MINUTE);
    const { runs, records, recorded, recordedTruncated } = h.monitor.runs(3_600);
    expect([records, recorded, recordedTruncated]).toEqual([null, [], false]);
    expect(runs.map(({ record }) => record)).toEqual([null, null]);
    expect(h.failures).toEqual([]);
    await h.monitor.stop();
    expect(h.monitor.runs(60)).toMatchObject({ records: null, recorded: [], recordedTruncated: false });
  });

  test("with a folder each container's run has its record, and the answer says how far they are known", async () => {
    const folder = join(stateDir, "records/one");
    mkdirSync(folder, { recursive: true });
    const file = { state: "final", valid: true, label: "16-02", axis: "batch-size", value: 16, container_id: ID.slice(0, 12) };
    writeFileSync(join(folder, "run.json"), JSON.stringify(file));
    const fake = fakeProvider();
    const h = setup({ gpuProvider: fake.provider, runRecords: join(stateDir, "records") });
    const starting = h.monitor.start();
    expect(h.monitor.runs(3_600).records).toEqual({ readAtS: null, incomplete: false });
    await starting;
    fake.deliverHolders({ atMs: T0, list: LIST });
    for (let i = 0; i < 400 && h.monitor.runs(60).records!.readAtS === null; i++) await Bun.sleep(5);
    const { runs, records } = h.monitor.runs(3_600);
    expect(records).toEqual({ readAtS: T0 / 1000, incomplete: false });
    expect(runs.map(({ id, record }) => [id, record?.label, record?.value])).toEqual([
      [`c:${ID}`, "16-02", "16"],
      ["p:42:1000", undefined, undefined],
    ]);
    expect(runs[1]!.record).toBeNull();
    // The name of a configuration is something else.
    expect(runs[0]).not.toHaveProperty("label");
    await h.monitor.stop();
    expect(h.monitor.runs(60).records).toEqual({ readAtS: null, incomplete: false });
    // The monitor keeps no copy.
    const store = createHostMonitorStore({ dir: stateDir, intervalMs: INTERVAL, everyMsOf: () => INTERVAL, now: h.clock.deps.now });
    expect(JSON.stringify(store.runsIn(0, T0, 10))).not.toMatch(/16-02|batch-size|"record"/);
    store.close();
  });

  /** A record as the reader tells it, which began so many seconds before T0. */
  const recordedRun = (container: string | null, beforeS: number, name = container): HostRecordedRun => ({
    ...{ id: container ? `r:c:${container}` : `r:p:${name}`, startedAtS: T0 / 1000 - beforeS, endedAtS: T0 / 1000 - beforeS + 5, container },
    record: {
      ...{ label: name, kind: null, final: true, valid: true, why: [], marks: [], axis: null, value: null },
      ...{ reference: false, numbers: [] },
    },
  });

  test("a record whose container the monitor never saw is told by itself, from the file to the answer", async () => {
    const put = (folder: string, record: object) => {
      mkdirSync(join(stateDir, "records", folder), { recursive: true });
      writeFileSync(join(stateDir, "records", folder, "run.json"), JSON.stringify({ state: "final", valid: true, label: folder, ...record }));
    };
    const at = (beforeS: number) => new Date(T0 - beforeS * 1_000).toISOString();
    put("seen", { container_id: ID, started_at: at(30) });
    put("unseen", { container_id: "b2".repeat(32), started_at: at(600), ended_at: at(300) });
    put("bare", { started_at: at(900) });
    put("undated", { container_id: "c3".repeat(32) });
    put("process", { container_id: "d4".repeat(32), started_at: at(1_200) });
    put("before", { started_at: at(7_200), ended_at: at(3_700) });
    const fake = fakeProvider();
    const h = setup({ gpuProvider: fake.provider, runRecords: join(stateDir, "records") });
    await h.monitor.start();
    fake.deliverHolders({ atMs: T0, list: [...LIST, holder(`p:${"d4".repeat(32)}`, "process")] });
    for (let i = 0; i < 400 && h.monitor.runs(60).records!.readAtS === null; i++) await Bun.sleep(5);
    const { runs, recorded, recordedTruncated } = h.monitor.runs(3_600);
    expect(runs.map(({ record }) => record?.label)).toEqual(["seen", undefined, undefined]);
    const { record: unseen, ...facts } = recorded.at(-1)!;
    expect(facts).toEqual({ id: "r:c:b2b2b2b2b2b2", ref: refOf("r:c:b2b2b2b2b2b2"), startedAtS: T0 / 1000 - 600, endedAtS: T0 / 1000 - 300, container: "b2b2b2b2b2b2" });
    expect(unseen).toMatchObject({ label: "unseen", final: true, valid: true });
    expect([recorded.map(({ record }) => record.label), recordedTruncated]).toEqual([["process", "bare", "unseen"], false]);
    // No event is made of them, and with the reader gone nothing is told.
    expect(JSON.stringify(h.monitor.events(3_600))).not.toMatch(/unseen|bare|b2b2/);
    expect(h.failures).toEqual([]);
    await h.monitor.stop();
    expect(h.monitor.runs(3_600)).toMatchObject({ recorded: [], recordedTruncated: false });
  });

  test("a container with any run in the monitor's record is not told by its record alone, also one from before the range", async () => {
    const [early, second, never] = ["a1a1a1a1a1a1", "b2b2b2b2b2b2", "c3c3c3c3c3c3"] as const;
    // Newest first, as the reader gives them.
    const reader = standIn(undefined, [recordedRun(never, 10), recordedRun(second, 20), recordedRun(early, 30)]);
    const fake = fakeProvider();
    const h = setup({ gpuProvider: fake.provider, runRecords: "/example", createRecords: reader.createRecords });
    await h.monitor.start();
    const told = () => h.monitor.runs(600).recorded.map(({ container }) => container);
    expect(told()).toEqual([early, second, never]);
    expect(reader.calls.ranges).toEqual([[T0 / 1000 - 600, T0 / 1000]]);
    fake.deliverHolders({ atMs: T0, list: [holder(`c:${ID}`), holder(`c:${"b2".repeat(32)}#2`)] });
    h.clock.advance(15_000);
    fake.deliverHolders({ atMs: T0 + 15_000, list: [] });
    h.clock.advance(3_600_000);
    fake.deliverHolders({ atMs: T0 + 3_615_000, list: [] });
    expect(h.monitor.runs(600).runs).toEqual([]);
    expect(told()).toEqual([never]);
    await h.monitor.stop();
  });

  test("of more than 200 the newest are told, oldest first, and that there are more", async () => {
    const many = Array.from({ length: 202 }, (_, i) => recordedRun(null, i, String(i)));
    // The oldest but one is that of a run the monitor saw: it takes no place.
    many[200] = recordedRun("a1a1a1a1a1a1", 200);
    for (const [list, first, truncated] of [[many, "199", true], [many.slice(0, 201), "199", false]] as const) {
      const fake = fakeProvider();
      const { createRecords } = standIn(undefined, [...list]);
      const h = setup({ stateDir: join(stateDir, String(list.length)), gpuProvider: fake.provider, runRecords: "/example", createRecords });
      await h.monitor.start();
      fake.deliverHolders({ atMs: T0, list: LIST });
      const { recorded, recordedTruncated } = h.monitor.runs(3_600);
      expect([recorded.length, recorded[0]?.record.label, recorded.at(-1)?.record.label, recordedTruncated]).toEqual([200, first, "0", truncated]);
      await h.monitor.stop();
    }
  });

  test("while the history file cannot be used none is called unseen: what the monitor saw before is not known", async () => {
    const bad = {
      broken: (dir: string) => {
        mkdirSync(dir);
        writeFileSync(join(dir, HOST_MONITOR_FILE), "no database, only some text that is long enough".repeat(20));
      },
      "no folder": (dir: string) => writeFileSync(dir, ""),
    };
    for (const [name, make] of Object.entries(bad)) {
      const dir = join(stateDir, name);
      make(dir);
      const { createRecords } = standIn(undefined, [recordedRun(null, 5, "bare"), recordedRun("c3c3c3c3c3c3", 10)]);
      const h = setup({ stateDir: dir, runRecords: "/example", createRecords });
      await h.monitor.start();
      expect(h.failures).toEqual(["host-monitor: the history file cannot be used; history is kept in memory only"]);
      const { records, recorded, recordedTruncated } = h.monitor.runs(60);
      expect([name, records !== null, recorded, recordedTruncated]).toEqual([name, true, [], false]);
      await h.monitor.stop();
    }
  });

  test("when it cannot be asked which containers the monitor saw, none is called unseen", async () => {
    const h = setup({
      runRecords: "/example",
      createRecords: standIn(undefined, [recordedRun("c3c3c3c3c3c3", 10)]).createRecords,
      createStore: (opts) => ({
        ...createHostMonitorStore({ ...opts, dir: null }),
        containersWithRuns: () => {
          throw new Error("cannot read");
        },
      }),
    });
    await h.monitor.start();
    expect(h.monitor.runs(60)).toMatchObject({ recorded: [], recordedTruncated: false });
    expect(h.failures).toEqual(["host-monitor: the runs known from their records alone could not be worked out"]);
    await h.monitor.stop();
  });

  test("with the sampler, once a minute and with every sample at most", async () => {
    for (const [intervalMs, everyMs] of [[1_000, 60_000], [5_000, 60_000], [7_000, 63_000], [60_000, 60_000]] as const) {
      const reader = standIn();
      const h = setup({ intervalMs, stateDir: join(stateDir, String(intervalMs)), runRecords: "/example", createRecords: reader.createRecords });
      await h.monitor.start();
      await pass(h, 3 * everyMs, intervalMs);
      expect([intervalMs, reader.calls.readAt]).toEqual([intervalMs, [0, everyMs, 2 * everyMs, 3 * everyMs]]);
      expect(reader.calls.roots).toEqual(["/example"]);
      await h.monitor.stop();
      expect(h.clock.timers.size).toBe(0);
    }
  });

  test("under the quiet switch nothing is read, a pass that goes on is ended, and what was known stays", async () => {
    const reader = standIn(undefined, [recordedRun("c3c3c3c3c3c3", 10)]);
    const h = setup({ runRecords: "/example", createRecords: reader.createRecords });
    await h.monitor.start();
    await pass(h, MINUTE);
    expect(reader.calls).toMatchObject({ readAt: [0, MINUTE], ended: 0 });
    await h.monitor.setQuiet(true);
    expect(h.monitor.runs(3_600).recorded.map(({ id }) => id)).toEqual(["r:c:c3c3c3c3c3c3"]);
    expect(reader.calls.ended).toBe(1);
    await pass(h, 5 * MINUTE);
    expect(reader.calls.readAt).toEqual([0, MINUTE]);
    expect(h.monitor.runs(60).records).toEqual({ readAtS: (T0 + MINUTE) / 1000, incomplete: false });
    await h.monitor.setQuiet(false);
    await pass(h, MINUTE);
    expect(reader.calls.readAt).toEqual([0, MINUTE, 7 * MINUTE]);
    // A start during a pause reads nothing either.
    await h.monitor.setQuiet(true);
    await h.monitor.stop();
    await h.monitor.start();
    await pass(h, 2 * MINUTE);
    expect(reader.calls.readAt).toHaveLength(3);
    await h.monitor.stop();
  });

  test("a stop ends the pass, and every start has a reader of its own", async () => {
    const reader = standIn(() => new Promise(() => {}));
    const h = setup({ runRecords: "/example", createRecords: reader.createRecords });
    await h.monitor.start();
    await h.monitor.stop();
    expect(reader.calls).toMatchObject({ readAt: [0], ended: 1 });
    await h.monitor.start();
    expect(reader.calls.roots).toHaveLength(2);
    await h.monitor.stop();
    expect(h.failures).toEqual([]);
  });

  test("a reader that fails takes nothing else away, and the log does not repeat its text", async () => {
    const reader = standIn(() => Promise.reject(new Error("/example/private")));
    const h = setup({ runRecords: "/example", createRecords: reader.createRecords });
    await h.monitor.start();
    await turn();
    expect(h.failures).toEqual(["host-monitor: the records of runs could not be read"]);
    expect(h.summary().host.cpuPercent).toBe(12);
    await h.monitor.stop();
  });

  test("the example has records of its own, whatever the setting says", async () => {
    for (const runRecords of [null, "/example"]) {
      const h = setup({ mode: "synthetic", gpuProvider: undefined, stateDir: join(stateDir, String(runRecords)), runRecords, createRecords: never });
      await h.monitor.start();
      h.clock.advance(30 * MINUTE);
      const { runs, records } = h.monitor.runs(3_600);
      expect(records).toEqual({ readAtS: (T0 + 30 * MINUTE) / 1000, incomplete: false });
      expect(runs.map(({ engine, record }) => [engine, record !== null])).toEqual([
        ["vLLM", true], ["llama.cpp", false], [null, false], ["vLLM", true], ["llama.cpp", false], [null, false],
      ]);
      for (const run of runs) expect(run.record).toEqual(syntheticRunRecord(run));
      // Two more that no example run joins, some hours ago.
      expect(h.monitor.runs(3_600).recorded).toEqual([]);
      const { recorded, recordedTruncated } = h.monitor.runs(86_400);
      expect(recorded.map(({ record }) => [record.axis, record.valid, record.why.length])).toEqual([["batch-size", true, 0], ["batch-size", false, 1]]);
      expect(recordedTruncated).toBe(false);
      expect(h.failures).toEqual([]);
      await h.monitor.stop();
    }
  });

  describe("one run by its reference", () => {
    const S0 = T0 / 1000;
    const [ONE, PROCESS] = [refOf(`c:${ID}@${S0}`), refOf(`p:42:1000@${S0}`)];
    const UNKNOWN = "0123456789ab";
    const C3 = "c3c3c3c3c3c3";
    const NOTHING = { runs: [], truncated: false, unknown: [], recorded: [], recordedTruncated: false, unique: true };

    /** A monitor that has read the records once. */
    async function started(recorded: HostRecordedRun[] = [], over: Parameters<typeof setup>[0] = {}) {
      const fake = fakeProvider();
      const h = setup({ gpuProvider: fake.provider, runRecords: "/example", createRecords: standIn(undefined, recorded).createRecords, ...over });
      await h.monitor.start();
      await turn();
      /** So many seconds after T0 these hold the cards. */
      const list = (afterS: number, ...held: HostHolder[]) => {
        h.clock.advance(T0 + afterS * 1_000 - h.clock.deps.now());
        fake.deliverHolders({ atMs: h.clock.deps.now(), list: held });
      };
      return { ...h, list };
    }

    test("every run has a reference from its first sight, and it never changes", async () => {
      const h = await started([recordedRun(C3, 10)]);
      const refs = () => {
        const { runs, recorded } = h.monitor.runs(3_600);
        return [runs.map(({ ref }) => ref), recorded.map(({ ref }) => ref)];
      };
      const told = [[ONE, PROCESS], [refOf(`r:c:${C3}`)]];
      h.list(0, ...LIST);
      expect(refs()).toEqual(told);
      // Another card, another model and an earlier start than was known: the same run.
      const changed = { model: "example-org/other-model", startedAtS: S0 - 50, cards: [0, 1].map((index) => ({ index, memoryUsedBytes: GIB, processes: 1 })) };
      h.list(15, ...LIST.map((each) => ({ ...each, ...changed })));
      expect(refs()).toEqual(told);
      h.list(30);
      expect(h.monitor.runs(3_600).runs.map(({ endedAtS }) => endedAtS)).toEqual([S0 + 30, S0 + 30]);
      expect(refs()).toEqual(told);
      await h.monitor.stop();
      await h.monitor.start();
      expect(refs()).toEqual(told);
      await h.monitor.stop();
    });

    test("a run that goes on is answered as in the list, from its beginning to now", async () => {
      const h = await started([recordedRun(C3, 10)]);
      h.list(0, ...LIST);
      h.list(15, ...LIST);
      const { runs, records } = h.monitor.runs(3_600);
      expect(h.monitor.run(ONE)).toEqual({ ...NOTHING, fromS: S0, toS: S0 + 15, records, runs: [runs[0]!] });
      expect(h.monitor.run(PROCESS)).toEqual({ ...NOTHING, fromS: S0, toS: S0 + 15, records, runs: [runs[1]!] });
      expect(h.failures).toEqual([]);
      await h.monitor.stop();
    });

    test("one that ended is found long after it, with its record and what was not read since its beginning", async () => {
      const record = recordedRun(C3, 0).record;
      const { createRecords } = standIn();
      const withRecord: typeof createRunRecordsReader = (opts) => ({
        ...createRecords(opts),
        recordOf: ({ kind }) => (kind === "container" ? record : null),
      });
      const h = await started([], { createRecords: withRecord });
      h.list(0, ...LIST);
      h.list(15, ...LIST);
      h.list(30);
      h.clock.advance(2 * 3_600_000);
      expect(h.monitor.runs(3_600).runs).toEqual([]);
      expect(h.monitor.run(ONE)).toMatchObject({
        fromS: S0,
        toS: S0 + 30 + 7_200,
        runs: [{ id: `c:${ID}`, ref: ONE, endedAtS: S0 + 30, record: { label: C3 } }],
        unknown: [{ fromS: S0 + 30, toS: S0 + 30 + 7_200 }],
        recorded: [],
        unique: true,
      });
      expect(h.monitor.run(PROCESS)!.runs).toMatchObject([{ id: "p:42:1000", record: null }]);
      await h.monitor.stop();
    });

    test("one that the file does not have yet is found too", async () => {
      const h = await started([], {
        createStore: (opts) => ({
          ...createHostMonitorStore(opts),
          saveRuns: () => {
            throw new Error("disk full");
          },
        }),
      });
      h.list(0, ...LIST);
      expect(h.monitor.run(ONE)!.runs).toMatchObject([{ ref: ONE, endedAtS: null }]);
      h.list(15);
      expect(h.monitor.run(ONE)!.runs).toMatchObject([{ ref: ONE, endedAtS: S0 + 15 }]);
      await h.monitor.stop();
    });

    test("one known from its record alone is found; once its container has a run, its reference leads there", async () => {
      const open = { ...recordedRun(C3, 100), endedAtS: null };
      const endOnly = { ...recordedRun(null, 100, "end"), startedAtS: null };
      const undated = { ...recordedRun(null, 0, "undated"), startedAtS: null, endedAtS: null };
      const ahead = { ...recordedRun(null, -500, "ahead"), endedAtS: null };
      const h = await started([ahead, open, endOnly, undated]);
      h.list(0);
      // Before the first list nobody knows who held the cards.
      for (const [run, fromS] of [[open, S0 - 100], [endOnly, S0 - 95], [undated, S0], [ahead, S0]] as const) {
        const ref = refOf(run.id);
        expect(h.monitor.run(ref)).toEqual({
          ...NOTHING,
          fromS,
          toS: S0,
          records: { readAtS: S0, incomplete: false },
          recorded: [{ ...run, ref }],
          unknown: fromS === S0 ? [] : [{ fromS, toS: S0 }],
        });
      }
      const id = `c:${"c3".repeat(32)}`;
      const seen = refOf(`${id}@${S0 + 15}`);
      h.list(15, holder(id));
      // With the run's own reference in it, from the run's own beginning.
      const led = h.monitor.run(refOf(open.id));
      expect(led).toMatchObject({ fromS: S0 + 15, toS: S0 + 15, runs: [{ id, ref: seen, endedAtS: null }], recorded: [], unique: true });
      expect(led).toEqual(h.monitor.run(seen));
      expect(h.failures).toEqual([]);
      await h.monitor.stop();
    });

    test("a record's reference leads to the newest run of its container, also after its end and a restart", async () => {
      const h = await started([recordedRun(C3, 10)]);
      const id = `c:${"c3".repeat(32)}`;
      const led = () => h.monitor.run(refOf(`r:c:${C3}`))!.runs.map(({ ref, endedAtS }) => [ref, endedAtS]);
      h.list(0, holder(id));
      expect(led()).toEqual([[refOf(`${id}@${S0}`), null]]);
      h.list(15);
      expect(led()).toEqual([[refOf(`${id}@${S0}`), S0 + 15]]);
      h.list(30, holder(id));
      h.list(45);
      expect(led()).toEqual([[refOf(`${id}@${S0 + 30}`), S0 + 45]]);
      await h.monitor.stop();
      await h.monitor.start();
      // The records are read anew.
      await turn();
      expect(led()).toEqual([[refOf(`${id}@${S0 + 30}`), S0 + 45]]);
      await h.monitor.stop();
    });

    test("a run that a record leads to counts once, and beside another one with that reference it is not the only one", async () => {
      const [id, process] = [`c:${"c3".repeat(32)}`, "p:42:1000"];
      // The record and the process share a reference; the container's run has its own.
      const h = await started([recordedRun(C3, 10)], { refOfRun: (run) => (run.id === id ? "c3c3c3c3c3c3" : UNKNOWN) });
      h.list(0, holder(id));
      expect(h.monitor.run(UNKNOWN)).toMatchObject({ runs: [{ id, ref: C3 }], unique: true });
      h.list(15, holder(id), holder(process, "process"));
      expect(h.monitor.run(UNKNOWN)).toMatchObject({ fromS: S0 + 15, runs: [{ id: process, ref: UNKNOWN }], unique: false });
      await h.monitor.stop();
      // Found by its own reference and through its record: one run.
      const same = await started([recordedRun(C3, 10)], { stateDir: join(stateDir, "same"), refOfRun: () => UNKNOWN });
      same.list(0, holder(id));
      expect(same.monitor.run(UNKNOWN)).toMatchObject({ runs: [{ id }], recorded: [], unique: true });
      await same.monitor.stop();
    });

    test("one that a list of 200 leaves out is found all the same", async () => {
      const h = await started(Array.from({ length: 202 }, (_, i) => recordedRun(null, i, String(i))));
      const ref = refOf("r:p:201");
      expect(h.monitor.runs(3_600).recorded.map((run) => run.ref)).not.toContain(ref);
      expect(h.monitor.run(ref)!.recorded).toMatchObject([{ id: "r:p:201", ref }]);
      await h.monitor.stop();
    });

    test("one that is not kept is an answer without a run", async () => {
      for (const runRecords of ["/example", null]) {
        const h = await started([recordedRun(C3, 10)], { stateDir: join(stateDir, String(runRecords !== null)), runRecords });
        h.list(0, ...LIST);
        const records = runRecords === null ? null : { readAtS: S0, incomplete: false };
        expect(h.monitor.run(UNKNOWN)).toEqual({ ...NOTHING, fromS: S0, toS: S0, records });
        // A key is no reference.
        expect(h.monitor.run(`c:${ID}@${S0}`)).toMatchObject({ runs: [], recorded: [] });
        expect(h.failures).toEqual([]);
        await h.monitor.stop();
      }
    });

    test("of two with one reference the one that began later is answered, and that there is another", async () => {
      const refOfRun = () => UNKNOWN;
      const two = await started([], { stateDir: join(stateDir, "two"), refOfRun });
      two.list(0, LIST[0]!);
      expect(two.monitor.run(UNKNOWN)).toMatchObject({ runs: [{ id: LIST[0]!.id }], unique: true });
      two.list(15, ...LIST);
      expect(two.monitor.run(UNKNOWN)).toMatchObject({ fromS: S0 + 15, runs: [{ id: "p:42:1000" }], recorded: [], unique: false });
      await two.monitor.stop();
      // Beside a run that began at S0: what a record says of its own times.
      const cases = [
        { startedAtS: S0 - 10, endedAtS: S0 + 10, newer: false },
        { startedAtS: S0 + 5, endedAtS: null, newer: true },
        { startedAtS: null, endedAtS: S0 + 5, newer: true },
        { startedAtS: null, endedAtS: S0 - 5, newer: false },
        { startedAtS: null, endedAtS: null, newer: false },
      ];
      for (const [i, { newer, ...times }] of cases.entries()) {
        const h = await started([{ ...recordedRun(C3, 0), ...times }], { stateDir: join(stateDir, String(i)), refOfRun });
        h.list(0, LIST[0]!);
        h.list(15, LIST[0]!);
        const { runs, recorded, fromS, unique } = h.monitor.run(UNKNOWN)!;
        expect([i, runs.length, recorded.length, fromS, unique]).toEqual([i, newer ? 0 : 1, newer ? 1 : 0, newer ? S0 + 5 : S0, false]);
        await h.monitor.stop();
      }
    });

    test("before the records were ever read none is found, nor told as not kept; when not all could be, the answer says so", async () => {
      const { createRecords } = standIn(undefined, [recordedRun(C3, 10)]);
      const cases = [
        { readAtS: null, incomplete: false, answered: false },
        // The first pass failed: nothing was read either.
        { readAtS: null, incomplete: true, answered: false },
        { readAtS: S0, incomplete: true, answered: true },
      ];
      for (const [i, { answered, ...records }] of cases.entries()) {
        const h = await started([], {
          stateDir: join(stateDir, String(i)),
          createRecords: (opts) => ({ ...createRecords(opts), state: () => records }),
        });
        h.list(0, ...LIST);
        if (answered) {
          expect(h.monitor.run(UNKNOWN)).toEqual({ ...NOTHING, fromS: S0, toS: S0, records });
          expect(h.monitor.run(ONE)).toMatchObject({ runs: [{ ref: ONE }], records, unique: true });
        } else {
          // Also not the run that holds a card now, nor one that is known from its record alone.
          expect([UNKNOWN, ONE, refOf(`r:c:${C3}`)].map((ref) => h.monitor.run(ref))).toEqual([null, null, null]);
        }
        expect(h.failures).toEqual([]);
        await h.monitor.stop();
      }
    });

    test("a run is not called the only one with its reference before the records were searched", async () => {
      const { createRecords } = standIn(undefined, [recordedRun(C3, 10)]);
      let readAtS: number | null = null;
      const h = await started([], {
        refOfRun: () => UNKNOWN,
        createRecords: (opts) => {
          const reader = createRecords(opts);
          return {
            ...reader,
            recordedIn: (fromS, toS) => (readAtS === null ? [] : reader.recordedIn(fromS, toS)),
            state: () => ({ readAtS, incomplete: false }),
          };
        },
      });
      h.list(0, LIST[0]!);
      expect(h.monitor.run(UNKNOWN)).toBeNull();
      readAtS = S0;
      expect(h.monitor.run(UNKNOWN)).toMatchObject({ runs: [{ id: LIST[0]!.id }], recorded: [], unique: false });
      expect(h.failures).toEqual([]);
      await h.monitor.stop();
    });

    test("a server that reads no records waits for none", async () => {
      const h = await started([], { runRecords: null, createRecords: never });
      h.list(0, ...LIST);
      expect(h.monitor.run(ONE)).toMatchObject({ runs: [{ ref: ONE, record: null }], records: null, unique: true });
      expect(h.failures).toEqual([]);
      await h.monitor.stop();
    });

    test("when the history cannot be read, none is told as not kept", async () => {
      const failing = (over: Partial<ReturnType<typeof createHostMonitorStore>>): Parameters<typeof setup>[0] => ({
        createStore: (opts) => ({ ...createHostMonitorStore({ ...opts, dir: null }), ...over }),
      });
      const fail = () => {
        throw new Error("cannot read");
      };
      const alone = refOf(`r:c:${C3}`);
      for (const [over, ref] of [[{ runKeys: fail }, UNKNOWN], [{ runAt: fail }, ONE], [{ containersWithRuns: fail }, alone]] as const) {
        const h = await started([recordedRun(C3, 10)], failing(over));
        h.list(0, ...LIST);
        expect(h.monitor.run(ref)).toBeNull();
        expect(h.failures).toEqual(["host-monitor: the run of a reference could not be looked up"]);
        await h.monitor.stop();
        // Nor by a monitor that was stopped.
        expect(h.monitor.run(ONE)).toBeNull();
      }
      // A file that is no database: the runs in it are not known.
      const dir = join(stateDir, "broken");
      mkdirSync(dir);
      writeFileSync(join(dir, HOST_MONITOR_FILE), "no database, only some text that is long enough".repeat(20));
      for (const runRecords of ["/example", null]) {
        const h = await started([recordedRun(C3, 10)], { stateDir: dir, runRecords });
        expect([h.monitor.run(UNKNOWN), h.monitor.run(alone)]).toEqual([null, null]);
        await h.monitor.stop();
      }
    });

    test("the runs of the example have theirs through the same code", async () => {
      const h = setup({ mode: "synthetic", gpuProvider: undefined, createRecords: never });
      await h.monitor.start();
      h.clock.advance(30 * MINUTE);
      const { runs, recorded } = h.monitor.runs(86_400);
      expect([runs.length, recorded.length]).toEqual([6, 2]);
      for (const run of runs) {
        expect(run.ref).toBe(refOf(`${run.id}@${run.firstSeenS}`));
        expect(h.monitor.run(run.ref)).toMatchObject({ fromS: run.firstSeenS, runs: [run], recorded: [], unique: true });
      }
      for (const run of recorded) {
        expect(run.ref).toBe(refOf(run.id));
        expect(h.monitor.run(run.ref)).toMatchObject({ fromS: run.startedAtS, runs: [], recorded: [run], unique: true });
      }
      expect(h.monitor.run(UNKNOWN)).toMatchObject({ runs: [], recorded: [] });
      expect(h.failures).toEqual([]);
      await h.monitor.stop();
    });
  });
});

describe("runs over time", () => {
  const S0 = T0 / 1000;
  const holder = (id: string): HostHolder => ({
    id,
    kind: "container",
    container: id.slice(2),
    account: "root",
    own: false,
    startedAtS: S0 - 60,
    engine: "vLLM",
    model: "example-org/example-model",
    program: "vllm",
    settings: [],
    enginePort: null,
    enginePage: true,
    cards: [{ index: 0, memoryUsedBytes: 10 * GIB, processes: 1 }],
  });
  /** One list every 15 seconds for as long as it says, the clock going with it. */
  const deliverFor = (
    h: ReturnType<typeof setup>,
    fake: ReturnType<typeof fakeProvider>,
    ms: number,
    list: HostHolder[],
  ) => {
    for (let left = ms; left > 0; left -= 15_000) {
      h.clock.advance(15_000);
      fake.deliverHolders({ atMs: h.clock.deps.now(), list });
    }
  };

  test("every list of holders goes into the record; one that could not be read changes nothing", async () => {
    const fake = fakeProvider();
    const h = setup({ gpuProvider: fake.provider });
    await h.monitor.start();
    deliverFor(h, fake, 60_000, [holder("c:one")]);
    fake.deliverHolders(null);
    h.clock.advance(15_000);
    fake.deliverHolders(null);
    deliverFor(h, fake, 15_000, [holder("c:one")]);
    deliverFor(h, fake, 15_000, []);
    const { runs, unknown, truncated } = h.monitor.runs(60);
    expect(runs).toMatchObject([
      { id: "c:one", firstSeenS: S0 + 15, lastSeenS: S0 + 90, endedAtS: S0 + 105, endedUnseen: false },
    ]);
    expect(unknown).toEqual([]);
    expect(truncated).toBe(false);
    await h.monitor.stop();
  });

  test("a pause is a stretch nobody read, and a list that comes late is not taken", async () => {
    const fake = fakeProvider();
    const h = setup({ gpuProvider: fake.provider });
    await h.monitor.start();
    deliverFor(h, fake, 60_000, [holder("c:one")]);
    await h.monitor.setQuiet(true);
    fake.deliverHolders({ atMs: h.clock.deps.now(), list: [] });
    h.clock.advance(600_000);
    expect(h.monitor.runs(600)).toMatchObject({
      runs: [{ lastSeenS: S0 + 60, endedAtS: null }],
      unknown: [{ fromS: S0 + 60, toS: S0 + 660 }],
    });
    await h.monitor.setQuiet(false);
    deliverFor(h, fake, 15_000, []);
    expect(h.monitor.runs(600)).toMatchObject({
      runs: [{ endedAtS: S0 + 675, endedUnseen: true }],
      unknown: [{ fromS: S0 + 75, toS: S0 + 675 }],
    });
    await h.monitor.stop();
  });

  test("a stop writes the last word, so the next start goes on with the run", async () => {
    const fake = fakeProvider();
    const h = setup({ gpuProvider: fake.provider });
    await h.monitor.start();
    // The last of these lists is no minute's write of its own.
    deliverFor(h, fake, 105_000, [holder("c:one")]);
    await h.monitor.stop();
    // Stopped, nothing is known, and nothing is claimed.
    expect(h.monitor.runs(60)).toEqual({
      fromS: S0 + 45,
      toS: S0 + 105,
      runs: [],
      truncated: false,
      unknown: [{ fromS: S0 + 45, toS: S0 + 105 }],
      records: null,
      recorded: [],
      recordedTruncated: false,
    });
    await h.monitor.start();
    deliverFor(h, fake, 15_000, [holder("c:one")]);
    expect(h.monitor.runs(60)).toMatchObject({
      runs: [{ firstSeenS: S0 + 15, lastSeenS: S0 + 120, endedAtS: null }],
      unknown: [],
    });
    await h.monitor.stop();
  });

  test("a gap is counted in the intervals of the holders, also when samples are rarer", async () => {
    const fake = fakeProvider();
    const h = setup({ gpuProvider: fake.provider, intervalMs: 60_000 });
    await h.monitor.start();
    fake.deliverHolders({ atMs: T0, list: [] });
    h.clock.advance(180_000);
    expect(h.monitor.runs(180).unknown).toEqual([]);
    h.clock.advance(1_000);
    expect(h.monitor.runs(180).unknown).toEqual([{ fromS: S0 + 1, toS: S0 + 181 }]);
    await h.monitor.stop();
  });

  test("the example provider leaves new runs with every cycle, in its own file", async () => {
    const h = setup({ mode: "synthetic", gpuProvider: undefined });
    await h.monitor.start();
    // Two whole cycles and the busy part of a third.
    h.clock.advance(50 * 60_000);
    const { runs, unknown } = h.monitor.runs(50 * 60);
    expect(unknown).toEqual([]);
    expect(runs).toHaveLength(9);
    expect(new Set(runs.map((run) => run.id)).size).toBe(9);
    expect(runs.map((run) => run.endedAtS === null)).toEqual([...Array(6).fill(false), true, true, true]);
    const [first] = runs.filter((run) => run.engine === "vLLM");
    expect(first!.cards).toEqual([0, 1]);
    // From the third minute of the cycle to the sixteenth, most of it serving.
    const { usage } = first!;
    expect(usage!.lengthS).toBe(first!.endedAtS! - first!.firstSeenS);
    expect(usage!.coveredS).toBeGreaterThan(0.95 * usage!.lengthS);
    expect(usage!.coveredS).toBeLessThanOrEqual(usage!.lengthS);
    expect(usage!.utilPercent).toBeGreaterThan(60);
    expect(usage!.utilPercent).toBeLessThan(95);
    expect(usage!.powerW).toBeGreaterThan(300);
    expect(usage!.powerW).toBeLessThan(600);
    expect(usage!.energyWh).toBeCloseTo((usage!.powerW! * usage!.lengthS) / 3600, 0);
    expect(usage!.hottestC).toBeGreaterThan(70);
    // One that is still going has them so far.
    expect(runs.at(-1)!.usage!.energyWh).toBeGreaterThan(0);
    // What its engine wrote while it served, eleven of its thirteen minutes. The
    // example whose engine is never read has no tokens.
    expect(usage!.tokensOutPerS).toBeGreaterThan(1_800);
    expect(usage!.tokensOutPerS).toBeLessThan(2_400);
    expect(usage!.tokensOut! / usage!.tokensOutPerS!).toBeGreaterThan(620);
    expect(usage!.tokensOut! / usage!.tokensOutPerS!).toBeLessThan(680);
    // Told until its end, so that the page need not say "at least".
    expect(usage!.tokensOutMore).toBe(false);
    const other = runs.find((run) => run.engine === "llama.cpp")!;
    expect(other.usage).toMatchObject({ tokensOut: null, tokensOutPerS: null, tokensOutMore: false });
    // The eleven minutes in which it served, without the first and the last of them.
    const { steady } = first!;
    expect(steady).toMatchObject({ fromS: S0 + 6 * 60, toS: S0 + 15 * 60, coveredS: 540, tokensCoveredS: 540 });
    expect(steady!.utilPercent!).toBeGreaterThan(usage!.utilPercent!);
    expect(steady!.powerW!).toBeGreaterThan(usage!.powerW!);
    expect(steady!.tokensOutPerS!).toBeGreaterThan(1_800);
    expect(other.steady).toMatchObject({ fromS: S0 + 6 * 60, toS: S0 + 15 * 60, tokensOutPerS: null, tokensCoveredS: null });
    expect(runs.slice(-3).map((run) => run.steady)).toEqual([null, null, null]);
    await h.monitor.stop();
    expect(existsSync(join(stateDir, HOST_MONITOR_FILE))).toBe(false);
  });

  test("a history that cannot be read leaves a run without usage, and with its end", async () => {
    const fake = fakeProvider();
    const h = setup({
      gpuProvider: fake.provider,
      createStore: (opts) => ({
        ...createHostMonitorStore({ ...opts, dir: null }),
        figuresIn: () => {
          throw new Error("cannot read");
        },
      }),
    });
    await h.monitor.start();
    deliverFor(h, fake, 15_000, [holder("c:one")]);
    expect(h.monitor.runs(60).runs).toMatchObject([{ endedAtS: null, usage: null }]);
    deliverFor(h, fake, 15_000, []);
    expect(h.monitor.runs(60).runs).toMatchObject([{ endedAtS: S0 + 30, usage: null }]);
    expect(new Set(h.failures)).toEqual(
      new Set(["host-monitor: what a run used could not be worked out"]),
    );
    await h.monitor.stop();
  });

  describe("the steady part of runs that were recorded before there was one", () => {
    const MINUTE_S = 60;
    /** A run on card 0 as it was written then. */
    const older = (id: string, firstSeenS: number, endedAtS: number | null, over: Partial<HostRun> = {}): HostRun => {
      const { cards, startedAtS, enginePage, ...described } = holder(id);
      const times = { firstSeenS, lastSeenS: endedAtS ?? firstSeenS, endedAtS, endedUnseen: false };
      return { ...described, startedAtS, ...times, cards: [0], peakMemoryBytes: null, usage: null, ...over };
    };
    /** A file with a card that worked from half an hour ago until a quarter of an hour ago, and these runs. */
    function fileWith(...runs: HostRun[]) {
      const store = createHostMonitorStore({ dir: stateDir, intervalMs: INTERVAL, now: () => T0 });
      for (let s = S0 - 30 * MINUTE_S; s < S0 - 15 * MINUTE_S; s += INTERVAL / 1000) {
        store.record(s * 1000, { "gpu.0.util": 90, "gpu.0.power": 300, "gpu.0.temp": 70 });
      }
      store.saveRuns({ runs, unread: [], listAtMs: T0 });
      store.close();
    }
    /** All these runs were on card 0 at the same time. */
    const partFor = (fromS: number, toS: number) => ({
      ...{ fromS, toS, utilPercent: 90, powerW: 300, hottestC: 70, coveredS: toS - fromS },
      ...{ tokensOutPerS: null, tokensCoveredS: null, shared: true },
    });
    /** The monitor on that file, telling what it writes and how often the minutes are read. */
    function watched(over: Partial<ReturnType<typeof createHostMonitorStore>> = {}) {
      const saved: string[][] = [];
      let reads = 0;
      const h = setup({
        createStore: (opts) => {
          const store = createHostMonitorStore(opts);
          return {
            ...store,
            minutesIn: (...args) => {
              reads++;
              return store.minutesIn(...args);
            },
            saveSteady: (found) => {
              saved.push(found.map(({ id }) => id));
              store.saveSteady(found);
            },
            ...over,
          };
        },
      });
      const steady = () => Object.fromEntries(h.monitor.runs(7 * 86_400).runs.map((run) => [run.id, run.steady]));
      return { ...h, saved, steady, reads: () => reads };
    }

    test("is worked out once, after a start, for those whose minutes are still kept", async () => {
      const [fromS, toS] = [S0 - 30 * MINUTE_S, S0 - 15 * MINUTE_S];
      fileWith(
        older("c:seen", fromS, toS),
        // Its end was not seen: what is known of it ends with its last sight.
        older("c:unseen", fromS, S0 - 60, { endedUnseen: true, lastSeenS: S0 - 20 * MINUTE_S }),
        older("c:short", fromS, fromS + 5 * MINUTE_S),
        older("c:gone", S0 - 50 * 3_600, S0 - 49 * 3_600),
        older("c:open", fromS, null),
        // It was asked already, and had none.
        older("c:none", fromS, toS, { steady: null }),
      );
      const expected = {
        "c:seen": partFor(fromS + 60, toS - 60),
        "c:unseen": partFor(fromS + 60, S0 - 21 * MINUTE_S),
        "c:short": null,
        "c:gone": null,
        "c:open": null,
        "c:none": null,
      };
      const h = watched();
      await h.monitor.start();
      // The start did not wait for it.
      expect([h.saved, h.reads()]).toEqual([[], 0]);
      expect(h.steady()).toMatchObject({ "c:seen": null });
      h.clock.advance(1_000);
      expect(h.steady()).toEqual(expected);
      expect(h.saved).toEqual([["c:unseen", "c:seen", "c:short"]]);
      expect(h.reads()).toBe(3);
      expect(h.clock.timers.size).toBe(2);
      await h.monitor.stop();

      const again = watched();
      await again.monitor.start();
      again.clock.advance(1_000);
      expect([again.saved, again.reads()]).toEqual([[], 0]);
      expect(again.steady()).toEqual(expected);
      expect(again.failures).toEqual([]);
      await again.monitor.stop();
    });

    test("at most 200 at a start, a few at a time; a stop ends it, and the next start goes on", async () => {
      fileWith(...Array.from({ length: 230 }, (_, i) => older(`c:${i}`, S0 - 1_800, S0 - 900 + i)));
      const h = watched();
      await h.monitor.start();
      for (let ms = 0; ms < 60_000 && h.saved.length < 3; ms += 10) h.clock.advance(10);
      await h.monitor.stop();
      expect(h.clock.timers.size).toBe(0);
      expect(h.saved).toHaveLength(3);
      // Those that ended last come first.
      expect(h.saved[0]![0]).toBe("c:229");
      const before = h.saved.flat();
      expect(before.length).toBeLessThanOrEqual(30);

      await h.monitor.start();
      h.clock.advance(60_000);
      const after = h.saved.flat().slice(before.length);
      expect(after).toHaveLength(200);
      expect(new Set([...before, ...after]).size).toBe(before.length + 200);
      expect(Math.max(...h.saved.map((ids) => ids.length))).toBeLessThanOrEqual(10);
      await h.monitor.stop();
    });

    test("when the minutes cannot be read it is left for the next start, and logged once", async () => {
      fileWith(...Array.from({ length: 30 }, (_, i) => older(`c:${i}`, S0 - 1_800, S0 - 900)));
      const h = watched({
        minutesIn: () => {
          throw new Error("cannot read");
        },
      });
      await h.monitor.start();
      h.clock.advance(60_000);
      expect(h.failures).toEqual(["host-monitor: the steady part of earlier runs could not be worked out"]);
      expect(h.monitor.runs(3_600).runs).toHaveLength(30);
      await h.monitor.stop();
      const next = watched();
      await next.monitor.start();
      next.clock.advance(60_000);
      expect(next.steady()["c:7"]).toEqual(partFor(S0 - 1_740, S0 - 960));
      await next.monitor.stop();
    });
  });

  test("minutes that cannot be read leave a run without a steady part, and with its end and its usage", async () => {
    const fake = fakeProvider();
    const h = setup({
      gpuProvider: fake.provider,
      createStore: (opts) => ({
        ...createHostMonitorStore({ ...opts, dir: null }),
        minutesIn: () => {
          throw new Error("cannot read");
        },
      }),
    });
    await h.monitor.start();
    deliverFor(h, fake, 15_000, [holder("c:one")]);
    deliverFor(h, fake, 15_000, []);
    expect(h.monitor.runs(60).runs).toMatchObject([{ endedAtS: S0 + 30, usage: { lengthS: 15 }, steady: null }]);
    expect(h.failures).toEqual(["host-monitor: the steady part of a run could not be worked out"]);
    await h.monitor.stop();
  });

  test("off, there is no record", async () => {
    const h = setup({ mode: "off", stateDir: join(stateDir, "not-there-yet") });
    await h.monitor.start();
    expect(h.monitor.runs(60).runs).toEqual([]);
    expect(h.monitor.run("0123456789ab")).toBeNull();
    expect(existsSync(join(stateDir, "not-there-yet"))).toBe(false);
  });

  test("a record that cannot be written is logged, and the summary still has the holders", async () => {
    const fake = fakeProvider();
    const h = setup({
      gpuProvider: fake.provider,
      createStore: (opts) => ({
        ...createHostMonitorStore({ ...opts, dir: null }),
        saveRuns: () => {
          throw new Error("disk full");
        },
        runsIn: () => {
          throw new Error("disk full");
        },
      }),
    });
    await h.monitor.start();
    const list = { atMs: T0, list: [holder("c:one")] };
    expect(() => fake.deliverHolders(list)).not.toThrow();
    expect(h.summary().holders).toEqual(list);
    expect(h.failures).toEqual(["host-monitor: the runs were not recorded"]);
    expect(h.monitor.runs(60)).toMatchObject({ runs: [], unknown: [{ fromS: S0 - 60, toS: S0 }] });
    await h.monitor.stop();
  });
});

describe("what needs a look", () => {
  /** atMs: when it starts, after T0. */
  const start = async (over: Parameters<typeof setup>[0] = {}, atMs = 0) => {
    const fake = fakeProvider();
    const h = setup({ gpuProvider: fake.provider, ...over });
    h.clock.advance(atMs);
    await h.monitor.start();
    const kinds = () => h.summary().watch?.concerns.map(({ kind }) => kind);
    let ms = atMs;
    /** Lets one interval pass, and the reader answer at its end. */
    const next = (...gpus: GpuReading[]) => {
      ms += INTERVAL;
      h.clock.advance(INTERVAL);
      fake.deliver(gpus, T0 + ms);
    };
    return { ...h, fake, kinds, next };
  };

  test("nothing at first; a hot card, one that is gone, a full filesystem and the memory each when they are", async () => {
    let fillPercent = 50;
    let free = 32;
    const h = await start({
      readHost: () => ({ ...HOST, memoryUsedBytes: (64 - free) * GIB }),
      readVolumes: async (atMs) => ({
        atMs,
        list: [{ id: "data", mount: "/data", totalBytes: 100, usedBytes: fillPercent, fillPercent }],
      }),
    });
    // Nothing was looked at yet.
    expect(h.summary().watch).toBeNull();
    for (let i = 0; i < 3; i++) h.next(card(0), card(1));
    expect(h.kinds()).toEqual([]);
    for (let i = 0; i < 3; i++) h.next(card(0), card(1, { tempC: 86, tempMarginC: 4 }));
    expect(h.kinds()).toEqual(["card-hot"]);
    for (let i = 0; i < 3; i++) h.next(card(1));
    expect(h.kinds()).toEqual(["card-gone"]);
    expect(h.monitor.events(3600).concerns.map(({ kind, subject }) => [kind, subject.card])).toEqual([
      ["card-hot", 1],
      ["card-gone", 0],
    ]);
    fillPercent = 95;
    free = 1;
    for (let i = 0; i < 12; i++) h.next(card(0), card(1));
    await new Promise((done) => setTimeout(done, 0));
    expect(h.kinds()?.sort()).toEqual(["memory-low", "volume-full"]);
    await h.monitor.stop();
  });

  test("a reader that is silent, not during a pause, and gone with the next answer", async () => {
    const h = await start();
    for (let i = 0; i < 3; i++) h.next(card(0));
    h.clock.advance(6 * INTERVAL);
    expect(h.kinds()).toEqual([]);
    h.clock.advance(INTERVAL);
    expect(h.kinds()).toEqual(["reader-silent"]);
    await h.monitor.setQuiet(true);
    expect(h.kinds()).toEqual([]);
    h.clock.advance(60_000);
    expect(h.kinds()).toEqual([]);
    await h.monitor.setQuiet(false);
    h.clock.advance(7 * INTERVAL);
    expect(h.kinds()).toEqual(["reader-silent"]);
    for (let i = 0; i < 3; i++) h.fake.deliver([card(0)], T0 + 125_000 + i * INTERVAL);
    expect(h.kinds()).toEqual([]);
    await h.monitor.stop();
  });

  test("after a resume nothing is said to be well before the reader answered three times", async () => {
    const h = await start();
    for (let i = 0; i < 3; i++) h.next(card(0));
    expect(h.kinds()).toEqual([]);
    await h.monitor.setQuiet(true);
    await h.monitor.setQuiet(false);
    const told: unknown[] = [h.kinds()];
    for (let i = 0; i < 3; i++) {
      h.next(card(0, { tempC: 88, tempMarginC: 2 }));
      told.push(h.kinds());
    }
    expect(told).toEqual([undefined, undefined, undefined, ["card-hot"]]);
    await h.monitor.stop();

    // The same when it was started in a pause.
    const own = { stateDir: join(stateDir, "paused") };
    const paused = await start(own);
    await paused.monitor.setQuiet(true);
    await paused.monitor.stop();
    const later = await start(own, 60_000);
    later.clock.advance(3 * INTERVAL);
    expect(later.kinds()).toEqual([]);
    await later.monitor.setQuiet(false);
    const after: unknown[] = [later.kinds()];
    for (let i = 0; i < 3; i++) {
      later.clock.advance(INTERVAL);
      later.fake.deliver([card(0)], T0 + 75_000 + (i + 1) * INTERVAL);
      after.push(later.kinds());
    }
    expect(after).toEqual([undefined, undefined, undefined, []]);
    await later.monitor.stop();
  });

  test("without cards there is no reader to wait for, after a start and after a resume", async () => {
    const h = setup();
    const kinds = () => h.summary().watch?.concerns;
    await h.monitor.start();
    const told: unknown[] = [];
    for (let i = 0; i < 3; i++) {
      told.push(kinds());
      h.clock.advance(INTERVAL);
    }
    // The filesystems and the memory were looked at by the third sample.
    expect(told).toEqual([undefined, undefined, []]);
    await h.monitor.setQuiet(true);
    expect(kinds()).toEqual([]);
    await h.monitor.setQuiet(false);
    expect(kinds()).toEqual([]);
    h.clock.advance(INTERVAL);
    expect(kinds()).toEqual([]);
    await h.monitor.stop();
  });

  test("the example says that nothing needs a look, after a start and after a resume", async () => {
    const h = setup({ mode: "synthetic", gpuProvider: undefined });
    await h.monitor.start();
    h.clock.advance(3 * INTERVAL);
    expect(h.summary().watch?.concerns).toEqual([]);
    await h.monitor.setQuiet(true);
    await h.monitor.setQuiet(false);
    expect(h.summary().watch).toBeNull();
    h.clock.advance(3 * INTERVAL);
    expect(h.summary().watch?.concerns).toEqual([]);
    await h.monitor.stop();
  });

  describe("a card that is gone, across restarts", () => {
    const DAY = 86_400_000;
    const both = [card(0), card(1)];
    const gone = { kind: "card-gone", subject: { card: 1 } };

    test("a restart after one answer without it: not known at first, then told", async () => {
      const before = await start();
      for (let i = 0; i < 3; i++) before.next(...both);
      before.next(card(0));
      await before.monitor.stop();
      const h = await start({}, 60_000);
      // The cards that were there last.
      expect(h.summary().gpus.map(({ index }) => index)).toEqual([0]);
      const told: unknown[] = [h.kinds()];
      for (let i = 0; i < 3; i++) {
        h.next(card(0));
        told.push(h.kinds());
      }
      expect(told).toEqual([undefined, undefined, undefined, ["card-gone"]]);
      expect(h.summary().watch!.concerns).toEqual([expect.objectContaining({ ...gone, beganAtS: T0 / 1000 + 65 })]);
      await h.monitor.stop();
    });

    test("a restart after it was told: the same concern, until the card is back", async () => {
      const before = await start();
      before.next(...both);
      for (let i = 0; i < 3; i++) before.next(card(0));
      const [concern] = before.summary().watch!.concerns;
      expect(concern).toMatchObject(gone);
      await before.monitor.stop();
      const h = await start({}, 60_000);
      for (let i = 0; i < 5; i++) {
        expect(h.summary().watch?.concerns).toEqual([concern!]);
        h.next(card(0));
      }
      h.next(...both);
      expect(h.kinds()).toEqual([]);
      expect(h.monitor.events(3600).concerns).toEqual([expect.objectContaining({ id: concern!.id, endedAtS: T0 / 1000 + 90 })]);
      await h.monitor.stop();
    });

    test("seven days after it was last seen it is no longer expected", async () => {
      const before = await start();
      for (let i = 0; i < 3; i++) before.next(...both);
      for (let i = 0; i < 3; i++) before.next(card(0));
      const [concern] = before.summary().watch!.concerns;
      expect(concern).toMatchObject(gone);
      await before.monitor.stop();
      // Last seen 15 seconds after T0.
      const h = await start({}, 7 * DAY + 5_000);
      h.next(card(0));
      expect(h.summary().watch?.concerns).toEqual([concern!]);
      h.next(card(0));
      h.next(card(0));
      expect(h.kinds()).toEqual([]);
      const told = h.monitor.events(8 * 86_400).concerns;
      expect(told).toEqual([{ ...concern!, endedAtS: T0 / 1000 + 7 * 86_400 + 15, noLongerExpected: true }]);
      await h.monitor.stop();
      const later = await start({}, 7 * DAY + 60_000);
      for (let i = 0; i < 4; i++) later.next(card(0));
      expect(later.kinds()).toEqual([]);
      await later.monitor.stop();
    });

    test("a list saved without times counts as seen at the start", async () => {
      const store = createHostMonitorStore({ dir: stateDir, intervalMs: INTERVAL, now: () => T0 });
      const facts = { name: "Example GPU 48GB", memoryTotalBytes: 48 * GIB, powerLimitW: 300 };
      store.writeState("cards", JSON.stringify({ source: "nvidia-smi", cards: [0, 1].map((index) => ({ index, ...facts })) }));
      store.close();
      const h = await start({}, 30 * DAY);
      expect(h.summary().gpus.map(({ index }) => index)).toEqual([0, 1]);
      for (let i = 0; i < 3; i++) h.next(card(0));
      expect(h.kinds()).toEqual(["card-gone"]);
      await h.monitor.stop();
    });

    test("while the cards stay the same their time is written once an hour", async () => {
      const MINUTE = 60_000;
      const saved: string[] = [];
      const h = await start({
        intervalMs: MINUTE,
        createStore: (opts) => {
          const store = createHostMonitorStore(opts);
          return {
            ...store,
            writeState: (key, value) => {
              if (key === "cards") saved.push(value!);
              store.writeState(key, value);
            },
          };
        },
      });
      for (let i = 0; i <= 121; i++) h.fake.deliver(both, T0 + i * MINUTE);
      const facts = { name: "Example GPU 48GB", memoryTotalBytes: 48 * GIB, powerLimitW: 300 };
      expect(saved.map((text) => JSON.parse(text))).toEqual(
        [0, 60, 120].map((minute) => ({
          source: "nvidia-smi",
          cards: [0, 1].map((index) => ({ index, ...facts, seenAtMs: T0 + minute * MINUTE, missing: false })),
        })),
      );
      // One that is gone is written down at once, with the time it was seen last.
      h.fake.deliver([card(0)], T0 + 122 * MINUTE);
      expect(JSON.parse(saved.at(-1)!).cards).toMatchObject([
        { index: 0, seenAtMs: T0 + 122 * MINUTE, missing: false },
        { index: 1, seenAtMs: T0 + 121 * MINUTE, missing: true },
      ]);
      await h.monitor.stop();
    });
  });

  describe("a card that reads busy while nothing holds it", () => {
    const stuck = card(0, { utilPercent: 100, memoryUsedBytes: 3 * 1024 ** 2, powerW: 210 });
    const holds = (index: number): HostHolder => ({
      ...{ id: "c:one", kind: "container", container: "one", account: "root", own: false, startedAtS: T0 / 1000 - 60 },
      ...{ engine: null, model: null, program: "python", settings: [], enginePort: null, enginePage: false },
      cards: [{ index, memoryUsedBytes: 10 * GIB, processes: 1 }],
    });
    /** So many answers of the reader; with every third a list, unless there is none. */
    const pass = (h: Awaited<ReturnType<typeof start>>, answers: number, list?: HostHolder[] | null) => {
      for (let i = 0; i < answers; i++) {
        if (list !== undefined && i % 3 === 0) {
          h.fake.deliverHolders(list && { atMs: h.clock.deps.now(), list });
        }
        h.next(stuck, card(1));
      }
    };

    test("the lists reach the rule also where no engine is read; a holder ends it", async () => {
      const h = await start();
      pass(h, 12, [holds(1)]);
      expect(h.kinds()).toEqual([]);
      pass(h, 1, [holds(1)]);
      expect(h.summary().watch!.concerns).toEqual([
        expect.objectContaining({ kind: "card-unheld", subject: { card: 0 }, beganAtS: T0 / 1000 + 5, figure: 210 }),
      ]);
      pass(h, 3, [holds(0)]);
      expect(h.kinds()).toEqual([]);
      expect(h.monitor.events(3600).concerns).toEqual([
        expect.objectContaining({ kind: "card-unheld", endedAtS: T0 / 1000 + 70, endedUnseen: false }),
      ]);
      await h.monitor.stop();
    });

    test("without a list, after one that failed, and after a pause the holders are not known", async () => {
      const none = await start();
      pass(none, 30);
      expect(none.kinds()).toEqual([]);
      await none.monitor.stop();

      const h = await start({ stateDir: join(stateDir, "failed") });
      pass(h, 9, []);
      pass(h, 30, null);
      expect(h.kinds()).toEqual([]);
      pass(h, 9, []);
      await h.monitor.setQuiet(true);
      await h.monitor.setQuiet(false);
      pass(h, 6);
      expect(h.kinds()).toEqual([]);
      pass(h, 13, []);
      expect(h.kinds()).toEqual(["card-unheld"]);
      await h.monitor.stop();
    });

    test("a server without cards closes it as ended unseen", async () => {
      const before = await start();
      pass(before, 13, []);
      expect(before.kinds()).toEqual(["card-unheld"]);
      await before.monitor.stop();
      const h = setup();
      h.clock.advance(120_000);
      await h.monitor.start();
      expect(h.monitor.events(3600).concerns).toEqual([
        expect.objectContaining({ kind: "card-unheld", endedAtS: T0 / 1000 + 120, endedUnseen: true }),
      ]);
      await h.monitor.stop();
    });
  });

  test("a reader that is still silent after a restart is the same silence", async () => {
    const before = await start();
    before.clock.advance(7 * INTERVAL);
    const [silent] = before.summary().watch!.concerns;
    await before.monitor.stop();
    const h = await start();
    const now = () => h.summary().watch?.concerns.map(({ id }) => id);
    h.clock.advance(5 * INTERVAL);
    expect(now()).toEqual([silent!.id]);
    h.clock.advance(5 * INTERVAL);
    expect(now()).toEqual([silent!.id]);
    h.fake.deliver([card(0)], T0 + 10 * INTERVAL);
    // It is over; whether the card is well needs more answers.
    expect(now()).toBeUndefined();
    expect(h.monitor.events(3600).concerns).toEqual([
      expect.objectContaining({ id: silent!.id, endedUnseen: false }),
    ]);
    await h.monitor.stop();
  });

  test("a server without cards has no silent reader, and closes what it had of cards", async () => {
    const before = await start();
    before.next(card(0), card(1));
    for (let i = 0; i < 3; i++) before.next(card(0));
    expect(before.kinds()).toEqual(["card-gone"]);
    await before.monitor.stop();
    const h = setup();
    h.clock.advance(60_000);
    await h.monitor.start();
    h.clock.advance(60_000);
    expect(h.summary().watch?.concerns).toEqual([]);
    expect(h.monitor.events(3600).concerns).toEqual([
      expect.objectContaining({ kind: "card-gone", endedUnseen: true }),
    ]);
    await h.monitor.stop();
  });

  test("after a stop nothing is told or written, whatever still comes back", async () => {
    let answer: (read: HostVolumes | null) => void = () => {};
    const h = await start({ readVolumes: () => new Promise((done) => (answer = done)) });
    await h.monitor.stop();
    answer({ atMs: T0, list: [{ id: "data", mount: "/data", totalBytes: 100, usedBytes: 95, fillPercent: 95 }] });
    await new Promise((done) => setTimeout(done, 0));
    expect(h.summary().watch).toBeNull();
    const toS = T0 / 1000;
    expect(h.monitor.events(60)).toEqual({
      fromS: toS - 60,
      toS,
      concerns: [],
      happenings: [],
      truncated: false,
      unknown: [{ fromS: toS - 60, toS }],
      holdersUnread: [{ fromS: toS - 60, toS }],
    });
    const store = createHostMonitorStore({ dir: stateDir, intervalMs: INTERVAL, now: () => T0 });
    expect(store.openConcerns()).toEqual([]);
    store.close();
  });

  test("a record that cannot be written is logged, and the summary still says it", async () => {
    const h = await start({
      createStore: (opts) => ({
        ...createHostMonitorStore(opts),
        saveEvents: () => {
          throw new Error("disk full");
        },
      }),
    });
    for (let i = 0; i < 3; i++) h.next(card(0, { tempC: 88, tempMarginC: 2 }));
    expect(h.kinds()).toEqual(["card-hot"]);
    expect(h.failures).toContain("host-monitor: an event was not recorded");
    await h.monitor.stop();
  });

  test("the example has one concern in a cycle, and its runs begin and end", async () => {
    const h = setup({ mode: "synthetic", gpuProvider: undefined });
    await h.monitor.start();
    h.clock.advance(15 * 60_000);
    expect(h.summary().watch?.concerns).toEqual([
      expect.objectContaining({ kind: "card-hot", subject: { card: 0 }, endedAtS: null }),
    ]);
    h.clock.advance(4 * 60_000);
    expect(h.summary().watch?.concerns).toEqual([]);
    const { concerns, happenings } = h.monitor.events(1_800);
    expect(concerns).toHaveLength(1);
    expect(concerns[0]!.endedAtS! - concerns[0]!.beganAtS).toBeGreaterThan(110);
    expect(concerns[0]).toMatchObject({ endedUnseen: false });
    expect(happenings.map(({ kind, run }) => [kind, run.engine])).toEqual([
      ["run-began", "vLLM"],
      ["run-began", "llama.cpp"],
      ["run-began", null],
      ["run-ended", "vLLM"],
      ["run-ended", "llama.cpp"],
      ["run-ended", null],
    ]);
    expect(happenings[3]!.run.usage?.energyWh).toBeGreaterThan(0);
    // The run itself has a steady part; the events do not carry it.
    expect(h.monitor.runs(1_800).runs[0]!.steady).toMatchObject({ coveredS: expect.any(Number) });
    for (const { run } of happenings) expect(run).not.toHaveProperty("steady");
    await h.monitor.stop();
  });

  test("a pause: who held the cards was not read, and a run that is there after it began unseen, not before it", async () => {
    const S0 = T0 / 1000;
    const [example] = syntheticHolders(T0 + 10 * 60_000);
    // A container that is up for three days took a card meanwhile; another one was started.
    const old = { ...example!, id: "c:old", startedAtS: S0 - 3 * 86_400 };
    const fresh = { ...example!, id: "c:fresh", startedAtS: S0 + 100 };
    const h = await start();
    let ms = 0;
    const list = (afterMs: number, ...list: HostHolder[]) => {
      h.clock.advance(afterMs);
      ms += afterMs;
      h.fake.deliverHolders({ atMs: T0 + ms, list });
    };
    list(0);
    list(15_000);
    list(15_000);
    await h.monitor.setQuiet(true);
    h.clock.advance(600_000);
    ms += 600_000;
    await h.monitor.setQuiet(false);
    list(30_000, old, fresh);
    const { happenings, holdersUnread, unknown } = h.monitor.events(640);
    // Of one second and one card: in no order that means anything.
    expect(happenings.map(({ kind, atS, unseen, run }) => [run.id, kind, atS - S0, unseen]).sort()).toEqual([
      ["c:fresh", "run-began", 660, true],
      ["c:old", "run-began", 660, true],
    ]);
    expect(happenings.map(({ run }) => run.beganUnseen)).toEqual([true, true]);
    expect(holdersUnread).toEqual([{ fromS: S0 + 30, toS: S0 + 660 }]);
    expect(holdersUnread).toEqual(h.monitor.runs(640).unknown);
    expect(unknown).toEqual([]);
    // Its end says it too, in the events and in the list of runs.
    list(15_000, fresh);
    const ended = h.monitor.events(640).happenings.find(({ kind }) => kind === "run-ended");
    expect(ended).toMatchObject({ unseen: false, run: { id: "c:old", firstSeenS: S0 + 660, endedAtS: S0 + 675, beganUnseen: true } });
    expect(h.monitor.runs(640).runs.map(({ beganUnseen }) => beganUnseen)).toEqual([true, true]);
    await h.monitor.stop();
  });

  test("a server without cards has no holders that were not read", async () => {
    const h = setup();
    await h.monitor.start();
    h.clock.advance(60_000);
    expect(h.monitor.events(3600).holdersUnread).toEqual([]);
    await h.monitor.stop();
  });

  test("runs that were there before the monitor started have no beginning; one that ended unseen says so", async () => {
    const holder = syntheticHolders(T0 + 10 * 60_000)[0]!;
    const other = { ...holder, id: "c:other" };
    const h = await start();
    const list = (ms: number, ...list: HostHolder[]) => h.fake.deliverHolders({ atMs: T0 + ms, list });
    list(0, holder);
    list(15_000, holder, other);
    list(30_000, holder);
    list(300_000);
    h.clock.advance(300_000);
    expect(h.monitor.events(3600).happenings.map(({ kind, atS, run }) => [kind, atS - T0 / 1000, run.id === "c:other", run.endedUnseen])).toEqual([
      ["run-began", 15, true, false],
      ["run-ended", 30, true, false],
      ["run-ended", 300, false, true],
    ]);
    await h.monitor.stop();
  });
});

describe("what the cards of a run did", () => {
  const S0 = T0 / 1000;
  /** Card 0 for two minutes, card 1 for the first of them and without a temperature. */
  function history() {
    const store = createHostMonitorStore({
      dir: null,
      intervalMs: INTERVAL,
      now: () => T0 + 120_000,
    });
    for (let ms = 0; ms < 120_000; ms += INTERVAL) {
      store.record(T0 + ms, {
        "gpu.0.util": 80,
        "gpu.0.power": 300,
        "gpu.0.temp": ms === 30_000 ? 75 : 60,
        "gpu.1.util": ms < 60_000 ? 20 : null,
        "gpu.1.power": ms < 60_000 ? 100 : null,
        "gpu.1.temp": null,
      });
    }
    return store;
  }

  test("the mean by covered time, power and energy added up, the hottest card", () => {
    expect(hostRunUsage(history(), [0, 1], S0, S0 + 120)).toEqual({
      utilPercent: 60,
      powerW: 400,
      energyWh: 11.67,
      hottestC: 75,
      coveredS: 60,
      lengthS: 120,
      tokensOutPerS: null,
    });
  });

  test("only its own cards count, and what a card does not report is null", () => {
    expect(hostRunUsage(history(), [1], S0, S0 + 120)).toEqual({
      utilPercent: 20,
      powerW: 100,
      energyWh: 1.67,
      hottestC: null,
      coveredS: 60,
      lengthS: 120,
      tokensOutPerS: null,
    });
  });

  test("a card covered for nine tenths has the energy of the whole run, one covered less that of its part", () => {
    /** An hour in which every card draws 100 W, each covered for so many seconds. */
    const energy = (...coveredS: number[]) => {
      const figuresIn = () =>
        new Map(coveredS.map((s, i) => [`gpu.${i}.power`, { avg: 100, max: 120, coveredS: s }]));
      const usage = hostRunUsage({ figuresIn }, coveredS.map((_, i) => i), S0, S0 + 3_600);
      // What is covered is told as it is.
      expect(usage).toMatchObject({ coveredS: Math.min(...coveredS), lengthS: 3_600 });
      return usage.energyWh;
    };
    expect(energy(3_546)).toBe(100);
    expect(energy(3_240)).toBe(100);
    expect(energy(3_239)).toBe(89.97);
    expect(energy(2_160)).toBe(60);
    // Every card by its own cover.
    expect(energy(3_546, 2_160)).toBe(160);
  });

  test("a card that is named twice counts once", () => {
    expect(hostRunUsage(history(), [0, 0, 1], S0, S0 + 120)).toEqual(
      hostRunUsage(history(), [0, 1], S0, S0 + 120),
    );
  });

  test("an interval that does not divide a minute loses no energy at the edges", () => {
    const store = createHostMonitorStore({
      dir: null,
      intervalMs: 45_000,
      now: () => T0 + 600_000,
    });
    for (let ms = 0; ms < 600_000; ms += 45_000) store.record(T0 + ms, { "gpu.0.power": 360 });
    expect(hostRunUsage(store, [0], S0 + 30, S0 + 210)).toMatchObject({
      powerW: 360,
      energyWh: 18,
      coveredS: 180,
      lengthS: 180,
    });
  });

  test("covered is the least-covered card, by its power: under nine tenths some energy is missing", () => {
    const covered = (cards: number[], seconds: Record<string, number>) => {
      const figuresIn = () =>
        new Map(Object.entries(seconds).map(([key, s]) => [key, { avg: 1, max: 1, coveredS: s }]));
      return hostRunUsage({ figuresIn }, cards, S0, S0 + 100).coveredS;
    };
    expect(covered([0, 1], { "gpu.0.power": 100, "gpu.1.power": 60 })).toBe(60);
    // The other figures do not make up for a missing power.
    expect(covered([0, 1], { "gpu.0.power": 100, "gpu.1.util": 100 })).toBe(0);
    expect(covered([0], { "gpu.0.power": 60, "gpu.0.util": 100 })).toBe(60);
    // Never rounded up to the nine tenths.
    expect(covered([0], { "gpu.0.power": 89.9 })).toBe(89);
    // No card reports power: nothing is known of the energy, whatever else is.
    expect(covered([0, 1], { "gpu.0.util": 100, "gpu.1.util": 100, "gpu.1.temp": 70 })).toBe(0);
    expect(covered([0, 1], {})).toBe(0);
  });

  test("where nothing was recorded no figure is a zero, also for a stretch that is empty or backwards", () => {
    const nothing = {
      utilPercent: null,
      powerW: null,
      energyWh: null,
      hottestC: null,
      coveredS: 0,
      tokensOutPerS: null,
    };
    const usage = (cards: number[], fromS: number, toS: number) =>
      hostRunUsage(history(), cards, S0 + fromS, S0 + toS);
    expect(usage([7], 0, 120)).toEqual({ ...nothing, lengthS: 120 });
    expect(usage([], 0, 120)).toEqual({ ...nothing, lengthS: 120 });
    expect(usage([0], -300, -200)).toEqual({ ...nothing, lengthS: 100 });
    expect(usage([0], 60, 60)).toEqual({ ...nothing, lengthS: 0 });
    expect(usage([0], 60, 0)).toEqual({ ...nothing, lengthS: 0 });
  });

  test("of its engine's port the mean of the rates; the count is not the history's to tell", () => {
    const figuresIn = (keys: string[]) =>
      new Map(
        keys.flatMap((key) =>
          key === "engine.8000.out" ? [[key, { avg: 33.336, max: 90, coveredS: 90 }]] : [],
        ),
      );
    const usage = (port?: number | null) => hostRunUsage({ figuresIn }, [0], S0, S0 + 120, port);
    expect(usage(8000)).toMatchObject({ tokensOutPerS: 33.34, lengthS: 120 });
    expect(usage(8000)).not.toHaveProperty("tokensOut");
    for (const port of [8001, null, undefined]) expect(usage(port)).toMatchObject({ tokensOutPerS: null });
  });
});

describe("the steady part of a run", () => {
  const S0 = T0 / 1000;
  /** The first minute of the part and the one after its last, counted from the first minute given. */
  const partOf = (...powerW: Array<number | null>) => {
    const part = steadyPart({ fromS: S0, powerW });
    return part && [(part.fromS - S0) / 60, (part.toS - S0) / 60];
  };
  const times = <T>(count: number, value: T): T[] => Array(count).fill(value);

  test("loading is not in it, nor the minutes in which the load came and went", () => {
    expect(partOf(75, 75, ...times(11, 300))).toEqual([3, 12]);
    // Two minutes at a third of the power, then a flat line.
    expect(partOf(410, 405, ...times(17, 1_210))).toEqual([3, 18]);
    expect(partOf(...times(12, 300), 40, 35, 30)).toEqual([1, 11]);
  });

  test("a flat line is steady all the time, whatever its height", () => {
    expect(partOf(...times(20, 300))).toEqual([1, 19]);
    expect(partOf(...times(20, 0))).toEqual([1, 19]);
  });

  test("at least five minutes must be left", () => {
    expect(partOf(...times(6, 300))).toBeNull();
    expect(partOf(...times(7, 300))).toEqual([1, 6]);
  });

  test("two minutes in a row that do not work, or are not known, stay inside; three end it", () => {
    for (const pause of [40, null]) {
      expect(partOf(...times(5, 300), pause, pause, ...times(5, 300))).toEqual([1, 11]);
      // The longer side counts, and of two equal ones the later.
      expect(partOf(...times(8, 300), ...times(3, pause), ...times(7, 300))).toEqual([1, 7]);
      expect(partOf(...times(7, 300), ...times(3, pause), ...times(8, 300))).toEqual([11, 17]);
      expect(partOf(...times(7, 300), ...times(3, pause), ...times(7, 300))).toEqual([11, 16]);
      expect(partOf(...times(6, 300), ...times(3, pause), ...times(6, 300))).toBeNull();
    }
    expect(partOf(...times(5, 300), 40, null, 40, ...times(5, 300))).toBeNull();
    // Short ones one after the other are each short.
    expect(partOf(300, 40, 40, 300, null, 40, 300, 40, null, 300)).toEqual([1, 9]);
  });

  test("a minute works from three quarters of the bar on", () => {
    expect(partOf(...times(3, 224), ...times(20, 300))).toEqual([4, 22]);
    expect(partOf(...times(3, 225), ...times(20, 300))).toEqual([1, 22]);
  });

  test("a minute exactly at three quarters of the bar works, also when the product is rounded up", () => {
    expect(0.75 * 200.8).toBeGreaterThan(150.6);
    expect(partOf(150.6, 180, 185, 190, 195, 198, 200.8)).toEqual([1, 6]);
    expect(partOf(150.5, 180, 185, 190, 195, 198, 200.8)).toBeNull();
  });

  test("one minute at the top does not set the bar, while the engine loads or later", () => {
    expect(partOf(100, 700, 100, 100, 100, ...times(11, 300))).toEqual([6, 15]);
    expect(partOf(...times(9, 300), 700, ...times(9, 300))).toEqual([1, 18]);
    // In ten known minutes nine tenths lie at or below the ninth; the minutes that are not known do not count.
    expect(partOf(...times(5, 300), 700, null, ...times(4, 300))).toEqual([1, 10]);
  });

  test("work that fills less than a tenth of the run is found, however long the run waits after it", () => {
    for (const idle of [0, 60, 95, 97, 98, 110, 600]) {
      expect([idle, partOf(75, 75, ...times(11, 300), ...times(idle, 75))]).toEqual([idle, [3, 12]]);
    }
    expect(partOf(...times(60, 75), ...times(7, 300), ...times(60, 75))).toEqual([61, 66]);
  });

  test("the bar passes over one minute in ten, and over six at the most", () => {
    const withSpikes = (minutes: number, spikes: number) => {
      const part = partOf(...times(minutes - spikes - 3, 300), ...times(spikes, 700), ...times(3, 300));
      return part && part[1]! - part[0]!;
    };
    for (const [minutes, passed] of [[13, 1], [20, 2], [30, 3], [60, 6], [120, 6], [600, 6]] as const) {
      expect([minutes, withSpikes(minutes, passed)]).toEqual([minutes, minutes - 2]);
      expect([minutes, withSpikes(minutes, passed + 1)]).toEqual([minutes, passed === 6 ? 5 : null]);
    }
  });

  test("a long run whose work was shorter than a part that counts is described by its waiting", () => {
    expect(partOf(...times(60, 75), ...times(6, 300), ...times(60, 75))).toEqual([1, 125]);
  });

  test("power that moves by a third all the time, with one spike and one dip, is steady", () => {
    const powerW = [
      180, 200, 355, 430, 380, 360, 440, 395, 350, 425, 370, 410, 365, 435, 390, 420, 355, 90, 400, 445, 375, 360, 600,
      415, 385, 350, 430, 405, 370, 440, 360, 395, 425, 380, 210,
    ];
    expect(powerW).toHaveLength(35);
    // By the highest minute nothing would be left: it alone reaches three quarters of itself.
    expect(powerW.filter((watts) => watts >= 0.75 * 600)).toEqual([600]);
    expect(partOf(...powerW)).toEqual([3, 33]);
  });

  test("where nothing is known there is none", () => {
    expect(partOf()).toBeNull();
    expect(partOf(...times(20, null))).toBeNull();
  });

  describe("with its figures", () => {
    const run = { cards: [0, 1], firstSeenS: S0 - 20, engine: "vLLM", enginePort: 8000 };
    /** Two cards that load for two minutes, work for eleven and then wait, and their engine's rate every 15 seconds. */
    function history({ lacks = -1, waits = 0, nowMs }: { lacks?: number; waits?: number; nowMs?: number } = {}) {
      let now = T0 + (14 + waits) * 60_000;
      const store = createHostMonitorStore({
        dir: null,
        intervalMs: INTERVAL,
        everyMsOf: (key, sampledEveryMs) => (key.startsWith("engine.") ? 15_000 : sampledEveryMs),
        now: () => now,
      });
      for (let s = 0; s < (13 + waits) * 60; s += INTERVAL / 1000) {
        const minute = Math.floor(s / 60);
        const works = minute >= 2 && minute < 13;
        store.record(T0 + s * 1000, {
          "gpu.0.util": works ? 95 : 8,
          "gpu.0.power": works ? 300 : 75,
          "gpu.0.temp": minute === 1 ? 88 : s === 300 ? 72 : 60,
          "gpu.1.util": works ? 85 : 8,
          "gpu.1.power": minute === lacks ? null : works ? 270 : 75,
          "gpu.1.temp": 58,
          "engine.8000.out": works && s % 15 === 0 ? 1_800 + minute : null,
        });
      }
      now = nowMs ?? now;
      return store;
    }
    const endS = S0 + 13 * 60 + 15;

    test("those of the part alone, by the arithmetic of what a run used", () => {
      const store = history();
      const steady = hostRunSteady(store, run, endS)!;
      expect(steady).toEqual({
        fromS: S0 + 180,
        toS: S0 + 720,
        utilPercent: 90,
        powerW: 570,
        // Not the 88 degrees of the loading.
        hottestC: 72,
        coveredS: 540,
        tokensOutPerS: 1_807,
        tokensCoveredS: 540,
      });
      const { utilPercent, powerW, hottestC, coveredS, tokensOutPerS } = hostRunUsage(store, [0, 1], S0 + 180, S0 + 720, 8000);
      expect(steady).toMatchObject({ utilPercent, powerW, hottestC, coveredS, tokensOutPerS });
    });

    test("the same when the engine holds its cards for long after its work", () => {
      const waits = 110;
      expect(hostRunSteady(history({ waits }), run, endS + waits * 60)).toEqual(hostRunSteady(history(), run, endS)!);
    });

    test("an engine that is not read has neither a rate nor a time for it", () => {
      for (const engine of [{ enginePort: null }, { engine: "llama.cpp" }, { enginePort: 8001 }]) {
        expect(hostRunSteady(history(), { ...run, ...engine }, endS)).toMatchObject({
          powerW: 570,
          tokensOutPerS: null,
          tokensCoveredS: null,
        });
      }
    });

    test("a minute that one card lacks is not known, and is missing in the time that was read", () => {
      expect(hostRunSteady(history({ lacks: 7 }), run, endS)).toMatchObject({ fromS: S0 + 180, toS: S0 + 720, coveredS: 480 });
      // A card of which nothing was read: no minute is known.
      expect(hostRunSteady(history(), { ...run, cards: [0, 1, 2] }, endS)).toBeNull();
      expect(hostRunSteady(history(), { ...run, cards: [] }, endS)).toBeNull();
    });

    test("a run of more than 24 hours has none, and its minutes are not even read", () => {
      const asked: number[] = [];
      const store = history();
      const told: typeof store = {
        ...store,
        minutesIn: (keys, fromS, toS) => {
          asked.push(toS - fromS);
          return store.minutesIn(keys, fromS, toS);
        },
      };
      expect(hostRunSteady(told, { ...run, firstSeenS: endS - 86_401 }, endS)).toBeNull();
      expect(asked).toEqual([]);
      expect(hostRunSteady(told, { ...run, firstSeenS: endS - 86_400 }, endS)).not.toBeNull();
      expect(asked).toEqual([86_400]);
    });

    test("none once its minutes are no longer kept", () => {
      expect(hostRunSteady(history({ nowMs: T0 + 3 * 86_400_000 }), run, endS)).toBeNull();
    });
  });
});

describe("the energy between edges", () => {
  const S0 = T0 / 1000;
  const HOUR_S = 3_600;
  const NOTHING = { energyWh: null, coveredS: 0, whole: false };

  /** A history with a sample every interval in the given seconds; its clock stands at nowS. */
  function historyOf(nowS: number, stretches: Array<[fromS: number, toS: number, watts: Record<string, number>]>) {
    const store = createHostMonitorStore({ dir: null, intervalMs: INTERVAL, now: () => (S0 + nowS) * 1000 });
    for (const [fromS, toS, watts] of stretches) {
      for (let s = fromS; s < toS; s += INTERVAL / 1000) store.record((S0 + s) * 1000, watts);
    }
    return store;
  }
  const energyOf = (store: Parameters<typeof hostEnergy>[0], edges: number[], cards: number[], nowS: number) =>
    hostEnergy(store, edges.map((s) => S0 + s), cards, S0 + nowS);

  test("reading that began late and stopped before now counts with what was read, not up to now", () => {
    // 300 W for a quarter of an hour across the first edge, and nothing in the 50 minutes since.
    const store = historyOf(6_900, [[3_000, 3_900, { "gpus.power": 300, "gpu.0.power": 300 }]]);
    const figure = (energyWh: number, coveredS: number) => ({ energyWh, coveredS, whole: false });
    expect(energyOf(store, [0, HOUR_S, 2 * HOUR_S], [0], 6_900)).toEqual({
      atS: S0 + 6_900,
      stretches: [
        { fromS: S0, toS: S0 + HOUR_S, all: figure(50, 600), cards: [{ index: 0, ...figure(50, 600) }] },
        // The second is cut at now.
        { fromS: S0 + HOUR_S, toS: S0 + 6_900, all: figure(25, 300), cards: [{ index: 0, ...figure(25, 300) }] },
      ],
      all: { ...figure(75, 900), lengthS: 6_900 },
      cards: [{ index: 0, ...figure(75, 900), lengthS: 6_900 }],
    });
  });

  test("a pause across an edge is missing on both sides of it", () => {
    const watts = { "gpus.power": 100 };
    const store = historyOf(3 * HOUR_S, [[0, 3_000, watts], [6_600, 3 * HOUR_S, watts]]);
    const { stretches, all } = energyOf(store, [0, HOUR_S, 2 * HOUR_S, 3 * HOUR_S], [], 3 * HOUR_S);
    // A bar that is whole stands for all of its time, the sum only for what was read.
    expect(stretches.map(({ all }) => all)).toEqual([
      { energyWh: 83.33, coveredS: 3_000, whole: false },
      { energyWh: 16.67, coveredS: 600, whole: false },
      { energyWh: 100, coveredS: 3_600, whole: true },
    ]);
    expect(all).toEqual({ energyWh: 200, coveredS: 7_200, lengthS: 3 * HOUR_S, whole: false });
  });

  test("a day read for 20 of 24 hours, with the interval made shorter inside a quarter of an hour, is not whole", () => {
    // Told days later, from the quarters.
    let nowS = 0;
    const open = (intervalMs: number) =>
      createHostMonitorStore({ dir: stateDir, intervalMs, now: () => (S0 + nowS) * 1000 });
    const readUntil = (store: ReturnType<typeof open>, toS: number, everyS: number) => {
      for (; nowS < toS; nowS += everyS) store.record((S0 + nowS) * 1000, { "gpus.power": 1_000 });
    };
    const before = open(60_000);
    readUntil(before, 19 * HOUR_S + 1, 60);
    before.close();
    nowS = 19 * HOUR_S + 20;
    const store = open(5_000);
    readUntil(store, 20 * HOUR_S, 5);
    nowS = 96 * HOUR_S;
    const { all } = energyOf(store, [0, 24 * HOUR_S], [], nowS);
    store.close();
    // That quarter counts for one of the earlier intervals more than it is long.
    expect(all).toEqual({ energyWh: 20_016.67, coveredS: 20 * HOUR_S + 60, lengthS: 24 * HOUR_S, whole: false });
  });

  test("from nine tenths on a line stands for all of the stretch, by the rule of a run", () => {
    const over = (coveredS: number) => {
      const figuresIn = (keys: string[]) => new Map(keys.map((key) => [key, { avg: 100, max: 120, coveredS }]));
      const { stretches, all } = energyOf({ figuresIn }, [0, HOUR_S], [0], HOUR_S);
      const { index, ...card } = stretches[0]!.cards[0]!;
      expect(index).toBe(0);
      expect(card).toEqual(stretches[0]!.all);
      expect(all).toEqual({ ...card, lengthS: HOUR_S });
      expect(card.energyWh).toBe(hostRunUsage({ figuresIn }, [0], S0, S0 + HOUR_S).energyWh);
      return [card.energyWh, card.coveredS, card.whole];
    };
    expect(over(3_546)).toEqual([100, 3_546, true]);
    expect(over(3_240)).toEqual([100, 3_240, true]);
    // Decided in whole seconds, and never rounded up.
    expect(over(3_239.9)).toEqual([90, 3_239, false]);
    expect(over(1_800)).toEqual([50, 1_800, false]);
  });

  describe("the sum over all stretches is a figure of the whole range, by the same rule", () => {
    /** Stretches of one length, each at its own power and read for so many seconds. */
    const over = (lengthS: number, parts: Array<{ avg: number; coveredS: number }>) => {
      const figuresIn = (keys: string[], fromS: number) => {
        const part = parts[(fromS - S0) / lengthS]!;
        return new Map(part.coveredS === 0 ? [] : keys.map((key) => [key, { ...part, max: part.avg }]));
      };
      return energyOf({ figuresIn }, [...parts, null].map((_, i) => i * lengthS), [4], parts.length * lengthS);
    };

    test("twelve hours read for 54 minutes and twelve not at all: only what was read", () => {
      const { stretches, all, cards } = over(HOUR_S, Array.from({ length: 24 }, (_, i) => ({ avg: 1_000, coveredS: i < 12 ? 3_240 : 0 })));
      expect(stretches[0]!.all).toEqual({ energyWh: 1_000, coveredS: 3_240, whole: true });
      const total = { energyWh: 10_800, coveredS: 12 * 3_240, lengthS: 24 * HOUR_S, whole: false };
      expect(all).toEqual(total);
      expect(cards).toEqual([{ index: 4, ...total }]);
    });

    test("30 days of which two were not read: it stands for all 30, at the mean of what was read", () => {
      const day = 24 * HOUR_S;
      const { all } = over(day, Array.from({ length: 30 }, (_, i) => ({ avg: i < 14 ? 100 : 200, coveredS: [3, 20].includes(i) ? 0 : day })));
      // 13 days of 2.4 kWh and 15 of 4.8, and two more of their mean.
      expect(all).toEqual({ energyWh: 110_571.43, coveredS: 28 * day, lengthS: 30 * day, whole: true });
    });

    test("nothing that is not whole says more than was read, and nothing at all is not zero", () => {
      const seconds = [0, 1, 1_799.5, 3_239.9, 3_240, 3_600];
      for (const a of seconds) {
        for (const b of seconds) {
          const parts = [{ avg: 300, coveredS: a }, { avg: 70, coveredS: b }];
          const readWh = parts.map(({ avg, coveredS }) => (avg * coveredS) / 3_600);
          const { stretches, all } = over(HOUR_S, parts);
          const told = [...stretches.map((stretch) => stretch.all), all];
          [...readWh, readWh[0]! + readWh[1]!].forEach((most, i) => {
            const { energyWh, whole } = told[i]!;
            if (most === 0) expect(told[i]).toMatchObject(NOTHING);
            // Two decimals are told.
            else if (!whole) expect(energyWh!).toBeLessThanOrEqual(most + 0.005);
          });
        }
      }
    });
  });

  test("every card by its own line; all cards by the server's, with one that nobody asked for", () => {
    // Card 1 was read for half of the hour, card 7 is not among those asked for.
    const store = historyOf(HOUR_S, [
      [0, 1_800, { "gpu.0.power": 100, "gpu.1.power": 200, "gpu.7.power": 60, "gpus.power": 360 }],
      [1_800, HOUR_S, { "gpu.0.power": 100, "gpus.power": 100 }],
    ]);
    const { all, cards } = energyOf(store, [0, HOUR_S], [1, 0, 5], HOUR_S);
    expect(all).toEqual({ energyWh: 230, coveredS: 3_600, lengthS: 3_600, whole: true });
    expect(cards).toEqual([
      { index: 1, energyWh: 100, coveredS: 1_800, lengthS: 3_600, whole: false },
      { index: 0, energyWh: 100, coveredS: 3_600, lengthS: 3_600, whole: true },
      { index: 5, ...NOTHING, lengthS: 3_600 },
    ]);
  });

  test("a real zero is zero, and a stretch that has not begun is not known and has no length", () => {
    const store = historyOf(HOUR_S, [[0, HOUR_S, { "gpus.power": 0 }]]);
    const { stretches, all } = energyOf(store, [0, HOUR_S, 2 * HOUR_S, 3 * HOUR_S], [2], HOUR_S);
    expect(stretches.map(({ fromS, toS, all }) => [fromS - S0, toS - S0, all])).toEqual([
      [0, HOUR_S, { energyWh: 0, coveredS: 3_600, whole: true }],
      [HOUR_S, HOUR_S, NOTHING],
      [2 * HOUR_S, 2 * HOUR_S, NOTHING],
    ]);
    expect(stretches[1]!.cards).toEqual([{ index: 2, ...NOTHING }]);
    expect(all).toEqual({ energyWh: 0, coveredS: 3_600, lengthS: 3_600, whole: true });
    // Nor is a range that is all in the time to come whole.
    expect(energyOf(store, [2 * HOUR_S, 3 * HOUR_S], [], HOUR_S).all).toEqual({ ...NOTHING, lengthS: 0 });
  });

  test("nothing is missing because the next sample is not due: every range and every bar that ends now is whole", async () => {
    for (let phase = 0; phase < 5; phase++) {
      const fake = fakeProvider();
      // A history of its own each time.
      const h = setup({ gpuProvider: fake.provider, stateDir: mkdtempSync(join(stateDir, "phase-")) });
      await h.monitor.start();
      for (let s = 0; s < 380; s++) {
        if (s % 5 === phase) fake.deliver([card(0)], h.clock.deps.now());
        h.clock.advance(1_000);
        const nowS = S0 + s + 1;
        if (s < 300) continue;
        const short = h.monitor.energy([S0, nowS], [0]);
        expect([phase, s, short.all.whole, short.cards[0]!.whole]).toEqual([phase, s, true, true]);
        // The newest bar began up to 80 seconds ago; before its first sample it is empty.
        const { fromS, toS, all } = h.monitor.energy([S0, S0 + 300, nowS], []).stretches[1]!;
        expect([phase, s, toS === fromS || all.whole]).toEqual([phase, s, true]);
        if (s >= 305) expect(toS).toBeGreaterThan(fromS);
      }
      await h.monitor.stop();
    }
  });

  test("a reader that is silent for two intervals leaves time that was not read", async () => {
    const fake = fakeProvider();
    const h = setup({ gpuProvider: fake.provider });
    await h.monitor.start();
    fake.deliver([card(0, { powerW: 360 })], h.clock.deps.now());
    h.clock.advance(INTERVAL);
    fake.deliver([card(0, { powerW: 360 })], h.clock.deps.now());
    const ends = () => h.monitor.energy([S0, S0 + 60], []).stretches.map(({ toS, all }) => [toS - S0, all.coveredS, all.whole])[0];
    h.clock.advance(2 * INTERVAL - 1_000);
    expect(ends()).toEqual([5, 5, true]);
    h.clock.advance(1_000);
    expect(ends()).toEqual([15, 10, false]);
    await h.monitor.stop();
  });

  test("the monitor answers from its history, the minute that goes on included", async () => {
    const fake = fakeProvider();
    const h = setup({ gpuProvider: fake.provider });
    await h.monitor.start();
    const read = (ms: number) => {
      for (let left = ms; left > 0; left -= INTERVAL) {
        fake.deliver([card(0), card(1, { powerW: 260 })], h.clock.deps.now());
        h.clock.advance(INTERVAL);
      }
    };
    read(95_000);
    const answer = h.monitor.energy([S0, S0 + 60, S0 + 300], [1]);
    // The newest sample is five seconds old.
    expect(answer.atS).toBe(S0 + 95);
    expect(answer.stretches.map(({ toS, all, cards }) => [toS - S0, all, cards[0]!.energyWh])).toEqual([
      [60, { energyWh: 6, coveredS: 60, whole: true }, 4.33],
      [90, { energyWh: 3, coveredS: 30, whole: true }, 2.17],
    ]);
    expect(answer.all).toEqual({ energyWh: 9, coveredS: 90, lengthS: 90, whole: true });
    // Nothing is read during a pause, and the figure does not grow with it.
    await h.monitor.setQuiet(true);
    h.clock.advance(120_000);
    expect(h.monitor.energy([S0, S0 + 300], []).all).toEqual({ energyWh: 9.5, coveredS: 95, lengthS: 215, whole: false });
    expect(h.failures).toEqual([]);
    await h.monitor.stop();
    // Without a history nothing is known, which is not a failure of the request.
    expect(h.monitor.energy([S0, S0 + 60], [0])).toMatchObject({
      stretches: [{ fromS: S0, toS: S0 + 60, all: NOTHING, cards: [{ index: 0, ...NOTHING }] }],
      all: { ...NOTHING, lengthS: 60 },
    });
  });
});

describe("what the monitor reads", () => {
  const S0 = T0 / 1000;
  const MINUTE = 60_000;
  const turn = () => new Promise((resolve) => setTimeout(resolve, 0));
  type Over = Partial<Parameters<typeof createHostMonitor>[0]>;

  /** What is told where the part "services" is off, as it is in these tests. */
  const WITHOUT_SERVICES = HOST_READ_KINDS.filter((kind) => kind !== "services" && kind !== "service-actions");

  /** A monitor whose clock, and whose ledger, the test has before the monitor is made. */
  function counting(over: (deps: ReturnType<typeof fakeClock>["deps"], ledger: ReturnType<typeof createHostReadsLedger>) => Over = () => ({})) {
    const clock = fakeClock();
    const ledger = createHostReadsLedger({ now: clock.deps.now, clock: () => 0 });
    const calls = { server: 0 };
    const readHost = createHostReader({
      cpus: () => {
        calls.server++;
        return [];
      },
      meminfo: () => "MemAvailable: 1024 kB\n",
      totalmem: () => 64 * GIB,
      freemem: () => GIB,
      load1: () => 1,
      ledger,
    });
    const h = setup({ ...clock.deps, ledger, readHost, ...over(clock.deps, ledger) });
    const one = (kind: HostReadKind) => h.monitor.reads().reads.find((read) => read.kind === kind)!;
    return { ...h, clock, ledger, calls, one };
  }
  const statesOf = (h: Pick<ReturnType<typeof setup>, "monitor">): Record<string, string> =>
    Object.fromEntries(h.monitor.reads().reads.map(({ kind, state }) => [kind, state]));

  test("a server without cards, with everything else off: what is not there and what is off are told apart", async () => {
    const h = counting();
    await h.monitor.start();
    h.clock.advance(MINUTE);
    const answer = h.monitor.reads();
    expect(answer).toMatchObject({
      atMs: T0 + MINUTE,
      sinceMs: T0,
      example: false,
      quietState: "off",
      paused: { switchSinceMs: null, fileSinceMs: null, file: "none", stillOpen: [] },
      operatorAlerts: false,
      cardReader: null,
      pauses: [],
    });
    expect(answer.reads.map(({ kind }) => kind)).toEqual(WITHOUT_SERVICES);
    expect(statesOf(h)).toEqual({
      cards: "not-there",
      "card-list": "not-there",
      processes: "not-there",
      engines: "off",
      records: "off",
      slot: "off",
      server: "reading",
      flows: "reading",
      volumes: "reading",
      groups: "off",
      health: "off",
      "pause-file": "off",
      toolbar: "reading",
      "process-list": "reading",
      "self-check": "reading",
      "own-tmux": "off",
      operators: "off",
      "list-git": "reading",
    });
    expect(h.one("server")).toEqual({
      kind: "server",
      of: "files",
      state: "reading",
      pausedBy: [],
      failingSinceMs: null,
      partly: false,
      everyMs: INTERVAL,
      limitMs: null,
      lastAtMs: T0 + MINUTE,
      open: 0,
      times: h.calls.server,
      failures: 0,
      totalMs: 0,
      longestMs: 0,
      files: null,
    });
    expect(h.calls.server).toBe(13);
    // What was never read has no time of a last read, and its counts are real zeros.
    expect(h.one("pause-file")).toMatchObject({ lastAtMs: null, times: 0, failures: 0, totalMs: 0, longestMs: 0, files: null });
    expect(h.one("cards")).toMatchObject({ totalMs: null, longestMs: null, files: null });
    expect(h.one("processes")).toMatchObject({ everyMs: null, files: 0 });
    await h.monitor.stop();
  });

  test("the paces and the limits follow the interval as the reads do", async () => {
    for (const [intervalMs, every] of [
      [5_000, [5_000, 15_000, null, 15_000, 60_000, 15_000, 5_000, 5_000, 60_000, 15_000, 30_000, 5_000]],
      [60_000, [60_000, 60_000, null, 60_000, 60_000, 60_000, 60_000, 60_000, 60_000, 180_000, 60_000, 5_000]],
    ] as const) {
      const h = counting(() => ({ intervalMs, stateDir: join(stateDir, String(intervalMs)) }));
      const { reads } = h.monitor.reads();
      // The interval says nothing about the reads of the rest of DeckTerm.
      expect(reads.map(({ everyMs }) => everyMs)).toEqual([...every, null, null, 60_000, null, null, null]);
      expect(reads.map(({ limitMs }) => limitMs)).toEqual([
        ...[null, 5_000, 5_000, 2_000, 2_000, 2_000, null, null, 2_000, 2_000, 2_000, 2_000],
        ...[null, null, 2_000, 5_000, 2_000, 3_000],
      ]);
      expect(reads.map(({ of }) => of)).toEqual(["driver", "driver", "files", "engine", ...Array(8).fill("files"), ...Array(6).fill("deckterm")]);
    }
  });

  test("the switch pauses the cards and what follows from them, and nothing else", async () => {
    const fake = fakeProvider();
    const h = counting(() => ({
      gpuProvider: fake.provider,
      engines: "auto",
      groups: "auto",
      health: "auto",
      runRecords: "/example",
      createRecords: () => ({
        read: async () => {},
        end: () => {},
        recordOf: () => null,
        recordedIn: () => [],
        state: () => ({ readAtS: null, incomplete: false }),
      }),
      deckTermParts: () => ({ tmux: true, operators: true, operatorAlerts: true }),
    }));
    await h.monitor.start();
    const reading = { ...Object.fromEntries(WITHOUT_SERVICES.map((kind) => [kind, "reading"])), slot: "off", "pause-file": "off" };
    expect(statesOf(h)).toEqual(reading);
    expect(h.monitor.reads().cardReader).toEqual({ pid: null, startedAtMs: null, intervalMs: INTERVAL, starts: 0 });
    h.clock.advance(INTERVAL);
    await h.monitor.setQuiet(true);
    const paused = { cards: "paused", "card-list": "paused", processes: "paused", engines: "paused", records: "paused" };
    expect(statesOf(h)).toEqual({ ...reading, ...paused });
    for (const { kind, state, pausedBy } of h.monitor.reads().reads) {
      expect([kind, pausedBy]).toEqual([kind, state === "paused" ? ["switch"] : []]);
    }
    const told = pausedBySwitch(T0 + INTERVAL);
    expect(h.monitor.reads()).toMatchObject({ quietState: "on", paused: told });
    // The summary has the same, and all that it had before.
    expect(h.summary()).toMatchObject({ quiet: true, quietState: "on", quietSinceMs: T0 + INTERVAL });
    expect(h.summary().paused).toEqual(told);
    await h.monitor.setQuiet(false);
    expect(statesOf(h)).toEqual(reading);
    expect(h.summary().paused).toEqual({ ...pausedBySwitch(null), switchEndedMs: T0 + INTERVAL });
    await h.monitor.stop();
  });

  test("a read that the pause ends is still open until it comes back, and only then is the pause in force", async () => {
    const fake = fakeProvider();
    let release: (page: null) => void = () => {};
    const h = counting(() => ({
      gpuProvider: fake.provider,
      engines: "auto",
      fetchEnginePage: () => new Promise((resolve) => (release = resolve)),
    }));
    await h.monitor.start();
    const [example] = syntheticHolders(T0 + 10 * MINUTE);
    fake.deliverHolders({ atMs: T0, list: [example!] });
    await turn();
    expect(h.one("engines")).toMatchObject({ state: "reading", open: 1, times: 0 });
    // Without a pause nothing is waited for.
    expect(h.monitor.reads().paused.stillOpen).toEqual([]);
    // The request is answered when the reader has ended, and says that something is still open.
    expect(await h.monitor.setQuiet(true)).toMatchObject({ requested: true, saved: true, quiet: true, quietState: "stopping" });
    expect(fake.calls).toEqual(["start", "stop"]);
    expect(h.monitor.reads().paused.stillOpen).toEqual(["engines"]);
    expect(h.summary().paused.stillOpen).toEqual(["engines"]);
    expect([h.monitor.reads().quietState, h.summary().quietState]).toEqual(["stopping", "stopping"]);
    expect(h.monitor.reads().pauses).toMatchObject([{ askedMs: T0, stoppedMs: null, endedMs: null }]);
    h.clock.advance(1_500);
    release(null);
    await turn();
    expect(h.monitor.reads().paused.stillOpen).toEqual([]);
    expect([h.monitor.reads().quietState, h.summary().quietState]).toEqual(["on", "on"]);
    expect(h.monitor.reads().pauses).toMatchObject([{ askedMs: T0, stoppedMs: T0 + 1_500, endedMs: null }]);
    expect(h.one("engines")).toMatchObject({ state: "paused", open: 0, times: 1, failures: 0 });
    await h.monitor.stop();
  });

  test("the pause is in force with the last of all reads that it ends, also one that was given up; no other read counts", async () => {
    const h = counting(() => ({ gpuProvider: fakeProvider().provider }));
    await h.monitor.start();
    const other = h.ledger.begin("groups");
    const ended = (["card-list", "processes", "engines", "records"] as const).map((kind) => h.ledger.begin(kind));
    ended[1]!.gaveUp();
    await h.monitor.setQuiet(true);
    for (const read of ended) {
      expect(h.monitor.reads()).toMatchObject({ quietState: "stopping", pauses: [{ stoppedMs: null }] });
      h.clock.advance(100);
      read.end("part");
    }
    expect(h.monitor.reads()).toMatchObject({ quietState: "on", pauses: [{ askedMs: T0, stoppedMs: T0 + 400 }] });
    other.end("whole");
    await h.monitor.setQuiet(false);

    // Over before the read came back: that pause was never in force.
    const late = h.ledger.begin("processes");
    await h.monitor.setQuiet(true);
    h.clock.advance(100);
    await h.monitor.setQuiet(false);
    late.end("whole");
    expect(h.monitor.reads().quietState).toBe("off");
    expect(h.monitor.reads().pauses[0]).toMatchObject({ askedMs: T0 + 400, stoppedMs: null, endedMs: T0 + 500 });
    await h.monitor.stop();
  });

  test("what the rest of DeckTerm reads is counted beside it, now and between two times, and no pause ends it", async () => {
    let parts = { tmux: true, operators: true, operatorAlerts: true };
    const h = counting(() => ({ gpuProvider: fakeProvider().provider, deckTermParts: () => parts }));
    await h.monitor.start();
    const rest = ["toolbar", "process-list", "self-check", "own-tmux", "operators", "list-git"] as const;
    rest.forEach((kind, i) => {
      for (let n = 0; n <= i; n++) h.ledger.begin(kind).end("whole");
    });
    h.ledger.begin("list-git").end("failed");
    const open = h.ledger.begin("own-tmux");
    h.clock.advance(MINUTE);
    await h.monitor.setQuiet(true);
    const answer = h.monitor.reads();
    // One that is open does not hold the pause up, and none of them is paused.
    expect(answer).toMatchObject({ quietState: "on", paused: { stillOpen: [] }, operatorAlerts: true });
    expect(answer.reads.slice(-6).map(({ kind, state, pausedBy, times, failures, open: left, files }) => [kind, state, pausedBy, times, failures, left, files])).toEqual([
      ["toolbar", "reading", [], 1, 0, 0, null],
      ["process-list", "reading", [], 2, 0, 0, null],
      ["self-check", "reading", [], 3, 0, 0, null],
      ["own-tmux", "reading", [], 4, 0, 1, null],
      ["operators", "reading", [], 5, 0, 0, null],
      ["list-git", "failing", [], 7, 1, 0, null],
    ]);
    const window = h.monitor.readsWindow(S0, S0 + 60)!;
    expect(window.sampledS).toBe(60);
    expect(window.reads.slice(-6)).toEqual(
      rest.map((kind, i) => ({
        ...{ kind, of: "deckterm" as const, times: kind === "list-git" ? 7 : i + 1, failures: kind === "list-git" ? 1 : 0 },
        ...{ totalMs: 0, longestMs: 0, files: null },
      })),
    );
    // What is there is asked each time.
    parts = { tmux: true, operators: false, operatorAlerts: false };
    expect([h.one("own-tmux").state, h.one("operators").state, h.monitor.reads().operatorAlerts]).toEqual(["reading", "off", false]);
    parts = { tmux: false, operators: false, operatorAlerts: false };
    expect([h.one("own-tmux").state, h.one("operators").state]).toEqual(["off", "off"]);
    open.end("whole");
    expect(h.one("own-tmux")).toMatchObject({ times: 5, open: 0 });
    await h.monitor.stop();
  });

  test("the example has no card reader, and a real one whose number is not known keeps its start", async () => {
    const example = counting(() => ({ mode: "synthetic", gpuProvider: undefined }));
    await example.monitor.start();
    expect(example.monitor.reads().example).toBe(true);
    expect(example.monitor.reads().cardReader).toBeNull();
    await example.monitor.stop();
    const h = counting(() => ({ gpuProvider: fakeProvider().provider }));
    await h.monitor.start();
    h.clock.advance(INTERVAL);
    h.ledger.readerStarted(null);
    expect(h.monitor.reads().cardReader).toEqual({ pid: null, startedAtMs: T0 + INTERVAL, intervalMs: INTERVAL, starts: 1 });
    await h.monitor.stop();
  });

  test("failing: a read that failed until a good one, and cards that say nothing for three intervals", async () => {
    let broken = false;
    const fake = fakeProvider();
    const h = counting((_, ledger) => ({
      gpuProvider: fake.provider,
      readHost: createHostReader({
        cpus: () => {
          if (broken) throw new Error("no counters");
          return [];
        },
        meminfo: () => "MemAvailable: 1024 kB\n",
        totalmem: () => 64 * GIB,
        freemem: () => GIB,
        load1: () => 1,
        ledger,
      }),
    }));
    await h.monitor.start();
    broken = true;
    h.clock.advance(2 * INTERVAL);
    expect(h.one("server")).toMatchObject({ state: "failing", failingSinceMs: T0 + INTERVAL, times: 3, failures: 2 });
    broken = false;
    h.clock.advance(INTERVAL);
    expect(h.one("server")).toMatchObject({ state: "reading", failingSinceMs: null, times: 4, failures: 2 });
    // No read of the cards failed: there was none.
    expect(h.one("cards")).toMatchObject({ state: "reading", failingSinceMs: null });
    h.clock.advance(1);
    expect(h.summary().stale).toBe(true);
    expect(h.one("cards")).toMatchObject({ state: "failing", failingSinceMs: T0 + 3 * INTERVAL, times: 0, failures: 0 });
    fake.deliver([card(0)], h.clock.deps.now());
    expect(h.one("cards")).toMatchObject({ state: "reading", failingSinceMs: null });
    h.clock.advance(MINUTE);
    await h.monitor.setQuiet(true);
    expect(h.one("cards")).toMatchObject({ state: "paused", failingSinceMs: null });
    await h.monitor.stop();
  });

  test("what this server does not have is not there, and what lacked something says so", async () => {
    const root = join(stateDir, "cgroup");
    const h = counting((_, ledger) => ({
      groups: "auto",
      createGroups: (opts) => createGroupReader({ ...opts, root, passwdPath: join(root, "passwd") }),
      readVolumes: createVolumeReader({
        procRoot: join(stateDir, "proc"),
        statfs: async (mount) => {
          if (mount === "/data") throw new Error("input/output error");
          return { bsize: 4096, blocks: 1000, bfree: 400, bavail: 300 };
        },
        ledger,
      }),
    }));
    mkdirSync(join(stateDir, "proc/self"), { recursive: true });
    writeFileSync(join(stateDir, "proc/self/mounts"), "/dev/sda2 / ext4 rw 0 0\n/dev/sdb1 /data ext4 rw 0 0\n");
    await h.monitor.start();
    for (let i = 0; i < 1_000 && h.one("groups").open + h.one("volumes").open > 0; i++) await Bun.sleep(1);
    expect(h.one("groups")).toMatchObject({ state: "not-there", times: 1, failures: 0 });
    expect(h.one("volumes")).toMatchObject({ state: "reading", partly: true, times: 1, failures: 0 });
    await h.monitor.stop();
  });

  describe("between two times", () => {
    const by = (window: ReturnType<ReturnType<typeof setup>["monitor"]["readsWindow"]>) =>
      Object.fromEntries(window!.reads.map((read) => [read.kind, read]));

    test("the counts are those that were made; zeros in a pause, and nothing known while the monitor was off", async () => {
      const h = counting(() => ({ mode: "synthetic", gpuProvider: undefined, groups: "auto", health: "auto" }));
      await h.monitor.start();
      h.clock.advance(10 * MINUTE);
      await h.monitor.setQuiet(true);
      h.clock.advance(10 * MINUTE);
      await h.monitor.setQuiet(false);
      h.clock.advance(10 * MINUTE);

      const half = h.monitor.readsWindow(S0, S0 + 1_800)!;
      expect(half).toMatchObject({ fromS: S0, toS: S0 + 1_800, stepS: 60, sampledS: 1_800, readerStarts: 0, pausesCut: false });
      // Sampled at both ends of each stretch; the last sample is in the minute that goes on.
      const counts = by(half);
      expect(counts.server).toEqual({ kind: "server", of: "files", times: 360, failures: 0, totalMs: 0, longestMs: 0, files: null });
      expect(counts.cards).toEqual({ kind: "cards", of: "driver", times: 241, failures: 0, totalMs: null, longestMs: null, files: null });
      expect(counts["card-list"]!.times).toBe(41 + 40);
      expect([counts.volumes!.times, counts.groups!.times, counts.health!.times]).toEqual([30, 120, 60]);
      expect(h.one("server").times).toBe(361);

      const pause: HostPauseSpan = {
        by: "switch",
        askedMs: T0 + 10 * MINUTE,
        stoppedMs: T0 + 10 * MINUTE,
        endedMs: T0 + 20 * MINUTE,
        endUnseen: false,
      };
      expect(half.pauses).toEqual([pause]);
      // From inside the pause: the minutes at its edges are not shared out.
      const inside = h.monitor.readsWindow(S0 + 605, S0 + 1_195)!;
      expect(inside).toMatchObject({ fromS: S0 + 660, toS: S0 + 1_140, sampledS: 480, readerStarts: 0, pauses: [pause] });
      for (const kind of ["cards", "card-list", "processes", "engines", "records"]) {
        expect([kind, by(inside)[kind]]).toMatchObject([kind, { times: 0, failures: 0 }]);
      }
      expect(by(inside)).toMatchObject({ processes: { files: 0 }, slot: { times: 32 }, server: { times: 96 }, flows: { times: 96 }, volumes: { times: 8 } });

      await h.monitor.stop();
      h.clock.advance(10 * MINUTE);
      expect(h.monitor.readsWindow(S0, S0 + 1_800)).toBeNull();
      await h.monitor.start();
      const off = h.monitor.readsWindow(S0 + 1_860, S0 + 2_400)!;
      expect(off).toMatchObject({ fromS: S0 + 1_860, toS: S0 + 2_400, sampledS: 0, readerStarts: null, pauses: [] });
      for (const { kind, of: _, ...figures } of off.reads) {
        expect([kind, Object.values(figures)]).toEqual([kind, [null, null, null, null, null]]);
      }
      // The counts of now begin with the start, those of before are still in the history.
      expect(h.monitor.reads()).toMatchObject({ sinceMs: T0 + 40 * MINUTE, cardReader: null });
      expect(h.ledger.reader().starts).toBe(0);
      expect(by(h.monitor.readsWindow(S0, S0 + 1_800)).server!.times).toBe(360);
      await h.monitor.stop();
    });

    test("the pauses are told up to now, never ahead, and the answer says until when", async () => {
      const h = counting(() => ({ mode: "synthetic", gpuProvider: undefined }));
      await h.monitor.start();
      h.clock.advance(5 * MINUTE + 500);
      const told = (fromS: number, toS: number) => {
        const { pauses, pausesToS, pausesCut } = h.monitor.readsWindow(S0 + fromS, S0 + toS)!;
        return { asked: pauses.map(({ askedMs }) => askedMs - T0), toS: pausesToS - S0, pausesCut };
      };
      // Nothing is paused yet, which is no word about the 25 minutes that are still to come.
      expect(told(0, 1_800)).toEqual({ asked: [], toS: 300, pausesCut: false });
      await h.monitor.setQuiet(true);
      h.clock.advance(MINUTE);
      expect(told(0, 1_800)).toEqual({ asked: [5 * MINUTE + 500], toS: 360, pausesCut: false });
      expect(told(0, 120)).toEqual({ asked: [], toS: 120, pausesCut: false });
      await h.monitor.stop();
    });

    test("too short for a whole minute: no count, and the pauses all the same", async () => {
      const h = counting(() => ({ mode: "synthetic", gpuProvider: undefined }));
      await h.monitor.start();
      h.clock.advance(70_000);
      await h.monitor.setQuiet(true);
      h.clock.advance(50_000);
      const short = h.monitor.readsWindow(S0 + 65, S0 + 115)!;
      expect(short).toMatchObject({ fromS: S0 + 120, toS: S0 + 120, stepS: 60, sampledS: 0, readerStarts: null });
      expect(short.pauses).toEqual([{ by: "switch", askedMs: T0 + 70_000, stoppedMs: T0 + 70_000, endedMs: null, endUnseen: false }]);
      expect(h.monitor.readsWindow(S0, S0 + 60)!.pauses).toEqual([]);
      await h.monitor.stop();
    });

    test("a write that fails is made up for with the next sample, and until then its minutes are not told", async () => {
      let full = false;
      const h = counting(() => ({
        createStore: (opts) => {
          const store = createHostMonitorStore(opts);
          return {
            ...store,
            record: (...args) => {
              if (full) throw new Error("disk full");
              store.record(...args);
            },
          };
        },
      }));
      await h.monitor.start();
      h.clock.advance(MINUTE);
      full = true;
      h.clock.advance(2 * MINUTE);
      expect(h.monitor.readsWindow(S0, S0 + 180)).toMatchObject({ toS: S0 + 60, sampledS: 60 });
      full = false;
      h.clock.advance(INTERVAL);
      const window = h.monitor.readsWindow(S0, S0 + 180)!;
      expect(window).toMatchObject({ toS: S0 + 180, sampledS: 180 });
      expect(by(window).server!.times).toBe(36);
      await h.monitor.stop();
    });

    test("a time in which an older version did not count the rest of DeckTerm: its six are not known, the twelve are", async () => {
      let isOlder = true;
      const h = counting(() => ({
        createStore: (opts) => {
          const store = createHostMonitorStore(opts);
          return {
            ...store,
            record: (atMs, values, reads) =>
              store.record(atMs, values, isOlder ? reads?.filter(({ key }) => key !== OTHERS_COUNTED_SERIES) : reads),
          };
        },
      }));
      await h.monitor.start();
      h.ledger.begin("list-git").end("whole");
      h.clock.advance(MINUTE - 1);
      isOlder = false;
      h.clock.advance(1);
      h.ledger.begin("list-git").end("failed");
      h.clock.advance(MINUTE);
      const [older, newer, both] = [[0, 60], [60, 120], [0, 120]].map(([fromS, toS]) => h.monitor.readsWindow(S0 + fromS!, S0 + toS!)!);
      for (const window of [older!, both!]) {
        expect(window.reads.slice(-6).map(({ kind: _, of: __, ...figures }) => Object.values(figures))).toEqual(Array(6).fill(Array(5).fill(null)));
        expect(by(window).engines).toMatchObject({ times: 0, failures: 0 });
      }
      expect([older, newer, both].map((window) => [window!.sampledS, by(window!).server!.times])).toEqual([[60, 12], [60, 12], [120, 24]]);
      expect(by(newer!)).toMatchObject({ "list-git": { times: 1, failures: 1 }, toolbar: { times: 0, failures: 0, totalMs: 0, longestMs: 0 } });
      // It is no part of the answer.
      expect(newer).not.toHaveProperty("othersCounted");
      await h.monitor.stop();
    });

    test("what ended after the last sample is written at a stop", async () => {
      const h = counting();
      await h.monitor.start();
      h.clock.advance(2 * MINUTE);
      h.ledger.begin("health").end("whole");
      await h.monitor.stop();
      const store = createHostMonitorStore({ dir: stateDir, intervalMs: INTERVAL, now: () => T0 + 3 * MINUTE });
      store.record(T0 + 3 * MINUTE, {}, []);
      expect(store.readsBetween(S0 + 120, S0 + 180).sums.get("reads.health")).toMatchObject({ count: 1 });
      store.close();
    });

    test("a history that cannot be read is no answer", async () => {
      const h = counting(() => ({
        createStore: (opts) => ({
          ...createHostMonitorStore({ ...opts, dir: null }),
          readsBetween: () => {
            throw new Error("disk full");
          },
        }),
      }));
      expect(h.monitor.readsWindow(S0, S0 + 60)).toBeNull();
      await h.monitor.start();
      expect(h.monitor.readsWindow(S0, S0 + 60)).toBeNull();
      expect(h.failures).toEqual(["host-monitor: the counts of the reads could not be read"]);
      // What is counted now does not come from there.
      expect(h.one("server").times).toBe(1);
      await h.monitor.stop();
    });
  });

  describe("the list of pauses", () => {
    /** Another start on the same files, so much later. */
    async function startAt(ms: number, over: Over = {}) {
      const h = setup({ gpuProvider: fakeProvider().provider, ...over });
      h.clock.advance(ms);
      await h.monitor.start();
      return h;
    }
    const withFile = (step: (store: ReturnType<typeof createHostMonitorStore>) => void) => {
      const store = createHostMonitorStore({ dir: stateDir, intervalMs: INTERVAL, now: () => T0 });
      step(store);
      store.close();
    };

    test("a pause is in force when the reader has ended, and the list says when that was", async () => {
      const fake = fakeProvider();
      let end = () => {};
      fake.provider.stop = () => new Promise((resolve) => (end = resolve));
      const h = await startAt(0, { gpuProvider: fake.provider });
      const pausing = h.monitor.setQuiet(true);
      const asked: HostPauseSpan = { by: "switch", askedMs: T0, stoppedMs: null, endedMs: null, endUnseen: false };
      expect(h.monitor.reads()).toMatchObject({ quietState: "stopping", pauses: [asked] });
      h.clock.advance(1_500);
      end();
      expect(await pausing).toMatchObject({ quietState: "on" });
      expect(h.monitor.reads().pauses).toEqual([{ ...asked, stoppedMs: T0 + 1_500 }]);
      // Asked for once more: it is the same one.
      await h.monitor.setQuiet(true);
      h.clock.advance(1_000);
      await h.monitor.setQuiet(false);
      expect(h.monitor.reads().pauses).toEqual([{ ...asked, stoppedMs: T0 + 1_500, endedMs: T0 + 2_500 }]);
      const stopping = h.monitor.stop();
      end();
      await stopping;
    });

    test("one that ends before the reader did was never in force", async () => {
      const fake = fakeProvider();
      let end = () => {};
      fake.provider.stop = () => new Promise((resolve) => (end = resolve));
      const h = await startAt(0, { gpuProvider: fake.provider });
      const pausing = h.monitor.setQuiet(true);
      h.clock.advance(500);
      const resuming = h.monitor.setQuiet(false);
      end();
      await Promise.all([pausing, resuming]);
      expect(h.monitor.reads().pauses).toEqual([{ by: "switch", askedMs: T0, stoppedMs: null, endedMs: T0 + 500, endUnseen: false }]);
      const stopping = h.monitor.stop();
      end();
      await stopping;
    });

    test("a pause that is on at a restart goes on as the same one", async () => {
      const first = await startAt(0);
      await first.monitor.setQuiet(true);
      await first.monitor.stop();
      const second = await startAt(MINUTE);
      const pause: HostPauseSpan = { by: "switch", askedMs: T0, stoppedMs: T0, endedMs: null, endUnseen: false };
      expect(second.monitor.reads()).toMatchObject({ quietState: "on", pauses: [pause] });
      second.clock.advance(MINUTE);
      await second.monitor.setQuiet(false);
      await second.monitor.stop();
      const third = await startAt(3 * MINUTE);
      expect(third.monitor.reads().pauses).toEqual([{ ...pause, endedMs: T0 + 2 * MINUTE }]);
      await third.monitor.stop();
    });

    test("one whose end was not written is over by the next start, and nobody saw the end", async () => {
      const first = await startAt(0);
      await first.monitor.setQuiet(true);
      await first.monitor.stop();
      withFile((store) => store.writeState("quietSinceMs", null));
      const second = await startAt(MINUTE);
      expect(second.monitor.reads()).toMatchObject({
        quietState: "off",
        pauses: [{ askedMs: T0, stoppedMs: T0, endedMs: T0 + MINUTE, endUnseen: true }],
      });
      await second.monitor.stop();
    });

    test("a switch that is on from before there was a list begins one; when it was in force is known from this start on", async () => {
      withFile((store) => store.writeState("quietSinceMs", String(T0 - MINUTE)));
      const h = await startAt(0);
      expect(h.monitor.reads().pauses).toEqual([
        { by: "switch", askedMs: T0 - MINUTE, stoppedMs: T0, endedMs: null, endUnseen: false },
      ]);
      await h.monitor.stop();
    });

    test("a list that does not parse is logged and begun anew; the switch is not touched", async () => {
      withFile((store) => {
        store.writeState("pauses", "{broken");
        store.writeState("quietSinceMs", String(T0));
      });
      const h = await startAt(MINUTE);
      expect(h.failures).toEqual(["host-monitor: the list of pauses could not be read"]);
      expect(h.summary()).toMatchObject({ quiet: true, quietSinceMs: T0 });
      expect(h.monitor.reads().pauses).toHaveLength(1);
      await h.monitor.stop();
    });

    /** Does the answer for this time say that there may have been more pauses? */
    const isCut = ({ monitor }: Pick<ReturnType<typeof setup>, "monitor">, fromS: number, toS: number) =>
      monitor.readsWindow(S0 + fromS, S0 + toS)!.pausesCut;

    test("of a time before the first start with a list nobody says that there was no pause, and later starts keep that border", async () => {
      const first = await startAt(2 * MINUTE);
      expect([isCut(first, 0, 60), isCut(first, 119, 180), isCut(first, 120, 180)]).toEqual([true, true, false]);
      await first.monitor.stop();
      const second = await startAt(10 * MINUTE);
      expect([isCut(second, 0, 60), isCut(second, 119, 180), isCut(second, 120, 180)]).toEqual([true, true, false]);
      await second.monitor.stop();
    });

    test("nor of the time before that start when the switch was on already", async () => {
      withFile((store) => store.writeState("quietSinceMs", String(T0)));
      const h = await startAt(2 * MINUTE);
      expect(h.monitor.readsWindow(S0, S0 + 60)).toMatchObject({
        pauses: [{ askedMs: T0, stoppedMs: T0 + 2 * MINUTE, endedMs: null }],
        pausesCut: true,
      });
      expect(isCut(h, 120, 180)).toBe(false);
      await h.monitor.stop();
    });

    test("a list that had to be begun again, or that is kept in memory only, is complete only from then on", async () => {
      withFile((store) => store.writeState("pauses", "{broken"));
      const again = await startAt(MINUTE);
      expect([isCut(again, 0, 60), isCut(again, 60, 120)]).toEqual([true, false]);
      await again.monitor.stop();
      // It was written down at once, though nothing was paused.
      const next = await startAt(5 * MINUTE);
      expect([isCut(next, 0, 60), isCut(next, 60, 120)]).toEqual([true, false]);
      expect(next.failures).toEqual([]);
      await next.monitor.stop();

      const dir = join(stateDir, "unusable");
      mkdirSync(dir);
      writeFileSync(join(dir, HOST_MONITOR_FILE), "not a database, ".repeat(400));
      const inMemory = await startAt(MINUTE, { stateDir: dir });
      expect([isCut(inMemory, 0, 60), isCut(inMemory, 60, 120)]).toEqual([true, false]);
      await inMemory.monitor.stop();
    });

    test("one that was asked for before this start and never seen in force says nothing certain of the time before", async () => {
      const asked: HostPauseSpan = { by: "switch", askedMs: T0, stoppedMs: null, endedMs: null, endUnseen: false };
      const cases: Array<[pauses: HostPauseSpan[], isOn: boolean]> = [
        [[asked], true],
        // The switch was saved, and the list with its pause was not.
        [[], true],
        [[asked], false],
      ];
      for (const [i, [pauses, isOn]] of cases.entries()) {
        withFile((store) => {
          store.writeState("pauses", JSON.stringify({ sinceMs: T0 - 60 * MINUTE, pauses }));
          store.writeState("quietSinceMs", isOn ? String(T0) : null);
        });
        const atS = (i + 1) * 120;
        const atMs = T0 + atS * 1_000;
        const h = await startAt(atS * 1_000);
        // In force by what this start sees itself.
        expect(h.monitor.reads().pauses).toEqual([
          isOn ? { ...asked, stoppedMs: atMs } : { ...asked, endedMs: atMs, endUnseen: true },
        ]);
        expect([i, isCut(h, 0, 60), isCut(h, atS, atS + 60)]).toEqual([i, true, false]);
        await h.monitor.stop();
      }
    });

    test("a list that could not be saved is written after the next sample, and then not again", async () => {
      const fake = fakeProvider();
      let end = () => {};
      fake.provider.stop = () => new Promise((resolve) => (end = resolve));
      let full = false;
      const written: string[] = [];
      const h = await startAt(0, {
        gpuProvider: fake.provider,
        createStore: (opts) => {
          const store = createHostMonitorStore(opts);
          return {
            ...store,
            writeState: (key, value) => {
              if (full) throw new Error("disk full");
              store.writeState(key, value);
              if (key === "pauses") written.push(value!);
            },
          };
        },
      });
      const pausing = h.monitor.setQuiet(true);
      // The request is in the file; that it came into force is not.
      full = true;
      h.clock.advance(1_500);
      end();
      await pausing;
      expect(h.failures).toEqual(["host-monitor: the list of pauses was not saved"]);
      expect(JSON.parse(written.at(-1)!).pauses).toMatchObject([{ askedMs: T0, stoppedMs: null }]);
      h.clock.advance(INTERVAL);
      full = false;
      const before = written.length;
      h.clock.advance(3 * INTERVAL);
      expect(written).toHaveLength(before + 1);
      expect(JSON.parse(written.at(-1)!).pauses).toMatchObject([{ askedMs: T0, stoppedMs: T0 + 1_500, endedMs: null }]);
      await h.monitor.stop();
    });

    test("the newest ten are told with the counts of now, the newest first, and all of them in a window", async () => {
      const h = await startAt(0);
      for (let i = 0; i < 12; i++) {
        await h.monitor.setQuiet(true);
        h.clock.advance(1_000);
        await h.monitor.setQuiet(false);
        h.clock.advance(1_000);
      }
      const asked = Array.from({ length: 12 }, (_, i) => T0 + i * 2_000);
      expect(h.monitor.reads().pauses.map(({ askedMs }) => askedMs)).toEqual(asked.slice(2).reverse());
      expect(h.monitor.readsWindow(S0, S0 + 60)!.pauses.map(({ askedMs }) => askedMs)).toEqual(asked);
      await h.monitor.stop();
    });
  });

  // The counts never depend on who looks: an hour without a viewer, with one, and with ten
  // that ask every route in turn, as pages do whose tabs are changed.
  describe("an hour with no viewer, one and ten", () => {
    const HOUR_S = 3_600;
    const STEPS = (HOUR_S * 1_000) / INTERVAL;
    /** The rest of DeckTerm is not here, and the monitor makes none of its reads. */
    const NO_REST = { toolbar: 0, "process-list": 0, "self-check": 0, "own-tmux": 0, operators: 0, "list-git": 0 };

    /** Every viewer asks one route every 15 seconds, each at its own moment and with another one next. */
    function viewersOf(monitor: ReturnType<typeof createHostMonitor>, now: () => number, viewers: number) {
      const nowS = () => Math.floor(now() / 1000);
      const routes = [
        () => monitor.summary({ mayQuiet: true }),
        () => monitor.reads(),
        () => monitor.readsWindow(S0, nowS()),
        () => monitor.history(["gpus.util", "host.cpu"], HOUR_S),
        () => monitor.historySpan(["gpus.power", "host.mem"], S0, Math.max(S0 + 60, nowS())),
        () => monitor.runs(HOUR_S),
        () => monitor.run(monitor.runs(HOUR_S).runs[0]?.ref ?? "0123456789ab"),
        () => monitor.events(HOUR_S),
        () => monitor.energy([S0 - 60, nowS()], [0]),
      ];
      const asked = routes.map(() => 0);
      return {
        asked,
        look(step: number) {
          for (let viewer = 0; viewer < viewers; viewer++) {
            if ((step + viewer) % 3 !== 0) continue;
            const route = (Math.floor(step / 3) + viewer) % routes.length;
            routes[route]!();
            asked[route]!++;
          }
        },
      };
    }

    /** What the ledger and the history say at the end of the hour. */
    function countsOf({ monitor }: Pick<ReturnType<typeof setup>, "monitor">) {
      const now = monitor.reads().reads.map(({ kind, times, failures, files, open }) => [kind, { times, failures, files, open }] as const);
      const { reads, readerStarts, sampledS } = monitor.readsWindow(S0, S0 + HOUR_S)!;
      const written = reads.map(({ kind, times, failures, files }) => [kind, times, failures, files]);
      return { now: Object.fromEntries(now), written, readerStarts, sampledS };
    }

    const LINE = "0, Example GPU 48GB, 97, 40800, 48000, 301.20, 300.00, 71, 19\n";

    /** Every reader is the real one, on stand-ins that count how often they are asked. */
    async function hourOnStandIns(viewers: number) {
      const dir = mkdtempSync(join(stateDir, "hour-"));
      const put = (path: string, text: string) => {
        mkdirSync(dirname(join(dir, path)), { recursive: true });
        writeFileSync(join(dir, path), text);
      };
      put("proc/self/mounts", "/dev/sda2 / ext4 rw 0 0\n");
      put("proc/diskstats", "   8      0 sda 1 2 3 4 5 6 7 8 9 10 11\n");
      put("proc/net/dev", "eth0:1 2 3 4 5 6 7 8 9\n");
      put("cgroup/cgroup.controllers", "cpu io memory pids\n");
      put("cgroup/cpu.stat", "usage_usec 0\n");
      put("passwd", "dev:x:1000:1000::/home/dev:/bin/sh\n");
      mkdirSync(join(dir, "root/sys/block"), { recursive: true });
      const calls = { cards: 0, lists: 0, starts: 0, files: 0, pages: 0, passes: 0, server: 0, flows: 0, volumes: 0, groups: 0, health: 0 };
      const listed = new Set<number>();

      const clock = fakeClock();
      const { now, setRepeat, clearRepeat, setTimer, clearTimer } = clock.deps;
      const ledger = createHostReadsLedger({ now, clock: () => 0 });
      /** Another process every 20 minutes. */
      const pidNow = () => 41 + Math.floor((now() - T0) / (20 * MINUTE));

      const spawn: SpawnFn = (argv) => {
        let controller!: ReadableStreamDefaultController<Uint8Array>;
        const stdout = new ReadableStream<Uint8Array>({
          start(own) {
            controller = own;
          },
        });
        const write = (text: string) => controller.enqueue(new TextEncoder().encode(text));
        let exit!: (code: number) => void;
        const exited = new Promise<number>((resolve) => (exit = resolve));
        if (argv.includes("-lms")) {
          calls.starts++;
          const sample = () => {
            calls.cards++;
            write(LINE);
          };
          sample();
          const repeat = setRepeat(sample, INTERVAL);
          return {
            pid: 4_711,
            stdout,
            exited,
            kill: () => {
              clearRepeat(repeat);
              exit(143);
            },
          };
        }
        calls.lists++;
        if (argv.some((arg) => arg.includes("compute-apps"))) {
          listed.add(pidNow());
          write(`GPU-aaaa, ${pidNow()}, 40000, vllm\n`);
        } else {
          write("0, GPU-aaaa\n");
        }
        controller.close();
        exit(0);
        return { stdout, exited, kill: () => {} };
      };
      /** What the process table says of any of these processes: an engine in the server's own network. */
      const tableText = (path: string) => {
        if (path === "/example/passwd") return "dev:x:1000:1000::/home/dev:/bin/sh\n";
        if (path === "/example/proc/stat") return "btime 1700000000\n";
        if (path.endsWith("/cgroup")) return "0::/\n";
        if (path.endsWith("/stat")) return `41 (vllm) S ${"0 ".repeat(18)}700 0 0\n`;
        if (path.endsWith("/status")) return "Name:\tvllm\nPPid:\t1\nUid:\t1000\t1000\t1000\t1000\n";
        if (path.endsWith("/cmdline")) return "vllm\0serve\0example-model\0";
        if (path.endsWith("/net/fib_trie")) return "  |-- 192.0.2.10\n     /32 host LOCAL\n";
        return null;
      };

      const h = setup({
        ...clock.deps,
        stateDir: join(dir, "state"),
        ledger,
        gpuProvider: createNvidiaSmiProvider({
          binary: "/opt/example/reader",
          spawn,
          now,
          setTimer,
          clearTimer,
          ledger,
          system: {
            procRoot: "/example/proc",
            cgroupRoot: "/example/cgroup",
            passwdPath: "/example/passwd",
            ownUid: 1000,
            enginePorts: true,
            readFile: async (path) => {
              const text = tableText(path);
              // One that is not there is not opened.
              if (text !== null) calls.files++;
              return text;
            },
          },
        }),
        engines: "auto",
        fetchEnginePage: async () => {
          calls.pages++;
          return "vllm:generation_tokens_total 5\n";
        },
        runRecords: "/example/records",
        createRecords: (opts) =>
          createRunRecordsReader({
            ...opts,
            listFolder: async () => {
              calls.passes++;
              return [];
            },
          }),
        readHost: createHostReader({
          cpus: () => {
            calls.server++;
            return [];
          },
          meminfo: () => "MemAvailable: 1024 kB\n",
          totalmem: () => 64 * GIB,
          freemem: () => GIB,
          load1: () => 1,
          ledger,
        }),
        readFlows: undefined,
        createFlows: (opts) =>
          createFlowReader({
            ...opts,
            procRoot: join(dir, "proc"),
            sysRoot: join(dir, "sys"),
            // Asked once for each of the two files of a read.
            clock: () => {
              calls.flows += 0.5;
              return now();
            },
          }),
        readVolumes: createVolumeReader({
          procRoot: join(dir, "proc"),
          statfs: async () => {
            calls.volumes++;
            return { bsize: 4096, blocks: 1000, bfree: 400, bavail: 300 };
          },
          setTimer,
          clearTimer,
          ledger,
        }),
        groups: "auto",
        createGroups: (opts) =>
          createGroupReader({
            ...opts,
            root: join(dir, "cgroup"),
            passwdPath: join(dir, "passwd"),
            clock: now,
            processors: () => 4,
            readFile: (path, maxBytes) => {
              if (path.endsWith("cgroup.controllers")) calls.groups++;
              return readStart(path, maxBytes);
            },
          }),
        health: "auto",
        createHealth: (opts) =>
          createHostHealthReader({
            ...opts,
            root: join(dir, "root"),
            clock: now,
            listFolder: (path) => {
              if (path.endsWith("sys/block")) calls.health++;
              return readdir(path);
            },
          }),
      });

      /** Until every read that has begun came back, and what follows from it has begun too. */
      const settle = async () => {
        for (let quiet = 0; quiet < 4; ) {
          const isOpen = HOST_READ_KINDS.some((kind) => ledger.of(kind).open > 0);
          await (isOpen ? Bun.sleep(1) : new Promise((resolve) => setImmediate(resolve)));
          quiet = isOpen ? 0 : quiet + 1;
        }
      };
      const { asked, look } = viewersOf(h.monitor, now, viewers);
      await h.monitor.start();
      await settle();
      for (let step = 1; step <= STEPS; step++) {
        // A sample of the cards is over a moment after its last line.
        clock.advance(200);
        await settle();
        clock.advance(INTERVAL - 200);
        await settle();
        look(step);
      }
      clock.advance(200);
      await settle();
      const counts = countsOf(h);
      expect(h.failures).toEqual([]);
      await h.monitor.stop();
      return { counts, calls, processes: listed.size, asked };
    }

    test("on stand-ins that count their own calls: the same calls and the same counts, and the two agree", async () => {
      const [none, one, ten] = [await hourOnStandIns(0), await hourOnStandIns(1), await hourOnStandIns(10)];
      expect(none.asked.every((times) => times === 0)).toBe(true);
      expect(one.asked.every((times) => times > 5)).toBe(true);
      expect(ten.asked.every((times) => times > 100)).toBe(true);
      for (const { calls, counts, processes } of [one, ten]) {
        expect(calls).toEqual(none.calls);
        expect(counts).toEqual(none.counts);
        expect(processes).toBe(none.processes);
      }
      const { calls, counts, processes } = none;
      expect(calls).toMatchObject({ cards: STEPS + 1, starts: 1, server: STEPS + 1, flows: STEPS + 1, volumes: 61, groups: 241, health: 121, passes: 61 });
      const times = Object.fromEntries(Object.entries(counts.now).map(([kind, count]) => [kind, count.times]));
      expect(times).toEqual({
        cards: calls.cards,
        "card-list": calls.lists,
        processes,
        engines: calls.pages,
        records: calls.passes,
        slot: 0,
        server: calls.server,
        flows: calls.flows,
        volumes: calls.volumes,
        groups: calls.groups,
        health: calls.health,
        "pause-file": 0,
        ...NO_REST,
      });
      expect(processes).toBe(4);
      expect(counts.now.processes!.files).toBe(calls.files);
      expect(calls.pages).toBeGreaterThan(200);
      for (const [kind, { failures, open }] of Object.entries(counts.now)) expect([kind, failures, open]).toEqual([kind, 0, 0]);
      expect(counts).toMatchObject({ readerStarts: 1, sampledS: HOUR_S });
      // The history has the hour without the sample at its very end.
      expect(counts.written.find(([kind]) => kind === "server")).toEqual(["server", STEPS, 0, null]);
    }, 180_000);

    test("on the example: the same counts, by the turns that it is meant to take", async () => {
      const hour = async (viewers: number) => {
        const h = counting(() => ({
          mode: "synthetic",
          gpuProvider: undefined,
          groups: "auto",
          health: "auto",
          stateDir: mkdtempSync(join(stateDir, "example-")),
        }));
        const { asked, look } = viewersOf(h.monitor, h.clock.deps.now, viewers);
        await h.monitor.start();
        for (let step = 1; step <= STEPS; step++) {
          h.clock.advance(INTERVAL);
          look(step);
        }
        const counts = countsOf(h);
        expect(h.failures).toEqual([]);
        await h.monitor.stop();
        return { counts, asked };
      };
      const [none, one, ten] = [await hour(0), await hour(1), await hour(10)];
      expect(ten.asked.every((times) => times > 100)).toBe(true);
      expect(one.counts).toEqual(none.counts);
      expect(ten.counts).toEqual(none.counts);
      const times = Object.fromEntries(Object.entries(none.counts.now).map(([kind, count]) => [kind, count.times]));
      expect(times).toEqual({
        cards: 721,
        "card-list": 241,
        // Its three holders appear once in each of the three cycles.
        processes: 3,
        // The one engine that is read serves for eleven of twenty minutes.
        engines: 3 * 44,
        records: 61,
        slot: 241,
        server: 721,
        flows: 721,
        volumes: 61,
        groups: 241,
        health: 121,
        "pause-file": 0,
        ...NO_REST,
      });
      expect(none.counts.now.processes!.files).toBe(45);
    }, 180_000);

    test("on the example with its services, one of them started and stopped in it: as often as the helper was asked, whoever looks", async () => {
      const hour = async (viewers: number) => {
        const clock = fakeClock();
        const { now } = clock.deps;
        const { helper, part } = exampleServices(now);
        const h = setup({
          ...clock.deps,
          mode: "synthetic",
          gpuProvider: undefined,
          stateDir: mkdtempSync(join(stateDir, "services-")),
          services: part,
        });
        await h.monitor.start();
        await turn();
        const services = h.monitor.services()!;
        const act = async (verb: "start" | "stop") => {
          const { status, body } = await services.preview("embed-small", PERSON);
          if (!("id" in body)) throw new Error(`no preview: ${status}`);
          expect(await services.act("embed-small", verb, body.id, PERSON)).toMatchObject({ status: 200, body: { result: "begun" } });
        };
        const ready: number[] = [];
        for (let step = 1; step <= STEPS; step++) {
          if (step === STEPS / 4) await act("start");
          if (step === STEPS / 2) await act("stop");
          clock.advance(INTERVAL);
          await turn();
          for (let viewer = 0; viewer < viewers; viewer++) {
            h.monitor.summary({ mayQuiet: true });
            services.answer(now(), PERSON);
            services.one("embed-small", now(), PERSON);
          }
          if (step % (STEPS / 8) === 0) ready.push(h.summary().services!.ready!);
        }
        const counts = countsOf(h);
        const asked = helper.requests();
        const looks = helper.looks();
        expect(h.failures).toEqual([]);
        await h.monitor.stop();
        return { counts, asked, looks, ready };
      };
      const [none, one, ten] = [await hour(0), await hour(1), await hour(10)];
      expect(one).toEqual(none);
      expect(ten).toEqual(none);
      const { counts, asked, looks, ready } = none;
      // It was started after a quarter of the hour and stopped after a half.
      expect(ready).toEqual([1, 1, 2, 2, 1, 1, 1, 1]);
      const { services, "service-actions": actions } = counts.now;
      expect(services!.times + actions!.times).toBe(asked);
      // Two previews and two actions, and a list every 15 seconds, more often while something went on.
      expect(actions).toMatchObject({ times: 4, failures: 0, open: 0 });
      expect(services).toMatchObject({ failures: 0, open: 0 });
      expect(services!.times).toBeGreaterThan(241);
      expect(services!.times).toBeLessThan(280);
      // The cards were looked at for the first preview and for the start alone.
      expect(looks).toBe(2);
    }, 180_000);
  });
});

describe("the pause from the host", () => {
  const S0 = T0 / 1000;
  const MINUTE = 60_000;
  const PATH = "/run/example/quiet";
  const NO_HOST: HostReading = { cpuPercent: null, memoryUsedBytes: null, memoryTotalBytes: null, load1: null, ...NO_FLOWS };
  type Over = Partial<Parameters<typeof createHostMonitor>[0]>;
  const turn = () => new Promise((resolve) => setTimeout(resolve, 0));
  /** A folder of its own, for a test with several monitors. */
  const ownDir = () => mkdtempSync(join(stateDir, "own-"));

  /** What the system says of the pause file; "no-folder": its folder is not there either. */
  type Answer = "there" | "gone" | "denied" | "no-folder" | "hangs";
  /** clock: the test's own, so that a machine that halts for a moment makes no look too late. */
  function pauseFile(first: Answer, clock: () => number) {
    const errorOf = (code: string) => Object.assign(new Error(`${code}: ${PATH}`), { code });
    const own = {
      now: first,
      /** What it says before that, one for each look. */
      next: [] as Answer[],
      asked: 0,
      /** Called when a look has begun and was not answered yet. */
      onLook: () => {},
      /** One that hangs comes back, with what is there by then. */
      release: () => {},
    };
    const createLook: typeof createPauseFileLook = (opts) => {
      let answer: Answer = first;
      return createPauseFileLook({
        ...opts,
        clock,
        lstat: async () => {
          own.asked++;
          own.onLook();
          answer = own.next.shift() ?? own.now;
          if (answer === "hangs") {
            await new Promise<void>((resolve) => (own.release = resolve));
            answer = own.now;
          }
          if (answer === "there") return {};
          throw errorOf(answer === "denied" ? "EACCES" : "ENOENT");
        },
        stat: async () => {
          if (answer === "no-folder") throw errorOf("ENOENT");
          return { isDirectory: () => true };
        },
      });
    };
    return Object.assign(own, { createLook });
  }

  const cpuSensor = { id: "cpu-0", kind: "cpu" as const, name: "CPU 1", celsius: 50, limitC: 100 };
  const healthOf = (atMs: number, over: Partial<HostHealth> = {}): HostHealth => ({
    atMs,
    incomplete: false,
    temperatures: [cpuSensor],
    arrays: [{ name: "md0", level: "raid1", devices: 2, missing: 0, running: true, action: "idle", progress: null }],
    memoryErrors: { corrected: 0, uncorrected: 0 },
    pressure: { cpu: { some: 5 }, memory: { some: 2, full: 1 }, io: { some: 4, full: 3 } },
    ...over,
  });
  const groupsOf = (atMs: number, processorsBusy: number | null = 1): GroupReading => ({
    atMs,
    processors: 64,
    groups: [{ id: "service:web", kind: "service", label: "web", family: "unit-web", processorsBusy, memoryBytes: GIB, tasks: 2 }],
    restProcessorsBusy: 0.2,
    truncated: false,
    unread: [],
  });
  const NO_CALLS = { server: 0, flows: 0, volumes: 0, groups: 0, health: 0, records: 0 };

  /**
   * A monitor with cards, everything switched on and a pause file, all of it stand-ins that
   * count in its ledger and for themselves. atMs: its clock at the beginning, after T0.
   */
  function watched({
    first = "gone",
    atMs = 0,
    dir = stateDir,
    over = () => ({}),
  }: {
    first?: Answer;
    atMs?: number;
    dir?: string;
    over?: (its: { now: () => number; ledger: ReturnType<typeof createHostReadsLedger> }) => Over;
  } = {}) {
    const clock = fakeClock();
    clock.advance(atMs);
    const { now } = clock.deps;
    const ledger = createHostReadsLedger({ now, clock: () => 0 });
    const file = pauseFile(first, now);
    const hold = createHostHold();
    const notes: string[] = [];
    const calls = { ...NO_CALLS };
    /** How many readers of the server's own figures were made. */
    const made = { server: 0, flows: 0, groups: 0, health: 0 };
    /** The reads of these kinds do not come back before their promise does. */
    const gates = new Map<HostReadKind, Promise<void>>();
    /** The keys of every figure that was recorded. */
    const recorded: string[] = [];
    /** onStart: called as the cards' reader is started; stop: what its end waits for. */
    const reader = { onStart: () => {}, stop: async () => {} };

    const cards = fakeProvider();
    const start = cards.provider.start;
    cards.provider.start = (opts) => {
      reader.onStart();
      start(opts);
      ledger.readerStarted(4_711);
    };
    cards.provider.stop = async () => {
      cards.calls.push("stop");
      await reader.stop();
      ledger.readerEnded(false);
    };

    async function come(kind: "volumes" | "groups" | "health" | "records") {
      calls[kind]++;
      const read = ledger.begin(kind);
      await gates.get(kind);
      read.end("whole");
    }

    const h = setup({
      ...clock.deps,
      ledger,
      stateDir: dir,
      gpuProvider: cards.provider,
      engines: "auto",
      fetchEnginePage: async () => null,
      readHost: undefined,
      createReadHost: (opts = {}) => {
        made.server++;
        return createHostReader({
          ...opts,
          cpus: () => {
            calls.server++;
            return [];
          },
          meminfo: () => "MemAvailable: 33554432 kB\n",
          totalmem: () => 64 * GIB,
          freemem: () => GIB,
          load1: () => 1.5,
        });
      },
      readFlows: undefined,
      createFlows: (opts) => {
        made.flows++;
        return () => {
          calls.flows++;
          opts.ledger?.begin("flows").end("whole");
          return FLOWS;
        };
      },
      readVolumes: async (at) => {
        await come("volumes");
        return { atMs: at, list: [{ id: "data", mount: "/data", totalBytes: 100, usedBytes: 40, fillPercent: 40 }] };
      },
      groups: "auto",
      createGroups: () => {
        made.groups++;
        return async (at) => {
          await come("groups");
          return groupsOf(at);
        };
      },
      health: "auto",
      createHealth: () => {
        made.health++;
        return {
          read: async () => {
            const at = now();
            await come("health");
            return healthOf(at);
          },
        };
      },
      runRecords: "/example",
      createRecords: () => ({
        read: () => come("records"),
        end: () => {},
        recordOf: () => null,
        recordedIn: () => [],
        state: () => ({ readAtS: null, incomplete: false }),
      }),
      deckTermParts: () => ({ tmux: true, operators: true, operatorAlerts: false }),
      createStore: (opts) => {
        const store = createHostMonitorStore(opts);
        return {
          ...store,
          record: (at, values, reads) => {
            for (const [key, value] of Object.entries(values)) if (value !== null) recorded.push(key);
            store.record(at, values, reads);
          },
        };
      },
      pauseFile: PATH,
      hold,
      createLook: file.createLook,
      logNote: (line) => notes.push(line),
      ...over({ now, ledger }),
    });

    /** Goes on interval by interval, so that what was read arrives in between. each: what comes with every interval. */
    async function pass(ms: number, each: (at: number) => void = () => {}) {
      for (let left = ms; left > 0; left -= INTERVAL) {
        clock.advance(Math.min(left, INTERVAL));
        each(now());
        await turn();
      }
    }
    const one = (kind: HostReadKind) => h.monitor.reads().reads.find((read) => read.kind === kind)!;
    const stateText = () => readFileSync(join(dir, HOST_READER_STATE_FILE), "utf8");
    const state = (): HostReaderState => JSON.parse(stateText());
    const cardsRun = () => cards.calls.at(-1) === "start";
    return { ...h, clock, ledger, file, hold, notes, calls, made, gates, recorded, reader, cards, cardsRun, pass, one, state, stateText };
  }
  async function started(opts: Parameters<typeof watched>[0] = {}) {
    const h = watched(opts);
    await h.monitor.start();
    await turn();
    return h;
  }
  /** Works on the history of a folder while no monitor does. */
  function withStore(dir: string, step: (store: ReturnType<typeof createHostMonitorStore>) => void) {
    const store = createHostMonitorStore({ dir, intervalMs: INTERVAL, now: () => T0 });
    step(store);
    store.close();
  }
  const THERE = "[host-monitor] pause asked for: the pause file is there";
  const GOES_ON = "[host-monitor] the pause file is gone: reading goes on";

  test("every kind of read is ended by the file, held back or goes on; only the list of all processes is two of these", () => {
    const lists = [ENDED_BY_FILE, HOST_HELD_KINDS, HOST_PAUSE_GOES_ON] as ReadonlyArray<readonly HostReadKind[]>;
    for (const kind of HOST_READ_KINDS) {
      expect([kind, lists.filter((list) => list.includes(kind)).length]).toEqual([kind, kind === "process-list" ? 2 : 1]);
    }
  });

  test("with the file there at the start nothing is read for an hour: a first start, after a stop, after a crash, with the switch on", async () => {
    type Case = { name: string; atMs: number; before: (dir: string) => void | Promise<void>; askedMs: number; sinceMs: number };
    const crashed: HostPauseSpan = {
      ...{ by: "file", askedMs: T0 - MINUTE, stoppedMs: T0 - MINUTE, endedMs: null, endUnseen: false, seen: true },
    };
    const cases: Case[] = [
      { name: "a first start", atMs: 0, before: () => {}, askedMs: T0, sinceMs: T0 },
      {
        name: "after a clean stop",
        atMs: MINUTE,
        before: async (dir) => {
          const h = await started({ first: "there", dir });
          await h.monitor.stop();
          expect(existsSync(join(dir, HOST_READER_STATE_FILE))).toBe(false);
        },
        ...{ askedMs: T0, sinceMs: T0 },
      },
      {
        name: "after a crash",
        atMs: 0,
        before: (dir) => {
          withStore(dir, (store) => store.writeState("pauses", JSON.stringify({ sinceMs: T0 - 60 * MINUTE, pauses: [crashed] })));
          writeFileSync(join(dir, HOST_READER_STATE_FILE), JSON.stringify({ pausedByFile: false, reader: "running" }));
        },
        ...{ askedMs: T0 - MINUTE, sinceMs: T0 - MINUTE },
      },
      {
        name: "with the switch on",
        atMs: 0,
        before: (dir) => withStore(dir, (store) => store.writeState("quietSinceMs", String(T0 - 2 * MINUTE))),
        ...{ askedMs: T0, sinceMs: T0 - 2 * MINUTE },
      },
    ];
    for (const { name, atMs, before, askedMs, sinceMs } of cases) {
      const dir = ownDir();
      await before(dir);
      const h = await started({ first: "there", atMs, dir });
      await h.pass(60 * MINUTE);
      expect([name, h.calls, h.cards.calls, h.recorded]).toEqual([name, NO_CALLS, [], []]);
      const answer = h.monitor.reads();
      expect(answer.cardReader).toMatchObject({ pid: null, starts: 0 });
      for (const { kind, times, failures, open, lastAtMs } of answer.reads) {
        if (kind === "pause-file") continue;
        expect([name, kind, times, failures, open, lastAtMs]).toEqual([name, kind, 0, 0, 0, null]);
      }
      // One look at the start and one every 5 seconds.
      expect([h.file.asked, h.one("pause-file").times]).toEqual([721, 721]);
      const fromS = S0 + atMs / 1000;
      const window = h.monitor.readsWindow(fromS, fromS + 3_600)!;
      expect(window).toMatchObject({ sampledS: 3_600, readerStarts: 0 });
      expect(window.reads.filter(({ kind, times }) => kind !== "pause-file" && times !== 0)).toEqual([]);
      expect(answer.pauses).toContainEqual({
        ...{ by: "file", askedMs, stoppedMs: askedMs, endedMs: null, endUnseen: false, seen: true },
      });
      expect(answer.pauses.filter(({ by }) => by === "file")).toHaveLength(1);
      expect(h.summary()).toMatchObject({ quiet: true, quietState: "on", quietSinceMs: sinceMs, stale: false });
      expect(h.summary().paused).toMatchObject({ file: "present", fileSinceMs: askedMs, stillOpen: [] });
      expect(h.state()).toMatchObject({ pausedByFile: true, reader: "stopped", sinceMs: askedMs });
      expect([h.notes, h.failures]).toEqual([[THERE], []]);
      await h.monitor.stop();
    }
  }, 120_000);

  test("a first look that hangs, has no permission or finds no folder pauses too, and is told as not known", async () => {
    for (const [first, code] of [["hangs", "ETIMEDOUT"], ["denied", "EACCES"], ["no-folder", "ENOENT"]] as const) {
      const h = watched({ first, dir: ownDir() });
      const starting = h.monitor.start();
      const unlooked: HostPaused = { ...pausedBySwitch(null, true), file: "unknown" };
      expect(h.summary()).toMatchObject({ quiet: true, quietState: "on", quietSinceMs: T0, paused: unlooked });
      expect(h.monitor.reads().paused).toEqual(unlooked);
      expect(h.state()).toMatchObject({ pausedByFile: false, reader: "starting", quiet: "file", file: "unknown", sinceMs: null });
      expect([h.hold.why(), h.monitor.reads().pauses]).toEqual(["first-look", []]);
      if (first === "hangs") h.clock.advance(2_000);
      await starting;
      const sinceMs = h.clock.deps.now();
      expect(h.summary().paused).toEqual({ ...unlooked, fileSinceMs: sinceMs });
      await h.pass(MINUTE);
      expect([first, h.calls, h.cards.calls]).toEqual([first, NO_CALLS, []]);
      expect(h.monitor.reads().pauses).toEqual([
        { by: "file", askedMs: sinceMs, stoppedMs: sinceMs, endedMs: null, endUnseen: false, seen: false },
      ]);
      expect(h.state()).toMatchObject({ pausedByFile: true, file: "unknown", sinceMs });
      expect(h.hold.why()).toBe("unchecked");
      expect(h.notes).toEqual([`[host-monitor] pause asked for: the pause file could not be checked (${code})`]);
      // One that hangs is not asked again.
      expect(h.file.asked).toBe(first === "hangs" ? 1 : 13);

      // It is there after all: the same pause, by the host from its beginning.
      h.file.now = "there";
      h.file.release();
      await turn();
      await h.pass(INTERVAL);
      expect(h.monitor.reads().pauses).toMatchObject([{ askedMs: sinceMs, endedMs: null, seen: true }]);
      expect([h.hold.why(), h.notes.at(-1)]).toEqual(["host", THERE]);
      expect(h.cards.calls).toEqual([]);
      await h.monitor.stop();
    }
  });

  test("without the file reading begins with the first look's answer and not before it", async () => {
    const h = watched();
    const starting = h.monitor.start();
    expect([h.calls, h.made, h.cards.calls]).toEqual([NO_CALLS, { server: 0, flows: 0, groups: 0, health: 0 }, []]);
    expect(h.hold.why()).toBe("first-look");
    await starting;
    await turn();
    expect(h.cards.calls).toEqual(["start"]);
    expect(h.calls).toEqual({ server: 1, flows: 1, volumes: 1, groups: 1, health: 1, records: 1 });
    expect(h.hold.why()).toBeNull();
    expect(h.summary()).toMatchObject({ quiet: false, quietState: "off", quietSinceMs: null });
    expect(h.summary().paused).toEqual({ ...pausedBySwitch(null), file: "absent" });
    expect(h.one("pause-file")).toMatchObject({ state: "reading", times: 1, everyMs: 5_000, limitMs: 2_000 });
    expect(h.state()).toEqual({
      ...{ pausedByFile: false, reader: "running", quiet: null, file: "absent", sinceMs: null, readerPid: 4_711 },
      ...{ stillOpen: [], goesOn: ["pause-file", "process-list", "self-check", "own-tmux"], pid: process.pid, writtenAtMs: T0 },
    });
    const written = h.stateText();
    await h.pass(MINUTE);
    expect(h.calls.server).toBe(13);
    // It says the same, so it is not written again.
    expect(h.stateText()).toBe(written);
    expect(h.stateText()).not.toContain(PATH);
    expect([h.monitor.reads().pauses, h.notes, h.failures]).toEqual([[], [], []]);
    await h.monitor.stop();
  });

  test("without the setting nobody looks, no state file is written, and reading begins before the start is awaited", async () => {
    let looks = 0;
    const open: HostPauseSpan = { by: "file", askedMs: T0 - MINUTE, stoppedMs: T0 - MINUTE, endedMs: null, endUnseen: false, seen: true };
    withStore(stateDir, (store) => store.writeState("pauses", JSON.stringify({ sinceMs: T0 - 60 * MINUTE, pauses: [open] })));
    const h = watched({
      first: "there",
      over: () => ({
        pauseFile: null,
        createLook: () => {
          looks++;
          return async () => null;
        },
      }),
    });
    const starting = h.monitor.start();
    expect([h.calls.server, h.cards.calls]).toEqual([1, ["start"]]);
    await starting;
    await h.pass(MINUTE);
    expect([looks, h.file.asked, existsSync(join(stateDir, HOST_READER_STATE_FILE))]).toEqual([0, 0, false]);
    expect(h.one("pause-file")).toMatchObject({ state: "off", times: 0 });
    expect([h.summary().paused, h.hold.why()]).toEqual([{ ...pausedBySwitch(null), fileEndedMs: T0 }, null]);
    // One that an earlier setting left open is over, and nobody saw when.
    expect(h.monitor.reads().pauses).toEqual([{ ...open, endedMs: T0, endUnseen: true }]);
    expect(h.clock.timers.size).toBe(2);
    await h.monitor.stop();
  });

  test("whatever was under way as the file came keeps the pause from being in force, and its late answer goes nowhere", async () => {
    const gated: HostReadKind[] = ["records", "volumes", "groups", "health"];
    const isHeldKind = (kind: HostReadKind): kind is HostHeldKind => (HOST_HELD_KINDS as readonly HostReadKind[]).includes(kind);
    const kinds: HostReadKind[] = ["card-list", "processes", "engines", ...gated, ...HOST_HELD_KINDS];
    for (const kind of kinds) {
      const h = watched({ dir: ownDir() });
      const gate = Promise.withResolvers<void>();
      let comeBack = () => gate.resolve();
      if (gated.includes(kind)) h.gates.set(kind, gate.promise);
      await h.monitor.start();
      if (isHeldKind(kind)) {
        void h.hold.run(kind, () => gate.promise, () => undefined);
      } else if (!gated.includes(kind)) {
        const read = h.ledger.begin(kind);
        comeBack = () => read.end("whole");
      }
      h.file.now = "there";
      await h.pass(INTERVAL);
      const askedMs = T0 + INTERVAL;
      const cardsStopped = !["card-list", "processes", "engines"].includes(kind);
      expect([kind, h.monitor.reads().paused]).toEqual([
        kind,
        { ...pausedBySwitch(null, cardsStopped), fileSinceMs: askedMs, file: "present", stillOpen: [kind] },
      ]);
      expect([h.summary().quietState, h.cards.calls]).toEqual(["stopping", ["start", "stop"]]);
      expect(h.monitor.reads().pauses).toMatchObject([{ askedMs, stoppedMs: null, endedMs: null }]);
      expect(h.state()).toMatchObject({ pausedByFile: false, reader: "stopped", file: "present", sinceMs: null, stillOpen: [kind] });
      expect(h.one(kind)).toMatchObject({ state: "paused", pausedBy: ["file"] });

      h.clock.advance(1_500);
      const before = h.recorded.length;
      comeBack();
      await turn();
      expect(h.summary()).toMatchObject({ quietState: "on", volumes: null, groups: null, health: null });
      expect(h.monitor.reads().pauses).toMatchObject([{ askedMs, stoppedMs: askedMs + 1_500, endedMs: null }]);
      expect(h.state()).toMatchObject({ pausedByFile: true, sinceMs: askedMs + 1_500, stillOpen: [] });
      expect([kind, h.recorded.length]).toEqual([kind, before]);
      // Held from the moment the pause was asked for: the place answers without reading.
      expect(await h.hold.run("toolbar", async () => "read", () => "held")).toBe("held");
      await h.monitor.stop();
    }
  });

  test("whether the cards have stopped is told by itself: a file that comes while another read hangs does not take it back", async () => {
    const h = watched();
    const filesystem = Promise.withResolvers<void>();
    h.gates.set("volumes", filesystem.promise);
    await h.monitor.start();
    await turn();
    const told = () => {
      const { quietState, paused } = h.summary();
      return [quietState, paused.cardsStopped, paused.stillOpen];
    };
    expect(told()).toEqual(["off", false, []]);
    const list = h.ledger.begin("card-list");
    await h.monitor.setQuiet(true);
    expect(told()).toEqual(["stopping", false, ["card-list"]]);
    list.end("whole");
    // The switch does not wait for the filesystem.
    expect(told()).toEqual(["on", true, []]);
    h.file.now = "there";
    await h.pass(INTERVAL);
    expect(told()).toEqual(["stopping", true, ["volumes"]]);
    expect(h.monitor.reads().paused).toEqual(h.summary().paused);
    expect(h.cards.calls).toEqual(["start", "stop"]);
    filesystem.resolve();
    await turn();
    expect(told()).toEqual(["on", true, []]);
    await h.monitor.stop();
  });

  test("when the newest pause of each cause ended is told by itself, also while another one goes on and after a restart", async () => {
    const h = await started();
    const ends = ({ paused }: { paused: HostPaused }) => [paused.fileEndedMs, paused.switchEndedMs];
    expect(ends(h.summary())).toEqual([null, null]);
    h.file.now = "there";
    await h.pass(INTERVAL);
    // One that goes on has no end.
    expect(ends(h.summary())).toEqual([null, null]);
    h.file.now = "gone";
    await h.pass(INTERVAL);
    const fileEndedMs = T0 + 2 * INTERVAL;
    expect(ends(h.summary())).toEqual([fileEndedMs, null]);
    expect(ends(await h.monitor.setQuiet(true))).toEqual([fileEndedMs, null]);
    h.clock.advance(1_000);
    const both = [fileEndedMs, fileEndedMs + 1_000];
    expect(ends(await h.monitor.setQuiet(false))).toEqual(both);

    // While newer ones go on it is still the end of those before.
    h.file.now = "there";
    await h.pass(INTERVAL);
    await h.monitor.setQuiet(true);
    expect(h.summary().paused).toMatchObject({ file: "present", switchSinceMs: expect.any(Number) });
    expect([ends(h.summary()), ends(h.monitor.reads())]).toEqual([both, both]);
    await h.monitor.stop();

    // The file went while nobody looked: its end is the time that the list has for it.
    const again = await started({ atMs: MINUTE });
    expect(again.monitor.reads().pauses.find(({ by }) => by === "file")).toMatchObject({ endedMs: T0 + MINUTE, endUnseen: true });
    expect(ends(again.summary())).toEqual([T0 + MINUTE, both[1]!]);
    await again.monitor.stop();
  });

  test("the reader's end is waited for, and the state file says how far it came", async () => {
    const h = await started();
    const ending = Promise.withResolvers<void>();
    h.reader.stop = () => ending.promise;
    h.file.now = "there";
    await h.pass(INTERVAL);
    expect(h.summary()).toMatchObject({ quietState: "stopping", error: "still stopping", paused: { cardsStopped: false } });
    expect(h.state()).toMatchObject({ pausedByFile: false, reader: "stopping", readerPid: 4_711, sinceMs: null });
    // The file goes while the reader still ends: it is started again only after that.
    h.file.now = "gone";
    await h.pass(INTERVAL);
    expect([h.summary().quietState, h.cards.calls]).toEqual(["off", ["start", "stop"]]);
    expect(h.monitor.reads().pauses).toMatchObject([{ askedMs: T0 + INTERVAL, stoppedMs: null, endedMs: T0 + 2 * INTERVAL }]);
    ending.resolve();
    await turn();
    expect(h.cards.calls).toEqual(["start", "stop", "start"]);
    expect(h.state()).toMatchObject({ pausedByFile: false, reader: "running", readerPid: 4_711 });
    await h.monitor.stop();
  });

  test("the switch and the file in every order, with a restart in each state: reading goes on when both are gone, and the time has no break", async () => {
    for (const order of [["switch", "file", "gone", "resume"], ["file", "switch", "gone", "resume"]] as const) {
      for (const restarts of [false, true]) {
        const dir = ownDir();
        let h = await started({ dir });
        let isOn = false;
        let fileSinceMs: number | null = null;
        for (const step of order) {
          await h.pass(MINUTE - 2 * INTERVAL);
          if (step === "file") h.file.now = "there";
          if (step === "gone") h.file.now = "gone";
          await h.pass(INTERVAL);
          if (step === "switch" || step === "resume") {
            isOn = step === "switch";
            await h.monitor.setQuiet(isOn);
          }
          if (step === "file") fileSinceMs = h.clock.deps.now();
          if (step === "gone") fileSinceMs = null;
          const holds = fileSinceMs !== null;
          if (restarts) {
            await h.monitor.stop();
            h = await started({ dir, atMs: h.clock.deps.now() - T0, first: holds ? "there" : "gone" });
          }
          const where = [order.join(), restarts, step];
          const { quiet, quietState, quietSinceMs, paused } = h.summary();
          const isPaused = isOn || holds;
          // Since the first of the two, though that one may be over.
          expect([where, quiet, quietState, quietSinceMs]).toEqual([
            where,
            isPaused,
            isPaused ? "on" : "off",
            isPaused ? T0 + MINUTE - INTERVAL : null,
          ]);
          expect([where, paused.fileSinceMs, paused.switchSinceMs !== null]).toEqual([where, fileSinceMs, isOn]);
          expect([where, h.cardsRun()]).toEqual([where, !isPaused]);
          const causes: Array<HostPauseSpan["by"]> = [];
          if (isOn) causes.push("switch");
          if (holds) causes.push("file");
          expect([where, h.one("cards").pausedBy, h.one("server").pausedBy]).toEqual([where, causes, holds ? ["file"] : []]);
          expect(h.state().quiet).toBe(isOn && holds ? "both" : holds ? "file" : isOn ? "switch" : null);
          const before = h.calls.server;
          await h.pass(INTERVAL);
          expect([where, h.calls.server - before]).toEqual([where, holds ? 0 : 1]);
        }
        // New ones after the pause of the file, and none for the switch.
        if (!restarts) expect(h.made).toEqual({ server: 2, flows: 2, groups: 2, health: 2 });
        expect(h.failures).toEqual([]);
        await h.monitor.stop();
      }
    }
  });

  test("who has reserved the cards is not known from the look that sees the file, whatever comes back later, and is read anew after it", async () => {
    const asked: number[] = [];
    let until: Promise<void> = Promise.resolve();
    const h = await started({
      over: ({ ledger }) => ({
        slotFile: "/run/example/slot",
        createSlotRead: () => async (atMs): Promise<HostSlotSeen> => {
          asked.push(atMs - T0);
          const read = ledger.begin("slot");
          await until;
          read.end("whole");
          return { slot: { taken: false, readAtMs: atMs }, code: null };
        },
      }),
    });
    const gate = Promise.withResolvers<void>();
    until = gate.promise;
    await h.pass(15_000);
    expect([asked, h.summary().slot]).toEqual([[0, 15_000], { taken: false, readAtMs: T0 }]);
    h.file.now = "there";
    await h.pass(INTERVAL);
    expect(h.summary()).toMatchObject({ slot: null, quietState: "stopping", paused: { stillOpen: ["slot"], cardsStopped: true } });
    expect(h.one("slot")).toMatchObject({ state: "paused", pausedBy: ["file"], open: 1 });
    gate.resolve();
    await turn();
    expect(h.summary()).toMatchObject({ slot: null, quietState: "on" });
    await h.pass(MINUTE);
    h.file.now = "gone";
    await h.pass(INTERVAL);
    expect([asked.length, h.summary().quiet, h.summary().slot]).toEqual([2, false, null]);
    await h.pass(INTERVAL);
    expect([asked, h.summary().slot]).toEqual([[0, 15_000, 90_000], { taken: false, readAtMs: T0 + 90_000 }]);
    expect(h.failures).toEqual([]);
    await h.monitor.stop();
  });

  describe("the end of a pause", () => {
    /** In force since the second sample. */
    async function paused(opts: Parameters<typeof watched>[0] = {}) {
      const h = await started(opts);
      h.file.now = "there";
      await h.pass(INTERVAL);
      expect(h.state()).toMatchObject({ pausedByFile: true, sinceMs: T0 + INTERVAL });
      return h;
    }

    test("the state file takes its word back before the second look, and only that one lets reading begin", async () => {
      const h = await paused();
      const said: HostReaderState[] = [];
      h.file.onLook = () => {
        said.push(h.state());
        expect(h.cards.calls).toEqual(["start", "stop"]);
      };
      h.file.now = "gone";
      await h.pass(INTERVAL);
      expect(said).toMatchObject([
        { pausedByFile: true, file: "present", reader: "stopped" },
        { pausedByFile: false, file: "absent", reader: "starting", sinceMs: null },
      ]);
      expect(h.cards.calls).toEqual(["start", "stop", "start"]);
      expect(h.state()).toMatchObject({ pausedByFile: false, file: "absent", reader: "running", quiet: null });
      expect(h.summary()).toMatchObject({ quiet: false, quietState: "off", quietSinceMs: null });
      expect(h.monitor.reads().pauses).toEqual([
        { by: "file", askedMs: T0 + INTERVAL, stoppedMs: T0 + INTERVAL, endedMs: T0 + 2 * INTERVAL, endUnseen: false, seen: true },
      ]);
      // That of the first look has ended too.
      expect([h.hold.why(), h.hold.ends()]).toEqual([null, 2]);
      expect(h.notes).toEqual([THERE, GOES_ON]);
      await h.monitor.stop();
    });

    test("a file that is back at the second look: the pause never ended", async () => {
      const h = await paused();
      h.file.next = ["gone", "there"];
      await h.pass(INTERVAL);
      expect(h.file.next).toEqual([]);
      expect(h.cards.calls).toEqual(["start", "stop"]);
      expect(h.state()).toMatchObject({ pausedByFile: true, file: "present", sinceMs: T0 + INTERVAL });
      expect(h.monitor.reads().pauses).toMatchObject([{ askedMs: T0 + INTERVAL, endedMs: null }]);
      expect([h.hold.why(), h.notes]).toEqual(["host", [THERE]]);
      await h.monitor.stop();
    });

    test("a second look that hangs: paused as before until its limit, then because the file could not be checked", async () => {
      const h = await paused();
      h.file.now = "gone";
      h.file.next = ["gone", "hangs"];
      await h.pass(INTERVAL);
      expect(h.summary()).toMatchObject({ quiet: true, quietState: "on", paused: { file: "present" } });
      expect(h.state()).toMatchObject({ pausedByFile: false, file: "absent" });
      // The pause has not ended, so nobody can end it from the page.
      expect(await h.monitor.setQuiet(false)).toMatchObject({ refused: "paused_by_host", quiet: true });
      h.clock.advance(2_000);
      await turn();
      expect(h.summary().paused).toMatchObject({ file: "unknown", fileSinceMs: T0 + INTERVAL });
      expect(h.state()).toMatchObject({ pausedByFile: true, file: "unknown", sinceMs: T0 + INTERVAL });
      expect(h.cards.calls).toEqual(["start", "stop"]);
      h.file.release();
      await turn();
      // Up to the next sample and no further: this clock would run the limit of that look out before its answer.
      h.clock.advance(INTERVAL - 2_000);
      await turn();
      expect(h.cards.calls).toEqual(["start", "stop", "start"]);
      expect(h.monitor.reads().pauses).toMatchObject([{ askedMs: T0 + INTERVAL, endedMs: T0 + 3 * INTERVAL, seen: true }]);
      await h.monitor.stop();
    });

    test("a script and the monitor, each with its two steps, in every order: never a true that a start of the reader follows", async () => {
      // The script makes its file and then reads the state; the monitor takes its word back and then looks.
      for (const makes of [0, 1, 2]) {
        for (const reads of [0, 1, 2].filter((at) => at >= makes)) {
          let place = -1;
          let wasTrue = false as boolean;
          const h: ReturnType<typeof watched> = await paused({
            dir: ownDir(),
            over: () => ({
              createStateFile: (dir) => {
                const real = createHostReaderStateFile(dir);
                return {
                  ...real,
                  write: (state) => {
                    // The first look said "gone", and the word is not taken back yet.
                    if (place === 0 && state.file === "absent") script();
                    return real.write(state);
                  },
                };
              },
            }),
          });
          const script = () => {
            if (makes === place) h.file.now = "there";
            if (reads === place) wasTrue = h.state().pausedByFile;
            place++;
          };
          h.file.now = "gone";
          h.file.onLook = () => {
            if (place === 1) script();
          };
          place = 0;
          await h.pass(INTERVAL);
          expect([makes, reads, place]).toEqual([makes, reads, 2]);
          script();
          const isStarted = h.cards.calls.filter((call) => call === "start").length === 2;
          expect([makes, reads, wasTrue && isStarted]).toEqual([makes, reads, false]);
          expect(isStarted).toBe(makes === 2);
          // Read before it was taken back it was true, and then the second look saw the file.
          if (reads === 0) expect(wasTrue).toBe(true);
          await h.pass(INTERVAL);
          expect(h.state().pausedByFile).toBe(true);
          expect(h.cardsRun()).toBe(false);
          await h.monitor.stop();
        }
      }
    });
  });

  test("a true that a crash left is taken back before the reader starts; while that cannot be done nothing is read", async () => {
    const leave = (dir: string) => writeFileSync(join(dir, HOST_READER_STATE_FILE), JSON.stringify({ pausedByFile: true, reader: "stopped" }));
    /** The state file of a disk that takes no writes: it can be neither replaced nor, perhaps, removed. */
    const stuck = { isFull: true, canRemove: false };
    const over = (): Over => ({
      createStateFile: (dir) => {
        const real = createHostReaderStateFile(dir);
        return {
          write: (state) => (stuck.isFull ? { ok: false, code: "EROFS" } : real.write(state)),
          remove: () => (stuck.isFull && !stuck.canRemove ? false : real.remove()),
        };
      },
    });
    const NOT_WRITTEN = "host-monitor: the state file for the host's script could not be written (EROFS)";

    const dirOf = ownDir();
    leave(dirOf);
    const crashed = watched({ dir: dirOf });
    const said: boolean[] = [];
    crashed.reader.onStart = () => said.push(crashed.state().pausedByFile);
    await crashed.monitor.start();
    expect([said, crashed.cards.calls]).toEqual([[false], ["start"]]);
    await crashed.monitor.stop();

    const dir = ownDir();
    leave(dir);
    const h = watched({ dir, over });
    h.reader.onStart = () => said.push(h.state().pausedByFile);
    await h.monitor.start();
    await h.pass(MINUTE);
    // The file is not there, but an old "true" is.
    expect(h.state().pausedByFile).toBe(true);
    expect([h.calls, h.cards.calls, h.hold.why()]).toEqual([NO_CALLS, [], "unchecked"]);
    expect(h.summary().paused).toMatchObject({ file: "unknown", fileSinceMs: T0 });
    expect(h.failures).toEqual([NOT_WRITTEN]);
    expect(h.notes).toEqual(["[host-monitor] pause asked for: the state file for the host's script can be neither written nor removed"]);
    stuck.isFull = false;
    await h.pass(INTERVAL);
    expect([said, h.cards.calls]).toEqual([[false, false], ["start"]]);
    expect(h.notes.at(-1)).toBe(GOES_ON);
    await h.monitor.stop();

    // One that can only be removed is, and without it nothing is promised.
    Object.assign(stuck, { isFull: true, canRemove: true });
    const gone = ownDir();
    leave(gone);
    const removed = watched({ dir: gone, over });
    await removed.monitor.start();
    expect([removed.cards.calls, existsSync(join(gone, HOST_READER_STATE_FILE))]).toEqual([["start"], false]);
    expect(removed.failures).toEqual([NOT_WRITTEN]);
    await removed.monitor.stop();
  });

  test("a history that has no place for a new figure says so in the log, once", async () => {
    let ignored = 0;
    const h = await started({
      over: () => ({
        createStore: (opts) => ({ ...createHostMonitorStore(opts), ignoredCount: () => ignored }),
      }),
    });
    await h.pass(2 * INTERVAL);
    const FULL = "[host-monitor] the history is full (256 series): new figures are shown but not kept until an old one has left it";
    expect(h.notes).not.toContain(FULL);
    ignored = 3;
    await h.pass(3 * INTERVAL);
    expect(h.notes.filter((line) => line === FULL)).toHaveLength(1);
  });

  test("a stop of the reader that failed is tried again with the next look", async () => {
    const h = await started();
    let stops = 0;
    h.reader.stop = async () => {
      if (stops++ < 2) throw new Error("broken stop");
    };
    h.file.now = "there";
    await h.pass(INTERVAL);
    expect(h.summary()).toMatchObject({ quietState: "failed", error: "cannot stop", paused: { cardsStopped: false } });
    expect(h.state()).toMatchObject({ pausedByFile: false, reader: "cannot-stop", sinceMs: null });
    // Nobody is told that reading is paused.
    const refused = await h.monitor.setQuiet(false);
    expect(refused).toMatchObject({ refused: "paused_by_host", quietState: "failed" });
    expect(quietRefusedText(refused.paused)).toStartWith("The host has asked for a pause of reading, which is not in force yet.");
    await h.pass(INTERVAL);
    expect(h.summary().quietState).toBe("failed");
    await h.pass(INTERVAL);
    expect(stops).toBe(3);
    expect(h.summary()).toMatchObject({ quietState: "on", error: null });
    expect(h.monitor.reads().pauses).toMatchObject([{ askedMs: T0 + INTERVAL, stoppedMs: T0 + 3 * INTERVAL }]);
    expect(h.state()).toMatchObject({ pausedByFile: true, reader: "stopped" });
    await h.monitor.stop();
  });

  test("a resume is refused in all three states of the file and changes nothing; a pause that is asked for outlives the file", async () => {
    for (const [answer, file] of [["there", "present"], ["denied", "unknown"]] as const) {
      const dir = ownDir();
      const h = await started({ dir });
      h.file.now = answer;
      await h.pass(INTERVAL);
      const sinceMs = T0 + INTERVAL;
      const paused: HostPaused = { ...pausedBySwitch(null, true), fileSinceMs: sinceMs, file };
      const refusal = { requested: false, saved: false, quiet: true, quietState: "on" as const, quietSinceMs: sinceMs, refused: "paused_by_host" as const };
      expect(await h.monitor.setQuiet(false)).toEqual({ ...refusal, paused });

      h.clock.advance(1_000);
      const both = { ...paused, switchSinceMs: sinceMs + 1_000 };
      expect(await h.monitor.setQuiet(true)).toEqual({ ...refusal, requested: true, saved: true, refused: null, paused: both });
      expect(h.state()).toMatchObject({ pausedByFile: true, quiet: "both" });
      expect(h.monitor.reads().pauses).toMatchObject([
        { by: "switch", askedMs: sinceMs + 1_000, stoppedMs: sinceMs + 1_000, endedMs: null },
        { by: "file", askedMs: sinceMs, stoppedMs: sinceMs, endedMs: null },
      ]);
      // Also when it is on: the switch stays.
      expect(await h.monitor.setQuiet(false)).toEqual({ ...refusal, paused: both });

      h.file.now = "gone";
      h.clock.advance(4_000);
      await turn();
      expect(h.summary()).toMatchObject({ quiet: true, quietState: "on", quietSinceMs: sinceMs });
      expect(h.summary().paused).toEqual({ ...pausedBySwitch(sinceMs + 1_000), file: "absent", fileEndedMs: sinceMs + 5_000 });
      expect(h.state()).toMatchObject({ pausedByFile: false, reader: "stopped", quiet: "switch", file: "absent", sinceMs: null });
      expect(h.notes.at(-1)).toBe("[host-monitor] the pause file is gone: the switch still pauses the cards");
      const before = h.calls.server;
      await h.pass(INTERVAL);
      expect([h.calls.server - before, h.cards.calls]).toEqual([1, ["start", "stop"]]);
      expect(await h.monitor.setQuiet(false)).toMatchObject({ quiet: false, quietSinceMs: null, refused: null, saved: true });
      expect(h.cards.calls).toEqual(["start", "stop", "start"]);
      await h.monitor.stop();
    }

    const unlooked = watched({ first: "hangs", dir: ownDir() });
    const starting = unlooked.monitor.start();
    const result = await unlooked.monitor.setQuiet(false);
    expect(result).toMatchObject({ refused: "paused_by_host", saved: false, paused: { file: "unknown", fileSinceMs: null } });
    unlooked.file.now = "gone";
    unlooked.file.release();
    await starting;
    expect(unlooked.cards.calls).toEqual(["start"]);
    await unlooked.monitor.stop();
  });

  describe("the counts of a pause", () => {
    const by = (window: ReturnType<ReturnType<typeof setup>["monitor"]["readsWindow"]>) =>
      Object.fromEntries(window!.reads.map((read) => [read.kind, read]));

    test("a window inside it has zeros and not unknowns, in minutes and in quarters, also from the first moment of a history", async () => {
      const h = await started();
      await h.pass(10 * MINUTE - INTERVAL);
      h.file.now = "there";
      await h.pass(30 * MINUTE);
      h.file.now = "gone";
      await h.pass(10 * MINUTE + INTERVAL);

      const inside = h.monitor.readsWindow(S0 + 660, S0 + 2_340)!;
      expect(inside).toMatchObject({ fromS: S0 + 660, toS: S0 + 2_340, stepS: 60, sampledS: 1_680, readerStarts: 0 });
      for (const { kind, times, failures } of inside.reads) {
        expect([kind, times, failures]).toEqual([kind, kind === "pause-file" ? 336 : 0, 0]);
      }
      // The minute in which it begins has one read of the server and all its samples.
      const edge = h.monitor.readsWindow(S0 + 600, S0 + 660)!;
      expect([edge.sampledS, by(edge).server!.times]).toEqual([60, 1]);
      const all = h.monitor.readsWindow(S0, S0 + 3_000)!;
      expect([all.sampledS, by(all).server!.times, by(all).toolbar!.times]).toEqual([3_000, 121 + 119, 0]);
      await h.monitor.stop();

      // Days later only the quarters are left.
      const later = await started({ atMs: 3 * 86_400_000 });
      const quarter = later.monitor.readsWindow(S0 + 900, S0 + 1_800)!;
      expect(quarter).toMatchObject({ stepS: 900, sampledS: 900, readerStarts: 0 });
      for (const { kind, times } of quarter.reads) expect([kind, times]).toEqual([kind, kind === "pause-file" ? 180 : 0]);
      await later.monitor.stop();

      const fresh = await started({ first: "there", dir: ownDir() });
      await fresh.pass(5 * MINUTE);
      const first = fresh.monitor.readsWindow(S0, S0 + 240)!;
      expect(first.sampledS).toBe(240);
      for (const { kind, times } of first.reads) expect([kind, times]).toEqual([kind, kind === "pause-file" ? 48 : 0]);
      await fresh.monitor.stop();
    }, 60_000);

    test("every interval leaves exactly one mark, with a read of the server or without one, also where a pause begins and ends and at a start", async () => {
      /** How many reads of the server and how many marks each of the first minutes has, from the file itself. */
      const minutesIn = (dir: string, minutes: number) => {
        const db = new Database(join(dir, HOST_MONITOR_FILE));
        const rows = db
          .query<{ key: string; atS: number; count: number }, []>(
            "SELECT series.key AS key, minutes.bucket AS atS, minutes.count AS count FROM minutes JOIN series ON series.id = minutes.series_id",
          )
          .all();
        db.close();
        const countsOf = (key: string) =>
          Array.from({ length: minutes }, (_, minute) => rows.find((row) => row.key === key && row.atS === S0 + minute * 60)?.count ?? 0);
        return { reads: countsOf("reads.server"), marks: countsOf(OTHERS_COUNTED_SERIES) };
      };

      const dir = ownDir();
      const h = await started({ dir });
      await h.pass(5 * MINUTE + 25_000);
      h.file.now = "there";
      // Seen half a minute into the sixth minute, right after the sample of that moment.
      await h.pass(INTERVAL);
      expect(h.summary().quiet).toBe(true);
      await h.pass(2 * MINUTE + 30_000);
      // Two looks that do not end it, in the ninth.
      h.file.next = ["gone", "there"];
      await h.pass(2 * MINUTE + 25_000);
      expect([h.file.next, h.summary().quiet]).toEqual([[], true]);
      h.file.now = "gone";
      // And the two that do, half a minute into the eleventh.
      await h.pass(INTERVAL);
      expect(h.summary().quiet).toBe(false);
      await h.pass(MINUTE + 30_000);
      await h.monitor.stop();
      expect(minutesIn(dir, 12)).toEqual({
        reads: [12, 12, 12, 12, 12, 7, 0, 0, 0, 0, 5, 12],
        marks: Array(12).fill(12),
      });

      for (const first of ["there", "gone"] as const) {
        for (const atMs of [0, 20_000]) {
          const own = ownDir();
          const start = await started({ first, atMs, dir: own });
          await start.pass(3 * MINUTE - atMs);
          await start.monitor.stop();
          // The start takes the first sample itself. On the minute that one is the first of twelve;
          // 20 seconds later the minute that goes on has the eight that are left of it.
          const marks = [atMs === 0 ? 12 : 8, 12, 12];
          expect([first, atMs, minutesIn(own, 3)]).toEqual([first, atMs, { reads: first === "gone" ? marks : [0, 0, 0], marks }]);
        }
      }
    }, 60_000);

    test("an hour with a pause in it has the same counts with no viewer, one and ten", async () => {
      const hour = async (viewers: number) => {
        const h = await started({ dir: ownDir(), over: () => ({ mode: "synthetic", gpuProvider: undefined }) });
        const ask = () => {
          const nowS = Math.floor(h.clock.deps.now() / 1000);
          h.summary();
          h.monitor.reads();
          h.monitor.readsWindow(S0, nowS);
          h.monitor.history(["gpus.util", "host.cpu"], 3_600);
          h.monitor.runs(3_600);
          h.monitor.events(3_600);
          h.monitor.energy([S0 - 60, nowS], [0]);
        };
        for (let step = 1; step <= 720; step++) {
          if (step === 240) h.file.now = "there";
          if (step === 480) h.file.now = "gone";
          await h.pass(INTERVAL);
          if (step % 12 === 0) for (let viewer = 0; viewer < viewers; viewer++) ask();
        }
        const { reads, readerStarts, sampledS } = h.monitor.readsWindow(S0, S0 + 3_600)!;
        const now = h.monitor.reads().reads.map(({ kind, times, failures, files, open }) => ({ kind, times, failures, files, open }));
        expect(h.failures).toEqual([]);
        await h.monitor.stop();
        return { reads, readerStarts, sampledS, now };
      };
      const [none, one, ten] = [await hour(0), await hour(1), await hour(10)];
      expect(one).toEqual(none);
      expect(ten).toEqual(none);
      expect(none.sampledS).toBe(3_600);
      // 721 samples, of which 240 lie in the pause.
      expect(none.now.find(({ kind }) => kind === "server")!.times).toBe(481);
    }, 180_000);
  });

  test("no figure is written for the time of a pause, and no zero that nobody gave; the same with the example", async () => {
    const real = { over: () => ({}), file: HOST_MONITOR_FILE };
    const example = { over: (): Over => ({ mode: "synthetic", gpuProvider: undefined }), file: HOST_MONITOR_SYNTHETIC_FILE };
    for (const { over, file } of [real, example]) {
      const dir = ownDir();
      const h = await started({ dir, over });
      const deliver = (atMs: number) => {
        if (h.cardsRun()) h.cards.deliver([card(0)], atMs);
      };
      await h.pass(5 * MINUTE - INTERVAL, deliver);
      h.file.now = "there";
      await h.pass(20 * MINUTE, deliver);
      h.file.now = "gone";
      await h.pass(5 * MINUTE + INTERVAL, deliver);
      const { t, series } = h.monitor.historySpan(["host.mem", "host.vol.data.fill", "health.temp.cpu", "gpu.0.util"], S0, S0 + 1_800)!;
      for (const { key, avg } of series) {
        const inPause = avg.filter((_, step) => t[step]! >= S0 + 360 && t[step]! < S0 + 1_500);
        expect([key, inPause.length, inPause.every((value) => value === null)]).toEqual([key, 19, true]);
        expect([key, avg[0] === null, avg.at(-1) === null]).toEqual([key, false, false]);
      }
      await h.monitor.stop();

      const db = new Database(join(dir, file));
      const rows = db
        .query<{ key: string; atS: number; min: number }, []>(
          "SELECT series.key AS key, minutes.bucket AS atS, minutes.min AS min FROM minutes JOIN series ON series.id = minutes.series_id",
        )
        .all();
      db.close();
      const inPause = rows.filter(({ atS }) => atS >= S0 + 360 && atS < S0 + 1_500);
      expect([...new Set(inPause.map(({ key }) => key))].sort()).toEqual([OTHERS_COUNTED_SERIES, "reads.pause-file"]);
      expect(inPause).toHaveLength(2 * 19);
      if (file !== HOST_MONITOR_FILE) continue;
      const zeros = rows.filter(({ key, min }) => min === 0 && !key.startsWith("reads."));
      // This one the stand-in gave.
      expect([...new Set(zeros.map(({ key }) => key))]).toEqual(["host.disk.written"]);
    }
  }, 60_000);

  test("the switch alone changes nothing for the server: its figures are read, recorded and told by the same readers", async () => {
    const h = await started();
    const before = { ...h.calls };
    await h.monitor.setQuiet(true);
    h.recorded.length = 0;
    await h.pass(2 * MINUTE);
    expect(h.calls).toEqual({
      ...{ server: before.server + 24, flows: before.flows + 24, volumes: before.volumes + 2 },
      ...{ groups: before.groups + 8, health: before.health + 4, records: before.records },
    });
    expect(h.made).toEqual({ server: 1, flows: 1, groups: 1, health: 1 });
    for (const key of ["host.mem", "host.vol.data.fill", "group.unit-web.cpu", "health.temp.cpu"]) expect(h.recorded).toContain(key);
    const { host, volumes, groups, health, watch } = h.summary();
    expect(host).toMatchObject({ memoryUsedBytes: 32 * GIB, ...FLOWS });
    expect([volumes?.atMs, groups?.atMs, health?.atMs]).toEqual([T0 + 2 * MINUTE, T0 + 2 * MINUTE, T0 + 2 * MINUTE]);
    expect(watch).toEqual({ atMs: T0 + 2 * MINUTE, concerns: [] });
    expect(h.state()).toMatchObject({ pausedByFile: false, reader: "stopped", quiet: "switch", file: "absent" });
    expect(h.hold.why()).toBeNull();
    await h.monitor.stop();
  });

  test("no rate reaches over a pause, however short: the first read says none, the second that of the time since the first", async () => {
    for (const intervals of [1, 4, 20]) {
      let jump = 0;
      const h = watched({
        dir: ownDir(),
        over: ({ now, ledger }) => {
          const passedMs = () => now() - T0;
          /** A counter that grows by ten a second, read as the real readers do: by the read before. */
          const rateReader = () => {
            let last: { value: number; atMs: number } | null = null;
            return (): number | null => {
              const read = { value: passedMs() / 100 + jump, atMs: now() };
              const rate = last && ((read.value - last.value) * 1000) / (read.atMs - last.atMs);
              last = read;
              return rate;
            };
          };
          return {
            createReadHost: () =>
              createHostReader({
                // A quarter of the time is busy.
                cpus: () => [{ times: { user: passedMs() + jump, idle: 3 * passedMs() } }],
                meminfo: () => "MemAvailable: 33554432 kB\n",
                totalmem: () => 64 * GIB,
                freemem: () => GIB,
                load1: () => 1,
                ledger,
              }),
            createFlows: () => {
              const rate = rateReader();
              return () => {
                const each = rate();
                return { diskReadBytesPerS: each, diskWrittenBytesPerS: each, netReceivedBytesPerS: each, netSentBytesPerS: each };
              };
            },
            createGroups: () => {
              const rate = rateReader();
              return async (atMs) => groupsOf(atMs, rate());
            },
            createHealth: () => {
              const rate = rateReader();
              return {
                read: async () => {
                  const some = rate();
                  return healthOf(now(), { pressure: { cpu: { some }, memory: { some, full: some }, io: { some, full: some } } });
                },
              };
            },
          };
        },
      });
      const rates = () => {
        const { host, groups, health } = h.summary();
        return {
          cpu: host.cpuPercent,
          flows: [host.diskReadBytesPerS, host.diskWrittenBytesPerS, host.netReceivedBytesPerS, host.netSentBytesPerS],
          groups: groups?.list[0]?.processorsBusy,
          pressure: health?.pressure?.cpu.some,
        };
      };
      const NONE = { cpu: null, flows: Array(4).fill(null), groups: null, pressure: null };
      const ALL = { cpu: 25, flows: Array(4).fill(10), groups: 10, pressure: 10 };
      await h.monitor.start();
      await turn();
      expect(rates()).toEqual(NONE);
      await h.pass(MINUTE);
      expect(rates()).toEqual(ALL);

      h.file.now = "there";
      await h.pass(INTERVAL);
      jump = 1_000_000;
      await h.pass((intervals - 1) * INTERVAL);
      h.file.now = "gone";
      await h.pass(INTERVAL);
      expect([intervals, h.summary().quiet]).toEqual([intervals, false]);
      await h.pass(INTERVAL);
      expect([intervals, rates()]).toEqual([intervals, NONE]);
      await h.pass(INTERVAL);
      expect([intervals, rates()]).toEqual([intervals, { ...ALL, groups: null, pressure: null }]);
      // The groups come with every third sample, the health with every sixth.
      await h.pass(2 * INTERVAL);
      expect([intervals, rates()]).toEqual([intervals, { ...ALL, pressure: null }]);
      await h.pass(3 * INTERVAL);
      expect([intervals, rates()]).toEqual([intervals, ALL]);
      await h.monitor.stop();
    }
  });

  test("from the look that sees the file no figure of the server is told as of now, and with the first sample after it all are back", async () => {
    const told = (h: ReturnType<typeof watched>) => {
      const { host, volumes, groups, health } = h.summary();
      return { host, volumes, groups, health };
    };
    const NOTHING = { host: NO_HOST, volumes: null, groups: null, health: null };
    const isAll = (h: ReturnType<typeof watched>) => {
      const { host, volumes, groups, health } = told(h);
      return host.memoryUsedBytes !== null && volumes !== null && groups !== null && health !== null;
    };
    for (const answer of ["there", "denied"] as const) {
      const h = await started({ dir: ownDir() });
      await h.pass(INTERVAL);
      expect(isAll(h)).toBe(true);
      h.file.now = answer;
      await h.pass(INTERVAL);
      expect([answer, told(h)]).toEqual([answer, NOTHING]);
      h.file.now = "gone";
      await h.pass(INTERVAL);
      // The pause is over, and nothing was read yet.
      expect([h.summary().quiet, told(h)]).toEqual([false, NOTHING]);
      await h.pass(INTERVAL);
      expect(isAll(h)).toBe(true);

      // Not looked at yet, after another start of the same monitor.
      await h.monitor.stop();
      h.file.next = ["hangs"];
      const starting = h.monitor.start();
      expect(told(h)).toEqual(NOTHING);
      h.file.release();
      await starting;
      await turn();
      expect(isAll(h)).toBe(true);
      await h.monitor.stop();
    }
  });

  describe("what needs a look", () => {
    const seeds: Array<Pick<HostConcern, "kind" | "subject" | "figure">> = [
      { kind: "card-hot", subject: { card: 0 }, figure: 88 },
      { kind: "card-gone", subject: { card: 1 }, figure: null },
      { kind: "card-unheld", subject: { card: 2 }, figure: 200 },
      { kind: "reader-silent", subject: {}, figure: null },
      { kind: "memory-low", subject: {}, figure: 2 },
      { kind: "volume-full", subject: { volume: "/data" }, figure: 95 },
      { kind: "array-degraded", subject: { array: "md0" }, figure: 1 },
      { kind: "sensor-hot", subject: { sensor: { id: "cpu-0", name: "CPU 1" } }, figure: 97 },
      { kind: "memory-uncorrected", subject: {}, figure: 1 },
      { kind: "memory-corrected", subject: {}, figure: 2 },
      { kind: "memory-pressure", subject: {}, figure: 40 },
      {
        kind: "engine-waiting",
        subject: { engine: { holderId: "c:a", port: 8000, name: "vLLM", model: "example-org/example-model" } },
        figure: 3,
      },
    ];
    const kindsOf = (concerns: HostConcern[] | undefined) => concerns?.map(({ kind }) => kind).sort();

    test("every kind that is open stays open through a pause and a restart in it, and has ended unseen with the first good reading", async () => {
      withStore(stateDir, (store) => {
        const concerns = seeds.map((seed): HostConcern => ({
          ...seed,
          ...{ id: `example-${seed.kind}`, beganAtS: S0 - 600, endedAtS: null, endedUnseen: false },
        }));
        store.saveEvents({ concerns, happenings: [] });
        const facts = { name: "Example GPU 48GB", memoryTotalBytes: 48 * GIB, powerLimitW: 300, seenAtMs: T0 - 600_000 };
        const cards = [0, 1, 2].map((index) => ({ index, ...facts, missing: index === 1 }));
        store.writeState("cards", JSON.stringify({ source: "nvidia-smi", cards }));
      });
      const all = seeds.map(({ kind }) => kind).sort();
      let h = watched({ first: "hangs" });
      const starting = h.monitor.start();
      // Told also before the first look.
      expect(kindsOf(h.summary().watch?.concerns)).toEqual(all);
      h.file.now = "there";
      h.file.release();
      await starting;
      for (const ms of [INTERVAL, 60 * MINUTE]) {
        await h.pass(ms);
        expect([ms, kindsOf(h.summary().watch?.concerns)]).toEqual([ms, all]);
      }
      await h.monitor.stop();
      const againMs = 60 * MINUTE + 2 * INTERVAL;
      h = await started({ first: "there", atMs: againMs });
      await h.pass(INTERVAL);
      expect(kindsOf(h.summary().watch?.concerns)).toEqual(all);
      const { concerns } = h.monitor.events(3 * 3_600);
      expect(concerns).toHaveLength(seeds.length);
      expect(concerns.filter(({ endedAtS }) => endedAtS !== null)).toEqual([]);
      expect(h.monitor.reads().reads.filter(({ failures }) => failures > 0)).toEqual([]);

      h.file.now = "gone";
      await h.pass(INTERVAL);
      await h.pass(INTERVAL, (atMs) => {
        h.cards.deliver([card(0), card(1), card(2, { utilPercent: 20 })], atMs);
        h.cards.deliverHolders({ atMs, list: [] });
      });
      const ended = h.monitor.events(3 * 3_600).concerns;
      expect(kindsOf(ended)).toEqual(all);
      for (const { kind, endedAtS, endedUnseen } of ended) {
        expect([kind, endedAtS, endedUnseen]).toEqual([kind, S0 + (againMs + 3 * INTERVAL) / 1000, true]);
      }
      expect(h.failures).toEqual([]);
      await h.monitor.stop();
    }, 60_000);

    test("readings from before and after a pause of one interval are not in a row, and what began ends unseen after the next one", async () => {
      let isLow = true;
      const h = await started({
        over: () => ({ readHost: () => ({ ...HOST, memoryUsedBytes: (isLow ? 63 : 8) * GIB }) }),
      });
      const deliver = (atMs: number) => {
        if (h.cardsRun()) h.cards.deliver([card(0, isLow ? { tempC: 88, tempMarginC: 2 } : {})], atMs);
      };
      const kinds = () => kindsOf(h.summary().watch?.concerns);
      deliver(T0);
      h.file.now = "there";
      await h.pass(INTERVAL, deliver);
      h.file.now = "gone";
      await h.pass(INTERVAL, deliver);
      // Two of the three that each of them needs were before the pause.
      const after: unknown[] = [];
      for (let i = 0; i < 3; i++) {
        await h.pass(INTERVAL, deliver);
        after.push(kinds());
      }
      expect(after).toEqual([undefined, undefined, ["card-hot", "memory-low"]]);

      h.file.now = "there";
      await h.pass(INTERVAL, deliver);
      isLow = false;
      h.file.now = "gone";
      await h.pass(INTERVAL, deliver);
      expect(kinds()).toEqual(["card-hot", "memory-low"]);
      await h.pass(INTERVAL, deliver);
      expect(h.monitor.events(3_600).concerns.map(({ endedAtS, endedUnseen }) => [endedAtS, endedUnseen])).toEqual([
        [S0 + 40, true],
        [S0 + 40, true],
      ]);
      await h.monitor.stop();
    });

    test("without any it is not known in a pause that nothing needs a look, and for a while after it", async () => {
      const h = await started();
      const deliver = (atMs: number) => {
        if (h.cardsRun()) h.cards.deliver([card(0)], atMs);
      };
      await h.pass(3 * INTERVAL, deliver);
      expect(h.summary().watch?.concerns).toEqual([]);
      h.file.now = "there";
      await h.pass(INTERVAL, deliver);
      expect(h.summary().watch).toBeNull();
      await h.pass(60 * MINUTE, deliver);
      expect(h.summary().watch).toBeNull();
      expect(h.monitor.events(2 * 3_600).concerns).toEqual([]);
      h.file.now = "gone";
      await h.pass(INTERVAL, deliver);
      const after: unknown[] = [];
      for (let i = 0; i < 3; i++) {
        await h.pass(INTERVAL, deliver);
        after.push(h.summary().watch?.concerns);
      }
      expect(after).toEqual([undefined, undefined, []]);
      await h.monitor.stop();
    }, 60_000);
  });

  test("after a stop during the first look, in a pause or between the two looks at its end nothing is read and no timer is left", async () => {
    /** Nothing of this monitor goes on, and the next start has the pause. */
    const isOver = async (h: ReturnType<typeof watched>, why: HostHoldReason) => {
      const before = { ...h.calls };
      const recorded = h.recorded.length;
      const starts = h.cards.calls.filter((call) => call === "start").length;
      expect(h.clock.timers.size).toBe(0);
      await h.pass(MINUTE);
      expect([h.calls, h.recorded.length]).toEqual([before, recorded]);
      expect(h.cards.calls.filter((call) => call === "start")).toHaveLength(starts);
      expect(h.hold.why()).toBe(why);
      expect([h.notes.includes(GOES_ON), h.failures]).toEqual([false, []]);
    };
    const looking = watched({ first: "hangs", dir: ownDir() });
    const starting = looking.monitor.start();
    const stopping = looking.monitor.stop();
    looking.file.now = "gone";
    looking.file.release();
    await Promise.all([starting, stopping]);
    await turn();
    expect([looking.calls, looking.cards.calls]).toEqual([NO_CALLS, []]);
    await isOver(looking, "first-look");

    for (const next of [[], ["gone", "hangs"]] as Answer[][]) {
      const dir = ownDir();
      const h = await started({ dir });
      h.file.now = "there";
      await h.pass(INTERVAL);
      h.file.next = [...next];
      await h.pass(INTERVAL);
      await h.monitor.stop();
      expect(existsSync(join(dir, HOST_READER_STATE_FILE))).toBe(false);
      h.file.now = "gone";
      h.file.release();
      await turn();
      await isOver(h, "host");
      const again = await started({ dir, first: "there", atMs: MINUTE });
      expect(again.monitor.reads().pauses).toMatchObject([{ askedMs: T0 + INTERVAL, endedMs: null }]);
      await again.monitor.stop();
    }
  });

  describe("the services that the host defines", () => {
    const KINDS = ["services", "service-actions"] as const;
    /** What the summary says of the example, in which one of the five should run and does not. */
    const AT_REST = { state: "ok" as const, defined: 5, ready: 1, needLook: 1 };
    const NOT_KNOWN = { state: "paused" as const, atMs: null, defined: null, ready: null, needLook: null };

    function withServices(opts: Omit<NonNullable<Parameters<typeof watched>[0]>, "over"> = {}) {
      let its!: ReturnType<typeof exampleServices>;
      const h = watched({
        ...opts,
        over: ({ now }) => {
          its = exampleServices(now);
          return { services: its.part };
        },
      });
      return { ...h, its };
    }
    async function startedWith(opts: Parameters<typeof withServices>[0] = {}) {
      const h = withServices(opts);
      await h.monitor.start();
      await turn();
      return h;
    }

    test("both kinds are ended by the file; the switch ends only what somebody asks for", async () => {
      const elsewhere: readonly HostReadKind[] = [...HOST_HELD_KINDS, ...HOST_PAUSE_GOES_ON];
      for (const kind of KINDS) {
        expect([kind, ENDED_BY_FILE.includes(kind), elsewhere.includes(kind)]).toEqual([kind, true, false]);
      }
      const h = await startedWith();
      const states = () => KINDS.map((kind) => [h.one(kind).state, h.one(kind).pausedBy]);
      expect(h.one("services")).toMatchObject({ of: "helper", everyMs: 15_000, limitMs: 5_000, lastAtMs: T0, times: 1, open: 0, files: null });
      expect(h.one("service-actions")).toMatchObject({ of: "helper", everyMs: null, limitMs: 15_000, lastAtMs: null, times: 0, open: 0, files: null });
      expect(states()).toEqual([["reading", []], ["reading", []]]);
      await h.monitor.setQuiet(true);
      expect(states()).toEqual([["reading", []], ["paused", ["switch"]]]);
      // The lists go on, as they ask no card.
      await h.pass(MINUTE);
      expect([h.one("services").times, h.its.helper.requests()]).toEqual([5, 5]);
      expect(h.summary().services).toEqual({ ...AT_REST, atMs: T0 + MINUTE });
      await h.monitor.setQuiet(false);
      h.file.now = "there";
      await h.pass(INTERVAL);
      expect(states()).toEqual([["paused", ["file"]], ["paused", ["file"]]]);
      await h.monitor.stop();
    });

    test("their pace follows the interval, as that of the groups", () => {
      for (const [intervalMs, everyMs] of [[1_000, 15_000], [5_000, 15_000], [60_000, 180_000]] as const) {
        const { monitor } = setup({ intervalMs, services: exampleServices(() => T0).part });
        const paces = Object.fromEntries(monitor.reads().reads.map((read) => [read.kind, read.everyMs]));
        expect([intervalMs, paces.services, paces.groups, paces["service-actions"]]).toEqual([intervalMs, everyMs, everyMs, null]);
      }
    });

    test("a look that somebody asked for keeps both pauses from being in force until it came back, a list only the file's", async () => {
      for (const by of ["switch", "file"] as const) {
        for (const kind of KINDS) {
          const h = await startedWith({ dir: ownDir() });
          const gate = Promise.withResolvers<void>();
          h.its.holdBack(gate.promise);
          // The third sample after the first asks for the list.
          await h.pass(kind === "services" ? 3 * INTERVAL : INTERVAL);
          const looking = kind === "services" ? null : h.monitor.services()!.preview("embed-small", PERSON);
          expect(h.one(kind)).toMatchObject({ open: 1 });
          if (by === "switch") {
            await h.monitor.setQuiet(true);
          } else {
            h.file.now = "there";
            await h.pass(INTERVAL);
          }
          const holdsUp = by === "file" || kind === "service-actions";
          expect([by, kind, h.monitor.reads().paused.stillOpen, h.summary().quietState]).toEqual([
            by,
            kind,
            holdsUp ? [kind] : [],
            holdsUp ? "stopping" : "on",
          ]);
          // For a preview the host may look at the cards.
          expect([by, kind, h.summary().paused.cardsStopped]).toEqual([by, kind, kind === "services"]);
          gate.resolve();
          await looking;
          await turn();
          expect([by, kind, h.monitor.reads().paused.stillOpen, h.summary().quietState]).toEqual([by, kind, [], "on"]);
          expect(h.summary().paused.cardsStopped).toBe(true);
          // What came late tells nothing in a pause by the file.
          expect(h.summary().services!.state).toBe(by === "file" ? "paused" : "ok");
          await h.monitor.stop();
        }
      }
    });

    test("in an hour of a pause by the file the helper is asked nothing, and what was known of it is gone", async () => {
      const h = await startedWith();
      expect(h.summary().services).toEqual({ ...AT_REST, atMs: T0 });
      h.file.now = "there";
      await h.pass(INTERVAL);
      const asked = h.its.helper.requests();
      const nothing = async () => {
        const services = h.monitor.services()!;
        expect(h.summary().services).toEqual(NOT_KNOWN);
        expect(services.answer(h.clock.deps.now(), PERSON)).toMatchObject({ state: "paused", list: null });
        expect(await services.preview("embed-small", PERSON)).toMatchObject({ status: 409, body: { reason: "paused_by_host" } });
      };
      await nothing();
      await h.pass(60 * MINUTE);
      await nothing();
      expect([h.its.helper.requests(), h.one("services").times, h.one("service-actions").times]).toEqual([asked, asked, 0]);

      h.file.now = "gone";
      await h.pass(INTERVAL);
      // The pause is over, and nothing was asked yet.
      expect([h.summary().quiet, h.summary().services!.state, h.its.helper.requests()]).toEqual([false, "not-asked-yet", asked]);
      await h.pass(INTERVAL);
      expect(h.its.helper.requests()).toBe(asked + 1);
      expect(h.summary().services).toEqual({ ...AT_REST, atMs: h.clock.deps.now() });
      await h.monitor.stop();
    }, 60_000);

    test("the cause of a pause is told, that of the file before that of the switch", async () => {
      const h = await started();
      expect(h.monitor.pauseCause()).toBeNull();
      await h.monitor.setQuiet(true);
      expect(h.monitor.pauseCause()).toBe("switch");
      h.file.now = "there";
      await h.pass(INTERVAL);
      expect(h.monitor.pauseCause()).toBe("file");
      h.file.now = "gone";
      await h.pass(INTERVAL);
      expect(h.monitor.pauseCause()).toBe("switch");
      await h.monitor.setQuiet(false);
      expect(h.monitor.pauseCause()).toBeNull();
      await h.monitor.stop();

      const unchecked = await started({ first: "denied", dir: ownDir() });
      expect(unchecked.monitor.pauseCause()).toBe("unchecked");
      await unchecked.monitor.stop();

      const looking = watched({ first: "hangs", dir: ownDir() });
      const starting = looking.monitor.start();
      expect(looking.monitor.pauseCause()).toBe("first-look");
      looking.file.now = "gone";
      looking.file.release();
      await starting;
      expect(looking.monitor.pauseCause()).toBeNull();
      await looking.monitor.stop();
    });

    test("it is the file from the turn in which a look saw it, before anything is dropped, and no sample's turn comes after that", async () => {
      const turns: ["sample" | "drop", HostServicesPause][] = [];
      const h = watched({
        over: ({ now }) => {
          const { part } = exampleServices(now);
          return {
            services: {
              create: (ports) => {
                const services = part.create(ports);
                return {
                  ...services,
                  sample: (atMs) => {
                    turns.push(["sample", ports.pauseCause()]);
                    services.sample(atMs);
                  },
                  drop: () => {
                    turns.push(["drop", ports.pauseCause()]);
                    services.drop();
                  },
                };
              },
            },
          };
        },
      });
      await h.monitor.start();
      await turn();
      expect(turns).toEqual([["drop", "first-look"], ["sample", null]]);
      turns.length = 0;
      h.file.now = "there";
      await h.pass(MINUTE);
      // The sample of the same moment as the look came before it.
      expect(turns).toEqual([["sample", null], ["drop", "file"]]);
      await h.monitor.stop();
    });

    test("without the part the answers are as before there was one, and with it the summary has one field more", async () => {
      const [without, h] = [await started({ dir: ownDir() }), await startedWith({ dir: ownDir() })];
      expect(without.monitor.services()).toBeNull();
      const { services, ...rest } = h.summary();
      expect(services).toEqual({ ...AT_REST, atMs: T0 });
      expect(without.summary()).toEqual(rest);
      expect(without.summary()).not.toHaveProperty("services");
      const kindsOf = ({ reads }: { reads: { kind: HostReadKind }[] }) => reads.map(({ kind }) => kind);
      const others = HOST_READ_KINDS.filter((kind) => kind !== "services" && kind !== "service-actions");
      for (const { monitor, pass } of [without, h]) {
        await pass(MINUTE);
        const expected = monitor === h.monitor ? [...HOST_READ_KINDS] : others;
        expect([kindsOf(monitor.reads()), kindsOf(monitor.readsWindow(S0, S0 + 60)!)]).toEqual([expected, expected]);
        await monitor.stop();
      }

      // Off, the monitor does not even make it.
      const off = setup({
        mode: "off",
        services: {
          create: () => {
            throw new Error("made for nobody");
          },
        },
      });
      expect([off.monitor.services(), off.monitor.pauseCause()]).toEqual([null, null]);
      expect(off.monitor.summary({ mayQuiet: true })).toEqual({ enabled: false });
    });

    test("what was counted while the part was on is told after it was switched off", async () => {
      const h = await startedWith();
      await h.pass(MINUTE);
      await h.monitor.stop();
      const later = await started({ atMs: 2 * MINUTE });
      const { reads } = later.monitor.readsWindow(S0, S0 + 60)!;
      expect(reads.find(({ kind }) => kind === "services")).toMatchObject({ of: "helper", times: 4, failures: 0 });
      // Of what was never asked nothing is told.
      expect(reads.some(({ kind }) => kind === "service-actions")).toBe(false);
      expect(later.monitor.reads().reads.some(({ of }) => of === "helper")).toBe(false);
      await later.monitor.stop();
    });

    test("a service that should run and does not needs a look, also through a pause, until the part is switched off", async () => {
      const h = await startedWith();
      const down = () => h.summary().watch!.concerns.filter(({ kind }) => kind === "service-down");
      await h.pass(3 * INTERVAL);
      const concerns = down();
      expect(concerns).toMatchObject([
        { subject: { service: { name: "rerank-small", part: "instance", reason: "host-restarted" } }, beganAtS: S0, endedAtS: null },
      ]);
      h.file.now = "there";
      await h.pass(MINUTE);
      expect(down()).toEqual(concerns);
      h.file.now = "gone";
      await h.pass(MINUTE);
      expect(down()).toEqual(concerns);
      await h.monitor.stop();

      const without = await started({ atMs: 5 * MINUTE });
      const told = without.monitor.events(3_600).concerns.filter(({ kind }) => kind === "service-down");
      expect(told).toEqual([{ ...concerns[0]!, endedAtS: S0 + 300, endedUnseen: true }]);
      await without.monitor.stop();
    });

    test("the example has the cards that only services hold where they are given, and no other card without them", async () => {
      for (const hasCards of [true, false]) {
        const clock = fakeClock();
        const { part } = exampleServices(clock.deps.now);
        const h = setup({
          ...clock.deps,
          mode: "synthetic",
          gpuProvider: undefined,
          stateDir: ownDir(),
          services: hasCards ? part : { create: part.create },
        });
        await h.monitor.start();
        clock.advance(MINUTE);
        await turn();
        const { gpus, holders } = h.summary();
        expect([hasCards, gpus.map(({ index }) => index)]).toEqual([hasCards, hasCards ? [0, 1, 2, 3, 4, 5] : [0, 1, 2, 3]]);
        const models = holders!.list.filter(({ cards }) => cards.some(({ index }) => index > 3)).map(({ model }) => model);
        expect(models).toEqual(hasCards ? ["example-org/example-model-70b"] : []);
        await h.monitor.stop();
      }
    });

    test("a stop waits for what the helper is still asked, and counts it before the history is closed", async () => {
      const h = await startedWith();
      const gate = Promise.withResolvers<void>();
      h.its.holdBack(gate.promise);
      const looking = h.monitor.services()!.preview("embed-small", PERSON);
      let isOver = false;
      const stopping = h.monitor.stop().then(() => {
        isOver = true;
      });
      await turn();
      expect([isOver, h.cards.calls]).toEqual([false, ["start", "stop"]]);
      gate.resolve();
      await stopping;
      expect((await looking).status).toBe(200);
      expect(h.failures).toEqual([]);
      const store = createHostMonitorStore({ dir: stateDir, intervalMs: INTERVAL, now: () => T0 + 2 * MINUTE });
      store.record(T0 + 2 * MINUTE, {}, []);
      const { sums } = store.readsBetween(S0, S0 + 60);
      store.close();
      expect(["reads.services", "reads.service-actions"].map((key) => sums.get(key)?.count)).toEqual([1, 1]);
    });
  });

  describe("the energy", () => {
    const HOUR_S = 3_600;
    const PAUSE_S = 180;

    test("by its rule: the mean stands for all that could be read, never for the time of the pause", () => {
      const over = (coveredS: number, pauseS: number) => {
        const figuresIn = (keys: string[]) => new Map(keys.map((key) => [key, { avg: 100, max: 120, coveredS }]));
        const heldS = pauseS === 0 ? undefined : () => pauseS;
        const usage = hostRunUsage({ figuresIn }, [0], S0, S0 + HOUR_S, null, heldS);
        const { all, stretches } = hostEnergy({ figuresIn }, [S0, S0 + HOUR_S], [0], S0 + HOUR_S, S0 + HOUR_S, heldS);
        expect(usage).toMatchObject({ lengthS: HOUR_S, coveredS });
        expect(all).toEqual({ ...stretches[0]!.all, lengthS: HOUR_S });
        expect(usage.energyWh).toBe(all.energyWh);
        return [all.energyWh, all.coveredS, all.whole];
      };
      // The same time read: as today without a pause by the file, and with one only what lies outside it.
      expect(over(3_420, 0)).toEqual([100, 3_420, true]);
      expect(over(3_420, PAUSE_S)).toEqual([95, 3_420, false]);
      // Nine tenths of what could be read are asked for, and not of the whole length.
      expect(over(3_078, PAUSE_S)).toEqual([95, 3_078, false]);
      expect(over(3_077, PAUSE_S)).toEqual([85.47, 3_077, false]);
      // A stretch that lies wholly in the pause has no energy to tell, whatever a row of a minute lends it: never 0.
      const lent = (keys: string[]) => new Map(keys.map((key) => [key, { avg: 100, max: 120, coveredS: 5 }]));
      const inPause = hostEnergy({ figuresIn: lent }, [S0, S0 + HOUR_S], [0], S0 + HOUR_S, S0 + HOUR_S, () => HOUR_S);
      expect(inPause.all).toEqual({ energyWh: null, coveredS: 0, lengthS: HOUR_S, whole: false });
      expect(inPause.stretches[0]!.all).toEqual({ energyWh: null, coveredS: 0, whole: false });
    });

    test("of a run nothing is known for a time that lies in the pause, and no more is covered than could be read", () => {
      // What a row of a minute lends each series, the engine's too.
      const lent = (keys: string[]) => new Map(keys.map((key) => [key, { avg: 100, max: 120, coveredS: 5 }]));
      const usage = (heldS: number) => hostRunUsage({ figuresIn: lent }, [0], S0, S0 + 10, 8000, () => heldS);
      const nothing = { utilPercent: null, powerW: null, energyWh: null, hottestC: null, coveredS: 0, lengthS: 10, tokensOutPerS: null };
      expect(usage(10)).toEqual(nothing);
      // Less than a second is left.
      expect(usage(9.5)).toEqual(nothing);
      const known = { utilPercent: 100, powerW: 100, hottestC: 120, lengthS: 10, tokensOutPerS: 100 };
      expect(usage(8)).toEqual({ ...known, energyWh: 0.06, coveredS: 2 });
      expect(usage(4)).toEqual({ ...known, energyWh: 0.14, coveredS: 5 });
      expect(usage(0)).toEqual({ ...known, energyWh: 0.14, coveredS: 5 });
    });

    test("the sum of a range has nothing that a row of a minute lends a stretch in the pause", () => {
      /** Two stretches of ten seconds: what is lent to the first, of which so much lies in the pause, and what was read of the second. */
      const over = (firstHeldS: number, second: { avg: number; max: number; coveredS: number } | null): unknown[] => {
        const figuresIn = (keys: string[], fromS: number) => {
          const line = fromS === S0 ? { avg: 360, max: 360, coveredS: 5 } : second;
          return new Map(line === null ? [] : keys.map((key) => [key, line]));
        };
        const heldS = (fromS: number) => (fromS === S0 ? firstHeldS : 0);
        const { stretches, all, cards } = hostEnergy({ figuresIn }, [S0, S0 + 10, S0 + 20], [0], S0 + 20, S0 + 20, heldS);
        expect(cards).toEqual([{ index: 0, ...all }]);
        return [...stretches.map((stretch) => stretch.all), all];
      };
      const nothing = { energyWh: null, coveredS: 0, whole: false };
      expect(over(10, null)).toEqual([nothing, nothing, { ...nothing, lengthS: 20 }]);
      const read = { energyWh: 0.28, coveredS: 10, whole: true };
      const second = { avg: 100, max: 100, coveredS: 10 };
      expect(over(10, second)).toEqual([nothing, read, { ...read, whole: false, lengthS: 20 }]);
      // Of the first two seconds could be read, and no more of what is lent counts.
      expect(over(8, second)).toEqual([
        { energyWh: 0.2, coveredS: 2, whole: false },
        read,
        { energyWh: 0.48, coveredS: 12, lengthS: 20, whole: false },
      ]);
    });

    test("a pause by the file is left out also when 200 pauses came after it and the page is not told of it any more", async () => {
      const h = await started();
      const deliver = (atMs: number) => {
        if (h.cardsRun()) h.cards.deliver([card(0)], atMs);
      };
      deliver(T0);
      await h.pass(30 * MINUTE - INTERVAL, deliver);
      h.file.now = "there";
      await h.pass(PAUSE_S * 1_000, deliver);
      h.file.now = "gone";
      await h.pass(HOUR_S * 1_000 - 30 * MINUTE - PAUSE_S * 1_000 + INTERVAL, deliver);
      const energyOf = (monitor: typeof h.monitor) => monitor.energy([S0, S0 + HOUR_S], []).all;
      const expected = { energyWh: 95, coveredS: 3_420, lengthS: HOUR_S, whole: false };
      expect(energyOf(h.monitor)).toEqual(expected);
      const isListed = (monitor: typeof h.monitor) => monitor.readsWindow(S0, S0 + HOUR_S)!.pauses.some(({ by }) => by === "file");
      expect(isListed(h.monitor)).toBe(true);
      for (let i = 0; i < MAX_PAUSES; i++) {
        await h.monitor.setQuiet(true);
        await h.monitor.setQuiet(false);
      }
      expect(isListed(h.monitor)).toBe(false);
      expect(energyOf(h.monitor)).toEqual(expected);
      await h.monitor.stop();
      const again = await started({ atMs: HOUR_S * 1_000 });
      expect([isListed(again.monitor), energyOf(again.monitor)]).toEqual([false, expected]);
      await again.monitor.stop();
    }, 60_000);

    test("of a run and of a range with a pause of a twentieth; the switch and a reader that was silent come out as before", async () => {
      const holder: HostHolder = {
        ...{ id: "c:a", kind: "container", container: "a", account: "root", own: false, startedAtS: S0 - 60 },
        ...{ engine: "vLLM", model: "example-org/example-model", program: "vllm", settings: [], enginePort: null, enginePage: true },
        cards: [{ index: 0, memoryUsedBytes: 10 * GIB, processes: 1 }],
      };
      for (const [cause, energyWh, secondWh, whole] of [
        ["file", 95, 45, false],
        ["switch", 100, 50, true],
        ["silent", 100, 50, true],
      ] as const) {
        const h = await started({ dir: ownDir() });
        let isSilent = false;
        const deliver = (atMs: number) => {
          if (isSilent || !h.cardsRun()) return;
          h.cards.deliver([card(0)], atMs);
          if ((atMs - T0) % 15_000 === 0) h.cards.deliverHolders({ atMs, list: [holder] });
        };
        deliver(T0);
        await h.pass(30 * MINUTE - INTERVAL, deliver);
        if (cause === "file") h.file.now = "there";
        await h.pass(INTERVAL, deliver);
        if (cause === "switch") await h.monitor.setQuiet(true);
        isSilent = cause === "silent";
        await h.pass(PAUSE_S * 1_000 - INTERVAL, deliver);
        if (cause === "file") h.file.now = "gone";
        await h.pass(INTERVAL, deliver);
        if (cause === "switch") await h.monitor.setQuiet(false);
        isSilent = false;
        await h.pass(HOUR_S * 1_000 - 30 * MINUTE - PAUSE_S * 1_000, deliver);

        const { stretches, all, cards } = h.monitor.energy([S0, S0 + 1_800, S0 + HOUR_S], [0]);
        expect([cause, stretches[0]!.all]).toEqual([cause, { energyWh: 50, coveredS: 1_800, whole: true }]);
        expect([cause, stretches[1]!.all]).toEqual([cause, { energyWh: secondWh, coveredS: 1_620, whole }]);
        const total = { energyWh, coveredS: 3_420, lengthS: HOUR_S, whole };
        expect([cause, all, cards]).toEqual([cause, total, [{ index: 0, ...total }]]);
        const [run] = h.monitor.runs(HOUR_S).runs;
        expect([cause, run!.usage]).toMatchObject([cause, { powerW: 100, energyWh, coveredS: 3_420, lengthS: HOUR_S }]);
        await h.monitor.stop();
      }
    }, 60_000);
  });
});

test("a request for the counts has no times at all, or both of a span of up to 30 days", () => {
  const FROM_S = T0 / 1000;
  const span = (fromS: number, toS: number) => ({ ok: true as const, span: { fromS, toS } });
  expect(parseHostReadsQuery(undefined, undefined)).toEqual({ ok: true, span: null });
  for (const [fromS, toS] of [[FROM_S, FROM_S + 2_592_000], [FROM_S, FROM_S + 1], [FROM_S, FROM_S], [0, 60]] as const) {
    expect(parseHostReadsQuery(String(fromS), String(toS))).toEqual(span(fromS, toS));
  }
  for (const [fromS, toS] of [
    [`${FROM_S}`, undefined], [undefined, `${FROM_S}`], ["", ""], [`${FROM_S}`, ""], [`${FROM_S}`, `${FROM_S - 1}`],
    [`${FROM_S}`, `${FROM_S + 2_592_001}`], ["-60", "60"], ["0", "1e3"], ["0.5", "60"], [" 0", "60"], ["0", "60\n"], ["now", "later"],
    ["10000000000", "10000003600"],
  ] as const) {
    expect([fromS, toS, parseHostReadsQuery(fromS, toS)]).toEqual([fromS, toS, { ok: false, error: "invalid_span" }]);
  }
});

describe("who has reserved the cards", () => {
  const MINUTE = 60_000;
  const PATH = "/run/example/slot";
  const turn = () => new Promise((resolve) => setTimeout(resolve, 0));
  const free = (atMs: number): HostSlotSeen => ({ slot: { taken: false, readAtMs: atMs }, code: null });
  const never = () => {
    throw new Error("not to be read");
  };
  /** The read as a stand-in: when it was asked, after T0, and for which path. */
  function standIn(answer: (atMs: number) => HostSlotSeen | Promise<HostSlotSeen> = free) {
    const calls = { paths: [] as string[], askedAt: [] as number[] };
    const createSlotRead: typeof createSlotFileRead = ({ path }) => {
      calls.paths.push(path);
      return async (atMs) => {
        calls.askedAt.push(atMs - T0);
        return answer(atMs);
      };
    };
    return { calls, createSlotRead };
  }
  async function pass(h: ReturnType<typeof setup>, ms: number, step = INTERVAL) {
    for (let left = ms; left > 0; left -= step) {
      h.clock.advance(Math.min(left, step));
      await turn();
    }
  }
  const kindOf = (h: ReturnType<typeof setup>) => h.monitor.reads().reads.find(({ kind }) => kind === "slot")!;

  test("without a file nothing is read, the answer has no such field and the kind is off", async () => {
    const h = setup({ createSlotRead: never });
    await h.monitor.start();
    await pass(h, MINUTE);
    expect(h.summary()).not.toHaveProperty("slot");
    expect(kindOf(h)).toMatchObject({ state: "off", times: 0, lastAtMs: null });
    await h.monitor.stop();
    // Neither is anything made for a monitor that is off.
    const off = setup({ mode: "off", slotFile: PATH, createSlotRead: never });
    expect(off.monitor.summary({ mayQuiet: true })).toEqual({ enabled: false });
  });

  test("with the sampler, every 15 seconds and with every sample at most", async () => {
    for (const [intervalMs, everyMs] of [[1_000, 15_000], [4_000, 16_000], [5_000, 15_000], [7_000, 21_000], [60_000, 60_000]] as const) {
      const reader = standIn();
      const h = setup({ intervalMs, stateDir: join(stateDir, String(intervalMs)), slotFile: PATH, createSlotRead: reader.createSlotRead });
      await h.monitor.start();
      await pass(h, 3 * everyMs, intervalMs);
      expect([intervalMs, reader.calls]).toEqual([intervalMs, { paths: [PATH], askedAt: [0, everyMs, 2 * everyMs, 3 * everyMs] }]);
      expect(kindOf(h)).toMatchObject({ of: "files", state: "reading", everyMs, limitMs: 2_000 });
      await h.monitor.stop();
      expect(h.clock.timers.size).toBe(0);
    }
  });

  test("told as soon as it was read, until it is older than three intervals; not from the future", async () => {
    let answers = true;
    let backMs = 0;
    const reader = standIn((atMs) => (answers ? free(atMs) : new Promise<HostSlotSeen>(() => {})));
    const h: ReturnType<typeof setup> = setup({
      slotFile: PATH,
      createSlotRead: reader.createSlotRead,
      now: () => h.clock.deps.now() - backMs,
    });
    const starting = h.monitor.start();
    expect(h.summary().slot).toBeNull();
    await starting;
    await turn();
    expect(h.summary().slot).toEqual({ taken: false, readAtMs: T0 });
    backMs = 1;
    expect(h.summary().slot).toBeNull();
    backMs = 0;
    answers = false;
    await pass(h, 45_000);
    expect(h.summary().slot).toEqual({ taken: false, readAtMs: T0 });
    h.clock.advance(1);
    expect(h.summary().slot).toBeNull();
    await h.monitor.stop();
  });

  test("a read without a clear answer takes away what was known, and the log has its code once for each change", async () => {
    const unknown = (code: string | null): HostSlotSeen => ({ slot: null, code });
    const answers = [free(T0), unknown("EACCES"), unknown("EACCES"), unknown("EIO"), free(T0 + 60_000), unknown("EIO"), unknown(null)];
    const reader = standIn(() => answers.shift()!);
    const h = setup({ slotFile: PATH, createSlotRead: reader.createSlotRead });
    await h.monitor.start();
    await turn();
    const told = [h.summary().slot];
    while (answers.length > 0) {
      await pass(h, 15_000);
      told.push(h.summary().slot);
    }
    expect(told.map((slot) => slot?.readAtMs ?? null)).toEqual([T0, null, null, null, T0 + 60_000, null, null]);
    expect(h.failures).toEqual([
      "host-monitor: the slot file could not be read (EACCES)",
      "host-monitor: the slot file could not be read (EIO)",
      "host-monitor: the slot file could not be read (EIO)",
      "host-monitor: the slot file could not be read",
    ]);
    await h.monitor.stop();
  });

  test("the quiet switch does not end it", async () => {
    const reader = standIn();
    const h = setup({ gpuProvider: fakeProvider().provider, slotFile: PATH, createSlotRead: reader.createSlotRead });
    await h.monitor.start();
    await h.monitor.setQuiet(true);
    await pass(h, 30_000);
    expect(reader.calls.askedAt).toEqual([0, 15_000, 30_000]);
    expect(h.summary()).toMatchObject({ quietState: "on", slot: { taken: false, readAtMs: T0 + 30_000 } });
    expect(kindOf(h)).toMatchObject({ state: "reading", pausedBy: [] });
    await h.monitor.stop();
  });

  test("what comes back after a stop is not told, also when it runs again, and the next start uses the same read", async () => {
    const late = Promise.withResolvers<HostSlotSeen>();
    let isFirst = true;
    const reader = standIn((atMs) => {
      if (!isFirst) return free(atMs);
      isFirst = false;
      return late.promise;
    });
    const h = setup({ slotFile: PATH, createSlotRead: reader.createSlotRead });
    await h.monitor.start();
    await h.monitor.stop();
    h.clock.advance(1_000);
    await h.monitor.start();
    await turn();
    late.resolve({ slot: null, code: "EIO" });
    await turn();
    expect(h.summary().slot).toEqual({ taken: false, readAtMs: T0 + 1_000 });
    await h.monitor.stop();
    expect(h.summary().slot).toBeNull();
    expect([reader.calls.paths, h.failures]).toEqual([[PATH], []]);
  });

  test("a real file from its first line to the answer; its path is in no answer and not in the log", async () => {
    const folder = join(stateDir, "slot-folder");
    const path = join(folder, "slot");
    mkdirSync(folder);
    writeFileSync(path, "who: lab\njob: Batch sizes\nuntil: 2030-01-31T18:00:00Z\ncards: 1 0\nnote: not told\n");
    const h = setup({ slotFile: path });
    /** Until the read that has begun came back. */
    const settled = async () => {
      for (let i = 0; i < 1_000 && kindOf(h).open > 0; i++) await Bun.sleep(1);
      await turn();
    };
    await h.monitor.start();
    await settled();
    const reserved = h.summary();
    expect(reserved.slot).toEqual({
      taken: true,
      who: "lab",
      job: "Batch sizes",
      sinceMs: null,
      untilMs: Date.UTC(2030, 0, 31, 18),
      cards: [0, 1],
      readAtMs: T0,
    });
    rmSync(path);
    h.clock.advance(15_000);
    await settled();
    expect(h.summary().slot).toEqual({ taken: false, readAtMs: T0 + 15_000 });
    rmSync(folder, { recursive: true });
    h.clock.advance(15_000);
    await settled();
    const unknown = h.summary();
    expect(unknown.slot).toBeNull();
    expect(kindOf(h)).toMatchObject({ state: "failing", times: 3, failures: 1, failingSinceMs: T0 + 30_000 });
    expect(h.failures).toEqual(["host-monitor: the slot file could not be read (ENOENT)"]);
    const told = JSON.stringify([reserved, unknown, h.monitor.reads(), h.failures]);
    expect([told.includes("slot-folder"), told.includes("not told")]).toEqual([false, false]);
    await h.monitor.stop();
  });

  test("the example has a reservation of its own, whatever the setting says, and no file is read for it", async () => {
    for (const slotFile of [null, PATH]) {
      const h = setup({ mode: "synthetic", gpuProvider: undefined, stateDir: join(stateDir, String(slotFile !== null)), slotFile, createSlotRead: never });
      await h.monitor.start();
      h.clock.advance(10 * MINUTE);
      expect(h.summary().slot).toEqual(syntheticSlot(T0 + 10 * MINUTE));
      expect(kindOf(h)).toMatchObject({ state: "reading", times: 41, failures: 0 });
      await h.monitor.stop();
    }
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
    expect(await h.monitor.setQuiet(true)).toMatchObject({ quiet: true, quietState: "failed" });
    await h.monitor.setQuiet(false);
    const stopping = h.monitor.stop();
    for (let i = 0; i < 40; i++) {
      await new Promise((resolve) => setTimeout(resolve, 0));
      h.clock.advance(100);
    }
    await stopping;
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

test("a span that cannot be read is no answer, and a range is still one without steps", async () => {
  const S0 = T0 / 1000;
  const h = setup({
    createStore: (opts) => ({
      ...createHostMonitorStore({ ...opts, dir: null }),
      span: () => {
        throw new Error("disk full");
      },
      query: () => {
        throw new Error("disk full");
      },
    }),
  });
  await h.monitor.start();
  const range = { t: [], stepS: 5, series: [{ key: "host.cpu", kind: "percent" as const, top: 100, limit: null, avg: [] }] };
  expect(h.monitor.historySpan(["host.cpu"], S0 - 600, S0 + 600)).toBeNull();
  expect(h.monitor.historySpan(["host.cpu"], S0 - 864_000, S0)).toBeNull();
  expect(h.failures).toContain("host-monitor: history could not be read");
  expect(h.monitor.history(["host.cpu"], 600)).toEqual(range);
  await h.monitor.stop();
});

test("without a history a span is no answer either; one in which nothing was recorded is", async () => {
  const S0 = T0 / 1000;
  const h = setup();
  const span = () => h.monitor.historySpan(["host.cpu"], S0 - 600, S0);
  expect(span()).toBeNull();
  await h.monitor.start();
  expect(span()).toMatchObject({ fromS: S0 - 600, toS: S0, stepS: 60, series: [{ figures: null }] });
  await h.monitor.stop();
  expect(span()).toBeNull();
  expect(h.monitor.history(["host.cpu"], 600)).toMatchObject({ t: [], series: [{ avg: [] }] });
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

describe("what is said when a request was not saved", () => {
  const text = (requested: boolean, quietState: QuietState) =>
    quietNotSavedText({
      requested,
      saved: false,
      quiet: quietState !== "off",
      quietState,
      quietSinceMs: null,
      refused: null,
      paused: pausedBySwitch(null),
    });

  test("the text follows the state as it is", () => {
    expect(text(true, "on")).toBe(
      "The pause is in force but could not be saved: it will not survive a restart.",
    );
    expect(text(true, "stopping")).toBe(
      "The pause was asked for and the reader is still stopping; the request could not be saved, so it will not survive a restart.",
    );
    expect(text(true, "failed")).toBe(
      "The reader could not be stopped, and the request could not be saved.",
    );
    expect(text(false, "off")).toBe(
      "The pause has ended but that could not be saved: after a restart the pause may be back.",
    );
  });

  test("a refused end of a pause says why, and by the host only where the file was seen", () => {
    const refused = (file: HostPaused["file"], fileSinceMs: number | null) =>
      quietRefusedText({ ...pausedBySwitch(null, true), fileSinceMs, file });
    expect(refused("present", T0)).toBe("Reading is paused by the host. It goes on when the pause file is gone.");
    expect(refused("unknown", T0)).toBe(
      "Reading is paused, as the pause file could not be checked. It goes on when a check says that the file is not there.",
    );
    expect(refused("unknown", null)).toBe(
      "Reading has not begun: DeckTerm is looking whether the pause file is there. Try again in a few seconds.",
    );
  });

  test("a refused end says that reading or the cards are paused only when they are, and that reading goes on only when the switch is off", () => {
    const SEEN = "The host has asked for a pause of reading, which is not in force yet.";
    const UNCHECKED = "A pause of reading is asked for, as the pause file could not be checked, and is not in force yet.";
    const open: Array<Pick<HostPaused, "stillOpen" | "cardsStopped">> = [
      // The reader has not ended or could not be stopped; one of its reads is open; another read is.
      { stillOpen: [], cardsStopped: false },
      { stillOpen: ["card-list"], cardsStopped: false },
      { stillOpen: ["volumes"], cardsStopped: true },
    ];
    for (const far of open) {
      const text = (file: HostPaused["file"], switchSinceMs: number | null) =>
        quietRefusedText({ ...pausedBySwitch(switchSinceMs), fileSinceMs: T0, file, ...far });
      // While the cards may still be read the switch pauses nothing yet: it is on, and no more.
      const byIt = far.cardsStopped ? "The switch pauses the cards too, and still does" : "The switch is on too, and stays on";
      expect(text("present", null)).toBe(`${SEEN} The pause ends when the pause file is gone.`);
      expect(text("present", T0)).toBe(`${SEEN} ${byIt} when the pause file is gone.`);
      expect(text("unknown", null)).toBe(`${UNCHECKED} The pause ends when a check says that the file is not there.`);
      expect(text("unknown", T0)).toBe(`${UNCHECKED} ${byIt} when a check says that the file is not there.`);
    }
    const inForce = (file: HostPaused["file"]) =>
      quietRefusedText({ ...pausedBySwitch(T0), fileSinceMs: T0, file });
    expect(inForce("present")).toBe(
      "Reading is paused by the host. The switch pauses the cards too, and still does when the pause file is gone.",
    );
    expect(inForce("unknown")).toBe(
      "Reading is paused, as the pause file could not be checked. The switch pauses the cards too, and still does when a check says that the file is not there.",
    );
  });

  test("a newer request for the other direction is not talked over", () => {
    expect(text(true, "off")).toBe(
      "The pause was asked for but could not be saved, and it is not in force now.",
    );
    for (const state of ["stopping", "on", "failed"] as const) {
      expect(text(false, state)).toBe(
        "The end of the pause could not be saved, and a pause is asked for again.",
      );
    }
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

  describe("a span", () => {
    const FROM_S = T0 / 1000;
    const parse = (fromS?: string | number, toS?: string | number, rangeS?: string, keys = "host.cpu") =>
      parseHostHistoryQuery(keys, rangeS, fromS?.toString(), toS?.toString());

    test("from a minute to 30 days, wherever it lies", () => {
      for (const [fromS, toS] of [
        [FROM_S, FROM_S + 60],
        [FROM_S, FROM_S + 2_592_000],
        [0, 60],
        [9_999_999_000, 9_999_999_999],
      ] as const) {
        expect(parse(fromS, toS)).toEqual({ ok: true, keys: ["host.cpu"], fromS, toS });
      }
      expect(parse(FROM_S, FROM_S + 60, undefined, "host.cpu,gpus.util,host.cpu")).toMatchObject({
        keys: ["host.cpu", "gpus.util"],
      });
    });

    test.each([
      ["no end", FROM_S, undefined],
      ["no beginning", undefined, FROM_S],
      ["an empty end", FROM_S, ""],
      ["an empty beginning", "", 60],
      ["an end at the beginning", FROM_S, FROM_S],
      ["an end before the beginning", FROM_S + 3_600, FROM_S],
      ["a second less than a minute", FROM_S, FROM_S + 59],
      ["a second more than 30 days", FROM_S, FROM_S + 2_592_001],
      ["eleven digits", "10000000000", "10000003600"],
      ["eleven digits with a zero in front", "01800000000", "1800003600"],
      ["a fraction", "0.5", 3_600],
      ["a sign", "-60", 60],
      ["a plus", "+60", 3_600],
      ["an exponent", 0, "1e3"],
      ["another base", 0, "0x100"],
      ["a space", " 0", 3_600],
      ["a line break", 0, "3600\n"],
      ["a word", "now", "later"],
    ])("%s is refused", (_, fromS, toS) => {
      expect(parse(fromS, toS)).toEqual({ ok: false, error: "invalid_span" });
    });

    test("not together with a range, whatever the range is", () => {
      for (const rangeS of ["3600", "", "1h"]) {
        for (const [fromS, toS] of [[FROM_S, FROM_S + 60], [FROM_S, undefined], [undefined, FROM_S]] as const) {
          expect(parse(fromS, toS, rangeS)).toEqual({ ok: false, error: "invalid_span" });
        }
      }
    });

    test("the keys are looked at first, by their own rule", () => {
      expect(parse(FROM_S, FROM_S + 60, undefined, "A")).toEqual({ ok: false, error: "invalid_keys" });
      expect(parse(FROM_S, undefined, undefined, "")).toEqual({ ok: false, error: "invalid_keys" });
    });
  });

  describe("an energy request", () => {
    const NOW_S = T0 / 1000;
    const DAY_S = 86_400;
    const parse = (edges: string | undefined, cards?: string) => parseHostEnergyQuery(edges, cards, NOW_S);

    test("two to 64 ascending edges, and no card or up to 32", () => {
      const from = NOW_S - 3_600;
      const every = (count: number) => Array.from({ length: count }, (_, i) => from + i);
      expect(parse(`${from},${NOW_S}`)).toEqual({ ok: true, edges: [from, NOW_S], cards: [] });
      expect(parse(`${from},${NOW_S}`, "")).toMatchObject({ ok: true, cards: [] });
      expect(parse(`${from},${NOW_S}`, "3,0,127")).toMatchObject({ ok: true, cards: [3, 0, 127] });
      expect(parse(every(64).join(","))).toEqual({ ok: true, edges: every(64), cards: [] });
      expect(parse(every(65).join(",")).ok).toBe(false);
      const cards = (count: number) => Array.from({ length: count }, (_, i) => i).join(",");
      expect(parse(`${from},${NOW_S}`, cards(32)).ok).toBe(true);
      expect(parse(`${from},${NOW_S}`, cards(33))).toEqual({ ok: false, error: "invalid_cards" });
    });

    test("at most 31 days and an hour, from no earlier than a day before the history begins", () => {
      const oldest = NOW_S - 31 * DAY_S;
      const longest = 31 * DAY_S + 3_600;
      expect(parse(`${oldest},${oldest + longest}`).ok).toBe(true);
      const refused = { ok: false as const, error: "invalid_edges" };
      expect(parse(`${oldest},${oldest + longest + 1}`)).toEqual(refused);
      expect(parse(`${oldest - 1},${NOW_S}`)).toEqual(refused);
    });

    test("anything else is refused", () => {
      const [a, b] = [NOW_S - 60, NOW_S];
      for (const edges of [
        undefined, "", ",", `${a}`, `${a},`, `${a},${a}`, `${b},${a}`, `${a},${b},${b}`, `${a}.5,${b}`,
        `-${a},${b}`, ` ${a},${b}`, `${a},1e10`, `0x1,${b}`, `${a},100000000000`, "0,1",
      ]) {
        expect([edges, parse(edges)]).toEqual([edges, { ok: false, error: "invalid_edges" }]);
      }
      for (const cards of [",", "0,", "0,0", "0,00", "-1", "1.5", "a", " 1", "1000", "gpu.0"]) {
        expect([cards, parse(`${a},${b}`, cards)]).toEqual([cards, { ok: false, error: "invalid_cards" }]);
      }
    });
  });

  test("the range alone follows the same rule", () => {
    expect(parseHostRangeS(undefined)).toBe(3600);
    expect(parseHostRangeS("60")).toBe(60);
    for (const range of ["", "59", "2592001", "1e3"]) expect(parseHostRangeS(range)).toBeNull();
    expect(parseHostRunRef("3F9a0c51d2e7")).toBe("3f9a0c51d2e7");
    for (const ref of [undefined, "", "3f9a0c51d2e", "3f9a0c51d2e70", "3f9a0c51d2eg", "3f9a0c51d2e7\n"]) expect(parseHostRunRef(ref)).toBeNull();
  });
});

test("what a series measures, its top and the line worth drawing", () => {
  const latest = { gpus: [card(0), card(1, { tempC: 60, tempMarginC: 25 })], host: { ...HOST, ...FLOWS } };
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
  // A total that misses a card would look like a true one, with a reading and without.
  const limitOfAll = (...powers: Array<[number | null, number | null]>) =>
    hostSeriesInfo("gpus.power", {
      gpus: powers.map(([powerW, powerLimitW], index) => card(index, { powerW, powerLimitW })),
      host: null,
    }).limit;
  expect(limitOfAll([200, 300], [200, null])).toBeNull();
  expect(limitOfAll([200, 300], [null, null])).toBe(300);
  expect(limitOfAll([200, 300], [null, 300])).toBe(300);
  expect(limitOfAll([null, 300], [null, 300])).toBe(600);
  expect(limitOfAll([null, 300], [null, null])).toBeNull();
  // Together: the first temperature at which any card slows down.
  expect(facts("gpus.temp")).toEqual(["celsius", null, 85]);
  expect(facts("host.cpu")).toEqual(["percent", 100, null]);
  expect(facts("host.mem")).toEqual(["bytes", 64 * GIB, null]);
  expect(facts("host.load")).toEqual(["load", null, null]);
  // Rates of bytes: the server's memory is no top for them.
  expect(facts("host.disk.read")).toEqual(["bytesPerS", null, null]);
  expect(facts("host.disk.written")).toEqual(["bytesPerS", null, null]);
  expect(facts("host.net.received")).toEqual(["bytesPerS", null, null]);
  expect(facts("host.net.sent")).toEqual(["bytesPerS", null, null]);
  for (const id of ["root", "data", "mem", "mnt-models_0a1b2c"]) {
    expect(facts(`host.vol.${id}.fill`)).toEqual(["percent", 100, null]);
  }
  // No share of anything, whatever the family is called: no top.
  for (const family of ["account-dev", "containers", "unit-host-mem-service", "unit-x_0a1b2c"]) {
    expect(facts(`group.${family}.cpu`)).toEqual(["processors", null, null]);
    expect(facts(`group.${family}.mem`)).toEqual(["bytes", null, null]);
  }
  expect(facts("engine.8000.out")).toEqual(["tokens", null, null]);
  expect(facts("engine.8000.in")).toEqual(["tokens", null, null]);
  expect(facts("engine.8000.running")).toEqual(["requests", null, null]);
  expect(facts("engine.8000.waiting")).toEqual(["requests", null, null]);
  expect(facts("engine.8000.first")).toEqual(["seconds", null, null]);
  expect(facts("engine.8000.cache")).toEqual(["percent", 100, null]);
  // A card that is not there: the kind is known, the rest is not.
  expect(facts("gpu.9.mem")).toEqual(["bytes", null, null]);
  expect(hostSeriesInfo("host.mem", { gpus: [], host: null }).top).toBeNull();
});
