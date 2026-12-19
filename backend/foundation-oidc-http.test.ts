import { ApiRequest as Request } from "./test-support/api-request";
import { afterAll, beforeAll, expect, spyOn, test } from "bun:test";
import { Database } from "bun:sqlite";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { createSession } from "./services/auth-sessions";
import { createTestClientCredential } from "./oidc-test-issuer";
import { nodeOidcFileAccess } from "./services/oidc-config";

// Company sign-in, slice O5a (design 5.1, 5.3, 5.5, 5.6 and 7; invariants I5,
// I6, I7, I8, I9, I11, I15, I16): in OIDC mode every HTTP request is bound to
// a server-side session that is good at that moment. The sign-in routes are
// slice O5b, so the sessions here are made by the O3 store directly, as the
// callback will make them.
//
// Foundation state is a module-level singleton in server.ts, so this file runs
// as its own chained `bun test` call, and its tests run in order (before and
// after bootstrap). It pins every variable it depends on: the parent shell and
// the repository's .env must not leak in. The development runtime stays set on
// purpose: it would make the legacy development actor available, and the gate
// must not honour it.

const TENANT = "0a1b2c3d-0000-4000-8000-00000000c0de";
const CLIENT = "6a1b2c3d-0000-4000-8000-000000000001";
const ORIGIN = "https://deckterm.example.test";
const ISSUER = `https://login.microsoftonline.com/${TENANT}/v2.0`;
const OID_A = "1111aaaa-2222-4333-8444-55555555cafe";
const OID_B = "66666666-7777-4888-8999-aaaaaaaaaaaa";
const OID_C = "bbbbbbbb-cccc-4ddd-8eee-ffffffffffff";
const OID_D = "dddddddd-eeee-4fff-8aaa-bbbbbbbbbbbb";
const OID_E = "eeeeeeee-ffff-4aaa-8bbb-cccccccccccc";
const BASE = "http://deckterm.test";
const COOKIE = "__Host-deckterm_session";
const MINUTE = 60 * 1000;
const IDLE_MS = 120 * MINUTE; // design 5.3 default, DECKTERM_SESSION_* unset
const MAX_MS = 12 * 60 * MINUTE;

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
let app: { fetch: (req: Request) => Response | Promise<Response> };
/** The gate's clock is real time plus this offset. */
let offsetMs = 0;
const clockNow = () => new Date(Date.now() + offsetMs);

// Everything the server answered and every handle a test made, for the
// "no secret material" test at the end.
const answers: Array<{ path: string; body: string; cookies: string[] }> = [];
const handles: string[] = [];
let bootstrapToken = "";
let ownerId = "";
let bootstrapSetCookies: string[] = [];
let logoutSetCookies: string[] = [];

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

function sessionRow(id: string) {
  return query<{
    revoked_at: number | null;
    revoke_reason: string | null;
    idle_expires_at: number;
    last_activity_at: number;
    expires_at: number;
  }>(
    "SELECT revoked_at, revoke_reason, idle_expires_at, last_activity_at, expires_at FROM auth_sessions WHERE id = ?",
    id,
  )[0];
}

function newSession(
  userId: string | null,
  oid: string,
  opts: { email?: string; fingerprint?: string } = {},
) {
  const db = openDb();
  try {
    const created = createSession(db, {
      userId,
      identity: { provider: "oidc", issuer: ISSUER, subject: `oid:${oid}` },
      email: opts.email ?? `${oid.slice(0, 4)}@example.test`,
      fingerprint: opts.fingerprint ?? fingerprint,
      now: clockNow(),
    });
    if (!created.ok) throw new Error(`session refused: ${created.reason}`);
    handles.push(created.handle);
    return created;
  } finally {
    db.close();
  }
}

async function send(
  path: string,
  init: {
    method?: string;
    cookie?: string | null;
    headers?: Record<string, string>;
    body?: unknown;
    /** A native Request: no X-DeckTerm-Request marker is added. */
    native?: boolean;
  } = {},
) {
  const headers: Record<string, string> = { ...(init.headers ?? {}) };
  if (init.cookie) headers.cookie = `${COOKIE}=${init.cookie}`;
  if (init.body !== undefined) headers["content-type"] = "application/json";
  const RequestClass = init.native ? globalThis.Request : Request;
  const res = await app.fetch(
    new RequestClass(`${BASE}${path}`, {
      method: init.method ?? "GET",
      headers,
      body: init.body === undefined ? undefined : JSON.stringify(init.body),
    }) as Request,
  );
  const body = await res.text();
  const cookies = res.headers.getSetCookie();
  answers.push({ path, body, cookies });
  let json: any = null;
  try {
    json = JSON.parse(body);
  } catch {}
  return { res, body, json, cookies };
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
  return {
    name: pair.slice(0, separator),
    value: pair.slice(separator + 1),
    attributes,
  };
}

function expectSessionCookieAttributes(header: string) {
  const cookie = parseSetCookie(header);
  expect(cookie.name).toBe(COOKIE);
  expect(cookie.attributes.has("secure")).toBe(true);
  expect(cookie.attributes.has("httponly")).toBe(true);
  expect(cookie.attributes.get("samesite")).toBe("Lax");
  expect(cookie.attributes.get("path")).toBe("/");
  expect(cookie.attributes.has("domain")).toBe(false);
  return cookie;
}

function sessionCookieOf(cookies: string[]): string | undefined {
  return cookies.find((header) => header.startsWith(`${COOKIE}=`));
}

beforeAll(async () => {
  for (const key of Object.keys(process.env)) {
    if (PINNED_PREFIXES.some((prefix) => key.startsWith(prefix))) {
      PINNED_KEYS.push(key);
    }
  }
  for (const key of PINNED_KEYS) {
    savedEnv[key] = process.env[key];
    delete process.env[key];
  }
  const tmp = process.env.TMPDIR || "/tmp";
  stateDir = await mkdtemp(join(tmp, "dk-o5-http-state-"));
  allowedRoot = await mkdtemp(join(tmp, "dk-o5-http-root-"));
  credentialDir = await mkdtemp(join(tmp, "dk-o5-http-cred-"));

  // A key and certificate made in memory for this run (no file is committed).
  const credential = await createTestClientCredential();
  privateKeyPem = credential.privateKeyPem;
  const keyFile = join(credentialDir, "client-key.pem");
  const certFile = join(credentialDir, "client-cert.pem");
  await writeFile(keyFile, credential.privateKeyPem, { mode: 0o600 });
  await writeFile(certFile, credential.certificatePem, { mode: 0o644 });
  // Handed to the validator only; the server's own origin and Cloudflare
  // settings stay unset.
  const oidcEnv = {
    DECKTERM_OIDC_REQUIRED: "1",
    DECKTERM_OIDC_PROFILE: "entra",
    DECKTERM_OIDC_ISSUER: ISSUER,
    DECKTERM_OIDC_TENANT_ID: TENANT,
    DECKTERM_OIDC_CLIENT_ID: CLIENT,
    DECKTERM_OIDC_CLIENT_KEY_FILE: keyFile,
    DECKTERM_OIDC_CLIENT_CERT_FILE: certFile,
    DECKTERM_OIDC_REDIRECT_URI: `${ORIGIN}/auth/callback`,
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

  const serverModule = await import("./server");
  const config = (await serverModule.loadOidcSignInConfig(oidcEnv)) as {
    fingerprint: string;
  } | null;
  if (!config) throw new Error("the OIDC test configuration did not validate");
  fingerprint = config.fingerprint;
  // Built after the configuration is loaded: the app is in OIDC mode.
  app = (serverModule.createWebApp as (options?: unknown) => typeof app)({
    oidcClock: clockNow,
  });
  // Opens the foundation state (and writes the setup token) through a
  // request that reaches the session lookup.
  await send("/api/foundation/status", { cookie: "A".repeat(43) });
  bootstrapToken = (await readFile(join(stateDir, "bootstrap-token"), "utf8")).trim();
});

afterAll(async () => {
  for (const [key, value] of Object.entries(savedEnv)) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
  await Promise.all(
    [stateDir, allowedRoot, credentialDir].map((dir) =>
      rm(dir, { recursive: true, force: true }),
    ),
  );
});

// ── before bootstrap ──────────────────────────────────────────────────────

test("unauthenticated HTML is 302 to /auth/login, API is 401 signin_required, /api/health is 200", async () => {
  const page = await send("/", { headers: { accept: "text/html" } });
  expect(page.res.status).toBe(302);
  expect(page.res.headers.get("location")).toBe("/auth/login");

  const deep = await send("/index.html?view=git", { headers: { accept: "text/html" } });
  expect(deep.res.status).toBe(302);
  expect(deep.res.headers.get("location")).toBe(
    `/auth/login?return_to=${encodeURIComponent("/index.html?view=git")}`,
  );
  // A path that would read as another host is never a return_to.
  const foreign = await send("//evil.example/x");
  expect(foreign.res.status).toBe(302);
  expect(foreign.res.headers.get("location")).toBe("/auth/login");

  for (const path of ["/api/settings", "/api/terminals", "/api/auth/me"]) {
    const api = await send(path);
    expect(api.res.status).toBe(401);
    expect(api.json).toMatchObject({ reason: "signin_required" });
  }
  // An unknown handle is no session either.
  const unknown = await send("/api/settings", { cookie: "B".repeat(43) });
  expect(unknown.res.status).toBe(401);
  expect(unknown.json).toMatchObject({ reason: "signin_required" });

  const health = await send("/api/health");
  expect(health.res.status).toBe(200);
  expect(health.json.status).toBe("ok");
});

test("without a session only a navigation is sent to sign in: a script, a picture or a fetch gets 401 with no redirect and no cookie", async () => {
  const today = await send("/app.js");
  expect(today.res.status).toBe(302);
  const todayLocation = today.res.headers.get("location");
  expect(todayLocation).toBe(`/auth/login?return_to=${encodeURIComponent("/app.js")}`);
  // The request modes a browser sends for anything that is not a navigation
  // (W3C Fetch Metadata Request Headers, section 2.2).
  for (const mode of ["no-cors", "cors", "same-origin", "websocket"]) {
    const answer = await send("/app.js", { headers: { "sec-fetch-mode": mode } });
    expect([mode, answer.res.status]).toEqual([mode, 401]);
    expect([mode, answer.res.headers.get("location")]).toEqual([mode, null]);
    expect([mode, answer.cookies]).toEqual([mode, []]);
    expect([mode, answer.res.headers.get("cache-control")]).toEqual([mode, "no-store"]);
    expect(answer.res.headers.get("content-type")).toStartWith("text/plain");
    expect(answer.body.length).toBeGreaterThan(0);
    expect(answer.body.length).toBeLessThan(100);
  }
  // A navigation, a request without the header (an old browser, a command-line
  // client) and a value that is not one of the known modes: the redirect of
  // today, to the same address.
  const redirected: Array<Record<string, string>> = [
    { "sec-fetch-mode": "navigate" },
    {},
    { "sec-fetch-mode": "made-up" },
    { "sec-fetch-mode": "" },
  ];
  for (const headers of redirected) {
    const answer = await send("/app.js", { headers });
    expect([headers, answer.res.status]).toEqual([headers, 302]);
    expect([headers, answer.res.headers.get("location")]).toEqual([headers, todayLocation]);
    expect(answer.res.headers.get("cache-control")).toBe("no-store");
  }
  // An API path answers the 401 JSON of today in every case.
  for (const mode of [undefined, "navigate", "no-cors", "cors", "same-origin", "websocket", "made-up"]) {
    const answer = await send("/api/settings", { headers: mode === undefined ? {} : { "sec-fetch-mode": mode } });
    expect([mode, answer.res.status]).toEqual([mode, 401]);
    expect([mode, answer.json]).toEqual([mode, { error: "Sign-in required", reason: "signin_required" }]);
    expect(answer.res.headers.get("location")).toBeNull();
  }
  // An open path is served in every case.
  for (const mode of [undefined, "navigate", "no-cors", "cors", "same-origin", "websocket", "made-up"]) {
    const answer = await send("/signin.html", { headers: mode === undefined ? {} : { "sec-fetch-mode": mode } });
    expect([mode, answer.res.status]).toEqual([mode, 200]);
  }
});

test("a forged Cloudflare, tunnel or legacy development actor in OIDC mode makes no actor", async () => {
  // Legacy development actor: the development runtime is set, no header.
  expect((await send("/api/settings")).res.status).toBe(401);
  // A Cloudflare Access token header and identity header.
  const cloudflare = await send("/api/settings", {
    headers: {
      "cf-access-jwt-assertion": "eyJhbGciOiJSUzI1NiJ9.e30.c2ln",
      "cf-access-authenticated-user-email": "someone@example.test",
    },
  });
  expect(cloudflare.res.status).toBe(401);
  // The tunnel identity header, with the tunnel mode set in the environment.
  process.env.DECKTERM_PUBLISH_MODE = "cloudflare-tunnel";
  try {
    const tunnel = await send("/api/settings", {
      headers: { "cf-access-authenticated-user-email": "someone@example.test" },
    });
    expect(tunnel.res.status).toBe(401);
    expect(tunnel.json).toMatchObject({ reason: "signin_required" });

    // With a good session the same headers change nothing: the actor is the
    // session's person.
    const pending = newSession(null, OID_C, { email: "person-c@example.test" });
    // (A waiting session reaches the status answer, not /api/auth/me:
    // review R3, F3.)
    const status = await send("/api/foundation/status", {
      cookie: pending.handle,
      headers: {
        "cf-access-jwt-assertion": "eyJhbGciOiJSUzI1NiJ9.e30.c2ln",
        "cf-access-authenticated-user-email": "someone@example.test",
      },
    });
    expect(status.res.status).toBe(200);
    expect(status.json.auth.actor.email).toBe("person-c@example.test");
  } finally {
    delete process.env.DECKTERM_PUBLISH_MODE;
  }
});

test("pre-bootstrap session is 403 on settings, terminals, files and tasks", async () => {
  const pending = newSession(null, OID_C, { email: "person-c@example.test" });
  const refused: Array<[string, string, unknown?]> = [
    ["GET", "/api/settings"],
    ["PUT", "/api/settings", { key: "files.defaultCwd", value: "/" }],
    ["GET", "/api/terminals"],
    ["POST", "/api/terminals", { cols: 80, rows: 24 }],
    ["GET", `/api/browse?path=${encodeURIComponent(allowedRoot)}`],
    ["GET", "/api/tasks"],
    ["GET", "/api/users"],
  ];
  for (const [method, path, body] of refused) {
    const answer = await send(path, { method, cookie: pending.handle, body });
    expect(answer.res.status).toBe(403);
    expect(answer.json).toMatchObject({ reason: "bootstrap_required" });
  }
  // A page of the app is refused too.
  expect((await send("/", { cookie: pending.handle })).res.status).toBe(403);
  // Only sign-out, the status and bootstrap stay reachable (review R3, F3):
  // /api/auth/me is refused like every other route.
  const me = await send("/api/auth/me", { cookie: pending.handle });
  expect(me.res.status).toBe(403);
  expect(me.json).toMatchObject({ reason: "bootstrap_required" });
  expect((await send("/api/foundation/status", { cookie: pending.handle })).res.status).toBe(200);
  expect(query("SELECT 1 FROM terminal_sessions")).toEqual([]);
});

test("a session of another configuration fingerprint is refused", async () => {
  const foreign = newSession(null, OID_C, { fingerprint: "b".repeat(64) });
  const me = await send("/api/auth/me", { cookie: foreign.handle });
  expect(me.res.status).toBe(401);
  expect(me.json).toMatchObject({ reason: "signin_required" });
  expect((await send("/", { cookie: foreign.handle })).res.status).toBe(302);
});

test("logout without marker is 403", async () => {
  const pending = newSession(null, OID_C);
  const answer = await send("/api/auth/logout", {
    method: "POST",
    cookie: pending.handle,
    native: true,
  });
  expect(answer.res.status).toBe(403);
  expect(sessionRow(pending.session.id).revoked_at).toBeNull();
  expect((await send("/api/foundation/status", { cookie: pending.handle })).res.status).toBe(200);
});

test("old cookie after logout is 401", async () => {
  const pending = newSession(null, OID_C);
  const out = await send("/api/auth/logout", { method: "POST", cookie: pending.handle });
  expect(out.res.status).toBe(200);
  expect(out.json).toEqual({ ok: true });
  logoutSetCookies = out.cookies;
  const cleared = parseSetCookie(sessionCookieOf(out.cookies) ?? "");
  expect(cleared.value).toBe("");
  expect(cleared.attributes.get("max-age")).toBe("0");
  expect(sessionRow(pending.session.id)).toMatchObject({ revoke_reason: "signed_out" });
  expect(
    query("SELECT decision, reason FROM audit_events WHERE action = 'auth.signout' AND resource_id = ?", pending.session.id),
  ).toEqual([{ decision: "allow", reason: "signed_out" }]);

  const again = await send("/api/auth/me", { cookie: pending.handle });
  expect(again.res.status).toBe(401);
  expect(again.json).toMatchObject({ reason: "signin_required" });
  // A second sign-out with the old cookie is refused as well.
  expect(
    (await send("/api/auth/logout", { method: "POST", cookie: pending.handle })).res.status,
  ).toBe(401);
});

test("before bootstrap, wrong setup tokens from one waiting session leave at most five deny rows a minute, then one count row (review of the integrated pass, F5)", async () => {
  const pending = newSession(null, OID_C);
  const denyRows = () =>
    query<{ n: number }>(
      "SELECT count(*) AS n FROM audit_events WHERE action = 'bootstrap.admin.create' AND decision = 'deny'",
    )[0].n;
  const countRows = () =>
    query<{ reason: string; data_json: string }>(
      "SELECT reason, data_json FROM audit_events WHERE action = 'bootstrap.admin.create.suppressed'",
    ).map((row) => [row.reason, JSON.parse(row.data_json)]);
  const wrong = (i: number) =>
    send("/api/bootstrap", {
      method: "POST",
      cookie: pending.handle,
      body: { token: `not-the-setup-token-${i}` },
    });
  const before = denyRows();
  for (let i = 0; i < 40; i++) {
    const answer = await wrong(i);
    // The token check itself is unchanged: every wrong token is refused.
    expect(answer.res.status).toBe(403);
    expect(answer.json).toMatchObject({ error: "Invalid bootstrap token" });
  }
  // Five full rows in the minute (design 5.1), the rest only counted.
  expect(denyRows() - before).toBe(5);
  expect(countRows()).toEqual([]);
  // The first request of the next minute reports what was held back, once.
  offsetMs = MINUTE + 1000;
  try {
    expect((await wrong(40)).res.status).toBe(403);
    expect((await wrong(41)).res.status).toBe(403);
    expect(denyRows() - before).toBe(7);
    expect(countRows()).toEqual([["audit_capped", { suppressed: 35 }]]);
  } finally {
    offsetMs = 0;
  }
  // The setup token is still the one on disk.
  expect((await readFile(join(stateDir, "bootstrap-token"), "utf8")).trim()).toBe(bootstrapToken);
});

// ── bootstrap ─────────────────────────────────────────────────────────────

test("bootstrap through the gate makes the owner and answers with a fresh session cookie while the old cookie is dead", async () => {
  const waiting = newSession(null, OID_A, { email: "person-a@example.test" });
  const someoneElse = newSession(null, OID_B, { email: "person-b@example.test" });
  const answer = await send("/api/bootstrap", {
    method: "POST",
    cookie: waiting.handle,
    body: { token: bootstrapToken },
  });
  expect(answer.res.status).toBe(200);
  expect(answer.json.user.id).toMatch(/^user_[0-9a-f]{12}$/);
  ownerId = answer.json.user.id;
  bootstrapSetCookies = answer.cookies;

  const header = sessionCookieOf(answer.cookies);
  expect(header).toBeDefined();
  const cookie = expectSessionCookieAttributes(header!);
  expect(cookie.value).toMatch(/^[A-Za-z0-9_-]{43}$/);
  expect(cookie.value).not.toBe(waiting.handle);
  handles.push(cookie.value);
  // Never longer than the absolute lifetime of the sign-in it replaces.
  const maxAge = Number(cookie.attributes.get("max-age"));
  expect(maxAge).toBeGreaterThan(0);
  expect(maxAge * 1000).toBeLessThanOrEqual(waiting.session.expiresAt - Date.now() + 1000);

  // The waiting session was rotated, the other one ended; both cookies are dead.
  expect(sessionRow(waiting.session.id)).toMatchObject({ revoke_reason: "rotated" });
  expect(sessionRow(someoneElse.session.id)).toMatchObject({ revoke_reason: "bootstrap_complete" });
  expect((await send("/api/auth/me", { cookie: waiting.handle })).res.status).toBe(401);
  expect((await send("/api/auth/me", { cookie: someoneElse.handle })).res.status).toBe(401);

  // The new cookie is the owner's session, for the same identity.
  const me = await send("/api/auth/me", { cookie: cookie.value });
  expect(me.res.status).toBe(200);
  expect(me.json).toMatchObject({ role: "owner", email: "person-a@example.test" });
  const rows = query<{ user_id: string; subject: string; expires_at: number }>(
    "SELECT user_id, subject, expires_at FROM auth_sessions WHERE revoked_at IS NULL AND user_id IS NOT NULL",
  );
  expect(rows).toEqual([
    { user_id: ownerId, subject: `oid:${OID_A}`, expires_at: waiting.session.expiresAt },
  ]);
  // The owner reaches the app; the session's person is the actor.
  const settings = await send("/api/settings", { cookie: cookie.value });
  expect(settings.res.status).toBe(200);
});

test("cookie is __Host-deckterm_session, Secure, HttpOnly, SameSite=Lax, Path=/, no Domain", () => {
  // Set on the bootstrap answer, cleared on sign-out, with the same attributes.
  const set = expectSessionCookieAttributes(sessionCookieOf(bootstrapSetCookies)!);
  expect(set.value.length).toBe(43);
  const cleared = expectSessionCookieAttributes(sessionCookieOf(logoutSetCookies)!);
  expect(cleared.value).toBe("");
  expect([...set.attributes.keys()].sort()).toEqual([...cleared.attributes.keys()].sort());
  // Sign-out also clears the sign-in-in-progress cookie (design 5.5), and
  // the one of earlier releases.
  for (const name of ["__Host-deckterm_signin", "__Host-deckterm_login"]) {
    const inProgress = logoutSetCookies.find((header) => header.startsWith(name + "="));
    expect(inProgress).toBeDefined();
    expect(parseSetCookie(inProgress!).value).toBe("");
    expect(parseSetCookie(inProgress!).attributes.get("max-age")).toBe("0");
  }
});

// ── after bootstrap ───────────────────────────────────────────────────────

test("request without X-DeckTerm-Active does not move idle_expires_at, with it does", async () => {
  const owner = newSession(ownerId, OID_A);
  const created = sessionRow(owner.session.id);
  offsetMs = 5 * MINUTE;
  try {
    expect((await send("/api/foundation/status", { cookie: owner.handle })).res.status).toBe(200);
    expect(sessionRow(owner.session.id)).toEqual(created);
    // /api/auth/me does not count as activity, even with the header.
    await send("/api/auth/me", { cookie: owner.handle, headers: { "X-DeckTerm-Active": "1" } });
    expect(sessionRow(owner.session.id)).toEqual(created);

    const before = Date.now() + offsetMs;
    expect(
      (
        await send("/api/foundation/status", {
          cookie: owner.handle,
          headers: { "X-DeckTerm-Active": "1" },
        })
      ).res.status,
    ).toBe(200);
    const after = Date.now() + offsetMs;
    const moved = sessionRow(owner.session.id);
    expect(moved.idle_expires_at).toBeGreaterThanOrEqual(before + IDLE_MS);
    expect(moved.idle_expires_at).toBeLessThanOrEqual(after + IDLE_MS);
    expect(moved.last_activity_at).toBeGreaterThanOrEqual(before);
    expect(moved.expires_at).toBe(created.expires_at);
  } finally {
    offsetMs = 0;
  }
});

test("idle and absolute expiry with an injected clock", async () => {
  try {
    // Idle: nothing but polling for the idle time ends the session.
    const idle = newSession(ownerId, OID_A);
    offsetMs = IDLE_MS - MINUTE;
    expect((await send("/api/foundation/status", { cookie: idle.handle })).res.status).toBe(200);
    offsetMs = IDLE_MS + 1000;
    const ended = await send("/api/foundation/status", { cookie: idle.handle });
    expect(ended.res.status).toBe(401);
    expect(ended.json).toMatchObject({ reason: "signin_required" });
    expect((await send("/", { cookie: idle.handle })).res.status).toBe(302);
    // The header cannot bring it back.
    expect(
      (await send("/api/foundation/status", { cookie: idle.handle, headers: { "X-DeckTerm-Active": "1" } }))
        .res.status,
    ).toBe(401);

    // Absolute: real activity every hour keeps it from going idle, but not
    // past twelve hours.
    offsetMs = 0;
    const busy = newSession(ownerId, OID_A);
    for (let hour = 1; hour < 12; hour += 1) {
      offsetMs = hour * 60 * MINUTE;
      const active = await send("/api/foundation/status", {
        cookie: busy.handle,
        headers: { "X-DeckTerm-Active": "1" },
      });
      expect(active.res.status).toBe(200);
    }
    offsetMs = MAX_MS - MINUTE;
    expect(
      (await send("/api/foundation/status", { cookie: busy.handle, headers: { "X-DeckTerm-Active": "1" } }))
        .res.status,
    ).toBe(200);
    offsetMs = MAX_MS + 1000;
    expect(
      (await send("/api/foundation/status", { cookie: busy.handle, headers: { "X-DeckTerm-Active": "1" } }))
        .res.status,
    ).toBe(401);
    expect(sessionRow(busy.session.id).expires_at).toBe(busy.session.expiresAt);
  } finally {
    offsetMs = 0;
  }
});

test("disabling a user revokes all their sessions", async () => {
  process.env.DECKTERM_TRUSTED_TEAM = "1";
  try {
    const owner = newSession(ownerId, OID_A);
    const added = await send("/api/users", {
      method: "POST",
      cookie: owner.handle,
      body: { provider: "oidc", objectId: OID_B, role: "member", email: "person-b@example.test" },
    });
    expect(added.res.status).toBe(200);
    const memberId = added.json.user.id as string;
    const first = newSession(memberId, OID_B);
    const second = newSession(memberId, OID_B);
    expect((await send("/api/auth/me", { cookie: first.handle })).json).toMatchObject({ role: "member" });

    const disabled = await send(`/api/users/${memberId}`, {
      method: "PATCH",
      cookie: owner.handle,
      body: { disabled: true },
    });
    expect(disabled.res.status).toBe(200);
    for (const session of [first, second]) {
      expect(sessionRow(session.session.id)).toMatchObject({ revoke_reason: "user_disabled" });
      expect((await send("/api/auth/me", { cookie: session.handle })).res.status).toBe(401);
    }
    const audit = query<{ reason: string; data_json: string }>(
      "SELECT reason, data_json FROM audit_events WHERE action = 'auth.sessions.revoke' AND resource_id = ?",
      memberId,
    );
    expect(audit.map((row) => [row.reason, JSON.parse(row.data_json)])).toEqual([
      ["user_disabled", { sessionsRevoked: 2 }],
    ]);
    // The owner's own session is untouched.
    expect(sessionRow(owner.session.id).revoked_at).toBeNull();

    // Enabling the person again brings no old session back.
    const enabled = await send(`/api/users/${memberId}`, {
      method: "PATCH",
      cookie: owner.handle,
      body: { disabled: false },
    });
    expect(enabled.res.status).toBe(200);
    expect((await send("/api/auth/me", { cookie: first.handle })).res.status).toBe(401);
  } finally {
    delete process.env.DECKTERM_TRUSTED_TEAM;
  }
});

test("the revoke row of a disable names the administrator who disabled the person (review of the integrated pass, F4)", async () => {
  process.env.DECKTERM_TRUSTED_TEAM = "1";
  try {
    const owner = newSession(ownerId, OID_A);
    const added = await send("/api/users", {
      method: "POST",
      cookie: owner.handle,
      body: { provider: "oidc", objectId: OID_D, role: "member", email: "person-d@example.test" },
    });
    expect(added.res.status).toBe(200);
    const memberId = added.json.user.id as string;
    newSession(memberId, OID_D);
    const disabled = await send(`/api/users/${memberId}`, {
      method: "PATCH",
      cookie: owner.handle,
      body: { disabled: true },
    });
    expect(disabled.res.status).toBe(200);
    expect(
      query(
        "SELECT actor_user_id, reason FROM audit_events WHERE action = 'auth.sessions.revoke' AND resource_id = ?",
        memberId,
      ),
    ).toEqual([{ actor_user_id: ownerId, reason: "user_disabled" }]);
  } finally {
    delete process.env.DECKTERM_TRUSTED_TEAM;
  }
});

test("audit data of the people routes holds a fixed vocabulary, never the request's raw role or disabled value (review round 2)", async () => {
  const owner = newSession(ownerId, OID_A);
  const raw = { injected: "x".repeat(40) };
  const created = await send("/api/users", {
    method: "POST",
    cookie: owner.handle,
    body: { provider: "oidc", objectId: "not-a-guid", role: raw },
  });
  expect([400, 409]).toContain(created.res.status);
  const updated = await send(`/api/users/${ownerId}`, {
    method: "PATCH",
    cookie: owner.handle,
    body: { role: raw, disabled: raw },
  });
  expect(updated.res.status).toBe(400);
  const rows = query<{ action: string; data_json: string }>(
    "SELECT action, data_json FROM audit_events WHERE action IN ('users.create', 'users.update') AND decision = 'deny' ORDER BY created_at DESC, rowid DESC LIMIT 2",
  );
  expect(rows.map((row) => row.action).sort()).toEqual(["users.create", "users.update"]);
  for (const row of rows) {
    expect(row.data_json).not.toContain("injected");
    expect(JSON.parse(row.data_json).role).toBe("invalid");
  }
  expect(JSON.parse(rows.find((row) => row.action === "users.update")!.data_json).disabled).toBe("invalid");
});

test("Setup doctor with company sign-in: a member's call opens no key or certificate file and no line names a sign-in file; the owner's still says what is wrong (review of the integrated pass, F3)", async () => {
  const doctorDir = await mkdtemp(join(process.env.TMPDIR || "/tmp", "dk-o5-http-doctor-"));
  process.env.DECKTERM_TRUSTED_TEAM = "1";
  const lstat = spyOn(nodeOidcFileAccess, "lstat");
  const open = spyOn(nodeOidcFileAccess, "openNoFollow");
  try {
    const owner = newSession(ownerId, OID_A);
    const added = await send("/api/users", {
      method: "POST",
      cookie: owner.handle,
      body: { provider: "oidc", objectId: OID_E, role: "member", email: "person-e@example.test" },
    });
    expect(added.res.status).toBe(200);
    const member = newSession(added.json.user.id as string, OID_E);
    // The settings file switches company sign-in on with key and certificate
    // files that are not there, so a fresh check names both.
    const keyOnFile = join(doctorDir, "settings-sign-in-key.pem");
    const certOnFile = join(doctorDir, "settings-sign-in-cert.pem");
    const settings = join(doctorDir, "settings.env");
    await writeFile(
      settings,
      [
        "DECKTERM_PUBLISH_MODE=nginx",
        `TRUSTED_ORIGINS=${ORIGIN}`,
        "DECKTERM_OIDC_REQUIRED=1",
        "DECKTERM_OIDC_PROFILE=entra",
        `DECKTERM_OIDC_ISSUER=${ISSUER}`,
        `DECKTERM_OIDC_TENANT_ID=${TENANT}`,
        `DECKTERM_OIDC_CLIENT_ID=${CLIENT}`,
        `DECKTERM_OIDC_REDIRECT_URI=${ORIGIN}/auth/callback`,
        `DECKTERM_OIDC_CLIENT_KEY_FILE=${keyOnFile}`,
        `DECKTERM_OIDC_CLIENT_CERT_FILE=${certOnFile}`,
        "",
      ].join("\n"),
    );
    const script = join(doctorDir, "doctor.sh");
    await writeFile(script, "#!/usr/bin/env bash\necho 'DeckTerm doctor'\n", { mode: 0o755 });
    process.env.DECKTERM_DOCTOR_SCRIPT = script;
    process.env.DECKTERM_DOCTOR_ENV = settings;
    process.env.DECKTERM_DOCTOR_LIFECYCLE = "0";
    const signInFiles = [
      keyOnFile,
      certOnFile,
      join(credentialDir, "client-key.pem"),
      join(credentialDir, "client-cert.pem"),
    ];

    // A member: what start-up established, and no file opened.
    const asMember = await send("/api/onboarding/doctor", { cookie: member.handle });
    expect(asMember.res.status).toBe(200);
    expect(lstat).not.toHaveBeenCalled();
    expect(open).not.toHaveBeenCalled();
    const memberLines = (asMember.json.checks as Array<{ message: string }>).map((c) => c.message);
    expect(memberLines).toContain(
      "company sign-in settings are complete, and the certificate belongs to the private key",
    );
    for (const path of signInFiles) {
      for (const line of memberLines) expect(line.includes(path)).toBe(false);
      expect(asMember.body.includes(path)).toBe(false);
    }

    // The owner may see everything in Setup: the settings on file are
    // checked afresh, and the check says what is wrong with them.
    const asOwner = await send("/api/onboarding/doctor", { cookie: owner.handle });
    expect(asOwner.res.status).toBe(200);
    expect(lstat).toHaveBeenCalled();
    const failed = (asOwner.json.checks as Array<{ status: string; message: string }>)
      .filter((c) => c.status === "failed")
      .map((c) => c.message);
    for (const name of ["DECKTERM_OIDC_CLIENT_KEY_FILE", "DECKTERM_OIDC_CLIENT_CERT_FILE"]) {
      expect(failed.some((message) => message.startsWith(`${name}: `))).toBe(true);
    }
  } finally {
    lstat.mockRestore();
    open.mockRestore();
    delete process.env.DECKTERM_TRUSTED_TEAM;
    delete process.env.DECKTERM_DOCTOR_SCRIPT;
    delete process.env.DECKTERM_DOCTOR_ENV;
    delete process.env.DECKTERM_DOCTOR_LIFECYCLE;
    await rm(doctorDir, { recursive: true, force: true });
  }
});

test("every /auth/* and /api/auth/* response has Cache-Control: no-store and Referrer-Policy: no-referrer", async () => {
  const owner = newSession(ownerId, OID_A);
  const responses = [
    await send("/api/auth/me", { cookie: owner.handle }),
    await send("/api/auth/me"),
    await send("/api/auth/me", { cookie: "C".repeat(43) }),
    await send("/api/auth/unknown", { cookie: owner.handle }),
    await send("/auth/login"),
    await send("/auth/callback?code=abc&state=def"),
    await send("/api/auth/logout", { method: "POST", cookie: owner.handle, native: true }),
    await send("/api/auth/logout", { method: "POST", cookie: owner.handle }),
    await send("/api/auth/logout", { method: "POST", cookie: owner.handle }),
  ];
  expect(responses.map((answer) => answer.res.status)).toEqual([
    200, 401, 401, 404, 404, 404, 403, 200, 401,
  ]);
  for (const { res } of responses) {
    expect(res.headers.get("cache-control")).toBe("no-store");
    expect(res.headers.get("referrer-policy")).toBe("no-referrer");
  }
  // Other paths keep the global policy.
  expect((await send("/api/health")).res.headers.get("referrer-policy")).toBe("same-origin");
});

test("start-up ends sessions and sign-ins in progress of another configuration", async () => {
  const { revokeSessionsOfOtherConfigurations } = await import("./services/oidc-routes");
  const current = newSession(ownerId, OID_A);
  const foreign = newSession(ownerId, OID_A, { fingerprint: "c".repeat(64) });
  const db = openDb();
  try {
    // Rows of sign-ins in progress as earlier releases wrote them (nothing
    // writes that table now): one of this configuration, one of another.
    const oldSigninRow = (hash: string, rowFingerprint: string) =>
      db
        .query(
          `INSERT INTO oidc_login_transactions
            (handle_hash, state, nonce, code_verifier, return_to, config_fingerprint, created_at, expires_at)
           VALUES (?, 's', 'n', 'v', NULL, ?, ?, ?)`,
        )
        .run(hash, rowFingerprint, Date.now(), Date.now() + 10 * 60 * 1000);
    oldSigninRow("k".repeat(64), fingerprint);
    oldSigninRow("d".repeat(64), "c".repeat(64));
    const result = revokeSessionsOfOtherConfigurations(db, { fingerprint, now: new Date() });
    expect(result).toEqual({ sessionsRevoked: 1, loginTransactionsDeleted: 1 });
  } finally {
    db.close();
  }
  expect(sessionRow(foreign.session.id)).toMatchObject({ revoke_reason: "config_changed" });
  expect(sessionRow(current.session.id).revoked_at).toBeNull();
  expect((await send("/api/auth/me", { cookie: current.handle })).res.status).toBe(200);
  expect(query("SELECT count(*) AS n FROM oidc_login_transactions")).toEqual([{ n: 1 }]);
  expect(
    query<{ reason: string; data_json: string }>(
      "SELECT reason, data_json FROM audit_events WHERE action = 'auth.sessions.revoke' AND resource_type = 'auth_session'",
    ).map((row) => [row.reason, JSON.parse(row.data_json)]),
  ).toEqual([["config_changed", { sessionsRevoked: 1, loginTransactionsDeleted: 1 }]]);
});

test("no token, code or key material in any response body, cookie or audit row", async () => {
  // /api/auth/me names the person and the expiry, nothing else.
  const owner = newSession(ownerId, OID_A);
  const me = await send("/api/auth/me", { cookie: owner.handle });
  expect(Object.keys(me.json).sort()).toEqual(
    ["displayName", "email", "expiresAt", "idleExpiresAt", "role"].sort(),
  );

  const keyBody = privateKeyPem
    .split("\n")
    .filter((line) => line && !line.startsWith("-----"))
    .join("");
  const secrets = [
    ...handles,
    bootstrapToken,
    fingerprint,
    keyBody.slice(0, 40),
    "PRIVATE KEY",
  ];
  const sessionIds = query<{ id: string }>("SELECT id FROM auth_sessions").map((row) => row.id);
  expect(answers.length).toBeGreaterThan(20);
  for (const answer of answers) {
    for (const secret of [...secrets, ...sessionIds]) {
      expect(answer.body.includes(secret)).toBe(false);
    }
    for (const header of answer.cookies) {
      // A Set-Cookie carries only a fresh handle or nothing.
      const cookie = parseSetCookie(header);
      expect(cookie.value === "" || /^[A-Za-z0-9_-]{43}$/.test(cookie.value)).toBe(true);
      for (const secret of [bootstrapToken, fingerprint, keyBody.slice(0, 40)]) {
        expect(header.includes(secret)).toBe(false);
      }
    }
  }
  const audit = query<Record<string, unknown>>("SELECT * FROM audit_events");
  expect(audit.length).toBeGreaterThan(0);
  const auditText = JSON.stringify(audit);
  for (const secret of secrets) {
    expect(auditText.includes(secret)).toBe(false);
  }
});
