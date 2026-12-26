// Who uses the server: its accounts, services and containers, from the system's own
// accounting (design: docs/plans/2026-12-23-host-monitor-groups-design.md).
//
// The control groups (version 2) count the processor time of everything that ever
// ran in them, so two reads of a group's cpu.stat also tell what programs used that
// lived for seconds in between. No list of processes is read.
//
// What leaves this file: the names of accounts and units, twelve characters of a
// container's id, and numbers. Nothing about a single process.
//
// Nothing here throws. A figure that cannot be told is null, never 0.

import { createHash } from "node:crypto";
import { opendir } from "node:fs/promises";
import { cpus } from "node:os";
import { basename, dirname, join } from "node:path";
import { accountNames, readStart, shown } from "./host-monitor-holders";
import type { HostReadOutcome, HostReadsLedger } from "./host-monitor-reads";
import { MAX_SERIES } from "./host-monitor-store";
import type { HostGroup, HostGroupLine, HostGroups } from "./host-monitor-types";

/** Everything one read tells, before the summary and the history take their parts. */
export type GroupReading = {
  /** The time of the sample that asked for it. */
  atMs: number;
  processors: number;
  /** All groups that were read, in the order of their folders. */
  groups: HostGroup[];
  restProcessorsBusy: number | null;
  truncated: boolean;
  /**
   * The families of the listed groups whose count could not be read; null when a
   * folder that is there could not be listed, so that it may be any family.
   */
  unread: string[] | null;
};
export type GroupReader = (atMs: number) => Promise<GroupReading | null>;

/** The most groups one read looks at. */
export const MAX_GROUPS = 512;
/** The most entries of one folder that are looked at. */
const MAX_ENTRIES = 4_096;
/** So many groups at a time, three small files each. */
const GROUPS_AT_ONCE = 16;
/** After this a read is given up as a whole. */
export const READ_WAIT_MS = 2_000;
/** Over a longer time a mean says nothing of any moment in it. */
const MAX_GAP_INTERVALS = 10;
/** The line that is needed is the first one of the file. */
const MAX_STAT_BYTES = 4 * 1024;
const MAX_NUMBER_BYTES = 64;
const MAX_LABEL_CHARS = 80;
const MAX_FAMILY_CHARS = 40;
const SHORT_ID_CHARS = 12;

const MIB = 1024 ** 2;

// --------------------------------------------------------------- the families

/** The family of all containers together, and what its line is called. */
const CONTAINERS = "containers";
const CONTAINERS_LABEL = "Containers";

const PLAIN_NAME = /^[a-z0-9]+(-[a-z0-9]+)*$/;
const UNIT_ENDING = /[.-](service|scope|slice)$/;

/** Only a unit's own ending may have a dot, so no two plain names get one slug. */
function isPlain(name: string): boolean {
  const ending = UNIT_ENDING.exec(name)?.[0];
  if (ending === undefined) return PLAIN_NAME.test(name);
  return ending.startsWith(".") && PLAIN_NAME.test(name.slice(0, -ending.length));
}

/**
 * A name for a key of the history, at most 40 characters. One that is more than
 * a plain name, or too long, carries a part of its hash behind an underscore,
 * which no plain one has.
 */
function slugOf(name: string): string {
  const slug = name.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "");
  if (isPlain(name) && slug.length <= MAX_FAMILY_CHARS) return slug;
  const hash = `_${createHash("sha256").update(name).digest("hex").slice(0, 6)}`;
  return slug.slice(0, MAX_FAMILY_CHARS - hash.length).replace(/-$/, "") + hash;
}

/**
 * A unit's name with "*" for every part that may be another one at every start: an
 * id as a whole, a long run of hexadecimal characters, a number. A number inside a
 * word too: "x2d04" and "03h04m" are parts of a time. The ids go first: the "b" of
 * "job" before one would make a longer run with its first eight characters.
 */
function patternOf(name: string): string {
  return name
    .replace(/[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}/gi, "*")
    .replace(/[0-9a-f]{8,}|\d+/gi, "*");
}

/**
 * What the history calls a group: the same after a restart, and for units that
 * differ only in a number or an id. name: an account's label, a unit's or a
 * folder's name. A pattern is no plain name, so it always carries its hash and is
 * never the family of a real name.
 */
export function groupFamily(kind: HostGroup["kind"], name: string): string {
  if (kind === "container") return CONTAINERS;
  if (kind === "account") return `account-${slugOf(name)}`;
  return `unit-${slugOf(patternOf(name))}`;
}

/** A name as it may be shown: no control characters, not too long. */
const shownName = (name: string) =>
  [...name.replace(/[\p{Cc}\p{Cf}\u2028\u2029]/gu, "")].slice(0, MAX_LABEL_CHARS).join("");

/**
 * Names the lines of the history, anew at every read: a unit that is the only one of
 * its family there by its real name, several by the pattern they share. A family that
 * no group has now keeps the name it had last; one that had none since the start of
 * the monitor has what its key says. The name is for the page alone: the family, and
 * with it the series, never depends on it. mayLack: the families that may have
 * another group than those that were read; null: any may, as after a listing that
 * failed or was cut.
 */
export function createFamilyLabels(): (
  groups: HostGroup[],
  families: string[],
  mayLack?: string[] | null,
) => HostGroupLine[] {
  const labels = new Map<string, string>();

  /** own: the groups of the family that were read; another: is there perhaps one more? */
  function labelOf(family: string, own: HostGroup[], another: boolean): string {
    const { id, kind, label } = own[0]!;
    if (kind === "container") return CONTAINERS_LABEL;
    if (kind === "account") return label;
    // The folder's name, which the family is made from: the label may be cut inside a number.
    const name = id.slice(kind.length + 1);
    const alone = own.length === 1 && (!another || labels.get(family) === shownName(name));
    return shownName(alone ? name : patternOf(name));
  }

  return (groups, families, mayLack = []) => {
    // Only those with a line are kept, whose number has a limit.
    const recorded = new Set(families);
    for (const family of labels.keys()) if (!recorded.has(family)) labels.delete(family);
    for (const [family, own] of Map.groupBy(groups, (group) => group.family)) {
      if (!recorded.has(family)) continue;
      labels.set(family, labelOf(family, own, mayLack === null || mayLack.includes(family)));
    }
    return families.map((family) => ({ family, label: labels.get(family) ?? labelInKey(family) }));
  };
}

function labelInKey(family: string): string {
  if (family === CONTAINERS) return CONTAINERS_LABEL;
  return family.replace(/^(unit|account)-/, "").replace(/_[0-9a-f]{6}$/, "") || family;
}

// ----------------------------------------------------------------- the reader

const CONTAINER_SCOPE = /^(?:docker|cri-containerd|crio|libpod)-([0-9a-f]{12,64})\.scope$/;
const CONTAINER_ID = /^[0-9a-f]{12,64}$/;
/** Units that are no groups of their own at the top either. */
const NO_GROUP = /\.(mount|socket|swap|device|automount|path|timer|target)$/;
/** The tree's own folder, as dirname() has it for the folders in it. */
const TOP = ".";

/** A group that is to be read. path: its folder below the root. */
type Found = Pick<HostGroup, "id" | "kind" | "label" | "family"> & { path: string };

function found(kind: HostGroup["kind"], path: string, name: string, label = name): Found {
  return {
    path,
    kind,
    id: `${kind}:${kind === "container" ? label : name}`,
    label: shownName(label),
    family: groupFamily(kind, kind === "account" ? label : name),
  };
}

const containerAt = (path: string, id: string) =>
  found("container", path, id, id.slice(0, SHORT_ID_CHARS));

/** A folder that is being listed, entry by entry. */
type OpenFolder = {
  read(): Promise<{ name: string; isDirectory(): boolean } | null>;
  close(): Promise<void>;
};

/**
 * The folders in a folder by name; cut: it has more entries than are looked at.
 * "missing" is not "unreadable": what is not there has no groups that are left out.
 */
async function foldersIn(
  path: string,
  openFolder: (path: string) => Promise<OpenFolder>,
): Promise<{ names: string[]; cut: boolean } | "missing" | "unreadable"> {
  try {
    const folder = await openFolder(path);
    try {
      const names: string[] = [];
      for (let seen = 0; ; seen++) {
        const entry = await folder.read();
        if (!entry || seen === MAX_ENTRIES) return { names: names.sort(), cut: entry !== null };
        if (entry.isDirectory()) names.push(entry.name);
      }
    } finally {
      await folder.close().catch(() => {});
    }
  } catch (err) {
    const { code } = err as { code?: unknown };
    return code === "ENOENT" || code === "ENOTDIR" ? "missing" : "unreadable";
  }
}

/**
 * The groups of the tree that are read, none inside another: a group counts what is
 * below it. more: there are others. Null when the top cannot be listed. list: the
 * folders in a folder of the tree, null when it cannot be listed.
 */
async function findGroups(
  list: (path: string) => Promise<string[] | null>,
  accounts: Map<string, string>,
): Promise<{ groups: Found[]; more: boolean } | null> {
  const groups: Found[] = [];
  let more = false;
  // Only one that is read gets its label and its family, whose hash takes time.
  const add = (group: () => Found) => {
    if (groups.length < MAX_GROUPS) groups.push(group());
    else more = true;
  };
  const top = await list(TOP);
  if (!top) return null;
  for (const name of (await list("user.slice")) ?? []) {
    if (more) break;
    const uid = /^user-(\d+)\.slice$/.exec(name)?.[1];
    if (uid === undefined) continue;
    add(() => found("account", join("user.slice", name), name, shown(accounts.get(uid)) ?? uid));
  }
  for (const name of (await list("system.slice")) ?? []) {
    if (more) break;
    if (!/\.(service|scope|slice)$/.test(name)) continue;
    const path = join("system.slice", name);
    const container = CONTAINER_SCOPE.exec(name)?.[1];
    add(() => (container ? containerAt(path, container) : found("service", path, name)));
  }
  if (top.includes("init.scope")) add(() => found("service", "init.scope", "init.scope", "init"));
  for (const name of top) {
    if (more) break;
    if (["user.slice", "system.slice", "init.scope"].includes(name) || NO_GROUP.test(name)) continue;
    if (name !== "docker") {
      add(() => found("other", name, name));
      continue;
    }
    for (const id of (await list(name)) ?? []) {
      if (more) break;
      if (CONTAINER_ID.test(id)) add(() => containerAt(join(name, id), id));
    }
  }
  return { groups, more };
}

/** Two containers may share the characters that are shown: the later one gets a number. */
function withOwnIds(groups: Found[]): Found[] {
  const seen = new Map<string, number>();
  return groups.map((group) => {
    const place = (seen.get(group.id) ?? 0) + 1;
    seen.set(group.id, place);
    return place === 1 ? group : { ...group, id: `${group.id}#${place}` };
  });
}

/** A count of processor time and when it was read. */
type Count = { usec: bigint; atMs: number };
/** What was in a folder and when it was listed. */
type Listing = { names: Set<string>; atMs: number };

function wholeNumber(text: string | null): number | null {
  const digits = /^(\d+)\n$/.exec(text ?? "")?.[1];
  return digits === undefined ? null : Number(digits);
}

/**
 * Reads who uses the processors and the memory. Null where there is no tree of
 * version 2, and when a read took too long; one that has not come back is not
 * started again. Rates are kept between the reads, so every start needs a new one.
 */
export function createGroupReader({
  root = "/sys/fs/cgroup",
  passwdPath = "/etc/passwd",
  clock = () => performance.now(),
  processors = () => cpus().length,
  everyMs,
  readFile = readStart,
  openFolder = opendir,
  setTimer = (fn, ms) => {
    const timer = setTimeout(fn, ms);
    timer.unref();
    return timer;
  },
  clearTimer = (timer) => clearTimeout(timer as ReturnType<typeof setTimeout>),
  ledger,
}: {
  root?: string;
  passwdPath?: string;
  /** For the time between two reads: a clock that nobody sets. */
  clock?: () => number;
  /** How many processors the server has. */
  processors?: () => number;
  /** How far apart the reads are meant to be. */
  everyMs: number;
  /** The start of a file, or null when it cannot be read, and failed says why. */
  readFile?: typeof readStart;
  openFolder?: (path: string) => Promise<OpenFolder>;
  setTimer?: (fn: () => void, ms: number) => unknown;
  clearTimer?: (timer: unknown) => void;
  /** Where every read is counted. */
  ledger?: HostReadsLedger;
}): GroupReader {
  /** The accounts' names of the last account file that could be read. */
  let accounts = new Map<string, string>();
  /** The count of every group that the last read could read, by its folder. */
  let counts = new Map<string, Count>();
  /**
   * The folders that the last read listed whole: a group that is not in its own was
   * made since. None when that read left groups out.
   */
  let listings = new Map<string, Listing>();
  let reading = false;

  async function countAt(path: string): Promise<Count | null> {
    const text = await readFile(join(root, path, "cpu.stat"), MAX_STAT_BYTES);
    const usec = /^usage_usec (\d+)\n/m.exec(text ?? "")?.[1];
    return usec === undefined ? null : { usec: BigInt(usec), atMs: clock() };
  }

  /** How many processors were in use between two counts, or null: not one after the other, or too far apart. */
  function busyBetween(before: Count, now: Count): number | null {
    const passedMs = now.atMs - before.atMs;
    if (now.usec < before.usec || !(passedMs > 0 && passedMs <= MAX_GAP_INTERVALS * everyMs)) return null;
    return Number(now.usec - before.usec) / 1_000 / passedMs;
  }

  /** From where a group's count grew: one that was made since the read before began at zero. */
  function countBefore(path: string, now: Count): Count | null {
    const before = counts.get(path);
    if (before && now.usec >= before.usec) return before;
    const listing = listings.get(dirname(path));
    // A lower count under the same name is that of a new group.
    const atMs = before?.atMs ?? (listing?.names.has(basename(path)) ? undefined : listing?.atMs);
    return atMs === undefined ? null : { usec: 0n, atMs };
  }

  /** The same of a group. atMost: the server's processors. */
  function busyOfGroup(path: string, now: Count, atMost: number): number | null {
    const before = countBefore(path, now);
    const busy = before && busyBetween(before, now);
    // More than there is: then the group was not new, or the count before was another one's.
    return busy !== null && busy <= atMost ? busy : null;
  }

  /** late: it was given up. noTree: the system has no control groups of version 2. */
  type Turn = { late: boolean; noTree: boolean };

  async function readTree(atMs: number, turn: Turn): Promise<GroupReading | null> {
    // One that is there and may not be read says nothing about the tree: that is a failure.
    const controllers = await readFile(join(root, "cgroup.controllers"), MAX_STAT_BYTES, (why) => {
      turn.noTree = why === "gone";
    });
    if (controllers === null) return null;
    const available = processors();
    accounts = (await accountNames(passwdPath, readFile)) ?? accounts;
    const listed = new Map<string, Listing>();
    /** Has a listing been cut? */
    let cut = false;
    /** Could a folder that is there not be listed? */
    let unlisted = false;
    const list = async (path: string): Promise<string[] | null> => {
      // The one who asked has gone: what is left of the tree is not needed.
      if (turn.late) return null;
      const beforeMs = clock();
      const folder = await foldersIn(join(root, path), openFolder);
      if (folder === "missing" && path !== TOP) return [];
      if (typeof folder === "string") {
        unlisted = true;
        return null;
      }
      if (folder.cut) cut = true;
      else listed.set(path, { names: new Set(folder.names), atMs: beforeMs });
      return folder.names;
    };
    const tree = await findGroups(list, accounts);
    if (!tree || turn.late) return null;
    const all = withOwnIds(tree.groups);
    const next = new Map<string, Count>();
    /**
     * Null when it cannot be read. The count of before does not stay: the next
     * figure would be of a longer time than those it is added to.
     */
    const nextCount = async (path: string): Promise<Count | null> => {
      const now = await countAt(path);
      if (now) next.set(path, now);
      return now;
    };
    const groups: HostGroup[] = [];
    const unread: string[] = [];
    const wholeBefore = counts.get(TOP);
    const whole = await nextCount(TOP);
    for (let at = 0; at < all.length; at += GROUPS_AT_ONCE) {
      if (turn.late) return null;
      const some = all.slice(at, at + GROUPS_AT_ONCE);
      const read = await Promise.all(
        some.map(async ({ path, ...group }): Promise<HostGroup | null> => {
          const numberIn = async (name: string) =>
            wholeNumber(await readFile(join(root, path, name), MAX_NUMBER_BYTES));
          const [count, memoryBytes, tasks] = await Promise.all([
            nextCount(path),
            numberIn("memory.current"),
            numberIn("pids.current"),
          ]);
          return count && { ...group, processorsBusy: busyOfGroup(path, count, available), memoryBytes, tasks };
        }),
      );
      read.forEach((group, place) => {
        if (group) groups.push(group);
        else unread.push(some[place]!.family);
      });
    }
    if (turn.late) return null;
    counts = next;
    listings = tree.more ? new Map() : listed;
    const known = sumOf(groups, (group) => group.processorsBusy);
    const total = whole && wholeBefore ? busyBetween(wholeBefore, whole) : null;
    // What is missing in the groups' figures would show as the rest.
    const complete = !cut && !unlisted && unread.length === 0;
    return {
      atMs,
      processors: available,
      groups,
      restProcessorsBusy: !complete || total === null || known === null ? null : Math.max(0, total - known),
      truncated: tree.more || cut,
      unread: unlisted ? null : unread,
    };
  }

  function outcomeOf(read: GroupReading | null, { noTree }: Turn): HostReadOutcome {
    if (!read) return noTree ? "missing" : "failed";
    return read.truncated || read.unread === null || read.unread.length > 0 ? "part" : "whole";
  }

  return (atMs) => {
    if (reading) return Promise.resolve(null);
    reading = true;
    const turn: Turn = { late: false, noTree: false };
    const counted = ledger?.begin("groups");
    return new Promise((resolve) => {
      const timer = setTimer(() => {
        turn.late = true;
        counted?.gaveUp();
        resolve(null);
      }, READ_WAIT_MS);
      void readTree(atMs, turn)
        .catch(() => null)
        .then((read) => {
          reading = false;
          clearTimer(timer);
          counted?.end(outcomeOf(read, turn));
          resolve(read);
        });
    });
  };
}

// --------------------------------------------------- the summary's and the history's part

/** One figure that is missing makes a sum unknown, not smaller. */
function sumOf(groups: HostGroup[], pick: (group: HostGroup) => number | null): number | null {
  let sum: number | null = 0;
  for (const group of groups) {
    const value = pick(group);
    sum = sum === null || value === null ? null : sum + value;
  }
  return sum;
}

const busyOf = (group: HostGroup) => group.processorsBusy;
const memoryOf = (group: HostGroup) => group.memoryBytes;

type Use = { processorsBusy: number | null; memoryBytes: number | null };
/** The busiest first, then those with the most memory; what is not known comes last. */
const byUse = (a: Use, b: Use) =>
  (b.processorsBusy ?? -1) - (a.processorsBusy ?? -1) || (b.memoryBytes ?? -1) - (a.memoryBytes ?? -1);
const usesAtLeast = (use: Use, processorsBusy: number, memoryBytes: number) =>
  (use.processorsBusy ?? 0) >= processorsBusy || (use.memoryBytes ?? 0) >= memoryBytes;

/** The busiest have so many rows, and of the others those that hold the most memory. */
const MAX_BUSIEST = 14;
const MAX_LARGEST = 6;

/**
 * The groups worth a line of their own, and all others added up. The sums are not
 * known when a listed group or a folder could not be read: it could be one of them.
 */
export function toldGroups({ groups, unread, ...reading }: GroupReading): Omit<HostGroups, "recorded"> {
  const worth = groups.filter((group) => usesAtLeast(group, 0.01, 64 * MIB)).sort(byUse);
  const largest = worth
    .slice(MAX_BUSIEST)
    .sort((a, b) => (b.memoryBytes ?? -1) - (a.memoryBytes ?? -1))
    .slice(0, MAX_LARGEST);
  const list = worth.filter((group, place) => place < MAX_BUSIEST || largest.includes(group));
  const others = groups.filter((group) => !list.includes(group));
  const allRead = unread?.length === 0;
  const more =
    others.length === 0
      ? null
      : {
          count: others.length,
          processorsBusy: allRead ? sumOf(others, busyOf) : null,
          memoryBytes: allRead ? sumOf(others, memoryOf) : null,
        };
  return { ...reading, list, more };
}

export const GROUP_SERIES_PREFIX = "group.";
const MAX_FAMILIES_A_READ = 16;
/** Every family has two series, and with all of them at most so many. */
const FAMILY_SERIES = 2;
const MAX_GROUP_SERIES = 64;
/** So many places of the store a new family leaves to the series that are not of groups. */
const FREE_FOR_OTHERS = 64;

/** The families of these series, each once, in the order they are given. */
export function familiesOf(keys: string[]): string[] {
  const names = keys.map((key) => key.slice(GROUP_SERIES_PREFIX.length, key.lastIndexOf(".")));
  return [...new Set(names)];
}

/**
 * Decides which families a read writes into the history: one begins when it uses
 * something worth a line, and goes on until it uses clearly less. stored: the keys
 * of the groups the history has already, whose number has a limit; others: how many
 * series it has beside them; unread: see GroupReading. A family that may be missing a
 * group is not written this time, and goes on at the next read as if it had been.
 */
export function createFamilyRecord(): (
  groups: HostGroup[],
  stored: string[],
  others: number,
  unread?: GroupReading["unread"],
) => Record<string, number | null> {
  let written = new Set<string>();

  return (groups, stored, others, unread = []) => {
    if (unread === null) return {};
    const leftOut = new Set(unread);
    const members = new Map<string, HostGroup[]>();
    for (const group of groups) {
      if (leftOut.has(group.family)) continue;
      members.set(group.family, [...(members.get(group.family) ?? []), group]);
    }
    const wanted = [...members]
      .map(([family, own]) => ({
        family,
        processorsBusy: sumOf(own, busyOf),
        memoryBytes: sumOf(own, memoryOf),
        // What its known members use is the least the family uses.
        least: {
          processorsBusy: sumOf(own, (group) => group.processorsBusy ?? 0),
          memoryBytes: sumOf(own, (group) => group.memoryBytes ?? 0),
        },
      }))
      .filter(({ family, processorsBusy, least }) =>
        written.has(family)
          ? processorsBusy === null || usesAtLeast(least, 0.01, 256 * MIB)
          : usesAtLeast(least, 0.05, 512 * MIB),
      )
      .sort((a, b) => byUse(a.least, b.least));

    const known = new Set(familiesOf(stored));
    const keys = new Set(stored);
    // One with only one of its series has the place of both.
    const mayBegin = () => {
      const places = (known.size + 1) * FAMILY_SERIES;
      return places <= MAX_GROUP_SERIES && others + places <= MAX_SERIES - FREE_FOR_OTHERS;
    };
    // One that is left out this time keeps its place among those of a read.
    written = written.intersection(leftOut);
    const values: Record<string, number | null> = {};
    for (const { family, processorsBusy, memoryBytes } of wanted) {
      if (written.size === MAX_FAMILIES_A_READ) break;
      if (!known.has(family) && !mayBegin()) continue;
      const own = { cpu: `${GROUP_SERIES_PREFIX}${family}.cpu`, mem: `${GROUP_SERIES_PREFIX}${family}.mem` };
      const all = new Set([...keys, own.cpu, own.mem]);
      // The others may have taken the place of its second series: never one alone.
      if (all.size > keys.size && others + all.size > MAX_SERIES) continue;
      keys.add(own.cpu).add(own.mem);
      known.add(family);
      written.add(family);
      values[own.cpu] = processorsBusy;
      values[own.mem] = memoryBytes;
    }
    return values;
  };
}
