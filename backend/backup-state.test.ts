import { afterEach, describe, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  acquireBackupLock,
  keepFromSettingsFile,
  runBackup,
  verifyBackup,
} from "../scripts/backup-state";

const tempDirs: string[] = [];

function fixture(prefix = "deckterm-backup-test-"): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  chmodSync(dir, 0o700);
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  for (const dir of tempDirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true });
  }
});

function createStateDb(stateDir: string): Database {
  const db = new Database(join(stateDir, "deckterm.db"));
  db.exec("PRAGMA journal_mode = WAL");
  db.exec("CREATE TABLE widgets (id INTEGER PRIMARY KEY, name TEXT NOT NULL)");
  db.exec(
    "CREATE TABLE counters (id INTEGER PRIMARY KEY, value INTEGER NOT NULL)",
  );
  db.exec("INSERT INTO widgets (name) VALUES ('alpha'), ('beta'), ('gamma')");
  db.exec("INSERT INTO counters (value) VALUES (1), (2)");
  return db;
}

async function runBackupCli(
  home: string,
  args: string[],
  stateDir?: string,
  cwd = home,
  envFile?: string,
): Promise<{ exitCode: number; stdout: string; stderr: string }> {
  const env: Record<string, string | undefined> = {
    ...process.env,
    HOME: home,
  };
  delete env.DECKTERM_STATE_DIR;
  if (stateDir) env.DECKTERM_STATE_DIR = stateDir;
  const command = [process.execPath];
  if (envFile) command.push(`--env-file=${envFile}`);
  command.push(join(import.meta.dir, "../scripts/backup-state.ts"), ...args);
  const child = Bun.spawn(command, {
    cwd,
    env,
    stdout: "pipe",
    stderr: "pipe",
  });
  const [exitCode, stdout, stderr] = await Promise.all([
    child.exited,
    new Response(child.stdout).text(),
    new Response(child.stderr).text(),
  ]);
  return { exitCode, stdout, stderr };
}

test("standalone backup CLI still requires an explicit state directory", async () => {
  const home = fixture();
  const defaultState = join(home, ".deckterm");
  mkdirSync(defaultState, { mode: 0o700 });
  createStateDb(defaultState).close();

  const result = await runBackupCli(home, []);

  expect(result.exitCode).toBe(1);
  expect(result.stderr).toContain("DECKTERM_STATE_DIR must be set");
  expect(existsSync(join(defaultState, "backups"))).toBe(false);
});

test("deploy-only backup flag uses the server default while explicit state wins", async () => {
  const home = fixture();
  const defaultState = join(home, ".deckterm");
  mkdirSync(defaultState, { mode: 0o700 });
  createStateDb(defaultState).close();
  const unrelatedCwd = fixture();
  const unrelatedState = fixture();
  createStateDb(unrelatedState).close();
  writeFileSync(
    join(unrelatedCwd, ".env"),
    `DECKTERM_STATE_DIR=${unrelatedState}\n`,
    { mode: 0o600 },
  );
  const legacyProductionEnv = join(home, "prod.env");
  writeFileSync(legacyProductionEnv, "TMUX_BACKEND=1\n", { mode: 0o600 });

  const fallback = await runBackupCli(
    home,
    ["--use-server-state-default"],
    undefined,
    unrelatedCwd,
    legacyProductionEnv,
  );
  expect(fallback.exitCode).toBe(0);
  expect(fallback.stdout.trim()).toStartWith(join(defaultState, "backups"));
  expect(existsSync(join(unrelatedState, "backups"))).toBe(false);

  const explicitState = fixture();
  createStateDb(explicitState).close();
  const explicit = await runBackupCli(
    home,
    ["--use-server-state-default"],
    explicitState,
  );
  expect(explicit.exitCode).toBe(0);
  expect(explicit.stdout.trim()).toStartWith(join(explicitState, "backups"));
});

test("runBackup publishes a private, integrity-checked version-2 set", async () => {
  const stateDir = fixture();
  createStateDb(stateDir).close();

  const result = await runBackup({
    stateDir,
    now: new Date("2026-07-04T03:15:00Z"),
  });
  const verified = verifyBackup(result.manifestPath);

  expect(result.backupPath).toContain("20260704T031500Z");
  expect(verified.databasePath).toBe(result.backupPath);
  expect(verified.manifest).toMatchObject({
    version: 2,
    backupId: "20260704T031500Z",
    source: { fileName: "deckterm.db" },
    database: {
      fileName: "deckterm-20260704T031500Z.db",
      integrityCheck: "ok",
    },
    auditAnchor: null,
  });

  const backupDb = new Database(result.backupPath, { readonly: true });
  expect(backupDb.query("SELECT name FROM widgets ORDER BY id").all()).toEqual([
    { name: "alpha" },
    { name: "beta" },
    { name: "gamma" },
  ]);
  backupDb.close();

  expect(statSync(join(stateDir, "backups")).mode & 0o777).toBe(0o700);
  expect(statSync(result.backupPath).mode & 0o777).toBe(0o600);
  expect(statSync(result.manifestPath).mode & 0o777).toBe(0o600);
  expect(
    readdirSync(join(stateDir, "backups")).filter((name) =>
      name.endsWith(".partial"),
    ),
  ).toEqual([]);
});

test("runBackup authenticates the copied audit anchor", async () => {
  const stateDir = fixture();
  createStateDb(stateDir).close();
  writeFileSync(
    join(stateDir, "audit-anchor.log"),
    "anchor-one\nanchor-two\n",
    {
      mode: 0o600,
    },
  );

  const result = await runBackup({
    stateDir,
    now: new Date("2026-07-04T03:15:00Z"),
  });
  const verified = verifyBackup(result.manifestPath);

  expect(verified.auditAnchorPath).toBe(result.anchorPath);
  expect(verified.manifest.auditAnchor?.bytes).toBe(22);
  expect(readFileSync(result.anchorPath!, "utf8")).toBe(
    "anchor-one\nanchor-two\n",
  );
  expect(statSync(result.anchorPath!).mode & 0o777).toBe(0o600);
});

test("retention prunes only complete verified sets after a successful backup", async () => {
  const stateDir = fixture();
  createStateDb(stateDir).close();
  const backupsDir = join(stateDir, "backups");
  mkdirSync(backupsDir, { mode: 0o700 });
  writeFileSync(join(backupsDir, "keep-me.txt"), "operator data", {
    mode: 0o600,
  });
  writeFileSync(
    join(backupsDir, "deckterm-20200101T000000Z.db"),
    "orphan without a manifest",
    { mode: 0o600 },
  );
  writeFileSync(
    join(backupsDir, "deckterm-20200102T000000Z.manifest.json"),
    "{broken",
    { mode: 0o600 },
  );

  const first = await runBackup({
    stateDir,
    keep: 2,
    now: new Date("2026-07-04T00:00:00Z"),
  });
  const second = await runBackup({
    stateDir,
    keep: 2,
    now: new Date("2026-07-04T00:01:00Z"),
  });
  const third = await runBackup({
    stateDir,
    keep: 2,
    now: new Date("2026-07-04T00:02:00Z"),
  });

  expect(existsSync(first.manifestPath)).toBe(false);
  expect(existsSync(first.backupPath)).toBe(false);
  expect(existsSync(second.manifestPath)).toBe(true);
  expect(existsSync(third.manifestPath)).toBe(true);
  expect(third.pruned).toEqual([first.manifestPath, first.backupPath]);
  expect(existsSync(join(backupsDir, "keep-me.txt"))).toBe(true);
  expect(existsSync(join(backupsDir, "deckterm-20200101T000000Z.db"))).toBe(
    true,
  );
  expect(
    existsSync(join(backupsDir, "deckterm-20200102T000000Z.manifest.json")),
  ).toBe(true);
});

test("runBackup includes committed WAL rows without stopping the writer", async () => {
  const stateDir = fixture();
  const live = createStateDb(stateDir);
  live.exec("INSERT INTO widgets (name) VALUES ('delta'), ('epsilon')");

  const result = await runBackup({
    stateDir,
    now: new Date("2026-07-04T03:15:00Z"),
  });
  const backup = new Database(result.backupPath, { readonly: true });
  expect(backup.query("SELECT name FROM widgets ORDER BY id").all()).toEqual([
    { name: "alpha" },
    { name: "beta" },
    { name: "gamma" },
    { name: "delta" },
    { name: "epsilon" },
  ]);
  backup.close();
  live.close();
});

test("a separate lifetime lock serializes backup jobs and releases cleanly", async () => {
  const stateDir = fixture();
  createStateDb(stateDir).close();
  const backupsDir = join(stateDir, "backups");
  mkdirSync(backupsDir, { mode: 0o700 });
  const lock = acquireBackupLock(backupsDir);
  try {
    await expect(
      runBackup({ stateDir, now: new Date("2026-07-04T03:15:00Z") }),
    ).rejects.toThrow(/Another DeckTerm backup/);
    expect(
      readdirSync(backupsDir).some((name) => name.endsWith(".manifest.json")),
    ).toBe(false);
  } finally {
    lock.release();
  }
  const result = await runBackup({
    stateDir,
    now: new Date("2026-07-04T03:15:00Z"),
  });
  expect(verifyBackup(result.manifestPath).manifest.backupId).toBe(
    "20260704T031500Z",
  );
});

test("verification detects database and anchor tampering", async () => {
  const stateDir = fixture();
  createStateDb(stateDir).close();
  writeFileSync(join(stateDir, "audit-anchor.log"), "anchor\n", {
    mode: 0o600,
  });

  const databaseSet = await runBackup({
    stateDir,
    now: new Date("2026-07-04T03:15:00Z"),
  });
  writeFileSync(databaseSet.backupPath, "not sqlite", { mode: 0o600 });
  expect(() => verifyBackup(databaseSet.manifestPath)).toThrow(
    /size mismatch|SHA-256/,
  );

  const anchorSet = await runBackup({
    stateDir,
    now: new Date("2026-07-04T03:16:00Z"),
  });
  writeFileSync(anchorSet.anchorPath!, "changed\n", { mode: 0o600 });
  expect(() => verifyBackup(anchorSet.manifestPath)).toThrow(
    /audit anchor.*mismatch/i,
  );
});

test("failed and colliding backups publish no false complete set", async () => {
  const stateDir = fixture();
  writeFileSync(join(stateDir, "deckterm.db"), "invalid sqlite", {
    mode: 0o600,
  });
  await expect(
    runBackup({ stateDir, now: new Date("2026-07-04T03:15:00Z") }),
  ).rejects.toThrow();
  const entries = readdirSync(join(stateDir, "backups"));
  expect(entries.some((name) => name.endsWith(".manifest.json"))).toBe(false);
  expect(entries.some((name) => name.endsWith(".partial"))).toBe(false);

  rmSync(join(stateDir, "deckterm.db"), { force: true });
  createStateDb(stateDir).close();
  const first = await runBackup({
    stateDir,
    now: new Date("2026-07-04T03:15:00Z"),
  });
  await expect(
    runBackup({ stateDir, now: new Date("2026-07-04T03:15:00Z") }),
  ).rejects.toThrow(/already exists/);
  expect(() => verifyBackup(first.manifestPath)).not.toThrow();
});

test("backup rejects missing and symlinked state entries", async () => {
  const missing = fixture();
  await expect(runBackup({ stateDir: missing })).rejects.toThrow(
    /deckterm\.db/,
  );

  const stateA = fixture();
  createStateDb(stateA).close();
  symlinkSync(fixture(), join(stateA, "backups"));
  await expect(runBackup({ stateDir: stateA })).rejects.toThrow(
    /real directory/,
  );

  const stateB = fixture();
  const realDbHome = fixture();
  createStateDb(realDbHome).close();
  symlinkSync(join(realDbHome, "deckterm.db"), join(stateB, "deckterm.db"));
  await expect(runBackup({ stateDir: stateB })).rejects.toThrow(/regular file/);

  const stateC = fixture();
  createStateDb(stateC).close();
  const anchorHome = fixture();
  writeFileSync(join(anchorHome, "anchor"), "anchor", { mode: 0o600 });
  symlinkSync(join(anchorHome, "anchor"), join(stateC, "audit-anchor.log"));
  await expect(runBackup({ stateDir: stateC })).rejects.toThrow(/regular file/);
});

// ── The number of sets to keep, through the wrapper ─────────────────────────
//
// Each case builds a scratch release (the wrapper, the backup tool, the
// settings-file reader and a package.json, plus the release's own settings
// file when the case has one), takes older sets in a scratch state folder
// and starts the wrapper once, with a clean environment. The wrapper names
// the release's settings file with --settings-file; a direct start of the
// tool without that option reads no settings file.

const repoRoot = join(import.meta.dir, "..");
const KEEP_LINE = "could not be read for DECKTERM_BACKUP_KEEP";
const NOTHING_DELETED = "no older backup set was deleted in this run";
const HOW_TO_WRITE = "the number alone on its line, with no comment after it";

function scratchRelease(
  settings: string | Buffer | null,
  opts: { reader?: boolean } = {},
): { release: string; stateDir: string; home: string; elsewhere: string } {
  const root = fixture("dk-keep-");
  const release = join(root, "release");
  mkdirSync(join(release, "scripts"), { recursive: true });
  mkdirSync(join(release, "backend"), { recursive: true });
  for (const name of ["backup-state.sh", "backup-state.ts"]) {
    writeFileSync(join(release, "scripts", name), readFileSync(join(repoRoot, "scripts", name)));
  }
  if (opts.reader !== false) {
    writeFileSync(join(release, "backend", "env-file.ts"), readFileSync(join(repoRoot, "backend", "env-file.ts")));
  }
  writeFileSync(join(release, "package.json"), '{"name":"scratch-release","type":"module"}\n');
  if (settings !== null) writeFileSync(join(release, ".env"), settings, { mode: 0o600 });
  const stateDir = join(root, "state");
  mkdirSync(stateDir, { mode: 0o700 });
  createStateDb(stateDir).close();
  const home = join(root, "home");
  mkdirSync(home, { mode: 0o700 });
  const elsewhere = join(root, "elsewhere");
  mkdirSync(elsewhere, { mode: 0o700 });
  return { release, stateDir, home, elsewhere };
}

/** Older complete sets, one a day from 1 January 2026. */
async function olderSets(stateDir: string, count: number): Promise<void> {
  for (let i = 0; i < count; i++) {
    await runBackup({ stateDir, keep: 1000, now: new Date(Date.UTC(2026, 0, 1 + i)) });
  }
}

function manifests(stateDir: string): string[] {
  return readdirSync(join(stateDir, "backups"))
    .filter((name) => name.endsWith(".manifest.json"))
    .sort();
}

function runWrapper(
  release: string,
  stateDir: string,
  home: string,
  cwd: string,
  extraEnv: Record<string, string> = {},
  args: string[] = [],
): { exitCode: number; stdout: string; stderr: string } {
  const r = Bun.spawnSync(["bash", join(release, "scripts", "backup-state.sh"), ...args], {
    cwd,
    env: {
      PATH: "/usr/bin:/bin",
      HOME: home,
      LANG: "C.UTF-8",
      TMPDIR: tmpdir(),
      BUN_BIN: process.execPath,
      DECKTERM_STATE_DIR: stateDir,
      ...extraEnv,
    },
    stdout: "pipe",
    stderr: "pipe",
  });
  return { exitCode: r.exitCode, stdout: r.stdout.toString(), stderr: r.stderr.toString() };
}

describe("the number of backup sets to keep", () => {
  test("a .env in the folder the backup is started in cannot lower it", async () => {
    const { release, stateDir, home } = scratchRelease("TMUX_BACKEND=1\n");
    await olderSets(stateDir, 3);
    const planted = fixture("dk-keep-planted-");
    writeFileSync(join(planted, ".env"), "DECKTERM_BACKUP_KEEP=1\n", { mode: 0o600 });

    const r = runWrapper(release, stateDir, home, planted);

    expect([r.exitCode, r.stderr]).toEqual([0, ""]);
    // The release's settings file names no number, so the default 7 keeps all four.
    expect(manifests(stateDir)).toHaveLength(4);
  });

  test("the release's own settings file sets it, also when the backup is started from another folder", async () => {
    const { release, stateDir, home, elsewhere } = scratchRelease("TMUX_BACKEND=1\nDECKTERM_BACKUP_KEEP=9\n");
    await olderSets(stateDir, 8);

    const r = runWrapper(release, stateDir, home, elsewhere);

    expect([r.exitCode, r.stderr]).toEqual([0, ""]);
    expect(r.stdout.trim()).toStartWith(join(stateDir, "backups"));
    expect(manifests(stateDir)).toHaveLength(9);
  });

  test("the environment wins over the settings file", async () => {
    const { release, stateDir, home, elsewhere } = scratchRelease("DECKTERM_BACKUP_KEEP=9\n");
    await olderSets(stateDir, 4);

    const r = runWrapper(release, stateDir, home, elsewhere, { DECKTERM_BACKUP_KEEP: "2" });

    expect([r.exitCode, r.stderr]).toEqual([0, ""]);
    expect(manifests(stateDir)).toHaveLength(2);
  });

  test("runBackup's keep option wins over the environment", async () => {
    const stateDir = fixture();
    createStateDb(stateDir).close();
    await olderSets(stateDir, 4);
    const before = process.env.DECKTERM_BACKUP_KEEP;
    process.env.DECKTERM_BACKUP_KEEP = "1";
    try {
      await runBackup({ stateDir, keep: 3 });
    } finally {
      if (before === undefined) delete process.env.DECKTERM_BACKUP_KEEP;
      else process.env.DECKTERM_BACKUP_KEEP = before;
    }
    expect(manifests(stateDir)).toHaveLength(3);
  });

  for (const [written, kept] of [["1", 1], ["3", 3], ["7", 7], ['"3"', 3], ["3 ", 3], ["3e0", 3]] as const) {
    test("a number from the settings file gets the same checks as one from the environment: " + written + " keeps " + kept, async () => {
      const { release, stateDir, home, elsewhere } = scratchRelease("DECKTERM_BACKUP_KEEP=" + written + "\n");
      await olderSets(stateDir, 7);

      const r = runWrapper(release, stateDir, home, elsewhere);

      expect([r.exitCode, r.stderr]).toEqual([0, ""]);
      expect(manifests(stateDir)).toHaveLength(kept);
    });
  }
  for (const [written, kept] of [["1", 1], ["7", 7]] as const) {
    test("an environment value " + written + " keeps " + kept, async () => {
      const { release, stateDir, home, elsewhere } = scratchRelease("TMUX_BACKEND=1\n");
      await olderSets(stateDir, 7);

      const r = runWrapper(release, stateDir, home, elsewhere, { DECKTERM_BACKUP_KEEP: written });

      expect([r.exitCode, r.stderr]).toEqual([0, ""]);
      expect(manifests(stateDir)).toHaveLength(kept);
    });
  }

  // A number that is not a whole number of at least 1 (0, a negative number,
  // a fraction) does not say clearly how many sets to keep: 0 most likely
  // meant "keep everything", so it must not be rounded up to 1. No older set
  // is deleted in that run, and one line says how to write the number,
  // without the value.
  const NOT_WHOLE = "is not a whole number of at least 1";
  const HOW_TO_WRITE_WHOLE = "write a whole number of at least 1";
  for (const written of ["0", "-1", "0.5", "7.5"]) {
    test("a settings file whose number is " + written + ": no older set is deleted, one line says how to write it", async () => {
      const { release, stateDir, home, elsewhere } = scratchRelease("DECKTERM_BACKUP_KEEP=" + written + "\n");
      await olderSets(stateDir, 8);

      const r = runWrapper(release, stateDir, home, elsewhere, {}, ["--json"]);

      expect(r.exitCode).toBe(0);
      expect((JSON.parse(r.stdout) as { pruned: unknown }).pruned).toEqual([]);
      const lines = r.stderr.trim().split("\n");
      expect(lines).toHaveLength(1);
      expect(lines[0]).toContain("in the settings file " + join(release, ".env") + " " + NOT_WHOLE);
      expect(lines[0]).toContain(NOTHING_DELETED);
      expect(lines[0]).toContain(HOW_TO_WRITE_WHOLE);
      expect(lines[0]!.split(join(release, ".env")).join("")).not.toContain(written);
      expect(manifests(stateDir)).toHaveLength(9);
    });
    test("an environment value " + written + ": no older set is deleted, one line says how to write it", async () => {
      // The environment comes first: the settings file's 3 plays no part.
      const { release, stateDir, home, elsewhere } = scratchRelease("DECKTERM_BACKUP_KEEP=3\n");
      await olderSets(stateDir, 8);

      const r = runWrapper(release, stateDir, home, elsewhere, { DECKTERM_BACKUP_KEEP: written }, ["--json"]);

      expect(r.exitCode).toBe(0);
      expect((JSON.parse(r.stdout) as { pruned: unknown }).pruned).toEqual([]);
      const lines = r.stderr.trim().split("\n");
      expect(lines).toHaveLength(1);
      expect(lines[0]).toContain("in the environment " + NOT_WHOLE);
      expect(lines[0]).toContain(NOTHING_DELETED);
      expect(lines[0]).toContain(HOW_TO_WRITE_WHOLE);
      expect(lines[0]).not.toContain(written);
      expect(manifests(stateDir)).toHaveLength(9);
    });
  }

  test("runBackup called without keep: an environment value 0 deletes nothing", async () => {
    const stateDir = fixture();
    createStateDb(stateDir).close();
    await olderSets(stateDir, 3);
    const before = process.env.DECKTERM_BACKUP_KEEP;
    process.env.DECKTERM_BACKUP_KEEP = "0";
    try {
      const result = await runBackup({ stateDir });
      expect(result.pruned).toEqual([]);
    } finally {
      if (before === undefined) delete process.env.DECKTERM_BACKUP_KEEP;
      else process.env.DECKTERM_BACKUP_KEEP = before;
    }
    expect(manifests(stateDir)).toHaveLength(4);
  });

  // A named settings file that exists but cannot be read or understood: no
  // older set is deleted in that run, and one line says so.
  const unusable: Array<{ name: string; settings: string | Buffer; reader?: boolean; reason: string }> = [
    { name: "unreadable", settings: "DECKTERM_BACKUP_KEEP=2\n", reason: "permission denied" },
    {
      name: "broken: it ends inside an unfinished quoted value",
      settings: "DECKTERM_BACKUP_KEEP=2\nOTHER='zq-hidden-value\n",
      reason: "unfinished",
    },
    {
      name: "broken: it is not UTF-8 text",
      settings: Buffer.concat([Buffer.from("DECKTERM_BACKUP_KEEP=2\nOTHER=zq-hidden-value"), Buffer.from([0xff, 0xfe]), Buffer.from("\n")]),
      reason: "not UTF-8",
    },
    {
      name: "unusable: the settings-file reader is not beside the backup tool",
      settings: "DECKTERM_BACKUP_KEEP=2\nOTHER=zq-hidden-value\n",
      reader: false,
      reason: "backend/env-file.ts",
    },
    {
      // Bun's own loader read the number with the backslash (not a number, so
      // the default 7 applied); the project's parser joins the lines and reads 1.
      name: "unclear: the number's line ends in a backslash",
      settings: "DECKTERM_BACKUP_KEEP=1\\\n",
      reason: "backslash",
    },
    {
      name: "unclear: another line ends in a backslash",
      settings: "OTHER=zq-hidden-value\\\nDECKTERM_BACKUP_KEEP=1\n",
      reason: "backslash",
    },
  ];
  for (const c of unusable) {
    test("a settings file that is " + c.name + ": no older set is deleted, one line says so, the backup runs", async () => {
      if (c.name === "unreadable" && process.getuid?.() === 0) return; // root reads a mode-000 file
      const { release, stateDir, home, elsewhere } = scratchRelease(c.settings, { reader: c.reader });
      if (c.name === "unreadable") chmodSync(join(release, ".env"), 0o000);
      await olderSets(stateDir, 8);

      const r = runWrapper(release, stateDir, home, elsewhere);

      expect(r.exitCode).toBe(0);
      expect(r.stdout.trim()).toStartWith(join(stateDir, "backups"));
      const lines = r.stderr.trim().split("\n");
      expect(lines).toHaveLength(1);
      expect(lines[0]).toContain(KEEP_LINE);
      expect(lines[0]).toContain(join(release, ".env"));
      expect(lines[0]).toContain(c.reason);
      expect(lines[0]).toContain(NOTHING_DELETED);
      expect(r.stderr).not.toContain("zq-hidden-value");
      // Eight older sets and the new one all stay.
      expect(manifests(stateDir)).toHaveLength(9);
    });
  }

  // In a release the settings file is a link to the shared one. A link whose
  // target is gone is not "nothing was set": something was meant to be read
  // there, so the run deletes nothing.
  test("a settings file that is a link that leads nowhere: no older set is deleted, one line says so, the backup runs", async () => {
    const { release, stateDir, home, elsewhere } = scratchRelease(null);
    symlinkSync(join(release, "..", "shared-settings-that-are-gone"), join(release, ".env"));
    await olderSets(stateDir, 8);

    const r = runWrapper(release, stateDir, home, elsewhere);

    expect(r.exitCode).toBe(0);
    expect(r.stdout.trim()).toStartWith(join(stateDir, "backups"));
    const lines = r.stderr.trim().split("\n");
    expect(lines).toHaveLength(1);
    expect(lines[0]).toContain(KEEP_LINE);
    expect(lines[0]).toContain(join(release, ".env"));
    expect(lines[0]).toContain("it is a link that leads nowhere");
    expect(lines[0]).toContain(NOTHING_DELETED);
    // Eight older sets and the new one all stay.
    expect(manifests(stateDir)).toHaveLength(9);
  });

  // "There is no such file" (the default applies, older sets are deleted)
  // only when a second look, at the name itself, also finds nothing. The two
  // file calls are a seam, because the states between them cannot be staged.
  describe("after a read that finds nothing", () => {
    const fails = (code: string) => (): never => {
      throw Object.assign(new Error(code), { code });
    };
    const entry = (link: boolean) => () => ({ isSymbolicLink: () => link });

    test("nothing at the name either: there is no such file, the default applies", async () => {
      expect(await keepFromSettingsFile("/x/.env", { read: fails("ENOENT"), lstat: fails("ENOENT") })).toEqual({
        problem: "there is no such file",
        missing: true,
      });
    });

    test("a link at the name: it leads nowhere, nothing is deleted", async () => {
      expect(await keepFromSettingsFile("/x/.env", { read: fails("ENOENT"), lstat: entry(true) })).toEqual({
        problem: "it is a link that leads nowhere",
      });
    });

    test("a file at the name: it appeared meanwhile, nothing is deleted", async () => {
      expect(await keepFromSettingsFile("/x/.env", { read: fails("ENOENT"), lstat: entry(false) })).toEqual({
        problem: "it appeared while it was being read",
      });
    });

    for (const code of ["EIO", "EACCES", "ELOOP"]) {
      test("a look that fails with " + code + ": unclear, nothing is deleted", async () => {
        expect(await keepFromSettingsFile("/x/.env", { read: fails("ENOENT"), lstat: fails(code) })).toEqual({
          problem: "it cannot be looked at (" + code + ")",
        });
      });
    }

    test("the look is at the name without trailing slashes, which would follow a link", async () => {
      const seen: string[] = [];
      const lstat = (path: string) => {
        seen.push(path);
        return { isSymbolicLink: () => true };
      };
      await keepFromSettingsFile("/x/.env//", { read: fails("ENOENT"), lstat });
      expect(seen).toEqual(["/x/.env"]);
      // And on a real link whose target is gone, named with a trailing slash:
      const { release } = scratchRelease(null);
      symlinkSync(join(release, "..", "shared-settings-that-are-gone"), join(release, ".env"));
      expect(await keepFromSettingsFile(join(release, ".env") + "/")).toEqual({ problem: "it is a link that leads nowhere" });
    });
  });

  // With CDPATH in the environment, "cd" with a relative name prints the
  // folder it chose, so the wrapper's own-folder line would capture two lines.
  test("an inherited CDPATH changes nothing: the wrapper started by a relative path finds its release", async () => {
    const { release, stateDir, home } = scratchRelease("DECKTERM_BACKUP_KEEP=3\n");
    await olderSets(stateDir, 5);
    const r = Bun.spawnSync(["bash", join("scripts", "backup-state.sh")], {
      cwd: release,
      env: {
        PATH: "/usr/bin:/bin",
        HOME: home,
        LANG: "C.UTF-8",
        TMPDIR: tmpdir(),
        BUN_BIN: process.execPath,
        DECKTERM_STATE_DIR: stateDir,
        CDPATH: ".",
      },
      stdout: "pipe",
      stderr: "pipe",
    });
    expect(r.exitCode, r.stderr.toString()).toBe(0);
    expect(r.stderr.toString()).toBe("");
    expect(manifests(stateDir)).toHaveLength(3);
  });

  test("a settings file that does not exist: the default 7 applies and one line says so", async () => {
    const { release, stateDir, home, elsewhere } = scratchRelease(null);
    await olderSets(stateDir, 8);

    const r = runWrapper(release, stateDir, home, elsewhere);

    expect(r.exitCode).toBe(0);
    const lines = r.stderr.trim().split("\n");
    expect(lines).toHaveLength(1);
    expect(lines[0]).toContain(KEEP_LINE);
    expect(lines[0]).toContain("there is no such file");
    expect(lines[0]).toContain("keeping the default of 7 backup sets");
    expect(manifests(stateDir)).toHaveLength(7);
  });

  // A value that is set but is not a number (Bun's own loader read 30 from
  // "30 # monthly"; the settings-file parser reads the whole text): no older
  // set is deleted in that run, and one line says where the value is and how
  // to write it, without the value.
  const notNumbers = ["30 # monthly", "30#x", '"30" # c', "30\t# tab", "seven"];
  const valueParts = ["monthly", "#x", "# c", "# tab", "\t", "seven", "30"];
  const withoutPath = (line: string, path: string) => line.split(path).join("");
  for (const written of notNumbers) {
    test("a settings file whose number is " + JSON.stringify(written) + ": no older set is deleted, one line says how to write it", async () => {
      const { release, stateDir, home, elsewhere } = scratchRelease("DECKTERM_BACKUP_KEEP=" + written + "\n");
      await olderSets(stateDir, 8);

      const r = runWrapper(release, stateDir, home, elsewhere, {}, ["--json"]);

      expect(r.exitCode).toBe(0);
      const result = JSON.parse(r.stdout) as Record<string, unknown>;
      expect(Object.keys(result).sort()).toEqual(["anchorPath", "backupPath", "manifestPath", "pruned"]);
      expect(result.pruned).toEqual([]);
      const lines = r.stderr.trim().split("\n");
      expect(lines).toHaveLength(1);
      expect(lines[0]).toContain("in the settings file " + join(release, ".env") + " is not a number");
      expect(lines[0]).toContain(NOTHING_DELETED);
      expect(lines[0]).toContain(HOW_TO_WRITE);
      for (const part of valueParts) expect(withoutPath(lines[0], join(release, ".env"))).not.toContain(part);
      expect(manifests(stateDir)).toHaveLength(9);
    });
  }
  for (const written of ["30 # monthly", "seven"]) {
    test("an environment value " + JSON.stringify(written) + ": no older set is deleted, one line says how to write it", async () => {
      // The environment comes first: the settings file's 3 plays no part.
      const { release, stateDir, home, elsewhere } = scratchRelease("DECKTERM_BACKUP_KEEP=3\n");
      await olderSets(stateDir, 8);

      const r = runWrapper(release, stateDir, home, elsewhere, { DECKTERM_BACKUP_KEEP: written });

      expect(r.exitCode).toBe(0);
      expect(r.stdout.trim()).toStartWith(join(stateDir, "backups"));
      const lines = r.stderr.trim().split("\n");
      expect(lines).toHaveLength(1);
      expect(lines[0]).toContain("in the environment is not a number");
      expect(lines[0]).toContain(NOTHING_DELETED);
      expect(lines[0]).toContain(HOW_TO_WRITE);
      for (const part of valueParts) expect(lines[0]).not.toContain(part);
      expect(manifests(stateDir)).toHaveLength(9);
    });
  }

  test("no other name of the settings file reaches the backup's environment", async () => {
    const other = fixture("dk-keep-other-");
    createStateDb(other).close();
    const { release, stateDir, home } = scratchRelease(
      "DECKTERM_BACKUP_KEEP=9\nDECKTERM_STATE_DIR=" + other + "\nDECKTERM_LEAK_PROBE=1\n",
    );
    await olderSets(stateDir, 8);
    // A stand-in Bun preloads a probe that writes the backup process's own
    // environment, as it is when the process ends, to a file.
    const probeDir = fixture("dk-keep-probe-");
    const dump = join(probeDir, "env.json");
    writeFileSync(
      join(probeDir, "probe.ts"),
      'import { writeFileSync } from "node:fs";\n' +
        "process.on(\"exit\", () => writeFileSync(" + JSON.stringify(dump) + ", JSON.stringify(process.env)));\n",
    );
    const standIn = join(probeDir, "bun");
    writeFileSync(
      standIn,
      "#!/bin/sh\nexec " + JSON.stringify(process.execPath) + " --preload " + JSON.stringify(join(probeDir, "probe.ts")) + ' "$@"\n',
      { mode: 0o755 },
    );

    // Started from the release's own folder, the documented hand-run, where
    // Bun used to load this file.
    const r = runWrapper(release, stateDir, home, release, { BUN_BIN: standIn });

    expect([r.exitCode, r.stderr]).toEqual([0, ""]);
    const seen = JSON.parse(readFileSync(dump, "utf8")) as Record<string, string>;
    expect(seen.DECKTERM_LEAK_PROBE).toBeUndefined();
    expect(seen.DECKTERM_BACKUP_KEEP).toBeUndefined();
    expect(seen.DECKTERM_STATE_DIR).toBe(stateDir);
    expect(existsSync(join(other, "backups"))).toBe(false);
    // The number itself was taken from the file.
    expect(manifests(stateDir)).toHaveLength(9);
  });

  test("the tool started directly, as the release driver starts it, reads no settings file one folder above it", async () => {
    const { release, stateDir, home } = scratchRelease("DECKTERM_BACKUP_KEEP=1\n");
    await olderSets(stateDir, 3);
    // The driver's own settings file names the state folder and no number.
    const shared = join(fixture("dk-keep-shared-"), "shared.env");
    writeFileSync(shared, "DECKTERM_STATE_DIR=" + stateDir + "\nTMUX_BACKEND=1\n", { mode: 0o600 });

    const r = Bun.spawnSync(
      [process.execPath, "--env-file=" + shared, join(release, "scripts", "backup-state.ts"), "--use-server-state-default"],
      { cwd: release, env: { PATH: "/usr/bin:/bin", HOME: home, LANG: "C.UTF-8", TMPDIR: tmpdir() }, stdout: "pipe", stderr: "pipe" },
    );

    expect([r.exitCode, r.stderr.toString()]).toEqual([0, ""]);
    expect(r.stdout.toString().trim()).toStartWith(join(stateDir, "backups"));
    // The default 7: the three older sets and the new one all stay.
    expect(manifests(stateDir)).toHaveLength(4);
  });

  test("--verify through the wrapper prints what the tool prints", async () => {
    const { release, stateDir, home, elsewhere } = scratchRelease("DECKTERM_BACKUP_KEEP=9\n");
    const set = await runBackup({ stateDir, now: new Date("2026-07-04T03:15:00Z") });

    const r = runWrapper(release, stateDir, home, elsewhere, {}, ["--verify", set.manifestPath]);

    expect([r.exitCode, r.stderr]).toEqual([0, ""]);
    expect(r.stdout).toBe(JSON.stringify(verifyBackup(set.manifestPath)) + "\n");
  });

  const wrongOption: Array<{ name: string; args: (release: string) => string[]; wrapper?: boolean }> = [
    { name: "with no value", args: () => ["--settings-file"] },
    { name: "given twice", args: (release) => ["--settings-file", join(release, ".env"), "--json", "--settings-file", join(release, ".env")] },
    { name: "given twice, once by the wrapper", args: (release) => ["--settings-file", join(release, ".env")], wrapper: true },
    { name: "with a relative path", args: () => ["--settings-file", ".env"] },
    { name: "with a relative path in --verify mode", args: () => ["--settings-file", "release/.env", "--verify", "x.manifest.json"] },
  ];
  for (const c of wrongOption) {
    test("--settings-file " + c.name + ": the usage text, exit 2, nothing backed up or deleted", async () => {
      const { release, stateDir, home } = scratchRelease("DECKTERM_BACKUP_KEEP=1\n");
      await olderSets(stateDir, 3);
      const before = manifests(stateDir);
      const r = c.wrapper
        ? runWrapper(release, stateDir, home, release, {}, c.args(release))
        : (() => {
            const s = Bun.spawnSync([process.execPath, "--no-env-file", join(release, "scripts", "backup-state.ts"), ...c.args(release)], {
              cwd: join(release, ".."),
              env: { PATH: "/usr/bin:/bin", HOME: home, LANG: "C.UTF-8", TMPDIR: tmpdir(), DECKTERM_STATE_DIR: stateDir },
              stdout: "pipe",
              stderr: "pipe",
            });
            return { exitCode: s.exitCode, stdout: s.stdout.toString(), stderr: s.stderr.toString() };
          })();

      expect(r.exitCode).toBe(2);
      expect(r.stdout).toBe("");
      expect(r.stderr).toStartWith("Usage: bash scripts/backup-state.sh ");
      expect(r.stderr).not.toContain("bun scripts/backup-state.ts");
      expect(r.stderr).toContain("--settings-file <absolute path>");
      expect(manifests(stateDir)).toEqual(before);
    });
  }

  test("an empty or all-space value in the environment counts as not set", async () => {
    for (const blank of ["", "   "]) {
      const { release, stateDir, home, elsewhere } = scratchRelease("TMUX_BACKEND=1\n");
      await olderSets(stateDir, 7);

      const r = runWrapper(release, stateDir, home, elsewhere, { DECKTERM_BACKUP_KEEP: blank });

      expect([r.exitCode, r.stderr]).toEqual([0, ""]);
      expect(manifests(stateDir)).toHaveLength(7);
    }
  });

  test("an empty value in the settings file counts as not set, and no line is printed", async () => {
    for (const blank of ["DECKTERM_BACKUP_KEEP=\n", "DECKTERM_BACKUP_KEEP='  '\n"]) {
      const { release, stateDir, home, elsewhere } = scratchRelease(blank);
      await olderSets(stateDir, 7);

      const r = runWrapper(release, stateDir, home, elsewhere);

      expect([r.exitCode, r.stderr]).toEqual([0, ""]);
      expect(manifests(stateDir)).toHaveLength(7);
    }
  });

  test("an empty value in the environment falls through to the settings file", async () => {
    const { release, stateDir, home, elsewhere } = scratchRelease("DECKTERM_BACKUP_KEEP=3\n");
    await olderSets(stateDir, 7);

    const r = runWrapper(release, stateDir, home, elsewhere, { DECKTERM_BACKUP_KEEP: "" });

    expect([r.exitCode, r.stderr]).toEqual([0, ""]);
    expect(manifests(stateDir)).toHaveLength(3);
  });
});
