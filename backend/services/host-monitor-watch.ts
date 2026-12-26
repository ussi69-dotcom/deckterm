// What needs a look (design: docs/plans/2026-12-23-host-monitor-watch-design.md):
// concerns, which hold for a while (a hot card, a full filesystem), and
// happenings, which have a time and no length (a run began or ended).
//
// Nothing is read here and there is no timer: createWatchRules is given the
// readings the sampler has anyway and answers what began and what ended;
// createHostWatch writes that into the monitor's own file (host-monitor-store.ts)
// and answers for the page. A figure that is not known neither begins nor ends a
// concern: it holds as it was.

import { HEALTH_EVERY_MS } from "./host-monitor-health";
import { joinStretches } from "./host-monitor-runs";
import type { HostMonitorStore } from "./host-monitor-store";
import type {
  GpuReading,
  HostArray,
  HostConcern,
  HostConcernKind,
  HostEngineFigures,
  HostEvents,
  HostHappening,
  HostHealth,
  HostHolder,
  HostHolders,
  HostReading,
  HostRun,
  HostTemperature,
  HostVolume,
  HostWatchNow,
} from "./host-monitor-types";
import type { HelperService } from "./host-services-types";

/**
 * When a concern begins, and the weaker rule by which it ends: between the two
 * it stays what it is, so a figure at the edge makes no row of events.
 */
export const WATCH_RULES = {
  /** Degrees left before the card slows itself down. */
  "card-hot": { beginMarginC: 5, endMarginC: 8, beginSamples: 3, endSamples: 3 },
  /** Answers of the reader without a card that was there before. */
  "card-gone": { beginSamples: 3, endSamples: 1 },
  /**
   * The card reads busy, next to none of its memory is in use, and the newest list of the
   * holders, which has compute processes only, names none on it. idleBytes: a card that
   * draws a screen is busy without a listed process too, but mostly has more memory in use.
   * The minute: after a job's end a card is idle within seconds, and the lists come every 15 s.
   */
  "card-unheld": {
    beginPercent: 90,
    endPercent: 50,
    idleBytes: 256 * 1024 * 1024,
    beginAfterMs: 60_000,
    beginSamples: 3,
    endSamples: 3,
  },
  /** Samples of the server in a row without an answer of the reader; ends with the next answer. */
  "reader-silent": { afterSamples: 6 },
  /** The share "df" shows. A filesystem that is in none of so many answers is no longer followed. */
  "volume-full": { beginPercent: 90, endPercent: 88, beginSamples: 1, endSamples: 1, goneAfterReads: 10 },
  /** The share of the server's memory that is free of use. */
  "memory-low": { beginFreePercent: 5, endFreePercent: 8, beginSamples: 3, endSamples: 3 },
  /**
   * Requests wait and no token is written. In so many lists of the holders in a row its
   * holder must be there without an engine, or with one that has no page of figures,
   * before that one counts as gone: in a single list its command line may only not have
   * been read. After so many without a figure of it that is told too.
   */
  "engine-waiting": { beginAfterMs: 120_000, endSamples: 1, goneAfterLists: 3, noFiguresAfterLists: 10 },
  /**
   * A device is missing, or the array does not run; ends when it is known to run with none
   * missing. An array that is listed is followed, also while that is not known.
   * Here and below samples are reads of the server's health; after so many of them
   * (goneAfterReads) that said nothing of what a concern is about it is no longer followed.
   */
  "array-degraded": { beginSamples: 1, endSamples: 1, goneAfterReads: 10 },
  /** Any error that could not be corrected. */
  "memory-uncorrected": { beginSamples: 1, endSamples: 1, goneAfterReads: 10 },
  /** The count grew; ends so long after it last did, also when a start finds only that it grew. */
  "memory-corrected": { beginSamples: 1, endSamples: 1, endAfterMs: 3_600_000, goneAfterReads: 10 },
  /**
   * Degrees left before the limit the device names; ends with the third read in a row that
   * has more, or with the first that has at least so many (coolMarginC).
   */
  "sensor-hot": { beginMarginC: 5, endMarginC: 5, coolMarginC: 7, beginSamples: 1, endSamples: 3, goneAfterReads: 10 },
  /** The share of the time in which all work waited for memory. */
  "memory-pressure": { beginPercent: 10, endPercent: 10, beginSamples: 3, endSamples: 3, goneAfterReads: 10 },
  /**
   * A service that should run and has ended or failed, or whose model has, for whatever reason.
   * Samples are lists of the services here. One that is in none of so many lists is no longer followed.
   */
  "service-down": { beginSamples: 2, endSamples: 1, goneAfterLists: 3 },
} as const;

/** What the server's health is looked at for: nothing of it is known where that is not read. */
export const HEALTH_CONCERNS = [
  "array-degraded",
  "memory-uncorrected",
  "memory-corrected",
  "sensor-hot",
  "memory-pressure",
] as const satisfies HostConcernKind[];
type HealthConcern = (typeof HEALTH_CONCERNS)[number];

/** Arrays of these levels can miss no device: the system has no count of missing ones for them. */
const LEVELS_THAT_MISS_NONE = ["raid0", "linear"];

/** Readings that lie further apart than this many of their intervals are not in a row. */
const ROW_INTERVALS = 3;
/** How full the filesystems are is read this often, or with every sample when those are rarer. */
const VOLUMES_EVERY_MS = 60_000;
/** The lists of the services come this far apart in rest, where nothing else is said. */
const SERVICES_EVERY_MS = 15_000;
/** A figure that only got worse is written this often. */
const FIGURE_EVERY_MS = 60_000;
/** The most rows of one answer. */
const MAX_EVENTS = 500;
const MAX_UNKNOWN = 200;
/** The most rows that ended and wait for a file that cannot be written. */
const MAX_WAITING = 1_000;

/**
 * So many samples of the server there are before it is said that nothing needs a look: the
 * most that a rule needs to begin. The rarer reads are not waited for: neither the three of
 * the server's health for "memory-pressure" nor the two minutes for "engine-waiting"; nor
 * is the minute for "card-unheld", nor the second list for "service-down".
 */
const LONGEST_BEGIN = Math.max(...Object.values(WATCH_RULES).map((rule) => ("beginSamples" in rule ? rule.beginSamples : 1)));
/** So many answers the cards' reader must give before the rules for a card can have begun. */
const CARD_ANSWERS = Math.max(WATCH_RULES["card-hot"].beginSamples, WATCH_RULES["card-gone"].beginSamples);
/** Since when the file keeps events, in milliseconds since the epoch. */
const SINCE_STATE_KEY = "eventsSinceMs";
/** The last count of corrected memory errors and its last growth (Corrected): an hour is longer than a restart. */
const CORRECTED_STATE_KEY = "memoryErrorsCorrected";

const secondsOf = (ms: number) => Math.floor(ms / 1000);
const tidy = (value: number) => Math.round(value * 100) / 100;

type Subject = HostConcern["subject"];
/** What a reading says of a rule: it begins, it ends, neither, or it says nothing. */
type Verdict = "bad" | "good" | "between" | "unknown";
type Observation = {
  kind: HostConcernKind;
  subject: Subject;
  atMs: number;
  verdict: Verdict;
  figure?: number | null;
  /** The time between two such readings. */
  everyMs: number;
  beginSamples?: number;
  beginAfterMs?: number;
  endSamples: number;
};
type Held = {
  concern: HostConcern;
  /**
   * The last reading of what it is about; one by which the rule could not decide counts only
   * for the rules that need several readings to end. null: none yet since the start of the
   * monitor or of the reader, or since a gap in the readings, by which the rule could decide.
   */
  seenMs: number | null;
  /** The readings in a row by which it would end. */
  ending: { sinceMs: number; lastMs: number; count: number } | null;
  /** Answers in a row that did not name it or, of an engine, brought no figure of it. */
  absent: number;
  /** Lists in a row that had an engine's holder without any engine, or with one that has no page of figures. */
  without?: { sinceMs: number; count: number } | null;
  /** After the newest list the engine's page was asked and did not come. */
  unanswered?: boolean;
};
/** Readings in a row that have not become a concern yet, and of what. */
type Row = { kind: HostConcernKind; subject: Subject; sinceMs: number; lastMs: number; count: number; figure: number | null };
type Engine = NonNullable<Subject["engine"]>;
/**
 * Corrected memory errors at the last read that knew them. grewAtMs: null when no growth
 * counts any more, or none was seen. The other two are of the concern that holds:
 * the time of its first growth, and the count before that, so that its figure is what was
 * counted since. That one is below 0 when the count began again meanwhile.
 */
type Corrected = { count: number; grewAtMs: number | null; sinceMs: number | null; before: number | null };

function correctedOf(saved: string | null): Corrected | null {
  try {
    const { count, grewAtMs, sinceMs = null, before = null } = JSON.parse(saved ?? "null") ?? {};
    const fits = Number.isFinite(count) && [grewAtMs, sinceMs, before].every((each) => each === null || Number.isFinite(each));
    return fits ? { count, grewAtMs, sinceMs, before } : null;
  } catch {
    return null;
  }
}

const NO_GROWTH = { grewAtMs: null, sinceMs: null, before: null };

/** How many were counted since the concern began; null when that is not known. */
const countedSince = (corrected: Corrected | null) =>
  corrected === null || corrected.before === null ? null : corrected.count - corrected.before;

/** Does a growth at that time still count? */
const isRecentGrowth = (grewAtMs: number | null, atMs: number): grewAtMs is number =>
  grewAtMs !== null && atMs - grewAtMs < WATCH_RULES["memory-corrected"].endAfterMs;

/**
 * An engine is known by its holder: its port, name and model may not be known for a while. A
 * service is known by its name: another reason is the same concern.
 */
const keyOf = (kind: HostConcernKind, { card, volume, engine, array, sensor, service }: Subject) =>
  JSON.stringify([kind, card, volume, engine?.holderId, array, sensor?.id, service?.name]);

function worse(kind: HostConcernKind, a: number | null, b: number | null): number | null {
  if (a === null || b === null) return a ?? b;
  return kind === "memory-low" ? Math.min(a, b) : Math.max(a, b);
}

/** The rules: every method is given one reading and answers what began, ended or is better known by it. */
export function createWatchRules({
  before = [],
  cards = [],
  intervalMs,
  holdersEveryMs,
  healthEveryMs = HEALTH_EVERY_MS,
  servicesEveryMs = SERVICES_EVERY_MS,
  corrected = null,
  newId = () => crypto.randomUUID(),
}: {
  /** The concerns that still held when the monitor stopped. */
  before?: HostConcern[];
  /** The cards the monitor remembers. */
  cards?: number[];
  intervalMs: number;
  holdersEveryMs: number;
  healthEveryMs?: number;
  servicesEveryMs?: number;
  /** What was known of the corrected memory errors when the monitor stopped. */
  corrected?: Corrected | null;
  newId?: () => string;
}) {
  const held = new Map<string, Held>();
  const pending = new Map<string, Row>();
  const known = new Set(cards);
  /** The cards that the newest list of the holders names, and its time; null: not known. */
  let taken: { atMs: number; cards: Set<number> } | null = null;
  /** The samples in a row since which the reader gave no answer. */
  let unanswered: { sinceMs: number; lastMs: number; count: number } | null = null;
  for (const concern of before) {
    const { kind, subject } = concern;
    held.set(keyOf(kind, subject), { concern, seenMs: null, ending: null, absent: 0 });
  }

  function begin(kind: HostConcernKind, subject: Subject, sinceMs: number, atMs: number, figure: number | null) {
    const concern: HostConcern = {
      id: newId(),
      kind,
      subject,
      beganAtS: secondsOf(sinceMs),
      endedAtS: null,
      endedUnseen: false,
      figure,
    };
    held.set(keyOf(kind, subject), { concern, seenMs: atMs, ending: null, absent: 0 });
    return concern;
  }

  function end(key: string, atMs: number, endedUnseen: boolean): HostConcern {
    const { concern } = held.get(key)!;
    held.delete(key);
    // The clock may have been set back.
    return { ...concern, endedAtS: Math.max(concern.beganAtS, secondsOf(atMs)), endedUnseen };
  }

  function observe({ kind, subject, atMs, verdict, figure = null, everyMs, beginSamples = 1, beginAfterMs = 0, endSamples }: Observation): HostConcern[] {
    const key = keyOf(kind, subject);
    const apartMs = ROW_INTERVALS * everyMs;
    const entry = held.get(key);
    // The clock was set back: readings from before and after that are not in a row.
    if (entry && entry.seenMs !== null && atMs < entry.seenMs) entry.ending = null;
    if (verdict === "unknown") {
      // The rule cannot decide by it, but its figure may be the worst.
      const started = pending.get(key);
      if (entry) entry.concern = { ...entry.concern, figure: worse(kind, entry.concern.figure, figure) };
      if (started) started.figure = worse(kind, started.figure, figure);
      // It was read all the same, so an end that takes several readings is not left to the
      // next one. After a gap in the readings the end stays one that nobody saw.
      if (entry && endSamples > 1) {
        entry.seenMs = entry.seenMs !== null && atMs - entry.seenMs <= apartMs ? atMs : null;
      }
      // The clock was set back: how long the rule cannot decide could not be told later.
      if (started && atMs < started.lastMs) pending.delete(key);
      return [];
    }
    if (entry) {
      const unwatched = entry.seenMs === null || atMs - entry.seenMs > apartMs;
      entry.seenMs = atMs;
      entry.absent = 0;
      if (verdict !== "good") {
        entry.ending = null;
        entry.concern = { ...entry.concern, figure: worse(kind, entry.concern.figure, figure) };
        return [];
      }
      // It ended while nothing was read, and nobody knows when.
      if (unwatched) return [end(key, atMs, true)];
      if (!entry.ending || atMs - entry.ending.lastMs > apartMs) entry.ending = { sinceMs: atMs, lastMs: atMs, count: 0 };
      entry.ending.lastMs = atMs;
      entry.ending.count++;
      return entry.ending.count < endSamples ? [] : [end(key, entry.ending.sinceMs, false)];
    }
    if (verdict !== "bad") {
      pending.delete(key);
      return [];
    }
    let row = pending.get(key);
    if (!row || atMs < row.lastMs || atMs - row.lastMs > apartMs) {
      row = { kind, subject, sinceMs: atMs, lastMs: atMs, count: 0, figure: null };
      pending.set(key, row);
    }
    row.lastMs = atMs;
    row.count++;
    row.figure = worse(kind, row.figure, figure);
    if (row.count < beginSamples || atMs - row.sinceMs < beginAfterMs) return [];
    pending.delete(key);
    return [begin(kind, row.subject, row.sinceMs, atMs, row.figure)];
  }

  function hotVerdict({ tempC, tempMarginC }: GpuReading): Verdict {
    if (tempC === null || tempMarginC === null) return "unknown";
    const { beginMarginC, endMarginC } = WATCH_RULES["card-hot"];
    if (tempMarginC <= beginMarginC) return "bad";
    return tempMarginC > endMarginC ? "good" : "between";
  }

  /**
   * One known reading against it is enough for "good", and a busy share that is too low is
   * no "bad", whatever else is not known. A list that is too old, or from later than the
   * answer because the clock was set back, is not known; a list and an answer of the same
   * moment may be stamped in either order.
   */
  function unheldVerdict({ index, utilPercent, memoryUsedBytes }: GpuReading, atMs: number): Verdict {
    const { beginPercent, endPercent, idleBytes } = WATCH_RULES["card-unheld"];
    const ageMs = taken === null ? Infinity : atMs - taken.atMs;
    const isFresh = ageMs >= -intervalMs && ageMs <= ROW_INTERVALS * holdersEveryMs;
    const isHeld = isFresh ? taken!.cards.has(index) : null;
    if (utilPercent !== null && utilPercent < endPercent) return "good";
    if (isHeld || (memoryUsedBytes !== null && memoryUsedBytes > idleBytes)) return "good";
    if (utilPercent !== null && utilPercent < beginPercent) return "between";
    return utilPercent === null || memoryUsedBytes === null || isHeld === null ? "unknown" : "bad";
  }

  function waitingVerdict({ requestsWaiting, tokensOutPerS }: HostEngineFigures): Verdict {
    if (requestsWaiting === 0 || (tokensOutPerS !== null && tokensOutPerS > 0)) return "good";
    return requestsWaiting === null || tokensOutPerS === null ? "unknown" : "bad";
  }

  /** One that runs while its missing devices are not known may run without one of them. */
  function arrayVerdict({ level, missing, running }: HostArray): Verdict {
    if (running === false || (missing !== null && missing > 0)) return "bad";
    if (running === null) return "unknown";
    return missing === 0 || LEVELS_THAT_MISS_NONE.includes(level ?? "") ? "good" : "unknown";
  }

  /** Its second half: is that enough for an end at once? */
  function sensorVerdict({ celsius, limitC }: HostTemperature): [Verdict, isCool: boolean] {
    if (celsius === null || limitC === null) return ["unknown", false];
    const { beginMarginC, endMarginC, coolMarginC } = WATCH_RULES["sensor-hot"];
    const marginC = tidy(limitC - celsius);
    if (marginC <= beginMarginC) return ["bad", false];
    return [marginC > endMarginC ? "good" : "between", marginC >= coolMarginC];
  }

  /**
   * One read of the count of corrected errors. An hour that was over before it ends its
   * concern first: what grew after that is another one.
   */
  function takeCorrected(count: number, atMs: number, look: (verdict: Verdict, figure: number | null) => void): HostConcern[] {
    const key = keyOf("memory-corrected", {});
    const changed: HostConcern[] = [];
    // The clock may have been set back.
    const lastMs = corrected?.grewAtMs == null ? null : Math.min(corrected.grewAtMs, atMs);
    const isRecent = isRecentGrowth(lastMs, atMs);
    const old = held.get(key);
    if (old && lastMs !== null && !isRecent) {
      const unwatched = old.seenMs === null || atMs - old.seenMs > ROW_INTERVALS * healthEveryMs;
      changed.push(end(key, lastMs + WATCH_RULES["memory-corrected"].endAfterMs, unwatched));
    }
    const entry = held.get(key);
    // A count that went back began again: only what comes after it is growth.
    const growth = corrected === null ? 0 : Math.max(0, count - corrected.count);
    const counted = entry ? (countedSince(corrected) ?? entry.concern.figure) : null;
    const figure = growth > 0 ? (counted ?? 0) + growth : counted;
    const before = figure === null ? null : count - figure;
    if (growth > 0) {
      corrected = { count, grewAtMs: atMs, sinceMs: entry ? (corrected?.sinceMs ?? null) : atMs, before };
    } else if (entry && isRecent) {
      corrected = { count, grewAtMs: lastMs, sinceMs: corrected?.sinceMs ?? null, before };
    } else {
      corrected = { count, ...NO_GROWTH };
    }
    look(growth > 0 ? "bad" : isRecent ? "between" : "good", figure);
    // Written at once, as the count itself is.
    if (entry && growth > 0) changed.push(entry.concern);
    return changed;
  }

  function pressureVerdict(full: number | null): Verdict {
    if (full === null) return "unknown";
    const { beginPercent, endPercent } = WATCH_RULES["memory-pressure"];
    if (full >= beginPercent) return "bad";
    return full < endPercent ? "good" : "between";
  }

  /**
   * Its second half: what of the service has ended or failed. While an operation goes on its
   * states are on their way, so nothing is decided by them.
   */
  function serviceVerdict({ states, operations }: HelperService): [Verdict, part: "instance" | "model"] {
    const { definition, instance, model } = states;
    const hasEnded = instance.state === "ended" || instance.state === "failed";
    const part = hasEnded ? "instance" : "model";
    if (operations.some(({ state }) => state === "going")) return ["between", part];
    if (definition.state === "unknown") return ["unknown", part];
    if (definition.state !== "should-run") return ["good", part];
    if (hasEnded || model.state === "failed") return ["bad", part];
    if (model.state === "ready") return ["good", part];
    return [instance.state === "unknown" || model.state === "unknown" ? "unknown" : "between", part];
  }

  /** Not when one of the two is not known. */
  const isAnother = (before: string | null, now: string | null) => before !== null && now !== null && before !== now;

  /** Is this list's holder there, and not with another engine or model? */
  const stillHas = (before: Engine, holder: HostHolder | undefined): holder is HostHolder =>
    holder !== undefined && !isAnother(before.name, holder.engine) && !isAnother(before.model, holder.model);

  /** What a list does not say of an engine stays as it was last known; what it is called stays as it began. */
  const engineAfter = (before: Engine, holder: HostHolder): Engine => ({
    holderId: before.holderId,
    port: holder.enginePort ?? before.port,
    name: before.name ?? holder.engine,
    model: before.model ?? holder.model,
  });

  /** How hot or how busy a card is that is not read any more, nobody knows. */
  function endOfCard(card: number, atMs: number): HostConcern[] {
    return (["card-hot", "card-unheld"] as const).flatMap((kind) => {
      const key = keyOf(kind, { card });
      pending.delete(key);
      return held.has(key) ? [end(key, atMs, true)] : [];
    });
  }

  const ofKind = (kind: HostConcernKind) =>
    [...held].filter(([, { concern }]) => concern.kind === kind);

  /** What holds now, the oldest first. */
  const holding = (): HostConcern[] =>
    [...held]
      .sort(([a, { concern: one }], [b, { concern: two }]) => one.beganAtS - two.beganAtS || (a < b ? -1 : 1))
      .map(([, { concern }]) => concern);

  return {
    /** An answer of the cards' reader. givenUp: cards that are not in it and no longer expected. */
    cards(atMs: number, gpus: GpuReading[], givenUp: number[]): HostConcern[] {
      const changed: HostConcern[] = [];
      unanswered = null;
      if (ofKind("reader-silent").length > 0) {
        changed.push(
          ...observe({ kind: "reader-silent", subject: {}, atMs, verdict: "good", everyMs: intervalMs, endSamples: 1 }),
        );
      }
      for (const card of givenUp) {
        known.delete(card);
        const gone = keyOf("card-gone", { card });
        pending.delete(gone);
        if (held.has(gone)) changed.push({ ...end(gone, atMs, false), noLongerExpected: true });
        changed.push(...endOfCard(card, atMs));
      }
      const here = new Set(gpus.map(({ index }) => index));
      for (const index of here) known.add(index);
      for (const card of known) {
        const [gone] = observe({
          kind: "card-gone",
          subject: { card },
          atMs,
          verdict: here.has(card) ? "good" : "bad",
          everyMs: intervalMs,
          ...WATCH_RULES["card-gone"],
        });
        if (!gone) continue;
        changed.push(gone);
        if (gone.endedAtS === null) changed.push(...endOfCard(card, atMs));
      }
      for (const gpu of gpus) {
        const { beginSamples, endSamples } = WATCH_RULES["card-hot"];
        const unheld = WATCH_RULES["card-unheld"];
        changed.push(
          ...observe({
            kind: "card-hot",
            subject: { card: gpu.index },
            atMs,
            verdict: hotVerdict(gpu),
            figure: gpu.tempC,
            everyMs: intervalMs,
            beginSamples,
            endSamples,
          }),
          ...observe({
            kind: "card-unheld",
            subject: { card: gpu.index },
            atMs,
            verdict: unheldVerdict(gpu, atMs),
            figure: gpu.powerW,
            everyMs: intervalMs,
            beginSamples: unheld.beginSamples,
            beginAfterMs: unheld.beginAfterMs,
            endSamples: unheld.endSamples,
          }),
        );
      }
      return changed;
    },

    /** Each list as it comes, for the next answers of the cards' reader; null: it could not be read. */
    holders(newest: HostHolders | null): void {
      taken = newest && {
        atMs: newest.atMs,
        cards: new Set(newest.list.flatMap(({ cards }) => cards.map(({ index }) => index))),
      };
    },

    /**
     * The cards' reader starts anew, and with it the lists of the holders: of what ended
     * since its last answer nobody saw the moment, however short the pause was.
     */
    readerStarts(): void {
      taken = null;
      for (const kind of ["card-hot", "card-gone", "card-unheld", "engine-waiting"] as const) {
        for (const [, entry] of ofKind(kind)) entry.seenMs = null;
      }
    },

    /**
     * Nothing is read from now on, until the host allows it again. Readings from before and
     * after that are not in a row, however short it is, and of what ended meanwhile nobody saw
     * the moment: as after a restart. What the readings said stays, also the count of
     * corrected memory errors and that an engine tells no figures.
     */
    hostPauses(): void {
      pending.clear();
      unanswered = null;
      for (const entry of held.values()) {
        entry.seenMs = null;
        entry.ending = null;
        entry.without = null;
        // Of an engine this is told, and ends nothing.
        if (entry.concern.kind !== "engine-waiting") entry.absent = 0;
      }
    },

    /**
     * A sample of the server. expected: is the cards' reader to answer? Counted in
     * samples, not by the clock: that may be set, and the machine may stand still.
     */
    reader(atMs: number, expected: boolean): HostConcern[] {
      const [found] = ofKind("reader-silent");
      if (!expected) {
        unanswered = null;
        return found ? [end(found[0], atMs, true)] : [];
      }
      if (!unanswered || Math.abs(atMs - unanswered.lastMs) > ROW_INTERVALS * intervalMs) {
        unanswered = { sinceMs: atMs, lastMs: atMs, count: 0 };
      }
      unanswered.lastMs = atMs;
      unanswered.count++;
      if (unanswered.count <= WATCH_RULES["reader-silent"].afterSamples) return [];
      if (!found) return [begin("reader-silent", {}, unanswered.sinceMs, atMs, null)];
      found[1].seenMs = atMs;
      return [];
    },

    memory(atMs: number, { memoryUsedBytes: used, memoryTotalBytes: total }: Pick<HostReading, "memoryUsedBytes" | "memoryTotalBytes">): HostConcern[] {
      const { beginFreePercent, endFreePercent, beginSamples, endSamples } = WATCH_RULES["memory-low"];
      const rule = { kind: "memory-low", subject: {}, atMs, everyMs: intervalMs, beginSamples, endSamples } as const;
      if (used === null || total === null || total <= 0) return observe({ ...rule, verdict: "unknown" });
      const free = Math.max(0, ((total - used) / total) * 100);
      const verdict = free < beginFreePercent ? "bad" : free > endFreePercent ? "good" : "between";
      return observe({ ...rule, verdict, figure: tidy(free) });
    },

    volumes(atMs: number, list: HostVolume[]): HostConcern[] {
      const { beginPercent, endPercent, beginSamples, endSamples, goneAfterReads } = WATCH_RULES["volume-full"];
      const changed = list.flatMap(({ mount, fillPercent }) =>
        observe({
          kind: "volume-full",
          subject: { volume: mount },
          atMs,
          verdict: fillPercent >= beginPercent ? "bad" : fillPercent < endPercent ? "good" : "between",
          figure: fillPercent,
          everyMs: Math.max(VOLUMES_EVERY_MS, intervalMs),
          beginSamples,
          endSamples,
        }),
      );
      // One that does not answer is left out of the list, and so is one that is not
      // mounted any more: that one must not be told as full for ever.
      const here = new Set(list.map(({ mount }) => mount));
      for (const [key, entry] of ofKind("volume-full")) {
        if (here.has(entry.concern.subject.volume!)) continue;
        entry.absent++;
        if (entry.absent >= goneAfterReads) changed.push(end(key, atMs, true));
      }
      return changed;
    },

    /** One read of what the system reports about the machine. */
    health({ atMs, temperatures, arrays, memoryErrors, pressure }: HostHealth): HostConcern[] {
      const changed: HostConcern[] = [];
      const said = new Set<string>();
      const look = (kind: HealthConcern, subject: Subject, verdict: Verdict, figure: number | null, endsAtOnce = false) => {
        const { beginSamples } = WATCH_RULES[kind];
        const endSamples = endsAtOnce ? 1 : WATCH_RULES[kind].endSamples;
        if (verdict !== "unknown") said.add(keyOf(kind, subject));
        changed.push(...observe({ kind, subject, atMs, verdict, figure, everyMs: healthEveryMs, beginSamples, endSamples }));
      };
      for (const array of arrays ?? []) {
        // That none is missing is no figure of one that does not run.
        look("array-degraded", { array: array.name }, arrayVerdict(array), array.missing || null);
        // It is there: as long as it is not known to be whole its concern holds.
        const key = keyOf("array-degraded", { array: array.name });
        said.add(key);
        const entry = held.get(key);
        if (entry) entry.absent = 0;
      }
      for (const sensor of temperatures) {
        const { id, name, celsius } = sensor;
        const [verdict, isCool] = sensorVerdict(sensor);
        look("sensor-hot", { sensor: { id, name } }, verdict, celsius, isCool);
      }
      const uncorrected = memoryErrors?.uncorrected ?? null;
      look("memory-uncorrected", {}, uncorrected === null ? "unknown" : uncorrected > 0 ? "bad" : "good", uncorrected);
      const full = pressure?.memory.full ?? null;
      look("memory-pressure", {}, pressureVerdict(full), full);

      const count = memoryErrors?.corrected ?? null;
      if (count !== null) {
        changed.push(...takeCorrected(count, atMs, (verdict, figure) => look("memory-corrected", {}, verdict, figure)));
      }

      for (const kind of HEALTH_CONCERNS) {
        for (const [key, entry] of ofKind(kind)) {
          if (said.has(key)) continue;
          entry.absent++;
          if (entry.absent < WATCH_RULES[kind].goneAfterReads) continue;
          changed.push(end(key, atMs, true));
          // With its concern the growth is told: the next start must not begin another one.
          if (kind === "memory-corrected" && corrected) corrected = { ...corrected, ...NO_GROWTH };
        }
      }
      return changed;
    },

    /** To be kept beside the concerns. */
    corrected: () => corrected,

    /**
     * A round of the engines' figures and the holders it was for. While the same engine
     * is listed and may have figures that are not known a concern stays: an engine that
     * hangs completely does not answer for its page either. unanswered: the holders
     * whose page was asked and did not come.
     */
    engines(atMs: number, figures: HostEngineFigures[], holders: HostHolder[], unanswered: string[]): HostConcern[] {
      const { beginAfterMs, endSamples, goneAfterLists } = WATCH_RULES["engine-waiting"];
      const rule = { kind: "engine-waiting", everyMs: holdersEveryMs, beginAfterMs, endSamples } as const;
      const changed: HostConcern[] = [];
      const listed = new Map(holders.map((holder) => [holder.id, holder]));
      const keyOfHolder = (holderId: string) =>
        keyOf(rule.kind, { engine: { holderId, port: 0, name: null, model: null } });
      // A wait that is no concern yet belongs to one engine too, and goes with its holder.
      for (const [key, row] of pending) {
        if (row.kind !== rule.kind) continue;
        const before = row.subject.engine!;
        const holder = listed.get(before.holderId);
        if (stillHas(before, holder)) row.subject = { engine: engineAfter(before, holder) };
        else pending.delete(key);
      }
      // Nothing waits at an engine that is gone, or whose holder has another one now.
      for (const [key, entry] of ofKind("engine-waiting")) {
        const { subject } = entry.concern;
        const before = subject.engine!;
        const holder = listed.get(before.holderId);
        if (!stillHas(before, holder)) {
          changed.push(...observe({ ...rule, subject, atMs, verdict: "good" }));
          continue;
        }
        // Its holder was seen there, so its end will be too, unless the lists had a gap.
        const watched = entry.seenMs !== null && atMs - entry.seenMs <= ROW_INTERVALS * holdersEveryMs;
        if (watched) entry.seenMs = atMs;
        // Of an engine without a page no figure could ever end it: it was started anew.
        const isWithout = holder.engine === null ? before.name !== null : !holder.enginePage;
        if (!isWithout) entry.without = null;
        else {
          entry.without ??= { sinceMs: atMs, count: 0 };
          entry.without.count++;
          if (entry.without.count >= goneAfterLists) {
            changed.push(end(key, watched ? entry.without.sinceMs : atMs, !watched));
            continue;
          }
        }
        entry.unanswered = unanswered.includes(before.holderId);
        // Until its figures say something, below.
        entry.absent++;
        const engine = engineAfter(before, holder);
        entry.concern = { ...entry.concern, subject: { engine } };
        // Written at once: after a crash the file must know which engine it is about.
        if ((["port", "name", "model"] as const).some((fact) => engine[fact] !== before[fact])) changed.push(entry.concern);
      }
      // Holders that share a page have the same figures: they count for the one that
      // was followed before, else for the first.
      const ofPort = new Map<number, HostEngineFigures>();
      const followed = ({ holderId }: HostEngineFigures) =>
        held.has(keyOfHolder(holderId)) || pending.has(keyOfHolder(holderId));
      for (const each of figures) {
        const other = ofPort.get(each.port);
        if (listed.has(each.holderId) && (!other || (!followed(other) && followed(each)))) ofPort.set(each.port, each);
      }
      for (const each of ofPort.values()) {
        const entry = held.get(keyOfHolder(each.holderId));
        // One figure is an answer, also when the rule cannot decide by it.
        if (entry && (each.requestsWaiting !== null || each.tokensOutPerS !== null)) entry.absent = 0;
        const { engine, model } = listed.get(each.holderId)!;
        const subject = { engine: { holderId: each.holderId, port: each.port, name: engine, model } };
        const verdict = waitingVerdict(each);
        changed.push(...observe({ ...rule, subject, atMs: each.atMs, verdict, figure: each.requestsWaiting }));
      }
      return changed;
    },

    /** A list of the services that the host defines. The reason that is told is the newest. */
    services(atMs: number, list: HelperService[]): HostConcern[] {
      const { beginSamples, endSamples, goneAfterLists } = WATCH_RULES["service-down"];
      const rule = { kind: "service-down", atMs, everyMs: servicesEveryMs, beginSamples, endSamples } as const;
      const changed: HostConcern[] = [];
      const listed = new Set<string>();
      for (const service of list) {
        const [verdict, part] = serviceVerdict(service);
        const subject: Subject = { service: { name: service.name, part, reason: service.states[part].reason } };
        const key = keyOf(rule.kind, subject);
        listed.add(key);
        const entry = held.get(key);
        // It is there: as long as nothing can be decided its concern holds.
        if (entry) entry.absent = 0;
        if (verdict === "bad") {
          const row = pending.get(key);
          if (row) row.subject = subject;
          if (entry && JSON.stringify(entry.concern.subject) !== JSON.stringify(subject)) {
            entry.concern = { ...entry.concern, subject };
            // Written at once: its sentence is made of it.
            changed.push(entry.concern);
          }
        }
        changed.push(...observe({ ...rule, subject, verdict }));
      }
      // Two lists with one between them that did not have it are not in a row.
      for (const [key, row] of pending) if (row.kind === rule.kind && !listed.has(key)) pending.delete(key);
      for (const [key, entry] of ofKind(rule.kind)) {
        if (listed.has(key)) continue;
        entry.absent++;
        if (entry.absent >= goneAfterLists) changed.push(end(key, atMs, true));
      }
      return changed;
    },

    /**
     * The list of the services is not known any more, which is no end: what is open stays. Lists
     * from before and after that are not in a row, and of what ended meanwhile nobody saw the moment.
     */
    servicesUnknown(): void {
      for (const [key, row] of pending) if (row.kind === "service-down") pending.delete(key);
      for (const [, entry] of ofKind("service-down")) {
        entry.seenMs = null;
        entry.absent = 0;
      }
    },

    /** These are not read any more: whatever of them holds has an end nobody saw. */
    drop(atMs: number, kinds: HostConcernKind[]): HostConcern[] {
      if (kinds.includes("reader-silent")) unanswered = null;
      if (kinds.includes("memory-corrected")) corrected = null;
      return kinds.flatMap(ofKind).map(([key]) => end(key, atMs, true));
    },

    held: holding,

    /** How many rows of readings have not become a concern yet. */
    pendingCount: () => pending.size,

    /** The same as it is told: of an engine also that no figure of it comes any more, and why. */
    told(): HostConcern[] {
      const { noFiguresAfterLists } = WATCH_RULES["engine-waiting"];
      return holding().map((concern) => {
        const { absent, unanswered } = held.get(keyOf(concern.kind, concern.subject))!;
        if (concern.kind !== "engine-waiting" || absent < noFiguresAfterLists) return concern;
        return { ...concern, noFigures: unanswered ? "unanswered" : "unknown" };
      });
    },
  };
}

export type HostWatch = {
  /**
   * Each takes one reading. They throw when what changed cannot be written; it is
   * then written with a later sample of the server.
   */
  takeCards(atMs: number, gpus: GpuReading[], givenUp?: number[]): void;
  /** The cards' reader starts anew, after a start or a pause: its answers count from here. */
  startCards(): void;
  /** readerExpected: is the cards' reader to answer? Not during a pause, and not without cards. */
  takeServer(atMs: number, host: Pick<HostReading, "memoryUsedBytes" | "memoryTotalBytes">, readerExpected: boolean): void;
  /**
   * A list of the holders as soon as it comes, whether engines are read or not; null: it
   * could not be read, so the one before is no longer true. Changes nothing by itself: the
   * next answer of the cards' reader is judged with it.
   */
  takeHolders(holders: HostHolders | null): void;
  takeVolumes(atMs: number, list: HostVolume[]): void;
  /** unanswered: the holders whose engine's page was asked after this list and did not come. */
  takeEngines(atMs: number, figures: HostEngineFigures[], holders: HostHolder[], unanswered?: string[]): void;
  /** A run the record of runs saw for the first time, or found gone; unseen: the holders were not read when that happened. */
  takeRun(kind: HostHappening["kind"], run: HostRun, unseen: boolean): void;
  /** health: one read of what the system reports about the machine. */
  takeHealth(health: HostHealth): void;
  /** A list of the services that the host defines, as it came; null: it is not known any more. */
  takeServices(told: { atMs: number; list: HelperService[] } | null): void;
  drop(atMs: number, kinds: HostConcernKind[]): void;
  /**
   * The host pauses all reading, or the monitor starts in such a pause: told once each time,
   * and no reading is given until its end. What needed a look stays as it is, and nothing
   * begins or ends by the silence. Whether nothing needs a look is not known from here on,
   * until there are enough new readings. It throws as the others do.
   */
  hostPauses(atMs: number): void;
  /**
   * Null while nothing is known to need a look and there are not yet three samples of the
   * server and, where the cards' reader is to answer, three answers of it in a row.
   */
  now(): HostWatchNow | null;
  /** Without the time in which the holders were not read: the record of runs has that. */
  query(rangeS: number): Omit<HostEvents, "holdersUnread">;
  /** Writes what the file does not have yet: the last word before the store closes. */
  flush(): void;
};

function briefOf(run: HostRun): HostHappening["run"] {
  const { id, kind, container, account, engine, model, program, cards } = run;
  const { startedAtS, firstSeenS, lastSeenS, endedAtS, endedUnseen, beganUnseen, usage } = run;
  const times = { startedAtS, firstSeenS, lastSeenS, endedAtS, endedUnseen, ...(beganUnseen && { beganUnseen }) };
  return { id, kind, container, account, engine, model, program, cards, ...times, usage };
}

/** What holds now ends after all others. */
const endOf = ({ endedAtS }: HostConcern) => endedAtS ?? Number.MAX_SAFE_INTEGER;

export function createHostWatch({
  store,
  now = Date.now,
  newId = () => crypto.randomUUID(),
  cards = [],
  ...rhythm
}: {
  store: Pick<
    HostMonitorStore,
    "openConcerns" | "eventsIn" | "saveEvents" | "unsampledIn" | "readState" | "writeState"
  >;
  intervalMs: number;
  holdersEveryMs: number;
  /** How far apart the reads of the server's health are. */
  healthEveryMs?: number;
  /** The same of the lists of the services, in rest. */
  servicesEveryMs?: number;
  /** The cards the monitor remembers, those that are missing among them. */
  cards?: number[];
  now?: () => number;
  newId?: () => string;
}): HostWatch {
  const before = store.openConcerns();
  const remembered = ({ subject }: HostConcern) => subject.card === undefined || cards.includes(subject.card);
  /** What the file says of the corrected memory errors. */
  let correctedInFile = store.readState(CORRECTED_STATE_KEY);
  const corrected = correctedOf(correctedInFile);
  /** What the file does not have yet. */
  const unsaved = new Map<string, HostConcern>();
  let holding = before.filter(remembered);
  // The count is written before its concern: after a power cut the file may have a growth
  // or an end that the concern does not have yet.
  const startMs = now();
  if (corrected) {
    const { grewAtMs, sinceMs } = corrected;
    const counted = countedSince(corrected);
    const isOver = ({ beganAtS }: HostConcern) =>
      grewAtMs === null || (sinceMs !== null && beganAtS < secondsOf(sinceMs));
    let isTold = false;
    holding = holding.flatMap((concern) => {
      if (concern.kind !== "memory-corrected") return concern;
      if (isOver(concern)) {
        const endedAtS = Math.max(concern.beganAtS, secondsOf(sinceMs ?? startMs));
        unsaved.set(concern.id, { ...concern, endedAtS, endedUnseen: true });
        return [];
      }
      isTold = true;
      if (counted === null || counted === concern.figure) return concern;
      const known = { ...concern, figure: counted };
      unsaved.set(known.id, known);
      return known;
    });
    if (!isTold && isRecentGrowth(grewAtMs, startMs)) {
      const concern: HostConcern = {
        id: newId(),
        kind: "memory-corrected",
        subject: {},
        // The clock may have been set back.
        beganAtS: secondsOf(Math.min(sinceMs ?? grewAtMs, startMs)),
        endedAtS: null,
        endedUnseen: false,
        figure: counted,
      };
      holding.push(concern);
      unsaved.set(concern.id, concern);
    }
  }
  const rules = createWatchRules({ ...rhythm, cards, corrected, before: holding, newId });
  /** What may change of a concern while it holds. */
  const stateOf = ({ figure, subject }: HostConcern) => JSON.stringify([figure, subject]);
  /** That of every concern that has no end in the file. */
  const openInFile = new Map(before.map((concern) => [concern.id, stateOf(concern)]));
  // A card the monitor knows nothing of, as after its list was lost, is not looked for.
  for (const concern of before) {
    if (remembered(concern)) continue;
    const endedAtS = Math.max(concern.beganAtS, secondsOf(now()));
    unsaved.set(concern.id, { ...concern, endedAtS, endedUnseen: true });
  }
  /** Since when events are kept: noted once, at the first start with this record. */
  let sinceMs = Number(store.readState(SINCE_STATE_KEY)) || 0;
  let sinceSaved = sinceMs > 0;
  if (!sinceSaved) sinceMs = now();
  /** The samples of the server, and what the last one said of the cards' reader. */
  let samples = 0;
  let readerExpected = false;
  /** The reader's answers in a row since it was started, counted until there are enough, and the time of the last one. */
  let cardAnswers = 0;
  let cardsMs = -Infinity;
  let waiting: HostHappening[] = [];
  let figuresSavedMs = -Infinity;
  let lastMs: number | null = null;

  /**
   * Bounds what waits while the file cannot be written: what ended first goes. One
   * that the file has open stays, or it would be open there for ever.
   */
  function dropOldest(): void {
    const ended = [
      ...[...unsaved.values()]
        .filter(({ id, endedAtS }) => endedAtS !== null && !openInFile.has(id))
        .map((concern) => ({ id: concern.id, atS: endOf(concern) })),
      ...waiting.map(({ id, atS }) => ({ id, atS })),
    ];
    if (ended.length <= MAX_WAITING) return;
    const gone = new Set(
      ended.sort((a, b) => a.atS - b.atS).slice(0, ended.length - MAX_WAITING).map(({ id }) => id),
    );
    for (const id of gone) unsaved.delete(id);
    waiting = waiting.filter(({ id }) => !gone.has(id));
  }

  function save(): void {
    // Before any write: each of them may be the one that fails.
    dropOldest();
    if (!sinceSaved) {
      store.writeState(SINCE_STATE_KEY, String(sinceMs));
      sinceSaved = true;
    }
    const known = rules.corrected();
    const counted = known && JSON.stringify(known);
    if (counted !== correctedInFile) {
      store.writeState(CORRECTED_STATE_KEY, counted);
      correctedInFile = counted;
    }
    if (unsaved.size === 0 && waiting.length === 0) return;
    store.saveEvents({ concerns: [...unsaved.values()], happenings: waiting });
    for (const concern of unsaved.values()) {
      if (concern.endedAtS === null) openInFile.set(concern.id, stateOf(concern));
      else openInFile.delete(concern.id);
    }
    unsaved.clear();
    waiting = [];
  }

  /** What got worse since it was written. */
  function noteFigures(): void {
    for (const concern of rules.held()) {
      if (unsaved.has(concern.id) || openInFile.get(concern.id) !== stateOf(concern)) {
        unsaved.set(concern.id, concern);
      }
    }
  }

  /** The part of a range before events were kept; the history itself may go back further. */
  function beforeRecord(fromS: number, toS: number): HostEvents["unknown"] {
    const untilS = Math.min(toS, secondsOf(sinceMs));
    return untilS > fromS ? [{ fromS, toS: untilS }] : [];
  }

  function take(atMs: number, changed: HostConcern[]): void {
    // Some readings are of a moment a little before the newest sample.
    if (lastMs === null || atMs > lastMs) lastMs = atMs;
    for (const concern of changed) unsaved.set(concern.id, concern);
    if (changed.length > 0) save();
  }

  /**
   * Is it enough to say that nothing needs a look? The answers of the cards' reader count
   * only where it is to answer: not without cards, and not during a pause.
   */
  function lookedAtAll(): boolean {
    if (samples < LONGEST_BEGIN) return false;
    return !readerExpected || cardAnswers >= CARD_ANSWERS;
  }

  return {
    takeCards(atMs, gpus, givenUp = []) {
      if (cardAnswers < CARD_ANSWERS) {
        const inRow = atMs >= cardsMs && atMs - cardsMs <= ROW_INTERVALS * rhythm.intervalMs;
        cardAnswers = inRow ? cardAnswers + 1 : 1;
        cardsMs = atMs;
      }
      take(atMs, rules.cards(atMs, gpus, givenUp));
    },
    startCards() {
      rules.readerStarts();
      readerExpected = true;
      cardAnswers = 0;
      cardsMs = -Infinity;
    },
    takeHolders: (holders) => rules.holders(holders),
    takeVolumes: (atMs, list) => take(atMs, rules.volumes(atMs, list)),
    takeEngines: (atMs, figures, holders, unanswered = []) =>
      take(atMs, rules.engines(atMs, figures, holders, unanswered)),
    takeHealth: (health) => take(health.atMs, rules.health(health)),
    takeServices(told) {
      if (told === null) rules.servicesUnknown();
      else take(told.atMs, rules.services(told.atMs, told.list));
    },
    drop(atMs, kinds) {
      for (const concern of rules.drop(atMs, kinds)) unsaved.set(concern.id, concern);
      save();
    },

    hostPauses(atMs) {
      rules.hostPauses();
      samples = 0;
      cardAnswers = 0;
      cardsMs = -Infinity;
      // After a start nothing was read yet, and what is open would not be told.
      lastMs ??= atMs;
      // No sample comes that would write it.
      noteFigures();
      save();
    },

    takeServer(atMs, host, expected) {
      lastMs = atMs;
      samples++;
      readerExpected = expected;
      const changed = [...rules.reader(atMs, expected), ...rules.memory(atMs, host)];
      for (const concern of changed) unsaved.set(concern.id, concern);
      if (figuresSavedMs === -Infinity || atMs < figuresSavedMs) figuresSavedMs = atMs;
      if (atMs - figuresSavedMs >= FIGURE_EVERY_MS) {
        figuresSavedMs = atMs;
        noteFigures();
      }
      // Also what could not be written before.
      save();
    },

    takeRun(kind, run, unseen) {
      // One that began unseen is told when it was first seen: its holder's own start may
      // lie days before it took a card.
      const atS = kind === "run-ended" ? (run.endedAtS ?? run.lastSeenS) : run.firstSeenS;
      waiting.push({ id: newId(), kind, atS, unseen, run: briefOf(run) });
      save();
    },

    now() {
      const concerns = rules.told();
      // A reader that was found silent is a concern itself.
      if (lastMs === null || (concerns.length === 0 && !lookedAtAll())) return null;
      return { atMs: lastMs, concerns };
    },

    query(rangeS) {
      const toS = secondsOf(now());
      const fromS = toS - rangeS;
      const saved = store.eventsIn(fromS, toS, MAX_EVENTS + 1);
      const concerns = new Map(saved.concerns.map((concern) => [concern.id, concern]));
      // The file may be behind; what is known here counts.
      for (const concern of unsaved.values()) {
        if (concern.beganAtS <= toS && endOf(concern) >= fromS) concerns.set(concern.id, concern);
        else concerns.delete(concern.id);
      }
      for (const concern of rules.told()) concerns.set(concern.id, concern);
      const happenings = [...saved.happenings, ...waiting.filter(({ atS }) => atS >= fromS && atS <= toS)];
      // Too many: those that ended first go. What still holds stays, however old.
      const all = [
        ...[...concerns.values()].map((concern) => ({ endS: endOf(concern), beganS: concern.beganAtS, concern, happening: null })),
        ...happenings.map((happening) => ({ endS: happening.atS, beganS: happening.atS, concern: null, happening })),
      ].sort((a, b) => b.endS - a.endS || b.beganS - a.beganS);
      // What began in the same second is told by its first card.
      const cardOf = ({ concern, happening }: (typeof all)[number]) =>
        concern?.subject.card ?? happening?.run.cards[0] ?? -1;
      const told = all
        .slice(0, MAX_EVENTS)
        .sort((a, b) => a.beganS - b.beganS || cardOf(a) - cardOf(b));
      return {
        fromS,
        toS,
        concerns: told.flatMap(({ concern }) => concern ?? []),
        happenings: told.flatMap(({ happening }) => happening ?? []),
        truncated: all.length > MAX_EVENTS,
        unknown: joinStretches([...beforeRecord(fromS, toS), ...store.unsampledIn(fromS, toS)], rangeS, MAX_UNKNOWN),
      };
    },

    flush() {
      noteFigures();
      save();
    },
  };
}
