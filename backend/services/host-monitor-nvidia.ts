// The card reader of the host monitor: nvidia-smi in its own repeat mode.
//
// One child process runs for as long as the monitor reads the cards and prints
// one line per card and sample; that costs a fraction of starting the program
// for every sample. It gets a fixed path, its arguments as a list (never a
// shell), an environment of its own and no input. Only figures every driver
// answers quickly are asked for, and nothing that identifies a card: no serial
// number, no device id.
//
// stop() is a promise to the quiet switch: when it resolves, the child is gone
// and nothing starts it again.

import { existsSync } from "node:fs";
import type { GpuProvider, GpuReading } from "./host-monitor-types";

export const NVIDIA_QUERY_FIELDS: readonly string[] = [
  "index",
  "name",
  "utilization.gpu",
  "memory.used",
  "memory.total",
  "power.draw",
  "power.limit",
  "temperature.gpu",
  // The degrees left before the card slows itself down, not a temperature.
  // Last, because an older driver does not know it and the reader then leaves it out.
  "temperature.gpu.tlimit",
];

const FIELDS_WITHOUT_MARGIN = NVIDIA_QUERY_FIELDS.slice(0, -1);

const NOT_REPORTED = new Set(["", "N/A", "[N/A]", "[Not Supported]"]);
const MIB = 1024 ** 2;

/** The lines of one sample are over when none came for this long. */
const SAMPLE_END_MS = 150;
const RESTART_FIRST_MS = 1_000;
const RESTART_MAX_MS = 60_000;
/** A child whose samples span this long ran well: the pauses start over. */
const STABLE_RUN_MS = 30_000;
const KILL_AFTER_MS = 1_000;
/** Far longer than any line of a card; what is longer is not one. */
const MAX_LINE_CHARS = 4_096;

function numberOrNull(field: string): number | null {
  return /^-?\d+(\.\d+)?$/.test(field) ? Number(field) : null;
}

/**
 * One line of --format=csv,noheader,nounits, or null when it is not a card's
 * line. fieldCount is the number of fields asked for: all of them, or one less
 * without the margin, which then reads as null.
 */
export function parseNvidiaCsvLine(
  line: string,
  fieldCount: number = NVIDIA_QUERY_FIELDS.length,
): GpuReading | null {
  const fields = line.split(",").map((field) => field.trim());
  if (fields.length !== fieldCount) return null;
  const [index, name, util, memoryUsed, memoryTotal, power, powerLimit, temp, margin = ""] =
    fields as [string, string, string, string, string, string, string, string, string?];
  if (!/^\d{1,4}$/.test(index)) return null;
  const mebibytes = (field: string) => {
    const value = numberOrNull(field);
    return value === null ? null : value * MIB;
  };
  return {
    index: Number(index),
    name: NOT_REPORTED.has(name) ? null : name,
    utilPercent: numberOrNull(util),
    memoryUsedBytes: mebibytes(memoryUsed),
    memoryTotalBytes: mebibytes(memoryTotal),
    powerW: numberOrNull(power),
    powerLimitW: numberOrNull(powerLimit),
    tempC: numberOrNull(temp),
    tempMarginC: numberOrNull(margin),
  };
}

/** Where the driver installs the program; no search along PATH. */
export function findNvidiaSmi(
  exists: (path: string) => boolean = existsSync,
): string | null {
  return ["/usr/bin/nvidia-smi", "/usr/local/bin/nvidia-smi"].find((path) => exists(path)) ?? null;
}

export type NvidiaSmiChild = {
  stdout: ReadableStream<Uint8Array>;
  /** Settles when the process is gone. */
  exited: Promise<unknown>;
  kill: (signal: "SIGTERM" | "SIGKILL") => void;
};

export type SpawnFn = (
  argv: string[],
  options: {
    env: Record<string, string>;
    stdin: "ignore";
    stdout: "pipe";
    stderr: "ignore";
  },
) => NvidiaSmiChild;

const spawnChild: SpawnFn = (argv, options) => {
  const proc = Bun.spawn(argv, options);
  return {
    stdout: proc.stdout,
    exited: proc.exited,
    kill: (signal) => proc.kill(signal),
  };
};

/** Calls onLine for every line; onTooLong once for each one that is no line of a card. */
async function readLines(
  reader: ReadableStreamDefaultReader<Uint8Array>,
  onLine: (line: string) => void,
  onTooLong: () => void,
): Promise<void> {
  const decoder = new TextDecoder();
  let rest = "";
  let skipping = false;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) return;
    const parts = (rest + decoder.decode(value, { stream: true })).split("\n");
    rest = parts.pop()!;
    for (const part of parts) {
      if (!skipping) onLine(part);
      skipping = false;
    }
    if (rest.length > MAX_LINE_CHARS) {
      if (!skipping) onTooLong();
      skipping = true;
      rest = "";
    }
  }
}

export type NvidiaSmiProvider = GpuProvider & {
  /** Lines that were not a card's line, since the provider was made. */
  droppedLines(): number;
};

export function createNvidiaSmiProvider({
  binary = findNvidiaSmi() ?? "/usr/bin/nvidia-smi",
  spawn = spawnChild,
  setTimer = (fn, ms) => {
    const timer = setTimeout(fn, ms);
    timer.unref();
    return timer;
  },
  clearTimer = (timer) => clearTimeout(timer as ReturnType<typeof setTimeout>),
  now = Date.now,
}: {
  binary?: string;
  spawn?: SpawnFn;
  setTimer?: (fn: () => void, ms: number) => unknown;
  clearTimer?: (timer: unknown) => void;
  now?: () => number;
} = {}): NvidiaSmiProvider {
  let dropped = 0;
  // An older driver refuses the whole query for the one field it does not know,
  // so a child that exits before its first sample is followed by one that does
  // not ask for the margin. Once the full query has delivered, the driver knows
  // the field, and an early exit has another reason. Both are remembered for as
  // long as the provider lives.
  let fields = NVIDIA_QUERY_FIELDS;
  let fullQueryWorked = false;
  let saidWithoutMargin = false;
  let run: { stop: () => Promise<void> } | null = null;
  // Set while a stopped child is still going away: the next one waits for it.
  let stopping: Promise<void> | null = null;

  function createRun({
    intervalMs,
    onReading,
    onError,
  }: Parameters<GpuProvider["start"]>[0]) {
    const argv = () => [
      binary,
      `--query-gpu=${fields.join(",")}`,
      "--format=csv,noheader,nounits",
      "-lms",
      String(intervalMs),
    ];
    let stopped = false;
    let child: NvidiaSmiChild | null = null;
    let gone: Promise<void> = Promise.resolve();
    let restartTimer: unknown = null;
    let failures = 0;
    let firstSampleAtMs: number | null = null;
    let sample: GpuReading[] = [];
    let sampleAtMs = 0;
    let sampleTimer: unknown = null;

    const cancelSampleTimer = () => {
      if (sampleTimer !== null) clearTimer(sampleTimer);
      sampleTimer = null;
    };

    const deliver = () => {
      cancelSampleTimer();
      const gpus = sample;
      sample = [];
      if (stopped || gpus.length === 0) return;
      firstSampleAtMs ??= sampleAtMs;
      if (sampleAtMs - firstSampleAtMs >= STABLE_RUN_MS) failures = 0;
      if (fields === NVIDIA_QUERY_FIELDS) fullQueryWorked = true;
      onReading(gpus, sampleAtMs);
    };

    const takeLine = (line: string) => {
      if (stopped || line.trim() === "") return;
      const reading = parseNvidiaCsvLine(line, fields.length);
      if (!reading) {
        dropped++;
      } else {
        // The same card again: the sample before it is complete.
        if (sample.some((gpu) => gpu.index === reading.index)) deliver();
        if (sample.length === 0) sampleAtMs = now();
        sample.push(reading);
      }
      if (sample.length === 0) return;
      cancelSampleTimer();
      sampleTimer = setTimer(deliver, SAMPLE_END_MS);
    };

    const failed = (reason: string) => {
      const pause = Math.min(RESTART_MAX_MS, RESTART_FIRST_MS * 2 ** Math.min(failures, 10));
      failures++;
      restartTimer = setTimer(launch, pause);
      onError(reason);
    };

    function launch(): void {
      restartTimer = null;
      if (stopped) return;
      let started: NvidiaSmiChild;
      try {
        started = spawn(argv(), {
          env: { PATH: "/usr/bin:/bin", LC_ALL: "C" },
          stdin: "ignore",
          stdout: "pipe",
          stderr: "ignore",
        });
      } catch {
        failed("cannot start");
        return;
      }
      child = started;
      firstSampleAtMs = null;
      const reader = started.stdout.getReader();
      let ended = false;
      readLines(
        reader,
        (line) => {
          if (!ended) takeLine(line);
        },
        () => {
          dropped++;
        },
      ).catch(() => {
        // A broken pipe: the exit below says what happened.
      });
      const onExit = () => {
        ended = true;
        child = null;
        // Perhaps only some of the cards: half a sample is not delivered.
        cancelSampleTimer();
        sample = [];
        reader.cancel().catch(() => {});
        if (stopped) return;
        if (!fullQueryWorked) fields = FIELDS_WITHOUT_MARGIN;
        failed("exited");
      };
      gone = new Promise((resolve) => {
        started.exited.then(
          () => {
            onExit();
            resolve();
          },
          () => {
            // Nobody can say whether it ended, so nobody says it did: a stop
            // stays pending, and no second reader starts beside it.
          },
        );
      });
      if (fields === FIELDS_WITHOUT_MARGIN && !saidWithoutMargin) {
        saidWithoutMargin = true;
        onError("reader restarted without the slow-down temperature");
      }
    }

    const kill = (signal: "SIGTERM" | "SIGKILL") => {
      try {
        child?.kill(signal);
      } catch {
        // Already gone.
      }
    };

    return {
      launch,
      async stop(): Promise<void> {
        stopped = true;
        if (restartTimer !== null) clearTimer(restartTimer);
        restartTimer = null;
        cancelSampleTimer();
        if (!child) return;
        kill("SIGTERM");
        const killTimer = setTimer(() => kill("SIGKILL"), KILL_AFTER_MS);
        await gone;
        clearTimer(killTimer);
      },
    };
  }

  function stop(): Promise<void> {
    if (!run) return stopping ?? Promise.resolve();
    const ending = Promise.all([stopping, run.stop()]).then(() => {
      if (stopping === ending) stopping = null;
    });
    run = null;
    stopping = ending;
    return ending;
  }

  return {
    id: "nvidia-smi",
    start(opts) {
      void stop();
      const next = createRun(opts);
      run = next;
      if (stopping) void stopping.then(next.launch);
      else next.launch();
    },
    stop,
    droppedLines: () => dropped,
  };
}
