import { ApiRequest as Request } from "./test-support/api-request";
import { afterAll, beforeAll, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  bootstrapFirstAdmin,
  createInvitedUser,
  initializeFoundationState,
  setUserDisabled,
  setUserRole,
} from "./services/foundation-state";

// M8b fix round 2: the Setup gate (requireOnboardingAdmin, POST
// /api/onboarding/apply and /remediate) finds the caller's person the way
// every other gate does, through the resolved person (resolveCanonicalOwnerId),
// and the status answer's auth.maySetup is the same decision.
//
// A person added after the first owner has a person id (user_<hex>) that is
// not their login's id. Here the first owner is bootstrapped as someone else,
// then the test harness's one HTTP-reachable login (legacy_dev "anonymous")
// is added as a person, so its person id differs from its login id; its role
// and on/off state are changed between the tests. Company sign-in sessions
// carry the person's own id and are covered in foundation-oidc-ws.test.ts.
//
// Foundation state is a module-level singleton in server.ts, so this file
// runs as its own chained `bun test` invocation. The remediation id is not a
// real fix, so a call that passes the gate changes nothing; the doctor reads
// an empty settings file made here (DECKTERM_DOCTOR_ENV).

let workDir: string;
let stateDir: string;
let allowedRoot: string;
let app: { fetch: (req: Request) => Response | Promise<Response> };
let addedId: string;

const PRESERVED_ENV = [
  "DECKTERM_STATE_DIR",
  "ALLOWED_FILE_ROOTS",
  "CF_ACCESS_TEAM_NAME",
  "CF_ACCESS_REQUIRED",
  "CF_ACCESS_AUD",
  "DECKTERM_BOOTSTRAP_ADMIN_EMAIL",
  "DECKTERM_PUBLISH_MODE",
  "DECKTERM_LEGACY_NO_BOOTSTRAP",
  "DECKTERM_OS_ISOLATION",
  "DECKTERM_RUNTIME_ENV",
  "DECKTERM_DOCTOR_ENV",
  "DECKTERM_DOCTOR_LIFECYCLE",
  "TMUX_BACKEND",
] as const;
const previousEnv: Record<string, string | undefined> = {};

function withDb<T>(fn: (db: Database) => T): T {
  const db = new Database(join(stateDir, "deckterm.db"));
  try {
    return fn(db);
  } finally {
    db.close();
  }
}

function lastOnboardingRow() {
  return withDb(
    (db) =>
      db
        .query(
          "SELECT actor_user_id AS actor, decision, reason FROM audit_events WHERE action = 'onboarding.remediate' ORDER BY rowid DESC LIMIT 1",
        )
        .get() as { actor: string | null; decision: string; reason: string } | null,
  );
}

async function setupProbe() {
  const status = await app.fetch(new Request("http://deckterm.test/api/foundation/status"));
  const statusBody = (await status.json()) as any;
  const remediate = await app.fetch(
    new Request("http://deckterm.test/api/onboarding/remediate", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ remediationId: "m8b-not-a-real-fix" }),
    }),
  );
  const remediateBody = (await remediate.json()) as any;
  return {
    personId: statusBody?.auth?.user?.id ?? null,
    role: statusBody?.auth?.user?.role ?? null,
    maySetup: statusBody?.auth?.maySetup ?? null,
    gate: remediate.status,
    reason: remediate.status === 200 ? null : (remediateBody?.reason ?? null),
  };
}

beforeAll(async () => {
  for (const key of PRESERVED_ENV) previousEnv[key] = process.env[key];
  workDir = await mkdtemp(join(tmpdir(), "dk-setup-person-"));
  stateDir = join(workDir, "state");
  allowedRoot = join(workDir, "root");
  await mkdir(allowedRoot);
  const doctorEnv = join(workDir, "doctor-empty.env");
  await writeFile(doctorEnv, "", { mode: 0o600 });

  process.env.DECKTERM_STATE_DIR = stateDir;
  process.env.ALLOWED_FILE_ROOTS = allowedRoot;
  delete process.env.CF_ACCESS_TEAM_NAME;
  process.env.CF_ACCESS_REQUIRED = "0";
  delete process.env.CF_ACCESS_AUD;
  delete process.env.DECKTERM_BOOTSTRAP_ADMIN_EMAIL;
  delete process.env.DECKTERM_PUBLISH_MODE;
  delete process.env.DECKTERM_LEGACY_NO_BOOTSTRAP; // non-bypass: real authz
  delete process.env.DECKTERM_OS_ISOLATION;
  process.env.DECKTERM_RUNTIME_ENV = "development";
  process.env.DECKTERM_DOCTOR_ENV = doctorEnv;
  process.env.DECKTERM_DOCTOR_LIFECYCLE = "0";
  process.env.TMUX_BACKEND = "0";

  const state = await initializeFoundationState({
    stateDir,
    allowedFileRoots: [allowedRoot],
    env: {},
  });
  const token = (await readFile(join(stateDir, "bootstrap-token"), "utf8")).trim();
  const bootstrapped = await bootstrapFirstAdmin({
    state,
    stateDir,
    actorUserId: "first-owner@example.com",
    actorEmail: "first-owner@example.com",
    token,
    authIdentity: {
      provider: "cloudflare_access",
      providerSubject: "first-owner@example.com",
    },
    env: {},
  });
  if (!bootstrapped.ok) throw new Error(`bootstrap failed: ${bootstrapped.error}`);
  // The legacy_dev login's identity triple is (legacy, "", anonymous).
  addedId = createInvitedUser(state.db, {
    provider: "legacy",
    issuer: "",
    subject: "anonymous",
    role: "admin",
  }).user.id;
  state.db.close();

  const { createWebApp } = await import("./server");
  app = createWebApp();
});

afterAll(async () => {
  await rm(workDir, { recursive: true, force: true });
  for (const key of PRESERVED_ENV) {
    if (previousEnv[key] === undefined) delete process.env[key];
    else process.env[key] = previousEnv[key];
  }
});

test("an administrator added after the first owner may use Setup, and the status says so", async () => {
  expect(addedId).not.toBe("anonymous");
  expect(await setupProbe()).toEqual({
    personId: addedId,
    role: "admin",
    maySetup: true,
    gate: 200,
    reason: null,
  });
  // The audit row names the resolved person, as the other role gates do.
  expect(lastOnboardingRow()).toEqual({ actor: addedId, decision: "allow", reason: "role_admin" });
});

test("an added member may not, and the status says so", async () => {
  withDb((db) => setUserRole(db, { userId: addedId, role: "member" }));
  try {
    expect(await setupProbe()).toEqual({
      personId: addedId,
      role: "member",
      maySetup: false,
      gate: 403,
      reason: "missing_role",
    });
    expect(lastOnboardingRow()).toEqual({ actor: addedId, decision: "deny", reason: "missing_role" });
  } finally {
    withDb((db) => setUserRole(db, { userId: addedId, role: "admin" }));
  }
});

test("a turned-off added administrator may not", async () => {
  withDb((db) => setUserDisabled(db, { userId: addedId, disabled: true }));
  try {
    const probe = await setupProbe();
    expect(probe.maySetup).toBe(false);
    expect(probe.gate).toBe(403);
    expect(probe.reason).toBe("user_disabled");
  } finally {
    withDb((db) => setUserDisabled(db, { userId: addedId, disabled: false }));
  }
});
