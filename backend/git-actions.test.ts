import { ApiRequest as Request } from "./test-support/api-request";
import { afterAll, beforeAll, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import {
  GIT_OBJECT_NOT_HERE_MESSAGE,
  GIT_TOP_CHANGED_MESSAGE,
  GIT_TOP_UNKNOWN_MESSAGE,
} from "./git-readonly";
import { rmSync, writeFileSync } from "node:fs";
import { mkdir, mkdtemp, rm, symlink, writeFile, readFile } from "node:fs/promises";
import { basename, dirname, join } from "node:path";
import {
  bootstrapFirstAdmin,
  initializeFoundationState,
} from "./services/foundation-state";
import { CommandStartError, runCommandGroup } from "./services/bounded-command";
import { GIT_KINDS, makePartialGitRepo } from "./test-support/hostile-git-repo";

// Git action endpoints (push/pull/fetch/discard/stash/branch) share the
// module-level foundation-state singleton, so this file runs as its own
// chained `bun test` invocation in package.json (see foundation-c2.test.ts).

let stateDir: string;
let allowedRoot: string;
let repo: string; // working repo inside allowedRoot
let remote: string; // bare repo acting as origin (file:// remote, offline)
let app: { fetch: (req: Request) => Response | Promise<Response> };
let classifyGitStatusFailure: typeof import("./server").classifyGitStatusFailure;
let classifyGitShowFailure: typeof import("./server").classifyGitShowFailure;
let setGitCallSeamsForTests: typeof import("./server").setGitCallSeamsForTests;
let readGitPrintedName: typeof import("./server").readGitPrintedName;
let parseGitNameStatus: typeof import("./server").parseGitNameStatus;

async function git(cwd: string, ...args: string[]): Promise<string> {
  const proc = Bun.spawn(["git", ...args], {
    cwd,
    stdout: "pipe",
    stderr: "pipe",
  });
  const [out, err, code] = await Promise.all([
    new Response(proc.stdout).text(),
    new Response(proc.stderr).text(),
    proc.exited,
  ]);
  if (code !== 0) throw new Error(`git ${args.join(" ")} failed: ${err}`);
  return out;
}

beforeAll(async () => {
  const home = process.env.HOME || "/tmp";
  stateDir = await mkdtemp(join(home, ".deckterm-gitactions-state-"));
  allowedRoot = await mkdtemp(join(home, ".deckterm-gitactions-root-"));
  repo = join(allowedRoot, "repo");
  remote = join(allowedRoot, "origin.git");

  await git(allowedRoot, "init", "--bare", "origin.git");
  await git(allowedRoot, "init", "-b", "main", "repo");
  await git(repo, "config", "user.email", "test@deckterm.local");
  await git(repo, "config", "user.name", "DeckTerm Test");
  await writeFile(join(repo, "a.txt"), "one\n");
  await git(repo, "add", ".");
  await git(repo, "commit", "-m", "initial");
  await git(repo, "remote", "add", "origin", remote);
  await git(repo, "push", "-u", "origin", "main");

  process.env.DECKTERM_STATE_DIR = stateDir;
  process.env.ALLOWED_FILE_ROOTS = allowedRoot;
  process.env.DECKTERM_RUNTIME_ENV = "development";
  // Same env isolation as foundation-c2.test.ts (Bun .env auto-load + service
  // env leak through DeckTerm terminals — see 5fcd118).
  delete process.env.DECKTERM_PUBLISH_MODE;
  delete process.env.DECKTERM_LEGACY_NO_BOOTSTRAP;
  // CF_ACCESS_REQUIRED leaks from the service env in DeckTerm terminals since
  // the 2026-06-12 Cloudflare Access switch; server.ts reads it at import time
  // and would 401 every request without an edge JWT.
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

  const serverModule = await import("./server");
  const { createWebApp } = serverModule;
  classifyGitStatusFailure = serverModule.classifyGitStatusFailure;
  classifyGitShowFailure = serverModule.classifyGitShowFailure;
  setGitCallSeamsForTests = serverModule.setGitCallSeamsForTests;
  readGitPrintedName = serverModule.readGitPrintedName;
  parseGitNameStatus = serverModule.parseGitNameStatus;
  app = createWebApp();
});

afterAll(async () => {
  await Promise.all(
    [stateDir, allowedRoot].map((d) => rm(d, { recursive: true, force: true })),
  );
});

function post(path: string, body: unknown) {
  return app.fetch(
    new Request(`http://deckterm.test${path}`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(body),
    }),
  );
}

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

// ── Merge-conflict classification & merge-resolve flow (Track D slice D3) ──

// Writes a raw git blob and returns its hash.
async function hashBlob(cwd: string, content: string): Promise<string> {
  const proc = Bun.spawn(["git", "hash-object", "-w", "--stdin"], {
    cwd,
    stdin: "pipe",
    stdout: "pipe",
    stderr: "pipe",
  });
  proc.stdin.write(content);
  proc.stdin.end();
  const [out, err, code] = await Promise.all([
    new Response(proc.stdout).text(),
    new Response(proc.stderr).text(),
    proc.exited,
  ]);
  if (code !== 0) throw new Error(`hash-object failed: ${err}`);
  return out.trim();
}

// Fabricates an unmerged index entry for `path` with the given (stage,
// content) pairs — no real `git merge` needed, so every XY conflict shape
// (including the hard-to-reproduce ones like DD/AU/UA/UD/DU) is directly
// constructible. The stage→XY mapping was verified empirically against real
// git (1.3.x): stage1 only → DD, stage2 only → AU, stage3 only → UA,
// stage2+3 → AA, stage1+2 → UD, stage1+3 → DU, stage1+2+3 → UU.
async function setIndexStages(
  cwd: string,
  path: string,
  stages: Array<{ stage: 1 | 2 | 3; content: string }>,
): Promise<void> {
  try {
    await git(cwd, "rm", "--cached", "-f", "--ignore-unmatch", "--", path);
  } catch {
    // no pre-existing entry — fine.
  }
  const lines: string[] = [];
  for (const s of stages) {
    const hash = await hashBlob(cwd, s.content);
    lines.push(`100644 ${hash} ${s.stage}\t${path}`);
  }
  const proc = Bun.spawn(["git", "update-index", "--index-info"], {
    cwd,
    stdin: "pipe",
    stdout: "pipe",
    stderr: "pipe",
  });
  proc.stdin.write(lines.join("\n") + "\n");
  proc.stdin.end();
  const [, err, code] = await Promise.all([
    new Response(proc.stdout).text(),
    new Response(proc.stderr).text(),
    proc.exited,
  ]);
  if (code !== 0) throw new Error(`update-index --index-info failed: ${err}`);
}

test("status reports upstream ahead/behind", async () => {
  await writeFile(join(repo, "a.txt"), "two\n");
  await git(repo, "commit", "-am", "second");
  const res = await app.fetch(
    new Request(
      `http://deckterm.test/api/git/status?cwd=${encodeURIComponent(repo)}`,
    ),
  );
  expect(res.status).toBe(200);
  const data = (await res.json()) as any;
  expect(data.branch).toBe("main");
  expect(data.upstream).toBe("origin/main");
  expect(data.ahead).toBe(1);
  expect(data.behind).toBe(0);
});

test("status exposes the repo toplevel as root", async () => {
  const res = await app.fetch(
    new Request(
      `http://deckterm.test/api/git/status?cwd=${encodeURIComponent(repo)}`,
    ),
  );
  expect(res.status).toBe(200);
  const data = (await res.json()) as any;
  // Compare against git's own toplevel (handles symlink-resolved tmp paths).
  const toplevel = (await git(repo, "rev-parse", "--show-toplevel")).trim();
  expect(data.root).toBe(toplevel);
});

test("status treats an allowed non-repository directory as a normal probe result", async () => {
  const { mkdir } = await import("node:fs/promises");
  const nonRepo = join(allowedRoot, "not-a-repository");
  await mkdir(nonRepo, { recursive: true });
  const res = await app.fetch(
    new Request(
      `http://deckterm.test/api/git/status?cwd=${encodeURIComponent(nonRepo)}`,
    ),
  );
  expect(res.status).toBe(200);
  expect(await res.json()).toMatchObject({
    error: "Not a git repository",
    isRepository: false,
  });
});

test("status detects a non-repository even when git speaks another language", async () => {
  // Simulate a host whose git has translations installed (none are on the CI
  // image): a `git` shim earlier on PATH rewrites git's English stderr into
  // German unless the caller pinned LC_ALL=C. Detection must not depend on
  // the service locale.
  const { mkdir, chmod } = await import("node:fs/promises");
  const realGit = Bun.which("git");
  if (!realGit) throw new Error("git not found on PATH");
  const shimDir = await mkdtemp(join(allowedRoot, "localized-git-"));
  const shim = join(shimDir, "git");
  await writeFile(
    shim,
    [
      "#!/bin/sh",
      `if [ "$LC_ALL" = "C" ]; then exec "${realGit}" "$@"; fi`,
      'err="$(mktemp)"',
      `"${realGit}" "$@" 2>"$err"`,
      "code=$?",
      "sed 's/not a git repository/Kein Git-Repository/' \"$err\" >&2",
      'rm -f "$err"',
      'exit "$code"',
      "",
    ].join("\n"),
  );
  await chmod(shim, 0o755);
  const nonRepo = join(allowedRoot, "not-a-repository-localized");
  await mkdir(nonRepo, { recursive: true });

  const savedPath = process.env.PATH;
  const savedLang = process.env.LANG;
  const savedLcAll = process.env.LC_ALL;
  process.env.PATH = `${shimDir}:${savedPath}`;
  process.env.LANG = "de_DE.UTF-8";
  delete process.env.LC_ALL;
  try {
    const res = await app.fetch(
      new Request(
        `http://deckterm.test/api/git/status?cwd=${encodeURIComponent(nonRepo)}`,
      ),
    );
    expect(res.status).toBe(200);
    expect(await res.json()).toMatchObject({
      error: "Not a git repository",
      isRepository: false,
    });

    // A real repository still reports its branch through the same shim.
    const ok = await app.fetch(
      new Request(
        `http://deckterm.test/api/git/status?cwd=${encodeURIComponent(repo)}`,
      ),
    );
    expect(ok.status).toBe(200);
    expect(((await ok.json()) as any).branch).toBe("main");
  } finally {
    process.env.PATH = savedPath;
    if (savedLang === undefined) delete process.env.LANG;
    else process.env.LANG = savedLang;
    if (savedLcAll === undefined) delete process.env.LC_ALL;
    else process.env.LC_ALL = savedLcAll;
    await rm(shimDir, { recursive: true, force: true });
  }
});

test("status failure classification preserves operational errors", () => {
  expect(
    classifyGitStatusFailure(
      429,
      "isolation_busy: too many concurrent isolated operations",
    ),
  ).toEqual({
    status: 429,
    body: {
      error: "isolation_busy",
      message: "isolation_busy: too many concurrent isolated operations",
    },
  });
  expect(classifyGitStatusFailure(128, "fatal: permission denied")).toEqual({
    status: 502,
    body: {
      error: "Git status failed",
      message: "fatal: permission denied",
    },
  });
});

test("push syncs ahead commits to origin; status ahead drops to 0", async () => {
  const res = await post("/api/git/push", { cwd: repo });
  expect(res.status).toBe(200);
  const status = (await (
    await app.fetch(
      new Request(
        `http://deckterm.test/api/git/status?cwd=${encodeURIComponent(repo)}`,
      ),
    )
  ).json()) as any;
  expect(status.ahead).toBe(0);
});

test("fetch and pull succeed against the local remote", async () => {
  expect((await post("/api/git/fetch", { cwd: repo })).status).toBe(200);
  expect((await post("/api/git/pull", { cwd: repo })).status).toBe(200);
});

test("git mutations outside an allowed root are denied", async () => {
  const res = await post("/api/git/push", { cwd: "/etc" });
  expect(res.status).toBe(403);
});

test("discard requires confirm:true", async () => {
  await writeFile(join(repo, "a.txt"), "dirty\n");
  const res = await post("/api/git/discard", { cwd: repo, paths: ["a.txt"] });
  expect(res.status).toBe(400);
});

test("discard restores tracked files and deletes untracked ones", async () => {
  await writeFile(join(repo, "untracked.txt"), "tmp\n");
  const res = await post("/api/git/discard", {
    cwd: repo,
    paths: ["a.txt", "untracked.txt"],
    confirm: true,
  });
  expect(res.status).toBe(200);
  expect(await readFile(join(repo, "a.txt"), "utf8")).toBe("two\n");
  expect(await Bun.file(join(repo, "untracked.txt")).exists()).toBe(false);
});

// `git restore` removes what sits in the place of a file it writes back, or in
// the place of a folder above it, and exits 0. The route looks first.

// A discard that must be refused: 409 and no audit row of a change. Returns
// the answer.
async function refusedDiscard(top: string, paths: string[]): Promise<any> {
  const changes = () =>
    queryAudit("action = ? and reason = ?", "git.discard", "change").length;
  const before = changes();
  const res = await post("/api/git/discard", { cwd: top, paths, confirm: true });
  const data = (await res.json()) as any;
  expect({ status: res.status, error: data.error }).toEqual({
    status: 409,
    error: "Discard refused",
  });
  expect(changes()).toBe(before);
  return data;
}

// What sits at a path itself, without following a link.
async function kindAt(path: string): Promise<string> {
  const { lstat } = await import("node:fs/promises");
  try {
    const st = await lstat(path);
    if (st.isDirectory()) return "folder";
    if (st.isSymbolicLink()) return "link";
    return st.isFile() ? "file" : "other";
  } catch {
    return "nothing";
  }
}

// A repository whose folder docs (with the tracked docs/guide.md) was moved to
// "<name>-moved" beside it.
async function movedDocsRepo(name: string): Promise<string> {
  const { rename } = await import("node:fs/promises");
  const top = await patternRepo(name, ["docs/guide.md", "other.txt"]);
  await rename(join(top, "docs"), join(allowedRoot, `${name}-moved`));
  return top;
}

test("discard is refused when a file sits in the place of the tracked file's folder", async () => {
  const top = await movedDocsRepo("way-file");
  await writeFile(join(top, "docs"), "text of its own\n");
  const data = await refusedDiscard(top, ["docs/guide.md"]);
  expect(data.reason).toBe("path_in_the_way");
  expect(data.paths).toEqual(["docs"]);
  expect(data.message).toBe(
    '"docs" is a file now, where the folder of "docs/guide.md" has to be. Move or delete it, then discard again.',
  );
  // Still the file with its text, so docs/guide.md was not restored either.
  expect(await readFile(join(top, "docs"), "utf8")).toBe("text of its own\n");
});

test("discard with one blocked path leaves the other paths of the request alone too", async () => {
  const top = await movedDocsRepo("way-whole");
  await writeFile(join(top, "docs"), "text of its own\n");
  await writeFile(join(top, "other.txt"), "changed\n");
  await writeFile(join(top, "fresh.txt"), "fresh\n");
  const data = await refusedDiscard(top, ["other.txt", "fresh.txt", "docs/guide.md"]);
  expect(data.paths).toEqual(["docs"]);
  expect(await readFile(join(top, "docs"), "utf8")).toBe("text of its own\n");
  expect(await readFile(join(top, "other.txt"), "utf8")).toBe("changed\n");
  expect(await readFile(join(top, "fresh.txt"), "utf8")).toBe("fresh\n");
});

test("discard is refused when a folder with files sits in the place of the tracked file", async () => {
  const { mkdir } = await import("node:fs/promises");
  const top = await patternRepo("way-folder", ["notes.txt", "deep/notes.txt"]);
  for (const name of ["notes.txt", "deep/notes.txt"]) {
    await rm(join(top, name));
    await mkdir(join(top, name));
    await writeFile(join(top, name, "mine.txt"), "mine\n");
  }
  const data = await refusedDiscard(top, ["notes.txt", "deep/notes.txt"]);
  expect(data.reason).toBe("path_in_the_way");
  expect([...data.paths].sort()).toEqual(["deep/notes.txt/", "notes.txt/"]);
  expect(data.message).toMatch(
    /^"(deep\/)?notes\.txt" is a folder with something in it now, where a file has to be\. Move or delete it, then discard again\.$/,
  );
  for (const name of ["notes.txt", "deep/notes.txt"]) {
    expect(await readFile(join(top, name, "mine.txt"), "utf8")).toBe("mine\n");
  }
});

test("discard is refused when a repository with commits sits in the place of the tracked file", async () => {
  // git lists the tracked file as changed in type then, not as deleted.
  const top = await patternRepo("way-repository", ["notes.txt"]);
  await rm(join(top, "notes.txt"));
  await git(top, "init", "-b", "main", "notes.txt");
  const nested = join(top, "notes.txt");
  await git(nested, "config", "user.email", "test@deckterm.local");
  await git(nested, "config", "user.name", "DeckTerm Test");
  await git(nested, "commit", "--allow-empty", "-m", "nested");
  expect(await git(top, "status", "--porcelain", "--", "notes.txt")).toBe(
    " T notes.txt\n",
  );
  const data = await refusedDiscard(top, ["notes.txt"]);
  expect(data.paths).toEqual(["notes.txt/"]);
  expect(await git(nested, "log", "--format=%s")).toBe("nested\n");
});

test("discard is refused when a link sits in the place of the tracked file's folder", async () => {
  const { symlink } = await import("node:fs/promises");
  const top = await movedDocsRepo("way-link");
  await symlink(join(allowedRoot, "way-link-moved"), join(top, "docs"));
  const data = await refusedDiscard(top, ["docs/guide.md"]);
  expect(data.reason).toBe("path_in_the_way");
  expect(data.paths).toEqual(["docs"]);
  expect(data.message).toContain('"docs" is a symbolic link now');
  expect(await kindAt(join(top, "docs"))).toBe("link");
});

test("discard still restores where nothing would be lost", async () => {
  const { mkdir, symlink } = await import("node:fs/promises");
  const top = await patternRepo("way-free", [
    "gone/deep/file.txt",
    "kept/file.txt",
    "empty.txt",
    "link.txt",
  ]);
  // The folder is missing, the file is changed, an empty folder sits in the
  // place of a file, a link replaced a file (the change being discarded).
  await rm(join(top, "gone"), { recursive: true });
  await writeFile(join(top, "kept/file.txt"), "changed\n");
  await rm(join(top, "empty.txt"));
  await mkdir(join(top, "empty.txt"));
  await rm(join(top, "link.txt"));
  await symlink("kept", join(top, "link.txt"));
  await mkdir(join(top, "fresh"));
  await writeFile(join(top, "fresh/file.txt"), "fresh\n");
  const tracked = ["empty.txt", "gone/deep/file.txt", "kept/file.txt", "link.txt"];
  const res = await post("/api/git/discard", {
    cwd: top,
    paths: [...tracked, "fresh/file.txt"],
    confirm: true,
  });
  expect(res.status).toBe(200);
  for (const name of tracked) {
    expect(await kindAt(join(top, name))).toBe("file");
    expect(await readFile(join(top, name), "utf8")).toBe("committed\n");
  }
  expect(await kindAt(join(top, "fresh/file.txt"))).toBe("nothing");
});

test("discard of a submodule is refused, and one whose folder is missing gets an empty folder back", async () => {
  const { rename } = await import("node:fs/promises");
  const top = await patternRepo("way-submodule", ["a.txt"]);
  await git(top, "init", "-b", "main", "sub");
  const sub = join(top, "sub");
  await git(sub, "config", "user.email", "test@deckterm.local");
  await git(sub, "config", "user.name", "DeckTerm Test");
  await writeFile(join(sub, "s.txt"), "committed\n");
  await git(sub, "add", ".");
  await git(sub, "commit", "-m", "sub");
  await git(top, "add", "sub");
  await git(top, "commit", "-m", "add sub");
  await writeFile(join(sub, "s.txt"), "changed\n");
  expect((await refusedDiscard(top, ["sub"])).reason).toBe("submodule");
  expect(await readFile(join(sub, "s.txt"), "utf8")).toBe("changed\n");
  await rename(sub, join(allowedRoot, "way-submodule-moved"));
  // The status says the same as for a deleted file, and nothing can be lost.
  expect(await git(top, "status", "--porcelain")).toBe(" D sub\n");
  expect((await discardOf(top, ["sub"])).status).toBe(200);
  expect(await kindAt(sub)).toBe("folder");
  expect(await git(top, "status", "--porcelain")).toBe("");
});

// git restore leaves a submodule as it is and exits 0; with submodule.recurse
// it resets the files and the commit inside, which the list never showed.
test("discard that names a submodule or a path inside one is refused as a whole, and nothing inside changes", async () => {
  const from = await patternRepo("submodule-from", ["f.txt"]);
  const top = await patternRepo("submodule-discard", ["a.txt", "staged.txt"]);
  await git(top, "-c", "protocol.file.allow=always", "submodule", "--quiet", "add", from, "deep/lib");
  await git(top, "commit", "-q", "-m", "add the submodule");
  await git(top, "config", "submodule.recurse", "true");
  const lib = join(top, "deep/lib");
  await git(lib, "config", "user.email", "test@deckterm.local");
  await git(lib, "config", "user.name", "DeckTerm Test");
  await writeFile(join(top, "a.txt"), "changed\n");
  await writeFile(join(top, "fresh.txt"), "fresh\n");
  const refused = async (state: string, status: string, requests: string[][]) => {
    expect(await git(top, "status", "--porcelain", "--", "deep")).toBe(status);
    const head = await git(lib, "rev-parse", "HEAD");
    const inside = await git(lib, "status", "--porcelain");
    for (const paths of requests) {
      const data = await refusedDiscard(top, paths);
      expect({ state, paths, reason: data.reason }).toEqual({ state, paths, reason: "submodule" });
    }
    expect(await git(lib, "rev-parse", "HEAD")).toBe(head);
    expect(await git(lib, "status", "--porcelain")).toBe(inside);
    expect(await readFile(join(top, "a.txt"), "utf8")).toBe("changed\n");
    expect(await readFile(join(top, "fresh.txt"), "utf8")).toBe("fresh\n");
  };
  const named = [["deep/lib"], ["./deep/lib/"], ["a.txt", "fresh.txt", "deep/lib"], ["deep/lib/f.txt"], ["a.txt", "deep/lib/f.txt"]];
  const around = [["deep"], ["."]];

  await writeFile(join(lib, "new.txt"), "mine\n");
  await refused("only an untracked file inside", " M deep/lib\n", [...named, ...around]);
  await writeFile(join(lib, "f.txt"), "mine\n");
  await refused("a changed file inside", " M deep/lib\n", [...named, ...around]);
  expect(await readFile(join(lib, "f.txt"), "utf8")).toBe("mine\n");
  expect((await refusedDiscard(top, ["a.txt", "deep/lib"])).message).toBe(
    '"deep/lib" is a submodule, so nothing was discarded: DeckTerm does not discard the changes of a submodule, do that inside it.',
  );
  expect((await refusedDiscard(top, ["a.txt", "deep/lib/f.txt"])).message).toBe(
    '"deep/lib/f.txt" lies in "deep/lib", which is a Git repository of its own (a submodule, for example), so nothing was discarded: DeckTerm does not discard changes there, do that inside it.',
  );
  await git(lib, "add", ".");
  await git(lib, "commit", "-q", "-m", "mine");
  await refused("a new commit", " M deep/lib\n", [...named, ...around]);
  await git(top, "add", "deep/lib");
  await refused("its commit is staged", "M  deep/lib\n", named);
  // Beside other paths of a folder a staged one is left, as a staged file is.
  expect(await discardOf(top, ["."])).toEqual({
    status: 200,
    answer: {
      ok: true,
      discarded: { tracked: ["a.txt"], untracked: ["fresh.txt"] },
      staged: ["deep/lib"],
    },
  });
  expect(await readFile(join(lib, "f.txt"), "utf8")).toBe("mine\n");
  // Also when the request asks for untracked files only.
  const res = await post("/api/git/discard", { cwd: top, paths: ["deep/lib"], untracked: true, confirm: true });
  expect({ status: res.status, reason: ((await res.json()) as any).reason }).toEqual({ status: 409, reason: "submodule" });
});

test("checkDiscard tells a submodule from a file, the same with and without per-user isolation", async () => {
  const { mkdir, symlink } = await import("node:fs/promises");
  const { checkDiscard, executors } = await discardChecks();
  const top = join(allowedRoot, "submodule-rule");
  await mkdir(join(top, "plain"), { recursive: true });
  await writeFile(join(top, "file"), "x");
  await git(top, "init", "-q", "lib");
  await symlink("lib", join(top, "link"));
  const cases: Array<[asked: string, listed: Array<[string, string]>, refused: boolean]> = [
    ["lib", [[" M", "lib"]], true],
    ["lib", [["M ", "lib"]], true],
    ["lib/", [["AM", "lib"]], true],
    ["file", [[" M", "file"]], false],
    ["file", [["M ", "file"]], false],
    // Not listed: inside a repository of its own, or nothing at all. A tracked
    // file beside a new repository is listed and stays one that can be named.
    ["lib/x", [], true],
    ["lib/x/y", [[" M", "file"]], true],
    ["lib/x", [[" M", "lib/x"]], false],
    ["lib", [[" M", "lib/x"]], false],
    ["plain/x", [], false],
    ["file", [], false],
    ["gone/x", [], false],
    ["link/x", [], false],
    [".", [], false],
    ["../submodule-rule/lib/x", [], false],
    [".git/config", [], false],
  ];
  for (const fx of executors) {
    for (const [path, entries, refused] of cases) {
      const listed = entries.map(([rawStatus, path]) => ({ rawStatus, path }));
      const refusal = await checkDiscard(fx, allowedRoot, "submodule-rule", {
        tracked: listed.filter(({ rawStatus }) => rawStatus[1] !== " "),
        requested: [path],
        listed,
      });
      expect({ brokered: fx.brokered, path, listed, reason: refusal?.reason }).toEqual({
        brokered: fx.brokered,
        path,
        listed,
        reason: refused ? "submodule" : undefined,
      });
    }
  }
});

test("discard is refused when the look at a folder is not possible", async () => {
  if (process.getuid?.() === 0) return; // root may look everywhere
  const { chmod } = await import("node:fs/promises");
  const top = await patternRepo("way-unreadable", ["docs/guide.md"]);
  await rm(join(top, "docs/guide.md"));
  // Entering and writing stay allowed, listing does not.
  await chmod(join(top, "docs"), 0o300);
  try {
    const res = await post("/api/git/discard", {
      cwd: top,
      paths: ["docs/guide.md"],
      confirm: true,
    });
    expect(res.status).toBe(403);
    expect(await res.json()).toEqual({ error: "Discard refused", reason: "permission" });
    expect(await kindAt(join(top, "docs/guide.md"))).toBe("nothing");
  } finally {
    await chmod(join(top, "docs"), 0o700);
  }
});

test("discard of an untracked file in the place of a tracked folder removes only that file", async () => {
  const top = await movedDocsRepo("way-remove");
  await writeFile(join(top, "docs"), "text of its own\n");
  // The panel sends the path as status listed it.
  const status = await getGit("/api/git/status", { cwd: top });
  const listed = ((await status.json()) as any).files.filter((f: any) => f.status === "??");
  expect(listed.map((f: any) => f.path)).toEqual(["docs"]);
  const res = await post("/api/git/discard", {
    cwd: top,
    paths: [listed[0].path],
    confirm: true,
  });
  expect(res.status).toBe(200);
  expect(await res.json()).toEqual({
    ok: true,
    discarded: { tracked: [], untracked: ["docs"] },
  });
  expect(await kindAt(join(top, "docs"))).toBe("nothing");
  expect(await git(top, "status", "--porcelain")).toBe(" D docs/guide.md\n");
  // Nothing is in the way any more.
  const restored = await post("/api/git/discard", {
    cwd: top,
    paths: ["docs/guide.md"],
    confirm: true,
  });
  expect(restored.status).toBe(200);
  expect(await readFile(join(top, "docs/guide.md"), "utf8")).toBe("committed\n");
});

test("discard restores beside a file whose name differs only in case, where the disk tells them apart", async () => {
  const top = await movedDocsRepo("way-case");
  await writeFile(join(top, "DOCS"), "text of its own\n");
  const res = await post("/api/git/discard", {
    cwd: top,
    paths: ["docs/guide.md"],
    confirm: true,
  });
  expect(res.status).toBe(200);
  expect(await readFile(join(top, "docs/guide.md"), "utf8")).toBe("committed\n");
  expect(await readFile(join(top, "DOCS"), "utf8")).toBe("text of its own\n");
});

test("discard restores beside a link that leads nowhere and differs only in case, where the disk tells them apart", async () => {
  const { symlink } = await import("node:fs/promises");
  const top = await movedDocsRepo("way-case-link");
  await symlink("nowhere", join(top, "DOCS"));
  const res = await post("/api/git/discard", {
    cwd: top,
    paths: ["docs/guide.md"],
    confirm: true,
  });
  expect(res.status).toBe(200);
  expect(await readFile(join(top, "docs/guide.md"), "utf8")).toBe("committed\n");
  expect(await kindAt(join(top, "DOCS"))).toBe("link");
});

test("discard of an untracked link in the place of a tracked folder removes only the link", async () => {
  const { symlink } = await import("node:fs/promises");
  const top = await movedDocsRepo("way-remove-link");
  const target = join(allowedRoot, "way-remove-link-moved");
  await symlink(target, join(top, "docs"));
  await writeFile(join(top, "other.txt"), "changed\n");
  const res = await post("/api/git/discard", {
    cwd: top,
    paths: ["docs", "other.txt"],
    confirm: true,
  });
  expect(res.status).toBe(200);
  expect(((await res.json()) as any).discarded).toEqual({
    tracked: ["other.txt"],
    untracked: ["docs"],
  });
  expect(await kindAt(join(top, "docs"))).toBe("nothing");
  expect(await readFile(join(target, "guide.md"), "utf8")).toBe("committed\n");
  expect(await readFile(join(top, "other.txt"), "utf8")).toBe("committed\n");
});

test("discard of a blocking file together with what it blocks is still refused as a whole", async () => {
  const top = await movedDocsRepo("way-both");
  await writeFile(join(top, "docs"), "text of its own\n");
  await writeFile(join(top, "other.txt"), "changed\n");
  for (const paths of [["docs", "docs/guide.md"], ["."], ["docs", "."]]) {
    const data = await refusedDiscard(top, paths);
    expect({ paths, reason: data.reason, blocking: data.paths }).toEqual({
      paths,
      reason: "path_in_the_way",
      blocking: ["docs"],
    });
    expect(await readFile(join(top, "docs"), "utf8")).toBe("text of its own\n");
    expect(await readFile(join(top, "other.txt"), "utf8")).toBe("changed\n");
  }
});

test("discard of an untracked folder by its path removes the files in it, as before", async () => {
  const { mkdir } = await import("node:fs/promises");
  const top = await patternRepo("way-untracked-folder", ["a.txt"]);
  for (const path of ["fresh", "fresh/"]) {
    await mkdir(join(top, "fresh/deep"), { recursive: true });
    await writeFile(join(top, "fresh/deep/file.txt"), "fresh\n");
    const res = await post("/api/git/discard", { cwd: top, paths: [path], confirm: true });
    expect(res.status).toBe(200);
    expect(((await res.json()) as any).discarded).toEqual({
      tracked: [],
      untracked: ["fresh/"],
    });
    expect(await kindAt(join(top, "fresh"))).toBe("nothing");
  }
});

test("entriesToDiscard leaves out only what lies below an untracked file asked for by itself", async () => {
  const { entriesToDiscard } = await import("./git-discard-check");
  const entries = [
    { rawStatus: " D", path: "docs/guide.md" },
    { rawStatus: " D", path: "docs/deep/a.md" },
    { rawStatus: " M", path: "docs2/b.md" },
    { rawStatus: "??", path: "docs" },
  ];
  const kept = (paths: string[], from = entries) =>
    entriesToDiscard(paths, from).map((entry) => entry.path);
  const all = entries.map((entry) => entry.path);
  expect(kept(["docs", "docs2"])).toEqual(["docs2/b.md", "docs"]);
  // Another path of the request names an entry, or a folder above it.
  expect(kept(["docs", "docs/guide.md", "docs2"])).toEqual(["docs/guide.md", "docs2/b.md", "docs"]);
  expect(kept(["docs", "./docs//deep/", "docs2"])).toEqual(["docs/deep/a.md", "docs2/b.md", "docs"]);
  for (const other of [".", "./", "docs/", "/somewhere/repo/docs", "../repo"]) {
    expect({ other, kept: kept(["docs", other]) }).toEqual({ other, kept: all });
  }
  // A folder is no file, and a tracked entry of the very same path stays.
  const folder = [
    { rawStatus: "D ", path: "fresh" },
    { rawStatus: "??", path: "fresh/" },
  ];
  expect(kept(["fresh"], folder)).toEqual(["fresh", "fresh/"]);
  const same = [
    { rawStatus: "D ", path: "notes.txt" },
    { rawStatus: "??", path: "notes.txt" },
  ];
  expect(kept(["notes.txt"], same)).toEqual(["notes.txt", "notes.txt"]);
});

// A deletion that is staged and a new file at the same path are two rows of
// the panel with one path. git restore knows no such path any more.
test("discard of the untracked row removes the new file at the path of a staged deletion", async () => {
  const top = await patternRepo("staged-deletion", ["notes.txt", "a.txt"]);
  await git(top, "rm", "-q", "notes.txt");
  await writeFile(join(top, "notes.txt"), "new\n");
  const status = await getGit("/api/git/status", { cwd: top });
  const rows = ((await status.json()) as any).files;
  expect(rows.map((f: any) => [f.path, f.status, f.section])).toEqual([
    ["notes.txt", "D", "staged"],
    ["notes.txt", "??", "changes"],
  ]);
  const res = await post("/api/git/discard", {
    cwd: top,
    paths: ["notes.txt"],
    untracked: true,
    confirm: true,
  });
  expect(res.status).toBe(200);
  expect(await res.json()).toEqual({
    ok: true,
    discarded: { tracked: [], untracked: ["notes.txt"] },
  });
  expect(await kindAt(join(top, "notes.txt"))).toBe("nothing");
  // The deletion itself is still staged.
  expect(await git(top, "status", "--porcelain")).toBe("D  notes.txt\n");
});

test("discard is refused at the path of a staged deletion when the request does not say that it means the new file", async () => {
  const { mkdir } = await import("node:fs/promises");
  const top = await patternRepo("staged-deletion-which", ["notes.txt", "place", "a.txt"]);
  await git(top, "rm", "-q", "notes.txt", "place");
  await writeFile(join(top, "notes.txt"), "new\n");
  await mkdir(join(top, "place"));
  await writeFile(join(top, "place/mine.txt"), "mine\n");
  await writeFile(join(top, "a.txt"), "changed\n");
  const file = await refusedDiscard(top, ["a.txt", "notes.txt"]);
  expect({ reason: file.reason, paths: file.paths, message: file.message }).toEqual({
    reason: "staged_deletion",
    paths: ["notes.txt"],
    message:
      'The deletion of "notes.txt" is staged, and something new is at the same path. Nothing was discarded. To delete the new one, use Discard in its row under Untracked. To get the old file back, unstage its deletion first.',
  });
  const folder = await refusedDiscard(top, ["place"]);
  expect({ reason: folder.reason, paths: folder.paths }).toEqual({
    reason: "staged_deletion",
    paths: ["place/"],
  });
  expect(await readFile(join(top, "notes.txt"), "utf8")).toBe("new\n");
  expect(await readFile(join(top, "place/mine.txt"), "utf8")).toBe("mine\n");
  expect(await readFile(join(top, "a.txt"), "utf8")).toBe("changed\n");
});

test("discard of a staged deletion brings the file back", async () => {
  const top = await patternRepo("staged-deletion-back", ["docs/deep/guide.md", "notes.txt", "a.txt"]);
  await git(top, "rm", "-q", "docs/deep/guide.md", "notes.txt");
  await writeFile(join(top, "a.txt"), "changed\n");
  await writeFile(join(top, "fresh.txt"), "fresh\n");
  const one = await post("/api/git/discard", { cwd: top, paths: ["notes.txt"], confirm: true });
  expect({ status: one.status, answer: await one.json() }).toEqual({
    status: 200,
    answer: { ok: true, discarded: { tracked: ["notes.txt"], untracked: [] } },
  });
  expect(await readFile(join(top, "notes.txt"), "utf8")).toBe("committed\n");
  expect(await git(top, "status", "--porcelain")).toBe(
    " M a.txt\nD  docs/deep/guide.md\n?? fresh.txt\n",
  );
  // Together with other paths, also untracked ones.
  const all = await post("/api/git/discard", { cwd: top, paths: ["."], confirm: true });
  expect(all.status).toBe(200);
  expect(await readFile(join(top, "docs/deep/guide.md"), "utf8")).toBe("committed\n");
  expect(await git(top, "status", "--porcelain")).toBe("");
});

test("discard of a staged deletion is refused while the file is still there, also when git ignores it", async () => {
  const top = await patternRepo("staged-deletion-kept", ["local.cfg", "a.txt"]);
  await writeFile(join(top, "local.cfg"), "of its own\n");
  await git(top, "rm", "-q", "--cached", "local.cfg");
  await writeFile(join(top, ".git/info/exclude"), "local.cfg\n");
  const data = await refusedDiscard(top, ["local.cfg"]);
  expect({ reason: data.reason, paths: data.paths, message: data.message }).toEqual({
    reason: "path_in_the_way",
    paths: ["local.cfg"],
    message:
      '"local.cfg" is still there although its deletion is staged, so nothing was discarded: unstage the deletion to have Git track the file again.',
  });
  expect(await readFile(join(top, "local.cfg"), "utf8")).toBe("of its own\n");
  expect(await git(top, "status", "--porcelain")).toBe("D  local.cfg\n");
});

test("discard of a staged deletion is refused when something else is staged in its place", async () => {
  const { mkdir } = await import("node:fs/promises");
  // git would take the other one out of the index to make room, and its text
  // is nowhere else once its file is gone.
  const top = await patternRepo("staged-deletion-replaced", ["docs/guide.md", "place"]);
  await git(top, "rm", "-q", "docs/guide.md", "place");
  await writeFile(join(top, "docs"), "staged one\n");
  await mkdir(join(top, "place"));
  await writeFile(join(top, "place/new.txt"), "staged two\n");
  await git(top, "add", "docs", "place/new.txt");
  await rm(join(top, "docs"));
  await rm(join(top, "place"), { recursive: true });
  for (const [path, other] of [["docs/guide.md", "docs"], ["place", "place/new.txt"]]) {
    const data = await refusedDiscard(top, [path]);
    expect({ reason: data.reason, paths: data.paths, message: data.message }).toEqual({
      reason: "path_in_the_way",
      paths: [other],
      message: `"${other}" is staged in the place of "${path}", so nothing was discarded: commit or unstage "${other}" first.`,
    });
  }
  expect(await git(top, "show", ":docs")).toBe("staged one\n");
  expect(await git(top, "show", ":place/new.txt")).toBe("staged two\n");
});

test("discard of a staged deletion whose file cannot be written back says that the deletion is no longer staged", async () => {
  if (process.getuid?.() === 0) return; // root may write everywhere
  const { chmod } = await import("node:fs/promises");
  const top = await patternRepo("staged-deletion-shut", ["docs/guide.md", "docs/other.md"]);
  await git(top, "rm", "-q", "docs/guide.md");
  await chmod(join(top, "docs"), 0o500);
  try {
    const res = await post("/api/git/discard", { cwd: top, paths: ["docs/guide.md"], confirm: true });
    const data = (await res.json()) as any;
    expect({ status: res.status, error: data.error }).toEqual({ status: 400, error: "Git restore failed" });
    expect(data.message).toStartWith(
      "The deletion is no longer staged, and some of the changed files may already have been restored: ",
    );
  } finally {
    await chmod(join(top, "docs"), 0o700);
  }
  expect(await git(top, "status", "--porcelain")).toBe(" D docs/guide.md\n");
});

test("discard of an untracked folder named as a folder removes it beside the staged deletion of a file of that name", async () => {
  const { mkdir } = await import("node:fs/promises");
  const top = await patternRepo("staged-deletion-folder", ["place", "a.txt"]);
  await git(top, "rm", "-q", "place");
  await mkdir(join(top, "place"));
  await writeFile(join(top, "place/mine.txt"), "mine\n");
  await writeFile(join(top, "a.txt"), "changed\n");
  // The slash fits the folder only, so there is no question which one is meant.
  const res = await post("/api/git/discard", { cwd: top, paths: ["place/"], confirm: true });
  expect(res.status).toBe(200);
  expect(await res.json()).toEqual({
    ok: true,
    discarded: { tracked: [], untracked: ["place/"] },
  });
  expect(await kindAt(join(top, "place"))).toBe("nothing");
  expect(await git(top, "status", "--porcelain")).toBe(" M a.txt\nD  place\n");
});

test("a discard that names untracked files only leaves the changes of tracked files alone", async () => {
  const top = await patternRepo("untracked-only", ["a.txt"]);
  await writeFile(join(top, "a.txt"), "changed\n");
  await writeFile(join(top, "fresh.txt"), "fresh\n");
  const res = await post("/api/git/discard", {
    cwd: top,
    paths: ["a.txt", "fresh.txt"],
    untracked: true,
    confirm: true,
  });
  expect(res.status).toBe(200);
  expect(((await res.json()) as any).discarded).toEqual({
    tracked: [],
    untracked: ["fresh.txt"],
  });
  expect(await readFile(join(top, "a.txt"), "utf8")).toBe("changed\n");
  expect(await kindAt(join(top, "fresh.txt"))).toBe("nothing");
});

// The rule itself, through the direct executor and through the one of per-user
// isolation. The latter's requests are answered here by the real file helper,
// run as the test's own account in place of the root helper.
async function discardChecks() {
  const { checkDiscard } = await import("./git-discard-check");
  const { getFsExecutor } = await import("./services/fs-executor");
  const helper = join(import.meta.dir, "..", "scripts", "broker", "deckterm-fs-helper");
  const ops: string[] = [];
  const brokerExecFn = (async (opts: { stdin: string }) => {
    ops.push(JSON.parse(opts.stdin).op);
    const proc = Bun.spawn(["python3", helper], {
      stdin: Buffer.from(opts.stdin),
      stdout: "pipe",
      stderr: "pipe",
    });
    const [stdout, stderr, code] = await Promise.all([
      new Response(proc.stdout).text(),
      new Response(proc.stderr).text(),
      proc.exited,
    ]);
    return { stdout, stderr, code };
  }) as unknown as typeof import("./services/broker-client").brokerExec;
  const executors = [
    getFsExecutor({ kind: "legacy" }),
    getFsExecutor(
      { kind: "brokered", uid: 1, gid: 1, osUsername: "ada" },
      { brokerExecFn },
    ),
  ];
  return { checkDiscard, executors, ops };
}

test("checkDiscard looks once at each untracked path, however many deletions are staged", async () => {
  const { checkDiscard } = await import("./git-discard-check");
  const many = Array.from({ length: 20_000 }, (_, i) => i);
  const nothing = async () => {
    throw new Error("no look at the disk is needed");
  };
  const fx = { list: nothing, statPath: nothing, identity: nothing };
  const from = performance.now();
  const refusal = await checkDiscard(fx, "/granted", "repo", {
    tracked: [...many.map((i) => `old/${i}.txt`), "new/deep", "new/1"].map((path) => ({
      rawStatus: "D ",
      path,
    })),
    untracked: [...many.map((i) => `new/${i}.txt`), "new/deep/er/one.txt"],
  });
  const took = performance.now() - from;
  expect(refusal).toMatchObject({ reason: "staged_deletion", paths: ["new/deep/"] });
  // Some milliseconds; a comparison of each with each takes seconds.
  expect(took).toBeLessThan(2_000);
});

test("checkDiscard finds what is in the way, the same with and without per-user isolation", async () => {
  const { mkdir, symlink } = await import("node:fs/promises");
  const { checkDiscard, executors, ops } = await discardChecks();
  const top = join(allowedRoot, "way-rule");
  await mkdir(join(top, "real/below"), { recursive: true });
  await mkdir(join(top, "real/empty"));
  await writeFile(join(top, "real/file"), "x");
  await writeFile(join(top, "real/below/x"), "x");
  await symlink("real", join(top, "link"));
  const cases: Array<[rawStatus: string, path: string, blocking: string[]]> = [
    // A folder part that is a file or a link, at any depth.
    [" D", "real/file/a", ["real/file"]],
    [" D", "real/file/a/b", ["real/file"]],
    [" D", "link/below/a", ["link"]],
    ["AD", "link/a", ["link"]],
    // Missing folder parts, or a free place in a real folder.
    [" D", "gone/a/b", []],
    [" D", "real/a", []],
    [" M", "real/file", []],
    // A folder at the path itself: only in the place of a file.
    [" D", "real/below", ["real/below/"]],
    ["MD", "real/below", ["real/below/"]],
    [" T", "real/below", ["real/below/"]],
    [" D", "real/empty", []],
    // A link at the path itself is the change being discarded.
    [" T", "link", []],
    // A staged deletion is brought back only to a free place.
    ["D ", "real/a", []],
    ["D ", "real/empty", []],
    ["D ", "real/file", ["real/file"]],
    ["D ", "link", ["link"]],
    ["D ", "real/below", ["real/below/"]],
    ["D ", "real/file/a", ["real/file"]],
    // Nothing git would write back: gone from the index, or unmerged.
    ["DU", "real/file/a", []],
    ["UD", "real/file/a", []],
    ["DD", "real/file/a", []],
    ["AA", "real/file/a", []],
  ];
  for (const fx of executors) {
    for (const [rawStatus, path, blocking] of cases) {
      const refusal = await checkDiscard(fx, allowedRoot, "way-rule", {
        tracked: [{ rawStatus, path }],
      });
      expect({
        brokered: fx.brokered,
        rawStatus,
        path,
        blocking: refusal?.paths ?? [],
      }).toEqual({ brokered: fx.brokered, rawStatus, path, blocking });
      expect(refusal?.reason).toBe(blocking.length ? "path_in_the_way" : undefined);
    }
    // Two files below one blocking file name it once.
    const twice = await checkDiscard(fx, allowedRoot, "way-rule", {
      tracked: ["real/file/a", "real/file/b"].map((path) => ({ rawStatus: " D", path })),
    });
    expect(twice?.paths).toEqual(["real/file"]);
  }
  expect(new Set(ops)).toEqual(new Set(["list"]));
});

// A volume made up for the tests: a folder is an object, anything else is the
// word for its kind. With `tellsApart` false it finds a name under another
// case or another Unicode form of its letters too, as some disks do. It counts
// what it is asked.
type FakeFolder = { [name: string]: FakeFolder | "file" | "symlink" };

async function fakeVolume(tree: FakeFolder, tellsApart: boolean) {
  const { checkDiscard } = await import("./git-discard-check");
  const { FsExecError } = await import("./services/fs-executor");
  const listed: string[] = [];
  const asked: string[] = [];
  const same = (a: string, b: string) => {
    const form = (name: string) => name.normalize("NFC").toUpperCase();
    return a === b || (!tellsApart && form(a) === form(b));
  };
  const find = (path: string): FakeFolder[string] => {
    let at: FakeFolder[string] = { repo: tree };
    for (const part of path.split("/")) {
      const name: string | undefined =
        typeof at === "object" ? Object.keys(at).find((n) => same(n, part)) : undefined;
      if (name === undefined) throw new FsExecError("not_found", "no such entry");
      at = (at as FakeFolder)[name];
    }
    return at;
  };
  const about = (entry: FakeFolder[string]) => ({
    kind: typeof entry === "object" ? ("dir" as const) : entry,
    size: 0,
    mtimeMs: 0,
    mode: 0o644,
  });
  const fx = {
    list: async (_root: string, path: string) => {
      listed.push(path);
      return Object.entries(find(path) as FakeFolder).map(([name, entry]) => ({
        name,
        ...about(entry),
      }));
    },
    // Follows a link, and the made-up links lead nowhere.
    statPath: async (_root: string, path: string) => {
      asked.push(path);
      const entry = find(path);
      if (entry === "symlink") throw new FsExecError("not_found", "no such entry");
      return about(entry);
    },
    // Looks at the entry itself and refuses to describe a link.
    identity: async (_root: string, path: string) => {
      asked.push(path);
      const entry = find(path);
      if (entry === "symlink") {
        throw new FsExecError("escape_denied", "final component is a symlink");
      }
      return { ...about(entry), dev: "1", ino: "1", uid: 1, gid: 1, size: "0", mtimeNs: "0" };
    },
  };
  const check = (...tracked: Array<[rawStatus: string, path: string]>) =>
    checkDiscard(fx, "/granted", "repo", {
      tracked: tracked.map(([rawStatus, path]) => ({ rawStatus, path })),
    });
  return { check, fx, listed, asked };
}

const OTHER_SPELLINGS: FakeFolder = {
  DOCS: "file",
  "NOTES.TXT": { "mine.txt": "file" },
  Links: "symlink",
  // The same letters in their other Unicode form, and two letters that are
  // the capital of one.
  ["p\u0159\u00edloha".normalize("NFD")]: "file",
  "STRASSE": "file",
};

test("checkDiscard finds what is in the way under another spelling, where the disk takes both for one name", async () => {
  const { check } = await fakeVolume(OTHER_SPELLINGS, false);
  const file = await check([" D", "docs/guide.md"]);
  expect(file).toEqual({
    reason: "path_in_the_way",
    paths: ["DOCS"],
    message:
      '"DOCS" is a file now, where the folder of "docs/guide.md" has to be: this disk takes "DOCS" and "docs" for the same name. Move or delete it, then discard again.',
  });
  const folder = await check([" D", "notes.txt"]);
  expect(folder).toEqual({
    reason: "path_in_the_way",
    paths: ["NOTES.TXT/"],
    message:
      '"NOTES.TXT" is a folder with something in it now, where a file has to be: this disk takes "NOTES.TXT" and "notes.txt" for the same name. Move or delete it, then discard again.',
  });
  expect((await check([" D", "links/a"]))?.paths).toEqual(["Links"]);
  // A link at the very path is the change being discarded, as before.
  expect(await check([" T", "links"])).toBeNull();
  expect((await check([" D", "p\u0159\u00edloha/a"]))?.paths).toEqual([
    "p\u0159\u00edloha".normalize("NFD"),
  ]);
});

test("checkDiscard sees that a link to nowhere under another spelling is not the tracked name, the same with and without per-user isolation", async () => {
  const { mkdir, symlink } = await import("node:fs/promises");
  const { checkDiscard, executors } = await discardChecks();
  await mkdir(join(allowedRoot, "way-dead-link"));
  await symlink("nowhere", join(allowedRoot, "way-dead-link/DOCS"));
  for (const fx of executors) {
    expect(
      await checkDiscard(fx, allowedRoot, "way-dead-link", {
        tracked: [{ rawStatus: " D", path: "docs/guide.md" }],
      }),
    ).toBeNull();
  }
});

test("checkDiscard walks on into a real folder under another spelling", async () => {
  const { check, listed } = await fakeVolume(
    { DOCS: { "own.txt": "file", DEEP: "file", Empty: {} } },
    false,
  );
  expect(await check([" D", "docs/guide.md"])).toBeNull();
  expect(listed).toEqual(["repo", "repo/docs"]);
  expect(await check([" D", "docs/empty"])).toBeNull();
  // Named as it is spelled on the disk, all the way down.
  expect((await check([" D", "docs/deep/a.md"]))?.paths).toEqual(["DOCS/DEEP"]);
});

test("checkDiscard refuses nothing for another spelling where the disk tells them apart, and asks once per name", async () => {
  const { check, asked } = await fakeVolume(OTHER_SPELLINGS, true);
  expect(
    await check(
      [" D", "docs/guide.md"],
      [" D", "docs/deep/a.md"],
      [" D", "notes.txt"],
      [" D", "links/a"],
      [" D", "p\u0159\u00edloha/a"],
      [" D", "stra\u00dfe/a"],
    ),
  ).toBeNull();
  expect(asked).toEqual([
    "repo/docs",
    "repo/notes.txt",
    "repo/links",
    "repo/p\u0159\u00edloha",
    "repo/stra\u00dfe",
  ]);
});

test("checkDiscard asks nothing more when no other spelling is listed", async () => {
  for (const tellsApart of [true, false]) {
    const { check, asked } = await fakeVolume(
      { docs: { "a.md": "file" }, "notes.txt": "file", blocked: "file" },
      tellsApart,
    );
    expect(
      await check([" D", "docs/guide.md"], [" M", "notes.txt"], [" D", "gone/a/b"]),
    ).toBeNull();
    expect((await check([" D", "blocked/a"]))?.paths).toEqual(["blocked"]);
    expect(asked).toEqual([]);
  }
});

test("checkDiscard refuses when it cannot tell which of several spellings the disk means", async () => {
  const { check } = await fakeVolume({ DOCS: { "a.md": "file" }, Docs: "file" }, false);
  expect(await check([" D", "docs/guide.md"])).toEqual({
    reason: "path_in_the_way",
    paths: ["DOCS/", "Docs"],
    message:
      'This disk takes one of "DOCS" and "Docs" for "docs", and DeckTerm cannot tell which. Move or delete them, then discard again.',
  });
});

test("checkDiscard does not go on when the question about another spelling fails", async () => {
  const { checkDiscard } = await import("./git-discard-check");
  const { FsExecError } = await import("./services/fs-executor");
  const { fx } = await fakeVolume({ DOCS: "file" }, true);
  const tracked = [{ rawStatus: " D", path: "docs/guide.md" }];
  for (const [thrown, code] of [
    [new FsExecError("isolation_busy", "busy"), "isolation_busy"],
    [Object.assign(new Error("denied"), { code: "EACCES" }), "permission"],
  ] as const) {
    const failing = { ...fx, statPath: () => Promise.reject(thrown) };
    await expect(
      checkDiscard(failing, "/granted", "repo", { tracked }),
    ).rejects.toMatchObject({ code });
  }
});

test("discard is refused for an untracked folder that is a repository of its own", async () => {
  // `git clean -f` leaves such a folder where it is and exits 0.
  const top = await patternRepo("nested-discard", ["a.txt"]);
  await changeFiles(top, ["a.txt"]);
  await git(top, "init", "-b", "main", "nested");
  await writeFile(join(top, "nested/mine.txt"), "mine\n");
  // A second work tree has a .git file in place of the .git folder.
  await git(top, "worktree", "add", "-b", "second", "tree");
  const status = await getGit("/api/git/status", { cwd: top });
  const listed = ((await status.json()) as any).files.map((f: any) => f.path);
  expect(listed.sort()).toEqual(["a.txt", "nested/", "tree/"]);
  const data = await refusedDiscard(top, ["a.txt", "nested/", "tree/"]);
  expect(data.reason).toBe("nested_repository");
  expect(data.paths).toEqual(["nested/", "tree/"]);
  expect(data.message).toBe(
    '"nested" is a Git repository of its own, so Discard does not remove it. Delete it in Files if you no longer need it.',
  );
  expect(await readFile(join(top, "nested/mine.txt"), "utf8")).toBe("mine\n");
  expect(await readFile(join(top, "a.txt"), "utf8")).toBe("changed\n");
});

test("discard is refused for an untracked folder whose .git folder shares another one's objects", async () => {
  // As in a second work tree: HEAD here, the rest where commondir points.
  const { mkdir } = await import("node:fs/promises");
  const top = await patternRepo("nested-shared", ["a.txt"]);
  await mkdir(join(top, "shared/.git"), { recursive: true });
  await writeFile(join(top, "shared/.git/HEAD"), "ref: refs/heads/main\n");
  await writeFile(join(top, "shared/.git/commondir"), "../../.git\n");
  await writeFile(join(top, "shared/mine.txt"), "mine\n");
  const data = await refusedDiscard(top, ["shared/"]);
  expect({ reason: data.reason, paths: data.paths }).toEqual({
    reason: "nested_repository",
    paths: ["shared/"],
  });
  expect(await readFile(join(top, "shared/mine.txt"), "utf8")).toBe("mine\n");
});

test("discard still removes an untracked folder whose .git is a pipe", async () => {
  const { mkdir } = await import("node:fs/promises");
  const top = await patternRepo("nested-pipe", ["a.txt"]);
  await mkdir(join(top, "piped"));
  await writeFile(join(top, "piped/file.txt"), "fresh\n");
  expect(await Bun.spawn(["mkfifo", join(top, "piped/.git")]).exited).toBe(0);
  const res = await post("/api/git/discard", { cwd: top, paths: ["piped/"], confirm: true });
  expect(res.status).toBe(200);
  expect(await kindAt(join(top, "piped"))).toBe("nothing");
});

test("discard still removes an untracked folder whose .git folder is no repository", async () => {
  const { mkdir } = await import("node:fs/promises");
  const top = await patternRepo("nested-none", ["a.txt"]);
  await mkdir(join(top, "plain/.git"), { recursive: true });
  await writeFile(join(top, "plain/file.txt"), "fresh\n");
  const res = await post("/api/git/discard", { cwd: top, paths: ["plain/"], confirm: true });
  expect(res.status).toBe(200);
  expect(await kindAt(join(top, "plain"))).toBe("nothing");
});

test("checkDiscard finds a repository among the untracked folders, the same with and without per-user isolation", async () => {
  const { mkdir } = await import("node:fs/promises");
  const { checkDiscard, executors } = await discardChecks();
  const top = join(allowedRoot, "nested-rule");
  await mkdir(join(top, "plain/.git"), { recursive: true });
  await git(top, "init", "repo");
  await mkdir(join(top, "tree"));
  await writeFile(join(top, "tree/.git"), "gitdir: ../repo/.git\n");
  // A .git folder counts as soon as it holds HEAD, a pipe never does.
  await mkdir(join(top, "head/.git"), { recursive: true });
  await writeFile(join(top, "head/.git/HEAD"), "x");
  await mkdir(join(top, "piped"));
  expect(await Bun.spawn(["mkfifo", join(top, "piped/.git")]).exited).toBe(0);
  await writeFile(join(top, "file"), "x");
  for (const fx of executors) {
    const refusal = await checkDiscard(fx, allowedRoot, "nested-rule", {
      tracked: [],
      untracked: ["file", "gone/", "head/", "piped/", "plain/", "repo/", "tree/"],
    });
    expect({ brokered: fx.brokered, reason: refusal?.reason, paths: refusal?.paths }).toEqual({
      brokered: fx.brokered,
      reason: "nested_repository",
      paths: ["head/", "repo/", "tree/"],
    });
  }
});

test("discard of an untracked folder is refused when a repository lies deeper in it", async () => {
  // git clean would keep the repository, remove what is around it and exit 0.
  const { mkdir } = await import("node:fs/promises");
  const top = await patternRepo("nested-deeper", ["a.txt"]);
  await mkdir(join(top, "fresh/deep"), { recursive: true });
  await writeFile(join(top, "fresh/mine.txt"), "mine\n");
  await git(top, "init", "-q", "-b", "main", "fresh/deep/inner");
  await writeFile(join(top, "fresh/deep/inner/work.txt"), "work\n");
  await writeFile(join(top, "a.txt"), "changed\n");
  // A second work tree: its .git is a file.
  await git(top, "worktree", "add", "-q", "--detach", "fresh/tree");
  for (const paths of [["fresh"], ["a.txt", "fresh/"], ["."]]) {
    const data = await refusedDiscard(top, paths);
    expect({ reason: data.reason, paths: data.paths, message: data.message }).toEqual({
      reason: "nested_repository",
      paths: ["fresh/deep/inner/", "fresh/tree/"],
      message:
        '"fresh/deep/inner" is a Git repository of its own inside the untracked folder "fresh", so nothing was discarded. Move it elsewhere or delete it in Files, then discard again.',
    });
  }
  expect(await readFile(join(top, "fresh/mine.txt"), "utf8")).toBe("mine\n");
  expect(await readFile(join(top, "fresh/deep/inner/work.txt"), "utf8")).toBe("work\n");
  expect(await readFile(join(top, "a.txt"), "utf8")).toBe("changed\n");
});

// A bare repository has no .git: HEAD, objects and refs lie at its top, and git
// takes it for an ordinary folder.
test("discard is refused for a bare repository, for what lies in it and for a folder around it", async () => {
  const { mkdir } = await import("node:fs/promises");
  const top = await patternRepo("nested-bare", ["a.txt"]);
  await changeFiles(top, ["a.txt"]);
  await git(top, "init", "-q", "--bare", "bare.git");
  await mkdir(join(top, "bare.git/hooks"), { recursive: true });
  await writeFile(join(top, "bare.git/hooks/mine"), "mine\n");
  await mkdir(join(top, "fresh"));
  await writeFile(join(top, "fresh/mine.txt"), "mine\n");
  await git(top, "init", "-q", "--bare", "fresh/deep.git");
  expect(await git(top, "status", "--porcelain")).toBe(" M a.txt\n?? bare.git/\n?? fresh/\n");
  for (const [paths, named, message] of [
    [["a.txt", "bare.git/"], "bare.git/", '"bare.git" is a Git repository of its own, so Discard does not remove it.'],
    [["bare.git"], "bare.git/", '"bare.git" is a Git repository of its own, so Discard does not remove it.'],
    [
      ["bare.git/hooks/mine"],
      "bare.git/hooks/mine",
      '"bare.git/hooks/mine" lies in "bare.git", which is a Git repository of its own, so Discard does not remove it.',
    ],
    [["a.txt", "fresh"], "fresh/deep.git/", '"fresh/deep.git" is a Git repository of its own inside the untracked folder "fresh", so nothing was discarded.'],
  ] as const) {
    const data = await refusedDiscard(top, [...paths]);
    expect({ paths, reason: data.reason, named: data.paths }).toEqual({
      paths,
      reason: "nested_repository",
      named: [named],
    });
    expect(data.message).toStartWith(message);
  }
  expect(await git(join(top, "bare.git"), "rev-parse", "--is-bare-repository")).toBe("true\n");
  expect(await git(join(top, "fresh/deep.git"), "rev-parse", "--is-bare-repository")).toBe("true\n");
  expect(await readFile(join(top, "bare.git/hooks/mine"), "utf8")).toBe("mine\n");
  expect(await readFile(join(top, "fresh/mine.txt"), "utf8")).toBe("mine\n");
  expect(await readFile(join(top, "a.txt"), "utf8")).toBe("changed\n");
});

test("discard is refused for untracked files in a repository made inside a tracked folder", async () => {
  // The outer repository lists them as its own untracked files, and git clean
  // removes them there, committed in the inner one or not.
  const { mkdir } = await import("node:fs/promises");
  const top = await patternRepo("nested-around", ["a.txt", "lib/anchor"]);
  const lib = join(top, "lib");
  await git(lib, "init", "-q", "-b", "main");
  await writeFile(join(lib, "private"), "mine\n");
  await mkdir(join(lib, "deep"));
  await writeFile(join(lib, "deep/file"), "mine\n");
  await changeFiles(top, ["a.txt", "lib/anchor"]);
  expect(await git(top, "status", "--porcelain")).toBe(
    " M a.txt\n M lib/anchor\n?? lib/deep/\n?? lib/private\n",
  );
  for (const [paths, named] of [
    [["lib/private"], ["lib/private"]],
    [["a.txt", "lib/deep/"], ["lib/deep/"]],
    [["lib/deep/file"], ["lib/deep/file"]],
    [["lib"], ["lib/deep/", "lib/private"]],
  ]) {
    const data = await refusedDiscard(top, paths);
    expect({ paths, reason: data.reason, named: data.paths }).toEqual({
      paths,
      reason: "nested_repository",
      named,
    });
  }
  expect((await refusedDiscard(top, ["lib/private"])).message).toBe(
    '"lib/private" lies in "lib", which is a Git repository of its own, so Discard does not remove it. Delete it in Files if you no longer need it.',
  );
  expect(await readFile(join(lib, "private"), "utf8")).toBe("mine\n");
  expect(await readFile(join(lib, "deep/file"), "utf8")).toBe("mine\n");
  // The outer repository tracks this one, so its change is discarded as before.
  expect(await discardOf(top, ["lib/anchor"])).toEqual({
    status: 200,
    answer: { ok: true, discarded: { tracked: ["lib/anchor"], untracked: [] } },
  });
  expect(await readFile(join(lib, "anchor"), "utf8")).toBe("committed\n");
});

test("a repository without .git and one around an untracked path are found the same with and without per-user isolation", async () => {
  const { mkdir } = await import("node:fs/promises");
  const { checkDiscard, executors } = await discardChecks();
  const { bareRepositories } = await import("./git-discard-check");
  const top = join(allowedRoot, "bare-rule");
  const make = async (folder: string, parts: string[]) => {
    await mkdir(join(top, folder), { recursive: true });
    for (const part of parts) {
      if (part === "HEAD") await writeFile(join(top, folder, part), "ref: refs/heads/main\n");
      else await mkdir(join(top, folder, part));
    }
  };
  await make("bare", ["HEAD", "objects", "refs"]);
  await make("no-refs", ["HEAD", "objects"]);
  await make("no-objects", ["HEAD", "refs"]);
  await make("no-head", ["objects", "refs"]);
  await make("in/bare", ["HEAD", "objects", "refs"]);
  await git(top, "init", "-q", "around");
  for (const fx of executors) {
    const refusal = await checkDiscard(fx, allowedRoot, "bare-rule", {
      tracked: [],
      untracked: ["bare/", "no-refs/", "no-objects/", "no-head/", "in/bare/x", "around/deep/x", "file"],
    });
    expect({ brokered: fx.brokered, reason: refusal?.reason, paths: refusal?.paths }).toEqual({
      brokered: fx.brokered,
      reason: "nested_repository",
      paths: ["bare/", "in/bare/x", "around/deep/x"],
    });
    expect(
      await bareRepositories(fx, allowedRoot, "bare-rule", ["bare/HEAD", "bare/config", "no-refs/HEAD", "HEAD"]),
    ).toEqual(["bare/"]);
  }
});

test("discard says when a part of an untracked folder stayed", async () => {
  const { mkdir } = await import("node:fs/promises");
  const top = await patternRepo("untracked-kept", ["a.txt"]);
  await writeFile(join(top, ".git/info/exclude"), "*.log\nskipped/\n");
  for (const folder of ["fresh", "gone"]) await mkdir(join(top, folder));
  await writeFile(join(top, "fresh/file.txt"), "fresh\n");
  await writeFile(join(top, "fresh/keep.log"), "ignored\n");
  // A repository in an ignored folder is kept as an ignored file is.
  await git(top, "init", "-q", "-b", "main", "fresh/skipped/inner");
  await writeFile(join(top, "gone/file.txt"), "fresh\n");
  const res = await post("/api/git/discard", {
    cwd: top,
    paths: ["fresh/", "gone/"],
    confirm: true,
  });
  expect(res.status).toBe(200);
  expect(await res.json()).toEqual({
    ok: true,
    discarded: { tracked: [], untracked: ["gone/"] },
    kept: ["fresh/"],
  });
  expect(await kindAt(join(top, "gone"))).toBe("nothing");
  expect(await kindAt(join(top, "fresh/file.txt"))).toBe("nothing");
  expect(await readFile(join(top, "fresh/keep.log"), "utf8")).toBe("ignored\n");
  expect(await kindAt(join(top, "fresh/skipped/inner/.git"))).toBe("folder");
});

test("untrackedMode gives the root helper no argument it refuses", async () => {
  const { untrackedMode } = await import("./git-discard-check");
  expect(untrackedMode("legacy")).toEqual(["-unormal"]);
  expect(untrackedMode("brokered")).toEqual(["-uall"]);
});

test("discard looks into untracked folders whatever the repository's own status.showUntrackedFiles says", async () => {
  const { mkdir } = await import("node:fs/promises");
  for (const mode of ["no", "all", "normal"]) {
    const top = await patternRepo(`show-untracked-${mode}`, ["a.txt"]);
    await git(top, "config", "status.showUntrackedFiles", mode);
    await writeFile(join(top, ".git/info/exclude"), "*.log\n");
    await writeFile(join(top, "a.txt"), "changed\n");
    await mkdir(join(top, "out"));
    await writeFile(join(top, "out/mine.txt"), "mine\n");
    await git(top, "init", "-q", "-b", "main", "out/repo");
    const data = await refusedDiscard(top, ["a.txt", "out"]);
    expect({ mode, reason: data.reason, paths: data.paths }).toEqual({
      mode,
      reason: "nested_repository",
      paths: ["out/repo/"],
    });
    expect(await readFile(join(top, "a.txt"), "utf8")).toBe("changed\n");
    expect(await readFile(join(top, "out/mine.txt"), "utf8")).toBe("mine\n");

    await mkdir(join(top, "fresh"));
    await writeFile(join(top, "fresh/file.txt"), "fresh\n");
    await writeFile(join(top, "fresh/keep.log"), "ignored\n");
    const res = await post("/api/git/discard", { cwd: top, paths: ["fresh"], confirm: true });
    expect({ mode, status: res.status, answer: await res.json() }).toEqual({
      mode,
      status: 200,
      answer: { ok: true, discarded: { tracked: [], untracked: [] }, kept: ["fresh/"] },
    });
    expect(await readFile(join(top, "fresh/keep.log"), "utf8")).toBe("ignored\n");
  }
});

// git clean runs before git restore, so the ignore rules on the disk, which the
// panel's list was made with, decide what is removed.
async function discardOf(top: string, paths: string[]): Promise<{ status: number; answer: any }> {
  const res = await post("/api/git/discard", { cwd: top, paths, confirm: true });
  return { status: res.status, answer: await res.json() };
}

test("discard of a changed ignore file and an untracked path removes by the rules that were shown", async () => {
  const { mkdir } = await import("node:fs/promises");
  // The change ignores keep.log, which the restored file does not.
  const more = await patternRepo("ignore-more", ["a.txt", "sub/.gitignore"]);
  await writeFile(join(more, "sub/.gitignore"), "*.log\n");
  await mkdir(join(more, "sub/fresh"));
  await writeFile(join(more, "sub/fresh/file.txt"), "fresh\n");
  await writeFile(join(more, "sub/fresh/keep.log"), "ignored\n");
  expect(await discardOf(more, ["sub/.gitignore", "sub/fresh/"])).toEqual({
    status: 200,
    answer: {
      ok: true,
      discarded: { tracked: ["sub/.gitignore"], untracked: [] },
      kept: ["sub/fresh/"],
    },
  });
  expect(await readFile(join(more, "sub/.gitignore"), "utf8")).toBe("committed\n");
  expect(await kindAt(join(more, "sub/fresh/file.txt"))).toBe("nothing");
  expect(await readFile(join(more, "sub/fresh/keep.log"), "utf8")).toBe("ignored\n");

  // The change no longer ignores x.log, which the restored file does.
  const less = await patternRepo("ignore-less", ["a.txt"]);
  await writeFile(join(less, ".gitignore"), "*.log\n");
  await git(less, "add", ".gitignore");
  await git(less, "commit", "-q", "-m", "ignore");
  await rm(join(less, ".gitignore"));
  await writeFile(join(less, "x.log"), "listed\n");
  expect(await discardOf(less, [".gitignore", "x.log"])).toEqual({
    status: 200,
    answer: { ok: true, discarded: { tracked: [".gitignore"], untracked: ["x.log"] } },
  });
  expect(await readFile(join(less, ".gitignore"), "utf8")).toBe("*.log\n");
  expect(await kindAt(join(less, "x.log"))).toBe("nothing");
});

test("discard of a changed tracked file that core.excludesFile names keeps what was ignored when the list was made", async () => {
  const { mkdir } = await import("node:fs/promises");
  const top = await patternRepo("ignore-excludes-file", ["my-rules"]);
  await git(top, "config", "core.excludesFile", join(top, "my-rules"));
  await writeFile(join(top, "my-rules"), "*.log\n");
  await mkdir(join(top, "fresh"));
  await writeFile(join(top, "fresh/file.txt"), "fresh\n");
  await writeFile(join(top, "fresh/keep.log"), "ignored\n");
  expect(await discardOf(top, ["my-rules", "fresh/"])).toEqual({
    status: 200,
    answer: {
      ok: true,
      discarded: { tracked: ["my-rules"], untracked: [] },
      kept: ["fresh/"],
    },
  });
  expect(await readFile(join(top, "my-rules"), "utf8")).toBe("committed\n");
  expect(await kindAt(join(top, "fresh/file.txt"))).toBe("nothing");
  expect(await readFile(join(top, "fresh/keep.log"), "utf8")).toBe("ignored\n");
});

test("discard whose restore fails after the clean says what was removed", async () => {
  const top = await patternRepo("half-restore", ["a.txt"]);
  await writeFile(join(top, "a.txt"), "changed\n");
  await writeFile(join(top, "fresh.txt"), "fresh\n");
  // git clean needs no lock of the index, git restore does.
  await writeFile(join(top, ".git/index.lock"), "");
  const { status, answer } = await discardOf(top, ["a.txt", "fresh.txt"]);
  expect({ status, error: answer.error, discarded: answer.discarded }).toEqual({
    status: 400,
    error: "Git restore failed",
    discarded: { untracked: ["fresh.txt"] },
  });
  expect(answer.message).toStartWith(
    "The untracked files were removed, and some of the changed files may already have been restored: ",
  );
  expect(answer.message).toContain("index.lock");
  expect(await kindAt(join(top, "fresh.txt"))).toBe("nothing");
  expect(await readFile(join(top, "a.txt"), "utf8")).toBe("changed\n");
});

test("discard whose restore fails on one of two files does not say that nothing was restored", async () => {
  if (process.getuid?.() === 0) return; // root may write everywhere
  const { chmod, mkdir } = await import("node:fs/promises");
  const top = await patternRepo("half-restore-one", ["a.txt", "shut/b.txt"]);
  await changeFiles(top, ["a.txt", "shut/b.txt"]);
  await writeFile(join(top, "staged.txt"), "staged\n");
  await git(top, "add", "staged.txt");
  await writeFile(join(top, ".git/info/exclude"), "*.log\n");
  await mkdir(join(top, "fresh"));
  await writeFile(join(top, "fresh/file.txt"), "fresh\n");
  await writeFile(join(top, "fresh/keep.log"), "ignored\n");
  await chmod(join(top, "shut"), 0o500);
  try {
    const paths = ["a.txt", "shut/b.txt", "staged.txt"];
    const { status, answer } = await discardOf(top, paths);
    expect(answer.message).toStartWith("Some of the changed files may already have been restored: ");
    expect(answer.message).toContain("shut/b.txt");
    expect({ status, ...answer, message: "" }).toEqual({
      status: 400,
      error: "Git restore failed",
      message: "",
      staged: ["staged.txt"],
    });
    // git went on with the other file.
    expect(await readFile(join(top, "a.txt"), "utf8")).toBe("committed\n");
    expect(await readFile(join(top, "shut/b.txt"), "utf8")).toBe("changed\n");

    // After a clean that kept an ignored file.
    const both = await discardOf(top, ["shut/b.txt", "fresh/", "staged.txt"]);
    expect(both.answer.message).toStartWith(
      "The untracked files that Git does not ignore were removed, and some of the changed files may already have been restored: ",
    );
    expect({ status: both.status, ...both.answer, message: "" }).toEqual({
      status: 400,
      error: "Git restore failed",
      message: "",
      discarded: { untracked: [] },
      kept: ["fresh/"],
      staged: ["staged.txt"],
    });
  } finally {
    await chmod(join(top, "shut"), 0o700);
  }
});

test("discard whose post-checkout hook fails says that files may have been restored", async () => {
  const top = await patternRepo("half-restore-hook", ["a.txt"]);
  await writeFile(join(top, "a.txt"), "changed\n");
  await writeFile(join(top, ".git/hooks/post-checkout"), "#!/bin/sh\nexit 1\n", { mode: 0o755 });
  const { status, answer } = await discardOf(top, ["a.txt"]);
  expect({ status, error: answer.error, discarded: answer.discarded }).toEqual({
    status: 400,
    error: "Git restore failed",
    discarded: undefined,
  });
  // Git and this hook give no reason of their own.
  expect(answer.message).toBe("Some of the changed files may already have been restored");
  expect(await readFile(join(top, "a.txt"), "utf8")).toBe("committed\n");
});

test("discard whose clean fails restores nothing and says so", async () => {
  if (process.getuid?.() === 0) return; // root may remove everywhere
  const { chmod, mkdir } = await import("node:fs/promises");
  const top = await patternRepo("half-clean", ["a.txt", "shut/b.txt"]);
  await writeFile(join(top, "a.txt"), "changed\n");
  await mkdir(join(top, "shut"), { recursive: true });
  await writeFile(join(top, "shut/fresh.txt"), "fresh\n");
  await writeFile(join(top, "fresh.txt"), "fresh\n");
  await writeFile(join(top, "staged.txt"), "staged\n");
  await git(top, "add", "staged.txt");
  await chmod(join(top, "shut"), 0o500);
  try {
    const paths = ["a.txt", "staged.txt", "fresh.txt", "shut/fresh.txt"];
    const { status, answer } = await discardOf(top, paths);
    expect({ status, error: answer.error, discarded: answer.discarded, staged: answer.staged }).toEqual({
      status: 400,
      error: "Git clean failed",
      discarded: undefined,
      staged: ["staged.txt"],
    });
    expect(answer.message).toStartWith(
      "Some of the untracked files may already have been removed, and the changes of the other files were left as they are: ",
    );
    expect(await readFile(join(top, "a.txt"), "utf8")).toBe("changed\n");
    // git went on after the one it could not remove.
    expect(await kindAt(join(top, "fresh.txt"))).toBe("nothing");
    expect(await kindAt(join(top, "shut/fresh.txt"))).toBe("file");
    // The same for a request that names untracked paths only.
    const only = await discardOf(top, ["shut/fresh.txt"]);
    expect({ status: only.status, staged: only.answer.staged }).toEqual({ status: 400, staged: undefined });
    expect(only.answer.message).toStartWith("Some of the untracked files may already have been removed: ");
  } finally {
    await chmod(join(top, "shut"), 0o700);
  }
});

test("discard of an unmerged file together with an untracked one is refused before anything is removed", async () => {
  const top = await patternRepo("unmerged-and-fresh", ["a.txt"]);
  await setIndexStages(top, "a.txt", [
    { stage: 1, content: "base\n" },
    { stage: 2, content: "ours\n" },
    { stage: 3, content: "theirs\n" },
  ]);
  await writeFile(join(top, "fresh.txt"), "fresh\n");
  const data = await refusedDiscard(top, ["a.txt", "fresh.txt"]);
  expect({ reason: data.reason, paths: data.paths, message: data.message }).toEqual({
    reason: "unresolved_conflict",
    paths: ["a.txt"],
    message:
      '"a.txt" has a merge conflict, so nothing was discarded: resolve the conflict first, or discard the other files without it.',
  });
  expect(await readFile(join(top, "fresh.txt"), "utf8")).toBe("fresh\n");
});

// Of a file added with "git add -N" git knows the name only, and git restore
// writes that back: an empty file.
test("discard of a file added with git add -N is refused as a whole, so its text stays", async () => {
  const { rename } = await import("node:fs/promises");
  const top = await patternRepo("intent-to-add", ["a.txt", "old.txt", "again.txt"]);
  await writeFile(join(top, "a.txt"), "changed\n");
  await writeFile(join(top, "fresh.txt"), "fresh\n");
  await writeFile(join(top, "new.txt"), "only copy\n");
  await rename(join(top, "old.txt"), join(top, "moved.txt"));
  await git(top, "rm", "-q", "--cached", "again.txt");
  await writeFile(join(top, "again.txt"), "something else entirely\n");
  await git(top, "add", "-N", "new.txt", "moved.txt", "again.txt");
  const before = await git(top, "status", "--porcelain");
  // Git shows such a file as added, as the new name of a moved one, or as
  // added again beside its staged deletion.
  expect(before).toContain(" A new.txt\n");
  expect(before).toContain(" R old.txt -> moved.txt\n");
  expect(before).toContain("DA again.txt\n");
  for (const [paths, named] of [
    [["new.txt"], ["new.txt"]],
    [["a.txt", "fresh.txt", "new.txt"], ["new.txt"]],
    [["moved.txt", "fresh.txt"], ["moved.txt"]],
    [["again.txt"], ["again.txt"]],
    [["."], ["again.txt", "moved.txt", "new.txt"]],
  ]) {
    const data = await refusedDiscard(top, paths);
    expect({ paths, reason: data.reason, named: data.paths.sort() }).toEqual({
      paths,
      reason: "intent_to_add",
      named,
    });
  }
  const { message } = await refusedDiscard(top, ["new.txt"]);
  expect(message).toBe(
    'Git knows only the name of "new.txt" and not its text (it was added with "git add -N"), so nothing was discarded: delete the file yourself, or stage and unstage it and then discard again.',
  );
  expect(await readFile(join(top, "new.txt"), "utf8")).toBe("only copy\n");
  expect(await readFile(join(top, "moved.txt"), "utf8")).toBe("committed\n");
  expect(await readFile(join(top, "again.txt"), "utf8")).toBe("something else entirely\n");
  expect(await readFile(join(top, "fresh.txt"), "utf8")).toBe("fresh\n");
  expect(await readFile(join(top, "a.txt"), "utf8")).toBe("changed\n");
  expect(await git(top, "status", "--porcelain")).toBe(before);

  // What the sentence says works.
  for (const action of ["stage", "unstage"]) {
    expect((await post(`/api/git/${action}`, { cwd: top, paths: ["new.txt"] })).status).toBe(200);
  }
  expect((await post("/api/git/discard", { cwd: top, paths: ["new.txt"], confirm: true })).status).toBe(200);
  expect(await kindAt(join(top, "new.txt"))).toBe("nothing");
});

// Of a file whose changes are all staged the disk and the index are the same,
// so git restore has nothing to do there.
test("discard of changes that are all staged is refused, and beside other paths they are named as left", async () => {
  const { rename } = await import("node:fs/promises");
  const top = await patternRepo("all-staged", ["a.txt", "b.txt", "both.txt", "old.txt"]);
  await changeFiles(top, ["a.txt", "both.txt"]);
  await writeFile(join(top, "new.txt"), "new\n");
  await rename(join(top, "old.txt"), join(top, "moved.txt"));
  await git(top, "add", "-A");
  await writeFile(join(top, "both.txt"), "changed again\n");
  await writeFile(join(top, "b.txt"), "changed\n");
  await writeFile(join(top, "fresh.txt"), "fresh\n");
  for (const path of ["a.txt", "new.txt", "moved.txt"]) {
    const data = await refusedDiscard(top, [path]);
    expect({ reason: data.reason, paths: data.paths, message: data.message }).toEqual({
      reason: "only_staged",
      paths: [path],
      message: `The changes of "${path}" are staged, so nothing was discarded: unstage them first, then discard.`,
    });
  }
  const res = await post("/api/git/discard", { cwd: top, paths: ["."], confirm: true });
  expect({ status: res.status, answer: await res.json() }).toEqual({
    status: 200,
    answer: {
      ok: true,
      // Of both.txt the change that is not staged is gone.
      discarded: { tracked: ["b.txt", "both.txt"], untracked: ["fresh.txt"] },
      staged: ["a.txt", "moved.txt", "new.txt"],
    },
  });
  expect(await readFile(join(top, "both.txt"), "utf8")).toBe("changed\n");
  expect(await git(top, "status", "--porcelain")).toBe(
    "M  a.txt\nM  both.txt\nR  old.txt -> moved.txt\nA  new.txt\n",
  );
});

test("discard of paths where nothing can be discarded is refused, and beside others they are left out", async () => {
  const top = await patternRepo("nothing-there", ["clean.txt", "a.txt", "staged.txt"]);
  await writeFile(join(top, ".git/info/exclude"), "*.log\n");
  await writeFile(join(top, "keep.log"), "ignored\n");
  await changeFiles(top, ["a.txt", "staged.txt"]);
  await git(top, "add", "staged.txt");
  for (const paths of [["keep.log"], ["gone.txt"], ["clean.txt"], ["keep.log", "gone.txt", "clean.txt"]]) {
    const data = await refusedDiscard(top, paths);
    expect({ reason: data.reason, paths: data.paths, message: data.message }).toEqual({
      reason: "nothing_to_discard",
      paths,
      message: `There was nothing to discard at "${paths[0]}".`,
    });
  }
  // Tracked files with changes, asked for as untracked ones.
  for (const path of ["staged.txt", "a.txt"]) {
    const res = await post("/api/git/discard", { cwd: top, paths: [path], untracked: true, confirm: true });
    const { reason, paths } = (await res.json()) as any;
    expect({ status: res.status, reason, paths }).toEqual({
      status: 409,
      reason: "nothing_to_discard",
      paths: [path],
    });
  }
  expect(await readFile(join(top, "keep.log"), "utf8")).toBe("ignored\n");
  expect(await readFile(join(top, "a.txt"), "utf8")).toBe("changed\n");
  expect(await discardOf(top, ["a.txt", "keep.log", "gone.txt"])).toEqual({
    status: 200,
    answer: { ok: true, discarded: { tracked: ["a.txt"], untracked: [] } },
  });
});

// The ignore rules can change between the route's status and its git clean,
// which then leaves the file and exits 0.
test("discard names an untracked file that is still there in kept, not among the discarded ones", async () => {
  const top = await patternRepo("kept-file", ["a.txt"]);
  await changeFiles(top, ["a.txt"]);
  await mkdir(join(top, "new"));
  for (const path of ["gone.txt", "late.log", "new/late.log"]) await writeFile(join(top, path), "mine\n");
  setGitCallSeamsForTests({
    spawn: (argv, options) => {
      if (argv.includes("clean")) writeFileSync(join(top, ".git/info/exclude"), "*.log\n");
      return Bun.spawn(argv, options as any) as any;
    },
  });
  try {
    expect(await discardOf(top, ["a.txt", "gone.txt", "late.log", "new"])).toEqual({
      status: 200,
      answer: {
        ok: true,
        discarded: { tracked: ["a.txt"], untracked: ["gone.txt"] },
        kept: ["late.log", "new/"],
      },
    });
  } finally {
    setGitCallSeamsForTests({});
  }
  expect(await kindAt(join(top, "gone.txt"))).toBe("nothing");
  expect(await readFile(join(top, "late.log"), "utf8")).toBe("mine\n");
  expect(await readFile(join(top, "new/late.log"), "utf8")).toBe("mine\n");
});

test("untrackedLeft names the files and folders that are still there, the same with and without per-user isolation, and lists a folder once", async () => {
  const { untrackedLeft } = await import("./git-discard-check");
  const { executors, ops } = await discardChecks();
  await mkdir(join(allowedRoot, "left-rule/deep/still"), { recursive: true });
  await writeFile(join(allowedRoot, "left-rule/deep/file.txt"), "still\n");
  // A link that leads nowhere is there: it is not followed.
  await symlink("nowhere", join(allowedRoot, "left-rule/deep/link"));
  const left = ["deep/", "deep/still/", "deep/file.txt", "deep/link"];
  const gone = ["deep/gone/", "gone/", "missing/gone/", "deep/gone.txt", "missing/gone.txt"];
  for (const fx of executors) {
    expect(await untrackedLeft(fx, allowedRoot, "left-rule", [...left, ...gone])).toEqual(left);
  }
  // One call of the root helper for each folder they are in.
  expect(ops).toEqual(["list", "list", "list"]);
  // A look that is not possible proves nothing.
  const failing = { list: () => Promise.reject(Object.assign(new Error("denied"), { code: "EACCES" })) };
  expect(await untrackedLeft(failing, allowedRoot, "", ["still/", "file.txt"])).toEqual(["still/", "file.txt"]);
});

test("commit --amend rewrites the last message", async () => {
  await writeFile(join(repo, "a.txt"), "three\n");
  await post("/api/git/stage", { cwd: repo, paths: ["a.txt"] });
  await post("/api/git/commit", { cwd: repo, message: "wip" });
  const res = await post("/api/git/commit", {
    cwd: repo,
    message: "third",
    amend: true,
  });
  expect(res.status).toBe(200);
  expect(await git(repo, "log", "-1", "--format=%s")).toContain("third");
  expect(await git(repo, "log", "--format=%s")).not.toContain("wip");
  await post("/api/git/push", { cwd: repo }); // keep remote in sync for later tasks
});

test("a branch whose remote branch was deleted keeps its name and has no upstream, and a push publishes it again", async () => {
  const status = async () =>
    (await (
      await app.fetch(
        new Request(
          `http://deckterm.test/api/git/status?cwd=${encodeURIComponent(repo)}`,
        ),
      )
    ).json()) as any;
  await git(repo, "checkout", "-q", "-b", "feat/gone");
  try {
    await git(repo, "push", "-q", "-u", "origin", "feat/gone");
    expect(await status()).toMatchObject({
      branch: "feat/gone",
      upstream: "origin/feat/gone",
    });
    await git(remote, "branch", "-D", "feat/gone");
    await git(repo, "fetch", "-q", "--prune");
    expect(await status()).toMatchObject({
      branch: "feat/gone",
      upstream: null,
      ahead: 0,
      behind: 0,
    });
    const pushed = await post("/api/git/push", {
      cwd: repo,
      setUpstream: true,
      remote: "origin",
      branch: "feat/gone",
    });
    expect(pushed.status).toBe(200);
    expect((await status()).upstream).toBe("origin/feat/gone");
  } finally {
    await git(repo, "checkout", "-q", "main");
    await git(repo, "branch", "-D", "feat/gone");
    await git(repo, "push", "-q", "origin", "--delete", "feat/gone").catch(
      () => {},
    );
  }
});

test("stash push/list/pop round-trip", async () => {
  await writeFile(join(repo, "a.txt"), "stash-me\n");
  expect(
    (
      await post("/api/git/stash", {
        cwd: repo,
        action: "push",
        message: "wip stash",
      })
    ).status,
  ).toBe(200);
  expect(await readFile(join(repo, "a.txt"), "utf8")).toBe("three\n");

  const list = (await (
    await app.fetch(
      new Request(
        `http://deckterm.test/api/git/stash?cwd=${encodeURIComponent(repo)}`,
      ),
    )
  ).json()) as any;
  expect(list.stashes.length).toBe(1);
  expect(list.stashes[0].message).toContain("wip stash");

  expect(
    (await post("/api/git/stash", { cwd: repo, action: "pop", index: 0 }))
      .status,
  ).toBe(200);
  expect(await readFile(join(repo, "a.txt"), "utf8")).toBe("stash-me\n");
  await post("/api/git/discard", {
    cwd: repo,
    paths: ["a.txt"],
    confirm: true,
  });
});

test("a stash action names the list it was chosen from, and does nothing when that list changed", async () => {
  const list = async () =>
    (await (
      await app.fetch(
        new Request(
          `http://deckterm.test/api/git/stash?cwd=${encodeURIComponent(repo)}`,
        ),
      )
    ).json()) as any;
  const stash = async (text: string) => {
    await writeFile(join(repo, "a.txt"), text);
    // Without a message of their own both stashes read the same.
    expect(
      (await post("/api/git/stash", { cwd: repo, action: "push" })).status,
    ).toBe(200);
  };
  await stash("the person's\n");
  const seen = await list();
  expect(seen.stashes.length).toBe(1);
  expect(seen.listId).toMatch(/^[0-9a-f]{64}$/);
  expect((await list()).listId).toBe(seen.listId);

  await stash("an agent's\n");
  const now = await list();
  expect(now.stashes.length).toBe(2);
  expect(now.stashes[0].message).toBe(now.stashes[1].message);
  for (const action of ["drop", "pop", "apply"]) {
    const res = await post("/api/git/stash", {
      cwd: repo,
      action,
      index: 0,
      listId: seen.listId,
    });
    expect(res.status).toBe(409);
    expect(((await res.json()) as any).reason).toBe("stash_list_changed");
  }
  expect((await list()).listId).toBe(now.listId);
  expect(await readFile(join(repo, "a.txt"), "utf8")).toBe("three\n");

  // One dropped and one made, with the same words: another list.
  expect(
    (
      await post("/api/git/stash", {
        cwd: repo,
        action: "drop",
        index: 0,
        listId: now.listId,
      })
    ).status,
  ).toBe(200);
  await stash("another agent's\n");
  const replaced = await list();
  expect(replaced.stashes).toEqual(now.stashes);
  expect(replaced.listId).not.toBe(now.listId);

  // The list as it is: the action is done. Without a list it is as before.
  expect(
    (
      await post("/api/git/stash", {
        cwd: repo,
        action: "drop",
        index: 0,
        listId: replaced.listId,
      })
    ).status,
  ).toBe(200);
  expect((await list()).listId).toBe(seen.listId);
  expect(
    (
      await post("/api/git/stash", {
        cwd: repo,
        action: "drop",
        index: 0,
        listId: 7,
      })
    ).status,
  ).toBe(400);
  expect(
    (await post("/api/git/stash", { cwd: repo, action: "drop", index: 0 }))
      .status,
  ).toBe(200);
  expect((await list()).stashes).toEqual([]);
});

test("stash rejects unknown actions", async () => {
  expect(
    (await post("/api/git/stash", { cwd: repo, action: "explode" })).status,
  ).toBe(400);
});

test("branch create + delete round-trip", async () => {
  expect(
    (
      await post("/api/git/branch", {
        cwd: repo,
        action: "create",
        name: "feature/x",
        checkout: false,
      })
    ).status,
  ).toBe(200);
  expect(await git(repo, "branch", "--list", "feature/x")).toContain(
    "feature/x",
  );
  expect(
    (
      await post("/api/git/branch", {
        cwd: repo,
        action: "delete",
        name: "feature/x",
      })
    ).status,
  ).toBe(200);
  expect(await git(repo, "branch", "--list", "feature/x")).toBe("");
});

test("refs starting with a dash are rejected (argv flag smuggling)", async () => {
  expect(
    (await post("/api/git/push", { cwd: repo, remote: "--force" })).status,
  ).toBe(400);
  expect(
    (
      await post("/api/git/push", {
        cwd: repo,
        remote: "origin",
        branch: "--mirror",
      })
    ).status,
  ).toBe(400);
  expect(
    (
      await post("/api/git/branch", {
        cwd: repo,
        action: "create",
        name: "-D",
      })
    ).status,
  ).toBe(400);
  // /api/git/show: an option-shaped commit ref (even with a ~N suffix) is 400.
  for (const ref of ["--stat", "-C~1", "--output=/tmp/x"]) {
    const res = await app.fetch(
      new Request(
        `http://deckterm.test/api/git/show?cwd=${encodeURIComponent(repo)}&commit=${encodeURIComponent(ref)}&path=a.txt`,
      ),
    );
    expect(res.status).toBe(400);
  }
});

test("branch rejects invalid names", async () => {
  expect(
    (
      await post("/api/git/branch", {
        cwd: repo,
        action: "create",
        name: "bad name; rm",
      })
    ).status,
  ).toBe(400);
});

test("log filters by path", async () => {
  await writeFile(join(repo, "only-once.txt"), "x\n");
  await git(repo, "add", "only-once.txt");
  await git(repo, "commit", "-m", "touch only-once");
  const res = await app.fetch(
    new Request(
      `http://deckterm.test/api/git/log?cwd=${encodeURIComponent(repo)}&path=only-once.txt`,
    ),
  );
  const data = (await res.json()) as any;
  expect(data.commits.length).toBe(1);
  expect(data.commits[0].message).toBe("touch only-once");
});

test("log lists the history of a file whose name holds two dots, and still refuses a \"..\" part", async () => {
  const { mkdir } = await import("node:fs/promises");
  const top = join(allowedRoot, "history-dots");
  await git(allowedRoot, "init", "-b", "main", "history-dots");
  await git(top, "config", "user.email", "test@deckterm.local");
  await git(top, "config", "user.name", "DeckTerm Test");
  await mkdir(join(top, "dir", "..hidden"), { recursive: true });
  const names = ["[...slug].tsx", "a..b.txt", "dir/..hidden/x"];
  for (const name of names) {
    await writeFile(join(top, name), "x\n");
    await git(top, "--literal-pathspecs", "add", "--", name);
    await git(top, "commit", "-m", `add ${name}`);
  }
  const logOf = (path: string) =>
    app.fetch(
      new Request(
        `http://deckterm.test/api/git/log?${new URLSearchParams({ cwd: top, path })}`,
      ),
    );
  for (const name of names) {
    const res = await logOf(name);
    expect(res.status).toBe(200);
    expect(((await res.json()) as any).commits.map((c: any) => c.message)).toEqual([
      `add ${name}`,
    ]);
  }
  for (const path of ["..", "../a..b.txt", "dir/../a..b.txt", "dir/..", "/a..b.txt"]) {
    const res = await logOf(path);
    expect(res.status).toBe(400);
    expect(await res.json()).toEqual({ error: "Invalid path" });
  }
});

test("log answers a failed git call as a failure, not as an empty history", async () => {
  const { mkdir } = await import("node:fs/promises");
  const top = join(allowedRoot, "history-broken");
  await git(allowedRoot, "init", "-b", "main", "history-broken");
  await git(top, "config", "user.email", "test@deckterm.local");
  await git(top, "config", "user.name", "DeckTerm Test");
  await writeFile(join(top, "a.txt"), "x\n");
  await git(top, "add", "a.txt");
  await git(top, "commit", "-m", "one");
  const plain = join(allowedRoot, "history-no-repository");
  await mkdir(plain);
  const expectFailure = async (cwd: string, message: string) => {
    const res = await app.fetch(
      new Request(
        `http://deckterm.test/api/git/log?cwd=${encodeURIComponent(cwd)}`,
      ),
    );
    expect(res.status).toBe(400);
    const body = (await res.json()) as any;
    expect(body.error).toBe("Git log failed");
    expect(body.message).toContain(message);
    expect(body.commits).toBeUndefined();
  };
  // The branch names a commit that is not there.
  const branchFile = join(top, ".git", "refs", "heads", "main");
  await writeFile(branchFile, `${"1".repeat(40)}\n`);
  await expectFailure(top, "bad object HEAD");
  // The branch file does not hold a commit at all: git status still answers
  // there, and it does not say that there are no commits.
  await writeFile(branchFile, "damaged\n");
  await expectFailure(top, "appears to be broken");
  await expectFailure(plain, "not a git repository");
});

test("log in a repository with no commit yet is an empty history", async () => {
  const top = join(allowedRoot, "history-fresh");
  await git(allowedRoot, "init", "-b", "main", "history-fresh");
  await writeFile(join(top, "a.txt"), "x\n");
  for (const params of [{ cwd: top }, { cwd: top, path: "a.txt" }]) {
    const res = await app.fetch(
      new Request(
        `http://deckterm.test/api/git/log?${new URLSearchParams(params as Record<string, string>)}`,
      ),
    );
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ commits: [], cwd: top });
  }
});

test("show resolves INDEX (staged) content", async () => {
  await writeFile(join(repo, "a.txt"), "staged-content\n");
  await post("/api/git/stage", { cwd: repo, paths: ["a.txt"] });
  const res = await app.fetch(
    new Request(
      `http://deckterm.test/api/git/show?cwd=${encodeURIComponent(repo)}&commit=INDEX&path=a.txt`,
    ),
  );
  expect(res.status).toBe(200);
  expect(((await res.json()) as any).content).toBe("staged-content\n");
  await post("/api/git/unstage", { cwd: repo, paths: ["a.txt"] });
  await post("/api/git/discard", {
    cwd: repo,
    paths: ["a.txt"],
    confirm: true,
  });
});

test("show accepts a <sha>~N revision suffix (commit-diff before-side)", async () => {
  // A hex `<sha>~1` was previously rejected by the commit regex (400), so a
  // commit diff's "before" side rendered empty (clean add). It's now accepted
  // as a valid git revision. Two commits on rev.txt → `<sha>~1` is the parent.
  await writeFile(join(repo, "rev.txt"), "first\n");
  await git(repo, "add", "rev.txt");
  await git(repo, "commit", "-m", "rev first");
  await writeFile(join(repo, "rev.txt"), "second\n");
  await git(repo, "add", "rev.txt");
  await git(repo, "commit", "-m", "rev second");
  const sha = (await git(repo, "rev-parse", "HEAD")).trim();
  const res = await app.fetch(
    new Request(
      `http://deckterm.test/api/git/show?cwd=${encodeURIComponent(repo)}&commit=${encodeURIComponent(`${sha}~1`)}&path=rev.txt`,
    ),
  );
  expect(res.status).toBe(200);
  expect(((await res.json()) as any).content).toBe("first\n");
});

test("diff falls back to --no-index for an untracked file (was empty)", async () => {
  // Plain `git diff -- <path>` produces no output for an untracked file, which
  // left the SCM diff preview empty. The route now detects the untracked status
  // and re-runs with --no-index so the whole file shows as an addition.
  await writeFile(join(repo, "fresh-untracked.txt"), "brand new line\n");
  const res = await app.fetch(
    new Request(
      `http://deckterm.test/api/git/diff?cwd=${encodeURIComponent(repo)}&path=fresh-untracked.txt`,
    ),
  );
  expect(res.status).toBe(200);
  const data = (await res.json()) as any;
  expect(data.diff).toContain("brand new line");
  expect(data.diff).toContain("+brand new line");
  await rm(join(repo, "fresh-untracked.txt"), { force: true });
});

test("the diff of an untracked link that leads out of the roots is refused, whatever is outside", async () => {
  const outside = await mkdtemp(join(process.env.HOME || "/tmp", ".deckterm-gitactions-outside-"));
  const probe = join(outside, "probe");
  const link = join(repo, "untracked-link");
  const diff = async () => {
    const res = await app.fetch(
      new Request(
        `http://deckterm.test/api/git/diff?cwd=${encodeURIComponent(repo)}&path=untracked-link`,
      ),
    );
    return { status: res.status, body: await res.text() };
  };
  // git compares a folder's file "null" when it is given a folder there.
  const folder = async () => {
    await mkdir(probe);
    await writeFile(join(probe, "null"), "outside words\n");
  };
  try {
    // Written out, not joined: join() would take the ".." away.
    for (const target of [probe, `${probe}/../../${basename(allowedRoot)}/repo/a.txt`]) {
      await symlink(target, link);
      const seen: Array<{ status: number; body: string }> = [];
      for (const make of [folder, () => writeFile(probe, "outside words"), async () => {}]) {
        await make();
        seen.push(await diff());
        await rm(probe, { recursive: true, force: true });
      }
      expect(seen[0].status).toBe(403);
      expect(JSON.parse(seen[0].body)).toMatchObject({ reason: "no_matching_root", path: link });
      expect(seen[0].body).not.toContain("outside words");
      expect(seen[1]).toEqual(seen[0]);
      expect(seen[2]).toEqual(seen[0]);
      await rm(link);
    }
    // "link/.." is the folder of the link, for git's list and for the read.
    await symlink(probe, link);
    await mkdir(probe);
    await writeFile(join(outside, "fresh.txt"), "outside words\n");
    await writeFile(join(repo, "fresh.txt"), "inside words\n");
    const back = await app.fetch(
      new Request(
        `http://deckterm.test/api/git/diff?cwd=${encodeURIComponent(repo)}&path=${encodeURIComponent("untracked-link/../fresh.txt")}`,
      ),
    );
    const backBody = await back.text();
    expect(backBody).not.toContain("outside words");
    expect([back.status, backBody.includes("+inside words")]).toEqual([200, true]);
    await rm(join(repo, "fresh.txt"));
    await rm(link);
    // A link to a place inside is shown as git shows it.
    await symlink("a.txt", link);
    const inside = await diff();
    expect(inside.status).toBe(200);
    expect(JSON.parse(inside.body).diff).toContain("+a.txt");
  } finally {
    await rm(link, { force: true });
    await rm(outside, { recursive: true, force: true });
  }
});

test("status -uall lists files inside an untracked directory individually", async () => {
  // Default porcelain collapses an untracked dir to a single `dir/` row; -uall
  // expands it so the explorer/SCM see each nested file (and folder rollups are
  // accurate). Create a nested untracked file and assert its full path appears.
  const { mkdir } = await import("node:fs/promises");
  const nestedDir = join(repo, "untracked-nest");
  await mkdir(nestedDir, { recursive: true });
  await writeFile(join(nestedDir, "deep.txt"), "x\n");
  const res = await app.fetch(
    new Request(
      `http://deckterm.test/api/git/status?cwd=${encodeURIComponent(repo)}`,
    ),
  );
  expect(res.status).toBe(200);
  const data = (await res.json()) as any;
  const paths = (data.files as any[]).map((f) => f.path);
  expect(paths).toContain("untracked-nest/deep.txt");
  await rm(nestedDir, { recursive: true, force: true });
});

test("content PUT creates a brand-new file (allowMissing)", async () => {
  // PUT /api/files/content previously rejected a non-existent path (403) because
  // resolveAllowedPath required the file to exist. With allowMissing it creates
  // the file — the New File explorer action depends on this.
  const target = join(repo, "created-by-put.txt");
  const res = await app.fetch(
    new Request("http://deckterm.test/api/files/content", {
      method: "PUT",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ path: target, content: "" }),
    }),
  );
  expect(res.status).toBe(200);
  expect(await readFile(target, "utf8")).toBe("");
  await rm(target, { force: true });
});

test("commit-files lists the files changed in a single commit", async () => {
  // Make a commit that touches one tracked file in a subdir, then ask the route
  // for that commit's changed files (powers the History repo-scope expand view).
  const { mkdir } = await import("node:fs/promises");
  await mkdir(join(repo, "sub"), { recursive: true });
  await writeFile(join(repo, "sub", "thing.txt"), "hello\n");
  await git(repo, "add", "sub/thing.txt");
  await git(repo, "commit", "-m", "add sub/thing");
  const sha = (await git(repo, "rev-parse", "HEAD")).trim();
  const res = await app.fetch(
    new Request(
      `http://deckterm.test/api/git/commit-files?cwd=${encodeURIComponent(repo)}&commit=${sha}`,
    ),
  );
  expect(res.status).toBe(200);
  const data = (await res.json()) as any;
  const entry = (data.files as any[]).find((f) => f.path === "sub/thing.txt");
  expect(entry).toBeTruthy();
  expect(entry.status).toBe("A");
});

test("commit-files lists what a merge commit changed against its first parent", async () => {
  const top = join(allowedRoot, "merge-files");
  await git(allowedRoot, "init", "-b", "main", "merge-files");
  await git(top, "config", "user.email", "test@deckterm.local");
  await git(top, "config", "user.name", "DeckTerm Test");
  // A first commit without a file: nothing to list, and no parent to ask.
  await git(top, "commit", "--allow-empty", "-m", "empty start");
  await writeFile(join(top, "a.txt"), "one\n");
  await git(top, "add", ".");
  await git(top, "commit", "-m", "add a");
  await git(top, "checkout", "-b", "side");
  await writeFile(join(top, "a.txt"), "two\n");
  await writeFile(join(top, "side.txt"), "side\n");
  await git(top, "add", ".");
  await git(top, "commit", "-m", "side work");
  await git(top, "checkout", "main");
  await writeFile(join(top, "main.txt"), "main\n");
  await git(top, "add", ".");
  await git(top, "commit", "-m", "main work");
  await git(top, "merge", "--no-ff", "-m", "merge side", "side");
  const merge = (await git(top, "rev-parse", "HEAD")).trim();
  await git(top, "commit", "--allow-empty", "-m", "empty end");
  const filesOf = async (commit: string) => {
    const res = await app.fetch(
      new Request(
        `http://deckterm.test/api/git/commit-files?${new URLSearchParams({ cwd: top, commit })}`,
      ),
    );
    expect(res.status).toBe(200);
    return ((await res.json()) as any).files.map(
      (f: any) => `${f.status} ${f.path}`,
    );
  };
  // main.txt came from the first parent itself, so the merge did not change it.
  expect(await filesOf(merge)).toEqual(["M a.txt", "A side.txt"]);
  expect(await filesOf("HEAD~1")).toEqual(["M a.txt", "A side.txt"]);
  // A commit that changed nothing still lists nothing.
  expect(await filesOf("HEAD")).toEqual([]);
  expect(await filesOf("HEAD~4")).toEqual([]);

  // Where git cannot read the commit or its first parent, the answer is git's
  // reason, not an empty list.
  const failureOf = async () => {
    const res = await app.fetch(
      new Request(
        `http://deckterm.test/api/git/commit-files?${new URLSearchParams({ cwd: top, commit: merge })}`,
      ),
    );
    expect(res.status).toBe(400);
    return ((await res.json()) as any).message;
  };
  // A file with the very name of the revision that git is asked for.
  const sameName = join(top, `${merge}^{commit}`);
  await writeFile(sameName, "");
  expect(await failureOf()).toContain("both revision and filename");
  await rm(sameName);
  expect(await filesOf(merge)).toEqual(["M a.txt", "A side.txt"]);
  // A first parent whose object is gone.
  const parent = (await git(top, "rev-parse", `${merge}^1`)).trim();
  await rm(join(top, ".git", "objects", parent.slice(0, 2), parent.slice(2)));
  expect(await failureOf()).toContain("unable to read tree");
});

test("commit-files lists the files of a commit also where a folder has the commit's name", async () => {
  const { mkdir } = await import("node:fs/promises");
  const top = await patternRepo("commit-named-folder", ["a.txt"]);
  const first = (await git(top, "rev-parse", "HEAD")).trim();
  await git(top, "checkout", "-q", "-b", "side");
  await writeFile(join(top, "side.txt"), "side\n");
  await git(top, "add", ".");
  await git(top, "commit", "-q", "-m", "side");
  const ordinary = (await git(top, "rev-parse", "HEAD")).trim();
  await git(top, "checkout", "-q", "main");
  await git(top, "merge", "-q", "--no-ff", "-m", "merge", "side");
  const merge = (await git(top, "rev-parse", "HEAD")).trim();
  for (const name of [first, ordinary, merge, "HEAD"]) await mkdir(join(top, name));
  for (const [commit, files] of [
    [first, ["A a.txt"]],
    [ordinary, ["A side.txt"]],
    [merge, ["A side.txt"]],
    ["HEAD", ["A side.txt"]],
    ["HEAD~1", ["A a.txt"]],
  ] as const) {
    const res = await getGit("/api/git/commit-files", { cwd: top, commit });
    const answer = (await res.json()) as any;
    expect({ commit, status: res.status, message: answer.message }).toEqual({
      commit,
      status: 200,
      message: undefined,
    });
    expect(answer.files.map((f: any) => `${f.status} ${f.path}`)).toEqual([...files]);
  }
  // A commit that is not there stays a failure with git's reason.
  const gone = await getGit("/api/git/commit-files", { cwd: top, commit: "1234567890".repeat(4) });
  expect(gone.status).toBe(400);
  expect(((await gone.json()) as any).message).toContain("unknown revision");
  // The show route still tells a missing file from a missing commit.
  for (const [commit, error] of [
    [ordinary, "File not found at commit"],
    [merge, "File not found at commit"],
    ["1234567890".repeat(4), "Commit not found"],
  ]) {
    const res = await getGit("/api/git/show", { cwd: top, commit, path: "gone.txt" });
    expect({ commit, status: res.status, error: ((await res.json()) as any).error }).toEqual({
      commit,
      status: 404,
      error,
    });
  }
});

test("show tells a file that is not there from a commit whose list of files cannot be read", async () => {
  const top = await patternRepo("show-lost-tree", ["a.txt"]);
  const add = async (path: string) => {
    await writeFile(join(top, path), `${path}\n`);
    await git(top, "add", ".");
    await git(top, "commit", "-q", "-m", path);
    return (await git(top, "rev-parse", "HEAD")).trim();
  };
  const lose = async (revision: string) => {
    const id = (await git(top, "rev-parse", revision)).trim();
    await rm(join(top, ".git", "objects", id.slice(0, 2), id.slice(2)));
  };
  await git(top, "checkout", "-q", "-b", "side");
  await add("side.txt");
  await git(top, "checkout", "-q", "main");
  const parent = await add("main.txt");
  const child = await add("child.txt");
  await git(top, "merge", "-q", "--no-ff", "-m", "merge", "side");
  const merge = (await git(top, "rev-parse", "HEAD")).trim();
  const show = async (commit: string) => {
    const res = await getGit("/api/git/show", { cwd: top, commit, path: "gone.txt" });
    const { error, message } = (await res.json()) as any;
    return { status: res.status, error, message };
  };
  const noFile = { status: 404, error: "File not found at commit", message: undefined };
  expect(await show(merge)).toEqual(noFile);

  // The merge's own list of files is gone: nobody knows what it holds.
  await lose(`${merge}^{tree}`);
  expect(await show(merge)).toEqual({
    status: 502,
    error: "Git show failed",
    message: expect.stringContaining("unable to read tree"),
  });
  // The list of the commit before is gone: this commit's own one tells enough.
  await lose(`${parent}^{tree}`);
  expect(await show(child)).toEqual(noFile);
  expect(await show("1234567890".repeat(4))).toMatchObject({ status: 404, error: "Commit not found" });
});

test("commit-files returns the real names of files whose names git prints in quotes", async () => {
  const { writeFileSync } = await import("node:fs");
  const top = join(allowedRoot, "commit-names");
  await git(allowedRoot, "init", "-b", "main", "commit-names");
  await git(top, "config", "user.email", "test@deckterm.local");
  await git(top, "config", "user.name", "DeckTerm Test");
  // A name the file system of this test refuses is skipped.
  const names: string[] = [];
  for (const name of [
    "příloha č. 1.txt",
    'with "quotes".txt',
    '"',
    "back\\slash.txt",
    "tab\there.txt",
    "space at the end ",
    "plain.txt",
  ]) {
    try {
      await writeFile(join(top, name), "one\n");
      names.push(name);
    } catch {}
  }
  expect(names).toContain("příloha č. 1.txt");
  try {
    // Not valid UTF-8: left out of the list, not returned as another name.
    writeFileSync(
      Buffer.concat([Buffer.from(join(top, "x-")), Buffer.from([0xff])]),
      "one\n",
    );
  } catch {}
  await git(top, "add", ".");
  await git(top, "commit", "-m", "add names");
  await writeFile(join(top, "příloha č. 1.txt"), "two\n");
  await rm(join(top, 'with "quotes".txt'), { force: true });
  await git(top, "add", "-A");
  await git(top, "commit", "-m", "change names");
  const filesOf = async (commit: string) => {
    const res = await app.fetch(
      new Request(
        `http://deckterm.test/api/git/commit-files?${new URLSearchParams({ cwd: top, commit })}`,
      ),
    );
    expect(res.status).toBe(200);
    return ((await res.json()) as any).files
      .map((f: any) => `${f.status} ${f.path}`)
      .sort();
  };
  expect(await filesOf("HEAD~1")).toEqual(names.map((name) => `A ${name}`).sort());
  expect(await filesOf("HEAD")).toEqual(
    [
      "M příloha č. 1.txt",
      ...(names.includes('with "quotes".txt') ? ['D with "quotes".txt'] : []),
    ].sort(),
  );
});

test("a name git printed is read back exactly, or not at all", () => {
  // Not in quotes: the name as it is, a backslash in it included.
  expect(readGitPrintedName("src/app.js")).toBe("src/app.js");
  expect(readGitPrintedName(" a b ")).toBe(" a b ");
  expect(readGitPrintedName("a\\tb")).toBe("a\\tb");
  // Every escape git writes.
  expect(readGitPrintedName(String.raw`"\a\b\t\n\v\f\r\"\\"`)).toBe(
    '\x07\b\t\n\v\f\r"\\',
  );
  expect(readGitPrintedName(String.raw`"\001\177"`)).toBe("\x01\x7f");
  expect(
    readGitPrintedName(String.raw`"p\305\231\303\255loha \304\215. 1.txt"`),
  ).toBe("příloha č. 1.txt");
  // A backslash followed by digits in the real name is not an octal escape.
  expect(readGitPrintedName(String.raw`"a\\305"`)).toBe("a\\305");
  // With core.quotePath off, git leaves other characters as they are.
  expect(readGitPrintedName('"př\\"x"')).toBe('př"x');
  // Names that themselves start with, or are, a double quote.
  expect(readGitPrintedName(String.raw`"\"quoted\".txt"`)).toBe('"quoted".txt');
  expect(readGitPrintedName(String.raw`"\""`)).toBe('"');
  // A byte order mark at the start belongs to the name.
  expect(readGitPrintedName(String.raw`"\357\273\277a"`)).toBe("\uFEFFa");
  // Not valid UTF-8, a broken escape, quotes that do not close.
  for (const broken of [
    String.raw`"x-\377"`,
    String.raw`"p\305"`,
    String.raw`"a\x41"`,
    String.raw`"a\40"`,
    String.raw`"a\777"`,
    String.raw`"a\"`,
    '"a',
    '"',
    '"a"b"',
  ]) {
    expect(readGitPrintedName(broken)).toBeNull();
  }
});

test("the names of a rename line are read field by field", () => {
  const line = (...fields: string[]) => fields.join("\t");
  const output = [
    line("M", "plain.txt"),
    line("R100", String.raw`"\305\276 old.txt"`, "new.txt"),
    line("R087", "old.txt", String.raw`"\305\276 new.txt"`),
    line("C100", "a.txt", String.raw`"tab\there.txt"`),
    // Names that cannot be told exactly are left out: not valid UTF-8 in
    // git's quoted form, and unquoted (core.quotePath off) already replaced.
    line("A", String.raw`"x-\377"`),
    line("A", "x-\uFFFD"),
    line("D", "last "),
    "",
  ].join("\n");
  expect(parseGitNameStatus(output)).toEqual([
    { status: "M", path: "plain.txt" },
    { status: "R", path: "new.txt" },
    { status: "R", path: "ž new.txt" },
    { status: "C", path: "tab\there.txt" },
    { status: "D", path: "last " },
  ]);
});

test("commit-files rejects a dash-led commit ref (argv flag smuggling)", async () => {
  const res = await app.fetch(
    new Request(
      `http://deckterm.test/api/git/commit-files?cwd=${encodeURIComponent(repo)}&commit=--stat`,
    ),
  );
  expect(res.status).toBe(400);
});

test("commit-files, show and diff take one commit, not a range, and every ordinary name of a commit", async () => {
  const top = await patternRepo("one-commit", ["a.txt"]);
  for (const text of ["two", "three"]) {
    await writeFile(join(top, "a.txt"), `${text}\n`);
    await git(top, "commit", "-q", "-am", text);
  }
  await git(top, "branch", "release/1.2.x");
  await git(top, "tag", "v1.0.0");
  const sha = (await git(top, "rev-parse", "HEAD")).trim();
  const ask = async (commit: string) => {
    const answers: unknown[] = [];
    for (const route of ["commit-files", "show", "diff"]) {
      const res = await getGit(`/api/git/${route}`, { cwd: top, commit, path: "a.txt" });
      answers.push([route, res.status, ((await res.json()) as any).error]);
    }
    return { commit, answers };
  };
  const all = (status: number, error?: string) =>
    ["commit-files", "show", "diff"].map((route) => [route, status, error]);
  for (const commit of [
    "main..",
    "..main",
    "HEAD~1..HEAD",
    "v1.0.0..main",
    "main...release/1.2.x",
    `${sha}..${sha}`,
    "..",
  ]) {
    expect(await ask(commit)).toEqual({ commit, answers: all(400, "Invalid commit reference") });
  }
  for (const commit of [sha, sha.slice(0, 8), "main", "release/1.2.x", "v1.0.0", "HEAD", "HEAD~2", "HEAD^", "HEAD^1"]) {
    expect(await ask(commit)).toEqual({ commit, answers: all(200) });
  }
});

test("status classifies every conflict XY shape as conflicted:true / section:merge", async () => {
  const shapes: Array<{
    path: string;
    xy: string;
    stages: Array<{ stage: 1 | 2 | 3; content: string }>;
  }> = [
    {
      path: "conflict-dd.txt",
      xy: "DD",
      stages: [{ stage: 1, content: "base\n" }],
    },
    {
      path: "conflict-au.txt",
      xy: "AU",
      stages: [{ stage: 2, content: "ours\n" }],
    },
    {
      path: "conflict-ua.txt",
      xy: "UA",
      stages: [{ stage: 3, content: "theirs\n" }],
    },
    {
      path: "conflict-aa.txt",
      xy: "AA",
      stages: [
        { stage: 2, content: "ours\n" },
        { stage: 3, content: "theirs\n" },
      ],
    },
    {
      path: "conflict-ud.txt",
      xy: "UD",
      stages: [
        { stage: 1, content: "base\n" },
        { stage: 2, content: "ours\n" },
      ],
    },
    {
      path: "conflict-du.txt",
      xy: "DU",
      stages: [
        { stage: 1, content: "base\n" },
        { stage: 3, content: "theirs\n" },
      ],
    },
    {
      path: "conflict-uu.txt",
      xy: "UU",
      stages: [
        { stage: 1, content: "base\n" },
        { stage: 2, content: "ours\n" },
        { stage: 3, content: "theirs\n" },
      ],
    },
  ];

  for (const shape of shapes) {
    await setIndexStages(repo, shape.path, shape.stages);
  }

  try {
    const res = await app.fetch(
      new Request(
        `http://deckterm.test/api/git/status?cwd=${encodeURIComponent(repo)}`,
      ),
    );
    expect(res.status).toBe(200);
    const data = (await res.json()) as any;
    for (const shape of shapes) {
      const entry = (data.files as any[]).find((f) => f.path === shape.path);
      expect(entry).toBeTruthy();
      expect(entry.status).toBe(shape.xy);
      expect(entry.conflicted).toBe(true);
      expect(entry.section).toBe("merge");
    }
  } finally {
    // Clean up every fabricated index entry so later tests (and the shared
    // `repo`) see a clean working tree again.
    for (const shape of shapes) {
      await git(
        repo,
        "rm",
        "--cached",
        "-f",
        "--ignore-unmatch",
        "--",
        shape.path,
      );
      await rm(join(repo, shape.path), { force: true });
    }
  }
});

test("status classifies a real (git merge) conflict as UU/conflicted/section:merge", async () => {
  const conflictFile = "real-conflict.txt";
  await writeFile(join(repo, conflictFile), "shared base\n");
  await git(repo, "add", conflictFile);
  await git(repo, "commit", "-m", "add real-conflict base");

  await git(repo, "checkout", "-b", "conflict-branch");
  await writeFile(join(repo, conflictFile), "branch change\n");
  await git(repo, "commit", "-am", "branch edits real-conflict");

  await git(repo, "checkout", "main");
  await writeFile(join(repo, conflictFile), "main change\n");
  await git(repo, "commit", "-am", "main edits real-conflict");

  // A conflicting merge exits non-zero — spawn directly rather than through
  // the `git()` helper (which throws on a non-zero exit).
  const mergeProc = Bun.spawn(["git", "merge", "conflict-branch"], {
    cwd: repo,
    stdout: "pipe",
    stderr: "pipe",
  });
  await Promise.all([
    new Response(mergeProc.stdout).text(),
    new Response(mergeProc.stderr).text(),
    mergeProc.exited,
  ]);

  try {
    const res = await app.fetch(
      new Request(
        `http://deckterm.test/api/git/status?cwd=${encodeURIComponent(repo)}`,
      ),
    );
    expect(res.status).toBe(200);
    const data = (await res.json()) as any;
    const entry = (data.files as any[]).find((f) => f.path === conflictFile);
    expect(entry).toBeTruthy();
    expect(entry.status).toBe("UU");
    expect(entry.conflicted).toBe(true);
    expect(entry.section).toBe("merge");
  } finally {
    // Abort the merge and drop the temp branch so later assertions (and the
    // shared `repo`) see the same clean `main` they expect.
    await git(repo, "merge", "--abort");
    await git(repo, "branch", "-D", "conflict-branch");
  }
});

test("show resolves STAGE2 (ours) and STAGE3 (theirs) content for a conflicted path", async () => {
  await setIndexStages(repo, "stage-refs.txt", [
    { stage: 1, content: "base\n" },
    { stage: 2, content: "ours content\n" },
    { stage: 3, content: "theirs content\n" },
  ]);
  try {
    const oursRes = await app.fetch(
      new Request(
        `http://deckterm.test/api/git/show?cwd=${encodeURIComponent(repo)}&commit=STAGE2&path=stage-refs.txt`,
      ),
    );
    expect(oursRes.status).toBe(200);
    expect(((await oursRes.json()) as any).content).toBe("ours content\n");

    const theirsRes = await app.fetch(
      new Request(
        `http://deckterm.test/api/git/show?cwd=${encodeURIComponent(repo)}&commit=STAGE3&path=stage-refs.txt`,
      ),
    );
    expect(theirsRes.status).toBe(200);
    expect(((await theirsRes.json()) as any).content).toBe("theirs content\n");
  } finally {
    await git(
      repo,
      "rm",
      "--cached",
      "-f",
      "--ignore-unmatch",
      "--",
      "stage-refs.txt",
    );
    await rm(join(repo, "stage-refs.txt"), { force: true });
  }
});

test("show says 'File not found at commit' only when git says so of the path", async () => {
  const top = join(allowedRoot, "show-failures");
  await git(allowedRoot, "init", "-b", "main", "show-failures");
  await git(top, "config", "user.email", "test@deckterm.local");
  await git(top, "config", "user.name", "DeckTerm Test");
  await writeFile(join(top, "a.txt"), "one\n");
  const show = async (commit: string, path: string, cwd = top) => {
    const res = await app.fetch(
      new Request(
        `http://deckterm.test/api/git/show?${new URLSearchParams({ cwd, commit, path })}`,
      ),
    );
    return [res.status, ((await res.json()) as any).error];
  };
  // No commit yet: the page shows the staged file against nothing (404).
  expect(await show("HEAD", "a.txt")).toEqual([404, "Commit not found"]);
  await git(top, "add", ".");
  await git(top, "commit", "-m", "add a");
  await writeFile(join(top, "untracked.txt"), "new\n");

  const noFile = [404, "File not found at commit"];
  expect(await show("HEAD", "gone.txt")).toEqual(noFile);
  expect(await show("HEAD", "two\nlines.txt")).toEqual(noFile);
  expect(await show("HEAD", "untracked.txt")).toEqual(noFile);
  // Words of git in the name of a file are not git's own.
  for (const end of ["\n", "\u2028", "\u2029"]) {
    for (const words of [
      "warning: lazy fetching disabled; some objects may not be available",
      "fatal: transport 'file' not allowed",
    ]) {
      expect(await show("HEAD", `x${end}${words}${end}y`)).toEqual(noFile);
    }
  }
  expect(await show("INDEX", "gone.txt")).toEqual(noFile);
  expect(await show("INDEX", "untracked.txt")).toEqual(noFile);
  expect(await show("STAGE2", "a.txt")).toEqual(noFile);

  expect(await show("HEAD", "a\0.txt")).toEqual([400, "Path holds a NUL character"]);

  // The side before the first commit, and a commit that is not there.
  expect(await show("HEAD~1", "a.txt")).toEqual([404, "Commit not found"]);
  expect(await show("no-such-branch", "a.txt")).toEqual([404, "Commit not found"]);
  // git has other words for a full id than for a short one.
  for (const id of ["1234567890".repeat(4), "12345678"]) {
    expect(await show(id, "a.txt")).toEqual([404, "Commit not found"]);
  }

  const { mkdir } = await import("node:fs/promises");
  const plain = join(allowedRoot, "show-no-repository");
  await mkdir(plain);
  expect(await show("HEAD", "a.txt", plain)).toEqual([404, "Not a git repository"]);
});

// In a copy made with --depth the oldest commit still names its parent, which
// is not on the disk; git itself then says the same as before a first commit.
test("show tells the end of a shallow copy's history from the side before a first commit", async () => {
  const full = await patternRepo("shallow-source", ["a.txt"]);
  const add = async (text: string) => {
    await writeFile(join(full, "a.txt"), text);
    await git(full, "commit", "-q", "-a", "-m", text.trim());
  };
  await git(full, "checkout", "-q", "-b", "side");
  await writeFile(join(full, "side.txt"), "side\n");
  await git(full, "add", ".");
  await git(full, "commit", "-q", "-m", "side");
  await git(full, "checkout", "-q", "main");
  await add("two\n");
  await git(full, "merge", "-q", "--no-ff", "-m", "merge", "side");
  await add("three\n");
  const show = async (top: string, commit: string) => {
    const res = await getGit("/api/git/show", { cwd: top, commit, path: "a.txt" });
    const { error, message, content } = (await res.json()) as any;
    return { status: res.status, error, message, content };
  };
  const ends = {
    status: 409,
    error: "Git show failed",
    message:
      "The history of this copy ends here, so the older side is not on the server's disk.",
  };
  const noCommit = { status: 404, error: "Commit not found" };

  await git(allowedRoot, "clone", "-q", "--depth", "2", `file://${full}`, "shallow-copy");
  const copy = join(allowedRoot, "shallow-copy");
  // Settings of the repository that change what git log prints.
  await git(copy, "config", "log.decorate", "full");
  await git(copy, "config", "color.ui", "always");
  const oldest = (await git(copy, "rev-parse", "HEAD~1")).trim();
  expect(await show(copy, "HEAD~1")).toMatchObject({ status: 200, content: "two\n" });
  // The merge is the oldest commit there, and both of its parents are missing.
  for (const commit of [`${oldest}~1`, `${oldest}^`, `${oldest}^1`, `${oldest}^2`, "HEAD~2", "main~2"]) {
    expect({ commit, ...(await show(copy, commit)) }).toMatchObject({ commit, ...ends });
  }
  // It names no third parent, and nobody there names the one before.
  for (const commit of [`${oldest}^3`, "HEAD~3", "no-such-branch~1", "HEAD^2"]) {
    expect({ commit, ...(await show(copy, commit)) }).toMatchObject({ commit, ...noCommit });
  }

  // A first commit names no parent: an empty side, also in a shallow copy that
  // reaches back to it.
  await git(allowedRoot, "clone", "-q", "--depth", "50", `file://${full}`, "shallow-whole");
  const first = (await git(full, "rev-list", "--max-parents=0", "main")).trim();
  for (const top of [full, join(allowedRoot, "shallow-whole")]) {
    expect(await show(top, `${first}~1`)).toMatchObject(noCommit);
  }

  // The older commit is on the disk, and only the edge hides it.
  await writeFile(join(full, ".git/shallow"), `${oldest}\n`);
  expect(await show(full, `${oldest}~1`)).toMatchObject(noCommit);
});

test("show says 'File not found at commit' only when the lists of the folders on the way could be read", async () => {
  const top = join(allowedRoot, "show-folders");
  await git(allowedRoot, "init", "-b", "main", "show-folders");
  await git(top, "config", "user.email", "test@deckterm.local");
  await git(top, "config", "user.name", "DeckTerm Test");
  await mkdir(join(top, "one/two"), { recursive: true });
  for (const path of ["a.txt", "one/x.txt", "one/two/y.txt"]) await writeFile(join(top, path), path);
  await git(top, "add", ".");
  await git(top, "commit", "-m", "files");
  // Each "git show" that the route started, by what it asked for.
  let asked: string[] = [];
  setGitCallSeamsForTests({
    spawn: (argv, options) => {
      if (argv.includes("show")) asked.push(argv.at(-2)!);
      return Bun.spawn(argv, options as any) as any;
    },
  });
  const show = async (path: string, commit = "main") => {
    asked = [];
    const res = await app.fetch(
      new Request(
        `http://deckterm.test/api/git/show?${new URLSearchParams({ cwd: top, commit, path })}`,
      ),
    );
    const { error, message } = (await res.json()) as any;
    return { status: res.status, error, message, folders: asked.slice(1) };
  };
  const noFile = (...folders: string[]) => ({
    status: 404,
    error: "File not found at commit",
    message: undefined,
    folders: folders.map((folder) => `main:${folder}`),
  });
  const failed = (message: string, ...folders: string[]) => ({
    ...noFile(...folders),
    status: 502,
    error: "Git show failed",
    message: expect.stringContaining(message),
  });
  const lose = async (folder: string) => {
    const id = (await git(top, "rev-parse", `main:${folder}`)).trim();
    const path = join(top, ".git/objects", id.slice(0, 2), id.slice(2));
    const list = await readFile(path);
    await rm(path, { force: true });
    return () => writeFile(path, list);
  };
  try {
    // Nothing is lost. A file in the top folder needs no further question.
    expect(await show("gone.txt")).toEqual(noFile());
    expect(await show("one/two/gone.txt")).toEqual(noFile("one/two"));
    expect(await show("gone/y.txt")).toEqual(noFile("gone"));
    expect(await show("gone/two/y.txt")).toEqual(noFile("gone/two", "gone"));
    expect(await show("one/gone/y.txt")).toEqual(noFile("one/gone", "one"));
    expect(await show("a.txt/y.txt")).toEqual(noFile("a.txt"));
    expect(await show("gone/two/y.txt", "INDEX")).toEqual(noFile());
    // At most 20 folders are asked for. Beyond them nobody knows.
    const deep = (folders: number) => "d/".repeat(folders) + "y.txt";
    expect(await show(deep(20))).toMatchObject({ status: 404, error: "File not found at commit" });
    expect(asked).toHaveLength(1 + 20);
    expect(await show(deep(21))).toMatchObject({
      status: 502,
      error: "Git show failed",
      message:
        "This file lies in too many folders inside each other to tell whether it was there at that commit.",
    });
    expect(asked).toHaveLength(1 + 20);

    // The list of the file's own folder is lost, then the one above it.
    const restore = await lose("one/two");
    expect(await show("one/two/y.txt")).toEqual(failed("main:one/two", "one/two"));
    expect(await show("one/two/gone.txt")).toEqual(failed("main:one/two", "one/two"));
    expect((await show("one/x.txt")).status).toBe(200);
    await restore();
    await lose("one");
    expect(await show("one/two/y.txt")).toEqual(failed("main:one", "one/two", "one"));
    expect(await show("one/x.txt")).toEqual(failed("main:one", "one"));
    expect(await show("gone/y.txt")).toEqual(noFile("gone"));
  } finally {
    setGitCallSeamsForTests({});
  }
});

test("a git show that failed for another reason is not answered as a missing file", () => {
  const dubious = "fatal: detected dubious ownership in repository at '/x'";
  expect(classifyGitShowFailure(128, `${dubious}\n`)).toEqual({
    status: 502,
    body: { error: "Git show failed", message: dubious },
  });
  expect(classifyGitShowFailure(143, "")).toEqual({
    status: 502,
    body: { error: "Git show failed", message: "git show failed" },
  });
  expect(
    classifyGitShowFailure(429, "isolation_busy: too many concurrent isolated operations"),
  ).toEqual({
    status: 429,
    body: {
      error: "isolation_busy",
      message: "isolation_busy: too many concurrent isolated operations",
    },
  });
  // The words inside another message do not count; a warning before git's
  // own line does not hide it.
  const missing = "fatal: bad revision 'gone'";
  expect(
    classifyGitShowFailure(128, `fatal: cannot read '/x\n${missing}'\n`).status,
  ).toBe(502);
  expect(classifyGitShowFailure(128, `warning: odd\n${missing}\n`)).toEqual({
    status: 404,
    body: { error: "Commit not found" },
  });
});

for (const kind of GIT_KINDS) test(`in a repository that was cloned only in part, a read of a missing object fails and fetches nothing (${kind})`, async () => {
  // Nothing of this machine's own git setup is read.
  const pinned = ["GIT_CONFIG_GLOBAL", "GIT_CONFIG_SYSTEM", "PATH"].map(
    (name) => [name, process.env[name]] as const,
  );
  const partial = makePartialGitRepo(allowedRoot);
  Object.assign(process.env, {
    GIT_CONFIG_GLOBAL: "/dev/null",
    GIT_CONFIG_SYSTEM: "/dev/null",
    ...partial.gitEnv(kind),
  });
  const ask = async (route: string, params: Record<string, string> = {}) => {
    const query = new URLSearchParams({ cwd: partial.repo, ...params });
    const res = await app.fetch(
      new Request(`http://deckterm.test/api/git/${route}?${query}`),
    );
    return { status: res.status, body: (await res.json()) as any };
  };
  // The plain sentence where this git says that it did not fetch (`read` is
  // the git call that fails), else git's own words.
  const fails = (status: number, error: string, ...read: string[]) => ({
    status,
    body: {
      error,
      message: partial.saysNotHere(kind, read)
        ? GIT_OBJECT_NOT_HERE_MESSAGE
        : expect.stringMatching(/^(?:fatal|error): ./m),
    },
  });
  try {
    partial.started();
    expect(await ask("diff")).toEqual(fails(400, "Git diff failed", "diff"));
    expect(await ask("diff", { path: "a.txt" })).toEqual(fails(400, "Git diff failed", "diff"));
    expect(await ask("diff", { commit: "main" })).toEqual(
      fails(400, "Git diff failed", "show", "--format="),
    );
    // The text of the file is missing, the staged one too, and the folder list
    // of a commit. A 404 would be shown as an empty side of the diff.
    for (const [commit, path] of [
      ["main~1", "a.txt"],
      ["INDEX", "a.txt"],
      ["other~1", "sub/b.txt"],
    ] as const) {
      expect(await ask("show", { commit, path })).toEqual(
        fails(partial.saysNotHere(kind, ["show"]) ? 409 : 502, "Git show failed", "show"),
      );
    }
    expect(await ask("commit-files", { commit: "other" })).toEqual(
      fails(400, "Git diff-tree failed", "diff-tree"),
    );
    // A merge whose first parent is missing: not a commit without files.
    const tree = partial.git("rev-parse", "main^{tree}").trim();
    const commit = (...parents: string[]) =>
      partial
        .git("commit-tree", ...parents.flatMap((parent) => ["-p", parent]), "-m", "x", tree)
        .trim();
    const parent = commit("main");
    const merge = commit(parent, "other");
    partial.lose(parent);
    expect(await ask("commit-files", { commit: merge })).toEqual(
      fails(400, "Git diff-tree failed", "diff-tree"),
    );

    // What is on the disk is answered as before.
    expect((await ask("commit-files", { commit: "main" })).body.files).toEqual([
      { status: "M", path: "a.txt" },
    ]);
    expect((await ask("show", { commit: "main", path: "sub/b.txt" })).body.content).toBe(
      "b one\n",
    );
    expect(await ask("show", { commit: "main", path: "gone.txt" })).toEqual({
      status: 404,
      body: { error: "File not found at commit" },
    });
    expect((await ask("status")).status).toBe(200);
    expect((await ask("log", { path: "a.txt" })).body.commits).toHaveLength(2);

    // The list of the folder that holds the file is missing.
    partial.lose("main:sub");
    expect(await ask("show", { commit: "main", path: "sub/b.txt" })).toEqual(
      fails(partial.saysNotHere(kind, ["show"]) ? 409 : 502, "Git show failed", "show"),
    );
    partial.lose("main^{tree}");
    expect(await ask("log", { path: "a.txt" })).toEqual(fails(400, "Git log failed", "log"));
    expect(await ask("status")).toEqual(fails(502, "Git status failed", "status"));
    // Discard reads the status before it changes anything. Where git does not
    // say that it did not fetch, nobody can tell this from a damaged repository,
    // so the answer stays git's own words.
    const discard = await post("/api/git/discard", {
      cwd: partial.repo,
      paths: ["a.txt"],
      confirm: true,
    });
    expect({ status: discard.status, body: await discard.json() }).toEqual(
      fails(400, "Git status failed", "status"),
    );
    expect(await readFile(join(partial.repo, "a.txt"), "utf8")).toBe("three\n");
    expect(partial.started()).toBe(false);
  } finally {
    partial.remove();
    for (const [name, value] of pinned) {
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
    }
  }
});

test("show still rejects a dash-led ref even though STAGE2/STAGE3 sentinels are now accepted", async () => {
  const res = await app.fetch(
    new Request(
      `http://deckterm.test/api/git/show?cwd=${encodeURIComponent(repo)}&commit=-STAGE2&path=a.txt`,
    ),
  );
  expect(res.status).toBe(400);
});

test("resolve-stage stages the resolved path and writes an allow merge.resolve audit row (no file content)", async () => {
  await setIndexStages(repo, "resolve-me.txt", [
    { stage: 1, content: "base\n" },
    { stage: 2, content: "ours content\n" },
    { stage: 3, content: "theirs content\n" },
  ]);
  await writeFile(join(repo, "resolve-me.txt"), "ours content\n");

  try {
    const before = queryAudit("action = 'merge.resolve'").length;
    const res = await post("/api/git/resolve-stage", {
      cwd: repo,
      paths: ["resolve-me.txt"],
      resolution: "ours",
    });
    expect(res.status).toBe(200);

    // The path is staged (no longer unmerged) — `git status --porcelain`
    // reports a plain staged-add for it, not a conflict code.
    const statusOut = await git(
      repo,
      "status",
      "--porcelain",
      "resolve-me.txt",
    );
    expect(statusOut.trim().startsWith("A ")).toBe(true);

    const rows = queryAudit("action = 'merge.resolve'");
    expect(rows.length).toBe(before + 1);
    const row = rows[rows.length - 1] as any;
    expect(row.decision).toBe("allow");
    const data = JSON.parse(row.data_json);
    expect(data.pathCount).toBe(1);
    expect(data.resolution).toBe("ours");
    // Never the file content.
    expect(JSON.stringify(data)).not.toContain("ours content");
  } finally {
    await git(
      repo,
      "rm",
      "--cached",
      "-f",
      "--ignore-unmatch",
      "--",
      "resolve-me.txt",
    );
    await rm(join(repo, "resolve-me.txt"), { force: true });
  }
});

test("resolve-stage denies (audits deny, 400) an invalid resolution mode", async () => {
  const before = queryAudit("action = 'merge.resolve'").length;
  const res = await post("/api/git/resolve-stage", {
    cwd: repo,
    paths: ["whatever.txt"],
    resolution: "banana",
  });
  expect(res.status).toBe(400);
  const rows = queryAudit("action = 'merge.resolve'");
  expect(rows.length).toBe(before + 1);
  const row = rows[rows.length - 1] as any;
  expect(row.decision).toBe("deny");
});

// ── Files and git panel must not damage files (upkeep R2, 2026-11-14) ──

function getJson(path: string) {
  return app.fetch(new Request(`http://deckterm.test${path}`));
}

test("diff refuses an option-shaped commit (--output would overwrite a file)", async () => {
  const victim = join(repo, "victim.txt");
  await writeFile(victim, "precious\n");
  for (const ref of [`--output=${victim}`, "--stat", "-p"]) {
    const res = await getJson(
      `/api/git/diff?cwd=${encodeURIComponent(repo)}&commit=${encodeURIComponent(ref)}`,
    );
    expect(res.status).toBe(400);
  }
  expect(await readFile(victim, "utf8")).toBe("precious\n");
  // A real revision still works.
  const ok = await getJson(
    `/api/git/diff?cwd=${encodeURIComponent(repo)}&commit=HEAD`,
  );
  expect(ok.status).toBe(200);
  await rm(victim, { force: true });
});

test("checkout refuses a dash-led branch (-f would discard uncommitted work)", async () => {
  await writeFile(join(repo, "a.txt"), "uncommitted edit\n");
  // "." and a file name are refused by git itself: the trailing `--` makes
  // the value a revision, never a path to restore.
  for (const branch of ["-f", "--force", "-B", ".", "a.txt"]) {
    const res = await post("/api/git/checkout", { cwd: repo, branch });
    expect(res.status).toBe(400);
  }
  expect(await readFile(join(repo, "a.txt"), "utf8")).toBe("uncommitted edit\n");
  await git(repo, "checkout", "--", "a.txt");
});

test("rename onto an existing name answers 409 and keeps both files", async () => {
  await writeFile(join(repo, "rename-src.txt"), "source\n");
  await writeFile(join(repo, "rename-dst.txt"), "existing\n");
  const res = await post("/api/files/rename", {
    from: join(repo, "rename-src.txt"),
    to: join(repo, "rename-dst.txt"),
  });
  expect(res.status).toBe(409);
  const body = (await res.json()) as any;
  expect(body.reason).toBe("exists");
  expect(body.error).toContain("already exists");
  expect(await readFile(join(repo, "rename-src.txt"), "utf8")).toBe("source\n");
  expect(await readFile(join(repo, "rename-dst.txt"), "utf8")).toBe(
    "existing\n",
  );
  await rm(join(repo, "rename-src.txt"), { force: true });
  await rm(join(repo, "rename-dst.txt"), { force: true });
});

test("editor save keeps a private file private and a script executable", async () => {
  const { chmod, stat } = await import("node:fs/promises");
  const secret = join(repo, "private.env");
  const script = join(repo, "tool.sh");
  await writeFile(secret, "A=1\n");
  await chmod(secret, 0o600);
  await writeFile(script, "#!/bin/sh\n");
  await chmod(script, 0o755);
  for (const [path, content] of [
    [secret, "A=2\n"],
    [script, "#!/bin/sh\necho hi\n"],
  ]) {
    const res = await app.fetch(
      new Request("http://deckterm.test/api/files/content", {
        method: "PUT",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ path, content }),
      }),
    );
    expect(res.status).toBe(200);
  }
  expect((await stat(secret)).mode & 0o777).toBe(0o600);
  expect((await stat(script)).mode & 0o777).toBe(0o755);
  await rm(secret, { force: true });
  await rm(script, { force: true });
});

test("the editor refuses to open a file that is not valid UTF-8", async () => {
  const latin1 = join(repo, "latin1.txt");
  // "Příliš" in Windows-1250: no NUL byte, not UTF-8.
  await writeFile(latin1, Buffer.from([0x50, 0xf8, 0xed, 0x6c, 0x69, 0x9a]));
  const res = await getJson(
    `/api/files/content?path=${encodeURIComponent(latin1)}`,
  );
  expect(res.status).toBe(415);
  expect(((await res.json()) as any).reason).toBe("not_utf8");
  // UTF-8 text (with a BOM) still opens.
  const utf8 = join(repo, "utf8.txt");
  await writeFile(utf8, "﻿Příliš žluťoučký\n");
  expect(
    (await getJson(`/api/files/content?path=${encodeURIComponent(utf8)}`))
      .status,
  ).toBe(200);
  await rm(latin1, { force: true });
  await rm(utf8, { force: true });
});

test("status returns raw names with non-ASCII characters and spaces, and stage works on them", async () => {
  const names = ["é.txt", "with space.txt"];
  for (const name of names) await writeFile(join(repo, name), "x\n");
  const res = await getJson(`/api/git/status?cwd=${encodeURIComponent(repo)}`);
  expect(res.status).toBe(200);
  const paths = (((await res.json()) as any).files as any[]).map((f) => f.path);
  for (const name of names) expect(paths).toContain(name);
  const staged = await post("/api/git/stage", { cwd: repo, paths: names });
  expect(staged.status).toBe(200);
  const after = (await git(repo, "diff", "--cached", "--name-only", "-z"))
    .split("\0")
    .filter(Boolean);
  for (const name of names) expect(after).toContain(name);
  await git(repo, "reset", "-q", "--", ...names);
  for (const name of names) await rm(join(repo, name), { force: true });
});

test("status keeps a rename's old and new path under -z", async () => {
  await git(repo, "mv", "a.txt", "renamed a.txt");
  const res = await getJson(`/api/git/status?cwd=${encodeURIComponent(repo)}`);
  const entry = (((await res.json()) as any).files as any[]).find(
    (f) => f.path === "renamed a.txt",
  );
  expect(entry).toBeTruthy();
  expect(entry.oldPath).toBe("a.txt");
  expect(entry.isRenamed).toBe(true);
  await git(repo, "mv", "renamed a.txt", "a.txt");
});

test("the untracked-file diff runs no repository fsmonitor hook", async () => {
  const marker = join(allowedRoot, "fsmonitor-ran");
  const hook = join(allowedRoot, "fsmonitor-hook.sh");
  await writeFile(hook, `#!/bin/sh\ntouch '${marker}'\nexit 1\n`);
  const { chmod } = await import("node:fs/promises");
  await chmod(hook, 0o755);
  await git(repo, "config", "core.fsmonitor", hook);
  try {
    await writeFile(join(repo, "untracked-hook.txt"), "new line\n");
    const res = await getJson(
      `/api/git/diff?cwd=${encodeURIComponent(repo)}&path=untracked-hook.txt`,
    );
    expect(res.status).toBe(200);
    expect(((await res.json()) as any).diff).toContain("+new line");
    expect(await Bun.file(marker).exists()).toBe(false);
  } finally {
    await git(repo, "config", "--unset", "core.fsmonitor");
    await rm(join(repo, "untracked-hook.txt"), { force: true });
    await rm(marker, { force: true });
  }
});

test("status leaves out a name that is not valid UTF-8 instead of a lossy path", async () => {
  const bad = Buffer.concat([
    Buffer.from(join(repo, "x-")),
    Buffer.from([0xff]),
    Buffer.from(".txt"),
  ]);
  const { writeFileSync, rmSync } = await import("node:fs");
  writeFileSync(bad, "x\n");
  await writeFile(join(repo, "plain-next.txt"), "y\n");
  try {
    const res = await getJson(`/api/git/status?cwd=${encodeURIComponent(repo)}`);
    const paths = (((await res.json()) as any).files as any[]).map(
      (f) => f.path,
    );
    expect(paths).toContain("plain-next.txt");
    expect(paths.some((p: string) => p.includes("\uFFFD"))).toBe(false);
  } finally {
    rmSync(bad, { force: true });
    await rm(join(repo, "plain-next.txt"), { force: true });
  }
});

test("discard handles names git would quote (space, non-ASCII) for untracked and tracked files", async () => {
  await writeFile(join(repo, "tracked space.txt"), "committed\n");
  await git(repo, "add", "tracked space.txt");
  await git(repo, "commit", "-m", "add tracked space");
  await writeFile(join(repo, "tracked space.txt"), "dirty\n");
  await writeFile(join(repo, "with space.txt"), "tmp\n");
  await writeFile(join(repo, "příloha.txt"), "tmp\n");
  const res = await post("/api/git/discard", {
    cwd: repo,
    paths: ["tracked space.txt", "with space.txt", "příloha.txt"],
    confirm: true,
  });
  expect(res.status).toBe(200);
  const data = (await res.json()) as any;
  expect(data.ok).toBe(true);
  expect(data.discarded.tracked).toEqual(["tracked space.txt"]);
  expect([...data.discarded.untracked].sort()).toEqual(
    ["příloha.txt", "with space.txt"].sort(),
  );
  expect(await Bun.file(join(repo, "with space.txt")).exists()).toBe(false);
  expect(await Bun.file(join(repo, "příloha.txt")).exists()).toBe(false);
  expect(await readFile(join(repo, "tracked space.txt"), "utf8")).toBe(
    "committed\n",
  );
});

test("log keeps a subject that contains | intact, with the right author and date", async () => {
  await git(repo, "commit", "--allow-empty", "-m", "init|pipe | more");
  const res = await getJson(
    `/api/git/log?cwd=${encodeURIComponent(repo)}&limit=1`,
  );
  expect(res.status).toBe(200);
  const data = (await res.json()) as any;
  expect(data.commits.length).toBe(1);
  const [commit] = data.commits;
  expect(commit.message).toBe("init|pipe | more");
  expect(commit.author).toBe("DeckTerm Test");
  expect(commit.date).toMatch(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}/);
  expect(commit.fullHash).toBe((await git(repo, "rev-parse", "HEAD")).trim());
  expect(commit.fullHash.startsWith(commit.hash)).toBe(true);
});

test("log with a negative limit does not return more than the default 50 commits", async () => {
  const total = Number((await git(repo, "rev-list", "--count", "HEAD")).trim());
  for (let i = total; i <= 55; i++) {
    await git(repo, "commit", "--allow-empty", "-q", "-m", `filler ${i}`);
  }
  expect(
    Number((await git(repo, "rev-list", "--count", "HEAD")).trim()),
  ).toBeGreaterThan(50);
  const res = await getJson(
    `/api/git/log?cwd=${encodeURIComponent(repo)}&limit=-5`,
  );
  expect(res.status).toBe(200);
  const data = (await res.json()) as any;
  expect(data.commits.length).toBeGreaterThan(0);
  expect(data.commits.length).toBeLessThanOrEqual(50);
});

// ── The Git panel in a subfolder of the repository ──
// The panel's folder follows the terminal or the Files window, so it can be a
// subfolder of the repository. `git status` prints every path from the
// repository's top folder wherever it runs, and the panel sends those same
// paths back to stage, unstage, discard and diff.

async function subfolderRepo(name: string): Promise<{ top: string; sub: string }> {
  const { mkdir } = await import("node:fs/promises");
  const top = join(allowedRoot, name);
  await git(allowedRoot, "init", "-b", "main", name);
  await git(top, "config", "user.email", "test@deckterm.local");
  await git(top, "config", "user.name", "DeckTerm Test");
  const sub = join(top, "sub");
  await mkdir(sub);
  await writeFile(join(sub, "a.txt"), "one\n");
  await writeFile(join(sub, "b.txt"), "keep\n");
  await git(top, "add", ".");
  await git(top, "commit", "-m", "initial");
  await writeFile(join(sub, "a.txt"), "two\n");
  await writeFile(join(sub, "b.txt"), "changed\n");
  await writeFile(join(sub, "new.txt"), "fresh\n");
  return { top, sub };
}

async function subfolderDiff(sub: string, path: string, staged = false) {
  const params = new URLSearchParams({ cwd: sub, path });
  if (staged) params.set("staged", "1");
  const res = await app.fetch(
    new Request(`http://deckterm.test/api/git/diff?${params.toString()}`),
  );
  expect(res.status).toBe(200);
  return ((await res.json()) as any).diff as string;
}

test("from a subfolder, stage and unstage take the paths status listed", async () => {
  const { top, sub } = await subfolderRepo("subfolder-stage");
  const status = await app.fetch(
    new Request(
      `http://deckterm.test/api/git/status?cwd=${encodeURIComponent(sub)}`,
    ),
  );
  expect(status.status).toBe(200);
  const statusData = (await status.json()) as any;
  const listed = statusData.files.map((f: any) => f.path);
  expect(listed.sort()).toEqual(["sub/a.txt", "sub/b.txt", "sub/new.txt"]);
  const staged = await post("/api/git/stage", {
    cwd: sub,
    paths: ["sub/a.txt"],
  });
  expect(staged.status).toBe(200);
  expect((await git(top, "diff", "--cached", "--name-only")).trim()).toBe(
    "sub/a.txt",
  );

  const unstaged = await post("/api/git/unstage", {
    cwd: sub,
    paths: ["sub/a.txt"],
  });
  expect(unstaged.status).toBe(200);
  expect((await git(top, "diff", "--cached", "--name-only")).trim()).toBe("");
});

test("from a subfolder, the diff shows the change of a path status listed", async () => {
  const { top, sub } = await subfolderRepo("subfolder-diff");
  expect(await subfolderDiff(sub, "sub/a.txt")).toContain("+two");
  // A new file that git does not track yet shows as a whole addition.
  expect(await subfolderDiff(sub, "sub/new.txt")).toContain("+fresh");
  await git(top, "add", "--", "sub/a.txt");
  expect(await subfolderDiff(sub, "sub/a.txt", true)).toContain("+two");
});

test("from a subfolder, discard restores and removes the paths status listed", async () => {
  const { sub } = await subfolderRepo("subfolder-discard");
  const res = await post("/api/git/discard", {
    cwd: sub,
    paths: ["sub/b.txt", "sub/new.txt"],
    confirm: true,
  });
  expect(res.status).toBe(200);
  expect(await readFile(join(sub, "b.txt"), "utf8")).toBe("keep\n");
  expect(await Bun.file(join(sub, "new.txt")).exists()).toBe(false);
  // The other change in the folder is left alone.
  expect(await readFile(join(sub, "a.txt"), "utf8")).toBe("two\n");
});

test("from a subfolder, status gives the top folder and says it lies inside the granted root", async () => {
  // The page joins status paths to `root` only when `rootInGrant` is not
  // false; the server's git calls use the same rule.
  const { top, sub } = await subfolderRepo("subfolder-root");
  const res = await app.fetch(
    new Request(
      `http://deckterm.test/api/git/status?cwd=${encodeURIComponent(sub)}`,
    ),
  );
  expect(res.status).toBe(200);
  const data = (await res.json()) as any;
  expect(data.root).toBe((await git(top, "rev-parse", "--show-toplevel")).trim());
  expect(data.rootInGrant).toBe(true);
});

test("from a subfolder, the resolve flow reads, writes and stages the file status listed", async () => {
  // The page's merge-conflict resolve joins the status path to the top folder,
  // writes the file through the file route (the same granted root as the
  // panel's subfolder) and stages it with the panel's own folder as cwd.
  const { mkdir } = await import("node:fs/promises");
  const { top, sub } = await subfolderRepo("subfolder-resolve");
  await mkdir(join(top, "other"));
  await writeFile(join(top, "other", "b.txt"), "conflicted\n");
  const abs = join(top, "other", "b.txt");
  const read = await app.fetch(
    new Request(
      `http://deckterm.test/api/files/content?path=${encodeURIComponent(abs)}`,
    ),
  );
  expect(read.status).toBe(200);
  const { mtimeMs } = (await read.json()) as any;
  const written = await app.fetch(
    new Request("http://deckterm.test/api/files/content", {
      method: "PUT",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ path: abs, content: "resolved\n", expectedMtimeMs: mtimeMs }),
    }),
  );
  expect(written.status).toBe(200);
  const staged = await post("/api/git/resolve-stage", {
    cwd: sub,
    paths: ["other/b.txt"],
    resolution: "ours",
  });
  expect(staged.status).toBe(200);
  expect((await git(top, "diff", "--cached", "--name-only")).trim()).toBe(
    "other/b.txt",
  );
  expect(await readFile(abs, "utf8")).toBe("resolved\n");
});

// When the top folder is known but cannot be used from here, every path call
// answers this refusal and starts no git.
const GIT_TOP_REFUSAL_MESSAGE =
  "This folder is inside a repository whose top folder cannot be used from here (it lies outside the folder you have access to, belongs to another repository, or the server's root helper is older than this release). Open the Git panel in the repository's top folder.";

async function expectTopRefusal(res: Response, error: string) {
  expect(res.status).toBe(409);
  expect(await res.json()).toEqual({
    error,
    reason: "git_top_unavailable",
    message: GIT_TOP_REFUSAL_MESSAGE,
  });
}

// A repository's own configuration can make git name a top folder that
// belongs to another repository: here /outer is a repository, and inside it
// /outer/p/.git has core.worktree=/outer. From /outer/p/sub git answers
// /outer as the top folder, but git started in /outer finds /outer/.git.
// The panel's calls must never act on that other repository.
test("from a subfolder, a top folder that belongs to another repository is refused and the outer repository is untouched", async () => {
  const { mkdir } = await import("node:fs/promises");
  const outer = join(allowedRoot, "nested-outer");
  await git(allowedRoot, "init", "-b", "main", "nested-outer");
  await git(outer, "config", "user.email", "test@deckterm.local");
  await git(outer, "config", "user.name", "DeckTerm Test");
  await git(outer, "init", "-b", "main", "p");
  await git(join(outer, "p"), "config", "core.worktree", outer);
  await git(join(outer, "p"), "config", "user.email", "test@deckterm.local");
  await git(join(outer, "p"), "config", "user.name", "DeckTerm Test");
  const sub = join(outer, "p", "sub");
  await mkdir(sub);
  await writeFile(join(outer, "f.txt"), "base\n");
  // Outer repository: committed, then a staged change.
  await git(outer, "add", "f.txt");
  await git(outer, "commit", "-m", "outer base");
  // Inner repository (work tree /outer): the same file name, also committed.
  await git(sub, "add", "--", join(outer, "f.txt"));
  await git(sub, "commit", "-m", "inner base");
  await writeFile(join(outer, "f.txt"), "staged\n");
  await git(outer, "add", "f.txt");
  await git(sub, "add", "--", join(outer, "f.txt"));
  await writeFile(join(outer, "f.txt"), "working\n");

  const outerState = async () => ({
    status: await git(outer, "status", "--porcelain"),
    staged: await git(outer, "diff", "--cached"),
    content: await readFile(join(outer, "f.txt"), "utf8"),
  });
  const before = await outerState();
  expect(before.status).toContain("MM f.txt");

  await expectTopRefusal(
    await post("/api/git/stage", { cwd: sub, paths: ["f.txt"] }),
    "Git add failed",
  );
  expect(await outerState()).toEqual(before);
  await expectTopRefusal(
    await post("/api/git/unstage", { cwd: sub, paths: ["f.txt"] }),
    "Git restore failed",
  );
  expect(await outerState()).toEqual(before);
  await expectTopRefusal(
    await post("/api/git/discard", { cwd: sub, paths: ["f.txt"], confirm: true }),
    "Git restore failed",
  );
  expect(await outerState()).toEqual(before);
});

// Pins what git 2.43 does: when core.worktree names a symbolic link inside
// the granted root that points outside it, `rev-parse --show-toplevel` prints
// the real folder outside, which the server refuses as a top folder. Whatever
// git answers, the panel's calls must change nothing outside the root.
test("from a subfolder, a work tree linked outside the granted root is refused and left alone", async () => {
  const { mkdir, readdir, symlink } = await import("node:fs/promises");
  const home = process.env.HOME || "/tmp";
  const outside = await mkdtemp(join(home, ".deckterm-gitactions-outside-"));
  try {
    const repo = join(allowedRoot, "linked-worktree");
    await git(allowedRoot, "init", "-b", "main", "linked-worktree");
    await git(repo, "config", "user.email", "test@deckterm.local");
    await git(repo, "config", "user.name", "DeckTerm Test");
    const link = join(allowedRoot, "linked-worktree-link");
    await symlink(outside, link);
    await git(repo, "config", "core.worktree", link);
    const sub = join(repo, "sub");
    await mkdir(sub);
    await writeFile(join(outside, "f.txt"), "base\n");
    await git(outside, "--git-dir", join(repo, ".git"), "add", "f.txt");
    await git(outside, "--git-dir", join(repo, ".git"), "commit", "-m", "base");
    await writeFile(join(outside, "f.txt"), "changed\n");
    await writeFile(join(outside, "new.txt"), "untracked\n");

    const outsideState = async () => ({
      listing: (await readdir(outside)).sort(),
      f: await readFile(join(outside, "f.txt"), "utf8"),
      fresh: await readFile(join(outside, "new.txt"), "utf8"),
    });
    const before = await outsideState();

    await expectTopRefusal(
      await post("/api/git/stage", { cwd: sub, paths: ["f.txt", "new.txt"] }),
      "Git add failed",
    );
    expect(await outsideState()).toEqual(before);
    await expectTopRefusal(
      await post("/api/git/discard", {
        cwd: sub,
        paths: ["f.txt", "new.txt"],
        confirm: true,
      }),
      "Git restore failed",
    );
    expect(await outsideState()).toEqual(before);
  } finally {
    await rm(outside, { recursive: true, force: true });
  }
});

test("status from a subfolder says the top folder is not used when it belongs to another repository", async () => {
  const { mkdir } = await import("node:fs/promises");
  const outer = join(allowedRoot, "nested-status-outer");
  await git(allowedRoot, "init", "-b", "main", "nested-status-outer");
  await git(outer, "init", "-b", "main", "p");
  await git(join(outer, "p"), "config", "core.worktree", outer);
  const sub = join(outer, "p", "sub");
  await mkdir(sub);
  const res = await app.fetch(
    new Request(
      `http://deckterm.test/api/git/status?cwd=${encodeURIComponent(sub)}`,
    ),
  );
  expect(res.status).toBe(200);
  const data = (await res.json()) as any;
  expect(data.root).toBe((await git(sub, "rev-parse", "--show-toplevel")).trim());
  expect(data.rootInGrant).toBe(false);
});

// The review's layout where the move to the top folder cannot be confirmed:
// /outer is a repository; /outer/p/.git has core.worktree=/outer and tracks
// both /outer/a.txt (status path a.txt) and /outer/p/sub/a.txt, both changed.
// Started in the panel's folder /outer/p/sub, git would read a.txt as
// p/sub/a.txt, the other file of the same name.
async function unusableTopRepo(name: string) {
  const { mkdir } = await import("node:fs/promises");
  const outer = join(allowedRoot, name);
  await git(allowedRoot, "init", "-b", "main", name);
  await git(outer, "init", "-b", "main", "p");
  const inner = join(outer, "p");
  await git(inner, "config", "core.worktree", outer);
  await git(inner, "config", "user.email", "test@deckterm.local");
  await git(inner, "config", "user.name", "DeckTerm Test");
  const sub = join(inner, "sub");
  await mkdir(sub);
  await writeFile(join(outer, "a.txt"), "top one\n");
  await writeFile(join(sub, "a.txt"), "sub one\n");
  await git(sub, "add", "--", join(outer, "a.txt"), join(sub, "a.txt"));
  await git(sub, "commit", "-m", "base");
  await writeFile(join(outer, "a.txt"), "top changed\n");
  await writeFile(join(sub, "a.txt"), "sub changed\n");
  const contents = async () => ({
    top: await readFile(join(outer, "a.txt"), "utf8"),
    sub: await readFile(join(sub, "a.txt"), "utf8"),
    index: await git(sub, "diff", "--cached", "--name-only"),
  });
  return { outer, sub, contents };
}

test("from a subfolder whose top folder cannot be used, discard of a.txt is refused and both files keep their changes", async () => {
  const { sub, contents } = await unusableTopRepo("unusable-top-discard");
  const before = await contents();
  expect(before).toEqual({ top: "top changed\n", sub: "sub changed\n", index: "" });
  await expectTopRefusal(
    await post("/api/git/discard", { cwd: sub, paths: ["a.txt"], confirm: true }),
    "Git restore failed",
  );
  expect(await contents()).toEqual(before);
});

test("from a subfolder whose top folder cannot be used, stage, unstage, the diff and the resolve's stage step are refused", async () => {
  const { sub, contents } = await unusableTopRepo("unusable-top-paths");
  const before = await contents();
  await expectTopRefusal(
    await post("/api/git/stage", { cwd: sub, paths: ["a.txt"] }),
    "Git add failed",
  );
  await expectTopRefusal(
    await post("/api/git/unstage", { cwd: sub, paths: ["a.txt"] }),
    "Git restore failed",
  );
  const diff = await app.fetch(
    new Request(
      `http://deckterm.test/api/git/diff?${new URLSearchParams({ cwd: sub, path: "a.txt" })}`,
    ),
  );
  await expectTopRefusal(diff, "Git diff failed");
  const auditBefore = queryAudit("action = 'merge.resolve'").length;
  await expectTopRefusal(
    await post("/api/git/resolve-stage", {
      cwd: sub,
      paths: ["a.txt"],
      resolution: "ours",
    }),
    "Git add failed",
  );
  const rows = queryAudit("action = 'merge.resolve'");
  expect(rows.length).toBe(auditBefore + 1);
  expect(rows[rows.length - 1]).toMatchObject({
    decision: "deny",
    reason: "git_top_unavailable",
  });
  expect(await contents()).toEqual(before);
  // Without a path the diff names every change from the top folder wherever
  // git starts, so it still answers.
  const whole = await app.fetch(
    new Request(
      `http://deckterm.test/api/git/diff?${new URLSearchParams({ cwd: sub })}`,
    ),
  );
  expect(whole.status).toBe(200);
  expect(((await whole.json()) as any).diff).toContain("+top changed");
});

test("from a folder that is not a repository, a path call still gets git's own error", async () => {
  const { mkdir } = await import("node:fs/promises");
  const plain = join(allowedRoot, "plain-folder-path-call");
  await mkdir(plain);
  const res = await post("/api/git/stage", { cwd: plain, paths: ["a.txt"] });
  expect(res.status).toBe(400);
  const data = (await res.json()) as any;
  expect(data.error).toBe("Git add failed");
  expect(data.message).toMatch(/not a git repository/i);
});

// A path call under a top-folder decision that cannot tell (here git is
// killed by a signal on every rev-parse, as runGit's time limit does) is
// refused with its own reason and runs no git write.
test("from a subfolder, a path call whose top-folder decision cannot tell is refused and runs no git write", async () => {
  const { chmod } = await import("node:fs/promises");
  const realGit = Bun.which("git");
  if (!realGit) throw new Error("git not found on PATH");
  const { top, sub } = await subfolderRepo("cannot-tell-top");
  const shimDir = await mkdtemp(join(allowedRoot, "killed-git-"));
  const log = join(shimDir, "calls.log");
  await writeFile(
    join(shimDir, "git"),
    [
      "#!/bin/sh",
      'for a in "$@"; do',
      '  if [ "$a" = "rev-parse" ]; then kill -TERM $$; fi',
      "done",
      `echo "$*" >> "${log}"`,
      `exec "${realGit}" "$@"`,
      "",
    ].join("\n"),
  );
  await chmod(join(shimDir, "git"), 0o755);
  // Before the shim: a status whose decision is known has no rootUnknown.
  const known = await app.fetch(
    new Request(
      `http://deckterm.test/api/git/status?cwd=${encodeURIComponent(sub)}`,
    ),
  );
  expect(known.status).toBe(200);
  const knownData = (await known.json()) as any;
  expect(knownData.rootInGrant).toBe(true);
  expect("rootUnknown" in knownData).toBe(false);
  const savedPath = process.env.PATH;
  process.env.PATH = `${shimDir}:${savedPath}`;
  try {
    const expectUnknown = async (res: Response, error: string) => {
      expect(res.status).toBe(503);
      expect(await res.json()).toEqual({
        error,
        reason: "git_top_unknown",
        message: GIT_TOP_UNKNOWN_MESSAGE,
      });
    };
    await expectUnknown(
      await post("/api/git/stage", { cwd: sub, paths: ["sub/a.txt"] }),
      "Git add failed",
    );
    await expectUnknown(
      await post("/api/git/unstage", { cwd: sub, paths: ["sub/a.txt"] }),
      "Git restore failed",
    );
    await expectUnknown(
      await post("/api/git/discard", {
        cwd: sub,
        paths: ["sub/a.txt"],
        confirm: true,
      }),
      "Git restore failed",
    );
    await expectUnknown(
      await app.fetch(
        new Request(
          `http://deckterm.test/api/git/diff?${new URLSearchParams({ cwd: sub, path: "sub/a.txt" })}`,
        ),
      ),
      "Git diff failed",
    );
    const auditBefore = queryAudit("action = 'merge.resolve'").length;
    await expectUnknown(
      await post("/api/git/resolve-stage", {
        cwd: sub,
        paths: ["sub/a.txt"],
        resolution: "ours",
      }),
      "Git add failed",
    );
    const rows = queryAudit("action = 'merge.resolve'");
    expect(rows.length).toBe(auditBefore + 1);
    expect(rows[rows.length - 1]).toMatchObject({
      decision: "deny",
      reason: "git_top_unknown",
    });
    // The read-only status still answers, with no top folder to join to.
    const status = await app.fetch(
      new Request(
        `http://deckterm.test/api/git/status?cwd=${encodeURIComponent(sub)}`,
      ),
    );
    expect(status.status).toBe(200);
    expect(await status.json()).toMatchObject({
      root: null,
      rootInGrant: false,
      rootUnknown: true,
    });
  } finally {
    process.env.PATH = savedPath;
  }
  // No git write ran: the shim saw no add, restore or clean, and the files
  // and the index are as subfolderRepo() left them.
  const calls = await readFile(log, "utf8").catch(() => "");
  expect(calls).not.toMatch(/(^|\s)(add|restore|clean)(\s|$)/m);
  expect((await git(top, "diff", "--cached", "--name-only")).trim()).toBe("");
  expect(await readFile(join(sub, "a.txt"), "utf8")).toBe("two\n");
  expect(await readFile(join(sub, "new.txt"), "utf8")).toBe("fresh\n");
  await rm(shimDir, { recursive: true, force: true });
});

// The confirming call at the top folder decides the move too: killed there
// (git answered the first call in the subfolder), the path call cannot tell
// and is refused the same way.
test("from a subfolder, a confirming call killed at the top folder is refused as cannot tell and runs no git write", async () => {
  const { chmod, realpath } = await import("node:fs/promises");
  const realGit = Bun.which("git");
  if (!realGit) throw new Error("git not found on PATH");
  const { top, sub } = await subfolderRepo("cannot-tell-confirm");
  const realTop = await realpath(top);
  const shimDir = await mkdtemp(join(allowedRoot, "killed-confirm-git-"));
  const log = join(shimDir, "calls.log");
  await writeFile(
    join(shimDir, "git"),
    [
      "#!/bin/sh",
      'for a in "$@"; do',
      `  if [ "$a" = "rev-parse" ] && [ "$(pwd -P)" = "${realTop}" ]; then kill -TERM $$; fi`,
      "done",
      `echo "$*" >> "${log}"`,
      `exec "${realGit}" "$@"`,
      "",
    ].join("\n"),
  );
  await chmod(join(shimDir, "git"), 0o755);
  const savedPath = process.env.PATH;
  process.env.PATH = `${shimDir}:${savedPath}`;
  try {
    const res = await post("/api/git/stage", { cwd: sub, paths: ["sub/a.txt"] });
    expect(res.status).toBe(503);
    expect(await res.json()).toEqual({
      error: "Git add failed",
      reason: "git_top_unknown",
      message: GIT_TOP_UNKNOWN_MESSAGE,
    });
    const status = await app.fetch(
      new Request(
        `http://deckterm.test/api/git/status?cwd=${encodeURIComponent(sub)}`,
      ),
    );
    expect(status.status).toBe(200);
    expect(await status.json()).toMatchObject({
      root: null,
      rootInGrant: false,
      rootUnknown: true,
    });
  } finally {
    process.env.PATH = savedPath;
  }
  const calls = await readFile(log, "utf8").catch(() => "");
  // The first rev-parse ran in the subfolder and reached git; no write did.
  expect(calls).toMatch(/rev-parse/);
  expect(calls).not.toMatch(/(^|\s)(add|restore|clean)(\s|$)/m);
  expect((await git(top, "diff", "--cached", "--name-only")).trim()).toBe("");
  await rm(shimDir, { recursive: true, force: true });
});

// ── Branches: "not a repository" is an answer of its own ──────────────────
//
// The command palette keeps a "not a repository" answer for a short time,
// like a good one, and asks again after a failure, so the branches route
// must tell the three apart without changing what a repository gets.

test("branches answers a folder that is not a repository with its own reason, and a repository as before", async () => {
  const { mkdir } = await import("node:fs/promises");
  const nonRepo = join(allowedRoot, "not-a-repository-branches");
  await mkdir(nonRepo, { recursive: true });
  const res = await app.fetch(
    new Request(
      `http://deckterm.test/api/git/branches?cwd=${encodeURIComponent(nonRepo)}`,
    ),
  );
  expect(res.status).toBe(200);
  expect(await res.json()).toMatchObject({
    reason: "not_a_repository",
    isRepository: false,
  });

  const ok = await app.fetch(
    new Request(
      `http://deckterm.test/api/git/branches?cwd=${encodeURIComponent(repo)}`,
    ),
  );
  expect(ok.status).toBe(200);
  const body = (await ok.json()) as Record<string, unknown>;
  expect(Object.keys(body).sort()).toEqual(["branches", "cwd"]);
  expect(body.branches).toContain("main");
  expect(body.cwd).toBe(repo);

  // A folder outside every allowed root stays a failure, without that reason.
  const denied = await app.fetch(
    new Request(`http://deckterm.test/api/git/branches?cwd=${encodeURIComponent("/")}`),
  );
  expect(denied.ok).toBe(false);
  expect(((await denied.json()) as any).reason).not.toBe("not_a_repository");
});

test("branches answers any other git failure as a failure, not as an empty repository", async () => {
  // A `git` shim earlier on PATH fails `git branch` the way a refused
  // repository does; every other git call goes to the real git.
  const { chmod } = await import("node:fs/promises");
  const realGit = Bun.which("git");
  if (!realGit) throw new Error("git not found on PATH");
  const shimDir = await mkdtemp(join(allowedRoot, "failing-git-"));
  await writeFile(
    join(shimDir, "git"),
    [
      "#!/bin/sh",
      'for arg in "$@"; do',
      '  if [ "$arg" = "branch" ]; then',
      "    echo \"fatal: detected dubious ownership in repository\" >&2",
      "    exit 128",
      "  fi",
      "done",
      `exec "${realGit}" "$@"`,
      "",
    ].join("\n"),
  );
  await chmod(join(shimDir, "git"), 0o755);
  const savedPath = process.env.PATH;
  process.env.PATH = `${shimDir}:${savedPath}`;
  try {
    const res = await app.fetch(
      new Request(
        `http://deckterm.test/api/git/branches?cwd=${encodeURIComponent(repo)}`,
      ),
    );
    expect(res.status).toBe(400);
    const body = (await res.json()) as Record<string, unknown>;
    expect(body.error).toBe("Git branch failed");
    expect(String(body.message)).toContain("dubious ownership");
    expect(body.reason).not.toBe("not_a_repository");
    expect(body.branches).toBeUndefined();
  } finally {
    process.env.PATH = savedPath;
    await rm(shimDir, { recursive: true, force: true });
  }
});

// ── The file history from a subfolder ──
// The page names a file for its history as git status does: from the
// repository's top folder. The history therefore starts where the panel's
// path calls start (the same decision), and a revision is read from the top
// folder by git itself (`<commit>:<path>`).

async function historyRepo(name: string) {
  const { mkdir } = await import("node:fs/promises");
  const top = join(allowedRoot, name);
  await git(allowedRoot, "init", "-b", "main", name);
  await git(top, "config", "user.email", "test@deckterm.local");
  await git(top, "config", "user.name", "DeckTerm Test");
  const sub = join(top, "sub");
  await mkdir(sub);
  await mkdir(join(top, "other"));
  // a.txt at the top folder and a file of the same name in the subfolder.
  await writeFile(join(top, "a.txt"), "top one\n");
  await writeFile(join(sub, "a.txt"), "sub one\n");
  await writeFile(join(top, "other", "b.txt"), "other one\n");
  await git(top, "add", ".");
  await git(top, "commit", "-m", "add files");
  const commitOf = async (path: string, text: string, message: string) => {
    await writeFile(join(top, path), text);
    await git(top, "add", "--", path);
    await git(top, "commit", "-m", message);
    return (await git(top, "rev-parse", "HEAD")).trim();
  };
  const topA = await commitOf("a.txt", "top two\n", "top a only");
  const subA = await commitOf("sub/a.txt", "sub two\n", "sub a only");
  const otherB = await commitOf("other/b.txt", "other two\n", "other b only");
  return { top, sub, topA, subA, otherB };
}

async function historyOf(cwd: string, path: string) {
  const res = await app.fetch(
    new Request(
      `http://deckterm.test/api/git/log?${new URLSearchParams({ cwd, path })}`,
    ),
  );
  expect(res.status).toBe(200);
  return ((await res.json()) as any).commits.map((c: any) => c.message);
}

async function revisionOf(cwd: string, commit: string, path: string) {
  const res = await app.fetch(
    new Request(
      `http://deckterm.test/api/git/show?${new URLSearchParams({ cwd, commit, path })}`,
    ),
  );
  expect(res.status).toBe(200);
  return ((await res.json()) as any).content;
}

test("from a subfolder, the file history lists the commits of the file git means", async () => {
  const { sub } = await historyRepo("subfolder-history");
  // The subfolder's own file, named from the top folder.
  expect(await historyOf(sub, "sub/a.txt")).toEqual(["sub a only", "add files"]);
  // The top folder's file of the same name, not the subfolder's.
  expect(await historyOf(sub, "a.txt")).toEqual(["top a only", "add files"]);
  // A file in another folder.
  expect(await historyOf(sub, "other/b.txt")).toEqual(["other b only", "add files"]);
});

test("from a subfolder, a revision of the file history reads the file git means", async () => {
  const { sub, topA, subA, otherB } = await historyRepo("subfolder-revision");
  expect(await revisionOf(sub, subA, "sub/a.txt")).toBe("sub two\n");
  expect(await revisionOf(sub, topA, "a.txt")).toBe("top two\n");
  expect(await revisionOf(sub, otherB, "other/b.txt")).toBe("other two\n");
});

test("from a subfolder whose top folder cannot be used, the file history is refused with the reason", async () => {
  const { sub } = await unusableTopRepo("unusable-top-history");
  await expectTopRefusal(
    await app.fetch(
      new Request(
        `http://deckterm.test/api/git/log?${new URLSearchParams({ cwd: sub, path: "a.txt" })}`,
      ),
    ),
    "Git log failed",
  );
  // The history of the whole repository is the same wherever git starts.
  const whole = await app.fetch(
    new Request(
      `http://deckterm.test/api/git/log?${new URLSearchParams({ cwd: sub })}`,
    ),
  );
  expect(whole.status).toBe(200);
  expect(((await whole.json()) as any).commits.length).toBeGreaterThan(0);
});

// ── Review of tree K ─────────────────────────────────────────────────────────

// A `git` shim earlier on PATH that records every call and passes it to the
// real git, or answers some calls itself (`intercept`: lines of shell).
async function gitShim(name: string, intercept: string[] = []) {
  const { chmod } = await import("node:fs/promises");
  const realGit = Bun.which("git");
  if (!realGit) throw new Error("git not found on PATH");
  const dir = await mkdtemp(join(allowedRoot, name));
  const log = join(dir, "calls.log");
  await writeFile(
    join(dir, "git"),
    [
      "#!/bin/sh",
      'echo "$*" >> "' + log + '"',
      ...intercept,
      'exec "' + realGit + '" "$@"',
      "",
    ].join("\n"),
  );
  await chmod(join(dir, "git"), 0o755);
  const withShim = async <T>(fn: () => Promise<T>): Promise<T> => {
    const savedPath = process.env.PATH;
    process.env.PATH = dir + ":" + savedPath;
    try {
      return await fn();
    } finally {
      process.env.PATH = savedPath;
    }
  };
  const calls = async () => await readFile(log, "utf8").catch(() => "");
  return { dir, withShim, calls };
}

function getGit(path: string, params: Record<string, string>) {
  return app.fetch(
    new Request("http://deckterm.test" + path + "?" + new URLSearchParams(params)),
  );
}

// Item 1: git answers 128 for every fatal error. A configuration file it
// cannot read is such an error, not "there is no repository": the path calls
// are refused as "cannot tell" and git is never started in the subfolder.
test("from a subfolder of a repository whose configuration git cannot read, a path call is refused and runs no git write", async () => {
  const { top, sub } = await subfolderRepo("broken-config-top");
  const configPath = join(top, ".git", "config");
  const config = await readFile(configPath, "utf8");
  const shim = await gitShim("broken-config-git-");
  await writeFile(configPath, config + "[core\n");
  try {
    const expectUnknown = async (res: Response, error: string) => {
      expect(res.status).toBe(503);
      expect(await res.json()).toEqual({
        error,
        reason: "git_top_unknown",
        message: GIT_TOP_UNKNOWN_MESSAGE,
      });
    };
    await shim.withShim(async () => {
      await expectUnknown(
        await post("/api/git/stage", { cwd: sub, paths: ["sub/a.txt"] }),
        "Git add failed",
      );
      await expectUnknown(
        await post("/api/git/unstage", { cwd: sub, paths: ["sub/a.txt"] }),
        "Git restore failed",
      );
      await expectUnknown(
        await post("/api/git/discard", {
          cwd: sub,
          paths: ["sub/a.txt"],
          confirm: true,
        }),
        "Git restore failed",
      );
      await expectUnknown(
        await post("/api/git/resolve-stage", {
          cwd: sub,
          paths: ["sub/a.txt"],
          resolution: "ours",
        }),
        "Git add failed",
      );
      await expectUnknown(
        await getGit("/api/git/diff", { cwd: sub, path: "sub/a.txt" }),
        "Git diff failed",
      );
      await expectUnknown(
        await getGit("/api/git/log", { cwd: sub, path: "sub/a.txt" }),
        "Git log failed",
      );
    });
  } finally {
    await writeFile(configPath, config);
  }
  const calls = await shim.calls();
  // git was asked where the top folder is, and nothing else ran.
  expect(calls).toMatch(/rev-parse/);
  expect(calls).not.toMatch(/(^|\s)(add|restore|clean|status|diff|log)(\s|$)/m);
  expect((await git(top, "diff", "--cached", "--name-only")).trim()).toBe("");
  expect(await readFile(join(sub, "a.txt"), "utf8")).toBe("two\n");
  expect(await readFile(join(sub, "new.txt"), "utf8")).toBe("fresh\n");
  await rm(shim.dir, { recursive: true, force: true });
});

// Item 2: a path call carries the top folder the page's status named
// (gitTop). A repository made in the subfolder between the status and the
// click makes the fresh decision name another top folder: refused, nothing
// written. Without the field the call behaves as before.
test("a path call names the top folder its status showed; a repository made in the subfolder since is refused and nothing is written", async () => {
  const { mkdir } = await import("node:fs/promises");
  const top = join(allowedRoot, "top-changed");
  await git(allowedRoot, "init", "-b", "main", "top-changed");
  await git(top, "config", "user.email", "test@deckterm.local");
  await git(top, "config", "user.name", "DeckTerm Test");
  const sub = join(top, "sub");
  await mkdir(sub);
  await writeFile(join(top, "a.txt"), "top one\n");
  await writeFile(join(sub, "a.txt"), "sub one\n");
  await git(top, "add", ".");
  await git(top, "commit", "-m", "base");
  await writeFile(join(top, "a.txt"), "top changed\n");
  await writeFile(join(sub, "a.txt"), "sub changed\n");

  const status = (await (
    await getGit("/api/git/status", { cwd: sub })
  ).json()) as any;
  expect(status.rootInGrant).toBe(true);
  expect(status.files.map((f: any) => f.path).sort()).toEqual([
    "a.txt",
    "sub/a.txt",
  ]);
  const seen = status.root as string;

  // Somebody makes a repository in the subfolder.
  await git(sub, "init", "-b", "main");
  const state = async () => ({
    subIndex: (await git(sub, "ls-files", "--stage")).trim(),
    topIndex: (await git(top, "diff", "--cached", "--name-only")).trim(),
    top: await readFile(join(top, "a.txt"), "utf8"),
    sub: await readFile(join(sub, "a.txt"), "utf8"),
  });
  const before = await state();
  expect(before).toEqual({
    subIndex: "",
    topIndex: "",
    top: "top changed\n",
    sub: "sub changed\n",
  });
  const expectChanged = async (res: Response, error: string) => {
    expect(res.status).toBe(409);
    expect(await res.json()).toEqual({
      error,
      reason: "git_top_changed",
      message: GIT_TOP_CHANGED_MESSAGE,
    });
  };
  await expectChanged(
    await post("/api/git/stage", { cwd: sub, paths: ["a.txt"], gitTop: seen }),
    "Git add failed",
  );
  await expectChanged(
    await post("/api/git/unstage", { cwd: sub, paths: ["a.txt"], gitTop: seen }),
    "Git restore failed",
  );
  await expectChanged(
    await post("/api/git/discard", {
      cwd: sub,
      paths: ["a.txt"],
      confirm: true,
      gitTop: seen,
    }),
    "Git restore failed",
  );
  const auditBefore = queryAudit("action = 'merge.resolve'").length;
  await expectChanged(
    await post("/api/git/resolve-stage", {
      cwd: sub,
      paths: ["a.txt"],
      resolution: "ours",
      gitTop: seen,
    }),
    "Git add failed",
  );
  const rows = queryAudit("action = 'merge.resolve'");
  expect(rows.length).toBe(auditBefore + 1);
  expect(rows[rows.length - 1]).toMatchObject({
    decision: "deny",
    reason: "git_top_changed",
  });
  await expectChanged(
    await getGit("/api/git/diff", { cwd: sub, path: "a.txt", gitTop: seen }),
    "Git diff failed",
  );
  await expectChanged(
    await getGit("/api/git/log", { cwd: sub, path: "a.txt", gitTop: seen }),
    "Git log failed",
  );
  expect(await state()).toEqual(before);

  // A field that is not a string is refused before git starts.
  const bad = await post("/api/git/stage", { cwd: sub, paths: ["a.txt"], gitTop: 42 });
  expect(bad.status).toBe(400);
  expect(await state()).toEqual(before);

  // The field equal to the top folder a fresh status names: allowed.
  const fresh = (await (
    await getGit("/api/git/status", { cwd: sub })
  ).json()) as any;
  expect(fresh.root).not.toBe(seen);
  const allowed = await post("/api/git/stage", {
    cwd: sub,
    paths: ["a.txt"],
    gitTop: fresh.root,
  });
  expect(allowed.status).toBe(200);
  expect((await state()).subIndex).toMatch(/\ta\.txt$/);

  // Without the field the call behaves as before (the fresh decision).
  await writeFile(join(sub, "b.txt"), "bee\n");
  const absent = await post("/api/git/stage", { cwd: sub, paths: ["b.txt"] });
  expect(absent.status).toBe(200);
  expect((await state()).subIndex).toMatch(/\tb\.txt$/m);
  expect((await state()).topIndex).toBe("");
});

// Item 3: a top folder answer that cannot be read (a name with a line break)
// gives neither a start folder nor a top folder: the status says rootUnknown,
// so the page does not join status paths onto the panel's folder.
test("a status whose top folder answer cannot be read says rootUnknown", async () => {
  const { sub } = await subfolderRepo("unreadable-top-answer");
  const shim = await gitShim("unreadable-top-git-", [
    'for a in "$@"; do',
    '  if [ "$a" = "rev-parse" ]; then',
    "    printf 'true\\n/top\\nwith a break\\nsub/\\n/top/.git\\n'",
    "    exit 0",
    "  fi",
    "done",
  ]);
  try {
    const res = await shim.withShim(async () =>
      await getGit("/api/git/status", { cwd: sub }),
    );
    expect(res.status).toBe(200);
    const data = (await res.json()) as any;
    expect(data.files.length).toBeGreaterThan(0);
    expect(data).toMatchObject({
      root: null,
      rootInGrant: false,
      rootUnknown: true,
    });
  } finally {
    await rm(shim.dir, { recursive: true, force: true });
  }
  // A folder that is not a repository keeps its own answer (no rootUnknown).
  const { mkdir } = await import("node:fs/promises");
  const plain = join(allowedRoot, "plain-folder-root-unknown");
  await mkdir(plain);
  const plainRes = await getGit("/api/git/status", { cwd: plain });
  const plainData = (await plainRes.json()) as any;
  expect(plainData.isRepository).toBe(false);
  expect("rootUnknown" in plainData).toBe(false);
});

// Item 6: "not a repository" is read at its place in git's message, not as
// words anywhere: a folder whose name holds them, inside another message,
// is that other failure.
test("'not a git repository' inside a path of another git message is not taken for a folder that is not a repository", async () => {
  const dubious =
    "fatal: detected dubious ownership in repository at '/srv/not a git repository'";
  const shim = await gitShim("words-in-path-git-", [
    'for a in "$@"; do',
    '  if [ "$a" = "branch" ] || [ "$a" = "status" ]; then',
    '    echo "' + dubious + '" >&2',
    "    exit 128",
    "  fi",
    "done",
  ]);
  try {
    await shim.withShim(async () => {
      const branches = await getGit("/api/git/branches", { cwd: repo });
      expect(branches.status).toBe(400);
      const b = (await branches.json()) as any;
      expect(b.error).toBe("Git branch failed");
      expect(b.reason).not.toBe("not_a_repository");
      const status = await getGit("/api/git/status", { cwd: repo });
      expect(status.status).toBe(502);
      expect(((await status.json()) as any).isRepository).toBeUndefined();
    });
  } finally {
    await rm(shim.dir, { recursive: true, force: true });
  }
  expect(classifyGitStatusFailure(128, dubious + "\n").status).toBe(502);
  expect(
    classifyGitStatusFailure(
      128,
      "fatal: not a git repository (or any of the parent directories): .git\n",
    ).status,
  ).toBe(200);
});

// ── Slow answers (docs/plans/2026-12-16-slow-answers.md) ──
// A listed route asks the Bun server (app.fetch's second argument) for its
// longer limit, and only after its checks; a refused request and a route not
// listed ask for nothing.

function timeoutSpy() {
  const calls: Array<[Request, number]> = [];
  return { calls, timeout: (request: Request, seconds: number) => void calls.push([request, seconds]) };
}

const fetchWithServer = (request: Request, server: unknown) =>
  (app.fetch as (req: Request, env: unknown) => Response | Promise<Response>)(request, server);

test("a git panel read gets its longer limit after its checks pass", async () => {
  const server = timeoutSpy();
  const request = new Request(
    `http://deckterm.test/api/git/status?cwd=${encodeURIComponent(repo)}`,
  );
  const res = await fetchWithServer(request, server);
  expect(res.status).toBe(200);
  expect(server.calls).toEqual([[request, 41]]);
});

test("a refused git read gets no longer limit", async () => {
  const server = timeoutSpy();
  const res = await fetchWithServer(
    new Request("http://deckterm.test/api/git/status?cwd=%2Fetc"),
    server,
  );
  expect(res.status).toBe(403);
  expect(server.calls).toEqual([]);
});

test("a route not listed keeps Bun's own limit", async () => {
  const server = timeoutSpy();
  const res = await fetchWithServer(
    new Request("http://deckterm.test/api/git/fetch", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ cwd: repo }),
    }),
    server,
  );
  expect(res.status).toBe(200);
  expect(server.calls).toEqual([]);
});

// ── Network git's real bound (docs/plans/2026-12-16-slow-answers.md) ──
// A remote that accepts the connection and never answers: before, git got
// SIGTERM at its limit but git-remote-http kept git's stderr open, so the
// route never answered and the helper processes stayed.

function silentRemote() {
  const sockets: Array<{ end(): void }> = [];
  const listener = Bun.listen({
    hostname: "127.0.0.1",
    port: 0,
    socket: { open: (socket) => void sockets.push(socket), data() {} },
  });
  return {
    url: `http://127.0.0.1:${listener.port}/silent.git`,
    stop() {
      for (const socket of sockets) socket.end();
      listener.stop(true);
    },
  };
}

// A process group exists while any of its members does (zombies included,
// until they are reaped), so this asks the kernel, never a list of names.
function groupAlive(pgid: number): boolean {
  try {
    process.kill(-pgid, 0);
    return true;
  } catch (err) {
    return (err as { code?: string }).code !== "ESRCH";
  }
}

async function groupGoneWithin(pgid: number, ms: number): Promise<boolean> {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    if (!groupAlive(pgid)) return true;
    await Bun.sleep(25);
  }
  return !groupAlive(pgid);
}

test("a fetch from a remote that never answers ends soon after its limit and leaves no process", async () => {
  const remote = silentRemote();
  await git(allowedRoot, "init", "-q", "-b", "main", "silent");
  const silentRepo = join(allowedRoot, "silent");
  await git(silentRepo, "remote", "add", "origin", remote.url);
  const groups: number[] = [];
  setGitCallSeamsForTests({ networkTimeoutMs: 800, onGitGroup: (pgid) => groups.push(pgid) });
  try {
    const started = performance.now();
    const res = await post("/api/git/fetch", { cwd: silentRepo });
    const elapsed = performance.now() - started;
    // The answer the route always gave a failed fetch.
    expect(res.status).toBe(400);
    const answer = (await res.json()) as any;
    expect(answer.error).toBe("Git fetch failed");
    // git wrote nothing; the message says why the call ended.
    expect(answer.message).toContain("did not finish within");
    // Limit 0.8 s, then at most 1 s to SIGKILL and 1 s for the pipes; the
    // rest is room for a loaded host (the whole gate runs at once).
    expect(elapsed).toBeLessThan(8_000);
    expect(groups.length).toBeGreaterThan(0);
    for (const pgid of groups) expect(await groupGoneWithin(pgid, 3_000)).toBe(true);
  } finally {
    setGitCallSeamsForTests({ networkTimeoutMs: 30_000 });
    remote.stop();
  }
}, 20_000);

test("a folder that goes away between the path check and the git call is a failed git call, not a server error", async () => {
  await git(allowedRoot, "init", "-q", "-b", "main", "vanishing");
  const vanishing = join(allowedRoot, "vanishing");
  let starts = 0;
  // The stand-in removes the folder right before each real start: the route's
  // check of the path has passed, and Bun.spawn finds no folder to start in.
  setGitCallSeamsForTests({
    networkTimeoutMs: 30_000,
    spawn: (argv, options) => {
      starts++;
      rmSync(vanishing, { recursive: true, force: true });
      return Bun.spawn(argv, options as any) as any;
    },
  });
  try {
    const res = await app.fetch(
      new Request(`http://deckterm.test/api/git/stash?cwd=${encodeURIComponent(vanishing)}`),
    );
    expect(await res.json()).toEqual({
      error: "Git stash failed",
      message: "git was not run: the folder no longer exists",
    });
    expect(res.status).toBe(400);
    expect(starts).toBeGreaterThan(0);
  } finally {
    setGitCallSeamsForTests({ networkTimeoutMs: 30_000 });
  }
});

test("a git call that cannot start although its folder is there is still a server error", async () => {
  let starts = 0;
  setGitCallSeamsForTests({
    networkTimeoutMs: 30_000,
    spawn: () => {
      starts++;
      throw new Error("no start, for another reason");
    },
  });
  try {
    const res = await app.fetch(
      new Request(`http://deckterm.test/api/git/stash?cwd=${encodeURIComponent(repo)}`),
    );
    expect(res.status).toBe(500);
    expect(starts).toBeGreaterThan(0);
  } finally {
    setGitCallSeamsForTests({ networkTimeoutMs: 30_000 });
  }
  // And with the seam taken out the same call answers.
  const after = await app.fetch(
    new Request(`http://deckterm.test/api/git/stash?cwd=${encodeURIComponent(repo)}`),
  );
  expect(after.status).toBe(200);
});

test("a command that cannot start throws a CommandStartError with Bun's error as its cause", async () => {
  const missing = join(allowedRoot, "no-such-folder");
  const error = await runCommandGroup(["git", "--version"], { cwd: missing, timeoutMs: 5_000 }).then(
    () => null,
    (e: unknown) => e,
  );
  expect(error).toBeInstanceOf(CommandStartError);
  expect(((error as Error).cause as { code?: string }).code).toBe("ENOENT");
  expect((error as Error).message).toContain("ENOENT");
  const standInError = new Error("the stand-in does not start");
  const viaStandIn = await runCommandGroup(["git", "never-runs"], {
    timeoutMs: 5_000,
    spawn: () => {
      throw standInError;
    },
  }).then(
    () => null,
    (e: unknown) => e,
  );
  expect(viaStandIn).toBeInstanceOf(CommandStartError);
  expect((viaStandIn as Error).cause).toBe(standInError);
});

test("a git call that ends in time is read exactly as before", async () => {
  // A byte order mark, a non-ASCII letter, stderr and an exit code.
  const script = "printf '\\357\\273\\277caf\\303\\251'; printf 'warn' >&2; exit 3";
  const before = Bun.spawn(["sh", "-c", script], { stdout: "pipe", stderr: "pipe" });
  const [stdout, stderr, code] = await Promise.all([
    new Response(before.stdout).text(),
    new Response(before.stderr).text(),
    before.exited,
  ]);
  const now = await runCommandGroup(["sh", "-c", script], { timeoutMs: 10_000 });
  expect(stdout).toBe("café");
  expect(now).toMatchObject({ code, stdout, stderr, timedOut: false });
  expect(code).toBe(3);
});

test("at its limit the whole group ends, also a child that ignores SIGTERM and holds the pipes", async () => {
  let pgid = 0;
  let aliveAtStart = false;
  const started = performance.now();
  const res = await runCommandGroup(
    ["sh", "-c", "trap 'exit 0' TERM; (trap '' TERM; exec sleep 60) & wait"],
    {
      timeoutMs: 500,
      graceMs: 300,
      drainMs: 300,
      onStart: (id) => {
        pgid = id;
        aliveAtStart = groupAlive(id);
      },
    },
  );
  const elapsed = performance.now() - started;
  expect(aliveAtStart).toBe(true);
  expect(res.timedOut).toBe(true);
  expect(res.pgid).toBe(pgid);
  // 0.5 + 0.3 + 0.3 s, with room for a loaded host.
  expect(elapsed).toBeLessThan(6_000);
  expect(await groupGoneWithin(pgid, 3_000)).toBe(true);
}, 20_000);

// ── runCommandGroup after the review (second slice, fix round) ──

// A stand-in for a spawned process, for the cases a real one cannot show.
// Its pid is that of a real `sleep` of this test in a group of its own, so a
// signal sent to "its" group reaches nothing else.
function standIn(opts: {
  pid: number;
  exited: Promise<number>;
  stdout?: ReadableStream<Uint8Array>;
  stderr?: ReadableStream<Uint8Array>;
}) {
  const ended = () => new ReadableStream<Uint8Array>({ start: (c) => c.close() });
  return () => ({
    pid: opts.pid,
    exited: opts.exited,
    exitCode: null,
    stdout: opts.stdout ?? ended(),
    stderr: opts.stderr ?? ended(),
  });
}

function ownSleep() {
  return Bun.spawn(["sleep", "60"], { detached: true, stdout: "ignore", stderr: "ignore" });
}

test("after the last limit the call answers at once, even when its leader is never reaped", async () => {
  const sleeper = ownSleep();
  try {
    const never = new Promise<number>(() => {});
    const held = () => new ReadableStream<Uint8Array>({ start() {} });
    const started = performance.now();
    const res = await runCommandGroup(["git", "never-runs"], {
      timeoutMs: 200,
      graceMs: 200,
      drainMs: 200,
      spawn: standIn({ pid: sleeper.pid, exited: never, stdout: held(), stderr: held() }),
    } as any);
    expect(performance.now() - started).toBeLessThan(6_000);
    expect(res.timedOut).toBe(true);
    expect(res.code).toBe(124);
  } finally {
    try { process.kill(-sleeper.pid, "SIGKILL"); } catch {}
  }
}, 20_000);

test("a child that ignores SIGTERM and closed its pipes still gets SIGKILL after the grace", async () => {
  let pgid = 0;
  try {
    const res = await runCommandGroup(
      ["sh", "-c", "(trap '' TERM; exec sleep 60 >/dev/null 2>&1 </dev/null) & wait"],
      { timeoutMs: 400, graceMs: 300, drainMs: 300, onStart: (id) => (pgid = id) },
    );
    expect(res.timedOut).toBe(true);
    // The SIGKILL may come after the answer; it must come.
    expect(await groupGoneWithin(pgid, 6_000)).toBe(true);
  } finally {
    try { process.kill(-pgid, "SIGKILL"); } catch {}
  }
}, 20_000);

test("git that ends by itself while a child that left its group holds a pipe: git's code after the drain, the child is left alone", async () => {
  let childPid = 0;
  try {
    const started = performance.now();
    const res = await runCommandGroup(["sh", "-c", "setsid sleep 60 & echo $!; exit 5"], {
      timeoutMs: 10_000,
      graceMs: 300,
      drainMs: 300,
    } as any);
    const elapsed = performance.now() - started;
    childPid = Number(res.stdout.trim());
    expect(res.code).toBe(5);
    expect(res.timedOut).toBe(false);
    expect((res as any).pipesHeld).toBe(true);
    expect(childPid).toBeGreaterThan(1);
    // Well before the 10 s limit: no wait for the limit, no signal.
    expect(elapsed).toBeLessThan(8_000);
    expect(() => process.kill(childPid, 0)).not.toThrow();
  } finally {
    if (childPid > 1) try { process.kill(childPid, "SIGKILL"); } catch {}
  }
}, 20_000);

test("a read error is thrown, never passed off as a complete output", async () => {
  const sleeper = ownSleep();
  try {
    const broken = new ReadableStream<Uint8Array>({
      start: (c) => {
        c.enqueue(new TextEncoder().encode("part"));
        c.error(new Error("read failed"));
      },
    });
    await expect(
      runCommandGroup(["git", "never-runs"], {
        timeoutMs: 5_000,
        spawn: standIn({ pid: sleeper.pid, exited: Promise.resolve(0), stdout: broken }),
      } as any),
    ).rejects.toThrow("read failed");
  } finally {
    try { process.kill(-sleeper.pid, "SIGKILL"); } catch {}
  }
});

test("past the output limit the group is stopped and the result says so", async () => {
  let pgid = 0;
  const started = performance.now();
  const res = await runCommandGroup(["sh", "-c", "head -c 3000000 /dev/zero; sleep 60"], {
    timeoutMs: 15_000,
    graceMs: 300,
    drainMs: 300,
    maxOutputBytes: 1_000_000,
    onStart: (id: number) => (pgid = id),
  } as any);
  expect((res as any).tooLarge).toBe(true);
  expect(res.code).not.toBe(0);
  expect(performance.now() - started).toBeLessThan(10_000);
  expect(await groupGoneWithin(pgid, 6_000)).toBe(true);
}, 20_000);

test("when onStart throws, the call throws and nothing it started stays", async () => {
  let pgid = 0;
  await expect(
    runCommandGroup(["sleep", "60"], {
      timeoutMs: 10_000,
      graceMs: 300,
      onStart: (id) => {
        pgid = id;
        throw new Error("observer failed");
      },
    }),
  ).rejects.toThrow("observer failed");
  expect(pgid).toBeGreaterThan(1);
  expect(await groupGoneWithin(pgid, 6_000)).toBe(true);
}, 20_000);

// ── The drain after a leader that ended by itself is an idle limit (third round) ──

// A pipe whose chunks arrive one event-loop turn at a time, as a real pipe's
// do: each read is answered in a setImmediate.
function turnByTurn(chunks: string[], lateOnFirst = 0) {
  const left = [...chunks];
  let first = true;
  return new ReadableStream<Uint8Array>({
    pull: (controller) =>
      new Promise<void>((resolve) =>
        setImmediate(() => {
          // The first turn comes after the drain's clock was armed; the event
          // loop is late there (a long synchronous piece of work).
          if (first && lateOnFirst) blockFor(lateOnFirst);
          first = false;
          const next = left.shift();
          try {
            if (next === undefined) controller.close();
            else controller.enqueue(new TextEncoder().encode(next));
          } catch {
            // the reader gave up and cancelled the stream
          }
          resolve();
        }),
      ),
  });
}

function blockFor(ms: number) {
  const end = performance.now() + ms;
  while (performance.now() < end) {}
}

test("a late event loop never cuts output that was ready: the drain is an idle limit", async () => {
  const sleeper = ownSleep();
  try {
    const chunks = Array.from({ length: 20 }, (_, i) => `chunk ${i}\n`);
    const res = await runCommandGroup(["git", "never-runs"], {
      timeoutMs: 10_000,
      drainMs: 100,
      // The event loop is late by 3 x drainMs while the rest is ready.
      spawn: standIn({ pid: sleeper.pid, exited: Promise.resolve(0), stdout: turnByTurn(chunks, 300) }),
    } as any);
    expect(res.stdout).toBe(chunks.join(""));
    expect(res.pipesHeld).toBe(false);
    expect(res.code).toBe(0);
  } finally {
    try { process.kill(-sleeper.pid, "SIGKILL"); } catch {}
  }
}, 20_000);

test("a pipe held with no data still ends after the idle limit, marked pipesHeld", async () => {
  const sleeper = ownSleep();
  try {
    const held = new ReadableStream<Uint8Array>({ start() {} });
    const started = performance.now();
    const res = await runCommandGroup(["git", "never-runs"], {
      timeoutMs: 10_000,
      drainMs: 200,
      spawn: standIn({ pid: sleeper.pid, exited: Promise.resolve(3), stdout: held }),
    } as any);
    expect(res.pipesHeld).toBe(true);
    expect(res.code).toBe(3);
    expect(res.timedOut).toBe(false);
    expect(performance.now() - started).toBeLessThan(8_000);
  } finally {
    try { process.kill(-sleeper.pid, "SIGKILL"); } catch {}
  }
}, 20_000);

// ── runCommandGroup, fourth round (after the re-check) ──

function signalLog() {
  const sent: string[] = [];
  return { sent, signal: (pgid: number, sig: string) => void sent.push(`${sig} ${pgid}`) };
}

test("a chunk past the size limit after the leader ended by itself signals nothing", async () => {
  const log = signalLog();
  let endLeader!: (code: number) => void;
  const exited = new Promise<number>((resolve) => (endLeader = resolve));
  // In one turn: the leader's exit, then a chunk past the limit.
  const stdout = new ReadableStream<Uint8Array>({
    pull: (controller) =>
      new Promise<void>((resolve) =>
        setImmediate(() => {
          endLeader(0);
          try {
            controller.enqueue(new Uint8Array(2_000));
          } catch {}
          resolve();
        }),
      ),
  });
  const res = await runCommandGroup(["git", "never-runs"], {
    timeoutMs: 10_000,
    graceMs: 100,
    drainMs: 100,
    maxOutputBytes: 1_000,
    spawn: standIn({ pid: 999_999_999, exited, stdout }),
    signal: log.signal,
  } as any);
  await Bun.sleep(400); // longer than the grace: a scheduled SIGKILL would have come
  expect(res.tooLarge).toBe(true);
  expect(log.sent).toEqual([]);
});

test("a group is stopped once per call, also when a read error follows the time limit", async () => {
  const log = signalLog();
  const never = new Promise<number>(() => {});
  let failRead!: (err: Error) => void;
  const stdout = new ReadableStream<Uint8Array>({
    start: (controller) => {
      failRead = (err) => controller.error(err);
    },
  });
  const held = new ReadableStream<Uint8Array>({ start() {} });
  const call = runCommandGroup(["git", "never-runs"], {
    timeoutMs: 100,
    graceMs: 200,
    drainMs: 100,
    spawn: standIn({ pid: 999_999_999, exited: never, stdout, stderr: held }),
    signal: log.signal,
  } as any);
  setTimeout(() => failRead(new Error("read failed")), 150);
  await expect(call).rejects.toThrow("read failed");
  await Bun.sleep(500); // every SIGKILL timer has run by now
  expect(log.sent).toEqual(["SIGTERM 999999999", "SIGKILL 999999999"]);
});

test("after the leader's exit the drain has a last bound: a trickle or empty chunks cannot hold the call", async () => {
  for (const chunk of [new Uint8Array([120]), new Uint8Array(0)]) {
    const log = signalLog();
    const trickle = new ReadableStream<Uint8Array>({
      pull: (controller) =>
        new Promise<void>((resolve) =>
          setTimeout(() => {
            try {
              controller.enqueue(chunk);
            } catch {}
            resolve();
          }, 30),
        ),
    });
    const started = performance.now();
    const res = (await runCommandGroup(["git", "never-runs"], {
      timeoutMs: 60_000,
      drainMs: 200,
      drainMaxMs: 1_000,
      spawn: standIn({ pid: 999_999_999, exited: Promise.resolve(0), stdout: trickle }),
      signal: log.signal,
    } as any)) as any;
    // The last bound (1 s) or, for empty chunks, the idle limit; room for load.
    expect(performance.now() - started).toBeLessThan(8_000);
    expect(res.code).toBe(0);
    expect(res.stdoutEnded).toBe(false);
    expect(res.pipesHeld).toBe(true);
    expect(log.sent).toEqual([]);
  }
}, 30_000);

test("runGit never reports success for an output that did not end", async () => {
  const { gitCallResult } = (await import("./server")) as any;
  const base = {
    code: 0,
    stdout: "partial",
    stderr: "",
    timedOut: false,
    tooLarge: false,
    pipesHeld: true,
    pgid: 1,
  };
  const held = gitCallResult({ ...base, stdoutEnded: false, stderrEnded: true }, 10_000);
  expect(held.ok).toBe(false);
  expect(held.stderr).toContain("kept its output open");
  // A stderr that did not end does not make a call fail.
  const errHeld = gitCallResult({ ...base, pipesHeld: true, stdoutEnded: true, stderrEnded: false }, 10_000);
  expect(errHeld).toEqual({ ok: true, stderr: "" });
  const whole = gitCallResult({ ...base, pipesHeld: false, stdoutEnded: true, stderrEnded: true }, 10_000);
  expect(whole).toEqual({ ok: true, stderr: "" });
  const late = gitCallResult({ ...base, code: 124, timedOut: true, stdoutEnded: false, stderrEnded: false }, 30_000);
  expect(late).toEqual({ ok: false, stderr: "git did not finish within 30 seconds and was stopped" });
  const big = gitCallResult({ ...base, code: 143, tooLarge: true, stdoutEnded: false, stderrEnded: false }, 10_000);
  expect(big.ok).toBe(false);
  expect(big.stderr).toBe("git wrote more than 64 MiB and was stopped");
});

// ── File names that git would read as a pattern ──
// Git reads a path after "--" as a pattern: "[ab].txt" also matches a.txt and
// b.txt, and "*" matches every file. A path of a request names one file or
// folder, so the routes must act on exactly that one.

// A repository with `files` committed, each holding "committed\n".
async function patternRepo(name: string, files: string[]): Promise<string> {
  const { mkdir } = await import("node:fs/promises");
  const top = join(allowedRoot, name);
  await git(allowedRoot, "init", "-b", "main", name);
  await git(top, "config", "user.email", "test@deckterm.local");
  await git(top, "config", "user.name", "DeckTerm Test");
  for (const file of files) {
    await mkdir(dirname(join(top, file)), { recursive: true });
    await writeFile(join(top, file), "committed\n");
  }
  await git(top, "add", ".");
  await git(top, "commit", "-m", "initial");
  return top;
}

async function changeFiles(top: string, files: string[]): Promise<void> {
  for (const file of files) await writeFile(join(top, file), "changed\n");
}

async function stagedNames(top: string): Promise<string[]> {
  return (await git(top, "diff", "--cached", "--name-only", "-z"))
    .split("\0")
    .filter(Boolean)
    .sort();
}

const BRACKET_FILES = ["[ab].txt", "a.txt", "b.txt"];

test("discard of a tracked name with brackets restores only that file", async () => {
  const top = await patternRepo("pattern-discard", BRACKET_FILES);
  await changeFiles(top, BRACKET_FILES);
  const res = await post("/api/git/discard", {
    cwd: top,
    paths: ["[ab].txt"],
    confirm: true,
  });
  expect(res.status).toBe(200);
  expect(((await res.json()) as any).discarded).toEqual({
    tracked: ["[ab].txt"],
    untracked: [],
  });
  expect(await readFile(join(top, "[ab].txt"), "utf8")).toBe("committed\n");
  expect(await readFile(join(top, "a.txt"), "utf8")).toBe("changed\n");
  expect(await readFile(join(top, "b.txt"), "utf8")).toBe("changed\n");
});

test("discard of an untracked name with brackets removes only that file", async () => {
  const top = await patternRepo("pattern-clean", ["kept.txt"]);
  await changeFiles(top, ["[cd].txt", "c.txt", "d.txt"]);
  const res = await post("/api/git/discard", {
    cwd: top,
    paths: ["[cd].txt"],
    confirm: true,
  });
  expect(res.status).toBe(200);
  expect(((await res.json()) as any).discarded).toEqual({
    tracked: [],
    untracked: ["[cd].txt"],
  });
  expect(await Bun.file(join(top, "[cd].txt")).exists()).toBe(false);
  expect(await Bun.file(join(top, "c.txt")).exists()).toBe(true);
  expect(await Bun.file(join(top, "d.txt")).exists()).toBe(true);
});

test("discard of a file named with one star restores only that file", async () => {
  const files = ["*", "a.txt", "sub/b.txt"];
  const top = await patternRepo("pattern-star", files);
  await changeFiles(top, files);
  const res = await post("/api/git/discard", {
    cwd: top,
    paths: ["*"],
    confirm: true,
  });
  expect(res.status).toBe(200);
  expect(((await res.json()) as any).discarded).toEqual({
    tracked: ["*"],
    untracked: [],
  });
  expect(await readFile(join(top, "*"), "utf8")).toBe("committed\n");
  expect(await readFile(join(top, "a.txt"), "utf8")).toBe("changed\n");
  expect(await readFile(join(top, "sub/b.txt"), "utf8")).toBe("changed\n");
});

test("stage of a name with brackets stages only that file", async () => {
  const top = await patternRepo("pattern-stage", BRACKET_FILES);
  await changeFiles(top, BRACKET_FILES);
  const res = await post("/api/git/stage", { cwd: top, paths: ["[ab].txt"] });
  expect(res.status).toBe(200);
  expect(await stagedNames(top)).toEqual(["[ab].txt"]);
});

test("unstage of a name with brackets leaves the other files staged", async () => {
  const top = await patternRepo("pattern-unstage", BRACKET_FILES);
  await changeFiles(top, BRACKET_FILES);
  await git(top, "add", ".");
  const res = await post("/api/git/unstage", { cwd: top, paths: ["[ab].txt"] });
  expect(res.status).toBe(200);
  expect(await stagedNames(top)).toEqual(["a.txt", "b.txt"]);
});

test("the resolve's stage step of a name with brackets stages only that file", async () => {
  const top = await patternRepo("pattern-resolve", BRACKET_FILES);
  await changeFiles(top, BRACKET_FILES);
  const res = await post("/api/git/resolve-stage", {
    cwd: top,
    paths: ["[ab].txt"],
    resolution: "ours",
  });
  expect(res.status).toBe(200);
  expect(await stagedNames(top)).toEqual(["[ab].txt"]);
});

test("the working, staged and commit diffs of a name with brackets show only that file", async () => {
  const top = await patternRepo("pattern-diff", BRACKET_FILES);
  // The files a diff shows, from its "diff --git a/<name> b/<name>" lines.
  const shown = async (params: Record<string, string>) => {
    const res = await getGit("/api/git/diff", {
      cwd: top,
      path: "[ab].txt",
      ...params,
    });
    expect(res.status).toBe(200);
    return [
      ...((await res.json()) as any).diff.matchAll(/^diff --git a\/(.+) b\//gm),
    ].map((m) => m[1]);
  };
  await changeFiles(top, BRACKET_FILES);
  const working = await shown({});
  await git(top, "add", ".");
  const staged = await shown({ staged: "1" });
  await git(top, "commit", "-m", "change all");
  const commit = await shown({ commit: "HEAD" });
  expect({ working, staged, commit }).toEqual({
    working: ["[ab].txt"],
    staged: ["[ab].txt"],
    commit: ["[ab].txt"],
  });
});

test("the diff of an untracked name with brackets shows that file, not a staged neighbour", async () => {
  // A staged c.txt has no working diff, but a pattern would list it first in
  // the status that decides whether the asked file is untracked.
  const top = await patternRepo("pattern-diff-untracked", ["c.txt"]);
  await changeFiles(top, ["c.txt"]);
  await git(top, "add", "c.txt");
  await writeFile(join(top, "[cd].txt"), "fresh\n");
  const res = await getGit("/api/git/diff", { cwd: top, path: "[cd].txt" });
  expect(res.status).toBe(200);
  expect(((await res.json()) as any).diff).toContain("+fresh");
});

test("the history of a name with brackets lists only the commits of that file", async () => {
  const top = await patternRepo("pattern-history", BRACKET_FILES);
  await changeFiles(top, ["[ab].txt"]);
  await git(top, "commit", "-am", "brackets only");
  await changeFiles(top, ["a.txt"]);
  await git(top, "commit", "-am", "a only");
  expect(await historyOf(top, "[ab].txt")).toEqual(["brackets only", "initial"]);
});

test("a folder path and \".\" still cover every file below them", async () => {
  const files = ["[slug]/deep/page.js", "[slug]/page.js", "s/page.js"];
  const top = await patternRepo("pattern-folder", files);
  await changeFiles(top, files);
  expect(
    (await post("/api/git/stage", { cwd: top, paths: ["[slug]"] })).status,
  ).toBe(200);
  expect(await stagedNames(top)).toEqual(files.slice(0, 2));
  // "." is the whole folder git starts in.
  expect((await post("/api/git/stage", { cwd: top, paths: ["."] })).status).toBe(200);
  expect(await stagedNames(top)).toEqual(files);
});

test("a repository inside the repository is staged by the name with a slash that status lists", async () => {
  const top = await patternRepo("pattern-nested", ["a.txt"]);
  await git(top, "init", "-b", "main", "[n]");
  const nested = join(top, "[n]");
  await git(nested, "config", "user.email", "test@deckterm.local");
  await git(nested, "config", "user.name", "DeckTerm Test");
  await git(nested, "commit", "--allow-empty", "-m", "nested");
  await changeFiles(top, ["a.txt"]);
  const status = await getGit("/api/git/status", { cwd: top });
  const listed = ((await status.json()) as any).files.map((f: any) => f.path);
  expect(listed).toContain("[n]/");
  const res = await post("/api/git/stage", { cwd: top, paths: ["[n]/"] });
  expect(res.status).toBe(200);
  expect(await stagedNames(top)).toEqual(["[n]"]);
});

test("an empty path is refused by git and never means every file", async () => {
  // git refuses an empty path, but reads ":(literal)" with nothing after it
  // as the whole folder, so an empty path must reach git unmarked.
  const top = await patternRepo("pattern-empty", ["a.txt", "b.txt"]);
  await changeFiles(top, ["a.txt", "b.txt"]);
  await git(top, "add", "b.txt");
  for (const route of ["stage", "resolve-stage", "unstage", "discard"]) {
    const res = await post(`/api/git/${route}`, {
      cwd: top,
      paths: [""],
      confirm: true,
      resolution: "ours",
    });
    expect([route, res.status]).toEqual([route, 400]);
  }
  expect(await stagedNames(top)).toEqual(["b.txt"]);
  expect(await readFile(join(top, "a.txt"), "utf8")).toBe("changed\n");
});

test("gitPathspecs marks paths for a direct git call and leaves a brokered call's paths alone", async () => {
  const { gitPathspecs } = (await import("./server")) as any;
  const paths = ["[ab].txt", "*", ":top.txt", "."];
  expect(gitPathspecs("legacy", paths)).toEqual([
    ":(literal)[ab].txt",
    ":(literal)*",
    ":(literal):top.txt",
    ":(literal).",
  ]);
  expect(gitPathspecs("brokered", paths)).toEqual(paths);
  // What is not a path stays as it is, for git or runGit to refuse.
  expect(gitPathspecs("legacy", ["", null])).toEqual(["", null]);
});
