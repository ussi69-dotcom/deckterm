// Installer plan slice 2: the first-owner token renews itself while nobody
// owns the server, is replaced atomically, is never followed through a
// symbolic link, is compared in constant time, and never reaches the status
// answer or the start-up log. Loads the foundation state singleton through
// server.ts, so this file runs in its own `bun test` call.
import { ApiRequest as Request } from "./test-support/api-request";
import { Database } from "bun:sqlite";
import { afterEach, expect, test } from "bun:test";
import { renameSync, writeFileSync } from "node:fs";
import {
  chmod,
  mkdtemp,
  readFile,
  rm,
  stat,
  symlink,
  utimes,
  writeFile,
} from "node:fs/promises";
import { join } from "node:path";
import {
  bootstrapFirstAdmin,
  bootstrapTokenMatches,
  initializeFoundationState,
} from "./services/foundation-state";

const tempDirs: string[] = [];
const servers: Array<{ stop: () => void }> = [];
const ISOLATED_ENV_KEYS = [
  "DECKTERM_STATE_DIR",
  "ALLOWED_FILE_ROOTS",
  "TMUX_BACKEND",
  "CF_ACCESS_REQUIRED",
  "CF_ACCESS_TEAM_NAME",
  "CF_ACCESS_AUD",
  "DECKTERM_RUNTIME_ENV",
  "DECKTERM_PUBLISH_MODE",
  "DECKTERM_LEGACY_NO_BOOTSTRAP",
  "DECKTERM_BOOTSTRAP_ADMIN_EMAIL",
  "DECKTERM_BOOTSTRAP_TOKEN_TTL_MS",
  "PORT",
  "TRUSTED_ORIGINS",
  "SHELL",
] as const;
const previousEnv: Record<string, string | undefined> = {};
for (const key of ISOLATED_ENV_KEYS) previousEnv[key] = process.env[key];

async function createTempDir(prefix: string) {
  const dir = await mkdtemp(join(process.env.TMPDIR || "/tmp", prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(async () => {
  for (const server of servers.splice(0)) server.stop();
  for (const key of ISOLATED_ENV_KEYS) {
    if (previousEnv[key] === undefined) delete process.env[key];
    else process.env[key] = previousEnv[key];
  }
  await Promise.all(
    tempDirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })),
  );
});

const HOUR_MS = 60 * 60 * 1000;

async function ageFile(path: string, ms: number) {
  const past = new Date(Date.now() - ms);
  await utimes(path, past, past);
}

test("an expired token with no owner is replaced at initialisation; the old value is refused, the new one works", async () => {
  const stateDir = await createTempDir("dk-tok-");
  const tokenPath = join(stateDir, "bootstrap-token");
  const first = await initializeFoundationState({
    stateDir,
    allowedFileRoots: [],
    env: {},
  });
  const oldToken = (await readFile(tokenPath, "utf8")).trim();
  first.db.close();
  await ageFile(tokenPath, 2 * HOUR_MS);

  const state = await initializeFoundationState({
    stateDir,
    allowedFileRoots: [],
    env: {},
  });
  const newToken = (await readFile(tokenPath, "utf8")).trim();
  // Token values are compared as booleans, so a failing assertion never
  // prints one.
  expect(newToken === oldToken).toBe(false);
  expect(/^[0-9a-f]{32}$/.test(newToken)).toBe(true);
  const info = await stat(tokenPath);
  expect(info.mode & 0o777).toBe(0o600);
  expect(Date.now() - info.mtimeMs).toBeLessThan(60_000);
  expect((await stat(stateDir)).mode & 0o777).toBe(0o700);

  const refused = await bootstrapFirstAdmin({
    state,
    stateDir,
    actorUserId: "user_first",
    actorEmail: "first@example.test",
    token: oldToken,
    env: {},
  });
  expect(refused).toEqual({
    ok: false,
    status: 403,
    error: "Invalid bootstrap token",
  });
  const accepted = await bootstrapFirstAdmin({
    state,
    stateDir,
    actorUserId: "user_first",
    actorEmail: "first@example.test",
    token: newToken,
    env: {},
  });
  expect(accepted.ok).toBe(true);
  state.db.close();
});

test("a token still inside its lifetime is kept at initialisation", async () => {
  const stateDir = await createTempDir("dk-tok-");
  const tokenPath = join(stateDir, "bootstrap-token");
  (await initializeFoundationState({ stateDir, allowedFileRoots: [], env: {} })).db.close();
  const token = (await readFile(tokenPath, "utf8")).trim();
  await ageFile(tokenPath, HOUR_MS / 2);
  (await initializeFoundationState({ stateDir, allowedFileRoots: [], env: {} })).db.close();
  expect((await readFile(tokenPath, "utf8")).trim() === token).toBe(true);
});

test("with an owner, initialisation writes no token file, even when an expired one is left over", async () => {
  const stateDir = await createTempDir("dk-tok-");
  const tokenPath = join(stateDir, "bootstrap-token");
  const state = await initializeFoundationState({ stateDir, allowedFileRoots: [], env: {} });
  const token = (await readFile(tokenPath, "utf8")).trim();
  const result = await bootstrapFirstAdmin({
    state,
    stateDir,
    actorUserId: "user_owner",
    actorEmail: "owner@example.test",
    token,
    env: {},
  });
  expect(result.ok).toBe(true);
  state.db.close();
  await expect(stat(tokenPath)).rejects.toMatchObject({ code: "ENOENT" });

  (await initializeFoundationState({ stateDir, allowedFileRoots: [], env: {} })).db.close();
  await expect(stat(tokenPath)).rejects.toMatchObject({ code: "ENOENT" });

  await writeFile(tokenPath, "stale-token\n", { mode: 0o600 });
  await ageFile(tokenPath, 2 * HOUR_MS);
  (await initializeFoundationState({ stateDir, allowedFileRoots: [], env: {} })).db.close();
  expect(await readFile(tokenPath, "utf8")).toBe("stale-token\n");
});

test("a group-readable token file is still refused, also when it has expired", async () => {
  const stateDir = await createTempDir("dk-tok-");
  const tokenPath = join(stateDir, "bootstrap-token");
  await writeFile(tokenPath, "wide-token\n");
  await chmod(tokenPath, 0o640);
  await ageFile(tokenPath, 2 * HOUR_MS);
  await expect(
    initializeFoundationState({ stateDir, allowedFileRoots: [], env: {} }),
  ).rejects.toThrow("bootstrap token file is readable by group or others");
  expect(await readFile(tokenPath, "utf8")).toBe("wide-token\n");
});

test("a symbolic link at the token path is refused and never followed", async () => {
  const stateDir = await createTempDir("dk-tok-");
  const elsewhere = await createTempDir("dk-tok-target-");
  const target = join(elsewhere, "target");
  await writeFile(target, "linked-token\n", { mode: 0o600 });
  const tokenPath = join(stateDir, "bootstrap-token");
  await symlink(target, tokenPath);

  await expect(
    initializeFoundationState({ stateDir, allowedFileRoots: [], env: {} }),
  ).rejects.toThrow("bootstrap token path is not a regular file");
  expect(await readFile(target, "utf8")).toBe("linked-token\n");

  // The same link appearing after start-up is not read either.
  await rm(tokenPath);
  const state = await initializeFoundationState({ stateDir, allowedFileRoots: [], env: {} });
  await rm(tokenPath);
  await symlink(target, tokenPath);
  const result = await bootstrapFirstAdmin({
    state,
    stateDir,
    actorUserId: "user_first",
    actorEmail: "first@example.test",
    token: "linked-token",
    env: {},
  });
  expect(result.ok).toBe(false);
  expect(result).toMatchObject({ status: 403 });
  state.db.close();
});

test("a token replaced while a setup request reads it is refused, and the new file is kept", async () => {
  const stateDir = await createTempDir("dk-tok-");
  const tokenPath = join(stateDir, "bootstrap-token");
  const state = await initializeFoundationState({
    stateDir,
    allowedFileRoots: [],
    env: {},
  });
  const oldToken = (await readFile(tokenPath, "utf8")).trim();
  const newToken = "b".repeat(32);

  // The renewal lands between the moment the request has opened the old file
  // and the moment it reads it: the clock the request asks for the expiry is
  // the one point in between that a test can hook.
  class RenewingClock extends Date {
    private renewed = false;
    override getTime(): number {
      if (!this.renewed) {
        this.renewed = true;
        const next = join(stateDir, ".bootstrap-token.next");
        writeFileSync(next, newToken + "\n", { mode: 0o600 });
        renameSync(next, tokenPath);
      }
      return super.getTime();
    }
  }

  const result = await bootstrapFirstAdmin({
    state,
    stateDir,
    actorUserId: "user_first",
    actorEmail: "first@example.test",
    token: oldToken,
    env: {},
    now: new RenewingClock(),
  });
  expect(result).toEqual({
    ok: false,
    status: 410,
    error: "Bootstrap token expired",
  });
  // The new token is still there and nobody became the owner.
  expect((await readFile(tokenPath, "utf8")).trim() === newToken).toBe(true);
  const owners = state.db
    .query("SELECT COUNT(*) AS c FROM users WHERE role = 'owner'")
    .get() as { c: number };
  expect(owners.c).toBe(0);

  const accepted = await bootstrapFirstAdmin({
    state,
    stateDir,
    actorUserId: "user_first",
    actorEmail: "first@example.test",
    token: newToken,
    env: {},
  });
  expect(accepted.ok).toBe(true);
  state.db.close();
});

test("env_admin initialisation removes a token file left over from token mode", async () => {
  const stateDir = await createTempDir("dk-tok-");
  const tokenPath = join(stateDir, "bootstrap-token");
  (await initializeFoundationState({ stateDir, allowedFileRoots: [], env: {} })).db.close();
  await stat(tokenPath);
  const state = await initializeFoundationState({
    stateDir,
    allowedFileRoots: [],
    env: { DECKTERM_BOOTSTRAP_ADMIN_EMAIL: "owner@example.test" },
  });
  expect(state.bootstrap.mode).toBe("env_admin");
  await expect(stat(tokenPath)).rejects.toMatchObject({ code: "ENOENT" });
  state.db.close();
});

test("the token comparison helper matches only the exact value, whatever the lengths", () => {
  const expected = "0123456789abcdef0123456789abcdef";
  expect(bootstrapTokenMatches(expected, expected)).toBe(true);
  expect(bootstrapTokenMatches(expected.slice(0, 31) + "0", expected)).toBe(false);
  expect(bootstrapTokenMatches(expected.slice(0, 8), expected)).toBe(false);
  expect(bootstrapTokenMatches(expected + "00", expected)).toBe(false);
  expect(bootstrapTokenMatches("", expected)).toBe(false);
  expect(bootstrapTokenMatches(null, expected)).toBe(false);
  expect(bootstrapTokenMatches(undefined, expected)).toBe(false);
  expect(bootstrapTokenMatches("", "")).toBe(false);
});

test("start-up names the token file and its expiry, never the token; the status answer has tokenExpiresAt and no field equal to the token", async () => {
  const stateDir = await createTempDir("dk-tok-srv-");
  const projectRoot = await createTempDir("dk-tok-root-");
  const tokenPath = join(stateDir, "bootstrap-token");

  process.env.DECKTERM_STATE_DIR = stateDir;
  process.env.ALLOWED_FILE_ROOTS = projectRoot;
  process.env.TMUX_BACKEND = "0";
  process.env.CF_ACCESS_REQUIRED = "0";
  delete process.env.CF_ACCESS_TEAM_NAME;
  delete process.env.CF_ACCESS_AUD;
  process.env.DECKTERM_RUNTIME_ENV = "development";
  process.env.PORT = "4174";
  process.env.TRUSTED_ORIGINS = "http://localhost:4174";
  delete process.env.DECKTERM_BOOTSTRAP_ADMIN_EMAIL;
  delete process.env.DECKTERM_BOOTSTRAP_TOKEN_TTL_MS;
  delete process.env.DECKTERM_PUBLISH_MODE;
  delete process.env.DECKTERM_LEGACY_NO_BOOTSTRAP;
  process.env.SHELL = "/bin/bash";

  const captured: string[] = [];
  const originals = {
    log: console.log,
    warn: console.warn,
    error: console.error,
    info: console.info,
    debug: console.debug,
  };
  for (const name of Object.keys(originals) as Array<keyof typeof originals>) {
    console[name] = (...args: unknown[]) => {
      captured.push(args.map((a) => (typeof a === "string" ? a : Bun.inspect(a))).join(" "));
    };
  }
  let server: { stop: () => void; port?: number };
  try {
    const { startWebServer } = await import("./server");
    server = await startWebServer("127.0.0.1", 0);
    servers.push(server);
  } finally {
    Object.assign(console, originals);
  }

  const token = (await readFile(tokenPath, "utf8")).trim();
  expect(/^[0-9a-f]{32}$/.test(token)).toBe(true);
  const mtimeMs = (await stat(tokenPath)).mtimeMs;
  const expiresAt = new Date(mtimeMs + HOUR_MS).toISOString();

  // Checked first and as a boolean, so a leak never prints the value.
  expect(captured.join("\n").includes(token)).toBe(false);
  const setupLines = captured.filter((line) => line.startsWith("[setup]"));
  expect(setupLines).toEqual([
    `[setup] first owner not created yet: open http://localhost:4174 and paste the token from ${tokenPath} (valid until ${expiresAt})`,
  ]);

  const { createWebApp } = await import("./server");
  const app = createWebApp();
  const statusRes = await app.fetch(
    new Request("http://deckterm.test/api/foundation/status"),
  );
  expect(statusRes.status).toBe(200);
  const raw = await statusRes.text();
  expect(raw.includes(token)).toBe(false);
  const status = JSON.parse(raw);
  expect(status.bootstrap).toMatchObject({
    bootstrapped: false,
    mode: "token",
    tokenPath,
    tokenExpiresAt: expiresAt,
  });
  // No route writes or extends the token: the file is unchanged.
  expect((await readFile(tokenPath, "utf8")).trim() === token).toBe(true);
  expect((await stat(tokenPath)).mtimeMs).toBe(mtimeMs);

  // A wrong token is refused with a fixed message that carries no value, and
  // its audit row records only that message.
  const wrongRes = await app.fetch(
    new Request("http://deckterm.test/api/bootstrap", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ token: token.slice(0, 31) + (token.endsWith("0") ? "1" : "0") }),
    }),
  );
  expect(wrongRes.status).toBe(403);
  expect(await wrongRes.json()).toEqual({ error: "Invalid bootstrap token" });

  const okRes = await app.fetch(
    new Request("http://deckterm.test/api/bootstrap", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ token }),
    }),
  );
  expect(okRes.status).toBe(200);
  expect((await okRes.text()).includes(token)).toBe(false);

  const db = new Database(join(stateDir, "deckterm.db"), { readonly: true });
  const auditText = JSON.stringify(db.query("SELECT * FROM audit_events").all());
  db.close();
  expect(auditText).toContain("bootstrap.admin.create");
  expect(auditText.includes(token)).toBe(false);

  const afterRes = await app.fetch(
    new Request("http://deckterm.test/api/foundation/status"),
  );
  const after = await afterRes.json();
  expect(after.bootstrap).toMatchObject({
    bootstrapped: true,
    tokenPath: null,
    tokenExpiresAt: null,
  });
});
