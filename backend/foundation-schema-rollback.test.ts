import { afterEach, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { copyFileSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  migrateFoundationDb,
  recordTerminalSession,
} from "./services/foundation-state";
import {
  assertAdditiveSchemaCompatibility,
  captureSchemaContract,
} from "../scripts/release-state";

// The production release driver (scripts/deploy_release.sh) refuses a release
// whose migrated copy of the live database is not rollback-compatible with
// the running release: existing tables, columns, table constraints and
// indexes must stay as they are; only new tables and safely appended columns
// pass. It runs the RUNNING release's copy of scripts/release-state.ts, so a
// migration has to pass the rules as shipped, not as edited later.
//
// Recorded case (2026-10-23, PR #44): migration 11 first added five columns
// and an index to terminal_sessions. SQLite inserts an added column before
// the table's FOREIGN KEY clause, so the driver saw a changed CREATE TABLE
// and a new index on an existing table, and refused the deploy.

const FIXTURE = join(
  import.meta.dir,
  "fixtures",
  "schema",
  "foundation-b04c791.sql",
);

const dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs.splice(0))
    rmSync(dir, { recursive: true, force: true });
});

function productionShapedDatabase(): { dir: string; path: string } {
  const dir = mkdtempSync(join(tmpdir(), "dt-schema-"));
  dirs.push(dir);
  const path = join(dir, "baseline.db");
  const db = new Database(path, { create: true });
  db.exec(readFileSync(FIXTURE, "utf8"));
  db.close();
  return { dir, path };
}

test("the current migrations are rollback-compatible with production release b04c791", () => {
  const { dir, path } = productionShapedDatabase();
  const baseline = captureSchemaContract(path, "b04c791");

  const migratedPath = join(dir, "candidate.db");
  copyFileSync(path, migratedPath);
  const db = new Database(migratedPath);
  migrateFoundationDb(db);
  // Idempotent: a second start adds nothing the driver would refuse.
  migrateFoundationDb(db);
  db.close();
  const candidate = captureSchemaContract(migratedPath, "candidate");

  // The driver's own check; its message names every refused change.
  let refusal = "";
  try {
    assertAdditiveSchemaCompatibility(baseline, candidate);
  } catch (error) {
    refusal = error instanceof Error ? error.message : String(error);
  }
  expect(refusal).toBe("");
});

test("the fixture is the version-10 schema the driver compares against", () => {
  const { path } = productionShapedDatabase();
  const db = new Database(path, { readonly: true });
  const versions = (
    db
      .query("SELECT version FROM schema_migrations ORDER BY version")
      .all() as Array<{ version: number }>
  ).map((row) => row.version);
  db.close();
  expect(versions).toEqual([1, 2, 3, 4, 5, 6, 7, 8, 9, 10]);
});

/** What the driver's check says about moving from one schema to the other;
 *  empty when it accepts. */
function driverRefusal(baselinePath: string, candidatePath: string): string {
  try {
    assertAdditiveSchemaCompatibility(
      captureSchemaContract(baselinePath, "baseline"),
      captureSchemaContract(candidatePath, "candidate"),
    );
    return "";
  } catch (error) {
    return error instanceof Error ? error.message : String(error);
  }
}

function linkedViewTable(path: string) {
  const db = new Database(path, { readonly: true });
  const marker = db
    .query("SELECT version FROM schema_migrations WHERE version = 16")
    .all();
  db.close();
  const table = captureSchemaContract(path, "check").tables.find(
    (item) => item.name === "terminal_linked_views",
  );
  return {
    marker,
    columns: table?.columns.map((column) => [
      column.name,
      column.type,
      column.notNull,
      column.primaryKey,
    ]),
    foreignKeys: table?.foreignKeys,
    indexedColumns: table?.indexes
      .filter((index) => index.origin === "c")
      .map((index) =>
        index.columns.filter((column) => column.key).map((c) => c.name),
      ),
  };
}

test("a fresh database and an upgraded one both have the linked-view table", () => {
  const { dir, path: upgraded } = productionShapedDatabase();
  const fresh = join(dir, "fresh.db");
  for (const path of [fresh, upgraded]) {
    const db = new Database(path, { create: true });
    migrateFoundationDb(db);
    // A second start changes nothing.
    migrateFoundationDb(db);
    db.close();
    expect(linkedViewTable(path)).toEqual({
      marker: [{ version: 16 }],
      columns: [
        ["terminal_id", "TEXT", 0, 1],
        ["source_terminal_id", "TEXT", 1, 0],
        ["tmux_session_name", "TEXT", 1, 0],
        ["created_at", "TEXT", 1, 0],
      ],
      foreignKeys: [],
      indexedColumns: [["tmux_session_name"]],
    });
  }
});

test("the linked-view table is the only change to a database that lacks it, and the driver accepts it", () => {
  const { dir } = productionShapedDatabase();
  const before = join(dir, "before.db");
  const old = new Database(before, { create: true });
  migrateFoundationDb(old);
  old.exec(`
    DROP TABLE terminal_linked_views;
    DELETE FROM schema_migrations WHERE version = 16;
  `);
  old.close();

  const after = join(dir, "after.db");
  copyFileSync(before, after);
  const db = new Database(after);
  migrateFoundationDb(db);
  db.close();

  expect(driverRefusal(before, after)).toBe("");
  const { tables: oldTables } = captureSchemaContract(before, "before");
  const { tables: newTables } = captureSchemaContract(after, "after");
  expect(newTables.filter((t) => t.name !== "terminal_linked_views")).toEqual(
    oldTables,
  );
  expect(newTables).toHaveLength(oldTables.length + 1);
});

test("a release that does not know the linked-view table ends and deletes a view's row as before", async () => {
  const {
    deleteLinkedViewsWithoutSession,
    getLinkedViewRecord,
    listActiveLinkedViewIds,
    recordLinkedViewSession,
  } = await import("./services/foundation-state");
  const { path } = productionShapedDatabase();
  const db = new Database(path);
  db.exec("PRAGMA foreign_keys = ON");
  migrateFoundationDb(db);
  recordTerminalSession(db, { id: "term-source", cwd: "/work" });
  recordLinkedViewSession(db, {
    id: "term-view",
    cwd: "/work",
    sourceTerminalId: "term-source",
    sourceSessionName: "deckterm_test_term-source",
  });

  // The statements of version 10, which name only the tables it has.
  db.exec(`
    UPDATE terminal_sessions SET status = 'ended', ended_at = '2026-01-01T00:00:00.000Z'
    WHERE id = 'term-view';
    DELETE FROM terminal_sessions WHERE id = 'term-view';
  `);
  expect(
    db.query("SELECT id FROM terminal_sessions ORDER BY id").all(),
  ).toEqual([{ id: "term-source" }]);

  // The record it left behind counts for nothing, and the next start of a
  // release that knows the table removes it.
  expect(getLinkedViewRecord(db, "term-view")).not.toBeNull();
  expect(listActiveLinkedViewIds(db, "deckterm_test_term-source")).toEqual([]);
  expect(deleteLinkedViewsWithoutSession(db)).toBe(1);
  expect(getLinkedViewRecord(db, "term-view")).toBeNull();
  db.close();
});
