import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, relative } from "node:path";
import { readStart, type HolderSystem } from "./host-monitor-holders";
import { createHostReadsLedger, type HostReadsLedger } from "./host-monitor-reads";
import type { GpuReading, HostHolders } from "./host-monitor-types";
import {
  NVIDIA_QUERY_FIELDS,
  createNvidiaSmiProvider,
  findNvidiaSmi,
  findSetpriv,
  parseNvidiaCsvLine,
  type SpawnFn,
} from "./host-monitor-nvidia";

// The real program is never run here: every provider gets a fake spawn, or a
// small script in the program's place.

const MIB = 1024 ** 2;
const LINE_0 = "0, Example GPU 48GB, 0, 0, 48000, 34.53, 300.00, 25, 60";
const LINE_1 = "1, Example GPU 48GB, 97, 40800, 48000, 301.20, 300.00, 71, 19";

describe("one line of the card reader", () => {
  test("asks for no serial number and no device id", () => {
    expect(NVIDIA_QUERY_FIELDS).toEqual([
      "index",
      "name",
      "utilization.gpu",
      "memory.used",
      "memory.total",
      "power.draw",
      "power.limit",
      "temperature.gpu",
      "temperature.gpu.tlimit",
    ]);
  });

  test("a full line gives every figure, memory in bytes", () => {
    expect(parseNvidiaCsvLine(LINE_1)).toEqual({
      index: 1,
      name: "Example GPU 48GB",
      utilPercent: 97,
      memoryUsedBytes: 40_800 * MIB,
      memoryTotalBytes: 48_000 * MIB,
      powerW: 301.2,
      powerLimitW: 300,
      tempC: 71,
      tempMarginC: 19,
    });
  });

  test("zero stays zero", () => {
    const reading = parseNvidiaCsvLine(LINE_0)!;
    expect(reading.utilPercent).toBe(0);
    expect(reading.memoryUsedBytes).toBe(0);
  });

  test("what a card does not report is null, never zero", () => {
    expect(
      parseNvidiaCsvLine("2, [N/A], [N/A], [Not Supported], N/A, , [N/A], 40, [N/A]"),
    ).toEqual({
      index: 2,
      name: null,
      utilPercent: null,
      memoryUsedBytes: null,
      memoryTotalBytes: null,
      powerW: null,
      powerLimitW: null,
      tempC: 40,
      tempMarginC: null,
    });
  });

  test("a word in a numeric field is null for that field only", () => {
    const reading = parseNvidiaCsvLine(
      "0, Example GPU 48GB, 12abc, 100, 48000, ERR!, 300.00, 0x19, 60",
    )!;
    expect(reading.utilPercent).toBeNull();
    expect(reading.powerW).toBeNull();
    expect(reading.tempC).toBeNull();
    expect(reading.memoryUsedBytes).toBe(100 * MIB);
  });

  test("a margin may be negative: the card is past its limit", () => {
    expect(
      parseNvidiaCsvLine("0, Example GPU 48GB, 9, 1, 2, 3, 4, 92, -2")!.tempMarginC,
    ).toBe(-2);
  });

  test("a short line, a long line and a line without an index are dropped", () => {
    expect(parseNvidiaCsvLine("0, Example GPU 48GB, 0, 0")).toBeNull();
    expect(parseNvidiaCsvLine(LINE_0 + ", 1")).toBeNull();
    expect(parseNvidiaCsvLine(LINE_0.replace("0,", "x,"))).toBeNull();
    expect(parseNvidiaCsvLine(LINE_0.replace("0,", "[N/A],"))).toBeNull();
    expect(parseNvidiaCsvLine("No devices were found")).toBeNull();
    expect(parseNvidiaCsvLine("")).toBeNull();
  });
});

test("a line without the margin is read when that shape is expected, and only then", () => {
  const short = LINE_1.slice(0, LINE_1.lastIndexOf(","));
  const count = NVIDIA_QUERY_FIELDS.length - 1;
  expect(parseNvidiaCsvLine(short, count)).toEqual({
    ...parseNvidiaCsvLine(LINE_1)!,
    tempMarginC: null,
  });
  expect(parseNvidiaCsvLine(short)).toBeNull();
  expect(parseNvidiaCsvLine(LINE_1, count)).toBeNull();
});

test("the program is looked for in two fixed places, in order", () => {
  expect(findNvidiaSmi(() => true)).toBe("/usr/bin/nvidia-smi");
  expect(findNvidiaSmi((path) => path.startsWith("/usr/local/"))).toBe(
    "/usr/local/bin/nvidia-smi",
  );
  expect(findNvidiaSmi(() => false)).toBeNull();
});

/** Lets the reader see what the fake child wrote. */
const settle = async () => {
  for (let i = 0; i < 3; i++) await new Promise((resolve) => setTimeout(resolve, 0));
};

function harness({
  ignoreTerm = false,
  failStarts = 0,
  setpriv,
  tiedStartFails,
  ledger,
}: {
  ignoreTerm?: boolean;
  failStarts?: number;
  setpriv?: string;
  /** The code with which every start through setpriv throws. */
  tiedStartFails?: string;
  ledger?: HostReadsLedger;
} = {}) {
  let now = 1_000_000;
  let nextId = 1;
  let startsToFail = failStarts;
  const timers = new Map<number, { at: number; ms: number; fn: () => void }>();
  const children: Array<{
    argv: string[];
    options: Parameters<SpawnFn>[1];
    signals: string[];
    write: (text: string) => void;
    /** Its output ends. */
    close: () => void;
    exit: (code?: number) => void;
  }> = [];
  const spawn: SpawnFn = (argv, options) => {
    if (startsToFail > 0) {
      startsToFail--;
      throw new Error("no such file");
    }
    if (tiedStartFails && argv[0] === setpriv) throw Object.assign(new Error("not started"), { code: tiedStartFails });
    let controller!: ReadableStreamDefaultController<Uint8Array>;
    const stdout = new ReadableStream<Uint8Array>({
      start(c) {
        controller = c;
      },
    });
    let exit!: (code?: number) => void;
    const exited = new Promise<number | undefined>((resolve) => {
      exit = resolve;
    });
    const signals: string[] = [];
    children.push({
      argv,
      options,
      signals,
      write: (text) => controller.enqueue(new TextEncoder().encode(text)),
      close: () => controller.close(),
      exit,
    });
    return {
      pid: 4_000 + children.length,
      stdout,
      exited,
      kill: (signal) => {
        signals.push(signal);
        if (signal === "SIGKILL" || !ignoreTerm) exit();
      },
    };
  };
  const provider = createNvidiaSmiProvider({
    binary: "/opt/example/reader",
    setpriv,
    spawn,
    ledger,
    now: () => now,
    setTimer: (fn, ms) => {
      timers.set(nextId, { at: now + ms, ms, fn });
      return nextId++;
    },
    clearTimer: (id) => {
      timers.delete(id as number);
    },
  });
  const advance = async (ms: number) => {
    await settle();
    now += ms;
    for (const [id, timer] of [...timers]) {
      if (timer.at > now) continue;
      timers.delete(id);
      timer.fn();
    }
    await settle();
  };
  const samples: Array<{ gpus: GpuReading[]; at: number }> = [];
  const errors: string[] = [];
  const start = () =>
    provider.start({
      intervalMs: 5_000,
      onReading: (gpus, at) => samples.push({ gpus, at }),
      onError: (reason) => errors.push(reason),
    });
  return { provider, children, timers, samples, errors, start, advance };
}

describe("the card reader process", () => {
  test("one child, arguments as a list, a reduced environment, no input", () => {
    const h = harness();
    expect(h.provider.id).toBe("nvidia-smi");
    expect(h.children).toHaveLength(0);
    h.start();
    expect(h.children).toHaveLength(1);
    expect(h.children[0]!.argv).toEqual([
      "/opt/example/reader",
      `--query-gpu=${NVIDIA_QUERY_FIELDS.join(",")}`,
      "--format=csv,noheader,nounits",
      "-lms",
      "5000",
    ]);
    expect(h.children[0]!.options).toEqual({
      env: { PATH: "/usr/bin:/bin", LC_ALL: "C" },
      stdin: "ignore",
      stdout: "pipe",
      stderr: "ignore",
    });
  });

  test("setpriv is looked for in two fixed places, in order", () => {
    expect(findSetpriv(() => true)).toBe("/usr/bin/setpriv");
    expect(findSetpriv((path) => path.startsWith("/bin/"))).toBe("/bin/setpriv");
    expect(findSetpriv(() => false)).toBeNull();
  });

  test("with setpriv the child is started through it, and an exit of the reader's own keeps it", async () => {
    const h = harness({ setpriv: "/opt/example/setpriv" });
    h.start();
    const tied = ["/opt/example/setpriv", "--pdeathsig", "TERM", "--", "/opt/example/reader"];
    expect(h.children[0]!.argv.slice(0, 5)).toEqual(tied);
    // As nvidia-smi ends while the driver is not loaded.
    h.children[0]!.exit(9);
    await h.advance(1_000);
    expect(h.children[1]!.argv.slice(0, 5)).toEqual(tied);
    expect(h.errors).toEqual(["exited"]);
  });

  test.each([1, 126, 127])("a setpriv that refuses with %i is left out from then on, and is told once", async (code) => {
    const h = harness({ setpriv: "/opt/example/setpriv" });
    h.start();
    h.children[0]!.exit(code);
    await h.advance(1_000);
    expect(h.children[1]!.argv[0]).toBe("/opt/example/reader");
    h.children[1]!.exit(code);
    await h.advance(2_000);
    expect(h.children[2]!.argv[0]).toBe("/opt/example/reader");
    expect(h.errors).toEqual(["cannot be tied to DeckTerm's process; it is started without that", "exited"]);
  });

  test.each(["EACCES", "ENOENT", "ENOEXEC", "EPERM", "ELOOP"])("a setpriv whose start throws %s is left out from then on, and is told once", async (code) => {
    const h = harness({ setpriv: "/opt/example/setpriv", tiedStartFails: code });
    h.start();
    expect(h.children).toHaveLength(0);
    await h.advance(1_000);
    expect(h.children.map(({ argv }) => argv[0])).toEqual(["/opt/example/reader"]);
    h.children[0]!.exit(9);
    await h.advance(2_000);
    expect(h.children[1]!.argv[0]).toBe("/opt/example/reader");
    expect(h.errors).toEqual(["cannot be tied to DeckTerm's process; it is started without that", "exited"]);
  });

  test.each(["EAGAIN", "EMFILE", "ENFILE", "ENOMEM"])("a start that throws %s is tried again through setpriv", async (code) => {
    const h = harness({ setpriv: "/opt/example/setpriv", tiedStartFails: code });
    h.start();
    await h.advance(1_000);
    expect(h.children).toHaveLength(0);
    expect(h.errors).toEqual(["cannot start", "cannot start"]);
  });

  test("a child that has delivered was tied, whatever it ends with", async () => {
    const h = harness({ setpriv: "/opt/example/setpriv" });
    h.start();
    h.children[0]!.write(LINE_0 + "\n");
    await h.advance(150);
    h.children[0]!.exit(1);
    await h.advance(1_000);
    expect(h.children[1]!.argv[0]).toBe("/opt/example/setpriv");
  });

  test("the lines of one sample are delivered together when they stop", async () => {
    const h = harness();
    h.start();
    h.children[0]!.write(LINE_0 + "\n");
    await h.advance(100);
    // Cut in the middle of a line, as a pipe may do.
    h.children[0]!.write(LINE_1.slice(0, 20));
    await h.advance(10);
    h.children[0]!.write(LINE_1.slice(20) + "\n");
    await h.advance(100);
    expect(h.samples).toEqual([]);
    await h.advance(60);
    expect(h.samples).toHaveLength(1);
    expect(h.samples[0]!.gpus.map((gpu) => gpu.index)).toEqual([0, 1]);
    // The moment of the first line, not of the delivery.
    expect(h.samples[0]!.at).toBe(1_000_000);
  });

  test("a card seen twice starts the next sample", async () => {
    const h = harness();
    h.start();
    h.children[0]!.write(`${LINE_0}\n${LINE_1}\n${LINE_0}\n${LINE_1}\n`);
    await h.advance(150);
    expect(h.samples.map((s) => s.gpus.length)).toEqual([2, 2]);
  });

  test("lines that do not parse are dropped and counted", async () => {
    const h = harness();
    h.start();
    h.children[0]!.write(`a warning\n\n${LINE_0}\n0, short\n`);
    h.children[0]!.write("x".repeat(10_000));
    await h.advance(1);
    h.children[0]!.write(`${LINE_1}\n`);
    await h.advance(150);
    expect(h.samples).toHaveLength(1);
    // The end of the overlong line is part of it, not a card.
    expect(h.samples[0]!.gpus.map((gpu) => gpu.index)).toEqual([0]);
    expect(h.provider.droppedLines()).toBe(3);
  });

  test("an exit is reported and the child starts again with a growing pause", async () => {
    const h = harness();
    h.start();
    const pauses: number[] = [];
    for (let i = 0; i < 8; i++) {
      h.children.at(-1)!.exit();
      await settle();
      expect(h.timers.size).toBe(1);
      const pause = [...h.timers.values()][0]!.ms;
      pauses.push(pause);
      const before = h.children.length;
      await h.advance(pause - 1);
      expect(h.children).toHaveLength(before);
      await h.advance(1);
      expect(h.children).toHaveLength(before + 1);
    }
    expect(pauses).toEqual([1, 2, 4, 8, 16, 32, 60, 60].map((s) => s * 1_000));
    expect(h.errors.filter((reason) => reason === "exited")).toHaveLength(8);

  });

  test("only a stable run ends the growing: one sample and an exit does not", async () => {
    const h = harness();
    h.start();
    const sample = async () => {
      h.children.at(-1)!.write(LINE_0 + "\n");
      await h.advance(150);
    };
    const exitAndPause = async () => {
      h.children.at(-1)!.exit();
      await settle();
      const pause = [...h.timers.values()][0]!.ms;
      await h.advance(pause);
      return pause;
    };
    const pauses: number[] = [];
    for (let i = 0; i < 4; i++) {
      await sample();
      pauses.push(await exitAndPause());
    }
    expect(pauses).toEqual([1_000, 2_000, 4_000, 8_000]);
    expect(h.samples).toHaveLength(4);

    // Samples over 29 seconds are not enough, over 30 they are.
    await sample();
    await h.advance(28_850);
    await sample();
    expect(await exitAndPause()).toBe(16_000);
    await sample();
    await h.advance(29_850);
    await sample();
    expect(await exitAndPause()).toBe(1_000);
  });

  test("every sample is counted when it is delivered, every start, and an exit that nobody asked for as a failure", async () => {
    const ledger = createHostReadsLedger({ now: () => 7_000, clock: () => 0 });
    const h = harness({ ledger });
    h.start();
    expect(ledger.reader()).toEqual({ pid: 4_001, startedAtMs: 7_000, starts: 1 });
    h.children[0]!.write(`a warning\n${LINE_0}\n${LINE_1}\n${LINE_0}\n${LINE_1}\n`);
    await h.advance(150);
    expect(h.samples).toHaveLength(2);
    expect(ledger.of("cards")).toMatchObject({ times: 2, failures: 0, lastOutcome: "whole" });
    h.children[0]!.exit();
    await settle();
    expect(ledger.reader()).toEqual({ pid: null, startedAtMs: null, starts: 1 });
    expect(ledger.of("cards")).toMatchObject({ times: 2, failures: 1, failingSinceMs: 7_000 });
    await h.advance(1_000);
    expect(ledger.reader()).toMatchObject({ pid: 4_002, starts: 2 });
    h.children[1]!.write(LINE_0 + "\n");
    await h.advance(150);
    expect(ledger.of("cards")).toMatchObject({ times: h.samples.length, failures: 1, failingSinceMs: null });
    // Half a sample that a stop cuts is none, and the stop is no failure.
    h.children[1]!.write(LINE_0 + "\n");
    await settle();
    await h.provider.stop();
    expect(ledger.reader()).toEqual({ pid: null, startedAtMs: null, starts: 2 });
    expect(ledger.of("cards")).toMatchObject({ times: 3, failures: 1, failingSinceMs: null });
  });

  test("a program that cannot be started is a failure and no start", async () => {
    const ledger = createHostReadsLedger();
    const h = harness({ failStarts: 1, ledger });
    h.start();
    expect(ledger.reader().starts).toBe(0);
    expect(ledger.of("cards")).toMatchObject({ times: 0, failures: 1 });
    await h.advance(1_000);
    expect(ledger.reader().starts).toBe(1);
    await h.provider.stop();
    expect(ledger.of("cards").failures).toBe(1);
  });

  const WITHOUT_MARGIN = "reader restarted without the slow-down temperature";
  const queryOf = (child: { argv: string[] }) => child.argv[1];
  const FULL_QUERY = `--query-gpu=${NVIDIA_QUERY_FIELDS.join(",")}`;
  const SHORT_QUERY = `--query-gpu=${NVIDIA_QUERY_FIELDS.slice(0, -1).join(",")}`;

  test("a child that exits before its first sample is followed by one that asks for less", async () => {
    const h = harness();
    h.start();
    // What an older driver prints before it gives up.
    h.children[0]!.write('Field "temperature.gpu.tlimit" is not a valid field to query.\n');
    await settle();
    h.children[0]!.exit();
    await settle();
    expect(h.errors).toEqual(["exited"]);
    await h.advance(1_000);
    expect(h.children.map(queryOf)).toEqual([FULL_QUERY, SHORT_QUERY]);
    expect(SHORT_QUERY).not.toContain("tlimit");
    expect(h.errors).toEqual(["exited", WITHOUT_MARGIN]);

    h.children[1]!.write("0, Example GPU 48GB, 5, 100, 48000, 34.53, 300.00, 25\n");
    await h.advance(150);
    expect(h.samples).toHaveLength(1);
    expect(h.samples[0]!.gpus[0]).toMatchObject({ index: 0, tempC: 25, tempMarginC: null });

    // Remembered over another exit and over a stop, and said only once.
    h.children[1]!.exit();
    await h.advance(2_000);
    await h.provider.stop();
    h.start();
    expect(h.children.map(queryOf).slice(2)).toEqual([SHORT_QUERY, SHORT_QUERY]);
    expect(h.errors).toEqual(["exited", WITHOUT_MARGIN, "exited"]);
  });

  test("a refusal that is read after the exit, without a line break, counts as well", async () => {
    const h = harness();
    h.start();
    h.children[0]!.exit();
    await settle();
    h.children[0]!.write('Field "temperature.gpu.tlimit" is not a valid field to query.');
    h.children[0]!.close();
    await h.advance(1_000);
    expect(h.children.map(queryOf)).toEqual([FULL_QUERY, SHORT_QUERY]);
  });

  test("an early exit for another reason, such as a driver that is not loaded yet, does not shorten the query", async () => {
    const h = harness();
    h.start();
    h.children[0]!.write("NVIDIA-SMI has failed because it couldn't communicate with the NVIDIA driver.\n");
    await settle();
    h.children[0]!.exit();
    await h.advance(1_000);
    // Nor does a word on another field, or on this one that is no refusal.
    h.children[1]!.write('Field "power.draw" is not a valid field to query.\nWarning: temperature.gpu.tlimit is slow.\n');
    await settle();
    h.children[1]!.exit();
    await h.advance(2_000);
    expect(h.children.map(queryOf)).toEqual(Array(3).fill(FULL_QUERY));
    h.children[2]!.write(LINE_0 + "\n");
    await h.advance(150);
    expect(h.samples).toHaveLength(1);
    expect(h.samples[0]!.gpus[0]!.tempMarginC).not.toBeNull();
    expect(h.errors).toEqual(["exited", "exited"]);
  });

  test("a child that exits after a sample is followed by one that asks for the same", async () => {
    const h = harness();
    h.start();
    h.children[0]!.write(LINE_0 + "\n");
    await h.advance(150);
    h.children[0]!.exit();
    await h.advance(1_000);
    expect(h.children.map(queryOf)).toEqual([FULL_QUERY, FULL_QUERY]);
    expect(h.errors).toEqual(["exited"]);
  });

  test("once the full query has worked, a child that exits early does not shorten it", async () => {
    const h = harness();
    h.start();
    h.children[0]!.write(LINE_0 + "\n");
    await h.advance(150);
    h.children[0]!.exit();
    await h.advance(1_000);
    // The driver is away for a moment: this child never delivers.
    h.children[1]!.exit();
    await h.advance(2_000);
    await h.provider.stop();
    h.start();
    h.children[3]!.exit();
    await h.advance(1_000);
    expect(h.children.map(queryOf)).toEqual(Array(5).fill(FULL_QUERY));
    expect(h.errors).toEqual(["exited", "exited", "exited"]);
  });

  test("a stop before the first sample, or a failed start, says nothing about the driver", async () => {
    const h = harness({ failStarts: 1 });
    h.start();
    await h.advance(1_000);
    await h.provider.stop();
    h.start();
    expect(h.children.map(queryOf)).toEqual([FULL_QUERY, FULL_QUERY]);
    expect(h.errors).toEqual(["cannot start"]);
  });

  test("half a sample of a child that died is not delivered", async () => {
    const h = harness();
    h.start();
    h.children[0]!.write(LINE_0 + "\n");
    await settle();
    h.children[0]!.exit();
    await h.advance(500);
    expect(h.samples).toEqual([]);
    expect(h.errors).toEqual(["exited"]);
  });

  test("a program that cannot start is reported and tried again", async () => {
    const h = harness({ failStarts: 2 });
    h.start();
    expect(h.errors).toEqual(["cannot start"]);
    await h.advance(1_000);
    await h.advance(2_000);
    expect(h.errors).toEqual(["cannot start", "cannot start"]);
    expect(h.children).toHaveLength(1);
  });

  test("stop ends the child, and nothing is delivered or started after it", async () => {
    const h = harness();
    h.start();
    h.children[0]!.write(LINE_0 + "\n");
    await settle();
    await h.provider.stop();
    expect(h.children[0]!.signals).toEqual(["SIGTERM"]);
    expect(h.timers.size).toBe(0);
    await h.advance(120_000);
    expect(h.samples).toEqual([]);
    expect(h.errors).toEqual([]);
    expect(h.children).toHaveLength(1);
  });

  test("a child that ignores the request is killed after a second, and stop waits for it", async () => {
    const h = harness({ ignoreTerm: true });
    h.start();
    let gone = false;
    const stopping = h.provider.stop().then(() => {
      gone = true;
    });
    await h.advance(999);
    expect(gone).toBe(false);
    expect(h.children[0]!.signals).toEqual(["SIGTERM"]);
    await h.advance(1);
    await stopping;
    expect(h.children[0]!.signals).toEqual(["SIGTERM", "SIGKILL"]);
  });

  test("stop has sent the signal before it returns", () => {
    const h = harness({ ignoreTerm: true });
    h.start();
    void h.provider.stop();
    expect(h.children[0]!.signals).toEqual(["SIGTERM"]);
  });

  test("an end that cannot be confirmed does not count as one", async () => {
    let started = 0;
    const provider = createNvidiaSmiProvider({
      binary: "/opt/example/reader",
      spawn: () => {
        started++;
        return {
          stdout: new ReadableStream<Uint8Array>(),
          exited: Promise.reject(new Error("no answer about the child")),
          kill: () => {},
        };
      },
    });
    provider.start({ intervalMs: 5_000, onReading: () => {}, onError: () => {} });
    let ended = false;
    void provider.stop().then(() => {
      ended = true;
    });
    await settle();
    expect(ended).toBe(false);
    expect(started).toBe(1);
  });

  test("stop during the pause cancels the next start", async () => {
    const h = harness();
    h.start();
    h.children[0]!.exit();
    await settle();
    await h.provider.stop();
    expect(h.timers.size).toBe(0);
    await h.advance(60_000);
    expect(h.children).toHaveLength(1);
  });

  test("a start during a stop waits until the old child is gone", async () => {
    const h = harness({ ignoreTerm: true });
    h.start();
    const stopping = h.provider.stop();
    h.start();
    expect(h.children).toHaveLength(1);
    await h.advance(1_000);
    await stopping;
    await settle();
    expect(h.children).toHaveLength(2);
  });
});

describe("who holds the cards", () => {
  const EVERY = 15_000;
  const MAP = ["/opt/example/reader", "--query-gpu=index,uuid", "--format=csv,noheader"];
  const LIST = [
    "/opt/example/reader",
    "--query-compute-apps=gpu_uuid,pid,used_memory,process_name",
    "--format=csv,noheader,nounits",
  ];
  const MAP_ANSWER = "0, GPU-aaaa\n1, GPU-bbbb\n";

  let folder: string;
  beforeEach(() => {
    folder = mkdtempSync(join(tmpdir(), "nvidia-holders-"));
  });
  afterEach(() => rmSync(folder, { recursive: true, force: true }));

  /** The provider with stand-in children; h.runs are the short ones, without the repeating reader. */
  function holdersHarness({
    deaf = false,
    failStarts = 0,
    ledger,
    enginePorts = false,
  }: { deaf?: boolean; failStarts?: number; ledger?: HostReadsLedger; enginePorts?: boolean } = {}) {
    let now = 1_000_000;
    let nextId = 1;
    const timers = new Map<number, { at: number; fn: () => void }>();
    const runs: Array<{
      argv: string[];
      options: Parameters<SpawnFn>[1];
      signals: string[];
      answer: (text: string, code?: number) => void;
      exit: (code?: number) => void;
    }> = [];
    const reader = { signals: [] as string[], exit: () => {} };
    /** How often the reading of facts about processes began. */
    const facts = { begun: 0 };
    /** The files opened, below the folder. */
    const opened: string[] = [];
    /** While file is set, a read of it waits for release. */
    const held = { file: "", waiting: 0, release: () => {} };
    const spawn: SpawnFn = (argv, options) => {
      const repeating = argv.includes("-lms");
      if (!repeating && failStarts-- > 0) throw new Error("no such file");
      let controller!: ReadableStreamDefaultController<Uint8Array>;
      const stdout = new ReadableStream<Uint8Array>({
        start(c) {
          controller = c;
        },
      });
      let exit!: (code?: number) => void;
      const exited = new Promise<unknown>((resolve) => {
        exit = (code = 143) => resolve(code);
      });
      const signals: string[] = [];
      if (repeating) Object.assign(reader, { signals, exit });
      else {
        runs.push({
          argv,
          options,
          signals,
          exit,
          answer: (text, code = 0) => {
            if (text) controller.enqueue(new TextEncoder().encode(text));
            controller.close();
            exit(code);
          },
        });
      }
      return {
        stdout,
        exited,
        kill: (signal) => {
          signals.push(signal);
          if (!deaf) exit();
        },
      };
    };
    const provider = createNvidiaSmiProvider({
      binary: "/opt/example/reader",
      spawn,
      ledger,
      system: {
        get procRoot() {
          facts.begun++;
          return join(folder, "proc");
        },
        cgroupRoot: join(folder, "cgroup"),
        passwdPath: join(folder, "passwd"),
        enginePorts,
        readFile: async (path, maxBytes, failed) => {
          const file = relative(folder, path);
          opened.push(file);
          if (file === held.file) {
            held.waiting++;
            await new Promise<void>((resolve) => {
              held.release = resolve;
            });
          }
          return readStart(path, maxBytes, failed);
        },
      },
      now: () => now,
      setTimer: (fn, ms) => {
        timers.set(nextId, { at: now + ms, fn });
        return nextId++;
      },
      clearTimer: (id) => {
        timers.delete(id as number);
      },
    });
    /** What came: a list, or null; and the reasons. */
    const seen: Array<HostHolders | null> = [];
    const errors: string[] = [];
    const start = (over: Partial<Parameters<typeof provider.start>[0]> = {}) =>
      provider.start({
        intervalMs: 5_000,
        onReading: () => {},
        onError: (reason) => errors.push(reason),
        holdersEveryMs: EVERY,
        onHolders: (holders) => seen.push(holders),
        ...over,
      });
    const advance = async (ms: number) => {
      await settle();
      now += ms;
      for (const [id, timer] of [...timers]) {
        if (timer.at > now) continue;
        timers.delete(id);
        timer.fn();
      }
      await settle();
    };
    /** Waits for something that hangs on real file reads. */
    const until = async (done: () => boolean) => {
      for (let i = 0; i < 2_000 && !done(); i++) await Bun.sleep(1);
      expect(done()).toBe(true);
    };
    /** Answers the newest run and waits for what follows from it: a run or a word. */
    const answer = async (text: string, code?: number) => {
      const before = runs.length + seen.length;
      runs.at(-1)!.answer(text, code);
      await until(() => runs.length + seen.length > before);
      await settle();
    };
    return { provider, runs, reader, facts, opened, held, timers, seen, errors, start, advance, until, answer };
  }

  test("nobody asked: no second query of the cards", async () => {
    const h = holdersHarness();
    h.start({ onHolders: undefined });
    h.start({ holdersEveryMs: undefined });
    await h.advance(60_000);
    expect(h.runs).toEqual([]);
  });

  test("two short runs at first, then one every time, never two at once", async () => {
    const h = holdersHarness();
    h.start();
    expect(h.runs.map((run) => run.argv)).toEqual([MAP]);
    expect(h.runs[0]!.options).toEqual({
      env: { PATH: "/usr/bin:/bin", LC_ALL: "C" },
      stdin: "ignore",
      stdout: "pipe",
      stderr: "ignore",
    });
    await h.answer(MAP_ANSWER);
    expect(h.runs.map((run) => run.argv)).toEqual([MAP, LIST]);
    await h.answer(
      "GPU-bbbb, 42, 40800, /opt/env/bin/python3\nGPU-aaaa, 41, [N/A], [Not Found]\nGPU-aaaa, 42, 100, a, b\n",
    );
    expect(h.errors).toEqual([]);
    expect(h.seen).toHaveLength(1);
    expect(h.seen[0]!.atMs).toBe(1_000_000);
    expect(h.seen[0]!.list.map(({ id, program, cards }) => ({ id, program, cards }))).toEqual([
      {
        id: "p:41:?",
        program: null,
        cards: [{ index: 0, memoryUsedBytes: null, processes: 1 }],
      },
      {
        id: "p:42:?",
        program: "python3",
        cards: [
          { index: 0, memoryUsedBytes: 100 * MIB, processes: 1 },
          { index: 1, memoryUsedBytes: 40_800 * MIB, processes: 1 },
        ],
      },
    ]);
    // No device id leaves the reader.
    expect(JSON.stringify(h.seen)).not.toContain("GPU-");

    await h.advance(EVERY - 1);
    expect(h.runs).toHaveLength(2);
    await h.advance(1);
    expect(h.runs.map((run) => run.argv)).toEqual([MAP, LIST, LIST]);
    // No rows are an answer: the cards are free.
    await h.answer("");
    expect(h.seen[1]).toEqual({ atMs: 1_000_000 + EVERY, list: [] });
    await h.provider.stop();
  });

  test("the facts about a process are read from the folders given", async () => {
    mkdirSync(join(folder, "proc/42"), { recursive: true });
    writeFileSync(join(folder, "proc/42/cmdline"), "ollama\0serve\0");
    const h = holdersHarness();
    h.start();
    await h.answer(MAP_ANSWER);
    await h.answer("GPU-aaaa, 42, 1, x\n");
    expect(h.seen[0]!.list[0]).toMatchObject({ engine: "Ollama", program: "ollama" });
    await h.provider.stop();
  });

  describe("a process that the table no longer has", () => {
    const ROW = "GPU-aaaa, 42, 1, x\n";
    const id = "a1".repeat(32);
    const inContainer = { id: `c:${id}`, engine: "Ollama" };
    const onItsOwn = { id: "p:42:?", engine: null };
    /** A list with it in a container; then it is gone. */
    async function seenOnce() {
      mkdirSync(join(folder, "proc/42"), { recursive: true });
      writeFileSync(join(folder, "proc/42/cmdline"), "ollama\0serve\0");
      writeFileSync(join(folder, "proc/42/cgroup"), `0::/docker/${id}\n`);
      // With a start that a check could find again, were the process still there.
      writeFileSync(join(folder, "proc/42/stat"), `42 (ollama) S ${"0 ".repeat(18)}700 0 0\n`);
      const h = holdersHarness();
      h.start();
      await h.answer(MAP_ANSWER);
      await h.answer(ROW);
      expect(h.seen).toMatchObject([{ list: [inContainer] }]);
      rmSync(join(folder, "proc/42"), { recursive: true });
      return h;
    }

    test("stays with its holder for as long as it is listed, and is forgotten when it has left", async () => {
      const h = await seenOnce();
      h.opened.length = 0;
      for (let i = 1; i <= 3; i++) {
        await h.advance(EVERY);
        await h.answer(ROW);
        expect(h.seen[i]!.list).toEqual(h.seen[0]!.list);
      }
      expect(h.opened).toEqual([]);
      await h.advance(EVERY);
      await h.answer("");
      await h.advance(EVERY);
      await h.answer(ROW);
      expect(h.seen[5]!.list).toMatchObject([onItsOwn]);
      await h.provider.stop();
    });

    test("not after a pause", async () => {
      const h = await seenOnce();
      await h.provider.stop();
      h.start();
      await h.advance(0);
      await h.answer(MAP_ANSWER);
      await h.answer(ROW);
      expect(h.seen[1]!.list).toMatchObject([onItsOwn]);
      await h.provider.stop();
    });

    test("not after a list that could not be read", async () => {
      const h = await seenOnce();
      await h.advance(EVERY);
      await h.answer("", 9);
      await h.advance(EVERY);
      await h.answer(ROW);
      expect(h.seen[1]).toBeNull();
      expect(h.seen[2]!.list).toMatchObject([onItsOwn]);
      await h.provider.stop();
    });
  });

  describe("a process is read once", () => {
    const ROW = "GPU-aaaa, 42, 1, x\n";
    const STAT = "proc/42/stat";
    const COMMAND = "proc/42/cmdline";
    const known = { id: "p:42:700", engine: "Ollama", program: "ollama" };
    beforeEach(() => {
      mkdirSync(join(folder, "proc/42"), { recursive: true });
      writeFileSync(join(folder, COMMAND), "ollama\0serve\0");
      writeFileSync(join(folder, STAT), `42 (ollama) S ${"0 ".repeat(18)}700 0 0\n`);
    });

    /** The provider after its first list, which read the process whole. */
    async function readOnce() {
      const h = holdersHarness();
      h.start();
      await h.answer(MAP_ANSWER);
      await h.answer(ROW);
      expect(h.seen).toMatchObject([{ list: [known] }]);
      expect(h.opened).toContain(COMMAND);
      h.opened.length = 0;
      // What it was is not in the table any more: only who remembers it can tell.
      rmSync(join(folder, COMMAND));
      return h;
    }
    /** One more list with it. */
    async function listAgain(h: ReturnType<typeof holdersHarness>) {
      await h.advance(EVERY);
      await h.answer(ROW);
      return h.seen.at(-1)!.list;
    }

    test("the lists after the first open nothing", async () => {
      const h = await readOnce();
      for (let i = 0; i < 3; i++) expect(await listAgain(h)).toMatchObject([known]);
      expect(h.opened).toEqual([]);
      await h.provider.stop();
    });

    test("after a pause its start alone is read, and what was known stays", async () => {
      const h = await readOnce();
      await h.provider.stop();
      h.start();
      await h.advance(0);
      await h.answer(MAP_ANSWER);
      await h.answer(ROW);
      expect(h.seen[1]!.list).toMatchObject([known]);
      expect(h.opened).toEqual([STAT]);
      expect(await listAgain(h)).toMatchObject([known]);
      expect(h.opened).toEqual([STAT]);
      await h.provider.stop();
    });

    test("after a failed list too", async () => {
      const h = await readOnce();
      await h.advance(EVERY);
      await h.answer("", 9);
      expect(h.seen[1]).toBeNull();
      expect(h.opened).toEqual([]);
      expect(await listAgain(h)).toMatchObject([known]);
      expect(h.opened).toEqual([STAT]);
      expect(await listAgain(h)).toMatchObject([known]);
      expect(h.opened).toEqual([STAT]);
      await h.provider.stop();
    });

    test("after the repeating reader was started again too", async () => {
      const h = await readOnce();
      h.reader.exit();
      await h.advance(1_000);
      expect(h.errors).toEqual(["exited"]);
      expect(await listAgain(h)).toMatchObject([known]);
      expect(h.opened).toEqual([STAT]);
      expect(await listAgain(h)).toMatchObject([known]);
      expect(h.opened).toEqual([STAT]);
      await h.provider.stop();
    });

    test("a reader that was started again while the driver was asked counts for that list", async () => {
      const h = await readOnce();
      writeFileSync(join(folder, COMMAND), "tritonserver\0");
      writeFileSync(join(folder, STAT), `42 (x) S ${"0 ".repeat(18)}900 0 0\n`);
      await h.advance(EVERY);
      expect(h.runs).toHaveLength(3);
      h.reader.exit();
      await h.advance(1_000);
      expect(h.errors).toEqual(["exited"]);
      await h.answer(ROW);
      const another = { id: "p:42:900", engine: "Triton" };
      expect(h.seen[1]!.list).toMatchObject([another]);
      // Checked once: the list after it opens nothing.
      h.opened.length = 0;
      expect(await listAgain(h)).toMatchObject([another]);
      expect(h.opened).toEqual([]);
      await h.provider.stop();
    });

    test("a list that was given up before its read began leaves the check to the next one as well", async () => {
      const h = holdersHarness();
      h.held.file = COMMAND;
      h.start();
      await h.answer(MAP_ANSWER);
      h.runs.at(-1)!.answer(ROW);
      await h.until(() => h.held.waiting === 1);
      await h.provider.stop();
      h.start();
      await h.advance(0);
      await h.answer(MAP_ANSWER);
      h.runs.at(-1)!.answer(ROW);
      // It waits behind the read from before the pause, for longer than the limit.
      await h.advance(5_000);
      expect(h.seen).toEqual([null]);
      expect(h.errors).toEqual(["process list: timeout"]);
      expect(h.facts.begun).toBe(1);
      h.held.file = "";
      h.opened.length = 0;
      h.held.release();
      await h.until(() => h.timers.size === 1);
      // The late step has run, and has looked at the start alone.
      expect(h.facts.begun).toBe(2);
      expect(h.opened).toEqual([STAT]);
      // Another process gets the number before the next list.
      writeFileSync(join(folder, COMMAND), "tritonserver\0");
      writeFileSync(join(folder, STAT), `42 (x) S ${"0 ".repeat(18)}900 0 0\n`);
      const another = { id: "p:42:900", engine: "Triton" };
      expect(await listAgain(h)).toMatchObject([another]);
      // That list was not given up, so the one after it opens nothing.
      h.opened.length = 0;
      expect(await listAgain(h)).toMatchObject([another]);
      expect(h.opened).toEqual([]);
      await h.provider.stop();
    });

    test("another start after a pause is a new process", async () => {
      const h = await readOnce();
      await h.provider.stop();
      writeFileSync(join(folder, COMMAND), "tritonserver\0");
      writeFileSync(join(folder, STAT), `42 (x) S ${"0 ".repeat(18)}900 0 0\n`);
      h.start();
      await h.advance(0);
      await h.answer(MAP_ANSWER);
      await h.answer(ROW);
      expect(h.seen[1]!.list).toMatchObject([{ id: "p:42:900", engine: "Triton" }]);
      await h.provider.stop();
    });

    test("an answer after the time limit counts as the first read", async () => {
      const h = holdersHarness();
      h.held.file = COMMAND;
      h.start();
      await h.answer(MAP_ANSWER);
      h.runs.at(-1)!.answer(ROW);
      await h.until(() => h.held.waiting === 1);
      await h.advance(5_000);
      expect(h.seen).toEqual([null]);
      expect(h.errors).toEqual(["process list: timeout"]);
      // No list is asked for while the read goes on.
      await h.advance(10 * EVERY);
      expect(h.runs).toHaveLength(2);
      h.held.release();
      await h.until(() => h.timers.size === 1);
      h.opened.length = 0;
      expect(await listAgain(h)).toMatchObject([known]);
      expect(h.opened).toEqual([STAT]);
      await h.provider.stop();
    });

    test("a read that a pause overtakes is waited for and not begun a second time", async () => {
      const h = holdersHarness();
      h.held.file = COMMAND;
      h.start();
      await h.answer(MAP_ANSWER);
      h.runs.at(-1)!.answer(ROW);
      await h.until(() => h.held.waiting === 1);
      await h.provider.stop();
      h.start();
      await h.advance(0);
      await h.answer(MAP_ANSWER);
      h.runs.at(-1)!.answer(ROW);
      await settle();
      expect(h.seen).toEqual([]);
      h.held.release();
      await h.until(() => h.seen.length === 1);
      expect(h.seen).toMatchObject([{ list: [known] }]);
      expect(h.held.waiting).toBe(1);
      expect(h.opened.filter((file) => file === COMMAND)).toHaveLength(1);
      await h.provider.stop();
    });
  });

  test("an unknown card has the positions read again; if that does not help, nothing is known", async () => {
    const h = holdersHarness();
    h.start();
    await h.answer("0, GPU-aaaa\n");
    await h.answer("GPU-bbbb, 42, 1, x\n");
    expect(h.runs.map((run) => run.argv)).toEqual([MAP, LIST, MAP]);
    await h.answer(MAP_ANSWER);
    expect(h.seen[0]!.list[0]!.cards[0]!.index).toBe(1);

    for (const id of ["GPU-cccc", "[N/A]", "[Not Supported]", "two words", ""]) {
      await h.advance(EVERY);
      await h.answer(`${id}, 42, 1, x\n`);
      await h.answer(MAP_ANSWER);
      expect(h.seen.at(-1)).toBeNull();
      expect(h.errors.at(-1)).toBe("process list: unknown card");
    }
    await h.provider.stop();
  });

  test("a run that fails gives a reason and null, and the next one is tried in its time", async () => {
    const h = holdersHarness({ failStarts: 1 });
    h.start();
    await h.until(() => h.seen.length === 1);
    await h.advance(EVERY);
    await h.answer("", 9);
    await h.advance(EVERY);
    await h.answer(MAP_ANSWER);
    // What it printed before it failed does not count.
    await h.answer("GPU-aaaa, 42, 1, x\n", 15);
    await h.advance(EVERY);
    await h.answer("");
    expect(h.seen).toEqual([null, null, null, { atMs: 1_000_000 + 3 * EVERY, list: [] }]);
    expect(h.errors).toEqual([
      "process list: cannot start",
      "process list: exited",
      "process list: exited",
    ]);
    await h.provider.stop();
  });

  test("a warning between the rows is skipped, a broken row makes the list unknown", async () => {
    const h = holdersHarness();
    h.start();
    await h.answer("a warning\n" + MAP_ANSWER);
    // The last row counts without a line break too.
    await h.answer("WARNING: something, or, other\nGPU-aaaa, 42, 1, x\nGPU-bbbb, 43, 1, x");
    expect(h.seen[0]!.list).toHaveLength(2);
    for (const broken of ["GPU-aaaa, [N/A], 1, x\n", "GPU-aaaa,\n", "GPU-aaaa , [N/A], 1, x\n", "[N/A], [N/A], 1, x\n", "GPU-aaaa, 0, 1, x\n",
      "0, [N/A], 512, worker\n", "one, two, three, four\n", "GPU-aaaa\n", "GPU-aaaa, 43, 12abc, x\n", "GPU-aaaa, 43, -1, x\n", "GPU-aaaa, 42\n", `GPU-aaaa, 42, 1, ${"x".repeat(9_000)}`]) {
      await h.advance(EVERY);
      await h.answer("GPU-aaaa, 42, 1, x\n" + broken);
      expect(h.seen.at(-1)).toBeNull();
      expect(h.errors.at(-1)).toBe("process list: unreadable answer");
    }
    await h.provider.stop();
  });

  test("no cards in the answer is not an empty list", async () => {
    const h = holdersHarness();
    h.start();
    await h.answer("No devices were found\n");
    expect(h.seen).toEqual([null]);
    expect(h.errors).toEqual(["process list: no cards"]);
    await h.provider.stop();
  });

  test("a run that hangs is killed after five seconds, and none starts before it is gone", async () => {
    const h = holdersHarness({ deaf: true });
    h.start();
    await h.advance(4_999);
    expect(h.runs[0]!.signals).toEqual([]);
    await h.advance(1);
    expect(h.runs[0]!.signals).toEqual(["SIGKILL"]);
    expect(h.seen).toEqual([null]);
    expect(h.errors).toEqual(["process list: timeout"]);
    await h.advance(10 * EVERY);
    expect(h.runs).toHaveLength(1);
    h.runs[0]!.exit();
    await h.advance(0);
    await h.advance(EVERY);
    expect(h.runs).toHaveLength(2);
    expect(h.seen).toEqual([null]);
  });

  test("stop ends both children at once, waits for both, and nothing follows", async () => {
    const h = holdersHarness({ deaf: true });
    h.start();
    let gone = false;
    const stopping = h.provider.stop().then(() => {
      gone = true;
    });
    expect(h.reader.signals).toEqual(["SIGTERM"]);
    expect(h.runs[0]!.signals).toEqual(["SIGTERM"]);
    h.reader.exit();
    await settle();
    expect(gone).toBe(false);
    await h.advance(1_000);
    expect(h.runs[0]!.signals).toEqual(["SIGTERM", "SIGKILL"]);
    expect(gone).toBe(false);
    // It had its answer ready: too late.
    h.runs[0]!.answer(MAP_ANSWER);
    await stopping;
    expect(h.timers.size).toBe(0);
    await h.advance(10 * EVERY);
    expect(h.runs).toHaveLength(1);
    expect(h.seen).toEqual([]);
    expect(h.errors).toEqual([]);
  });

  test("a stop just after the list came back begins no read of the processes", async () => {
    const h = holdersHarness();
    h.start();
    await h.answer(MAP_ANSWER);
    h.runs.at(-1)!.answer("GPU-aaaa, 42, 1, x\n");
    await h.provider.stop();
    await settle();
    expect(h.facts.begun).toBe(0);
    expect(h.seen).toEqual([]);
  });

  describe("what is counted", () => {
    const ROW = "GPU-aaaa, 42, 1, x\n";
    const COMMAND = "proc/42/cmdline";
    function put(file: string, text: string): void {
      mkdirSync(join(folder, file, ".."), { recursive: true });
      writeFileSync(join(folder, file), text);
    }
    /** All that is read of a process on its own whose command line names an engine. */
    function putProcess() {
      put("proc/stat", "btime 1700000000\n");
      put("proc/42/cgroup", "0::/\n");
      put("proc/42/stat", `42 (ollama) S ${"0 ".repeat(18)}700 0 0\n`);
      put("proc/42/status", "Name:\tollama\nPPid:\t1\nUid:\t1000\t1000\t1000\t1000\n");
      put(COMMAND, "ollama\0serve\0");
      put("passwd", "dev:x:1000:1000::/home/dev:/bin/sh\n");
    }

    test("every short run of the program; one that fails or says nothing usable is a failure", async () => {
      const ledger = createHostReadsLedger();
      const h = holdersHarness({ failStarts: 1, ledger });
      const list = () => ledger.of("card-list");
      h.start();
      await h.until(() => h.seen.length === 1);
      expect(list()).toMatchObject({ times: 1, failures: 1, open: 0 });
      await h.advance(EVERY);
      expect(list()).toMatchObject({ times: 1, open: 1 });
      await h.answer(MAP_ANSWER);
      expect(list()).toMatchObject({ times: 2, failures: 1, open: 1, failingSinceMs: null, lastOutcome: "whole" });
      // No rows are an answer.
      await h.answer("");
      expect(list()).toMatchObject({ times: 3, failures: 1, open: 0 });
      for (const [text, code] of [["", 9], ["GPU-aaaa, 42\n", 0]] as const) {
        await h.advance(EVERY);
        await h.answer(text, code);
      }
      expect(list()).toMatchObject({ times: 5, failures: 3, open: 0, lastOutcome: "failed" });
      // The one that could not be started is no run of the stand-in.
      expect(list().times).toBe(h.runs.length + 1);
      expect(ledger.of("processes").times).toBe(0);
      await h.provider.stop();
    });

    test("a run that hangs fails after its limit, once, and stays open until it is gone", async () => {
      const ledger = createHostReadsLedger();
      const h = holdersHarness({ deaf: true, ledger });
      h.start();
      await h.advance(4_999);
      expect(ledger.of("card-list")).toMatchObject({ times: 0, open: 1 });
      await h.advance(1);
      expect(ledger.of("card-list")).toMatchObject({ times: 1, failures: 1, open: 1 });
      h.runs[0]!.exit();
      await h.advance(0);
      expect(ledger.of("card-list")).toMatchObject({ times: 1, failures: 1, open: 0 });
    });

    test("a run that a stop ends is no failure, and none is open when the stop has ended", async () => {
      const ledger = createHostReadsLedger();
      const h = holdersHarness({ deaf: true, ledger });
      h.start();
      const stopping = h.provider.stop();
      h.reader.exit();
      await settle();
      expect(ledger.of("card-list")).toMatchObject({ times: 0, open: 1 });
      h.runs[0]!.exit();
      await stopping;
      expect(ledger.of("card-list")).toMatchObject({ times: 1, failures: 0, open: 0, lastOutcome: "part" });
      await settle();
      expect(ledger.of("card-list")).toMatchObject({ times: 1, failures: 0, open: 0 });
    });

    test("a look at the processes with its files, only when one is new, and at its start alone after a pause", async () => {
      putProcess();
      const ledger = createHostReadsLedger();
      const h = holdersHarness({ ledger });
      const looks = () => ledger.of("processes");
      h.start();
      await h.answer(MAP_ANSWER);
      await h.answer(ROW);
      expect(h.seen).toMatchObject([{ list: [{ engine: "Ollama", account: "dev" }] }]);
      expect(h.opened.length).toBeGreaterThan(3);
      expect(looks()).toMatchObject({ times: 1, failures: 0, files: h.opened.length, open: 0, lastOutcome: "whole" });
      for (let i = 0; i < 3; i++) {
        await h.advance(EVERY);
        await h.answer(ROW);
      }
      expect(looks()).toMatchObject({ times: 1, files: h.opened.length });
      const before = h.opened.length;
      await h.provider.stop();
      h.start();
      await h.advance(0);
      await h.answer(MAP_ANSWER);
      await h.answer(ROW);
      expect(h.opened).toHaveLength(before + 1);
      expect(looks()).toMatchObject({ times: 2, failures: 0, files: before + 1 });
      await h.provider.stop();
    });

    test("a look that misses a file is incomplete, and one at a process that has ended is neither that nor failed", async () => {
      putProcess();
      rmSync(join(folder, "passwd"));
      const ledger = createHostReadsLedger();
      const h = holdersHarness({ ledger });
      h.start();
      await h.answer(MAP_ANSWER);
      await h.answer(ROW);
      // The account file was asked for and is not there: it was not opened.
      expect(h.opened).toContain("passwd");
      const files = h.opened.length - 1;
      expect(ledger.of("processes")).toMatchObject({ times: 1, failures: 0, lastOutcome: "part", files });
      await h.advance(EVERY);
      // Nothing is there of this one, so none of its files is opened.
      await h.answer("GPU-aaaa, 43, 1, x\n");
      expect(h.seen[1]!.list).toHaveLength(1);
      expect(h.opened.length).toBeGreaterThan(files + 1);
      expect(ledger.of("processes")).toMatchObject({ times: 2, failures: 0, lastOutcome: "whole", files });
      await h.provider.stop();
    });

    /** It is there, and no read of it brings anything, whoever runs the test: a folder has the file's name. */
    function makeUnreadable(file: string): void {
      rmSync(join(folder, file));
      mkdirSync(join(folder, file));
    }

    test("a look at a process that may not be read has failed, and is incomplete beside one that can be", async () => {
      const refused = ["cgroup", "stat", "status", "cmdline"].map((name) => `proc/42/${name}`);
      putProcess();
      for (const file of refused) makeUnreadable(file);
      const ledger = createHostReadsLedger();
      const h = holdersHarness({ ledger });
      h.start();
      await h.answer(MAP_ANSWER);
      await h.answer(ROW);
      expect(h.opened.sort()).toEqual(refused.sort());
      expect(ledger.of("processes")).toMatchObject({ times: 1, failures: 1, lastOutcome: "failed" });
      await h.provider.stop();

      put("proc/43/cgroup", "0::/\n");
      put("proc/43/stat", `43 (ollama) S ${"0 ".repeat(18)}700 0 0\n`);
      put("proc/43/status", "Name:\tollama\nPPid:\t1\nUid:\t1000\t1000\t1000\t1000\n");
      put("proc/43/cmdline", "ollama\0serve\0");
      const both = holdersHarness({ ledger });
      both.start();
      await both.answer(MAP_ANSWER);
      await both.answer(`${ROW}GPU-bbbb, 43, 1, x\n`);
      expect(ledger.of("processes")).toMatchObject({ times: 2, failures: 1, lastOutcome: "part" });
      await both.provider.stop();
    });

    test("what cannot be read of a process that is still there makes the look incomplete, whichever file it is", async () => {
      for (const file of ["proc/42/cgroup", "proc/42/stat", "proc/42/status", COMMAND]) {
        rmSync(join(folder, "proc/42"), { recursive: true, force: true });
        putProcess();
        makeUnreadable(file);
        const ledger = createHostReadsLedger();
        const h = holdersHarness({ ledger });
        h.start();
        await h.answer(MAP_ANSWER);
        await h.answer(ROW);
        expect(h.opened).toContain(file);
        const { times, failures, lastOutcome } = ledger.of("processes");
        expect([file, times, failures, lastOutcome]).toEqual([file, 1, 0, "part"]);
        await h.provider.stop();
      }
    });

    /** One look at the process; it ends while this file is being opened. */
    async function lookThatLoses(file: string) {
      const ledger = createHostReadsLedger();
      const h = holdersHarness({ ledger });
      h.held.file = file;
      h.start();
      await h.answer(MAP_ANSWER);
      h.runs.at(-1)!.answer(ROW);
      await h.until(() => h.held.waiting === 1);
      rmSync(join(folder, "proc/42"), { recursive: true });
      h.held.release();
      await h.until(() => ledger.of("processes").open === 0);
      await h.provider.stop();
      return ledger.of("processes");
    }

    test("a process that ends between two of its files is no failure and leaves the look whole", async () => {
      putProcess();
      expect(await lookThatLoses("proc/42/status")).toMatchObject({ times: 1, failures: 0, failingSinceMs: null, lastOutcome: "whole" });
    });

    test("the list of a container goes with its last process, and is missed while one is there", async () => {
      const id = "a1".repeat(32);
      const LIST_OF_GROUP = `cgroup/docker/${id}/cgroup.procs`;
      putProcess();
      put("proc/42/cgroup", `0::/docker/${id}\n`);
      const ledger = createHostReadsLedger();
      const h = holdersHarness({ ledger });
      h.start();
      await h.answer(MAP_ANSWER);
      await h.answer(ROW);
      expect(h.opened).toContain(LIST_OF_GROUP);
      expect(ledger.of("processes")).toMatchObject({ times: 1, failures: 0, lastOutcome: "part" });
      await h.provider.stop();
      expect(await lookThatLoses(LIST_OF_GROUP)).toMatchObject({ times: 1, failures: 0, lastOutcome: "whole" });
    });

    test("a process that ends while the forwarders are looked for is not missed", async () => {
      putProcess();
      const table = (address: string) => `  |-- ${address}\n     /32 host LOCAL\n`;
      put(COMMAND, "vllm\0serve\0example-model\0");
      put("proc/42/comm", "vllm\n");
      put("proc/42/net/fib_trie", table("192.0.2.20"));
      put("proc/self/net/fib_trie", table("192.0.2.10"));
      // In the listing, and gone before its name is read.
      mkdirSync(join(folder, "proc/77"));
      const ledger = createHostReadsLedger();
      const h = holdersHarness({ ledger, enginePorts: true });
      h.start();
      await h.answer(MAP_ANSWER);
      await h.answer(ROW);
      expect(h.opened).toContain("proc/77/comm");
      const files = h.opened.filter((file) => existsSync(join(folder, file))).length;
      expect(files).toBeLessThan(h.opened.length);
      expect(ledger.of("processes")).toMatchObject({ times: 1, failures: 0, lastOutcome: "whole", files });
      await h.provider.stop();
    });

    test("a look whose time is over while it waits behind one that hangs has failed, though all of it comes then", async () => {
      putProcess();
      const ledger = createHostReadsLedger();
      const h = holdersHarness({ ledger });
      const looks = () => ledger.of("processes");
      h.held.file = COMMAND;
      h.start();
      await h.answer(MAP_ANSWER);
      h.runs.at(-1)!.answer(ROW);
      await h.until(() => h.held.waiting === 1);
      await h.advance(5_000);
      expect(looks()).toMatchObject({ times: 1, failures: 1, open: 1 });
      const { failingSinceMs } = looks();
      await h.provider.stop();
      h.start();
      await h.advance(0);
      await h.answer(MAP_ANSWER);
      const before = h.opened.length;
      h.runs.at(-1)!.answer(ROW);
      await h.until(() => ledger.of("card-list").open === 0);
      // The second list is given up as well, before its look has opened a file.
      await h.advance(5_000);
      await h.until(() => h.seen.length === 2);
      expect(h.seen).toEqual([null, null]);
      expect(h.opened).toHaveLength(before);
      expect(looks()).toMatchObject({ times: 1, failures: 1, open: 1 });
      h.held.file = "";
      h.held.release();
      await h.until(() => looks().times === 2 && looks().open === 0);
      expect(h.opened.length).toBeGreaterThan(before);
      expect(looks()).toMatchObject({ times: 2, failures: 2, lastOutcome: "failed", failingSinceMs });
      await h.provider.stop();
    });

    test("a look that hangs fails after its limit and stays open, also over a pause, until it comes back", async () => {
      putProcess();
      const ledger = createHostReadsLedger();
      const h = holdersHarness({ ledger });
      const looks = () => ledger.of("processes");
      h.held.file = COMMAND;
      h.start();
      await h.answer(MAP_ANSWER);
      h.runs.at(-1)!.answer(ROW);
      await h.until(() => h.held.waiting === 1);
      expect(looks()).toMatchObject({ times: 0, open: 1 });
      await h.advance(5_000);
      expect(looks()).toMatchObject({ times: 1, failures: 1, open: 1 });
      await h.provider.stop();
      expect(looks().open).toBe(1);
      expect(ledger.of("card-list").open).toBe(0);
      h.held.release();
      await h.until(() => looks().open === 0);
      expect(looks()).toMatchObject({ times: 1, failures: 1, files: h.opened.length });
    });
  });

  test("the name keeps its commas, and only the program is taken from it", async () => {
    const h = holdersHarness();
    h.start();
    await h.answer(MAP_ANSWER);
    await h.answer("GPU-aaaa, 42, 512, /bin/tool, --token=PRIVATE\nGPU-bbbb , 43, 512, worker\n");
    expect(h.seen[0]!.list.map(({ program, cards }) => [program, cards[0]!.index])).toEqual([
      ["tool", 0],
      ["worker", 1],
    ]);
    await h.provider.stop();
  });

  test("a stop between two runs, or from inside a delivery, is final", async () => {
    const between = holdersHarness();
    between.start();
    await between.answer(MAP_ANSWER);
    await between.answer("");
    await between.provider.stop();
    expect(between.timers.size).toBe(0);
    await between.advance(EVERY);
    expect(between.runs).toHaveLength(2);

    const inside = holdersHarness();
    let words = 0;
    inside.start({
      onHolders: () => {
        words++;
        void inside.provider.stop();
      },
    });
    await inside.answer(MAP_ANSWER);
    inside.runs.at(-1)!.answer("");
    await inside.until(() => words === 1);
    await inside.advance(EVERY);
    expect(inside.runs).toHaveLength(2);
    expect(inside.timers.size).toBe(0);
  });

  test("a start during a stop reads the list only when the old run is gone", async () => {
    const h = holdersHarness({ deaf: true });
    h.start();
    const stopping = h.provider.stop();
    h.start();
    h.reader.exit();
    await settle();
    expect(h.runs).toHaveLength(1);
    h.runs[0]!.exit();
    await stopping;
    await settle();
    expect(h.runs).toHaveLength(2);
  });

  test("with a real child: a script in the program's place", async () => {
    const script = join(folder, "reader");
    writeFileSync(
      script,
      `#!/bin/sh
case "$*" in
  *-lms*) exec sleep 60 ;;
  *index,uuid*) echo "0, GPU-aaaa" ;;
  *compute-apps*) echo "GPU-aaaa, 4242, 512, /opt/env/bin/python3" ;;
esac
`,
    );
    chmodSync(script, 0o755);
    const holdersOnce = async (system: HolderSystem = {}) => {
      const provider = createNvidiaSmiProvider({
        binary: script,
        system: { procRoot: folder, cgroupRoot: folder, passwdPath: join(folder, "passwd"), ...system },
      });
      const holders = await new Promise<HostHolders | null>((resolve) =>
        provider.start({
          intervalMs: 5_000,
          onReading: () => {},
          onError: () => {},
          holdersEveryMs: EVERY,
          onHolders: resolve,
        }),
      );
      await provider.stop();
      return holders!.list;
    };
    const list = await holdersOnce();
    expect(list).toHaveLength(1);
    expect(list[0]).toMatchObject({
      id: "p:4242:?",
      program: "python3",
      cards: [{ index: 0, memoryUsedBytes: 512 * MIB, processes: 1 }],
    });

    // The engines' ports on this server come only when they are asked for.
    for (const of of ["4242", "self"]) {
      mkdirSync(join(folder, of, "net"), { recursive: true });
      writeFileSync(join(folder, of, "net/fib_trie"), "  |-- 192.0.2.10\n     /32 host LOCAL\n");
    }
    writeFileSync(join(folder, "4242/cmdline"), "vllm\0serve\0example-model\0");
    expect(await holdersOnce()).toMatchObject([{ engine: "vLLM", enginePort: null }]);
    expect(await holdersOnce({ enginePorts: true })).toMatchObject([{ engine: "vLLM", enginePort: 8000 }]);
  });

  test("a real setpriv that may not be run does not keep the reader from starting", async () => {
    const startedFile = join(folder, "started");
    const script = join(folder, "reader");
    writeFileSync(script, `#!/bin/sh\n: > "${startedFile}"\nexec sleep 60\n`);
    chmodSync(script, 0o755);
    const setpriv = join(folder, "setpriv");
    writeFileSync(setpriv, "#!/bin/sh\n");
    chmodSync(setpriv, 0o644);
    const errors: string[] = [];
    const provider = createNvidiaSmiProvider({ binary: script, setpriv });
    try {
      provider.start({ intervalMs: 5_000, onReading: () => {}, onError: (reason) => errors.push(reason) });
      for (let i = 0; i < 100 && !existsSync(startedFile); i++) await new Promise((resolve) => setTimeout(resolve, 50));
      expect(existsSync(startedFile)).toBe(true);
      expect(errors).toEqual(["cannot be tied to DeckTerm's process; it is started without that"]);
    } finally {
      await provider.stop();
    }
  }, 15_000);

  /** Whether this machine's setpriv can do it: an old one does not know the option. */
  const canTie = () => {
    const setpriv = findSetpriv();
    try {
      return setpriv !== null && Bun.spawnSync([setpriv, "--pdeathsig", "TERM", "--", "/bin/true"]).exitCode === 0;
    } catch {
      return false;
    }
  };

  test.skipIf(!canTie())("a real child ends with its parent, also when the parent is killed", async () => {
    const pidFile = join(folder, "reader.pid");
    const script = join(folder, "reader");
    writeFileSync(script, `#!/bin/sh\necho $$ > "${pidFile}.new" && mv "${pidFile}.new" "${pidFile}"\nexec sleep 60\n`);
    chmodSync(script, 0o755);
    const parentFile = join(folder, "parent.ts");
    writeFileSync(
      parentFile,
      `import { createNvidiaSmiProvider, findSetpriv } from ${JSON.stringify(join(import.meta.dir, "host-monitor-nvidia.ts"))};
createNvidiaSmiProvider({ binary: ${JSON.stringify(script)}, setpriv: findSetpriv() }).start({
  intervalMs: 5_000,
  onReading: () => {},
  onError: () => {},
});
setInterval(() => {}, 1_000);
`,
    );
    const until = async (isSo: () => boolean) => {
      for (let i = 0; i < 100 && !isSo(); i++) await new Promise((resolve) => setTimeout(resolve, 50));
      return isSo();
    };
    const parent = Bun.spawn([process.execPath, parentFile], { stdin: "ignore", stdout: "ignore", stderr: "ignore" });
    let pid = 0;
    // A child that has ended and that nobody has collected yet is still in the list.
    const runs = () => {
      try {
        return !/^State:\s+Z/m.test(readFileSync(`/proc/${pid}/status`, "utf8"));
      } catch {
        return false;
      }
    };
    try {
      expect(await until(() => existsSync(pidFile))).toBe(true);
      pid = Number(readFileSync(pidFile, "utf8"));
      expect(runs()).toBe(true);
      parent.kill("SIGKILL");
      await parent.exited;
      expect(await until(() => !runs())).toBe(true);
    } finally {
      parent.kill("SIGKILL");
      if (pid > 0 && runs()) process.kill(pid, "SIGKILL");
    }
  }, 15_000);
});
