// What the host monitor reads, counted
// (design: docs/plans/2026-12-24-host-monitor-reads-design.md).
//
// One ledger per monitor is handed to every reader, and a read is counted where it is
// made. It has the counts since the monitor started, and those of the reads that ended
// since the last sample was written, minute by minute: the store writes these with the
// next sample. Nothing here reads anything, and nobody who looks changes a count.
//
// Beside it: the names of the counts in the history, the counts of a window made from
// its rows, and the list of pauses.

import type { HostPauseSpan, HostRead, HostReadKind, HostReadsWindow } from "./host-monitor-types";

/** Every kind and who is asked for it, in the order in which they are told. */
export const HOST_READ_SOURCES: Readonly<Record<HostReadKind, HostRead["of"]>> = {
  cards: "driver",
  "card-list": "driver",
  processes: "files",
  engines: "engine",
  records: "files",
  server: "files",
  flows: "files",
  volumes: "files",
  groups: "files",
  health: "files",
  "pause-file": "files",
};
export const HOST_READ_KINDS = Object.keys(HOST_READ_SOURCES) as readonly HostReadKind[];

// ------------------------------------------------------------------ the ledger

/** part: something of it did not come. missing: this server has no such thing. */
export type HostReadOutcome = "whole" | "part" | "failed" | "missing";

/** A read that has begun. After its end nothing that is said of it counts. */
export type HostOneRead = {
  /**
   * Its time limit is over, but it has not come back: it counts as failed now, with the
   * time it had, and stays open until its end.
   */
  gaveUp(): void;
  /** It came back. files: how many it opened, where that is counted. */
  end(outcome: HostReadOutcome, files?: number): void;
};

/** What a reader needs of the ledger. Without one a reader counts nothing. */
export type HostReadsLedger = {
  /** One read begins. */
  begin(kind: HostReadKind): HostOneRead;
  /** The cards' program delivered one sample. */
  sample(): void;
  /** That program was started. */
  readerStarted(pid: number | null): void;
  /** It has ended, or could not be started; failed: nobody had asked it to end. */
  readerEnded(failed: boolean): void;
};

/** One kind since the monitor started. */
export type HostReadCount = {
  times: number;
  failures: number;
  totalMs: number;
  longestMs: number;
  files: number;
  lastAtMs: number | null;
  /** The first failure since the last read that was none. */
  failingSinceMs: number | null;
  /** How the newest one ended. */
  lastOutcome: HostReadOutcome | null;
  /** Those that have begun and have not come back. */
  open: number;
};

/** The reads of one minute that go into the history under one key. */
export type HostReadRow = {
  /** The start of the minute in which they ended, in seconds. */
  atS: number;
  key: string;
  count: number;
  total: number;
  max: number;
};

/** The ledger as the monitor has it. */
export type HostReadsCounts = HostReadsLedger & {
  /** The monitor starts: from now on it counts anew. What is still open stays open. */
  restart(): void;
  sinceMs(): number;
  of(kind: HostReadKind): HostReadCount;
  /** The cards' program that runs now, and how often one was started. */
  reader(): { pid: number | null; startedAtMs: number | null; starts: number };
  /** What the history does not have yet; written() says that it has. */
  unwritten(): HostReadRow[];
  written(): void;
};

/**
 * So many minutes wait for a history that cannot be written. The oldest go as a whole, the
 * reads of the server with them, by which the history knows when was counted.
 */
const MAX_UNWRITTEN_MINUTES = 60;

const NO_COUNT: Omit<HostReadCount, "open"> = {
  times: 0,
  failures: 0,
  totalMs: 0,
  longestMs: 0,
  files: 0,
  lastAtMs: null,
  failingSinceMs: null,
  lastOutcome: null,
};

export function createHostReadsLedger({
  now = Date.now,
  clock = () => performance.now(),
}: {
  /** The time of day, by which the reads are told and written down. */
  now?: () => number;
  /** For how long a read takes: a clock that nobody sets. */
  clock?: () => number;
} = {}): HostReadsCounts {
  let sinceMs = now();
  const counts = new Map(HOST_READ_KINDS.map((kind): [HostReadKind, HostReadCount] => [kind, { ...NO_COUNT, open: 0 }]));
  const countOf = (kind: HostReadKind) => counts.get(kind)!;
  let reader: { pid: number | null; startedAtMs: number | null; starts: number } = {
    pid: null,
    startedAtMs: null,
    starts: 0,
  };
  /** By minute and by key. */
  const unwritten = new Map<number, Map<string, HostReadRow>>();

  function note(key: string, value: number): void {
    const atS = Math.floor(now() / 60_000) * 60;
    let rows = unwritten.get(atS);
    if (!rows) {
      unwritten.set(atS, (rows = new Map()));
      for (const oldest of unwritten.keys()) {
        if (unwritten.size <= MAX_UNWRITTEN_MINUTES) break;
        unwritten.delete(oldest);
      }
    }
    const row = rows.get(key);
    if (row) {
      row.count++;
      row.total += value;
      row.max = Math.max(row.max, value);
    } else {
      rows.set(key, { atS, key, count: 1, total: value, max: value });
    }
  }

  function failed(kind: HostReadKind): void {
    const count = countOf(kind);
    count.failures++;
    count.failingSinceMs ??= now();
    count.lastOutcome = "failed";
    note(failedSeries(kind), 1);
  }

  function take(kind: HostReadKind, outcome: HostReadOutcome, ms: number): void {
    const count = countOf(kind);
    count.times++;
    count.totalMs += ms;
    count.longestMs = Math.max(count.longestMs, ms);
    count.lastAtMs = now();
    note(readSeries(kind), ms);
    if (outcome === "failed") return failed(kind);
    count.failingSinceMs = null;
    count.lastOutcome = outcome;
  }

  return {
    begin(kind) {
      const startMs = clock();
      countOf(kind).open++;
      let counted = false;
      let ended = false;
      const settle = (outcome: HostReadOutcome) => {
        if (counted) return;
        counted = true;
        take(kind, outcome, Math.max(0, clock() - startMs));
      };
      return {
        gaveUp() {
          settle("failed");
        },
        end(outcome, files) {
          if (ended) return;
          ended = true;
          countOf(kind).open--;
          settle(outcome);
          // Also of one that was given up: they were opened all the same.
          if (files === undefined) return;
          countOf(kind).files += files;
          note(READ_FILES_SERIES, files);
        },
      };
    },

    sample() {
      take("cards", "whole", 0);
    },

    readerStarted(pid) {
      reader = { pid, startedAtMs: now(), starts: reader.starts + 1 };
      note(READER_STARTS_SERIES, 1);
    },

    readerEnded(hasFailed) {
      reader = { ...reader, pid: null, startedAtMs: null };
      if (hasFailed) failed("cards");
    },

    restart() {
      sinceMs = now();
      for (const count of counts.values()) Object.assign(count, NO_COUNT);
      reader = { ...reader, starts: 0 };
    },

    sinceMs: () => sinceMs,
    of: (kind) => ({ ...countOf(kind) }),
    reader: () => ({ ...reader }),
    unwritten: () => [...unwritten.values()].flatMap((rows) => [...rows.values()]),
    written: () => unwritten.clear(),
  };
}

// ---------------------------------------------------------- the counts in the history

/** One value per read: its milliseconds. */
export const readSeries = (kind: HostReadKind) => `reads.${kind}`;
/** One value per read that failed. */
export const failedSeries = (kind: HostReadKind) => `reads.${kind}.failed`;
/** The files that each pass over the processes opened. */
export const READ_FILES_SERIES = "reads.processes.files";
/** One value per start of the cards' program. */
export const READER_STARTS_SERIES = "reads.cards.starts";

/** Every series that a read can be counted in: a fixed list, so the store lets them in beside its limit. */
export const HOST_READ_SERIES: ReadonlySet<string> = new Set([
  ...HOST_READ_KINDS.flatMap((kind) => [readSeries(kind), failedSeries(kind)]),
  READ_FILES_SERIES,
  READER_STARTS_SERIES,
]);

/** What the rows of one series add up to. */
export type HostReadSum = { count: number; total: number; max: number };
const NO_READS: HostReadSum = { count: 0, total: 0, max: 0 };

/** Two decimals are finer than any of these figures is. */
export const tidyMs = (value: number) => Math.round(value * 100) / 100;

/**
 * The counts of a window from the sums of its rows. known: the monitor counted in it. Then a
 * series without a row is a real zero, else nobody knows.
 */
export function countsOfWindow(
  sums: ReadonlyMap<string, HostReadSum>,
  known: boolean,
): Pick<HostReadsWindow, "reads" | "readerStarts"> {
  const sumOf = (key: string) => sums.get(key) ?? NO_READS;
  const told = (value: number) => (known ? tidyMs(value) : null);
  return {
    reads: HOST_READ_KINDS.map((kind) => {
      const own = sumOf(readSeries(kind));
      // How long the cards' program takes for a sample is not seen.
      const hasTime = kind !== "cards";
      return {
        kind,
        of: HOST_READ_SOURCES[kind],
        times: told(own.count),
        failures: told(sumOf(failedSeries(kind)).count),
        totalMs: hasTime ? told(own.total) : null,
        longestMs: hasTime ? told(own.max) : null,
        files: kind === "processes" ? told(sumOf(READ_FILES_SERIES).total) : null,
      };
    }),
    readerStarts: told(sumOf(READER_STARTS_SERIES).count),
  };
}

// ------------------------------------------------------------------- the pauses

/** The pauses that are kept: the newest of the last 30 days. */
export const MAX_PAUSES = 200;
const PAUSES_KEEP_MS = 30 * 86_400_000;

type PausedBy = HostPauseSpan["by"];

export type HostPauses = {
  /** A pause is asked for; nothing changes while one of this cause goes on. */
  begin(by: PausedBy, atMs: number): boolean;
  /** The one of this cause that goes on is in force. */
  inForce(by: PausedBy, atMs: number): boolean;
  /** It ends; unseen: it had ended before atMs, and nobody saw when. */
  end(by: PausedBy, atMs: number, unseen?: boolean): boolean;
  /** The newest ones, the newest first. */
  newest(most: number, nowMs: number): HostPauseSpan[];
  /** Those that touch a stretch, the oldest first; cut: there may have been more, which are not kept. */
  touching(fromMs: number, toMs: number, nowMs: number): { pauses: HostPauseSpan[]; cut: boolean };
  /** The list as it is kept. */
  text(): string;
};

const isTime = (value: unknown): value is number => Number.isFinite(value);
const isTimeOrNull = (value: unknown): value is number | null => value === null || isTime(value);

/** One entry of a saved list, field by field; null when it does not fit. */
function pauseOf(saved: any): HostPauseSpan | null {
  if (typeof saved !== "object" || saved === null) return null;
  const { by, askedMs, stoppedMs, endedMs, endUnseen } = saved;
  const fits =
    (by === "switch" || by === "file") &&
    isTime(askedMs) &&
    isTimeOrNull(stoppedMs) &&
    isTimeOrNull(endedMs) &&
    typeof endUnseen === "boolean";
  return fits ? { by, askedMs, stoppedMs, endedMs, endUnseen } : null;
}

/** The list of pauses. saved: as text() gave it, or null when there is none; throws when that is no JSON. */
export function createHostPauses(saved: string | null, nowMs: number): HostPauses {
  const read: unknown = saved === null ? [] : JSON.parse(saved);
  /** The oldest first. */
  let list = (Array.isArray(read) ? read : []).map(pauseOf).filter((pause) => pause !== null);

  const goingOn = (by: PausedBy) => list.findLast((pause) => pause.by === by && pause.endedMs === null);

  /** One that goes on is never forgotten, however old it is. */
  function forgetOld(nowMs: number): void {
    list = list.filter(({ endedMs }) => endedMs === null || endedMs >= nowMs - PAUSES_KEEP_MS);
    let tooMany = list.length - MAX_PAUSES;
    if (tooMany > 0) list = list.filter(({ endedMs }) => endedMs === null || tooMany-- <= 0);
  }

  forgetOld(nowMs);

  return {
    begin(by, atMs) {
      if (goingOn(by)) return false;
      list.push({ by, askedMs: atMs, stoppedMs: null, endedMs: null, endUnseen: false });
      forgetOld(atMs);
      return true;
    },

    inForce(by, atMs) {
      const pause = goingOn(by);
      if (!pause || pause.stoppedMs !== null) return false;
      pause.stoppedMs = atMs;
      return true;
    },

    end(by, atMs, unseen = false) {
      const pause = goingOn(by);
      if (!pause) return false;
      pause.endedMs = atMs;
      pause.endUnseen = unseen;
      return true;
    },

    newest(most, atMs) {
      forgetOld(atMs);
      return list
        .slice(-most)
        .reverse()
        .map((pause) => ({ ...pause }));
    },

    touching(fromMs, toMs, atMs) {
      forgetOld(atMs);
      const pauses = list.filter(({ askedMs, endedMs }) => askedMs < toMs && (endedMs ?? Infinity) > fromMs);
      // The first that has ended: before it others may have been forgotten.
      const oldest = list.find(({ endedMs }) => endedMs !== null);
      const full = list.length >= MAX_PAUSES && oldest !== undefined && fromMs < oldest.askedMs;
      return { pauses: pauses.map((pause) => ({ ...pause })), cut: full || fromMs < atMs - PAUSES_KEEP_MS };
    },

    text: () => JSON.stringify(list),
  };
}
