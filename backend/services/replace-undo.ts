import type { Database } from "bun:sqlite";

// Undo for replace across files (POST /api/files/replace, then
// POST /api/files/replace/undo). Before a replace changes a file, the server
// keeps a copy of the file's content in the Trash (keepCopyInTrash in
// file-trash.ts). This module records, per replace, which files changed and
// which Trash copy holds each one's earlier content, so "Undo" can put every
// file back. A file is put back only while it still holds exactly what the
// replace wrote (its SHA-256 is recorded here); a file changed again since is
// refused with a plain reason and keeps its newer content.
//
// Lifetime: a record and its copies last REPLACE_UNDO_KEEP_DAYS (the Trash
// cleans the copies up as expired items), and only the newest
// REPLACE_UNDO_MAX_RECORDS records per person and root keep their copies;
// older ones are closed and their copies removed at the next replace. So the
// kept copies cannot grow without bound.

export const REPLACE_UNDO_KEEP_DAYS = 7;
export const REPLACE_UNDO_MAX_RECORDS = 20;

export type ReplaceUndoEntry = {
  /** The file's path relative to the root. */
  relPath: string;
  /** The Trash item that holds the content from before the replace. */
  trashItemId: string;
  /** SHA-256 (hex) of the content the replace wrote. */
  afterSha256: string;
  /** "kept" until undone; then "restored". */
  state: "kept" | "restored";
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
  db.query(
    "UPDATE file_replace_undo SET entries_json = ?, status = ? WHERE id = ?",
  ).run(JSON.stringify(entries), status, id);
}

export function closeReplaceUndo(db: Database, id: string): void {
  db.query("UPDATE file_replace_undo SET status = 'closed' WHERE id = ?").run(
    id,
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
