// Example cards for the host monitor (DECKTERM_HOST_MONITOR=synthetic), in an
// example server with disks, a network, those who use it and a health of its own.
//
// The figures are a fixed function of time: a cycle of 20 minutes in which the
// cards idle, load a model, serve it and cool down. The same moment always
// gives the same figures, so tests and browser tests have fixed data, and the
// monitor can be developed and shown on a machine without cards. The cycles differ a
// little, in a fixed order of ten, so that runs can be compared with each other.

import { volumeId } from "./host-monitor-disks";
import { enginePortOf } from "./host-monitor-engines";
import { groupFamily, type GroupReading } from "./host-monitor-groups";
import type { HostReadsLedger } from "./host-monitor-reads";
import { overlapping, type RunRecordsReader } from "./host-monitor-records";
import type {
  GpuProvider,
  GpuReading,
  HostEngineFigures,
  HostFlows,
  HostGroup,
  HostHealth,
  HostHolder,
  HostHolders,
  HostReadKind,
  HostReading,
  HostRecordedRun,
  HostRun,
  HostRunRecord,
  HostSlot,
  HostVolumes,
} from "./host-monitor-types";

export const SYNTHETIC_CYCLE_MS = 20 * 60_000;

const MINUTE_MS = 60_000;
const LOAD_FROM_MS = 3 * MINUTE_MS;
const SERVE_FROM_MS = 5 * MINUTE_MS;
const COOL_FROM_MS = 16 * MINUTE_MS;

const MIB = 1024 ** 2;
const MEMORY_TOTAL_MIB = 48 * 1024;
const MEMORY_HELD_MIB = 0.85 * MEMORY_TOTAL_MIB;
const POWER_LIMIT_W = 300;
const SLOWDOWN_C = 90;
const IDLE_C = 35;
const LOADED_C = 42;
/** At the end of the serving time the first card gets this hot within half a minute: something needs a look. */
const HOT_C = 87;
const HOT_FROM_MS = 13.5 * MINUTE_MS;
const HOT_WITHIN_MS = MINUTE_MS / 2;

/** What the example engine writes in a second for every percent its cards are busy. */
const TOKENS_PER_PERCENT = 24;

// The cards differ while they serve, so that "one card at 100 %" and "all at
// 25 %" can be told apart on the page. Further cards repeat these four.
const SERVING = [
  { util: 94, powerW: 294, tempC: 75 },
  { util: 88, powerW: 278, tempC: 71 },
  { util: 55, powerW: 190, tempC: 62 },
  { util: 25, powerW: 115, tempC: 54 },
] as const;

/**
 * What differs from one cycle to the next, over and over in this order: how many
 * requests the vLLM example may take at once, as if two settings were tried in turns
 * mixed in time, and the factors of what it writes and reads and of what the cards
 * draw while they serve. The runs of one setting scatter a little, and one cycle in
 * ten is well apart.
 */
const CYCLE_KINDS = [
  { maxNumSeqs: "128", tokens: 1, power: 1 },
  { maxNumSeqs: "256", tokens: 1.042, power: 1.006 },
  { maxNumSeqs: "256", tokens: 1.049, power: 1.009 },
  { maxNumSeqs: "128", tokens: 0.994, power: 0.997 },
  { maxNumSeqs: "256", tokens: 1.037, power: 1.004 },
  { maxNumSeqs: "128", tokens: 1.006, power: 1.002 },
  { maxNumSeqs: "128", tokens: 0.82, power: 0.88 },
  { maxNumSeqs: "256", tokens: 1.045, power: 1.007 },
  { maxNumSeqs: "128", tokens: 0.998, power: 0.999 },
  { maxNumSeqs: "256", tokens: 1.052, power: 1.01 },
] as const;

/** A fixed pseudo-random number from -1 to 1 for a second, a card and a figure. */
function jitter(second: number, card: number, figure: number): number {
  let h = (second % 0x7fffffff) ^ Math.imul(card + 1, 0x9e3779b1) ^ Math.imul(figure + 1, 0x85ebca6b);
  h = Math.imul(h ^ (h >>> 16), 0x7feb352d);
  h = Math.imul(h ^ (h >>> 15), 0x297a2d39);
  h ^= h >>> 16;
  return ((h >>> 0) / 0xffffffff) * 2 - 1;
}

const clamp = (value: number, low: number, high: number) =>
  Math.min(high, Math.max(low, value));

const idleMibOf = (card: number) => 320 + 20 * (card % SERVING.length);

const cycleMsOf = (atMs: number) =>
  ((atMs % SYNTHETIC_CYCLE_MS) + SYNTHETIC_CYCLE_MS) % SYNTHETIC_CYCLE_MS;

const cycleNumberOf = (atMs: number) => Math.floor(atMs / SYNTHETIC_CYCLE_MS);
const cycleKindOf = (atMs: number) => CYCLE_KINDS.at(cycleNumberOf(atMs) % CYCLE_KINDS.length)!;

/** How much hotter than usual a card is once the time has come. */
const extraHeatOf = (card: number) =>
  card % SERVING.length === 0 ? HOT_C - SERVING[0].tempC : 0;

/** What a card would show without jitter, at a moment of the cycle; powerFactor: that of the cycle. */
function baseFigures(cycleMs: number, card: number, powerFactor: number) {
  const serving = SERVING[card % SERVING.length]!;
  const idleMib = idleMibOf(card);
  if (cycleMs < LOAD_FROM_MS) {
    return { util: 0, memoryMib: idleMib, powerW: 30, tempC: IDLE_C };
  }
  if (cycleMs < SERVE_FROM_MS) {
    const part = (cycleMs - LOAD_FROM_MS) / (SERVE_FROM_MS - LOAD_FROM_MS);
    return {
      util: 8,
      memoryMib: idleMib + (MEMORY_HELD_MIB - idleMib) * part,
      powerW: 75,
      tempC: IDLE_C + (LOADED_C - IDLE_C) * part,
    };
  }
  if (cycleMs < COOL_FROM_MS) {
    const part = (cycleMs - SERVE_FROM_MS) / (COOL_FROM_MS - SERVE_FROM_MS);
    return {
      util: serving.util,
      memoryMib: MEMORY_HELD_MIB,
      powerW: serving.powerW * powerFactor,
      tempC:
        LOADED_C +
        (serving.tempC - LOADED_C) * (1 - Math.exp(-5 * part)) +
        extraHeatOf(card) * clamp((cycleMs - HOT_FROM_MS) / HOT_WITHIN_MS, 0, 1),
    };
  }
  const part = (cycleMs - COOL_FROM_MS) / (SYNTHETIC_CYCLE_MS - COOL_FROM_MS);
  return {
    util: 0,
    memoryMib: idleMib,
    powerW: 30 + 30 * Math.exp(-5 * part),
    tempC: IDLE_C + (serving.tempC + extraHeatOf(card) - IDLE_C) * Math.exp(-5 * part),
  };
}

/** What a card reads at a moment, from what it would show without jitter. */
function readingOf(atMs: number, index: number, base: ReturnType<typeof baseFigures>) {
  const second = Math.floor(atMs / 1000);
  const busy = base.util > 0;
  const util = busy ? clamp(Math.round(base.util + 6 * jitter(second, index, 0)), 0, 100) : 0;
  const powerW = base.powerW + (base.powerW > 100 ? 10 : 1.5) * jitter(second, index, 1);
  const tempC = Math.round(base.tempC + 0.8 * jitter(second, index, 2));
  return {
    index,
    name: "Example GPU 48GB",
    utilPercent: util,
    memoryUsedBytes: Math.round(base.memoryMib) * MIB,
    memoryTotalBytes: MEMORY_TOTAL_MIB * MIB,
    powerW: Math.round(powerW * 100) / 100,
    powerLimitW: POWER_LIMIT_W,
    tempC,
    tempMarginC: SLOWDOWN_C - tempC,
  };
}

/** The example cards at one moment: the same time gives the same figures. */
export function syntheticGpuReadings(atMs: number, cards = 4): GpuReading[] {
  const cycleMs = cycleMsOf(atMs);
  const { power } = cycleKindOf(atMs);
  return Array.from({ length: Math.max(0, Math.floor(cards)) }, (_, index) =>
    readingOf(atMs, index, baseFigures(cycleMs, index, power)),
  );
}

/** Until when the example's runs hold their cards; null at a time at which they hold none. */
export function syntheticRunsUntil(atMs: number): number | null {
  const cycleMs = cycleMsOf(atMs);
  return cycleMs >= LOAD_FROM_MS && cycleMs < COOL_FROM_MS ? atMs - cycleMs + COOL_FROM_MS : null;
}

type ExampleHolder = Omit<HostHolder, "id" | "container" | "startedAtS" | "cards"> & {
  /** The first digits of a container's id, the number of the cycle follows; null for a plain process. */
  containerPrefix: string | null;
  cards: number[];
};

const EXAMPLE_HOLDERS: ExampleHolder[] = [
  {
    kind: "container",
    containerPrefix: "0a1b",
    account: "root",
    own: false,
    engine: "vLLM",
    model: "example-org/example-model-70b",
    program: "vllm",
    settings: [
      { name: "tensor-parallel-size", value: "2" },
      { name: "max-model-len", value: "32768" },
      { name: "gpu-memory-utilization", value: "0.90" },
      // Another one with every cycle, see CYCLE_KINDS.
      { name: "max-num-seqs", value: "128" },
      { name: "port", value: "8000" },
    ],
    enginePort: 8000,
    enginePage: true,
    cards: [0, 1],
  },
  {
    kind: "container",
    containerPrefix: "1b2c",
    account: "root",
    own: false,
    engine: "llama.cpp",
    model: "example-model-q4.gguf",
    program: "llama-server",
    settings: [
      { name: "ctx-size", value: "8192" },
      { name: "n-gpu-layers", value: "99" },
      { name: "parallel", value: "4" },
      { name: "port", value: "8001" },
    ],
    enginePort: 8001,
    enginePage: true,
    cards: [2],
  },
  {
    kind: "process",
    containerPrefix: null,
    account: "demo",
    own: true,
    engine: null,
    model: null,
    program: "python",
    settings: [],
    enginePort: null,
    enginePage: false,
    cards: [3],
  },
];

/**
 * Who holds the example cards at one moment: a card has a holder while its
 * figures show more memory than when it idles. Further cards repeat the four.
 * Every cycle has containers and a process of its own, as if they were started
 * anew: their ids carry the number of the cycle, and one setting is the cycle's own.
 */
export function syntheticHolders(atMs: number, cards = 4): HostHolder[] {
  const held = syntheticGpuReadings(atMs, cards).filter(
    (gpu) => gpu.memoryUsedBytes! > idleMibOf(gpu.index) * MIB,
  );
  const startedAtS = Math.floor((atMs - cycleMsOf(atMs) + LOAD_FROM_MS) / 1000);
  const cycle = cycleNumberOf(atMs);
  const { maxNumSeqs } = cycleKindOf(atMs);
  return EXAMPLE_HOLDERS.map(({ containerPrefix, ...example }) => {
    const container =
      containerPrefix && containerPrefix + (cycle >>> 0).toString(16).padStart(8, "0");
    return {
      ...example,
      id: container ? `c:${container.padEnd(64, "0")}` : `p:4242:${startedAtS}`,
      container,
      startedAtS,
      settings: example.settings.map(({ name, value }) => ({ name, value: name === "max-num-seqs" ? maxNumSeqs : value })),
      cards: held
        .filter((gpu) => example.cards.includes(gpu.index % SERVING.length))
        .map((gpu) => ({ index: gpu.index, memoryUsedBytes: gpu.memoryUsedBytes, processes: 1 })),
    };
  }).filter((holder) => holder.cards.length > 0);
}

/** Two values of one setting that the first engine does not show, tried in turns by an example harness. */
const RECORD_AXIS = "batch-size";
const RECORD_KINDS = [
  { value: "8", tokensPerS: 1_900, firstTokenS: 0.42 },
  { value: "16", tokensPerS: 2_060, firstTokenS: 0.39 },
] as const;
const WARM_UP_EVERY = 7;

/** What the example harness wrote about a run of the first example engine; null for any other run. */
export function syntheticRunRecord({ id, kind }: Pick<HostRun, "id" | "kind">): HostRunRecord | null {
  const number = /^c:0a1b([0-9a-f]{8})0{52}$/.exec(id)?.[1];
  if (kind !== "container" || number === undefined) return null;
  const cycle = Number.parseInt(number, 16);
  const { value, tokensPerS, firstTokenS } = RECORD_KINDS[cycle % 2]!;
  // Beside all that has a jitter of its own by the second.
  const about = (figure: number, place: number) => figure * (1 + 0.015 * jitter(cycle, SERVING.length + 40, place));
  return {
    label: `${value}-${String(Math.floor(cycle / 2) % 100).padStart(2, "0")}`,
    kind: cycle % WARM_UP_EVERY === 0 ? "warm-up" : "measured",
    final: true,
    valid: true,
    why: [],
    marks: [],
    axis: RECORD_AXIS,
    value,
    reference: value === RECORD_KINDS[0].value,
    numbers: [
      { name: "tokens_per_s", value: Math.round(about(tokensPerS, 0) * 10) / 10 },
      { name: "first_token_s", value: Math.round(about(firstTokenS, 1) * 1_000) / 1_000 },
    ],
  };
}

/** Every so often the example harness has two newer runs that never showed on a card. */
const UNSEEN_EVERY_MS = 6 * 60 * MINUTE_MS;
/** How long before that they began and ended: never within the last hour. */
const UNSEEN_RUNS = [
  {
    containerPrefix: "2c3d",
    fromMs: 100 * MINUTE_MS,
    toMs: 82 * MINUTE_MS,
    over: { label: "32-01", valid: true, why: [], numbers: [{ name: "tokens_per_s", value: 2_148.6 }, { name: "first_token_s", value: 0.371 }] },
  },
  {
    containerPrefix: "3d4e",
    fromMs: 78 * MINUTE_MS,
    toMs: 64 * MINUTE_MS,
    over: { label: "32-02", valid: false, why: ["fewer requests were answered than planned"], numbers: [{ name: "tokens_per_s", value: 1_312.4 }] },
  },
];

/** The two newest runs of the example harness that no example run joins. */
export function syntheticRecordedRuns(atMs: number): HostRecordedRun[] {
  const turn = Math.floor(atMs / UNSEEN_EVERY_MS);
  return UNSEEN_RUNS.map(({ containerPrefix, fromMs, toMs, over }) => {
    const container = containerPrefix + (turn >>> 0).toString(16).padStart(8, "0");
    return {
      id: `r:c:${container}`,
      startedAtS: (turn * UNSEEN_EVERY_MS - fromMs) / 1000,
      endedAtS: (turn * UNSEEN_EVERY_MS - toMs) / 1000,
      container,
      record: { kind: "measured", final: true, marks: [], axis: RECORD_AXIS, value: "32", reference: false, ...over },
    };
  });
}

/** The example's cards are reserved anew every so often, each time with some time before and after it. */
const SLOT_EVERY_MS = 4 * 60 * MINUTE_MS;
const SLOT_MARGIN_MS = 40 * MINUTE_MS;

/**
 * Who has reserved the example cards: whoever measures with the two example engines, on their
 * cards. The process on the last card is no part of it, so one card is in use outside the
 * reservation. It always began some time ago and goes on for some time.
 */
export function syntheticSlot(atMs: number): HostSlot {
  const turnMs = Math.floor(atMs / SLOT_EVERY_MS) * SLOT_EVERY_MS;
  return {
    taken: true,
    who: "lab",
    job: "Batch sizes of the example engines",
    sinceMs: turnMs - SLOT_MARGIN_MS,
    untilMs: turnMs + SLOT_EVERY_MS + SLOT_MARGIN_MS,
    cards: [0, 1, 2],
    readAtMs: atMs,
  };
}

/** A turn of the example is counted as the read it stands for, though nothing is read. */
export function exampleTurn<T>(ledger: HostReadsLedger | undefined, kind: HostReadKind, make: () => T): T {
  const read = ledger?.begin(kind);
  try {
    const made = make();
    read?.end("whole");
    return made;
  } catch (err) {
    read?.end("failed");
    throw err;
  }
}

/** Stands where the reader of a folder stands on a real server; no folder is read. */
export function createSyntheticRunRecords(now: () => number, ledger?: HostReadsLedger): RunRecordsReader {
  let readAtS: number | null = null;
  return {
    async read() {
      ledger?.begin("records").end("whole");
      readAtS = Math.floor(now() / 1000);
    },
    end() {},
    recordOf: syntheticRunRecord,
    recordedIn: (fromS, toS) => overlapping(syntheticRecordedRuns(now()), fromS, toS),
    state: () => ({ readAtS, incomplete: false }),
  };
}

/**
 * What the engines among the example holders would say on their pages. Nothing is
 * asked: like the cards' figures these are a fixed function of time. Only an
 * engine that is read on a real server has any, and only while it serves.
 */
export function syntheticEngineFigures({ atMs, list }: HostHolders): HostEngineFigures[] {
  const cycleMs = cycleMsOf(atMs);
  if (cycleMs < SERVE_FROM_MS || cycleMs >= COOL_FROM_MS) return [];
  const second = Math.floor(atMs / 1000);
  const { tokens } = cycleKindOf(atMs);
  const servedS = Math.floor((cycleMs - SERVE_FROM_MS) / 1000);
  // From 0 at both ends of the serving time to 1 in its middle.
  const peak = Math.sin((Math.PI * (cycleMs - SERVE_FROM_MS)) / (COOL_FROM_MS - SERVE_FROM_MS));
  return list.flatMap((holder) => {
    const port = enginePortOf(holder);
    if (port === null || holder.cards.length === 0) return [];
    const indexes = holder.cards.map((card) => card.index);
    const gpus = syntheticGpuReadings(atMs, Math.max(...indexes) + 1);
    const meanOf = (utilOf: (index: number) => number) =>
      indexes.reduce((sum, index) => sum + utilOf(index), 0) / indexes.length;
    const busy = meanOf((index) => gpus[index]!.utilPercent!);
    // Without the jitter, so that the count depends on the moment alone.
    const steady = meanOf((index) => SERVING[index % SERVING.length]!.util);
    const about = (value: number, spread: number, figure: number) =>
      Math.round((value + spread * jitter(second, port, figure)) * 100) / 100;
    const requestsWaiting = Math.max(0, Math.round(about(20 * (peak - 0.8), 1, 0)));
    return [
      {
        holderId: holder.id,
        port,
        atMs,
        requestsRunning: Math.round(about(busy / 4, 1, 1)),
        requestsWaiting,
        tokensOutPerS: TOKENS_PER_PERCENT * tokens * busy,
        tokensInPerS: about(70 * tokens * busy, 4 * busy, 2),
        firstTokenS: about(0.25 + 0.1 * requestsWaiting, 0.03, 3),
        cachePercent: about(30 + 45 * peak, 2, 4),
        tokensOutTotal: Math.round(TOKENS_PER_PERCENT * tokens * steady * servedS),
        // Nothing is read, so there is no read before.
        tokensOutGrowth: null,
      },
    ];
  });
}

const GIB = 1024 ** 3;
/** One example volume fills up over this time, is cleared, and begins again. */
const FILLING_MS = 24 * 60 * MINUTE_MS;
// kept: the share an ordinary account cannot use, as some file systems have one.
const EXAMPLE_VOLUMES = [
  { mount: "/", totalGib: 440, kept: 0.05, used: () => 0.41 },
  { mount: "/data", totalGib: 7_300, kept: 0, used: (day: number) => 0.62 + 0.24 * day },
  { mount: "/mnt/models", totalGib: 3_600, kept: 0, used: () => 0.55 },
];

/** How full the example volumes are at one moment. */
export function syntheticVolumes(atMs: number): HostVolumes {
  const day = (((atMs % FILLING_MS) + FILLING_MS) % FILLING_MS) / FILLING_MS;
  const list = EXAMPLE_VOLUMES.map(({ mount, totalGib, kept, used }) => {
    const totalBytes = totalGib * GIB;
    const usedBytes = Math.round((totalBytes * used(day)) / MIB) * MIB;
    const fillPercent = Math.round((usedBytes / (totalBytes * (1 - kept))) * 10_000) / 100;
    return { id: volumeId(mount), mount, totalBytes, usedBytes, fillPercent };
  });
  return { atMs, list };
}

/**
 * What goes to the example disks and over the example network: the model is
 * read while the cards load it, and its answers go out while they serve.
 */
export function syntheticFlows(atMs: number): HostFlows {
  const second = Math.floor(atMs / 1000);
  const cycleMs = cycleMsOf(atMs);
  const loading = cycleMs >= LOAD_FROM_MS && cycleMs < SERVE_FROM_MS;
  const serving = cycleMs >= SERVE_FROM_MS && cycleMs < COOL_FROM_MS;
  const modelMib = SERVING.reduce((sum, _, card) => sum + MEMORY_HELD_MIB - idleMibOf(card), 0);
  const modelBytesPerS = (modelMib * MIB) / ((SERVE_FROM_MS - LOAD_FROM_MS) / 1000);
  // Beside the cards, whose jitter has the numbers from 0.
  const about = (value: number, figure: number) =>
    Math.round(value * (1 + 0.2 * jitter(second, SERVING.length, figure)));
  return {
    diskReadBytesPerS: loading ? about(modelBytesPerS, 0) : 0,
    diskWrittenBytesPerS: about(160 * 1024, 1),
    netReceivedBytesPerS: about((serving ? 90 : 6) * 1024, 2),
    netSentBytesPerS: about((serving ? 420 : 9) * 1024, 3),
  };
}

/** idleC: while the cards idle; warmsC: how much warmer it gets while they serve. */
const EXAMPLE_SENSORS = [
  { id: "cpu-0", kind: "cpu", name: "CPU 1", idleC: 43, warmsC: 16, limitC: null },
  { id: "cpu-1", kind: "cpu", name: "CPU 2", idleC: 41, warmsC: 13, limitC: null },
  { id: "nvme-nvme0", kind: "nvme", name: "NVMe nvme0", idleC: 37, warmsC: 6, limitC: 84.85 },
  { id: "nvme-nvme1", kind: "nvme", name: "NVMe nvme1", idleC: 39, warmsC: 8, limitC: 84.85 },
  { id: "nvme-nvme2", kind: "nvme", name: "NVMe nvme2", idleC: 35, warmsC: 5, limitC: 79.85 },
  { id: "nic-0", kind: "nic", name: "Network card 1", idleC: 52, warmsC: 9, limitC: 105 },
] as const;

/** What the example server reports about itself: everything is in order. */
export function syntheticHealth(atMs: number): HostHealth {
  const second = Math.floor(atMs / 1000);
  const cycleMs = cycleMsOf(atMs);
  const loading = cycleMs >= LOAD_FROM_MS && cycleMs < SERVE_FROM_MS;
  const serving = cycleMs >= SERVE_FROM_MS && cycleMs < COOL_FROM_MS;
  // Beside the groups, whose jitter has the numbers before.
  const wobble = (place: number) => jitter(second, SERVING.length + 20 + place, 0);
  // The air behind the cards: as warm as the second one, from 0 to 1.
  const warmth = (baseFigures(cycleMs, 1, 1).tempC - IDLE_C) / (SERVING[1].tempC - IDLE_C);
  const share = (percent: number, place: number) =>
    Math.round(percent * (1 + 0.15 * wobble(EXAMPLE_SENSORS.length + place)) * 100) / 100;
  return {
    atMs,
    incomplete: false,
    temperatures: EXAMPLE_SENSORS.map(({ idleC, warmsC, ...sensor }, place) => ({
      ...sensor,
      celsius: Math.round((idleC + warmsC * warmth + 0.6 * wobble(place)) * 10) / 10,
    })),
    arrays: [{ name: "md0", level: "raid1", devices: 2, missing: 0, running: true, action: "idle", progress: null }],
    memoryErrors: { corrected: 0, uncorrected: 0 },
    pressure: {
      cpu: { some: share(serving ? 2.4 : 0.5, 0) },
      memory: { some: share(0.3, 1), full: share(0.1, 2) },
      io: { some: share(loading ? 6.5 : 0.4, 3), full: share(loading ? 4 : 0.2, 4) },
    },
  };
}

const PROCESSORS = 64;
const SERVER_MEMORY_BYTES = 512 * GIB;
/** What the example system holds itself, beside its groups. */
const SYSTEM_MEMORY_BYTES = 9 * GIB;
/** Once in a cycle, while the cards cool: a build that takes many processors for a minute. */
const BUILD_FROM_MS = 18 * MINUTE_MS;
const BUILD = { busy: 8, memoryGib: 6, tasks: 48 };

type ExampleGroup = Pick<HostGroup, "kind" | "label"> & {
  /** Its folder's name, where that is not the label. */
  name?: string;
  /** Its number for the jitter: no figure jumps when a container comes or goes. */
  place: number;
  busy: number;
  memoryGib: number;
  tasks: number;
};
const EXAMPLE_ACCOUNTS: ExampleGroup[] = [
  { kind: "account", name: "user-1000.slice", label: "dev", place: 1, busy: 0.9, memoryGib: 14, tasks: 96 },
  { kind: "account", name: "user-1001.slice", label: "lab", place: 2, busy: 0.35, memoryGib: 6.5, tasks: 31 },
];
const EXAMPLE_SERVICES: ExampleGroup[] = [
  { kind: "service", label: "docker.service", place: 3, busy: 0.06, memoryGib: 0.3, tasks: 41 },
  { kind: "service", label: "ssh.service", place: 4, busy: 0.003, memoryGib: 0.02, tasks: 1 },
  { kind: "service", label: "web.service", place: 5, busy: 0.12, memoryGib: 1.4, tasks: 12 },
];
const BUILDING_ACCOUNT = "dev";
type ContainerUse = Pick<ExampleGroup, "place" | "busy" | "memoryGib" | "tasks">;
/** What the container of an example engine uses while it loads its model, and while it serves. */
const CONTAINER_USE: Record<string, { loading: ContainerUse; serving: ContainerUse }> = {
  vLLM: {
    loading: { place: 6, busy: 0.8, memoryGib: 18, tasks: 44 },
    serving: { place: 6, busy: 4.6, memoryGib: 27, tasks: 58 },
  },
  "llama.cpp": {
    loading: { place: 7, busy: 0.3, memoryGib: 7, tasks: 9 },
    serving: { place: 7, busy: 1.9, memoryGib: 11, tasks: 21 },
  },
};

/**
 * Who uses the example server at one moment. Its containers are those of the
 * engines among the example holders, for as long as they hold a card.
 */
export function syntheticGroups(atMs: number): GroupReading {
  const second = Math.floor(atMs / 1000);
  const cycleMs = cycleMsOf(atMs);
  const phase = cycleMs >= SERVE_FROM_MS && cycleMs < COOL_FROM_MS ? "serving" : "loading";
  const builds = cycleMs >= BUILD_FROM_MS && cycleMs < BUILD_FROM_MS + MINUTE_MS;
  // Beside the cards and the disks, whose jitter has the numbers before.
  const about = (value: number, place: number) => value * (1 + 0.08 * jitter(second, SERVING.length + 1 + place, 0));
  const containers = syntheticHolders(atMs).flatMap(({ container, engine }): ExampleGroup[] => {
    const use = CONTAINER_USE[engine ?? ""]?.[phase];
    return container && use ? [{ kind: "container", label: container, ...use }] : [];
  });
  const groups = [...EXAMPLE_ACCOUNTS, ...containers, ...EXAMPLE_SERVICES].map((example): HostGroup => {
    const { kind, label, name = label, place, busy, memoryGib, tasks } = example;
    const build = builds && label === BUILDING_ACCOUNT ? BUILD : { busy: 0, memoryGib: 0, tasks: 0 };
    return {
      id: `${kind}:${name}`,
      kind,
      label,
      family: groupFamily(kind, label),
      processorsBusy: about(busy, place) + build.busy,
      memoryBytes: Math.round((memoryGib + build.memoryGib) * GIB),
      tasks: tasks + build.tasks,
    };
  });
  return {
    atMs,
    processors: PROCESSORS,
    groups,
    restProcessorsBusy: about(0.25, 0),
    truncated: false,
    unread: [],
  };
}

/** The example server's own figures: what its groups use, and a little of its own. */
export function syntheticHost(atMs: number): Omit<HostReading, keyof HostFlows> {
  const { groups, restProcessorsBusy } = syntheticGroups(atMs);
  const busy = groups.reduce((sum, group) => sum + group.processorsBusy!, restProcessorsBusy!);
  return {
    cpuPercent: (busy / PROCESSORS) * 100,
    memoryUsedBytes: groups.reduce((sum, group) => sum + group.memoryBytes!, SYSTEM_MEMORY_BYTES),
    memoryTotalBytes: SERVER_MEMORY_BYTES,
    load1: Math.round((busy + 0.3) * 100) / 100,
  };
}

/** Cards behind those of the example's runs, which only services hold: who is on them, and what they read. */
export type SyntheticServiceCards = {
  cards: number;
  at: (atMs: number) => { holders: HostHolder[]; readings: Map<number, Partial<GpuReading>> };
};

/** The cards of the services from the index `from` on: each idles, but for what is told of it. */
function serviceReadings(atMs: number, from: number, { cards, at }: SyntheticServiceCards): GpuReading[] {
  const { readings } = at(atMs);
  return Array.from({ length: cards }, (_, place) => {
    const index = from + place;
    const idle = readingOf(atMs, index, baseFigures(0, index, 1));
    const told: Partial<GpuReading> = readings.get(index) ?? {};
    const tempC = told.tempC === undefined ? idle.tempC : told.tempC;
    // Without a margin of its own it is that of the temperature that is told.
    const tempMarginC = told.tempMarginC === undefined ? (tempC === null ? null : SLOWDOWN_C - tempC) : told.tempMarginC;
    return { ...idle, ...told, index, tempC, tempMarginC };
  });
}

/** Who holds those cards. A service never stands on a card of the example's runs, whatever is told. */
function serviceHolders(atMs: number, from: number, { cards, at }: SyntheticServiceCards): HostHolder[] {
  return at(atMs).holders.flatMap((holder) => {
    const held = holder.cards.filter(({ index }) => index >= from && index < from + cards);
    return held.length > 0 ? [{ ...holder, cards: held }] : [];
  });
}

/** About as many files as a real server opens for a process it did not know. */
const FILES_OF_NEW = 5;

export function createSyntheticGpuProvider({
  cards = 4,
  now = Date.now,
  setTimer = (fn, ms) => {
    const timer = setTimeout(fn, ms);
    timer.unref();
    return timer;
  },
  clearTimer = (timer) => clearTimeout(timer as ReturnType<typeof setTimeout>),
  ledger,
  services,
}: {
  cards?: number;
  now?: () => number;
  setTimer?: (fn: () => void, ms: number) => unknown;
  clearTimer?: (timer: unknown) => void;
  /** Where the turns are counted as if they were reads; nothing is read. */
  ledger?: HostReadsLedger;
  /** Cards behind the first ones, which only services hold. Without it there are none. */
  services?: SyntheticServiceCards;
} = {}): GpuProvider {
  // One timer for the readings and one for the holders, of the newest start only.
  let run = 0;
  const timers = new Map<() => void, unknown>();
  /** Those of the last list, also from before a stop. */
  let known = new Set<string>();

  const cancel = () => {
    run++;
    for (const timer of timers.values()) clearTimer(timer);
    timers.clear();
  };

  const readingsAt = (atMs: number) => {
    const first = syntheticGpuReadings(atMs, cards);
    return services ? [...first, ...serviceReadings(atMs, cards, services)] : first;
  };
  const holdersAt = (atMs: number) => {
    const first = syntheticHolders(atMs, cards);
    return services ? [...first, ...serviceHolders(atMs, cards, services)] : first;
  };

  /**
   * As on a real server: every list is a run of the program, and only what is new in it is
   * read, or checked after a start. No start of a card reader is counted: the example has none.
   */
  const countList = (list: HostHolder[], checks: boolean) => {
    ledger?.begin("card-list").end("whole");
    const files = list.reduce((sum, { id }) => sum + (known.has(id) ? Number(checks) : FILES_OF_NEW), 0);
    if (files > 0) ledger?.begin("processes").end("whole", files);
    known = new Set(list.map(({ id }) => id));
  };

  return {
    id: "synthetic",
    start({ intervalMs, onReading, holdersEveryMs, onHolders }) {
      cancel();
      const mine = run;
      const repeat = (everyMs: number, deliver: (atMs: number) => void) => {
        const turn = () => {
          if (run !== mine) return;
          // The next one is set first, so that a stop from inside a delivery holds.
          timers.set(turn, setTimer(turn, everyMs));
          deliver(now());
        };
        turn();
      };
      repeat(intervalMs, (atMs) => {
        ledger?.sample();
        onReading(readingsAt(atMs), atMs);
      });
      if (holdersEveryMs !== undefined && onHolders) {
        let first = true;
        repeat(holdersEveryMs, (atMs) => {
          const list = holdersAt(atMs);
          countList(list, first);
          first = false;
          onHolders({ atMs, list });
        });
      }
    },
    async stop() {
      cancel();
    },
  };
}
