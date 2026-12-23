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
import { readdir } from "node:fs/promises";
import { cpus } from "node:os";
import { basename, dirname, join } from "node:path";
import { accountNames, readStart, shown } from "./host-monitor-holders";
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
};
export type GroupReader = (atMs: number) => Promise<GroupReading | null>;

/** The most groups one read looks at. */
export const MAX_GROUPS = 512;
/** So many groups at a time, three small files each. */
const GROUPS_AT_ONCE = 16;
/** After this a read is given up as a whole. */
const READ_WAIT_MS = 2_000;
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

/** A unit's name with a mark for every part that is another one at every start. */
function withoutRuns(name: string, mark: string): string {
  // The hexadecimal ones first: a number inside an id is no number.
  return name.replace(/[0-9a-f]{8,}/gi, mark).replace(/\d{4,}/g, mark);
}

/**
 * What the history calls a group: the same after a restart, and for units that
 * get a number or an id into their name at every start. name: an account's
 * label, a unit's or a folder's name.
 */
export function groupFamily(kind: HostGroup["kind"], name: string): string {
  if (kind === "container") return CONTAINERS;
  if (kind === "account") return `account-${slugOf(name)}`;
  return `unit-${slugOf(withoutRuns(name, "x"))}`;
}

/** A name as it may be shown: no control characters, not too long. */
const shownName = (name: string) =>
  [...name.replace(/[\p{Cc}\p{Cf}\u2028\u2029]/gu, "")].slice(0, MAX_LABEL_CHARS).join("");

/** What the line of a group's family is called. */
function lineLabel({ id, kind, label }: HostGroup): string {
  if (kind === "container") return CONTAINERS_LABEL;
  if (kind === "account") return label;
  // From the folder's name, as the family is: the label may be cut inside a number.
  return shownName(withoutRuns(id.slice(kind.length + 1), "*"));
}

/**
 * Names the lines of the history. A family keeps the name its groups had since the
 * start of the monitor; one that had none has what its key says.
 */
export function createFamilyLabels(): (groups: HostGroup[], families: string[]) => HostGroupLine[] {
  const labels = new Map<string, string>();

  return (groups, families) => {
    // Only those with a line are kept, whose number has a limit.
    const recorded = new Set(families);
    for (const group of groups) if (recorded.has(group.family)) labels.set(group.family, lineLabel(group));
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

/** The folders in a folder by name; null when it cannot be listed, which is not "empty". */
async function foldersIn(path: string): Promise<string[] | null> {
  const entries = await readdir(path, { withFileTypes: true }).catch(() => null);
  return entries && entries.filter((entry) => entry.isDirectory()).map(({ name }) => name).sort();
}

/**
 * The groups of the tree, none inside another: a group counts what is below it.
 * list: the folders in a folder of the tree, none when it cannot be listed.
 */
async function findGroups(
  list: (path: string) => Promise<string[]>,
  accounts: Map<string, string>,
): Promise<Found[]> {
  const [top, users, system] = await Promise.all([TOP, "user.slice", "system.slice"].map(list));
  const groups: Found[] = [];
  for (const name of users!) {
    const uid = /^user-(\d+)\.slice$/.exec(name)?.[1];
    if (uid === undefined) continue;
    groups.push(found("account", join("user.slice", name), name, shown(accounts.get(uid)) ?? uid));
  }
  for (const name of system!) {
    if (!/\.(service|scope|slice)$/.test(name)) continue;
    const path = join("system.slice", name);
    const container = CONTAINER_SCOPE.exec(name)?.[1];
    groups.push(container ? containerAt(path, container) : found("service", path, name));
  }
  if (top!.includes("init.scope")) groups.push(found("service", "init.scope", "init.scope", "init"));
  for (const name of top!) {
    if (["user.slice", "system.slice", "init.scope"].includes(name) || NO_GROUP.test(name)) continue;
    if (name !== "docker") {
      groups.push(found("other", name, name));
      continue;
    }
    const ids = (await list(name)).filter((child) => CONTAINER_ID.test(child));
    groups.push(...ids.map((id) => containerAt(join(name, id), id)));
  }
  return groups;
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
  setTimer = (fn, ms) => {
    const timer = setTimeout(fn, ms);
    timer.unref();
    return timer;
  },
  clearTimer = (timer) => clearTimeout(timer as ReturnType<typeof setTimeout>),
}: {
  root?: string;
  passwdPath?: string;
  /** For the time between two reads: a clock that nobody sets. */
  clock?: () => number;
  /** How many processors the server has. */
  processors?: () => number;
  /** How far apart the reads are meant to be. */
  everyMs: number;
  /** The start of a file, or null when it cannot be read. */
  readFile?: (path: string, maxBytes: number) => Promise<string | null>;
  setTimer?: (fn: () => void, ms: number) => unknown;
  clearTimer?: (timer: unknown) => void;
}): GroupReader {
  /** The newest count of every group that was there at the last read, by its folder. */
  let counts = new Map<string, Count>();
  /**
   * The folders that could be listed at the last read: a group that is not in its
   * own was made since. None when that read did not look at all groups.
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

  /** The same of a group, which may have been made since the read before: then all of its count is new. */
  function busyOfGroup(path: string, now: Count, atMost: number): number | null {
    const before = counts.get(path);
    if (before && now.usec >= before.usec) return busyBetween(before, now);
    const listing = listings.get(dirname(path));
    // A lower count under the same name is that of a new group.
    const atMs = before?.atMs ?? (listing?.names.has(basename(path)) ? undefined : listing?.atMs);
    if (atMs === undefined) return null;
    const busy = busyBetween({ usec: 0n, atMs }, now);
    // More than there is: then the group was not new.
    return busy !== null && busy <= atMost ? busy : null;
  }

  async function readTree(atMs: number, turn: { late: boolean }): Promise<GroupReading | null> {
    if ((await readFile(join(root, "cgroup.controllers"), MAX_STAT_BYTES)) === null) return null;
    const available = processors();
    const listed = new Map<string, Listing>();
    const list = async (path: string): Promise<string[]> => {
      const beforeMs = clock();
      const names = await foldersIn(join(root, path));
      if (names) listed.set(path, { names: new Set(names), atMs: beforeMs });
      return names ?? [];
    };
    const all = withOwnIds(await findGroups(list, await accountNames(passwdPath, readFile)));
    const truncated = all.length > MAX_GROUPS;
    const next = new Map<string, Count>();
    /** Null when it cannot be read; the count of before then stays. */
    const nextCount = async (path: string): Promise<Count | null> => {
      const now = await countAt(path);
      const kept = now ?? counts.get(path);
      if (kept) next.set(path, kept);
      return now;
    };
    const groups: HostGroup[] = [];
    const wholeBefore = counts.get(TOP);
    const whole = await nextCount(TOP);
    for (let at = 0; at < Math.min(all.length, MAX_GROUPS); at += GROUPS_AT_ONCE) {
      // The one who asked has gone: the rest of the tree is not needed.
      if (turn.late) return null;
      const some = all.slice(at, Math.min(at + GROUPS_AT_ONCE, MAX_GROUPS));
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
      groups.push(...read.filter((group) => group !== null));
    }
    if (turn.late) return null;
    counts = next;
    listings = truncated ? new Map() : listed;
    const known = sumOf(groups, (group) => group.processorsBusy);
    const total = whole && wholeBefore ? busyBetween(wholeBefore, whole) : null;
    return {
      atMs,
      processors: available,
      groups,
      restProcessorsBusy: total === null || known === null ? null : Math.max(0, total - known),
      truncated,
    };
  }

  return (atMs) => {
    if (reading) return Promise.resolve(null);
    reading = true;
    const turn = { late: false };
    return new Promise((resolve) => {
      const timer = setTimer(() => {
        turn.late = true;
        resolve(null);
      }, READ_WAIT_MS);
      void readTree(atMs, turn)
        .catch(() => null)
        .then((read) => {
          reading = false;
          clearTimer(timer);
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

/** The groups worth a line of their own, and all others added up. */
export function toldGroups({ groups, ...reading }: GroupReading): Omit<HostGroups, "recorded"> {
  const worth = groups.filter((group) => usesAtLeast(group, 0.01, 64 * MIB)).sort(byUse);
  const largest = worth
    .slice(MAX_BUSIEST)
    .sort((a, b) => (b.memoryBytes ?? -1) - (a.memoryBytes ?? -1))
    .slice(0, MAX_LARGEST);
  const list = worth.filter((group, place) => place < MAX_BUSIEST || largest.includes(group));
  const others = groups.filter((group) => !list.includes(group));
  const more =
    others.length === 0
      ? null
      : {
          count: others.length,
          processorsBusy: sumOf(others, busyOf),
          memoryBytes: sumOf(others, memoryOf),
        };
  return { ...reading, list, more };
}

export const GROUP_SERIES_PREFIX = "group.";
const MAX_FAMILIES_A_READ = 16;
/** Of the store's series; every family has two. */
const MAX_FAMILIES = 64 / 2;

/** The families of these series, each once, in the order they are given. */
export function familiesOf(keys: string[]): string[] {
  const names = keys.map((key) => key.slice(GROUP_SERIES_PREFIX.length, key.lastIndexOf(".")));
  return [...new Set(names)];
}

/**
 * Decides which families a read writes into the history: one begins when it uses
 * something worth a line, and goes on until it uses clearly less. stored: the keys
 * of the groups the history has already, whose number has a limit.
 */
export function createFamilyRecord(): (
  groups: HostGroup[],
  stored: string[],
) => Record<string, number | null> {
  let written = new Set<string>();

  return (groups, stored) => {
    const members = new Map<string, HostGroup[]>();
    for (const group of groups) {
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
    written = new Set();
    const values: Record<string, number | null> = {};
    for (const { family, processorsBusy, memoryBytes } of wanted) {
      if (written.size === MAX_FAMILIES_A_READ) break;
      if (!known.has(family) && known.size >= MAX_FAMILIES) continue;
      known.add(family);
      written.add(family);
      values[`${GROUP_SERIES_PREFIX}${family}.cpu`] = processorsBusy;
      values[`${GROUP_SERIES_PREFIX}${family}.mem`] = memoryBytes;
    }
    return values;
  };
}
