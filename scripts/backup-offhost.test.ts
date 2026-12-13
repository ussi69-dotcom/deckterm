import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

// The off-host copy runs from systemd after the nightly backup. Here a fake
// `ssh` runs the remote command locally inside a fake remote home, so the
// whole script (local verify, upload, remote hash check, publish, prune) runs
// without a network.

const script = resolve(import.meta.dir, "backup-offhost.sh");
const backupTool = resolve(import.meta.dir, "backup-state.ts");
const restoreTool = resolve(import.meta.dir, "restore-state.ts");
const bun = process.execPath;

let root: string;
let stateDir: string;
let remoteHome: string;
let binDir: string;

function makeBackup(): string {
  const result = Bun.spawnSync([bun, backupTool], {
    cwd: root, // never the repository: Bun would load its .env
    env: { PATH: process.env.PATH ?? "/usr/bin:/bin", HOME: root, DECKTERM_STATE_DIR: stateDir },
  });
  if (result.exitCode !== 0) throw new Error(result.stderr.toString());
  return result.stdout.toString().trim();
}

function run(env: Record<string, string> = {}) {
  const result = Bun.spawnSync(["bash", script], {
    cwd: root,
    env: {
      PATH: `${binDir}:${process.env.PATH ?? "/usr/bin:/bin"}`,
      HOME: root,
      BUN_BIN: bun,
      FAKE_REMOTE_HOME: remoteHome,
      DECKTERM_STATE_DIR: stateDir,
      DECKTERM_OFFHOST_TARGET: "fake-host:offhost/deckterm",
      DECKTERM_RESTORE_TOOL: restoreTool,
      ...env,
    },
  });
  return {
    code: result.exitCode,
    out: result.stdout.toString(),
    err: result.stderr.toString(),
  };
}

function remoteDir(): string {
  return join(remoteHome, "offhost/deckterm");
}

function remoteFiles(): string[] {
  return existsSync(remoteDir()) ? readdirSync(remoteDir()).sort() : [];
}

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "deckterm-offhost-"));
  stateDir = join(root, "state");
  remoteHome = join(root, "remote-home");
  binDir = join(root, "bin");
  mkdirSync(stateDir, { mode: 0o700 });
  mkdirSync(remoteHome, { mode: 0o700 });
  mkdirSync(binDir);
  const db = new Database(join(stateDir, "deckterm.db"));
  db.run("CREATE TABLE t (v TEXT)");
  db.run("INSERT INTO t VALUES ('hello')");
  db.close();
  // Fake ssh: the last argument is the remote command, run in the fake home.
  // FAKE_CORRUPT_UPLOAD=1 appends a byte to every upload, as a broken link would.
  writeFileSync(
    join(binDir, "ssh"),
    [
      "#!/usr/bin/env bash",
      'for last; do :; done',
      'cd "$FAKE_REMOTE_HOME" || exit 255',
      'if [[ "${FAKE_CORRUPT_UPLOAD:-}" == 1 && "$last" == *".incoming-"* && "$last" == *"cat >"* ]]; then',
      '  { cat; printf x; } | bash -c "$last"; exit',
      "fi",
      'exec bash -c "$last"',
      "",
    ].join("\n"),
  );
  chmodSync(join(binDir, "ssh"), 0o755);
});

afterEach(() => {
  rmSync(root, { recursive: true, force: true });
});

describe("backup-offhost.sh", () => {
  test("copies the newest set, verifies it remotely and publishes it privately", () => {
    makeBackup();
    Bun.sleepSync(1100);
    const newest = makeBackup();
    const id = newest.match(/deckterm-(\d{8}T\d{6}Z)\.db$/)![1];
    const result = run();
    expect(result.err).toBe("");
    expect(result.code).toBe(0);
    expect(remoteFiles()).toEqual([
      `deckterm-${id}.db`,
      `deckterm-${id}.manifest.json`,
    ]);
    for (const name of remoteFiles()) {
      const local = readFileSync(join(stateDir, "backups", name));
      expect(readFileSync(join(remoteDir(), name)).equals(local)).toBe(true);
      expect(statSync(join(remoteDir(), name)).mode & 0o777).toBe(0o600);
    }
    expect(statSync(remoteDir()).mode & 0o777).toBe(0o700);
    // The copy is a complete, restorable set on its own.
    const verify = Bun.spawnSync(
      [bun, restoreTool, "verify", join(remoteDir(), `deckterm-${id}.manifest.json`)],
      { cwd: root, env: { PATH: process.env.PATH ?? "/usr/bin:/bin", HOME: root } },
    );
    expect(verify.exitCode).toBe(0);
  });

  test("keeps only the newest sets remotely and leaves other files alone", () => {
    mkdirSync(remoteDir(), { recursive: true, mode: 0o700 });
    for (const old of ["20200101T000000Z", "20200102T000000Z", "20200103T000000Z"]) {
      writeFileSync(join(remoteDir(), `deckterm-${old}.db`), "old");
      writeFileSync(join(remoteDir(), `deckterm-${old}.manifest.json`), "{}");
    }
    writeFileSync(join(remoteDir(), "deckterm-20200101T000000Z.audit-anchor.log"), "a");
    writeFileSync(join(remoteDir(), "notes.txt"), "keep me");
    const newest = makeBackup();
    const id = newest.match(/deckterm-(\d{8}T\d{6}Z)\.db$/)![1];
    const result = run({ DECKTERM_OFFHOST_KEEP: "2" });
    expect(result.code).toBe(0);
    expect(remoteFiles()).toEqual([
      "deckterm-20200103T000000Z.db",
      "deckterm-20200103T000000Z.manifest.json",
      `deckterm-${id}.db`,
      `deckterm-${id}.manifest.json`,
      "notes.txt",
    ]);
  });

  test("refuses a damaged local set and publishes nothing", () => {
    const newest = makeBackup();
    writeFileSync(newest, Buffer.concat([readFileSync(newest), Buffer.from("x")]));
    const result = run();
    expect(result.code).not.toBe(0);
    expect(remoteFiles().filter((n) => n.startsWith("deckterm-"))).toEqual([]);
  });

  test("refuses an upload whose remote hash differs and publishes no manifest", () => {
    makeBackup();
    const result = run({ FAKE_CORRUPT_UPLOAD: "1" });
    expect(result.code).not.toBe(0);
    expect(result.err).toContain("hash");
    expect(remoteFiles().filter((n) => n.endsWith(".manifest.json"))).toEqual([]);
    expect(remoteFiles().filter((n) => n.startsWith(".incoming-"))).toEqual([]);
  });


  test.each([
    ["no target", { DECKTERM_OFFHOST_TARGET: "" }],
    ["absolute folder", { DECKTERM_OFFHOST_TARGET: "fake-host:/tmp/x" }],
    ["parent folder", { DECKTERM_OFFHOST_TARGET: "fake-host:a/../b" }],
    ["shell characters", { DECKTERM_OFFHOST_TARGET: "fake-host:a;rm -rf b" }],
    ["option-like host", { DECKTERM_OFFHOST_TARGET: "-oProxyCommand=x:a" }],
    ["bad keep", { DECKTERM_OFFHOST_KEEP: "0" }],
  ])("refuses %s", (_name, env) => {
    makeBackup();
    const result = run(env);
    expect(result.code).not.toBe(0);
    expect(existsSync(remoteDir())).toBe(false);
  });

  test("refuses to run while another copy holds the lock", async () => {
    makeBackup();
    const holder = Bun.spawn(["flock", join(stateDir, "backups", ".offhost-copy.lock"), "sleep", "10"]);
    try {
      await Bun.sleep(300);
      const result = run();
      expect(result.code).not.toBe(0);
      expect(result.err).toContain("another off-host copy");
      expect(remoteFiles().filter((n) => n.startsWith("deckterm-"))).toEqual([]);
    } finally {
      holder.kill();
    }
  });

  test("leaves another run's temporary files alone", () => {
    mkdirSync(remoteDir(), { recursive: true, mode: 0o700 });
    writeFileSync(join(remoteDir(), ".incoming-other-run-deckterm-x.db"), "other");
    makeBackup();
    expect(run({ FAKE_CORRUPT_UPLOAD: "1" }).code).not.toBe(0);
    expect(remoteFiles().filter((n) => n.startsWith(".incoming-"))).toEqual([
      ".incoming-other-run-deckterm-x.db",
    ]);
  });

  test("fails when there is no backup at all", () => {
    mkdirSync(join(stateDir, "backups"), { mode: 0o700 });
    const result = run();
    expect(result.code).not.toBe(0);
    expect(result.err).toContain("no backup");
  });
});
