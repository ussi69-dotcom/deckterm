import { ApiRequest as Request } from "./test-support/api-request";
import { afterAll, beforeAll, expect, test } from "bun:test";
import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import {
  bootstrapFirstAdmin,
  initializeFoundationState,
} from "./services/foundation-state";

// The Git panel in a subfolder of a repository whose top folder lies ABOVE the
// granted folder. git prints status paths from that top folder; the page
// builds each file's place from the top folder the status answer names and
// lets the file routes decide: a file inside the granted folder opens, one
// outside gets their explained refusal, and the subfolder's file of the same
// name is never reached by mistake. The granted folder differs from the one
// in git-actions.test.ts, and the foundation state is one per process, so
// this file runs as its own chained `bun test` call in package.json.

// The page's own join (web/git-scm.js), as the Git panel calls it.
const { gitStatusTop, gitTopFilePath } = require("../web/git-scm.js");

let stateDir: string;
let base: string; // the repository's top folder, above the granted folder
let grant: string; // the granted folder
let sub: string; // the panel's folder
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
  stateDir = await mkdtemp(join(home, ".deckterm-gittop-state-"));
  base = await realpath(await mkdtemp(join(home, ".deckterm-gittop-repo-")));
  grant = join(base, "grant");
  sub = join(grant, "sub");
  await mkdir(sub, { recursive: true });
  await mkdir(join(base, "other"));

  await git(base, "init", "-b", "main");
  await git(base, "config", "user.email", "test@deckterm.local");
  await git(base, "config", "user.name", "DeckTerm Test");
  // a.txt at the top folder and a file of the same name in the subfolder.
  await writeFile(join(base, "a.txt"), "top one\n");
  await writeFile(join(sub, "a.txt"), "sub one\n");
  await writeFile(join(base, "other", "b.txt"), "other one\n");
  await git(base, "add", ".");
  await git(base, "commit", "-m", "base");
  await writeFile(join(base, "a.txt"), "top changed\n");
  await writeFile(join(sub, "a.txt"), "sub changed\n");

  process.env.DECKTERM_STATE_DIR = stateDir;
  process.env.ALLOWED_FILE_ROOTS = grant;
  process.env.DECKTERM_RUNTIME_ENV = "development";
  // Same env isolation as git-actions.test.ts.
  delete process.env.DECKTERM_PUBLISH_MODE;
  delete process.env.DECKTERM_LEGACY_NO_BOOTSTRAP;
  delete process.env.CF_ACCESS_REQUIRED;

  const state = await initializeFoundationState({
    stateDir,
    allowedFileRoots: [grant],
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
    [stateDir, base].map((d) => rm(d, { recursive: true, force: true })),
  );
});

function get(path: string, params: Record<string, string>) {
  return app.fetch(
    new Request(`http://deckterm.test${path}?${new URLSearchParams(params)}`),
  );
}

function putContent(path: string, content: string, expectedMtimeMs: number) {
  return app.fetch(
    new Request("http://deckterm.test/api/files/content", {
      method: "PUT",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ path, content, expectedMtimeMs }),
    }),
  );
}

// The status answer from the panel's folder, and the file place the page
// builds for a status path from it.
async function statusPlaces() {
  const res = await get("/api/git/status", { cwd: sub });
  expect(res.status).toBe(200);
  const status = (await res.json()) as any;
  const place = (path: string) => gitTopFilePath(sub, path, gitStatusTop(status));
  return { status, place };
}

async function expectExplainedRefusal(res: Response) {
  expect(res.status).toBe(403);
  const body = (await res.json()) as any;
  expect(body.error).toBe("Forbidden path");
  expect(body.reason).toBe("no_matching_root");
  expect(typeof body.message).toBe("string");
  expect(JSON.stringify(body)).not.toContain("sub changed");
}

test("status from the subfolder names git's top folder and says the path calls cannot start there", async () => {
  const { status } = await statusPlaces();
  expect(status.root).toBe(base);
  expect(status.rootInGrant).toBe(false);
  expect(status.files.map((f: any) => f.path).sort()).toEqual([
    "a.txt",
    "grant/sub/a.txt",
  ]);
});

test("Open: a status path reaches the file git means, inside the granted folder it opens, outside it is refused", async () => {
  const { place } = await statusPlaces();
  // a.txt is the top folder's file, outside the granted folder: refused with
  // the file routes' explanation, never the subfolder's a.txt.
  expect(place("a.txt")).toBe(join(base, "a.txt"));
  await expectExplainedRefusal(
    await get("/api/files/content", { path: place("a.txt") }),
  );
  const inside = await get("/api/files/content", {
    path: place("grant/sub/a.txt"),
  });
  expect(inside.status).toBe(200);
  expect(((await inside.json()) as any).content).toBe("sub changed\n");
});

test("diff read: the working-tree side of a status path is read from the file git means", async () => {
  const { place } = await statusPlaces();
  // The page reads the working-tree side through the file route; a refusal
  // makes it fall back to the patch view, which the server refuses with its
  // own reason for this folder.
  await expectExplainedRefusal(
    await get("/api/files/content", { path: place("a.txt") }),
  );
  const patch = await get("/api/git/diff", { cwd: sub, path: "a.txt" });
  expect(patch.status).toBe(409);
  expect(((await patch.json()) as any).reason).toBe("git_top_unavailable");
  const inside = await get("/api/files/content", {
    path: place("grant/sub/a.txt"),
  });
  expect(inside.status).toBe(200);
  expect(((await inside.json()) as any).content).toBe("sub changed\n");
});

test("resolve: the merge-conflict resolve reads and writes the file git means and never the subfolder's same-named file", async () => {
  const { place } = await statusPlaces();
  // Outside the granted folder: the read is refused, so the page stops
  // before it writes; a write there is refused too. Both files keep their text.
  await expectExplainedRefusal(
    await get("/api/files/content", { path: place("a.txt") }),
  );
  const refusedWrite = await putContent(place("a.txt"), "resolved\n", 0);
  expect(refusedWrite.status).toBe(403);
  expect(await readFile(join(base, "a.txt"), "utf8")).toBe("top changed\n");
  expect(await readFile(join(sub, "a.txt"), "utf8")).toBe("sub changed\n");

  // Inside the granted folder: the file git lists as grant/sub/a.txt is read
  // and written; staging from this folder is refused with its reason.
  const read = await get("/api/files/content", {
    path: place("grant/sub/a.txt"),
  });
  expect(read.status).toBe(200);
  const { mtimeMs } = (await read.json()) as any;
  const written = await putContent(place("grant/sub/a.txt"), "sub resolved\n", mtimeMs);
  expect(written.status).toBe(200);
  expect(await readFile(join(sub, "a.txt"), "utf8")).toBe("sub resolved\n");
  expect(await readFile(join(base, "a.txt"), "utf8")).toBe("top changed\n");
  const staged = await app.fetch(
    new Request("http://deckterm.test/api/git/resolve-stage", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        cwd: sub,
        paths: ["grant/sub/a.txt"],
        resolution: "ours",
      }),
    }),
  );
  expect(staged.status).toBe(409);
  expect(((await staged.json()) as any).reason).toBe("git_top_unavailable");
});

test("file history from the subfolder is refused with the reason instead of an empty list", async () => {
  for (const path of ["a.txt", "grant/sub/a.txt"]) {
    const res = await get("/api/git/log", { cwd: sub, path });
    expect(res.status).toBe(409);
    const body = (await res.json()) as any;
    expect(body.error).toBe("Git log failed");
    expect(body.reason).toBe("git_top_unavailable");
    expect(body.message).toContain("Open the Git panel in the repository's top folder.");
  }
});
