// The host monitor: one sampler for all viewers
// (design: docs/plans/2026-12-22-host-monitor-design.md).
//
// The server's own figures are read on a timer; the cards' figures are
// delivered by a provider. A page never causes a query: summary() and
// history() answer from memory and from the store. Off, it does nothing: no
// timer, no file.
//
// The quiet switch stops the provider, not only the recording: while it is on
// nothing queries the cards. It is kept beside the history and read back at
// the next start.
//
// Nothing a provider, the store or a host read throws reaches the caller; it
// is logged, and the figure is missing.

import { existsSync, readFileSync } from "node:fs";
import * as os from "node:os";
import { join } from "node:path";
import { logFailure as logFailureLine, type FailureLogger } from "../failure-log";
import { cpuUsagePercentBetween, sampleCpuTimes, type CpuTimes } from "./cpu-usage";
import { createNvidiaSmiProvider, findNvidiaSmi } from "./host-monitor-nvidia";
import {
  HOST_MONITOR_FILE,
  PRUNE_BATCH_ROWS,
  createHostMonitorStore,
  type HostMonitorStore,
} from "./host-monitor-store";
import { createSyntheticGpuProvider } from "./host-monitor-synthetic";
import type {
  GpuProvider,
  GpuReading,
  HostHistory,
  HostReading,
  HostSeriesInfo,
  HostSeriesKind,
  HostSummary,
} from "./host-monitor-types";

export type HostMonitorMode = "off" | "auto" | "synthetic";

export type HostMonitor = {
  readonly mode: HostMonitorMode;
  /** With mode "off" this does nothing at all. */
  start(): Promise<void>;
  /** Stops the provider and the timers and closes the store. */
  stop(): Promise<void>;
  summary(opts: { mayQuiet: boolean }): HostSummary;
  history(keys: string[], rangeS: number): HostHistory;
  /** Resolves once nothing queries the cards any more (or the reader runs again). */
  setQuiet(quiet: boolean): Promise<{ quiet: boolean; quietSinceMs: number | null }>;
};

const PRUNE_EVERY_MS = 3_600_000;
/** Enough for an hour of 256 series; more waits for the next hour. */
const PRUNE_MAX_BATCHES = 8;
const STALE_INTERVALS = 3;
const QUIET_STATE_KEY = "quietSinceMs";
const CARDS_STATE_KEY = "cards";
const LOG_TAG = "host-monitor";

const NO_HOST_READING: HostReading = {
  cpuPercent: null,
  memoryUsedBytes: null,
  memoryTotalBytes: null,
  load1: null,
};

type Latest = { gpus: GpuReading[]; host: HostReading | null };

/** The figures that were reported. */
function reported(gpus: GpuReading[], pick: (gpu: GpuReading) => number | null): number[] {
  return gpus.map(pick).filter((value) => value !== null);
}

function sumOf(values: number[]): number | null {
  return values.length === 0 ? null : values.reduce((a, b) => a + b, 0);
}

function meanOf(values: number[]): number | null {
  const sum = sumOf(values);
  return sum === null ? null : sum / values.length;
}

function tempLimitOf({ tempC, tempMarginC }: GpuReading): number | null {
  return tempC === null || tempMarginC === null ? null : tempC + tempMarginC;
}

function totalsOf(gpus: GpuReading[]): Extract<HostSummary, { enabled: true }>["totals"] {
  const utils = reported(gpus, (gpu) => gpu.utilPercent);
  let hottest: GpuReading | null = null;
  for (const gpu of gpus) {
    if (gpu.tempC !== null && (hottest === null || gpu.tempC > hottest.tempC!)) hottest = gpu;
  }
  return {
    count: gpus.length,
    utilPercent: meanOf(utils),
    busyCount: utils.length === 0 ? null : utils.filter((util) => util >= 1).length,
    memoryUsedBytes: sumOf(reported(gpus, (gpu) => gpu.memoryUsedBytes)),
    memoryTotalBytes: sumOf(reported(gpus, (gpu) => gpu.memoryTotalBytes)),
    powerW: sumOf(reported(gpus, (gpu) => gpu.powerW)),
    powerLimitW: sumOf(reported(gpus, (gpu) => gpu.powerLimitW)),
    hottestC: hottest?.tempC ?? null,
    hottestIndex: hottest?.index ?? null,
  };
}

/**
 * What stays true of the cards without a reading, as it is kept beside the
 * history. The source belongs to it: example cards must not stand in for real ones.
 */
function rememberedCards(source: string, gpus: GpuReading[]): string {
  const cards = gpus.map(({ index, name, memoryTotalBytes, powerLimitW }) => ({
    index,
    name,
    memoryTotalBytes,
    powerLimitW,
  }));
  return JSON.stringify({ source, cards });
}

/** The remembered cards with every live figure null; none from another source. */
function cardsWithoutReading(source: string, saved: string): GpuReading[] {
  const value = JSON.parse(saved) as {
    source: string;
    cards: Array<Pick<GpuReading, "index" | "name" | "memoryTotalBytes" | "powerLimitW">>;
  };
  if (value.source !== source) return [];
  return value.cards.map(({ index, name, memoryTotalBytes, powerLimitW }) => ({
    index,
    name,
    utilPercent: null,
    memoryUsedBytes: null,
    memoryTotalBytes,
    powerW: null,
    powerLimitW,
    tempC: null,
    tempMarginC: null,
  }));
}

function gpuSeries(gpus: GpuReading[]): Record<string, number | null> {
  const values: Record<string, number | null> = {};
  for (const gpu of gpus) {
    values[`gpu.${gpu.index}.util`] = gpu.utilPercent;
    values[`gpu.${gpu.index}.mem`] = gpu.memoryUsedBytes;
    values[`gpu.${gpu.index}.power`] = gpu.powerW;
    values[`gpu.${gpu.index}.temp`] = gpu.tempC;
  }
  const totals = totalsOf(gpus);
  values["gpus.util"] = totals.utilPercent;
  values["gpus.mem"] = totals.memoryUsedBytes;
  values["gpus.power"] = totals.powerW;
  values["gpus.temp"] = totals.hottestC;
  return values;
}

function hostSeries(host: HostReading): Record<string, number | null> {
  return {
    "host.cpu": host.cpuPercent,
    "host.mem": host.memoryUsedBytes,
    "host.load": host.load1,
  };
}

const KIND_BY_ENDING: Record<string, HostSeriesKind> = {
  util: "percent",
  cpu: "percent",
  mem: "bytes",
  power: "watts",
  temp: "celsius",
};

/** What a series measures; top and limit come from the newest reading. */
export function hostSeriesInfo(key: string, latest: Latest): HostSeriesInfo {
  const kind = KIND_BY_ENDING[key.slice(key.lastIndexOf(".") + 1)] ?? "load";
  const index = /^gpu\.(\d+)\./.exec(key)?.[1];
  const cards = key.startsWith("gpus.")
    ? latest.gpus
    : latest.gpus.filter((gpu) => index !== undefined && gpu.index === Number(index));
  let top: number | null = null;
  let limit: number | null = null;
  if (kind === "percent") {
    top = 100;
  } else if (kind === "bytes") {
    top = key.startsWith("host.")
      ? (latest.host?.memoryTotalBytes ?? null)
      : sumOf(reported(cards, (gpu) => gpu.memoryTotalBytes));
  } else if (kind === "watts") {
    limit = sumOf(reported(cards, (gpu) => gpu.powerLimitW));
  } else if (kind === "celsius") {
    const limits = reported(cards, tempLimitOf);
    limit = limits.length === 0 ? null : Math.min(...limits);
  }
  return { key, kind, top, limit };
}

/** Checks the query of GET /api/host/history. */
export function parseHostHistoryQuery(
  keys: string | undefined,
  rangeS: string | undefined,
): { ok: true; keys: string[]; rangeS: number } | { ok: false; error: string } {
  const list = (keys ?? "").split(",");
  if (list.length > 16 || !list.every((key) => /^[a-z0-9][a-z0-9._-]{0,63}$/.test(key))) {
    return { ok: false, error: "invalid_keys" };
  }
  const range = rangeS === undefined ? 3_600 : /^\d{1,7}$/.test(rangeS) ? Number(rangeS) : NaN;
  if (!(range >= 60 && range <= 2_592_000)) return { ok: false, error: "invalid_range" };
  return { ok: true, keys: [...new Set(list)], rangeS: range };
}

/** Reads the server's own figures; the CPU share is the one since the previous read. */
export function createHostReader({
  cpus = () => os.cpus(),
  meminfo = () => readFileSync("/proc/meminfo", "utf8"),
  totalmem = os.totalmem,
  freemem = os.freemem,
  load1 = () => os.loadavg()[0] ?? null,
}: {
  cpus?: () => Parameters<typeof sampleCpuTimes>[0];
  meminfo?: () => string;
  totalmem?: () => number;
  freemem?: () => number;
  load1?: () => number | null;
} = {}): () => HostReading {
  let previous: CpuTimes | null = null;

  const availableBytes = () => {
    try {
      const match = /^MemAvailable:\s+(\d+)\s+kB/m.exec(meminfo());
      if (match) return Number(match[1]) * 1024;
    } catch {
      // No /proc/meminfo on this system.
    }
    return freemem();
  };

  return () => {
    const times = sampleCpuTimes(cpus());
    const cpuPercent = previous ? cpuUsagePercentBetween(previous, times) : null;
    previous = times;
    const total = totalmem();
    return {
      cpuPercent,
      memoryUsedBytes: Math.max(0, total - availableBytes()),
      memoryTotalBytes: total,
      load1: load1(),
    };
  };
}

export function createHostMonitor({
  mode,
  intervalMs,
  stateDir,
  now = Date.now,
  setTimer,
  clearTimer,
  setRepeat = (fn, ms) => {
    const timer = setInterval(fn, ms);
    timer.unref();
    return timer;
  },
  clearRepeat = (timer) => clearInterval(timer as ReturnType<typeof setInterval>),
  gpuProvider,
  readHost = createHostReader(),
  logFailure = logFailureLine,
  createStore = createHostMonitorStore,
}: {
  mode: HostMonitorMode;
  intervalMs: number;
  stateDir: string;
  now?: () => number;
  /** The timers handed to the provider the monitor makes itself. */
  setTimer?: (fn: () => void, ms: number) => unknown;
  clearTimer?: (timer: unknown) => void;
  setRepeat?: (fn: () => void, ms: number) => unknown;
  clearRepeat?: (timer: unknown) => void;
  /** Left out: what the mode asks for. Null: no cards. */
  gpuProvider?: GpuProvider | null;
  readHost?: () => HostReading;
  logFailure?: FailureLogger;
  createStore?: typeof createHostMonitorStore;
}): HostMonitor {
  function defaultProvider(): GpuProvider | null {
    if (mode === "synthetic") return createSyntheticGpuProvider({ now, setTimer, clearTimer });
    const binary = mode === "auto" ? findNvidiaSmi() : null;
    return binary ? createNvidiaSmiProvider({ binary, now, setTimer, clearTimer }) : null;
  }
  const provider = gpuProvider === undefined ? defaultProvider() : gpuProvider;

  let running = false;
  let store: HostMonitorStore | null = null;
  let repeats: unknown[] = [];
  const latest: Latest = { gpus: [], host: null };
  let gpusAtMs: number | null = null;
  let savedCards: string | null = null;
  let error: string | null = null;
  let quietSinceMs: number | null = null;
  // Since when readings are expected: a reading from before a pause is old
  // because of the switch, not because the cards fell silent.
  let expectedSinceMs = 0;
  let providerRuns = false;
  // Set while the provider was asked to stop and has not ended yet: until then
  // it may still query the cards, and the summary must not look like a pause.
  let stopPending = false;
  let providerWork: Promise<void> = Promise.resolve();

  /** Runs one step whose failure is logged and otherwise has no effect. */
  function attempt<T>(what: string, step: () => T): T | undefined {
    try {
      return step();
    } catch (err) {
      logFailure(LOG_TAG, what, err);
      return undefined;
    }
  }

  function record(atMs: number, values: Record<string, number | null>): void {
    attempt("a sample was not recorded", () => store?.record(atMs, values));
  }

  function rememberCards(source: string): void {
    const cards = rememberedCards(source, latest.gpus);
    if (cards === savedCards) return;
    attempt("the list of cards was not saved", () => {
      store?.writeState(CARDS_STATE_KEY, cards);
      savedCards = cards;
    });
  }

  /** Until the first reading the summary names the cards seen last. */
  function recallCards(): void {
    gpusAtMs = null;
    latest.gpus = [];
    savedCards = null;
    if (!provider) return;
    attempt("the saved list of cards could not be read", () => {
      const saved = store?.readState(CARDS_STATE_KEY) ?? null;
      if (saved !== null) latest.gpus = cardsWithoutReading(provider.id, saved);
      savedCards = saved;
    });
  }

  function sampleHost(): void {
    latest.host =
      attempt("the server's own figures could not be read", readHost) ?? NO_HOST_READING;
    record(now(), hostSeries(latest.host));
  }

  function prune(): void {
    attempt("old history was not cleared", () => {
      for (let batch = 0; batch < PRUNE_MAX_BATCHES; batch++) {
        if (!store || store.prune() < PRUNE_BATCH_ROWS) return;
      }
    });
  }

  function startProvider(cards: GpuProvider): void {
    expectedSinceMs = now();
    try {
      cards.start({
        intervalMs,
        onReading: (gpus, atMs) => {
          if (!running || quietSinceMs !== null) return;
          latest.gpus = [...gpus].sort((a, b) => a.index - b.index);
          gpusAtMs = atMs;
          error = null;
          record(atMs, gpuSeries(latest.gpus));
          rememberCards(cards.id);
        },
        onError: (reason) => {
          if (!running || quietSinceMs !== null) return;
          error = reason;
          logFailure(LOG_TAG, `card reader: ${reason}`);
        },
      });
    } catch (err) {
      error = "cannot start";
      logFailure(LOG_TAG, "the card reader could not be started", err);
    }
  }

  /** Brings the provider to what is wanted now, one start or stop after another. */
  function settleProvider(): Promise<void> {
    providerWork = providerWork.then(async () => {
      const wanted = running && quietSinceMs === null;
      if (!provider || wanted === providerRuns) return;
      providerRuns = wanted;
      if (wanted) {
        startProvider(provider);
        return;
      }
      stopPending = true;
      try {
        await provider.stop();
      } catch (err) {
        error = "cannot stop";
        logFailure(LOG_TAG, "the card reader could not be stopped", err);
      } finally {
        stopPending = false;
      }
    });
    return providerWork;
  }

  function openStore(): void {
    try {
      store = createStore({ dir: stateDir, now });
      const since = store.readState(QUIET_STATE_KEY);
      quietSinceMs = since === null ? null : Number(since);
    } catch (err) {
      logFailure(LOG_TAG, "the history file cannot be used; history is kept in memory only", err);
      // The file may have said "quiet", and starting the reader could disturb
      // what the switch was set for. So the cards stay paused until someone
      // resumes them.
      if (existsSync(join(stateDir, HOST_MONITOR_FILE))) {
        quietSinceMs = now();
        error = "the saved switch cannot be read";
      }
      attempt("the open history could not be closed", () => store?.close());
      store = null;
      store = attempt("no history at all", () => createStore({ dir: null, now })) ?? null;
    }
  }

  return {
    mode,

    async start() {
      if (mode === "off" || running) return;
      running = true;
      error = null;
      openStore();
      recallCards();
      prune();
      sampleHost();
      repeats = [setRepeat(sampleHost, intervalMs), setRepeat(prune, PRUNE_EVERY_MS)];
      await settleProvider();
    },

    async stop() {
      if (!running) return;
      running = false;
      for (const timer of repeats) clearRepeat(timer);
      repeats = [];
      const closing = store;
      store = null;
      attempt("the history file was not closed", () => closing?.close());
      await settleProvider();
    },

    summary({ mayQuiet }) {
      if (mode === "off") return { enabled: false };
      const quiet = quietSinceMs !== null;
      const newest = Math.max(gpusAtMs ?? 0, expectedSinceMs);
      return {
        enabled: true,
        provider: provider?.id ?? "none",
        quiet,
        quietSinceMs,
        intervalMs,
        atMs: gpusAtMs,
        stale: running && provider !== null && !quiet && now() - newest > STALE_INTERVALS * intervalMs,
        error: stopPending ? "still stopping" : error,
        gpus: latest.gpus.map(({ tempMarginC, ...gpu }) => ({
          ...gpu,
          tempLimitC: tempLimitOf({ ...gpu, tempMarginC }),
        })),
        totals: totalsOf(latest.gpus),
        host: latest.host ?? NO_HOST_READING,
        mayQuiet,
      };
    },

    history(keys, rangeS) {
      const info = (key: string) => hostSeriesInfo(key, latest);
      return (
        attempt("history could not be read", () => store?.query(keys, rangeS, info)) ?? {
          t: [],
          stepS: Math.max(1, Math.round(intervalMs / 1000)),
          series: keys.map((key) => ({ ...info(key), avg: [] })),
        }
      );
    },

    async setQuiet(quiet) {
      if (running && quiet !== (quietSinceMs !== null)) {
        quietSinceMs = quiet ? now() : null;
        error = null;
        const saved = quietSinceMs === null ? null : String(quietSinceMs);
        attempt("the quiet switch was not saved", () => store?.writeState(QUIET_STATE_KEY, saved));
      }
      await settleProvider();
      return { quiet: quietSinceMs !== null, quietSinceMs };
    },
  };
}
