// The host monitor: one sampler for all viewers
// (design: docs/plans/2026-12-22-host-monitor-design.md).
//
// The server's own figures are read on a timer, with them what goes to its disks
// and over its network and, once a minute, how full its filesystems are
// (host-monitor-disks.ts), and more rarely than the others who uses the processors
// and the memory (host-monitor-groups.ts) and what the system reports about the machine
// (host-monitor-health.ts); the cards' figures are delivered by a provider. In the
// example mode all of them are example figures. A page never causes a query: summary()
// and history() answer from memory and from the store. Off, it does nothing: no timer,
// no file.
//
// The quiet switch stops the provider, not only the recording. What was asked
// for (quiet) and what is known (quietState) are kept apart: only when the
// provider's stop has ended does the state say "on", the promise that nothing
// queries the cards. The switch is kept beside the history and read back at the
// next start; whether it could be written down is part of every answer.
//
// Every list of holders also goes into the record of runs (host-monitor-runs.ts),
// which is kept in the same file. Where the setting allows it, the engines among
// them are then asked for their own figures (host-monitor-engines.ts), under the
// same switch.
//
// Where a folder is named, the records that a harness wrote about its runs are read
// from it (host-monitor-records.ts), also under that switch, and answered beside the
// runs they belong to; one of a run that was never seen is answered by itself. The
// monitor keeps no copy of them.
//
// All readings also go to the watch (host-monitor-watch.ts): what needs a look now,
// and a record of it and of the runs' beginnings and ends in the same file. It reads
// nothing itself.
//
// Every read is counted where it is made (host-monitor-reads.ts), and the counts go into
// the history with the next sample. reads() and readsWindow() tell them and what is paused;
// asking changes none. The pauses are kept as a list beside the switch.
//
// Where a pause file is named, the host can pause too (design:
// docs/plans/2026-12-25-host-monitor-host-pause-design.md, host-monitor-pause.ts): while the
// file is there, or when that cannot be told, nothing of the machine is read, neither the
// cards nor the server, but for one look at the file every 5 seconds. The samples go on
// without a figure, so that the counts of that time are zeros and not unknown. The switch
// and the file are two causes with one rule: reading goes on only when both are gone.
//
// Where a slot file is named, who has reserved the cards is read from it with the samples (design:
// docs/plans/2026-12-26-host-monitor-slot-design.md, host-monitor-slot.ts). It is told with the
// summary and nothing else: no figure, no run and no event follows from it.
//
// Where the part "services" is given (design: docs/plans/2026-12-25-host-monitor-services-design.md,
// host-services.ts), the services that the host defines are asked for with the samples too. The
// part asks the host's helper itself; here it gets its turn, the count, the cause of a pause and
// its place in the lists of what a pause ends, and what it was told goes to the watch.
//
// Nothing a provider, the store or a host read throws reaches the caller; it
// is logged, and the figure is missing.

import { existsSync, readFileSync } from "node:fs";
import * as os from "node:os";
import { join } from "node:path";
import { logFailure as logFailureLine, type FailureLogger } from "../failure-log";
import { GIT_COMMAND_TIMEOUT_MS } from "../telemetry";
import { cpuUsagePercentBetween, sampleCpuTimes, type CpuTimes } from "./cpu-usage";
import { HEALTH_CHECK_TIMEOUT_MS, HEALTH_JOURNAL_INTERVAL_MS } from "./health-checks";
import { HOST_HELD_KINDS, createHostHold, type HostHold } from "./host-hold";
import type { HostServices, HostServicesCounts, HostServicesPause } from "./host-services";
import { HELPER_ACTION_LIMIT_MS, HELPER_LIMIT_MS } from "./host-services-contract";
import type { HostService } from "./host-services-types";
import { STATFS_WAIT_MS, createFlowReader, createVolumeReader } from "./host-monitor-disks";
import {
  GROUP_SERIES_PREFIX,
  READ_WAIT_MS as GROUPS_WAIT_MS,
  createFamilyLabels,
  createFamilyRecord,
  createGroupReader,
  familiesOf,
  toldGroups,
  type GroupReader,
  type GroupReading,
} from "./host-monitor-groups";
import {
  ANSWER_WAIT_MS as HEALTH_WAIT_MS,
  HEALTH_EVERY_MS,
  createHostHealthReader,
  type HealthReader,
} from "./host-monitor-health";
import {
  PAGE_TIMEOUT_MS,
  createEngineReader,
  enginePortOf,
  type EngineReader,
  type FetchEnginePage,
} from "./host-monitor-engines";
import { HOLDERS_LIMIT_MS, createNvidiaSmiProvider, findNvidiaSmi, findSetpriv } from "./host-monitor-nvidia";
import {
  PAUSE_FILE_WAIT_MS,
  createHostReaderStateFile,
  createPauseFileLook,
  type HostPauseLook,
  type HostReaderState,
} from "./host-monitor-pause";
import {
  HOST_PAUSE_GOES_ON,
  HOST_READ_KINDS,
  HOST_READ_SOURCES,
  MAX_PAUSES,
  countsOfWindow,
  createHostPauses,
  createHostReadsLedger,
  tidyMs,
  type HostReadsCounts,
  type HostReadsLedger,
} from "./host-monitor-reads";
import {
  ANSWER_WAIT_MS as RECORDS_WAIT_MS,
  RECORDS_EVERY_MS,
  createRunRecordsReader,
  type RunRecordsReader,
} from "./host-monitor-records";
import {
  createHostRunsRecord,
  knownUntilS,
  runRefOf,
  type HostHistoryUsage,
  type HostRunsRecord,
  type HostRunsRecorded,
} from "./host-monitor-runs";
import { SLOT_FILE_EVERY_MS, SLOT_FILE_WAIT_MS, createSlotFileRead } from "./host-monitor-slot";
import {
  HOST_MONITOR_FILE,
  HOST_MONITOR_SYNTHETIC_FILE,
  MAX_SERIES,
  PRUNE_BATCH_ROWS,
  createHostMonitorStore,
  type HostMonitorStore,
  type StretchFigures,
} from "./host-monitor-store";
import {
  createSyntheticGpuProvider,
  createSyntheticRunRecords,
  exampleTurn,
  syntheticEngineFigures,
  syntheticFlows,
  syntheticGroups,
  syntheticHealth,
  syntheticHost,
  syntheticSlot,
  syntheticVolumes,
  type SyntheticServiceCards,
} from "./host-monitor-synthetic";
import { HEALTH_CONCERNS, createHostWatch, type HostWatch } from "./host-monitor-watch";
import { OPERATOR_TMUX_TIMEOUT_MS } from "./operator-sessions";
import { TMUX_QUERY_TIMEOUT_MS } from "./tmux-terminal-backend";
import type {
  GpuProvider,
  GpuReading,
  HostEnergy,
  HostEnergyFigure,
  HostEnergyTotal,
  HostEngineFigures,
  HostConcernKind,
  HostEvents,
  HostFlows,
  HostGroups,
  HostHealth,
  HostHistory,
  HostHistorySpan,
  HostHolders,
  HostOneRun,
  HostPaused,
  HostPauseSpan,
  HostQuietResult,
  HostRead,
  HostReadKind,
  HostReading,
  HostReads,
  HostReadsWindow,
  HostRecordedRun,
  HostRun,
  HostRuns,
  HostRunSteady,
  HostSeriesInfo,
  HostSeriesKind,
  HostSlot,
  HostSummary,
  HostVolume,
  HostVolumes,
  QuietState,
} from "./host-monitor-types";

export type HostMonitorMode = "off" | "auto" | "synthetic";
/** "auto": the pages of the engines that hold real cards are read. */
export type HostMonitorEngines = "off" | "auto";
/** "auto": the control groups are read where the monitor is on. */
export type HostMonitorGroups = "off" | "auto";
/** "auto": what the system reports about the machine is read where the monitor is on. */
export type HostMonitorHealth = "off" | "auto";

/** The part "services": the services that the host defines, and what is asked of its helper. */
export type HostServicesPart = {
  /**
   * Makes the service. The monitor calls it once, so that the service counts in this monitor's
   * ledger, asks this monitor's pause and goes by its clock.
   */
  create(ports: {
    intervalMs: number;
    counts: HostServicesCounts;
    pauseCause: () => HostServicesPause;
    now: () => number;
    onList: (told: { atMs: number; list: HostService[] } | null) => void;
  }): HostServices;
  /** With example services: the cards that only they hold, for the example cards' provider. */
  cards?: SyntheticServiceCards;
};

export type HostMonitor = {
  readonly mode: HostMonitorMode;
  /**
   * With mode "off" this does nothing at all. Where a pause file is set nothing of the machine
   * is read before the first look at it has answered, and this resolves only then. The part
   * "services" ends with the stop: a monitor that has it is started once.
   */
  start(): Promise<void>;
  /**
   * Asks the provider to end before anything else, stops the timers and closes
   * the store. Resolves when the provider's end is confirmed, at the latest after
   * stopWaitMs; until then a stop that fails is tried again. With the part "services" also
   * not before what it asks has come back, for which it waits at most 5 seconds of its own.
   */
  stop(): Promise<void>;
  summary(opts: { mayQuiet: boolean }): HostSummary;
  history(keys: string[], rangeS: number): HostHistory;
  /**
   * The history between two moments (seconds), cut at now and at what is kept, with every
   * series' figures over it. Null: it cannot be read, so nobody can say what was recorded.
   */
  historySpan(keys: string[], fromS: number, toS: number): HostHistorySpan | null;
  /** Who held the cards when, as far as the record knows. */
  runs(rangeS: number): HostRuns;
  /**
   * The one run with this reference. That of a record leads to the newest run of the record's
   * container once the monitor saw one, which is answered with its own reference. Null: the
   * records that this server reads were not read yet, so nobody can say which run is meant or
   * that it is the only one; or it was not found and the history cannot be read, so nobody
   * can say that it is not kept.
   */
  run(ref: string): HostOneRun | null;
  /** What needed a look when, and when runs began and ended. */
  events(rangeS: number): HostEvents;
  /**
   * The energy between each two neighbouring edges (seconds, ascending), of all
   * cards and of the given ones. Arithmetic over the history: nothing is read for it.
   */
  energy(edges: number[], cards: number[]): HostEnergy;
  /** What is read now, how often since the start of the monitor, and what is paused. */
  reads(): HostReads;
  /**
   * How often was read between two moments (seconds), from the history. Null: it cannot be
   * read, so nobody can say.
   */
  readsWindow(fromS: number, toS: number): HostReadsWindow | null;
  /**
   * Resolves when the reader has ended (or runs again), at the latest after
   * stopWaitMs; quietState says how far it came. While the pause file holds reading back its
   * end is refused, and nothing changes.
   */
  setQuiet(quiet: boolean): Promise<HostQuietResult>;
  /**
   * Why nothing may be asked of the host's helper now; null: it may. The file's pause comes before
   * the switch's, as it ends more, and is told from the turn in which a look saw the file.
   */
  pauseCause(): HostServicesPause;
  /** The part "services", for its routes; null: it is off, or the monitor is. */
  services(): HostServices | null;
};

/** Between two tries to stop a provider that refused. */
const STOP_RETRY_MS = 250;
const PRUNE_EVERY_MS = 3_600_000;
/** Enough for an hour of 256 series; more waits for the next hour. */
const PRUNE_MAX_BATCHES = 8;
/**
 * At a start the steady part is worked out for so many runs that were recorded without
 * one: a few at a time, with a pause after each few, so that nothing waits for them.
 */
const STEADY_FILL_RUNS = 200;
const STEADY_FILL_BATCH = 5;
const STEADY_FILL_PAUSE_MS = 50;
/** The most runs known from their records alone that one answer carries. */
const MAX_RECORDED = 200;
const STALE_INTERVALS = 3;
/** Who holds the cards is asked for at most this often: every time is a query of its own. */
const HOLDERS_MIN_INTERVAL_MS = 15_000;
/** How full the filesystems are changes slowly. The longest sample interval is no longer. */
const VOLUMES_EVERY_MS = 60_000;
/** Who uses the server is read at most with every third sample, and not more often than this. */
const GROUPS_MIN_SAMPLES = 3;
const GROUPS_MIN_INTERVAL_MS = 15_000;
const QUIET_STATE_KEY = "quietSinceMs";
const PAUSES_STATE_KEY = "pauses";
/** The newest pauses that are told with the counts of now. */
const PAUSES_TOLD = 10;
type PausedBy = HostPauseSpan["by"];
/** The reads that the quiet switch ends. For a preview the host's helper may look at the cards. */
const ENDED_BY_SWITCH: readonly HostReadKind[] = ["cards", "card-list", "processes", "engines", "records", "service-actions"];
/** Those that a pause by the file ends: all of the monitor but the look at the file itself. */
export const ENDED_BY_FILE: readonly HostReadKind[] = [
  ...ENDED_BY_SWITCH,
  ...(["slot", "server", "flows", "volumes", "groups", "health", "services"] as const),
];
/** What is told as paused: with the file also what the rest of DeckTerm holds back (host-hold.ts). */
const PAUSED_BY: Readonly<Record<PausedBy, readonly HostReadKind[]>> = {
  switch: ENDED_BY_SWITCH,
  file: [...ENDED_BY_FILE, ...HOST_HELD_KINDS],
};
/** Those that ask the cards, or follow from who holds them: without cards there are none. */
const NEED_CARDS: readonly HostReadKind[] = ["cards", "card-list", "processes", "engines"];
/** While one of these is open something may still ask the cards. */
const MAY_ASK_CARDS: readonly HostReadKind[] = [...NEED_CARDS, "service-actions"];
/** The two of the part "services". */
const OF_SERVICES: readonly HostReadKind[] = ["services", "service-actions"];
/** The pace of the look at the pause file: its own, as the samples can be a minute apart. */
const PAUSE_FILE_EVERY_MS = 5_000;
/** Stands for a look of which nothing was learned. */
const NOT_LOOKED: HostPauseLook = { file: "unknown", code: null };
const inBrackets = (code: string | null) => (code === null ? "" : ` (${code})`);
/** After this a read is given up, or one file or answer of it; null: it has no limit. */
const READ_LIMITS_MS: Readonly<Record<HostReadKind, number | null>> = {
  cards: null,
  "card-list": HOLDERS_LIMIT_MS,
  processes: HOLDERS_LIMIT_MS,
  engines: PAGE_TIMEOUT_MS,
  records: RECORDS_WAIT_MS,
  slot: SLOT_FILE_WAIT_MS,
  server: null,
  flows: null,
  volumes: STATFS_WAIT_MS,
  groups: GROUPS_WAIT_MS,
  health: HEALTH_WAIT_MS,
  "pause-file": PAUSE_FILE_WAIT_MS,
  services: HELPER_LIMIT_MS,
  // An action; a preview is given up as early as a list.
  "service-actions": HELPER_ACTION_LIMIT_MS,
  toolbar: null,
  "process-list": null,
  // Each check for itself.
  "self-check": HEALTH_CHECK_TIMEOUT_MS,
  // That of most questions; some have a shorter one, and a few none.
  "own-tmux": TMUX_QUERY_TIMEOUT_MS,
  // Each question of a round.
  operators: OPERATOR_TMUX_TIMEOUT_MS,
  "list-git": GIT_COMMAND_TIMEOUT_MS,
};

/** Which of the parts of DeckTerm that read the machine beside the monitor are there. */
export type HostDeckTermParts = {
  /** Its own tmux server. */
  tmux: boolean;
  /** The list of the operators' sessions. */
  operators: boolean;
  /** The timer that looks for them for their alerts. */
  operatorAlerts: boolean;
};
const NO_PARTS: HostDeckTermParts = { tmux: false, operators: false, operatorAlerts: false };
const CARDS_STATE_KEY = "cards";
/** A card that is missing is expected for so long after it was last seen. */
const CARD_KEEP_MS = 7 * 86_400_000;
/** While nothing else changes, when the cards were last seen is written this often. */
const CARDS_WRITE_EVERY_MS = 3_600_000;
const LOG_TAG = "host-monitor";

/** The server's figures without those that host-monitor-disks.ts reads. */
type HostOwnReading = Omit<HostReading, keyof HostFlows>;

const NO_OWN_READING: HostOwnReading = {
  cpuPercent: null,
  memoryUsedBytes: null,
  memoryTotalBytes: null,
  load1: null,
};
const NO_FLOWS: HostFlows = {
  diskReadBytesPerS: null,
  diskWrittenBytesPerS: null,
  netReceivedBytesPerS: null,
  netSentBytesPerS: null,
};
const NO_HOST_READING: HostReading = { ...NO_OWN_READING, ...NO_FLOWS };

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

/** The limits of these cards together; null when one is missing: the sum would look like a true one. */
function limitOfAll(gpus: GpuReading[], limit: (gpu: GpuReading) => number | null): number | null {
  const limits = reported(gpus, limit);
  return limits.length === gpus.length ? sumOf(limits) : null;
}

/**
 * The sum over the cards that report a figure, and the limit of the same cards
 * together: a sum over two cards must not sit beside the limit of one or of three.
 */
function sumWithLimit(
  gpus: GpuReading[],
  value: (gpu: GpuReading) => number | null,
  limit: (gpu: GpuReading) => number | null,
): { value: number | null; limit: number | null } {
  const reporting = gpus.filter((gpu) => value(gpu) !== null);
  return { value: sumOf(reported(reporting, value)), limit: limitOfAll(reporting, limit) };
}

/** The line across a chart of these cards: that of the figure or, while none reports it, of all cards. */
function limitOfLine(
  gpus: GpuReading[],
  value: (gpu: GpuReading) => number | null,
  limit: (gpu: GpuReading) => number | null,
): number | null {
  const sums = sumWithLimit(gpus, value, limit);
  return sums.value === null ? limitOfAll(gpus, limit) : sums.limit;
}

const memoryUsed = (gpu: GpuReading) => gpu.memoryUsedBytes;
const memoryTotal = (gpu: GpuReading) => gpu.memoryTotalBytes;
const powerDrawn = (gpu: GpuReading) => gpu.powerW;
const powerLimit = (gpu: GpuReading) => gpu.powerLimitW;

function tempLimitOf({ tempC, tempMarginC }: GpuReading): number | null {
  return tempC === null || tempMarginC === null ? null : tempC + tempMarginC;
}

function totalsOf(gpus: GpuReading[]): Extract<HostSummary, { enabled: true }>["totals"] {
  const utils = reported(gpus, (gpu) => gpu.utilPercent);
  const memory = sumWithLimit(gpus, memoryUsed, memoryTotal);
  const power = sumWithLimit(gpus, powerDrawn, powerLimit);
  let hottest: GpuReading | null = null;
  for (const gpu of gpus) {
    if (gpu.tempC !== null && (hottest === null || gpu.tempC > hottest.tempC!)) hottest = gpu;
  }
  return {
    count: gpus.length,
    utilPercent: meanOf(utils),
    busyCount: utils.length === 0 ? null : utils.filter((util) => util >= 1).length,
    memoryUsedBytes: memory.value,
    memoryTotalBytes: memory.limit,
    powerW: power.value,
    powerLimitW: power.limit,
    hottestC: hottest?.tempC ?? null,
    hottestIndex: hottest?.index ?? null,
  };
}

/** What stays true of a card without a reading. */
type LastingFacts = Pick<GpuReading, "index" | "name" | "memoryTotalBytes" | "powerLimitW">;
const lastingFactsOf = ({ index, name, memoryTotalBytes, powerLimitW }: LastingFacts): LastingFacts => ({
  index,
  name,
  memoryTotalBytes,
  powerLimitW,
});

/**
 * A card as it is kept beside the history. missing: the reader's newest answer did
 * not name it; it was last seen at seenAtMs.
 */
type RememberedCard = LastingFacts & { seenAtMs: number; missing: boolean };

/** The remembered cards after an answer of the reader, and those that are given up with it. */
function cardsAfter(
  before: RememberedCard[],
  gpus: GpuReading[],
  atMs: number,
): { cards: RememberedCard[]; givenUp: number[] } {
  const here = gpus.map((gpu) => ({ ...lastingFactsOf(gpu), seenAtMs: atMs, missing: false }));
  const missing = before
    .filter(({ index }) => !gpus.some((gpu) => gpu.index === index))
    .map((card) => ({ ...card, missing: true }));
  const isExpected = ({ seenAtMs }: RememberedCard) => atMs - seenAtMs < CARD_KEEP_MS;
  return {
    cards: [...here, ...missing.filter(isExpected)].sort((a, b) => a.index - b.index),
    givenUp: missing.filter((card) => !isExpected(card)).map(({ index }) => index),
  };
}

/** A card with what stays true of it, and every live figure null. */
function withoutReading({
  index,
  name,
  memoryTotalBytes,
  powerLimitW,
}: LastingFacts): GpuReading {
  return {
    index,
    name,
    utilPercent: null,
    memoryUsedBytes: null,
    memoryTotalBytes,
    powerW: null,
    powerLimitW,
    tempC: null,
    tempMarginC: null,
  };
}

/** The remembered cards; none from another source. In a list from before their times were kept all count as seen now. */
function cardsOf(source: string, saved: string, nowMs: number): RememberedCard[] {
  const value = JSON.parse(saved) as {
    source: string;
    cards: Array<LastingFacts & Partial<RememberedCard>>;
  };
  if (value.source !== source) return [];
  return value.cards.map((card) => ({
    ...lastingFactsOf(card),
    seenAtMs: Number.isFinite(card.seenAtMs) ? card.seenAtMs! : nowMs,
    missing: card.missing === true,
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
    "host.disk.read": host.diskReadBytesPerS,
    "host.disk.written": host.diskWrittenBytesPerS,
    "host.net.received": host.netReceivedBytesPerS,
    "host.net.sent": host.netSentBytesPerS,
  };
}

function volumeSeries(volumes: HostVolume[]): Record<string, number | null> {
  return Object.fromEntries(
    volumes.map(({ id, fillPercent }) => [`host.vol.${id}.fill`, fillPercent]),
  );
}

/** Of each kind of sensor the hottest one that is known, and how much of the time work waited. */
function healthSeries({ temperatures, pressure }: HostHealth): Record<string, number | null> {
  const values: Record<string, number | null> = {};
  for (const kind of ["cpu", "nvme", "nic"] as const) {
    const known = temperatures.flatMap((sensor) => (sensor.kind === kind ? (sensor.celsius ?? []) : []));
    values[`${HEALTH_TEMP_PREFIX}${kind}`] = known.length === 0 ? null : Math.max(...known);
  }
  if (!pressure) return values;
  return {
    ...values,
    "health.pressure.cpu.some": pressure.cpu.some,
    "health.pressure.memory.some": pressure.memory.some,
    "health.pressure.memory.full": pressure.memory.full,
    "health.pressure.io.some": pressure.io.some,
    "health.pressure.io.full": pressure.io.full,
  };
}

/** The figures of one round, once for each port: holders that share a page have the same. */
function engineSeries(figures: HostEngineFigures[]): Record<string, number | null> {
  const values: Record<string, number | null> = {};
  for (const each of new Map(figures.map((one) => [one.port, one])).values()) {
    values[`engine.${each.port}.out`] = each.tokensOutPerS;
    values[`engine.${each.port}.in`] = each.tokensInPerS;
    values[`engine.${each.port}.running`] = each.requestsRunning;
    values[`engine.${each.port}.waiting`] = each.requestsWaiting;
    values[`engine.${each.port}.first`] = each.firstTokenS;
    values[`engine.${each.port}.cache`] = each.cachePercent;
  }
  return values;
}

const HEALTH_SERIES_PREFIX = "health.";
const HEALTH_TEMP_PREFIX = `${HEALTH_SERIES_PREFIX}temp.`;

const KIND_BY_ENDING: Record<string, HostSeriesKind> = {
  util: "percent",
  cpu: "percent",
  mem: "bytes",
  power: "watts",
  temp: "celsius",
  out: "tokens",
  in: "tokens",
  running: "requests",
  waiting: "requests",
  first: "seconds",
  cache: "percent",
  fill: "percent",
  read: "bytesPerS",
  written: "bytesPerS",
  received: "bytesPerS",
  sent: "bytesPerS",
};

/** How many samples it is from one read of the control groups to the next. */
const groupsEverySamples = (sampledEveryMs: number) =>
  Math.max(GROUPS_MIN_SAMPLES, Math.ceil(GROUPS_MIN_INTERVAL_MS / sampledEveryMs));

/** The same of the server's health, of the records of runs and of the slot file. */
const healthEverySamples = (sampledEveryMs: number) => Math.ceil(HEALTH_EVERY_MS / sampledEveryMs);
const recordsEverySamples = (sampledEveryMs: number) => Math.ceil(RECORDS_EVERY_MS / sampledEveryMs);
const slotEverySamples = (sampledEveryMs: number) => Math.ceil(SLOT_FILE_EVERY_MS / sampledEveryMs);

/**
 * What a series measures; top and limit come from the newest reading, or from
 * the remembered cards while there is none.
 */
export function hostSeriesInfo(key: string, latest: Latest): HostSeriesInfo {
  // The endings of these keys mean something else than those of the server.
  if (key.startsWith(GROUP_SERIES_PREFIX)) {
    return { key, kind: key.endsWith(".cpu") ? "processors" : "bytes", top: null, limit: null };
  }
  if (key.startsWith(HEALTH_SERIES_PREFIX)) {
    // No limit: each sensor has its own, and the hottest one may be another at every read.
    return key.startsWith(HEALTH_TEMP_PREFIX)
      ? { key, kind: "celsius", top: null, limit: null }
      : { key, kind: "percent", top: 100, limit: null };
  }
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
      : limitOfLine(cards, memoryUsed, memoryTotal);
  } else if (kind === "watts") {
    limit = limitOfLine(cards, powerDrawn, powerLimit);
  } else if (kind === "celsius") {
    const limits = reported(cards, tempLimitOf);
    limit = limits.length === 0 ? null : Math.min(...limits);
  }
  return { key, kind, top, limit };
}

/**
 * From this share of a stretch on, a line counts as read for all of it: a real
 * reader's samples come a little further apart than the interval they stand for,
 * and the energy would always come out too low. For runs and for GET /api/host/energy.
 */
const COVERED_PERCENT = 90;
/** What was read of a line in a stretch. */
type Read = Pick<StretchFigures, "avg" | "coveredS">;
/** Decided in whole seconds, as coveredS is told. */
const isWhole = (coveredS: number, lengthS: number) =>
  Math.floor(coveredS) * 100 >= lengthS * COVERED_PERCENT;
/** What a line of power makes in a stretch: for all of it when whole, else for what was read. */
const wattHours = ({ avg, coveredS }: Read, lengthS: number) =>
  (avg * (isWhole(coveredS, lengthS) ? lengthS : coveredS)) / 3600;
/**
 * How many seconds of a stretch lie in pauses by the file. A short gap is filled with the mean
 * of what was read, but never such a pause: the host asked that nobody reads, and a figure for
 * that time would be made up.
 */
type HeldSeconds = (fromS: number, toS: number) => number;
const NEVER_HELD: HeldSeconds = () => 0;
/** The part of a stretch that could be read: the energy is told for no more than that. */
const readableS = (lengthS: number, heldS: number) => Math.max(0, lengthS - heldS);
/** All of a stretch lies in such pauses, but for less than a second: then nothing is known of it. */
const isUnreadable = (readable: number, heldS: number) => heldS > 0 && readable < 1;
/** Two decimals are finer than any figure of the cards. */
const tidy = (value: number | null) => (value === null ? null : Math.round(value * 100) / 100);

/**
 * What the cards of a run did between two moments, and how fast the engine on
 * enginePort wrote meanwhile, from the history. The cards' figures are their
 * own, whoever else held them. heldS: the time that a pause by the file took of it, which
 * adds nothing to the energy and is never told as covered. Where it took all of it nothing
 * is known, whatever a row of a minute lends that time.
 */
export function hostRunUsage(
  store: Pick<HostMonitorStore, "figuresIn">,
  cards: number[],
  fromS: number,
  toS: number,
  enginePort: number | null = null,
  heldS: HeldSeconds = NEVER_HELD,
): HostHistoryUsage {
  const { tokensCoveredS, ...usage } = cardsAndEngineIn(store, cards, fromS, toS, enginePort, heldS);
  return usage;
}

/** The arithmetic of a run's usage and of its steady part; tokensCoveredS: the seconds the engine's rates cover. */
function cardsAndEngineIn(
  store: Pick<HostMonitorStore, "figuresIn">,
  cards: number[],
  fromS: number,
  toS: number,
  enginePort: number | null,
  heldS: HeldSeconds = NEVER_HELD,
): HostHistoryUsage & { tokensCoveredS: number | null } {
  const own = [...new Set(cards)];
  const keysOf = (figure: string) => own.map((index) => `gpu.${index}.${figure}`);
  const tokensKey = `engine.${enginePort}.out`;
  const lengthS = Math.max(0, toS - fromS);
  const held = heldS(fromS, toS);
  const ofS = readableS(lengthS, held);
  // What a row of a minute lends such a time was read before or after the pause: it is no
  // figure of it, neither of the cards nor of the engine.
  const found = isUnreadable(ofS, held)
    ? new Map<string, StretchFigures>()
    : store.figuresIn(
        [...["util", "power", "temp"].flatMap(keysOf), ...(enginePort === null ? [] : [tokensKey])],
        fromS,
        toS,
      );
  const known = (figure: string) => keysOf(figure).flatMap((key) => found.get(key) ?? []);

  const util = known("util");
  const power = known("power");
  const temp = known("temp");
  const tokens = enginePort === null ? undefined : found.get(tokensKey);
  // The least-covered card, by the power, which the energy is made of: under nine
  // tenths of the length it says that the energy of some card is not all there.
  const powerCoverS = keysOf("power").map((key) => found.get(key)?.coveredS ?? 0);
  const busyS = sumOf(util.map(({ avg, coveredS }) => avg * coveredS));
  return {
    utilPercent: tidy(busyS === null ? null : busyS / sumOf(util.map((card) => card.coveredS))!),
    powerW: tidy(sumOf(power.map(({ avg }) => avg))),
    energyWh: tidy(sumOf(power.map((line) => wattHours(line, ofS)))),
    hottestC: temp.length === 0 ? null : Math.max(...temp.map(({ max }) => max)),
    coveredS: own.length === 0 ? 0 : Math.floor(Math.min(ofS, ...powerCoverS)),
    lengthS,
    tokensOutPerS: tidy(tokens?.avg ?? null),
    tokensCoveredS: tokens ? Math.floor(Math.min(ofS, tokens.coveredS)) : null,
  };
}

/** A minute works when its power is at least three quarters of the bar's. */
const WORKING_SHARE = 0.75;
/** A minute exactly at the limit works, also when the product is rounded up; far less than a reading can tell. */
const ROUNDING = 1e-9;
/** So many minutes in a row that do not work, or are not known, are a short stall. */
const STALL_MINUTES = 2;
/** A shorter part says too little. */
const STEADY_MIN_MINUTES = 5;
/** The fewest minutes a part that counts can span, with the first and the last that are left out of it. */
const SPANNED_MINUTES = STEADY_MIN_MINUTES + 2;
/** What runs for longer is a service and no trial. */
const STEADY_MAX_RUN_S = 86_400;

/**
 * The time of a run that can be compared with that of another, without its loading
 * and its waiting; null when there is none (design:
 * docs/plans/2026-12-23-host-monitor-compare-design.md). powerW: what its cards drew
 * together in every minute from fromS on, null where that is not known.
 *
 * It is the longest stretch that begins and ends with a working minute and has no
 * more than a short stall in it, of two equal ones the later, without its first and
 * its last minute, in which the load came and went. The bar is not the highest
 * minute but the one that nine tenths of the known ones do not exceed: a single
 * spike must not make the ordinary minutes look idle. Nor is it lower than what as
 * many minutes reach as a part that counts must span: that is no spike but work,
 * however long the run waited besides.
 */
export function steadyPart({
  fromS,
  powerW,
}: {
  fromS: number;
  powerW: Array<number | null>;
}): { fromS: number; toS: number } | null {
  const known = powerW.filter((watts) => watts !== null).sort((a, b) => a - b);
  if (known.length === 0) return null;
  // In ascending order the higher of the two is the one further on.
  const bar = Math.max(Math.ceil((known.length * 9) / 10) - 1, known.length - SPANNED_MINUTES);
  const leastW = (WORKING_SHARE - ROUNDING) * known[bar]!;
  let first = 0;
  let last = -Infinity;
  let longest = { first: 0, last: -1 };
  for (const [minute, watts] of powerW.entries()) {
    if (watts === null || watts < leastW) continue;
    if (minute - last - 1 > STALL_MINUTES) first = minute;
    last = minute;
    if (last - first >= longest.last - longest.first) longest = { first, last };
  }
  const minutes = longest.last - longest.first - 1;
  if (minutes < STEADY_MIN_MINUTES) return null;
  return { fromS: fromS + (longest.first + 1) * 60, toS: fromS + longest.last * 60 };
}

/** The steady part of a run that is known until then, with its figures; null when it has none. */
export function hostRunSteady(
  store: Pick<HostMonitorStore, "minutesIn" | "figuresIn">,
  run: Pick<HostRun, "cards" | "firstSeenS" | "engine" | "enginePort">,
  untilS: number,
): HostRunSteady | null {
  if (untilS - run.firstSeenS > STEADY_MAX_RUN_S) return null;
  const { fromS, means } = store.minutesIn(
    run.cards.map((index) => `gpu.${index}.power`),
    run.firstSeenS,
    untilS,
  );
  const lines = [...means.values()];
  // Of a minute that one card lacks the power of all is not known.
  const powerW = (lines[0] ?? []).map((_, minute) => {
    const watts = lines.map((line) => line[minute]!).filter((mean) => mean !== null);
    return watts.length === lines.length ? sumOf(watts) : null;
  });
  const part = steadyPart({ fromS, powerW });
  if (!part) return null;
  const { utilPercent, powerW: meanW, hottestC, coveredS, tokensOutPerS, tokensCoveredS } = cardsAndEngineIn(
    store,
    run.cards,
    part.fromS,
    part.toS,
    enginePortOf(run),
  );
  return { ...part, utilPercent, powerW: meanW, hottestC, coveredS, tokensOutPerS, tokensCoveredS };
}

/**
 * The energy between each two neighbouring edges, of all cards together and of
 * those asked for, from the history. atS: now. untilS: no stretch goes on beyond
 * it; earlier than now while the next sample is not due yet. heldS: the time that pauses by
 * the file took of a stretch. It adds nothing to the energy, and a stretch with any of it is
 * not whole, however much of the rest was read.
 */
export function hostEnergy(
  store: Pick<HostMonitorStore, "figuresIn">,
  edges: number[],
  cards: number[],
  atS: number,
  untilS = atS,
  heldS: HeldSeconds = NEVER_HELD,
): HostEnergy {
  const lines = ["gpus.power", ...cards.map((index) => `gpu.${index}.power`)];
  const spans = edges.slice(1).map((edgeS, i) => {
    const fromS = edges[i]!;
    const toS = Math.max(fromS, Math.min(edgeS, untilS));
    return { fromS, toS, held: heldS(fromS, toS), found: store.figuresIn(lines, fromS, toS, untilS) };
  });
  const lengthS = spans.reduce((sum, { fromS, toS }) => sum + toS - fromS, 0);
  const heldOfAll = spans.reduce((sum, { held }) => sum + held, 0);
  /**
   * What was read of a line in one stretch, for no more of it than could be read. Undefined for
   * one that lies in such a pause: what a row of a minute lends it from before the pause is no
   * figure of it, neither alone nor in the sum of the range.
   */
  const readIn = ({ fromS, toS, held, found }: (typeof spans)[number], key: string): Read | undefined => {
    const line = found.get(key);
    const readable = readableS(toS - fromS, held);
    if (!line || isUnreadable(readable, held)) return undefined;
    return { avg: line.avg, coveredS: Math.min(line.coveredS, readable) };
  };
  const figureOf = (line: Read | undefined, ofS: number, held: number): HostEnergyFigure => {
    // Not 0, which would be a figure.
    if (!line) return { energyWh: null, coveredS: 0, whole: false };
    return {
      energyWh: tidy(wattHours(line, readableS(ofS, held))),
      coveredS: Math.floor(line.coveredS),
      whole: held === 0 && isWhole(line.coveredS, ofS),
    };
  };
  // The range by the same rule as one stretch: its mean is over what was read of it.
  const totalOf = (key: string): HostEnergyTotal => {
    const parts = spans.flatMap((span) => readIn(span, key) ?? []);
    const coveredS = parts.reduce((sum, part) => sum + part.coveredS, 0);
    const wattSeconds = parts.reduce((sum, part) => sum + part.avg * part.coveredS, 0);
    const line = coveredS > 0 ? { avg: wattSeconds / coveredS, coveredS } : undefined;
    return { ...figureOf(line, lengthS, heldOfAll), lengthS };
  };
  const [allKey, ...cardKeys] = lines as [string, ...string[]];
  return {
    atS,
    stretches: spans.map((span) => {
      const { fromS, toS, held } = span;
      const told = (key: string) => figureOf(readIn(span, key), toS - fromS, held);
      return { fromS, toS, all: told(allKey), cards: cards.map((index, place) => ({ index, ...told(cardKeys[place]!) })) };
    }),
    all: totalOf(allKey),
    cards: cards.map((index, place) => ({ index, ...totalOf(cardKeys[place]!) })),
  };
}

/** The range of a request in seconds, an hour by default; null when it is not one. */
export function parseHostRangeS(rangeS: string | undefined): number | null {
  const range = rangeS === undefined ? 3_600 : /^\d{1,7}$/.test(rangeS) ? Number(rangeS) : NaN;
  return range >= 60 && range <= 2_592_000 ? range : null;
}

/** The reference of a run in a request, in small digits; null when it is not one. */
export function parseHostRunRef(ref: string | undefined): string | null {
  return ref !== undefined && /^[0-9a-f]{12}$/i.test(ref) ? ref.toLowerCase() : null;
}

const MIN_SPAN_S = 60;
const MAX_SPAN_S = 30 * 86_400;

/** Checks the query of GET /api/host/history: a range that ends now, or a span from fromS to toS. */
export function parseHostHistoryQuery(
  keys: string | undefined,
  rangeS: string | undefined,
  fromS?: string,
  toS?: string,
):
  | { ok: true; keys: string[]; rangeS: number }
  | { ok: true; keys: string[]; fromS: number; toS: number }
  | { ok: false; error: string } {
  const list = (keys ?? "").split(",");
  if (list.length > 16 || !list.every((key) => /^[a-z0-9][a-z0-9._-]{0,63}$/.test(key))) {
    return { ok: false, error: "invalid_keys" };
  }
  if (fromS !== undefined || toS !== undefined) {
    // One that is missing is no number, and then no length fits.
    const [from, to] = [fromS, toS].map((text) => (/^\d{1,10}$/.test(text ?? "") ? Number(text) : NaN)) as [number, number];
    const fits = to - from >= MIN_SPAN_S && to - from <= MAX_SPAN_S;
    if (!fits || rangeS !== undefined) return { ok: false, error: "invalid_span" };
    return { ok: true, keys: [...new Set(list)], fromS: from, toS: to };
  }
  const range = parseHostRangeS(rangeS);
  if (range === null) return { ok: false, error: "invalid_range" };
  return { ok: true, keys: [...new Set(list)], rangeS: range };
}

/**
 * Checks the query of GET /api/host/reads: no times at all, or both of a span. One that is
 * shorter than any row of the history is answered too: with no count, and with the pauses.
 */
export function parseHostReadsQuery(
  fromS: string | undefined,
  toS: string | undefined,
): { ok: true; span: { fromS: number; toS: number } | null } | { ok: false; error: string } {
  if (fromS === undefined && toS === undefined) return { ok: true, span: null };
  const [from, to] = [fromS, toS].map((text) => (/^\d{1,10}$/.test(text ?? "") ? Number(text) : NaN)) as [number, number];
  const fits = to >= from && to - from <= MAX_SPAN_S;
  return fits ? { ok: true, span: { fromS: from, toS: to } } : { ok: false, error: "invalid_span" };
}

const DAY_S = 86_400;
/** 30 days by the calendar have an hour more when the clock is set back in them. */
const MAX_ENERGY_SPAN_S = 31 * DAY_S + 3_600;
/** What the history keeps and a day, for a page whose clock is not the server's. */
const MAX_ENERGY_AGE_S = 31 * DAY_S;

/** Checks the query of GET /api/host/energy; nowS: the server's own time. */
export function parseHostEnergyQuery(
  edges: string | undefined,
  cards: string | undefined,
  nowS: number,
): { ok: true; edges: number[]; cards: number[] } | { ok: false; error: string } {
  const edgeTexts = (edges ?? "").split(",");
  const seconds = edgeTexts.map(Number);
  const [firstS, lastS] = [seconds[0]!, seconds.at(-1)!];
  if (
    edgeTexts.length < 2 ||
    edgeTexts.length > 64 ||
    !edgeTexts.every((edge) => /^\d{1,11}$/.test(edge)) ||
    !seconds.every((edgeS, i) => i === 0 || edgeS > seconds[i - 1]!) ||
    lastS - firstS > MAX_ENERGY_SPAN_S ||
    firstS < nowS - MAX_ENERGY_AGE_S
  ) {
    return { ok: false, error: "invalid_edges" };
  }
  const cardTexts = cards ? cards.split(",") : [];
  const indexes = cardTexts.map(Number);
  if (
    cardTexts.length > 32 ||
    !cardTexts.every((card) => /^\d{1,3}$/.test(card)) ||
    new Set(indexes).size < indexes.length
  ) {
    return { ok: false, error: "invalid_cards" };
  }
  return { ok: true, edges: seconds, cards: indexes };
}

/**
 * What to say when a request of the quiet switch could not be saved. It speaks
 * of a pause in force only when the reader has really stopped, and leaves room
 * for a newer request that went the other way meanwhile.
 */
export function quietNotSavedText({ requested, quietState }: HostQuietResult): string {
  if (!requested) {
    return quietState === "off"
      ? "The pause has ended but that could not be saved: after a restart the pause may be back."
      : "The end of the pause could not be saved, and a pause is asked for again.";
  }
  switch (quietState) {
    case "on":
      return "The pause is in force but could not be saved: it will not survive a restart.";
    case "stopping":
      return "The pause was asked for and the reader is still stopping; the request could not be saved, so it will not survive a restart.";
    case "failed":
      return "The reader could not be stopped, and the request could not be saved.";
    case "off":
      return "The pause was asked for but could not be saved, and it is not in force now.";
  }
}

/**
 * What to say when a request asked for the end of a pause that the pause file holds. It says
 * "by the host" only where the file was seen, "is paused" only when the pause is in force, that
 * the switch pauses the cards only when they have stopped, and that reading goes on after it
 * only when the switch is off.
 */
export function quietRefusedText({ switchSinceMs, file, fileSinceMs, stillOpen, cardsStopped }: HostPaused): string {
  const isSeen = file !== "unknown";
  if (!isSeen && fileSinceMs === null) {
    return "Reading has not begun: DeckTerm is looking whether the pause file is there. Try again in a few seconds.";
  }
  // The same as a quietState "on": a reader that could not be stopped has not stopped either.
  const isInForce = cardsStopped && stillOpen.length === 0;
  const over = isSeen ? "the pause file is gone" : "a check says that the file is not there";
  const why = "as the pause file could not be checked";
  const state = isInForce
    ? `Reading is paused${isSeen ? " by the host" : `, ${why}`}.`
    : isSeen
      ? "The host has asked for a pause of reading, which is not in force yet."
      : `A pause of reading is asked for, ${why}, and is not in force yet.`;
  if (switchSinceMs !== null) {
    const bySwitch = cardsStopped ? "The switch pauses the cards too, and still does" : "The switch is on too, and stays on";
    return `${state} ${bySwitch} when ${over}.`;
  }
  return `${state} ${isInForce ? "It goes on" : "The pause ends"} when ${over}.`;
}

/** Reads the server's own figures; the CPU share is the one since the previous read. */
export function createHostReader({
  cpus = () => os.cpus(),
  meminfo = () => readFileSync("/proc/meminfo", "utf8"),
  totalmem = os.totalmem,
  freemem = os.freemem,
  load1 = () => os.loadavg()[0] ?? null,
  ledger,
}: {
  cpus?: () => Parameters<typeof sampleCpuTimes>[0];
  meminfo?: () => string;
  totalmem?: () => number;
  freemem?: () => number;
  load1?: () => number | null;
  /** Where every read is counted: all of these figures are one. */
  ledger?: HostReadsLedger;
} = {}): () => HostOwnReading {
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

  const readAll = (): HostOwnReading => {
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

  return () => {
    const read = ledger?.begin("server");
    try {
      const own = readAll();
      read?.end("whole");
      return own;
    } catch (err) {
      read?.end("failed");
      throw err;
    }
  };
}

export function createHostMonitor({
  mode,
  intervalMs,
  stateDir,
  now = Date.now,
  ledger = createHostReadsLedger({ now }),
  setTimer,
  clearTimer,
  setRepeat = (fn, ms) => {
    const timer = setInterval(fn, ms);
    timer.unref();
    return timer;
  },
  clearRepeat = (timer) => clearInterval(timer as ReturnType<typeof setInterval>),
  stopWaitMs = 3_000,
  gpuProvider,
  engines = "off",
  createCardReader = ({ enginePorts }) => {
    const binary = findNvidiaSmi();
    return binary
      ? createNvidiaSmiProvider({ binary, setpriv: findSetpriv(), now, setTimer, clearTimer, system: { enginePorts }, ledger })
      : null;
  },
  fetchEnginePage,
  engineClock,
  createReadHost = createHostReader,
  readHost,
  createFlows = createFlowReader,
  readFlows,
  readVolumes = createVolumeReader({ setTimer, clearTimer, ledger }),
  groups = "off",
  createGroups = createGroupReader,
  health = "off",
  createHealth = createHostHealthReader,
  runRecords = null,
  createRecords = createRunRecordsReader,
  deckTermParts = () => NO_PARTS,
  pauseFile = null,
  slotFile = null,
  hold = createHostHold(),
  services: servicesPart = null,
  createLook = createPauseFileLook,
  createSlotRead = createSlotFileRead,
  createStateFile = createHostReaderStateFile,
  refOfRun = runRefOf,
  logFailure = logFailureLine,
  logNote = (line) => console.log(line),
  createStore = createHostMonitorStore,
}: {
  mode: HostMonitorMode;
  intervalMs: number;
  stateDir: string;
  now?: () => number;
  /**
   * Where the reads are counted. The readers that are made here get it; one that is given
   * as a whole counts only when it was made with the same.
   */
  ledger?: HostReadsCounts;
  setTimer?: (fn: () => void, ms: number) => unknown;
  clearTimer?: (timer: unknown) => void;
  setRepeat?: (fn: () => void, ms: number) => unknown;
  clearRepeat?: (timer: unknown) => void;
  /** How long setQuiet and stop wait for the reader's end. */
  stopWaitMs?: number;
  /** Left out: what the mode asks for. Null: no cards. */
  gpuProvider?: GpuProvider | null;
  /** May the engines' pages be read? The example provider has figures of its own either way. */
  engines?: HostMonitorEngines;
  /** The reader of real cards, or null when there is none here. enginePorts: does it tell the engines' ports? */
  createCardReader?: (opts: { enginePorts: boolean }) => GpuProvider | null;
  fetchEnginePage?: FetchEnginePage;
  /** For the time between two reads of a page: a clock that does not jump. */
  engineClock?: () => number;
  /** The reader of the server's own figures: every start makes a new one, and so does the end of a pause by the file, unless one is given. */
  createReadHost?: typeof createHostReader;
  readHost?: () => HostOwnReading;
  /**
   * The readers of the real disks and the real network; the example mode asks
   * none of the server's readers. Of the flows' reader every start makes a new one, unless one
   * is given. Here and below what every start makes anew the end of a pause by the file does too.
   */
  createFlows?: typeof createFlowReader;
  readFlows?: () => HostFlows;
  readVolumes?: (atMs: number) => Promise<HostVolumes | null>;
  /** Is it read who uses the server? In the example mode: are there example groups? */
  groups?: HostMonitorGroups;
  /** The reader of the real control groups: a new one at every start, none in the example mode. */
  createGroups?: (opts: {
    everyMs: number;
    setTimer?: (fn: () => void, ms: number) => unknown;
    clearTimer?: (timer: unknown) => void;
    ledger?: HostReadsLedger;
  }) => GroupReader;
  /** Is the server's health read? In the example mode: is there an example of it? */
  health?: HostMonitorHealth;
  /** The reader of the real machine: a new one at every start, none in the example mode. */
  createHealth?: typeof createHostHealthReader;
  /** The folder of a harness's records of its runs; null: none is read. The example mode has records of its own either way. */
  runRecords?: string | null;
  /** The reader of that folder: a new one at every start, none in the example mode. */
  createRecords?: typeof createRunRecordsReader;
  /** Asked whenever the counts of now are: what is there of the rest of DeckTerm. */
  deckTermParts?: () => HostDeckTermParts;
  /** The absolute path of the file by which the host pauses all reading; null: there is none, and nobody looks. */
  pauseFile?: string | null;
  /** The absolute path of the file that says who has reserved the cards; null: none is read. The example mode has a reservation of its own either way. */
  slotFile?: string | null;
  /** Where the rest of DeckTerm asks whether the host holds its reads back. Without one nobody is told. */
  hold?: HostHold;
  /**
   * The services that the host defines; left out or null: the part is off, and nothing of it is
   * there. With it the clock is looked at as soon as the monitor is made.
   */
  services?: HostServicesPart | null;
  /** The look at the pause file: one for the whole life of the monitor. */
  createLook?: typeof createPauseFileLook;
  /** The read of the slot file: one for the whole life of the monitor, none in the example mode. */
  createSlotRead?: typeof createSlotFileRead;
  /** The file for the host's script; only with a pause file. */
  createStateFile?: typeof createHostReaderStateFile;
  /** Only a test gives another one: no two keys with one reference are known. */
  refOfRun?: typeof runRefOf;
  logFailure?: FailureLogger;
  /** One line of what is no failure: a pause by the file begins or ends. */
  logNote?: (line: string) => void;
  createStore?: typeof createHostMonitorStore;
}): HostMonitor {
  function defaultProvider(): GpuProvider | null {
    if (mode === "synthetic") {
      return createSyntheticGpuProvider({ now, setTimer, clearTimer, ledger, services: servicesPart?.cards });
    }
    // Where engines are not read, nothing is read to find their pages either.
    return mode === "auto" ? createCardReader({ enginePorts: engines === "auto" }) : null;
  }
  const provider = gpuProvider === undefined ? defaultProvider() : gpuProvider;
  // Unlike a sampling timer, these keep the process alive: the server's exit
  // waits for the reader through them.
  const setWait = setTimer ?? ((fn: () => void, ms: number): unknown => setTimeout(fn, ms));
  const clearWait =
    clearTimer ?? ((timer: unknown) => clearTimeout(timer as ReturnType<typeof setTimeout>));
  // For what may be left undone: this one does not keep the process alive.
  const setIdle =
    setTimer ??
    ((fn: () => void, ms: number): unknown => {
      const timer = setTimeout(fn, ms);
      timer.unref();
      return timer;
    });
  // Example figures never mix with real ones: each source has its own file, and
  // with it its own switch and its own remembered cards.
  const file = mode === "synthetic" ? HOST_MONITOR_SYNTHETIC_FILE : HOST_MONITOR_FILE;

  let running = false;
  let store: HostMonitorStore | null = null;
  /** False while the history is kept in memory only: nothing written survives. */
  let storeIsFile = false;
  let repeats: unknown[] = [];
  /** The next few of the runs that are asked for their steady part after a start. */
  let steadyFill: unknown = null;
  const latest: Latest = { gpus: [], host: null };
  let gpusAtMs: number | null = null;
  /** The newest read of the filesystems; whether it still counts: currentVolumes. */
  let volumes: HostVolumes | null = null;
  /** The minute of the newest read, counted from the epoch. */
  let volumesMinute: number | null = null;
  /** Counts the reads and the stops: only the answer of the newest read is taken. */
  let volumesTurn = 0;
  /** These two compare a read with the one before it, so no pause by the file may lie between. */
  let hostOfRun: () => HostOwnReading = () => NO_OWN_READING;
  let flowsOfRun: () => HostFlows = () => NO_FLOWS;
  const groupsEveryMs = groupsEverySamples(intervalMs) * intervalMs;
  /** The lists of the services have the pace of the groups. The part keeps it by itself. */
  const servicesEveryMs = groupsEveryMs;
  /** The newest read of the groups, as it is told; whether it still counts: currentGroups. */
  let groupsTold: HostGroups | null = null;
  /** Lives as long as one run of the monitor, and so do what it wrote before and the names of its lines. */
  let groupsReader: GroupReader | null = null;
  let familySeries = createFamilyRecord();
  let familyLabels = createFamilyLabels();
  const healthEveryMs = healthEverySamples(intervalMs) * intervalMs;
  /** The newest read of the server's health; whether it still counts: currentHealth. */
  let healthTold: HostHealth | null = null;
  /** Lives as long as one run of the monitor. */
  let healthReader: HealthReader | null = null;
  const readsRecords = mode === "synthetic" || (mode === "auto" && runRecords !== null);
  /** Lives as long as one run of the monitor, and so does what it has read. */
  let recordsReader: RunRecordsReader | null = null;
  /** One read of the slot file. Null: none is set, or there is none to read in this mode. */
  const readSlot =
    mode === "auto" && slotFile !== null ? createSlotRead({ path: slotFile, ledger, setTimer, clearTimer }) : null;
  const tellsSlot = mode === "synthetic" || readSlot !== null;
  const slotEveryMs = slotEverySamples(intervalMs) * intervalMs;
  /** What the newest read said; whether it still counts: currentSlot. */
  let slotTold: HostSlot | null = null;
  /** Counts the reads and what drops them: only the answer of the newest read is taken. */
  let slotTurn = 0;
  /** What the log was told of the newest read; null: it did not fail. */
  let slotFailure: string | null = null;
  let samplesOfRun = 0;
  const holdersEveryMs = Math.max(HOLDERS_MIN_INTERVAL_MS, intervalMs);
  let holders: HostHolders | null = null;
  const readsEngines = engines === "auto" && provider?.id === "nvidia-smi";
  /** Lives as long as one run of the provider. */
  let engineReader: EngineReader | null = null;
  /** The newest round of figures; whether they still count: currentEngines. */
  let engineFigures: HostEngineFigures[] = [];
  let runsRecord: HostRunsRecord | null = null;
  let watch: HostWatch | null = null;
  /** The cards that were seen, also one that is missing now, and what of them is in the file since when. */
  let cards: RememberedCard[] = [];
  let cardsSaved: { facts: string; atMs: number } | null = null;
  let error: string | null = null;
  /** The switch alone: this is what is saved. */
  let quietSinceMs: number | null = null;
  /** One look at the pause file. Null: none is set, or the monitor is off, and nobody looks. */
  const look =
    mode === "off" || pauseFile === null ? null : createLook({ path: pauseFile, ledger, setTimer, clearTimer });
  const stateFile = look && createStateFile(stateDir);
  /** Has the newest try to write that file failed? Its next one is then no news for the log. */
  let stateFails = false;
  /** What the look says that counts now; "unknown" also before the first one of a start. */
  let fileSeen: HostReaderState["file"] = "unknown";
  let hasLooked = false;
  /** Since when the file holds reading back; null also before the first look. */
  let fileSinceMs: number | null = null;
  /** Since when the switch or the file has held without a break. */
  let pausedSinceMs: number | null = null;
  /** A look said that the file is gone, and the second one, which decides, has not answered yet. */
  let isEnding = false;
  /** Counts the starts and the stops: what a look says that began before one of them is dropped. */
  let lookRun = 0;
  // Before the first start nothing is known of any pause: a list that is complete from no time
  // on. The clock is not looked at here: whoever builds a monitor may not have it yet.
  let pauses = createHostPauses(null, Number.POSITIVE_INFINITY);
  /** Has the list changed since it was last written down? */
  let pausesUnsaved = false;
  // Since when readings are expected: silence during a pause is the pause's
  // doing, not the cards'.
  let expectedSinceMs = 0;
  // What is known of the provider. "stopping": asked to end, not ended yet;
  // "failed": its stop threw, so it may still run.
  let phase: "idle" | "running" | "stopping" | "failed" = "idle";
  let providerRun = 0;
  // Those who wait for the stop in flight. There is one stop at a time, however
  // many ask for it.
  const waiting = new Set<() => void>();

  /** A file that cannot be checked, or was not looked at yet, counts as there. */
  const fileHolds = () => look !== null && fileSeen !== "absent";
  /** The one question of every place that reads the cards or what follows from them. */
  const isPaused = () => quietSinceMs !== null || fileHolds();

  function pauseCause(): HostServicesPause {
    if (!fileHolds()) return quietSinceMs === null ? null : "switch";
    // The hold is set before anything else of a pause by the file (holdReading, awaitFirstLook).
    const why = hold.why();
    if (why === "host") return "file";
    return why === "unchecked" ? "unchecked" : "first-look";
  }

  /** The part "services", one for the whole life of the monitor. */
  const services =
    mode === "off" || servicesPart === null
      ? null
      : servicesPart.create({
          intervalMs,
          counts: ledger,
          pauseCause,
          now,
          onList: (told) => tellWatch((each) => each.takeServices(told)),
        });
  /** Is this kind told? Without the part "services" the answers are as they were before there was one. */
  const isTold = (kind: HostReadKind) => services !== null || !OF_SERVICES.includes(kind);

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
    attempt("a sample was not recorded", () => {
      store?.record(atMs, values);
      if (pausesUnsaved) savePauses();
    });
    tellFullHistory();
  }

  let toldFullHistory = false;
  /** Said once: a figure that has no place in the history would otherwise be missing without a word. */
  function tellFullHistory(): void {
    if (toldFullHistory || !((store?.ignoredCount() ?? 0) > 0)) return;
    toldFullHistory = true;
    note(`the history is full (${MAX_SERIES} series): new figures are shown but not kept until an old one has left it`);
  }

  /** The same with the reads that ended since the last time; what is not written is tried again. */
  function recordWithCounts(atMs: number, values: Record<string, number | null>): void {
    attempt("a sample was not recorded", () => {
      if (!store) return;
      store.record(atMs, values, ledger.unwritten());
      ledger.written();
      if (pausesUnsaved) savePauses();
    });
    tellFullHistory();
  }

  /** Writes the remembered cards down. The source belongs to them: example cards must not stand in for real ones. */
  function saveCards(source: string, atMs: number): void {
    const facts = JSON.stringify([source, cards.map(({ seenAtMs, ...rest }) => rest)]);
    const sinceMs = atMs - (cardsSaved?.atMs ?? 0);
    if (facts === cardsSaved?.facts && sinceMs >= 0 && sinceMs < CARDS_WRITE_EVERY_MS) return;
    attempt("the list of cards was not saved", () => {
      store?.writeState(CARDS_STATE_KEY, JSON.stringify({ source, cards }));
      cardsSaved = { facts, atMs };
    });
  }

  /** Until the first reading the summary names the cards seen last. */
  function recallCards(): void {
    gpusAtMs = null;
    latest.gpus = [];
    cards = [];
    cardsSaved = null;
    if (!provider) return;
    attempt("the saved list of cards could not be read", () => {
      const saved = store?.readState(CARDS_STATE_KEY) ?? null;
      if (saved !== null) cards = cardsOf(provider.id, saved, now());
      latest.gpus = cards.filter(({ missing }) => !missing).map(withoutReading);
    });
  }

  /** What could not be written is logged and tried again; what is known is kept. */
  function tellWatch(step: (watch: HostWatch) => void): void {
    attempt("an event was not recorded", () => watch && step(watch));
  }

  /** The newest answer of the cards' reader, or since when one is expected. */
  const readerSinceMs = () => Math.max(gpusAtMs ?? 0, expectedSinceMs);

  /** Its answers stay away for longer than they may, and no pause is the reason. */
  const isSilent = () =>
    running && provider !== null && !isPaused() && now() - readerSinceMs() > STALE_INTERVALS * intervalMs;

  /** Is the reader to answer? The first sample comes just before it is started. */
  const readerExpected = () =>
    provider !== null && !isPaused() && (phase === "running" || phase === "idle");

  /**
   * The turn of a sample. Every read of the server itself begins here and nowhere else. In a
   * pause by the file it reads nothing and notes only that reads were counted: without that
   * the counts of the pause would be unknown and not zero.
   */
  function sampleHost(): void {
    const atMs = now();
    if (fileHolds()) {
      ledger.idleTick();
      recordWithCounts(atMs, {});
      return;
    }
    const own =
      attempt("the server's own figures could not be read", () =>
        mode === "synthetic" ? exampleTurn(ledger, "server", () => syntheticHost(atMs)) : hostOfRun(),
      ) ?? NO_OWN_READING;
    const flows =
      attempt("what goes to the disks and over the network could not be read", () =>
        mode === "synthetic" ? exampleTurn(ledger, "flows", () => syntheticFlows(atMs)) : flowsOfRun(),
      ) ?? NO_FLOWS;
    latest.host = { ...own, ...flows };
    recordWithCounts(atMs, hostSeries(latest.host));
    tellWatch((each) => each.takeServer(atMs, own, readerExpected()));
    sampleVolumes(atMs);
    // Counted in samples: by the time since the read before, one that comes a
    // little early would put the next read off by a whole interval.
    const sample = samplesOfRun++;
    if (groups === "auto" && sample % groupsEverySamples(intervalMs) === 0) sampleGroups(atMs);
    if (health === "auto" && sample % healthEverySamples(intervalMs) === 0) sampleHealth(atMs);
    // Unlike the figures above, these belong to the runs on the cards: the switch stops them too.
    if (recordsReader && !isPaused() && sample % recordsEverySamples(intervalMs) === 0) void askRecords(recordsReader);
    // No read of the cards, so it goes on under the switch.
    if (tellsSlot && sample % slotEverySamples(intervalMs) === 0) sampleSlot(atMs);
    // It asks no card for this, so it goes on under the switch, and it keeps its own pace.
    services?.sample(atMs);
  }

  async function askRecords(reader: RunRecordsReader): Promise<void> {
    try {
      await reader.read();
    } catch {
      // Without the error, whose text could name a folder.
      logFailure(LOG_TAG, "the records of runs could not be read");
    }
  }

  function dropRecords(): void {
    recordsReader?.end();
    recordsReader = null;
  }

  function sampleSlot(atMs: number): void {
    if (mode === "synthetic") slotTold = exampleTurn(ledger, "slot", () => syntheticSlot(atMs));
    else if (readSlot) void askSlot(readSlot, atMs);
  }

  async function askSlot(readOnce: ReturnType<typeof createSlotFileRead>, atMs: number): Promise<void> {
    const turn = ++slotTurn;
    const seen = await readOnce(atMs);
    // Null: one from before a stop or a pause is still under way. What it sees is about an earlier time.
    if (turn !== slotTurn || seen === null) return;
    slotTold = seen.slot;
    const failure = seen.slot === null ? `the slot file could not be read${inBrackets(seen.code)}` : null;
    // Once for each change, not with every read.
    if (failure !== null && failure !== slotFailure) logFailure(LOG_TAG, failure);
    slotFailure = failure;
  }

  function dropSlot(): void {
    slotTurn++;
    slotTold = null;
  }

  function currentSlot(): HostSlot | null {
    if (!slotTold) return null;
    const ageMs = now() - slotTold.readAtMs;
    return ageMs >= 0 && ageMs <= STALE_INTERVALS * slotEveryMs ? slotTold : null;
  }

  function sampleHealth(atMs: number): void {
    if (mode === "synthetic") takeHealth(exampleTurn(ledger, "health", () => syntheticHealth(atMs)));
    else if (healthReader) void askHealth(healthReader);
  }

  async function askHealth(reader: HealthReader): Promise<void> {
    try {
      const read = await reader.read();
      // After a stop another reader is there, or none.
      if (reader === healthReader) takeHealth(read);
    } catch {
      // Without the error, whose text could name a device.
      logFailure(LOG_TAG, "the server's health could not be read");
    }
  }

  function takeHealth(read: HostHealth): void {
    healthTold = read;
    record(read.atMs, healthSeries(read));
    tellWatch((each) => each.takeHealth(read));
  }

  function dropHealth(): void {
    healthReader = null;
    healthTold = null;
  }

  function currentHealth(): HostHealth | null {
    if (!healthTold) return null;
    const ageMs = now() - healthTold.atMs;
    return ageMs >= 0 && ageMs <= STALE_INTERVALS * healthEveryMs ? healthTold : null;
  }

  function sampleGroups(atMs: number): void {
    if (mode === "synthetic") takeGroups(exampleTurn(ledger, "groups", () => syntheticGroups(atMs)));
    else if (groupsReader) void askGroups(groupsReader, atMs);
  }

  async function askGroups(reader: GroupReader, atMs: number): Promise<void> {
    try {
      const read = await reader(atMs);
      // After a stop another reader is there, or none.
      if (read && reader === groupsReader) takeGroups(read);
    } catch {
      // Without the error, whose text could name an account or a unit.
      logFailure(LOG_TAG, "who uses the server could not be read");
    }
  }

  function takeGroups(read: GroupReading): void {
    const stored = () => store?.seriesKeys(GROUP_SERIES_PREFIX) ?? [];
    const before = stored();
    const others = (store?.seriesCount() ?? 0) - before.length;
    record(read.atMs, familySeries(read.groups, before, others, read.unread));
    // For a name a listing that was cut is as good as one that failed: any family may have more.
    const mayLack = read.truncated ? null : read.unread;
    groupsTold = { ...toldGroups(read), recorded: familyLabels(read.groups, familiesOf(stored()), mayLack) };
  }

  function dropGroups(): void {
    groupsReader = null;
    groupsTold = null;
  }

  function currentGroups(): HostGroups | null {
    if (!groupsTold) return null;
    const ageMs = now() - groupsTold.atMs;
    return ageMs >= 0 && ageMs <= STALE_INTERVALS * groupsEveryMs ? groupsTold : null;
  }

  /**
   * With the first sample of every minute by the clock, not a minute after the
   * read before: samples come a little late, and now and then a minute of the
   * history would have none.
   */
  function sampleVolumes(atMs: number): void {
    const minute = Math.floor(atMs / VOLUMES_EVERY_MS);
    if (minute === volumesMinute) return;
    volumesMinute = minute;
    if (mode === "synthetic") takeVolumes(exampleTurn(ledger, "volumes", () => syntheticVolumes(atMs)));
    else void askVolumes(atMs);
  }

  async function askVolumes(atMs: number): Promise<void> {
    const turn = ++volumesTurn;
    let read: HostVolumes | null = null;
    try {
      read = await readVolumes(atMs);
    } catch {
      // Without the error, whose text could name a mount point.
      logFailure(LOG_TAG, "the filesystems could not be read");
    }
    if (turn === volumesTurn) takeVolumes(read);
  }

  function takeVolumes(read: HostVolumes | null): void {
    volumes = read;
    if (!read) return;
    record(read.atMs, volumeSeries(read.list));
    tellWatch((each) => each.takeVolumes(read.atMs, read.list));
  }

  function dropVolumes(): void {
    volumesTurn++;
    volumes = null;
    volumesMinute = null;
  }

  function currentVolumes(): HostVolumes | null {
    if (!volumes) return null;
    // Below zero the clock was set back since: how old they are is not known.
    const ageMs = now() - volumes.atMs;
    return ageMs >= 0 && ageMs <= STALE_INTERVALS * VOLUMES_EVERY_MS ? volumes : null;
  }

  /**
   * The readers of the server's own figures, each a new one: its first rate must not be a mean
   * over the time it stood still. The next sample reads all of them.
   */
  function makeOwnReaders(): void {
    samplesOfRun = 0;
    if (mode !== "auto") return;
    hostOfRun = readHost ?? createReadHost({ ledger });
    flowsOfRun = readFlows ?? createFlows({ intervalMs, ledger });
    if (groups === "auto") groupsReader = createGroups({ everyMs: groupsEveryMs, setTimer, clearTimer, ledger });
    if (health === "auto") healthReader = createHealth({ everyMs: healthEveryMs, now, setTimer, clearTimer, ledger });
  }

  /** From here on nothing is known of the server and of who reserved the cards, and what is still under way goes nowhere. */
  function dropOwnFigures(): void {
    latest.host = null;
    hostOfRun = () => NO_OWN_READING;
    flowsOfRun = () => NO_FLOWS;
    dropVolumes();
    dropGroups();
    dropHealth();
    dropSlot();
    services?.drop();
  }

  function prune(): void {
    attempt("old history was not cleared", () => {
      for (let batch = 0; batch < PRUNE_MAX_BATCHES; batch++) {
        if (!store || store.prune() < PRUNE_BATCH_ROWS) return;
      }
    });
  }

  /** From here on the last reading is an old one: only what stays true is kept. */
  function dropReading(): void {
    latest.gpus = latest.gpus.map(withoutReading);
    gpusAtMs = null;
    holders = null;
    engineFigures = [];
    expectedSinceMs = now();
  }

  /** The newest list while it can be true: from a running reader, and not too old. */
  function currentHolders(): HostHolders | null {
    if (phase !== "running" || !holders) return null;
    return now() - holders.atMs > STALE_INTERVALS * holdersEveryMs ? null : holders;
  }

  /** Those of the holders in the newest list that are still on the port the page was read on. */
  function stillTrue(figures: HostEngineFigures[]): HostEngineFigures[] {
    const ports = new Map(holders?.list.map((holder) => [holder.id, holder.enginePort]));
    return figures.filter(({ holderId, port }) => ports.get(holderId) === port);
  }

  /** The figures of the holders that are known now, each while it can be true. */
  function currentEngines(): HostEngineFigures[] | null {
    if (!currentHolders() || (!readsEngines && provider?.id !== "synthetic")) return null;
    return stillTrue(engineFigures).filter(({ atMs }) => now() - atMs <= STALE_INTERVALS * holdersEveryMs);
  }

  /** unanswered: the holders whose page was asked and did not come. */
  function takeEngineFigures(figures: HostEngineFigures[], unanswered: string[] = []): void {
    const own = stillTrue(figures);
    engineFigures = own;
    const listed = holders;
    if (listed) tellWatch((each) => each.takeEngines(listed.atMs, own, listed.list, unanswered));
    if (own.length === 0) return;
    record(Math.max(...own.map((each) => each.atMs)), engineSeries(own));
    attempt("what the engines wrote was not taken into the runs", () => runsRecord?.takeFigures(own));
  }

  function startProvider(reading: GpuProvider): void {
    phase = "running";
    dropReading();
    tellWatch((each) => each.startCards());
    const run = ++providerRun;
    // A late word of a run that was asked to stop does not count.
    const current = () => phase === "running" && run === providerRun;
    // A new one every time, so that no rate reaches over a pause.
    const reader = readsEngines
      ? createEngineReader({
          fetchPage: fetchEnginePage,
          now,
          clock: engineClock,
          maxWindowMs: STALE_INTERVALS * holdersEveryMs,
          ledger,
        })
      : null;
    engineReader = reader;
    try {
      reading.start({
        intervalMs,
        onReading: (gpus, atMs) => {
          if (!current()) return;
          latest.gpus = [...gpus].sort((a, b) => a.index - b.index);
          gpusAtMs = atMs;
          error = null;
          record(atMs, gpuSeries(latest.gpus));
          const after = cardsAfter(cards, latest.gpus, atMs);
          cards = after.cards;
          tellWatch((each) => each.takeCards(atMs, latest.gpus, after.givenUp));
          saveCards(reading.id, atMs);
        },
        onError: (reason) => {
          if (!current()) return;
          error = reason;
          logFailure(LOG_TAG, `card reader: ${reason}`);
        },
        holdersEveryMs,
        onHolders: (newest) => {
          if (!current()) return;
          holders = newest;
          tellWatch((each) => each.takeHolders(newest));
          if (!newest) {
            // Such a list says nothing about any run, and no engine is asked after it.
            reader?.abandon();
            engineFigures = [];
            return;
          }
          attempt("the runs were not recorded", () => runsRecord?.record(newest));
          if (reading.id === "synthetic") {
            const figures = syntheticEngineFigures(newest);
            // One for each page, as a real server would ask for them.
            for (const _ of new Set(figures.map(({ port }) => port))) exampleTurn(ledger, "engines", () => {});
            return takeEngineFigures(figures);
          }
          reader?.read(newest.list).then(
            (figures) => {
              if (figures && current()) takeEngineFigures(figures, reader.unanswered());
            },
            (err) => logFailure(LOG_TAG, "the engines' figures could not be read", err),
          );
        },
      });
    } catch (err) {
      error = "cannot start";
      logFailure(LOG_TAG, "the card reader could not be started", err);
    }
  }

  /**
   * Brings the provider to what is wanted now, and tells it so before it
   * returns. During a stop nothing is queued: when the stop ends, what is wanted
   * then counts.
   */
  function settleProvider(): void {
    if (!provider || phase === "stopping") return;
    if (running && !isPaused()) {
      if (phase !== "running") startProvider(provider);
    } else if (phase !== "idle") {
      stopProvider(provider);
    }
  }

  function stopProvider(cards: GpuProvider): void {
    phase = "stopping";
    engineReader?.stop();
    engineReader = null;
    let ending: Promise<void>;
    try {
      ending = cards.stop();
    } catch (err) {
      ending = Promise.reject(err);
    }
    const ended = (next: "idle" | "failed") => {
      phase = next;
      pauseInForce();
      // Someone may have resumed meanwhile. A stop that failed is not repeated
      // here: the next request does that, the next look that still sees the pause
      // file, or the monitor's own stop.
      if (running && !isPaused()) settleProvider();
      tellScript();
      for (const done of [...waiting]) done();
    };
    ending.then(
      () => ended("idle"),
      (err) => {
        logFailure(LOG_TAG, "the card reader could not be stopped", err);
        ended("failed");
      },
    );
  }

  /** For a request: resolves when the stop in flight has ended, or after stopWaitMs. */
  function untilStopped(): Promise<void> {
    if (phase !== "stopping") return Promise.resolve();
    return new Promise((resolve) => {
      const done = () => {
        waiting.delete(done);
        clearWait(timer);
        resolve();
      };
      waiting.add(done);
      const timer = setWait(done, stopWaitMs);
    });
  }

  /**
   * For the monitor's own stop, after which the server may exit: only a
   * confirmed end counts. A stop that failed is tried again until stopWaitMs.
   */
  function untilEnded(): Promise<void> {
    if (phase !== "stopping" && phase !== "failed") return Promise.resolve();
    return new Promise((resolve) => {
      let retry: unknown = null;
      const finish = () => {
        waiting.delete(check);
        clearWait(limit);
        if (retry !== null) clearWait(retry);
        resolve();
      };
      const check = () => {
        if (phase !== "failed") return finish();
        retry = setWait(() => {
          retry = null;
          settleProvider();
        }, STOP_RETRY_MS);
      };
      waiting.add(check);
      const limit = setWait(() => {
        logFailure(LOG_TAG, `the card reader had not ended after ${stopWaitMs} ms`);
        finish();
      }, stopWaitMs);
    });
  }

  /** What pauses now, as asked for. */
  const pausing = (): PausedBy[] => [
    ...(quietSinceMs === null ? [] : (["switch"] as const)),
    ...(fileHolds() ? (["file"] as const) : []),
  ];

  /**
   * The kinds that a pause of this cause ends and that have a read which has not come back yet.
   * The hold is asked only for the file: without it the hold names ordinary reads.
   */
  function openOf(by: PausedBy): HostReadKind[] {
    const isOpen = (kind: HostReadKind) => ledger.of(kind).open > 0;
    return by === "switch" ? ENDED_BY_SWITCH.filter(isOpen) : [...ENDED_BY_FILE.filter(isOpen), ...hold.open()];
  }

  /** The same of all that pauses now: what the switch ends the file ends too. */
  const stillOpen = (): HostReadKind[] => (fileHolds() ? openOf("file") : quietSinceMs === null ? [] : openOf("switch"));

  /** Only when the reader has ended and no read that this cause ends is still open; of the file not before the first look. */
  function isInForce(by: PausedBy): boolean {
    const isAsked = by === "switch" ? quietSinceMs !== null : fileHolds() && hasLooked;
    return isAsked && phase === "idle" && openOf(by).length === 0;
  }

  function quietState(): QuietState {
    if (!isPaused()) return "off";
    if (phase === "failed") return "failed";
    return phase !== "idle" || stillOpen().length > 0 ? "stopping" : "on";
  }

  function currentPaused(): HostPaused {
    const file = look === null ? "none" : fileSeen;
    const cardsStopped = phase === "idle" && MAY_ASK_CARDS.every((kind) => ledger.of(kind).open === 0);
    const atMs = now();
    const [fileEndedMs, switchEndedMs] = [pauses.lastEndMs("file", atMs), pauses.lastEndMs("switch", atMs)];
    return { switchSinceMs: quietSinceMs, fileSinceMs, file, stillOpen: stillOpen(), cardsStopped, fileEndedMs, switchEndedMs };
  }

  /**
   * Writes the list of pauses down; what fails is tried again with the next change, the next
   * request, and at the latest after the next sample that can be written.
   */
  function savePauses(): void {
    pausesUnsaved = true;
    attempt("the list of pauses was not saved", () => {
      store?.writeState(PAUSES_STATE_KEY, pauses.text());
      pausesUnsaved = false;
    });
  }

  /** Called whenever the reader or a read may have ended: from now on the pause that was asked for holds, each cause for itself. */
  function pauseInForce(): void {
    if (!running || !isPaused()) return;
    const begun = pausing().filter((by) => isInForce(by) && pauses.inForce(by, now()));
    if (begun.length > 0) savePauses();
    tellScript();
  }
  ledger.whenOneEnds(pauseInForce);
  if (look) hold.whenOneEnds(pauseInForce);

  /** Every pause by the file within what the history keeps, the oldest first, however many pauses came after it. */
  const filePauses = () => pauses.byFile(now());
  /** Asked for with every history, as the list is read only after the store was opened. */
  const stopsMs = () => filePauses().map(({ askedMs }) => askedMs);
  /** One that goes on counts until now. */
  const heldS: HeldSeconds = (fromS, toS) => {
    const nowMs = now();
    const heldMs = filePauses().reduce((sum, { askedMs, endedMs }) => {
      return sum + Math.max(0, Math.min(endedMs ?? nowMs, toS * 1000) - Math.max(askedMs, fromS * 1000));
    }, 0);
    return heldMs / 1000;
  };

  /**
   * The pauses so far. One that goes on while the switch is off has ended unseen. A switch
   * that is on without one was set before the list was kept, or could not be read: whether it
   * was in force before now is not known, so the list is complete only from now on. One that
   * is begun here is too, and is written down at once. One by the file is left to the first
   * look; where no such file is set any more, it has ended unseen too.
   */
  function recallPauses(): void {
    const atMs = now();
    let saved: string | null = null;
    pauses =
      attempt("the list of pauses could not be read", () => {
        saved = store?.readState(PAUSES_STATE_KEY) ?? null;
        return createHostPauses(saved, atMs);
      }) ?? createHostPauses(null, atMs);
    if (quietSinceMs === null) pauses.end("switch", atMs, true);
    else if (pauses.begin("switch", quietSinceMs)) pauses.completeOnlyFrom(atMs);
    if (look === null) pauses.end("file", atMs, true);
    pausesUnsaved = false;
    if (pauses.text() !== saved) savePauses();
    pausedSinceMs = heldSinceMs(atMs);
  }

  /** Since when a pause has held without a break, after a start: by the switch, by the list, and else from this start on. */
  function heldSinceMs(atMs: number): number | null {
    if (!isPaused()) return null;
    const byFileMs = fileHolds() ? pauses.openSince("file") : null;
    let sinceMs = quietSinceMs === null ? (byFileMs ?? atMs) : Math.min(quietSinceMs, byFileMs ?? Infinity);
    // One that has ended counts too when another one had begun before its end.
    const byBeginning = pauses.newest(MAX_PAUSES, atMs).sort((a, b) => b.askedMs - a.askedMs);
    for (const { askedMs, endedMs } of byBeginning) {
      if (askedMs < sinceMs && endedMs !== null && endedMs > sinceMs) sinceMs = askedMs;
    }
    return sinceMs;
  }

  /** What the host's script reads. Between the two looks that end a pause it is told already that the file is gone. */
  function stateForScript(): HostReaderState {
    const causes = pausing();
    const goingOn = pauses.newest(MAX_PAUSES, now()).find(({ by, endedMs }) => by === "file" && endedMs === null);
    const sinceMs = isEnding || !isInForce("file") ? null : (goingOn?.stoppedMs ?? null);
    const parts = deckTermParts();
    return {
      pausedByFile: sinceMs !== null,
      reader: readerForScript(),
      quiet: causes.length === 2 ? "both" : (causes[0] ?? null),
      file: isEnding ? "absent" : fileSeen,
      sinceMs,
      readerPid: ledger.reader().pid,
      stillOpen: stillOpen(),
      goesOn: HOST_PAUSE_GOES_ON.filter((kind) => !isOff(kind, parts)),
      pid: process.pid,
      writtenAtMs: now(),
    };
  }

  function readerForScript(): HostReaderState["reader"] {
    if (!provider) return "none";
    if (phase === "failed") return "cannot-stop";
    if (phase !== "idle") return phase;
    // Before the first look, and before the one that ends a pause, it is about to start.
    const isHeld = quietSinceMs !== null || (fileHolds() && hasLooked && !isEnding);
    return isHeld ? "stopped" : "starting";
  }

  /**
   * Writes the state file for the host's script, when it would say something else than it does.
   * False: that failed. It is logged once, without the path, and tried again after the next look.
   */
  function tellScript(): boolean {
    if (!stateFile || !running) return true;
    const written = attempt("the state for the host's script is not known", () => stateFile.write(stateForScript()));
    if (written?.ok === true) {
      stateFails = false;
      return true;
    }
    if (written?.ok === false && !stateFails) {
      logFailure(LOG_TAG, `the state file for the host's script could not be written${inBrackets(written.code)}`);
    }
    stateFails = true;
    return false;
  }

  /**
   * Before a look that may let reading begin: takes back a "true" of an earlier time. A script
   * writes its file first and reads the state then, and here it is the other way round, so one
   * of the two always sees the other. False: an old "true" may still stand there.
   */
  const withdrawState = () => tellScript() || (stateFile?.remove() ?? true);

  const note = (text: string) => attempt("a note was not logged", () => logNote(`[${LOG_TAG}] ${text}`));

  /** Before anything else of a start: nothing may read until the first look has answered. */
  function awaitFirstLook(): void {
    fileSeen = "unknown";
    hasLooked = false;
    fileSinceMs = null;
    isEnding = false;
    // The server has set it already, before it listened.
    hold.set("first-look");
    dropOwnFigures();
    withdrawState();
  }

  async function takeFirstLook(lookOnce: () => Promise<HostPauseLook | null>): Promise<void> {
    const run = lookRun;
    // Again, as now the switch and the list are known; the answer of this one counts.
    const isWithdrawn = withdrawState();
    // Null: one from before a stop is still under way. What it sees is about an earlier time.
    const seen = (await lookOnce()) ?? NOT_LOOKED;
    if (run !== lookRun) return;
    if (seen.file !== "absent") holdReading(seen.file, whyHeld(seen));
    else if (!isWithdrawn) holdReading("unknown", STATE_STANDS);
    // Nobody saw when the file went.
    else releaseReading(true);
  }

  const STATE_STANDS = "the state file for the host's script can be neither written nor removed";
  const whyHeld = ({ file, code }: HostPauseLook) =>
    file === "present" ? "the pause file is there" : `the pause file could not be checked${inBrackets(code)}`;

  /**
   * A look saw the file, or could not check it. All of this is one turn: nothing is awaited
   * before the programs that ask the driver have their signal. why: for the log, without a path.
   */
  function holdReading(seen: "present" | "unknown", why: string): void {
    const atMs = now();
    const begins = !fileHolds();
    const isNews = !hasLooked || fileSeen !== seen;
    const isFirst = begins || !hasLooked;
    hold.set(seen === "present" ? "host" : "unchecked");
    fileSeen = seen;
    hasLooked = true;
    let hasChanged = false;
    if (isFirst) {
      // After a restart the one of before goes on.
      hasChanged = pauses.begin("file", atMs, seen === "present");
      fileSinceMs = pauses.openSince("file") ?? atMs;
      pausedSinceMs ??= fileSinceMs;
    }
    if (seen === "present" && pauses.saw()) hasChanged = true;
    if (begins) {
      dropOwnFigures();
      // What needs a look stays open, a silent reader too: nobody looked whether it is over.
      tellWatch((each) => each.hostPauses(atMs));
      if (quietSinceMs === null) {
        error = null;
        recordsReader?.end();
      }
    }
    // A stop that failed is tried again with every look: in a host's pause nobody else asks.
    if ((begins && quietSinceMs === null) || phase === "failed") settleProvider();
    if (hasChanged) savePauses();
    pauseInForce();
    // Not "paused": the reader may still be there, and only the state file says when it is not.
    if (isNews) note(`pause asked for: ${why}`);
  }

  /** The file holds nothing back any more. unseen: it had gone before, and nobody saw when. */
  function releaseReading(unseen: boolean): void {
    const hasEnded = pauses.end("file", now(), unseen);
    fileSeen = "absent";
    hasLooked = true;
    fileSinceMs = null;
    if (quietSinceMs === null) pausedSinceMs = null;
    hold.set(null);
    if (!hasEnded) return;
    savePauses();
    note(`the pause file is gone: ${quietSinceMs === null ? "reading goes on" : "the switch still pauses the cards"}`);
  }

  /**
   * The file is gone: a second look decides, made after the state file has taken its "true"
   * back. Until then nothing begins, and the pause is told as before.
   */
  async function endHostPause(lookOnce: () => Promise<HostPauseLook | null>): Promise<void> {
    const run = lookRun;
    isEnding = true;
    if (!withdrawState()) {
      isEnding = false;
      return holdReading("unknown", STATE_STANDS);
    }
    const seen = (await lookOnce()) ?? NOT_LOOKED;
    if (run !== lookRun) return;
    isEnding = false;
    if (seen.file !== "absent") return holdReading(seen.file, whyHeld(seen));
    releaseReading(false);
    makeOwnReaders();
    if (quietSinceMs === null) {
      error = null;
      dropReading();
      settleProvider();
    }
    tellScript();
  }

  /** The turn of the look's own timer. */
  async function lookAgain(lookOnce: () => Promise<HostPauseLook | null>): Promise<void> {
    // Between the two looks that end a pause no other one begins.
    if (isEnding) return;
    const run = lookRun;
    const seen = await lookOnce();
    // Null: one is under way, and whoever began it gets what it sees.
    if (run !== lookRun || seen === null) return;
    if (seen.file !== "absent") holdReading(seen.file, whyHeld(seen));
    else if (fileHolds()) await endHostPause(lookOnce);
    else tellScript();
  }

  /** Is this kind switched off by a setting, or is the part of DeckTerm not there that makes it? */
  function isOff(kind: HostReadKind, parts: HostDeckTermParts): boolean {
    if (kind === "own-tmux") return !parts.tmux;
    if (kind === "operators") return !parts.operators;
    if (kind === "engines") return engines === "off" && mode !== "synthetic";
    if (kind === "records") return !readsRecords;
    if (kind === "slot") return !tellsSlot;
    if (kind === "groups") return groups === "off";
    if (kind === "health") return health === "off";
    if (OF_SERVICES.includes(kind)) return services === null;
    return kind === "pause-file" && look === null;
  }

  const readEveryMs: Readonly<Record<HostReadKind, number | null>> = {
    cards: intervalMs,
    "card-list": holdersEveryMs,
    // Only when a process is new, and once after a pause.
    processes: null,
    engines: holdersEveryMs,
    records: recordsEverySamples(intervalMs) * intervalMs,
    slot: slotEveryMs,
    server: intervalMs,
    flows: intervalMs,
    volumes: Math.max(VOLUMES_EVERY_MS, intervalMs),
    groups: groupsEveryMs,
    health: healthEveryMs,
    "pause-file": PAUSE_FILE_EVERY_MS,
    // In rest; with every sample while something is being done with a service.
    services: servicesEveryMs,
    // Only when somebody presses.
    "service-actions": null,
    // Made for pages, events and timers of other parts, so without a pace that could be told.
    toolbar: null,
    "process-list": null,
    "self-check": HEALTH_JOURNAL_INTERVAL_MS,
    "own-tmux": null,
    operators: null,
    "list-git": null,
  };

  function currentRead(kind: HostReadKind, parts: HostDeckTermParts): HostRead {
    const count = ledger.of(kind);
    // Their program says nothing: no read failed, but there should have been some.
    const silentSinceMs = kind === "cards" && isSilent() ? readerSinceMs() + STALE_INTERVALS * intervalMs : null;
    const failingSinceMs = count.failingSinceMs ?? silentSinceMs;
    const pausedBy = pausing().filter((by) => PAUSED_BY[by].includes(kind));
    const stateOf = (): HostRead["state"] => {
      if (isOff(kind, parts)) return "off";
      if (count.lastOutcome === "missing" || (!provider && NEED_CARDS.includes(kind))) return "not-there";
      if (pausedBy.length > 0) return "paused";
      return failingSinceMs === null ? "reading" : "failing";
    };
    const state = stateOf();
    const hasTime = kind !== "cards";
    return {
      kind,
      of: HOST_READ_SOURCES[kind],
      state,
      pausedBy: state === "paused" ? pausedBy : [],
      failingSinceMs,
      partly: count.lastOutcome === "part",
      everyMs: readEveryMs[kind],
      limitMs: READ_LIMITS_MS[kind],
      lastAtMs: count.lastAtMs,
      open: count.open,
      times: count.times,
      failures: count.failures,
      totalMs: hasTime ? tidyMs(count.totalMs) : null,
      longestMs: hasTime ? tidyMs(count.longestMs) : null,
      files: kind === "processes" ? count.files : null,
    };
  }

  /** Why there is no fresh reading; a reader that did not end comes first. */
  function currentError(): string | null {
    if (phase === "stopping") return "still stopping";
    return phase === "failed" ? "cannot stop" : error;
  }

  /** Writes the switch down; true only when it is in the file. */
  function saveQuiet(): boolean {
    const value = quietSinceMs === null ? null : String(quietSinceMs);
    const written = attempt("the quiet switch was not saved", () => {
      if (!store) return false;
      store.writeState(QUIET_STATE_KEY, value);
      return storeIsFile;
    });
    return written ?? false;
  }

  /**
   * Not every figure comes with every sample: the engines are read with the lists
   * of holders, the filesystems once a minute, the groups with every third sample or more
   * rarely, the server's health every 30 seconds.
   */
  function everyMsOf(key: string, sampledEveryMs: number): number {
    if (key.startsWith("engine.")) return Math.max(HOLDERS_MIN_INTERVAL_MS, sampledEveryMs);
    if (key.startsWith("host.vol.")) return Math.max(VOLUMES_EVERY_MS, sampledEveryMs);
    if (key.startsWith(GROUP_SERIES_PREFIX)) return groupsEverySamples(sampledEveryMs) * sampledEveryMs;
    if (key.startsWith(HEALTH_SERIES_PREFIX)) return healthEverySamples(sampledEveryMs) * sampledEveryMs;
    return sampledEveryMs;
  }

  function openStore(): void {
    try {
      store = createStore({ dir: stateDir, file, intervalMs, everyMsOf, stopsMs, now });
      const since = store.readState(QUIET_STATE_KEY);
      quietSinceMs = since === null ? null : Number(since) || now();
      storeIsFile = true;
    } catch (err) {
      logFailure(LOG_TAG, "the history file cannot be used; history is kept in memory only", err);
      // The file may have said "quiet", and starting the reader could disturb
      // what the switch was set for. So the cards stay paused until someone
      // resumes them.
      if (existsSync(join(stateDir, file))) {
        quietSinceMs = now();
        error = "the saved switch cannot be read";
      }
      attempt("the open history could not be closed", () => store?.close());
      storeIsFile = false;
      store = attempt("no history at all", () => createStore({ dir: null, intervalMs, everyMsOf, stopsMs, now })) ?? null;
    }
  }

  function openRunsRecord(): void {
    const opened = store;
    if (!opened) return;
    runsRecord =
      attempt("the record of runs could not be read", () =>
        createHostRunsRecord({
          store: opened,
          holdersEveryMs,
          now,
          usageOf: (run, untilS) =>
            attempt("what a run used could not be worked out", () =>
              hostRunUsage(opened, run.cards, run.firstSeenS, untilS, enginePortOf(run), heldS),
            ) ?? null,
          steadyOf: (run, untilS) =>
            attempt("the steady part of a run could not be worked out", () => hostRunSteady(opened, run, untilS)) ?? null,
          onChange: (kind, run, unseen) => tellWatch((each) => each.takeRun(kind, run, unseen)),
        }),
      ) ?? null;
  }

  /**
   * The runs that were recorded before there was a steady part get theirs while their
   * minutes are kept, and those without one get that written down: each is asked once.
   * What fails is left for the next start.
   */
  function fillSteady(): void {
    const left = attempt("the earlier runs could not be read", () => store?.runsWithoutSteady(STEADY_FILL_RUNS)) ?? [];
    const next = () => {
      if (left.length === 0) return;
      steadyFill = setIdle(() => {
        steadyFill = null;
        const filled = attempt("the steady part of earlier runs could not be worked out", () => {
          const batch = left.splice(0, STEADY_FILL_BATCH);
          const history = store!;
          history.saveSteady(batch.map((run) => ({ ...run, steady: hostRunSteady(history, run, knownUntilS(run)) })));
          return true;
        });
        if (filled) next();
      }, STEADY_FILL_PAUSE_MS);
    };
    next();
  }

  /** After the cards are recalled: one that was there before may be gone now. */
  function openWatch(): void {
    const opened = store;
    if (!opened) return;
    const remembered = cards.map(({ index }) => index);
    watch =
      attempt("the record of events could not be read", () =>
        createHostWatch({ store: opened, intervalMs, holdersEveryMs, healthEveryMs, servicesEveryMs, cards: remembered, now }),
      ) ?? null;
    // What is not read in this run would hold for ever.
    const unread: HostConcernKind[] = [];
    if (!provider) unread.push("card-hot", "card-gone", "card-unheld", "reader-silent");
    if (!readsEngines && provider?.id !== "synthetic") unread.push("engine-waiting");
    if (health === "off") unread.push(...HEALTH_CONCERNS);
    if (services === null) unread.push("service-down");
    tellWatch((each) => each.drop(now(), unread));
  }

  const recordsState = () => (readsRecords ? (recordsReader?.state() ?? { readAtS: null, incomplete: false }) : null);

  /**
   * The runs of a range that only a harness's records know of, newest first. While the history
   * file cannot be used, or cannot be asked which containers the monitor saw (this throws
   * then), none is told: it must not call a run unseen then.
   */
  function knownFromRecords(fromS: number, toS: number, fits: (run: HostRecordedRun) => boolean = () => true) {
    const all = (recordsReader?.recordedIn(fromS, toS) ?? []).filter(fits);
    if (!runsRecord || !storeIsFile || all.length === 0) return [];
    const seen = runsRecord.containersSeen(all.flatMap(({ container }) => container ?? []));
    return all
      .filter(({ container }) => container === null || !seen.has(container))
      .map((run) => ({ ...run, ref: refOfRun({ id: run.id }) }));
  }

  /** A seen run as it is answered: with its reference, and with the record that names its container. */
  const answerOf = (run: HostRunsRecorded["runs"][number]): HostRuns["runs"][number] => ({
    ...run,
    ref: refOfRun({ id: run.id, firstSeenS: run.firstSeenS }),
    record: recordsReader?.recordOf(run) ?? null,
  });

  function runsFromRecords(fromS: number, toS: number): Pick<HostRuns, "recorded" | "recordedTruncated"> {
    const newestFirst =
      attempt("the runs known from their records alone could not be worked out", () => knownFromRecords(fromS, toS)) ?? [];
    return {
      recorded: newestFirst.slice(0, MAX_RECORDED).reverse(),
      recordedTruncated: newestFirst.length > MAX_RECORDED,
    };
  }

  return {
    mode,

    async start() {
      if (mode === "off" || running) return;
      running = true;
      const run = ++lookRun;
      error = null;
      ledger.restart();
      if (look) awaitFirstLook();
      openStore();
      recallPauses();
      openRunsRecord();
      recallCards();
      openWatch();
      // Nothing is read for now, and what is open is told all the same.
      if (look) tellWatch((each) => each.hostPauses(now()));
      prune();
      fillSteady();
      if (look) {
        await takeFirstLook(look);
        // A stop may have come meanwhile, and another start after it.
        if (run !== lookRun) return;
      }
      // In a pause by the file they are made at its end.
      if (!fileHolds()) makeOwnReaders();
      if (mode === "auto") {
        if (runRecords !== null) recordsReader = createRecords({ root: runRecords, now, setTimer, clearTimer, ledger });
      } else {
        recordsReader = createSyntheticRunRecords(now, ledger);
      }
      familySeries = createFamilyRecord();
      familyLabels = createFamilyLabels();
      sampleHost();
      repeats = [setRepeat(sampleHost, intervalMs), setRepeat(prune, PRUNE_EVERY_MS)];
      if (look) {
        const turn = () =>
          // Without the error, whose text could name the file.
          void lookAgain(look).catch(() => logFailure(LOG_TAG, "what a look at the pause file said was not carried out"));
        repeats.push(setRepeat(turn, PAUSE_FILE_EVERY_MS));
      }
      expectedSinceMs = now();
      settleProvider();
      pauseInForce();
      tellScript();
    },

    async stop() {
      if (!running) {
        // Stopped already, but the reader may still be there.
        settleProvider();
        return untilEnded();
      }
      running = false;
      // First of all, and before anything is awaited: a process that exits right
      // after this call has already sent its reader the signal.
      settleProvider();
      // What a look says from now on is dropped. A pause by the file goes on in the list, for
      // the next start to decide, and the hold stays: a request in this moment must not read.
      lookRun++;
      isEnding = false;
      if (stateFile && !stateFile.remove()) logFailure(LOG_TAG, "the state file for the host's script could not be removed");
      for (const timer of repeats) clearRepeat(timer);
      repeats = [];
      if (steadyFill !== null) clearWait(steadyFill);
      steadyFill = null;
      dropVolumes();
      dropGroups();
      dropHealth();
      dropSlot();
      dropRecords();
      attempt("the last of the runs was not saved", () => runsRecord?.flush());
      runsRecord = null;
      attempt("the last of the events was not saved", () => watch?.flush());
      watch = null;
      // It begins to wait now, beside the services: together they take no longer than the longer one.
      const ended = untilEnded();
      // What the host's helper is still asked counts here too, so its end comes before the last counts.
      if (services) await services.stop();
      // The reads that ended since the last sample.
      recordWithCounts(now(), {});
      const closing = store;
      store = null;
      attempt("the history file was not closed", () => closing?.close());
      await ended;
    },

    summary({ mayQuiet }) {
      if (mode === "off") return { enabled: false };
      return {
        enabled: true,
        provider: provider?.id ?? "none",
        quiet: isPaused(),
        quietState: quietState(),
        quietSinceMs: pausedSinceMs,
        paused: currentPaused(),
        intervalMs,
        atMs: gpusAtMs,
        stale: isSilent(),
        error: currentError(),
        gpus: latest.gpus.map(({ tempMarginC, ...gpu }) => ({
          ...gpu,
          tempLimitC: tempLimitOf({ ...gpu, tempMarginC }),
        })),
        totals: totalsOf(latest.gpus),
        host: latest.host ?? NO_HOST_READING,
        volumes: currentVolumes(),
        groups: currentGroups(),
        health: currentHealth(),
        holders: currentHolders(),
        engines: currentEngines(),
        watch: watch?.now() ?? null,
        ...(tellsSlot && { slot: currentSlot() }),
        ...(services && { services: services.summary(now()) }),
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

    historySpan(keys, fromS, toS) {
      const info = (key: string) => hostSeriesInfo(key, latest);
      return attempt("history could not be read", () => store?.span(keys, fromS, toS, info)) ?? null;
    },

    runs(rangeS) {
      const toS = Math.floor(now() / 1000);
      const whole = { fromS: toS - rangeS, toS };
      // Without the record nothing is known of the range, which is not "no run".
      const answer = attempt("the runs could not be read", () => runsRecord?.query(rangeS)) ?? {
        ...whole,
        runs: [],
        truncated: false,
        unknown: [whole],
      };
      return {
        ...answer,
        runs: answer.runs.map(answerOf),
        records: recordsState(),
        ...runsFromRecords(answer.fromS, answer.toS),
      };
    },

    run(ref) {
      type Found = { beganAtS: number | null } & Pick<HostRuns, "runs" | "recorded">;
      const look = (): HostOneRun | null => {
        const known = runsRecord;
        if (!known) return null;
        const records = recordsState();
        // Another run with this reference could be known from its record alone, or a record
        // could lead to a newer one. Records of which only some could be read are no reason:
        // the answer says so itself.
        if (records !== null && records.readAtS === null) return null;
        const seen = known.find(({ id, firstSeenS }) => refOfRun({ id, firstSeenS }) === ref);
        const fits = ({ id }: HostRecordedRun) => refOfRun({ id }) === ref;
        const recorded = knownFromRecords(-Infinity, Infinity, fits);
        // An address made from a record outlives the moment in which its container is seen.
        for (const { container } of (recordsReader?.recordedIn(-Infinity, Infinity) ?? []).filter(fits)) {
          const run = container === null ? null : known.newestOfContainer(container);
          if (run && !seen.some(({ id, firstSeenS }) => id === run.id && firstSeenS === run.firstSeenS)) seen.push(run);
        }
        // The one that began later comes first. Of a record without a start the end counts,
        // and one without any time is the oldest.
        const found = [
          ...seen.map((run): Found => ({ beganAtS: run.firstSeenS, runs: [answerOf(run)], recorded: [] })),
          ...recorded.map((run): Found => ({ beganAtS: run.startedAtS ?? run.endedAtS, runs: [], recorded: [run] })),
        ].sort((a, b) => (b.beganAtS ?? 0) - (a.beganAtS ?? 0));
        const newest = found[0];
        if (!newest && !storeIsFile) return null;
        const toS = Math.floor(now() / 1000);
        // A clock that was set back, or another one in the record: a run may begin after now.
        const fromS = Math.min(newest?.beganAtS ?? toS, toS);
        return {
          fromS,
          toS,
          runs: newest?.runs ?? [],
          truncated: false,
          unknown: known.unreadIn(fromS, toS),
          records,
          recorded: newest?.recorded ?? [],
          recordedTruncated: false,
          unique: found.length < 2,
        };
      };
      return attempt("the run of a reference could not be looked up", look) ?? null;
    },

    events(rangeS) {
      const toS = Math.floor(now() / 1000);
      const whole = { fromS: toS - rangeS, toS };
      const answer = attempt("the events could not be read", () => watch?.query(rangeS)) ?? {
        ...whole,
        concerns: [],
        happenings: [],
        truncated: false,
        unknown: [whole],
      };
      // Without cards there is nothing that could have been read.
      if (!provider) return { ...answer, holdersUnread: [] };
      const unread = attempt("when the holders were read is not known", () =>
        runsRecord?.unreadIn(answer.fromS, answer.toS),
      );
      return { ...answer, holdersUnread: unread ?? [whole] };
    },

    energy(edges, cards) {
      const atMs = now();
      // Up to the newest sample while the next one is not overdue: the seconds since
      // then are not missing. After a pause or a silence it is now.
      const sampled = gpusAtMs !== null && gpusAtMs <= atMs && atMs - gpusAtMs < 2 * intervalMs;
      const [atS, untilS] = [atMs, sampled ? gpusAtMs! : atMs].map((ms) => Math.floor(ms / 1000)) as [number, number];
      return (
        attempt("the energy could not be read", () => store && hostEnergy(store, edges, cards, atS, untilS, heldS)) ??
        // Without the history nothing is known of any stretch.
        hostEnergy({ figuresIn: () => new Map() }, edges, cards, atS, untilS, heldS)
      );
    },

    reads() {
      const atMs = now();
      const { pid, startedAtMs, starts } = ledger.reader();
      const parts = deckTermParts();
      return {
        atMs,
        sinceMs: ledger.sinceMs(),
        example: mode === "synthetic",
        quietState: quietState(),
        paused: currentPaused(),
        operatorAlerts: parts.operatorAlerts,
        reads: HOST_READ_KINDS.filter(isTold).map((kind) => currentRead(kind, parts)),
        // The example has no such program: nothing would ever have a number.
        cardReader: provider && provider.id !== "synthetic" ? { pid, startedAtMs, intervalMs, starts } : null,
        pauses: pauses.newest(PAUSES_TOLD, atMs),
      };
    },

    readsWindow(fromS, toS) {
      const look = (): HostReadsWindow | null => {
        if (!store) return null;
        const { sums, othersCounted, ...counted } = store.readsBetween(fromS, toS);
        const atMs = now();
        // What lies ahead is not known: neither that nothing is paused in it, nor that a pause goes on.
        const pausesToS = Math.min(toS, Math.floor(atMs / 1000));
        const { pauses: touching, cut } = pauses.touching(fromS * 1000, pausesToS * 1000, atMs);
        const counts = countsOfWindow(sums, counted.sampledS > 0, othersCounted);
        // What was counted while the part was on is told also after it was switched off.
        const reads = counts.reads.filter(({ kind, times }) => isTold(kind) || (times ?? 0) > 0);
        return { ...counted, ...counts, reads, pauses: touching, pausesToS, pausesCut: cut };
      };
      return attempt("the counts of the reads could not be read", look) ?? null;
    },

    async setQuiet(quiet) {
      let saved = false;
      // Decided in the turn that would change the switch, so that no look comes between. The
      // switch stays as it is, also when it is on: the file alone would refuse all the same.
      const isRefused = !quiet && fileHolds();
      if (running && !isRefused) {
        if (quiet !== (quietSinceMs !== null)) {
          const atMs = now();
          quietSinceMs = quiet ? atMs : null;
          // The file does not hold when the switch goes off, and may when it goes on.
          pausedSinceMs = quiet ? (pausedSinceMs ?? atMs) : null;
          if (quiet) pauses.begin("switch", atMs);
          else pauses.end("switch", atMs);
          error = null;
          if (!quiet) dropReading();
          else {
            recordsReader?.end();
            // Nobody expects an answer during a pause. In the host's pause this holds too, though the
            // file alone leaves such a concern open: the switch is a person's own word that no answer
            // is expected, also after the host's pause has ended.
            tellWatch((each) => each.drop(now(), ["reader-silent"]));
          }
        }
        // Written on every call, so that asking again repairs a failed write.
        saved = saveQuiet();
        savePauses();
        settleProvider();
        pauseInForce();
        tellScript();
        await untilStopped();
      }
      // requested and saved are this request's own; the rest is the state now,
      // which a newer request may have changed during the wait.
      return {
        requested: quiet,
        saved,
        quiet: isPaused(),
        quietState: quietState(),
        quietSinceMs: pausedSinceMs,
        refused: isRefused ? "paused_by_host" : null,
        paused: currentPaused(),
      };
    },

    pauseCause,
    services: () => services,
  };
}
