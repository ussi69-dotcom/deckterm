import { ApiRequest as Request } from "./test-support/api-request";
import { afterAll, beforeAll, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { chmod, mkdir, mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  bootstrapFirstAdmin,
  initializeFoundationState,
  setUserRole,
} from "./services/foundation-state";

// S8 (audit 2026-12-11): GET /api/settings/env-info hides exact root paths and
// the state folder from an actor without a filesystem grant, but
// GET /api/foundation/status and GET /api/onboarding/doctor returned them to
// any authenticated actor. Both now apply the env-info rule; owner answers are
// unchanged.
//
// Foundation state is a module-level singleton in server.ts, so this file runs
// as its own chained `bun test` invocation. A different admin is bootstrapped,
// so the legacy_dev "anonymous" actor starts with no user row; a users row is
// then added for it (member, later owner) through the users.id === actor.id
// fallback.

let workDir: string;
let stateDir: string;
let allowedRoot: string;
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

async function getJson(path: string): Promise<any> {
  const res = await app.fetch(new Request(`http://deckterm.test${path}`));
  expect(res.status).toBe(200);
  return res.json();
}

async function expectPathsHidden() {
  const status = await getJson("/api/foundation/status");
  const statusText = JSON.stringify(status);
  expect(statusText).not.toContain(allowedRoot);
  expect(statusText).not.toContain(stateDir);
  // Same answer shape: the root is still listed, only its path is withheld.
  expect(Array.isArray(status.roots)).toBe(true);
  expect(status.roots).toHaveLength(1);
  expect(typeof status.roots[0].id).toBe("string");
  expect(status.roots[0].status).toBe("active");

  const doctor = await getJson("/api/onboarding/doctor");
  const doctorText = JSON.stringify(doctor);
  expect(doctorText).not.toContain(allowedRoot);
  expect(doctorText).not.toContain(stateDir);
  expect(doctorText.toLowerCase()).not.toContain("rootzq");
  expect(doctorText.toLowerCase()).not.toContain("statezq");
  expect(Array.isArray(doctor.checks)).toBe(true);
  expect(Array.isArray(doctor.wizard?.snippetList)).toBe(true);
  expect(Array.isArray(doctor.config?.allowedFileRoots)).toBe(true);
  expect(doctor.foundation?.roots).toHaveLength(1);
  return { status, doctor };
}

beforeAll(async () => {
  for (const key of PRESERVED_ENV) previousEnv[key] = process.env[key];
  workDir = await realpath(await mkdtemp(join(tmpdir(), "dk-pathvis-")));
  // Distinct names, so a slugified copy (check ids) is caught as well.
  stateDir = join(workDir, "statezq");
  allowedRoot = join(workDir, "rootzq");
  await mkdir(allowedRoot);
  const envFile = join(workDir, "doctor.env");
  await writeFile(envFile, `ALLOWED_FILE_ROOTS=${allowedRoot}\nTMUX_BACKEND=1\n`);
  // The doctor script output is returned verbatim; this one echoes both paths.
  const doctorScript = join(workDir, "doctor.sh");
  await writeFile(
    doctorScript,
    '#!/bin/bash\necho "OK: roots $ALLOWED_FILE_ROOTS"\necho "OK: state $DECKTERM_STATE_DIR"\n',
  );
  await chmod(doctorScript, 0o755);

  process.env.DECKTERM_STATE_DIR = stateDir;
  process.env.ALLOWED_FILE_ROOTS = allowedRoot;
  process.env.CF_ACCESS_REQUIRED = "0";
  delete process.env.DECKTERM_BOOTSTRAP_ADMIN_EMAIL;
  delete process.env.DECKTERM_PUBLISH_MODE;
  delete process.env.DECKTERM_LEGACY_NO_BOOTSTRAP; // non-bypass: real authz
  delete process.env.DECKTERM_OS_ISOLATION;
  delete process.env.TRUSTED_ORIGINS;
  process.env.DECKTERM_RUNTIME_ENV = "development";
  process.env.DECKTERM_DOCTOR_ENV = envFile;
  process.env.DECKTERM_DOCTOR_SCRIPT = doctorScript;
  process.env.DECKTERM_DOCTOR_LIFECYCLE = "0";

  const state = await initializeFoundationState({
    stateDir,
    allowedFileRoots: [allowedRoot],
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

async function envInfoText(): Promise<string> {
  return JSON.stringify(await getJson("/api/settings/env-info"));
}

test("an authenticated actor with no user row gets no root path or state folder", async () => {
  const { status } = await expectPathsHidden();
  expect(status.auth.user).toBeNull();
  // Round 2, decision G: env-info keeps hiding them from this actor.
  const envInfo = await envInfoText();
  expect(envInfo).not.toContain(allowedRoot);
  expect(envInfo).not.toContain(stateDir);
});

test("a member without a filesystem grant gets no root path or state folder", async () => {
  const now = new Date().toISOString();
  withDb((db) =>
    db
      .query(
        "INSERT INTO users (id, email, display_name, role, created_at, updated_at) VALUES ('anonymous', 'anonymous', NULL, 'member', ?, ?)",
      )
      .run(now, now),
  );
  const { status } = await expectPathsHidden();
  expect(status.auth.user?.role).toBe("member");
});

test("an owner still gets the exact root paths and state folder", async () => {
  withDb((db) => setUserRole(db, { userId: "anonymous", role: "owner" }));
  const status = await getJson("/api/foundation/status");
  expect(status.auth.user?.role).toBe("owner");
  expect(status.roots).toHaveLength(1);
  expect(status.roots[0].path).toBe(allowedRoot);
  expect(status.roots[0].name).toBe("rootzq");

  const doctor = await getJson("/api/onboarding/doctor");
  expect(doctor.config.allowedFileRoots).toEqual([allowedRoot]);
  expect(doctor.stdout).toContain(`OK: roots ${allowedRoot}`);
  expect(doctor.stdout).toContain(`OK: state ${stateDir}`);
  expect(JSON.stringify(doctor.checks)).toContain(stateDir);
  expect(doctor.foundation.roots[0].path).toBe(allowedRoot);

  // Round 2, decision G: the owner holds root.use through the role bundle, so
  // env-info shows the exact folders too.
  const envInfo = (await getJson("/api/settings/env-info")) as {
    env: Array<{ key: string; value: string }>;
  };
  const row = (key: string) => envInfo.env.find((entry) => entry.key === key);
  expect(row("ALLOWED_FILE_ROOTS")?.value).toBe(allowedRoot);
  expect(row("DECKTERM_STATE_DIR")?.value).toBe(stateDir);
});
