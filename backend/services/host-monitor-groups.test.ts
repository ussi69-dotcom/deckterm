import { createHash } from "node:crypto";
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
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
    expect([cut.groups.length, cut.truncated]).toEqual([512, true]);
    expect([cut.groups[0]!.label, cut.groups.at(-1)!.label]).toEqual(["dev", name(510)]);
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
    // The count of before stands: a mean over the longer time.
    group("system.slice/web.service", { usec: 9_000_000 });
    expect(busyOf(await h.after(EVERY), "web.service")).toBeCloseTo(0.1, 9);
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
    expect(jobs[0]).toBe(`unit-job-xtxz-service_${hash("job-xTxZ.service")}`);
    const runs = ["run-r0a1b2c3d4e5f.scope", "run-rfedcba9876543210.scope"].map((name) => groupFamily("service", name));
    expect(runs).toEqual(["unit-run-rx-scope", "unit-run-rx-scope"]);
    expect(groupFamily("service", "web1.service")).not.toBe(groupFamily("service", "web2.service"));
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

  test("many groups are read in batches, not all files at once", async () => {
    for (let i = 0; i < 200; i++) group(`system.slice/web${i}.service`);
    let open = 0;
    let most = 0;
    const h = reader({
      readFile: async (path, maxBytes) => {
        most = Math.max(most, ++open);
        const text = await readStart(path, maxBytes);
        open--;
        return text;
      },
    });
    expect((await h.read(T0))!.groups).toHaveLength(200);
    expect(most).toBeLessThanOrEqual(100);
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
const readingOf = (groups: HostGroup[]): GroupReading => ({
  atMs: T0,
  processors: 64,
  groups,
  restProcessorsBusy: 0.5,
  truncated: false,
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
    const at = (busy: number | null, memory: number | null) => cpu(seriesOf([made("web", busy, memory)], []));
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
    expect(seriesOf([box("a", 0.03, GIB), box("b", 0.04, 2 * GIB)], [])).toEqual({
      "group.containers.cpu": 0.07,
      "group.containers.mem": 3 * GIB,
    });
    expect(seriesOf([box("a", 2, GIB), box("b", null, GIB)], [])).toEqual({
      "group.containers.cpu": null,
      "group.containers.mem": 2 * GIB,
    });
  });

  test("at most 16 a read, by processors and then memory", () => {
    const groups = Array.from({ length: 20 }, (_, i) => made(`w${i}`, i < 10 ? 1 : 2, i * GIB));
    expect(cpu(createFamilyRecord()(groups, []))).toEqual(
      [19, 18, 17, 16, 15, 14, 13, 12, 11, 10, 9, 8, 7, 6, 5, 4].map((i) => `unit-w${i}`),
    );
  });

  test("never more than 64 series, with those that are stored already", () => {
    const stored = Array.from({ length: 31 }, (_, i) => [`group.unit-old${i}.cpu`, `group.unit-old${i}.mem`]).flat();
    const groups = [made("new1", 5), made("new2", 4), made("old3", 1)];
    expect(cpu(createFamilyRecord()(groups, stored))).toEqual(["unit-new1", "unit-old3"]);
    // One with only one of its two series has the place of both.
    expect(cpu(createFamilyRecord()(groups, [...stored, "group.unit-old31.mem"]))).toEqual(["unit-old3"]);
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

  test("an account by its name, all containers together, a unit with a star for what is new at every start", () => {
    const groups = [
      of("account", "user-1000.slice", "Dev.One"),
      of("container", ID.slice(0, 12)),
      of("service", "job-20260101T000000Z.service"),
      of("service", "run-r0a1b2c3d4e5f.scope"),
      of("service", "web.service"),
      of("other", "we\u0007b\u202e." + "w".repeat(90)),
    ];
    const families = groups.map(({ family }) => family);
    const labels = createFamilyLabels();
    const names = ["Dev.One", "Containers", "job-*T*Z.service", "run-r*.scope", "web.service", "web." + "w".repeat(76)];
    expect(named(labels, groups, families)).toEqual(names);
    // They stay for this run when the groups have gone, in the order of the families.
    expect(named(labels, [], families.toReversed())).toEqual(names.toReversed());
  });

  test("of a family that no group of this run has had, what its key says", () => {
    const families = ["account-dev-one_a1b2c3", "containers", "unit-job-xtxz-service_0a1b2c", "unit-web-service", "unit-_0a1b2c"];
    expect(named(createFamilyLabels(), [of("service", "ssh.service")], families)).toEqual([
      "dev-one", "Containers", "job-xtxz-service", "web-service", "unit-_0a1b2c",
    ]);
  });
});
