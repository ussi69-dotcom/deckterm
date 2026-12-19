import { afterEach, describe, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  renameSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  FileTrashError,
  FILE_TRASH_DIR,
  containsManagedTrash,
  initTrashSchema,
  isReservedTrashPath,
  listTrashItems,
  purgeExpiredTrashItems,
  purgeTrashItem,
  restoreTrashItem,
  trashItemAfterFailure,
  trashPath,
  readTrashCopy,
  type FileTrashBinding,
  swapThroughTrash,
  trashItemGone,
  FILE_TRASH_REPLACE_RETENTION_DAYS,
} from "./file-trash";
import { FsExecError, getFsExecutor } from "./fs-executor";

const cleanup: string[] = [];

function setup() {
  const base = mkdtempSync(join(tmpdir(), "deckterm-file-trash-"));
  cleanup.push(base);
  const root = join(base, "root");
  mkdirSync(root);
  const dbPath = join(base, "state.db");
  const db = new Database(dbPath);
  initTrashSchema(db);
  const binding: FileTrashBinding = {
    actorId: "user_alice",
    rootId: "root_project",
    root,
    fsContext: { kind: "legacy" },
  };
  return {
    base,
    root,
    dbPath,
    db,
    binding,
    executor: getFsExecutor({ kind: "legacy" }),
  };
}

afterEach(() => {
  for (const path of cleanup.splice(0)) {
    rmSync(path, { recursive: true, force: true });
  }
});

describe("file trash path reservation and schema", () => {
  test("recognizes only the reserved root-relative trash tree", () => {
    expect(isReservedTrashPath(".deckterm-trash")).toBe(true);
    expect(isReservedTrashPath(".deckterm-trash/item")).toBe(true);
    expect(isReservedTrashPath("./.deckterm-trash/item")).toBe(true);
    expect(isReservedTrashPath("project/.deckterm-trash")).toBe(true);
    expect(isReservedTrashPath("/granted/project/.deckterm-trash/item")).toBe(
      true,
    );
    expect(isReservedTrashPath(".deckterm-trash-old")).toBe(false);
    expect(containsManagedTrash("/granted/project", ["/granted/project"])).toBe(
      true,
    );
    expect(containsManagedTrash("/granted", ["/granted/project"])).toBe(true);
    expect(containsManagedTrash("/granted/sibling", ["/granted/project"])).toBe(
      false,
    );
  });

  test("SQLite prevents mutation of immutable actor/root/mapping metadata", async () => {
    const { db, binding, root } = setup();
    writeFileSync(join(root, "immutable.txt"), "data");
    const item = await trashPath(db, binding, "immutable.txt");
    expect(() =>
      db
        .query("UPDATE file_trash_items SET actor_id = ? WHERE id = ?")
        .run("user_mallory", item.id),
    ).toThrow("immutable");
    expect(() =>
      db
        .query("UPDATE file_trash_items SET os_uid = os_uid + 1 WHERE id = ?")
        .run(item.id),
    ).toThrow("immutable");
    db.close();
  });

  test("fails closed for a non-private trash directory", async () => {
    const { db, binding, root } = setup();
    mkdirSync(join(root, FILE_TRASH_DIR), { mode: 0o755 });
    chmodSync(join(root, FILE_TRASH_DIR), 0o755);
    writeFileSync(join(root, "private.txt"), "data");
    await expect(trashPath(db, binding, "private.txt")).rejects.toMatchObject({
      code: "binding_changed",
    });
    expect(readFileSync(join(root, "private.txt"), "utf8")).toBe("data");
    db.close();
  });

  test("duplicate item ids fail before moving the second source", async () => {
    const { db, binding, root } = setup();
    writeFileSync(join(root, "first.txt"), "first");
    writeFileSync(join(root, "second.txt"), "second");
    await trashPath(db, binding, "first.txt", {
      itemId: "trash_duplicate_case",
    });

    await expect(
      trashPath(db, binding, "second.txt", {
        itemId: "trash_duplicate_case",
      }),
    ).rejects.toMatchObject({ code: "collision" });
    expect(readFileSync(join(root, "second.txt"), "utf8")).toBe("second");
    expect(
      readFileSync(join(root, FILE_TRASH_DIR, "trash_duplicate_case"), "utf8"),
    ).toBe("first");
    db.close();
  });
});

describe("reversible deletion", () => {
  test("survives a DB refresh and restores exact file bytes", async () => {
    const { db, dbPath, binding, root } = setup();
    writeFileSync(join(root, "notes.txt"), "keep me");
    const deleted = await trashPath(db, binding, "notes.txt", {
      itemId: "trash_refresh_case",
      now: new Date("2026-09-01T00:00:00Z"),
    });
    expect(deleted.status).toBe("ready");
    expect(existsSync(join(root, "notes.txt"))).toBe(false);
    expect(readFileSync(join(root, FILE_TRASH_DIR, deleted.id), "utf8")).toBe(
      "keep me",
    );
    db.close();

    const refreshed = new Database(dbPath);
    initTrashSchema(refreshed);
    const listed = await listTrashItems(refreshed, binding, {
      now: new Date("2026-09-02T00:00:00Z"),
    });
    expect(listed).toHaveLength(1);
    expect(listed[0]?.originalRelPath).toBe("notes.txt");

    const restored = await restoreTrashItem(refreshed, binding, deleted.id);
    expect(restored.status).toBe("restored");
    expect(readFileSync(join(root, "notes.txt"), "utf8")).toBe("keep me");
    expect(existsSync(join(root, FILE_TRASH_DIR, deleted.id))).toBe(false);
    expect(await listTrashItems(refreshed, binding)).toEqual([]);
    refreshed.close();
  });

  test("restores an entire directory without following symlinks", async () => {
    const { db, binding, root } = setup();
    mkdirSync(join(root, "folder"));
    writeFileSync(join(root, "folder", "child.txt"), "child");
    const item = await trashPath(db, binding, "folder");
    expect(existsSync(join(root, "folder"))).toBe(false);
    await restoreTrashItem(db, binding, item.id);
    expect(readFileSync(join(root, "folder", "child.txt"), "utf8")).toBe(
      "child",
    );
    db.close();
  });

  test("restore collision never overwrites a replacement", async () => {
    const { db, binding, root } = setup();
    writeFileSync(join(root, "same.txt"), "deleted version");
    const item = await trashPath(db, binding, "same.txt");
    writeFileSync(join(root, "same.txt"), "replacement");

    await expect(restoreTrashItem(db, binding, item.id)).rejects.toMatchObject({
      code: "collision",
    });
    expect(readFileSync(join(root, "same.txt"), "utf8")).toBe("replacement");
    expect(readFileSync(join(root, FILE_TRASH_DIR, item.id), "utf8")).toBe(
      "deleted version",
    );

    rmSync(join(root, "same.txt"));
    await restoreTrashItem(db, binding, item.id);
    expect(readFileSync(join(root, "same.txt"), "utf8")).toBe(
      "deleted version",
    );
    db.close();
  });

  test("revalidates trash directory privacy before restore", async () => {
    const { db, binding, root } = setup();
    writeFileSync(join(root, "privacy.txt"), "private");
    const item = await trashPath(db, binding, "privacy.txt");
    chmodSync(join(root, FILE_TRASH_DIR), 0o777);
    await expect(restoreTrashItem(db, binding, item.id)).rejects.toMatchObject({
      code: "binding_changed",
    });
    expect(existsSync(join(root, FILE_TRASH_DIR, item.id))).toBe(true);
    expect(existsSync(join(root, "privacy.txt"))).toBe(false);
    db.close();
  });

  test("refuses restore when the trashed inode metadata changed", async () => {
    const { db, binding, root } = setup();
    writeFileSync(join(root, "tamper.txt"), "original");
    const item = await trashPath(db, binding, "tamper.txt");
    writeFileSync(
      join(root, FILE_TRASH_DIR, item.id),
      "modified while in trash",
    );
    await expect(restoreTrashItem(db, binding, item.id)).rejects.toMatchObject({
      code: "identity_changed",
    });
    expect(existsSync(join(root, "tamper.txt"))).toBe(false);
    expect(readFileSync(join(root, FILE_TRASH_DIR, item.id), "utf8")).toBe(
      "modified while in trash",
    );
    db.close();
  });

  test("refuses restore when only the trashed permissions changed", async () => {
    const { db, binding, root } = setup();
    writeFileSync(join(root, "mode.txt"), "unchanged", { mode: 0o600 });
    const item = await trashPath(db, binding, "mode.txt");
    chmodSync(join(root, FILE_TRASH_DIR, item.id), 0o644);

    await expect(restoreTrashItem(db, binding, item.id)).rejects.toMatchObject({
      code: "identity_changed",
    });
    expect(existsSync(join(root, "mode.txt"))).toBe(false);
    expect(statSync(join(root, FILE_TRASH_DIR, item.id)).mode & 0o7777).toBe(
      0o644,
    );
    db.close();
  });

  test("refuses a symlink without touching its external target", async () => {
    const { db, binding, root, base } = setup();
    const outside = join(base, "outside.txt");
    writeFileSync(outside, "outside");
    symlinkSync(outside, join(root, "link.txt"));
    await expect(trashPath(db, binding, "link.txt")).rejects.toMatchObject({
      code: "escape_denied",
    });
    expect(readFileSync(outside, "utf8")).toBe("outside");
    expect(existsSync(join(root, "link.txt"))).toBe(true);
    db.close();
  });
});

describe("immutable access binding", () => {
  test("a second Unix uid on the same root fails closed without moving the source", async () => {
    const { db, binding, root, executor } = setup();
    mkdirSync(join(root, FILE_TRASH_DIR), { mode: 0o700 });
    chmodSync(join(root, FILE_TRASH_DIR), 0o700);
    writeFileSync(join(root, "shared-root.txt"), "still here");
    const otherUidBinding: FileTrashBinding = {
      ...binding,
      actorId: "user_bob",
      fsContext: {
        kind: "brokered",
        uid: (process.getuid?.() ?? 1000) + 1,
        gid: (process.getgid?.() ?? 1000) + 1,
        osUsername: "second-user",
      },
    };

    await expect(
      trashPath(db, otherUidBinding, "shared-root.txt", { executor }),
    ).rejects.toMatchObject({ code: "binding_changed" });
    expect(readFileSync(join(root, "shared-root.txt"), "utf8")).toBe(
      "still here",
    );
    expect(
      db.query("SELECT count(*) AS count FROM file_trash_items").get(),
    ).toEqual({ count: 0 });
    db.close();
  });

  test("cross-actor access is hidden; wrong root and mapping are denied", async () => {
    const { db, binding, root } = setup();
    writeFileSync(join(root, "bound.txt"), "bound");
    const item = await trashPath(db, binding, "bound.txt");

    await expect(
      restoreTrashItem(db, { ...binding, actorId: "user_bob" }, item.id),
    ).rejects.toMatchObject({ code: "not_found" });
    await expect(
      restoreTrashItem(db, { ...binding, rootId: "root_other" }, item.id),
    ).rejects.toMatchObject({ code: "binding_changed" });

    const changedMapping: FileTrashBinding = {
      ...binding,
      fsContext: {
        kind: "brokered",
        uid: process.getuid?.() ?? 0,
        gid: process.getgid?.() ?? 0,
        osUsername: "remapped-user",
      },
    };
    await expect(
      restoreTrashItem(db, changedMapping, item.id, {
        executor: getFsExecutor({ kind: "legacy" }),
      }),
    ).rejects.toMatchObject({ code: "binding_changed" });

    // A route whose root grant or mapping was revoked cannot produce the old
    // binding. Passing any newly resolved binding does not expose the row.
    expect(
      await listTrashItems(db, changedMapping, {
        executor: getFsExecutor({ kind: "legacy" }),
      }),
    ).toEqual([]);
    expect(existsSync(join(root, FILE_TRASH_DIR, item.id))).toBe(true);
    db.close();
  });
});

describe("crash reconciliation and expiry", () => {
  test("finishes pending move and restore states idempotently", async () => {
    const { db, binding, root, executor } = setup();
    writeFileSync(join(root, "crash.txt"), "crash-safe");
    const item = await trashPath(db, binding, "crash.txt", {
      itemId: "trash_crash_state",
    });

    // Simulate a crash after the filesystem move and before the ready CAS.
    db.query(
      "UPDATE file_trash_items SET status = 'pending_move' WHERE id = ?",
    ).run(item.id);
    const afterMoveCrash = await listTrashItems(db, binding);
    expect(afterMoveCrash.map((entry) => entry.id)).toEqual([item.id]);

    // Simulate a crash after pending_restore + physical restore, before its CAS.
    const expected = await executor.identity(
      root,
      `${FILE_TRASH_DIR}/${item.id}`,
    );
    db.query(
      "UPDATE file_trash_items SET status = 'pending_restore' WHERE id = ?",
    ).run(item.id);
    await executor.atomicMove(
      root,
      `${FILE_TRASH_DIR}/${item.id}`,
      "crash.txt",
      expected,
    );
    expect(await listTrashItems(db, binding)).toEqual([]);
    const row = db
      .query("SELECT status FROM file_trash_items WHERE id = ?")
      .get(item.id) as { status: string };
    expect(row.status).toBe("restored");
    expect(readFileSync(join(root, "crash.txt"), "utf8")).toBe("crash-safe");
    db.close();
  });

  test("resumes a pending restore that had not moved yet", async () => {
    const { db, binding, root } = setup();
    writeFileSync(join(root, "resume.txt"), "resume");
    const item = await trashPath(db, binding, "resume.txt");
    db.query(
      "UPDATE file_trash_items SET status = 'pending_restore' WHERE id = ?",
    ).run(item.id);
    expect(await listTrashItems(db, binding)).toEqual([]);
    expect(readFileSync(join(root, "resume.txt"), "utf8")).toBe("resume");
    db.close();
  });

  test("resumes a persisted, partially deleted purge quarantine", async () => {
    const { db, binding, root, executor } = setup();
    mkdirSync(join(root, "purge-crash"));
    writeFileSync(join(root, "purge-crash", "one.txt"), "one");
    writeFileSync(join(root, "purge-crash", "two.txt"), "two");
    const item = await trashPath(db, binding, "purge-crash", {
      itemId: "trash_purge_crash",
    });
    const trashRel = `${FILE_TRASH_DIR}/${item.id}`;
    const purgeRel = `${FILE_TRASH_DIR}/.purge-${item.id}`;
    const expected = await executor.identity(root, trashRel);

    db.query(
      "UPDATE file_trash_items SET status = 'pending_purge' WHERE id = ?",
    ).run(item.id);
    await executor.atomicMove(root, trashRel, purgeRel, expected);
    rmSync(join(root, purgeRel, "one.txt"));

    expect(await listTrashItems(db, binding)).toEqual([]);
    expect(existsSync(join(root, trashRel))).toBe(false);
    expect(existsSync(join(root, purgeRel))).toBe(false);
    const row = db
      .query("SELECT status FROM file_trash_items WHERE id = ?")
      .get(item.id) as { status: string };
    expect(row.status).toBe("purged");
    db.close();
  });

  test("bounded expiry requires an explicit, currently bound purge", async () => {
    const { db, binding, root } = setup();
    writeFileSync(join(root, "expire.txt"), "expire");
    const item = await trashPath(db, binding, "expire.txt", {
      retentionDays: 7,
      now: new Date("2026-09-01T00:00:00Z"),
    });
    const later = new Date("2026-09-09T00:00:00Z");
    expect(
      (await listTrashItems(db, binding, { now: later }))[0]?.expired,
    ).toBe(true);

    const wrongActor = { ...binding, actorId: "user_bob" };
    expect(
      await purgeExpiredTrashItems(db, wrongActor, { now: later }),
    ).toEqual({
      purged: 0,
      failed: 0,
    });
    expect(existsSync(join(root, FILE_TRASH_DIR, item.id))).toBe(true);

    expect(await purgeExpiredTrashItems(db, binding, { now: later })).toEqual({
      purged: 1,
      failed: 0,
    });
    expect(existsSync(join(root, FILE_TRASH_DIR, item.id))).toBe(false);
    const row = db
      .query("SELECT status FROM file_trash_items WHERE id = ?")
      .get(item.id) as { status: string };
    expect(row.status).toBe("purged");
    db.close();
  });

  test("concurrent restore operations serialize and preserve one exact result", async () => {
    const { db, binding, root } = setup();
    writeFileSync(join(root, "once.txt"), "once");
    const item = await trashPath(db, binding, "once.txt");
    const results = await Promise.allSettled([
      restoreTrashItem(db, binding, item.id),
      restoreTrashItem(db, binding, item.id),
    ]);
    expect(
      results.filter((result) => result.status === "fulfilled"),
    ).toHaveLength(1);
    expect(
      results.filter((result) => result.status === "rejected"),
    ).toHaveLength(1);
    expect(readFileSync(join(root, "once.txt"), "utf8")).toBe("once");
    db.close();
  });
});

describe("the error state has a way out", () => {
  test("an item whose identity changed is listed with its reason and can be purged", async () => {
    const { db, binding, root } = setup();
    writeFileSync(join(root, "tampered.txt"), "original");
    const item = await trashPath(db, binding, "tampered.txt");
    writeFileSync(join(root, FILE_TRASH_DIR, item.id), "changed in trash");
    await expect(restoreTrashItem(db, binding, item.id)).rejects.toMatchObject({
      code: "identity_changed",
    });

    const listed = await listTrashItems(db, binding);
    expect(listed.map((entry) => [entry.id, entry.status])).toEqual([
      [item.id, "error"],
    ]);
    expect(listed[0].lastError).toContain("identity");

    const purged = await purgeTrashItem(db, binding, item.id);
    expect(purged.status).toBe("purged");
    expect(existsSync(join(root, FILE_TRASH_DIR, item.id))).toBe(false);
    expect(await listTrashItems(db, binding)).toEqual([]);
    db.close();
  });

  test("an error item with nothing left on disk closes as purged", async () => {
    const { db, binding, root } = setup();
    writeFileSync(join(root, "gone.txt"), "x");
    const item = await trashPath(db, binding, "gone.txt");
    rmSync(join(root, FILE_TRASH_DIR, item.id));
    db.query(
      "UPDATE file_trash_items SET status = 'error', last_error = 'trash_missing' WHERE id = ?",
    ).run(item.id);
    const purged = await purgeTrashItem(db, binding, item.id);
    expect(purged.status).toBe("purged");
    expect(await listTrashItems(db, binding)).toEqual([]);
    db.close();
  });
});

describe("a failed operation does not leave an item stuck", () => {
  // An executor that runs every operation on the real files except the ones
  // listed, which fail with the given error code.
  function failing(
    code: ConstructorParameters<typeof FsExecError>[0],
    ops: Array<"atomicMove" | "removeExact">,
  ) {
    const real = getFsExecutor({ kind: "legacy" });
    return new Proxy(real, {
      get(target, prop, receiver) {
        if (ops.includes(prop as "atomicMove" | "removeExact")) {
          return async () => {
            throw new FsExecError(code, `${String(prop)} failed: ${code}`);
          };
        }
        const value = Reflect.get(target, prop, receiver);
        return typeof value === "function" ? value.bind(target) : value;
      },
    });
  }

  test("a restore into a deleted folder goes back to ready with its reason, and the list still answers", async () => {
    const { db, binding, root } = setup();
    mkdirSync(join(root, "docs"));
    writeFileSync(join(root, "docs", "a.txt"), "a");
    const file = await trashPath(db, binding, "docs/a.txt");
    const folder = await trashPath(db, binding, "docs");

    await expect(restoreTrashItem(db, binding, file.id)).rejects.toMatchObject({
      code: "not_found",
    });

    const listed = await listTrashItems(db, binding);
    expect(
      listed.map((entry) => [entry.id, entry.status, entry.lastError]).sort(),
    ).toEqual(
      [
        [file.id, "ready", "restore_not_found"],
        [folder.id, "ready", null],
      ].sort(),
    );
    expect(existsSync(join(root, FILE_TRASH_DIR, file.id))).toBe(true);

    // The way back: restore the folder first, then the file.
    await restoreTrashItem(db, binding, folder.id);
    const restored = await restoreTrashItem(db, binding, file.id);
    expect(restored.lastError).toBeNull();
    expect(readFileSync(join(root, "docs", "a.txt"), "utf8")).toBe("a");
    expect(await listTrashItems(db, binding)).toEqual([]);
    db.close();
  });

  test("a move that keeps failing ends in error, leaves the file in place, and the list still answers", async () => {
    const { db, binding, root } = setup();
    writeFileSync(join(root, "locked.txt"), "locked");
    const executor = failing("permission", ["atomicMove"]);

    await expect(
      trashPath(db, binding, "locked.txt", {
        executor,
        itemId: "trash_move_fails",
      }),
    ).rejects.toMatchObject({ code: "permission" });

    const listed = await listTrashItems(db, binding, { executor });
    expect(
      listed.map((entry) => [entry.id, entry.status, entry.lastError]),
    ).toEqual([["trash_move_fails", "error", "move_permission"]]);
    expect(readFileSync(join(root, "locked.txt"), "utf8")).toBe("locked");

    // "Delete permanently" closes the record and never touches the file.
    const purged = await purgeTrashItem(db, binding, "trash_move_fails");
    expect(purged.status).toBe("purged");
    expect(readFileSync(join(root, "locked.txt"), "utf8")).toBe("locked");
    db.close();
  });

  test("a purge that keeps failing ends in error, and the list still answers", async () => {
    const { db, binding, root } = setup();
    mkdirSync(join(root, "cache", "module"), { recursive: true });
    writeFileSync(join(root, "cache", "module", "go.mod"), "module x");
    const item = await trashPath(db, binding, "cache");
    const trashed = join(root, FILE_TRASH_DIR, item.id);
    // A read-only subfolder (as a Go module cache has) cannot be emptied.
    chmodSync(join(trashed, "module"), 0o555);
    try {
      await expect(purgeTrashItem(db, binding, item.id)).rejects.toBeDefined();

      const listed = await listTrashItems(db, binding);
      expect(listed.map((entry) => [entry.id, entry.status])).toEqual([
        [item.id, "error"],
      ]);
      expect(listed[0].lastError).toStartWith("purge_");
    } finally {
      for (const dir of [
        join(trashed, "module"),
        join(root, FILE_TRASH_DIR, `.purge-${item.id}`, "module"),
      ]) {
        if (existsSync(dir)) chmodSync(dir, 0o755);
      }
    }

    // Once the folder can be emptied, "Delete permanently" finishes it.
    const purged = await purgeTrashItem(db, binding, item.id);
    expect(purged.status).toBe("purged");
    expect(await listTrashItems(db, binding)).toEqual([]);
    db.close();
  });

  test("an error that can pass (the helper busy) keeps the item pending, and a later list finishes it", async () => {
    const { db, binding, root } = setup();
    writeFileSync(join(root, "busy.txt"), "busy");
    const busy = failing("isolation_busy", ["atomicMove"]);

    await expect(
      trashPath(db, binding, "busy.txt", {
        executor: busy,
        itemId: "trash_helper_busy",
      }),
    ).rejects.toMatchObject({ code: "isolation_busy" });

    expect(await listTrashItems(db, binding, { executor: busy })).toEqual([]);
    const row = db
      .query("SELECT status FROM file_trash_items WHERE id = ?")
      .get("trash_helper_busy") as { status: string };
    expect(row.status).toBe("pending_move");

    const listed = await listTrashItems(db, binding);
    expect(listed.map((entry) => [entry.id, entry.status])).toEqual([
      ["trash_helper_busy", "ready"],
    ]);
    expect(existsSync(join(root, "busy.txt"))).toBe(false);
    db.close();
  });
});

test("error types stay distinguishable for route mapping", () => {
  expect(new FileTrashError("collision", "x").code).toBe("collision");
  expect(new FsExecError("identity_changed", "x").code).toBe(
    "identity_changed",
  );
});

describe("what a Trash row says after a failure", () => {
  // An executor that runs every operation on the real files, with one
  // operation replaced by the given function.
  function withOverride(
    op: "atomicMove" | "removeExact" | "identity",
    replace: (real: ReturnType<typeof getFsExecutor>, args: any[]) => Promise<any>,
  ) {
    const real = getFsExecutor({ kind: "legacy" });
    return new Proxy(real, {
      get(target, prop, receiver) {
        if (prop === op) return (...args: any[]) => replace(real, args);
        const value = Reflect.get(target, prop, receiver);
        return typeof value === "function" ? value.bind(target) : value;
      },
    });
  }

  function rowOf(db: Database, id: string) {
    return db
      .query(
        "SELECT status, last_error, purged_at FROM file_trash_items WHERE id = ?",
      )
      .get(id) as {
      status: string;
      last_error: string | null;
      purged_at: string | null;
    };
  }

  test("a permission failure inside a permanent delete is stored as a permission failure", async () => {
    const { db, binding, root } = setup();
    mkdirSync(join(root, "gocache", "module"), { recursive: true });
    writeFileSync(join(root, "gocache", "module", "go.mod"), "module x");
    const item = await trashPath(db, binding, "gocache");
    const trashed = join(root, FILE_TRASH_DIR, item.id);
    chmodSync(join(trashed, "module"), 0o555);
    try {
      await expect(purgeTrashItem(db, binding, item.id)).rejects.toBeDefined();
      const listed = await listTrashItems(db, binding);
      expect(listed.map((entry) => [entry.status, entry.lastError])).toEqual([
        ["error", "purge_permission"],
      ]);
    } finally {
      for (const dir of [
        join(trashed, "module"),
        join(root, FILE_TRASH_DIR, `.purge-${item.id}`, "module"),
      ]) {
        if (existsSync(dir)) chmodSync(dir, 0o755);
      }
    }
    db.close();
  });

  test("the helper's unmapped permission errors read as permission; other input/output errors do not", async () => {
    const { db, binding, root } = setup();
    writeFileSync(join(root, "eperm.txt"), "x");
    writeFileSync(join(root, "eio.txt"), "y");
    const eperm = withOverride("atomicMove", async () => {
      throw new FsExecError(
        "io_error",
        "[Errno 1] Operation not permitted: 'eperm.txt'",
      );
    });
    const eio = withOverride("atomicMove", async () => {
      throw new FsExecError("io_error", "[Errno 5] Input/output error");
    });
    await expect(
      trashPath(db, binding, "eperm.txt", {
        executor: eperm,
        itemId: "trash_eperm_move",
      }),
    ).rejects.toBeDefined();
    await expect(
      trashPath(db, binding, "eio.txt", {
        executor: eio,
        itemId: "trash_eio_move",
      }),
    ).rejects.toBeDefined();
    expect(rowOf(db, "trash_eperm_move").last_error).toBe("move_permission");
    expect(rowOf(db, "trash_eio_move").last_error).toBe("move_io_error");
    db.close();
  });

  test("a file that changes before the move leaves no row and says nothing was moved", async () => {
    const { db, binding, root } = setup();
    writeFileSync(join(root, "log.txt"), "first");
    let reads = 0;
    const executor = withOverride("identity", async (real, args) => {
      const identity = await real.identity(args[0], args[1]);
      if (args[1] === "log.txt" && ++reads === 1)
        writeFileSync(join(root, "log.txt"), "first and more");
      return identity;
    });

    const failure = trashPath(db, binding, "log.txt", {
      executor,
      itemId: "trash_changed_before",
    });
    await expect(failure).rejects.toMatchObject({ code: "not_moved" });
    await expect(failure).rejects.toThrow(/Nothing was moved to Trash/);
    await expect(failure).rejects.toThrow(/still in its folder/);

    expect(readFileSync(join(root, "log.txt"), "utf8")).toBe("first and more");
    expect(await listTrashItems(db, binding)).toEqual([]);
    // The record stays for the audit trail, closed, with why.
    expect(rowOf(db, "trash_changed_before")).toEqual({
      status: "purged",
      last_error: "source_identity_changed",
      purged_at: null,
    });
    db.close();
  });

  test("a file that changes during the move (the helper refuses it) leaves no row", async () => {
    const { db, binding, root } = setup();
    writeFileSync(join(root, "busy.log"), "first");
    const executor = withOverride("atomicMove", async (real, args) => {
      writeFileSync(join(root, "busy.log"), "first and more");
      return real.atomicMove(args[0], args[1], args[2], args[3]);
    });

    await expect(
      trashPath(db, binding, "busy.log", {
        executor,
        itemId: "trash_changed_during",
      }),
    ).rejects.toMatchObject({ code: "not_moved" });
    expect(readFileSync(join(root, "busy.log"), "utf8")).toBe("first and more");
    expect(existsSync(join(root, FILE_TRASH_DIR, "trash_changed_during"))).toBe(
      false,
    );
    expect(await listTrashItems(db, binding)).toEqual([]);
    expect(rowOf(db, "trash_changed_during").status).toBe("purged");
    db.close();
  });

  test("a file that goes away before the move leaves no row and says so", async () => {
    const { db, binding, root } = setup();
    writeFileSync(join(root, "gone.tmp"), "x");
    let reads = 0;
    const executor = withOverride("identity", async (real, args) => {
      const identity = await real.identity(args[0], args[1]);
      if (args[1] === "gone.tmp" && ++reads === 1)
        rmSync(join(root, "gone.tmp"));
      return identity;
    });

    const failure = trashPath(db, binding, "gone.tmp", {
      executor,
      itemId: "trash_gone_before",
    });
    await expect(failure).rejects.toMatchObject({ code: "not_moved" });
    await expect(failure).rejects.toThrow(/no longer in its folder/);
    expect(await listTrashItems(db, binding)).toEqual([]);
    expect(rowOf(db, "trash_gone_before")).toMatchObject({
      status: "purged",
      last_error: "source_missing",
    });
    db.close();
  });

  test("a move left pending (the helper busy) whose file then changed closes on the next list", async () => {
    const { db, binding, root } = setup();
    writeFileSync(join(root, "later.txt"), "first");
    const busy = withOverride("atomicMove", async () => {
      throw new FsExecError("isolation_busy", "busy");
    });
    await expect(
      trashPath(db, binding, "later.txt", {
        executor: busy,
        itemId: "trash_pending_changed",
      }),
    ).rejects.toMatchObject({ code: "isolation_busy" });
    writeFileSync(join(root, "later.txt"), "first and more");

    expect(await listTrashItems(db, binding)).toEqual([]);
    expect(rowOf(db, "trash_pending_changed")).toMatchObject({
      status: "purged",
      last_error: "source_identity_changed",
    });
    expect(readFileSync(join(root, "later.txt"), "utf8")).toBe("first and more");
    db.close();
  });

  test("a changed file the helper could not move back stays listed as changed in Trash", async () => {
    const { db, binding, root } = setup();
    writeFileSync(join(root, "stuck.txt"), "first");
    const executor = withOverride("atomicMove", async (_real, args) => {
      const to = join(root, args[2]);
      renameSync(join(root, args[1]), to);
      writeFileSync(to, "changed in between");
      throw new FsExecError("identity_changed", "moved entry identity changed");
    });

    await expect(
      trashPath(db, binding, "stuck.txt", {
        executor,
        itemId: "trash_stuck_changed",
      }),
    ).rejects.toMatchObject({ code: "identity_changed" });
    const listed = await listTrashItems(db, binding);
    expect(listed.map((entry) => [entry.id, entry.status, entry.lastError])).toEqual([
      ["trash_stuck_changed", "error", "trash_identity_changed"],
    ]);
    db.close();
  });

  test("the delete route answers 409, not 403, when nothing was moved", () => {
    const source = readFileSync(join(import.meta.dir, "..", "server.ts"), "utf8");
    const route = source.slice(
      source.indexOf('app.delete("/api/files"'),
      source.indexOf("const trashRequest"),
    );
    expect(route).toContain(
      'err.code === "collision" || err.code === "not_moved" ? 409 : 403',
    );
  });
});

describe("a failed restore or purge answers the item as it left it", () => {
  test("a failed restore remembers the ready item with its reason", async () => {
    const { db, binding, root } = setup();
    mkdirSync(join(root, "docs"));
    writeFileSync(join(root, "docs", "a.txt"), "a");
    const file = await trashPath(db, binding, "docs/a.txt");
    await trashPath(db, binding, "docs");

    const err = await restoreTrashItem(db, binding, file.id).catch((e) => e);
    expect(err).toBeInstanceOf(FsExecError);
    expect(trashItemAfterFailure(err)).toMatchObject({
      id: file.id,
      status: "ready",
      lastError: "restore_not_found",
    });
    db.close();
  });

  test("a failed purge remembers the error item with its reason", async () => {
    const { db, binding, root } = setup();
    mkdirSync(join(root, "ro", "module"), { recursive: true });
    writeFileSync(join(root, "ro", "module", "go.mod"), "module x");
    const item = await trashPath(db, binding, "ro");
    const trashed = join(root, FILE_TRASH_DIR, item.id);
    chmodSync(join(trashed, "module"), 0o555);
    try {
      const err = await purgeTrashItem(db, binding, item.id).catch((e) => e);
      expect(trashItemAfterFailure(err)).toMatchObject({
        id: item.id,
        status: "error",
        lastError: "purge_permission",
      });
    } finally {
      for (const dir of [
        join(trashed, "module"),
        join(root, FILE_TRASH_DIR, `.purge-${item.id}`, "module"),
      ]) {
        if (existsSync(dir)) chmodSync(dir, 0o755);
      }
    }
    db.close();
  });

  test("a failure that changed nothing, or another person's call, remembers no item", async () => {
    const { db, binding, root } = setup();
    mkdirSync(join(root, "docs"));
    writeFileSync(join(root, "docs", "a.txt"), "a");
    const file = await trashPath(db, binding, "docs/a.txt");
    await trashPath(db, binding, "docs");
    await restoreTrashItem(db, binding, file.id).catch(() => {});

    const foreign = await restoreTrashItem(
      db,
      { ...binding, actorId: "user_bob" },
      file.id,
    ).catch((e) => e);
    expect(foreign).toMatchObject({ code: "not_found" });
    expect(trashItemAfterFailure(foreign)).toBeNull();

    // A restore of a restored item is refused before anything changes.
    writeFileSync(join(root, "b.txt"), "b");
    const done = await trashPath(db, binding, "b.txt");
    await restoreTrashItem(db, binding, done.id);
    const again = await restoreTrashItem(db, binding, done.id).catch((e) => e);
    expect(again).toMatchObject({ code: "invalid_state" });
    expect(trashItemAfterFailure(again)).toBeNull();
    expect(trashItemAfterFailure(undefined)).toBeNull();
    db.close();
  });
});

// Review of tree K, item 5: the item after a failure belongs to the operation
// that failed, also when two operations meet the same error object.
describe("the item after a failure belongs to its own operation", () => {
  test("the same error object seen by two operations on different items never answers the other's item", async () => {
    const { db, binding, root, executor } = setup();
    writeFileSync(join(root, "a.txt"), "a");
    writeFileSync(join(root, "b.txt"), "b");
    const a = await trashPath(db, binding, "a.txt");
    const b = await trashPath(db, binding, "b.txt");
    const shared = new FsExecError("io_error", "the disk went away (test)");
    const failing = Object.assign(Object.create(executor), {
      atomicMove: async () => {
        throw shared;
      },
    });
    const errA = await restoreTrashItem(db, binding, a.id, {
      executor: failing,
    }).catch((e) => e);
    const errB = await restoreTrashItem(db, binding, b.id, {
      executor: failing,
    }).catch((e) => e);
    expect(errA).toBe(shared);
    expect(errB).toBe(shared);
    expect(trashItemAfterFailure(shared, a.id)).toMatchObject({
      id: a.id,
      status: "ready",
      lastError: "restore_io_error",
    });
    expect(trashItemAfterFailure(shared, b.id)).toMatchObject({
      id: b.id,
      status: "ready",
      lastError: "restore_io_error",
    });
    expect(trashItemAfterFailure(shared, "no-such-item")).toBeNull();
    db.close();
  });
});



// Audit item R6, review round 1: every writer that puts new content where a
// file is moves the file into the Trash first, checks what was moved, and
// creates the new content exclusively (swapThroughTrash).
describe("move first, check what was moved, create without replacing", () => {
  function hooked(
    before: Record<string, (args: any[]) => unknown>,
  ): ReturnType<typeof getFsExecutor> {
    const base = getFsExecutor({ kind: "legacy" }) as any;
    return new Proxy(base, {
      get(target, prop: string) {
        const value = target[prop];
        if (typeof value !== "function") return value;
        return async (...args: any[]) => {
          const hook = before[prop];
          if (hook) {
            delete before[prop];
            await hook(args);
          }
          return value.apply(target, args);
        };
      },
    });
  }

  test("accepted: the file is a ready Trash item kept for seven days and the new content takes its place with its mode", async () => {
    const { db, binding, root } = setup();
    writeFileSync(join(root, "doc.txt"), "before");
    chmodSync(join(root, "doc.txt"), 0o640);
    const now = new Date("2026-12-01T00:00:00Z");
    const outcome = await swapThroughTrash(
      db,
      binding,
      "doc.txt",
      (moved) =>
        moved.content?.toString() === "before"
          ? { write: Buffer.from("after") }
          : { refuse: "changed" },
      { now, readMaxBytes: 1024, retentionDays: FILE_TRASH_REPLACE_RETENTION_DAYS, itemId: "trash_swap_case_1" },
    );
    expect(outcome.kind).toBe("done");
    expect(readFileSync(join(root, "doc.txt"), "utf8")).toBe("after");
    expect(statSync(join(root, "doc.txt")).mode & 0o777).toBe(0o640);
    expect(readFileSync(join(root, FILE_TRASH_DIR, "trash_swap_case_1"), "utf8")).toBe("before");
    const [item] = await listTrashItems(db, binding, { now });
    expect(item).toMatchObject({ id: "trash_swap_case_1", originalRelPath: "doc.txt", status: "ready" });
    expect(Date.parse(item!.expiresAt) - now.getTime()).toBe(7 * 86400000);
    expect((await readTrashCopy(db, binding, "trash_swap_case_1", 1024)).toString()).toBe("before");
    db.close();
  });

  test("refused: what was moved goes back where it was and nothing is listed", async () => {
    const { db, binding, root } = setup();
    writeFileSync(join(root, "doc.txt"), "somebody else's");
    const outcome = await swapThroughTrash(db, binding, "doc.txt", () => ({ refuse: "changed" }), {
      readMaxBytes: 1024,
    });
    expect(outcome).toMatchObject({ kind: "refused", reason: "changed", restored: true });
    expect(readFileSync(join(root, "doc.txt"), "utf8")).toBe("somebody else's");
    expect(await listTrashItems(db, binding)).toEqual([]);
    db.close();
  });

  test("refused while a new file took the name: the moved file stays in the Trash, the new one is kept", async () => {
    const { db, binding, root } = setup();
    writeFileSync(join(root, "doc.txt"), "moved");
    const outcome = await swapThroughTrash(
      db,
      binding,
      "doc.txt",
      () => {
        writeFileSync(join(root, "doc.txt"), "new arrival");
        return { refuse: "changed" };
      },
      { readMaxBytes: 1024 },
    );
    expect(outcome).toMatchObject({ kind: "refused", restored: false });
    expect(readFileSync(join(root, "doc.txt"), "utf8")).toBe("new arrival");
    const items = await listTrashItems(db, binding);
    expect(items.map((i) => i.originalRelPath)).toEqual(["doc.txt"]);
    expect(readFileSync(join(root, FILE_TRASH_DIR, items[0]!.id), "utf8")).toBe("moved");
    db.close();
  });

  test("a file that appears between the move and the create is never overwritten", async () => {
    const { db, binding, root } = setup();
    writeFileSync(join(root, "doc.txt"), "before");
    const executor = hooked({
      createExclusive: () => writeFileSync(join(root, "doc.txt"), "appeared"),
    });
    const outcome = await swapThroughTrash(db, binding, "doc.txt", () => ({ write: Buffer.from("after") }), {
      executor,
      readMaxBytes: 1024,
    });
    expect(outcome.kind).toBe("appeared");
    expect(readFileSync(join(root, "doc.txt"), "utf8")).toBe("appeared");
    const items = await listTrashItems(db, binding);
    expect(items.length).toBe(1);
    expect(readFileSync(join(root, FILE_TRASH_DIR, items[0]!.id), "utf8")).toBe("before");
    db.close();
  });

  test("a create that fails puts the moved file back; nothing is lost", async () => {
    const { db, binding, root } = setup();
    writeFileSync(join(root, "doc.txt"), "before");
    const executor = hooked({
      createExclusive: () => {
        throw new FsExecError("io_error", "No space left on device");
      },
    });
    const outcome = await swapThroughTrash(db, binding, "doc.txt", () => ({ write: Buffer.from("after") }), {
      executor,
      readMaxBytes: 1024,
    });
    expect(outcome).toMatchObject({ kind: "create_failed", restored: true });
    expect(readFileSync(join(root, "doc.txt"), "utf8")).toBe("before");
    expect(await listTrashItems(db, binding)).toEqual([]);
    db.close();
  });

  test("a folder at the path: nothing moves, nothing is recorded and the caller is never asked; a file beside it is swapped as before", async () => {
    const { db, binding, root } = setup();
    mkdirSync(join(root, "build"));
    writeFileSync(join(root, "build", "keep.txt"), "keep");
    // A rename changes a folder's ctime, so an unchanged ctime says it never moved.
    const ctimeBefore = statSync(join(root, "build")).ctimeMs;
    let asked = 0;
    const outcome = await swapThroughTrash(
      db,
      binding,
      "build",
      () => {
        asked++;
        return { write: Buffer.from("x") };
      },
      { readMaxBytes: 1024 },
    );
    expect(outcome).toEqual({ kind: "not_a_file", entryKind: "dir" });
    expect(asked).toBe(0);
    expect(statSync(join(root, "build")).ctimeMs).toBe(ctimeBefore);
    expect(readFileSync(join(root, "build", "keep.txt"), "utf8")).toBe("keep");
    expect(db.query("SELECT count(*) AS n FROM file_trash_items").get()).toEqual({ n: 0 });
    const trashDir = join(root, FILE_TRASH_DIR);
    expect(existsSync(trashDir) ? readdirSync(trashDir) : []).toEqual([]);

    writeFileSync(join(root, "doc.txt"), "before");
    const file = await swapThroughTrash(db, binding, "doc.txt", () => ({ write: Buffer.from("after") }), {
      readMaxBytes: 1024,
    });
    expect(file.kind).toBe("done");
    expect(readFileSync(join(root, "doc.txt"), "utf8")).toBe("after");
    expect((await listTrashItems(db, binding)).map((i) => i.originalRelPath)).toEqual(["doc.txt"]);
    db.close();
  });

  // The look and the move are two steps. A folder that takes the name in
  // between is still moved; the caller's own check on what was moved then
  // refuses it, and it is put back.
  test("a folder that takes the name between the look and the move is moved, refused by the caller and put back", async () => {
    const { db, binding, root } = setup();
    writeFileSync(join(root, "build"), "a file when it was looked at");
    const executor = hooked({
      identity: () => {
        rmSync(join(root, "build"));
        mkdirSync(join(root, "build"));
        writeFileSync(join(root, "build", "keep.txt"), "keep");
      },
    });
    const kinds: string[] = [];
    const outcome = await swapThroughTrash(
      db,
      binding,
      "build",
      (moved) => {
        kinds.push(moved.kind);
        return moved.kind === "file" ? { write: Buffer.from("x") } : { refuse: "not_a_file" };
      },
      { executor, readMaxBytes: 1024 },
    );
    expect(kinds).toEqual(["dir"]);
    expect(outcome).toMatchObject({ kind: "refused", reason: "not_a_file", restored: true });
    expect(readFileSync(join(root, "build", "keep.txt"), "utf8")).toBe("keep");
    expect(await listTrashItems(db, binding)).toEqual([]);
    db.close();
  });

  test("such a folder stays in the Trash, where it can be restored, when something new has its name before it is put back", async () => {
    const { db, binding, root } = setup();
    writeFileSync(join(root, "build"), "a file when it was looked at");
    const executor = hooked({
      identity: () => {
        rmSync(join(root, "build"));
        mkdirSync(join(root, "build"));
        writeFileSync(join(root, "build", "keep.txt"), "keep");
      },
    });
    const outcome = await swapThroughTrash(
      db,
      binding,
      "build",
      () => {
        writeFileSync(join(root, "build"), "new arrival");
        return { refuse: "not_a_file" };
      },
      { executor, readMaxBytes: 1024 },
    );
    expect(outcome).toMatchObject({ kind: "refused", restored: false });
    expect(readFileSync(join(root, "build"), "utf8")).toBe("new arrival");
    const items = await listTrashItems(db, binding);
    expect(items.map((i) => i.originalRelPath)).toEqual(["build"]);
    expect(readFileSync(join(root, FILE_TRASH_DIR, items[0]!.id, "keep.txt"), "utf8")).toBe("keep");
    db.close();
  });

  test("nothing at the path: nothing moves, nothing is written", async () => {
    const { db, binding, root } = setup();
    const outcome = await swapThroughTrash(db, binding, "absent.txt", () => ({ write: Buffer.from("x") }), {
      readMaxBytes: 1024,
    });
    expect(outcome).toEqual({ kind: "missing" });
    expect(existsSync(join(root, "absent.txt"))).toBe(false);
    db.close();
  });

  test("a Trash folder that is not private refuses before anything moves", async () => {
    const { db, binding, root } = setup();
    mkdirSync(join(root, FILE_TRASH_DIR), { mode: 0o755 });
    chmodSync(join(root, FILE_TRASH_DIR), 0o755);
    writeFileSync(join(root, "doc.txt"), "before");
    await expect(
      swapThroughTrash(db, binding, "doc.txt", () => ({ write: Buffer.from("after") }), { readMaxBytes: 1024 }),
    ).rejects.toMatchObject({ code: "binding_changed" });
    expect(readFileSync(join(root, "doc.txt"), "utf8")).toBe("before");
    db.close();
  });

  test("an earlier version that changed in the Trash, or one of another person, is not read back; gone items are told apart", async () => {
    const { db, binding, root } = setup();
    writeFileSync(join(root, "x.txt"), "v1");
    await swapThroughTrash(db, binding, "x.txt", () => ({ write: Buffer.from("v2") }), {
      itemId: "trash_swap_case_2",
      readMaxBytes: 1024,
    });
    await expect(
      readTrashCopy(db, { ...binding, actorId: "user_mallory" }, "trash_swap_case_2", 1024),
    ).rejects.toMatchObject({ code: "not_found" });
    expect(trashItemGone(db, "trash_swap_case_2")).toBe(false);
    writeFileSync(join(root, FILE_TRASH_DIR, "trash_swap_case_2"), "tampered!");
    await expect(readTrashCopy(db, binding, "trash_swap_case_2", 1024)).rejects.toMatchObject({
      code: "identity_changed",
    });
    expect(trashItemGone(db, "trash_no_such_item")).toBe(true);
    db.close();
  });

  test("an earlier version whose file left the Trash is told apart from one that changed", async () => {
    const { db, binding, root } = setup();
    writeFileSync(join(root, "y.txt"), "v1");
    await swapThroughTrash(db, binding, "y.txt", () => ({ write: Buffer.from("v2") }), {
      itemId: "trash_swap_case_3",
      readMaxBytes: 1024,
    });
    rmSync(join(root, FILE_TRASH_DIR, "trash_swap_case_3"));
    await expect(readTrashCopy(db, binding, "trash_swap_case_3", 1024)).rejects.toMatchObject({
      code: "not_found",
    });
    db.close();
  });
});
