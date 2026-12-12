import { ApiRequest as Request } from "./test-support/api-request";
import { afterAll, beforeAll, expect, test } from "bun:test";
import {
  chmod,
  mkdir,
  mkdtemp,
  readFile,
  readdir,
  rm,
  stat,
  utimes,
  writeFile,
} from "node:fs/promises";
import { join } from "node:path";
import {
  bootstrapFirstAdmin,
  initializeFoundationState,
} from "./services/foundation-state";

// Audit item R6: three places where a person could lose a file's content
// without being asked, and the server-side rule for each.
//   1. Upload onto a name that is taken: refused by default (409), or "keep
//      both" (a free numbered name), or "replace" (the old file to the Trash
//      first; nothing is replaced when that move fails).
//   2. Save onto a file that changed on disk: "keep mine" moves the disk
//      version to the Trash first and fails closed.
//   3. Replace across files keeps every file's earlier content in the Trash
//      and can be undone; a file changed again since is refused, per file.
//
// Foundation-bearing and loads the server, so this file runs as its own
// chained `bun test` call in test:unit. Without isolation (one service
// account); files-data-loss-isolation.test.ts runs the same rules through the
// file helper as a mapped person.

let stateDir: string;
let root: string;
let app: { fetch: (req: Request) => Response | Promise<Response> };

beforeAll(async () => {
  const home = process.env.HOME || "/tmp";
  stateDir = join(await mkdtemp(join(home, ".deckterm-r6-")), "state");
  root = await mkdtemp(join(home, ".deckterm-r6-root-"));

  process.env.DECKTERM_STATE_DIR = stateDir;
  process.env.ALLOWED_FILE_ROOTS = root;
  process.env.DECKTERM_RUNTIME_ENV = "development";
  delete process.env.DECKTERM_PUBLISH_MODE;
  delete process.env.DECKTERM_LEGACY_NO_BOOTSTRAP;
  delete process.env.DECKTERM_OS_ISOLATION;
  delete process.env.CF_ACCESS_REQUIRED;

  const state = await initializeFoundationState({
    stateDir,
    allowedFileRoots: [root],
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
  if (!bootstrapped.ok) throw new Error(`bootstrap failed: ${bootstrapped.error}`);
  state.db.close();

  const { createWebApp } = await import("./server");
  app = createWebApp();
});

afterAll(async () => {
  await rm(join(stateDir, ".."), { recursive: true, force: true });
  await rm(root, { recursive: true, force: true });
});

const TRASH = ".deckterm-trash";

async function upload(dir: string, name: string, content: string, onExists?: string) {
  const form = new FormData();
  form.append("file", new File([content], name));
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

async function send(method: string, path: string, body: unknown) {
  const res = await app.fetch(
    new Request(`http://deckterm.test${path}`, {
      method,
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(body),
    }),
  );
  return { status: res.status, body: (await res.json()) as any };
}

async function trashItems(): Promise<any[]> {
  const res = await app.fetch(
    new Request(`http://deckterm.test/api/files/trash?path=${encodeURIComponent(root)}`),
  );
  expect(res.status).toBe(200);
  return ((await res.json()) as any).items;
}

async function freshDir(prefix: string): Promise<string> {
  return mkdtemp(join(root, prefix));
}

// ── 1. Upload onto a name that is taken ──────────────────────────────────────

test("upload onto a taken name without a choice is refused and the old file keeps its content", async () => {
  const dir = await freshDir("up-ask-");
  await writeFile(join(dir, "notes.txt"), "old content");
  const answer = await upload(dir, "notes.txt", "new content");
  expect(answer.status).toBe(409);
  expect(answer.body).toMatchObject({
    reason: "upload_exists",
    name: "notes.txt",
    existingKind: "file",
    choices: ["keep_both", "replace"],
  });
  expect(answer.body.error).toContain('"notes.txt" is already in this folder');
  expect(await readFile(join(dir, "notes.txt"), "utf8")).toBe("old content");
  expect((await readdir(dir)).sort()).toEqual(["notes.txt"]);
});

test("upload onto a free name still just uploads", async () => {
  const dir = await freshDir("up-free-");
  const answer = await upload(dir, "fresh.txt", "hello");
  expect(answer.status).toBe(200);
  expect(answer.body).toMatchObject({ ok: true, name: "fresh.txt" });
  expect(await readFile(join(dir, "fresh.txt"), "utf8")).toBe("hello");
});

test("keep both gives the upload a free numbered name and leaves the old file alone", async () => {
  const dir = await freshDir("up-both-");
  await writeFile(join(dir, "report.pdf"), "first");
  await writeFile(join(dir, "report (1).pdf"), "second");
  const answer = await upload(dir, "report.pdf", "third", "keep_both");
  expect(answer.status).toBe(200);
  expect(answer.body).toMatchObject({ ok: true, name: "report (2).pdf" });
  expect(answer.body.path).toBe(join(dir, "report (2).pdf"));
  expect(await readFile(join(dir, "report.pdf"), "utf8")).toBe("first");
  expect(await readFile(join(dir, "report (1).pdf"), "utf8")).toBe("second");
  expect(await readFile(join(dir, "report (2).pdf"), "utf8")).toBe("third");
});

test("replace moves the old file to the Trash first; it can be found there", async () => {
  const dir = await freshDir("up-replace-");
  const target = join(dir, "data.csv");
  await writeFile(target, "old,rows");
  await chmod(target, 0o640);
  const answer = await upload(dir, "data.csv", "new,rows", "replace");
  expect(answer.status).toBe(200);
  expect(answer.body).toMatchObject({ ok: true, name: "data.csv", replaced: true });
  expect(await readFile(target, "utf8")).toBe("new,rows");
  // The new file keeps the old one's permission bits.
  expect((await stat(target)).mode & 0o777).toBe(0o640);
  const item = (await trashItems()).find((i) => i.id === answer.body.trashItemId);
  expect(item).toBeDefined();
  expect(item.originalRelPath).toBe(`${dir.slice(root.length + 1)}/data.csv`);
  expect(await readFile(join(root, TRASH, item.id), "utf8")).toBe("old,rows");
});

test("replace whose move to the Trash fails replaces nothing and uploads nothing", async () => {
  const dir = await freshDir("up-replace-fail-");
  await writeFile(join(dir, "keep.txt"), "must survive");
  // A Trash folder that is not private makes every move refuse.
  const trash = join(root, TRASH);
  await mkdir(trash, { recursive: true });
  await chmod(trash, 0o755);
  try {
    const answer = await upload(dir, "keep.txt", "replacement", "replace");
    expect(answer.status).toBe(409);
    expect(answer.body.reason).toBe("upload_replace_not_trashed");
    expect(answer.body.error).toContain("nothing was replaced");
    expect(await readFile(join(dir, "keep.txt"), "utf8")).toBe("must survive");
    expect((await readdir(dir)).sort()).toEqual(["keep.txt"]);
  } finally {
    await chmod(trash, 0o700);
  }
});

test("a folder with the upload's name is never replaced; keep both still works", async () => {
  const dir = await freshDir("up-folder-");
  await mkdir(join(dir, "build"));
  const ask = await upload(dir, "build", "file content");
  expect(ask.status).toBe(409);
  expect(ask.body).toMatchObject({ existingKind: "dir", choices: ["keep_both"] });
  const replace = await upload(dir, "build", "file content", "replace");
  expect(replace.status).toBe(409);
  expect((await stat(join(dir, "build"))).isDirectory()).toBe(true);
  const both = await upload(dir, "build", "file content", "keep_both");
  expect(both.status).toBe(200);
  expect(both.body.name).toBe("build (1)");
});

test("an unknown choice is refused before anything is written", async () => {
  const dir = await freshDir("up-unknown-");
  await writeFile(join(dir, "a.txt"), "old");
  const answer = await upload(dir, "a.txt", "new", "overwrite");
  expect(answer.status).toBe(400);
  expect(await readFile(join(dir, "a.txt"), "utf8")).toBe("old");
});

// ── 2. Save onto a file that changed on disk ─────────────────────────────────

async function openForEdit(path: string) {
  const res = await app.fetch(
    new Request(`http://deckterm.test/api/files/content?path=${encodeURIComponent(path)}`),
  );
  return (await res.json()) as { content: string; mtimeMs: number };
}

async function changeOnDisk(path: string, content: string) {
  await writeFile(path, content);
  const later = new Date(Date.now() + 5000);
  await utimes(path, later, later);
}

test("keep mine: the version on disk goes to the Trash first, then mine is saved", async () => {
  const dir = await freshDir("save-mine-");
  const path = join(dir, "story.md");
  await writeFile(path, "opened");
  const opened = await openForEdit(path);
  await changeOnDisk(path, "someone else's version");

  const stale = await send("PUT", "/api/files/content", {
    path,
    content: "my version",
    expectedMtimeMs: opened.mtimeMs,
  });
  expect(stale.status).toBe(409);
  expect(stale.body.reason).toBe("mtime_conflict");
  expect(await readFile(path, "utf8")).toBe("someone else's version");

  const disk = await openForEdit(path);
  const kept = await send("PUT", "/api/files/content", {
    path,
    content: "my version",
    expectedMtimeMs: disk.mtimeMs,
    diskVersionToTrash: true,
  });
  expect(kept.status).toBe(200);
  expect(await readFile(path, "utf8")).toBe("my version");
  const item = (await trashItems()).find((i) => i.id === kept.body.trashItemId);
  expect(item).toBeDefined();
  expect(await readFile(join(root, TRASH, item.id), "utf8")).toBe(
    "someone else's version",
  );
  expect(typeof kept.body.mtimeMs).toBe("number");
});

test("keep mine refuses when the disk changed again after the comparison was shown", async () => {
  const dir = await freshDir("save-again-");
  const path = join(dir, "a.txt");
  await writeFile(path, "first");
  const shown = await openForEdit(path);
  await changeOnDisk(path, "changed again");
  const answer = await send("PUT", "/api/files/content", {
    path,
    content: "mine",
    expectedMtimeMs: shown.mtimeMs,
    diskVersionToTrash: true,
  });
  expect(answer.status).toBe(409);
  expect(answer.body.reason).toBe("mtime_conflict");
  expect(await readFile(path, "utf8")).toBe("changed again");
});

test("keep mine whose move to the Trash fails saves nothing and leaves the disk version", async () => {
  const dir = await freshDir("save-fail-");
  const path = join(dir, "b.txt");
  await writeFile(path, "disk version");
  const shown = await openForEdit(path);
  const trash = join(root, TRASH);
  await mkdir(trash, { recursive: true });
  await chmod(trash, 0o755);
  try {
    const answer = await send("PUT", "/api/files/content", {
      path,
      content: "mine",
      expectedMtimeMs: shown.mtimeMs,
      diskVersionToTrash: true,
    });
    expect(answer.status).toBe(409);
    expect(answer.body.reason).toBe("save_trash_failed");
    expect(answer.body.error).toContain("your version was not saved");
    expect(await readFile(path, "utf8")).toBe("disk version");
  } finally {
    await chmod(trash, 0o700);
  }
});

test("save mine under a new name never overwrites an existing file", async () => {
  const dir = await freshDir("save-new-");
  await writeFile(join(dir, "taken.txt"), "taken");
  const taken = await send("PUT", "/api/files/content", {
    path: join(dir, "taken.txt"),
    content: "mine",
    createOnly: true,
  });
  expect(taken.status).toBe(409);
  expect(await readFile(join(dir, "taken.txt"), "utf8")).toBe("taken");
  const fresh = await send("PUT", "/api/files/content", {
    path: join(dir, "mine.txt"),
    content: "mine",
    createOnly: true,
  });
  expect(fresh.status).toBe(200);
  expect(await readFile(join(dir, "mine.txt"), "utf8")).toBe("mine");
});

// ── 3. Replace across files can be undone ────────────────────────────────────

async function replaceAll(cwd: string, query: string, replacement: string) {
  const preview = await send("POST", "/api/files/replace", {
    cwd,
    query,
    replacement,
    preview: true,
  });
  expect(preview.status).toBe(200);
  const files = preview.body.files.map((f: any) => f.path);
  return send("POST", "/api/files/replace", {
    cwd,
    query,
    replacement,
    preview: false,
    previewToken: preview.body.previewToken,
    files,
  });
}

test("a replace keeps every file's earlier content and Undo puts every file back", async () => {
  const dir = await freshDir("undo-all-");
  await writeFile(join(dir, "one.txt"), "alpha OLDNAME one\n");
  await writeFile(join(dir, "two.txt"), "beta OLDNAME two\n");
  const applied = await replaceAll(dir, "OLDNAME", "NEWNAME");
  expect(applied.status).toBe(200);
  expect(applied.body.counts.replaced).toBe(2);
  expect(applied.body.undo).toMatchObject({ files: 2, keptDays: 7 });
  expect(await readFile(join(dir, "one.txt"), "utf8")).toBe("alpha NEWNAME one\n");

  // The earlier versions are in the Trash, kept for 7 days.
  const items = (await trashItems()).filter((i) =>
    i.originalRelPath.startsWith(dir.slice(root.length + 1)),
  );
  expect(items.length).toBe(2);
  for (const item of items) {
    const days = (Date.parse(item.expiresAt) - Date.parse(item.deletedAt)) / 86400000;
    expect(days).toBe(7);
  }

  const undo = await send("POST", "/api/files/replace/undo", { id: applied.body.undo.id });
  expect(undo.status).toBe(200);
  expect(undo.body.counts).toEqual({ restored: 2 });
  expect(await readFile(join(dir, "one.txt"), "utf8")).toBe("alpha OLDNAME one\n");
  expect(await readFile(join(dir, "two.txt"), "utf8")).toBe("beta OLDNAME two\n");
  // The copies are not needed any more.
  expect(
    (await trashItems()).filter((i) =>
      i.originalRelPath.startsWith(dir.slice(root.length + 1)),
    ),
  ).toEqual([]);

  // A second Undo changes nothing and says so.
  const again = await send("POST", "/api/files/replace/undo", { id: applied.body.undo.id });
  expect(again.status).toBe(200);
  expect(again.body.counts).toEqual({ already_restored: 2 });
});

test("Undo refuses a file that changed since the replace, keeps its newer content, and puts the others back", async () => {
  const dir = await freshDir("undo-changed-");
  await writeFile(join(dir, "kept.txt"), "x TOKEN_A y\n");
  await writeFile(join(dir, "edited.txt"), "x TOKEN_A z\n");
  await writeFile(join(dir, "gone.txt"), "x TOKEN_A w\n");
  const applied = await replaceAll(dir, "TOKEN_A", "TOKEN_B");
  expect(applied.body.counts.replaced).toBe(3);
  await changeOnDisk(join(dir, "edited.txt"), "x TOKEN_B z and a later edit\n");
  await rm(join(dir, "gone.txt"));

  const undo = await send("POST", "/api/files/replace/undo", { id: applied.body.undo.id });
  expect(undo.status).toBe(200);
  const byName = Object.fromEntries(
    undo.body.results.map((r: any) => [r.path.split("/").pop(), r]),
  );
  expect(byName["kept.txt"].state).toBe("restored");
  expect(byName["edited.txt"].state).toBe("changed_since");
  expect(byName["edited.txt"].reason).toContain("changed after the replace");
  expect(byName["gone.txt"].state).toBe("missing");
  expect(await readFile(join(dir, "kept.txt"), "utf8")).toBe("x TOKEN_A y\n");
  expect(await readFile(join(dir, "edited.txt"), "utf8")).toBe(
    "x TOKEN_B z and a later edit\n",
  );
  // The refused files' earlier versions stay in the Trash.
  const left = (await trashItems())
    .filter((i) => i.originalRelPath.startsWith(dir.slice(root.length + 1)))
    .map((i) => i.originalRelPath.split("/").pop())
    .sort();
  expect(left).toEqual(["edited.txt", "gone.txt"]);
});

test("Undo with an unknown id is refused in plain words", async () => {
  const answer = await send("POST", "/api/files/replace/undo", { id: "undo_doesnotexist" });
  expect(answer.status).toBe(404);
  expect(answer.body.reason).toBe("undo_not_found");
  const missing = await send("POST", "/api/files/replace/undo", {});
  expect(missing.status).toBe(400);
});

test("a replace whose copy cannot be kept changes nothing in that file", async () => {
  const dir = await freshDir("undo-nocopy-");
  await writeFile(join(dir, "c.txt"), "q NEEDLE_C r\n");
  const preview = await send("POST", "/api/files/replace", {
    cwd: dir,
    query: "NEEDLE_C",
    replacement: "DONE",
    preview: true,
  });
  const trash = join(root, TRASH);
  await mkdir(trash, { recursive: true });
  await chmod(trash, 0o755);
  try {
    const applied = await send("POST", "/api/files/replace", {
      cwd: dir,
      query: "NEEDLE_C",
      replacement: "DONE",
      preview: false,
      previewToken: preview.body.previewToken,
      files: preview.body.files.map((f: any) => f.path),
    });
    expect(applied.status).toBe(200);
    expect(applied.body.counts.replaced).toBe(0);
    expect(applied.body.counts.error).toBe(1);
    expect(applied.body.results[0]).toMatchObject({ state: "error", reason: "no_copy" });
    expect(applied.body.undo).toBeUndefined();
    expect(await readFile(join(dir, "c.txt"), "utf8")).toBe("q NEEDLE_C r\n");
  } finally {
    await chmod(trash, 0o700);
  }
});
