// Host monitor: the shapes shared by its providers, its store, its service and
// the routes under /api/host (design: docs/plans/2026-12-22-host-monitor-design.md).
//
// Two rules hold for every field below:
// - A figure a device does not report is null, never 0. "Not reported" and
//   "zero" are different facts, and a chart keeps a gap for the first.
// - Nothing here identifies hardware beyond a model name: serial numbers and
//   device ids stay out of the shapes that reach the page.

import type { HostServicesSummary, Reason } from "./host-services-types";

/** One card as a provider read it. */
export type GpuReading = {
  /** The card's position on the host, from 0. */
  index: number;
  /** Model name as the driver reports it, or null. */
  name: string | null;
  /**
   * Share of the last sample window in which the card ran anything, 0 to 100.
   * It says "busy", not "how hard": one small job reads as 100.
   */
  utilPercent: number | null;
  memoryUsedBytes: number | null;
  memoryTotalBytes: number | null;
  /** Power draw in watts; drivers average it over about a second. */
  powerW: number | null;
  /** The limit the card is set to. A reading may exceed it for a moment. */
  powerLimitW: number | null;
  tempC: number | null;
  /** Degrees left before the card slows itself down, when the card reports it. */
  tempMarginC: number | null;
};

/** The server itself, read from the operating system (no card needed). */
export type HostReading = {
  /** Busy share of all cores since the previous sample, 0 to 100. */
  cpuPercent: number | null;
  memoryUsedBytes: number | null;
  memoryTotalBytes: number | null;
  /** Load average over one minute. */
  load1: number | null;
  /**
   * What goes to and from all disks, and over all network adapters, together:
   * bytes per second since the previous sample. Null at the first sample after a
   * start, when a counter began again, when a disk or an adapter came or went and
   * where there is no such hardware.
   */
  diskReadBytesPerS: number | null;
  diskWrittenBytesPerS: number | null;
  netReceivedBytesPerS: number | null;
  netSentBytesPerS: number | null;
};

/** The four rates of HostReading, which have a reader of their own. */
export type HostFlows = Pick<
  HostReading,
  "diskReadBytesPerS" | "diskWrittenBytesPerS" | "netReceivedBytesPerS" | "netSentBytesPerS"
>;

/** One of the server's filesystems on a device of its own. */
export type HostVolume = {
  /** Its name in the history (volumeId): the same for as long as it has this mount point. */
  id: string;
  /** Where it is mounted: the shortest place when there are several. */
  mount: string;
  totalBytes: number;
  usedBytes: number;
  /** Used, of what an ordinary account can reach: the share "df" shows, which rounds it up. */
  fillPercent: number;
};

/** The filesystems at one moment, by mount point. One that did not answer is left out. */
export type HostVolumes = {
  /** The time of the sample that asked for them. */
  atMs: number;
  list: HostVolume[];
};

/**
 * One user of the server's processors and memory: an account, a service or a
 * container, from the system's accounting of its control groups (design:
 * docs/plans/2026-12-23-host-monitor-groups-design.md).
 */
export type HostGroup = {
  /** Its kind with its folder's name, or with a container's 12 characters. Unique in one list. */
  id: string;
  kind: "account" | "service" | "container" | "other";
  /** The account's name, the unit's name, or the first 12 characters of the container's id. */
  label: string;
  /** Its name in the history, shared by what is the same under a new name at every start. */
  family: string;
  /**
   * Processors in use since the read before: 1.0 is one processor fully busy.
   * Programs that have ended meanwhile are in it. A group that was made since that
   * read counts from zero. Null when that is not known, as at the reader's first read.
   */
  processorsBusy: number | null;
  /** What the system charges to the group, its file cache included. */
  memoryBytes: number | null;
  /** Its processes and their threads, as the system counts them. */
  tasks: number | null;
};

/** A line of the groups in the history, and what it is called. */
export type HostGroupLine = {
  family: string;
  /**
   * An account's name, "Containers", or a unit's name: its real one while it is the
   * only one of the family, else with a star for every part that differs or may be
   * another one at every start. It may change from read to read; the family does not.
   * Without a group since the monitor was started: what is left of the name in the family.
   */
  label: string;
};

/** Who uses the server, at one read. */
export type HostGroups = {
  /** The time of the sample that asked for it. */
  atMs: number;
  /** How many processors the server has. */
  processors: number;
  /**
   * At most 20 that use or hold something: the 14 busiest and, of the others, the 6
   * that hold the most memory. The busiest first.
   */
  list: HostGroup[];
  /**
   * All other groups that were read, added up; null when there are none. Its sums are
   * null when a group or a folder could not be read, which could belong to them.
   */
  more: { count: number; processorsBusy: number | null; memoryBytes: number | null } | null;
  /** The system's own work and whatever runs outside the groups; null when the use of any group is not known. */
  restProcessorsBusy: number | null;
  /** True when there are more groups than one read looks at: those are in the rest, where that is known. */
  truncated: boolean;
  /**
   * The families the history has lines of, the oldest first: also those that are
   * not in the list now, so that the page can ask for them.
   */
  recorded: HostGroupLine[];
};

/** One sensor chip of the server: of each only its main temperature. */
export type HostTemperature = {
  /**
   * Made of the device itself, so that it is the same after a start and whatever else is
   * there: the kind, the chip's name and the device's, as "nvme-<chip name>-<device name>" or
   * "nic-<chip name>-<bus address>". Processors, and chips for which the system names no
   * device, have a number: "cpu-0", "nic-0".
   */
  id: string;
  kind: "cpu" | "nvme" | "nic" | "other";
  /** What a person reads: "CPU 1", "NVMe <device name>", "Network card 1", else the chip's own name. */
  name: string;
  /** Null when the device does not say it, as some do while they are switched off. */
  celsius: number | null;
  /**
   * The temperature the device names as its limit: its critical one, else its
   * maximum. Null when it names none, or none that can be true.
   */
  limitC: number | null;
};

/** One software array (md); the container of a firmware RAID and a device on which nothing is set up are none. */
export type HostArray = {
  /** "md0" */
  name: string;
  /** "raid1" */
  level: string | null;
  /** How many devices it should have. */
  devices: number | null;
  /** How many of them are missing; null for a level that can miss none. */
  missing: number | null;
  /** False when the system says that the array is not running, or broken. */
  running: boolean | null;
  /** "idle", "check", "repair", "resync", "recover" or "reshape", as the system names it. */
  action: string | null;
  /** How far that action is, 0 to 1; null when idle or not known. */
  progress: number | null;
};

/**
 * What the system itself reports about the machine (design:
 * docs/plans/2026-12-23-host-monitor-health-design.md).
 */
export type HostHealth = {
  /** When it was read. */
  atMs: number;
  /**
   * True when a part could not be listed or read as a whole, or was cut: what is missing of it
   * is null or left out. A sensor that only refuses its temperature, or does not answer for
   * it, is not that.
   */
  incomplete: boolean;
  /** One entry per sensor chip, at most 32, in a fixed order. */
  temperatures: HostTemperature[];
  /** By name, at most 16. Empty where there is none, null when they could not be read. */
  arrays: HostArray[] | null;
  /**
   * Memory errors the system has counted since its start, over all memory
   * controllers. Null where it does not count them.
   */
  memoryErrors: { corrected: number | null; uncorrected: number | null } | null;
  /**
   * Percent of the time since the read before in which work waited: "some" of it, or
   * all of it ("full"). A figure is null at the first read; the whole field is null
   * where the system does not measure it.
   */
  pressure: {
    cpu: { some: number | null };
    memory: { some: number | null; full: number | null };
    io: { some: number | null; full: number | null };
  } | null;
};

export type GpuProviderId = "synthetic" | "nvidia-smi";

/**
 * Where card figures come from. A provider is told when to run and when to
 * stop; it never starts work on its own, so the quiet switch can promise that
 * nothing queries the cards.
 */
export interface GpuProvider {
  readonly id: GpuProviderId;
  /**
   * Starts delivering readings about every intervalMs. Each delivery is the
   * whole set of cards at one moment. onError gets a short plain reason
   * ("no answer", "timeout", "exited"); the provider keeps trying.
   */
  start(opts: {
    intervalMs: number;
    onReading: (gpus: GpuReading[], atMs: number) => void;
    onError: (reason: string) => void;
    /**
     * Who holds the cards, delivered about every holdersEveryMs when both are
     * given. It is a second, rarer query of the cards and ends with stop()
     * like the first. null: the list could not be read this time (the reason
     * went to onError); the last known list is then no longer true.
     */
    holdersEveryMs?: number;
    onHolders?: (holders: HostHolders | null) => void;
  }): void;
  /**
   * Stops at once: when it resolves, nothing queries the cards. It rejects when
   * the reader could not be stopped; calling it again tries again.
   */
  stop(): Promise<void>;
}

/**
 * Who holds memory on the cards right now: a container's processes together,
 * or one process outside a container. Built from the driver's process list and
 * from what the operating system lets any account read about a process.
 *
 * What never gets into it: a whole command line, an environment, a flag
 * outside the fixed list below, a device id. A value is cut at 96 characters.
 */
export type HostHolder = {
  /**
   * The same for as long as the holder lives, and different after a restart
   * of it: built from the container id, or from the process id and its start
   * time. Opaque to the page.
   */
  id: string;
  kind: "container" | "process";
  /** The first 12 characters of the container id, or null outside a container. */
  container: string | null;
  /**
   * The account the holder's processes run as: its name, or its number when
   * the host has no name for it. Null when it cannot be read.
   */
  account: string | null;
  /** True when that account is the one this server runs as. */
  own: boolean;
  /** When the oldest of its processes started, in seconds since the epoch, or null. */
  startedAtS: number | null;
  /** The inference engine recognised from the command line ("vLLM", "llama.cpp", ...), or null. */
  engine: string | null;
  /** The model the engine was started with, as its command line names it, or null. */
  model: string | null;
  /** The program's own name (no path, no arguments), or null. */
  program: string | null;
  /** Start settings from a fixed list of flags per engine, in the order of that list. */
  settings: Array<{ name: string; value: string }>;
  /**
   * The port on this server's local address behind which the engine's own port
   * is, when the process table says so. Not its port setting: a container may
   * have a network of its own. Null when it cannot be told, for a holder that
   * is no engine, and where engines are not read.
   */
  enginePort: number | null;
  /**
   * Its command line does not rule out a page of figures: for SGLang only with
   * its metrics switch, for any other engine always. False for a holder that is
   * no engine.
   */
  enginePage: boolean;
  /** The cards it holds memory on, by position, ascending. */
  cards: Array<{
    index: number;
    /** Memory held on that card by all its processes; null when the driver does not say. */
    memoryUsedBytes: number | null;
    /** How many of its processes the driver lists on that card. */
    processes: number;
  }>;
};

/** The holders at one moment, as a provider delivers them and as the summary carries them. */
export type HostHolders = {
  /** When the process list was read. */
  atMs: number;
  list: HostHolder[];
};

/**
 * What the cards of a run did while it held them, worked out from the monitor's
 * own history (design: docs/plans/2026-12-22-host-monitor-run-usage-design.md).
 * The figures are the cards': when several holders shared a card, each is told
 * the whole card's. A figure the history has nothing for is null, never 0.
 */
export type HostRunUsage = {
  /** Mean busy share of its cards over the covered time, in percent. */
  utilPercent: number | null;
  /** Its cards' mean power, added up, in watts. */
  powerW: number | null;
  /**
   * In watt-hours: each card's mean power times the run's length, added up. A
   * card the history covers for less than 90 % of the run counts only for its
   * covered time; coveredS then says so.
   */
  energyWh: number | null;
  /** The highest temperature one of its cards reported. */
  hottestC: number | null;
  /**
   * The seconds of the run the history has power figures for on its least-covered card, at most
   * lengthS without the time that pauses by the file took of it.
   */
  coveredS: number;
  /** From its first sight to its end, to its last sight when it ended unseen, or to now. */
  lengthS: number;
  /**
   * The tokens its engine had written when that was last read, by the engine's
   * own count since its start; what was counted before a restart of the engine
   * is added. Null when no count was ever read.
   */
  tokensOut: number | null;
  /**
   * True when the engine may have written more than that: the run ended unseen,
   * or the count was last read more than two lists of holders before the time
   * these figures are for. False without a count.
   */
  tokensOutMore: boolean;
  /** The mean of its engine's recorded rates over the time they cover; null when there are none. */
  tokensOutPerS: number | null;
};

/**
 * What the cards and the engine of a run did in its steady part, the time that can be
 * compared with that of another run: without its loading and its waiting (design:
 * docs/plans/2026-12-23-host-monitor-compare-design.md). From the same history and by
 * the same arithmetic as HostRunUsage. A figure that is not known is null, never 0.
 * This is what is stored with the run; an answer has a HostRunSteadyAnswer.
 */
export type HostRunSteady = {
  /** Full minutes, in seconds since the epoch. */
  fromS: number;
  toS: number;
  utilPercent: number | null;
  /** Its cards' mean power, added up, in watts. */
  powerW: number | null;
  hottestC: number | null;
  /** The seconds with power figures, on its least-covered card. */
  coveredS: number;
  /**
   * The mean of its engine's recorded rates and the seconds they cover. Both null when
   * there are none, as where the engines are not read.
   */
  tokensOutPerS: number | null;
  tokensCoveredS: number | null;
};

/** A steady part as it is answered. What it has besides is worked out for each answer and never stored. */
export type HostRunSteadyAnswer = HostRunSteady & {
  /** True when another run of the record held one of this run's cards at some time in this part. */
  shared: boolean;
};

/**
 * What an engine says about itself on its page of figures (design:
 * docs/plans/2026-12-22-host-monitor-engines-design.md). Numbers only: nothing
 * else of the page is kept. A figure that is not known is null, never 0.
 */
export type HostEngineFigures = {
  /**
   * The holder these figures are told to, and the port on this server its page
   * was read on. Holders that share a page are each told the whole page's.
   */
  holderId: string;
  port: number;
  /** When the page was read. */
  atMs: number;
  requestsRunning: number | null;
  requestsWaiting: number | null;
  /**
   * Tokens written and read per second over the time between the last two
   * reads. Null on the first read and when the engine was started again in
   * between.
   */
  tokensOutPerS: number | null;
  tokensInPerS: number | null;
  /** Mean time to first token, in seconds, of the requests whose first token came in that time; null when none did. */
  firstTokenS: number | null;
  /** KV-cache in use, in percent. */
  cachePercent: number | null;
  /** The tokens written since the engine started, by its own count at this read. */
  tokensOutTotal: number | null;
  /**
   * What that count grew by since the read before, series by series: one that
   * went down or is new was counted from 0. Null without a read before.
   */
  tokensOutGrowth: number | null;
};

/**
 * One run: a holder from the first time the monitor saw it to the last. The
 * monitor writes runs down itself, from the lists of holders it reads; nothing
 * is asked of a container runtime or a scheduler.
 *
 * The descriptive fields are the holder's as last seen (see HostHolder for
 * what may be in them and what never is); enginePort is the last one known, and
 * so are engine, model and settings: a list that names no engine takes none away.
 */
export type HostRun = Pick<
  HostHolder,
  | "id"
  | "kind"
  | "container"
  | "account"
  | "own"
  | "engine"
  | "model"
  | "program"
  | "settings"
  | "enginePort"
> & {
  /** Every card it held memory on at some time, by position, ascending. */
  cards: number[];
  /** When the holder itself started (it may be older than the monitor's first sight of it), or null. */
  startedAtS: number | null;
  /** The first and the last list of holders it was in, in seconds since the epoch. */
  firstSeenS: number;
  lastSeenS: number;
  /**
   * When it was found gone: the time of the first list without it. Null while
   * it is still held, or while nobody knows (the reader is stopped).
   */
  endedAtS: number | null;
  /**
   * True when it ended while nothing was read (a pause, a restart, failed
   * reads): it was alive at lastSeenS and gone at endedAtS, and nothing is
   * known in between.
   */
  endedUnseen: boolean;
  /**
   * Only of a run that was new in the first list after a stretch without one, or
   * in the first list ever: it was already going at firstSeenS, nobody knows since
   * when. startedAtS is no date for that: a container can be up for days before it
   * takes a card. A run recorded before the monitor kept this has no such mark.
   */
  beganUnseen?: true;
  /** The most memory it held on all its cards together at one list, or null when never reported. */
  peakMemoryBytes: number | null;
  /**
   * What its cards did meanwhile. Worked out once at its end and kept; for a
   * run that is still going, with every answer. Null for a run recorded before
   * the monitor kept this, and when the history could not be read.
   */
  usage: HostRunUsage | null;
  /**
   * Its steady part. Worked out once at its end and kept, or at a later start for a
   * run recorded before the monitor kept this, while its minutes are still there. Null
   * without such a part, for a run that is still going, for one of more than 24 hours
   * and when the history could not be read.
   */
  steady?: HostRunSteady | null;
  /** What somebody called the run, to tell it from others with the same settings. Nothing sets it yet. */
  label?: string | null;
};

/**
 * What a harness that starts engine runs wrote down about one of them (design:
 * docs/plans/2026-12-23-host-monitor-records-design.md). Its words are text that a file
 * gave: cleaned and cut by the server, and shown only as text. The run counts by its
 * record when final and valid are true and kind is null or "measured".
 */
export type HostRunRecord = {
  /** What the harness called this run: "warm-up", "16-02". */
  label: string | null;
  /** The harness's word for what the run was for; null or "measured": a measurement. */
  kind: string | null;
  /** False while the harness has not finished the record. */
  final: boolean;
  /** What the record says of the run; null when it does not say. */
  valid: boolean | null;
  /** Its reasons when the run is not valid; at most 3. */
  why: string[];
  /** Its remarks on a run that still counts; at most 3. */
  marks: string[];
  /** What the harness varied in this series of runs, as it names it: "batch-size". */
  axis: string | null;
  /** This run's value on that axis; null without an axis. */
  value: string | null;
  /** The record says that this run is the reference of its axis: nothing was changed. False without an axis. */
  reference: boolean;
  /** The harness's own figures, in the record's order; at most 12. */
  numbers: Array<{ name: string; value: number }>;
};

/** A run known from a harness's record alone: the Monitor saw no holder for it. Nothing of the cards is known of it. */
export type HostRecordedRun = {
  /**
   * Opaque and the same for one record from read to read: "r:c:" and the first 12 characters
   * of the container's id, or "r:p:" and a short hash of the record's place when it names no
   * container. The two kinds cannot meet. Never a path.
   */
  id: string;
  /** From the record's own times, in seconds since the epoch; null when it gives none or one that cannot be right. */
  startedAtS: number | null;
  endedAtS: number | null;
  /** The first 12 characters of the container's id the record names, or null. */
  container: string | null;
  record: HostRunRecord;
};

/**
 * What names one run in an address and in GET /api/host/run: 12 hexadecimal digits worked
 * out from the run's key (runRefOf in host-monitor-runs.ts), so that no holder's id gets
 * there. It never changes. A name and not a secret: it gives no access. An older server
 * sends none.
 */
export type HostRunRef = { ref: string };

/** A run known from its record alone, as it is answered. */
export type HostRecordedRunAnswer = HostRecordedRun & HostRunRef;

/** A run as it is answered: always with its reference and the fields for its steady part and its record. Only a HostRun is stored. */
export type HostRunAnswer = Omit<HostRun, "steady"> & HostRunRef & {
  steady: HostRunSteadyAnswer | null;
  /** Null: no record names this run's container. Always null while HostRuns.records is null. */
  record: HostRunRecord | null;
};

/**
 * GET /api/host/runs?rangeS=3600: the runs that overlap the range, oldest
 * first, and the stretches of the range in which holders were not read.
 */
export type HostRuns = {
  /** The range answered: seconds since the epoch. */
  fromS: number;
  toS: number;
  runs: HostRunAnswer[];
  /** True when more runs overlap the range than one answer carries; the newest are kept. */
  truncated: boolean;
  /**
   * Stretches of the range without a list of holders (longer than three of its
   * intervals), oldest first. At most 200: of more, those with the shortest
   * reads between them are told as one.
   */
  unknown: Array<{ fromS: number; toS: number }>;
  /** The folder of a harness's records; null when none is read. An older server sends no such field. */
  records: HostRunRecordsState | null;
  /**
   * The records that overlap the range and name no container of which the Monitor's whole
   * record holds a run, oldest first. Empty while records is null. An older server sends
   * neither this field nor the next one.
   */
  recorded: HostRecordedRunAnswer[];
  /** True when there are more of these than the 200 that one answer carries; the newest are kept. */
  recordedTruncated: boolean;
};

/**
 * GET /api/host/run?ref=3f9a0c51d2e7: the one run with this reference, in runs or in
 * recorded; neither has one when no such run is kept, as far as the records could be read
 * (records.incomplete). The reference of a record whose container the monitor saw is answered
 * with the newest run of that container, which has a reference of its own. The range goes
 * from the run's beginning to now: from its first sight, or from its record's start or,
 * without that, its end. It is empty (fromS = toS) without a run, and for a record without any time.
 */
export type HostOneRun = HostRuns & {
  /** False when another run that is kept has the same reference; the one that began later is told. */
  unique: boolean;
};

/** How far the records of a harness are known. */
export type HostRunRecordsState = {
  /** When the folder was last read through, in seconds since the epoch; null before the first time. */
  readAtS: number | null;
  /** A folder or a file could not be read, or there were more than are looked at or kept. */
  incomplete: boolean;
};

/** What needs a look: something that holds for a while (rules: WATCH_RULES in host-monitor-watch.ts). */
export type HostConcernKind =
  /** A card is close to the temperature at which it slows itself down. */
  | "card-hot"
  /** A card that was there before is not in the reader's answers. */
  | "card-gone"
  /** A card reads busy while no holder is listed on it and next to none of its memory is in use. */
  | "card-unheld"
  /** The cards' reader gives no answer. */
  | "reader-silent"
  | "volume-full"
  | "memory-low"
  /** An engine has requests waiting and writes nothing. */
  | "engine-waiting"
  /** A software array misses a device, or is not running. */
  | "array-degraded"
  /** The system counted memory errors that could not be corrected. */
  | "memory-uncorrected"
  /** The count of corrected memory errors grew within the last hour. */
  | "memory-corrected"
  /** A sensor is close to the limit its device names. */
  | "sensor-hot"
  /** All work waited for memory for a good part of the time. */
  | "memory-pressure"
  /** A service that the host wants to run has ended or failed, or its model has. */
  | "service-down";

export type HostConcern = {
  /** Opaque, and the same for as long as the concern is kept. */
  id: string;
  kind: HostConcernKind;
  /** What it is about; empty for the reader and for all that is about the server's memory. */
  subject: {
    /** The card's position. */
    card?: number;
    /** The filesystem's mount point. */
    volume?: string;
    /** Its holder, the last port that was known of it, and the name and model it began with. */
    engine?: { holderId: string; port: number; name: string | null; model: string | null };
    /** The software array's name. */
    array?: string;
    /** The sensor's id and name (HostTemperature). */
    sensor?: { id: string; name: string };
    /** The service's name, what of it has ended or failed, and the newest reason for that. */
    service?: { name: string; part: "instance" | "model"; reason: Reason | null };
  };
  /** The first and the last reading by which it held, in seconds since the epoch; null while it holds. */
  beganAtS: number;
  endedAtS: number | null;
  /** True when it ended while nothing was read: nobody knows when, only that it was over at endedAtS. */
  endedUnseen: boolean;
  /** Only of a card that is gone, and only when it ended because the monitor gave the card up, not because it was back. */
  noLongerExpected?: true;
  /**
   * Only of an engine, and only while the concern holds: ten or more lists of the
   * holders in a row had its holder and brought no figure of it. "unanswered": after
   * the newest list its page was asked and did not come; "unknown": it was not asked
   * (its port is not known, or claimed twice), or came without these figures. Not kept
   * in the file.
   */
  noFigures?: "unanswered" | "unknown";
  /**
   * The worst while it held: the highest temperature (°C), the highest power of a card
   * that nothing holds (W), the highest fill (%), the least free memory (%), the most
   * requests waiting, the most missing devices, the highest count of
   * uncorrected errors, how many corrected ones were counted meanwhile,
   * the highest memory pressure (%). Null for a kind without one, for an array of which
   * only "not running" is known, and for corrected errors of which only the time is known.   */
  figure: number | null;
};

/** The concerns that hold now, the oldest first; an empty list: nothing needs a look. */
export type HostWatchNow = {
  /** The time of the newest reading. */
  atMs: number;
  concerns: HostConcern[];
};

/** A moment worth a line: a run was seen for the first time, or found gone. */
export type HostHappening = {
  id: string;
  kind: "run-began" | "run-ended";
  /** In seconds since the epoch. */
  atS: number;
  /**
   * True when the holders were not read as it happened. A run is then told as begun at
   * the list that had it first, the end of that time, and was already going.
   */
  unseen: boolean;
  /** The run as it was then; at its end with what it used. */
  run: Pick<
    HostRun,
    | "id"
    | "kind"
    | "container"
    | "account"
    | "engine"
    | "model"
    | "program"
    | "cards"
    | "startedAtS"
    | "firstSeenS"
    | "lastSeenS"
    | "endedAtS"
    | "endedUnseen"
    | "beganUnseen"
    | "usage"
  >;
};

/**
 * GET /api/host/events?rangeS=3600: the concerns that overlap the range and the
 * happenings in it, both oldest first.
 */
export type HostEvents = {
  /** The range answered: seconds since the epoch. */
  fromS: number;
  toS: number;
  concerns: HostConcern[];
  happenings: HostHappening[];
  /** True when there are more than the 500 one answer carries; the newest are kept. */
  truncated: boolean;
  /**
   * Stretches of the range without any sample, as when the monitor did not run, and
   * the time before events were kept: what happened then is not known. Exact to a
   * minute up to 48 hours, to a quarter of an hour beyond.
   */
  unknown: Array<{ fromS: number; toS: number }>;
  /**
   * Stretches in which the lists of who holds the cards were not read, as during a
   * pause: the same as HostRuns.unknown, so they may overlap the ones above. They say
   * nothing of the cards' own figures. Empty on a server without cards.
   */
  holdersUnread: Array<{ fromS: number; toS: number }>;
};

/**
 * The energy of a stretch of time over one line of power, worked out from the
 * monitor's own history as a run's is (HostRunUsage.energyWh).
 */
export type HostEnergyFigure = {
  /**
   * In watt-hours: the mean power times the length of the stretch when whole, else
   * times coveredS alone. Null when nothing was read, never 0.
   */
  energyWh: number | null;
  /**
   * The seconds of the stretch the history has power figures for, by its rows: each can
   * count up to one sampling interval more than was read. Never more than the stretch has
   * outside the pauses by the file.
   */
  coveredS: number;
  /** At least 90 % of the stretch was read, so the figure stands for all of it. */
  whole: boolean;
};

/**
 * The same of the whole range, by the same rule and not by adding up the figures of
 * the stretches: coveredS and lengthS are the sums of theirs, energyWh the mean over
 * all that was read, times lengthS when whole, else times coveredS.
 */
export type HostEnergyTotal = HostEnergyFigure & { lengthS: number };

/**
 * GET /api/host/energy?edges=1800000000,1800003600&cards=0,1: the energy between
 * each two neighbouring edges. "all" is the server's own line of all cards, so a
 * card that was not asked for, or is gone by now, is in it too, for as long as it
 * was read. cards: those that were asked for, in that order.
 */
export type HostEnergy = {
  /** When this was worked out: seconds since the epoch. */
  atS: number;
  /**
   * One per two edges, cut at the newest sample of the cards, or at atS when that is
   * two sampling intervals old or older; one that begins later is empty (fromS = toS).
   */
  stretches: Array<{
    fromS: number;
    toS: number;
    all: HostEnergyFigure;
    cards: Array<{ index: number } & HostEnergyFigure>;
  }>;
  all: HostEnergyTotal;
  cards: Array<{ index: number } & HostEnergyTotal>;
};

/** What a series measures; the page picks the unit and the wording from it. */
export type HostSeriesKind =
  | "percent"
  | "bytes"
  | "watts"
  | "celsius"
  | "load"
  /** Tokens per second. */
  | "tokens"
  /** A number of requests. */
  | "requests"
  | "seconds"
  /** Bytes per second. */
  | "bytesPerS"
  /** Processors in use; 1.0 is one fully busy. */
  | "processors";

/**
 * One line of history. Keys are stable and plain:
 *   gpu.<index>.util | gpu.<index>.mem | gpu.<index>.power | gpu.<index>.temp
 *   gpus.util (mean of the cards) | gpus.mem | gpus.power (sums) | gpus.temp (the hottest)
 *   host.cpu | host.mem | host.load
 *   host.disk.read | host.disk.written | host.net.received | host.net.sent (bytes per second)
 *   host.vol.<id>.fill (percent, once a minute; <id>: HostVolume's id)
 *   group.<family>.cpu (processors in use) | group.<family>.mem (bytes; <family>: HostGroup's family)
 *   health.temp.cpu | health.temp.nvme | health.temp.nic (the hottest sensor of that kind)
 *   health.pressure.cpu.some | health.pressure.memory.some | health.pressure.memory.full |
 *   health.pressure.io.some | health.pressure.io.full (percent)
 *   engine.<port>.out | engine.<port>.in (tokens per second) | engine.<port>.running |
 *   engine.<port>.waiting (requests) | engine.<port>.first (seconds) | engine.<port>.cache (percent)
 *   (<port>: the engine's port on this server, HostHolder's enginePort)
 */
export type HostSeriesInfo = {
  key: string;
  kind: HostSeriesKind;
  /** A fixed top when one exists (100 for a percent, total memory in bytes). */
  top: number | null;
  /** A line worth drawing that values may cross (power limit, the temperature at which a card slows down). */
  limit: number | null;
};

/**
 * How far a pause has come, whoever asked for it: the quiet switch, the pause file
 * or both. Only "on" promises that nothing queries the cards: "stopping" means the
 * reader was told to end and has not ended yet, or a read that the pause ends has
 * not come back, "failed" that the reader could not be stopped (it may still run).
 */
export type QuietState = "off" | "stopping" | "on" | "failed";

/**
 * The answer of POST /api/host/quiet and of the monitor's setQuiet. requested
 * and saved are about this one request; the rest is the state at the moment of
 * the answer, which may already come from a newer request.
 */
export type HostQuietResult = {
  /** What this request asked for. */
  requested: boolean;
  /** Is a pause asked for, as in the summary? Whether the reader has stopped: quietState. */
  quiet: boolean;
  quietState: QuietState;
  quietSinceMs: number | null;
  /** False when this request's own wish could not be written down: it would not survive a restart. */
  saved: boolean;
  /**
   * "paused_by_host": the request asked for the end of a pause that the file holds, and
   * changed nothing. Null: it was carried out.
   */
  refused: "paused_by_host" | null;
  /** What pauses the reading, the same as in the summary. */
  paused: HostPaused;
};

/**
 * What the monitor reads (design: docs/plans/2026-12-24-host-monitor-reads-design.md):
 *   cards: their figures, by one program that keeps running; card-list: who holds memory on
 *   them; processes: the facts about such a process; engines: the engines' own pages;
 *   records: what a harness wrote about its runs; slot: the file that says who has reserved the
 *   cards; server: processor time, memory and load;
 *   flows: what goes to the disks and over the network; volumes: how full the filesystems
 *   are; groups: who uses the server; health: what the system reports about the machine;
 *   pause-file: whether the file is there that pauses the reading; services: what the host's
 *   helper tells of the services that the host defines; service-actions: a preview or an action
 *   for one of them, after a press.
 * And what the rest of DeckTerm reads, which is counted with them. The switch ends none of it;
 * a pause by the file holds back toolbar, operators, list-git and, for the lists of a page,
 * process-list:
 *   toolbar: the processor, memory and disk figures of GET /api/stats; process-list: the
 *   program that lists all processes; self-check: DeckTerm's health checks; own-tmux: a
 *   question to its own tmux server; operators: a look for the sessions of operators;
 *   list-git: git for the list of terminals.
 */
export type HostReadKind =
  | "cards"
  | "card-list"
  | "processes"
  | "engines"
  | "records"
  | "slot"
  | "server"
  | "flows"
  | "volumes"
  | "groups"
  | "health"
  | "pause-file"
  | "services"
  | "service-actions"
  | "toolbar"
  | "process-list"
  | "self-check"
  | "own-tmux"
  | "operators"
  | "list-git";

/** Why reading is paused, and how far the pause has come. */
export type HostPaused = {
  /** Since when the quiet switch is on; null: it is off. */
  switchSinceMs: number | null;
  /**
   * Since when the file was seen, or could not be looked at. Null: it does not pause, or it was
   * not looked at yet: then file is "unknown", and nothing is read before the first look.
   */
  fileSinceMs: number | null;
  /** "none": no such file is set. "unknown": it cannot be looked at, or was not yet, which counts as there. */
  file: "none" | "absent" | "present" | "unknown";
  /** The reads that the pause ends and that have not come back yet. */
  stillOpen: HostReadKind[];
  /**
   * The cards alone, whatever else is still being read: the process of their reader has ended,
   * or there is none, and no read of the cards or of what holds them is open, nor a preview or an
   * action for a service, for which the host's helper may look at the cards. False while the
   * reader runs, while it is being stopped and when it could not be stopped. quietState is about
   * all that the pause ends, so it can go back to "stopping" while the cards have long stopped.
   */
  cardsStopped: boolean;
  /**
   * When the newest pause by the file that is over came to its end, and the same of the quiet
   * switch: what the history has from before that moment is from before a pause. Null: none is
   * known, in the 30 days for which pauses are kept. Told also while nothing pauses; while a newer
   * pause of that cause goes on it is the end of the one before. An end that nobody saw counts
   * with the moment at which it was found.
   */
  fileEndedMs: number | null;
  switchEndedMs: number | null;
};

/** One kind of read, counted since the monitor started. */
export type HostRead = {
  kind: HostReadKind;
  /**
   * Who is asked: the cards' driver, an engine, the system by its files, or the host's helper for
   * services. "deckterm": it is no read of the monitor but one of the rest of DeckTerm, whoever
   * is asked.
   */
  of: "driver" | "engine" | "files" | "helper" | "deckterm";
  /**
   * The first that fits. "off": by a setting, or that part of DeckTerm is not there.
   * "not-there": this server has no such thing. "paused": of the rest of DeckTerm only those
   * that a pause by the file holds back; process-list goes on in it for its two events.
   * "failing": the newest one that ended failed, of the engines one of the newest round, or
   * the cards' program is silent.
   */
  state: "off" | "not-there" | "paused" | "failing" | "reading";
  /** Empty unless paused. */
  pausedBy: Array<"switch" | "file">;
  /** The first failure since the last good read. */
  failingSinceMs: number | null;
  /** The newest one lacked something. */
  partly: boolean;
  /** How far apart they are meant to be; null for those without a pace of their own: "processes", "service-actions", and of the rest of DeckTerm all but "self-check". */
  everyMs: number | null;
  /** After this one is given up, or for some kinds one file or one answer of it; null: never. */
  limitMs: number | null;
  /** Null: none has ended yet. */
  lastAtMs: number | null;
  /** How many have begun and have not come back, also those that were given up. */
  open: number;
  times: number;
  failures: number;
  /** Null for "cards": their program repeats by itself, and how long it takes is not seen. */
  totalMs: number | null;
  longestMs: number | null;
  /** How many files were opened; null for all but "processes". */
  files: number | null;
};

/** One pause. */
export type HostPauseSpan = {
  by: "switch" | "file";
  /** When it was asked for. */
  askedMs: number;
  /** When it was in force: the reader had ended and no read that it ends was open. Null: not yet, or it ended before that. */
  stoppedMs: number | null;
  /** Null while it goes on. */
  endedMs: number | null;
  /** Nobody saw its end: it was over by endedMs. */
  endUnseen: boolean;
  /** Of a pause by the file: whether the file was seen at least once in it. False: it could only not be checked. */
  seen?: boolean;
};

/** GET /api/host/reads: what the monitor reads now, and how often it did since it started. */
export type HostReads = {
  atMs: number;
  /** The start of the monitor, from which it counts. */
  sinceMs: number;
  /** True with example cards: the counts are the turns of the example, and nothing is read. Those of the rest of DeckTerm are real all the same. */
  example: boolean;
  quietState: QuietState;
  paused: HostPaused;
  /**
   * Does the timer that looks for operators' sessions, for their alerts, do anything here?
   * It looks with no page open too.
   */
  operatorAlerts: boolean;
  /** In the order of HostReadKind: all twenty, or eighteen where the part "services" is off. */
  reads: HostRead[];
  /** The program that reads the cards; pid and startedAtMs are null while there is none, pid also when its number is not known. Null without cards and with example cards. */
  cardReader: { pid: number | null; startedAtMs: number | null; intervalMs: number; starts: number } | null;
  /** The newest ten, the newest first. */
  pauses: HostPauseSpan[];
};

/**
 * GET /api/host/reads?fromS=1800000000&toS=1800003600: the same counts between two times,
 * from the whole rows of the history that lie inside: minutes when the time begins where
 * all of them are still kept (HostHistorySpan has the border), else quarters of an hour. A
 * history that cannot be read is no answer: 503, history_unreadable.
 */
export type HostReadsWindow = {
  /** What was counted; equal when no whole row lies inside. */
  fromS: number;
  toS: number;
  stepS: 60 | 900;
  /**
   * The seconds of it in which the monitor ran and counted, by rows: a row that lacks at most
   * one sample, and one more for every hundred that are due in it, counts as a whole; one
   * that lacks more counts the time of its samples. With 0 no count is known.
   */
  sampledS: number;
  /**
   * In the order of HostReadKind: all twenty. Where the part "services" is off its two are told
   * only when some of them were counted then.
   */
  reads: Array<{
    kind: HostReadKind;
    of: HostRead["of"];
    times: number | null;
    failures: number | null;
    totalMs: number | null;
    longestMs: number | null;
    files: number | null;
  }>;
  /** How often the program that reads the cards was started; example cards have none. */
  readerStarts: number | null;
  /** Those that touch what was asked for, not only what was counted; the oldest first. */
  pauses: HostPauseSpan[];
  /**
   * Until when the pauses are told: the end of what was asked for, or now where that is
   * earlier. Of the time after it nothing is known, also not that an open pause goes on.
   */
  pausesToS: number;
  /** There may have been more: older ones are not kept, or it begins before the list of them does. */
  pausesCut: boolean;
};

/** GET /api/host/summary. With enabled false nothing but that field is present. */
export type HostSummary =
  | { enabled: false }
  | {
      enabled: true;
      /** "none": the monitor runs but found no card source on this host. */
      provider: GpuProviderId | "none";
      /** Is a pause asked for, by the quiet switch or by the pause file? Whether the reader has really stopped: quietState. */
      quiet: boolean;
      quietState: QuietState;
      /** Since when one of the two has held without a break. */
      quietSinceMs: number | null;
      /** What pauses the reading, the same as in HostReads. */
      paused: HostPaused;
      intervalMs: number;
      /** When the newest card reading was taken; null before the first. */
      atMs: number | null;
      /** True when the newest reading is older than three intervals (and no pause is the reason). */
      stale: boolean;
      /** Why the last read failed, in a few plain words, or null. */
      error: string | null;
      gpus: Array<
        Omit<GpuReading, "tempMarginC"> & {
          /** tempC + tempMarginC at the reading, when both are known. */
          tempLimitC: number | null;
        }
      >;
      totals: {
        count: number;
        /** Mean of the cards that report it. */
        utilPercent: number | null;
        /** How many cards are busy at all (utilPercent >= 1). */
        busyCount: number | null;
        /**
         * Sums over the cards that report the figure. The total beside each is of the
         * same cards, and null when one of them does not report its own.
         */
        memoryUsedBytes: number | null;
        memoryTotalBytes: number | null;
        powerW: number | null;
        powerLimitW: number | null;
        hottestC: number | null;
        hottestIndex: number | null;
      };
      /** Every field is null while a pause by the file is asked for, and volumes, groups and health are null then too. */
      host: HostReading;
      /**
       * How full the server's filesystems are, read once a minute. Null before
       * the first read, where it cannot be read, after a read that failed, and when
       * the newest read is older than three minutes or lies in the future.
       */
      volumes: HostVolumes | null;
      /**
       * Who uses the processors and the memory. Null when that is switched off,
       * where the system has no control groups of version 2, before the first
       * read, and when the newest read is older than three of its intervals.
       */
      groups: HostGroups | null;
      /**
       * What the system reports about the machine itself. Null when that is switched
       * off, before the first read, and when the newest read is older than three of
       * its intervals.
       */
      health: HostHealth | null;
      /**
       * Who holds the cards, or null when that is not known: before the first
       * read, while the reader is stopped, after a read that failed, when the
       * list is older than three of its intervals, or on a host without cards.
       * An empty list is an answer: nothing holds memory on any card.
       */
      holders: HostHolders | null;
      /**
       * The engines' own figures, for the holders whose page was read at the
       * newest list. Null when engines are not read on this server, and
       * whenever holders is null. A holder without an entry has no figures:
       * its engine is not one that is read, its port on this server is not
       * known, or its page could not be read.
       */
      engines: HostEngineFigures[] | null;
      /**
       * What needs a look now; null after a stop, and after a start until there are three
       * samples of the server and, with cards, after a start or a pause until three
       * answers of their reader, unless something is known to need a look. The same holds from
       * the moment a pause by the file is asked for, in which nothing new begins or ends.
       */
      watch: HostWatchNow | null;
      /**
       * Who has reserved the cards; absent where no slot file is set, and on an older server.
       * Null when that is not known now: before the first read, in a pause by the file, after a
       * read without a clear answer, and when the newest is older than three of its intervals.
       */
      slot?: HostSlot | null;
      /** How the services that the host defines are doing; absent where that part is off, and on an older server. */
      services?: HostServicesSummary;
      /** May this caller flip the quiet switch (owner or administrator)? */
      mayQuiet: boolean;
    };

/**
 * What the slot file says: who has reserved the cards (design:
 * docs/plans/2026-12-26-host-monitor-slot-design.md). The words are somebody else's, cleaned
 * and cut; null: the file does not say it, or not so that it can be read. It is no ground for
 * an action: it is up to 15 seconds old.
 */
export type HostSlot =
  | { taken: false; readAtMs: number }
  | {
      taken: true;
      who: string | null;
      job: string | null;
      sinceMs: number | null;
      untilMs: number | null;
      /** Ascending, each once. */
      cards: number[] | null;
      /** When the file was read, by the server's clock. */
      readAtMs: number;
    };

/**
 * GET /api/host/history?keys=a,b&rangeS=3600. Columns are aligned: every
 * series has one entry per time step, null where nothing was recorded.
 */
export type HostHistory = {
  /** Seconds since the epoch, ascending, one per step. */
  t: number[];
  stepS: number;
  series: Array<
    HostSeriesInfo & {
      avg: Array<number | null>;
      /** Present when a step covers more than one sample. */
      min?: Array<number | null>;
      max?: Array<number | null>;
    }
  >;
};

/**
 * GET /api/host/history?keys=a,b&fromS=1800000000&toS=1800003600: a span instead of a
 * range that ends now. All its steps come from one table: from the rows of a minute
 * (stepS 60) when the span begins at or after the first full quarter of an hour whose
 * minutes are all still kept, else, for the whole span, from the rows of a quarter of an
 * hour (stepS 900). The figures change from quarters to minutes at that same border. t has
 * the start of every row the span touches, so the first may lie before fromS, and none when
 * nothing of the span lies between the first quarter that is kept (30 days) and now. There
 * are at most 2880 steps, as many as 30 days have quarters and 48 hours have minutes: a span
 * of 30 days that begins inside a quarter begins at the next one instead. A history that
 * cannot be read is no answer: 503, history_unreadable.
 */
export type HostHistorySpan = Omit<HostHistory, "series"> & {
  /**
   * What was answered, by steps and figures alike: no later than now and no earlier than the
   * first full quarter of an hour that is still kept. A span that lies wholly ahead begins and
   * ends now, one that lies wholly before begins and ends at that quarter.
   */
  fromS: number;
  toS: number;
  series: Array<
    HostHistory["series"][number] & {
      /**
       * Over the whole answered span: the mean, the highest value and the seconds that
       * have a value. Null where the series has nothing in it.
       */
      figures: { avg: number; max: number; coveredS: number } | null;
    }
  >;
};
