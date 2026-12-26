import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { createHash } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { HostEngineFigures, HostHolder, HostRun, HostRunSteady, HostRunUsage } from "./host-monitor-types";
import { createHostRunsRecord, runRefOf, type HostHistoryUsage } from "./host-monitor-runs";
import {
  HOST_MONITOR_FILE,
  createHostMonitorStore,
  type HostMonitorStore,
} from "./host-monitor-store";

const T0 = 1_800_000_000_000;
const S0 = T0 / 1000;
const EVERY = 15_000;
const MINUTE = 60_000;
const HOUR_S = 3_600;
const GIB = 1024 ** 3;

const holder = (over: Partial<HostHolder> = {}): HostHolder => ({
  id: "c:one",
  kind: "container",
  container: "one",
  account: "root",
  own: false,
  startedAtS: S0 - 100,
  engine: "vLLM",
  model: "example-org/example-model",
  program: "vllm",
  settings: [{ name: "port", value: "8000" }],
  enginePort: 18_000,
  enginePage: true,
  cards: [{ index: 0, memoryUsedBytes: 10 * GIB, processes: 1 }],
  ...over,
});
const cards = (...held: Array<[index: number, gib: number | null]>): HostHolder["cards"] =>
  held.map(([index, gib]) => ({
    index,
    memoryUsedBytes: gib === null ? null : gib * GIB,
    processes: 1,
  }));

let dir: string;
let stores: HostMonitorStore[];
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "host-monitor-"));
  stores = [];
});
afterEach(() => {
  for (const store of stores) store.close();
  rmSync(dir, { recursive: true, force: true });
});

type Saved = Parameters<HostMonitorStore["saveRuns"]>[0];

/** The record on a file of its own and a clock that the lists move. */
function setup(
  usageOf?: (run: HostRun, untilS: number) => HostHistoryUsage | null,
  holdersEveryMs = EVERY,
  steadyOf?: (run: HostRun, untilS: number) => HostRunSteady | null,
  mostKnown?: number,
) {
  let nowMs = T0;
  let broken = false;
  let blind = false;
  const saves: Saved[] = [];
  /** The stretches of the record that were read. */
  const read: Array<[fromS: number, toS: number]> = [];
  /** How much each write wanted to write, those that failed too. */
  const tries: Array<{ runs: number; unread: number }> = [];
  const now = () => nowMs;
  const open = () => {
    const real = createHostMonitorStore({ dir, intervalMs: 5_000, now });
    stores.push(real);
    const store: HostMonitorStore = {
      ...real,
      hasRun: (id, firstSeenS) => {
        if (blind) throw new Error("cannot read");
        return real.hasRun(id, firstSeenS);
      },
      runsIn: (fromS, toS, limit) => {
        read.push([fromS, toS]);
        return real.runsIn(fromS, toS, limit);
      },
      saveRuns: (saved) => {
        tries.push({ runs: saved.runs.length, unread: saved.unread.length });
        if (broken) throw new Error("disk full");
        saves.push(saved);
        real.saveRuns(saved);
      },
    };
    return { store, record: createHostRunsRecord({ store, holdersEveryMs, now, usageOf, steadyOf, mostKnown }) };
  };
  let current = open();
  return {
    saves,
    read,
    tries,
    openInFile: () => current.store.openRuns().map((run) => run.id),
    /** A steady part that is written into the file later, as after a start. */
    fill: (id: string, firstSeenS: number, steady: HostRunSteady) =>
      current.store.saveSteady([{ id, firstSeenS, steady }]),
    at: (ms: number) => {
      nowMs = T0 + ms;
    },
    list(ms: number, ...list: HostHolder[]) {
      nowMs = T0 + ms;
      current.record.record({ atMs: nowMs, list });
    },
    /**
     * A round of the engines' figures: what each holder's engine has written so
     * far, and what that grew by since the read before, when there was one.
     */
    told(ms: number, counts: Record<string, number | null | [total: number, growth: number]>) {
      const figures = Object.entries(counts).map(([holderId, count]): HostEngineFigures => {
        const [tokensOutTotal, tokensOutGrowth] = Array.isArray(count) ? count : [count, null];
        return {
          holderId,
          port: 18_000,
          atMs: T0 + ms,
          requestsRunning: 1,
          requestsWaiting: 0,
          tokensOutPerS: null,
          tokensInPerS: null,
          firstTokenS: null,
          cachePercent: null,
          tokensOutTotal,
          tokensOutGrowth,
        };
      });
      current.record.takeFigures(figures);
    },
    query: (rangeS = HOUR_S) => current.record.query(rangeS),
    runs: (rangeS = HOUR_S) => current.record.query(rangeS).runs,
    seen: (shortIds: string[]) => current.record.containersSeen(shortIds),
    /** The runs with one of these keys, "<id>@<firstSeenS>". */
    find: (...keys: string[]) => current.record.find(({ id, firstSeenS }) => keys.includes(`${id}@${firstSeenS}`)),
    newestOf: (shortId: string) => current.record.newestOfContainer(shortId),
    breakWrites: (on: boolean) => {
      broken = on;
    },
    breakReads: (on: boolean) => {
      blind = on;
    },
    /** The server ends: cleanly, or without a last word. */
    restart(how: "clean" | "crash", everyMs = holdersEveryMs) {
      if (how === "clean") current.record.flush();
      holdersEveryMs = everyMs;
      current.store.close();
      current = open();
    },
  };
}

describe("a run", () => {
  test("begins with the first list it is in, goes on, and ends with the first list without it", () => {
    const h = setup();
    h.list(-15_000);
    h.list(0, holder());
    expect(h.runs()).toEqual([
      {
        id: "c:one",
        kind: "container",
        container: "one",
        account: "root",
        own: false,
        engine: "vLLM",
        model: "example-org/example-model",
        program: "vllm",
        settings: [{ name: "port", value: "8000" }],
        enginePort: 18_000,
        cards: [0],
        startedAtS: S0 - 100,
        firstSeenS: S0,
        lastSeenS: S0,
        endedAtS: null,
        endedUnseen: false,
        peakMemoryBytes: 10 * GIB,
        usage: null,
        steady: null,
      },
    ]);
    h.list(15_000, holder());
    expect(h.runs()).toMatchObject([{ firstSeenS: S0, lastSeenS: S0 + 15, endedAtS: null }]);
    h.list(30_000);
    expect(h.runs()).toMatchObject([
      { firstSeenS: S0, lastSeenS: S0 + 15, endedAtS: S0 + 30, endedUnseen: false },
    ]);
    // It ended once; later lists do not move the end.
    h.list(45_000);
    expect(h.runs()).toMatchObject([{ endedAtS: S0 + 30 }]);
  });

  test("collects its cards and keeps the most memory it held at one list", () => {
    const h = setup();
    h.list(0, holder({ cards: cards([2, 10], [1, 10]) }));
    h.list(15_000, holder({ cards: cards([0, 15]) }));
    expect(h.runs()).toMatchObject([{ cards: [0, 1, 2], peakMemoryBytes: 20 * GIB }]);
    h.list(30_000, holder({ cards: cards([0, 15], [1, 15]) }));
    expect(h.runs()).toMatchObject([{ cards: [0, 1, 2], peakMemoryBytes: 30 * GIB }]);
  });

  test("memory that was never reported is null, not zero", () => {
    const h = setup();
    h.list(0, holder({ cards: cards([0, null]) }));
    expect(h.runs()[0]!.peakMemoryBytes).toBeNull();
    h.list(15_000, holder({ cards: cards([0, null], [1, 5]) }));
    expect(h.runs()[0]!.peakMemoryBytes).toBe(5 * GIB);
    h.list(30_000, holder({ cards: cards([0, null]) }));
    expect(h.runs()[0]!.peakMemoryBytes).toBe(5 * GIB);
  });

  test("is described as last seen, and keeps the first start it reported", () => {
    const h = setup();
    h.list(0, holder({ startedAtS: null, engine: null, model: null }));
    h.list(15_000, holder());
    expect(h.runs()).toMatchObject([{ startedAtS: S0 - 100, engine: "vLLM" }]);
    // Its oldest process went, the run is the same.
    h.list(30_000, holder({ startedAtS: S0 + 20, settings: [] }));
    expect(h.runs()).toMatchObject([{ startedAtS: S0 - 100, settings: [] }]);
  });

  test("keeps the newest port of its engine that was known, also over a restart of the server", () => {
    const h = setup();
    // The port forwarder of a container starts a moment after its first process.
    h.list(0, holder({ enginePort: null }));
    expect(h.runs()).toMatchObject([{ enginePort: null }]);
    h.list(15_000, holder());
    expect(h.runs()).toMatchObject([{ enginePort: 18_000 }]);
    h.restart("crash");
    expect(h.runs()).toMatchObject([{ enginePort: 18_000 }]);
    h.list(30_000, holder({ enginePort: null }));
    expect(h.runs()).toMatchObject([{ enginePort: 18_000 }]);
    h.list(45_000, holder({ enginePort: 18_001 }));
    h.list(60_000);
    expect(h.runs()).toMatchObject([{ enginePort: 18_001, endedAtS: S0 + 60 }]);
  });

  describe("whose holder names no engine any more", () => {
    /** What a list says of a container of which only renamed workers are left. */
    const workers = holder({ engine: null, model: null, settings: [], enginePort: null, program: "worker" });
    const engine = {
      engine: "vLLM",
      model: "example-org/example-model",
      settings: [{ name: "port", value: "8000" }],
    };

    test.each([1, 3])("keeps the engine it had, its model and its settings, after %p such lists", (lists) => {
      const h = setup();
      h.list(0, holder());
      for (let i = 1; i <= lists; i++) h.list(i * EVERY, workers);
      // The rest is as last seen.
      expect(h.runs()).toMatchObject([{ ...engine, program: "worker", endedAtS: null }]);
      h.list((lists + 1) * EVERY);
      h.restart("crash");
      expect(h.runs()).toMatchObject([{ ...engine, program: "worker", endedAtS: S0 + (lists + 1) * 15 }]);
    });

    test("keeps them also over a restart of the server", () => {
      const h = setup();
      h.list(0, holder());
      h.restart("crash");
      h.list(EVERY, workers);
      expect(h.runs()).toMatchObject([engine]);
    });

    test("takes another engine with all that is said of it, also when its model is not known", () => {
      const h = setup();
      const settings = [{ name: "ctx-size", value: "4096" }];
      h.list(0, holder());
      h.list(EVERY, workers);
      h.list(2 * EVERY, holder({ engine: "llama.cpp", model: "example-model-2", settings }));
      expect(h.runs()).toMatchObject([{ engine: "llama.cpp", model: "example-model-2", settings }]);
      h.list(3 * EVERY, holder({ engine: "vLLM", model: null, settings: [] }));
      expect(h.runs()).toMatchObject([{ engine: "vLLM", model: null, settings: [] }]);
    });

    test("has none while it never had one, and takes the first that is named", () => {
      const h = setup();
      h.list(0, workers);
      h.list(EVERY, workers);
      expect(h.runs()).toMatchObject([{ engine: null, model: null, settings: [] }]);
      h.list(2 * EVERY, holder());
      expect(h.runs()).toMatchObject([engine]);
    });

    test("is not written again for each such list", () => {
      const h = setup();
      const writtenAt = () => h.saves.map((saved) => saved.listAtMs - T0);
      h.list(0, holder());
      // Nothing that is kept of it is another: the run only goes on.
      h.list(10_000, { ...workers, program: "vllm" });
      h.list(20_000, { ...workers, program: "vllm" });
      expect(writtenAt()).toEqual([0]);
      // The other name of its program is written once.
      for (const ms of [30_000, 40_000, 50_000]) h.list(ms, workers);
      expect(writtenAt()).toEqual([0, 30_000]);
    });
  });

  test("keeps nothing of a holder outside the known fields", () => {
    const h = setup();
    h.list(0, { ...holder(), commandLine: "--secret" } as HostHolder);
    expect(JSON.stringify([h.saves, h.query()])).not.toContain("secret");
  });

  test("an id that comes back after its end is a new run", () => {
    const h = setup();
    h.list(0, holder());
    h.list(15_000);
    h.list(30_000, holder());
    expect(h.runs().map((run) => [run.firstSeenS, run.endedAtS])).toEqual([
      [S0, S0 + 15],
      [S0 + 30, null],
    ]);
  });

  test("two holders at once are two runs, each with its own end", () => {
    const h = setup();
    h.list(0, holder(), holder({ id: "p:1:1", kind: "process", container: null }));
    h.list(15_000, holder());
    expect(h.runs().map((run) => [run.id, run.endedAtS])).toEqual([
      ["c:one", null],
      ["p:1:1", S0 + 15],
    ]);
  });

  test("a clock that was set back gives no run that ends before it was last seen", () => {
    const h = setup();
    h.list(0, holder());
    h.list(15_000, holder());
    h.list(-30_000, holder());
    h.list(-15_000);
    h.at(60_000);
    expect(h.runs()).toMatchObject([{ firstSeenS: S0, lastSeenS: S0 + 15, endedAtS: S0 + 15 }]);
  });

  test("that begins again at the same second, after the clock was set back, leaves the ended one alone", () => {
    for (const broken of [false, true]) {
      const h = setup();
      const id = `c:${broken}`;
      const list = (ms: number, ...held: HostHolder[]) => {
        if (broken) expect(() => h.list(ms, ...held)).toThrow("disk full");
        else h.list(ms, ...held);
      };
      h.breakWrites(broken);
      list(0, holder({ id }));
      list(15_000);
      list(0, holder({ id }));
      list(15_000);
      list(0, holder({ id }));
      const expected = [
        [S0, S0 + 15],
        [S0 + 1, S0 + 15],
        [S0 + 2, null],
      ];
      const found = () =>
        h.runs().filter((run) => run.id === id).map((run) => [run.firstSeenS, run.endedAtS]);
      h.at(20_000);
      expect(found()).toEqual(expected);
      h.breakWrites(false);
      h.restart("clean");
      expect(found()).toEqual(expected);
      // For the second round: this one is over.
      h.list(30_000);
    }
  });

  test("that begins while the file cannot be asked is not lost", () => {
    const h = setup();
    h.list(0);
    h.breakReads(true);
    h.list(15_000, holder());
    h.list(30_000);
    expect(h.runs()).toMatchObject([
      { firstSeenS: S0 + 15, lastSeenS: S0 + 15, endedAtS: S0 + 30, endedUnseen: false },
    ]);
  });

  test("that is still going is answered also while the clock is behind its first sight", () => {
    const h = setup();
    for (let ms = 0; ms < MINUTE; ms += EVERY) h.list(ms);
    h.list(MINUTE, holder(), holder({ id: "c:two" }));
    h.list(30_000, holder());
    const answer = h.query(30);
    expect(answer).toMatchObject({ toS: S0 + 30, unknown: [] });
    // The one that ended lies ahead of the range; the open one holds a card now.
    expect(answer.runs).toMatchObject([{ id: "c:one", firstSeenS: S0 + 60, endedAtS: null }]);
  });
});

describe("stretches without a list", () => {
  test("three intervals are no gap", () => {
    const h = setup();
    h.list(0, holder());
    h.list(3 * EVERY);
    expect(h.query(60).unknown).toEqual([{ fromS: S0 - 15, toS: S0 }]);
    expect(h.runs()).toMatchObject([{ endedAtS: S0 + 45, endedUnseen: false }]);
  });

  test("after a longer one the holders still there go on, the others ended unseen", () => {
    const h = setup();
    h.list(0, holder(), holder({ id: "c:two" }));
    h.list(3 * EVERY + 1_000, holder());
    expect(h.runs()).toMatchObject([
      { id: "c:one", firstSeenS: S0, lastSeenS: S0 + 46, endedAtS: null, endedUnseen: false },
      { id: "c:two", firstSeenS: S0, lastSeenS: S0, endedAtS: S0 + 46, endedUnseen: true },
    ]);
    expect(h.query(46).unknown).toEqual([{ fromS: S0, toS: S0 + 46 }]);
    // An end after that is a seen one again.
    h.list(61_000);
    expect(h.runs()[0]).toMatchObject({ id: "c:one", endedAtS: S0 + 61, endedUnseen: false });
  });

  test("one that still goes on reaches now, and the runs stay open", () => {
    const h = setup();
    h.list(0, holder());
    h.at(3 * EVERY);
    expect(h.query(45).unknown).toEqual([]);
    h.at(10 * MINUTE);
    const answer = h.query(20 * 60);
    // The time before the first list and the time after it touch: one stretch.
    expect(answer.unknown).toEqual([{ fromS: S0 - 600, toS: S0 + 600 }]);
    expect(answer.runs).toMatchObject([{ lastSeenS: S0, endedAtS: null }]);
  });

  test("they are clipped to the range, and left out when they lie before it", () => {
    const h = setup();
    h.list(0);
    h.list(10 * MINUTE);
    expect(h.query(300)).toEqual({
      fromS: S0 + 300,
      toS: S0 + 600,
      runs: [],
      truncated: false,
      unknown: [{ fromS: S0 + 300, toS: S0 + 600 }],
    });
    for (let ms = 10 * MINUTE; ms <= 12 * MINUTE; ms += EVERY) h.list(ms);
    expect(h.query(120).unknown).toEqual([]);
  });

  test("the time before the first list ever is one: nobody knows who held the cards then", () => {
    const h = setup();
    expect(h.query(60).unknown).toEqual([{ fromS: S0 - 60, toS: S0 }]);
    h.list(0);
    h.list(15_000);
    expect(h.query(60).unknown).toEqual([{ fromS: S0 - 45, toS: S0 }]);
  });
});

describe("a restart of the server", () => {
  test("a short one neither ends a run nor leaves a gap", () => {
    const h = setup();
    h.list(0, holder());
    h.list(15_000, holder({ cards: cards([0, 12]) }));
    h.restart("clean");
    expect(h.runs()).toMatchObject([{ lastSeenS: S0 + 15, peakMemoryBytes: 12 * GIB }]);
    h.list(45_000, holder());
    expect(h.query(45)).toMatchObject({
      runs: [{ firstSeenS: S0, lastSeenS: S0 + 45, endedAtS: null }],
      unknown: [],
    });
  });

  test("a long one is a gap from the last list before it", () => {
    const h = setup();
    h.list(0, holder(), holder({ id: "c:two" }));
    h.list(15_000, holder(), holder({ id: "c:two" }));
    h.restart("clean");
    h.at(5 * MINUTE);
    expect(h.query(300).unknown).toEqual([{ fromS: S0 + 15, toS: S0 + 300 }]);
    h.list(5 * MINUTE, holder());
    expect(h.query(300)).toMatchObject({
      runs: [
        { id: "c:one", firstSeenS: S0, lastSeenS: S0 + 300, endedAtS: null },
        { id: "c:two", lastSeenS: S0 + 15, endedAtS: S0 + 300, endedUnseen: true },
      ],
      unknown: [{ fromS: S0 + 15, toS: S0 + 300 }],
    });
    h.restart("crash");
    expect(h.query(300).unknown).toEqual([{ fromS: S0 + 15, toS: S0 + 300 }]);
  });

  test("after a crash the record is at most a minute behind", () => {
    const h = setup();
    for (let ms = 0; ms <= 105_000; ms += EVERY) h.list(ms, holder());
    h.restart("crash");
    h.at(5 * MINUTE);
    expect(h.query(300)).toMatchObject({
      runs: [{ firstSeenS: S0, lastSeenS: S0 + 60, endedAtS: null }],
      unknown: [{ fromS: S0 + 60, toS: S0 + 300 }],
    });
  });

  test("after a crash an open run was last seen in the last list that was written", () => {
    const h = setup();
    h.list(0, holder());
    // Written for the new run: the time of the list, but not that the other went on.
    h.list(30_000, holder(), holder({ id: "c:two" }));
    h.restart("crash");
    expect(h.runs()[0]).toMatchObject({ id: "c:one", lastSeenS: S0 + 30, endedAtS: null });
    h.list(100_000);
    const { runs, unknown } = h.query(100);
    expect(runs[0]).toMatchObject({
      id: "c:one",
      lastSeenS: S0 + 30,
      endedAtS: S0 + 100,
      endedUnseen: true,
    });
    expect(unknown).toEqual([{ fromS: S0 + 30, toS: S0 + 100 }]);
  });

  test("a row that cannot be read is left out, and its holder begins a new run", () => {
    const h = setup();
    h.list(0, holder(), holder({ id: "c:two" }));
    const db = new Database(join(dir, HOST_MONITOR_FILE));
    db.run("UPDATE runs SET facts = json_set(facts, '$.cards', 'all') WHERE id = 'c:two'");
    db.close();
    h.restart("crash");
    expect(h.runs().map((run) => run.id)).toEqual(["c:one"]);
    h.list(0, holder(), holder({ id: "c:two" }));
    expect(h.runs().map((run) => [run.id, run.firstSeenS])).toEqual([
      ["c:one", S0],
      ["c:two", S0 + 1],
    ]);
  });
});

describe("what is written", () => {
  test("a run that only goes on: at most once a minute", () => {
    const h = setup();
    for (let ms = 0; ms <= 3 * MINUTE; ms += EVERY) {
      h.list(ms, holder({ cards: cards([0, 1 + ms / EVERY]) }));
    }
    expect(h.saves.map((saved) => [saved.listAtMs - T0, saved.runs.length])).toEqual([
      [0, 1],
      [60_000, 1],
      [120_000, 1],
      [180_000, 1],
    ]);
    // The answer does not wait for the file.
    h.list(3 * MINUTE + EVERY, holder());
    expect(h.runs()[0]!.lastSeenS).toBe(S0 + 195);
    expect(h.saves).toHaveLength(4);
  });

  test("free cards: only the time of the list, once a minute", () => {
    const h = setup();
    for (let ms = 0; ms <= MINUTE; ms += EVERY) h.list(ms);
    expect(h.saves.map((saved) => [saved.listAtMs - T0, saved.runs])).toEqual([
      [0, []],
      [60_000, []],
    ]);
  });

  test("a new run, other cards, another description and an end: at once, and only that run", () => {
    const h = setup();
    const other = holder({ id: "c:two" });
    h.list(0, other);
    h.list(10_000, other, holder());
    h.list(20_000, other, holder({ cards: cards([0, 1], [1, 1]) }));
    h.list(30_000, other, holder({ cards: cards([0, 1]), model: "example-model-2" }));
    h.list(40_000, other);
    h.list(50_000, other);
    expect(h.saves.map((saved) => saved.runs.map((run) => run.id))).toEqual([
      ["c:two"],
      ["c:one"],
      ["c:one"],
      ["c:one"],
      ["c:one"],
    ]);
    expect(h.saves.at(-1)!.runs[0]).toMatchObject({
      cards: [0, 1],
      model: "example-model-2",
      endedAtS: S0 + 40,
    });
  });

  test("the last word of a clean end is written once", () => {
    const h = setup();
    h.restart("clean");
    expect(h.saves).toEqual([]);
    h.list(0, holder());
    h.restart("clean");
    expect(h.saves).toHaveLength(1);
    h.list(15_000, holder());
    h.list(30_000, holder());
    const before = h.saves.length;
    h.restart("clean");
    expect(h.saves).toHaveLength(before + 1);
    expect(h.saves.at(-1)).toMatchObject({ listAtMs: T0 + 30_000, runs: [{ lastSeenS: S0 + 30 }] });
  });

  test("what could not be written is still answered, and written with the next list", () => {
    const h = setup();
    h.list(0, holder());
    h.breakWrites(true);
    expect(() => h.list(5 * MINUTE, holder({ id: "c:two" }))).toThrow("disk full");
    expect(() => h.list(5 * MINUTE + EVERY)).toThrow("disk full");
    const expected = {
      runs: [
        { id: "c:one", endedAtS: S0 + 300, endedUnseen: true },
        { id: "c:two", firstSeenS: S0 + 300, endedAtS: S0 + 315, endedUnseen: false },
      ],
      unknown: [{ fromS: S0, toS: S0 + 300 }],
    };
    expect(h.query(315)).toMatchObject(expected);
    h.breakWrites(false);
    h.list(5 * MINUTE + 2 * EVERY);
    h.restart("crash");
    expect(h.query(330)).toMatchObject(expected);
  });

  test("what waits for a file that cannot be written stays bounded, and the file ends consistent", () => {
    const h = setup();
    const going = holder({ id: "c:going" });
    h.list(0, going, holder({ id: "c:ends" }));
    h.breakWrites(true);
    // Every list has a new holder, and every other list comes after a gap.
    let ms = 0;
    for (let i = 0; i < 3_000; i++) {
      ms += i % 2 === 0 ? EVERY : 4 * EVERY;
      expect(() => h.list(ms, going, holder({ id: `c:${i}` }))).toThrow("disk full");
    }
    expect(h.tries).toHaveLength(3_001);
    // 1000 that ended, and the two that are open.
    expect(Math.max(...h.tries.map((tried) => tried.runs))).toBeLessThanOrEqual(1_002);
    expect(Math.max(...h.tries.map((tried) => tried.unread))).toBeLessThanOrEqual(200);
    const answer = h.query(30 * 86_400);
    expect(answer.runs.filter((run) => run.endedAtS === null).map((run) => run.id)).toEqual([
      "c:going",
      "c:2999",
    ]);
    expect(answer.runs.at(-2)!.id).toBe("c:2998");

    h.breakWrites(false);
    h.list(ms + EVERY, going);
    h.restart("crash");
    // The end of the run that the file knew as open was the first of all, and is kept.
    expect(h.openInFile()).toEqual(["c:going"]);
    const db = new Database(join(dir, HOST_MONITOR_FILE), { readonly: true });
    expect(db.query("SELECT ended_at_s AS at FROM runs WHERE id = 'c:ends'").get()).toEqual({
      at: S0 + 15,
    });
    expect(db.query("SELECT count(*) AS n FROM runs").get()).toEqual({ n: 1_001 });
    db.close();
    expect(h.query(30 * 86_400).runs.at(-1)!.id).toBe("c:2999");
  });
});

describe("what a run used", () => {
  const fromHistory = (lengthS: number): HostHistoryUsage => ({
    utilPercent: 50,
    powerW: 300,
    energyWh: 1.25,
    hottestC: 70,
    coveredS: lengthS,
    lengthS,
    tokensOutPerS: 20,
  });
  /** With its engine's count, when one was told. */
  const usage = (lengthS: number, tokensOut: number | null = null, tokensOutMore = false): HostRunUsage => ({
    ...fromHistory(lengthS),
    tokensOut,
    tokensOutMore,
  });
  /** Tells every run's length, and remembers what it was asked. */
  function counted(everyMs?: number) {
    const asked: Array<[id: string, untilS: number]> = [];
    const h = setup((run, untilS) => {
      asked.push([run.id, untilS - S0]);
      return fromHistory(untilS - run.firstSeenS);
    }, everyMs);
    return { ...h, asked };
  }

  test("a run that ended: worked out once, until its end, and written with it", () => {
    const h = counted();
    h.list(0, holder());
    h.list(15_000, holder());
    h.list(30_000);
    h.list(45_000);
    expect(h.asked).toEqual([["c:one", 30]]);
    expect(h.saves.at(-1)!.runs).toMatchObject([{ endedAtS: S0 + 30, usage: usage(30) }]);
    h.restart("crash");
    expect(h.runs()).toMatchObject([{ endedAtS: S0 + 30, usage: usage(30) }]);
    expect(h.asked).toHaveLength(1);
  });

  test("one that ended unseen: until its last sight", () => {
    const h = counted();
    h.list(0, holder());
    h.list(15_000, holder());
    h.list(10 * MINUTE);
    expect(h.asked).toEqual([["c:one", 15]]);
    expect(h.runs()).toMatchObject([{ endedUnseen: true, usage: usage(15) }]);
  });

  test("worked out once also when the end has to wait for the file", () => {
    const h = counted();
    h.list(0, holder());
    h.breakWrites(true);
    expect(() => h.list(15_000)).toThrow("disk full");
    expect(() => h.list(30_000)).toThrow("disk full");
    h.breakWrites(false);
    h.list(45_000);
    expect(h.runs()).toMatchObject([{ endedAtS: S0 + 15, usage: usage(15) }]);
    expect(h.asked).toEqual([["c:one", 15]]);
  });

  test.each([
    ["nothing is known", () => null],
    [
      "it cannot be worked out",
      () => {
        throw new Error("cannot read");
      },
    ],
  ])("when %s the run and its end are kept all the same, without it", (_name, usageOf) => {
    const h = setup(usageOf);
    h.list(0, holder());
    expect(h.runs()).toMatchObject([{ endedAtS: null, usage: null }]);
    h.list(15_000);
    h.restart("crash");
    expect(h.runs()).toMatchObject([{ endedAtS: S0 + 15, usage: null }]);
  });

  test("a run that is still going: for the answers, up to now, and never written", () => {
    const h = counted();
    h.list(0, holder());
    h.list(MINUTE - EVERY, holder());
    h.list(MINUTE, holder());
    expect(h.asked).toEqual([]);
    h.at(70_000);
    expect(h.runs()).toMatchObject([{ endedAtS: null, usage: usage(70) }]);
    h.list(MINUTE + 3 * EVERY, holder());
    h.at(130_000);
    expect(h.runs()).toMatchObject([{ usage: usage(130) }]);
    h.restart("clean");
    expect(h.saves.flatMap((saved) => saved.runs.map((run) => run.usage))).toEqual([
      null,
      null,
      null,
    ]);
  });

  test("a run that is still going: at most once a minute, and afresh at its end", () => {
    const h = counted();
    h.list(0, holder(), holder({ id: "c:two" }));
    h.at(10_000);
    h.runs();
    expect(h.asked).toEqual([
      ["c:one", 10],
      ["c:two", 10],
    ]);
    h.list(40_000, holder(), holder({ id: "c:two" }));
    h.at(69_000);
    expect(h.runs()).toMatchObject([{ usage: usage(10) }, { usage: usage(10) }]);
    expect(h.asked).toHaveLength(2);
    h.at(70_000);
    h.runs();
    expect(h.asked.slice(2)).toEqual([
      ["c:one", 70],
      ["c:two", 70],
    ]);
    h.list(75_000, holder());
    expect(h.asked.slice(4)).toEqual([["c:two", 75]]);
    expect(h.runs()).toMatchObject([
      { id: "c:one", usage: usage(70) },
      { id: "c:two", usage: usage(75) },
    ]);
    // The clock was set back: what was worked out ahead of it is not waited for.
    h.at(30_000);
    h.runs();
    expect(h.asked.slice(5)).toEqual([["c:one", 30]]);
  });

  test("a failure is not repeated with every answer either", () => {
    let asked = 0;
    const h = setup(() => {
      asked++;
      throw new Error("cannot read");
    });
    h.list(0, holder());
    h.runs();
    h.runs();
    expect(asked).toBe(1);
  });

  test("while nobody reads the holders it stays at the last list", () => {
    const h = counted();
    h.list(0, holder());
    h.list(15_000, holder());
    h.at(15_000 + 3 * EVERY);
    expect(h.runs()).toMatchObject([{ usage: usage(60) }]);
    // A second later the stretch counts as unread: what was worked out past the last list goes at once.
    h.at(15_000 + 3 * EVERY + 1_000);
    expect(h.runs()).toMatchObject([{ usage: usage(15) }]);
    expect(h.asked).toHaveLength(2);
    h.at(15_000 + 3 * EVERY + 2_000);
    h.runs();
    expect(h.asked).toHaveLength(2);
    h.at(15_000 + 3 * EVERY + MINUTE + 1_000);
    expect(h.runs()).toMatchObject([{ usage: usage(15) }]);
  });

  describe("the tokens its engine wrote", () => {
    test("are the newest count that was told, and are written with the end", () => {
      const h = counted();
      h.list(0, holder(), holder({ id: "c:two" }));
      h.told(1_000, { "c:one": 1_000 });
      h.list(15_000, holder(), holder({ id: "c:two" }));
      h.told(16_000, { "c:one": 2_500 });
      expect(h.runs()).toMatchObject([{ usage: usage(15, 2_500) }, { usage: usage(15) }]);
      h.list(30_000);
      const ended = [
        { id: "c:one", endedAtS: S0 + 30, usage: usage(30, 2_500) },
        { id: "c:two", endedAtS: S0 + 30, usage: usage(30) },
      ];
      expect(h.runs()).toMatchObject(ended);
      // What comes for a run that has ended is not taken.
      h.told(31_000, { "c:one": 9_000 });
      h.restart("crash");
      expect(h.runs()).toMatchObject(ended);
    });

    test("grow by what each read adds, also when the engine was started again in between", () => {
      const h = counted();
      h.list(0, holder());
      const reads: Array<number | [number, number]> = [1_000, [2_500, 1_500], [40, 40], [100, 60], [100, 0], [30, 30]];
      for (const [i, count] of reads.entries()) h.told(1_000 * i, { "c:one": count });
      h.list(15_000);
      expect(h.runs()).toMatchObject([{ usage: usage(15, 2_630) }]);
    });

    test.each([
      ["one of two engines on a page was started again", [1_100, [115, 15]], 1_115],
      ["the same, while the other one wrote more than was lost", [200, [260, 160]], 360],
      ["a first read again tells the same", [1_000, [2_500, 1_500], 2_500], 2_500],
      ["a first read again after a restart that was counted", [1_000, [2_500, 1_500], [40, 40], 40], 2_540],
      ["a first read again tells less", [1_000, [2_500, 1_500], 30, [50, 20]], 2_520],
      ["a first read again tells more", [1_000, 9_000], 9_000],
    ] as Array<[string, Array<number | [number, number]>, number]>)("%s", (_name, reads, count) => {
      const h = counted();
      h.list(0, holder());
      for (const read of reads) h.told(1_000, { "c:one": read });
      h.list(15_000);
      expect(h.runs()).toMatchObject([{ usage: usage(15, count) }]);
    });

    test("a read without a count changes neither the count nor when it was told", () => {
      const h = counted();
      h.list(0, holder());
      h.told(1_000, { "c:one": 0 });
      for (const ms of [15_000, 30_000]) h.list(ms, holder());
      h.told(31_000, { "c:one": null });
      h.told(31_000, { "c:other": 7 });
      h.list(45_000);
      expect(h.runs()).toMatchObject([{ usage: usage(45, 0, true) }]);
    });

    test.each([
      [EVERY, 2, false],
      [EVERY, 3, true],
      [MINUTE, 2, false],
      [MINUTE, 3, true],
    ])("with a list every %p ms, told %p lists before the end, may be more: %p", (everyMs, lists, more) => {
      const h = counted(everyMs);
      h.list(0, holder());
      h.told(0, { "c:one": 100 });
      for (let i = 1; i < lists; i++) h.list(i * everyMs, holder());
      h.list(lists * everyMs);
      const expected = [{ usage: usage((lists * everyMs) / 1000, 100, more) }];
      expect(h.runs()).toMatchObject(expected);
      // Said once and for all: lists that are closer, or further apart, later on change nothing.
      for (const later of [EVERY, MINUTE]) {
        h.restart("clean", later);
        expect(h.runs()).toMatchObject(expected);
      }
    });

    test("may be more when nobody saw the end; without a count nothing is said", () => {
      const h = counted();
      h.list(0, holder(), holder({ id: "c:two" }));
      h.told(0, { "c:one": 100 });
      h.list(10 * MINUTE);
      expect(h.runs()).toMatchObject([
        { id: "c:one", endedUnseen: true, usage: usage(0, 100, true) },
        { id: "c:two", endedUnseen: true, usage: usage(0) },
      ]);
    });

    test.each([
      [30_000, false],
      [31_000, true],
    ])("of a run that is still going, %p ms after its count was told, may be more: %p", (ms, more) => {
      const h = counted();
      h.list(0, holder());
      h.told(0, { "c:one": 100 });
      for (const at of [15_000, 30_000]) h.list(at, holder());
      h.at(ms);
      expect(h.runs()).toMatchObject([{ endedAtS: null, usage: usage(ms / 1000, 100, more) }]);
      // The next count says it all again, once the figures are worked out afresh.
      h.told(ms + MINUTE - 1_000, { "c:one": [150, 50] });
      h.list(ms + MINUTE, holder());
      expect(h.runs()).toMatchObject([{ usage: usage(ms / 1000 + 60, 150) }]);
    });

    test("after a restart of the server the next read tells the count again; only what came before a restart of the engine is lost", () => {
      const h = counted();
      h.list(0, holder(), holder({ id: "c:two" }));
      h.told(1_000, { "c:one": 2_500, "c:two": 10 });
      h.told(2_000, { "c:one": [40, 40], "c:two": [20, 10] });
      h.restart("clean");
      h.list(15_000, holder(), holder({ id: "c:two" }));
      h.told(16_000, { "c:one": 100 });
      h.list(30_000);
      expect(h.runs()).toMatchObject([{ usage: usage(30, 100) }, { usage: usage(30) }]);
    });

    test("a new run of the same holder counts for itself", () => {
      const h = counted();
      h.list(0, holder());
      h.told(1_000, { "c:one": 2_500 });
      h.list(15_000);
      h.list(30_000, holder());
      h.told(31_000, { "c:one": 40 });
      h.list(45_000);
      expect(h.runs()).toMatchObject([{ usage: usage(15, 2_500) }, { usage: usage(15, 40) }]);
    });
  });

  test("a run from before the usage was kept has none, and is not worked out later", () => {
    const h = counted();
    h.list(0, holder());
    h.list(15_000);
    const db = new Database(join(dir, HOST_MONITOR_FILE));
    db.run("UPDATE runs SET facts = json_remove(facts, '$.usage')");
    db.close();
    h.restart("crash");
    expect(h.runs()).toMatchObject([{ id: "c:one", endedAtS: S0 + 15, usage: null }]);
    expect(h.asked).toHaveLength(1);
  });
});

describe("the steady part of a run", () => {
  const part = (toS: number): HostRunSteady => ({
    fromS: S0,
    toS,
    utilPercent: 90,
    powerW: 570,
    hottestC: 71,
    coveredS: toS - S0,
    tokensOutPerS: null,
    tokensCoveredS: null,
  });
  function counted() {
    const asked: Array<[id: string, untilS: number]> = [];
    const h = setup(undefined, undefined, (run, untilS) => {
      asked.push([run.id, untilS - S0]);
      return part(untilS);
    });
    return { ...h, asked };
  }

  test("is asked for once, when the end is written down, and kept with the run", () => {
    const h = counted();
    h.list(0, holder(), holder({ id: "c:two" }));
    h.list(15_000, holder(), holder({ id: "c:two" }));
    // Not while it goes on, whoever asks for the runs.
    expect(h.runs()).toMatchObject([{ steady: null }, { steady: null }]);
    expect(h.asked).toEqual([]);
    h.list(30_000, holder({ id: "c:two" }));
    h.list(45_000, holder({ id: "c:two" }));
    const expected = [
      { id: "c:one", endedAtS: S0 + 30, steady: part(S0 + 30) },
      { id: "c:two", endedAtS: null, steady: null },
    ];
    expect(h.runs()).toMatchObject(expected);
    h.restart("crash");
    expect(h.runs()).toMatchObject(expected);
    expect(h.asked).toEqual([["c:one", 30]]);
  });

  test("of a run that ended unseen: until its last sight", () => {
    const h = counted();
    h.list(0, holder());
    h.list(15_000, holder());
    h.list(10 * MINUTE);
    expect(h.asked).toEqual([["c:one", 15]]);
    expect(h.runs()).toMatchObject([{ endedUnseen: true, steady: part(S0 + 15) }]);
  });

  test.each([
    ["there is none", () => null],
    [
      "it cannot be worked out",
      () => {
        throw new Error("cannot read");
      },
    ],
  ])("when %s the run is kept without it, and says so in the file", (_name, steadyOf) => {
    const h = setup(undefined, undefined, steadyOf);
    h.list(0, holder());
    h.list(15_000);
    h.restart("crash");
    expect(h.runs()).toMatchObject([{ endedAtS: S0 + 15, steady: null }]);
    expect(h.saves.at(-1)!.runs[0]).toHaveProperty("steady", null);
  });

  describe("shared with another run", () => {
    /** Run c:one is on cards 0 and 1 for an hour, and its steady part is from the tenth minute to the fiftieth. */
    const PART = { ...part(S0), fromS: S0 + 10 * 60, toS: S0 + 50 * 60, coveredS: 40 * 60 };
    /** The lists of every minute until then; the others: from which minute to which they are there, and on which card. */
    function hour(others: Record<string, [from: number, to: number, card: number]>, untilMinute = 60, breakAt = -1) {
      const h = setup(undefined, MINUTE, (run) => (run.id === "c:one" ? PART : null));
      for (let minute = 0; minute <= untilMinute; minute++) {
        if (minute === breakAt) h.breakWrites(true);
        const there = Object.entries(others).filter(([, [from, to]]) => minute >= from && minute < to);
        const list = there.map(([id, [, , index]]) => holder({ id, cards: cards([index, 1]) }));
        if (minute < 60) list.push(holder({ cards: cards([0, 1], [1, 1]) }));
        if (minute < breakAt || breakAt < 0) h.list(minute * MINUTE, ...list);
        else expect(() => h.list(minute * MINUTE, ...list)).toThrow("disk full");
      }
      return h;
    }
    const sharedIn = (h: ReturnType<typeof setup>, rangeS: number) =>
      h.runs(rangeS).find((run) => run.id === "c:one")!.steady!.shared;

    test("that ended inside the part, also before the range that was asked", () => {
      const h = hour({ "c:brief": [20, 25, 1] });
      expect(h.runs(600).map((run) => run.id)).toEqual(["c:one"]);
      expect(h.runs(HOUR_S).map((run) => run.id)).toEqual(["c:one", "c:brief"]);
      expect([600, HOUR_S].map((rangeS) => sharedIn(h, rangeS))).toEqual([true, true]);
      h.restart("crash");
      expect([600, HOUR_S].map((rangeS) => sharedIn(h, rangeS))).toEqual([true, true]);
    });

    test.each<[why: string, other: [from: number, to: number, card: number], shared: boolean]>([
      ["it is still going since the middle of the part", [30, 99, 0], true],
      ["it was there first and is still going", [0, 99, 0], true],
      ["it was there for the first minute of the part", [2, 11, 0], true],
      ["it came in the last minute of the part", [49, 55, 0], true],
      ["it is still going on another card", [0, 99, 2], false],
      ["it was inside the part on another card", [20, 25, 3], false],
      ["it was gone when the part began", [2, 10, 0], false],
      ["it came when the part was over", [50, 55, 0], false],
      ["it came after the part and is still going", [55, 99, 0], false],
    ])("when %s", (_why, other, shared) => {
      expect(sharedIn(hour({ "c:other": other }), HOUR_S)).toBe(shared);
    });

    test("not when it ended before the part and the file still has it as going on", () => {
      const h = hour({ "c:early": [2, 8, 0] }, 60, 5);
      expect(h.openInFile()).toContain("c:early");
      expect(sharedIn(h, HOUR_S)).toBe(false);
    });

    test("when the file has nothing of it yet", () => {
      expect(sharedIn(hour({ "c:late": [20, 25, 0] }, 60, 15), 600)).toBe(true);
    });

    test("a run without a steady part has none, and then nothing more is read", () => {
      const h = hour({ "c:brief": [20, 25, 1] }, 59);
      expect(h.runs()).toMatchObject([{ steady: null }, { steady: null }]);
      expect(h.read).toHaveLength(1);
    });

    test("is found with one read for all runs, and never stored", () => {
      const h = setup(undefined, MINUTE, (run, untilS) => ({ ...part(untilS), fromS: run.firstSeenS, coveredS: 60 }));
      for (let minute = 0; minute < 30; minute++) h.list(minute * MINUTE, holder({ id: `c:${minute}` }));
      const { runs } = h.query();
      expect(runs).toHaveLength(30);
      // One after the other on the same card: none shares it.
      expect(runs.map((run) => run.steady?.shared)).toEqual([...Array(29).fill(false), undefined]);
      expect(h.read).toEqual([
        [S0 + 29 * 60 - HOUR_S, S0 + 29 * 60],
        [S0, S0 + 29 * 60],
      ]);
      h.restart("clean");
      const db = new Database(join(dir, HOST_MONITOR_FILE));
      const rows = db.query<{ facts: string }, []>("SELECT facts FROM runs").all();
      db.close();
      expect(rows).toHaveLength(30);
      for (const { facts } of rows) expect(facts).not.toContain("shared");
    });

    describe("is worked out once for a run that ended", () => {
      /** The stretches that an answer read of the record, and what it says of each run that has a part. */
      const answer = (h: ReturnType<typeof setup>) => {
        const before = h.read.length;
        const runs = h.runs(2 * HOUR_S);
        const shared = runs.flatMap(({ id, steady }) => (steady ? [[id, steady.shared]] : []));
        return { reads: h.read.slice(before + 1), shared };
      };
      const PART_READ: [fromS: number, toS: number] = [PART.fromS, PART.toS];

      test("and the next answer reads nothing more for it", () => {
        const h = hour({ "c:brief": [20, 25, 1], "c:going": [30, 99, 0] }, 61);
        expect(answer(h)).toEqual({ reads: [PART_READ], shared: [["c:one", true]] });
        expect(answer(h)).toEqual({ reads: [], shared: [["c:one", true]] });
        h.list(62 * MINUTE, holder({ id: "c:going" }));
        expect(answer(h)).toEqual({ reads: [], shared: [["c:one", true]] });
      });

      test("and one that ends between two answers is worked out in the second, over its own part", () => {
        const h = setup(undefined, MINUTE, (run, untilS) => ({ ...part(untilS), fromS: run.firstSeenS, coveredS: 60 }));
        const at = (minute: number, ...ids: string[]) => h.list(minute * MINUTE, ...ids.map((id) => holder({ id })));
        at(0, "c:first");
        at(1, "c:second");
        expect(answer(h)).toEqual({ reads: [[S0, S0 + 60]], shared: [["c:first", false]] });
        at(2, "c:second", "c:third");
        at(3, "c:third");
        const shared = [["c:first", false], ["c:second", true]];
        expect(answer(h)).toEqual({ reads: [[S0 + 60, S0 + 180]], shared });
        expect(answer(h)).toEqual({ reads: [], shared });
      });

      test("but a part that is filled in later, or is another one, is worked out anew", () => {
        const h = setup(undefined, MINUTE);
        h.list(0, holder());
        h.list(MINUTE, holder(), holder({ id: "c:two" }));
        h.list(2 * MINUTE, holder());
        h.list(3 * MINUTE);
        expect(answer(h)).toEqual({ reads: [], shared: [] });
        const filled = (fromS: number, toS: number) => h.fill("c:one", S0, { ...part(toS), fromS, toS, coveredS: 60 });
        filled(S0, S0 + 60);
        expect(answer(h)).toEqual({ reads: [[S0, S0 + 60]], shared: [["c:one", false]] });
        filled(S0, S0 + 120);
        expect(answer(h)).toEqual({ reads: [[S0, S0 + 120]], shared: [["c:one", true]] });
      });

      test("and anew when a run that was there meanwhile gains a card", () => {
        const h = hour({ "c:other": [0, 99, 2] });
        expect(answer(h).shared).toEqual([["c:one", false]]);
        h.list(61 * MINUTE, holder({ id: "c:other", cards: cards([0, 1], [2, 1]) }));
        expect(answer(h)).toEqual({ reads: [PART_READ], shared: [["c:one", true]] });
      });

      test("and anew when the clock was set back and a run begins inside the part", () => {
        const h = hour({});
        expect(answer(h).shared).toEqual([["c:one", false]]);
        h.list(30 * MINUTE, holder({ id: "c:new" }));
        expect(answer(h)).toEqual({ reads: [PART_READ], shared: [["c:one", true]] });
      });

      test.each([[2, 0], [1, 1]])("and all of it is dropped when more than %i are known", (mostKnown, reads) => {
        const steadyOf = (run: HostRun, untilS: number) => ({ ...part(untilS), fromS: run.firstSeenS, coveredS: 60 });
        const h = setup(undefined, MINUTE, steadyOf, mostKnown);
        h.list(0, holder({ id: "c:first" }));
        h.list(MINUTE, holder({ id: "c:second" }));
        h.list(2 * MINUTE);
        const shared = [["c:first", false], ["c:second", false]];
        expect(answer(h)).toMatchObject({ shared });
        expect(answer(h)).toEqual({ reads: Array(reads).fill([S0, S0 + 120]), shared });
      });
    });
  });

  test("a label that was stored with a run that is still going stays with it until its end", () => {
    const h = setup();
    h.list(0, holder());
    const db = new Database(join(dir, HOST_MONITOR_FILE));
    db.run("UPDATE runs SET facts = json_set(facts, '$.label', 'variant two')");
    db.close();
    h.restart("crash");
    h.list(15_000, holder());
    h.list(30_000);
    h.restart("crash");
    expect(h.runs()).toMatchObject([{ endedAtS: S0 + 30, label: "variant two" }]);
  });
});

describe("what is answered", () => {
  test("the runs that overlap the range, oldest first", () => {
    const h = setup();
    h.list(0, holder({ id: "c:long" }), holder({ id: "c:early" }));
    h.list(15_000, holder({ id: "c:long" }));
    for (let ms = 30_000; ms <= 5 * MINUTE; ms += EVERY) h.list(ms, holder({ id: "c:long" }));
    h.list(5 * MINUTE + EVERY, holder({ id: "c:long" }), holder({ id: "c:late" }));
    expect(h.runs(60).map((run) => run.id)).toEqual(["c:long", "c:late"]);
    expect(h.runs(300).map((run) => run.id)).toEqual(["c:early", "c:long", "c:late"]);
  });

  test("at most 200 unread stretches: those with the shortest reads between them are told as one, none is dropped", () => {
    const h = setup();
    // 150 short reads a minute apart, two hours of steady reads, 150 short reads again.
    const gaps: Array<[fromS: number, toS: number]> = [];
    let ms = 0;
    const shortReads = (times: number) => {
      for (let i = 0; i < times; i++) {
        h.list(ms);
        h.list(ms + EVERY);
        gaps.push([S0 + (ms + EVERY) / 1000, S0 + (ms + 5 * EVERY) / 1000]);
        ms += 5 * EVERY;
      }
    };
    shortReads(150);
    const steadyFromS = S0 + ms / 1000;
    for (let i = 0; i < 480; i++, ms += EVERY) h.list(ms);
    const steadyToS = S0 + (ms - EVERY) / 1000;
    gaps.pop();
    shortReads(150);
    gaps.pop();
    h.at(ms - 4 * EVERY);

    const { unknown, fromS, toS } = h.query(86_400);
    expect(unknown.length).toBeLessThanOrEqual(200);
    expect(unknown.length).toBeGreaterThan(1);
    for (const [index, stretch] of unknown.entries()) {
      expect(stretch.fromS).toBeLessThan(stretch.toS);
      expect(stretch.fromS).toBeGreaterThanOrEqual(fromS);
      expect(stretch.toS).toBeLessThanOrEqual(toS);
      if (index > 0) expect(stretch.fromS).toBeGreaterThan(unknown[index - 1]!.toS);
      // Two hours of reads are no gap, however many gaps there are around them.
      expect(stretch.toS <= steadyFromS || stretch.fromS >= steadyToS).toBe(true);
    }
    for (const [gapFromS, gapToS] of gaps) {
      expect(unknown.some((s) => s.fromS <= gapFromS && s.toS >= gapToS)).toBe(true);
    }
  });

  test("a few unread stretches are answered as they are", () => {
    const h = setup();
    h.list(0);
    h.list(5 * EVERY);
    h.list(6 * EVERY);
    h.list(11 * EVERY);
    h.at(11 * EVERY);
    // The time before the first list touches the first gap: one stretch.
    expect(h.query(600).unknown).toEqual([
      { fromS: S0 + 165 - 600, toS: S0 + 75 },
      { fromS: S0 + 90, toS: S0 + 165 },
    ]);
  });

  test("at most 200: the ones that ended last stay, and one still going is never left out", () => {
    const h = setup();
    const going = holder({ id: "c:going" });
    for (let i = 0; i < 199; i++) h.list(i * EVERY, going, holder({ id: `c:${i}` }));
    let answer = h.query(HOUR_S);
    expect(answer.runs).toHaveLength(200);
    expect(answer.truncated).toBe(false);
    for (let i = 199; i < 210; i++) h.list(i * EVERY, going, holder({ id: `c:${i}` }));
    answer = h.query(HOUR_S);
    expect(answer.truncated).toBe(true);
    expect(answer.runs).toHaveLength(200);
    expect(answer.runs.slice(0, 2).map((run) => run.id)).toEqual(["c:going", "c:11"]);
    expect(answer.runs.at(-1)!.id).toBe("c:209");
  });
});

test("a run that is new after a stretch without a list began unseen, and keeps that until its end", () => {
  const h = setup();
  const marks = () => h.runs().map(({ id, beganUnseen, endedAtS }) => [id, beganUnseen, endedAtS === null]);
  // Before the first list ever nobody looked either.
  h.list(0, holder());
  h.list(EVERY, holder(), holder({ id: "c:two" }));
  h.list(10 * MINUTE, holder(), holder({ id: "c:three" }));
  expect(marks()).toEqual([["c:one", true, true], ["c:two", undefined, false], ["c:three", true, true]]);
  h.restart("crash");
  h.list(10 * MINUTE + EVERY, holder());
  h.list(10 * MINUTE + 2 * EVERY);
  expect(marks()).toEqual([["c:one", true, false], ["c:two", undefined, false], ["c:three", true, false]]);
});

test("a run is told when it is first seen and when it is gone, and whether nothing was read then", () => {
  const store = createHostMonitorStore({ dir, intervalMs: 5_000, now: () => T0 });
  stores.push(store);
  const told: Array<[string, string, boolean]> = [];
  const record = createHostRunsRecord({
    store,
    holdersEveryMs: EVERY,
    now: () => T0,
    onChange: (kind, { id }, unseen) => told.push([kind, id, unseen]),
  });
  const list = (ms: number, ...ids: string[]) =>
    record.record({ atMs: T0 + ms, list: ids.map((id) => holder({ id })) });
  // The first list: these were there before anybody looked.
  list(0, "c:one");
  list(EVERY, "c:one", "c:two");
  expect(told).toEqual([["run-began", "c:two", false]]);
  told.length = 0;
  list(10 * MINUTE, "c:two", "c:three");
  list(10 * MINUTE + EVERY, "c:three");
  expect(told).toEqual([
    ["run-ended", "c:one", true],
    ["run-began", "c:three", true],
    ["run-ended", "c:two", false],
  ]);
});

test("a run whose holder named no engine in the end is told with the engine it had", () => {
  const store = createHostMonitorStore({ dir, intervalMs: 5_000, now: () => T0 });
  stores.push(store);
  const told: Array<[string, HostRun]> = [];
  const record = createHostRunsRecord({
    store,
    holdersEveryMs: EVERY,
    now: () => T0,
    onChange: (kind, run) => told.push([kind, run]),
  });
  record.record({ atMs: T0, list: [holder()] });
  record.record({ atMs: T0 + EVERY, list: [holder({ engine: null, model: null, settings: [] })] });
  record.record({ atMs: T0 + 2 * EVERY, list: [] });
  expect(told).toMatchObject([
    [
      "run-ended",
      {
        engine: "vLLM",
        model: "example-org/example-model",
        settings: [{ name: "port", value: "8000" }],
        endedAtS: S0 + 30,
      },
    ],
  ]);
});

test("a container was seen when it had a run at any time, in the file or not yet; a process is none", () => {
  const h = setup();
  const long = (short: string) => short.padEnd(64, "0");
  const [ended, second, open, never] = ["a1a1a1a1a1a1", "b2b2b2b2b2b2", "c3c3c3c3c3c3", "d4d4d4d4d4d4"] as const;
  h.list(-10 * HOUR_S * 1000, holder({ id: `c:${long(ended)}` }), holder({ id: `c:${long(second)}#2` }));
  h.list(-10 * HOUR_S * 1000 + EVERY);
  h.breakWrites(true);
  expect(() => h.list(0, holder({ id: `c:${long(open)}` }), holder({ id: `p:${never}`, kind: "process" }))).toThrow("disk full");
  const all = [never, open, second, ended];
  expect([...h.seen(all)].sort()).toEqual([ended, second, open]);
  // One that ended and waits for the file.
  expect(() => h.list(EVERY)).toThrow("disk full");
  expect([...h.seen(all)].sort()).toEqual([ended, second, open]);
  h.breakWrites(false);
  h.list(2 * EVERY);
  h.restart("crash");
  expect([...h.seen(all)].sort()).toEqual([ended, second, open]);
  expect([...h.seen([never])]).toEqual([]);
});

test("the reference of a run is the first 12 hexadecimal digits of the SHA-256 of its key", () => {
  // The published example of SHA-256: "abc" is ba7816bf 8f01cfea and so on.
  expect(runRefOf({ id: "abc" })).toBe("ba7816bf8f01");
  const digits = (key: string) => createHash("sha256").update(Buffer.from(key, "utf8")).digest("hex").slice(0, 12);
  expect(runRefOf({ id: "c:one", firstSeenS: S0 })).toBe(digits("c:one@1800000000"));
  expect(runRefOf({ id: "c:one", firstSeenS: S0 + 1 })).toBe(digits("c:one@1800000001"));
  expect(runRefOf({ id: "r:c:0a1b2c3d4e5f" })).toBe(digits("r:c:0a1b2c3d4e5f"));
  expect(runRefOf({ id: "c:příklad", firstSeenS: S0 })).toBe(digits("c:příklad@1800000000"));
});

test("a run is found by its key as the list tells it: going on, ended, and long before any range", () => {
  let asked = 0;
  const h = setup(() => {
    asked++;
    return { utilPercent: 50, powerW: null, energyWh: null, hottestC: 60, coveredS: 10, lengthS: 10, tokensOutPerS: null };
  });
  h.list(0, holder(), holder({ id: "c:two" }));
  h.list(EVERY, holder(), holder({ id: "c:two" }));
  const [first] = h.runs();
  expect(first).toMatchObject({ id: "c:one", endedAtS: null, usage: { utilPercent: 50 } });
  const before = asked;
  expect(h.find(`c:one@${S0}`)).toEqual([first!]);
  // What it used so far is that of the list, not worked out again.
  expect(asked).toBe(before);
  h.list(2 * EVERY, holder({ id: "c:two" }));
  // The same holder comes back: another run.
  h.list(3 * EVERY, holder(), holder({ id: "c:two" }));
  expect(h.find(`c:one@${S0}`)).toMatchObject([{ id: "c:one", firstSeenS: S0, endedAtS: S0 + 30 }]);
  expect(h.find(`c:one@${S0 + 45}`)).toMatchObject([{ id: "c:one", firstSeenS: S0 + 45, endedAtS: null }]);
  expect(h.find(`c:one@${S0 + 15}`, "c:one", "")).toEqual([]);
  h.list(4 * EVERY);
  h.at(20 * 24 * HOUR_S * 1000);
  h.restart("crash");
  expect(h.runs()).toEqual([]);
  expect(h.find(`c:one@${S0}`, `c:two@${S0}`).map(({ id, endedAtS }) => [id, endedAtS]).sort()).toEqual([
    ["c:one", S0 + 30],
    ["c:two", S0 + 60],
  ]);
});

test("a run that the file does not have yet is found, and one it has as still going is told as ended", () => {
  const h = setup();
  const key = (id: string, afterS: number) => `${id}@${S0 + afterS}`;
  h.list(0, holder({ id: "c:kept" }));
  h.breakWrites(true);
  expect(() => h.list(EVERY, holder({ id: "c:kept" }), holder())).toThrow("disk full");
  expect(h.find(key("c:one", 15))).toMatchObject([{ id: "c:one", endedAtS: null }]);
  expect(() => h.list(2 * EVERY)).toThrow("disk full");
  expect(h.openInFile()).toEqual(["c:kept"]);
  expect(h.find(key("c:one", 15))).toMatchObject([{ id: "c:one", endedAtS: S0 + 30 }]);
  expect(h.find(key("c:kept", 0))).toMatchObject([{ id: "c:kept", endedAtS: S0 + 30 }]);
});

test("a steady part says also in a run that was looked up whether it was shared", () => {
  const part = (run: HostRun): HostRunSteady | null =>
    run.id !== "c:one"
      ? null
      : { fromS: S0, toS: S0 + 30, coveredS: 30, utilPercent: 90, powerW: null, hottestC: null, tokensOutPerS: null, tokensCoveredS: null };
  const h = setup(undefined, EVERY, part);
  h.list(0, holder(), holder({ id: "c:two" }));
  h.list(EVERY, holder(), holder({ id: "c:two" }));
  h.list(2 * EVERY, holder(), holder({ id: "c:two" }));
  h.list(3 * EVERY, holder({ id: "c:two" }));
  h.restart("clean");
  expect(h.find(`c:one@${S0}`)).toMatchObject([{ steady: { fromS: S0, toS: S0 + 30, shared: true } }]);
});

test("the newest run of a container is found by the beginning of its id, in the file or not yet", () => {
  const h = setup();
  const [short, never] = ["a1a1a1a1a1a1", "b2b2b2b2b2b2"] as const;
  const id = `c:${short.padEnd(64, "0")}`;
  h.list(0, holder({ id }), holder({ id: `p:${never}`, kind: "process" }));
  expect(h.newestOf(short)).toMatchObject({ id, firstSeenS: S0, endedAtS: null });
  h.list(EVERY);
  expect(h.newestOf(short)).toMatchObject({ id, firstSeenS: S0, endedAtS: S0 + 15 });
  h.breakWrites(true);
  expect(() => h.list(2 * EVERY, holder({ id: `${id}#2` }))).toThrow("disk full");
  expect(h.newestOf(short)).toMatchObject({ id: `${id}#2`, firstSeenS: S0 + 30, endedAtS: null });
  expect(() => h.list(3 * EVERY)).toThrow("disk full");
  expect(h.newestOf(short)).toMatchObject({ id: `${id}#2`, firstSeenS: S0 + 30, endedAtS: S0 + 45 });
  expect(h.newestOf(never)).toBeNull();
  h.breakWrites(false);
  h.list(4 * EVERY);
  const damage = (which: string) => {
    const db = new Database(join(dir, HOST_MONITOR_FILE));
    db.query("UPDATE runs SET facts = '{}' WHERE id = ?").run(which);
    db.close();
  };
  // An older row that cannot be read takes nothing from the newest; that one itself is not passed over.
  damage(id);
  expect(h.newestOf(short)).toMatchObject({ id: `${id}#2`, endedAtS: S0 + 45 });
  damage(`${id}#2`);
  expect(() => h.newestOf(short)).toThrow();
});

test("a run whose row cannot be read is not told as one that is not there", () => {
  const h = setup();
  h.list(0, holder(), holder({ id: "c:two" }));
  h.list(EVERY);
  const db = new Database(join(dir, HOST_MONITOR_FILE));
  db.query("UPDATE runs SET facts = '{}' WHERE id = 'c:one'").run();
  db.close();
  expect(() => h.find(`c:one@${S0}`)).toThrow();
  expect(h.find(`c:two@${S0}`)).toHaveLength(1);
});
