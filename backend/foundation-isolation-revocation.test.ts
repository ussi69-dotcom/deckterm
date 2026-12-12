import { ApiRequest as Request } from "./test-support/api-request";
import { afterAll, beforeAll, expect, mock, spyOn, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir, userInfo } from "node:os";
import { join } from "node:path";
import {
  bootstrapFirstAdmin,
  createInvitedUser,
  createOsMapping,
  initializeFoundationState,
  recordTerminalSession,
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
let killOutcome: () => Promise<number> = async () => 0;
const refuse = (name: string) => () => {
  throw new Error(`${name} must not run in this test`);
};
mock.module("./services/broker-client", () => ({
  ...realBrokerClient,
  brokerKill: async (target: unknown) => {
    killCalls.push(target);
    return killOutcome();
  },
  brokerExec: async () => ({ code: 1, stdout: "", stderr: "mocked" }),
  brokerSpawn: refuse("brokerSpawn"),
  brokerCheck: refuse("brokerCheck"),
  brokerCheckDetailed: refuse("brokerCheckDetailed"),
  brokerVerifyServer: refuse("brokerVerifyServer"),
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
  gatherOsAccountFacts: (username: string, protectedPaths: string[]) => {
    const account = standInAccounts.get(username);
    if (!account) return realGatherFacts(username, protectedPaths);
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
  expect(killCalls).toEqual([{ tmuxServerUid: 61001 }]);
  const stops = scopeStopRows(alice);
  expect(stops.map((row) => [row.decision, row.reason])).toEqual([
    ["allow", "user_disabled"],
  ]);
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
  expect(killCalls).toEqual([{ tmuxServerUid: recordedUid }]);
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
  expect(killCalls).toEqual([{ tmuxServerUid: 61004 }]);
});

test("a scope the broker cannot stop is never silent: rows still end, an audit row and a log line say so", async () => {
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
    expect(status("term_erin_1")).toBe("ended");
    expect(killCalls).toEqual([{ tmuxServerUid: 61005 }]);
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
    expect(status("term_frank_1")).toBe("ended");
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
    expect(status("term_kim_1")).toBe("ended");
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
