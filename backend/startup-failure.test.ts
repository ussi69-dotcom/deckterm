import { Database } from "bun:sqlite";
import { afterEach, expect, test } from "bun:test";
import { once } from "node:events";
import net from "node:net";
import { chmod, mkdir, mkdtemp, rm } from "node:fs/promises";
import { join } from "node:path";
import { initializeFoundationState } from "./services/foundation-state";
import { existsSync } from "node:fs";
import { writeFile as writeOidcFile } from "node:fs/promises";
import { createTestClientCredential } from "./oidc-test-issuer";

const childProcesses = new Set<Bun.Subprocess>();
const tempStateDirs: string[] = [];

afterEach(async () => {
  for (const child of childProcesses) {
    child.kill();
    try {
      await child.exited;
    } catch {
      // Ignore shutdown races during cleanup.
    }
  }
  childProcesses.clear();

  await Promise.all(
    tempStateDirs
      .splice(0)
      .map((dir) => rm(dir, { recursive: true, force: true })),
  );
});

/**
 * Every spawned child MUST get its own DECKTERM_STATE_DIR: `bun run` in the
 * child auto-loads the repo .env, so an unpinned child boots against the REAL
 * dev state dir and its startup reconciliation mutates live session rows
 * (observed 2026-07-16: a raw-mode child ended the dev instance's active
 * tmux session row).
 */
async function isolatedStateDir(): Promise<string> {
  const home = process.env.HOME || "/tmp";
  const stateDir = await mkdtemp(join(home, ".deckterm-isolated-state-"));
  tempStateDirs.push(stateDir);
  return stateDir;
}

/** Allocates a free TCP port by binding to port 0 and immediately closing. */
async function getFreePort(): Promise<number> {
  return await new Promise((resolve, reject) => {
    const srv = net.createServer();
    srv.on("error", reject);
    srv.listen(0, "127.0.0.1", () => {
      const address = srv.address();
      if (!address || typeof address === "string") {
        srv.close();
        reject(new Error("Failed to allocate free port"));
        return;
      }
      const port = address.port;
      srv.close((err) => (err ? reject(err) : resolve(port)));
    });
  });
}

// B3 §1.6 multiuser enablement gate (DECKTERM_OS_ISOLATION=1) — startup-failure
// child-process fixtures. Seeding runs `initializeFoundationState` directly
// against a temp state dir (running migrations, including B3's migration 5),
// then writes rows via raw SQL matching the post-migration-5 `users` /
// `scoped_grants` shape, and closes the db before the child process (which
// re-opens the same on-disk sqlite file) is spawned.
async function seedGateStateDir(seed: (db: Database) => void): Promise<string> {
  const home = process.env.HOME || "/tmp";
  const stateDir = await mkdtemp(join(home, ".deckterm-gate-state-"));
  tempStateDirs.push(stateDir);

  const state = await initializeFoundationState({
    stateDir,
    allowedFileRoots: [stateDir],
    env: process.env,
  });
  seed(state.db);
  state.db.close();

  return stateDir;
}

function insertGateUser(
  db: Database,
  opts: { id: string; role: "owner" | "admin" | "member"; reviewed: boolean },
): void {
  const ts = new Date().toISOString();
  db.query(
    `INSERT INTO users
      (id, email, display_name, role, disabled, multiuser_reviewed_at, created_at, updated_at)
     VALUES (?, ?, ?, ?, 0, ?, ?, ?)`,
  ).run(
    opts.id,
    `${opts.id}@example.test`,
    opts.id,
    opts.role,
    opts.reviewed ? ts : null,
    ts,
    ts,
  );
}

/**
 * Inserts a wildcard scoped_grants row. `principalId` need not have a
 * `users` row (the orphan-principal case, plan §6/Codex #3): the FK is
 * toggled off for the insert, matching foundation-users-state.test.ts's
 * orphan-principal fixture pattern.
 */
function insertGateWildcardGrant(db: Database, principalId: string): void {
  const ts = new Date().toISOString();
  db.exec("PRAGMA foreign_keys = OFF");
  try {
    db.query(
      `INSERT INTO scoped_grants
        (id, user_id, capability, resource_type, resource_id, created_at, updated_at)
       VALUES (?, ?, 'terminal.create', '*', '*', ?, ?)`,
    ).run(`grant_${principalId}`, principalId, ts, ts);
  } finally {
    db.exec("PRAGMA foreign_keys = ON");
  }
}

async function spawnGateChild(opts: {
  stateDir: string;
  isolation: "1" | undefined;
  port: number;
  // Fix 8 test support: when set, forces DECKTERM_LEGACY_NO_BOOTSTRAP=1 plus
  // one of isLegacyBootstrapBypassAllowed's required env markers
  // (DECKTERM_RUNTIME_ENV=development) so the bypass is deterministically
  // active regardless of what the parent shell happens to have exported —
  // when unset, both are explicitly cleared for the same reason (existing
  // gate tests must not flip outcomes if the ambient environment leaks
  // DECKTERM_LEGACY_NO_BOOTSTRAP=1, per CLAUDE.md's known interactive-shell
  // env-leak note).
  legacyBypass?: "1";
}): Promise<{ exitCode: number | null; stdout: string; stderr: string }> {
  const env: Record<string, string | undefined> = {
    ...process.env,
    HOST: "127.0.0.1",
    PORT: String(opts.port),
    TMUX_BACKEND: "0",
    CF_ACCESS_REQUIRED: "0",
    CF_ACCESS_TEAM_NAME: "",
    CF_ACCESS_AUD: "",
    DECKTERM_STATE_DIR: opts.stateDir,
    DECKTERM_OS_ISOLATION: opts.isolation,
  };
  if (!opts.isolation) delete env.DECKTERM_OS_ISOLATION;
  if (opts.legacyBypass) {
    env.DECKTERM_LEGACY_NO_BOOTSTRAP = opts.legacyBypass;
    env.DECKTERM_RUNTIME_ENV = "development";
  } else {
    delete env.DECKTERM_LEGACY_NO_BOOTSTRAP;
  }

  const child = Bun.spawn(["bun", "run", "backend/index.ts"], {
    cwd: process.cwd(),
    env,
    stderr: "pipe",
    stdout: "pipe",
  });
  childProcesses.add(child);

  const exitCode = await Promise.race([
    child.exited,
    new Promise<null>((resolve) => setTimeout(() => resolve(null), 3000)),
  ]);

  if (exitCode === null) {
    // Still running after the grace period — treat as "started" and poll
    // health before tearing it down.
    let healthy = false;
    for (let attempt = 0; attempt < 20 && !healthy; attempt++) {
      try {
        const res = await fetch(`http://127.0.0.1:${opts.port}/api/health`);
        healthy = res.ok;
      } catch {
        // Not listening yet.
      }
      if (!healthy) await new Promise((r) => setTimeout(r, 150));
    }
    child.kill();
    await child.exited.catch(() => {});
    childProcesses.delete(child);
    const stdout = await new Response(child.stdout).text();
    const stderr = await new Response(child.stderr).text();
    return { exitCode: healthy ? 0 : null, stdout, stderr };
  }

  childProcesses.delete(child);
  const stdout = await new Response(child.stdout).text();
  const stderr = await new Response(child.stderr).text();
  return { exitCode, stdout, stderr };
}

test("server exits when startup fails because the port is already in use", async () => {
  const blocker = net.createServer();
  blocker.listen(0, "127.0.0.1");
  await once(blocker, "listening");

  const address = blocker.address();
  if (!address || typeof address === "string") {
    throw new Error("Failed to allocate blocker port");
  }

  const child = Bun.spawn(["bun", "run", "backend/index.ts"], {
    cwd: process.cwd(),
    env: {
      ...process.env,
      HOST: "127.0.0.1",
      PORT: String(address.port),
      TMUX_BACKEND: "0",
      CF_ACCESS_REQUIRED: "0",
      CF_ACCESS_TEAM_NAME: "",
      CF_ACCESS_AUD: "",
      DECKTERM_STATE_DIR: await isolatedStateDir(),
    },
    stderr: "pipe",
    stdout: "pipe",
  });
  childProcesses.add(child);

  const exitCode = await Promise.race([
    child.exited,
    new Promise<number>((_, reject) =>
      setTimeout(() => reject(new Error("Startup process did not exit")), 3000),
    ),
  ]);

  const stderr = await new Response(child.stderr).text();
  const stdout = await new Response(child.stdout).text();

  await new Promise<void>((resolve, reject) =>
    blocker.close((err) => (err ? reject(err) : resolve())),
  );

  childProcesses.delete(child);

  expect(exitCode).not.toBe(0);
  expect(`${stdout}\n${stderr}`).toContain("EADDRINUSE");
});

test("server exits when CF_ACCESS_REQUIRED=1 but CF_ACCESS_TEAM_NAME is empty", async () => {
  const child = Bun.spawn(["bun", "run", "backend/index.ts"], {
    cwd: process.cwd(),
    env: {
      ...process.env,
      HOST: "127.0.0.1",
      PORT: "0",
      TMUX_BACKEND: "0",
      CF_ACCESS_REQUIRED: "1",
      CF_ACCESS_TEAM_NAME: "",
      CF_ACCESS_AUD: "any",
      DECKTERM_STATE_DIR: await isolatedStateDir(),
    },
    stderr: "pipe",
    stdout: "pipe",
  });
  childProcesses.add(child);

  const exitCode = await Promise.race([
    child.exited,
    new Promise<number>((_, reject) =>
      setTimeout(() => reject(new Error("Startup process did not exit")), 3000),
    ),
  ]);
  const stderr = await new Response(child.stderr).text();
  const stdout = await new Response(child.stdout).text();
  childProcesses.delete(child);

  expect(exitCode).not.toBe(0);
  expect(`${stdout}\n${stderr}`).toContain("CF_ACCESS_TEAM_NAME");
});

test("server exits when CF_ACCESS_REQUIRED=1 but CF_ACCESS_AUD is empty", async () => {
  const child = Bun.spawn(["bun", "run", "backend/index.ts"], {
    cwd: process.cwd(),
    env: {
      ...process.env,
      HOST: "127.0.0.1",
      PORT: "0",
      TMUX_BACKEND: "0",
      CF_ACCESS_REQUIRED: "1",
      CF_ACCESS_TEAM_NAME: "some-team",
      CF_ACCESS_AUD: "",
      DECKTERM_STATE_DIR: await isolatedStateDir(),
    },
    stderr: "pipe",
    stdout: "pipe",
  });
  childProcesses.add(child);

  const exitCode = await Promise.race([
    child.exited,
    new Promise<number>((_, reject) =>
      setTimeout(() => reject(new Error("Startup process did not exit")), 3000),
    ),
  ]);
  const stderr = await new Response(child.stderr).text();
  const stdout = await new Response(child.stdout).text();
  childProcesses.delete(child);

  expect(exitCode).not.toBe(0);
  expect(`${stdout}\n${stderr}`).toContain("CF_ACCESS_AUD");
});

// B3 §1.6 multiuser enablement gate (DECKTERM_OS_ISOLATION=1).

test("server exits when DECKTERM_OS_ISOLATION=1 and an admin is unreviewed", async () => {
  const stateDir = await seedGateStateDir((db) => {
    insertGateUser(db, { id: "owner_1", role: "owner", reviewed: true });
    insertGateUser(db, {
      id: "admin_unreviewed_1",
      role: "admin",
      reviewed: false,
    });
  });
  const port = await getFreePort();

  const { exitCode, stdout, stderr } = await spawnGateChild({
    stateDir,
    isolation: "1",
    port,
  });

  const combined = `${stdout}\n${stderr}`;
  expect(exitCode).not.toBe(0);
  expect(combined).toContain("unreviewed_admin");
  expect(combined).toContain("admin_unreviewed_1");
  expect(combined).toContain("/api/users/");
});

test("server exits when DECKTERM_OS_ISOLATION=1 and an orphan principal holds a wildcard grant", async () => {
  const stateDir = await seedGateStateDir((db) => {
    insertGateUser(db, { id: "owner_1", role: "owner", reviewed: true });
    insertGateWildcardGrant(db, "orphan_ghost_1");
  });
  const port = await getFreePort();

  const { exitCode, stdout, stderr } = await spawnGateChild({
    stateDir,
    isolation: "1",
    port,
  });

  const combined = `${stdout}\n${stderr}`;
  expect(exitCode).not.toBe(0);
  expect(combined).toContain("unreviewed_wildcard_grants");
  expect(combined).toContain("orphan_ghost_1");
});

test("server exits when DECKTERM_OS_ISOLATION=1 and no owner exists", async () => {
  const stateDir = await seedGateStateDir((db) => {
    insertGateUser(db, { id: "member_1", role: "member", reviewed: true });
  });
  const port = await getFreePort();

  const { exitCode, stdout, stderr } = await spawnGateChild({
    stateDir,
    isolation: "1",
    port,
  });

  const combined = `${stdout}\n${stderr}`;
  expect(exitCode).not.toBe(0);
  expect(combined).toContain("no_owner");
});

test("server starts when DECKTERM_OS_ISOLATION=1 and the multiuser state is clean", async () => {
  const stateDir = await seedGateStateDir((db) => {
    insertGateUser(db, { id: "owner_1", role: "owner", reviewed: true });
  });
  const port = await getFreePort();

  const { exitCode, stderr } = await spawnGateChild({
    stateDir,
    isolation: "1",
    port,
  });

  expect(exitCode).toBe(0);
  expect(stderr).not.toContain("multiuser enablement gate refused startup");
});

test("server exits when DECKTERM_OS_ISOLATION=1 and DECKTERM_LEGACY_NO_BOOTSTRAP=1 are combined (legacy_bypass_conflict)", async () => {
  const stateDir = await seedGateStateDir((db) => {
    insertGateUser(db, { id: "owner_1", role: "owner", reviewed: true });
  });
  const port = await getFreePort();

  const { exitCode, stdout, stderr } = await spawnGateChild({
    stateDir,
    isolation: "1",
    port,
    legacyBypass: "1",
  });

  const combined = `${stdout}\n${stderr}`;
  expect(exitCode).not.toBe(0);
  expect(combined).toContain("legacy_bypass_conflict");
  expect(combined).toContain("DECKTERM_LEGACY_NO_BOOTSTRAP");
});

// B2 §4.4.1: cloudflare-tunnel + non-loopback bind fail-closed.

test("server exits when DECKTERM_PUBLISH_MODE=cloudflare-tunnel binds a non-loopback host without the trust-proxy override", async () => {
  const child = Bun.spawn(["bun", "run", "backend/index.ts"], {
    cwd: process.cwd(),
    env: {
      ...process.env,
      HOST: "0.0.0.0",
      PORT: "0",
      TMUX_BACKEND: "0",
      CF_ACCESS_REQUIRED: "0",
      CF_ACCESS_TEAM_NAME: "",
      CF_ACCESS_AUD: "",
      DECKTERM_PUBLISH_MODE: "cloudflare-tunnel",
      DECKTERM_STATE_DIR: await isolatedStateDir(),
      // Public and proxy modes refuse to start without TRUSTED_ORIGINS, and that
      // check runs first. Set it so this test reaches the bind guard it targets
      // (it passed locally only because .env supplied a value).
      TRUSTED_ORIGINS: "https://deckterm.example.test",
      // Clear every dev/CI marker so the (production-only) guard actually runs,
      // and ensure the trust-proxy override is absent.
      CI: undefined,
      DECKTERM_RUNTIME_ENV: undefined,
      NODE_ENV: undefined,
      BUN_ENV: undefined,
      DECKTERM_DEV_INSECURE_LOCAL_ADMIN: undefined,
      DECKTERM_DANGEROUSLY_TRUST_PROXY_HEADERS: undefined,
      DECKTERM_LEGACY_NO_BOOTSTRAP: undefined,
    },
    stderr: "pipe",
    stdout: "pipe",
  });
  childProcesses.add(child);

  const exitCode = await Promise.race([
    child.exited,
    new Promise<number>((_, reject) =>
      setTimeout(() => reject(new Error("Startup process did not exit")), 3000),
    ),
  ]);
  const stderr = await new Response(child.stderr).text();
  const stdout = await new Response(child.stdout).text();
  childProcesses.delete(child);

  expect(exitCode).not.toBe(0);
  expect(`${stdout}\n${stderr}`).toContain("cloudflare-tunnel refuses to bind");
});

test("server starts when cloudflare-tunnel binds a loopback host (guard does not fire)", async () => {
  const port = await getFreePort();
  const child = Bun.spawn(["bun", "run", "backend/index.ts"], {
    cwd: process.cwd(),
    env: {
      ...process.env,
      HOST: "127.0.0.1",
      PORT: String(port),
      TMUX_BACKEND: "0",
      CF_ACCESS_REQUIRED: "0",
      CF_ACCESS_TEAM_NAME: "",
      CF_ACCESS_AUD: "",
      DECKTERM_PUBLISH_MODE: "cloudflare-tunnel",
      DECKTERM_STATE_DIR: await isolatedStateDir(),
      CI: undefined,
      DECKTERM_RUNTIME_ENV: undefined,
      NODE_ENV: undefined,
      BUN_ENV: undefined,
      DECKTERM_LEGACY_NO_BOOTSTRAP: undefined,
    },
    stderr: "pipe",
    stdout: "pipe",
  });
  childProcesses.add(child);

  const exitCode = await Promise.race([
    child.exited,
    new Promise<null>((resolve) => setTimeout(() => resolve(null), 3000)),
  ]);
  if (exitCode === null) {
    child.kill();
    await child.exited.catch(() => {});
    childProcesses.delete(child);
    // Started (still running after grace) — the loopback bind is allowed.
    expect(true).toBe(true);
    return;
  }
  const stderr = await new Response(child.stderr).text();
  childProcesses.delete(child);
  // If it exited, it must NOT be due to the tunnel guard.
  expect(stderr).not.toContain("cloudflare-tunnel refuses to bind");
});

test("server starts when DECKTERM_OS_ISOLATION is unset regardless of unreviewed multiuser state (zero behavior change)", async () => {
  const stateDir = await seedGateStateDir((db) => {
    insertGateUser(db, { id: "owner_1", role: "owner", reviewed: true });
    insertGateUser(db, {
      id: "admin_unreviewed_1",
      role: "admin",
      reviewed: false,
    });
    insertGateWildcardGrant(db, "orphan_ghost_1");
  });
  const port = await getFreePort();

  const { exitCode, stderr } = await spawnGateChild({
    stateDir,
    isolation: undefined,
    port,
  });

  expect(exitCode).toBe(0);
  expect(stderr).not.toContain("multiuser enablement gate refused startup");
});

// Installer plan slice 1: one start-up configuration check.

test("server reports every missing Cloudflare Access setting at once as plain lines, without a stack trace", async () => {
  const child = Bun.spawn(["bun", "run", "backend/index.ts"], {
    cwd: process.cwd(),
    env: {
      ...process.env,
      HOST: "127.0.0.1",
      PORT: "0",
      TMUX_BACKEND: "0",
      CF_ACCESS_REQUIRED: "1",
      CF_ACCESS_TEAM_NAME: "",
      CF_ACCESS_AUD: "",
      TRUSTED_ORIGINS: "",
      DECKTERM_PUBLISH_MODE: "",
      DECKTERM_OS_ISOLATION: "0",
      DECKTERM_STATE_DIR: await isolatedStateDir(),
    },
    stderr: "pipe",
    stdout: "pipe",
  });
  childProcesses.add(child);

  const exitCode = await Promise.race([
    child.exited,
    new Promise<number>((_, reject) =>
      setTimeout(() => reject(new Error("Startup process did not exit")), 3000),
    ),
  ]);
  const stderr = await new Response(child.stderr).text();
  childProcesses.delete(child);

  expect(exitCode).toBe(1);
  expect(stderr).toContain("CF_ACCESS_TEAM_NAME");
  expect(stderr).toContain("CF_ACCESS_AUD");
  expect(stderr).toContain("TRUSTED_ORIGINS");
  // No stack frame ("    at fn (file:line:col)") and no source excerpt.
  expect(stderr).not.toMatch(/^\s+at\s/m);
  expect(stderr).not.toContain("server.ts:");
});

test("the release driver's preflight start with a complete cloudflare-access set still starts", async () => {
  const stateDir = await isolatedStateDir();
  const port = await getFreePort();
  // Same shape as scripts/deploy_release.sh: a clean environment plus the
  // shared settings file passed with --env-file, no development flags.
  const sharedEnv = join(stateDir, "shared.env");
  await Bun.write(
    sharedEnv,
    [
      "DECKTERM_PUBLISH_MODE=cloudflare-access",
      "CF_ACCESS_REQUIRED=1",
      "CF_ACCESS_TEAM_NAME=example-team",
      "CF_ACCESS_AUD=0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef",
      "TRUSTED_ORIGINS=https://deckterm.example.test",
      "",
    ].join("\n"),
  );
  const child = Bun.spawn(
    ["bun", `--env-file=${sharedEnv}`, "backend/index.ts"],
    {
      cwd: process.cwd(),
      env: {
        HOME: process.env.HOME || "/tmp",
        PATH: process.env.PATH || "/usr/bin:/bin",
        PORT: String(port),
        HOST: "127.0.0.1",
        DECKTERM_PREFLIGHT: "1",
        DECKTERM_RELEASE: "startup-config-preflight",
        DECKTERM_STATE_DIR: join(stateDir, "state"),
        DECKTERM_CAPTURE_ROOT: join(stateDir, "capture"),
        ALLOWED_FILE_ROOTS: stateDir,
        DECKTERM_RETENTION_DISABLED: "1",
        TMUX_BACKEND: "0",
        TMUX_SESSION_NAMESPACE: "startup-config-preflight",
        // Pinned empty so an ambient or .env value cannot make this a
        // development start.
        CI: "",
        NODE_ENV: "",
        BUN_ENV: "",
        DECKTERM_RUNTIME_ENV: "",
        DECKTERM_LEGACY_NO_BOOTSTRAP: "",
        DECKTERM_OS_ISOLATION: "0",
      },
      stderr: "pipe",
      stdout: "pipe",
    },
  );
  childProcesses.add(child);

  let health: unknown = null;
  for (let attempt = 0; attempt < 40 && health === null; attempt++) {
    if (child.exitCode !== null) break;
    try {
      const res = await fetch(`http://127.0.0.1:${port}/api/health`);
      if (res.ok) health = await res.json();
    } catch {
      // Not listening yet.
    }
    if (health === null) await new Promise((r) => setTimeout(r, 150));
  }
  const stillRunning = child.exitCode === null;
  child.kill();
  await child.exited.catch(() => {});
  childProcesses.delete(child);
  const stderr = await new Response(child.stderr).text();

  expect(stderr).toBe("");
  expect(stillRunning).toBe(true);
  expect(health).toEqual({
    status: "ok",
    release: "startup-config-preflight",
    preflight: true,
    terminals: 0,
  });
});

for (const [label, extra] of [
  ["a tunnel-mode refusal", { DECKTERM_PUBLISH_MODE: "cloudflare-tunnel" }],
  ["a failed listen in development", { DECKTERM_RUNTIME_ENV: "development" }],
] as const) {
  test(`a HOST that swallowed another line is not echoed by start-up (${label}, review B5)`, async () => {
    const stateDir = await isolatedStateDir();
    const port = await getFreePort();
    const child = Bun.spawn(["bun", "--no-env-file", "backend/index.ts"], {
      cwd: process.cwd(),
      env: {
        HOME: process.env.HOME || "/tmp",
        PATH: process.env.PATH || "/usr/bin:/bin",
        HOST: "127.0.0.1\nAPI_TOKEN=fake-token-zz94",
        PORT: String(port),
        TRUSTED_ORIGINS: "https://deckterm.example.test",
        TMUX_BACKEND: "0",
        DECKTERM_STATE_DIR: join(stateDir, "state"),
        ...extra,
      },
      stdout: "pipe",
      stderr: "pipe",
    });
    childProcesses.add(child);
    const exitCode = await Promise.race([
      child.exited,
      new Promise<null>((resolve) => setTimeout(() => resolve(null), 10_000)),
    ]);
    child.kill();
    childProcesses.delete(child);
    const output =
      (await new Response(child.stdout).text()) + (await new Response(child.stderr).text());
    expect(exitCode).toBe(1);
    expect(output).not.toContain("fake-token-zz94");
    expect(output).toContain("(value not shown)");
  });
}

// Company sign-in plan, slice O1: the OIDC check runs next to the
// configuration check, before the port opens and the foundation state exists.

/** Every company sign-in setting, pinned so neither the parent shell nor the
 * repository .env can leak one into the child. */
function pinnedOidcEnv(values: Record<string, string> = {}): Record<string, string> {
  return {
    DECKTERM_OIDC_REQUIRED: "",
    DECKTERM_OIDC_PROFILE: "",
    DECKTERM_OIDC_ISSUER: "",
    DECKTERM_OIDC_TENANT_ID: "",
    DECKTERM_OIDC_CLIENT_ID: "",
    DECKTERM_OIDC_CLIENT_KEY_FILE: "",
    DECKTERM_OIDC_CLIENT_CERT_FILE: "",
    DECKTERM_OIDC_REDIRECT_URI: "",
    DECKTERM_OIDC_DEV_ALLOW_HTTP: "",
    DECKTERM_SESSION_MAX_HOURS: "",
    DECKTERM_SESSION_IDLE_MINUTES: "",
    DECKTERM_SIGNIN_GATE_ADDRESSES: "",
    DECKTERM_BOOTSTRAP_ADMIN_EMAIL: "",
    ...values,
  };
}

async function runUntilExit(
  env: Record<string, string | undefined>,
): Promise<{ exitCode: number | null; stdout: string; stderr: string }> {
  const child = Bun.spawn(["bun", "run", "backend/index.ts"], {
    cwd: process.cwd(),
    env,
    stderr: "pipe",
    stdout: "pipe",
  });
  childProcesses.add(child);
  const exitCode = await Promise.race([
    child.exited,
    new Promise<null>((resolve) => setTimeout(() => resolve(null), 5000)),
  ]);
  if (exitCode === null) {
    // Still running: it started, which is the failure these tests look for.
    child.kill();
    await child.exited.catch(() => {});
  }
  childProcesses.delete(child);
  const stdout = await new Response(child.stdout).text();
  const stderr = await new Response(child.stderr).text();
  return { exitCode, stdout, stderr };
}

test("OIDC with DECKTERM_LEGACY_NO_BOOTSTRAP=1 refuses to start", async () => {
  const { exitCode, stderr } = await runUntilExit({
    ...process.env,
    HOST: "127.0.0.1",
    PORT: String(await getFreePort()),
    TMUX_BACKEND: "0",
    CF_ACCESS_REQUIRED: "0",
    CF_ACCESS_TEAM_NAME: "",
    CF_ACCESS_AUD: "",
    TRUSTED_ORIGINS: "",
    DECKTERM_PUBLISH_MODE: "",
    DECKTERM_OS_ISOLATION: "0",
    DECKTERM_STATE_DIR: await isolatedStateDir(),
    // Development honours the bypass, so without the OIDC check this would start.
    DECKTERM_RUNTIME_ENV: "development",
    DECKTERM_LEGACY_NO_BOOTSTRAP: "1",
    ...pinnedOidcEnv({ DECKTERM_OIDC_REQUIRED: "1" }),
  });
  expect(exitCode).toBe(1);
  expect(stderr).toContain("DECKTERM_LEGACY_NO_BOOTSTRAP");
  expect(stderr).toContain("DECKTERM_OIDC_ISSUER");
  expect(stderr).not.toMatch(/^\s+at\s/m);
  expect(stderr).not.toContain("server.ts:");
});

test("a complete OIDC configuration gets past the configuration check and starts, printing nothing secret", async () => {
  const stateDir = await isolatedStateDir();
  const keyDir = await isolatedStateDir();
  const credential = await createTestClientCredential();
  const keyPath = join(keyDir, "oidc-client-key.pem");
  const certPath = join(keyDir, "oidc-client-cert.pem");
  await writeOidcFile(keyPath, credential.privateKeyPem, { mode: 0o600 });
  await writeOidcFile(certPath, credential.certificatePem, { mode: 0o644 });
  const tenant = "4f7d1c2e-0000-4000-8000-00000000c0de";
  const port = await getFreePort();
  const child = Bun.spawn(["bun", "run", "backend/index.ts"], {
    cwd: process.cwd(),
    env: {
      ...process.env,
      HOST: "127.0.0.1",
      PORT: String(port),
      TMUX_BACKEND: "0",
      CF_ACCESS_REQUIRED: "0",
      CF_ACCESS_TEAM_NAME: "",
      CF_ACCESS_AUD: "",
      TRUSTED_ORIGINS: "https://deckterm.example.test",
      DECKTERM_PUBLISH_MODE: "nginx",
      DECKTERM_OS_ISOLATION: "0",
      DECKTERM_STATE_DIR: stateDir,
      // No development marker: a production-shaped start.
      CI: "",
      NODE_ENV: "",
      BUN_ENV: "",
      DECKTERM_RUNTIME_ENV: "",
      DECKTERM_LEGACY_NO_BOOTSTRAP: "",
      ...pinnedOidcEnv({
        DECKTERM_OIDC_REQUIRED: "1",
        DECKTERM_OIDC_ISSUER: `https://login.microsoftonline.com/${tenant}/v2.0`,
        DECKTERM_OIDC_TENANT_ID: tenant,
        DECKTERM_OIDC_CLIENT_ID: "6a1b2c3d-0000-4000-8000-000000000001",
        DECKTERM_OIDC_CLIENT_KEY_FILE: keyPath,
        DECKTERM_OIDC_CLIENT_CERT_FILE: certPath,
        DECKTERM_OIDC_REDIRECT_URI: "https://deckterm.example.test/auth/callback",
      }),
    },
    stderr: "pipe",
    stdout: "pipe",
  });
  childProcesses.add(child);
  // It starts: /api/health answers (it needs no session in OIDC mode).
  let healthy = false;
  for (let attempt = 0; attempt < 40 && !healthy; attempt++) {
    if (child.exitCode !== null) break;
    try {
      healthy = (await fetch(`http://127.0.0.1:${port}/api/health`)).ok;
    } catch {
      // Not listening yet.
    }
    if (!healthy) await new Promise((r) => setTimeout(r, 150));
  }
  const stillRunning = child.exitCode === null;
  child.kill();
  await child.exited.catch(() => {});
  childProcesses.delete(child);
  const stdout = await new Response(child.stdout).text();
  const stderr = await new Response(child.stderr).text();
  expect(stillRunning).toBe(true);
  expect(healthy).toBe(true);
  expect(stderr).not.toContain("configuration problem");
  expect(stderr).not.toContain("not complete in this version");
  expect(stderr).not.toMatch(/^\s+at\s/m);
  // No key material anywhere in the output.
  const body = credential.privateKeyPem.split("\n").filter((l) => l && !l.startsWith("-")).join("");
  expect(`${stdout}${stderr}`).not.toContain(body.slice(100, 140));
  // Past the configuration check the foundation state is opened.
  expect(existsSync(join(stateDir, "deckterm.db"))).toBe(true);
});

// Review of the integrated sign-in pass (F6, invariant I12): with company
// sign-in not switched on, start-up does no sign-in work at all, even with
// every other sign-in setting present: a spy put in place of fetch before the
// server loads sees no request (no discovery, nothing else).
test("flag unset performs no discovery fetch: with company sign-in not switched on, start-up makes no request", async () => {
  const stateDir = await isolatedStateDir();
  const port = await getFreePort();
  const log = join(stateDir, "fetch.log");
  const spy = join(stateDir, "fetch-spy.ts");
  await Bun.write(
    spy,
    [
      'import { appendFileSync } from "node:fs";',
      "globalThis.fetch = (async (input: unknown) => {",
      `  appendFileSync(${JSON.stringify(log)}, String(input instanceof Request ? input.url : input) + "\\n");`,
      '  throw new Error("no network in this test");',
      "}) as typeof fetch;",
      "",
    ].join("\n"),
  );
  const tenant = "4f7d1c2e-0000-4000-8000-00000000c0de";
  const child = Bun.spawn(["bun", "--no-env-file", "--preload", spy, "backend/index.ts"], {
    cwd: process.cwd(),
    env: {
      HOME: process.env.HOME || "/tmp",
      PATH: process.env.PATH || "/usr/bin:/bin",
      HOST: "127.0.0.1",
      PORT: String(port),
      TMUX_BACKEND: "0",
      DECKTERM_RUNTIME_ENV: "development",
      DECKTERM_STATE_DIR: join(stateDir, "state"),
      DECKTERM_CAPTURE_ROOT: join(stateDir, "capture"),
      ALLOWED_FILE_ROOTS: stateDir,
      DECKTERM_RETENTION_DISABLED: "1",
      DECKTERM_OS_ISOLATION: "0",
      TRUSTED_ORIGINS: "https://deckterm.example.test",
      ...pinnedOidcEnv({
        // Everything but the switch.
        DECKTERM_OIDC_PROFILE: "entra",
        DECKTERM_OIDC_ISSUER: `https://login.microsoftonline.com/${tenant}/v2.0`,
        DECKTERM_OIDC_TENANT_ID: tenant,
        DECKTERM_OIDC_CLIENT_ID: "6a1b2c3d-0000-4000-8000-000000000001",
        DECKTERM_OIDC_CLIENT_KEY_FILE: join(stateDir, "oidc-client-key.pem"),
        DECKTERM_OIDC_CLIENT_CERT_FILE: join(stateDir, "oidc-client-cert.pem"),
        DECKTERM_OIDC_REDIRECT_URI: "https://deckterm.example.test/auth/callback",
      }),
    },
    stdout: "pipe",
    stderr: "pipe",
  });
  childProcesses.add(child);
  let healthy = false;
  for (let attempt = 0; attempt < 60 && !healthy; attempt++) {
    if (child.exitCode !== null) break;
    try {
      healthy = (await fetch(`http://127.0.0.1:${port}/api/health`)).ok;
    } catch {
      // Not listening yet.
    }
    if (!healthy) await new Promise((r) => setTimeout(r, 150));
  }
  // A moment for anything start-up might still send after it listens.
  await new Promise((r) => setTimeout(r, 500));
  const stillRunning = child.exitCode === null;
  child.kill();
  await child.exited.catch(() => {});
  childProcesses.delete(child);
  expect(stillRunning).toBe(true);
  expect(healthy).toBe(true);
  expect(existsSync(log) ? (await Bun.file(log).text()).trim().split("\n") : []).toEqual([]);
}, 20_000);

// Installer plan slice 9: start-up refuses a tmux older than 3.4 when
// TMUX_BACKEND=1. The tmux here is a stand-in first on PATH that only answers
// -V and logs every call: start-up must ask nothing else before it refuses.
test("start-up with TMUX_BACKEND=1 refuses a tmux older than 3.4 as one plain line, and only asks tmux -V", async () => {
  const stateDir = await isolatedStateDir();
  const port = await getFreePort();
  const bin = join(stateDir, "bin");
  const log = join(stateDir, "tmux.log");
  await mkdir(bin, { recursive: true });
  await Bun.write(
    join(bin, "tmux"),
    `#!/bin/bash\nprintf '%s\\n' "$*" >> '${log}'\nif [ "$1" = "-V" ]; then echo "tmux 3.2"; exit 0; fi\nexit 1\n`,
  );
  await chmod(join(bin, "tmux"), 0o755);
  const child = Bun.spawn(["bun", "--no-env-file", "backend/index.ts"], {
    cwd: process.cwd(),
    env: {
      HOME: process.env.HOME || "/tmp",
      PATH: `${bin}:${process.env.PATH || "/usr/bin:/bin"}`,
      HOST: "127.0.0.1",
      PORT: String(port),
      TMUX_BACKEND: "1",
      TMUX_SESSION_NAMESPACE: "startup-tmux-old",
      DECKTERM_RUNTIME_ENV: "development",
      DECKTERM_STATE_DIR: join(stateDir, "state"),
      DECKTERM_CAPTURE_ROOT: join(stateDir, "capture"),
      ALLOWED_FILE_ROOTS: stateDir,
      DECKTERM_RETENTION_DISABLED: "1",
      DECKTERM_OS_ISOLATION: "0",
    },
    stdout: "pipe",
    stderr: "pipe",
  });
  childProcesses.add(child);
  const exitCode = await Promise.race([
    child.exited,
    new Promise<null>((resolve) => setTimeout(() => resolve(null), 10_000)),
  ]);
  child.kill();
  childProcesses.delete(child);
  const stderr = await new Response(child.stderr).text();

  expect(exitCode).toBe(1);
  expect(stderr).toContain("DeckTerm did not start: 1 configuration problem.");
  expect(stderr).toContain("PATH: tmux 3.2 is older than 3.4");
  expect(stderr).not.toMatch(/^\s+at\s/m);
  expect((await Bun.file(log).text()).trim().split("\n")).toEqual(["-V"]);
}, 20_000);
