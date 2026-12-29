import { createHash } from "node:crypto";
import type { Locator, Page } from "@playwright/test";
import {
  test,
  expect,
  openToolsSheet,
  resetAppState,
  resizeWindow,
  waitForTerminal,
} from "./fixtures";

// The Monitor: its window on desktop, its sheet on phones and the ways in
// (docs/plans/2026-12-22-host-monitor-view-design.md), its line on top, its tabs and its
// Overview (docs/plans/2026-12-24-host-monitor-tabs-design.md), and the detail of a run and
// of a card with its address (docs/plans/2026-12-24-host-monitor-details-design.md), and
// what the Monitor itself reads (docs/plans/2026-12-24-host-monitor-reads-design.md), and who
// has reserved the cards (docs/plans/2026-12-26-host-monitor-slot-design.md). The
// server's answers are given here, so no card and no monitor on the instance under test
// takes part. The view itself has unit tests (web/host-monitor-view.test.js).

const BASE_URL = process.env.PW_BASE_URL || "http://localhost:4174";
const GIB = 1024 ** 3;
// Short, so that a request that should not come would come soon.
const INTERVAL_MS = 500;

const summary = () => ({
  enabled: true,
  provider: "nvidia-smi",
  quiet: false,
  quietState: "off",
  quietSinceMs: null as number | null,
  intervalMs: INTERVAL_MS,
  atMs: Date.now(),
  stale: false,
  error: null,
  gpus: [100, 0, 0, 0].map((utilPercent, index) => ({
    index,
    name: "Example GPU 48GB",
    utilPercent,
    memoryUsedBytes: (index === 0 ? 40 : 0.5) * GIB,
    memoryTotalBytes: 48 * GIB,
    powerW: index === 0 ? 450 : 50,
    powerLimitW: 600,
    tempC: index === 0 ? 70 : 35,
    tempLimitC: 90,
  })),
  totals: {
    count: 4,
    utilPercent: 25,
    busyCount: 1,
    memoryUsedBytes: 41.5 * GIB,
    memoryTotalBytes: 192 * GIB,
    powerW: 600,
    powerLimitW: 2400,
    hottestC: 70,
    hottestIndex: 0,
  },
  host: {
    cpuPercent: 4,
    memoryUsedBytes: 20 * GIB,
    memoryTotalBytes: 128 * GIB,
    load1: 1.5,
  },
  mayQuiet: true,
});

// The cards are reserved: two of the four, until in three hours.
const exampleSlot = () => {
  const readAtMs = Date.now();
  return {
    taken: true, who: "Example team", job: "Latency sweep", sinceMs: readAtMs - 60_000, untilMs: readAtMs + 3 * 3_600_000, cards: [0, 1], readAtMs,
  };
};

// Two containers with engines and one plain process, as in the example data.
const START_S = Math.floor(Date.now() / 1000);
const exampleHolders = () => ({
  atMs: Date.now(),
  list: [
    {
      id: "c:example-one",
      kind: "container",
      container: "3f2a9c1d7b4e",
      account: "root",
      own: false,
      startedAtS: START_S - 11_100,
      engine: "vLLM",
      model: "example-org/example-model-70b",
      program: "python3",
      settings: [
        { name: "tensor-parallel-size", value: "2" },
        { name: "max-model-len", value: "32768" },
        { name: "gpu-memory-utilization", value: "0.90" },
        { name: "port", value: "8000" },
      ],
      enginePort: 8000 as number | null,
      enginePage: true,
      cards: [
        { index: 0, memoryUsedBytes: 41 * GIB, processes: 1 },
        { index: 1, memoryUsedBytes: 41 * GIB, processes: 1 },
      ],
    },
    {
      id: "c:example-two",
      kind: "container",
      container: "8b51e07ac2d9",
      account: "root",
      own: false,
      startedAtS: START_S - 720,
      engine: "llama.cpp",
      model: "example-model-q4.gguf",
      program: "llama-server",
      settings: [
        { name: "ctx-size", value: "8192" },
        { name: "port", value: "8001" },
      ],
      enginePort: 8001,
      enginePage: true,
      cards: [{ index: 2, memoryUsedBytes: 22 * GIB, processes: 1 }],
    },
    {
      id: "p:example-three",
      kind: "process",
      container: null,
      account: "demo",
      own: true,
      startedAtS: null,
      engine: null,
      model: null,
      program: "python",
      settings: [],
      enginePort: null,
      enginePage: false,
      cards: [{ index: 3, memoryUsedBytes: 6 * GIB, processes: 1 }],
    },
  ],
});

// What the first engine says of itself.
const exampleFigures = (overrides = {}) => ({
  holderId: "c:example-one",
  port: 8000,
  atMs: Date.now(),
  requestsRunning: 6 as number | null,
  requestsWaiting: 2 as number | null,
  tokensOutPerS: 150 as number | null,
  tokensInPerS: 1240 as number | null,
  firstTokenS: 0.3 as number | null,
  cachePercent: 37 as number | null,
  tokensOutTotal: 1_200_000 as number | null,
  tokensOutGrowth: 2250 as number | null,
  ...overrides,
});

// How full the filesystems are and what goes to the disks and over the network.
const exampleDisks = () => ({
  volumes: {
    atMs: Date.now(),
    list: [
      { id: "root", mount: "/", totalBytes: 440 * GIB, usedBytes: 180 * GIB, fillPercent: 43.06 },
      { id: "data", mount: "/data", totalBytes: 7300 * GIB, usedBytes: 5200 * GIB, fillPercent: 71.23 },
      { id: "mnt-models", mount: "/mnt/models", totalBytes: 3600 * GIB, usedBytes: 1980 * GIB, fillPercent: 55 },
    ],
  },
  flows: {
    diskReadBytesPerS: 1.5 * GIB,
    diskWrittenBytesPerS: 0,
    netReceivedBytesPerS: 96 * 1024 as number | null,
    netSentBytesPerS: 4 * 1024 as number | null,
  },
});

// Who uses the server: an account, two services and the container of the first
// of the example holders.
const exampleGroups = () => ({
  atMs: Date.now(),
  processors: 64,
  list: [
    ["container", "3f2a9c1d7b4e", "containers", 6.44, 38 * GIB, 58],
    ["account", "dev", "account-dev", 1.6, 41 * GIB, 96],
    ["service", "web.service", "unit-web-service", 0.12, 1.4 * GIB, 12],
    ["service", "a-service-with-a-very-long-name-that-no-column-has-room-for.service", "unit-a-service-with-a-very-long-na_0a1b2c", 0.02, null, null],
  ].map(([kind, label, family, processorsBusy, memoryBytes, tasks]) => ({
    id: `${kind}:${label}`, kind, label, family, processorsBusy, memoryBytes, tasks,
  })),
  more: { count: 12, processorsBusy: 0.03, memoryBytes: 300 * 1024 ** 2 } as { count: number; processorsBusy: number | null; memoryBytes: number | null } | null,
  restProcessorsBusy: 0.25 as number | null,
  truncated: false,
  recorded: [
    { family: "containers", label: "Containers" },
    { family: "account-dev", label: "dev" },
    { family: "unit-web-service", label: "web.service" },
  ],
});

// How the server itself is: an array in order, one device close to its limit.
const exampleHealth = () => ({
  atMs: Date.now(),
  incomplete: false,
  temperatures: [
    { id: "cpu-0", kind: "cpu", name: "CPU 1", celsius: 61, limitC: 100 },
    { id: "nvme-nvme0", kind: "nvme", name: "NVMe nvme0", celsius: 38, limitC: 85 },
    { id: "nvme-nvme1", kind: "nvme", name: "NVMe nvme1", celsius: 81, limitC: 85 },
    { id: "nic-0", kind: "nic", name: "Network card 1", celsius: 55, limitC: null },
    { id: "other-example_chip_with_a_long_name-0", kind: "other", name: "example_chip_with_a_long_name", celsius: null, limitC: null },
  ],
  arrays: [
    { name: "md0", level: "raid1", devices: 2, missing: 0, running: true, action: "idle", progress: null as number | null },
  ],
  memoryErrors: { corrected: 0, uncorrected: 0 },
  pressure: { cpu: { some: 12.3 }, memory: { some: 0.4, full: 0 }, io: { some: 3.1, full: 0.8 } },
});

// Over the last `rangeS` seconds: a run on two cards that is still held, two in
// a row on the third, one that ended on the fourth, and a stretch in the
// middle in which nothing was read.
type Usage = {
  utilPercent: number | null;
  powerW: number | null;
  energyWh: number | null;
  hottestC: number | null;
  coveredS: number;
  lengthS: number;
  // Not sent by a server from before the engines' figures.
  tokensOut?: number | null;
  tokensOutPerS?: number | null;
  tokensOutMore?: boolean;
};
const exampleUsage = (overrides: Partial<Usage> = {}): Usage => ({
  utilPercent: 86.6,
  powerW: 640,
  energyWh: 192,
  hottestC: 78,
  coveredS: 780,
  lengthS: 780,
  ...overrides,
});

// The part of a run in which its cards worked. Not sent by a server from before it.
type Steady = {
  fromS: number;
  toS: number;
  utilPercent: number | null;
  powerW: number | null;
  hottestC: number | null;
  coveredS: number;
  tokensOutPerS: number | null;
  tokensCoveredS: number | null;
  // Another run held one of its cards meanwhile.
  shared: boolean;
};

// What a harness wrote of a run it started, and when the server read such records. Not
// sent by a server from before them; null where they are not read.
type RunRecord = {
  label: string | null;
  kind: string | null;
  final: boolean;
  valid: boolean | null;
  why: string[];
  marks: string[];
  axis: string | null;
  value: string | null;
  reference: boolean;
  numbers: { name: string; value: number }[];
};
type RunRecords = { readAtS: number | null; incomplete: boolean };
// A run known from such a record alone: no list of holders had it.
type RecordedRun = { id: string; startedAtS: number | null; endedAtS: number | null; container: string | null; record: RunRecord };

const exampleRuns = (rangeS: number, endS = Math.floor(Date.now() / 1000)) => {
  const at = (share: number) => Math.round(endS - (1 - share) * rangeS);
  const run = (id: string, cards: number[], from: number, to: number | null) => ({
    id: `c:${id}`,
    kind: "container",
    container: "3f2a9c1d7b4e",
    account: "root",
    own: false,
    engine: "vLLM",
    model: "example-org/example-model-70b",
    program: "python3",
    settings: [] as { name: string; value: string }[],
    enginePort: null as number | null,
    cards,
    startedAtS: null as number | null,
    firstSeenS: at(from),
    lastSeenS: at(to ?? 1),
    endedAtS: to === null ? null : at(to),
    endedUnseen: false,
    peakMemoryBytes: (to === null ? null : 40 * GIB) as number | null,
    // Not sent by a server from before these figures.
    usage: undefined as Usage | null | undefined,
    steady: undefined as Steady | null | undefined,
    record: undefined as RunRecord | null | undefined,
  });
  return {
    fromS: endS - rangeS,
    toS: endS,
    runs: [
      run("whole", [0, 1], -1, null),
      run("first", [2], 0.1, 0.4),
      run("ended", [3], 0.2, 0.3),
      run("second", [2], 0.4, null),
    ],
    truncated: false,
    unknown: [{ fromS: at(0.5), toS: at(0.6) }],
    records: undefined as RunRecords | null | undefined,
    // Not sent by a server from before runs that are known from their record alone.
    recorded: undefined as RecordedRun[] | undefined,
    recordedTruncated: undefined as boolean | undefined,
  };
};

// The short reference of a run. Of its id alone, unlike the server's: the times of these
// examples can move on with the clock, and the run stays the same one.
const refFor = (id: string) => createHash("sha256").update(id).digest("hex").slice(0, 12);
const withRefs = (answer: ReturnType<typeof exampleRuns>) => {
  const named = <T extends { id: string }>(run: T) => ({ ...run, ref: refFor(run.id) });
  return { ...answer, runs: answer.runs.map((run) => named(run)), recorded: answer.recorded?.map((run) => named(run)) };
};
// One run by its reference, from its beginning to now; neither list has one that is not kept.
const exampleRun = (answer: ReturnType<typeof withRefs>, ref: string) => {
  const isIt = (run: { ref: string }) => run.ref === ref;
  const [found, recorded] = [answer.runs.filter(isIt), (answer.recorded ?? []).filter(isIt)];
  const fromS = found[0]?.firstSeenS ?? recorded[0]?.startedAtS ?? answer.toS;
  return { ...answer, fromS, runs: found, recorded, truncated: false, unique: true };
};
// How long runs are kept: the range out of which one is looked up.
const KEPT_S = 30 * 86400;

// Two configurations of five runs each, mixed in time: thirteen minutes every half
// hour, of which nine are steady. rates: the tokens per second of each run, in the
// order of their start; null: no engine was read. Their times are worked out once, when
// a test makes them, so that every answer of the test has the same runs.
const MIXED_RATES = [1835, 1910, 1934, 1822, 1840, 1917, 1861, 1902, 1925, 1848];
const VARIANT_RUNS = [1, 2, 5, 7, 8];
// change: what a test does to them before those outside the range are left out.
type Run = ReturnType<typeof exampleRuns>["runs"][number];
const exampleTrials = (rates: (number | null)[] = MIXED_RATES, change = (trials: Run[]) => trials) => {
  const endS = Math.floor(Date.now() / 60_000) * 60;
  return (rangeS: number) => {
    const answer = exampleRuns(rangeS, endS);
    const trials = rates.map((rate, i): Run => {
      const firstSeenS = endS - (rates.length - i) * 1800;
      return {
        ...answer.runs[0],
        id: `c:trial-${i}`,
        settings: [{ name: "max-num-seqs", value: VARIANT_RUNS.includes(i) ? "256" : "128" }],
        firstSeenS,
        lastSeenS: firstSeenS + 775,
        endedAtS: firstSeenS + 780,
        peakMemoryBytes: 40 * GIB,
        steady: {
          fromS: firstSeenS + 180,
          toS: firstSeenS + 720,
          utilPercent: 95,
          powerW: 1000 + i,
          hottestC: 70,
          coveredS: 540,
          tokensOutPerS: rate,
          tokensCoveredS: rate === null ? null : 540,
          shared: false,
        },
      };
    });
    return { ...answer, runs: change(trials).filter(({ endedAtS }) => endedAtS! > answer.fromS), unknown: [] };
  };
};

// A series of a harness that varied one thing: a warm-up and two runs on 32, and two on
// 16, where nothing was changed. The settings the monitor sees are the same for all.
// more: what a test changes in every record.
const RECORDED_RATES = [100, 440, 400, 444, 404];
const exampleRecorded = (more: Partial<RunRecord> = {}) => {
  const labels = ["warm-up", "32-01", "16-01", "32-02", "16-02"];
  const trials = exampleTrials(RECORDED_RATES.map(() => null), (all) =>
    all.map((trial, i) => {
      const reference = labels[i].startsWith("16");
      return {
        ...trial,
        settings: [],
        record: {
          label: labels[i], kind: i === 0 ? "warm-up" : "measured", final: true, valid: true, why: [], marks: [],
          axis: "batch-size", value: reference ? "16" : "32", reference,
          numbers: [{ name: "tokens_per_s", value: RECORDED_RATES[i] }, { name: "first_token_s", value: 0.4 }],
          ...more,
        },
      };
    }),
  );
  return (rangeS: number) => {
    const answer = trials(rangeS);
    return { ...answer, records: { readAtS: answer.toS - 20, incomplete: false } };
  };
};

// What needs a look: the first card is hot, and a filesystem was full. A run began
// and ended meanwhile, and at the start of the range nothing was watched.
// The series above, and three records that belong to no run of the monitor's: one more on 16,
// which names no container, one on 64, and one that gives no end. more: what a test changes in their records.
const exampleMissed = (more: Partial<RunRecord> = {}) => {
  const answered = exampleRecorded();
  return (rangeS: number) => {
    const answer = answered(rangeS);
    const missed = (label: string, value: string, rate: number, fromS: number, toS: number | null): RecordedRun => ({
      id: `r:${label}`,
      startedAtS: answer.toS - fromS,
      endedAtS: toS === null ? null : answer.toS - toS,
      container: value === "16" ? null : "7b1e5a90c3d2",
      record: {
        label, kind: "measured", final: toS !== null, valid: true, why: [], marks: [],
        axis: "batch-size", value, reference: value === "16",
        numbers: [{ name: "tokens_per_s", value: rate }],
        ...more,
      },
    });
    return {
      ...answer,
      recorded: [missed("16-03", "16", 408, 18_000, 16_200), missed("64-01", "64", 500, 14_400, 12_600), missed("64-02", "64", 1, 11_000, null)],
      recordedTruncated: false,
    };
  };
};

const exampleConcern = (endS = Math.floor(Date.now() / 1000)) => ({
  id: "hot",
  kind: "card-hot",
  subject: { card: 0 } as { card?: number; volume?: string; array?: string },
  beganAtS: endS - 240,
  endedAtS: null as number | null,
  endedUnseen: false,
  figure: 88 as number | null,
});
const exampleEvents = (rangeS: number, endS = Math.floor(Date.now() / 1000)) => {
  const [run] = exampleRuns(rangeS, endS).runs.slice(1);
  const usage = exampleUsage();
  return {
    fromS: endS - rangeS,
    toS: endS,
    concerns: [
      { ...exampleConcern(endS), id: "full", kind: "volume-full", subject: { volume: "/data" }, beganAtS: endS - 700, endedAtS: endS - 580, figure: 92.4 },
      exampleConcern(endS),
    ],
    happenings: [
      { id: "began", kind: "run-began", atS: endS - 600, unseen: false, run },
      { id: "ended", kind: "run-ended", atS: endS - 300, unseen: false, run: { ...run, firstSeenS: endS - 600, lastSeenS: endS - 315, endedAtS: endS - 300, usage } },
    ],
    truncated: false,
    unknown: [{ fromS: endS - rangeS, toS: endS - rangeS + 60 }],
    // The first minute is the same one; the later stretch is a pause.
    holdersUnread: [
      { fromS: endS - rangeS, toS: endS - rangeS + 60 },
      { fromS: endS - 250, toS: endS - 100 },
    ],
  };
};

const history = (keys: string[], rangeS: number) => {
  // Sixty steps over the whole range, as the server's answer covers all of it.
  const stepS = rangeS / 60;
  const end = Math.floor(Date.now() / 1000 / stepS) * stepS;
  const t = Array.from({ length: 60 }, (_, i) => end - (59 - i) * stepS);
  return {
    t,
    stepS,
    series: keys.map((key) => ({
      key,
      kind: "percent",
      top: 100,
      limit: null,
      avg: t.map((_, i) => 20 + (i % 10)),
    })),
  };
};

// The history between two moments, a step for each minute that has begun: a line that goes up
// and down in the upper half of its chart, and its figures over the whole time.
const spanHistory = (keys: string[], fromS: number, toS: number) => {
  const endS = Math.min(toS, Math.floor(Date.now() / 1000));
  const t: number[] = [];
  for (let at = Math.floor(fromS / 60) * 60; at < endS; at += 60) t.push(at);
  const unitOf = (key: string) => (key.endsWith(".mem") ? GIB : key.endsWith(".power") ? 15 : key.endsWith(".out") ? 40 : 2);
  return {
    t,
    stepS: 60,
    fromS,
    toS: endS,
    series: keys.map((key) => {
      const unit = unitOf(key);
      return {
        key,
        kind: "percent",
        top: 100,
        limit: null,
        avg: t.map((_, i) => (30 + (i % 10)) * unit),
        figures: { avg: 34 * unit, max: 39 * unit, coveredS: endS - fromS },
      };
    }),
  };
};

// The energy between the edges: watts of all cards together, a quarter of it on each,
// and how many seconds of the stretch were read.
type Drawn = { watts: number; coveredS: number };
const exampleEnergy = (edges: number[], cards: number[], drawn: (fromS: number, toS: number) => Drawn, unread: number | null) => {
  const figure = ({ watts, coveredS }: Drawn, lengthS: number) => {
    const whole = coveredS > 0 && coveredS * 100 >= lengthS * 90;
    const energyWh = coveredS > 0 ? Math.round((watts * (whole ? lengthS : coveredS)) / 36) / 100 : null;
    return { energyWh, coveredS, whole };
  };
  const spans = edges.slice(1).map((toS, i) => ({ fromS: edges[i], toS, ...drawn(edges[i], toS) }));
  const lengthS = edges.at(-1)! - edges[0];
  const coveredS = spans.reduce((sum, span) => sum + span.coveredS, 0);
  const watts = spans.reduce((sum, span) => sum + span.watts * span.coveredS, 0) / Math.max(1, coveredS);
  const ofCard = (index: number, all: Drawn, ofS: number) => ({
    index,
    ...figure({ watts: all.watts / 4, coveredS: index === unread ? 0 : all.coveredS }, ofS),
  });
  return {
    atS: edges.at(-1)!,
    stretches: spans.map((span) => ({
      fromS: span.fromS,
      toS: span.toS,
      all: figure(span, span.toS - span.fromS),
      cards: cards.map((index) => ofCard(index, span, span.toS - span.fromS)),
    })),
    all: { ...figure({ watts, coveredS }, lengthS), lengthS },
    cards: cards.map((index) => ({ ...ofCard(index, { watts, coveredS }, lengthS), lengthS })),
  };
};
const steadily = (fromS: number, toS: number): Drawn => ({ watts: 400, coveredS: toS - fromS });

// What pauses the reads, in the summary and in what the Monitor reads.
type Paused = {
  switchSinceMs: number | null;
  fileSinceMs: number | null;
  // When the last pause of that cause ended; null: none is known.
  fileEndedMs: number | null;
  switchEndedMs: number | null;
  file: "none" | "absent" | "present" | "unknown";
  stillOpen: string[];
  cardsStopped: boolean;
};
const notPaused = (): Paused => ({
  switchSinceMs: null, fileSinceMs: null, fileEndedMs: null, switchEndedMs: null, file: "absent", stillOpen: [], cardsStopped: false,
});
// Each kind with whom it asks, its pace and its limit, and which pause ends it: any, that of the
// host alone, or none.
type ReadKind = [string, "driver" | "engine" | "files" | "deckterm", number | null, number | null, "any" | "host" | "none"];
const READ_KINDS: ReadKind[] = [
  ["cards", "driver", 5000, null, "any"],
  ["card-list", "driver", 15_000, 5000, "any"],
  ["processes", "files", null, 5000, "any"],
  ["engines", "engine", 15_000, 2000, "any"],
  ["records", "files", 60_000, 2000, "any"],
  ["server", "files", 5000, null, "host"],
  ["flows", "files", 5000, null, "host"],
  ["volumes", "files", 60_000, 2000, "host"],
  ["groups", "files", 15_000, 2000, "host"],
  ["health", "files", 30_000, 2000, "host"],
  ["pause-file", "files", 5000, 2000, "none"],
];
// What the rest of DeckTerm reads, which an older server does not count.
const OTHER_READ_KINDS: ReadKind[] = [
  ["toolbar", "deckterm", null, null, "host"],
  ["process-list", "deckterm", null, null, "host"],
  ["self-check", "deckterm", 60_000, 2000, "none"],
  ["own-tmux", "deckterm", null, 5000, "none"],
  ["operators", "deckterm", null, 2000, "host"],
  ["list-git", "deckterm", null, 3000, "host"],
];
const readKinds = (countsOthers: boolean) => (countsOthers ? [...READ_KINDS, ...OTHER_READ_KINDS] : READ_KINDS);
const readCounts = (kind: string, times: number) => ({
  times,
  failures: 0,
  totalMs: kind === "cards" ? null : 63_000,
  longestMs: kind === "cards" ? null : 240,
  files: kind === "processes" ? 11 : null,
});
// Counted for a hundred minutes, with a pause of this page before the one that goes on.
const exampleReads = (paused: Paused, countsOthers: boolean) => {
  const atMs = Date.now();
  const by = [...(paused.switchSinceMs === null ? [] : ["switch"]), ...(paused.file === "present" || paused.file === "unknown" ? ["file"] : [])];
  const pausedBy = { any: by, host: by.filter((cause) => cause === "file"), none: [] as string[] };
  return {
    atMs,
    sinceMs: atMs - 6_000_000,
    example: false,
    quietState: by.length > 0 ? "on" : "off",
    paused,
    ...(countsOthers ? { operatorAlerts: true } : {}),
    reads: readKinds(countsOthers).map(([kind, of, everyMs, limitMs, ends]) => ({
      kind, of, everyMs, limitMs, state: pausedBy[ends].length > 0 ? "paused" : "reading", pausedBy: pausedBy[ends],
      failingSinceMs: null, partly: false, lastAtMs: atMs - 3000, open: 0, ...readCounts(kind, 1200),
    })),
    cardReader: { pid: 4711, startedAtMs: atMs - 6_000_000, intervalMs: 5000, starts: 1 },
    pauses: [
      ...by.map((cause) => {
        const sinceMs = (cause === "file" ? paused.fileSinceMs : paused.switchSinceMs) ?? atMs;
        return { by: cause, askedMs: sinceMs, stoppedMs: sinceMs, endedMs: null, endUnseen: false };
      }),
      { by: "switch", askedMs: atMs - 3_000_000, stoppedMs: atMs - 2_999_000, endedMs: atMs - 2_400_000, endUnseen: false },
    ],
  };
};
// The whole minutes between two moments, all of them counted.
const exampleReadsWindow = (fromS: number, toS: number, countsOthers: boolean) => {
  const [first, last] = [Math.ceil(fromS / 60) * 60, Math.floor(toS / 60) * 60];
  return {
    fromS: first,
    toS: last,
    stepS: 60,
    sampledS: last - first,
    reads: readKinds(countsOthers).map(([kind, of]) => ({ kind, of, ...readCounts(kind, (last - first) / 5) })),
    readerStarts: 0,
    pauses: [],
    pausesToS: Math.min(toS, Math.floor(Date.now() / 1000)),
    pausesCut: false,
  };
};
const READS_TITLE = "Data sources";
const READS_SECTIONS = ["The card reader", "Asks the cards' driver", "Asks the engines", "Reads files of the server", "Other parts of DeckTerm", "Pauses", "Not counted here"];

const surface = (page: Page) => page.locator("#monitor-panel");
const surfaceWindow = (page: Page) =>
  page.locator('.surface-window[data-window-id="monitor"]');
const figure = (page: Page, series: string) =>
  page.locator(`#host-gpu-stats .host-gpu-figure[data-series="${series}"]`);
const panel = (page: Page, series: string) =>
  surface(page).locator(`.host-monitor-panel[data-series="${series}"]`);

const TABS = ["Overview", "Runs", "Server"] as const;
type Tab = (typeof TABS)[number];
const tabs = (page: Page) => surface(page).getByRole("tablist", { name: "Monitor", exact: true });
const tab = (page: Page, label: Tab) => tabs(page).getByRole("tab", { name: label, exact: true });
// Also while it is hidden: what is in it can be read behind another tab.
const tabPanel = (page: Page, label: Tab) =>
  surface(page).getByRole("tabpanel", { name: label, exact: true, includeHidden: true });
const expectTab = async (page: Page, label: Tab) => {
  await expect(tab(page, label)).toHaveAttribute("aria-selected", "true");
  await expect(tabPanel(page, label)).toHaveJSProperty("hidden", false);
};
const showTab = async (page: Page, label: Tab) => {
  await tab(page, label).click();
  await expectTab(page, label);
};
// A menu of the Monitor by what it chooses, "Figure" or "Cards", on the shown tab; and a choice
// made in it.
const menuButton = (page: Page, title: string) =>
  surface(page).getByRole("button", { name: new RegExp(`^${title}(: |$)`) });
const pick = async (page: Page, title: string, choice: string) => {
  await menuButton(page, title).click();
  await surface(page).getByRole("menuitemradio", { name: choice, exact: true }).click();
  await expect(menuButton(page, title)).toHaveAccessibleName(`${title}: ${choice}`);
};
// Something to do in the menu "More" on top.
const inMore = (page: Page, name: string) => surface(page).getByRole("menuitem", { name, exact: true });
const pressInMore = async (page: Page, name: string) => {
  await menuButton(page, "More").click();
  await inMore(page, name).click();
};
// The detail of a run or of a card, beside the chosen tab's content or in its place.
const detail = (page: Page) => surface(page).locator(".host-monitor-detail");
const detailTitle = (page: Page) => detail(page).getByRole("heading", { level: 3 });
const detailBack = (page: Page) => detail(page).getByRole("button", { name: "Back", exact: true });
const detailClose = (page: Page) => detail(page).getByRole("button", { name: "Close", exact: true });
const detailCards = (page: Page) => detail(page).locator(".host-monitor-detail-card");
// The charts of a detail, each with its title, its lines and its legend.
const detailCharts = (page: Page) => detail(page).locator(".host-monitor-detail-chart");
// How many of these charts have a line in the colour that the legend gives it.
const lined = (charts: Locator) =>
  charts.evaluateAll((els) =>
    els.filter((el) => {
      const canvas = el.querySelector("canvas");
      const sign = el.querySelector(".host-monitor-legend .host-monitor-mark, .host-monitor-legend .host-monitor-legend-sample");
      if (!canvas || !sign || canvas.width === 0 || canvas.height === 0) return false;
      // Whatever way the colour is written: as the browser paints it.
      const own = document.createElement("canvas").getContext("2d", { willReadFrequently: true })!;
      own.fillStyle = getComputedStyle(sign).color;
      own.fillRect(0, 0, 1, 1);
      const wanted = own.getImageData(0, 0, 1, 1).data;
      const { data } = canvas.getContext("2d")!.getImageData(0, 0, canvas.width, canvas.height);
      let found = 0;
      for (let at = 0; at < data.length; at += 4) {
        if (data[at + 3] >= 100 && [0, 1, 2].every((part) => Math.abs(data[at + part] - wanted[part]) <= 16)) found += 1;
      }
      return found > 20;
    }).length,
  );
// How far the server's line reaches in the chart of a panel, as a share of its width from the left.
const reachOf = (chart: Locator) =>
  chart.evaluate((el) => {
    const canvas = el.querySelector("canvas")!;
    const [whole, over] = [canvas.getBoundingClientRect(), el.querySelector(".u-over")!.getBoundingClientRect()];
    const own = document.createElement("canvas").getContext("2d", { willReadFrequently: true })!;
    own.fillStyle = getComputedStyle(el.querySelector(".host-monitor-legend .host-monitor-mark")!).color;
    own.fillRect(0, 0, 1, 1);
    const wanted = own.getImageData(0, 0, 1, 1).data;
    // Only where the lines are, without the axes and their labels.
    const ratio = canvas.width / whole.width;
    const [left, top] = [Math.ceil((over.left - whole.left) * ratio), Math.ceil((over.top - whole.top) * ratio)];
    const [width, height] = [Math.floor(over.width * ratio), Math.floor(over.height * ratio)];
    const { data } = canvas.getContext("2d")!.getImageData(left, top, width, height);
    let last = 0;
    for (let at = 0; at < data.length; at += 4) {
      const isLine = data[at + 3] >= 100 && [0, 1, 2].every((part) => Math.abs(data[at + part] - wanted[part]) <= 16);
      if (isLine) last = Math.max(last, ((at / 4) % width) + 1);
    }
    return last / width;
  });
const addressOf = (page: Page) => Object.fromEntries(new URL(page.url()).searchParams);
// Open and with the keyboard on its heading; the line on top and the tabs stay. In the place of
// the tab's content the controls go with that; beside it both stay. under: the tab it was opened
// from. address: all parameters of the page.
const expectDetail = async (page: Page, under: Tab, title: string, address: Record<string, string>) => {
  await expect(detailTitle(page)).toHaveText(title);
  await expect(detailTitle(page)).toBeFocused();
  await expect(tab(page, under)).toHaveAttribute("aria-selected", "true");
  const isBeside = (await surface(page).locator(".host-monitor-view").getAttribute("data-beside")) === "true";
  await expect(tabPanel(page, under)).toHaveJSProperty("hidden", !isBeside);
  await expect(nowLine(page)).toBeVisible();
  await expect(tabs(page)).toBeVisible();
  await expect(surface(page).locator(".host-monitor-controls")).toBeVisible({ visible: isBeside });
  await expect.poll(() => addressOf(page)).toEqual(address);
};
// The line on top: who has the cards ("cards"), what needs a look ("look") and how many things
// more ("more").
const nowLine = (page: Page) => surface(page).getByRole("group", { name: "Now", exact: true });
const linePart = (page: Page, part: "cards" | "look" | "more") => nowLine(page).locator(`.host-monitor-line-${part}`);
// What runs now, on Overview: a column for each card, and over them a head for each holder.
const cardsNow = (page: Page) => surface(page).locator(".host-monitor-overview-card");
const headsNow = (page: Page) => surface(page).locator(".host-monitor-overview-head");
// What these stand in, which takes the focus from what leads to the cards: named by its heading.
const mapNow = (page: Page) => surface(page).getByRole("region", { name: "Running now", exact: true });
// Low enough for a tab to be longer than the window.
const LOW_PX = 560;

test.describe("the Monitor", () => {
  let offered = true;
  // Who holds the cards; undefined: a server that does not send the field.
  let holders: ReturnType<typeof exampleHolders> | null | undefined;
  // The engines' own figures; null: not read on this server; undefined: not sent.
  let engines: ReturnType<typeof exampleFigures>[] | null | undefined;
  // The disks and the network; null: a server from before them.
  let disks: ReturnType<typeof exampleDisks> | null = null;
  // Who uses the server; null: switched off or not known; undefined: not sent.
  let groups: ReturnType<typeof exampleGroups> | null | undefined;
  // The server's health; null: switched off or not known; undefined: not sent.
  let health: ReturnType<typeof exampleHealth> | null | undefined;
  // Who has reserved the cards; undefined: no slot file is set.
  let slot: ReturnType<typeof exampleSlot> | undefined;
  // The history keys the server has nothing for.
  let silent: RegExp | null = null;
  // For so many seconds before now the history has nothing at all.
  let unreadS = 0;
  // What the cards drew between two edges; null: the energy cannot be read.
  let drawn: ((fromS: number, toS: number) => Drawn) | null = steadily;
  // The card whose power nobody read.
  let unread: number | null = null;
  let askedEnergy: { edges: number[]; cards: number[] }[] = [];
  // What a test changes in the summary's own fields.
  let cards: Partial<ReturnType<typeof summary>>;
  // The answer about the runs; null: a server without the route.
  let runs: ((rangeS: number) => ReturnType<typeof exampleRuns>) | null = null;
  let askedRuns: number[] = [];
  // Whether the runs have a reference, and the route for one run is there.
  let tellsRefs = true;
  // The references that were asked for one by one.
  let askedRun: string[] = [];
  // What needs a look now; null: it is not known; undefined: a server that does not send the field.
  let watch: { atMs: number; concerns: ReturnType<typeof exampleConcern>[] } | null | undefined;
  // The answer about what happened; null: a server without the route.
  let events: ((rangeS: number) => ReturnType<typeof exampleEvents>) | null = null;
  let askedEvents: number[] = [];
  let summaries = 0;
  let asked: { keys: string[]; rangeS: number }[] = [];
  // Whether the server answers the history between two moments. One from before ignores them.
  let tellsSpans = false;
  let askedSpans: { keys: string[]; fromS: number; toS: number }[] = [];
  // Whether the server tells what it reads and what pauses that. One from before does not.
  let tellsReads = false;
  // Whether it counts the reads of the other parts of DeckTerm too. One from before does not.
  let countsOthers = true;
  let paused = notPaused();
  let askedReads = 0;
  let askedWindows: { fromS: number; toS: number }[] = [];
  let quiet: { body: unknown; header: string | undefined }[] = [];

  test.beforeEach(async ({ page }) => {
    offered = true;
    holders = undefined;
    engines = undefined;
    disks = null;
    groups = undefined;
    health = undefined;
    slot = undefined;
    silent = null;
    unreadS = 0;
    drawn = steadily;
    unread = null;
    askedEnergy = [];
    cards = {};
    runs = null;
    askedRuns = [];
    tellsRefs = true;
    askedRun = [];
    watch = undefined;
    events = null;
    askedEvents = [];
    summaries = 0;
    asked = [];
    tellsSpans = false;
    askedSpans = [];
    tellsReads = false;
    countsOthers = true;
    paused = notPaused();
    askedReads = 0;
    askedWindows = [];
    quiet = [];
    await page.route(
      (url) => url.pathname === "/api/host/summary",
      (route) => {
        summaries += 1;
        const own = { ...summary(), ...cards };
        const host = { ...own.host, ...disks?.flows };
        const answer = { ...own, host, holders, engines, volumes: disks?.volumes, groups, health, watch, slot, ...(tellsReads ? { paused } : {}) };
        return route.fulfill({ json: offered ? answer : { enabled: false } });
      },
    );
    await page.route(
      (url) => url.pathname === "/api/host/history",
      (route) => {
        const query = new URL(route.request().url()).searchParams;
        const keys = (query.get("keys") || "").split(",");
        if (tellsSpans && query.has("fromS")) {
          const [fromS, toS] = [Number(query.get("fromS")), Number(query.get("toS"))];
          askedSpans.push({ keys, fromS, toS });
          return route.fulfill({ json: spanHistory(keys, fromS, toS) });
        }
        const rangeS = Number(query.get("rangeS"));
        asked.push({ keys, rangeS });
        const answer = history(keys, rangeS);
        const readUntilS = Date.now() / 1000 - unreadS;
        const series = answer.series.map((line) => ({
          ...line,
          avg: line.avg.map((value, i) => (silent?.test(line.key) || answer.t[i] > readUntilS ? null : value)),
        }));
        return route.fulfill({ json: { ...answer, series } });
      },
    );
    await page.route(
      (url) => url.pathname === "/api/host/energy",
      (route) => {
        const query = new URL(route.request().url()).searchParams;
        const numbers = (name: string) => (query.get(name) || "").split(",").filter(Boolean).map(Number);
        const [edges, wanted] = [numbers("edges"), numbers("cards")];
        askedEnergy.push({ edges, cards: wanted });
        return drawn
          ? route.fulfill({ json: exampleEnergy(edges, wanted, drawn, unread) })
          : route.fulfill({ status: 500, json: { error: "Not now" } });
      },
    );
    await page.route(
      (url) => url.pathname === "/api/host/runs",
      (route) => {
        const rangeS = Number(new URL(route.request().url()).searchParams.get("rangeS"));
        askedRuns.push(rangeS);
        if (!runs) return route.fulfill({ status: 404, json: { error: "Not found" } });
        const answer = runs(rangeS);
        return route.fulfill({ json: tellsRefs ? withRefs(answer) : answer });
      },
    );
    await page.route(
      (url) => url.pathname === "/api/host/run",
      (route) => {
        const ref = new URL(route.request().url()).searchParams.get("ref") || "";
        askedRun.push(ref);
        return runs && tellsRefs
          ? route.fulfill({ json: exampleRun(withRefs(runs(KEPT_S)), ref) })
          : route.fulfill({ status: 404, json: { error: "Not found" } });
      },
    );
    await page.route(
      (url) => url.pathname === "/api/host/reads",
      (route) => {
        const query = new URL(route.request().url()).searchParams;
        if (query.has("fromS")) {
          const [fromS, toS] = [Number(query.get("fromS")), Number(query.get("toS"))];
          askedWindows.push({ fromS, toS });
          return route.fulfill({ json: exampleReadsWindow(fromS, toS, countsOthers) });
        }
        askedReads += 1;
        return route.fulfill({ json: exampleReads(paused, countsOthers) });
      },
    );
    await page.route(
      (url) => url.pathname === "/api/host/events",
      (route) => {
        const rangeS = Number(new URL(route.request().url()).searchParams.get("rangeS"));
        askedEvents.push(rangeS);
        return events
          ? route.fulfill({ json: events(rangeS) })
          : route.fulfill({ status: 404, json: { error: "Not found" } });
      },
    );
    await page.route(
      (url) => url.pathname === "/api/host/quiet",
      (route) => {
        const request = route.request();
        quiet.push({
          body: request.postDataJSON(),
          header: request.headers()["x-deckterm-request"],
        });
        return route.fulfill({
          json: { quiet: true, quietState: "on", quietSinceMs: Date.now() },
        });
      },
    );
  });

  // The examples are about a quarter of an hour. Before any code of the page runs, that is made
  // the range which the Monitor opens with and leaves out of the address, in place of six hours.
  const usualRange = (page: Page, usualS: number) =>
    page.addInitScript((seconds) => {
      type Data = { RANGES: { seconds: number; initial?: boolean }[] };
      let data: Data | undefined;
      Object.defineProperty(window, "HostMonitorData", {
        configurable: true,
        get: () => data,
        set: (own: Data) => {
          for (const range of own.RANGES) range.initial = range.seconds === seconds;
          data = own;
        },
      });
    }, usualS);

  // query: what the address of the page has when it is loaded. usualS: see usualRange(); null:
  // the page as it is.
  const open = async (page: Page, query = "", usualS: number | null = 900) => {
    if (usualS !== null) await usualRange(page, usualS);
    await resetAppState(page, query ? new URL(query, BASE_URL).toString() : BASE_URL);
    await waitForTerminal(page);
    await expect.poll(() => summaries).toBeGreaterThan(0);
  };

  // Without a figure of the toolbar: it opens on the tab that was chosen last.
  const openMonitor = async (page: Page) => {
    await openToolsSheet(page);
    await page.locator("#tools-sheet-monitor").click();
    await expect(surface(page)).toBeVisible();
  };

  // The events, by one of the ways that lead to them: "All n" where something needs a look, else
  // the sentence on top that nothing does.
  const openEvents = async (page: Page) => {
    const look = linePart(page, "look");
    await expect(look).toBeVisible();
    if ((await look.getAttribute("data-clear")) === "true") await look.click();
    else {
      await showTab(page, "Overview");
      await surface(page).locator(".host-monitor-overview-all").click();
    }
    await expect(detailTitle(page)).toHaveText("Events");
  };
  // Out of the open detail, by "Close" beside the tab and by "Back" in its place.
  const leaveDetail = async (page: Page) => {
    await detail(page).getByRole("button", { name: /^(Back|Close)$/ }).last().click();
    await expect(detail(page)).toBeHidden();
  };

  // Where the line on top and the tabs stand in the view, and how far that is scrolled.
  const topNow = (page: Page) =>
    surface(page).evaluate((el) => {
      const view = el.querySelector(".host-monitor-view")!;
      const { top, height } = view.getBoundingClientRect();
      const box = (selector: string) => {
        const own = el.querySelector(selector)!.getBoundingClientRect();
        return { top: own.top - top, bottom: own.bottom - top };
      };
      return {
        line: box(".host-monitor-line"),
        tabs: box(".host-monitor-tabs"),
        height,
        scrolled: view.scrollTop,
        sideways: view.scrollWidth - view.clientWidth,
      };
    });
  // Inside the view from top to bottom, with nothing over it that stays on top.
  const inSight = (page: Page, selector: string) =>
    surface(page).evaluate((el, name) => {
      const place = el.querySelector(name)!;
      const { left, top, bottom, width } = place.getBoundingClientRect();
      const view = el.querySelector(".host-monitor-view")!.getBoundingClientRect();
      if (width === 0 || top < view.top - 1 || bottom > view.bottom + 1) return false;
      return [top + 2, bottom - 2].every((y) => place.contains(document.elementFromPoint(left + width / 2, y)));
    }, selector);
  const titleOf = (series: string) => `.host-monitor-panel[data-series="${series}"] .host-monitor-panel-title`;
  const MAP = ".host-monitor-overview-now";
  const scrollToEnd = (page: Page) =>
    surface(page).locator(".host-monitor-view").evaluate((el) => {
      el.scrollTop = el.scrollHeight;
    });
  // A device of the array is missing, and the watch says so.
  const degrade = () => {
    health = exampleHealth();
    health.arrays[0].missing = 1;
    watch = { atMs: Date.now(), concerns: [{ ...exampleConcern(), id: "array", kind: "array-degraded", subject: { array: "md0" }, figure: 1 }] };
  };
  const things = (count: number) =>
    Array.from({ length: count }, (_, i) => ({
      ...exampleConcern(), id: `full ${i}`, kind: "volume-full", subject: { volume: `/data/${i}` }, figure: 92,
    }));

  // The switch is on and the reader has ended: the server keeps the cards' figures as they were
  // read last, with the time of that reading, and says nothing of who holds them.
  const pause = () => {
    cards = { quiet: true, quietState: "on", quietSinceMs: Date.now(), atMs: Date.now() };
    if (holders !== undefined) holders = null;
    if (engines !== undefined) engines = null;
  };
  // The same pause (pause() or hold() first) from a server that was started in it: no card was
  // ever read.
  const startedInPause = () => {
    const none = null as never;
    const own = summary();
    cards = {
      ...cards,
      atMs: none,
      gpus: own.gpus.map((gpu) => ({ ...gpu, utilPercent: none, memoryUsedBytes: none, powerW: none, tempC: none, tempLimitC: none })),
      totals: { ...own.totals, utilPercent: none, busyCount: none, memoryUsedBytes: none, memoryTotalBytes: none, powerW: none, powerLimitW: none, hottestC: none, hottestIndex: none },
    };
  };
  // The pause file is there, or (causes) could not be looked at: the server knows nothing of
  // itself either. open: what needed a look when that began.
  const hold = (causes: Partial<Paused> = {}, open: ReturnType<typeof exampleConcern>[] = []) => {
    pause();
    const none = null as never;
    cards = { ...cards, host: { cpuPercent: none, memoryUsedBytes: none, memoryTotalBytes: none, load1: none } };
    disks = { volumes: none, flows: { diskReadBytesPerS: none, diskWrittenBytesPerS: none, netReceivedBytesPerS: none, netSentBytesPerS: none } };
    holders = null;
    engines = null;
    groups = null;
    health = null;
    watch = open.length > 0 ? { atMs: Date.now(), concerns: open } : null;
    paused = { ...notPaused(), file: "present", fileSinceMs: Date.now(), cardsStopped: true, ...causes };
  };

  // Every part that a tab can have is there.
  const everything = () => {
    holders = exampleHolders();
    engines = [exampleFigures()];
    runs = exampleRuns;
    disks = exampleDisks();
    groups = exampleGroups();
    health = exampleHealth();
    events = exampleEvents;
    watch = { atMs: Date.now(), concerns: [exampleConcern()] };
  };
  // The same with runs whose times stay, so that each is the same one in every answer. The
  // first holder has a run that goes on.
  const lasting = () => {
    everything();
    const endS = Math.floor(Date.now() / 1000);
    runs = (rangeS) => exampleRuns(rangeS, endS);
    holders!.list[0].id = "c:whole";
  };
  // The holders of now are those whose runs go on, so that every head on Overview but the
  // program's leads to a run.
  const withOwnRuns = () => {
    holders!.list[0].id = "c:whole";
    holders!.list[1].id = "c:second";
    engines = [exampleFigures({ holderId: "c:whole" })];
  };
  // Five things that need a look: two lead to the cards, three to the server. count: the first of them.
  const fiveThings = (count = 5) => {
    everything();
    health!.arrays[0].missing = 1;
    const concerns = [
      exampleConcern(),
      { ...exampleConcern(), id: "array", kind: "array-degraded", subject: { array: "md0" }, figure: 1 },
      { ...exampleConcern(), id: "volume", kind: "volume-full", subject: { volume: "/data" }, figure: 92 },
      { ...exampleConcern(), id: "memory", kind: "memory-low", subject: {}, figure: 3 },
      { ...exampleConcern(), id: "reader", kind: "reader-silent", subject: {}, figure: null },
    ];
    watch = { atMs: Date.now(), concerns: concerns.slice(0, count) };
  };

  // So many summaries later, the last but one of which the page has drawn.
  const summariesLater = async (count: number) => {
    const before = summaries;
    await expect.poll(() => summaries).toBeGreaterThanOrEqual(before + count);
  };

  // Nothing is asked for behind a closed surface. The toolbar's strip keeps
  // its own rhythm of one summary every ten seconds.
  const expectNoMoreRequests = async (page: Page) => {
    await page.waitForTimeout(200);
    const before = { asked: asked.length, energy: askedEnergy.length, summaries };
    await page.waitForTimeout(INTERVAL_MS * 4);
    expect(asked.length).toBe(before.asked);
    expect(askedEnergy.length).toBe(before.energy);
    expect(summaries - before.summaries).toBeLessThanOrEqual(1);
  };

  test.describe("on a desktop", () => {
    test.beforeEach(async ({ page }) => {
      await resizeWindow(page, 1920, 900);
    });

    test("a figure of the GPU group opens the window at its panel", async ({ page }) => {
      await open(page);
      await figure(page, "gpus.power").click();
      await expect(surfaceWindow(page)).toBeVisible();
      await expect(surfaceWindow(page).locator(".surface-window-title")).toHaveText("Monitor");
      // The page's own header and backdrop are the sheet's.
      await expect(surface(page).locator(".setup-panel-header")).toBeHidden();
      await expect(surface(page).locator(".setup-panel-backdrop")).toBeHidden();
      await expectTab(page, "Overview");
      await expect(panel(page, "gpus.power")).toBeVisible();
      await expect(panel(page, "gpus.power")).toHaveClass(/is-called/);

      await expect(cardsNow(page)).toHaveCount(4);
      await expect(surface(page).locator(".host-monitor-panel")).toHaveCount(8);
      // A chart is drawn when it is shown: this one of the cards' four, and the server's three below.
      await expect(tabPanel(page, "Overview").locator(".host-monitor-panel canvas")).toHaveCount(1);

      const box = (await surfaceWindow(page).boundingBox())!;
      expect(Math.abs(box.width - 1240)).toBeLessThan(4);
      expect(Math.abs(box.height - 780)).toBeLessThan(4);
      // The view fills the window and scrolls by itself.
      const fits = await surface(page).evaluate((el) => {
        const body = el.closest(".surface-window-body") as HTMLElement;
        const view = el.querySelector(".host-monitor-view") as HTMLElement;
        return {
          outerScrolls: body.scrollHeight > body.clientHeight + 1,
          gap: Math.abs(body.clientHeight - view.getBoundingClientRect().height),
        };
      });
      expect(fits.outerScrolls).toBe(false);
      expect(fits.gap).toBeLessThan(2);
      await showTab(page, "Server");
      await expect(tabPanel(page, "Server").locator(".host-monitor-panel canvas")).toHaveCount(3);
    });

    test("the window has room for a detail beside the tab as it opens; on a smaller screen it keeps inside that", async ({ page }) => {
      await open(page);
      await openMonitor(page);
      await cardsNow(page).nth(1).click();
      await expect(detailTitle(page)).toHaveText("GPU 1");
      await expect(tabPanel(page, "Overview")).toBeVisible();
      const [own, content] = [(await detail(page).boundingBox())!, (await tabPanel(page, "Overview").boundingBox())!];
      expect(content.x + content.width).toBeLessThanOrEqual(own.x);
      await surfaceWindow(page).locator(".surface-window-close").click();

      await resizeWindow(page, 1000, 700);
      await openMonitor(page);
      const box = (await surfaceWindow(page).boundingBox())!;
      expect(box.x).toBeGreaterThanOrEqual(0);
      expect(box.x + box.width).toBeLessThanOrEqual(1000);
      expect(box.y + box.height).toBeLessThanOrEqual(700);
      await cardsNow(page).nth(1).click();
      await expect(detailTitle(page)).toHaveText("GPU 1");
      await expect(tabPanel(page, "Overview")).toBeHidden();
    });

    test("the action in More opens it once, and a second way in keeps the one window", async ({ page }) => {
      await open(page);
      await openToolsSheet(page);
      const action = page.locator("#tools-sheet-monitor");
      await expect(action).toBeVisible();
      await action.click();
      await expect(surfaceWindow(page)).toBeVisible();
      await expect(page.locator("#tools-sheet")).toBeHidden();
      await expectTab(page, "Overview");
      await figure(page, "gpus.temp").click();
      // The figure is chosen with it, as the menu and the address say.
      await expect(panel(page, "gpus.temp")).toBeVisible();
      await expect(panel(page, "gpus.temp")).toHaveClass(/is-called/);
      await expect(panel(page, "gpus.power")).toBeHidden();
      await expect(menuButton(page, "Figure")).toHaveAccessibleName("Figure: Temperature");
      await expect.poll(() => addressOf(page)).toEqual({ monitor: "overview", figure: "temperature" });
      await expect(surfaceWindow(page)).toHaveCount(1);
      await expect(surface(page).locator(".host-monitor-panel")).toHaveCount(8);
    });

    test("it opens with the last six hours, which the address leaves out; another range is written there", async ({ page }) => {
      runs = exampleRuns;
      await open(page, "", null);
      await openMonitor(page);
      const chosen = (name: string) => surface(page).getByRole("radio", { name, exact: true });
      await expect(chosen("6 h")).toHaveAttribute("aria-checked", "true");
      await expect.poll(() => askedRuns).toEqual([21_600]);
      await expect.poll(() => new Set(asked.map(({ rangeS }) => rangeS))).toEqual(new Set([21_600]));
      await expect.poll(() => addressOf(page)).toEqual({ monitor: "overview" });
      await chosen("15 min").click();
      await expect.poll(() => addressOf(page)).toEqual({ monitor: "overview", range: "900" });
      await expect.poll(() => asked.at(-1)?.rangeS).toBe(900);
    });

    test("another range asks the history for that range", async ({ page }) => {
      await open(page);
      await figure(page, "gpus.util").click();
      await expectTab(page, "Overview");
      await expect.poll(() => asked.length).toBeGreaterThan(0);
      expect(new Set(asked.map(({ rangeS }) => rangeS))).toEqual(new Set([900]));
      expect(asked[0].keys).toEqual(["gpus.util"]);
      expect(asked.every(({ keys }) => keys.length <= 16)).toBe(true);

      const ranges = surface(page).getByRole("radiogroup", { name: "Time range", exact: true }).getByRole("radio");
      const checked = surface(page).getByRole("radiogroup", { name: "Time range", exact: true }).getByRole("radio", { checked: true });
      await expect(ranges).toHaveText(["15 min", "1 h", "6 h", "24 h"]);
      await surface(page).getByRole("radio", { name: "24 h" }).click();
      await expect.poll(() => asked.at(-1)?.rangeS).toBe(86400);
      await expect(checked).toHaveText(["24 h"]);
      // The others are in a menu beside them, whose button says when one of them is chosen.
      await expect(menuButton(page, "Other time range")).toHaveAccessibleName("Other time range");
      await pick(page, "Other time range", "30 days");
      await expect.poll(() => asked.at(-1)?.rangeS).toBe(2_592_000);
      await expect(checked).toHaveCount(0);
      await expect(menuButton(page, "Time range")).toHaveCount(0);
      await surface(page).getByRole("radio", { name: "1 h", exact: true }).click();
      await expect(checked).toHaveText(["1 h"]);
      await expect(menuButton(page, "Other time range")).toHaveAccessibleName("Other time range");
    });

    test("the cards over time: two menus choose the figure and the cards, and only what is shown is asked for", async ({ page }) => {
      await open(page);
      await openMonitor(page);
      const shown = () =>
        tabPanel(page, "Overview").locator(".host-monitor-panel:visible").evaluateAll((els) => els.map((el) => (el as HTMLElement).dataset.series));
      const lastAsked = () => asked.at(-1)?.keys;
      const each = (part: string) => [0, 1, 2, 3].map((index) => `gpu.${index}.${part}`);
      const figures = menuButton(page, "Figure");
      await expect(figures).toHaveAccessibleName("Figure: Power");
      await expect(menuButton(page, "Cards")).toHaveAccessibleName("Cards: All together");
      await expect.poll(shown).toEqual(["gpus.power"]);
      await expect.poll(lastAsked).toEqual(["gpus.power"]);

      await pick(page, "Figure", "Memory");
      await expect.poll(shown).toEqual(["gpus.mem"]);
      await expect.poll(lastAsked).toEqual(["gpus.mem"]);
      await expect.poll(() => addressOf(page)).toEqual({ monitor: "overview", figure: "memory" });
      await pick(page, "Cards", "Each card");
      await expect.poll(lastAsked).toEqual(each("mem"));
      await expect(panel(page, "gpus.mem").locator(".host-monitor-legend-entry")).toHaveCount(4);

      // All four charts of every card are as many lines as one request may have.
      await pick(page, "Figure", "All four");
      await expect.poll(async () => (await shown()).sort()).toEqual(["gpus.mem", "gpus.power", "gpus.temp", "gpus.util"]);
      await expect.poll(() => [...(lastAsked() ?? [])].sort()).toEqual(["mem", "power", "temp", "util"].flatMap(each).sort());
      await expect.poll(() => addressOf(page)).toEqual({ monitor: "overview", cards: "each", figure: "all" });

      // By the keyboard: the arrows go through it, Escape gives the keyboard back.
      await figures.focus();
      await page.keyboard.press("ArrowDown");
      const item = (name: string) => surface(page).getByRole("menuitemradio", { name, exact: true });
      await expect(item("All four")).toBeFocused();
      await page.keyboard.press("Home");
      await expect(item("Power")).toBeFocused();
      await page.keyboard.press("Escape");
      await expect(figures).toBeFocused();
      await expect(figures).toHaveAttribute("aria-expanded", "false");
      await expect(surfaceWindow(page)).toBeVisible();
      await page.keyboard.press("ArrowDown");
      await page.keyboard.press("Home");
      await page.keyboard.press("Enter");
      await expect.poll(lastAsked).toEqual(each("power"));
      await expect(figures).toBeFocused();

      // A press beside an open menu closes it.
      await figures.click();
      await expect(item("Busy")).toBeVisible();
      await surface(page).getByRole("heading", { name: "The cards over time" }).click();
      await expect(item("Busy")).toBeHidden();
    });

    test("the quiet switch asks first and posts through the page's API client", async ({ page }) => {
      await open(page);
      await figure(page, "gpus.util").click();
      const resume = nowLine(page).getByRole("button", { name: "Resume GPU sampling" });
      await expect(resume).toHaveCount(0);
      await pressInMore(page, "Pause GPU sampling");
      expect(quiet).toEqual([]);
      // The summaries after the switch say it too.
      page.on("request", (request) => {
        if (new URL(request.url()).pathname === "/api/host/quiet") cards = { quiet: true, quietState: "on", quietSinceMs: Date.now() };
      });
      await surface(page).getByRole("button", { name: "Pause sampling" }).click();
      await expect.poll(() => quiet.length).toBe(1);
      expect(quiet[0].body).toEqual({ quiet: true });
      expect(quiet[0].header).toBeTruthy();
      // While it is paused the way out of that stands on the line itself.
      await expect(resume).toBeVisible();
      await expect(resume).toHaveText("Resume");
      await expect(resume).toBeFocused();
      cards = {};
      await expect(resume).toHaveCount(0);
    });

    test("the switch says when something is running on the cards", async ({ page }) => {
      holders = exampleHolders();
      await open(page);
      await figure(page, "gpus.util").click();
      await pressInMore(page, "Pause GPU sampling");
      const question = surface(page).getByRole("group", { name: "Pause GPU sampling?" });
      const running = question.getByText(
        "Something is running on the cards now. Switching the reader changes the conditions inside a running job.",
      );
      await expect(running).toBeVisible();
      // The list is gone and no card is busy: not known.
      const idle = summary().gpus.map((gpu) => ({ ...gpu, utilPercent: 0 }));
      cards = { gpus: idle };
      holders = null;
      const unknown = question.getByText(
        "It is not known whether something is running on the cards. If a job is running, switching the reader changes the conditions inside it.",
      );
      await expect(unknown).toBeVisible();
      await expect(running).toBeHidden();
      // The cards are known to be free: the question stays, without a sentence.
      holders = { atMs: Date.now(), list: [] };
      await expect(unknown).toBeHidden();
      await expect(running).toBeHidden();
      await expect(question).toBeVisible();
      expect(quiet).toEqual([]);
    });

    test("resuming asks when it is not known whether the cards are free", async ({ page }) => {
      const gpus = summary().gpus.map((gpu) => ({ ...gpu, utilPercent: null as unknown as number }));
      cards = { quiet: true, quietState: "on", gpus };
      holders = null;
      await open(page);
      await figure(page, "gpus.util").click();
      await surface(page).getByRole("button", { name: "Resume GPU sampling" }).click();
      const question = surface(page).getByRole("group", { name: "Resume GPU sampling?" });
      await expect(question.getByText("It is not known whether something is running on the cards.")).toBeVisible();
      expect(quiet).toEqual([]);
      await question.getByRole("button", { name: "Resume sampling" }).click();
      await expect.poll(() => quiet.map(({ body }) => body)).toEqual([{ quiet: false }]);
    });

    test("Overview says who holds each card, and the table on Server lists every holder once", async ({ page }) => {
      holders = exampleHolders();
      await open(page);
      await figure(page, "gpus.util").click();
      await expect(headsNow(page).locator(".host-monitor-overview-head-name")).toHaveText(["example-model-70b", "example-model-q4.gguf", "python"]);
      await expect(headsNow(page).locator(".host-monitor-overview-head-name").first()).toHaveAttribute("title", "vLLM · example-org/example-model-70b");
      // Nothing in it is wider than the window.
      const view = surface(page).locator(".host-monitor-view");
      expect(await view.evaluate((el) => el.scrollWidth - el.clientWidth)).toBeLessThan(2);

      await showTab(page, "Server");
      const table = surface(page).getByRole("table", { name: "Processes on the cards" });
      const rows = surface(page).locator(".host-monitor-holder");
      await expect(table).toBeVisible();
      await expect(table.getByRole("columnheader").first()).toBeVisible();
      await expect(rows).toHaveCount(3);
      const cell = (row: number, part: string) => rows.nth(row).locator(`[data-part="${part}"]`);
      await expect(cell(0, "who")).toHaveText("vLLM");
      await expect(cell(0, "model")).toHaveText("example-org/example-model-70b");
      // Its cards, each a way to that card's detail, and what it has on each.
      await expect(cell(0, "cards")).toContainText("2 of 4");
      await expect(cell(0, "cards").getByRole("button")).toHaveText([/GPU 0$/, /GPU 1$/]);
      await expect(cell(0, "memory")).toHaveText("82 GiB");
      await expect(cell(0, "memory")).toHaveAttribute("title", "GPU 0: 41 GiB, GPU 1: 41 GiB");
      await expect(cell(0, "container")).toHaveText("3f2a9c1d7b4e");
      await expect(cell(0, "running")).toHaveText("3 h 5 min");
      await expect(cell(0, "settings").locator(".host-monitor-holder-setting")).toHaveCount(4);
      await expect(cell(0, "account").locator(".host-monitor-holder-own")).toBeHidden();
      await expect(cell(2, "account").locator(".host-monitor-holder-own")).toBeVisible();
      await expect(cell(2, "container")).toHaveText("–");
      await expect(cell(2, "running")).toHaveText("n/a");

      expect(await view.evaluate((el) => el.scrollWidth - el.clientWidth)).toBeLessThan(2);
    });

    test("free cards and cards nobody knows about have no table", async ({ page }) => {
      holders = { atMs: Date.now(), list: [] };
      await open(page);
      await figure(page, "gpus.util").click();
      const words = surface(page).locator(".host-monitor-overview-words");
      const section = surface(page).locator(".host-monitor-holders");
      const table = section.getByRole("table");
      // The first card reports 40 GiB in use, which no process accounts for.
      await expect(words).toHaveText(["No process listed", "Free", "Free", "Free"]);
      await showTab(page, "Server");
      await expect(section).toContainText("No process is listed on the cards");
      await expect(table).toBeHidden();
      await showTab(page, "Overview");
      holders = null;
      await expect(words).toHaveText(["", "", "", ""]);
      await expect(mapNow(page)).toContainText("Which processes are on the cards is not known now");
      await showTab(page, "Server");
      await expect(section).toContainText("Which processes are on the cards is not known now");
      await expect(table).toBeHidden();
      holders = exampleHolders();
      await expect(table).toBeVisible();
    });

    test("a server that does not say who holds the cards gets no line about it", async ({ page }) => {
      await open(page);
      await figure(page, "gpus.util").click();
      await expect(cardsNow(page)).toHaveCount(4);
      await expect(surface(page).locator(".host-monitor-overview-words").first()).toBeHidden();
      await expect(mapNow(page)).not.toContainText("Which processes are on the cards");
      await showTab(page, "Server");
      await expect(surface(page).locator(".host-monitor-holders")).toBeHidden();
    });

    test("the runs stand on a lane per card, and the ended ones in a list that its line closes", async ({ page }) => {
      runs = exampleRuns;
      await open(page);
      await figure(page, "gpus.util").click();
      await showTab(page, "Runs");
      const band = surface(page).locator(".host-monitor-runs");
      await expect(band).toBeVisible();
      await expect(band.locator(".host-monitor-run-card")).toHaveText(["●GPU 0", "■GPU 1", "▲GPU 2", "◆GPU 3"]);
      const lane = (index: number) => band.locator(".host-monitor-run-track").nth(index);
      const segments = (index: number) => lane(index).locator(".host-monitor-run-segment");
      for (const [index, count] of [1, 1, 2, 1].entries()) await expect(segments(index)).toHaveCount(count);
      await expect(segments(0)).toHaveText("vLLM · example-model-70b");
      await expect(segments(0)).toHaveAttribute("title", /on GPU 0 and GPU 1\. .*still running\. Began before this range\.$/);
      await expect(band.locator(".host-monitor-run-gap")).toHaveCount(4);
      await expect(band.locator(".host-monitor-runs-key")).toBeVisible();

      // Places in the lane: the whole of it, and two runs with a gap between.
      const box = async (locator: ReturnType<typeof lane>) => (await locator.boundingBox())!;
      const track = await box(lane(0));
      const whole = await box(segments(0));
      expect(Math.abs(whole.x - track.x)).toBeLessThan(2);
      expect(Math.abs(whole.x + whole.width - track.x - track.width)).toBeLessThan(2);
      const share = (x: number) => (x - track.x) / track.width;
      // What was not read covers its lane from top to bottom, and nothing else.
      const gap = await box(lane(0).locator(".host-monitor-run-gap"));
      expect(Math.abs(gap.y - track.y)).toBeLessThan(1);
      expect(Math.abs(gap.height - track.height)).toBeLessThan(1);
      const second = await box(segments(2).nth(1));
      expect(share(second.x)).toBeGreaterThan(0.33);
      expect(share(second.x)).toBeLessThan(0.47);
      expect(share(second.x + second.width)).toBeGreaterThan(0.99);

      // The list is open until its line is pressed.
      const line = band.getByRole("button", { name: "Run history (2)" });
      const table = surface(page).getByRole("table", { name: "Run history" });
      await expect(line).toHaveAttribute("aria-expanded", "true");
      await expect(table).toBeVisible();
      await line.click();
      await expect(line).toHaveAttribute("aria-expanded", "false");
      await expect(table).toBeHidden();
      await line.click();
      await expect(line).toHaveAttribute("aria-expanded", "true");
      await expect(table).toBeVisible();
      const rows = surface(page).locator(".host-monitor-earlier-run");
      await expect(rows).toHaveCount(2);
      const cell = (row: number, part: string) => rows.nth(row).locator(`[data-part="${part}"]`);
      await expect(cell(0, "cards")).toHaveText("▲GPU 2");
      await expect(cell(1, "cards")).toHaveText("◆GPU 3");
      await expect(cell(1, "model")).toHaveText("example-org/example-model-70b");
      await expect(cell(1, "memory")).toHaveText("40 GiB");
      await expect(surface(page).locator(".host-monitor-more-runs")).toBeHidden();

      // Both ways: a segment marks its row, a row its segment.
      await segments(3).hover();
      await expect(rows.nth(1)).toHaveAttribute("data-lit", "true");
      await expect(rows.nth(0)).toHaveAttribute("data-lit", "false");
      await rows.nth(0).hover();
      await expect(segments(2).nth(0)).toHaveAttribute("data-lit", "true");
      await expect(segments(3)).toHaveAttribute("data-lit", "false");

      // The moment under a chart's cursor is a line across the lanes. The charts are on
      // another tab, and the pointer has left them before the lanes are seen again: the
      // line is read behind the tab.
      const moment = band.locator(".host-monitor-run-cursor");
      await expect(moment).toBeHidden();
      await showTab(page, "Overview");
      await expect(moment).toHaveJSProperty("hidden", true);
      await panel(page, "gpus.util").locator(".u-over").hover();
      await expect(moment).toHaveJSProperty("hidden", false);

      // One card alone has one lane: the choice of cards holds on every tab.
      await showTab(page, "Runs");
      await pick(page, "Cards", "GPU 3");
      await expect(band.locator(".host-monitor-run-track")).toHaveCount(1);
      await expect(segments(0)).toHaveCount(1);

      const view = surface(page).locator(".host-monitor-view");
      expect(await view.evaluate((el) => el.scrollWidth - el.clientWidth)).toBeLessThan(2);
    });

    test("the band is one stop for the keyboard, and selecting an ended run opens its row", async ({ page }) => {
      runs = exampleRuns;
      await open(page);
      await figure(page, "gpus.util").click();
      await showTab(page, "Runs");
      const band = surface(page).locator(".host-monitor-runs");
      const segment = (card: number, place = 0) =>
        band.locator(".host-monitor-run-track").nth(card).locator(".host-monitor-run-segment").nth(place);
      await expect(band.locator(".host-monitor-run-segment")).toHaveCount(5);
      await expect(band.locator('.host-monitor-run-segment[tabindex="0"]')).toHaveCount(1);
      await band.locator(".host-monitor-runs-toggle").click();
      // Nothing under the pointer once the list is open again.
      await page.mouse.move(0, 0);
      await segment(0).focus();
      await page.keyboard.press("ArrowDown");
      await expect(segment(1)).toBeFocused();
      await page.keyboard.press("ArrowDown");
      await page.keyboard.press("Home");
      await expect(segment(2)).toBeFocused();
      await page.keyboard.press("End");
      await expect(segment(2, 1)).toBeFocused();
      await page.keyboard.press("ArrowLeft");
      await expect(segment(2)).toBeFocused();
      await expect(band.locator('.host-monitor-run-segment[tabindex="0"]')).toHaveCount(1);
      await expect(band.locator(".host-monitor-run-text")).toHaveText((await segment(2).getAttribute("title"))!);

      const rows = surface(page).locator(".host-monitor-earlier-run");
      await expect(rows.first()).toBeHidden();
      await page.keyboard.press("Enter");
      await expect(rows.first()).toBeInViewport();
      await expect(rows.first()).toHaveAttribute("data-lit", "true");
      // Tab leaves the band, over the way to the detail of the run that was pressed.
      await page.keyboard.press("Tab");
      const details = band.locator(".host-monitor-run-details");
      await expect(details).toBeFocused();
      await expect(details).toHaveText("Details of vLLM · example-model-70b");
      await expect(details).toHaveAttribute("title", / on GPU 2\. /);
      await page.keyboard.press("Tab");
      await expect(band.locator(".host-monitor-runs-toggle")).toBeFocused();
    });

    test("what a run used: two columns, n/a for what is not known, and at least for a part", async ({ page }) => {
      runs = (rangeS) => {
        const answer = exampleRuns(rangeS);
        const [whole, first, ended, second] = answer.runs;
        whole.usage = exampleUsage({ energyWh: 1234 });
        first.usage = exampleUsage({ coveredS: 540 });
        ended.usage = null;
        second.usage = exampleUsage();
        return answer;
      };
      holders = exampleHolders();
      holders.list[0].id = "c:whole";
      holders.list[0].startedAtS = null as unknown as number;
      await open(page);
      await figure(page, "gpus.util").click();
      await showTab(page, "Runs");
      const band = surface(page).locator(".host-monitor-runs");
      await expect(band.locator(".host-monitor-run-text")).toContainText("runs that share a card are each told the whole card's.");
      const table = surface(page).getByRole("table", { name: "Run history" });
      await expect(table.getByRole("columnheader")).toHaveText([
        "Run", "Model", "Cards", "Started", "Ended", "Duration", "Most memory", "Busy", "Energy",
      ]);
      const rows = surface(page).locator(".host-monitor-earlier-run");
      const cell = (row: number, part: string) => rows.nth(row).locator(`[data-part="${part}"]`);
      await expect(cell(0, "busy")).toHaveText("87%");
      await expect(cell(0, "energy")).toHaveText("at least 192 Wh");
      await expect(rows.nth(0)).toHaveAttribute("title", /average power 640 W, hottest 78 °C\. Figures for 9 of 13 min\./);
      await expect(cell(1, "busy")).toHaveText("n/a");
      await expect(cell(1, "energy")).toHaveText("n/a");
      await band.locator(".host-monitor-run-track").nth(2).locator(".host-monitor-run-segment").first().hover();
      await expect(band.locator(".host-monitor-run-text")).toContainText("Its cards: busy 87% on average, at least 192 Wh.");

      const view = surface(page).locator(".host-monitor-view");
      expect(await view.evaluate((el) => el.scrollWidth - el.clientWidth)).toBeLessThan(2);

      // The holder with a run still going, beside its running time.
      await showTab(page, "Server");
      const held = surface(page).locator(".host-monitor-holder");
      await expect(held.nth(0).locator('[data-part="busy"]')).toHaveText("87%");
      await expect(held.nth(0).locator('[data-part="energy"]')).toHaveText("1.23 kWh");
      await expect(held.nth(1).locator('[data-part="energy"]')).toHaveText("n/a");
      expect(await view.evaluate((el) => el.scrollWidth - el.clientWidth)).toBeLessThan(2);
    });

    test.describe("runs compared", () => {
      const compare = (page: Page) => surface(page).locator(".host-monitor-compare");
      const configurations = (page: Page) => compare(page).locator(".host-monitor-compare-row");
      const cell = (page: Page, row: number, part: string) => configurations(page).nth(row).locator(`[data-part="${part}"]`);
      const lane = (page: Page) => tabPanel(page, "Runs").locator(".host-monitor-run-track").first().locator(".host-monitor-run-segment");
      const openComparison = async (page: Page, name = "Compare configurations (2)") => {
        await open(page);
        await figure(page, "gpus.util").click();
        await showTab(page, "Runs");
        await surface(page).getByRole("radio", { name: "6 h", exact: true }).click();
        const line = surface(page).getByRole("button", { name });
        await expect(line).toHaveAttribute("aria-expanded", "false");
        await expect(compare(page)).toBeHidden();
        await line.click();
        await expect(line).toHaveAttribute("aria-expanded", "true");
        await expect(compare(page)).toBeVisible();
      };

      test("two configurations of five runs, mixed in time: how far each scatters and how they lie to each other", async ({ page }) => {
        runs = exampleTrials();
        await openComparison(page);
        const table = surface(page).getByRole("table", { name: "Compare configurations, example-org/example-model-70b" });
        await expect(table).toBeVisible();
        await expect(configurations(page)).toHaveCount(2);
        const told = async (row: number) =>
          Promise.all(["who", "runs", "middle", "range", "spread", "against"].map((part) => cell(page, row, part).innerText()));
        expect(await told(0)).toEqual(["vLLM · 2 cards · max-num-seqs 128", "5", "1,840/s", "1,822 to 1,861/s", "2.1 %", "reference"]);
        expect(await told(1)).toEqual([
          "vLLM · 2 cards · max-num-seqs 256", "5", "1,917/s", "1,902 to 1,934/s", "1.7 %",
          "+4.2 %, every run above every run of the reference",
        ]);
        await expect(compare(page)).toContainText("Other flags, environment variables, the engine's version and the load are not seen");

        // One scale: every dot of the second strip is right of every dot of the first.
        const dots = (row: number) =>
          cell(page, row, "strip").locator(".host-monitor-compare-dot").evaluateAll((els) => els.map((el) => el.getBoundingClientRect().left));
        const [first, second] = [await dots(0), await dots(1)];
        expect([first.length, second.length]).toEqual([5, 5]);
        expect(Math.min(...second)).toBeGreaterThan(Math.max(...first));
        await expect(compare(page).locator(".host-monitor-compare-head .host-monitor-compare-end")).toHaveText(["1,822/s", "1,934/s"]);

        // Pointing at a configuration lights all its runs on the band.
        await cell(page, 1, "middle").hover();
        const lit = () => lane(page).evaluateAll((els) => els.flatMap((el, i) => ((el as HTMLElement).dataset.lit === "true" ? [i] : [])));
        await expect.poll(lit).toEqual(VARIANT_RUNS);

        // Another figure, another reference.
        await compare(page).getByRole("radio", { name: "Average power" }).click();
        await expect(cell(page, 0, "middle")).toHaveText("1,004 W");
        await compare(page).getByRole("button", { name: "max-num-seqs 256" }).click();
        await compare(page).getByRole("button", { name: "Compare against this" }).click();
        await expect(cell(page, 1, "against")).toHaveText("reference");
        await expect(cell(page, 0, "against")).toContainText("the runs overlap");

        const view = surface(page).locator(".host-monitor-view");
        expect(await view.evaluate((el) => el.scrollWidth - el.clientWidth)).toBeLessThan(2);
      });

      test("one run apart from the others is a ring and a word; one run alone has no spread", async ({ page }) => {
        // Eleven runs: the last is of another model, and one of the first configuration is slow.
        const rates = [...MIXED_RATES.map((rate) => (rate === 1822 ? 1500 : rate)), 1700];
        runs = exampleTrials(rates, (trials) => [
          ...trials.slice(0, -1),
          { ...trials.at(-1)!, model: "example-org/other-model", settings: [] },
        ]);
        await openComparison(page, "Compare configurations (3)");
        await expect(compare(page).getByRole("table")).toHaveCount(2);
        await expect(cell(page, 0, "spread")).toContainText("lowest run apart");
        const rings = compare(page).locator('.host-monitor-compare-dot[data-apart="true"]');
        await expect(rings).toHaveCount(1);
        const borders = await rings.evaluate((el) => getComputedStyle(el).borderTopWidth);
        expect(borders).toBe("2px");
        await expect(cell(page, 2, "who")).toHaveText("vLLM · 2 cards");
        await expect(cell(page, 2, "middle")).toHaveText("1,700/s");
        await expect(cell(page, 2, "spread")).toHaveText("one run");
      });

      test("without the engines' figures the choices with tokens are missing, and it says why", async ({ page }) => {
        runs = exampleTrials(MIXED_RATES.map(() => null));
        await openComparison(page);
        const choice = compare(page).getByRole("radiogroup", { name: "What is compared" });
        await expect(choice.getByRole("radio")).toHaveText(["Average power", "Busy", "Hottest"]);
        await expect(choice.getByRole("radio", { name: "Average power" })).toBeChecked();
        await expect(compare(page)).toContainText(
          "No run here has tokens per second for its steady part (that takes a steady part, and the engines' own figures read while it lasted): power and busy share alone do not say which configuration is faster.",
        );
        await expect(cell(page, 0, "middle")).toHaveText("1,004 W");
      });

      test("the runs' own records: a table for what was varied, with the harness's figure first and a label per run", async ({ page }) => {
        runs = exampleRecorded();
        await openComparison(page);
        const name = "example-org/example-model-70b · batch-size";
        await expect(surface(page).getByRole("table", { name: `Compare configurations, ${name}` })).toBeVisible();
        await expect(compare(page).locator(".host-monitor-compare-model-name")).toHaveText([name]);
        const choice = compare(page).getByRole("radiogroup", { name: "What is compared" });
        await expect(choice.getByRole("radio")).toHaveText([
          "tokens per s (run record)", "first token s (run record)", "Average power", "Busy", "Hottest",
        ]);
        await expect(choice.getByRole("radio").first()).toBeChecked();
        const told = async (row: number) =>
          Promise.all(["who", "runs", "middle", "range", "spread", "against"].map((part) => cell(page, row, part).innerText()));
        // The one that the records name the reference stands first.
        expect(await told(0)).toEqual(["vLLM · 2 cards · 16", "2", "402", "400 to 404", "1.0 %", "reference"]);
        expect(await told(1)).toEqual(["vLLM · 2 cards · 32", "2 of 3", "442", "440 to 444", "0.9 %", "+10.0 %, too few runs to say more"]);
        await expect(compare(page)).toContainText("This figure is from each run's own record, written by the harness that started the run");
        await expect(compare(page)).toContainText("the axis and value of their records");
        await expect(compare(page)).not.toContainText("No run here has tokens per second");

        // The warm-up stays in the list and says why it does not count, for every figure.
        await configurations(page).nth(1).getByRole("button").click();
        const trials = compare(page).locator(".host-monitor-compared-run");
        await expect(compare(page).getByRole("columnheader", { name: "Label" })).toBeVisible();
        await expect(trials.locator('[data-part="label"]')).toHaveText(["warm-up", "32-01", "32-02"]);
        await expect(trials.first().locator('[data-part="said"]')).toHaveText('not counted: its record says "warm-up"');
        await choice.getByRole("radio", { name: "Average power" }).click();
        await expect(cell(page, 1, "runs")).toHaveText("2 of 3");
        await expect(cell(page, 1, "middle")).toHaveText("1,002 W");
        await expect(trials.first().locator('[data-part="said"]')).toHaveText('not counted: its record says "warm-up"');
        await expect(compare(page)).toContainText("Every figure is of a run's steady part");

        // The head stands over its column.
        const left = async (locator: ReturnType<typeof compare>) => (await locator.boundingBox())!.x;
        for (const part of ["label", "cards", "figure", "steady"]) {
          const head = compare(page).locator(`.host-monitor-compared-head [data-part="${part}"]`);
          expect(Math.abs((await left(head)) - (await left(trials.first().locator(`[data-part="${part}"]`))))).toBeLessThan(1);
        }
        const view = surface(page).locator(".host-monitor-view");
        expect(await view.evaluate((el) => el.scrollWidth - el.clientWidth)).toBeLessThan(2);
      });

      test("the list of runs shows a run's label, and its title all its record says", async ({ page }) => {
        runs = exampleRecorded();
        await openComparison(page);
        const rows = surface(page).locator(".host-monitor-earlier-run");
        await expect(rows.locator('[data-part="who"]')).toHaveText(["16-02 · vLLM", "32-02 · vLLM", "16-01 · vLLM", "32-01 · vLLM", "warm-up · vLLM"]);
        await expect(rows.first()).toHaveAttribute("title", /Its own record: 16-02; batch-size 16 \(reference\); it counts; tokens per s 404, first token s 0\.4\./);
        await expect(lane(page).first()).toHaveAttribute("title", /^warm-up · vLLM · .*Not counted: its record says "warm-up"\.$/);
      });

      test("runs known from their record alone: a lane of their own, rows that say so, and a place along the axis", async ({ page }) => {
        runs = exampleMissed();
        await openComparison(page, "Compare configurations (4)");
        const band = surface(page).locator(".host-monitor-runs");
        await expect(band.locator(".host-monitor-run-card")).toHaveText(["●GPU 0", "■GPU 1", "▲GPU 2", "◆GPU 3", "○Recorded only"]);
        const own = band.getByRole("group", { name: "Recorded only", exact: true });
        const stretches = own.locator(".host-monitor-run-segment");
        await expect(stretches).toHaveText(["16-03", "64-01"]);
        await expect(stretches.first()).toHaveAttribute("title", /^16-03, from the record only: no run the Monitor recorded belongs to it\. Its record names no container, so the same run may also be listed as seen\. From .*, for 30 min\.$/);
        // Told apart from a run that was seen by more than a colour.
        const look = (locator: ReturnType<typeof lane>) =>
          locator.evaluate((el) => [getComputedStyle(el).borderTopStyle, getComputedStyle(el).borderTopWidth]);
        expect(await look(stretches.first())).toEqual(["dashed", "1px"]);
        expect((await look(lane(page).first()))[1]).toBe("0px");
        // The name of the lane keeps to its place, and the lanes to one width.
        const box = async (locator: ReturnType<typeof lane>) => (await locator.boundingBox())!;
        const [name, track, first] = [
          await box(own.locator(".host-monitor-run-card-label")), await box(own.locator(".host-monitor-run-track")), await box(band.locator(".host-monitor-run-track").first()),
        ];
        expect(name.x + name.width).toBeLessThanOrEqual(track.x);
        expect([track.x, track.width]).toEqual([first.x, first.width]);

        // Its stretch leads to its row by the keyboard. Nothing that scrolls by gets under
        // the pointer, which goes before the focus.
        await page.mouse.move(0, 0);
        await lane(page).first().focus();
        for (let i = 0; i < 4 && !(await own.evaluate((el) => el.contains(document.activeElement))); i += 1) await page.keyboard.press("ArrowDown");
        // The nearest in time to the first run that was seen.
        await expect(stretches.nth(1)).toBeFocused();
        await page.keyboard.press("ArrowLeft");
        await expect(stretches.first()).toBeFocused();
        await page.keyboard.press("End");
        await expect(stretches.nth(1)).toBeFocused();
        await page.keyboard.press("Enter");
        const rows = surface(page).locator(".host-monitor-earlier-run");
        await expect(rows).toHaveCount(8);
        const row = rows.filter({ hasText: "64-01" });
        await expect(row).toBeInViewport();
        await expect(row).toHaveAttribute("data-lit", "true");
        const part = (name: string) => row.locator(`[data-part="${name}"]`);
        for (const unknown of ["model", "cards", "memory"]) await expect(part(unknown)).toHaveText("n/a");
        await expect(part("source")).toHaveText(
          'From the record only: no run the Monitor recorded belongs to it. Its own record: batch-size 64; it counts; kind "measured"; tokens per s 500.',
        );
        await expect(rows.filter({ hasText: "64-02" }).locator('[data-part="ended"]')).toHaveText("n/a");
        await expect(surface(page).locator(".host-monitor-earlier-note")).toBeHidden();

        // Along the axis: a table of their own, which names no model, behind that of the runs
        // that were seen; each has its own reference.
        await expect(compare(page).locator(".host-monitor-compare-model-name")).toHaveText(["example-org/example-model-70b · batch-size", "Model not known · batch-size"]);
        const told = async (place: number) => Promise.all(["who", "runs", "middle"].map((name) => cell(page, place, name).innerText()));
        expect([await told(0), await told(1), await told(2), await told(3)]).toEqual([
          ["vLLM · 2 cards · 16", "2", "402"], ["vLLM · 2 cards · 32", "2 of 3", "442"],
          ["Recorded only · 16", "1", "408"], ["Recorded only · 64", "1", "500"],
        ]);
        await expect(cell(page, 0, "against")).toHaveText("reference");
        await expect(cell(page, 2, "against")).toHaveText("reference");
        await expect(compare(page).locator(".host-monitor-compare-note").filter({ visible: true })).toHaveCount(0);
        await expect(compare(page)).toContainText("2 of 7 compared runs are known from their records only");
        await configurations(page).nth(2).getByRole("button").click();
        const trial = compare(page).locator(".host-monitor-compared-run").filter({ hasText: "16-03" });
        await expect(trial.locator('[data-part="steady"]')).toHaveText("n/a");
        await expect(trial.locator('[data-part="said"]')).toHaveText(
          "from the record only: no run the Monitor recorded belongs to it; its record names no container, so the same run may also be listed as seen",
        );
        // The Monitor's own figure leaves them out.
        await compare(page).getByRole("radio", { name: "Average power" }).click();
        await expect(configurations(page)).toHaveCount(2);
        await expect(cell(page, 0, "runs")).toHaveText("2");
        await expect(compare(page)).toContainText("2 runs known from their records only are not compared by this figure");
        const view = surface(page).locator(".host-monitor-view");
        expect(await view.evaluate((el) => el.scrollWidth - el.clientWidth)).toBeLessThan(2);
      });

      test("more of them than are answered: a line under the list, by the lane and in their table", async ({ page }) => {
        const answered = exampleMissed();
        runs = (rangeS) => ({ ...answered(rangeS), recordedTruncated: true });
        await openComparison(page, "Compare configurations (4)");
        const CUT = "Not every run known from its record only is shown: choose a shorter range.";
        const note = surface(page).locator(".host-monitor-earlier-note");
        await expect(note).toHaveText(CUT);
        await expect(tabPanel(page, "Runs").locator(".host-monitor-run-note")).toHaveText(CUT);
        await expect(compare(page).locator(".host-monitor-compare-note").filter({ visible: true })).toHaveText([CUT]);
        const [below, table] = [(await note.boundingBox())!, (await surface(page).getByRole("table", { name: "Run history" }).boundingBox())!];
        expect(below.y).toBeGreaterThanOrEqual(table.y + table.height - 1);
      });

      test("a server that reads no records: the comparison and the list are as they were", async ({ page }) => {
        const trials = exampleTrials(MIXED_RATES, (all) => all.map((trial) => ({ ...trial, record: null })));
        runs = (rangeS) => ({ ...trials(rangeS), records: null });
        await openComparison(page);
        await expect(compare(page).locator(".host-monitor-compare-model-name")).toHaveText(["example-org/example-model-70b"]);
        await expect(compare(page).getByRole("radio")).toHaveText(["Tokens per second", "Tokens per Wh", "Average power", "Busy", "Hottest"]);
        await configurations(page).first().getByRole("button").click();
        await expect(compare(page).locator(".host-monitor-compared-run")).toHaveCount(5);
        await expect(compare(page).getByRole("columnheader", { name: "Steady part" })).toBeVisible();
        await expect(compare(page).getByRole("columnheader", { name: "Label" })).toHaveCount(0);
        await expect(compare(page)).toContainText("Other flags, environment variables, the engine's version and the load are not seen");
        await expect(surface(page).locator('.host-monitor-earlier-run [data-part="who"]').first()).toHaveText("vLLM");
      });

      for (const [name, refs] of [
        ["a run's detail", true],
        ["a run's row, from a server that sends no reference", false],
      ] as const) {
        test(`from a configuration to ${name} by keyboard`, async ({ page }) => {
          tellsRefs = refs;
          runs = exampleTrials();
          await openComparison(page);
          // Nothing that scrolls by gets under the pointer.
          await page.mouse.move(0, 0);
          await surface(page).locator(".host-monitor-compare-toggle").focus();
          await page.keyboard.press("Tab");
          const radio = (name: string) => compare(page).getByRole("radio", { name });
          await expect(radio("Tokens per second")).toBeFocused();
          await page.keyboard.press("ArrowRight");
          await expect(radio("Tokens per Wh")).toBeFocused();
          await expect(radio("Tokens per Wh")).toBeChecked();
          await page.keyboard.press("Tab");
          await page.keyboard.press("Tab");
          const configuration = configurations(page).nth(1).getByRole("button");
          await expect(configuration).toBeFocused();
          await page.keyboard.press("Enter");
          await expect(configuration).toHaveAttribute("aria-expanded", "true");
          const trials = compare(page).locator(".host-monitor-compared-run");
          await expect(trials).toHaveCount(5);
          await expect(trials.first().locator('[data-part="steady"]')).toContainText("9 of 13 min, ");
          await page.keyboard.press("Tab");
          await expect(compare(page).getByRole("button", { name: "Compare against this" })).toBeFocused();
          await page.keyboard.press("Tab");
          await expect(trials.first().getByRole("button")).toBeFocused();
          await page.keyboard.press("Enter");
          // The oldest run but one of ten.
          if (refs) {
            // With the figure of the toolbar that opened the Monitor.
            const address = { monitor: "run", run: refFor("c:trial-1"), from: "runs", range: "21600", figure: "busy" };
            await expectDetail(page, "Runs", "vLLM · example-org/example-model-70b", address);
            return;
          }
          const row = surface(page).locator(".host-monitor-earlier-run").nth(8);
          await expect(row).toBeInViewport();
          await expect(row).toHaveAttribute("data-lit", "true");
          await expect(lane(page).nth(1)).toHaveAttribute("data-lit", "true");
        });
      }
    });

    test("a server from before these figures has no columns for them", async ({ page }) => {
      runs = exampleRuns;
      holders = exampleHolders();
      holders.list[0].id = "c:whole";
      await open(page);
      await figure(page, "gpus.util").click();
      await showTab(page, "Runs");
      const table = surface(page).getByRole("table", { name: "Run history" });
      await expect(table.getByRole("columnheader")).toHaveCount(7);
      await expect(surface(page).locator(".host-monitor-run-text")).not.toContainText("whole card's");
      await showTab(page, "Server");
      const held = surface(page).getByRole("table", { name: "Processes on the cards" });
      await expect(held).toBeVisible();
      await expect(held.getByRole("columnheader", { name: "Busy" })).toHaveCount(0);
    });

    test.describe("the engines' own figures", () => {
      const line = (page: Page, row: number) =>
        surface(page).locator(".host-monitor-holder").nth(row).locator('[data-part="engine"]');
      const tokens = (page: Page) => panel(page, "engines.out");

      test("a line under the holder, and on Overview a panel over the whole width with a line per engine", async ({ page }) => {
        holders = exampleHolders();
        engines = [exampleFigures()];
        await open(page);
        await figure(page, "gpus.util").click();
        await expect(cardsNow(page)).toHaveCount(4);
        await showTab(page, "Server");
        await expect(line(page, 0)).toHaveText(
          "6 running · 2 waiting · 150 tokens/s out · 1,240 tokens/s in · first token 0.30 s · cache 37%",
        );
        await expect(line(page, 0)).toHaveAttribute("title", /while requests wait it looks better than it is/);
        await expect(line(page, 1)).toBeHidden();

        // The engines' panel stands before the cards' own, of which one figure is shown.
        await expect(tabPanel(page, "Overview").locator(".host-monitor-panel-title")).toHaveText([
          "Tokens per second", "GPU busy", "GPU memory", "Temperature", "Power",
        ]);
        await showTab(page, "Overview");
        await expect(tokens(page).locator(".host-monitor-panel-value")).toHaveText("150 tokens/s");
        await expect(tokens(page).locator(".host-monitor-legend-label")).toHaveText(["vLLM · example-model-70b"]);
        await expect(tokens(page).locator("canvas")).toHaveCount(1);
        await expect.poll(() => asked.some(({ keys }) => keys.includes("engine.8000.out"))).toBe(true);
        expect(asked.every(({ keys }) => keys.length <= 16)).toBe(true);
        // It has the whole row, below the cards and above their charts over time. One of those
        // has the whole row too, and all four stand two by two.
        const above = (await surface(page).locator(".host-monitor-overview-map").boundingBox())!;
        const [wide, busy] = [(await tokens(page).boundingBox())!, (await panel(page, "gpus.util").boundingBox())!];
        expect(wide.y).toBeGreaterThan(above.y + above.height - 1);
        expect(busy.y).toBeGreaterThan(wide.y + wide.height - 1);
        expect(Math.abs(busy.width - wide.width)).toBeLessThan(2);
        await pick(page, "Figure", "All four");
        const half = (await panel(page, "gpus.util").boundingBox())!;
        expect(wide.width).toBeGreaterThan(half.width * 1.9);
        expect((await panel(page, "gpus.mem").boundingBox())!.x).toBeGreaterThan(half.x + half.width - 1);
        const view = surface(page).locator(".host-monitor-view");
        expect(await view.evaluate((el) => el.scrollWidth - el.clientWidth)).toBeLessThan(2);
      });

      test("figures nobody knows, and a range without an engine", async ({ page }) => {
        holders = exampleHolders();
        const none = { requestsRunning: null, requestsWaiting: null, tokensOutPerS: null, tokensInPerS: null };
        engines = [exampleFigures({ ...none, firstTokenS: null, cachePercent: null })];
        silent = /^engine\./;
        await open(page);
        await figure(page, "gpus.util").click();
        await showTab(page, "Server");
        await expect(line(page, 0)).toHaveText("The engine's figures are not known right now.");
        await showTab(page, "Overview");
        await expect(headsNow(page).first()).toContainText("The engine's figures are not known right now.");
        await expect(tokens(page).locator(".host-monitor-panel-value")).toHaveText("n/a");
        await expect(tokens(page).locator(".host-monitor-chart-note")).toHaveText("No engine reported in this range");
        await expect(tokens(page).locator(".host-monitor-legend-entry")).toHaveCount(0);
      });

      for (const [name, value] of [
        ["engines are not read", null],
        ["the server is from before them", undefined],
      ] as const) {
        test(`nothing of them when ${name}`, async ({ page }) => {
          holders = exampleHolders();
          engines = value;
          runs = (rangeS) => {
            const answer = exampleRuns(rangeS);
            for (const run of answer.runs) run.enginePort = 8000;
            return answer;
          };
          await open(page);
          await figure(page, "gpus.util").click();
          await showTab(page, "Server");
          await expect(surface(page).locator(".host-monitor-holder")).toHaveCount(3);
          for (const row of [0, 1, 2]) await expect(line(page, row)).toBeHidden();
          await expect(surface(page).locator(".host-monitor-panel")).toHaveCount(8);
          // Long enough on the tab that would have them for a request to come.
          await showTab(page, "Overview");
          const before = summaries;
          await expect.poll(() => summaries).toBeGreaterThan(before + 3);
          await showTab(page, "Runs");
          const table = surface(page).getByRole("table", { name: "Run history" });
          await expect(table.getByRole("columnheader", { name: "Tokens/s" })).toHaveCount(0);
          await showTab(page, "Overview");
          const then = asked.length;
          await expect.poll(() => asked.length).toBeGreaterThan(then + 2);
          expect(asked.flatMap(({ keys }) => keys).filter((key) => key.startsWith("engine"))).toEqual([]);
        });
      }

      test("what an earlier run wrote: one more column, and a sentence in its text", async ({ page }) => {
        holders = exampleHolders();
        engines = [exampleFigures()];
        runs = (rangeS) => {
          const answer = exampleRuns(rangeS);
          const [, first, ended] = answer.runs;
          first.enginePort = 9000;
          first.usage = exampleUsage({ tokensOut: 117_000, tokensOutPerS: 150, tokensOutMore: false });
          ended.usage = exampleUsage({ tokensOut: null, tokensOutPerS: null, tokensOutMore: false });
          return answer;
        };
        await open(page);
        await figure(page, "gpus.util").click();
        await showTab(page, "Runs");
        const table = surface(page).getByRole("table", { name: "Run history" });
        await expect(table.getByRole("columnheader").last()).toHaveText("Tokens/s");
        const rows = surface(page).locator(".host-monitor-earlier-run");
        await expect(rows.nth(0).locator('[data-part="tokens"]')).toHaveText("150");
        await expect(rows.nth(1).locator('[data-part="tokens"]')).toHaveText("n/a");
        const sentence = "Wrote 117 k tokens, 150 tokens/s on average, 609 tokens per Wh.";
        await expect(rows.nth(0)).toHaveAttribute("title", new RegExp(sentence));
        await expect(rows.nth(1)).not.toHaveAttribute("title", /Wrote/);
        await rows.nth(0).hover();
        await expect(surface(page).locator(".host-monitor-run-text")).toContainText(sentence);
        // Its engine is gone from the holders, its line is not.
        await showTab(page, "Overview");
        await expect(tokens(page).locator(".host-monitor-legend-label")).toHaveText([
          "vLLM · example-model-70b, port 8000",
          "vLLM · example-model-70b, port 9000",
        ]);
      });

      test("a port that several engines had: a line and a colour for each, and when it ran", async ({ page }) => {
        holders = exampleHolders();
        engines = [exampleFigures(), exampleFigures({ holderId: "c:example-two", port: 8001 })];
        runs = (rangeS) => {
          const answer = exampleRuns(rangeS);
          const [, first] = answer.runs;
          first.enginePort = 8000;
          first.model = "example-org/old-model";
          // On the port from before the range on.
          first.firstSeenS = answer.fromS - 60;
          return answer;
        };
        await open(page);
        await figure(page, "gpus.util").click();
        await showTab(page, "Overview");
        const names = tokens(page).locator(".host-monitor-legend-label");
        await expect(names).toHaveText(["vLLM · old-model", "vLLM · example-model-70b", "llama.cpp · example-model-q4.gguf"]);
        await expect(names.first()).toHaveAttribute("title", "vLLM · example-org/old-model");
        const looks = await tokens(page)
          .locator(".host-monitor-legend-sample")
          .evaluateAll((els) => els.map((el) => [getComputedStyle(el).color, getComputedStyle(el).backgroundImage]));
        expect(new Set(looks.map(([color]) => color)).size).toBe(3);
        // The same colours on the lanes and over the cards.
        const segment = overview(page, "lanes").locator(".host-monitor-run-segment").filter({ hasText: "old-model" });
        await expect(segment).toHaveCount(1);
        await expect(segment).toHaveCSS("color", looks[0][0]);
        for (const [head, line] of [[0, 1], [1, 2]]) {
          await expect(headsNow(page).nth(head).locator(".host-monitor-legend-sample")).toHaveCSS("color", looks[line][0]);
        }
        const row = surface(page).locator(".host-monitor-engine-run");
        await expect(row).toHaveCount(1);
        await expect(row.locator('[data-part="who"]')).toHaveText("vLLM · old-model");
        await expect(row.locator('[data-part="cards"]')).toHaveText("GPU 2");
        const view = surface(page).locator(".host-monitor-view");
        expect(await view.evaluate((el) => el.scrollWidth - el.clientWidth)).toBeLessThan(2);
      });
    });

    test("the energy: a total for a short range, a bar per hour for 24 hours, and every card", async ({ page }) => {
      await open(page);
      await figure(page, "gpus.util").click();
      await showTab(page, "Server");
      const energy = panel(page, "gpus.energy");
      const value = energy.locator(".host-monitor-panel-value");
      const bars = energy.locator(".host-monitor-energy-bar");
      const note = energy.locator(".host-monitor-energy-note");
      await expect(value).toHaveText(/^Total \d+ Wh$/);
      await expect(energy.locator(".host-monitor-energy-row")).toBeHidden();
      await expect(note).toHaveText("Choose 24 h for a bar per hour, 7 days or 30 days for a bar per day.");
      await expect(energy.locator(".host-monitor-legend-label")).toHaveText(["GPU 0", "GPU 1", "GPU 2", "GPU 3"]);
      await expect(energy.locator(".host-monitor-enlarge")).toHaveCount(0);

      await surface(page).getByRole("radio", { name: "24 h" }).click();
      await expect(bars.first()).toBeVisible();
      await expect(value).toHaveText(/^Total \d\.\d\d kWh$/);
      // The clock hours that 24 hours touch.
      const count = await bars.count();
      expect(count).toBeGreaterThanOrEqual(24);
      expect(count).toBeLessThanOrEqual(25);
      await expect(bars.nth(1)).toHaveAttribute("aria-label", /^\d\d:00 to \d\d:00: \d+ Wh$/);
      await expect(bars.nth(1)).toHaveAttribute("title", /Wh$/);

      // It has a whole row to itself, and every bar stands on the ground line.
      const wide = (await energy.boundingBox())!;
      expect(wide.width).toBeGreaterThan((await panel(page, "host.cpu").boundingBox())!.width * 2.8);
      const beside = await surface(page).evaluate((el) => {
        const shown = [...el.querySelectorAll<HTMLElement>(".host-monitor-panel")].filter((each) => each.getClientRects().length > 0);
        const own = shown.find(({ dataset }) => dataset.series === "gpus.energy")!.getBoundingClientRect();
        const others = shown.filter(({ dataset }) => dataset.series !== "gpus.energy");
        const inItsRow = others.filter((each) => {
          const { top, bottom } = each.getBoundingClientRect();
          return bottom > own.top + 1 && top < own.bottom - 1;
        });
        return { others: others.length, inItsRow: inItsRow.length };
      });
      expect(beside).toEqual({ others: 3, inItsRow: 0 });
      const places = await bars.evaluateAll((els) =>
        els.map((el) => {
          const track = el.querySelector(".host-monitor-energy-track")!.getBoundingClientRect();
          const fill = el.querySelector(".host-monitor-energy-fill")!.getBoundingClientRect();
          return { ground: Math.abs(track.bottom - fill.bottom), height: fill.height, share: fill.height / track.height };
        }),
      );
      expect(Math.max(...places.map(({ ground }) => ground))).toBeLessThan(2);
      expect(Math.min(...places.map(({ height }) => height))).toBeGreaterThan(0);
      expect(Math.max(...places.map(({ share }) => share))).toBeGreaterThan(0.95);

      // One stop for the keyboard, and the bar with the focus is told below.
      await expect(energy.locator('.host-monitor-energy-bar[tabindex="0"]')).toHaveCount(1);
      await bars.first().focus();
      await page.keyboard.press("End");
      await expect(bars.last()).toBeFocused();
      await page.keyboard.press("ArrowLeft");
      await expect(bars.nth(count - 2)).toBeFocused();
      await expect(note).toHaveText((await bars.nth(count - 2).getAttribute("aria-label"))!);

      const view = surface(page).locator(".host-monitor-view");
      expect(await view.evaluate((el) => el.scrollWidth - el.clientWidth)).toBeLessThan(2);
    });

    test("energy that was read in part says at least and for how long; a card nobody read is not known", async ({ page }) => {
      unread = 3;
      drawn = (fromS, toS) => ({ watts: 400, coveredS: Math.floor((toS - fromS) / 2) });
      await open(page);
      await figure(page, "gpus.util").click();
      await showTab(page, "Server");
      const energy = panel(page, "gpus.energy");
      const value = energy.locator(".host-monitor-panel-value");
      const note = energy.locator(".host-monitor-energy-note");
      await expect(value).toHaveText(/^at least \d+ Wh$/);
      await expect(note).toHaveText(/^Read for \d+ of \d+ min\. Choose 24 h/);
      await expect(energy.locator(".host-monitor-legend-value").last()).toHaveText("n/a");
      await expect(energy.locator(".host-monitor-legend-entry").first()).toHaveAttribute("title", /^GPU 0: at least .* Wh, read for \d+ of \d+ min$/);
      // The server's line has the fourth card, so the cards told do not add up to it.
      const apart = energy.locator(".host-monitor-energy-apart");
      await expect(apart).toHaveText(/^The cards' figures do not add up to the total/);
      await expect(apart).toBeVisible();
      await surface(page).getByRole("radio", { name: "24 h" }).click();
      const second = energy.locator(".host-monitor-energy-bar").nth(1);
      await expect(second).toHaveAttribute("data-state", "least");
      await expect(second).toHaveAttribute("aria-label", /: at least 200 Wh, read for 30 min of 1 h$/);
      drawn = () => ({ watts: 0, coveredS: 0 });
      await pick(page, "Other time range", "7 days");
      await expect(note).toHaveText("No data in this range");
      await expect(value).toHaveText("n/a");
      await expect(energy.locator(".host-monitor-energy-row")).toBeHidden();
      await expect(apart).toBeHidden();
    });

    test("energy that cannot be read says so, and the last good figures of the range stay", async ({ page }) => {
      await open(page);
      await figure(page, "gpus.util").click();
      await showTab(page, "Server");
      const energy = panel(page, "gpus.energy");
      const value = energy.locator(".host-monitor-panel-value");
      const note = energy.locator(".host-monitor-energy-note");
      await expect(value).toHaveText(/^Total \d+ Wh$/);
      drawn = null;
      await expect(note).toHaveText(/^The energy could not be read\. Trying again\./);
      await expect(value).toHaveText(/^Total \d+ Wh$/);
      await surface(page).getByRole("radio", { name: "24 h" }).click();
      await expect(value).toHaveText("n/a");
      await expect(note).toHaveText("The energy could not be read. Trying again.");
    });

    test("the energy with one card chosen: the same total, and that card's share alone", async ({ page }) => {
      await open(page);
      await openMonitor(page);
      await showTab(page, "Server");
      const energy = panel(page, "gpus.energy");
      const value = energy.locator(".host-monitor-panel-value");
      const entries = energy.locator(".host-monitor-legend-label");
      // The lines of the charts are together at first; here every card is told all the same.
      await expect(menuButton(page, "Cards")).toHaveAccessibleName("Cards: All cards");
      await expect(entries).toHaveText(["GPU 0", "GPU 1", "GPU 2", "GPU 3"]);
      await expect(value).toHaveText(/^Total \d+ Wh$/);
      await expect(energy.locator(".host-monitor-energy-apart")).toBeHidden();
      await pick(page, "Cards", "GPU 1");
      await expect(entries).toHaveText(["GPU 1"]);
      await expect(value).toHaveText(/^Total \d+ Wh$/);
      await expect.poll(() => addressOf(page)).toEqual({ monitor: "server", cards: "1" });
      // Every card is asked for all the while: another choice needs no new answer.
      askedEnergy = [];
      await expect.poll(() => askedEnergy.length).toBeGreaterThan(2);
      expect(new Set(askedEnergy.map(({ cards }) => cards.join()))).toEqual(new Set(["0,1,2,3"]));
      await pick(page, "Cards", "All cards");
      await expect(entries).toHaveCount(4);
      await expect.poll(() => addressOf(page)).toEqual({ monitor: "server" });
    });

    test("an hour of at least nothing has its mark, an hour of nothing has none", async ({ page }) => {
      // Nothing is drawn but in the last hours, and of some hours before only half was read.
      const nowS = Date.now() / 1000;
      drawn = (fromS, toS) => {
        const ago = (nowS - fromS) / 3600;
        const coveredS = ago > 10 && ago < 14 ? Math.floor((toS - fromS) / 2) : toS - fromS;
        return { watts: ago < 4 ? 400 : 0, coveredS };
      };
      await open(page);
      await figure(page, "gpus.util").click();
      await showTab(page, "Server");
      await surface(page).getByRole("radio", { name: "24 h" }).click();
      const bars = panel(page, "gpus.energy").locator(".host-monitor-energy-bar");
      const least = bars.and(page.locator('[data-state="least"][aria-label*=": at least 0 Wh"]')).first();
      const mark = least.locator(".host-monitor-energy-fill");
      await expect(mark).toBeVisible();
      expect((await mark.boundingBox())!.height).toBeGreaterThanOrEqual(4);
      await expect(mark).toHaveCSS("border-top-style", "dashed");
      const nothing = bars.and(page.locator('[data-state="known"][aria-label$=": 0 Wh"]')).first();
      await expect(nothing).toBeVisible();
      await expect(nothing.locator(".host-monitor-energy-fill")).toBeHidden();
    });

    test("another range asks for its runs, and an empty one says so", async ({ page }) => {
      runs = (rangeS) => ({ ...exampleRuns(rangeS), ...(rangeS === 900 ? {} : { runs: [], unknown: [] }) });
      await open(page);
      await figure(page, "gpus.util").click();
      await showTab(page, "Runs");
      await expect.poll(() => askedRuns).toEqual([900]);
      await surface(page).getByRole("radio", { name: "24 h" }).click();
      await expect.poll(() => askedRuns).toEqual([900, 86400]);
      const band = surface(page).locator(".host-monitor-runs");
      await expect(band.locator(".host-monitor-runs-message")).toHaveText("No run in this range");
      await expect(band.locator(".host-monitor-run-lanes")).toBeHidden();
      await expect(band.locator(".host-monitor-runs-toggle")).toBeHidden();
    });

    test("an answer that was cut never says that there was no run", async ({ page }) => {
      runs = (rangeS) => ({ ...exampleRuns(rangeS), unknown: [], runs: exampleRuns(rangeS).runs.slice(2, 3), truncated: true });
      await open(page);
      await figure(page, "gpus.util").click();
      await showTab(page, "Runs");
      const band = surface(page).getByRole("group", { name: "Runs per card" });
      const cut = "Not every run of this range is shown: choose a shorter range.";
      await expect(band.locator(".host-monitor-runs-message")).toHaveText(cut);
      await expect(band.locator(".host-monitor-run-track")).toHaveCount(4);
      await expect(surface(page).locator(".host-monitor-runs-toggle")).toHaveText("Run history (1+)");
      // A card that has none of them.
      await pick(page, "Cards", "GPU 0");
      await expect(band.locator(".host-monitor-runs-message")).toContainText("Nothing matches the filter");
      await expect(band.locator(".host-monitor-runs-message")).toContainText(cut);
      await expect(band.locator(".host-monitor-run-lanes")).toBeHidden();
    });

    test("a server without the runs is asked once and shows nothing of them", async ({ page }) => {
      await open(page);
      await figure(page, "gpus.util").click();
      await expect.poll(() => askedRuns.length).toBe(1);
      await surface(page).getByRole("radio", { name: "1 h", exact: true }).click();
      await expect.poll(() => asked.at(-1)?.rangeS).toBe(3600);
      expect(askedRuns).toEqual([900]);
      await expect(surface(page).locator(".host-monitor-runs")).toBeHidden();
      await expect(tab(page, "Runs")).toHaveCount(0);
    });

    for (const [name, close] of [
      ["the title bar's button", (page: Page) => surfaceWindow(page).locator(".surface-window-close").click()],
      ["Escape", (page: Page) => page.keyboard.press("Escape")],
    ] as const) {
      test(`closing the window with ${name} ends the requests`, async ({ page }) => {
        await open(page);
        await figure(page, "gpus.util").click();
        await expect.poll(() => asked.length).toBeGreaterThan(2);
        await close(page);
        await expect(surfaceWindow(page)).toBeHidden();
        await expect(page.locator("#monitor-panel-body")).toBeEmpty();
        await expectNoMoreRequests(page);
      });
    }

    test("the disks and the network: three panels behind Load, with a line per filesystem", async ({ page }) => {
      disks = exampleDisks();
      await open(page);
      await figure(page, "gpus.util").click();
      await showTab(page, "Server");
      // The energy has a place of its own on this tab.
      const titles = surface(page).locator('.host-monitor-server .host-monitor-panel:not([data-series="gpus.energy"]) .host-monitor-panel-title');
      await expect(titles).toHaveText(["Server CPU", "Server memory", "Load", "Disk space", "Disk activity", "Network"]);
      await expect(tabPanel(page, "Server").locator(".host-monitor-panel canvas")).toHaveCount(6);
      const value = (series: string) => panel(page, series).locator(".host-monitor-panel-value");
      await expect(value("host.volumes")).toHaveText("Fullest 72% · /data");
      await expect(value("host.disk")).toHaveText("Total 1.5 GiB/s");
      await expect(value("host.net")).toHaveText("Total 100 KiB/s");
      const legend = (series: string, part: string) => panel(page, series).locator(`.host-monitor-legend-${part}`);
      await expect(legend("host.volumes", "label")).toHaveText(["/", "/data", "/mnt/models"]);
      await expect(legend("host.volumes", "value")).toHaveText(["44%", "72%", "55%"]);
      await expect(legend("host.volumes", "detail")).toHaveText(["180 / 440 GiB", "5.1 / 7.1 TiB", "1.9 / 3.5 TiB"]);
      await expect(legend("host.disk", "label")).toHaveText(["Read", "Written"]);
      await expect(legend("host.disk", "value")).toHaveText(["1.5 GiB/s", "0 B/s"]);
      await expect(legend("host.net", "label")).toHaveText(["Received", "Sent"]);
      await expect(legend("host.net", "value")).toHaveText(["96 KiB/s", "4 KiB/s"]);
      await expect.poll(() => asked.flatMap(({ keys }) => keys)).toContain("host.vol.mnt-models.fill");
      expect(asked.every(({ keys }) => keys.length <= 16)).toBe(true);

      // One row of three below the first one, and nothing wider than its place.
      const box = async (series: string) => (await panel(page, series).boundingBox())!;
      const load = await box("host.load");
      const row = [await box("host.volumes"), await box("host.disk"), await box("host.net")];
      for (const { y } of row) expect(Math.abs(y - row[0].y)).toBeLessThan(1);
      expect(row[0].y).toBeGreaterThan(load.y + load.height - 1);
      const inside = await surface(page)
        .locator(".host-monitor-extra-panels .host-monitor-legend")
        .evaluateAll((els) => els.map((el) => el.scrollWidth - el.clientWidth));
      expect(Math.max(...inside)).toBeLessThan(2);
      const view = surface(page).locator(".host-monitor-view");
      expect(await view.evaluate((el) => el.scrollWidth - el.clientWidth)).toBeLessThan(2);

      // Not known: the lines keep their names and say so.
      disks = { volumes: null as never, flows: { ...disks.flows, netReceivedBytesPerS: null, netSentBytesPerS: null } };
      await expect(value("host.volumes")).toHaveText("n/a");
      await expect(value("host.net")).toHaveText("n/a");
      await expect(legend("host.volumes", "value")).toHaveText(["n/a", "n/a", "n/a"]);
      await expect(legend("host.net", "value")).toHaveText(["n/a", "n/a"]);
    });

    test("who uses the server: a part over the whole width, whose switch changes the chart and the table", async ({ page }) => {
      disks = exampleDisks();
      groups = exampleGroups();
      holders = exampleHolders();
      await open(page);
      await figure(page, "gpus.util").click();
      await showTab(page, "Server");
      const part = panel(page, "host.groups");
      await expect(surface(page).locator('.host-monitor-server .host-monitor-panel:not([data-series="gpus.energy"]) .host-monitor-panel-title').last()).toHaveText("Who uses the server");
      await expect(part.locator("canvas")).toHaveCount(1);
      await expect(part.locator(".host-monitor-sentence")).toContainText("1.0 is one processor fully busy (this server has 64)");
      await expect(part.locator(".host-monitor-panel-value")).toHaveText("Most 6.4 · 3f2a9c1d7b4e");
      await expect(part.locator(".host-monitor-legend-label")).toHaveText(["Containers", "dev", "web.service"]);
      const table = part.getByRole("table", { name: "Who uses the server" });
      await expect(table.getByRole("columnheader")).toHaveText(["Who", "Processors in use", "Memory held", "Tasks"]);
      const cells = (kind: string) => part.locator(`.host-monitor-group-${kind}`);
      await expect(cells("name").first()).toHaveText("3f2a9c1d7b4e");
      await expect(cells("name").last()).toHaveText("Kernel and the rest");
      await expect(cells("busy")).toHaveText(["6.4", "1.6", "0.12", "0.02", "0.03", "0.25"]);
      await expect(cells("memory")).toHaveText(["38 GiB", "41 GiB", "1.4 GiB", "n/a", "300 MiB", "–"]);
      // What the holders say of that container; no other row has such words.
      await expect(cells("runs").first()).toHaveText("vLLM · example-model-70b");
      await expect(cells("runs").filter({ visible: true })).toHaveCount(1);
      const barsOf = (kind: string) => cells(kind).locator(".host-monitor-group-bar").filter({ visible: true });
      await expect(barsOf("processors")).toHaveCount(6);
      await expect(barsOf("memory")).toHaveCount(0);
      await expect.poll(() => asked.flatMap(({ keys }) => keys)).toContain("group.account-dev.cpu");

      await part.getByRole("radio", { name: "Memory" }).click();
      await expect(part.getByRole("radio", { name: "Memory" })).toHaveAttribute("aria-checked", "true");
      await expect(cells("name").first()).toHaveText("dev");
      await expect(cells("name").last()).toHaveText("12 others");
      await expect(part.locator(".host-monitor-panel-value")).toHaveText("Most 41 GiB · dev");
      // The bar goes with the switch: a share of the server's memory, none where it is not known.
      await expect(barsOf("processors")).toHaveCount(0);
      await expect(barsOf("memory")).toHaveCount(4);
      await expect.poll(() => asked.at(-1)?.keys.some((key) => key.endsWith(".mem") && key.startsWith("group."))).toBe(true);
      expect(asked.every(({ keys }) => keys.length <= 16)).toBe(true);

      // Below the other panels, as wide as all of them, and nothing wider than it.
      const box = async (series: string) => (await panel(page, series).boundingBox())!;
      const [own, first, last] = [await box("host.groups"), await box("host.volumes"), await box("host.net")];
      expect(own.y).toBeGreaterThan(last.y + last.height - 1);
      expect(Math.abs(own.x - first.x)).toBeLessThan(2);
      expect(Math.abs(own.x + own.width - last.x - last.width)).toBeLessThan(2);
      const view = surface(page).locator(".host-monitor-view");
      expect(await view.evaluate((el) => el.scrollWidth - el.clientWidth)).toBeLessThan(2);

      // Switched off, or not known any more: the part goes.
      groups = null;
      await expect(part).toHaveCount(0);
      await expect(surface(page).locator(".host-monitor-panel")).toHaveCount(11);
    });

    test("the server's health: the array, the table of temperatures and two charts side by side", async ({ page }) => {
      disks = exampleDisks();
      groups = exampleGroups();
      health = exampleHealth();
      await open(page);
      await figure(page, "gpus.util").click();
      await showTab(page, "Server");
      const part = panel(page, "host.health");
      await expect(part.locator(".host-monitor-health-fact")).toHaveText([
        "md0: RAID 1, 2 of 2 devices, in order",
        "No memory errors since the server started",
      ]);
      const rows = part.getByRole("table", { name: "Temperatures" }).locator(".host-monitor-sensor");
      await expect(rows).toHaveCount(5);
      await expect(rows.nth(0).locator("td")).toHaveText(["CPU 1", "61 °C", "100 °C", "39 °C left"]);
      await expect(rows.nth(2).locator("td")).toHaveText(["NVMe nvme1", "81 °C", "85 °C", "close, 4 °C left"]);
      await expect(rows.nth(4).locator("td")).toHaveText(["example_chip_with_a_long_name", "n/a", "n/a", "n/a"]);
      await expect(part.locator('.host-monitor-sensor[data-near="true"]')).toHaveCount(1);

      const [temperatures, pressure] = [panel(page, "host.health.temp"), panel(page, "host.health.pressure")];
      await expect(temperatures.locator(".host-monitor-panel-value")).toHaveText("Hottest 81 °C · NVMe nvme1");
      await expect(temperatures.locator(".host-monitor-legend-label")).toHaveText(["Hottest processor", "Hottest NVMe device", "Hottest network card"]);
      await expect(pressure.locator(".host-monitor-legend-label")).toHaveText(["Processors", "Memory, some", "Memory, all", "Disks, some", "Disks, all"]);
      await expect(pressure.locator(".host-monitor-sentence")).toHaveText(/^Pressure is the share of the time in which programs waited/);
      await expect(temperatures.locator("canvas")).toHaveCount(1);
      await expect(temperatures.locator(".host-monitor-chart-note")).toBeHidden();
      expect(asked.flatMap(({ keys }) => keys)).toContain("health.temp.nic");

      // Below the disks and the network, above who uses the server.
      const box = async (series: string) => (await panel(page, series).boundingBox())!;
      const [net, own, users, left, right] = [
        await box("host.net"), await box("host.health"), await box("host.groups"), await box("host.health.temp"), await box("host.health.pressure"),
      ];
      expect(own.y).toBeGreaterThanOrEqual(net.y + net.height);
      expect(users.y).toBeGreaterThanOrEqual(own.y + own.height);
      expect(Math.abs(left.y - right.y)).toBeLessThan(2);
      expect(right.x).toBeGreaterThan(left.x + left.width - 1);
      const view = surface(page).locator(".host-monitor-view");
      expect(await view.evaluate((el) => el.scrollWidth - el.clientWidth)).toBeLessThan(2);

      // One of its charts over the whole area, and back.
      await pressure.locator(".host-monitor-enlarge").click();
      await expect(temperatures).toBeHidden();
      await expect(part.getByRole("table", { name: "Temperatures" })).toBeHidden();
      await expect(pressure.locator("canvas")).toBeVisible();
      await page.keyboard.press("Escape");
      await expect(rows).toHaveCount(5);
      await expect(temperatures).toBeVisible();
    });

    test("an array without a device: a sentence on top that leads to the server's health", async ({ page }) => {
      degrade();
      groups = exampleGroups();
      await open(page);
      await figure(page, "gpus.util").click();
      await expect(linePart(page, "look")).toContainText("The array md0 runs without 1 of its 2 devices · for 4 min");
      const part = panel(page, "host.health");
      // The jump of the figure is over with the first answer.
      await expect(panel(page, "gpus.util")).not.toHaveClass(/is-called/);
      await linePart(page, "look").click();
      await expectTab(page, "Server");
      await expect(part).toHaveClass(/is-called/);
      await expect(part).toBeFocused();
      await expect(part.locator('.host-monitor-health-fact[data-look="true"]')).toContainText("md0: RAID 1, 1 of 2 devices missing");
      await expect.poll(() => inSight(page, titleOf("host.health"))).toBe(true);

      // The same sentence among all that need a look, by the keyboard too.
      await openEvents(page);
      await expect(surface(page).locator(".host-monitor-look-text")).toHaveText("1 alert");
      const link = surface(page)
        .locator(".host-monitor-look")
        .getByRole("button", { name: /^The array md0 runs without 1 of its 2 devices · for 4 min$/ });
      await link.focus();
      await page.keyboard.press("Enter");
      await expectTab(page, "Server");
      await expect(part).toBeFocused();
      await expect(part.locator(".host-monitor-health-title")).toBeInViewport();
      await expect.poll(() => inSight(page, titleOf("host.health"))).toBe(true);
    });

    test("a server that does not say how it is has no such panel and is asked for none of its lines", async ({ page }) => {
      await open(page);
      await figure(page, "gpus.util").click();
      await expect(cardsNow(page)).toHaveCount(4);
      await showTab(page, "Server");
      await expect.poll(() => asked.length).toBeGreaterThan(0);
      await expect(panel(page, "host.health")).toHaveCount(0);
      health = exampleHealth();
      await expect(panel(page, "host.health")).toBeVisible();
      // Switched off, or too old to be told.
      health = null;
      await expect(panel(page, "host.health")).toHaveCount(0);
      await expect(surface(page).locator(".host-monitor-panel")).toHaveCount(8);
      const before = asked.length;
      await expect.poll(() => asked.length).toBeGreaterThan(before + 1);
      expect(asked.slice(before + 1).flatMap(({ keys }) => keys).filter((key) => key.startsWith("health."))).toEqual([]);
    });

    test("the Disk chip opens the Monitor at Disk space while the server says how full it is", async ({ page }) => {
      disks = exampleDisks();
      await open(page);
      const chip = page.locator("#stat-disk");
      await expect(chip).toHaveAttribute("role", "button");
      await expect(chip).toHaveAttribute("tabindex", "0");
      await chip.click();
      await expect(surfaceWindow(page)).toBeVisible();
      await expectTab(page, "Server");
      await expect(panel(page, "host.volumes")).toHaveClass(/is-called/);
      await expect(panel(page, "host.volumes")).toBeInViewport();
    });

    test("what needs a look: told on top and in full, in both states, and a chart enlarged hides neither for good", async ({ page }) => {
      watch = { atMs: Date.now(), concerns: [] };
      events = exampleEvents;
      await open(page);
      await figure(page, "gpus.util").click();
      await expect(linePart(page, "look")).toContainText("No alerts");
      await openEvents(page);
      const look = surface(page).locator(".host-monitor-look");
      await expect(look.locator(".host-monitor-look-text")).toHaveText("No alerts");
      await expect(look.locator(".host-monitor-look-item")).toHaveCount(0);
      const list = surface(page).locator(".host-monitor-events");
      await expect(list).toBeVisible();
      expect((await look.boundingBox())!.y).toBeLessThan((await list.boundingBox())!.y);

      watch = { atMs: Date.now(), concerns: [exampleConcern()] };
      const sentence = "GPU 0 is hot: 70 °C, 20 °C under where it slows down · for 4 min";
      await expect(look.locator(".host-monitor-look-text")).toHaveText("1 alert");
      await expect(look.locator(".host-monitor-look-item")).toHaveText([sentence]);
      await expect(linePart(page, "look")).toContainText(sentence);

      // An enlarged chart takes the place of its own tab's parts, not of the line on top.
      await leaveDetail(page);
      const busy = panel(page, "gpus.util");
      await busy.locator(".host-monitor-enlarge").click();
      await expect(surface(page).locator(MAP)).toBeHidden();
      await expect(linePart(page, "look")).toBeVisible();
      await expect(linePart(page, "look")).toContainText(sentence);
      // Another tab ends it.
      await showTab(page, "Server");
      await showTab(page, "Overview");
      await expect(surface(page).locator(MAP)).toBeVisible();
      await expect(busy.locator(".host-monitor-enlarge")).toHaveAccessibleName("Enlarge GPU busy");
      await openEvents(page);
      await expect(look.locator(".host-monitor-look-item")).toHaveText([sentence]);
    });

    test("a hot card: its sentence leads to the cards, by the mouse and by the keyboard", async ({ page }) => {
      watch = { atMs: Date.now(), concerns: [exampleConcern()] };
      await open(page);
      await resizeWindow(page, 1920, LOW_PX);
      await figure(page, "gpus.power").click();
      const map = mapNow(page);
      await expect(cardsNow(page)).toHaveCount(4);
      const link = linePart(page, "look");
      await expect(link).toContainText(/GPU 0 is hot: 70 °C, .* · for 4 min/);
      for (const press of [() => link.click(), () => link.press("Enter")]) {
        await scrollToEnd(page);
        expect(await inSight(page, MAP)).toBe(false);
        await press();
        await expect(map).toHaveClass(/is-called/);
        await expect(map).toBeFocused();
        await expect.poll(() => inSight(page, MAP)).toBe(true);
      }

      // By the sentence among all that need a look too.
      const own = surface(page)
        .locator(".host-monitor-look")
        .getByRole("button", { name: /^GPU 0 is hot: 70 °C, .* · for 4 min$/ });
      for (const press of [() => own.click(), () => own.press("Enter")]) {
        await openEvents(page);
        await press();
        await expectTab(page, "Overview");
        await expect(map).toHaveClass(/is-called/);
        await expect(map).toBeFocused();
        await expect.poll(() => inSight(page, MAP)).toBe(true);
      }
    });

    test("a card that reads busy while no process is listed on it: a sentence on top, and its card says it", async ({ page }) => {
      const gpus = summary().gpus.map((gpu) => (gpu.index === 1 ? { ...gpu, utilPercent: 100, memoryUsedBytes: 0, powerW: 215 } : gpu));
      cards = { gpus };
      holders = { atMs: Date.now(), list: [] };
      watch = { atMs: Date.now(), concerns: [{ ...exampleConcern(), id: "unheld", kind: "card-unheld", subject: { card: 1 }, figure: 231 }] };
      await open(page);
      await figure(page, "gpus.util").click();
      const sentence = "GPU 1 reads busy, but no process is listed on it: 215 W · for 4 min";
      await expect(linePart(page, "look")).toContainText(sentence);
      const lines = surface(page).locator(".host-monitor-overview-words");
      await expect(lines).toHaveText(["No process listed", "Busy, no process listed", "Free", "Free"]);
      await expect(lines.nth(1)).toHaveAttribute("title", "This card reads busy and draws 215 W, but no process is listed on it.");
      // It fits its card: nothing of it is cut.
      expect(await lines.nth(1).evaluate((el) => el.scrollWidth - el.clientWidth)).toBeLessThanOrEqual(0);
      await openEvents(page);
      await expect(surface(page).locator(".host-monitor-look-text")).toHaveText("1 alert");
      const look = surface(page).locator(".host-monitor-look");
      const link = look.getByRole("button", { name: sentence });
      await expect(link).toBeVisible();
      await link.click();
      await expectTab(page, "Overview");
      await expect(mapNow(page)).toBeFocused();

      // A process is listed on it again, and the concern is not over yet.
      const [again] = exampleHolders().list;
      holders = { atMs: Date.now(), list: [{ ...again, cards: [{ index: 1, memoryUsedBytes: GIB, processes: 1 }] }] };
      const checked = "GPU 1 read busy with no process listed on it; being checked again · for 4 min";
      await expect(linePart(page, "look")).toContainText(checked);
      await expect(lines.nth(1)).toHaveText(/^\u26A0\uFE0E vLLM/);
      await openEvents(page);
      await expect(look.getByRole("button", { name: checked })).toBeVisible();
    });

    test("opened by a GPU figure while something needs a look: the line is in sight and the part's title below it", async ({ page }) => {
      everything();
      watch = { atMs: Date.now(), concerns: [exampleConcern()] };
      await open(page);
      await resizeWindow(page, 1920, LOW_PX);
      await figure(page, "gpus.power").click();
      await expectTab(page, "Overview");
      const first = linePart(page, "look");
      await expect(first).toContainText("GPU 0 is hot: 70 °C");
      await expect(cardsNow(page)).toHaveCount(4);
      await expect.poll(() => inSight(page, titleOf("gpus.power"))).toBe(true);
      const at = await topNow(page);
      expect(at.scrolled).toBeGreaterThan(0);
      expect(at.line.top).toBeGreaterThanOrEqual(-1);
      expect(at.tabs.top).toBeGreaterThanOrEqual(at.line.bottom - 1);

      // It stays there with the tabs, down to the end of every tab.
      for (const label of TABS) {
        await showTab(page, label);
        await scrollToEnd(page);
        const end = await topNow(page);
        if (label !== "Runs") expect(end.scrolled).toBeGreaterThan(0);
        expect(Math.abs(end.line.top - at.line.top)).toBeLessThanOrEqual(1);
        expect(Math.abs(end.tabs.top - at.tabs.top)).toBeLessThanOrEqual(1);
        expect(await inSight(page, ".host-monitor-line-look")).toBe(true);
        await expect(first).toContainText("GPU 0 is hot: 70 °C");
        expect(end.sideways).toBeLessThan(2);
      }

      // Of many it tells the first and how many more, on a third of the height at most.
      watch = { atMs: Date.now(), concerns: things(16) };
      await expect(linePart(page, "more")).toContainText("+15 more");
      await expect(first).toContainText("/data/0 is full");
      const many = await topNow(page);
      expect(many.line.bottom - many.line.top).toBeLessThanOrEqual(many.height / 3 + 1);
      // All of them are with the events, and the last one can be reached.
      await openEvents(page);
      await expect(surface(page).locator(".host-monitor-look-text")).toHaveText("16 alerts");
      const last = surface(page).locator(".host-monitor-look-item").last();
      await last.scrollIntoViewIfNeeded();
      await expect(last).toBeInViewport();
      // From below too: the title is not left under what stays on top.
      await leaveDetail(page);
      await scrollToEnd(page);
      await figure(page, "gpus.util").click();
      await expect.poll(() => inSight(page, titleOf("gpus.util"))).toBe(true);
    });

    test("the keyboard in the header leaves the content where it was scrolled to", async ({ page }) => {
      watch = { atMs: Date.now(), concerns: [exampleConcern()] };
      holders = exampleHolders();
      await open(page);
      await resizeWindow(page, 1920, LOW_PX);
      await figure(page, "gpus.util").click();
      await expect(linePart(page, "look")).toContainText("GPU 0 is hot");
      await expect(linePart(page, "cards")).toContainText("4 of 4 cards in use");
      await expect(cardsNow(page)).toHaveCount(4);
      // The jump of the figure is over with the first answer.
      await expect(panel(page, "gpus.util")).not.toHaveClass(/is-called/);
      // More charts, so that there is enough to scroll.
      await pick(page, "Figure", "All four");
      await surface(page).locator(".host-monitor-view").evaluate((el) => {
        el.scrollTop = Math.floor((el.scrollHeight - el.clientHeight) / 2);
      });
      const scrolled = async () => (await topNow(page)).scrolled;
      const before = await scrolled();
      // Far enough for a jump of the header's height to show.
      expect(before).toBeGreaterThan(40);
      const staysThere = async () => {
        // A scroll that a focus causes is done before the next frame.
        await page.evaluate(() => new Promise((done) => requestAnimationFrame(() => requestAnimationFrame(done))));
        expect(Math.abs((await scrolled()) - before)).toBeLessThanOrEqual(1);
      };

      const range = (name: string) => surface(page).getByRole("radio", { name, exact: true });
      await range("15 min").focus();
      await page.keyboard.press("ArrowRight");
      await expect(range("1 h")).toBeFocused();
      await expect(range("1 h")).toHaveAttribute("aria-checked", "true");
      await expect.poll(() => asked.at(-1)?.rangeS).toBe(3600);
      await staysThere();

      const more = menuButton(page, "More");
      const question = surface(page).getByRole("group", { name: "Pause GPU sampling?" });
      await more.focus();
      await page.keyboard.press("Enter");
      await expect(inMore(page, "Pause GPU sampling")).toBeFocused();
      await page.keyboard.press("Enter");
      await expect(question.getByRole("button", { name: "Cancel" })).toBeFocused();
      // The header is higher now: the browser may scroll on by that, never back.
      expect(await scrolled()).toBeGreaterThanOrEqual(before - 1);
      await page.keyboard.press("Enter");
      await expect(question).toBeHidden();
      await expect(more).toBeFocused();
      await staysThere();

      await surfaceWindow(page).locator(".surface-window-close").focus();
      await page.keyboard.press("Tab");
      const inHeader = () =>
        surface(page)
          .locator(".host-monitor-line, .host-monitor-tabs")
          .evaluateAll((els) => els.some((el) => el.contains(document.activeElement)));
      expect(await inHeader()).toBe(true);
      await staysThere();
      await page.keyboard.press("Tab");
      expect(await inHeader()).toBe(true);
      await staysThere();
      expect(quiet).toEqual([]);
    });

    test("while nothing needs a look the line on top says so, and stays like any other", async ({ page }) => {
      watch = { atMs: Date.now(), concerns: [] };
      holders = exampleHolders();
      await open(page);
      await resizeWindow(page, 1920, LOW_PX);
      await figure(page, "gpus.power").click();
      await expect(linePart(page, "look")).toContainText("No alerts");
      await expect(linePart(page, "more")).toBeHidden();
      await expect(cardsNow(page)).toHaveCount(4);
      await scrollToEnd(page);
      expect((await topNow(page)).scrolled).toBeGreaterThan(0);
      expect(await inSight(page, ".host-monitor-line-look")).toBe(true);
    });

    test("the events: open at first, the newest first, a concern and a run's begin and end", async ({ page }) => {
      events = exampleEvents;
      watch = { atMs: Date.now(), concerns: [] };
      await open(page);
      await figure(page, "gpus.util").click();
      await openEvents(page);
      const part = surface(page).locator(".host-monitor-events");
      const line = part.getByRole("button", { name: "Event history (4) · not watched all the time" });
      const table = surface(page).getByRole("table", { name: "Event history" });
      await expect(line).toHaveAttribute("aria-expanded", "true");
      await expect(table).toBeVisible();
      await line.click();
      await expect(line).toHaveAttribute("aria-expanded", "false");
      await expect(table).toBeHidden();
      await line.click();
      await expect(line).toHaveAttribute("aria-expanded", "true");
      await expect(table).toBeVisible();
      const cells = (name: string) => part.locator(`.host-monitor-event ${name}`);
      await expect(cells(".host-monitor-event-sentence")).toHaveText([
        "GPU 0 is hot: 70 °C, 20 °C under where it slows down",
        "A run ended after 5 min: vLLM · example-model-70b",
        "A run began: vLLM · example-model-70b on GPU 2",
        "/data was up to 93 % full",
      ]);
      await expect(cells('[data-part="held"]')).toHaveText(["still", "–", "–", "2 min"]);
      await expect(cells(".host-monitor-event-detail").nth(1)).toHaveText("Its cards: busy 87% on average, 192 Wh.");
      await expect(part.locator(".host-monitor-events-message")).toHaveText(
        /^Nothing was watched from .+ to .+: what happened then is not known\. The processes on the cards were not read from .+ to .+: runs that began or ended then are told later or not at all\.$/,
      );
      await expect(part.locator(".host-monitor-more-events")).toBeHidden();
      const view = surface(page).locator(".host-monitor-view");
      expect(await view.evaluate((el) => el.scrollWidth - el.clientWidth)).toBeLessThan(2);
    });

    test("a server from before the watch shows neither the line nor the events", async ({ page }) => {
      // No press leads to them, but an address can.
      await open(page, "?monitor=events&from=overview");
      await expect(detailTitle(page)).toHaveText("Events");
      for (const part of ["look", "more"] as const) await expect(linePart(page, part)).toBeHidden();
      await expect.poll(() => askedEvents.length).toBe(1);
      const before = summaries;
      await expect.poll(() => summaries).toBeGreaterThan(before + 1);
      await expect(detail(page)).toContainText("This server sends no event history");
      await expect(surface(page).locator(".host-monitor-look")).toBeHidden();
      await expect(surface(page).locator(".host-monitor-events")).toBeHidden();
    });

    test("from a server before the disks' history: the CPU and RAM chips are ways in with the same look, Disk is not", async ({ page }) => {
      await open(page);
      const cpu = page.locator("#stat-cpu");
      const ram = page.locator("#stat-ram");
      await expect(cpu).toHaveAttribute("role", "button");
      await expect(ram).toHaveAttribute("tabindex", "0");
      await expect(page.locator("#stat-disk")).not.toHaveAttribute("role", /./);
      await cpu.click();
      await expect(surfaceWindow(page)).toBeVisible();
      await expectTab(page, "Server");
      await expect(panel(page, "host.cpu")).toHaveClass(/is-called/);
      await surfaceWindow(page).locator(".surface-window-close").click();
      await expect(surfaceWindow(page)).toBeHidden();
      await ram.focus();
      await page.keyboard.press("Enter");
      await expect(surfaceWindow(page)).toBeVisible();
      await expectTab(page, "Server");
      await expect(panel(page, "host.mem")).toHaveClass(/is-called/);
    });

    test("a server without the monitor offers no action, and the chips are plain", async ({ page }) => {
      offered = false;
      await open(page);
      await openToolsSheet(page);
      await expect(page.locator("#tools-sheet-settings")).toBeVisible();
      await expect(page.locator("#tools-sheet-monitor")).toHaveCount(0);
      for (const id of ["stat-cpu", "stat-ram", "stat-disk"]) {
        await expect(page.locator(`#${id}`)).not.toHaveAttribute("role", /./);
        await expect(page.locator(`#${id}`)).not.toHaveAttribute("tabindex", /./);
      }
      await expect(surface(page)).toBeHidden();
      expect(asked).toEqual([]);
    });

    // ------------------------------------------- the line on top, the tabs, Overview

    const overview = (page: Page, part: "now" | "lanes" | "look" | "server") =>
      surface(page).locator(`.host-monitor-overview-${part}`);
    const closeWindow = async (page: Page) => {
      await surfaceWindow(page).locator(".surface-window-close").click();
      await expect(surfaceWindow(page)).toBeHidden();
    };
    const keyboardInside = (page: Page) => surface(page).evaluate((el) => el.contains(document.activeElement));

    test("the Monitor opens on Overview: what runs on which cards, what ran there, the charts, what needs a look and the server", async ({ page }) => {
      fiveThings();
      withOwnRuns();
      await open(page);
      await openMonitor(page);
      await expectTab(page, "Overview");
      await expect(surface(page).locator(".host-monitor-view")).toHaveAttribute("data-tab", "overview");
      const headings = ["Running now", "What ran on the cards", "Tokens per second", "The cards over time", "Power", "Alerts", "This server"];
      await expect(tabPanel(page, "Overview").getByRole("heading", { level: 3 })).toHaveText(headings);
      for (const [part, place] of [["now", 0], ["lanes", 1], ["look", 5], ["server", 6]] as const) {
        await expect(overview(page, part)).toHaveAccessibleName(headings[place]);
      }

      await expect(cardsNow(page)).toHaveCount(4);
      await expect(cardsNow(page).first()).toHaveAttribute("title", "Example GPU 48GB · slows at 90 °C");
      for (const text of ["GPU 0", "100%", "40 / 48 GiB", "450 / 600 W", "70 °C"]) await expect(cardsNow(page).first()).toContainText(text);
      await expect(headsNow(page)).toContainText(["example-model-70b", "example-model-q4.gguf", "python"]);
      for (const text of ["vLLM", "150 tokens/s", "6 running, 2 waiting", "first token 0.30 s", /since .*\d\d:\d\d/, "for 30 min"]) {
        await expect(headsNow(page).first()).toContainText(text);
      }
      await expect(headsNow(page).nth(1)).toContainText("for 9 min");
      await expect(headsNow(page).first().locator('[title="vLLM · example-org/example-model-70b"]')).toBeVisible();
      // A head stands over all the cards it has, and the cards beside each other.
      const box = async (locator: Locator) => (await locator.boundingBox())!;
      const head = await box(headsNow(page).first());
      const [left, right, last] = [await box(cardsNow(page).nth(0)), await box(cardsNow(page).nth(1)), await box(cardsNow(page).nth(3))];
      expect(Math.abs(head.x - left.x)).toBeLessThan(2);
      expect(Math.abs(head.x + head.width - (right.x + right.width))).toBeLessThan(2);
      expect(head.y + head.height).toBeLessThanOrEqual(left.y);
      expect(Math.abs(left.y - last.y)).toBeLessThan(2);

      // A lane for each card, with the runs of the range.
      await expect(overview(page, "lanes").locator(".host-monitor-run-track")).toHaveCount(4);
      await expect(overview(page, "lanes").locator(".host-monitor-run-segment")).toHaveCount(5);

      // Three of the five, in the order of the server.
      await expect(overview(page, "look").locator(".host-monitor-overview-concern")).toContainText([
        "GPU 0 is hot: 70 °C, 20 °C under where it slows down · for 4 min",
        "The array md0 runs without 1 of its 2 devices · for 4 min",
        "/data is 72 % full · for 4 min",
      ]);
      await expect(overview(page, "look").locator(".host-monitor-overview-all")).toContainText("All 5");
      await expect(overview(page, "server").locator(".host-monitor-overview-server-line")).toContainText("3 alerts on the server");

      // Two charts, and nothing of the other tabs.
      await expect(tabPanel(page, "Overview").locator("canvas")).toHaveCount(2);
      await expect(tabPanel(page, "Overview").getByRole("table")).toHaveCount(0);
      expect((await topNow(page)).sideways).toBeLessThan(2);
    });

    test("Overview, one time axis: the lanes begin and end where the charts do, and one cursor goes over all of them", async ({ page }) => {
      everything();
      await open(page);
      await openMonitor(page);
      const track = overview(page, "lanes").locator(".host-monitor-run-track").first();
      const over = (series: string) => panel(page, series).locator(".u-over");
      await expect(track).toBeVisible();
      for (const series of ["engines.out", "gpus.power"]) {
        await expect(over(series)).toBeVisible();
        const [lane, plot] = [(await track.boundingBox())!, (await over(series).boundingBox())!];
        expect(Math.abs(lane.x - plot.x)).toBeLessThan(3);
        expect(Math.abs(lane.x + lane.width - (plot.x + plot.width))).toBeLessThan(3);
      }
      const line = overview(page, "lanes").locator(".host-monitor-run-cursor");
      await expect(line).toBeHidden();
      await over("gpus.power").scrollIntoViewIfNeeded();
      const { width, height } = (await over("gpus.power").boundingBox())!;
      await over("gpus.power").hover({ position: { x: width / 2, y: height / 2 } });
      await expect(line).toHaveJSProperty("hidden", false);
      await expect(surface(page).locator(".host-monitor-time")).toHaveText(/^\d\d:\d\d:\d\d$/);
      // Within a step of the history, of which there are sixty.
      const [lane, at] = [(await track.boundingBox())!, (await line.boundingBox())!];
      expect(Math.abs(at.x - (lane.x + lane.width / 2))).toBeLessThan(lane.width / 30);
      await page.mouse.move(0, 0);
      await expect(line).toBeHidden();
      await expect(surface(page).locator(".host-monitor-time")).toHaveText("Values now");
    });

    test("Overview, the first screen: the cards, the lanes and the tokens need no scrolling in a window of 1450 by 750", async ({ page }) => {
      everything();
      withOwnRuns();
      await resizeWindow(page, 1920, 1000);
      await open(page);
      await openMonitor(page);
      await surfaceWindow(page).evaluate((el) => {
        Object.assign((el as HTMLElement).style, { left: "20px", top: "60px", width: "1450px", height: "750px" });
      });
      await expect(headsNow(page)).toHaveCount(3);
      await expect(panel(page, "engines.out").locator("canvas")).toBeVisible();
      for (const part of [".host-monitor-overview-map", ".host-monitor-overview-lanes", '.host-monitor-panel[data-series="engines.out"] .host-monitor-chart']) {
        await expect.poll(async () => [part, await inSight(page, part)]).toEqual([part, true]);
      }
      expect((await topNow(page)).scrolled).toBe(0);
    });

    test("Overview, running now: a head whose run is not known leads to its row on Server", async ({ page }) => {
      holders = exampleHolders();
      await open(page);
      await openMonitor(page);
      await expect(headsNow(page)).toHaveCount(3);
      await expect(headsNow(page).first()).toHaveAccessibleName(/ Opens Server\.$/);
      await headsNow(page).nth(1).click();
      await expectTab(page, "Server");
      const row = surface(page).locator(".host-monitor-holder").nth(1);
      await expect(row).toBeFocused();
      await expect(row).toBeInViewport();
      await expect(row.locator('[data-part="who"]')).toHaveText("llama.cpp");
    });

    test("Overview, nothing runs: the run that ended last leads to its detail, and what is not known says so", async ({ page }) => {
      const running = overview(page, "now");
      holders = { atMs: Date.now(), list: [] };
      // Two that ended.
      runs = (rangeS) => {
        const answer = exampleRuns(rangeS);
        return { ...answer, runs: answer.runs.slice(1, 3) };
      };
      await open(page);
      await openMonitor(page);
      await expect(running).toContainText("No run is going on");
      await expect(headsNow(page)).toHaveCount(0);
      const last = running.getByRole("button").filter({ hasText: /Last run ended .*\d\d:\d\d/ });
      await expect(last).toHaveAccessibleName(/^Last run ended .* Opens this run\.$/);
      await last.click();
      const address = { monitor: "run", run: refFor("c:first"), from: "overview" };
      await expectDetail(page, "Overview", "vLLM · example-org/example-model-70b", address);
      await expect(detailCards(page)).toHaveText(["▲GPU 2"]);
      await showTab(page, "Overview");
      await closeWindow(page);

      // None at all.
      runs = (rangeS) => ({ ...exampleRuns(rangeS), runs: [], unknown: [] });
      await openMonitor(page);
      await expect(running).toContainText("No run is going on");
      await expect(running).not.toContainText("Last run ended");
      await expect(overview(page, "lanes")).toContainText("No run in this range");

      // Nobody reads who holds the cards now.
      holders = null;
      await expect(running).toContainText("Which processes are on the cards is not known now");
      await expect(running).not.toContainText("No run is going on");
      await expect(running).not.toContainText("Free");
    });

    test("Overview, what needs a look and this server: every state has its own words", async ({ page }) => {
      health = exampleHealth();
      watch = { atMs: Date.now(), concerns: [exampleConcern()] };
      await open(page);
      await openMonitor(page);
      const look = overview(page, "look");
      const server = overview(page, "server").locator(".host-monitor-overview-server-line");
      // A hot card is no thing on the server.
      await expect(look.locator(".host-monitor-overview-concern")).toHaveCount(1);
      await expect(server).toContainText("The server reads healthy");

      degrade();
      await expect(server).toContainText("1 alert on the server");
      await expect(look.locator(".host-monitor-overview-concern")).toContainText(["The array md0 runs without 1 of its 2 devices"]);

      // A server that does not send its health.
      health = undefined;
      watch = { atMs: Date.now(), concerns: [] };
      await expect(server).toContainText("The server's health is not read here");
      await expect(look).toContainText("No alerts");
      await expect(look.locator(".host-monitor-overview-concern")).toHaveCount(0);

      // One that sends it, and does not know it now.
      health = null;
      await expect(server).toContainText("The server's health is not known");
      await expect(server).not.toContainText("not read here");

      health = exampleHealth();
      await expect(server).toContainText("The server reads healthy");

      // What nobody says is not nothing.
      watch = undefined;
      await expect(server).toContainText("The server's health is not known now");
      await expect(look).toContainText("Whether there are alerts is not known now");
      await expect(look).not.toContainText("No alerts");
      await expect(linePart(page, "look")).toBeHidden();
    });

    test("who has reserved the cards stands first on Overview and on Runs, with the same words", async ({ page }) => {
      everything();
      const reserved = (label: Tab) => tabPanel(page, label).locator(".host-monitor-reserved");
      const words = (label: Tab) => reserved(label).locator(".host-monitor-reserved-line > span:not([hidden])");
      await open(page);
      await openMonitor(page);
      await expect(overview(page, "now")).toBeVisible();
      await expect(reserved("Overview")).toBeHidden();

      slot = exampleSlot();
      for (const label of ["Overview", "Runs"] as const) {
        await showTab(page, label);
        await expect(reserved(label)).toBeVisible();
        await expect(reserved(label)).toHaveAccessibleName("Reserved");
        await expect(tabPanel(page, label).getByRole("heading", { level: 3 }).first()).toHaveText("Reserved");
        await expect(words(label)).toHaveText(["Latency sweep", "Example team", "GPU 0 and 1", /^until .*\d\d:\d\d, in 3 h$/]);
        await expect(reserved(label).locator(".host-monitor-reserved-outside")).toHaveText("GPU 2 and 3 are in use outside the reservation");
        expect((await topNow(page)).sideways).toBeLessThan(2);
      }
    });

    test("every part of Overview leads where its name says", async ({ page }) => {
      fiveThings();
      withOwnRuns();
      await open(page);
      await openMonitor(page);
      const press = async (row: Locator, label: Tab) => {
        await showTab(page, "Overview");
        await expect(row).toHaveAccessibleName(new RegExp(`\\b${label}\\b`));
        await row.click();
        // Nothing under the pointer: it goes before what was selected.
        await page.mouse.move(0, 0);
        await expectTab(page, label);
        expect(await keyboardInside(page)).toBe(true);
      };
      // To a detail, over which Overview stays the chosen tab.
      const pressOpens = async (row: Locator, name: RegExp, title: string, address: Record<string, string>) => {
        await showTab(page, "Overview");
        await expect(row).toHaveAccessibleName(name);
        await row.click();
        await expectDetail(page, "Overview", title, { ...address, from: "overview" });
      };
      const concerns = overview(page, "look").getByRole("button");

      await expect(cardsNow(page)).toHaveCount(4);
      for (const index of [0, 1, 2, 3]) {
        const name = new RegExp(`^GPU ${index}, .* Opens this card\\.$`);
        await pressOpens(cardsNow(page).nth(index), name, `GPU ${index}`, { monitor: "card", card: String(index) });
      }

      // Two heads and a segment open a run. What nobody has recorded leads to its row on Server.
      const title = "vLLM · example-org/example-model-70b";
      const segments = overview(page, "lanes").locator(".host-monitor-run-segment");
      for (const [row, name, id, held] of [
        [headsNow(page).nth(0), /, on GPU 0, 1, .* Opens this run\.$/, "c:whole", ["●GPU 0", "■GPU 1"]],
        [headsNow(page).nth(1), /, on GPU 2, .* Opens this run\.$/, "c:second", ["▲GPU 2"]],
        [segments.nth(2), /^vLLM · example-org\/example-model-70b on GPU 2\. /, "c:first", ["▲GPU 2"]],
      ] as const) {
        await pressOpens(row, name, title, { monitor: "run", run: refFor(id) });
        await expect(detailCards(page)).toHaveText([...held]);
      }
      await press(headsNow(page).nth(2), "Server");
      await expect(surface(page).locator(".host-monitor-holder").nth(2)).toBeFocused();

      // Three things that need a look, then all of them.
      await showTab(page, "Overview");
      await expect(concerns).toHaveCount(4);
      await press(concerns.nth(0), "Overview");
      await expect(mapNow(page)).toBeFocused();
      await press(concerns.nth(1), "Server");
      await expect(panel(page, "host.health")).toBeFocused();
      await expect.poll(() => inSight(page, titleOf("host.health"))).toBe(true);
      await press(concerns.nth(2), "Server");
      await expect(panel(page, "host.volumes").locator(".host-monitor-enlarge")).toBeFocused();
      await expect.poll(() => inSight(page, titleOf("host.volumes"))).toBe(true);
      // The events are a detail like any other: "Back" leads to the button.
      const all = overview(page, "look").locator(".host-monitor-overview-all");
      await showTab(page, "Overview");
      await expect(all).toHaveAccessibleName("All 5. Opens the events.");
      await all.click();
      await expect(detailTitle(page)).toHaveText("Events");
      await expect.poll(() => addressOf(page)).toEqual({ monitor: "events", from: "overview" });
      const items = surface(page).locator(".host-monitor-look-item");
      await expect(items).toHaveCount(5);
      await expect(items.first().getByRole("button")).toBeFocused();
      await page.keyboard.press("Escape");
      await expect(detail(page)).toBeHidden();
      await expect(all).toBeFocused();

      await press(overview(page, "server").locator(".host-monitor-overview-server-line"), "Server");
    });

    // What each tab shows, and which of the controls.
    const seriesPanel = (series: string) => `.host-monitor-panel[data-series="${series}"]`;
    const PARTS: Record<Tab, string[]> = {
      Overview: [
        ...["now", "lanes", "look", "server"].map((part) => `.host-monitor-overview-${part}`),
        ...["engines.out", "gpus.power"].map(seriesPanel),
      ],
      Runs: [".host-monitor-runs"],
      Server: [
        ".host-monitor-server",
        ".host-monitor-holders",
        ...["host.cpu", "host.mem", "host.load", "host.volumes", "host.disk", "host.net", "host.health", "host.groups", "gpus.energy"].map(seriesPanel),
      ],
    };
    // Not there with the usual figure, or only in a detail.
    const ELSEWHERE = [...["gpus.util", "gpus.mem", "gpus.temp"].map(seriesPanel), ".host-monitor-look", ".host-monitor-events"];
    const EVERY_CONTROL = [
      ".host-monitor-ranges", ".host-monitor-figure-menu", ".host-monitor-cards-menu", ".host-monitor-lane-cards", ".host-monitor-energy-cards",
      ".host-monitor-resolution", ".host-monitor-time",
    ];
    const CONTROLS: Record<Tab, string[]> = {
      Overview: [".host-monitor-ranges", ".host-monitor-figure-menu", ".host-monitor-cards-menu", ".host-monitor-resolution", ".host-monitor-time"],
      Runs: [".host-monitor-ranges", ".host-monitor-lane-cards"],
      Server: [".host-monitor-ranges", ".host-monitor-energy-cards", ".host-monitor-resolution", ".host-monitor-time"],
    };
    const shownOf = (page: Page, selectors: string[]) =>
      surface(page).evaluate(
        (el, all) => all.filter((selector) => [...el.querySelectorAll(selector)].some((each) => each.getClientRects().length > 0)),
        selectors,
      );
    const expectOnly = async (page: Page, label: Tab) => {
      await expectTab(page, label);
      await expect.poll(() => shownOf(page, [...Object.values(PARTS).flat(), ...ELSEWHERE])).toEqual(PARTS[label]);
      await expect.poll(() => shownOf(page, EVERY_CONTROL)).toEqual(CONTROLS[label]);
      // One tab is chosen, one panel is shown, and only the chosen one is a stop of the Tab key.
      const all = await tabs(page).getByRole("tab").evaluateAll((els) =>
        (els as HTMLElement[]).map((el) => {
          const own = document.getElementById(el.getAttribute("aria-controls")!)!;
          const chosen = el.getAttribute("aria-selected") === "true";
          return { label: chosen ? el.dataset.tab : "", stop: el.tabIndex === 0, shown: !own.hidden, named: own.getAttribute("aria-labelledby") === el.id };
        }),
      );
      const id = label.toLowerCase();
      expect(all).toEqual(TABS.map((each) => ({ label: each === label ? id : "", stop: each === label, shown: each === label, named: true })));
    };

    test("every tab opens by a press and shows its own parts only, with charts as wide as their place", async ({ page }) => {
      everything();
      await open(page);
      await openMonitor(page);
      await expect(tabs(page).getByRole("tab")).toHaveText([...TABS]);
      await expectOnly(page, "Overview");
      for (const label of [...TABS.slice(1), "Overview"] as Tab[]) {
        await showTab(page, label);
        await expectOnly(page, label);
        // They were built while their tab was hidden.
        const narrow = () =>
          surface(page).locator(".host-monitor-chart").evaluateAll((els) =>
            els.filter((el) => {
              if (el.getClientRects().length === 0) return false;
              const drawn = el.querySelector("canvas")?.getBoundingClientRect().width ?? 0;
              return Math.abs(drawn - el.getBoundingClientRect().width) > 2;
            }).length,
          );
        await expect.poll(narrow).toBe(0);
      }
    });

    test("every tab opens by the keyboard, and the focus is seen on the chosen one", async ({ page }) => {
      everything();
      await open(page);
      await openMonitor(page);
      await expectOnly(page, "Overview");
      await tab(page, "Overview").focus();
      const press = async (key: string, label: Tab) => {
        await page.keyboard.press(key);
        await expect(tab(page, label)).toBeFocused();
        await expectOnly(page, label);
      };
      for (const label of TABS.slice(1)) await press("ArrowRight", label);
      await press("ArrowLeft", "Runs");
      await press("Home", "Overview");
      await press("End", "Server");
      await press("ArrowLeft", "Runs");

      // Away from the tabs and back: the chosen one has the focus again, with an outline
      // that the row of tabs does not cut off.
      await page.keyboard.press("Tab");
      await expect(tabs(page).locator(":focus")).toHaveCount(0);
      await page.keyboard.press("Shift+Tab");
      await expect(tab(page, "Runs")).toBeFocused();
      const outline = await tab(page, "Runs").evaluate((el) => {
        const { outlineStyle, outlineWidth, outlineOffset } = getComputedStyle(el);
        const around = parseFloat(outlineWidth) + parseFloat(outlineOffset);
        const row = el.closest(".host-monitor-tabs")!;
        const cuts = getComputedStyle(row).overflowX !== "visible";
        const [own, box] = [el.getBoundingClientRect(), row.getBoundingClientRect()];
        return {
          seen: el.matches(":focus-visible") && outlineStyle !== "none" && parseFloat(outlineWidth) > 0,
          cut: cuts && (own.top - around < box.top - 0.5 || own.bottom + around > box.bottom + 0.5),
        };
      });
      expect(outline).toEqual({ seen: true, cut: false });
    });

    // A tab asks for what it shows and for nothing of the others. asks: at least once since
    // the Monitor was opened; leaves: not once; lines: whose history it is.
    for (const [label, asks, leaves, lines] of [
      ["Overview", ["runs", "history"], ["events", "energy"], /^(gpus\.power|engine\.8000\.out)$/],
      ["Runs", ["runs"], ["events", "energy"], null],
      ["Server", ["history", "energy"], ["events"], /^(host|group|health)\./],
    ] as const) {
      test(`ten seconds on ${label}: nothing is asked for that it does not show`, async ({ page }) => {
        everything();
        const counts = () => ({ history: asked.length, runs: askedRuns.length, events: askedEvents.length, energy: askedEnergy.length });
        await open(page);
        await openMonitor(page);
        if (label !== "Overview") await showTab(page, label);
        // What Overview asked for on the way is over.
        await page.waitForTimeout(INTERVAL_MS);
        const before = { ...counts(), summaries };
        await page.waitForTimeout(10_000);
        const after = counts();
        for (const what of leaves) expect([what, after[what]]).toEqual([what, 0]);
        for (const what of asks) expect(after[what]).toBeGreaterThan(0);
        // The history of the way here is not asked for again on Runs.
        if (label === "Runs") expect(after.history).toBe(before.history);
        // The summary is asked for on every tab.
        expect(summaries - before.summaries).toBeGreaterThan(10);
        if (lines === null) return;
        expect(after.history).toBeGreaterThan(before.history);
        const others = asked.slice(before.history).flatMap(({ keys }) => keys).filter((key) => !lines.test(key));
        expect(others).toEqual([]);
      });
    }

    test("the events are asked for only while they are open, by the range that is chosen over them", async ({ page }) => {
      everything();
      const range = (name: string) => surface(page).getByRole("radio", { name, exact: true });
      await open(page);
      await openMonitor(page);
      await summariesLater(3);
      expect(askedEvents).toEqual([]);
      await openEvents(page);
      await expect.poll(() => askedEvents).toEqual([900]);
      await range("1 h").click();
      await expect.poll(() => askedEvents).toEqual([900, 3600]);
      // Out of them the range stays, and nobody asks for them any more.
      await leaveDetail(page);
      await expect(range("1 h")).toHaveAttribute("aria-checked", "true");
      await expect.poll(() => addressOf(page)).toEqual({ monitor: "overview", range: "3600" });
      await range("15 min").click();
      await summariesLater(3);
      expect(askedEvents).toEqual([900, 3600]);
      expect(askedEnergy).toEqual([]);
    });

    test("the events stay open over a change of tab, have an address, and the browser's Back leaves them", async ({ page }) => {
      everything();
      await open(page);
      await openMonitor(page);
      await openEvents(page);
      await expect.poll(() => addressOf(page)).toEqual({ monitor: "events", from: "overview" });
      await page.reload();
      await waitForTerminal(page);
      await expect(detailTitle(page)).toHaveText("Events");
      await expect(surface(page).locator(".host-monitor-look-item")).toHaveCount(1);
      await expect(surface(page).locator(".host-monitor-event").first()).toBeVisible();
      await page.goBack();
      await expect(detail(page)).toBeHidden();
      await expectTab(page, "Overview");
      // Where there is room beside the tab they stay while another one is chosen.
      await resizeWindow(page, 1920, 1000);
      await surfaceWindow(page).evaluate((el) => {
        Object.assign((el as HTMLElement).style, { left: "20px", top: "60px", width: "1450px", height: "750px" });
      });
      await openEvents(page);
      for (const label of ["Runs", "Server"] as const) {
        await showTab(page, label);
        await expect(detailTitle(page)).toHaveText("Events");
        await expect(surface(page).locator(".host-monitor-event").first()).toBeVisible();
        await expect.poll(() => addressOf(page)).toEqual({ monitor: "events", from: label.toLowerCase() });
      }
    });

    test("the line on top says who has the cards on every tab, and leads to the map of them", async ({ page }) => {
      everything();
      const idle = summary().gpus.map((gpu) => ({ ...gpu, utilPercent: 0, memoryUsedBytes: 0.5 * GIB }));
      cards = { gpus: idle };
      holders = { atMs: Date.now(), list: [] };
      await open(page);
      await openMonitor(page);
      const part = linePart(page, "cards");
      const onEveryTab = async (text: string) => {
        for (const label of TABS) {
          await showTab(page, label);
          await expect(part).toBeVisible();
          await expect(part).toContainText(text);
        }
      };
      await onEveryTab("Cards free");
      await part.click();
      await expectTab(page, "Overview");
      await expect(mapNow(page)).toBeFocused();

      holders = exampleHolders();
      await onEveryTab("4 of 4 cards in use: vLLM · example-model-70b +2");
      await expect(part).toHaveAttribute(
        "title",
        "vLLM · example-org/example-model-70b on GPU 0, GPU 1; llama.cpp · example-model-q4.gguf on GPU 2; python · demo on GPU 3",
      );
      await part.click();
      await expectTab(page, "Overview");
      await expect(mapNow(page)).toHaveClass(/is-called/);
      await expect(mapNow(page)).toBeFocused();

      holders = null;
      await expect(part).toContainText("Which cards are in use is not known");
    });

    test("the line on top says what needs a look on every tab, and leads to its place or to the events", async ({ page }) => {
      fiveThings(3);
      await open(page);
      await openMonitor(page);
      const [first, more] = [linePart(page, "look"), linePart(page, "more")];
      for (const label of TABS) {
        await showTab(page, label);
        await expect(first).toContainText("GPU 0 is hot: 70 °C, 20 °C under where it slows down · for 4 min");
        await expect(more).toContainText("+2 more");
      }
      await showTab(page, "Overview");
      await more.click();
      await expect(detailTitle(page)).toHaveText("Events");
      await expect(surface(page).locator(".host-monitor-look-item")).toHaveCount(3);
      await first.click();
      await expectTab(page, "Overview");
      await expect(mapNow(page)).toBeFocused();

      watch = { atMs: Date.now(), concerns: [exampleConcern()] };
      await expect(more).toBeHidden();
      await expect(first).toContainText("GPU 0 is hot");
      watch = { atMs: Date.now(), concerns: [] };
      await expect(first).toContainText("No alerts");
      await expect(more).toBeHidden();
      await first.click();
      await expect(detailTitle(page)).toHaveText("Events");
    });

    test("a server that does not tell of holders has no list of processes and no word about who has the cards", async ({ page }) => {
      runs = exampleRuns;
      await open(page);
      await openMonitor(page);
      await expect(tabs(page).getByRole("tab")).toHaveText([...TABS]);
      await expect(linePart(page, "cards")).toBeHidden();
      await showTab(page, "Server");
      const part = surface(page).locator(".host-monitor-holders");
      await expect(part).toBeHidden();
      // It comes and goes with the holders.
      holders = exampleHolders();
      await expect(part).toBeVisible();
      await expect(linePart(page, "cards")).toBeVisible();
      holders = undefined;
      await expect(part).toBeHidden();
      await expect(linePart(page, "cards")).toBeHidden();
    });

    test("a server without the runs has no tab Runs, and one without cards nothing of them on Overview", async ({ page }) => {
      holders = exampleHolders();
      await open(page);
      await openMonitor(page);
      await expect.poll(() => askedRuns.length).toBe(1);
      await expect(tabs(page).getByRole("tab")).toHaveText(["Overview", "Server"]);
      await expectTab(page, "Overview");
      await closeWindow(page);

      holders = undefined;
      cards = { provider: "none", gpus: [] };
      await openMonitor(page);
      await expect(tabs(page).getByRole("tab")).toHaveText(["Overview", "Server"]);
      await expect(overview(page, "server")).toBeVisible();
      await expect(overview(page, "look")).toBeVisible();
      for (const part of ["now", "lanes"] as const) await expect(overview(page, part)).toBeHidden();
      await expect(surface(page).locator(".host-monitor-overtime")).toBeHidden();
    });

    test("the tab that was chosen last is shown again when the Monitor is opened again", async ({ page }) => {
      everything();
      await open(page);
      await openMonitor(page);
      await expectTab(page, "Overview");
      await showTab(page, "Runs");
      await closeWindow(page);
      await openMonitor(page);
      await expectOnly(page, "Runs");
      await closeWindow(page);
      // A figure of the toolbar leads to its own place all the same.
      await figure(page, "gpus.temp").click();
      await expectTab(page, "Overview");
      await expect(panel(page, "gpus.temp")).toHaveClass(/is-called/);
    });

    for (const [name, press] of [
      ["the mouse", (own: Locator) => own.click()],
      ["the keyboard", (own: Locator) => own.press("Enter")],
    ] as const) {
      test(`opened from a figure by ${name}: the focus is on a stop of the Tab key, and the arrows go on from Overview`, async ({ page }) => {
        await open(page);
        await press(figure(page, "gpus.temp"));
        await expectTab(page, "Overview");
        const focus = () =>
          surface(page).evaluate((el) => {
            const held = document.activeElement as HTMLElement;
            const otherTab = held.getAttribute("role") === "tab" && held.getAttribute("aria-selected") !== "true";
            return { inside: el.contains(held), stop: held.tabIndex >= 0, otherTab };
          });
        const right = { inside: true, stop: true, otherTab: false };
        await expect.poll(focus).toEqual(right);
        // The first answers bring more controls, and take none from under the keyboard.
        await expect(cardsNow(page)).toHaveCount(4);
        await summariesLater(2);
        expect(await focus()).toEqual(right);

        await tab(page, "Overview").focus();
        await page.keyboard.press("ArrowRight");
        await expectTab(page, "Server");
        await expect(tab(page, "Server")).toBeFocused();
      });
    }

    test("how many things more, pressed deep in a long list of events: back to the first of what needs a look", async ({ page }) => {
      everything();
      const held = things(16);
      watch = { atMs: Date.now(), concerns: held };
      events = (rangeS) => {
        const answer = exampleEvents(rangeS);
        const [full] = answer.concerns;
        const over = Array.from({ length: 60 }, (_, i) => ({ ...full, id: `over ${i}`, beganAtS: full.beganAtS - i }));
        return { ...answer, concerns: [...held, ...over] };
      };
      await open(page);
      // Narrow enough for them to stand in the tab's place, where the whole view scrolls.
      await resizeWindow(page, 1060, LOW_PX);
      await openMonitor(page);
      await openEvents(page);
      const list = surface(page).locator(".host-monitor-event");
      for (const count of [20, 30, 40]) {
        await surface(page).locator(".host-monitor-more-events").click();
        await expect(list).toHaveCount(count);
      }
      const more = linePart(page, "more");
      await expect(more).toContainText("+15 more");
      const top = ".host-monitor-look-line";
      const first = surface(page).locator(".host-monitor-look").getByRole("button").first();
      await expect(first).toContainText("/data/0 is full");
      for (const press of [() => more.click(), () => more.press("Enter")]) {
        await scrollToEnd(page);
        const { scrolled, height } = await topNow(page);
        expect(scrolled).toBeGreaterThan(height);
        expect(await inSight(page, top)).toBe(false);
        await press();
        await expect(detailTitle(page)).toHaveText("Events");
        await expect(first).toBeFocused();
        await expect.poll(() => inSight(page, top)).toBe(true);
      }
    });

    test("Overview while the reader is paused: an older answer without a run does not say that none is going on", async ({ page }) => {
      const nobody = () => ({ atMs: Date.now(), list: [] });
      holders = nobody();
      runs = (rangeS) => ({ ...exampleRuns(rangeS), runs: [], unknown: [] });
      await open(page);
      await openMonitor(page);
      const running = overview(page, "now");
      await expect(running).toContainText("No run is going on");

      // The answer for the runs stays as it was: what the summary says decides.
      pause();
      holders = null;
      await expect(running).toContainText("Which processes are on the cards is not known now");
      await expect(running).not.toContainText("No run is going on");
      await summariesLater(3);
      await expect(running).toContainText("Which processes are on the cards is not known now");
      await expect(running).not.toContainText("No run is going on");

      // The next answer after the pause can take the 15 seconds between two of them.
      const askedBefore = askedRuns.length;
      cards = {};
      holders = nobody();
      await expect.poll(() => askedRuns.length, { timeout: 20_000 }).toBeGreaterThan(askedBefore);
      await expect(running).toContainText("No run is going on");
      await expect(running).not.toContainText("Which processes are on the cards is not known now");
    });

    test("the processes on the cards while the reader is paused: who holds the cards is not known, also with the empty list from before", async ({ page }) => {
      const nobody = () => ({ atMs: Date.now(), list: [] });
      holders = nobody();
      await open(page);
      await openMonitor(page);
      await showTab(page, "Server");
      const said = surface(page).locator(".host-monitor-holders-none");
      await expect(said).toHaveText("No process is listed on the cards");
      pause();
      for (const list of [nobody(), null]) {
        holders = list;
        await summariesLater(2);
        await expect(said).toBeVisible();
        await expect(said).toContainText("Which processes are on the cards is not known now");
        await expect(said).not.toContainText("No process is listed");
      }
      cards = {};
      holders = nobody();
      await expect(said).toHaveText("No process is listed on the cards");
    });

    test("the cards on Overview while reading is paused: no figure stands as if it were of now, by the switch and by the host", async ({ page }) => {
      everything();
      tellsReads = true;
      await open(page);
      await openMonitor(page);
      await pick(page, "Figure", "All four");
      const busy = overview(page, "now").locator(".host-monitor-overview-busy");
      const notes = overview(page, "now").locator(".host-monitor-overview-note");
      const headers = surface(page).locator(".host-monitor-gpu-panels .host-monitor-panel-value");
      const NONE = Array(4).fill("n/a");
      const LAST = Array(4).fill(/^Last reading \d\d:\d\d:\d\d$/);
      await expect(busy).toHaveText(["100%", "0%", "0%", "0%"]);

      pause();
      paused = { ...notPaused(), switchSinceMs: Date.now(), cardsStopped: true };
      await expect(busy).toHaveText(NONE);
      await expect(notes).toHaveText(LAST);
      await expect(headers).toHaveText(NONE);

      hold();
      await expect(headers).toHaveText(Array(4).fill("Paused by the host"));
      await expect(panel(page, "gpus.util")).toHaveAccessibleName("GPU busy, not read while the host pauses");
      await expect(busy).toHaveText(NONE);
      await expect(notes).toHaveText(LAST);

      // The service is started anew in the pause: the page still knows when it saw the last one.
      hold({ file: "unknown", fileSinceMs: null });
      startedInPause();
      await expect(headers).toHaveText(Array(4).fill("Not read yet"));
      await expect(busy).toHaveText(NONE);
      await expect(notes).toHaveText(LAST);

      cards = {};
      paused = { ...notPaused(), fileEndedMs: Date.now() };
      everything();
      await expect(busy).toHaveText(["100%", "0%", "0%", "0%"]);
    });

    test("Overview while the host pauses: what was open is told as past, and with nothing open nothing is called good", async ({ page }) => {
      const full = { ...exampleConcern(), id: "volume", kind: "volume-full", subject: { volume: "/data" }, figure: 92 };
      everything();
      tellsReads = true;
      events = (rangeS) => ({ ...exampleEvents(rangeS), concerns: [full] });
      hold({}, [full]);
      await open(page);
      await openMonitor(page);
      await expectTab(page, "Overview");
      const look = overview(page, "look");
      const concerns = look.locator(".host-monitor-overview-concern");
      const server = overview(page, "server").locator(".host-monitor-overview-server-line");
      const SENTENCE = "/data was up to 92 % full · not read while the host pauses";
      await expect(concerns).toHaveCount(1);
      await expect(concerns).toContainText(SENTENCE);
      await expect(concerns).toHaveAccessibleName(`${SENTENCE}. Opens Server.`);
      await expect(server).toContainText("1 alert on the server when the host paused");
      await expect(linePart(page, "look")).toContainText(SENTENCE);
      await expect(overview(page, "now")).toContainText("Which processes are on the cards is not known now");

      await openEvents(page);
      await expect(surface(page).locator(".host-monitor-look-text")).toHaveText("1 alert when the host paused");
      await expect(surface(page).locator(".host-monitor-look-item")).toHaveText([SENTENCE]);
      const row = surface(page).locator(".host-monitor-event").filter({ hasText: "/data" });
      await expect(row.locator('[data-part="what"]')).toContainText(SENTENCE);
      await expect(row.locator('[data-part="held"]')).toHaveText("not read now");

      await showTab(page, "Overview");
      for (const [causes, during] of [
        [{}, "while the host pauses"],
        [{ file: "unknown" }, "until the pause file can be checked"],
      ] as const) {
        hold(causes);
        await expect(look).toContainText(`Not read ${during}`);
        await expect(concerns).toHaveCount(0);
        await expect(server).toContainText(`The server is not read ${during}`);
        await expect(tabPanel(page, "Overview")).not.toContainText(/No alerts|healthy/);
        await expect(linePart(page, "look")).toBeHidden();
      }
    });

    test("Server while the host pauses: words in place of its figures, a gap in its charts, and a line for the parts that are gone", async ({ page }) => {
      everything();
      tellsReads = true;
      // Half of the quarter of an hour that is shown.
      unreadS = 450;
      await open(page);
      await openMonitor(page);
      await showTab(page, "Server");
      const row = tabPanel(page, "Server").locator(".host-monitor-server-value");
      const values = tabPanel(page, "Server").locator('.host-monitor-panel:not([data-series="gpus.energy"]) .host-monitor-panel-value');
      const unread = tabPanel(page, "Server").locator(".host-monitor-unread");
      const expectAll = async () => {
        await expect(row).toHaveText(["4%", "20 / 128 GiB", "1.50"]);
        await expect(panel(page, "host.health")).toBeVisible();
        await expect(panel(page, "host.groups")).toBeVisible();
        await expect(unread).toHaveCount(0);
      };
      await expectAll();

      for (const [file, text, during] of [
        ["present", "Paused by the host", "while the host pauses"],
        ["unknown", "Paused", "until the pause file can be checked"],
      ] as const) {
        hold({ file });
        await expect(row).toHaveText([text, text, text]);
        await expect(panel(page, "host.health")).toHaveCount(0);
        await expect(panel(page, "host.groups")).toHaveCount(0);
        // The charts of the server, of its filesystems, its disks and its network stay.
        await expect(values).toHaveText(Array(6).fill(text));
        const why = `Server CPU, not read ${during}`;
        await expect(panel(page, "host.cpu")).toHaveAccessibleName(why);
        await expect(row.first()).toHaveAttribute("title", why);
        await expect(unread).toHaveText(
          `Temperatures, software arrays, memory errors and pressure, and who uses the server, are not read ${during}. They and their charts come back after it.`,
        );
      }

      // The line ends where the reading did. Without the pointer nothing is told as of now, and
      // under it what was read then.
      const chart = panel(page, "host.cpu");
      const told = chart.locator(".host-monitor-legend-value");
      await expect(told).toHaveText("n/a");
      await expect.poll(() => reachOf(chart)).toBeGreaterThan(0.35);
      expect(await reachOf(chart)).toBeLessThan(0.6);
      const over = chart.locator(".u-over");
      const { width, height } = (await over.boundingBox())!;
      await over.hover({ position: { x: width * 0.2, y: height / 2 } });
      await expect(told).toHaveText(/^\d+%$/);
      await over.hover({ position: { x: width * 0.8, y: height / 2 } });
      await expect(told).toHaveText("n/a");
      await page.mouse.move(0, 0);
      // What this server reads at all is asked for once.
      expect(askedReads).toBe(1);

      cards = {};
      paused = { ...notPaused(), fileEndedMs: Date.now() };
      everything();
      await expectAll();
    });

    test("Overview, Server and Overview again: the history of a long range is asked for once", async ({ page }) => {
      runs = exampleRuns;
      await open(page);
      await figure(page, "gpus.util").click();
      await expectTab(page, "Overview");
      // The second request comes when the first one was answered.
      await expect.poll(() => asked.length).toBeGreaterThan(1);
      // Of the cards' lines: Server has a history of its own.
      const requests = (rangeS: number) => asked.filter((each) => each.rangeS === rangeS && each.keys.includes("gpus.util")).length;
      const resolution = surface(page).locator(".host-monitor-resolution");
      // The steps of the answer, and not those that the page expects before it is here.
      const DAY_STEPS = "24 min averages";

      // A day has a new step once a minute: this test is over before that.
      await surface(page).getByRole("radio", { name: "24 h" }).click();
      await expect(resolution).toHaveText(DAY_STEPS);
      await summariesLater(2);
      expect(requests(86400)).toBe(1);
      await showTab(page, "Server");
      await summariesLater(2);
      await showTab(page, "Overview");
      await expect(resolution).toHaveText(DAY_STEPS);
      await expect(panel(page, "gpus.util").locator(".host-monitor-chart-note")).toBeHidden();
      await summariesLater(2);
      expect(requests(86400)).toBe(1);

      // Another range, chosen on a tab that asks for no history.
      await showTab(page, "Runs");
      await pick(page, "Other time range", "7 days");
      await summariesLater(2);
      expect(requests(604800)).toBe(0);
      await showTab(page, "Overview");
      await expect.poll(() => requests(604800)).toBe(1);
      await summariesLater(2);
      expect(requests(604800)).toBe(1);
      expect(requests(86400)).toBe(1);
    });

    test("a range chosen over the events, then Runs before its runs are here: the band waits, and has the new runs then", async ({ page }) => {
      const NEW_MODEL = "example-org/new-model";
      runs = (rangeS) => {
        const answer = exampleRuns(rangeS);
        if (rangeS === 900) return answer;
        return { ...answer, runs: answer.runs.map((run) => ({ ...run, id: `${run.id}-new`, model: NEW_MODEL })) };
      };
      events = exampleEvents;
      watch = { atMs: Date.now(), concerns: [] };
      let heldBack = 0;
      let release = () => {};
      const released = new Promise<void>((done) => {
        release = done;
      });
      await page.route(
        (url) => url.pathname === "/api/host/runs" && url.searchParams.get("rangeS") === "3600",
        async (route) => {
          heldBack += 1;
          await released;
          return route.fallback();
        },
      );
      // Narrow enough for the events to stand in the tab's place, which asks for nothing then.
      await resizeWindow(page, 1060, 900);
      await open(page);
      await openMonitor(page);
      await showTab(page, "Runs");
      const models = surface(page).locator('.host-monitor-earlier-run [data-part="model"]');
      await expect(models).toHaveText(["example-org/example-model-70b", "example-org/example-model-70b"]);

      await openEvents(page);
      await surface(page).getByRole("radio", { name: "1 h", exact: true }).click();
      await summariesLater(1);
      expect(heldBack).toBe(0);
      await showTab(page, "Runs");
      await expect.poll(() => heldBack).toBeGreaterThan(0);
      // Older runs may stay, stepped back; or there are none and the band says why.
      const band = () =>
        surface(page).evaluate((el) => {
          const shown = (selector: string) => [...el.querySelectorAll(selector)].filter((each) => each.getClientRects().length > 0);
          const steppedBack = el.querySelector<HTMLElement>(".host-monitor-view")!.dataset.waitingRuns === "true";
          const loading = shown(".host-monitor-runs-message").some(({ textContent }) => textContent === "Loading");
          const rows = shown(".host-monitor-run-segment, .host-monitor-earlier-run").length;
          return { waits: steppedBack || loading, tellsRuns: rows > 0 && !steppedBack };
        });
      await expect.poll(band).toEqual({ waits: true, tellsRuns: false });
      await summariesLater(3);
      expect(await band()).toEqual({ waits: true, tellsRuns: false });

      release();
      await expect(models).toHaveText([NEW_MODEL, NEW_MODEL]);
      await expect.poll(band).toEqual({ waits: false, tellsRuns: true });
    });

    test("the keyboard leaves Overview while the pointer rests on a chart: Server tells the values of now", async ({ page }) => {
      await open(page);
      await figure(page, "gpus.util").click();
      await expect(cardsNow(page)).toHaveCount(4);
      await pick(page, "Figure", "All four");
      // Where Server has its charts: a pointer over one of them would have a moment there.
      await showTab(page, "Server");
      await expect(tabPanel(page, "Server").locator(".u-over")).toHaveCount(3);
      const taken = await tabPanel(page, "Server")
        .locator(".u-over")
        .evaluateAll((els) => els.map((el) => el.getBoundingClientRect()).map(({ left, right, top, bottom }) => ({ left, right, top, bottom })));
      await showTab(page, "Overview");
      await expect(tabPanel(page, "Overview").locator(".u-over")).toHaveCount(4);
      const place = await tabPanel(page, "Overview")
        .locator(".u-over")
        .evaluateAll((els, others) => {
          for (const el of els) {
            const { left, top, width, height } = el.getBoundingClientRect();
            for (const across of [0.5, 0.3, 0.7, 0.15, 0.85]) {
              for (const down of [0.5, 0.25, 0.75, 0.1, 0.9]) {
                const [x, y] = [left + width * across, top + height * down];
                const free = others.every((other) => x < other.left - 4 || x > other.right + 4 || y < other.top - 4 || y > other.bottom + 4);
                if (free && el.contains(document.elementFromPoint(x, y))) return { x, y };
              }
            }
          }
          return null;
        }, taken);
      expect(place).not.toBeNull();

      const time = surface(page).locator(".host-monitor-time");
      const view = surface(page).locator(".host-monitor-view");
      await tab(page, "Overview").focus();
      await expect(time).toHaveText("Values now");
      await page.mouse.move(place!.x, place!.y, { steps: 3 });
      await expect(time).toHaveText(/\d\d:\d\d/);
      await expect(view).toHaveAttribute("data-cursor", "true");
      await page.keyboard.press("ArrowRight");
      await expectTab(page, "Server");
      await expect(time).toHaveText("Values now");
      await expect(view).toHaveAttribute("data-cursor", "false");
      // Nor does a later answer bring the moment back.
      await summariesLater(3);
      await expect(time).toHaveText("Values now");
    });

    // In a window that is too narrow for a detail beside the tab: it stands in its place.
    test.describe("the details", () => {
      test.beforeEach(async ({ page }) => {
        await resizeWindow(page, 1060, 900);
      });

      const RUN_TITLE = "vLLM · example-org/example-model-70b";
      const LAST_SENTENCE = "Charts over a run's own time are not here yet: the server answers history only up to now.";
      const earlierRuns = (page: Page) => surface(page).locator(".host-monitor-earlier-run");
      const section = (page: Page, name: string) => detail(page).getByRole("region", { name, exact: true });
      const sections = (page: Page) => detail(page).getByRole("heading", { level: 4 });
      const chooseRange = (page: Page, name: string) => surface(page).getByRole("radio", { name, exact: true }).click();
      const reload = async (page: Page) => {
        await page.reload();
        await waitForTerminal(page);
        await expect(surfaceWindow(page)).toBeVisible();
      };

      // Each way in: the row or button that opens the detail, and how to get to it from Overview.
      type Way = {
        name: string;
        under: Tab;
        title: string;
        address: Record<string, string>;
        given?: () => void;
        go?: (page: Page) => Promise<void>;
        row: (page: Page) => Locator;
      };
      const WAYS: Way[] = [
        {
          name: "a run on Overview",
          under: "Overview",
          title: RUN_TITLE,
          address: { monitor: "run", run: refFor("c:whole") },
          row: (page) => overview(page, "now").getByRole("button", { name: /, on GPU 0, 1, .* Opens this run\.$/ }),
        },
        {
          name: "a card on Overview",
          under: "Overview",
          title: "GPU 2",
          address: { monitor: "card", card: "2" },
          row: (page) => overview(page, "now").getByRole("button", { name: /^GPU 2, .* Opens this card\.$/ }),
        },
        {
          name: "a segment of the lanes on Overview",
          under: "Overview",
          title: RUN_TITLE,
          address: { monitor: "run", run: refFor("c:ended") },
          row: (page) => overview(page, "lanes").getByRole("button", { name: / on GPU 3\. From / }),
        },
        {
          name: "Details below the lanes, for the segment that was pressed",
          under: "Runs",
          title: RUN_TITLE,
          address: { monitor: "run", run: refFor("c:ended") },
          go: async (page) => {
            await showTab(page, "Runs");
            const segment = surface(page).getByRole("button", { name: / on GPU 3\. From / });
            await expect(segment).toBeVisible();
            await expect(surface(page).locator(".host-monitor-run-details")).toBeHidden();
            await segment.click();
          },
          row: (page) => surface(page).getByRole("button", { name: "Details of vLLM · example-model-70b", exact: true }),
        },
        {
          name: "the name of an earlier run",
          under: "Runs",
          title: RUN_TITLE,
          address: { monitor: "run", run: refFor("c:first") },
          go: (page) => showTab(page, "Runs"),
          row: (page) => earlierRuns(page).first().getByRole("button", { name: "vLLM", exact: true }),
        },
        {
          name: "a compared run",
          under: "Runs",
          title: RUN_TITLE,
          address: { monitor: "run", run: refFor("c:trial-1"), range: "21600" },
          given: () => {
            runs = exampleTrials();
          },
          go: async (page) => {
            await showTab(page, "Runs");
            await chooseRange(page, "6 h");
            await surface(page).getByRole("button", { name: "Compare configurations (2)" }).click();
            await surface(page).locator(".host-monitor-compare").getByRole("button", { name: "max-num-seqs 256" }).click();
          },
          row: (page) => surface(page).locator(".host-monitor-compared-run").first().getByRole("button"),
        },
        {
          name: "the name of a holder",
          under: "Server",
          title: RUN_TITLE,
          address: { monitor: "run", run: refFor("c:whole") },
          go: (page) => showTab(page, "Server"),
          row: (page) => surface(page).locator(".host-monitor-holder").first().locator('[data-part="who"]').getByRole("button", { name: "vLLM", exact: true }),
        },
        {
          name: "a card of a holder",
          under: "Server",
          title: "GPU 1",
          address: { monitor: "card", card: "1" },
          go: (page) => showTab(page, "Server"),
          row: (page) => surface(page).locator(".host-monitor-holder").first().locator('[data-part="cards"]').getByRole("button", { name: /GPU 1/ }),
        },
      ];
      for (const { name, under, title, address, given, go, row } of WAYS) {
        test(`${name} opens its detail, by the mouse and by the keyboard`, async ({ page }) => {
          lasting();
          given?.();
          await open(page);
          await openMonitor(page);
          await expectTab(page, "Overview");
          await go?.(page);
          for (const press of [() => row(page).click(), () => row(page).press("Enter")]) {
            await press();
            await expectDetail(page, under, title, { ...address, from: under.toLowerCase() });
            await detailBack(page).click();
            await expectTab(page, under);
            await expect(row(page)).toBeFocused();
          }
        });
      }

      test("a run's sections stand in one order, whether it was seen, recorded or both, and the first line says which", async ({ page }) => {
        everything();
        const answered = exampleMissed();
        // The oldest run has no record.
        runs = (rangeS) => {
          const answer = answered(rangeS);
          return { ...answer, runs: answer.runs.map((run) => (run.id === "c:trial-0" ? { ...run, record: null } : run)) };
        };
        await open(page);
        await openMonitor(page);
        await showTab(page, "Runs");
        await chooseRange(page, "6 h");
        await expect(earlierRuns(page)).toHaveCount(8);

        const inOrder = ["Result", "Valid or not, and why", "What was varied", "Against the reference", "Its cards", "Over its time"];
        const model = detail(page).locator('[data-fact="model"] .host-monitor-detail-text');
        const openRun = async (name: string, id: string, title: string, line: string, time = LAST_SENTENCE) => {
          const row = earlierRuns(page).getByRole("button", { name, exact: true });
          await row.click();
          await expectDetail(page, "Runs", title, { monitor: "run", run: refFor(id), from: "runs", range: "21600" });
          await expect(detail(page).locator(".host-monitor-detail-line")).toHaveText([line]);
          await expect(sections(page)).toHaveText(inOrder);
          await expect(section(page, "Over its time")).toContainText(time);
          return async () => {
            await detailBack(page).click();
            await expectTab(page, "Runs");
            await expect(row).toBeFocused();
          };
        };

        const leaveBoth = await openRun("32-01 · vLLM", "c:trial-1", `32-01 · ${RUN_TITLE}`, "Seen by the Monitor, with a record of its own");
        await expect(model).toHaveText("example-org/example-model-70b");
        await expect(detailCards(page)).toHaveText(["●GPU 0", "■GPU 1"]);
        await expect(section(page, "Result")).toContainText("From its own record");
        await expect(section(page, "Result")).toContainText("440");
        await expect(section(page, "Valid or not, and why")).toContainText("It counts by its record.");
        await expect(section(page, "What was varied")).toContainText("batch-size");
        await expect(section(page, "Against the reference")).toContainText("Among the runs of the last 6 h: ");
        await expect(section(page, "Against the reference")).toContainText("above every run of the reference");
        await expect(section(page, "Its cards")).toContainText("40 GiB");
        await leaveBoth();

        // A run known from its record alone has no chart on any server, and says so.
        const leaveRecorded = await openRun(
          "64-01", "r:64-01", "64-01", "From the record only: no run the Monitor recorded belongs to it",
          "There are no charts: all there is of this run is its record.",
        );
        await expect(model).toHaveText("not known");
        await expect(detailCards(page)).toHaveCount(0);
        await expect(section(page, "Result")).toContainText("500");
        await expect(section(page, "Its cards")).toContainText("Nothing is known of its cards: all there is of this run is its record.");
        await leaveRecorded();

        const leaveSeen = await openRun("vLLM", "c:trial-0", RUN_TITLE, "Seen by the Monitor; no record is known now");
        await expect(detailCards(page)).toHaveText(["●GPU 0", "■GPU 1"]);
        await expect(section(page, "Valid or not, and why")).toContainText("Nothing says whether this run is valid.");
        await expect(section(page, "Valid or not, and why")).toContainText("No record that is known now names this run's container.");
        await leaveSeen();
        // Each of them was in the answer for the range.
        expect(askedRun).toEqual([]);
      });

      test("from a card to its run and to the run's card: the sections in order, and Back goes one step each time", async ({ page }) => {
        lasting();
        await open(page);
        await openMonitor(page);
        const row = cardsNow(page).nth(2);
        const run = detail(page).getByRole("table", { name: "Recent runs", exact: true }).getByRole("button").first();
        const expectCard = async () => {
          await expect(detailTitle(page)).toHaveText("GPU 2");
          await expect(sections(page)).toHaveText(["Processes on this card now", "After the last release", "Margins", "Recent runs"]);
          await expect(section(page, "After the last release")).toContainText("Held now");
          await expect(detail(page).getByRole("table", { name: "Recent runs", exact: true }).locator(".host-monitor-detail-row")).toHaveCount(2);
        };
        const cardAddress = { monitor: "card", card: "2", from: "overview" };
        const runAddress = { monitor: "run", run: refFor("c:second"), from: "overview" };
        await row.click();
        await expectDetail(page, "Overview", "GPU 2", cardAddress);
        await expectCard();
        await run.click();
        await expectDetail(page, "Overview", RUN_TITLE, runAddress);
        await detailCards(page).click();
        await expectDetail(page, "Overview", "GPU 2", cardAddress);

        await detailBack(page).click();
        await expect(detailTitle(page)).toHaveText(RUN_TITLE);
        await expect(detailCards(page)).toBeFocused();
        await expect.poll(() => addressOf(page)).toEqual(runAddress);
        await detailBack(page).click();
        await expectCard();
        await expect(run).toBeFocused();
        await expect.poll(() => addressOf(page)).toEqual(cardAddress);
        await detailBack(page).click();
        await expectTab(page, "Overview");
        await expect(row).toBeFocused();
        await expect.poll(() => addressOf(page)).toEqual({ monitor: "overview" });
      });

      test("Back, the browser's Back and Escape return to the pressed row at the same place, and forward opens the detail again", async ({ page }) => {
        everything();
        runs = exampleTrials();
        await open(page);
        await resizeWindow(page, 1060, LOW_PX);
        await openMonitor(page);
        await showTab(page, "Runs");
        await chooseRange(page, "6 h");
        await surface(page).getByRole("button", { name: "Compare configurations (2)" }).click();
        await expect(earlierRuns(page)).toHaveCount(10);
        const row = earlierRuns(page).last().getByRole("button");
        await scrollToEnd(page);
        // In sight before the press, so that the press itself does not scroll.
        await row.hover();
        const before = (await topNow(page)).scrolled;
        expect(before).toBeGreaterThan(40);

        const address = { monitor: "run", run: refFor("c:trial-0"), from: "runs", range: "21600" };
        await row.click();
        await expectDetail(page, "Runs", RUN_TITLE, address);
        expect((await topNow(page)).scrolled).toBe(0);
        for (const leave of [() => detailBack(page).click(), () => page.goBack(), () => page.keyboard.press("Escape")]) {
          await leave();
          await expectTab(page, "Runs");
          await expect(detail(page)).toBeHidden();
          await expect(row).toBeFocused();
          await page.mouse.move(0, 0);
          await expect.poll(async () => Math.abs((await topNow(page)).scrolled - before)).toBeLessThanOrEqual(1);
          await expect.poll(() => addressOf(page)).toEqual({ monitor: "runs", range: "21600" });
          await page.goForward();
          await expectDetail(page, "Runs", RUN_TITLE, address);
        }
        await expect(surfaceWindow(page)).toBeVisible();
      });

      test("back to a run outside the chosen range that is answered late: its place and the pressed card are restored then", async ({ page }) => {
        everything();
        runs = exampleTrials();
        let held: Promise<void> | null = null;
        let release = () => {};
        await page.route(
          (url) => url.pathname === "/api/host/run",
          async (route) => {
            await held;
            return route.fallback();
          },
        );
        await resizeWindow(page, 1060, LOW_PX);
        const ref = refFor("c:trial-0");
        const address = { monitor: "run", run: ref, from: "runs" };
        await open(page, `?monitor=run&run=${ref}&from=runs`);
        await expectDetail(page, "Runs", RUN_TITLE, address);
        await expect(sections(page)).toHaveCount(6);

        // The card right below what stays on top, so that the press itself does not scroll.
        const CARD = ".host-monitor-detail-card";
        await surface(page).locator(".host-monitor-view").evaluate((el, selector) => {
          const { bottom } = el.querySelector(".host-monitor-bar")!.getBoundingClientRect();
          el.scrollTop += el.querySelector(selector)!.getBoundingClientRect().top - bottom - 4;
        }, CARD);
        await expect.poll(() => inSight(page, CARD)).toBe(true);
        const before = (await topNow(page)).scrolled;
        expect(before).toBeGreaterThan(20);
        const pressed = detailCards(page).first();
        await pressed.click();
        await expectDetail(page, "Runs", "GPU 0", { monitor: "card", card: "0", from: "runs" });
        expect((await topNow(page)).scrolled).toBe(0);

        held = new Promise<void>((resolve) => {
          release = resolve;
        });
        await detailBack(page).click();
        await expectDetail(page, "Runs", "Run", address);
        await expect(detail(page).locator(".host-monitor-detail-message")).toHaveText("Loading");
        await expect(sections(page)).toHaveCount(0);
        expect((await topNow(page)).scrolled).toBe(0);

        release();
        await expect(sections(page)).toHaveCount(6);
        await expect(pressed).toBeFocused();
        await expect.poll(async () => Math.abs((await topNow(page)).scrolled - before)).toBeLessThanOrEqual(1);
        expect(askedRun).toEqual([ref, ref]);
      });

      test("a browser that refuses another entry: the second detail does not open, and Back leaves the first one only", async ({ page }) => {
        lasting();
        await open(page);
        await openMonitor(page);
        const row = cardsNow(page).nth(2);
        const cardAddress = { monitor: "card", card: "2", from: "overview" };
        await row.click();
        await expectDetail(page, "Overview", "GPU 2", cardAddress);

        // As browsers do after too many of them in a short time.
        await page.evaluate(() => {
          const counted = window as unknown as { refusedEntries: number };
          counted.refusedEntries = 0;
          history.pushState = () => {
            counted.refusedEntries += 1;
            throw new Error("Too many entries");
          };
        });
        const run = detail(page).getByRole("table", { name: "Recent runs", exact: true }).getByRole("button").first();
        await run.click();
        await expect.poll(() => page.evaluate(() => (window as unknown as { refusedEntries: number }).refusedEntries)).toBe(1);
        await expect(detailTitle(page)).toHaveText("GPU 2");
        await expect(run).toBeFocused();
        expect(addressOf(page)).toEqual(cardAddress);

        await detailBack(page).click();
        await expectTab(page, "Overview");
        await expect(detail(page)).toBeHidden();
        await expect(row).toBeFocused();
        await expect.poll(() => addressOf(page)).toEqual({ monitor: "overview" });
      });

      test("a reload opens the Monitor on the tab or the detail of the address, and a foreign parameter stays", async ({ page }) => {
        lasting();
        await open(page, "?example=1");
        await openMonitor(page);
        await expect.poll(() => addressOf(page)).toEqual({ example: "1", monitor: "overview" });
        await showTab(page, "Runs");
        await chooseRange(page, "1 h");
        const onTab = { example: "1", monitor: "runs", range: "3600" };
        await expect.poll(() => addressOf(page)).toEqual(onTab);

        await reload(page);
        await expectTab(page, "Runs");
        await expect(surface(page).getByRole("radio", { name: "1 h", exact: true })).toBeChecked();
        expect(addressOf(page)).toEqual(onTab);

        await earlierRuns(page).first().getByRole("button").click();
        const onDetail = { example: "1", monitor: "run", run: refFor("c:first"), from: "runs", range: "3600" };
        await expectDetail(page, "Runs", RUN_TITLE, onDetail);

        await reload(page);
        await expectDetail(page, "Runs", RUN_TITLE, onDetail);
        // The page is a new one and knows no pressed row: the chosen tab has the keyboard.
        await detailBack(page).click();
        await expectTab(page, "Runs");
        await expect(tab(page, "Runs")).toBeFocused();
        await expect.poll(() => addressOf(page)).toEqual(onTab);
      });

      test("the address of a run that is not kept says so, and nothing more than that run is asked for", async ({ page }) => {
        lasting();
        const ref = "0123456789ab";
        await open(page, `?example=1&monitor=run&run=${ref}&from=server`);
        await expectDetail(page, "Server", "Run", { example: "1", monitor: "run", run: ref, from: "server" });
        const message = detail(page).locator(".host-monitor-detail-message");
        const NOT_KEPT = "No run with this address is kept here. Runs are kept for up to 30 days after their end.";
        await expect(message).toHaveText(NOT_KEPT);
        await expect(sections(page)).toHaveCount(0);
        // The runs are asked for again after 15 seconds: the one run is not.
        await expect.poll(() => askedRuns.length, { timeout: 20_000 }).toBeGreaterThan(1);
        await summariesLater(3);
        expect(askedRun).toEqual([ref]);
        const others = { history: asked.length, events: askedEvents.length, energy: askedEnergy.length };
        expect(others).toEqual({ history: 0, events: 0, energy: 0 });
        await expect(message).toHaveText(NOT_KEPT);

        // The page did not add this entry: the tab in the address takes its place.
        await detailBack(page).click();
        await expectTab(page, "Server");
        await expect(tab(page, "Server")).toBeFocused();
        await expect.poll(() => addressOf(page)).toEqual({ example: "1", monitor: "server" });
      });

      test("the address of a run outside the chosen range: it is asked for once and shown", async ({ page }) => {
        everything();
        runs = exampleTrials();
        const ref = refFor("c:trial-0");
        await open(page, `?monitor=run&run=${ref}&from=runs`);
        await expectDetail(page, "Runs", RUN_TITLE, { monitor: "run", run: ref, from: "runs" });
        await expect(sections(page)).toHaveCount(6);
        await expect(section(page, "Against the reference")).toContainText("Not compared: it is not among the runs of the last 15 min.");
        await summariesLater(3);
        expect(askedRun).toEqual([ref]);
      });

      test("the address of a card that is not here becomes that of all cards, in the same entry, and stays so after a reload", async ({ page }) => {
        everything();
        // How many entries there are before any code of the page runs.
        await page.addInitScript(() => {
          (window as unknown as { entriesAtStart: number }).entriesAtStart = history.length;
        });
        const entries = () =>
          page.evaluate(() => ({ atStart: (window as unknown as { entriesAtStart: number }).entriesAtStart, now: history.length }));
        const expectAllCards = async () => {
          await expectTab(page, "Overview");
          await expect(cardsNow(page)).toHaveCount(4);
          await expect(menuButton(page, "Cards")).toHaveAccessibleName("Cards: All together");
          await expect.poll(() => addressOf(page)).toEqual({ example: "1", monitor: "overview" });
        };
        await open(page, "?example=1&monitor=overview&cards=7");
        await expectAllCards();
        const { atStart, now } = await entries();
        expect(now).toBe(atStart);

        await reload(page);
        await expectAllCards();
        expect(await entries()).toEqual({ atStart, now: atStart });
        // Nothing was asked for of a card that nobody has.
        expect(asked.flatMap(({ keys }) => keys).filter((key) => key.startsWith("gpu.7."))).toEqual([]);
      });

      // As they were written before three of the tabs went: a bookmark leads to where its parts are.
      for (const [old, under, now] of [
        ["measuring&range=3600", "Runs", { monitor: "runs", range: "3600" }],
        ["cards", "Overview", { monitor: "overview", cards: "each", figure: "all" }],
        ["cards&cards=2", "Overview", { monitor: "overview", cards: "2", figure: "all" }],
        ["services", "Overview", { monitor: "overview" }],
        ["events", "Overview", { monitor: "events", from: "overview" }],
        ["card&card=1&from=services", "Overview", { monitor: "card", card: "1", from: "overview" }],
        ["run&run=0123456789ab&from=measuring", "Runs", { monitor: "run", run: "0123456789ab", from: "runs" }],
      ] as [string, Tab, Record<string, string>][]) {
        test(`an address of before, monitor=${old}, leads to where that is now`, async ({ page }) => {
          lasting();
          await open(page, `?example=1&monitor=${old}`);
          await expect(surfaceWindow(page)).toBeVisible();
          await expect(tab(page, under)).toHaveAttribute("aria-selected", "true");
          await expect.poll(() => addressOf(page)).toEqual({ example: "1", ...now });
          if (now.monitor === "events") {
            await expect(detailTitle(page)).toHaveText("Events");
            await expect(surface(page).locator(".host-monitor-event").first()).toBeVisible();
          }
          if (now.figure === "all") {
            await expect(surface(page).locator(".host-monitor-gpu-panels canvas")).toHaveCount(4);
            await expect(menuButton(page, "Figure")).toHaveAccessibleName("Figure: All four");
          }
          if (now.from) {
            await leaveDetail(page);
            await expectTab(page, under);
          }
        });
      }

      test("closing the Monitor takes its parameters away, and the browser's Back does not open it again", async ({ page }) => {
        lasting();
        await open(page, "?example=1");
        await openMonitor(page);
        await expect(headsNow(page).first()).toHaveAccessibleName(/ Opens this run\.$/);
        await headsNow(page).first().click();
        await expectDetail(page, "Overview", RUN_TITLE, { example: "1", monitor: "run", run: refFor("c:whole"), from: "overview" });
        await closeWindow(page);
        await expect.poll(() => addressOf(page)).toEqual({ example: "1" });
        // The entry before was the Monitor on Overview.
        await page.goBack();
        await expectNoMoreRequests(page);
        await expect(surfaceWindow(page)).toBeHidden();
        expect(addressOf(page)).toEqual({ example: "1" });
      });

      // asks: beside the summary, while the detail is open; the tab under it has a history.
      for (const [name, under, asks] of [
        ["a run's detail", "Overview", ["runs"]],
        ["a card's detail", "Overview", ["runs", "events"]],
      ] as const) {
        test(`ten seconds on ${name}: only what it shows is asked for`, async ({ page }) => {
          lasting();
          const counts = () => ({
            runs: askedRuns.length, events: askedEvents.length, history: asked.length, energy: askedEnergy.length, one: askedRun.length,
          });
          await open(page);
          await openMonitor(page);
          await showTab(page, under);
          await expect.poll(() => asked.length).toBeGreaterThan(0);
          expect(askedEvents).toEqual([]);
          if (name === "a run's detail") {
            await expect(headsNow(page).first()).toHaveAccessibleName(/ Opens this run\.$/);
            await headsNow(page).first().click();
          } else await cardsNow(page).nth(2).click();
          await expect(detailTitle(page)).toBeFocused();
          // What the tab asked for on the way is over.
          await page.waitForTimeout(INTERVAL_MS);
          const before = { ...counts(), summaries };
          await page.waitForTimeout(10_000);
          const after = counts();
          expect(summaries - before.summaries).toBeGreaterThan(10);
          expect({ history: after.history, energy: after.energy, one: after.one }).toEqual({ history: before.history, energy: 0, one: 0 });
          if (name === "a run's detail") expect(after.events).toBe(0);
          // The runs, and the events, have a pace of 15 seconds.
          for (const what of asks) {
            expect(after[what]).toBeGreaterThan(0);
            await expect.poll(() => counts()[what], { timeout: 20_000 }).toBeGreaterThan(before[what]);
          }
          expect(asked.length).toBe(before.history);
        });
      }

      // From Overview, with all the charts of the cards, over the detail of GPU 2, which its newest
      // run still holds.
      const openRunOfCard = async (page: Page) => {
        await pick(page, "Figure", "All four");
        await expect(surface(page).locator(".host-monitor-gpu-panels canvas")).toHaveCount(4);
        await cardsNow(page).nth(2).click();
        await expect(detailTitle(page)).toHaveText("GPU 2");
        await detail(page).getByRole("table", { name: "Recent runs", exact: true }).getByRole("button").first().click();
        await expectDetail(page, "Overview", RUN_TITLE, { monitor: "run", run: refFor("c:second"), from: "overview", figure: "all" });
      };

      test("a run's charts over its own time have their lines, and a pointer on one of them moves no chart behind", async ({ page }) => {
        lasting();
        tellsSpans = true;
        await open(page);
        await openMonitor(page);
        await openRunOfCard(page);
        // Nothing under the pointer, where a chart can stand by now.
        await page.mouse.move(0, 0);
        const charts = detailCharts(page);
        await expect(charts.getByRole("heading", { level: 5 })).toHaveText(["GPU busy", "GPU memory", "Power", "Temperature"]);
        await expect.poll(() => lined(charts)).toBe(4);
        await expect(section(page, "Over its time")).not.toContainText(LAST_SENTENCE);
        expect(askedSpans.map(({ keys }) => keys.join()).sort()).toEqual(["gpu.2.mem", "gpu.2.power", "gpu.2.temp", "gpu.2.util"]);
        // As wide as their place.
        const narrow = () =>
          charts.locator(".host-monitor-chart").evaluateAll((els) =>
            els.filter((el) => Math.abs((el.querySelector("canvas")?.getBoundingClientRect().width ?? 0) - el.getBoundingClientRect().width) > 2).length,
          );
        await expect.poll(narrow).toBe(0);

        const behind = () =>
          surface(page).locator(".host-monitor-gpu-panels .host-monitor-panel .u-cursor-x").evaluateAll((els) => els.map((el) => el.getAttribute("style")));
        const before = await behind();
        expect(before.length).toBe(4);
        const times = charts.locator(".host-monitor-detail-chart-time");
        await expect(times).toHaveText(["", "", "", ""]);
        await charts.first().locator(".u-over").hover();
        // One cursor for the four of them.
        const MOMENT = /\d\d:\d\d to \d\d:\d\d$/;
        await expect(times).toHaveText([MOMENT, MOMENT, MOMENT, MOMENT]);
        expect(await behind()).toEqual(before);
        await expect(surface(page).locator(".host-monitor-view")).toHaveAttribute("data-cursor", "false");
      });

      test("a card's detail has its figures since its last release", async ({ page }) => {
        lasting();
        tellsSpans = true;
        // Nobody holds GPU 3 now: its run has ended.
        holders!.list.pop();
        await open(page, "?monitor=card&card=3&from=overview");
        await expectDetail(page, "Overview", "GPU 3", { monitor: "card", card: "3", from: "overview" });
        await expect(sections(page)).toHaveText([
          "Processes on this card now", "After the last release", "Since its last release", "Margins", "Recent runs",
        ]);
        const since = section(page, "Since its last release");
        const fact = (id: string) => since.locator(`[data-fact="${id}"] .host-monitor-detail-text`);
        await expect(fact("busy")).toHaveText("average 68%, peak 78%");
        await expect(fact("mem")).toHaveText("average 34 GiB, peak 39 GiB");
        await expect(fact("power")).toHaveText("average 510 W, peak 585 W");
        await expect(fact("temp")).toHaveText("average 68 °C, peak 78 °C");
        await expect(detailCharts(page)).toHaveCount(4);
        await expect.poll(() => lined(detailCharts(page))).toBe(4);
        // One request for all of them, and not another one with every summary.
        await summariesLater(3);
        expect(askedSpans.map(({ keys }) => [...keys].sort())).toEqual([["gpu.3.mem", "gpu.3.power", "gpu.3.temp", "gpu.3.util"]]);
      });

      test("a reload at the address of an ended run draws its charts again", async ({ page }) => {
        lasting();
        tellsSpans = true;
        const ref = refFor("c:first");
        const address = { monitor: "run", run: ref, from: "runs" };
        await open(page, `?monitor=run&run=${ref}&from=runs`);
        await expectDetail(page, "Runs", RUN_TITLE, address);
        await expect.poll(() => lined(detailCharts(page))).toBe(4);
        // It ended: each chart was asked for once.
        await summariesLater(3);
        expect(askedSpans.length).toBe(4);

        await reload(page);
        await expectDetail(page, "Runs", RUN_TITLE, address);
        await expect.poll(() => lined(detailCharts(page))).toBe(4);
        expect(askedSpans.length).toBe(8);
      });

      test("leaving a detail leaves none of its charts in the page", async ({ page }) => {
        lasting();
        tellsSpans = true;
        await open(page);
        await openMonitor(page);
        await openRunOfCard(page);
        const left = surface(page).locator(".host-monitor-detail :is(.host-monitor-detail-chart, .uplot, canvas)");
        await expect(detailCharts(page).locator("canvas")).toHaveCount(4);
        // To the detail before, of a card that is held: it has no charts.
        await detailBack(page).click();
        await expect(detailTitle(page)).toHaveText("GPU 2");
        await expect(left).toHaveCount(0);
        await page.goForward();
        await expect(detailTitle(page)).toHaveText(RUN_TITLE);
        await expect(detailCharts(page).locator("canvas")).toHaveCount(4);
        // And out of the details: the tab has its own charts and no others.
        await tab(page, "Server").click();
        await expectTab(page, "Server");
        await expect(left).toHaveCount(0);
        await showTab(page, "Overview");
        await expect(surface(page).locator(".host-monitor-gpu-panels canvas")).toHaveCount(4);
      });

      test.describe("beside the tab's content in a wide window", () => {
        test.beforeEach(async ({ page }) => {
          await resizeWindow(page, 1920, 900);
        });

        const [WIDE_PX, NARROW_PX] = [1450, 1000];
        const widen = (page: Page, width: number) =>
          surfaceWindow(page).evaluate((el, px) => {
            Object.assign((el as HTMLElement).style, { left: "20px", top: "60px", width: `${px}px`, height: "750px" });
          }, width);
        const openWide = async (page: Page, width = WIDE_PX) => {
          lasting();
          withOwnRuns();
          await open(page);
          await openMonitor(page);
          await widen(page, width);
          await expect(headsNow(page).first()).toHaveAccessibleName(/ Opens this run\.$/);
        };
        const expectBeside = async (page: Page, under: Tab, title: string, address: Record<string, string>) => {
          await expect(detailTitle(page)).toHaveText(title);
          await expect(tab(page, under)).toHaveAttribute("aria-selected", "true");
          await expect(tabPanel(page, under)).toBeVisible();
          await expect(surface(page).locator(".host-monitor-controls")).toBeVisible();
          await expect.poll(() => addressOf(page)).toEqual(address);
        };
        const ofCard = (index: number, under = "overview") => ({ monitor: "card", card: String(index), from: under });
        // Where the parts stand in the view, and how far each of them is scrolled.
        const layout = (page: Page) =>
          surface(page).evaluate((el) => {
            const at = (selector: string) => el.querySelector(selector)!;
            const box = (selector: string) => {
              const { left, right, top, bottom } = at(selector).getBoundingClientRect();
              return { left, right, top, bottom };
            };
            const [view, own] = [at(".host-monitor-view"), at(".host-monitor-detail")];
            return {
              view: box(".host-monitor-view"),
              bar: box(".host-monitor-bar"),
              content: box(".host-monitor-tabpanel:not([hidden])"),
              detail: box(".host-monitor-detail"),
              sideways: [view, own].map((each) => each.scrollWidth - each.clientWidth),
              scrolled: [view, own].map(({ scrollTop }) => scrollTop),
            };
          });

        // About the narrowest one that has room for both (the window's own border is not the
        // Monitor's), and a usual one.
        for (const width of [1110, WIDE_PX]) {
          test(`side by side without an overlap in a window of ${width} pixels, and each scrolls by itself`, async ({ page }) => {
            tellsSpans = true;
            await openWide(page, width);
            await headsNow(page).first().click();
            await expectBeside(page, "Overview", RUN_TITLE, { monitor: "run", run: refFor("c:whole"), from: "overview" });
            await expect(detailTitle(page)).toBeFocused();
            await expect(detailCharts(page).locator("canvas").first()).toBeVisible();
            const before = await layout(page);
            expect(before.content.right).toBeLessThanOrEqual(before.detail.left);
            expect(before.detail.right).toBeLessThanOrEqual(before.view.right + 1);
            expect(before.detail.right - before.detail.left).toBeCloseTo(440, 0);
            expect(Math.abs(before.detail.top - before.bar.bottom)).toBeLessThanOrEqual(1);
            expect(before.detail.bottom).toBeLessThanOrEqual(before.view.bottom + 1);
            expect(Math.max(...before.sideways)).toBeLessThan(2);
            // Every chart is as wide as the place that it has now.
            const charts = surface(page).locator(":is(.host-monitor-tabpanel:not([hidden]) .host-monitor-panel:not([hidden]), .host-monitor-detail) .host-monitor-chart");
            await expect.poll(() =>
              charts.evaluateAll((els) =>
                els.filter((el) => Math.abs((el.querySelector("canvas")?.getBoundingClientRect().width ?? 0) - el.getBoundingClientRect().width) > 2).length,
              ),
            ).toBe(0);

            await scrollToEnd(page);
            const down = await layout(page);
            expect(down.scrolled[0]).toBeGreaterThan(40);
            expect([down.scrolled[1], Math.round(down.detail.top), Math.round(down.bar.top)]).toEqual([0, Math.round(before.detail.top), Math.round(before.bar.top)]);
            await detail(page).evaluate((el) => {
              el.scrollTop = el.scrollHeight;
            });
            const both = await layout(page);
            expect(both.scrolled[1]).toBeGreaterThan(40);
            expect([both.scrolled[0], Math.round(both.detail.top)]).toEqual([down.scrolled[0], Math.round(before.detail.top)]);
          });
        }

        test("the tab goes on beside a detail: its requests, its cursor and its range", async ({ page }) => {
          tellsSpans = true;
          await openWide(page);
          await cardsNow(page).nth(2).click();
          await expectBeside(page, "Overview", "GPU 2", ofCard(2));
          await detail(page).getByRole("table", { name: "Recent runs", exact: true }).getByRole("button").first().click();
          await expect(detailTitle(page)).toHaveText(RUN_TITLE);
          await expect(detailCharts(page).locator("canvas")).toHaveCount(4);
          const before = asked.length;
          await expect.poll(() => asked.length).toBeGreaterThan(before + 2);

          // The tab's cursor goes over its own charts and over none of the detail's.
          const times = detailCharts(page).locator(".host-monitor-detail-chart-time");
          await panel(page, "gpus.power").locator(".u-over").hover();
          await expect(surface(page).locator(".host-monitor-view")).toHaveAttribute("data-cursor", "true");
          await expect(times).toHaveText(["", "", "", ""]);
          await page.mouse.move(0, 0);
          await chooseRange(page, "1 h");
          await expect.poll(() => asked.at(-1)?.rangeS).toBe(3600);
          await expectBeside(page, "Overview", RUN_TITLE, { monitor: "run", run: refFor("c:second"), from: "overview", range: "3600" });
          // One step back keeps the range that was chosen beside it.
          await detailBack(page).click();
          await expectBeside(page, "Overview", "GPU 2", { ...ofCard(2), range: "3600" });
        });

        test("another card pressed in the tab is shown in the same place, and the browser's Back closes it at once", async ({ page }) => {
          await openWide(page);
          const [first, second] = [cardsNow(page).nth(1), cardsNow(page).nth(2)];
          await first.click();
          await expectBeside(page, "Overview", "GPU 1", ofCard(1));
          await expect(first).toHaveAttribute("aria-current", "true");
          await second.click();
          await expectBeside(page, "Overview", "GPU 2", ofCard(2));
          await expect(detailTitle(page)).toBeFocused();
          await expect(first).toHaveAttribute("aria-current", "false");
          await expect(second).toHaveAttribute("aria-current", "true");
          expect(await second.evaluate((el) => getComputedStyle(el).boxShadow)).toContain("inset");
          await expect(detailBack(page)).toBeHidden();
          await page.goBack();
          await expect(detail(page)).toBeHidden();
          await expect(second).toBeFocused();
          await expect.poll(() => addressOf(page)).toEqual({ monitor: "overview" });
        });

        test("Close and Escape close it and give the keyboard back to the row, and Escape an enlarged chart first", async ({ page }) => {
          await openWide(page);
          const row = cardsNow(page).nth(2);
          for (const leave of [() => detailClose(page).click(), () => page.keyboard.press("Escape")]) {
            await row.press("Enter");
            await expectBeside(page, "Overview", "GPU 2", ofCard(2));
            await expect(detailTitle(page)).toBeFocused();
            await leave();
            await expect(detail(page)).toBeHidden();
            await expect(row).toBeFocused();
            await expect.poll(() => addressOf(page)).toEqual({ monitor: "overview" });
          }
          await row.click();
          await expectBeside(page, "Overview", "GPU 2", ofCard(2));
          await panel(page, "gpus.power").getByRole("button", { name: "Enlarge Power", exact: true }).click();
          await expect(row).toBeHidden();
          await expect(detailTitle(page)).toBeVisible();
          await page.keyboard.press("Escape");
          await expect(row).toBeVisible();
          await expect(detailTitle(page)).toHaveText("GPU 2");
          await page.keyboard.press("Escape");
          await expect(detail(page)).toBeHidden();
          await expect(surfaceWindow(page)).toBeVisible();
        });

        test("it stays open on every tab, and the tab stays when it is closed there", async ({ page }) => {
          await openWide(page);
          await cardsNow(page).nth(2).click();
          await showTab(page, "Runs");
          await expectBeside(page, "Runs", "GPU 2", ofCard(2, "runs"));
          await detailClose(page).click();
          await expect(detail(page)).toBeHidden();
          await expectTab(page, "Runs");
          await expect.poll(() => addressOf(page)).toEqual({ monitor: "runs" });
          await showTab(page, "Overview");
          await cardsNow(page).nth(2).click();
          await expectBeside(page, "Overview", "GPU 2", ofCard(2));
          await showTab(page, "Server");
          await expectBeside(page, "Server", "GPU 2", ofCard(2, "server"));
        });

        test("the window made narrower and wider again: the detail stays, and the tab under it stops and goes on asking", async ({ page }) => {
          await openWide(page);
          await cardsNow(page).nth(2).click();
          await expectBeside(page, "Overview", "GPU 2", ofCard(2));
          await widen(page, NARROW_PX);
          await expect(tabPanel(page, "Overview")).toHaveJSProperty("hidden", true);
          await expect(detailTitle(page)).toHaveText("GPU 2");
          await expect(detailBack(page)).toBeVisible();
          await expect(detailClose(page)).toBeHidden();
          await page.waitForTimeout(INTERVAL_MS);
          const before = asked.length;
          await summariesLater(4);
          expect(asked.length).toBe(before);
          await widen(page, WIDE_PX);
          await expectBeside(page, "Overview", "GPU 2", ofCard(2));
          await expect.poll(() => asked.length).toBeGreaterThan(before + 1);
          await expect(panel(page, "gpus.power").locator("canvas")).toBeVisible();
        });
      });

      test.describe("what the Monitor reads", () => {
        const COLUMNS = ["What", "How often", "State", "Last", "Times", "Failed", "Time taken"];
        const tableOf = (page: Page, name: string) => detail(page).getByRole("table", { name, exact: true });
        const cell = (page: Page, table: string, row: number, part: string) =>
          tableOf(page, table).locator(".host-monitor-detail-row").nth(row).locator(`[data-part="${part}"]`);

        test("from the line on top by the mouse and by the keyboard: its lines, its tables, and Back to the button", async ({ page }) => {
          lasting();
          tellsReads = true;
          await open(page);
          await openMonitor(page);
          await showTab(page, "Server");
          const way = menuButton(page, "More");
          const item = inMore(page, "Data sources");
          for (const press of [(el: Locator) => el.click(), (el: Locator) => el.press("Enter")]) {
            await press(way);
            await expect(item).toBeFocused();
            await press(item);
            await expectDetail(page, "Server", READS_TITLE, { monitor: "reads", from: "server" });
            await detailBack(page).click();
            await expectTab(page, "Server");
            await expect(way).toBeFocused();
          }

          await pressInMore(page, "Data sources");
          await expect(detail(page).locator(".host-monitor-detail-line")).toHaveText([
            "Reading. Nothing is paused.",
            /^Counted since the Monitor started, \d+ \w+ \d\d:\d\d\. Open pages do not change the Monitor's own counts; those of the other parts of DeckTerm follow the pages that are open\.$/,
          ]);
          await expect(sections(page)).toHaveText(READS_SECTIONS);
          await expect(detail(page).locator('[data-fact="process"] .host-monitor-detail-text')).toHaveText("4711");
          for (const [name, count] of [["Asks the cards' driver", 2], ["Asks the engines", 1], ["Reads files of the server", 8], ["Other parts of DeckTerm", 6]] as const) {
            await expect(tableOf(page, name).getByRole("columnheader")).toHaveText(COLUMNS);
            await expect(tableOf(page, name).locator(".host-monitor-detail-row")).toHaveCount(count);
          }
          await expect(cell(page, "Asks the cards' driver", 0, "often")).toHaveText("every 5 s, by one program that keeps running · no limit");
          await expect(cell(page, "Asks the cards' driver", 0, "took")).toHaveText("not known");
          await expect(cell(page, "Reads files of the server", 2, "what")).toHaveText("Processor time, memory and load");
          await expect(cell(page, "Reads files of the server", 2, "state")).toHaveText("Reading");
          await expect(cell(page, "Reads files of the server", 2, "times")).toHaveText("1,200 · 12 a minute");
          await expect(cell(page, "Reads files of the server", 2, "took")).toHaveText("63 s, the longest 0.24 s");
          await expect(section(page, "Pauses")).toContainText(/On this page: .* to .*\d\d:\d\d:\d\d/);
          await expect(section(page, "Not counted here")).toContainText("Not counted, and stopped by no pause: what a person starts by a click");

          // Every cell under its header, and beside the one before it.
          const [heads, first] = await tableOf(page, "Reads files of the server").evaluate((el) =>
            [".host-monitor-detail-column", ".host-monitor-detail-row:first-child > *"].map((selector) =>
              [...el.querySelectorAll(selector)].map((each) => each.getBoundingClientRect()).map(({ left, right }) => ({ left, right })),
            ),
          );
          expect([heads.length, first.length]).toEqual([COLUMNS.length, COLUMNS.length]);
          for (const [place, { left }] of first.entries()) {
            expect(Math.abs(left - heads[place].left)).toBeLessThan(1);
            if (place > 0) expect(left).toBeGreaterThan(first[place - 1].right);
          }
        });

        test("the other parts of DeckTerm have a table of their own, with the line about the alerts, and the switch stops none of them", async ({ page }) => {
          const OTHERS = "Other parts of DeckTerm";
          lasting();
          tellsReads = true;
          pause();
          paused = { ...notPaused(), switchSinceMs: Date.now(), cardsStopped: true };
          await open(page, "?monitor=reads&from=server");
          await expectDetail(page, "Server", READS_TITLE, { monitor: "reads", from: "server" });
          await expect(section(page, OTHERS).locator(".host-monitor-detail-note")).toHaveText([
            "Read by DeckTerm outside the Monitor. The switch on this page stops none of these. A pause by the host holds back the toolbar's figures, the list of all processes for the lists of a page, the look for operator sessions, and git for the list of terminals.",
            "Alerts for operator sessions are on: a timer of 20 seconds makes DeckTerm look for operator sessions, also while no page is open, unless a look is under way or a fresh one can answer; a look that finds one reads the list of all processes.",
          ]);
          await expect(tableOf(page, OTHERS).locator('.host-monitor-detail-row [data-part="what"]')).toHaveText([
            "Processor, memory and disk figures for the toolbar",
            "The list of all processes, by which DeckTerm tells which agent runs in a terminal",
            /^DeckTerm's check of itself: /,
            "Questions to DeckTerm's own terminal server, a short program each",
            "The look for operator sessions",
            "git for the folders in the list of terminals",
          ]);
          await expect(cell(page, OTHERS, 0, "often")).toHaveText("every 10 s for each page that is in view · no limit");
          await expect(cell(page, OTHERS, 2, "often")).toHaveText("every 60 s; a request for its health starts one more only when none is under way and none of the last 5 s can answer · at most 2 s per check");
          await expect(cell(page, "Asks the cards' driver", 0, "state")).toHaveText("Paused on this page");
          await expect(tableOf(page, OTHERS).locator('.host-monitor-detail-row [data-part="state"]')).toHaveText(Array(6).fill("Reading"));
          // The line above the rows and the one below them.
          const [above, table, below] = await Promise.all(
            [section(page, OTHERS).locator(".host-monitor-detail-note").first(), tableOf(page, OTHERS), section(page, OTHERS).locator(".host-monitor-detail-note").last()].map(
              (el) => el.evaluate((each) => each.getBoundingClientRect().top),
            ),
          );
          expect([above < table, table < below]).toEqual([true, true]);
        });

        test("an older server, which does not count the other parts of DeckTerm: three tables, and what is read beside them in words", async ({ page }) => {
          lasting();
          tellsReads = true;
          countsOthers = false;
          await open(page, "?monitor=reads&from=server");
          await expectDetail(page, "Server", READS_TITLE, { monitor: "reads", from: "server" });
          await expect(sections(page)).toHaveText(READS_SECTIONS.filter((name) => name !== "Other parts of DeckTerm"));
          await expect(detail(page).getByRole("table")).toHaveCount(3);
          await expect(detail(page).locator(".host-monitor-detail-line").last()).toHaveText(/ Open pages do not change these counts\.$/);
          await expect(section(page, "Not counted here").locator(".host-monitor-detail-note")).toHaveCount(5);
          await expect(section(page, "Not counted here")).toContainText("Other parts of DeckTerm read the server too");
        });

        test("a run's detail with an older server: the Monitor's sentence and facts alone", async ({ page }) => {
          lasting();
          tellsReads = true;
          countsOthers = false;
          const ref = refFor("c:first");
          await open(page, `?monitor=run&run=${ref}&from=runs`);
          const meanwhile = section(page, "What the Monitor read meanwhile");
          await expect(meanwhile.locator(".host-monitor-detail-note")).toHaveText([/^Between .*, the Monitor read: .* None failed\. It was not paused\.$/]);
          await expect(meanwhile.locator(".host-monitor-detail-fact")).toHaveCount(12);
        });

        test("a reload on its address opens it again, and Escape leads to the tab under it", async ({ page }) => {
          lasting();
          tellsReads = true;
          const address = { example: "1", monitor: "reads", from: "server" };
          await open(page, "?example=1&monitor=reads&from=server");
          await expectDetail(page, "Server", READS_TITLE, address);
          await expect(detail(page).getByRole("table")).toHaveCount(4);
          // Not with every summary, of which there are two a second here.
          expect(askedReads).toBe(1);
          await summariesLater(3);
          expect(askedReads).toBe(1);

          await reload(page);
          await expectDetail(page, "Server", READS_TITLE, address);
          await expect(detail(page).getByRole("table")).toHaveCount(4);
          expect(askedReads).toBe(2);
          await page.keyboard.press("Escape");
          await expectTab(page, "Server");
          await expect(tab(page, "Server")).toBeFocused();
          await expect.poll(() => addressOf(page)).toEqual({ example: "1", monitor: "server" });
        });

        test("a server that does not tell it: no button, its address says so, and nothing is asked for", async ({ page }) => {
          lasting();
          await open(page, "?monitor=reads&from=overview");
          await expectDetail(page, "Overview", READS_TITLE, { monitor: "reads", from: "overview" });
          await expect(detail(page).locator(".host-monitor-detail-message")).toHaveText("This server does not tell what the Monitor reads.");
          await menuButton(page, "More").click();
          await expect(inMore(page, "Pause GPU sampling")).toBeVisible();
          await expect(inMore(page, "Data sources")).toHaveCount(0);
          await summariesLater(3);
          expect([askedReads, askedWindows]).toEqual([0, []]);
        });

        test("a run's detail says what was read meanwhile, and leads to what is read now and back", async ({ page }) => {
          lasting();
          tellsReads = true;
          const ref = refFor("c:first");
          await open(page, `?monitor=run&run=${ref}&from=runs`);
          await expectDetail(page, "Runs", RUN_TITLE, { monitor: "run", run: ref, from: "runs" });
          await expect(sections(page)).toHaveText([
            "Result", "Valid or not, and why", "What was varied", "Against the reference", "Its cards", "Over its time", "What the Monitor read meanwhile",
          ]);
          const meanwhile = section(page, "What the Monitor read meanwhile");
          const sentence = meanwhile.locator(".host-monitor-detail-note");
          await expect(sentence).toHaveText([/^Between .*, the [34] whole minutes of this run, the Monitor read: the cards \d+ times, .* None failed\. Other parts of DeckTerm meanwhile: the toolbar's figures \d+ times, .* None of these failed\. The Monitor was not paused\.$/]);
          await expect(meanwhile.locator(".host-monitor-detail-fact")).toHaveCount(18);
          // It ended: asked for once, for its own time.
          await summariesLater(3);
          expect(askedWindows.map(({ fromS, toS }) => toS - fromS)).toEqual([270]);

          const way = meanwhile.getByRole("button", { name: "Data sources now", exact: true });
          for (const press of [() => way.click(), () => way.press("Enter")]) {
            await press();
            await expectDetail(page, "Runs", READS_TITLE, { monitor: "reads", from: "runs" });
            await detailBack(page).click();
            await expect(detailTitle(page)).toHaveText(RUN_TITLE);
            await expect(way).toBeFocused();
          }
        });

        test("from the question of the switch, which stays open meanwhile", async ({ page }) => {
          lasting();
          tellsReads = true;
          await open(page);
          await openMonitor(page);
          await pressInMore(page, "Pause GPU sampling");
          const question = surface(page).getByRole("group", { name: "Pause GPU sampling?", exact: true });
          const way = question.getByRole("button", { name: "Data sources", exact: true });
          await way.click();
          await expectDetail(page, "Overview", READS_TITLE, { monitor: "reads", from: "overview" });
          await expect(question).toBeVisible();
          await detailBack(page).click();
          await expectTab(page, "Overview");
          await expect(way).toBeFocused();
          expect(quiet).toEqual([]);
        });

        test("a pause by the host: the line says so without a way to resume or to pause, which comes back when the pause is over", async ({ page }) => {
          lasting();
          tellsReads = true;
          hold();
          await open(page);
          await openMonitor(page);
          const state = nowLine(page).locator(".host-monitor-state-text");
          await expect(state).toHaveText(/^Paused by the host since (\d+ \w+ )?\d\d:\d\d$/);
          // On the line, and in the menu that is there for what is read.
          const theSwitch = nowLine(page).getByRole("button", { name: /GPU sampling$/ }).or(inMore(page, "Pause GPU sampling"));
          await expect(theSwitch).toHaveCount(0);
          await menuButton(page, "More").click();
          await expect(inMore(page, "Data sources")).toBeVisible();
          await expect(theSwitch).toHaveCount(0);
          await inMore(page, "Data sources").click();
          await expectDetail(page, "Overview", READS_TITLE, { monitor: "reads", from: "overview" });
          // What is held back beside the cards, and what still runs, stand behind the first line.
          await expect(detail(page).locator(".host-monitor-detail-line")).toHaveText([
            /^Paused by the host since .*\d\d:\d\d:\d\d: nothing reads the cards\.$/,
            "Not read either while the host pauses: processor time, memory and load; what goes to the disks and over the network; how full the filesystems are; who uses the server; temperatures, software arrays, memory errors and pressure. And, of the other parts of DeckTerm: the toolbar's figures, the list of all processes for the lists of a page, the look for operator sessions, and git for the list of terminals.",
            "Still read by the Monitor: only whether the pause file is there. Still read by the other parts of DeckTerm: the list of all processes when an agent says that it is done and when a session is taken up again, DeckTerm's check of itself, and questions to its own terminal server.",
            /^Counted since the Monitor started, /,
          ]);
          const BY_HOST = "Paused by the host";
          const statesOf = (name: string) => tableOf(page, name).locator('.host-monitor-detail-row [data-part="state"]');
          await expect(statesOf("Asks the cards' driver")).toHaveText([BY_HOST, BY_HOST]);
          await expect(statesOf("Asks the engines")).toHaveText([BY_HOST]);
          // The groups and the server's own files too; only the look for the pause file goes on.
          await expect(statesOf("Reads files of the server")).toHaveText([...Array(7).fill(BY_HOST), "Reading"]);
          await expect(statesOf("Other parts of DeckTerm")).toHaveText([
            BY_HOST,
            "Paused by the host for the lists of a page; still read when an agent says that it is done and when a session is taken up again",
            "Reading",
            "Reading",
            BY_HOST,
            BY_HOST,
          ]);
          await expect(section(page, "Other parts of DeckTerm").locator(".host-monitor-detail-note")).toHaveText([
            "Read by DeckTerm outside the Monitor. Some of these are held back now; the state of each says so.",
            "Alerts for operator sessions are on, but nobody looks for operator sessions while the host pauses. One that begins to wait for an answer meanwhile is announced after the pause.",
          ]);

          paused = { ...paused, file: "unknown" };
          await expect(state).toHaveText("Paused: the pause file could not be checked");
          await expect(theSwitch).toHaveCount(0);
          // After a start of the server, before anybody has looked.
          paused = { ...paused, fileSinceMs: null };
          await expect(state).toHaveText("Looking for the pause file");
          await expect(theSwitch).toHaveCount(0);
          paused = notPaused();
          cards = {};
          await menuButton(page, "More").click();
          await expect(theSwitch).toHaveText("Pause GPU sampling");
          expect(quiet).toEqual([]);
        });
      });

      test("a server that sends no reference: a run leads where it led before, and only a card has a detail", async ({ page }) => {
        tellsRefs = false;
        lasting();
        withOwnRuns();
        await open(page);
        await openMonitor(page);
        const going = headsNow(page);
        await expect(going).toHaveCount(3);
        // Selected as by a press on its stretch.
        const selected = surface(page).locator(".host-monitor-run-segment:focus");
        for (const [place, title] of [/ on GPU 0 and GPU 1\. /, / on GPU 2\. /].entries()) {
          await showTab(page, "Overview");
          await expect(going.nth(place)).toHaveAccessibleName(/ Opens this run under Runs\.$/);
          await going.nth(place).click();
          // Nothing under the pointer: it goes before what was selected.
          await page.mouse.move(0, 0);
          await expectTab(page, "Runs");
          await expect(selected).toHaveCount(1);
          await expect(selected).toHaveAttribute("title", title);
          await expect(selected).toHaveAttribute("data-lit", "true");
        }

        // A segment shows its row, which is a stop of the Tab key itself and has no button.
        await surface(page).getByRole("button", { name: / on GPU 3\. From / }).click();
        await page.mouse.move(0, 0);
        await expect(earlierRuns(page)).toHaveCount(2);
        await expect(earlierRuns(page).nth(1)).toHaveAttribute("data-lit", "true");
        await expect(earlierRuns(page).nth(1)).toHaveAttribute("tabindex", "0");
        await expect(earlierRuns(page).getByRole("button")).toHaveCount(0);
        await expect(surface(page).locator(".host-monitor-run-details")).toBeHidden();
        expect(addressOf(page)).toEqual({ monitor: "runs" });

        await showTab(page, "Server");
        const holder = surface(page).locator(".host-monitor-holder").first();
        await expect(holder.locator('[data-part="who"]')).toHaveText("vLLM");
        await expect(holder.locator('[data-part="who"]').getByRole("button")).toHaveCount(0);
        await holder.locator('[data-part="cards"]').getByRole("button", { name: /GPU 1/ }).click();
        await expectDetail(page, "Server", "GPU 1", { monitor: "card", card: "1", from: "server" });
        const recent = detail(page).getByRole("table", { name: "Recent runs", exact: true });
        await expect(recent.locator(".host-monitor-detail-row")).toHaveCount(1);
        await expect(recent.getByRole("button")).toHaveCount(0);
        expect(askedRun).toEqual([]);
      });

      test("a server that sends no reference: the last run on Overview leads to its row on Runs", async ({ page }) => {
        tellsRefs = false;
        runs = (rangeS) => {
          const answer = exampleRuns(rangeS);
          return { ...answer, runs: answer.runs.slice(1, 3) };
        };
        holders = { atMs: Date.now(), list: [] };
        await open(page);
        await openMonitor(page);
        const last = overview(page, "now").getByRole("button").filter({ hasText: /Last run ended .*\d\d:\d\d/ });
        await expect(last).toHaveAccessibleName(/ Opens this run under Runs\.$/);
        await last.click();
        // Nothing under the pointer: it goes before what was selected.
        await page.mouse.move(0, 0);
        await expectTab(page, "Runs");
        await expect(earlierRuns(page)).toHaveCount(2);
        await expect(earlierRuns(page).first()).toBeInViewport();
        await expect(earlierRuns(page).first()).toHaveAttribute("data-lit", "true");
      });
    });

    test.describe("the filters", () => {
      const chips = (page: Page) => surface(page).getByRole("group", { name: "Filters", exact: true });
      const choose = async (page: Page, name: string) => {
        await menuButton(page, "Filter").click();
        await surface(page).getByRole("menuitemcheckbox", { name, exact: true }).click();
      };

      test("a model from the menu: a chip, the runs of others as outlines, the address, and the way out by the keyboard", async ({ page }) => {
        lasting();
        await open(page);
        await openMonitor(page);
        await expect(chips(page)).toBeHidden();
        const lanes = surface(page).locator(".host-monitor-overview-lanes");
        await expect(lanes.locator(".host-monitor-run-segment").first()).toHaveAttribute("data-faint", "false");
        // One that is on a card now and has no run in the record.
        await choose(page, "example-model-q4.gguf");
        await expect(chips(page)).toContainText("Model: example-model-q4.gguf");
        await expect(lanes).toContainText("Nothing matches the filter");
        await expect(lanes.locator('.host-monitor-run-segment[data-faint="false"]')).toHaveCount(0);
        await expect(lanes.locator('.host-monitor-run-segment[data-faint="true"]').first()).toBeVisible();
        await expect.poll(() => addressOf(page)).toEqual({ monitor: "overview", model: "llama.cpp · example-model-q4.gguf" });
        // The cards of now stay, and so do the charts of the cards, which say why.
        await expect(cardsNow(page)).toHaveCount(4);
        await expect(surface(page).locator(".host-monitor-overtime-note")).toContainText("cannot be told apart by model");
        await choose(page, "GPU 1");
        await expect.poll(() => addressOf(page)).toEqual({ monitor: "overview", cards: "1", model: "llama.cpp · example-model-q4.gguf" });
        await expect(lanes.locator(".host-monitor-run-track")).toHaveCount(1);
        await chips(page).getByRole("button", { name: /^Remove the filter Model: / }).press("Enter");
        const card = chips(page).getByRole("button", { name: "Remove the filter GPU 1", exact: true });
        await expect(card).toBeFocused();
        await card.press("Enter");
        await expect(chips(page)).toBeHidden();
        await expect(menuButton(page, "Filter")).toBeFocused();
        await expect.poll(() => addressOf(page)).toEqual({ monitor: "overview" });
      });

      test("a drag over a chart chooses its time, Escape gives it up, and a press chooses nothing", async ({ page }) => {
        lasting();
        tellsSpans = true;
        await open(page);
        await openMonitor(page);
        const plot = panel(page, "gpus.power").locator(".u-over");
        await plot.scrollIntoViewIfNeeded();
        const band = surface(page).locator(".host-monitor-chosen-time");
        const drag = async (from: number, to: number) => {
          const { x, y, width, height } = (await plot.boundingBox())!;
          await page.mouse.move(x + width * from, y + height / 2);
          await page.mouse.down();
          await page.mouse.move(x + width * to, y + height / 2, { steps: 6 });
        };
        await drag(0.3, 0.6);
        await expect(band).toBeVisible();
        await page.keyboard.press("Escape");
        await expect(band).toHaveCount(0);
        await page.mouse.up();
        await expect(surface(page)).toBeVisible();
        await plot.click();
        await expect(chips(page)).toBeHidden();
        expect(addressOf(page)).toEqual({ monitor: "overview" });

        await drag(0.3, 0.6);
        await page.mouse.up();
        await expect(band).toHaveCount(0);
        await expect(chips(page)).toContainText(/\d\d:\d\d–(.* )?\d\d:\d\d/);
        await expect.poll(() => askedSpans.length).toBeGreaterThan(0);
        const { keys, fromS, toS } = askedSpans.at(-1)!;
        expect(keys).toContain("gpus.power");
        // A third of a quarter of an hour in whole minutes.
        expect([fromS % 60, toS % 60]).toEqual([0, 0]);
        expect(toS - fromS).toBeGreaterThanOrEqual(240);
        expect(toS - fromS).toBeLessThanOrEqual(420);
        await expect.poll(() => addressOf(page)).toEqual({ monitor: "overview", time: `${fromS}-${toS}` });
        const ranges = surface(page).getByRole("radiogroup", { name: "Time range", exact: true });
        await expect(ranges.getByRole("radio", { checked: true })).toHaveCount(0);
        await ranges.getByRole("radio", { name: "15 min", exact: true }).click();
        await expect(chips(page)).toBeHidden();
        await expect.poll(() => addressOf(page)).toEqual({ monitor: "overview" });
      });
    });
  });

  test.describe("on a phone", () => {
    test.use({
      viewport: { width: 390, height: 844 },
      hasTouch: true,
      isMobile: true,
      deviceScaleFactor: 1,
    });

    // A tab from its left to its right edge in the row, which scrolls sideways.
    const inRow = (page: Page, label: Tab) =>
      tab(page, label).evaluate((el) => {
        const [own, row] = [el.getBoundingClientRect(), el.closest(".host-monitor-tabs")!.getBoundingClientRect()];
        return own.left >= row.left - 1 && own.right <= row.right + 1;
      });

    test("the action opens a full-height sheet, and closing it ends the requests", async ({ page }) => {
      runs = exampleRuns;
      await open(page);
      await openToolsSheet(page);
      await page.locator("#tools-sheet-monitor").tap();
      await expect(surface(page)).toBeVisible();
      await expect(surfaceWindow(page)).toHaveCount(0);
      await expect(cardsNow(page)).toHaveCount(4);
      await expect(surface(page).locator(".host-monitor-panel")).toHaveCount(8);

      const places = await surface(page).evaluate((el) => {
        const box = (selector: string) => {
          const { left, top, width, bottom } = el.querySelector(selector)!.getBoundingClientRect();
          return { left, top, width, bottom };
        };
        const style = getComputedStyle(document.documentElement);
        return {
          shell: box(".setup-panel-shell"),
          view: box(".host-monitor-view"),
          bar: parseFloat(style.getPropertyValue("--mobile-action-bar-height")) || 0,
          pageWidth: document.documentElement.scrollWidth,
        };
      });
      expect(places.shell.left).toBe(0);
      expect(places.shell.width).toBe(390);
      expect(places.shell.top).toBeLessThan(140);
      expect(places.shell.bottom).toBeGreaterThan(844 - places.bar - 24);
      // The view reaches down to the sheet's own edge.
      expect(Math.abs(places.shell.bottom - places.view.bottom)).toBeLessThan(3);
      expect(places.pageWidth).toBe(390);

      // The holders are cards there, inside the width of the screen.
      holders = exampleHolders();
      engines = [exampleFigures()];
      await showTab(page, "Server");
      const held = surface(page).locator(".host-monitor-holder");
      await expect(held).toHaveCount(3);
      await expect(held.nth(0).locator('[data-part="engine"]')).toContainText("6 running · 2 waiting");
      const widths = await held.evaluateAll((els) => els.map((el) => el.getBoundingClientRect().width));
      expect(Math.max(...widths)).toBeLessThanOrEqual(390);

      // So are the earlier runs, and the lanes keep inside it too.
      await showTab(page, "Runs");
      const lanes = tabPanel(page, "Runs").locator(".host-monitor-run-track");
      await expect(lanes).toHaveCount(4);
      await expect(surface(page).locator(".host-monitor-earlier-run").first()).toBeVisible();
      const inner = await tabPanel(page, "Runs")
        .locator(".host-monitor-earlier-run, .host-monitor-run-track")
        .evaluateAll((els) => els.map((el) => el.getBoundingClientRect().right));
      expect(inner.length).toBe(6);
      expect(Math.max(...inner)).toBeLessThanOrEqual(390);

      // A phone has the ranges as a menu. The menus of the charts stay inside the screen.
      await showTab(page, "Overview");
      for (const title of ["More", "Time range", "Filter", "Figure", "Cards"]) {
        await menuButton(page, title).tap();
        const list = surface(page).getByRole("menu", { name: title, exact: true });
        await expect(list).toBeVisible();
        const { x, width } = (await list.boundingBox())!;
        expect(x).toBeGreaterThanOrEqual(0);
        expect(x + width).toBeLessThanOrEqual(390);
        const heights = await list.getByRole("menuitemradio").or(list.getByRole("menuitem")).or(list.getByRole("menuitemcheckbox")).evaluateAll((els) => els.map((el) => el.getBoundingClientRect().height));
        expect(Math.min(...heights)).toBeGreaterThanOrEqual(44);
        await page.keyboard.press("Escape");
        await expect(list).toBeHidden();
      }
      await pick(page, "Time range", "1 h");
      await expect.poll(() => asked.at(-1)?.rangeS).toBe(3600);

      await page.locator("#monitor-panel-close").tap();
      await expect(surface(page)).toBeHidden();
      await expectNoMoreRequests(page);
    });

    test("the sheet reaches the bottom of the screen where no bar stands there, and stops above one that does", async ({ page }) => {
      await open(page);
      const bar = page.locator("#mobile-action-bar");
      const keys = page.locator("#extra-keys");
      const bottom = () =>
        surface(page)
          .locator(".setup-panel-shell")
          .evaluate((el) => el.getBoundingClientRect().bottom);
      await expect(bar).toBeVisible();
      await openToolsSheet(page);
      await page.locator("#tools-sheet-monitor").tap();
      await expect(surface(page)).toBeVisible();
      const barTop = await bar.evaluate((el) => el.getBoundingClientRect().top);
      await expect.poll(async () => Math.abs((await bottom()) - barTop)).toBeLessThanOrEqual(5);

      // Every action unpinned hides the bar; the keys are switched off beside it.
      await bar.evaluate((el) => {
        (el as HTMLElement).hidden = true;
      });
      await keys.evaluate((el) => el.classList.add("hidden"));
      await expect(bar).toBeHidden();
      await expect(keys).toBeHidden();
      await expect.poll(bottom).toBe(844);
      const view = await surface(page)
        .locator(".host-monitor-view")
        .evaluate((el) => el.getBoundingClientRect().bottom);
      expect(Math.abs(844 - view)).toBeLessThan(3);

      // The keys alone keep their place.
      await keys.evaluate((el) => el.classList.remove("hidden"));
      await expect(keys).toBeVisible();
      await expect.poll(bottom).toBeLessThan(844 - 30);
    });

    test("the disks and the network are there too, one below the other inside the screen", async ({ page }) => {
      disks = exampleDisks();
      await open(page);
      await openToolsSheet(page);
      await page.locator("#tools-sheet-monitor").tap();
      await showTab(page, "Server");
      await expect(surface(page).locator(".host-monitor-panel")).toHaveCount(11);
      const boxes = await surface(page)
        .locator(".host-monitor-extra-panels .host-monitor-panel")
        .evaluateAll((els) => els.map((el) => el.getBoundingClientRect()).map(({ top, right, bottom }) => ({ top, right, bottom })));
      expect(boxes.length).toBe(3);
      boxes.forEach(({ top, right }, i) => {
        expect(right).toBeLessThanOrEqual(390);
        if (i > 0) expect(top).toBeGreaterThan(boxes[i - 1].bottom - 1);
      });
    });

    test("the energy: a total first, then bars per hour and per day inside the screen", async ({ page }) => {
      await open(page);
      await openToolsSheet(page);
      await page.locator("#tools-sheet-monitor").tap();
      await showTab(page, "Server");
      const energy = panel(page, "gpus.energy");
      const bars = energy.locator(".host-monitor-energy-bar");
      await expect(energy.locator(".host-monitor-panel-value")).toHaveText(/^Total \d+ Wh$/);
      await expect(bars).toHaveCount(0);
      for (const [range, least, name] of [
        ["24 h", 24, "Energy per hour"],
        ["30 days", 30, "Energy per day"],
      ] as const) {
        await pick(page, "Time range", range);
        await expect(energy.getByRole("group", { name })).toBeVisible();
        expect(await bars.count()).toBeGreaterThanOrEqual(least);
        // The labels too, which are longer than their bars are wide.
        const edges = await energy.locator(".host-monitor-energy-bar, .host-monitor-energy-label, .host-monitor-legend-entry").evaluateAll((els) =>
          els.map((el) => {
            const words = document.createRange();
            words.selectNodeContents(el);
            const boxes = [el.getBoundingClientRect(), words.getBoundingClientRect()].filter(({ width }) => width > 0);
            return { left: Math.min(...boxes.map(({ left }) => left)), right: Math.max(...boxes.map(({ right }) => right)) };
          }),
        );
        expect(Math.min(...edges.map(({ left }) => left))).toBeGreaterThanOrEqual(0);
        expect(Math.max(...edges.map(({ right }) => right))).toBeLessThanOrEqual(390);
      }
      // A finger has no tooltip: the bar is told below the row.
      await bars.nth(3).tap();
      await expect(energy.locator(".host-monitor-energy-note")).toHaveText((await bars.nth(3).getAttribute("aria-label"))!);
    });

    test("what needs a look and what happened keep inside the screen", async ({ page }) => {
      watch = { atMs: Date.now(), concerns: [exampleConcern()] };
      events = exampleEvents;
      disks = exampleDisks();
      await open(page);
      await openToolsSheet(page);
      await page.locator("#tools-sheet-monitor").tap();
      await openEvents(page);
      await expect(surface(page).locator(".host-monitor-look-item")).toHaveCount(1);
      await expect(surface(page).getByRole("table", { name: "Event history" })).toBeVisible();
      const parts = surface(page).locator(".host-monitor-look-item, .host-monitor-event > *");
      await expect(parts).toHaveCount(13);
      const right = await parts.evaluateAll((els) => els.map((el) => el.getBoundingClientRect().right));
      expect(Math.max(...right)).toBeLessThanOrEqual(390);

      // The line on top stays there, at most a third of the sheet high, however many there are.
      const first = await topNow(page);
      watch = { atMs: Date.now(), concerns: things(16) };
      await expect(surface(page).locator(".host-monitor-look-item")).toHaveCount(16);
      await scrollToEnd(page);
      const { line, height, scrolled, sideways } = await topNow(page);
      expect(scrolled).toBeGreaterThan(0);
      expect(Math.abs(line.top - first.line.top)).toBeLessThanOrEqual(1);
      expect(await inSight(page, ".host-monitor-line-look")).toBe(true);
      expect(line.bottom - line.top).toBeLessThanOrEqual(height / 3 + 1);
      expect(sideways).toBeLessThan(2);
      // The sentences are stops of the keyboard, which stays in the sheet when they go.
      const sentences = surface(page).locator(".host-monitor-look").getByRole("button");
      await expect(sentences).toHaveCount(16);
      await sentences.last().focus();
      watch = { atMs: Date.now(), concerns: [] };
      await expect(surface(page).locator(".host-monitor-look-text")).toHaveText("No alerts");
      await expect(detailTitle(page)).toBeFocused();
      await scrollToEnd(page);
      expect(await inSight(page, ".host-monitor-line-look")).toBe(true);
    });

    test("runs compared: a card per configuration and per run, inside the screen", async ({ page }) => {
      runs = exampleTrials();
      await open(page);
      await openToolsSheet(page);
      await page.locator("#tools-sheet-monitor").tap();
      await showTab(page, "Runs");
      await pick(page, "Time range", "6 h");
      await surface(page).getByRole("button", { name: "Compare configurations (2)" }).tap();
      const compare = surface(page).locator(".host-monitor-compare");
      const cards = compare.locator(".host-monitor-compare-row");
      await expect(cards).toHaveCount(2);
      await cards.nth(1).getByRole("button").tap();
      await expect(compare.locator(".host-monitor-compared-run")).toHaveCount(5);

      const boxes = await compare
        .locator(".host-monitor-compare-choice, .host-monitor-compare-row > *, .host-monitor-compare-dot, .host-monitor-compared-run > *, .host-monitor-compare-sentence")
        .evaluateAll((els) => els.map((el) => el.getBoundingClientRect()).map(({ left, right }) => ({ left, right })));
      expect(boxes.length).toBeGreaterThan(40);
      expect(Math.min(...boxes.map(({ left }) => left))).toBeGreaterThanOrEqual(0);
      expect(Math.max(...boxes.map(({ right }) => right))).toBeLessThanOrEqual(390);
      const view = surface(page).locator(".host-monitor-view");
      expect(await view.evaluate((el) => el.scrollWidth - el.clientWidth)).toBeLessThan(2);

      // The strip is under the name, over the width of the card, with the ends of its scale.
      const part = async (name: string) => (await cards.first().locator(`[data-part="${name}"]`).boundingBox())!;
      const [who, strip, middle] = [await part("who"), await part("strip"), await part("middle")];
      expect(strip.y).toBeGreaterThanOrEqual(who.y + who.height - 1);
      expect(middle.y).toBeGreaterThanOrEqual(strip.y + strip.height - 1);
      expect(Math.abs(strip.width - who.width)).toBeLessThan(2);
      await expect(cards.first().locator(".host-monitor-compare-end")).toHaveText(["1,822/s", "1,934/s"]);
      await expect(cards.first().locator(".host-monitor-compare-ends")).toBeVisible();

      const heights = await compare.getByRole("button").or(compare.getByRole("radio")).evaluateAll((els) => els.map((el) => el.getBoundingClientRect().height));
      expect(Math.min(...heights)).toBeGreaterThanOrEqual(44);
    });

    test("the runs' own records keep inside the screen, however long their words are", async ({ page }) => {
      // As long as the server lets them be, and with no place to break.
      const long = (length: number) => "x".repeat(length);
      runs = exampleRecorded({
        label: long(80), axis: long(60), marks: [long(160)],
        numbers: [{ name: long(40), value: 1234.5 }, { name: "tokens_per_s", value: 400 }],
      });
      await open(page);
      await openToolsSheet(page);
      await page.locator("#tools-sheet-monitor").tap();
      await showTab(page, "Runs");
      await pick(page, "Time range", "6 h");
      await surface(page).getByRole("button", { name: "Compare configurations (2)" }).tap();
      const compare = surface(page).locator(".host-monitor-compare");
      const cards = compare.locator(".host-monitor-compare-row");
      await expect(cards).toHaveCount(2);
      await cards.nth(1).getByRole("button").tap();
      await expect(compare.locator('.host-monitor-compared-run [data-part="label"]')).toHaveCount(3);
      const right = await surface(page)
        .locator(
          ".host-monitor-compare-choice, .host-monitor-compare-model-name, .host-monitor-compare-row > *, .host-monitor-compared-run > *, .host-monitor-compare-sentence, .host-monitor-earlier-run > *",
        )
        .evaluateAll((els) =>
          els.map((el) => {
            // The words too, which can be wider than their place.
            const words = document.createRange();
            words.selectNodeContents(el);
            return Math.max(el.getBoundingClientRect().right, words.getBoundingClientRect().right);
          }),
        );
      expect(right.length).toBeGreaterThan(40);
      expect(Math.max(...right)).toBeLessThanOrEqual(390);
      const view = surface(page).locator(".host-monitor-view");
      expect(await view.evaluate((el) => el.scrollWidth - el.clientWidth)).toBeLessThan(2);

      // Two lines of a long name are inside a button that a finger can press.
      const radio = compare.getByRole("radio").first();
      const [inside, height] = await radio.evaluate((el) => [el.scrollHeight <= el.clientHeight + 1, el.getBoundingClientRect().height]);
      expect([inside, height]).toEqual([true, 44]);
    });

    test("runs known from their record alone: the lane and the rows keep inside the screen", async ({ page }) => {
      const long = (length: number) => "x".repeat(length);
      runs = exampleMissed({ label: long(80), axis: long(60), marks: [long(160)], numbers: [{ name: long(40), value: 1234.5 }] });
      await open(page);
      await openToolsSheet(page);
      await page.locator("#tools-sheet-monitor").tap();
      await showTab(page, "Runs");
      await pick(page, "Time range", "6 h");
      const own = surface(page).getByRole("group", { name: "Recorded only", exact: true });
      const stretch = own.locator(".host-monitor-run-segment").first();
      expect((await stretch.boundingBox())!.height).toBe(44);
      await stretch.tap();
      const rows = surface(page).locator(".host-monitor-earlier-run");
      await expect(rows).toHaveCount(8);
      await expect(rows.locator('[data-part="source"]').filter({ visible: true })).toHaveCount(3);
      const right = await tabPanel(page, "Runs")
        .locator(".host-monitor-run-card-label, .host-monitor-run-track, .host-monitor-run-segment, .host-monitor-earlier-run > *")
        .evaluateAll((els) => els.map((el) => el.getBoundingClientRect().right));
      expect(right.length).toBeGreaterThan(40);
      expect(Math.max(...right)).toBeLessThanOrEqual(390);
      const [name, track] = [(await own.locator(".host-monitor-run-card-label").boundingBox())!, (await own.locator(".host-monitor-run-track").boundingBox())!];
      expect(name.x + name.width).toBeLessThanOrEqual(track.x);
      const view = surface(page).locator(".host-monitor-view");
      expect(await view.evaluate((el) => el.scrollWidth - el.clientWidth)).toBeLessThan(2);
    });

    test("the server's health: the table and the charts one below the other inside the screen", async ({ page }) => {
      degrade();
      await open(page);
      await openToolsSheet(page);
      await page.locator("#tools-sheet-monitor").tap();
      await openEvents(page);
      const link = surface(page).locator(".host-monitor-look").getByRole("button", { name: /^The array md0 runs without 1 of its 2 devices/ });
      expect((await link.boundingBox())!.height).toBeGreaterThanOrEqual(44);
      await link.tap();
      await expectTab(page, "Server");
      const part = panel(page, "host.health");
      await expect(part.locator(".host-monitor-health-title")).toBeInViewport();
      await expect(part.locator(".host-monitor-sensor")).toHaveCount(5);
      const right = await part
        .locator(".host-monitor-health-fact, .host-monitor-sensor > *, .host-monitor-sensors-names > *, .host-monitor-panel, .host-monitor-legend-entry")
        .evaluateAll((els) =>
          els.map((el) => {
            // The words too, which can be wider than their cell.
            const words = document.createRange();
            words.selectNodeContents(el);
            return Math.max(el.getBoundingClientRect().right, words.getBoundingClientRect().right);
          }),
        );
      expect(Math.max(...right)).toBeLessThanOrEqual(390);
      const [first, second] = [await panel(page, "host.health.temp").boundingBox(), await panel(page, "host.health.pressure").boundingBox()];
      expect(second!.y).toBeGreaterThanOrEqual(first!.y + first!.height - 1);
      const view = surface(page).locator(".host-monitor-view");
      expect(await view.evaluate((el) => el.scrollWidth - el.clientWidth)).toBeLessThan(2);
    });

    test("who uses the server: the table keeps inside the screen", async ({ page }) => {
      groups = exampleGroups();
      holders = exampleHolders();
      await open(page);
      await openToolsSheet(page);
      await page.locator("#tools-sheet-monitor").tap();
      await showTab(page, "Server");
      const part = panel(page, "host.groups");
      const rows = part.locator(".host-monitor-group");
      await expect(rows).toHaveCount(6);
      const right = await rows.evaluateAll((els) => els.flatMap((el) => [...el.children]).map((el) => el.getBoundingClientRect().right));
      expect(Math.max(...right)).toBeLessThanOrEqual(390);
      await part.getByRole("radio", { name: "Memory" }).tap();
      await expect(part.locator(".host-monitor-group-name").first()).toHaveText("dev");
      await expect(rows).toHaveCount(5);
      const wide = await rows.evaluateAll((els) => els.flatMap((el) => [...el.children]).map((el) => el.getBoundingClientRect().right));
      expect(Math.max(...wide)).toBeLessThanOrEqual(390);
    });

    test("all tabs are in view in their row, and nothing scrolls sideways", async ({ page }) => {
      fiveThings();
      await open(page);
      await openMonitor(page);
      await expectTab(page, "Overview");
      expect(await tabs(page).evaluate((el) => el.scrollWidth - el.clientWidth)).toBeLessThan(2);
      const scrollsSideways = () =>
        surface(page).evaluate((el) =>
          [el, ...el.querySelectorAll("*")]
            .filter((each) => each.getClientRects().length > 0 && each.scrollWidth > each.clientWidth + 1)
            .filter((each) => ["auto", "scroll"].includes(getComputedStyle(each).overflowX))
            .map((each) => each.getAttribute("class")),
        );
      const expectNoneSideways = async () => {
        for (const label of TABS) expect([label, await inRow(page, label)]).toEqual([label, true]);
        expect(await scrollsSideways()).toEqual([]);
        expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBe(390);
      };
      for (const label of TABS) {
        await showTab(page, label);
        await expectNoneSideways();
      }
      await linePart(page, "more").tap();
      await expect(detailTitle(page)).toHaveText("Events");
      await expect(surface(page).locator(".host-monitor-event").first()).toBeVisible();
      await expectNoneSideways();
    });

    test("a tab that goes away leaves the chosen one behind it chosen and in sight", async ({ page }) => {
      let release = () => {};
      const released = new Promise<void>((done) => {
        release = done;
      });
      await page.route(
        (url) => url.pathname === "/api/host/runs",
        async (route) => {
          await released;
          return route.fallback();
        },
      );
      await open(page);
      await openMonitor(page);
      await expect(cardsNow(page)).toHaveCount(4);
      await expect(tabs(page).getByRole("tab")).toHaveText([...TABS]);
      await showTab(page, "Server");

      // This server does not tell of its runs, which is known with that answer.
      release();
      await expect(tabs(page).getByRole("tab")).toHaveText(["Overview", "Server"]);
      await expectTab(page, "Server");
      expect(await inRow(page, "Server")).toBe(true);
      await summariesLater(2);
      await expectTab(page, "Server");
    });

    test("a run with a label of one long word keeps inside a screen of 320 pixels", async ({ page }) => {
      const label = "x".repeat(60);
      runs = (rangeS) => {
        const answer = exampleRuns(rangeS);
        for (const run of answer.runs) {
          run.record = {
            label, kind: "measured", final: false, valid: null, why: [], marks: [],
            axis: null, value: null, reference: false, numbers: [],
          };
        }
        return { ...answer, records: { readAtS: answer.toS - 20, incomplete: false } };
      };
      holders = exampleHolders();
      withOwnRuns();
      await resizeWindow(page, 320, 844);
      await open(page);
      await openMonitor(page);
      await expectTab(page, "Overview");
      await expect(headsNow(page)).toHaveCount(3);
      await expect(headsNow(page).first()).toContainText(label);
      // A head and then its cards, two of them side by side; the next head below them.
      const box = async (locator: Locator) => (await locator.boundingBox())!;
      const [head, left, right, next] = [await box(headsNow(page).first()), await box(cardsNow(page).nth(0)), await box(cardsNow(page).nth(1)), await box(headsNow(page).nth(1))];
      expect(left.y).toBeGreaterThanOrEqual(head.y + head.height);
      expect(Math.abs(left.y - right.y)).toBeLessThan(2);
      expect(right.x).toBeGreaterThanOrEqual(left.x + left.width);
      expect(next.y).toBeGreaterThanOrEqual(left.y + left.height);
      const edges = await tabPanel(page, "Overview")
        .locator(".host-monitor-overview-now, .host-monitor-overview-head, .host-monitor-overview-head *, .host-monitor-overview-card, .host-monitor-overview-card *, .host-monitor-run-track, .host-monitor-panel")
        .evaluateAll((els) =>
          els.map((el) => el.getBoundingClientRect()).filter(({ width }) => width > 0).map(({ left, right }) => ({ left, right })),
        );
      expect(edges.length).toBeGreaterThan(6);
      expect(Math.min(...edges.map(({ left }) => left))).toBeGreaterThanOrEqual(0);
      expect(Math.max(...edges.map(({ right }) => right))).toBeLessThanOrEqual(320);
      for (const part of [".setup-panel-shell", ".host-monitor-view"]) {
        expect(await surface(page).locator(part).evaluate((el) => el.scrollWidth - el.clientWidth)).toBeLessThan(2);
      }
    });

    test("a run's and a card's detail keep inside a sheet of 320 pixels, and Back is high enough for a finger", async ({ page }) => {
      const long = (length: number) => "x".repeat(length);
      lasting();
      const answered = runs!;
      runs = (rangeS) => {
        const answer = answered(rangeS);
        const record: RunRecord = {
          label: long(60), kind: "measured", final: true, valid: true, why: [], marks: [long(160)],
          axis: long(60), value: long(60), reference: false,
          // Two names side by side, as long as the server lets them be.
          numbers: [{ name: long(40), value: 1234.5 }, { name: "y".repeat(40), value: 1 }],
        };
        return {
          ...answer,
          runs: answer.runs.map((run) => ({ ...run, record, usage: exampleUsage() })),
          records: { readAtS: answer.toS - 20, incomplete: false },
        };
      };
      await resizeWindow(page, 320, 844);
      await open(page);
      await openMonitor(page);
      await expectTab(page, "Overview");
      const runRow = headsNow(page).first();
      await expect(runRow).toHaveAccessibleName(/ Opens this run\.$/);
      const cardRow = cardsNow(page).nth(2);
      const runAddress = { monitor: "run", run: refFor("c:whole"), from: "overview" };
      for (const [row, title, address, count] of [
        [runRow, `${long(60)} · vLLM · example-org/example-model-70b`, runAddress, 6],
        [cardRow, "GPU 2", { monitor: "card", card: "2", from: "overview" }, 4],
      ] as const) {
        await row.tap();
        await expectDetail(page, "Overview", title, address);
        await expect(detail(page).getByRole("heading", { level: 4 })).toHaveCount(count);
        // The tables' heads are only read out, and lie outside on purpose.
        const edges = await detail(page)
          .locator(
            ".host-monitor-detail-head > *, .host-monitor-detail-line, .host-monitor-detail-fact > *, .host-monitor-detail-card, .host-monitor-detail-section, .host-monitor-detail-note, .host-monitor-detail-row > *",
          )
          .evaluateAll((els) =>
            els.map((el) => el.getBoundingClientRect()).filter(({ width }) => width > 0).map(({ left, right }) => ({ left, right })),
          );
        expect(edges.length).toBeGreaterThan(10);
        expect(Math.min(...edges.map(({ left }) => left))).toBeGreaterThanOrEqual(0);
        expect(Math.max(...edges.map(({ right }) => right))).toBeLessThanOrEqual(320);
        for (const part of [".setup-panel-shell", ".host-monitor-view"]) {
          expect(await surface(page).locator(part).evaluate((el) => el.scrollWidth - el.clientWidth)).toBeLessThan(2);
        }
        expect((await detailBack(page).boundingBox())!.height).toBeGreaterThanOrEqual(44);
        await detailBack(page).tap();
        await expectTab(page, "Overview");
        await expect(row).toBeFocused();
      }
    });

    test("a detail takes the place of the tab on a screen of 390 pixels, with Back alone", async ({ page }) => {
      lasting();
      await open(page);
      await openMonitor(page);
      const row = cardsNow(page).nth(2);
      await row.tap();
      await expectDetail(page, "Overview", "GPU 2", { monitor: "card", card: "2", from: "overview" });
      await expect(detailClose(page)).toBeHidden();
      await page.waitForTimeout(INTERVAL_MS);
      const before = asked.length;
      await summariesLater(4);
      expect(asked.length).toBe(before);
      await detailBack(page).tap();
      await expectTab(page, "Overview");
      await expect(row).toBeFocused();
    });

    test("a run's charts stand one below the other inside a sheet of 320 pixels, and go with the detail", async ({ page }) => {
      lasting();
      withOwnRuns();
      tellsSpans = true;
      const answered = runs!;
      // With its engine's port it has a fifth chart, whose line has a long name.
      runs = (rangeS) => {
        const answer = answered(rangeS);
        return { ...answer, runs: answer.runs.map((run) => (run.id === "c:second" ? { ...run, enginePort: 8001 } : run)) };
      };
      await resizeWindow(page, 320, 844);
      await open(page);
      await openMonitor(page);
      await expectTab(page, "Overview");
      await expect(headsNow(page).nth(1)).toHaveAccessibleName(/ Opens this run\.$/);
      await headsNow(page).nth(1).tap();
      await expectDetail(page, "Overview", "vLLM · example-org/example-model-70b", { monitor: "run", run: refFor("c:second"), from: "overview" });
      const charts = detailCharts(page);
      await expect(charts.getByRole("heading", { level: 5 })).toHaveText(["GPU busy", "GPU memory", "Power", "Temperature", "Tokens per second"]);
      await expect.poll(() => lined(charts)).toBe(5);
      const boxesOf = (els: Locator) =>
        els.evaluateAll((all) => all.map((el) => el.getBoundingClientRect()).map(({ left, right, top, bottom }) => ({ left, right, top, bottom })));
      const boxes = await boxesOf(charts);
      for (const [place, { top }] of boxes.entries()) {
        if (place > 0) expect(top).toBeGreaterThanOrEqual(boxes[place - 1].bottom);
      }
      const inside = [...boxes, ...(await boxesOf(charts.locator("canvas, .host-monitor-legend-entry, .host-monitor-sentence")))];
      expect(Math.min(...inside.map(({ left }) => left))).toBeGreaterThanOrEqual(0);
      expect(Math.max(...inside.map(({ right }) => right))).toBeLessThanOrEqual(320);
      for (const part of [".setup-panel-shell", ".host-monitor-view"]) {
        expect(await surface(page).locator(part).evaluate((el) => el.scrollWidth - el.clientWidth)).toBeLessThan(2);
      }
      await detailBack(page).tap();
      await expectTab(page, "Overview");
      await expect(surface(page).locator(".host-monitor-detail canvas")).toHaveCount(0);
    });

    test("what the Monitor reads keeps inside a sheet of 320 pixels, with every text under the name of its column", async ({ page }) => {
      lasting();
      tellsReads = true;
      // The longest words of a state.
      hold({ switchSinceMs: Date.now() }, [exampleConcern()]);
      await resizeWindow(page, 320, 844);
      await open(page);
      await openMonitor(page);
      await expectTab(page, "Overview");
      const edgesOf = (els: Locator) =>
        els.evaluateAll((all) => all.map((el) => el.getBoundingClientRect()).filter(({ width }) => width > 0).map(({ left, right }) => ({ left, right })));
      const expectInside = (edges: { left: number; right: number }[]) => {
        expect(Math.min(...edges.map(({ left }) => left))).toBeGreaterThanOrEqual(0);
        expect(Math.max(...edges.map(({ right }) => right))).toBeLessThanOrEqual(320);
      };
      const way = menuButton(page, "More");
      await expect(way).toBeVisible();
      expect((await way.boundingBox())!.height).toBeGreaterThanOrEqual(44);
      expectInside(await edgesOf(nowLine(page).locator(":scope > *")));

      await way.tap();
      await inMore(page, "Data sources").tap();
      await expectDetail(page, "Overview", READS_TITLE, { monitor: "reads", from: "overview" });
      await expect(detail(page).getByRole("heading", { level: 4 })).toHaveText(READS_SECTIONS);
      await expect(detail(page).getByRole("table")).toHaveCount(4);
      const rows = detail(page).locator(".host-monitor-detail-row");
      await expect(rows).toHaveCount(17);
      await expect(rows.first().locator('[data-part="state"]')).toHaveText("Paused by the host and on this page");
      const lines = detail(page).locator(".host-monitor-detail-line");
      await expect(lines).toHaveCount(4);
      await expect(lines.nth(1)).toContainText("Not read either while the host pauses: processor time, memory and load; ");
      await expect(lines.nth(2)).toContainText("Still read by the Monitor: only whether the pause file is there. ");
      // The tables' heads are only read out there.
      const edges = await edgesOf(
        detail(page).locator(
          ".host-monitor-detail-head > *, .host-monitor-detail-line, .host-monitor-detail-fact > *, .host-monitor-detail-section, .host-monitor-detail-note, .host-monitor-detail-row > *",
        ),
      );
      expect(edges.length).toBeGreaterThan(119);
      expectInside(edges);
      const named = await rows.first().locator("[data-part]").evaluateAll((els) =>
        els.map((el) => ({ label: (el as HTMLElement).dataset.label, display: getComputedStyle(el, "::before").display })),
      );
      expect(named).toEqual(["What", "How often", "State", "Last", "Times", "Failed", "Time taken"].map((label) => ({ label, display: "block" })));
      for (const part of [".setup-panel-shell", ".host-monitor-view"]) {
        expect(await surface(page).locator(part).evaluate((el) => el.scrollWidth - el.clientWidth)).toBeLessThan(2);
      }
      expect((await detailBack(page).boundingBox())!.height).toBeGreaterThanOrEqual(44);
      await detailBack(page).tap();
      await expectTab(page, "Overview");
      await expect(way).toBeFocused();
    });

    test("the chips of the filters wrap inside the sheet, with buttons that a finger can press", async ({ page }) => {
      everything();
      await open(page);
      await openMonitor(page);
      await showTab(page, "Runs");
      for (const name of ["example-model-70b", "GPU 2"]) {
        await menuButton(page, "Filter").tap();
        await surface(page).getByRole("menuitemcheckbox", { name, exact: true }).tap();
      }
      const chips = surface(page).getByRole("group", { name: "Filters", exact: true });
      await expect(chips.locator(".host-monitor-chip")).toHaveText([/^Model: example-model-70b/, /^GPU 2/]);
      await expect(tabPanel(page, "Runs").locator(".host-monitor-run-track")).toHaveCount(1);
      const boxes = await chips.locator(".host-monitor-chip, button").evaluateAll((els) =>
        els.map((el) => ({ right: el.getBoundingClientRect().right, height: el.getBoundingClientRect().height })),
      );
      expect(boxes).toHaveLength(5);
      expect(Math.max(...boxes.map(({ right }) => right))).toBeLessThanOrEqual(390);
      expect(Math.min(...boxes.map(({ height }) => height))).toBeGreaterThanOrEqual(44);
      await chips.getByRole("button", { name: "Clear all", exact: true }).tap();
      await expect(chips).toBeHidden();
      await expect(menuButton(page, "Filter")).toBeFocused();
      expect(await surface(page).locator(".host-monitor-view").evaluate((el) => el.scrollWidth - el.clientWidth)).toBeLessThan(2);
    });

    test("Server while the host pauses keeps its words inside a sheet of 320 pixels", async ({ page }) => {
      everything();
      tellsReads = true;
      hold();
      startedInPause();
      await resizeWindow(page, 320, 844);
      await open(page);
      await openMonitor(page);
      await showTab(page, "Server");
      const server = tabPanel(page, "Server");
      await expect(server.locator(".host-monitor-server-value")).toHaveText(Array(3).fill("Paused by the host"));
      await expect(server.locator(".host-monitor-unread")).toBeVisible();
      const edges = await server
        .locator(".host-monitor-server-item, .host-monitor-panel-header > *, .host-monitor-unread")
        .evaluateAll((els) => els.map((el) => el.getBoundingClientRect()).filter(({ width }) => width > 0).map(({ left, right }) => ({ left, right })));
      expect(edges.length).toBeGreaterThan(18);
      expect(Math.min(...edges.map(({ left }) => left))).toBeGreaterThanOrEqual(0);
      expect(Math.max(...edges.map(({ right }) => right))).toBeLessThanOrEqual(320);
      for (const part of [".setup-panel-shell", ".host-monitor-view"]) {
        expect(await surface(page).locator(part).evaluate((el) => el.scrollWidth - el.clientWidth)).toBeLessThan(2);
      }
    });
  });
});
