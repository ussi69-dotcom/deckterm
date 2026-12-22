import { describe, expect, test } from "bun:test";
import type { GpuReading } from "./host-monitor-types";
import {
  NVIDIA_QUERY_FIELDS,
  createNvidiaSmiProvider,
  findNvidiaSmi,
  parseNvidiaCsvLine,
  type SpawnFn,
} from "./host-monitor-nvidia";

// The real program is never run here: every provider gets a fake spawn.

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

function harness({ ignoreTerm = false, failStarts = 0 } = {}) {
  let now = 1_000_000;
  let nextId = 1;
  let startsToFail = failStarts;
  const timers = new Map<number, { at: number; ms: number; fn: () => void }>();
  const children: Array<{
    argv: string[];
    options: Parameters<SpawnFn>[1];
    signals: string[];
    write: (text: string) => void;
    exit: () => void;
  }> = [];
  const spawn: SpawnFn = (argv, options) => {
    if (startsToFail > 0) {
      startsToFail--;
      throw new Error("no such file");
    }
    let controller!: ReadableStreamDefaultController<Uint8Array>;
    const stdout = new ReadableStream<Uint8Array>({
      start(c) {
        controller = c;
      },
    });
    let exit!: () => void;
    const exited = new Promise<void>((resolve) => {
      exit = resolve;
    });
    const signals: string[] = [];
    children.push({
      argv,
      options,
      signals,
      write: (text) => controller.enqueue(new TextEncoder().encode(text)),
      exit,
    });
    return {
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
    spawn,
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
