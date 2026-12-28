import { describe, expect, test } from "bun:test";
import {
  HOST_PAUSE_GOES_ON,
  HOST_READ_KINDS,
  HOST_READ_SERIES,
  HOST_READ_SOURCES,
  MAX_PAUSES,
  countsOfWindow,
  createHostPauses,
  createHostReadsLedger,
  type HostReadRow,
} from "./host-monitor-reads";

// The ledger alone, with a clock and a time of day of the test's own: nothing is read here.
// That every reader counts what it really does is tested beside each reader.

const T0 = 1_800_000_000_000;
const S0 = T0 / 1000;
const MINUTE = 60_000;
const DAY = 86_400_000;

/** The clock goes on by itself only here; the time of day may be set. */
function setup() {
  const at = { clockMs: 0, nowMs: T0 };
  const ledger = createHostReadsLedger({ now: () => at.nowMs, clock: () => at.clockMs });
  const pass = (ms: number) => {
    at.clockMs += ms;
    at.nowMs += ms;
  };
  /** The rows by key, of all minutes. */
  const rowsOf = (key: string): HostReadRow[] => ledger.unwritten().filter((row) => row.key === key);
  return { at, ledger, pass, rowsOf };
}

test("twenty kinds, in one order, the six of the rest of DeckTerm last, and a fixed list of 43 series for them", () => {
  expect(HOST_READ_KINDS).toEqual([
    "cards", "card-list", "processes", "engines", "records", "slot", "server", "flows", "volumes", "groups", "health", "pause-file",
    "services", "service-actions",
    "toolbar", "process-list", "self-check", "own-tmux", "operators", "list-git",
  ]);
  expect(HOST_READ_KINDS.filter((kind) => HOST_READ_SOURCES[kind] === "deckterm")).toEqual(HOST_READ_KINDS.slice(14));
  // Only these two are asked of the host's helper.
  expect(HOST_READ_KINDS.filter((kind) => HOST_READ_SOURCES[kind] === "helper")).toEqual(["services", "service-actions"]);
  expect(HOST_READ_SERIES.size).toBe(43);
  for (const key of ["reads.cards", "reads.card-list.failed", "reads.processes.files", "reads.cards.starts", "reads.slot", "reads.slot.failed", "reads.pause-file", "reads.services", "reads.services.failed", "reads.service-actions", "reads.service-actions.failed", "reads.list-git", "reads.own-tmux.failed", "reads.deckterm"]) {
    expect([key, HOST_READ_SERIES.has(key)]).toEqual([key, true]);
  }
});

describe("one read", () => {
  test("is open until its end, and then counted with its time", () => {
    const { ledger, pass, rowsOf } = setup();
    expect(ledger.of("health")).toEqual({
      times: 0, failures: 0, totalMs: 0, longestMs: 0, files: 0, lastAtMs: null, failingSinceMs: null, lastOutcome: null, open: 0,
    });
    const read = ledger.begin("health");
    expect(ledger.of("health")).toMatchObject({ times: 0, open: 1, lastAtMs: null });
    expect(ledger.unwritten()).toEqual([]);
    pass(40);
    read.end("whole");
    pass(1_000);
    const second = ledger.begin("health");
    pass(100);
    second.end("part");
    expect(ledger.of("health")).toMatchObject({
      times: 2, failures: 0, totalMs: 140, longestMs: 100, lastAtMs: T0 + 1_140, failingSinceMs: null, lastOutcome: "part", open: 0,
    });
    expect(rowsOf("reads.health")).toEqual([{ atS: S0, key: "reads.health", count: 2, total: 140, max: 100 }]);
    // No other kind has anything of it.
    expect(HOST_READ_KINDS.filter((kind) => ledger.of(kind).times > 0)).toEqual(["health"]);
  });

  test("its time does not follow the time of day, which may be set meanwhile", () => {
    const { at, ledger } = setup();
    const read = ledger.begin("groups");
    at.clockMs += 30;
    at.nowMs -= 3_600_000;
    read.end("whole");
    expect(ledger.of("groups")).toMatchObject({ totalMs: 30, lastAtMs: T0 - 3_600_000 });
  });

  test("a failure is counted among the times, and failing begins with the first one since a good read", () => {
    const { ledger, pass, rowsOf } = setup();
    const end = (outcome: "whole" | "part" | "failed" | "missing") => {
      pass(1_000);
      ledger.begin("volumes").end(outcome);
    };
    end("whole");
    end("failed");
    end("failed");
    expect(ledger.of("volumes")).toMatchObject({ times: 3, failures: 2, failingSinceMs: T0 + 2_000, lastOutcome: "failed" });
    // What lacked something is no failure, and neither is what this server does not have.
    for (const outcome of ["part", "missing", "whole"] as const) {
      end("failed");
      end(outcome);
      expect(ledger.of("volumes")).toMatchObject({ failingSinceMs: null, lastOutcome: outcome });
    }
    expect(ledger.of("volumes")).toMatchObject({ times: 9, failures: 5 });
    expect(rowsOf("reads.volumes.failed")).toMatchObject([{ count: 5, total: 5, max: 1 }]);
  });

  test("one that is given up fails at once, with the time it had, and stays open until it returns", () => {
    const { ledger, pass, rowsOf } = setup();
    const read = ledger.begin("groups");
    pass(2_000);
    read.gaveUp();
    expect(ledger.of("groups")).toMatchObject({ times: 1, failures: 1, open: 1, totalMs: 2_000, failingSinceMs: T0 + 2_000 });
    pass(60_000);
    // It came back after all: nothing is counted twice, and it was no good read.
    read.end("whole");
    expect(ledger.of("groups")).toMatchObject({ times: 1, failures: 1, open: 0, totalMs: 2_000, failingSinceMs: T0 + 2_000, lastOutcome: "failed" });
    expect(rowsOf("reads.groups")).toEqual([{ atS: S0, key: "reads.groups", count: 1, total: 2_000, max: 2_000 }]);
  });

  test("one of which only a part hangs counts as what the rest of it brought, and stays open all the same", () => {
    const { ledger, pass } = setup();
    const read = ledger.begin("records");
    pass(2_000);
    read.gaveUp("part");
    expect(ledger.of("records")).toMatchObject({ times: 1, failures: 0, open: 1, totalMs: 2_000, lastOutcome: "part" });
    pass(60_000);
    read.end("part");
    expect(ledger.of("records")).toMatchObject({ times: 1, failures: 0, open: 0, totalMs: 2_000 });
  });

  test("whoever waits for its end is told when it has come back, not when it is given up", () => {
    const { ledger } = setup();
    const open: number[] = [];
    ledger.whenOneEnds(() => open.push(ledger.of("processes").open));
    const [read, other] = [ledger.begin("processes"), ledger.round("processes").begin()];
    read.gaveUp();
    expect(open).toEqual([]);
    read.end("whole", 3);
    read.end("whole", 3);
    other.end("part");
    expect(open).toEqual([1, 0]);
  });

  test("all that is written of one outcome has one moment, also when a minute ends meanwhile", () => {
    // Every look at the time of day finds it later: the second one is in the next minute.
    let nowMs = T0 + MINUTE - 1;
    const ledger = createHostReadsLedger({ now: () => nowMs++, clock: () => 0 });
    ledger.begin("processes").end("failed", 3);
    expect(ledger.unwritten().map(({ atS, key }) => [atS, key])).toEqual([
      [S0, "reads.processes"],
      [S0, "reads.processes.failed"],
      [S0, "reads.processes.files"],
    ]);
    expect(ledger.of("processes")).toMatchObject({ lastAtMs: T0 + MINUTE - 1, failingSinceMs: T0 + MINUTE - 1 });
    ledger.written();
    nowMs = T0 + 2 * MINUTE - 1;
    ledger.round("engines").begin().gaveUp();
    expect(ledger.unwritten().map(({ atS, key }) => [atS, key])).toEqual([
      [S0 + 60, "reads.engines"],
      [S0 + 60, "reads.engines.failed"],
    ]);
  });

  test("after its end nothing that is said of it counts", () => {
    const { ledger } = setup();
    const read = ledger.begin("engines");
    read.end("whole");
    read.gaveUp();
    read.end("failed");
    expect(ledger.of("engines")).toMatchObject({ times: 1, failures: 0, open: 0 });
  });

  test("the files are added up, also those of a read that was given up before", () => {
    const { ledger, rowsOf } = setup();
    ledger.begin("processes").end("whole", 6);
    const late = ledger.begin("processes");
    late.gaveUp();
    late.end("part", 5);
    expect(ledger.of("processes")).toMatchObject({ times: 2, files: 11 });
    expect(rowsOf("reads.processes.files")).toMatchObject([{ count: 2, total: 11, max: 6 }]);
  });
});

describe("a round of reads", () => {
  test("each is counted for itself; the state is the round's, and it fails from the first one in a row that had a failure", () => {
    const { ledger, pass } = setup();
    const round = (...outcomes: Array<"whole" | "part" | "failed">) => {
      const own = ledger.round("engines");
      const reads = outcomes.map(() => own.begin());
      own.end();
      for (const [i, read] of reads.entries()) {
        pass(1_000);
        read.end(outcomes[i]!);
      }
      return ledger.of("engines");
    };
    expect(round("whole", "failed")).toMatchObject({ times: 2, failures: 1, failingSinceMs: T0 + 2_000, lastOutcome: "failed" });
    expect(round("failed", "whole")).toMatchObject({ times: 4, failures: 2, failingSinceMs: T0 + 2_000, lastOutcome: "failed" });
    expect(round("part", "whole")).toMatchObject({ times: 6, failures: 2, failingSinceMs: null, lastOutcome: "part" });
    expect(round("whole", "whole")).toMatchObject({ times: 8, failures: 2, failingSinceMs: null, lastOutcome: "whole" });
  });

  test("a good answer says nothing before the others have come, and what is left of an earlier round nothing any more", () => {
    const { ledger, pass } = setup();
    const early = ledger.round("engines");
    const [late, good] = [early.begin(), early.begin()];
    good.end("whole");
    // The round is not over: another one may begin.
    expect(ledger.of("engines")).toMatchObject({ times: 1, lastOutcome: null });
    early.end();
    expect(ledger.of("engines").lastOutcome).toBeNull();
    pass(1_000);
    const next = ledger.round("engines");
    next.begin().end("failed");
    next.end();
    late.end("part");
    expect(ledger.of("engines")).toMatchObject({ times: 3, failures: 1, open: 0, failingSinceMs: T0 + 1_000, lastOutcome: "failed" });
  });

  test("one that asked nothing says nothing: neither that all is well nor that the failure is over", () => {
    const { ledger, pass } = setup();
    ledger.round("engines").end();
    expect(ledger.of("engines")).toMatchObject({ times: 0, lastOutcome: null, failingSinceMs: null });
    const failing = ledger.round("engines");
    failing.begin().end("failed");
    failing.end();
    pass(15_000);
    ledger.round("engines").end();
    expect(ledger.of("engines")).toMatchObject({ times: 1, failures: 1, failingSinceMs: T0, lastOutcome: "failed" });
  });
});

describe("a round that is cut short", () => {
  test("it is counted and says nothing about the state: what failed before goes on failing since then", () => {
    const { ledger, pass } = setup();
    const failing = ledger.round("engines");
    failing.begin().end("failed");
    failing.end();
    const sinceMs = ledger.of("engines").failingSinceMs;
    expect(sinceMs).not.toBeNull();
    pass(15_000);
    const cut = ledger.round("engines");
    const read = cut.begin();
    cut.abandon();
    read.end("part");
    cut.end();
    expect(ledger.of("engines")).toMatchObject({ times: 2, failures: 1, open: 0, failingSinceMs: sinceMs, lastOutcome: "failed" });
    // One that had failed before it was cut short has said so.
    pass(15_000);
    const good = ledger.round("engines");
    good.begin().end("whole");
    good.end();
    expect(ledger.of("engines")).toMatchObject({ failingSinceMs: null, lastOutcome: "whole" });
    pass(15_000);
    const late = ledger.round("engines");
    const [bad, open] = [late.begin(), late.begin()];
    bad.end("failed");
    const againMs = ledger.of("engines").failingSinceMs;
    late.abandon();
    open.end("part");
    late.end();
    expect(againMs).not.toBeNull();
    expect(ledger.of("engines")).toMatchObject({ failingSinceMs: againMs, lastOutcome: "failed" });
  });
});

describe("the cards' program", () => {
  test("its samples are counted without a time, its starts apart, and an end that nobody asked for is a failure", () => {
    const { ledger, pass, rowsOf } = setup();
    expect(ledger.reader()).toEqual({ pid: null, startedAtMs: null, starts: 0 });
    ledger.readerStarted(4711);
    pass(5_000);
    ledger.sample();
    ledger.sample();
    expect(ledger.reader()).toEqual({ pid: 4711, startedAtMs: T0, starts: 1 });
    expect(ledger.of("cards")).toMatchObject({ times: 2, failures: 0, totalMs: 0, longestMs: 0, open: 0, lastAtMs: T0 + 5_000 });
    ledger.readerEnded(true);
    expect(ledger.reader()).toEqual({ pid: null, startedAtMs: null, starts: 1 });
    // The failure is the program's: no sample is counted with it.
    expect(ledger.of("cards")).toMatchObject({ times: 2, failures: 1, failingSinceMs: T0 + 5_000 });
    ledger.readerStarted(null);
    ledger.sample();
    expect(ledger.of("cards")).toMatchObject({ times: 3, failures: 1, failingSinceMs: null });
    ledger.readerEnded(false);
    expect(ledger.of("cards").failures).toBe(1);
    expect(rowsOf("reads.cards.starts")).toMatchObject([{ count: 2 }]);
    expect(rowsOf("reads.cards")).toEqual([{ atS: S0, key: "reads.cards", count: 3, total: 0, max: 0 }]);
  });
});

describe("what waits for the history", () => {
  test("each read by the minute in which it ended, until it is written", () => {
    const { ledger, pass } = setup();
    const long = ledger.begin("server");
    pass(MINUTE - 1);
    ledger.begin("flows").end("whole");
    pass(1);
    long.end("whole");
    expect(ledger.unwritten()).toEqual([
      { atS: S0, key: "reads.flows", count: 1, total: 0, max: 0 },
      { atS: S0 + 60, key: "reads.server", count: 1, total: MINUTE, max: MINUTE },
      // With the server's own figures: the rest of DeckTerm was counted too.
      { atS: S0 + 60, key: "reads.deckterm", count: 1, total: 1, max: 1 },
    ]);
    // Asking does not write it.
    expect(ledger.unwritten()).toHaveLength(3);
    ledger.written();
    expect(ledger.unwritten()).toEqual([]);
    // The counts since the start stay.
    expect(ledger.of("server").times).toBe(1);
  });

  test("a sample in which nothing is read leaves one value of the mark, and no read of any kind", () => {
    const { ledger, pass } = setup();
    ledger.idleTick();
    expect(ledger.unwritten()).toEqual([{ atS: S0, key: "reads.deckterm", count: 1, total: 1, max: 1 }]);
    expect(HOST_READ_KINDS.map((kind) => ledger.of(kind)).filter(({ times, open, lastAtMs }) => times > 0 || open > 0 || lastAtMs !== null)).toEqual([]);
    ledger.written();
    expect(ledger.unwritten()).toEqual([]);
    // A minute in which the pause begins: two reads of the server, and three samples without.
    ledger.begin("server").end("whole");
    ledger.begin("server").end("whole");
    for (let i = 0; i < 3; i++) ledger.idleTick();
    pass(MINUTE);
    ledger.idleTick();
    expect(ledger.unwritten()).toEqual([
      { atS: S0, key: "reads.server", count: 2, total: 0, max: 0 },
      { atS: S0, key: "reads.deckterm", count: 5, total: 5, max: 1 },
      { atS: S0 + 60, key: "reads.deckterm", count: 1, total: 1, max: 1 },
    ]);
  });

  test("of a history that cannot be written the last hour waits, and older minutes go as a whole", () => {
    const { ledger, pass } = setup();
    for (let minute = 0; minute < 70; minute++) {
      ledger.begin("server").end("whole");
      ledger.begin("flows").end("failed");
      pass(MINUTE);
    }
    const minutes = (key: string) => ledger.unwritten().flatMap((row) => (row.key === key ? row.atS : []));
    const last = Array.from({ length: 60 }, (_, i) => S0 + (10 + i) * 60);
    expect(minutes("reads.server")).toEqual(last);
    expect(minutes("reads.flows.failed")).toEqual(last);
    expect(ledger.of("server").times).toBe(70);
  });

  test("a start counts anew; what is open stays open and what is not written waits on", () => {
    const { ledger, pass } = setup();
    ledger.readerStarted(1);
    ledger.begin("server").end("failed");
    const hanging = ledger.begin("health");
    pass(5_000);
    ledger.restart();
    expect(ledger.sinceMs()).toBe(T0 + 5_000);
    expect(ledger.reader().starts).toBe(0);
    expect(ledger.of("server")).toMatchObject({ times: 0, failures: 0, lastAtMs: null, failingSinceMs: null, lastOutcome: null });
    expect(ledger.of("health").open).toBe(1);
    hanging.end("whole");
    expect(ledger.of("health")).toMatchObject({ times: 1, open: 0 });
    expect(ledger.unwritten().map(({ key }) => key)).toContain("reads.server.failed");
  });

  test("whoever asks gets a copy", () => {
    const { ledger } = setup();
    ledger.of("server").times = 99;
    expect(ledger.of("server").times).toBe(0);
  });
});

describe("the counts of a window", () => {
  const sums = new Map([
    ["reads.cards", { count: 480, total: 0, max: 0 }],
    ["reads.cards.failed", { count: 1, total: 1, max: 1 }],
    ["reads.cards.starts", { count: 2, total: 2, max: 1 }],
    ["reads.processes", { count: 2, total: 30.004, max: 20 }],
    ["reads.processes.files", { count: 2, total: 11.000000001, max: 6 }],
  ]);
  const of = (known: boolean, othersKnown = known) => {
    const { reads, readerStarts } = countsOfWindow(sums, known, othersKnown);
    return { readerStarts, reads, by: Object.fromEntries(reads.map(({ kind, ...rest }) => [kind, rest])) };
  };

  test("a kind without a row was read no time at all, which is a zero", () => {
    const { reads, by, readerStarts } = of(true);
    expect(reads.map(({ kind }) => kind)).toEqual([...HOST_READ_KINDS]);
    expect(readerStarts).toBe(2);
    // How long a sample took is not seen, and only the processes have files.
    expect(by.cards).toEqual({ of: "driver", times: 480, failures: 1, totalMs: null, longestMs: null, files: null });
    expect(by.processes).toEqual({ of: "files", times: 2, failures: 0, totalMs: 30, longestMs: 20, files: 11 });
    expect(by.engines).toEqual({ of: "engine", times: 0, failures: 0, totalMs: 0, longestMs: 0, files: null });
    expect(by.toolbar).toEqual({ of: "deckterm", times: 0, failures: 0, totalMs: 0, longestMs: 0, files: null });
  });

  test("where only the rest of DeckTerm was not counted, its six kinds are not known and the fourteen are as before", () => {
    const [all, fourteen] = [of(true), of(true, false)];
    expect(fourteen.readerStarts).toBe(2);
    expect(fourteen.reads.slice(0, 14)).toEqual(all.reads.slice(0, 14));
    for (const { kind, of: source, ...figures } of fourteen.reads.slice(14)) {
      expect([kind, source, Object.values(figures)]).toEqual([kind, "deckterm", [null, null, null, null, null]]);
    }
  });

  test("where nothing was counted no figure is a zero", () => {
    const { reads, readerStarts } = of(false);
    expect(readerStarts).toBeNull();
    for (const { kind, of: _, ...figures } of reads) {
      expect([kind, Object.values(figures)]).toEqual([kind, [null, null, null, null, null]]);
    }
  });
});

describe("the pauses", () => {
  const pause = (askedMs: number, endedMs: number | null, by: "switch" | "file" = "switch") => ({
    by, askedMs, stoppedMs: askedMs, endedMs, endUnseen: false,
  });

  test("asked for, in force and ended, each with its time and once", () => {
    const pauses = createHostPauses(null, T0);
    expect(pauses.inForce("switch", T0)).toBe(false);
    expect(pauses.end("switch", T0)).toBe(false);
    expect(pauses.begin("switch", T0)).toBe(true);
    expect(pauses.begin("switch", T0 + 1)).toBe(false);
    expect(pauses.newest(10, T0)).toEqual([{ by: "switch", askedMs: T0, stoppedMs: null, endedMs: null, endUnseen: false }]);
    expect(pauses.inForce("switch", T0 + 700)).toBe(true);
    expect(pauses.inForce("switch", T0 + 900)).toBe(false);
    expect(pauses.end("switch", T0 + 5_000)).toBe(true);
    expect(pauses.end("switch", T0 + 6_000)).toBe(false);
    pauses.begin("switch", T0 + 9_000);
    pauses.end("switch", T0 + 9_500, true);
    const both = [
      { by: "switch" as const, askedMs: T0 + 9_000, stoppedMs: null, endedMs: T0 + 9_500, endUnseen: true },
      { by: "switch" as const, askedMs: T0, stoppedMs: T0 + 700, endedMs: T0 + 5_000, endUnseen: false },
    ];
    // The newest first, and as they were kept.
    expect(pauses.newest(10, T0 + DAY)).toEqual(both);
    expect(pauses.newest(1, T0 + DAY)).toEqual([both[0]!]);
    expect(createHostPauses(pauses.text(), T0 + DAY).newest(10, T0 + DAY)).toEqual(both);
  });

  test("two causes go on beside each other", () => {
    const pauses = createHostPauses(null, T0);
    pauses.begin("switch", T0);
    expect(pauses.begin("file", T0 + 1_000)).toBe(true);
    pauses.end("switch", T0 + 2_000);
    expect(pauses.newest(10, T0).map(({ by, endedMs }) => [by, endedMs])).toEqual([["file", null], ["switch", T0 + 2_000]]);
  });

  test("what goes on in the host's pause are four kinds, in the order in which all are told", () => {
    expect(HOST_PAUSE_GOES_ON).toEqual(["pause-file", "process-list", "self-check", "own-tmux"]);
    expect(HOST_READ_KINDS.filter((kind) => HOST_PAUSE_GOES_ON.includes(kind))).toEqual([...HOST_PAUSE_GOES_ON]);
  });

  test("of a pause by the file is kept whether the file was seen; once it was, that stays", () => {
    const pauses = createHostPauses(null, T0);
    const seen = () => pauses.newest(10, T0).map((pause) => ("seen" in pause ? pause.seen : "not said"));
    // Without a pause by the file there is nothing in which it was seen.
    pauses.begin("switch", T0);
    expect(pauses.saw()).toBe(false);
    pauses.begin("file", T0 + 1_000, false);
    expect(seen()).toEqual([false, "not said"]);
    expect(createHostPauses(pauses.text(), T0).newest(1, T0)).toMatchObject([{ by: "file", seen: false }]);
    expect([pauses.saw(), pauses.saw()]).toEqual([true, false]);
    expect(seen()).toEqual([true, "not said"]);
    // Asked for again, it is the same pause: nothing of it changes.
    expect(pauses.begin("file", T0 + 2_000, false)).toBe(false);
    expect(seen()).toEqual([true, "not said"]);
    pauses.end("file", T0 + 3_000);
    expect(pauses.saw()).toBe(false);
    pauses.begin("file", T0 + 4_000, true);
    expect(pauses.saw()).toBe(false);
    expect(seen()).toEqual([true, true, "not said"]);
    expect(createHostPauses(pauses.text(), T0).newest(10, T0)).toEqual(pauses.newest(10, T0));
  });

  test("a saved list that does not say whether the file was seen is a whole one, and one that says it wrongly is not", () => {
    const old = pause(T0, null, "file");
    const saved = (entry: unknown) => createHostPauses(JSON.stringify({ sinceMs: T0 - DAY, pauses: [entry] }), T0 + DAY);
    const list = saved(old);
    expect(list.newest(10, T0 + DAY)).toEqual([old]);
    expect(list.touching(T0, T0 + 1_000, T0 + DAY).cut).toBe(false);
    // The key itself: "endUnseen" is in every entry and has the word in it.
    expect(list.text()).not.toContain('"seen"');
    // The pause goes on, and the file is seen now.
    expect(list.saw()).toBe(true);
    expect(list.newest(10, T0 + DAY)).toEqual([{ ...old, seen: true }]);
    for (const seen of [null, 1, "yes"]) expect(saved({ ...old, seen }).newest(10, T0 + DAY)).toEqual([]);
  });

  test("since when a pause goes on is known by its cause, also after a restart", () => {
    const pauses = createHostPauses(null, T0);
    expect([pauses.openSince("switch"), pauses.openSince("file")]).toEqual([null, null]);
    pauses.begin("file", T0 + 1_000, true);
    pauses.inForce("file", T0 + 1_500);
    expect([pauses.openSince("switch"), pauses.openSince("file")]).toEqual([null, T0 + 1_000]);
    const later = createHostPauses(pauses.text(), T0 + DAY);
    expect(later.openSince("file")).toBe(T0 + 1_000);
    later.end("file", T0 + DAY, true);
    expect(later.openSince("file")).toBeNull();
  });

  test("a saved list that is broken throws, and an entry that does not fit is left out", () => {
    expect(() => createHostPauses("{broken", T0)).toThrow();
    const good = pause(T0, T0 + 1_000);
    const saved = [good, null, 7, { ...good, by: "nobody" }, { ...good, askedMs: null }, { ...good, endedMs: "late" }, { ...good, endUnseen: 1 }];
    expect(createHostPauses(JSON.stringify(saved), T0).newest(10, T0)).toEqual([good]);
    expect(createHostPauses('{"a":1}', T0).newest(10, T0)).toEqual([]);
    // Nothing else of an entry gets any further.
    expect(createHostPauses(JSON.stringify([{ ...good, path: "/example" }]), T0).text()).not.toContain("example");
  });

  test("since when the list is complete is kept with it, and a stretch from before that may have had more", () => {
    const pauses = createHostPauses(null, T0);
    pauses.begin("switch", T0 - 5_000);
    pauses.inForce("switch", T0 - 4_000);
    const cuts = (list: typeof pauses) => [T0 - 1, T0].map((fromMs) => list.touching(fromMs, T0 + DAY, T0 + DAY).cut);
    expect(cuts(pauses)).toEqual([true, false]);
    const text = pauses.text();
    expect(cuts(createHostPauses(text, T0 + DAY))).toEqual([true, false]);
    // One that does not say it, or has an entry that does not fit, is complete only from now on.
    const saved = JSON.parse(text);
    for (const other of [saved.pauses, { ...saved, sinceMs: "long ago" }, { ...saved, pauses: [...saved.pauses, null] }]) {
      const begun = createHostPauses(JSON.stringify(other), T0 + DAY);
      expect(begun.newest(10, T0 + DAY)).toHaveLength(1);
      expect(cuts(begun)).toEqual([true, true]);
      expect(begun.touching(T0 + DAY, T0 + 2 * DAY, T0 + DAY).cut).toBe(false);
    }
  });

  /** A list that says it is complete since a day before T0, read at `now`; isCut: may this time have had more? */
  const now = T0 + DAY;
  const recalled = (...pauses: unknown[]) => createHostPauses(JSON.stringify({ sinceMs: T0 - DAY, pauses }), now);
  const isCut = (list: ReturnType<typeof createHostPauses>, fromMs: number) => list.touching(fromMs, fromMs + 1_000, now).cut;

  test("a saved list with an entry that contradicts itself is complete only from now on, without that entry", () => {
    const good = pause(T0, T0 + 1_000);
    const whole = recalled(good);
    expect([isCut(whole, T0), whole.newest(10, now)]).toEqual([false, [good]]);
    const later = pause(T0 + 5_000, T0 + 9_000);
    for (const odd of [
      { ...later, stoppedMs: T0 + 4_999 },
      { ...later, stoppedMs: null, endedMs: T0 + 4_999 },
      { ...later, stoppedMs: T0 + 9_001 },
      { ...later, endedMs: null, endUnseen: true },
    ]) {
      const list = recalled(good, odd);
      expect([odd, list.newest(10, now)]).toEqual([odd, [good]]);
      expect([odd, isCut(list, T0), isCut(list, now)]).toEqual([odd, true, false]);
    }
  });

  test("of several pauses of one cause that go on only the newest is kept, and the list is complete only from now on", () => {
    const [first, second, file] = [pause(T0, null), pause(T0 + 5_000, null), pause(T0 + 6_000, null, "file")];
    // Two causes may go on beside each other.
    expect(isCut(recalled(second, file), T0)).toBe(false);
    const list = recalled(first, second, file);
    expect(list.newest(10, now)).toEqual([file, second]);
    expect([isCut(list, T0), isCut(list, now)]).toEqual([true, false]);
    // With its end nothing of that cause is left that could cover all that comes after it.
    expect([list.end("switch", now), list.end("switch", now)]).toEqual([true, false]);
    expect(list.touching(now, now + DAY, now + DAY).pauses).toEqual([file]);
  });

  test("one that goes on although a later one of its cause has ended is dropped, and the list is complete only from now on", () => {
    const [open, closed] = [pause(T0, null), pause(T0 + 10 * MINUTE, T0 + 15 * MINUTE)];
    const list = recalled(open, closed);
    expect(list.newest(10, now)).toEqual([closed]);
    expect([isCut(list, T0), isCut(list, now)]).toEqual([true, false]);
    expect(list.touching(now, now + DAY, now + DAY).pauses).toEqual([]);
    // Another cause may go on meanwhile.
    const file = pause(T0, null, "file");
    const both = recalled(file, closed);
    expect([both.newest(10, now), isCut(both, T0)]).toEqual([[closed, file], false]);
  });

  test("two of one cause that ended and overlap, or stand in the wrong order: the later entry is kept, and the list is complete only from now on", () => {
    const first = pause(T0, T0 + 10 * MINUTE);
    for (const second of [pause(T0 + 10 * MINUTE - 1, T0 + 15 * MINUTE), pause(T0 - 5 * MINUTE, T0 - MINUTE)]) {
      const list = recalled(first, second);
      expect(list.newest(10, now)).toEqual([second]);
      expect([isCut(list, T0 - 5 * MINUTE), isCut(list, now)]).toEqual([true, false]);
      // What is kept has no contradiction left: a later start does not move the border again.
      expect(createHostPauses(list.text(), now + DAY).touching(now, now + 1_000, now + DAY).cut).toBe(false);
    }
    // One that begins with the end of the one before does not overlap it.
    const next = pause(T0 + 10 * MINUTE, T0 + 15 * MINUTE);
    const whole = recalled(first, next);
    expect([whole.newest(10, now), isCut(whole, T0)]).toEqual([[next, first], false]);
  });

  test("one that goes on and was never in force leaves the time before now open; one that ended does not", () => {
    const asked = { ...pause(T0, null), stoppedMs: null };
    const list = recalled(asked);
    expect(list.newest(10, now)).toEqual([asked]);
    expect([isCut(list, T0), isCut(list, now)]).toEqual([true, false]);
    // As it is kept from now on.
    expect(isCut(createHostPauses(list.text(), now), T0)).toBe(true);
    expect(isCut(recalled({ ...asked, endedMs: T0 + 500 }), T0)).toBe(false);
  });

  test("those that touch a stretch, the oldest first; one that only meets its edge does not", () => {
    const list = [pause(T0, T0 + 1_000), pause(T0 + 5_000, T0 + 6_000), pause(T0 + 9_000, null)];
    const pauses = createHostPauses(JSON.stringify(list), T0);
    const touching = (fromMs: number, toMs: number) => pauses.touching(T0 + fromMs, T0 + toMs, T0 + DAY);
    expect(touching(0, 20_000)).toEqual({ pauses: list, cut: false });
    expect(touching(1_000, 5_000).pauses).toEqual([]);
    expect(touching(999, 5_001).pauses).toEqual(list.slice(0, 2));
    // One that goes on touches all that comes after it.
    expect(touching(500_000, 600_000).pauses).toEqual([list[2]!]);
    expect(touching(8_000, 9_000).pauses).toEqual([]);
  });

  test("the newest 200 of the last 30 days are kept, and one that goes on always; the answer says when there may have been more", () => {
    const pauses = createHostPauses(null, T0);
    pauses.begin("switch", T0);
    for (let i = 1; i <= MAX_PAUSES + 5; i++) {
      pauses.begin("file", T0 + i * 1_000);
      pauses.end("file", T0 + i * 1_000 + 500);
    }
    pauses.begin("file", T0 + 1_000_000);
    const now = T0 + 2_000_000;
    const all = pauses.newest(1_000, now);
    expect(all).toHaveLength(MAX_PAUSES);
    // The switch's own is the oldest of all and still there, before the oldest that has ended.
    expect(all.at(-1)).toMatchObject({ by: "switch", askedMs: T0, endedMs: null });
    const oldest = all.at(-2)!.askedMs;
    expect(oldest).toBeGreaterThan(T0 + 1_000);
    expect(pauses.touching(oldest - 1, now, now).cut).toBe(true);
    expect(pauses.touching(oldest, now, now).cut).toBe(false);
    // After 30 days only what goes on is left.
    const later = now + 30 * DAY;
    expect(pauses.newest(1_000, later).map(({ endedMs }) => endedMs)).toEqual([null, null]);
    expect(pauses.touching(later - 30 * DAY, later, later).cut).toBe(false);
    expect(pauses.touching(later - 30 * DAY - 1, later, later).cut).toBe(true);
  });

  test("when each pause by the file began and ended is known for 30 days, also after a restart and when the list had no more room for it", () => {
    const pauses = createHostPauses(null, T0);
    const bounds = Array.from({ length: 3 }, (_, i) => ({ askedMs: T0 + i * 10_000, endedMs: T0 + i * 10_000 + 5_000 }));
    for (const { askedMs, endedMs } of bounds) {
      pauses.begin("file", askedMs, true);
      pauses.end("file", endedMs);
    }
    expect(pauses.byFile(T0 + MINUTE)).toEqual(bounds);
    // While all of them are in the list it is written as before.
    expect(Object.keys(JSON.parse(pauses.text()))).toEqual(["sinceMs", "pauses"]);
    // The first two have to go, and one more when the next one begins.
    for (let i = 0; i < MAX_PAUSES - 1; i++) {
      pauses.begin("switch", T0 + MINUTE + i * 1_000);
      pauses.end("switch", T0 + MINUTE + i * 1_000 + 500);
    }
    const now = T0 + DAY;
    const listed = (list: typeof pauses) => list.newest(1_000, now).filter(({ by }) => by === "file");
    expect([listed(pauses).length, pauses.byFile(now)]).toEqual([1, bounds]);
    pauses.begin("file", now);
    pauses.inForce("file", now);
    const all = [...bounds, { askedMs: now, endedMs: null }];
    expect([listed(pauses).length, pauses.byFile(now)]).toEqual([1, all]);

    const again = createHostPauses(pauses.text(), now);
    expect([again.newest(1_000, now), again.byFile(now)]).toEqual([pauses.newest(1_000, now), all]);
    expect(again.text()).toBe(pauses.text());
    // As old as the history is kept, and no older.
    expect(again.byFile(bounds[1]!.endedMs + 30 * DAY)).toEqual(all.slice(1));
    expect(again.byFile(now + 31 * DAY)).toEqual(all.slice(3));
  });

  test("the end of the newest one of a cause that is over: not that of one that goes on, and also when the list had no more room for it", () => {
    const pauses = createHostPauses(null, T0);
    const ends = (list: typeof pauses, atMs: number) => [list.lastEndMs("file", atMs), list.lastEndMs("switch", atMs)];
    expect(ends(pauses, T0)).toEqual([null, null]);
    pauses.begin("file", T0);
    expect(ends(pauses, T0)).toEqual([null, null]);
    pauses.end("file", T0 + 1_000);
    pauses.begin("file", T0 + 2_000);
    // Nobody saw this end; it counts with the time that is written down.
    pauses.end("file", T0 + 3_000, true);
    pauses.begin("file", T0 + 4_000);
    expect(ends(pauses, T0 + MINUTE)).toEqual([T0 + 3_000, null]);
    for (let i = 0; i < MAX_PAUSES; i++) {
      pauses.begin("switch", T0 + MINUTE + i * 1_000);
      pauses.end("switch", T0 + MINUTE + i * 1_000 + 500);
    }
    const switchEndedMs = T0 + MINUTE + (MAX_PAUSES - 1) * 1_000 + 500;
    // Of those by the file only the one that goes on is still in the list.
    const now = T0 + DAY;
    expect(pauses.newest(1_000, now).filter(({ by }) => by === "file")).toMatchObject([{ askedMs: T0 + 4_000, endedMs: null }]);
    expect(ends(pauses, now)).toEqual([T0 + 3_000, switchEndedMs]);
    expect(ends(createHostPauses(pauses.text(), now), now)).toEqual([T0 + 3_000, switchEndedMs]);
    // After 30 days none is known any more.
    expect(ends(pauses, now + 30 * DAY)).toEqual([null, null]);
  });

  test("a saved list without the older pauses by the file is read as it is, and of odd ones only those that fit", () => {
    const listed = pause(T0 + 5_000, T0 + 6_000, "file");
    const saved = (olderByFile?: unknown) =>
      createHostPauses(JSON.stringify({ sinceMs: T0 - DAY, pauses: [listed], olderByFile }), T0 + DAY);
    const own = { askedMs: T0 + 5_000, endedMs: T0 + 6_000 };
    for (const none of [undefined, null, 7, "x", {}, []]) {
      expect([none, saved(none).byFile(T0 + DAY)]).toEqual([none, [own]]);
    }
    const odd = [[T0, T0 + 1_000], null, 7, [], [T0], [T0 + 1_000, T0], [T0, null], ["a", "b"], { askedMs: T0, endedMs: T0 }];
    const list = saved(odd);
    expect(list.byFile(T0 + DAY)).toEqual([{ askedMs: T0, endedMs: T0 + 1_000 }, own]);
    // It says nothing about the list itself, which is as complete as before.
    expect([list.newest(10, T0 + DAY), list.touching(T0, T0 + DAY, T0 + DAY).cut]).toEqual([[listed], false]);
  });
});
