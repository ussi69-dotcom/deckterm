import { ApiRequest as Request } from "./test-support/api-request";
import { afterAll, beforeAll, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { createSession } from "./services/auth-sessions";
import {
  resolveUserForActor,
  setUserRole,
} from "./services/foundation-state";
import { createTestClientCredential } from "./oidc-test-issuer";

// Company sign-in, slice O4 (design 6.3 and 6.4, invariants I1, I17, I18):
// in OIDC mode (sign-in requested and its configuration valid) the owner, or
// an admin for the member role, adds a person by their Entra object ID with
// POST /api/users. The issuer comes from the configuration, the object ID is
// stored as "oid:<lower-case GUID>", the e-mail is display only, and the
// isolation plan's guard applies.
//
// Foundation state is a module-level singleton in server.ts, so this file runs
// as its own chained `bun test` call. It pins every variable it depends on:
// the parent shell and the repository's .env must not leak in. The app is built
// in OIDC mode, so every request's actor comes from a server-side session
// (slice O5): the owner is made by bootstrap through a waiting session made by
// the session store, as the sign-in callback makes it, and its role is toggled
// with setUserRole for the admin case.

const TENANT = "0a1b2c3d-0000-4000-8000-00000000c0de";
const CLIENT = "6a1b2c3d-0000-4000-8000-000000000001";
const ORIGIN = "https://deckterm.example.test";
const ISSUER = `https://login.microsoftonline.com/${TENANT}/v2.0`;
const OID_A = "1111aaaa-2222-4333-8444-55555555cafe";
const OID_B = "66666666-7777-4888-8999-aaaaaaaaaaaa";
const OID_C = "bbbbbbbb-cccc-4ddd-8eee-ffffffffffff";
const OID_OWNER = "eeeeeeee-cccc-4ddd-8eee-ffffffffffff";
const SESSION_COOKIE = "__Host-deckterm_session";

const PINNED_PREFIXES = ["DECKTERM_OIDC_", "DECKTERM_SESSION_", "CF_ACCESS_"];
const PINNED_KEYS = [
  "DECKTERM_STATE_DIR",
  "ALLOWED_FILE_ROOTS",
  "DECKTERM_PUBLISH_MODE",
  "DECKTERM_LEGACY_NO_BOOTSTRAP",
  "DECKTERM_BOOTSTRAP_ADMIN_EMAIL",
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
let oidcEnv: Record<string, string>;
let app: { fetch: (req: Request) => Response | Promise<Response> };
let loadOidcSignInConfig: (
  env?: Record<string, string | undefined>,
) => Promise<unknown>;
let fingerprint: string;
/** The owner's session handle and user id, from the bootstrap test. */
let ownerHandle = "";
let ownerId = "";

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

function userCount(): number {
  return query<{ n: number }>("SELECT count(*) AS n FROM users")[0].n;
}

/** The process environment that puts company sign-in on for the state code
 * (createInvitedUser, resolveUserForActor and bootstrap read it). */
function requestCompanySignIn(on: boolean) {
  if (on) {
    process.env.DECKTERM_OIDC_REQUIRED = "1";
    process.env.DECKTERM_OIDC_ISSUER = ISSUER;
  } else {
    delete process.env.DECKTERM_OIDC_REQUIRED;
    delete process.env.DECKTERM_OIDC_ISSUER;
  }
}

async function addPerson(body: Record<string, unknown>) {
  const res = await app.fetch(
    new Request("http://deckterm.test/api/users", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        cookie: `${SESSION_COOKIE}=${ownerHandle}`,
      },
      body: JSON.stringify({ provider: "oidc", role: "member", ...body }),
    }),
  );
  return { res, body: (await res.json()) as any };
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
  stateDir = await mkdtemp(join(tmp, "dk-o4-users-state-"));
  allowedRoot = await mkdtemp(join(tmp, "dk-o4-users-root-"));
  credentialDir = await mkdtemp(join(tmp, "dk-o4-users-cred-"));

  // A key and certificate made in memory for this run (no file is committed).
  const credential = await createTestClientCredential();
  const keyFile = join(credentialDir, "client-key.pem");
  const certFile = join(credentialDir, "client-cert.pem");
  await writeFile(keyFile, credential.privateKeyPem, { mode: 0o600 });
  await writeFile(certFile, credential.certificatePem, { mode: 0o644 });
  // Handed to the validator only; the server's own origin and Cloudflare
  // settings stay unset.
  oidcEnv = {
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

  const serverModule = await import("./server");
  loadOidcSignInConfig = serverModule.loadOidcSignInConfig;
  // OIDC mode before the app is built: every actor comes from a session.
  requestCompanySignIn(true);
  const config = (await loadOidcSignInConfig(oidcEnv)) as { fingerprint: string } | null;
  if (!config) throw new Error("the OIDC test configuration did not validate");
  fingerprint = config.fingerprint;
  app = serverModule.createWebApp();
  // Opens the foundation state (and writes the setup token) through a
  // request that reaches the session lookup.
  await app.fetch(
    new Request("http://deckterm.test/api/foundation/status", {
      headers: { cookie: `${SESSION_COOKIE}=${"A".repeat(43)}` },
    }),
  );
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

test("a request cannot claim to be an oidc actor: in OIDC mode a forged bootstrap is refused", async () => {
  requestCompanySignIn(true);
  expect(await loadOidcSignInConfig(oidcEnv)).not.toBeNull();
  const tokenPath = join(stateDir, "bootstrap-token");
  const token = (await readFile(tokenPath, "utf8")).trim();
  const forged = {
    issuer: ISSUER,
    subject: `oid:${OID_A}`,
    source: "oidc",
  };
  const res = await app.fetch(
    new Request(
      `http://deckterm.test/api/bootstrap?source=oidc&issuer=${encodeURIComponent(ISSUER)}&subject=oid:${OID_A}`,
      {
        method: "POST",
        headers: {
          "content-type": "application/json",
          cookie: `__Host-deckterm_session=${"A".repeat(43)}; deckterm_actor=oidc`,
          "cf-access-authenticated-user-email": `oid:${OID_A}`,
          "x-deckterm-actor-source": "oidc",
          "x-deckterm-oidc-subject": `oid:${OID_A}`,
        },
        body: JSON.stringify({ token, ...forged, oidcIdentity: forged, actor: forged }),
      },
    ),
  );
  // No server-side session: refused by the session gate.
  expect(res.status).toBe(401);
  expect(userCount()).toBe(0);
  // Refused before the token was read: it is still there.
  expect((await readFile(tokenPath, "utf8")).trim()).toBe(token);
});

test("bootstrap the owner through a signed-in waiting session", async () => {
  const token = (
    await readFile(join(stateDir, "bootstrap-token"), "utf8")
  ).trim();
  const db = openDb();
  let waiting = "";
  try {
    const created = createSession(db, {
      userId: null,
      identity: { provider: "oidc", issuer: ISSUER, subject: `oid:${OID_OWNER}` },
      email: "owner@example.test",
      fingerprint,
      now: new Date(),
    });
    if (!created.ok) throw new Error(`session refused: ${created.reason}`);
    waiting = created.handle;
  } finally {
    db.close();
  }
  const res = await app.fetch(
    new Request("http://deckterm.test/api/bootstrap", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        cookie: `${SESSION_COOKIE}=${waiting}`,
      },
      body: JSON.stringify({ token }),
    }),
  );
  expect(res.status).toBe(200);
  ownerId = ((await res.json()) as any).user.id;
  // The owner's new session replaces the waiting one.
  const header = res.headers
    .getSetCookie()
    .find((value) => value.startsWith(`${SESSION_COOKIE}=`));
  ownerHandle = (header ?? "").split(";")[0].slice(SESSION_COOKIE.length + 1);
  expect(ownerHandle).toMatch(/^[A-Za-z0-9_-]{43}$/);
});

test("owner adds a member by object ID", async () => {
  process.env.DECKTERM_TRUSTED_TEAM = "1";
  try {
    const { res, body } = await addPerson({
      objectId: OID_A.toUpperCase(),
      // Never taken from the request: the configured issuer is stored.
      issuer: "https://login.microsoftonline.com/9a8b7c6d-0000-4000-8000-000000000bad/v2.0",
      subject: "ignored-subject",
      email: "person-a@example.test",
      displayName: "Person A",
    });
    expect(res.status).toBe(200);
    expect(body.user.role).toBe("member");
    expect(body.user.id).toMatch(/^user_[0-9a-f]{12}$/);
    expect(body.user.email).toBe("person-a@example.test");
    expect(
      query(
        "SELECT provider, issuer, provider_subject, email FROM auth_identities WHERE user_id = ?",
        body.user.id,
      ),
    ).toEqual([
      {
        provider: "oidc",
        issuer: ISSUER,
        provider_subject: `oid:${OID_A}`,
        email: "person-a@example.test",
      },
    ]);
    // The person resolves through the exact triple, never by the e-mail.
    const db = openDb();
    try {
      const actor = {
        id: body.user.id,
        email: "another-address@example.test",
        source: "oidc" as const,
        issuer: ISSUER,
        subject: `oid:${OID_A}`,
      };
      expect(resolveUserForActor(db, actor, process.env)?.user.id).toBe(body.user.id);
    } finally {
      db.close();
    }
    // One allow audit row under the owner's id, naming the stored triple.
    const audit = query<{ actor_user_id: string; data_json: string }>(
      "SELECT actor_user_id, data_json FROM audit_events WHERE action = 'users.create' AND decision = 'allow' AND resource_id = ?",
      body.user.id,
    );
    expect(audit.length).toBe(1);
    expect(audit[0].actor_user_id).toBe(ownerId);
    expect(JSON.parse(audit[0].data_json)).toEqual({
      provider: "oidc",
      issuer: ISSUER,
      subject: `oid:${OID_A}`,
      role: "member",
    });

    // The same object ID again is a conflict, not a second person.
    const again = await addPerson({ objectId: OID_A });
    expect(again.res.status).toBe(409);
    expect(again.body.reason).toBe("identity_exists");
  } finally {
    delete process.env.DECKTERM_TRUSTED_TEAM;
  }
});

test("admin cannot add an admin (and can add a member)", async () => {
  process.env.DECKTERM_TRUSTED_TEAM = "1";
  const db = openDb();
  setUserRole(db, { userId: ownerId, role: "admin" });
  try {
    const before = userCount();
    const admin = await addPerson({ objectId: OID_B, role: "admin" });
    expect(admin.res.status).toBe(403);
    expect(admin.body.reason).toBe("missing_role");
    expect(userCount()).toBe(before);

    const member = await addPerson({ objectId: OID_B, role: "member" });
    expect(member.res.status).toBe(200);
    expect(member.body.user.role).toBe("member");
  } finally {
    db.query("UPDATE users SET role = 'owner' WHERE id = ?").run(ownerId);
    db.close();
    delete process.env.DECKTERM_TRUSTED_TEAM;
  }
});

test("a non-GUID object ID is 400", async () => {
  process.env.DECKTERM_TRUSTED_TEAM = "1";
  try {
    const before = userCount();
    for (const objectId of [
      "not-a-guid",
      `oid:${OID_C}`,
      `${OID_C}0`,
      "{bbbbbbbb-cccc-4ddd-8eee-ffffffffffff}",
    ]) {
      const { res, body } = await addPerson({ objectId });
      expect(res.status).toBe(400);
      expect(body.reason).toBe("object_id_invalid");
    }
    const missing = await addPerson({ subject: OID_C });
    expect(missing.res.status).toBe(400);
    expect(missing.body.reason).toBe("object_id_required");
    expect(userCount()).toBe(before);
    // The deny row names the configured issuer, not anything the request sent.
    const denied = query<{ data_json: string }>(
      "SELECT data_json FROM audit_events WHERE action = 'users.create' AND decision = 'deny' AND reason = 'object_id_invalid' ORDER BY created_at DESC LIMIT 1",
    );
    expect(JSON.parse(denied[0].data_json)).toMatchObject({
      provider: "oidc",
      issuer: ISSUER,
    });
  } finally {
    delete process.env.DECKTERM_TRUSTED_TEAM;
  }
});

test("with isolation off and no trusted team, adding by object ID is 409 team_requires_isolation", async () => {
  delete process.env.DECKTERM_TRUSTED_TEAM;
  delete process.env.DECKTERM_OS_ISOLATION;
  const before = userCount();
  const { res, body } = await addPerson({ objectId: OID_C });
  expect(res.status).toBe(409);
  expect(body.reason).toBe("team_requires_isolation");
  expect(userCount()).toBe(before);
  const denied = query<{ actor_user_id: string }>(
    "SELECT actor_user_id FROM audit_events WHERE action = 'users.create' AND decision = 'deny' AND reason = 'team_requires_isolation'",
  );
  expect(denied.length).toBe(1);
  expect(denied[0].actor_user_id).toBe(ownerId);
});

test("with DECKTERM_TRUSTED_TEAM=1 it succeeds", async () => {
  process.env.DECKTERM_TRUSTED_TEAM = "1";
  try {
    const { res, body } = await addPerson({ objectId: OID_C });
    expect(res.status).toBe(200);
    expect(
      query<{ provider_subject: string }>(
        "SELECT provider_subject FROM auth_identities WHERE user_id = ?",
        body.user.id,
      ),
    ).toEqual([{ provider_subject: `oid:${OID_C}` }]);
  } finally {
    delete process.env.DECKTERM_TRUSTED_TEAM;
  }
});

test("with a configuration that does not validate there is no OIDC mode: provider oidc stays provider_not_supported", async () => {
  process.env.DECKTERM_TRUSTED_TEAM = "1";
  try {
    await stat(oidcEnv.DECKTERM_OIDC_CLIENT_KEY_FILE);
    expect(
      await loadOidcSignInConfig({
        ...oidcEnv,
        DECKTERM_OIDC_CLIENT_KEY_FILE: join(credentialDir, "missing-key.pem"),
      }),
    ).toBeNull();
    const before = userCount();
    const { res, body } = await addPerson({
      objectId: "dddddddd-cccc-4ddd-8eee-ffffffffffff",
      issuer: ISSUER,
    });
    expect(res.status).toBe(400);
    expect(body.reason).toBe("provider_not_supported");
    expect(userCount()).toBe(before);
  } finally {
    delete process.env.DECKTERM_TRUSTED_TEAM;
  }
});
