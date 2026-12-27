import { ApiRequest as Request } from "./test-support/api-request";
import { afterAll, beforeAll, describe, expect, mock, spyOn, test } from "bun:test";
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  bootstrapFirstAdmin,
  createInvitedUser,
  createOsMapping,
  getOsMappingVersion,
  initializeFoundationState,
  recordBrokeredSessionBinding,
  recordLinkedViewSession,
  recordTerminalSession,
  reactivateOsMapping,
  setUserDisabled,
  suspendOsMapping,
} from "./services/foundation-state";
import { disabledPersonPace } from "./services/disabled-person-gate";
import { BUN_IDLE_TIMEOUT_SECONDS } from "./services/slow-answers";
import { buildTmuxSessionName } from "./tmux-session-names";

/**
 * Isolation plan slice I7 (design 5.4 and 5.5): what start-up does under
 * isolation with sessions recorded as active. A session whose binding still
 * matches the person, the mapping, the account and the tmux session in the
 * broker's own server is kept and attached through the person's own backend;
 * every other row is ended with one audit reason, or left alone when the
 * broker gives no answer. A scope is stopped only for a revocation reason
 * (a disabled person, a suspended mapping, account drift). The shared tmux
 * server is never asked about a brokered row.
 *
 * Foundation-bearing and loads the server, so this file runs as its own
 * chained `bun test` call in test:unit. The broker client is mocked for the
 * whole file (the mock is process-wide): no test reaches the real broker.
 */

// The start-up deadline, read when the server loads, so one value serves the
// whole file. The case of an account that never answers (review P1-2) waits
// for all of it; every other scenario answers from memory and must finish
// well inside it. 1,500 ms was too little for that on a slow CI runner once
// (the first step alone ran out of it and seven cases went red), so the
// deadline leaves room and the hooks and waits below get their own limits.
const STARTUP_DEADLINE_MS = 6000;
// For a hook or a test that may wait for the whole deadline, or that waits
// for background work: far above the runner's five seconds.
const SLOW_MACHINE_TIMEOUT_MS = 30_000;
const previousDeadline = process.env.DECKTERM_STARTUP_TMUX_TIMEOUT_MS;
process.env.DECKTERM_STARTUP_TMUX_TIMEOUT_MS = String(STARTUP_DEADLINE_MS);

const realBrokerClient = await import("./services/broker-client");
const SESSION_CREATED_FORMAT = "#{session_name}\t#{session_created}\t#{pid}";
// The question whether one session is still there.
const LIVENESS_FORMAT = "#{pid}\t#{session_name}";
// Sessions their own tmux server refuses to end and then still lists, and
// what every row looked like when each stop was asked.
const sessionKillRefused = new Set<string>();
const statusAtSessionKill = new Map<string, string | null>();
// Sessions whose stop waits until the test lets it go on.
const heldSessionKills = new Set<string>();
const heldKillsWaiting: Array<() => void> = [];
type ExecCall = { uid: number; session: string; profileArgs: string[] };
const execCalls: ExecCall[] = [];
const spawnCalls: Array<{ uid: number; profileArgs: string[] }> = [];
const killCalls: unknown[] = [];
// Per session id: what brokerKill answers for that unit (default 0, proven),
// and the row's status at the moment its unit stop was asked.
const unitKillAnswers = new Map<string, number | "hang" | "defer">();
// Per uid: "hang" when the stop of that uid's tmux-server scope never answers.
const scopeKillAnswers = new Map<number, "hang">();
// "defer": the stop of this unit answers 0 only when the test says so.
const deferredUnitKills = new Map<string, Array<(code: number) => void>>();
const statusAtUnitKill = new Map<string, string | null>();
let statusOf: (id: string) => string | null = () => null;
const verifyCalls: number[] = [];
// Per uid: the verify-server answer (null: no usable answer, as after a
// timeout) and the list-sessions answer (null: refused).
const verifyAnswers = new Map<number, unknown>();
const listAnswers = new Map<number, string>();
mock.module("./services/broker-client", () => ({
  ...realBrokerClient,
  // The handshake does not run in tests; the server is told the broker speaks
  // protocol 3, as an installed broker of this release does.
  brokerSpeaksServerProof: () => true,
  brokerVerifyServer: async (uid: number) => {
    verifyCalls.push(uid);
    const answer = verifyAnswers.get(uid);
    // "hang": the account never answers (review P1-2).
    if (answer === "hang") return new Promise(() => {});
    return answer ?? null;
  },
  brokerExec: async (opts: ExecCall) => {
    execCalls.push({ uid: opts.uid, session: opts.session, profileArgs: [...opts.profileArgs] });
    const [sub, flag, format] = opts.profileArgs;
    if (sub === "list-sessions" && flag === "-F" && format === SESSION_CREATED_FORMAT) {
      const answer = listAnswers.get(opts.uid);
      return answer === undefined
        ? { code: 1, stdout: "", stderr: "mocked refusal" }
        : { code: 0, stdout: answer, stderr: "" };
    }
    if (sub === "list-sessions" && flag === "-F" && format === LIVENESS_FORMAT) {
      const { listenerPid } = (verifyAnswers.get(opts.uid) ?? {}) as { listenerPid?: number };
      const names = ["other", ...sessionKillRefused];
      return {
        code: 0,
        stdout: names.map((name) => `${listenerPid}\t${name}\n`).join(""),
        stderr: "",
      };
    }
    if (sub === "kill-session") {
      statusAtSessionKill.set(opts.session, statusOf(opts.session.slice(`deckterm_${NAMESPACE}_`.length)));
      if (heldSessionKills.has(opts.session)) {
        await new Promise<void>((resolve) => heldKillsWaiting.push(resolve));
      }
      if (sessionKillRefused.has(opts.session)) {
        return { code: 1, stdout: "", stderr: "refused by this test" };
      }
    }
    return { code: 0, stdout: "", stderr: "" };
  },
  brokerSpawn: (opts: { uid: number; profileArgs: string[] }) => {
    spawnCalls.push({ uid: opts.uid, profileArgs: [...opts.profileArgs] });
    return { pid: 4242, exited: new Promise(() => {}), kill() {} } as any;
  },
  brokerKill: async (target: { session?: string }) => {
    killCalls.push(target);
    if (target.session) {
      statusAtUnitKill.set(target.session, statusOf(target.session));
      const answer = unitKillAnswers.get(target.session) ?? 0;
      // "hang": the stop of this unit never answers.
      if (answer === "hang") return new Promise<number>(() => {});
      if (answer === "defer") {
        return new Promise<number>((resolve) => {
          const waiting = deferredUnitKills.get(target.session!) ?? [];
          waiting.push(resolve);
          deferredUnitKills.set(target.session!, waiting);
        });
      }
      return answer;
    }
    const scope = (target as { tmuxServerUid?: number }).tmuxServerUid;
    if (scope !== undefined && scopeKillAnswers.get(scope) === "hang") {
      return new Promise<number>(() => {});
    }
    return 0;
  },
  brokerCheck: () => {
    throw new Error("brokerCheck must not run in this test");
  },
  brokerCheckDetailed: () => {
    throw new Error("brokerCheckDetailed must not run in this test");
  },
}));

// Stand-in Unix accounts: names starting with "dk-rs-" resolve to an eligible
// account from this table (a different uid there is drift).
const realEligibility = await import("./services/os-mapping-eligibility");
const realGatherFacts = realEligibility.gatherOsAccountFacts;
const realResolvePolicy = realEligibility.resolveEligibilityPolicy;
const standInAccounts = new Map<string, { uid: number; gid: number }>();
// Accounts whose lookup ends with an error: the real probe runs for them with
// a stand-in `getent` that exits 3.
const failingLookups = new Set<string>();
// Accounts whose lookups are answered by these shell script bodies, through
// the real probe. `policyFails`: the group lookups that follow end with an
// error too.
const scriptedLookups = new Map<string, { getent: string; id: string; policyFails: boolean }>();
let nextPolicyFails = false;
const withFailingGetent = <T>(lookup: () => T): T => withPrograms({ getent: "exit 3" }, lookup);
function withPrograms<T>(programs: Record<string, string>, lookup: () => T): T {
  const dir = mkdtempSync(join(tmpdir(), "dk-lookup-"));
  const before = process.env.PATH;
  try {
    for (const [name, script] of Object.entries(programs)) {
      writeFileSync(join(dir, name), `#!/bin/sh\n${script}\n`);
      chmodSync(join(dir, name), 0o755);
    }
    process.env.PATH = `${dir}:${before}`;
    return lookup();
  } finally {
    process.env.PATH = before;
    rmSync(dir, { recursive: true, force: true });
  }
}
mock.module("./services/os-mapping-eligibility", () => ({
  ...realEligibility,
  resolveEligibilityPolicy: (...args: Parameters<typeof realResolvePolicy>) => {
    const fails = nextPolicyFails;
    nextPolicyFails = false;
    return fails
      ? withFailingGetent(() => realResolvePolicy(...args))
      : realResolvePolicy(...args);
  },
  gatherOsAccountFacts: (...args: Parameters<typeof realGatherFacts>) => {
    const [username] = args;
    if (failingLookups.has(username)) {
      return withFailingGetent(() => realGatherFacts(...args));
    }
    const scripted = scriptedLookups.get(username);
    if (scripted) {
      nextPolicyFails = scripted.policyFails;
      return withPrograms({ getent: scripted.getent, id: scripted.id }, () =>
        realGatherFacts(...args),
      );
    }
    const account = standInAccounts.get(username);
    if (!account) return realGatherFacts(...args);
    const policy = realResolvePolicy(process.env);
    return {
      exists: true,
      username,
      uid: account.uid,
      gid: account.gid,
      loginShell: "/bin/bash",
      home: "/nonexistent-dk-rs-home",
      groupGids: [account.gid, policy.requiredGroupGid],
      canWriteProtectedPath: false,
    };
  },
}));

const TEAM = "test-team";
const AUD = "our-app";
const NAMESPACE = "dkrestart";
const WEB_ORIGIN = "https://deckterm.example.test";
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
  "TRUSTED_ORIGINS",
  "DECKTERM_PREFLIGHT",
  "DECKTERM_TRUSTED_TEAM",
  "DECKTERM_OIDC_REQUIRED",
] as const;
const previousEnv: Record<string, string | undefined> = {};
for (const key of ENV_KEYS) previousEnv[key] = process.env[key];
const originalFetch = globalThis.fetch;
const dirs: string[] = [];

let app: { fetch: (req: Request) => Response | Promise<Response> };
let db: import("bun:sqlite").Database;
let signJwt: (sub: string) => Promise<string>;
let reconcileSessionsOnStartup: (db: import("bun:sqlite").Database) => Promise<number>;
let serverModule: typeof import("./server");
let workDir = "";
const sharedCalls: string[] = [];
// 14 December 2026: the shared tmux session of a row opened before isolation
// is ended at start-up: first whether it is there (liveness, default
// "alive"), then one exact stop. Per session name: what the stop answers
// ("ok", "fail" or "hang"); a name not listed throws, as every other
// question does.
const sharedKillAnswers = new Map<string, "ok" | "fail" | "hang" | "defer">();
// "defer": the stop answers "ended" only when the test says so.
const deferredSharedStops: Array<() => void> = [];
const sharedLivenessAnswers = new Map<string, "alive" | "missing" | "unknown" | "late">();
// Per session name: run before the liveness answer (a row ended meanwhile).
const sharedLivenessHooks = new Map<string, () => void | Promise<void>>();
// The limit each liveness question and stop was given.
const sharedLimits: number[] = [];
// When each stop was asked.
const sharedStopAt = new Map<string, number>();
// The start-up log lines of the isolation branch, while a block records them.
const startupLogLines: string[] = [];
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

  const parent = mkdtempSync(join(tmpdir(), "dk-restart-"));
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
  delete process.env.DECKTERM_PUBLISH_MODE;
  delete process.env.DECKTERM_LEGACY_NO_BOOTSTRAP;
  delete process.env.DECKTERM_OS_ISOLATION;
  delete process.env.DECKTERM_PREFLIGHT;
  delete process.env.DECKTERM_TRUSTED_TEAM;
  delete process.env.DECKTERM_OIDC_REQUIRED;
  // Read when the server loads; the web server that the socket tests start
  // requires it with Access on.
  process.env.TRUSTED_ORIGINS = WEB_ORIGIN;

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
  serverModule = server;
  reconcileSessionsOnStartup = server.reconcileSessionsOnStartup;
  app = server.createWebApp();
  const state = await initializeFoundationState({
    stateDir,
    allowedFileRoots: [workDir],
    env: {},
  });
  db = state.db;
  statusOf = (id) => status(id);

  // Every question to the shared tmux server is recorded: none may be about
  // a brokered row.
  const { TmuxTerminalBackend } = await import("./services/tmux-terminal-backend");
  for (const method of [
    "sessionLiveness",
    "getSessionInfo",
    "capture",
    "attach",
    "listSessions",
    "sessionExists",
    "kill",
    "sessionLivenessWithin",
    "stopSessionExact",
  ] as const) {
    spyOn(TmuxTerminalBackend.prototype, method).mockImplementation((async (
      ...args: unknown[]
    ) => {
      sharedCalls.push(`${method}:${String(args[0])}`);
      const name = String(args[0]);
      const limit = Number(args[1]);
      if (method === "stopSessionExact" && sharedKillAnswers.has(name)) {
        sharedLimits.push(limit);
        sharedStopAt.set(name, Date.now());
        const answer = sharedKillAnswers.get(name);
        if (answer === "ok") return "ended";
        // "hang": the stop does not answer; the real backend kills its tmux
        // client at the limit and says so.
        if (answer === "hang") return Bun.sleep(limit).then(() => "no_answer");
        if (answer === "defer") {
          return new Promise<string>((resolve) => deferredSharedStops.push(() => resolve("ended")));
        }
        return "failed";
      }
      if (method === "sessionLivenessWithin") {
        sharedLimits.push(limit);
        await sharedLivenessHooks.get(name)?.();
        const answer = sharedLivenessAnswers.get(name) ?? "alive";
        if (answer === "late") {
          // Answers only after the start-up deadline (the stand-in ignores
          // its limit), so the lane meets a start-up that stopped waiting.
          await Bun.sleep(STARTUP_DEADLINE_MS + 300);
          return { liveness: "alive", timedOut: false };
        }
        return { liveness: answer, timedOut: false };
      }
      throw new Error(`the shared tmux backend was asked: ${method}`);
    }) as never);
  }
});

afterAll(() => {
  if (previousDeadline === undefined) delete process.env.DECKTERM_STARTUP_TMUX_TIMEOUT_MS;
  else process.env.DECKTERM_STARTUP_TMUX_TIMEOUT_MS = previousDeadline;
  globalThis.fetch = originalFetch;
  for (const key of ENV_KEYS) {
    if (previousEnv[key] === undefined) delete process.env[key];
    else process.env[key] = previousEnv[key];
  }
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function person(name: string, uid: number, opts: { map?: boolean } = {}): string {
  const userId = createInvitedUser(db, {
    provider: "cloudflare_access",
    issuer: TEAM,
    subject: `${name}-sub`,
    role: "member",
  }).user.id;
  if (opts.map !== false) {
    standInAccounts.set(`dk-rs-${name}`, { uid, gid: uid });
    createOsMapping(db, {
      userId,
      osUsername: `dk-rs-${name}`,
      osUid: uid,
      osGid: uid,
      createdBy: "test",
    });
  }
  return userId;
}

/** An active brokered row (what a session looks like after a restart). */
function row(id: string, userId: string, osUid: number, execKind: "brokered" | "legacy" = "brokered") {
  recordTerminalSession(db, {
    id,
    actorUserId: userId,
    cwd: workDir,
    status: "active",
    execKind,
    osUid: execKind === "brokered" ? osUid : null,
  });
}

/** A company sign-in session row of this person (seeded as the sign-in
 *  route would leave it). */
function signIn(id: string, userId: string) {
  const now = Date.now();
  db.query(
    `INSERT INTO auth_sessions
       (id, handle_hash, user_id, provider, issuer, subject, email, user_agent,
        config_fingerprint, created_at, last_activity_at, idle_expires_at, expires_at)
     VALUES (?, ?, ?, 'oidc', 'https://issuer.test', ?, NULL, 'test', 'fp', ?, ?, ?, ?)`,
  ).run(id, `hash-${id}`, userId, `subject-${id}`, now, now, now + 3_600_000, now + 86_400_000);
}

function signInRevoked(id: string): string | null {
  const found = db
    .query("SELECT revoke_reason FROM auth_sessions WHERE id = ?")
    .get(id) as { revoke_reason: string | null } | null;
  return found?.revoke_reason ?? null;
}

function bind(id: string, userId: string, name: string, uid: number, created: number) {
  const ok = recordBrokeredSessionBinding(db, {
    terminalId: id,
    userId,
    osUsername: `dk-rs-${name}`,
    osUid: uid,
    osGid: uid,
    mappingUpdatedAt: getOsMappingVersion(db, userId)!,
    tmuxSessionName: sessionName(id),
    tmuxSessionCreated: created,
    brokerProtocol: 3,
  });
  if (!ok) throw new Error(`binding not written for ${id}`);
}

const proven = (uid: number, pid: number) => ({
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

function auditData(id: string): unknown {
  const found = db
    .query("SELECT data_json FROM audit_events WHERE resource_id = ? ORDER BY rowid DESC LIMIT 1")
    .get(id) as { data_json: string | null } | null;
  return found?.data_json ? JSON.parse(found.data_json) : null;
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

async function until(check: () => boolean, ms = 10_000) {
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

const kills = (id: string, uid: number) =>
  execCalls.filter(
    (call) =>
      call.uid === uid &&
      call.profileArgs[0] === "kill-session" &&
      call.profileArgs.includes(sessionName(id)),
  );

/** The terminals this person's list names. */
async function listAs(name: string): Promise<string[]> {
  const res = await app.fetch(
    new Request("http://deckterm.test/api/terminals", {
      headers: { "cf-access-jwt-assertion": await signJwt(`${name}-sub`) },
    }),
  );
  expect(res.status).toBe(200);
  return ((await res.json()) as Array<{ id: string }>).map((terminal) => terminal.id);
}

describe("start-up under isolation", () => {
  let users: Record<string, string> = {};
  let reconciled = 0;

  beforeAll(async () => {
    process.env.DECKTERM_OS_ISOLATION = "1";
    users = {
      alice: person("alice", 62001),
      bob: person("bob", 62002),
      carol: person("carol", 62003),
      dave: person("dave", 62004),
      erin: person("erin", 62005),
      frank: person("frank", 62006),
      gina: person("gina", 62007),
      hank: person("hank", 62008),
      ivy: person("ivy", 62009),
      mia: person("mia", 62010, { map: false }),
      nora: person("nora", 62011, { map: false }),
      olga: person("olga", 62012),
    };
    // alice: one session that passes every check, one replaced, one legacy row.
    row("rs-alice-1", users.alice, 62001);
    bind("rs-alice-1", users.alice, "alice", 62001, NOW - 100);
    row("rs-alice-2", users.alice, 62001);
    bind("rs-alice-2", users.alice, "alice", 62001, NOW - 90);
    row("rs-alice-legacy", users.alice, 62001, "legacy");
    verifyAnswers.set(62001, proven(62001, 5001));
    listAnswers.set(
      62001,
      `${sessionName("rs-alice-1")}\t${NOW - 100}\t5001\n${sessionName("rs-alice-2")}\t${NOW - 10}\t5001\n`,
    );
    // bob: disabled while the server was stopped.
    row("rs-bob-1", users.bob, 62002);
    bind("rs-bob-1", users.bob, "bob", 62002, NOW - 100);
    setUserDisabled(db, { userId: users.bob, disabled: true });
    verifyAnswers.set(62002, proven(62002, 5002));
    listAnswers.set(62002, `${sessionName("rs-bob-1")}\t${NOW - 100}\t5002\n`);
    // carol: the broker gives no answer (a timeout reads as null).
    row("rs-carol-1", users.carol, 62003);
    bind("rs-carol-1", users.carol, "carol", 62003, NOW - 100);
    // dave: re-mapped (same account) while stopped: the version changed.
    row("rs-dave-1", users.dave, 62004);
    bind("rs-dave-1", users.dave, "dave", 62004, NOW - 100);
    db.query("UPDATE user_os_mappings SET updated_at = ? WHERE user_id = ?").run(
      "2099-01-01T00:00:00.000Z",
      users.dave,
    );
    verifyAnswers.set(62004, proven(62004, 5004));
    listAnswers.set(62004, `${sessionName("rs-dave-1")}\t${NOW - 100}\t5004\n`);
    // erin: the scope is gone (a reboot).
    row("rs-erin-1", users.erin, 62005);
    bind("rs-erin-1", users.erin, "erin", 62005, NOW - 100);
    verifyAnswers.set(62005, { ...proven(62005, 5005), scopeActive: false, serverProven: null, listenerPid: null });
    // frank: a server he started himself answers on his socket.
    row("rs-frank-1", users.frank, 62006);
    bind("rs-frank-1", users.frank, "frank", 62006, NOW - 100);
    verifyAnswers.set(62006, { ...proven(62006, 5006), serverProven: false, processIsRecorded: false });
    listAnswers.set(62006, `${sessionName("rs-frank-1")}\t${NOW - 100}\t5006\n`);
    // gina: a row made before the upgrade (no binding).
    row("rs-gina-1", users.gina, 62007);
    verifyAnswers.set(62007, proven(62007, 5007));
    listAnswers.set(62007, `${sessionName("rs-gina-1")}\t${NOW - 100}\t5007\n`);
    // hank: mapping suspended while stopped.
    row("rs-hank-1", users.hank, 62008);
    bind("rs-hank-1", users.hank, "hank", 62008, NOW - 100);
    suspendOsMapping(db, { userId: users.hank, reason: "test" });
    // ivy: the account's uid changed (drift).
    row("rs-ivy-1", users.ivy, 62009);
    bind("rs-ivy-1", users.ivy, "ivy", 62009, NOW - 100);
    standInAccounts.set("dk-rs-ivy", { uid: 62999, gid: 62009 });
    // mia: no mapping at all; her row names a uid nobody maps.
    row("rs-mia-1", users.mia, 62010);
    // gina again: a second row without a binding whose own unit the broker
    // cannot prove stopped (review P2-1).
    row("rs-gina-2", users.gina, 62007);
    unitKillAnswers.set("rs-gina-2", 71);
    // nora: disabled while stopped, with no mapping. She and bob each hold a
    // company sign-in session (review P2-2).
    row("rs-nora-1", users.nora, 62011);
    setUserDisabled(db, { userId: users.nora, disabled: true });
    signIn("signin-bob", users.bob);
    signIn("signin-nora", users.nora);
    signIn("signin-alice", users.alice);
    // olga: the lookup of her account ends with an error.
    row("rs-olga-1", users.olga, 62012);
    bind("rs-olga-1", users.olga, "olga", 62012, NOW - 100);
    failingLookups.add("dk-rs-olga");
    // The legacy row's session in the shared tmux server ends when asked.
    sharedKillAnswers.set(sessionName("rs-alice-legacy"), "ok");

    const logSpy = spyOn(console, "log").mockImplementation((...args: unknown[]) => {
      const line = args.map(String).join(" ");
      if (line.startsWith("[reconciliation] isolation:")) startupLogLines.push(line);
    });
    try {
      reconciled = await reconcileSessionsOnStartup(db);
    } finally {
      logSpy.mockRestore();
    }
  }, SLOW_MACHINE_TIMEOUT_MS);

  test("a session that passes every check stays active and gets one isolation_reconcile_adopted row; the shared tmux backend is never asked about a brokered row", () => {
    expect(status("rs-alice-1")).toBe("active");
    expect(auditRows("rs-alice-1")).toEqual([
      ["session.reconcile_adopted", "allow", "isolation_reconcile_adopted"],
    ]);
    // Its only calls are about the legacy row's own session (below).
    expect(sharedCalls).toEqual([
      `sessionLivenessWithin:${sessionName("rs-alice-legacy")}`,
      `stopSessionExact:${sessionName("rs-alice-legacy")}`,
    ]);
  });

  test("the row opened before isolation is asked whether its shared tmux session is there, has it stopped exactly once, then is ended; its audit row says the session was ended", () => {
    expect(sharedCalls.filter((call) => call.endsWith(sessionName("rs-alice-legacy")))).toEqual([
      `sessionLivenessWithin:${sessionName("rs-alice-legacy")}`,
      `stopSessionExact:${sessionName("rs-alice-legacy")}`,
    ]);
    // Each of the two tmux clients has its own limit, a quarter of the
    // start-up deadline (limits, not a total time bound).
    expect(sharedLimits).toEqual([STARTUP_DEADLINE_MS / 4, STARTUP_DEADLINE_MS / 4]);
    expect(status("rs-alice-legacy")).toBe("ended");
    expect(auditData("rs-alice-legacy")).toEqual({
      execKind: "legacy",
      osUid: null,
      detail: "not_brokered",
      sharedSession: "ended",
    });
  });

  test("the start-up line says how many earlier terminals were ended with their sessions", () => {
    expect(startupLogLines).toHaveLength(1);
    expect(startupLogLines[0]).toContain("(1 opened before isolation, 1 of them with their tmux session ended)");
  });

  test("each other row is ended with exactly one reason", () => {
    const expected: Record<string, [string, string, string]> = {
      "rs-alice-2": ["session.reconcile_denied", "deny", "isolation_reconcile_session_replaced"],
      "rs-alice-legacy": ["session.reconcile_denied", "deny", "isolation_reconcile_legacy_row"],
      "rs-bob-1": ["terminal.revoked", "allow", "isolation_reconcile_user_disabled"],
      "rs-dave-1": ["session.reconcile_denied", "deny", "isolation_reconcile_mapping_changed"],
      "rs-erin-1": ["session.reconcile_denied", "deny", "isolation_reconcile_missing"],
      "rs-frank-1": ["session.reconcile_denied", "deny", "isolation_reconcile_foreign_server"],
      "rs-gina-1": ["session.reconcile_denied", "deny", "isolation_reconcile_unbound"],
      "rs-hank-1": ["terminal.revoked", "allow", "isolation_reconcile_mapping_changed"],
      "rs-ivy-1": ["terminal.revoked", "allow", "isolation_reconcile_drift"],
      "rs-mia-1": ["session.reconcile_denied", "deny", "isolation_reconcile_mapping_changed"],
      "rs-nora-1": ["session.reconcile_denied", "deny", "isolation_reconcile_user_disabled"],
    };
    for (const [id, audit] of Object.entries(expected)) {
      expect({ id, status: status(id), audit: auditRows(id) }).toEqual({
        id,
        status: "ended",
        audit: [audit],
      });
    }
    expect(reconciled).toBe(Object.keys(expected).length);
  });

  test("a row without a binding has its own unit stopped before the row is ended, and no other row's unit is (review P2-1)", () => {
    expect(statusAtUnitKill.get("rs-gina-1")).toBe("active");
    expect(status("rs-gina-1")).toBe("ended");
    expect(
      killCalls
        .filter((target) => "session" in (target as object))
        .map((target) => (target as { session: string }).session)
        .sort(),
    ).toEqual(["rs-gina-1", "rs-gina-2"]);
  });

  test("a row whose own unit cannot be proven stopped stays active with no isolation_reconcile_unbound row", () => {
    expect(statusAtUnitKill.get("rs-gina-2")).toBe("active");
    expect(status("rs-gina-2")).toBe("active");
    expect(auditRows("rs-gina-2")).toEqual([]);
    // Its tmux session is not killed either: nothing was ended.
    expect(kills("rs-gina-2", 62007)).toEqual([]);
  });

  test("a person disabled while the server was stopped loses their sign-in sessions, with or without a mapping (review P2-2)", () => {
    expect(signInRevoked("signin-bob")).toBe("user_disabled");
    expect(signInRevoked("signin-nora")).toBe("user_disabled");
    expect(signInRevoked("signin-alice")).toBeNull();
  });

  test("a broker timeout leaves the row active with no audit row", () => {
    expect(status("rs-carol-1")).toBe("active");
    expect(auditRows("rs-carol-1")).toEqual([]);
  });

  test("scopes are stopped only for the revocation reasons, each under the mapping's own uid", () => {
    expect(
      killCalls
        .filter((target) => "tmuxServerUid" in (target as object))
        .map((target) => JSON.stringify(target))
        .sort(),
    ).toEqual(
      [
        { tmuxServerUid: 62002 },
        { tmuxServerUid: 62008 },
        { tmuxServerUid: 62009 },
      ].map((target) => JSON.stringify(target)),
    );
  });

  test("drift suspends the mapping with the resolver's reason", () => {
    const mapping = db
      .query("SELECT status, suspend_reason FROM user_os_mappings WHERE user_id = ?")
      .get(users.ivy) as { status: string; suspend_reason: string };
    expect(mapping).toEqual({ status: "suspended", suspend_reason: "os_mapping_drift" });
  });

  test("an account that could not be checked at start-up keeps its link and its session: nothing is suspended, ended or stopped", () => {
    expect(
      db
        .query("SELECT status, suspend_reason FROM user_os_mappings WHERE user_id = ?")
        .get(users.olga),
    ).toEqual({ status: "active", suspend_reason: null });
    expect(status("rs-olga-1")).toBe("active");
    expect(auditRows("rs-olga-1")).toEqual([]);
    expect(
      killCalls.filter((target) => (target as { tmuxServerUid?: number }).tmuxServerUid === 62012),
    ).toEqual([]);
    expect(kills("rs-olga-1", 62012)).toEqual([]);
  });

  test("the broker is asked only about accounts whose rows passed every local check", () => {
    // bob, dave, gina (no binding), hank, ivy and mia are decided without it.
    expect([...new Set(verifyCalls)].sort()).toEqual([62001, 62003, 62005, 62006]);
  });

  test("a replaced session and a row made before the upgrade have their tmux session killed as their own account", async () => {
    expect(await until(() => kills("rs-alice-2", 62001).length === 1)).toBe(true);
    expect(await until(() => kills("rs-gina-1", 62007).length === 1)).toBe(true);
    // Nothing else is killed: not the adopted session, not the foreign one.
    expect(kills("rs-alice-1", 62001)).toEqual([]);
    expect(kills("rs-frank-1", 62006)).toEqual([]);
  }, SLOW_MACHINE_TIMEOUT_MS);

  test("the adopted session is attached in the background through the person's own backend, without a second audit row", async () => {
    expect(await until(() => attachSpawnsOf("rs-alice-1").length === 1)).toBe(true);
    expect(attachSpawnsOf("rs-alice-1")[0].uid).toBe(62001);
    expect(auditRows("rs-alice-1")).toEqual([
      ["session.reconcile_adopted", "allow", "isolation_reconcile_adopted"],
    ]);
    expect(sharedCalls).toEqual([
      `sessionLivenessWithin:${sessionName("rs-alice-legacy")}`,
      `stopSessionExact:${sessionName("rs-alice-legacy")}`,
    ]);
  }, SLOW_MACHINE_TIMEOUT_MS);

  test("once the account can be checked again, opening the list attaches the session that start-up left alone", async () => {
    failingLookups.delete("dk-rs-olga");
    verifyAnswers.set(62012, proven(62012, 5012));
    listAnswers.set(62012, `${sessionName("rs-olga-1")}\t${NOW - 100}\t5012\n`);
    const res = await app.fetch(
      new Request("http://deckterm.test/api/terminals", {
        headers: { "cf-access-jwt-assertion": await signJwt("olga-sub") },
      }),
    );
    expect(res.status).toBe(200);
    expect(attachSpawnsOf("rs-olga-1").map((call) => call.uid)).toEqual([62012]);
    expect(status("rs-olga-1")).toBe("active");
    expect(auditRows("rs-olga-1")).toEqual([
      ["session.reconcile_adopted", "allow", "isolation_reconcile_adopted"],
    ]);
  }, SLOW_MACHINE_TIMEOUT_MS);

  test("a GET /api/terminals for a row left unknown at start-up judges it again and attaches it through the per-user backend", async () => {
    verifyAnswers.set(62003, proven(62003, 5003));
    listAnswers.set(62003, `${sessionName("rs-carol-1")}\t${NOW - 100}\t5003\n`);
    const res = await app.fetch(
      new Request("http://deckterm.test/api/terminals", {
        headers: { "cf-access-jwt-assertion": await signJwt("carol-sub") },
      }),
    );
    expect(res.status).toBe(200);
    const body = (await res.json()) as Array<{ id: string }> | { terminals?: Array<{ id: string }> };
    const listed = Array.isArray(body) ? body : (body.terminals ?? []);
    expect(listed.map((t) => t.id)).toContain("rs-carol-1");
    expect(attachSpawnsOf("rs-carol-1").map((call) => call.uid)).toEqual([62003]);
    expect(status("rs-carol-1")).toBe("active");
    expect(auditRows("rs-carol-1")).toEqual([
      ["session.reconcile_adopted", "allow", "isolation_reconcile_adopted"],
    ]);
    // Neither the judgement nor the attach went to the shared server. (The
    // runtime sync that GET runs afterwards still asks it for pane info, for
    // every brokered terminal: design 1.2 item 5, slice I10.)
    expect(
      sharedCalls.filter(
        (call) =>
          /^(sessionLiveness|sessionLivenessWithin|attach|listSessions|sessionExists|kill|stopSessionExact):/.test(call) &&
          !call.endsWith(sessionName("rs-alice-legacy")),
      ),
    ).toEqual([]);
  });
});

// The socket of a terminal whose recorded session cannot be opened at this
// moment, over a real web server (the upgrade is answered outside the app),
// and the POST with which the page asks why its socket was refused.
describe("opening a session that cannot be restored right now", () => {
  const SENTENCE =
    "This session is still running, but DeckTerm cannot open it right now.";
  const UNAVAILABLE_UPGRADE = { status: 503, text: SENTENCE };
  const UNAVAILABLE_CHECK = {
    status: 503,
    body: {
      error: "Session not available",
      reason: "session_unavailable",
      message: SENTENCE,
    },
  };
  // The attempt to bring it back still runs.
  const RESTORING_CHECK = {
    status: 503,
    body: { ...UNAVAILABLE_CHECK.body, restoring: true },
  };
  let web: Awaited<ReturnType<typeof serverModule.startWebServer>>;

  beforeAll(async () => {
    process.env.DECKTERM_OS_ISOLATION = "1";
    // A session that ran on after its row had ended; its stop waits.
    const lutz = person("lutz", 62513);
    row("rs-lutz-1", lutz, 62513);
    verifyAnswers.set(62513, serverAnswers("rs-lutz-1", 62513, 5513));
    heldSessionKills.add(sessionName("rs-lutz-1"));
    // Nothing is left for this start-up to judge.
    db.query("UPDATE terminal_sessions SET status = 'ended' WHERE status = 'active'").run();
    web = await serverModule.startWebServer("127.0.0.1", 0);
  }, SLOW_MACHINE_TIMEOUT_MS);

  afterAll(async () => {
    // Stopped before the next block, so none of its timers run beside it.
    await Promise.race([web?.stop(true), Bun.sleep(5_000)]);
  }, SLOW_MACHINE_TIMEOUT_MS);

  const socketUrl = (id: string) => `http://127.0.0.1:${web.port}/ws/terminals/${id}`;
  const headersOf = async (sub: string) => ({
    Origin: WEB_ORIGIN,
    "cf-access-jwt-assertion": await signJwt(sub),
  });

  /** What an upgrade that is refused answers. */
  async function upgrade(id: string, sub: string) {
    const res = await fetch(socketUrl(id), {
      headers: { ...(await headersOf(sub)), connection: "Upgrade", upgrade: "websocket" },
      signal: AbortSignal.timeout(5_000),
    });
    return { status: res.status, text: await res.text() };
  }

  /** What the page reads when it asks why its socket was refused. */
  async function check(id: string, sub: string) {
    const res = await fetch(socketUrl(id), {
      method: "POST",
      headers: await headersOf(sub),
      signal: AbortSignal.timeout(5_000),
    });
    const text = await res.text();
    let body: unknown = text;
    try {
      body = JSON.parse(text);
    } catch {}
    return { status: res.status, body };
  }

  async function opensSocket(id: string, sub: string): Promise<boolean> {
    const ws = new WebSocket(socketUrl(id).replace("http", "ws"), {
      headers: await headersOf(sub),
    } as never);
    const opened = await new Promise<boolean>((resolve) => {
      ws.addEventListener("open", () => resolve(true));
      ws.addEventListener("error", () => resolve(false));
    });
    ws.close();
    return opened;
  }

  /** The person's own tmux server is proven and lists this session. */
  function serverAnswers(id: string, uid: number, pid: number) {
    listAnswers.set(uid, `${sessionName(id)}\t${NOW - 100}\t${pid}\n`);
    return proven(uid, pid);
  }

  test("a start looks for sessions left behind by itself, and the port answers while a stop of that look still hangs", async () => {
    try {
      expect(await until(() => heldKillsWaiting.length === 1, 2_000)).toBe(true);
      const health = await fetch(`http://127.0.0.1:${web.port}/api/health`, {
        signal: AbortSignal.timeout(5_000),
      });
      expect(health.status).toBe(200);
      expect(auditRows("rs-lutz-1")).toEqual([]);
    } finally {
      heldSessionKills.clear();
      for (const release of heldKillsWaiting.splice(0)) release();
    }
    expect(await until(() => auditRows("rs-lutz-1").length === 1, 2_000)).toBe(true);
    expect(auditRows("rs-lutz-1")).toEqual([["terminal.end", "allow", "session_left_behind"]]);
    expect(kills("rs-lutz-1", 62513)).toHaveLength(1);
  }, SLOW_MACHINE_TIMEOUT_MS);

  test("the account cannot be looked up: 503 session_unavailable on both, the row stays active, and the same terminal attaches once it can", async () => {
    const petra = person("petra", 62401);
    row("rs-petra-1", petra, 62401);
    bind("rs-petra-1", petra, "petra", 62401, NOW - 100);
    verifyAnswers.set(62401, serverAnswers("rs-petra-1", 62401, 5401));
    failingLookups.add("dk-rs-petra");
    const warnings: string[] = [];
    const warnSpy = spyOn(console, "warn").mockImplementation((...args: unknown[]) => {
      warnings.push(args.map(String).join(" "));
    });
    try {
      expect(await upgrade("rs-petra-1", "petra-sub")).toEqual(UNAVAILABLE_UPGRADE);
      expect(await check("rs-petra-1", "petra-sub")).toEqual(UNAVAILABLE_CHECK);
    } finally {
      warnSpy.mockRestore();
    }
    expect(status("rs-petra-1")).toBe("active");
    expect(auditRows("rs-petra-1")).toEqual([]);
    // Both asks together: one line about this session.
    expect(warnings.filter((line) => line.includes("not restoring it now"))).toHaveLength(1);

    failingLookups.delete("dk-rs-petra");
    expect(await opensSocket("rs-petra-1", "petra-sub")).toBe(true);
    expect(await check("rs-petra-1", "petra-sub")).toEqual({ status: 200, body: { ok: true } });
    expect(attachSpawnsOf("rs-petra-1").map((call) => call.uid)).toEqual([62401]);
    expect(status("rs-petra-1")).toBe("active");
  }, SLOW_MACHINE_TIMEOUT_MS);

  test("a lookup of a person's Unix account that keeps failing is logged once a minute, and one person's does not hold back another's", async () => {
    for (const [name, uid] of [["vera", 62411], ["walt", 62412]] as const) {
      const userId = person(name, uid);
      row(`rs-${name}-1`, userId, uid);
      bind(`rs-${name}-1`, userId, name, uid, NOW - 100);
      failingLookups.add(`dk-rs-${name}`);
    }
    const realNow = Date.now.bind(Date);
    let ahead = 0;
    const clock = spyOn(Date, "now").mockImplementation(() => realNow() + ahead);
    const lines: string[] = [];
    const warnSpy = spyOn(console, "warn").mockImplementation((...args: unknown[]) => {
      const line = args.map(String).join(" ");
      if (line.includes("a lookup for a person's Unix account failed")) lines.push(line);
    });
    const failsFor = async (name: string) => {
      expect(await check(`rs-${name}-1`, `${name}-sub`)).toEqual(UNAVAILABLE_CHECK);
      return lines.length;
    };
    try {
      expect(await failsFor("vera")).toBe(1);
      expect(await failsFor("vera")).toBe(1);
      expect(await failsFor("walt")).toBe(2);
      ahead = 61_000;
      expect(await failsFor("vera")).toBe(3);
      expect(await failsFor("vera")).toBe(3);
    } finally {
      warnSpy.mockRestore();
      clock.mockRestore();
      failingLookups.delete("dk-rs-vera");
      failingLookups.delete("dk-rs-walt");
      db.query("UPDATE terminal_sessions SET status = 'ended' WHERE id IN ('rs-vera-1', 'rs-walt-1')").run();
    }
    expect(lines[0]).toStartWith(
      "[reconciliation] isolation: a lookup for a person's Unix account failed (",
    );
    expect(new Set(lines).size).toBe(1);
  }, SLOW_MACHINE_TIMEOUT_MS);

  test("another person, administrator or not, gets the refusal of an open terminal, word for word, and never learns that the session is unavailable", async () => {
    const rosa = person("rosa", 62402);
    person("sven", 62403);
    row("rs-rosa-1", rosa, 62402);
    bind("rs-rosa-1", rosa, "rosa", 62402, NOW - 100);
    // Her own tmux server gives no answer (a timeout reads as null).
    verifyAnswers.set(62402, null);
    const answers = async (sub: string) => [
      await upgrade("rs-rosa-1", sub),
      await check("rs-rosa-1", sub),
    ];

    const whileUnavailable = [await answers("sven-sub"), await answers(ownerSub)];
    expect(auditRows("rs-rosa-1")).toEqual(
      Array.from({ length: 4 }, () => ["terminal.attach", "deny", "foreign_person_terminal"]),
    );
    expect(await upgrade("rs-rosa-1", "rosa-sub")).toEqual(UNAVAILABLE_UPGRADE);

    verifyAnswers.set(62402, serverAnswers("rs-rosa-1", 62402, 5402));
    expect(await opensSocket("rs-rosa-1", "rosa-sub")).toBe(true);
    const whileOpen = [await answers("sven-sub"), await answers(ownerSub)];
    expect(whileUnavailable).toEqual(whileOpen);
    for (const [refused, asked] of whileOpen) {
      expect(refused).toEqual({ status: 403, text: "Forbidden" });
      expect(asked).toMatchObject({ status: 403, body: { reason: "foreign_person_terminal" } });
    }
  }, SLOW_MACHINE_TIMEOUT_MS);

  /** How often this account's own tmux server was asked anything. */
  const askedOf = (uid: number) =>
    verifyCalls.filter((asked) => asked === uid).length +
    execCalls.filter((call) => call.uid === uid).length;

  test("a caller without a right starts no restore: 403 at once, nobody is asked about the session and its row stays as it is", async () => {
    const ruth = person("ruth", 62441);
    person("sten", 62442);
    row("rs-ruth-1", ruth, 62441);
    bind("rs-ruth-1", ruth, "ruth", 62441, NOW - 100);
    // Whoever has this row judged finds the session gone, and the row ends.
    verifyAnswers.set(62441, {
      ...proven(62441, 5441),
      scopeActive: false,
      serverProven: null,
      listenerPid: null,
    });
    for (const sub of ["sten-sub", ownerSub]) {
      expect(await upgrade("rs-ruth-1", sub)).toEqual({ status: 403, text: "Forbidden" });
      expect(await check("rs-ruth-1", sub)).toMatchObject({
        status: 403,
        body: { reason: "foreign_person_terminal" },
      });
    }
    expect([askedOf(62441), status("rs-ruth-1")]).toEqual([0, "active"]);
    expect(auditRows("rs-ruth-1")).toEqual(
      Array.from({ length: 4 }, () => ["terminal.attach", "deny", "foreign_person_terminal"]),
    );

    expect((await upgrade("rs-ruth-1", "ruth-sub")).status).toBe(404);
    expect([askedOf(62441), status("rs-ruth-1")]).toEqual([1, "ended"]);
  }, SLOW_MACHINE_TIMEOUT_MS);

  test("a disabled person gets 403 for every terminal id, known or not, and nobody is asked; their tries share one audit row in 10 minutes", async () => {
    const dora = person("dora", 62443);
    const egon = person("egon", 62444);
    for (const [id, userId, name, uid] of [
      ["rs-dora-1", dora, "dora", 62443],
      ["rs-dora-ended", dora, "dora", 62443],
      ["rs-egon-1", egon, "egon", 62444],
    ] as const) {
      row(id, userId, uid);
      bind(id, userId, name, uid, NOW - 100);
      verifyAnswers.set(uid, serverAnswers(id, uid, uid - 50_000));
    }
    db.query("UPDATE terminal_sessions SET status = 'ended' WHERE id = 'rs-dora-ended'").run();
    setUserDisabled(db, { userId: dora, disabled: true });
    const stopsBefore = killCalls.length;
    const rows = () =>
      (
        db
          .query(
            `SELECT action, resource_type, resource_id, decision, reason, data_json
             FROM audit_events WHERE actor_user_id = ? ORDER BY rowid`,
          )
          .all(dora) as Array<Record<string, string>>
      ).map(({ data_json, ...rest }): Record<string, unknown> => ({
        ...rest,
        data: JSON.parse(data_json!),
      }));
    const refusal = {
      action: "terminal.attach",
      resource_type: "terminal",
      decision: "deny",
      reason: "user_disabled",
    };
    let now = 0;
    disabledPersonPace.reset(() => now);
    try {
      for (const id of ["rs-dora-1", "rs-dora-ended", "rs-egon-1", "rs-nobody-recorded"]) {
        expect([id, await upgrade(id, "dora-sub")]).toEqual([id, { status: 403, text: "Forbidden" }]);
        expect(await check(id, "dora-sub")).toMatchObject({
          status: 403,
          body: { reason: "user_disabled", capability: "terminal.attach", resourceId: id },
        });
      }
      expect([askedOf(62443), askedOf(62444), killCalls.length - stopsBefore]).toEqual([0, 0, 0]);
      expect([status("rs-dora-1"), status("rs-egon-1")]).toEqual(["active", "active"]);
      expect(rows()).toEqual([{ ...refusal, resource_id: "rs-dora-1", data: { suppressed: 0 } }]);

      now = 10 * 60_000;
      await check("rs-nobody-recorded", "dora-sub");
      now = 20 * 60_000;
      // An id that somebody made up is kept only up to its first 128 characters.
      await upgrade("n".repeat(300), "dora-sub");
      const whole = "n".repeat(127) + "o";
      now = 30 * 60_000;
      await upgrade(whole, "dora-sub");
      now = 40 * 60_000;
      await check(`${whole}p`, "dora-sub");
      expect(rows().slice(1)).toEqual([
        { ...refusal, resource_id: "rs-nobody-recorded", data: { check: true, suppressed: 7 } },
        { ...refusal, resource_id: "n".repeat(128), data: { suppressed: 0 } },
        { ...refusal, resource_id: whole, data: { suppressed: 0 } },
        { ...refusal, resource_id: whole, data: { check: true, suppressed: 0 } },
      ]);
    } finally {
      disabledPersonPace.reset();
    }
  }, SLOW_MACHINE_TIMEOUT_MS);

  test("a disabled person is refused also when the audit row cannot be written: one line in the log, and the next refusal has the row", async () => {
    const fred = person("fred", 62445);
    setUserDisabled(db, { userId: fred, disabled: true });
    disabledPersonPace.reset();
    const lines: string[] = [];
    const errors = spyOn(console, "error").mockImplementation((...args: unknown[]) => {
      lines.push(args.map(String).join(" "));
    });
    db.exec(
      `CREATE TRIGGER no_row_in_this_test BEFORE INSERT ON audit_events
       WHEN NEW.actor_user_id = '${fred}' BEGIN SELECT RAISE(ABORT, 'not now'); END`,
    );
    try {
      expect(await upgrade("rs-fred-1", "fred-sub")).toEqual({ status: 403, text: "Forbidden" });
    } finally {
      db.exec("DROP TRIGGER no_row_in_this_test");
      errors.mockRestore();
    }
    expect(lines.filter((line) => line.startsWith("[account] the row of a refused request could not be written"))).toHaveLength(1);
    expect((await upgrade("rs-fred-1", "fred-sub")).status).toBe(403);
    expect(auditRows("rs-fred-1")).toEqual([["terminal.attach", "deny", "user_disabled"]]);
    expect(auditData("rs-fred-1")).toEqual({ suppressed: 1 });
  }, SLOW_MACHINE_TIMEOUT_MS);

  test("the request of somebody who may not open a linked view does not end it; its person's own request does", async () => {
    const liv = person("liv", 62446);
    person("knut", 62447);
    verifyAnswers.set(62446, proven(62446, 5446));
    row("rs-liv-1", liv, 62446);
    db.query("UPDATE terminal_sessions SET status = 'ended' WHERE id = 'rs-liv-1'").run();
    recordLinkedViewSession(db, {
      id: "rs-liv-view",
      actorUserId: liv,
      cwd: workDir,
      status: "active",
      execKind: "brokered",
      osUid: 62446,
      sourceTerminalId: "rs-liv-1",
      sourceSessionName: sessionName("rs-liv-1"),
    });
    for (const sub of ["knut-sub", ownerSub]) {
      expect((await upgrade("rs-liv-view", sub)).status).toBe(403);
      expect((await check("rs-liv-view", sub)).status).toBe(403);
    }
    await Bun.sleep(200);
    expect([kills("rs-liv-1", 62446).length, status("rs-liv-view")]).toEqual([0, "active"]);

    // The end is not waited for: the view is still recorded as running.
    expect(await check("rs-liv-view", "liv-sub")).toEqual(UNAVAILABLE_CHECK);
    expect(await until(() => status("rs-liv-view") === "ended")).toBe(true);
    expect(kills("rs-liv-1", 62446)).toHaveLength(1);
    expect((await check("rs-liv-view", "liv-sub")).status).toBe(404);
  }, SLOW_MACHINE_TIMEOUT_MS);

  test("permission is asked again after a restore that was waited for: a person who is disabled meanwhile gets 403", async () => {
    const pia = person("pia", 62448);
    row("rs-pia-1", pia, 62448);
    bind("rs-pia-1", pia, "pia", 62448, NOW - 100);
    let answer: (facts: unknown) => void = () => {};
    verifyAnswers.set(62448, new Promise((resolve) => (answer = resolve)));
    const answers = Promise.all([upgrade("rs-pia-1", "pia-sub"), check("rs-pia-1", "pia-sub")]);
    expect(await until(() => verifyCalls.includes(62448))).toBe(true);
    await Bun.sleep(100);
    setUserDisabled(db, { userId: pia, disabled: true });
    answer(serverAnswers("rs-pia-1", 62448, 5448));
    const [refused, asked] = await answers;
    expect(refused).toEqual({ status: 403, text: "Forbidden" });
    expect(asked).toMatchObject({ status: 403, body: { reason: "user_disabled" } });
    expect(attachSpawnsOf("rs-pia-1")).toEqual([]);
    expect(status("rs-pia-1")).toBe("active");
  }, SLOW_MACHINE_TIMEOUT_MS);

  test("the page's question does not wait for a server that stays silent: 503 session_unavailable at its limit, and the restore it left running still opens the terminal", async () => {
    // The page gives up on the question after its own limit.
    const { REFUSAL_CHECK_TIMEOUT_MS } = require("../web/reconnect-classify.js") as {
      REFUSAL_CHECK_TIMEOUT_MS: number;
    };
    expect(serverModule.REFUSAL_CHECK_RESTORE_WAIT_MS).toBe(2_500);
    expect(serverModule.REFUSAL_CHECK_RESTORE_WAIT_MS).toBeLessThan(REFUSAL_CHECK_TIMEOUT_MS);

    const tara = person("tara", 62404);
    row("rs-tara-1", tara, 62404);
    bind("rs-tara-1", tara, "tara", 62404, NOW - 100);
    let answer: (facts: unknown) => void = () => {};
    verifyAnswers.set(62404, new Promise((resolve) => (answer = resolve)));
    serverModule.setRefusalCheckRestoreWaitMsForTests(100);
    try {
      // It says that the restore still runs, so the page tries again sooner.
      expect(await check("rs-tara-1", "tara-sub")).toEqual(RESTORING_CHECK);
    } finally {
      serverModule.setRefusalCheckRestoreWaitMsForTests(
        serverModule.REFUSAL_CHECK_RESTORE_WAIT_MS,
      );
    }
    expect(status("rs-tara-1")).toBe("active");
    expect(attachSpawnsOf("rs-tara-1")).toEqual([]);

    answer(serverAnswers("rs-tara-1", 62404, 5404));
    expect(await opensSocket("rs-tara-1", "tara-sub")).toBe(true);
    // The question's restore and the socket's were one.
    expect(attachSpawnsOf("rs-tara-1")).toHaveLength(1);
  }, SLOW_MACHINE_TIMEOUT_MS);

  test("a socket waits for a restore longer than the page's question does, and less than Bun gives an ordinary request", () => {
    expect(serverModule.UPGRADE_RESTORE_WAIT_MS).toBe(8_000);
    expect(serverModule.UPGRADE_RESTORE_WAIT_MS).toBeGreaterThan(
      serverModule.REFUSAL_CHECK_RESTORE_WAIT_MS,
    );
    expect(serverModule.UPGRADE_RESTORE_WAIT_MS).toBeLessThan(BUN_IDLE_TIMEOUT_SECONDS * 1000);
  });

  test("a socket does not wait for a server that stays silent: 503 at its limit, and the restore it left running still opens the terminal", async () => {
    const otto = person("otto", 62451);
    row("rs-otto-1", otto, 62451);
    bind("rs-otto-1", otto, "otto", 62451, NOW - 100);
    let answer: (facts: unknown) => void = () => {};
    verifyAnswers.set(62451, new Promise((resolve) => (answer = resolve)));
    serverModule.setUpgradeRestoreWaitMsForTests?.(100);
    try {
      expect(await upgrade("rs-otto-1", "otto-sub")).toEqual(UNAVAILABLE_UPGRADE);
      // The next try joins the same restore.
      expect(await upgrade("rs-otto-1", "otto-sub")).toEqual(UNAVAILABLE_UPGRADE);
    } finally {
      serverModule.setUpgradeRestoreWaitMsForTests?.(serverModule.UPGRADE_RESTORE_WAIT_MS);
    }
    expect([status("rs-otto-1"), auditRows("rs-otto-1")]).toEqual(["active", []]);
    expect(attachSpawnsOf("rs-otto-1")).toEqual([]);
    expect(verifyCalls.filter((uid) => uid === 62451)).toHaveLength(1);

    answer(serverAnswers("rs-otto-1", 62451, 5451));
    expect(await opensSocket("rs-otto-1", "otto-sub")).toBe(true);
    expect(attachSpawnsOf("rs-otto-1")).toHaveLength(1);
  }, SLOW_MACHINE_TIMEOUT_MS);

  test("a slow restore that ends within the socket's limit opens the terminal, also when the page's question was answered before", async () => {
    const olaf = person("olaf", 62452);
    row("rs-olaf-1", olaf, 62452);
    bind("rs-olaf-1", olaf, "olaf", 62452, NOW - 100);
    let answer: (facts: unknown) => void = () => {};
    verifyAnswers.set(62452, new Promise((resolve) => (answer = resolve)));
    serverModule.setRefusalCheckRestoreWaitMsForTests(100);
    try {
      const opened = opensSocket("rs-olaf-1", "olaf-sub");
      expect(await check("rs-olaf-1", "olaf-sub")).toEqual(RESTORING_CHECK);
      await Bun.sleep(300);
      answer(serverAnswers("rs-olaf-1", 62452, 5452));
      expect(await opened).toBe(true);
    } finally {
      serverModule.setRefusalCheckRestoreWaitMsForTests(
        serverModule.REFUSAL_CHECK_RESTORE_WAIT_MS,
      );
    }
    expect(attachSpawnsOf("rs-olaf-1")).toHaveLength(1);
  }, SLOW_MACHINE_TIMEOUT_MS);

  test("a session that the attempt itself proves gone ends its row and answers 404 on both, as a terminal nobody recorded does", async () => {
    const uwe = person("uwe", 62405);
    row("rs-uwe-1", uwe, 62405);
    bind("rs-uwe-1", uwe, "uwe", 62405, NOW - 100);
    // The unit is gone, as after a reboot.
    verifyAnswers.set(62405, {
      ...proven(62405, 5405),
      scopeActive: false,
      serverProven: null,
      listenerPid: null,
    });
    for (const id of ["rs-uwe-1", "rs-uwe-1", "rs-nobody-recorded"]) {
      expect(await upgrade(id, "uwe-sub")).toEqual({ status: 404, text: "Terminal not found" });
      expect(await check(id, "uwe-sub")).toEqual({
        status: 404,
        body: { error: "Terminal not found" },
      });
    }
    expect(status("rs-uwe-1")).toBe("ended");
  }, SLOW_MACHINE_TIMEOUT_MS);
});

describe("one account that never answers does not hold back the others (review P1-2)", () => {
  let users: Record<string, string> = {};
  let startedAt = 0;
  let tookMs = 0;

  beforeAll(async () => {
    process.env.DECKTERM_OS_ISOLATION = "1";
    // Only this block's rows are judged by the next start-up.
    db.query("UPDATE terminal_sessions SET status = 'ended' WHERE status = 'active'").run();
    killCalls.length = 0;
    users = {
      dis: person("dis", 62101),
      loc: person("loc", 62102),
      fast: person("fast", 62103),
      slow: person("slow", 62104),
      stuck: person("stuck", 62105),
    };
    // stuck: a row without a binding whose own unit stop never answers. It is
    // listed first: nothing after it may wait for it.
    row("rs-stuck-1", users.stuck, 62105);
    unitKillAnswers.set("rs-stuck-1", "hang");
    // dis: disabled while stopped, mapping kept: revoked.
    row("rs-dis-1", users.dis, 62101);
    bind("rs-dis-1", users.dis, "dis", 62101, NOW - 100);
    setUserDisabled(db, { userId: users.dis, disabled: true });
    // loc: a local reason (the mapping was removed).
    row("rs-loc-1", users.loc, 62102);
    bind("rs-loc-1", users.loc, "loc", 62102, NOW - 100);
    db.query("DELETE FROM user_os_mappings WHERE user_id = ?").run(users.loc);
    // fast: answers at once and passes every check.
    row("rs-fast-1", users.fast, 62103);
    bind("rs-fast-1", users.fast, "fast", 62103, NOW - 100);
    verifyAnswers.set(62103, proven(62103, 6103));
    listAnswers.set(62103, `${sessionName("rs-fast-1")}\t${NOW - 100}\t6103\n`);
    // slow: its verify-server never answers within the deadline.
    row("rs-slow-1", users.slow, 62104);
    bind("rs-slow-1", users.slow, "slow", 62104, NOW - 100);
    verifyAnswers.set(62104, "hang");

    startedAt = Date.now();
    await reconcileSessionsOnStartup(db);
    tookMs = Date.now() - startedAt;
  }, SLOW_MACHINE_TIMEOUT_MS);

  test("a disabled person with a mapping is still revoked, with the audit row", () => {
    // The start-up step did run into its deadline.
    expect(tookMs).toBeGreaterThanOrEqual(STARTUP_DEADLINE_MS - 50);
    expect(status("rs-dis-1")).toBe("ended");
    expect(auditRows("rs-dis-1")).toEqual([
      ["terminal.revoked", "allow", "isolation_reconcile_user_disabled"],
    ]);
    expect(killCalls).toContainEqual({ tmuxServerUid: 62101 });
  });

  test("a row ended for a local reason is still ended, once", () => {
    expect(status("rs-loc-1")).toBe("ended");
    expect(auditRows("rs-loc-1")).toEqual([
      ["session.reconcile_denied", "deny", "isolation_reconcile_mapping_changed"],
    ]);
  });

  test("another account whose facts arrived is still adopted; the slow account's row stays active with no audit row", () => {
    expect(status("rs-fast-1")).toBe("active");
    expect(auditRows("rs-fast-1")).toEqual([
      ["session.reconcile_adopted", "allow", "isolation_reconcile_adopted"],
    ]);
    expect(status("rs-slow-1")).toBe("active");
    expect(auditRows("rs-slow-1")).toEqual([]);
  });

  test("a unit stop that never answers holds back only its own row: the row stays active, the revocation above still ran", () => {
    expect(statusAtUnitKill.get("rs-stuck-1")).toBe("active");
    expect(status("rs-stuck-1")).toBe("active");
    expect(auditRows("rs-stuck-1")).toEqual([]);
    expect(status("rs-dis-1")).toBe("ended");
  });
});

describe("an account the lookup shows as gone or changed while a group lookup fails", () => {
  for (const [label, name, uid, lookups] of [
    ["gone, and the required group cannot be looked up", "pam", 62013, { getent: "exit 2", id: "exit 1", policyFails: true }],
    ["changed, and its own groups cannot be looked up", "quin", 62014, { getent: 'echo "$2:x:62998:62014::/home/$2:/bin/bash"', id: "exit 1", policyFails: false }],
  ] as const) {
    test(`${label}: the row is ended and the link suspended at start-up`, async () => {
      process.env.DECKTERM_OS_ISOLATION = "1";
      db.query("UPDATE terminal_sessions SET status = 'ended' WHERE status = 'active'").run();
      const userId = person(name, uid);
      const id = `rs-${name}-1`;
      row(id, userId, uid);
      bind(id, userId, name, uid, NOW - 100);
      scriptedLookups.set(`dk-rs-${name}`, lookups);
      try {
        await reconcileSessionsOnStartup(db);
      } finally {
        scriptedLookups.delete(`dk-rs-${name}`);
        nextPolicyFails = false;
      }
      expect(
        db
          .query("SELECT status, suspend_reason FROM user_os_mappings WHERE user_id = ?")
          .get(userId),
      ).toEqual({ status: "suspended", suspend_reason: "os_mapping_drift" });
      expect(status(id)).toBe("ended");
      expect(auditRows(id)).toEqual([["terminal.revoked", "allow", "isolation_reconcile_drift"]]);
      expect(killCalls).toContainEqual({ tmuxServerUid: uid });
    }, SLOW_MACHINE_TIMEOUT_MS);
  }
});

describe("two paths that prove the stop of the same row's unit end the row once (re-check of the review)", () => {
  test("one isolation_reconcile_unbound row, not two", async () => {
    process.env.DECKTERM_OS_ISOLATION = "1";
    db.query("UPDATE terminal_sessions SET status = 'ended' WHERE status = 'active'").run();
    const twice = person("twice", 62201);
    row("rs-twice-1", twice, 62201);
    unitKillAnswers.set("rs-twice-1", "defer");

    // Start-up, and beside it a second judgement of the same still active
    // row (as a restore does when the person opens it): both ask for the stop.
    const first = reconcileSessionsOnStartup(db);
    const second = reconcileSessionsOnStartup(db);
    const asked = () => deferredUnitKills.get("rs-twice-1")?.length ?? 0;
    const deadline = Date.now() + 10_000;
    while (asked() < 2 && Date.now() < deadline) await Bun.sleep(10);
    expect(asked()).toBe(2);
    expect(status("rs-twice-1")).toBe("active");
    for (const answer of deferredUnitKills.get("rs-twice-1")!) answer(0);
    await Promise.all([first, second]);

    expect(status("rs-twice-1")).toBe("ended");
    expect(auditRows("rs-twice-1")).toEqual([
      ["session.reconcile_denied", "deny", "isolation_reconcile_unbound"],
    ]);
  }, SLOW_MACHINE_TIMEOUT_MS);
});

describe("a row opened before isolation whose shared tmux session cannot be ended (14 December 2026)", () => {
  test("the row stays active and one log line names the session, without an audit row; a session already gone is asked no stop and logs nothing; once the session can be ended, an End ends both", async () => {
    process.env.DECKTERM_OS_ISOLATION = "1";
    db.query("UPDATE terminal_sessions SET status = 'ended' WHERE status = 'active'").run();
    const owner = person("legacyfail", 62301);
    row("rs-legacy-fail", owner, 62301, "legacy");
    row("rs-legacy-gone", owner, 62301, "legacy");
    sharedKillAnswers.set(sessionName("rs-legacy-fail"), "fail");
    sharedLivenessAnswers.set(sessionName("rs-legacy-fail"), "alive");
    // A session that is not there any more (no tmux server after a reboot):
    // no stop is asked and nothing is logged.
    sharedKillAnswers.set(sessionName("rs-legacy-gone"), "fail");
    sharedLivenessAnswers.set(sessionName("rs-legacy-gone"), "missing");
    const from = sharedCalls.length;
    const warnings: string[] = [];
    const warnSpy = spyOn(console, "warn").mockImplementation((...args: unknown[]) => {
      warnings.push(args.map(String).join(" "));
    });
    const errorSpy = spyOn(console, "error").mockImplementation(() => {});
    try {
      await reconcileSessionsOnStartup(db);
    } finally {
      warnSpy.mockRestore();
      errorSpy.mockRestore();
    }
    expect(status("rs-legacy-fail")).toBe("active");
    expect(auditRows("rs-legacy-fail")).toEqual([]);
    expect(status("rs-legacy-gone")).toBe("ended");
    expect((auditData("rs-legacy-gone") as { sharedSession?: string }).sharedSession).toBe("already_gone");
    const lines = warnings.filter((line) => line.includes("its shell may still run under the service account"));
    expect(lines).toHaveLength(1);
    expect(lines[0]).toContain(sessionName("rs-legacy-fail"));
    expect(warnings.filter((line) => line.includes(sessionName("rs-legacy-gone")))).toEqual([]);
    // Liveness first for each; one stop only for the session that is there.
    expect(sharedCalls.slice(from).sort()).toEqual(
      [
        `sessionLivenessWithin:${sessionName("rs-legacy-fail")}`,
        `sessionLivenessWithin:${sessionName("rs-legacy-gone")}`,
        `stopSessionExact:${sessionName("rs-legacy-fail")}`,
      ].sort(),
    );

    // Asked for again at once, the stop is not repeated.
    const asked = sharedCalls.length;
    expect(await listAs("legacyfail")).toContain("rs-legacy-fail");
    expect(sharedCalls.slice(asked)).toEqual([]);
    sharedKillAnswers.set(sessionName("rs-legacy-fail"), "ok");
    const ended = await app.fetch(
      new Request("http://deckterm.test/api/terminals/rs-legacy-fail", {
        method: "DELETE",
        headers: { "cf-access-jwt-assertion": await signJwt("legacyfail-sub") },
      }),
    );
    expect([ended.status, await ended.json()]).toEqual([200, { ok: true }]);
    expect(status("rs-legacy-fail")).toBe("ended");
  }, SLOW_MACHINE_TIMEOUT_MS);

  test("a stop that never answers leaves the row active, and the start goes on inside its deadline", async () => {
    process.env.DECKTERM_OS_ISOLATION = "1";
    db.query("UPDATE terminal_sessions SET status = 'ended' WHERE status = 'active'").run();
    const owner = person("legacyhang", 62302);
    row("rs-legacy-hang", owner, 62302, "legacy");
    sharedKillAnswers.set(sessionName("rs-legacy-hang"), "hang");
    const warnSpy = spyOn(console, "warn").mockImplementation(() => {});
    const started = Date.now();
    try {
      await reconcileSessionsOnStartup(db);
    } finally {
      warnSpy.mockRestore();
    }
    expect(Date.now() - started).toBeLessThan(STARTUP_DEADLINE_MS);
    expect(status("rs-legacy-hang")).toBe("active");
    expect(auditRows("rs-legacy-hang")).toEqual([]);
  }, SLOW_MACHINE_TIMEOUT_MS);

  test("a row that was ended meanwhile is not stopped", async () => {
    process.env.DECKTERM_OS_ISOLATION = "1";
    db.query("UPDATE terminal_sessions SET status = 'ended' WHERE status = 'active'").run();
    const owner = person("legacymeanwhile", 62303);
    row("rs-legacy-meanwhile", owner, 62303, "legacy");
    sharedKillAnswers.set(sessionName("rs-legacy-meanwhile"), "ok");
    // Another path ends the row while the liveness question is out.
    sharedLivenessHooks.set(sessionName("rs-legacy-meanwhile"), () => {
      db.query("UPDATE terminal_sessions SET status = 'ended' WHERE id = ?").run("rs-legacy-meanwhile");
    });
    const from = sharedCalls.length;
    await reconcileSessionsOnStartup(db);
    expect(sharedCalls.slice(from)).toEqual([
      `sessionLivenessWithin:${sessionName("rs-legacy-meanwhile")}`,
    ]);
    expect(status("rs-legacy-meanwhile")).toBe("ended");
    expect(auditRows("rs-legacy-meanwhile")).toEqual([]);
  }, SLOW_MACHINE_TIMEOUT_MS);

  test("after the deadline no new stop starts: the row stays active with no audit row", async () => {
    process.env.DECKTERM_OS_ISOLATION = "1";
    db.query("UPDATE terminal_sessions SET status = 'ended' WHERE status = 'active'").run();
    const owner = person("legacylate", 62304);
    row("rs-legacy-late", owner, 62304, "legacy");
    sharedKillAnswers.set(sessionName("rs-legacy-late"), "ok");
    // The liveness answer arrives only after start-up stopped waiting.
    sharedLivenessAnswers.set(sessionName("rs-legacy-late"), "late");
    const from = sharedCalls.length;
    const errorSpy = spyOn(console, "error").mockImplementation(() => {});
    try {
      await reconcileSessionsOnStartup(db);
    } finally {
      errorSpy.mockRestore();
    }
    // Wait until the late answer is in, and a moment for a stop that would
    // follow it.
    await Bun.sleep(800);
    expect(sharedCalls.slice(from)).toEqual([
      `sessionLivenessWithin:${sessionName("rs-legacy-late")}`,
    ]);
    expect(status("rs-legacy-late")).toBe("active");
    expect(auditRows("rs-legacy-late")).toEqual([]);
  }, SLOW_MACHINE_TIMEOUT_MS);

  test("with a revocation that never answers, the earlier terminal's session is still ended inside the deadline", async () => {
    process.env.DECKTERM_OS_ISOLATION = "1";
    db.query("UPDATE terminal_sessions SET status = 'ended' WHERE status = 'active'").run();
    // A person disabled while the server was stopped, whose scope stop
    // never answers: step 1 waits for it until the deadline.
    const stuck = person("revstuck", 62305);
    row("rs-revstuck-1", stuck, 62305);
    bind("rs-revstuck-1", stuck, "revstuck", 62305, NOW - 100);
    setUserDisabled(db, { userId: stuck, disabled: true });
    scopeKillAnswers.set(62305, "hang");
    const owner = person("legacybeside", 62306);
    row("rs-legacy-beside", owner, 62306, "legacy");
    sharedKillAnswers.set(sessionName("rs-legacy-beside"), "ok");
    const errorSpy = spyOn(console, "error").mockImplementation(() => {});
    const started = Date.now();
    let tookMs = 0;
    try {
      await reconcileSessionsOnStartup(db);
      tookMs = Date.now() - started;
    } finally {
      errorSpy.mockRestore();
    }
    // The start-up step did run into its deadline.
    expect(tookMs).toBeGreaterThanOrEqual(STARTUP_DEADLINE_MS - 50);
    const stoppedAt = sharedStopAt.get(sessionName("rs-legacy-beside")) ?? 0;
    expect(stoppedAt).toBeGreaterThan(0);
    expect(stoppedAt - started).toBeLessThan(STARTUP_DEADLINE_MS);
    expect(status("rs-legacy-beside")).toBe("ended");
    expect((auditData("rs-legacy-beside") as { sharedSession?: string }).sharedSession).toBe("ended");
  }, SLOW_MACHINE_TIMEOUT_MS);

  test("start-up and a second caller for the same session share one stop and record one outcome (round 4)", async () => {
    process.env.DECKTERM_OS_ISOLATION = "1";
    db.query("UPDATE terminal_sessions SET status = 'ended' WHERE status = 'active'").run();
    const owner = person("legacytwice", 62307);
    row("rs-legacy-twice", owner, 62307, "legacy");
    sharedKillAnswers.set(sessionName("rs-legacy-twice"), "defer");
    const from = sharedCalls.length;
    // Two judgements of the same still active row at once (start-up, and
    // beside it a second one, as a restore does when the person opens it).
    const first = reconcileSessionsOnStartup(db);
    const second = reconcileSessionsOnStartup(db);
    const stops = () => sharedCalls.slice(from).filter((call) => call.startsWith("stopSessionExact:")).length;
    expect(await until(() => stops() >= 1)).toBe(true);
    // Room for a second stop, if one were to start.
    await Bun.sleep(300);
    for (const answer of deferredSharedStops.splice(0)) answer();
    await Promise.all([first, second]);
    expect(sharedCalls.slice(from)).toEqual([
      `sessionLivenessWithin:${sessionName("rs-legacy-twice")}`,
      `stopSessionExact:${sessionName("rs-legacy-twice")}`,
    ]);
    expect(status("rs-legacy-twice")).toBe("ended");
    expect(auditRows("rs-legacy-twice")).toEqual([
      ["session.reconcile_denied", "deny", "isolation_reconcile_legacy_row"],
    ]);
    expect((auditData("rs-legacy-twice") as { sharedSession?: string }).sharedSession).toBe("ended");
  }, SLOW_MACHINE_TIMEOUT_MS);
});

describe("a start under isolation ends a row only once its session is proven stopped", () => {
  let minutes = 0;
  beforeAll(() => {
    process.env.DECKTERM_OS_ISOLATION = "1";
    const started = Date.now();
    serverModule.setSessionEndSeamsForTests({ now: () => started + minutes * 60_000 });
  });
  afterAll(() => serverModule.setSessionEndSeamsForTests());

  /** The next start judges only the rows a test makes from here on. */
  function fresh(name: string, uid: number): string {
    db.query("UPDATE terminal_sessions SET status = 'ended' WHERE status = 'active'").run();
    const userId = person(name, uid);
    verifyAnswers.set(uid, proven(uid, uid - 50_000));
    return userId;
  }

  function view(id: string, userId: string, uid: number, source: string) {
    recordLinkedViewSession(db, {
      id,
      actorUserId: userId,
      cwd: workDir,
      status: "active",
      execKind: "brokered",
      osUid: uid,
      sourceTerminalId: source,
      sourceSessionName: sessionName(source),
    });
  }

  async function quietly<T>(run: () => Promise<T>): Promise<T> {
    const spies = [
      spyOn(console, "warn").mockImplementation(() => {}),
      spyOn(console, "error").mockImplementation(() => {}),
    ];
    try {
      return await run();
    } finally {
      for (const spy of spies) spy.mockRestore();
    }
  }

  const UNBOUND: Array<[string, string, string]> = [
    ["session.reconcile_denied", "deny", "isolation_reconcile_unbound"],
  ];

  for (const [what, name, uid, spoil] of [
    ["has no binding", "rowan", 62421, null],
    ["has a binding without a creation time", "rufus", 62422, "tmux_session_created = 0"],
    ["has a binding of another session", "ruben", 62423, "tmux_session_name = 'another'"],
  ] as const) {
    test(`a row that ${what}: its session is stopped as the linked account, then the row ends; a refused stop keeps the row until it is asked for again`, async () => {
      const userId = fresh(name, uid);
      const id = `rs-${name}-1`;
      const kept = `rs-${name}-2`;
      for (const each of [id, kept]) {
        row(each, userId, uid);
        if (!spoil) continue;
        bind(each, userId, name, uid, NOW - 100);
        db.query(`UPDATE brokered_session_bindings SET ${spoil} WHERE terminal_id = ?`).run(each);
      }
      sessionKillRefused.add(sessionName(kept));
      await quietly(() => reconcileSessionsOnStartup(db));
      expect(statusAtSessionKill.get(sessionName(id))).toBe("active");
      expect([status(id), auditRows(id)]).toEqual(["ended", UNBOUND]);
      expect(kills(id, uid)).toHaveLength(1);
      expect([status(kept), auditRows(kept)]).toEqual(["active", []]);
      expect(kills(kept, uid)).toHaveLength(1);
      if (!spoil) expect(statusAtUnitKill.get(kept)).toBe("active");

      // Asked for at once, no second stop; after a pause, the stop is repeated.
      expect(await listAs(name)).toContain(kept);
      expect(kills(kept, uid)).toHaveLength(1);
      sessionKillRefused.delete(sessionName(kept));
      minutes += 1;
      await listAs(name);
      expect(await until(() => status(kept) === "ended")).toBe(true);
      expect(kills(kept, uid)).toHaveLength(2);
      expect(auditRows(kept)).toEqual(UNBOUND);
      expect(sharedCalls.filter((call) => call.includes(`rs-${name}`))).toEqual([]);
    }, SLOW_MACHINE_TIMEOUT_MS);
  }

  test("a linked view whose source is given back ends alone; its session is not stopped and the source is attached", async () => {
    const userId = fresh("vigo", 62430);
    row("rs-vigo-1", userId, 62430);
    bind("rs-vigo-1", userId, "vigo", 62430, NOW - 100);
    listAnswers.set(62430, `${sessionName("rs-vigo-1")}\t${NOW - 100}\t12430\n`);
    view("rs-vigo-view", userId, 62430, "rs-vigo-1");
    await reconcileSessionsOnStartup(db);
    expect([status("rs-vigo-view"), auditRows("rs-vigo-view")]).toEqual(["ended", UNBOUND]);
    expect(auditData("rs-vigo-view")).toEqual({
      execKind: "brokered",
      osUid: 62430,
      detail: "linked_view",
    });
    expect(status("rs-vigo-1")).toBe("active");
    expect(await until(() => attachSpawnsOf("rs-vigo-1").length === 1)).toBe(true);
    expect(kills("rs-vigo-1", 62430)).toEqual([]);
    expect(kills("rs-vigo-view", 62430)).toEqual([]);
    expect(killCalls).not.toContainEqual({ session: "rs-vigo-view" });
  }, SLOW_MACHINE_TIMEOUT_MS);

  test("the last linked view of a session: the session is stopped by its own name, then the row ends; a refused stop keeps the row until it is asked for again", async () => {
    const userId = fresh("viola", 62431);
    for (const n of [1, 2]) {
      row(`rs-viola-${n}`, userId, 62431);
      db.query("UPDATE terminal_sessions SET status = 'ended' WHERE id = ?").run(`rs-viola-${n}`);
      view(`rs-viola-view-${n}`, userId, 62431, `rs-viola-${n}`);
    }
    sessionKillRefused.add(sessionName("rs-viola-2"));
    await quietly(() => reconcileSessionsOnStartup(db));
    expect(kills("rs-viola-1", 62431)).toHaveLength(1);
    expect([status("rs-viola-view-1"), auditRows("rs-viola-view-1")]).toEqual(["ended", UNBOUND]);
    expect(kills("rs-viola-2", 62431)).toHaveLength(1);
    expect([status("rs-viola-view-2"), auditRows("rs-viola-view-2")]).toEqual([
      "active",
      [["terminal.end", "allow", "change_failed"]],
    ]);

    await listAs("viola");
    await Bun.sleep(100);
    expect(kills("rs-viola-2", 62431)).toHaveLength(1);
    expect(status("rs-viola-view-2")).toBe("active");
    sessionKillRefused.delete(sessionName("rs-viola-2"));
    minutes += 1;
    await listAs("viola");
    expect(await until(() => auditRows("rs-viola-view-2").length === 2)).toBe(true);
    expect(status("rs-viola-view-2")).toBe("ended");
    expect(kills("rs-viola-2", 62431)).toHaveLength(2);
    expect(auditRows("rs-viola-view-2").at(-1)).toEqual(UNBOUND[0]);
  }, SLOW_MACHINE_TIMEOUT_MS);

  test("a linked view and its source without a binding at one start: the source is decided first, the session is stopped once, and both rows end", async () => {
    const userId = fresh("vito", 62432);
    row("rs-vito-1", userId, 62432);
    view("rs-vito-view", userId, 62432, "rs-vito-1");
    await reconcileSessionsOnStartup(db);
    expect([status("rs-vito-1"), status("rs-vito-view")]).toEqual(["ended", "ended"]);
    expect(kills("rs-vito-1", 62432)).toHaveLength(1);
    // The source had ended by then: its session was kept for the view.
    expect(statusAtSessionKill.get(sessionName("rs-vito-1"))).toBe("ended");
  }, SLOW_MACHINE_TIMEOUT_MS);

  test("a view opened before isolation is ended with the shared session its record names", async () => {
    const userId = fresh("vlad", 62433);
    row("rs-vlad-1", userId, 62433, "legacy");
    db.query("UPDATE terminal_sessions SET status = 'ended' WHERE id = 'rs-vlad-1'").run();
    recordLinkedViewSession(db, {
      id: "rs-vlad-view",
      actorUserId: userId,
      cwd: workDir,
      status: "active",
      execKind: "legacy",
      sourceTerminalId: "rs-vlad-1",
      sourceSessionName: sessionName("rs-vlad-1"),
    });
    sharedKillAnswers.set(sessionName("rs-vlad-1"), "ok");
    const from = sharedCalls.length;
    await reconcileSessionsOnStartup(db);
    expect(sharedCalls.slice(from)).toEqual([
      `sessionLivenessWithin:${sessionName("rs-vlad-1")}`,
      `stopSessionExact:${sessionName("rs-vlad-1")}`,
    ]);
    expect(status("rs-vlad-view")).toBe("ended");
  }, SLOW_MACHINE_TIMEOUT_MS);
});

describe("sessions left behind in a person's own tmux server", () => {
  const LEFT: [string, string, string] = ["terminal.end", "allow", "session_left_behind"];

  beforeAll(() => {
    process.env.DECKTERM_OS_ISOLATION = "1";
    // Only the people of this block have a server that answers.
    verifyAnswers.clear();
    listAnswers.clear();
  });
  afterAll(() => serverModule.setSessionEndSeamsForTests());

  const pidOf = (uid: number) => uid - 50_000;

  /** A row that has ended while its session went on; with a creation time, a
   *  binding that recorded it. */
  function ended(id: string, userId: string, uid: number, name?: string, created?: number) {
    row(id, userId, uid);
    if (name && created) bind(id, userId, name, uid, created);
    db.query("UPDATE terminal_sessions SET status = 'ended' WHERE id = ?").run(id);
  }

  /** The person's own server is proven and lists these session names. */
  function lists(uid: number, names: string[], created = NOW - 100) {
    verifyAnswers.set(uid, proven(uid, pidOf(uid)));
    listAnswers.set(uid, names.map((name) => `${name}\t${created}\t${pidOf(uid)}\n`).join(""));
  }

  /** One look; answers the lines it logged about this account's server. */
  async function look(uid: number): Promise<{ said: string[]; failed: string[] }> {
    const said: string[] = [];
    const failed: string[] = [];
    const log = spyOn(console, "log").mockImplementation((...args: unknown[]) => {
      const line = args.map(String).join(" ");
      if (line.includes(`uid ${uid}:`)) said.push(line);
    });
    const error = spyOn(console, "error").mockImplementation((...args: unknown[]) => {
      failed.push(args.map(String).join(" "));
    });
    try {
      await serverModule.stopSessionsLeftBehind();
    } finally {
      log.mockRestore();
      error.mockRestore();
    }
    return { said, failed };
  }

  const said = (uid: number, what: string) => [
    `[reconciliation] isolation: tmux server of uid ${uid}: ${what}`,
  ];

  /** The sessions this account's server was asked to stop. */
  const stopped = (uid: number) =>
    execCalls
      .filter((call) => call.uid === uid && call.profileArgs[0] === "kill-session")
      .map((call) => call.session);

  test("a session whose row has ended is stopped in the person's own server, with one audit row and one log line; its row stays as it was", async () => {
    const lena = person("lena", 62501);
    ended("rs-lena-1", lena, 62501, "lena", NOW - 100);
    // Opened by a release that recorded no creation time.
    ended("rs-lena-2", lena, 62501);
    lists(62501, [sessionName("rs-lena-1"), sessionName("rs-lena-2"), "their own"]);
    const before = db.query("SELECT * FROM terminal_sessions WHERE actor_user_id = ?").all(lena);
    const { said: lines, failed } = await look(62501);
    expect(stopped(62501)).toEqual([sessionName("rs-lena-1"), sessionName("rs-lena-2")]);
    for (const id of ["rs-lena-1", "rs-lena-2"]) {
      expect(auditRows(id)).toEqual([LEFT]);
      expect(auditData(id)).toEqual({ sessionName: sessionName(id) });
      expect(
        db.query("SELECT actor_user_id AS who FROM audit_events WHERE resource_id = ?").get(id),
      ).toEqual({ who: lena });
    }
    expect(lines).toEqual(said(62501, "stopped 2 session(s) whose terminal had ended"));
    expect(failed).toEqual([]);
    expect(db.query("SELECT * FROM terminal_sessions WHERE actor_user_id = ?").all(lena)).toEqual(before);
    expect(sharedCalls.filter((call) => call.includes("rs-lena"))).toEqual([]);
  }, SLOW_MACHINE_TIMEOUT_MS);

  test("a server that is not proven, gives no answer, or whose list cannot be read or comes from another server is asked to stop nothing", async () => {
    const liam = person("liam", 62502);
    ended("rs-liam-1", liam, 62502);
    const names = [sessionName("rs-liam-1"), sessionName("rs-liam-unknown")];
    const good = proven(62502, pidOf(62502));
    for (const [answer, listed] of [
      [null, true],
      [{ ...good, scopeActive: false }, true],
      [{ ...good, serverProven: false }, true],
      [{ ...good, serverProven: null }, true],
      [{ ...good, listenerPid: 4711 }, true],
      [good, false],
    ] as const) {
      lists(62502, names);
      verifyAnswers.set(62502, answer);
      if (!listed) listAnswers.delete(62502);
      expect(await look(62502)).toEqual({ said: [], failed: [] });
      expect(stopped(62502)).toEqual([]);
    }
    lists(62502, [...names, "x".repeat(1024 * 1024)]);
    expect(await look(62502)).toEqual({ said: [], failed: [] });
    expect(stopped(62502)).toEqual([]);
    // An account that cannot be checked is not asked at all.
    lists(62502, names);
    failingLookups.add("dk-rs-liam");
    const warn = spyOn(console, "warn").mockImplementation(() => {});
    const asked = verifyCalls.filter((uid) => uid === 62502).length;
    try {
      await look(62502);
    } finally {
      warn.mockRestore();
      failingLookups.delete("dk-rs-liam");
    }
    expect(verifyCalls.filter((uid) => uid === 62502)).toHaveLength(asked);
    standInAccounts.set("dk-rs-liam", { uid: 62997, gid: 62502 });
    await look(62502);
    expect(verifyCalls.filter((uid) => uid === 62502)).toHaveLength(asked);
    expect(auditRows("rs-liam-1")).toEqual([]);

    standInAccounts.set("dk-rs-liam", { uid: 62502, gid: 62502 });
    await look(62502);
    expect(stopped(62502)).toEqual([sessionName("rs-liam-1")]);
  }, SLOW_MACHINE_TIMEOUT_MS);

  test("a session named after another person's row, or after a row that ran as another account, is left alone", async () => {
    const lola = person("lola", 62503);
    const luca = person("luca", 62504);
    ended("rs-lola-1", lola, 62503);
    ended("rs-luca-1", luca, 62503);
    ended("rs-lola-other", lola, 62994);
    lists(62503, ["rs-luca-1", "rs-lola-other", "rs-lola-1"].map(sessionName));
    const { said: lines } = await look(62503);
    expect(stopped(62503)).toEqual([sessionName("rs-lola-1")]);
    expect(lines).toEqual(said(62503, "stopped 1 session(s) whose terminal had ended"));
    expect([auditRows("rs-luca-1"), auditRows("rs-lola-other")]).toEqual([[], []]);
  }, SLOW_MACHINE_TIMEOUT_MS);

  test("a session that an active row, an active linked view or a terminal in memory uses is left alone", async () => {
    const lars = person("lars", 62505);
    // Shown by a terminal in this process, whatever its row says.
    row("rs-lars-open", lars, 62505);
    bind("rs-lars-open", lars, "lars", 62505, NOW - 100);
    lists(62505, [sessionName("rs-lars-open")]);
    await listAs("lars");
    expect(attachSpawnsOf("rs-lars-open")).toHaveLength(1);
    db.query("UPDATE terminal_sessions SET status = 'ended' WHERE id = 'rs-lars-open'").run();
    // Active, not given back.
    row("rs-lars-active", lars, 62505);
    // Ended, but a linked view goes on with its session.
    ended("rs-lars-source", lars, 62505);
    recordLinkedViewSession(db, {
      id: "rs-lars-view",
      actorUserId: lars,
      cwd: workDir,
      status: "active",
      execKind: "brokered",
      osUid: 62505,
      sourceTerminalId: "rs-lars-source",
      sourceSessionName: sessionName("rs-lars-source"),
    });
    ended("rs-lars-1", lars, 62505);
    lists(62505, ["rs-lars-open", "rs-lars-active", "rs-lars-source", "rs-lars-1"].map(sessionName));
    await look(62505);
    expect(stopped(62505)).toEqual([sessionName("rs-lars-1")]);

    // The view has ended too: nothing uses the session any more.
    db.query("UPDATE terminal_sessions SET status = 'ended' WHERE id = 'rs-lars-view'").run();
    lists(62505, [sessionName("rs-lars-source")]);
    await look(62505);
    expect(stopped(62505)).toEqual(["rs-lars-1", "rs-lars-source"].map(sessionName));
    db.query("UPDATE terminal_sessions SET status = 'ended' WHERE status = 'active'").run();
  }, SLOW_MACHINE_TIMEOUT_MS);

  test("a session created at another time than its binding says is left alone, also when it took the name after the first look at the list", async () => {
    const lisa = person("lisa", 62506);
    ended("rs-lisa-1", lisa, 62506, "lisa", NOW - 90);
    ended("rs-lisa-2", lisa, 62506, "lisa", NOW - 100);
    ended("rs-lisa-3", lisa, 62506, "lisa", NOW - 100);
    lists(62506, ["rs-lisa-1", "rs-lisa-2", "rs-lisa-3"].map(sessionName));
    // While the stop of the second one runs, the third is replaced.
    heldSessionKills.add(sessionName("rs-lisa-2"));
    const looking = look(62506);
    const asked = await until(() => heldKillsWaiting.length === 1, 2_000);
    lists(62506, [sessionName("rs-lisa-3")], NOW - 5);
    heldSessionKills.clear();
    for (const release of heldKillsWaiting.splice(0)) release();
    await looking;
    expect(asked).toBe(true);
    expect(stopped(62506)).toEqual([sessionName("rs-lisa-2")]);
    expect([auditRows("rs-lisa-1"), auditRows("rs-lisa-3")]).toEqual([[], []]);
  }, SLOW_MACHINE_TIMEOUT_MS);

  test("a session without a row is counted in the log line and never stopped; a name that is not exactly one of this server's is not counted", async () => {
    const lynn = person("lynn", 62507);
    ended("rs-lynn-1", lynn, 62507);
    lists(62507, [
      sessionName("rs-lynn-gone-1"),
      sessionName("rs-lynn-gone-2"),
      `${sessionName("rs-lynn-1")} `,
      "deckterm_another_rs-lynn-1",
      "their own",
    ]);
    const { said: lines } = await look(62507);
    expect(lines).toEqual(said(62507, "2 session(s) of no recorded terminal left alone"));
    expect(stopped(62507)).toEqual([]);
  }, SLOW_MACHINE_TIMEOUT_MS);

  test("a refused stop is one failure line and no audit row, and the next look stops the session", async () => {
    const levi = person("levi", 62508);
    ended("rs-levi-1", levi, 62508);
    const name = sessionName("rs-levi-1");
    lists(62508, [name]);
    sessionKillRefused.add(name);
    const { said: lines, failed } = await look(62508);
    sessionKillRefused.delete(name);
    expect(lines).toEqual([]);
    expect(failed).toHaveLength(1);
    expect(failed[0]).toStartWith(
      `[sessions] could not end ${name}, whose terminal had ended (still_running)`,
    );
    expect(auditRows("rs-levi-1")).toEqual([]);
    await look(62508);
    expect(stopped(62508)).toEqual([name, name]);
    expect(auditRows("rs-levi-1")).toEqual([LEFT]);
  }, SLOW_MACHINE_TIMEOUT_MS);

  test("at most 20 sessions of one person are stopped at one start, and a stop without an answer is the last one; the log line says how many wait", async () => {
    const lord = person("lord", 62509);
    const ids = Array.from({ length: 22 }, (_, n) => `rs-lord-${n}`);
    for (const id of ids) ended(id, lord, 62509);
    lists(62509, ids.map(sessionName));
    const { said: lines } = await look(62509);
    expect(stopped(62509)).toEqual(ids.slice(0, 20).map(sessionName));
    expect(lines).toEqual(
      said(62509, "stopped 20 session(s) whose terminal had ended; 2 more wait for the next start"),
    );

    const lucy = person("lucy", 62510);
    for (const n of [1, 2]) ended(`rs-lucy-${n}`, lucy, 62510);
    lists(62510, ["rs-lucy-1", "rs-lucy-2"].map(sessionName));
    heldSessionKills.add(sessionName("rs-lucy-1"));
    serverModule.setSessionEndSeamsForTests({ limits: { helperStopMs: 200 } });
    const looking = look(62510);
    await until(() => heldKillsWaiting.length === 1, 2_000);
    verifyAnswers.delete(62510);
    const silent = await looking;
    serverModule.setSessionEndSeamsForTests();
    heldSessionKills.clear();
    for (const release of heldKillsWaiting.splice(0)) release();
    expect(stopped(62510)).toEqual([sessionName("rs-lucy-1")]);
    expect(silent.failed).toHaveLength(1);
    expect(silent.said).toEqual(said(62510, "1 more wait for the next start"));
  }, SLOW_MACHINE_TIMEOUT_MS);

  test("nobody is asked for a disabled person or one whose link is suspended", async () => {
    const lili = person("lili", 62511);
    ended("rs-lili-1", lili, 62511);
    lists(62511, [sessionName("rs-lili-1")]);
    setUserDisabled(db, { userId: lili, disabled: true });
    await look(62511);
    setUserDisabled(db, { userId: lili, disabled: false });
    suspendOsMapping(db, { userId: lili, reason: "test" });
    await look(62511);
    expect(verifyCalls).not.toContain(62511);
    expect(stopped(62511)).toEqual([]);
    reactivateOsMapping(db, { userId: lili });
    await look(62511);
    expect(stopped(62511)).toEqual([sessionName("rs-lili-1")]);
  }, SLOW_MACHINE_TIMEOUT_MS);

  test("while a revocation of the person runs, a look asks nobody and one under way stops nothing more", async () => {
    const lara = person("lara", 62512);
    for (const n of [1, 2]) ended(`rs-lara-${n}`, lara, 62512);
    lists(62512, ["rs-lara-1", "rs-lara-2"].map(sessionName));
    heldSessionKills.add(sessionName("rs-lara-1"));
    const looking = look(62512);
    const asked = await until(() => heldKillsWaiting.length === 1, 2_000);
    const suspended = Promise.resolve(
      app.fetch(
        new Request(`http://deckterm.test/api/os-mappings/${lara}/suspend`, {
          method: "POST",
          headers: {
            "content-type": "application/json",
            "cf-access-jwt-assertion": await signJwt(ownerSub),
          },
          body: JSON.stringify({ reason: "test" }),
        }),
      ),
    );
    await until(
      () =>
        (db.query("SELECT status FROM user_os_mappings WHERE user_id = ?").get(lara) as { status: string })
          .status === "suspended",
      2_000,
    );
    await Bun.sleep(100);
    // The link is active again while the revocation still waits its turn.
    reactivateOsMapping(db, { userId: lara });
    const before = verifyCalls.length;
    await serverModule.stopSessionsLeftBehind();
    expect(verifyCalls.slice(before)).not.toContain(62512);
    heldSessionKills.clear();
    for (const release of heldKillsWaiting.splice(0)) release();
    await looking;
    expect((await suspended).status).toBe(200);
    expect(asked).toBe(true);
    expect(stopped(62512)).toEqual([sessionName("rs-lara-1")]);
  }, SLOW_MACHINE_TIMEOUT_MS);
});
