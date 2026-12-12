import { ApiRequest as Request } from "./test-support/api-request";
import { afterAll, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { createSession, revokeSession } from "./services/auth-sessions";
import { createTestClientCredential } from "./oidc-test-issuer";

// /api/health must stay reachable without a Cloudflare Access JWT: the deploy
// pipeline health-gates the candidate (scripts/deploy_release.sh) and verifies
// the promoted release over 127.0.0.1, where no JWT exists. The origin binds
// loopback, so exempting health server-side does not expose it publicly —
// edge requests still pass through the CF Access policy.
//
// CF_ACCESS_* are module-level consts frozen at server.ts import, so this file
// pins the env before its one import and runs as a separate chained bun test
// invocation in package.json (foundation-state singleton constraint).

process.env.CF_ACCESS_REQUIRED = "1";
process.env.CF_ACCESS_TEAM_NAME = "test-team";
process.env.CF_ACCESS_AUD = "test-aud";
delete process.env.DECKTERM_PUBLISH_MODE;
delete process.env.DECKTERM_LEGACY_NO_BOOTSTRAP;
// The company sign-in cases below open the foundation state (a session
// lookup): it lives in a folder of this run, never in a real state folder.
const scratch = await mkdtemp(join(process.env.TMPDIR || "/tmp", "dk-health-"));
process.env.DECKTERM_STATE_DIR = join(scratch, "state");
process.env.ALLOWED_FILE_ROOTS = scratch;

const { createWebApp, loadOidcSignInConfig } = await import("./server");

afterAll(async () => {
  await rm(scratch, { recursive: true, force: true });
});

test("GET /api/health responds 200 without a Cloudflare Access JWT", async () => {
  const app = createWebApp();
  const res = await app.fetch(new Request("http://deckterm.test/api/health"));
  expect(res.status).toBe(200);
  const body = await res.json();
  expect(body.status).toBe("ok");
  // Short fingerprint of the served web files; open tabs compare it to the
  // value they loaded with and offer a reload when a new build is deployed.
  expect(body.build).toMatch(/^[0-9a-f]{12}$/);
});

test("guarded API routes still demand the JWT", async () => {
  const app = createWebApp();
  const res = await app.fetch(
    new Request("http://deckterm.test/api/terminals"),
  );
  expect(res.status).toBe(401);
});

test("with Cloudflare Access the health answer is unchanged, terminal count, maximum and uptime included", async () => {
  const res = await createWebApp().fetch(new Request("http://deckterm.test/api/health"));
  expect(res.status).toBe(200);
  expect(Object.keys(await res.json()).sort()).toEqual(
    ["build", "maxTerminals", "release", "status", "terminals", "uptime", "version"].sort(),
  );
});

// Company sign-in (review of the integrated sign-in pass, F7b): there is no
// edge in front of the server, so anyone can ask /api/health. Without a valid
// sign-in session it answers only what its readers outside the app read:
// status and release (scripts/release-state.ts for the release driver, the
// installer, the upgrade and rollback commands; scripts/doctor.ts;
// scripts/wait_for_health.sh needs only the 200). The sign-in page does not
// read it. The terminal count, the maximum, the uptime, the version and the
// build are for signed-in people (the app's release watch reads build with
// its session). These cases run last: they put this process in OIDC mode.
// (Cloudflare Access is on in this file too, a mix start-up refuses; the
// health route is exempt from it, so only the sign-in rule decides here.)
const TENANT = "0a1b2c3d-0000-4000-8000-00000000c0de";
const ISSUER = `https://login.microsoftonline.com/${TENANT}/v2.0`;
const ORIGIN = "https://deckterm.example.test";
let signInApp: ReturnType<typeof createWebApp> | null = null;
let fingerprint = "";

async function companySignInApp() {
  if (signInApp) return signInApp;
  const credential = await createTestClientCredential();
  const keyFile = join(scratch, "client-key.pem");
  const certFile = join(scratch, "client-cert.pem");
  await writeFile(keyFile, credential.privateKeyPem, { mode: 0o600 });
  await writeFile(certFile, credential.certificatePem, { mode: 0o644 });
  const config = await loadOidcSignInConfig({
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
  if (!config) throw new Error("the OIDC test configuration did not validate");
  fingerprint = config.fingerprint;
  signInApp = createWebApp();
  return signInApp;
}

test("company sign-in: without a valid sign-in session /api/health answers only status and release", async () => {
  const app = await companySignInApp();
  for (const headers of [
    {},
    { cookie: `__Host-deckterm_session=${"A".repeat(43)}` },
  ] as Record<string, string>[]) {
    const res = await app.fetch(new Request("http://deckterm.test/api/health", { headers }));
    expect(res.status).toBe(200);
    expect(res.headers.get("cache-control") ?? "").toContain("no-store");
    const body = await res.json();
    expect(Object.keys(body).sort()).toEqual(["release", "status"]);
    expect(body.status).toBe("ok");
  }
});

test("company sign-in: only a session with a person gets the full health answer; a waiting, a revoked and an expired session get status and release, and both answers are no-store (review round 2)", async () => {
  const app = await companySignInApp();
  // Opens the foundation state through a session lookup.
  await app.fetch(
    new Request("http://deckterm.test/api/health", {
      headers: { cookie: `__Host-deckterm_session=${"A".repeat(43)}` },
    }),
  );
  const subject = "oid:1111aaaa-2222-4333-8444-55555555cafe";
  const identity = { provider: "oidc", issuer: ISSUER, subject };
  const db = new Database(join(scratch, "state", "deckterm.db"));
  const handles: Record<string, string> = {};
  try {
    const make = (name: string, userId: string | null, extra: { now?: Date; maxLifetimeMs?: number } = {}) => {
      const created = createSession(db, {
        userId,
        identity,
        fingerprint,
        now: extra.now ?? new Date(),
        maxLifetimeMs: extra.maxLifetimeMs,
      });
      if (!created.ok) throw new Error(`session refused: ${created.reason}`);
      handles[name] = created.handle;
      return created.session;
    };
    // Before anyone is added: the waiting session of the first sign-in.
    make("waiting", null);
    // A person (a member is enough; no owner is needed for this answer).
    const at = new Date().toISOString();
    db.query(
      `INSERT INTO users (id, email, display_name, role, disabled, created_at, updated_at)
       VALUES ('user_health_a', NULL, NULL, 'member', 0, ?, ?)`,
    ).run(at, at);
    db.query(
      `INSERT INTO auth_identities (id, provider, issuer, provider_subject, user_id, email, created_at, updated_at)
       VALUES ('ident_health_a', 'oidc', ?, ?, 'user_health_a', NULL, ?, ?)`,
    ).run(ISSUER, subject, at, at);
    make("person", "user_health_a");
    const revoked = make("revoked", "user_health_a");
    revokeSession(db, revoked.id, { now: new Date(), reason: "signed_out" });
    make("expired", "user_health_a", {
      now: new Date(Date.now() - 2 * 60 * 60 * 1000),
      maxLifetimeMs: 60 * 1000,
    });
  } finally {
    db.close();
  }
  const health = async (handle: string) => {
    const res = await app.fetch(
      new Request("http://deckterm.test/api/health", {
        headers: { cookie: `__Host-deckterm_session=${handle}` },
      }),
    );
    expect(res.status).toBe(200);
    expect(res.headers.get("cache-control") ?? "").toContain("no-store");
    return res.json();
  };
  for (const name of ["waiting", "revoked", "expired"]) {
    expect([name, Object.keys(await health(handles[name])).sort()]).toEqual([name, ["release", "status"]]);
  }
  const body = await health(handles.person);
  expect(Object.keys(body).sort()).toEqual(
    ["build", "maxTerminals", "release", "status", "terminals", "uptime", "version"].sort(),
  );
  expect(typeof body.terminals).toBe("number");
  expect(typeof body.uptime).toBe("number");
});
