// The host monitor's record of runs: which engine and model was on a card when
// (design: docs/plans/2026-12-22-host-monitor-runs-design.md).
//
// A run is one holder from the first list of holders it is in to the last. The
// rules are here; the store only keeps what it is given. Time comes with the
// lists and from the clock passed in, so there is no timer: nothing here makes
// anyone read the cards.
//
// The file may be up to a minute behind: a run that only goes on is written
// once a minute, and so is the time of the last list while nothing changes.
// Answers do not wait for that, and a clean stop writes the rest (flush). After
// a crash up to a minute is missing, and the gap is told as that much longer.
//
// What a run's engine wrote is the engine's own count, told after a list
// (design: docs/plans/2026-12-22-host-monitor-engines-design.md, "What a run
// wrote"). It is kept in memory until the run's end is written: after a restart
// of the server the engine's next page tells it again.

import { createHash } from "node:crypto";
import { MAX_RUNS as MAX_KEPT_RUNS, type HostMonitorStore } from "./host-monitor-store";
import type {
  HostEngineFigures,
  HostHolder,
  HostHolders,
  HostRun,
  HostRunAnswer,
  HostRuns,
  HostRunSteady,
  HostRunUsage,
} from "./host-monitor-types";

/** Without a list for longer than this many intervals, nobody knows who held the cards. */
const UNREAD_INTERVALS = 3;
/** A count of tokens that was told longer ago than this many intervals may lack something. */
const COUNTED_INTERVALS = 2;
const WRITE_EVERY_MS = 60_000;
/** How long an answer tells again what a run that is still going has used so far. */
const USAGE_EVERY_MS = 60_000;
/** The most runs, and the most unread stretches, one answer carries. */
const MAX_RUNS = 200;
const MAX_UNREAD = 200;
/** The most ended runs that wait for a file that cannot be written. */
const MAX_WAITING = 1_000;
const REF_DIGITS = 12;

/** What the history says of a run. How many tokens its engine wrote is not there. */
export type HostHistoryUsage = Omit<HostRunUsage, "tokensOut" | "tokensOutMore">;

/** The runs as they are recorded. The records of a harness are not kept here: the service puts them beside, and the references. */
export type HostRunsRecorded = Omit<HostRuns, "runs" | "records" | "recorded" | "recordedTruncated"> & {
  runs: Array<Omit<HostRunAnswer, "record" | "ref">>;
};

export type HostRunsRecord = {
  /** Takes the next list. Throws when it cannot be written; it is then written with a later one. */
  record(holders: HostHolders): void;
  /** Takes a round of the engines' figures, for the runs that are still going. */
  takeFigures(figures: HostEngineFigures[]): void;
  query(rangeS: number): HostRunsRecorded;
  /**
   * The runs whose key fits, whenever they were, as in the answer of query. Throws when
   * they cannot be read, also when that is so of one that fits: it is there all the same.
   */
  find(fits: (run: Pick<HostRun, "id" | "firstSeenS">) => boolean): HostRunsRecorded["runs"];
  /**
   * The run that began last of the container whose id begins like this, as in the answer of
   * query; null when it has none. Throws when it cannot be read.
   */
  newestOfContainer(shortId: string): HostRunsRecorded["runs"][number] | null;
  /** The stretches of a range in which the holders were not read, as in the answer of query. */
  unreadIn(fromS: number, toS: number): HostRuns["unknown"];
  /**
   * Which of these containers, each named by the beginning of its id, had a run at any time
   * that is still recorded. A process is no container.
   */
  containersSeen(shortIds: string[]): Set<string>;
  /** Writes what the file does not have yet: the last word before the store closes. */
  flush(): void;
};

const secondsOf = (ms: number) => Math.floor(ms / 1000);
const keyOf = (run: Pick<HostRun, "id" | "firstSeenS">) => `${run.firstSeenS} ${run.id}`;

/**
 * The short reference of a run (HostRunRef). firstSeenS: of a run that was seen; one that is
 * known from its record alone has none, and its id is its key. The page tells runs apart by
 * the same keys. The first sight of a run never changes, so neither does this.
 */
export function runRefOf({ id, firstSeenS }: { id: string; firstSeenS?: number }): string {
  const key = firstSeenS === undefined ? id : `${id}@${firstSeenS}`;
  return createHash("sha256").update(key, "utf8").digest("hex").slice(0, REF_DIGITS);
}

/** Until when a run that ended was there for certain: after a stretch without a list nobody knows when it ended. */
export const knownUntilS = ({ endedAtS, endedUnseen, lastSeenS }: Pick<HostRun, "endedAtS" | "endedUnseen" | "lastSeenS">) =>
  endedAtS === null || endedUnseen ? lastSeenS : endedAtS;

/** A run that is still going ends after all others. */
const endOf = (run: HostRun) => run.endedAtS ?? Number.MAX_SAFE_INTEGER;

/** What is written down of a holder: these fields and no others. */
function described(holder: HostHolder) {
  const { id, kind, container, account, own, engine, model, program, settings, enginePort } = holder;
  return { id, kind, container, account, own, engine, model, program, settings, enginePort };
}

/** Its memory on all cards that report it, or null when none does. */
function memoryOf({ cards }: HostHolder): number | null {
  const held = cards.map((card) => card.memoryUsedBytes).filter((bytes) => bytes !== null);
  return held.length === 0 ? null : held.reduce((a, b) => a + b, 0);
}

/**
 * The stretches oldest first, at most `most` of them. Stretches that touch are
 * one. When there are still more, those with the shortest reads between them
 * are told as one: first reads too short for any band to show (a 2000th of the
 * range), then twice as long, until they fit. None is dropped. A range of 0
 * joins no more than it must.
 */
export function joinStretches(stretches: HostRuns["unknown"], rangeS: number, most: number): HostRuns["unknown"] {
  let left = [...stretches].sort((a, b) => a.fromS - b.fromS);
  for (let joinS = 0; ; joinS = joinS === 0 ? Math.max(1, Math.ceil(rangeS / 2000)) : joinS * 2) {
    const joined: HostRuns["unknown"] = [];
    for (const stretch of left) {
      const last = joined.at(-1);
      if (last && stretch.fromS - last.toS <= joinS) last.toS = Math.max(last.toS, stretch.toS);
      else joined.push({ ...stretch });
    }
    if (joined.length <= most) return joined;
    left = joined;
  }
}

function begin(holder: HostHolder, atS: number, unseen: boolean): HostRun {
  return {
    ...described(holder),
    cards: holder.cards.map((card) => card.index).sort((a, b) => a - b),
    startedAtS: holder.startedAtS,
    firstSeenS: atS,
    lastSeenS: atS,
    endedAtS: null,
    endedUnseen: false,
    ...(unseen && { beganUnseen: true }),
    peakMemoryBytes: memoryOf(holder),
    // Until its end it is worked out for the answers only.
    usage: null,
    steady: null,
  };
}

function goOn(run: HostRun, holder: HostHolder, atS: number): HostRun {
  const memory = memoryOf(holder);
  const cards = new Set([...run.cards, ...holder.cards.map((card) => card.index)]);
  const { engine, model, settings } = run;
  return {
    ...run,
    ...described(holder),
    // A list that names no engine takes none away: while an engine ends, its renamed
    // workers can be all that is left of it. One that names an engine replaces all three.
    ...(engine !== null && holder.engine === null && { engine, model, settings }),
    // One list without it does not make unknown under which port its figures are.
    enginePort: holder.enginePort ?? run.enginePort,
    cards: [...cards].sort((a, b) => a - b),
    // The first start it reported: later its oldest process may be another one.
    startedAtS: run.startedAtS ?? holder.startedAtS,
    // The clock may have been set back.
    lastSeenS: Math.max(run.lastSeenS, atS),
    peakMemoryBytes:
      memory === null ? run.peakMemoryBytes : Math.max(run.peakMemoryBytes ?? 0, memory),
  };
}

/** Is there more to write down than that the run went on? */
function changed(before: HostRun, after: HostRun): boolean {
  const facts = (run: HostRun) => JSON.stringify({ ...run, lastSeenS: 0, peakMemoryBytes: 0 });
  return facts(before) !== facts(after);
}

export function createHostRunsRecord({
  store,
  holdersEveryMs,
  now = Date.now,
  usageOf = () => null,
  steadyOf = () => null,
  onChange = () => {},
  mostKnown = MAX_KEPT_RUNS,
}: {
  store: Pick<
    HostMonitorStore,
    | "openRuns"
    | "hasRun"
    | "runKeys"
    | "runAt"
    | "containersWithRuns"
    | "runsIn"
    | "unreadIn"
    | "lastListAtMs"
    | "saveRuns"
  >;
  /** The time between two lists as it was asked of the provider. */
  holdersEveryMs: number;
  now?: () => number;
  /** What a run's cards did from its first sight until then; null when that is not known. */
  usageOf?: (run: HostRun, untilS: number) => HostHistoryUsage | null;
  /** The steady part of a run that ended; null without one, and when that is not known. */
  steadyOf?: (run: HostRun, untilS: number) => HostRunSteady | null;
  /**
   * Told of every run that is seen for the first time or found gone. Not of those
   * that are new in the first list: they were there before anybody looked.
   * unseen: the holders were not read when it happened.
   */
  onChange?: (kind: "run-began" | "run-ended", run: HostRun, unseen: boolean) => void;
  /** Of how many steady parts it is kept in memory whether they were shared. */
  mostKnown?: number;
}): HostRunsRecord {
  // Before the first list ever nobody was read either: that stretch began at 0.
  let lastListMs = store.lastListAtMs() ?? 0;
  /** The runs still going, by the id of their holder. */
  const open = new Map<string, HostRun>();
  /** The runs that have no end in the file. */
  const openInFile = new Set<string>();
  for (const run of store.openRuns()) {
    // An end is written at once, together with the time of its list: a run that
    // is open in the file was still in the last list whose time is there.
    open.set(run.id, { ...run, lastSeenS: Math.max(run.lastSeenS, secondsOf(lastListMs)) });
    openInFile.add(keyOf(run));
  }
  /** What the engines of the open runs wrote, by the id of their holder, and when that was last told. */
  const written = new Map<string, { tokens: number; atS: number }>();
  /** What the open runs used so far, by their key, when that was worked out and until when. */
  const usedSoFar = new Map<
    string,
    { atMs: number; untilS: number; usage: HostRunUsage | null }
  >();
  /** Whether the steady part of a run that ended was shared, by the run and its part, and when the part ends. */
  const knownShared = new Map<string, { toS: number; shared: boolean }>();
  /** What must be written at once and is not in the file yet. */
  const unsaved = new Map<string, HostRun>();
  let unsavedUnread: HostRuns["unknown"] = [];
  /** When everything was last written, and whether a list came since. */
  let allSavedMs: number | null = null;
  let behind = false;
  /** Before the first list since the start. */
  let first = true;

  const isGap = (untilMs: number) => untilMs - lastListMs > UNREAD_INTERVALS * holdersEveryMs;

  /** A run with what it used until then. A run is kept also when that fails. */
  function withUsage(run: HostRun, untilS: number): HostRun {
    let usage: HostHistoryUsage | null = null;
    try {
      usage = usageOf(run, untilS);
    } catch {
      // Not known, then.
    }
    const count = written.get(run.id);
    const countedS = (COUNTED_INTERVALS * holdersEveryMs) / 1000;
    const tokens = {
      tokensOut: count?.tokens ?? null,
      tokensOutMore: count !== undefined && (run.endedUnseen || untilS - count.atS > countedS),
    };
    return { ...run, usage: usage && { ...usage, ...tokens } };
  }

  /** A run with all that is worked out at its end, once and for all: its minutes are not kept for as long as it is. */
  function withItsEnd(run: HostRun): HostRun {
    const untilS = knownUntilS(run);
    let steady: HostRunSteady | null = null;
    try {
      steady = steadyOf(run, untilS);
    } catch {
      // Not known, then.
    }
    return { ...withUsage(run, untilS), steady };
  }

  /**
   * What a run that is still going used so far, worked out at most once a minute.
   * What reaches past the stretch that is known now is not kept: the holders
   * were not read since, and the run is told only until their last list.
   */
  function withUsageSoFar(run: HostRun, nowMs: number, untilS: number): HostRun {
    const last = usedSoFar.get(keyOf(run));
    const fresh = last && nowMs >= last.atMs && nowMs - last.atMs < USAGE_EVERY_MS;
    if (last && fresh && last.untilS <= untilS) return { ...run, usage: last.usage };
    const used = withUsage(run, untilS);
    usedSoFar.set(keyOf(run), { atMs: nowMs, untilS, usage: used.usage });
    return used;
  }

  /** A run with what it used, until now or until the holders were last read when it is still going. */
  function withItsUsage(run: HostRun, nowMs: number): HostRun {
    if (run.endedAtS !== null) return run;
    return withUsageSoFar(run, nowMs, secondsOf(isGap(nowMs) ? lastListMs : nowMs));
  }

  /**
   * The first second from atS on in which no run of this holder began: after
   * the clock was set back, a new run must not take the place of an ended one.
   */
  function freeSecond(id: string, atS: number): number {
    const taken = (firstSeenS: number) => {
      if (unsaved.has(keyOf({ id, firstSeenS }))) return true;
      try {
        return store.hasRun(id, firstSeenS);
      } catch {
        // A file that cannot be asked: the run begins all the same.
        return false;
      }
    };
    let firstSeenS = atS;
    while (taken(firstSeenS)) firstSeenS++;
    return firstSeenS;
  }

  /**
   * Bounds what waits while the file cannot be written: the runs that ended
   * first go. One that the file has open stays, or it would be open for ever.
   */
  function dropOldest(): void {
    const ended = [...unsaved].filter(([, run]) => run.endedAtS !== null);
    if (ended.length <= MAX_WAITING) return;
    ended
      .filter(([key]) => !openInFile.has(key))
      .sort(([, a], [, b]) => endOf(a) - endOf(b))
      .slice(0, ended.length - MAX_WAITING)
      .forEach(([key]) => unsaved.delete(key));
  }

  function save(all: boolean): void {
    // The time of the list goes with every write, in the same transaction: a gap
    // told after a crash must not begin before a change that is in the file.
    const runs = new Map(unsaved);
    if (all) for (const run of open.values()) runs.set(keyOf(run), run);
    store.saveRuns({
      runs: [...runs.values()],
      unread: unsavedUnread,
      listAtMs: lastListMs,
    });
    for (const [key, run] of runs) {
      if (run.endedAtS === null) openInFile.add(key);
      else openInFile.delete(key);
    }
    unsaved.clear();
    unsavedUnread = [];
    if (all) {
      allSavedMs = lastListMs;
      behind = false;
    }
  }

  function unreadIn(fromS: number, toS: number): HostRuns["unknown"] {
    const unread = [...store.unreadIn(fromS, toS), ...unsavedUnread];
    if (isGap(now())) unread.push({ fromS: secondsOf(lastListMs), toS });
    return joinStretches(
      unread
        .map((stretch) => ({
          fromS: Math.max(fromS, stretch.fromS),
          toS: Math.min(toS, stretch.toS),
        }))
        .filter((stretch) => stretch.fromS < stretch.toS),
      toS - fromS,
      MAX_UNREAD,
    );
  }

  /**
   * The runs that overlap a range, by their key, and all that are still going. Of
   * more than limit the file gives those that ended last.
   */
  function runsIn(fromS: number, toS: number, limit: number): Map<string, HostRun> {
    const found = new Map(store.runsIn(fromS, toS, limit).map((run) => [keyOf(run), run]));
    // The file may be behind; what is known here counts.
    for (const run of unsaved.values()) {
      if (run.firstSeenS <= toS && endOf(run) >= fromS) found.set(keyOf(run), run);
      else found.delete(keyOf(run));
    }
    // One that is still going holds its cards now, also when the clock was set
    // back behind its first sight.
    for (const run of open.values()) found.set(keyOf(run), run);
    return found;
  }

  /**
   * After a run is new or has gained a card: the parts that ended after its first sight
   * may be shared with it. A new run reaches into none, unless the clock was set back.
   */
  function forgetShared(run: HostRun): void {
    for (const [key, { toS }] of knownShared) if (run.firstSeenS < toS) knownShared.delete(key);
  }

  /**
   * Runs as they are answered: each steady part says whether another run of the whole
   * record, not only of the range that was asked, held one of its cards meanwhile. That
   * is kept: one read of the store for all parts that are not known yet, or none.
   */
  function answered(runs: HostRun[]): HostRunsRecorded["runs"] {
    const partKeyOf = (run: HostRun, { fromS, toS }: HostRunSteady) => `${fromS} ${toS} ${keyOf(run)}`;
    const parts = runs.flatMap((run) =>
      run.steady && !knownShared.has(partKeyOf(run, run.steady)) ? [run.steady] : [],
    );
    const others =
      parts.length === 0
        ? []
        : [
            ...runsIn(
              Math.min(...parts.map((part) => part.fromS)),
              Math.max(...parts.map((part) => part.toS)),
              MAX_KEPT_RUNS,
            ).values(),
          ];
    const answers = runs.map((run) => {
      const { steady } = run;
      if (!steady) return { ...run, steady: null };
      const key = partKeyOf(run, steady);
      const shared =
        knownShared.get(key)?.shared ??
        others.some(
          (other) =>
            other.firstSeenS < steady.toS &&
            endOf(other) > steady.fromS &&
            other.cards.some((card) => run.cards.includes(card)) &&
            keyOf(other) !== keyOf(run),
        );
      knownShared.set(key, { toS: steady.toS, shared });
      return { ...run, steady: { ...steady, shared } };
    });
    if (knownShared.size > mostKnown) knownShared.clear();
    return answers;
  }

  function find(fits: (run: Pick<HostRun, "id" | "firstSeenS">) => boolean): HostRunsRecorded["runs"] {
    const nowMs = now();
    const found = new Map<string, HostRun>();
    for (const key of store.runKeys().filter(fits)) {
      const run = store.runAt(key.id, key.firstSeenS);
      if (!run) throw new Error("the row of a run does not fit");
      found.set(keyOf(run), run);
    }
    // The file may be behind; what is known here counts.
    for (const run of [...unsaved.values(), ...open.values()]) if (fits(run)) found.set(keyOf(run), run);
    return answered([...found.values()].map((run) => withItsUsage(run, nowMs)));
  }

  return {
    unreadIn,

    record({ atMs, list }) {
      const atS = secondsOf(atMs);
      const afterGap = isGap(atMs);
      if (afterGap) {
        const gap = { fromS: secondsOf(lastListMs), toS: atS };
        unsavedUnread = joinStretches([...unsavedUnread, gap], 0, MAX_UNREAD);
      }
      lastListMs = atMs;
      behind = true;

      const here = new Set(list.map((holder) => holder.id));
      for (const [id, run] of open) {
        if (here.has(id)) continue;
        open.delete(id);
        usedSoFar.delete(keyOf(run));
        const endedAtS = Math.max(run.lastSeenS, atS);
        const ended = withItsEnd({ ...run, endedAtS, endedUnseen: afterGap });
        unsaved.set(keyOf(run), ended);
        written.delete(id);
        onChange("run-ended", ended, afterGap);
      }
      for (const holder of list) {
        const before = open.get(holder.id);
        const run = before
          ? goOn(before, holder, atS)
          : begin(holder, freeSecond(holder.id, atS), afterGap);
        open.set(holder.id, run);
        if (run.cards.length !== before?.cards.length) forgetShared(run);
        if (!before || changed(before, run) || unsaved.has(keyOf(run))) {
          unsaved.set(keyOf(run), run);
        }
        if (!before && !first) onChange("run-began", run, afterGap);
      }
      first = false;

      dropOldest();

      const due =
        allSavedMs === null || atMs < allSavedMs || atMs - allSavedMs >= WRITE_EVERY_MS;
      if (due || unsaved.size > 0 || unsavedUnread.length > 0) save(due);
    },

    takeFigures(figures) {
      for (const { holderId, tokensOutTotal, tokensOutGrowth, atMs } of figures) {
        if (tokensOutTotal === null || !open.has(holderId)) continue;
        const before = written.get(holderId)?.tokens;
        const tokens =
          before === undefined || tokensOutGrowth === null
            ? // A first read, perhaps again: what was counted already is in the engine's own
              // count, unless that started anew meanwhile.
              Math.max(before ?? 0, tokensOutTotal)
            : before + tokensOutGrowth;
        written.set(holderId, { tokens, atS: secondsOf(atMs) });
      }
    },

    query(rangeS) {
      const nowMs = now();
      const toS = secondsOf(nowMs);
      const fromS = toS - rangeS;

      // Too many: those that ended first go. A run that is still going stays,
      // however long ago it began, or its card would look free.
      const byEnd = [...runsIn(fromS, toS, MAX_RUNS + 1).values()].sort(
        (a, b) => endOf(b) - endOf(a) || b.firstSeenS - a.firstSeenS,
      );

      return {
        fromS,
        toS,
        runs: answered(
          byEnd
            .slice(0, MAX_RUNS)
            .map((run) => withItsUsage(run, nowMs))
            .sort((a, b) => a.firstSeenS - b.firstSeenS || (a.id < b.id ? -1 : 1)),
        ),
        truncated: byEnd.length > MAX_RUNS,
        unknown: unreadIn(fromS, toS),
      };
    },

    find,

    newestOfContainer(shortId) {
      const newest = [...store.runKeys(), ...unsaved.values(), ...open.values()]
        .filter(({ id }) => id.startsWith(`c:${shortId}`))
        .sort((a, b) => b.firstSeenS - a.firstSeenS || (a.id < b.id ? -1 : 1))[0];
      return newest ? find((run) => keyOf(run) === keyOf(newest))[0]! : null;
    },

    containersSeen(shortIds) {
      const seen = new Set(store.containersWithRuns(shortIds));
      // The file may be behind.
      const here = [...open.values(), ...unsaved.values()];
      for (const shortId of shortIds) if (here.some(({ id }) => id.startsWith(`c:${shortId}`))) seen.add(shortId);
      return seen;
    },

    flush() {
      if (behind) save(true);
    },
  };
}
