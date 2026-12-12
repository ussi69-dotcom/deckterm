import type { Database } from "bun:sqlite";

// Undo for replace across files (POST /api/files/replace, then
// POST /api/files/replace/undo). A replace moves each file into the Trash and
// creates the new content in its place (swapThroughTrash in file-trash.ts), so
// the earlier version IS a Trash item. This module records, per replace,
// which files changed, which Trash item holds each one's earlier version, and
// two SHA-256 sums: of the earlier version (checked before it is put back) and
// of what the replace wrote (a file that no longer holds exactly that changed
// again since and is refused with a plain reason, keeping its newer content).
//
// Lifetime: a record and its Trash items last REPLACE_UNDO_KEEP_DAYS (the
// Trash cleans the items up as expired ones), and only the newest
// REPLACE_UNDO_MAX_RECORDS open records per person and root keep their items;
// at the next replace older ones have their not-yet-undone items removed and
// the record is deleted once its items are gone or it expired; a removal that
// failed is tried again at the next replace. An Undo purges nothing: items of
// files put back live until their expiry, and a closed record is kept while
// they live (a later Undo answers "already put back"). The
// bound is a count, not bytes: disk limits belong to the limits slice (audit
// S11).

export const REPLACE_UNDO_KEEP_DAYS = 7;
export const REPLACE_UNDO_MAX_RECORDS = 20;

export type ReplaceUndoEntry = {
  /** The file's path relative to the root. */
  relPath: string;
  /** The Trash item that holds the content from before the replace. */
  trashItemId: string;
  /** SHA-256 (hex) of the content from before the replace. */
  beforeSha256: string;
  /** SHA-256 (hex) of the content the replace wrote. */
  afterSha256: string;
  /** "kept" until undone; then "restored". */
  state: "kept" | "restored";
  /** After a successful Undo: the Trash item that holds the content the
   * replace wrote (moved away by the Undo). Nothing is purged when an Undo
   * succeeds; both items live until their expiry. */
  undoTrashItemId?: string;
};

export type ReplaceUndoRecord = {
  id: string;
  actorId: string;
  rootId: string;
  rootPath: string;
  execTag: string;
  createdAt: string;
  expiresAt: string;
  status: "open" | "closed";
  entries: ReplaceUndoEntry[];
};

type UndoRow = {
  id: string;
  actor_id: string;
  root_id: string;
  root_path: string;
  exec_tag: string;
  created_at: string;
  expires_at: string;
  status: "open" | "closed";
  entries_json: string;
};

/** A new table of its own (additive: the release check refuses changes to
 * existing tables). */
export function initReplaceUndoSchema(db: Database): void {
  db.exec(`
    CREATE TABLE IF NOT EXISTS file_replace_undo (
      id TEXT PRIMARY KEY,
      actor_id TEXT NOT NULL,
      root_id TEXT NOT NULL,
      root_path TEXT NOT NULL,
      exec_tag TEXT NOT NULL,
      created_at TEXT NOT NULL,
      expires_at TEXT NOT NULL,
      status TEXT NOT NULL CHECK(status IN ('open','closed')),
      entries_json TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_file_replace_undo_owner
      ON file_replace_undo(actor_id, root_path, status, created_at);
  `);
}

function fromRow(row: UndoRow): ReplaceUndoRecord {
  let entries: ReplaceUndoEntry[] = [];
  try {
    const parsed = JSON.parse(row.entries_json);
    if (Array.isArray(parsed)) entries = parsed;
  } catch {
    entries = [];
  }
  return {
    id: row.id,
    actorId: row.actor_id,
    rootId: row.root_id,
    rootPath: row.root_path,
    execTag: row.exec_tag,
    createdAt: row.created_at,
    expiresAt: row.expires_at,
    status: row.status,
    entries,
  };
}

export function recordReplaceUndo(
  db: Database,
  input: {
    actorId: string;
    rootId: string;
    rootPath: string;
    execTag: string;
    entries: ReplaceUndoEntry[];
    now?: Date;
    id?: string;
  },
): ReplaceUndoRecord {
  const now = input.now ?? new Date();
  const id = input.id ?? `undo_${crypto.randomUUID().replace(/-/g, "")}`;
  const expiresAt = new Date(
    now.getTime() + REPLACE_UNDO_KEEP_DAYS * 24 * 60 * 60 * 1000,
  ).toISOString();
  db.query(
    `INSERT INTO file_replace_undo
       (id, actor_id, root_id, root_path, exec_tag, created_at, expires_at,
        status, entries_json)
     VALUES (?, ?, ?, ?, ?, ?, ?, 'open', ?)`,
  ).run(
    id,
    input.actorId,
    input.rootId,
    input.rootPath,
    input.execTag,
    now.toISOString(),
    expiresAt,
    JSON.stringify(input.entries),
  );
  return getReplaceUndo(db, id)!;
}

export function getReplaceUndo(
  db: Database,
  id: string,
): ReplaceUndoRecord | null {
  if (typeof id !== "string" || !/^undo_[a-zA-Z0-9_-]{8,80}$/.test(id))
    return null;
  const row = db
    .query("SELECT * FROM file_replace_undo WHERE id = ?")
    .get(id) as UndoRow | null;
  return row ? fromRow(row) : null;
}

export function saveReplaceUndoEntries(
  db: Database,
  id: string,
  entries: ReplaceUndoEntry[],
): void {
  const status = entries.every((e) => e.state === "restored")
    ? "closed"
    : "open";
  // A record closed meanwhile (by the cleanup) stays closed.
  db.query(
    `UPDATE file_replace_undo
        SET entries_json = ?,
            status = CASE WHEN status = 'closed' THEN 'closed' ELSE ? END
      WHERE id = ?`,
  ).run(JSON.stringify(entries), status, id);
}

export function closeReplaceUndo(db: Database, id: string): void {
  db.query("UPDATE file_replace_undo SET status = 'closed' WHERE id = ?").run(
    id,
  );
}

export function deleteReplaceUndo(db: Database, id: string): void {
  db.query("DELETE FROM file_replace_undo WHERE id = ?").run(id);
}

/** Up to `limit` closed records (every file put back) of one person and
 * root, oldest first. The caller deletes each once its Trash items are gone
 * or it expired. */
export function closedReplaceUndos(
  db: Database,
  actorId: string,
  rootPath: string,
  limit = 50,
): ReplaceUndoRecord[] {
  return (
    db
      .query(
        `SELECT * FROM file_replace_undo
          WHERE actor_id = ? AND root_path = ? AND status = 'closed'
          ORDER BY created_at, id LIMIT ?`,
      )
      .all(actorId, rootPath, limit) as UndoRow[]
  ).map(fromRow);
}

/** Delete up to `limit` closed records of one person and root (every file
 * was put back). Bounded, like the rest of the cleanup. */
export function deleteClosedReplaceUndos(
  db: Database,
  actorId: string,
  rootPath: string,
  limit = 50,
): number {
  db.query(
    `DELETE FROM file_replace_undo WHERE id IN (
       SELECT id FROM file_replace_undo
        WHERE actor_id = ? AND root_path = ? AND status = 'closed'
        LIMIT ?)`,
  ).run(actorId, rootPath, limit);
  return Number(
    (db.query("SELECT changes() AS n").get() as { n: number }).n,
  );
}

/** The open records of one person and root that must be closed now: every
 * expired one, and every one past the newest REPLACE_UNDO_MAX_RECORDS. The
 * caller removes their remaining Trash copies and closes them. */
export function replaceUndoRecordsToClose(
  db: Database,
  actorId: string,
  rootPath: string,
  now: Date = new Date(),
): ReplaceUndoRecord[] {
  const rows = db
    .query(
      `SELECT * FROM file_replace_undo
        WHERE actor_id = ? AND root_path = ? AND status = 'open'
        ORDER BY created_at DESC, id DESC`,
    )
    .all(actorId, rootPath) as UndoRow[];
  const nowIso = now.toISOString();
  return rows
    .filter(
      (row, index) =>
        index >= REPLACE_UNDO_MAX_RECORDS || row.expires_at <= nowIso,
    )
    .map(fromRow);
}

/** SHA-256 (hex) of a buffer. */
export function sha256Hex(content: Buffer): string {
  return new Bun.CryptoHasher("sha256").update(content).digest("hex");
}
