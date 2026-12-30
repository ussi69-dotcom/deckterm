import { ApiRequest as Request } from "./test-support/api-request";
import { afterAll, beforeAll, expect, test } from "bun:test";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import {
  bootstrapFirstAdmin,
  initializeFoundationState,
} from "./services/foundation-state";

// ALLOWED_FILE_ROOTS=/ (with DECKTERM_ALLOW_ROOT_FILESYSTEM=1) means every
// folder. "/" itself, DeckTerm's own state folder and the Trash stay refused.
// A second folder is named beside it.
//
// server.ts reads the setting when it is loaded and keeps one foundation state
// per process, so this file runs as its own chained `bun test` call. Every
// request names a folder that the test made, or is one that must be refused.

const ENV = {
  DECKTERM_ALLOW_ROOT_FILESYSTEM: "1",
  DECKTERM_RUNTIME_ENV: "development",
  TMUX_BACKEND: "0",
  SHELL: "/bin/bash",
  DECKTERM_PUBLISH_MODE: undefined,
  DECKTERM_LEGACY_NO_BOOTSTRAP: undefined,
  DECKTERM_OS_ISOLATION: undefined,
  CF_ACCESS_REQUIRED: undefined,
};
const previousEnv: Record<string, string | undefined> = {
  ALLOWED_FILE_ROOTS: process.env.ALLOWED_FILE_ROOTS,
  DECKTERM_STATE_DIR: process.env.DECKTERM_STATE_DIR,
};
function setEnv(values: Record<string, string | undefined>) {
  for (const [key, value] of Object.entries(values)) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
}

let base: string;
let work: string;
let own: string;
let stateDir: string;
let app: { fetch: (req: Request) => Response | Promise<Response> };

beforeAll(async () => {
  base = await mkdtemp(join(process.env.HOME || "/tmp", ".deckterm-slash-root-"));
  work = join(base, "work");
  own = join(base, "parent", "own");
  stateDir = join(base, "holder", "state");
  await mkdir(join(work, "sub"), { recursive: true });
  await mkdir(join(base, "holder"));
  await mkdir(own, { recursive: true });
  await writeFile(join(work, "a.txt"), "needle\n");
  await writeFile(join(work, "sub", "b.txt"), "needle\n");

  for (const key of Object.keys(ENV)) previousEnv[key] = process.env[key];
  setEnv({ ...ENV, ALLOWED_FILE_ROOTS: `/,${own}`, DECKTERM_STATE_DIR: stateDir });
  const state = await initializeFoundationState({
    stateDir,
    allowedFileRoots: ["/", own],
    env: { DECKTERM_ALLOW_ROOT_FILESYSTEM: "1" },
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
  setEnv(previousEnv);
  await rm(base, { recursive: true, force: true });
});

async function ask(method: string, path: string, body?: unknown) {
  const res = await app.fetch(
    new Request(`http://deckterm.test${path}`, {
      method,
      ...(body instanceof FormData
        ? { body }
        : body === undefined
          ? {}
          : { headers: { "content-type": "application/json" }, body: JSON.stringify(body) }),
    }),
  );
  return { status: res.status, body: (await res.json()) as any };
}
const at = (path: string) => encodeURIComponent(path);

test("a folder below / is listed, read, written and searched, and every path is answered as it is", async () => {
  expect(await ask("GET", `/api/browse?path=${at(work)}`)).toEqual({
    status: 200,
    body: { path: work, dirs: ["sub"] },
  });
  const top = await ask("GET", "/api/browse?path=/");
  expect([top.status, top.body.path]).toEqual([200, "/"]);

  const file = join(work, "a.txt");
  expect((await ask("GET", `/api/files/content?path=${at(file)}`)).body).toMatchObject({
    path: file,
    content: "needle\n",
  });
  const tree = await ask("GET", `/api/files/tree?cwd=${at(work)}`);
  expect(tree.body.files.map((f: any) => f.path).sort()).toEqual([file, join(work, "sub", "b.txt")]);
  const found = await ask("POST", "/api/files/search", { cwd: work, query: "needle" });
  expect(found.body.matches.map((m: any) => m.path).sort()).toEqual([file, join(work, "sub", "b.txt")]);

  const saved = await ask("PUT", "/api/files/content", { path: file, content: "needle 2\n" });
  expect(saved.status).toBe(200);
  expect(await readFile(file, "utf8")).toBe("needle 2\n");
  const made = await ask("PUT", "/api/files/content", { path: join(work, "new.txt"), content: "new", createOnly: true });
  expect(made.status).toBe(200);
  expect(await readFile(join(work, "new.txt"), "utf8")).toBe("new");
  expect(await ask("POST", `/api/files/mkdir?path=${at(join(work, "made"))}`)).toEqual({
    status: 200,
    body: { ok: true, path: join(work, "made") },
  });
  const form = new FormData();
  form.append("file", new File(["up"], "up.txt"));
  expect((await ask("POST", `/api/files/upload?path=${at(work)}`, form)).body).toMatchObject({
    ok: true,
    path: join(work, "up.txt"),
  });
});

test("a terminal starts in a folder below /", async () => {
  const started = await ask("POST", "/api/terminals", { cwd: work, cols: 80, rows: 24 });
  expect([started.status, started.body.cwd]).toEqual([200, work]);
  expect((await ask("DELETE", `/api/terminals/${started.body.id}`)).status).toBe(200);
});

test("a git repository below / is read", async () => {
  const repo = join(base, "repo");
  Bun.spawnSync(["git", "init", "-q", "-b", "main", repo]);
  await writeFile(join(repo, "c.txt"), "c");
  const status = await ask("GET", `/api/git/status?cwd=${at(repo)}`);
  expect([status.status, status.body.root]).toEqual([200, repo]);
  const tree = await ask("GET", `/api/files/tree?cwd=${at(repo)}`);
  expect(tree.body.files.map((f: any) => f.path)).toEqual([join(repo, "c.txt")]);
});

test("a file and a folder below / can be renamed; / itself and a folder that holds the state folder cannot", async () => {
  await writeFile(join(work, "old.txt"), "old");
  for (const [from, to] of [
    [join(work, "old.txt"), join(work, "sub", "renamed.txt")],
    [join(work, "sub"), join(work, "moved")],
    [join(work, "moved"), join(work, "sub")],
    // From one root to the other and back.
    [join(work, "up.txt"), join(own, "up.txt")],
    [join(own, "up.txt"), join(work, "up.txt")],
  ]) {
    expect({ from, ...(await ask("POST", "/api/files/rename", { from, to })) }).toEqual({
      from,
      status: 200,
      body: { ok: true },
    });
  }
  expect(await readFile(join(work, "sub", "renamed.txt"), "utf8")).toBe("old");

  const taken = await ask("POST", "/api/files/rename", { from: join(work, "sub"), to: join(work, "a.txt") });
  expect([taken.status, taken.body.reason]).toEqual([409, "exists"]);
  for (const from of ["/", own, join(base, "parent")])
    expect({ from, status: (await ask("POST", "/api/files/rename", { from, to: join(work, "taken") })).status }).toEqual({
      from,
      status: 403,
    });
  const holder = join(base, "holder");
  const held = await ask("POST", "/api/files/rename", { from: holder, to: join(base, "elsewhere") });
  expect([held.status, held.body.reason]).toEqual([403, "holds_state_folder"]);
  expect(existsSync(stateDir)).toBe(true);
});

test("/ itself and a folder that holds the state folder are not deleted", async () => {
  for (const path of ["/", own, join(base, "parent")])
    expect({ path, ...(await ask("DELETE", `/api/files?path=${at(path)}`)) }).toEqual({
      path,
      status: 403,
      body: { error: "Cannot delete root or home directory" },
    });
  const held = await ask("DELETE", `/api/files?path=${at(join(base, "holder"))}`);
  expect([held.status, held.body.reason]).toEqual([403, "holds_state_folder"]);
  expect(existsSync(stateDir)).toBe(true);
  // The Trash has no place in "/", so a delete there removes nothing; in a
  // folder that the setting names as well it works.
  const file = join(work, "sub", "b.txt");
  // The answer says what an administrator can do.
  const noTrash = {
    status: 403,
    body: {
      error:
        'The Trash needs an allowed folder other than "/": an administrator can name one beside it in ALLOWED_FILE_ROOTS.',
      reason: "binding_changed",
      detail: "no_trash_place",
    },
  };
  expect(await ask("DELETE", `/api/files?path=${at(file)}`)).toEqual(noTrash);
  expect(existsSync(file)).toBe(true);
  expect(await ask("GET", `/api/files/trash?path=${at(work)}`)).toEqual(noTrash);
  for (const action of ["restore", "purge"])
    expect(await ask("POST", `/api/files/trash/${action}`, { root: work, id: crypto.randomUUID() })).toEqual(noTrash);
  // What moves the old version to the Trash first changes nothing, and says
  // the same cause beside its own reason.
  const text = await readFile(file, "utf8");
  const { mtimeMs } = (await ask("GET", `/api/files/content?path=${at(file)}`)).body;
  const saved = await ask("PUT", "/api/files/content", {
    path: file,
    content: "mine",
    expectedMtimeMs: mtimeMs,
    diskVersionToTrash: true,
  });
  expect(saved).toMatchObject({ status: 409, body: { reason: "save_trash_failed", detail: "no_trash_place" } });
  const form = new FormData();
  form.append("file", new File(["new"], "b.txt"));
  const query = new URLSearchParams({ path: join(work, "sub"), onExists: "replace" });
  expect(await ask("POST", `/api/files/upload?${query}`, form)).toMatchObject({
    status: 409,
    body: { reason: "upload_replace_not_trashed", detail: "no_trash_place" },
  });
  const asked = { cwd: join(work, "sub"), query: "needle", replacement: "thread" };
  const preview = await ask("POST", "/api/files/replace", { ...asked, preview: true });
  const applied = await ask("POST", "/api/files/replace", {
    ...asked,
    preview: false,
    previewToken: preview.body.previewToken,
    files: preview.body.files.map((f: any) => f.path),
  });
  expect(applied).toMatchObject({
    status: 200,
    body: { results: [{ path: file, state: "error", reason: "no_copy", detail: "no_trash_place" }] },
  });
  expect(await readFile(file, "utf8")).toBe(text);

  const gone = join(own, "gone.txt");
  await writeFile(gone, "gone");
  expect((await ask("DELETE", `/api/files?path=${at(gone)}`)).status).toBe(200);
  expect(existsSync(gone)).toBe(false);
});

test("the state folder and the Trash stay refused", async () => {
  await mkdir(join(work, ".deckterm-trash"));
  await writeFile(join(work, ".deckterm-trash", "x.txt"), "x");
  for (const path of [
    join(stateDir, "deckterm.db"),
    join(stateDir, "bootstrap-token"),
    join(work, ".deckterm-trash", "x.txt"),
    "/.deckterm-trash/x.txt",
  ]) {
    expect({ path, status: (await ask("GET", `/api/files/content?path=${at(path)}`)).status }).toEqual({
      path,
      status: 403,
    });
  }
  expect((await ask("GET", `/api/git/status?cwd=${at(stateDir)}`)).status).toBe(403);
});
