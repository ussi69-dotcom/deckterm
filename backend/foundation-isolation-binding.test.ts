import { ApiRequest as Request } from "./test-support/api-request";
import { afterAll, beforeAll, expect, mock, spyOn, test } from "bun:test";
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  bootstrapFirstAdmin,
  createOsMapping,
  getBrokeredSessionBinding,
  getEndedSessionCreationTime,
  initializeFoundationState,
  migrateFoundationDb,
  recordBrokeredSessionBinding,
  recordTerminalSession,
  setUserDisabled,
  suspendOsMapping,
} from "./services/foundation-state";
import { runRetentionPrune } from "./services/retention";

/**
 * Isolation plan slice I6 (design 5.1): when a brokered terminal is created,
 * DeckTerm writes a "binding": who made it, which Unix account and which
 * version of the person's mapping it was started under, and exactly which
 * tmux session it is (name and tmux's own creation time, read through the
 * broker right after new-session). Slice I7 will adopt a session after a
 * restart only when the binding still matches. This file checks that the
 * binding is written only after the post-registration re-check passed, never
 * for a refused or legacy create, never with an unreadable creation time, and
 * that the retention sweep removes it together with its ended session row.
 *
 * Foundation-bearing and loads the server, so this file runs as its own
 * chained `bun test` call in test:unit. The broker client is mocked for the
 * whole file (the mock is process-wide): no test reaches the real broker. The
 * one legacy create uses a real tmux server on a socket under this file's own
 * state folder, which is stopped at the end.
 */

const realBrokerClient = await import("./services/broker-client");
type ExecCall = {
  username: string;
  uid: number;
  session: string;
  profileArgs: string[];
  cwd?: string;
};
const execCalls: ExecCall[] = [];
// The --cwd of each broker exec, in the same order as execCalls.
const lastExecCwds: string[] = [];
const spawnCalls: unknown[] = [];
const killCalls: unknown[] = [];
const SESSION_CREATED_FORMAT = "#{session_name}\t#{session_created}\t#{pid}";
// What list-sessions answers for the session just made; null = refuse.
let listAnswer: (sessionName: string) => string | null = (name) =>
  `${name}\t${Math.floor(Date.now() / 1000) - 1}\t4242\n`;
let onNewSession: () => void = () => {};
// What new-session answers; null = success.
let newSessionAnswer: { code: number; stdout: string; stderr: string } | null = null;
// Whether the person's tmux server scope is found inactive when asked; no test
// but the one that sets it may ask.
let scopeFoundInactive = false;
mock.module("./services/broker-client", () => ({
  ...realBrokerClient,
  // The handshake does not run in tests; the brokered backend is told the
  // broker speaks protocol 3, as an installed broker of this release does.
  brokerSpeaksServerProof: () => true,
  brokerExec: async (opts: ExecCall) => {
    execCalls.push({
      username: opts.username,
      uid: opts.uid,
      session: opts.session,
      profileArgs: [...opts.profileArgs],
    });
    lastExecCwds.push(opts.cwd ?? "");
    const sub = opts.profileArgs[0];
    if (sub === "new-session") {
      onNewSession();
      if (newSessionAnswer) return newSessionAnswer;
    }
    if (sub === "list-sessions") {
      const answer = listAnswer(opts.session);
      return answer === null
        ? { code: 1, stdout: "", stderr: "mocked refusal" }
        : { code: 0, stdout: answer, stderr: "" };
    }
    return { code: 0, stdout: "", stderr: "" };
  },
  brokerSpawn: (opts: unknown) => {
    spawnCalls.push(opts);
    return { pid: 4242, exited: new Promise(() => {}), kill() {} } as any;
  },
  brokerKill: async (target: unknown) => {
    killCalls.push(target);
    return 0;
  },
  brokerCheck: () => {
    throw new Error("brokerCheck must not run in this test");
  },
  brokerCheckDetailed: () => {
    throw new Error("brokerCheckDetailed must not run in this test");
  },
  brokerVerifyServer: async () => {
    if (scopeFoundInactive) {
      return { scopeActive: false, serverProven: null, listenerPid: null } as any;
    }
    throw new Error("brokerVerifyServer must not run in this test");
  },
}));

// Stand-in Unix accounts: names starting with "dk-bind-" resolve to an
// eligible account from this table, so no real account is needed.
const realEligibility = await import("./services/os-mapping-eligibility");
const realGatherFacts = realEligibility.gatherOsAccountFacts;
const realResolvePolicy = realEligibility.resolveEligibilityPolicy;
const standInAccounts = new Map<string, { uid: number; gid: number }>();
// True: the real probe runs with a stand-in `getent` that exits 3.
let lookupsFail = false;
function withFailingGetent<T>(lookup: () => T): T {
  const dir = mkdtempSync(join(tmpdir(), "dk-lookup-"));
  const before = process.env.PATH;
  try {
    writeFileSync(join(dir, "getent"), "#!/bin/sh\nexit 3\n");
    chmodSync(join(dir, "getent"), 0o755);
    process.env.PATH = `${dir}:${before}`;
    return lookup();
  } finally {
    process.env.PATH = before;
    rmSync(dir, { recursive: true, force: true });
  }
}
mock.module("./services/os-mapping-eligibility", () => ({
  ...realEligibility,
  gatherOsAccountFacts: (username: string, protectedPaths: string[]) => {
    if (lookupsFail) return withFailingGetent(() => realGatherFacts(username, protectedPaths));
    const account = standInAccounts.get(username);
    if (!account) return realGatherFacts(username, protectedPaths);
    const policy = realResolvePolicy(process.env);
    return {
      exists: true,
      username,
      uid: account.uid,
      gid: account.gid,
      loginShell: "/bin/bash",
      home: "/nonexistent-dk-bind-home",
      groupGids: [account.gid, policy.requiredGroupGid],
      canWriteProtectedPath: false,
    };
  },
}));

const TEAM = "test-team";
const AUD = "our-app";
const NAMESPACE = "dkbind";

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
let stateDir = "";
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

  const parent = mkdtempSync(join(tmpdir(), "dk-bind-"));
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
  process.env.OPENCODE_WEB_MAX_TERMINALS = "50";
  process.env.MAX_TERMINALS_PER_USER = "50";
  delete process.env.DECKTERM_PUBLISH_MODE;
  delete process.env.DECKTERM_LEGACY_NO_BOOTSTRAP;
  delete process.env.DECKTERM_OS_ISOLATION;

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
  // The legacy create started a real tmux server on this file's socket.
  Bun.spawnSync([
    "tmux",
    "-S",
    join(stateDir, "tmux", `deckterm_${NAMESPACE}.sock`),
    "kill-server",
  ]);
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

function createTerminal(): Promise<Response> {
  return as(ownerSub, "/api/terminals", {
    method: "POST",
    body: JSON.stringify({ cwd: workDir, cols: 80, rows: 24 }),
  });
}

/** Map the owner to a stand-in account; returns the stored updated_at. */
function mapOwner(osUsername: string, uid: number): string {
  standInAccounts.set(osUsername, { uid, gid: uid });
  createOsMapping(db, {
    userId: ownerId,
    osUsername,
    osUid: uid,
    osGid: uid,
    createdBy: "test",
  });
  return (
    db
      .query("SELECT updated_at FROM user_os_mappings WHERE user_id = ?")
      .get(ownerId) as { updated_at: string }
  ).updated_at;
}

type BindingRow = {
  terminal_id: string;
  user_id: string;
  os_username: string;
  os_uid: number;
  os_gid: number;
  mapping_updated_at: string;
  tmux_session_name: string;
  tmux_session_created: number;
  broker_protocol: number | null;
  created_at: string;
};

function bindingRows(terminalId?: string): BindingRow[] {
  return (
    terminalId
      ? db
          .query("SELECT * FROM brokered_session_bindings WHERE terminal_id = ?")
          .all(terminalId)
      : db.query("SELECT * FROM brokered_session_bindings").all()
  ) as BindingRow[];
}

function sessionName(terminalId: string): string {
  return `deckterm_${NAMESPACE}_${terminalId}`;
}

test("a brokered create writes one binding with the mapping's version and tmux's creation time", async () => {
  process.env.DECKTERM_OS_ISOLATION = "1";
  const version = mapOwner("dk-bind-a", 63001);
  const created = Math.floor(Date.now() / 1000) - 2;
  listAnswer = (name) =>
    `deckterm_${NAMESPACE}_other\t${created - 50}\t4242\n${name}\t${created}\t4242\n`;
  execCalls.length = 0;

  const res = await createTerminal();
  expect(res.status).toBe(200);
  const id = (await res.json()).id as string;

  const rows = bindingRows(id);
  expect(rows).toHaveLength(1);
  const row = rows[0];
  expect(row).toMatchObject({
    terminal_id: id,
    user_id: ownerId,
    os_username: "dk-bind-a",
    os_uid: 63001,
    os_gid: 63001,
    mapping_updated_at: version,
    tmux_session_name: sessionName(id),
    tmux_session_created: created,
    // The start-up handshake does not run in tests.
    broker_protocol: null,
  });
  expect(Number.isNaN(Date.parse(row.created_at))).toBe(false);

  // The creation time is read as the mapped account, with the one fixed
  // format, right after new-session.
  const subs = execCalls.map((call) => call.profileArgs[0]);
  const made = subs.indexOf("new-session");
  expect(made).toBeGreaterThanOrEqual(0);
  expect(execCalls[made + 1]).toEqual({
    username: "dk-bind-a",
    uid: 63001,
    session: sessionName(id),
    profileArgs: ["list-sessions", "-F", SESSION_CREATED_FORMAT],
  });
  expect(subs.filter((sub) => sub === "list-sessions")).toHaveLength(1);

  // The read function I7 will use returns the same record.
  expect(getBrokeredSessionBinding(db, id)).toEqual({
    terminalId: id,
    userId: ownerId,
    osUsername: "dk-bind-a",
    osUid: 63001,
    osGid: 63001,
    mappingUpdatedAt: version,
    tmuxSessionName: sessionName(id),
    tmuxSessionCreated: created,
    brokerProtocol: null,
    createdAt: row.created_at,
  });
  const session = db
    .query("SELECT status, exec_kind, os_uid FROM terminal_sessions WHERE id = ?")
    .get(id);
  expect(session).toEqual({ status: "active", exec_kind: "brokered", os_uid: 63001 });
});

test("a brokered create in a folder below one the service account cannot enter sends that folder to the root helper, never the service account's home", async () => {
  // A person's home is private (0700): the service account cannot look into
  // it, so it must not judge a folder below it. The root helper enters the
  // folder as the person and refuses one the person cannot enter. Before the
  // fix the server's own stat failed and the terminal was started in the
  // service account's HOME instead (a 500 when the person may not enter it).
  if (process.getuid?.() === 0) return; // root looks into any folder
  process.env.DECKTERM_OS_ISOLATION = "1";
  mapOwner("dk-bind-e", 63006);
  const home = join(workDir, "private-home");
  const project = join(home, "project");
  mkdirSync(project, { recursive: true });
  chmodSync(home, 0o000);
  execCalls.length = 0;
  lastExecCwds.length = 0;
  try {
    const res = await as(ownerSub, "/api/terminals", {
      method: "POST",
      body: JSON.stringify({ cwd: project, cols: 80, rows: 24 }),
    });
    expect([res.status, res.status === 200 ? "" : await res.text()]).toEqual([200, ""]);
    const term = await res.json();
    expect(term.cwd).toBe(project);
    const made = execCalls.findIndex((call) => call.profileArgs[0] === "new-session");
    expect(made).toBeGreaterThanOrEqual(0);
    expect(lastExecCwds[made]).toBe(project);
    expect(execCalls[made]!.profileArgs.slice(-2)).toEqual(["-c", project]);
    expect(
      (db.query("SELECT cwd FROM terminal_sessions WHERE id = ?").get(term.id) as { cwd: string })
        .cwd,
    ).toBe(project);
  } finally {
    chmodSync(home, 0o755);
  }
});

test("a brokered create without a folder starts in the person's granted folder, never the service account's home", async () => {
  // resolveBrokeredStartDir(c, null) gives brokeredDefaultRoot: the first
  // granted root the person may use. Nothing empty reaches createOwnedTerminal.
  process.env.DECKTERM_OS_ISOLATION = "1";
  mapOwner("dk-bind-e", 63006);
  execCalls.length = 0;
  lastExecCwds.length = 0;
  for (const body of [{ cols: 80, rows: 24 }, { cwd: "", cols: 80, rows: 24 }]) {
    const res = await as(ownerSub, "/api/terminals", {
      method: "POST",
      body: JSON.stringify(body),
    });
    expect([res.status, res.status === 200 ? "" : await res.text()]).toEqual([200, ""]);
    const term = await res.json();
    expect(term.cwd).toBe(workDir);
  }
  const made = execCalls
    .map((call, i) => [call.profileArgs[0], lastExecCwds[i]])
    .filter(([sub]) => sub === "new-session");
  expect(made).toEqual([
    ["new-session", workDir],
    ["new-session", workDir],
  ]);
});

test("a folder the root helper refuses (gone, or the person cannot enter it) answers 403 with one plain sentence, no path and no account", async () => {
  process.env.DECKTERM_OS_ISOLATION = "1";
  mapOwner("dk-bind-e", 63006);
  const missing = join(workDir, "deleted-task-folder");
  newSessionAnswer = {
    code: 71,
    stdout: "",
    stderr: `deckterm-broker: chdir('${missing}') failed as user: [Errno 2] No such file or directory: '${missing}'\n`,
  };
  const before = (
    db.query("SELECT COUNT(*) AS n FROM terminal_sessions").get() as { n: number }
  ).n;
  try {
    const res = await as(ownerSub, "/api/terminals", {
      method: "POST",
      body: JSON.stringify({ cwd: missing, cols: 80, rows: 24 }),
    });
    const text = await res.text();
    expect([res.status, text]).toEqual([403, expect.any(String)]);
    expect(JSON.parse(text)).toEqual({
      error: "Terminal folder unavailable",
      reason: "terminal_folder_unavailable",
      message:
        "This folder no longer exists or your account cannot enter it. Choose another folder.",
    });
    // Nothing the person did not send, and no account name.
    expect(text.includes("deleted-task-folder")).toBe(false);
    expect(text.includes("dk-bind")).toBe(false);
  } finally {
    newSessionAnswer = null;
  }
  // No terminal was registered or recorded.
  expect(
    (db.query("SELECT COUNT(*) AS n FROM terminal_sessions").get() as { n: number }).n,
  ).toBe(before);
  const list = await as(ownerSub, "/api/terminals");
  const listed = (await list.json()) as Array<{ cwd: string }>;
  expect(listed.some((t) => t.cwd === missing)).toBe(false);
});

test("an unreadable, malformed, ambiguous or future creation time writes no binding; the terminal still works", async () => {
  process.env.DECKTERM_OS_ISOLATION = "1";
  mapOwner("dk-bind-a", 63001);
  const now = Math.floor(Date.now() / 1000);
  const answers: Array<[string, (name: string) => string | null]> = [
    ["refused", () => null],
    ["not a number", (name) => `${name}\tsoon\t4242\n`],
    ["in the future", (name) => `${name}\t${now + 3600}\t4242\n`],
    ["listed twice", (name) => `${name}\t${now - 1}\t4242\n${name}\t${now - 2}\t4242\n`],
    ["not listed", () => `deckterm_${NAMESPACE}_other\t${now - 1}\t4242\n`],
  ];
  const warn = spyOn(console, "warn").mockImplementation(() => {});
  try {
    for (const [label, answer] of answers) {
      listAnswer = answer;
      warn.mockClear();
      const res = await createTerminal();
      expect([label, res.status]).toEqual([label, 200]);
      const id = (await res.json()).id as string;
      expect([label, bindingRows(id)]).toEqual([label, []]);
      expect([label, getBrokeredSessionBinding(db, id)]).toEqual([label, null]);
      const session = db
        .query("SELECT status, exec_kind FROM terminal_sessions WHERE id = ?")
        .get(id);
      expect([label, session]).toEqual([label, { status: "active", exec_kind: "brokered" }]);
      const lines = warn.mock.calls.map((call) => call.join(" "));
      expect([label, lines.filter((line) => line.includes(id) && line.includes("binding")).length]).toEqual([label, 1]);
    }
  } finally {
    warn.mockRestore();
    listAnswer = (name) => `${name}\t${Math.floor(Date.now() / 1000) - 1}\t4242\n`;
  }
});

test("a create refused by the post-registration mapping re-check writes no binding", async () => {
  process.env.DECKTERM_OS_ISOLATION = "1";
  mapOwner("dk-bind-b", 63002);
  const before = bindingRows().length;
  // The account changes while the session is being made: the re-check
  // after registration sees the drift and refuses the create.
  onNewSession = () => standInAccounts.set("dk-bind-b", { uid: 63099, gid: 63002 });
  try {
    const res = await createTerminal();
    expect(res.status).toBe(403);
    expect((await res.json()).reason).toBe("os_mapping_postcheck");
  } finally {
    onNewSession = () => {};
  }
  const refused = db
    .query(
      "SELECT resource_id FROM audit_events WHERE action = 'terminal.create' AND reason = 'os_mapping_postcheck'",
    )
    .all() as Array<{ resource_id: string }>;
  expect(refused).toHaveLength(1);
  const id = refused[0].resource_id;
  expect(bindingRows(id)).toEqual([]);
  expect(bindingRows().length).toBe(before);
  expect(
    db.query("SELECT COUNT(*) AS n FROM brokered_session_bindings WHERE os_uid = 63002").get(),
  ).toEqual({ n: 0 });
  // The refused terminal's row is ended, and so is every earlier brokered
  // row of this person (revocation); their bindings stay in the table until
  // retention removes them, but none is read as a live binding any more.
  expect(
    (db.query("SELECT status FROM terminal_sessions WHERE id = ?").get(id) as { status: string })
      .status,
  ).toBe("ended");
  for (const row of bindingRows()) {
    expect(getBrokeredSessionBinding(db, row.terminal_id)).toBeNull();
  }
});

test("a create whose post-registration re-check could not check the account ends only that terminal", async () => {
  process.env.DECKTERM_OS_ISOLATION = "1";
  mapOwner("dk-bind-e", 63005);
  const mapping = () =>
    db.query("SELECT * FROM user_os_mappings WHERE user_id = ?").get(ownerId);
  const statusOf = (id: string) =>
    (db.query("SELECT status FROM terminal_sessions WHERE id = ?").get(id) as { status: string })
      .status;
  const first = await createTerminal();
  expect(first.status).toBe(200);
  const running = (await first.json()).id as string;
  const before = mapping();
  const bindingsBefore = bindingRows().length;
  execCalls.length = 0;
  killCalls.length = 0;
  onNewSession = () => {
    lookupsFail = true;
  };
  scopeFoundInactive = true;
  try {
    const res = await createTerminal();
    expect(res.status).toBe(503);
    expect((await res.json()).reason).toBe("os_account_unchecked");
  } finally {
    onNewSession = () => {};
    lookupsFail = false;
    scopeFoundInactive = false;
  }
  // Only the refused terminal's own tmux session is killed; its row is ended
  // because the session is proven gone. The person's scope is not stopped.
  const killed = execCalls.filter((call) => call.profileArgs[0] === "kill-session");
  expect(killed).toHaveLength(1);
  const refusedId = killed[0].session.slice(sessionName("").length);
  expect(refusedId).not.toBe(running);
  expect(statusOf(refusedId)).toBe("ended");
  expect(killCalls).toEqual([]);
  expect(statusOf(running)).toBe("active");
  expect(mapping()).toEqual(before);
  expect(bindingRows().length).toBe(bindingsBefore);
});

test("isolation off: a create makes no broker call and writes no binding", async () => {
  delete process.env.DECKTERM_OS_ISOLATION;
  mapOwner("dk-bind-c", 63003);
  const before = bindingRows().length;
  execCalls.length = 0;
  spawnCalls.length = 0;
  killCalls.length = 0;

  const res = await createTerminal();
  expect(res.status).toBe(200);
  const id = (await res.json()).id as string;

  expect(execCalls).toEqual([]);
  expect(spawnCalls).toEqual([]);
  expect(killCalls).toEqual([]);
  expect(bindingRows(id)).toEqual([]);
  expect(bindingRows().length).toBe(before);
  expect(
    db.query("SELECT status, exec_kind, os_uid FROM terminal_sessions WHERE id = ?").get(id),
  ).toEqual({ status: "active", exec_kind: "legacy", os_uid: null });

  const del = await as(ownerSub, `/api/terminals/${id}`, { method: "DELETE" });
  expect(del.status).toBe(200);
});

// --- The state functions on their own ---------------------------------------

function seedBrokeredRow(id: string, osUid: number): void {
  recordTerminalSession(db, {
    id,
    actorUserId: ownerId,
    cwd: workDir,
    status: "active",
    execKind: "brokered",
    osUid,
  });
}

function bindingInput(id: string, version: string, osUid = 63004) {
  return {
    terminalId: id,
    userId: ownerId,
    osUsername: "dk-bind-d",
    osUid,
    osGid: osUid,
    mappingUpdatedAt: version,
    tmuxSessionName: sessionName(id),
    tmuxSessionCreated: Math.floor(Date.now() / 1000) - 5,
    brokerProtocol: 3,
  };
}

test("the binding is written only for an active brokered row of the same mapping version, once", () => {
  const version = mapOwner("dk-bind-d", 63004);

  seedBrokeredRow("term_bind_ok", 63004);
  expect(recordBrokeredSessionBinding(db, bindingInput("term_bind_ok", version))).toBe(true);
  const first = bindingRows("term_bind_ok");
  expect(first).toHaveLength(1);
  // A second write for the same terminal replaces nothing: it throws.
  expect(() =>
    recordBrokeredSessionBinding(db, {
      ...bindingInput("term_bind_ok", version),
      tmuxSessionCreated: 1,
    }),
  ).toThrow();
  expect(bindingRows("term_bind_ok")).toEqual(first);

  // Refusals: each writes nothing.
  const refusals: Array<[string, () => boolean]> = [
    ["older mapping version", () => {
      seedBrokeredRow("term_bind_v", 63004);
      return recordBrokeredSessionBinding(db, bindingInput("term_bind_v", "1999-01-01T00:00:00.000Z"));
    }],
    ["other uid than the mapping", () => {
      seedBrokeredRow("term_bind_u", 63005);
      return recordBrokeredSessionBinding(db, bindingInput("term_bind_u", version, 63005));
    }],
    ["no session row", () => recordBrokeredSessionBinding(db, bindingInput("term_bind_none", version))],
    ["legacy row", () => {
      recordTerminalSession(db, { id: "term_bind_l", actorUserId: ownerId, cwd: workDir, execKind: "legacy" });
      return recordBrokeredSessionBinding(db, bindingInput("term_bind_l", version));
    }],
    ["ended row", () => {
      recordTerminalSession(db, { id: "term_bind_e", actorUserId: ownerId, cwd: workDir, status: "ended", execKind: "brokered", osUid: 63004 });
      return recordBrokeredSessionBinding(db, bindingInput("term_bind_e", version));
    }],
    ["creation time in the future", () => {
      seedBrokeredRow("term_bind_f", 63004);
      return recordBrokeredSessionBinding(db, {
        ...bindingInput("term_bind_f", version),
        tmuxSessionCreated: Math.floor(Date.now() / 1000) + 3600,
      });
    }],
    ["creation time not a positive whole number", () => {
      seedBrokeredRow("term_bind_n", 63004);
      return recordBrokeredSessionBinding(db, {
        ...bindingInput("term_bind_n", version),
        tmuxSessionCreated: 1.5,
      });
    }],
  ];
  for (const [label, attempt] of refusals) {
    expect([label, attempt()]).toEqual([label, false]);
  }
  for (const id of ["term_bind_v", "term_bind_u", "term_bind_none", "term_bind_l", "term_bind_e", "term_bind_f", "term_bind_n"]) {
    expect([id, bindingRows(id)]).toEqual([id, []]);
  }

  // A suspended mapping or a disabled person writes nothing either.
  seedBrokeredRow("term_bind_s", 63004);
  suspendOsMapping(db, { userId: ownerId, reason: "test" });
  expect(recordBrokeredSessionBinding(db, bindingInput("term_bind_s", version))).toBe(false);
  const reactivated = mapOwner("dk-bind-d", 63004);
  setUserDisabled(db, { userId: ownerId, disabled: true });
  try {
    expect(recordBrokeredSessionBinding(db, bindingInput("term_bind_s", reactivated))).toBe(false);
  } finally {
    setUserDisabled(db, { userId: ownerId, disabled: false });
  }
  expect(bindingRows("term_bind_s")).toEqual([]);
});

test("retention removes a binding together with its ended row, and nothing else", async () => {
  const version = mapOwner("dk-bind-e", 63006);
  for (const id of ["term_ret_old", "term_ret_fresh", "term_ret_active"]) {
    seedBrokeredRow(id, 63006);
    expect(
      recordBrokeredSessionBinding(db, {
        ...bindingInput(id, version, 63006),
        osUsername: "dk-bind-e",
      }),
    ).toBe(true);
  }
  const now = new Date();
  const old = new Date(now.getTime() - 60 * 24 * 60 * 60 * 1000).toISOString();
  const fresh = new Date(now.getTime() - 24 * 60 * 60 * 1000).toISOString();
  const end = (id: string, at: string) =>
    db
      .query("UPDATE terminal_sessions SET status = 'ended', ended_at = ?, updated_at = ? WHERE id = ?")
      .run(at, at, id);
  end("term_ret_old", old);
  end("term_ret_fresh", fresh);

  // Until retention runs, an ended row's binding stays but is never read as
  // live.
  expect(bindingRows("term_ret_old")).toHaveLength(1);
  expect(getBrokeredSessionBinding(db, "term_ret_old")).toBeNull();
  expect(getBrokeredSessionBinding(db, "term_ret_fresh")).toBeNull();
  expect(getBrokeredSessionBinding(db, "term_ret_active")?.terminalId).toBe("term_ret_active");
  // Its recorded creation time can be read on purpose, for an ended row only.
  expect(getEndedSessionCreationTime(db, "term_ret_old")).toBe(
    (bindingRows("term_ret_old")[0] as { tmux_session_created: number }).tmux_session_created,
  );
  expect(getEndedSessionCreationTime(db, "term_ret_active")).toBeNull();
  expect(getEndedSessionCreationTime(db, "term_ret_nobody")).toBeNull();

  await runRetentionPrune(db, { now, endedSessionTtlDays: 30 });

  expect(db.query("SELECT id FROM terminal_sessions WHERE id = 'term_ret_old'").get()).toBeNull();
  expect(bindingRows("term_ret_old")).toEqual([]);
  expect(bindingRows("term_ret_fresh")).toHaveLength(1);
  expect(bindingRows("term_ret_active")).toHaveLength(1);
  // No binding is left without its session row.
  expect(
    db
      .query(
        "SELECT COUNT(*) AS n FROM brokered_session_bindings WHERE terminal_id NOT IN (SELECT id FROM terminal_sessions)",
      )
      .get(),
  ).toEqual({ n: 0 });
});

test("migration 13 adds the table once, and start-up drops a binding whose row is gone", () => {
  const marker = () =>
    db.query("SELECT version FROM schema_migrations WHERE version = 13").all();
  expect(marker()).toHaveLength(1);
  db.query(
    `INSERT INTO brokered_session_bindings
       (terminal_id, user_id, os_username, os_uid, os_gid, mapping_updated_at, tmux_session_name, tmux_session_created, broker_protocol, created_at)
     VALUES ('term_orphan', ?, 'dk-bind-x', 63007, 63007, 'v', 'deckterm_x_term_orphan', 1, NULL, 'now')`,
  ).run(ownerId);
  const kept = bindingRows().filter((row) => row.terminal_id !== "term_orphan").length;
  migrateFoundationDb(db);
  expect(marker()).toHaveLength(1);
  expect(bindingRows("term_orphan")).toEqual([]);
  expect(bindingRows().length).toBe(kept);
});
