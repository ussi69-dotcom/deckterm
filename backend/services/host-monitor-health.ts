// What the system itself reports about the machine: temperatures, software arrays,
// memory errors and how much work waits (design:
// docs/plans/2026-12-23-host-monitor-health-design.md).
//
// Everything comes from small files of the kernel that any account may read. Nothing
// is written, no program is started and no rights are needed. Of a sensor chip only
// its temperature is read, never a power, a fan or a voltage.
//
// Nothing here throws. A figure that cannot be told is null, never 0.

import { readdir, readlink } from "node:fs/promises";
import { basename, join } from "node:path";
import { readStart } from "./host-monitor-holders";
import type { HostArray, HostHealth, HostTemperature } from "./host-monitor-types";

/** How often the server's health is read, or with every sample when those are rarer. */
export const HEALTH_EVERY_MS = 30_000;

export type HealthReader = { read(): Promise<HostHealth> };

/** A file of a device that does not answer can take for ever. */
const ANSWER_WAIT_MS = 2_000;
/** Over a longer time a mean says nothing of any moment in it. */
const MAX_GAP_INTERVALS = 10;
/** None of these files has more than a few lines. */
const MAX_FILE_BYTES = 4 * 1024;
const MAX_TEMPERATURES = 32;
/** Chips that are looked at to find those: most have no temperature or are one of many. */
const MAX_CHIPS = 256;
/** The label that is looked for stands at one of the first inputs. */
const MAX_LABELS = 16;
const MAX_ARRAYS = 16;
const MAX_CONTROLLERS = 64;
const MAX_NAME_CHARS = 40;
/** Outside of this a device says that it has no figure. */
const LOWEST_C = -100;
const HIGHEST_C = 200;
/**
 * A lower limit is not one: devices work at that temperature all the time, and some
 * drivers name a figure of about 20 degrees where they have no limit.
 */
const LOWEST_LIMIT_C = 40;

const HWMON = "sys/class/hwmon";
const BLOCK = "sys/block";
const EDAC = "sys/devices/system/edac/mc";
const PRESSURE = "proc/pressure";

const KINDS = ["cpu", "nvme", "nic", "other"] as const;
type Kind = (typeof KINDS)[number];

/** How the class of a PCI device begins when it is a network card. */
const NIC_CLASS = "0x02";
/** The names under which the drivers of processors and network cards report, those for a device without a class. */
const CPU_CHIPS = ["k10temp", "coretemp"];
const NIC_CHIPS = ["bnxt_en", "mlx5", "mlx4", "ixgbe", "i40e", "ice", "igb", "tg3", "sfc", "cxgb4", "be2net", "atlantic"];
/** Its form says that a device is only the container of a firmware RAID: "external:imsm"; a member has "external:/md127/0". */
const CONTAINER = /^external:[^/]*$/;
/** The one input that stands for the whole chip. */
const MAIN_LABEL = /^(Composite|Tctl|Package id \d+)$/;

function kindOf(chip: string): Kind {
  if (chip === "nvme") return "nvme";
  if (CPU_CHIPS.includes(chip)) return "cpu";
  return NIC_CHIPS.includes(chip) ? "nic" : "other";
}

/** A name as it may be shown: no control characters, not too long. */
const shownName = (name: string) =>
  [...name.replace(/[\p{Cc}\p{Cf}\u2028\u2029]/gu, "")].slice(0, MAX_NAME_CHARS).join("");

/** The shorter one first, so that "md2" comes before "md10"; addresses have one length. */
const byName = (a: string, b: string) => a.length - b.length || (a < b ? -1 : a > b ? 1 : 0);

/** What a file says; null when it is empty or was not read. */
const wordsOf = (text: string | null) => text?.trim() || null;

function countOf(text: string | null): number | null {
  const digits = /^\d+/.exec(wordsOf(text) ?? "")?.[0];
  return digits === undefined ? null : Number(digits);
}

/** The files have thousandths of a degree. */
function degreesOf(text: string | null): number | null {
  const words = wordsOf(text);
  if (words === null || !/^-?\d+$/.test(words)) return null;
  const degrees = Number(words) / 1_000;
  return degrees >= LOWEST_C && degrees <= HIGHEST_C ? degrees : null;
}

/** "250 / 1000" of an action's way; null for "none", "delayed" and the like. */
function progressOf(text: string | null): number | null {
  const [, done, all] = /^(\d+) \/ (\d+)$/.exec(wordsOf(text) ?? "") ?? [];
  return Number(all) > 0 ? Math.min(1, Number(done) / Number(all)) : null;
}

/** A chip that has a temperature. */
type Chip = {
  folder: string;
  kind: Kind;
  name: string;
  /** The device it belongs to, or its folder when it has none. */
  device: string;
  files: string[];
  /** The input that is read: "temp1". */
  input: string;
};
/** One read: was something there that could not be read? */
type Turn = { incomplete: boolean };
type Total = { usec: number; atMs: number };

/**
 * Reads the server's health. Every file and every folder is given up after two seconds,
 * and one that has not answered is not asked again before it did. Between the reads it
 * keeps the totals of the pressure and which device has which id, so every start needs a
 * new one.
 */
export function createHostHealthReader({
  root = "/",
  now = Date.now,
  clock = () => performance.now(),
  everyMs = HEALTH_EVERY_MS,
  readFile = readStart,
  listFolder = readdir,
  readLink = readlink,
  setTimer = (fn, ms) => {
    const timer = setTimeout(fn, ms);
    timer.unref();
    return timer;
  },
  clearTimer = (timer) => clearTimeout(timer as ReturnType<typeof setTimeout>),
}: {
  root?: string;
  now?: () => number;
  /** For the time between two reads: a clock that nobody sets. */
  clock?: () => number;
  /** How far apart the reads are meant to be. */
  everyMs?: number;
  /** The start of a file, or null when it cannot be read. */
  readFile?: (path: string, maxBytes: number) => Promise<string | null>;
  listFolder?: (path: string) => Promise<string[]>;
  readLink?: (path: string) => Promise<string>;
  setTimer?: (fn: () => void, ms: number) => unknown;
  clearTimer?: (timer: unknown) => void;
} = {}): HealthReader {
  /** What was asked and has not come back yet. */
  const unanswered = new Set<string>();
  /** The number of every device that was seen, by what it is, and how many of a sort there are. */
  const numbers = new Map<string, number>();
  const counted = new Map<string, number>();
  /** The devices whose class said that they are network cards: they stay that when it does not come once. */
  const networkCards = new Set<string>();
  /** The totals of the read before, by file and line. */
  let totals = new Map<string, Total>();

  /** Null: it failed, or did not answer in time. */
  function ask<T>(path: string, work: (path: string) => Promise<T | null>): Promise<T | null> {
    if (unanswered.has(path)) return Promise.resolve(null);
    unanswered.add(path);
    return new Promise((resolve) => {
      const timer = setTimer(() => resolve(null), ANSWER_WAIT_MS);
      void (async () => work(join(root, path)))()
        .catch(() => null)
        .then((answer) => {
          unanswered.delete(path);
          clearTimer(timer);
          resolve(answer);
        });
    });
  }

  /** What is in a file that is there. */
  async function textAt(turn: Turn, path: string): Promise<string | null> {
    const text = await ask(path, (whole) => readFile(whole, MAX_FILE_BYTES));
    if (text === null) turn.incomplete = true;
    return text;
  }

  /** What is in a folder; "missing" is not a failure: the system does not have it. */
  async function namesIn(turn: Turn, path: string): Promise<string[] | "missing" | null> {
    const names = await ask<string[] | "missing">(path, async (whole) => {
      try {
        return await listFolder(whole);
      } catch (err) {
        const { code } = err as { code?: unknown };
        return code === "ENOENT" || code === "ENOTDIR" ? "missing" : null;
      }
    });
    if (names === null) turn.incomplete = true;
    return names;
  }

  /** The first ones by name; the answer says when there are more. */
  function firstOf<T>(turn: Turn, all: T[], most: number): T[] {
    if (all.length > most) turn.incomplete = true;
    return all.slice(0, most);
  }

  // ------------------------------------------------------------- temperatures

  /** Null for a chip without a temperature, of which nothing else is read, and for one that cannot be told. */
  async function chipIn(turn: Turn, folder: string): Promise<Chip | null> {
    const at = `${HWMON}/${folder}`;
    const files = await namesIn(turn, at);
    if (files === null || files === "missing") return null;
    const inputs = files
      .flatMap((file) => /^(temp\d+)_input$/.exec(file)?.[1] ?? [])
      .sort(byName);
    if (inputs.length === 0) return null;
    const labelled = inputs.slice(0, MAX_LABELS).filter((input) => files.includes(`${input}_label`));
    const hasDevice = files.includes("device");
    const [name, link, deviceClass, labels] = await Promise.all([
      textAt(turn, `${at}/name`),
      hasDevice ? ask(`${at}/device`, readLink) : folder,
      // Many devices have none, and no figure is missing without it.
      hasDevice ? ask(`${at}/device/class`, (whole) => readFile(whole, MAX_FILE_BYTES)) : null,
      Promise.all(labelled.map((input) => textAt(turn, `${at}/${input}_label`))),
    ]);
    const chip = shownName(wordsOf(name) ?? "");
    if (!chip || !link) {
      turn.incomplete = true;
      return null;
    }
    const device = shownName(basename(link));
    const key = JSON.stringify([chip, device]);
    if (wordsOf(deviceClass)?.startsWith(NIC_CLASS)) networkCards.add(key);
    const main = labels.findIndex((label) => MAIN_LABEL.test(wordsOf(label) ?? ""));
    return {
      folder,
      kind: networkCards.has(key) ? "nic" : kindOf(chip),
      name: chip,
      device,
      files,
      input: labelled[main] ?? inputs[0]!,
    };
  }

  /** A device keeps its id while others come and go, also when its folder is another one. */
  function named({ kind, name, device }: Chip, twin: number): Pick<HostTemperature, "id" | "kind" | "name"> {
    if (kind === "nvme") {
      return { id: `nvme-${device}${twin > 0 ? `-${twin + 1}` : ""}`, kind, name: `NVMe ${device}` };
    }
    const sort = kind === "other" ? `other-${name}` : kind;
    const key = JSON.stringify([sort, name, device, twin]);
    let number = numbers.get(key);
    if (number === undefined) {
      number = counted.get(sort) ?? 0;
      counted.set(sort, number + 1);
      numbers.set(key, number);
    }
    const shown = { cpu: `CPU ${number + 1}`, nic: `Network card ${number + 1}`, other: name }[kind];
    return { id: `${sort}-${number}`, kind, name: shown };
  }

  async function limitOf(turn: Turn, { folder, files, input }: Chip): Promise<number | null> {
    for (const file of [`${input}_crit`, `${input}_max`]) {
      if (!files.includes(file)) continue;
      const text = await textAt(turn, `${HWMON}/${folder}/${file}`);
      // Its maximum is not what it names as critical.
      if (text === null) return null;
      const degrees = degreesOf(text);
      if (degrees !== null && degrees >= LOWEST_LIMIT_C) return degrees;
    }
    return null;
  }

  async function readTemperatures(turn: Turn): Promise<HostTemperature[]> {
    const listed = await namesIn(turn, HWMON);
    if (listed === null || listed === "missing") return [];
    const folders = firstOf(turn, listed.sort(byName), MAX_CHIPS);
    const chips = (await Promise.all(folders.map((folder) => chipIn(turn, folder))))
      .filter((chip) => chip !== null)
      .sort(
        (a, b) =>
          KINDS.indexOf(a.kind) - KINDS.indexOf(b.kind) ||
          (a.kind === "other" ? byName(a.name, b.name) : 0) ||
          byName(a.device, b.device) ||
          byName(a.folder, b.folder),
      );
    const seen = new Map<string, number>();
    const own = chips.map((chip) => {
      const key = JSON.stringify([chip.name, chip.device]);
      const twin = seen.get(key) ?? 0;
      seen.set(key, twin + 1);
      return { chip, told: named(chip, twin) };
    });
    return Promise.all(
      firstOf(turn, own, MAX_TEMPERATURES).map(async ({ chip, told }): Promise<HostTemperature> => {
        const input = `${HWMON}/${chip.folder}/${chip.input}_input`;
        // Some devices refuse it while they are switched off: the sensor is told without a figure, and nothing else is missing.
        const text = await ask(input, (whole) => readFile(whole, MAX_FILE_BYTES));
        const limitTurn = text === null ? { incomplete: false } : turn;
        // A device that hangs is not asked for its limit too.
        const limitC = unanswered.has(input) ? null : await limitOf(limitTurn, chip);
        return { ...told, celsius: degreesOf(text), limitC };
      }),
    );
  }

  // ------------------------------------------------------------------- arrays

  /** Null for what is no array: the container of a firmware RAID, and a device on which nothing is set up. */
  async function arrayAt(turn: Turn, name: string): Promise<HostArray | null> {
    const at = `${BLOCK}/${name}/md`;
    const files = await namesIn(turn, at);
    if (files === "missing") return null;
    // What is not there does not exist for this level or state.
    const textOf = async (file: string) => (files?.includes(file) ? textAt(turn, `${at}/${file}`) : null);
    const [level, devices, missing, stateText, metadata, action, completed] = await Promise.all(
      ["level", "raid_disks", "degraded", "array_state", "metadata_version", "sync_action", "sync_completed"].map(textOf),
    );
    const state = wordsOf(stateText!);
    if (state === "clear" || CONTAINER.test(wordsOf(metadata!) ?? "")) return null;
    // A container is always inactive: it may be one when its form cannot be read.
    const maybeContainer = state === "inactive" && metadata === null && files?.includes("metadata_version");
    const doing = wordsOf(action!);
    return {
      name: shownName(name),
      level: wordsOf(level!),
      devices: countOf(devices!),
      missing: countOf(missing!),
      running: state === null || maybeContainer ? null : state !== "inactive" && state !== "broken",
      action: doing,
      progress: doing === null || doing === "idle" ? null : progressOf(completed!),
    };
  }

  async function readArrays(turn: Turn): Promise<HostArray[] | null> {
    const disks = await namesIn(turn, BLOCK);
    if (disks === null || disks === "missing") {
      // Every system has this folder: without it nothing is known of any disk.
      turn.incomplete = true;
      return null;
    }
    const names = disks.filter((name) => name.startsWith("md")).sort(byName);
    const arrays = await Promise.all(firstOf(turn, names, MAX_ARRAYS).map((name) => arrayAt(turn, name)));
    return arrays.filter((array) => array !== null);
  }

  // ------------------------------------------------------------ memory errors

  async function readMemoryErrors(turn: Turn): Promise<HostHealth["memoryErrors"]> {
    const listed = await namesIn(turn, EDAC);
    if (listed === null || listed === "missing") return null;
    const controllers = listed.filter((name) => /^mc\d+$/.test(name));
    if (controllers.length === 0) return null;
    /** One count that is missing makes the sum unknown, not smaller. */
    const sumOf = async (file: string): Promise<number | null> => {
      const read = firstOf(turn, controllers, MAX_CONTROLLERS);
      const counts = await Promise.all(read.map(async (name) => countOf(await textAt(turn, `${EDAC}/${name}/${file}`))));
      if (counts.includes(null)) turn.incomplete = true;
      if (counts.includes(null) || read.length < controllers.length) return null;
      return counts.reduce<number>((sum, count) => sum + count!, 0);
    };
    const [corrected, uncorrected] = await Promise.all([sumOf("ce_count"), sumOf("ue_count")]);
    return { corrected, uncorrected };
  }

  // ----------------------------------------------------------------- pressure

  async function readPressure(turn: Turn): Promise<HostHealth["pressure"]> {
    // A total that is not read this time is not bridged: the next share is then not known either.
    const before = totals;
    totals = new Map();
    const listed = await namesIn(turn, PRESSURE);
    if (listed === null || listed === "missing") return null;
    const names = ["cpu", "memory", "io"].filter((name) => listed.includes(name));
    const texts = new Map<string, { text: string; atMs: number }>();
    await Promise.all(
      names.map(async (name) => {
        const text = await textAt(turn, `${PRESSURE}/${name}`);
        if (text !== null) texts.set(name, { text, atMs: clock() });
      }),
    );
    if (texts.size === 0) return null;
    const next = totals;
    /** The share of the time since the read before, in percent. */
    const shareOf = (name: string, line: "some" | "full"): number | null => {
      const read = texts.get(name);
      const usec = new RegExp(`^${line} .*\\btotal=(\\d+)$`, "m").exec(read?.text ?? "")?.[1];
      if (!read || usec === undefined) return null;
      const latest: Total = { usec: Number(usec), atMs: read.atMs };
      const then = before.get(`${name} ${line}`);
      next.set(`${name} ${line}`, latest);
      if (!then || latest.usec < then.usec) return null;
      const passedMs = latest.atMs - then.atMs;
      if (!(passedMs > 0 && passedMs <= MAX_GAP_INTERVALS * everyMs)) return null;
      const percent = ((latest.usec - then.usec) / 1_000 / passedMs) * 100;
      // The two clocks are not one: all of the time may come out as a little more.
      return Math.min(100, Math.round(percent * 100) / 100);
    };
    return {
      cpu: { some: shareOf("cpu", "some") },
      memory: { some: shareOf("memory", "some"), full: shareOf("memory", "full") },
      io: { some: shareOf("io", "some"), full: shareOf("io", "full") },
    };
  }

  return {
    async read() {
      const atMs = now();
      const turn: Turn = { incomplete: false };
      const [temperatures, arrays, memoryErrors, pressure] = await Promise.all([
        readTemperatures(turn),
        readArrays(turn),
        readMemoryErrors(turn),
        readPressure(turn),
      ]);
      return { atMs, incomplete: turn.incomplete, temperatures, arrays, memoryErrors, pressure };
    },
  };
}
