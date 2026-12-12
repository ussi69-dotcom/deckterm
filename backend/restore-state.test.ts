import { afterEach, describe, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { createHash } from "node:crypto";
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
import { basename, dirname, join } from "node:path";
import { runBackup } from "../scripts/backup-state";
import {
  releaseMigrationVersions,
  restoreOntoNewInstall,
  restoreStateBackup,
  schemaFitProblem,
  stagedCopyProblem,
} from "../scripts/restore-state";
import {
  migrateFoundationDb,
  openFoundationDb,
} from "./services/foundation-state";
import { acquireStateOwnership } from "./services/state-ownership";

const roots: string[] = [];

function fixture(): string {
  const root = mkdtempSync(join(tmpdir(), "deckterm-restore-test-"));
  chmodSync(root, 0o700);
  roots.push(root);
  return root;
}

function seedState(root: string): string {
  const stateDir = join(root, "state");
  mkdirSync(stateDir, { mode: 0o700 });
  const db = new Database(join(stateDir, "deckterm.db"));
  db.exec("CREATE TABLE values_table (value TEXT NOT NULL)");
  db.exec("INSERT INTO values_table VALUES ('preserved')");
  db.close();
  chmodSync(join(stateDir, "deckterm.db"), 0o600);
  writeFileSync(join(stateDir, "audit-anchor.log"), "anchor\n", {
    mode: 0o600,
  });
  return stateDir;
}

afterEach(() => {
  for (const root of roots.splice(0))
    rmSync(root, { recursive: true, force: true });
});

test("restore creates one new private directory with verified DB, anchor, and receipt", async () => {
  const root = fixture();
  const stateDir = seedState(root);
  const backup = await runBackup({
    stateDir,
    now: new Date("2026-09-06T01:02:03Z"),
  });
  const destinationDir = join(root, "restored-state");

  const result = restoreStateBackup({
    manifestPath: backup.manifestPath,
    destinationDir,
    now: new Date("2026-09-06T02:03:04Z"),
  });

  expect(result.destinationDir).toBe(destinationDir);
  expect(statSync(destinationDir).mode & 0o777).toBe(0o700);
  expect(statSync(result.databasePath).mode & 0o777).toBe(0o600);
  expect(statSync(result.auditAnchorPath!).mode & 0o777).toBe(0o600);
  expect(statSync(result.receiptPath).mode & 0o777).toBe(0o600);
  expect(readFileSync(result.auditAnchorPath!, "utf8")).toBe("anchor\n");

  const restored = new Database(result.databasePath, { readonly: true });
  expect(restored.query("SELECT value FROM values_table").get()).toEqual({
    value: "preserved",
  });
  restored.close();
  expect(JSON.parse(readFileSync(result.receiptPath, "utf8"))).toMatchObject({
    version: 1,
    backupId: "20260906T010203Z",
  });
  expect(
    readdirSync(root).filter((name) => name.startsWith(".deckterm-restore-")),
  ).toEqual([]);
});

test("restore refuses existing, relative, and source-state destinations", async () => {
  const root = fixture();
  const stateDir = seedState(root);
  const backup = await runBackup({ stateDir });
  const existing = join(root, "existing");
  mkdirSync(existing, { mode: 0o700 });

  expect(() =>
    restoreStateBackup({
      manifestPath: backup.manifestPath,
      destinationDir: existing,
    }),
  ).toThrow(/new, nonexistent/);
  expect(() =>
    restoreStateBackup({
      manifestPath: backup.manifestPath,
      destinationDir: "relative-state",
    }),
  ).toThrow(/absolute path/);
  expect(() =>
    restoreStateBackup({
      manifestPath: backup.manifestPath,
      destinationDir: join(stateDir, "nested-restore"),
    }),
  ).toThrow(/outside the source state/);
});

test("restore rejects tampered bytes and SQLite corruption before creating destination", async () => {
  const root = fixture();
  const stateDir = seedState(root);
  const backup = await runBackup({ stateDir });
  const destination = join(root, "must-not-exist");

  writeFileSync(backup.backupPath, "tampered", { mode: 0o600 });
  expect(() =>
    restoreStateBackup({
      manifestPath: backup.manifestPath,
      destinationDir: destination,
    }),
  ).toThrow(/size mismatch|SHA-256/);
  expect(existsSync(destination)).toBe(false);

  const second = await runBackup({
    stateDir,
    now: new Date(Date.now() + 2_000),
  });
  const manifest = JSON.parse(readFileSync(second.manifestPath, "utf8"));
  const corrupt = Buffer.from(readFileSync(second.backupPath));
  corrupt.fill(0, 0, Math.min(128, corrupt.length));
  writeFileSync(second.backupPath, corrupt, { mode: 0o600 });
  manifest.database.bytes = corrupt.length;
  manifest.database.sha256 = createHash("sha256").update(corrupt).digest("hex");
  writeFileSync(second.manifestPath, `${JSON.stringify(manifest, null, 2)}\n`, {
    mode: 0o600,
  });
  expect(() =>
    restoreStateBackup({
      manifestPath: second.manifestPath,
      destinationDir: destination,
    }),
  ).toThrow();
  expect(existsSync(destination)).toBe(false);
});

test("restore refuses a symlinked manifest or destination parent", async () => {
  const root = fixture();
  const stateDir = seedState(root);
  const backup = await runBackup({ stateDir });
  const manifestAlias = join(root, "manifest.json");
  symlinkSync(backup.manifestPath, manifestAlias);
  expect(() =>
    restoreStateBackup({
      manifestPath: manifestAlias,
      destinationDir: join(root, "restored-a"),
    }),
  ).toThrow(/regular file/);

  const realParent = join(root, "real-parent");
  mkdirSync(realParent, { mode: 0o700 });
  const parentAlias = join(root, "parent-alias");
  symlinkSync(realParent, parentAlias);
  expect(() =>
    restoreStateBackup({
      manifestPath: backup.manifestPath,
      destinationDir: join(parentAlias, "restored-b"),
    }),
  ).toThrow(/parent must/);
});

test("restore atomically refuses a destination created during publication", async () => {
  const root = fixture();
  const stateDir = seedState(root);
  const backup = await runBackup({ stateDir });
  const racedDestination = join(root, "raced-destination");
  let racedInode = 0;

  expect(() =>
    restoreStateBackup({
      manifestPath: backup.manifestPath,
      destinationDir: racedDestination,
      beforePublish() {
        mkdirSync(racedDestination, { mode: 0o700 });
        racedInode = statSync(racedDestination).ino;
      },
    }),
  ).toThrow(/destination appeared|no-replace/);
  expect(statSync(racedDestination).ino).toBe(racedInode);
  expect(readdirSync(racedDestination)).toEqual([]);
  expect(
    readdirSync(root).filter((name) => name.startsWith(".deckterm-restore-")),
  ).toEqual([]);
});


// ── Restore on a new machine (restore R2) ──────────────────────────────────
// restoreOntoNewInstall puts a backup set in place of the empty state folder
// of a fresh install of the same release, which is stopped. It refuses, and
// changes nothing, when the set does not fit or the folder is not a fresh,
// stopped install; it keeps the fresh folder beside the restored one and ends
// every company sign-in session of the restored database.

const NOW = new Date("2026-12-12T10:00:00Z");

function foundationState(dir: string, people: Array<{ id: string; role: string }>): string {
  mkdirSync(dir, { mode: 0o700 });
  const db = openFoundationDb(dir);
  migrateFoundationDb(db);
  const at = NOW.toISOString();
  for (const person of people) {
    db.query(
      "INSERT INTO users (id, email, display_name, role, disabled, created_at, updated_at) VALUES (?, NULL, ?, ?, 0, ?, ?)",
    ).run(person.id, person.id, person.role, at, at);
  }
  db.close();
  chmodSync(join(dir, "deckterm.db"), 0o600);
  // A server that started once left its lock file behind, as on a real host.
  acquireStateOwnership(dir).release();
  return dir;
}

/** A backup set of a server that has people, one live sign-in session and one
 *  sign-in in progress, as it would come from the old machine. */
async function oldMachineSet(root: string): Promise<{ manifestPath: string; backupId: string }> {
  const old = foundationState(join(root, "old-machine-state"), [
    { id: "user_owner", role: "owner" },
    { id: "user_member", role: "member" },
  ]);
  const db = openFoundationDb(old);
  const far = NOW.getTime() + 3_600_000;
  db.query(
    `INSERT INTO auth_sessions (id, handle_hash, user_id, provider, issuer, subject, config_fingerprint,
       created_at, last_activity_at, idle_expires_at, expires_at)
     VALUES ('session_live', 'hash_live', 'user_owner', 'oidc', 'https://issuer.test', 'oid:x', 'fp', ?, ?, ?, ?)`,
  ).run(NOW.getTime(), NOW.getTime(), far, far);
  db.query(
    `INSERT INTO oidc_login_transactions (handle_hash, state, nonce, code_verifier, config_fingerprint, created_at, expires_at)
     VALUES ('hash_login', 's', 'n', 'v', 'fp', ?, ?)`,
  ).run(NOW.getTime(), far);
  db.close();
  const backup = await runBackup({ stateDir: old, now: NOW });
  // The set travels to the new machine: a folder of its own, outside the
  // state folder, as the guide says (~/deckterm-restore/backups/).
  const carried = join(root, "deckterm-restore", "backups");
  mkdirSync(carried, { recursive: true, mode: 0o700 });
  for (const name of readdirSync(join(old, "backups"))) {
    if (!name.startsWith("deckterm-")) continue;
    writeFileSync(join(carried, name), readFileSync(join(old, "backups", name)), { mode: 0o600 });
  }
  return {
    manifestPath: join(carried, basename(backup.manifestPath)),
    backupId: "20261212T100000Z",
  };
}

/** A fresh install's state folder: the database the release made at its
 *  first start, no people, and the setup token file. */
function freshInstallState(root: string): string {
  const state = foundationState(join(root, ".deckterm"), []);
  writeFileSync(join(state, "bootstrap-token"), "fresh-install-token\n", { mode: 0o600 });
  return state;
}

function snapshot(root: string, state: string): string {
  const entries = existsSync(state) ? readdirSync(state).sort() : [];
  const db = join(state, "deckterm.db");
  const hash = existsSync(db) ? createHash("sha256").update(readFileSync(db)).digest("hex") : "";
  return JSON.stringify({
    entries,
    hash,
    mode: existsSync(state) ? statSync(state).mode & 0o777 : null,
    siblings: readdirSync(root).filter((name) => name.includes("before-restore")).sort(),
  });
}

test("verify and restore still need only backup-state.ts beside them (the release driver's trusted tools)", async () => {
  const root = fixture();
  const stateDir = seedState(root);
  const backup = await runBackup({ stateDir });
  const tools = join(root, "tools");
  mkdirSync(tools, { mode: 0o700 });
  for (const name of ["backup-state.ts", "restore-state.ts"]) {
    writeFileSync(join(tools, name), readFileSync(join(import.meta.dir, "..", "scripts", name)));
  }
  const env = { PATH: process.env.PATH ?? "/usr/bin:/bin", HOME: root, LANG: "C.UTF-8" };
  const verify = Bun.spawnSync([process.execPath, "--no-env-file", join(tools, "restore-state.ts"), "verify", backup.manifestPath], { cwd: root, env });
  expect([verify.exitCode, verify.stderr.toString()]).toEqual([0, ""]);
  const restore = Bun.spawnSync(
    [process.execPath, "--no-env-file", join(tools, "restore-state.ts"), "restore", backup.manifestPath, join(root, "restored")],
    { cwd: root, env },
  );
  expect([restore.exitCode, restore.stderr.toString()]).toEqual([0, ""]);
});

describe("restore on a new machine", () => {
  test("puts the set in place of the fresh state folder, keeps the fresh folder, ends sign-ins and records it", async () => {
    const root = fixture();
    const { manifestPath, backupId } = await oldMachineSet(root);
    const state = freshInstallState(root);

    const result = await restoreOntoNewInstall({ manifestPath, stateDir: state, now: NOW });

    expect(result.backupId).toBe(backupId);
    expect(result.stateDir).toBe(state);
    expect(result.keptFreshStateDir).toBe(state + ".before-restore-20261212T100000Z");
    expect(result.sessionsEnded).toBe(1);
    expect(result.signInsInProgressRemoved).toBe(1);
    // Modes never widen: the folder 0700, the database 0600.
    expect(statSync(state).mode & 0o777).toBe(0o700);
    expect(statSync(join(state, "deckterm.db")).mode & 0o777).toBe(0o600);
    expect(existsSync(join(state, "RESTORE_RECEIPT.json"))).toBe(true);
    // The fresh install's setup token stays with the fresh folder.
    expect(existsSync(join(state, "bootstrap-token"))).toBe(false);
    expect(readFileSync(join(result.keptFreshStateDir, "bootstrap-token"), "utf8")).toBe("fresh-install-token\n");

    const db = new Database(join(state, "deckterm.db"), { readonly: true });
    try {
      expect(db.query("SELECT id, role FROM users ORDER BY id").all()).toEqual([
        { id: "user_member", role: "member" },
        { id: "user_owner", role: "owner" },
      ]);
      expect(db.query("SELECT revoke_reason FROM auth_sessions WHERE revoked_at IS NOT NULL").all()).toEqual([
        { revoke_reason: "command_line" },
      ]);
      expect(db.query("SELECT COUNT(*) AS n FROM auth_sessions WHERE revoked_at IS NULL").get()).toEqual({ n: 0 });
      expect(db.query("SELECT COUNT(*) AS n FROM oidc_login_transactions").get()).toEqual({ n: 0 });
      const audit = db
        .query("SELECT reason, data_json FROM audit_events WHERE action = 'auth.sessions.revoke_all'")
        .all() as Array<{ reason: string; data_json: string }>;
      expect(audit.length).toBe(1);
      expect(audit[0]!.reason).toBe("restore");
      expect(JSON.parse(audit[0]!.data_json)).toMatchObject({
        source: "scripts/restore-state.ts",
        backupId,
        sessionsRevoked: 1,
        loginTransactionsDeleted: 1,
      });
    } finally {
      db.close();
    }
    expect(readdirSync(root).filter((name) => name.startsWith(".deckterm-restore-"))).toEqual([]);
  });

  test("refuses while a DeckTerm server holds the state folder, and changes nothing", async () => {
    const root = fixture();
    const { manifestPath } = await oldMachineSet(root);
    const state = freshInstallState(root);
    const before = snapshot(root, state);
    const lease = acquireStateOwnership(state);
    try {
      await expect(restoreOntoNewInstall({ manifestPath, stateDir: state, now: NOW })).rejects.toThrow(
        /DeckTerm is running on this state folder: stop it first/,
      );
    } finally {
      lease.release();
    }
    // The lock file is the server's own; everything else is as it was.
    expect(snapshot(root, state)).toBe(before);
  });

  test("refuses a state folder that already has people: it is not a fresh install", async () => {
    const root = fixture();
    const { manifestPath } = await oldMachineSet(root);
    const state = foundationState(join(root, ".deckterm"), [{ id: "user_someone", role: "owner" }]);
    const before = snapshot(root, state);
    await expect(restoreOntoNewInstall({ manifestPath, stateDir: state, now: NOW })).rejects.toThrow(
      /already has 1 person in it/,
    );
    expect(snapshot(root, state)).toBe(before);
  });

  test("refuses a set made by another release's schema, newer or older", async () => {
    const root = fixture();
    const { manifestPath } = await oldMachineSet(root);
    const state = freshInstallState(root);
    const before = snapshot(root, state);
    const release = await releaseMigrationVersions();
    expect(release.length).toBeGreaterThan(0);
    await expect(restoreOntoNewInstall({ manifestPath, stateDir: state, now: NOW, releaseMigrations: release.slice(0, -1) })).rejects.toThrow(/made by a newer DeckTerm release/);
    await expect(restoreOntoNewInstall({ manifestPath, stateDir: state, now: NOW, releaseMigrations: [...release, 999] })).rejects.toThrow(/made by an older DeckTerm release/);
    expect(snapshot(root, state)).toBe(before);
    expect(schemaFitProblem([1, 2, 3], [1, 2, 3])).toBeNull();
    expect(schemaFitProblem([1, 2, 3, 4], [1, 2, 3])).toContain("schema step 4");
    expect(schemaFitProblem([1, 2], [1, 2, 3])).toContain("lacks schema step 3");
  });

  test("refuses a set with a missing file or a changed byte, and changes nothing", async () => {
    const root = fixture();
    const { manifestPath } = await oldMachineSet(root);
    const state = freshInstallState(root);
    const before = snapshot(root, state);
    const database = manifestPath.replace(".manifest.json", ".db");
    const bytes = readFileSync(database);

    const changed = Buffer.from(bytes);
    changed[changed.length - 1] = changed[changed.length - 1]! ^ 0xff;
    writeFileSync(database, changed, { mode: 0o600 });
    await expect(restoreOntoNewInstall({ manifestPath, stateDir: state, now: NOW })).rejects.toThrow(
      /does not pass its check: .*SHA-256 mismatch/,
    );

    rmSync(database);
    await expect(restoreOntoNewInstall({ manifestPath, stateDir: state, now: NOW })).rejects.toThrow(
      new RegExp("a file of the backup set is missing: " + basename(database).replace(/\./g, "\\.")),
    );
    expect(snapshot(root, state)).toBe(before);
  });

  test("refuses a set kept inside the state folder, a missing state folder and one open to other accounts", async () => {
    const root = fixture();
    const { manifestPath } = await oldMachineSet(root);
    await expect(restoreOntoNewInstall({ manifestPath, stateDir: join(root, ".deckterm"), now: NOW })).rejects.toThrow(
      /there is no state folder at .*: install DeckTerm on this machine first/,
    );
    const state = freshInstallState(root);
    const inside = join(state, "backups");
    mkdirSync(inside, { mode: 0o700 });
    for (const name of readdirSync(dirname(manifestPath))) {
      writeFileSync(join(inside, name), readFileSync(join(dirname(manifestPath), name)), { mode: 0o600 });
    }
    await expect(restoreOntoNewInstall({ manifestPath: join(inside, basename(manifestPath)), stateDir: state, now: NOW })).rejects.toThrow(/inside the state folder/);
    chmodSync(state, 0o755);
    await expect(restoreOntoNewInstall({ manifestPath, stateDir: state, now: NOW })).rejects.toThrow(/mode 0700/);
    expect(statSync(state).mode & 0o777).toBe(0o755);
  });

  test("refuses a folder with files but no DeckTerm database and leaves it exactly as it was; an empty one is restored", async () => {
    const root = fixture();
    const { manifestPath, backupId } = await oldMachineSet(root);
    // A wrong DECKTERM_STATE_DIR naming some other private folder.
    const other = join(root, "notes");
    mkdirSync(other, { mode: 0o700 });
    writeFileSync(join(other, "todo.txt"), "keep me\n", { mode: 0o600 });
    const before = snapshot(root, other);
    await expect(restoreOntoNewInstall({ manifestPath, stateDir: other, now: NOW })).rejects.toThrow(
      /the folder .*notes does not look like DeckTerm's state folder .*check DECKTERM_STATE_DIR/,
    );
    expect(snapshot(root, other)).toBe(before);
    expect(readFileSync(join(other, "todo.txt"), "utf8")).toBe("keep me\n");

    // A fresh install that never started: an empty folder, or one with only
    // the lock file a server leaves behind, is accepted.
    const empty = join(root, ".deckterm");
    mkdirSync(empty, { mode: 0o700 });
    acquireStateOwnership(empty).release();
    const result = await restoreOntoNewInstall({ manifestPath, stateDir: empty, now: NOW });
    expect(result.backupId).toBe(backupId);
    expect(existsSync(join(empty, "deckterm.db"))).toBe(true);
  });

  test("publishes only the set that was checked: another backup id or another schema in the copy is refused", () => {
    const release = [1, 2, 3];
    const sha = "a".repeat(64);
    const same = {
      receiptBackupId: "20261212T100000Z",
      migrations: [1, 2, 3],
      checkedBackupId: "20261212T100000Z",
      receiptDatabaseSha256: sha,
      checkedDatabaseSha256: sha,
      releaseMigrations: release,
    };
    expect(stagedCopyProblem(same)).toBeNull();
    // The same backup id with another database is not the checked set.
    expect(stagedCopyProblem({ ...same, receiptDatabaseSha256: "b".repeat(64) })).toMatch(
      /^the backup set changed while it was being restored: the copy's database is not the one that was checked/,
    );
    expect(stagedCopyProblem({ ...same, receiptDatabaseSha256: undefined })).toContain("is not the one that was checked");
    expect(stagedCopyProblem({ ...same, receiptBackupId: "20261213T100000Z" })).toMatch(
      /^the backup set changed while it was being restored: the checked set is backup 20261212T100000Z, the copy is of backup 20261213T100000Z/,
    );
    expect(stagedCopyProblem({ ...same, receiptBackupId: undefined })).toContain("the copy is of no known backup");
    expect(stagedCopyProblem({ ...same, migrations: [1, 2, 3, 4] })).toMatch(
      /^the backup set changed while it was being restored: the copy's database does not fit this release \(.*schema step 4/,
    );
    expect(stagedCopyProblem({ ...same, migrations: [1, 2] })).toContain("lacks schema step 3");
  });

  test("a failure right after the fresh folder is moved aside puts it back (the parent folder's sync runs inside the guarded block)", () => {
    // A failing fsync cannot be provoked without a seam, so this reads the
    // code: the sync after the move must sit inside the try whose catch moves
    // the folder back.
    const code = readFileSync(join(import.meta.dir, "..", "scripts", "restore-state.ts"), "utf8");
    const body = code.slice(code.indexOf("export async function restoreOntoNewInstall"));
    expect(body).toMatch(
      /renameDirectoryNoReplace\(stateDir, kept\);[^]*?try \{\s*(\/\/[^\n]*\n\s*)*fsyncPath\(dirname\(stateDir\)\);\s*restored = restoreStateBackup\(/,
    );
    expect(body).toContain("renameDirectoryNoReplace(kept, stateDir);");
  });

  test("a run after a crash between the move and the publish names the kept fresh folder", async () => {
    const root = fixture();
    const { manifestPath } = await oldMachineSet(root);
    const state = join(root, ".deckterm");
    mkdirSync(state + ".before-restore-20261211T090000Z", { mode: 0o700 });
    mkdirSync(state + ".before-restore-20261212T090000Z", { mode: 0o700 });
    // Not what this command leaves behind: a plain file and a folder without
    // the time in its name, both sorting after the real ones.
    writeFileSync(state + ".before-restore-20261213T090000Z", "");
    mkdirSync(state + ".before-restore-zzz", { mode: 0o700 });
    const before = readdirSync(root).sort();
    const newest = (state + ".before-restore-20261212T090000Z").replace(/[.]/g, "\\.");
    await expect(restoreOntoNewInstall({ manifestPath, stateDir: state, now: NOW })).rejects.toThrow(
      new RegExp("there is no state folder at .*, but " + newest + " is there: an earlier restore stopped half-way\\. Move that folder back to the state folder's path, then run this again"),
    );
    expect(readdirSync(root).sort()).toEqual(before);
    expect(existsSync(state)).toBe(false);
  });

  test("the command line: new-machine reads DECKTERM_STATE_DIR and prints what it did, never a secret", async () => {
    const root = fixture();
    const { manifestPath, backupId } = await oldMachineSet(root);
    const state = freshInstallState(root);
    const script = join(import.meta.dir, "..", "scripts", "restore-state.ts");
    const env = { PATH: process.env.PATH ?? "/usr/bin:/bin", HOME: root, LANG: "C.UTF-8" };

    const unset = Bun.spawnSync([process.execPath, "--no-env-file", script, "new-machine", manifestPath], { cwd: root, env });
    expect(unset.exitCode).toBe(1);
    expect(unset.stderr.toString()).toContain("DECKTERM_STATE_DIR is not set");

    const ran = Bun.spawnSync([process.execPath, "--no-env-file", script, "new-machine", manifestPath], {
      cwd: root,
      env: { ...env, DECKTERM_STATE_DIR: state },
    });
    const out = ran.stdout.toString();
    expect([ran.exitCode, ran.stderr.toString()]).toEqual([0, ""]);
    expect(out).toContain("Restored backup " + backupId + " into " + state + ".");
    expect(out).toContain("Ended 1 company sign-in session(s)");
    expect(out).toContain(state + ".before-restore-");
    expect(out).toContain("Next: systemctl --user start deckterm.service");
    expect(out).not.toContain("fresh-install-token");
    expect(out).not.toContain("hash_live");

    const again = Bun.spawnSync([process.execPath, "--no-env-file", script, "new-machine", manifestPath], {
      cwd: root,
      env: { ...env, DECKTERM_STATE_DIR: state },
    });
    expect(again.exitCode).toBe(1);
    expect(again.stderr.toString()).toMatch(/^restore-state refused: .*already has 2 people in it.*nothing was changed/);
  });
});
