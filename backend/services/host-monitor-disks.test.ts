import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import {
  createFlowReader,
  createVolumeReader,
  volumeId,
  volumeMounts,
  type StatFs,
} from "./host-monitor-disks";

// Every file here stands in for one of /proc and /sys, and statfs is always a
// function of the test's own: the machine the tests run on is never read.

const T0 = 1_800_000_000_000;
const MINUTE = 60_000;

let root: string;
beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "host-disks-"));
});
afterEach(() => {
  rmSync(root, { recursive: true, force: true });
});

const put = (path: string, text: string) => {
  mkdirSync(dirname(join(root, path)), { recursive: true });
  writeFileSync(join(root, path), text);
};

const mountLine = (device: string, mount: string, type = "ext4") =>
  `${device} ${mount} ${type} rw,relatime 0 0`;
const table = (...lines: string[]) => lines.join("\n") + "\n";

describe("which filesystems count", () => {
  test("those on a /dev device, sorted by their mount point", () => {
    expect(
      volumeMounts(
        table(
          mountLine("proc", "/proc", "proc"),
          mountLine("tmpfs", "/run", "tmpfs"),
          mountLine("/dev/sdb1", "/mnt/models", "xfs"),
          mountLine("/dev/mapper/vg-root", "/"),
          mountLine("overlay", "/var/lib/example/merged", "overlay"),
          mountLine("server:/export", "/net/share", "nfs4"),
          mountLine("pool/data", "/pool", "zfs"),
          mountLine("/dev/sda2", "/data", "btrfs"),
        ),
      ),
    ).toEqual(["/", "/data", "/mnt/models"]);
  });

  test("no loop device, no image of a disc, nothing that only starts the server", () => {
    expect(
      volumeMounts(
        table(
          mountLine("/dev/sda2", "/"),
          mountLine("/dev/loop3", "/snap/example/1", "ext4"),
          mountLine("/dev/sdc", "/opt/tool", "squashfs"),
          mountLine("/dev/sr0", "/media/disc", "iso9660"),
          mountLine("/dev/sr1", "/media/film", "udf"),
          mountLine("/dev/sda1", "/boot"),
          mountLine("/dev/sda3", "/boot/efi", "vfat"),
          mountLine("/dev/sda4", "/efi", "vfat"),
          mountLine("/dev/sdd1", "/bootstrap"),
        ),
      ),
    ).toEqual(["/", "/bootstrap"]);
  });

  test("one line per device: its shortest mount point, of equals the first", () => {
    expect(
      volumeMounts(
        table(
          mountLine("/dev/sda2", "/var/lib/example"),
          mountLine("/dev/sda2", "/"),
          mountLine("/dev/sdb1", "/data/b"),
          mountLine("/dev/sdb1", "/data/a"),
          mountLine("/dev/sdb1", "/data/deeper"),
        ),
      ),
    ).toEqual(["/", "/data/b"]);
  });

  test("a mount point that another mount covers is the newer one's", () => {
    expect(
      volumeMounts(
        table(
          mountLine("/dev/sdb1", "/data"),
          mountLine("/dev/sdb1", "/mnt/models"),
          mountLine("tmpfs", "/data", "tmpfs"),
          mountLine("/dev/sdc1", "/work"),
          mountLine("/dev/sdd1", "/work"),
        ),
      ),
    ).toEqual(["/mnt/models", "/work"]);
  });

  test("the escapes of a mount point are decoded", () => {
    expect(
      volumeMounts(table(mountLine("/dev/sdb1", "/mnt/my\\040disk\\011a\\134b"))),
    ).toEqual(["/mnt/my disk\ta\\b"]);
  });

  test("at most twelve, and a line that is none is passed over", () => {
    const thirteen = Array.from({ length: 13 }, (_, i) =>
      mountLine(`/dev/vda${i + 1}`, `/data/${String(12 - i).padStart(2, "0")}`),
    );
    const mounts = volumeMounts(table("", "/dev/sda1", ...thirteen));
    expect(mounts).toHaveLength(12);
    expect([mounts[0], mounts.at(-1)]).toEqual(["/data/00", "/data/11"]);
    expect(volumeMounts("")).toEqual([]);
  });
});

describe("the id of a volume", () => {
  test("root, or the mount point with hyphens for its slashes", () => {
    expect(["/", "/data", "/mnt/models", "/var/lib/example"].map(volumeId)).toEqual([
      "root",
      "data",
      "mnt-models",
      "var-lib-example",
    ]);
  });

  test("what loses more than its slashes gets six digits of its hash", () => {
    expect(volumeId("/mnt/My Disk")).toBe("mnt-my-disk-" + sha("/mnt/My Disk"));
    expect(volumeId("/Data")).toBe("data-" + sha("/Data"));
    expect(volumeId("/data_1/")).toBe("data-1-" + sha("/data_1/"));
    expect(volumeId("/\u017e")).toBe(sha("/\u017e"));
    const long = "/" + "a".repeat(31) + "/bcd";
    expect(volumeId(long)).toBe("a".repeat(31) + "-" + sha(long));
    expect(volumeId("/" + "a".repeat(32))).toBe("a".repeat(32));
  });

  test("two mount points never share one, whichever of them is there", () => {
    const alike = ["/", "/root", "/mnt/models", "/mnt-models", "/mnt models", "/MNT/models"];
    const ids = alike.map(volumeId);
    expect(new Set(ids).size).toBe(alike.length);
    expect(ids[0]).toBe("root");
    expect(ids[1]).toBe("root-" + sha("/root"));
    // Each depends on its own mount point alone, so it is the same after a
    // restart and when the other one comes or goes.
    expect(ids[2]).toBe("mnt-models");
    expect(ids[3]).toBe("mnt-models-" + sha("/mnt-models"));
  });

  test("its series fits what a history request may name", () => {
    for (const mount of ["/", "/" + "A b/".repeat(40), "/\u017e", "/data"]) {
      expect(`host.vol.${volumeId(mount)}.fill`).toMatch(/^[a-z0-9][a-z0-9._-]{0,63}$/);
    }
  });
});

function sha(text: string): string {
  return new Bun.CryptoHasher("sha256").update(text).digest("hex").slice(0, 6);
}

describe("reading how full they are", () => {
  // 1000 blocks of 4 KiB: 400 free, of them 300 for an ordinary account.
  const room = { bsize: 4096, blocks: 1000, bfree: 400, bavail: 300 };

  function setup(statfs: StatFs) {
    const timers = new Map<number, () => void>();
    let nowMs = T0;
    let next = 1;
    const read = createVolumeReader({
      procRoot: root,
      statfs,
      now: () => nowMs,
      setTimer: (fn, ms) => {
        expect(ms).toBe(2_000);
        timers.set(next, fn);
        return next++;
      },
      clearTimer: (id) => void timers.delete(id as number),
    });
    const settle = async () => {
      for (let i = 0; i < 20; i++) await new Promise((resolve) => setTimeout(resolve, 0));
    };
    return {
      read,
      timers,
      settle,
      later: (ms: number) => (nowMs += ms),
      giveUp: () => {
        for (const [id, fn] of [...timers]) {
          timers.delete(id);
          fn();
        }
      },
    };
  }

  test("the figures are those of df", async () => {
    put("self/mounts", table(mountLine("/dev/sda2", "/"), mountLine("/dev/sdb1", "/data")));
    const asked: string[] = [];
    const h = setup(async (mount) => {
      asked.push(mount);
      return mount === "/" ? room : { bsize: 512, blocks: 8, bfree: 8, bavail: 8 };
    });
    expect(await h.read()).toEqual({
      atMs: T0,
      list: [
        // 600 used of the 900 an ordinary account can reach.
        { id: "root", mount: "/", totalBytes: 4_096_000, usedBytes: 2_457_600, fillPercent: 66.67 },
        // Empty is a real zero.
        { id: "data", mount: "/data", totalBytes: 4_096, usedBytes: 0, fillPercent: 0 },
      ],
    });
    expect(asked).toEqual(["/", "/data"]);
    expect(h.timers.size).toBe(0);
  });

  test("one that fails or has no blocks is left out; the others stay", async () => {
    put(
      "self/mounts",
      table(
        mountLine("/dev/sda2", "/"),
        mountLine("/dev/sdb1", "/data"),
        mountLine("/dev/sdc1", "/empty"),
        mountLine("/dev/sdd1", "/thrown"),
        mountLine("/dev/sde1", "/odd"),
      ),
    );
    const h = setup((mount) => {
      if (mount === "/thrown") throw new Error("not a promise");
      if (mount === "/data") return Promise.reject(new Error("input/output error"));
      if (mount === "/odd") return Promise.resolve({ ...room, bfree: NaN });
      return Promise.resolve(mount === "/empty" ? { ...room, blocks: 0, bfree: 0, bavail: 0 } : room);
    });
    expect((await h.read())!.list.map(({ mount }) => mount)).toEqual(["/"]);
  });

  test("a late one is given up after two seconds and not asked again before it came back", async () => {
    put("self/mounts", table(mountLine("/dev/sda2", "/"), mountLine("/dev/sdb1", "/data")));
    const asked: string[] = [];
    let release!: (value: typeof room) => void;
    const h = setup((mount) => {
      asked.push(mount);
      if (mount === "/" || asked.length > 3) return Promise.resolve(room);
      return new Promise((resolve) => (release = resolve));
    });
    const mounts = async (reading: ReturnType<typeof h.read>) =>
      (await reading)!.list.map(({ mount }) => mount);

    const first = h.read();
    await h.settle();
    // Side by side: the first one is answered, the second one still waits.
    expect(asked).toEqual(["/", "/data"]);
    expect(h.timers.size).toBe(1);
    h.giveUp();
    expect(await mounts(first)).toEqual(["/"]);

    h.later(MINUTE);
    expect(await mounts(h.read())).toEqual(["/"]);
    expect(asked).toEqual(["/", "/data", "/"]);

    release(room);
    await h.settle();
    h.later(MINUTE);
    expect(await mounts(h.read())).toEqual(["/", "/data"]);
    expect(h.timers.size).toBe(0);
  });

  test("without a whole mount table nothing is known, and nothing is asked", async () => {
    const h = setup(() => {
      throw new Error("not to be asked");
    });
    expect(await h.read()).toBeNull();
    put("self/mounts", table(mountLine("/dev/sda2", "/")).padEnd(1024 * 1024 + 1, "#"));
    expect(await h.read()).toBeNull();
    put("self/mounts", table(mountLine("tmpfs", "/", "tmpfs")));
    expect(await h.read()).toEqual({ atMs: T0, list: [] });
  });
});

describe("what goes to the disks and over the network", () => {
  const INTERVAL = 5_000;
  const NOTHING = {
    diskReadBytesPerS: null,
    diskWrittenBytesPerS: null,
    netReceivedBytesPerS: null,
    netSentBytesPerS: null,
  };

  // name -> [sectors read, sectors written].
  const disks = (counters: Record<string, [number, number]>) =>
    put(
      "proc/diskstats",
      table(
        ...Object.entries(counters).map(
          ([name, [read, written]], i) =>
            `   8      ${i} ${name} 11 12 ${read} 13 14 15 ${written} 16 17 18 19 20 21 22 23 24 25`,
        ),
      ),
    );
  // name -> [bytes received, bytes sent].
  const adapters = (counters: Record<string, [number, number]>) =>
    put(
      "proc/net/dev",
      table(
        "Inter-|   Receive                                                |  Transmit",
        " face |bytes    packets errs drop fifo frame compressed multicast|bytes    packets errs drop fifo colls carrier compressed",
        ...Object.entries(counters).map(
          ([name, [received, sent]]) => `${name.padStart(6)}:${received}  1 2 3 4 5 6 7 ${sent} 8 9 10 11 12 13 14`,
        ),
      ),
    );
  const hardware = (...paths: string[]) => {
    for (const path of paths) mkdirSync(join(root, "sys", path, "device"), { recursive: true });
  };

  function setup() {
    let clockMs = 1_000;
    const read = createFlowReader({
      procRoot: join(root, "proc"),
      sysRoot: join(root, "sys"),
      clock: () => clockMs,
      intervalMs: INTERVAL,
    });
    return { read, after: (ms: number) => ((clockMs += ms), read()) };
  }

  test("nothing at the first read, then the growth over the time between", () => {
    hardware("block/sda", "class/net/eth0");
    disks({ sda: [1_000, 500] });
    adapters({ eth0: [10_000, 20_000] });
    const h = setup();
    expect(h.read()).toEqual(NOTHING);
    disks({ sda: [11_000, 1_500] });
    adapters({ eth0: [60_000, 20_000] });
    expect(h.after(INTERVAL)).toEqual({
      diskReadBytesPerS: (10_000 * 512) / 5,
      diskWrittenBytesPerS: (1_000 * 512) / 5,
      netReceivedBytesPerS: 10_000,
      // Nothing sent is a real zero.
      netSentBytesPerS: 0,
    });
    adapters({ eth0: [60_000, 24_000] });
    expect(h.after(2_000)).toMatchObject({ diskReadBytesPerS: 0, netSentBytesPerS: 2_000 });
  });

  test("whole disks and adapters with a device only, all together", () => {
    hardware("block/sda", "block/nvme0n1", "class/net/eth0", "class/net/enp3s0");
    // These are there without a device, as the system lists them.
    for (const path of ["block/dm-0", "class/net/lo", "class/net/docker0", "class/net/veth1a2b3c", "class/net/br-0a1b2c"]) {
      mkdirSync(join(root, "sys", path), { recursive: true });
    }
    const all = (n: number): void => {
      disks({ sda: [n, n], sda1: [n, n], nvme0n1: [n, 0], nvme0n1p2: [n, n], "dm-0": [n, n] });
      adapters({ lo: [n, n], eth0: [n, n], enp3s0: [n, 0], docker0: [n, n], veth1a2b3c: [n, n], "br-0a1b2c": [n, n] });
    };
    all(0);
    const h = setup();
    h.read();
    all(1_000);
    expect(h.after(1_000)).toEqual({
      diskReadBytesPerS: 2 * 512_000,
      diskWrittenBytesPerS: 512_000,
      netReceivedBytesPerS: 2_000,
      netSentBytesPerS: 1_000,
    });
  });

  test("no rate over a sum that went down, and the next one counts from there", () => {
    hardware("block/sda", "class/net/eth0");
    disks({ sda: [1_000, 1_000] });
    adapters({ eth0: [0, 0] });
    const h = setup();
    h.read();
    // The counters began again: what the other one shows is no growth either.
    disks({ sda: [10, 2_000] });
    adapters({ eth0: [5_000, 0] });
    expect(h.after(INTERVAL)).toEqual({ ...NOTHING, netReceivedBytesPerS: 1_000, netSentBytesPerS: 0 });
    disks({ sda: [110, 2_000] });
    expect(h.after(INTERVAL)).toMatchObject({ diskReadBytesPerS: (100 * 512) / 5, diskWrittenBytesPerS: 0 });
  });

  test("no rate when a disk or an adapter came or went", () => {
    hardware("block/sda", "block/sdb", "class/net/eth0", "class/net/enp3s0");
    disks({ sda: [100, 100] });
    adapters({ eth0: [100, 100], enp3s0: [100, 100] });
    const h = setup();
    h.read();
    // sdb is noticed when the names are looked up again.
    disks({ sda: [200, 200], sdb: [9_000, 9_000] });
    adapters({ eth0: [9_000, 9_000] });
    expect(h.after(INTERVAL)).toMatchObject({ diskReadBytesPerS: (100 * 512) / 5, netReceivedBytesPerS: null });
    for (let i = 0; i < 10; i++) h.after(INTERVAL);
    expect(h.after(INTERVAL)).toMatchObject({ diskReadBytesPerS: null, netReceivedBytesPerS: 0 });
    disks({ sda: [300, 200], sdb: [9_000, 9_000] });
    expect(h.after(INTERVAL).diskReadBytesPerS).toBe((100 * 512) / 5);
  });

  test("no rate over a time that is too long, none at all or backwards", () => {
    hardware("block/sda");
    disks({ sda: [0, 0] });
    const h = setup();
    h.read();
    expect(h.after(10 * INTERVAL).diskReadBytesPerS).toBe(0);
    expect(h.after(10 * INTERVAL + 1).diskReadBytesPerS).toBeNull();
    expect(h.after(0).diskReadBytesPerS).toBeNull();
    expect(h.after(-1).diskReadBytesPerS).toBeNull();
    expect(h.after(1).diskReadBytesPerS).toBe(0);
  });

  test("no file, a cut one, one that does not fit, or nothing to count: not known", () => {
    const h = setup();
    expect([h.read(), h.after(INTERVAL)]).toEqual([NOTHING, NOTHING]);
    // Files, but no whole disk and no adapter with a device.
    disks({ "dm-0": [1, 1] });
    adapters({ lo: [1, 1] });
    h.after(INTERVAL);
    expect(h.after(INTERVAL)).toEqual(NOTHING);

    hardware("block/sda", "class/net/eth0");
    disks({ sda: [0, 0] });
    adapters({ eth0: [0, 0] });
    const other = setup();
    other.read();
    put("proc/diskstats", "   8 0 sda 1 2 many 3\n");
    put("proc/net/dev", "eth0:0 0 0 0 0 0 0 0 0\n".padEnd(1024 * 1024 + 1, " "));
    expect(other.after(INTERVAL)).toEqual(NOTHING);
    // The read before still counts: a mean over the longer time.
    disks({ sda: [20, 0] });
    adapters({ eth0: [100, 0] });
    expect(other.after(INTERVAL)).toMatchObject({ diskReadBytesPerS: 1_024, netReceivedBytesPerS: 10 });
  });

  test("which names have a device is looked up at most once a minute", () => {
    hardware("class/net/eth0");
    adapters({ eth0: [0, 0] });
    disks({ sda: [0, 0] });
    const h = setup();
    h.read();
    rmSync(join(root, "sys/class/net/eth0"), { recursive: true });
    hardware("block/sda");
    for (let at = INTERVAL; at < MINUTE; at += INTERVAL) {
      expect(h.after(INTERVAL)).toMatchObject({ netReceivedBytesPerS: 0, diskReadBytesPerS: null });
    }
    expect(h.after(INTERVAL)).toEqual(NOTHING);
    expect(h.after(INTERVAL)).toMatchObject({ netReceivedBytesPerS: null, diskReadBytesPerS: 0 });
  });

  test("only the four rates leave the reader", () => {
    hardware("block/sda", "class/net/eth0");
    disks({ sda: [0, 0] });
    adapters({ eth0: [0, 0] });
    const h = setup();
    h.read();
    expect(Object.keys(h.after(INTERVAL)).sort()).toEqual(Object.keys(NOTHING).sort());
  });
});
