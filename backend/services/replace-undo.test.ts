import { expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import {
  REPLACE_UNDO_KEEP_DAYS,
  REPLACE_UNDO_MAX_RECORDS,
  closeReplaceUndo,
  deleteClosedReplaceUndos,
  deleteReplaceUndo,
  getReplaceUndo,
  initReplaceUndoSchema,
  recordReplaceUndo,
  replaceUndoRecordsToClose,
  saveReplaceUndoEntries,
  sha256Hex,
} from "./replace-undo";

// Audit item R6: the record behind "Undo" after a replace across files. Its
// lifetime and its bound (the kept copies must not grow without limit).

function db(): Database {
  const d = new Database(":memory:");
  initReplaceUndoSchema(d);
  initReplaceUndoSchema(d); // twice is harmless
  return d;
}

const entry = (n: number) => ({
  relPath: `f${n}.txt`,
  trashItemId: `trash_item${n}xxxxxx`,
  beforeSha256: sha256Hex(Buffer.from(`before ${n}`)),
  afterSha256: sha256Hex(Buffer.from(`after ${n}`)),
  state: "kept" as const,
});

test("a record keeps its entries for the stated number of days", () => {
  const d = db();
  const now = new Date("2026-12-01T10:00:00Z");
  const rec = recordReplaceUndo(d, {
    actorId: "user_a",
    rootId: "root_1",
    rootPath: "/r",
    execTag: "legacy",
    entries: [entry(1), entry(2)],
    now,
  });
  expect(REPLACE_UNDO_KEEP_DAYS).toBe(7);
  expect(rec.status).toBe("open");
  expect(rec.entries.map((e) => e.relPath)).toEqual(["f1.txt", "f2.txt"]);
  expect(Date.parse(rec.expiresAt) - now.getTime()).toBe(7 * 86400000);
  expect(getReplaceUndo(d, rec.id)?.entries.length).toBe(2);
  expect(getReplaceUndo(d, "not an id")).toBeNull();
});

test("a record closes once every file is put back", () => {
  const d = db();
  const rec = recordReplaceUndo(d, {
    actorId: "user_a",
    rootId: "root_1",
    rootPath: "/r",
    execTag: "legacy",
    entries: [entry(1), entry(2)],
  });
  const entries = rec.entries;
  entries[0]!.state = "restored";
  saveReplaceUndoEntries(d, rec.id, entries);
  expect(getReplaceUndo(d, rec.id)?.status).toBe("open");
  entries[1]!.state = "restored";
  saveReplaceUndoEntries(d, rec.id, entries);
  expect(getReplaceUndo(d, rec.id)?.status).toBe("closed");
});

test("saving entries never reopens a record the cleanup closed; closed records are deleted in bounded batches", () => {
  const d = db();
  const rec = recordReplaceUndo(d, {
    actorId: "user_a",
    rootId: "root_1",
    rootPath: "/r",
    execTag: "legacy",
    entries: [entry(1), entry(2)],
  });
  closeReplaceUndo(d, rec.id);
  const entries = rec.entries;
  entries[0]!.state = "restored";
  saveReplaceUndoEntries(d, rec.id, entries);
  expect(getReplaceUndo(d, rec.id)?.status).toBe("closed");
  expect(getReplaceUndo(d, rec.id)?.entries[0]?.state).toBe("restored");
  const other = recordReplaceUndo(d, {
    actorId: "user_b",
    rootId: "root_1",
    rootPath: "/r",
    execTag: "legacy",
    entries: [entry(3)],
  });
  closeReplaceUndo(d, other.id);
  expect(deleteClosedReplaceUndos(d, "user_a", "/r")).toBe(1);
  expect(getReplaceUndo(d, rec.id)).toBeNull();
  expect(getReplaceUndo(d, other.id)?.status).toBe("closed");
  deleteReplaceUndo(d, other.id);
  expect(getReplaceUndo(d, other.id)).toBeNull();
});

test("expired records and those past the newest twenty are the ones to close, per person and root", () => {
  const d = db();
  const start = Date.parse("2026-12-01T00:00:00Z");
  const ids: string[] = [];
  for (let i = 0; i < REPLACE_UNDO_MAX_RECORDS + 3; i++) {
    ids.push(
      recordReplaceUndo(d, {
        actorId: "user_a",
        rootId: "root_1",
        rootPath: "/r",
        execTag: "legacy",
        entries: [entry(i)],
        now: new Date(start + i * 60000),
      }).id,
    );
  }
  // Another person's and another root's records are never counted.
  recordReplaceUndo(d, { actorId: "user_b", rootId: "root_1", rootPath: "/r", execTag: "legacy", entries: [entry(1)], now: new Date(start) });
  recordReplaceUndo(d, { actorId: "user_a", rootId: "root_2", rootPath: "/other", execTag: "legacy", entries: [entry(1)], now: new Date(start) });

  const soon = new Date(start + 3600000);
  const toClose = replaceUndoRecordsToClose(d, "user_a", "/r", soon).map((r) => r.id);
  expect(toClose.sort()).toEqual(ids.slice(0, 3).sort());

  const later = new Date(start + 8 * 86400000);
  expect(replaceUndoRecordsToClose(d, "user_a", "/r", later).length).toBe(ids.length);
  expect(replaceUndoRecordsToClose(d, "user_b", "/r", soon).length).toBe(0);
});
