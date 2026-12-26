import { ApiRequest } from "./test-support/api-request";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, spyOn, test } from "bun:test";
import { Database } from "bun:sqlite";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { disabledPersonPace } from "./services/disabled-person-gate";
import { createInvitedUser, recordTerminalSession, setUserDisabled, setUserRole } from "./services/foundation-state";
import { createHostHold, hostHold } from "./services/host-hold";
import { createHostMonitor, type HostMonitor, type HostMonitorMode } from "./services/host-monitor";
import { toldGroups } from "./services/host-monitor-groups";
import { HOST_READER_STATE_FILE } from "./services/host-monitor-pause";
import { HOST_READ_KINDS, HOST_READ_SOURCES, createHostReadsLedger } from "./services/host-monitor-reads";
import { countHostRead, setHostReadsLedger } from "./services/host-read-counter";
import { createHostMonitorStore } from "./services/host-monitor-store";
import {
  SYNTHETIC_CYCLE_MS,
  syntheticEngineFigures,
  syntheticFlows,
  syntheticGroups,
  syntheticHealth,
  syntheticHolders,
  syntheticVolumes,
} from "./services/host-monitor-synthetic";
import type {
  HostEnergy,
  HostEvents,
  HostHistory,
  HostHistorySpan,
  HostOneRun,
  HostQuietResult,
  HostReads,
  HostReadsWindow,
  HostRun,
  HostRuns,
  HostSummary,
} from "./services/host-monitor-types";
import { parseProcessTable } from "./services/runtime-sync-cache";
import { inferTmuxRuntimeState } from "./telemetry";

// The routes of the host monitor (GET /api/host/summary, GET
// /api/host/history, GET /api/host/runs, GET /api/host/run, GET /api/host/events, GET /api/host/energy, GET
// /api/host/reads, POST /api/host/quiet): who may read, what is audited and what reaches the monitor. The monitor is a small fake, so no timer, file or
// card is involved; the real one has its own tests
// (services/host-monitor.test.ts).
//
// Foundation state is a module-level singleton in server.ts, so this file runs
// as its own `bun test` invocation. The harness has one HTTP-reachable login,
// the legacy_dev actor "anonymous": the first tests run before a first owner
// exists, then that login becomes the owner, and the tests change its role and
// its on/off state to act as someone else.

let workDir: string;
let stateDir: string;
let app: { fetch: (req: Request) => Response | Promise<Response> };
let setHostMonitorForTests: (monitor: HostMonitor | null) => void;
let served: typeof import("./server");

const PRESERVED_ENV = [
  "DECKTERM_STATE_DIR",
  "ALLOWED_FILE_ROOTS",
  "CF_ACCESS_TEAM_NAME",
  "CF_ACCESS_REQUIRED",
  "CF_ACCESS_AUD",
  "DECKTERM_BOOTSTRAP_ADMIN_EMAIL",
  "DECKTERM_PUBLISH_MODE",
  "DECKTERM_LEGACY_NO_BOOTSTRAP",
  "DECKTERM_OS_ISOLATION",
  "DECKTERM_RUNTIME_ENV",
  "TMUX_BACKEND",
] as const;
const previousEnv: Record<string, string | undefined> = {};

const HISTORY: HostHistory = {
  t: [1_000, 1_005],
  stepS: 5,
  series: [{ key: "gpus.util", kind: "percent", top: 100, limit: null, avg: [40, null] }],
};

const SPAN: HostHistorySpan = {
  fromS: 1_000,
  toS: 1_110,
  t: [960, 1_020, 1_080],
  stepS: 60,
  series: [
    {
      ...{ key: "gpus.util", kind: "percent", top: 100, limit: null },
      ...{ min: [30, null, 10], avg: [40, null, 20], max: [50, null, 30] },
      figures: { avg: 32, max: 50, coveredS: 50 },
    },
  ],
};

const RUNS: HostRuns = {
  fromS: 1_000,
  toS: 4_600,
  runs: [],
  truncated: false,
  unknown: [{ fromS: 1_000, toS: 1_200 }],
  records: { readAtS: 4_590, incomplete: false },
  recorded: [
    {
      id: "r:c:c3c3c3c3c3c3",
      ref: "3f9a0c51d2e7",
      startedAtS: 2_000,
      endedAtS: null,
      container: "c3c3c3c3c3c3",
      record: {
        label: "32-01",
        kind: "measured",
        final: true,
        valid: false,
        why: ["too few requests"],
        marks: [],
        axis: "batch-size",
        value: "32",
        reference: false,
        numbers: [{ name: "tokens_per_s", value: 1_234.5 }],
      },
    },
  ],
  recordedTruncated: true,
};

const ONE_RUN: HostOneRun = { ...RUNS, fromS: 2_000, unknown: [], recordedTruncated: false, unique: true };

const EVENTS: HostEvents = {
  fromS: 1_000,
  toS: 4_600,
  concerns: [
    {
      id: "one",
      kind: "volume-full",
      subject: { volume: "/data" },
      beganAtS: 1_100,
      endedAtS: null,
      endedUnseen: false,
      figure: 93,
    },
  ],
  happenings: [],
  truncated: false,
  unknown: [],
  holdersUnread: [],
};

const ENERGY: HostEnergy = {
  atS: 4_600,
  stretches: [
    {
      fromS: 1_000,
      toS: 4_600,
      all: { energyWh: 12.5, coveredS: 1_800, whole: false },
      cards: [{ index: 0, energyWh: 12.5, coveredS: 1_800, whole: false }],
    },
  ],
  all: { energyWh: 12.5, coveredS: 1_800, lengthS: 3_600, whole: false },
  cards: [{ index: 0, energyWh: 12.5, coveredS: 1_800, lengthS: 3_600, whole: false }],
};

const NOT_PAUSED: HostReads["paused"] = { switchSinceMs: null, fileSinceMs: null, file: "none", stillOpen: [], cardsStopped: false, fileEndedMs: null, switchEndedMs: null };

const READS: HostReads = {
  atMs: 1_000_000,
  sinceMs: 400_000,
  example: false,
  quietState: "off",
  paused: NOT_PAUSED,
  operatorAlerts: false,
  reads: HOST_READ_KINDS.map((kind): HostReads["reads"][number] => ({
    kind,
    of: HOST_READ_SOURCES[kind],
    state: "reading",
    pausedBy: [],
    failingSinceMs: null,
    partly: false,
    everyMs: 5_000,
    limitMs: null,
    lastAtMs: 999_000,
    open: 0,
    times: 120,
    failures: 1,
    totalMs: 240,
    longestMs: 9.5,
    files: null,
  })),
  cardReader: { pid: 4_711, startedAtMs: 400_100, intervalMs: 5_000, starts: 1 },
  pauses: [{ by: "switch", askedMs: 500_000, stoppedMs: 500_700, endedMs: 560_000, endUnseen: false }],
};

const READS_WINDOW: HostReadsWindow = {
  fromS: 1_020,
  toS: 4_560,
  stepS: 60,
  sampledS: 3_540,
  reads: HOST_READ_KINDS.map((kind): HostReadsWindow["reads"][number] => ({
    kind,
    of: HOST_READ_SOURCES[kind],
    times: 0,
    failures: 0,
    totalMs: 0,
    longestMs: 0,
    files: null,
  })),
  readerStarts: 0,
  pauses: READS.pauses,
  pausesToS: 4_560,
  pausesCut: false,
};

function summaryWith(mayQuiet: boolean): HostSummary {
  return {
    enabled: true,
    provider: "synthetic",
    quiet: false,
    quietState: "off",
    quietSinceMs: null,
    paused: NOT_PAUSED,
    intervalMs: 5_000,
    atMs: 1_000_000,
    stale: false,
    error: null,
    gpus: [
      {
        index: 0,
        name: "Example GPU 48GB",
        utilPercent: 40,
        memoryUsedBytes: 12,
        memoryTotalBytes: 48,
        powerW: 150,
        powerLimitW: 300,
        tempC: 55,
        tempLimitC: 90,
      },
    ],
    totals: {
      count: 1,
      utilPercent: 40,
      busyCount: 1,
      memoryUsedBytes: 12,
      memoryTotalBytes: 48,
      powerW: 150,
      powerLimitW: 300,
      hottestC: 55,
      hottestIndex: 0,
    },
    host: {
      cpuPercent: 10,
      memoryUsedBytes: 1,
      memoryTotalBytes: 4,
      load1: 0.5,
      diskReadBytesPerS: 2_048,
      diskWrittenBytesPerS: 0,
      netReceivedBytesPerS: null,
      netSentBytesPerS: null,
    },
    volumes: {
      atMs: 1_000_000,
      list: [{ id: "root", mount: "/", totalBytes: 100, usedBytes: 40, fillPercent: 42.11 }],
    },
    groups: null,
    health: null,
    holders: { atMs: 1_000_000, list: [] },
    engines: [],
    watch: { atMs: 1_000_000, concerns: EVENTS.concerns },
    mayQuiet,
  };
}

const QUIET_RESULT: HostQuietResult = {
  requested: true,
  quiet: true,
  quietState: "on",
  quietSinceMs: 1_234_567,
  saved: true,
  refused: null,
  paused: { ...NOT_PAUSED, switchSinceMs: 1_234_567 },
};
const RESUMED: HostQuietResult = {
  requested: false,
  quiet: false,
  quietState: "off",
  quietSinceMs: null,
  saved: true,
  refused: null,
  paused: NOT_PAUSED,
};

/** A monitor with fixed answers that records what the routes ask of it. */
function fakeMonitor(
  mode: HostMonitorMode = "synthetic",
  setQuietAnswer: () => ReturnType<HostMonitor["setQuiet"]> = async () => QUIET_RESULT,
  runAnswer: HostOneRun | null = ONE_RUN,
  spanAnswer: HostHistorySpan | null = SPAN,
  windowAnswer: HostReadsWindow | null = READS_WINDOW,
) {
  const calls = {
    summary: [] as Array<{ mayQuiet: boolean }>,
    history: [] as Array<{ keys: string[]; rangeS: number }>,
    historySpan: [] as Array<{ keys: string[]; fromS: number; toS: number }>,
    runs: [] as number[],
    run: [] as string[],
    events: [] as number[],
    energy: [] as Array<{ edges: number[]; cards: number[] }>,
    /** "now", or the times of a window. */
    reads: [] as Array<"now" | { fromS: number; toS: number }>,
    setQuiet: [] as boolean[],
  };
  const monitor: HostMonitor = {
    mode,
    start: async () => {},
    stop: async () => {},
    summary: (opts) => {
      calls.summary.push(opts);
      return summaryWith(opts.mayQuiet);
    },
    history: (keys, rangeS) => {
      calls.history.push({ keys, rangeS });
      return HISTORY;
    },
    historySpan: (keys, fromS, toS) => {
      calls.historySpan.push({ keys, fromS, toS });
      return spanAnswer;
    },
    runs: (rangeS) => {
      calls.runs.push(rangeS);
      return RUNS;
    },
    run: (ref) => {
      calls.run.push(ref);
      return runAnswer;
    },
    events: (rangeS) => {
      calls.events.push(rangeS);
      return EVENTS;
    },
    energy: (edges, cards) => {
      calls.energy.push({ edges, cards });
      return ENERGY;
    },
    reads: () => {
      calls.reads.push("now");
      return READS;
    },
    readsWindow: (fromS, toS) => {
      calls.reads.push({ fromS, toS });
      return windowAnswer;
    },
    setQuiet: (quiet) => {
      calls.setQuiet.push(quiet);
      return setQuietAnswer();
    },
    pauseCause: () => null,
    services: () => null,
  };
  return { monitor, calls };
}

let fake: ReturnType<typeof fakeMonitor>;

function useFake(...args: Parameters<typeof fakeMonitor>) {
  fake = fakeMonitor(...args);
  setHostMonitorForTests(fake.monitor);
}

function withDb<T>(fn: (db: Database) => T): T {
  const db = new Database(join(stateDir, "deckterm.db"));
  try {
    return fn(db);
  } finally {
    db.close();
  }
}

type AuditRow = {
  actor: string | null;
  action: string;
  decision: string;
  reason: string | null;
  resourceType: string;
  data: unknown;
};

function lastAuditRowid(): number {
  return withDb(
    (db) =>
      (db.query("SELECT coalesce(max(rowid), 0) AS n FROM audit_events").get() as { n: number }).n,
  );
}

/** Every audit row written since `rowid`, whatever its action. */
function auditSince(rowid: number): AuditRow[] {
  return withDb((db) =>
    (
      db
        .query(
          `SELECT actor_user_id AS actor, action, decision, reason,
                  resource_type AS resourceType, data_json AS data
           FROM audit_events WHERE rowid > ? ORDER BY rowid`,
        )
        .all(rowid) as Array<AuditRow & { data: string }>
    ).map((row) => ({ ...row, data: JSON.parse(row.data) })),
  );
}

/** The audit row of a refused read. A turned-off person is refused before the route is reached, and that has a row of its own. */
const refusedRead = (reason: "missing_role" | "user_disabled"): AuditRow => ({
  actor: "anonymous",
  action: reason === "user_disabled" ? "account.refused" : "host.read",
  decision: "deny",
  reason,
  resourceType: reason === "user_disabled" ? "route" : "host",
  data: reason === "user_disabled" ? { suppressed: 0 } : {},
});

/** One request: its status, its body and the audit rows it left. */
async function call(request: Request): Promise<{ status: number; body: any; audit: AuditRow[] }> {
  const before = lastAuditRowid();
  const res = await app.fetch(request);
  return { status: res.status, body: await res.json(), audit: auditSince(before) };
}

const getSummary = () => call(new ApiRequest("http://deckterm.test/api/host/summary"));
const getHistory = (query = "?keys=gpus.util&rangeS=3600") =>
  call(new ApiRequest(`http://deckterm.test/api/host/history${query}`));
const getSpan = (query = "?keys=gpus.util&fromS=1000&toS=1110") => getHistory(query);
const getRuns = (query = "?rangeS=3600") =>
  call(new ApiRequest(`http://deckterm.test/api/host/runs${query}`));
const getRun = (query = "?ref=3f9a0c51d2e7") =>
  call(new ApiRequest(`http://deckterm.test/api/host/run${query}`));
const getEvents = (query = "?rangeS=3600") =>
  call(new ApiRequest(`http://deckterm.test/api/host/events${query}`));
/** The hour up to now, on whole seconds. */
const hourEdges = () => {
  const nowS = Math.floor(Date.now() / 1000);
  return [nowS - 3_600, nowS];
};
const getEnergy = (query = `?edges=${hourEdges()}&cards=0`) =>
  call(new ApiRequest(`http://deckterm.test/api/host/energy${query}`));
const getReads = (query = "") => call(new ApiRequest(`http://deckterm.test/api/host/reads${query}`));
const quietInit = (body: string) => ({
  method: "POST",
  headers: { "content-type": "application/json" },
  body,
});
const postQuiet = (body: string = JSON.stringify({ quiet: true })) =>
  call(new ApiRequest("http://deckterm.test/api/host/quiet", quietInit(body)));

async function actingAs(change: { role?: "admin" | "member"; disabled?: boolean }, run: () => Promise<void>) {
  withDb((db) => {
    if (change.role) setUserRole(db, { userId: "anonymous", role: change.role });
    if (change.disabled) setUserDisabled(db, { userId: "anonymous", disabled: true });
  });
  try {
    await run();
  } finally {
    withDb((db) => {
      setUserDisabled(db, { userId: "anonymous", disabled: false });
      setUserRole(db, { userId: "anonymous", role: "owner" });
    });
  }
}

beforeAll(async () => {
  for (const key of PRESERVED_ENV) previousEnv[key] = process.env[key];
  workDir = await mkdtemp(join(tmpdir(), "dk-host-api-"));
  stateDir = join(workDir, "state");
  const allowedRoot = join(workDir, "root");
  await mkdir(allowedRoot);

  process.env.DECKTERM_STATE_DIR = stateDir;
  process.env.ALLOWED_FILE_ROOTS = allowedRoot;
  delete process.env.CF_ACCESS_TEAM_NAME;
  process.env.CF_ACCESS_REQUIRED = "0";
  delete process.env.CF_ACCESS_AUD;
  delete process.env.DECKTERM_BOOTSTRAP_ADMIN_EMAIL;
  delete process.env.DECKTERM_PUBLISH_MODE;
  delete process.env.DECKTERM_LEGACY_NO_BOOTSTRAP;
  delete process.env.DECKTERM_OS_ISOLATION;
  process.env.DECKTERM_RUNTIME_ENV = "development";
  process.env.TMUX_BACKEND = "0";

  const server = await import("./server");
  served = server;
  setHostMonitorForTests = server.setHostMonitorForTests;
  app = server.createWebApp();
  // Opens the foundation state, so that its database exists for the counts.
  await app.fetch(new ApiRequest("http://deckterm.test/api/foundation/status"));
});

beforeEach(() => {
  useFake();
  disabledPersonPace.reset();
});

afterEach(() => {
  setHostMonitorForTests(null);
  setHostReadsLedger(null);
  // One for the process: no other test may be held.
  hostHold.set(null);
  delete process.env.DECKTERM_LEGACY_NO_BOOTSTRAP;
});

afterAll(async () => {
  await rm(workDir, { recursive: true, force: true });
  for (const key of PRESERVED_ENV) {
    if (previousEnv[key] === undefined) delete process.env[key];
    else process.env[key] = previousEnv[key];
  }
});

// The reads of the server itself, with stand-ins for what they would ask of this machine.
describe("what the server reads for its pages, counted", () => {
  const counted = () => {
    const ledger = createHostReadsLedger();
    setHostReadsLedger(ledger);
    return ledger;
  };
  const nothing = async (): Promise<never> => {
    throw new Error("not there");
  };

  /** Stand-ins that write down what was asked of them, in its order. */
  function toolbar(
    over: { meminfo?: () => Promise<string>; statfs?: () => Promise<{ blocks: number; bfree: number; bavail: number }>; cpuUsage?: () => Promise<number | null> } = {},
  ) {
    const asked: string[] = [];
    const sources = {
      os: async () => {
        asked.push("os");
        return { totalmem: () => 1_024_000, freemem: () => 102_400 };
      },
      fs: async () => {
        asked.push("fs");
        return {
          readFile: (path: string) => {
            asked.push(path);
            return over.meminfo?.() ?? Promise.resolve("MemTotal:  1000 kB\nMemAvailable:    250 kB\n");
          },
          statfs: (path: string) => {
            asked.push(path);
            return over.statfs?.() ?? Promise.resolve({ blocks: 100, bfree: 40, bavail: 40 });
          },
        };
      },
      cpuUsage: () => {
        asked.push("cpu");
        return over.cpuUsage?.() ?? Promise.resolve(12.4);
      },
    };
    return { asked, sources };
  }
  const WHOLE = {
    cpu: { usage: 12 },
    memory: { percent: 75, availableBytes: 256_000, freeBytes: 102_400, totalBytes: 1_024_000 },
    disk: { percent: 60 },
  };
  /** The answer when only the free memory is known. */
  const FREE_ONLY = { ...WHOLE.memory, percent: 90, availableBytes: 102_400 };

  test("the toolbar's figures are one read, with the same answer whether somebody counts or not", async () => {
    expect(await served.readToolbarStats(toolbar().sources)).toEqual(WHOLE);
    const ledger = counted();
    expect(await served.readToolbarStats(toolbar().sources)).toEqual(WHOLE);
    expect(ledger.of("toolbar")).toMatchObject({ times: 1, failures: 0, open: 0, lastOutcome: "whole" });
    await expect(served.readToolbarStats(toolbar({ cpuUsage: nothing }).sources)).rejects.toThrow("not there");
    expect(ledger.of("toolbar")).toMatchObject({ times: 2, failures: 1, open: 0 });
  });

  test("both modules are there before the processor is read, and without one the request fails and nothing is read", async () => {
    const { asked, sources } = toolbar();
    await served.readToolbarStats(sources);
    expect(asked).toEqual(["os", "fs", "cpu", "/proc/meminfo", "/"]);
    const ledger = counted();
    for (const module of ["os", "fs"] as const) {
      const without = toolbar();
      await expect(served.readToolbarStats({ ...without.sources, [module]: nothing })).rejects.toThrow("not there");
      expect(without.asked).not.toContain("cpu");
    }
    expect(ledger.of("toolbar")).toMatchObject({ times: 0, open: 0 });
  });

  test("the toolbar's read is a part where a figure is a stand-in or no number, and the answer is as ever", async () => {
    const ledger = counted();
    const cases = [
      [{ meminfo: nothing }, { ...WHOLE, memory: FREE_ONLY }],
      [{ meminfo: async () => "MemTotal: 1000 kB\nMemFree: 100 kB\n" }, { ...WHOLE, memory: FREE_ONLY }],
      // The disk's share is left out where its figures say nothing, and is never 0 then.
      [{ statfs: nothing }, { ...WHOLE, disk: {} }],
      [{ statfs: async () => ({ blocks: 0, bfree: 0, bavail: 0 }) }, { ...WHOLE, disk: {} }],
      [{ statfs: async () => ({ blocks: 100, bfree: NaN, bavail: 40 }) }, { ...WHOLE, disk: {} }],
      [{ statfs: async () => ({ blocks: 100, bfree: 140, bavail: 140 }) }, { ...WHOLE, disk: {} }],
      [{ statfs: async () => ({ blocks: 100, bfree: 40, bavail: -1 }) }, { ...WHOLE, disk: {} }],
      // The processor's share is left out where the meter does not know it, and is never 0 then.
      [{ cpuUsage: async () => null }, { ...WHOLE, cpu: {} }],
    ] as const;
    for (const [i, [over, answer]] of cases.entries()) {
      expect(await served.readToolbarStats(toolbar(over).sources)).toEqual(answer);
      expect([i, ledger.of("toolbar")]).toMatchObject([i, { times: i + 1, failures: 0, open: 0, lastOutcome: "part" }]);
    }
  });

  test("the toolbar's disk is as full as \"df\" says, also where a part is kept back from ordinary accounts", async () => {
    const ledger = counted();
    // 600 of the 704 blocks that can be reached are used, 85.2 %, which is rounded up; of all
    // 1000 it would be 60 %.
    const statfs = async () => ({ blocks: 1000, bfree: 400, bavail: 104 });
    expect(await served.readToolbarStats(toolbar({ statfs }).sources)).toEqual({ ...WHOLE, disk: { percent: 86 } });
    // Nothing left for them is full, and an empty disk is a 0 that is known.
    const full = async () => ({ blocks: 1000, bfree: 50, bavail: 0 });
    expect(await served.readToolbarStats(toolbar({ statfs: full }).sources)).toEqual({ ...WHOLE, disk: { percent: 100 } });
    const empty = async () => ({ blocks: 1000, bfree: 1000, bavail: 950 });
    expect(await served.readToolbarStats(toolbar({ statfs: empty }).sources)).toEqual({ ...WHOLE, disk: { percent: 0 } });
    expect(ledger.of("toolbar")).toMatchObject({ times: 3, failures: 0, open: 0, lastOutcome: "whole" });
  });

  test("held, the toolbar has its last figures with their age, and none of its sources is asked", async () => {
    let clock = 1_000;
    const hold = createHostHold();
    const read = served.createToolbarStats({ hold, now: () => clock });
    const { asked, sources } = toolbar();
    const ledger = counted();
    const ask = () => read({ ...sources, restartCpuUsage: () => asked.push("restart") });

    // Nothing was read yet: no figures, and none that is null.
    hold.set("first-look");
    expect(await ask()).toStrictEqual({ pausedBy: "first-look", ageMs: null });
    expect(asked).toEqual([]);
    expect(ledger.of("toolbar")).toMatchObject({ times: 0, open: 0 });

    hold.set(null);
    expect(await ask()).toEqual(WHOLE);
    const count = asked.length;
    hold.set("host");
    clock += 252_000;
    expect(await ask()).toStrictEqual({ ...WHOLE, pausedBy: "host", ageMs: 252_000 });
    hold.set("unchecked");
    expect(await ask()).toMatchObject({ pausedBy: "unchecked", ageMs: 252_000 });
    clock = 0;
    expect(await ask()).toStrictEqual({ ...WHOLE, pausedBy: "unchecked", ageMs: null });
    expect(asked).toHaveLength(count);
    expect(ledger.of("toolbar")).toMatchObject({ times: 1, open: 0 });
  });

  test("the processor's meter begins anew with the first read after a pause, and only with that one", async () => {
    const hold = createHostHold();
    const read = served.createToolbarStats({ hold });
    const { asked, sources } = toolbar();
    const ledger = counted();
    const ask = () => read({ ...sources, restartCpuUsage: () => asked.push("restart") });
    const once = ["os", "fs", "cpu", "/proc/meminfo", "/"];
    await ask();
    expect(asked).toEqual(once);
    hold.set("host");
    await ask();
    hold.set(null);
    asked.length = 0;
    await ask();
    expect(asked).toEqual(["os", "fs", "restart", "cpu", "/proc/meminfo", "/"]);
    asked.length = 0;
    await ask();
    expect(asked).toEqual(once);
    // Measuring over a short window is no second read.
    expect(ledger.of("toolbar")).toMatchObject({ times: 3, failures: 0, open: 0 });
  });

  test("a read of the toolbar that began before the pause goes on to its end and is waited for", async () => {
    const hold = createHostHold();
    const read = served.createToolbarStats({ hold, now: () => 1_000 });
    let answer = (_usage: number) => {};
    const slow = toolbar({ cpuUsage: () => new Promise<number>((resolve) => (answer = resolve)) });
    const begun = read(slow.sources);
    while (!slow.asked.includes("cpu")) await Bun.sleep(1);
    hold.set("host");
    expect(hold.open()).toEqual(["toolbar"]);
    expect(await read(slow.sources)).toStrictEqual({ pausedBy: "host", ageMs: null });
    answer(12.4);
    expect(await begun).toStrictEqual({ ...WHOLE, pausedBy: "host", ageMs: 0 });
    expect(slow.asked).toEqual(["os", "fs", "cpu", "/proc/meminfo", "/"]);
    expect(hold.open()).toEqual([]);
    expect(await read(slow.sources)).toMatchObject({ ...WHOLE, pausedBy: "host" });
  });

  test("a slow read never replaces newer figures, and one that comes back in the pause says so, with the age from when it was taken", async () => {
    let clock = 1_000;
    const hold = createHostHold();
    const read = served.createToolbarStats({ hold, now: () => clock });
    /** A read that has all but the disk, which answers when the test says so. */
    const readWithSlowDisk = async () => {
      const disk = Promise.withResolvers<{ blocks: number; bfree: number; bavail: number }>();
      const { asked, sources } = toolbar({ statfs: () => disk.promise });
      const answer = read(sources);
      while (!asked.includes("/")) await Bun.sleep(1);
      return { answer, goOn: () => disk.resolve({ blocks: 100, bfree: 40, bavail: 40 }) };
    };
    const older = await readWithSlowDisk();
    clock = 5_000;
    const newer = { ...WHOLE, cpu: { usage: 50 } };
    expect(await read(toolbar({ cpuUsage: async () => 50 }).sources)).toStrictEqual(newer);
    hold.set("host");
    clock = 9_000;
    older.goOn();
    expect(await older.answer).toStrictEqual({ ...newer, pausedBy: "host", ageMs: 4_000 });
    expect(await read(toolbar().sources)).toStrictEqual({ ...newer, pausedBy: "host", ageMs: 4_000 });

    // Without a newer one its own figures are told, as old as they are.
    hold.set(null);
    clock = 20_000;
    const alone = await readWithSlowDisk();
    hold.set("host");
    clock = 23_000;
    alone.goOn();
    expect(await alone.answer).toStrictEqual({ ...WHOLE, pausedBy: "host", ageMs: 3_000 });
  });

  test("a read that began before a pause and comes back after it leaves out what it took before, and is not kept", async () => {
    let clock = 1_000;
    const hold = createHostHold();
    const read = served.createToolbarStats({ hold, now: () => clock });
    const ledger = counted();
    const pause = () => {
      hold.set("host");
      hold.set(null);
    };
    const nothingOfNow = { cpu: {}, memory: {}, disk: {} };
    /** A read that waits for its disk, over a pause that begins and ends. */
    const acrossPause = async () => {
      const disk = Promise.withResolvers<{ blocks: number; bfree: number; bavail: number }>();
      const { asked, sources } = toolbar({ statfs: () => disk.promise });
      const answer = read(sources);
      while (!asked.includes("/")) await Bun.sleep(1);
      pause();
      return { answer, goOn: () => disk.resolve({ blocks: 100, bfree: 40, bavail: 40 }) };
    };
    const alone = await acrossPause();
    alone.goOn();
    expect(await alone.answer).toStrictEqual(nothingOfNow);
    expect(ledger.of("toolbar")).toMatchObject({ times: 1, failures: 0, open: 0, lastOutcome: "part" });
    hold.set("host");
    expect(await read(toolbar().sources)).toStrictEqual({ pausedBy: "host", ageMs: null });
    hold.set(null);

    // Another request after the pause has read meanwhile: its figures are the newest.
    const older = await acrossPause();
    clock = 5_000;
    const newer = { ...WHOLE, cpu: { usage: 50 } };
    expect(await read(toolbar({ cpuUsage: async () => 50 }).sources)).toStrictEqual(newer);
    older.goOn();
    expect(await older.answer).toStrictEqual(nothingOfNow);
    clock = 9_000;
    hold.set("host");
    expect(await read(toolbar().sources)).toStrictEqual({ ...newer, pausedBy: "host", ageMs: 4_000 });
    hold.set(null);

    // What it asked for only after the end of the pause is of now.
    const usage = Promise.withResolvers<number>();
    const slow = toolbar({ cpuUsage: () => usage.promise });
    const begun = read(slow.sources);
    while (!slow.asked.includes("cpu")) await Bun.sleep(1);
    pause();
    usage.resolve(12.4);
    expect(await begun).toStrictEqual({ ...WHOLE, cpu: {} });
    expect(ledger.of("toolbar")).toMatchObject({ times: 4, failures: 0, open: 0, lastOutcome: "part" });
  });

  test("the list of all processes: failed with an error, without a line and when it cannot be started", async () => {
    const program = (text: string, exitCode: number | Promise<number>) => () => ({
      stdout: new Response(text).body!,
      exited: Promise.resolve(exitCode),
    });
    const ledger = counted();
    const count = () => ledger.of("process-list");
    let exit!: (code: number) => void;
    const asked = served.takeProcessSnapshot(program("1 0 init\n7 1 sh -l\n", new Promise((resolve) => (exit = resolve))));
    await Bun.sleep(1);
    // It has no time limit: it is open for as long as it runs.
    expect(count()).toMatchObject({ times: 0, open: 1 });
    exit(0);
    expect([...(await asked).argsByPid]).toEqual([[1, "init"], [7, "sh -l"]]);
    expect(count()).toMatchObject({ times: 1, failures: 0, open: 0, lastOutcome: "whole" });
    // The callers get what they got before.
    expect((await served.takeProcessSnapshot(program("1 0 init\n", 1))).argsByPid.size).toBe(1);
    expect(count()).toMatchObject({ times: 2, failures: 1 });
    expect((await served.takeProcessSnapshot(program("", 0))).argsByPid.size).toBe(0);
    expect(count()).toMatchObject({ times: 3, failures: 2 });
    const broken = () => {
      throw new Error("no such program");
    };
    await expect(served.takeProcessSnapshot(broken)).rejects.toThrow("no such program");
    expect(count()).toMatchObject({ times: 4, failures: 3, open: 0 });
  });

  test("the empty table that a held list of terminals has makes the tree of a pane not known, and clears no agent", async () => {
    const pane = 4_321;
    const treeIn = (table: ReturnType<typeof parseProcessTable>) => served.readPaneProcessTree(pane, Promise.resolve(table));
    const held = await treeIn(served.NO_PROCESSES);
    expect(held).toBeNull();
    // One sample without the agent was counted; another one that is known would clear it.
    const agentAfter = (processTree: string[] | null) =>
      inferTmuxRuntimeState({
        paneCurrentCommand: "bash",
        processTree,
        capture: "> \n",
        previousCapture: "> \n",
        previousState: { running: false, lastExitCode: null, agentName: "claude", agentState: "thinking", agentMissedSamples: 1 },
        hasUserPrompted: true,
      });
    expect(agentAfter(held)).toMatchObject({ agentName: "claude", agentMissedSamples: 1 });
    const known = await treeIn(parseProcessTable(`${pane} 1 -bash\n`));
    expect(known).toEqual(["-bash"]);
    expect(agentAfter(known).agentName).toBeNull();
    // A list that failed is not known either.
    expect(await served.readPaneProcessTree(pane, Promise.reject(new Error("no such program")))).toBeNull();
  });

  test("the server's monitor lends its ledger from its start to its stop, and not when its start failed", async () => {
    const isCounted = () => countHostRead("toolbar") !== null;
    const unstarted = (): HostMonitor => ({ ...fakeMonitor().monitor, start: nothing });
    const stop = served.runHostMonitor(fakeMonitor().monitor, createHostReadsLedger());
    await Bun.sleep(1);
    expect(isCounted()).toBe(true);
    await stop();
    expect(isCounted()).toBe(false);
    await served.runHostMonitor(fakeMonitor("off").monitor, createHostReadsLedger())();
    expect(isCounted()).toBe(false);

    served.runHostMonitor(unstarted(), createHostReadsLedger());
    await Bun.sleep(1);
    expect(isCounted()).toBe(false);

    // Neither the failed start nor the stop of an older one takes the ledger of a newer one away.
    const stopOlder = served.runHostMonitor(unstarted(), createHostReadsLedger());
    const newer = createHostReadsLedger();
    const stopNewer = served.runHostMonitor(fakeMonitor().monitor, newer);
    await Bun.sleep(1);
    await stopOlder();
    countHostRead("toolbar")!.end("whole");
    expect(newer.of("toolbar").times).toBe(1);
    await stopNewer();
    expect(isCounted()).toBe(false);
  });

  test("without the tmux back end there is no own tmux server, no list of operators and no look for their alerts", () => {
    expect(served.hostDeckTermParts()).toEqual({ tmux: false, operators: false, operatorAlerts: false });
  });
});

describe("the pause from the host, before the server listens", () => {
  /** A state folder with what an earlier process left, and the lines that the start wrote. */
  async function start(mode: HostMonitorMode, isFileSet: boolean, prepare?: (stateFile: string) => Promise<unknown>) {
    const dir = await mkdtemp(join(workDir, "pause-"));
    const stateFile = join(dir, HOST_READER_STATE_FILE);
    await (prepare ?? ((path: string) => writeFile(path, '{ "pausedByFile": true }\n')))(stateFile);
    const hold = createHostHold();
    const lines: string[] = [];
    const take = (line: unknown) => void lines.push(String(line));
    const spies = [spyOn(console, "log").mockImplementation(take), spyOn(console, "error").mockImplementation(take)];
    try {
      served.startHostPause(dir, mode, isFileSet ? join(dir, "quiet") : null, hold);
    } finally {
      for (const spy of spies) spy.mockRestore();
    }
    return { dir, held: hold.why(), isStateLeft: existsSync(stateFile), lines };
  }

  test.each(["auto", "synthetic"] as const)("with a pause file reads are held until the first look: %s", async (mode) => {
    expect(await start(mode, true)).toMatchObject({ held: "first-look", isStateLeft: false, lines: [] });
  });

  test("without one nothing is held, and what an earlier process left goes too", async () => {
    expect(await start("auto", false)).toMatchObject({ held: null, isStateLeft: false, lines: [] });
    expect(await start("off", false)).toMatchObject({ held: null, isStateLeft: false, lines: [] });
  });

  test("with the monitor off nothing is held, and the log says so once", async () => {
    expect(await start("off", true)).toMatchObject({
      held: null,
      isStateLeft: false,
      lines: [
        "[host-monitor] a pause file is set, but the host monitor is off: nobody looks at it, and it pauses nothing.",
      ],
    });
  });

  test("an old state file that cannot be removed is one line in the log, without a path", async () => {
    // A folder in its place cannot be removed as a file.
    const { dir, held, isStateLeft, lines } = await start("auto", true, (stateFile) => mkdir(stateFile));
    expect([held, isStateLeft, lines.length]).toEqual(["first-look", true, 1]);
    expect(lines[0]).not.toContain(dir);
  });
});

describe("before the first owner exists", () => {
  test("the development mode reads the summary", async () => {
    process.env.DECKTERM_LEGACY_NO_BOOTSTRAP = "1";
    const { status, body } = await getSummary();
    expect(status).toBe(200);
    expect(body).toEqual(summaryWith(true));
  });

  test("the development mode reads the history", async () => {
    process.env.DECKTERM_LEGACY_NO_BOOTSTRAP = "1";
    const { status, body } = await getHistory();
    expect(status).toBe(200);
    expect(body).toEqual(HISTORY);
  });

  // Not the answer of a server without the monitor: the page would stop asking
  // for good, seconds before its reader becomes the first owner.
  test("without the development mode the summary asks to be asked again, with no audit row", async () => {
    const { status, body, audit } = await getSummary();
    expect(status).toBe(503);
    expect(body).toEqual({ error: "DeckTerm setup is not finished" });
    expect(audit).toEqual([]);
    expect(fake.calls.summary).toEqual([]);
  });

  test("a monitor that is off says so before there is an owner too", async () => {
    useFake("off");
    const { status, body } = await getSummary();
    expect(status).toBe(200);
    expect(body).toEqual({ enabled: false });
  });

  test("without the development mode the history is refused: bootstrap_required", async () => {
    const { status, body } = await getHistory();
    expect(status).toBe(403);
    expect(body.reason).toBe("bootstrap_required");
    expect(fake.calls.history).toEqual([]);
  });

  test("and so is a span of it", async () => {
    const { status, body } = await getSpan();
    expect([status, body.reason]).toEqual([403, "bootstrap_required"]);
    expect(fake.calls.historySpan).toEqual([]);
  });

  test("and so are the runs", async () => {
    const { status, body } = await getRuns();
    expect(status).toBe(403);
    expect(body.reason).toBe("bootstrap_required");
    expect(fake.calls.runs).toEqual([]);
  });

  test("and one run", async () => {
    const { status, body } = await getRun();
    expect(status).toBe(403);
    expect(body.reason).toBe("bootstrap_required");
    expect(fake.calls.run).toEqual([]);
  });

  test("and the events", async () => {
    const { status, body } = await getEvents();
    expect(status).toBe(403);
    expect(body.reason).toBe("bootstrap_required");
    expect(fake.calls.events).toEqual([]);
  });

  test("and the energy", async () => {
    const { status, body } = await getEnergy();
    expect(status).toBe(403);
    expect(body.reason).toBe("bootstrap_required");
    expect(fake.calls.energy).toEqual([]);
  });

  test("and what the monitor reads, now and between two times", async () => {
    for (const query of ["", "?fromS=1000&toS=4600"]) {
      const { status, body } = await getReads(query);
      expect([status, body.reason]).toEqual([403, "bootstrap_required"]);
    }
    expect(fake.calls.reads).toEqual([]);
  });
});

describe("with an owner", () => {
  beforeAll(async () => {
    const token = (await readFile(join(stateDir, "bootstrap-token"), "utf8")).trim();
    const res = await app.fetch(
      new ApiRequest("http://deckterm.test/api/bootstrap", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ token }),
      }),
    );
    if (res.status !== 200) throw new Error(`bootstrap failed: ${res.status}`);
  });

  describe.each([
    ["no monitor", () => setHostMonitorForTests(null)],
    ["a monitor that is off", () => useFake("off")],
  ] as const)("%s", (_name, arrange) => {
    beforeEach(() => arrange());

    test("the summary answers only that it is not enabled", async () => {
      const { status, body } = await getSummary();
      expect(status).toBe(200);
      expect(body).toEqual({ enabled: false });
    });

    test("the history, the runs, the events and the energy answer 404", async () => {
      expect((await getHistory()).status).toBe(404);
      expect((await getRuns()).status).toBe(404);
      expect((await getEvents()).status).toBe(404);
      const energy = await getEnergy();
      expect([energy.status, energy.body]).toEqual([404, { error: "The host monitor is off on this server." }]);
    });

    test("a span of the history answers 404, also one that would be refused", async () => {
      for (const query of [undefined, "?keys=gpus.util&fromS=1000"]) expect((await getSpan(query)).status).toBe(404);
      expect(fake.calls.historySpan).toEqual([]);
    });

    test("one run answers 404, which is not the word for a run that is not kept", async () => {
      for (const query of ["?ref=3f9a0c51d2e7", "?ref=wrong"]) {
        const { status, body } = await getRun(query);
        expect([status, body]).toEqual([404, { error: "The host monitor is off on this server." }]);
      }
      expect(fake.calls.run).toEqual([]);
    });

    test("what is read answers 404, also between two times that would be refused", async () => {
      for (const query of ["", "?fromS=1000&toS=4600", "?fromS=1000"]) {
        const { status, body } = await getReads(query);
        expect([status, body]).toEqual([404, { error: "The host monitor is off on this server." }]);
      }
      expect(fake.calls.reads).toEqual([]);
    });

    test("the quiet switch answers 404 and flips nothing", async () => {
      expect((await postQuiet()).status).toBe(404);
      expect(fake.calls.setQuiet).toEqual([]);
    });
  });

  describe("who may read", () => {
    test("the owner reads the summary, may flip the switch, and leaves no audit row", async () => {
      const { status, body, audit } = await getSummary();
      expect(status).toBe(200);
      expect(body).toEqual(summaryWith(true));
      expect(fake.calls.summary).toEqual([{ mayQuiet: true }]);
      expect(audit).toEqual([]);
    });

    test("who holds the cards and what their engines do is told to those who may read, and to nobody else", async () => {
      // The real monitor with its example provider, in the busy part of a cycle.
      const at = SYNTHETIC_CYCLE_MS * 1_000 + 10 * 60_000;
      const monitor = createHostMonitor({
        mode: "synthetic",
        intervalMs: 5_000,
        stateDir: await mkdtemp(join(workDir, "monitor-")),
        now: () => at,
      });
      await monitor.start();
      setHostMonitorForTests(monitor);
      try {
        const holders = { atMs: at, list: syntheticHolders(at) };
        expect(holders.list.map((holder) => holder.engine)).toEqual(["vLLM", "llama.cpp", null]);
        const engines = syntheticEngineFigures(holders);
        expect(engines).toHaveLength(1);
        expect((await getSummary()).body).toMatchObject({ holders, engines });
        await actingAs({ role: "admin" }, async () => {
          expect((await getSummary()).body).toMatchObject({ holders, engines });
        });
        await actingAs({ role: "member" }, async () => {
          expect((await getSummary()).body).toEqual({ enabled: false });
        });
        await actingAs({ role: "admin", disabled: true }, async () => {
          const { status, body } = await getSummary();
          expect([status, body.reason, body.holders, body.engines]).toEqual([403, "user_disabled", undefined, undefined]);
        });
      } finally {
        await monitor.stop();
      }
    });

    test("how full the disks are and what goes over them is told to those who may read, and to nobody else", async () => {
      // While the example model loads.
      const at = SYNTHETIC_CYCLE_MS * 1_000 + 4 * 60_000;
      const monitor = createHostMonitor({
        mode: "synthetic",
        intervalMs: 5_000,
        stateDir: await mkdtemp(join(workDir, "monitor-")),
        now: () => at,
      });
      await monitor.start();
      setHostMonitorForTests(monitor);
      try {
        const told = { volumes: syntheticVolumes(at), host: syntheticFlows(at) };
        expect(told.volumes.list).toHaveLength(3);
        const keys = "host.disk.read,host.net.sent,host.vol.data.fill";
        const history = () => getHistory(`?keys=${keys}&rangeS=300`);
        expect((await getSummary()).body).toMatchObject(told);
        const { status, body } = await history();
        expect(status).toBe(200);
        expect(body.series.map((line: any) => [line.key, line.kind, line.top])).toEqual([
          ["host.disk.read", "bytesPerS", null],
          ["host.net.sent", "bytesPerS", null],
          ["host.vol.data.fill", "percent", 100],
        ]);
        for (const { avg } of body.series) expect(avg.at(-1)).toBeGreaterThan(0);
        await actingAs({ role: "admin" }, async () => {
          expect((await getSummary()).body).toMatchObject(told);
        });
        await actingAs({ role: "member" }, async () => {
          expect((await getSummary()).body).toEqual({ enabled: false });
          expect((await history()).status).toBe(403);
        });
      } finally {
        await monitor.stop();
      }
    });

    test("who uses the server is told to those who may read, and to nobody else; switched off to nobody", async () => {
      const at = SYNTHETIC_CYCLE_MS * 1_000 + 10 * 60_000;
      const start = async (groups: "auto" | "off") => {
        const monitor = createHostMonitor({
          mode: "synthetic",
          groups,
          intervalMs: 5_000,
          stateDir: await mkdtemp(join(workDir, "monitor-")),
          now: () => at,
        });
        await monitor.start();
        setHostMonitorForTests(monitor);
        return monitor;
      };
      const monitor = await start("auto");
      try {
        const { list, ...told } = toldGroups(syntheticGroups(at));
        const containers = syntheticHolders(at).flatMap(({ container }) => container ?? []);
        expect(containers).toHaveLength(2);
        expect(list.map((group) => group.label)).toEqual([...containers, "dev", "lab", "web.service", "docker.service"]);
        const history = () => getHistory("?keys=group.account-dev.cpu,group.containers.mem&rangeS=300");
        const read = async () => {
          const { body } = await getSummary();
          expect(body.groups).toMatchObject({ list, ...told });
          expect(body.groups.recorded).toEqual([
            { family: "containers", label: "Containers" },
            { family: "account-dev", label: "dev" },
            { family: "account-lab", label: "lab" },
            { family: "unit-web-service", label: "web.service" },
            { family: "unit-docker-service", label: "docker.service" },
          ]);
          const { series } = (await history()).body;
          expect(series.map((line: any) => [line.key, line.kind, line.top])).toEqual([
            ["group.account-dev.cpu", "processors", null],
            ["group.containers.mem", "bytes", null],
          ]);
          for (const { avg } of series) expect(avg.at(-1)).toBeGreaterThan(0);
        };
        await read();
        await actingAs({ role: "admin" }, read);
        await actingAs({ role: "member" }, async () => {
          expect((await getSummary()).body).toEqual({ enabled: false });
          expect((await history()).status).toBe(403);
        });
      } finally {
        await monitor.stop();
      }
      const off = await start("off");
      try {
        expect((await getSummary()).body.groups).toBeNull();
      } finally {
        await off.stop();
      }
    });

    test("the server's health is told to those who may read, and to nobody else; switched off to nobody", async () => {
      const at = SYNTHETIC_CYCLE_MS * 1_000 + 10 * 60_000;
      const start = async (health: "auto" | "off") => {
        const monitor = createHostMonitor({
          mode: "synthetic",
          health,
          intervalMs: 5_000,
          stateDir: await mkdtemp(join(workDir, "monitor-")),
          now: () => at,
        });
        await monitor.start();
        setHostMonitorForTests(monitor);
        return monitor;
      };
      const monitor = await start("auto");
      try {
        const history = () => getHistory("?keys=health.temp.cpu,health.pressure.io.some&rangeS=300");
        const read = async () => {
          expect((await getSummary()).body.health).toEqual(syntheticHealth(at));
          const { series } = (await history()).body;
          expect(series.map((line: any) => [line.key, line.kind, line.top])).toEqual([
            ["health.temp.cpu", "celsius", null],
            ["health.pressure.io.some", "percent", 100],
          ]);
          for (const { avg } of series) expect(avg.at(-1)).toBeGreaterThan(0);
        };
        await read();
        await actingAs({ role: "admin" }, read);
        await actingAs({ role: "member" }, async () => {
          expect((await getSummary()).body).toEqual({ enabled: false });
          expect((await history()).status).toBe(403);
        });
      } finally {
        await monitor.stop();
      }
      const off = await start("off");
      try {
        expect((await getSummary()).body.health).toBeNull();
      } finally {
        await off.stop();
      }
    });

    test("the owner reads the history and leaves no audit row", async () => {
      const { status, body, audit } = await getHistory();
      expect(status).toBe(200);
      expect(body).toEqual(HISTORY);
      expect(audit).toEqual([]);
    });

    test("the runs of the example cards are told to the owner and to an administrator, with no audit row", async () => {
      // The real monitor with its example provider. Its clock and its timers are
      // the test's: one whole cycle and the busy part of the next go by at once.
      let now = SYNTHETIC_CYCLE_MS * 1_000;
      const end = now + SYNTHETIC_CYCLE_MS + 10 * 60_000;
      let nextId = 1;
      const timers = new Map<number, { at: number; fn: () => void }>();
      const monitor = createHostMonitor({
        mode: "synthetic",
        intervalMs: 5_000,
        stateDir: await mkdtemp(join(workDir, "monitor-")),
        now: () => now,
        setTimer: (fn, ms) => {
          timers.set(nextId, { at: now + ms, fn });
          return nextId++;
        },
        clearTimer: (id) => void timers.delete(id as number),
      });
      await monitor.start();
      for (;;) {
        const [id, timer] = [...timers].sort((a, b) => a[1].at - b[1].at)[0]!;
        if (timer.at > end) break;
        timers.delete(id);
        now = timer.at;
        timer.fn();
      }
      setHostMonitorForTests(monitor);
      const owners = async () => {
        const { status, body, audit } = await getRuns("?rangeS=1800");
        expect(status).toBe(200);
        expect(audit).toEqual([]);
        expect(body).toMatchObject({
          fromS: end / 1000 - 1800,
          toS: end / 1000,
          truncated: false,
          unknown: [],
        });
        expect(body.runs.map((run: any) => [run.engine, run.cards, run.endedAtS === null])).toEqual([
          ["vLLM", [0, 1], false],
          ["llama.cpp", [2], false],
          [null, [3], false],
          ["vLLM", [0, 1], true],
          ["llama.cpp", [2], true],
          [null, [3], true],
        ]);
        // Each with its steady part, in the minutes in which the example serves; null while it goes on.
        const servesFromS = SYNTHETIC_CYCLE_MS + 5 * 60;
        const figures = { fromS: servesFromS + 60, toS: servesFromS + 600, coveredS: 540, utilPercent: expect.any(Number) };
        const steady = { ...figures, powerW: expect.any(Number), hottestC: expect.any(Number), shared: false };
        const [engine, other] = [{ tokensOutPerS: expect.any(Number), tokensCoveredS: 540 }, { tokensOutPerS: null, tokensCoveredS: null }];
        expect(body.runs.map((run: any) => run.steady)).toEqual([
          { ...steady, ...engine },
          { ...steady, ...other },
          { ...steady, ...other },
          null,
          null,
          null,
        ]);
        // The example harness has a record for each run of the first engine.
        // Only the first sample of the server came: the timer of the others is not the test's.
        expect(body.records).toEqual({ readAtS: SYNTHETIC_CYCLE_MS, incomplete: false });
        const record = { axis: "batch-size", final: true, valid: true, numbers: [{ name: "tokens_per_s" }, { name: "first_token_s" }] };
        expect(body.runs.map((run: any) => run.record)).toMatchObject([
          { ...record, label: "8-00", value: "8", reference: true }, null, null,
          { ...record, label: "16-00", value: "16", reference: false }, null, null,
        ]);
        // Two others are known from their records alone, from before these runs.
        expect([body.recorded, body.recordedTruncated]).toEqual([[], false]);
        const day = await getRuns("?rangeS=86400");
        expect([day.status, day.audit, day.body.recordedTruncated]).toEqual([200, [], false]);
        const ref = expect.stringMatching(/^[0-9a-f]{12}$/);
        const alone = { id: expect.stringMatching(/^r:c:[0-9a-f]{12}$/), ref, startedAtS: expect.any(Number), endedAtS: expect.any(Number) };
        expect(day.body.recorded).toEqual([true, false].map((valid) => ({
          ...alone,
          container: expect.stringMatching(/^[0-9a-f]{12}$/),
          record: expect.objectContaining({ axis: "batch-size", valid }),
        })));
        // Each of them by its reference, as the list has it.
        const shape = { toS: end / 1000, truncated: false, records: body.records, recordedTruncated: false, unique: true };
        for (const run of body.runs) {
          const one = await getRun(`?ref=${run.ref}`);
          expect([one.status, one.audit]).toEqual([200, []]);
          expect(one.body).toEqual({ ...shape, fromS: run.firstSeenS, runs: [run], recorded: [], unknown: [] });
        }
        for (const run of day.body.recorded) {
          const one = await getRun(`?ref=${run.ref}`);
          expect([one.status, one.audit]).toEqual([200, []]);
          // The monitor began after them: who held the cards before that was not read.
          const unknown = [{ fromS: run.startedAtS, toS: SYNTHETIC_CYCLE_MS }];
          expect(one.body).toEqual({ ...shape, fromS: run.startedAtS, runs: [], recorded: [run], unknown });
        }
        const none = await getRun("?ref=0123456789ab");
        expect([none.status, none.audit]).toEqual([200, []]);
        expect(none.body).toEqual({ ...shape, fromS: shape.toS, runs: [], recorded: [], unknown: [] });
      };
      try {
        await owners();
        await actingAs({ role: "admin" }, owners);
      } finally {
        await monitor.stop();
      }
    });

    test("a run says whether another one held its cards in its steady part, also one that ended before the range", async () => {
      const at = SYNTHETIC_CYCLE_MS * 1_000;
      const minutesAgo = (minutes: number) => at / 1000 - minutes * 60;
      const ended = (id: string, card: number, from: number, to: number, steady: HostRun["steady"]): HostRun => ({
        ...{ id, kind: "container", container: id, account: "dev", own: false, program: "vllm", enginePort: null },
        ...{ engine: "vLLM", model: "example-org/example-model", settings: [], cards: [card], startedAtS: null },
        ...{ firstSeenS: minutesAgo(from), lastSeenS: minutesAgo(to), endedAtS: minutesAgo(to), endedUnseen: false },
        ...{ peakMemoryBytes: null, usage: null, steady },
      });
      const part = {
        ...{ fromS: minutesAgo(80), toS: minutesAgo(10), coveredS: 4_200, utilPercent: 90, powerW: 300, hottestC: 70 },
        ...{ tokensOutPerS: null, tokensCoveredS: null },
      };
      const monitor = createHostMonitor({
        mode: "synthetic",
        intervalMs: 5_000,
        stateDir: await mkdtemp(join(workDir, "monitor-")),
        now: () => at,
        createStore: (opts) => {
          const store = createHostMonitorStore(opts);
          const runs = [ended("c:a", 0, 90, 5, part), ended("c:b", 0, 70, 60, null), ended("c:c", 1, 90, 5, part)];
          store.saveRuns({ runs, unread: [], listAtMs: at });
          return store;
        },
      });
      await monitor.start();
      setHostMonitorForTests(monitor);
      try {
        const saved = async (rangeS: number) => {
          const { body } = await getRuns(`?rangeS=${rangeS}`);
          const runs = body.runs.filter((run: any) => run.id.startsWith("c:") && run.id.length === 3);
          return Object.fromEntries(runs.map((run: any) => [run.id, run.steady]));
        };
        const told = { "c:a": { ...part, shared: true }, "c:c": { ...part, shared: false } };
        expect(await saved(1_800)).toEqual(told);
        expect(await saved(7_200)).toEqual({ ...told, "c:b": null });
      } finally {
        await monitor.stop();
      }
    });

    test("a member and a turned-off administrator are refused the runs, with one audit row", async () => {
      for (const [change, reason] of [
        [{ role: "member" }, "missing_role"],
        [{ role: "admin", disabled: true }, "user_disabled"],
      ] as const) {
        await actingAs(change, async () => {
          const { status, body, audit } = await getRuns();
          expect(status).toBe(403);
          expect(body.reason).toBe(reason);
          expect(audit).toEqual([refusedRead(reason)]);
        });
      }
      expect(fake.calls.runs).toEqual([]);
    });

    test("one run is told to the owner and to an administrator, with no audit row", async () => {
      const read = async () => {
        const { status, body, audit } = await getRun();
        expect([status, body, audit]).toEqual([200, ONE_RUN, []]);
      };
      await read();
      await actingAs({ role: "admin" }, read);
      expect(fake.calls.run).toEqual(["3f9a0c51d2e7", "3f9a0c51d2e7"]);
    });

    test("a member and a turned-off administrator are refused one run, with one audit row", async () => {
      for (const [change, reason] of [
        [{ role: "member" }, "missing_role"],
        [{ role: "admin", disabled: true }, "user_disabled"],
      ] as const) {
        await actingAs(change, async () => {
          // Whether it is a reference at all is not told either, and it is not written down.
          for (const query of ["?ref=3f9a0c51d2e7", "?ref=wrong"]) {
            disabledPersonPace.reset();
            const { status, body, audit } = await getRun(query);
            expect([status, body.reason]).toEqual([403, reason]);
            expect(audit).toEqual([refusedRead(reason)]);
          }
        });
      }
      expect(fake.calls.run).toEqual([]);
    });

    test("the events are told to the owner and to an administrator, with no audit row", async () => {
      const read = async () => {
        const { status, body, audit } = await getEvents();
        expect([status, body, audit]).toEqual([200, EVENTS, []]);
      };
      await read();
      await actingAs({ role: "admin" }, read);
    });

    test("a member and a turned-off administrator learn nothing of them, with one audit row", async () => {
      for (const [change, reason] of [
        [{ role: "member" }, "missing_role"],
        [{ role: "admin", disabled: true }, "user_disabled"],
      ] as const) {
        await actingAs(change, async () => {
          const { status, body, audit } = await getEvents();
          expect([status, body.reason]).toEqual([403, reason]);
          expect(audit).toEqual([refusedRead(reason)]);
          const summary = await getSummary();
          if (reason === "user_disabled") expect([summary.status, summary.body.reason]).toEqual([403, reason]);
          else expect(summary.body).toEqual({ enabled: false });
        });
      }
      expect(fake.calls.events).toEqual([]);
    });

    test("the energy is told to the owner and to an administrator, with no audit row", async () => {
      const [fromS, toS] = hourEdges();
      const read = async () => {
        const { status, body, audit } = await getEnergy(`?edges=${fromS},${toS}&cards=0,2`);
        expect([status, body, audit]).toEqual([200, ENERGY, []]);
      };
      await read();
      await actingAs({ role: "admin" }, read);
      expect((await getEnergy(`?edges=${fromS},${toS}`)).status).toBe(200);
      const edges = [fromS, toS];
      expect(fake.calls.energy).toEqual([{ edges, cards: [0, 2] }, { edges, cards: [0, 2] }, { edges, cards: [] }]);
    });

    test("the energy of the example cards, read all the time up to now, is whole", async () => {
      // The real monitor with its example provider; its clock is the test's, close to the
      // real one, by which the route judges the edges.
      const start = Math.floor(Date.now() / SYNTHETIC_CYCLE_MS) * SYNTHETIC_CYCLE_MS - SYNTHETIC_CYCLE_MS;
      let now = start;
      let nextId = 1;
      const timers = new Map<number, { at: number; fn: () => void }>();
      const monitor = createHostMonitor({
        mode: "synthetic",
        intervalMs: 5_000,
        stateDir: await mkdtemp(join(workDir, "monitor-")),
        now: () => now,
        setTimer: (fn, ms) => {
          timers.set(nextId, { at: now + ms, fn });
          return nextId++;
        },
        clearTimer: (id) => void timers.delete(id as number),
      });
      await monitor.start();
      for (;;) {
        const [id, timer] = [...timers].sort((a, b) => a[1].at - b[1].at)[0]!;
        if (timer.at > start + 15 * 60_000) break;
        timers.delete(id);
        now = timer.at;
        timer.fn();
      }
      now = start + 15 * 60_000;
      setHostMonitorForTests(monitor);
      try {
        const [fromS, atS] = [start / 1000, now / 1000];
        const { status, body } = await getEnergy(`?edges=${fromS},${fromS + 600},${fromS + 3_600}&cards=0,3`);
        expect(status).toBe(200);
        expect(body.stretches.map((stretch: any) => [stretch.fromS, stretch.toS, stretch.all.whole])).toEqual([
          [fromS, fromS + 600, true],
          [fromS + 600, atS, true],
        ]);
        for (const { all } of body.stretches) {
          expect(all.energyWh).toBeGreaterThan(0);
          expect(all.energyWh).toBeLessThan(body.all.energyWh);
        }
        expect(body.all).toMatchObject({ lengthS: 900, whole: true });
        expect(body.cards.map((card: any) => card.index)).toEqual([0, 3]);
        for (const { energyWh } of body.cards) {
          expect(energyWh).toBeGreaterThan(0);
          expect(energyWh).toBeLessThan(body.all.energyWh);
        }
      } finally {
        await monitor.stop();
      }
    });

    test("a member and a turned-off administrator are refused the energy, with one audit row", async () => {
      for (const [change, reason] of [
        [{ role: "member" }, "missing_role"],
        [{ role: "admin", disabled: true }, "user_disabled"],
      ] as const) {
        await actingAs(change, async () => {
          // Refused before the query is looked at.
          for (const query of [undefined, "?edges=nonsense"]) {
            disabledPersonPace.reset();
            const { status, body, audit } = await getEnergy(query);
            expect([status, body.reason]).toEqual([403, reason]);
            expect(audit).toEqual([refusedRead(reason)]);
          }
        });
      }
      expect(fake.calls.energy).toEqual([]);
    });

    test("an energy request that asks for something else is a 400 with a short reason", async () => {
      const [fromS, toS] = hourEdges();
      for (const [query, error] of [
        ["", "invalid_edges"],
        [`?edges=${toS},${fromS}`, "invalid_edges"],
        [`?edges=${fromS - 40 * 86_400},${toS}`, "invalid_edges"],
        [`?edges=${fromS},${toS}&cards=0,0`, "invalid_cards"],
        [`?edges=${fromS},${toS}&cards=gpu.0`, "invalid_cards"],
      ]) {
        const { status, body, audit } = await getEnergy(query);
        expect([query, status, body, audit]).toEqual([query, 400, { error }, []]);
      }
      expect(fake.calls.energy).toEqual([]);
    });

    test("what the monitor reads is told to the owner and to an administrator, with no audit row", async () => {
      const read = async () => {
        const now = await getReads();
        expect([now.status, now.body, now.audit]).toEqual([200, READS, []]);
        const window = await getReads("?fromS=1000&toS=4600");
        expect([window.status, window.body, window.audit]).toEqual([200, READS_WINDOW, []]);
      };
      await read();
      await actingAs({ role: "admin" }, read);
      const both = ["now", { fromS: 1_000, toS: 4_600 }] as const;
      expect(fake.calls.reads).toEqual([...both, ...both]);
    });

    test("a member and a turned-off administrator are refused what is read, with one audit row for each request", async () => {
      for (const [change, reason] of [
        [{ role: "member" }, "missing_role"],
        [{ role: "admin", disabled: true }, "user_disabled"],
      ] as const) {
        await actingAs(change, async () => {
          // Refused before the times are looked at.
          for (const query of ["", "?fromS=1000&toS=4600", "?fromS=nonsense"]) {
            disabledPersonPace.reset();
            const { status, body, audit } = await getReads(query);
            expect([status, body.reason]).toEqual([403, reason]);
            expect(audit).toEqual([refusedRead(reason)]);
          }
        });
      }
      expect(fake.calls.reads).toEqual([]);
    });

    test("the answers of a real monitor name no path, command, account, port or device, and asking any route changes no count", async () => {
      // The real monitor with its example provider; its clock stands still while the routes are asked.
      let now = SYNTHETIC_CYCLE_MS * 1_000;
      const end = now + 10 * 60_000;
      let nextId = 1;
      const timers = new Map<number, { at: number; every: number | null; fn: () => void }>();
      const add = (fn: () => void, ms: number, every: number | null) => {
        timers.set(nextId, { at: now + ms, every, fn });
        return nextId++;
      };
      const drop = (id: unknown) => void timers.delete(id as number);
      const monitor = createHostMonitor({
        mode: "synthetic",
        groups: "auto",
        health: "auto",
        intervalMs: 5_000,
        stateDir: await mkdtemp(join(workDir, "monitor-")),
        now: () => now,
        setTimer: (fn, ms) => add(fn, ms, null),
        clearTimer: drop,
        setRepeat: (fn, ms) => add(fn, ms, ms),
        clearRepeat: drop,
      });
      await monitor.start();
      for (;;) {
        const [id, timer] = [...timers].sort((a, b) => a[1].at - b[1].at)[0]!;
        if (timer.at > end) break;
        now = timer.at;
        if (timer.every === null) timers.delete(id);
        else timer.at += timer.every;
        timer.fn();
      }
      now = end;
      setHostMonitorForTests(monitor);
      try {
        const [fromS, toS] = [end / 1000 - 600, end / 1000];
        const both = async () => [await getReads(), await getReads(`?fromS=${fromS}&toS=${toS}`)] as const;
        const [reads, window] = await both();
        expect([reads.status, window.status]).toEqual([200, 200]);
        expect(Object.keys(reads.body).sort()).toEqual(Object.keys(READS).sort());
        expect(Object.keys(window.body).sort()).toEqual(Object.keys(READS_WINDOW).sort());
        for (const read of reads.body.reads) expect(Object.keys(read).sort()).toEqual(Object.keys(READS.reads[0]!).sort());
        for (const read of window.body.reads) expect(Object.keys(read).sort()).toEqual(Object.keys(READS_WINDOW.reads[0]!).sort());
        expect(reads.body).toMatchObject({ example: true, cardReader: null });
        expect(window.body).toMatchObject({ fromS, toS, stepS: 60, sampledS: 600, readerStarts: 0, pauses: [], pausesToS: toS, pausesCut: false });
        const timesOf = (body: any, kind: string) => body.reads.find((read: any) => read.kind === kind).times;
        expect([timesOf(reads.body, "server"), timesOf(window.body, "server")]).toEqual([121, 120]);

        const told = JSON.stringify([reads.body, window.body]);
        const holders = syntheticHolders(end);
        expect(holders).toHaveLength(3);
        const names = [
          ...holders.flatMap(({ id, container, account, model, program }) => [id, container, account, model, program]),
          ...syntheticVolumes(end).list.map(({ mount }) => mount),
          ...syntheticHealth(end).temperatures.map(({ name }) => name),
          ...syntheticGroups(end).groups.map(({ label }) => label),
        ];
        for (const name of names) if (name !== null) expect([name, told.includes(name)]).toEqual([name, false]);

        const ref = (await getRuns()).body.runs[0].ref;
        for (let i = 0; i < 5; i++) {
          for (const { status } of [
            await getSummary(),
            await getHistory(),
            await getSpan(`?keys=gpus.util&fromS=${fromS}&toS=${toS}`),
            await getRuns(),
            await getRun(`?ref=${ref}`),
            await getEvents(),
            await getEnergy(),
            ...(await both()),
          ]) {
            expect(status).toBe(200);
          }
        }
        const [readsAfter, windowAfter] = await both();
        expect(readsAfter.body).toEqual(reads.body);
        expect(windowAfter.body).toEqual(window.body);
      } finally {
        await monitor.stop();
      }
    });

    test("an administrator reads the summary and may flip the switch", async () => {
      await actingAs({ role: "admin" }, async () => {
        const { status, body } = await getSummary();
        expect(status).toBe(200);
        expect(body).toEqual(summaryWith(true));
      });
    });

    test("an administrator reads the history", async () => {
      await actingAs({ role: "admin" }, async () => {
        const { status, body } = await getHistory();
        expect(status).toBe(200);
        expect(body).toEqual(HISTORY);
      });
    });

    test("a member's summary looks like a server without the monitor, with no audit row", async () => {
      await actingAs({ role: "member" }, async () => {
        const { status, body, audit } = await getSummary();
        expect(status).toBe(200);
        expect(body).toEqual({ enabled: false });
        expect(audit).toEqual([]);
        expect(fake.calls.summary).toEqual([]);
      });
    });

    test("a member is refused the history, with one audit row", async () => {
      await actingAs({ role: "member" }, async () => {
        const { status, body, audit } = await getHistory();
        expect(status).toBe(403);
        expect(body.reason).toBe("missing_role");
        expect(audit).toEqual([
          {
            actor: "anonymous",
            action: "host.read",
            decision: "deny",
            reason: "missing_role",
            resourceType: "host",
            data: {},
          },
        ]);
        expect(fake.calls.history).toEqual([]);
      });
    });

    test("a span of the history is told to the owner and to an administrator, with no audit row", async () => {
      const owner = await getSpan();
      expect([owner.status, owner.body, owner.audit]).toEqual([200, SPAN, []]);
      await actingAs({ role: "admin" }, async () => {
        const { status, body, audit } = await getSpan();
        expect([status, body, audit]).toEqual([200, SPAN, []]);
      });
    });

    test("a member and a turned-off administrator are refused a span, with one audit row", async () => {
      for (const [change, reason] of [
        [{ role: "member" }, "missing_role"],
        [{ role: "admin", disabled: true }, "user_disabled"],
      ] as const) {
        await actingAs(change, async () => {
          const { status, body, audit } = await getSpan();
          expect([status, body.reason]).toEqual([403, reason]);
          expect(audit).toEqual([refusedRead(reason)]);
        });
      }
      expect(fake.calls.historySpan).toEqual([]);
    });

    test("a member is refused the quiet switch, with one audit row", async () => {
      await actingAs({ role: "member" }, async () => {
        const { status, body, audit } = await postQuiet();
        expect(status).toBe(403);
        expect(body.reason).toBe("missing_role");
        expect(audit).toEqual([
          {
            actor: "anonymous",
            action: "host.quiet",
            decision: "deny",
            reason: "missing_role",
            resourceType: "host",
            data: { quiet: true },
          },
        ]);
        expect(fake.calls.setQuiet).toEqual([]);
      });
    });

    test("a turned-off administrator is told nothing by the summary", async () => {
      await actingAs({ role: "admin", disabled: true }, async () => {
        const { status, body } = await getSummary();
        expect([status, body.reason]).toEqual([403, "user_disabled"]);
        expect(fake.calls.summary).toEqual([]);
      });
    });

    test("a turned-off administrator is refused the history and the quiet switch", async () => {
      await actingAs({ role: "admin", disabled: true }, async () => {
        for (const refused of [await getHistory(), await postQuiet()]) {
          expect(refused.status).toBe(403);
          expect(refused.body.reason).toBe("user_disabled");
          expect(refused.audit.map((row) => [row.action, row.decision, row.reason])).toEqual([
            ["account.refused", "deny", "user_disabled"],
          ]);
        }
        expect(fake.calls.history).toEqual([]);
        expect(fake.calls.setQuiet).toEqual([]);
      });
    });
  });

  test("a refusal keeps its own reason in the answer and in the audit row", async () => {
    // A test-run cookie that does not parse: 403, and not for want of a sign-in.
    const headers = { "content-type": "application/json", cookie: "deckterm_e2e_run=invalid" };
    for (const [action, refused] of [
      ["host.read", await call(new ApiRequest("http://deckterm.test/api/host/history?keys=gpus.util", { headers }))],
      ["host.quiet", await call(new ApiRequest("http://deckterm.test/api/host/quiet", { ...quietInit('{"quiet":true}'), headers }))],
    ] as const) {
      expect(refused.status).toBe(403);
      expect(refused.body.reason).toBe("e2e_run_cookie_invalid");
      expect(refused.audit.map((row) => [row.actor, row.action, row.decision, row.reason])).toEqual([
        [null, action, "deny", "e2e_run_cookie_invalid"],
      ]);
    }
    expect(fake.calls.setQuiet).toEqual([]);
  });

  test("in the one-person tunnel mode a turned-off person is refused on every host route, and a login that is nobody's reads them as before", async () => {
    // The Setup decision refuses a turned-off person before the tunnel mode
    // lets the login in, and the host routes ask that same decision.
    const OFF = "former@example.com";
    const NOBODY = "guest@example.com";
    const offId = withDb(
      (db) =>
        createInvitedUser(db, {
          provider: "cloudflare_tunnel",
          issuer: "",
          subject: OFF,
          email: OFF,
          role: "admin",
        }).user.id,
    );
    withDb((db) => setUserDisabled(db, { userId: offId, disabled: true }));
    const as = (email: string, path: string, init: { method?: string; headers?: Record<string, string>; body?: string } = {}) =>
      call(
        new ApiRequest(`http://deckterm.test${path}`, {
          ...init,
          headers: { ...init.headers, "Cf-Access-Authenticated-User-Email": email },
        }),
      );
    const READS = [
      "/api/host/history?keys=gpus.util&rangeS=3600",
      "/api/host/history?keys=gpus.util&fromS=1000&toS=1110",
      "/api/host/runs?rangeS=3600",
      "/api/host/run?ref=3f9a0c51d2e7",
      "/api/host/events?rangeS=3600",
      `/api/host/energy?edges=${hourEdges()}&cards=0`,
      "/api/host/reads",
    ];
    process.env.DECKTERM_PUBLISH_MODE = "cloudflare-tunnel";
    try {
      const summary = await as(OFF, "/api/host/summary");
      expect([summary.status, summary.body.reason]).toEqual([403, "user_disabled"]);
      expect(summary.audit.map((row) => [row.action, row.decision, row.reason])).toEqual([
        ["account.refused", "deny", "user_disabled"],
      ]);
      for (const path of READS) {
        const refused = await as(OFF, path);
        expect([path, refused.status, refused.body.reason]).toEqual([path, 403, "user_disabled"]);
        // All refused reads of a person share the one row above.
        expect(refused.audit).toEqual([]);
      }
      const quiet = await as(OFF, "/api/host/quiet", quietInit('{"quiet":true}'));
      expect([quiet.status, quiet.body.reason]).toEqual([403, "user_disabled"]);
      expect(quiet.audit.map((row) => [row.action, row.decision, row.reason])).toEqual([
        ["account.refused", "deny", "user_disabled"],
      ]);
      expect(fake.calls).toMatchObject({
        summary: [],
        history: [],
        historySpan: [],
        runs: [],
        run: [],
        events: [],
        energy: [],
        reads: [],
        setQuiet: [],
      });

      const nobody = await as(NOBODY, "/api/host/summary");
      expect([nobody.status, nobody.body.enabled]).toEqual([200, true]);
      expect((await as(NOBODY, READS[0]!)).status).toBe(200);
    } finally {
      delete process.env.DECKTERM_PUBLISH_MODE;
      withDb((db) => setUserDisabled(db, { userId: offId, disabled: false }));
    }
  });

  describe("the quiet switch", () => {
    test("the owner flips it once, gets the monitor's answer and leaves one audit row", async () => {
      const { status, body, audit } = await postQuiet();
      expect(status).toBe(200);
      expect(body).toEqual(QUIET_RESULT);
      expect(fake.calls.setQuiet).toEqual([true]);
      expect(audit).toEqual([
        {
          actor: "anonymous",
          action: "host.quiet",
          decision: "allow",
          reason: null,
          resourceType: "host",
          data: { requested: true, saved: true, quiet: true, quietState: "on" },
        },
      ]);
    });

    test("switching it back passes false on", async () => {
      useFake("synthetic", async () => RESUMED);
      const { status, body, audit } = await postQuiet(JSON.stringify({ quiet: false }));
      expect(status).toBe(200);
      expect(body).toEqual(RESUMED);
      expect(fake.calls.setQuiet).toEqual([false]);
      expect(audit.map((row) => row.data)).toEqual([
        { requested: false, saved: true, quiet: false, quietState: "off" },
      ]);
    });

    test.each(["{}", '{"quiet":"true"}', '{"quiet":1}', "null", "[]", "not json", ""])(
      "a body without a true or false answers 400 and flips nothing: %p",
      async (body) => {
        const { status, audit } = await postQuiet(body);
        expect(status).toBe(400);
        expect(fake.calls.setQuiet).toEqual([]);
        expect(audit).toEqual([]);
      },
    );

    test.each([
      ["present", 1_800_000_000_000, "Reading is paused by the host. It goes on when the pause file is gone."],
      [
        "unknown",
        1_800_000_000_000,
        "Reading is paused, as the pause file could not be checked. It goes on when a check says that the file is not there.",
      ],
      [
        "unknown",
        null,
        "Reading has not begun: DeckTerm is looking whether the pause file is there. Try again in a few seconds.",
      ],
    ] as const)("a pause by the host is not ended by a request: %s, since %p", async (file, fileSinceMs, error) => {
      const paused = { switchSinceMs: null, fileSinceMs, file, stillOpen: [], cardsStopped: true, fileEndedMs: null, switchEndedMs: null };
      useFake("synthetic", async () => ({
        ...{ requested: false, quiet: true, quietState: "on", quietSinceMs: fileSinceMs, saved: true },
        ...{ refused: "paused_by_host", paused },
      }));
      const { status, body, audit } = await postQuiet(JSON.stringify({ quiet: false }));
      expect(status).toBe(409);
      expect(body).toEqual({
        ...{ error, reason: "paused_by_host", quiet: true, quietState: "on", quietSinceMs: fileSinceMs },
        paused,
      });
      expect(audit).toEqual([
        {
          actor: "anonymous",
          action: "host.quiet",
          decision: "deny",
          reason: "paused_by_host",
          resourceType: "host",
          data: { quiet: false, file },
        },
      ]);
    });

    test("a pause that is asked for while the host pauses is carried out, and its audit row says that the file is there", async () => {
      const paused = { switchSinceMs: 1_234_567, fileSinceMs: 1_200_000, file: "present" as const, stillOpen: [], cardsStopped: true, fileEndedMs: null, switchEndedMs: null };
      const result: HostQuietResult = { ...QUIET_RESULT, quietSinceMs: 1_200_000, paused };
      useFake("synthetic", async () => result);
      const { status, body, audit } = await postQuiet();
      expect([status, body]).toEqual([200, result]);
      expect(audit.map((row) => [row.action, row.decision, row.reason, row.data])).toEqual([
        [
          ...["host.quiet", "allow", null],
          { requested: true, saved: true, quiet: true, quietState: "on", file: "present" },
        ],
      ]);
    });

    test("no answer, no audit row and no line of the log says where the pause file is", async () => {
      // The real monitor with its example; the file and the state folder are this test's own.
      const dir = await mkdtemp(join(workDir, "paused-"));
      await writeFile(join(dir, "example-quiet"), "");
      const lines: string[] = [];
      const monitor = createHostMonitor({
        mode: "synthetic",
        intervalMs: 5_000,
        stateDir: dir,
        now: () => SYNTHETIC_CYCLE_MS * 1_000,
        setTimer: () => 0,
        clearTimer: () => {},
        setRepeat: () => 0,
        clearRepeat: () => {},
        pauseFile: join(dir, "example-quiet"),
        hold: createHostHold(),
        logNote: (line) => lines.push(line),
      });
      await monitor.start();
      setHostMonitorForTests(monitor);
      try {
        const refused = await postQuiet(JSON.stringify({ quiet: false }));
        expect([refused.status, refused.body.reason]).toEqual([409, "paused_by_host"]);
        const summary = await getSummary();
        expect(summary.body.paused.file).toBe("present");
        const told = JSON.stringify([refused, summary, await getReads(), await getEvents(), lines]);
        for (const part of [dir, "example-quiet"]) expect([part, told.includes(part)]).toEqual([part, false]);
      } finally {
        await monitor.stop();
      }
    });

    test("a request without the page's X-DeckTerm-Request header is refused", async () => {
      // The native Request adds no marker, unlike ApiRequest.
      const { status, body } = await call(
        new Request("http://deckterm.test/api/host/quiet", quietInit('{"quiet":true}')),
      );
      expect(status).toBe(403);
      expect(body.error).toContain("X-DeckTerm-Request");
      expect(fake.calls.setQuiet).toEqual([]);
    });

    // How long the monitor waits for the reader's end is its own matter
    // (services/host-monitor.test.ts); the route passes on what it was told.
    test.each(["stopping", "failed"] as const)(
      "a pause whose reader has not ended is answered and audited as it is: %s",
      async (quietState) => {
        useFake("synthetic", async () => ({ ...QUIET_RESULT, quietState }));
        const { status, body, audit } = await postQuiet();
        expect(status).toBe(200);
        expect(body).toEqual({ ...QUIET_RESULT, quietState });
        expect(audit.map((row) => [row.action, row.decision, row.data])).toEqual([
          ["host.quiet", "allow", { requested: true, saved: true, quiet: true, quietState }],
        ]);
      },
    );

    test.each([
      [
        QUIET_RESULT,
        "The pause is in force but could not be saved: it will not survive a restart.",
      ],
      [
        { ...QUIET_RESULT, quietState: "stopping" as const },
        "The pause was asked for and the reader is still stopping; the request could not be saved, so it will not survive a restart.",
      ],
      [
        { ...QUIET_RESULT, quietState: "failed" as const },
        "The reader could not be stopped, and the request could not be saved.",
      ],
      [
        RESUMED,
        "The pause has ended but that could not be saved: after a restart the pause may be back.",
      ],
    ])("a state that could not be saved answers 500 with the state, audited: %p", async (result, error) => {
      useFake("synthetic", async () => ({ ...result, saved: false }));
      const { status, body, audit } = await postQuiet(JSON.stringify({ quiet: result.quiet }));
      expect(status).toBe(500);
      expect(body).toEqual({ error, ...result, saved: false });
      expect(audit.map((row) => [row.action, row.decision, row.data])).toEqual([
        [
          "host.quiet",
          "allow",
          {
            requested: result.requested,
            saved: false,
            quiet: result.quiet,
            quietState: result.quietState,
          },
        ],
      ]);
    });

    test("of two overlapping requests each answer and audit row is about its own", async () => {
      // The pause was saved and still waits when a resume comes that is not saved.
      const waiting: Array<(result: HostQuietResult) => void> = [];
      useFake("synthetic", () => new Promise((resolve) => waiting.push(resolve)));
      const before = lastAuditRowid();
      const send = (quiet: boolean) =>
        app.fetch(
          new ApiRequest("http://deckterm.test/api/host/quiet", quietInit(JSON.stringify({ quiet }))),
        );
      const pausing = send(true);
      while (waiting.length < 1) await Bun.sleep(1);
      const resuming = send(false);
      while (waiting.length < 2) await Bun.sleep(1);
      waiting[0]!({ ...RESUMED, requested: true, saved: true });
      const paused = await pausing;
      waiting[1]!({ ...RESUMED, requested: false, saved: false });
      const resumed = await resuming;

      expect(fake.calls.setQuiet).toEqual([true, false]);
      expect(paused.status).toBe(200);
      expect(await paused.json()).toEqual({ ...RESUMED, requested: true, saved: true });
      expect(resumed.status).toBe(500);
      expect(await resumed.json()).toEqual({
        error:
          "The pause has ended but that could not be saved: after a restart the pause may be back.",
        ...RESUMED,
        saved: false,
      });
      expect(auditSince(before).map((row) => row.data)).toEqual([
        { requested: true, saved: true, quiet: false, quietState: "off" },
        { requested: false, saved: false, quiet: false, quietState: "off" },
      ]);
    });
  });

  describe("the rest of DeckTerm while the host pauses reading", () => {
    test("the toolbar's route says so", async () => {
      hostHold.set("host");
      const { status, body } = await call(new ApiRequest("http://deckterm.test/api/stats"));
      expect([status, body.pausedBy]).toEqual([200, "host"]);
      expect(body).toHaveProperty("ageMs");
    });

    test("a server without operators answers none, as ever, and no 503", async () => {
      hostHold.set("host");
      const { status, body } = await call(new ApiRequest("http://deckterm.test/api/operators"));
      expect([status, body]).toEqual([200, []]);
    });

    test("the list of terminals is answered, and what git would say of a new folder is not known", async () => {
      const id = "held-list-session";
      withDb((db) =>
        recordTerminalSession(db, { id, actorUserId: "anonymous", cwd: join(workDir, "root"), status: "ended" }),
      );
      const ledger = createHostReadsLedger();
      setHostReadsLedger(ledger);
      hostHold.set("host");
      try {
        const { status, body } = await call(new ApiRequest("http://deckterm.test/api/terminals"));
        expect(status).toBe(200);
        const row = body.find((each: { id: string }) => each.id === id);
        expect(row).toMatchObject({ isWorktree: null, projectRoot: null });
        expect(ledger.of("list-git")).toMatchObject({ times: 0, open: 0 });
      } finally {
        withDb((db) => db.query("DELETE FROM terminal_sessions WHERE id = ?").run(id));
      }
    });
  });

  describe("the range of the runs", () => {
    test.each(["59", "2592001", "1h", ""])("%p answers 400 and asks the monitor nothing", async (rangeS) => {
      const { status, body } = await getRuns(`?rangeS=${rangeS}`);
      expect(status).toBe(400);
      expect(body).toEqual({ error: "invalid_range" });
      expect(fake.calls.runs).toEqual([]);
    });

    test.each([
      ["", 3600],
      ["?rangeS=60", 60],
      ["?rangeS=2592000", 2_592_000],
    ])("%p asks the monitor for %p seconds", async (query, rangeS) => {
      const { status, body } = await getRuns(query);
      expect(status).toBe(200);
      expect(body).toEqual(RUNS);
      expect(fake.calls.runs).toEqual([rangeS]);
    });
  });

  describe("the reference of one run", () => {
    test.each(["", "?ref=", "?ref=3f9a0c51d2e", "?ref=3f9a0c51d2e70", "?ref=3f9a0c51d2eg", "?ref=3f9a0c51d2e7%0A", "?run=3f9a0c51d2e7"])(
      "%p answers 400 and asks the monitor nothing",
      async (query) => {
        const { status, body } = await getRun(query);
        expect([status, body]).toEqual([400, { error: "invalid_ref" }]);
        expect(fake.calls.run).toEqual([]);
      },
    );

    test("capital digits are the same reference", async () => {
      expect((await getRun("?ref=3F9A0C51D2E7")).status).toBe(200);
      expect(fake.calls.run).toEqual(["3f9a0c51d2e7"]);
    });

    test("one that is not kept answers 200 without a run", async () => {
      const none: HostOneRun = { ...ONE_RUN, fromS: 4_600, recorded: [] };
      useFake("synthetic", undefined, none);
      const { status, body } = await getRun();
      expect([status, body]).toEqual([200, none]);
    });

    test("runs that cannot be read answer 503, not that it is not kept", async () => {
      useFake("synthetic", undefined, null);
      const { status, body, audit } = await getRun();
      expect([status, body, audit]).toEqual([503, { error: "runs_unreadable" }, []]);
      expect(fake.calls.run).toEqual(["3f9a0c51d2e7"]);
    });

    test("a run that is kept answers 503 too until the run records were read once", async () => {
      // The real monitor without cards. What it would read of the machine is given here.
      const at = SYNTHETIC_CYCLE_MS * 1_000;
      const kept: HostRun = {
        ...{ id: "c:a", kind: "container", container: "a", account: "dev", own: false, program: "vllm", enginePort: null },
        ...{ engine: "vLLM", model: "example-org/example-model", settings: [], cards: [0], startedAtS: null },
        ...{ firstSeenS: at / 1000 - 1_200, lastSeenS: at / 1000 - 300, endedAtS: at / 1000 - 300, endedUnseen: false },
        ...{ peakMemoryBytes: null, usage: null, steady: null },
      };
      let readAtS: number | null = null;
      const monitor = createHostMonitor({
        mode: "auto",
        intervalMs: 5_000,
        stateDir: await mkdtemp(join(workDir, "monitor-")),
        now: () => at,
        gpuProvider: null,
        readHost: () => ({ cpuPercent: null, memoryUsedBytes: null, memoryTotalBytes: null, load1: null }),
        readFlows: () => ({ diskReadBytesPerS: null, diskWrittenBytesPerS: null, netReceivedBytesPerS: null, netSentBytesPerS: null }),
        readVolumes: async () => null,
        runRecords: "/example",
        createRecords: () => ({
          read: async () => {},
          end: () => {},
          recordOf: () => null,
          recordedIn: () => [],
          state: () => ({ readAtS, incomplete: false }),
        }),
        createStore: (opts) => {
          const store = createHostMonitorStore(opts);
          store.saveRuns({ runs: [kept], unread: [], listAtMs: at });
          return store;
        },
      });
      await monitor.start();
      setHostMonitorForTests(monitor);
      try {
        const [{ id, ref }] = (await getRuns()).body.runs;
        expect(id).toBe("c:a");
        const early = await getRun(`?ref=${ref}`);
        expect([early.status, early.body, early.audit]).toEqual([503, { error: "runs_unreadable" }, []]);
        readAtS = at / 1000;
        const { status, body } = await getRun(`?ref=${ref}`);
        expect(status).toBe(200);
        expect(body).toMatchObject({ runs: [{ id, ref }], recorded: [], unique: true });
      } finally {
        await monitor.stop();
      }
    });
  });

  describe("the range of the events", () => {
    test.each(["59", "2592001", "1h", ""])("%p answers 400 and asks the monitor nothing", async (rangeS) => {
      const { status, body } = await getEvents(`?rangeS=${rangeS}`);
      expect([status, body]).toEqual([400, { error: "invalid_range" }]);
      expect(fake.calls.events).toEqual([]);
    });

    test.each([
      ["", 3600],
      ["?rangeS=60", 60],
      ["?rangeS=2592000", 2_592_000],
    ])("%p asks the monitor for %p seconds", async (query, rangeS) => {
      expect((await getEvents(query)).status).toBe(200);
      expect(fake.calls.events).toEqual([rangeS]);
    });
  });

  describe("the times of the counts", () => {
    test.each([
      "?fromS=1000",
      "?toS=4600",
      "?fromS=&toS=4600",
      "?fromS=4600&toS=1000",
      "?fromS=1000&toS=2593001",
      "?fromS=-1000&toS=4600",
      "?fromS=1e3&toS=4600",
      "?fromS=1000&toS=4600%0A",
      "?fromS=now&toS=later",
    ])("%p answers 400 and asks the monitor nothing", async (query) => {
      const { status, body, audit } = await getReads(query);
      expect([status, body, audit]).toEqual([400, { error: "invalid_span" }, []]);
      expect(fake.calls.reads).toEqual([]);
    });

    test("both reach the monitor as they were sent, also 30 days apart and less than a minute", async () => {
      for (const [fromS, toS] of [[1_000, 2_593_000], [1_000, 1_030]] as const) {
        expect((await getReads(`?fromS=${fromS}&toS=${toS}`)).status).toBe(200);
        expect(fake.calls.reads.at(-1)).toEqual({ fromS, toS });
      }
    });

    test("a history that cannot be read answers 503, not that nothing was read; the counts of now are answered", async () => {
      useFake("synthetic", undefined, undefined, undefined, null);
      const { status, body, audit } = await getReads("?fromS=1000&toS=4600");
      expect([status, body, audit]).toEqual([503, { error: "history_unreadable" }, []]);
      expect((await getReads()).body).toEqual(READS);
    });
  });

  describe("the history query", () => {
    test.each([
      ["", "invalid_keys"],
      ["?keys=&rangeS=3600", "invalid_keys"],
      ["?keys=GPU%200&rangeS=3600", "invalid_keys"],
      ["?keys=gpus.util&rangeS=59", "invalid_range"],
      ["?keys=gpus.util&rangeS=2592001", "invalid_range"],
      ["?keys=gpus.util&rangeS=1h", "invalid_range"],
    ])("%p answers 400 %s and asks the monitor nothing", async (query, error) => {
      const { status, body } = await getHistory(query);
      expect(status).toBe(400);
      expect(body).toEqual({ error });
      expect(fake.calls.history).toEqual([]);
    });

    test.each([60, 2_592_000])("the keys and a range of %p seconds reach the monitor", async (rangeS) => {
      const { status } = await getHistory(`?keys=gpus.util,host.cpu&rangeS=${rangeS}`);
      expect(status).toBe(200);
      expect(fake.calls.history).toEqual([{ keys: ["gpus.util", "host.cpu"], rangeS }]);
    });

    test.each([
      ["?fromS=1000&toS=4600", "invalid_keys"],
      ["?keys=gpus.util&fromS=1000", "invalid_span"],
      ["?keys=gpus.util&toS=4600", "invalid_span"],
      ["?keys=gpus.util&fromS=&toS=4600", "invalid_span"],
      ["?keys=gpus.util&fromS=1000&toS=1000", "invalid_span"],
      ["?keys=gpus.util&fromS=1000&toS=1059", "invalid_span"],
      ["?keys=gpus.util&fromS=1000&toS=2593001", "invalid_span"],
      ["?keys=gpus.util&fromS=1000&toS=4600&rangeS=3600", "invalid_span"],
      ["?keys=gpus.util&fromS=1000&rangeS=3600", "invalid_span"],
    ])("%p answers 400 %s: no span and no range is asked for", async (query, error) => {
      const { status, body } = await getHistory(query);
      expect([status, body]).toEqual([400, { error }]);
      expect([fake.calls.history, fake.calls.historySpan]).toEqual([[], []]);
    });

    test("the keys and both ends of a span reach the monitor as they were sent; a range asks for no span", async () => {
      // An end far ahead too: the monitor cuts it, by its own clock.
      const { status, body } = await getHistory("?keys=gpus.util,host.cpu&fromS=9999990000&toS=9999999999");
      expect([status, body]).toEqual([200, SPAN]);
      expect(fake.calls.historySpan).toEqual([{ keys: ["gpus.util", "host.cpu"], fromS: 9_999_990_000, toS: 9_999_999_999 }]);
      expect(fake.calls.history).toEqual([]);
      expect((await getHistory()).body).toEqual(HISTORY);
      expect(fake.calls.historySpan).toHaveLength(1);
    });

    test("a span that cannot be read answers 503, not that nothing was recorded; a range is answered as before", async () => {
      useFake("synthetic", undefined, undefined, null);
      const { status, body, audit } = await getSpan();
      expect([status, body, audit]).toEqual([503, { error: "history_unreadable" }, []]);
      expect(fake.calls.historySpan).toEqual([{ keys: ["gpus.util"], fromS: 1_000, toS: 1_110 }]);
      const range = await getHistory();
      expect([range.status, range.body]).toEqual([200, HISTORY]);
    });
  });
});
