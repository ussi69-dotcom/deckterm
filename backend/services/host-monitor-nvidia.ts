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
//
// Where DeckTerm itself is ended without a stop (killed, out of memory), nobody would end
// the repeating child, and a service manager that ends only the main process leaves it
// too. So it is started through setpriv where there is one: the kernel then ends it with
// the process that started it.
//
// With a ledger (host-monitor-reads.ts) the samples, the short runs and the reads of the
// processes are counted here. Of the repeating child only its samples are seen.

import { existsSync } from "node:fs";
import { relative } from "node:path";
import {
  containerIn,
  listHolders,
  readStart,
  type CardProcess,
  type HolderSystem,
  type ListedProcesses,
} from "./host-monitor-holders";
import type { HostOneRead, HostReadsLedger } from "./host-monitor-reads";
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
/** What an older driver prints when it does not know the one field that may be missing. */
const MARGIN_REFUSED = /temperature\.gpu\.tlimit\b.*\bnot a valid\b/i;
const RESTART_MAX_MS = 60_000;
/** A child whose samples span this long ran well: the pauses start over. */
const STABLE_RUN_MS = 30_000;
const KILL_AFTER_MS = 1_000;
/** How long one question about the processes may take. */
export const HOLDERS_LIMIT_MS = 5_000;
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

/** The program that ties a child's life to its parent's; Linux has it with util-linux. */
export function findSetpriv(exists: (path: string) => boolean = existsSync): string | null {
  return ["/usr/bin/setpriv", "/bin/setpriv"].find((path) => exists(path)) ?? null;
}

/** It becomes the program that follows, under the same process number. */
const TIED_TO_PARENT: readonly string[] = ["--pdeathsig", "TERM", "--"];
/**
 * How setpriv ends when it cannot do it: an option it does not know, no right to, no start.
 * None of them is an exit of nvidia-smi; 127 can also mean that one of its libraries is missing,
 * and then the tie is given up for nothing.
 */
const NOT_TIED: readonly unknown[] = [1, 126, 127];
/** A start that failed for want of something for the moment: it says nothing about setpriv. */
const SHORTAGES: readonly unknown[] = ["EAGAIN", "EMFILE", "ENFILE", "ENOMEM"];

export type NvidiaSmiChild = {
  /** Its number, where that is known. */
  pid?: number;
  stdout: ReadableStream<Uint8Array>;
  /** Settles when the process is gone, with its exit code where that is known. */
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
    pid: proc.pid,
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

/**
 * A file that a look asked for. came: it was opened and read. gone: it did not come because it
 * is not there, and for no other reason. container: the one that a process's control group names.
 */
type AskedFile = { path: string; came: boolean; gone: boolean; container: string | null };

/**
 * How many files of a look, in the order in which they were asked for, could not be read
 * although what they tell of may still be there. Whether a process has ended is seen by its
 * own files alone, as no other is opened for that: from one of them on, perhaps the first,
 * all are gone. One that cannot be read for another reason always counts. A container has
 * ended with all of its processes, and its list is gone with it.
 */
function missedIn(files: AskedFile[], procRoot: string): number {
  const byProcess = new Map<string, AskedFile[]>();
  const others: AskedFile[] = [];
  for (const file of files) {
    const pid = /^([1-9]\d*)[\\/]/.exec(relative(procRoot, file.path))?.[1];
    if (pid === undefined) others.push(file);
    else byProcess.set(pid, [...(byProcess.get(pid) ?? []), file]);
  }
  let missed = 0;
  const running = new Set<string>();
  const ended = new Set<string>();
  for (const own of byProcess.values()) {
    const lastThere = own.findLastIndex(({ gone }) => !gone);
    const hasEnded = lastThere < own.length - 1;
    missed += own.filter(({ came }, place) => !came && place <= lastThere).length;
    for (const { container } of own) if (container !== null) (hasEnded ? ended : running).add(container);
  }
  for (const { path, came, gone } of others) {
    const container = path.match(/[0-9a-f]{64}/g)?.at(-1);
    const hasEnded = container !== undefined && ended.has(container) && !running.has(container);
    if (!came && !(gone && hasEnded)) missed++;
  }
  return missed;
}

/**
 * What one look at the processes reads, counted as one read from the first file on that it
 * asks for: a look that asks for none is no read. Its files are those that came: one that is
 * gone, or may not be read, was not opened.
 */
function countedLook(system: HolderSystem | undefined, ledger: HostReadsLedger | undefined) {
  const own = ledger ? { ...system } : system;
  const readFile = own?.readFile ?? readStart;
  let read: HostOneRead | null = null;
  let isLate = false;
  const files: AskedFile[] = [];
  const counting: typeof readStart = (path, maxBytes, failed) => {
    if (!read) {
      read = ledger!.begin("processes");
      // Its time was over while it waited behind another one: whatever it brings, it has failed.
      if (isLate) read.gaveUp();
    }
    const file: AskedFile = { path, came: false, gone: false, container: null };
    files.push(file);
    const text = readFile(path, maxBytes, (why) => {
      file.gone = why === "gone";
      failed?.(why);
    });
    text.then(
      (start) => {
        file.came = start !== null;
        if (start !== null && path.endsWith("/cgroup")) file.container = containerIn(start)?.id ?? null;
      },
      () => {},
    );
    return text;
  };
  return {
    system: ledger ? { ...own, readFile: counting } : system,
    /** Its time limit is over, perhaps before it began. */
    gaveUp(): void {
      isLate = true;
      read?.gaveUp();
    },
    end(hasFailed: boolean): void {
      if (!read) return;
      const isPart = missedIn(files, own?.procRoot ?? "/proc") > 0;
      const broughtNothing = isPart && files.every(({ came }) => !came);
      read.end(hasFailed || broughtNothing ? "failed" : isPart ? "part" : "whole", files.filter(({ came }) => came).length);
    },
  };
}

export type NvidiaSmiProvider = GpuProvider & {
  /** Lines that were not a card's line, since the provider was made. */
  droppedLines(): number;
};

export function createNvidiaSmiProvider({
  binary = findNvidiaSmi() ?? "/usr/bin/nvidia-smi",
  setpriv = null,
  spawn = spawnChild,
  setTimer = (fn, ms) => {
    const timer = setTimeout(fn, ms);
    timer.unref();
    return timer;
  },
  clearTimer = (timer) => clearTimeout(timer as ReturnType<typeof setTimeout>),
  now = Date.now,
  system,
  ledger,
}: {
  binary?: string;
  /** The path of setpriv, through which the repeating child is started; null: it is started directly. */
  setpriv?: string | null;
  spawn?: SpawnFn;
  /** Where the facts about a card's processes are read. */
  system?: HolderSystem;
  setTimer?: (fn: () => void, ms: number) => unknown;
  clearTimer?: (timer: unknown) => void;
  now?: () => number;
  /** Where what is read here is counted. */
  ledger?: HostReadsLedger;
} = {}): NvidiaSmiProvider {
  let dropped = 0;
  // An older driver refuses the whole query for the one field it does not know, and
  // says so: the next child does not ask for the margin. An early exit without that
  // line has another reason (the driver is not loaded yet, say) and changes nothing.
  // Once the full query has delivered, the driver knows the field. Both are
  // remembered for as long as the provider lives.
  let fields = NVIDIA_QUERY_FIELDS;
  let fullQueryWorked = false;
  let saidWithoutMargin = false;
  // Given up for good after one refusal: figures without the tie are better than none.
  let tie = setpriv === null ? [] : [setpriv, ...TIED_TO_PARENT];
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
      ...tie,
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
    /** Lets go of the output of the child that has ended: it may say more until the next one starts. */
    let letGo = () => {};

    /** Any line of a child, also one that is read after its exit. */
    const heed = (line: string) => {
      if (!fullQueryWorked && MARGIN_REFUSED.test(line)) fields = FIELDS_WITHOUT_MARGIN;
    };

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
      ledger?.sample();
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

    /** Without a sample yet, setpriv has refused or could not be started: from now on without it. */
    const giveUpTie = () => {
      tie = [];
      failed("cannot be tied to DeckTerm's process; it is started without that");
    };

    function launch(): void {
      restartTimer = null;
      if (stopped) return;
      letGo();
      const isTied = tie.length > 0;
      let started: NvidiaSmiChild;
      try {
        started = spawn(argv(), CHILD_OPTIONS);
      } catch (error) {
        ledger?.readerEnded(true);
        // A program that is there and may not be run is no child that ends: the start itself throws.
        if (isTied && !SHORTAGES.includes((error as { code?: unknown } | null)?.code)) giveUpTie();
        else failed("cannot start");
        return;
      }
      ledger?.readerStarted(started.pid ?? null);
      child = started;
      unsure = true;
      firstSampleAtMs = null;
      const reader = started.stdout.getReader();
      letGo = () => void reader.cancel().catch(() => {});
      let ended = false;
      readLines(
        reader,
        (line) => {
          heed(line);
          if (!ended) takeLine(line);
        },
        () => {
          dropped++;
        },
      ).then(heed, () => {
        // A broken pipe: the exit below says what happened.
      });
      const onExit = (code: unknown) => {
        ended = true;
        child = null;
        // Perhaps only some of the cards: half a sample is not delivered.
        cancelSampleTimer();
        sample = [];
        ledger?.readerEnded(!stopped);
        if (stopped) {
          letGo();
          return;
        }
        if (isTied && firstSampleAtMs === null && NOT_TIED.includes(code)) {
          giveUpTie();
          return;
        }
        failed("exited");
      };
      gone = new Promise((resolve) => {
        started.exited.then(
          (code) => {
            onExit(code);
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
        else letGo();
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
    /** The newest short run, as it is counted. */
    let asked: HostOneRead | undefined;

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

    /** One short run of the program: what answerIn finds in its lines, when it ended well. */
    async function ask<T>(answerIn: (lines: string[]) => T, ...args: string[]): Promise<T> {
      if (stopped) throw new ListFailure("stopped");
      const read = ledger?.begin("card-list");
      asked = read;
      let started: NvidiaSmiChild;
      try {
        started = spawn([binary, ...args], CHILD_OPTIONS);
      } catch {
        read?.end("failed");
        throw new ListFailure("cannot start");
      }
      child = started;
      const ended: Promise<void> = new Promise((resolve) => {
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
      gone = ended;
      const lines: string[] = [];
      let tooLong = false;
      const reader = started.stdout.getReader();
      const output = readLines(
        reader,
        (line) => lines.push(line),
        () => {
          tooLong = true;
        },
      );
      // Looked at only after a good end; a pipe that breaks before is no surprise.
      output.catch(() => {});
      try {
        const rest = await withinLimit(
          started.exited.then((code) => {
            if (code !== 0) throw new ListFailure("exited");
            return output;
          }),
        );
        lines.push(rest);
      } catch (err) {
        // One that a stop ended is no failure; one that is still there stays open until it is gone.
        if (child !== started) read?.end(stopped ? "part" : "failed");
        else if (!stopped) {
          read?.gaveUp();
          kill(started, "SIGKILL");
        }
        void ended.then(() => read?.end(stopped ? "part" : "failed"));
        throw err;
      } finally {
        reader.cancel().catch(() => {});
      }
      try {
        if (tooLong) throw new ListFailure("unreadable answer");
        const answer = answerIn(lines);
        read?.end("whole");
        return answer;
      } catch (err) {
        read?.end(stopped ? "part" : "failed");
        throw err;
      }
    }

    const askPositions = () => ask(cardPositions, "--query-gpu=index,uuid", "--format=csv,noheader");

    async function readHolders(): Promise<HostHolders> {
      positions ??= await askPositions();
      const rows = await ask(
        cardProcesses,
        "--query-compute-apps=gpu_uuid,pid,used_memory,process_name",
        "--format=csv,noheader,nounits",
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
      const look = countedLook(system, ledger);
      // Behind a read from before a pause that is still going on: no process is read twice.
      const facts = reading.then(() => {
        if (stopped) throw new ListFailure("stopped");
        // Taken only here: the reader of the cards may have started again while the driver was asked.
        // A list that was given up before this began has failed: the next one checks as well.
        const check = unsure;
        if (!givenUp) unsure = false;
        return listHolders(known, look.system, listed, check);
      });
      reading = facts.then(
        (read) => {
          listed = read.listed;
          look.end(false);
        },
        () => look.end(true),
      );
      try {
        const { list } = await withinLimit(facts);
        return { atMs, list };
      } catch (err) {
        givenUp = true;
        look.gaveUp();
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
        // Also one whose program had ended while its last lines were waited for.
        asked?.end("part");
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
