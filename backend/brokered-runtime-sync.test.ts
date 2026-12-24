import { ApiRequest as Request } from "./test-support/api-request";
import { afterAll, beforeAll, describe, expect, mock, spyOn, test } from "bun:test";
import { spawnSync } from "node:child_process";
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
  recordTerminalSession,
} from "./services/foundation-state";
import { buildTmuxSessionName } from "./tmux-session-names";

/**
 * Isolation plan slice I10: the runtime sync (run by GET /api/terminals, at
 * most once per terminal every 2 s) reads what runs in a terminal (agent
 * badges, "needs you" alerts), its live folder (Files and Git follow it) and
 * the screen text. For a brokered terminal (one whose shell runs as the
 * person's own Unix account, in that account's own tmux server) every one of
 * those questions goes to that account's backend through the broker (the
 * root helper), never to DeckTerm's shared tmux server. An answer that cannot
 * be used (a broker before protocol 3, a refusal, a timeout, a wrong shape,
 * an empty capture) changes nothing: not the folder, not the running state,
 * not the agent state.
 *
 * Foundation-bearing and loads the server, so this file runs as its own
 * chained `bun test` call in test:unit. The broker client is mocked for the
 * whole file (the mock is process-wide): no test reaches the real broker, and
 * every question to the shared tmux server is recorded and refused.
 */

const realBrokerClient = await import("./services/broker-client");
const SESSION_CREATED_FORMAT = "#{session_name}\t#{session_created}\t#{pid}";
// The formats BrokeredTmuxBackend.getSessionInfo sends (slice I4).
const PANE_INFO_FORMAT =
  "#{window_width}\t#{window_height}\t#{pane_pid}\t#{pane_current_path}";
const PANE_COMMAND_FORMAT = "#{pane_current_command}";

type Limits = { maxStdoutBytes?: number; maxStderrBytes?: number } | undefined;
type ExecCall = {
  uid: number;
  session: string;
  profileArgs: string[];
  at: number;
  limits: Limits;
};
type Answer = { code: number; stdout: string } | "throw";
// What the person's own tmux server answers about one pane.
type Pane = { info: Answer; command: Answer; capture: Answer };

const execCalls: ExecCall[] = [];
const panes = new Map<string, Pane>();
// Per uid: the pid of the person's own (proven) tmux server and its sessions.
const servers = new Map<number, { pid: number; sessions: Map<string, number> }>();
// The protocol the installed broker speaks: true = 3 or newer.
let brokerSpeaksProtocol3 = true;
// Pane-info requests the test holds until it releases them.
const heldInfo: Array<() => void> = [];
let holdInfoFor: string | null = null;
// Sessions whose own tmux server refuses to resize the window.
const resizeRefused = new Set<string>();
// Per session: the PTY the server handed to the attach client (round 2: a
// write to it echoes back as live output, as a browser-attached pane prints).
const ptys = new Map<string, { write(data: string): unknown }>();
// Per session: output the pane's pipe log holds for the next read; with
// skipped, the read says it jumped over output it did not read (limits S11b).
const pipeOutput = new Map<string, string | { chunk: string; skipped: true }>();
// What the broker client does with a byte limit (round 2): past it the
// broker is killed and the answer is an empty failure.
const OUTPUT_TOO_LARGE = { code: 125, stdout: "", stderr: "" };

// The pace of brokered syncs (round 2), shortened the way
// brokered-attach-exit.test.ts shortens the re-attach policy: the module is
// wrapped and the server's call gets the test's intervals. By default every
// sync may ask, as before the pace.
const realPace = await import("./services/brokered-sync-pace");
// Taken before the mock: the mock replaces the module's exports in place.
const realShouldAsk = realPace.shouldAskBrokeredPane;
const ASK_ALWAYS = { minIntervalMs: 0, refreshMs: 0 };
let testPace: { minIntervalMs: number; refreshMs: number } = ASK_ALWAYS;
mock.module("./services/brokered-sync-pace", () => ({
  ...realPace,
  shouldAskBrokeredPane: (
    pace: Parameters<typeof realShouldAsk>[0],
    at: Parameters<typeof realShouldAsk>[1],
  ) => realShouldAsk(pace, at, testPace),
}));

// Who owns a process (round 2): the real /proc read, except for pids a test
// names here.
const realProcOwner = await import("./services/proc-owner");
const realReadOwner = realProcOwner.readProcessOwnerUid;
const ownerOverride = new Map<number, number>();
mock.module("./services/proc-owner", () => ({
  readProcessOwnerUid: async (pid: number) =>
    ownerOverride.has(pid) ? ownerOverride.get(pid)! : realReadOwner(pid),
}));

mock.module("./services/broker-client", () => ({
  ...realBrokerClient,
  brokerSpeaksServerProof: () => brokerSpeaksProtocol3,
  brokerVerifyServer: async (uid: number) => {
    const server = servers.get(uid);
    if (!server) return null;
    return {
      scopeActive: true,
      serverProven: true,
      listenerPid: server.pid,
      processUidMatches: true,
      processInScope: true,
      recordPresent: true,
      recordBootMatches: true,
      processIsRecorded: true,
    };
  },
  brokerExec: async (
    opts: { uid: number; session: string; profileArgs: string[] },
    _env?: unknown,
    _timeoutMs?: number,
    limits?: Limits,
  ) => {
    execCalls.push({
      uid: opts.uid,
      session: opts.session,
      profileArgs: [...opts.profileArgs],
      at: Date.now(),
      limits,
    });
    const args = opts.profileArgs;
    const server = servers.get(opts.uid);
    if (args[0] === "list-sessions" && args[2] === SESSION_CREATED_FORMAT && server) {
      return {
        code: 0,
        stdout: [...server.sessions]
          .map(([name, created]) => `${name}\t${created}\t${server.pid}\n`)
          .join(""),
        stderr: "",
      };
    }
    const pane = panes.get(opts.session);
    let answer: Answer | null = null;
    if (pane && args[0] === "display-message" && args[4] === PANE_INFO_FORMAT) {
      if (holdInfoFor === opts.session) {
        await new Promise<void>((resolve) => heldInfo.push(resolve));
      }
      answer = pane.info;
    } else if (pane && args[0] === "display-message" && args[4] === PANE_COMMAND_FORMAT) {
      answer = pane.command;
    } else if (pane && args[0] === "capture-pane" && args.includes("-S")) {
      answer = pane.capture;
    } else if (args[0] === "resize-window" && resizeRefused.has(opts.session)) {
      answer = { code: 1, stdout: "" };
    }
    if (answer === "throw") throw new Error("broker timed out");
    if (
      answer &&
      limits?.maxStdoutBytes !== undefined &&
      Buffer.byteLength(answer.stdout) > limits.maxStdoutBytes
    ) {
      return OUTPUT_TOO_LARGE;
    }
    if (answer) return { ...answer, stderr: "" };
    return { code: 0, stdout: "", stderr: "" };
  },
  brokerSpawn: (opts: { uid: number; profileArgs: string[]; terminal?: unknown }) => {
    const target = opts.profileArgs[opts.profileArgs.indexOf("-t") + 1];
    if (target && opts.terminal) {
      ptys.set(target, opts.terminal as { write(data: string): unknown });
    }
    return {
      pid: 90000 + opts.uid,
      kill() {},
      exited: new Promise(() => {}),
    };
  },
  brokerKill: async () => 0,
  brokerCheck: () => {
    throw new Error("brokerCheck must not run in this test");
  },
  brokerCheckDetailed: () => {
    throw new Error("brokerCheckDetailed must not run in this test");
  },
}));

// Stand-in Unix accounts: names starting with "dk-rs-" resolve to an eligible
// account from this table.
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
      home: "/nonexistent-dk-rs-home",
      groupGids: [account.gid, policy.requiredGroupGid],
      canWriteProtectedPath: false,
    };
  },
}));

const TEAM = "test-team";
const AUD = "our-app";
const NAMESPACE = "dkrsync";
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
] as const;
const previousEnv: Record<string, string | undefined> = {};
for (const key of ENV_KEYS) previousEnv[key] = process.env[key];
const originalFetch = globalThis.fetch;
const dirs: string[] = [];

let app: { fetch: (req: Request) => Response | Promise<Response> };
let db: import("bun:sqlite").Database;
let signJwt: (sub: string) => Promise<string>;
let workDir = "";
const sharedCalls: string[] = [];
const ownerSub = "owner-sub";
const NOW = Math.floor(Date.now() / 1000);
// The runtime sync is shared per terminal for 2 s; a wait just past it.
const PAST_SYNC_TTL_MS = 2100;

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

  const parent = mkdtempSync(join(tmpdir(), "dk-rs-"));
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
  process.env.TRUSTED_ORIGINS = "https://deckterm.example.test";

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
  app = server.createWebApp();
  const state = await initializeFoundationState({
    stateDir,
    allowedFileRoots: [workDir],
    env: {},
  });
  db = state.db;

  // Every question to the shared tmux server is recorded and refused.
  const { TmuxTerminalBackend } = await import("./services/tmux-terminal-backend");
  for (const method of [
    "sessionLiveness",
    "getSessionInfo",
    "capture",
    "captureVisible",
    "resize",
    "resizeAttached",
    "attach",
    "listSessions",
    "sessionExists",
    "kill",
  ] as const) {
    spyOn(TmuxTerminalBackend.prototype, method).mockImplementation((async (
      ...args: unknown[]
    ) => {
      sharedCalls.push(`${method}:${String(args[0])}`);
      throw new Error(`the shared tmux backend was asked: ${method}`);
    }) as never);
  }
  // The pane's pipe log (round 2): what a test put in pipeOutput.
  const { BrokeredTmuxBackend } = await import("./services/brokered-tmux-backend");
  spyOn(BrokeredTmuxBackend.prototype, "readPipeDelta").mockImplementation((async (
    pipePath: string | null | undefined,
    offset: number,
  ) => {
    for (const [name, held] of pipeOutput) {
      if (String(pipePath).includes(name)) {
        pipeOutput.delete(name);
        if (typeof held === "string") return { chunk: held, offset: offset + held.length };
        return { chunk: held.chunk, offset: offset + held.chunk.length, skipped: true };
      }
    }
    return { chunk: "", offset };
  }) as never);
  process.env.DECKTERM_OS_ISOLATION = "1";
});

afterAll(() => {
  globalThis.fetch = originalFetch;
  for (const key of ENV_KEYS) {
    if (previousEnv[key] === undefined) delete process.env[key];
    else process.env[key] = previousEnv[key];
  }
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

async function until(check: () => boolean, ms = 5000) {
  const deadline = Date.now() + ms;
  while (!check() && Date.now() < deadline) await Bun.sleep(20);
  return check();
}

// The pane's shell pid in the answers: one no process on a test machine is
// likely to have, so the process tree read (a real `ps`) finds nothing and
// only the pane command can name an agent.
const PANE_PID = 3999999;

/** A pane answer as the person's own tmux server gives it. */
function paneAnswer(
  cwd: string,
  command: string,
  capture: string,
  pid: number = PANE_PID,
): Pane {
  return {
    info: { code: 0, stdout: `120\t30\t${pid}\t${cwd}\n` },
    command: { code: 0, stdout: `${command}\n` },
    capture: { code: 0, stdout: capture },
  };
}

type Opened = { id: string; uid: number; sub: string };

/**
 * A person with a mapping, one recorded brokered session with its binding,
 * a proven own tmux server that lists it, and the session attached through
 * the restore a GET /api/terminals of that person runs (slice I7). The pane
 * answers `pane` from the start.
 */
async function openSession(
  name: string,
  uid: number,
  pane: Pane,
  recordedCwd?: string,
  // Round 2: the account's own server gives no answer, so the row stays
  // active and nothing attaches it.
  { serverAnswers = true }: { serverAnswers?: boolean } = {},
): Promise<Opened> {
  const sub = `${name}-sub`;
  const userId = createInvitedUser(db, {
    provider: "cloudflare_access",
    issuer: TEAM,
    subject: sub,
    role: "member",
  }).user.id;
  standInAccounts.set(`dk-rs-${name}`, { uid, gid: uid });
  createOsMapping(db, {
    userId,
    osUsername: `dk-rs-${name}`,
    osUid: uid,
    osGid: uid,
    createdBy: "test",
  });
  const id = `rs-${name}-1`;
  recordTerminalSession(db, {
    id,
    actorUserId: userId,
    cwd: recordedCwd ?? workDir,
    status: "active",
    execKind: "brokered",
    osUid: uid,
  });
  const created = NOW - 100;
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
  panes.set(sessionName(id), pane);
  if (serverAnswers) {
    servers.set(uid, {
      pid: 5000 + (uid % 1000),
      sessions: new Map([[sessionName(id), created]]),
    });
  }
  const listed = await list({ id, uid, sub });
  expect(listed).not.toBeNull();
  return { id, uid, sub };
}

type Listed = {
  id: string;
  cwd: string;
  running: boolean;
  agentName: string | null;
  agentState: string | null;
  projectRoot?: string | null;
  isWorktree?: boolean;
};

/** GET /api/terminals as the person; their terminal's entry. */
async function list(who: Opened): Promise<Listed | null> {
  const res = await app.fetch(
    new Request("http://deckterm.test/api/terminals", {
      headers: { "cf-access-jwt-assertion": await signJwt(who.sub) },
    }),
  );
  expect(res.status).toBe(200);
  const entries = (await res.json()) as Listed[];
  return entries.find((entry) => entry.id === who.id) ?? null;
}

const runtimeOf = (entry: Listed | null) => ({
  cwd: entry?.cwd,
  running: entry?.running,
  agentName: entry?.agentName,
  agentState: entry?.agentState,
});

/** Broker questions about one session's pane since `since`. */
const paneQuestions = (id: string, since: number) =>
  execCalls.filter(
    (call) =>
      call.at >= since &&
      call.session === sessionName(id) &&
      (call.profileArgs[0] === "display-message" || call.profileArgs[0] === "capture-pane"),
  );
const infoQuestions = (id: string, since: number) =>
  paneQuestions(id, since).filter((call) => call.profileArgs[4] === PANE_INFO_FORMAT);
const captureQuestions = (id: string, since: number) =>
  paneQuestions(id, since).filter((call) => call.profileArgs[0] === "capture-pane");
const sharedAsked = (id: string) =>
  sharedCalls.filter((call) => call.includes(sessionName(id)));

describe("runtime sync of a brokered terminal", () => {
  test("asks the terminal's own backend for pane info and capture, never the shared server, and the live folder follows the pane", async () => {
    const project = join(workDir, "alice-project");
    mkdirSync(project);
    const alice = await openSession("alice", 64001, paneAnswer(workDir, "bash", "$ \n"));
    panes.set(sessionName(alice.id), paneAnswer(project, "bash", "$ cd alice-project\n$ \n"));
    await Bun.sleep(PAST_SYNC_TTL_MS);

    const since = Date.now();
    const entry = await list(alice);
    expect(entry?.cwd).toBe(project);
    // Pane info and capture were asked of alice's own account, once each.
    expect(infoQuestions(alice.id, since)).toHaveLength(1);
    expect(captureQuestions(alice.id, since)).toHaveLength(1);
    expect(new Set(paneQuestions(alice.id, since).map((call) => call.uid))).toEqual(
      new Set([64001]),
    );
    expect(sharedAsked(alice.id)).toEqual([]);
  }, 15_000);

  test("a known agent command in the pane sets the running and the agent state", async () => {
    const bob = await openSession("bob", 64002, paneAnswer(workDir, "bash", "$ \n"));
    expect(runtimeOf(await list(bob))).toMatchObject({ running: false, agentName: null });

    panes.set(sessionName(bob.id), paneAnswer(workDir, "claude", "$ claude\n> working\n"));
    await Bun.sleep(PAST_SYNC_TTL_MS);
    const entry = await list(bob);
    expect(entry?.running).toBe(true);
    expect(entry?.agentName).toBe("claude");
    expect(sharedAsked(bob.id)).toEqual([]);
  }, 15_000);

  test("an unusable answer changes nothing: not the folder, not the running state, not the agent state", async () => {
    const project = join(workDir, "carol-project");
    mkdirSync(project);
    const carol = await openSession("carol", 64003, paneAnswer(workDir, "bash", "$ \n"));
    const good = paneAnswer(project, "claude", "$ claude\n> working\n");
    panes.set(sessionName(carol.id), good);
    await Bun.sleep(PAST_SYNC_TTL_MS);
    expect(runtimeOf(await list(carol))).toMatchObject({
      cwd: project,
      running: true,
      agentName: "claude",
    });
    // A new agent starts as "responding" and falls back to "thinking" after
    // 3 s of the same screen; the known state is taken once that has passed,
    // and one more usable answer leaves it as it is.
    await Bun.sleep(3500);
    const known = runtimeOf(await list(carol));
    expect(known).toMatchObject({ cwd: project, running: true, agentName: "claude" });
    await Bun.sleep(PAST_SYNC_TTL_MS);
    expect(runtimeOf(await list(carol))).toEqual(known);

    // Each answer below says nothing usable. The folder it would name, the
    // home folder, must never replace the known one.
    const elsewhere = paneAnswer(workDir, "bash", "$ \n");
    const unusable: Array<[string, () => void, () => void]> = [
      ["pane info refused", () => panes.set(sessionName(carol.id), { ...elsewhere, info: { code: 1, stdout: "" } }), () => {}],
      ["pane info timed out", () => panes.set(sessionName(carol.id), { ...elsewhere, info: "throw" }), () => {}],
      ["pane info of the wrong shape", () => panes.set(sessionName(carol.id), { ...elsewhere, info: { code: 0, stdout: "120\t30\n" } }), () => {}],
      ["pane info without a folder", () => panes.set(sessionName(carol.id), { ...elsewhere, info: { code: 0, stdout: `120\t30\t${PANE_PID}\t\n` } }), () => {}],
      ["a broker before protocol 3", () => {
        panes.set(sessionName(carol.id), elsewhere);
        brokerSpeaksProtocol3 = false;
      }, () => {
        brokerSpeaksProtocol3 = true;
      }],
    ];
    for (const [label, set, reset] of unusable) {
      set();
      await Bun.sleep(PAST_SYNC_TTL_MS);
      const since = Date.now();
      let after: Listed | null;
      try {
        after = await list(carol);
      } finally {
        reset();
      }
      expect({ label, ...runtimeOf(after) }).toEqual({ label, ...known });
      // No capture is asked for after an unusable pane info.
      expect({ label, captures: captureQuestions(carol.id, since).length }).toEqual({
        label,
        captures: 0,
      });
    }

    // Pane info is fine but the capture is refused or empty: the running and
    // agent state stay as they were.
    for (const capture of [{ code: 1, stdout: "" }, { code: 0, stdout: "" }, "throw"] as Answer[]) {
      panes.set(sessionName(carol.id), { ...paneAnswer(project, "bash", ""), capture });
      await Bun.sleep(PAST_SYNC_TTL_MS);
      const since = Date.now();
      const after = await list(carol);
      expect(captureQuestions(carol.id, since)).toHaveLength(1);
      expect(runtimeOf(after)).toEqual(known);
    }
    expect(sharedAsked(carol.id)).toEqual([]);
  }, 60_000);

  test("a slow broker: one pane question in flight per terminal, the polls that come meanwhile share it", async () => {
    const dave = await openSession("dave", 64004, paneAnswer(workDir, "bash", "$ \n"));
    await Bun.sleep(PAST_SYNC_TTL_MS);
    const since = Date.now();
    holdInfoFor = sessionName(dave.id);
    try {
      const first = list(dave);
      expect(await until(() => heldInfo.length === 1)).toBe(true);
      const second = list(dave);
      // Past the 2 s the result of a finished sync is shared for.
      await Bun.sleep(PAST_SYNC_TTL_MS);
      const third = list(dave);
      await Bun.sleep(200);
      expect(infoQuestions(dave.id, since)).toHaveLength(1);
      expect(heldInfo).toHaveLength(1);

      holdInfoFor = null;
      for (const release of heldInfo.splice(0)) release();
      const answers = await Promise.all([first, second, third]);
      for (const entry of answers) expect(entry?.id).toBe(dave.id);
      expect(infoQuestions(dave.id, since)).toHaveLength(1);
      expect(captureQuestions(dave.id, since)).toHaveLength(1);
    } finally {
      holdInfoFor = null;
      for (const release of heldInfo.splice(0)) release();
    }
    expect(sharedAsked(dave.id)).toEqual([]);
  }, 20_000);
});

// Round 2 of the slice: the operator's read. Every answer of a brokered pane
// is the person's claim; the server neither trusts it nor buffers it whole,
// and asks far less often.
describe("the size of a brokered terminal", () => {
  async function post(who: Opened, action: string, body: unknown = {}) {
    const res = await app.fetch(
      new Request(`http://deckterm.test/api/terminals/${who.id}/${action}`, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "cf-access-jwt-assertion": await signJwt(who.sub),
        },
        body: JSON.stringify(body),
      }),
    );
    return { status: res.status, body: (await res.json()) as Record<string, unknown> };
  }

  /** The session's resizes from now on, of the window and of the attach
   *  client's PTY, in the order they happen. */
  function resizeSteps(id: string): () => string[] {
    const name = sessionName(id);
    const from = execCalls.length;
    const pty = ptys.get(name) as unknown as Bun.Terminal;
    spyOn(pty, "resize").mockImplementation((cols: number, rows: number) => {
      execCalls.push({
        uid: 0,
        session: name,
        profileArgs: ["client", "", "", "", String(cols), "", String(rows)],
        at: Date.now(),
        limits: undefined,
      });
    });
    return () =>
      execCalls
        .slice(from)
        .filter((call) => call.session === name && /^(client|resize-window)$/.test(call.profileArgs[0]))
        .map((call) => `${call.profileArgs[0]} ${call.profileArgs[4]}x${call.profileArgs[6]}`);
  }

  test("a resize goes to the person's own tmux server: the window first when it grows, the attach client first when it shrinks", async () => {
    // The person's own window is 120 x 30.
    const rita = await openSession("rita", 64018, paneAnswer(workDir, "bash", "$ \n"));
    let steps = resizeSteps(rita.id);
    expect(await post(rita, "resize", { cols: 150, rows: 40 })).toEqual({
      status: 200,
      body: { ok: true, cols: 150, rows: 40 },
    });
    expect(steps()).toEqual(["resize-window 150x40", "client 150x40", "resize-window 150x40"]);

    steps = resizeSteps(rita.id);
    expect((await post(rita, "resize", { cols: 80, rows: 24 })).status).toBe(200);
    expect(steps()).toEqual(["client 80x24", "resize-window 80x24"]);
    expect(sharedAsked(rita.id)).toEqual([]);
  }, 15_000);

  test("a resize the person's own tmux server refuses is answered and logged as a failure", async () => {
    const saul = await openSession("saul", 64019, paneAnswer(workDir, "bash", "$ \n"));
    resizeRefused.add(sessionName(saul.id));
    const errors = spyOn(console, "error").mockImplementation(() => {});
    try {
      const refused = await post(saul, "resize", { cols: 90, rows: 25 });
      expect(refused.status).toBe(502);
      expect(refused.body).toEqual({
        error: "Resize failed",
        message: "The server could not confirm that the terminal took the new size.",
      });
      expect(errors.mock.calls.map((call) => String(call[0]))).toEqual([
        expect.stringContaining(`[terminal] resize failed for ${saul.id}: `),
      ]);
    } finally {
      errors.mockRestore();
    }
    // The next one that tmux takes is answered as usual.
    resizeRefused.delete(sessionName(saul.id));
    expect((await post(saul, "resize", { cols: 91, rows: 26 })).status).toBe(200);
  }, 15_000);

  test("a linked view starts at the size of the source's window in the person's own tmux server, in the folder the server checked", async () => {
    const elsewhere = join(workDir, "tess-elsewhere");
    const tess = await openSession("tess", 64020, paneAnswer(workDir, "bash", "$ \n"));
    // The window has another size than the source was opened with.
    const pane = {
      ...paneAnswer(workDir, "bash", "$ \n"),
      info: { code: 0, stdout: `97\t41\t${PANE_PID}\t${elsewhere}\n` },
    };
    panes.set(sessionName(tess.id), pane);
    const attached = () =>
      execCalls
        .filter((call) => call.session === sessionName(tess.id) && call.profileArgs[0] === "resize-window")
        .map((call) => `${call.profileArgs[4]}x${call.profileArgs[6]}`);
    const view = await post(tess, "linked-view");
    expect(view.status).toBe(200);
    expect(view.body).toMatchObject({ cols: 97, rows: 41, cwd: workDir });
    expect(attached().at(-1)).toBe("97x41");

    // A size no screen has is a claim like any other: held to the limits.
    panes.set(sessionName(tess.id), {
      ...pane,
      info: { code: 0, stdout: `9999999\t41\t${PANE_PID}\t${elsewhere}\n` },
    });
    expect((await post(tess, "linked-view")).body).toMatchObject({ cols: 1000, rows: 41 });

    // No usable answer: the size the source was last given.
    expect((await post(tess, "resize", { cols: 88, rows: 22 })).status).toBe(200);
    panes.set(sessionName(tess.id), { ...pane, info: { code: 1, stdout: "" } });
    expect((await post(tess, "linked-view")).body).toMatchObject({ cols: 88, rows: 22 });
    expect(sharedAsked(tess.id)).toEqual([]);
  }, 15_000);
});

describe("round 2: a brokered pane's answers are claims", () => {
  test("the terminal list runs no git as the service account for a brokered terminal, live or only recorded", async () => {
    const repo = join(workDir, "hank-repo");
    mkdirSync(repo);
    expect(spawnSync("git", ["init", "-q", repo]).status).toBe(0);
    // Control: git as this test's own account does find the repository.
    expect(spawnSync("git", ["-C", repo, "rev-parse", "--show-toplevel"]).status).toBe(0);

    const hank = await openSession("hank", 64008, paneAnswer(repo, "bash", "$ \n"), repo);
    await Bun.sleep(PAST_SYNC_TTL_MS);
    const live = await list(hank);
    expect(live?.cwd).toBe(repo);
    expect(live?.projectRoot).toBeNull();
    expect(live?.isWorktree).toBe(false);

    // A recorded brokered row nothing is attached to (its account's server
    // gives no answer, so the row stays active and unattached).
    const iris = await openSession("iris", 64009, paneAnswer(repo, "bash", "$ \n"), repo, {
      serverAnswers: false,
    });
    expect(ptys.has(sessionName(iris.id))).toBe(false);
    expect(db.query("SELECT status FROM terminal_sessions WHERE id = ?").get(iris.id)).toEqual({
      status: "active",
    });
    const recorded = await list(iris);
    expect(recorded).not.toBeNull();
    expect(recorded?.cwd).toBe(repo);
    expect(recorded?.projectRoot).toBeNull();
    expect(recorded?.isWorktree).toBe(false);
  }, 20_000);

  test("a folder outside the allowed folder is only shown: a row the server writes afterwards carries the folder it checked", async () => {
    const jane = await openSession("jane", 64010, paneAnswer(workDir, "bash", "$ \n"));
    panes.set(sessionName(jane.id), paneAnswer("/etc", "bash", "$ \n"));
    await Bun.sleep(PAST_SYNC_TTL_MS);
    expect((await list(jane))?.cwd).toBe("/etc");

    // The row goes away; the next list records the live terminal again.
    db.run("DELETE FROM terminal_sessions WHERE id = ?", [jane.id]);
    expect(db.query("SELECT 1 FROM terminal_sessions WHERE id = ?").get(jane.id)).toBeNull();
    await Bun.sleep(PAST_SYNC_TTL_MS);
    expect((await list(jane))?.cwd).toBe("/etc");
    const row = db
      .query("SELECT cwd FROM terminal_sessions WHERE id = ?")
      .get(jane.id) as { cwd: string } | null;
    expect(row?.cwd).toBe(workDir);
  }, 15_000);

  test("a claimed folder with a control character or longer than 4096 characters changes nothing", async () => {
    const project = join(workDir, "kim-project");
    mkdirSync(project);
    const kim = await openSession("kim", 64011, paneAnswer(workDir, "bash", "$ \n"));
    panes.set(sessionName(kim.id), paneAnswer(project, "bash", "$ \n"));
    await Bun.sleep(PAST_SYNC_TTL_MS);
    expect((await list(kim))?.cwd).toBe(project);

    for (const claim of [
      `${project}\nX`,
      `${project}/\u001b[31m`,
      `${project}/\u007f`,
      // Round 3: C1 control characters too.
      `${project}/\u0085`,
      `${project}/\u009f`,
      `/${"a".repeat(4096)}`,
    ]) {
      panes.set(sessionName(kim.id), paneAnswer(claim, "bash", "$ \n"));
      await Bun.sleep(PAST_SYNC_TTL_MS);
      const since = Date.now();
      expect((await list(kim))?.cwd).toBe(project);
      expect(captureQuestions(kim.id, since)).toHaveLength(0);
    }
    // 4096 characters is still a folder.
    const longest = `/${"a".repeat(4095)}`;
    panes.set(sessionName(kim.id), paneAnswer(longest, "bash", "$ \n"));
    await Bun.sleep(PAST_SYNC_TTL_MS);
    expect((await list(kim))?.cwd).toBe(longest);
  }, 30_000);

  test("the process tree is read only when the claimed pane process is the person's own", async () => {
    const scripts = mkdtempSync(join(tmpdir(), "dk-rs-agent-"));
    dirs.push(scripts);
    const script = join(scripts, "claude");
    writeFileSync(script, "while :; do sleep 1; done\n");
    chmodSync(script, 0o755);
    // An agent-like process owned by this test's own account, not by the
    // stand-in account 64012.
    const agent = Bun.spawn(["/bin/sh", script], { stdout: "ignore", stderr: "ignore" });
    try {
      const lena = await openSession(
        "lena",
        64012,
        paneAnswer(workDir, "bash", "$ \n", agent.pid),
      );
      await Bun.sleep(PAST_SYNC_TTL_MS);
      expect(runtimeOf(await list(lena))).toMatchObject({ running: false, agentName: null });

      // The same process, now owned by the person: its tree names the agent.
      ownerOverride.set(agent.pid, 64012);
      await Bun.sleep(PAST_SYNC_TTL_MS);
      expect(runtimeOf(await list(lena))).toMatchObject({ running: true, agentName: "claude" });
    } finally {
      ownerOverride.delete(agent.pid);
      agent.kill();
    }
  }, 20_000);

  test("answers are read with a byte limit: an oversized capture is treated like a refused one", async () => {
    const mona = await openSession("mona", 64013, paneAnswer(workDir, "bash", "$ \n"));
    await Bun.sleep(PAST_SYNC_TTL_MS);
    const known = runtimeOf(await list(mona));
    expect(known).toMatchObject({ running: false, agentName: null });

    // An agent command, but a capture over 16 MiB.
    panes.set(sessionName(mona.id), {
      ...paneAnswer(workDir, "claude", ""),
      capture: { code: 0, stdout: "x".repeat(16 * 1024 * 1024 + 1) },
    });
    await Bun.sleep(PAST_SYNC_TTL_MS);
    const since = Date.now();
    expect(runtimeOf(await list(mona))).toEqual(known);
    const [capture] = captureQuestions(mona.id, since);
    expect(capture?.limits?.maxStdoutBytes).toBe(16 * 1024 * 1024);
    const [info] = infoQuestions(mona.id, since);
    expect(info?.limits?.maxStdoutBytes).toBe(256 * 1024);
    expect(info?.limits?.maxStderrBytes).toBe(256 * 1024);

    // Exactly 16 MiB is still read.
    panes.set(sessionName(mona.id), {
      ...paneAnswer(workDir, "claude", ""),
      capture: { code: 0, stdout: "x".repeat(16 * 1024 * 1024) },
    });
    await Bun.sleep(PAST_SYNC_TTL_MS);
    expect(runtimeOf(await list(mona))).toMatchObject({ running: true, agentName: "claude" });
  }, 20_000);

  test("the pace: not asked while the pane prints nothing (but a refresh), asked after live or pipe output, and output during a question counts", async () => {
    const nora = await openSession("nora", 64014, paneAnswer(workDir, "bash", "$ \n"));
    const name = sessionName(nora.id);
    const pty = ptys.get(name);
    expect(pty).toBeDefined();
    testPace = { minIntervalMs: 1000, refreshMs: 7000 };
    try {
      // Nothing printed: polls for about 3 s ask nothing. (The open's own
      // first sync has asked just before.)
      await Bun.sleep(50);
      let since = Date.now();
      for (let i = 0; i < 4; i++) {
        await Bun.sleep(800);
        await list(nora);
      }
      expect(infoQuestions(nora.id, since)).toHaveLength(0);

      // Live output (as while a browser is attached): the next sync asks.
      pty!.write("one\n");
      await Bun.sleep(PAST_SYNC_TTL_MS);
      since = Date.now();
      await list(nora);
      expect(infoQuestions(nora.id, since)).toHaveLength(1);

      // Nothing new since that usable answer: not asked.
      await Bun.sleep(PAST_SYNC_TTL_MS);
      since = Date.now();
      await list(nora);
      expect(infoQuestions(nora.id, since)).toHaveLength(0);

      // Output only in the pipe log (no browser): asked.
      pipeOutput.set(name, "two\n");
      await Bun.sleep(PAST_SYNC_TTL_MS);
      since = Date.now();
      await list(nora);
      expect(infoQuestions(nora.id, since)).toHaveLength(1);

      // Output that arrives while a question is out counts for the next sync.
      pty!.write("three\n");
      await Bun.sleep(PAST_SYNC_TTL_MS);
      holdInfoFor = name;
      const asking = list(nora);
      expect(await until(() => heldInfo.length === 1)).toBe(true);
      pty!.write("four\n");
      await Bun.sleep(200);
      holdInfoFor = null;
      for (const release of heldInfo.splice(0)) release();
      await asking;
      await Bun.sleep(PAST_SYNC_TTL_MS);
      since = Date.now();
      await list(nora);
      expect(infoQuestions(nora.id, since)).toHaveLength(1);

      // Nothing printed for the refresh time: one refresh.
      await Bun.sleep(7100);
      since = Date.now();
      await list(nora);
      expect(infoQuestions(nora.id, since)).toHaveLength(1);
    } finally {
      testPace = ASK_ALWAYS;
      holdInfoFor = null;
      for (const release of heldInfo.splice(0)) release();
    }
    expect(sharedAsked(nora.id)).toEqual([]);
  }, 60_000);
});

// Round 3 of the slice: the review's points.
describe("round 3", () => {
  test("usable pane info naming a new folder with a refused, empty or oversized capture leaves the shown folder as it was", async () => {
    const before = join(workDir, "olga-before");
    const after = join(workDir, "olga-after");
    mkdirSync(before);
    mkdirSync(after);
    const olga = await openSession("olga", 64015, paneAnswer(workDir, "bash", "$ \n"));
    panes.set(sessionName(olga.id), paneAnswer(before, "bash", "$ \n"));
    await Bun.sleep(PAST_SYNC_TTL_MS);
    expect((await list(olga))?.cwd).toBe(before);

    for (const capture of [
      { code: 1, stdout: "" },
      { code: 0, stdout: "" },
      { code: 0, stdout: "x".repeat(16 * 1024 * 1024 + 1) },
      "throw",
    ] as Answer[]) {
      panes.set(sessionName(olga.id), { ...paneAnswer(after, "bash", ""), capture });
      await Bun.sleep(PAST_SYNC_TTL_MS);
      const since = Date.now();
      expect((await list(olga))?.cwd).toBe(before);
      expect(captureQuestions(olga.id, since)).toHaveLength(1);
    }
    // A usable capture: now the new folder is shown.
    panes.set(sessionName(olga.id), paneAnswer(after, "bash", "$ \n"));
    await Bun.sleep(PAST_SYNC_TTL_MS);
    expect((await list(olga))?.cwd).toBe(after);
  }, 30_000);
});

// Limits S11b, fix round 1 (outside review): a pipe read that skipped over
// output (the brokered log's freed part) does not continue the previous
// chunk. The partial escapes carried from before the skip (a shell marker, a
// notification) are dropped, so they are never glued to unrelated bytes.
describe("limits S11b: a skipped pipe read", () => {
  test("drops the partial marker and notification carried from before the skip; without a skip they join", async () => {
    type Full = { lastExitCode: number | null; attention: { title: string } | null };
    const entry = async (who: Opened) => (await list(who)) as unknown as Full;
    const feed = async (who: Opened, held: string | { chunk: string; skipped: true }) => {
      const name = sessionName(who.id);
      pipeOutput.set(name, held);
      await Bun.sleep(PAST_SYNC_TTL_MS);
      await list(who);
      expect(await until(() => !pipeOutput.has(name))).toBe(true);
    };
    const pia = await openSession("pia", 64016, paneAnswer(workDir, "bash", "$ \n"));
    const quinn = await openSession("quinn", 64017, paneAnswer(workDir, "bash", "$ \n"));
    // Each escape is split across two reads: the later read completes it.
    // Control (no skip): the carried parts join the next read.
    await feed(pia, "\x1b]9;9;deckterm;running;done;");
    await feed(pia, "7\x07\x1b]777;notify;Glued;");
    await feed(pia, "together\x07");
    const joined = await entry(pia);
    expect(joined.lastExitCode).toBe(7);
    expect(joined.attention?.title).toBe("Glued");

    // A skip between the reads: nothing from before the skip is completed.
    await feed(quinn, "\x1b]9;9;deckterm;running;done;");
    await feed(quinn, { chunk: "7\x07", skipped: true });
    await feed(quinn, "\x1b]777;notify;Glued;");
    await feed(quinn, { chunk: "together\x07", skipped: true });
    const dropped = await entry(quinn);
    expect(dropped.lastExitCode).not.toBe(7);
    expect(dropped.attention).toBeNull();
  }, 60_000);
});
