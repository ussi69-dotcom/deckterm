import { ApiRequest as Request } from "./test-support/api-request";
import { afterAll, expect, test } from "bun:test";
import { chmodSync, existsSync } from "node:fs";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { createTestClientCredential } from "./oidc-test-issuer";

// Part A of the operator-visibility work (audit of 11 December, item R2):
// what each kind of caller of /api/health sees when a check fails, and that
// the fields its readers read stay the same. Reader by reader:
// docs/plans/2026-12-12-operator-visibility.md.
//
// One foundation state per process (server.ts singleton): this file runs on
// its own. The state folder is a folder of this run that does not exist yet.

process.env.CF_ACCESS_REQUIRED = "0";
delete process.env.CF_ACCESS_TEAM_NAME;
delete process.env.CF_ACCESS_AUD;
delete process.env.DECKTERM_PUBLISH_MODE;
process.env.DECKTERM_RUNTIME_ENV = "development";
process.env.DECKTERM_LEGACY_NO_BOOTSTRAP = "1";
process.env.TMUX_BACKEND = "0";
process.env.DECKTERM_OS_ISOLATION = "0";
process.env.DECKTERM_RELEASE = "health-route-test";
delete process.env.DECKTERM_HEALTH_MIN_FREE_MB;
delete process.env.DECKTERM_INSTANCE_NAME;
const scratch = await mkdtemp(join(process.env.TMPDIR || "/tmp", "dk-hroute-"));
const stateDir = join(scratch, "state");
process.env.DECKTERM_STATE_DIR = stateDir;
process.env.ALLOWED_FILE_ROOTS = scratch;

const { createWebApp, loadOidcSignInConfig } = await import("./server");
const repo = join(import.meta.dir, "..");

afterAll(async () => {
  try {
    chmodSync(stateDir, 0o700);
  } catch {
    // not made
  }
  await rm(scratch, { recursive: true, force: true });
});

const FULL_KEYS = ["build", "maxTerminals", "release", "status", "terminals", "uptime", "version"].sort();
const app = createWebApp({ healthCacheMs: 0 });
const health = async (target = app, headers: Record<string, string> = {}) => {
  const res = await target.fetch(new Request("http://deckterm.test/api/health", { headers }));
  const text = await res.text();
  return { status: res.status, body: JSON.parse(text) as Record<string, unknown>, text, cache: res.headers.get("cache-control") ?? "" };
};

/** The release driver's own health reader, run as the driver runs it. */
async function releaseDriverAccepts(url: string): Promise<boolean> {
  const proc = Bun.spawn(
    ["bun", join(repo, "scripts/release-state.ts"), "health", url, "health-route-test", "live"],
    { stdout: "ignore", stderr: "ignore", env: { PATH: process.env.PATH, HOME: process.env.HOME } },
  );
  return (await proc.exited) === 0;
}

/** The deploy, rollback and CI wait (curl -f), with a 2 s budget. */
async function waitForHealthAccepts(url: string): Promise<boolean> {
  const proc = Bun.spawn([join(repo, "scripts/wait_for_health.sh"), url, "2", "1"], {
    stdout: "ignore",
    stderr: "ignore",
  });
  return (await proc.exited) === 0;
}

test("before this process has opened its state, /api/health checks nothing on disk and creates no state folder", async () => {
  const res = await health();
  expect(res.status).toBe(200);
  expect(res.body.status).toBe("ok");
  expect(Object.keys(res.body).sort()).toEqual(FULL_KEYS);
  expect(existsSync(stateDir)).toBe(false);
});

test("all checks pass: 200 and status ok with the fields the readers read", async () => {
  expect((await app.fetch(new Request("http://deckterm.test/api/foundation/status"))).status).toBe(200);
  expect(existsSync(join(stateDir, "deckterm.db"))).toBe(true);
  const res = await health();
  expect(res.status).toBe(200);
  expect(res.body.status).toBe("ok");
  expect(res.body.release).toBe("health-route-test");
  expect(Object.keys(res.body).sort()).toEqual(FULL_KEYS);
});

test("degraded (free space below the floor): still 200 and status ok, so a deploy or upgrade does not roll back; the release driver and the wait accept it", async () => {
  process.env.DECKTERM_HEALTH_MIN_FREE_MB = String(16 * 1024 * 1024);
  const server = Bun.serve({ port: 0, hostname: "127.0.0.1", fetch: (req) => app.fetch(req) });
  try {
    const res = await health();
    expect(res.status).toBe(200);
    expect(res.body.status).toBe("ok");
    expect(Object.keys(res.body).sort()).toEqual(FULL_KEYS);
    const url = `http://127.0.0.1:${server.port}/api/health`;
    expect(await releaseDriverAccepts(url)).toBe(true);
    expect(await waitForHealthAccepts(url)).toBe(true);
  } finally {
    delete process.env.DECKTERM_HEALTH_MIN_FREE_MB;
    void server.stop(true);
  }
}, 30_000);

test("a state folder that cannot be written: 503 and status failing, the same fields and no detail; the release driver and the wait refuse it; it recovers", async () => {
  const server = Bun.serve({ port: 0, hostname: "127.0.0.1", fetch: (req) => app.fetch(req) });
  const url = `http://127.0.0.1:${server.port}/api/health`;
  chmodSync(stateDir, 0o500);
  try {
    const res = await health();
    expect(res.status).toBe(503);
    expect(res.body.status).toBe("failing");
    expect(Object.keys(res.body).sort()).toEqual(FULL_KEYS);
    expect(res.cache).toContain("no-store");
    // Which check failed and why is for the Setup doctor and the journal.
    for (const word of ["state-folder", "state folder", "cannot be written", "EACCES", stateDir]) {
      expect(res.text.includes(word)).toBe(false);
    }
    expect(await releaseDriverAccepts(url)).toBe(false);
    expect(await waitForHealthAccepts(url)).toBe(false);
  } finally {
    chmodSync(stateDir, 0o700);
  }
  try {
    const res = await health();
    expect(res.status).toBe(200);
    expect(res.body.status).toBe("ok");
    expect(await releaseDriverAccepts(url)).toBe(true);
  } finally {
    void server.stop(true);
  }
}, 30_000);

// DECKTERM_INSTANCE_NAME: the page learns the instance's name from the status
// answer it already loads at start, which needs the same sign-in as the rest
// of the page. The public /api/health never carries it.
test("the status answer carries the checked instance name; /api/health never does; unset or invalid adds no field", async () => {
  const status = async () =>
    (await (await app.fetch(new Request("http://deckterm.test/api/foundation/status"))).json()) as {
      runtime: Record<string, unknown>;
    };
  try {
    process.env.DECKTERM_INSTANCE_NAME = "  Demo-7f3a  ";
    expect((await status()).runtime.instanceName).toBe("Demo-7f3a");
    const res = await health();
    expect(res.text.includes("Demo-7f3a")).toBe(false);
    expect(Object.keys(res.body).sort()).toEqual(FULL_KEYS);
    for (const invalid of ["x".repeat(33), "dev\u001b[31m", "   "]) {
      process.env.DECKTERM_INSTANCE_NAME = invalid;
      expect("instanceName" in (await status()).runtime).toBe(false);
    }
  } finally {
    delete process.env.DECKTERM_INSTANCE_NAME;
  }
  // Unset: the answer is the one it was before the setting existed.
  expect("instanceName" in (await status()).runtime).toBe(false);
});

// Company sign-in: a caller without a person's session gets only status and
// release, and learns no more than that when a check fails. Last in the file:
// it puts this process in OIDC mode.
const TENANT = "0a1b2c3d-0000-4000-8000-00000000c0de";
const ISSUER = `https://login.microsoftonline.com/${TENANT}/v2.0`;
const ORIGIN = "https://deckterm.example.test";

test("company sign-in: without a session, status and release only, 200 ok and 503 failing", async () => {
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
  const signInApp = createWebApp({ healthCacheMs: 0 });
  const ok = await health(signInApp);
  expect(ok.status).toBe(200);
  expect(ok.body).toEqual({ status: "ok", release: "health-route-test" });
  chmodSync(stateDir, 0o500);
  try {
    const failing = await health(signInApp, { cookie: `__Host-deckterm_session=${"A".repeat(43)}` });
    expect(failing.status).toBe(503);
    expect(failing.body).toEqual({ status: "failing", release: "health-route-test" });
    expect(failing.cache).toContain("no-store");
  } finally {
    chmodSync(stateDir, 0o700);
  }
});

// After the test above this process is in company sign-in mode: without a
// session neither the status answer nor /api/health tells the name.
test("company sign-in: without a session the instance name is not readable", async () => {
  process.env.DECKTERM_INSTANCE_NAME = "Demo-7f3a";
  try {
    const signInApp = createWebApp({ healthCacheMs: 0 });
    const res = await signInApp.fetch(new Request("http://deckterm.test/api/foundation/status"));
    expect(res.status).toBe(401);
    expect((await res.text()).includes("Demo-7f3a")).toBe(false);
    const open = await health(signInApp);
    expect(open.text.includes("Demo-7f3a")).toBe(false);
  } finally {
    delete process.env.DECKTERM_INSTANCE_NAME;
  }
});
