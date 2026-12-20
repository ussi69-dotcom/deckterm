import { ApiRequest as Request } from "./test-support/api-request";
import { afterAll, beforeAll, expect, test } from "bun:test";
import { mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import {
  bootstrapFirstAdmin,
  initializeFoundationState,
} from "./services/foundation-state";

// A NUL character in a value that DeckTerm hands to a program as an argument
// (a search query, a commit or stash message, a path for git): Bun.spawn
// refuses such an argument with a TypeError. The request gets a plain 400
// with DeckTerm's own message, the program is not started, and nothing
// changes. Shares the module-level foundation-state singleton, so this file
// runs as its own chained `bun test` invocation in package.json.

let stateDir: string;
let allowedRoot: string;
let repo: string;
let app: { fetch: (req: Request) => Response | Promise<Response> };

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
  stateDir = await mkdtemp(join(home, ".deckterm-nul-state-"));
  allowedRoot = await mkdtemp(join(home, ".deckterm-nul-root-"));
  repo = join(allowedRoot, "repo");
  await git(allowedRoot, "init", "-b", "main", "repo");
  await git(repo, "config", "user.email", "test@deckterm.local");
  await git(repo, "config", "user.name", "DeckTerm Test");
  await writeFile(join(repo, "a.txt"), "one\n");
  await git(repo, "add", ".");
  await git(repo, "commit", "-m", "initial");

  process.env.DECKTERM_STATE_DIR = stateDir;
  process.env.ALLOWED_FILE_ROOTS = allowedRoot;
  process.env.DECKTERM_RUNTIME_ENV = "development";
  // Same env isolation as foundation-c2.test.ts (see 5fcd118).
  delete process.env.DECKTERM_PUBLISH_MODE;
  delete process.env.DECKTERM_LEGACY_NO_BOOTSTRAP;
  delete process.env.CF_ACCESS_REQUIRED;

  const state = await initializeFoundationState({
    stateDir,
    allowedFileRoots: [allowedRoot],
    env: {},
  });
  const token = (await readFile(join(stateDir, "bootstrap-token"), "utf8")).trim();
  const bootstrapped = await bootstrapFirstAdmin({
    state,
    stateDir,
    actorUserId: "anonymous",
    actorEmail: "anonymous",
    token,
    authIdentity: { provider: "cloudflare_access", providerSubject: "anonymous" },
    env: {},
  });
  if (!bootstrapped.ok) {
    throw new Error(`test bootstrap failed: ${bootstrapped.error}`);
  }
  state.db.close();
  app = (await import("./server")).createWebApp();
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

async function plain400(res: Response): Promise<{ error?: string; message?: string }> {
  const text = await res.text();
  expect(res.status, text).toBe(400);
  expect(text).not.toContain("TypeError");
  expect(text).not.toContain("ERR_INVALID_ARG_VALUE");
  return JSON.parse(text);
}

test("a search or replace query with a NUL character is a plain 400; one without still searches", async () => {
  expect((await plain400(await post("/api/files/search", { cwd: repo, query: "on\0e" }))).error).toBe(
    "Query holds a NUL character",
  );
  expect(
    (
      await plain400(
        await post("/api/files/replace", { cwd: repo, query: "on\0e", replacement: "x", preview: true }),
      )
    ).error,
  ).toBe("Query holds a NUL character");
  const found = await post("/api/files/search", { cwd: repo, query: "one" });
  expect(found.status).toBe(200);
  const foundBody = (await found.json()) as {
    matches: Array<{ path: string; line: number; text: string }>;
  };
  expect(foundBody.matches).toEqual([
    { path: join(await realpath(repo), "a.txt"), line: 1, text: "one" },
  ]);
});

// The paths end in a real file name before the NUL: a runtime that cut the
// argument there would hand git "a.txt" and "b.txt", and the checks at the end
// would see the discard, the stage and the unstage.
test("a git message or path with a NUL character is a plain 400, the refused command is not started and nothing changes", async () => {
  const head = (await git(repo, "rev-parse", "HEAD")).trim();
  await writeFile(join(repo, "a.txt"), "changed\n");
  await writeFile(join(repo, "b.txt"), "two\n");
  await git(repo, "add", "b.txt");

  const commit = await plain400(await post("/api/git/commit", { cwd: repo, message: "msg\0hidden" }));
  expect(commit.message).toBe("git was not run: a value holds a NUL character");
  const stash = await plain400(await post("/api/git/stash", { cwd: repo, action: "push", message: "m\0x" }));
  expect(stash.message).toBe("git was not run: a value holds a NUL character");
  const discard = await plain400(
    await post("/api/git/discard", { cwd: repo, paths: ["a.txt\0suffix"], confirm: true }),
  );
  const stage = await plain400(await post("/api/git/stage", { cwd: repo, paths: ["a.txt\0suffix"] }));
  const unstage = await plain400(await post("/api/git/unstage", { cwd: repo, paths: ["b.txt\0suffix"] }));
  for (const refused of [discard, stage, unstage]) {
    expect(refused.message).toBe("git was not run: a value holds a NUL character");
  }

  expect((await git(repo, "rev-parse", "HEAD")).trim()).toBe(head);
  expect(await git(repo, "stash", "list")).toBe("");
  expect(await readFile(join(repo, "a.txt"), "utf8")).toBe("changed\n");
  expect(await git(repo, "status", "--porcelain")).toBe(" M a.txt\nA  b.txt\n");
});
