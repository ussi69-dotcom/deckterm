// Installer plan slice 2: `bun scripts/setup-token.ts` writes a new
// first-owner token while nobody owns the server, never prints the token into
// a pipe, and refuses whenever the result could disagree with the server.
// Seeds foundation state in this process, so it runs in its own `bun test`.
import { afterEach, expect, test } from "bun:test";
import {
  lstat,
  mkdtemp,
  readFile,
  rm,
  stat,
  symlink,
  writeFile,
} from "node:fs/promises";
import { join, resolve } from "node:path";
import {
  bootstrapFirstAdmin,
  initializeFoundationState,
} from "../backend/services/foundation-state";

const SCRIPT = resolve(import.meta.dir, "setup-token.ts");
const STATE_OWNERSHIP = resolve(
  import.meta.dir,
  "../backend/services/state-ownership.ts",
);
const tempDirs: string[] = [];
const children = new Set<Bun.Subprocess>();

afterEach(async () => {
  for (const child of children) {
    child.kill();
    await child.exited.catch(() => {});
  }
  children.clear();
  await Promise.all(
    tempDirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })),
  );
});

async function tempDir() {
  const dir = await mkdtemp(join(process.env.TMPDIR || "/tmp", "dk-st-"));
  tempDirs.push(dir);
  return dir;
}

/** A state folder the server has initialised once (no owner yet). */
async function initialisedStateDir() {
  const parent = await tempDir();
  const stateDir = join(parent, "s");
  const state = await initializeFoundationState({
    stateDir,
    allowedFileRoots: [],
    env: {},
  });
  return { parent, stateDir, state };
}

/** Runs the command with a clean environment, its output a pipe. */
async function runSetupToken(
  stateDir: string,
  args: string[] = [],
  extraEnv: Record<string, string> = {},
) {
  const child = Bun.spawn([process.execPath, SCRIPT, ...args], {
    // A folder without a .env file: bun must not load the repository's.
    cwd: resolve(stateDir, ".."),
    env: {
      HOME: process.env.HOME || "/tmp",
      PATH: process.env.PATH || "/usr/bin:/bin",
      LANG: "C.UTF-8",
      DECKTERM_STATE_DIR: stateDir,
      ...extraEnv,
    },
    stdin: "ignore",
    stdout: "pipe",
    stderr: "pipe",
  });
  const [stdout, stderr, exitCode] = await Promise.all([
    new Response(child.stdout).text(),
    new Response(child.stderr).text(),
    child.exited,
  ]);
  return { stdout, stderr, output: stdout + stderr, exitCode };
}

// Token values are compared as booleans, so a failing assertion never prints
// one.
async function readToken(stateDir: string) {
  return (await readFile(join(stateDir, "bootstrap-token"), "utf8")).trim();
}

test("writes a new token with mode 0600 in a 0700 folder and prints the path and expiry, not the token", async () => {
  const { stateDir, state } = await initialisedStateDir();
  state.db.close();
  const before = await readToken(stateDir);

  const result = await runSetupToken(stateDir);
  expect(result.exitCode).toBe(0);
  const tokenPath = join(stateDir, "bootstrap-token");
  const after = await readToken(stateDir);
  expect(after === before).toBe(false);
  expect(/^[0-9a-f]{32}$/.test(after)).toBe(true);
  const info = await lstat(tokenPath);
  expect(info.isFile()).toBe(true);
  expect(info.mode & 0o777).toBe(0o600);
  expect((await stat(stateDir)).mode & 0o777).toBe(0o700);

  const expiresAt = new Date(info.mtimeMs + 60 * 60 * 1000).toISOString();
  expect(result.stdout).toContain(tokenPath);
  expect(result.stdout).toContain(expiresAt);
  expect(result.output.includes(after)).toBe(false);
  expect(result.output.includes(before)).toBe(false);
  // No temporary file is left next to the token.
  const { readdir } = await import("node:fs/promises");
  expect((await readdir(stateDir)).filter((n) => n.includes("bootstrap-token"))).toEqual([
    "bootstrap-token",
  ]);
});

test("the old token stops working and the new one makes the owner", async () => {
  const { stateDir, state } = await initialisedStateDir();
  const before = await readToken(stateDir);
  expect((await runSetupToken(stateDir)).exitCode).toBe(0);
  const after = await readToken(stateDir);
  const base = {
    state,
    stateDir,
    actorUserId: "user_first",
    actorEmail: "first@example.test",
    env: {},
  };
  expect(await bootstrapFirstAdmin({ ...base, token: before })).toEqual({
    ok: false,
    status: 403,
    error: "Invalid bootstrap token",
  });
  expect((await bootstrapFirstAdmin({ ...base, token: after })).ok).toBe(true);
  state.db.close();
});

test("refuses when an owner exists and writes no file", async () => {
  const { stateDir, state } = await initialisedStateDir();
  const result = await bootstrapFirstAdmin({
    state,
    stateDir,
    actorUserId: "user_owner",
    actorEmail: "owner@example.test",
    token: await readToken(stateDir),
    env: {},
  });
  expect(result.ok).toBe(true);
  state.db.close();

  const run = await runSetupToken(stateDir);
  expect(run.exitCode).toBe(1);
  expect(run.stderr).toContain("already has an owner");
  await expect(stat(join(stateDir, "bootstrap-token"))).rejects.toMatchObject({
    code: "ENOENT",
  });
});

test("with --show and a non-terminal output it refuses to print the token and changes nothing", async () => {
  const { stateDir, state } = await initialisedStateDir();
  state.db.close();
  const before = await readToken(stateDir);
  const run = await runSetupToken(stateDir, ["--show"]);
  expect(run.exitCode).toBe(2);
  expect(run.stderr).toContain("--show prints the token only to a terminal");
  expect(run.output.includes(before)).toBe(false);
  expect((await readToken(stateDir)) === before).toBe(true);
});

test("refuses an unknown argument", async () => {
  const { stateDir, state } = await initialisedStateDir();
  state.db.close();
  const run = await runSetupToken(stateDir, ["--token=abc"]);
  expect(run.exitCode).toBe(2);
  expect(run.output).not.toContain("abc");
});

test("refuses a state folder the server never initialised, and does not create it", async () => {
  const parent = await tempDir();
  const stateDir = join(parent, "missing");
  const run = await runSetupToken(stateDir);
  expect(run.exitCode).toBe(1);
  expect(run.stderr).toContain("DECKTERM_STATE_DIR");
  await expect(stat(stateDir)).rejects.toMatchObject({ code: "ENOENT" });
});

test("refuses in env_admin mode: that server takes no token", async () => {
  const { stateDir, state } = await initialisedStateDir();
  state.db.close();
  const before = await readToken(stateDir);
  const run = await runSetupToken(stateDir, [], {
    DECKTERM_BOOTSTRAP_ADMIN_EMAIL: "owner@example.test",
  });
  expect(run.exitCode).toBe(1);
  expect(run.stderr).toContain("DECKTERM_BOOTSTRAP_ADMIN_EMAIL");
  expect((await readToken(stateDir)) === before).toBe(true);
});

test("refuses a symbolic link at the token path and leaves its target alone", async () => {
  const { parent, stateDir, state } = await initialisedStateDir();
  state.db.close();
  const target = join(parent, "target");
  await writeFile(target, "keep\n", { mode: 0o600 });
  await rm(join(stateDir, "bootstrap-token"));
  await symlink(target, join(stateDir, "bootstrap-token"));
  const run = await runSetupToken(stateDir);
  expect(run.exitCode).toBe(1);
  expect(run.stderr).toContain("not a regular file");
  expect(await readFile(target, "utf8")).toBe("keep\n");
  expect((await lstat(join(stateDir, "bootstrap-token"))).isSymbolicLink()).toBe(true);
});

test("refuses a group-readable token file, as the server does", async () => {
  const { stateDir, state } = await initialisedStateDir();
  state.db.close();
  const { chmod } = await import("node:fs/promises");
  await chmod(join(stateDir, "bootstrap-token"), 0o640);
  const before = await readToken(stateDir);
  const run = await runSetupToken(stateDir);
  expect(run.exitCode).toBe(1);
  expect(run.stderr).toContain("readable by group or others");
  expect((await readToken(stateDir)) === before).toBe(true);
});

/** Holds the state folder's ownership lock, as a running server does. */
async function holdStateOwnership(stateDir: string) {
  const child = Bun.spawn(
    [
      process.execPath,
      "-e",
      `import {acquireStateOwnership} from ${JSON.stringify(STATE_OWNERSHIP)}; globalThis.lease = acquireStateOwnership(${JSON.stringify(stateDir)}); console.log('LOCKED'); setInterval(()=>{},1000);`,
    ],
    { cwd: resolve(stateDir, ".."), stdout: "pipe", stderr: "inherit" },
  );
  children.add(child);
  const reader = child.stdout.getReader();
  const { value } = await reader.read();
  expect(new TextDecoder().decode(value)).toContain("LOCKED");
  return child;
}

test("while a server owns the folder and keeps a token file (token mode), the file is replaced and the server reads the new one", async () => {
  const { stateDir, state } = await initialisedStateDir();
  await holdStateOwnership(stateDir);
  const before = await readToken(stateDir);
  const run = await runSetupToken(stateDir);
  expect(run.exitCode).toBe(0);
  const after = await readToken(stateDir);
  expect(after === before).toBe(false);
  expect(run.output.includes(after)).toBe(false);
  const base = {
    state,
    stateDir,
    actorUserId: "user_first",
    actorEmail: "first@example.test",
    env: {},
  };
  expect((await bootstrapFirstAdmin({ ...base, token: before })).ok).toBe(false);
  expect((await bootstrapFirstAdmin({ ...base, token: after })).ok).toBe(true);
  state.db.close();
});

test("while a server owns the folder without a token file (env_admin mode or a deleted file), it refuses and writes nothing", async () => {
  const { stateDir, state } = await initialisedStateDir();
  state.db.close();
  await rm(join(stateDir, "bootstrap-token"));
  await holdStateOwnership(stateDir);
  const run = await runSetupToken(stateDir);
  expect(run.exitCode).toBe(1);
  expect(run.stderr).toContain("Restart DeckTerm instead");
  await expect(stat(join(stateDir, "bootstrap-token"))).rejects.toMatchObject({
    code: "ENOENT",
  });
});

test("without a running server and without a token file, it writes one", async () => {
  const { stateDir, state } = await initialisedStateDir();
  state.db.close();
  await rm(join(stateDir, "bootstrap-token"));
  const run = await runSetupToken(stateDir);
  expect(run.exitCode).toBe(0);
  expect(/^[0-9a-f]{32}$/.test(await readToken(stateDir))).toBe(true);
});
