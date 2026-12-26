import { createHash } from "node:crypto";
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { opendir } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import {
  MAX_GROUPS,
  createFamilyLabels,
  createFamilyRecord,
  createGroupReader,
  groupFamily,
  toldGroups,
  type GroupReading,
} from "./host-monitor-groups";
import { readStart } from "./host-monitor-holders";
import { createHostReadsLedger } from "./host-monitor-reads";
import type { HostGroup } from "./host-monitor-types";

// Every tree here is a folder of the test's own with made-up accounts, units and
// containers: no test reads the machine it runs on.

const GIB = 1024 ** 3;
const MIB = 1024 ** 2;
const EVERY = 15_000;
const T0 = 1_800_000_000_000;
const ID = "3f9a1c2b4d5e" + "0123456789abcdef".repeat(4).slice(0, 52);
const OTHER_ID = "7c0de1f2a3b4" + "fedcba9876543210".repeat(4).slice(0, 52);

let dir: string;
let root: string;
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "host-groups-"));
  root = join(dir, "cgroup");
  put("cgroup.controllers", "cpu io memory pids\n");
  put("cpu.stat", "usage_usec 0\n");
  writeFileSync(
    join(dir, "passwd"),
    "root:x:0:0::/root:/bin/sh\ndev:x:1000:1000::/home/dev:/bin/sh\nlab:x:1001:1001::/home/lab:/bin/sh\n",
  );
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

function put(path: string, text: string): void {
  mkdirSync(dirname(join(root, path)), { recursive: true });
  writeFileSync(join(root, path), text);
}

/** One group with its three files; a null figure has no file. */
function group(
  path: string,
  { usec = 0, memory = 0, pids = 1 }: { usec?: number | null; memory?: number | null; pids?: number | null } = {},
): void {
  mkdirSync(join(root, path), { recursive: true });
  if (usec !== null) put(`${path}/cpu.stat`, `usage_usec ${usec}\nuser_usec ${usec}\nsystem_usec 0\n`);
  if (memory !== null) put(`${path}/memory.current`, `${memory}\n`);
  if (pids !== null) put(`${path}/pids.current`, `${pids}\n`);
}
const whole = (usec: number) => put("cpu.stat", `usage_usec ${usec}\n`);

type Options = NonNullable<Parameters<typeof createGroupReader>[0]>;
function reader(over: Partial<Options> = {}) {
  const at = { ms: 0 };
  const read = createGroupReader({
    root,
    passwdPath: join(dir, "passwd"),
    clock: () => at.ms,
    processors: () => 64,
    everyMs: EVERY,
    ...over,
  });
  /** Reads once, ms after the read before. */
  const after = async (ms: number): Promise<GroupReading> => {
    at.ms += ms;
    return (await read(T0 + at.ms))!;
  };
  return { read, after, at };
}
const busyOf = (reading: GroupReading, label: string) =>
  reading.groups.find((each) => each.label === label)!.processorsBusy;

describe("which groups there are", () => {
  test("a tree without cgroup.controllers is not one of version 2", async () => {
    rmSync(join(root, "cgroup.controllers"));
    group("user.slice/user-1000.slice");
    expect(await reader().read(T0)).toBeNull();
    expect(await reader({ root: join(dir, "nothing-here") }).read(T0)).toBeNull();
  });

  test("accounts, what stands in system.slice, init, and the other folders at the top, in this order", async () => {
    group("user.slice");
    group("user.slice/user-1000.slice", { memory: 5, pids: 7 });
    // What is below a group is in its figures already.
    group("user.slice/user-1000.slice/session-1.scope");
    group("user.slice/user-1001.slice");
    // An account without a name, and folders that are no account.
    group("user.slice/user-2000.slice");
    group("user.slice/user-x.slice");
    group("user.slice/other.slice");
    group("system.slice");
    group("system.slice/ssh.service");
    group("system.slice/web.service");
    group("system.slice/web.service/worker.service");
    group("system.slice/run-r0a1b2c3d4e5f.scope");
    group("system.slice/system-example.slice");
    group(`system.slice/docker-${ID}.scope`);
    group(`system.slice/cri-containerd-${OTHER_ID}.scope`);
    // Other endings are no groups.
    for (const name of ["data.mount", "docker.socket", "backup.timer", "plain"]) group(`system.slice/${name}`);
    group("init.scope");
    group("machine.slice");
    group("machine.slice/inside.scope");
    group("payload");
    // At the top too: what systemd keeps for a mount, a socket and the like is no group.
    for (const ending of ["mount", "socket", "swap", "device", "automount", "path", "timer", "target"]) group(`sys-example.${ending}`);
    group(`docker/${OTHER_ID}`);
    group("docker/buildkit");
    group("docker");
    // No cpu.stat: no group.
    mkdirSync(join(root, "empty.slice"));
    const { groups, truncated, processors, atMs } = (await reader().read(T0))!;
    expect(groups.map(({ id, kind, label }) => [id, kind, label])).toEqual([
      ["account:user-1000.slice", "account", "dev"],
      ["account:user-1001.slice", "account", "lab"],
      ["account:user-2000.slice", "account", "2000"],
      ["container:7c0de1f2a3b4", "container", "7c0de1f2a3b4"],
      ["container:3f9a1c2b4d5e", "container", "3f9a1c2b4d5e"],
      ["service:run-r0a1b2c3d4e5f.scope", "service", "run-r0a1b2c3d4e5f.scope"],
      ["service:ssh.service", "service", "ssh.service"],
      ["service:system-example.slice", "service", "system-example.slice"],
      ["service:web.service", "service", "web.service"],
      ["service:init.scope", "service", "init"],
      ["container:7c0de1f2a3b4#2", "container", "7c0de1f2a3b4"],
      ["other:machine.slice", "other", "machine.slice"],
      ["other:payload", "other", "payload"],
    ]);
    expect([truncated, processors, atMs]).toEqual([false, 64, T0]);
    expect(groups[0]).toMatchObject({ memoryBytes: 5, tasks: 7, processorsBusy: null });
  });

  test("a container by the runtimes that name their group after it; anything else is a service", async () => {
    const twelve = "a1b2c3d4e5f6";
    const names = [
      `docker-${twelve}.scope`, `crio-${ID}.scope`, `libpod-${OTHER_ID}.scope`,
      "docker-a1b2c3d4e5f.scope", `docker-${ID}0.scope`, `docker-${ID.toUpperCase()}.scope`, `other-${ID}.scope`, `docker-${ID}.service`,
    ];
    for (const name of names) group(`system.slice/${name}`);
    const { groups } = (await reader().read(T0))!;
    expect(groups.filter(({ kind }) => kind === "container").map(({ label }) => label).sort()).toEqual([
      "3f9a1c2b4d5e", "7c0de1f2a3b4", twelve,
    ]);
    expect(groups.filter(({ kind }) => kind === "service")).toHaveLength(5);
  });

  test("a name as it may be shown: no control characters, at most 80 characters", async () => {
    group("system.slice/we\u0007b\u202e.service");
    group(`system.slice/${"w".repeat(120)}.service`);
    const labels = (await reader().read(T0))!.groups.map(({ label }) => label);
    expect(labels.sort()).toEqual(["web.service", "w".repeat(80)]);
  });

  test("of 513 groups 512 are read, and the answer says that there are more", async () => {
    group("user.slice/user-1000.slice");
    const name = (i: number) => `job${String(i).padStart(3, "0")}.service`;
    for (let i = 0; i < 511; i++) group(`system.slice/${name(i)}`);
    const full = (await reader().read(T0))!;
    expect([full.groups.length, full.truncated]).toEqual([MAX_GROUPS, false]);
    group("init.scope");
    const cut = (await reader().read(T0))!;
    expect([cut.groups.length, cut.truncated, cut.unread]).toEqual([512, true, []]);
    expect([cut.groups[0]!.label, cut.groups.at(-1)!.label]).toEqual(["dev", name(510)]);
  });
});

describe("the listing of a folder", () => {
  /** A folder with these names, and then so many that are no groups; it tells how far it was read. */
  function folderOf(names: string[], more: number) {
    const told = { read: 0, closed: 0 };
    const open = async () => {
      told.read = 0;
      return {
        read: async () => {
          const at = told.read++;
          return at < names.length + more ? { name: names[at] ?? `plain${at}`, isDirectory: () => true } : null;
        },
        close: async () => void told.closed++,
      };
    };
    return { told, open };
  }

  test("4096 entries are the whole folder; of one with more no further ones are read", async () => {
    group("system.slice/web.service");
    for (const [more, truncated] of [[4_095, false], [4_096, true], [Infinity, true]] as const) {
      const { told, open } = folderOf(["web.service"], more);
      const h = reader({ openFolder: (path) => (path.endsWith("system.slice") ? open() : opendir(path)) });
      const { groups, ...reading } = await h.after(0);
      expect([more, reading.truncated, groups.map(({ label }) => label)]).toEqual([more, truncated, ["web.service"]]);
      expect(told.read).toBeLessThanOrEqual(4_097);
      expect(told.closed).toBe(1);
      // With all of it read the rest is known at the second read, else not. A cut is no failure.
      const second = await h.after(EVERY);
      expect([second.restProcessorsBusy, second.unread]).toEqual([truncated ? null : 0, []]);
    }
  });

  test("after a listing that was cut nothing of that folder is taken for new, but of the others", async () => {
    const { open } = folderOf(["web.service"], Infinity);
    group("user.slice/user-1000.slice");
    group("system.slice/web.service");
    let cut = true;
    const h = reader({ openFolder: (path) => (cut && path.endsWith("system.slice") ? open() : opendir(path)) });
    await h.after(0);
    cut = false;
    group("system.slice/web.service", { usec: 15_000_000 });
    group("system.slice/hidden.service", { usec: 1_500_000 });
    group("user.slice/user-1001.slice", { usec: 1_500_000 });
    whole(60_000_000);
    const second = await h.after(EVERY);
    expect(["web.service", "hidden.service", "lab"].map((label) => busyOf(second, label))).toEqual([1, null, 0.1]);
    expect([second.truncated, second.restProcessorsBusy]).toEqual([false, null]);
    whole(75_000_000);
    expect((await h.after(EVERY)).restProcessorsBusy).toBe(1);
  });

  test("one that is there and cannot be listed: the rest is not known, then nor until its groups are known again", async () => {
    group("user.slice/user-1000.slice");
    const refused = () => Object.assign(new Error("no"), { code: "EACCES" });
    const broken = [
      () => Promise.reject(refused()),
      // After its first entry.
      async () => {
        const { read, ...folder } = await folderOf(["web.service"], 0).open();
        let first = true;
        return { ...folder, read: () => (first ? ((first = false), read()) : Promise.reject(refused())) };
      },
    ];
    for (const open of broken) {
      let fails = false;
      const h = reader({ openFolder: (path) => (fails && path.endsWith("system.slice") ? open() : opendir(path)) });
      let usec = 0;
      const next = async () => {
        usec += 15_000_000;
        group("system.slice/web.service", { usec });
        whole(3 * usec);
        return await h.after(EVERY);
      };
      await next();
      expect((await next()).restProcessorsBusy).toBe(2);
      fails = true;
      const without = await next();
      expect(without.groups.map(({ label }) => label)).toEqual(["dev"]);
      expect([busyOf(without, "dev"), without.restProcessorsBusy, without.truncated]).toEqual([0, null, false]);
      // Whose groups are missing cannot be told.
      expect(without.unread).toBeNull();
      fails = false;
      const back = await next();
      expect([busyOf(back, "web.service"), back.restProcessorsBusy, back.unread]).toEqual([null, null, []]);
      const known = await next();
      expect([busyOf(known, "web.service"), known.restProcessorsBusy]).toEqual([1, 2]);
    }
  });

  test("without the list of the top there is no read, and the next one is a mean over both", async () => {
    group("system.slice/web.service");
    let fails = false;
    const h = reader({ openFolder: (path) => (fails && path === root ? Promise.reject(new Error("no")) : opendir(path)) });
    await h.after(0);
    fails = true;
    expect(await h.after(EVERY)).toBeNull();
    fails = false;
    group("system.slice/web.service", { usec: 15_000_000 });
    whole(60_000_000);
    const next = await h.after(EVERY);
    expect([busyOf(next, "web.service"), next.restProcessorsBusy]).toEqual([0.5, 1.5]);
  });
});

describe("processors in use", () => {
  test("a worked example: growth over the time between two reads, and the rest", async () => {
    group("user.slice/user-1000.slice", { usec: 1_000_000 });
    group("system.slice/ssh.service", { usec: 77 });
    whole(9_000_000);
    const h = reader();
    const first = await h.after(0);
    expect([busyOf(first, "dev"), busyOf(first, "ssh.service"), first.restProcessorsBusy]).toEqual([null, null, null]);
    // 30 s of processor time in 15 s are two processors; 45 s of the whole are three.
    group("user.slice/user-1000.slice", { usec: 31_000_000 });
    whole(54_000_000);
    const second = await h.after(EVERY);
    expect(busyOf(second, "dev")).toBeCloseTo(2, 9);
    // Nothing done is a zero, not unknown.
    expect(busyOf(second, "ssh.service")).toBe(0);
    expect(second.restProcessorsBusy).toBeCloseTo(1, 9);
    group("user.slice/user-1000.slice", { usec: 31_300_000 });
    whole(54_300_000);
    const third = await h.after(2 * EVERY);
    expect(busyOf(third, "dev")).toBeCloseTo(0.01, 9);
    expect(third.restProcessorsBusy).toBeCloseTo(0, 9);
  });

  test("counters larger than a number can hold exactly", async () => {
    const big = "9007199254740993";
    group("system.slice/web.service");
    put("system.slice/web.service/cpu.stat", `usage_usec ${big}\n`);
    const h = reader();
    await h.after(0);
    put("system.slice/web.service/cpu.stat", `usage_usec ${BigInt(big) + 1_500n}\n`);
    expect(busyOf(await h.after(15), "web.service")).toBeCloseTo(0.1, 9);
  });

  test("a unit that was not there at the read before was made since: it counts from zero, and the rest is known", async () => {
    group("user.slice");
    group("docker");
    group("system.slice/web.service");
    const h = reader();
    await h.after(0);
    // 22.5 s of processor time in 15 s are one and a half processors, whenever the unit began.
    group("system.slice/job-20260101T000000Z.service", { usec: 22_500_000 });
    group("system.slice/web.service", { usec: 15_000_000 });
    // In folders that were empty, which is not the same as one that could not be listed.
    group("user.slice/user-1000.slice", { usec: 3_000_000 });
    group(`docker/${ID}`, { usec: 1_500_000 });
    group("init.scope", { usec: 0 });
    whole(45_000_000);
    const second = await h.after(EVERY);
    expect(busyOf(second, "job-20260101T000000Z.service")).toBeCloseTo(1.5, 9);
    expect(busyOf(second, "dev")).toBeCloseTo(0.2, 9);
    expect(busyOf(second, ID.slice(0, 12))).toBeCloseTo(0.1, 9);
    expect(busyOf(second, "init")).toBe(0);
    expect(second.restProcessorsBusy).toBeCloseTo(3 - 1.5 - 1 - 0.2 - 0.1, 9);
    // It lived for one read. Under the same name it is a new one again, from zero.
    rmSync(join(root, "system.slice/job-20260101T000000Z.service"), { recursive: true });
    whole(60_000_000);
    expect((await h.after(EVERY)).restProcessorsBusy).toBeCloseTo(1, 9);
    group("system.slice/job-20260101T000000Z.service", { usec: 900_000 });
    expect(busyOf(await h.after(EVERY), "job-20260101T000000Z.service")).toBeCloseTo(0.06, 9);
  });

  test("one whose folder could not be listed before, or that was there without a count, is not known once", async () => {
    // No folder at all, and something that is none.
    put("docker", "");
    group("system.slice/web.service", { usec: null });
    const h = reader();
    await h.after(0);
    rmSync(join(root, "docker"));
    group(`docker/${ID}`, { usec: 1_500_000 });
    group("user.slice/user-1000.slice", { usec: 1_500_000 });
    group("system.slice/web.service", { usec: 1_500_000 });
    whole(15_000_000);
    const second = await h.after(EVERY);
    expect(second.groups.map(({ processorsBusy }) => processorsBusy)).toEqual([null, null, null]);
    expect(second.restProcessorsBusy).toBeNull();
    whole(30_000_000);
    const third = await h.after(EVERY);
    expect(third.groups.map(({ processorsBusy }) => processorsBusy)).toEqual([0, 0, 0]);
    expect(third.restProcessorsBusy).toBeCloseTo(1, 9);
  });

  test("after a read that was cut at 512 nothing is taken for new", async () => {
    const name = (i: number) => `job${String(i).padStart(3, "0")}.service`;
    for (let i = 0; i < 513; i++) group(`system.slice/${name(i)}`);
    const h = reader();
    expect((await h.after(0)).truncated).toBe(true);
    for (let i = 0; i < 10; i++) rmSync(join(root, "system.slice", name(i)), { recursive: true });
    group("system.slice/new.service", { usec: 1_500_000 });
    const second = await h.after(EVERY);
    expect([second.truncated, busyOf(second, "new.service"), busyOf(second, name(512)), busyOf(second, name(100))]).toEqual([false, null, null, 0]);
    expect(second.restProcessorsBusy).toBeNull();
    group("system.slice/newer.service", { usec: 1_500_000 });
    whole(15_000_000);
    const third = await h.after(EVERY);
    expect(busyOf(third, "newer.service")).toBeCloseTo(0.1, 9);
    expect(third.restProcessorsBusy).toBeCloseTo(0.9, 9);
  });

  test("a count that went down was made anew: the new one counts from zero; the whole server's never does", async () => {
    group("system.slice/web.service", { usec: 5_000_000 });
    whole(5_000_000);
    const h = reader();
    await h.after(0);
    whole(20_000_000);
    group("system.slice/web.service", { usec: 1_500_000 });
    const lower = await h.after(EVERY);
    expect(busyOf(lower, "web.service")).toBeCloseTo(0.1, 9);
    expect(lower.restProcessorsBusy).toBeCloseTo(0.9, 9);
    whole(35_000_000);
    group("system.slice/web.service", { usec: 16_500_000 });
    const again = await h.after(EVERY);
    expect(busyOf(again, "web.service")).toBeCloseTo(1, 9);
    expect(again.restProcessorsBusy).toBe(0);
    whole(1_000_000);
    expect((await h.after(EVERY)).restProcessorsBusy).toBeNull();
  });

  test("from zero there is no more than the server's processors, and nothing over more than ten intervals", async () => {
    const full = 64 * EVERY * 1_000;
    group("system.slice/web.service", { usec: full * 2 });
    const h = reader();
    await h.after(0);
    group("system.slice/most.service", { usec: full });
    group("system.slice/toomuch.service", { usec: full + 1_000 });
    group("system.slice/web.service", { usec: full + 1_000 });
    const second = await h.after(EVERY);
    expect(["most", "toomuch", "web"].map((name) => busyOf(second, `${name}.service`))).toEqual([64, null, null]);
    expect(second.restProcessorsBusy).toBeNull();
    group("system.slice/slow.service", { usec: 1_500_000 });
    expect(busyOf(await h.after(10 * EVERY), "slow.service")).toBeCloseTo(0.01, 9);
    group("system.slice/late.service", { usec: 1_500_000 });
    expect(busyOf(await h.after(10 * EVERY + 1), "late.service")).toBeNull();
  });

  test("a count that grew by more than the server's processors can do is that of another group under the name", async () => {
    group("system.slice/web.service", { usec: 1_000_000 });
    group("system.slice/full.service", { usec: 1_000_000 });
    whole(0);
    const h = reader({ processors: () => 2 });
    await h.after(0);
    group("system.slice/web.service", { usec: 61_000_000 });
    group("system.slice/full.service", { usec: 31_000_000 });
    whole(30_000_000);
    const second = await h.after(EVERY);
    expect(["web", "full"].map((name) => busyOf(second, `${name}.service`))).toEqual([null, 2]);
    expect(second.restProcessorsBusy).toBeNull();
    group("system.slice/web.service", { usec: 76_000_000 });
    expect(busyOf(await h.after(EVERY), "web.service")).toBe(1);
  });

  test("the rest is never below zero, and not known without the whole server's count", async () => {
    group("system.slice/web.service");
    const h = reader();
    await h.after(0);
    group("system.slice/web.service", { usec: 15_000_000 });
    whole(3_000_000);
    expect((await h.after(EVERY)).restProcessorsBusy).toBe(0);
    rmSync(join(root, "cpu.stat"));
    const without = await h.after(EVERY);
    expect([busyOf(without, "web.service"), without.restProcessorsBusy]).toEqual([0, null]);
    // Its next figure would be of a longer time than the groups'.
    whole(33_000_000);
    expect((await h.after(EVERY)).restProcessorsBusy).toBeNull();
    whole(48_000_000);
    expect((await h.after(EVERY)).restProcessorsBusy).toBe(1);
  });

  test("over no time, and over more than ten intervals, nothing is known", async () => {
    group("system.slice/web.service");
    const h = reader();
    await h.after(0);
    expect(busyOf(await h.after(0), "web.service")).toBeNull();
    expect(busyOf(await h.after(-1), "web.service")).toBeNull();
    expect(busyOf(await h.after(10 * EVERY), "web.service")).toBe(0);
    const late = await h.after(10 * EVERY + 1);
    expect([busyOf(late, "web.service"), late.restProcessorsBusy]).toEqual([null, null]);
    expect(busyOf(await h.after(EVERY), "web.service")).toBe(0);
  });

  test("a file that is missing or says something else: null, and without cpu.stat no group this time", async () => {
    group("system.slice/web.service", { memory: null, pids: null });
    group("system.slice/ssh.service", { memory: 12 });
    put("system.slice/ssh.service/pids.current", "max\n");
    const h = reader();
    const { groups } = await h.after(0);
    expect(groups.map(({ label, memoryBytes, tasks }) => [label, memoryBytes, tasks])).toEqual([
      ["ssh.service", 12, null],
      ["web.service", null, null],
    ]);
    for (const broken of [null, "", "nr_periods 0\n", "usage_usec 12", "usage_usec -3\n"]) {
      if (broken === null) rmSync(join(root, "system.slice/web.service/cpu.stat"));
      else put("system.slice/web.service/cpu.stat", broken);
      expect((await h.after(EVERY)).groups.map(({ label }) => label)).toEqual(["ssh.service"]);
    }
  });

  test("a group whose count cannot be read: no rest at that read nor at the next, and its next figure is no mean over both", async () => {
    group("system.slice/web.service");
    group("system.slice/ssh.service");
    const h = reader();
    let usec = 0;
    const next = async (counted = true) => {
      usec += 15_000_000;
      group("system.slice/web.service", { usec });
      if (!counted) rmSync(join(root, "system.slice/web.service/cpu.stat"));
      whole(3 * usec);
      return await h.after(EVERY);
    };
    await next();
    expect((await next()).restProcessorsBusy).toBe(2);
    const without = await next(false);
    expect([without.groups.map(({ label }) => label), busyOf(without, "ssh.service"), without.restProcessorsBusy]).toEqual([
      ["ssh.service"], 0, null,
    ]);
    expect(without.unread).toEqual(["unit-web-service"]);
    // It was listed, so it is not new either.
    const back = await next();
    expect([busyOf(back, "web.service"), back.restProcessorsBusy, back.unread]).toEqual([null, null, []]);
    const known = await next();
    expect([busyOf(known, "web.service"), known.restProcessorsBusy]).toEqual([1, 2]);
  });
});

describe("the family of a group", () => {
  const hash = (name: string) => createHash("sha256").update(name).digest("hex").slice(0, 6);

  test("accounts by their label, all containers together, units by their name", () => {
    expect(groupFamily("account", "dev")).toBe("account-dev");
    expect(groupFamily("account", "2000")).toBe("account-2000");
    expect(groupFamily("container", "3f9a1c2b4d5e")).toBe("containers");
    expect(groupFamily("service", "web.service")).toBe("unit-web-service");
    expect(groupFamily("service", "web-front.service")).toBe("unit-web-front-service");
    expect(groupFamily("service", "init.scope")).toBe("unit-init-scope");
    expect(groupFamily("other", "machine.slice")).toBe("unit-machine-slice");
    expect(groupFamily("other", "lab")).toBe("unit-lab");
  });

  test("a unit that gets a new name at every start stays in its family", () => {
    const jobs = ["job-20260101T000000Z.service", "job-20260102T113015Z.service"].map((name) => groupFamily("service", name));
    expect(new Set(jobs).size).toBe(1);
    // The hash is of the name without what changes.
    expect(jobs[0]).toBe(`unit-job-t-z-service_${hash("job-*T*Z.service")}`);
    const runs = ["run-r0a1b2c3d4e5f.scope", "run-rfedcba9876543210.scope"].map((name) => groupFamily("service", name));
    const run = `unit-run-r-scope_${hash("run-r*.scope")}`;
    expect(runs).toEqual([run, run]);
  });

  /** All of these names are one family, that of the pattern. */
  const one = (names: string[], pattern: string, slug: string) =>
    expect(names.map((name) => groupFamily("service", name))).toEqual(names.map(() => `unit-${slug}_${hash(pattern)}`));

  test("a time in a name, however it is written: every start is in the same family", () => {
    one(
      ["backup-2026-01-02T03-04-05.service", "backup-2026-01-03T03-04-05.service", "backup-2026-11-30T13-59-07.service"],
      "backup-*-*-*T*-*-*.service",
      "backup-t-service",
    );
    one(
      ["backup-2026-01-02T03-04-05Z.service", "backup-2026-01-03T03-04-06Z.service"],
      "backup-*-*-*T*-*-*Z.service",
      "backup-t-z-service",
    );
    one(["backup-20260101T000000Z.service", "backup-20260102T113015Z.service"], "backup-*T*Z.service", "backup-t-z-service");
    one(["backup-20260101T03Z.service", "backup-20260102T14Z.service"], "backup-*T*Z.service", "backup-t-z-service");
    // With the letters of its units, and with the hyphens as systemd escapes them.
    one(
      ["backup-2026-01-02T03h04m05s.service", "backup-2026-01-03T13h59m07s.service"],
      "backup-*-*-*T*h*m*s.service",
      "backup-t-h-m-s-service",
    );
    one(
      ["job@2026\\x2d01\\x2d02T03\\x2d04\\x2d05Z.service", "job@2026\\x2d11\\x2d30T13\\x2d59\\x2d07Z.service"],
      "job@*\\x*d*\\x*d*T*\\x*d*\\x*d*Z.service",
      "job-x-d-x-d-t-x-d-x-d-z-service",
    );
  });

  test("an id as a whole, and every number: units that differ in nothing else are one line", () => {
    one(
      ["job-f81d4fae-7dec-11d0-a765-00a0c91e6bf6.service", "job-0b5e7a1c-abcd-4eef-beef-ffffffffffff.service", "job-F81D4FAE-7DEC-11D0-A765-00A0C91E6BF6.service"],
      "job-*.service",
      "job-service",
    );
    one(["job-12.service", "job-7.service"], "job-*.service", "job-service");
    one(["run-u12.service", "run-u7.service", "run-u12345.service"], "run-u*.service", "run-u-service");
    one(["run-p12-i34.service", "run-p12345-i67890.service"], "run-p*-i*.service", "run-p-i-service");
    one(["web1.service", "web2.service"], "web*.service", "web-service");
    one(["a1-b22.service", "a30-b4.service"], "a*-b*.service", "a-b-service");
    // Also inside a word: names that are only alike share a family then.
    one(["web1-worker.service", "web2-worker.service"], "web*-worker.service", "web-worker-service");
    one(["http2-proxy.service", "http3-proxy.service"], "http*-proxy.service", "http-proxy-service");
    one(["k3s.service", "k8s.service"], "k*s.service", "k-s-service");
    one(["7zip.service"], "*zip.service", "zip-service");
  });

  test("a UUID is one also with a hexadecimal letter or a digit directly before it", () => {
    const ids = ["123e4567-e89b-42d3-a456-426614174000", "550e8400-c29b-41d4-9716-446655440000"];
    for (const before of ["job", "job7", "run-", "cafe", "deadbeef42"]) {
      const families = ids.map((id) => groupFamily("service", `${before}${id}.service`));
      expect(families[1]).toBe(families[0]!);
    }
    expect(groupFamily("service", `job${ids[0]}.service`)).toBe(groupFamily("service", "job*.service"));
    expect(groupFamily("service", `run-${ids[0]}.service`)).toBe(groupFamily("service", "run-*.service"));
  });

  test("a family with something replaced is never that of a real name", () => {
    const family = (name: string) => groupFamily("service", name);
    expect(family("job-x.service")).toBe("unit-job-x-service");
    expect(family("job-2024.service")).toBe(`unit-job-service_${hash("job-*.service")}`);
    expect(new Set(["job-x.service", "job-2024.service", "job.service", "job-.service"].map(family)).size).toBe(4);
  });

  test("names that look alike are told apart; none is too long for a key of the history", () => {
    const names = [
      "a-b.service", "a.b.service", "a_b.service", "A-b.service", "a--b.service", "a-b-service", "ä.service", "é.service",
      "w".repeat(60) + ".service", "w".repeat(61) + ".service", "@.service", "-.slice",
    ];
    const families = names.map((name) => groupFamily("service", name));
    expect(new Set(families).size).toBe(names.length);
    expect(families[0]).toBe("unit-a-b-service");
    expect(families[1]).toBe(`unit-a-b-service_${hash("a.b.service")}`);
    const accounts = ["dev", "Dev", "dev_", "x".repeat(90)].map((name) => groupFamily("account", name));
    expect(new Set(accounts).size).toBe(4);
    for (const family of [...families, ...accounts]) {
      expect(`group.${family}.cpu`).toMatch(/^[a-z0-9][a-z0-9._-]{0,63}$/);
      expect(family.replace(/^(unit|account)-/, "").length).toBeLessThanOrEqual(40);
    }
  });

  test("the reader gives the same ones after a restart", async () => {
    group("user.slice/user-1000.slice");
    group("system.slice/job-20260101T000000Z.service");
    const families = async () => (await reader().read(T0))!.groups.map(({ family }) => family);
    const before = await families();
    expect(before[0]).toBe("account-dev");
    rmSync(join(root, "system.slice"), { recursive: true });
    group("system.slice/job-20260203T040506Z.service");
    expect(await families()).toEqual(before);
  });
});

describe("the bounds of a read", () => {
  function heldTimers() {
    const timers = new Map<number, { fn: () => void; ms: number }>();
    let next = 1;
    return {
      timers,
      deps: {
        setTimer: (fn: () => void, ms: number): unknown => (timers.set(next, { fn, ms }), next++),
        clearTimer: (id: unknown) => void timers.delete(id as number),
      },
    };
  }
  const settle = () => new Promise((resolve) => setTimeout(resolve, 5));

  test("one that hangs is given up after 2 s, and not started again before it came back", async () => {
    group("system.slice/web.service", { usec: 0 });
    const held = heldTimers();
    let hangs = true;
    let release = () => {};
    let opened = 0;
    const h = reader({
      ...held.deps,
      readFile: (path, maxBytes) => {
        opened++;
        if (!hangs || !path.endsWith("web.service/cpu.stat")) return readStart(path, maxBytes);
        return new Promise((resolve) => {
          release = () => resolve("usage_usec 5\n");
        });
      },
    });
    const first = h.read(T0);
    await settle();
    expect([...held.timers.values()].map(({ ms }) => ms)).toEqual([2_000]);
    held.timers.values().next().value!.fn();
    expect(await first).toBeNull();
    const before = opened;
    expect(await h.read(T0 + EVERY)).toBeNull();
    expect(opened).toBe(before);
    hangs = false;
    release();
    await settle();
    // What came back late is no read: the next one is the first.
    const next = await h.after(EVERY);
    expect(busyOf(next, "web.service")).toBeNull();
    group("system.slice/web.service", { usec: 15_000_000 });
    expect(busyOf(await h.after(EVERY), "web.service")).toBeCloseTo(1, 9);
  });

  test("a slow listing ends the read: nothing further is listed or read", async () => {
    group("user.slice/user-1000.slice");
    group("system.slice/web.service");
    const held = heldTimers();
    const folders: string[] = [];
    let counts = 0;
    let release = () => {};
    const h = reader({
      ...held.deps,
      readFile: (path, maxBytes) => {
        if (path.endsWith("cpu.stat")) counts++;
        return readStart(path, maxBytes);
      },
      openFolder: async (path) => {
        folders.push(path.slice(dir.length + 1));
        if (path.endsWith("user.slice")) await new Promise<void>((resolve) => (release = resolve));
        return await opendir(path);
      },
    });
    const first = h.read(T0);
    await settle();
    held.timers.values().next().value!.fn();
    expect(await first).toBeNull();
    release();
    await settle();
    expect([folders, counts]).toEqual([["cgroup", "cgroup/user.slice"], 0]);
  });

  test("a read in time leaves no timer", async () => {
    const held = heldTimers();
    expect(await reader(held.deps).read(T0)).not.toBeNull();
    expect(held.timers.size).toBe(0);
  });

  test("nothing is thrown, whatever fails", async () => {
    group("system.slice/web.service");
    const broken = () => {
      throw new Error("no");
    };
    expect(await reader({ readFile: broken }).read(T0)).toBeNull();
    expect(await reader({ readFile: () => Promise.reject(new Error("no")) }).read(T0)).toBeNull();
    expect(await reader({ processors: broken }).read(T0)).toBeNull();
    const h = reader({ passwdPath: join(dir, "no-such-file") });
    group("user.slice/user-1000.slice");
    expect((await h.read(T0))!.groups[0]!.label).toBe("1000");
  });

  test("16 groups are read at a time, with 48 files open at most", async () => {
    for (let i = 0; i < 200; i++) group(`system.slice/web${i}.service`);
    const open: string[] = [];
    let mostFiles = 0;
    let mostGroups = 0;
    const h = reader({
      readFile: async (path, maxBytes) => {
        open.push(path);
        mostFiles = Math.max(mostFiles, open.length);
        mostGroups = Math.max(mostGroups, new Set(open.map((each) => dirname(each))).size);
        const text = await readStart(path, maxBytes);
        open.splice(open.indexOf(path), 1);
        return text;
      },
    });
    expect((await h.read(T0))!.groups).toHaveLength(200);
    expect([mostGroups, mostFiles]).toEqual([16, 48]);
  });

  test("an account keeps its name when the account file cannot be read; before the first read it is the number", async () => {
    group("user.slice/user-1000.slice");
    let fails = true;
    const h = reader({
      readFile: (path, maxBytes) => (fails && path.endsWith("passwd") ? Promise.resolve(null) : readStart(path, maxBytes)),
    });
    const named = async () => (await h.after(EVERY)).groups.map(({ label, family }) => [label, family]);
    expect(await named()).toEqual([["1000", "account-1000"]]);
    fails = false;
    expect(await named()).toEqual([["dev", "account-dev"]]);
    fails = true;
    expect(await named()).toEqual([["dev", "account-dev"]]);
    // One that was read and no longer names it does count.
    fails = false;
    writeFileSync(join(dir, "passwd"), "root:x:0:0::/root:/bin/sh\n");
    expect(await named()).toEqual([["1000", "account-1000"]]);
  });
});

// ------------------------------------------------- what is told and recorded

const made = (label: string, processorsBusy: number | null, memoryBytes: number | null = 0, over: Partial<HostGroup> = {}): HostGroup => ({
  id: `service:${label}`,
  kind: "service",
  label,
  family: `unit-${label}`,
  processorsBusy,
  memoryBytes,
  tasks: 1,
  ...over,
});
const readingOf = (groups: HostGroup[], unread: string[] | null = []): GroupReading => ({
  atMs: T0,
  processors: 64,
  groups,
  restProcessorsBusy: 0.5,
  truncated: false,
  unread,
});

describe("the list of the summary", () => {
  test("those that use or hold something, the busiest first, then by memory; not known comes last", () => {
    const told = toldGroups(readingOf([
      made("idle", 0.0099, 64 * MIB - 1),
      made("new", null, 5 * GIB),
      made("small", 0.01, 0),
      made("full", 0, 64 * MIB),
      made("fuller", 0, 65 * MIB),
      made("busy", 3, null),
      made("gone", null, null),
    ]));
    expect(told.list.map(({ label }) => label)).toEqual(["busy", "small", "fuller", "full", "new"]);
    expect(told).toMatchObject({ atMs: T0, processors: 64, restProcessorsBusy: 0.5, truncated: false });
    // One figure that is missing makes a sum unknown, not smaller.
    expect(told.more).toEqual({ count: 2, processorsBusy: null, memoryBytes: null });
  });

  test("at most 20; all others are added up", () => {
    const groups = Array.from({ length: 23 }, (_, i) => made(`web${i}`, 1 + i, GIB));
    const told = toldGroups(readingOf(groups));
    expect(told.list).toHaveLength(20);
    expect([told.list[0]!.label, told.list[19]!.label]).toEqual(["web22", "web3"]);
    expect(told.more).toEqual({ count: 3, processorsBusy: 6, memoryBytes: 3 * GIB });
    expect(toldGroups(readingOf(groups.slice(0, 20))).more).toBeNull();
    expect(toldGroups(readingOf([]))).toMatchObject({ list: [], more: null });
  });

  test("when a listed group or a folder could not be read, the others' sums are not known: it could be one of them", () => {
    const groups = [made("web", 1, GIB), made("a", 0, MIB), made("b", 0, MIB)];
    expect(toldGroups(readingOf(groups)).more).toEqual({ count: 2, processorsBusy: 0, memoryBytes: 2 * MIB });
    for (const unread of [["containers"], null]) {
      const told = toldGroups(readingOf(groups, unread));
      expect(told.more).toEqual({ count: 2, processorsBusy: null, memoryBytes: null });
      expect(told.list.map(({ label }) => label)).toEqual(["web"]);
      // The reader's own note is not told.
      expect(told).not.toHaveProperty("unread");
    }
    // Of a cut read the sums are of what was read.
    expect(toldGroups({ ...readingOf(groups), truncated: true }).more).toMatchObject({ processorsBusy: 0, memoryBytes: 2 * MIB });
  });

  test("the 14 busiest, then the 6 of the others that hold the most memory, in one order", () => {
    const busy = Array.from({ length: 20 }, (_, i) => made(`web${i}`, 20 - i, (i + 1) * MIB));
    const idle = Array.from({ length: 5 }, (_, i) => made(`store${i}`, 0, (10 + i) * GIB));
    // Neither holds enough for a row, however little the others hold.
    const small = [made("small", 0, 64 * MIB - 1), made("unknown", null, null)];
    const told = toldGroups(readingOf([...small, ...idle, ...busy]));
    expect(told.list.map(({ label }) => label)).toEqual([
      ...Array.from({ length: 14 }, (_, i) => `web${i}`),
      // Of web14 to web19 the one with the most memory.
      "web19", "store4", "store3", "store2", "store1", "store0",
    ]);
    expect(told.more!.count).toBe(7);
  });
});

describe("the history of the families", () => {
  const cpu = (values: Record<string, number | null>) =>
    Object.keys(values).filter((key) => key.endsWith(".cpu")).map((key) => key.slice(6, -4));

  test("begins at 0.05 processors or 512 MiB and goes on down to 0.01 or 256 MiB", () => {
    const seriesOf = createFamilyRecord();
    const at = (busy: number | null, memory: number | null) => cpu(seriesOf([made("web", busy, memory)], [], 0));
    expect(at(0.049, 512 * MIB - 1)).toEqual([]);
    expect(at(0.05, 0)).toEqual(["unit-web"]);
    expect(at(0.01, 0)).toEqual(["unit-web"]);
    expect(at(0.0099, 256 * MIB)).toEqual(["unit-web"]);
    expect(at(0.0099, 256 * MIB - 1)).toEqual([]);
    expect(at(0.049, 0)).toEqual([]);
    expect(at(0, 512 * MIB)).toEqual(["unit-web"]);
    // Not known is not "little": it goes on, and begins with nothing.
    expect(at(null, 0)).toEqual(["unit-web"]);
    expect(at(0, 0)).toEqual([]);
    expect(at(null, 0)).toEqual([]);
  });

  test("the figures of a family are added up; one that is missing makes the sum unknown", () => {
    const box = (label: string, busy: number | null, memory: number | null) =>
      made(label, busy, memory, { kind: "container", family: "containers" });
    const seriesOf = createFamilyRecord();
    expect(seriesOf([box("a", 0.03, GIB), box("b", 0.04, 2 * GIB)], [], 0)).toEqual({
      "group.containers.cpu": 0.07,
      "group.containers.mem": 3 * GIB,
    });
    expect(seriesOf([box("a", 2, GIB), box("b", null, GIB)], [], 0)).toEqual({
      "group.containers.cpu": null,
      "group.containers.mem": 2 * GIB,
    });
  });

  test("a family with a group that could not be read is not written at that read, and goes on at the next", () => {
    const box = (label: string, busy: number, memory = 0) => made(label, busy, memory, { kind: "container", family: "containers" });
    const seriesOf = createFamilyRecord();
    const at = (groups: HostGroup[], unread: string[] | null = []) => Object.keys(seriesOf(groups, [], 0, unread)).sort();
    const both = ["group.containers.cpu", "group.containers.mem"];
    const web = ["group.unit-web.cpu", "group.unit-web.mem"];
    expect(at([box("a", 2), box("b", 1), made("web", 1)])).toEqual([...both, ...web]);
    expect(at([box("a", 2), made("web", 1)], ["containers"])).toEqual(web);
    // 0.02 is enough to go on, not to begin.
    expect(at([box("a", 0.01), box("b", 0.01), made("web", 1)])).toEqual([...both, ...web]);
    // The same when none of its groups could be read, and for all when a folder could not be listed.
    expect(at([made("web", 1)], ["containers"])).toEqual(web);
    expect(at([box("a", 5), made("web", 1)], null)).toEqual([]);
    expect(at([box("a", 0.02), made("web", 0.02)])).toEqual([...both, ...web]);
    // One that was not written does not become so by it.
    const fresh = createFamilyRecord();
    for (const unread of [["containers"], null]) expect(fresh([box("a", 5)], [], 0, unread)).toEqual({});
    expect(fresh([box("a", 0.02)], [], 0, [])).toEqual({});
  });

  test("one that is left out for a read keeps its place among the 16", () => {
    const groups = Array.from({ length: 16 }, (_, i) => made(`w${i}`, 2));
    const seriesOf = createFamilyRecord();
    expect(cpu(seriesOf(groups, [], 0, []))).toHaveLength(16);
    const others = groups.slice(1);
    expect(cpu(seriesOf([...others, made("new", 1)], [], 0, ["unit-w0"]))).toEqual(others.map(({ family }) => family));
    expect(cpu(seriesOf(groups, [], 0, []))).toHaveLength(16);
  });

  test("at most 16 a read, by processors and then memory", () => {
    const groups = Array.from({ length: 20 }, (_, i) => made(`w${i}`, i < 10 ? 1 : 2, i * GIB));
    expect(cpu(createFamilyRecord()(groups, [], 0))).toEqual(
      [19, 18, 17, 16, 15, 14, 13, 12, 11, 10, 9, 8, 7, 6, 5, 4].map((i) => `unit-w${i}`),
    );
  });

  test("never more than 64 series, with those that are stored already", () => {
    const stored = Array.from({ length: 31 }, (_, i) => [`group.unit-old${i}.cpu`, `group.unit-old${i}.mem`]).flat();
    const groups = [made("new1", 5), made("new2", 4), made("old3", 1)];
    expect(cpu(createFamilyRecord()(groups, stored, 0))).toEqual(["unit-new1", "unit-old3"]);
    // One with only one of its two series has the place of both.
    expect(cpu(createFamilyRecord()(groups, [...stored, "group.unit-old31.mem"], 0))).toEqual(["unit-old3"]);
  });

  test("a new one only when both its series fit and 64 of the store's 256 places then stay free", () => {
    const groups = [made("new1", 5), made("new2", 4), made("old", 1)];
    const written = (stored: string[], others: number) => cpu(createFamilyRecord()(groups, stored, others));
    expect(written([], 186)).toEqual(["unit-new1", "unit-new2", "unit-old"]);
    expect(written([], 187)).toEqual(["unit-new1", "unit-new2"]);
    expect(written([], 190)).toEqual(["unit-new1"]);
    expect(written([], 191)).toEqual([]);
    // One that has its places goes on, and one with half of them has the place of both.
    const both = ["group.unit-old.cpu", "group.unit-old.mem"];
    expect(written(both, 188)).toEqual(["unit-new1", "unit-old"]);
    expect(written(both, 189)).toEqual(["unit-old"]);
    expect(written(both.slice(1), 188)).toEqual(["unit-new1", "unit-old"]);
    expect(written(both.slice(1), 189)).toEqual(["unit-old"]);
  });

  test("never one of the two series alone because the store is full", () => {
    const written = (stored: string[], others: number) =>
      Object.keys(createFamilyRecord()([made("old", 1, GIB)], stored, others));
    expect(written(["group.unit-old.cpu"], 254)).toEqual(["group.unit-old.cpu", "group.unit-old.mem"]);
    expect(written(["group.unit-old.cpu"], 255)).toEqual([]);
    expect(written(["group.unit-old.cpu", "group.unit-old.mem"], 254)).toHaveLength(2);
  });
});

describe("what a line is called", () => {
  const of = (kind: HostGroup["kind"], name: string, label = name) =>
    made(label, 1, 0, { kind, id: `${kind}:${name}`, family: groupFamily(kind, kind === "account" ? label : name) });
  const named = (labels: ReturnType<typeof createFamilyLabels>, groups: HostGroup[], families: string[]) =>
    labels(groups, families).map(({ family, label }) => {
      expect(families).toContain(family);
      return label;
    });

  test("an account by its name, all containers together, a unit that is alone by its real name", () => {
    const groups = [
      of("account", "user-1000.slice", "Dev.One"),
      of("container", ID.slice(0, 12)),
      of("container", "0a1b2c3d4e5f"),
      of("service", "job-20260101T000000Z.service"),
      of("service", "run-r0a1b2c3d4e5f.scope"),
      of("service", "web.service"),
      of("service", "http2-proxy.service"),
      of("service", "k3s.service"),
      of("service", "backup-2026-01-02T03h04m05s.service"),
      of("service", "init.scope", "init"),
      of("other", "we\u0007b\u202e." + "w".repeat(90)),
    ];
    const families = [...new Set(groups.map(({ family }) => family))];
    const labels = createFamilyLabels();
    const names = [
      "Dev.One", "Containers", "job-20260101T000000Z.service", "run-r0a1b2c3d4e5f.scope", "web.service",
      "http2-proxy.service", "k3s.service", "backup-2026-01-02T03h04m05s.service", "init.scope", "web." + "w".repeat(76),
    ];
    expect(named(labels, groups, families)).toEqual(names);
    // They stay for this run when the groups have gone, in the order of the families.
    expect(named(labels, [], families.toReversed())).toEqual(names.toReversed());
  });

  test("several of one family by their pattern; the name follows what is listed, and none stays that is over", () => {
    const labels = createFamilyLabels();
    const [web1, web2, next] = ["web1.service", "web2.service", "web31.service"].map((name) => of("service", name));
    const label = (...groups: HostGroup[]) => named(labels, groups, [web1!.family])[0];
    expect([label(web1!), label(web1!, web2!), label(web2!), label(), label(next!), label(next!, web1!)]).toEqual([
      "web1.service", "web*.service", "web2.service", "web2.service", "web31.service", "web*.service",
    ]);
    // Two that differ in nothing that changes: the pattern has no star.
    const twice = [of("service", "lab.slice"), of("other", "lab.slice")];
    expect(named(labels, twice, [twice[0]!.family])).toEqual(["lab.slice"]);
  });

  test("a read that may lack a group of the family makes no name out of the one that is left", () => {
    const [web1, web2] = ["web1.service", "web2.service"].map((name) => of("service", name));
    const family = web1!.family;
    for (const unread of [[family], null]) {
      const labels = createFamilyLabels();
      const label = (groups: HostGroup[], left: string[] | null = []) => labels(groups, [family], left)[0]!.label;
      expect([label([web1!], unread), label([web1!]), label([web1!], unread), label([web2!], unread)]).toEqual([
        "web*.service", "web1.service", "web1.service", "web*.service",
      ]);
      expect([label([web1!, web2!]), label([web2!], unread), label([], unread), label([web2!])]).toEqual([
        "web*.service", "web*.service", "web*.service", "web2.service",
      ]);
    }
  });

  test("of a family that no group of this run has had, what its key says", () => {
    const families = ["account-dev-one_a1b2c3", "containers", "unit-job-t-z-service_0a1b2c", "unit-web-service", "unit-_0a1b2c"];
    expect(named(createFamilyLabels(), [of("service", "ssh.service")], families)).toEqual([
      "dev-one", "Containers", "job-t-z-service", "web-service", "unit-_0a1b2c",
    ]);
  });

  test("the name goes when the history has forgotten the family", () => {
    const labels = createFamilyLabels();
    const job = of("service", "job-20260101T000000Z.service");
    expect(named(labels, [job], [job.family])).toEqual(["job-20260101T000000Z.service"]);
    named(labels, [], []);
    expect(named(labels, [], [job.family])).toEqual(["job-t-z-service"]);
  });
});

describe("what is counted", () => {
  test("one read for the whole tree: whole, incomplete, failed, or not there", async () => {
    const ledger = createHostReadsLedger();
    const groups = () => ledger.of("groups");
    group("system.slice/web.service");
    const h = reader({ ledger });
    await h.after(EVERY);
    expect(groups()).toMatchObject({ times: 1, failures: 0, open: 0, lastOutcome: "whole" });
    group("system.slice/mail.service", { usec: null });
    await h.after(EVERY);
    expect(groups()).toMatchObject({ times: 2, failures: 0, lastOutcome: "part" });
    expect(await reader({ ledger, openFolder: () => Promise.reject(new Error("refused")) }).read(T0)).toBeNull();
    expect(groups()).toMatchObject({ times: 3, failures: 1, lastOutcome: "failed" });
    // A system without this tree has nothing that could fail.
    rmSync(join(root, "cgroup.controllers"));
    expect(await reader({ ledger }).read(T0)).toBeNull();
    expect(groups()).toMatchObject({ times: 4, failures: 1, open: 0, lastOutcome: "missing" });
  });

  test("a file that is there and may not be read is a failure, not a system without this tree", async () => {
    const ledger = createHostReadsLedger();
    // No read of it brings anything, whoever runs the test: a folder has the file's name.
    rmSync(join(root, "cgroup.controllers"));
    mkdirSync(join(root, "cgroup.controllers"));
    expect(await reader({ ledger }).read(T0)).toBeNull();
    expect(ledger.of("groups")).toMatchObject({ times: 1, failures: 1, open: 0, lastOutcome: "failed" });
  });

  test("one that hangs fails after its limit and stays open; while it does none is begun", async () => {
    const ledger = createHostReadsLedger();
    const groups = () => ledger.of("groups");
    group("system.slice/web.service");
    let limit = () => {};
    let release = () => {};
    const h = reader({
      ledger,
      setTimer: (fn) => (limit = fn),
      clearTimer: () => {},
      readFile: (path, maxBytes) =>
        path.endsWith("web.service/cpu.stat")
          ? new Promise((resolve) => (release = () => resolve(null)))
          : readStart(path, maxBytes),
    });
    const first = h.read(T0);
    expect(groups()).toMatchObject({ times: 0, open: 1 });
    limit();
    expect(await first).toBeNull();
    expect(groups()).toMatchObject({ times: 1, failures: 1, open: 1 });
    expect(await h.read(T0 + EVERY)).toBeNull();
    expect(groups()).toMatchObject({ times: 1, open: 1 });
    // It ends by itself: a tree that was given up is not read any further.
    for (let i = 0; i < 1_000 && groups().open > 0; i++) {
      release();
      await Bun.sleep(1);
    }
    expect(groups()).toMatchObject({ times: 1, failures: 1, open: 0 });
  });
});
