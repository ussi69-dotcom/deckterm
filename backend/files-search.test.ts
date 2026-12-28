import { ApiRequest as Request } from "./test-support/api-request";
import { afterAll, beforeAll, expect, spyOn, test } from "bun:test";
import {
  mkdtemp,
  rm,
  writeFile,
  mkdir,
  symlink,
  readFile,
  chmod,
} from "node:fs/promises";
import { rmSync } from "node:fs";
import { join } from "node:path";
import {
  bootstrapFirstAdmin,
  initializeFoundationState,
} from "./services/foundation-state";

// POST /api/files/search is the most security-critical slice-7 surface: a
// backend recursive content search (grep) scoped to allowed roots. It shares
// the module-level foundation-state singleton, so this file runs as its own
// chained `bun test` invocation in package.json (see git-actions.test.ts).
//
// Env isolation mirrors git-actions.test.ts / foundation-tunnel.test.ts: delete
// the leaked service env (DECKTERM_PUBLISH_MODE / DECKTERM_LEGACY_NO_BOOTSTRAP /
// CF_ACCESS_REQUIRED), pin DECKTERM_STATE_DIR + ALLOWED_FILE_ROOTS, bootstrap a
// real admin so requireFileAccess passes for in-root paths.

let stateDir: string;
let allowedRoot: string;
let outsideDir: string; // a directory OUTSIDE every allowed root
let app: { fetch: (req: Request) => Response | Promise<Response> };

beforeAll(async () => {
  const home = process.env.HOME || "/tmp";
  stateDir = await mkdtemp(join(home, ".deckterm-search-state-"));
  allowedRoot = await mkdtemp(join(home, ".deckterm-search-root-"));
  outsideDir = await mkdtemp(join(home, ".deckterm-search-outside-"));

  // In-root content with the marker the happy-path searches for.
  await writeFile(join(allowedRoot, "hit.txt"), "alpha NEEDLE_MARKER beta\n");
  await mkdir(join(allowedRoot, "sub"), { recursive: true });
  await writeFile(
    join(allowedRoot, "sub", "deep.txt"),
    "line1\nline2 NEEDLE_MARKER\nline3\n",
  );

  // Secret-shaped files inside the root, each CONTAINING the marker — they must
  // NOT appear in default results (secret-exclusion stance). Includes CASE and
  // NAME variants that the old case-sensitive grep --exclude globs missed; the
  // authoritative server-side isSecretSearchMatch() (lower-cased) must catch
  // these regardless of grep's case-sensitivity.
  await writeFile(join(allowedRoot, ".env"), "API=NEEDLE_MARKER\n");
  await writeFile(join(allowedRoot, ".ENV"), "API=NEEDLE_MARKER\n");
  await writeFile(join(allowedRoot, "app_token.txt"), "t=NEEDLE_MARKER\n");
  await writeFile(join(allowedRoot, "id_rsa"), "KEY NEEDLE_MARKER\n");
  await writeFile(join(allowedRoot, "ID_RSA"), "KEY NEEDLE_MARKER\n");
  // No underscore — the old "*_token*" glob missed these; "*token*" + the
  // server-side .includes("token") catch them.
  await writeFile(join(allowedRoot, "github-token.txt"), "gh=NEEDLE_MARKER\n");
  await writeFile(join(allowedRoot, "token.json"), "{ }NEEDLE_MARKER\n");
  // Secret DIRECTORY segment — a plain .txt under secrets/ must be dropped.
  await mkdir(join(allowedRoot, "secrets"), { recursive: true });
  await writeFile(
    join(allowedRoot, "secrets", "notes.txt"),
    "x=NEEDLE_MARKER\n",
  );
  // Broadened (review follow-up) secret shapes: .gpg / .asc files + a file
  // under a .kube/ directory segment.
  await writeFile(join(allowedRoot, "vault.gpg"), "g=NEEDLE_MARKER\n");
  await writeFile(join(allowedRoot, "pub.asc"), "a=NEEDLE_MARKER\n");
  await mkdir(join(allowedRoot, ".kube"), { recursive: true });
  await writeFile(join(allowedRoot, ".kube", "config"), "k=NEEDLE_MARKER\n");

  // A secret OUTSIDE every root, reachable only via a symlink placed inside the
  // root — grep must not follow it out (symlink-escape).
  await writeFile(join(outsideDir, "leak.txt"), "OUTSIDE NEEDLE_MARKER\n");
  await symlink(outsideDir, join(allowedRoot, "escape-link"));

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

  const { createWebApp } = await import("./server");
  app = createWebApp();
});

afterAll(async () => {
  await Promise.all(
    [stateDir, allowedRoot, outsideDir].map((d) =>
      rm(d, { recursive: true, force: true }),
    ),
  );
});

function search(body: unknown) {
  return app.fetch(
    new Request("http://deckterm.test/api/files/search", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(body),
    }),
  );
}

test("happy path: returns grouped matches with line numbers from in-root files", async () => {
  const res = await search({ cwd: allowedRoot, query: "NEEDLE_MARKER" });
  expect(res.status).toBe(200);
  const data = (await res.json()) as any;
  const paths = (data.matches || []).map((m: any) => m.path);
  // The two non-secret files match; line numbers are present.
  expect(paths.some((p: string) => p.endsWith("/hit.txt"))).toBe(true);
  expect(paths.some((p: string) => p.endsWith("/sub/deep.txt"))).toBe(true);
  const deep = (data.matches || []).find((m: any) =>
    m.path.endsWith("/sub/deep.txt"),
  );
  expect(deep.line).toBe(2);
});

test("a plain file given as the folder of a search is refused with a sentence, not a server error", async () => {
  const file = join(allowedRoot, "hit.txt");
  const res = await search({ cwd: file, query: "NEEDLE_MARKER", requestId: 7 });
  expect(res.status).toBe(400);
  expect(await res.json()).toEqual({
    error: `${file} is a file, not a folder`,
    requestId: 7,
  });
});

test("path escape: a cwd outside every allowed root is denied (403)", async () => {
  const res = await search({ cwd: outsideDir, query: "NEEDLE_MARKER" });
  expect(res.status).toBe(403);
});

test("path escape: /etc is denied (403)", async () => {
  const res = await search({ cwd: "/etc", query: "passwd" });
  expect(res.status).toBe(403);
});

test("symlink escape: results never include a file outside the root via symlink", async () => {
  const res = await search({ cwd: allowedRoot, query: "NEEDLE_MARKER" });
  expect(res.status).toBe(200);
  const data = (await res.json()) as any;
  const paths = (data.matches || []).map((m: any) => m.path);
  // The symlinked outside file must NOT appear (grep -r doesn't follow it, and
  // we pass the realpath start dir + -d skip).
  expect(paths.some((p: string) => p.includes("escape-link"))).toBe(false);
  expect(paths.some((p: string) => p.includes("leak.txt"))).toBe(false);
});

test("secret exclusion: .env / *_token / id_rsa matches are absent by default", async () => {
  const res = await search({ cwd: allowedRoot, query: "NEEDLE_MARKER" });
  expect(res.status).toBe(200);
  const data = (await res.json()) as any;
  const paths = (data.matches || []).map((m: any) => m.path);
  expect(paths.some((p: string) => p.endsWith("/.env"))).toBe(false);
  expect(paths.some((p: string) => p.endsWith("/app_token.txt"))).toBe(false);
  expect(paths.some((p: string) => p.endsWith("/id_rsa"))).toBe(false);
});

test("secret exclusion: case / name variants are absent (server-side policy, case-insensitive)", async () => {
  const res = await search({ cwd: allowedRoot, query: "NEEDLE_MARKER" });
  expect(res.status).toBe(200);
  const data = (await res.json()) as any;
  const paths = (data.matches || []).map((m: any) => m.path);
  // Upper-case .ENV / ID_RSA (grep --exclude is case-sensitive; server filter
  // lower-cases and drops them).
  expect(paths.some((p: string) => p.endsWith("/.ENV"))).toBe(false);
  expect(paths.some((p: string) => p.endsWith("/ID_RSA"))).toBe(false);
  // No-underscore token names the old "*_token*" glob missed.
  expect(paths.some((p: string) => p.endsWith("/github-token.txt"))).toBe(
    false,
  );
  expect(paths.some((p: string) => p.endsWith("/token.json"))).toBe(false);
  // File under a secret DIRECTORY segment.
  expect(paths.some((p: string) => p.includes("/secrets/"))).toBe(false);
  // Broadened secret shapes (review follow-up): .gpg/.asc files + .kube/ dir.
  expect(paths.some((p: string) => p.endsWith("/vault.gpg"))).toBe(false);
  expect(paths.some((p: string) => p.endsWith("/pub.asc"))).toBe(false);
  expect(paths.some((p: string) => p.includes("/.kube/"))).toBe(false);
});

test("bound: an over-length cwd is rejected (400)", async () => {
  const res = await search({
    cwd: allowedRoot + "/" + "a".repeat(5000),
    query: "NEEDLE_MARKER",
  });
  expect(res.status).toBe(400);
});

test("bound: an over-length query is rejected (400)", async () => {
  const res = await search({
    cwd: allowedRoot,
    query: "x".repeat(5000),
  });
  expect(res.status).toBe(400);
});

test("bound: an empty query is rejected (400)", async () => {
  const res = await search({ cwd: allowedRoot, query: "   " });
  expect(res.status).toBe(400);
});

test("bound: maxResults clamps the number of returned matches", async () => {
  const res = await search({
    cwd: allowedRoot,
    query: "NEEDLE_MARKER",
    maxResults: 1,
  });
  expect(res.status).toBe(200);
  const data = (await res.json()) as any;
  expect((data.matches || []).length).toBeLessThanOrEqual(1);
});

test("literal by default: regex metacharacters are matched literally", async () => {
  // The marker contains no regex metachars; a query of "NEEDLE.MARKER" (with a
  // regex-significant dot) must NOT match in literal mode.
  const res = await search({ cwd: allowedRoot, query: "NEEDLE.MARKER" });
  expect(res.status).toBe(200);
  const data = (await res.json()) as any;
  expect((data.matches || []).length).toBe(0);
});

test("regex opt-in: the same dotted query matches when regex:true", async () => {
  const res = await search({
    cwd: allowedRoot,
    query: "NEEDLE.MARKER",
    regex: true,
  });
  expect(res.status).toBe(200);
  const data = (await res.json()) as any;
  expect((data.matches || []).length).toBeGreaterThan(0);
});

test("echoes the requestId back for client-side staleness matching", async () => {
  const res = await search({
    cwd: allowedRoot,
    query: "NEEDLE_MARKER",
    requestId: 42,
  });
  expect(res.status).toBe(200);
  const data = (await res.json()) as any;
  expect(data.requestId).toBe(42);
});

// ── A search from a folder that holds DeckTerm's own state folder ───────────

// Runs `run` with a fresh search root (inside the allowed root) that holds the
// state folder at `statePath`. The server reads DECKTERM_STATE_DIR on every
// request, so the change lasts only as long as `run`.
async function withStateFolderInside(
  statePath: string,
  run: (root: string, state: string) => Promise<void>,
) {
  const root = await mkdtemp(join(allowedRoot, "holds-state-"));
  const state = join(root, statePath);
  await mkdir(state, { recursive: true });
  const before = process.env.DECKTERM_STATE_DIR;
  process.env.DECKTERM_STATE_DIR = state;
  try {
    await run(root, state);
  } finally {
    process.env.DECKTERM_STATE_DIR = before;
    await rm(root, { recursive: true, force: true });
  }
}

// Over 500 matching lines, and over 500 of them within the per-file limit of
// 50: enough to end a search that reads this folder.
async function fillWithMatches(folder: string, marker: string) {
  await mkdir(join(folder, "logs"), { recursive: true });
  for (let i = 0; i < 20; i++) {
    await writeFile(
      join(folder, "logs", `output-${i}.log`),
      `${marker} in a log\n`.repeat(60),
    );
  }
}

async function searchPaths(cwd: string, query: string) {
  const res = await search({ cwd, query });
  expect(res.status).toBe(200);
  const data = (await res.json()) as any;
  return {
    data,
    paths: data.matches.map((m: any) => m.path).sort() as string[],
  };
}

// Records the argv of every program started while `run` runs; `beforeStart`
// is called right before each start.
async function recordStarts(
  run: () => Promise<void>,
  beforeStart: (args: string[]) => void = () => {},
): Promise<string[][]> {
  const realSpawn = Bun.spawn;
  const started: string[][] = [];
  const spy = spyOn(Bun, "spawn").mockImplementation(((
    args: any,
    opts: any,
  ) => {
    if (Array.isArray(args)) {
      started.push([...args]);
      beforeStart(args);
    }
    return realSpawn(args, opts);
  }) as any);
  try {
    await run();
  } finally {
    spy.mockRestore();
  }
  return started;
}

test("state folder inside the root: its many matches do not push out the match of a file beside it", async () => {
  await withStateFolderInside(".state", async (root, state) => {
    await fillWithMatches(state, "MARK_OWN_BESIDE");
    await writeFile(join(root, "notes.txt"), "first\nMARK_OWN_BESIDE here\n");
    const { data } = await searchPaths(root, "MARK_OWN_BESIDE");
    expect(data.matches).toEqual([
      { path: join(root, "notes.txt"), line: 2, text: "MARK_OWN_BESIDE here" },
    ]);
    expect(data.truncated).toBe(false);
    expect(data.leftOut).toEqual({
      count: 0,
      reason: "secret_name",
      complete: true,
    });
  });
});

test("state folder two levels below the root: files at every level around it are found", async () => {
  await withStateFolderInside("a/state", async (root, state) => {
    await fillWithMatches(state, "MARK_OWN_LEVELS");
    const files = [
      join(root, "beside-a.txt"),
      join(root, "elsewhere", "deep", "file.txt"),
      join(root, "a", "beside-state.txt"),
      join(root, "a", "folder", "file.txt"),
      // A name that only starts like the state folder's.
      join(root, "a", "state-notes", "file.txt"),
    ];
    for (const path of files) {
      await mkdir(join(path, ".."), { recursive: true });
      await writeFile(path, "MARK_OWN_LEVELS\n");
    }
    const { data, paths } = await searchPaths(root, "MARK_OWN_LEVELS");
    expect(paths).toEqual([...files].sort());
    expect(data.truncated).toBe(false);
  });
});

test("state folder inside the root: another folder with the same name is still searched", async () => {
  await withStateFolderInside(".state", async (root, state) => {
    await fillWithMatches(state, "MARK_OWN_SAMENAME");
    const other = join(root, "project", ".state", "file.txt");
    await mkdir(join(other, ".."), { recursive: true });
    await writeFile(other, "MARK_OWN_SAMENAME\n");
    const { data, paths } = await searchPaths(root, "MARK_OWN_SAMENAME");
    expect(paths).toEqual([other]);
    expect(data.truncated).toBe(false);
  });
});

test("state folder inside the root: the task worktrees in it are still searched", async () => {
  await withStateFolderInside(".state", async (root, state) => {
    await fillWithMatches(state, "MARK_OWN_WORKTREE");
    const task = join(state, "worktrees", "task-1", "file.txt");
    await mkdir(join(task, ".."), { recursive: true });
    await writeFile(task, "MARK_OWN_WORKTREE\n");
    await writeFile(join(root, "notes.txt"), "MARK_OWN_WORKTREE\n");
    const { data, paths } = await searchPaths(root, "MARK_OWN_WORKTREE");
    expect(paths).toEqual([task, join(root, "notes.txt")].sort());
    expect(data.truncated).toBe(false);
  });
});

test("state folder inside the root: the replace preview offers the file beside it", async () => {
  await withStateFolderInside(".state", async (root, state) => {
    await fillWithMatches(state, "MARK_OWN_REPLACE");
    await writeFile(join(root, "notes.txt"), "MARK_OWN_REPLACE\n");
    const res = await app.fetch(
      new Request("http://deckterm.test/api/files/replace", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          cwd: root,
          query: "MARK_OWN_REPLACE",
          replacement: "changed",
          preview: true,
        }),
      }),
    );
    expect(res.status).toBe(200);
    const data = (await res.json()) as any;
    expect(
      data.files.map((f: any) => ({ path: f.path, eligible: f.eligible })),
    ).toEqual([{ path: join(root, "notes.txt"), eligible: true }]);
  });
});

test("a root that holds only the state folder answers with no matches, starts no search and still refuses a bad pattern", async () => {
  await withStateFolderInside("a/state", async (root, state) => {
    await fillWithMatches(state, "MARK_OWN_ONLY");
    const started = await recordStarts(async () => {
      const { data } = await searchPaths(root, "MARK_OWN_ONLY");
      expect(data.matches).toEqual([]);
      expect(data.truncated).toBe(false);
      expect(data.superseded).toBe(false);
      expect(data.leftOut).toEqual({
        count: 0,
        reason: "secret_name",
        complete: true,
      });
    });
    // grep with -r and no operand would read the working folder.
    expect(
      started.filter((args) => args.some((arg) => arg.startsWith("-r"))),
    ).toEqual([]);
    const refused = await search({ cwd: root, query: "MARK(", regex: true });
    expect(refused.status).toBe(400);
    expect(((await refused.json()) as any).reason).toBe("invalid_pattern");
  });
});

test("state folder inside the root: an entry that goes away before grep reads it leaves the other matches and marks the count not complete", async () => {
  await withStateFolderInside(".state", async (root) => {
    await writeFile(join(root, "stays.txt"), "MARK_OWN_GONE\n");
    await writeFile(join(root, "goes.txt"), "MARK_OWN_GONE\n");
    await recordStarts(
      async () => {
        const { data, paths } = await searchPaths(root, "MARK_OWN_GONE");
        expect(paths).toEqual([join(root, "stays.txt")]);
        expect(data.truncated).toBe(false);
        expect(data.leftOut.complete).toBe(false);
      },
      (args) => {
        if (args.includes("MARK_OWN_GONE")) {
          rmSync(join(root, "goes.txt"), { force: true });
        }
      },
    );
  });
});

test("state folder inside the root: a symbolic link at the top is not followed", async () => {
  await withStateFolderInside(".state", async (root) => {
    // The targets lie inside the allowed root, so only grep's own rule keeps
    // the matches out.
    const target = await mkdtemp(join(allowedRoot, "link-target-"));
    try {
      await writeFile(join(target, "file.txt"), "MARK_OWN_LINK\n");
      await symlink(target, join(root, "folder-link"));
      await symlink(join(target, "file.txt"), join(root, "file-link"));
      await writeFile(join(root, "plain.txt"), "MARK_OWN_LINK\n");
      const { paths } = await searchPaths(root, "MARK_OWN_LINK");
      expect(paths).toEqual([join(root, "plain.txt")]);
    } finally {
      await rm(target, { recursive: true, force: true });
    }
  });
});

test("state folder inside the root: a single plain file beside it is found under its own path", async () => {
  await withStateFolderInside(".state", async (root) => {
    await writeFile(join(root, "only.txt"), "one\nMARK_OWN_SINGLE\n");
    const { data } = await searchPaths(root, "MARK_OWN_SINGLE");
    expect(data.matches).toEqual([
      { path: join(root, "only.txt"), line: 2, text: "MARK_OWN_SINGLE" },
    ]);
  });
});

test("state folder inside the root: an excluded folder at the top is skipped, also one that cannot be read; a plain file of such a name is not", async () => {
  await withStateFolderInside(".state", async (root) => {
    await mkdir(join(root, "node_modules"));
    await writeFile(join(root, "node_modules", "x.js"), "MARK_OWN_SKIP\n");
    await writeFile(join(root, "build"), "MARK_OWN_SKIP\n");
    const locked = join(root, "dist");
    await mkdir(locked);
    await chmod(locked, 0o000);
    try {
      const { data, paths } = await searchPaths(root, "MARK_OWN_SKIP");
      expect(paths).toEqual([join(root, "build")]);
      expect(data.leftOut.complete).toBe(true);
    } finally {
      await chmod(locked, 0o700);
    }
  });
});

test("state folder below an excluded folder: that folder stays skipped", async () => {
  await withStateFolderInside("build/state", async (root) => {
    await writeFile(join(root, "build", "made.txt"), "MARK_OWN_BELOW\n");
    await writeFile(join(root, "plain.txt"), "MARK_OWN_BELOW\n");
    const { paths } = await searchPaths(root, "MARK_OWN_BELOW");
    expect(paths).toEqual([join(root, "plain.txt")]);
  });
});

test("state folder inside the root: a secret-named file at the top is left out and counted", async () => {
  await withStateFolderInside(".state", async (root) => {
    await mkdir(join(root, "folder"));
    for (const name of [
      ".env",
      "app_token.txt",
      "plain.txt",
      "folder/db_password.txt",
    ]) {
      await writeFile(join(root, name), "MARK_OWN_SECRET\n");
    }
    const { data, paths } = await searchPaths(root, "MARK_OWN_SECRET");
    expect(paths).toEqual([join(root, "plain.txt")]);
    expect(data.leftOut).toEqual({
      count: 3,
      reason: "secret_name",
      complete: true,
    });
  });
});

test("state folder below a folder whose name looks like a secret: the plain files beside it are still found", async () => {
  // grep compares its name globs with the whole path of a file it is given,
  // so *token* would hide every plain file of this folder.
  await withStateFolderInside("my-token-tool/state", async (root) => {
    const file = join(root, "my-token-tool", "notes.txt");
    await writeFile(file, "MARK_OWN_GLOB\n");
    const { paths } = await searchPaths(root, "MARK_OWN_GLOB");
    expect(paths).toEqual([file]);
  });
});

test("every secret-name glob has a shape that the check of the folders on the way understands", async () => {
  // secretGlobMatchesAFolderOf reads a star only at the start or the end of a
  // glob. A glob of another shape needs a change there first; without it the
  // plain files of a folder it matches would be left out unseen.
  const { SEARCH_SECRET_EXCLUDES } = await import("./server");
  const understood = (glob: string) => /^\*?[^*?[\]\\/]+\*?$/.test(glob);
  expect(["name", "*name", "name*", "*name*"].every(understood)).toBe(true);
  expect(["foo*bar", "a?b", "[ab]c", "*", "a/b"].some(understood)).toBe(false);
  expect(SEARCH_SECRET_EXCLUDES.length).toBeGreaterThan(0);
  expect(SEARCH_SECRET_EXCLUDES.filter((glob) => !understood(glob))).toEqual([]);
});

test("state folder inside the root: a named pipe at the top does not hold up the search", async () => {
  await withStateFolderInside(".state", async (root) => {
    // grep waits for a writer when it is given a named pipe.
    expect(Bun.spawnSync(["mkfifo", join(root, "pipe")]).exitCode).toBe(0);
    await writeFile(join(root, "plain.txt"), "MARK_OWN_PIPE\n");
    const { data, paths } = await searchPaths(root, "MARK_OWN_PIPE");
    expect(paths).toEqual([join(root, "plain.txt")]);
    expect(data.truncated).toBe(false);
  });
});

test("a root named like an excluded one is searched", async () => {
  const parent = await mkdtemp(join(allowedRoot, "named-"));
  try {
    for (const name of ["build", "node_modules", ".git", ".cache"]) {
      const root = join(parent, name);
      await mkdir(join(root, "deep"), { recursive: true });
      const files = [join(root, "deep", "file.txt"), join(root, "file.txt")];
      for (const path of files) await writeFile(path, "MARK_NAMED_ROOT\n");
      const { data, paths } = await searchPaths(root, "MARK_NAMED_ROOT");
      expect(paths).toEqual(files);
      expect(data.truncated).toBe(false);
    }
  } finally {
    await rm(parent, { recursive: true, force: true });
  }
});

test("a root named like an excluded one: excluded folders below it are still skipped", async () => {
  const parent = await mkdtemp(join(allowedRoot, "named-"));
  try {
    const root = join(parent, "build");
    for (const folder of ["build", "node_modules", "deep/build"]) {
      await mkdir(join(root, folder), { recursive: true });
      await writeFile(join(root, folder, "x.txt"), "MARK_NAMED_BELOW\n");
      await writeFile(join(root, folder, "a_token.txt"), "MARK_NAMED_BELOW\n");
    }
    await writeFile(join(root, "file.txt"), "MARK_NAMED_BELOW\n");
    const { data, paths } = await searchPaths(root, "MARK_NAMED_BELOW");
    expect(paths).toEqual([join(root, "file.txt")]);
    expect(data.leftOut.count).toBe(0);
  } finally {
    await rm(parent, { recursive: true, force: true });
  }
});

test("a root named like an excluded one: its secret-named files are counted", async () => {
  const parent = await mkdtemp(join(allowedRoot, "named-"));
  try {
    const root = join(parent, "build");
    await mkdir(join(root, "deep"), { recursive: true });
    await writeFile(join(root, "app_token.txt"), "MARK_NAMED_COUNT\n");
    await writeFile(join(root, "deep", ".env"), "MARK_NAMED_COUNT\n");
    const { data, paths } = await searchPaths(root, "MARK_NAMED_COUNT");
    expect(paths).toEqual([]);
    expect(data.leftOut).toEqual({
      count: 2,
      reason: "secret_name",
      complete: true,
    });
  } finally {
    await rm(parent, { recursive: true, force: true });
  }
});

test("a root named like an excluded one that holds the state folder: the files beside it are found", async () => {
  await withStateFolderInside("build/state", async (parent, state) => {
    await fillWithMatches(state, "MARK_NAMED_STATE");
    const root = join(parent, "build");
    await writeFile(join(root, "file.txt"), "MARK_NAMED_STATE\n");
    const { data, paths } = await searchPaths(root, "MARK_NAMED_STATE");
    expect(paths).toEqual([join(root, "file.txt")]);
    expect(data.truncated).toBe(false);
  });
});

test("a root that does not hold the state folder is searched with the one root operand", async () => {
  const dir = join(allowedRoot, "sub");
  const started = await recordStarts(async () => {
    await searchPaths(dir, "MARK_OWN_OUTSIDE");
  });
  const grep = started[0][0];
  const secretNames = [
    ".env",
    ".env.*",
    "*.pem",
    "*.key",
    "*.p12",
    "*.pfx",
    "*.pkcs12",
    "*.keystore",
    "*.jks",
    "id_rsa*",
    "id_dsa*",
    "id_ecdsa*",
    "id_ed25519*",
    "*.ppk",
    ".netrc",
    ".git-credentials",
    ".npmrc",
    ".pypirc",
    ".htpasswd",
    "*token*",
    "*secret*",
    "*credential*",
    "*password*",
    "*.kdbx",
  ];
  const folders = [
    ".deckterm-trash",
    ".git",
    "node_modules",
    "dist",
    "build",
    ".next",
    "out",
    "target",
    "coverage",
    ".cache",
  ].map((name) => `--exclude-dir=${name}`);
  expect(started).toEqual([
    [
      grep,
      "-rnIZ",
      "-F",
      ...secretNames.map((glob) => `--exclude=${glob}`),
      ...folders,
      "-e",
      "MARK_OWN_OUTSIDE",
      dir,
    ],
    [
      grep,
      "-rlIZ",
      "-F",
      ...secretNames.map((glob) => `--include=${glob}`),
      ...folders,
      "-e",
      "MARK_OWN_OUTSIDE",
      dir,
    ],
  ]);
});

test("the operands of a search: the root alone, or everything in it but the state folder", async () => {
  const { searchOperands } = await import("./server");
  const root = await mkdtemp(join(allowedRoot, "operands-"));
  const state = join(root, "a", "state");
  await mkdir(join(state, "logs"), { recursive: true });
  await mkdir(join(root, "a", "folder"));
  await mkdir(join(root, "node_modules"));
  await writeFile(join(root, "file.txt"), "x\n");
  await symlink(outsideDir, join(root, "link"));
  const list = async (...args: Parameters<typeof searchOperands>) =>
    (await searchOperands(...args)).sort();
  try {
    // Not below the root: beside it, the root itself, above it.
    for (const elsewhere of [stateDir, root, allowedRoot, `${root}-x`]) {
      expect(await list(root, [elsewhere], [allowedRoot])).toEqual([root]);
    }
    // Below an excluded folder grep never gets to the state folder. A root of
    // such a name is searched itself: alone it is given with a slash at its
    // end, which keeps grep from comparing its name.
    const build = join(root, "build");
    await mkdir(join(build, "state"), { recursive: true });
    await writeFile(join(build, "file.txt"), "x\n");
    expect(await list(root, [join(build, "state")], [allowedRoot])).toEqual([
      root,
    ]);
    expect(await list(build, [join(build, "state")], [allowedRoot])).toEqual([
      join(build, "file.txt"),
    ]);
    expect(await list(build, [stateDir], [allowedRoot])).toEqual([`${build}/`]);
    expect(
      await list(build, [join(build, "state")], [allowedRoot], {
        maxEntries: 1,
        maxBytes: 1024,
      }),
    ).toEqual([`${build}/`]);
    const around = [join(root, "a", "folder"), join(root, "file.txt")];
    expect(await list(root, [state], [allowedRoot])).toEqual(around);
    // Two state folders are both left out.
    expect(
      await list(root, [state, join(root, "a", "folder")], [allowedRoot]),
    ).toEqual([join(root, "file.txt")]);
    // What the file routes open inside the state folder stays searched: the
    // task worktrees, and an allowed root that lies in it or is the folder.
    await mkdir(join(state, "worktrees", "task-1"), { recursive: true });
    await mkdir(join(state, "shared"));
    expect(
      await list(
        root,
        [state],
        [allowedRoot, join(state, "shared"), join(state, "worktrees", "task-1")],
      ),
    ).toEqual(
      [...around, join(state, "shared"), join(state, "worktrees")].sort(),
    );
    expect(await list(root, [state], [allowedRoot, state])).toEqual([root]);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("the operands of a search: the bound also holds when the state folder adds more than one operand", async () => {
  const { searchOperands } = await import("./server");
  const root = await mkdtemp(join(allowedRoot, "operand-count-"));
  const state = join(root, "state");
  const shared = join(state, "shared");
  const worktrees = join(state, "worktrees");
  for (const folder of [shared, worktrees]) {
    await mkdir(folder, { recursive: true });
  }
  await writeFile(join(root, "file.txt"), "x\n");
  const list = (maxEntries: number) =>
    searchOperands(root, [state], [allowedRoot, shared], {
      maxEntries,
      maxBytes: 1024 * 1024,
    });
  try {
    // Two entries are read, the file and the state folder, and they give
    // three operands: the file and two folders of the state folder.
    expect((await list(3)).sort()).toEqual([
      join(root, "file.txt"),
      shared,
      worktrees,
    ]);
    expect(await list(2)).toEqual([root]);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("the operands of a search: too many entries or too long a list falls back to the root alone", async () => {
  const { searchOperands } = await import("./server");
  const root = await mkdtemp(join(allowedRoot, "operand-bounds-"));
  const state = join(root, "state");
  await mkdir(state);
  const files = ["one.txt", "two.txt"].map((name) => join(root, name));
  for (const file of files) await writeFile(file, "x\n");
  const roots = [allowedRoot];
  // Each operand takes its bytes and the byte that ends it.
  const bytes = files.reduce((sum, file) => sum + Buffer.byteLength(file) + 1, 0);
  try {
    // Three entries are read: the two files and the state folder.
    const fits = { maxEntries: 3, maxBytes: bytes };
    expect((await searchOperands(root, [state], roots, fits)).sort()).toEqual(
      files,
    );
    for (const tight of [
      { ...fits, maxEntries: 2 },
      { ...fits, maxBytes: bytes - 1 },
    ]) {
      expect(await searchOperands(root, [state], roots, tight)).toEqual([root]);
    }
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

// ── Everyday slice E5: a cut-short search says so; hidden files are counted ──

test("a search that a newer search of the same person stops answers as cut short", async () => {
  // GNU grep takes many seconds for a back-referencing pattern on a long line,
  // so the first search is still running when the second one arrives.
  const slowDir = join(allowedRoot, "slow-grep");
  await mkdir(slowDir, { recursive: true });
  await writeFile(join(slowDir, "long.txt"), "abcdefghij".repeat(300) + "\n");
  try {
    const started = Date.now();
    const first = search({
      cwd: slowDir,
      query: "^(.*)(.*)\\2\\1\\1$",
      regex: true,
    });
    await new Promise((r) => setTimeout(r, 400));
    const second = await search({
      cwd: join(allowedRoot, "sub"),
      query: "NEEDLE_MARKER",
    });
    expect(second.status).toBe(200);
    const res = await first;
    expect(res.status).toBe(200);
    const data = (await res.json()) as any;
    // Stopped by the newer search, not by the 5-second limit.
    expect(Date.now() - started).toBeLessThan(4000);
    expect(data.truncated).toBe(true);
    expect(data.superseded).toBe(true);
    // The count of hidden files of a stopped search is not complete either.
    expect(data.leftOut.complete).toBe(false);
  } finally {
    await rm(slowDir, { recursive: true, force: true });
  }
}, 20000);

test("files left out because their names look like secrets are counted, never named", async () => {
  const res = await search({ cwd: allowedRoot, query: "NEEDLE_MARKER" });
  expect(res.status).toBe(200);
  const data = (await res.json()) as any;
  // .env, .ENV, app_token.txt, id_rsa, ID_RSA, github-token.txt, token.json,
  // secrets/notes.txt, vault.gpg, pub.asc and .kube/config all hold the marker.
  expect(data.leftOut).toEqual({
    count: 11,
    reason: "secret_name",
    complete: true,
  });
  const text = JSON.stringify(data);
  for (const name of [
    ".env",
    ".ENV",
    "app_token",
    "id_rsa",
    "ID_RSA",
    "github-token",
    "token.json",
    "/secrets/",
    "vault.gpg",
    "pub.asc",
    ".kube",
  ]) {
    expect(text).not.toContain(name);
  }
});

test("a big secret-named file with one long matching line neither cuts the search short nor leaks", async () => {
  // A tokenizer.json with one very long line is common on a machine-learning
  // server; its matching line is over the 2 MB output budget.
  const dir = join(allowedRoot, "big-secret-name");
  await mkdir(dir, { recursive: true });
  await writeFile(join(dir, "tokenizer.json"), "x".repeat(2 * 1024 * 1024 + 100) + " MARK_E5_BIG " + "y".repeat(1000) + "\n");
  await writeFile(join(dir, "plain.txt"), "an ordinary MARK_E5_BIG line\n");
  try {
    const res = await search({ cwd: dir, query: "MARK_E5_BIG" });
    expect(res.status).toBe(200);
    const data = (await res.json()) as any;
    expect(data.truncated).toBe(false);
    expect(data.matches.map((m: any) => m.path.split("/").pop())).toEqual([
      "plain.txt",
    ]);
    expect(data.leftOut).toEqual({
      count: 1,
      reason: "secret_name",
      complete: true,
    });
    expect(JSON.stringify(data)).not.toContain("tokenizer");
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("each hidden file is counted once, whichever pass found it", async () => {
  // Token.JS and .ENV slip past the case-sensitive name globs and are dropped
  // by the server-side check; app_token.txt is hidden by the globs and found
  // by the names-only pass.
  const dir = join(allowedRoot, "mixed-case-names");
  await mkdir(dir, { recursive: true });
  for (const name of ["Token.JS", ".ENV", "app_token.txt", "plain.txt"]) {
    await writeFile(join(dir, name), "x MARK_E5_CASE\n");
  }
  try {
    const res = await search({ cwd: dir, query: "MARK_E5_CASE" });
    expect(res.status).toBe(200);
    const data = (await res.json()) as any;
    expect(data.matches).toHaveLength(1);
    expect(data.leftOut).toEqual({
      count: 3,
      reason: "secret_name",
      complete: true,
    });
    const text = JSON.stringify(data);
    for (const name of ["Token.JS", ".ENV", "app_token"]) {
      expect(text).not.toContain(name);
    }
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("a search that reaches its result cap answers without waiting for the count pass", async () => {
  // The names-only count pass is made slow (a back-referencing pattern on a
  // long line of a secret-named file runs far longer than the 5-second search
  // limit), while the main pass is fast and reaches maxResults at once.
  const dir = join(allowedRoot, "cap-vs-count");
  await mkdir(dir, { recursive: true });
  await writeFile(join(dir, "one.txt"), "MARK_E5_CAP one\n");
  await writeFile(join(dir, "two.txt"), "MARK_E5_CAP two\n");
  await writeFile(join(dir, "slow_token.txt"), "abcdefghij".repeat(300) + "\n");
  const realSpawn = Bun.spawn;
  const countProcs: any[] = [];
  const spy = spyOn(Bun, "spawn").mockImplementation(((
    args: any,
    opts: any,
  ) => {
    if (
      Array.isArray(args) &&
      args.includes("MARK_E5_CAP") &&
      args.includes("-rlIZ")
    ) {
      const slowed = args.map((a: string) =>
        a === "-F" ? "-E" : a === "MARK_E5_CAP" ? "^(.*)(.*)\\2\\1\\1$" : a,
      );
      const p = realSpawn(slowed, opts);
      countProcs.push(p);
      return p;
    }
    return realSpawn(args, opts);
  }) as any);
  try {
    const started = Date.now();
    const res = await search({ cwd: dir, query: "MARK_E5_CAP", maxResults: 1 });
    const elapsed = Date.now() - started;
    expect(res.status).toBe(200);
    const data = (await res.json()) as any;
    expect(data.truncated).toBe(true);
    expect(data.leftOut.complete).toBe(false);
    expect(countProcs).toHaveLength(1);
    // The count pass was stopped (killed), not left to end by itself.
    expect(countProcs[0].signalCode).not.toBeNull();
    // Without the early stop the answer waits for the 5-second limit.
    expect(elapsed).toBeLessThan(2500);
  } finally {
    spy.mockRestore();
    await rm(dir, { recursive: true, force: true });
  }
}, 20000);

// ── Slice E5 review fixes ───────────────────────────────────────────────────

test("the hidden-file count verifies every candidate of both sources once", async () => {
  const { countSecretNamedFiles } = await import("./server");
  const resolver = async (p: string) => (p.includes("/outside/") ? null : p);
  const result = await countSecretNamedFiles(
    // from the main pass: a variant, and one the resolver refuses
    ["/r/Token.JS", "/r/outside/.env", "/r/both_token.txt"],
    // from the names-only pass: one also reported by the main pass
    ["/r/both_token.txt", "/r/app_secret.txt", "/r/plain.txt"],
    resolver,
  );
  // Token.JS, both_token.txt (once), app_secret.txt; the refused one and the
  // file whose name does not look like a secret are not counted.
  expect(result).toEqual({ count: 3, complete: true });
});

test("the hidden-file count verifies at most a fixed number of candidates", async () => {
  const { countSecretNamedFiles } = await import("./server");
  const many = Array.from({ length: 2001 }, (_, i) => `/r/f${i}_token.txt`);
  let calls = 0;
  const result = await countSecretNamedFiles(many, [], async (p: string) => {
    calls++;
    return p;
  });
  expect(result).toEqual({ count: 2000, complete: false });
  expect(calls).toBe(2000);
});

test("a secret-named file the count pass cannot read makes the count not complete", async () => {
  if (typeof process.getuid === "function" && process.getuid() === 0) return; // root reads everything
  const dir = join(allowedRoot, "unreadable-name");
  await mkdir(dir, { recursive: true });
  await writeFile(join(dir, "one.txt"), "MARK_E5_UNREAD one\n");
  await writeFile(join(dir, "two.txt"), "MARK_E5_UNREAD two\n");
  const locked = join(dir, "locked_token.txt");
  await writeFile(locked, "MARK_E5_UNREAD hidden\n");
  await chmod(locked, 0o000);
  try {
    const res = await search({ cwd: dir, query: "MARK_E5_UNREAD" });
    expect(res.status).toBe(200);
    const data = (await res.json()) as any;
    expect(data.truncated).toBe(false);
    expect(
      data.matches.map((m: any) => m.path.split("/").pop()).sort(),
    ).toEqual(["one.txt", "two.txt"]);
    expect(data.leftOut.complete).toBe(false);
  } finally {
    await chmod(locked, 0o600);
    await rm(dir, { recursive: true, force: true });
  }
});

test("a file the main pass cannot read, with a name only the server-side rule catches, makes the count not complete", async () => {
  if (typeof process.getuid === "function" && process.getuid() === 0) return; // root reads everything
  // The case-sensitive name globs miss LOCKED_TOKEN.TXT, so the names-only
  // pass never opens it and ends cleanly; the main pass cannot read it
  // (grep exit code 2), so a variant it would have counted may be missing.
  const dir = join(allowedRoot, "unreadable-variant");
  await mkdir(dir, { recursive: true });
  await writeFile(join(dir, "one.txt"), "MARK_J2_UNREAD one\n");
  await writeFile(join(dir, "two.txt"), "MARK_J2_UNREAD two\n");
  const locked = join(dir, "LOCKED_TOKEN.TXT");
  await writeFile(locked, "MARK_J2_UNREAD hidden\n");
  await chmod(locked, 0o000);
  try {
    const res = await search({ cwd: dir, query: "MARK_J2_UNREAD" });
    expect(res.status).toBe(200);
    const data = (await res.json()) as any;
    expect(data.truncated).toBe(false);
    expect(
      data.matches.map((m: any) => m.path.split("/").pop()).sort(),
    ).toEqual(["one.txt", "two.txt"]);
    expect(data.leftOut.complete).toBe(false);
  } finally {
    await chmod(locked, 0o600);
    await rm(dir, { recursive: true, force: true });
  }
});

test("a count pass that cannot start leaves a working search and nothing running", async () => {
  const dir = join(allowedRoot, "count-spawn-fails");
  await mkdir(dir, { recursive: true });
  await writeFile(join(dir, "one.txt"), "MARK_E5_NOSPAWN one\n");
  const realSpawn = Bun.spawn;
  const started: any[] = [];
  const spy = spyOn(Bun, "spawn").mockImplementation(((
    args: any,
    opts: any,
  ) => {
    if (
      Array.isArray(args) &&
      args.includes("MARK_E5_NOSPAWN") &&
      args.includes("-rlIZ")
    ) {
      throw new Error("EMFILE: too many open files (test)");
    }
    const p = realSpawn(args, opts);
    started.push(p);
    return p;
  }) as any);
  try {
    const res = await search({ cwd: dir, query: "MARK_E5_NOSPAWN" });
    expect(res.status).toBe(200);
    const data = (await res.json()) as any;
    expect(data.matches.map((m: any) => m.path.split("/").pop())).toEqual([
      "one.txt",
    ]);
    expect(data.leftOut.complete).toBe(false);
    expect(started.length).toBeGreaterThan(0);
    expect(started.every((p) => p.exitCode !== null || p.signalCode !== null)).toBe(true);
  } finally {
    spy.mockRestore();
  }
  try {
    const next = await search({ cwd: dir, query: "MARK_E5_NOSPAWN" });
    expect(next.status).toBe(200);
    const data = (await next.json()) as any;
    expect(data.matches).toHaveLength(1);
    expect(data.leftOut.complete).toBe(true);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("a search stopped by a newer one that then fails still answers as stopped", async () => {
  const slowDir = join(allowedRoot, "slow-then-fail");
  await mkdir(slowDir, { recursive: true });
  await writeFile(join(slowDir, "long.txt"), "abcdefghij".repeat(300) + "\n");
  const realSpawn = Bun.spawn;
  const spy = spyOn(Bun, "spawn").mockImplementation(((
    args: any,
    opts: any,
  ) => {
    if (Array.isArray(args) && args.includes("MARK_E5_FAILNEXT")) {
      throw new Error("EMFILE: too many open files (test)");
    }
    return realSpawn(args, opts);
  }) as any);
  try {
    const first = search({ cwd: slowDir, query: "^(.*)(.*)\\2\\1\\1$", regex: true });
    await new Promise((r) => setTimeout(r, 400));
    // The newer search stops the first one, then fails to start its own grep.
    const second = await search({ cwd: slowDir, query: "MARK_E5_FAILNEXT" });
    expect(second.status).toBe(500);
    const res = await first;
    expect(res.status).toBe(200);
    const data = (await res.json()) as any;
    expect(data.superseded).toBe(true);
    expect(data.truncated).toBe(true);
  } finally {
    spy.mockRestore();
    await rm(slowDir, { recursive: true, force: true });
  }
}, 20000);


// ── Everyday slice F1: a refused pattern, a line break in a file name ───────

test("a regular expression grep refuses answers with grep's reason; an unreadable file does not", async () => {
  const res = await search({ cwd: allowedRoot, query: "NEEDLE(", regex: true });
  expect(res.status).toBe(400);
  const data = (await res.json()) as any;
  expect(data.reason).toBe("invalid_pattern");
  expect(data.error).toContain("not valid");
  expect(data.error).toContain("Unmatched");
  expect(data.error).not.toContain("\n");
  expect(data.error).not.toContain(allowedRoot);
  expect(data.error).not.toContain("/");

  // grep also ends with exit code 2 when it cannot read a file; with nothing
  // found elsewhere that is still a plain empty answer, not a refused pattern.
  const dir = await mkdtemp(join(allowedRoot, "unreadable-"));
  const locked = join(dir, "locked.txt");
  await writeFile(locked, "NEEDLE_F1_LOCKED\n");
  await chmod(locked, 0o000);
  try {
    const plain = await search({ cwd: dir, query: "NEEDLE_F1_LOCKED" });
    if (process.getuid?.() !== 0) {
      expect(plain.status).toBe(200);
      const body = (await plain.json()) as any;
      expect(body.matches).toEqual([]);
    }
  } finally {
    await chmod(locked, 0o600);
  }
});

test("a file whose name holds a line break is found under its own name and counted when hidden", async () => {
  const dir = await mkdtemp(join(allowedRoot, "nlname-"));
  await writeFile(join(dir, "two\nlines.txt"), "x\ny NEEDLE_F1_NLSEARCH\n");
  // A secret-like name the case-sensitive name globs miss: the main pass
  // reads it and the server-side rule drops and counts it.
  await writeFile(join(dir, "My\nPassword.TXT"), "NEEDLE_F1_NLSEARCH\n");
  const res = await search({ cwd: dir, query: "NEEDLE_F1_NLSEARCH" });
  expect(res.status).toBe(200);
  const data = (await res.json()) as any;
  expect(data.matches).toEqual([
    {
      path: join(dir, "two\nlines.txt"),
      line: 2,
      text: "y NEEDLE_F1_NLSEARCH",
    },
  ]);
  expect(data.truncated).toBe(false);
  expect(data.leftOut).toEqual({
    count: 1,
    reason: "secret_name",
    complete: true,
  });
  expect(JSON.stringify(data)).not.toContain("Password");
});

// ── Review of tree K, item 4: a refused pattern is decided without reading
// the traversal's error output (it names files, also with line breaks) ──────

test("a valid pattern in a folder with an unreadable file whose name holds a line break answers No results and names nothing", async () => {
  if (process.getuid?.() === 0) return; // root reads every file
  const dir = await mkdtemp(join(allowedRoot, "unreadable-nl-"));
  const locked = join(dir, "private\nsensitive-name.txt");
  await writeFile(locked, "nothing to find here\n");
  await chmod(locked, 0o000);
  try {
    const res = await search({ cwd: dir, query: "NEEDLE_K4_ABSENT" });
    expect(res.status).toBe(200);
    const body = (await res.json()) as any;
    expect(body.matches).toEqual([]);
    const text = JSON.stringify(body);
    expect(text).not.toContain("sensitive-name");
    expect(text).not.toContain("private");
    expect(text).not.toContain("Permission denied");
    expect(body.reason).toBeUndefined();
  } finally {
    await chmod(locked, 0o600);
  }
});

test("a refused pattern is checked alone: the same grep and pattern options, empty input, no file argument", async () => {
  const realSpawn = Bun.spawn;
  const started: string[][] = [];
  const spy = spyOn(Bun, "spawn").mockImplementation(((
    args: any,
    opts: any,
  ) => {
    if (Array.isArray(args)) started.push([...args]);
    return realSpawn(args, opts);
  }) as any);
  try {
    const res = await search({ cwd: allowedRoot, query: "NEEDLE_K4(", regex: true });
    expect(res.status).toBe(400);
    const data = (await res.json()) as any;
    expect(data.reason).toBe("invalid_pattern");
    expect(data.error).toContain("Unmatched");
    expect(data.error).not.toContain(allowedRoot);
  } finally {
    spy.mockRestore();
  }
  const main = started.find((a) => a.includes("-rnIZ") && a.includes("NEEDLE_K4("));
  expect(main).toBeDefined();
  const checks = started.filter(
    (a) => a.includes("NEEDLE_K4(") && !a.some((x) => x.startsWith("-r")),
  );
  expect(checks).toEqual([[main![0], "-E", "-e", "NEEDLE_K4("]]);
});
