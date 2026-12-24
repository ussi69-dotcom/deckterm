import { afterAll, beforeAll, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { createSession } from "./services/auth-sessions";
import { SOCKET_SESSION_SWEEP_MS } from "./services/oidc-socket-sessions";
import { validateOidcConfig } from "./services/oidc-config";
import { createTestClientCredential } from "./oidc-test-issuer";

// Company sign-in, slice O6 (design 5.3, 5.4 and 5.5; invariants I6, I7, I9):
// in OIDC mode a terminal WebSocket exists only for a good sign-in session.
// The session is checked at the upgrade, right after the socket is registered
// and before every message; when it ends the socket closes with 4401 and the
// terminal keeps running (a closed socket is a detach). The timers, the
// in-memory state and the touch are covered in
// backend/services/oidc-socket-sessions.test.ts with a clock the tests move;
// here a real server, real sockets and real raw terminals show the wiring.
//
// Foundation state is a module-level singleton in server.ts, so this file runs
// as its own chained `bun test` call, and its tests run in order. It pins
// every variable it depends on: the parent shell and the repository's .env
// must not leak in.

const TENANT = "0a1b2c3d-0000-4000-8000-00000000c0de";
const CLIENT = "6a1b2c3d-0000-4000-8000-000000000001";
const ORIGIN = "https://deckterm.example.test";
const ISSUER = `https://login.microsoftonline.com/${TENANT}/v2.0`;
const OID_OWNER = "1111aaaa-2222-4333-8444-55555555cafe";
const OID_ADMIN = "66666666-7777-4888-8999-aaaaaaaaaaaa";
const COOKIE = "__Host-deckterm_session";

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
  "DECKTERM_PREFLIGHT",
  "TRUSTED_ORIGINS",
  "TMUX_BACKEND",
  "SHELL",
];
const savedEnv: Record<string, string | undefined> = {};

let stateDir: string;
let allowedRoot: string;
let credentialDir: string;
let fingerprint: string;
let server: { port?: number; stop: (force?: boolean) => unknown };
let base = "";
let ownerId = "";
let ownerHandle = "";
let terminalId = "";
/** When the server's 60-second sweep of ended sessions runs first. A socket that
 *  closes before it was not closed by the sweep. */
let firstSweepAt = 0;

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

/** A session as the sign-in callback makes it (slice O5). */
function signIn(
  userId: string | null,
  oid: string,
  opts: { maxLifetimeMs?: number } = {},
): { id: string; handle: string } {
  const db = openDb();
  try {
    const created = createSession(db, {
      userId,
      identity: { provider: "oidc", issuer: ISSUER, subject: `oid:${oid}` },
      email: `${oid.slice(0, 4)}@example.test`,
      fingerprint,
      now: new Date(),
      maxLifetimeMs: opts.maxLifetimeMs,
    });
    if (!created.ok) throw new Error(`session refused: ${created.reason}`);
    return { id: created.session.id, handle: created.handle };
  } finally {
    db.close();
  }
}

async function api(
  path: string,
  handle: string | null,
  init: { method?: string; body?: unknown } = {},
) {
  const headers: Record<string, string> = {
    Origin: ORIGIN,
    "X-DeckTerm-Request": "1",
  };
  if (handle) headers.cookie = `${COOKIE}=${handle}`;
  if (init.body !== undefined) headers["content-type"] = "application/json";
  const res = await fetch(`${base}${path}`, {
    method: init.method ?? "GET",
    headers,
    body: init.body === undefined ? undefined : JSON.stringify(init.body),
  });
  const text = await res.text();
  let json: any = null;
  try {
    json = JSON.parse(text);
  } catch {}
  return { res, text, json };
}

/** An upgrade attempt that the server refuses before upgrading. */
async function refusedUpgrade(id: string, headers: Record<string, string>) {
  const res = await fetch(`${base}/ws/terminals/${id}`, {
    headers: { Upgrade: "websocket", Connection: "Upgrade", ...headers },
  });
  return { status: res.status, text: await res.text() };
}

type OpenSocket = {
  ws: WebSocket;
  output: () => string;
  closed: Promise<{ code: number; reason: string; at: number }>;
};

/** A real terminal WebSocket with the session cookie, opened. */
async function openSocket(id: string, handle: string): Promise<OpenSocket> {
  const ws = new WebSocket(`ws://127.0.0.1:${server.port}/ws/terminals/${id}`, {
    headers: { Origin: ORIGIN, Cookie: `${COOKIE}=${handle}` },
  } as any);
  ws.binaryType = "arraybuffer";
  let text = "";
  const decoder = new TextDecoder();
  ws.addEventListener("message", (event) => {
    const data = (event as MessageEvent).data;
    text += typeof data === "string" ? data : decoder.decode(data as ArrayBuffer);
  });
  const closed = new Promise<{ code: number; reason: string; at: number }>(
    (resolve) =>
      ws.addEventListener("close", (event) =>
        resolve({
          code: (event as CloseEvent).code,
          reason: (event as CloseEvent).reason,
          at: Date.now(),
        }),
      ),
  );
  await new Promise<void>((resolve, reject) => {
    ws.addEventListener("open", () => resolve());
    ws.addEventListener("error", () => reject(new Error("socket did not open")));
  });
  return { ws, output: () => text, closed };
}

async function waitFor(check: () => boolean, what: string, ms = 5000) {
  const deadline = Date.now() + ms;
  while (!check()) {
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${what}`);
    await Bun.sleep(20);
  }
}

function type(socket: OpenSocket, text: string) {
  socket.ws.send(JSON.stringify({ type: "input", data: text }));
}

/** Asks for the replay that a socket after the terminal's first one waits for.
 *  Output reaches the socket once it is done. */
async function resume(socket: OpenSocket) {
  socket.ws.send(JSON.stringify({ type: "resume-ready" }));
  await waitFor(() => socket.output().includes('"phase":"ready"'), "the replay");
}

async function createTerminal(handle: string): Promise<string> {
  const created = await api("/api/terminals", handle, {
    method: "POST",
    body: { cwd: allowedRoot, cols: 80, rows: 24 },
  });
  expect(created.res.status).toBe(200);
  return created.json.id as string;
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
  stateDir = await mkdtemp(join(tmp, "dk-o6-ws-state-"));
  allowedRoot = await mkdtemp(join(tmp, "dk-o6-ws-root-"));
  credentialDir = await mkdtemp(join(tmp, "dk-o6-ws-cred-"));

  // A key and certificate made in memory for this run (no file is committed).
  const credential = await createTestClientCredential();
  const keyFile = join(credentialDir, "client-key.pem");
  const certFile = join(credentialDir, "client-cert.pem");
  await writeFile(keyFile, credential.privateKeyPem, { mode: 0o600 });
  await writeFile(certFile, credential.certificatePem, { mode: 0o644 });

  Object.assign(process.env, {
    DECKTERM_STATE_DIR: stateDir,
    ALLOWED_FILE_ROOTS: allowedRoot,
    // The development runtime would make the legacy development actor
    // available; in OIDC mode it must not count.
    DECKTERM_RUNTIME_ENV: "development",
    DECKTERM_PUBLISH_MODE: "nginx",
    DECKTERM_OS_ISOLATION: "0",
    DECKTERM_PREFLIGHT: "0",
    TRUSTED_ORIGINS: ORIGIN,
    TMUX_BACKEND: "0",
    SHELL: "/bin/bash",
    DECKTERM_OIDC_REQUIRED: "1",
    DECKTERM_OIDC_PROFILE: "entra",
    DECKTERM_OIDC_ISSUER: ISSUER,
    DECKTERM_OIDC_TENANT_ID: TENANT,
    DECKTERM_OIDC_CLIENT_ID: CLIENT,
    DECKTERM_OIDC_CLIENT_KEY_FILE: keyFile,
    DECKTERM_OIDC_CLIENT_CERT_FILE: certFile,
    DECKTERM_OIDC_REDIRECT_URI: `${ORIGIN}/auth/callback`,
  });
  const config = (await validateOidcConfig(process.env)).config;
  if (!config) throw new Error("the OIDC test configuration did not validate");
  fingerprint = config.fingerprint;

  const serverModule = await import("./server");
  firstSweepAt = Date.now() + SOCKET_SESSION_SWEEP_MS;
  server = (await serverModule.startWebServer("127.0.0.1", 0)) as typeof server;
  base = `http://127.0.0.1:${server.port}`;
});

afterAll(async () => {
  try {
    server?.stop(true);
  } catch {}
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

test("a waiting session (before the first owner) gets no terminal socket", async () => {
  const waiting = signIn(null, OID_OWNER);
  const refused = await refusedUpgrade("missing", {
    Origin: ORIGIN,
    cookie: `${COOKIE}=${waiting.handle}`,
  });
  expect(refused).toEqual({ status: 403, text: "bootstrap_required" });

  // The owner is made through that waiting session (slice O5).
  const token = (await readFile(join(stateDir, "bootstrap-token"), "utf8")).trim();
  const bootstrap = await api("/api/bootstrap", waiting.handle, {
    method: "POST",
    body: { token },
  });
  expect(bootstrap.res.status).toBe(200);
  ownerId = bootstrap.json.user.id;
  const header = bootstrap.res.headers
    .getSetCookie()
    .find((value) => value.startsWith(`${COOKIE}=`));
  ownerHandle = (header ?? "").split(";")[0].slice(COOKIE.length + 1);
  expect(ownerHandle).toMatch(/^[A-Za-z0-9_-]{43}$/);
});

test("the upgrade needs the session cookie; with it the socket opens and input reaches the terminal", async () => {
  terminalId = await createTerminal(ownerHandle);
  // No cookie, an unknown handle, an old (revoked) waiting handle: plain 401.
  for (const headers of [
    { Origin: ORIGIN },
    { Origin: ORIGIN, cookie: `${COOKIE}=${"A".repeat(43)}` },
  ] as Record<string, string>[]) {
    expect(await refusedUpgrade(terminalId, headers)).toEqual({
      status: 401,
      text: "signin_required",
    });
  }
  const socket = await openSocket(terminalId, ownerHandle);
  type(socket, "echo o6-$((6*7))\r");
  await waitFor(() => socket.output().includes("o6-42"), "the echo");
  socket.ws.close();
  await socket.closed;
});

// The next two tests have limits of their own, well above the waits in them: a
// slow machine makes them slower, not red. With the tests before them they still
// end before the first sweep.
test("sign-out closes the session's sockets with 4401 without waiting for a sweep; the terminal keeps running and re-attaches after signing in again", async () => {
  const socket = await openSocket(terminalId, ownerHandle);
  await resume(socket);
  // A program that answers each line with the number of lines it has read.
  type(
    socket,
    'n=0; echo ready-$((6*7)); while read -r line && [ "$line" != stop ]; do n=$((n+1)); echo "answer-$n:$line"; done; echo stopped-$((6*7))\r',
  );
  await waitFor(() => socket.output().includes("ready-42"), "the program's start");
  type(socket, "one\r");
  await waitFor(() => socket.output().includes("answer-1:one"), "the first answer");

  const logout = await api("/api/auth/logout", ownerHandle, { method: "POST" });
  expect(logout.res.status).toBe(200);
  const closed = await socket.closed;
  expect(closed.code).toBe(4401);
  expect(closed.reason).toBe("session_ended");
  expect(closed.at).toBeLessThan(firstSweepAt);

  // The ended session opens nothing any more.
  expect(
    await refusedUpgrade(terminalId, {
      Origin: ORIGIN,
      cookie: `${COOKIE}=${ownerHandle}`,
    }),
  ).toEqual({ status: 401, text: "signin_required" });

  // Signed in again: the same terminal, its program still running. Only the
  // program that read the first line calls the next one the second.
  ownerHandle = signIn(ownerId, OID_OWNER).handle;
  const listed = await api("/api/terminals", ownerHandle);
  expect(listed.res.status).toBe(200);
  expect(JSON.stringify(listed.json)).toContain(terminalId);
  const again = await openSocket(terminalId, ownerHandle);
  await resume(again);
  type(again, "two\r");
  await waitFor(() => again.output().includes("answer-2:two"), "the second answer");
  type(again, "stop\r");
  await waitFor(() => again.output().includes("stopped-42"), "the program's end");
  again.ws.close();
  await again.closed;
}, 30_000);

test("the session's timer closes its socket at the absolute expiry, without the sweep", async () => {
  // The socket has to open while the session lives. Where that takes longer, the
  // next session lives longer.
  let socket: OpenSocket | null = null;
  let expiresAt = 0;
  for (const maxLifetimeMs of [1500, 3000, 6000]) {
    const short = signIn(ownerId, OID_OWNER, { maxLifetimeMs });
    expiresAt = (
      query<{ expires_at: number }>(
        "SELECT expires_at FROM auth_sessions WHERE id = ?",
        short.id,
      )[0]
    ).expires_at;
    const opened = await openSocket(terminalId, short.handle).catch(() => null);
    if (opened && Date.now() < expiresAt) {
      socket = opened;
      break;
    }
  }
  if (!socket) throw new Error("no socket opened while its session lived");
  const closed = await socket.closed;
  expect(closed.code).toBe(4401);
  expect(closed.reason).toBe("session_ended");
  expect(closed.at).toBeGreaterThanOrEqual(expiresAt);
  expect(closed.at).toBeLessThan(firstSweepAt);
  // A detach: the terminal is still there.
  const listed = await api("/api/terminals", ownerHandle);
  expect(JSON.stringify(listed.json)).toContain(terminalId);
}, 15_000);

test("disable kills terminals and closes sockets", async () => {
  process.env.DECKTERM_TRUSTED_TEAM = "1";
  let adminId = "";
  try {
    const added = await api("/api/users", ownerHandle, {
      method: "POST",
      body: { provider: "oidc", role: "admin", objectId: OID_ADMIN },
    });
    expect(added.res.status).toBe(200);
    adminId = added.json.user.id;
  } finally {
    delete process.env.DECKTERM_TRUSTED_TEAM;
  }
  const admin = signIn(adminId, OID_ADMIN);
  const adminTerminal = await createTerminal(admin.handle);
  const own = await openSocket(adminTerminal, admin.handle);
  // A second sign-in of the same person (another browser).
  const otherBrowser = await openSocket(
    adminTerminal,
    signIn(adminId, OID_ADMIN).handle,
  );
  // The owner's own socket on that terminal stays open.
  const ownerSocket = await openSocket(terminalId, ownerHandle);

  const disabledAt = Date.now();
  const disabled = await api(`/api/users/${adminId}`, ownerHandle, {
    method: "PATCH",
    body: { disabled: true },
  });
  expect(disabled.res.status).toBe(200);
  for (const socket of [own, otherBrowser]) {
    const closed = await socket.closed;
    expect(closed.code).toBe(4401);
    expect(closed.reason).toBe("session_ended");
    expect(closed.at - disabledAt).toBeLessThan(1000);
  }
  // Their session is revoked and their own terminal ended (unchanged rule).
  expect(
    query<{ revoke_reason: string }>(
      "SELECT revoke_reason FROM auth_sessions WHERE id = ?",
      admin.id,
    )[0].revoke_reason,
  ).toBe("user_disabled");
  const listed = await api("/api/terminals", ownerHandle);
  expect(JSON.stringify(listed.json)).not.toContain(adminTerminal);
  expect(JSON.stringify(listed.json)).toContain(terminalId);
  // The owner's socket was not touched: it still answers.
  ownerSocket.ws.send(JSON.stringify({ type: "ping" }));
  await waitFor(() => ownerSocket.output().includes('"pong"'), "the owner's pong");
  expect(ownerSocket.ws.readyState).toBe(WebSocket.OPEN);
  ownerSocket.ws.close();
  await ownerSocket.closed;
});

// Review round 2 (P1-2): at the server, only input that delivers at least one
// character moves the session's idle time; an input whose data is not text is
// dropped. The session starts five minutes back, so the once-a-minute touch
// is due at the first real input.
test("only input that delivers at least one character extends the session's idle time", async () => {
  const db = openDb();
  let session: { id: string; handle: string };
  try {
    const created = createSession(db, {
      userId: ownerId,
      identity: { provider: "oidc", issuer: ISSUER, subject: `oid:${OID_OWNER}` },
      fingerprint,
      now: new Date(Date.now() - 5 * 60 * 1000),
    });
    if (!created.ok) throw new Error(`session refused: ${created.reason}`);
    session = { id: created.session.id, handle: created.handle };
  } finally {
    db.close();
  }
  const lastActivity = () =>
    query<{ last_activity_at: number }>(
      "SELECT last_activity_at FROM auth_sessions WHERE id = ?",
      session.id,
    )[0].last_activity_at;
  const before = lastActivity();
  const socket = await openSocket(terminalId, session.handle);
  for (const message of [
    { type: "input", data: "" },
    { type: "input", data: 5 },
    { type: "input", data: { text: "x" } },
    { type: "input" },
  ]) {
    socket.ws.send(JSON.stringify(message));
  }
  // A ping after them: its pong proves the messages above were handled.
  socket.ws.send(JSON.stringify({ type: "ping" }));
  await waitFor(() => socket.output().includes('"pong"'), "the pong");
  expect(lastActivity()).toBe(before);
  type(socket, "\r");
  await waitFor(() => lastActivity() > before, "the touch of a real key");
  socket.ws.close();
  await socket.closed;
});

/** Makes the next matching statement fail inside the server's database. */
function failingTrigger(name: string, sql: string): () => void {
  const db = openDb();
  try {
    db.exec(`CREATE TRIGGER ${name} ${sql}`);
  } finally {
    db.close();
  }
  return () => {
    const cleanup = openDb();
    try {
      cleanup.exec(`DROP TRIGGER IF EXISTS ${name}`);
    } finally {
      cleanup.close();
    }
  };
}

function closedWithin(socket: OpenSocket, ms: number) {
  return Promise.race([
    socket.closed,
    Bun.sleep(ms).then(() => null),
  ]);
}

// Review round 2 (P2-1): the person's sockets close first, and a failing
// sign-in revoke does not stop the terminal kill; the request still fails.
test("a disable whose sign-in revoke fails still closes the person's sockets with 4401, ends their terminals and reports the failure", async () => {
  const OID_SECOND = "77777777-8888-4999-8aaa-bbbbbbbbbbbb";
  process.env.DECKTERM_TRUSTED_TEAM = "1";
  let adminId = "";
  try {
    const added = await api("/api/users", ownerHandle, {
      method: "POST",
      body: { provider: "oidc", role: "admin", objectId: OID_SECOND },
    });
    expect(added.res.status).toBe(200);
    adminId = added.json.user.id;
  } finally {
    delete process.env.DECKTERM_TRUSTED_TEAM;
  }
  const admin = signIn(adminId, OID_SECOND);
  const adminTerminal = await createTerminal(admin.handle);
  const socket = await openSocket(adminTerminal, admin.handle);
  const restore = failingTrigger(
    "test_fail_disable_revoke",
    "BEFORE UPDATE ON auth_sessions WHEN NEW.revoke_reason = 'user_disabled' BEGIN SELECT RAISE(ABORT, 'test: the sign-in revoke fails'); END",
  );
  try {
    const disabled = await api(`/api/users/${adminId}`, ownerHandle, {
      method: "PATCH",
      body: { disabled: true },
    });
    expect(disabled.res.status).toBe(500);
    const closed = await closedWithin(socket, 2000);
    expect(closed?.code).toBe(4401);
    expect(closed?.reason).toBe("session_ended");
    const listed = await api("/api/terminals", ownerHandle);
    expect(JSON.stringify(listed.json)).not.toContain(adminTerminal);
    // The revoke did not commit, but the person is disabled: no request passes.
    expect(
      query<{ revoked_at: number | null }>(
        "SELECT revoked_at FROM auth_sessions WHERE id = ?",
        admin.id,
      )[0].revoked_at,
    ).toBeNull();
    expect((await api("/api/auth/me", admin.handle)).res.status).toBe(401);
  } finally {
    restore();
  }
});

// Review round 2, re-check: a sign-in session that outlived a disable (its
// revoke failed, or the server stopped between the disable and the revoke)
// must not come back when the person is enabled again.
test("enabling a person again ends the sign-in sessions left from before the disable, with the revoke row", async () => {
  const OID_THIRD = "88888888-9999-4aaa-8bbb-cccccccccccc";
  process.env.DECKTERM_TRUSTED_TEAM = "1";
  try {
    const added = await api("/api/users", ownerHandle, {
      method: "POST",
      body: { provider: "oidc", role: "member", objectId: OID_THIRD },
    });
    expect(added.res.status).toBe(200);
    const memberId = added.json.user.id as string;
    const member = signIn(memberId, OID_THIRD);
    expect((await api("/api/auth/me", member.handle)).res.status).toBe(200);
    const restore = failingTrigger(
      "test_fail_disable_revoke_reenable",
      "BEFORE UPDATE ON auth_sessions WHEN NEW.revoke_reason = 'user_disabled' BEGIN SELECT RAISE(ABORT, 'test: the sign-in revoke fails'); END",
    );
    try {
      const disabled = await api(`/api/users/${memberId}`, ownerHandle, {
        method: "PATCH",
        body: { disabled: true },
      });
      expect(disabled.res.status).toBe(500);
    } finally {
      restore();
    }
    const revokedAt = () =>
      query<{ revoked_at: number | null }>(
        "SELECT revoked_at FROM auth_sessions WHERE id = ?",
        member.id,
      )[0].revoked_at;
    // Disabled, and the session row was left as it was.
    expect(revokedAt()).toBeNull();
    expect((await api("/api/auth/me", member.handle)).res.status).toBe(401);

    const enabled = await api(`/api/users/${memberId}`, ownerHandle, {
      method: "PATCH",
      body: { disabled: false },
    });
    expect(enabled.res.status).toBe(200);
    expect(enabled.json.user.disabled).toBe(false);
    expect(revokedAt()).not.toBeNull();
    expect((await api("/api/auth/me", member.handle)).res.status).toBe(401);
    expect(
      query(
        "SELECT actor_user_id, reason FROM audit_events WHERE action = 'auth.sessions.revoke' AND resource_id = ?",
        memberId,
      ),
    ).toEqual([{ actor_user_id: ownerId, reason: "user_disabled" }]);
    // A new sign-in of the enabled person works.
    const again = signIn(memberId, OID_THIRD);
    expect((await api("/api/auth/me", again.handle)).res.status).toBe(200);
  } finally {
    delete process.env.DECKTERM_TRUSTED_TEAM;
  }
});

// Review round 2 (P2-2): the sign-out and its audit row are one transaction;
// the sockets close whatever the database does.
test("a sign-out whose audit row cannot be written answers 500, leaves the session as it was and still closes its sockets with 4401", async () => {
  const session = signIn(ownerId, OID_OWNER);
  const socket = await openSocket(terminalId, session.handle);
  const restore = failingTrigger(
    "test_fail_signout_audit",
    "BEFORE INSERT ON audit_events WHEN NEW.action = 'auth.signout' BEGIN SELECT RAISE(ABORT, 'test: the audit row fails'); END",
  );
  try {
    const out = await api("/api/auth/logout", session.handle, { method: "POST" });
    expect(out.res.status).toBe(500);
    const closed = await closedWithin(socket, 2000);
    expect(closed?.code).toBe(4401);
    expect(
      query<{ revoked_at: number | null }>(
        "SELECT revoked_at FROM auth_sessions WHERE id = ?",
        session.id,
      )[0].revoked_at,
    ).toBeNull();
    expect(
      query("SELECT 1 FROM audit_events WHERE action = 'auth.signout' AND resource_id = ?", session.id),
    ).toEqual([]);
  } finally {
    restore();
  }
  // Nothing changed for the session: it is still good.
  expect((await api("/api/auth/me", session.handle)).res.status).toBe(200);
});


// M8b fix round 2: the Setup gate (requireOnboardingAdmin) finds the person
// the way every other gate does, through the resolved person
// (resolveCanonicalOwnerId), so a person added in Settings, Users, whose
// person id is not their login's id, is judged by their own role. The
// status answer's auth.maySetup is the same decision. The remediation id is
// not a real fix, so a call that passes the gate changes nothing; the doctor
// reads an empty settings file made here.
const OID_SETUP_ADMIN = "5e7a0000-0000-4000-8000-00000000ad01";
const OID_SETUP_MEMBER = "5e7a0000-0000-4000-8000-00000000be02";

async function addOidcPerson(handle: string, role: "admin" | "member", objectId: string) {
  process.env.DECKTERM_TRUSTED_TEAM = "1";
  try {
    const added = await api("/api/users", handle, {
      method: "POST",
      body: { provider: "oidc", role, objectId },
    });
    expect({ status: added.res.status, body: added.json }).toMatchObject({ status: 200 });
    return added.json.user.id as string;
  } finally {
    delete process.env.DECKTERM_TRUSTED_TEAM;
  }
}

async function setupProbe(handle: string) {
  const status = await api("/api/foundation/status", handle);
  const remediate = await api("/api/onboarding/remediate", handle, {
    method: "POST",
    body: { remediationId: "m8b-not-a-real-fix" },
  });
  return {
    role: status.json?.auth?.user?.role ?? null,
    maySetup: status.json?.auth?.maySetup ?? null,
    gate: remediate.res.status,
    reason: remediate.json?.reason ?? null,
  };
}

async function withEmptyDoctorSettings<T>(run: () => Promise<T>): Promise<T> {
  const saved = {
    env: process.env.DECKTERM_DOCTOR_ENV,
    lifecycle: process.env.DECKTERM_DOCTOR_LIFECYCLE,
  };
  const envFile = join(stateDir, "m8b-doctor-empty.env");
  await writeFile(envFile, "", { mode: 0o600 });
  process.env.DECKTERM_DOCTOR_ENV = envFile;
  process.env.DECKTERM_DOCTOR_LIFECYCLE = "0";
  try {
    return await run();
  } finally {
    if (saved.env === undefined) delete process.env.DECKTERM_DOCTOR_ENV;
    else process.env.DECKTERM_DOCTOR_ENV = saved.env;
    if (saved.lifecycle === undefined) delete process.env.DECKTERM_DOCTOR_LIFECYCLE;
    else process.env.DECKTERM_DOCTOR_LIFECYCLE = saved.lifecycle;
  }
}

test("M8b: an added administrator may use Setup and the status says so; an added member may not", async () => {
  await withEmptyDoctorSettings(async () => {
    const owner = signIn(ownerId, OID_OWNER);
    const adminId = await addOidcPerson(owner.handle, "admin", OID_SETUP_ADMIN);
    const memberId = await addOidcPerson(owner.handle, "member", OID_SETUP_MEMBER);

    expect(await setupProbe(owner.handle)).toEqual({ role: "owner", maySetup: true, gate: 200, reason: null });
    const admin = signIn(adminId, OID_SETUP_ADMIN);
    expect(await setupProbe(admin.handle)).toEqual({ role: "admin", maySetup: true, gate: 200, reason: null });
    const member = signIn(memberId, OID_SETUP_MEMBER);
    expect(await setupProbe(member.handle)).toEqual({ role: "member", maySetup: false, gate: 403, reason: "missing_role" });
  });
});
