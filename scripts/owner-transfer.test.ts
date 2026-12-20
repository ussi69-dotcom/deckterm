// Sign-in follow-up slice O9: bun scripts/owner-transfer.ts hands the owner
// role to another person from the server, while DeckTerm is stopped. The tool
// runs as a child with an explicit environment (DECKTERM_STATE_DIR under this
// test's temporary folder) and --no-env-file. Seeds foundation state in this
// process, so it runs in its own `bun test`.
import { Database } from "bun:sqlite";
import { afterEach, expect, test } from "bun:test";
import { mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { createHash } from "node:crypto";
import { createSession } from "../backend/services/auth-sessions";
import {
  createInvitedUser,
  grantScopedCapability,
  initializeFoundationState,
} from "../backend/services/foundation-state";
import { createTestClientCredential } from "../backend/oidc-test-issuer";

const SCRIPT = resolve(import.meta.dir, "owner-transfer.ts");
const STATE_OWNERSHIP = resolve(import.meta.dir, "../backend/services/state-ownership.ts");
const TENANT = "0a1b2c3d-0000-4000-8000-00000000c0de";
const CLIENT = "0a1b2c3d-0000-4000-8000-00000000c11e";
const ISSUER = `https://login.microsoftonline.com/${TENANT}/v2.0`;
const ORIGIN = "https://deckterm.example.test";
const FP = "c".repeat(64);
const OID_OWNER = "aaaaaaaa-0000-4000-8000-000000000001";
const OID_ADMIN = "bbbbbbbb-0000-4000-8000-000000000002";
const OID_MEMBER = "cccccccc-0000-4000-8000-000000000003";
const OID_NEW = "dddddddd-0000-4000-8000-000000000004";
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
  const dir = await mkdtemp(join(process.env.TMPDIR || "/tmp", "dk-otr-"));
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

function addPerson(
  db: Database,
  userId: string,
  objectId: string,
  role: "owner" | "admin" | "member",
  options: { disabled?: boolean; email?: string } = {},
) {
  const iso = new Date().toISOString();
  db.query(
    "INSERT INTO users (id, email, display_name, role, disabled, created_at, updated_at) VALUES (?, ?, NULL, ?, ?, ?, ?)",
  ).run(userId, options.email ?? null, role, options.disabled ? 1 : 0, iso, iso);
  db.query(
    "INSERT INTO auth_identities (id, provider, issuer, provider_subject, user_id, email, created_at, updated_at) VALUES (?, 'oidc', ?, ?, ?, NULL, ?, ?)",
  ).run(`ident_${userId}`, ISSUER, `oid:${objectId}`, userId, iso, iso);
}

/** A state folder with an owner (holding one wildcard grant), an admin
 * never reviewed, a disabled member, two live sessions and one sign-in in
 * progress. Returns the raw handles so the output can be checked for them. */
async function seededStateDir() {
  const parent = await tempDir();
  const stateDir = join(parent, "s");
  const state = await initializeFoundationState({ stateDir, allowedFileRoots: [], env: {} });
  const db = state.db;
  const now = new Date();
  addPerson(db, "user_owner", OID_OWNER, "owner", { email: "owner@example.test" });
  addPerson(db, "user_admin", OID_ADMIN, "admin", { email: "admin@example.test" });
  addPerson(db, "user_member", OID_MEMBER, "member", { disabled: true, email: "member@example.test" });
  grantScopedCapability(db, { userId: "user_owner", capability: "terminal.create", resourceType: "*", resourceId: "*" });
  grantScopedCapability(db, { userId: "user_member", capability: "root.use", resourceType: "root", resourceId: "root_1" });
  const handles: string[] = [];
  for (const [userId, objectId] of [
    ["user_owner", OID_OWNER],
    ["user_admin", OID_ADMIN],
  ]) {
    const made = createSession(db, {
      userId,
      identity: { provider: "oidc", issuer: ISSUER, subject: `oid:${objectId}` },
      fingerprint: FP,
      now,
    });
    if (!made.ok) throw new Error(made.reason);
    handles.push(made.handle);
  }
  handles.push(oldSigninRow(db, now));
  db.close();
  return { stateDir, handles };
}

/** Everything the tool may change, for before/after comparisons. */
function readState(stateDir: string) {
  const db = new Database(join(stateDir, "deckterm.db"), { readonly: true });
  try {
    return {
      users: db
        .query("SELECT id, email, display_name, role, disabled, multiuser_reviewed_at, updated_at FROM users ORDER BY id")
        .all() as Array<Record<string, unknown>>,
      identities: db
        .query("SELECT provider, issuer, provider_subject, user_id, email FROM auth_identities ORDER BY provider_subject")
        .all() as Array<Record<string, unknown>>,
      grants: db
        .query("SELECT user_id, capability, resource_type, resource_id FROM scoped_grants ORDER BY user_id, capability")
        .all() as Array<Record<string, unknown>>,
      sessions: db
        .query("SELECT handle_hash, revoked_at, revoke_reason FROM auth_sessions ORDER BY rowid")
        .all() as Array<{ handle_hash: string; revoked_at: number | null; revoke_reason: string | null }>,
      transactions: (db.query("SELECT COUNT(*) AS n FROM oidc_login_transactions").get() as { n: number }).n,
      audits: db
        .query("SELECT actor_user_id, resource_id, decision, reason, data_json FROM audit_events WHERE action = 'users.owner_transfer'")
        .all() as Array<{ actor_user_id: string | null; resource_id: string; decision: string; reason: string; data_json: string }>,
    };
  } finally {
    db.close();
  }
}

/** The company sign-in settings a server would start with, plus per-user
 * isolation, and a key and certificate made in memory for this run. */
async function oidcEnv(extra: Record<string, string> = {}) {
  const dir = await tempDir();
  const credential = await createTestClientCredential();
  const keyFile = join(dir, "client-key.pem");
  const certFile = join(dir, "client-cert.pem");
  await writeFile(keyFile, credential.privateKeyPem, { mode: 0o600 });
  await writeFile(certFile, credential.certificatePem, { mode: 0o644 });
  return {
    DECKTERM_PUBLISH_MODE: "nginx",
    TRUSTED_ORIGINS: ORIGIN,
    DECKTERM_OS_ISOLATION: "1",
    DECKTERM_OIDC_REQUIRED: "1",
    DECKTERM_OIDC_PROFILE: "entra",
    DECKTERM_OIDC_ISSUER: ISSUER,
    DECKTERM_OIDC_TENANT_ID: TENANT,
    DECKTERM_OIDC_CLIENT_ID: CLIENT,
    DECKTERM_OIDC_CLIENT_KEY_FILE: keyFile,
    DECKTERM_OIDC_CLIENT_CERT_FILE: certFile,
    DECKTERM_OIDC_REDIRECT_URI: `${ORIGIN}/auth/callback`,
    ...extra,
  };
}

/** Runs the tool with a clean environment and no .env file. */
async function runTool(stateDir: string, args: string[], extraEnv: Record<string, string> = {}) {
  const child = Bun.spawn([process.execPath, "--no-env-file", SCRIPT, ...args], {
    cwd: resolve(stateDir, ".."),
    env: {
      HOME: process.env.HOME || "/tmp",
      PATH: process.env.PATH || "/usr/bin:/bin",
      LANG: "C.UTF-8",
      DECKTERM_STATE_DIR: stateDir,
      ...extraEnv,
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

/** True when the output holds a session handle, its hash or the setup token. */
async function leaksSecret(output: string, stateDir: string, handles: string[], token?: string) {
  const hashes = readState(stateDir).sessions.map((row) => row.handle_hash);
  const secrets = [...handles, ...hashes, ...(token ? [token] : [])];
  return secrets.some((value) => output.includes(value));
}

async function readToken(stateDir: string) {
  return (await readFile(join(stateDir, "bootstrap-token"), "utf8")).trim();
}

test("--list names every person with role, state and how they sign in, and changes nothing", async () => {
  const { stateDir, handles } = await seededStateDir();
  const before = readState(stateDir);
  const run = await runTool(stateDir, ["--list"]);
  expect(run.exitCode).toBe(0);
  expect(run.stdout).toContain("3 person(s) on this DeckTerm server");
  expect(run.stdout).toContain(
    `user_owner: owner, enabled, owner@example.test; signs in with company sign-in, object ID ${OID_OWNER}`,
  );
  expect(run.stdout).toContain(
    `user_member: member, disabled, member@example.test; signs in with company sign-in, object ID ${OID_MEMBER}`,
  );
  expect(await leaksSecret(run.output, stateDir, handles)).toBe(false);
  expect(readState(stateDir)).toEqual(before);
});

test("without --yes it prints what it would change and changes nothing", async () => {
  const { stateDir, handles } = await seededStateDir();
  const before = readState(stateDir);
  const run = await runTool(stateDir, ["--to", "user_member"]);
  expect(run.exitCode).toBe(0);
  expect(run.stdout).toContain("Dry run: nothing was changed. Run the same command with --yes to do it.");
  expect(run.stdout).toContain("The owner now: user_owner (owner@example.test), enabled.");
  expect(run.stdout).toContain(
    "user_member (member@example.test) would become the owner (was: member, disabled) and would be enabled.",
  );
  expect(run.stdout).toContain("user_owner (owner@example.test) would become an admin");
  expect(run.stdout).toContain("1 wildcard grant(s) would be removed");
  expect(run.stdout).toContain("Every sign-in ends: 2 sign-in session(s) and 1 sign-in(s) in progress now");
  expect(await leaksSecret(run.output, stateDir, handles)).toBe(false);
  expect(readState(stateDir)).toEqual(before);
});

test("--to with --yes: one enabled owner, the previous owner a reviewed admin, every sign-in ended, one audit row", async () => {
  const { stateDir, handles } = await seededStateDir();
  const before = readState(stateDir);
  const run = await runTool(stateDir, ["--to", "user_member", "--yes"]);
  expect(run.exitCode).toBe(0);
  expect(run.stdout).toContain("Done: user_member (member@example.test) is now the owner of this DeckTerm server.");
  expect(run.stdout).toContain("user_owner (owner@example.test) is now an admin");
  expect(run.stdout).toContain("Ended 2 sign-in session(s) and removed 1 sign-in(s) in progress.");
  expect(run.stdout).toContain("Start DeckTerm: systemctl --user start deckterm.service");
  expect(run.stdout).toContain("If the previous owner has left, disable them in Settings, Users.");
  expect(await leaksSecret(run.output, stateDir, handles)).toBe(false);

  const after = readState(stateDir);
  const byId = (id: string) => after.users.find((row) => row.id === id)!;
  const beforeById = (id: string) => before.users.find((row) => row.id === id)!;
  expect(after.users.filter((row) => row.role === "owner").map((row) => row.id)).toEqual(["user_member"]);
  expect(byId("user_member")).toMatchObject({ role: "owner", disabled: 0 });
  // The previous owner: an admin, still enabled, counted as reviewed.
  expect(byId("user_owner")).toMatchObject({ role: "admin", disabled: 0, email: "owner@example.test" });
  expect(byId("user_owner").multiuser_reviewed_at).not.toBeNull();
  // The bystander admin is untouched.
  expect(byId("user_admin")).toEqual(beforeById("user_admin"));
  // Identities are untouched; only the previous owner's wildcard grant went.
  expect(after.identities).toEqual(before.identities);
  expect(after.grants).toEqual([
    { user_id: "user_member", capability: "root.use", resource_type: "root", resource_id: "root_1" },
  ]);
  expect(after.sessions.every((row) => row.revoked_at !== null && row.revoke_reason === "command_line")).toBe(true);
  expect(after.transactions).toBe(0);
  expect(after.audits).toHaveLength(1);
  expect(after.audits[0]).toMatchObject({
    actor_user_id: null,
    resource_id: "user_member",
    decision: "allow",
    reason: "command_line",
  });
  expect(JSON.parse(after.audits[0].data_json)).toEqual({
    source: "scripts/owner-transfer.ts",
    previousOwnerId: "user_owner",
    newOwnerId: "user_member",
    newOwnerPreviousRole: "member",
    newOwnerWasDisabled: true,
    added: null,
    previousOwnerWildcardGrantsRemoved: 1,
    sessionsRevoked: 2,
    loginTransactionsDeleted: 1,
  });
  expect(await leaksSecret(after.audits[0].data_json, stateDir, handles)).toBe(false);
});

test("refuses while the state lock is held and changes nothing", async () => {
  const { stateDir } = await seededStateDir();
  const before = readState(stateDir);
  await holdStateOwnership(stateDir);
  for (const args of [["--list"], ["--to", "user_admin", "--yes"]]) {
    const run = await runTool(stateDir, args);
    expect(run.exitCode).toBe(1);
    expect(run.stderr).toContain("a DeckTerm server is running on this state folder. Stop the service first");
  }
  expect(readState(stateDir)).toEqual(before);
});

test("refuses an unknown id without echoing it, and usage errors, and changes nothing", async () => {
  const { stateDir } = await seededStateDir();
  const before = readState(stateDir);
  const unknown = await runTool(stateDir, ["--to", "user_secretvalue", "--yes"]);
  expect(unknown.exitCode).toBe(1);
  expect(unknown.stderr).toContain("no person on this server has that id");
  expect(unknown.output).not.toContain("secretvalue");
  for (const args of [[], ["--list", "--to", "user_admin"], ["--to"], ["--token=abc"], ["--to", "user_admin", "--email", "x@example.test"], ["--list", "--yes"]]) {
    const run = await runTool(stateDir, args);
    expect(run.exitCode).toBe(2);
    expect(run.output).not.toContain("abc");
  }
  expect(readState(stateDir)).toEqual(before);
});

test("the enabled owner is already the owner: nothing to do, exit 0, no audit row", async () => {
  const { stateDir } = await seededStateDir();
  const before = readState(stateDir);
  const run = await runTool(stateDir, ["--to", "user_owner", "--yes"]);
  expect(run.exitCode).toBe(0);
  expect(run.stdout).toContain("user_owner (owner@example.test) already is the owner of this DeckTerm server and is enabled. Nothing to do; nothing was changed.");
  expect(readState(stateDir)).toEqual(before);
});

test("a disabled owner given to --to is enabled again and stays the only owner", async () => {
  const { stateDir } = await seededStateDir();
  const db = new Database(join(stateDir, "deckterm.db"));
  db.query("UPDATE users SET disabled = 1 WHERE id = 'user_owner'").run();
  db.close();
  const run = await runTool(stateDir, ["--to", "user_owner", "--yes"]);
  expect(run.exitCode).toBe(0);
  expect(run.stdout).toContain("was disabled and is enabled again");
  const after = readState(stateDir);
  expect(after.users.filter((row) => row.role === "owner")).toMatchObject([{ id: "user_owner", disabled: 0 }]);
  expect(after.audits).toHaveLength(1);
  expect(JSON.parse(after.audits[0].data_json)).toMatchObject({ previousOwnerId: "user_owner", newOwnerId: "user_owner", newOwnerWasDisabled: true });
});

test("two owners in the database: refused, nothing changes", async () => {
  const { stateDir } = await seededStateDir();
  const db = new Database(join(stateDir, "deckterm.db"));
  db.query("UPDATE users SET role = 'owner' WHERE id = 'user_admin'").run();
  db.close();
  const before = readState(stateDir);
  const run = await runTool(stateDir, ["--to", "user_member", "--yes"]);
  expect(run.exitCode).toBe(1);
  expect(run.stderr).toContain("this server has 2 owners");
  expect(readState(stateDir)).toEqual(before);
});

test("no owner at all (migration 5 could not choose): --to makes one", async () => {
  const { stateDir } = await seededStateDir();
  const db = new Database(join(stateDir, "deckterm.db"));
  db.query("UPDATE users SET role = 'admin' WHERE id = 'user_owner'").run();
  db.close();
  const list = await runTool(stateDir, ["--list"]);
  expect(list.stdout).toContain("Nobody is the owner.");
  const run = await runTool(stateDir, ["--to", "user_admin", "--yes"]);
  expect(run.exitCode).toBe(0);
  expect(run.stdout).not.toContain("disable them in Settings, Users");
  const after = readState(stateDir);
  expect(after.users.filter((row) => row.role === "owner").map((row) => row.id)).toEqual(["user_admin"]);
  expect(JSON.parse(after.audits[0].data_json)).toMatchObject({ previousOwnerId: null, newOwnerId: "user_admin" });
});

test("refuses a state folder that does not exist, and does not create it", async () => {
  const parent = await tempDir();
  const stateDir = join(parent, "missing");
  const run = await runTool(stateDir, ["--list"]);
  expect(run.exitCode).toBe(1);
  expect(run.stderr).toContain("DECKTERM_STATE_DIR");
  await expect(stat(stateDir)).rejects.toMatchObject({ code: "ENOENT" });
});

test("--to-object-id adds the Entra person as Add a person would and makes them the owner", async () => {
  const { stateDir, handles } = await seededStateDir();
  const env = await oidcEnv();
  const dry = await runTool(stateDir, ["--to-object-id", OID_NEW.toUpperCase(), "--email", " new@example.test ", "--name", "New Owner"], env);
  expect(dry.exitCode).toBe(0);
  expect(dry.stdout).toContain(
    `a new person with company sign-in, object ID ${OID_NEW}, with the e-mail and the name given on the command line, would be added`,
  );
  const before = readState(stateDir);
  expect(before.audits).toHaveLength(0);

  const run = await runTool(stateDir, ["--to-object-id", OID_NEW.toUpperCase(), "--email", " new@example.test ", "--name", "New Owner", "--yes"], env);
  expect(run.exitCode).toBe(0);
  expect(await leaksSecret(run.output, stateDir, handles)).toBe(false);
  const after = readState(stateDir);
  const identity = after.identities.find((row) => row.provider_subject === `oid:${OID_NEW}`)!;
  expect(identity).toMatchObject({ provider: "oidc", issuer: ISSUER, email: "new@example.test" });
  const owner = after.users.find((row) => row.id === identity.user_id)!;
  expect(owner).toMatchObject({ role: "owner", disabled: 0, email: "new@example.test", display_name: "New Owner" });
  expect(String(owner.id)).toMatch(/^user_[0-9a-f]{12}$/);
  expect(after.users.filter((row) => row.role === "owner")).toHaveLength(1);
  expect(after.users.find((row) => row.id === "user_owner")).toMatchObject({ role: "admin" });
  expect(after.sessions.every((row) => row.revoked_at !== null)).toBe(true);
  expect(after.audits).toHaveLength(1);
  expect(JSON.parse(after.audits[0].data_json)).toMatchObject({
    previousOwnerId: "user_owner",
    newOwnerId: owner.id,
    newOwnerPreviousRole: null,
    added: { provider: "oidc", issuer: ISSUER, subject: `oid:${OID_NEW}` },
  });

  // The same record the store function behind POST /api/users makes for an
  // admin, apart from the role this command sets and the ids and times.
  const other = await initializeFoundationState({ stateDir: join(await tempDir(), "s"), allowedFileRoots: [], env: {} });
  const { user } = createInvitedUser(
    other.db,
    { provider: "oidc", issuer: ISSUER, subject: `oid:${OID_NEW}`, email: "new@example.test", displayName: "New Owner", role: "admin" },
    { DECKTERM_OIDC_REQUIRED: "1", DECKTERM_OIDC_ISSUER: ISSUER },
  );
  const reference = other.db
    .query("SELECT email, display_name, disabled, multiuser_reviewed_at IS NOT NULL AS reviewed FROM users WHERE id = ?")
    .get(user.id);
  const referenceIdentity = other.db
    .query("SELECT provider, issuer, provider_subject, email FROM auth_identities WHERE user_id = ?")
    .get(user.id);
  other.db.close();
  const mine = new Database(join(stateDir, "deckterm.db"), { readonly: true });
  expect(
    mine.query("SELECT email, display_name, disabled, multiuser_reviewed_at IS NOT NULL AS reviewed FROM users WHERE id = ?").get(String(owner.id)),
  ).toEqual(reference);
  expect(
    mine.query("SELECT provider, issuer, provider_subject, email FROM auth_identities WHERE user_id = ?").get(String(owner.id)),
  ).toEqual(referenceIdentity);
  mine.close();
});

test("--to-object-id refusals: malformed GUID, no sign-in settings, an object ID that exists, no isolation or trusted team", async () => {
  const { stateDir } = await seededStateDir();
  const env = await oidcEnv();
  const before = readState(stateDir);

  const malformed = await runTool(stateDir, ["--to-object-id", "not-a-guid-secret", "--yes"], env);
  expect(malformed.exitCode).toBe(1);
  expect(malformed.stderr).toContain("that is not an Entra object ID");
  expect(malformed.output).not.toContain("not-a-guid-secret");

  const noSettings = await runTool(stateDir, ["--to-object-id", OID_NEW, "--yes"]);
  expect(noSettings.exitCode).toBe(1);
  expect(noSettings.stderr).toContain("company sign-in is not switched on");

  const brokenSettings = await runTool(stateDir, ["--to-object-id", OID_NEW, "--yes"], { ...env, DECKTERM_OIDC_ISSUER: "https://login.microsoftonline.com/common/v2.0" });
  expect(brokenSettings.exitCode).toBe(1);
  expect(brokenSettings.stderr).toContain("DECKTERM_OIDC_ISSUER");

  const exists = await runTool(stateDir, ["--to-object-id", OID_ADMIN, "--yes"], env);
  expect(exists.exitCode).toBe(1);
  expect(exists.stderr).toContain("that object ID already belongs to user_admin (admin@example.test). Run this command with --to user_admin instead.");

  const ownerAlready = await runTool(stateDir, ["--to-object-id", OID_OWNER, "--yes"], env);
  expect(ownerAlready.exitCode).toBe(0);
  expect(ownerAlready.stdout).toContain("already is the owner");

  const noTeam = await runTool(stateDir, ["--to-object-id", OID_NEW, "--yes"], { ...env, DECKTERM_OS_ISOLATION: "0" });
  expect(noTeam.exitCode).toBe(1);
  expect(noTeam.stderr).toContain("team_requires_isolation");
  const trusted = await runTool(stateDir, ["--to-object-id", OID_NEW], { ...env, DECKTERM_OS_ISOLATION: "0", DECKTERM_TRUSTED_TEAM: "1" });
  expect(trusted.exitCode).toBe(0);

  expect(readState(stateDir)).toEqual(before);
});

test("a server nobody owns yet: --to-object-id makes the owner and removes the unused setup token", async () => {
  const parent = await tempDir();
  const stateDir = join(parent, "s");
  const state = await initializeFoundationState({ stateDir, allowedFileRoots: [], env: {} });
  state.db.close();
  const token = await readToken(stateDir);
  const run = await runTool(stateDir, ["--to-object-id", OID_NEW, "--yes"], await oidcEnv());
  expect(run.exitCode).toBe(0);
  expect(run.stdout).toContain("Removed the setup token file");
  expect(run.output.includes(token)).toBe(false);
  expect(run.stdout).not.toContain("disable them in Settings, Users");
  await expect(stat(join(stateDir, "bootstrap-token"))).rejects.toMatchObject({ code: "ENOENT" });
  const after = readState(stateDir);
  expect(after.users).toHaveLength(1);
  expect(after.users[0]).toMatchObject({ role: "owner", disabled: 0 });
});

test("with company sign-in on, a person without a company identity gets a warning", async () => {
  const { stateDir } = await seededStateDir();
  const db = new Database(join(stateDir, "deckterm.db"));
  const iso = new Date().toISOString();
  db.query("INSERT INTO users (id, email, display_name, role, disabled, created_at, updated_at) VALUES ('user_cf', NULL, NULL, 'member', 0, ?, ?)").run(iso, iso);
  db.close();
  const run = await runTool(stateDir, ["--to", "user_cf"], await oidcEnv());
  expect(run.exitCode).toBe(0);
  expect(run.stdout).toContain("has no company sign-in identity");
});

// ── Round 2 (rulings on the independent review) ──────────────────────────────

test("round 2: the same object ID under another issuer is added anyway, and said in the dry run, the real run and the audit row", async () => {
  const { stateDir } = await seededStateDir();
  const OLD_ISSUER = "https://login.microsoftonline.com/99999999-0000-4000-8000-000000000999/v2.0";
  const db = new Database(join(stateDir, "deckterm.db"));
  const iso = new Date().toISOString();
  db.query("INSERT INTO users (id, email, display_name, role, disabled, created_at, updated_at) VALUES ('user_rehearsal', 'old@example.test', NULL, 'member', 0, ?, ?)").run(iso, iso);
  db.query("INSERT INTO auth_identities (id, provider, issuer, provider_subject, user_id, email, created_at, updated_at) VALUES ('ident_rehearsal', 'oidc', ?, ?, 'user_rehearsal', NULL, ?, ?)").run(OLD_ISSUER, `oid:${OID_NEW}`, iso, iso);
  db.close();
  const env = await oidcEnv();
  const note = `Note: this object ID is also recorded for user_rehearsal (old@example.test) under another issuer (${OLD_ISSUER}). That identity does not sign in with the current settings, so a new person is added. Once the new owner works, look at the old record in Settings, Users and disable it if it is no longer needed.`;
  const dry = await runTool(stateDir, ["--to-object-id", OID_NEW], env);
  expect(dry.exitCode).toBe(0);
  expect(dry.stdout).toContain(note);
  const run = await runTool(stateDir, ["--to-object-id", OID_NEW, "--yes"], env);
  expect(run.exitCode).toBe(0);
  expect(run.stdout).toContain(note);
  const after = readState(stateDir);
  expect(after.identities.filter((row) => row.provider_subject === `oid:${OID_NEW}`)).toHaveLength(2);
  expect(JSON.parse(after.audits[0].data_json).sameObjectIdUnderOtherIssuer).toEqual(["user_rehearsal"]);
});

test("round 2: --email and --name are checked and never repeated, in the dry run or the real run", async () => {
  const { stateDir } = await seededStateDir();
  const env = await oidcEnv();
  const before = readState(stateDir);
  for (const [flag, value] of [
    ["--email", "no-at-sign-secretvalue"],
    ["--email", "two@at@example.test"],
    ["--email", "with space@example.test"],
    ["--email", `${"a".repeat(250)}@example.test`],
    ["--email", "bell\u0007@example.test"],
    ["--name", "secretvalue\u001b[2J"],
    ["--name", "x".repeat(201)],
  ]) {
    const run = await runTool(stateDir, ["--to-object-id", OID_NEW, flag, value, "--yes"], env);
    expect(run.exitCode).toBe(1);
    expect(run.stderr).toContain(`the value given with ${flag} is not`);
    expect(run.output.includes(value)).toBe(false);
    expect(run.output).not.toContain("secretvalue");
  }
  expect(readState(stateDir)).toEqual(before);

  const secretName = "Name-secretvalue-123";
  const dry = await runTool(stateDir, ["--to-object-id", OID_NEW, "--name", secretName], env);
  expect(dry.exitCode).toBe(0);
  expect(dry.stdout).toContain("with the name given on the command line");
  // The dry run reminds that the value will be stored and shown (re-check of the review).
  expect(dry.stdout).toContain("is stored as typed and shown to administrators (Settings, Users, and --list): check it before --yes.");
  expect(dry.output).not.toContain(secretName);
  const real = await runTool(stateDir, ["--to-object-id", OID_NEW, "--email", "only@example.test", "--name", secretName, "--yes"], env);
  expect(real.exitCode).toBe(0);
  expect(real.stdout).toContain("with the e-mail and the name given on the command line");
  expect(real.output).not.toContain(secretName);
  expect(real.output).not.toContain("only@example.test");
  // --list afterwards shows what is stored.
  const list = await runTool(stateDir, ["--list"]);
  expect(list.stdout).toContain("only@example.test");
});

test("round 2: a setup token path that cannot be removed is reported, not claimed as removed", async () => {
  const { stateDir } = await seededStateDir();
  const { mkdir } = await import("node:fs/promises");
  await rm(join(stateDir, "bootstrap-token"), { force: true });
  await mkdir(join(stateDir, "bootstrap-token"));
  const run = await runTool(stateDir, ["--to", "user_admin", "--yes"]);
  expect(run.exitCode).toBe(0);
  expect(run.stdout).not.toContain("Removed the setup token file");
  expect(run.stdout).toContain(
    "The setup token file could not be removed (EISDIR). Remove it by hand: with an owner it can never be used, but it should not stay.",
  );
  expect(readState(stateDir).users.filter((row) => row.role === "owner").map((row) => row.id)).toEqual(["user_admin"]);
});

test("round 2: the sign-in check uses the current issuer; with invalid settings --to still works and says it could not check", async () => {
  const { stateDir } = await seededStateDir();
  const OLD_ISSUER = "https://login.microsoftonline.com/99999999-0000-4000-8000-000000000999/v2.0";
  const db = new Database(join(stateDir, "deckterm.db"));
  db.query("UPDATE auth_identities SET issuer = ? WHERE user_id = 'user_admin'").run(OLD_ISSUER);
  db.close();
  const env = await oidcEnv();
  const warned = await runTool(stateDir, ["--to", "user_admin"], env);
  expect(warned.exitCode).toBe(0);
  expect(warned.stdout).toContain(
    `Warning: company sign-in is on, but user_admin (admin@example.test) has no company sign-in identity for the issuer in the current settings (${ISSUER}), so they cannot sign in as the owner.`,
  );
  // Someone with an identity under the current issuer gets no warning.
  const fine = await runTool(stateDir, ["--to", "user_member"], env);
  expect(fine.stdout).not.toContain("Warning:");

  const broken = { ...env, DECKTERM_OIDC_ISSUER: "https://login.microsoftonline.com/common/v2.0" };
  const sentence = "Could not check whether the new owner can sign in: the company sign-in settings this command was given are not valid (DECKTERM_OIDC_ISSUER).";
  const dry = await runTool(stateDir, ["--to", "user_admin"], broken);
  expect(dry.exitCode).toBe(0);
  expect(dry.stdout).toContain(sentence);
  expect(dry.output).not.toContain("/common/");
  const real = await runTool(stateDir, ["--to", "user_admin", "--yes"], broken);
  expect(real.exitCode).toBe(0);
  expect(real.stdout).toContain(sentence);
  expect(readState(stateDir).users.filter((row) => row.role === "owner").map((row) => row.id)).toEqual(["user_admin"]);
});

test("round 2: stored text is made printable: no forged lines, no direction marks, long values cut", async () => {
  const { stateDir } = await seededStateDir();
  const db = new Database(join(stateDir, "deckterm.db"));
  const iso = new Date().toISOString();
  db.query("INSERT INTO users (id, email, display_name, role, disabled, created_at, updated_at) VALUES ('user_evil', NULL, ?, 'member', 0, ?, ?)").run(
    "Eve\n  user_fake: owner, enabled, fake@example.test\u2028x‮y\u0085z\u007f\u061cw",
    iso,
    iso,
  );
  db.query("INSERT INTO users (id, email, display_name, role, disabled, created_at, updated_at) VALUES ('user_long', ?, NULL, 'member', 0, ?, ?)").run(
    `${"l".repeat(300)}@example.test`,
    iso,
    iso,
  );
  db.close();
  const run = await runTool(stateDir, ["--list"]);
  expect(run.exitCode).toBe(0);
  const lines = run.stdout.trimEnd().split("\n");
  expect(lines).toHaveLength(1 + 5);
  expect(lines.some((line) => line.startsWith("  user_fake"))).toBe(false);
  expect(run.stdout).toContain("Eve?  user_fake: owner, enabled, fake@example.test?x?y?z??w");
  expect(/[\u2028‮\u0085\u007f\u061c]/.test(run.stdout)).toBe(false);
  expect(run.stdout).toContain(`  user_long: member, enabled, ${"l".repeat(200)}…; signs in with`);

  const dry = await runTool(stateDir, ["--to", "user_evil"]);
  expect(dry.exitCode).toBe(0);
  expect(dry.stdout.split("\n").some((line) => line.startsWith("  user_fake"))).toBe(false);
});
