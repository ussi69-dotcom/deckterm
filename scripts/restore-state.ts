// Verify a DeckTerm backup or restore it into a brand-new private directory.
// This tool deliberately has no overwrite mode. Replacing production state is
// a separate stopped-service recovery procedure.
//
// "new-machine" (restore R2, docs/install-dedicated-server.md, "Restore on a
// new machine") is the one exception, and it still overwrites nothing: on a
// new machine with a fresh, stopped install of the same release, it moves the
// fresh install's state folder aside (kept, never deleted) and restores the
// backup set in its place. It refuses, and changes nothing, when the set does
// not fit (a missing file, a size or checksum that does not match, another
// release's schema) or when the state folder is not a fresh, stopped install.
import { Database } from "bun:sqlite";
import { dlopen, FFIType } from "bun:ffi";
import {
  chmodSync,
  closeSync,
  constants,
  copyFileSync,
  existsSync,
  fsyncSync,
  lstatSync,
  mkdtempSync,
  openSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { basename, dirname, isAbsolute, join, resolve, sep } from "node:path";
import {
  sha256OfFile,
  verifyBackup,
  verifySqliteIntegrity,
  type VerifiedBackup,
} from "./backup-state";

export interface RestoreStateOptions {
  manifestPath: string;
  destinationDir: string;
  now?: Date;
  /** Runs on the verified private copy, just before it is published; it gets
   *  that copy's folder. */
  beforePublish?: (stagingDir: string) => void;
}

export interface RestoreStateResult {
  destinationDir: string;
  databasePath: string;
  auditAnchorPath: string | null;
  receiptPath: string;
}

function isWithin(parent: string, child: string): boolean {
  return child === parent || child.startsWith(`${parent}${sep}`);
}

function requireNewDestination(
  destinationInput: string,
  sourceStateDir: string,
): {
  destinationDir: string;
  parentDir: string;
} {
  if (!isAbsolute(destinationInput)) {
    throw new Error("Restore destination must be an absolute path");
  }
  const destinationDir = resolve(destinationInput);
  if (destinationDir === sep || existsSync(destinationDir)) {
    throw new Error("Restore destination must be a new, nonexistent directory");
  }
  const parentDir = dirname(destinationDir);
  const parent = lstatSync(parentDir);
  if (parent.isSymbolicLink() || !parent.isDirectory()) {
    throw new Error("Restore destination parent must be a real directory");
  }
  if (realpathSync(parentDir) !== parentDir) {
    throw new Error("Restore destination parent must not traverse a symlink");
  }
  if (isWithin(sourceStateDir, destinationDir)) {
    throw new Error(
      "Restore destination must be outside the source state directory",
    );
  }
  return { destinationDir, parentDir };
}

function writePrivateFile(path: string, contents: string): void {
  const fd = openSync(path, "wx", 0o600);
  try {
    writeFileSync(fd, contents, "utf8");
    fsyncSync(fd);
  } finally {
    closeSync(fd);
  }
}

function fsyncPath(path: string): void {
  const fd = openSync(path, "r");
  try {
    fsyncSync(fd);
  } finally {
    closeSync(fd);
  }
}

function verifyCopiedFile(
  path: string,
  expectedBytes: number,
  expectedSha256: string,
  label: string,
): void {
  if (statSync(path).size !== expectedBytes) {
    throw new Error(`${label} size changed while restoring`);
  }
  if (sha256OfFile(path) !== expectedSha256) {
    throw new Error(`${label} SHA-256 changed while restoring`);
  }
}

// DeckTerm's supported host is Linux. renameat2(RENAME_NOREPLACE) preserves the
// all-at-once directory publication while making the no-overwrite promise hold
// even if another process creates the destination after the initial check.
function renameDirectoryNoReplace(source: string, destination: string): void {
  const libc = dlopen("libc.so.6", {
    renameat2: {
      args: [
        FFIType.i32,
        FFIType.cstring,
        FFIType.i32,
        FFIType.cstring,
        FFIType.u32,
      ],
      returns: FFIType.i32,
    },
  });
  try {
    const atCurrentWorkingDirectory = -100;
    const renameNoReplace = 1;
    const result = libc.symbols.renameat2(
      atCurrentWorkingDirectory,
      Buffer.from(`${source}\0`),
      atCurrentWorkingDirectory,
      Buffer.from(`${destination}\0`),
      renameNoReplace,
    );
    if (result !== 0) {
      throw new Error(
        "Restore destination appeared before publication, or atomic no-replace rename is unavailable",
      );
    }
  } finally {
    libc.close();
  }
}

export function restoreStateBackup(
  options: RestoreStateOptions,
): RestoreStateResult {
  const verified = verifyBackup(options.manifestPath);
  const backupsDir = dirname(verified.manifestPath);
  const sourceStateDir = dirname(backupsDir);
  const { destinationDir, parentDir } = requireNewDestination(
    options.destinationDir,
    sourceStateDir,
  );
  const stagingDir = mkdtempSync(join(parentDir, ".deckterm-restore-"));
  chmodSync(stagingDir, 0o700);

  const databasePath = join(stagingDir, "deckterm.db");
  const auditAnchorPath = verified.auditAnchorPath
    ? join(stagingDir, "audit-anchor.log")
    : null;
  const receiptPath = join(stagingDir, "RESTORE_RECEIPT.json");
  let published = false;

  try {
    copyFileSync(verified.databasePath, databasePath, constants.COPYFILE_EXCL);
    chmodSync(databasePath, 0o600);
    fsyncPath(databasePath);
    verifyCopiedFile(
      databasePath,
      verified.manifest.database.bytes,
      verified.manifest.database.sha256,
      "Restored database",
    );
    verifySqliteIntegrity(databasePath);

    if (
      verified.auditAnchorPath &&
      auditAnchorPath &&
      verified.manifest.auditAnchor
    ) {
      copyFileSync(
        verified.auditAnchorPath,
        auditAnchorPath,
        constants.COPYFILE_EXCL,
      );
      chmodSync(auditAnchorPath, 0o600);
      fsyncPath(auditAnchorPath);
      verifyCopiedFile(
        auditAnchorPath,
        verified.manifest.auditAnchor.bytes,
        verified.manifest.auditAnchor.sha256,
        "Restored audit anchor",
      );
    }

    writePrivateFile(
      receiptPath,
      `${JSON.stringify(
        {
          version: 1,
          restoredAt: (options.now ?? new Date()).toISOString(),
          backupId: verified.manifest.backupId,
          sourceManifest: basename(verified.manifestPath),
          sourceManifestSha256: sha256OfFile(verified.manifestPath),
          databaseSha256: verified.manifest.database.sha256,
        },
        null,
        2,
      )}\n`,
    );

    fsyncPath(stagingDir);
    options.beforePublish?.(stagingDir);
    renameDirectoryNoReplace(stagingDir, destinationDir);
    fsyncPath(parentDir);
    published = true;
    return {
      destinationDir,
      databasePath: join(destinationDir, "deckterm.db"),
      auditAnchorPath: auditAnchorPath
        ? join(destinationDir, "audit-anchor.log")
        : null,
      receiptPath: join(destinationDir, "RESTORE_RECEIPT.json"),
    };
  } finally {
    if (!published) rmSync(stagingDir, { recursive: true, force: true });
  }
}

// ── Restore on a new machine (restore R2) ─────────────────────────────────

// The server's own modules are loaded only by "new-machine", so "verify" and
// "restore", which the release driver and the off-host copy run, still need
// nothing but backup-state.ts beside this file.
async function serverModules() {
  const [sessions, foundation, ownership] = await Promise.all([
    import("../backend/services/auth-sessions"),
    import("../backend/services/foundation-state"),
    import("../backend/services/state-ownership"),
  ]);
  return {
    revokeAllSessions: sessions.revokeAllSessions,
    migrateFoundationDb: foundation.migrateFoundationDb,
    writeAuditEvent: foundation.writeAuditEvent,
    acquireStateOwnership: ownership.acquireStateOwnership,
  };
}
type ServerModules = Awaited<ReturnType<typeof serverModules>>;

/** A refusal before anything was changed; the command line says so. */
export class RestoreRefusedError extends Error {}

function refuse(message: string): never {
  throw new RestoreRefusedError(message);
}

function migrationVersions(db: Database): number[] {
  return (
    db.query("SELECT version FROM schema_migrations ORDER BY version").all() as Array<{
      version: number;
    }>
  ).map((row) => Number(row.version));
}

/** The numbered schema steps this release's own code applies to a new
 *  database (backend/services/foundation-state.ts), read from a database made
 *  in memory: the release itself is the reference, not a file on disk. */
export async function releaseMigrationVersions(): Promise<number[]> {
  const { migrateFoundationDb } = await serverModules();
  const db = new Database(":memory:");
  try {
    db.exec("PRAGMA foreign_keys = ON");
    migrateFoundationDb(db);
    return migrationVersions(db);
  } finally {
    db.close();
  }
}

function archiveMigrationVersions(databasePath: string): number[] {
  const db = new Database(databasePath, { readonly: true });
  try {
    const table = db
      .query("SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'schema_migrations'")
      .get();
    if (!table) {
      refuse("the backup's database is not a DeckTerm database (it has no schema_migrations table)");
    }
    return migrationVersions(db);
  } finally {
    db.close();
  }
}

/**
 * Whether a backup's database fits this release: both must have applied
 * exactly the same numbered schema steps. Returns the refusal in words, or
 * null when it fits. A newer set cannot run on this release; an older one is
 * moved forward by the upgrade path (which backs up and tries the release
 * first), never by a restore.
 */
export function schemaFitProblem(archive: number[], release: number[]): string | null {
  const unknown = archive.filter((v) => !release.includes(v));
  const lacking = release.filter((v) => !archive.includes(v));
  const steps = (list: number[]) => (list.length === 1 ? "schema step " : "schema steps ") + list.join(", ");
  if (unknown.length > 0) {
    return (
      "the backup was made by a newer DeckTerm release: its database has " + steps(unknown) +
      ", which this release does not know. Install the release the backup was made with, then restore"
    );
  }
  if (lacking.length > 0) {
    return (
      "the backup was made by an older DeckTerm release: its database lacks " + steps(lacking) +
      ". Install the release the backup was made with, restore there, then upgrade with scripts/upgrade.sh"
    );
  }
  return null;
}

export interface NewMachineRestoreOptions {
  manifestPath: string;
  /** The fresh install's state folder (DECKTERM_STATE_DIR of its settings file). */
  stateDir: string;
  now?: Date;
  /** For tests: the schema steps of "this release". */
  releaseMigrations?: number[];
}

export interface NewMachineRestoreResult {
  backupId: string;
  stateDir: string;
  /** Where the fresh install's own state folder was moved; never deleted. */
  keptFreshStateDir: string;
  receiptPath: string;
  sessionsEnded: number;
  signInsInProgressRemoved: number;
}

/**
 * Whether the private copy about to be published is the backup set that was
 * checked: the same backup id in its receipt, and a database of this
 * release's schema. The set is read twice (once to check it, once to copy
 * it), so a set replaced in between must not be published under the first
 * one's id. Returns the refusal in words, or null when the copy is the
 * checked set.
 */
export function stagedCopyProblem(copy: {
  /** backupId in the copy's RESTORE_RECEIPT.json */
  receiptBackupId: unknown;
  /** schema steps of the copy's database */
  migrations: number[];
  /** backupId of the set that was checked */
  checkedBackupId: string;
  /** databaseSha256 in the copy's RESTORE_RECEIPT.json: the fingerprint the
   *  copied database was verified against when it was staged */
  receiptDatabaseSha256: unknown;
  /** the database's fingerprint in the manifest that was checked */
  checkedDatabaseSha256: string;
  /** schema steps of this release */
  releaseMigrations: number[];
}): string | null {
  const changed = "the backup set changed while it was being restored: ";
  if (copy.receiptBackupId !== copy.checkedBackupId) {
    return (
      changed + "the checked set is backup " + copy.checkedBackupId + ", the copy is of " +
      (typeof copy.receiptBackupId === "string" ? "backup " + copy.receiptBackupId : "no known backup") +
      ". Copy the set into a folder nothing else writes to and run this again"
    );
  }
  // The same id is not enough: the copied database must be, byte for byte,
  // the one that was checked. Staging verified the copy against this
  // fingerprint before it wrote it into the receipt.
  if (copy.receiptDatabaseSha256 !== copy.checkedDatabaseSha256) {
    return (
      changed + "the copy's database is not the one that was checked" +
      ". Copy the set into a folder nothing else writes to and run this again"
    );
  }
  const fit = schemaFitProblem(copy.migrations, copy.releaseMigrations);
  if (fit) {
    return changed + "the copy's database does not fit this release (" + fit + ")";
  }
  return null;
}

/** The newest folder an earlier run of "new-machine" moved the fresh state
 *  folder to (`<state folder>.before-restore-<time>`), or null. */
function keptFolderOfEarlierRun(stateDir: string): string | null {
  const prefix = basename(stateDir) + ".before-restore-";
  let names: string[];
  try {
    names = readdirSync(dirname(stateDir));
  } catch {
    return null;
  }
  // Only a real folder whose name ends in the time this command writes
  // (compactUtc) counts: a stray file with the same beginning does not. The
  // time in the name sorts as text: the last one is the newest.
  const kept = names
    .filter((name) => name.startsWith(prefix) && /^\d{8}T\d{6}Z$/.test(name.slice(prefix.length)))
    .filter((name) => {
      const entry = lstatSync(join(dirname(stateDir), name), { throwIfNoEntry: false });
      return Boolean(entry && entry.isDirectory() && !entry.isSymbolicLink());
    })
    .sort();
  return kept.length > 0 ? join(dirname(stateDir), kept[kept.length - 1]!) : null;
}

/** The lock file every DeckTerm server (and this command) creates in the
 *  state folder (backend/services/state-ownership.ts), with SQLite's journal
 *  of it: present even in a folder that holds nothing else. */
function isOwnershipLockFile(name: string): boolean {
  return name === "state-owner.lock.sqlite" || name.startsWith("state-owner.lock.sqlite-");
}

function compactUtc(now: Date): string {
  return now.toISOString().replace(/[-:]/g, "").replace(/\.\d{3}Z$/, "Z");
}

function verifiedSet(manifestPath: string): VerifiedBackup {
  try {
    return verifyBackup(manifestPath);
  } catch (error) {
    const code = (error as NodeJS.ErrnoException)?.code;
    const path = (error as NodeJS.ErrnoException)?.path;
    if (code === "ENOENT") {
      refuse(
        "a file of the backup set is missing: " + basename(String(path ?? manifestPath)) +
          ". Copy the whole set into one folder: the manifest, the database and, when the manifest lists one, the audit anchor",
      );
    }
    refuse("the backup set does not pass its check: " + (error instanceof Error ? error.message : String(error)));
  }
}

/**
 * The end of the restore: every company sign-in session in the restored
 * database is ended and every sign-in in progress removed, in the private
 * copy before it is published, with one audit row. The sign-in design keeps
 * old sign-ins from coming back to life (install guide 8.10); a backup holds
 * the sessions that were live when it ran, including ones ended since.
 */
function endSignIns(
  server: ServerModules,
  databasePath: string,
  backupId: string,
  now: Date,
): { sessionsRevoked: number; loginTransactionsDeleted: number } {
  const { revokeAllSessions, writeAuditEvent } = server;
  const db = new Database(databasePath);
  try {
    return db.transaction(() => {
      const counts = revokeAllSessions(db, { now, reason: "command_line" });
      writeAuditEvent(db, {
        action: "auth.sessions.revoke_all",
        resourceType: "auth_session",
        decision: "allow",
        reason: "restore",
        data: { ...counts, source: "scripts/restore-state.ts", backupId },
        now,
      });
      return counts;
    })();
  } finally {
    db.close();
  }
}

export async function restoreOntoNewInstall(options: NewMachineRestoreOptions): Promise<NewMachineRestoreResult> {
  const server = await serverModules();
  const now = options.now ?? new Date();
  const uid = process.getuid?.();

  // The state folder: a real folder of this account, private, as the
  // installer made it.
  if (!isAbsolute(options.stateDir)) refuse("the state folder (DECKTERM_STATE_DIR) must be an absolute path");
  const stateDir = resolve(options.stateDir);
  const folder = lstatSync(stateDir, { throwIfNoEntry: false });
  if (!folder) {
    const kept = keptFolderOfEarlierRun(stateDir);
    if (kept) {
      refuse(
        "there is no state folder at " + stateDir + ", but " + kept +
          " is there: an earlier restore stopped half-way. Move that folder back to the state folder's path, then run this again",
      );
    }
    refuse(
      "there is no state folder at " + stateDir +
        ": install DeckTerm on this machine first (install.sh with the same options as on the old machine), stop it, then run this again",
    );
  }
  if (
    folder.isSymbolicLink() ||
    !folder.isDirectory() ||
    (uid != null && folder.uid !== uid) ||
    (folder.mode & 0o077) !== 0
  ) {
    refuse(stateDir + " must be a real folder (not a link) owned by this account with mode 0700");
  }
  if (realpathSync(stateDir) !== stateDir) {
    refuse("the path of the state folder " + stateDir + " passes through a link; use its real path");
  }
  // Only DeckTerm's own state folder is moved aside: a folder that holds
  // something but no DeckTerm database is some other folder, most likely
  // named by a wrong DECKTERM_STATE_DIR. An empty folder (or one with only the
  // lock file a server leaves) is a fresh install that has not started yet.
  const stray = readdirSync(stateDir).filter((name) => !isOwnershipLockFile(name));
  if (stray.length > 0 && !stray.includes("deckterm.db")) {
    refuse(
      "the folder " + stateDir + " does not look like DeckTerm's state folder (it has files but no deckterm.db): check DECKTERM_STATE_DIR in the settings file",
    );
  }

  // The backup set: complete, unchanged, and of this release's schema.
  const manifestPath = resolve(options.manifestPath);
  if (isWithin(stateDir, manifestPath)) {
    refuse(
      "the backup set lies inside the state folder, which this command moves aside; copy the set into a folder of its own, for example ~/deckterm-restore/backups/",
    );
  }
  const verified = verifiedSet(manifestPath);
  const setHolder = dirname(dirname(verified.manifestPath));
  if (isWithin(setHolder, stateDir)) {
    refuse(
      "the set's folder " + dirname(verified.manifestPath) +
        " sits in a folder that also holds the state folder; copy the set into a folder of its own, for example ~/deckterm-restore/backups/",
    );
  }
  const release = options.releaseMigrations ?? (await releaseMigrationVersions());
  const problem = schemaFitProblem(archiveMigrationVersions(verified.databasePath), release);
  if (problem) refuse(problem);

  // A running server holds this lock for as long as it runs.
  let lease: { release(): void };
  try {
    lease = server.acquireStateOwnership(stateDir);
  } catch (error) {
    if (String((error as Error).message).includes("already owned")) {
      refuse(
        "DeckTerm is running on this state folder: stop it first (systemctl --user stop deckterm.service), then run this again",
      );
    }
    refuse((error as Error).message);
  }

  try {
    // Only a fresh install: nobody in it yet, so nothing of value is set aside.
    const freshDb = join(stateDir, "deckterm.db");
    if (existsSync(freshDb)) {
      let people = 0;
      // Read-write but query-only: a read-only connection to a database in
      // WAL mode leaves its -wal and -shm files behind; this one removes them
      // again when it closes (no server runs: the lock above is ours).
      const db = new Database(freshDb, { create: false, readwrite: true });
      try {
        db.exec("PRAGMA query_only = 1");
        const table = db
          .query("SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'users'")
          .get();
        if (table) people = Number((db.query("SELECT COUNT(*) AS n FROM users").get() as { n: number }).n);
      } finally {
        db.close();
      }
      if (people > 0) {
        refuse(
          "the state folder " + stateDir + " already has " + people + (people === 1 ? " person" : " people") +
            " in it: this command only replaces the empty state of a fresh install on a new machine. To go back to a backup on this server, follow docs/upgrade-and-backup-runbook.md, section 5",
        );
      }
    }

    const kept = stateDir + ".before-restore-" + compactUtc(now);
    if (existsSync(kept)) refuse(kept + " exists already; move it away first");
    renameDirectoryNoReplace(stateDir, kept);

    let counts = { sessionsRevoked: 0, loginTransactionsDeleted: 0 };
    let restored: RestoreStateResult;
    try {
      // Inside this block, so a failure here also puts the fresh folder back.
      fsyncPath(dirname(stateDir));
      restored = restoreStateBackup({
        manifestPath: verified.manifestPath,
        destinationDir: stateDir,
        now,
        beforePublish: (staging) => {
          // What is published is what was checked above.
          const receipt = JSON.parse(readFileSync(join(staging, "RESTORE_RECEIPT.json"), "utf8")) as {
            backupId?: unknown;
            databaseSha256?: unknown;
          };
          const changed = stagedCopyProblem({
            receiptBackupId: receipt.backupId,
            migrations: archiveMigrationVersions(join(staging, "deckterm.db")),
            checkedBackupId: verified.manifest.backupId,
            receiptDatabaseSha256: receipt.databaseSha256,
            checkedDatabaseSha256: verified.manifest.database.sha256,
            releaseMigrations: release,
          });
          if (changed) refuse(changed);
          counts = endSignIns(server, join(staging, "deckterm.db"), verified.manifest.backupId, now);
        },
      });
    } catch (error) {
      // Nothing was published: put the fresh folder back where it was.
      try {
        renameDirectoryNoReplace(kept, stateDir);
      } catch {
        throw new Error(
          (error instanceof Error ? error.message : String(error)) +
            "; the fresh install's state folder is still at " + kept + ": move it back to " + stateDir + " by hand",
        );
      }
      throw error;
    }
    return {
      backupId: verified.manifest.backupId,
      stateDir,
      keptFreshStateDir: kept,
      receiptPath: restored.receiptPath,
      sessionsEnded: counts.sessionsRevoked,
      signInsInProgressRemoved: counts.loginTransactionsDeleted,
    };
  } finally {
    lease.release();
  }
}

function usage(): never {
  console.error(
    "Usage: bun scripts/restore-state.ts verify <manifest> | restore <manifest> <new-absolute-destination> | new-machine <manifest>\n" +
      "  new-machine: with DECKTERM_STATE_DIR from the settings file (bun --env-file=...), on a fresh, stopped install",
  );
  process.exit(2);
}

if (import.meta.main) {
  const [command, manifestPath, destinationDir, ...extra] =
    process.argv.slice(2);
  try {
    if (
      command === "verify" &&
      manifestPath &&
      !destinationDir &&
      extra.length === 0
    ) {
      const verified = verifyBackup(manifestPath);
      console.log(
        JSON.stringify({
          manifestPath: verified.manifestPath,
          databasePath: verified.databasePath,
          backupId: verified.manifest.backupId,
          verified: true,
        }),
      );
    } else if (
      command === "restore" &&
      manifestPath &&
      destinationDir &&
      extra.length === 0
    ) {
      console.log(
        JSON.stringify(restoreStateBackup({ manifestPath, destinationDir })),
      );
    } else if (
      command === "new-machine" &&
      manifestPath &&
      !destinationDir &&
      extra.length === 0
    ) {
      const stateDir = process.env.DECKTERM_STATE_DIR;
      if (!stateDir) {
        refuse(
          "DECKTERM_STATE_DIR is not set: run this with --env-file=$HOME/apps/deckterm/shared/.env, as the install guide shows",
        );
      }
      const done = await restoreOntoNewInstall({ manifestPath, stateDir });
      console.log(
        [
          "Restored backup " + done.backupId + " into " + done.stateDir + ".",
          "Ended " + done.sessionsEnded + " company sign-in session(s) and removed " +
            done.signInsInProgressRemoved + " sign-in(s) in progress: everyone signs in again.",
          "The fresh install's state folder was kept as " + done.keptFreshStateDir +
            "; delete it once DeckTerm runs with the restored state.",
          "Next: systemctl --user start deckterm.service",
        ].join("\n"),
      );
    } else {
      usage();
    }
  } catch (error) {
    if (error instanceof RestoreRefusedError) {
      console.error(`restore-state refused: ${error.message}; nothing was changed`);
      process.exit(1);
    }
    console.error(
      `restore-state failed: ${error instanceof Error ? error.message : String(error)}`,
    );
    process.exit(1);
  }
}
