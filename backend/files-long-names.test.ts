import { ApiRequest as Request } from "./test-support/api-request";
import { afterAll, beforeAll, expect, test } from "bun:test";
import {
  mkdir,
  mkdtemp,
  readFile,
  readdir,
  rm,
  writeFile,
} from "node:fs/promises";
import { join } from "node:path";
import {
  bootstrapFirstAdmin,
  initializeFoundationState,
} from "./services/foundation-state";

// A file or folder name longer than the file system allows (255 bytes of
// UTF-8 on the usual Linux file systems, whatever the number of characters)
// cannot be created. Every file route that makes a name refuses such a name
// with one plain answer before it touches a file, instead of a failure the
// person cannot read (the upload used to end in "Failed to upload file",
// 500). A whole path over the system's limit, which only the file system
// itself can notice for an upload, gets the same answer. This file uses the
// module-level foundation-state singleton, so it runs as its own chained
// `bun test` invocation in package.json.

const TOO_LONG = { error: "The name is too long", reason: "bad_request" };

const ascii = (n: number, ch = "a") => ch.repeat(n);
// "あ" is three bytes of UTF-8: 100 characters, 300 bytes.
const threeByte = "\u3042".repeat(100);

let allowedRoot: string;
let stateDir: string;
let work: string;
// A folder whose path is exactly DEEP_BYTES long whatever the length of the
// home folder, so that one more 200-byte name always makes a path longer than
// the system's 4096 bytes. (A path built by steps of 200 only ended under the
// limit below a short home folder, and the file system rightly took it.)
const DEEP_BYTES = 3990;
let deep: string;
let app: { fetch: (req: Request) => Response | Promise<Response> };

beforeAll(async () => {
  const home = process.env.HOME || "/tmp";
  allowedRoot = await mkdtemp(join(home, ".deckterm-longname-root-"));
  stateDir = await mkdtemp(join(home, ".deckterm-longname-state-"));
  await rm(stateDir, { recursive: true, force: true });
  work = join(allowedRoot, "work");
  for (const sub of ["upload", "keep", "mkdir", "content", "rename"])
    await mkdir(join(work, sub), { recursive: true });
  await writeFile(join(work, "rename", "src.txt"), "source\n");

  deep = join(work, "deep");
  while (DEEP_BYTES - Buffer.byteLength(deep) - 1 > 255)
    deep = join(deep, ascii(200, "d"));
  deep = join(deep, ascii(DEEP_BYTES - Buffer.byteLength(deep) - 1, "d"));
  if (Buffer.byteLength(deep) !== DEEP_BYTES) {
    throw new Error(
      `the deep folder's path is ${Buffer.byteLength(deep)} bytes, not ${DEEP_BYTES}`,
    );
  }
  await mkdir(deep, { recursive: true });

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
  await rm(allowedRoot, { recursive: true, force: true });
  await rm(stateDir, { recursive: true, force: true });
});

// Each answer is printed as one line, so a run shows what every route
// answers for every case even where an expectation fails.
async function answer(route: string, label: string, res: Response) {
  const text = await res.text();
  // Paths shortened for reading: the test root as <root>, a long run of one
  // letter as the letter and its count.
  const shown = text
    .split(allowedRoot)
    .join("<root>")
    .replace(/(.)\1{19,}/gu, (run, ch) => `${ch}{${[...run].length}}`);
  console.log(`MEASURE ${route} ${label} -> ${res.status} ${shown.slice(0, 300)}`);
  let body: unknown = null;
  try {
    body = JSON.parse(text);
  } catch {
    // not JSON
  }
  return { status: res.status, body };
}

function upload(folder: string, name: string, onExists?: string) {
  const form = new FormData();
  form.append("file", new File(["uploaded\n"], name));
  const query = new URLSearchParams({ path: folder });
  if (onExists) query.set("onExists", onExists);
  return app.fetch(
    new Request(`http://deckterm.test/api/files/upload?${query}`, {
      method: "POST",
      body: form,
    }),
  );
}

function mkdirRoute(path: string) {
  return app.fetch(
    new Request(
      `http://deckterm.test/api/files/mkdir?path=${encodeURIComponent(path)}`,
      { method: "POST" },
    ),
  );
}

function json(route: string, body: unknown, method = "POST") {
  return app.fetch(
    new Request(`http://deckterm.test${route}`, {
      method,
      headers: { "content-type": "application/json" },
      body: JSON.stringify(body),
    }),
  );
}

const newFile = (path: string) =>
  json("/api/files/content", { path, content: "", createOnly: true }, "PUT");

async function listing(folder: string) {
  return (await readdir(folder)).sort();
}

type Case = [
  label: string,
  folder: string,
  send: () => Response | Promise<Response>,
];

// Every case is sent first and checked after, so one run shows all answers.
// Each must be the plain refusal, and nothing may be written, not even a
// temporary file.
async function expectRefused(route: string, cases: Case[]) {
  const seen: unknown[] = [];
  for (const [label, folder, send] of cases) {
    const before = await listing(folder);
    const got = await answer(route, label, await send());
    const unchanged =
      JSON.stringify(await listing(folder)) === JSON.stringify(before);
    seen.push({ label, status: got.status, body: got.body, unchanged });
  }
  expect(seen).toEqual(
    cases.map(([label]) => ({
      label,
      status: 400,
      body: TOO_LONG,
      unchanged: true,
    })),
  );
}

// ── POST /api/files/upload ─────────────────────────────────────────────────

test("an upload whose name is longer than 255 bytes is refused with a plain answer", async () => {
  const folder = join(work, "upload");
  await expectRefused("upload", [
    ["256-ascii", folder, () =>
      upload(folder, ascii(256, "u"))],
    ["300-bytes-100-chars", folder, () =>
      upload(folder, threeByte)],
  ]);
});

test("an upload whose name is exactly 255 bytes is saved", async () => {
  const folder = join(work, "upload");
  const name = ascii(255, "u");
  const got = await answer("upload", "255-ascii", await upload(folder, name));
  expect(got.status).toBe(200);
  expect(got.body).toMatchObject({ ok: true, name });
  expect(await readFile(join(folder, name), "utf8")).toBe("uploaded\n");
});

test("keep both onto a 250-byte name saves the upload under a numbered name that still fits", async () => {
  const folder = join(work, "keep");
  const name = ascii(250, "k");
  await writeFile(join(folder, name), "old\n");
  const got = await answer(
    "upload",
    "250-ascii-keep_both-onto-existing",
    await upload(folder, name, "keep_both"),
  );
  expect(got.status).toBe(200);
  expect(got.body).toMatchObject({ ok: true, name: `${name} (1)` });
  expect(await readFile(join(folder, name), "utf8")).toBe("old\n");
});

test("keep both refuses when the numbered name would be longer than 255 bytes, and writes nothing", async () => {
  const folder = join(work, "keep");
  // 253 bytes fit; with " (1)" the name would be 257.
  const name = ascii(253, "q");
  await writeFile(join(folder, name), "old\n");
  await expectRefused("upload", [
    ["253-ascii-keep_both-onto-existing", folder, () =>
      upload(folder, name, "keep_both")],
  ]);
  expect(await readFile(join(folder, name), "utf8")).toBe("old\n");
});

test("an upload whose whole path is longer than the system allows gets the same answer", async () => {
  // Each part fits; only the file system notices that the whole path does
  // not (ENAMETOOLONG), and that error gets the plain answer too.
  await expectRefused("upload", [
    ["path-over-4096-bytes", deep, () =>
      upload(deep, ascii(200, "p"))],
  ]);
});

// ── POST /api/files/mkdir ──────────────────────────────────────────────────

test("a new folder whose name is longer than 255 bytes is refused with a plain answer", async () => {
  const folder = join(work, "mkdir");
  await expectRefused("mkdir", [
    ["256-ascii", folder, () =>
      mkdirRoute(join(folder, ascii(256, "m")))],
    ["300-bytes-100-chars", folder, () =>
      mkdirRoute(join(folder, threeByte))],
    ["path-over-4096-bytes", deep, () =>
      mkdirRoute(join(deep, ascii(200, "p")))],
  ]);
});

test("a new folder whose name is exactly 255 bytes is made", async () => {
  const folder = join(work, "mkdir");
  const name = ascii(255, "m");
  const got = await answer("mkdir", "255-ascii", await mkdirRoute(join(folder, name)));
  expect(got.status).toBe(200);
  expect(await listing(folder)).toContain(name);
});

// ── PUT /api/files/content (new file, and a save under a new name) ─────────

test("a new file whose name is longer than 255 bytes is refused with a plain answer", async () => {
  const folder = join(work, "content");
  await expectRefused("content-createOnly", [
    ["256-ascii", folder, () =>
      newFile(join(folder, ascii(256, "c")))],
    ["300-bytes-100-chars", folder, () =>
      newFile(join(folder, threeByte))],
    ["path-over-4096-bytes", deep, () =>
      newFile(join(deep, ascii(200, "p")))],
  ]);
});

test("a save under a name longer than 255 bytes is refused with a plain answer", async () => {
  const folder = join(work, "content");
  await expectRefused("content-save", [
    ["256-ascii", folder, () =>
      json(
        "/api/files/content",
        { path: join(folder, ascii(256, "s")), content: "text\n" },
        "PUT",
      )],
  ]);
});

test("a new file whose name is exactly 255 bytes is made", async () => {
  const folder = join(work, "content");
  const name = ascii(255, "c");
  const got = await answer(
    "content-createOnly",
    "255-ascii",
    await newFile(join(folder, name)),
  );
  expect(got.status).toBe(200);
  expect(await listing(folder)).toContain(name);
});

// ── POST /api/files/rename (rename, and a move: the new last part) ─────────

test("a rename to a name longer than 255 bytes is refused with a plain answer", async () => {
  const folder = join(work, "rename");
  const from = join(folder, "src.txt");
  await expectRefused("rename", [
    ["256-ascii", folder, () =>
      json("/api/files/rename", { from, to: join(folder, ascii(256, "r")) })],
    ["300-bytes-100-chars", folder, () =>
      json("/api/files/rename", { from, to: join(folder, threeByte) })],
    ["path-over-4096-bytes", folder, () =>
      json("/api/files/rename", { from, to: join(deep, ascii(200, "p")) })],
  ]);
  expect(await readFile(from, "utf8")).toBe("source\n");
});

test("a rename to a name of exactly 255 bytes is done", async () => {
  const folder = join(work, "rename");
  const name = ascii(255, "r");
  const got = await answer(
    "rename",
    "255-ascii",
    await json("/api/files/rename", {
      from: join(folder, "src.txt"),
      to: join(folder, name),
    }),
  );
  expect(got.status).toBe(200);
  expect(await readFile(join(folder, name), "utf8")).toBe("source\n");
});
