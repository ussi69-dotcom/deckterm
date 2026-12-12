import { ApiRequest as Request } from "./test-support/api-request";
import { afterAll, beforeAll, expect, mock, spyOn, test } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  bootstrapFirstAdmin,
  createInvitedUser,
  createOsMapping,
  grantScopedCapability,
  initializeFoundationState,
  recordBrokeredSessionBinding,
  recordTerminalSession,
} from "./services/foundation-state";

/**
 * Isolation hardening slice H1 (after the second review of slices I4 and I5),
 * server half, with the tmux backend (TMUX_BACKEND=1):
 *
 * - H1-3: revocation does not decide "raw or tmux" from today's backend
 *   setting alone. A recorded brokered row with a binding is a tmux session
 *   (the scope stop ends it); a row without one may be a raw unit from a
 *   start with the other setting, so its own unit is stopped as well.
 * - H1-4 (review B2): a brokered create counts as "in flight" for its person
 *   from before the mapping decision until it is registered or has failed and
 *   cleaned up. A revocation waits (10 s at most) until none is in flight
 *   before it stops and proves; a wait that runs out is a failure.
 * - H1-4 (review B3): one lock per Unix uid around a mapping delete (read the
 *   mapping again, suspend, wait, stop, prove, delete) and a mapping create,
 *   so a late stop can never hit the next person's server.
 *
 * Foundation-bearing and loads the server, so this file runs as its own
 * chained `bun test` call in test:unit. The broker client is mocked for the
 * whole file (the mock is process-wide): no test reaches the real broker.
 */

const realBrokerClient = await import("./services/broker-client");
type ExecCall = { username: string; uid: number; session: string; profileArgs: string[] };
const execCalls: ExecCall[] = [];
const killCalls: unknown[] = [];
// A new-session waits for this gate (null: it answers at once).
let newSessionGate: Promise<void> | null = null;
// Runs inside a broker kill, before it answers (null: nothing).
let onKill: ((target: unknown) => Promise<void>) | null = null;
let killOutcome: (target: unknown) => number = () => 0;
mock.module("./services/broker-client", () => ({
  ...realBrokerClient,
  brokerSpeaksServerProof: () => true,
  brokerExec: async (opts: ExecCall) => {
    execCalls.push({
      username: opts.username,
      uid: opts.uid,
      session: opts.session,
      profileArgs: [...opts.profileArgs],
    });
    const sub = opts.profileArgs[0];
    if (sub === "new-session" && newSessionGate) await newSessionGate;
    if (sub === "list-sessions") {
      return {
        code: 0,
        stdout: `${opts.session}\t${Math.floor(Date.now() / 1000) - 1}\t4242\n`,
        stderr: "",
      };
    }
    return { code: 0, stdout: "", stderr: "" };
  },
  brokerSpawn: () => ({ pid: 4242, exited: new Promise(() => {}), kill() {} }) as any,
  brokerKill: async (target: unknown) => {
    killCalls.push(target);
    if (onKill) await onKill(target);
    return killOutcome(target);
  },
  brokerCheck: () => {
    throw new Error("brokerCheck must not run in this test");
  },
  brokerCheckDetailed: () => {
    throw new Error("brokerCheckDetailed must not run in this test");
  },
  brokerVerifyServer: () => {
    throw new Error("brokerVerifyServer must not run in this test");
  },
}));

// Stand-in Unix accounts: names starting with "dk-hard-" resolve to an
// eligible account from this table, so no real account is needed.
const realEligibility = await import("./services/os-mapping-eligibility");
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
      home: "/nonexistent-dk-hard-home",
      groupGids: [account.gid, policy.requiredGroupGid],
      canWriteProtectedPath: false,
    };
  },
}));

const TEAM = "test-team";
const AUD = "our-app";
const NAMESPACE = "dkhard";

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
  "TMUX_SESSION_NAMESPACE",
  "OPENCODE_WEB_MAX_TERMINALS",
  "MAX_TERMINALS_PER_USER",
] as const;
const previousEnv: Record<string, string | undefined> = {};
for (const key of ENV_KEYS) previousEnv[key] = process.env[key];
const originalFetch = globalThis.fetch;
const dirs: string[] = [];

let app: { fetch: (req: Request) => Response | Promise<Response> };
let db: import("bun:sqlite").Database;
let signJwt: (sub: string) => Promise<string>;
let ownerId = "";
let workDir = "";
const ownerSub = "owner-sub";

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

  const parent = mkdtempSync(join(tmpdir(), "dk-hard-"));
  dirs.push(parent);
  const stateDir = join(parent, "s");
  workDir = join(parent, "w");
  mkdirSync(workDir);
  process.env.DECKTERM_STATE_DIR = stateDir;
  process.env.ALLOWED_FILE_ROOTS = workDir;
  process.env.DECKTERM_RUNTIME_ENV = "development";
  process.env.CF_ACCESS_REQUIRED = "1";
  process.env.CF_ACCESS_TEAM_NAME = TEAM;
  process.env.CF_ACCESS_AUD = AUD;
  process.env.TMUX_BACKEND = "1";
  process.env.TMUX_SESSION_NAMESPACE = NAMESPACE;
  process.env.OPENCODE_WEB_MAX_TERMINALS = "50";
  process.env.MAX_TERMINALS_PER_USER = "50";
  delete process.env.DECKTERM_PUBLISH_MODE;
  delete process.env.DECKTERM_LEGACY_NO_BOOTSTRAP;
  process.env.DECKTERM_OS_ISOLATION = "1";

  const seed = await initializeFoundationState({
    stateDir,
    allowedFileRoots: [workDir],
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
  ownerId = bootstrapped.user.id;
  const ts = new Date().toISOString();
  seed.db
    .query(
      `INSERT INTO auth_identities (id, provider, issuer, provider_subject, user_id, email, created_at, updated_at)
       VALUES ('ident_owner_team', 'cloudflare_access', ?, ?, ?, ?, ?, ?)`,
    )
    .run(TEAM, ownerSub, ownerId, `${ownerSub}@example.test`, ts, ts);
  seed.db.close();

  const { createWebApp } = await import("./server");
  app = createWebApp();
  const state = await initializeFoundationState({
    stateDir,
    allowedFileRoots: [workDir],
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

async function as(sub: string, path: string, init: RequestInit = {}) {
  const headers = new Headers(init.headers);
  headers.set("cf-access-jwt-assertion", await signJwt(sub));
  if (init.body) headers.set("content-type", "application/json");
  return app.fetch(new Request(`http://deckterm.test${path}`, { ...init, headers }));
}

/** A member who may open terminals in the work folder. */
function member(subject: string): string {
  const id = createInvitedUser(db, {
    provider: "cloudflare_access",
    issuer: TEAM,
    subject,
    role: "member",
  }).user.id;
  const root = db.query("SELECT id FROM project_roots WHERE path = ?").get(workDir) as {
    id: string;
  };
  for (const capability of ["root.use", "terminal.create"]) {
    grantScopedCapability(db, {
      userId: id,
      capability: capability as never,
      resourceType: "root",
      resourceId: root.id,
    });
  }
  return id;
}

function mapTo(userId: string, osUsername: string, uid: number): void {
  standInAccounts.set(osUsername, { uid, gid: uid });
  createOsMapping(db, { userId, osUsername, osUid: uid, osGid: uid, createdBy: "test" });
}

function createTerminal(sub: string): Promise<Response> {
  return as(sub, "/api/terminals", {
    method: "POST",
    body: JSON.stringify({ cwd: workDir, cols: 80, rows: 24 }),
  });
}

function deleteMapping(userId: string): Promise<Response> {
  return as(ownerSub, `/api/os-mappings/${userId}`, { method: "DELETE" });
}

function mappingOf(userId: string) {
  return db
    .query("SELECT os_uid, status, suspend_reason FROM user_os_mappings WHERE user_id = ?")
    .get(userId) as { os_uid: number; status: string; suspend_reason: string | null } | null;
}

function scopeKills(uid: number): number {
  return killCalls.filter(
    (call) => (call as { tmuxServerUid?: number }).tmuxServerUid === uid,
  ).length;
}

/** A promise and the function that settles it. */
function gate(): { promise: Promise<void>; open: () => void } {
  let open!: () => void;
  const promise = new Promise<void>((resolve) => (open = resolve));
  return { promise, open };
}

async function until(check: () => boolean, ms = 3000): Promise<void> {
  const deadline = Date.now() + ms;
  while (!check()) {
    if (Date.now() > deadline) throw new Error("condition not reached in time");
    await Bun.sleep(10);
  }
}

/** Whether `promise` has settled after `ms`. */
async function settledWithin(promise: Promise<unknown>, ms: number): Promise<boolean> {
  let settled = false;
  void promise.then(
    () => (settled = true),
    () => (settled = true),
  );
  await Bun.sleep(ms);
  return settled;
}

function newSessionsOf(uid: number): number {
  return execCalls.filter((c) => c.uid === uid && c.profileArgs[0] === "new-session").length;
}

// --- H1-3: what the rows record decides which stops run ---------------------

test("H1-3: with the tmux backend, a recorded row without a binding also gets its own unit stop; a bound row only the scope stop", async () => {
  killCalls.length = 0;
  killOutcome = () => 0;
  const uma = member("uma-sub");
  mapTo(uma, "dk-hard-uma", 64010);
  const version = (
    db.query("SELECT updated_at FROM user_os_mappings WHERE user_id = ?").get(uma) as {
      updated_at: string;
    }
  ).updated_at;
  for (const id of ["term_uma_bound", "term_uma_unbound"]) {
    recordTerminalSession(db, {
      id,
      actorUserId: uma,
      cwd: workDir,
      status: "active",
      execKind: "brokered",
      osUid: 64010,
    });
  }
  expect(
    recordBrokeredSessionBinding(db, {
      terminalId: "term_uma_bound",
      userId: uma,
      osUsername: "dk-hard-uma",
      osUid: 64010,
      osGid: 64010,
      mappingUpdatedAt: version,
      tmuxSessionName: `deckterm_${NAMESPACE}_term_uma_bound`,
      tmuxSessionCreated: Math.floor(Date.now() / 1000) - 5,
      brokerProtocol: 3,
    }),
  ).toBe(true);

  const res = await as(ownerSub, `/api/users/${uma}`, {
    method: "PATCH",
    body: JSON.stringify({ disabled: true }),
  });
  expect(res.status).toBe(200);
  expect(killCalls).toEqual([{ session: "term_uma_unbound" }, { tmuxServerUid: 64010 }]);
});

// --- H1-4 (B2): a revocation waits for the creates in flight ------------------

test("H1-4: a mapping delete waits for a create in flight and stops the scope only after it", async () => {
  killCalls.length = 0;
  killOutcome = () => 0;
  const vera = member("vera-sub");
  mapTo(vera, "dk-hard-vera", 64020);
  const held = gate();
  newSessionGate = held.promise;
  try {
    const create = createTerminal("vera-sub");
    await until(() => newSessionsOf(64020) === 1);
    const del = deleteMapping(vera);
    // The create is on its way to the broker: the delete must not finish.
    expect(await settledWithin(del, 200)).toBe(false);
    expect(scopeKills(64020)).toBe(0);
    expect(mappingOf(vera)?.status).toBe("suspended");

    held.open();
    const created = await create;
    expect(created.status).toBe(403);
    expect((await created.json()).reason).toBe("os_mapping_postcheck");
    expect((await del).status).toBe(200);
    expect(scopeKills(64020)).toBe(1);
    expect(mappingOf(vera)).toBeNull();
    // Nothing of the person is left active.
    expect(
      db
        .query("SELECT COUNT(*) AS n FROM terminal_sessions WHERE actor_user_id = ? AND status = 'active'")
        .get(vera),
    ).toEqual({ n: 0 });
  } finally {
    newSessionGate = null;
    held.open();
  }
});

test("H1-4: a disable waits for a create in flight too, and a create after it never reaches the broker", async () => {
  killCalls.length = 0;
  killOutcome = () => 0;
  const wes = member("wes-sub");
  mapTo(wes, "dk-hard-wes", 64030);
  const held = gate();
  newSessionGate = held.promise;
  try {
    const create = createTerminal("wes-sub");
    await until(() => newSessionsOf(64030) === 1);
    const disable = as(ownerSub, `/api/users/${wes}`, {
      method: "PATCH",
      body: JSON.stringify({ disabled: true }),
    });
    expect(await settledWithin(disable, 200)).toBe(false);
    expect(scopeKills(64030)).toBe(0);

    held.open();
    expect((await create).status).toBe(403);
    expect((await disable).status).toBe(200);
    expect(scopeKills(64030)).toBe(1);

    const later = await createTerminal("wes-sub");
    expect(later.status).toBe(403);
    expect(newSessionsOf(64030)).toBe(1);
  } finally {
    newSessionGate = null;
    held.open();
  }
});

test(
  "H1-4: a wait that runs out is a failure: the delete answers 409 and the mapping stays suspended",
  async () => {
    killCalls.length = 0;
    killOutcome = () => 0;
    const xia = member("xia-sub");
    mapTo(xia, "dk-hard-xia", 64040);
    const held = gate();
    newSessionGate = held.promise;
    const errors = spyOn(console, "error").mockImplementation(() => {});
    try {
      const create = createTerminal("xia-sub");
      await until(() => newSessionsOf(64040) === 1);
      const started = Date.now();
      const del = await deleteMapping(xia);
      expect(Date.now() - started).toBeGreaterThanOrEqual(9_500);
      expect(del.status).toBe(409);
      expect((await del.json()).reason).toBe("scope_stop_failed");
      expect(mappingOf(xia)).toMatchObject({ status: "suspended", os_uid: 64040 });
      const stop = db
        .query(
          "SELECT data_json FROM audit_events WHERE action = 'tmux_server.stop' AND decision = 'deny' AND resource_id = ? ORDER BY rowid DESC LIMIT 1",
        )
        .get(xia) as { data_json: string };
      expect(JSON.parse(stop.data_json).error).toBe("creates_in_flight");

      held.open();
      expect((await create).status).toBe(403);
      // A later delete, with nothing in flight, succeeds.
      expect((await deleteMapping(xia)).status).toBe(200);
    } finally {
      errors.mockRestore();
      newSessionGate = null;
      held.open();
    }
  },
  30_000,
);

// --- H1-4 (B3): one lock per Unix uid -----------------------------------------

test("H1-4: two deletes of one mapping and a re-assignment in between: the second delete finds no mapping and stops nothing", async () => {
  killCalls.length = 0;
  killOutcome = () => 0;
  const yara = member("yara-sub");
  const zane = member("zane-sub");
  mapTo(yara, "dk-hard-shared", 64050);
  const held = gate();
  let first = true;
  onKill = async (target) => {
    if ((target as { tmuxServerUid?: number }).tmuxServerUid === 64050 && first) {
      first = false;
      await held.promise;
    }
  };
  try {
    const d1 = deleteMapping(yara);
    await until(() => scopeKills(64050) === 1);
    const d2 = deleteMapping(yara);
    const remap = as(ownerSub, "/api/os-mappings", {
      method: "POST",
      body: JSON.stringify({ userId: zane, osUsername: "dk-hard-shared" }),
    });
    // Neither may act while the first delete holds the account.
    expect(await settledWithin(d2, 100)).toBe(false);
    expect(await settledWithin(remap, 1)).toBe(false);

    held.open();
    expect((await d1).status).toBe(200);
    const second = await d2;
    expect(second.status).toBe(404);
    expect((await second.json()).reason).toBe("no_mapping");
    expect((await remap).status).toBe(200);
    // One stop only: the account's new holder keeps its server.
    expect(scopeKills(64050)).toBe(1);
    expect(mappingOf(zane)).toMatchObject({ os_uid: 64050, status: "active" });
  } finally {
    onKill = null;
    held.open();
  }
});

// --- H1-3, round 2: a delete repeats the stop itself --------------------------

test("round 2: a tmux scope whose stop fails on the first delete is stopped by the second; the bound row stays active until then", async () => {
  killCalls.length = 0;
  const errors = spyOn(console, "error").mockImplementation(() => {});
  const abel = member("abel-sub");
  mapTo(abel, "dk-hard-abel", 64060);
  const version = (
    db.query("SELECT updated_at FROM user_os_mappings WHERE user_id = ?").get(abel) as {
      updated_at: string;
    }
  ).updated_at;
  recordTerminalSession(db, {
    id: "term_abel_1",
    actorUserId: abel,
    cwd: workDir,
    status: "active",
    execKind: "brokered",
    osUid: 64060,
  });
  expect(
    recordBrokeredSessionBinding(db, {
      terminalId: "term_abel_1",
      userId: abel,
      osUsername: "dk-hard-abel",
      osUid: 64060,
      osGid: 64060,
      mappingUpdatedAt: version,
      tmuxSessionName: `deckterm_${NAMESPACE}_term_abel_1`,
      tmuxSessionCreated: Math.floor(Date.now() / 1000) - 5,
      brokerProtocol: 3,
    }),
  ).toBe(true);
  const rowStatus = () =>
    (db.query("SELECT status FROM terminal_sessions WHERE id = ?").get("term_abel_1") as {
      status: string;
    }).status;
  let scopeStops = false;
  try {
    killOutcome = (target) =>
      (target as { tmuxServerUid?: number }).tmuxServerUid === 64060 && !scopeStops ? 71 : 0;
    const first = await deleteMapping(abel);
    expect(first.status).toBe(409);
    expect((await first.json()).reason).toBe("scope_stop_failed");
    expect(rowStatus()).toBe("active");
    expect(mappingOf(abel)).toMatchObject({ status: "suspended", os_uid: 64060 });
    // A bound row is a tmux session: only the scope is stopped.
    expect(killCalls).toEqual([{ tmuxServerUid: 64060 }]);

    scopeStops = true;
    killCalls.length = 0;
    const second = await deleteMapping(abel);
    expect(second.status).toBe(200);
    expect(killCalls).toEqual([{ tmuxServerUid: 64060 }]);
    expect(rowStatus()).toBe("ended");
    expect(mappingOf(abel)).toBeNull();
  } finally {
    errors.mockRestore();
    killOutcome = () => 0;
  }
});
