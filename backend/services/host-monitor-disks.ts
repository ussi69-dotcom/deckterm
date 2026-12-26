// How full the server's filesystems are, and what goes to its disks and over its
// network (design: docs/plans/2026-12-23-host-monitor-disks-design.md).
//
// Everything comes from what the operating system lets any account read: the
// mount table, statfs and the kernel's own counters. A filesystem is told by its
// mount point; the names of devices and adapters never leave this file, only the
// rates of their sums do.
//
// Nothing here throws. What cannot be told is null or left out, never 0.

import { createHash } from "node:crypto";
import { closeSync, existsSync, openSync, readSync } from "node:fs";
import { statfs as statfsOfSystem } from "node:fs/promises";
import { join } from "node:path";
import { readStart } from "./host-monitor-holders";
import type { HostReadsLedger } from "./host-monitor-reads";
import type { HostFlows, HostVolume, HostVolumes } from "./host-monitor-types";

/** More than any of these files has; one that reaches it was cut and says nothing. */
const MAX_FILE_BYTES = 1024 * 1024;
const READ_PART_BYTES = 64 * 1024;

// ---------------------------------------------------------------- filesystems

const MAX_VOLUMES = 12;
/** A statfs of a disk that does not answer can take for ever. */
export const STATFS_WAIT_MS = 2_000;
const MAX_ID_CHARS = 32;
/** Images of a disc: always full, and nobody can write there. */
const IMAGE_TYPES = ["squashfs", "iso9660", "udf"];

/** What is needed of a statfs: sizes in blocks of bsize bytes. */
export type StatFs = (
  mount: string,
) => Promise<{ bsize: number; blocks: number; bfree: number; bavail: number }>;

/** Small parts that only start the server. */
const isBootPart = (mount: string) =>
  mount === "/boot" || mount.startsWith("/boot/") || mount === "/efi";

/**
 * The folders above a mount point, without "/": what was mounted while the system
 * started can stand before the root in the table, and is not below another one.
 */
function parentsOf(mount: string): string[] {
  const parents: string[] = [];
  for (let at = mount.lastIndexOf("/"); at > 0; at = mount.lastIndexOf("/", at - 1)) {
    parents.push(mount.slice(0, at));
  }
  return parents;
}

/**
 * The filesystems that are shown, from the text of a mount table, by mount point.
 * The device is for the reader alone.
 */
export function volumeMounts(table: string): Array<{ device: string; mount: string }> {
  const lines = table.split("\n").flatMap((line) => {
    const [device, mount, type] = line.split(" ");
    if (!device || !mount || !type) return [];
    // A blank, a tab, a line end and a backslash are written as octal numbers.
    const decoded = mount.replace(/\\([0-7]{3})/g, (_, octal) =>
      String.fromCharCode(parseInt(octal, 8)),
    );
    return [{ device, mount: decoded, type }];
  });
  // Of two mounts on one place only the later one can be reached, and nothing
  // below a folder that was mounted over later.
  const later = new Set<string>();
  const reached = lines.reverse().filter(({ mount }) => {
    const covered = later.has(mount) || parentsOf(mount).some((folder) => later.has(folder));
    later.add(mount);
    return !covered;
  });
  const byDevice = new Map<string, string>();
  for (const { device, mount, type } of reached.reverse()) {
    if (!device.startsWith("/dev/") || device.startsWith("/dev/loop")) continue;
    if (IMAGE_TYPES.includes(type) || isBootPart(mount)) continue;
    // Two mounts of one device are one room.
    const known = byDevice.get(device);
    if (known === undefined || mount.length < known.length) byDevice.set(device, mount);
  }
  return [...byDevice]
    .map(([device, mount]) => ({ device, mount }))
    .sort((a, b) => (a.mount < b.mount ? -1 : 1))
    .slice(0, MAX_VOLUMES);
}

/**
 * The name of a volume in the history. It depends on the mount point alone, so
 * it is the same after a restart, whatever else is mounted then: a mount point
 * that is more than plain letters, digits and slashes, or too long, carries a
 * part of its hash. "root" is the name of "/", so "/root" needs it too. The hash
 * stands behind an underscore, which no plain name has.
 */
export function volumeId(mount: string): string {
  if (mount === "/") return "root";
  const plain = mount.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "");
  const cut = plain.slice(0, MAX_ID_CHARS).replace(/-$/, "");
  if (cut === plain && plain !== "root" && /^(\/[a-z0-9]+)+$/.test(mount)) return plain;
  const hash = createHash("sha256").update(mount).digest("hex").slice(0, 6);
  return `${cut}_${hash}`;
}

/** One volume as "df" counts it, or null when the figures say nothing. */
function volumeOf(mount: string, room: Awaited<ReturnType<StatFs>>): HostVolume | null {
  const { bsize, blocks, bfree, bavail } = room;
  const used = blocks - bfree;
  // What an ordinary account can reach: some file systems keep a part back.
  const reach = used + bavail;
  if (!(blocks > 0 && bsize > 0 && used >= 0 && bavail >= 0 && reach > 0)) return null;
  return {
    id: volumeId(mount),
    mount,
    totalBytes: blocks * bsize,
    usedBytes: used * bsize,
    fillPercent: Math.round((used / reach) * 10_000) / 100,
  };
}

/**
 * Reads how full the filesystems are. Null when the mount table cannot be read
 * as a whole. All are asked side by side; one that fails or does not answer in
 * time is left out, and its device is not asked again, wherever it is mounted
 * then, before the old answer came back. atMs: the caller's time of the read.
 */
export function createVolumeReader({
  procRoot = "/proc",
  statfs = statfsOfSystem,
  setTimer = (fn, ms) => {
    const timer = setTimeout(fn, ms);
    timer.unref();
    return timer;
  },
  clearTimer = (timer) => clearTimeout(timer as ReturnType<typeof setTimeout>),
  ledger,
}: {
  procRoot?: string;
  statfs?: StatFs;
  setTimer?: (fn: () => void, ms: number) => unknown;
  clearTimer?: (timer: unknown) => void;
  /** Where every read is counted: the table and all that is asked after it are one. */
  ledger?: HostReadsLedger;
} = {}): (atMs: number) => Promise<HostVolumes | null> {
  /** The devices whose statfs has not come back yet. */
  const unanswered = new Set<string>();

  type Mounted = { device: string; mount: string };
  async function ask({ device, mount }: Mounted): Promise<HostVolume | null> {
    try {
      return volumeOf(mount, await statfs(mount));
    } catch {
      return null;
    } finally {
      unanswered.delete(device);
    }
  }

  /** late: where an answer goes that was given up and may still come. */
  function askInTime(mounted: Mounted, late: Array<Promise<unknown>>): Promise<HostVolume | null> {
    // The read that asked it waits for its answer; this one has nothing to wait for.
    if (unanswered.has(mounted.device)) return Promise.resolve(null);
    unanswered.add(mounted.device);
    return new Promise((resolve) => {
      const asked = ask(mounted);
      const timer = setTimer(() => {
        late.push(asked);
        resolve(null);
      }, STATFS_WAIT_MS);
      void asked.then((volume) => {
        clearTimer(timer);
        resolve(volume);
      });
    });
  }

  return async (atMs) => {
    const read = ledger?.begin("volumes");
    const table = await readStart(join(procRoot, "self", "mounts"), MAX_FILE_BYTES);
    if (table === null || Buffer.byteLength(table) >= MAX_FILE_BYTES) {
      read?.end("failed");
      return null;
    }
    // Two hashes can begin alike: never two volumes under one name.
    const ids = new Set<string>();
    const named = volumeMounts(table).filter(({ mount }) => {
      const id = volumeId(mount);
      return !ids.has(id) && ids.add(id);
    });
    const late: Array<Promise<unknown>> = [];
    const volumes = await Promise.all(named.map((mounted) => askInTime(mounted, late)));
    const list = volumes.filter((volume) => volume !== null);
    const outcome = list.length === named.length ? "whole" : list.length > 0 ? "part" : "failed";
    if (late.length === 0) read?.end(outcome);
    else {
      // Counted now, but open for as long as a filesystem hangs: the system still works on it.
      read?.gaveUp(outcome);
      void Promise.all(late).then(() => read?.end(outcome));
    }
    return { atMs, list };
  };
}

// ---------------------------------------------------------------------- flows

/** The kernel counts in sectors of this size, whatever the disk's own is. */
const SECTOR_BYTES = 512n;
const LOOK_UP_EVERY_MS = 60_000;
/** Over a longer time a mean says nothing of any moment in it. */
const MAX_GAP_INTERVALS = 10;

/**
 * One line of counters: what came in and what went out, in bytes since some
 * start. They have 64 bits, more than a number can tell apart. Null: not a number.
 */
type Counters = { name: string; in: bigint | null; out: bigint | null };

const counterOf = (word: string | undefined) => (word && /^\d+$/.test(word) ? BigInt(word) : null);

const wordsOf = (line: string) => line.trim().split(/\s+/);

function diskCounters(text: string): Counters[] {
  return text.split("\n").flatMap((line) => {
    // major, minor, name; reads, merged, sectors, ms; writes, merged, sectors, ...
    const words = wordsOf(line);
    if (words.length < 3) return [];
    const bytesOf = (word: string | undefined) => {
      const sectors = counterOf(word);
      return sectors === null ? null : sectors * SECTOR_BYTES;
    };
    return [{ name: words[2]!, in: bytesOf(words[5]), out: bytesOf(words[9]) }];
  });
}

function adapterCounters(text: string): Counters[] {
  return text.split("\n").flatMap((line) => {
    const colon = line.indexOf(":");
    if (colon === -1) return [];
    // Eight columns of what was received, then as many of what was sent.
    const words = wordsOf(line.slice(colon + 1));
    return [{ name: line.slice(0, colon).trim(), in: counterOf(words[0]), out: counterOf(words[8]) }];
  });
}

/**
 * A whole small file of counters in /proc, whose size says 0, or null: not to be
 * read, or cut. Each of its lines has an end; without one a number may be cut.
 */
function readWhole(path: string): string | null {
  try {
    const file = openSync(path, "r");
    try {
      const parts: Buffer[] = [];
      for (let size = 0; size < MAX_FILE_BYTES; ) {
        const part = Buffer.alloc(Math.min(READ_PART_BYTES, MAX_FILE_BYTES - size + 1));
        const count = readSync(file, part, 0, part.length, null);
        if (count === 0) {
          const text = Buffer.concat(parts).toString("utf8");
          return text.endsWith("\n") ? text : null;
        }
        size += count;
        parts.push(part.subarray(0, count));
      }
      return null;
    } finally {
      closeSync(file);
    }
  } catch {
    return null;
  }
}

type Rates = { in: number | null; out: number | null };
/** came: the file was read, and every count in it that is wanted. */
type RateRead = { rates: Rates; came: boolean };
const NO_RATES: Rates = { in: null, out: null };

/**
 * Rates of the sum over one kind of hardware. Only what has a device of its own
 * counts: partitions, volumes made of other disks, bridges and the like would
 * count the same bytes again.
 *   folder: where the system has one folder per name, with "device" in it for hardware.
 */
function createRateReader({
  file,
  countersOf,
  folder,
  clock,
  maxGapMs,
}: {
  file: string;
  countersOf: (text: string) => Counters[];
  folder: string;
  clock: () => number;
  maxGapMs: number;
}): () => RateRead {
  let hardware = new Set<string>();
  /** The names at the last look-up, and when that was. */
  let looked: { names: Set<string>; atMs: number } | null = null;
  let before: { counters: Map<string, { in: bigint; out: bigint }>; atMs: number } | null = null;

  /** At most once a minute, but at once for a name that was not there the last time. */
  function lookUp(names: string[], atMs: number): void {
    const age = looked === null ? Infinity : atMs - looked.atMs;
    if (age >= 0 && age < LOOK_UP_EVERY_MS && names.every((name) => looked!.names.has(name))) return;
    looked = { names: new Set(names), atMs };
    // A slash in a name is an exclamation mark there.
    hardware = new Set(
      names.filter((name) => existsSync(join(folder, name.replaceAll("/", "!"), "device"))),
    );
  }

  return () => {
    const text = readWhole(file);
    const atMs = clock();
    // The read before stays: the next rate is then a mean over the longer time.
    if (text === null) return { rates: NO_RATES, came: false };
    const all = countersOf(text);
    lookUp(all.map(({ name }) => name), atMs);
    const counters = new Map<string, { in: bigint; out: bigint }>();
    for (const each of all) {
      if (!hardware.has(each.name)) continue;
      if (each.in === null || each.out === null) return { rates: NO_RATES, came: false };
      counters.set(each.name, { in: each.in, out: each.out });
    }
    const last = before;
    before = { counters, atMs };
    /** Two reads that cannot be compared say no rate, and both came. */
    const none = { rates: NO_RATES, came: true };
    if (counters.size === 0 || last === null || last.counters.size !== counters.size) return none;
    const passedMs = atMs - last.atMs;
    if (!(passedMs > 0 && passedMs <= maxGapMs)) return none;
    const growth = { in: 0, out: 0 };
    for (const [name, now] of counters) {
      const then = last.counters.get(name);
      // Another one than before, or one that began again: a sum could hide both.
      if (!then || now.in < then.in || now.out < then.out) return none;
      growth.in += Number(now.in - then.in);
      growth.out += Number(now.out - then.out);
    }
    const perS = (bytes: number) => (bytes / passedMs) * 1_000;
    return { rates: { in: perS(growth.in), out: perS(growth.out) }, came: true };
  };
}

/** Reads what went to all disks and over all adapters together since the read before. */
export function createFlowReader({
  procRoot = "/proc",
  sysRoot = "/sys",
  clock = () => performance.now(),
  intervalMs,
  ledger,
}: {
  procRoot?: string;
  sysRoot?: string;
  /** For the time between two reads: a clock that nobody sets. */
  clock?: () => number;
  /** How far apart the reads are meant to be. */
  intervalMs: number;
  /** Where every read is counted: both files are one. */
  ledger?: HostReadsLedger;
}): () => HostFlows {
  const maxGapMs = MAX_GAP_INTERVALS * intervalMs;
  const disks = createRateReader({
    file: join(procRoot, "diskstats"),
    countersOf: diskCounters,
    folder: join(sysRoot, "block"),
    clock,
    maxGapMs,
  });
  const adapters = createRateReader({
    file: join(procRoot, "net", "dev"),
    countersOf: adapterCounters,
    folder: join(sysRoot, "class", "net"),
    clock,
    maxGapMs,
  });
  return () => {
    const read = ledger?.begin("flows");
    try {
      const disk = disks();
      const net = adapters();
      read?.end(disk.came && net.came ? "whole" : disk.came || net.came ? "part" : "failed");
      return {
        diskReadBytesPerS: disk.rates.in,
        diskWrittenBytesPerS: disk.rates.out,
        netReceivedBytesPerS: net.rates.in,
        netSentBytesPerS: net.rates.out,
      };
    } catch (err) {
      read?.end("failed");
      throw err;
    }
  };
}
