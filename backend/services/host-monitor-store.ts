// The history of the host monitor (design: docs/plans/2026-12-22-host-monitor-design.md).
//
// Three tiers: the last hour sample by sample in memory, and in a SQLite file
// of its own one row per minute for 48 hours and one row per quarter of an hour
// for 30 days, each with the lowest, the mean and the highest figure. A sample
// updates its minute and its quarter in one transaction, so a crash loses at
// most one sample. The file is disposable: without it only charts and the
// record of earlier runs are missing.
//
// A figure that was not reported is not stored, so a gap stays a gap.
//
// The same file keeps the runs (who held the cards when) and the stretches in
// which nobody read them. What a run is and when it is written is decided in
// host-monitor-runs.ts; here are only the rows. The same holds for the events:
// what needed a look and when a run began or ended (host-monitor-watch.ts).
//
// The counts of what the monitor reads (host-monitor-reads.ts) are rows of the two tables
// too, but no lines of a chart: they are never in memory, and their series are a fixed
// list beside the limit of the others.

import { Database } from "bun:sqlite";
import { chmodSync, closeSync, mkdirSync, openSync } from "node:fs";
import { join } from "node:path";
import {
  HOST_READ_SERIES,
  OTHERS_COUNTED_SERIES,
  readSeries,
  type HostReadRow,
  type HostReadSum,
} from "./host-monitor-reads";
import type { Reason } from "./host-services-types";
import type {
  HostConcern,
  HostConcernKind,
  HostHappening,
  HostHistory,
  HostHistorySpan,
  HostRun,
  HostRuns,
  HostRunSteady,
  HostRunUsage,
  HostSeriesInfo,
} from "./host-monitor-types";

export const HOST_MONITOR_FILE = "host-monitor.sqlite";
/** The example cards record here, never beside real figures. */
export const HOST_MONITOR_SYNTHETIC_FILE = "host-monitor-synthetic.sqlite";
/** The most rows one prune() deletes; a full batch means there may be more. */
export const PRUNE_BATCH_ROWS = 5_000;

const RAW_KEEP_MS = 3_600_000;
/** One sample a second for an hour, the shortest interval there is. */
const RAW_MAX_SAMPLES = 3_600;
/** The most series the store has room for, beside those of HOST_READ_SERIES. */
export const MAX_SERIES = 256;
const MAX_STEPS = 720;

type Tier = { table: "minutes" | "quarters"; bucketS: 60 | 900; keepS: number };
const MINUTES: Tier = { table: "minutes", bucketS: 60, keepS: 48 * 3_600 };
const QUARTERS: Tier = { table: "quarters", bucketS: 900, keepS: 30 * 86_400 };
const TIERS = [MINUTES, QUARTERS];

/** Runs and unread stretches stay this long after their end, like the coarsest tier. */
const RUNS_KEEP_S = QUARTERS.keepS;
/** The most runs the record keeps. */
export const MAX_RUNS = 5_000;
/** The events have no age limit of their own: the ranges end after 30 days. */
const MAX_EVENTS = 2_000;
const LAST_LIST_KEY = "holdersListAtMs";
const INTERVALS_KEY = "sampleIntervals";
/** Recorded with every sample of the server, whatever else can be read. */
const SERVER_KEY = "host.mem";
/**
 * The server is read with every sample, but not in a pause by the file: then only the marker
 * (OTHERS_COUNTED_SERIES) is written, which an older version did not know. So the larger of the
 * two counts of a row says how often there was a sample that counted.
 */
const COUNTED_KEY = readSeries("server");

/** Whole minutes in a row from fromS on: of every series that was asked for the mean of each, null where it has none. */
export type MinuteMeans = { fromS: number; means: Map<string, Array<number | null>> };
/** One series over a stretch: its mean and highest figure, and how many seconds have one. */
export type StretchFigures = { avg: number; max: number; coveredS: number };

/** What was read between two moments, from the whole rows of one table; fromS equals toS when there is none. */
export type ReadsBetween = {
  fromS: number;
  toS: number;
  stepS: 60 | 900;
  /** In how many of these seconds the monitor counted at all; worked out row by row, see countedS. */
  sampledS: number;
  /**
   * Were the reads of the rest of DeckTerm counted all that time? Not where one of the rows
   * is, also only in part, from a version that did not count them, nor where there is none.
   */
  othersCounted: boolean;
  /** By key; a series without a row is absent. */
  sums: Map<string, HostReadSum>;
};

export type HostMonitorStore = {
  /**
   * Records one moment; a null is not stored. reads: the counts of the reads that have ended
   * and were not written yet, each into the rows of its own minute; all of it or nothing.
   */
  record(atMs: number, values: Record<string, number | null>, reads?: HostReadRow[]): void;
  /**
   * The counts between two moments: only from rows that lie inside as a whole and are
   * written completely, all of one table, that of span(). sampledS is the length of the rows
   * that have as many samples as were due, whether the server was read with them or a pause
   * by the file held that back, and of the others the time that their samples stand for. It
   * is exact to two samples a row: a timer that is a little late every time loses one now
   * and then, and that is no time in which nothing was counted.
   */
  readsBetween(fromS: number, toS: number): ReadsBetween;
  query(
    keys: string[],
    rangeS: number,
    info: (key: string) => HostSeriesInfo,
  ): HostHistory;
  /**
   * The steps between two moments, all from one table and never from memory, and of
   * every series what figuresIn says of the same stretch. What lies ahead of now is cut,
   * and so is what lies before the first quarter of an hour that is kept.
   */
  span(
    keys: string[],
    fromS: number,
    toS: number,
    info: (key: string) => HostSeriesInfo,
  ): HostHistorySpan;
  /**
   * The figures of a stretch, exact to a minute, or to a quarter of an hour where
   * the minutes no longer reach. A series with nothing in it is absent. untilS: how
   * far the row that is still being written goes, by default to now; a caller that
   * ends at the newest sample gives its moment. nowS: the moment that says how far the
   * minutes reach, by default now; one that has looked at the clock already gives its own.
   */
  figuresIn(keys: string[], fromS: number, toS: number, untilS?: number, nowS?: number): Map<string, StretchFigures>;
  /**
   * The whole minutes between two moments, from the rows of a minute alone: only
   * those that figuresIn takes from these rows too, so none after 48 hours.
   */
  minutesIn(keys: string[], fromS: number, toS: number): MinuteMeans;
  /**
   * Deletes up to PRUNE_BATCH_ROWS outdated rows and says how many it deleted. A
   * series with nothing left then gives its place back.
   */
  prune(): number;
  close(): void;
  /** Without the counts of the reads, which take nobody's place. */
  seriesCount(): number;
  /** The keys that begin like this, the oldest series first. */
  seriesKeys(prefix: string): string[];
  /** Figures left out because there were 256 series already. */
  ignoredCount(): number;
  /** A small fact kept beside the history, such as the quiet switch. */
  readState(key: string): string | null;
  writeState(key: string, value: string | null): void;
  /** The runs without an end. Here and in runsIn a row that is not a run's is left out. */
  openRuns(): HostRun[];
  /** Is there a row of this holder that began in this second? */
  hasRun(id: string, firstSeenS: number): boolean;
  /** What names each row of a run, whether the rest of the row fits or not. */
  runKeys(): Array<Pick<HostRun, "id" | "firstSeenS">>;
  /** The run of this holder that began in this second; null without a row, and for one that is not a run's. */
  runAt(id: string, firstSeenS: number): HostRun | null;
  /**
   * Which of these containers have a row of a run, whenever that was; each is named by the
   * beginning of its id, in small hex digits. One read, which uses the key.
   */
  containersWithRuns(shortIds: string[]): string[];
  /**
   * The runs that say nothing of a steady part, not even that they have none, and that
   * ended while minutes are kept: at most limit, those that ended last first.
   */
  runsWithoutSteady(limit: number): HostRun[];
  /** Writes these together or not at all, each into the row of its run; nothing else in the row changes. */
  saveSteady(found: Array<Pick<HostRun, "id" | "firstSeenS"> & { steady: HostRunSteady | null }>): void;
  /** The runs that overlap a range, oldest first; of more than limit those that ended last. */
  runsIn(fromS: number, toS: number, limit: number): HostRun[];
  /** The unread stretches that overlap a range, whole, oldest first. */
  unreadIn(fromS: number, toS: number): HostRuns["unknown"];
  /** When the last saved list of holders was read, or null before the first. */
  lastListAtMs(): number | null;
  /** Writes these together or not at all. A run that is there already is replaced, a stretch keeps its later end. */
  saveRuns(saved: { runs: HostRun[]; unread: HostRuns["unknown"]; listAtMs: number }): void;
  /** The concerns without an end. Here and in eventsIn a row that does not fit is left out. */
  openConcerns(): HostConcern[];
  /** The events that overlap a range; of more than limit those that ended last. */
  eventsIn(fromS: number, toS: number, limit: number): HostEventRows;
  /**
   * Writes these together or not at all; one that is there already is replaced. Of
   * more than 2000 rows those that ended first go, never one without an end.
   */
  saveEvents(saved: HostEventRows): void;
  /**
   * The stretches of a range without any sample of the server, oldest first: exact
   * to a minute, or to a quarter of an hour where the minutes do not reach.
   */
  unsampledIn(fromS: number, toS: number): HostRuns["unknown"];
};

/**
 * The first full quarter whose minutes are all still there; before it some may already
 * be deleted. The one border between the two tables, for figures and steps alike.
 */
const minutesFromS = (nowS: number) => Math.ceil((nowS - MINUTES.keepS) / QUARTERS.bucketS) * QUARTERS.bucketS;

/** The first quarter that prune() leaves; rows before it may still be there, but only until it comes to them. */
const quartersFromS = (nowS: number) =>
  Math.ceil((Math.floor(nowS) - QUARTERS.keepS) / QUARTERS.bucketS) * QUARTERS.bucketS;

/**
 * A span as it is answered: cut at the second of now and at the first quarter that is
 * kept, and with the one table its steps come from: the minutes when it begins where
 * figuresIn takes them too, else the quarters for all of it. One that lies wholly ahead
 * or wholly before is empty. Both tables begin at a full row, so no span touches more
 * rows than its table keeps: 2880 of either.
 */
function answeredSpan(fromS: number, toS: number, nowS: number): { fromS: number; toS: number; tier: Tier } {
  const cut = (atS: number) => Math.max(quartersFromS(nowS), Math.min(atS, Math.floor(nowS)));
  const startS = cut(fromS);
  return { fromS: startS, toS: cut(toS), tier: startS >= minutesFromS(nowS) ? MINUTES : QUARTERS };
}

export type HostEventRows = { concerns: HostConcern[]; happenings: HostHappening[] };

type RunRow = {
  id: string;
  firstSeenS: number;
  lastSeenS: number;
  endedAtS: number | null;
  endedUnseen: number;
  facts: string;
};
const RUN_COLUMNS = `id, first_seen_s AS firstSeenS, last_seen_s AS lastSeenS,
  ended_at_s AS endedAtS, ended_unseen AS endedUnseen, facts`;

const isText = (value: unknown): value is string => typeof value === "string";
const isTextOrNull = (value: unknown): value is string | null => value === null || isText(value);
const isFigureOrNull = (value: unknown): value is number | null =>
  value === null || Number.isFinite(value);
const isCard = (value: unknown): value is number => Number.isInteger(value) && Number(value) >= 0;
const isPortOrNull = (value: unknown): value is number | null =>
  value === null || (Number.isInteger(value) && Number(value) >= 1 && Number(value) <= 65_535);
const isSetting = (value: any): value is HostRun["settings"][number] =>
  isText(value?.name) && isText(value?.value);

const isAmount = (value: unknown): value is number => Number.isFinite(value) && Number(value) >= 0;
const isCount = (value: unknown): value is number => Number.isInteger(value) && Number(value) >= 0;
const isAmountOrNull = (value: unknown): value is number | null =>
  value === null || isAmount(value);

/** What a run used, or null when the row has none (an older file) or it does not fit. */
function usageOf(facts: any): HostRunUsage | null {
  if (typeof facts !== "object" || facts === null) return null;
  const { utilPercent, powerW, energyWh, hottestC, coveredS, lengthS } = facts;
  // A row from before the engines' figures were read has none of these.
  const { tokensOut = null, tokensOutPerS = null } = facts;
  // One with a count that does not say whether there may be more: there may.
  const { tokensOutMore = tokensOut !== null } = facts;
  const fits =
    [utilPercent, powerW, energyWh, hottestC, tokensOut, tokensOutPerS].every(isAmountOrNull) &&
    [coveredS, lengthS].every(isAmount) &&
    coveredS <= lengthS &&
    // A share of the whole, and energy is power over time: one is not there without the other.
    (utilPercent ?? 0) <= 100 &&
    (powerW === null) === (energyWh === null) &&
    typeof tokensOutMore === "boolean" &&
    (!tokensOutMore || tokensOut !== null);
  if (!fits) return null;
  const cards = { utilPercent, powerW, energyWh, hottestC, coveredS, lengthS };
  return { ...cards, tokensOut, tokensOutMore, tokensOutPerS };
}

/** A run's steady part, or null when the row has none or it does not fit. */
function steadyOf(facts: any): HostRunSteady | null {
  if (typeof facts !== "object" || facts === null) return null;
  const { fromS, toS, utilPercent, powerW, hottestC, coveredS, tokensOutPerS, tokensCoveredS } = facts;
  const fits =
    [fromS, toS, coveredS, tokensCoveredS ?? 0].every(isCount) &&
    [utilPercent, powerW, hottestC, tokensOutPerS].every(isAmountOrNull) &&
    (utilPercent ?? 0) <= 100 &&
    fromS < toS &&
    Math.max(coveredS, tokensCoveredS ?? 0) <= toS - fromS &&
    // A rate and the time it covers are not there without each other.
    tokensCoveredS !== undefined &&
    (tokensOutPerS === null) === (tokensCoveredS === null);
  if (!fits) return null;
  return { fromS, toS, utilPercent, powerW, hottestC, coveredS, tokensOutPerS, tokensCoveredS };
}

/** A row as a run, field by field: nothing else in it gets any further. Null when it does not fit. */
function runOf(row: RunRow): HostRun | null {
  let facts: any;
  try {
    facts = JSON.parse(row.facts);
  } catch {
    return null;
  }
  if (typeof facts !== "object" || facts === null) return null;
  const { kind, container, account, own, engine, model, program } = facts;
  const { settings, cards, startedAtS, peakMemoryBytes } = facts;
  // A row from before the engines' ports on this server were told has none.
  const { enginePort = null, beganUnseen, label } = facts;
  if (
    (kind !== "container" && kind !== "process") ||
    ![container, account, engine, model, program].every(isTextOrNull) ||
    typeof own !== "boolean" ||
    !Array.isArray(settings) ||
    !settings.every(isSetting) ||
    !isPortOrNull(enginePort) ||
    !Array.isArray(cards) ||
    !cards.every(isCard) ||
    !isFigureOrNull(startedAtS) ||
    !isFigureOrNull(peakMemoryBytes)
  ) {
    return null;
  }
  return {
    id: row.id,
    kind,
    container,
    account,
    own,
    engine,
    model,
    program,
    settings: settings.map(({ name, value }) => ({ name, value })),
    enginePort,
    cards,
    startedAtS,
    firstSeenS: row.firstSeenS,
    lastSeenS: row.lastSeenS,
    endedAtS: row.endedAtS,
    endedUnseen: row.endedUnseen === 1,
    ...(beganUnseen === true && { beganUnseen }),
    peakMemoryBytes,
    usage: usageOf(facts.usage),
    steady: steadyOf(facts.steady),
    ...(isTextOrNull(label) && { label }),
  };
}

type EventRow = { id: string; kind: string; beganAtS: number; endedAtS: number | null; facts: string };
const EVENT_COLUMNS = "id, kind, began_at_s AS beganAtS, ended_at_s AS endedAtS, facts";

/** What a concern of each kind is about, field by field; null when it does not fit. */
const SUBJECTS: Record<HostConcernKind, (subject: any) => HostConcern["subject"] | null> = {
  "card-hot": cardSubject,
  "card-gone": cardSubject,
  "card-unheld": cardSubject,
  "reader-silent": () => ({}),
  "memory-low": () => ({}),
  "volume-full": (subject) => (isText(subject?.volume) ? { volume: subject.volume } : null),
  "engine-waiting": (subject) => {
    const { holderId, port = null, name, model } = subject?.engine ?? {};
    if (!isText(holderId) || port === null || !isPortOrNull(port)) return null;
    return isTextOrNull(name) && isTextOrNull(model) ? { engine: { holderId, port: Number(port), name, model } } : null;
  },
  "array-degraded": (subject) => (isText(subject?.array) ? { array: subject.array } : null),
  "memory-uncorrected": () => ({}),
  "memory-corrected": () => ({}),
  "sensor-hot": (subject) => {
    const { id, name } = subject?.sensor ?? {};
    return isText(id) && isText(name) ? { sensor: { id, name } } : null;
  },
  "memory-pressure": () => ({}),
  "service-down": (subject) => {
    const { name, part, reason } = subject?.service ?? {};
    if (!isText(name) || (part !== "instance" && part !== "model") || !isTextOrNull(reason)) return null;
    return { service: { name, part, reason: reason as Reason | null } };
  },
};

function cardSubject(subject: any): HostConcern["subject"] | null {
  return isCard(subject?.card) ? { card: subject.card } : null;
}

function runBriefOf(run: any): HostHappening["run"] | null {
  if (typeof run !== "object" || run === null) return null;
  const { id, kind, container, account, engine, model, program, cards } = run;
  const { startedAtS, firstSeenS, lastSeenS, endedAtS, endedUnseen, beganUnseen, usage } = run;
  const fits =
    isText(id) &&
    (kind === "container" || kind === "process") &&
    [container, account, engine, model, program].every(isTextOrNull) &&
    Array.isArray(cards) &&
    cards.every(isCard) &&
    [firstSeenS, lastSeenS].every(isCount) &&
    [startedAtS, endedAtS].every(isFigureOrNull) &&
    typeof endedUnseen === "boolean";
  if (!fits) return null;
  const told = { id, kind, container, account, engine, model, program, cards };
  const times = { startedAtS, firstSeenS, lastSeenS, endedAtS, endedUnseen, ...(beganUnseen === true && { beganUnseen }) };
  return { ...told, ...times, usage: usageOf(usage) };
}

/** An event's facts; null when they cannot be read: no JSON, or no object. */
function factsOf(text: string): any {
  try {
    const facts = JSON.parse(text);
    return typeof facts === "object" && !Array.isArray(facts) ? facts : null;
  } catch {
    return null;
  }
}

/** The rows as events, field by field; one that does not fit or cannot be read is left out. */
function eventsOf(rows: EventRow[]): HostEventRows {
  const concerns: HostConcern[] = [];
  const happenings: HostHappening[] = [];
  for (const { id, kind, beganAtS, endedAtS, facts: text } of rows) {
    const facts = factsOf(text);
    if (facts === null) continue;
    if (kind === "run-began" || kind === "run-ended") {
      const run = runBriefOf(facts.run);
      if (run) happenings.push({ id, kind, atS: beganAtS, unseen: facts.unseen === true, run });
    } else if (Object.hasOwn(SUBJECTS, kind)) {
      const subject = SUBJECTS[kind as HostConcernKind](facts.subject);
      const { figure = null, endedUnseen = false } = facts;
      const givenUp = kind === "card-gone" && facts.noLongerExpected === true;
      if (!subject || !isFigureOrNull(figure) || typeof endedUnseen !== "boolean") continue;
      concerns.push({ id, kind: kind as HostConcernKind, subject, beganAtS, endedAtS, endedUnseen, figure, ...(givenUp && { noLongerExpected: true }) });
    }
  }
  return { concerns, happenings };
}

const runsOf = (rows: RunRow[]) => rows.map(runOf).filter((run) => run !== null);

/** From when on the samples came this far apart. */
type IntervalSince = { sinceS: number; intervalMs: number };

/** The saved intervals, oldest first; none when there is no list or it does not fit. */
function intervalsOf(saved: string | undefined): IntervalSince[] {
  try {
    const list = JSON.parse(saved ?? "[]");
    const fits =
      Array.isArray(list) &&
      list.every(
        (entry) =>
          isAmount(entry?.sinceS) && isAmount(entry.intervalMs) && entry.intervalMs > 0,
      );
    return fits ? list : [];
  } catch {
    return [];
  }
}

type RawSeries = { at: number[]; values: number[] };
type Columns = {
  avg: Array<number | null>;
  min?: Array<number | null>;
  max?: Array<number | null>;
};

function openDatabase(dir: string | null, file: string): Database {
  if (dir === null) return new Database(":memory:");
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const path = join(dir, file);
  // SQLite gives its -wal and -shm files the mode of the database file.
  closeSync(openSync(path, "a", 0o600));
  chmodSync(path, 0o600);
  return new Database(path);
}

function prepareSchema(db: Database): void {
  db.exec("PRAGMA journal_mode = WAL");
  db.exec("PRAGMA synchronous = NORMAL");
  db.exec("PRAGMA busy_timeout = 1000");
  db.exec(
    "CREATE TABLE IF NOT EXISTS series (id INTEGER PRIMARY KEY, key TEXT NOT NULL UNIQUE)",
  );
  for (const { table } of TIERS) {
    db.exec(`CREATE TABLE IF NOT EXISTS ${table} (
      series_id INTEGER NOT NULL,
      bucket INTEGER NOT NULL,
      min REAL NOT NULL,
      avg REAL NOT NULL,
      max REAL NOT NULL,
      count INTEGER NOT NULL,
      PRIMARY KEY (series_id, bucket)
    ) WITHOUT ROWID`);
  }
  db.exec("CREATE TABLE IF NOT EXISTS state (key TEXT PRIMARY KEY, value TEXT NOT NULL)");
  // facts: what nothing is searched by, as JSON (the holder's description, its
  // cards, its own start, the most memory, what it used, its steady part).
  db.exec(`CREATE TABLE IF NOT EXISTS runs (
    id TEXT NOT NULL,
    first_seen_s INTEGER NOT NULL,
    last_seen_s INTEGER NOT NULL,
    ended_at_s INTEGER,
    ended_unseen INTEGER NOT NULL,
    facts TEXT NOT NULL,
    PRIMARY KEY (id, first_seen_s)
  ) WITHOUT ROWID`);
  db.exec("CREATE TABLE IF NOT EXISTS unread (from_s INTEGER PRIMARY KEY, to_s INTEGER NOT NULL)");
  // A happening ends when it begins. facts: the subject, the figure and whether the
  // end was seen, or the run.
  db.exec(`CREATE TABLE IF NOT EXISTS events (
    id TEXT NOT NULL PRIMARY KEY,
    kind TEXT NOT NULL,
    began_at_s INTEGER NOT NULL,
    ended_at_s INTEGER,
    facts TEXT NOT NULL
  ) WITHOUT ROWID`);
}

/** Two decimals are finer than any figure here and keep the answers small. */
const tidy = (value: number) => Math.round(value * 100) / 100;

/** The start of every step, in seconds, the last one holding now. */
function stepsUntil(nowMs: number, rangeS: number, stepS: number): number[] {
  // Counted in milliseconds: a raw step may be a fraction of a second.
  const stepMs = Math.round(stepS * 1000);
  const last = Math.floor(nowMs / stepMs) * stepMs;
  const count = Math.max(1, Math.min(MAX_STEPS, Math.ceil((rangeS * 1000) / stepMs)));
  return Array.from({ length: count }, (_, i) => (last - (count - 1 - i) * stepMs) / 1000);
}

/**
 * The finest step of the raw hour, in seconds: the sample interval and a fifth
 * of it, at most one second more. The card reader sleeps the interval between
 * two queries, so its samples come a little further apart than the interval; a
 * step of exactly the interval would be empty now and then.
 */
function rawStepS(intervalMs: number): number {
  return Math.round(intervalMs + Math.min(1000, intervalMs / 5)) / 1000;
}

/**
 * One raw series on the steps t. A sample belongs to the step it falls into, and
 * to no other: a pause must not be bridged by showing a figure twice. When two
 * fall into one step and none into the next, the later one moves over, if it
 * came less than half a step early. Otherwise a step shows its latest sample, or
 * the mean of its samples when a long range made the steps wider.
 */
function rawColumn(
  series: RawSeries | undefined,
  t: number[],
  stepS: number,
  show: "latest" | "mean",
): Array<number | null> {
  if (!series) return t.map(() => null);
  const { at, values } = series;
  const column: Array<number | null> = [];
  let next = 0;
  const stepMs = Math.round(stepS * 1000);
  while (next < at.length && at[next]! < Math.round(t[0]! * 1000)) next++;
  // The samples of the step before that may move: all but its only one. Before
  // the first step nothing was shown, so the last sample there is free.
  let before = { from: next - 1, to: next, free: next > 0 };
  const shown = (from: number, to: number) => {
    if (show === "latest") return tidy(values[to - 1]!);
    const own = values.slice(from, to);
    return tidy(own.reduce((a, b) => a + b, 0) / own.length);
  };
  for (const startS of t) {
    const start = Math.round(startS * 1000);
    const from = next;
    while (next < at.length && at[next]! < start + stepMs) next++;
    if (next > from) {
      column.push(shown(from, next));
      before = { from, to: next, free: next - from > 1 };
      continue;
    }
    const last = before.to - 1;
    if (before.free && start - at[last]! < stepMs / 2) {
      if (column.length > 0) column[column.length - 1] = shown(before.from, last);
      column.push(tidy(values[last]!));
    } else {
      column.push(null);
    }
    before = { ...before, free: false };
  }
  return column;
}

/**
 * Does one of these stops lie between a figure and the beginning of a step behind it? Then
 * reading was held back in between, and the figure says nothing of that step. All in milliseconds.
 */
const isStoppedBetween = (stops: number[], figureMs: number, stepMs: number) =>
  stops.some((stop) => figureMs <= stop && stop <= stepMs);

/**
 * The column of a series that is recorded more rarely than the others: every
 * figure also stands in the empty steps after it, for as long as the next one may
 * take, but not beyond a stop. Otherwise its line would be single points with holes
 * between them.
 */
function carriedColumn(
  column: Array<number | null>,
  series: RawSeries | undefined,
  t: number[],
  everyMs: number,
  stops: number[],
): Array<number | null> {
  if (!series) return column;
  const { at, values } = series;
  const holdMs = Math.round(rawStepS(everyMs) * 1000);
  let next = 0;
  return column.map((value, step) => {
    const start = Math.round(t[step]! * 1000);
    while (next < at.length && at[next]! <= start) next++;
    if (value !== null || next === 0 || start - at[next - 1]! > holdMs) return value;
    return isStoppedBetween(stops, at[next - 1]!, start) ? null : tidy(values[next - 1]!);
  });
}

/**
 * Writes every figure into the empty steps after it too; steps: at most how many, by its own
 * step; isStopped: may it not go from its own step into that one?
 */
function carryOn(column: Array<number | null>, steps: number[], isStopped: (from: number, to: number) => boolean): void {
  let last = -1;
  for (let step = 0; step < column.length; step++) {
    if (column[step] !== null) last = step;
    else if (last >= 0 && step - last <= steps[last]! && !isStopped(last, step)) column[step] = column[last]!;
  }
}

export function createHostMonitorStore({
  dir,
  file = HOST_MONITOR_FILE,
  intervalMs,
  everyMsOf = (_key, sampledEveryMs) => sampledEveryMs,
  stopsMs = () => [],
  now = Date.now,
}: {
  /** The folder of the file; null keeps everything in memory. */
  dir: string | null;
  file?: string;
  /** The configured time between two samples; the step of the raw hour follows it. */
  intervalMs: number;
  /**
   * The time between two samples of a series while the samples came that far
   * apart, where it is longer than that.
   */
  everyMsOf?: (key: string, sampledEveryMs: number) => number;
  /** The moments at which a pause by the file was asked for: no figure is carried over one. In milliseconds, the oldest first. */
  stopsMs?: () => number[];
  now?: () => number;
}): HostMonitorStore {
  const db = openDatabase(dir, file);
  const ids = new Map<string, number>();
  try {
    prepareSchema(db);
    for (const row of db.query<{ id: number; key: string }, []>("SELECT id, key FROM series").all()) {
      ids.set(row.key, row.id);
    }
  } catch (err) {
    db.close();
    throw err;
  }
  const raw = new Map<string, RawSeries>();
  let ignored = 0;
  let closed = false;
  /** Until when the counts of the reads are complete; null before the first were written. */
  let countedUntilS: number | null = null;
  const seriesCount = () => [...ids.keys()].filter((key) => !HOST_READ_SERIES.has(key)).length;

  const addSeries = db.query<{ id: number }, [string]>(
    "INSERT INTO series (key) VALUES (?) RETURNING id",
  );
  const upserts = TIERS.map(({ table, bucketS }) => ({
    bucketS,
    statement: db.query<unknown, [number, number, number, number, number]>(
      `INSERT INTO ${table} (series_id, bucket, min, avg, max, count) VALUES (?, ?, ?, ?, ?, 1)
       ON CONFLICT (series_id, bucket) DO UPDATE SET
         min = min(min, excluded.min),
         avg = avg + (excluded.avg - avg) / (count + 1),
         max = max(max, excluded.max),
         count = count + 1`,
    ),
  }));

  // Several values at once. Their lowest is not told, so their mean stands for it.
  const readUpserts = TIERS.map(({ table, bucketS }) => ({
    bucketS,
    statement: db.query<unknown, [number, number, number, number, number, number]>(
      `INSERT INTO ${table} (series_id, bucket, min, avg, max, count) VALUES (?, ?, ?, ?, ?, ?)
       ON CONFLICT (series_id, bucket) DO UPDATE SET
         min = min(min, excluded.min),
         avg = (avg * count + excluded.avg * excluded.count) / (count + excluded.count),
         max = max(max, excluded.max),
         count = count + excluded.count`,
    ),
  }));

  function idOf(key: string): number {
    let id = ids.get(key);
    if (id === undefined) {
      id = addSeries.get(key)!.id;
      ids.set(key, id);
    }
    return id;
  }

  const writeSample = db.transaction((atS: number, entries: Array<[string, number]>, reads: HostReadRow[]) => {
    for (const [key, value] of entries) {
      const id = idOf(key);
      for (const { bucketS, statement } of upserts) {
        statement.run(id, Math.floor(atS / bucketS) * bucketS, value, value, value);
      }
    }
    for (const row of reads) {
      const id = idOf(row.key);
      const mean = row.total / row.count;
      for (const { bucketS, statement } of readUpserts) {
        statement.run(id, Math.floor(row.atS / bucketS) * bucketS, mean, mean, row.max, row.count);
      }
    }
  });

  const putState = db.query<unknown, [string, string]>(
    "INSERT OR REPLACE INTO state (key, value) VALUES (?, ?)",
  );
  const getState = db.query<{ value: string }, [string]>("SELECT value FROM state WHERE key = ?");

  /**
   * The intervals the rows were sampled with, this one last: a row's samples
   * stand for the interval of their time, not for today's.
   */
  function knownIntervals(): IntervalSince[] {
    const saved = intervalsOf(getState.get(INTERVALS_KEY)?.value);
    if (saved.at(-1)?.intervalMs === intervalMs) return saved;
    const sinceS = Math.floor(now() / 1000);
    // What lies ahead of a clock that was set back is no history, and what ended
    // before the oldest row is not needed. The first one stands for all older rows.
    const before = saved
      .filter((entry, i) => i === 0 || entry.sinceS < sinceS)
      .filter((_, i, list) => (list[i + 1]?.sinceS ?? sinceS) > sinceS - QUARTERS.keepS);
    const intervals = [...before, { sinceS, intervalMs }];
    try {
      putState.run(INTERVALS_KEY, JSON.stringify(intervals));
    } catch {
      // A file that cannot be written now is still read; the next start tries again.
    }
    return intervals;
  }
  const intervals = knownIntervals();

  const putRun = db.query<unknown, [string, number, number, number | null, number, string]>(
    `INSERT OR REPLACE INTO runs (id, first_seen_s, last_seen_s, ended_at_s, ended_unseen, facts)
     VALUES (?, ?, ?, ?, ?, ?)`,
  );
  const putUnread = db.query<unknown, [number, number]>(
    `INSERT INTO unread (from_s, to_s) VALUES (?, ?)
     ON CONFLICT (from_s) DO UPDATE SET to_s = max(to_s, excluded.to_s)`,
  );
  const saveRuns = db.transaction(
    ({ runs, unread, listAtMs }: Parameters<HostMonitorStore["saveRuns"]>[0]) => {
      for (const { id, firstSeenS, lastSeenS, endedAtS, endedUnseen, ...facts } of runs) {
        putRun.run(id, firstSeenS, lastSeenS, endedAtS, endedUnseen ? 1 : 0, JSON.stringify(facts));
      }
      for (const { fromS, toS } of unread) putUnread.run(fromS, toS);
      putState.run(LAST_LIST_KEY, String(listAtMs));
    },
  );

  const putSteady = db.query<unknown, [string, string, number]>(
    "UPDATE runs SET facts = json_set(facts, '$.steady', json(?)) WHERE id = ? AND first_seen_s = ?",
  );
  const saveSteady = db.transaction((found: Parameters<HostMonitorStore["saveSteady"]>[0]) => {
    for (const { id, firstSeenS, steady } of found) putSteady.run(JSON.stringify(steady), id, firstSeenS);
  });

  const putEvent = db.query<unknown, [string, string, number, number | null, string]>(
    "INSERT OR REPLACE INTO events (id, kind, began_at_s, ended_at_s, facts) VALUES (?, ?, ?, ?, ?)",
  );
  const saveEvents = db.transaction(({ concerns, happenings }: HostEventRows) => {
    for (const { id, kind, beganAtS, endedAtS, ...facts } of concerns) {
      putEvent.run(id, kind, beganAtS, endedAtS, JSON.stringify(facts));
    }
    for (const { id, kind, atS, ...facts } of happenings) {
      putEvent.run(id, kind, atS, atS, JSON.stringify(facts));
    }
    const { count } = db.query<{ count: number }, []>("SELECT count(*) AS count FROM events").get()!;
    if (count <= MAX_EVENTS) return;
    db.query<unknown, [number]>(
      `DELETE FROM events WHERE id IN (SELECT id FROM events WHERE ended_at_s IS NOT NULL
         ORDER BY ended_at_s, began_at_s, id LIMIT ?)`,
    ).run(count - MAX_EVENTS);
  });

  /** Forgets the series that have no row in any table and no sample in memory; their keys may come back. */
  function forgetEmpty(): void {
    const noRows = TIERS.map(
      ({ table }) => `NOT EXISTS (SELECT 1 FROM ${table} WHERE series_id = series.id)`,
    );
    const empty = db
      .query<{ id: number; key: string }, []>(`SELECT id, key FROM series WHERE ${noRows.join(" AND ")}`)
      .all()
      .filter(({ key }) => !raw.get(key)?.at.length);
    if (empty.length === 0) return;
    const forget = db.query<unknown, [number]>("DELETE FROM series WHERE id = ?");
    db.transaction(() => {
      for (const { id } of empty) forget.run(id);
    })();
    for (const { key } of empty) {
      ids.delete(key);
      raw.delete(key);
    }
  }
  try {
    forgetEmpty();
  } catch {
    // A file that cannot be written now is still read; the pruning tries again.
  }

  /** Deletes up to `left` outdated runs and unread stretches and says how many it deleted. */
  function pruneRuns(left: number): number {
    const before = Math.floor(now() / 1000) - RUNS_KEEP_S;
    const { count } = db.query<{ count: number }, []>("SELECT count(*) AS count FROM runs").get()!;
    // The first ended come first, so those over the number are the first of them.
    const runs = db
      .query<unknown, [number, number, number]>(
        `DELETE FROM runs WHERE (id, first_seen_s) IN (
           SELECT id, first_seen_s FROM (
             SELECT id, first_seen_s, ended_at_s,
                    row_number() OVER (ORDER BY ended_at_s, first_seen_s) AS place
             FROM runs WHERE ended_at_s IS NOT NULL
           ) WHERE ended_at_s < ?1 OR place <= ?2 ORDER BY place LIMIT ?3)`,
      )
      .run(before, count - MAX_RUNS, left).changes;
    const unread = db
      .query<unknown, [number, number]>(
        "DELETE FROM unread WHERE from_s IN (SELECT from_s FROM unread WHERE to_s < ? LIMIT ?)",
      )
      .run(before, left - runs).changes;
    return runs + unread;
  }

  function remember(atMs: number, key: string, value: number): void {
    let series = raw.get(key);
    if (!series) raw.set(key, (series = { at: [], values: [] }));
    // The clock was set back: what lies ahead of it now is no history.
    while (series.at.length > 0 && series.at.at(-1)! > atMs) {
      series.at.pop();
      series.values.pop();
    }
    series.at.push(atMs);
    series.values.push(value);
  }

  function forgetOld(atMs: number): void {
    for (const [key, { at, values }] of raw) {
      // The first steps of an hour show what a rarer series had just before it.
      const everyMs = everyMsOf(key, intervalMs);
      const fromMs = atMs - RAW_KEEP_MS - (everyMs > intervalMs ? everyMs : 0);
      while (at.length > RAW_MAX_SAMPLES + 1 || (at.length > 0 && at[0]! < fromMs)) {
        at.shift();
        values.shift();
      }
    }
  }

  /** Does the file know these series from before the raw samples begin? */
  function minutesReachFurther(keys: string[], fromS: number, rawFromMs: number): boolean {
    const beforeS = Math.min(
      Math.floor(rawFromMs / 60_000) * 60,
      Math.floor(now() / 1000) + 1,
    );
    const find = db.query<unknown, [number, number, number]>(
      "SELECT 1 FROM minutes WHERE series_id = ? AND bucket >= ? AND bucket < ? LIMIT 1",
    );
    return keys.some((key) => {
      const id = ids.get(key);
      return id !== undefined && find.get(id, fromS, beforeS) !== null;
    });
  }

  function rawHistory(keys: string[], rangeS: number) {
    const series = keys.flatMap((key) => raw.get(key) ?? []);
    const finestS = rawStepS(intervalMs);
    const stepS = Math.max(Math.ceil(rangeS / MAX_STEPS), finestS);
    const show = stepS > finestS ? "mean" : "latest";
    const t = stepsUntil(now(), rangeS, stepS);
    const rawFromMs = Math.min(...series.map(({ at }) => at[0] ?? Infinity), Infinity);
    if (minutesReachFurther(keys, t[0]!, rawFromMs)) return null;
    const stops = stopsMs();
    const columns = keys.map((key): Columns => {
      const column = rawColumn(raw.get(key), t, stepS, show);
      const everyMs = everyMsOf(key, intervalMs);
      return { avg: everyMs > intervalMs ? carriedColumn(column, raw.get(key), t, everyMs, stops) : column };
    });
    return { t, stepS, columns };
  }

  function tierHistory(tier: Tier, keys: string[], rangeS: number) {
    const stepS = tier.bucketS * Math.ceil(rangeS / tier.bucketS / MAX_STEPS);
    const t = stepsUntil(now(), rangeS, stepS);
    return { t, stepS, columns: tierColumns(tier, keys, t, stepS) };
  }

  /** The rows of one table on the steps t, which are stepS apart; every step is one row or several. */
  function tierColumns({ table, bucketS }: Tier, keys: string[], t: number[], stepS: number): Columns[] {
    const first = t[0];
    const stops = stopsMs();
    const select = db.query<
      { step: number; newest: number; min: number; avg: number; max: number },
      [number, number, number, number]
    >(
      `SELECT CAST((bucket - ?1) / ?2 AS INTEGER) AS step, max(bucket) AS newest,
              min(min) AS min, sum(avg * count) / sum(count) AS avg, max(max) AS max
       FROM ${table} WHERE series_id = ?3 AND bucket >= ?1 AND bucket < ?4 GROUP BY 1`,
    );
    return keys.map((key): Columns => {
      const avg: Array<number | null> = t.map(() => null);
      const min = [...avg];
      const max = [...avg];
      // One that comes more rarely than the rows would be points with holes between
      // them. How rarely it came is that of the row's own time.
      const carried = t.map(() => 0);
      /** When the newest row of every step begins: where in the row its samples lie is not known. */
      const rowsMs = t.map(() => 0);
      const id = ids.get(key);
      if (id !== undefined && first !== undefined) {
        for (const row of select.all(first, stepS, id, first + t.length * stepS)) {
          avg[row.step] = tidy(row.avg);
          min[row.step] = tidy(row.min);
          max[row.step] = tidy(row.max);
          rowsMs[row.step] = row.newest * 1000;
          // The first interval also stands for all that is older. One that began inside
          // the row is the row's: the next figure comes by it. Carried are only the steps
          // before the one that is planned for that figure: without it there is a gap.
          const own = intervals.findLast(({ sinceS }) => sinceS < row.newest + bucketS) ?? intervals[0]!;
          const everyMs = everyMsOf(key, own.intervalMs);
          carried[row.step] = Math.ceil(everyMs / (stepS * 1000)) - 1;
        }
      }
      const isStopped = (from: number, to: number) => isStoppedBetween(stops, rowsMs[from]!, t[to]! * 1000);
      for (const column of [avg, min, max]) carryOn(column, carried, isStopped);
      return { avg, min, max };
    });
  }

  /**
   * One series between two moments, from one tier; one part per interval it was
   * sampled with. A row covers its samples' intervals, and of them the share of
   * the row that lies inside. That may be one interval more than the row is long, and
   * no more, however many samples it has. It has too many for three reasons: a sample
   * slipped over its edge, or the interval does not divide it, and then the row beside
   * it has one too few; the interval was made shorter inside it; a clock that was set
   * back filled it twice. A row that is still being written is as long as the time
   * that has passed in it and covers no more than that: its newest sample stands for
   * time that has not come yet.
   */
  function tierFigures(
    { table, bucketS }: Tier,
    key: string,
    id: number,
    fromS: number,
    toS: number,
    untilS: number,
  ) {
    const select = db.query<
      { covered: number | null; total: number; max: number },
      [number, number, number, number, number, number, number, number]
    >(
      `SELECT sum(covers) AS covered, sum(avg * covers) AS total, max(max) AS max FROM (
         SELECT avg, max,
           CASE WHEN bucket + ?4 > ?6 THEN min(count * ?5, ?6 - bucket) ELSE min(count * ?5, ?4 + ?5) END
             * (min(bucket + ?4, ?3) - max(bucket, ?2))
             / (min(bucket + ?4, ?6) - bucket + 0.0) AS covers
         FROM ${table} WHERE series_id = ?1 AND bucket >= ?7 AND bucket < ?8)`,
    );
    const passedS = Math.max(toS, untilS);
    return intervals.flatMap((entry, i) => {
      // The first one also stands for all that is older.
      const rowsFromS = Math.max(fromS - bucketS + 1, i === 0 ? 0 : entry.sinceS);
      const rowsToS = Math.min(toS, intervals[i + 1]?.sinceS ?? toS);
      if (rowsFromS >= rowsToS) return [];
      const everyS = everyMsOf(key, entry.intervalMs) / 1000;
      const row = select.get(id, fromS, toS, bucketS, everyS, passedS, rowsFromS, rowsToS)!;
      return row.covered === null ? [] : [{ ...row, covered: row.covered }];
    });
  }

  /** The two series that say when was counted; no series has the number -1, which stands for one that is not there. */
  const countedIds = (): [number, number] => [ids.get(COUNTED_KEY) ?? -1, ids.get(OTHERS_COUNTED_SERIES) ?? -1];

  /**
   * The seconds in which was counted, from whole rows of one table; both moments are edges of
   * them. The samples of a row are the larger count of the two series: a minute in which a
   * pause by the file begins has fewer reads of the server than samples. A row that lacks no
   * more than one sample, and one more for every hundred that are due in it, counts as a
   * whole; one that lacks more counts the interval of each sample it has, which is less than
   * its length. By the interval of the row's own time, as in tierFigures, whose figures
   * weigh by the samples and so stay as they are.
   */
  function countedS({ table, bucketS }: Tier, fromS: number, toS: number): number {
    const [id, markerId] = countedIds();
    const lengthMs = bucketS * 1000;
    const select = db.query<{ ms: number | null }, [number, number, number, number, number, number, number]>(
      `SELECT sum(CASE WHEN samples >= ?5 THEN ?6 ELSE samples * ?7 END) AS ms FROM (
         SELECT max(count) AS samples FROM ${table}
         WHERE series_id IN (?1, ?2) AND bucket >= ?3 AND bucket < ?4 GROUP BY bucket)`,
    );
    const parts = intervals.map((entry, i) => {
      // The first one also stands for all that is older.
      const rowsFromS = Math.max(fromS - bucketS + 1, i === 0 ? 0 : entry.sinceS);
      const rowsToS = Math.min(toS, intervals[i + 1]?.sinceS ?? toS);
      if (rowsFromS >= rowsToS) return 0;
      const everyMs = everyMsOf(COUNTED_KEY, entry.intervalMs);
      const due = lengthMs / everyMs;
      const enough = due - 1 - Math.floor(due / 100);
      return select.get(id, markerId, rowsFromS, rowsToS, enough, lengthMs, everyMs)!.ms ?? 0;
    });
    return Math.floor(parts.reduce((sum, ms) => sum + ms, 0) / 1000);
  }

  /**
   * See ReadsBetween: with each count of the server's figures there is one of the marker, in
   * the same row. A row of a pause by the file has the marker alone.
   */
  function othersCounted({ table }: Tier, fromS: number, toS: number): boolean {
    const [id, markerId] = countedIds();
    const { counted, marked } = db
      .query<{ counted: number; marked: number }, [number, number, number, number]>(
        `SELECT count(*) AS counted, count(CASE WHEN marks >= reads THEN 1 END) AS marked FROM (
           SELECT sum(CASE WHEN series_id = ?1 THEN count ELSE 0 END) AS reads,
                  sum(CASE WHEN series_id = ?2 THEN count ELSE 0 END) AS marks
           FROM ${table} WHERE series_id IN (?1, ?2) AND bucket >= ?3 AND bucket < ?4 GROUP BY bucket)`,
      )
      .get(id, markerId, fromS, toS)!;
    return counted > 0 && marked === counted;
  }

  /** Before anything was written in this run: the minute of the newest count may lack some. */
  function newestCountS(): number | null {
    const { table } = MINUTES;
    return db
      .query<{ newest: number | null }, [number, number]>(
        `SELECT max(bucket) AS newest FROM ${table} WHERE series_id IN (?, ?)`,
      )
      .get(...countedIds())!.newest;
  }

  const store: HostMonitorStore = {
    record(atMs, values, reads) {
      const entries: Array<[string, number]> = [];
      let fresh = 0;
      for (const [key, value] of Object.entries(values)) {
        if (value === null || !Number.isFinite(value)) continue;
        if (!ids.has(key)) {
          if (seriesCount() + fresh >= MAX_SERIES) {
            ignored++;
            continue;
          }
          fresh++;
        }
        entries.push([key, value]);
      }
      for (const [key, value] of entries) remember(atMs, key, value);
      forgetOld(atMs);
      const counts = (reads ?? []).filter(({ key, count }) => HOST_READ_SERIES.has(key) && count > 0);
      const known = new Set(ids.keys());
      try {
        if (entries.length > 0 || counts.length > 0) writeSample(Math.floor(atMs / 1000), entries, counts);
        if (reads) countedUntilS = Math.floor(atMs / 1000);
      } catch (err) {
        // The transaction took the new series back, so their ids are void.
        for (const key of [...ids.keys()]) if (!known.has(key)) ids.delete(key);
        throw err;
      }
    },

    query(keys, rangeS, info) {
      const { t, stepS, columns } =
        (rangeS <= RAW_KEEP_MS / 1000 ? rawHistory(keys, rangeS) : null) ??
        tierHistory(rangeS <= MINUTES.keepS ? MINUTES : QUARTERS, keys, rangeS);
      return {
        t,
        stepS,
        series: keys.map((key, i) => ({ ...info(key), ...columns[i]! })),
      };
    },

    span(keys, fromS, toS, info) {
      // One moment for all of it: between two the minutes may stop reaching as far.
      const nowS = now() / 1000;
      const { tier, ...answered } = answeredSpan(fromS, toS, nowS);
      const stepS = tier.bucketS;
      const t: number[] = [];
      // Every row that figuresIn takes: also the one the span begins inside of, and the
      // one that is still being written.
      const firstS = Math.floor(answered.fromS / stepS) * stepS;
      for (let atS = firstS; answered.fromS < answered.toS && atS < answered.toS; atS += stepS) t.push(atS);
      const columns = tierColumns(tier, keys, t, stepS);
      const figures = store.figuresIn(keys, answered.fromS, answered.toS, Math.floor(nowS), nowS);
      return {
        ...answered,
        t,
        stepS,
        series: keys.map((key, i) => ({ ...info(key), ...columns[i]!, figures: figures.get(key) ?? null })),
      };
    },

    figuresIn(keys, fromS, toS, untilS = Math.floor(now() / 1000), nowS = now() / 1000) {
      const found = new Map<string, StretchFigures>();
      if (!(fromS < toS)) return found;
      const borderS = Math.min(toS, Math.max(fromS, minutesFromS(nowS)));
      for (const key of keys) {
        const id = ids.get(key);
        if (id === undefined) continue;
        const parts = [
          ...(borderS > fromS ? tierFigures(QUARTERS, key, id, fromS, borderS, untilS) : []),
          ...(toS > borderS ? tierFigures(MINUTES, key, id, borderS, toS, untilS) : []),
        ];
        if (parts.length === 0) continue;
        const covered = parts.reduce((sum, part) => sum + part.covered, 0);
        found.set(key, {
          avg: parts.reduce((sum, part) => sum + part.total, 0) / covered,
          max: Math.max(...parts.map((part) => part.max)),
          // In whole milliseconds, so that a sum of shares is not a hair too small.
          coveredS: Math.min(toS - fromS, Math.round(covered * 1000) / 1000),
        });
      }
      return found;
    },

    readsBetween(fromS, toS) {
      const { tier, ...asked } = answeredSpan(fromS, toS, now() / 1000);
      const { table, bucketS } = tier;
      const untilS = Math.min(asked.toS, countedUntilS ?? newestCountS() ?? -Infinity);
      const firstS = Math.ceil(asked.fromS / bucketS) * bucketS;
      const lastS = Math.max(firstS, Math.floor(untilS / bucketS) * bucketS);
      const select = db.query<{ count: number | null; total: number; max: number }, [number, number, number]>(
        `SELECT sum(count) AS count, sum(avg * count) AS total, max(max) AS max
         FROM ${table} WHERE series_id = ? AND bucket >= ? AND bucket < ?`,
      );
      const sums = new Map<string, HostReadSum>();
      for (const key of HOST_READ_SERIES) {
        const id = ids.get(key);
        const { count, total, max } = (id !== undefined && select.get(id, firstS, lastS)) || { count: null, total: 0, max: 0 };
        if (count !== null) sums.set(key, { count, total, max });
      }
      return {
        ...{ fromS: firstS, toS: lastS, stepS: bucketS },
        sampledS: countedS(tier, firstS, lastS),
        othersCounted: othersCounted(tier, firstS, lastS),
        sums,
      };
    },

    minutesIn(keys, fromS, toS) {
      const { table, bucketS } = MINUTES;
      const firstS = Math.max(Math.ceil(fromS / bucketS) * bucketS, minutesFromS(now() / 1000));
      const count = Math.max(0, Math.floor(toS / bucketS) - firstS / bucketS);
      const select = db.query<{ bucket: number; avg: number }, [number, number, number]>(
        `SELECT bucket, avg FROM ${table} WHERE series_id = ? AND bucket >= ? AND bucket < ?`,
      );
      const means = keys.map((key): [string, Array<number | null>] => {
        const column: Array<number | null> = Array(count).fill(null);
        const id = ids.get(key);
        if (id !== undefined) {
          for (const { bucket, avg } of select.all(id, firstS, firstS + count * bucketS)) {
            column[(bucket - firstS) / bucketS] = avg;
          }
        }
        return [key, column];
      });
      return { fromS: firstS, means: new Map(means) };
    },

    prune() {
      let left = PRUNE_BATCH_ROWS;
      for (const { table, keepS } of TIERS) {
        const outdated = db.query<unknown, [number, number, number]>(
          `DELETE FROM ${table} WHERE series_id = ?1 AND bucket IN
             (SELECT bucket FROM ${table} WHERE series_id = ?1 AND bucket < ?2 ORDER BY bucket LIMIT ?3)`,
        );
        const before = Math.floor(now() / 1000) - keepS;
        for (const id of ids.values()) {
          if (left <= 0) break;
          left -= outdated.run(id, before, left).changes;
        }
      }
      if (left > 0) left -= pruneRuns(left);
      forgetEmpty();
      return PRUNE_BATCH_ROWS - left;
    },

    close() {
      if (closed) return;
      closed = true;
      raw.clear();
      db.close();
    },

    seriesCount,

    seriesKeys: (prefix) =>
      [...ids]
        .filter(([key]) => key.startsWith(prefix))
        .sort((a, b) => a[1] - b[1])
        .map(([key]) => key),

    ignoredCount: () => ignored,

    readState: (key) => getState.get(key)?.value ?? null,

    writeState(key, value) {
      // Unlike a sample, a state must also survive a power cut: FULL syncs the
      // file before the write returns.
      db.exec("PRAGMA synchronous = FULL");
      try {
        if (value === null) db.query("DELETE FROM state WHERE key = ?").run(key);
        else putState.run(key, value);
      } finally {
        db.exec("PRAGMA synchronous = NORMAL");
      }
    },

    openRuns: () =>
      runsOf(
        db
          .query<RunRow, []>(
            `SELECT ${RUN_COLUMNS} FROM runs WHERE ended_at_s IS NULL ORDER BY first_seen_s, id`,
          )
          .all(),
      ),

    hasRun: (id, firstSeenS) =>
      db
        .query<unknown, [string, number]>("SELECT 1 FROM runs WHERE id = ? AND first_seen_s = ?")
        .get(id, firstSeenS) !== null,

    runKeys: () =>
      db
        .query<Pick<HostRun, "id" | "firstSeenS">, []>("SELECT id, first_seen_s AS firstSeenS FROM runs")
        .all(),

    runAt(id, firstSeenS) {
      const row = db
        .query<RunRow, [string, number]>(`SELECT ${RUN_COLUMNS} FROM runs WHERE id = ? AND first_seen_s = ?`)
        .get(id, firstSeenS);
      return row && runOf(row);
    },

    containersWithRuns: (shortIds) =>
      db
        .query<{ shortId: string }, [string]>(
          // "g" comes after every hex digit, and "#" before them all.
          `SELECT value AS shortId FROM json_each(?)
           WHERE EXISTS (SELECT 1 FROM runs WHERE id >= 'c:' || value AND id < 'c:' || value || 'g')`,
        )
        .all(JSON.stringify(shortIds))
        .map(({ shortId }) => shortId),

    runsWithoutSteady: (limit) =>
      runsOf(
        db
          .query<RunRow, [number, number]>(
            // A row whose facts are broken text must not fail the others.
            `SELECT ${RUN_COLUMNS} FROM runs
             WHERE ended_at_s > ? AND CASE WHEN json_valid(facts) THEN json_type(facts, '$.steady') IS NULL ELSE 0 END
             ORDER BY ended_at_s DESC, first_seen_s DESC, id LIMIT ?`,
          )
          .all(Math.floor(now() / 1000) - MINUTES.keepS, limit),
      ),

    saveSteady: (found) => saveSteady(found),

    runsIn(fromS, toS, limit) {
      const page = db.query<RunRow, [number, number, number, number]>(
        `SELECT ${RUN_COLUMNS} FROM runs
         WHERE first_seen_s <= ?2 AND (ended_at_s IS NULL OR ended_at_s >= ?1)
         ORDER BY ended_at_s IS NULL DESC, ended_at_s DESC, first_seen_s DESC, id
         LIMIT ?3 OFFSET ?4`,
      );
      // A row that is left out does not count, so the next page may be needed.
      const found: HostRun[] = [];
      for (let offset = 0; found.length < limit; offset += limit) {
        const rows = page.all(fromS, toS, limit, offset);
        found.push(...runsOf(rows));
        if (rows.length < limit) break;
      }
      return found
        .slice(0, limit)
        .sort((a, b) => a.firstSeenS - b.firstSeenS || (a.id < b.id ? -1 : 1));
    },

    unreadIn: (fromS, toS) =>
      db
        .query<{ fromS: number; toS: number }, [number, number]>(
          "SELECT from_s AS fromS, to_s AS toS FROM unread WHERE from_s < ?2 AND to_s > ?1 ORDER BY from_s",
        )
        .all(fromS, toS),

    lastListAtMs: () => {
      const row = getState.get(LAST_LIST_KEY);
      return row ? Number(row.value) : null;
    },

    saveRuns: (saved) => saveRuns(saved),

    openConcerns: () =>
      eventsOf(
        db
          .query<EventRow, []>(
            `SELECT ${EVENT_COLUMNS} FROM events WHERE ended_at_s IS NULL ORDER BY began_at_s, id`,
          )
          .all(),
      ).concerns,

    eventsIn(fromS, toS, limit) {
      const page = db.query<EventRow, [number, number, number, number]>(
        `SELECT ${EVENT_COLUMNS} FROM events
         WHERE began_at_s <= ?2 AND (ended_at_s IS NULL OR ended_at_s >= ?1)
         ORDER BY ended_at_s IS NULL DESC, ended_at_s DESC, began_at_s DESC, id
         LIMIT ?3 OFFSET ?4`,
      );
      // As in runsIn: a row that is left out does not count.
      const found: HostEventRows = { concerns: [], happenings: [] };
      const count = () => found.concerns.length + found.happenings.length;
      for (let offset = 0; count() < limit; offset += limit) {
        const rows = page.all(fromS, toS, limit, offset);
        for (const row of rows) {
          if (count() >= limit) break;
          const { concerns, happenings } = eventsOf([row]);
          found.concerns.push(...concerns);
          found.happenings.push(...happenings);
        }
        if (rows.length < limit) break;
      }
      return found;
    },

    saveEvents: (saved) => saveEvents(saved),

    unsampledIn(fromS, toS) {
      const { table, bucketS } = toS - fromS <= MINUTES.keepS ? MINUTES : QUARTERS;
      const id = ids.get(SERVER_KEY);
      const buckets =
        id === undefined
          ? []
          : db
              .query<{ bucket: number }, [number, number, number]>(
                `SELECT bucket FROM ${table} WHERE series_id = ? AND bucket > ? AND bucket <= ? ORDER BY bucket`,
              )
              .all(id, fromS - bucketS, toS)
              .map(({ bucket }) => bucket);
      // Samples come a little late: now and then a row is missing without a gap.
      const leastS = Math.max(bucketS, (3 * intervalMs) / 1000);
      const stretches: HostRuns["unknown"] = [];
      let knownToS = fromS;
      for (const bucket of [...buckets, toS]) {
        if (bucket - knownToS >= leastS) stretches.push({ fromS: knownToS, toS: bucket });
        knownToS = Math.max(knownToS, bucket + bucketS);
      }
      return stretches;
    },
  };
  return store;
}
