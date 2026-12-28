import { ApiRequest as Request } from "./test-support/api-request";
import { afterAll, beforeAll, describe, expect, mock, spyOn, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  bootstrapFirstAdmin,
  createInvitedUser,
  createOsMapping,
  getLinkedViewRecord,
  getOsMappingVersion,
  getTerminalSession,
  initializeFoundationState,
  recordBrokeredSessionBinding,
  recordTerminalSession,
  scheduleTerminalSessionTermination,
  reactivateOsMapping,
  setUserDisabled,
  suspendOsMapping,
} from "./services/foundation-state";
import { buildTmuxSessionName } from "./tmux-session-names";

/**
 * Isolation plan slice I8 (design 5.6): under isolation, the attach client of
 * a brokered terminal (the tmux client the broker runs as the person's own
 * Unix account) can die while the tmux session in that account's own server
 * lives on. That is a detach, as it is without isolation
 * (attach-exit-liveness.test.ts): the row ends only when the person's own
 * server proves the session gone; otherwise the row stays active and the
 * server re-attaches through the restore of slice I7, which judges the row
 * again by the adoption decision. The shared tmux server is never asked, and
 * during shutdown nothing is ended or re-attached.
 *
 * Foundation-bearing and loads the server, so this file runs as its own
 * chained `bun test` call in test:unit. The broker client is mocked for the
 * whole file (the mock is process-wide): no test reaches the real broker. An
 * attach client "dies" when a test calls the exit callback the server handed
 * to the mocked spawn, as the real process would on a signal.
 */

const realBrokerClient = await import("./services/broker-client");
const SESSION_CREATED_FORMAT = "#{session_name}\t#{session_created}\t#{pid}";
// The format of BrokeredTmuxBackend.sessionLiveness: the liveness probe.
const LIVENESS_FORMAT = "#{pid}\t#{session_name}";
type ExecCall = { uid: number; session: string; profileArgs: string[] };
type SpawnCall = {
  uid: number;
  profileArgs: string[];
  proc: { pid: number; kill: () => void };
  terminal?: Bun.Terminal;
  onExit?: (proc: unknown, exitCode: number | null, signalCode?: number | null) => void;
  exited: boolean;
  at: number;
};
const execCalls: Array<ExecCall & { at: number }> = [];
const spawnCalls: SpawnCall[] = [];
// Per session: what happens right after its attach client was started.
const afterSpawn = new Map<string, (call: SpawnCall) => void>();
const killCalls: unknown[] = [];
const verifyCalls: Array<{ uid: number; at: number }> = [];
// Per uid, the person's own tmux server as the broker sees it. verify null:
// no usable answer (as after a timeout); "defer": the answer comes when the
// test gives it.
type OwnServer = {
  verify: unknown;
  pid: number;
  sessions: Map<string, number>;
};
const servers = new Map<number, OwnServer>();
const deferredVerify = new Map<number, Array<(answer: unknown) => void>>();
// Per brokerKill target (JSON): its exit code, or "defer" (answers when the
// test says so). Default 0, a proven stop.
const killAnswers = new Map<string, number | "defer">();
const deferredKills = new Map<string, Array<(code: number) => void>>();
// Per uid: how many of the next verify-server calls are held ("defer") whatever
// the server's own answer is.
const deferNextVerify = new Map<number, number>();
// Broker exec calls the test holds until it releases them (then answered as
// usual).
type ExecHold = {
  match: (call: ExecCall) => boolean;
  left: number;
  waiting: Array<() => void>;
};
const execHolds: ExecHold[] = [];
function holdExec(match: ExecHold["match"]): ExecHold {
  const hold = { match, left: 1, waiting: [] as Array<() => void> };
  execHolds.push(hold);
  return hold;
}
// Per session: the screen its own tmux server answers a full capture with.
const screens = new Map<string, string>();
// Sessions whose own tmux server refuses to end them.
const killRefused = new Set<string>();
// Sessions whose own tmux server refuses to resize the window.
const resizeRefused = new Set<string>();
let nextPid = 7000;

mock.module("./services/broker-client", () => ({
  ...realBrokerClient,
  // The handshake does not run in tests; the server is told the broker speaks
  // protocol 3, as an installed broker of this release does.
  brokerSpeaksServerProof: () => true,
  brokerVerifyServer: async (uid: number) => {
    verifyCalls.push({ uid, at: Date.now() });
    const server = servers.get(uid);
    const heldNext = deferNextVerify.get(uid) ?? 0;
    if (heldNext > 0) deferNextVerify.set(uid, heldNext - 1);
    if (server?.verify === "defer" || heldNext > 0) {
      return new Promise((resolve) => {
        const waiting = deferredVerify.get(uid) ?? [];
        waiting.push(resolve);
        deferredVerify.set(uid, waiting);
      });
    }
    return server?.verify ?? null;
  },
  brokerExec: async (opts: ExecCall) => {
    execCalls.push({
      uid: opts.uid,
      session: opts.session,
      profileArgs: [...opts.profileArgs],
      at: Date.now(),
    });
    const hold = execHolds.find((h) => h.left > 0 && h.match(opts));
    if (hold) {
      hold.left--;
      await new Promise<void>((resolve) => hold.waiting.push(resolve));
    }
    const [sub, flag, format] = opts.profileArgs;
    const server = servers.get(opts.uid);
    if (sub === "list-sessions" && flag === "-F" && server) {
      const names = [...server.sessions.keys()];
      if (format === SESSION_CREATED_FORMAT) {
        return {
          code: 0,
          stdout: names
            .map((name) => `${name}\t${server.sessions.get(name)}\t${server.pid}\n`)
            .join(""),
          stderr: "",
        };
      }
      if (format === LIVENESS_FORMAT) {
        return {
          code: 0,
          stdout: names.map((name) => `${server.pid}\t${name}\n`).join(""),
          stderr: "",
        };
      }
    }
    if (sub === "capture-pane" && opts.profileArgs.includes("-S")) {
      return { code: 0, stdout: screens.get(opts.session) ?? "", stderr: "" };
    }
    if (sub === "kill-session" && killRefused.has(opts.session)) {
      return { code: 1, stdout: "", stderr: "refused by this test" };
    }
    if (sub === "resize-window" && resizeRefused.has(opts.session)) {
      return { code: 1, stdout: "", stderr: "can't find window" };
    }
    return { code: 0, stdout: "", stderr: "" };
  },
  brokerSpawn: (opts: {
    uid: number;
    profileArgs: string[];
    terminal?: Bun.Terminal;
    onExit?: SpawnCall["onExit"];
  }) => {
    const call = {
      uid: opts.uid,
      profileArgs: [...opts.profileArgs],
      terminal: opts.terminal,
      onExit: opts.onExit,
      exited: false,
      at: Date.now(),
    } as SpawnCall;
    // A killed attach client exits, as the real process does.
    call.proc = {
      pid: nextPid++,
      kill() {
        setTimeout(() => die(call, 15), 0);
      },
    };
    spawnCalls.push(call);
    for (const [session, then] of afterSpawn) {
      if (call.profileArgs.includes(session)) queueMicrotask(() => then(call));
    }
    return { ...call.proc, exited: new Promise(() => {}) } as any;
  },
  brokerKill: async (target: unknown) => {
    killCalls.push(target);
    const key = JSON.stringify(target);
    const answer = killAnswers.get(key) ?? 0;
    if (answer === "defer") {
      return new Promise<number>((resolve) => {
        const waiting = deferredKills.get(key) ?? [];
        waiting.push(resolve);
        deferredKills.set(key, waiting);
      });
    }
    return answer;
  },
  brokerCheck: () => {
    throw new Error("brokerCheck must not run in this test");
  },
  brokerCheckDetailed: () => {
    throw new Error("brokerCheckDetailed must not run in this test");
  },
}));

// The server-side re-attach policy, with delays a test may shorten (the
// real policy's 1 s, 5 s and 30 s otherwise).
const realReattachPolicy = await import("./services/tmux-reattach-policy");
// Taken before the mock: the mock replaces the module's exports in place.
const realPlanTmuxReattach = realReattachPolicy.planTmuxReattach;
let testReattachBackoff: number[] | null = null;
mock.module("./services/tmux-reattach-policy", () => ({
  ...realReattachPolicy,
  planTmuxReattach: (previousAttempts: number, attachLivedMs: number) =>
    realPlanTmuxReattach(
      previousAttempts,
      attachLivedMs,
      testReattachBackoff ? { backoffMs: testReattachBackoff } : {},
    ),
}));

/** The attach client exits (a signal, a broker hiccup). */
function die(call: SpawnCall, signal = 9) {
  if (call.exited) return;
  call.exited = true;
  call.onExit?.(call.proc, null, signal);
}

// Terminals whose exit the task runner's exit listener fails on.
const exitListenerFails = new Set<string>();
const realTaskRunner = await import("./task-runner");
// Taken before the mock, as above.
const realCreateTaskRunner = realTaskRunner.createTaskRunner;
mock.module("./task-runner", () => ({
  ...realTaskRunner,
  createTaskRunner: (...args: Parameters<typeof realCreateTaskRunner>) => {
    const runner = realCreateTaskRunner(...args);
    const handle = runner.handleTerminalExit.bind(runner);
    runner.handleTerminalExit = (ownerId, terminalId) => {
      if (exitListenerFails.has(terminalId)) throw new Error("listener failed in this test");
      return handle(ownerId, terminalId);
    };
    return runner;
  },
}));

// Stand-in Unix accounts: names starting with "dk-ae-" resolve to an eligible
// account from this table.
const realEligibility = await import("./services/os-mapping-eligibility");
const realGatherFacts = realEligibility.gatherOsAccountFacts;
const realResolvePolicy = realEligibility.resolveEligibilityPolicy;
const standInAccounts = new Map<string, { uid: number; gid: number }>();
// Accounts whose lookup fails, and every account that was looked up.
const failingLookups = new Set<string>();
const lookedUp: string[] = [];
mock.module("./services/os-mapping-eligibility", () => ({
  ...realEligibility,
  gatherOsAccountFacts: (username: string, protectedPaths: string[]) => {
    lookedUp.push(username);
    if (failingLookups.has(username)) {
      throw new realEligibility.OsAccountUncheckedError("getent passwd: exit status 3");
    }
    const account = standInAccounts.get(username);
    if (!account) return realGatherFacts(username, protectedPaths);
    const policy = realResolvePolicy(process.env);
    return {
      exists: true,
      username,
      uid: account.uid,
      gid: account.gid,
      loginShell: "/bin/bash",
      home: "/nonexistent-dk-ae-home",
      groupGids: [account.gid, policy.requiredGroupGid],
      canWriteProtectedPath: false,
    };
  },
}));

const TEAM = "test-team";
const AUD = "our-app";
const NAMESPACE = "dkattach";
const ENV_KEYS = [
  "DECKTERM_STATE_DIR",
  "ALLOWED_FILE_ROOTS",
  "DECKTERM_RUNTIME_ENV",
  "DECKTERM_PUBLISH_MODE",
  "DECKTERM_LEGACY_NO_BOOTSTRAP",
  "DECKTERM_OS_ISOLATION",
  "DECKTERM_PREFLIGHT",
  "DECKTERM_TRUSTED_TEAM",
  "DECKTERM_OIDC_REQUIRED",
  "CF_ACCESS_REQUIRED",
  "CF_ACCESS_TEAM_NAME",
  "CF_ACCESS_AUD",
  "TRUSTED_ORIGINS",
  "TMUX_BACKEND",
  "TMUX_SESSION_NAMESPACE",
  "DECKTERM_STARTUP_TMUX_TIMEOUT_MS",
  "TERMINAL_IDLE_TIMEOUT_MS",
  "DECKTERM_ORPHAN_TTL_HOURS",
] as const;
const previousEnv: Record<string, string | undefined> = {};
for (const key of ENV_KEYS) previousEnv[key] = process.env[key];
const originalFetch = globalThis.fetch;
const dirs: string[] = [];

let app: { fetch: (req: Request) => Response | Promise<Response> };
let db: import("bun:sqlite").Database;
let signJwt: (sub: string, claims?: Record<string, unknown>) => Promise<string>;
let startWebServer: (
  host: string,
  port: number,
) => Promise<{ port?: number; stop: (force?: boolean) => unknown }>;
let stateDir = "";
let workDir = "";
const sharedCalls: string[] = [];
// Sessions the shared tmux server ends when it is asked.
const endedInSharedServer = new Set<string>();
const ownerSub = "owner-sub";
const NOW = Math.floor(Date.now() / 1000);

const sessionName = (id: string) =>
  buildTmuxSessionName({ namespace: NAMESPACE, terminalId: id });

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
    if (String(input) === `https://${TEAM}.cloudflareaccess.com/cdn-cgi/access/certs`) {
      return Response.json({ keys: [jwk] });
    }
    return originalFetch(input as RequestInfo, init);
  }) as typeof fetch;
  const encode = (value: unknown) =>
    Buffer.from(JSON.stringify(value)).toString("base64url");
  signJwt = async (sub: string, claims: Record<string, unknown> = {}) => {
    const now = Math.floor(Date.now() / 1000);
    const content = `${encode({ alg: "RS256", kid: "key-1" })}.${encode({
      sub,
      email: `${sub}@example.test`,
      iss: `https://${TEAM}.cloudflareaccess.com`,
      aud: [AUD],
      iat: now,
      exp: now + 3600,
      ...claims,
    })}`;
    const signature = await crypto.subtle.sign(
      "RSASSA-PKCS1-v1_5",
      pair.privateKey,
      Buffer.from(content),
    );
    return `${content}.${Buffer.from(signature).toString("base64url")}`;
  };

  const parent = mkdtempSync(join(tmpdir(), "dk-ae-"));
  dirs.push(parent);
  stateDir = join(parent, "s");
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
  delete process.env.DECKTERM_PUBLISH_MODE;
  delete process.env.DECKTERM_LEGACY_NO_BOOTSTRAP;
  delete process.env.DECKTERM_OS_ISOLATION;
  delete process.env.DECKTERM_PREFLIGHT;
  delete process.env.DECKTERM_TRUSTED_TEAM;
  delete process.env.DECKTERM_OIDC_REQUIRED;
  // Read when the server loads; start-up requires it with Access on.
  process.env.TRUSTED_ORIGINS = "https://deckterm.example.test";
  // Read when the server loads: the start-up of the last block does not wait
  // long for the account whose broker answer is held back there.
  process.env.DECKTERM_STARTUP_TMUX_TIMEOUT_MS = "1500";
  // Read when the server loads: the idle reaper (run by hand in the last
  // block, never by its 5-minute timer here) treats 50 ms as idle.
  process.env.TERMINAL_IDLE_TIMEOUT_MS = "50";
  // The same for the reaper of detached terminals: 72 ms.
  process.env.DECKTERM_ORPHAN_TTL_HOURS = "0.00002";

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
  seed.db.close();

  const server = await import("./server");
  startWebServer = server.startWebServer as typeof startWebServer;
  app = server.createWebApp();
  const state = await initializeFoundationState({
    stateDir,
    allowedFileRoots: [workDir],
    env: {},
  });
  db = state.db;

  // Every question to the shared tmux server is recorded and refused: none
  // may be about a brokered row.
  const { TmuxTerminalBackend } = await import("./services/tmux-terminal-backend");
  for (const method of [
    "sessionLiveness",
    "getSessionInfo",
    "capture",
    "resize",
    "resizeAttached",
    "attach",
    "listSessions",
    "sessionExists",
    "kill",
    "stopSessionExact",
  ] as const) {
    spyOn(TmuxTerminalBackend.prototype, method).mockImplementation((async (
      ...args: unknown[]
    ) => {
      sharedCalls.push(`${method}:${String(args[0])}`);
      if (method === "stopSessionExact" && endedInSharedServer.has(String(args[0]))) {
        return "ended";
      }
      throw new Error(`the shared tmux backend was asked: ${method}`);
    }) as never);
  }
  process.env.DECKTERM_OS_ISOLATION = "1";
});

afterAll(() => {
  globalThis.fetch = originalFetch;
  // A tmux server the start-up of the last block may have reached on this
  // file's own socket.
  const socket = join(stateDir, "tmux", `deckterm_${NAMESPACE}.sock`);
  if (existsSync(socket)) spawnSync("tmux", ["-S", socket, "kill-server"]);
  for (const key of ENV_KEYS) {
    if (previousEnv[key] === undefined) delete process.env[key];
    else process.env[key] = previousEnv[key];
  }
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

const proven = (pid: number) => ({
  scopeActive: true,
  serverProven: true,
  listenerPid: pid,
  processUidMatches: true,
  processInScope: true,
  recordPresent: true,
  recordBootMatches: true,
  processIsRecorded: true,
});

function status(id: string): string | null {
  const found = db
    .query("SELECT status FROM terminal_sessions WHERE id = ?")
    .get(id) as { status: string } | null;
  return found?.status ?? null;
}

function auditRows(id: string): Array<[string, string, string]> {
  return (
    db
      .query(
        "SELECT action, decision, reason FROM audit_events WHERE resource_id = ? ORDER BY rowid",
      )
      .all(id) as Array<{ action: string; decision: string; reason: string }>
  ).map((r) => [r.action, r.decision, r.reason]);
}

const ADOPTED: [string, string, string] = [
  "session.reconcile_adopted",
  "allow",
  "isolation_reconcile_adopted",
];

async function until(check: () => boolean, ms = 5000) {
  const deadline = Date.now() + ms;
  while (!check() && Date.now() < deadline) await Bun.sleep(20);
  return check();
}

const attachSpawnsOf = (id: string) =>
  spawnCalls.filter(
    (call) =>
      call.profileArgs[0] === "attach-session" &&
      call.profileArgs.includes(sessionName(id)),
  );

/** Liveness probes (BrokeredTmuxBackend.sessionLiveness) since `since`. */
const livenessProbes = (since: number) =>
  execCalls.filter(
    (call) =>
      call.at >= since &&
      call.profileArgs[0] === "list-sessions" &&
      call.profileArgs[2] === LIVENESS_FORMAT,
  );

const sharedAsked = (id: string) =>
  sharedCalls.filter(
    (call) =>
      /^(sessionLiveness|attach|listSessions|sessionExists|kill|stopSessionExact):/.test(call) &&
      call.includes(sessionName(id)),
  );

type Opened = { id: string; userId: string; uid: number; attach: SpawnCall };

/**
 * A person with a mapping, one recorded brokered session with its binding,
 * a proven own tmux server that lists it, and the session attached through
 * the restore a GET /api/terminals of that person runs (slice I7).
 */
async function openSession(
  name: string,
  uid: number,
  // A second session of a person opened before: that person's id and the
  // session's number.
  more?: { userId: string; n: number },
): Promise<Opened> {
  const userId =
    more?.userId ??
    createInvitedUser(db, {
      provider: "cloudflare_access",
      issuer: TEAM,
      subject: `${name}-sub`,
      role: "member",
    }).user.id;
  if (!more) {
    standInAccounts.set(`dk-ae-${name}`, { uid, gid: uid });
    createOsMapping(db, {
      userId,
      osUsername: `dk-ae-${name}`,
      osUid: uid,
      osGid: uid,
      createdBy: "test",
    });
  }
  const id = `ae-${name}-${more?.n ?? 1}`;
  recordTerminalSession(db, {
    id,
    actorUserId: userId,
    cwd: workDir,
    status: "active",
    execKind: "brokered",
    osUid: uid,
  });
  const created = NOW - 100;
  const ok = recordBrokeredSessionBinding(db, {
    terminalId: id,
    userId,
    osUsername: `dk-ae-${name}`,
    osUid: uid,
    osGid: uid,
    mappingUpdatedAt: getOsMappingVersion(db, userId)!,
    tmuxSessionName: sessionName(id),
    tmuxSessionCreated: created,
    brokerProtocol: 3,
  });
  if (!ok) throw new Error(`binding not written for ${id}`);
  const pid = 5000 + (uid % 1000);
  const known = servers.get(uid);
  if (more && known) {
    known.sessions.set(sessionName(id), created);
  } else {
    servers.set(uid, {
      verify: proven(pid),
      pid,
      // A second session keeps the list non-empty when the test removes the
      // first one (tmux would list nothing on a server with no session).
      sessions: new Map([
        [sessionName(id), created],
        [sessionName(`ae-${name}-other`), created],
      ]),
    });
  }
  const res = await app.fetch(
    new Request("http://deckterm.test/api/terminals", {
      headers: { "cf-access-jwt-assertion": await signJwt(`${name}-sub`) },
    }),
  );
  expect(res.status).toBe(200);
  expect(await until(() => attachSpawnsOf(id).length === 1)).toBe(true);
  const attach = attachSpawnsOf(id)[0];
  expect(attach.uid).toBe(uid);
  expect(status(id)).toBe("active");
  expect(auditRows(id)).toEqual([ADOPTED]);
  return { id, userId, uid, attach };
}

describe("under isolation, a brokered attach client that dies", () => {
  test("while its session lives in the person's own server: the row stays active and the server re-attaches through the adoption decision", async () => {
    const alice = await openSession("alice", 63001);
    const since = Date.now();
    die(alice.attach);

    // The probe went to alice's own server only.
    expect(await until(() => livenessProbes(since).length > 0)).toBe(true);
    expect(livenessProbes(since).map((call) => call.uid)).toEqual([63001]);
    // Re-attached server-side (first retry after about 1 s), as alice.
    expect(await until(() => attachSpawnsOf(alice.id).length === 2, 6000)).toBe(true);
    const again = attachSpawnsOf(alice.id)[1];
    expect(again.uid).toBe(63001);
    expect(again.exited).toBe(false);
    expect(status(alice.id)).toBe("active");
    // The re-attach was judged again by the adoption decision: one more
    // adopted row, nothing ended.
    expect(auditRows(alice.id)).toEqual([ADOPTED, ADOPTED]);
    // Every broker question about alice's session since the exit was asked
    // as alice's own account.
    const aboutAlice = execCalls.filter(
      (c) => c.at >= since && c.session === sessionName(alice.id),
    );
    expect(aboutAlice.length).toBeGreaterThan(0);
    expect(new Set(aboutAlice.map((c) => c.uid))).toEqual(new Set([63001]));
    expect(verifyCalls.some((c) => c.at >= since && c.uid === 63001)).toBe(true);
    expect(sharedAsked(alice.id)).toEqual([]);
  }, 15_000);

  test("when the person's own server proves the session gone: the row ends, nothing re-attaches, and another person's row is untouched", async () => {
    const bob = await openSession("bob", 63002);
    const carol = await openSession("carol", 63003);
    servers.get(63002)!.sessions.delete(sessionName(bob.id));
    const since = Date.now();
    die(bob.attach);

    expect(await until(() => status(bob.id) === "ended")).toBe(true);
    expect(livenessProbes(since).map((call) => call.uid)).toEqual([63002]);
    // An attach exit is not an adoption decision: no audit row of its own.
    expect(auditRows(bob.id)).toEqual([ADOPTED]);
    await Bun.sleep(1500);
    expect(attachSpawnsOf(bob.id)).toHaveLength(1);
    expect(status(carol.id)).toBe("active");
    expect(carol.attach.exited).toBe(false);
    expect(sharedAsked(bob.id)).toEqual([]);
  }, 15_000);

  test("when the person's server scope is stopped (proof of absence): the row ends", async () => {
    const dora = await openSession("dora", 63004);
    servers.get(63004)!.verify = {
      ...proven(0),
      scopeActive: false,
      serverProven: null,
      listenerPid: null,
    };
    const since = Date.now();
    die(dora.attach);

    expect(await until(() => status(dora.id) === "ended")).toBe(true);
    expect(verifyCalls.some((c) => c.at >= since && c.uid === 63004)).toBe(true);
    // A stopped scope is the answer: no session list is asked for.
    expect(livenessProbes(since)).toEqual([]);
    await Bun.sleep(1500);
    expect(attachSpawnsOf(dora.id)).toHaveLength(1);
    expect(sharedAsked(dora.id)).toEqual([]);
  }, 15_000);

  test("when the broker gives no answer: the row stays active, the server keeps trying, and re-attaches once the server is proven again", async () => {
    const erin = await openSession("erin", 63005);
    servers.get(63005)!.verify = null;
    const since = Date.now();
    die(erin.attach);

    expect(await until(() => verifyCalls.some((c) => c.at >= since && c.uid === 63005))).toBe(
      true,
    );
    // The first retry (after about 1 s) asks again and still gets no answer.
    // (Only the retry asks in this window; the probe and the pipe check of
    // the dead attach asked right at the exit.)
    await Bun.sleep(1600);
    expect(
      verifyCalls.filter((c) => c.at >= since + 500 && c.uid === 63005).length,
    ).toBeGreaterThanOrEqual(1);
    expect(status(erin.id)).toBe("active");
    expect(auditRows(erin.id)).toEqual([ADOPTED]);
    expect(attachSpawnsOf(erin.id)).toHaveLength(1);

    // The next retry (5 s later) finds the server proven and re-attaches.
    servers.get(63005)!.verify = proven(servers.get(63005)!.pid);
    expect(await until(() => attachSpawnsOf(erin.id).length === 2, 9000)).toBe(true);
    expect(attachSpawnsOf(erin.id)[1].uid).toBe(63005);
    expect(status(erin.id)).toBe("active");
    expect(auditRows(erin.id)).toEqual([ADOPTED, ADOPTED]);
    expect(sharedAsked(erin.id)).toEqual([]);
  }, 20_000);

  test("of a person disabled meanwhile: the session lives, but the re-attach's adoption decision revokes the row and stops that person's scope", async () => {
    const finn = await openSession("finn", 63006);
    const since = Date.now();
    die(finn.attach);
    // Disabled before the re-attach runs (the person record only: the route's
    // own revocation is not what this case is about).
    setUserDisabled(db, { userId: finn.userId, disabled: true });

    expect(await until(() => status(finn.id) === "ended", 6000)).toBe(true);
    expect(livenessProbes(since).map((call) => call.uid)).toEqual([63006]);
    expect(auditRows(finn.id)).toEqual([
      ADOPTED,
      ["terminal.revoked", "allow", "isolation_reconcile_user_disabled"],
    ]);
    expect(killCalls).toContainEqual({ tmuxServerUid: 63006 });
    expect(killCalls).not.toContainEqual({ tmuxServerUid: 63001 });
    expect(attachSpawnsOf(finn.id)).toHaveLength(1);
    expect(sharedAsked(finn.id)).toEqual([]);
  }, 15_000);
});

/** PATCH /api/users/:id as the owner: a disable runs the revocation. */
async function setDisabledByOwner(userId: string, disabled: boolean): Promise<void> {
  const res = await app.fetch(
    new Request(`http://deckterm.test/api/users/${userId}`, {
      method: "PATCH",
      headers: {
        "content-type": "application/json",
        "cf-access-jwt-assertion": await signJwt(ownerSub),
      },
      body: JSON.stringify({ disabled }),
    }),
  );
  expect(res.status).toBe(200);
}

function userAudit(userId: string): Array<[string, string, string]> {
  return (
    db
      .query(
        "SELECT action, decision, reason FROM audit_events WHERE resource_type = 'user' AND resource_id = ? ORDER BY rowid",
      )
      .all(userId) as Array<{ action: string; decision: string; reason: string }>
  ).map((r) => [r.action, r.decision, r.reason]);
}

const scopeKey = (uid: number) => JSON.stringify({ tmuxServerUid: uid });

// Round 2 of the slice: revocation removes a live brokered handle but keeps
// its row until the stop of the person's tmux server is proven (hardening
// H1-3). The attach client it kills exits, and that exit (fired here by the
// mocked kill, as the real process does) must not end the row on its own.
describe("a revocation that kills a brokered attach client", () => {
  test("whose scope stop fails: the exit does not end the row; a later revocation whose stop succeeds ends it with its terminal.revoked row", async () => {
    const ivan = await openSession("ivan", 63009);
    killAnswers.set(scopeKey(63009), 71);
    await setDisabledByOwner(ivan.userId, true);
    expect(await until(() => ivan.attach.exited)).toBe(true);
    // Time for the exit's probe and its handling to finish.
    await Bun.sleep(600);

    expect(status(ivan.id)).toBe("active");
    expect(auditRows(ivan.id)).toEqual([ADOPTED]);
    expect(userAudit(ivan.userId)).toContainEqual([
      "tmux_server.stop",
      "deny",
      "scope_stop_failed",
    ]);
    expect(attachSpawnsOf(ivan.id)).toHaveLength(1);

    // The next revocation (the same disable, sent again) is proven.
    killAnswers.delete(scopeKey(63009));
    await setDisabledByOwner(ivan.userId, true);
    expect(status(ivan.id)).toBe("ended");
    expect(auditRows(ivan.id)).toEqual([
      ADOPTED,
      ["terminal.revoked", "allow", "user_disabled"],
    ]);
    expect(attachSpawnsOf(ivan.id)).toHaveLength(1);
  }, 15_000);

  test("whose scope stop succeeds after the exit fired: the row is ended once, by the revocation, with its terminal.revoked row", async () => {
    const jack = await openSession("jack", 63010);
    killAnswers.set(scopeKey(63010), "defer");
    const revocation = setDisabledByOwner(jack.userId, true);
    expect(await until(() => (deferredKills.get(scopeKey(63010))?.length ?? 0) === 1)).toBe(
      true,
    );
    expect(await until(() => jack.attach.exited)).toBe(true);
    await Bun.sleep(600);
    // The exit has been handled; the stop is not proven yet.
    expect(status(jack.id)).toBe("active");

    for (const answer of deferredKills.get(scopeKey(63010))!) answer(0);
    await revocation;
    expect(status(jack.id)).toBe("ended");
    expect(auditRows(jack.id)).toEqual([
      ADOPTED,
      ["terminal.revoked", "allow", "user_disabled"],
    ]);
    expect(userAudit(jack.userId)).toContainEqual([
      "tmux_server.stop",
      "allow",
      "user_disabled",
    ]);
    expect(attachSpawnsOf(jack.id)).toHaveLength(1);
  }, 15_000);

  test("after a detach whose re-attach is still pending: the re-attach's adoption decision revokes again instead of attaching", async () => {
    const lena = await openSession("lena", 63012);
    killAnswers.set(scopeKey(63012), 71);
    // The attach dies while the session lives: a detach, re-attach due in
    // about 1 s. The disable lands before it.
    die(lena.attach);
    expect(await until(() => livenessProbes(0).some((c) => c.uid === 63012))).toBe(true);
    await setDisabledByOwner(lena.userId, true);
    const stopsAfterDisable = killCalls.filter(
      (t) => JSON.stringify(t) === scopeKey(63012),
    ).length;
    expect(status(lena.id)).toBe("active");

    // The retry runs, judges the row (person disabled) and revokes again.
    expect(
      await until(
        () =>
          killCalls.filter((t) => JSON.stringify(t) === scopeKey(63012)).length >
          stopsAfterDisable,
        4000,
      ),
    ).toBe(true);
    expect(attachSpawnsOf(lena.id)).toHaveLength(1);
    expect(status(lena.id)).toBe("active");

    // Once a stop is proven the row ends, and nothing attaches it.
    killAnswers.delete(scopeKey(63012));
    await setDisabledByOwner(lena.userId, true);
    expect(status(lena.id)).toBe("ended");
    await Bun.sleep(300);
    expect(attachSpawnsOf(lena.id)).toHaveLength(1);
  }, 15_000);

  test("unchanged: DELETE of a brokered terminal ends its row when the killed attach client exits", async () => {
    const mona = await openSession("mona", 63013);
    const res = await app.fetch(
      new Request(`http://deckterm.test/api/terminals/${mona.id}`, {
        method: "DELETE",
        headers: { "cf-access-jwt-assertion": await signJwt("mona-sub") },
      }),
    );
    expect(res.status).toBe(200);
    expect(await until(() => mona.attach.exited)).toBe(true);
    await Bun.sleep(600);
    expect(status(mona.id)).toBe("ended");
    expect(attachSpawnsOf(mona.id)).toHaveLength(1);
  }, 15_000);
});

const STOP_FAILED_SENTENCE =
  "This session could not be ended: the server did not get proof that it stopped, so it may still be running. Try again in a moment.";

/** One request as this person; the status and the JSON body. */
async function ask(
  sub: string,
  method: string,
  path: string,
): Promise<{ status: number; body: any }> {
  const res = await app.fetch(
    new Request(`http://deckterm.test${path}`, {
      method,
      headers: { "cf-access-jwt-assertion": await signJwt(sub) },
    }),
  );
  return { status: res.status, body: await res.json() };
}

const killsOf = (id: string) =>
  execCalls.filter(
    (call) => call.profileArgs[0] === "kill-session" && call.session === sessionName(id),
  );

function auditData(id: string, reason: string): Array<Record<string, unknown>> {
  return (
    db
      .query(
        "SELECT data_json FROM audit_events WHERE resource_id = ? AND reason = ? ORDER BY rowid",
      )
      .all(id, reason) as Array<{ data_json: string }>
  ).map((r) => JSON.parse(r.data_json));
}

/** An active brokered row with its binding and its session in the person's own
 *  server, and no terminal in this process (nothing has opened it). */
function lostSession(owner: Opened, name: string, n: number): string {
  const id = `ae-${name}-lost-${n}`;
  const created = NOW - 90;
  recordTerminalSession(db, {
    id,
    actorUserId: owner.userId,
    cwd: workDir,
    status: "active",
    execKind: "brokered",
    osUid: owner.uid,
  });
  const ok = recordBrokeredSessionBinding(db, {
    terminalId: id,
    userId: owner.userId,
    osUsername: `dk-ae-${name}`,
    osUid: owner.uid,
    osGid: owner.uid,
    mappingUpdatedAt: getOsMappingVersion(db, owner.userId)!,
    tmuxSessionName: sessionName(id),
    tmuxSessionCreated: created,
    brokerProtocol: 3,
  });
  if (!ok) throw new Error(`binding not written for ${id}`);
  servers.get(owner.uid)!.sessions.set(sessionName(id), created);
  return id;
}

describe("ending a brokered session", () => {
  test("a stop the person's own server refuses: 503, the row stays active and the terminal stays; the attach client dying meanwhile does not end the row either", async () => {
    const nina = await openSession("nina", 63030);
    killRefused.add(sessionName(nina.id));
    const held = holdExec(
      (call) => call.profileArgs[0] === "kill-session" && call.session === sessionName(nina.id),
    );
    const errors = spyOn(console, "error").mockImplementation(() => {});
    try {
      const end = ask("nina-sub", "DELETE", `/api/terminals/${nina.id}`);
      expect(await until(() => held.waiting.length === 1)).toBe(true);
      // While the stop runs the row is not touched, also when the attach
      // client dies on its own.
      expect(nina.attach.exited).toBe(false);
      die(nina.attach);
      await Bun.sleep(200);
      expect(status(nina.id)).toBe("active");
      for (const release of held.waiting.splice(0)) release();
      expect(await end).toEqual({
        status: 503,
        body: {
          error: "Session not ended",
          reason: "session_stop_failed",
          message: STOP_FAILED_SENTENCE,
          detail: "still_running",
        },
      });
      // The log line keeps the text of the refusal.
      expect(
        errors.mock.calls.some(
          (call) =>
            String(call[0]).startsWith(`[sessions] could not end ${nina.id} (still_running): `) &&
            String(call[0]).includes("refused by this test"),
        ),
      ).toBe(true);
    } finally {
      errors.mockRestore();
    }
    // The session lives, so the dead client was a detach: re-attached.
    expect(await until(() => attachSpawnsOf(nina.id).length === 2, 6000)).toBe(true);
    expect(status(nina.id)).toBe("active");
    expect(auditData(nina.id, "change_failed")).toEqual([
      { detail: "still_running", sessionOwnerId: nina.userId },
    ]);

    killRefused.delete(sessionName(nina.id));
    expect(await ask("nina-sub", "DELETE", `/api/terminals/${nina.id}`)).toEqual({
      status: 200,
      body: { ok: true },
    });
    expect(status(nina.id)).toBe("ended");
    expect(await until(() => attachSpawnsOf(nina.id)[1].exited)).toBe(true);
    await Bun.sleep(300);
    expect(attachSpawnsOf(nina.id)).toHaveLength(2);
    expect(sharedAsked(nina.id)).toEqual([]);
  }, 15_000);

  test("a refused stop of a session that is already gone ends the row", async () => {
    const omar = await openSession("omar", 63031);
    killRefused.add(sessionName(omar.id));
    servers.get(63031)!.sessions.delete(sessionName(omar.id));
    const errors = spyOn(console, "error").mockImplementation(() => {});
    try {
      expect(await ask("omar-sub", "DELETE", `/api/terminals/${omar.id}`)).toEqual({
        status: 200,
        body: { ok: true },
      });
      // Nothing failed, so nothing is logged.
      expect(errors.mock.calls.filter((call) => String(call[0]).includes(omar.id))).toEqual([]);
    } finally {
      errors.mockRestore();
    }
    expect(status(omar.id)).toBe("ended");
    expect(auditData(omar.id, "change_failed")).toEqual([]);
  }, 15_000);

  test("an administrator ends another person's session that has no terminal here: every question goes to that person's own server, and an alive session keeps its row", async () => {
    const paul = await openSession("paul", 63032);
    const lost = lostSession(paul, "paul", 1);
    // The administrator has an account and a proven server of their own, which
    // does not have this session.
    standInAccounts.set("dk-ae-admin", { uid: 63033, gid: 63033 });
    createOsMapping(db, {
      userId: ownerSub,
      osUsername: "dk-ae-admin",
      osUid: 63033,
      osGid: 63033,
      createdBy: "test",
    });
    servers.set(63033, { verify: proven(5933), pid: 5933, sessions: new Map([["admins-own", 1]]) });
    killRefused.add(sessionName(lost));
    const verifiedBefore = verifyCalls.length;

    const refused = await ask(ownerSub, "DELETE", `/api/terminals/${lost}`);
    expect([refused.status, refused.body.reason, refused.body.detail]).toEqual([
      503,
      "session_stop_failed",
      "still_running",
    ]);
    expect(status(lost)).toBe("active");
    const about = () => execCalls.filter((call) => call.session === sessionName(lost));
    expect(about().map((call) => [call.uid, call.profileArgs[0]])).toEqual([
      [63032, "kill-session"],
      [63032, "list-sessions"],
    ]);
    expect(verifyCalls.slice(verifiedBefore).map((call) => call.uid)).toEqual([63032]);

    killRefused.delete(sessionName(lost));
    expect(await ask(ownerSub, "DELETE", `/api/terminals/${lost}`)).toEqual({
      status: 200,
      body: { ok: true },
    });
    expect(status(lost)).toBe("ended");
    expect(new Set(about().map((call) => call.uid))).toEqual(new Set([63032]));
    expect(execCalls.filter((call) => call.uid === 63033)).toEqual([]);
    expect(auditRows(lost)).toEqual([
      ["terminal.end", "allow", "role_end"],
      ["terminal.end", "allow", "change_failed"],
      ["terminal.end", "allow", "role_end"],
    ]);
    expect(sharedAsked(lost)).toEqual([]);
    expect(status(paul.id)).toBe("active");
  }, 15_000);

  test("another person gets on a session that has no terminal here exactly the refusals of that person's open terminal, and neither the row nor its deadline changes", async () => {
    const sara = await openSession("sara", 63036);
    const lost = lostSession(sara, "sara", 1);
    createInvitedUser(db, {
      provider: "cloudflare_access",
      issuer: TEAM,
      subject: "theo-sub",
      role: "member",
    });
    const deadline = new Date(Date.now() + 3_600_000);
    for (const id of [sara.id, lost]) scheduleTerminalSessionTermination(db, id, deadline);
    for (const [who, method, path] of [
      ["theo-sub", "DELETE", ""],
      ["theo-sub", "POST", "/close-later"],
      ["theo-sub", "DELETE", "/close-later"],
      // An administrator may end the session, but not schedule or cancel.
      [ownerSub, "POST", "/close-later"],
      [ownerSub, "DELETE", "/close-later"],
    ] as const) {
      const open = await ask(who, method, `/api/terminals/${sara.id}${path}`);
      const row = await ask(who, method, `/api/terminals/${lost}${path}`);
      expect([who, method, path, row]).toEqual([who, method, path, open]);
      expect([row.status, row.body.reason]).toEqual([403, "foreign_person_terminal"]);
    }
    expect(auditRows(lost)).toEqual(auditRows(sara.id).slice(1));
    for (const id of [sara.id, lost]) {
      expect(getTerminalSession(db, id)).toMatchObject({
        status: "active",
        terminationScheduledAt: deadline.toISOString(),
      });
      expect(killsOf(id)).toEqual([]);
    }
    expect(attachSpawnsOf(lost)).toEqual([]);
  }, 15_000);

  test("the closed-tab timer ends a session that has no terminal here on its person's own server, and leaves a row that a revocation keeps", async () => {
    const ursa = await openSession("ursa", 63037);
    const lost = lostSession(ursa, "ursa", 1);
    expect((await ask("ursa-sub", "POST", `/api/terminals/${lost}/close-later`)).status).toBe(200);
    const { reapScheduledTerminalClosures } = await import("./server");
    const due = Date.now() + 16 * 60_000;
    killRefused.add(sessionName(lost));
    await reapScheduledTerminalClosures(due);
    expect(status(lost)).toBe("active");
    expect(killsOf(lost).map((call) => call.uid)).toEqual([63037]);
    expect(auditData(lost, "change_failed")).toEqual([
      { by: "close-later", detail: "still_running" },
    ]);
    // The person ends it at once; the timer's pause does not hold them back.
    killRefused.delete(sessionName(lost));
    expect((await ask("ursa-sub", "DELETE", `/api/terminals/${lost}`)).status).toBe(200);
    expect(status(lost)).toBe("ended");

    // Disabled, and the stop of the person's programs failed: the row waits
    // for a stop that is proven, whatever that person's tmux server answers.
    scheduleTerminalSessionTermination(db, ursa.id, new Date());
    killAnswers.set(scopeKey(63037), 71);
    await setDisabledByOwner(ursa.userId, true);
    const asked = killsOf(ursa.id).length;
    await reapScheduledTerminalClosures(due);
    expect(status(ursa.id)).toBe("active");
    expect(killsOf(ursa.id)).toHaveLength(asked);
    killAnswers.delete(scopeKey(63037));
    await setDisabledByOwner(ursa.userId, true);
    expect(status(ursa.id)).toBe("ended");
  }, 15_000);

  test("a failed close that is no longer wanted is forgotten by the next look for closed tabs when no terminal belongs to it", async () => {
    const tilda = await openSession("tilda", 63077);
    const lost = lostSession(tilda, "tilda", 1);
    const { reapScheduledTerminalClosures } = await import("./server");
    const due = Date.now() + 16 * 60_000;
    scheduleTerminalSessionTermination(db, lost, new Date());
    killRefused.add(sessionName(lost));
    await reapScheduledTerminalClosures(due);
    expect(auditData(lost, "change_failed")).toHaveLength(1);
    expect((await ask("tilda-sub", "DELETE", `/api/terminals/${lost}/close-later`)).status).toBe(200);
    await reapScheduledTerminalClosures(due);
    // Closed once more: the try that failed before says nothing about this one.
    scheduleTerminalSessionTermination(db, lost, new Date());
    const listed = await ask("tilda-sub", "GET", "/api/terminals");
    const item = listed.body.find((t: { id: string }) => t.id === lost);
    expect(item.sessionStatus).toBe("active");
    expect(item).not.toHaveProperty("endFailed");
    expect(killsOf(lost)).toHaveLength(1);
    killRefused.delete(sessionName(lost));
    expect((await ask("tilda-sub", "DELETE", `/api/terminals/${lost}`)).status).toBe(200);
  }, 15_000);

  test("a row kept because a person's programs are not proven stopped is not ended by an administrator either: nobody is asked about its session, and the disable that is repeated ends it", async () => {
    const yara = await openSession("yara", 63041);
    killAnswers.set(scopeKey(63041), 71);
    await setDisabledByOwner(yara.userId, true);
    expect(await until(() => yara.attach.exited)).toBe(true);
    await Bun.sleep(300);
    expect(status(yara.id)).toBe("active");
    const requests = () => [
      execCalls.filter((call) => call.uid === 63041).length,
      verifyCalls.filter((call) => call.uid === 63041).length,
      killCalls.length,
    ];
    const before = requests();

    // Her own tmux server would answer that the session has ended.
    expect(await ask(ownerSub, "DELETE", `/api/terminals/${yara.id}`)).toEqual({
      status: 503,
      body: {
        error: "Session not ended",
        reason: "session_stop_failed",
        message: STOP_FAILED_SENTENCE,
        detail: "revocation_unproven",
      },
    });
    expect(requests()).toEqual(before);
    expect(status(yara.id)).toBe("active");
    expect(auditData(yara.id, "change_failed")).toEqual([
      { detail: "revocation_unproven", sessionOwnerId: yara.userId },
    ]);
    // It is still kept: the same answer once more.
    const again = await ask(ownerSub, "DELETE", `/api/terminals/${yara.id}`);
    expect([again.status, again.body.detail]).toEqual([503, "revocation_unproven"]);
    expect(requests()).toEqual(before);

    killAnswers.delete(scopeKey(63041));
    await setDisabledByOwner(yara.userId, true);
    expect(status(yara.id)).toBe("ended");
    expect(auditRows(yara.id).at(-1)).toEqual(["terminal.revoked", "allow", "user_disabled"]);
  }, 15_000);

  test("a disabled person's row that no terminal belongs to is held as well, also when nothing in this process remembers the disable", async () => {
    const adam = await openSession("adam", 63043);
    const lost = lostSession(adam, "adam", 1);
    killAnswers.set(scopeKey(63043), 71);
    await setDisabledByOwner(adam.userId, true);
    expect(status(lost)).toBe("active");
    // Disabled in the database only, as after a restart: no stop was tried
    // here and no id was noted.
    const bea = await openSession("bea", 63044);
    const unseen = lostSession(bea, "bea", 1);
    setUserDisabled(db, { userId: bea.userId, disabled: true });

    for (const [id, userId] of [[lost, adam.userId], [unseen, bea.userId]] as const) {
      const before = [execCalls.length, verifyCalls.length, killCalls.length];
      const answer = await ask(ownerSub, "DELETE", `/api/terminals/${id}`);
      expect([answer.status, answer.body.reason, answer.body.detail]).toEqual([
        503,
        "session_stop_failed",
        "revocation_unproven",
      ]);
      expect([execCalls.length, verifyCalls.length, killCalls.length]).toEqual(before);
      expect(status(id)).toBe("active");
      expect(auditData(id, "change_failed")).toEqual([
        { detail: "revocation_unproven", sessionOwnerId: userId },
      ]);
    }

    // The disable, repeated with a stop that is proven, ends them.
    killAnswers.delete(scopeKey(63043));
    for (const { userId } of [adam, bea]) await setDisabledByOwner(userId, true);
    expect([status(lost), status(unseen)]).toEqual(["ended", "ended"]);
  }, 15_000);

  test("a disabled person gets no list of terminals, and nobody is asked about their kept session; enabled again they get the row and it opens", async () => {
    const olle = await openSession("olle", 63084);
    killAnswers.set(scopeKey(63084), 71);
    await setDisabledByOwner(olle.userId, true);
    expect(await until(() => olle.attach.exited)).toBe(true);
    await Bun.sleep(300);
    expect(status(olle.id)).toBe("active");
    const asked = () => [
      execCalls.filter((call) => call.uid === 63084).length,
      verifyCalls.filter((call) => call.uid === 63084).length,
      spawnCalls.filter((call) => call.uid === 63084).length,
      killCalls.length,
    ];
    const audited = () =>
      (db.query("SELECT count(*) AS n FROM audit_events WHERE actor_user_id = ?").get(olle.userId) as { n: number }).n;
    const before = { asked: asked(), audited: audited() };

    const listed = await ask("olle-sub", "GET", "/api/terminals");
    expect(listed).toEqual({
      status: 403,
      body: {
        error: "DeckTerm account disabled",
        message: "The current user is missing the required DeckTerm capability grant.",
        reason: "user_disabled",
        resourceType: "server",
        resourceId: "*",
      },
    });
    // Time for a restore, had one been started. A page asks for the list again
    // and again: all these refusals share one audit row an hour.
    expect((await ask("olle-sub", "GET", "/api/terminals")).status).toBe(403);
    await Bun.sleep(300);
    expect({ asked: asked(), audited: audited() }).toEqual({ asked: before.asked, audited: before.audited + 1 });
    expect(status(olle.id)).toBe("active");
    // The answer a new terminal is refused with.
    expect(await ask("olle-sub", "POST", "/api/terminals")).toEqual(listed);
    // An administrator's list still has the session.
    const everyone = await ask(ownerSub, "GET", "/api/admin/sessions");
    expect(everyone.status).toBe(200);
    expect(everyone.body.sessions.map((s: { id: string }) => s.id)).toContain(olle.id);

    killAnswers.delete(scopeKey(63084));
    await setDisabledByOwner(olle.userId, false);
    const again = await ask("olle-sub", "GET", "/api/terminals");
    expect(again.status).toBe(200);
    expect(again.body.map((t: { id: string }) => t.id)).toEqual([olle.id]);
    expect(await until(() => attachSpawnsOf(olle.id).length === 2)).toBe(true);
    await setDisabledByOwner(olle.userId, true);
    expect(status(olle.id)).toBe("ended");
  }, 15_000);

  test("the closed-tab timer leaves a disabled person's session alone and ends it once the person is enabled again", async () => {
    const cleo = await openSession("cleo", 63045);
    const lost = lostSession(cleo, "cleo", 1);
    const { reapScheduledTerminalClosures } = await import("./server");
    scheduleTerminalSessionTermination(db, lost, new Date());
    killAnswers.set(scopeKey(63045), 71);
    await setDisabledByOwner(cleo.userId, true);

    const before = [execCalls.length, verifyCalls.length, killCalls.length];
    const audited = auditRows(lost);
    const lines: string[] = [];
    const spies = (["log", "warn", "error"] as const).map((method) =>
      spyOn(console, method).mockImplementation((...args: unknown[]) => {
        lines.push(args.map(String).join(" "));
      }),
    );
    try {
      await reapScheduledTerminalClosures(Date.now() + 1_000);
    } finally {
      for (const spy of spies) spy.mockRestore();
    }
    expect(status(lost)).toBe("active");
    expect(getTerminalSession(db, lost)?.terminationScheduledAt).toBeTruthy();
    expect([execCalls.length, verifyCalls.length, killCalls.length]).toEqual(before);
    expect(auditRows(lost)).toEqual(audited);
    expect(lines.filter((line) => line.includes(lost))).toEqual([]);

    // The run above was not a failed try: nothing holds the next one back.
    await setDisabledByOwner(cleo.userId, false);
    await reapScheduledTerminalClosures(Date.now() + 1_000);
    expect(status(lost)).toBe("ended");
    expect(killsOf(lost).map((call) => call.uid)).toEqual([63045]);
  }, 15_000);

  test("a disabled person's row that reads like a session of the shared tmux server is held under isolation, and ended by an administrator without it", async () => {
    const dina = await openSession("dina", 63046);
    const id = "ae-dina-shared";
    recordTerminalSession(db, {
      id,
      actorUserId: dina.userId,
      cwd: workDir,
      status: "active",
      execKind: "legacy",
    });
    endedInSharedServer.add(sessionName(id));
    setUserDisabled(db, { userId: dina.userId, disabled: true });
    const held = await ask(ownerSub, "DELETE", `/api/terminals/${id}`);
    expect([held.status, held.body.detail]).toEqual([503, "revocation_unproven"]);
    expect(sharedAsked(id)).toEqual([]);
    expect(status(id)).toBe("active");

    process.env.DECKTERM_OS_ISOLATION = "0";
    try {
      expect(await ask(ownerSub, "DELETE", `/api/terminals/${id}`)).toEqual({
        status: 200,
        body: { ok: true },
      });
    } finally {
      process.env.DECKTERM_OS_ISOLATION = "1";
    }
    expect(status(id)).toBe("ended");
    expect(sharedAsked(id)).toEqual([`stopSessionExact:${sessionName(id)}`]);
  }, 15_000);

  test("the row of an open terminal that is written late names the account it runs as", async () => {
    const enzo = await openSession("enzo", 63047);
    for (const [method, path] of [
      ["POST", `/api/terminals/${enzo.id}/close-later`],
      ["GET", "/api/terminals"],
    ] as const) {
      db.query("DELETE FROM terminal_sessions WHERE id = ?").run(enzo.id);
      expect([path, (await ask("enzo-sub", method, path)).status]).toEqual([path, 200]);
      expect(getTerminalSession(db, enzo.id)).toMatchObject({
        actorUserId: enzo.userId,
        cwd: workDir,
        status: "active",
        execKind: "brokered",
        osUid: 63047,
      });
    }
    expect((await ask("enzo-sub", "DELETE", `/api/terminals/${enzo.id}`)).status).toBe(200);
    expect(sharedAsked(enzo.id)).toEqual([]);
  }, 15_000);

  test("an End whose stop is still running when the person is disabled does not end the row, which is kept from then on", async () => {
    const zoe = await openSession("zoe", 63042);
    const held = holdExec(
      (call) => call.profileArgs[0] === "kill-session" && call.session === sessionName(zoe.id),
    );
    const end = ask("zoe-sub", "DELETE", `/api/terminals/${zoe.id}`);
    expect(await until(() => held.waiting.length === 1)).toBe(true);
    killAnswers.set(scopeKey(63042), 71);
    await setDisabledByOwner(zoe.userId, true);
    expect(status(zoe.id)).toBe("active");

    // The stop now answers that it is done.
    for (const release of held.waiting.splice(0)) release();
    const answer = await end;
    expect([answer.status, answer.body.reason, answer.body.detail]).toEqual([
      503,
      "session_stop_failed",
      "revocation_unproven",
    ]);
    await Bun.sleep(300);
    expect(status(zoe.id)).toBe("active");
    // Still kept, and nothing is asked about it any more.
    const kills = killsOf(zoe.id).length;
    const again = await ask(ownerSub, "DELETE", `/api/terminals/${zoe.id}`);
    expect([again.status, again.body.detail]).toEqual([503, "revocation_unproven"]);
    expect(killsOf(zoe.id)).toHaveLength(kills);

    killAnswers.delete(scopeKey(63042));
    await setDisabledByOwner(zoe.userId, true);
    expect(status(zoe.id)).toBe("ended");
    expect(auditRows(zoe.id).at(-1)).toEqual(["terminal.revoked", "allow", "user_disabled"]);
  }, 15_000);

  test("a session whose account is not the person's linked one now is not ended and nobody is asked", async () => {
    const quin = await openSession("quin", 63034);
    const lost = lostSession(quin, "quin", 1);
    db.query("UPDATE terminal_sessions SET os_uid = 63999 WHERE id = ?").run(lost);
    const answer = await ask("quin-sub", "DELETE", `/api/terminals/${lost}`);
    expect([answer.status, answer.body.detail]).toEqual([503, "account_unavailable"]);
    expect(status(lost)).toBe("active");
    expect(killsOf(lost)).toEqual([]);
    expect(sharedAsked(lost)).toEqual([]);
  }, 15_000);

  /** An End of this person's open session, held at its stop. */
  async function endHeldAtItsStop(name: string, uid: number) {
    const person = await openSession(name, uid);
    const held = holdExec(
      (call) => call.profileArgs[0] === "kill-session" && call.session === sessionName(person.id),
    );
    const end = ask(`${name}-sub`, "DELETE", `/api/terminals/${person.id}`);
    expect(await until(() => held.waiting.length === 1)).toBe(true);
    return {
      person,
      answer: async () => {
        for (const release of held.waiting.splice(0)) release();
        return end;
      },
    };
  }

  const suspendByOwner = async (userId: string) => {
    const res = await app.fetch(
      new Request(`http://deckterm.test/api/os-mappings/${userId}/suspend`, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "cf-access-jwt-assertion": await signJwt(ownerSub),
        },
        body: JSON.stringify({ reason: "test" }),
      }),
    );
    expect(res.status).toBe(200);
  };

  for (const [name, uid, refused] of [
    ["mila", 63071, true],
    ["noel", 63072, false],
  ] as const) {
    test(`a link that is suspended while the stop runs: the row stays and nobody is asked as that account any more, when the stop ${refused ? "fails" : "is answered as done"}`, async () => {
      const { person, answer } = await endHeldAtItsStop(name, uid);
      if (refused) {
        // The account's own server would answer that the session is gone.
        killRefused.add(sessionName(person.id));
        servers.get(uid)!.sessions.delete(sessionName(person.id));
      }
      suspendOsMapping(db, { userId: person.userId, reason: "test" });
      const asked = verifyCalls.filter((call) => call.uid === uid).length;
      const since = Date.now();
      const { status: code, body } = await answer();
      expect([name, code, body.reason, body.detail]).toEqual([
        name,
        503,
        "session_stop_failed",
        "account_unavailable",
      ]);
      expect(verifyCalls.filter((call) => call.uid === uid)).toHaveLength(asked);
      expect(livenessProbes(since).filter((call) => call.uid === uid)).toEqual([]);
      expect(status(person.id)).toBe("active");
      expect(person.attach.exited).toBe(false);
      expect(auditData(person.id, "change_failed")).toEqual([
        { detail: "account_unavailable", sessionOwnerId: person.userId },
      ]);

      killRefused.delete(sessionName(person.id));
      reactivateOsMapping(db, { userId: person.userId });
      expect((await ask(`${name}-sub`, "DELETE", `/api/terminals/${person.id}`)).status).toBe(200);
      expect(status(person.id)).toBe("ended");
    }, 15_000);
  }

  test("a suspension while the stop runs decides about the row: kept while its own stop is not proven, else ended by it", async () => {
    const kept = await endHeldAtItsStop("oona", 63073);
    killRefused.add(sessionName(kept.person.id));
    killAnswers.set(scopeKey(63073), 71);
    await suspendByOwner(kept.person.userId);
    const refused = await kept.answer();
    expect([refused.status, refused.body.detail]).toEqual([503, "revocation_unproven"]);
    expect(status(kept.person.id)).toBe("active");

    const ended = await endHeldAtItsStop("pia", 63074);
    killRefused.add(sessionName(ended.person.id));
    await suspendByOwner(ended.person.userId);
    expect(status(ended.person.id)).toBe("ended");
    expect(await ended.answer()).toEqual({ status: 200, body: { ok: true } });
    expect(auditData(ended.person.id, "change_failed")).toEqual([]);

    killAnswers.delete(scopeKey(63073));
    await suspendByOwner(kept.person.userId);
    expect(status(kept.person.id)).toBe("ended");
  }, 15_000);

  test("an end of a disabled person's session does not wait for a restore first: an End answers what holds the row, and the timer does not count a failed try", async () => {
    const { reapScheduledTerminalClosures, setSessionEndSeamsForTests } = await import("./server");
    const remy = await openSession("remy", 63075);
    const lost = lostSession(remy, "remy", 1);
    const restore = holdExec(
      (call) => call.profileArgs[0] === "capture-pane" && call.session === sessionName(lost),
    );
    const list = ask("remy-sub", "GET", "/api/terminals");
    expect(await until(() => restore.waiting.length === 1)).toBe(true);
    scheduleTerminalSessionTermination(db, lost, new Date());
    setUserDisabled(db, { userId: remy.userId, disabled: true });
    setSessionEndSeamsForTests({ waitAheadMs: 50 });
    try {
      await reapScheduledTerminalClosures(Date.now() + 1_000);
      expect(auditData(lost, "change_failed")).toEqual([]);
      const answer = await ask(ownerSub, "DELETE", `/api/terminals/${lost}`);
      expect([answer.status, answer.body.reason, answer.body.detail]).toEqual([
        503,
        "session_stop_failed",
        "revocation_unproven",
      ]);
    } finally {
      setSessionEndSeamsForTests();
      for (const release of restore.waiting.splice(0)) release();
      await list;
    }
    expect(killsOf(lost)).toEqual([]);
    await setDisabledByOwner(remy.userId, true);
    expect(status(lost)).toBe("ended");
  }, 15_000);

  test("an exit listener that throws, and whose log line fails as well, does not turn the end of a session without a terminal into a failed one", async () => {
    const sven = await openSession("sven", 63076);
    const lost = lostSession(sven, "sven", 1);
    exitListenerFails.add(lost);
    const lines: string[] = [];
    const errors = spyOn(console, "error").mockImplementation((...args: unknown[]) => {
      lines.push(String(args[0]));
      if (lines.at(-1)!.includes("an exit listener failed")) throw new Error("no log");
    });
    try {
      expect(await ask("sven-sub", "DELETE", `/api/terminals/${lost}`)).toEqual({
        status: 200,
        body: { ok: true },
      });
    } finally {
      errors.mockRestore();
    }
    expect(lines.some((line) => line.includes("an exit listener failed"))).toBe(true);
    expect(status(lost)).toBe("ended");
    expect(auditData(lost, "change_failed")).toEqual([]);
  }, 15_000);

  test("while an end runs nothing brings the session back, and an end waits for a restore that is under way", async () => {
    const rita = await openSession("rita", 63035);
    const lost = lostSession(rita, "rita", 1);
    const held = holdExec(
      (call) => call.profileArgs[0] === "kill-session" && call.session === sessionName(lost),
    );
    const end = ask("rita-sub", "DELETE", `/api/terminals/${lost}`);
    expect(await until(() => held.waiting.length === 1)).toBe(true);
    const listed = await ask("rita-sub", "GET", "/api/terminals");
    const item = listed.body.find((t: { id: string }) => t.id === lost);
    expect([item.status, item.sessionStatus]).toEqual(["detached", "active"]);
    expect(attachSpawnsOf(lost)).toEqual([]);
    for (const release of held.waiting.splice(0)) release();
    expect((await end).status).toBe(200);
    expect(status(lost)).toBe("ended");

    // The other way round: the restore is held at its pane capture.
    const second = lostSession(rita, "rita", 2);
    const restore = holdExec(
      (call) => call.profileArgs[0] === "capture-pane" && call.session === sessionName(second),
    );
    const list = ask("rita-sub", "GET", "/api/terminals");
    expect(await until(() => restore.waiting.length === 1)).toBe(true);
    const late = ask("rita-sub", "DELETE", `/api/terminals/${second}`);
    await Bun.sleep(200);
    expect(killsOf(second)).toEqual([]);
    for (const release of restore.waiting.splice(0)) release();
    expect((await late).status).toBe(200);
    await list;
    expect(status(second)).toBe("ended");
    expect(killsOf(second)).toHaveLength(1);
    // What the restore attached was taken down with it.
    expect(attachSpawnsOf(second)).toHaveLength(1);
    expect(await until(() => attachSpawnsOf(second)[0].exited)).toBe(true);
  }, 15_000);
});

describe("a linked view of a brokered session", () => {
  /** A linked view whose source was closed; its own attach client. */
  async function lastView(name: string, uid: number) {
    const source = await openSession(name, uid);
    const opened = await ask(`${name}-sub`, "POST", `/api/terminals/${source.id}/linked-view`);
    expect([opened.status, status(opened.body.id)]).toEqual([200, "active"]);
    const attach = attachSpawnsOf(source.id)[1];
    expect(await ask(`${name}-sub`, "DELETE", `/api/terminals/${source.id}`)).toEqual({
      status: 200,
      body: { ok: true, sessionKept: true },
    });
    expect(killsOf(source.id)).toEqual([]);
    return { source, view: opened.body.id as string, attach };
  }

  test("it is recorded with the session it shows; when the attach client of the last one dies, the session is stopped in the person's own server, then the row ends", async () => {
    const { source, view, attach } = await lastView("vega", 63090);
    expect(getLinkedViewRecord(db, view)).toMatchObject({
      sourceTerminalId: source.id,
      tmuxSessionName: sessionName(source.id),
    });
    expect(getTerminalSession(db, view)).toMatchObject({ execKind: "brokered", osUid: 63090 });

    die(attach);
    expect(await until(() => status(view) === "ended")).toBe(true);
    expect(killsOf(source.id).map((call) => call.uid)).toEqual([63090]);
    expect(sharedAsked(source.id)).toEqual([]);
  }, 15_000);

  test("a refused stop keeps the row of the last one active, and an End repeats the stop", async () => {
    const { source, view, attach } = await lastView("wade", 63091);
    killRefused.add(sessionName(source.id));
    const errors = spyOn(console, "error").mockImplementation(() => {});
    try {
      die(attach);
      expect(await until(() => auditData(view, "change_failed").length === 1)).toBe(true);
      expect(auditData(view, "change_failed")).toEqual([
        { by: "linked-view", detail: "still_running" },
      ]);
    } finally {
      errors.mockRestore();
    }
    expect(status(view)).toBe("active");
    killRefused.delete(sessionName(source.id));
    expect(await ask("wade-sub", "DELETE", `/api/terminals/${view}`)).toEqual({
      status: 200,
      body: { ok: true },
    });
    expect(status(view)).toBe("ended");
    expect(killsOf(source.id).map((call) => call.uid)).toEqual([63091, 63091]);
    expect(sharedAsked(source.id)).toEqual([]);
  }, 15_000);
});

const scopeStops = (uid: number) =>
  killCalls.filter((t) => JSON.stringify(t) === scopeKey(uid)).length;
const scopeStopFailedRows = (userId: string) =>
  userAudit(userId).filter(([, , reason]) => reason === "scope_stop_failed").length;

describe("a judging that takes a person's access away", () => {
  const suspendRoute = async (userId: string) =>
    (
      await app.fetch(
        new Request(`http://deckterm.test/api/os-mappings/${userId}/suspend`, {
          method: "POST",
          headers: {
            "content-type": "application/json",
            "cf-access-jwt-assertion": await signJwt(ownerSub),
          },
          body: JSON.stringify({ reason: "test" }),
        }),
      )
    ).status;

  test("sessions without a terminal of a person whose link was suspended: the first list revokes once for all of them, and while they are kept nothing is asked again", async () => {
    const yana = await openSession("yana", 63093);
    const lost = [1, 2, 3].map((n) => lostSession(yana, "yana", n));
    killAnswers.set(scopeKey(63093), 71);
    const errors = spyOn(console, "error").mockImplementation(() => {});
    try {
      // As after a server that stopped in the middle of the suspend.
      suspendOsMapping(db, { userId: yana.userId, reason: "test" });
      for (let n = 0; n < 3; n++) {
        expect((await ask("yana-sub", "GET", "/api/terminals")).status).toBe(200);
        await Bun.sleep(100);
        expect([n, scopeStops(63093), scopeStopFailedRows(yana.userId)]).toEqual([n, 1, 1]);
      }
      expect(lost.map((id) => status(id))).toEqual(["active", "active", "active"]);
    } finally {
      errors.mockRestore();
      killAnswers.delete(scopeKey(63093));
    }
    // The administrator's request tries again.
    expect(await suspendRoute(yana.userId)).toBe(200);
    expect(scopeStops(63093)).toBe(2);
    expect(lost.map((id) => status(id))).toEqual(["ended", "ended", "ended"]);
  }, 15_000);

  test("lists asked for in a row after an administrator suspended the person's link stop nothing again for a session the suspend kept, and once in all for one that had no terminal", async () => {
    // The stops that three lists may add to the suspend's own. A session whose
    // terminal the suspend took away is kept by the suspend itself: none. One
    // that had no terminal here is judged by the first list, which revokes
    // once and keeps it: one, however many lists follow.
    for (const { name, uid, withLost, added } of [
      { name: "yoko", uid: 63097, withLost: false, added: 0 },
      { name: "yuma", uid: 63098, withLost: true, added: 1 },
    ]) {
      const person = await openSession(name, uid);
      const ids = [person.id, ...(withLost ? [lostSession(person, name, 1)] : [])].sort();
      const counts = () => [scopeStops(uid), scopeStopFailedRows(person.userId)];
      killAnswers.set(scopeKey(uid), 71);
      const errors = spyOn(console, "error").mockImplementation(() => {});
      try {
        expect(await suspendRoute(person.userId)).toBe(200);
        expect(counts()).toEqual([1, 1]);
        for (let n = 1; n <= 3; n++) {
          const list = await ask(`${name}-sub`, "GET", "/api/terminals");
          expect(list.status).toBe(200);
          const rows = list.body as Array<{ id: string; status: string; stale?: boolean }>;
          // Not stale: the answer waited for the whole restore attempt, so a
          // stop that this list started has been counted by now.
          expect(
            rows.map((row) => [row.id, row.status, row.stale ?? false]).sort(),
          ).toEqual(ids.map((id) => [id, "detached", false]));
          expect([name, n, ...counts()]).toEqual([name, n, 1 + added, 1 + added]);
        }
        expect(ids.map((id) => status(id))).toEqual(ids.map(() => "active"));
      } finally {
        errors.mockRestore();
        killAnswers.delete(scopeKey(uid));
      }
    }
  }, 15_000);

  test("one that waited for the account's lock stops nothing when the person has their access back by then; an administrator's request stops all the same", async () => {
    const yves = await openSession("yves", 63094);
    // A session without a binding: its stop holds the account's lock.
    const unbound = "ae-yves-unbound";
    recordTerminalSession(db, {
      id: unbound,
      actorUserId: yves.userId,
      cwd: workDir,
      status: "active",
      execKind: "brokered",
      osUid: 63094,
    });
    const held = holdExec(
      (call) => call.profileArgs[0] === "kill-session" && call.session === sessionName(unbound),
    );
    const list = ask("yves-sub", "GET", "/api/terminals");
    expect(await until(() => held.waiting.length === 1)).toBe(true);
    const lost = lostSession(yves, "yves", 1);
    suspendOsMapping(db, { userId: yves.userId, reason: "test" });
    const judged = ask("yves-sub", "GET", "/api/terminals");
    await Bun.sleep(300);
    expect(scopeStops(63094)).toBe(0);
    reactivateOsMapping(db, { userId: yves.userId });
    for (const release of held.waiting.splice(0)) release();
    await Promise.all([list, judged]);
    await Bun.sleep(300);
    expect(scopeStops(63094)).toBe(0);
    expect(status(lost)).toBe("active");
    expect(status(yves.id)).toBe("active");
    expect(yves.attach.exited).toBe(false);
    expect(auditRows(lost).filter(([action]) => action === "terminal.revoked")).toEqual([]);

    // The same wait, but asked for by an administrator.
    const again = "ae-yves-unbound-2";
    recordTerminalSession(db, {
      id: again,
      actorUserId: yves.userId,
      cwd: workDir,
      status: "active",
      execKind: "brokered",
      osUid: 63094,
    });
    const heldAgain = holdExec(
      (call) => call.profileArgs[0] === "kill-session" && call.session === sessionName(again),
    );
    const second = ask("yves-sub", "GET", "/api/terminals");
    expect(await until(() => heldAgain.waiting.length === 1)).toBe(true);
    const request = suspendRoute(yves.userId);
    await Bun.sleep(300);
    expect(scopeStops(63094)).toBe(0);
    reactivateOsMapping(db, { userId: yves.userId });
    for (const release of heldAgain.waiting.splice(0)) release();
    expect(await request).toBe(200);
    await second;
    expect(scopeStops(63094)).toBe(1);
    expect(status(again)).toBe("ended");
  }, 15_000);
});

describe("a linked view whose person loses their access while its client starts", () => {
  for (const [what, name, uid, path, body, reason] of [
    ["suspended", "yuri", 63095, "suspend", { reason: "test" }, "os_mapping_postcheck"],
    ["disabled", "yola", 63096, "disable", { disabled: true }, "user_disabled_postcheck"],
  ] as const) {
    test(`${what}: the view is refused as a new terminal is, and nothing of it stays`, async () => {
      const source = await openSession(name, uid);
      const held = holdExec(
        (call) => call.profileArgs[0] === "resize-window" && call.session === sessionName(source.id),
      );
      const opened = ask(`${name}-sub`, "POST", `/api/terminals/${source.id}/linked-view`);
      expect(await until(() => held.waiting.length === 1)).toBe(true);
      const taken = await app.fetch(
        new Request(
          path === "suspend"
            ? `http://deckterm.test/api/os-mappings/${source.userId}/suspend`
            : `http://deckterm.test/api/users/${source.userId}`,
          {
            method: path === "suspend" ? "POST" : "PATCH",
            headers: {
              "content-type": "application/json",
              "cf-access-jwt-assertion": await signJwt(ownerSub),
            },
            body: JSON.stringify(body),
          },
        ),
      );
      expect(taken.status).toBe(200);
      for (const release of held.waiting.splice(0)) release();
      const answer = await opened;
      expect([answer.status, answer.body.reason]).toEqual([403, reason]);

      const attach = attachSpawnsOf(source.id)[1];
      if (attach) expect(await until(() => attach.exited)).toBe(true);
      await Bun.sleep(100);
      expect(
        db.query("SELECT id, status FROM terminal_sessions WHERE actor_user_id = ?").all(source.userId),
      ).toEqual([{ id: source.id, status: "ended" }]);
      expect(
        db.query("SELECT * FROM terminal_linked_views WHERE source_terminal_id = ?").all(source.id),
      ).toEqual([]);
      const refused = db
        .query("SELECT decision FROM audit_events WHERE action = 'terminal.create' AND reason = ? AND actor_user_id = ?")
        .all(reason, source.userId);
      expect(refused).toEqual([{ decision: "deny" }]);
    }, 15_000);
  }
});

// Round 3 of the slice: the fixes after the independent review.
describe("after the review", () => {
  test("a re-attach refused while the revocation's stop keeps failing is bounded by the policy (three attempts), not retried every second", async () => {
    // Short delays for this case: 500 ms, then 200 ms, then 300 ms.
    testReattachBackoff = [500, 200, 300];
    try {
      const sami = await openSession("sami", 63014);
      killAnswers.set(scopeKey(63014), 71);
      const since = Date.now();
      die(sami.attach);
      expect(await until(() => livenessProbes(since).some((c) => c.uid === 63014))).toBe(true);
      // Disabled before the first retry fires; this revocation's stop fails.
      await setDisabledByOwner(sami.userId, true);
      expect(scopeStops(63014)).toBe(1);

      // The first retry judges the row and revokes once more; that keeps the
      // row, so the other retries ask nobody. Then the policy stops.
      await Bun.sleep(3000);
      expect(scopeStops(63014)).toBe(2);
      expect(scopeStopFailedRows(sami.userId)).toBe(2);
      await Bun.sleep(1500);
      expect(scopeStops(63014)).toBe(2);
      expect(scopeStopFailedRows(sami.userId)).toBe(2);
      expect(status(sami.id)).toBe("active");
      expect(attachSpawnsOf(sami.id)).toHaveLength(1);
    } finally {
      testReattachBackoff = null;
    }
  }, 15_000);

  test("a superseded handle whose probe answers late does not end the row or cancel the newer handle's re-attach", async () => {
    const rosa = await openSession("rosa", 63015);
    killAnswers.set(scopeKey(63015), 71);
    // The probe of the attach client the revocation kills (handle A) is held.
    deferNextVerify.set(63015, 1);
    await setDisabledByOwner(rosa.userId, true);
    expect(await until(() => (deferredVerify.get(63015)?.length ?? 0) === 1)).toBe(true);
    expect(status(rosa.id)).toBe("active");

    // Enabled again; the row is restored as handle B.
    killAnswers.delete(scopeKey(63015));
    await setDisabledByOwner(rosa.userId, false);
    const res = await app.fetch(
      new Request("http://deckterm.test/api/terminals", {
        headers: { "cf-access-jwt-assertion": await signJwt("rosa-sub") },
      }),
    );
    expect(res.status).toBe(200);
    expect(await until(() => attachSpawnsOf(rosa.id).length === 2)).toBe(true);

    // B's attach dies while the session lives: B detaches, its retry is due.
    const since = Date.now();
    die(attachSpawnsOf(rosa.id)[1]);
    expect(await until(() => livenessProbes(since).some((c) => c.uid === 63015))).toBe(true);
    await Bun.sleep(100);

    // Now A's probe answers, with the slot empty.
    for (const answer of deferredVerify.get(63015)!.splice(0)) {
      answer(proven(servers.get(63015)!.pid));
    }
    await Bun.sleep(200);
    expect(status(rosa.id)).toBe("active");
    // B's retry still runs and re-attaches.
    expect(await until(() => attachSpawnsOf(rosa.id).length === 3, 4000)).toBe(true);
    expect(status(rosa.id)).toBe("active");
  }, 15_000);

  test("every brokered row of a revocation is kept from the start: a second terminal that exits by itself meanwhile is not ended before the stop is proven", async () => {
    const tA = await openSession("tara", 63016);
    const tB = await openSession("tara", 63016, { userId: tA.userId, n: 2 });
    killAnswers.set(scopeKey(63016), 71);
    // The revocation's cleanup of terminal A is held at its kill-session.
    const held = holdExec(
      (call) => call.profileArgs[0] === "kill-session" && call.session === sessionName(tA.id),
    );
    const revocation = setDisabledByOwner(tA.userId, true);
    expect(await until(() => held.waiting.length === 1)).toBe(true);

    // Meanwhile B exits by itself, and its own server proves it gone.
    servers.get(63016)!.sessions.delete(sessionName(tB.id));
    const since = Date.now();
    die(tB.attach);
    expect(await until(() => livenessProbes(since).some((c) => c.uid === 63016))).toBe(true);
    await Bun.sleep(300);
    expect(status(tB.id)).toBe("active");

    // The cleanup goes on; the stop fails: both rows stay active.
    for (const release of held.waiting.splice(0)) release();
    await revocation;
    expect(status(tA.id)).toBe("active");
    expect(status(tB.id)).toBe("active");

    // A later revocation with a proven stop ends both, each with its row.
    killAnswers.delete(scopeKey(63016));
    await setDisabledByOwner(tA.userId, true);
    for (const t of [tA, tB]) {
      expect(status(t.id)).toBe("ended");
      expect(auditRows(t.id)).toEqual([
        ADOPTED,
        ["terminal.revoked", "allow", "user_disabled"],
      ]);
    }
  }, 15_000);

  test("a restore stalled at its pane reads while a revocation gives up waiting attaches nothing", async () => {
    const uma = await openSession("uma", 63017);
    const since = Date.now();
    die(uma.attach);
    expect(await until(() => livenessProbes(since).some((c) => c.uid === 63017))).toBe(true);
    // The retry (about 1 s later) is adopted, counts its create, and stalls
    // at the pane capture.
    const held = holdExec(
      (call) =>
        call.profileArgs[0] === "capture-pane" &&
        call.profileArgs.includes("-S") &&
        call.session === sessionName(uma.id),
    );
    expect(await until(() => held.waiting.length === 1, 4000)).toBe(true);

    // The disable waits for that create (10 s), gives up, and its stop fails.
    killAnswers.set(scopeKey(63017), 71);
    await setDisabledByOwner(uma.userId, true);
    expect(status(uma.id)).toBe("active");

    // The capture returns: nothing is attached.
    for (const release of held.waiting.splice(0)) release();
    await Bun.sleep(500);
    expect(attachSpawnsOf(uma.id)).toHaveLength(1);
    expect(status(uma.id)).toBe("active");
  }, 20_000);
});

// Last in the file: a real web server in this process, for the idle reaper
// (its timer callback is taken when the server starts and run by hand) and
// for shutdown, which marks the whole process as shutting down, for good. It
// runs through the real SIGTERM handler of startWebServer, with process.exit
// held.
describe("with the web server started", () => {
  let server: { port?: number; stop: (force?: boolean) => unknown };
  let sigterm: ((signal: string) => void) | undefined;
  let cleanupIdleTerminals: (() => Promise<void>) | undefined;
  let reapDetachedSessions: (() => Promise<void>) | undefined;

  beforeAll(async () => {
    const before = new Set(process.listeners("SIGTERM"));
    const realSetInterval = globalThis.setInterval;
    globalThis.setInterval = ((fn: (...args: unknown[]) => void, ms?: number, ...rest: unknown[]) => {
      if (fn.name === "cleanupIdleTerminals") {
        cleanupIdleTerminals = fn as unknown as () => Promise<void>;
      }
      if (fn.name === "reapDetachedSessions") {
        reapDetachedSessions = fn as unknown as () => Promise<void>;
      }
      return realSetInterval(fn, ms, ...rest);
    }) as typeof setInterval;
    try {
      server = await startWebServer("127.0.0.1", 0);
    } finally {
      globalThis.setInterval = realSetInterval;
    }
    sigterm = process.listeners("SIGTERM").find((l) => !before.has(l)) as
      | ((signal: string) => void)
      | undefined;
  });

  afterAll(() => {
    // Not awaited (as in foundation-oidc-ws.test.ts): the closed reaper
    // socket can keep the stop pending past the hook's time limit.
    try {
      void server?.stop(true);
    } catch {
      // already stopped
    }
  });

  test("unchanged: the idle reaper ends the row of an idle brokered terminal when the killed attach client exits", async () => {
    expect(cleanupIdleTerminals).toBeDefined();
    const kate = await openSession("kate", 63011);
    // The idle reaper looks only at terminals with an open socket.
    const ws = new WebSocket(`ws://127.0.0.1:${server.port}/ws/terminals/${kate.id}`, {
      headers: {
        origin: "https://deckterm.example.test",
        "cf-access-jwt-assertion": await signJwt("kate-sub"),
      },
    } as never);
    await new Promise<void>((resolve, reject) => {
      ws.addEventListener("open", () => resolve());
      ws.addEventListener("error", () => reject(new Error("socket refused")));
      ws.addEventListener("close", (e) =>
        reject(new Error(`socket closed: ${(e as CloseEvent).code}`)),
      );
    });
    await Bun.sleep(200);
    await cleanupIdleTerminals!();
    expect(await until(() => kate.attach.exited)).toBe(true);
    expect(await until(() => status(kate.id) === "ended")).toBe(true);
    await Bun.sleep(1500);
    expect(attachSpawnsOf(kate.id)).toHaveLength(1);
    try {
      ws.close();
    } catch {
      // already closed by the reaper
    }
  }, 15_000);

  async function openSocket(id: string, sub: string) {
    const ws = new WebSocket(`ws://127.0.0.1:${server.port}/ws/terminals/${id}`, {
      headers: {
        origin: "https://deckterm.example.test",
        "cf-access-jwt-assertion": await signJwt(sub),
      },
    } as never);
    ws.binaryType = "arraybuffer";
    const received = { text: "" };
    ws.addEventListener("message", (event) => {
      const data = (event as MessageEvent).data as string | ArrayBuffer;
      received.text += typeof data === "string" ? data : new TextDecoder().decode(data);
    });
    await new Promise<void>((resolve, reject) => {
      ws.addEventListener("open", () => resolve());
      ws.addEventListener("error", () => reject(new Error("socket refused")));
    });
    return { ws, received };
  }

  test("the socket route writes the missing row of an open terminal with the account it runs as, for the page's question and for the socket", async () => {
    const ugo = await openSession("ugo", 63061);
    const expectLateRow = () =>
      expect(getTerminalSession(db, ugo.id)).toMatchObject({
        actorUserId: ugo.userId,
        cwd: workDir,
        status: "active",
        execKind: "brokered",
        osUid: 63061,
      });
    const forget = () =>
      db.query("DELETE FROM terminal_sessions WHERE id = ?").run(ugo.id);

    forget();
    const question = await fetch(
      `http://127.0.0.1:${server.port}/ws/terminals/${ugo.id}`,
      {
        method: "POST",
        headers: {
          origin: "https://deckterm.example.test",
          "cf-access-jwt-assertion": await signJwt("ugo-sub"),
        },
      },
    );
    expect([question.status, await question.json()]).toEqual([200, { ok: true }]);
    expectLateRow();

    forget();
    const { ws } = await openSocket(ugo.id, "ugo-sub");
    try {
      expectLateRow();
      expect((await ask("ugo-sub", "DELETE", `/api/terminals/${ugo.id}`)).status).toBe(200);
      expect(status(ugo.id)).toBe("ended");
      expect(sharedAsked(ugo.id)).toEqual([]);
    } finally {
      ws.close();
    }
  }, 15_000);

  test("the idle timer: a refused stop leaves the row, the terminal and its page as they were and is tried again when due; the page is told only once the session has ended", async () => {
    const { setSessionEndSeamsForTests } = await import("./server");
    const vito = await openSession("vito", 63038);
    const { ws, received } = await openSocket(vito.id, "vito-sub");
    let clock = 0;
    setSessionEndSeamsForTests({ now: () => clock });
    killRefused.add(sessionName(vito.id));
    try {
      await Bun.sleep(150);
      await cleanupIdleTerminals!();
      expect(killsOf(vito.id)).toHaveLength(1);
      await Bun.sleep(300);
      expect(status(vito.id)).toBe("active");
      expect(vito.attach.exited).toBe(false);
      expect(ws.readyState).toBe(WebSocket.OPEN);
      expect(received.text).not.toContain("idle_timeout");
      expect(auditData(vito.id, "change_failed")).toEqual([
        { by: "cleanup", detail: "still_running" },
      ]);
      const listed = await ask("vito-sub", "GET", "/api/terminals");
      expect(listed.body.find((t: { id: string }) => t.id === vito.id)).toMatchObject({
        endFailed: true,
        status: "active",
      });

      // Not due yet, then due and refused again: no second audit row.
      await cleanupIdleTerminals!();
      expect(killsOf(vito.id)).toHaveLength(1);
      clock = 60_000;
      await cleanupIdleTerminals!();
      expect(killsOf(vito.id)).toHaveLength(2);
      expect(auditData(vito.id, "change_failed")).toHaveLength(1);

      killRefused.delete(sessionName(vito.id));
      clock = 6 * 60_000;
      await cleanupIdleTerminals!();
      expect(status(vito.id)).toBe("ended");
      expect(await until(() => ws.readyState === WebSocket.CLOSED)).toBe(true);
      expect(received.text).toContain('{"type":"idle_timeout"}');
      expect(await until(() => vito.attach.exited)).toBe(true);
      expect(attachSpawnsOf(vito.id)).toHaveLength(1);
    } finally {
      setSessionEndSeamsForTests();
      ws.close();
    }
  }, 15_000);

  test("the idle timer skips a terminal whose end is still running, and a person's own failed End is not one of its tries", async () => {
    const wim = await openSession("wim", 63039);
    const { ws } = await openSocket(wim.id, "wim-sub");
    await Bun.sleep(150);
    const held = holdExec(
      (call) => call.profileArgs[0] === "kill-session" && call.session === sessionName(wim.id),
    );
    killRefused.add(sessionName(wim.id));
    const end = ask("wim-sub", "DELETE", `/api/terminals/${wim.id}`);
    expect(await until(() => held.waiting.length === 1)).toBe(true);
    // The timer skips an id whose end is still running.
    await cleanupIdleTerminals!();
    expect(killsOf(wim.id)).toHaveLength(1);
    for (const release of held.waiting.splice(0)) release();
    expect((await end).status).toBe(503);
    expect(auditData(wim.id, "change_failed")).toEqual([
      { detail: "still_running", sessionOwnerId: wim.userId },
    ]);
    killRefused.delete(sessionName(wim.id));
    expect((await ask("wim-sub", "DELETE", `/api/terminals/${wim.id}`)).status).toBe(200);
    ws.close();
  }, 15_000);

  test("the timer for detached terminals: a refused stop keeps the row and the terminal, and the next due try ends them", async () => {
    const { setSessionEndSeamsForTests } = await import("./server");
    const xena = await openSession("xena", 63040);
    let clock = 0;
    setSessionEndSeamsForTests({ now: () => clock });
    killRefused.add(sessionName(xena.id));
    try {
      await Bun.sleep(150);
      expect(reapDetachedSessions).toBeDefined();
      await reapDetachedSessions!();
      expect(status(xena.id)).toBe("active");
      expect(xena.attach.exited).toBe(false);
      expect(auditData(xena.id, "change_failed")).toEqual([
        { by: "reaper", detail: "still_running" },
      ]);
      killRefused.delete(sessionName(xena.id));
      clock = 60_000;
      await reapDetachedSessions!();
      expect(status(xena.id)).toBe("ended");
      expect(await until(() => xena.attach.exited)).toBe(true);
    } finally {
      setSessionEndSeamsForTests();
    }
  }, 15_000);

  test("a failed end of a detached and of an idle terminal is tried again by the look for closed tabs, once its pause is over; one that is in use again is neither tried nor listed as failed", async () => {
    const { reapScheduledTerminalClosures, setSessionEndSeamsForTests } = await import("./server");
    const jude = await openSession("jude", 63078);
    const kira = await openSession("kira", 63079);
    const idle = await openSocket(kira.id, "kira-sub");
    let clock = 0;
    setSessionEndSeamsForTests({ now: () => clock });
    for (const { id } of [jude, kira]) killRefused.add(sessionName(id));
    const kills = () => [killsOf(jude.id).length, killsOf(kira.id).length];
    const item = async (name: string, id: string) =>
      (await ask(`${name}-sub`, "GET", "/api/terminals")).body.find(
        (t: { id: string }) => t.id === id,
      );
    let back: Awaited<ReturnType<typeof openSocket>> | undefined;
    try {
      await Bun.sleep(150);
      await reapDetachedSessions!();
      await cleanupIdleTerminals!();
      expect(kills()).toEqual([1, 1]);
      expect(await item("jude", jude.id)).toMatchObject({ endFailed: true });
      expect(await item("kira", kira.id)).toMatchObject({ endFailed: true });

      clock = 59_999;
      await reapScheduledTerminalClosures();
      expect(kills()).toEqual([1, 1]);
      clock = 60_000;
      await reapScheduledTerminalClosures();
      expect(kills()).toEqual([2, 2]);

      // Somebody opens the detached terminal; the idle one's stop now works.
      back = await openSocket(jude.id, "jude-sub");
      expect(await item("jude", jude.id)).not.toHaveProperty("endFailed");
      killRefused.delete(sessionName(kira.id));
      clock = 6 * 60_000;
      await reapScheduledTerminalClosures();
      expect(kills()).toEqual([2, 3]);
      expect([status(jude.id), status(kira.id)]).toEqual(["active", "ended"]);
      expect(await until(() => idle.received.text.includes('{"type":"idle_timeout"}'))).toBe(true);

      // It is left again: the end that failed is wanted once more.
      back.ws.close();
      killRefused.delete(sessionName(jude.id));
      await Bun.sleep(150);
      await reapScheduledTerminalClosures();
      expect(status(jude.id)).toBe("ended");
    } finally {
      setSessionEndSeamsForTests();
      idle.ws.close();
      back?.ws.close();
    }
  }, 15_000);

  /** Requests to resize or capture one session, in order. */
  const sizeAndScreen = (id: string, from: number) =>
    execCalls
      .slice(from)
      .filter(
        (call) =>
          call.session === sessionName(id) &&
          (call.profileArgs[0] === "resize-window" ||
            (call.profileArgs[0] === "capture-pane" && call.profileArgs.includes("-S"))),
      )
      .map(({ profileArgs: args }) =>
        args[0] === "resize-window" ? `window ${args[4]}x${args[6]}` : "capture",
      );

  test("a socket's resize goes to the person's own tmux server, and one it refuses is logged", async () => {
    const vera = await openSession("vera", 63020);
    const { ws } = await openSocket(vera.id, "vera-sub");
    const client = spyOn(vera.attach.terminal!, "resize");
    let from = execCalls.length;
    ws.send(JSON.stringify({ type: "resize", cols: 77, rows: 21 }));
    expect(await until(() => sizeAndScreen(vera.id, from).includes("window 77x21"))).toBe(true);
    expect(client.mock.calls).toEqual([[77, 21]]);

    resizeRefused.add(sessionName(vera.id));
    const errors = spyOn(console, "error").mockImplementation(() => {});
    try {
      from = execCalls.length;
      ws.send(JSON.stringify({ type: "resize", cols: 78, rows: 22 }));
      const logged = () =>
        errors.mock.calls.some((call) =>
          String(call[0]).startsWith(`[terminal] resize failed for ${vera.id}: `),
        );
      expect(await until(logged)).toBe(true);
    } finally {
      errors.mockRestore();
      resizeRefused.delete(sessionName(vera.id));
    }
    expect(sharedCalls.filter((call) => call.includes(sessionName(vera.id)))).toEqual([]);
    ws.close();
  }, 15_000);

  test("a person whose access is taken away loses every open page before the first stop is answered, and the rows still end only on proof", async () => {
    const first = await openSession("yuki", 63080);
    const second = await openSession("yuki", 63080, { userId: first.userId, n: 2 });
    const sockets = [
      await openSocket(first.id, "yuki-sub"),
      await openSocket(second.id, "yuki-sub"),
    ];
    const typed: string[] = [];
    const write = spyOn(second.attach.terminal!, "write").mockImplementation(((data: unknown) => {
      typed.push(typeof data === "string" ? data : new TextDecoder().decode(data as Uint8Array));
      return 0;
    }) as never);
    const type = (text: string) =>
      sockets[1].ws.send(JSON.stringify({ type: "input", data: text }));
    type("before");
    expect(await until(() => typed.includes("before"))).toBe(true);

    // The stop of the first terminal's session does not come back yet.
    const held = holdExec(
      (call) => call.profileArgs[0] === "kill-session" && call.session === sessionName(first.id),
    );
    const revocation = setDisabledByOwner(first.userId, true);
    try {
      expect(await until(() => held.waiting.length === 1)).toBe(true);
      expect(
        await until(() => sockets.every(({ ws }) => ws.readyState === WebSocket.CLOSED), 2000),
      ).toBe(true);
      type("after");
      await expect(openSocket(second.id, "yuki-sub")).rejects.toThrow("socket refused");
      await Bun.sleep(100);
      expect(typed.join("")).not.toContain("after");
      // Its session has not been stopped yet, and no row has ended.
      expect(killsOf(second.id)).toEqual([]);
      expect(second.attach.exited).toBe(false);
      expect([status(first.id), status(second.id)]).toEqual(["active", "active"]);
    } finally {
      for (const release of held.waiting.splice(0)) release();
      await revocation;
      write.mockRestore();
    }
    for (const { id } of [first, second]) {
      expect(killsOf(id)).toHaveLength(1);
      expect(status(id)).toBe("ended");
      const revoked = auditRows(id).filter(([action]) => action === "terminal.revoked");
      expect(revoked).toEqual([["terminal.revoked", "allow", "user_disabled"]]);
    }
  }, 15_000);

  test("the pages of a person who is turned off close with 4403 user_disabled, and nothing is written into the terminal", async () => {
    const ylva = await openSession("ylva", 63116);
    const { ws, received } = await openSocket(ylva.id, "ylva-sub");
    const closed = new Promise<[number, string]>((resolve) =>
      ws.addEventListener("close", (event) => {
        const { code, reason } = event as CloseEvent;
        resolve([code, reason]);
      }),
    );
    await setDisabledByOwner(ylva.userId, true);
    expect(await closed).toEqual([4403, "user_disabled"]);
    expect(received.text).not.toContain("user_disabled");
  }, 15_000);

  // What the owner's request answers; one that fails counts as well.
  const ownerRequest = async (method: string, path: string, body: object) =>
    (
      await app.fetch(
        new Request(`http://deckterm.test${path}`, {
          method,
          headers: {
            "content-type": "application/json",
            "cf-access-jwt-assertion": await signJwt(ownerSub),
          },
          body: JSON.stringify(body),
        }),
      )
    ).status;
  const suspendLink = (userId: string) =>
    ownerRequest("POST", `/api/os-mappings/${userId}/suspend`, { reason: "test" });
  const disablePerson = (userId: string) =>
    ownerRequest("PATCH", `/api/users/${userId}`, { disabled: true });

  for (const [what, name, uid, takeAway] of [
    ["suspended", "yrsa", 63117, suspendLink],
    ["removed", "yann", 63118, (userId: string) => ownerRequest("DELETE", `/api/os-mappings/${userId}`, {})],
  ] as const) {
    test(`the pages of a person whose Unix account link is ${what} get one plain sentence and close as before`, async () => {
      const opened = await openSession(name, uid);
      const { ws, received } = await openSocket(opened.id, `${name}-sub`);
      const closed = new Promise<[number, string]>((resolve) =>
        ws.addEventListener("close", (event) => {
          const { code, reason } = event as CloseEvent;
          resolve([code, reason]);
        }),
      );
      await takeAway(opened.userId);
      const [code, reason] = await closed;
      // No code of its own: the page connects again as after any other close.
      expect([code, reason]).toEqual([1000, ""]);
      expect(received.text).not.toContain("os_mapping");
      expect(received.text.split("The link to this terminal's Unix account has changed; an administrator can say more.")).toHaveLength(2);
    }, 15_000);
  }

  for (const [what, name, uid, takeAway, refusal, reason] of [
    [
      "suspended",
      "zora",
      63081,
      suspendLink,
      [503, "session_unavailable"],
      "os_mapping_suspended:test",
    ],
    ["disabled", "zeno", 63082, disablePerson, [403, "user_disabled"], "user_disabled"],
  ] as const) {
    test(`a page of a ${what} person that reconnects while their sessions are being stopped is refused at once, and nothing is stopped twice`, async () => {
      const first = await openSession(name, uid);
      const second = await openSession(name, uid, { userId: first.userId, n: 2 });
      const page = await openSocket(second.id, `${name}-sub`);
      const typed: string[] = [];
      const write = spyOn(second.attach.terminal!, "write").mockImplementation(((data: unknown) => {
        typed.push(typeof data === "string" ? data : new TextDecoder().decode(data as Uint8Array));
        return 0;
      }) as never);
      const held = holdExec(
        (call) => call.profileArgs[0] === "kill-session" && call.session === sessionName(first.id),
      );
      const taken = takeAway(first.userId);
      let reopened = "not answered";
      let question: unknown = "not answered";
      try {
        expect(await until(() => held.waiting.length === 1)).toBe(true);
        expect(await until(() => page.ws.readyState === WebSocket.CLOSED, 2000)).toBe(true);
        void openSocket(second.id, `${name}-sub`).then(
          ({ ws }) => {
            reopened = "opened";
            ws.send(JSON.stringify({ type: "input", data: "after" }));
          },
          (err: Error) => (reopened = err.message),
        );
        void fetch(`http://127.0.0.1:${server.port}/ws/terminals/${second.id}`, {
          method: "POST",
          headers: {
            origin: "https://deckterm.example.test",
            "cf-access-jwt-assertion": await signJwt(`${name}-sub`),
          },
        }).then(async (res) => {
          question = [res.status, ((await res.json()) as { reason?: string }).reason];
        });
        // At once: the stop of the first terminal is still held.
        await until(() => reopened !== "not answered" && question !== "not answered", 1000);
        expect([reopened, question]).toEqual(["socket refused", [...refusal]]);
        await Bun.sleep(100);
        expect(typed).toEqual([]);
        expect(attachSpawnsOf(second.id)).toHaveLength(1);
        expect(killsOf(second.id)).toEqual([]);
        expect([status(first.id), status(second.id)]).toEqual(["active", "active"]);
      } finally {
        for (const release of held.waiting.splice(0)) release();
        expect(await taken).toBe(200);
        write.mockRestore();
      }
      // A second revocation would come after the first one.
      await Bun.sleep(200);
      expect(
        killCalls.filter((target) => JSON.stringify(target) === scopeKey(uid)),
      ).toHaveLength(1);
      for (const { id } of [first, second]) {
        expect(killsOf(id)).toHaveLength(1);
        expect(status(id)).toBe("ended");
        expect(auditRows(id).filter(([action]) => action === "terminal.revoked")).toEqual([
          ["terminal.revoked", "allow", reason],
        ]);
      }
      expect(
        userAudit(first.userId).filter(([action]) => action === "tmux_server.stop"),
      ).toEqual([["tmux_server.stop", "allow", reason]]);
    }, 15_000);
  }

  test("a person's sessions open again once the taking away is over, also when it failed with an error, and a second one stops them again", async () => {
    const zack = await openSession("zack", 63083);
    const stops = () => killCalls.filter((target) => JSON.stringify(target) === scopeKey(63083));
    // Its stop is not proven, and then the request fails on top of that.
    killAnswers.set(scopeKey(63083), 71);
    const errors = spyOn(console, "error").mockImplementation(() => {});
    const { Database } = await import("bun:sqlite");
    const query = Database.prototype.query;
    const failing = spyOn(Database.prototype, "query").mockImplementation(function (
      this: InstanceType<typeof Database>,
      sql: string,
    ) {
      if (/^SELECT count\(\*\) AS n FROM terminal_sessions/.test(sql)) {
        throw new Error("no count in this test");
      }
      return query.call(this, sql);
    } as never);
    let answered: number;
    try {
      answered = await disablePerson(zack.userId);
    } finally {
      failing.mockRestore();
      errors.mockRestore();
      killAnswers.delete(scopeKey(63083));
    }
    expect(answered).toBe(500);
    expect(stops()).toHaveLength(1);
    expect(status(zack.id)).toBe("active");
    await setDisabledByOwner(zack.userId, false);
    expect((await ask("zack-sub", "GET", "/api/terminals")).status).toBe(200);
    expect(await until(() => attachSpawnsOf(zack.id).length === 2)).toBe(true);

    // The same after one that went well, and after the link was given back.
    expect(await suspendLink(zack.userId)).toBe(200);
    expect(stops()).toHaveLength(2);
    expect(status(zack.id)).toBe("ended");
    reactivateOsMapping(db, { userId: zack.userId });
    const later = await openSession("zack", 63083, { userId: zack.userId, n: 2 });
    expect(await suspendLink(zack.userId)).toBe(200);
    expect(stops()).toHaveLength(3);
    expect(status(later.id)).toBe("ended");
  }, 15_000);

  test("a page that waits for the kept session of a suspended person, and their list, make nobody ask the root helper again", async () => {
    const zita = await openSession("zita", 63092);
    killAnswers.set(scopeKey(63092), 71);
    const errors = spyOn(console, "error").mockImplementation(() => {});
    try {
      expect(await suspendLink(zita.userId)).toBe(200);
      const stopRows = () =>
        userAudit(zita.userId).filter(([action]) => action === "tmux_server.stop").length;
      expect([scopeStops(63092), stopRows()]).toEqual([1, 1]);
      // The exit of the terminal's own client asks once about the session.
      await Bun.sleep(300);
      const verified = verifyCalls.filter((call) => call.uid === 63092).length;
      const rows = auditRows(zita.id).length;
      for (let n = 0; n < 3; n++) {
        const question = await fetch(`http://127.0.0.1:${server.port}/ws/terminals/${zita.id}`, {
          method: "POST",
          headers: {
            origin: "https://deckterm.example.test",
            "cf-access-jwt-assertion": await signJwt("zita-sub"),
          },
        });
        expect([question.status, ((await question.json()) as { reason?: string }).reason]).toEqual([
          503,
          "session_unavailable",
        ]);
        const list = await ask("zita-sub", "GET", "/api/terminals");
        expect(list.body).toEqual([expect.objectContaining({ id: zita.id, status: "detached" })]);
      }
      await Bun.sleep(200);
      expect([scopeStops(63092), stopRows()]).toEqual([1, 1]);
      expect(verifyCalls.filter((call) => call.uid === 63092)).toHaveLength(verified);
      expect(auditRows(zita.id)).toHaveLength(rows);
      expect(status(zita.id)).toBe("active");
    } finally {
      errors.mockRestore();
      killAnswers.delete(scopeKey(63092));
    }
    // Only the repeated request tries again.
    expect(await suspendLink(zita.userId)).toBe(200);
    expect(scopeStops(63092)).toBe(2);
    expect(status(zita.id)).toBe("ended");
  }, 15_000);

  const UNAVAILABLE = "This session is still running, but DeckTerm cannot open it right now.";

  /** What a refused socket, or the page's question about it, is answered. */
  async function knock(
    method: "GET" | "POST",
    id: string,
    sub: string,
    headers: Record<string, string> = {},
  ): Promise<[number, string | undefined]> {
    const res = await fetch(`http://127.0.0.1:${server.port}/ws/terminals/${id}`, {
      method,
      headers: {
        origin: "https://deckterm.example.test",
        "cf-access-jwt-assertion": await signJwt(sub),
        ...(method === "GET" ? { connection: "Upgrade", upgrade: "websocket" } : {}),
        ...headers,
      },
    });
    if (method === "GET") return [res.status, await res.text()];
    return [res.status, ((await res.json()) as { reason?: string }).reason];
  }
  const linkOf = (userId: string) =>
    db
      .query("SELECT status, suspend_reason FROM user_os_mappings WHERE user_id = ?")
      .get(userId) as { status: string; suspend_reason: string | null };
  const revokedRowsOf = (id: string) =>
    auditRows(id).filter(([action]) => action === "terminal.revoked");

  for (const [what, method, name, uid] of [
    ["a socket", "GET", "arno", 63101],
    ["the page's question", "POST", "anke", 63102],
  ] as const) {
    test(`the uid of a person's Unix account has changed while their terminal is open: ${what} is refused, the link is suspended and the session is stopped`, async () => {
      const opened = await openSession(name, uid);
      const page = await openSocket(opened.id, `${name}-sub`);
      const rowsBefore = auditRows(opened.id).length;
      standInAccounts.set(`dk-ae-${name}`, { uid: 63999, gid: uid });

      expect(await knock(method, opened.id, `${name}-sub`)).toEqual(
        method === "GET" ? [503, UNAVAILABLE] : [503, "session_unavailable"],
      );
      expect(linkOf(opened.userId)).toEqual({
        status: "suspended",
        suspend_reason: "os_mapping_drift",
      });
      expect(await until(() => status(opened.id) === "ended")).toBe(true);
      expect(await until(() => page.ws.readyState === WebSocket.CLOSED)).toBe(true);
      expect(scopeStops(uid)).toBe(1);
      expect(attachSpawnsOf(opened.id)).toHaveLength(1);
      // One refusal, and no row of an attach that was allowed.
      expect(
        auditRows(opened.id)
          .slice(rowsBefore)
          .filter(([action]) => action === "terminal.attach"),
      ).toEqual([["terminal.attach", "deny", "os_mapping_drift"]]);
      expect(auditData(opened.id, "os_mapping_drift")).toEqual([
        method === "POST" ? { check: true } : {},
      ]);
      expect(revokedRowsOf(opened.id)).toEqual([
        ["terminal.revoked", "allow", "os_mapping:os_mapping_drift"],
      ]);
      expect((await knock(method, opened.id, `${name}-sub`))[0]).toBe(404);
    }, 15_000);
  }

  test("while the stop for a changed account is not proven, the person's pages get 503 and nobody is asked again", async () => {
    const axel = await openSession("axel", 63103);
    killAnswers.set(scopeKey(63103), 71);
    const errors = spyOn(console, "error").mockImplementation(() => {});
    try {
      standInAccounts.set("dk-ae-axel", { uid: 63999, gid: 63103 });
      expect(await knock("POST", axel.id, "axel-sub")).toEqual([503, "session_unavailable"]);
      expect(await until(() => axel.attach.exited && scopeStops(63103) === 1)).toBe(true);
      await Bun.sleep(300);
      const rows = auditRows(axel.id).length;
      const looked = lookedUp.length;
      for (let n = 0; n < 3; n++) {
        expect(await knock("GET", axel.id, "axel-sub")).toEqual([503, UNAVAILABLE]);
      }
      expect([scopeStops(63103), auditRows(axel.id).length, lookedUp.length]).toEqual([1, rows, looked]);
      expect(status(axel.id)).toBe("active");
    } finally {
      errors.mockRestore();
      killAnswers.delete(scopeKey(63103));
    }
  }, 15_000);

  test("an error while the access of a person with a changed account is taken away is one line in the log, and the page still gets 503", async () => {
    const anton = await openSession("anton", 63110);
    standInAccounts.set("dk-ae-anton", { uid: 63999, gid: 63110 });
    const lines: string[] = [];
    const errors = spyOn(console, "error").mockImplementation((...args: unknown[]) => {
      lines.push(args.map(String).join(" "));
    });
    const { Database } = await import("bun:sqlite");
    const query = Database.prototype.query;
    const failing = spyOn(Database.prototype, "query").mockImplementation(function (
      this: InstanceType<typeof Database>,
      sql: string,
    ) {
      if (/^SELECT count\(\*\) AS n FROM terminal_sessions/.test(sql)) {
        throw new Error("no count in this test");
      }
      return query.call(this, sql);
    } as never);
    const line = `[revocation] taking the access of ${anton.userId} away failed: Error: no count in this test`;
    try {
      expect(await knock("POST", anton.id, "anton-sub")).toEqual([503, "session_unavailable"]);
      expect(await until(() => lines.includes(line))).toBe(true);
    } finally {
      failing.mockRestore();
      errors.mockRestore();
    }
    expect(lines.filter((each) => each === line)).toHaveLength(1);
    expect(linkOf(anton.userId).status).toBe("suspended");
  }, 15_000);

  test("a person's Unix account cannot be checked: 503 for the page that connects, while the link, the terminal and the pages that are open stay; it opens once the lookup answers", async () => {
    const alma = await openSession("alma", 63104);
    const page = await openSocket(alma.id, "alma-sub");
    const rows = auditRows(alma.id).length;
    const lines: string[] = [];
    const warnings = spyOn(console, "warn").mockImplementation((...args: unknown[]) => {
      lines.push(args.map(String).join(" "));
    });
    failingLookups.add("dk-ae-alma");
    try {
      expect(await knock("GET", alma.id, "alma-sub")).toEqual([503, UNAVAILABLE]);
      expect(await knock("POST", alma.id, "alma-sub")).toEqual([503, "session_unavailable"]);
    } finally {
      failingLookups.delete("dk-ae-alma");
      warnings.mockRestore();
    }
    await Bun.sleep(200);
    expect(lines.filter((line) => line.includes("a lookup for a person's Unix account failed"))).toEqual([
      "[reconciliation] isolation: a lookup for a person's Unix account failed (getent passwd: exit status 3)",
    ]);
    expect(linkOf(alma.userId)).toEqual({ status: "active", suspend_reason: null });
    expect([status(alma.id), auditRows(alma.id).length, scopeStops(63104)]).toEqual(["active", rows, 0]);
    expect([alma.attach.exited, page.ws.readyState]).toEqual([false, WebSocket.OPEN]);

    const again = await openSocket(alma.id, "alma-sub");
    again.ws.close();
    page.ws.close();
  }, 15_000);

  test("a terminal in memory is not attached while the person's link is suspended or names another account than the terminal runs as; nothing is stopped or written", async () => {
    const abel = await openSession("abel", 63105);
    const rows = auditRows(abel.id).length;
    suspendOsMapping(db, { userId: abel.userId, reason: "test" });
    expect(await knock("GET", abel.id, "abel-sub")).toEqual([503, UNAVAILABLE]);
    reactivateOsMapping(db, { userId: abel.userId });

    const linkTo = (uid: number) => {
      db.query("UPDATE user_os_mappings SET os_uid = ? WHERE user_id = ?").run(uid, abel.userId);
      standInAccounts.set("dk-ae-abel", { uid, gid: 63105 });
    };
    linkTo(63106);
    expect(await knock("GET", abel.id, "abel-sub")).toEqual([503, UNAVAILABLE]);
    expect(await knock("POST", abel.id, "abel-sub")).toEqual([503, "session_unavailable"]);
    await Bun.sleep(200);
    expect(linkOf(abel.userId).status).toBe("active");
    expect([status(abel.id), auditRows(abel.id).length, abel.attach.exited]).toEqual(["active", rows, false]);
    expect([scopeStops(63105), scopeStops(63106)]).toEqual([0, 0]);

    linkTo(63105);
    (await openSocket(abel.id, "abel-sub")).ws.close();
  }, 15_000);

  test("somebody without the right to open a terminal causes no account lookup, and a session that is brought back is looked up once", async () => {
    const aron = await openSession("aron", 63107);
    await openSession("agda", 63108);
    const lost = lostSession(aron, "aron", 1);
    const looks = () => lookedUp.filter((name) => name === "dk-ae-aron").length;
    standInAccounts.set("dk-ae-aron", { uid: 63999, gid: 63107 });
    const before = lookedUp.length;
    for (const sub of ["agda-sub", ownerSub]) {
      expect((await knock("GET", aron.id, sub))[0]).toBe(403);
      expect(await knock("POST", aron.id, sub)).toEqual([403, "foreign_person_terminal"]);
    }
    expect(lookedUp).toHaveLength(before);
    expect(linkOf(aron.userId).status).toBe("active");

    standInAccounts.set("dk-ae-aron", { uid: 63107, gid: 63107 });
    const looked = looks();
    (await openSocket(lost, "aron-sub")).ws.close();
    expect(looks() - looked).toBe(1);
    (await openSocket(lost, "aron-sub")).ws.close();
    expect(looks() - looked).toBe(2);
  }, 15_000);

  test("a sign-in that DeckTerm did not check itself attaches no terminal that runs as a person's Unix account", async () => {
    const arvid = await openSession("arvid", 63109);
    db.query(
      `INSERT INTO auth_identities
         (id, provider, issuer, provider_subject, user_id, email, created_at, updated_at)
       VALUES ('identity-arvid', 'cloudflare_tunnel', '', 'arvid@example.test', ?, NULL, '2026-01-01', '2026-01-01')`,
    ).run(arvid.userId);
    process.env.DECKTERM_PUBLISH_MODE = "cloudflare-tunnel";
    try {
      const headers = {
        "cf-access-jwt-assertion": await signJwt("arvid-sub", { email: undefined }),
        "cf-access-authenticated-user-email": "arvid@example.test",
      };
      expect(await knock("GET", arvid.id, "arvid-sub", headers)).toEqual([403, "Forbidden"]);
      expect(await knock("POST", arvid.id, "arvid-sub", headers)).toEqual([403, "actor_source_untrusted"]);
    } finally {
      delete process.env.DECKTERM_PUBLISH_MODE;
    }
    expect(auditRows(arvid.id).slice(1)).toEqual([
      ["terminal.attach", "deny", "actor_source_untrusted"],
      ["terminal.attach", "deny", "actor_source_untrusted"],
    ]);
    expect([linkOf(arvid.userId).status, status(arvid.id)]).toEqual(["active", "active"]);
    (await openSocket(arvid.id, "arvid-sub")).ws.close();
  }, 15_000);

  /** Another login of this person, one that DeckTerm does not check itself,
   *  and the headers it comes with. */
  async function uncheckedLogin(name: string, userId: string): Promise<Record<string, string>> {
    db.query(
      `INSERT INTO auth_identities
         (id, provider, issuer, provider_subject, user_id, email, created_at, updated_at)
       VALUES (?, 'cloudflare_tunnel', '', ?, ?, NULL, '2026-01-01', '2026-01-01')`,
    ).run(`identity-${name}`, `${name}@example.test`, userId);
    return {
      "cf-access-jwt-assertion": await signJwt(`${name}-sub`, { email: undefined }),
      "cf-access-authenticated-user-email": `${name}@example.test`,
    };
  }

  test("a sign-in that DeckTerm did not check itself brings no session back: 403, and nobody is asked about the session or the account", async () => {
    const aida = await openSession("aida", 63111);
    const forSocket = lostSession(aida, "aida", 1);
    const forQuestion = lostSession(aida, "aida", 2);
    const headers = await uncheckedLogin("aida", aida.userId);
    const asked = () => [
      lookedUp.filter((name) => name === "dk-ae-aida").length,
      verifyCalls.filter((call) => call.uid === 63111).length,
      execCalls.filter((call) => call.uid === 63111).length,
    ];
    const before = asked();
    process.env.DECKTERM_PUBLISH_MODE = "cloudflare-tunnel";
    try {
      expect(await knock("GET", forSocket, "aida-sub", headers)).toEqual([403, "Forbidden"]);
      expect(await knock("POST", forQuestion, "aida-sub", headers)).toEqual([403, "actor_source_untrusted"]);
    } finally {
      delete process.env.DECKTERM_PUBLISH_MODE;
    }
    await Bun.sleep(200);
    expect(asked()).toEqual(before);
    for (const [id, data] of [[forSocket, {}], [forQuestion, { check: true }]] as const) {
      expect(attachSpawnsOf(id)).toEqual([]);
      expect(auditRows(id)).toEqual([["terminal.attach", "deny", "actor_source_untrusted"]]);
      expect(auditData(id, "actor_source_untrusted")).toEqual([data]);
      expect(status(id)).toBe("active");
    }
    expect(linkOf(aida.userId).status).toBe("active");
    (await openSocket(forSocket, "aida-sub")).ws.close();
  }, 15_000);

  test("a sign-in that DeckTerm did not check itself gets 403 also for a session that cannot be brought back now, where a checked one gets 503", async () => {
    const adele = await openSession("adele", 63112);
    const lost = lostSession(adele, "adele", 1);
    const headers = await uncheckedLogin("adele", adele.userId);
    // The person's own tmux server gives no usable answer.
    servers.get(63112)!.verify = null;
    process.env.DECKTERM_PUBLISH_MODE = "cloudflare-tunnel";
    try {
      expect(await knock("GET", lost, "adele-sub", headers)).toEqual([403, "Forbidden"]);
      expect(await knock("POST", lost, "adele-sub", headers)).toEqual([403, "actor_source_untrusted"]);
    } finally {
      delete process.env.DECKTERM_PUBLISH_MODE;
    }
    expect(await knock("GET", lost, "adele-sub")).toEqual([503, UNAVAILABLE]);
    expect(status(lost)).toBe("active");
  }, 15_000);

  test("a session whose attach client exits at once is not opened: 503 while its row is active, and 404 without a new row when the row is gone", async () => {
    const ansel = await openSession("ansel", 63113);
    const [kept, gone] = [lostSession(ansel, "ansel", 1), lostSession(ansel, "ansel", 2)];
    afterSpawn.set(sessionName(kept), (call) => die(call));
    afterSpawn.set(sessionName(gone), (call) => {
      db.query("DELETE FROM terminal_sessions WHERE id = ?").run(gone);
      die(call);
    });
    const warnings = spyOn(console, "warn").mockImplementation(() => {});
    try {
      expect(await knock("POST", kept, "ansel-sub")).toEqual([503, "session_unavailable"]);
      expect(status(kept)).toBe("active");
      expect((await knock("POST", gone, "ansel-sub"))[0]).toBe(404);
      expect(status(gone)).toBe(null);
    } finally {
      afterSpawn.clear();
      warnings.mockRestore();
    }
    // The next try opens it.
    (await openSocket(kept, "ansel-sub")).ws.close();
  }, 15_000);

  test("every refusal keeps the terminal id only up to its first 128 characters in the audit trail", async () => {
    const astrid = await openSession("astrid", 63114);
    await openSession("amos", 63115);
    const long = (start: string) => start + "x".repeat(300);
    const recorded = long("ae-long-");
    recordTerminalSession(db, {
      id: recorded,
      actorUserId: astrid.userId,
      cwd: workDir,
      status: "active",
      execKind: "brokered",
      osUid: 63114,
    });
    // One login that two identity rows claim, for two people.
    for (const issuer of [TEAM, ""]) {
      createInvitedUser(db, { provider: "cloudflare_access", issuer, subject: `twin${issuer}`, role: "member" });
    }
    db.query("UPDATE auth_identities SET provider_subject = 'twin-sub' WHERE provider_subject LIKE 'twin%'").run();
    const headers = await uncheckedLogin("astrid", astrid.userId);
    const idsOf = (reason: string) =>
      (
        db
          .query("SELECT resource_id FROM audit_events WHERE action = 'terminal.attach' AND reason = ? AND resource_id LIKE 'ae-long-%'")
          .all(reason) as Array<{ resource_id: string }>
      ).map((row) => row.resource_id);

    expect(await knock("POST", recorded, "amos-sub")).toEqual([403, "foreign_person_terminal"]);
    expect(await knock("POST", long("ae-long-twin-"), "twin-sub")).toEqual([403, "identity_conflict"]);
    process.env.DECKTERM_PUBLISH_MODE = "cloudflare-tunnel";
    try {
      expect(await knock("POST", recorded, "astrid-sub", headers)).toEqual([403, "actor_source_untrusted"]);
    } finally {
      delete process.env.DECKTERM_PUBLISH_MODE;
    }
    expect({
      foreign: idsOf("foreign_person_terminal"),
      conflict: idsOf("identity_conflict"),
      untrusted: idsOf("actor_source_untrusted"),
    }).toEqual({
      foreign: [recorded.slice(0, 128)],
      conflict: [long("ae-long-twin-").slice(0, 128)],
      untrusted: [recorded.slice(0, 128)],
    });
    db.query("UPDATE terminal_sessions SET status = 'ended' WHERE id = ?").run(recorded);
  }, 15_000);

  test("a page that reconnects gets the screen of the person's own tmux server, at that window's size, also when the resize is refused", async () => {
    const wanda = await openSession("wanda", 63021);
    const name = sessionName(wanda.id);
    screens.set(name, "from wanda's own server\n");
    const first = await openSocket(wanda.id, "wanda-sub");
    first.ws.close();
    await Bun.sleep(100);

    for (const refused of [false, true]) {
      const errors = spyOn(console, "error").mockImplementation(() => {});
      if (refused) resizeRefused.add(name);
      try {
        const from = execCalls.length;
        const again = await openSocket(wanda.id, "wanda-sub");
        again.ws.send(JSON.stringify({ type: "resume-ready" }));
        expect(await until(() => again.received.text.includes("replay-complete"))).toBe(true);
        expect(again.received.text).toContain("from wanda's own server");
        expect(sizeAndScreen(wanda.id, from)).toEqual(["window 120x30", "capture"]);
        const logged = errors.mock.calls.filter((call) =>
          String(call[0]).startsWith(`[terminal] resize failed for ${wanda.id}: `),
        );
        expect(logged).toHaveLength(refused ? 1 : 0);
        again.ws.close();
        await Bun.sleep(100);
      } finally {
        errors.mockRestore();
        resizeRefused.delete(name);
      }
    }
    expect(sharedCalls.filter((call) => call.includes(name))).toEqual([]);
  }, 15_000);

  test("during shutdown an attach client that dies, also one whose probe is still running when shutdown begins, and a retry whose decision is still running, ends nothing and re-attaches nothing", async () => {
    const gina = await openSession("gina", 63007);
    const hank = await openSession("hank", 63008);
    // hank's probe is still waiting for the broker when shutdown begins; the
    // answer then says his session is gone.
    servers.get(63008)!.verify = "defer";
    die(hank.attach);
    expect(await until(() => (deferredVerify.get(63008)?.length ?? 0) === 1)).toBe(true);
    // Round 3: olga's and pete's attach clients died while their sessions
    // live; each server-side retry is waiting for the broker's decision when
    // shutdown begins. olga's answer then says "missing", pete's "adopt".
    const olga = await openSession("olga", 63018);
    const pete = await openSession("pete", 63019);
    const diedAt = Date.now();
    die(olga.attach);
    die(pete.attach);
    expect(
      await until(
        () =>
          livenessProbes(diedAt).some((c) => c.uid === 63018) &&
          livenessProbes(diedAt).some((c) => c.uid === 63019),
      ),
    ).toBe(true);
    await Bun.sleep(100);
    deferNextVerify.set(63018, 1);
    deferNextVerify.set(63019, 1);
    expect(
      await until(
        () =>
          (deferredVerify.get(63018)?.length ?? 0) === 1 &&
          (deferredVerify.get(63019)?.length ?? 0) === 1,
        4000,
      ),
    ).toBe(true);

    expect(sigterm).toBeDefined();
    const exit = spyOn(process, "exit").mockImplementation((() => undefined) as never);
    const since = Date.now();
    const spawnsBefore = spawnCalls.length;
    const ginaAudit = auditRows(gina.id);
    const hankAudit = auditRows(hank.id);
    const olgaAudit = auditRows(olga.id);
    const peteAudit = auditRows(pete.id);
    try {
      sigterm!("SIGTERM");
      // Shutdown killed every attach client (gina's among them).
      expect(await until(() => gina.attach.exited)).toBe(true);
      for (const answer of deferredVerify.get(63008)!) {
        answer({ ...proven(0), scopeActive: false, serverProven: null, listenerPid: null });
      }
      for (const answer of deferredVerify.get(63018)!) {
        answer({ ...proven(0), scopeActive: false, serverProven: null, listenerPid: null });
      }
      for (const answer of deferredVerify.get(63019)!) {
        answer(proven(servers.get(63019)!.pid));
      }
      await Bun.sleep(1500);
    } finally {
      exit.mockRestore();
    }
    expect(status(gina.id)).toBe("active");
    expect(status(hank.id)).toBe("active");
    expect(auditRows(gina.id)).toEqual(ginaAudit);
    expect(auditRows(hank.id)).toEqual(hankAudit);
    expect(status(olga.id)).toBe("active");
    expect(status(pete.id)).toBe("active");
    expect(auditRows(olga.id)).toEqual(olgaAudit);
    expect(auditRows(pete.id)).toEqual(peteAudit);
    expect(livenessProbes(since)).toEqual([]);
    expect(spawnCalls.length).toBe(spawnsBefore);
    expect(sharedAsked(gina.id)).toEqual([]);
    expect(sharedAsked(hank.id)).toEqual([]);
  }, 30_000);
});
