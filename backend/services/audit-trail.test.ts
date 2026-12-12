import { expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import {
  AUDIT_CSV_COLUMNS,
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
