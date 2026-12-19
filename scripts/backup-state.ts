// Create and verify a SQLite-consistent DeckTerm foundation-state backup.
//
// A backup set is complete only when its manifest exists. The database and
// optional audit anchor are staged with private permissions, hashed, and the
// database passes SQLite integrity_check before the manifest is atomically
// published. A separate SQLite transaction serializes backup jobs without a
// stale PID-file protocol.
import { Database } from "bun:sqlite";
import { createHash, randomUUID } from "node:crypto";
import {
  chmodSync,
  closeSync,
  constants,
  copyFileSync,
  existsSync,
  fsyncSync,
  lstatSync,
  mkdirSync,
  openSync,
  readFileSync,
  readSync,
  readdirSync,
  realpathSync,
  renameSync,
  rmSync,
  statSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { basename, dirname, isAbsolute, join, resolve } from "node:path";

export interface RunBackupOptions {
  stateDir: string;
  keep?: number;
  now?: Date;
  /** false: delete no older set in this run (the command asks for this when
   *  the number it was given is unclear). Default true; a value of
   *  DECKTERM_BACKUP_KEEP in the environment that is set but is not a whole
   *  number of at least 1 also turns it off when keep is not given. */
  prune?: boolean;
}

export interface RunBackupResult {
  backupPath: string;
  manifestPath: string;
  anchorPath: string | null;
  pruned: string[];
}

export interface BackupFileMetadata {
  fileName: string;
  bytes: number;
  sha256: string;
}

export interface BackupManifestV2 {
  version: 2;
  backupId: string;
  createdAt: string;
  source: {
    fileName: "deckterm.db";
    bytes: number;
  };
  database: BackupFileMetadata & {
    integrityCheck: "ok";
  };
  auditAnchor: BackupFileMetadata | null;
}

export interface VerifiedBackup {
  manifestPath: string;
  databasePath: string;
  auditAnchorPath: string | null;
  manifest: BackupManifestV2;
}

const DB_FILE_NAME = "deckterm.db";
const BACKUPS_DIR_NAME = "backups";
const AUDIT_ANCHOR_FILE_NAME = "audit-anchor.log";
const BACKUP_LOCK_FILE_NAME = ".backup-owner.sqlite";

const BACKUP_MANIFEST_RE = /^deckterm-(\d{8}T\d{6}Z)\.manifest\.json$/;
const KEEP_NAME = "DECKTERM_BACKUP_KEEP";
const DEFAULT_KEEP = 7;
const SHA256_RE = /^[a-f0-9]{64}$/;

function formatUtcTimestamp(now: Date): string {
  const iso = now.toISOString();
  return (
    iso.slice(0, 4) +
    iso.slice(5, 7) +
    iso.slice(8, 10) +
    "T" +
    iso.slice(11, 13) +
    iso.slice(14, 16) +
    iso.slice(17, 19) +
    "Z"
  );
}

export function sha256OfFile(path: string): string {
  const hash = createHash("sha256");
  const buffer = Buffer.allocUnsafe(1024 * 1024);
  const fd = openSync(path, "r");
  try {
    let bytesRead = 0;
    while ((bytesRead = readSync(fd, buffer, 0, buffer.length, null)) > 0) {
      hash.update(buffer.subarray(0, bytesRead));
    }
  } finally {
    closeSync(fd);
  }
  return hash.digest("hex");
}

function requireSafeOwnedDirectory(path: string, label: string): string {
  const entry = lstatSync(path);
  const uid = process.getuid?.();
  if (
    entry.isSymbolicLink() ||
    !entry.isDirectory() ||
    (uid != null && entry.uid !== uid)
  ) {
    throw new Error(
      `${label} must be a real directory owned by the service account`,
    );
  }
  return realpathSync(path);
}

function requireSafeFile(path: string, label: string): void {
  const entry = lstatSync(path);
  const uid = process.getuid?.();
  if (
    entry.isSymbolicLink() ||
    !entry.isFile() ||
    entry.nlink !== 1 ||
    (uid != null && entry.uid !== uid)
  ) {
    throw new Error(
      `${label} must be a regular file owned by the service account`,
    );
  }
}

function requirePrivateFile(path: string, label: string): void {
  requireSafeFile(path, label);
  if ((statSync(path).mode & 0o077) !== 0) {
    throw new Error(`${label} must not be accessible by group or other users`);
  }
}

function assertFileMetadata(value: unknown, label: string): BackupFileMetadata {
  if (!value || typeof value !== "object") {
    throw new Error(`${label} metadata is missing`);
  }
  const record = value as Record<string, unknown>;
  if (
    typeof record.fileName !== "string" ||
    !Number.isSafeInteger(record.bytes) ||
    Number(record.bytes) < 0 ||
    typeof record.sha256 !== "string" ||
    !SHA256_RE.test(record.sha256)
  ) {
    throw new Error(`${label} metadata is invalid`);
  }
  return {
    fileName: record.fileName,
    bytes: Number(record.bytes),
    sha256: record.sha256,
  };
}

function readManifestV2(manifestPath: string): BackupManifestV2 {
  const manifestName = basename(manifestPath);
  const nameMatch = manifestName.match(BACKUP_MANIFEST_RE);
  if (!nameMatch) {
    throw new Error(`Backup manifest has an invalid filename: ${manifestName}`);
  }

  let value: unknown;
  try {
    value = JSON.parse(readFileSync(manifestPath, "utf8"));
  } catch (error) {
    throw new Error(`Backup manifest is not valid JSON: ${manifestPath}`, {
      cause: error,
    });
  }
  if (!value || typeof value !== "object") {
    throw new Error("Backup manifest must be a JSON object");
  }
  const record = value as Record<string, unknown>;
  if (record.version !== 2 || record.backupId !== nameMatch[1]) {
    throw new Error("Backup manifest version or backup ID is invalid");
  }
  if (
    typeof record.createdAt !== "string" ||
    !Number.isFinite(Date.parse(record.createdAt))
  ) {
    throw new Error("Backup manifest createdAt is invalid");
  }

  const source = record.source as Record<string, unknown> | undefined;
  if (
    !source ||
    source.fileName !== DB_FILE_NAME ||
    !Number.isSafeInteger(source.bytes) ||
    Number(source.bytes) < 0
  ) {
    throw new Error("Backup manifest source metadata is invalid");
  }

  const databaseRecord = record.database as Record<string, unknown> | undefined;
  const database = assertFileMetadata(
    record.database,
    "backup database",
  ) as BackupManifestV2["database"];
  const expectedDbName = `deckterm-${nameMatch[1]}.db`;
  if (
    database.fileName !== expectedDbName ||
    databaseRecord?.integrityCheck !== "ok"
  ) {
    throw new Error(
      "Backup database metadata does not match the manifest filename",
    );
  }
  database.integrityCheck = "ok";

  let auditAnchor: BackupFileMetadata | null = null;
  if (record.auditAnchor !== null) {
    auditAnchor = assertFileMetadata(record.auditAnchor, "audit anchor");
    if (auditAnchor.fileName !== `deckterm-${nameMatch[1]}.audit-anchor.log`) {
      throw new Error("Audit anchor metadata does not match the backup ID");
    }
  }

  return {
    version: 2,
    backupId: nameMatch[1],
    createdAt: record.createdAt,
    source: { fileName: DB_FILE_NAME, bytes: Number(source.bytes) },
    database,
    auditAnchor,
  };
}

function verifyFile(
  path: string,
  metadata: BackupFileMetadata,
  label: string,
): void {
  requirePrivateFile(path, label);
  const actualBytes = statSync(path).size;
  if (actualBytes !== metadata.bytes) {
    throw new Error(
      `${label} size mismatch: expected ${metadata.bytes}, got ${actualBytes}`,
    );
  }
  const actualSha256 = sha256OfFile(path);
  if (actualSha256 !== metadata.sha256) {
    throw new Error(`${label} SHA-256 mismatch`);
  }
}

export function verifySqliteIntegrity(databasePath: string): void {
  const db = new Database(databasePath, { readonly: true, strict: true });
  try {
    const rows = db.query("PRAGMA integrity_check").all() as Array<{
      integrity_check: string;
    }>;
    if (
      rows.length !== 1 ||
      String(rows[0]?.integrity_check).toLowerCase() !== "ok"
    ) {
      throw new Error(
        `SQLite integrity_check failed: ${rows
          .map((row) => row.integrity_check)
          .join("; ")}`,
      );
    }
  } finally {
    db.close();
  }
}

export function verifyBackup(manifestPathInput: string): VerifiedBackup {
  const manifestPath = resolve(manifestPathInput);
  requirePrivateFile(manifestPath, "backup manifest");
  const backupsDir = requireSafeOwnedDirectory(
    dirname(manifestPath),
    "backup directory",
  );
  if (realpathSync(manifestPath) !== join(backupsDir, basename(manifestPath))) {
    throw new Error(
      "Backup manifest does not resolve directly inside its directory",
    );
  }

  const manifest = readManifestV2(manifestPath);
  const databasePath = join(backupsDir, manifest.database.fileName);
  verifyFile(databasePath, manifest.database, "backup database");
  verifySqliteIntegrity(databasePath);

  const auditAnchorPath = manifest.auditAnchor
    ? join(backupsDir, manifest.auditAnchor.fileName)
    : null;
  if (auditAnchorPath && manifest.auditAnchor) {
    verifyFile(auditAnchorPath, manifest.auditAnchor, "audit anchor");
  }

  return { manifestPath, databasePath, auditAnchorPath, manifest };
}

export function acquireBackupLock(backupsDir: string): { release(): void } {
  const lockPath = join(backupsDir, BACKUP_LOCK_FILE_NAME);
  if (existsSync(lockPath)) {
    requireSafeFile(lockPath, "backup ownership file");
  }

  let lock: Database | undefined;
  try {
    lock = new Database(lockPath, { create: true, strict: true });
    chmodSync(lockPath, 0o600);
    lock.exec("PRAGMA busy_timeout = 0; BEGIN EXCLUSIVE");
    lock.exec("CREATE TABLE IF NOT EXISTS backup_owner (owner INTEGER)");
  } catch (error) {
    lock?.close();
    throw new Error(
      "Another DeckTerm backup is running, or the backup lock cannot be acquired",
      { cause: error },
    );
  }

  let released = false;
  return {
    release() {
      if (released) return;
      released = true;
      try {
        lock!.exec("ROLLBACK");
      } finally {
        lock!.close();
      }
    },
  };
}

function writePrivateFileExclusive(path: string, data: string): void {
  const fd = openSync(path, "wx", 0o600);
  try {
    writeFileSync(fd, data, "utf8");
    fsyncSync(fd);
  } finally {
    closeSync(fd);
  }
}

function fsyncDirectory(path: string): void {
  let fd: number | undefined;
  try {
    fd = openSync(path, "r");
    fsyncSync(fd);
  } finally {
    if (fd !== undefined) closeSync(fd);
  }
}

function fsyncFile(path: string): void {
  const fd = openSync(path, "r");
  try {
    fsyncSync(fd);
  } finally {
    closeSync(fd);
  }
}

/**
 * Prune only complete, currently verifiable version-2 sets. The manifest is
 * removed first, so a crash during deletion leaves uncommitted orphan data,
 * never a manifest that points at missing files.
 */
function pruneBackups(backupsDir: string, keep: number): string[] {
  const valid: VerifiedBackup[] = [];
  for (const entry of readdirSync(backupsDir, { withFileTypes: true })) {
    if (!entry.isFile() || !BACKUP_MANIFEST_RE.test(entry.name)) continue;
    try {
      valid.push(verifyBackup(join(backupsDir, entry.name)));
    } catch {
      // Corrupt, legacy, and incomplete sets are retained for operator review.
    }
  }
  valid.sort((a, b) => a.manifest.backupId.localeCompare(b.manifest.backupId));
  const toPrune = valid.slice(0, Math.max(0, valid.length - keep));
  const pruned: string[] = [];

  for (const backup of toPrune) {
    unlinkSync(backup.manifestPath);
    pruned.push(backup.manifestPath);
    unlinkSync(backup.databasePath);
    pruned.push(backup.databasePath);
    if (backup.auditAnchorPath) {
      unlinkSync(backup.auditAnchorPath);
      pruned.push(backup.auditAnchorPath);
    }
  }
  if (toPrune.length > 0) fsyncDirectory(backupsDir);
  return pruned;
}

export async function runBackup(
  opts: RunBackupOptions,
): Promise<RunBackupResult> {
  const stateDir = resolve(opts.stateDir);
  // The environment is an outside source: only a whole number of at least 1
  // from it decides how many sets stay. Any other value that is set leaves
  // every older set in place in this run (the command says why on stderr).
  const fromEnv = keepValue(process.env[KEEP_NAME]);
  const envKeep = fromEnv === undefined ? undefined : wholeKeep(fromEnv);
  const keep = normalizeKeep(opts.keep ?? envKeep ?? DEFAULT_KEEP);
  const prune =
    opts.prune !== false &&
    (opts.keep !== undefined || fromEnv === undefined || envKeep !== undefined);
  const now = opts.now ?? new Date();
  const backupId = formatUtcTimestamp(now);

  const realStateDir = requireSafeOwnedDirectory(
    stateDir,
    "DeckTerm state directory",
  );
  const sourceDb = join(realStateDir, DB_FILE_NAME);
  if (!existsSync(sourceDb)) {
    throw new Error(`DeckTerm state DB not found at ${sourceDb}`);
  }
  requireSafeFile(sourceDb, "state DB");

  const backupsDir = join(realStateDir, BACKUPS_DIR_NAME);
  if (!existsSync(backupsDir)) {
    mkdirSync(backupsDir, { recursive: false, mode: 0o700 });
  }
  if (
    requireSafeOwnedDirectory(backupsDir, "backups directory") !== backupsDir
  ) {
    throw new Error(
      "Backups directory does not resolve directly under the state dir",
    );
  }
  chmodSync(backupsDir, 0o700);

  const lock = acquireBackupLock(backupsDir);
  const databaseName = `deckterm-${backupId}.db`;
  const manifestName = `deckterm-${backupId}.manifest.json`;
  const anchorName = `deckterm-${backupId}.audit-anchor.log`;
  const backupPath = join(backupsDir, databaseName);
  const manifestPath = join(backupsDir, manifestName);
  const anchorDestPath = join(backupsDir, anchorName);
  const anchorSrc = join(realStateDir, AUDIT_ANCHOR_FILE_NAME);
  const stageId = `${process.pid}-${randomUUID()}`;
  const stagedDb = join(backupsDir, `.${databaseName}.${stageId}.partial`);
  const stagedManifest = join(
    backupsDir,
    `.${manifestName}.${stageId}.partial`,
  );
  const stagedAnchor = join(backupsDir, `.${anchorName}.${stageId}.partial`);
  let databasePublished = false;
  let anchorPublished = false;
  let manifestPublished = false;

  try {
    for (const path of [backupPath, manifestPath, anchorDestPath]) {
      if (existsSync(path)) {
        throw new Error(`Backup destination already exists: ${path}`);
      }
    }

    const source = new Database(sourceDb, { strict: true });
    try {
      source.exec(`VACUUM INTO '${stagedDb.replace(/'/g, "''")}'`);
    } finally {
      source.close();
    }
    chmodSync(stagedDb, 0o600);
    verifySqliteIntegrity(stagedDb);
    fsyncFile(stagedDb);

    const database: BackupManifestV2["database"] = {
      fileName: databaseName,
      bytes: statSync(stagedDb).size,
      sha256: sha256OfFile(stagedDb),
      integrityCheck: "ok",
    };

    let auditAnchor: BackupFileMetadata | null = null;
    if (existsSync(anchorSrc)) {
      requireSafeFile(anchorSrc, "audit anchor log");
      copyFileSync(anchorSrc, stagedAnchor, constants.COPYFILE_EXCL);
      chmodSync(stagedAnchor, 0o600);
      fsyncFile(stagedAnchor);
      auditAnchor = {
        fileName: anchorName,
        bytes: statSync(stagedAnchor).size,
        sha256: sha256OfFile(stagedAnchor),
      };
    }

    const manifest: BackupManifestV2 = {
      version: 2,
      backupId,
      createdAt: now.toISOString(),
      source: { fileName: DB_FILE_NAME, bytes: statSync(sourceDb).size },
      database,
      auditAnchor,
    };
    writePrivateFileExclusive(
      stagedManifest,
      `${JSON.stringify(manifest, null, 2)}\n`,
    );

    renameSync(stagedDb, backupPath);
    databasePublished = true;
    if (auditAnchor) {
      renameSync(stagedAnchor, anchorDestPath);
      anchorPublished = true;
    }
    fsyncDirectory(backupsDir);
    renameSync(stagedManifest, manifestPath);
    manifestPublished = true;
    fsyncDirectory(backupsDir);

    const pruned = prune ? pruneBackups(backupsDir, keep) : [];
    return {
      backupPath,
      manifestPath,
      anchorPath: auditAnchor ? anchorDestPath : null,
      pruned,
    };
  } catch (error) {
    if (!manifestPublished) {
      if (anchorPublished) rmSync(anchorDestPath, { force: true });
      if (databasePublished) rmSync(backupPath, { force: true });
    }
    throw error;
  } finally {
    for (const path of [stagedDb, stagedManifest, stagedAnchor]) {
      rmSync(path, { force: true });
    }
    lock.release();
  }
}

/** The keep option of runBackup, which only code gives (the tests, and the
 *  command, which passes only a whole number of at least 1): a finite number
 *  is rounded down and is at least 1; anything else is the default. Values
 *  from the environment or a settings file never reach this rounding: they
 *  go through wholeKeep, and any other value deletes nothing. */
function normalizeKeep(raw: number): number {
  return Number.isFinite(raw) ? Math.max(1, Math.floor(raw)) : DEFAULT_KEEP;
}

/** A value of DECKTERM_BACKUP_KEEP, or undefined when it is absent, empty or
 *  only blanks: an administrator who blanks the line means the default, not
 *  "keep one". The next source then applies. */
function keepValue(raw: string | undefined): string | undefined {
  return raw === undefined || raw.trim() === "" ? undefined : raw;
}

/** The two file calls of keepFromSettingsFile, so that a test can stand in
 *  for the states between them. */
export type SettingsFileIo = {
  read: (path: string) => Buffer;
  lstat: (path: string) => { isSymbolicLink(): boolean };
};

const REAL_SETTINGS_FILE_IO: SettingsFileIo = {
  read: (path) => readFileSync(path),
  lstat: (path) => lstatSync(path),
};

/**
 * After a read that found nothing. "There is no such file" (the default
 * applies and older sets are deleted) is the answer only when a second look,
 * at the name itself, also finds nothing. A link at the name leads nowhere
 * (a release's .env is a link to the shared settings file, so something was
 * meant to be read there), a file there appeared meanwhile, and a look that
 * fails for any other reason shows nothing: each is unclear, and an unclear
 * answer deletes nothing.
 */
function nothingAtTheName(path: string, io: SettingsFileIo): { problem: string; missing?: true } {
  // A trailing slash makes the look follow a link, which would hide one whose
  // target is gone.
  const name = path.replace(/\/+$/, "") || "/";
  try {
    return {
      problem: io.lstat(name).isSymbolicLink() ? "it is a link that leads nowhere" : "it appeared while it was being read",
    };
  } catch (error) {
    const code = (error as NodeJS.ErrnoException)?.code;
    if (code === "ENOENT") return { problem: "there is no such file", missing: true };
    return { problem: `it cannot be looked at (${code ?? "unknown error"})` };
  }
}

/**
 * Reads one name, DECKTERM_BACKUP_KEEP, from a settings file, as data: the
 * file is parsed with the settings-file parser and nothing of it enters the
 * environment. value is undefined when the file does not name it; problem
 * says in plain words why the file could not be used (it never holds a value
 * from the file).
 */
export async function keepFromSettingsFile(
  path: string,
  io: SettingsFileIo = REAL_SETTINGS_FILE_IO,
): Promise<{ value?: string; problem?: string; missing?: true }> {
  let bytes: Buffer;
  try {
    bytes = io.read(path);
  } catch (error) {
    const code = (error as NodeJS.ErrnoException)?.code;
    if (code === "ENOENT") return nothingAtTheName(path, io);
    return {
      problem:
        code === "EACCES" || code === "EPERM"
          ? "permission denied"
          : code === "EISDIR"
            ? "it is a folder"
            : `it cannot be read (${code ?? "unknown error"})`,
    };
  }
  let text: string;
  try {
    text = new TextDecoder("utf-8", { fatal: true }).decode(bytes);
  } catch {
    return { problem: "it is not UTF-8 text" };
  }
  // A line that ends in a backslash is joined with the next one by this
  // project's parser, while Bun's own loader, which read the number before,
  // kept the backslash: the two do not agree on the value, so the number is
  // not taken on either's word.
  if (text.split("\n").some((line) => /(?<!\\)(?:\\\\)*\\\r?$/.test(line))) {
    return { problem: "a line ends in a backslash, so the number is unclear" };
  }
  // Loaded only here, so the release driver's trusted copies of this file
  // (backup and restore tools copied without the rest of the release) still
  // need nothing beside them for --verify and for restore.
  let parse: (content: string) => { values: Record<string, string> };
  try {
    parse = (await import("../backend/env-file")).parseEnvFile;
  } catch {
    return {
      problem: "the settings-file reader backend/env-file.ts is not beside this script",
    };
  }
  const values = parse(text).values;
  // A file that ends inside an unfinished quoted value or a continued line
  // reads differently once anything follows; what it means is unclear.
  const extended = parse(text + "\n#\n").values;
  const names = new Set([...Object.keys(values), ...Object.keys(extended)]);
  for (const name of names) {
    if (values[name] !== extended[name]) {
      return {
        problem:
          "it ends inside an unfinished quoted value or a continued line",
      };
    }
  }
  return { value: keepValue(Object.hasOwn(values, KEEP_NAME) ? values[KEEP_NAME] : undefined) };
}

/** A value that Number() reads as a finite number ("30", "3e1", " 30 ").
 *  Text such as "30 # monthly" is not one: the settings-file parser keeps a
 *  comment after an unquoted value, where Bun's own loader dropped it. */
function isNumber(value: string): boolean {
  return Number.isFinite(Number(value));
}

/** The number of sets to keep when the value is a whole number of at least 1
 *  ("7", " 7 ", "7e0"), else undefined. 0, a negative number and a fraction
 *  such as 0.5 or 7.5 are numbers too, but none says clearly how many sets
 *  to keep: 0 most likely meant "keep everything", and rounding it up to 1
 *  would delete every older set but one. */
function wholeKeep(value: string): number | undefined {
  const n = Number(value);
  return Number.isInteger(n) && n >= 1 ? n : undefined;
}

const NOTHING_DELETED = "no older backup set was deleted in this run";
const HOW_TO_WRITE = `write the number alone on its line, with no comment after it (for example ${KEEP_NAME}=${DEFAULT_KEEP})`;
const HOW_TO_WRITE_WHOLE = `write a whole number of at least 1, the number of newest sets to keep (for example ${KEEP_NAME}=${DEFAULT_KEEP})`;

/**
 * The number of sets the command keeps. Precedence, first match wins:
 * 1. the keep option of runBackup (for callers in code; the command itself
 *    has no such option),
 * 2. DECKTERM_BACKUP_KEEP in the environment (the timer units set it),
 * 3. DECKTERM_BACKUP_KEEP in the settings file named with --settings-file
 *    (the wrapper names its own release's file), read as data
 *    (keepFromSettingsFile),
 * 4. the default, 7.
 * An empty or all-blank value counts as not set, so the next source applies.
 * Only a whole number of at least 1 decides how many sets stay. A value that
 * is set but is not a number, a number that is not a whole number of at
 * least 1 (0, a negative number, a fraction such as 0.5 or 7.5), and a named
 * settings file that exists but cannot be read or understood, never delete:
 * the backup runs, deletes no older set in that run (prune: false) and one
 * line on stderr says why and how to write the number (a link whose target
 * is gone counts as a file that cannot be read). A named file that does not
 * exist means the default, with one line (the wrapper names its release's
 * settings file, which an installed release always has, so its absence is
 * worth saying). No value is printed.
 * Without --settings-file no settings file is read: the tool never guesses
 * where its release is (the release driver starts its own copy of this file
 * directly, and passes its settings with --env-file). The wrapper starts Bun
 * with --no-env-file, so a .env in the folder the command is started in plays
 * no part. keep undefined, when nothing names a number, leaves the default
 * to runBackup.
 */
async function commandKeep(
  settingsFile: string | undefined,
): Promise<{ keep?: number; prune: boolean }> {
  const fromEnv = keepValue(process.env[KEEP_NAME]);
  if (fromEnv !== undefined) {
    const keep = wholeKeep(fromEnv);
    if (keep !== undefined) return { keep, prune: true };
    console.error(
      isNumber(fromEnv)
        ? `backup: ${KEEP_NAME} in the environment is not a whole number of at least 1, so ${NOTHING_DELETED}; ${HOW_TO_WRITE_WHOLE}`
        : `backup: ${KEEP_NAME} in the environment is not a number, so ${NOTHING_DELETED}; ${HOW_TO_WRITE}`,
    );
    return { prune: false };
  }
  if (settingsFile === undefined) return { prune: true };
  const found = await keepFromSettingsFile(settingsFile);
  if (found.missing) {
    console.error(
      `backup: the settings file ${settingsFile} could not be read for ${KEEP_NAME} (${found.problem}); keeping the default of ${DEFAULT_KEEP} backup sets`,
    );
    return { prune: true };
  }
  if (found.problem) {
    console.error(
      `backup: the settings file ${settingsFile} could not be read for ${KEEP_NAME} (${found.problem}); ${NOTHING_DELETED}`,
    );
    return { prune: false };
  }
  if (found.value === undefined) return { prune: true };
  if (!isNumber(found.value)) {
    console.error(
      `backup: ${KEEP_NAME} in the settings file ${settingsFile} is not a number, so ${NOTHING_DELETED}; ${HOW_TO_WRITE}`,
    );
    return { prune: false };
  }
  const keep = wholeKeep(found.value);
  if (keep === undefined) {
    console.error(
      `backup: ${KEEP_NAME} in the settings file ${settingsFile} is not a whole number of at least 1, so ${NOTHING_DELETED}; ${HOW_TO_WRITE_WHOLE}`,
    );
    return { prune: false };
  }
  return { keep, prune: true };
}

function usage(): never {
  console.error(
    "Usage: bash scripts/backup-state.sh [--json] [--use-server-state-default] | bash scripts/backup-state.sh --verify <manifest-path>\n" +
      "The wrapper names its release's settings file with --settings-file <absolute path>; scripts/backup-state.ts started directly takes that option at most once.",
  );
  process.exit(2);
}

/** Takes --settings-file <absolute path> (at most once, anywhere) out of the
 *  arguments; a missing value, a second one or a relative path is a usage
 *  error. */
function takeSettingsFile(argv: string[]): { args: string[]; settingsFile?: string } {
  const args: string[] = [];
  let settingsFile: string | undefined;
  for (let i = 0; i < argv.length; i++) {
    if (argv[i] !== "--settings-file") {
      args.push(argv[i]!);
      continue;
    }
    const value = argv[i + 1];
    if (settingsFile !== undefined || value === undefined || !isAbsolute(value)) usage();
    settingsFile = value;
    i++;
  }
  return { args, settingsFile };
}

if (import.meta.main) {
  // --settings-file is taken in both modes; --verify ignores it.
  const { args, settingsFile } = takeSettingsFile(process.argv.slice(2));
  if (args[0] === "--verify") {
    if (args.length !== 2) usage();
    try {
      const verified = verifyBackup(args[1]);
      console.log(JSON.stringify(verified));
    } catch (error) {
      console.error(
        `backup verification failed: ${
          error instanceof Error ? error.message : String(error)
        }`,
      );
      process.exit(1);
    }
  } else {
    const createFlags = new Set(args);
    if (
      createFlags.size !== args.length ||
      [...createFlags].some(
        (flag) => flag !== "--json" && flag !== "--use-server-state-default",
      )
    ) {
      usage();
    }
    const useServerStateDefault = createFlags.has("--use-server-state-default");
    // The standalone backup CLI stays explicit and fail closed. The reviewed
    // deploy driver may opt into the server's exact legacy default so an old
    // installation that omitted DECKTERM_STATE_DIR can take its required
    // pre-promotion backup without changing production configuration.
    const stateDir =
      process.env.DECKTERM_STATE_DIR ||
      (useServerStateDefault
        ? process.env.HOME
          ? join(process.env.HOME, ".deckterm")
          : undefined
        : undefined);
    if (!stateDir) {
      console.error("DECKTERM_STATE_DIR must be set");
      process.exit(1);
    }
    commandKeep(settingsFile)
      .then(({ keep, prune }) => runBackup({ stateDir, keep, prune }))
      .then((result) => {
        console.log(
          createFlags.has("--json")
            ? JSON.stringify(result)
            : result.backupPath,
        );
      })
      .catch((error) => {
        console.error(
          `backup failed: ${error instanceof Error ? error.message : String(error)}`,
        );
        process.exit(1);
      });
  }
}
