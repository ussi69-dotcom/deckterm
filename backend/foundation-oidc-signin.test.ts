import { ApiRequest as Request } from "./test-support/api-request";
import { afterAll, beforeAll, beforeEach, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { existsSync } from "node:fs";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { createSession, hashHandle, revokeSession } from "./services/auth-sessions";
import { createOidcClient } from "./services/oidc-client";
import { migrateFoundationDb } from "./services/foundation-state";
import { revokeSessionsWithoutSignIn } from "./services/oidc-routes";
import {
  createTestClientCredential,
  createTestIssuer,
  type TestIssuer,
  type TestPerson,
} from "./oidc-test-issuer";

// Company sign-in, slice O5b (design 5.1, 5.2, 5.5, 6 and 7; invariants I3,
// I5, I7, I8, I9, I13): the way in. A browser is sent to the issuer by
// /auth/login, comes back to /auth/callback and gets a session, or a plain
// page that says why not. The issuer is the in-process test issuer
// (backend/oidc-test-issuer.ts), reached through the OIDC client's fetch seam:
// no port is opened and nothing reaches the network.
//
// Foundation state is a module-level singleton in server.ts, so this file runs
// as its own chained `bun test` call and its tests run in order (before and
// after bootstrap). It pins every variable it depends on. Every test starts a
// minute later on the app's clock and from its own client address, so the
// per-minute limits of one test never reach the next.

const TENANT = "0a1b2c3d-0000-4000-8000-00000000c0de";
const CLIENT = "6a1b2c3d-0000-4000-8000-000000000001";
const ORIGIN = "https://deckterm.example.test";
const REDIRECT_URI = ORIGIN + "/auth/callback";
const ISSUER = "https://login.microsoftonline.com/" + TENANT + "/v2.0";
const BASE = "http://deckterm.test";
const SESSION_COOKIE = "__Host-deckterm_session";
/** The sign-in in progress, sealed (services/signin-cookie.ts). */
const SIGNIN_COOKIE = "__Host-deckterm_signin";
/** The sign-in-in-progress cookie of earlier releases: a handle to a table row. */
const OLD_LOGIN_COOKIE = "__Host-deckterm_login";
/** What a sealed sign-in cookie looks like from outside. */
const SEALED = /^[A-Za-z0-9_-]{100,3600}$/;
const MINUTE = 60 * 1000;

const OWNER: TestPerson = {
  oid: "1111aaaa-2222-4333-8444-55555555cafe",
  name: "Person A",
  email: "person-a@example.test",
};
const MEMBER: TestPerson = {
  oid: "66666666-7777-4888-8999-aaaaaaaaaaaa",
  name: "Person B",
  email: "person-b@example.test",
};
const STRANGER: TestPerson = {
  oid: "bbbbbbbb-cccc-4ddd-8eee-ffffffffffff",
  name: '<img src=x onerror="alert(1)"> & \'Q\'',
  email: "person-c@example.test",
};
const WAITING: TestPerson = {
  oid: "dddddddd-cccc-4ddd-8eee-ffffffffffff",
  name: "Person D",
  email: "person-d@example.test",
};

const PINNED_PREFIXES = ["DECKTERM_OIDC_", "DECKTERM_SESSION_", "CF_ACCESS_"];
const PINNED_KEYS = [
  "DECKTERM_STATE_DIR",
  "ALLOWED_FILE_ROOTS",
  "DECKTERM_PUBLISH_MODE",
  "DECKTERM_LEGACY_NO_BOOTSTRAP",
  "DECKTERM_BOOTSTRAP_ADMIN_EMAIL",
  "DECKTERM_BOOTSTRAP_TOKEN_TTL_MS",
  "DECKTERM_OS_ISOLATION",
  "DECKTERM_TRUSTED_TEAM",
  "DECKTERM_RUNTIME_ENV",
  "TRUSTED_ORIGINS",
  "TMUX_BACKEND",
  "SHELL",
];
const savedEnv: Record<string, string | undefined> = {};

let stateDir: string;
let allowedRoot: string;
let credentialDir: string;
let privateKeyPem: string;
let fingerprint: string;
/** The company sign-in settings the app was built with. */
let oidcEnv: Record<string, string>;
let issuer: TestIssuer;
let serverModule: any;
let app: {
  fetch: (req: Request, env?: unknown) => Response | Promise<Response>;
};
/** The app's clock is real time plus this offset. */
let offsetMs = 0;
const clockNow = () => new Date(Date.now() + offsetMs);
/** The connection address of the next requests (one per test). */
let peer = "192.0.2.1";
let peerCount = 0;
/** Runs between resolving the person and inserting the session. */
let raceHook: () => void = () => {};

// Everything the server answered and every secret value a test saw, for the
// "no secret material" test at the end.
const answers: Array<{ path: string; body: string; cookies: string[]; location: string | null }> = [];
const secrets = new Set<string>();
/** Every sealed sign-in cookie the server handed out. */
const sealedCookies = new Set<string>();
/** The PKCE verifier of every request DeckTerm sent to the token endpoint,
 * in order: the count is the number of token requests. */
const tokenRequests: string[] = [];

/** The OIDC client's way to the test issuer, recording every token request
 * and the verifier it carried (the server keeps no copy to read back). */
async function issuerFetch(url: string | URL | globalThis.Request, init?: RequestInit) {
  const request = new globalThis.Request(url, init);
  if (request.method === "POST" && request.url === issuer.tokenEndpoint) {
    const verifier = new URLSearchParams(await request.clone().text()).get("code_verifier") ?? "";
    tokenRequests.push(verifier);
    if (verifier) secrets.add(verifier);
  }
  return issuer.fetch(request);
}

/** An app built anew from a configuration: to the sign-in routes, a restart. */
function restartedApp(config: unknown, extra: Record<string, unknown> = {}) {
  return serverModule.createWebApp({
    oidcClock: clockNow,
    oidcClient: createOidcClient(config as any, { fetch: issuerFetch }),
    oidcBeforeSessionInsert: () => raceHook(),
    ...extra,
  });
}
let bootstrapToken = "";
let ownerId = "";
let memberId = "";
let ownerHandle = "";

function openDb(): Database {
  return new Database(join(stateDir, "deckterm.db"));
}

function query<T>(sql: string, ...params: unknown[]): T[] {
  const db = new Database(join(stateDir, "deckterm.db"), { readonly: true });
  try {
    return db.query(sql).all(...(params as any[])) as T[];
  } finally {
    db.close();
  }
}

function count(sql: string, ...params: unknown[]): number {
  return query<{ n: number }>(sql, ...params)[0].n;
}

function run(sql: string, ...params: unknown[]): void {
  const db = openDb();
  try {
    db.query(sql).run(...(params as any[]));
  } finally {
    db.close();
  }
}

async function send(
  path: string,
  init: {
    method?: string;
    cookies?: Record<string, string>;
    headers?: Record<string, string>;
    body?: unknown;
    peer?: string;
  } = {},
) {
  const headers: Record<string, string> = { ...(init.headers ?? {}) };
  const cookiePairs = Object.entries(init.cookies ?? {}).map(([name, value]) => name + "=" + value);
  if (cookiePairs.length > 0) headers.cookie = cookiePairs.join("; ");
  if (init.body !== undefined) headers["content-type"] = "application/json";
  const address = init.peer ?? peer;
  // The app's env is the Bun server in production; only requestIP is read.
  const res = await app.fetch(
    new Request(BASE + path, {
      method: init.method ?? "GET",
      headers,
      body: init.body === undefined ? undefined : JSON.stringify(init.body),
    }),
    { requestIP: () => ({ address, family: "IPv4", port: 40000 }) },
  );
  const body = await res.text();
  const cookies = res.headers.getSetCookie();
  const location = res.headers.get("location");
  answers.push({ path, body, cookies, location });
  let json: any = null;
  try {
    json = JSON.parse(body);
  } catch {}
  return { res, body, json, cookies, location };
}

/** Parses one Set-Cookie value into its name, value and attributes. */
function parseSetCookie(header: string) {
  const [pair, ...rest] = header.split(";").map((part) => part.trim());
  const separator = pair.indexOf("=");
  const attributes = new Map<string, string>();
  for (const part of rest) {
    const eq = part.indexOf("=");
    if (eq < 0) attributes.set(part.toLowerCase(), "");
    else attributes.set(part.slice(0, eq).toLowerCase(), part.slice(eq + 1));
  }
  return { name: pair.slice(0, separator), value: pair.slice(separator + 1), attributes };
}

function cookieValue(cookies: string[], name: string): string | undefined {
  const header = cookies.find((value) => value.startsWith(name + "="));
  return header === undefined ? undefined : parseSetCookie(header).value;
}

function expectCookieAttributes(header: string, name: string) {
  const cookie = parseSetCookie(header);
  expect(cookie.name).toBe(name);
  expect(cookie.attributes.has("secure")).toBe(true);
  expect(cookie.attributes.has("httponly")).toBe(true);
  expect(cookie.attributes.get("samesite")).toBe("Lax");
  expect(cookie.attributes.get("path")).toBe("/");
  expect(cookie.attributes.has("domain")).toBe(false);
  return cookie;
}

/** Starts a sign-in: /auth/login, then the issuer's authorization step. */
async function startSignIn(
  person: TestPerson,
  returnTo?: string,
  via: { peer?: string; headers?: Record<string, string> } = {},
) {
  issuer.signInAs(person);
  const login = await send(
    "/auth/login" + (returnTo === undefined ? "" : "?return_to=" + encodeURIComponent(returnTo)),
    via,
  );
  expect(login.res.status).toBe(302);
  const signinCookie = cookieValue(login.cookies, SIGNIN_COOKIE)!;
  expect(signinCookie).toMatch(SEALED);
  sealedCookies.add(signinCookie);
  const authorization = new URL(login.location!);
  secrets.add(authorization.searchParams.get("state")!);
  secrets.add(authorization.searchParams.get("nonce")!);
  // The verifier is recorded when the callback sends it (issuerFetch).
  const answer = await issuer.fetch(login.location!, { redirect: "manual" });
  const back = new URL(answer.headers.get("location")!);
  const code = back.searchParams.get("code");
  if (code) secrets.add(code);
  return { login, signinCookie, callbackPath: "/auth/callback" + back.search, code, state: back.searchParams.get("state") };
}

/** A whole sign-in: start, then the callback with this browser's cookie. */
async function signIn(person: TestPerson, returnTo?: string) {
  const started = await startSignIn(person, returnTo);
  const callback = await send(started.callbackPath, {
    cookies: { [SIGNIN_COOKIE]: started.signinCookie },
  });
  const sessionHandle = cookieValue(callback.cookies, SESSION_COOKIE);
  if (sessionHandle) secrets.add(sessionHandle);
  return { ...started, callback, sessionHandle };
}

/** Sign-ins started from addresses of their own (firstPeer, firstPeer + 1,
 * ...), each answered by the issuer; the callback path carries a code the
 * issuer never gave, so its callback reaches the token request and fails
 * there (token_request_failed). */
async function startedWithMadeUpCode(n: number, firstPeer: number) {
  const started: Array<{ path: string; cookie: string }> = [];
  for (let i = 0; i < n; i += 1) {
    const flow = await startSignIn(OWNER, undefined, { peer: "203.0.113." + (firstPeer + i) });
    const params = new URLSearchParams(flow.callbackPath.slice("/auth/callback?".length));
    params.set("code", "made-up-" + i);
    started.push({ path: "/auth/callback?" + params.toString(), cookie: flow.signinCookie });
  }
  return started;
}

function denyRows(reason: string): number {
  return count(
    "SELECT count(*) AS n FROM audit_events WHERE action = 'auth.signin' AND decision = 'deny' AND reason = ?",
    reason,
  );
}

beforeAll(async () => {
  for (const key of Object.keys(process.env)) {
    if (PINNED_PREFIXES.some((prefix) => key.startsWith(prefix))) PINNED_KEYS.push(key);
  }
  for (const key of PINNED_KEYS) {
    savedEnv[key] = process.env[key];
    delete process.env[key];
  }
  const tmp = process.env.TMPDIR || "/tmp";
  stateDir = await mkdtemp(join(tmp, "dk-o5b-state-"));
  allowedRoot = await mkdtemp(join(tmp, "dk-o5b-root-"));
  credentialDir = await mkdtemp(join(tmp, "dk-o5b-cred-"));

  // A key and certificate made in memory for this run (no file is committed).
  const credential = await createTestClientCredential();
  privateKeyPem = credential.privateKeyPem;
  const keyFile = join(credentialDir, "client-key.pem");
  const certFile = join(credentialDir, "client-cert.pem");
  await writeFile(keyFile, credential.privateKeyPem, { mode: 0o600 });
  await writeFile(certFile, credential.certificatePem, { mode: 0o644 });
  oidcEnv = {
    DECKTERM_OIDC_REQUIRED: "1",
    DECKTERM_OIDC_PROFILE: "entra",
    DECKTERM_OIDC_ISSUER: ISSUER,
    DECKTERM_OIDC_TENANT_ID: TENANT,
    DECKTERM_OIDC_CLIENT_ID: CLIENT,
    DECKTERM_OIDC_CLIENT_KEY_FILE: keyFile,
    DECKTERM_OIDC_CLIENT_CERT_FILE: certFile,
    DECKTERM_OIDC_REDIRECT_URI: REDIRECT_URI,
    DECKTERM_PUBLISH_MODE: "nginx",
    TRUSTED_ORIGINS: ORIGIN,
  };

  process.env.DECKTERM_STATE_DIR = stateDir;
  process.env.ALLOWED_FILE_ROOTS = allowedRoot;
  process.env.DECKTERM_RUNTIME_ENV = "development";
  process.env.TMUX_BACKEND = "0";
  process.env.SHELL = "/bin/bash";
  // The state code (identity lookup, bootstrap) reads these two.
  process.env.DECKTERM_OIDC_REQUIRED = "1";
  process.env.DECKTERM_OIDC_ISSUER = ISSUER;

  issuer = await createTestIssuer({
    clientId: CLIENT,
    tenantId: TENANT,
    redirectUris: [REDIRECT_URI],
    clientCertificate: { der: credential.certificateDer, publicKey: credential.publicKey },
  });
  serverModule = await import("./server");
  const config = await serverModule.loadOidcSignInConfig(oidcEnv);
  if (!config) throw new Error("the OIDC test configuration did not validate");
  fingerprint = config.fingerprint;
  app = restartedApp(config);
  // Opens the foundation state (and writes the setup token).
  await send("/api/foundation/status", { cookies: { [SESSION_COOKIE]: "A".repeat(43) } });
  bootstrapToken = (await readFile(join(stateDir, "bootstrap-token"), "utf8")).trim();
});

beforeEach(() => {
  offsetMs += MINUTE + 1000;
  peerCount += 1;
  peer = "192.0.2." + peerCount;
  raceHook = () => {};
});

afterAll(async () => {
  for (const [key, value] of Object.entries(savedEnv)) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
  await Promise.all(
    [stateDir, allowedRoot, credentialDir].map((dir) => rm(dir, { recursive: true, force: true })),
  );
});

// ── before bootstrap ──────────────────────────────────────────────────────

test("login redirects to the issuer with client_id, code, query mode, openid profile, S256, state, nonce and the configured redirect address", async () => {
  issuer.signInAs(WAITING);
  const login = await send("/auth/login?return_to=" + encodeURIComponent("/index.html?view=git"), {
    // Neither the Host nor a forwarded host makes the redirect address.
    headers: { host: "evil.example", "x-forwarded-host": "evil.example", "x-forwarded-proto": "http" },
  });
  expect(login.res.status).toBe(302);
  const url = new URL(login.location!);
  expect(url.origin + url.pathname).toBe(issuer.authorizationEndpoint);
  const p = url.searchParams;
  expect(p.get("client_id")).toBe(CLIENT);
  expect(p.get("response_type")).toBe("code");
  expect(p.get("response_mode")).toBe("query");
  expect(p.get("scope")).toBe("openid profile");
  expect(p.get("code_challenge_method")).toBe("S256");
  expect(p.get("code_challenge")).toMatch(/^[A-Za-z0-9_-]{43}$/);
  expect(p.get("state")).toMatch(/^[A-Za-z0-9_-]{43,}$/);
  expect(p.get("nonce")).toMatch(/^[A-Za-z0-9_-]{43,}$/);
  expect(p.get("redirect_uri")).toBe(REDIRECT_URI);
  secrets.add(p.get("state")!);
  secrets.add(p.get("nonce")!);

  // The sign-in in progress is a sealed cookie in this browser: nothing of
  // it can be read there, and nothing is stored on the server.
  const header = login.cookies.find((value) => value.startsWith(SIGNIN_COOKIE + "="))!;
  const cookie = expectCookieAttributes(header, SIGNIN_COOKIE);
  expect(cookie.attributes.get("max-age")).toBe("600");
  expect(cookie.value).toMatch(SEALED);
  sealedCookies.add(cookie.value);
  for (const clear of [p.get("state")!, p.get("nonce")!, "view=git", "index.html"]) {
    expect(cookie.value.includes(clear)).toBe(false);
    expect(Buffer.from(cookie.value, "base64url").toString("latin1").includes(clear)).toBe(false);
  }
  expect(count("SELECT count(*) AS n FROM oidc_login_transactions")).toBe(0);
});

test("the sign-in cookie: __Host- name, Secure, HttpOnly, SameSite=Lax, Path=/, no Domain, Max-Age=600", async () => {
  const started = await startSignIn(WAITING);
  const headers = started.login.cookies.filter((value) => value.startsWith(SIGNIN_COOKIE + "="));
  expect(headers).toHaveLength(1);
  const cookie = expectCookieAttributes(headers[0], SIGNIN_COOKIE);
  expect(cookie.attributes.get("max-age")).toBe("600");
  expect([...cookie.attributes.keys()].sort()).toEqual(["httponly", "max-age", "path", "samesite", "secure"]);
  // The cookie of earlier releases is not set.
  expect(started.login.cookies.some((value) => value.startsWith(OLD_LOGIN_COOKIE + "="))).toBe(false);
});

test("a sign-in start stores nothing", async () => {
  // A first request reports what earlier tests held back (one
  // auth.signin.suppressed row at most) before the count starts; it is
  // refused (no sign-in cookie) and writes its deny row now.
  await send("/auth/callback", { peer: "198.51.100.254" });
  const watch = new Database(join(stateDir, "deckterm.db"), { readonly: true });
  try {
    const version = () => (watch.query("PRAGMA data_version").get() as { data_version: number }).data_version;
    const rowsBefore = count("SELECT count(*) AS n FROM oidc_login_transactions");
    const before = version();
    for (let i = 0; i < 20; i += 1) expect((await send("/auth/login")).res.status).toBe(302);
    // No other connection committed anything: not a row, not an audit row.
    expect(version()).toBe(before);
    expect(count("SELECT count(*) AS n FROM oidc_login_transactions")).toBe(rowsBefore);
  } finally {
    watch.close();
  }
});

test("a first sign-in before bootstrap gets a waiting session and lands on the bootstrap form", async () => {
  const flow = await signIn(WAITING, "/index.html");
  expect(flow.callback.res.status).toBe(302);
  // Not the page it asked for: every page but the sign-in page is 403 for a
  // waiting session, so it goes to the bootstrap form.
  expect(flow.callback.location).toBe("/signin.html");
  const header = flow.callback.cookies.find((value) => value.startsWith(SESSION_COOKIE + "="))!;
  expectCookieAttributes(header, SESSION_COOKIE);
  // The sign-in in progress is over: its cookie is cleared.
  expect(parseSetCookie(flow.callback.cookies.find((v) => v.startsWith(SIGNIN_COOKIE + "="))!).attributes.get("max-age")).toBe("0");
  expect(cookieValue(flow.callback.cookies, SIGNIN_COOKIE)).toBe("");
  expect(
    query("SELECT user_id, subject, email FROM auth_sessions WHERE revoked_at IS NULL"),
  ).toEqual([{ user_id: null, subject: "oid:" + WAITING.oid, email: WAITING.email }]);
  const status = await send("/api/foundation/status", { cookies: { [SESSION_COOKIE]: flow.sessionHandle! } });
  expect(status.res.status).toBe(200);
  expect(status.json.auth).toMatchObject({ user: null, actor: { email: WAITING.email } });
  expect(
    query("SELECT decision, reason FROM audit_events WHERE action = 'auth.signin' AND decision = 'allow'"),
  ).toEqual([{ decision: "allow", reason: "bootstrap_pending" }]);
});

test("a waiting session reaches only sign-out, the status and bootstrap: /api/auth/me is 403 bootstrap_required (review R3, F3)", async () => {
  const db = openDb();
  let waiting = "";
  try {
    const created = createSession(db, {
      userId: null,
      identity: { provider: "oidc", issuer: ISSUER, subject: "oid:" + WAITING.oid },
      fingerprint,
      now: clockNow(),
    });
    if (!created.ok) throw new Error("session refused: " + created.reason);
    waiting = created.handle;
    secrets.add(waiting);
  } finally {
    db.close();
  }
  const me = await send("/api/auth/me", { cookies: { [SESSION_COOKIE]: waiting } });
  expect(me.res.status).toBe(403);
  expect(me.json).toMatchObject({ reason: "bootstrap_required" });
  expect((await send("/api/auth/unknown", { cookies: { [SESSION_COOKIE]: waiting } })).res.status).toBe(403);
  expect((await send("/api/foundation/status", { cookies: { [SESSION_COOKIE]: waiting } })).res.status).toBe(200);
  const out = await send("/api/auth/logout", { method: "POST", cookies: { [SESSION_COOKIE]: waiting } });
  expect(out.res.status).toBe(200);
});

test("the sign-in page, its script and the stylesheet open without a session and for a waiting session; the app's pages do not", async () => {
  const db = openDb();
  let waiting = "";
  try {
    const created = createSession(db, {
      userId: null,
      identity: { provider: "oidc", issuer: ISSUER, subject: "oid:" + WAITING.oid },
      fingerprint,
      now: clockNow(),
    });
    if (!created.ok) throw new Error("session refused: " + created.reason);
    waiting = created.handle;
    secrets.add(waiting);
  } finally {
    db.close();
  }
  for (const cookies of [undefined, { [SESSION_COOKIE]: waiting }]) {
    const page = await send("/signin.html?reason=user_disabled", { cookies });
    expect(page.res.status).toBe(200);
    expect(page.body).toContain('<script src="/signin.js" defer></script>');
    // The reason code is never written into the page by the server.
    expect(page.body.includes("user_disabled")).toBe(false);
    expect((await send("/signin.js", { cookies })).res.status).toBe(200);
    expect((await send("/styles.css", { cookies })).res.status).toBe(200);
  }
  expect((await send("/index.html")).res.status).toBe(302);
  expect((await send("/app.js")).res.status).toBe(302);
  expect((await send("/index.html", { cookies: { [SESSION_COOKIE]: waiting } })).res.status).toBe(403);
});

test("a waiting session's /api/foundation/status says that bootstrap is needed and how, with no folder path and no token path", async () => {
  const db = openDb();
  let handle = "";
  try {
    const created = createSession(db, {
      userId: null,
      identity: { provider: "oidc", issuer: ISSUER, subject: "oid:" + WAITING.oid },
      email: WAITING.email,
      fingerprint,
      now: clockNow(),
    });
    if (!created.ok) throw new Error("session refused: " + created.reason);
    handle = created.handle;
    secrets.add(handle);
  } finally {
    db.close();
  }
  const status = await send("/api/foundation/status", { cookies: { [SESSION_COOKIE]: handle } });
  expect(status.res.status).toBe(200);
  expect(status.json.bootstrap).toMatchObject({ bootstrapped: false, mode: "token", tokenPath: null });
  expect(status.json.auth.user).toBeNull();
  expect(status.json.roots.length).toBeGreaterThan(0);
  for (const root of status.json.roots) {
    expect(root.path).toBeNull();
    expect(root.name).toBeNull();
  }
  for (const folder of [stateDir, allowedRoot, "bootstrap-token"]) {
    expect(status.body.includes(folder)).toBe(false);
  }
});

test("a WebSocket upgrade in OIDC mode gets an actor only from the sign-in session of an admitted person; no other actor source is considered", async () => {
  const authenticate = serverModule.authenticateWebSocketRequest as (req: Request) => Promise<any>;
  const db = openDb();
  let handle = "";
  try {
    const created = createSession(db, {
      userId: null,
      identity: { provider: "oidc", issuer: ISSUER, subject: "oid:" + WAITING.oid },
      fingerprint,
      now: clockNow(),
    });
    if (!created.ok) throw new Error("session refused: " + created.reason);
    handle = created.handle;
    secrets.add(handle);
  } finally {
    db.close();
  }
  const upgrade = (headers: Record<string, string>) =>
    new globalThis.Request(BASE + "/ws/terminals/some-terminal", {
      headers: { origin: ORIGIN, upgrade: "websocket", ...headers },
    }) as Request;
  // The development runtime is set: on its own it would make the legacy
  // development actor. The tunnel mode makes the e-mail header an actor.
  process.env.DECKTERM_PUBLISH_MODE = "cloudflare-tunnel";
  try {
    // Since slice O6 the session decides. None of these is the session of an
    // admitted person, so each is refused; no header of another mode helps.
    const refused = (status: number, message: string) => ({
      ok: false,
      status,
      message,
      ownerId: "",
      ownerEmail: "",
    });
    const variants: Array<[Record<string, string>, ReturnType<typeof refused>]> = [
      [{}, refused(401, "signin_required")],
      // A session before the first owner exists has no person: no socket.
      [{ cookie: SESSION_COOKIE + "=" + handle }, refused(403, "bootstrap_required")],
      [{ authorization: "Bearer eyJhbGciOiJSUzI1NiJ9.e30.c2ln" }, refused(401, "signin_required")],
      // A Bearer token beside a cookie is refused too.
      [
        { cookie: SESSION_COOKIE + "=" + handle, authorization: "Bearer eyJhbGciOiJSUzI1NiJ9.e30.c2ln" },
        refused(401, "signin_required"),
      ],
      [{ "cf-access-jwt-assertion": "eyJhbGciOiJSUzI1NiJ9.e30.c2ln" }, refused(401, "signin_required")],
      [{ "cf-access-authenticated-user-email": "someone@example.test" }, refused(401, "signin_required")],
    ];
    for (const [headers, expected] of variants) {
      expect(await authenticate(upgrade(headers))).toEqual(expected);
    }
  } finally {
    delete process.env.DECKTERM_PUBLISH_MODE;
  }
});

test("bootstrap from the sign-in page: the signed-in waiting person who pastes the token becomes the owner", async () => {
  const flow = await signIn(OWNER);
  expect(flow.callback.location).toBe("/signin.html");
  const answer = await send("/api/bootstrap", {
    method: "POST",
    cookies: { [SESSION_COOKIE]: flow.sessionHandle! },
    body: { token: bootstrapToken },
  });
  expect(answer.res.status).toBe(200);
  ownerId = answer.json.user.id;
  expect(ownerId).toMatch(/^user_[0-9a-f]{12}$/);
  ownerHandle = cookieValue(answer.cookies, SESSION_COOKIE)!;
  expect(ownerHandle).toMatch(/^[A-Za-z0-9_-]{43}$/);
  secrets.add(ownerHandle);
  expect((await send("/api/auth/me", { cookies: { [SESSION_COOKIE]: ownerHandle } })).json).toMatchObject({
    role: "owner",
  });
});

// ── after bootstrap ───────────────────────────────────────────────────────

test("a signed-in owner returns to the page they asked for", async () => {
  const flow = await signIn(OWNER, "/index.html?view=git");
  expect(flow.callback.res.status).toBe(302);
  expect(flow.callback.location).toBe("/index.html?view=git");
  const me = await send("/api/auth/me", { cookies: { [SESSION_COOKIE]: flow.sessionHandle! } });
  expect(me.json).toMatchObject({ role: "owner", email: OWNER.email });
  const allow = query<{ actor_user_id: string; reason: string }>(
    "SELECT actor_user_id, reason FROM audit_events WHERE action = 'auth.signin' AND decision = 'allow' ORDER BY created_at DESC LIMIT 1",
  );
  expect(allow).toEqual([{ actor_user_id: ownerId, reason: "signed_in" }]);
});

test("absolute, protocol-relative and backslash return_to fall back to /", async () => {
  for (const returnTo of [
    "https://evil.example/x",
    "//evil.example/x",
    "/\\evil.example/x",
    "\\\\evil.example\\x",
    "javascript:alert(1)",
  ]) {
    const flow = await signIn(OWNER, returnTo);
    expect(flow.callback.res.status).toBe(302);
    expect(flow.callback.location).toBe("/");
  }
  // The kept value cannot be changed on the way: the cookie is sealed, and a
  // changed byte is refused (see "a changed byte in the cookie ..."). The
  // callback still checks it again before it is used.
  const started = await startSignIn(OWNER, "/index.html");
  const callback = await send(started.callbackPath, { cookies: { [SIGNIN_COOKIE]: started.signinCookie } });
  expect(callback.location).toBe("/index.html");
});

test("a return_to that cannot be sealed is dropped: the sign-in goes on and lands on /", async () => {
  // The longest return_to the routes keep (2,048 characters), nearly all
  // double quotes: an allowed same-site path, but JSON writes each quote as
  // two characters, so the sealed value would be longer than the cookie limit.
  const returnTo = "/" + '"'.repeat(2_047);
  expect(returnTo).toHaveLength(2_048);
  const before = denyRows("internal_error");
  issuer.signInAs(OWNER);
  const login = await send("/auth/login?return_to=" + encodeURIComponent(returnTo));
  expect(login.res.status).toBe(302);
  expect(login.location).not.toBe("/signin.html?reason=internal_error");
  const authorization = new URL(login.location!);
  expect(authorization.origin + authorization.pathname).toBe(issuer.authorizationEndpoint);
  secrets.add(authorization.searchParams.get("state")!);
  secrets.add(authorization.searchParams.get("nonce")!);
  const signinCookie = cookieValue(login.cookies, SIGNIN_COOKIE)!;
  expect(signinCookie).toMatch(SEALED);
  sealedCookies.add(signinCookie);
  expect(denyRows("internal_error")).toBe(before);
  const answer = await issuer.fetch(login.location!, { redirect: "manual" });
  const back = new URL(answer.headers.get("location")!);
  if (back.searchParams.get("code")) secrets.add(back.searchParams.get("code")!);
  const callback = await send("/auth/callback" + back.search, { cookies: { [SIGNIN_COOKIE]: signinCookie } });
  expect(callback.res.status).toBe(302);
  expect(callback.location).toBe("/");
  const handle = cookieValue(callback.cookies, SESSION_COOKIE);
  expect(handle).toMatch(/^[A-Za-z0-9_-]{43}$/);
  secrets.add(handle!);
});

test("callback logs no code or state on success or failure", async () => {
  const logged: string[] = [];
  const methods = ["log", "info", "warn", "error", "debug", "trace"] as const;
  const original = methods.map((name) => console[name]);
  for (const name of methods) {
    (console as any)[name] = (...args: unknown[]) => {
      logged.push(args.map((arg) => (typeof arg === "string" ? arg : Bun.inspect(arg))).join(" "));
    };
  }
  const values: string[] = [];
  try {
    const good = await signIn(OWNER);
    expect(good.callback.location).toBe("/");
    values.push(good.code!, good.state!);
    // A replay, a mismatched state and an error answer from the issuer.
    const replay = await send(good.callbackPath, { cookies: { [SIGNIN_COOKIE]: good.signinCookie } });
    expect(replay.location).toBe("/signin.html?reason=state_invalid");
    const other = await startSignIn(OWNER);
    values.push(other.code!, other.state!);
    const wrong = await send(other.callbackPath.replace(/state=[^&]+/, "state=" + "x".repeat(43)), {
      cookies: { [SIGNIN_COOKIE]: other.signinCookie },
    });
    expect(wrong.location).toBe("/signin.html?reason=state_invalid");
    const denied = await startSignIn(OWNER);
    const errorAnswer = await send(
      "/auth/callback?error=access_denied&error_description=secret-description&state=" + denied.state,
      { cookies: { [SIGNIN_COOKIE]: denied.signinCookie } },
    );
    expect(errorAnswer.location).toBe("/signin.html?reason=authorization_denied");
    values.push(denied.state!, "secret-description");
  } finally {
    methods.forEach((name, index) => ((console as any)[name] = original[index]));
  }
  const text = logged.join("\n");
  for (const value of values) expect(text.includes(value)).toBe(false);
  expect(text.includes("/auth/callback?")).toBe(false);
});

test("replayed callback fails and writes a deny row", async () => {
  const flow = await signIn(OWNER);
  expect(flow.callback.location).toBe("/");
  const sessions = count("SELECT count(*) AS n FROM auth_sessions");
  const before = denyRows("state_invalid");
  const tokenRequestsBefore = tokenRequests.length;
  // Same callback, same browser cookie: the sign-in was used up. The replay
  // list refuses it before any request to the identity provider, and the
  // cookie is cleared again.
  const replay = await send(flow.callbackPath, { cookies: { [SIGNIN_COOKIE]: flow.signinCookie } });
  expect(replay.res.status).toBe(302);
  expect(replay.location).toBe("/signin.html?reason=state_invalid");
  expect(cookieValue(replay.cookies, SESSION_COOKIE)).toBeUndefined();
  expect(cookieValue(replay.cookies, SIGNIN_COOKIE)).toBe("");
  expect(tokenRequests.length).toBe(tokenRequestsBefore);
  // And without the cookie, which the first callback cleared.
  const bare = await send(flow.callbackPath);
  expect(bare.location).toBe("/signin.html?reason=state_invalid");
  expect(count("SELECT count(*) AS n FROM auth_sessions")).toBe(sessions);
  expect(denyRows("state_invalid")).toBe(before + 2);
});

test("callback with another browser's transaction fails", async () => {
  const browserA = await startSignIn(OWNER);
  const browserB = await startSignIn(OWNER);
  const sessions = count("SELECT count(*) AS n FROM auth_sessions");
  // B's answer from the issuer, presented with A's cookie.
  const crossed = await send(browserB.callbackPath, { cookies: { [SIGNIN_COOKIE]: browserA.signinCookie } });
  expect(crossed.location).toBe("/signin.html?reason=state_invalid");
  expect(cookieValue(crossed.cookies, SESSION_COOKIE)).toBeUndefined();
  expect(count("SELECT count(*) AS n FROM auth_sessions")).toBe(sessions);
  // Neither sign-in is used up by that attempt (review R3, F6): A's own
  // answer and B's own answer still work in their own browsers.
  const again = await send(browserA.callbackPath, { cookies: { [SIGNIN_COOKIE]: browserA.signinCookie } });
  expect(again.location).toBe("/");
  secrets.add(cookieValue(again.cookies, SESSION_COOKIE)!);
  const own = await send(browserB.callbackPath, { cookies: { [SIGNIN_COOKIE]: browserB.signinCookie } });
  expect(own.location).toBe("/");
  expect(cookieValue(own.cookies, SESSION_COOKIE)).toMatch(/^[A-Za-z0-9_-]{43}$/);
  secrets.add(cookieValue(own.cookies, SESSION_COOKIE)!);
});

test("two sign-ins in one browser: the older tab's callback is refused with state_invalid and the newer one still succeeds afterwards (review R3, F6)", async () => {
  // Both tabs share the browser's one cookie, which now names the newer tab.
  const older = await startSignIn(OWNER);
  const newer = await startSignIn(OWNER);
  const olderAnswer = await send(older.callbackPath, { cookies: { [SIGNIN_COOKIE]: newer.signinCookie } });
  expect(olderAnswer.location).toBe("/signin.html?reason=state_invalid");
  expect(cookieValue(olderAnswer.cookies, SESSION_COOKIE)).toBeUndefined();
  // The newer tab's sign-in and its cookie are left alone.
  expect(cookieValue(olderAnswer.cookies, SIGNIN_COOKIE)).toBeUndefined();
  const newerAnswer = await send(newer.callbackPath, { cookies: { [SIGNIN_COOKIE]: newer.signinCookie } });
  expect(newerAnswer.location).toBe("/");
  expect(cookieValue(newerAnswer.cookies, SESSION_COOKIE)).toMatch(/^[A-Za-z0-9_-]{43}$/);
  secrets.add(cookieValue(newerAnswer.cookies, SESSION_COOKIE)!);
  expect(cookieValue(newerAnswer.cookies, SIGNIN_COOKIE)).toBe("");
});

test("a callback with a wrong or missing state does not end the sign-in in progress; a replay of the right state still finds nothing (review R3, F6)", async () => {
  const started = await startSignIn(OWNER);
  const tokenRequestsBefore = tokenRequests.length;
  // What a cross-site page could send this browser to.
  for (const path of [
    "/auth/callback?state=" + "x".repeat(43) + "&code=forged",
    "/auth/callback?code=forged",
    "/auth/callback",
  ]) {
    const answer = await send(path, { cookies: { [SIGNIN_COOKIE]: started.signinCookie } });
    expect(answer.location).toBe("/signin.html?reason=state_invalid");
    // The sign-in in progress and its cookie are left as they are.
    expect(answer.cookies).toEqual([]);
  }
  expect(tokenRequests.length).toBe(tokenRequestsBefore);
  const good = await send(started.callbackPath, { cookies: { [SIGNIN_COOKIE]: started.signinCookie } });
  expect(good.location).toBe("/");
  secrets.add(cookieValue(good.cookies, SESSION_COOKIE)!);
  expect(cookieValue(good.cookies, SIGNIN_COOKIE)).toBe("");
  const replay = await send(started.callbackPath, { cookies: { [SIGNIN_COOKIE]: started.signinCookie } });
  expect(replay.location).toBe("/signin.html?reason=state_invalid");
  expect(cookieValue(replay.cookies, SESSION_COOKIE)).toBeUndefined();
});

// A sign-in of another configuration (config_changed) cannot reach this
// app's callback: a new configuration needs a restart, which makes a new key
// (see "a sign-in started before a restart ..."). The callback's own check of
// the configuration is tested in services/signin-cookie.test.ts.
test("callback with a sign-in older than ten minutes fails", async () => {
  const late = await startSignIn(OWNER);
  offsetMs += 10 * MINUTE + 1000;
  const before = denyRows("transaction_expired");
  const tokenRequestsBefore = tokenRequests.length;
  const expired = await send(late.callbackPath, { cookies: { [SIGNIN_COOKIE]: late.signinCookie } });
  expect(expired.location).toBe("/signin.html?reason=transaction_expired");
  expect(cookieValue(expired.cookies, SESSION_COOKIE)).toBeUndefined();
  expect(cookieValue(expired.cookies, SIGNIN_COOKIE)).toBe("");
  expect(denyRows("transaction_expired")).toBe(before + 1);
  expect(tokenRequests.length).toBe(tokenRequestsBefore);
});

test("a sign-in started before a restart ends with server_restarted", async () => {
  const started = await startSignIn(OWNER);
  const config = await serverModule.loadOidcSignInConfig(oidcEnv);
  const ownApp = app;
  app = restartedApp(config);
  try {
    const sessions = count("SELECT count(*) AS n FROM auth_sessions");
    const before = denyRows("server_restarted");
    const tokenRequestsBefore = tokenRequests.length;
    const answer = await send(started.callbackPath, { cookies: { [SIGNIN_COOKIE]: started.signinCookie } });
    expect(answer.location).toBe("/signin.html?reason=server_restarted");
    expect(cookieValue(answer.cookies, SESSION_COOKIE)).toBeUndefined();
    expect(cookieValue(answer.cookies, SIGNIN_COOKIE)).toBe("");
    expect(count("SELECT count(*) AS n FROM auth_sessions")).toBe(sessions);
    expect(denyRows("server_restarted")).toBe(before + 1);
    expect(tokenRequests.length).toBe(tokenRequestsBefore);
  } finally {
    app = ownApp;
  }
});

test("an old-format sign-in cookie after the upgrade ends with server_restarted and is cleared", async () => {
  const sessions = count("SELECT count(*) AS n FROM auth_sessions");
  const before = denyRows("server_restarted");
  const old = "L".repeat(43);
  const answer = await send("/auth/callback?code=abc&state=" + "s".repeat(43), {
    cookies: { [OLD_LOGIN_COOKIE]: old },
  });
  expect(answer.location).toBe("/signin.html?reason=server_restarted");
  expect(cookieValue(answer.cookies, OLD_LOGIN_COOKIE)).toBe("");
  expect(parseSetCookie(answer.cookies.find((v) => v.startsWith(OLD_LOGIN_COOKIE + "="))!).attributes.get("max-age")).toBe("0");
  expect(cookieValue(answer.cookies, SESSION_COOKIE)).toBeUndefined();
  expect(count("SELECT count(*) AS n FROM auth_sessions")).toBe(sessions);
  expect(denyRows("server_restarted")).toBe(before + 1);
  // Signing in again from that browser clears the old cookie too and works.
  issuer.signInAs(OWNER);
  const login = await send("/auth/login", { cookies: { [OLD_LOGIN_COOKIE]: old } });
  expect(login.res.status).toBe(302);
  expect(cookieValue(login.cookies, OLD_LOGIN_COOKIE)).toBe("");
  expect(cookieValue(login.cookies, SIGNIN_COOKIE)).toMatch(SEALED);
  sealedCookies.add(cookieValue(login.cookies, SIGNIN_COOKIE)!);
});

test("a changed byte in the cookie is refused with state_invalid before any call to the token endpoint", async () => {
  const started = await startSignIn(OWNER);
  const bytes = Buffer.from(started.signinCookie, "base64url");
  const sessions = count("SELECT count(*) AS n FROM auth_sessions");
  const tokenRequestsBefore = tokenRequests.length;
  // One byte in the ciphertext, one in the IV, one in the tag, the version.
  for (const position of [bytes.length >> 1, 12, bytes.length - 1, 0]) {
    const changed = Buffer.from(bytes);
    changed[position] ^= 0x01;
    const answer = await send(started.callbackPath, {
      cookies: { [SIGNIN_COOKIE]: changed.toString("base64url") },
    });
    expect(answer.location).toBe("/signin.html?reason=state_invalid");
    expect(cookieValue(answer.cookies, SIGNIN_COOKIE)).toBe("");
    expect(cookieValue(answer.cookies, SESSION_COOKIE)).toBeUndefined();
  }
  expect(tokenRequests.length).toBe(tokenRequestsBefore);
  expect(count("SELECT count(*) AS n FROM auth_sessions")).toBe(sessions);
  // The browser's own cookie, unchanged, still works.
  const own = await send(started.callbackPath, { cookies: { [SIGNIN_COOKIE]: started.signinCookie } });
  expect(own.location).toBe("/");
  secrets.add(cookieValue(own.cookies, SESSION_COOKIE)!);
});

test("a sign-in cookie that is there but cannot be used (empty, or two of them) is cleared, with the same reason as before", async () => {
  const started = await startSignIn(OWNER);
  const other = await startSignIn(OWNER);
  const sessions = count("SELECT count(*) AS n FROM auth_sessions");
  const tokenRequestsBefore = tokenRequests.length;
  for (const [cookie, reason] of [
    [SIGNIN_COOKIE + "=", "state_invalid"],
    [SIGNIN_COOKIE + "=" + started.signinCookie + "; " + SIGNIN_COOKIE + "=" + other.signinCookie, "state_invalid"],
    [SIGNIN_COOKIE + "=" + started.signinCookie + "; " + SIGNIN_COOKIE + "=" + started.signinCookie, "state_invalid"],
    // With the cookie of a sign-in started before an upgrade, the reason
    // stays server_restarted, and both cookies are cleared.
    [SIGNIN_COOKIE + "=; " + OLD_LOGIN_COOKIE + "=" + "L".repeat(43), "server_restarted"],
  ]) {
    const answer = await send(started.callbackPath, { headers: { cookie } });
    expect(answer.location).toBe("/signin.html?reason=" + reason);
    expect(cookieValue(answer.cookies, SIGNIN_COOKIE)).toBe("");
    const cleared = answer.cookies.find((value) => value.startsWith(SIGNIN_COOKIE + "="))!;
    expect(expectCookieAttributes(cleared, SIGNIN_COOKIE).attributes.get("max-age")).toBe("0");
    expect(cookieValue(answer.cookies, SESSION_COOKIE)).toBeUndefined();
  }
  // No sign-in cookie at all: nothing to clear, the reason is unchanged.
  const none = await send(started.callbackPath);
  expect(none.location).toBe("/signin.html?reason=state_invalid");
  expect(none.cookies).toEqual([]);
  const old = await send(started.callbackPath, { cookies: { [OLD_LOGIN_COOKIE]: "L".repeat(43) } });
  expect(old.location).toBe("/signin.html?reason=server_restarted");
  expect(cookieValue(old.cookies, SIGNIN_COOKIE)).toBeUndefined();
  expect(cookieValue(old.cookies, OLD_LOGIN_COOKIE)).toBe("");
  expect(tokenRequests.length).toBe(tokenRequestsBefore);
  expect(count("SELECT count(*) AS n FROM auth_sessions")).toBe(sessions);
  // None of this took the sign-in: the browser's own single cookie still works.
  const own = await send(started.callbackPath, { cookies: { [SIGNIN_COOKIE]: started.signinCookie } });
  expect(own.location).toBe("/");
  secrets.add(cookieValue(own.cookies, SESSION_COOKIE)!);
});

test("two callbacks with the same cookie at the same time make at most one session and one token request", async () => {
  const started = await startSignIn(OWNER);
  const sessions = count("SELECT count(*) AS n FROM auth_sessions");
  const tokenRequestsBefore = tokenRequests.length;
  const both = await Promise.all([
    send(started.callbackPath, { cookies: { [SIGNIN_COOKIE]: started.signinCookie } }),
    send(started.callbackPath, { cookies: { [SIGNIN_COOKIE]: started.signinCookie } }),
  ]);
  expect(both.map((answer) => answer.location).sort()).toEqual(["/", "/signin.html?reason=state_invalid"]);
  for (const answer of both) {
    const handle = cookieValue(answer.cookies, SESSION_COOKIE);
    if (handle) secrets.add(handle);
  }
  expect(count("SELECT count(*) AS n FROM auth_sessions")).toBe(sessions + 1);
  expect(tokenRequests.length).toBe(tokenRequestsBefore + 1);
});

test("a replay the replay list has forgotten is refused by the provider", async () => {
  const config = await serverModule.loadOidcSignInConfig(oidcEnv);
  const ownApp = app;
  // A replay list that remembers one sign-in only, so the next one pushes
  // the first out (the real list holds 200,000; services/signin-cookie.test.ts).
  app = restartedApp(config, { oidcSigninReplayMax: 1 });
  try {
    const first = await signIn(OWNER);
    expect(first.callback.location).toBe("/");
    const second = await signIn(OWNER);
    expect(second.callback.location).toBe("/");
    const sessions = count("SELECT count(*) AS n FROM auth_sessions");
    const tokenRequestsBefore = tokenRequests.length;
    const replay = await send(first.callbackPath, { cookies: { [SIGNIN_COOKIE]: first.signinCookie } });
    // It reaches the identity provider, which refuses the used code.
    expect(tokenRequests.length).toBe(tokenRequestsBefore + 1);
    expect(replay.location).toBe("/signin.html?reason=token_request_failed");
    expect(cookieValue(replay.cookies, SESSION_COOKIE)).toBeUndefined();
    expect(cookieValue(replay.cookies, SIGNIN_COOKIE)).toBe("");
    expect(count("SELECT count(*) AS n FROM auth_sessions")).toBe(sessions);
  } finally {
    app = ownApp;
  }
});

test("with a new code from the provider, a sign-in cookie is refused while the replay list holds its state and signs in once more after the list forgot it", async () => {
  // The provider answers one authorization request a second time: a new code
  // for the same state, nonce and PKCE challenge.
  const newAnswer = async (started: Awaited<ReturnType<typeof signIn>>) => {
    issuer.signInAs(OWNER);
    const answer = await issuer.fetch(started.login.location!, { redirect: "manual" });
    const back = new URL(answer.headers.get("location")!);
    const code = back.searchParams.get("code")!;
    expect(code).not.toBe(started.code);
    secrets.add(code);
    return "/auth/callback" + back.search;
  };
  // The list holds the state: refused, and the provider is not asked.
  const held = await signIn(OWNER);
  expect(held.callback.location).toBe("/");
  const heldPath = await newAnswer(held);
  const sessionsHeld = count("SELECT count(*) AS n FROM auth_sessions");
  const tokenRequestsHeld = tokenRequests.length;
  const refusedAgain = await send(heldPath, { cookies: { [SIGNIN_COOKIE]: held.signinCookie } });
  expect(refusedAgain.location).toBe("/signin.html?reason=state_invalid");
  expect(tokenRequests.length).toBe(tokenRequestsHeld);
  expect(count("SELECT count(*) AS n FROM auth_sessions")).toBe(sessionsHeld);
  // The stated limit: a list that has forgotten the state (here it remembers
  // one sign-in only) lets the cookie complete one more sign-in, and only
  // because the provider gave a new code.
  const config = await serverModule.loadOidcSignInConfig(oidcEnv);
  const ownApp = app;
  app = restartedApp(config, { oidcSigninReplayMax: 1 });
  try {
    const first = await signIn(OWNER);
    expect(first.callback.location).toBe("/");
    const second = await signIn(OWNER);
    expect(second.callback.location).toBe("/");
    const path = await newAnswer(first);
    const sessions = count("SELECT count(*) AS n FROM auth_sessions");
    const tokenRequestsBefore = tokenRequests.length;
    const again = await send(path, { cookies: { [SIGNIN_COOKIE]: first.signinCookie } });
    expect(tokenRequests.length).toBe(tokenRequestsBefore + 1);
    expect(again.location).toBe("/");
    const handle = cookieValue(again.cookies, SESSION_COOKIE);
    expect(handle).toMatch(/^[A-Za-z0-9_-]{43}$/);
    secrets.add(handle!);
    expect(count("SELECT count(*) AS n FROM auth_sessions")).toBe(sessions + 1);
  } finally {
    app = ownApp;
  }
});

test("disabled user gets no session", async () => {
  process.env.DECKTERM_TRUSTED_TEAM = "1";
  const added = await send("/api/users", {
    method: "POST",
    cookies: { [SESSION_COOKIE]: ownerHandle },
    body: { provider: "oidc", objectId: MEMBER.oid, role: "member", email: MEMBER.email },
  });
  expect(added.res.status).toBe(200);
  memberId = added.json.user.id;
  const first = await signIn(MEMBER);
  expect(first.callback.location).toBe("/");
  const disabled = await send("/api/users/" + memberId, {
    method: "PATCH",
    cookies: { [SESSION_COOKIE]: ownerHandle },
    body: { disabled: true },
  });
  expect(disabled.res.status).toBe(200);
  const sessions = count("SELECT count(*) AS n FROM auth_sessions WHERE user_id = ?", memberId);
  const flow = await signIn(MEMBER);
  expect(flow.callback.location).toBe("/signin.html?reason=user_disabled");
  expect(flow.sessionHandle).toBeUndefined();
  expect(count("SELECT count(*) AS n FROM auth_sessions WHERE user_id = ?", memberId)).toBe(sessions);
  expect(denyRows("user_disabled")).toBe(1);
  // Enabled again for the next tests.
  const enabled = await send("/api/users/" + memberId, {
    method: "PATCH",
    cookies: { [SESSION_COOKIE]: ownerHandle },
    body: { disabled: false },
  });
  expect(enabled.res.status).toBe(200);
});

test("user disabled between resolve and insert gets no session", async () => {
  const sessions = count("SELECT count(*) AS n FROM auth_sessions WHERE user_id = ?", memberId);
  raceHook = () => run("UPDATE users SET disabled = 1 WHERE id = ?", memberId);
  try {
    const flow = await signIn(MEMBER);
    expect(flow.callback.location).toBe("/signin.html?reason=user_disabled");
    expect(flow.sessionHandle).toBeUndefined();
  } finally {
    raceHook = () => {};
    run("UPDATE users SET disabled = 0 WHERE id = ?", memberId);
  }
  expect(count("SELECT count(*) AS n FROM auth_sessions WHERE user_id = ?", memberId)).toBe(sessions);
});

test("identity re-mapped between resolve and insert gets no session", async () => {
  const sessions = count("SELECT count(*) AS n FROM auth_sessions");
  raceHook = () =>
    run("UPDATE auth_identities SET user_id = ? WHERE provider_subject = ?", ownerId, "oid:" + MEMBER.oid);
  try {
    const flow = await signIn(MEMBER);
    expect(flow.callback.location).toBe("/signin.html?reason=identity_changed");
    expect(flow.sessionHandle).toBeUndefined();
  } finally {
    raceHook = () => {};
    run("UPDATE auth_identities SET user_id = ? WHERE provider_subject = ?", memberId, "oid:" + MEMBER.oid);
  }
  expect(count("SELECT count(*) AS n FROM auth_sessions")).toBe(sessions);
  // Mapped back, the person signs in.
  expect((await signIn(MEMBER)).callback.location).toBe("/");
});

test("uninvited person after bootstrap: 403 page with escaped name and object ID, no session row, no user row, audit row without subject", async () => {
  const before = {
    users: count("SELECT count(*) AS n FROM users"),
    identities: count("SELECT count(*) AS n FROM auth_identities"),
    sessions: count("SELECT count(*) AS n FROM auth_sessions"),
  };
  const flow = await signIn(STRANGER, "/index.html");
  const page = flow.callback;
  expect(page.res.status).toBe(403);
  expect(page.res.headers.get("content-type")).toContain("text/html");
  expect(page.location).toBeNull();
  expect(page.body).toContain("&lt;img src=x onerror=&quot;alert(1)&quot;&gt; &amp; &#39;Q&#39;");
  expect(page.body).not.toContain("<img");
  expect(page.body).toContain('<code id="signin-object-id">' + STRANGER.oid + "</code>");
  expect(page.body).toContain('data-copy-target="signin-object-id"');
  // A failed copy is said beside the button, in an element of its own.
  expect(page.body).toContain('data-copy-note="signin-copy-note"');
  expect(page.body).toContain('<span id="signin-copy-note" class="signin-note" role="status"></span>');
  expect(page.body).toContain('<script src="/signin.js" defer></script>');
  expect(page.body).toContain("Send this object ID to the DeckTerm owner, who can add you.");
  expect(page.body).not.toContain("<script>");
  expect(page.body).not.toContain(" style=");
  // No session: the only cookie is the cleared sign-in-in-progress one.
  expect(flow.sessionHandle).toBeUndefined();
  expect(page.cookies.map((header) => parseSetCookie(header).name)).toEqual([SIGNIN_COOKIE]);
  expect({
    users: count("SELECT count(*) AS n FROM users"),
    identities: count("SELECT count(*) AS n FROM auth_identities"),
    sessions: count("SELECT count(*) AS n FROM auth_sessions"),
  }).toEqual(before);
  const rows = query<Record<string, unknown>>(
    "SELECT actor_user_id, resource_id, data_json FROM audit_events WHERE action = 'auth.signin' AND reason = 'user_unknown'",
  );
  expect(rows).toEqual([{ actor_user_id: null, resource_id: null, data_json: "{}" }]);
  const audit = JSON.stringify(query("SELECT * FROM audit_events"));
  for (const value of [STRANGER.oid, STRANGER.email, "Q'", "onerror"]) {
    expect(audit.includes(value)).toBe(false);
  }
});

test("sign-out names the issuer's sign-out address, which returns to /auth/signed-out, a static page", async () => {
  const flow = await signIn(OWNER);
  const out = await send("/api/auth/logout", {
    method: "POST",
    cookies: { [SESSION_COOKIE]: flow.sessionHandle! },
  });
  expect(out.res.status).toBe(200);
  expect(Object.keys(out.json).sort()).toEqual(["ok", "redirect"]);
  const redirect = new URL(out.json.redirect);
  expect(redirect.origin + redirect.pathname).toBe(issuer.endSessionEndpoint);
  expect([...redirect.searchParams.entries()]).toEqual([
    ["post_logout_redirect_uri", ORIGIN + "/auth/signed-out"],
  ]);
  expect((await send("/api/auth/me", { cookies: { [SESSION_COOKIE]: flow.sessionHandle! } })).res.status).toBe(401);

  const page = await send("/auth/signed-out");
  expect(page.res.status).toBe(200);
  expect(page.res.headers.get("content-type")).toContain("text/html");
  expect(page.body).toContain("You are signed out");
  expect(page.body).toContain('href="/auth/login"');
  expect(page.cookies).toEqual([]);
});

test("the hygiene headers on /auth/login, /auth/callback and /auth/signed-out", async () => {
  const good = await signIn(OWNER);
  const responses = [
    good.login,
    good.callback,
    await send("/auth/callback?code=abc&state=def"),
    await send("/auth/signed-out"),
    (await signIn(STRANGER)).callback,
  ];
  expect(responses.map((answer) => answer.res.status)).toEqual([302, 302, 302, 200, 403]);
  for (const { res } of responses) {
    expect(res.headers.get("cache-control")).toBe("no-store");
    expect(res.headers.get("referrer-policy")).toBe("no-referrer");
  }
});

test("21st login per address per minute is 429, and the callback has its own count", async () => {
  for (let i = 0; i < 20; i += 1) expect((await send("/auth/login")).res.status).toBe(302);
  const refused = await send("/auth/login");
  expect(refused.res.status).toBe(429);
  expect(refused.body).toContain("Too many sign-in attempts");
  expect(refused.res.headers.get("cache-control")).toBe("no-store");
  expect(refused.res.headers.get("referrer-policy")).toBe("no-referrer");
  expect(refused.cookies.some((header) => header.startsWith(SIGNIN_COOKIE + "=") && !header.startsWith(SIGNIN_COOKIE + "=;"))).toBe(false);
  expect(denyRows("rate_limited")).toBe(1);
  // Another address is not affected.
  expect((await send("/auth/login", { peer: "198.51.100.200" })).res.status).toBe(302);
  // The callback has its own count, used only by callbacks about to ask the
  // identity provider: sign-ins started from other addresses, each answered
  // here with a code the issuer never gave.
  const started = await startedWithMadeUpCode(21, 130);
  for (let i = 0; i < 20; i += 1) {
    const answer = await send(started[i].path, { cookies: { [SIGNIN_COOKIE]: started[i].cookie } });
    expect(answer.location).toBe("/signin.html?reason=token_request_failed");
  }
  // The 21st callback is sent away from its own address, so the issuer's
  // code and state do not stay in the address bar (review R3, F4).
  const callbackRefused = await send(started[20].path, { cookies: { [SIGNIN_COOKIE]: started[20].cookie } });
  expect(callbackRefused.res.status).toBe(302);
  expect(callbackRefused.location).toBe("/signin.html?reason=rate_limited");
  expect(callbackRefused.body).toBe("");

  // Behind the local proxy the rightmost X-Forwarded-For entry counts; the
  // entries a client can write are never used.
  process.env.DECKTERM_PUBLISH_MODE = "nginx";
  try {
    for (let i = 0; i < 20; i += 1) {
      const answer = await send("/auth/login", {
        peer: "127.0.0.1",
        headers: { "x-forwarded-for": "10.0.0." + i + ", 203.0.113.50" },
      });
      expect(answer.res.status).toBe(302);
    }
    const proxied = await send("/auth/login", {
      peer: "127.0.0.1",
      headers: { "x-forwarded-for": "10.9.9.9, 203.0.113.50" },
    });
    expect(proxied.res.status).toBe(429);
    const neighbour = await send("/auth/login", {
      peer: "127.0.0.1",
      headers: { "x-forwarded-for": "203.0.113.51" },
    });
    expect(neighbour.res.status).toBe(302);
  } finally {
    delete process.env.DECKTERM_PUBLISH_MODE;
  }
});

test("callbacks refused before the token request use no allowance: after 100 of them a real sign-in from that address completes", async () => {
  const before = tokenRequests.length;
  for (let i = 0; i < 100; i += 1) {
    const answer = await send(i % 2 === 0 ? "/auth/callback" : "/auth/callback?code=x&state=" + "s".repeat(43));
    expect(answer.location).toBe("/signin.html?reason=state_invalid");
  }
  expect(tokenRequests.length).toBe(before);
  const flow = await signIn(OWNER);
  expect(flow.callback.location).toBe("/");
  expect(flow.sessionHandle).toMatch(/^[A-Za-z0-9_-]{43}$/);
  expect(tokenRequests.length).toBe(before + 1);
});

test("the 21st callback of an address that would ask the identity provider is refused before the token request, keeps its sign-in, and the same callback reaches the token request after the minute", async () => {
  const started = await startedWithMadeUpCode(21, 100);
  const before = tokenRequests.length;
  for (let i = 0; i < 20; i += 1) {
    // Refused before the token request, so they use nothing: no cookie, and
    // this sign-in's cookie with another state.
    expect((await send("/auth/callback")).location).toBe("/signin.html?reason=state_invalid");
    const crossed = await send("/auth/callback?code=x&state=" + "s".repeat(43), {
      cookies: { [SIGNIN_COOKIE]: started[i].cookie },
    });
    expect(crossed.location).toBe("/signin.html?reason=state_invalid");
    const answer = await send(started[i].path, { cookies: { [SIGNIN_COOKIE]: started[i].cookie } });
    expect([i, answer.location]).toEqual([i, "/signin.html?reason=token_request_failed"]);
  }
  expect(tokenRequests.length).toBe(before + 20);
  const last = started[20];
  const refused = await send(last.path, { cookies: { [SIGNIN_COOKIE]: last.cookie } });
  expect(refused.res.status).toBe(302);
  expect(refused.location).toBe("/signin.html?reason=rate_limited");
  expect(refused.body).toBe("");
  // Refused before the token request; the sign-in cookie is not cleared.
  expect(tokenRequests.length).toBe(before + 20);
  expect(refused.cookies.filter((header) => header.startsWith(SIGNIN_COOKIE + "="))).toEqual([]);
  // A minute later the very same callback, with the same cookie, reaches the
  // token request: its state was not taken.
  offsetMs += MINUTE;
  const again = await send(last.path, { cookies: { [SIGNIN_COOKIE]: last.cookie } });
  expect(tokenRequests.length).toBe(before + 21);
  expect(again.location).toBe("/signin.html?reason=token_request_failed");
});

test("sign-in starts from IPv6 count by their /64, and an IPv4-mapped peer counts as its IPv4 address", async () => {
  for (let i = 1; i <= 20; i += 1) {
    expect((await send("/auth/login", { peer: "2001:db8:5:6::" + i.toString(16) })).res.status).toBe(302);
  }
  const refused = await send("/auth/login", { peer: "2001:db8:5:6:abcd::1" });
  expect(refused.res.status).toBe(429);
  expect(cookieValue(refused.cookies, SIGNIN_COOKIE)).toBeUndefined();
  // Another /64 has its own allowance.
  expect((await send("/auth/login", { peer: "2001:db8:5:7::1" })).res.status).toBe(302);
  // One allowance for 198.51.100.77, however the peer is written.
  for (let i = 0; i < 10; i += 1) {
    expect((await send("/auth/login", { peer: "198.51.100.77" })).res.status).toBe(302);
    expect((await send("/auth/login", { peer: "::ffff:198.51.100.77" })).res.status).toBe(302);
  }
  expect((await send("/auth/login", { peer: "::ffff:198.51.100.77" })).res.status).toBe(429);
  expect((await send("/auth/login", { peer: "::ffff:198.51.100.78" })).res.status).toBe(302);
});

// A returning person's extra allowance (design 5.1): only when the key's own
// allowance is spent, a browser that brings the session cookie of a person
// DeckTerm has seen (a row in any state, with a person) may use that
// person's extra 20 a minute on each route.

/** A session of the owner made directly, ended at once (as an administrator's
 * revoke would end it) unless it is to stay live; returns its handle. */
function ownerSession(state: "ended" | "live"): string {
  const db = openDb();
  try {
    const created = createSession(db, {
      userId: ownerId,
      identity: { provider: "oidc", issuer: ISSUER, subject: "oid:" + OWNER.oid },
      fingerprint,
      now: clockNow(),
    });
    if (!created.ok) throw new Error("session refused: " + created.reason);
    if (state === "ended") revokeSession(db, created.session.id, { now: clockNow(), reason: "admin" });
    secrets.add(created.handle);
    return created.handle;
  } finally {
    db.close();
  }
}

/** 32 random bytes as base64url: exactly the 43 characters of a handle. */
function madeUpHandle(): string {
  const handle = Buffer.from(crypto.getRandomValues(new Uint8Array(32))).toString("base64url");
  expect(handle).toHaveLength(43);
  secrets.add(handle);
  return handle;
}

test("at an address whose 20 starts are used up, a browser that brings the cookie of an ended session still starts; a browser without one gets 429", async () => {
  const ended = ownerSession("ended");
  for (let i = 0; i < 20; i += 1) expect((await send("/auth/login")).res.status).toBe(302);
  expect((await send("/auth/login")).res.status).toBe(429);
  const returning = await send("/auth/login", { cookies: { [SESSION_COOKIE]: ended } });
  expect(returning.res.status).toBe(302);
  expect(returning.location!.startsWith(issuer.authorizationEndpoint)).toBe(true);
  expect(cookieValue(returning.cookies, SIGNIN_COOKIE)).toMatch(SEALED);
  sealedCookies.add(cookieValue(returning.cookies, SIGNIN_COOKIE)!);
  // The browser without the cookie is still refused: the extra is the person's.
  const stranger = await send("/auth/login");
  expect(stranger.res.status).toBe(429);
  expect(stranger.body).toContain("Too many sign-in attempts");
});

test("a revoked handle used from another address cannot lock its person out", async () => {
  // Handle H of the owner, revoked, used from this test's address A.
  const revoked = ownerSession("ended");
  for (let i = 0; i < 40; i += 1) {
    expect([i, (await send("/auth/login", { cookies: { [SESSION_COOKIE]: revoked } })).res.status]).toEqual([i, 302]);
  }
  // A's 20 and the owner's extra 20 are used up.
  expect((await send("/auth/login", { cookies: { [SESSION_COOKIE]: revoked } })).res.status).toBe(429);
  // The owner's own browser, with another handle, at address B starts 20 times.
  const own = ownerSession("live");
  for (let i = 0; i < 20; i += 1) {
    const start = await send("/auth/login", { peer: "198.51.100.230", cookies: { [SESSION_COOKIE]: own } });
    expect([i, start.res.status]).toEqual([i, 302]);
    expect(start.location!.startsWith(issuer.authorizationEndpoint)).toBe(true);
  }
});

test("a made-up cookie of the right shape gets no extra", async () => {
  const madeUp = madeUpHandle();
  for (let i = 0; i < 20; i += 1) {
    expect((await send("/auth/login", { cookies: { [SESSION_COOKIE]: madeUp } })).res.status).toBe(302);
  }
  expect((await send("/auth/login", { cookies: { [SESSION_COOKIE]: madeUp } })).res.status).toBe(429);
});

test("the cookie of a session without a user gets no extra", async () => {
  // A waiting session (before the first owner it has no person), here one
  // that ended at bootstrap, inserted as the tests insert rows.
  const handle = madeUpHandle();
  const now = clockNow().getTime();
  run(
    `INSERT INTO auth_sessions
      (id, handle_hash, user_id, provider, issuer, subject, email, user_agent, config_fingerprint,
       created_at, last_activity_at, idle_expires_at, expires_at, revoked_at, revoke_reason)
     VALUES (?, ?, NULL, 'oidc', ?, ?, NULL, NULL, ?, ?, ?, ?, ?, ?, 'bootstrap_complete')`,
    "asess_" + "c0ffee".repeat(4),
    hashHandle(handle),
    ISSUER,
    "oid:" + WAITING.oid,
    fingerprint,
    now,
    now,
    now + 2 * 60 * MINUTE,
    now + 12 * 60 * MINUTE,
    now,
  );
  for (let i = 0; i < 20; i += 1) {
    expect((await send("/auth/login", { cookies: { [SESSION_COOKIE]: handle } })).res.status).toBe(302);
  }
  expect((await send("/auth/login", { cookies: { [SESSION_COOKIE]: handle } })).res.status).toBe(429);
});

test("the extra works for the callback", async () => {
  const ended = ownerSession("ended");
  // Sign-ins started from addresses of their own; their callbacks come from
  // this test's address and reach the token request with a made-up code.
  const started = await startedWithMadeUpCode(41, 200);
  const before = tokenRequests.length;
  const callback = (i: number, cookies: Record<string, string> = {}) =>
    send(started[i].path, { cookies: { [SIGNIN_COOKIE]: started[i].cookie, ...cookies } });
  for (let i = 0; i < 20; i += 1) {
    expect([i, (await callback(i)).location]).toEqual([i, "/signin.html?reason=token_request_failed"]);
  }
  // This key's 20 callbacks reached the identity provider this minute.
  const without = await callback(20);
  expect(without.location).toBe("/signin.html?reason=rate_limited");
  expect(tokenRequests.length).toBe(before + 20);
  // With the cookie of an ended session of the owner, 20 more reach the
  // token request (the 21st sign-in, refused above, among them).
  for (let i = 20; i < 40; i += 1) {
    const answer = await callback(i, { [SESSION_COOKIE]: ended });
    expect([i, answer.location]).toEqual([i, "/signin.html?reason=token_request_failed"]);
  }
  expect(tokenRequests.length).toBe(before + 40);
  const refused = await callback(40, { [SESSION_COOKIE]: ended });
  expect(refused.res.status).toBe(302);
  expect(refused.location).toBe("/signin.html?reason=rate_limited");
  expect(tokenRequests.length).toBe(before + 40);
  // Refused before the token request: the sign-in cookie is not cleared.
  expect(refused.cookies.filter((header) => header.startsWith(SIGNIN_COOKIE + "="))).toEqual([]);
});

test("a database error while looking up the person refuses as without a cookie, with no error to the browser", async () => {
  const ended = ownerSession("ended");
  for (let i = 0; i < 20; i += 1) {
    expect((await send("/auth/login", { cookies: { [SESSION_COOKIE]: ended } })).res.status).toBe(302);
  }
  // The lookup's table is away: the lookup throws.
  run("ALTER TABLE auth_sessions RENAME TO auth_sessions_away");
  try {
    const refused = await send("/auth/login", { cookies: { [SESSION_COOKIE]: ended } });
    expect(refused.res.status).toBe(429);
    expect(refused.body).toContain("Too many sign-in attempts");
  } finally {
    run("ALTER TABLE auth_sessions_away RENAME TO auth_sessions");
  }
  // With the table back, the same browser starts on its extra.
  expect((await send("/auth/login", { cookies: { [SESSION_COOKIE]: ended } })).res.status).toBe(302);
});

test("behind a gate in front of the local proxy, the entry the gate appended counts (DECKTERM_SIGNIN_GATE_ADDRESSES)", async () => {
  // The gate's host is 203.0.113.50: the local proxy appends it, and the gate
  // appended the person's own address just before it. The list comes from
  // the validated configuration, so this test builds an app from one.
  const gateConfig = await serverModule.loadOidcSignInConfig({
    ...oidcEnv,
    DECKTERM_SIGNIN_GATE_ADDRESSES: "203.0.113.50",
  });
  if (!gateConfig) throw new Error("the gate test configuration did not validate");
  const ownApp = app;
  const savedMode = process.env.DECKTERM_PUBLISH_MODE;
  app = restartedApp(gateConfig);
  process.env.DECKTERM_PUBLISH_MODE = "nginx";
  try {
    const login = (forwardedFor: string) =>
      send("/auth/login", { peer: "127.0.0.1", headers: { "x-forwarded-for": forwardedFor } });
    for (let i = 0; i < 20; i += 1) {
      expect((await login("198.51.100.1, 203.0.113.50")).res.status).toBe(302);
    }
    expect((await login("198.51.100.1, 203.0.113.50")).res.status).toBe(429);
    // A colleague on another network, behind the same gate, is not locked out.
    expect((await login("198.51.100.2, 203.0.113.50")).res.status).toBe(302);
    // An entry the person wrote does not move them out of their bucket.
    expect((await login("10.0.0.1, 198.51.100.1, 203.0.113.50")).res.status).toBe(429);
    // The callback counts the same way, with its own allowance, for callbacks
    // about to ask the identity provider (sign-ins started from other
    // addresses, answered with a code the issuer never gave).
    const started = await startedWithMadeUpCode(21, 160);
    const callback = (forwardedFor: string, i: number) =>
      send(started[i].path, {
        peer: "127.0.0.1",
        headers: { "x-forwarded-for": forwardedFor },
        cookies: { [SIGNIN_COOKIE]: started[i].cookie },
      });
    for (let i = 0; i < 20; i += 1) {
      expect((await callback("198.51.100.1, 203.0.113.50", i)).location).not.toBe("/signin.html?reason=rate_limited");
    }
    expect((await callback("198.51.100.1, 203.0.113.50", 20)).location).toBe("/signin.html?reason=rate_limited");
    expect((await callback("198.51.100.2, 203.0.113.50", 20)).location).not.toBe("/signin.html?reason=rate_limited");
    expect((await callback("10.0.0.1, 198.51.100.1, 203.0.113.50", 19)).location).toBe("/signin.html?reason=rate_limited");
  } finally {
    app = ownApp;
    if (savedMode === undefined) delete process.env.DECKTERM_PUBLISH_MODE;
    else process.env.DECKTERM_PUBLISH_MODE = savedMode;
    // Back to the configuration the other tests' app was built with.
    await serverModule.loadOidcSignInConfig(oidcEnv);
  }
});

test("deny audit rows are capped per address, then one auth.signin.suppressed row for the minute", async () => {
  // A first request reports what earlier tests held back.
  await send("/auth/callback", { peer: "198.51.100.1" });
  const rows = () => count("SELECT count(*) AS n FROM audit_events WHERE action = 'auth.signin' AND decision = 'deny'");
  const suppressedRows = () =>
    query<{ data_json: string }>(
      "SELECT data_json FROM audit_events WHERE action = 'auth.signin.suppressed' ORDER BY created_at",
    ).map((row) => JSON.parse(row.data_json));
  const before = rows();
  const reported = suppressedRows().length;
  for (let i = 0; i < 9; i += 1) {
    expect((await send("/auth/callback")).location).toBe("/signin.html?reason=state_invalid");
  }
  expect(rows()).toBe(before + 5);
  expect(suppressedRows().length).toBe(reported);
  offsetMs += MINUTE + 1000;
  await send("/auth/login", { peer: "198.51.100.2" });
  expect(suppressedRows().slice(reported)).toEqual([{ suppressed: 4 }]);
});

// Nothing another browser does may end a person's sign-in in progress: no
// number of newer sign-ins, from however many addresses, pushes it out.
test("a sign-in in progress survives a thousand newer sign-ins from fifty addresses", async () => {
  run("DELETE FROM oidc_login_transactions");
  const person = await startSignIn(OWNER);
  // The newer sign-ins start a second later.
  offsetMs += 1000;
  for (let address = 1; address <= 50; address += 1) {
    for (let i = 0; i < 20; i += 1) {
      expect((await send("/auth/login", { peer: "198.51.100." + address })).res.status).toBe(302);
    }
  }
  const callback = await send(person.callbackPath, { cookies: { [SIGNIN_COOKIE]: person.signinCookie } });
  expect(callback.location).toBe("/");
  expect(cookieValue(callback.cookies, SESSION_COOKIE)).toMatch(/^[A-Za-z0-9_-]{43}$/);
  secrets.add(cookieValue(callback.cookies, SESSION_COOKIE)!);
}, 120_000);

test("behind a gate, a sign-in in progress survives a thousand newer sign-ins from fifty forwarded addresses", async () => {
  run("DELETE FROM oidc_login_transactions");
  const gateConfig = await serverModule.loadOidcSignInConfig({
    ...oidcEnv,
    DECKTERM_SIGNIN_GATE_ADDRESSES: "203.0.113.50",
  });
  if (!gateConfig) throw new Error("the gate test configuration did not validate");
  const ownApp = app;
  const savedMode = process.env.DECKTERM_PUBLISH_MODE;
  app = restartedApp(gateConfig);
  process.env.DECKTERM_PUBLISH_MODE = "nginx";
  try {
    const through = (address: string) => ({
      peer: "127.0.0.1",
      headers: { "x-forwarded-for": address + ", 203.0.113.50" },
    });
    const person = await startSignIn(OWNER, undefined, through("192.0.2.250"));
    offsetMs += 1000;
    for (let address = 1; address <= 50; address += 1) {
      for (let i = 0; i < 20; i += 1) {
        expect((await send("/auth/login", through("198.51.100." + address))).res.status).toBe(302);
      }
    }
    const callback = await send(person.callbackPath, {
      ...through("192.0.2.250"),
      cookies: { [SIGNIN_COOKIE]: person.signinCookie },
    });
    expect(callback.location).toBe("/");
    expect(cookieValue(callback.cookies, SESSION_COOKIE)).toMatch(/^[A-Za-z0-9_-]{43}$/);
    secrets.add(cookieValue(callback.cookies, SESSION_COOKIE)!);
  } finally {
    app = ownApp;
    if (savedMode === undefined) delete process.env.DECKTERM_PUBLISH_MODE;
    else process.env.DECKTERM_PUBLISH_MODE = savedMode;
    // Back to the configuration the other tests' app was built with.
    await serverModule.loadOidcSignInConfig(oidcEnv);
  }
}, 120_000);

test("a start with sign-in off ends every sign-in session and sign-in in progress; sign-in on again with the same configuration brings none back (review R3, F2)", async () => {
  const live = await signIn(OWNER);
  expect(live.callback.location).toBe("/");
  const pending = await startSignIn(OWNER);
  // A row an earlier release left in the table of sign-ins in progress.
  run(
    `INSERT INTO oidc_login_transactions
      (handle_hash, state, nonce, code_verifier, return_to, config_fingerprint, created_at, expires_at)
     VALUES (?, 's', 'n', 'v', NULL, ?, ?, ?)`,
    "e".repeat(64),
    fingerprint,
    clockNow().getTime(),
    clockNow().getTime() + 10 * MINUTE,
  );
  const liveSessions = count("SELECT count(*) AS n FROM auth_sessions WHERE revoked_at IS NULL");
  const transactions = count("SELECT count(*) AS n FROM oidc_login_transactions");
  expect(liveSessions).toBeGreaterThan(0);
  expect(transactions).toBe(1);

  // The start-up step of a server without company sign-in.
  const db = openDb();
  try {
    expect(revokeSessionsWithoutSignIn(db, { now: clockNow() })).toEqual({
      sessionsRevoked: liveSessions,
      loginTransactionsDeleted: transactions,
    });
  } finally {
    db.close();
  }
  // Sign-in on again (a new start, same fingerprint): nothing comes back. The
  // sign-in that was in progress cannot be finished: the new start has a new
  // key, so its cookie no longer opens.
  const ownApp = app;
  app = restartedApp(await serverModule.loadOidcSignInConfig(oidcEnv));
  try {
    const me = await send("/api/auth/me", { cookies: { [SESSION_COOKIE]: live.sessionHandle! } });
    expect(me.res.status).toBe(401);
    expect(count("SELECT count(*) AS n FROM oidc_login_transactions")).toBe(0);
    const late = await send(pending.callbackPath, { cookies: { [SIGNIN_COOKIE]: pending.signinCookie } });
    expect(late.location).toBe("/signin.html?reason=server_restarted");
    expect(cookieValue(late.cookies, SESSION_COOKIE)).toBeUndefined();
  } finally {
    app = ownApp;
  }
  expect(query("SELECT revoke_reason FROM auth_sessions WHERE revoked_at IS NULL")).toEqual([]);
  expect(
    query<{ reason: string; data_json: string }>(
      "SELECT reason, data_json FROM audit_events WHERE action = 'auth.sessions.revoke' AND reason = 'signin_off'",
    ).map((row) => JSON.parse(row.data_json)),
  ).toEqual([{ sessionsRevoked: liveSessions, loginTransactionsDeleted: transactions }]);

  // A second start finds nothing: no audit row.
  const again = openDb();
  try {
    expect(revokeSessionsWithoutSignIn(again, { now: clockNow() })).toEqual({
      sessionsRevoked: 0,
      loginTransactionsDeleted: 0,
    });
  } finally {
    again.close();
  }
  expect(count("SELECT count(*) AS n FROM audit_events WHERE reason = 'signin_off'")).toBe(1);
});

test("a start with sign-in off on empty tables writes nothing (review R3, F2)", () => {
  const db = new Database(":memory:");
  try {
    db.exec("PRAGMA foreign_keys = ON");
    migrateFoundationDb(db);
    const changes = () => (db.query("SELECT total_changes() AS n").get() as { n: number }).n;
    const before = changes();
    expect(revokeSessionsWithoutSignIn(db, { now: new Date() })).toEqual({
      sessionsRevoked: 0,
      loginTransactionsDeleted: 0,
    });
    expect(changes()).toBe(before);
    expect((db.query("SELECT count(*) AS n FROM audit_events").get() as { n: number }).n).toBe(0);
  } finally {
    db.close();
  }
});

// Review of the integrated sign-in pass (F7a): the session gate opens every
// path under /auth/ by its prefix, so every route registered there answers
// anyone. This list is that decision; a new route under /auth/ fails here
// until it is added on purpose. The middleware entry "ALL /auth/*" is the
// hygiene wrapper (no-store, no-referrer), which answers nothing itself. A
// path under /auth/ that no route answers falls to the static handler, which
// serves only files under web/, and web/ has no auth folder. /assets/* is
// open by its prefix too, by design: it holds only the app's versioned static
// files (scripts, styles, fonts), the same for every visitor, nothing private.
test("every route registered under /auth/ is on the explicit list of public sign-in routes", () => {
  const PUBLIC_SIGN_IN_ROUTES = [
    "ALL /auth/*",
    "GET /auth/signed-out",
    "GET /auth/login",
    "GET /auth/callback",
  ];
  const registered = (app as unknown as { routes: Array<{ method: string; path: string }> }).routes
    .filter((route) => route.path === "/auth" || route.path.startsWith("/auth/"))
    .map((route) => `${route.method} ${route.path}`);
  expect(registered).toContain("GET /auth/callback");
  for (const route of registered) expect(PUBLIC_SIGN_IN_ROUTES).toContain(route);
  expect(existsSync(join(import.meta.dir, "..", "web", "auth"))).toBe(false);
});

// Review round 2 (P2-2, invariant I18): the session row and its audit row
// commit together. When the audit row cannot be written, no session stays,
// no session cookie is set and the browser gets the internal_error refusal.
test("a sign-in whose audit row cannot be written leaves no session and sets no session cookie", async () => {
  const sessionsBefore = count("SELECT count(*) AS n FROM auth_sessions");
  const trigger = openDb();
  try {
    trigger.exec(
      "CREATE TRIGGER test_fail_signin_audit BEFORE INSERT ON audit_events WHEN NEW.action = 'auth.signin' AND NEW.decision = 'allow' BEGIN SELECT RAISE(ABORT, 'test: the audit row fails'); END",
    );
  } finally {
    trigger.close();
  }
  try {
    const attempt = await signIn(OWNER);
    expect(attempt.callback.res.status).toBe(302);
    expect(attempt.callback.location).toBe("/signin.html?reason=internal_error");
    expect(attempt.sessionHandle).toBeUndefined();
    expect(count("SELECT count(*) AS n FROM auth_sessions")).toBe(sessionsBefore);
  } finally {
    run("DROP TRIGGER IF EXISTS test_fail_signin_audit");
  }
  // The same sign-in works once the audit row can be written.
  const ok = await signIn(OWNER);
  expect(ok.sessionHandle).toMatch(/^[A-Za-z0-9_-]{43}$/);
  expect(count("SELECT count(*) AS n FROM auth_sessions")).toBe(sessionsBefore + 1);
});

test("a start-up revoke whose audit row cannot be written changes nothing (one transaction)", () => {
  const db = new Database(":memory:");
  try {
    db.exec("PRAGMA foreign_keys = ON");
    migrateFoundationDb(db);
    const created = createSession(db, {
      userId: null,
      identity: { provider: "oidc", issuer: ISSUER, subject: "oid:" + WAITING.oid },
      fingerprint,
      now: new Date(),
    });
    if (!created.ok) throw new Error("session refused: " + created.reason);
    db.exec(
      "CREATE TRIGGER test_fail_revoke_audit BEFORE INSERT ON audit_events WHEN NEW.reason = 'signin_off' BEGIN SELECT RAISE(ABORT, 'test: the audit row fails'); END",
    );
    expect(() => revokeSessionsWithoutSignIn(db, { now: new Date() })).toThrow();
    const revokedAt = () =>
      (db.query("SELECT revoked_at FROM auth_sessions WHERE id = ?").get(created.session.id) as {
        revoked_at: number | null;
      }).revoked_at;
    expect(revokedAt()).toBeNull();
    db.exec("DROP TRIGGER test_fail_revoke_audit");
    expect(revokeSessionsWithoutSignIn(db, { now: new Date() }).sessionsRevoked).toBe(1);
    expect(revokedAt()).not.toBeNull();
  } finally {
    db.close();
  }
});

test("no token, code or key material in any response body, cookie or audit row", async () => {
  // One more full sign-in, so the issuer's tokens exist.
  await signIn(OWNER);
  for (const token of issuer.issuedIdTokens) secrets.add(token);
  const keyBody = privateKeyPem
    .split("\n")
    .filter((line) => line && !line.startsWith("-----"))
    .join("");
  // The verifiers DeckTerm sent to the token endpoint and the nonces it sent
  // to the authorization step are the sign-ins' secrets; none may show up
  // anywhere but in those two requests.
  expect(tokenRequests.length).toBeGreaterThan(10);
  for (const verifier of tokenRequests) expect(verifier).toMatch(/^[A-Za-z0-9._~-]{43,128}$/);
  const material = [
    ...secrets,
    ...tokenRequests,
    ...issuer.issuedIdTokens,
    bootstrapToken,
    fingerprint,
    keyBody.slice(0, 40),
    "PRIVATE KEY",
  ];
  const handleLike = /^[A-Za-z0-9_-]{43}$/;
  expect(answers.length).toBeGreaterThan(50);
  expect(sealedCookies.size).toBeGreaterThan(10);
  for (const answer of answers) {
    for (const secret of [...material, ...sealedCookies]) expect(answer.body.includes(secret)).toBe(false);
    for (const header of answer.cookies) {
      // A Set-Cookie carries only a fresh session handle, a sealed sign-in,
      // or nothing; never a value in clear.
      const cookie = parseSetCookie(header);
      if (cookie.name === SIGNIN_COOKIE && cookie.value !== "") {
        expect(cookie.value).toMatch(SEALED);
        const opened = Buffer.from(cookie.value, "base64url").toString("latin1");
        for (const secret of material) expect(opened.includes(secret)).toBe(false);
      } else {
        expect(cookie.value === "" || handleLike.test(cookie.value)).toBe(true);
      }
      for (const secret of material) {
        // A session handle is in the secrets set; its own Set-Cookie is the
        // one place it may appear.
        if (cookie.name === SESSION_COOKIE && cookie.value === secret) continue;
        expect(header.includes(secret)).toBe(false);
      }
    }
    // Only the redirect to the issuer carries state and nonce; no other
    // address the server answers holds a code, state or token.
    if (answer.location && !answer.location.startsWith(issuer.authorizationEndpoint)) {
      for (const secret of material) expect(answer.location.includes(secret)).toBe(false);
    }
  }
  const auditText = JSON.stringify(query("SELECT * FROM audit_events"));
  for (const secret of [...material, ...sealedCookies]) expect(auditText.includes(secret)).toBe(false);
});
