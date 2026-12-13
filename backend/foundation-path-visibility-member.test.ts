import { ApiRequest as Request } from "./test-support/api-request";
import { afterAll, beforeAll, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { chmod, mkdir, mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  bootstrapFirstAdmin,
  grantScopedCapability,
  initializeFoundationState,
  setUserRole,
} from "./services/foundation-state";

// Round 3 (security review of audit 2026-12-11): one root.use grant must not
// reveal every folder. A member sees the exact path and name only of the
// roots they hold root.use on, never the state folder or the home folder, in
// GET /api/foundation/status, GET /api/onboarding/doctor and
// GET /api/settings/env-info alike. Owners see everything.
//
// Foundation state is a module-level singleton in server.ts, so this file runs
// as its own chained `bun test` invocation. A different admin is bootstrapped;
// the legacy_dev "anonymous" actor gets a users row (member, later owner)
// through the users.id === actor.id fallback.

let workDir: string;
let stateDir: string;
let rootA: string;
let rootB: string;
let app: { fetch: (req: Request) => Response | Promise<Response> };

const PRESERVED_ENV = [
  "DECKTERM_STATE_DIR",
  "ALLOWED_FILE_ROOTS",
  "CF_ACCESS_REQUIRED",
  "DECKTERM_BOOTSTRAP_ADMIN_EMAIL",
  "DECKTERM_PUBLISH_MODE",
  "DECKTERM_LEGACY_NO_BOOTSTRAP",
  "DECKTERM_OS_ISOLATION",
  "DECKTERM_RUNTIME_ENV",
  "DECKTERM_DOCTOR_ENV",
  "DECKTERM_DOCTOR_SCRIPT",
  "DECKTERM_DOCTOR_LIFECYCLE",
  "TRUSTED_ORIGINS",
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

async function getText(path: string): Promise<string> {
  const res = await app.fetch(new Request(`http://deckterm.test${path}`));
  expect(res.status).toBe(200);
  return JSON.stringify(await res.json());
}

beforeAll(async () => {
  for (const key of PRESERVED_ENV) previousEnv[key] = process.env[key];
  workDir = await realpath(await mkdtemp(join(tmpdir(), "dk-pathvism-")));
  stateDir = join(workDir, "statevq");
  rootA = join(workDir, "rootaq");
  rootB = join(workDir, "rootbq");
  await mkdir(rootA);
  await mkdir(rootB);
  const envFile = join(workDir, "doctor.env");
  await writeFile(envFile, `ALLOWED_FILE_ROOTS=${rootA},${rootB}\n`);
  const doctorScript = join(workDir, "doctor.sh");
  await writeFile(
    doctorScript,
    '#!/bin/bash\necho "OK: roots $ALLOWED_FILE_ROOTS."\necho "OK: state $DECKTERM_STATE_DIR."\n',
  );
  await chmod(doctorScript, 0o755);

  process.env.DECKTERM_STATE_DIR = stateDir;
  process.env.ALLOWED_FILE_ROOTS = `${rootA},${rootB}`;
  process.env.CF_ACCESS_REQUIRED = "0";
  delete process.env.DECKTERM_BOOTSTRAP_ADMIN_EMAIL;
  delete process.env.DECKTERM_PUBLISH_MODE;
  delete process.env.DECKTERM_LEGACY_NO_BOOTSTRAP;
  delete process.env.DECKTERM_OS_ISOLATION;
  delete process.env.TRUSTED_ORIGINS;
  process.env.DECKTERM_RUNTIME_ENV = "development";
  process.env.DECKTERM_DOCTOR_ENV = envFile;
  process.env.DECKTERM_DOCTOR_SCRIPT = doctorScript;
  process.env.DECKTERM_DOCTOR_LIFECYCLE = "0";

  const state = await initializeFoundationState({
    stateDir,
    allowedFileRoots: [rootA, rootB],
    env: {},
  });
  const token = (await readFile(join(stateDir, "bootstrap-token"), "utf8")).trim();
  const bootstrapped = await bootstrapFirstAdmin({
    state,
    stateDir,
    actorUserId: "admin@example.com",
    actorEmail: "admin@example.com",
    token,
    authIdentity: {
      provider: "cloudflare_access",
      providerSubject: "admin@example.com",
    },
    env: {},
  });
  if (!bootstrapped.ok) throw new Error(`bootstrap failed: ${bootstrapped.error}`);
  const now = new Date().toISOString();
  state.db
    .query(
      "INSERT INTO users (id, email, display_name, role, created_at, updated_at) VALUES ('anonymous', 'anonymous', NULL, 'member', ?, ?)",
    )
    .run(now, now);
  const rootAId = (
    state.db.query("SELECT id FROM project_roots WHERE path = ?").get(rootA) as {
      id: string;
    }
  ).id;
  grantScopedCapability(state.db, {
    userId: "anonymous",
    capability: "root.use",
    resourceType: "root",
    resourceId: rootAId,
  });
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

test("a member with root.use on root A sees A's path, not B's, and no state folder, from all three routes", async () => {
  const statusRes = await app.fetch(
    new Request("http://deckterm.test/api/foundation/status"),
  );
  const status = (await statusRes.json()) as {
    auth: { user: { role: string } | null };
    roots: Array<{ name: string | null; path: string | null }>;
  };
  expect(status.auth.user?.role).toBe("member");
  expect(status.roots.map((root) => root.path)).toEqual([rootA, null]);
  expect(status.roots.map((root) => root.name)).toEqual(["rootaq", null]);

  for (const path of [
    "/api/foundation/status",
    "/api/onboarding/doctor",
    "/api/settings/env-info",
  ]) {
    const text = await getText(path);
    expect(text).toContain(rootA);
    expect(text).not.toContain(rootB);
    expect(text.toLowerCase()).not.toContain("rootbq");
    expect(text).not.toContain(stateDir);
    expect(text.toLowerCase()).not.toContain("statevq");
  }
});

test("an owner still sees every root and the state folder from all three routes", async () => {
  withDb((db) => setUserRole(db, { userId: "anonymous", role: "owner" }));
  for (const path of [
    "/api/foundation/status",
    "/api/onboarding/doctor",
    "/api/settings/env-info",
  ]) {
    const text = await getText(path);
    expect(text).toContain(rootA);
    expect(text).toContain(rootB);
  }
  expect(await getText("/api/onboarding/doctor")).toContain(stateDir);
  expect(await getText("/api/settings/env-info")).toContain(stateDir);
});
