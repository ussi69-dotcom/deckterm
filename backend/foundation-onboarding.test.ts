import { ApiRequest as Request } from "./test-support/api-request";
import { afterAll, afterEach, beforeAll, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { chmod, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import {
  bootstrapFirstAdmin,
  initializeFoundationState,
} from "./services/foundation-state";

// POST /api/onboarding/apply and /remediate rewrite the server's .env, so they
// are gated to owner/admin actors (B5) with an audit row on every attempt.
// Foundation state is a module-level singleton in server.ts, so this file runs
// as its own `bun test` invocation (see foundation-c2.test.ts / foundation-
// bootstrap.test.ts / foundation-tunnel.test.ts for the same constraint).

let stateDir: string;
let allowedRoot: string;
let doctorEnvFile: string;
let envDir: string;
let app: { fetch: (req: Request) => Response | Promise<Response> };

const TOGGLE_ENV_KEYS = [
  "CF_ACCESS_REQUIRED",
  "DECKTERM_PUBLISH_MODE",
  "DECKTERM_LEGACY_NO_BOOTSTRAP",
  "DECKTERM_RUNTIME_ENV",
] as const;

beforeAll(async () => {
  const home = process.env.HOME || "/tmp";
  stateDir = await mkdtemp(join(home, ".deckterm-onboarding-state-"));
  allowedRoot = await mkdtemp(join(home, ".deckterm-onboarding-root-"));
  envDir = await mkdtemp(join(home, ".deckterm-onboarding-envfile-"));
  doctorEnvFile = join(envDir, ".env");
  await writeFile(
    doctorEnvFile,
    ["PORT=4174", "HOST=0.0.0.0", "CF_ACCESS_REQUIRED=0", ""].join("\n"),
  );

  process.env.DECKTERM_STATE_DIR = stateDir;
  process.env.ALLOWED_FILE_ROOTS = allowedRoot;
  process.env.DECKTERM_DOCTOR_ENV = doctorEnvFile;
  process.env.DECKTERM_RUNTIME_ENV = "development";
  // Same class of ambient-env leak as C2/tunnel: a shell inside a DeckTerm dev
  // terminal inherits the service's DECKTERM_PUBLISH_MODE / LEGACY_NO_BOOTSTRAP,
  // which would short-circuit the gate before it ever runs its real logic.
  for (const key of TOGGLE_ENV_KEYS) {
    if (key === "DECKTERM_RUNTIME_ENV") continue;
    delete process.env[key];
  }

  // Bootstrap the foundation with "anonymous" as the first admin — this is the
  // fixed actor id the legacy_dev actor source resolves to when there is no
  // Cloudflare Access payload / tunnel header and CF_ACCESS_REQUIRED isn't "1".
  const state = await initializeFoundationState({
    stateDir,
    allowedFileRoots: [allowedRoot],
    env: {},
  });
  const token = (
    await readFile(join(stateDir, "bootstrap-token"), "utf8")
  ).trim();
  const bootstrapped = await bootstrapFirstAdmin({
    state,
    stateDir,
    actorUserId: "anonymous",
    actorEmail: "anonymous",
    token,
    authIdentity: {
      provider: "cloudflare_access",
      providerSubject: "anonymous",
    },
    env: {},
  });
  if (!bootstrapped.ok) {
    throw new Error(`test bootstrap failed: ${bootstrapped.error}`);
  }
  state.db.close();

  const { createWebApp } = await import("./server");
  app = createWebApp();
});

afterAll(async () => {
  await Promise.all(
    // A folder is undefined here when beforeAll stopped before it made one.
    [stateDir, allowedRoot, envDir]
      .filter((dir) => typeof dir === "string" && dir.length > 0)
      .map((dir) => rm(dir, { recursive: true, force: true })),
  );
});

afterEach(() => {
  for (const key of TOGGLE_ENV_KEYS) {
    if (key === "DECKTERM_RUNTIME_ENV") continue;
    delete process.env[key];
  }
  process.env.DECKTERM_RUNTIME_ENV = "development";
});

function queryAudit(
  where: string,
  ...params: unknown[]
): Array<Record<string, unknown>> {
  const db = new Database(join(stateDir, "deckterm.db"), { readonly: true });
  try {
    return db
      .query(
        `select * from audit_events where ${where} order by created_at desc`,
      )
      .all(...(params as any[])) as Array<Record<string, unknown>>;
  } finally {
    db.close();
  }
}

function setUserRole(userId: string, role: string) {
  const db = new Database(join(stateDir, "deckterm.db"));
  try {
    db.query("UPDATE users SET role = ? WHERE id = ?").run(role, userId);
  } finally {
    db.close();
  }
}

test("GET /api/onboarding/doctor is reachable and unaffected by the apply/remediate gate", async () => {
  const res = await app.fetch(
    new Request("http://deckterm.test/api/onboarding/doctor"),
  );
  expect(res.status).toBe(200);
});

test("unauthenticated apply request in a production-like env is denied with 401 and applies nothing", async () => {
  process.env.CF_ACCESS_REQUIRED = "1";
  const before = await readFile(doctorEnvFile, "utf8");

  const res = await app.fetch(
    new Request("http://deckterm.test/api/onboarding/apply", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ profile: "cloudflare-tunnel" }),
    }),
  );
  expect(res.status).toBe(401);

  const after = await readFile(doctorEnvFile, "utf8");
  expect(after).toBe(before);

  const rows = queryAudit(
    "action = ? and reason = ?",
    "onboarding.apply",
    "unauthenticated",
  );
  expect(rows.length).toBeGreaterThan(0);
  expect(rows[0].decision).toBe("deny");
  expect(rows[0].actor_user_id).toBeNull();
});

test("cloudflare-tunnel edge-trusted mode is allowed and audited as edge_trusted_tunnel", async () => {
  process.env.DECKTERM_PUBLISH_MODE = "cloudflare-tunnel";

  const res = await app.fetch(
    new Request("http://deckterm.test/api/onboarding/remediate", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "Cf-Access-Authenticated-User-Email": "edge-user@example.com",
      },
      body: JSON.stringify({ remediationId: "does-not-exist-tunnel" }),
    }),
  );
  expect(res.status).toBe(200);

  const rows = queryAudit(
    "action = ? and reason = ?",
    "onboarding.remediate",
    "edge_trusted_tunnel",
  );
  expect(rows.length).toBeGreaterThan(0);
  expect(rows[0].decision).toBe("allow");
});

test("legacy bypass env is allowed and audited as legacy_bypass", async () => {
  process.env.DECKTERM_LEGACY_NO_BOOTSTRAP = "1";

  const res = await app.fetch(
    new Request("http://deckterm.test/api/onboarding/remediate", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ remediationId: "does-not-exist-legacy" }),
    }),
  );
  expect(res.status).toBe(200);

  const rows = queryAudit(
    "action = ? and reason = ?",
    "onboarding.remediate",
    "legacy_bypass",
  );
  expect(rows.length).toBeGreaterThan(0);
  expect(rows[0].decision).toBe("allow");
});

test("bootstrapped admin actor passes the gate and writes a role_admin allow audit row", async () => {
  const res = await app.fetch(
    new Request("http://deckterm.test/api/onboarding/remediate", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ remediationId: "does-not-exist-admin" }),
    }),
  );
  expect(res.status).toBe(200);
  const payload = await res.json();
  expect(payload.success).toBe(false); // unknown remediation id, but gate allowed it through

  const rows = queryAudit(
    "action = ? and reason = ?",
    "onboarding.remediate",
    "role_admin",
  );
  expect(rows.length).toBeGreaterThan(0);
  expect(rows[0].decision).toBe("allow");
  expect(rows[0].actor_user_id).toBe("anonymous");
});

test("non-admin actor is denied with 403 and a missing_role deny audit row", async () => {
  setUserRole("anonymous", "member");
  try {
    const before = await readFile(doctorEnvFile, "utf8");

    const res = await app.fetch(
      new Request("http://deckterm.test/api/onboarding/apply", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ profile: "cloudflare-tunnel" }),
      }),
    );
    expect(res.status).toBe(403);
    const body = await res.json();
    expect(body.reason).toBe("missing_role");

    const after = await readFile(doctorEnvFile, "utf8");
    expect(after).toBe(before);

    const rows = queryAudit(
      "action = ? and reason = ?",
      "onboarding.apply",
      "missing_role",
    );
    expect(rows.length).toBeGreaterThan(0);
    expect(rows[0].decision).toBe("deny");
  } finally {
    setUserRole("anonymous", "admin");
  }
});

// Round 2 of the production findings: "Apply safe settings" never lowers who
// checks a person's sign-in. The refusal comes after the admin gate and
// before anything is written, and it is audited like every refused attempt.
test("an admin's apply that would lower who checks sign-ins is refused with 409 and a sign_in_check_lowered deny audit row, and writes nothing", async () => {
  const previous = await readFile(doctorEnvFile, "utf8");
  const strict = [
    "PORT=4174",
    "HOST=127.0.0.1",
    "DECKTERM_PUBLISH_MODE=cloudflare-access",
    "CF_ACCESS_REQUIRED=1",
    "CF_ACCESS_TEAM_NAME=example-team",
    "CF_ACCESS_AUD=example-audience",
    "TRUSTED_ORIGINS=https://deckterm.example.com",
    "",
  ].join("\n");
  await writeFile(doctorEnvFile, strict);
  try {
    const res = await app.fetch(
      new Request("http://deckterm.test/api/onboarding/apply", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ profile: "cloudflare-tunnel" }),
      }),
    );
    expect(res.status).toBe(409);
    const body = await res.json();
    expect(body.reason).toBe("sign_in_check_lowered");
    expect(body.error).toContain("DeckTerm does not lower its own sign-in check from the page");
    expect(await readFile(doctorEnvFile, "utf8")).toBe(strict);

    const rows = queryAudit("action = ? and reason = ?", "onboarding.apply", "sign_in_check_lowered");
    expect(rows.length).toBe(1);
    expect(rows[0].decision).toBe("deny");
    expect(rows[0].actor_user_id).toBe("anonymous");
    // One row for the attempt: no allow row was written before the refusal.
    const allowed = queryAudit(
      "action = ? and resource_id = ? and decision = ?",
      "onboarding.apply",
      "cloudflare-tunnel",
      "allow",
    );
    expect(allowed.length).toBe(0);
  } finally {
    await writeFile(doctorEnvFile, previous);
  }
});

// Round 3, ruling 5: a Setup fix obeys the same check. A refused fix writes
// nothing and leaves one deny row.
test("an admin's Setup fix that would lower who checks sign-ins is refused with 409 and one sign_in_check_lowered deny row, and writes nothing", async () => {
  const previous = await readFile(doctorEnvFile, "utf8");
  const tunnel = [
    "PORT=4174",
    "HOST=127.0.0.1",
    "DECKTERM_PUBLISH_MODE=cloudflare-tunnel",
    "CF_ACCESS_REQUIRED=0",
    "TRUSTED_ORIGINS=https://deckterm.example.com",
    "",
  ].join("\n");
  await writeFile(doctorEnvFile, tunnel);
  try {
    const res = await app.fetch(
      new Request("http://deckterm.test/api/onboarding/remediate", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ remediationId: "publish-mode", profile: "nginx" }),
      }),
    );
    expect(res.status).toBe(409);
    const body = await res.json();
    expect(body.reason).toBe("sign_in_check_lowered");
    expect(body.error).toContain("DeckTerm does not lower its own sign-in check from the page");
    expect(await readFile(doctorEnvFile, "utf8")).toBe(tunnel);

    const rows = queryAudit(
      "action = ? and resource_id = ?",
      "onboarding.remediate",
      "publish-mode",
    );
    expect(rows.length).toBe(1);
    expect(rows[0].decision).toBe("deny");
    expect(rows[0].reason).toBe("sign_in_check_lowered");
  } finally {
    await writeFile(doctorEnvFile, previous);
  }
});


// ── Round 5 (findings 1, 2, 3): one lock and one audit row per attempt ──────
//
// Reading the settings, building the changes, checking and writing happen
// under one lock for Apply and every Setup fix, and each attempt's one audit
// row is written from the decision made there: allow when it was written,
// deny with the refusal's reason when it was refused. Each attempt here
// carries its own publicOrigin, which the row's data keeps.

const ACCESS_OFF_SETTINGS = [
  "PORT=4174",
  "HOST=127.0.0.1",
  "DECKTERM_PUBLISH_MODE=cloudflare-access",
  "CF_ACCESS_REQUIRED=0",
  "CF_ACCESS_TEAM_NAME=example-team",
  "CF_ACCESS_AUD=example-audience",
  "TRUSTED_ORIGINS=https://deckterm.example.com",
  "",
].join("\n");

function attemptRows(origin: string) {
  return queryAudit("json_extract(data_json, '$.publicOrigin') = ?", origin);
}

async function post(path: string, body: Record<string, unknown>): Promise<Response> {
  return await app.fetch(
    new Request(`http://deckterm.test${path}`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(body),
    }),
  );
}

// Runs `first`; when it has read the settings (inside the lock), starts
// `second` and gives it as long as it needs, up to 300 ms (without the
// lock it would finish there).
async function interleaved(
  first: () => Promise<Response>,
  second: () => Promise<Response>,
): Promise<[Response, Response]> {
  const doctor = await import("./onboarding-doctor");
  let secondRun = null as Promise<Response> | null;
  doctor.settingsWriteTestHooks.afterSettingsRead = async () => {
    doctor.settingsWriteTestHooks.afterSettingsRead = undefined;
    secondRun = second();
    await Promise.race([secondRun, Bun.sleep(300)]);
  };
  try {
    const firstRes = await first();
    return [firstRes, await secondRun!];
  } finally {
    doctor.settingsWriteTestHooks.afterSettingsRead = undefined;
  }
}

async function withSettings<T>(content: string, run: () => Promise<T>): Promise<T> {
  const previous = await readFile(doctorEnvFile, "utf8");
  const previousScript = process.env.DECKTERM_DOCTOR_SCRIPT;
  // The report after a write runs a doctor script: a stub, so nothing here
  // reaches a real server.
  const stub = join(allowedRoot, "doctor-stub.sh");
  await writeFile(stub, "#!/bin/sh\necho 'DeckTerm doctor'\n", { mode: 0o755 });
  const previousLifecycle = process.env.DECKTERM_DOCTOR_LIFECYCLE;
  process.env.DECKTERM_DOCTOR_SCRIPT = stub;
  process.env.DECKTERM_DOCTOR_LIFECYCLE = "0";
  await writeFile(doctorEnvFile, content);
  try {
    return await run();
  } finally {
    await writeFile(doctorEnvFile, previous);
    if (previousScript === undefined) delete process.env.DECKTERM_DOCTOR_SCRIPT;
    else process.env.DECKTERM_DOCTOR_SCRIPT = previousScript;
    if (previousLifecycle === undefined) delete process.env.DECKTERM_DOCTOR_LIFECYCLE;
    else process.env.DECKTERM_DOCTOR_LIFECYCLE = previousLifecycle;
  }
}

test("two interleaved requests: a raising Setup fix and an Apply that lowers after it end with the higher rank kept, one allow row and one deny row", async () => {
  await withSettings(ACCESS_OFF_SETTINGS, async () => {
    const [fixRes, applyRes] = await interleaved(
      () =>
        post("/api/onboarding/remediate", {
          remediationId: "cloudflare-access",
          profile: "cloudflare-access",
          cfAccessTeamName: "example-team",
          cfAccessAud: "example-audience",
          publicOrigin: "https://race-fix.example.com",
        }),
      () =>
        post("/api/onboarding/apply", {
          profile: "cloudflare-tunnel",
          publicOrigin: "https://race-apply.example.com",
        }),
    );
    expect(fixRes.status).toBe(200);
    expect(applyRes.status).toBe(409);
    expect((await applyRes.json()).reason).toBe("sign_in_check_lowered");

    const after = await readFile(doctorEnvFile, "utf8");
    expect(after).toContain("DECKTERM_PUBLISH_MODE=cloudflare-access");
    expect(after).toContain("CF_ACCESS_REQUIRED=1");

    const fixRows = attemptRows("https://race-fix.example.com");
    expect(fixRows.map((row) => [row.action, row.decision, row.reason])).toEqual([
      ["onboarding.remediate", "allow", "role_admin"],
    ]);
    const applyRows = attemptRows("https://race-apply.example.com");
    expect(applyRows.map((row) => [row.action, row.decision, row.reason])).toEqual([
      ["onboarding.apply", "deny", "sign_in_check_lowered"],
    ]);
  });
});

test("a refusal never has an allow row: with the Apply first and the fix started inside it, each attempt's one row matches its answer", async () => {
  await withSettings(ACCESS_OFF_SETTINGS, async () => {
    const [applyRes, fixRes] = await interleaved(
      () =>
        post("/api/onboarding/apply", {
          profile: "cloudflare-tunnel",
          publicOrigin: "https://race2-apply.example.com",
        }),
      () =>
        post("/api/onboarding/remediate", {
          remediationId: "cloudflare-access",
          profile: "cloudflare-access",
          cfAccessTeamName: "example-team",
          cfAccessAud: "example-audience",
          publicOrigin: "https://race2-fix.example.com",
        }),
    );
    for (const [res, origin] of [
      [applyRes, "https://race2-apply.example.com"],
      [fixRes, "https://race2-fix.example.com"],
    ] as const) {
      const rows = attemptRows(origin);
      expect(rows.length).toBe(1);
      if (res.status === 200) {
        expect(rows[0].decision).toBe("allow");
      } else {
        expect(res.status).toBe(409);
        expect(rows[0].decision).toBe("deny");
        expect(rows[0].reason).toBe((await res.json()).reason);
      }
    }
  });
});

test.skipIf(process.getuid?.() === 0)(
  "an unreadable settings file answers Apply with 409 settings_unreadable and one deny row, and writes nothing",
  async () => {
    await withSettings(ACCESS_OFF_SETTINGS, async () => {
      await chmod(doctorEnvFile, 0o000);
      let res: Response;
      try {
        res = await post("/api/onboarding/apply", {
          profile: "cloudflare-access",
          publicOrigin: "https://unreadable.example.com",
        });
      } finally {
        await chmod(doctorEnvFile, 0o600);
      }
      expect(res.status).toBe(409);
      const body = await res.json();
      expect(body.reason).toBe("settings_unreadable");
      expect(body.error).toStartWith("Not applied: DeckTerm could not read its settings file ");
      expect(await readFile(doctorEnvFile, "utf8")).toBe(ACCESS_OFF_SETTINGS);
      const rows = attemptRows("https://unreadable.example.com");
      expect(rows.map((row) => [row.decision, row.reason])).toEqual([["deny", "settings_unreadable"]]);
    });
  },
);
