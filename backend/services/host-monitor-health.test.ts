import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { readdir } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { HEALTH_EVERY_MS, createHostHealthReader } from "./host-monitor-health";
import { readStart } from "./host-monitor-holders";
import { createHostReadsLedger } from "./host-monitor-reads";
import type { HostHealth } from "./host-monitor-types";
import { createWatchRules } from "./host-monitor-watch";

// The root here is always a folder of the test's own with made-up chips, arrays and
// counts: no test reads the machine it runs on.

const T0 = 1_800_000_000_000;

let root: string;
beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "host-health-"));
  mkdirSync(join(root, "sys/block/disk0"), { recursive: true });
});
afterEach(() => rmSync(root, { recursive: true, force: true }));

function put(path: string, text: string): void {
  mkdirSync(dirname(join(root, path)), { recursive: true });
  writeFileSync(join(root, path), text);
}
const remove = (path: string) => rmSync(join(root, path), { recursive: true });

/** One chip: its files by name, and the device it belongs to. */
function chip(place: number, name: string, device: string | null, files: Record<string, string | number>): void {
  const folder = `sys/class/hwmon/hwmon${place}`;
  put(`${folder}/name`, `${name}\n`);
  for (const [file, value] of Object.entries(files)) put(`${folder}/${file}`, `${value}\n`);
  if (device !== null) symlinkSync(`../../${device}`, join(root, folder, "device"));
}
function array(name: string, files: Record<string, string | number>): void {
  mkdirSync(join(root, "sys/block", name, "md"), { recursive: true });
  for (const [file, value] of Object.entries(files)) put(`sys/block/${name}/md/${file}`, `${value}\n`);
}
const IN_ORDER = { level: "raid1", raid_disks: 2, degraded: 0, array_state: "active", sync_action: "idle", sync_completed: "none" };
const controller = (place: number, corrected: number | string, uncorrected: number | string) => {
  put(`sys/devices/system/edac/mc/mc${place}/ce_count`, `${corrected}\n`);
  put(`sys/devices/system/edac/mc/mc${place}/ue_count`, `${uncorrected}\n`);
};
/** Totals in microseconds; the averages are never what is told. */
function pressure(name: "cpu" | "memory" | "io", some: number, full: number): void {
  const line = (kind: string, total: number) => `${kind} avg10=77.00 avg60=77.00 avg300=77.00 total=${total}\n`;
  put(`proc/pressure/${name}`, line("some", some) + line("full", full));
}

type Options = NonNullable<Parameters<typeof createHostHealthReader>[0]>;
function reader(over: Partial<Options> = {}) {
  const at = { ms: 0 };
  const timers = new Map<number, () => void>();
  let next = 0;
  const health = createHostHealthReader({
    root,
    now: () => T0 + at.ms,
    clock: () => at.ms,
    setTimer: (fn: () => void) => {
      timers.set(++next, fn);
      return next;
    },
    clearTimer: (timer: unknown) => void timers.delete(timer as number),
    ...over,
  });
  return {
    timers,
    /** Reads once, ms after the read before. */
    after(ms: number): Promise<HostHealth> {
      at.ms += ms;
      return health.read();
    },
    /** Lets everything that waits run into its limit, as often as something new waits. */
    async giveUp<T>(reading: Promise<T>): Promise<T> {
      let done = false;
      void reading.then(() => (done = true));
      while (!done) {
        await new Promise((resolve) => setTimeout(resolve, 20));
        for (const [timer, fn] of [...timers]) {
          timers.delete(timer);
          fn();
        }
      }
      return reading;
    },
  };
}
const read = (over: Partial<Options> = {}) => reader(over).after(0);

describe("temperatures", () => {
  test("processors, NVMe devices, network cards and the others, each kind by its device, whatever their folders", async () => {
    chip(0, "acpitz", null, { temp1_input: 27_800 });
    chip(1, "nvme", "nvme10", { temp1_input: 41_850, temp1_label: "Composite", temp1_max: 80_850, temp1_crit: 84_850 });
    chip(2, "bnxt_en", "0000:61:00.1", { temp1_input: 58_000 });
    chip(3, "k10temp", "0000:80:18.3", { temp1_input: 52_125, temp1_label: "Tctl" });
    chip(4, "nvme", "nvme2", { temp1_input: 39_850, temp1_label: "Composite", temp1_max: 69_850 });
    chip(5, "mlx5", "0000:21:00.0", { temp1_input: 61_000, temp1_crit: 105_000 });
    chip(6, "k10temp", "0000:00:18.3", { temp1_input: 48_500, temp1_label: "Tctl" });
    chip(7, "acpitz", "thermal_zone1", { temp1_input: 30_000 });
    const { temperatures, incomplete, atMs } = await read();
    expect(temperatures).toEqual([
      { id: "cpu-0", kind: "cpu", name: "CPU 1", celsius: 48.5, limitC: null },
      { id: "cpu-1", kind: "cpu", name: "CPU 2", celsius: 52.125, limitC: null },
      { id: "nvme-nvme-nvme2", kind: "nvme", name: "NVMe nvme2", celsius: 39.85, limitC: 69.85 },
      { id: "nvme-nvme-nvme10", kind: "nvme", name: "NVMe nvme10", celsius: 41.85, limitC: 84.85 },
      { id: "nic-mlx5-0000:21:00.0", kind: "nic", name: "Network card 1", celsius: 61, limitC: 105 },
      { id: "nic-bnxt_en-0000:61:00.1", kind: "nic", name: "Network card 2", celsius: 58, limitC: null },
      { id: "other-acpitz-0", kind: "other", name: "acpitz", celsius: 27.8, limitC: null },
      { id: "other-acpitz-thermal_zone1", kind: "other", name: "acpitz", celsius: 30, limitC: null },
    ]);
    expect([incomplete, atMs]).toEqual([false, T0]);
  });

  test("of several inputs the one with the main label, else the first", async () => {
    chip(0, "coretemp", "coretemp.0", {
      temp1_input: 40_000, temp1_label: "Core 0", temp3_input: 47_000, temp3_label: "Package id 0", temp3_crit: 100_000, temp1_crit: 90_000,
    });
    chip(1, "nvme", "nvme0", { temp1_input: 30_000, temp1_label: "Sensor 1", temp2_input: 35_000, temp2_label: "Composite" });
    chip(2, "example", "a", { temp1_input: 21_000, temp1_label: "Inlet", temp2_input: 22_000, temp2_label: "Outlet" });
    chip(3, "example", "b", { temp10_input: 24_000, temp2_input: 23_000 });
    const { temperatures } = await read();
    expect(temperatures.map(({ celsius, limitC }) => [celsius, limitC])).toEqual([[47, 100], [35, null], [21, null], [23, null]]);
  });

  test("a limit that cannot be true is none, and the maximum counts then", async () => {
    chip(0, "nvme", "nvme0", { temp1_input: 30_000, temp1_max: 65_261_850 });
    chip(1, "nvme", "nvme1", { temp1_input: 30_000, temp1_max: 70_000, temp1_crit: 0 });
    chip(2, "nvme", "nvme2", { temp1_input: -273_150, temp1_crit: 80_000 });
    chip(3, "nvme", "nvme3", { temp1_input: "", temp1_crit: "hot" });
    const { temperatures, incomplete } = await read();
    expect(temperatures.map(({ celsius, limitC }) => [celsius, limitC])).toEqual([[30, null], [30, 70], [null, 80], [null, null]]);
    expect(incomplete).toBe(false);
  });

  test("a limit under 40 degrees is none either, whatever the sensor reads", async () => {
    chip(0, "example", "a", { temp1_input: 17_000, temp1_crit: 21_000 });
    chip(1, "example", "b", { temp1_input: 30_000, temp1_crit: 39_999, temp1_max: 40_000 });
    expect((await read()).temperatures.map(({ celsius, limitC }) => [celsius, limitC])).toEqual([[17, null], [30, 40]]);
  });

  test("a network card is known by its device's class, whatever its chip is called; without one by the chip's name", async () => {
    chip(0, "newcard", "0000:21:00.0", { temp1_input: 50_000 });
    chip(1, "bnxt_en", "0000:41:00.0", { temp1_input: 51_000 });
    chip(2, "nvme", "0000:61:00.0", { temp1_input: 40_000 });
    chip(3, "example", "0000:81:00.0", { temp1_input: 30_000 });
    put("sys/class/0000:21:00.0/class", "0x020000\n");
    put("sys/class/0000:61:00.0/class", "0x010802\n");
    put("sys/class/0000:81:00.0/class", "0x120000\n");
    const refused = { on: false };
    const h = reader({
      readFile: async (path, maxBytes) => (refused.on && path.endsWith("/device/class") ? null : readStart(path, maxBytes)),
    });
    const seen = async () => {
      const { temperatures, incomplete } = await h.after(HEALTH_EVERY_MS);
      return [temperatures.map(({ id, kind, celsius }) => [id, kind, celsius]), incomplete];
    };
    const told = [
      [
        ["nvme-nvme-0000:61:00.0", "nvme", 40],
        ["nic-newcard-0000:21:00.0", "nic", 50],
        ["nic-bnxt_en-0000:41:00.0", "nic", 51],
        ["other-example-0000:81:00.0", "other", 30],
      ],
      false,
    ];
    expect(await seen()).toEqual(told);
    // One that was seen to be a network card stays one.
    refused.on = true;
    expect(await seen()).toEqual(told);
  });

  test("a chip without a temperature is no sensor, and no file of it is read; of a sensor only what is needed", async () => {
    chip(0, "power_meter", "a", { power1_average: 700_000_000 });
    chip(1, "example", "b", { temp1_input: 21_000, temp1_alarm: 0, power1_input: 1, fan1_input: 900, in0_input: 12_000 });
    const files: string[] = [];
    const { temperatures } = await read({
      readFile: (path, maxBytes) => {
        files.push(path.slice(root.length + 1));
        return readStart(path, maxBytes);
      },
    });
    expect(temperatures.map(({ name }) => name)).toEqual(["example"]);
    expect(files.sort()).toEqual(
      ["device/class", "name", "temp1_input"].map((file) => `sys/class/hwmon/hwmon1/${file}`),
    );
  });

  test("the id stays with its device when others come and go", async () => {
    chip(3, "bnxt_en", "0000:21:00.0", { temp1_input: 50_000 });
    chip(4, "bnxt_en", "0000:61:00.0", { temp1_input: 60_000 });
    const h = reader();
    const seen = async () => (await h.after(HEALTH_EVERY_MS)).temperatures.map(({ id, name, celsius }) => [id, name, celsius]);
    const [one, two] = ["nic-bnxt_en-0000:21:00.0", "nic-bnxt_en-0000:61:00.0"];
    expect(await seen()).toEqual([[one, "Network card 1", 50], [two, "Network card 2", 60]]);
    remove("sys/class/hwmon/hwmon3");
    expect(await seen()).toEqual([[two, "Network card 2", 60]]);
    // The driver was loaded again: another folder, the same device.
    chip(9, "bnxt_en", "0000:21:00.0", { temp1_input: 51_000 });
    expect(await seen()).toEqual([[one, "Network card 1", 51], [two, "Network card 2", 60]]);
  });

  test("after a start no device has the id that another one had", async () => {
    chip(3, "bnxt_en", "0000:21:00.0", { temp1_input: 50_000 });
    chip(4, "bnxt_en", "0000:61:00.0", { temp1_input: 60_000 });
    chip(5, "example", "b", { temp1_input: 30_000 });
    chip(6, "example", "c", { temp1_input: 31_000 });
    const before = (await read()).temperatures.map(({ id }) => id);
    remove("sys/class/hwmon/hwmon3");
    remove("sys/class/hwmon/hwmon5");
    const { temperatures } = await read();
    expect(temperatures.map(({ id, name }) => [id, name])).toEqual([[before[1]!, "Network card 1"], [before[3]!, "example"]]);
  });

  test("a chip whose class hangs is left out until its kind is known, and from then on told by it", async () => {
    chip(0, "newcard", "0000:21:00.0", { temp1_input: 50_000 });
    chip(1, "nvme", "nvme0", { temp1_input: 40_000 });
    put("sys/class/0000:21:00.0/class", "0x020000\n");
    let release: (() => void) | null = null;
    const hangs = { on: true };
    const h = reader({
      readFile: (path, maxBytes) =>
        hangs.on && path.endsWith("hwmon0/device/class")
          ? new Promise((resolve) => (release = () => resolve(null)))
          : readStart(path, maxBytes),
    });
    const told = ({ temperatures, incomplete }: HostHealth) => [temperatures.map(({ id }) => id), incomplete];
    expect(told(await h.giveUp(h.after(0)))).toEqual([["nvme-nvme-nvme0"], true]);
    expect(told(await h.after(HEALTH_EVERY_MS))).toEqual([["nvme-nvme-nvme0"], true]);
    const comeBack = async () => {
      release!();
      await new Promise((resolve) => setTimeout(resolve, 0));
    };
    hangs.on = false;
    await comeBack();
    const whole = [["nvme-nvme-nvme0", "nic-newcard-0000:21:00.0"], false];
    expect(told(await h.after(HEALTH_EVERY_MS))).toEqual(whole);
    hangs.on = true;
    expect(told(await h.giveUp(h.after(HEALTH_EVERY_MS)))).toEqual(whole);
    await comeBack();
  });

  test("a chip whose class is there and cannot be read is left out until its kind is known; without a class its name decides", async () => {
    chip(0, "newcard", "0000:21:00.0", { temp1_input: 50_000 });
    chip(1, "example", "0000:41:00.0", { temp1_input: 40_000 });
    // A folder in its place: the read fails at once.
    const inItsPlace = () => mkdirSync(join(root, "sys/class/0000:21:00.0/class"), { recursive: true });
    inItsPlace();
    mkdirSync(join(root, "sys/class/0000:41:00.0"));
    const h = reader();
    const seen = async (from = h) => {
      const { temperatures, incomplete } = await from.after(HEALTH_EVERY_MS);
      return [temperatures.map(({ id }) => id), incomplete];
    };
    const without = [["other-example-0000:41:00.0"], true];
    expect(await seen()).toEqual(without);
    expect(await seen()).toEqual(without);
    remove("sys/class/0000:21:00.0/class");
    put("sys/class/0000:21:00.0/class", "0x020000\n");
    const whole = [["nic-newcard-0000:21:00.0", "other-example-0000:41:00.0"], false];
    expect(await seen()).toEqual(whole);
    remove("sys/class/0000:21:00.0/class");
    inItsPlace();
    expect(await seen()).toEqual(whole);
    // Whether there is a class is not known either when its folder cannot be listed.
    const listFolder: Options["listFolder"] = async (path) => {
      if (path.endsWith("hwmon0/device")) throw Object.assign(new Error("refused"), { code: "EIO" });
      return readdir(path);
    };
    expect(await seen(reader({ listFolder }))).toEqual(without);
  });

  test("the number of a device that was not seen for more than a day, or among too many others, is free again", async () => {
    const h = reader();
    const names = async (ms: number) => (await h.after(ms)).temperatures.map(({ name }) => name);
    const only = (place: number, device: string) => {
      rmSync(join(root, "sys/class/hwmon"), { recursive: true, force: true });
      chip(place, "bnxt_en", device, { temp1_input: 50_000 });
    };
    only(0, "a");
    expect(await names(0)).toEqual(["Network card 1"]);
    only(1, "b");
    expect(await names(23 * 3_600_000)).toEqual(["Network card 2"]);
    only(2, "c");
    expect(await names(2 * 3_600_000)).toEqual(["Network card 1"]);
    for (const round of [0, 1]) {
      rmSync(join(root, "sys/class/hwmon"), { recursive: true });
      for (let i = 0; i < 256; i++) chip(i, "bnxt_en", `r${round}-${i}`, { temp1_input: 50_000 });
      await h.after(HEALTH_EVERY_MS);
    }
    only(3, "d");
    expect(await names(HEALTH_EVERY_MS)).toEqual(["Network card 1"]);
  });

  test("two chips of one device have ids of their own, and a number only when they are called the same", async () => {
    chip(0, "nvme", "nvme0", { temp1_input: 30_000 });
    chip(1, "nvme", "nvme0", { temp1_input: 31_000 });
    chip(2, "example", "a", { temp1_input: 32_000 });
    chip(3, "example", "a", { temp1_input: 33_000 });
    const ids = (await read()).temperatures.map(({ id }) => id);
    expect(ids).toEqual(["nvme-nvme-nvme0", "nvme-nvme-nvme0-2", "other-example-a", "other-example-a-2"]);
  });

  test("of two differently named chips of one device each keeps its id when the other goes", async () => {
    for (const [place, [name, device]] of [
      ["mlx5", "0000:21:00.0"],
      ["bnxt_en", "0000:21:00.0"],
      ["example", "a"],
      ["sample", "a"],
    ].entries()) {
      chip(place, name!, device!, { temp1_input: 30_000 + place * 1_000 });
    }
    const h = reader();
    const seen = async () => (await h.after(HEALTH_EVERY_MS)).temperatures.map(({ id, name, celsius }) => [id, name, celsius]);
    const all = [
      ["nic-mlx5-0000:21:00.0", "Network card 1", 30],
      ["nic-bnxt_en-0000:21:00.0", "Network card 2", 31],
      ["other-sample-a", "sample", 33],
      ["other-example-a", "example", 32],
    ];
    expect(await seen()).toEqual(all);
    remove("sys/class/hwmon/hwmon0");
    remove("sys/class/hwmon/hwmon3");
    expect(await seen()).toEqual([all[1]!, all[3]!]);
    // Also after a start, which knows nothing of the one that is gone.
    expect((await read()).temperatures.map(({ id }) => id)).toEqual(["nic-bnxt_en-0000:21:00.0", "other-example-a"]);
  });

  test("a name as it may be shown: no control characters, at most 40 characters", async () => {
    chip(0, "we\u0007b\u202e", "a", { temp1_input: 30_000 });
    chip(1, "w".repeat(90), "b", { temp1_input: 30_000 });
    expect((await read()).temperatures.map(({ name }) => name)).toEqual(["web", "w".repeat(40)]);
  });

  test("none at all is an answer; at most 32 are read, and the answer says that there are more", async () => {
    expect(await read()).toMatchObject({ temperatures: [], incomplete: false });
    for (let i = 0; i < 32; i++) chip(i, "nvme", `nvme${i}`, { temp1_input: 30_000 + i * 1_000 });
    const full = await read();
    expect([full.temperatures.length, full.incomplete]).toEqual([32, false]);
    chip(32, "k10temp", "0000:00:18.3", { temp1_input: 40_000 });
    const cut = await read();
    expect([cut.temperatures.length, cut.incomplete]).toEqual([32, true]);
    expect([cut.temperatures[0]!.id, cut.temperatures.at(-1)!.id]).toEqual(["cpu-0", "nvme-nvme-nvme30"]);
  });
});

describe("software arrays", () => {
  test("none where there are only other disks; not known where the disks cannot be listed", async () => {
    expect(await read()).toMatchObject({ arrays: [], incomplete: false });
    remove("sys/block");
    expect(await read()).toMatchObject({ arrays: null, incomplete: true });
  });

  test("in order, degraded, rebuilding, checked, not running, and one that can miss nothing", async () => {
    array("md0", IN_ORDER);
    array("md1", { ...IN_ORDER, degraded: 1 });
    array("md2", { ...IN_ORDER, level: "raid6", raid_disks: 6, degraded: 1, sync_action: "recover", sync_completed: "250 / 1000" });
    array("md3", { ...IN_ORDER, array_state: "clean", sync_action: "check", sync_completed: "1000 / 1000" });
    array("md4", { level: "", raid_disks: "", array_state: "inactive" });
    array("md5", { level: "raid0", raid_disks: 4, array_state: "clean" });
    array("md6", { ...IN_ORDER, array_state: "broken" });
    array("md10", { ...IN_ORDER, level: "raid5", raid_disks: "5 (4)", array_state: "inactive", sync_action: "reshape", sync_completed: "delayed" });
    // A name that only begins like one.
    mkdirSync(join(root, "sys/block/mdraidless"));
    const { arrays, incomplete } = await read();
    const inOrder = { level: "raid1", devices: 2, missing: 0, running: true, action: "idle", progress: null };
    expect(arrays).toEqual([
      { ...inOrder, name: "md0" },
      { ...inOrder, name: "md1", missing: 1 },
      { ...inOrder, name: "md2", level: "raid6", devices: 6, missing: 1, action: "recover", progress: 0.25 },
      { ...inOrder, name: "md3", action: "check", progress: 1 },
      { name: "md4", level: null, devices: null, missing: null, running: false, action: null, progress: null },
      { name: "md5", level: "raid0", devices: 4, missing: null, running: true, action: null, progress: null },
      { ...inOrder, name: "md6", running: false },
      { ...inOrder, name: "md10", level: "raid5", devices: 5, running: false, action: "reshape" },
    ]);
    expect(incomplete).toBe(false);
  });

  test("the container of a firmware array and a device on which nothing is set up are no arrays", async () => {
    array("md126", { ...IN_ORDER, metadata_version: "external:/md127/0" });
    array("md127", { level: "", raid_disks: 0, array_state: "inactive", metadata_version: "external:imsm" });
    array("md5", { level: "", raid_disks: 0, array_state: "clear", metadata_version: "none" });
    array("md6", { ...IN_ORDER, array_state: "inactive", metadata_version: "1.2" });
    // Read-only for now, and a member all the same.
    array("md125", { ...IN_ORDER, metadata_version: "external:-md127/1" });
    const health = await read();
    expect(health.arrays!.map(({ name, running, missing }) => [name, running, missing])).toEqual([
      ["md6", false, 0],
      ["md125", true, 0],
      ["md126", true, 0],
    ]);
    expect(health.incomplete).toBe(false);
    // Only the real one that does not run needs a look.
    const concerns = createWatchRules({ intervalMs: 5_000, holdersEveryMs: 15_000 }).health(health);
    expect(concerns.map(({ kind, subject }) => [kind, subject])).toEqual([["array-degraded", { array: "md6" }]]);
  });

  test("whether one that is inactive is an array at all is not known when that cannot be read", async () => {
    array("md127", { level: "", raid_disks: 0, array_state: "inactive", metadata_version: "external:imsm" });
    const readFile: Options["readFile"] = async (path, maxBytes) =>
      path.endsWith("/metadata_version") ? null : readStart(path, maxBytes);
    expect(await read({ readFile })).toMatchObject({ arrays: [{ name: "md127", running: null }], incomplete: true });
  });

  test("a state that is empty is not known; at most 16 are read", async () => {
    for (let i = 0; i < 17; i++) array(`md${i}`, { ...IN_ORDER, array_state: "" });
    const { arrays, incomplete } = await read();
    expect([arrays!.length, arrays!.at(-1)!.name, arrays![0]!.running, incomplete]).toEqual([16, "md15", null, true]);
  });
});

describe("memory errors", () => {
  test("null where the system does not count them, with and without its folder", async () => {
    expect(await read()).toMatchObject({ memoryErrors: null, incomplete: false });
    mkdirSync(join(root, "sys/devices/system/edac/mc/power"), { recursive: true });
    expect(await read()).toMatchObject({ memoryErrors: null, incomplete: false });
  });

  test("the sums over all controllers; one that cannot be read makes its sum unknown, not smaller", async () => {
    controller(0, 3, 0);
    controller(1, 4, 1);
    controller(10, 5, 0);
    expect(await read()).toMatchObject({ memoryErrors: { corrected: 12, uncorrected: 1 }, incomplete: false });
    controller(1, "many", 1);
    expect(await read()).toMatchObject({ memoryErrors: { corrected: null, uncorrected: 1 }, incomplete: true });
    remove("sys/devices/system/edac/mc/mc1/ue_count");
    controller(1, 4, 1);
    remove("sys/devices/system/edac/mc/mc1/ue_count");
    expect(await read()).toMatchObject({ memoryErrors: { corrected: 12, uncorrected: null }, incomplete: true });
  });

  test("of more than 64 controllers no sum is known", async () => {
    for (let i = 0; i < 64; i++) controller(i, 1, 0);
    expect((await read()).memoryErrors).toEqual({ corrected: 64, uncorrected: 0 });
    controller(64, 1, 0);
    expect(await read()).toMatchObject({ memoryErrors: { corrected: null, uncorrected: null }, incomplete: true });
  });
});

describe("pressure", () => {
  const UNKNOWN = { cpu: { some: null }, memory: { some: null, full: null }, io: { some: null, full: null } };
  const all = (cpu: number, memory: [number, number], io: [number, number]) => {
    pressure("cpu", cpu, 0);
    pressure("memory", ...memory);
    pressure("io", ...io);
  };

  test("the growth of the totals over the time between two reads; the first read knows none", async () => {
    all(1_000_000, [500, 500], [0, 0]);
    const h = reader();
    expect(await h.after(0)).toMatchObject({ pressure: UNKNOWN, incomplete: false });
    // Of 30 seconds: 15 s, 3 s, 1.5 s, 30 s and none.
    all(16_000_000, [3_000_500, 1_500_500], [30_000_000, 0]);
    expect((await h.after(30_000)).pressure).toEqual({ cpu: { some: 50 }, memory: { some: 10, full: 5 }, io: { some: 100, full: 0 } });
    // Never more than all of the time.
    all(16_000_000, [3_000_500, 1_500_500], [61_000_000, 0]);
    expect((await h.after(30_000)).pressure).toMatchObject({ cpu: { some: 0 }, io: { some: 100 } });
  });

  test("a total that went back is not known once, and only that one", async () => {
    all(9_000_000, [0, 0], [0, 0]);
    const h = reader();
    await h.after(0);
    all(1_000_000, [3_000_000, 0], [0, 0]);
    expect((await h.after(30_000)).pressure).toMatchObject({ cpu: { some: null }, memory: { some: 10 } });
    all(4_000_000, [3_000_000, 0], [0, 0]);
    expect((await h.after(30_000)).pressure).toMatchObject({ cpu: { some: 10 } });
  });

  test("no time between two reads, or far too much, has no share", async () => {
    all(0, [0, 0], [0, 0]);
    const h = reader();
    await h.after(0);
    expect((await h.after(0)).pressure).toEqual(UNKNOWN);
    expect((await h.after(10 * HEALTH_EVERY_MS + 1)).pressure).toEqual(UNKNOWN);
    expect((await h.after(10 * HEALTH_EVERY_MS)).pressure).toMatchObject({ cpu: { some: 0 } });
  });

  test("a missing file makes its own figures unknown, and is not bridged; without any there is no field", async () => {
    all(0, [0, 0], [0, 0]);
    const h = reader();
    await h.after(0);
    remove("proc/pressure/io");
    expect(await h.after(30_000)).toMatchObject({ pressure: { cpu: { some: 0 }, io: { some: null, full: null } }, incomplete: false });
    pressure("io", 3_000_000, 0);
    expect((await h.after(30_000)).pressure).toMatchObject({ cpu: { some: 0 }, io: { some: null } });
    pressure("io", 6_000_000, 0);
    expect((await h.after(30_000)).pressure).toMatchObject({ io: { some: 10 } });
    remove("proc/pressure");
    expect(await h.after(30_000)).toMatchObject({ pressure: null, incomplete: false });
  });

  test("files that are there and cannot be read: not known, and the answer says so", async () => {
    all(0, [0, 0], [0, 0]);
    const readFile: Options["readFile"] = async (path, maxBytes) => (path.includes("/pressure/") ? null : readStart(path, maxBytes));
    expect(await read({ readFile })).toMatchObject({ pressure: null, incomplete: true });
  });
});

describe("what cannot be read", () => {
  test("every folder fails: every part is unknown, and nothing is thrown", async () => {
    chip(0, "nvme", "nvme0", { temp1_input: 30_000 });
    const refused = () => Promise.reject(Object.assign(new Error("refused"), { code: "EACCES" }));
    expect(await read({ listFolder: refused })).toEqual({
      atMs: T0, incomplete: true, temperatures: [], arrays: null, memoryErrors: null, pressure: null,
    });
    const thrown = () => {
      throw new Error("not a promise");
    };
    expect(await read({ listFolder: thrown, readFile: thrown, readLink: thrown })).toMatchObject({ incomplete: true, arrays: null });
  });

  test("a value, a name, a device or a folder of one chip takes nothing from the others", async () => {
    for (let i = 0; i < 6; i++) chip(i, "nvme", `nvme${i}`, { temp1_input: 30_000, temp1_crit: 80_000, temp1_max: 70_000 });
    const at = (place: number, file: string) => join(root, "sys/class/hwmon", `hwmon${place}`, file);
    const { temperatures, incomplete } = await read({
      readFile: async (path, maxBytes) =>
        [at(1, "temp1_input"), at(2, "name"), at(5, "temp1_crit")].includes(path) ? null : readStart(path, maxBytes),
      readLink: async (path) => {
        if (path === at(3, "device")) throw new Error("refused");
        return `../../${/hwmon(\d+)/.exec(path)![1]!.replace(/^/, "nvme")}`;
      },
      listFolder: async (path) => {
        if (path === dirname(at(4, "name"))) throw new Error("refused");
        return readdir(path);
      },
    });
    expect(temperatures.map(({ id, celsius, limitC }) => [id, celsius, limitC])).toEqual([
      ["nvme-nvme-nvme0", 30, 80],
      ["nvme-nvme-nvme1", null, 80],
      // The maximum is not what it names as critical.
      ["nvme-nvme-nvme5", 30, null],
    ]);
    expect(incomplete).toBe(true);
  });

  test("a sensor that refuses its temperature is listed without one, and the answer is whole; a limit that cannot be read is told", async () => {
    chip(0, "bnxt_en", "0000:21:00.0", { temp1_input: 50_000, temp1_crit: 105_000 });
    const refusing = (...refused: string[]) =>
      read({ readFile: async (path, maxBytes) => (refused.some((file) => path.endsWith(file)) ? null : readStart(path, maxBytes)) });
    const none = { id: "nic-bnxt_en-0000:21:00.0", celsius: null };
    expect(await refusing("temp1_input")).toMatchObject({ temperatures: [{ ...none, limitC: 105 }], incomplete: false });
    expect(await refusing("temp1_input", "temp1_crit")).toMatchObject({ temperatures: [{ ...none, limitC: null }], incomplete: false });
    expect(await refusing("temp1_crit")).toMatchObject({ temperatures: [{ id: "nic-bnxt_en-0000:21:00.0", celsius: 50, limitC: null }], incomplete: true });
  });

  test("one that hangs is given up after two seconds, alone, and not asked again before it came back", async () => {
    chip(0, "nvme", "nvme0", { temp1_input: 30_000 });
    chip(1, "nvme", "nvme1", { temp1_input: 31_000, temp1_crit: 80_000 });
    array("md0", IN_ORDER);
    const input = join(root, "sys/class/hwmon/hwmon1/temp1_input");
    const waits: number[] = [];
    const asked: string[] = [];
    let release: ((text: string) => void) | null = null;
    let hangs = true;
    const h = reader({
      readFile: (path, maxBytes) => {
        asked.push(path);
        return path === input && hangs ? new Promise((resolve) => (release = resolve)) : readStart(path, maxBytes);
      },
    });
    const timesAsked = () => asked.filter((path) => path === input).length;
    const told = ({ temperatures, arrays, incomplete }: HostHealth) => [temperatures.map(({ celsius }) => celsius), arrays?.length, incomplete];
    expect(told(await h.giveUp(h.after(0)))).toEqual([[30, null], 1, false]);
    // At once: nothing waits for it a second time.
    expect(told(await h.after(30_000))).toEqual([[30, null], 1, false]);
    expect([timesAsked(), h.timers.size]).toEqual([1, 0]);
    hangs = false;
    release!("31000\n");
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(told(await h.after(30_000))).toEqual([[30, 31], 1, false]);
    expect(timesAsked()).toBe(2);
    // The limit itself.
    const slow = createHostHealthReader({
      root,
      readFile: () => new Promise(() => {}),
      setTimer: (fn, ms) => {
        waits.push(ms);
        return setTimeout(fn, 0);
      },
    });
    expect(await slow.read()).toMatchObject({ temperatures: [], incomplete: true });
    expect(new Set(waits)).toEqual(new Set([2_000]));
  });

  test("while 256 reads hang nothing else is asked, and everything is once they came back", async () => {
    for (let i = 0; i < 256; i++) chip(i, "nvme", `nvme${i}`, { temp1_input: 30_000 });
    const releases: (() => void)[] = [];
    const stuck = reader({
      readFile: (path, maxBytes) =>
        path.endsWith("/name") ? new Promise((resolve) => releases.push(() => resolve(null))) : readStart(path, maxBytes),
    });
    await stuck.giveUp(stuck.after(0));
    expect(releases).toHaveLength(256);
    let asked = 0;
    const listFolder: Options["listFolder"] = (path) => {
      asked++;
      return readdir(path);
    };
    expect(await read({ listFolder })).toMatchObject({ temperatures: [], arrays: null, incomplete: true });
    expect(asked).toBe(0);
    for (const release of releases) release();
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect((await read({ listFolder })).temperatures).toHaveLength(32);
  });

  test("one that hangs is not opened again by another reader either, until it came back", async () => {
    chip(0, "nvme", "nvme0", { temp1_input: 30_000 });
    const input = join(root, "sys/class/hwmon/hwmon0/temp1_input");
    let opened = 0;
    let release: ((text: string) => void) | null = null;
    const over: Partial<Options> = {
      readFile: (path, maxBytes) => {
        if (path !== input) return readStart(path, maxBytes);
        opened++;
        return opened === 1 ? new Promise((resolve) => (release = resolve)) : readStart(path, maxBytes);
      },
    };
    // The next start comes before the first reader gave it up: it waits for the same answer.
    const [first, second] = [reader(over), reader(over)];
    const early = first.after(0);
    while (opened === 0) await new Promise((resolve) => setTimeout(resolve, 1));
    expect((await second.giveUp(second.after(0))).temperatures).toMatchObject([{ celsius: null }]);
    expect(opened).toBe(1);
    await first.giveUp(early);
    expect((await reader(over).after(0)).temperatures).toMatchObject([{ celsius: null }]);
    expect(opened).toBe(1);
    release!("30000\n");
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect((await reader(over).after(0)).temperatures).toMatchObject([{ celsius: 30 }]);
    expect(opened).toBe(2);
  });
});

describe("what is counted", () => {
  test("one read for all files together: whole, incomplete, or failed when it brings nothing at all", async () => {
    const ledger = createHostReadsLedger();
    const health = () => ledger.of("health");
    chip(0, "nvme", "nvme0", { temp1_input: 30_000 });
    const h = reader({ ledger });
    await h.after(0);
    expect(health()).toMatchObject({ times: 1, failures: 0, open: 0, lastOutcome: "whole" });
    remove("sys/block");
    expect((await h.after(30_000)).incomplete).toBe(true);
    expect(health()).toMatchObject({ times: 2, failures: 0, lastOutcome: "part" });
    remove("sys/class");
    await h.after(30_000);
    expect(health()).toMatchObject({ times: 3, failures: 1, open: 0, lastOutcome: "failed" });
  });

  /** Lets what was released come back. */
  const settle = async () => {
    for (let i = 0; i < 20; i++) await new Promise((resolve) => setTimeout(resolve, 0));
  };
  /** A ledger, how often it was told that a read came back, and a folder of the disks that hangs until it is let go. */
  function hangingFolder() {
    const ledger = createHostReadsLedger();
    let ends = 0;
    ledger.whenOneEnds(() => {
      ends++;
    });
    let release = () => {};
    let hangs = true;
    const listFolder: Options["listFolder"] = (path) =>
      hangs && path.endsWith("sys/block") ? new Promise((resolve) => (release = () => resolve([]))) : readdir(path);
    return {
      over: { ledger, listFolder },
      health: () => ledger.of("health"),
      ends: () => ends,
      async letGo() {
        hangs = false;
        release();
        await settle();
      },
    };
  }

  test("a folder that hangs keeps its read open until it comes back, and is counted at the limit", async () => {
    const { over, health, ends, letGo } = hangingFolder();
    const h = reader(over);
    const reading = h.after(0);
    expect(health()).toMatchObject({ times: 0, open: 1 });
    await h.giveUp(reading);
    expect(health()).toMatchObject({ times: 1, failures: 1, open: 1 });
    expect(ends()).toBe(0);
    // The next one is not held up by it, and ends by itself.
    await h.after(30_000);
    expect(health()).toMatchObject({ times: 2, failures: 2, open: 1 });
    expect(ends()).toBe(1);
    // It ends once, and is not counted again.
    await letGo();
    expect(health()).toMatchObject({ times: 2, failures: 2, open: 0 });
    expect(ends()).toBe(2);
    await h.after(30_000);
    expect(health()).toMatchObject({ times: 3, failures: 2, open: 0, lastOutcome: "whole" });
  });

  test("the read of a reader that was dropped meanwhile ends too, and so does one that waited for the same answer", async () => {
    const { over, health, ends, letGo } = hangingFolder();
    const [first, second] = [reader(over), reader(over)];
    const [early, late] = [first.after(0), second.after(0)];
    expect(health()).toMatchObject({ times: 0, open: 2 });
    await second.giveUp(late);
    await first.giveUp(early);
    expect(health()).toMatchObject({ times: 2, open: 2 });
    // A new one does not ask for it at all.
    await reader(over).after(0);
    expect(health()).toMatchObject({ times: 3, open: 2 });
    expect(ends()).toBe(1);
    await letGo();
    expect(health()).toMatchObject({ times: 3, open: 0 });
    expect(ends()).toBe(3);
  });

  test("files that hang keep it open until the last of them, also where nothing is told as missing", async () => {
    const ledger = createHostReadsLedger();
    chip(0, "nvme", "nvme0", { temp1_input: 30_000 });
    // One that refuses its temperature, and of which the limit hangs.
    chip(1, "nvme", "nvme1", { temp1_input: 31_000, temp1_crit: 80_000 });
    const releases: (() => void)[] = [];
    const h = reader({
      ledger,
      readFile: (path, maxBytes) => {
        if (path.endsWith("hwmon1/temp1_input")) return Promise.resolve(null);
        const hangs = path.endsWith("hwmon0/temp1_input") || path.endsWith("hwmon1/temp1_crit");
        return hangs ? new Promise((resolve) => releases.push(() => resolve(null))) : readStart(path, maxBytes);
      },
    });
    expect(await h.giveUp(h.after(0))).toMatchObject({ incomplete: false, temperatures: [{ celsius: null }, { celsius: null }] });
    expect(releases).toHaveLength(2);
    expect(ledger.of("health")).toMatchObject({ times: 1, failures: 0, open: 1, lastOutcome: "whole" });
    for (const [i, release] of releases.entries()) {
      expect(ledger.of("health").open).toBe(1);
      release();
      await settle();
      expect(ledger.of("health").open).toBe(i === 0 ? 1 : 0);
    }
    expect(ledger.of("health")).toMatchObject({ times: 1, failures: 0, lastOutcome: "whole" });
  });
});
