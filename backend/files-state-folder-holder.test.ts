import { ApiRequest as Request } from "./test-support/api-request";
import { afterAll, beforeAll, expect, test } from "bun:test";
import {
  lstat,
  mkdir,
  mkdtemp,
  readFile,
  rm,
  stat,
  symlink,
  writeFile,
} from "node:fs/promises";
import { join } from "node:path";
import { Database } from "bun:sqlite";
import {
  bootstrapFirstAdmin,
  initializeFoundationState,
} from "./services/foundation-state";

// A folder that holds DeckTerm's own state folder is never renamed, moved or
// put in the Trash by the file routes (services/state-folder-guard.ts,
// holdsStateFolder). The layout here is not the default one: the allowed
// root lies above the state folder's parent (an installer's --state-dir, or
// a wide ALLOWED_FILE_ROOTS), so the folders "srv" and "srv/data" lie
// between the root and the state folder. Moving one of them would take the
// live state folder along, and after a rename the state folder would lie
// at a path the rule of the file routes no longer knows. This file uses the
// module-level foundation-state singleton, so it runs as its own chained
// `bun test` invocation in package.json (right after
// files-state-folder.test.ts, whose setup it mirrors).

let allowedRoot: string;
let stateDir: string; // <allowedRoot>/srv/data/deckterm-state
let app: { fetch: (req: Request) => Response | Promise<Response> };

beforeAll(async () => {
  const home = process.env.HOME || "/tmp";
  allowedRoot = await mkdtemp(join(home, ".deckterm-holder-root-"));
  stateDir = join(allowedRoot, "srv", "data", "deckterm-state");

  await mkdir(join(allowedRoot, "work"), { recursive: true });
  await writeFile(join(allowedRoot, "work", "notes.txt"), "needle in work\n");
  await mkdir(join(allowedRoot, "srv", "data", "other"), { recursive: true });
  await writeFile(
    join(allowedRoot, "srv", "data", "other", "keep.txt"),
    "keep\n",
  );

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

  await writeFile(join(stateDir, "inside.txt"), "needle in state\n");
  // A link inside the root that leads to the folder holding the state folder.
  await symlink(
    join(allowedRoot, "srv"),
    join(allowedRoot, "work", "link-to-srv"),
  );

  const { createWebApp } = await import("./server");
  app = createWebApp();
});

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

function del(path: string) {
  return app.fetch(
    new Request(
      `http://deckterm.test/api/files?path=${encodeURIComponent(path)}`,
      { method: "DELETE" },
    ),
  );
}

// Trash rows of the server's database, whatever their status (a folder
// moved and put back leaves a "restored" row the Trash listing does not
// show): all of them, or those of one path relative to the root.
function trashRows(relPath?: string): number {
  const db = new Database(join(stateDir, "deckterm.db"), { readonly: true });
  try {
    const table = db
      .query(
        "SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'file_trash_items'",
      )
      .get();
    if (!table) return 0;
    const row =
      relPath === undefined
        ? db.query("SELECT count(*) AS n FROM file_trash_items").get()
        : db
            .query(
              "SELECT count(*) AS n FROM file_trash_items WHERE original_rel_path = ?",
            )
            .get(relPath);
    return (row as { n: number }).n;
  } finally {
    db.close();
  }
}

// A rename changes a folder's ctime and a move to another file system its
// inode, so the same inode and ctime say the folder never moved, not even
// into the Trash and back.
async function identity(path: string) {
  const st = await stat(path);
  return { path, ino: st.ino, ctimeMs: st.ctimeMs };
}

async function snapshot(paths: string[]) {
  return {
    folders: await Promise.all(paths.map(identity)),
    trash: trashRows(),
  };
}

async function expectNothingMoved(before: Awaited<ReturnType<typeof snapshot>>) {
  for (const folder of before.folders) {
    expect(await identity(folder.path)).toEqual(folder);
  }
  expect(trashRows()).toBe(before.trash);
  expect(await readFile(join(stateDir, "inside.txt"), "utf8")).toBe(
    "needle in state\n",
  );
}

async function expectHolderRefusal(res: Response) {
  expect(res.status).toBe(403);
  expect(await res.json()).toEqual({
    error: "This folder holds DeckTerm's own state folder",
    reason: "holds_state_folder",
  });
}

async function missing(path: string) {
  return (await lstat(path).catch(() => null)) === null;
}

// ── what stays as it was ───────────────────────────────────────────────────

test("a file in the allowed root is read, a file of the state folder is not", async () => {
  const notes = await get(
    "/api/files/content",
    "path",
    join(allowedRoot, "work", "notes.txt"),
  );
  expect(notes.status).toBe(200);
  expect(((await notes.json()) as { content: string }).content).toBe(
    "needle in work\n",
  );
  const inside = await get(
    "/api/files/content",
    "path",
    join(stateDir, "inside.txt"),
  );
  expect(inside.status).toBe(403);
  expect(await inside.text()).not.toContain("needle in state");
});

test("a folder beside the state folder is renamed and deleted as before", async () => {
  const other = join(allowedRoot, "srv", "data", "other");
  const renamed = join(allowedRoot, "srv", "data", "other-renamed");
  const state = await identity(stateDir);
  const rename = await post("/api/files/rename", { from: other, to: renamed });
  expect(rename.status).toBe(200);
  expect(await readFile(join(renamed, "keep.txt"), "utf8")).toBe("keep\n");
  const trashBefore = trashRows();
  const remove = await del(renamed);
  expect(remove.status).toBe(200);
  expect(await missing(renamed)).toBe(true);
  expect(trashRows()).toBe(trashBefore + 1);
  expect(trashRows("srv/data/other-renamed")).toBe(1);
  expect(await identity(stateDir)).toEqual(state);
});

test("a fresh folder in the root is renamed and deleted as before", async () => {
  const fresh = join(allowedRoot, "work", "fresh");
  const moved = join(allowedRoot, "work", "fresh-moved");
  await mkdir(fresh);
  await writeFile(join(fresh, "a.txt"), "a\n");
  const rename = await post("/api/files/rename", { from: fresh, to: moved });
  expect(rename.status).toBe(200);
  expect(await readFile(join(moved, "a.txt"), "utf8")).toBe("a\n");
  const remove = await del(moved);
  expect(remove.status).toBe(200);
  expect(await missing(moved)).toBe(true);
  expect(trashRows("work/fresh-moved")).toBe(1);
});

test("an upload named like the folder that holds the state folder, with replace, answers that a folder has the name and moves nothing", async () => {
  const before = await snapshot([join(allowedRoot, "srv"), stateDir]);
  const form = new FormData();
  form.append("file", new File(["uploaded\n"], "srv"));
  const query = new URLSearchParams({ path: allowedRoot, onExists: "replace" });
  const res = await app.fetch(
    new Request(`http://deckterm.test/api/files/upload?${query}`, {
      method: "POST",
      body: form,
    }),
  );
  expect(res.status).toBe(409);
  const body = (await res.json()) as Record<string, unknown>;
  expect(body).toMatchObject({
    reason: "upload_exists",
    existingKind: "dir",
    choices: ["keep_both"],
  });
  expect(body.trashItemId).toBeUndefined();
  await expectNothingMoved(before);
  expect(trashRows("srv")).toBe(0);
});

// ── a folder that holds the state folder ───────────────────────────────────
// Without the rule these requests move the live state folder, and every test
// after the first of them would fail for that reason: they come last.

test("a folder that holds the state folder is not moved to the Trash", async () => {
  for (const rel of ["srv", "srv/data"]) {
    const folder = join(allowedRoot, rel);
    const before = await snapshot([folder, stateDir]);
    await expectHolderRefusal(await del(folder));
    await expectNothingMoved(before);
    expect(trashRows(rel)).toBe(0);
  }
});

test("a folder that holds the state folder is not renamed, and not moved to another folder", async () => {
  const cases = [
    ["srv", "srv-moved"],
    ["srv/data", "srv/data-moved"],
    ["srv/data", "work/data"],
  ];
  for (const [fromRel, toRel] of cases) {
    const from = join(allowedRoot, fromRel);
    const to = join(allowedRoot, toRel);
    const before = await snapshot([from, stateDir]);
    await expectHolderRefusal(
      await post("/api/files/rename", { from, to }),
    );
    await expectNothingMoved(before);
    expect(await missing(to)).toBe(true);
  }
});

test("a link to a folder that holds the state folder moves nothing either", async () => {
  // Without per-user isolation resolveAllowedPath resolves the link, so a
  // delete or rename of the link's path acts on the real folder it leads to
  // ("srv"), not on the link: both are refused by the same rule.
  const link = join(allowedRoot, "work", "link-to-srv");
  const linkTo = join(allowedRoot, "work", "link-renamed");
  const linkBefore = await lstat(link);
  const before = await snapshot([join(allowedRoot, "srv"), stateDir]);
  await expectHolderRefusal(await del(link));
  await expectNothingMoved(before);
  await expectHolderRefusal(
    await post("/api/files/rename", { from: link, to: linkTo }),
  );
  await expectNothingMoved(before);
  expect(await missing(linkTo)).toBe(true);
  const linkAfter = await lstat(link);
  expect(linkAfter.isSymbolicLink()).toBe(true);
  expect(linkAfter.ino).toBe(linkBefore.ino);
  expect(trashRows("srv")).toBe(0);
  expect(trashRows("work/link-to-srv")).toBe(0);
});
