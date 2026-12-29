import type { Database } from "bun:sqlite";
import {
  canonicalizeLexical,
  FsExecError,
  getFsExecutor,
  type FsExecutor,
  type FsExecutorContext,
  type FsIdentity,
} from "./fs-executor";

export const FILE_TRASH_DIR = ".deckterm-trash";
export const FILE_TRASH_RETENTION_DAYS = 30;

// A "pending_" state stays only while its operation can still finish: after
// a crash, or when the root helper is busy or away (canPass below), and the
// next list or action resumes it. Any other failure gives the item a final
// state: a failed restore goes back to "ready" with its reason, a failed move
// or purge goes to "error", where "Delete permanently" is the way out.
// A move that never happened (the file changed or went away first) closes its
// record at once as "purged" with purged_at empty and the reason in last_error.
type TrashStatus =
  | "pending_move"
  | "ready"
  | "pending_restore"
  | "restored"
  | "pending_purge"
  | "purged"
  | "error";

export type FileTrashErrorCode =
  | "not_found"
  | "binding_changed"
  | "invalid_path"
  | "unsupported_entry"
  | "collision"
  | "identity_changed"
  | "invalid_state"
  | "not_moved";

export class FileTrashError extends Error {
  constructor(
    readonly code: FileTrashErrorCode,
    message: string,
    /** A cause that has a sentence of its own on the page (`byDetail` in
     *  web/access-denied.js). */
    readonly detail?: "no_trash_place",
  ) {
    super(message);
    this.name = "FileTrashError";
  }
}

/** The field `detail` of an answer, for a failure that names such a cause. */
export function trashErrorDetail(err: unknown): { detail?: string } {
  return err instanceof FileTrashError && err.detail ? { detail: err.detail } : {};
}

/** The route must build this from its current actor, a freshly authorized
 * scoped root, and resolveExecFsContext. Persisted rows remain bound to every
 * field, so a revoked/replaced Unix mapping cannot restore or purge an item. */
export type FileTrashBinding = {
  actorId: string;
  rootId: string;
  root: string;
  fsContext: FsExecutorContext;
};

export type FileTrashItem = {
  id: string;
  originalRelPath: string;
  kind: "file" | "dir";
  size: number;
  mode: number;
  deletedAt: string;
  expiresAt: string;
  status: TrashStatus;
  expired: boolean;
  lastError: string | null;
};

export type FileTrashOptions = {
  executor?: FsExecutor;
  now?: Date;
  /** The service intentionally supports only the two reviewed retention bands. */
  retentionDays?: 7 | 30;
  /** Test seam; production callers should let the service generate a random id. */
  itemId?: string;
};

type BindingSnapshot = {
  actorId: string;
  rootId: string;
  rootPath: string;
  execKind: "legacy" | "brokered";
  osUid: number;
  osGid: number;
  osUsername: string | null;
};

type TrashRow = {
  id: string;
  actor_id: string;
  root_id: string;
  root_path: string;
  exec_kind: "legacy" | "brokered";
  os_uid: number;
  os_gid: number;
  os_username: string | null;
  original_rel_path: string;
  trash_rel_path: string;
  purge_rel_path: string;
  file_kind: "file" | "dir";
  file_dev: string;
  file_ino: string;
  file_uid: number;
  file_gid: number;
  file_size: string;
  file_mtime_ns: string;
  file_mode: number;
  status: TrashStatus;
  operation_version: number;
  deleted_at: string;
  expires_at: string;
  updated_at: string;
  restored_at: string | null;
  purged_at: string | null;
  last_error: string | null;
};

const ITEM_SELECT = `
  SELECT id, actor_id, root_id, root_path, exec_kind, os_uid, os_gid,
         os_username, original_rel_path, trash_rel_path, purge_rel_path,
         file_kind, file_dev,
         file_ino, file_uid, file_gid, file_size, file_mtime_ns, file_mode,
         status, operation_version, deleted_at, expires_at, updated_at,
         restored_at, purged_at, last_error
    FROM file_trash_items`;

/** Additive service-owned schema. It is intentionally separate from the
 * numbered foundation migrations so the root integration can initialize it
 * alongside the current schema without editing foundation-state in this slice. */
export function initTrashSchema(db: Database): void {
  db.exec(`
    CREATE TABLE IF NOT EXISTS file_trash_items (
      id TEXT PRIMARY KEY,
      actor_id TEXT NOT NULL,
      root_id TEXT NOT NULL,
      root_path TEXT NOT NULL,
      exec_kind TEXT NOT NULL CHECK(exec_kind IN ('legacy','brokered')),
      os_uid INTEGER NOT NULL,
      os_gid INTEGER NOT NULL,
      os_username TEXT,
      original_rel_path TEXT NOT NULL,
      trash_rel_path TEXT NOT NULL UNIQUE,
      purge_rel_path TEXT NOT NULL UNIQUE,
      file_kind TEXT NOT NULL CHECK(file_kind IN ('file','dir')),
      file_dev TEXT NOT NULL,
      file_ino TEXT NOT NULL,
      file_uid INTEGER NOT NULL,
      file_gid INTEGER NOT NULL,
      file_size TEXT NOT NULL,
      file_mtime_ns TEXT NOT NULL,
      file_mode INTEGER NOT NULL,
      status TEXT NOT NULL CHECK(status IN (
        'pending_move','ready','pending_restore','restored',
        'pending_purge','purged','error'
      )),
      operation_version INTEGER NOT NULL DEFAULT 0,
      deleted_at TEXT NOT NULL,
      expires_at TEXT NOT NULL,
      updated_at TEXT NOT NULL,
      restored_at TEXT,
      purged_at TEXT,
      last_error TEXT,
      CHECK(
        (exec_kind = 'legacy' AND os_username IS NULL) OR
        (exec_kind = 'brokered' AND os_username IS NOT NULL)
      )
    );

    CREATE INDEX IF NOT EXISTS idx_file_trash_binding_status
      ON file_trash_items(
        actor_id, root_id, root_path, exec_kind, os_uid, os_gid,
        os_username, status, deleted_at
      );
    CREATE INDEX IF NOT EXISTS idx_file_trash_expiry
      ON file_trash_items(status, expires_at);

    CREATE TRIGGER IF NOT EXISTS file_trash_immutable_binding
    BEFORE UPDATE OF
      actor_id, root_id, root_path, exec_kind, os_uid, os_gid, os_username,
      original_rel_path, trash_rel_path, purge_rel_path, file_kind, file_dev, file_ino,
      file_uid, file_gid, file_size, file_mtime_ns, file_mode, deleted_at,
      expires_at
    ON file_trash_items
    BEGIN
      SELECT RAISE(ABORT, 'file trash binding and identity are immutable');
    END;
  `);
}

/** True for the reserved directory itself and every descendant. Call this on
 * scoped relative paths before every general-purpose file API operation. */
export function isReservedTrashPath(relPath: string): boolean {
  if (typeof relPath !== "string" || relPath.includes("\0")) return false;
  const segments = relPath.split("/").filter((part) => part && part !== ".");
  return segments.includes(FILE_TRASH_DIR);
}

/** Mutation guard for a directory that would carry a managed trash directory
 * along with it. General browse/read routes need only isReservedTrashPath;
 * delete and rename sources should additionally call this with current roots. */
export function containsManagedTrash(
  candidatePath: string,
  managedRoots: readonly string[],
): boolean {
  const candidate = canonicalizeLexical(candidatePath);
  if (!candidate) return false;
  if (isReservedTrashPath(candidate)) return true;
  return managedRoots.some((rawRoot) => {
    const root = canonicalizeLexical(rawRoot);
    if (!root || root === "/") return false;
    const trashPath = `${root}/${FILE_TRASH_DIR}`;
    return trashPath === candidate || trashPath.startsWith(`${candidate}/`);
  });
}

function normalizeRelPath(relPath: string): string {
  if (
    typeof relPath !== "string" ||
    relPath.length === 0 ||
    relPath.startsWith("/") ||
    relPath.includes("\0")
  ) {
    throw new FileTrashError(
      "invalid_path",
      "path must be a non-empty relative path",
    );
  }
  const segments = relPath.split("/").filter(Boolean);
  if (
    segments.length === 0 ||
    segments.some((part) => part === "." || part === "..")
  ) {
    throw new FileTrashError(
      "invalid_path",
      "path contains an invalid segment",
    );
  }
  const normalized = segments.join("/");
  if (isReservedTrashPath(normalized)) {
    throw new FileTrashError(
      "invalid_path",
      "the DeckTerm trash path is reserved",
    );
  }
  return normalized;
}

function snapshotBinding(binding: FileTrashBinding): BindingSnapshot {
  if (!binding.actorId || typeof binding.actorId !== "string") {
    throw new FileTrashError("binding_changed", "current actor is required");
  }
  const rootPath = canonicalizeLexical(binding.root);
  if (!rootPath || rootPath === "/") {
    throw new FileTrashError(
      "binding_changed",
      'The Trash needs an allowed folder other than "/": an administrator can name one beside it in ALLOWED_FILE_ROOTS.',
      "no_trash_place",
    );
  }
  if (binding.fsContext.kind === "brokered") {
    return {
      actorId: binding.actorId,
      rootId: binding.rootId,
      rootPath,
      execKind: "brokered",
      osUid: binding.fsContext.uid,
      osGid: binding.fsContext.gid,
      osUsername: binding.fsContext.osUsername,
    };
  }
  return {
    actorId: binding.actorId,
    rootId: binding.rootId,
    rootPath,
    execKind: "legacy",
    osUid: process.getuid?.() ?? -1,
    osGid: process.getgid?.() ?? -1,
    osUsername: null,
  };
}

function sameBinding(row: TrashRow, current: BindingSnapshot): boolean {
  return (
    row.actor_id === current.actorId &&
    row.root_id === current.rootId &&
    row.root_path === current.rootPath &&
    row.exec_kind === current.execKind &&
    row.os_uid === current.osUid &&
    row.os_gid === current.osGid &&
    row.os_username === current.osUsername
  );
}

function rowIdentity(row: TrashRow): FsIdentity {
  return {
    kind: row.file_kind,
    dev: row.file_dev,
    ino: row.file_ino,
    uid: row.file_uid,
    gid: row.file_gid,
    size: row.file_size,
    mtimeNs: row.file_mtime_ns,
    mode: row.file_mode,
  };
}

function sameIdentity(
  actual: FsIdentity | null,
  expected: FsIdentity,
): boolean {
  return (
    actual !== null &&
    actual.kind === expected.kind &&
    actual.dev === expected.dev &&
    actual.ino === expected.ino &&
    actual.uid === expected.uid &&
    actual.gid === expected.gid &&
    actual.size === expected.size &&
    actual.mtimeNs === expected.mtimeNs &&
    actual.mode === expected.mode
  );
}

/** A directory's size/mtime changes as an interrupted recursive purge removes
 * children. Its inode and ownership still identify the persisted quarantine. */
function sameCoreIdentity(
  actual: FsIdentity | null,
  expected: FsIdentity,
): boolean {
  return (
    actual !== null &&
    actual.kind === expected.kind &&
    actual.dev === expected.dev &&
    actual.ino === expected.ino &&
    actual.uid === expected.uid &&
    actual.gid === expected.gid &&
    actual.mode === expected.mode &&
    (expected.kind === "dir" ||
      (actual.size === expected.size && actual.mtimeNs === expected.mtimeNs))
  );
}

function publicItem(row: TrashRow, now: Date): FileTrashItem {
  return {
    id: row.id,
    originalRelPath: row.original_rel_path,
    kind: row.file_kind,
    size: Number(row.file_size),
    mode: row.file_mode,
    deletedAt: row.deleted_at,
    expiresAt: row.expires_at,
    status: row.status,
    expired: row.expires_at <= now.toISOString(),
    lastError: row.last_error,
  };
}

function findRow(db: Database, id: string): TrashRow | null {
  return db.query(`${ITEM_SELECT} WHERE id = ?`).get(id) as TrashRow | null;
}

function findBoundRow(
  db: Database,
  id: string,
  current: BindingSnapshot,
): TrashRow {
  const row = findRow(db, id);
  if (!row || row.actor_id !== current.actorId) {
    throw new FileTrashError("not_found", "trash item not found");
  }
  if (!sameBinding(row, current)) {
    throw new FileTrashError(
      "binding_changed",
      "trash item no longer matches the current root or Unix mapping",
    );
  }
  return row;
}

function changes(db: Database): number {
  const row = db.query("SELECT changes() AS count").get() as { count: number };
  return Number(row.count);
}

function casStatus(
  db: Database,
  row: TrashRow,
  status: TrashStatus,
  now: Date,
  options: {
    lastError?: string | null;
    restoredAt?: string | null;
    purgedAt?: string | null;
  } = {},
): TrashRow {
  db.query(
    `UPDATE file_trash_items
        SET status = ?, operation_version = operation_version + 1,
            updated_at = ?, last_error = ?, restored_at = COALESCE(?, restored_at),
            purged_at = COALESCE(?, purged_at)
      WHERE id = ? AND status = ? AND operation_version = ?`,
  ).run(
    status,
    now.toISOString(),
    options.lastError ?? null,
    options.restoredAt ?? null,
    options.purgedAt ?? null,
    row.id,
    row.status,
    row.operation_version,
  );
  if (changes(db) !== 1) {
    throw new FileTrashError(
      "invalid_state",
      "trash item changed concurrently",
    );
  }
  return findRow(db, row.id)!;
}

async function maybeIdentity(
  executor: FsExecutor,
  root: string,
  relPath: string,
): Promise<FsIdentity | null> {
  try {
    return await executor.identity(root, relPath);
  } catch (err) {
    if (err instanceof FsExecError && err.code === "not_found") return null;
    throw err;
  }
}

async function checkTrashDirectory(
  executor: FsExecutor,
  current: BindingSnapshot,
  createIfMissing: boolean,
): Promise<void> {
  if (createIfMissing) {
    try {
      await executor.mkdir(current.rootPath, FILE_TRASH_DIR, 0o700);
    } catch (err) {
      const exists =
        (err instanceof FsExecError && err.code === "exists") ||
        (err as { code?: string })?.code === "EEXIST";
      if (!exists) throw err;
    }
  }
  const identity = await executor.identity(current.rootPath, FILE_TRASH_DIR);
  if (identity.kind !== "dir") {
    throw new FileTrashError(
      "collision",
      "reserved trash path is not a directory",
    );
  }
  if (identity.uid !== current.osUid) {
    throw new FileTrashError(
      "binding_changed",
      "reserved trash directory is owned by a different Unix uid",
    );
  }
  if ((identity.mode & 0o7777) !== 0o700) {
    throw new FileTrashError(
      "binding_changed",
      "reserved trash directory must have mode 0700",
    );
  }
}

const itemLocks = new Map<string, Promise<void>>();

async function withItemLock<T>(id: string, fn: () => Promise<T>): Promise<T> {
  const previous = itemLocks.get(id) ?? Promise.resolve();
  let release!: () => void;
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  const queued = previous.catch(() => {}).then(() => gate);
  itemLocks.set(id, queued);
  await previous.catch(() => {});
  try {
    return await fn();
  } finally {
    release();
    if (itemLocks.get(id) === queued) itemLocks.delete(id);
  }
}

// Per error object, the items failed calls left, by item id: two calls that
// meet the same error object (a shared rejected promise of an executor, say)
// each keep their own item.
const failedItems = new WeakMap<object, Map<string, FileTrashItem>>();

/** The item as a failed restore or purge left it, when that call changed the
 * item and it is still listed with a reason; otherwise null. The route
 * answers it, so the page shows the same sentence the row will show. `id` is
 * the item the caller's own call acted on: an item another call recorded on
 * the same error object is never answered. Without `id`, the item recorded
 * last on this error. */
export function trashItemAfterFailure(
  err: unknown,
  id?: string,
): FileTrashItem | null {
  if (typeof err !== "object" || err === null) return null;
  const items = failedItems.get(err);
  if (!items) return null;
  if (id !== undefined) return items.get(id) ?? null;
  return [...items.values()].pop() ?? null;
}

/** withItemLock for a restore or purge that remembers the failed item (see
 * trashItemAfterFailure). A call that changed nothing, such as one refused
 * for another actor or binding, remembers nothing. */
function withItemLockNotingFailure<T>(
  db: Database,
  id: string,
  now: Date,
  fn: () => Promise<T>,
): Promise<T> {
  return withItemLock(id, async () => {
    const before = findRow(db, id)?.operation_version;
    try {
      return await fn();
    } catch (err) {
      const after = findRow(db, id);
      if (
        typeof err === "object" &&
        err !== null &&
        before !== undefined &&
        after &&
        after.operation_version !== before &&
        (after.status === "ready" || after.status === "error") &&
        after.last_error
      ) {
        const items = failedItems.get(err) ?? new Map<string, FileTrashItem>();
        items.delete(id);
        items.set(id, publicItem(after, now));
        failedItems.set(err, items);
      }
      throw err;
    }
  });
}

/** An error that can pass: the root helper is busy or cannot be reached. */
function canPass(err: unknown): boolean {
  return (
    err instanceof FsExecError &&
    (err.code === "isolation_busy" || err.code === "broker_unavailable")
  );
}

function failureReason(operation: string, err: unknown): string {
  if (!(err instanceof FsExecError)) return `${operation}_failed`;
  // The file helper reports an operating system error it did not map itself
  // (one inside a recursive delete, say) as io_error with Python's
  // "[Errno N] ..." text. EPERM (1) and EACCES (13) are permission failures.
  if (err.code === "io_error" && /^\[Errno (1|13)\]/.test(err.message)) {
    return `${operation}_permission`;
  }
  return `${operation}_${err.code}`;
}

function markError(
  db: Database,
  row: TrashRow,
  code: string,
  now: Date,
): TrashRow {
  return casStatus(db, row, "error", now, { lastError: code });
}

/** Nothing was moved: the file changed or went away before the move could
 * take it. The record never held a file, so it closes at once instead of
 * becoming an "error" row that speaks of restoring. It is stored as "purged"
 * with no purged_at, and last_error keeps why; no row is ever deleted. */
function closeNotMoved(
  db: Database,
  row: TrashRow,
  reason: "source_missing" | "source_identity_changed",
  now: Date,
): TrashRow {
  return casStatus(db, row, "purged", now, { lastError: reason });
}

async function reconcilePendingMove(
  db: Database,
  row: TrashRow,
  executor: FsExecutor,
  now: Date,
): Promise<TrashRow> {
  const expected = rowIdentity(row);
  const trashIdentity = await maybeIdentity(
    executor,
    row.root_path,
    row.trash_rel_path,
  );
  if (sameIdentity(trashIdentity, expected)) {
    return casStatus(db, row, "ready", now);
  }
  if (trashIdentity !== null) {
    return markError(db, row, "trash_identity_changed", now);
  }
  const originalIdentity = await maybeIdentity(
    executor,
    row.root_path,
    row.original_rel_path,
  );
  if (!sameIdentity(originalIdentity, expected)) {
    return closeNotMoved(
      db,
      row,
      originalIdentity === null ? "source_missing" : "source_identity_changed",
      now,
    );
  }
  try {
    await executor.atomicMove(
      row.root_path,
      row.original_rel_path,
      row.trash_rel_path,
      expected,
    );
  } catch (err) {
    const after = await maybeIdentity(
      executor,
      row.root_path,
      row.trash_rel_path,
    );
    if (sameIdentity(after, expected)) return casStatus(db, row, "ready", now);
    if (err instanceof FsExecError && err.code === "exists") {
      markError(db, row, "trash_collision", now);
      throw new FileTrashError("collision", "trash destination already exists");
    }
    if (
      after === null &&
      err instanceof FsExecError &&
      (err.code === "identity_changed" || err.code === "not_found")
    ) {
      // The file changed or went away during the move, and nothing reached
      // the Trash: close the record (the helper moves a changed file back).
      const source = await maybeIdentity(
        executor,
        row.root_path,
        row.original_rel_path,
      );
      if (!sameIdentity(source, expected)) {
        return closeNotMoved(
          db,
          row,
          source === null ? "source_missing" : "source_identity_changed",
          now,
        );
      }
    }
    if (err instanceof FsExecError && err.code === "identity_changed") {
      // Something is at the Trash path only when the helper could not move
      // a changed file back: that item is in the Trash, changed.
      markError(
        db,
        row,
        after === null ? "source_identity_changed" : "trash_identity_changed",
        now,
      );
    } else if (!canPass(err)) {
      markError(db, row, failureReason("move", err), now);
    }
    throw err;
  }
  const moved = await maybeIdentity(
    executor,
    row.root_path,
    row.trash_rel_path,
  );
  if (!sameIdentity(moved, expected)) {
    return markError(db, row, "trash_identity_changed", now);
  }
  return casStatus(db, row, "ready", now);
}

async function reconcilePendingRestore(
  db: Database,
  row: TrashRow,
  executor: FsExecutor,
  now: Date,
): Promise<TrashRow> {
  const expected = rowIdentity(row);
  const [originalIdentity, trashIdentity] = await Promise.all([
    maybeIdentity(executor, row.root_path, row.original_rel_path),
    maybeIdentity(executor, row.root_path, row.trash_rel_path),
  ]);
  if (sameIdentity(originalIdentity, expected) && trashIdentity === null) {
    return casStatus(db, row, "restored", now, {
      restoredAt: now.toISOString(),
    });
  }
  if (!sameIdentity(trashIdentity, expected)) {
    return markError(
      db,
      row,
      trashIdentity === null ? "trash_missing" : "trash_identity_changed",
      now,
    );
  }
  if (originalIdentity !== null) {
    return casStatus(db, row, "ready", now, {
      lastError: "restore_collision",
    });
  }
  try {
    await executor.atomicMove(
      row.root_path,
      row.trash_rel_path,
      row.original_rel_path,
      expected,
    );
  } catch (err) {
    const restored = await maybeIdentity(
      executor,
      row.root_path,
      row.original_rel_path,
    );
    if (sameIdentity(restored, expected)) {
      return casStatus(db, row, "restored", now, {
        restoredAt: now.toISOString(),
      });
    }
    if (err instanceof FsExecError && err.code === "exists") {
      casStatus(db, row, "ready", now, { lastError: "restore_collision" });
      throw new FileTrashError(
        "collision",
        "restore destination already exists",
      );
    }
    if (!canPass(err)) {
      casStatus(db, row, "ready", now, {
        lastError: failureReason("restore", err),
      });
    }
    throw err;
  }
  const restored = await maybeIdentity(
    executor,
    row.root_path,
    row.original_rel_path,
  );
  if (!sameIdentity(restored, expected)) {
    return markError(db, row, "restored_identity_changed", now);
  }
  return casStatus(db, row, "restored", now, {
    restoredAt: now.toISOString(),
  });
}

async function reconcilePendingPurge(
  db: Database,
  row: TrashRow,
  executor: FsExecutor,
  now: Date,
): Promise<TrashRow> {
  const expected = rowIdentity(row);
  const [trashIdentity, purgeIdentity] = await Promise.all([
    maybeIdentity(executor, row.root_path, row.trash_rel_path),
    maybeIdentity(executor, row.root_path, row.purge_rel_path),
  ]);
  if (trashIdentity === null && purgeIdentity === null) {
    return casStatus(db, row, "purged", now, { purgedAt: now.toISOString() });
  }
  if (purgeIdentity !== null && !sameCoreIdentity(purgeIdentity, expected)) {
    return markError(db, row, "purge_identity_changed", now);
  }
  if (purgeIdentity === null && !sameIdentity(trashIdentity, expected)) {
    return markError(db, row, "trash_identity_changed", now);
  }
  try {
    await executor.removeExact(
      row.root_path,
      row.trash_rel_path,
      expected,
      expected.kind === "dir",
      row.purge_rel_path,
    );
  } catch (err) {
    const [trashAfter, purgeAfter] = await Promise.all([
      maybeIdentity(executor, row.root_path, row.trash_rel_path),
      maybeIdentity(executor, row.root_path, row.purge_rel_path),
    ]);
    if (trashAfter === null && purgeAfter === null) {
      return casStatus(db, row, "purged", now, { purgedAt: now.toISOString() });
    }
    if (
      (trashAfter !== null && !sameIdentity(trashAfter, expected)) ||
      (purgeAfter !== null && !sameCoreIdentity(purgeAfter, expected)) ||
      (err instanceof FsExecError && err.code === "identity_changed")
    ) {
      return markError(db, row, "trash_identity_changed", now);
    }
    if (trashAfter !== null && purgeAfter === null) {
      casStatus(db, row, "ready", now, {
        lastError: failureReason("purge", err),
      });
    } else if (!canPass(err)) {
      // The quarantine exists and could not be emptied for a reason that will
      // not pass by itself (a read-only subfolder, say). "Delete permanently"
      // on the error row resumes from the quarantine.
      markError(db, row, failureReason("purge", err), now);
    }
    // Otherwise leave pending_purge intact: a later reconciliation resumes
    // deletion from its persisted path, including a partially emptied dir.
    throw err;
  }
  const [trashAfter, purgeAfter] = await Promise.all([
    maybeIdentity(executor, row.root_path, row.trash_rel_path),
    maybeIdentity(executor, row.root_path, row.purge_rel_path),
  ]);
  if (trashAfter === null && purgeAfter === null) {
    return casStatus(db, row, "purged", now, { purgedAt: now.toISOString() });
  }
  if (
    trashAfter !== null &&
    sameIdentity(trashAfter, expected) &&
    purgeAfter === null
  ) {
    return casStatus(db, row, "ready", now, {
      lastError: "purge_source_remained",
    });
  }
  return markError(db, row, "purge_identity_changed", now);
}

async function reconcileRow(
  db: Database,
  row: TrashRow,
  executor: FsExecutor,
  now: Date,
): Promise<TrashRow> {
  if (row.status === "pending_move") {
    return reconcilePendingMove(db, row, executor, now);
  }
  if (row.status === "pending_restore") {
    return reconcilePendingRestore(db, row, executor, now);
  }
  if (row.status === "pending_purge") {
    return reconcilePendingPurge(db, row, executor, now);
  }
  return row;
}

function executorFor(
  binding: FileTrashBinding,
  options: FileTrashOptions,
): FsExecutor {
  return options.executor ?? getFsExecutor(binding.fsContext);
}

export async function trashPath(
  db: Database,
  binding: FileTrashBinding,
  relPath: string,
  options: FileTrashOptions = {},
): Promise<FileTrashItem> {
  const current = snapshotBinding(binding);
  const normalized = normalizeRelPath(relPath);
  const executor = executorFor(binding, options);
  const now = options.now ?? new Date();
  const retentionDays =
    options.retentionDays === 7 ? 7 : FILE_TRASH_RETENTION_DAYS;
  const id = options.itemId ?? `trash_${crypto.randomUUID().replace(/-/g, "")}`;
  if (!/^trash_[a-zA-Z0-9_-]{8,80}$/.test(id)) {
    throw new FileTrashError("invalid_path", "invalid trash item id");
  }
  const trashRelPath = `${FILE_TRASH_DIR}/${id}`;
  const purgeRelPath = `${FILE_TRASH_DIR}/.purge-${id}`;

  return withItemLock(id, async () => {
    await checkTrashDirectory(executor, current, true);
    const identity = await executor.identity(current.rootPath, normalized);
    if (identity.kind !== "file" && identity.kind !== "dir") {
      throw new FileTrashError(
        "unsupported_entry",
        "only regular files and directories can be moved to trash",
      );
    }
    const expiresAt = new Date(
      now.getTime() + retentionDays * 24 * 60 * 60 * 1000,
    ).toISOString();
    try {
      db.query(
        `INSERT INTO file_trash_items (
          id, actor_id, root_id, root_path, exec_kind, os_uid, os_gid,
          os_username, original_rel_path, trash_rel_path, purge_rel_path,
          file_kind, file_dev,
          file_ino, file_uid, file_gid, file_size, file_mtime_ns, file_mode,
          status, operation_version, deleted_at, expires_at, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?,
                  'pending_move', 0, ?, ?, ?)`,
      ).run(
        id,
        current.actorId,
        current.rootId,
        current.rootPath,
        current.execKind,
        current.osUid,
        current.osGid,
        current.osUsername,
        normalized,
        trashRelPath,
        purgeRelPath,
        identity.kind,
        identity.dev,
        identity.ino,
        identity.uid,
        identity.gid,
        identity.size,
        identity.mtimeNs,
        identity.mode,
        now.toISOString(),
        expiresAt,
        now.toISOString(),
      );
    } catch (err) {
      if (
        String((err as { code?: string })?.code ?? "").startsWith(
          "SQLITE_CONSTRAINT",
        )
      ) {
        throw new FileTrashError("collision", "trash item id already exists");
      }
      throw err;
    }
    const reconciled = await reconcileRow(db, findRow(db, id)!, executor, now);
    if (reconciled.status === "purged") {
      // closeNotMoved: tell the person once, here, and leave no Trash row.
      throw new FileTrashError(
        "not_moved",
        reconciled.last_error === "source_missing"
          ? "Nothing was moved to Trash: it was no longer in its folder."
          : "Nothing was moved to Trash: it changed while it was being moved, and it is still in its folder. Try again when nothing is writing to it.",
      );
    }
    if (reconciled.status !== "ready") {
      throw new FileTrashError(
        reconciled.last_error?.includes("identity")
          ? "identity_changed"
          : "invalid_state",
        `trash move did not complete: ${reconciled.last_error ?? reconciled.status}`,
      );
    }
    return publicItem(reconciled, now);
  });
}

export async function reconcileTrashItems(
  db: Database,
  binding: FileTrashBinding,
  options: FileTrashOptions = {},
): Promise<void> {
  const current = snapshotBinding(binding);
  const executor = executorFor(binding, options);
  const now = options.now ?? new Date();
  const rows = db
    .query(
      `${ITEM_SELECT}
       WHERE actor_id = ? AND root_id = ? AND root_path = ? AND exec_kind = ?
         AND os_uid = ? AND os_gid = ? AND os_username IS ?
         AND status IN ('pending_move','pending_restore','pending_purge')
       ORDER BY deleted_at, id`,
    )
    .all(
      current.actorId,
      current.rootId,
      current.rootPath,
      current.execKind,
      current.osUid,
      current.osGid,
      current.osUsername,
    ) as TrashRow[];
  if (rows.length > 0) {
    await checkTrashDirectory(executor, current, false);
  }
  for (const row of rows) {
    // One item that cannot be finished must not break the whole list: its
    // failure is already on its row, or it stays pending for the next try.
    try {
      await withItemLock(row.id, async () => {
        const latest = findBoundRow(db, row.id, current);
        await reconcileRow(db, latest, executor, now);
      });
    } catch {
      continue;
    }
  }
}

export async function listTrashItems(
  db: Database,
  binding: FileTrashBinding,
  options: FileTrashOptions = {},
): Promise<FileTrashItem[]> {
  await reconcileTrashItems(db, binding, options);
  const current = snapshotBinding(binding);
  const now = options.now ?? new Date();
  const rows = db
    .query(
      `${ITEM_SELECT}
       WHERE actor_id = ? AND root_id = ? AND root_path = ? AND exec_kind = ?
         AND os_uid = ? AND os_gid = ? AND os_username IS ?
         AND status IN ('ready', 'error')
       ORDER BY deleted_at DESC, id DESC`,
    )
    .all(
      current.actorId,
      current.rootId,
      current.rootPath,
      current.execKind,
      current.osUid,
      current.osGid,
      current.osUsername,
    ) as TrashRow[];
  if (rows.length > 0) {
    await checkTrashDirectory(executorFor(binding, options), current, false);
  }
  return rows.map((row) => publicItem(row, now));
}

export async function restoreTrashItem(
  db: Database,
  binding: FileTrashBinding,
  id: string,
  options: FileTrashOptions = {},
): Promise<FileTrashItem> {
  const current = snapshotBinding(binding);
  const executor = executorFor(binding, options);
  const now = options.now ?? new Date();
  return withItemLockNotingFailure(db, id, now, async () => {
    let row = findBoundRow(db, id, current);
    await checkTrashDirectory(executor, current, false);
    row = await reconcileRow(db, row, executor, now);
    if (row.status !== "ready") {
      throw new FileTrashError("invalid_state", `trash item is ${row.status}`);
    }
    row = casStatus(db, row, "pending_restore", now);
    row = await reconcilePendingRestore(db, row, executor, now);
    if (row.status === "ready" && row.last_error === "restore_collision") {
      throw new FileTrashError(
        "collision",
        "restore destination already exists",
      );
    }
    if (row.status !== "restored") {
      throw new FileTrashError(
        row.last_error?.includes("identity")
          ? "identity_changed"
          : "invalid_state",
        `restore ended in ${row.status}`,
      );
    }
    return publicItem(row, now);
  });
}

export async function purgeTrashItem(
  db: Database,
  binding: FileTrashBinding,
  id: string,
  options: FileTrashOptions = {},
): Promise<FileTrashItem> {
  const current = snapshotBinding(binding);
  const executor = executorFor(binding, options);
  const now = options.now ?? new Date();
  return withItemLockNotingFailure(db, id, now, async () => {
    let row = findBoundRow(db, id, current);
    await checkTrashDirectory(executor, current, false);
    row = await reconcileRow(db, row, executor, now);
    if (row.status === "error") {
      return publicItem(await purgeErrorRow(db, row, executor, now), now);
    }
    if (row.status !== "ready") {
      throw new FileTrashError("invalid_state", `trash item is ${row.status}`);
    }
    row = casStatus(db, row, "pending_purge", now);
    row = await reconcilePendingPurge(db, row, executor, now);
    if (row.status !== "purged") {
      throw new FileTrashError(
        row.last_error?.includes("identity")
          ? "identity_changed"
          : "invalid_state",
        `purge ended in ${row.status}`,
      );
    }
    return publicItem(row, now);
  });
}

/** The way out of `error`: an item whose recorded identity no longer matches
 * what is on disk can never be restored, but the owner may still delete it
 * for good. Only on an explicit purge (never on expiry), and only what lies
 * at the item's own paths inside the private 0700 trash directory: each entry
 * is removed against the identity it has now, through the same fd-contained,
 * no-follow removeExact. When nothing is left, the record closes as purged. */
async function purgeErrorRow(
  db: Database,
  row: TrashRow,
  executor: FsExecutor,
  now: Date,
): Promise<TrashRow> {
  // removeExact(path, identity, recursive, quarantine) moves `path` to
  // `quarantine` and deletes it there; when the quarantine already exists it
  // resumes by deleting the quarantine. So a quarantine left by a crashed
  // purge goes first, then whatever is still at the trash path.
  for (const relPath of [row.purge_rel_path, row.trash_rel_path]) {
    const identity = await maybeIdentity(executor, row.root_path, relPath);
    if (identity === null) continue;
    if (identity.kind !== "file" && identity.kind !== "dir") {
      throw new FileTrashError(
        "unsupported_entry",
        "trash item is not a regular file or directory",
      );
    }
    await executor.removeExact(
      row.root_path,
      row.trash_rel_path,
      identity,
      identity.kind === "dir",
      row.purge_rel_path,
    );
  }
  const [trashAfter, purgeAfter] = await Promise.all([
    maybeIdentity(executor, row.root_path, row.trash_rel_path),
    maybeIdentity(executor, row.root_path, row.purge_rel_path),
  ]);
  if (trashAfter !== null || purgeAfter !== null) {
    throw new FileTrashError("invalid_state", "trash item could not be removed");
  }
  return casStatus(db, row, "purged", now, { purgedAt: now.toISOString() });
}

export async function purgeExpiredTrashItems(
  db: Database,
  binding: FileTrashBinding,
  options: FileTrashOptions & { limit?: number } = {},
): Promise<{ purged: number; failed: number }> {
  const current = snapshotBinding(binding);
  const now = options.now ?? new Date();
  const limit = Math.max(1, Math.min(100, Math.floor(options.limit ?? 25)));
  const rows = db
    .query(
      `${ITEM_SELECT}
       WHERE actor_id = ? AND root_id = ? AND root_path = ? AND exec_kind = ?
         AND os_uid = ? AND os_gid = ? AND os_username IS ?
         AND status = 'ready' AND expires_at <= ?
       ORDER BY expires_at, id LIMIT ?`,
    )
    .all(
      current.actorId,
      current.rootId,
      current.rootPath,
      current.execKind,
      current.osUid,
      current.osGid,
      current.osUsername,
      now.toISOString(),
      limit,
    ) as TrashRow[];
  let purged = 0;
  let failed = 0;
  for (const row of rows) {
    try {
      await purgeTrashItem(db, binding, row.id, options);
      purged += 1;
    } catch {
      failed += 1;
    }
  }
  return { purged, failed };
}


/** How long the earlier version of a file changed by a replace across files
 * stays in the Trash (one of the two reviewed retention bands). */
export const FILE_TRASH_REPLACE_RETENTION_DAYS = 7;

/** What was at the path when swapThroughTrash moved it: read from the Trash,
 * so it is what was really moved, whoever wrote it last. `content` is null
 * for anything that is not a regular file within the read limit. */
export type MovedEntry = {
  kind: string;
  size: number;
  mtimeMs: number;
  mode: number;
  content: Buffer | null;
};

/** The caller's verdict on the moved entry: the new content to create, or a
 * reason to refuse (the moved entry is then put back). */
export type SwapDecision = { write: Buffer; mode?: number } | { refuse: string };

export type SwapOutcome =
  /** Nothing was at the path; nothing was moved or written. */
  | { kind: "missing" }
  /** Something that is not a regular file is at the path (a folder, a
   *  device, a link that leads to one): nothing was moved, recorded or
   *  written, and the caller was not asked. `entryKind` is what the look
   *  found. */
  | { kind: "not_a_file"; entryKind: string }
  /** The earlier entry is the Trash item; the new content is at the path. */
  | { kind: "done"; item: FileTrashItem; moved: MovedEntry }
  /** The caller refused what was moved. `restored`: it is back at its path;
   *  otherwise something new has the name and it stays the Trash item. */
  | { kind: "refused"; reason: string; restored: boolean; item: FileTrashItem }
  /** A new entry appeared under the name between the move and the create:
   *  it is kept, the new content was not written, the earlier entry is the
   *  Trash item. */
  | { kind: "appeared"; item: FileTrashItem }
  /** The create failed for another reason (disk full, a refusal, a lost
   *  answer). `restored` says whether the earlier entry is back at its path;
   *  otherwise it is the Trash item. */
  | { kind: "create_failed"; item: FileTrashItem; restored: boolean };

/** Put new content where a file is, without a moment in which content can be
 * lost (audit item R6, review round 1). Used by every writer that replaces a
 * file: replace across files, its Undo, "keep mine" in the editor and an
 * upload with "replace".
 *
 *   1. Look at the path first. Nothing there: "missing". Anything that is not
 *      a regular file (a folder above all, which may be a whole tree such as
 *      DeckTerm's own state folder): "not_a_file", and nothing is moved or
 *      recorded, because a folder taken away and put back can fail to come
 *      back and is gone from its place meanwhile.
 *   2. Move whatever is at the path into the Trash (one rename: whatever was
 *      there at that instant is now safe, whoever wrote it).
 *   3. Read what was moved, from the Trash, and let the caller decide on it
 *      (its SHA-256, its time and size, or that it is a regular file). The
 *      entry can change between the look and the move, so the caller still
 *      checks that it is a regular file.
 *   4. Refused: put it back without replacing anything (if something new has
 *      the name by now, it stays in the Trash).
 *   5. Accepted: create the new content exclusively, never replacing; a file
 *      that appeared meanwhile is kept and nothing is written.
 *   6. A create that fails otherwise: try to put the moved entry back without
 *      replacing; the answer names the Trash item either way.
 *
 * The path is absent for an instant between the move and the create. That is
 * the price of never overwriting. Nothing here purges an item: the caller
 * does that only when the path is known to hold the item's content again or
 * the person no longer needs it. */
export async function swapThroughTrash(
  db: Database,
  binding: FileTrashBinding,
  relPath: string,
  decide: (moved: MovedEntry) => SwapDecision | Promise<SwapDecision>,
  options: FileTrashOptions & { readMaxBytes?: number } = {},
): Promise<SwapOutcome> {
  const current = snapshotBinding(binding);
  const executor = executorFor(binding, options);
  const normalized = normalizeRelPath(relPath);
  const isMissing = (err: unknown) =>
    (err instanceof FsExecError && err.code === "not_found") ||
    (err as { code?: string })?.code === "ENOENT";
  try {
    const st = await executor.statPath(current.rootPath, normalized);
    if (st.kind !== "file") return { kind: "not_a_file", entryKind: st.kind };
  } catch (err) {
    if (isMissing(err)) return { kind: "missing" };
    throw err;
  }
  let item: FileTrashItem;
  try {
    item = await trashPath(db, binding, normalized, options);
  } catch (err) {
    if (
      isMissing(err) ||
      (err instanceof FileTrashError &&
        err.code === "not_moved" &&
        err.message.includes("no longer in its folder"))
    )
      return { kind: "missing" };
    throw err;
  }
  const putBack = async (): Promise<boolean> => {
    try {
      await restoreTrashItem(db, binding, item.id, options);
      return true;
    } catch {
      return false;
    }
  };
  let decision: SwapDecision;
  let moved: MovedEntry;
  try {
    const st = await executor.statPath(
      current.rootPath,
      `${FILE_TRASH_DIR}/${item.id}`,
    );
    let content: Buffer | null = null;
    const max = options.readMaxBytes ?? 0;
    if (st.kind === "file" && st.size <= max) {
      content = await readTrashCopy(db, binding, item.id, max, options).catch(
        () => null,
      );
    }
    moved = {
      kind: st.kind,
      size: st.size,
      mtimeMs: st.mtimeMs,
      mode: st.mode,
      content,
    };
    decision = await decide(moved);
  } catch (err) {
    await putBack();
    throw err;
  }
  if ("refuse" in decision) {
    return {
      kind: "refused",
      reason: decision.refuse,
      restored: await putBack(),
      item,
    };
  }
  try {
    await executor.createExclusive(
      current.rootPath,
      normalized,
      decision.write,
      decision.mode ?? moved.mode,
    );
  } catch (err) {
    if (err instanceof FsExecError && err.code === "exists")
      return { kind: "appeared", item };
    return { kind: "create_failed", item, restored: await putBack() };
  }
  return { kind: "done", item, moved };
}

/** True when the item no longer holds anything in the Trash (purged, put
 * back, or never recorded). */
export function trashItemGone(db: Database, id: string): boolean {
  const row = findRow(db, id);
  return !row || row.status === "purged" || row.status === "restored";
}

/** The content of a Trash item that is a file and still exactly what the
 * Trash recorded (the earlier version of a file moved by swapThroughTrash, or
 * a deleted file). Refuses
 * an item of another person, root or Unix mapping, one that is not "ready",
 * and one whose file changed in the Trash. */
export async function readTrashCopy(
  db: Database,
  binding: FileTrashBinding,
  id: string,
  maxBytes: number,
  options: FileTrashOptions = {},
): Promise<Buffer> {
  const current = snapshotBinding(binding);
  const executor = executorFor(binding, options);
  return withItemLock(id, async () => {
    const row = findBoundRow(db, id, current);
    if (row.status !== "ready" || row.file_kind !== "file") {
      throw new FileTrashError("invalid_state", `trash item is ${row.status}`);
    }
    await checkTrashDirectory(executor, current, false);
    const identity = await maybeIdentity(
      executor,
      row.root_path,
      row.trash_rel_path,
    );
    if (identity === null) {
      throw new FileTrashError("not_found", "the copy in the Trash is gone");
    }
    if (!sameIdentity(identity, rowIdentity(row))) {
      throw new FileTrashError(
        "identity_changed",
        "the copy in the Trash changed",
      );
    }
    const read = await executor.read(row.root_path, row.trash_rel_path, maxBytes);
    return read.content;
  });
}
