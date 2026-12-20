// Company sign-in slice O3: `bun scripts/auth-sessions-revoke.ts --all` ends
// every sign-in session while the server is stopped (design 7.1). The tool
// runs as a child with an explicit DECKTERM_STATE_DIR under this test's
// temporary folder and --no-env-file. Seeds foundation state in this
// process, so it runs in its own `bun test`.
import { Database } from "bun:sqlite";
import { afterEach, expect, test } from "bun:test";
import { mkdtemp, rm, stat } from "node:fs/promises";
import { join, resolve } from "node:path";
import { createHash } from "node:crypto";
import { createSession } from "../backend/services/auth-sessions";
import { initializeFoundationState } from "../backend/services/foundation-state";

const SCRIPT = resolve(import.meta.dir, "auth-sessions-revoke.ts");
const STATE_OWNERSHIP = resolve(import.meta.dir, "../backend/services/state-ownership.ts");
const ISSUER = "https://login.microsoftonline.com/11111111-2222-3333-4444-555555555555/v2.0";
const FP = "c".repeat(64);
const tempDirs: string[] = [];
const children = new Set<Bun.Subprocess>();

afterEach(async () => {
  for (const child of children) {
    child.kill();
    await child.exited.catch(() => {});
  }
  children.clear();
  await Promise.all(tempDirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
});

async function tempDir() {
  const dir = await mkdtemp(join(process.env.TMPDIR || "/tmp", "dk-asr-"));
  tempDirs.push(dir);
  return dir;
}

function randomValue() {
  return Buffer.from(crypto.getRandomValues(new Uint8Array(32))).toString("base64url");
}

/** A row of the table of sign-ins in progress as earlier releases wrote it
 * (nothing writes that table now); returns the raw handle its hash belongs
 * to, so the output can be checked for it. */
function oldSigninRow(db: Database, now: Date): string {
  const handle = randomValue();
  db.query(
    `INSERT INTO oidc_login_transactions
      (handle_hash, state, nonce, code_verifier, return_to, config_fingerprint, created_at, expires_at)
     VALUES (?, ?, ?, ?, NULL, ?, ?, ?)`,
  ).run(
    createHash("sha256").update(handle).digest("hex"),
    randomValue(),
    randomValue(),
    randomValue(),
    FP,
    now.getTime(),
    now.getTime() + 10 * 60 * 1000,
  );
  return handle;
}

/** A state folder with two people, three sessions (one already revoked) and
 * one sign-in in progress. Returns the raw handles so the output can be
 * checked for them. */
async function seededStateDir() {
  const parent = await tempDir();
  const stateDir = join(parent, "s");
  const state = await initializeFoundationState({ stateDir, allowedFileRoots: [], env: {} });
  const db = state.db;
  const now = new Date();
  const iso = now.toISOString();
  const handles: string[] = [];
  for (const [userId, objectId] of [
    ["user_alice", "aaaaaaaa-0000-0000-0000-000000000001"],
    ["user_bob", "bbbbbbbb-0000-0000-0000-000000000002"],
  ]) {
    db.query(
      "INSERT INTO users (id, email, display_name, role, disabled, created_at, updated_at) VALUES (?, NULL, NULL, 'member', 0, ?, ?)",
    ).run(userId, iso, iso);
    db.query(
      "INSERT INTO auth_identities (id, provider, issuer, provider_subject, user_id, email, created_at, updated_at) VALUES (?, 'oidc', ?, ?, ?, NULL, ?, ?)",
    ).run(`ident_${userId}`, ISSUER, `oid:${objectId}`, userId, iso, iso);
    for (let i = 0; i < (userId === "user_alice" ? 2 : 1); i++) {
      const made = createSession(db, {
        userId,
        identity: { provider: "oidc", issuer: ISSUER, subject: `oid:${objectId}` },
        fingerprint: FP,
        now,
      });
      if (!made.ok) throw new Error(made.reason);
      handles.push(made.handle);
    }
  }
  db.query(
    "UPDATE auth_sessions SET revoked_at = 1, revoke_reason = 'signed_out' WHERE rowid = (SELECT MIN(rowid) FROM auth_sessions)",
  ).run();
  handles.push(oldSigninRow(db, now));
  db.close();
  return { stateDir, handles };
}

function readState(stateDir: string) {
  const db = new Database(join(stateDir, "deckterm.db"), { readonly: true });
  try {
    return {
      sessions: db.query("SELECT handle_hash, revoked_at, revoke_reason FROM auth_sessions ORDER BY rowid").all() as Array<{
        handle_hash: string;
        revoked_at: number | null;
        revoke_reason: string | null;
      }>,
      transactions: (db.query("SELECT COUNT(*) AS n FROM oidc_login_transactions").get() as { n: number }).n,
      audits: db
        .query("SELECT actor_user_id, decision, reason, data_json FROM audit_events WHERE action = 'auth.sessions.revoke_all'")
        .all() as Array<{ actor_user_id: string | null; decision: string; reason: string; data_json: string }>,
    };
  } finally {
    db.close();
  }
}

/** Runs the tool with a clean environment and no .env file. */
async function runTool(stateDir: string, args: string[] = ["--all"]) {
  const child = Bun.spawn([process.execPath, "--no-env-file", SCRIPT, ...args], {
    cwd: resolve(stateDir, ".."),
    env: {
      HOME: process.env.HOME || "/tmp",
      PATH: process.env.PATH || "/usr/bin:/bin",
      LANG: "C.UTF-8",
      DECKTERM_STATE_DIR: stateDir,
    },
    stdin: "ignore",
    stdout: "pipe",
    stderr: "pipe",
  });
  const [stdout, stderr, exitCode] = await Promise.all([
    new Response(child.stdout).text(),
    new Response(child.stderr).text(),
    child.exited,
  ]);
  return { stdout, stderr, output: stdout + stderr, exitCode };
}

/** Holds the state folder's ownership lock, as a running server does. */
async function holdStateOwnership(stateDir: string) {
  const child = Bun.spawn(
    [
      process.execPath,
      "--no-env-file",
      "-e",
      `import {acquireStateOwnership} from ${JSON.stringify(STATE_OWNERSHIP)}; globalThis.lease = acquireStateOwnership(${JSON.stringify(stateDir)}); console.log('LOCKED'); setInterval(()=>{},1000);`,
    ],
    { cwd: resolve(stateDir, ".."), stdout: "pipe", stderr: "inherit" },
  );
  children.add(child);
  const reader = child.stdout.getReader();
  const { value } = await reader.read();
  expect(new TextDecoder().decode(value)).toContain("LOCKED");
  return child;
}

function leaksSecret(output: string, stateDir: string, handles: string[]) {
  const hashes = readState(stateDir).sessions.map((row) => row.handle_hash);
  return [...handles, ...hashes].some((value) => output.includes(value));
}

test("refuses while the state lock is held", async () => {
  const { stateDir, handles } = await seededStateDir();
  const before = readState(stateDir);
  await holdStateOwnership(stateDir);
  const run = await runTool(stateDir);
  expect(run.exitCode).toBe(1);
  expect(run.stderr).toContain("Stop the service first");
  expect(readState(stateDir)).toEqual(before);
  expect(before.sessions.filter((row) => row.revoked_at === null)).toHaveLength(2);
  expect(before.audits).toHaveLength(0);
  expect(leaksSecret(run.output, stateDir, handles)).toBe(false);
});

test("revokes every session and writes one audit row", async () => {
  const { stateDir, handles } = await seededStateDir();
  const run = await runTool(stateDir);
  expect(run.exitCode).toBe(0);
  expect(run.stdout).toContain("Revoked 2 sign-in session(s) and removed 1 sign-in(s) in progress.");
  expect(leaksSecret(run.output, stateDir, handles)).toBe(false);

  const after = readState(stateDir);
  expect(after.sessions).toHaveLength(3);
  expect(after.sessions.every((row) => row.revoked_at !== null)).toBe(true);
  expect(after.sessions.map((row) => row.revoke_reason)).toEqual(["signed_out", "command_line", "command_line"]);
  expect(after.transactions).toBe(0);
  expect(after.audits).toHaveLength(1);
  expect(after.audits[0]).toMatchObject({ actor_user_id: null, decision: "allow", reason: "command_line" });
  expect(JSON.parse(after.audits[0].data_json)).toEqual({
    sessionsRevoked: 2,
    loginTransactionsDeleted: 1,
    source: "scripts/auth-sessions-revoke.ts",
  });
  expect(leaksSecret(after.audits[0].data_json, stateDir, handles)).toBe(false);

  // A second run finds nothing left and still records itself.
  const again = await runTool(stateDir);
  expect(again.exitCode).toBe(0);
  expect(again.stdout).toContain("Revoked 0 sign-in session(s) and removed 0 sign-in(s) in progress.");
  expect(readState(stateDir).audits).toHaveLength(2);
});

test("without --all, or with an unknown argument, it changes nothing", async () => {
  const { stateDir } = await seededStateDir();
  const before = readState(stateDir);
  const none = await runTool(stateDir, []);
  expect(none.exitCode).toBe(2);
  const unknown = await runTool(stateDir, ["--all", "--secret=abc"]);
  expect(unknown.exitCode).toBe(2);
  expect(unknown.output).not.toContain("abc");
  expect(readState(stateDir)).toEqual(before);
});

test("refuses a state folder that does not exist, and does not create it", async () => {
  const parent = await tempDir();
  const stateDir = join(parent, "missing");
  const run = await runTool(stateDir);
  expect(run.exitCode).toBe(1);
  expect(run.stderr).toContain("DECKTERM_STATE_DIR");
  await expect(stat(stateDir)).rejects.toMatchObject({ code: "ENOENT" });
});

// Review R2 (A2): a partly restored database still gets what can be ended,
// but the run is not reported as a success.
function readTable(stateDir: string, sql: string) {
  const db = new Database(join(stateDir, "deckterm.db"), { readonly: true });
  try {
    return db.query(sql).all() as Array<Record<string, unknown>>;
  } finally {
    db.close();
  }
}

function dropTable(stateDir: string, table: string) {
  const db = new Database(join(stateDir, "deckterm.db"));
  try {
    db.exec(`DROP TABLE ${table}`);
  } finally {
    db.close();
  }
}

test("only auth_sessions present: both live sessions are revoked, the audit row says incomplete, exit 1", async () => {
  const { stateDir, handles } = await seededStateDir();
  dropTable(stateDir, "oidc_login_transactions");
  const run = await runTool(stateDir);
  expect(run.exitCode).toBe(1);
  expect(run.stdout).toContain("Revoked 2 sign-in session(s) and removed 0 sign-in(s) in progress.");
  expect(run.stderr).toContain("the database is incomplete");
  expect(run.stderr).toContain("oidc_login_transactions");
  const hashes = readTable(stateDir, "SELECT handle_hash FROM auth_sessions").map((row) => row.handle_hash as string);
  expect([...handles, ...hashes].some((value) => run.output.includes(value))).toBe(false);
  const sessions = readTable(stateDir, "SELECT revoked_at, revoke_reason FROM auth_sessions ORDER BY rowid");
  expect(sessions.map((row) => row.revoke_reason)).toEqual(["signed_out", "command_line", "command_line"]);
  const audits = readTable(
    stateDir,
    "SELECT decision, reason, data_json FROM audit_events WHERE action = 'auth.sessions.revoke_all'",
  );
  expect(audits).toHaveLength(1);
  expect(audits[0].reason).toBe("database_incomplete");
  expect(JSON.parse(audits[0].data_json as string)).toEqual({
    sessionsRevoked: 2,
    loginTransactionsDeleted: 0,
    source: "scripts/auth-sessions-revoke.ts",
    databaseIncomplete: true,
    missingTable: "oidc_login_transactions",
  });
});

test("only oidc_login_transactions present: the sign-ins in progress are deleted, exit 1", async () => {
  const { stateDir } = await seededStateDir();
  dropTable(stateDir, "auth_sessions");
  const run = await runTool(stateDir);
  expect(run.exitCode).toBe(1);
  expect(run.stdout).toContain("Revoked 0 sign-in session(s) and removed 1 sign-in(s) in progress.");
  expect(run.stderr).toContain("auth_sessions");
  expect(readTable(stateDir, "SELECT COUNT(*) AS n FROM oidc_login_transactions")).toEqual([{ n: 0 }]);
  const audits = readTable(
    stateDir,
    "SELECT reason, data_json FROM audit_events WHERE action = 'auth.sessions.revoke_all'",
  );
  expect(audits).toHaveLength(1);
  expect(audits[0].reason).toBe("database_incomplete");
  expect(JSON.parse(audits[0].data_json as string)).toMatchObject({
    sessionsRevoked: 0,
    loginTransactionsDeleted: 1,
    databaseIncomplete: true,
    missingTable: "auth_sessions",
  });
});
