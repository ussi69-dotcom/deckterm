import { afterEach, expect, test } from "bun:test";
import { mkdtemp, readFile, readdir, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import {
  RUNTIME_FILE,
  readRuntimeFile,
  removeRuntimeFileSync,
  writeRuntimeFile,
  type RuntimeInfo,
} from "./services/runtime-file";

const dirs: string[] = [];
const children = new Set<Bun.Subprocess>();
afterEach(async () => {
  for (const child of children) {
    child.kill("SIGKILL");
    await child.exited.catch(() => {});
  }
  children.clear();
  await Promise.all(dirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
});
async function tempDir() {
  const dir = await mkdtemp(join(tmpdir(), "rt-"));
  dirs.push(dir);
  return dir;
}

const INFO: RuntimeInfo = {
  pid: 4242,
  host: "127.0.0.1",
  port: 4291,
  publishMode: "local",
  release: "r1",
  startedAt: "2026-12-12T00:00:00.000Z",
};

test("runtime.json is written 0600 with only the listed fields, and a second write replaces it without leaving a temporary file", async () => {
  const dir = await tempDir();
  await writeRuntimeFile(dir, { ...INFO, token: "must-not-be-written" } as RuntimeInfo);
  const path = join(dir, RUNTIME_FILE);
  expect((await stat(path)).mode & 0o777).toBe(0o600);
  const data = JSON.parse(await readFile(path, "utf8"));
  expect(Object.keys(data).sort()).toEqual(["host", "pid", "port", "publishMode", "release", "startedAt"]);
  expect(JSON.stringify(data)).not.toContain("must-not-be-written");

  await writeRuntimeFile(dir, { ...INFO, port: 4292 });
  expect(await readRuntimeFile(dir)).toEqual({ status: "ok", info: { ...INFO, port: 4292 } });
  expect(await readdir(dir)).toEqual([RUNTIME_FILE]);
});

test("reading runtime.json says missing or invalid instead of guessing, and removal only takes this process's file", async () => {
  const dir = await tempDir();
  expect(await readRuntimeFile(dir)).toEqual({ status: "missing" });
  await writeFile(join(dir, RUNTIME_FILE), "{ not json");
  expect(await readRuntimeFile(dir)).toEqual({ status: "invalid" });
  await writeFile(join(dir, RUNTIME_FILE), JSON.stringify({ ...INFO, port: "4291" }));
  expect(await readRuntimeFile(dir)).toEqual({ status: "invalid" });

  await writeRuntimeFile(dir, { ...INFO, pid: process.pid + 1 });
  removeRuntimeFileSync(dir);
  expect((await readRuntimeFile(dir)).status).toBe("ok");
  await writeRuntimeFile(dir, { ...INFO, pid: process.pid });
  removeRuntimeFileSync(dir);
  expect(await readRuntimeFile(dir)).toEqual({ status: "missing" });
});

test("a started server writes runtime.json with the port it is really bound to (PORT=0), the status answer reports that port, the file holds no token, and a clean stop removes it", async () => {
  const parent = await tempDir();
  const stateDir = join(parent, "s"); // does not exist yet: the server creates it
  const child = Bun.spawn([process.execPath, "--no-env-file", "run", "backend/index.ts"], {
    cwd: resolve(import.meta.dir, ".."),
    env: {
      HOME: parent,
      PATH: process.env.PATH || "/usr/bin:/bin",
      LANG: "C.UTF-8",
      TMPDIR: parent,
      HOST: "127.0.0.1",
      PORT: "0",
      TMUX_BACKEND: "0",
      DECKTERM_RUNTIME_ENV: "development",
      DECKTERM_STATE_DIR: stateDir,
    },
    stdout: "pipe",
    stderr: "pipe",
  });
  children.add(child);

  let runtime: Awaited<ReturnType<typeof readRuntimeFile>> = { status: "missing" };
  for (let attempt = 0; attempt < 100 && runtime.status !== "ok"; attempt++) {
    await Bun.sleep(100);
    runtime = await readRuntimeFile(stateDir);
  }
  expect(runtime.status).toBe("ok");
  if (runtime.status !== "ok") return;
  expect(runtime.info.pid).toBe(child.pid);
  expect(runtime.info.host).toBe("127.0.0.1");
  expect(runtime.info.port).toBeGreaterThan(0);
  expect((await stat(join(stateDir, RUNTIME_FILE))).mode & 0o777).toBe(0o600);

  const health = await fetch(`http://127.0.0.1:${runtime.info.port}/api/health`);
  expect(health.status).toBe(200);
  const status = await fetch(`http://127.0.0.1:${runtime.info.port}/api/foundation/status`);
  expect(status.status).toBe(200);
  expect((await status.json()).runtime.port).toBe(String(runtime.info.port));

  // Before setup the server keeps a one-time token; runtime.json never has it.
  const token = (await readFile(join(stateDir, "bootstrap-token"), "utf8")).trim();
  expect(token.length).toBeGreaterThan(0);
  expect(await readFile(join(stateDir, RUNTIME_FILE), "utf8")).not.toContain(token);

  child.kill("SIGTERM");
  await child.exited;
  children.delete(child);
  expect(await readRuntimeFile(stateDir)).toEqual({ status: "missing" });
}, 30_000);
