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
  unlink,
} from "node:fs/promises";
import { join } from "node:path";
import { Database } from "bun:sqlite";
import {
  bootstrapFirstAdmin,
  initializeFoundationState,
} from "./services/foundation-state";

// The file, git and search routes never serve DeckTerm's own state folder,
// also when it lies inside an allowed root, the usual layout: the state
// folder in the service account's home, the home as the allowed root
// (services/state-folder-guard.ts). Task worktrees in the state folder stay
// reachable. The root here is also a git repository (a home folder kept in
// git): its git routes are refused until the repository ignores the state
// folder and tracks nothing in it. This file uses the module-level foundation-state singleton, so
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

function git(cwd: string, args: string[]): string {
  const result = Bun.spawnSync(["git", ...args], {
    cwd,
    env: { ...process.env, GIT_TERMINAL_PROMPT: "0" },
  });
  if (result.exitCode !== 0) {
    throw new Error(`git ${args.join(" ")} failed: ${result.stderr}`);
  }
  return result.stdout.toString();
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
  // Nor whether a name is there.
  for (const name of ["gone.txt", "no-folder/gone.txt"]) {
    const gone = await get("/api/files/content", "path", join(stateDir, name));
    expect(gone.status).toBe(403);
    expect(await gone.json()).not.toHaveProperty("missing");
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

// ── git in a repository whose work tree holds the state folder ─────────────

const GIT_READS = [
  "/api/git/status",
  "/api/git/diff",
  "/api/git/log",
  "/api/git/branches",
  "/api/git/stash",
  "/api/git/commit-files",
  "/api/git/show",
];
const GIT_CHANGES = [
  "stage",
  "resolve-stage",
  "unstage",
  "commit",
  "checkout",
  "branch",
  "stash",
  "discard",
  "push",
  "pull",
  "fetch",
];

async function expectStateFolderRefusal(res: Response, folder?: string) {
  expect(res.status).toBe(403);
  const body = (await res.json()) as {
    reason?: string;
    message?: string;
    folder?: string;
  };
  expect(body.reason).toBe("git_state_folder");
  expect(typeof body.message).toBe("string");
  if (folder !== undefined) expect(body.folder).toBe(folder);
  const text = JSON.stringify(body);
  expect(text).not.toContain("needle in state");
  expect(text).not.toContain("inside.txt");
  expect(text).not.toContain("bootstrap-token");
}

function gitStatusPaths(body: unknown): string[] {
  return ((body as { files?: Array<{ path: string }> }).files ?? []).map(
    (entry) => entry.path,
  );
}

test("every git route is refused in a repository whose work tree holds the state folder, from its top folder and from a folder below it", async () => {
  for (const cwd of [allowedRoot, join(allowedRoot, "work")]) {
    for (const route of GIT_READS) {
      await expectStateFolderRefusal(await get(route, "cwd", cwd), ".deckterm");
    }
    for (const op of GIT_CHANGES) {
      await expectStateFolderRefusal(
        await post(`/api/git/${op}`, { cwd }),
        ".deckterm",
      );
    }
  }
  // The call that showed a file of the folder before this rule.
  const shown = await app.fetch(
    new Request(
      `http://deckterm.test/api/git/diff?cwd=${encodeURIComponent(allowedRoot)}&path=${encodeURIComponent(".deckterm/inside.txt")}`,
    ),
  );
  await expectStateFolderRefusal(shown, ".deckterm");
  // Nothing was staged or committed on the way.
  expect(git(allowedRoot, ["status", "--porcelain", "--", ".deckterm"])).toContain(
    "?? .deckterm/",
  );
});

test("a repository that ignores the state folder and tracks nothing in it keeps its git, and git shows, stages and stashes nothing of the folder", async () => {
  await writeFile(join(allowedRoot, ".gitignore"), ".deckterm/\n");
  try {
    for (const cwd of [allowedRoot, join(allowedRoot, "work")]) {
      const status = await get("/api/git/status", "cwd", cwd);
      expect(status.status).toBe(200);
      const paths = gitStatusPaths(await status.json());
      expect(paths).toContain(".gitignore");
      expect(paths.filter((path) => path.startsWith(".deckterm"))).toEqual([]);
    }
    const diff = await app.fetch(
      new Request(
        `http://deckterm.test/api/git/diff?cwd=${encodeURIComponent(allowedRoot)}&path=${encodeURIComponent(".deckterm/inside.txt")}`,
      ),
    );
    expect(diff.status).toBe(200);
    expect(((await diff.json()) as { diff: string }).diff).toBe("");

    const staged = await post("/api/git/stage", {
      cwd: allowedRoot,
      paths: [".deckterm/inside.txt"],
    });
    expect(staged.status).toBe(400);
    expect(git(allowedRoot, ["ls-files", "--", ".deckterm"])).toBe("");

    // A stash with the untracked files takes the ignore file, not the folder.
    git(allowedRoot, ["config", "user.email", "tests@example.test"]);
    git(allowedRoot, ["config", "user.name", "Tests"]);
    git(allowedRoot, ["commit", "-q", "--allow-empty", "-m", "start"]);
    const stashed = await post("/api/git/stash", {
      cwd: allowedRoot,
      action: "push",
      includeUntracked: true,
    });
    expect(stashed.status).toBe(200);
    expect((await stat(join(stateDir, "inside.txt"))).isFile()).toBe(true);
    const inStash = git(allowedRoot, [
      "stash",
      "show",
      "--include-untracked",
      "--name-only",
      "stash@{0}",
    ]);
    expect(inStash).not.toContain(".deckterm");
    git(allowedRoot, ["stash", "pop", "-q"]);

    // A file of the folder that is tracked is not hidden by the ignore rule.
    git(allowedRoot, ["add", "-f", ".deckterm/inside.txt"]);
    await expectStateFolderRefusal(
      await get("/api/git/status", "cwd", allowedRoot),
      ".deckterm",
    );
    git(allowedRoot, ["rm", "-q", "--cached", ".deckterm/inside.txt"]);
    expect((await get("/api/git/status", "cwd", allowedRoot)).status).toBe(200);
  } finally {
    await unlink(join(allowedRoot, ".gitignore")).catch(() => {});
  }
  // Without the ignore rule the refusal is back.
  await expectStateFolderRefusal(
    await get("/api/git/status", "cwd", allowedRoot),
    ".deckterm",
  );
});

test("a repository of its own inside the root keeps its git, and no path or link in it shows a file of the state folder", async () => {
  const proj = join(allowedRoot, "work", "proj");
  await mkdir(proj, { recursive: true });
  git(proj, ["init", "-q"]);
  await writeFile(join(proj, "a.txt"), "plain line\n");
  await symlink(stateDir, join(proj, "dir-link"));
  await symlink(join(stateDir, "inside.txt"), join(proj, "file-link"));

  const status = await get("/api/git/status", "cwd", proj);
  expect(status.status).toBe(200);
  expect(gitStatusPaths(await status.json())).toContain("a.txt");

  const diffOf = async (path: string) => {
    const res = await app.fetch(
      new Request(
        `http://deckterm.test/api/git/diff?cwd=${encodeURIComponent(proj)}&path=${encodeURIComponent(path)}`,
      ),
    );
    return { status: res.status, text: await res.text() };
  };
  const plain = await diffOf("a.txt");
  expect(plain.status).toBe(200);
  expect(plain.text).toContain("+plain line");
  for (const path of [
    // Through a link to the folder: git does not follow it.
    "dir-link/inside.txt",
    // A link to the file: git shows where the link points, not the file.
    "file-link",
    // The file named outright, and by way of the folders above.
    join(stateDir, "inside.txt"),
    "../../.deckterm/inside.txt",
  ]) {
    const out = await diffOf(path);
    expect({ path, leaked: out.text.includes("needle in state") }).toEqual({
      path,
      leaked: false,
    });
  }
});

test("a task's worktree in the state folder keeps its git", async () => {
  const worktree = join(stateDir, "worktrees", "task-1");
  git(worktree, ["init", "-q"]);
  const res = await get("/api/git/status", "cwd", worktree);
  expect(res.status).toBe(200);
  expect(gitStatusPaths(await res.json())).toContain("file.txt");
});

test("a repository configured to have its work tree in the state folder, or to hold it, is refused too", async () => {
  const inState = join(allowedRoot, "work", "tree-in-state");
  const holdsState = join(allowedRoot, "work", "tree-holds-state");
  for (const [folder, workTree] of [
    [inState, stateDir],
    [holdsState, allowedRoot],
  ]) {
    await mkdir(folder, { recursive: true });
    git(folder, ["init", "-q"]);
    git(folder, ["config", "core.worktree", workTree]);
  }
  const first = await get("/api/git/status", "cwd", inState);
  await expectStateFolderRefusal(first);
  await expectStateFolderRefusal(
    await get("/api/git/status", "cwd", holdsState),
    ".deckterm",
  );
});

test("when git cannot name the top folder, every folder under a repository that holds the state folder is refused", async () => {
  const { chmod } = await import("node:fs/promises");
  const realGit = Bun.which("git");
  if (!realGit) throw new Error("git not found on PATH");
  // A git that is killed on every rev-parse, as at the time limit of a call.
  const shimDir = await mkdtemp(join(allowedRoot, "killed-git-"));
  await writeFile(
    join(shimDir, "git"),
    [
      "#!/bin/sh",
      'for a in "$@"; do',
      '  if [ "$a" = "rev-parse" ]; then kill -TERM $$; fi',
      "done",
      `exec "${realGit}" "$@"`,
      "",
    ].join("\n"),
  );
  await chmod(join(shimDir, "git"), 0o755);
  const savedPath = process.env.PATH;
  process.env.PATH = `${shimDir}:${savedPath}`;
  try {
    for (const cwd of [
      allowedRoot,
      join(allowedRoot, "work"),
      // Also the repository of its own and the task's worktree: without git
      // nobody can tell which `.git` entry above a folder git would take.
      join(allowedRoot, "work", "proj"),
      join(stateDir, "worktrees", "task-1"),
    ]) {
      const res = await get("/api/git/status", "cwd", cwd);
      expect({ cwd, status: res.status }).toEqual({ cwd, status: 503 });
      const body = (await res.json()) as { reason?: string };
      expect(body.reason).toBe("git_top_unknown");
      expect(JSON.stringify(body)).not.toContain("inside.txt");
    }
  } finally {
    process.env.PATH = savedPath;
    await rm(shimDir, { recursive: true, force: true });
  }
  // git answers again: the repository of its own and the worktree are back.
  for (const cwd of [
    join(allowedRoot, "work", "proj"),
    join(stateDir, "worktrees", "task-1"),
  ]) {
    expect((await get("/api/git/status", "cwd", cwd)).status).toBe(200);
  }
});

test("a fatal error of git that is not 'no repository here' does not open the repository that holds the state folder", async () => {
  // git answers 128 for every fatal error. A configuration it cannot read is
  // one, and it says nothing about what the work tree holds.
  const configPath = join(allowedRoot, ".git", "config");
  const config = await readFile(configPath, "utf8");
  await writeFile(configPath, config + "[core\n");
  try {
    for (const cwd of [allowedRoot, join(allowedRoot, "work")]) {
      const res = await get("/api/git/status", "cwd", cwd);
      expect({ cwd, status: res.status }).toEqual({ cwd, status: 503 });
      expect(((await res.json()) as { reason?: string }).reason).toBe(
        "git_top_unknown",
      );
    }
    const diff = await app.fetch(
      new Request(
        `http://deckterm.test/api/git/diff?cwd=${encodeURIComponent(allowedRoot)}&path=${encodeURIComponent(".deckterm/inside.txt")}`,
      ),
    );
    expect(diff.status).toBe(503);
    expect(await diff.text()).not.toContain("needle in state");
  } finally {
    await writeFile(configPath, config);
  }
  await expectStateFolderRefusal(
    await get("/api/git/status", "cwd", allowedRoot),
    ".deckterm",
  );
});

test("an ignore question git answers with a fatal error is refused: a submodule with its own sentence, anything else as 'cannot tell'", async () => {
  const { chmod } = await import("node:fs/promises");
  const realGit = Bun.which("git");
  if (!realGit) throw new Error("git not found on PATH");
  const shimWith = async (stderrLine: string) => {
    const dir = await mkdtemp(join(allowedRoot, "ignore-git-"));
    await writeFile(
      join(dir, "git"),
      [
        "#!/bin/sh",
        'for a in "$@"; do',
        '  if [ "$a" = "check-ignore" ]; then',
        `    echo "${stderrLine}" >&2`,
        "    exit 128",
        "  fi",
        "done",
        `exec "${realGit}" "$@"`,
        "",
      ].join("\n"),
    );
    await chmod(join(dir, "git"), 0o755);
    return dir;
  };
  const savedPath = process.env.PATH;
  const submodule = await shimWith(
    "fatal: Pathspec 'x/.deckterm' is in submodule 'x'",
  );
  const broken = await shimWith("fatal: index file corrupt");
  try {
    process.env.PATH = `${submodule}:${savedPath}`;
    const inSubmodule = await get("/api/git/status", "cwd", allowedRoot);
    expect(inSubmodule.status).toBe(403);
    const body = (await inSubmodule.json()) as {
      reason?: string;
      message?: string;
    };
    expect(body.reason).toBe("git_state_folder");
    expect(body.message).toContain("inside one of its submodules");

    process.env.PATH = `${broken}:${savedPath}`;
    const cannotTell = await get("/api/git/status", "cwd", allowedRoot);
    expect(cannotTell.status).toBe(503);
    expect(((await cannotTell.json()) as { reason?: string }).reason).toBe(
      "git_top_unknown",
    );
  } finally {
    process.env.PATH = savedPath;
    await rm(submodule, { recursive: true, force: true });
    await rm(broken, { recursive: true, force: true });
  }
});

// ── an upload that has the state folder's name, or a folder's ───────────────

// Trash rows of the server's database for one path, whatever their status: a
// folder that was moved and put back leaves a "restored" row, which the
// Trash listing does not show.
function trashRowsFor(relPath: string): number {
  const db = new Database(join(stateDir, "deckterm.db"), { readonly: true });
  try {
    const table = db
      .query(
        "SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'file_trash_items'",
      )
      .get();
    if (!table) return 0;
    return (
      db
        .query(
          "SELECT count(*) AS n FROM file_trash_items WHERE original_rel_path = ?",
        )
        .get(relPath) as { n: number }
    ).n;
  } finally {
    db.close();
  }
}

async function uploadNamed(dir: string, name: string, onExists?: string) {
  const form = new FormData();
  form.append("file", new File(["uploaded\n"], name));
  const query = new URLSearchParams({ path: dir });
  if (onExists) query.set("onExists", onExists);
  const res = await app.fetch(
    new Request(`http://deckterm.test/api/files/upload?${query}`, {
      method: "POST",
      body: form,
    }),
  );
  return { status: res.status, body: (await res.json()) as any };
}

// A rename changes a folder's ctime, so an unchanged ctime says the folder
// never moved, not even into the Trash and back.
async function expectStateFolderUploadRefused(onExists?: string) {
  const inside = join(stateDir, "inside.txt");
  const ctimeBefore = (await stat(stateDir)).ctimeMs;
  const answer = await uploadNamed(allowedRoot, ".deckterm", onExists);
  expect(answer.status).toBe(403);
  expect(answer.body.reason).toBe("state_folder_reserved");
  expect((await stat(stateDir)).ctimeMs).toBe(ctimeBefore);
  expect(await readFile(inside, "utf8")).toBe("needle in state\n");
  expect(trashRowsFor(".deckterm")).toBe(0);
  expect(await stat(join(allowedRoot, ".deckterm (1)")).catch(() => null)).toBeNull();
}

test("an upload named like the state folder with replace is refused, and the folder never moves", async () => {
  await expectStateFolderUploadRefused("replace");
});

test("an upload named like the state folder with keep both is refused, and nothing is written beside it", async () => {
  await expectStateFolderUploadRefused("keep_both");
});

test("an upload named like the state folder without a choice is refused", async () => {
  await expectStateFolderUploadRefused();
});

test("an upload with replace whose name is a folder answers that a folder has the name, and the folder never moves", async () => {
  const target = join(allowedRoot, "work");
  const folder = join(target, "build");
  await mkdir(folder, { recursive: true });
  await writeFile(join(folder, "keep.txt"), "keep\n");
  const ctimeBefore = (await stat(folder)).ctimeMs;
  const answer = await uploadNamed(target, "build", "replace");
  expect(answer.status).toBe(409);
  expect(answer.body).toMatchObject({
    reason: "upload_exists",
    existingKind: "dir",
    choices: ["keep_both"],
  });
  expect(answer.body.trashItemId).toBeUndefined();
  expect((await stat(folder)).ctimeMs).toBe(ctimeBefore);
  expect(await readFile(join(folder, "keep.txt"), "utf8")).toBe("keep\n");
  expect(trashRowsFor("work/build")).toBe(0);
});

// A name the server cannot use as a file name: empty, ".", "..", or a path
// whose last part is one of those. The multipart body is written by hand so
// the name reaches the server exactly as given (FormData and File may change
// some of them).
async function uploadRaw(dir: string, filename: string, onExists?: string) {
  const boundary = "----deckterm-upload-name-test";
  const body =
    `--${boundary}\r\n` +
    `Content-Disposition: form-data; name="file"; filename="${filename}"\r\n` +
    "Content-Type: application/octet-stream\r\n\r\n" +
    "uploaded\n\r\n" +
    `--${boundary}--\r\n`;
  const query = new URLSearchParams({ path: dir });
  if (onExists) query.set("onExists", onExists);
  const res = await app.fetch(
    new Request(`http://deckterm.test/api/files/upload?${query}`, {
      method: "POST",
      headers: { "content-type": `multipart/form-data; boundary=${boundary}` },
      body,
    }),
  );
  const text = await res.text();
  let json: { reason?: string; error?: string } = {};
  try {
    json = JSON.parse(text);
  } catch {}
  return { status: res.status, body: json };
}

test("an upload with an empty or path-like name never moves a folder", async () => {
  const work = join(allowedRoot, "work");
  const identity = async (path: string) => {
    const st = await stat(path);
    return { ino: st.ino, ctimeMs: st.ctimeMs };
  };
  const stateBefore = await identity(stateDir);
  const workBefore = await identity(work);
  // The last part of these is no file name.
  const noName = new Set(["", ".", "..", "./", "../", "a/.."]);
  // The last part of these is the state folder's name.
  const stateName = new Set([".deckterm/", "work/../.deckterm"]);
  const names = ["", ".", "..", "sub/", "./", "../", "a/..", ".deckterm/", "work/../.deckterm"];
  for (const name of names) {
    for (const onExists of [undefined, "keep_both", "replace"]) {
      const answer = await uploadRaw(allowedRoot, name, onExists);
      const seen = { name, onExists: onExists ?? "none", status: answer.status };
      expect(answer.status).toBeLessThan(500);
      if (noName.has(name)) {
        expect({ ...seen, body: answer.body }).toEqual({
          ...seen,
          status: 400,
          body: { error: "The file needs a name", reason: "bad_request" },
        });
      }
      if (stateName.has(name)) {
        expect({ ...seen, reason: answer.body.reason }).toEqual({
          ...seen,
          status: 403,
          reason: "state_folder_reserved",
        });
      }
      expect({ ...seen, state: await identity(stateDir) }).toEqual({ ...seen, state: stateBefore });
      expect({ ...seen, work: await identity(work) }).toEqual({ ...seen, work: workBefore });
    }
  }
  expect(await readFile(join(stateDir, "inside.txt"), "utf8")).toBe("needle in state\n");
  // "sub/" is a usable name once its last part is taken: the upload with
  // "replace" came last and left its bytes in the file "sub".
  expect((await stat(join(allowedRoot, "sub"))).isFile()).toBe(true);
  expect(await readFile(join(allowedRoot, "sub"), "utf8")).toBe("uploaded\n");
});
