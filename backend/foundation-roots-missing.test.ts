import { ApiRequest as Request } from "./test-support/api-request";
import { afterAll, beforeAll, expect, spyOn, test } from "bun:test";
import { mkdir, mkdtemp, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { join } from "node:path";
import {
  bootstrapFirstAdmin,
  initializeFoundationState,
} from "./services/foundation-state";

// ALLOWED_FILE_ROOTS names one folder, and that folder is not there. The
// service's home folder is the default only for a setting that names nothing,
// so here every path is refused, the home folder too. The server looks again
// at every request, and says once in its log why it refuses.
//
// server.ts reads the setting when it is loaded and keeps one foundation state
// per process, so this file runs as its own chained `bun test` call.

const ENV_KEYS = [
  "HOME",
  "DECKTERM_STATE_DIR",
  "ALLOWED_FILE_ROOTS",
  "DECKTERM_RUNTIME_ENV",
  "DECKTERM_PUBLISH_MODE",
  "DECKTERM_LEGACY_NO_BOOTSTRAP",
  "DECKTERM_OS_ISOLATION",
  "CF_ACCESS_REQUIRED",
  "DECKTERM_ALLOW_ROOT_FILESYSTEM",
  "TMUX_BACKEND",
  "SHELL",
] as const;
const previousEnv: Record<string, string | undefined> = {};
for (const key of ENV_KEYS) previousEnv[key] = process.env[key];

let base: string;
let home: string;
let late: string;
let app: { fetch: (req: Request) => Response | Promise<Response> };

beforeAll(async () => {
  base = await mkdtemp(join(process.env.HOME || "/tmp", ".deckterm-late-root-"));
  home = join(base, "home");
  late = join(base, "late");
  await mkdir(home);
  await writeFile(join(home, "notes.txt"), "needle at home\n");

  const stateDir = join(base, "state");
  process.env.HOME = home;
  process.env.DECKTERM_STATE_DIR = stateDir;
  process.env.ALLOWED_FILE_ROOTS = late;
  process.env.DECKTERM_RUNTIME_ENV = "development";
  process.env.TMUX_BACKEND = "0";
  process.env.SHELL = "/bin/bash";
  delete process.env.DECKTERM_PUBLISH_MODE;
  delete process.env.DECKTERM_LEGACY_NO_BOOTSTRAP;
  delete process.env.DECKTERM_OS_ISOLATION;
  delete process.env.CF_ACCESS_REQUIRED;
  delete process.env.DECKTERM_ALLOW_ROOT_FILESYSTEM;

  const state = await initializeFoundationState({
    stateDir,
    // The home folder was an allowed root before the setting was changed.
    allowedFileRoots: [home],
    env: {},
  });
  const bootstrapped = await bootstrapFirstAdmin({
    state,
    stateDir,
    actorUserId: "anonymous",
    actorEmail: "anonymous",
    token: (await readFile(join(stateDir, "bootstrap-token"), "utf8")).trim(),
    authIdentity: { provider: "cloudflare_access", providerSubject: "anonymous" },
    env: {},
  });
  if (!bootstrapped.ok) throw new Error(`bootstrap failed: ${bootstrapped.error}`);
  state.db.close();

  app = (await import("./server")).createWebApp();
});

afterAll(async () => {
  for (const key of ENV_KEYS) {
    if (previousEnv[key] === undefined) delete process.env[key];
    else process.env[key] = previousEnv[key];
  }
  await rm(base, { recursive: true, force: true });
});

async function ask(method: string, path: string, body?: unknown) {
  const res = await app.fetch(
    new Request(`http://deckterm.test${path}`, {
      method,
      headers: { "content-type": "application/json" },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    }),
  );
  return { status: res.status, body: (await res.json()) as any };
}
const at = (path: string) => encodeURIComponent(path);

test("no folder of the setting exists: every path is refused, one line says why, and a folder that appears works without a restart", async () => {
  const errors = spyOn(console, "error").mockImplementation(() => {});
  const lines = () =>
    errors.mock.calls.map((call) => call.join(" ")).filter((line) => line.includes("ALLOWED_FILE_ROOTS"));
  try {
    const notes = join(home, "notes.txt");
    const requests = [
      ["GET", "/api/browse"],
      ["GET", `/api/browse?path=${at(home)}`],
      ["GET", "/api/browse?path=/"],
      ["GET", `/api/browse?path=${at(late)}`],
      ["GET", `/api/files/content?path=${at(notes)}`],
      ["PUT", "/api/files/content", { path: notes, content: "changed" }],
      ["GET", `/api/files/tree?cwd=${at(home)}`],
      ["POST", "/api/files/search", { cwd: home, query: "needle" }],
      ["POST", `/api/files/mkdir?path=${at(join(home, "new"))}`],
      ["POST", "/api/files/rename", { from: notes, to: join(home, "other.txt") }],
      ["DELETE", `/api/files?path=${at(notes)}`],
      ["GET", "/api/git/status"],
      ["POST", "/api/tasks", { title: "t", description: "d", projectRoot: home }],
      ["POST", "/api/terminals", { cols: 80, rows: 24 }],
      ["POST", "/api/terminals", { cwd: home, cols: 80, rows: 24 }],
      ["POST", "/api/terminals", { cwd: late, cols: 80, rows: 24 }],
    ] as const;
    // With the check of the registered folders behind this one, and without it.
    for (const registered of [true, false]) {
      if (registered) delete process.env.DECKTERM_LEGACY_NO_BOOTSTRAP;
      else process.env.DECKTERM_LEGACY_NO_BOOTSTRAP = "1";
      for (const [method, path, body] of requests) {
        const answer = await ask(method, path, body);
        expect({ registered, method, path, status: answer.status, setting: answer.body.setting }).toEqual({
          registered,
          method,
          path,
          status: 403,
          setting: "ALLOWED_FILE_ROOTS",
        });
      }
    }
    delete process.env.DECKTERM_LEGACY_NO_BOOTSTRAP;
    expect(await readFile(notes, "utf8")).toBe("needle at home\n");
    expect((await ask("GET", "/api/terminals")).body).toEqual([]);
    expect((await ask("GET", "/api/settings/env-info")).status).toBe(200);
    expect(lines()).toEqual([
      "[files] No folder of ALLOWED_FILE_ROOTS exists, so files and terminals are refused until one does.",
    ]);

    // It appears as a link to "/": every folder is never opened that way, only
    // with the switch for it (DECKTERM_ALLOW_ROOT_FILESYSTEM).
    await symlink("/", late);
    process.env.DECKTERM_LEGACY_NO_BOOTSTRAP = "1";
    for (const path of [notes, late, join(late, notes)])
      expect([path, (await ask("GET", `/api/files/content?path=${at(path)}`)).status]).toEqual([path, 403]);
    expect((await ask("POST", "/api/terminals", { cwd: home, cols: 80, rows: 24 })).status).toBe(403);
    delete process.env.DECKTERM_LEGACY_NO_BOOTSTRAP;
    await rm(late);

    // The folder is mounted late, and the home folder is a link into it now.
    await mkdir(join(late, "home"), { recursive: true });
    await writeFile(join(late, "a.txt"), "needle\n");
    await rm(home, { recursive: true });
    await symlink(join(late, "home"), home);
    expect(await ask("GET", `/api/browse?path=${at(late)}`)).toEqual({
      status: 200,
      body: { path: late, dirs: ["home"] },
    });
    expect((await ask("GET", `/api/files/content?path=${at(join(late, "a.txt"))}`)).body.content).toBe("needle\n");
    expect((await ask("GET", "/api/browse")).body.path).toBe(join(late, "home"));
    const started = await ask("POST", "/api/terminals", { cols: 80, rows: 24 });
    expect([started.status, started.body.cwd]).toEqual([200, late]);
    expect((await ask("DELETE", `/api/terminals/${started.body.id}`)).status).toBe(200);
    expect((await ask("GET", `/api/browse?path=${at(base)}`)).body).toMatchObject({ path: late, fallback: true });
    expect(lines()).toHaveLength(1);
  } finally {
    errors.mockRestore();
  }
}, 20_000);
