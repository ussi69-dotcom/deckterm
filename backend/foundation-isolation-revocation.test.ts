import { ApiRequest as Request } from "./test-support/api-request";
import { afterAll, beforeAll, expect, mock, spyOn, test } from "bun:test";
import { chmodSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir, userInfo } from "node:os";
import { join } from "node:path";
import {
  bootstrapFirstAdmin,
  createInvitedUser,
  createOsMapping,
  grantScopedCapability,
  initializeFoundationState,
  recordOsMappingRoot,
  recordTerminalSession,
  setUserDisabled,
  suspendOsMapping,
} from "./services/foundation-state";

/**
 * Isolation plan slice I5 (design 5.7, invariant V9): taking a person's
 * access away (disable, mapping suspend, account drift) ends every active
 * brokered session of that person recorded in the database and stops their
 * tmux server scope through the broker, also when no terminal of theirs is
 * held in memory (after a restart, or a detached session). With isolation off
 * nothing changes: no broker call, and the recorded rows stay as they were.
 *
 * Foundation-bearing and loads the server, so this file runs as its own
 * chained `bun test` call in test:unit. The broker client is mocked for the
 * whole file (the mock is process-wide): no test reaches the real broker.
 *
 * The drift path needs a verified person (only a Cloudflare Access identity
 * may select a Unix account), so requests carry a JWT signed by a key this
 * file makes, and the key set is served by a stubbed fetch.
 */

const realBrokerClient = await import("./services/broker-client");
const KILL_TIMED_OUT = realBrokerClient.BROKER_KILL_TIMED_OUT;
const killCalls: unknown[] = [];
let killOutcome: (target: unknown) => Promise<number> = async () => 0;
// Review fix B2: runs inside a broker call, before it answers (null: nothing).
let onKill: ((target: unknown) => Promise<void>) | null = null;
let allowSpawn = false;
const spawnCalls: unknown[] = [];
// Hardening H1-4: runs inside a brokerSpawn, after the call is recorded.
let onSpawn: (() => void) | null = null;
let execAnswer = () => ({ code: 1, stdout: "", stderr: "mocked" });
const refuse = (name: string) => () => {
  throw new Error(`${name} must not run in this test`);
};
mock.module("./services/broker-client", () => ({
  ...realBrokerClient,
  brokerKill: async (target: unknown) => {
    killCalls.push(target);
    if (onKill) await onKill(target);
    return killOutcome(target);
  },
  brokerExec: async () => execAnswer(),
  // Second round: a test that creates a raw brokered terminal sets
  // allowSpawn; every other test still refuses a spawn.
  brokerSpawn: (opts: unknown) => {
    if (!allowSpawn) return refuse("brokerSpawn")();
    spawnCalls.push(opts);
    if (onSpawn) onSpawn();
    return { pid: 4242, exited: new Promise(() => {}), kill() {} } as any;
  },
  brokerCheck: refuse("brokerCheck"),
  brokerCheckDetailed: refuse("brokerCheckDetailed"),
  brokerVerifyServer: refuse("brokerVerifyServer"),
  // Hardening H1 round 3: the account of a deleted mapping is idle here.
  brokerUidIdle: async () => ({ idle: true, processes: 0, refusal: null }),
}));

// Stand-in accounts for the mapping route (slice I5 follow-up: no re-map in
// place). Names starting with "dk-map-" resolve to an eligible account from
// this table; every other name goes to the real probe (the drift case uses the
// real account this test runs as).
const realEligibility = await import("./services/os-mapping-eligibility");
// Held before the mock: the mock replaces the module's exports in place.
const realGatherFacts = realEligibility.gatherOsAccountFacts;
const realResolvePolicy = realEligibility.resolveEligibilityPolicy;
const standInAccounts = new Map<string, { uid: number; gid: number }>();
mock.module("./services/os-mapping-eligibility", () => ({
  ...realEligibility,
  gatherOsAccountFacts: (...args: Parameters<typeof realGatherFacts>) => {
    const [username] = args;
    const account = standInAccounts.get(username);
    if (!account) return realGatherFacts(...args);
    const policy = realResolvePolicy(process.env);
    return {
      exists: true,
      username,
      uid: account.uid,
      gid: account.gid,
      loginShell: "/bin/bash",
      home: "/nonexistent-dk-map-home",
      groupGids: [account.gid, policy.requiredGroupGid],
      canWriteProtectedPath: false,
    };
  },
}));

const TEAM = "test-team";
const AUD = "our-app";
const ME = {
  name: userInfo().username,
  uid: process.getuid?.() ?? -1,
  gid: process.getgid?.() ?? -1,
};

const ENV_KEYS = [
  "DECKTERM_STATE_DIR",
  "ALLOWED_FILE_ROOTS",
  "DECKTERM_RUNTIME_ENV",
  "DECKTERM_PUBLISH_MODE",
  "DECKTERM_LEGACY_NO_BOOTSTRAP",
  "DECKTERM_OS_ISOLATION",
  "CF_ACCESS_REQUIRED",
  "CF_ACCESS_TEAM_NAME",
  "CF_ACCESS_AUD",
  "TMUX_BACKEND",
] as const;
const previousEnv: Record<string, string | undefined> = {};
for (const key of ENV_KEYS) previousEnv[key] = process.env[key];
const originalFetch = globalThis.fetch;
const dirs: string[] = [];

let app: { fetch: (req: Request) => Response | Promise<Response> };
let db: import("bun:sqlite").Database;
let signJwt: (sub: string) => Promise<string>;
let ownerSub = "owner-sub";

beforeAll(async () => {
  const pair = await crypto.subtle.generateKey(
    {
      name: "RSASSA-PKCS1-v1_5",
      modulusLength: 2048,
      publicExponent: new Uint8Array([1, 0, 1]),
      hash: "SHA-256",
    },
    true,
    ["sign", "verify"],
  );
  const jwk = {
    ...(await crypto.subtle.exportKey("jwk", pair.publicKey)),
    kid: "key-1",
    use: "sig",
  };
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    if (
      String(input) === `https://${TEAM}.cloudflareaccess.com/cdn-cgi/access/certs`
    ) {
      return Response.json({ keys: [jwk] });
    }
    return originalFetch(input as RequestInfo, init);
  }) as typeof fetch;
  const encode = (value: unknown) =>
    Buffer.from(JSON.stringify(value)).toString("base64url");
  signJwt = async (sub: string) => {
    const now = Math.floor(Date.now() / 1000);
    const content = `${encode({ alg: "RS256", kid: "key-1" })}.${encode({
      sub,
      email: `${sub}@example.test`,
      iss: `https://${TEAM}.cloudflareaccess.com`,
      aud: [AUD],
      iat: now,
      exp: now + 3600,
    })}`;
    const signature = await crypto.subtle.sign(
      "RSASSA-PKCS1-v1_5",
      pair.privateKey,
      Buffer.from(content),
    );
    return `${content}.${Buffer.from(signature).toString("base64url")}`;
  };

  const parent = mkdtempSync(join(tmpdir(), "dk-revoke-"));
  dirs.push(parent);
  const stateDir = join(parent, "s");
  const home = process.env.HOME || "/tmp";
  process.env.DECKTERM_STATE_DIR = stateDir;
  process.env.ALLOWED_FILE_ROOTS = home;
  process.env.DECKTERM_RUNTIME_ENV = "development";
  process.env.CF_ACCESS_REQUIRED = "1";
  process.env.CF_ACCESS_TEAM_NAME = TEAM;
  process.env.CF_ACCESS_AUD = AUD;
  process.env.TMUX_BACKEND = "0";
  delete process.env.DECKTERM_PUBLISH_MODE;
  delete process.env.DECKTERM_LEGACY_NO_BOOTSTRAP;
  delete process.env.DECKTERM_OS_ISOLATION;

  const seed = await initializeFoundationState({
    stateDir,
    allowedFileRoots: [home],
    env: {},
  });
  const token = readFileSync(join(stateDir, "bootstrap-token"), "utf8").trim();
  const bootstrapped = await bootstrapFirstAdmin({
    state: seed,
    stateDir,
    actorUserId: ownerSub,
    actorEmail: `${ownerSub}@example.test`,
    token,
    authIdentity: { provider: "cloudflare_access", providerSubject: ownerSub },
    env: {},
  });
  if (!bootstrapped.ok) throw new Error(`bootstrap failed: ${bootstrapped.error}`);
  // The owner signs in with a JWT of this team: give it that identity too.
  const ts = new Date().toISOString();
  seed.db
    .query(
      `INSERT INTO auth_identities (id, provider, issuer, provider_subject, user_id, email, created_at, updated_at)
       VALUES ('ident_owner_team', 'cloudflare_access', ?, ?, ?, ?, ?, ?)`,
    )
    .run(TEAM, ownerSub, bootstrapped.user.id, `${ownerSub}@example.test`, ts, ts);
  seed.db.close();

  const { createWebApp } = await import("./server");
  app = createWebApp();
  const state = await initializeFoundationState({
    stateDir,
    allowedFileRoots: [home],
    env: {},
  });
  db = state.db;
});

afterAll(() => {
  globalThis.fetch = originalFetch;
  for (const key of ENV_KEYS) {
    if (previousEnv[key] === undefined) delete process.env[key];
    else process.env[key] = previousEnv[key];
  }
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function member(subject: string): string {
  return createInvitedUser(db, {
    provider: "cloudflare_access",
    issuer: TEAM,
    subject,
    role: "member",
  }).user.id;
}

/** An active brokered row with no terminal in memory: what a session looks
 *  like after a restart, before anyone attaches to it. */
function recordedRow(id: string, userId: string, osUid: number): void {
  recordTerminalSession(db, {
    id,
    actorUserId: userId,
    cwd: process.env.HOME || "/tmp",
    status: "active",
    execKind: "brokered",
    osUid,
  });
}

function status(id: string): string | null {
  const row = db
    .query("SELECT status FROM terminal_sessions WHERE id = ?")
    .get(id) as { status: string } | null;
  return row?.status ?? null;
}

function revokedReasons(id: string): string[] {
  return (
    db
      .query(
        "SELECT reason FROM audit_events WHERE action = 'terminal.revoked' AND resource_id = ?",
      )
      .all(id) as Array<{ reason: string }>
  ).map((row) => row.reason);
}

function scopeStopRows(userId: string) {
  return db
    .query(
      "SELECT decision, reason, data_json FROM audit_events WHERE action = 'tmux_server.stop' AND resource_id = ?",
    )
    .all(userId) as Array<{ decision: string; reason: string; data_json: string }>;
}

async function as(sub: string, path: string, init: RequestInit = {}) {
  const headers = new Headers(init.headers);
  headers.set("cf-access-jwt-assertion", await signJwt(sub));
  if (init.body) headers.set("content-type", "application/json");
  return app.fetch(new Request(`http://deckterm.test${path}`, { ...init, headers }));
}

async function disable(userId: string): Promise<Response> {
  return as(ownerSub, `/api/users/${userId}`, {
    method: "PATCH",
    body: JSON.stringify({ disabled: true }),
  });
}

test("disable under isolation ends a recorded brokered session with nothing in memory and stops the scope", async () => {
  process.env.DECKTERM_OS_ISOLATION = "1";
  killCalls.length = 0;
  killOutcome = async () => 0;
  const alice = member("alice-sub");
  createOsMapping(db, {
    userId: alice,
    osUsername: "dk-alice-x",
    osUid: 61001,
    osGid: 61001,
    createdBy: "test",
  });
  recordedRow("term_alice_1", alice, 61001);
  recordedRow("term_alice_2", alice, 61001);
  const bob = member("bob-sub");
  recordedRow("term_bob_1", bob, 61002);

  const res = await disable(alice);
  expect(res.status).toBe(200);

  expect(status("term_alice_1")).toBe("ended");
  expect(status("term_alice_2")).toBe("ended");
  expect(revokedReasons("term_alice_1")).toEqual(["user_disabled"]);
  expect(revokedReasons("term_alice_2")).toEqual(["user_disabled"]);
  // Another person's session is not touched.
  expect(status("term_bob_1")).toBe("active");
  // The scope of the mapping's recorded uid is stopped, once.
  // Review fix B4: this file runs the raw backend (TMUX_BACKEND=0), where each
  // recorded session has a broker unit of its own; it is stopped first.
  expect(killCalls).toEqual([
    { session: "term_alice_1" },
    { session: "term_alice_2" },
    { tmuxServerUid: 61001 },
  ]);
  const stops = scopeStopRows(alice);
  expect(stops.map((row) => [row.decision, row.reason])).toEqual([
    ["allow", "user_disabled"],
  ]);
});

test("disabling a person who is already disabled runs the stop again: a session kept because the first stop was not proven ends once one is", async () => {
  process.env.DECKTERM_OS_ISOLATION = "1";
  const errors = spyOn(console, "error").mockImplementation(() => {});
  const stops = [{ session: "term_abby_1" }, { tmuxServerUid: 61003 }];
  try {
    const abby = member("abby-sub");
    createOsMapping(db, {
      userId: abby,
      osUsername: "dk-abby-x",
      osUid: 61003,
      osGid: 61003,
      createdBy: "test",
    });
    recordedRow("term_abby_1", abby, 61003);

    killCalls.length = 0;
    killOutcome = async () => 71;
    expect((await disable(abby)).status).toBe(200);
    expect(killCalls).toEqual(stops);
    expect(status("term_abby_1")).toBe("active");
    expect(revokedReasons("term_abby_1")).toEqual([]);

    // The person is disabled already, so this request changes nothing but the
    // sessions.
    killCalls.length = 0;
    killOutcome = async () => 0;
    const again = await disable(abby);
    expect([again.status, (await again.json()).user.disabled]).toEqual([200, true]);
    expect(killCalls).toEqual(stops);
    expect(status("term_abby_1")).toBe("ended");
    expect(revokedReasons("term_abby_1")).toEqual(["user_disabled"]);
  } finally {
    errors.mockRestore();
    killOutcome = async () => 0;
  }
});

test("account drift under isolation ends the recorded sessions and stops the scope of the recorded uid", async () => {
  process.env.DECKTERM_OS_ISOLATION = "1";
  killCalls.length = 0;
  killOutcome = async () => 0;
  const carol = member("carol-sub");
  // The mapping records a uid the account does not have (a deleted and
  // re-used account): the next use finds the drift and suspends the mapping.
  const recordedUid = ME.uid + 40000;
  createOsMapping(db, {
    userId: carol,
    osUsername: ME.name,
    osUid: recordedUid,
    osGid: ME.gid,
    createdBy: "test",
  });
  recordedRow("term_carol_1", carol, recordedUid);

  const res = await as(
    "carol-sub",
    `/api/browse?path=${encodeURIComponent(process.env.HOME || "/tmp")}`,
  );
  expect(res.status).toBe(403);
  expect((await res.json()).reason).toBe("os_mapping_drift");

  const mapping = db
    .query("SELECT status, os_uid FROM user_os_mappings WHERE user_id = ?")
    .get(carol) as { status: string; os_uid: number };
  expect(mapping.status).toBe("suspended");
  expect(status("term_carol_1")).toBe("ended");
  expect(revokedReasons("term_carol_1")).toEqual(["os_mapping:os_mapping_drift"]);
  expect(killCalls).toEqual([
    { session: "term_carol_1" },
    { tmuxServerUid: recordedUid },
  ]);
});

// --- An account that could not be checked -------------------------------------

/** The system's account lookups as the stand-in programs answer them: the
 *  account and its groups are there ("works"), one of the three lookups ends
 *  with an error, or the account is not there. */
type Lookups =
  | "works"
  | "passwd fails"
  | "groups fail"
  | "required group fails"
  | "account gone"
  | "account gone, group fails"
  | "account changed, groups fail";

const LOOKUP_UID = 61300;
const LOOKUP_GROUP = 61399;
const pathBefore = process.env.PATH;
let lookupDir = "";

/** Puts stand-in `getent` and `id` first on PATH; null takes them away. */
function setLookups(mode: Lookups | null, home = "/nonexistent-dk-un-home"): void {
  if (mode === null) {
    process.env.PATH = pathBefore;
    return;
  }
  if (!lookupDir) {
    lookupDir = mkdtempSync(join(tmpdir(), "dk-lookup-"));
    dirs.push(lookupDir);
  }
  const passwd =
    mode === "passwd fails"
      ? "exit 3"
      : mode.startsWith("account gone")
        ? "exit 2"
        : `echo "$2:x:${mode.startsWith("account changed") ? LOOKUP_UID + 1 : LOOKUP_UID}:${LOOKUP_UID}::${home}:/bin/bash"`;
  const group = mode.endsWith("group fails") ? "exit 1" : `echo "$2:x:${LOOKUP_GROUP}:"`;
  const programs = {
    getent: `case "$1:$2" in passwd:*) ${passwd};; group:deckterm-users) ${group};; *) exit 2;; esac`,
    id: mode.endsWith("groups fail") ? "exit 1" : `echo "${LOOKUP_UID} ${LOOKUP_GROUP}"`,
  };
  for (const [name, script] of Object.entries(programs)) {
    writeFileSync(join(lookupDir, name), `#!/bin/sh\n${script}\n`);
    chmodSync(join(lookupDir, name), 0o755);
  }
  process.env.PATH = `${lookupDir}:${pathBefore}`;
}

const FAILING: Lookups[] = ["passwd fails", "groups fail", "required group fails"];

function linkToLookupAccount(userId: string, osUsername: string): void {
  createOsMapping(db, {
    userId,
    osUsername,
    osUid: LOOKUP_UID,
    osGid: LOOKUP_UID,
    createdBy: "test",
  });
}

function wholeMapping(userId: string) {
  return db.query("SELECT * FROM user_os_mappings WHERE user_id = ?").get(userId);
}

function uncheckedAudits(action: string) {
  return db
    .query(
      "SELECT decision, data_json FROM audit_events WHERE action = ? AND reason = 'os_account_unchecked'",
    )
    .all(action) as Array<{ decision: string; data_json: string }>;
}

function browseHome(sub: string): Promise<Response> {
  return as(sub, `/api/browse?path=${encodeURIComponent(process.env.HOME || "/tmp")}`);
}

test("an account that could not be checked: the request is refused with 503, the link stays active and no session is ended", async () => {
  process.env.DECKTERM_OS_ISOLATION = "1";
  killCalls.length = 0;
  killOutcome = async () => 0;
  const uma = member("uma-sub");
  linkToLookupAccount(uma, "dk-un-uma");
  recordedRow("term_uma_1", uma, LOOKUP_UID);
  const before = wholeMapping(uma);
  try {
    for (const [i, mode] of FAILING.entries()) {
      setLookups(mode);
      const res = await browseHome("uma-sub");
      expect([mode, res.status]).toEqual([mode, 503]);
      const body = await res.json();
      expect([mode, body.reason]).toEqual([mode, "os_account_unchecked"]);
      expect(body.message).toMatch(/^The server could not check your Unix account .+ [Tt]ry again.*\.$/);
      expect([mode, wholeMapping(uma)]).toEqual([mode, before]);
      expect([mode, status("term_uma_1")]).toEqual([mode, "active"]);
      expect(revokedReasons("term_uma_1")).toEqual([]);
      expect([mode, killCalls]).toEqual([mode, []]);
      // One audit row for each refused request.
      const audits = uncheckedAudits("surface.access");
      expect([mode, audits.length, audits.at(-1)?.decision]).toEqual([mode, i + 1, "deny"]);
    }
    // The lookup answers again: the same person passes the account check (the
    // refusal left is about the folder, which was never given to her).
    setLookups("works");
    const res = await browseHome("uma-sub");
    expect(res.status).toBe(403);
    expect((await res.json()).reason).toBe("missing_capability");
    expect(wholeMapping(uma)).toEqual(before);
  } finally {
    setLookups(null);
    db.query("DELETE FROM user_os_mappings WHERE user_id = ?").run(uma);
  }
});

test("an account that could not be checked: a new terminal is refused, the running one is kept, and the next create works again", async () => {
  process.env.DECKTERM_OS_ISOLATION = "1";
  const yara = member("yara-sub");
  const home = db
    .query("SELECT id FROM project_roots WHERE path = ?")
    .get(realpathSync(process.env.HOME || "/tmp")) as { id: string };
  for (const capability of ["terminal.create", "root.use"] as const) {
    grantScopedCapability(db, {
      userId: yara,
      capability,
      resourceType: "root",
      resourceId: home.id,
    });
  }
  linkToLookupAccount(yara, "dk-un-yara");
  const before = wholeMapping(yara);
  allowSpawn = true;
  execAnswer = () => ({ code: 0, stdout: "", stderr: "" });
  killOutcome = async () => 0;
  const create = () =>
    as("yara-sub", "/api/terminals", {
      method: "POST",
      body: JSON.stringify({ cwd: process.env.HOME || "/tmp", cols: 80, rows: 24 }),
    });
  try {
    setLookups("works");
    const first = await create();
    expect(first.status).toBe(200);
    const running = (await first.json()).id as string;
    killCalls.length = 0;
    spawnCalls.length = 0;

    setLookups("passwd fails");
    const refused = await create();
    expect(refused.status).toBe(503);
    expect((await refused.json()).reason).toBe("os_account_unchecked");
    expect(spawnCalls).toEqual([]);
    expect(killCalls).toEqual([]);
    expect(status(running)).toBe("active");
    expect(wholeMapping(yara)).toEqual(before);
    expect(uncheckedAudits("terminal.create").map((r) => r.decision)).toEqual(["deny"]);

    // The lookup fails only while the shell is being started: this create is
    // refused and its own unit is stopped and its row ended, nothing else.
    setLookups("works");
    onSpawn = () => setLookups("groups fail");
    const lastRow = (
      db.query("SELECT MAX(rowid) AS id FROM audit_events").get() as { id: number }
    ).id;
    const late = await create();
    onSpawn = null;
    expect(late.status).toBe(503);
    expect((await late.json()).reason).toBe("os_account_unchecked");
    const lateId = (spawnCalls.at(-1) as { session: string }).session;
    expect(killCalls).toEqual([{ session: lateId }]);
    expect(status(lateId)).toBe("ended");
    // Two deny rows: the re-check's own, and the taken-down terminal's, which
    // names the re-check's reason.
    const denied = db
      .query(
        "SELECT resource_id, reason, data_json FROM audit_events WHERE rowid > ? AND action = 'terminal.create' AND decision = 'deny' ORDER BY rowid",
      )
      .all(lastRow) as Array<{ resource_id: string | null; reason: string; data_json: string }>;
    const denials = denied.map((r) => ({
      terminal: r.resource_id,
      reason: r.reason,
      data: JSON.parse(r.data_json),
    }));
    expect(denials).toHaveLength(2);
    expect(denials[0]).toMatchObject({
      terminal: null,
      reason: "os_account_unchecked",
      data: { failedLookup: "id -G: exit status 1" },
    });
    expect(denials[1]).toMatchObject({
      terminal: lateId,
      reason: "os_mapping_postcheck",
      data: { os_uid: LOOKUP_UID, recheck: "os_account_unchecked" },
    });
    expect(status(running)).toBe("active");
    expect(wholeMapping(yara)).toEqual(before);

    setLookups("works");
    const again = await create();
    expect(again.status).toBe(200);
    expect(status((await again.json()).id)).toBe("active");
  } finally {
    onSpawn = null;
    setLookups("works");
    await as(ownerSub, `/api/os-mappings/${yara}/suspend`, {
      method: "POST",
      body: JSON.stringify({ reason: "test" }),
    });
    setLookups(null);
    allowSpawn = false;
    execAnswer = () => ({ code: 1, stdout: "", stderr: "mocked" });
    db.query("DELETE FROM user_os_mappings WHERE user_id = ?").run(yara);
  }
});

test("an account the lookup says is not there or changed still suspends the link and ends the sessions, also when a group lookup fails", async () => {
  process.env.DECKTERM_OS_ISOLATION = "1";
  killOutcome = async () => 0;
  try {
    for (const [i, mode] of ([
      "account gone",
      "account gone, group fails",
      "account changed, groups fail",
    ] as const).entries()) {
      killCalls.length = 0;
      const vera = member(`vera${i}-sub`);
      linkToLookupAccount(vera, `dk-un-vera${i}`);
      recordedRow(`term_vera_${i}`, vera, LOOKUP_UID);
      setLookups(mode);
      const res = await browseHome(`vera${i}-sub`);
      expect([mode, res.status]).toEqual([mode, 403]);
      expect([mode, (await res.json()).reason]).toEqual([mode, "os_mapping_drift"]);
      expect(wholeMapping(vera)).toMatchObject({
        status: "suspended",
        suspend_reason: "os_mapping_drift",
      });
      expect(status(`term_vera_${i}`)).toBe("ended");
      expect(killCalls).toEqual([
        { session: `term_vera_${i}` },
        { tmuxServerUid: LOOKUP_UID },
      ]);
      db.query("DELETE FROM user_os_mappings WHERE user_id = ?").run(vera);
    }
  } finally {
    setLookups(null);
  }
});

test("an account that could not be checked is neither linked nor reactivated, and the list of links says so", async () => {
  process.env.DECKTERM_OS_ISOLATION = "1";
  killOutcome = async () => 0;
  const wes = member("wes-sub");
  const xena = member("xena-sub");
  const denials = (action: string, userId: string) =>
    (
      db
        .query(
          "SELECT reason FROM audit_events WHERE action = ? AND decision = 'deny' AND resource_id = ?",
        )
        .all(action, userId) as Array<{ reason: string }>
    ).map((row) => row.reason);
  try {
    linkToLookupAccount(xena, "dk-un-xena");
    suspendOsMapping(db, { userId: xena, reason: "test" });
    const before = wholeMapping(xena);
    for (const [i, mode] of FAILING.entries()) {
      setLookups(mode);
      const linked = await as(ownerSub, "/api/os-mappings", {
        method: "POST",
        body: JSON.stringify({ userId: wes, osUsername: "dk-un-wes" }),
      });
      expect([mode, linked.status]).toEqual([mode, 503]);
      const refusal = await linked.json();
      expect(refusal.reason).toBe("account_unchecked");
      expect(refusal.message).toMatch(/^The server could not check .+\.$/);
      expect(wholeMapping(wes)).toBeNull();
      expect(denials("os_mapping.create", wes)).toEqual(Array(i + 1).fill("account_unchecked"));

      const reactivated = await as(ownerSub, `/api/os-mappings/${xena}/reactivate`, {
        method: "POST",
      });
      expect([mode, reactivated.status]).toEqual([mode, 503]);
      const second = await reactivated.json();
      expect(second.reason).toBe("account_unchecked");
      expect(second.message).toMatch(/^The server could not check .+\.$/);
      expect(wholeMapping(xena)).toEqual(before);
      expect(denials("os_mapping.reactivate", xena)).toEqual(
        Array(i + 1).fill("account_unchecked"),
      );

      const list = await as(ownerSub, "/api/os-mappings");
      expect(list.status).toBe(200);
      const row = ((await list.json()).mappings as Array<{ userId: string; probe: unknown }>).find(
        (m) => m.userId === xena,
      );
      expect([mode, row?.probe]).toEqual([
        mode,
        {
          exists: null,
          uid: null,
          gid: null,
          drift: false,
          eligible: null,
          reason: "account_unchecked",
        },
      ]);
    }
    setLookups("works");
    const reactivated = await as(ownerSub, `/api/os-mappings/${xena}/reactivate`, {
      method: "POST",
    });
    expect(reactivated.status).toBe(200);
  } finally {
    setLookups(null);
    db.query("DELETE FROM user_os_mappings WHERE user_id = ?").run(xena);
  }
});

test("mapping suspend under isolation ends recorded sessions and stops the scope once", async () => {
  process.env.DECKTERM_OS_ISOLATION = "1";
  killCalls.length = 0;
  killOutcome = async () => 0;
  const dave = member("dave-sub");
  createOsMapping(db, {
    userId: dave,
    osUsername: "dk-dave-x",
    osUid: 61004,
    osGid: 61004,
    createdBy: "test",
  });
  recordedRow("term_dave_1", dave, 61004);

  const res = await as(ownerSub, `/api/os-mappings/${dave}/suspend`, {
    method: "POST",
    body: JSON.stringify({ reason: "test" }),
  });
  expect(res.status).toBe(200);
  expect(status("term_dave_1")).toBe("ended");
  expect(revokedReasons("term_dave_1")).toEqual(["os_mapping_suspended:test"]);
  expect(killCalls).toEqual([
    { session: "term_dave_1" },
    { tmuxServerUid: 61004 },
  ]);
});

test("a scope the broker cannot stop is never silent: rows stay active for a retry, an audit row and a log line say so", async () => {
  process.env.DECKTERM_OS_ISOLATION = "1";
  killCalls.length = 0;
  const erin = member("erin-sub");
  createOsMapping(db, {
    userId: erin,
    osUsername: "dk-erin-x",
    osUid: 61005,
    osGid: 61005,
    createdBy: "test",
  });
  recordedRow("term_erin_1", erin, 61005);
  const errors = spyOn(console, "error").mockImplementation(() => {});
  try {
    // A non-zero exit (sudo refused, broker refused) and a thrown error both
    // count as a failed stop.
    killOutcome = async () => 1;
    const res = await disable(erin);
    expect(res.status).toBe(200);
    // Hardening H1-3: after a failed stop the row stays as it was (a retry finds it).
    expect(status("term_erin_1")).toBe("active");
    expect(killCalls).toEqual([
      { session: "term_erin_1" },
      { tmuxServerUid: 61005 },
    ]);
    const stops = scopeStopRows(erin);
    expect(stops.map((row) => [row.decision, row.reason])).toEqual([
      ["deny", "scope_stop_failed"],
    ]);
    expect(JSON.parse(stops[0].data_json)).toMatchObject({
      osUid: 61005,
      revocationReason: "user_disabled",
    });
    const lines = errors.mock.calls.map((call) => call.join(" "));
    expect(lines.filter((line) => line.includes(erin))).toHaveLength(1);

    const frank = member("frank-sub");
    createOsMapping(db, {
      userId: frank,
      osUsername: "dk-frank-x",
      osUid: 61006,
      osGid: 61006,
      createdBy: "test",
    });
    recordedRow("term_frank_1", frank, 61006);
    killOutcome = async () => {
      throw new Error("spawn failed");
    };
    expect((await disable(frank)).status).toBe(200);
    expect(status("term_frank_1")).toBe("active");
    expect(scopeStopRows(frank).map((row) => row.reason)).toEqual([
      "scope_stop_failed",
    ]);
  } finally {
    errors.mockRestore();
    killOutcome = async () => 0;
  }
});

test("isolation off: disable makes no broker call and leaves recorded rows as they were", async () => {
  delete process.env.DECKTERM_OS_ISOLATION;
  killCalls.length = 0;
  killOutcome = async () => 0;
  const gina = member("gina-sub");
  createOsMapping(db, {
    userId: gina,
    osUsername: "dk-gina-x",
    osUid: 61007,
    osGid: 61007,
    createdBy: "test",
  });
  recordedRow("term_gina_1", gina, 61007);

  const res = await disable(gina);
  expect(res.status).toBe(200);
  expect(killCalls).toEqual([]);
  expect(status("term_gina_1")).toBe("active");
  expect(revokedReasons("term_gina_1")).toEqual([]);
  expect(scopeStopRows(gina)).toEqual([]);
});

test("a scope stop that times out is recorded as a failure with reason timeout", async () => {
  process.env.DECKTERM_OS_ISOLATION = "1";
  killCalls.length = 0;
  const kim = member("kim-sub");
  createOsMapping(db, {
    userId: kim,
    osUsername: "dk-kim-x",
    osUid: 61008,
    osGid: 61008,
    createdBy: "test",
  });
  recordedRow("term_kim_1", kim, 61008);
  const errors = spyOn(console, "error").mockImplementation(() => {});
  try {
    killOutcome = async () => KILL_TIMED_OUT;
    expect((await disable(kim)).status).toBe(200);
    // Hardening H1-3: after a failed stop the row stays as it was (a retry finds it).
    expect(status("term_kim_1")).toBe("active");
    const stops = scopeStopRows(kim);
    expect(stops.map((row) => row.reason)).toEqual(["scope_stop_failed"]);
    expect(JSON.parse(stops[0].data_json).error).toBe("timeout");
    expect(
      errors.mock.calls.map((call) => call.join(" ")).filter((l) => l.includes(kim)),
    ).toHaveLength(1);
  } finally {
    errors.mockRestore();
    killOutcome = async () => 0;
  }
});

// --- No re-map in place (slice I5 follow-up, operator decision) -------------

function mappingRow(userId: string) {
  return db
    .query(
      "SELECT os_username, os_uid, os_gid, status, updated_at FROM user_os_mappings WHERE user_id = ?",
    )
    .get(userId) as {
    os_username: string;
    os_uid: number;
    os_gid: number;
    status: string;
    updated_at: string;
  } | null;
}

function mapRequest(userId: string, osUsername: string): Promise<Response> {
  return as(ownerSub, "/api/os-mappings", {
    method: "POST",
    body: JSON.stringify({ userId, osUsername }),
  });
}

function createDenials(userId: string): string[] {
  return (
    db
      .query(
        "SELECT reason FROM audit_events WHERE action = 'os_mapping.create' AND decision = 'deny' AND resource_id = ?",
      )
      .all(userId) as Array<{ reason: string }>
  ).map((row) => row.reason);
}

test("mapping a person who already has a mapping to another account is refused and changes nothing", async () => {
  process.env.DECKTERM_OS_ISOLATION = "1";
  standInAccounts.set("dk-map-one", { uid: 62001, gid: 62001 });
  standInAccounts.set("dk-map-two", { uid: 62002, gid: 62002 });
  const hana = member("hana-sub");
  expect((await mapRequest(hana, "dk-map-one")).status).toBe(200);
  recordedRow("term_hana_1", hana, 62001);
  const before = mappingRow(hana);
  killCalls.length = 0;

  const other = await mapRequest(hana, "dk-map-two");
  expect(other.status).toBe(409);
  const body = await other.json();
  expect(body.reason).toBe("mapping_exists");
  expect(String(body.message).toLowerCase()).toContain("delete the existing mapping");
  expect(mappingRow(hana)).toEqual(before);
  expect(status("term_hana_1")).toBe("active");
  expect(killCalls).toEqual([]);
  expect(createDenials(hana)).toEqual(["mapping_exists"]);

  // The same name whose account now has another uid (deleted and made again)
  // is another account too.
  standInAccounts.set("dk-map-one", { uid: 62011, gid: 62001 });
  const recreated = await mapRequest(hana, "dk-map-one");
  expect(recreated.status).toBe(409);
  expect((await recreated.json()).reason).toBe("mapping_exists");
  expect(mappingRow(hana)).toEqual(before);
  standInAccounts.set("dk-map-one", { uid: 62001, gid: 62001 });

  // The same refusal with isolation off: the route is the same in both modes.
  delete process.env.DECKTERM_OS_ISOLATION;
  expect((await mapRequest(hana, "dk-map-two")).status).toBe(409);
  expect(mappingRow(hana)).toEqual(before);
});

test("saving the same account again stays accepted and keeps the same account", async () => {
  process.env.DECKTERM_OS_ISOLATION = "1";
  standInAccounts.set("dk-map-three", { uid: 62003, gid: 62003 });
  const ivan = member("ivan-sub");
  expect((await mapRequest(ivan, "dk-map-three")).status).toBe(200);
  const again = await mapRequest(ivan, "dk-map-three");
  expect(again.status).toBe(200);
  const row = mappingRow(ivan);
  expect([row?.os_username, row?.os_uid, row?.os_gid, row?.status]).toEqual([
    "dk-map-three",
    62003,
    62003,
    "active",
  ]);
  expect(createDenials(ivan)).toEqual([]);
});

test("after the mapping is deleted, the new account is accepted", async () => {
  process.env.DECKTERM_OS_ISOLATION = "1";
  standInAccounts.set("dk-map-four", { uid: 62004, gid: 62004 });
  standInAccounts.set("dk-map-five", { uid: 62005, gid: 62005 });
  const jana = member("jana-sub");
  expect((await mapRequest(jana, "dk-map-four")).status).toBe(200);
  expect((await mapRequest(jana, "dk-map-five")).status).toBe(409);

  killCalls.length = 0;
  const removed = await as(ownerSub, `/api/os-mappings/${jana}`, {
    method: "DELETE",
  });
  expect(removed.status).toBe(200);
  // The delete route is the audited path that stops the old account's scope.
  expect(killCalls).toEqual([{ tmuxServerUid: 62004 }]);

  expect((await mapRequest(jana, "dk-map-five")).status).toBe(200);
  const row = mappingRow(jana);
  expect([row?.os_username, row?.os_uid]).toEqual(["dk-map-five", 62005]);
});

// --- Review fixes B2 to B5 -----------------------------------------------------

function mappingStatus(userId: string): string | null {
  const row = db
    .query("SELECT status FROM user_os_mappings WHERE user_id = ?")
    .get(userId) as { status: string } | null;
  return row?.status ?? null;
}

function deleteMapping(userId: string): Promise<Response> {
  return as(ownerSub, `/api/os-mappings/${userId}`, { method: "DELETE" });
}

/** The one folder this server has registered. */
function homeRoot(): { id: string; path: string } {
  return db
    .query("SELECT id, path FROM project_roots WHERE path = ?")
    .get(realpathSync(process.env.HOME || "/tmp")) as { id: string; path: string };
}

function grantHome(userId: string, rootId: string): void {
  grantScopedCapability(db, {
    userId,
    capability: "root.use",
    resourceType: "root",
    resourceId: rootId,
  });
}

function hasHomeGrant(userId: string, rootId: string): boolean {
  return (
    db
      .query(
        "SELECT 1 FROM scoped_grants WHERE user_id = ? AND capability = 'root.use' AND resource_id = ?",
      )
      .get(userId, rootId) !== null
  );
}

function auditRows(action: string, resourceId: string) {
  return db
    .query(
      "SELECT decision, reason, data_json FROM audit_events WHERE action = ? AND resource_id = ? ORDER BY created_at, rowid",
    )
    .all(action, resourceId) as Array<{ decision: string; reason: string; data_json: string }>;
}

test("B2: delete blocks the mapping before its first broker call; a re-check during the delete fails and a row written meanwhile is ended", async () => {
  process.env.DECKTERM_OS_ISOLATION = "1";
  killCalls.length = 0;
  killOutcome = async () => 0;
  const lena = member("lena-sub");
  // An eligible stand-in account, so a re-check on an active mapping passes.
  standInAccounts.set("dk-map-lena", { uid: 61140, gid: 61140 });
  createOsMapping(db, {
    userId: lena,
    osUsername: "dk-map-lena",
    osUid: 61140,
    osGid: 61140,
    createdBy: "test",
  });
  const seen: Array<{ status: string | null; recheck?: { status: number; reason: string } }> = [];
  onKill = async () => {
    const entry: (typeof seen)[number] = { status: mappingStatus(lena) };
    if (seen.length === 0) {
      // A terminal create that is in flight runs this same resolver as its
      // post-registration re-check: it must fail now.
      const res = await as(
        "lena-sub",
        `/api/browse?path=${encodeURIComponent(process.env.HOME || "/tmp")}`,
      );
      entry.recheck = { status: res.status, reason: (await res.json()).reason };
      // ...and a create that already recorded its row before the block.
      recordedRow("term_lena_late", lena, 61140);
    }
    seen.push(entry);
  };
  try {
    const res = await deleteMapping(lena);
    expect(res.status).toBe(200);
  } finally {
    onKill = null;
  }
  expect(seen[0]).toEqual({
    status: "suspended",
    recheck: { status: 403, reason: "os_mapping_suspended" },
  });
  expect(status("term_lena_late")).toBe("ended");
  expect(mappingStatus(lena)).toBeNull();
  // First pass stops the scope; the second look finds the late row, stops its
  // unit and the scope again.
  expect(killCalls).toEqual([
    { tmuxServerUid: 61140 },
    { session: "term_lena_late" },
    { tmuxServerUid: 61140 },
  ]);
});

test("removing a link needs only the account's passwd entry: a failed group lookup still revokes a home that has no record", async () => {
  process.env.DECKTERM_OS_ISOLATION = "1";
  killOutcome = async () => 0;
  const zoe = member("zoe-sub");
  const home = homeRoot();
  linkToLookupAccount(zoe, "dk-un-zoe");
  // Given as the account's home while isolation was off: no record of it.
  grantHome(zoe, home.id);
  try {
    setLookups("groups fail", home.path);
    expect((await deleteMapping(zoe)).status).toBe(200);
  } finally {
    setLookups(null);
  }
  expect(mappingStatus(zoe)).toBeNull();
  expect(hasHomeGrant(zoe, home.id)).toBe(false);
});

test("removing a link goes on when the account's home cannot be looked up: recorded homes are revoked and one log line says so", async () => {
  process.env.DECKTERM_OS_ISOLATION = "1";
  killOutcome = async () => 0;
  const abe = member("abe-sub");
  const home = homeRoot();
  linkToLookupAccount(abe, "dk-un-abe");
  grantHome(abe, home.id);
  recordOsMappingRoot(db, { userId: abe, rootId: home.id });
  const errors = spyOn(console, "error").mockImplementation(() => {});
  try {
    setLookups("passwd fails", home.path);
    expect((await deleteMapping(abe)).status).toBe(200);
    const lines = errors.mock.calls.map((c) => c.map(String).join(" ")).filter((l) => l.includes(abe));
    expect(lines).toHaveLength(1);
    expect(lines[0]).toContain("the home folder of the Unix account could not be looked up");
    expect(lines[0]).toContain("getent passwd: exit status 3");
  } finally {
    errors.mockRestore();
    setLookups(null);
  }
  expect(mappingStatus(abe)).toBeNull();
  expect(hasHomeGrant(abe, home.id)).toBe(false);
});

test("B3: a delete whose scope stop fails or times out keeps the mapping blocked and refuses; a later delete retries", async () => {
  process.env.DECKTERM_OS_ISOLATION = "1";
  const errors = spyOn(console, "error").mockImplementation(() => {});
  try {
    for (const [i, code] of [1, KILL_TIMED_OUT].entries()) {
      const sub = `mona${i}-sub`;
      const mona = member(sub);
      createOsMapping(db, {
        userId: mona,
        osUsername: `dk-mona${i}-x`,
        osUid: 61100 + i,
        osGid: 61100 + i,
        createdBy: "test",
      });
      killCalls.length = 0;
      killOutcome = async () => code;
      const refused = await deleteMapping(mona);
      expect(refused.status).toBe(409);
      const body = await refused.json();
      expect(body.reason).toBe("scope_stop_failed");
      expect(String(body.message).toLowerCase()).toContain("could not be stopped");
      expect(mappingStatus(mona)).toBe("suspended");
      expect(
        auditRows("os_mapping.delete", mona)
          .filter((r) => r.decision === "deny")
          .map((r) => r.reason),
      ).toEqual(["scope_stop_failed"]);
      expect(scopeStopRows(mona).map((r) => r.reason)).toEqual(["scope_stop_failed"]);
      expect(JSON.parse(scopeStopRows(mona)[0].data_json).error).toBe(
        code === KILL_TIMED_OUT ? "timeout" : "exit 1",
      );

      killOutcome = async () => 0;
      expect((await deleteMapping(mona)).status).toBe(200);
      expect(mappingStatus(mona)).toBeNull();
    }
  } finally {
    errors.mockRestore();
    killOutcome = async () => 0;
  }
});

test("B3 pins: on a failed stop, suspend and disable keep the person blocked", async () => {
  process.env.DECKTERM_OS_ISOLATION = "1";
  const errors = spyOn(console, "error").mockImplementation(() => {});
  try {
    killOutcome = async () => 1;
    const nora = member("nora-sub");
    createOsMapping(db, {
      userId: nora,
      osUsername: "dk-nora-x",
      osUid: 61110,
      osGid: 61110,
      createdBy: "test",
    });
    const suspended = await as(ownerSub, `/api/os-mappings/${nora}/suspend`, {
      method: "POST",
      body: JSON.stringify({ reason: "test" }),
    });
    expect(suspended.status).toBe(200);
    expect(mappingStatus(nora)).toBe("suspended");
    expect(scopeStopRows(nora).map((r) => r.reason)).toEqual(["scope_stop_failed"]);

    const olga = member("olga-sub");
    createOsMapping(db, {
      userId: olga,
      osUsername: "dk-olga-x",
      osUid: 61111,
      osGid: 61111,
      createdBy: "test",
    });
    expect((await disable(olga)).status).toBe(200);
    const user = db.query("SELECT disabled FROM users WHERE id = ?").get(olga) as {
      disabled: number;
    };
    expect(user.disabled).toBe(1);
    expect(scopeStopRows(olga).map((r) => r.reason)).toEqual(["scope_stop_failed"]);
  } finally {
    errors.mockRestore();
    killOutcome = async () => 0;
  }
});

test("B4: a raw-mode session unit that cannot be stopped is recorded as a failure like the scope's", async () => {
  process.env.DECKTERM_OS_ISOLATION = "1";
  killCalls.length = 0;
  killOutcome = async (target) =>
    (target as { session?: string }).session === "term_pia_1" ? 71 : 0;
  const pia = member("pia-sub");
  createOsMapping(db, {
    userId: pia,
    osUsername: "dk-pia-x",
    osUid: 61120,
    osGid: 61120,
    createdBy: "test",
  });
  recordedRow("term_pia_1", pia, 61120);
  const errors = spyOn(console, "error").mockImplementation(() => {});
  try {
    expect((await disable(pia)).status).toBe(200);
    // Hardening H1-3: its unit stop failed, so the row stays active for a retry.
    expect(status("term_pia_1")).toBe("active");
    expect(killCalls).toEqual([{ session: "term_pia_1" }, { tmuxServerUid: 61120 }]);
    const stops = scopeStopRows(pia);
    expect(stops.map((r) => [r.decision, r.reason])).toEqual([
      ["deny", "scope_stop_failed"],
    ]);
    expect(JSON.parse(stops[0].data_json).unitFailures).toEqual([
      { session: "term_pia_1", error: "exit 71" },
    ]);
    expect(
      errors.mock.calls.map((c) => c.join(" ")).filter((l) => l.includes(pia)),
    ).toHaveLength(1);
  } finally {
    errors.mockRestore();
    killOutcome = async () => 0;
  }
});

test("B5: a row that cannot be marked ended is not counted, and the outcome is a failure, never allow", async () => {
  process.env.DECKTERM_OS_ISOLATION = "1";
  killCalls.length = 0;
  killOutcome = async () => 0;
  const rita = member("rita-sub");
  createOsMapping(db, {
    userId: rita,
    osUsername: "dk-rita-x",
    osUid: 61130,
    osGid: 61130,
    createdBy: "test",
  });
  recordedRow("term_rita_ok", rita, 61130);
  recordedRow("term_rita_stuck", rita, 61130);
  db.exec(`CREATE TRIGGER dk_refuse_end BEFORE UPDATE ON terminal_sessions
    WHEN NEW.id = 'term_rita_stuck' AND NEW.status = 'ended'
    BEGIN SELECT RAISE(ABORT, 'test: end refused'); END;`);
  const errors = spyOn(console, "error").mockImplementation(() => {});
  try {
    expect((await disable(rita)).status).toBe(200);
    expect(status("term_rita_ok")).toBe("ended");
    expect(status("term_rita_stuck")).toBe("active");
    // The scope is still stopped.
    expect(killCalls).toContainEqual({ tmuxServerUid: 61130 });
    const stops = scopeStopRows(rita);
    expect(stops.map((r) => [r.decision, r.reason])).toEqual([
      ["deny", "session_record_failed"],
    ]);
    expect(JSON.parse(stops[0].data_json)).toMatchObject({
      osUid: 61130,
      endedSessions: 1,
      recordFailures: 1,
    });
    expect(
      errors.mock.calls.map((c) => c.join(" ")).filter((l) => l.includes(rita)),
    ).toHaveLength(1);
  } finally {
    db.exec("DROP TRIGGER dk_refuse_end");
    errors.mockRestore();
  }
});

// --- Review fixes, second round -----------------------------------------------

test("second round: a raw brokered terminal held in memory has its unit stopped on revocation, and a refused stop is recorded", async () => {
  process.env.DECKTERM_OS_ISOLATION = "1";
  const ownerId = (
    db
      .query("SELECT user_id FROM auth_identities WHERE id = 'ident_owner_team'")
      .get() as { user_id: string }
  ).user_id;
  standInAccounts.set("dk-map-owner", { uid: 61150, gid: 61150 });
  createOsMapping(db, {
    userId: ownerId,
    osUsername: "dk-map-owner",
    osUid: 61150,
    osGid: 61150,
    createdBy: "test",
  });
  allowSpawn = true;
  execAnswer = () => ({ code: 0, stdout: "", stderr: "" });
  const errors = spyOn(console, "error").mockImplementation(() => {});
  try {
    const created = await as(ownerSub, "/api/terminals", {
      method: "POST",
      body: JSON.stringify({ cwd: process.env.HOME || "/tmp", cols: 80, rows: 24 }),
    });
    expect(created.status).toBe(200);
    const id = (await created.json()).id as string;
    // A raw brokered terminal: one broker unit named by the terminal id.
    expect(spawnCalls.map((call) => (call as { session: string }).session)).toContain(id);
    expect(
      db.query("SELECT status, exec_kind FROM terminal_sessions WHERE id = ?").get(id),
    ).toEqual({ status: "active", exec_kind: "brokered" });

    killCalls.length = 0;
    killOutcome = async (target) =>
      (target as { session?: string }).session === id ? 71 : 0;
    const suspended = await as(ownerSub, `/api/os-mappings/${ownerId}/suspend`, {
      method: "POST",
      body: JSON.stringify({ reason: "test" }),
    });
    expect(suspended.status).toBe(200);
    // Hardening H1-3: its unit stop was refused, so the row stays active for a retry.
    expect(status(id)).toBe("active");
    // The unit of the terminal that was in memory is stopped through the
    // broker, before the scope.
    expect(killCalls).toEqual([{ session: id }, { tmuxServerUid: 61150 }]);
    const stops = scopeStopRows(ownerId);
    expect(stops.map((r) => [r.decision, r.reason])).toEqual([
      ["deny", "scope_stop_failed"],
    ]);
    expect(JSON.parse(stops[0].data_json).unitFailures).toEqual([
      { session: id, error: "exit 71" },
    ]);
    expect(
      errors.mock.calls.map((c) => c.join(" ")).filter((l) => l.includes(ownerId)),
    ).toHaveLength(1);
  } finally {
    errors.mockRestore();
    allowSpawn = false;
    execAnswer = () => ({ code: 1, stdout: "", stderr: "mocked" });
    killOutcome = async () => 0;
    db.query("DELETE FROM user_os_mappings WHERE user_id = ?").run(ownerId);
  }
});

// --- Review fixes, third round: an account held by another person's mapping --

function heldDenials(userId: string) {
  return db
    .query(
      "SELECT data_json FROM audit_events WHERE action = 'os_mapping.create' AND decision = 'deny' AND reason = 'account_held' AND resource_id = ?",
    )
    .all(userId) as Array<{ data_json: string }>;
}

function mappingOf(userId: string) {
  return db
    .query(
      "SELECT os_username, os_uid, status, suspend_reason, updated_at FROM user_os_mappings WHERE user_id = ?",
    )
    .get(userId);
}

test("third round: an account held by another person's suspended mapping is refused; the holder can still save it again", async () => {
  process.env.DECKTERM_OS_ISOLATION = "1";
  killOutcome = async () => 0;
  standInAccounts.set("dk-map-held", { uid: 62100, gid: 62100 });
  const pete = member("pete-sub");
  const quinn = member("quinn-sub");
  expect((await mapRequest(pete, "dk-map-held")).status).toBe(200);
  const suspended = await as(ownerSub, `/api/os-mappings/${pete}/suspend`, {
    method: "POST",
    body: JSON.stringify({ reason: "test" }),
  });
  expect(suspended.status).toBe(200);
  const peteBefore = mappingOf(pete);

  for (const isolation of ["1", undefined]) {
    if (isolation) process.env.DECKTERM_OS_ISOLATION = isolation;
    else delete process.env.DECKTERM_OS_ISOLATION;
    const res = await mapRequest(quinn, "dk-map-held");
    expect(res.status).toBe(409);
    const body = await res.json();
    expect(body.reason).toBe("account_held");
    expect(String(body.message).toLowerCase()).toContain("delete that mapping first");
    expect(mappingOf(quinn)).toBeNull();
    expect(mappingOf(pete)).toEqual(peteBefore);
  }
  const denials = heldDenials(quinn);
  expect(denials).toHaveLength(2);
  expect(JSON.parse(denials[0].data_json)).toMatchObject({
    userId: quinn,
    holderUserId: pete,
    osUid: 62100,
    holderStatus: "suspended",
  });

  // The holder saving the same account again works as today (it becomes
  // active again after the full eligibility check).
  process.env.DECKTERM_OS_ISOLATION = "1";
  const again = await mapRequest(pete, "dk-map-held");
  expect(again.status).toBe(200);
  expect((mappingOf(pete) as { status: string }).status).toBe("active");
});

test("third round: an account held by a mapping left blocked after a failed delete is refused until the delete succeeds", async () => {
  process.env.DECKTERM_OS_ISOLATION = "1";
  standInAccounts.set("dk-map-held2", { uid: 62101, gid: 62101 });
  const rosa = member("rosa-sub");
  const sam = member("sam-sub");
  expect((await mapRequest(rosa, "dk-map-held2")).status).toBe(200);
  const errors = spyOn(console, "error").mockImplementation(() => {});
  try {
    killOutcome = async () => 1;
    expect((await deleteMapping(rosa)).status).toBe(409);
    expect(mappingOf(rosa)).toMatchObject({
      status: "suspended",
      suspend_reason: "os_mapping_deleting",
    });
    const refused = await mapRequest(sam, "dk-map-held2");
    expect(refused.status).toBe(409);
    expect((await refused.json()).reason).toBe("account_held");
    expect(mappingOf(sam)).toBeNull();
    expect(JSON.parse(heldDenials(sam)[0].data_json)).toMatchObject({
      holderUserId: rosa,
      osUid: 62101,
    });

    // Once the stop is proven and the mapping is deleted, the account is free.
    killOutcome = async () => 0;
    expect((await deleteMapping(rosa)).status).toBe(200);
    expect((await mapRequest(sam, "dk-map-held2")).status).toBe(200);
    expect(mappingOf(sam)).toMatchObject({ os_username: "dk-map-held2", os_uid: 62101, status: "active" });
  } finally {
    errors.mockRestore();
    killOutcome = async () => 0;
  }
});

// --- Hardening H1-4: a refused create stops what the broker started ----------

test("H1-4: a raw brokered create refused after registration stops its broker unit (mapping suspended or person disabled meanwhile)", async () => {
  process.env.DECKTERM_OS_ISOLATION = "1";
  const ownerId = (
    db
      .query("SELECT user_id FROM auth_identities WHERE id = 'ident_owner_team'")
      .get() as { user_id: string }
  ).user_id;
  standInAccounts.set("dk-map-h1", { uid: 61160, gid: 61160 });
  allowSpawn = true;
  execAnswer = () => ({ code: 0, stdout: "", stderr: "" });
  killOutcome = async () => 0;
  const errors = spyOn(console, "error").mockImplementation(() => {});
  const cases: Array<[string, () => void, string]> = [
    [
      "mapping suspended",
      () => suspendOsMapping(db, { userId: ownerId, reason: "test" }),
      "os_mapping_postcheck",
    ],
    [
      "person disabled",
      () => setUserDisabled(db, { userId: ownerId, disabled: true }),
      "user_disabled_postcheck",
    ],
  ];
  try {
    for (const [label, sideEffect, reason] of cases) {
      createOsMapping(db, {
        userId: ownerId,
        osUsername: "dk-map-h1",
        osUid: 61160,
        osGid: 61160,
        createdBy: "test",
      });
      killCalls.length = 0;
      spawnCalls.length = 0;
      // The revocation lands while the broker starts the shell.
      onSpawn = sideEffect;
      const res = await as(ownerSub, "/api/terminals", {
        method: "POST",
        body: JSON.stringify({ cwd: process.env.HOME || "/tmp", cols: 80, rows: 24 }),
      });
      onSpawn = null;
      setUserDisabled(db, { userId: ownerId, disabled: false });
      expect([label, res.status]).toEqual([label, 403]);
      expect([label, (await res.json()).reason]).toEqual([label, reason]);
      const id = (spawnCalls.at(-1) as { session: string }).session;
      expect([label, killCalls.filter((t) => (t as { session?: string }).session === id)]).toEqual([
        label,
        [{ session: id }],
      ]);
      db.query("DELETE FROM user_os_mappings WHERE user_id = ?").run(ownerId);
    }
  } finally {
    onSpawn = null;
    setUserDisabled(db, { userId: ownerId, disabled: false });
    errors.mockRestore();
    allowSpawn = false;
    execAnswer = () => ({ code: 1, stdout: "", stderr: "mocked" });
    killOutcome = async () => 0;
    db.query("DELETE FROM user_os_mappings WHERE user_id = ?").run(ownerId);
  }
});

// --- Hardening H1-3, round 2: a delete repeats the stop itself ---------------

test("round 2: a raw unit whose stop fails on the first delete is stopped by the second; the row stays active until then", async () => {
  process.env.DECKTERM_OS_ISOLATION = "1";
  const errors = spyOn(console, "error").mockImplementation(() => {});
  const tess = member("tess-sub");
  createOsMapping(db, {
    userId: tess,
    osUsername: "dk-tess-x",
    osUid: 61170,
    osGid: 61170,
    createdBy: "test",
  });
  recordedRow("term_tess_1", tess, 61170);
  let unitStops = false;
  try {
    killCalls.length = 0;
    killOutcome = async (target) =>
      (target as { session?: string }).session === "term_tess_1" && !unitStops ? 71 : 0;
    const first = await deleteMapping(tess);
    expect(first.status).toBe(409);
    expect((await first.json()).reason).toBe("scope_stop_failed");
    expect(status("term_tess_1")).toBe("active");
    expect(mappingStatus(tess)).toBe("suspended");
    expect(killCalls).toContainEqual({ session: "term_tess_1" });
    expect(
      auditRows("os_mapping.delete", tess)
        .filter((r) => r.decision === "deny")
        .map((r) => r.reason),
    ).toEqual(["scope_stop_failed"]);

    unitStops = true;
    killCalls.length = 0;
    const second = await deleteMapping(tess);
    expect(second.status).toBe(200);
    expect(killCalls).toEqual([{ session: "term_tess_1" }, { tmuxServerUid: 61170 }]);
    expect(status("term_tess_1")).toBe("ended");
    expect(revokedReasons("term_tess_1")).toEqual(["os_mapping_deleted"]);
    expect(mappingStatus(tess)).toBeNull();
  } finally {
    errors.mockRestore();
    killOutcome = async () => 0;
  }
});

test("round 2 pin: with isolation off a delete still refuses up front while a brokered row is active", async () => {
  delete process.env.DECKTERM_OS_ISOLATION;
  killCalls.length = 0;
  const uli = member("uli-sub");
  createOsMapping(db, {
    userId: uli,
    osUsername: "dk-uli-x",
    osUid: 61180,
    osGid: 61180,
    createdBy: "test",
  });
  recordedRow("term_uli_1", uli, 61180);
  const res = await deleteMapping(uli);
  expect(res.status).toBe(409);
  expect((await res.json()).reason).toBe("live_brokered_sessions");
  expect(killCalls).toEqual([]);
  expect(status("term_uli_1")).toBe("active");
  expect(mappingStatus(uli)).toBe("active");
});

// Adding a colleague in Cloudflare Access mode (docs/plans/
// 2026-12-22-access-add-colleague-design.md): this file already signs requests
// as different people, so it also pins that GET /api/foundation/status tells a
// verified person without an account so (auth.notInvited), and nobody else.
test("status says notInvited only to a Cloudflare Access person without an account", async () => {
  delete process.env.DECKTERM_OS_ISOLATION;
  const read = async (sub: string) =>
    (await (await as(sub, "/api/foundation/status")).json()) as any;

  const stranger = await read("stranger-sub");
  expect(stranger.auth.actor).toMatchObject({
    id: "stranger-sub",
    email: "stranger-sub@example.test",
    source: "cloudflare_access",
  });
  expect(stranger.auth.user).toBeNull();
  expect(stranger.auth.notInvited).toBe(true);
  // The stranger learns no root's name or path and not the configured owner
  // e-mail (the e-mail rule itself: services/account-notice.test.ts).
  expect(Array.isArray(stranger.roots)).toBe(true);
  expect(stranger.roots.length).toBeGreaterThan(0);
  for (const root of stranger.roots) {
    expect(root.name).toBeNull();
    expect(root.path).toBeNull();
  }
  expect(stranger.bootstrap.expectedEmail).toBeNull();

  const owner = await read(ownerSub);
  expect(owner.auth.user).not.toBeNull();
  expect("notInvited" in owner.auth).toBe(false);

  const known = member("known-member-sub");
  expect("notInvited" in (await read("known-member-sub")).auth).toBe(false);
  setUserDisabled(db, { userId: known, disabled: true });
  const disabled = await read("known-member-sub");
  expect(disabled.auth.user).toMatchObject({ id: known, disabled: true });
  expect("notInvited" in disabled.auth).toBe(false);
});

// --- What the answer says about the sessions of a person whose access is taken ---

const suspend = (userId: string) =>
  as(ownerSub, `/api/os-mappings/${userId}/suspend`, { method: "POST", body: "{}" });
const reviewDisable = (userId: string) =>
  as(ownerSub, `/api/users/${userId}/review`, {
    method: "POST",
    body: JSON.stringify({ decision: "disable" }),
  });
const reviewGrantsDisable = (principalId: string) =>
  as(ownerSub, "/api/grants/review", {
    method: "POST",
    body: JSON.stringify({ principalId, decision: "disable" }),
  });

test("under isolation, disable, review and suspend say how many sessions were kept, and the same request again repeats the stop", async () => {
  process.env.DECKTERM_OS_ISOLATION = "1";
  const errors = spyOn(console, "error").mockImplementation(() => {});
  try {
    for (const [name, osUid, request] of [
      ["disable", 61190, disable],
      ["review", 61191, reviewDisable],
      ["suspend", 61192, suspend],
    ] as const) {
      const person = member(`answer-${name}-sub`);
      createOsMapping(db, {
        userId: person,
        osUsername: `dk-answer-${name}`,
        osUid,
        osGid: osUid,
        createdBy: "test",
      });
      const id = `term_answer_${name}`;
      recordedRow(id, person, osUid);
      const answer = async () => {
        killCalls.length = 0;
        const res = await request(person);
        return [name, res.status, (await res.json()).revocation, status(id), killCalls];
      };
      const stops = [{ session: id }, { tmuxServerUid: osUid }];
      killOutcome = async () => 71;
      expect(await answer()).toEqual([
        name,
        200,
        { stopped: false, keptSessions: 1, retry: "manual" },
        "active",
        stops,
      ]);
      killOutcome = async () => 0;
      expect(await answer()).toEqual([
        name,
        200,
        { stopped: true, keptSessions: 0, retry: "manual" },
        "ended",
        stops,
      ]);
    }
  } finally {
    errors.mockRestore();
    killOutcome = async () => 0;
  }
});

test("under isolation, a grants review that disables says how many sessions were kept; the stop is repeated by disabling that person, not by the same review", async () => {
  process.env.DECKTERM_OS_ISOLATION = "1";
  const errors = spyOn(console, "error").mockImplementation(() => {});
  try {
    const orphan = "orphan-answer";
    // As a grant from before accounts had rows.
    db.exec("PRAGMA foreign_keys = OFF");
    grantScopedCapability(db, {
      userId: orphan,
      capability: "terminal.create",
      resourceType: "*",
      resourceId: "*",
    });
    db.exec("PRAGMA foreign_keys = ON");
    recordedRow("term_orphan_1", orphan, 61193);
    const res = await reviewGrantsDisable(orphan);
    // No link says which account was theirs, so there is nothing to stop by.
    expect([res.status, (await res.json()).revocation]).toEqual([
      200,
      { stopped: false, keptSessions: 1, retry: "manual" },
    ]);
    const again = await reviewGrantsDisable(orphan);
    expect([again.status, (await again.json()).reason]).toEqual([400, "not_orphan"]);
    killCalls.length = 0;
    expect((await (await disable(orphan)).json()).revocation).toMatchObject({ keptSessions: 1 });
    expect(killCalls).toEqual([{ session: "term_orphan_1" }]);
  } finally {
    errors.mockRestore();
  }
});

test("a request that takes no access away says nothing about sessions", async () => {
  process.env.DECKTERM_OS_ISOLATION = "1";
  const person = member("answer-none-sub");
  for (const [path, method, body] of [
    [`/api/users/${person}`, "PATCH", { disabled: false }],
    [`/api/users/${person}/review`, "POST", { decision: "make_member" }],
  ] as const) {
    const res = await as(ownerSub, path, { method, body: JSON.stringify(body) });
    expect([path, res.status, "revocation" in (await res.json())]).toEqual([path, 200, false]);
  }
});

test("isolation off: a suspend that leaves the person enabled is not tried again by itself, and says so", async () => {
  delete process.env.DECKTERM_OS_ISOLATION;
  const person = member("answer-off-sub");
  createOsMapping(db, {
    userId: person,
    osUsername: "dk-answer-off",
    osUid: 61194,
    osGid: 61194,
    createdBy: "test",
  });
  killOutcome = async () => 0;
  expect((await (await suspend(person)).json()).revocation).toEqual({
    stopped: true,
    keptSessions: 0,
    retry: "manual",
  });
});

test("isolation off: a suspend whose sessions all ended says stopped, also when the root helper cannot stop the account's own tmux server", async () => {
  delete process.env.DECKTERM_OS_ISOLATION;
  const person = member("answer-helper-sub");
  createOsMapping(db, {
    userId: person,
    osUsername: "dk-answer-helper",
    osUid: 61196,
    osGid: 61196,
    createdBy: "test",
  });
  const errors = spyOn(console, "error").mockImplementation(() => {});
  try {
    for (const [n, fails] of [
      [1, async () => 71],
      [2, async () => {
        throw new Error("no root helper here");
      }],
    ] as const) {
      const id = `term_answer_helper_${n}`;
      recordTerminalSession(db, {
        id,
        actorUserId: person,
        cwd: process.env.HOME || "/tmp",
        status: "active",
      });
      killCalls.length = 0;
      killOutcome = fails;
      expect([(await (await suspend(person)).json()).revocation, status(id), killCalls]).toEqual([
        { stopped: true, keptSessions: 0, retry: "manual" },
        "ended",
        [{ tmuxServerUid: 61196 }],
      ]);
    }
    expect(errors.mock.calls.map((call) => call.join(" "))).toEqual([
      `[os-mapping] brokerKill tmux-server failed for ${person}: Error: no root helper here`,
    ]);
  } finally {
    errors.mockRestore();
    killOutcome = async () => 0;
  }
});

// --- Isolation off, without tmux: a terminal is a program of the server itself ---

/** A stand-in program that ends only when `yields` is set. */
type StubbornProgram = { asked: string[]; yields: boolean };

async function openStubbornTerminal(sub: string, whileItStarts: () => void = () => {}) {
  const { RawTerminalBackend } = await import("./services/raw-terminal-backend");
  const program: StubbornProgram = { asked: [], yields: false };
  const attach = spyOn(RawTerminalBackend.prototype, "attach").mockImplementation((async (
    _name: string,
    options: { onExit?: (proc: unknown, code: number | null, signal: number) => void },
  ) => {
    whileItStarts();
    let exited!: () => void;
    const proc = {
      pid: 2 ** 22 + 1,
      exitCode: null as number | null,
      signalCode: null as string | null,
      exited: new Promise<void>((resolve) => (exited = resolve)),
      kill(signal = "SIGTERM") {
        program.asked.push(signal);
        if (!program.yields || proc.signalCode) return;
        proc.signalCode = signal;
        options.onExit?.(proc, null, 15);
        exited();
      },
    };
    return { proc, pipePath: null, pipeOffset: 0 };
  }) as never);
  try {
    const res = await as(sub, "/api/terminals", {
      method: "POST",
      body: JSON.stringify({ cwd: process.env.HOME || "/tmp", cols: 80, rows: 24 }),
    });
    return { status: res.status, body: (await res.json()) as any, program };
  } finally {
    attach.mockRestore();
  }
}

/** Short limits and a clock of its own for the tries; quiet log. */
async function withQuickStops(
  run: (seams: { errors: () => string[]; timerAt: (minute: number) => Promise<void> }) => Promise<void>,
) {
  const { reapScheduledTerminalClosures, setSessionEndSeamsForTests } = await import("./server");
  const errors = spyOn(console, "error").mockImplementation(() => {});
  let clock = 0;
  setSessionEndSeamsForTests({ limits: { processExitMs: 20 }, now: () => clock });
  try {
    await run({
      errors: () => errors.mock.calls.map((call) => call.join(" ")),
      timerAt: async (minute) => {
        clock = minute * 60_000;
        await reapScheduledTerminalClosures();
      },
    });
  } finally {
    setSessionEndSeamsForTests();
    errors.mockRestore();
  }
}

function revokedRows(id: string) {
  return (
    db
      .query(
        "SELECT decision, reason, data_json FROM audit_events WHERE action = 'terminal.revoked' AND resource_id = ? ORDER BY rowid",
      )
      .all(id) as Array<{ decision: string; reason: string; data_json: string }>
  ).map(({ decision, reason, data_json }) => [decision, reason, JSON.parse(data_json)]);
}

function admin(subject: string): string {
  return createInvitedUser(db, {
    provider: "cloudflare_access",
    issuer: TEAM,
    subject,
    role: "admin",
  }).user.id;
}

test("isolation off, without tmux: a disabled person's terminal is recorded as ended only once its program has exited", async () => {
  delete process.env.DECKTERM_OS_ISOLATION;
  killCalls.length = 0;
  const person = admin("raw-off-sub");
  const { status: created, body, program } = await openStubbornTerminal("raw-off-sub");
  expect(created).toBe(200);
  const id = body.id as string;
  await withQuickStops(async ({ errors }) => {
    expect((await disable(person)).status).toBe(200);
    expect(program.asked).toEqual(["SIGTERM", "SIGKILL"]);
    expect(status(id)).toBe("active");
    expect(revokedRows(id)).toEqual([
      ["deny", "session_stop_failed", { detail: "process_remains", revocationReason: "user_disabled" }],
    ]);
    expect(errors()).toContain(`[revocation] could not end ${id} (process_remains)`);

    program.yields = true;
    expect((await disable(person)).status).toBe(200);
    expect(status(id)).toBe("ended");
    expect(revokedRows(id).at(-1)).toEqual(["allow", "user_disabled", {}]);
  });
  // Nothing of this goes through the root helper.
  expect(killCalls).toEqual([]);
});

test("isolation off: a session whose end cannot be recorded stays active, and its row in the audit trail says so", async () => {
  delete process.env.DECKTERM_OS_ISOLATION;
  const person = member("unwritten-off-sub");
  recordTerminalSession(db, {
    id: "term_unwritten",
    actorUserId: person,
    cwd: process.env.HOME || "/tmp",
    status: "active",
  });
  db.exec(
    `CREATE TRIGGER no_end_of_unwritten BEFORE UPDATE OF status ON terminal_sessions
     WHEN NEW.id = 'term_unwritten' AND NEW.status = 'ended'
     BEGIN SELECT RAISE(ABORT, 'not now'); END`,
  );
  await withQuickStops(async () => {
    try {
      expect((await disable(person)).status).toBe(200);
      expect(status("term_unwritten")).toBe("active");
      expect(revokedRows("term_unwritten")).toEqual([
        [
          "deny",
          "session_record_failed",
          { attached: false, detail: "end_not_recorded", revocationReason: "user_disabled" },
        ],
      ]);
    } finally {
      db.exec("DROP TRIGGER no_end_of_unwritten");
    }
    expect((await disable(person)).status).toBe(200);
    expect(status("term_unwritten")).toBe("ended");
  });
});

test("isolation off: the timer ends what a disabled person still has, and nothing of a brokered session; isolation on: it ends none of it", async () => {
  const person = member("timer-sub");
  const enabled = member("timer-enabled-sub");
  const plainRow = (id: string, userId: string | null) =>
    recordTerminalSession(db, {
      id,
      actorUserId: userId,
      cwd: process.env.HOME || "/tmp",
      status: "active",
    });
  plainRow("term_timer_1", person);
  plainRow("term_timer_enabled", enabled);
  plainRow("term_timer_nobody", null);
  recordedRow("term_timer_brokered", person, 61195);
  // As after a server that stopped in the middle of the disable.
  setUserDisabled(db, { userId: person, disabled: true });
  killCalls.length = 0;
  await withQuickStops(async ({ timerAt }) => {
    process.env.DECKTERM_OS_ISOLATION = "1";
    await timerAt(0);
    expect(status("term_timer_1")).toBe("active");
    delete process.env.DECKTERM_OS_ISOLATION;
    await timerAt(0);
  });
  expect(status("term_timer_1")).toBe("ended");
  expect(revokedRows("term_timer_1")).toEqual([
    ["allow", "user_disabled", { attached: false, revocationReason: "user_disabled" }],
  ]);
  for (const id of ["term_timer_enabled", "term_timer_nobody", "term_timer_brokered"]) {
    expect([id, status(id), revokedRows(id)]).toEqual([id, "active", []]);
  }
  expect(killCalls).toEqual([]);
});

test("isolation off: a terminal of a person who was disabled while it started is recorded as ended only once its program has exited", async () => {
  delete process.env.DECKTERM_OS_ISOLATION;
  const person = admin("late-off-sub");
  await withQuickStops(async ({ errors, timerAt }) => {
    const { status: refused, body, program } = await openStubbornTerminal("late-off-sub", () =>
      setUserDisabled(db, { userId: person, disabled: true }),
    );
    expect([refused, body.reason]).toEqual([403, "user_disabled_postcheck"]);
    const { id } = db
      .query("SELECT id FROM terminal_sessions WHERE actor_user_id = ?")
      .get(person) as { id: string };
    expect(status(id)).toBe("active");
    expect(revokedRows(id)).toEqual([
      [
        "deny",
        "session_stop_failed",
        { detail: "process_remains", revocationReason: "user_disabled_postcheck" },
      ],
    ]);
    expect(errors()).toContain(`[revocation] could not end ${id} (process_remains)`);

    program.yields = true;
    await timerAt(1);
    expect(status(id)).toBe("ended");
  });
});

test("isolation off: a brokered session left from a time with isolation stays as it is and is not counted; one of the server's own that is kept is", async () => {
  delete process.env.DECKTERM_OS_ISOLATION;
  killCalls.length = 0;
  const person = admin("leftover-sub");
  recordedRow("term_leftover", person, 61197);
  const revocation = async () => (await (await disable(person)).json()).revocation;
  await withQuickStops(async () => {
    expect(await revocation()).toEqual({ stopped: true, keptSessions: 0, retry: "automatic" });

    setUserDisabled(db, { userId: person, disabled: false });
    const { status: created, body, program } = await openStubbornTerminal("leftover-sub");
    expect(created).toBe(200);
    expect(await revocation()).toEqual({ stopped: false, keptSessions: 1, retry: "automatic" });
    expect(status(body.id)).toBe("active");

    program.yields = true;
    expect(await revocation()).toEqual({ stopped: true, keptSessions: 0, retry: "automatic" });
    expect(status(body.id)).toBe("ended");
  });
  expect([status("term_leftover"), revokedRows("term_leftover"), killCalls]).toEqual([
    "active",
    [],
    [],
  ]);
});
