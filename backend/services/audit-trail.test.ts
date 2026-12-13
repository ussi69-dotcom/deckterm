import { expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { readdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { writeAuditEvent } from "./foundation-state";
import {
  AUDIT_CSV_COLUMNS,
  createAuditExportSlots,
  panelChangeDataProblem,
  auditRowToCsv,
  csvField,
  decodeAuditCursor,
  describeAuditFilter,
  encodeAuditCursor,
  listAuditPage,
  parseAuditQuery,
  planAuditExport,
  streamAuditExport,
} from "./audit-trail";

// The reader's pure parts and its queries, on a database that holds only
// the two tables it reads (no foundation state, no server).

function makeDb(): Database {
  const db = new Database(":memory:");
  db.run(`CREATE TABLE users (id TEXT PRIMARY KEY, email TEXT, display_name TEXT)`);
  db.run(`CREATE TABLE audit_events (
    id TEXT PRIMARY KEY, actor_user_id TEXT, action TEXT NOT NULL,
    resource_type TEXT NOT NULL, resource_id TEXT, decision TEXT NOT NULL,
    reason TEXT, data_json TEXT NOT NULL DEFAULT '{}', created_at TEXT NOT NULL)`);
  return db;
}

function insert(
  db: Database,
  row: { id: string; at: string; action?: string; actor?: string | null; data?: string },
) {
  db.query(
    `INSERT INTO audit_events (id, actor_user_id, action, resource_type, resource_id, decision, reason, data_json, created_at)
     VALUES (?, ?, ?, 'root', NULL, 'allow', 'ok', ?, ?)`,
  ).run(
    row.id,
    row.actor === undefined ? "u1" : row.actor,
    row.action ?? "git.commit",
    row.data ?? "{}",
    row.at,
  );
}

test("parseAuditQuery: empty values are unset; set values are kept in one canonical form", () => {
  const parsed = parseAuditQuery({
    from: "2020-06-01T10:00:00+02:00",
    to: " ",
    person: "oid:1111aaaa-2222-4333-8444-55555555cafe",
    action: "git.",
    decision: "deny",
    resourceType: "root",
    resourceId: "root_ab12",
  });
  expect(parsed).toEqual({
    ok: true,
    filter: {
      from: "2020-06-01T08:00:00.000Z",
      person: "oid:1111aaaa-2222-4333-8444-55555555cafe",
      action: "git.",
      decision: "deny",
      resourceType: "root",
      resourceId: "root_ab12",
    },
    limit: 50,
    cursor: null,
  });
});

test("parseAuditQuery: the limit is bounded and malformed values name their field", () => {
  const ok = parseAuditQuery({ limit: "7000" }, { defaultLimit: 10, maxLimit: 300 });
  expect(ok.ok && ok.limit).toBe(300);
  const dflt = parseAuditQuery({}, { defaultLimit: 10, maxLimit: 300 });
  expect(dflt.ok && dflt.limit).toBe(10);
  expect(parseAuditQuery({ limit: "-1" })).toEqual({ ok: false, field: "limit" });
  expect(parseAuditQuery({ limit: "1.5" })).toEqual({ ok: false, field: "limit" });
  expect(parseAuditQuery({ from: "2020" })).toEqual({ ok: false, field: "from" });
  expect(parseAuditQuery({ to: "2020-13-45T99:99" })).toEqual({ ok: false, field: "to" });
  expect(
    parseAuditQuery({ from: "2020-01-02T00:00Z", to: "2020-01-01T00:00Z" }),
  ).toEqual({ ok: false, field: "to" });
  expect(parseAuditQuery({ action: "Git.Commit" })).toEqual({ ok: false, field: "action" });
  expect(parseAuditQuery({ person: "x".repeat(161) })).toEqual({ ok: false, field: "person" });
  expect(parseAuditQuery({ resourceId: "a b" })).toEqual({ ok: false, field: "resourceId" });
  expect(parseAuditQuery({ cursor: "e30" })).toEqual({ ok: false, field: "cursor" });
});

test("the cursor is the last row's time and id, and only that shape decodes", () => {
  const cursor = { at: "2020-06-01T10:00:00.000Z", id: "audit_0123456789abcdef" };
  expect(decodeAuditCursor(encodeAuditCursor(cursor))).toEqual(cursor);
  const forged = Buffer.from(JSON.stringify(["2020-06-01", "x' OR 1=1"])).toString("base64url");
  expect(decodeAuditCursor(forged)).toBeNull();
  expect(decodeAuditCursor("")).toBeNull();
  expect(decodeAuditCursor("%%%")).toBeNull();
});

test("describeAuditFilter keeps only what was set", () => {
  expect(describeAuditFilter({ decision: "allow", action: "git." })).toEqual({
    action: "git.",
    decision: "allow",
  });
  expect(describeAuditFilter({})).toEqual({});
});

test("csvField neutralises a value a spreadsheet would run, and quotes every field", () => {
  expect(csvField("=SUM(A1)")).toBe(`"'=SUM(A1)"`);
  expect(csvField("+1")).toBe(`"'+1"`);
  expect(csvField("-1")).toBe(`"'-1"`);
  expect(csvField("@cmd")).toBe(`"'@cmd"`);
  expect(csvField("\tx")).toBe(`"'\tx"`);
  expect(csvField("\rx")).toBe(`"'\rx"`);
  expect(csvField("a=b")).toBe(`"a=b"`);
  expect(csvField('say "hi", ok')).toBe(`"say ""hi"", ok"`);
  expect(csvField(null)).toBe(`""`);
  expect(AUDIT_CSV_COLUMNS.length).toBe(9);
  const line = auditRowToCsv({
    id: "audit_1",
    at: "2020-06-01T10:00:00.000Z",
    actorId: "u1",
    actorName: null,
    action: "file.access",
    resourceType: "root",
    resourceId: "=x",
    decision: "deny",
    reason: null,
    data: { a: 1 },
  });
  expect(line).toBe(
    `"2020-06-01T10:00:00.000Z","u1","","file.access","root","'=x","deny","","{""a"":1}"\r\n`,
  );
});

test("listAuditPage: newest first, ties broken by id, the display name joined, bad data shown as an empty object", () => {
  const db = makeDb();
  db.run("INSERT INTO users (id, display_name) VALUES ('u1', 'Demo Person'), ('u2', '  ')");
  insert(db, { id: "audit_a", at: "2020-06-01T10:00:00.000Z" });
  insert(db, { id: "audit_c", at: "2020-06-01T10:01:00.000Z", actor: "u2" });
  insert(db, { id: "audit_b", at: "2020-06-01T10:01:00.000Z", data: "not json" });
  insert(db, { id: "audit_d", at: "2020-06-01T10:02:00.000Z", actor: null });
  const first = listAuditPage(db, {}, { limit: 2 });
  expect(first.rows.map((r) => r.id)).toEqual(["audit_d", "audit_c"]);
  expect(first.rows[0]!.actorId).toBeNull();
  expect(first.rows[1]!.actorName).toBeNull();
  const second = listAuditPage(db, {}, { limit: 2, cursor: decodeAuditCursor(first.nextCursor!) });
  expect(second.rows.map((r) => r.id)).toEqual(["audit_b", "audit_a"]);
  expect(second.rows[0]!.data).toEqual({});
  expect(second.rows[1]!.actorName).toBe("Demo Person");
  expect(second.nextCursor).toBeNull();
});

async function readAll(stream: ReadableStream<Uint8Array>): Promise<string> {
  return new Response(stream).text();
}

test("an export covers the rows that existed when it was planned, in steps, up to its limit", async () => {
  const db = makeDb();
  for (let i = 0; i < 1203; i++) {
    insert(db, {
      id: `audit_${String(i).padStart(5, "0")}`,
      at: new Date(Date.UTC(2020, 0, 1, 0, 0, i)).toISOString(),
      action: i % 3 === 0 ? "git.stash" : "git.commit",
    });
  }
  const plan = planAuditExport(db, {}, 50_000);
  expect(plan).toMatchObject({ rows: 1203, limitReached: false });
  // A row written after the plan (the export's own row, say) is not in it.
  insert(db, { id: "audit_late", at: "2021-01-01T00:00:00.000Z" });
  const lines = (await readAll(streamAuditExport(db, {}, plan, "jsonl"))).trimEnd().split("\n");
  expect(lines.length).toBe(1203);
  expect(new Set(lines.map((l) => JSON.parse(l).id)).size).toBe(1203);
  expect(JSON.parse(lines[0]!).id).toBe("audit_01202");
  expect(JSON.parse(lines.at(-1)!).id).toBe("audit_00000");

  const cut = planAuditExport(db, { action: "git.stash" }, 100);
  expect(cut).toMatchObject({ rows: 100, limitReached: true });
  const csv = (await readAll(streamAuditExport(db, { action: "git.stash" }, cut, "csv")))
    .trimEnd()
    .split("\r\n");
  expect(csv.length).toBe(101);
  expect(csv[0]).toBe(AUDIT_CSV_COLUMNS.join(","));
});

// ---------------------------------------------------------------------------
// Fix round 1 (review of 12 December)
// ---------------------------------------------------------------------------

test("csvField also neutralises a formula after leading white space or control characters, and a leading line feed", () => {
  expect(csvField(" =1+1")).toBe(`"' =1+1"`);
  expect(csvField("\n=1+1")).toBe(`"'\n=1+1"`);
  expect(csvField("\t@x")).toBe(`"'\t@x"`);
  expect(csvField("\u00a0=1")).toBe(`"'\u00a0=1"`);
  expect(csvField("\nplain")).toBe(`"'\nplain"`);
  expect(csvField("  plain")).toBe(`"  plain"`);
  expect(csvField("a\n=b")).toBe(`"a\n=b"`);
});

test("export slots: one per person, two for the server, freed once", () => {
  const slots = createAuditExportSlots();
  const a1 = slots.acquire("a");
  expect(a1).not.toBeNull();
  expect(slots.acquire("a")).toBeNull();
  const b1 = slots.acquire("b");
  expect(b1).not.toBeNull();
  expect(slots.acquire("c")).toBeNull();
  expect(slots.running).toBe(2);
  a1!();
  a1!();
  expect(slots.running).toBe(1);
  const c1 = slots.acquire("c");
  expect(c1).not.toBeNull();
  expect(slots.acquire("a")).toBeNull();
  b1!();
  expect(slots.acquire("a")).not.toBeNull();
});

function exportDb(rows: number): Database {
  const db = makeDb();
  for (let i = 0; i < rows; i++) {
    insert(db, { id: `audit_${String(i).padStart(5, "0")}`, at: new Date(Date.UTC(2020, 0, 1, 0, 0, i)).toISOString() });
  }
  return db;
}

test("the export stream calls its done hook once when it ends, is cancelled or fails", async () => {
  // Ends.
  let ended = 0;
  const db1 = exportDb(3);
  const all = await new Response(
    streamAuditExport(db1, {}, planAuditExport(db1, {}, 100), "jsonl", () => ended++),
  ).text();
  expect(all.trimEnd().split("\n").length).toBe(3);
  expect(ended).toBe(1);

  // Cancelled after the first piece.
  let cancelled = 0;
  const db2 = exportDb(1200);
  const reader = streamAuditExport(db2, {}, planAuditExport(db2, {}, 5000), "csv", () => cancelled++).getReader();
  await reader.read();
  await reader.cancel();
  expect(cancelled).toBe(1);

  // Fails: the database goes away in the middle of the export.
  let failed = 0;
  const db3 = exportDb(1200);
  const failing = streamAuditExport(db3, {}, planAuditExport(db3, {}, 5000), "jsonl", () => failed++).getReader();
  await failing.read();
  db3.close();
  await expect(failing.read()).rejects.toBeDefined();
  expect(failed).toBe(1);
});

test("panelChangeDataProblem: only listed keys, and values of each key's own kind", () => {
  const roots = ["root_a", "root_b"];
  expect(panelChangeDataProblem("git.stash", { op: "pop", brokered: false }, roots)).toBeNull();
  expect(panelChangeDataProblem("git.stash", { op: "clear", brokered: false }, roots)).toMatch(/op/);
  expect(panelChangeDataProblem("git.commit", { amend: "yes" }, roots)).toMatch(/amend/);
  expect(panelChangeDataProblem("git.commit", { message: "x" }, roots)).toMatch(/unknown key/);
  expect(panelChangeDataProblem("git.discard", { tracked: -1, untracked: 0 }, roots)).toMatch(/tracked/);
  expect(panelChangeDataProblem("git.discard", { tracked: 1.5, untracked: 0 }, roots)).toMatch(/tracked/);
  expect(panelChangeDataProblem("file.rename", { crossRoot: true, toRootId: "root_b", brokered: false }, roots)).toBeNull();
  expect(panelChangeDataProblem("file.rename", { crossRoot: true, toRootId: "/srv/x" }, roots)).toMatch(/toRootId/);
  expect(panelChangeDataProblem("file.delete", {}, roots)).toMatch(/unknown action/);
  expect(panelChangeDataProblem("toString", {}, roots)).toMatch(/unknown action/);
});

// Review P3-2: the cursor keeps the stored time exactly and accepts only the
// form toISOString() writes. That holds because every audit row is written
// through writeAuditEvent, which stores new Date().toISOString() (or the
// toISOString() of the Date a caller passes). Pin both.
test("every audit row is written by writeAuditEvent, in the toISOString form the cursor reads", () => {
  const root = join(import.meta.dir, "..", "..");
  const sources: string[] = [];
  const walk = (dir: string) => {
    for (const name of readdirSync(dir)) {
      if (name === "node_modules" || name.startsWith(".")) continue;
      const path = join(dir, name);
      if (statSync(path).isDirectory()) walk(path);
      else if (/\.(ts|js)$/.test(name) && !/\.test\.(ts|js)$/.test(name)) sources.push(path);
    }
  };
  walk(join(root, "backend"));
  walk(join(root, "scripts"));
  const writers = sources.filter((path) =>
    /INSERT\s+(OR\s+\w+\s+)?INTO\s+audit_events/i.test(readFileSync(path, "utf8")),
  );
  expect(writers.map((p) => p.slice(root.length + 1))).toEqual([
    "backend/services/foundation-state.ts",
  ]);

  const db = makeDb();
  const when = new Date(Date.UTC(2026, 11, 11, 12, 0, 0));
  const id = writeAuditEvent(db, {
    action: "git.commit",
    resourceType: "root",
    decision: "allow",
    now: when,
  });
  const stored = (db.query("SELECT created_at FROM audit_events WHERE id = ?").get(id) as { created_at: string }).created_at;
  expect(stored).toBe("2026-12-11T12:00:00.000Z");
  expect(decodeAuditCursor(encodeAuditCursor({ at: stored, id }))).toEqual({ at: stored, id });
});
