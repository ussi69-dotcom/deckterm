import { Database } from "bun:sqlite";
import { afterAll, afterEach, describe, expect, test } from "bun:test";
import { chmodSync, mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  checkDatabase,
  checkFreeSpace,
  checkHelper,
  checkStateFolder,
  checkTmuxServer,
  createHealthMonitor,
  healthDoctorCheck,
  summarizeHealth,
  type HealthCheck,
} from "./services/health-checks";
import { createHostReadsLedger } from "./services/host-monitor-reads";
import { setHostReadsLedger } from "./services/host-read-counter";
import { askTmuxServerVersion } from "./tmux-version";

// Part A of the operator-visibility work (audit of 11 December, item R2):
// each check failing in turn, each bounded in time, and the cached monitor.

const root = mkdtempSync(join(tmpdir(), "dk-health-unit-"));
afterEach(() => setHostReadsLedger(null));
afterAll(() => {
  try {
    chmodSync(join(root, "locked"), 0o700);
  } catch {
    // not made
  }
  rmSync(root, { recursive: true, force: true });
});

function makeDb(name: string): string {
  const path = join(root, name);
  const db = new Database(path);
  db.exec("PRAGMA journal_mode = WAL");
  db.exec(
    "CREATE TABLE user_settings (user_id TEXT NOT NULL, key TEXT NOT NULL, value_json TEXT NOT NULL, updated_at TEXT NOT NULL, PRIMARY KEY (user_id, key))",
  );
  db.close();
  return path;
}

describe("database", () => {
  test("a database that answers and accepts a write is ok, and the probe keeps nothing", () => {
    const db = new Database(makeDb("ok.db"));
    db.exec("PRAGMA busy_timeout = 5000");
    expect(checkDatabase(db).state).toBe("ok");
    expect(db.query("SELECT COUNT(*) AS n FROM user_settings").get()).toEqual({ n: 0 });
    // The connection's own busy wait is put back.
    expect(db.query("PRAGMA busy_timeout").get()).toEqual({ timeout: 5000 });
    db.close();
  });

  test("a database that cannot be written is failing", () => {
    const path = makeDb("readonly.db");
    const db = new Database(path, { readonly: true });
    const check = checkDatabase(db);
    expect(check.state).toBe("failing");
    expect(check.detail).toContain("cannot be written");
    db.close();
  });

  test("a closed database is failing", () => {
    const db = new Database(makeDb("closed.db"));
    db.close();
    expect(checkDatabase(db).state).toBe("failing");
  });

  test("another writer holding the database is degraded after the short wait, not a hang", () => {
    const path = makeDb("busy.db");
    const holder = new Database(path);
    holder.exec("BEGIN IMMEDIATE");
    holder.exec("INSERT INTO user_settings VALUES ('h', 'k', 'null', '')");
    const db = new Database(path);
    db.exec("PRAGMA busy_timeout = 5000");
    const started = Date.now();
    const check = checkDatabase(db, 100);
    expect(Date.now() - started).toBeLessThan(2000);
    expect(check.state).toBe("degraded");
    expect(check.detail).toContain("busy");
    expect(db.query("PRAGMA busy_timeout").get()).toEqual({ timeout: 5000 });
    holder.exec("ROLLBACK");
    holder.close();
    db.close();
  });

  test("not opened in this process yet: skipped", () => {
    expect(checkDatabase(null).state).toBe("skipped");
  });
});

describe("state folder and free space", () => {
  test("a writable state folder is ok", async () => {
    expect((await checkStateFolder(root)).state).toBe("ok");
  });

  test("a state folder that cannot be written is failing", async () => {
    const locked = join(root, "locked");
    mkdirSync(locked);
    chmodSync(locked, 0o500);
    try {
      const check = await checkStateFolder(locked);
      expect(check.state).toBe("failing");
      expect(check.detail).toContain("cannot be written");
    } finally {
      chmodSync(locked, 0o700);
    }
  });

  test("a missing state folder is failing", async () => {
    expect((await checkStateFolder(join(root, "missing"))).state).toBe("failing");
  });

  test("free space below the floor is degraded, above it ok, floor 0 skipped", async () => {
    const read = async () => ({ bavail: 100, bsize: 1024 * 1024 });
    expect((await checkFreeSpace(root, 512, { read })).state).toBe("degraded");
    expect((await checkFreeSpace(root, 50, { read })).state).toBe("ok");
    expect((await checkFreeSpace(root, 0, { read })).state).toBe("skipped");
    const check = await checkFreeSpace(root, 512, { read });
    expect(check.detail).toContain("100 MiB free");
    // The real file system answers.
    expect((await checkFreeSpace(root, 1)).state).toBe("ok");
  });

  test("a free-space read that hangs gives up within its limit (degraded)", async () => {
    const started = Date.now();
    const check = await checkFreeSpace(root, 512, {
      timeoutMs: 100,
      read: () => new Promise(() => {}),
    });
    expect(Date.now() - started).toBeLessThan(1000);
    expect(check.state).toBe("degraded");
  });
});

describe("tmux", () => {
  test("a tmux server that does not answer in time is degraded (never failing: no release change fixes it), within the limit", async () => {
    const started = Date.now();
    const check = await checkTmuxServer(true, () => new Promise(() => {}), 150);
    expect(Date.now() - started).toBeLessThan(1500);
    expect(check.state).toBe("degraded");
    expect(check.detail).toContain("did not answer within 150 ms");
  });

  test("answers: ok; no server yet: ok; an unreachable socket and no tmux: degraded; backend off: skipped", async () => {
    expect((await checkTmuxServer(true, async () => ({ status: "answered", version: "3.8" }))).state).toBe("ok");
    expect((await checkTmuxServer(true, async () => ({ status: "none" }))).state).toBe("ok");
    expect((await checkTmuxServer(true, async () => ({ status: "unreachable" }))).state).toBe("degraded");
    expect((await checkTmuxServer(true, async () => ({ status: "missing_client" }))).state).toBe("degraded");
    expect((await checkTmuxServer(false, async () => ({ status: "none" }))).state).toBe("skipped");
  });

  test("the real ask: no socket file means no server, and nothing is started", async () => {
    const binary = Bun.which("tmux");
    if (!binary) return;
    const check = await checkTmuxServer(true, (timeoutMs) =>
      askTmuxServerVersion({
        binary,
        socketPath: join(root, "no-such.sock"),
        env: { PATH: process.env.PATH },
        timeoutMs,
      }),
    );
    expect(check.state).toBe("ok");
    expect(check.detail).toContain("no tmux server is running yet");
  });
});

describe("root helper (per-user isolation)", () => {
  test("missing or the wrong protocol is failing; differing files degraded; fits ok; isolation off skipped", async () => {
    expect((await checkHelper(true, async () => ({ kind: "missing" }))).state).toBe("failing");
    expect(
      (await checkHelper(true, async () => ({ kind: "wrong_protocol", protocol: 2, required: 3, reason: "broker_too_old" }))).state,
    ).toBe("failing");
    expect(
      (await checkHelper(true, async () => ({ kind: "files_differ", protocol: 3, required: 3, differing: ["deckterm-broker"] }))).state,
    ).toBe("degraded");
    expect((await checkHelper(true, async () => ({ kind: "fits", protocol: 3, required: 3 }))).state).toBe("ok");
    expect((await checkHelper(false, async () => ({ kind: "missing" }))).state).toBe("skipped");
  });

  test("a helper that does not answer in time is failing, within the limit", async () => {
    const started = Date.now();
    const check = await checkHelper(true, () => new Promise(() => {}), 120);
    expect(Date.now() - started).toBeLessThan(1000);
    expect(check.state).toBe("failing");
  });
});

describe("summary, monitor and the Setup doctor line", () => {
  const ok = (id: HealthCheck["id"]): HealthCheck => ({ id, state: "ok", detail: "fine" });

  test("the worst state wins; skipped counts as ok", () => {
    expect(summarizeHealth([ok("database"), { id: "tmux", state: "skipped", detail: "" }])).toBe("ok");
    expect(summarizeHealth([ok("database"), { id: "disk-space", state: "degraded", detail: "" }])).toBe("degraded");
    expect(
      summarizeHealth([
        { id: "disk-space", state: "degraded", detail: "" },
        { id: "database", state: "failing", detail: "" },
      ]),
    ).toBe("failing");
  });

  test("one run is shared and kept for the cache time", async () => {
    let runs = 0;
    let now = 1_000;
    const monitor = createHealthMonitor({
      run: async () => {
        runs++;
        await Bun.sleep(20);
        return [ok("database")];
      },
      cacheMs: 5_000,
      now: () => now,
      log: { error() {}, warn() {}, info() {} },
    });
    const [a, b] = await Promise.all([monitor.get(), monitor.get()]);
    expect(runs).toBe(1);
    expect(a).toBe(b);
    now += 4_000;
    await monitor.get();
    expect(runs).toBe(1);
    now += 2_000;
    await monitor.get();
    expect(runs).toBe(2);
  });

  test("the host monitor counts each real run once, and a shared answer never", async () => {
    const ledger = createHostReadsLedger();
    setHostReadsLedger(ledger);
    let now = 0;
    let broken = false;
    const fault: HealthCheck = { id: "disk-space", state: "failing", detail: "d" };
    const monitor = createHealthMonitor({
      run: async () => {
        await Bun.sleep(1);
        if (broken) throw new Error("no checks");
        return [fault];
      },
      cacheMs: 5_000,
      now: () => now,
      log: { error() {}, warn() {}, info() {} },
    });
    const both = Promise.all([monitor.get(), monitor.get()]);
    expect(ledger.of("self-check")).toMatchObject({ times: 0, open: 1 });
    // A check that finds a fault has read: the run did not fail.
    expect((await both)[0]).toMatchObject({ status: "failing", checks: [fault] });
    await monitor.get();
    expect(ledger.of("self-check")).toMatchObject({ times: 1, failures: 0, open: 0, lastOutcome: "whole" });
    now += 6_000;
    broken = true;
    await expect(monitor.get()).rejects.toThrow("no checks");
    expect(ledger.of("self-check")).toMatchObject({ times: 2, failures: 1, open: 0 });
  });

  test("the result is stored in the very step in which the run ends, counted or not", async () => {
    for (const ledger of [null, createHostReadsLedger()]) {
      setHostReadsLedger(ledger);
      let now = 1_000;
      const monitor = createHealthMonitor({
        run: () => Promise.resolve([ok("database")]),
        now: () => now,
        log: { error() {}, warn() {}, info() {} },
      });
      const asked = monitor.get();
      // The clock goes on right after that step.
      queueMicrotask(() => (now = 1_010));
      expect((await asked).checkedAt).toBe(1_000);
      expect(now).toBe(1_010);
    }
  });

  test("each change of a check's state is logged once", async () => {
    const lines: string[] = [];
    let state: HealthCheck["state"] = "ok";
    let now = 0;
    const monitor = createHealthMonitor({
      run: async () => [{ id: "state-folder", state, detail: "d" }],
      cacheMs: 0,
      now: () => (now += 1),
      log: {
        error: (l) => lines.push(`E ${l}`),
        warn: (l) => lines.push(`W ${l}`),
        info: (l) => lines.push(`I ${l}`),
      },
    });
    await monitor.get();
    state = "failing";
    await monitor.get();
    await monitor.get();
    state = "ok";
    await monitor.get();
    expect(lines).toEqual([
      "E [health] state-folder failing: d",
      "I [health] state-folder ok again: d",
    ]);
  });

  test("the doctor line names what is wrong; the health answer does not (see health-route.test.ts)", () => {
    const line = healthDoctorCheck({
      status: "failing",
      checkedAt: 0,
      checks: [
        ok("database"),
        { id: "state-folder", state: "failing", detail: "the state folder cannot be written: EACCES" },
        { id: "disk-space", state: "degraded", detail: "100 MiB free" },
      ],
    });
    expect(line.id).toBe("server-health");
    expect(line.status).toBe("failed");
    expect(line.message).toBe(
      "state-folder failing: the state folder cannot be written: EACCES; disk-space degraded: 100 MiB free",
    );
    expect(healthDoctorCheck({ status: "ok", checkedAt: 0, checks: [ok("database"), ok("tmux")] })).toMatchObject({
      status: "ok",
      message: "server checks pass: database, tmux",
    });
  });
});
