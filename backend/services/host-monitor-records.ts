// A run's own record: what a harness that starts engine runs wrote down about each of
// them (design: docs/plans/2026-12-23-host-monitor-records-design.md).
//
// One named folder is read, with its sub-folders, and of every record only the keys in
// recordIn: a record can hold a command line, and a command line can carry a key. Its
// words are text that somebody else wrote: they are cleaned and cut here.
//
// Nothing is written and no link is followed. Nothing here throws: what cannot be read
// is missing, and the answer says that something is.

import { createHash } from "node:crypto";
import { constants } from "node:fs";
import { lstat, open, readdir, realpath } from "node:fs/promises";
import { join, relative, sep } from "node:path";
import type { HostReadOutcome, HostReadsLedger } from "./host-monitor-reads";
import type { HostRecordedRun, HostRun, HostRunRecord, HostRunRecordsState } from "./host-monitor-types";

/** How often the folder is read through, or with every sample when those are rarer. */
export const RECORDS_EVERY_MS = 60_000;

const RECORD_FILE = "run.json";
/** A record's folder lies at most so many folders below the named one. */
const MAX_DEPTH = 3;
/** Folders looked at in one pass, the named one among them, and records that are kept. */
const MAX_FOLDERS = 4_000;
const MAX_RECORDS = 2_000;
const MAX_FILE_BYTES = 256 * 1024;
/** A folder on a server that does not answer can take for ever. */
export const ANSWER_WAIT_MS = 2_000;
/** While so many reads hang nothing else is asked: each of them holds a worker of the process. */
const MAX_HANGING = 64;
const FOLDERS_AT_ONCE = 16;

const MAX_LABEL_CHARS = 80;
const MAX_KIND_CHARS = 24;
const MAX_AXIS_CHARS = 60;
const MAX_REMARK_CHARS = 160;
const MAX_REMARKS = 3;
const MAX_NUMBERS = 12;
/** No figure of a run is larger, on either side of zero; what is, is a mistake and would only break a page. */
const MAX_NUMBER_SIZE = 1e15;
const NUMBER_NAME = /^[A-Za-z][A-Za-z0-9_.-]{0,39}$/;
/** What names a container for certain: the beginning of its id that is commonly shown, or more. */
const SHORT_ID_CHARS = 12;
const CONTAINER_ID = /^[0-9a-f]{12,64}$/;

/** A time that lies before this, or further ahead than clocks differ, is a mistake. */
const EARLIEST_MS = Date.UTC(2000, 0, 1);
const MOST_AHEAD_MS = 24 * 60 * 60_000;
/** With its zone: without one nobody knows which moment it is. */
const ISO_TIME = /^(\d{4}-\d\d-\d\d)T\d\d:\d\d(:\d\d(\.\d+)?)?(Z|[+-]\d\d:\d\d)$/;

export type RunRecordsReader = {
  /** Reads the folder through; while a pass goes on, that one is waited for. */
  read(): Promise<void>;
  /** Ends the pass that goes on: it reads nothing more and changes nothing. What was known stays. */
  end(): void;
  /** The record that names this run's container. */
  recordOf(run: Pick<HostRun, "id" | "kind">): HostRunRecord | null;
  /** The records that overlap a range by their own times, newest first; whether the monitor saw their runs is not known here. */
  recordedIn(fromS: number, toS: number): HostRecordedRun[];
  state(): HostRunRecordsState;
};

/** What is in a folder. A link is neither a folder nor a file. */
export type FolderEntry = { name: string; kind: "folder" | "file" | "other" };
/** A file's text, and a stamp that is another one after every change of the file. */
export type RecordFile = { text: string; stamp: string };
/** Not there, which is an answer; null: it could not be read. */
type Missing = "missing";

/** The system sets this time itself, also when a file with an older date is moved in. */
const stampOf = ({ size, ctimeMs }: { size: number; ctimeMs: number }) => `${size} ${ctimeMs}`;

export async function listFolder(path: string): Promise<FolderEntry[]> {
  const entries = await readdir(path, { withFileTypes: true });
  return entries.map((entry) => ({
    name: entry.name,
    kind: entry.isDirectory() ? "folder" : entry.isFile() ? "file" : "other",
  }));
}

/** The stamp of a plain file, or null when it is something else. */
export async function statFile(path: string): Promise<string | null> {
  const stat = await lstat(path);
  return stat.isFile() ? stampOf(stat) : null;
}

/** A plain file as a whole, or null when it is something else, is larger or grew meanwhile. */
export async function readRecordFile(path: string, maxBytes: number): Promise<RecordFile | null> {
  // Without waiting for a writer, if it has become a pipe meanwhile.
  const file = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const stat = await file.stat();
    if (!stat.isFile() || stat.size > maxBytes) return null;
    // One byte more than it had tells whether it has grown since.
    const bytes = Buffer.alloc(stat.size + 1);
    let length = 0;
    while (length < bytes.length) {
      const { bytesRead } = await file.read(bytes, length, bytes.length - length, length);
      if (bytesRead === 0) break;
      length += bytesRead;
    }
    // Of a file that grew this is only the start, which may parse all the same.
    if (length > stat.size) return null;
    return { text: bytes.toString("utf8", 0, length), stamp: stampOf(stat) };
  } finally {
    await file.close();
  }
}

/** A text as it may be told: no control characters, not too long; null when nothing is left. */
export function wordsOf(value: unknown, mostChars: number): string | null {
  if (typeof value !== "string") return null;
  const clean = value.replace(/[\p{Cc}\p{Cf}\u2028\u2029]/gu, "").trim();
  return [...clean].slice(0, mostChars).join("").trimEnd() || null;
}

/** The first few texts of a list. */
function remarksOf(value: unknown): string[] {
  const remarks: string[] = [];
  for (const each of Array.isArray(value) ? value : []) {
    if (remarks.length === MAX_REMARKS) break;
    const words = wordsOf(each, MAX_REMARK_CHARS);
    if (words !== null) remarks.push(words);
  }
  return remarks;
}

function numbersOf(value: unknown): HostRunRecord["numbers"] {
  return Object.entries(value ?? {})
    .filter(
      ([name, number]) => NUMBER_NAME.test(name) && Number.isFinite(number) && Math.abs(number) <= MAX_NUMBER_SIZE,
    )
    .slice(0, MAX_NUMBERS)
    .map(([name, number]) => ({ name, value: number as number }));
}

/** A time as "2030-01-01T10:00:00Z" in milliseconds since the epoch, or null. */
export function timeOf(value: unknown): number | null {
  const day = typeof value === "string" && ISO_TIME.exec(value)?.[1];
  if (!day) return null;
  // The 31st of February is no error to the parser, but another day.
  const midnight = new Date(`${day}T00:00:00Z`);
  const ms = Number.isFinite(midnight.getTime()) && midnight.toISOString().startsWith(day) ? Date.parse(value as string) : NaN;
  return Number.isFinite(ms) ? ms : null;
}

type Times = {
  /** When the run started and ended, in milliseconds since the epoch; null where that is not known. */
  startedMs: number | null;
  endedMs: number | null;
};

/** The times of a record that are believed: without one that cannot be right, and without both of a pair that cannot. */
function believedTimes({ startedMs, endedMs }: Times, nowMs: number): Times {
  // First of all: of two that contradict each other nobody knows which one is wrong.
  if (startedMs !== null && endedMs !== null && endedMs < startedMs) return { startedMs: null, endedMs: null };
  const believed = (ms: number | null) => (ms === null || ms < EARLIEST_MS || ms > nowMs + MOST_AHEAD_MS ? null : ms);
  return { startedMs: believed(startedMs), endedMs: believed(endedMs) };
}

/**
 * Those that overlap a range, the one that started last first. One with a single time is a
 * moment, one without any is in no range. Of several for one container only the one that
 * started last counts, whether it is in the range or not; one without a container is never
 * dropped for another.
 */
export function overlapping(all: HostRecordedRun[], fromS: number, toS: number): HostRecordedRun[] {
  const beganAtS = (run: HostRecordedRun) => (run.startedAtS ?? run.endedAtS)!;
  const seen = new Set<string>();
  return all
    .filter(({ startedAtS, endedAtS }) => startedAtS !== null || endedAtS !== null)
    .sort((a, b) => beganAtS(b) - beganAtS(a))
    .filter((run) => {
      if (run.container !== null) {
        if (seen.has(run.container)) return false;
        seen.add(run.container);
      }
      return beganAtS(run) <= toS && (run.endedAtS ?? run.startedAtS!) >= fromS;
    });
}

const containerIdOf = (value: unknown) => (typeof value === "string" && CONTAINER_ID.test(value) ? value : null);

/** Its times are kept as the record says them: whether they are believed depends on the moment. */
type Found = Times & {
  containerId: string | null;
  /** Null only for one of too many: then it is known that the file need not be read. */
  record: HostRunRecord | null;
};

/** What is read of a record's file; null when it is no whole record. */
function recordIn(text: string): Found | null {
  let file: Record<string, unknown>;
  try {
    file = JSON.parse(text);
  } catch {
    return null;
  }
  if (typeof file !== "object" || file === null || Array.isArray(file)) return null;
  const watch = file.watch as { container?: unknown } | null | undefined;
  const axis = wordsOf(file.axis, MAX_AXIS_CHARS);
  const value = Number.isFinite(file.value) ? String(file.value) : file.value;
  return {
    containerId: containerIdOf(file.container_id) ?? containerIdOf(watch?.container),
    startedMs: timeOf(file.started_at),
    endedMs: timeOf(file.ended_at),
    record: {
      label: wordsOf(file.label, MAX_LABEL_CHARS),
      kind: wordsOf(file.kind, MAX_KIND_CHARS),
      final: file.state === "final",
      valid: typeof file.valid === "boolean" ? file.valid : null,
      why: remarksOf(file.why),
      marks: remarksOf(file.marks),
      axis,
      value: axis === null ? null : wordsOf(value, MAX_AXIS_CHARS),
      // A change that is there and null: nothing was changed.
      reference: axis !== null && (file.change === null || file.reference === true),
      numbers: numbersOf(file.numbers),
    },
  };
}

/**
 * What was asked and has not come back yet, and which paths of it were given up. For the
 * process and not for one reader: a stop ends no read that hangs, and the reader of the
 * next start must not ask the same again.
 */
const underWay = new Map<string, Promise<unknown>>();
const hanging = new Set<string>();

/**
 * One pass: was something there that could not be read, was it told to end, and did the named
 * folder itself not come, because it is not there or cannot be listed? late: what it gave up
 * and what may still hang.
 */
type Turn = { incomplete: boolean; over: boolean; noRoot: "missing" | "failed" | null; late: Array<Promise<unknown>> };
/** A record that was read. final: its file is never opened again. */
type Known = Found & { final: boolean; stamp: string };

/** At most so many of these folders, the last by name: names often begin with a date or a number. */
function lastOf(turn: Turn, folders: string[], most: number): string[] {
  if (folders.length <= most) return folders;
  turn.incomplete = true;
  return folders.sort().reverse().slice(0, most);
}

/**
 * Reads the records below a folder. Every read is given up after two seconds, and one that
 * has not answered is not asked again before it did, by no other reader either. What cannot
 * be read in one pass stays as it was known, unless the named folder itself cannot be listed.
 */
export function createRunRecordsReader({
  root,
  now = Date.now,
  listFolder: list = listFolder,
  statFile: stat = statFile,
  readFile = readRecordFile,
  realPath = realpath,
  setTimer = (fn, ms) => {
    const timer = setTimeout(fn, ms);
    timer.unref();
    return timer;
  },
  clearTimer = (timer) => clearTimeout(timer as ReturnType<typeof setTimeout>),
  ledger,
}: {
  /** The named folder; it may be a link itself. */
  root: string;
  now?: () => number;
  listFolder?: (path: string) => Promise<FolderEntry[]>;
  statFile?: (path: string) => Promise<string | null>;
  readFile?: (path: string, maxBytes: number) => Promise<RecordFile | null>;
  /** Where a folder really lies, every link on the way followed. */
  realPath?: (path: string) => Promise<string>;
  setTimer?: (fn: () => void, ms: number) => unknown;
  clearTimer?: (timer: unknown) => void;
  /** Where every pass is counted. */
  ledger?: HostReadsLedger;
}): RunRecordsReader {
  /** By the folder of each, as a path below the named one. */
  let known = new Map<string, Known>();
  /** Those that name a container, by the beginning of its id; the one that started last comes first. */
  let byContainer = new Map<string, Known[]>();
  let state: HostRunRecordsState = { readAtS: null, incomplete: false };
  let current: { turn: Turn; reading: Promise<void> } | null = null;

  /** Null: it failed, did not answer in time, or is not asked. */
  function ask<T>(turn: Turn, what: string, path: string, work: (path: string) => Promise<T | null>): Promise<T | Missing | null> {
    const whole = join(root, path);
    if (turn.over || hanging.has(whole) || hanging.size >= MAX_HANGING) return Promise.resolve(null);
    const key = `${what} ${whole}`;
    let answer = underWay.get(key) as Promise<T | Missing | null> | undefined;
    if (!answer) {
      answer = (async () => work(whole))()
        .catch((err: { code?: unknown } | null) => (err?.code === "ENOENT" || err?.code === "ENOTDIR" ? "missing" : null))
        .then((came) => {
          underWay.delete(key);
          hanging.delete(whole);
          return came;
        });
      underWay.set(key, answer);
    }
    const asked = answer;
    return new Promise((resolve) => {
      const timer = setTimer(() => {
        if (underWay.get(key) === asked) {
          hanging.add(whole);
          turn.late.push(asked);
        }
        resolve(null);
      }, ANSWER_WAIT_MS);
      void asked.then((came) => {
        clearTimer(timer);
        resolve(came);
      });
    });
  }

  /** Does it really lie in the named folder? A folder above it may have become a link since it was listed. */
  async function liesBelow(folder: string): Promise<boolean> {
    const top = await realPath(root);
    const way = relative(top, await realPath(join(root, folder)));
    return way !== ".." && !way.startsWith(`..${sep}`);
  }

  /** Reads one record; before: what was known of it. */
  async function readRecord(turn: Turn, next: Map<string, Known>, folder: string, before: Known | undefined): Promise<void> {
    // Both in one, with one limit: the shorter the time between them, the better.
    const file = await ask<RecordFile | Missing>(turn, "read", join(folder, RECORD_FILE), async (path) => {
      if (!(await liesBelow(folder))) return "missing";
      return turn.over ? null : readFile(path, MAX_FILE_BYTES);
    });
    if (file === "missing") return;
    const found = file && recordIn(file.text);
    if (found) next.set(folder, { ...found, final: found.record!.final, stamp: file.stamp });
    else {
      turn.incomplete = true;
      if (before) next.set(folder, before);
    }
  }

  /** Looks at one folder; the answer: the folders in it that may hold records. */
  async function lookAt(turn: Turn, next: Map<string, Known>, folder: string): Promise<string[]> {
    const before = known.get(folder);
    const isRoot = folder === "";
    if (before?.final && !isRoot) {
      // It is still in the list of the folder above, and that is all there is to know.
      next.set(folder, before);
      return [];
    }
    if (before && !before.final) {
      const stamp = await ask(turn, "stat", join(folder, RECORD_FILE), async (path) => (await stat(path)) ?? "missing");
      if (stamp === null) turn.incomplete = true;
      if (stamp === null || stamp === before.stamp) next.set(folder, before);
      else if (stamp !== "missing") await readRecord(turn, next, folder, before);
      if (stamp !== "missing") return [];
    }
    const entries = await ask(turn, "list", folder, list);
    if (entries === null || entries === "missing") {
      // A folder that went since the list of the one above was made is no failure.
      if (entries === null || isRoot) turn.incomplete = true;
      if (isRoot) turn.noRoot = entries ?? "failed";
      if (entries === null && !isRoot) {
        for (const [each, record] of known) if (each.startsWith(`${folder}/`)) next.set(each, record);
      }
      return [];
    }
    const record = entries.find(({ name }) => name === RECORD_FILE);
    if (!record) return entries.flatMap(({ name, kind }) => (kind === "folder" ? join(folder, name) : []));
    if (before?.final) next.set(folder, before);
    else if (record.kind === "file") await readRecord(turn, next, folder, undefined);
    return [];
  }

  /**
   * The records of a pass, those that started last first and those without a time that is
   * believed at the end; of too many the others lose their words.
   */
  function inOrder(turn: Turn, found: Map<string, Known>, nowMs: number): Array<[string, Known]> {
    const all = [...found]
      .map(([folder, each]) => {
        const { startedMs, endedMs } = believedTimes(each, nowMs);
        // The end says about when it was where no start is known.
        return { folder, each, atMs: startedMs ?? endedMs ?? -Infinity };
      })
      .sort((a, b) => b.atMs - a.atMs || (a.folder < b.folder ? 1 : -1));
    if (all.length > MAX_RECORDS) turn.incomplete = true;
    return all.flatMap(({ folder, each }, place): Array<[string, Known]> => {
      if (place >= MAX_RECORDS) return [[folder, { ...each, containerId: null, record: null }]];
      if (each.record) return [[folder, each]];
      // It has a place again: the next pass reads it.
      turn.incomplete = true;
      return [];
    });
  }

  async function pass(turn: Turn): Promise<void> {
    const atMs = now();
    const next = new Map<string, Known>();
    let left = MAX_FOLDERS;
    let level = [""];
    for (let depth = 0; level.length > 0; depth++) {
      const folders = level.sort().reverse();
      left -= folders.length;
      level = [];
      for (let at = 0; at < folders.length; at += FOLDERS_AT_ONCE) {
        const some = folders.slice(at, at + FOLDERS_AT_ONCE);
        const below = await Promise.all(some.map((folder) => lookAt(turn, next, folder)));
        if (turn.over) return;
        if (depth === MAX_DEPTH) continue;
        // Cut here already, so that folders of any size leave no more than can be looked at.
        for (const each of below) level = level.concat(lastOf(turn, each, left));
        level = lastOf(turn, level, left);
      }
    }
    known = new Map(inOrder(turn, next, atMs));
    byContainer = new Map();
    for (const each of known.values()) {
      const short = each.containerId?.slice(0, SHORT_ID_CHARS);
      if (short === undefined) continue;
      const same = byContainer.get(short);
      if (same) same.push(each);
      else byContainer.set(short, [each]);
    }
    state = { readAtS: Math.floor(atMs / 1000), incomplete: turn.incomplete };
  }

  /** How a pass that has returned is counted. One that was told to end is no failure. */
  function outcomeOf({ incomplete, over, noRoot }: Turn): HostReadOutcome {
    if (over) return "part";
    return noRoot ?? (incomplete ? "part" : "whole");
  }

  return {
    read() {
      if (current) return current.reading;
      const turn: Turn = { incomplete: false, over: false, noRoot: null, late: [] };
      const read = ledger?.begin("records");
      // Counted when it has returned, but open for as long as a file or a folder of it hangs.
      const count = (outcome: HostReadOutcome) => {
        if (turn.late.length === 0) return read?.end(outcome);
        read?.gaveUp(outcome);
        void Promise.all(turn.late).then(() => read?.end(outcome));
      };
      const reading = pass(turn)
        .catch((err) => {
          count(turn.over ? "part" : "failed");
          // What was known stays, as of the pass before, but it is no longer all there is.
          if (!turn.over) state = { ...state, incomplete: true };
          turn.over = true;
          throw err;
        })
        .finally(() => {
          count(outcomeOf(turn));
          if (current?.turn === turn) current = null;
        });
      current = { turn, reading };
      return reading;
    },

    end() {
      if (current) current.turn.over = true;
      current = null;
    },

    recordOf({ id, kind }) {
      // Behind a "#" stands which of several folders with this id it is.
      const container = kind === "container" ? /^c:([0-9a-f]+)(#|$)/.exec(id)?.[1] : undefined;
      if (container === undefined || container.length < SHORT_ID_CHARS) return null;
      const named = byContainer.get(container.slice(0, SHORT_ID_CHARS)) ?? [];
      return (
        named.find(({ containerId }) => containerId!.startsWith(container) || container.startsWith(containerId!))?.record ?? null
      );
    },

    recordedIn(fromS, toS) {
      const nowMs = now();
      const secondOf = (ms: number | null) => (ms === null ? null : Math.floor(ms / 1000));
      const all = [...known].flatMap(([folder, each]): HostRecordedRun[] => {
        if (!each.record) return [];
        const container = each.containerId?.slice(0, SHORT_ID_CHARS) ?? null;
        const { startedMs, endedMs } = believedTimes(each, nowMs);
        // Two kinds that cannot meet, whatever a record names as its container. Where it
        // lies is not told, only that it is the same place as before.
        const id = container
          ? `r:c:${container}`
          : `r:p:${createHash("sha256").update(folder).digest("hex").slice(0, SHORT_ID_CHARS)}`;
        return [{ id, startedAtS: secondOf(startedMs), endedAtS: secondOf(endedMs), container, record: each.record }];
      });
      return overlapping(all, fromS, toS);
    },

    state: () => state,
  };
}
