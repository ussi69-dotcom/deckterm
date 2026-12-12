import { ApiRequest as Request } from "./test-support/api-request";
import { afterAll, afterEach, beforeAll, expect, mock, test } from "bun:test";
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

// Review round 1: deterministic boundaries. Every file executor the server
// makes is wrapped; a test registers a one-shot hook on one executor method
// whose arguments match, and the hook runs right before that call (a
// competing write, a new folder, a failure) or rewrites its answer. This is
// how a write by somebody else is put exactly between two steps.
type FxHook = {
  method: string;
  when: (args: any[]) => boolean;
  run?: (args: any[]) => unknown | Promise<unknown>;
  after?: (result: any) => any;
};
const fxHooks: FxHook[] = [];
const realFsExecutor = await import("./services/fs-executor");
const realGetFsExecutor = realFsExecutor.getFsExecutor;
mock.module("./services/fs-executor", () => ({
  ...realFsExecutor,
  getFsExecutor: (...args: Parameters<typeof realGetFsExecutor>) => {
    const base = realGetFsExecutor(...args) as any;
    return new Proxy(base, {
      get(target, prop) {
        const value = target[prop];
        if (typeof value !== "function") return value;
        return async (...callArgs: any[]) => {
          const i = fxHooks.findIndex(
            (h) => h.method === prop && h.when(callArgs),
          );
          const hook = i >= 0 ? fxHooks.splice(i, 1)[0] : null;
          if (hook?.run) await hook.run(callArgs);
          const result = await value.apply(target, callArgs);
          return hook?.after ? hook.after(result) : result;
        };
      },
    });
  },
}));

// A hook that never ran means its boundary was never reached: fail loudly.
afterEach(() => {
  const left = fxHooks.splice(0).map((h) => h.method);
  expect(left).toEqual([]);
});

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
  // Round 2: nothing is purged when an Undo succeeds. Each file's earlier
  // version and the content the replace wrote stay in the Trash until expiry.
  const kept = (await trashItems())
    .filter((i) => i.originalRelPath.startsWith(dir.slice(root.length + 1)))
    .map((i) => i.originalRelPath.split("/").pop())
    .sort();
  expect(kept).toEqual(["one.txt", "one.txt", "two.txt", "two.txt"]);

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
  expect(left).toEqual(["edited.txt", "gone.txt", "kept.txt", "kept.txt"]);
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

// ── Review round 1: a competing write at each boundary ──────────────────────
// Each test asserts the final content at the path AND every Trash item of the
// test's folder.

const rel = (dir: string, name: string) => `${dir.slice(root.length + 1)}/${name}`;
const onPath = (relPath: string) => (args: any[]) => args[1] === relPath;

async function itemsOf(dir: string): Promise<Array<{ id: string; name: string; content: string }>> {
  const prefix = dir.slice(root.length + 1) + "/";
  const out = [];
  for (const item of await trashItems()) {
    if (!item.originalRelPath.startsWith(prefix)) continue;
    out.push({
      id: item.id,
      name: item.originalRelPath.slice(prefix.length),
      content: await readFile(join(root, TRASH, item.id), "utf8").catch(() => "<not a file>"),
    });
  }
  return out.sort((a, b) => (a.name + a.content < b.name + b.content ? -1 : 1));
}

async function previewAndApply(cwd: string, query: string, replacement: string) {
  const preview = await send("POST", "/api/files/replace", { cwd, query, replacement, preview: true });
  expect(preview.status).toBe(200);
  return send("POST", "/api/files/replace", {
    cwd,
    query,
    replacement,
    preview: false,
    previewToken: preview.body.previewToken,
    files: preview.body.files.map((f: any) => f.path),
  });
}

test("replace: a save by somebody else between the preview's read and the move is refused and kept; nothing in the Trash", async () => {
  const dir = await freshDir("race-rep-1-");
  await writeFile(join(dir, "a.txt"), "one OLD_R1 two\n");
  fxHooks.push({
    method: "identity",
    when: onPath(rel(dir, "a.txt")),
    run: () => writeFile(join(dir, "a.txt"), "one OLD_R1 two, saved by somebody else\n"),
  });
  const applied = await previewAndApply(dir, "OLD_R1", "NEW_R1");
  expect(applied.status).toBe(200);
  expect(applied.body.results).toEqual([{ path: join(dir, "a.txt"), state: "skipped_conflict" }]);
  expect(applied.body.undo).toBeUndefined();
  expect(await readFile(join(dir, "a.txt"), "utf8")).toBe("one OLD_R1 two, saved by somebody else\n");
  expect(await itemsOf(dir)).toEqual([]);
});

test("replace: a file that appears between the move and the create is kept; the earlier version is in the Trash", async () => {
  const dir = await freshDir("race-rep-2-");
  await writeFile(join(dir, "a.txt"), "one OLD_R2 two\n");
  fxHooks.push({
    method: "createExclusive",
    when: onPath(rel(dir, "a.txt")),
    run: () => writeFile(join(dir, "a.txt"), "a new file\n"),
  });
  const applied = await previewAndApply(dir, "OLD_R2", "NEW_R2");
  const result = applied.body.results[0];
  expect(result).toMatchObject({ state: "skipped_conflict", reason: "appeared" });
  expect(await readFile(join(dir, "a.txt"), "utf8")).toBe("a new file\n");
  expect(await itemsOf(dir)).toEqual([
    { id: result.trashItemId, name: "a.txt", content: "one OLD_R2 two\n" },
  ]);
});

async function replacedOnce(prefix: string, token: string) {
  const dir = await freshDir(prefix);
  await writeFile(join(dir, "a.txt"), `x ${token} y\n`);
  const applied = await previewAndApply(dir, token, `${token}_NEW`);
  expect(applied.body.counts.replaced).toBe(1);
  return { dir, id: applied.body.undo.id as string, before: `x ${token} y\n`, after: `x ${token}_NEW y\n` };
}

test("Undo: a save after the replace and before the move is refused and kept; the earlier version stays in the Trash", async () => {
  const { dir, id, before } = await replacedOnce("race-undo-1-", "TOK_U1");
  fxHooks.push({
    method: "identity",
    when: onPath(rel(dir, "a.txt")),
    run: () => writeFile(join(dir, "a.txt"), "edited after the replace\n"),
  });
  const undo = await send("POST", "/api/files/replace/undo", { id });
  expect(undo.body.results[0].state).toBe("changed_since");
  expect(await readFile(join(dir, "a.txt"), "utf8")).toBe("edited after the replace\n");
  expect((await itemsOf(dir)).map((i) => [i.name, i.content])).toEqual([["a.txt", before]]);
});

test("Undo: a file that appears between the move and the create is kept; both earlier contents are in the Trash", async () => {
  const { dir, id, before, after } = await replacedOnce("race-undo-2-", "TOK_U2");
  fxHooks.push({
    method: "createExclusive",
    when: onPath(rel(dir, "a.txt")),
    run: () => writeFile(join(dir, "a.txt"), "a new file\n"),
  });
  const undo = await send("POST", "/api/files/replace/undo", { id });
  expect(undo.body.results[0]).toMatchObject({ state: "appeared" });
  expect(await readFile(join(dir, "a.txt"), "utf8")).toBe("a new file\n");
  expect((await itemsOf(dir)).map((i) => i.content).sort()).toEqual([after, before].sort());
});

test("Undo: an earlier version whose content does not match the recorded sum is not put back; nothing moves", async () => {
  const { dir, id, before, after } = await replacedOnce("race-undo-3-", "TOK_U3");
  fxHooks.push({
    method: "read",
    when: (args) => String(args[1]).startsWith(`${TRASH}/`),
    after: (result: any) => ({ ...result, content: Buffer.from("not what was kept\n") }),
  });
  const undo = await send("POST", "/api/files/replace/undo", { id });
  expect(undo.body.results[0].state).toBe("copy_changed");
  expect(await readFile(join(dir, "a.txt"), "utf8")).toBe(after);
  expect((await itemsOf(dir)).map((i) => i.content)).toEqual([before]);
});

test("Undo: a second Undo of the same replace while one runs is refused with 409, not queued", async () => {
  const { dir, id, before } = await replacedOnce("race-undo-4-", "TOK_U4");
  let release!: () => void;
  const gate = new Promise<void>((resolve) => (release = resolve));
  let reached!: () => void;
  const atGate = new Promise<void>((resolve) => (reached = resolve));
  fxHooks.push({
    method: "identity",
    when: onPath(rel(dir, "a.txt")),
    run: async () => {
      reached();
      await gate;
    },
  });
  const first = send("POST", "/api/files/replace/undo", { id });
  await atGate;
  const second = await send("POST", "/api/files/replace/undo", { id });
  expect(second.status).toBe(409);
  expect(second.body.reason).toBe("undo_in_progress");
  release();
  expect((await first).body.counts).toEqual({ restored: 1 });
  expect(await readFile(join(dir, "a.txt"), "utf8")).toBe(before);
  // Round 2: both versions stay in the Trash after a successful Undo.
  expect((await itemsOf(dir)).map((i) => i.content).sort()).toEqual(
    [before, before.replace("TOK_U4", "TOK_U4_NEW")].sort(),
  );
});

test("keep mine: a disk change right before the move is refused (409), the change is back in place, nothing saved", async () => {
  const dir = await freshDir("race-mine-");
  const path = join(dir, "a.txt");
  await writeFile(path, "shown");
  const shown = await openForEdit(path);
  fxHooks.push({
    method: "identity",
    when: onPath(rel(dir, "a.txt")),
    run: () => changeOnDisk(path, "changed again right before the move"),
  });
  const answer = await send("PUT", "/api/files/content", {
    path,
    content: "mine",
    expectedMtimeMs: shown.mtimeMs,
    diskVersionToTrash: true,
  });
  expect(answer.status).toBe(409);
  expect(answer.body.reason).toBe("mtime_conflict");
  expect(await readFile(path, "utf8")).toBe("changed again right before the move");
  expect(await itemsOf(dir)).toEqual([]);
});

test("upload replace: a folder that appears under the name is put back, never replaced", async () => {
  const dir = await freshDir("race-up-1-");
  await writeFile(join(dir, "x.txt"), "old");
  fxHooks.push({
    method: "identity",
    when: onPath(rel(dir, "x.txt")),
    run: async () => {
      await rm(join(dir, "x.txt"));
      await mkdir(join(dir, "x.txt"));
      await writeFile(join(dir, "x.txt", "inside"), "kept");
    },
  });
  const answer = await upload(dir, "x.txt", "new", "replace");
  expect(answer.status).toBe(409);
  expect(answer.body).toMatchObject({ reason: "upload_exists", existingKind: "dir" });
  expect(await readFile(join(dir, "x.txt", "inside"), "utf8")).toBe("kept");
  expect(await itemsOf(dir)).toEqual([]);
});

test("upload replace: a create that fails after the move puts the old file back and names its Trash item", async () => {
  const dir = await freshDir("race-up-2-");
  await writeFile(join(dir, "x.txt"), "old");
  fxHooks.push({
    method: "createExclusive",
    when: onPath(rel(dir, "x.txt")),
    run: () => {
      throw new realFsExecutor.FsExecError("io_error", "No space left on device /private/path");
    },
  });
  const answer = await upload(dir, "x.txt", "new", "replace");
  expect(answer.status).toBe(409);
  expect(answer.body).toMatchObject({ reason: "upload_create_failed", restored: true });
  expect(typeof answer.body.trashItemId).toBe("string");
  expect(JSON.stringify(answer.body)).not.toContain("/private/path");
  expect(await readFile(join(dir, "x.txt"), "utf8")).toBe("old");
  expect(await itemsOf(dir)).toEqual([]);
});

test("no answer of these writers carries an internal error text", async () => {
  const dir = await freshDir("race-detail-");
  await writeFile(join(dir, "k.txt"), "keep");
  const trash = join(root, TRASH);
  await mkdir(trash, { recursive: true });
  await chmod(trash, 0o755);
  try {
    const up = await upload(dir, "k.txt", "new", "replace");
    expect(up.body.reason).toBe("upload_replace_not_trashed");
    expect(up.body.detail).toBeUndefined();
    const shown = await openForEdit(join(dir, "k.txt"));
    const save = await send("PUT", "/api/files/content", {
      path: join(dir, "k.txt"),
      content: "mine",
      expectedMtimeMs: shown.mtimeMs,
      diskVersionToTrash: true,
    });
    expect(save.body.reason).toBe("save_trash_failed");
    expect(save.body.detail).toBeUndefined();
  } finally {
    await chmod(trash, 0o700);
  }
  expect(await readFile(join(dir, "k.txt"), "utf8")).toBe("keep");
});

test("cleanup: past the newest twenty replaces the earlier versions are removed, a failed removal is tried again, finished records are deleted", async () => {
  const dir = await freshDir("cleanup-");
  const prefix = dir.slice(root.length + 1) + "/";
  const listed = async () =>
    (await trashItems())
      .filter((i) => i.originalRelPath.startsWith(prefix))
      .map((i) => i.originalRelPath.slice(prefix.length))
      .sort();
  // One replace that is undone at once: its record is closed.
  await writeFile(join(dir, "f00.txt"), "W00 x\n");
  const done = await previewAndApply(dir, "W00", "D00");
  expect((await send("POST", "/api/files/replace/undo", { id: done.body.undo.id })).body.counts).toEqual({ restored: 1 });
  // Twenty-one more, one file each.
  const ids: string[] = [];
  for (let n = 1; n <= 21; n++) {
    const name = `f${String(n).padStart(2, "0")}.txt`;
    await writeFile(join(dir, name), `W${n}X y\n`);
    if (n === 21)
      // The first removal of this cleanup fails once.
      fxHooks.push({
        method: "removeExact",
        when: () => true,
        run: () => {
          throw new realFsExecutor.FsExecError("io_error", "busy");
        },
      });
    ids.push((await previewAndApply(dir, `W${n}X`, `D${n}X`)).body.undo.id);
  }
  // The 21st replace made f01 the oldest past twenty; its removal failed, so
  // its earlier version is still listed and its record is kept for later.
  expect((await listed()).includes("f01.txt")).toBe(true);
  // f00 was undone: both of its items live until their expiry (round 2).
  expect((await listed()).length).toBe(23);
  // The finished record is kept while its items live, and still answers.
  const again = await send("POST", "/api/files/replace/undo", { id: done.body.undo.id });
  expect(again.status).toBe(200);
  expect(again.body.counts).toEqual({ already_restored: 1 });
  // The next replace tries f01 again and also removes f02.
  await writeFile(join(dir, "f22.txt"), "W22X y\n");
  await previewAndApply(dir, "W22X", "D22X");
  const after = await listed();
  expect(after.includes("f01.txt")).toBe(false);
  expect(after.includes("f02.txt")).toBe(false);
  expect(after.length).toBe(22);
  // Once the person removes the finished record's items from the Trash, the
  // next cleanup deletes that record.
  const trashList = await app.fetch(
    new Request(`http://deckterm.test/api/files/trash?path=${encodeURIComponent(root)}`),
  );
  const listBody = (await trashList.json()) as any;
  for (const item of listBody.items.filter((i: any) => i.originalRelPath === `${prefix}f00.txt`))
    expect((await send("POST", "/api/files/trash/purge", { root: listBody.root, id: item.id })).status).toBe(200);
  await writeFile(join(dir, "f23.txt"), "W23X y\n");
  await previewAndApply(dir, "W23X", "D23X");
  expect((await send("POST", "/api/files/replace/undo", { id: done.body.undo.id })).status).toBe(404);
  expect((await send("POST", "/api/files/replace/undo", { id: ids[0] })).status).toBe(404);
}, 60_000);

// ── Review round 2: a program that keeps the file open ──────────────────────

test("a writer holding the file open across a replace and an Undo: everything it writes stays in a Trash item", async () => {
  const { open } = await import("node:fs/promises");
  const dir = await freshDir("fd-");
  const path = join(dir, "a.txt");
  await writeFile(path, "x FD_OLD y\n");
  // Opened before the replace: its writes go to the inode that is moved.
  const before = await open(path, "r+");
  const applied = await previewAndApply(dir, "FD_OLD", "FD_NEW");
  expect(applied.body.counts.replaced).toBe(1);
  await before.write("WRITTEN-AFTER-REPLACE", 0);
  await before.close();
  expect(await readFile(path, "utf8")).toBe("x FD_NEW y\n");
  expect((await itemsOf(dir)).map((i) => i.content)).toEqual([
    "WRITTEN-AFTER-REPLACE",
  ]);
  // Undo refuses that file now (its earlier version changed in the Trash):
  // both versions are in the Trash for the person to choose from.
  const refused = await send("POST", "/api/files/replace/undo", { id: applied.body.undo.id });
  expect(refused.body.results[0].state).toBe("copy_changed");

  // Again with a writer that opens the file after the replace and keeps it
  // open across the Undo.
  const dir2 = await freshDir("fd2-");
  const path2 = join(dir2, "a.txt");
  await writeFile(path2, "x FD2_OLD y\n");
  const applied2 = await previewAndApply(dir2, "FD2_OLD", "FD2_NEW");
  const during = await open(path2, "r+");
  const undo = await send("POST", "/api/files/replace/undo", { id: applied2.body.undo.id });
  expect(undo.body.counts).toEqual({ restored: 1 });
  await during.write("WRITTEN-AFTER-UNDO", 0);
  await during.close();
  expect(await readFile(path2, "utf8")).toBe("x FD2_OLD y\n");
  // Nothing was purged: the earlier version's item and the moved file (with
  // the writer's bytes) are both in the Trash.
  expect((await itemsOf(dir2)).map((i) => i.content).sort()).toEqual(
    ["WRITTEN-AFTER-UNDO", "x FD2_OLD y\n"].sort(),
  );
});

test("keep mine: a version with the same time and size but other content is refused when the page sends its SHA-256", async () => {
  const { utimes: setTimes } = await import("node:fs/promises");
  const dir = await freshDir("sha-");
  const path = join(dir, "a.txt");
  await writeFile(path, "shown AAAA");
  await setTimes(path, 1_700_000_000, 1_700_000_000);
  const res = await app.fetch(
    new Request(`http://deckterm.test/api/files/content?path=${encodeURIComponent(path)}`),
  );
  const shown = (await res.json()) as { mtimeMs: number; size: number; sha256: string };
  expect(shown.sha256).toBe(new Bun.CryptoHasher("sha256").update("shown AAAA").digest("hex"));
  // Somebody else writes other bytes of the same length with the same time.
  await writeFile(path, "other BBBB");
  await setTimes(path, 1_700_000_000, 1_700_000_000);
  const refused = await send("PUT", "/api/files/content", {
    path,
    content: "mine",
    expectedMtimeMs: shown.mtimeMs,
    expectedSize: shown.size,
    expectedSha256: shown.sha256,
    diskVersionToTrash: true,
  });
  expect(refused.status).toBe(409);
  expect(refused.body.reason).toBe("mtime_conflict");
  expect(await readFile(path, "utf8")).toBe("other BBBB");
  expect(await itemsOf(dir)).toEqual([]);
  // An older page without the field: time and size decide, as before.
  const older = await send("PUT", "/api/files/content", {
    path,
    content: "mine",
    expectedMtimeMs: shown.mtimeMs,
    diskVersionToTrash: true,
  });
  expect(older.status).toBe(200);
  expect(await readFile(path, "utf8")).toBe("mine");
});
