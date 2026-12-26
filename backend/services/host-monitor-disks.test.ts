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
import { createHostReadsLedger } from "./host-monitor-reads";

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

/** Where the filesystems of a mount table are that count. */
const mountsOf = (text: string) => volumeMounts(text).map(({ mount }) => mount);

describe("which filesystems count", () => {
  test("those on a /dev device, sorted by their mount point", () => {
    expect(
      mountsOf(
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
      mountsOf(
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
      mountsOf(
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
      mountsOf(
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

  test("so is one below a folder that another mount covers later", () => {
    expect(
      mountsOf(
        table(
          mountLine("/dev/sdb1", "/mnt/data"),
          mountLine("/dev/sdb1", "/var/lib/example"),
          mountLine("/dev/sdc1", "/work/a/b"),
          mountLine("/dev/sdd1", "/mnt2/data"),
          mountLine("/dev/sde1", "/mnt"),
          mountLine("tmpfs", "/work", "tmpfs"),
          // Mounted on the folder that is there now.
          mountLine("/dev/sdf1", "/mnt/models"),
        ),
      ),
    ).toEqual(["/mnt", "/mnt/models", "/mnt2/data", "/var/lib/example"]);
  });

  test("a root that stands behind them in the table covers nothing", () => {
    // What was mounted while the system started can stand before it.
    expect(
      mountsOf(table(mountLine("/dev/sdb1", "/data"), mountLine("/dev/sda2", "/"))),
    ).toEqual(["/", "/data"]);
  });

  test("the escapes of a mount point are decoded", () => {
    expect(
      mountsOf(table(mountLine("/dev/sdb1", "/mnt/my\\040disk\\011a\\134b"))),
    ).toEqual(["/mnt/my disk\ta\\b"]);
  });

  test("at most twelve, and a line that is none is passed over", () => {
    const thirteen = Array.from({ length: 13 }, (_, i) =>
      mountLine(`/dev/vda${i + 1}`, `/data/${String(12 - i).padStart(2, "0")}`),
    );
    const mounts = mountsOf(table("", "/dev/sda1", ...thirteen));
    expect(mounts).toHaveLength(12);
    expect([mounts[0], mounts.at(-1)]).toEqual(["/data/00", "/data/11"]);
    expect(mountsOf("")).toEqual([]);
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
    expect(volumeId("/mnt/My Disk")).toBe("mnt-my-disk_" + sha("/mnt/My Disk"));
    expect(volumeId("/Data")).toBe("data_" + sha("/Data"));
    expect(volumeId("/data_1/")).toBe("data-1_" + sha("/data_1/"));
    expect(volumeId("/\u017e")).toBe("_" + sha("/\u017e"));
    const long = "/" + "a".repeat(31) + "/bcd";
    expect(volumeId(long)).toBe("a".repeat(31) + "_" + sha(long));
    expect(volumeId("/" + "a".repeat(32))).toBe("a".repeat(32));
  });

  test("two mount points never share one, whichever of them is there", () => {
    const alike = ["/", "/root", "/mnt/models", "/mnt-models", "/mnt models", "/MNT/models"];
    const ids = alike.map(volumeId);
    expect(new Set(ids).size).toBe(alike.length);
    expect(ids[0]).toBe("root");
    expect(ids[1]).toBe("root_" + sha("/root"));
    // Each depends on its own mount point alone, so it is the same after a
    // restart and when the other one comes or goes.
    expect(ids[2]).toBe("mnt-models");
    expect(ids[3]).toBe("mnt-models_" + sha("/mnt-models"));
  });

  test("one with a hash is never the plain one of another mount point", () => {
    for (const [mount, folder] of [["/Data", "/data/"], ["/root", "/root/"], ["/\u017e", "/"]] as const) {
      const other = folder + sha(mount);
      expect(volumeId(other)).toBe(other.slice(1).replaceAll("/", "-"));
      expect(volumeId(mount)).not.toBe(volumeId(other));
    }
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
    const reader = createVolumeReader({
      procRoot: root,
      statfs,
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
      read: () => reader(nowMs),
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

  test("a disk that hangs is not asked a second time at another mount point", async () => {
    put("self/mounts", table(mountLine("/dev/sda2", "/"), mountLine("/dev/sdb1", "/mnt/models")));
    const asked: string[] = [];
    let release!: (value: typeof room) => void;
    const h = setup((mount) => {
      asked.push(mount);
      return mount === "/mnt/models" ? new Promise((resolve) => (release = resolve)) : Promise.resolve(room);
    });
    const first = h.read();
    await h.settle();
    h.giveUp();
    await first;
    // The same disk has a shorter mount point now.
    put(
      "self/mounts",
      table(mountLine("/dev/sda2", "/"), mountLine("/dev/sdb1", "/mnt/models"), mountLine("/dev/sdb1", "/data")),
    );
    expect((await h.read())!.list.map(({ mount }) => mount)).toEqual(["/"]);
    expect(asked).toEqual(["/", "/mnt/models", "/"]);
    release(room);
    await h.settle();
    expect((await h.read())!.list.map(({ mount }) => mount)).toEqual(["/", "/data"]);
  });

  test("another disk at the mount point of one that hangs is asked", async () => {
    put("self/mounts", table(mountLine("/dev/sdb1", "/data")));
    let hangs = true;
    const h = setup(() => (hangs ? new Promise(() => {}) : Promise.resolve(room)));
    const first = h.read();
    await h.settle();
    h.giveUp();
    await first;
    hangs = false;
    put("self/mounts", table(mountLine("/dev/sdc1", "/data")));
    expect((await h.read())!.list.map(({ mount }) => mount)).toEqual(["/data"]);
  });

  test("of two with the same id only the first one is told, also while it says nothing", async () => {
    // Two names whose hashes begin with the same six digits.
    const [first, second] = ["/mnt/dAtaSETexAMPle", "/mnt/daTaSeTeXaMple"];
    expect(volumeId(second!)).toBe(volumeId(first!));
    put("self/mounts", table(mountLine("/dev/sdc1", second!), mountLine("/dev/sdb1", first!)));
    let fails = false;
    const h = setup(async (mount) => {
      if (fails && mount === first) throw new Error("input/output error");
      return room;
    });
    expect((await h.read())!.list.map(({ mount }) => mount)).toEqual([first!]);
    fails = true;
    expect((await h.read())!.list).toEqual([]);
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
  type Pairs = Record<string, [number | bigint, number | bigint]>;
  const disks = (counters: Pairs) =>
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
  const adapters = (counters: Pairs) =>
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

  test("no rate when a counter went down, and the next one counts from there", () => {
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

  test("one that began again is noticed although the sums did not go down", () => {
    hardware("block/sda", "block/sdb", "class/net/eth0", "class/net/enp3s0");
    disks({ sda: [5_000, 5_000], sdb: [100, 100] });
    adapters({ eth0: [1_000, 1_000], enp3s0: [1_000, 1_000] });
    const h = setup();
    h.read();
    disks({ sda: [0, 5_000], sdb: [9_000, 100] });
    adapters({ eth0: [0, 0], enp3s0: [2_000, 2_000] });
    expect(h.after(INTERVAL)).toEqual(NOTHING);
    disks({ sda: [10, 5_000], sdb: [9_000, 100] });
    adapters({ eth0: [500, 0], enp3s0: [2_500, 2_000] });
    expect(h.after(INTERVAL)).toEqual({
      diskReadBytesPerS: 1_024,
      diskWrittenBytesPerS: 0,
      netReceivedBytesPerS: 200,
      netSentBytesPerS: 0,
    });
  });

  test("a small growth of a very large counter is told exactly", () => {
    hardware("block/sda", "class/net/eth0", "class/net/enp3s0");
    const large = 2n ** 63n;
    disks({ sda: [large, large] });
    adapters({ eth0: [large, 0], enp3s0: [large + 1n, 0] });
    const h = setup();
    h.read();
    disks({ sda: [large + 10n, large + 1n] });
    adapters({ eth0: [large + 5n, 0], enp3s0: [large + 11n, 0] });
    expect(h.after(INTERVAL)).toEqual({
      diskReadBytesPerS: 1_024,
      diskWrittenBytesPerS: 102.4,
      netReceivedBytesPerS: 3,
      netSentBytesPerS: 0,
    });
  });

  test("no rate when a disk or an adapter came or went", () => {
    hardware("block/sda", "block/sdb", "class/net/eth0", "class/net/enp3s0");
    disks({ sda: [100, 100] });
    adapters({ eth0: [100, 100], enp3s0: [100, 100] });
    const h = setup();
    h.read();
    // sdb is counted from the first read that names it.
    disks({ sda: [200, 200], sdb: [9_000, 9_000] });
    adapters({ eth0: [9_000, 9_000] });
    expect(h.after(INTERVAL)).toEqual(NOTHING);
    disks({ sda: [300, 200], sdb: [9_100, 9_000] });
    expect(h.after(INTERVAL)).toEqual({
      diskReadBytesPerS: (200 * 512) / 5,
      diskWrittenBytesPerS: 0,
      netReceivedBytesPerS: 0,
      netSentBytesPerS: 0,
    });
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

  test("a file whose last line has no end was cut, and does not change what the next rate counts from", () => {
    hardware("block/sda", "class/net/eth0");
    disks({ sda: [0, 0] });
    adapters({ eth0: [0, 0] });
    const h = setup();
    h.read();
    // Whole but for its end: the last number may have had more digits.
    put("proc/diskstats", "   8 0 sda 1 2 50 3 4 5 50");
    put("proc/net/dev", "  eth0:500 0 0 0 0 0 0 0 500");
    expect(h.after(INTERVAL)).toEqual(NOTHING);
    disks({ sda: [20, 0] });
    adapters({ eth0: [100, 0] });
    expect(h.after(INTERVAL)).toEqual({
      diskReadBytesPerS: 1_024,
      diskWrittenBytesPerS: 0,
      netReceivedBytesPerS: 10,
      netSentBytesPerS: 0,
    });
  });

  test("a file is read up to a bound; one that reaches it says nothing", () => {
    hardware("class/net/eth0");
    const LINE = "eth0:0 0 0 0 0 0 0 0 0\n";
    const ofSize = (bytes: number) => put("proc/net/dev", LINE + "\n".padStart(bytes - LINE.length, " "));
    ofSize(1024 * 1024 - 1);
    const h = setup();
    h.read();
    expect(h.after(INTERVAL).netReceivedBytesPerS).toBe(0);
    ofSize(1024 * 1024);
    expect(h.after(INTERVAL).netReceivedBytesPerS).toBeNull();
  });

  test("a name that went away is no reason to look them up again, a new one is", () => {
    hardware("class/net/eth0");
    adapters({ eth0: [0, 0], veth1a2b3c: [0, 0] });
    const h = setup();
    h.read();
    // Only a look would notice this.
    rmSync(join(root, "sys/class/net/eth0"), { recursive: true });
    adapters({ eth0: [500, 0] });
    expect(h.after(INTERVAL).netReceivedBytesPerS).toBe(100);
    adapters({ eth0: [1_000, 0], docker0: [0, 0] });
    expect(h.after(INTERVAL).netReceivedBytesPerS).toBeNull();
    expect(h.after(INTERVAL).netReceivedBytesPerS).toBeNull();
  });

  test("which names have a device is looked up at most once a minute while they stay the same", () => {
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

describe("what is counted", () => {
  test("the mount table and all filesystems are one read; whole, incomplete or failed by what came", async () => {
    const room = { bsize: 4096, blocks: 1000, bfree: 400, bavail: 300 };
    const ledger = createHostReadsLedger();
    let broken: string[] = [];
    let asked = 0;
    const read = createVolumeReader({
      procRoot: root,
      ledger,
      statfs: async (mount) => {
        asked++;
        if (broken.includes(mount)) throw new Error("input/output error");
        return room;
      },
    });
    const volumes = () => ledger.of("volumes");
    put("self/mounts", table(mountLine("/dev/sda2", "/"), mountLine("/dev/sdb1", "/data")));
    await read(T0);
    expect(asked).toBe(2);
    expect(volumes()).toMatchObject({ times: 1, failures: 0, open: 0, lastOutcome: "whole" });
    broken = ["/data"];
    await read(T0);
    expect(volumes()).toMatchObject({ times: 2, failures: 0, lastOutcome: "part" });
    broken = ["/", "/data"];
    await read(T0);
    expect(volumes()).toMatchObject({ times: 3, failures: 1, lastOutcome: "failed" });
    // No filesystem that counts is an answer.
    put("self/mounts", table(mountLine("tmpfs", "/", "tmpfs")));
    await read(T0);
    expect(volumes()).toMatchObject({ times: 4, failures: 1, lastOutcome: "whole" });
    rmSync(join(root, "self/mounts"));
    expect(await read(T0)).toBeNull();
    expect(volumes()).toMatchObject({ times: 5, failures: 2, open: 0, lastOutcome: "failed" });
  });

  /** Two disks on a reader whose limits come when the test says so; those in hangs answer when they are let go. */
  function hanging(...hangs: string[]) {
    let clockMs = 0;
    const ledger = createHostReadsLedger({ now: () => T0 + clockMs, clock: () => clockMs });
    let ends = 0;
    ledger.whenOneEnds(() => {
      ends++;
    });
    const room = { bsize: 4096, blocks: 1000, bfree: 400, bavail: 300 };
    const stuck = new Map<string, { answer: () => void; fail: () => void }>();
    const limits = new Map<number, () => void>();
    let asked = 0;
    let next = 0;
    const read = createVolumeReader({
      procRoot: root,
      ledger,
      statfs: (mount) => {
        asked++;
        if (!hangs.includes(mount)) return Promise.resolve(room);
        return new Promise((resolve, reject) => {
          stuck.set(mount, { answer: () => resolve(room), fail: () => reject(new Error("input/output error")) });
        });
      },
      setTimer: (fn) => {
        limits.set(++next, fn);
        return next;
      },
      clearTimer: (id) => void limits.delete(id as number),
    });
    put("self/mounts", table(mountLine("/dev/sda2", "/"), mountLine("/dev/sdb1", "/data")));
    return {
      stuck,
      volumes: () => ledger.of("volumes"),
      ends: () => ends,
      read: async (atMs: number) => {
        clockMs = atMs;
        return (await read(T0 + atMs))!.list.map(({ mount }) => mount);
      },
      /** The first read: it is given up at its limit, two seconds after it began. */
      async giveUp() {
        const reading = read(T0);
        while (asked < 2 || limits.size !== hangs.length) await Bun.sleep(1);
        expect(ledger.of("volumes")).toMatchObject({ times: 0, open: 1 });
        clockMs = 2_000;
        for (const limit of [...limits.values()]) limit();
        return (await reading)!.list.map(({ mount }) => mount);
      },
      async letGo(mount: string, how: "answer" | "fail") {
        hangs.splice(hangs.indexOf(mount), 1);
        stuck.get(mount)![how]();
        for (let i = 0; i < 20; i++) await new Promise((resolve) => setTimeout(resolve, 0));
      },
    };
  }

  test.each(["answer", "fail"] as const)("a disk that hangs makes its read incomplete after the limit, and holds it open until it comes back: %s", async (how) => {
    const h = hanging("/data");
    expect(await h.giveUp()).toEqual(["/"]);
    // Counted at the limit, with its time and what it brought.
    const counted = { times: 1, failures: 0, totalMs: 2_000, longestMs: 2_000, lastAtMs: T0 + 2_000, lastOutcome: "part" };
    expect(h.volumes()).toMatchObject({ ...counted, open: 1 });
    expect(h.ends()).toBe(0);
    // The next one is not held up by it, and ends by itself.
    expect(await h.read(MINUTE)).toEqual(["/"]);
    const both = { ...counted, times: 2, lastAtMs: T0 + MINUTE };
    expect(h.volumes()).toMatchObject({ ...both, open: 1 });
    expect(h.ends()).toBe(1);
    // It ends once, and is not counted again.
    await h.letGo("/data", how);
    expect(h.volumes()).toMatchObject({ ...both, open: 0 });
    expect(h.ends()).toBe(2);
    expect(await h.read(2 * MINUTE)).toEqual(["/", "/data"]);
    expect(h.volumes()).toMatchObject({ times: 3, failures: 0, open: 0, lastOutcome: "whole" });
  });

  test("of two that hang the read is open until both have come back; it failed at the limit", async () => {
    const h = hanging("/", "/data");
    expect(await h.giveUp()).toEqual([]);
    expect(h.volumes()).toMatchObject({ times: 1, failures: 1, open: 1, lastOutcome: "failed" });
    await h.letGo("/data", "answer");
    expect(h.volumes()).toMatchObject({ times: 1, open: 1 });
    await h.letGo("/", "answer");
    expect(h.volumes()).toMatchObject({ times: 1, failures: 1, open: 0, lastOutcome: "failed" });
    expect(h.ends()).toBe(1);
  });

  test("both files of counters are one read; without one it is incomplete, without both it has failed", () => {
    const ledger = createHostReadsLedger();
    const read = createFlowReader({ procRoot: join(root, "proc"), sysRoot: join(root, "sys"), intervalMs: 5_000, ledger });
    const flows = () => ledger.of("flows");
    put("proc/diskstats", "   8      0 sda 1 2 3 4 5 6 7 8 9 10 11\n");
    put("proc/net/dev", "eth0:1 2 3 4 5 6 7 8 9\n");
    // The first read has no rate, but it is a whole one.
    read();
    expect(flows()).toMatchObject({ times: 1, failures: 0, lastOutcome: "whole" });
    rmSync(join(root, "proc/net/dev"));
    read();
    expect(flows()).toMatchObject({ times: 2, failures: 0, lastOutcome: "part" });
    rmSync(join(root, "proc/diskstats"));
    read();
    expect(flows()).toMatchObject({ times: 3, failures: 1, open: 0, lastOutcome: "failed" });
  });
});
