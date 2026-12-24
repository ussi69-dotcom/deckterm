// The card reader of the host monitor: nvidia-smi in its own repeat mode.
//
// One child process runs for as long as the monitor reads the cards and prints
// one line per card and sample; that costs a fraction of starting the program
// for every sample. It gets a fixed path, its arguments as a list (never a
// shell), an environment of its own and no input. Only figures every driver
// answers quickly are asked for, and nothing that identifies a card: no serial
// number, no device id.
//
// Who holds the cards is a second, rarer question: short runs of the same
// program, one at a time. Its rows name a card by its device id only, so the
// ids are read once to find the cards' positions, and stay in this file.
//
// stop() is a promise to the quiet switch: when it resolves, every child is
// gone and nothing starts one again.

import { existsSync } from "node:fs";
import { listHolders, type CardProcess, type HolderSystem, type ListedProcesses } from "./host-monitor-holders";
import type { GpuProvider, GpuReading, HostHolders } from "./host-monitor-types";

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
/** How long one question about the processes may take. */
const HOLDERS_LIMIT_MS = 5_000;
/** Far longer than any line of a card; what is longer is not one. */
const MAX_LINE_CHARS = 4_096;

function numberOrNull(field: string): number | null {
  return /^-?\d+(\.\d+)?$/.test(field) ? Number(field) : null;
}

function mebibytesOrNull(field: string): number | null {
  const value = numberOrNull(field);
  return value === null ? null : value * MIB;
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
  return {
    index: Number(index),
    name: NOT_REPORTED.has(name) ? null : name,
    utilPercent: numberOrNull(util),
    memoryUsedBytes: mebibytesOrNull(memoryUsed),
    memoryTotalBytes: mebibytesOrNull(memoryTotal),
    powerW: numberOrNull(power),
    powerLimitW: numberOrNull(powerLimit),
    tempC: numberOrNull(temp),
    tempMarginC: numberOrNull(margin),
  };
}

/** Why the process list is not known this time, in a few plain words. */
class ListFailure extends Error {}

/** The cards' positions by device id, from --query-gpu=index,uuid. */
function cardPositions(lines: string[]): Map<string, number> {
  const positions = new Map<string, number>();
  for (const line of lines) {
    const [, index, id] = /^(\d{1,4}),\s*([A-Z]+-\S+)$/.exec(line.trim()) ?? [];
    if (id !== undefined) positions.set(id, Number(index));
  }
  if (positions.size === 0) throw new ListFailure("no cards");
  return positions;
}

type CardProcessRow = Omit<CardProcess, "gpuIndex"> & { card: string };

/**
 * The rows of --query-compute-apps. A line with three commas is a row, and so is
 * one that begins like a row, with a device id or "[N/A]"; the others are
 * warnings. A row that cannot be read makes the whole list useless, because a
 * card would look free that is not.
 */
function cardProcesses(lines: string[]): CardProcessRow[] {
  return lines
    .map((line) => line.trim())
    .filter((line) => /^([^,]*,){3}|^(GPU|MIG)-|^\[/.test(line))
    .map((line) => {
      // The name comes last and is kept as it is: it may hold commas of its own.
      const [, card, pid, memory, name] = /^([^,]*),\s*([1-9]\d*)\s*,([^,]*),([^]*)$/.exec(line) ?? [];
      const used = memory?.trim() ?? "";
      if (name === undefined || !(NOT_REPORTED.has(used) || /^\d+(\.\d+)?$/.test(used))) {
        throw new ListFailure("unreadable answer");
      }
      return {
        card: card!.trim(),
        pid: Number(pid),
        memoryUsedBytes: mebibytesOrNull(used),
        name: name.trim() || null,
      };
    });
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

const CHILD_OPTIONS: Parameters<SpawnFn>[1] = {
  env: { PATH: "/usr/bin:/bin", LC_ALL: "C" },
  stdin: "ignore",
  stdout: "pipe",
  stderr: "ignore",
};

const spawnChild: SpawnFn = (argv, options) => {
  const proc = Bun.spawn(argv, options);
  return {
    stdout: proc.stdout,
    exited: proc.exited,
    kill: (signal) => proc.kill(signal),
  };
};

/**
 * Calls onLine for every line; onTooLong once for each one that is no line of a
 * card. Resolves with what came after the last line break.
 */
async function readLines(
  reader: ReadableStreamDefaultReader<Uint8Array>,
  onLine: (line: string) => void,
  onTooLong: () => void,
): Promise<string> {
  const decoder = new TextDecoder();
  let rest = "";
  let skipping = false;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) return rest;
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
  system,
}: {
  binary?: string;
  spawn?: SpawnFn;
  /** Where the facts about a card's processes are read. */
  system?: HolderSystem;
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
  let run: { stop: () => Promise<unknown> } | null = null;
  // Set while a stopped child is still going away: the next one waits for it.
  let stopping: Promise<void> | null = null;
  // What is known of the processes in the newest list that could be read. A process is
  // read once, so this outlives a pause and a failed list, and ends with the provider.
  let listed: ListedProcesses | undefined;
  // Lists may have been missed since then: the next one checks that each process is still the same.
  let unsure = false;
  // Reading the facts about the processes; it cannot be ended from here, and a pause
  // does not end it either. What comes late counts too.
  let reading: Promise<unknown> = Promise.resolve();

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
        started = spawn(argv(), CHILD_OPTIONS);
      } catch {
        failed("cannot start");
        return;
      }
      child = started;
      unsure = true;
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

    return {
      launch,
      async stop(): Promise<void> {
        stopped = true;
        if (restartTimer !== null) clearTimer(restartTimer);
        restartTimer = null;
        cancelSampleTimer();
        if (child) await endChild(child, gone);
      },
    };
  }

  function kill(child: NvidiaSmiChild, signal: "SIGTERM" | "SIGKILL"): void {
    try {
      child.kill(signal);
    } catch {
      // Already gone.
    }
  }

  /** Has sent the signal when it returns; resolves when the child is gone. */
  async function endChild(child: NvidiaSmiChild, gone: Promise<void>): Promise<void> {
    kill(child, "SIGTERM");
    const killTimer = setTimer(() => kill(child, "SIGKILL"), KILL_AFTER_MS);
    await gone;
    clearTimer(killTimer);
  }

  /** Asks who holds the cards, again and again: the next turn begins everyMs after the last has ended. */
  function createHoldersRun(
    everyMs: number,
    onHolders: (holders: HostHolders | null) => void,
    onError: (reason: string) => void,
  ) {
    let stopped = false;
    let child: NvidiaSmiChild | null = null;
    let gone: Promise<void> = Promise.resolve();
    let turnTimer: unknown = null;
    let limitTimer: unknown = null;
    let positions: Map<string, number> | null = null;

    const cancelLimit = () => {
      if (limitTimer !== null) clearTimer(limitTimer);
      limitTimer = null;
    };

    function withinLimit<T>(work: Promise<T>): Promise<T> {
      return new Promise<T>((resolve, reject) => {
        limitTimer = setTimer(() => {
          limitTimer = null;
          reject(new ListFailure("timeout"));
        }, HOLDERS_LIMIT_MS);
        work.then(resolve, reject);
      }).finally(cancelLimit);
    }

    /** One short run of the program: its lines, when it ended well. */
    async function ask(...args: string[]): Promise<string[]> {
      if (stopped) throw new ListFailure("stopped");
      let started: NvidiaSmiChild;
      try {
        started = spawn([binary, ...args], CHILD_OPTIONS);
      } catch {
        throw new ListFailure("cannot start");
      }
      child = started;
      gone = new Promise((resolve) => {
        started.exited.then(
          () => {
            child = null;
            resolve();
          },
          () => {
            // As above: an end that nobody can confirm is none.
          },
        );
      });
      const lines: string[] = [];
      let tooLong = false;
      const reader = started.stdout.getReader();
      const read = readLines(
        reader,
        (line) => lines.push(line),
        () => {
          tooLong = true;
        },
      );
      // Looked at only after a good end; a pipe that breaks before is no surprise.
      read.catch(() => {});
      try {
        const rest = await withinLimit(
          started.exited.then((code) => {
            if (code !== 0) throw new ListFailure("exited");
            return read;
          }),
        );
        lines.push(rest);
      } catch (err) {
        if (child === started && !stopped) kill(started, "SIGKILL");
        throw err;
      } finally {
        reader.cancel().catch(() => {});
      }
      if (tooLong) throw new ListFailure("unreadable answer");
      return lines;
    }

    const askPositions = async () =>
      cardPositions(await ask("--query-gpu=index,uuid", "--format=csv,noheader"));

    async function readHolders(): Promise<HostHolders> {
      positions ??= await askPositions();
      const rows = cardProcesses(
        await ask(
          "--query-compute-apps=gpu_uuid,pid,used_memory,process_name",
          "--format=csv,noheader,nounits",
        ),
      );
      const atMs = now();
      // A card that was not there before.
      if (rows.some((row) => !positions!.has(row.card))) positions = await askPositions();
      const known = rows.map(({ card, ...row }) => {
        const gpuIndex = positions!.get(card);
        if (gpuIndex === undefined) throw new ListFailure("unknown card");
        return { gpuIndex, ...row };
      });
      if (stopped) throw new ListFailure("stopped");
      let givenUp = false;
      // Behind a read from before a pause that is still going on: no process is read twice.
      const facts = reading.then(() => {
        if (stopped) throw new ListFailure("stopped");
        // Taken only here: the reader of the cards may have started again while the driver was asked.
        // A list that was given up before this began has failed: the next one checks as well.
        const check = unsure;
        if (!givenUp) unsure = false;
        return listHolders(known, system, listed, check);
      });
      reading = facts.then(
        (read) => {
          listed = read.listed;
        },
        () => {},
      );
      try {
        const { list } = await withinLimit(facts);
        return { atMs, list };
      } catch (err) {
        givenUp = true;
        throw err;
      }
    }

    async function turn(): Promise<void> {
      turnTimer = null;
      if (stopped) return;
      let holders: HostHolders | null = null;
      let reason = "";
      try {
        holders = await readHolders();
      } catch (err) {
        reason = err instanceof ListFailure ? err.message : "no answer";
      }
      if (stopped) return;
      // Never two at once: what hangs is waited for, also after it was given up.
      // A read of /proc that never returns so ends the refreshes, on purpose:
      // each further one could hang as well. The list is then not known, also after a pause.
      void Promise.all([gone, reading]).then(() => {
        if (!stopped) turnTimer = setTimer(() => void turn(), everyMs);
      });
      if (!holders) {
        unsure = true;
        onError(`process list: ${reason}`);
      }
      onHolders(holders);
    }

    return {
      launch() {
        unsure = true;
        void turn();
      },
      async stop(): Promise<void> {
        stopped = true;
        if (turnTimer !== null) clearTimer(turnTimer);
        turnTimer = null;
        cancelLimit();
        if (child) await endChild(child, gone);
      },
    };
  }

  function createRuns(opts: Parameters<GpuProvider["start"]>[0]) {
    const { holdersEveryMs, onHolders, onError } = opts;
    const runs = [
      createRun(opts),
      ...(holdersEveryMs !== undefined && onHolders
        ? [createHoldersRun(holdersEveryMs, onHolders, onError)]
        : []),
    ];
    return {
      launch: () => runs.forEach((each) => each.launch()),
      // Every run is told to end before anything is awaited.
      stop: () => Promise.all(runs.map((each) => each.stop())),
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
      const next = createRuns(opts);
      run = next;
      if (stopping) void stopping.then(next.launch);
      else next.launch();
    },
    stop,
    droppedLines: () => dropped,
  };
}
