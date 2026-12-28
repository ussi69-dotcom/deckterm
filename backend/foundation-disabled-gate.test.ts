import { ApiRequest } from "./test-support/api-request";
import { afterAll, beforeAll, beforeEach, expect, spyOn, test } from "bun:test";
import { Database } from "bun:sqlite";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createTestClientCredential } from "./oidc-test-issuer";
import { createSession } from "./services/auth-sessions";
import { UNREGISTERED_API_PATH, disabledPersonPace } from "./services/disabled-person-gate";
import type { DeckTermActor } from "./services/foundation-actors";
import {
  IdentityConflictError,
  bootstrapFirstAdmin,
  createInvitedUser,
  initializeFoundationState,
  resolveUserForActor,
  setUserDisabled,
} from "./services/foundation-state";

// A person whose account is turned off gets 403 user_disabled from every /api
// address, before its route runs, except from the few that stay open
// (services/disabled-person-gate.ts, which has tests of its own for the rules).
// Here: every registered route of the real app, who goes on to the routes as
// before, what the audit trail gets, and that looking a person up changes
// nothing.
//
// Foundation state is a module-level singleton in server.ts, so this file runs
// as its own `bun test` invocation. The people come with a verified Cloudflare
// Access token. The last tests build an app with company sign-in: from then on
// this process knows no other sign-in, so they stay last.

const TEAM = "test-team";
const AUD = "our-app";
const TENANT = "0a1b2c3d-0000-4000-8000-00000000c0de";
const ISSUER = `https://login.microsoftonline.com/${TENANT}/v2.0`;
const ORIGIN = "https://deckterm.example.test";
const BASE = "http://deckterm.test";
const MINUTE = 60_000;

/** What a turned-off person may still ask for, written out. */
const OPEN = ["GET /api/health", "GET /api/foundation/status"];
const OPEN_WITH_COMPANY_SIGN_IN = [...OPEN, "GET /api/auth/me", "POST /api/auth/logout"];

const REFUSAL = {
  error: "DeckTerm account disabled",
  message: "The current user is missing the required DeckTerm capability grant.",
  reason: "user_disabled",
  resourceType: "server",
  resourceId: "*",
};

type App = {
  fetch: (req: Request) => Response | Promise<Response>;
  routes: Array<{ method: string; path: string }>;
};

const PINNED_PREFIXES = ["DECKTERM_", "CF_ACCESS_"];
const PINNED_KEYS = ["ALLOWED_FILE_ROOTS", "TRUSTED_ORIGINS", "TMUX_BACKEND", "SHELL"];
const savedEnv: Record<string, string | undefined> = {};
const originalFetch = globalThis.fetch;

let workDir: string;
let stateDir: string;
let app: App;
let db: Database;
let served: typeof import("./server");
let signJwt: (sub: string, email?: string | null) => Promise<string>;
/** The person's id of each login that has one. */
const personId: Record<string, string> = {};

beforeAll(async () => {
  for (const key of Object.keys(process.env)) {
    if (PINNED_PREFIXES.some((prefix) => key.startsWith(prefix))) PINNED_KEYS.push(key);
  }
  for (const key of PINNED_KEYS) {
    savedEnv[key] = process.env[key];
    delete process.env[key];
  }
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
  const jwk = { ...(await crypto.subtle.exportKey("jwk", pair.publicKey)), kid: "key-1", use: "sig" };
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    if (String(input) === `https://${TEAM}.cloudflareaccess.com/cdn-cgi/access/certs`) {
      return Response.json({ keys: [jwk] });
    }
    return originalFetch(input as RequestInfo, init);
  }) as typeof fetch;
  const encode = (value: unknown) => Buffer.from(JSON.stringify(value)).toString("base64url");
  signJwt = async (sub, email = `${sub}@example.test`) => {
    const now = Math.floor(Date.now() / 1000);
    const content = `${encode({ alg: "RS256", kid: "key-1" })}.${encode({
      sub,
      ...(email === null ? {} : { email }),
      iss: `https://${TEAM}.cloudflareaccess.com`,
      aud: [AUD],
      iat: now,
      exp: now + 3600,
    })}`;
    const signature = await crypto.subtle.sign("RSASSA-PKCS1-v1_5", pair.privateKey, Buffer.from(content));
    return `${content}.${Buffer.from(signature).toString("base64url")}`;
  };

  workDir = mkdtempSync(join(tmpdir(), "dk-off-"));
  stateDir = join(workDir, "state");
  const root = mkdtempSync(join(workDir, "root-"));
  process.env.DECKTERM_STATE_DIR = stateDir;
  process.env.ALLOWED_FILE_ROOTS = root;
  process.env.DECKTERM_RUNTIME_ENV = "development";
  process.env.CF_ACCESS_REQUIRED = "1";
  process.env.CF_ACCESS_TEAM_NAME = TEAM;
  process.env.CF_ACCESS_AUD = AUD;
  process.env.TMUX_BACKEND = "0";
  process.env.SHELL = "/bin/false";

  const state = await initializeFoundationState({ stateDir, allowedFileRoots: [root], env: {} });
  db = state.db;
  const bootstrapped = await bootstrapFirstAdmin({
    state,
    stateDir,
    actorUserId: "owner-sub",
    actorEmail: "owner-sub@example.test",
    token: readFileSync(join(stateDir, "bootstrap-token"), "utf8").trim(),
    authIdentity: { provider: "cloudflare_access", providerSubject: "owner-sub" },
    env: {},
  });
  if (!bootstrapped.ok) throw new Error(`bootstrap failed: ${bootstrapped.error}`);

  const invite = (login: string, issuer = TEAM) =>
    (personId[login] = createInvitedUser(db, {
      provider: "cloudflare_access",
      issuer,
      subject: login,
      role: "member",
    }).user.id);
  invite("on-sub");
  invite("off-sub");
  // Two people from a release whose identities named no issuer.
  invite("old-on-sub", "");
  invite("old-off-sub", "");
  // Two people from a release without identities: their id is the login's id.
  for (const name of ["bare-on", "bare-off"]) {
    const id = invite(`${name}-sub`);
    db.query("DELETE FROM auth_identities WHERE user_id = ?").run(id);
    personId[name] = id;
  }
  // One login that two identity rows claim, for two people.
  const first = invite("both-sub");
  const second = invite("other-sub", "");
  db.query("UPDATE auth_identities SET provider_subject = 'both-sub' WHERE user_id = ?").run(second);
  for (const id of [personId["off-sub"]!, personId["old-off-sub"]!, personId["bare-off"]!, first, second]) {
    setUserDisabled(db, { userId: id, disabled: true });
  }

  served = await import("./server");
  app = served.createWebApp() as unknown as App;
});

beforeEach(() => disabledPersonPace.reset());

afterAll(() => {
  globalThis.fetch = originalFetch;
  db?.close();
  for (const [key, value] of Object.entries(savedEnv)) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
  rmSync(workDir, { recursive: true, force: true });
});

type Init = { method?: string; headers?: Record<string, string>; body?: BodyInit };

async function requestAs(login: string, path: string, init: Init = {}): Promise<Request> {
  return new ApiRequest(`${BASE}${path}`, {
    ...init,
    headers: {
      ...(typeof init.body === "string" ? { "content-type": "application/json" } : {}),
      "cf-access-jwt-assertion": await signJwt(login),
      ...init.headers,
    },
  });
}

async function answerOf(res: Response): Promise<{ status: number; body: any }> {
  const text = await res.text();
  let body: unknown = text;
  try {
    body = JSON.parse(text);
  } catch {}
  return { status: res.status, body };
}

const ask = async (login: string, path: string, init?: Init) =>
  answerOf(await app.fetch(await requestAs(login, path, init)));

type Row = { actor: string | null; action: string; type: string; id: string | null; decision: string; reason: string | null; data: any };

const lastRow = () =>
  (db.query("SELECT coalesce(max(rowid), 0) AS n FROM audit_events").get() as { n: number }).n;

const rowsSince = (rowid: number): Row[] =>
  (
    db
      .query(
        `SELECT actor_user_id AS actor, action, resource_type AS type, resource_id AS id, decision, reason, data_json AS data
         FROM audit_events WHERE rowid > ? ORDER BY rowid`,
      )
      .all(rowid) as Row[]
  ).map((row) => ({ ...row, data: JSON.parse(row.data) }));

const refusedRow = (login: string, id: string, data: Record<string, unknown>): Row => ({
  actor: personId[login]!,
  action: "account.refused",
  type: "route",
  id,
  decision: "deny",
  reason: "user_disabled",
  data,
});

/** Every row of the people and of their logins. */
const people = () => [
  db.query("SELECT * FROM users ORDER BY id").all(),
  db.query("SELECT * FROM auth_identities ORDER BY id").all(),
];

type Tried = { key: string; path: string; method: string };

/** Every route that the app has, middlewares left out, with a value for each
 *  parameter. */
function registeredRoutes(of: App): Tried[] {
  const seen = new Map<string, Tried>();
  for (const route of of.routes) {
    if (route.path.includes("*")) continue;
    // A route of app.all() is tried as GET.
    const method = route.method === "ALL" ? "GET" : route.method;
    const key = `${method} ${route.path}`;
    seen.set(key, { key, method, path: route.path.replace(/:[A-Za-z0-9_]+(\{[^}]*\})?/g, "some-id") });
  }
  return [...seen.values()];
}

const bodyFor = (method: string) => (method === "GET" ? {} : { body: "{}" });

// ---------------------------------------------------------------------------
// Every route
// ---------------------------------------------------------------------------

test("every registered route refuses a turned-off person, before it reads a body; only the open ones answer", async () => {
  const routes = registeredRoutes(app);
  // Every route is under /api/, where the gate stands, or belongs to signing in.
  expect(routes.filter(({ path }) => !path.startsWith("/api/") && !path.startsWith("/auth/"))).toEqual([]);
  const wrong: unknown[] = [];
  const answered: string[] = [];
  for (const { key, method, path } of routes) {
    if (!path.startsWith("/api/")) continue;
    disabledPersonPace.reset();
    const before = lastRow();
    const request = await requestAs("off-sub", path, { method, ...bodyFor(method) });
    const res = await app.fetch(request);
    if (OPEN.includes(key)) {
      expect([key, res.status]).toEqual([key, 200]);
      answered.push(key);
      continue;
    }
    const { status, body } = await answerOf(res);
    // The row names the route by its pattern, so each route was recognised.
    const row = refusedRow("off-sub", key, { ...(key.includes(":") ? { id: "some-id" } : {}), suppressed: 0 });
    if (
      status !== 403 ||
      request.bodyUsed ||
      !Bun.deepEquals(body, REFUSAL) ||
      !Bun.deepEquals(rowsSince(before), [row])
    ) {
      wrong.push([key, status, body?.reason ?? body, request.bodyUsed, rowsSince(before)]);
    }
  }
  expect(wrong.map((entry) => JSON.stringify(entry))).toEqual([]);
  expect(answered.sort()).toEqual([...OPEN].sort());
  // The walk saw the routes it is about.
  expect(routes.length).toBeGreaterThanOrEqual(95);
  const keys = routes.map(({ key }) => key);
  for (const known of [
    "POST /api/bootstrap",
    "GET /api/stats",
    "GET /api/harnesses",
    "POST /api/host/services/act",
    "POST /api/terminals",
    "GET /api/git/status",
    "POST /api/files/upload",
    "PUT /api/settings",
  ]) {
    expect(keys).toContain(known);
  }
});

test("the refusal is not kept by a browser or an edge, and names no capability", async () => {
  const res = await app.fetch(await requestAs("off-sub", "/api/settings"));
  expect(res.status).toBe(403);
  expect(res.headers.get("cache-control")).toContain("no-store");
  expect(res.headers.get("cdn-cache-control")).toBe("no-store");
  expect(res.headers.get("cloudflare-cdn-cache-control")).toBe("no-store");
  expect(res.headers.get("x-content-type-options")).toBe("nosniff");
  expect(await res.json()).toEqual(REFUSAL);
});

test("an upload over the size limit and a reserved Trash path get the same refusal: it comes before every other check", async () => {
  const upload = await ask("off-sub", "/api/files/upload", {
    method: "POST",
    headers: { "content-length": String(10 ** 12) },
    body: "{}",
  });
  expect(upload).toEqual({ status: 403, body: REFUSAL });
  const trash = encodeURIComponent(join(process.env.ALLOWED_FILE_ROOTS!, ".deckterm-trash"));
  expect(await ask("off-sub", `/api/browse?path=${trash}`)).toEqual({ status: 403, body: REFUSAL });
});

test("an address without a route, another method on an open address and one that only looks open are refused too", async () => {
  for (const [method, path] of [
    ["GET", "/api/nothing-here"],
    ["GET", "/api/auth/me"],
    ["POST", "/api/auth/logout"],
    ["DELETE", "/api/foundation/status"],
    ["GET", "/api/health/"],
    ["GET", "/api/healthz"],
    ["GET", "/api/health%2F"],
    ["PUT", "/api/stats"],
  ] as const) {
    disabledPersonPace.reset();
    const before = lastRow();
    const answer = await ask("off-sub", path, { method, ...bodyFor(method) });
    expect([method, path, answer]).toEqual([method, path, { status: 403, body: REFUSAL }]);
    // The row says so in fixed words, and not what was asked for.
    expect(rowsSince(before)).toEqual([refusedRow("off-sub", UNREGISTERED_API_PATH, { suppressed: 0 })]);
  }
});

test("the open answers, also to HEAD: the health answer, and the status that says the account is turned off and names no folder", async () => {
  const before = lastRow();
  for (const path of ["/api/health", "/api/foundation/status"]) {
    expect((await app.fetch(await requestAs("off-sub", path, { method: "HEAD" }))).status).toBe(200);
  }
  const { status, body } = await ask("off-sub", "/api/foundation/status");
  expect(status).toBe(200);
  expect(body.auth.user).toMatchObject({ id: personId["off-sub"], disabled: true });
  expect(body.auth.maySetup).toBe(false);
  expect(JSON.stringify(body)).not.toContain(workDir);
  expect(rowsSince(before)).toEqual([]);
});

// ---------------------------------------------------------------------------
// Who goes on to the routes
// ---------------------------------------------------------------------------

test("an enabled person, a login without a person, two claims on one login and a token that names nobody get the routes' own answers", async () => {
  const before = lastRow();
  const reasonOf = async (login: string, path: string, init?: Init) => {
    const { status, body } = await ask(login, path, init);
    return [status, body?.reason ?? null];
  };
  expect(await reasonOf("on-sub", "/api/stats")).toEqual([200, null]);
  expect(await reasonOf("on-sub", "/api/terminals")).toEqual([200, null]);
  expect(await reasonOf("on-sub", "/api/users")).toEqual([403, "missing_role"]);
  expect(await reasonOf("on-sub", "/api/nothing-here")).toEqual([404, null]);
  expect(await reasonOf("nobody-sub", "/api/stats")).toEqual([200, null]);
  expect(await reasonOf("nobody-sub", "/api/users")).toEqual([403, "missing_role"]);
  expect(await reasonOf("both-sub", "/api/stats")).toEqual([200, null]);
  expect(await reasonOf("both-sub", "/api/terminals")).toEqual([403, "identity_conflict"]);
  // A service token has no e-mail, and so no identity here.
  const service = { "cf-access-jwt-assertion": await signJwt("service", null) };
  expect(await reasonOf("", "/api/stats", { headers: service })).toEqual([200, null]);
  expect(await ask("", "/api/terminals", { headers: service })).toEqual({ status: 401, body: "Unauthorized" });
  // The health address asks nobody who they are, whatever the method.
  expect(await ask("off-sub", "/api/health", { method: "POST", body: "{}" })).toEqual({ status: 404, body: "404 Not Found" });
  expect(await ask("", "/api/host/summary", { headers: service })).toEqual({ status: 200, body: { enabled: false } });
  expect(rowsSince(before).filter((row) => row.action === "account.refused")).toEqual([]);
});

// A test-run cookie counts only in the exact development harness. Anywhere else the request is refused,
// whoever sends it: one that does not parse, and one that would be right there.
const TEST_RUN_COOKIES = {
  e2e_run_cookie_invalid: "deckterm_e2e_run=invalid",
  e2e_run_context_invalid: "deckterm_e2e_run=0123456789abcdef0123456789abcdef",
};
const FORBIDDEN = { status: 403, body: "Forbidden" };

test("with a test-run cookie that is not accepted no registered route answers but the health answer, whoever asks", async () => {
  const answered = new Set<string>();
  for (const cookie of Object.values(TEST_RUN_COOKIES)) {
    for (const login of ["on-sub", "off-sub"]) {
      for (const { key, method, path } of registeredRoutes(app)) {
        const { status } = await ask(login, path, { method, headers: { cookie }, ...bodyFor(method) });
        if (status < 400) answered.add(key);
      }
    }
  }
  expect([...answered]).toEqual(["GET /api/health"]);
});

test("the routes that tell everybody the same refuse such a cookie like the others do, with no audit row, and answer without it", async () => {
  const before = lastRow();
  for (const cookie of Object.values(TEST_RUN_COOKIES)) {
    for (const login of ["on-sub", "off-sub"]) {
      for (const path of ["/api/stats", "/api/harnesses", "/api/host/summary", "/api/terminals"]) {
        expect([login, path, await ask(login, path, { headers: { cookie } })]).toEqual([login, path, FORBIDDEN]);
      }
    }
  }
  // Also while the host monitor is on.
  served.setHostMonitorForTests({ mode: "synthetic" } as never);
  try {
    const headers = { cookie: TEST_RUN_COOKIES.e2e_run_cookie_invalid };
    expect(await ask("on-sub", "/api/host/summary", { headers })).toEqual(FORBIDDEN);
  } finally {
    served.setHostMonitorForTests(null);
  }
  expect(rowsSince(before)).toEqual([]);
  for (const path of ["/api/stats", "/api/harnesses", "/api/host/summary"]) {
    expect([path, (await ask("on-sub", path)).status]).toEqual([path, 200]);
  }
});

test("the routes with a refusal of their own for such a cookie keep it, with its row; an address without a route stays 404", async () => {
  for (const [reason, cookie] of Object.entries(TEST_RUN_COOKIES)) {
    const before = lastRow();
    for (const login of ["on-sub", "off-sub"]) {
      expect(await ask(login, "/api/users", { headers: { cookie } })).toEqual({ status: 403, body: { error: "Forbidden", reason } });
      expect((await ask(login, "/api/nothing-here", { headers: { cookie } })).status).toBe(404);
    }
    const row = { actor: null, action: "users.list", decision: "deny", reason: "unauthenticated" };
    expect(rowsSince(before)).toMatchObject([row, row]);
  }
});

test("with the development bypass nobody is refused here", async () => {
  process.env.DECKTERM_LEGACY_NO_BOOTSTRAP = "1";
  try {
    const before = lastRow();
    expect((await ask("off-sub", "/api/stats")).status).toBe(200);
    expect(rowsSince(before)).toEqual([]);
  } finally {
    delete process.env.DECKTERM_LEGACY_NO_BOOTSTRAP;
  }
});

test("a person who is enabled again gets in with the next request", async () => {
  setUserDisabled(db, { userId: personId["on-sub"]!, disabled: true });
  try {
    expect((await ask("on-sub", "/api/stats")).status).toBe(403);
  } finally {
    setUserDisabled(db, { userId: personId["on-sub"]!, disabled: false });
  }
  expect((await ask("on-sub", "/api/stats")).status).toBe(200);
});

test("a person who cannot be looked up is not let through: the answer is 500", async () => {
  const errors = spyOn(console, "error").mockImplementation(() => {});
  const broken = spyOn(Database.prototype, "query").mockImplementation(() => {
    throw new Error("disk I/O error");
  });
  try {
    for (const login of ["off-sub", "on-sub"]) {
      expect(await ask(login, "/api/stats")).toEqual({ status: 500, body: { error: "Internal server error" } });
    }
  } finally {
    broken.mockRestore();
    errors.mockRestore();
  }
});

// ---------------------------------------------------------------------------
// Looking a person up changes nothing
// ---------------------------------------------------------------------------

test("asking who somebody is changes no person and no login: on routes that never ask, and on an address without a route", async () => {
  const before = people();
  for (const [login, isOff] of [
    ["nobody-sub", false],
    ["on-sub", false],
    ["off-sub", true],
    ["old-on-sub", false],
    ["old-off-sub", true],
    [personId["bare-on"]!, false],
    [personId["bare-off"]!, true],
    ["both-sub", false],
  ] as const) {
    for (const [path, status] of [
      ["/api/stats", 200],
      ["/api/harnesses", 200],
      ["/api/nothing-here", 404],
    ] as const) {
      expect([login, path, (await ask(login, path)).status]).toEqual([login, path, isOff ? 403 : status]);
    }
  }
  expect(people()).toEqual(before);
});

test("the lookup that only reads finds the same person as the one the routes use, for every kind of login", async () => {
  const { findUserForActor } = await import("./services/foundation-state");
  const dir = mkdtempSync(join(workDir, "lookup-"));
  const env = { CF_ACCESS_TEAM_NAME: TEAM, DECKTERM_OIDC_REQUIRED: "1", DECKTERM_OIDC_ISSUER: ISSUER };
  const { db: own } = await initializeFoundationState({ stateDir: join(dir, "state"), allowedFileRoots: [], env: {} });
  try {
    const invite = (provider: string, issuer: string, subject: string) =>
      createInvitedUser(own, { provider, issuer, subject, role: "member" }, env).user.id;
    const withoutLogin = (id: string) => {
      own.query("DELETE FROM auth_identities WHERE user_id = ?").run(id);
      return id;
    };
    const oid = (digit: string) => `oid:${digit.repeat(8)}-0000-4000-8000-000000000000`;
    const access = (id: string): DeckTermActor => ({ id, email: `${id}@example.test`, source: "cloudflare_access" });
    const tunnel = (email: string): DeckTermActor => ({ id: email, email, source: "cloudflare_tunnel" });
    const company = (subject: string, issuer = ISSUER, id = "x"): DeckTermActor => ({
      id,
      email: "x@example.test",
      source: "oidc",
      issuer,
      subject,
    });

    const exact = invite("cloudflare_access", TEAM, "exact");
    const old = invite("cloudflare_access", "", "old");
    const bare = withoutLogin(invite("cloudflare_access", TEAM, "bare"));
    const mail = invite("cloudflare_tunnel", "", "mail@example.test");
    const signedIn = invite("oidc", ISSUER, oid("1"));
    // Two rows for one login: of two people, and of the same person.
    invite("cloudflare_access", TEAM, "both");
    const rival = invite("cloudflare_access", "", "rival");
    own.query("UPDATE auth_identities SET provider_subject = 'both' WHERE user_id = ?").run(rival);
    const twice = invite("cloudflare_access", TEAM, "twice");
    const spare = invite("cloudflare_access", "", "spare");
    own.query("UPDATE auth_identities SET provider_subject = 'twice', user_id = ? WHERE user_id = ?").run(twice, spare);

    for (const [name, actor, expected] of [
      ["an identity with its issuer", access("exact"), exact],
      ["an identity without an issuer", access("old"), old],
      ["a person whose id is the login's id", access(bare), bare],
      ["a tunnel address", tunnel("mail@example.test"), mail],
      ["a tunnel address of nobody", tunnel("guest@example.test"), null],
      ["the development person, when there is none", { id: "anonymous", email: "anonymous", source: "legacy_dev" }, null],
      ["company sign-in", company(oid("1")), signedIn],
      ["company sign-in of somebody unknown", company(oid("2")), null],
      ["company sign-in of another issuer", company(oid("1"), "https://issuer.example"), null],
      ["company sign-in with a person's id", company(oid("2"), ISSUER, exact), null],
      ["a login with the id of a company person", access(signedIn), null],
      ["nobody", access("nobody"), null],
      ["two rows of one person", access("twice"), twice],
      ["two rows of two people", access("both"), "conflict"],
    ] as Array<[string, DeckTermActor, string | null]>) {
      const outcome = (find: () => string | null) => {
        try {
          return find();
        } catch (error) {
          return error instanceof IdentityConflictError ? "conflict" : String(error);
        }
      };
      const rows = () => [own.query("SELECT * FROM users ORDER BY id").all(), own.query("SELECT * FROM auth_identities ORDER BY id").all()];
      const before = rows();
      expect([name, outcome(() => findUserForActor(own, actor, env)?.id ?? null)]).toEqual([name, expected]);
      expect([name, rows()]).toEqual([name, before]);
      // The other one may give the login its identity row; it finds the same person.
      expect([name, outcome(() => resolveUserForActor(own, actor, env)?.user.id ?? null)]).toEqual([name, expected]);
    }
  } finally {
    own.close();
  }
});

test("the lookup that only reads sees one state of the database, also when another process gives the login its issuer meanwhile", async () => {
  const { findUserForActor } = await import("./services/foundation-state");
  const dir = mkdtempSync(join(workDir, "snapshot-"));
  const env = { CF_ACCESS_TEAM_NAME: TEAM };
  const { db: own } = await initializeFoundationState({ stateDir: join(dir, "state"), allowedFileRoots: [], env: {} });
  // Another connection, as a command-line tool has one.
  const other = new Database(own.filename);
  try {
    const id = createInvitedUser(own, { provider: "cloudflare_access", issuer: "", subject: "old", role: "member" }, env).user.id;
    setUserDisabled(own, { userId: id, disabled: true });
    const query = own.query.bind(own);
    let reads = 0;
    own.query = ((sql: string) => {
      const statement = query(sql);
      return {
        get: (...args: never[]) => {
          const row = statement.get(...args);
          reads += 1;
          if (reads === 1) {
            other.query("UPDATE auth_identities SET issuer = ? WHERE user_id = ?").run(TEAM, id);
          }
          return row;
        },
      };
    }) as never;
    const actor: DeckTermActor = { id: "old", email: "old@example.test", source: "cloudflare_access" };
    expect(findUserForActor(own, actor, env)).toMatchObject({ id, disabled: true });
    expect(reads).toBeGreaterThan(1);
    expect(query("SELECT issuer FROM auth_identities WHERE user_id = ?").get(id)).toEqual({ issuer: TEAM });
    // The next request sees the new state, and finds the same person.
    expect(findUserForActor(own, actor, env)).toMatchObject({ id, disabled: true });
  } finally {
    other.close();
    own.close();
  }
});

// ---------------------------------------------------------------------------
// The audit trail
// ---------------------------------------------------------------------------

test("a refused change has one row per person and route in 10 minutes; the next row says how many came in between", async () => {
  let now = 0;
  disabledPersonPace.reset(() => now);
  const before = lastRow();
  const resize = (login: string, id: string) => ask(login, `/api/terminals/${id}/resize`, { method: "POST", body: "{}" });
  for (const id of ["t1", "t2", "t3"]) expect((await resize("off-sub", id)).status).toBe(403);
  await ask("off-sub", "/api/terminals/t1", { method: "DELETE" });
  await resize("old-off-sub", "t9");
  const RESIZE = "POST /api/terminals/:id/resize";
  const first = [
    refusedRow("off-sub", RESIZE, { id: "t1", suppressed: 0 }),
    refusedRow("off-sub", "DELETE /api/terminals/:id", { id: "t1", suppressed: 0 }),
    refusedRow("old-off-sub", RESIZE, { id: "t9", suppressed: 0 }),
  ];
  expect(rowsSince(before)).toEqual(first);
  now = 10 * MINUTE - 1;
  await resize("off-sub", "t4");
  expect(rowsSince(before)).toEqual(first);
  now = 10 * MINUTE;
  await resize("off-sub", "t".repeat(200));
  expect(rowsSince(before)).toEqual([...first, refusedRow("off-sub", RESIZE, { id: "t".repeat(128), suppressed: 3 })]);
});

test("the rows of a refused change and of a refused read keep an id of 128 characters whole and cut a longer one there", async () => {
  let now = 0;
  disabledPersonPace.reset(() => now);
  const asked = [
    ["POST", "/api/terminals/:id/resize", (id: string) => `/api/terminals/${id}/resize`],
    ["GET", "/api/tasks/:id", (id: string) => `/api/tasks/${id}`],
  ] as const;
  const whole = "a".repeat(127) + "b";
  for (const [method, pattern, path] of asked) {
    for (const id of [whole, `${whole}c`, whole + "c".repeat(200)]) {
      now += 60 * MINUTE;
      const before = lastRow();
      expect((await ask("off-sub", path(id), { method, ...bodyFor(method) })).status).toBe(403);
      expect(rowsSince(before)).toEqual([refusedRow("off-sub", `${method} ${pattern}`, { id: whole, suppressed: 0 })]);
    }
  }
});

test("all refused reads of a person share one row an hour, however often a page asks", async () => {
  let now = 0;
  disabledPersonPace.reset(() => now);
  const before = lastRow();
  const poll = async () => {
    for (const path of ["/api/terminals", "/api/host/summary", "/api/tasks/abc", "/api/nothing-here"]) {
      expect([path, (await ask("off-sub", path)).status]).toEqual([path, 403]);
    }
  };
  for (now = 0; now < 60 * MINUTE; now += 6 * MINUTE) await poll();
  const first = refusedRow("off-sub", "GET /api/terminals", { suppressed: 0 });
  expect(rowsSince(before)).toEqual([first]);
  now = 60 * MINUTE;
  expect((await ask("off-sub", "/api/tasks/abc")).status).toBe(403);
  expect(rowsSince(before)).toEqual([first, refusedRow("off-sub", "GET /api/tasks/:id", { id: "abc", suppressed: 39 })]);
});

test("a row that cannot be written is one line in the log; the refusal stands, and the next one has the row", async () => {
  const before = lastRow();
  const lines: string[] = [];
  const errors = spyOn(console, "error").mockImplementation((...args: unknown[]) => {
    lines.push(args.map(String).join(" "));
  });
  db.exec(`CREATE TRIGGER no_refusal_rows BEFORE INSERT ON audit_events
           WHEN NEW.action = 'account.refused' BEGIN SELECT RAISE(ABORT, 'not now'); END`);
  try {
    expect(await ask("off-sub", "/api/stats")).toEqual({ status: 403, body: REFUSAL });
  } finally {
    db.exec("DROP TRIGGER no_refusal_rows");
    errors.mockRestore();
  }
  expect(lines).toHaveLength(1);
  expect(lines[0]).toContain("the row of a refused request could not be written");
  expect(rowsSince(before)).toEqual([]);
  expect((await ask("off-sub", "/api/stats")).status).toBe(403);
  expect(rowsSince(before)).toEqual([refusedRow("off-sub", "GET /api/stats", { suppressed: 1 })]);
});

// ---------------------------------------------------------------------------
// The checks in the routes
// ---------------------------------------------------------------------------

test("an account that is turned off while a request is under way is refused by the route's own check, with its own row", async () => {
  const reading = Promise.withResolvers<void>();
  const rest = Promise.withResolvers<void>();
  const body = new ReadableStream<Uint8Array>(
    {
      async pull(controller) {
        reading.resolve();
        await rest.promise;
        controller.enqueue(new TextEncoder().encode(JSON.stringify({ cwd: process.env.ALLOWED_FILE_ROOTS })));
        controller.close();
      },
    },
    { highWaterMark: 0 },
  );
  const before = lastRow();
  const request = await requestAs("on-sub", "/api/terminals", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body,
    duplex: "half",
  } as Init);
  const answer = app.fetch(request);
  // The route reads the body: the gate has let the request through.
  await reading.promise;
  setUserDisabled(db, { userId: personId["on-sub"]!, disabled: true });
  try {
    rest.resolve();
    expect(await answerOf(await answer)).toMatchObject({
      status: 403,
      body: { reason: "user_disabled", capability: "terminal.create" },
    });
  } finally {
    setUserDisabled(db, { userId: personId["on-sub"]!, disabled: false });
  }
  expect(rowsSince(before).map((row) => [row.actor, row.action, row.decision, row.reason])).toEqual([
    [personId["on-sub"]!, "terminal.create", "deny", "user_disabled"],
  ]);
});

// ---------------------------------------------------------------------------
// Company sign-in. Keep these last: they change how this process signs in.
// ---------------------------------------------------------------------------

test("with company sign-in a session of a turned-off person is asked to sign in, as before; an account turned off right after that check is refused by every route but the open ones", async () => {
  const credential = await createTestClientCredential();
  const keyFile = join(workDir, "client-key.pem");
  const certFile = join(workDir, "client-cert.pem");
  writeFileSync(keyFile, credential.privateKeyPem, { mode: 0o600 });
  writeFileSync(certFile, credential.certificatePem, { mode: 0o644 });
  process.env.DECKTERM_OIDC_REQUIRED = "1";
  process.env.DECKTERM_OIDC_ISSUER = ISSUER;
  const config = await served.loadOidcSignInConfig({
    DECKTERM_OIDC_REQUIRED: "1",
    DECKTERM_OIDC_PROFILE: "entra",
    DECKTERM_OIDC_ISSUER: ISSUER,
    DECKTERM_OIDC_TENANT_ID: TENANT,
    DECKTERM_OIDC_CLIENT_ID: "6a1b2c3d-0000-4000-8000-000000000001",
    DECKTERM_OIDC_CLIENT_KEY_FILE: keyFile,
    DECKTERM_OIDC_CLIENT_CERT_FILE: certFile,
    DECKTERM_OIDC_REDIRECT_URI: `${ORIGIN}/auth/callback`,
    DECKTERM_PUBLISH_MODE: "nginx",
    TRUSTED_ORIGINS: ORIGIN,
  });
  if (!config) throw new Error("the company sign-in configuration of this test did not validate");

  const subject = "oid:1111aaaa-2222-4333-8444-55555555cafe";
  const id = (personId.company = createInvitedUser(db, {
    provider: "oidc",
    issuer: ISSUER,
    subject,
    role: "member",
  }).user.id);
  const setOff = (off: boolean) => db.query("UPDATE users SET disabled = ? WHERE id = ?").run(off ? 1 : 0, id);
  /** Turns the account off once the session's check, which runs in one piece from here, is through. */
  let offAfterCheck = false;
  const companyApp = served.createWebApp({
    oidcClock: () => {
      if (offAfterCheck) {
        offAfterCheck = false;
        queueMicrotask(() => setOff(true));
      }
      return new Date();
    },
  }) as unknown as App;
  const created = createSession(db, {
    userId: id,
    identity: { provider: "oidc", issuer: ISSUER, subject },
    email: "company@example.test",
    fingerprint: config.fingerprint,
    now: new Date(),
  });
  if (!created.ok) throw new Error(`session refused: ${created.reason}`);
  const headers = { cookie: `__Host-deckterm_session=${created.handle}` };
  const send = async (method: string, path: string) => {
    const request = await requestAs("on-sub", path, { method, headers, ...bodyFor(method) });
    return { request, ...(await answerOf(await companyApp.fetch(request))) };
  };

  expect((await send("GET", "/api/stats")).status).toBe(200);
  setOff(true);
  const asked = lastRow();
  for (const path of ["/api/stats", "/api/terminals", "/api/auth/me", "/api/nothing-here"]) {
    const { status, body } = await send("GET", path);
    expect([path, status, body.reason]).toEqual([path, 401, "signin_required"]);
  }
  expect(rowsSince(asked)).toEqual([]);

  const routes = registeredRoutes(companyApp);
  expect(routes.filter(({ path }) => !path.startsWith("/api/") && !path.startsWith("/auth/"))).toEqual([]);
  const wrong: string[] = [];
  const open: string[] = [];
  for (const { key, method, path } of routes) {
    if (!path.startsWith("/api/")) continue;
    if (OPEN_WITH_COMPANY_SIGN_IN.includes(key)) {
      open.push(key);
      continue;
    }
    disabledPersonPace.reset();
    setOff(false);
    offAfterCheck = true;
    const before = lastRow();
    const { request, status, body } = await send(method, path);
    const row = refusedRow("company", key, { ...(key.includes(":") ? { id: "some-id" } : {}), suppressed: 0 });
    if (status !== 403 || request.bodyUsed || !Bun.deepEquals(body, REFUSAL) || !Bun.deepEquals(rowsSince(before), [row])) {
      wrong.push(`${key} -> ${status} ${body?.reason}`);
    }
  }
  expect(wrong).toEqual([]);
  expect(open.sort()).toEqual([...OPEN_WITH_COMPANY_SIGN_IN].sort());
  expect(routes.length).toBeGreaterThanOrEqual(100);

  // Signing out is the last of the open ones: it ends the session.
  for (const key of OPEN_WITH_COMPANY_SIGN_IN) {
    const [method, path] = key.split(" ") as [string, string];
    setOff(false);
    offAfterCheck = path !== "/api/health";
    expect([key, (await send(method, path)).status]).toEqual([key, 200]);
  }
  setOff(false);
  expect((await send("GET", "/api/stats")).status).toBe(401);
}, 30_000);
