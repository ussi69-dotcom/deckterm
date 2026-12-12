import { ApiRequest as Request } from "./test-support/api-request";
import { afterAll, beforeAll, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { mkdtemp, readFile, realpath, rm, writeFile, mkdir } from "node:fs/promises";
import { join } from "node:path";
import {
  createInvitedUser,
  grantScopedCapability,
  setUserDisabled,
  setUserRole,
  writeAuditEvent,
} from "./services/foundation-state";

// The audit trail read and exported (audit S5; design
// docs/plans/2026-12-12-audit-trail-design.md), and the rows this slice adds
// for changes made through the Files and Git panels and for access allowed
// by a scoped grant.
//
// Foundation state is a module-level singleton in server.ts, so this file
// runs as its own `bun test` invocation (CLAUDE.md). It runs in non-bypass
// mode: the one HTTP actor is the development "anonymous" user, the
// bootstrapped owner, whose role a test switches where it needs an
// administrator or a member. Demo rows are written with times in 2020, so
// a filter on that year sees only them.

const PRESERVED_ENV = [
  "DECKTERM_STATE_DIR",
  "ALLOWED_FILE_ROOTS",
  "CF_ACCESS_TEAM_NAME",
  "CF_ACCESS_REQUIRED",
  "CF_ACCESS_AUD",
  "DECKTERM_BOOTSTRAP_ADMIN_EMAIL",
  "DECKTERM_PUBLISH_MODE",
  "DECKTERM_LEGACY_NO_BOOTSTRAP",
  "DECKTERM_OS_ISOLATION",
  "DECKTERM_RUNTIME_ENV",
  "DECKTERM_TRUSTED_TEAM",
  "TMUX_BACKEND",
  "TRUSTED_ORIGINS",
] as const;
const previousEnv: Record<string, string | undefined> = {};

let baseDir: string;
let stateDir: string;
let allowedRoot: string;
let repo: string;
let rootId: string;
let demoPerson: string;
let app: { fetch: (req: Request) => Response | Promise<Response> };

const YEAR_2020 = "from=2020-01-01T00:00:00.000Z&to=2021-01-01T00:00:00.000Z";

function openDb(): Database {
  return new Database(join(stateDir, "deckterm.db"));
}

function withDb<T>(run: (db: Database) => T): T {
  const db = openDb();
  try {
    return run(db);
  } finally {
    db.close();
  }
}

function setAnonymousRole(role: "owner" | "admin" | "member") {
  withDb((db) => setUserRole(db, { userId: "anonymous", role }));
}

async function asRole<T>(
  role: "owner" | "admin" | "member",
  run: () => Promise<T>,
): Promise<T> {
  setAnonymousRole(role);
  try {
    return await run();
  } finally {
    setAnonymousRole("owner");
  }
}

function auditRows(where: string, ...params: unknown[]) {
  return withDb((db) =>
    (
      db
        .query(
          `SELECT action, actor_user_id, resource_type, resource_id, decision, reason, data_json
             FROM audit_events WHERE ${where} ORDER BY created_at, rowid`,
        )
        .all(...(params as any[])) as Array<{
        action: string;
        actor_user_id: string | null;
        resource_type: string;
        resource_id: string | null;
        decision: string;
        reason: string | null;
        data_json: string;
      }>
    ).map((row) => ({ ...row, data: JSON.parse(row.data_json) })),
  );
}

function countRows(): number {
  return withDb(
    (db) =>
      (db.query("SELECT COUNT(*) AS n FROM audit_events").get() as { n: number })
        .n,
  );
}

function get(path: string) {
  return app.fetch(new Request(`http://deckterm.test${path}`));
}

function post(path: string, body: unknown) {
  return app.fetch(
    new Request(`http://deckterm.test${path}`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(body),
    }),
  );
}

async function git(cwd: string, ...args: string[]): Promise<string> {
  const proc = Bun.spawn(["git", ...args], {
    cwd,
    stdout: "pipe",
    stderr: "pipe",
  });
  const [out, err, code] = await Promise.all([
    new Response(proc.stdout).text(),
    new Response(proc.stderr).text(),
    proc.exited,
  ]);
  if (code !== 0) throw new Error(`git ${args.join(" ")} failed: ${err}`);
  return out;
}

// Ten demo rows, one a minute from 2020-06-01T10:00Z, newest last.
const DEMO = [
  { action: "terminal.create", decision: "allow", reason: "role_bundle", resourceType: "root", resourceId: "root_demo" },
  { action: "terminal.attach", decision: "allow", reason: "owner", resourceType: "terminal", resourceId: "term_demo1" },
  { action: "terminal.attach", decision: "deny", reason: "missing_capability", resourceType: "terminal", resourceId: "term_demo2" },
  { action: "git.commit", decision: "allow", reason: "ok", resourceType: "root", resourceId: "root_demo" },
  { action: "git.stash", decision: "allow", reason: "ok", resourceType: "root", resourceId: "root_demo" },
  { action: "users.create", decision: "deny", reason: "team_requires_isolation", resourceType: "user", resourceId: null },
  { action: "file.write", decision: "allow", reason: "editor_save", resourceType: "root", resourceId: "root_other" },
  { action: "grants.create", decision: "allow", reason: "ok", resourceType: "grant", resourceId: "grant_demo" },
  // A value a spreadsheet would run as a formula, in four columns.
  { action: "file.access", decision: "deny", reason: "+cmd|' /C calc'!A0", resourceType: "root", resourceId: "=HYPERLINK(\"x\")" },
  { action: "terminal.end", decision: "allow", reason: "-2+3", resourceType: "terminal", resourceId: "@SUM(1)" },
] as const;

beforeAll(async () => {
  for (const key of PRESERVED_ENV) previousEnv[key] = process.env[key];
  const tmp = process.env.TMPDIR || "/tmp";
  baseDir = await mkdtemp(join(tmp, "dk-audit-"));
  // A state folder that does not exist yet.
  stateDir = join(baseDir, "state");
  allowedRoot = await realpath(await mkdtemp(join(tmp, "dk-audit-root-")));
  repo = join(allowedRoot, "repo");

  process.env.DECKTERM_STATE_DIR = stateDir;
  process.env.ALLOWED_FILE_ROOTS = allowedRoot;
  process.env.CF_ACCESS_TEAM_NAME = "test-team";
  process.env.CF_ACCESS_REQUIRED = "0";
  delete process.env.CF_ACCESS_AUD;
  delete process.env.DECKTERM_BOOTSTRAP_ADMIN_EMAIL;
  delete process.env.DECKTERM_PUBLISH_MODE;
  delete process.env.DECKTERM_LEGACY_NO_BOOTSTRAP; // non-bypass: real authz
  delete process.env.DECKTERM_OS_ISOLATION;
  process.env.DECKTERM_RUNTIME_ENV = "development";
  delete process.env.DECKTERM_TRUSTED_TEAM;
  process.env.TMUX_BACKEND = "0";
  process.env.TRUSTED_ORIGINS = "http://localhost:4174";

  await git(allowedRoot, "init", "--bare", "origin.git");
  await git(allowedRoot, "init", "-b", "main", "repo");
  await git(repo, "config", "user.email", "test@deckterm.local");
  await git(repo, "config", "user.name", "DeckTerm Test");
  await writeFile(join(repo, "a.txt"), "one\n");
  await git(repo, "add", ".");
  await git(repo, "commit", "-m", "initial");
  await git(repo, "remote", "add", "origin", join(allowedRoot, "origin.git"));
  await git(repo, "push", "-u", "origin", "main");

  const serverModule = await import("./server");
  app = serverModule.createWebApp();
  await get("/api/foundation/status");
  const token = (await readFile(join(stateDir, "bootstrap-token"), "utf8")).trim();
  const res = await post("/api/bootstrap", { token });
  expect(res.status).toBe(200);

  withDb((db) => {
    rootId = (
      db
        .query("SELECT id FROM project_roots WHERE path = ?")
        .get(allowedRoot) as { id: string }
    ).id;
    demoPerson = createInvitedUser(db, {
      provider: "cloudflare_access",
      issuer: "test-team",
      subject: "audit-demo-person",
      displayName: "Demo Person",
      role: "member",
    }).user.id;
    DEMO.forEach((row, index) => {
      writeAuditEvent(db, {
        actorUserId: index % 2 === 0 ? demoPerson : "anonymous",
        action: row.action,
        resourceType: row.resourceType,
        resourceId: row.resourceId,
        decision: row.decision,
        reason: row.reason,
        data: index === 9 ? { note: "=1+1" } : { n: index },
        now: new Date(Date.UTC(2020, 5, 1, 10, index)),
      });
    });
  });
});

afterAll(async () => {
  await Promise.all(
    [baseDir, allowedRoot].map((dir) => rm(dir, { recursive: true, force: true })),
  );
  for (const key of PRESERVED_ENV) {
    if (previousEnv[key] === undefined) delete process.env[key];
    else process.env[key] = previousEnv[key];
  }
});

// ---------------------------------------------------------------------------
// Reading: the gate
// ---------------------------------------------------------------------------

test("the owner and an administrator read the trail; reading writes no row", async () => {
  for (const role of ["owner", "admin"] as const) {
    await asRole(role, async () => {
      const before = countRows();
      const res = await get(`/api/audit?${YEAR_2020}`);
      expect(res.status).toBe(200);
      const body = (await res.json()) as any;
      expect(body.rows.length).toBe(10);
      expect(countRows()).toBe(before);
    });
  }
});

test("a member gets the same refusal as on the people routes, and the refusal is audited", async () => {
  await asRole("member", async () => {
    const people = await get("/api/users");
    const audit = await get(`/api/audit?${YEAR_2020}`);
    expect(people.status).toBe(403);
    expect(audit.status).toBe(403);
    const peopleBody = (await people.json()) as any;
    const auditBody = (await audit.json()) as any;
    for (const key of ["error", "message", "reason"]) {
      expect(auditBody[key]).toBe(peopleBody[key]);
    }
    expect(auditBody.reason).toBe("missing_role");
    expect(auditBody.rows).toBeUndefined();
  });
  const denied = auditRows("action = ?", "audit.read");
  expect(denied.length).toBe(1);
  expect(denied[0]).toMatchObject({
    actor_user_id: "anonymous",
    resource_type: "audit",
    decision: "deny",
    reason: "missing_role",
  });
});

test("a disabled administrator is refused as user_disabled", async () => {
  await asRole("admin", async () => {
    withDb((db) => setUserDisabled(db, { userId: "anonymous", disabled: true }));
    try {
      const res = await get("/api/audit");
      expect(res.status).toBe(403);
      expect(((await res.json()) as any).reason).toBe("user_disabled");
      const exp = await get("/api/audit/export?format=csv");
      expect(exp.status).toBe(403);
    } finally {
      withDb((db) => setUserDisabled(db, { userId: "anonymous", disabled: false }));
    }
  });
});

// ---------------------------------------------------------------------------
// Reading: what a row holds, the filters, the cursor, the bounds
// ---------------------------------------------------------------------------

test("rows come newest first with what the row holds and the person's display name beside the id", async () => {
  const body = (await (await get(`/api/audit?${YEAR_2020}`)).json()) as any;
  expect(body.rows.map((r: any) => r.at)).toEqual(
    DEMO.map((_, i) => new Date(Date.UTC(2020, 5, 1, 10, i)).toISOString()).reverse(),
  );
  const newest = body.rows[0];
  expect(Object.keys(newest).sort()).toEqual(
    ["action", "actorId", "actorName", "at", "data", "decision", "id", "reason", "resourceId", "resourceType"].sort(),
  );
  expect(newest).toMatchObject({
    action: "terminal.end",
    actorId: "anonymous",
    decision: "allow",
    reason: "-2+3",
    resourceType: "terminal",
    resourceId: "@SUM(1)",
    data: { note: "=1+1" },
  });
  const oldest = body.rows.at(-1);
  expect(oldest.actorId).toBe(demoPerson);
  expect(oldest.actorName).toBe("Demo Person");
  expect(body.nextCursor).toBeNull();
});

test("each filter narrows the rows", async () => {
  const list = async (query: string) =>
    ((await (await get(`/api/audit?${YEAR_2020}&${query}`)).json()) as any).rows.map(
      (r: any) => r.action,
    );
  // Time range: from is inclusive, to is exclusive.
  const range = ((await (
    await get("/api/audit?from=2020-06-01T10:02:00.000Z&to=2020-06-01T10:04:00.000Z")
  ).json()) as any).rows.map((r: any) => r.action);
  expect(range).toEqual(["git.commit", "terminal.attach"]);
  expect((await list(`person=${encodeURIComponent(demoPerson)}`)).length).toBe(5);
  expect(await list("action=terminal.attach")).toEqual(["terminal.attach", "terminal.attach"]);
  // An action ending in "." is every action that starts with it.
  expect(await list("action=git.")).toEqual(["git.stash", "git.commit"]);
  expect(await list("decision=deny")).toEqual(["file.access", "users.create", "terminal.attach"]);
  expect(await list("resourceType=grant")).toEqual(["grants.create"]);
  expect(await list("resourceId=root_demo")).toEqual(["git.stash", "git.commit", "terminal.create"]);
  expect(await list("action=terminal.&decision=allow&resourceType=terminal")).toEqual([
    "terminal.end",
    "terminal.attach",
  ]);
});

test("the cursor pages through the rows without a gap or a repeat, and a row written meanwhile moves no page", async () => {
  const seen: string[] = [];
  let cursor: string | null = null;
  let pages = 0;
  do {
    const query = `${YEAR_2020}&limit=3${cursor ? `&cursor=${encodeURIComponent(cursor)}` : ""}`;
    const body = (await (await get(`/api/audit?${query}`)).json()) as any;
    expect(body.limit).toBe(3);
    expect(body.rows.length).toBeLessThanOrEqual(3);
    seen.push(...body.rows.map((r: any) => r.id));
    cursor = body.nextCursor;
    pages += 1;
    if (pages === 1) {
      // A newer row arrives between page 1 and page 2.
      withDb((db) =>
        writeAuditEvent(db, {
          actorUserId: "anonymous",
          action: "terminal.create",
          resourceType: "root",
          decision: "allow",
          reason: "late",
          now: new Date(Date.UTC(2020, 11, 31, 23, 59)),
        }),
      );
    }
  } while (cursor && pages < 10);
  expect(pages).toBe(4);
  expect(seen.length).toBe(10);
  expect(new Set(seen).size).toBe(10);
  // Remove the late row from the year again for the tests below.
  withDb((db) => db.query("DELETE FROM audit_events WHERE reason = 'late'").run());
});

test("the page size has a default and an upper bound; malformed values are refused by field", async () => {
  const dflt = (await (await get("/api/audit")).json()) as any;
  expect(dflt.limit).toBe(50);
  const capped = (await (await get("/api/audit?limit=100000")).json()) as any;
  expect(capped.limit).toBe(200);
  expect(capped.maxLimit).toBe(200);
  for (const [query, field] of [
    ["limit=0", "limit"],
    ["limit=abc", "limit"],
    ["from=yesterday", "from"],
    ["from=2020-06-02T00:00:00Z&to=2020-06-01T00:00:00Z", "to"],
    ["decision=maybe", "decision"],
    ["action=DROP%20TABLE", "action"],
    ["person=a%20b", "person"],
    ["resourceType=%3Cx%3E", "resourceType"],
    ["resourceId=a%2Fb%20c", "resourceId"],
    ["cursor=not-a-cursor", "cursor"],
  ] as const) {
    const res = await get(`/api/audit?${query}`);
    expect(res.status).toBe(400);
    expect(await res.json()).toEqual({
      error: "Invalid audit filter",
      reason: "invalid_filter",
      field,
    });
  }
});

// ---------------------------------------------------------------------------
// Export
// ---------------------------------------------------------------------------

function parseCsv(text: string): string[][] {
  const rows: string[][] = [];
  let row: string[] = [];
  let field = "";
  let quoted = false;
  for (let i = 0; i < text.length; i++) {
    const ch = text[i]!;
    if (quoted) {
      if (ch === '"' && text[i + 1] === '"') {
        field += '"';
        i++;
      } else if (ch === '"') quoted = false;
      else field += ch;
    } else if (ch === '"') quoted = true;
    else if (ch === ",") {
      row.push(field);
      field = "";
    } else if (ch === "\r" && text[i + 1] === "\n") {
      row.push(field);
      rows.push(row);
      row = [];
      field = "";
      i++;
    } else field += ch;
  }
  return rows;
}

test("CSV export: the filtered rows, formulas neutralised, the count stated, one audit row for the export", async () => {
  const before = auditRows("action = ?", "audit.export").length;
  const res = await get(`/api/audit/export?format=csv&${YEAR_2020}&decision=deny`);
  expect(res.status).toBe(200);
  expect(res.headers.get("content-type")).toBe("text/csv; charset=utf-8");
  expect(res.headers.get("content-disposition")).toMatch(
    /^attachment; filename="deckterm-audit-\d{8}T\d{6}Z\.csv"$/,
  );
  expect(res.headers.get("x-deckterm-audit-rows")).toBe("3");
  expect(res.headers.get("x-deckterm-audit-limit")).toBe("50000");
  expect(res.headers.get("x-deckterm-audit-limit-reached")).toBe("0");
  const csv = parseCsv(await res.text());
  expect(csv[0]).toEqual([
    "time",
    "person_id",
    "person_name",
    "action",
    "resource_type",
    "resource_id",
    "decision",
    "reason",
    "data",
  ]);
  expect(csv.length).toBe(4);
  expect(csv.slice(1).map((r) => r[3])).toEqual([
    "file.access",
    "users.create",
    "terminal.attach",
  ]);
  const formula = csv[1]!;
  expect(formula[5]).toBe("'=HYPERLINK(\"x\")");
  expect(formula[7]).toBe("'+cmd|' /C calc'!A0");
  expect(formula[2]).toBe("Demo Person");
  expect(csv[3]![2]).toBe("Demo Person");

  const allRes = await get(`/api/audit/export?format=csv&${YEAR_2020}&action=terminal.end`);
  const end = parseCsv(await allRes.text())[1]!;
  expect(end[5]).toBe("'@SUM(1)");
  expect(end[7]).toBe("'-2+3");
  // A value that only contains a sign later is left as it is.
  expect(end[8]).toBe('{"note":"=1+1"}');

  const rows = auditRows("action = ?", "audit.export");
  expect(rows.length).toBe(before + 2);
  expect(rows[before]).toMatchObject({
    actor_user_id: "anonymous",
    resource_type: "audit",
    resource_id: null,
    decision: "allow",
    reason: "role_owner",
  });
  expect(rows[before]!.data).toEqual({
    format: "csv",
    filter: {
      from: "2020-01-01T00:00:00.000Z",
      to: "2021-01-01T00:00:00.000Z",
      decision: "deny",
    },
    rows: 3,
    limit: 50000,
    limitReached: false,
  });
});

test("JSON Lines export: one row per line, the same fields as the reader", async () => {
  const res = await get(`/api/audit/export?format=jsonl&${YEAR_2020}`);
  expect(res.status).toBe(200);
  expect(res.headers.get("content-type")).toBe("application/x-ndjson; charset=utf-8");
  const text = await res.text();
  expect(text.endsWith("\n")).toBe(true);
  const lines = text.trimEnd().split("\n").map((line) => JSON.parse(line));
  expect(lines.length).toBe(10);
  expect(lines[0]).toMatchObject({ action: "terminal.end", resourceId: "@SUM(1)", data: { note: "=1+1" } });
  expect(lines.at(-1)).toMatchObject({ actorId: demoPerson, actorName: "Demo Person" });
});

test("the export has an upper bound, says when it was reached, and never holds its own row", async () => {
  const res = await get(`/api/audit/export?format=jsonl&${YEAR_2020}&limit=4`);
  expect(res.headers.get("x-deckterm-audit-rows")).toBe("4");
  expect(res.headers.get("x-deckterm-audit-limit")).toBe("4");
  expect(res.headers.get("x-deckterm-audit-limit-reached")).toBe("1");
  const lines = (await res.text()).trimEnd().split("\n");
  expect(lines.length).toBe(4);
  expect(JSON.parse(lines[0]!).action).toBe("terminal.end");

  const capped = await get(`/api/audit/export?format=csv&${YEAR_2020}&limit=999999999`);
  expect(capped.headers.get("x-deckterm-audit-limit")).toBe("50000");
  await capped.text();

  // An export of the export rows: the newest export row in the file is an
  // earlier one, not the row this export writes.
  const exportRowsBefore = auditRows("action = ?", "audit.export").length;
  const own = await get("/api/audit/export?format=jsonl&action=audit.export");
  const ownLines = (await own.text()).trimEnd().split("\n");
  expect(ownLines.length).toBe(exportRowsBefore);
  expect(auditRows("action = ?", "audit.export").length).toBe(exportRowsBefore + 1);
});

test("an export with no matching row is a header only (CSV) or empty (JSON Lines)", async () => {
  const csv = await get("/api/audit/export?format=csv&from=2001-01-01T00:00:00Z&to=2001-01-02T00:00:00Z");
  expect(csv.headers.get("x-deckterm-audit-rows")).toBe("0");
  expect(await csv.text()).toBe(
    "time,person_id,person_name,action,resource_type,resource_id,decision,reason,data\r\n",
  );
  const jsonl = await get("/api/audit/export?format=jsonl&from=2001-01-01T00:00:00Z&to=2001-01-02T00:00:00Z");
  expect(await jsonl.text()).toBe("");
});

test("export: a member is refused and audited; an unknown format is refused", async () => {
  await asRole("member", async () => {
    const res = await get("/api/audit/export?format=csv");
    expect(res.status).toBe(403);
    expect(((await res.json()) as any).reason).toBe("missing_role");
  });
  const denied = auditRows("action = ? AND decision = 'deny'", "audit.export");
  expect(denied.at(-1)).toMatchObject({ reason: "missing_role", data: { format: "csv" } });
  const bad = await get("/api/audit/export?format=xlsx");
  expect(bad.status).toBe(400);
  expect(((await bad.json()) as any).field).toBe("format");
});

// ---------------------------------------------------------------------------
// The rows this slice adds
// ---------------------------------------------------------------------------

function lastRow(action: string) {
  const rows = auditRows("action = ?", action);
  return rows.at(-1);
}

function expectChangeRow(action: string, data: Record<string, unknown>) {
  const row = lastRow(action);
  expect(row).toBeDefined();
  expect(row).toMatchObject({
    actor_user_id: "anonymous",
    resource_type: "root",
    resource_id: rootId,
    decision: "allow",
    reason: "ok",
  });
  expect(row!.data).toEqual(data);
}

test("git stage and unstage each leave a row with the number of paths", async () => {
  await writeFile(join(repo, "a.txt"), "two\n");
  expect((await post("/api/git/stage", { cwd: repo, paths: ["a.txt"] })).status).toBe(200);
  expectChangeRow("git.stage", { paths: 1, brokered: false });
  expect((await post("/api/git/unstage", { cwd: repo, paths: ["a.txt"] })).status).toBe(200);
  expectChangeRow("git.unstage", { paths: 1, brokered: false });
});

test("git commit leaves a row without the message", async () => {
  await post("/api/git/stage", { cwd: repo, paths: ["a.txt"] });
  const res = await post("/api/git/commit", { cwd: repo, message: "secret words in a message" });
  expect(res.status).toBe(200);
  expectChangeRow("git.commit", { amend: false, brokered: false });
  expect(JSON.stringify(auditRows("1 = 1"))).not.toContain("secret words");
});

test("git branch, checkout and stash leave rows without names", async () => {
  expect(
    (await post("/api/git/branch", { cwd: repo, action: "create", name: "topic-audit" })).status,
  ).toBe(200);
  expectChangeRow("git.branch", { op: "create", checkout: false, force: false, brokered: false });
  expect((await post("/api/git/checkout", { cwd: repo, branch: "topic-audit" })).status).toBe(200);
  expectChangeRow("git.checkout", { brokered: false });
  expect((await post("/api/git/checkout", { cwd: repo, branch: "main" })).status).toBe(200);
  expect(
    (await post("/api/git/branch", { cwd: repo, action: "delete", name: "topic-audit" })).status,
  ).toBe(200);
  expectChangeRow("git.branch", { op: "delete", checkout: false, force: false, brokered: false });

  await writeFile(join(repo, "a.txt"), "stashed\n");
  expect(
    (await post("/api/git/stash", { cwd: repo, action: "push", message: "private note" })).status,
  ).toBe(200);
  expectChangeRow("git.stash", { op: "push", brokered: false });
  expect((await post("/api/git/stash", { cwd: repo, action: "pop" })).status).toBe(200);
  expectChangeRow("git.stash", { op: "pop", brokered: false });
  const all = JSON.stringify(auditRows("1 = 1"));
  expect(all).not.toContain("topic-audit");
  expect(all).not.toContain("private note");
});

test("git discard leaves a row with the counts of tracked and untracked files", async () => {
  await writeFile(join(repo, "a.txt"), "dirty\n");
  await writeFile(join(repo, "new.txt"), "untracked\n");
  const res = await post("/api/git/discard", {
    cwd: repo,
    paths: ["a.txt", "new.txt"],
    confirm: true,
  });
  expect(res.status).toBe(200);
  expectChangeRow("git.discard", { tracked: 1, untracked: 1, brokered: false });
});

test("git push, pull and fetch each leave a row", async () => {
  await writeFile(join(repo, "b.txt"), "b\n");
  await git(repo, "add", "b.txt");
  await git(repo, "commit", "-m", "b");
  expect((await post("/api/git/push", { cwd: repo })).status).toBe(200);
  expectChangeRow("git.push", { setUpstream: false, brokered: false });
  expect((await post("/api/git/fetch", { cwd: repo })).status).toBe(200);
  expectChangeRow("git.fetch", { brokered: false });
  expect((await post("/api/git/pull", { cwd: repo })).status).toBe(200);
  expectChangeRow("git.pull", { brokered: false });
});

test("a failed git change leaves no change row", async () => {
  const before = auditRows("action = ?", "git.checkout").length;
  const res = await post("/api/git/checkout", { cwd: repo, branch: "no-such-branch" });
  expect(res.status).toBe(400);
  expect(auditRows("action = ?", "git.checkout").length).toBe(before);
});

test("upload, new folder and rename each leave a row without the names", async () => {
  const form = new FormData();
  form.append("file", new File(["hello upload"], "uploaded-name.txt"));
  const up = await app.fetch(
    new Request(`http://deckterm.test/api/files/upload?path=${encodeURIComponent(allowedRoot)}`, {
      method: "POST",
      body: form,
    }),
  );
  expect(up.status).toBe(200);
  expectChangeRow("file.upload", {
    bytes: 12,
    onExists: "ask",
    renamed: false,
    replaced: false,
    brokered: false,
  });

  // The same name again with "keep both": the row says it was renamed, and
  // still holds no name.
  const again = new FormData();
  again.append("file", new File(["hello upload"], "uploaded-name.txt"));
  const up2 = await app.fetch(
    new Request(
      `http://deckterm.test/api/files/upload?path=${encodeURIComponent(allowedRoot)}&onExists=keep_both`,
      { method: "POST", body: again },
    ),
  );
  expect(up2.status).toBe(200);
  expectChangeRow("file.upload", {
    bytes: 12,
    onExists: "keep_both",
    renamed: true,
    replaced: false,
    brokered: false,
  });

  const dir = join(allowedRoot, "made-folder");
  const mk = await app.fetch(
    new Request(`http://deckterm.test/api/files/mkdir?path=${encodeURIComponent(dir)}`, {
      method: "POST",
    }),
  );
  expect(mk.status).toBe(200);
  expectChangeRow("file.mkdir", { brokered: false });

  const mv = await post("/api/files/rename", {
    from: join(allowedRoot, "uploaded-name.txt"),
    to: join(dir, "renamed-name.txt"),
  });
  expect(mv.status).toBe(200);
  expectChangeRow("file.rename", { crossRoot: false, brokered: false });
  const all = JSON.stringify(
    auditRows("action IN ('file.upload','file.mkdir','file.rename')"),
  );
  expect(all).not.toContain("uploaded-name");
  expect(all).not.toContain("made-folder");
  expect(all).not.toContain("renamed-name");
});

test("access allowed by a scoped grant leaves an allow row naming the grant", async () => {
  await mkdir(join(allowedRoot, "member-area"), { recursive: true });
  await asRole("member", async () => {
    withDb((db) =>
      grantScopedCapability(db, {
        userId: "anonymous",
        capability: "root.use",
        resourceType: "root",
        resourceId: rootId,
      }),
    );
    const res = await app.fetch(
      new Request(
        `http://deckterm.test/api/files/mkdir?path=${encodeURIComponent(join(allowedRoot, "member-area", "sub"))}`,
        { method: "POST" },
      ),
    );
    expect(res.status).toBe(200);
  });
  const row = auditRows(
    "action = 'root.use' AND reason = 'scoped_grant'",
  ).at(-1);
  expect(row).toMatchObject({
    actor_user_id: "anonymous",
    resource_type: "root",
    resource_id: rootId,
    decision: "allow",
    reason: "scoped_grant",
  });
});
