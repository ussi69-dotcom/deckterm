import { ApiRequest as Request } from "./test-support/api-request";
import { afterAll, beforeAll, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { chmod, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import {
  createInvitedUser,
  grantScopedCapability,
  initializeFoundationState,
} from "./services/foundation-state";

// Edge-trusted cloudflare-tunnel mode shares the module-level foundation-state
// singleton in server.ts plus process-wide DECKTERM_PUBLISH_MODE, so this runs
// as its own `bun test` invocation (see foundation-c2.test.ts / foundation-bootstrap.test.ts).
//
// The foundation is intentionally left UN-bootstrapped: in tunnel mode the edge
// already authenticated the human, so host-access must be allowed even with no
// bootstrap/grant. This mirrors prod, where promoting the foundation must not
// lock out an existing edge-protected deployment. Only the last test of this
// file creates the first owner, because disabling a person needs one.
//
// Since 18 December 2026 (finding F1 of the security scan of 17 December, the
// owner's ruling) "the edge authenticated the human" has to show on the
// request: one with no e-mail header is refused with 401 before any route,
// and only the health answer stays open. The header itself is still not
// verified (anyone who can reach the port can write one).

let stateDir: string;
let allowedRoot: string;
let outsideRoot: string;
let app: { fetch: (req: Request) => Response | Promise<Response> };
const ISOLATED_ENV_KEYS = [
  "DECKTERM_STATE_DIR",
  "ALLOWED_FILE_ROOTS",
  "DECKTERM_PUBLISH_MODE",
  "DECKTERM_LEGACY_NO_BOOTSTRAP",
  "CF_ACCESS_REQUIRED",
  "DECKTERM_DOCTOR_SCRIPT",
  "DECKTERM_DOCTOR_ENV",
  "DECKTERM_DOCTOR_LIFECYCLE",
  "TRUSTED_ORIGINS",
] as const;
const previousEnv: Record<string, string | undefined> = {};
for (const key of ISOLATED_ENV_KEYS) {
  previousEnv[key] = process.env[key];
}

beforeAll(async () => {
  const home = process.env.HOME || "/tmp";
  stateDir = await mkdtemp(join(home, ".deckterm-tunnel-state-"));
  allowedRoot = await mkdtemp(join(home, ".deckterm-tunnel-root-"));
  outsideRoot = await mkdtemp(join(home, ".deckterm-tunnel-outside-"));
  await writeFile(join(allowedRoot, "hello.txt"), "hi");

  process.env.DECKTERM_STATE_DIR = stateDir;
  process.env.ALLOWED_FILE_ROOTS = allowedRoot;
  process.env.DECKTERM_PUBLISH_MODE = "cloudflare-tunnel";
  process.env.CF_ACCESS_REQUIRED = "0";
  // A shell inside a DeckTerm dev terminal inherits the service's
  // DECKTERM_LEGACY_NO_BOOTSTRAP=1, which short-circuits requireFileAccess
  // before the edge_trusted_tunnel audit path this test asserts.
  delete process.env.DECKTERM_LEGACY_NO_BOOTSTRAP;

  // Initialize state but do NOT bootstrap: edge-trust must allow regardless.
  const state = await initializeFoundationState({
    stateDir,
    allowedFileRoots: [allowedRoot],
    env: {},
  });
  state.db.close();

  const { createWebApp } = await import("./server");
  app = createWebApp();
});

afterAll(async () => {
  for (const key of ISOLATED_ENV_KEYS) {
    if (previousEnv[key] === undefined) {
      delete process.env[key];
    } else {
      process.env[key] = previousEnv[key];
    }
  }
  await Promise.all(
    [stateDir, allowedRoot, outsideRoot].map((dir) =>
      rm(dir, { recursive: true, force: true }),
    ),
  );
});

function queryAudit(
  where: string,
  ...params: unknown[]
): Array<Record<string, unknown>> {
  const db = new Database(join(stateDir, "deckterm.db"), { readonly: true });
  try {
    return db
      .query(`select * from audit_events where ${where}`)
      .all(...(params as any[])) as Array<Record<string, unknown>>;
  } finally {
    db.close();
  }
}

test("edge-trusted tunnel mode allows host-access without bootstrap and audits the edge identity", async () => {
  const res = await app.fetch(
    new Request(
      `http://deckterm.test/api/browse?path=${encodeURIComponent(allowedRoot)}`,
      {
        headers: { "Cf-Access-Authenticated-User-Email": "lukas@example.com" },
      },
    ),
  );
  expect(res.status).toBe(200);

  const rows = queryAudit("reason = ?", "edge_trusted_tunnel");
  expect(rows.length).toBeGreaterThan(0);
  expect(rows[0].decision).toBe("allow");
  expect(rows[0].actor_user_id).toBe("lukas@example.com");
});

test("edge-trusted tunnel mode does not widen filesystem scope: a forbidden root is still denied", async () => {
  // The root allowlist is enforced before the capability gate, so edge-trust
  // must not let a tunnel actor reach a path outside the registered roots.
  const res = await app.fetch(
    new Request("http://deckterm.test/api/tasks", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "Cf-Access-Authenticated-User-Email": "lukas@example.com",
      },
      body: JSON.stringify({
        title: "Forbidden root task",
        description: "Outside the allowed roots; must be rejected.",
        projectRoot: outsideRoot,
        useWorktree: false,
      }),
    }),
  );
  expect(res.status).toBe(403);
});

test("the doctor in tunnel mode does not hand the admin check to whoever the edge let in", async () => {
  // Edge trust opens host access, not the administrators' overview: the
  // admin-see-and-end check names the administrators and counts other
  // people's sessions, so it needs an enabled owner or admin. None exists
  // here (the foundation is not bootstrapped).
  const res = await app.fetch(
    new Request("http://deckterm.test/api/onboarding/doctor", {
      headers: { "Cf-Access-Authenticated-User-Email": "lukas@example.com" },
    }),
  );
  expect(res.status).toBe(200);
  const body = (await res.json()) as { checks: Array<{ id: string }> };
  expect(Array.isArray(body.checks)).toBe(true);
  expect(body.checks.map((check) => check.id)).not.toContain(
    "admin-see-and-end",
  );
});

// ---------------------------------------------------------------------------
// No e-mail header, no entry (finding F1 of the security scan).
// ---------------------------------------------------------------------------

// What the page's own client sends with every request; without it a
// mutating request would be refused by the browser boundary (403) and the
// tests below would prove nothing about identity.
const PAGE_MARKER = { "X-DeckTerm-Request": "1" };
const NO_IDENTITY: Array<Record<string, string>> = [
  {},
  { "Cf-Access-Authenticated-User-Email": "" },
  { "Cf-Access-Authenticated-User-Email": "   " },
];

function auditRowCount(): number {
  return queryAudit("1 = 1").length;
}

test("a request with no e-mail header is refused with 401: an API route, the doctor, the page and its files", async () => {
  const rowsBefore = auditRowCount();
  for (const identity of NO_IDENTITY) {
    for (const path of [
      "/api/onboarding/doctor",
      `/api/browse?path=${encodeURIComponent(allowedRoot)}`,
      "/api/foundation/status",
      "/api/settings",
      "/api/settings/paths",
      "/api/terminals",
      "/",
      "/index.html",
      "/app.js",
      "/styles.css",
      "/no-such-file",
    ]) {
      const res = await app.fetch(
        new Request(`http://deckterm.test${path}`, {
          headers: { ...PAGE_MARKER, ...identity },
        }),
      );
      expect([path, res.status]).toEqual([path, 401]);
      expect(await res.text()).toBe("Unauthorized");
      // Nothing may keep this answer: once the edge names the person, the
      // same address has to answer at once.
      expect(res.headers.get("cache-control")).toContain("no-store");
    }
  }
  // A refused request leaves no audit row: a flood from outside must not be
  // able to fill the database. The journal gets a line, at most one a minute.
  expect(auditRowCount()).toBe(rowsBefore);
});

test("every registered route refuses a request with no e-mail header; only the health answer stays open", async () => {
  // The allowlist, written out: what a caller with no identity may read.
  // /api/health: the release driver (deploy, upgrade, rollback), the
  // installer and the doctor read it over loopback, where no edge adds a
  // header (backend/health-allowlist.test.ts for the same rule in
  // cloudflare-access mode).
  const OPEN_WITHOUT_IDENTITY = new Set(["/api/health"]);
  const routes = (
    app as unknown as { routes: Array<{ method: string; path: string }> }
  ).routes;
  const seen = new Set<string>();
  const open: string[] = [];
  let tried = 0;
  for (const route of routes) {
    // Middleware is registered as ALL on a pattern; a route registered with
    // app.all() on one path is tried as GET.
    if (route.path.includes("*")) continue;
    const method = route.method === "ALL" ? "GET" : route.method;
    const path = route.path.replace(/:[A-Za-z0-9_]+(\{[^}]*\})?/g, "x");
    const key = `${method} ${path}`;
    if (seen.has(key)) continue;
    seen.add(key);
    tried += 1;
    const withBody = !["GET", "HEAD"].includes(method);
    const res = await app.fetch(
      new Request(`http://deckterm.test${path}`, {
        method,
        headers: {
          ...PAGE_MARKER,
          ...(withBody ? { "content-type": "application/json" } : {}),
        },
        ...(withBody ? { body: "{}" } : {}),
      }),
    );
    if (OPEN_WITHOUT_IDENTITY.has(path)) {
      expect([key, res.status]).toEqual([key, 200]);
      continue;
    }
    if (res.status !== 401) open.push(`${key} -> ${res.status}`);
  }
  expect(open).toEqual([]);
  // The sweep saw the routes it is about (a guard against a list that is
  // silently empty or holds only middleware).
  expect(tried).toBeGreaterThanOrEqual(80);
  for (const known of [
    "GET /api/health",
    "POST /api/terminals",
    "GET /api/browse",
    "GET /api/settings",
    "POST /api/bootstrap",
    "GET /api/onboarding/doctor",
    "POST /api/onboarding/apply",
    "GET /api/git/status",
    "POST /api/files/upload",
  ]) {
    expect(seen.has(known) ? known : `missing: ${known}`).toBe(known);
  }
});

test("the health answer needs no identity, to read it and nothing else", async () => {
  const res = await app.fetch(new Request("http://deckterm.test/api/health"));
  expect(res.status).toBe(200);
  expect(((await res.json()) as { status: string }).status).toBe("ok");
  // The same address after the URL parser has read it.
  for (const path of ["/api/health?x=1", "/api/x/../health"]) {
    const same = await app.fetch(new Request(`http://deckterm.test${path}`));
    expect([path, same.status]).toEqual([path, 200]);
  }
  const head = await app.fetch(
    new Request("http://deckterm.test/api/health", { method: "HEAD" }),
  );
  expect(head.status).toBe(200);
  // Any other method on it, and every address that only looks like it.
  for (const method of ["POST", "PUT", "PATCH", "DELETE", "PROPFIND"]) {
    const other = await app.fetch(
      new Request("http://deckterm.test/api/health", {
        method,
        headers: PAGE_MARKER,
      }),
    );
    expect([method, other.status]).toEqual([method, 401]);
  }
  for (const path of [
    "/api/health/",
    "//api/health",
    "/API/HEALTH",
    "/api/health%2F",
    "/api/health%2Fx",
    "/api/healthz",
    "/api/health/x",
    "/api/health;x=1",
    "/api/health%00",
    "/ws/other",
    "/ws/",
  ]) {
    const near = await app.fetch(
      new Request(`http://deckterm.test${path}`, { headers: PAGE_MARKER }),
    );
    expect([path, near.status]).toEqual([path, 401]);
  }
});

test("the checks that come before identity keep their own answers: a preflight, and a change without the page's marker", async () => {
  // hono/cors answers an OPTIONS request itself; the answer carries no data.
  // (From an origin the server does not trust the browser boundary refuses
  // it first, with 403.)
  const preflight = await app.fetch(
    new Request("http://deckterm.test/api/terminals", { method: "OPTIONS" }),
  );
  expect(preflight.status).toBe(204);
  expect(await preflight.text()).toBe("");
  const foreign = await app.fetch(
    new Request("http://deckterm.test/api/terminals", {
      method: "OPTIONS",
      headers: {
        Origin: "https://elsewhere.example",
        "Access-Control-Request-Method": "POST",
      },
    }),
  );
  expect(foreign.status).toBe(403);
  // The browser boundary refuses a changing request without the page's
  // marker before identity is asked: 403, and nothing of the route runs.
  const unmarked = await app.fetch(
    new globalThis.Request("http://deckterm.test/api/terminals", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: "{}",
    }),
  );
  expect(unmarked.status).toBe(403);
});

test("a terminal socket with no e-mail header is refused; with the header it belongs to the named person", async () => {
  const { authenticateWebSocketRequest } = await import("./server");
  for (const identity of NO_IDENTITY) {
    const refused = await authenticateWebSocketRequest(
      new Request("http://deckterm.test/ws/terminals/some-id", {
        headers: { Upgrade: "websocket", ...identity },
      }),
    );
    expect(refused.ok).toBe(false);
    expect(refused.status).toBe(401);
    expect(refused.ownerId).toBe("");
  }
  const named = await authenticateWebSocketRequest(
    new Request("http://deckterm.test/ws/terminals/some-id", {
      headers: {
        Upgrade: "websocket",
        "Cf-Access-Authenticated-User-Email": "lukas@example.com",
      },
    }),
  );
  expect(named.ok).toBe(true);
  expect(named.ownerId).toBe("lukas@example.com");
  expect(named.actor?.source).toBe("cloudflare_tunnel");
});

test("with the header the same routes answer as before: the page, a setting, the folder list", async () => {
  const headers = {
    ...PAGE_MARKER,
    "Cf-Access-Authenticated-User-Email": "lukas@example.com",
  };
  for (const path of [
    "/",
    "/api/foundation/status",
    `/api/browse?path=${encodeURIComponent(allowedRoot)}`,
  ]) {
    const res = await app.fetch(
      new Request(`http://deckterm.test${path}`, { headers }),
    );
    expect([path, res.status]).toEqual([path, 200]);
  }
});

// ---------------------------------------------------------------------------
// A disabled person. Keep this test last: it creates the first owner.
// ---------------------------------------------------------------------------

test("a disabled person is refused by Setup and sees no folder path; everyone else in this mode uses Setup as before", async () => {
  const OWNER = "lukas@example.com";
  // Two people whose tunnel login resolves to a person: one whose person id
  // is the e-mail address itself, one whose person id is an id of its own.
  const BY_ADDRESS = "former@example.com";
  const BY_IDENTITY = "second@example.com";
  // A login with no person row: the usual case in this mode.
  const NO_ROW = "guest@example.com";
  const call = (email: string, method: string, path: string, body?: unknown) =>
    app.fetch(
      new Request(`http://deckterm.test${path}`, {
        method,
        headers: {
          "content-type": "application/json",
          "Cf-Access-Authenticated-User-Email": email,
        },
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      }),
    );
  const ok = async (email: string, method: string, path: string, body?: unknown) => {
    const res = await call(email, method, path, body);
    const text = await res.text();
    expect([path, res.status, res.status === 200 ? "" : text]).toEqual([path, 200, ""]);
    return JSON.parse(text);
  };

  // The settings file Setup writes, with one line each request would change.
  const settingsDir = await mkdtemp(join(process.env.HOME || "/tmp", ".deckterm-tunnel-settings-"));
  const settingsFile = join(settingsDir, "settings.env");
  const doctorScript = join(settingsDir, "doctor.sh");
  const settings = [
    "PORT=4174",
    "HOST=0.0.0.0",
    "DECKTERM_PUBLISH_MODE=cloudflare-tunnel",
    "CF_ACCESS_REQUIRED=0",
    "TRUSTED_ORIGINS=https://deckterm.example.com",
    "",
  ].join("\n");
  await writeFile(settingsFile, settings);
  // A doctor script that names the folders, as the real one can.
  await writeFile(
    doctorScript,
    [
      "#!/usr/bin/env bash",
      "echo 'DeckTerm doctor'",
      `echo 'OK: folder ${allowedRoot} and state ${stateDir}'`,
      "",
    ].join("\n"),
  );
  await chmod(doctorScript, 0o755);
  process.env.DECKTERM_DOCTOR_SCRIPT = doctorScript;
  process.env.DECKTERM_DOCTOR_ENV = settingsFile;
  process.env.DECKTERM_DOCTOR_LIFECYCLE = "0";

  const APPLY = ["/api/onboarding/apply", { profile: "cloudflare-tunnel" }] as const;
  const REMEDIATE = [
    "/api/onboarding/remediate",
    { remediationId: "bind-localhost", profile: "cloudflare-tunnel" },
  ] as const;
  const mayUseSetup = async (email: string) => {
    const status = await ok(email, "GET", "/api/foundation/status");
    expect([email, status.auth.maySetup]).toEqual([email, true]);
    expect(status.roots.map((root: { path: string }) => root.path)).toEqual([allowedRoot]);
    const envInfo = JSON.stringify(await ok(email, "GET", "/api/settings/env-info"));
    expect(envInfo).toContain(allowedRoot);
    expect(envInfo).toContain(stateDir);
    expect(JSON.stringify(await ok(email, "GET", "/api/onboarding/doctor"))).toContain(allowedRoot);
    for (const [path, body] of [APPLY, REMEDIATE]) {
      await writeFile(settingsFile, settings);
      await ok(email, "POST", path, body);
      expect([path, await readFile(settingsFile, "utf8")]).not.toEqual([path, settings]);
    }
    await writeFile(settingsFile, settings);
  };

  try {
    // Before the first owner exists, and after.
    await mayUseSetup(NO_ROW);
    const before = await ok(OWNER, "GET", "/api/foundation/status");
    await ok(OWNER, "POST", "/api/bootstrap", {
      token: (await readFile(before.bootstrap.tokenPath, "utf8")).trim(),
    });

    const db = new Database(join(stateDir, "deckterm.db"));
    let secondId: string;
    try {
      // A server-wide grant kept from an earlier release, held by an address
      // with no person row: the owner's review of it can disable the holder.
      grantScopedCapability(db, {
        userId: BY_ADDRESS,
        capability: "root.use",
        resourceType: "*",
        resourceId: "*",
      });
      secondId = createInvitedUser(db, {
        provider: "cloudflare_tunnel",
        issuer: "",
        subject: BY_IDENTITY,
        email: BY_IDENTITY,
        role: "member",
      }).user.id;
    } finally {
      db.close();
    }
    for (const email of [OWNER, NO_ROW, BY_ADDRESS, BY_IDENTITY]) await mayUseSetup(email);

    await ok(OWNER, "POST", "/api/grants/review", {
      principalId: BY_ADDRESS,
      decision: "disable",
    });
    await ok(OWNER, "PATCH", `/api/users/${secondId}`, { disabled: true });

    const seen: unknown[] = [];
    for (const [email, personId] of [[BY_ADDRESS, BY_ADDRESS], [BY_IDENTITY, secondId]]) {
      for (const [path, body] of [APPLY, REMEDIATE]) {
        const res = await call(email, "POST", path, body);
        const refused = (await res.json()) as { reason?: string };
        const rows = queryAudit(
          "action = 'account.refused' and resource_id = ? and actor_user_id = ? and decision = 'deny'",
          `POST ${path}`,
          personId,
        );
        seen.push([path, res.status, refused.reason, await readFile(settingsFile, "utf8") === settings, rows.map((row) => row.reason)]);
        await writeFile(settingsFile, settings);
      }
      const status = await ok(email, "GET", "/api/foundation/status");
      expect(status.auth.user).toMatchObject({ id: personId, disabled: true });
      seen.push(["maySetup", status.auth.maySetup]);
      for (const path of [
        "/api/foundation/status",
        "/api/settings/env-info",
        "/api/onboarding/doctor",
      ]) {
        const res = await call(email, "GET", path);
        const text = await res.text();
        const folders = [allowedRoot, stateDir, process.env.HOME as string];
        seen.push([path, res.status, folders.filter((folder) => text.includes(folder)).length]);
      }
    }
    const refusedPerson = [
      [APPLY[0], 403, "user_disabled", true, ["user_disabled"]],
      [REMEDIATE[0], 403, "user_disabled", true, ["user_disabled"]],
      ["maySetup", false],
      ["/api/foundation/status", 200, 0],
      ["/api/settings/env-info", 403, 0],
      ["/api/onboarding/doctor", 403, 0],
    ];
    expect(seen).toEqual([...refusedPerson, ...refusedPerson]);

    // The others are not touched by it.
    for (const email of [OWNER, NO_ROW]) await mayUseSetup(email);
  } finally {
    await rm(settingsDir, { recursive: true, force: true });
  }
}, 60_000);
