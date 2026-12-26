// What the host monitor reads, counted
// (design: docs/plans/2026-12-24-host-monitor-reads-design.md).
//
// One ledger per monitor is handed to every reader, and a read is counted where it is
// made. It has the counts since the monitor started, and those of the reads that ended
// since the last sample was written, minute by minute: the store writes these with the
// next sample. Nothing here reads anything, and nobody who looks changes a count.
// The rest of DeckTerm counts its reads of the machine here too (host-read-counter.ts).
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
  slot: "files",
  server: "files",
  flows: "files",
  volumes: "files",
  groups: "files",
  health: "files",
  "pause-file": "files",
  services: "helper",
  "service-actions": "helper",
  toolbar: "deckterm",
  "process-list": "deckterm",
  "self-check": "deckterm",
  "own-tmux": "deckterm",
  operators: "deckterm",
  "list-git": "deckterm",
};
export const HOST_READ_KINDS = Object.keys(HOST_READ_SOURCES) as readonly HostReadKind[];

// ------------------------------------------------------------------ the ledger

/** part: something of it did not come. missing: this server has no such thing. */
export type HostReadOutcome = "whole" | "part" | "failed" | "missing";

/** A read that has begun. After its end nothing that is said of it counts. */
export type HostOneRead = {
  /**
   * Its time limit is over, but it has not come back, as a whole or with a part of it: it
   * counts now, with the time it had, and stays open until its end. As failed, or as what
   * the rest of it brought.
   */
  gaveUp(as?: HostReadOutcome): void;
  /** It came back. files: how many it opened, where that is counted. */
  end(outcome: HostReadOutcome, files?: number): void;
};

/**
 * Several reads that ask the same of several. Each is counted for itself, but what they say
 * about the state of their kind they say together: it failed when one of them did.
 */
export type HostReadRound = {
  begin(): HostOneRead;
  /**
   * No more of them begin. The round is over when the last of them has come back or was given
   * up. One in which none began asked nothing, and says nothing about the state.
   */
  end(): void;
  /**
   * It is cut short, by a pause or by a newer round: what it still brings is counted and says
   * nothing about the state any more. What it said before stays said.
   */
  abandon(): void;
};

/** What a reader needs of the ledger. Without one a reader counts nothing. */
export type HostReadsLedger = {
  /** One read begins. */
  begin(kind: HostReadKind): HostOneRead;
  /** A round of them begins. */
  round(kind: HostReadKind): HostReadRound;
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
  /** The first failure since the last read, or the last round of them, that was none. */
  failingSinceMs: number | null;
  /** How the newest one ended, or the newest round. */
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
  /**
   * The turn of a sample in which nothing is read, as the host pauses: it notes only that reads
   * were counted now (OTHERS_COUNTED_SERIES). Once for such a sample, and never beside a read of
   * the server's own figures, which notes the same.
   */
  idleTick(): void;
  sinceMs(): number;
  of(kind: HostReadKind): HostReadCount;
  /** The cards' program that runs now, and how often one was started. */
  reader(): { pid: number | null; startedAtMs: number | null; starts: number };
  /** What the history does not have yet; written() says that it has. */
  unwritten(): HostReadRow[];
  written(): void;
  /** From now on this is called whenever a read has come back, also one that was given up before. */
  whenOneEnds(tell: () => void): void;
};

/** The outcomes of a round's reads: the last of these that is among them is the round's. */
const WORST_LAST: readonly HostReadOutcome[] = ["whole", "missing", "part", "failed"];

/**
 * So many minutes wait for a history that cannot be written. The oldest go as a whole, with
 * all by which the history knows when was counted: the reads of the server, which go on while
 * a person's switch pauses the cards, and the mark of each sample, which goes on in the
 * host's pause too, when the server is not read.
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
  // Not looked at before somebody asks: whoever builds a monitor may not have its clock yet.
  let sinceMs: number | null = null;
  const counts = new Map(HOST_READ_KINDS.map((kind): [HostReadKind, HostReadCount] => [kind, { ...NO_COUNT, open: 0 }]));
  const countOf = (kind: HostReadKind) => counts.get(kind)!;
  let reader: { pid: number | null; startedAtMs: number | null; starts: number } = {
    pid: null,
    startedAtMs: null,
    starts: 0,
  };
  /** By minute and by key. */
  const unwritten = new Map<number, Map<string, HostReadRow>>();
  let rounds = 0;
  /** The newest round of a kind that has said something about its state. */
  const newestRound = new Map<HostReadKind, number>();
  let tellEnd = () => {};

  // The moment of an outcome is taken once and handed to all that is written of it: a minute
  // that ends meanwhile must not part a read from its failure or its files.
  function note(key: string, value: number, atMs: number): void {
    const atS = Math.floor(atMs / 60_000) * 60;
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

  function countFailure(kind: HostReadKind, atMs: number): void {
    countOf(kind).failures++;
    note(failedSeries(kind), 1, atMs);
  }

  function take(kind: HostReadKind, outcome: HostReadOutcome, ms: number, atMs: number): void {
    const count = countOf(kind);
    count.times++;
    count.totalMs += ms;
    count.longestMs = Math.max(count.longestMs, ms);
    count.lastAtMs = atMs;
    note(readSeries(kind), ms, atMs);
    if (kind === "server") note(OTHERS_COUNTED_SERIES, 1, atMs);
    if (outcome === "failed") countFailure(kind, atMs);
  }

  /** What the newest read of a kind, or the newest round of them, says about its state. */
  function judge(kind: HostReadKind, outcome: HostReadOutcome, atMs: number): void {
    const count = countOf(kind);
    count.lastOutcome = outcome;
    count.failingSinceMs = outcome === "failed" ? (count.failingSinceMs ?? atMs) : null;
  }

  /** came: it is counted, how and when. */
  function beginOne(kind: HostReadKind, came: (outcome: HostReadOutcome, atMs: number) => void): HostOneRead {
    const startMs = clock();
    countOf(kind).open++;
    let counted = false;
    let ended = false;
    const settle = (outcome: HostReadOutcome, atMs: number) => {
      if (counted) return;
      counted = true;
      take(kind, outcome, Math.max(0, clock() - startMs), atMs);
      came(outcome, atMs);
    };
    return {
      gaveUp(as = "failed") {
        settle(as, now());
      },
      end(outcome, files) {
        if (ended) return;
        ended = true;
        countOf(kind).open--;
        const atMs = now();
        settle(outcome, atMs);
        // Also of one that was given up: they were opened all the same.
        if (files !== undefined) {
          countOf(kind).files += files;
          note(READ_FILES_SERIES, files, atMs);
        }
        tellEnd();
      },
    };
  }

  return {
    begin: (kind) => beginOne(kind, (outcome, atMs) => judge(kind, outcome, atMs)),

    round(kind) {
      const place = ++rounds;
      let left = 0;
      let hasAsked = false;
      let isOver = false;
      let worst: HostReadOutcome = "whole";
      let isCut = false;
      const say = (atMs: number) => {
        // What is left of an earlier round says nothing about now, and neither does one that was cut short.
        if (isCut || place < (newestRound.get(kind) ?? 0)) return;
        newestRound.set(kind, place);
        judge(kind, worst, atMs);
      };
      const came = (outcome: HostReadOutcome, atMs: number) => {
        left--;
        if (WORST_LAST.indexOf(outcome) > WORST_LAST.indexOf(worst)) worst = outcome;
        // A failure is known at once; that there was none only when all have come.
        if (worst === "failed" || (isOver && left === 0)) say(atMs);
      };
      return {
        begin() {
          left++;
          hasAsked = true;
          return beginOne(kind, came);
        },
        end() {
          isOver = true;
          if (hasAsked && left === 0) say(now());
        },
        abandon() {
          isCut = true;
        },
      };
    },

    sample() {
      const atMs = now();
      take("cards", "whole", 0, atMs);
      judge("cards", "whole", atMs);
    },

    readerStarted(pid) {
      const atMs = now();
      reader = { pid, startedAtMs: atMs, starts: reader.starts + 1 };
      note(READER_STARTS_SERIES, 1, atMs);
    },

    readerEnded(hasFailed) {
      reader = { ...reader, pid: null, startedAtMs: null };
      if (!hasFailed) return;
      const atMs = now();
      countFailure("cards", atMs);
      judge("cards", "failed", atMs);
    },

    idleTick() {
      note(OTHERS_COUNTED_SERIES, 1, now());
    },

    restart() {
      sinceMs = now();
      for (const count of counts.values()) Object.assign(count, NO_COUNT);
      reader = { ...reader, starts: 0 };
    },

    sinceMs: () => (sinceMs ??= now()),
    of: (kind) => ({ ...countOf(kind) }),
    reader: () => ({ ...reader }),
    unwritten: () => [...unwritten.values()].flatMap((rows) => [...rows.values()]),
    written: () => unwritten.clear(),
    whenOneEnds(tell) {
      tellEnd = tell;
    },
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
/**
 * One value with every sample: reads were counted then, those of the rest of DeckTerm too. It
 * comes with the read of the server's own figures, which a person's switch leaves on, and in
 * the host's pause, in which the server is not read, alone. An older version wrote none, so
 * its time is told from one without reads.
 */
export const OTHERS_COUNTED_SERIES = "reads.deckterm";

/** Every series that a read can be counted in: a fixed list, so the store lets them in beside its limit. */
export const HOST_READ_SERIES: ReadonlySet<string> = new Set([
  ...HOST_READ_KINDS.flatMap((kind) => [readSeries(kind), failedSeries(kind)]),
  READ_FILES_SERIES,
  READER_STARTS_SERIES,
  OTHERS_COUNTED_SERIES,
]);

/** What the rows of one series add up to. */
export type HostReadSum = { count: number; total: number; max: number };
const NO_READS: HostReadSum = { count: 0, total: 0, max: 0 };

/** Two decimals are finer than any of these figures is. */
export const tidyMs = (value: number) => Math.round(value * 100) / 100;

/**
 * The counts of a window from the sums of its rows. known: the monitor counted in it. Then a
 * series without a row is a real zero, else nobody knows. othersKnown: the same of the reads
 * of the rest of DeckTerm, all the time in which the monitor counted.
 */
export function countsOfWindow(
  sums: ReadonlyMap<string, HostReadSum>,
  known: boolean,
  othersKnown: boolean,
): Pick<HostReadsWindow, "reads" | "readerStarts"> {
  const sumOf = (key: string) => sums.get(key) ?? NO_READS;
  const toldIf = (isKnown: boolean) => (value: number) => (isKnown ? tidyMs(value) : null);
  return {
    reads: HOST_READ_KINDS.map((kind) => {
      const own = sumOf(readSeries(kind));
      const told = toldIf(known && (othersKnown || HOST_READ_SOURCES[kind] !== "deckterm"));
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
    readerStarts: toldIf(known)(sumOf(READER_STARTS_SERIES).count),
  };
}

// ------------------------------------------------------------------- the pauses

/** The pauses that are kept as a whole: the newest of the last 30 days. */
export const MAX_PAUSES = 200;
const PAUSES_KEEP_MS = 30 * 86_400_000;

/**
 * What goes on in the host's pause: the look whether it is over, the list of all processes for
 * its two events (an agent says that it is done, a session is taken up again), DeckTerm's
 * check of itself and the questions to its own tmux server.
 */
export const HOST_PAUSE_GOES_ON: readonly HostReadKind[] = ["pause-file", "process-list", "self-check", "own-tmux"];

type PausedBy = HostPauseSpan["by"];
/** From when to when a pause held reading back; endedMs null: it goes on. */
export type HostPauseBounds = Pick<HostPauseSpan, "askedMs" | "endedMs">;

export type HostPauses = {
  /**
   * A pause is asked for; nothing changes while one of this cause goes on. seen: of one by the
   * file, whether the file was seen, or could only not be checked.
   */
  begin(by: PausedBy, atMs: number, seen?: boolean): boolean;
  /** The file was seen in its pause that goes on. False: there is none, or that was known. */
  saw(): boolean;
  /** Since when the one of this cause that goes on was asked for; null: none does. */
  openSince(by: PausedBy): number | null;
  /** When the newest one of this cause that is over came to its end, seen or not; null: none is known. */
  lastEndMs(by: PausedBy, nowMs: number): number | null;
  /** The one of this cause that goes on is in force. */
  inForce(by: PausedBy, atMs: number): boolean;
  /** It ends; unseen: it had ended before atMs, and nobody saw when. */
  end(by: PausedBy, atMs: number, unseen?: boolean): boolean;
  /** Of the time before atMs nobody can say any more that it had no other pause. */
  completeOnlyFrom(atMs: number): void;
  /** The newest ones, the newest first. */
  newest(most: number, nowMs: number): HostPauseSpan[];
  /**
   * Every pause by the file of the last 30 days, the oldest first, also those for which the list
   * had no more room: the history has a gap for each, and nothing may be filled in there.
   */
  byFile(nowMs: number): HostPauseBounds[];
  /**
   * Those that touch a stretch, the oldest first; cut: there may have been more, which are
   * not kept, or the stretch begins before this list does.
   */
  touching(fromMs: number, toMs: number, nowMs: number): { pauses: HostPauseSpan[]; cut: boolean };
  /** The list as it is kept. */
  text(): string;
};

const isTime = (value: unknown): value is number => Number.isFinite(value);
const isTimeOrNull = (value: unknown): value is number | null => value === null || isTime(value);

/** The field of an entry, which is left out where nothing is known of it. */
const seenOf = (seen: boolean | undefined) => (seen === undefined ? {} : { seen });

/** One entry of a saved list, field by field; null when it does not fit, or contradicts itself. */
function pauseOf(saved: any): HostPauseSpan | null {
  if (typeof saved !== "object" || saved === null) return null;
  const { by, askedMs, stoppedMs, endedMs, endUnseen, seen } = saved;
  const fits =
    (by === "switch" || by === "file") &&
    isTime(askedMs) &&
    isTimeOrNull(stoppedMs) &&
    isTimeOrNull(endedMs) &&
    typeof endUnseen === "boolean" &&
    // An older version did not write it, and a pause by the switch has none.
    (seen === undefined || typeof seen === "boolean");
  if (!fits) return null;
  const lastKnownMs = stoppedMs ?? askedMs;
  const isInOrder = askedMs <= lastKnownMs && (endedMs === null ? !endUnseen : lastKnownMs <= endedMs);
  return isInOrder ? { by, askedMs, stoppedMs, endedMs, endUnseen, ...seenOf(seen) } : null;
}

/** One of the pauses by the file that are kept by their bounds alone: a pair of times. Null when it does not fit. */
function boundsOf(saved: any): HostPauseBounds | null {
  if (!Array.isArray(saved)) return null;
  const [askedMs, endedMs] = saved;
  return isTime(askedMs) && isTime(endedMs) && askedMs <= endedMs ? { askedMs, endedMs } : null;
}

/**
 * The list of pauses. saved: as text() gave it, or null when there is none; throws when that
 * is no JSON. With the list goes since when it is complete: a time before that may have had
 * pauses that nobody wrote down. It is complete only from now on when it is begun now, when it
 * does not say since when, when an entry does not fit or contradicts itself, when a pause was not
 * over as the next one of its cause began, of which the later one is kept, and when one goes on
 * that was never in force: whether it was is then not known.
 */
export function createHostPauses(saved: string | null, nowMs: number): HostPauses {
  const read: any = saved === null ? null : JSON.parse(saved);
  const entries: unknown[] = [read, read?.pauses].find(Array.isArray) ?? [];
  const fitting = entries.map(pauseOf).filter((pause) => pause !== null);
  /** When the next one of a cause began, seen from the newest one back. */
  const nextAskedMs = new Map<PausedBy, number>();
  /** The oldest first. Of one cause each was over when the next began, so only the newest can go on. */
  let list = fitting
    .toReversed()
    .filter(({ by, askedMs, endedMs }) => {
      const wasOver = (endedMs ?? Infinity) <= (nextAskedMs.get(by) ?? Infinity);
      if (wasOver) nextAskedMs.set(by, askedMs);
      return wasOver;
    })
    .reverse();
  const isWhole =
    isTime(read?.sinceMs) &&
    Array.isArray(read.pauses) &&
    list.length === entries.length &&
    !list.some(({ stoppedMs, endedMs }) => endedMs === null && stoppedMs === null);
  let sinceMs: number = isWhole ? read.sinceMs : nowMs;
  const savedBounds: unknown[] = Array.isArray(read?.olderByFile) ? read.olderByFile : [];
  /**
   * The pauses by the file that had to leave the list because it was full, the oldest first. A
   * list that never was full, or that an older version wrote, has none.
   */
  let olderByFile = savedBounds.map(boundsOf).filter((bounds) => bounds !== null);

  const goingOn = (by: PausedBy) => list.findLast((pause) => pause.by === by && pause.endedMs === null);

  /** One that goes on is never forgotten, however old it is. */
  function forgetOld(nowMs: number): void {
    const isKept = ({ endedMs }: HostPauseBounds) => endedMs === null || endedMs >= nowMs - PAUSES_KEEP_MS;
    list = list.filter(isKept);
    olderByFile = olderByFile.filter(isKept);
    let tooMany = list.length - MAX_PAUSES;
    if (tooMany <= 0) return;
    list = list.filter(({ by, askedMs, endedMs }) => {
      if (endedMs === null || tooMany-- <= 0) return true;
      if (by === "file") olderByFile.push({ askedMs, endedMs });
      return false;
    });
  }

  forgetOld(nowMs);

  return {
    begin(by, atMs, seen) {
      if (goingOn(by)) return false;
      list.push({ by, askedMs: atMs, stoppedMs: null, endedMs: null, endUnseen: false, ...seenOf(seen) });
      forgetOld(atMs);
      return true;
    },

    saw() {
      const pause = goingOn("file");
      if (!pause || pause.seen === true) return false;
      pause.seen = true;
      return true;
    },

    openSince: (by) => goingOn(by)?.askedMs ?? null,

    lastEndMs(by, atMs) {
      forgetOld(atMs);
      const inList = list.findLast((pause) => pause.by === by && pause.endedMs !== null);
      // Those that had to leave the list are older than any that is in it.
      const newest = inList ?? (by === "file" ? olderByFile.at(-1) : undefined);
      return newest?.endedMs ?? null;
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

    completeOnlyFrom(atMs) {
      sinceMs = atMs;
    },

    newest(most, atMs) {
      forgetOld(atMs);
      return list
        .slice(-most)
        .reverse()
        .map((pause) => ({ ...pause }));
    },

    byFile(atMs) {
      forgetOld(atMs);
      const inList = list.filter(({ by }) => by === "file");
      return [...olderByFile, ...inList].map(({ askedMs, endedMs }) => ({ askedMs, endedMs }));
    },

    touching(fromMs, toMs, atMs) {
      forgetOld(atMs);
      const pauses = list.filter(({ askedMs, endedMs }) => askedMs < toMs && (endedMs ?? Infinity) > fromMs);
      // The first that has ended: before it others may have been forgotten.
      const oldest = list.find(({ endedMs }) => endedMs !== null);
      const full = list.length >= MAX_PAUSES && oldest !== undefined && fromMs < oldest.askedMs;
      const keptFromMs = Math.max(sinceMs, atMs - PAUSES_KEEP_MS);
      return { pauses: pauses.map((pause) => ({ ...pause })), cut: full || fromMs < keptFromMs };
    },

    text: () =>
      JSON.stringify({
        sinceMs,
        pauses: list,
        ...(olderByFile.length > 0 && { olderByFile: olderByFile.map(({ askedMs, endedMs }) => [askedMs, endedMs]) }),
      }),
  };
}
