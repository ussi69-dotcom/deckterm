import { ApiRequest as Request } from "./test-support/api-request";
import { afterAll, beforeAll, expect, test } from "bun:test";
import {
  mkdtemp,
  rm,
  writeFile,
  mkdir,
  symlink,
  readFile,
  stat,
} from "node:fs/promises";
import { join } from "node:path";
import {
  bootstrapFirstAdmin,
  initializeFoundationState,
} from "./services/foundation-state";

// The file, git and search routes never serve DeckTerm's own state folder,
// also when it lies inside an allowed root, the usual layout: the state
// folder in the service account's home, the home as the allowed root
// (services/state-folder-guard.ts). Task worktrees in the state folder stay
// reachable. This file uses the module-level foundation-state singleton, so
// it runs as its own chained `bun test` invocation in package.json (right
// after files-tree.test.ts, whose setup it mirrors).

let allowedRoot: string; // stands for the service account's home
let stateDir: string; // <allowedRoot>/.deckterm
let app: { fetch: (req: Request) => Response | Promise<Response> };

beforeAll(async () => {
  const home = process.env.HOME || "/tmp";
  allowedRoot = await mkdtemp(join(home, ".deckterm-stateguard-root-"));
  stateDir = join(allowedRoot, ".deckterm");

  await mkdir(join(allowedRoot, "work"), { recursive: true });
  await writeFile(join(allowedRoot, "work", "notes.txt"), "needle in work\n");

  process.env.DECKTERM_STATE_DIR = stateDir;
  process.env.ALLOWED_FILE_ROOTS = allowedRoot;
  process.env.DECKTERM_RUNTIME_ENV = "development";
  delete process.env.DECKTERM_PUBLISH_MODE;
  delete process.env.DECKTERM_LEGACY_NO_BOOTSTRAP;
  delete process.env.CF_ACCESS_REQUIRED;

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

  // Files in the state folder: one plain file, and a task's worktree.
  await writeFile(join(stateDir, "inside.txt"), "needle in state\n");
  await mkdir(join(stateDir, "worktrees", "task-1"), { recursive: true });
  await writeFile(
    join(stateDir, "worktrees", "task-1", "file.txt"),
    "needle in worktree\n",
  );
  // A link inside the root that leads into the state folder.
  await symlink(stateDir, join(allowedRoot, "work", "link-to-state"));

  // The root is also a git repository (a home folder kept in git): the file
  // tree of a repository lists what git knows, dot folders included.
  git(allowedRoot, ["init", "-q"]);

  const { createWebApp } = await import("./server");
  app = createWebApp();
});

function git(cwd: string, args: string[]) {
  const result = Bun.spawnSync(["git", ...args], {
    cwd,
    env: { ...process.env, GIT_TERMINAL_PROMPT: "0" },
  });
  if (result.exitCode !== 0) {
    throw new Error(`git ${args.join(" ")} failed: ${result.stderr}`);
  }
}

afterAll(async () => {
  await rm(allowedRoot, { recursive: true, force: true });
});

function get(route: string, param: string, path: string) {
  return app.fetch(
    new Request(
      `http://deckterm.test${route}?${param}=${encodeURIComponent(path)}`,
    ),
  );
}

function post(route: string, body: unknown, method = "POST") {
  return app.fetch(
    new Request(`http://deckterm.test${route}`, {
      method,
      headers: { "content-type": "application/json" },
      body: JSON.stringify(body),
    }),
  );
}

test("a file in the allowed root is read as before", async () => {
  const res = await get(
    "/api/files/content",
    "path",
    join(allowedRoot, "work", "notes.txt"),
  );
  expect(res.status).toBe(200);
  expect(((await res.json()) as { content: string }).content).toBe(
    "needle in work\n",
  );
});

test("the database, the setup token file and any other file of the state folder are not handed out", async () => {
  // The database exists: the server opened it.
  expect((await stat(join(stateDir, "deckterm.db"))).isFile()).toBe(true);
  for (const name of ["deckterm.db", "inside.txt", "bootstrap-token"]) {
    for (const route of ["/api/files/content", "/api/files/download"]) {
      const res = await get(route, "path", join(stateDir, name));
      expect(res.status).toBe(403);
      const body = (await res.json()) as { reason?: string };
      expect(body.reason).toBe("no_matching_root");
      expect(JSON.stringify(body)).not.toContain("needle in state");
    }
  }
});

test("a link in the root that leads into the state folder opens nothing", async () => {
  const res = await get(
    "/api/files/content",
    "path",
    join(allowedRoot, "work", "link-to-state", "inside.txt"),
  );
  expect(res.status).toBe(403);
});

test("the state folder cannot be listed or searched", async () => {
  const tree = await get("/api/files/tree", "cwd", stateDir);
  expect(tree.status).toBe(403);
  expect(((await tree.json()) as { reason?: string }).reason).toBe(
    "forbidden_root",
  );
  const search = await post("/api/files/search", {
    cwd: stateDir,
    query: "needle",
  });
  expect(search.status).toBe(403);
  // The folder picker falls back to the root, as for any path it may not show.
  const browse = await get("/api/browse", "path", stateDir);
  expect(browse.status).toBe(200);
  expect(((await browse.json()) as { path: string }).path).toBe(allowedRoot);
});

test("a search from the root finds nothing of the state folder but its task worktrees", async () => {
  const res = await post("/api/files/search", {
    cwd: allowedRoot,
    query: "needle",
  });
  expect(res.status).toBe(200);
  const paths = (
    (await res.json()) as { matches: Array<{ path: string }> }
  ).matches.map((match) => match.path);
  expect(paths).toContain(join(allowedRoot, "work", "notes.txt"));
  expect(paths).toContain(join(stateDir, "worktrees", "task-1", "file.txt"));
  expect(paths.some((path) => path.endsWith("inside.txt"))).toBe(false);
});

test("the file tree of a repository that holds the state folder lists nothing of it", async () => {
  const res = await get("/api/files/tree", "cwd", allowedRoot);
  expect(res.status).toBe(200);
  const paths = (
    (await res.json()) as { files: Array<{ path: string }> }
  ).files.map((entry) => entry.path);
  expect(paths).toContain(join(allowedRoot, "work", "notes.txt"));
  // The walk leaves out dot folders anyway; a state folder with another name
  // is left out by the same rule as everywhere else.
  expect(paths.filter((path) => path.startsWith(`${stateDir}/`))).toEqual([]);
});

test("replace in files does not look into a file of the state folder that is named outright", async () => {
  const res = await post("/api/files/replace", {
    cwd: allowedRoot,
    query: "needle",
    replacement: "thread",
    preview: true,
    paths: [join(stateDir, "inside.txt"), join(allowedRoot, "work", "notes.txt")],
  });
  expect(res.status).toBe(200);
  const text = JSON.stringify(await res.json());
  expect(text).toContain("needle in work");
  expect(text).not.toContain("needle in state");
  expect(text).not.toContain("inside.txt");
});

test("nothing is written into the state folder", async () => {
  const target = join(stateDir, "planted.txt");
  const res = await post(
    "/api/files/content",
    { path: target, content: "planted\n", createOnly: true },
    "PUT",
  );
  expect(res.status).toBe(403);
  expect(await stat(target).catch(() => null)).toBeNull();
  const made = await app.fetch(
    new Request(
      `http://deckterm.test/api/files/mkdir?path=${encodeURIComponent(join(stateDir, "planted-folder"))}`,
      { method: "POST" },
    ),
  );
  expect(made.status).toBe(403);
  expect(await stat(join(stateDir, "planted-folder")).catch(() => null)).toBeNull();
});

test("nothing is moved into or out of the state folder, deleted in it or uploaded to it", async () => {
  const inState = join(stateDir, "inside.txt");
  const outside = join(allowedRoot, "work", "notes.txt");
  const into = await post("/api/files/rename", {
    from: outside,
    to: join(stateDir, "moved-in.txt"),
  });
  expect(into.status).toBe(403);
  const out = await post("/api/files/rename", {
    from: inState,
    to: join(allowedRoot, "work", "moved-out.txt"),
  });
  expect(out.status).toBe(403);
  const removed = await app.fetch(
    new Request(
      `http://deckterm.test/api/files?path=${encodeURIComponent(inState)}`,
      { method: "DELETE" },
    ),
  );
  expect(removed.status).toBe(403);
  const form = new FormData();
  form.append("file", new File(["uploaded\n"], "uploaded.txt"));
  const uploaded = await app.fetch(
    new Request(
      `http://deckterm.test/api/files/upload?path=${encodeURIComponent(stateDir)}&onExists=keep_both`,
      { method: "POST", body: form },
    ),
  );
  expect(uploaded.status).toBe(403);
  expect((await stat(inState)).isFile()).toBe(true);
  expect((await stat(outside)).isFile()).toBe(true);
  expect(await stat(join(stateDir, "moved-in.txt")).catch(() => null)).toBeNull();
  expect(await stat(join(stateDir, "uploaded.txt")).catch(() => null)).toBeNull();
  expect(
    await stat(join(allowedRoot, "work", "moved-out.txt")).catch(() => null),
  ).toBeNull();
});

test("a git call does not start in the state folder", async () => {
  for (const route of ["/api/git/status", "/api/git/diff", "/api/git/log"]) {
    const res = await get(route, "cwd", stateDir);
    expect(res.status).toBe(403);
  }
});

test("a task's worktree in the state folder is read as before", async () => {
  const res = await get(
    "/api/files/content",
    "path",
    join(stateDir, "worktrees", "task-1", "file.txt"),
  );
  expect(res.status).toBe(200);
  expect(((await res.json()) as { content: string }).content).toBe(
    "needle in worktree\n",
  );
});
