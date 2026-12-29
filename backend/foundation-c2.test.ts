import { ApiRequest as Request } from "./test-support/api-request";
import { afterAll, beforeAll, expect, spyOn, test } from "bun:test";
import { Database } from "bun:sqlite";
import fsPromises, {
  chmod,
  lstat,
  mkdir,
  mkdtemp,
  readdir,
  readFile,
  readlink,
  rm,
  symlink,
  writeFile,
} from "node:fs/promises";
import { basename, join } from "node:path";
import { forbiddenRootDetail } from "./forbidden-root";
import {
  bootstrapFirstAdmin,
  initializeFoundationState,
} from "./services/foundation-state";

// C2 file/git/task gates share the module-level foundation-state singleton in
// server.ts, so all scenarios run against one initialized app (see task-api.test.ts
// for the same constraint). One state dir + one allowed root is enough to exercise
// the allow path, the audit-lite signal, and the task root-deny path.

let stateDir: string;
let allowedRoot: string;
let outsideRoot: string;
// A second allowed root that is set through a chain of two links.
let linksDir: string;
let linkedRoot: string;
let linkedRealRoot: string;
// A third one, set through a link that lies inside the first; and a fourth,
// whose real name is not UTF-8.
let viaRoot: string;
let oddRoot: string;
let app: { fetch: (req: Request) => Response | Promise<Response> };

beforeAll(async () => {
  const home = process.env.HOME || "/tmp";
  stateDir = await mkdtemp(join(home, ".deckterm-c2-state-"));
  allowedRoot = await mkdtemp(join(home, ".deckterm-c2-root-"));
  outsideRoot = await mkdtemp(join(home, ".deckterm-c2-outside-"));
  await writeFile(join(allowedRoot, "hello.txt"), "hi");
  linksDir = await mkdtemp(join(home, ".deckterm-c2-links-"));
  linkedRealRoot = join(linksDir, "real");
  linkedRoot = join(linksDir, "set");
  await mkdir(linkedRealRoot);
  await symlink(linkedRealRoot, join(linksDir, "hop"));
  await symlink("hop", linkedRoot);
  viaRoot = join(linksDir, "via");
  await mkdir(join(allowedRoot, "via-data"));
  await writeFile(join(allowedRoot, "via-data", "f.txt"), "inside");
  await symlink(join(allowedRoot, "via-data"), join(allowedRoot, "via-current"));
  await symlink(join(allowedRoot, "via-current"), viaRoot);
  oddRoot = join(linksDir, "odd");
  const oddName = Buffer.concat([Buffer.from(`${linksDir}/`), Buffer.from([0xff])]);
  await mkdir(oddName);
  await symlink(oddName, oddRoot);
  await symlink(outsideRoot, join(linksDir, "\ufffd"));

  process.env.DECKTERM_STATE_DIR = stateDir;
  process.env.ALLOWED_FILE_ROOTS = [allowedRoot, linkedRoot, viaRoot, oddRoot].join(",");
  process.env.DECKTERM_RUNTIME_ENV = "development";
  process.env.CF_ACCESS_REQUIRED = "0";
  // Isolate ambient env so the gates run their real allow/deny + audit logic
  // (same class of leak as 95efecb; leaks come from Bun's .env auto-load and
  // from running tests inside a DeckTerm dev terminal that inherits the
  // service environment):
  // - cloudflare-tunnel mode would resolve the edge-trusted tunnel actor and
  //   skip the legacy_path_resolution audit row asserted by C2-1,
  // - DECKTERM_LEGACY_NO_BOOTSTRAP=1 short-circuits requireFileAccess before
  //   any audit write.
  delete process.env.DECKTERM_PUBLISH_MODE;
  delete process.env.DECKTERM_LEGACY_NO_BOOTSTRAP;

  // Bring the foundation into a bootstrapped, secure (non-bypass) state so the
  // gates run their real allow/deny logic. The anonymous test actor is made the
  // first admin, which seeds the default root.use grant.
  const state = await initializeFoundationState({
    stateDir,
    allowedFileRoots: [allowedRoot, linkedRoot],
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
    [stateDir, allowedRoot, outsideRoot, linksDir].map((dir) =>
      rm(dir, { recursive: true, force: true }),
    ),
  );
});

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

test("C2-1: allowed file access emits a legacy_path_resolution audit row, not log spam", async () => {
  const res = await app.fetch(
    new Request(
      `http://deckterm.test/api/browse?path=${encodeURIComponent(allowedRoot)}`,
    ),
  );
  expect(res.status).toBe(200);

  const rows = queryAudit("reason = ?", "legacy_path_resolution");
  expect(rows.length).toBeGreaterThan(0);
  expect(rows[0].decision).toBe("allow");
  expect(rows[0].action).toBe("file.access");
});

test("C2-1b: denied file access returns a structured, explainable payload", async () => {
  // /api/browse intentionally falls back to the default root for unknown
  // paths, so use a strict endpoint. The deny here comes from the legacy
  // allowed-roots resolution, which now carries the same machine-readable
  // reason as the foundation gate so the frontend can explain the 403 and
  // offer a Setup CTA (web/access-denied.js) instead of a blind "Forbidden".
  const res = await app.fetch(
    new Request(
      `http://deckterm.test/api/files/download?path=${encodeURIComponent(
        join(outsideRoot, "nope.txt"),
      )}`,
    ),
  );
  expect(res.status).toBe(403);
  const body = await res.json();
  expect(body.reason).toBe("no_matching_root");
  expect(typeof body.error).toBe("string");
  // The denial names the rejected path and the governing setting + fix.
  expect(body.path).toBe(join(outsideRoot, "nope.txt"));
  expect(body.setting).toBe("ALLOWED_FILE_ROOTS");
  expect(body.message).toContain(join(outsideRoot, "nope.txt"));
  expect(body.message).toContain("ALLOWED_FILE_ROOTS");
  // Outside every root the answer must not depend on whether the path
  // exists: "or does not exist" here would be a host-path existence oracle
  // reachable before any grant check.
  expect(body.message).not.toContain("does not exist");

  // Inside an allowed root a refused path that is missing may say so.
  const inside = join(allowedRoot, "nope.txt");
  const insideRes = await app.fetch(
    new Request(
      `http://deckterm.test/api/files/download?path=${encodeURIComponent(inside)}`,
    ),
  );
  expect(insideRes.status).toBe(403);
  const insideBody = await insideRes.json();
  expect(insideBody.reason).toBe("no_matching_root");
  expect(insideBody.message).toContain("does not exist");
});

// The refused read of a file, with its whole body as it was sent.
async function refusedRead(path: string, route = "/api/files/content") {
  const res = await app.fetch(
    new Request(`http://deckterm.test${route}?path=${encodeURIComponent(path)}`),
  );
  return { path, status: res.status, body: await res.text() };
}
const refusal = (path: string, mayBeMissing: boolean, more = {}) => ({
  path,
  status: 403,
  body: JSON.stringify({
    error: "Forbidden path",
    reason: "no_matching_root",
    ...forbiddenRootDetail({ path, subject: "path", mayBeMissing }),
    ...more,
  }),
});

test("C2-1c: a read says 'missing' only for a name that is not there below a folder inside an allowed root", async () => {
  const at = (...parts: string[]) => join(allowedRoot, "missing", ...parts);
  const outside = join(outsideRoot, "missing");
  await mkdir(at("folder"), { recursive: true });
  await mkdir(join(outside, "deep"), { recursive: true });
  await writeFile(join(outside, "deep", "there.txt"), "there");
  await writeFile(join(outside, "there.txt"), "there");
  await writeFile(at("file.txt"), "file");
  await symlink(at("folder"), at("link-inside"));
  await symlink(at("folder"), join(outside, "link-back"));
  await symlink(outside, at("link-outside"));
  await symlink(join(outside, "there.txt"), at("link-to-file"));
  await symlink(at("nowhere"), at("link-to-nothing"));
  await symlink(join(outside, "nowhere"), at("link-to-nothing-outside"));

  for (const [path, words] of [
    [at("gone.txt"), true],
    [at("folder", "gone.txt"), true],
    [at("link-inside", "gone.txt"), true],
    // The folder is gone as well, or the one above it.
    [at("no-folder", "gone.txt"), true],
    [at("no-folder", "deep", "gone.txt"), true],
    [at("link-inside", "no-folder", "gone.txt"), true],
  ] as const) {
    expect(await refusedRead(path)).toEqual(refusal(path, words, { missing: true }));
  }

  // Everything else has no such field. `words`: whether the message says "or
  // does not exist", which it never does of a path that leaves the roots.
  for (const [path, words] of [
    [join(outside, "there.txt"), false],
    [join(outside, "gone.txt"), false],
    [join(outside, "no-folder", "gone.txt"), false],
    // A link outside the allowed roots is not looked at, wherever it leads.
    [join(outside, "link-back"), false],
    [join(outside, "link-back", "gone.txt"), false],
    [at("link-to-file"), false],
    [at("link-outside", "there.txt"), false],
    [at("link-outside", "gone.txt"), false],
    [at("link-outside", "deep", "there.txt"), false],
    [at("link-outside", "deep", "gone.txt"), false],
    [at("link-outside", "no-folder", "gone.txt"), false],
    [at("link-to-nothing"), true],
    [at("link-to-nothing-outside"), false],
    [at("link-to-nothing", "gone.txt"), true],
    [at("link-to-nothing-outside", "deep", "gone.txt"), false],
    [at("file.txt", "gone.txt"), true],
    [at("file.txt", "no-folder", "gone.txt"), true],
  ] as const) {
    expect(await refusedRead(path)).toEqual(refusal(path, words));
  }

  // Only the read of a file's text says it.
  const gone = at("gone.txt");
  expect(await refusedRead(gone, "/api/files/download")).toEqual(refusal(gone, true));
});

// The superuser enters every folder.
test.skipIf(process.getuid?.() === 0)(
  "C2-1d: a read says nothing of a name in a folder that the service may not enter",
  async () => {
    const locked = join(allowedRoot, "locked");
    await mkdir(locked);
    await writeFile(join(locked, "there.txt"), "there");
    await chmod(locked, 0o000);
    try {
      for (const name of ["there.txt", "gone.txt", "no-folder/gone.txt"]) {
        const path = join(locked, name);
        expect(await refusedRead(path)).toEqual(refusal(path, true));
      }
    } finally {
      await chmod(locked, 0o700);
    }
  },
);

// One request, with its whole answer as it was sent.
async function send(method: string, route: string, body?: unknown) {
  const form = body instanceof FormData;
  const res = await app.fetch(
    new Request(`http://deckterm.test${route}`, {
      method,
      ...(form ? { body } : {}),
      ...(body && !form
        ? { headers: { "content-type": "application/json" }, body: JSON.stringify(body) }
        : {}),
    }),
  );
  return { status: res.status, body: await res.text() };
}

// What every route that takes a path answers for this one.
async function answersFor(path: string) {
  const asked = encodeURIComponent(path);
  const upload = new FormData();
  upload.append("file", new Blob(["new"]), "new.txt");
  return {
    read: await send("GET", `/api/files/content?path=${asked}`),
    download: await send("GET", `/api/files/download?path=${asked}`),
    remove: await send("DELETE", `/api/files?path=${asked}`),
    save: await send("PUT", "/api/files/content", { path, content: "new" }),
    create: await send("PUT", "/api/files/content", { path, content: "new", createOnly: true }),
    folder: await send("POST", `/api/files/mkdir?path=${asked}`),
    renameTo: await send("POST", "/api/files/rename", { from: join(allowedRoot, "hello.txt"), to: path }),
    renameFrom: await send("POST", "/api/files/rename", { from: path, to: join(allowedRoot, "moved.txt") }),
    tree: await send("GET", `/api/files/tree?cwd=${asked}`),
    search: await send("POST", "/api/files/search", { cwd: path, query: "there" }),
    replace: await send("POST", "/api/files/replace", { cwd: path, query: "there", replacement: "x", preview: true }),
    upload: await send("POST", `/api/files/upload?path=${asked}`, upload),
    trash: await send("GET", `/api/files/trash?path=${asked}`),
    git: await send("GET", `/api/git/status?cwd=${asked}`),
    task: await send("POST", "/api/tasks", { title: "t", description: "d", projectRoot: path }),
  };
}

// Every entry of a folder with what is in it, links as links.
async function entriesOf(folder: string): Promise<string[]> {
  const out: string[] = [];
  for (const name of (await readdir(folder)).sort()) {
    const path = join(folder, name);
    const st = await lstat(path);
    if (st.isDirectory()) {
      out.push(`${path}/`, ...(await entriesOf(path)));
    } else {
      out.push(`${path}: ${st.isSymbolicLink() ? await readlink(path) : await readFile(path, "utf8")}`);
    }
  }
  return out;
}

// Written out, not joined: join() would take the ".." away.
test.each([
  ["leads out of them", (probe: string, relative: string) => [probe, relative, `${probe}/a.txt`]],
  [
    "leads out of them and back",
    (probe: string, relative: string, root: string) => [
      `${probe}/../../${root}`,
      `${relative}/../../${root}`,
    ],
  ],
  [
    "leads out of them and back to a name that is not there",
    (probe: string, _relative: string, root: string) => [`${probe}/../../${root}/new`],
  ],
])("C2-1e: a path whose way leaves the allowed folders is refused the same way whatever is outside: a link that %s", async (_what, targets) => {
  const link = join(allowedRoot, "leads-out");
  const probe = join(outsideRoot, "probe");
  const states = {
    folder: async () => {
      await mkdir(probe);
      await writeFile(join(probe, "a.txt"), "there");
    },
    file: () => writeFile(probe, "there"),
    nothing: async () => {},
  };
  for (const target of targets(probe, `../${basename(outsideRoot)}/probe`, basename(allowedRoot))) {
    for (const path of [link, join(link, "a.txt"), join(link, "hello.txt"), join(link, "gone", "new.txt")]) {
      const seen: Array<Awaited<ReturnType<typeof answersFor>>> = [];
      for (const make of Object.values(states)) {
        await make();
        await symlink(target, link);
        const before = [await entriesOf(allowedRoot), await entriesOf(outsideRoot)];
        try {
          seen.push(await answersFor(path));
          expect([await entriesOf(allowedRoot), await entriesOf(outsideRoot)]).toEqual(before);
        } finally {
          await rm(link, { recursive: true, force: true });
          await rm(probe, { recursive: true, force: true });
          await rm(join(allowedRoot, "new"), { recursive: true, force: true });
          await rm(join(allowedRoot, "moved.txt"), { recursive: true, force: true });
          await writeFile(join(allowedRoot, "hello.txt"), "hi");
        }
      }
      for (const [route, { status, body }] of Object.entries(seen[0])) {
        expect([route, status]).toEqual([route, 403]);
        expect(body).not.toContain("does not exist");
        expect(JSON.parse(body)).not.toHaveProperty("missing");
      }
      expect(seen[0].read).toEqual({ status: 403, body: refusal(path, false).body });
      expect(seen[1]).toEqual(seen[0]);
      expect(seen[2]).toEqual(seen[0]);
    }
  }
}, 60_000);

test("C2-1g: a link whose target is not valid UTF-8 never opens the entry that its text form names", async () => {
  // As text the one byte 0xFF becomes the replacement character, so two
  // different entries of the folder get one name.
  const oddName = Buffer.from([0xff]);
  const link = join(allowedRoot, "odd-link");
  const lookalike = join(allowedRoot, "\ufffd");
  const secret = join(outsideRoot, "secret.txt");
  await writeFile(Buffer.concat([Buffer.from(`${allowedRoot}/`), oddName]), "odd");
  await symlink(oddName, link);
  await symlink(secret, lookalike);
  const seen: Array<Awaited<ReturnType<typeof answersFor>>> = [];
  try {
    for (const make of [() => writeFile(secret, "outside words"), () => rm(secret)]) {
      await make();
      const answers = await answersFor(link);
      for (const [route, { status, body }] of Object.entries(answers)) {
        expect([route, status]).toEqual([route, 403]);
        expect(body).not.toContain("outside words");
      }
      expect(answers.read).toEqual({ status: 403, body: refusal(link, false).body });
      expect((await readdir(outsideRoot)).includes("secret.txt")).toBe(seen.length === 0);
      if (seen.length === 0) expect(await readFile(secret, "utf8")).toBe("outside words");
      seen.push(answers);
    }
    expect(seen[1]).toEqual(seen[0]);
  } finally {
    await rm(Buffer.concat([Buffer.from(`${allowedRoot}/`), oddName]), { force: true });
    await rm(link, { force: true });
    await rm(lookalike, { force: true });
  }
});

test("C2-1f: a link inside an allowed root to a place inside it works, whether something is there or not", async () => {
  const folder = join(allowedRoot, "links");
  const at = (name: string) => join(folder, name);
  await mkdir(at("sub"), { recursive: true });
  for (const target of [at("real.txt"), "real.txt", "sub/../real.txt", `../${basename(folder)}/real.txt`]) {
    await writeFile(at("real.txt"), "real");
    await symlink(target, at("link"));
    const read = await send("GET", `/api/files/content?path=${encodeURIComponent(at("link"))}`);
    expect(read.status).toBe(200);
    expect(JSON.parse(read.body)).toMatchObject({ path: at("real.txt"), content: "real" });
    // A save goes to the file the link leads to, and the link stays.
    const save = await send("PUT", "/api/files/content", { path: at("link"), content: "saved" });
    expect(JSON.parse(save.body)).toMatchObject({ ok: true, path: at("real.txt") });
    expect(await readFile(at("real.txt"), "utf8")).toBe("saved");
    expect(await readlink(at("link"))).toBe(target);

    // The target is gone: the read is refused, and a save puts the file in the
    // place of the link; the link's target is not created.
    await rm(at("real.txt"));
    expect(await refusedRead(at("link"))).toEqual(refusal(at("link"), true));
    const over = await send("PUT", "/api/files/content", { path: at("link"), content: "new" });
    expect(JSON.parse(over.body)).toMatchObject({ ok: true, path: at("link") });
    expect((await lstat(at("link"))).isFile()).toBe(true);
    expect((await readdir(folder)).sort()).toEqual(["link", "sub"]);
    await rm(at("link"));
  }
});

test("C2-1k: an upload never tells what a link of its name leads to outside", async () => {
  const link = join(allowedRoot, "leads-out");
  const probe = join(outsideRoot, "probe");
  const uploadAs = (onExists: string) => {
    const form = new FormData();
    form.append("file", new Blob(["new"]), "leads-out");
    return send("POST", `/api/files/upload?path=${encodeURIComponent(allowedRoot)}${onExists}`, form);
  };
  await symlink(probe, link);
  for (const choice of ["", "&onExists=keep_both", "&onExists=replace"]) {
    for (const make of [() => mkdir(probe), () => writeFile(probe, "there"), async () => {}]) {
      await make();
      const answer = await uploadAs(choice);
      expect([choice, answer]).toEqual([choice, { status: 403, body: refusal(link, false).body }]);
      expect(await readlink(link)).toBe(probe);
      await rm(probe, { recursive: true, force: true });
    }
  }
  await rm(link);
});

test("C2-1h: a new name may begin with two dots", async () => {
  const folder = join(allowedRoot, "dots");
  await mkdir(folder);
  const at = (name: string) => join(folder, name);
  const save = await send("PUT", "/api/files/content", { path: at("..draft"), content: "draft" });
  expect(JSON.parse(save.body)).toMatchObject({ ok: true, path: at("..draft") });
  const made = await send("POST", `/api/files/mkdir?path=${encodeURIComponent(at("..."))}`);
  expect(JSON.parse(made.body)).toEqual({ ok: true, path: at("...") });
  const renamed = await send("POST", "/api/files/rename", { from: at("..draft"), to: at("..final") });
  expect(JSON.parse(renamed.body)).toEqual({ ok: true });
  expect((await readdir(folder)).sort()).toEqual(["...", "..final"]);
  expect(await readFile(at("..final"), "utf8")).toBe("draft");
});

test("C2-1i: a new file and a new folder are made below a root that is set through links", async () => {
  const at = (name: string) => join(linkedRoot, name);
  const real = (name: string) => join(linkedRealRoot, name);
  const made = await send("POST", `/api/files/mkdir?path=${encodeURIComponent(at("folder"))}`);
  expect(JSON.parse(made.body)).toEqual({ ok: true, path: real("folder") });
  const save = await send("PUT", "/api/files/content", { path: at("folder/new.txt"), content: "new" });
  expect(JSON.parse(save.body)).toMatchObject({ ok: true, path: real("folder/new.txt") });
  const renamed = await send("POST", "/api/files/rename", { from: at("folder/new.txt"), to: at("moved.txt") });
  expect(JSON.parse(renamed.body)).toEqual({ ok: true });
  const read = await send("GET", `/api/files/content?path=${encodeURIComponent(at("moved.txt"))}`);
  expect(JSON.parse(read.body)).toMatchObject({ path: real("moved.txt"), content: "new" });
  expect(await refusedRead(at("gone.txt"))).toEqual(refusal(at("gone.txt"), true, { missing: true }));
  // The folder that holds the link of the root is no allowed folder.
  expect(await refusedRead(linksDir)).toEqual(refusal(linksDir, false));
  expect(await refusedRead(join(linksDir, "hop", "moved.txt"))).toEqual(
    refusal(join(linksDir, "hop", "moved.txt"), false),
  );
});

test("C2-1n: a root that is set through a link inside another root never leads out, also when that link is changed later", async () => {
  const path = join(viaRoot, "f.txt");
  const current = join(allowedRoot, "via-current");
  const read = () => send("GET", `/api/files/content?path=${encodeURIComponent(path)}`);
  expect((await read()).status).toBe(200);
  const probe = join(outsideRoot, "probe");
  try {
    for (const target of [probe, `${probe}/../../${basename(allowedRoot)}/via-data`]) {
      await rm(current);
      await symlink(target, current);
      const seen: Array<Awaited<ReturnType<typeof answersFor>>> = [];
      for (const make of [() => mkdir(probe), () => writeFile(probe, "there"), async () => {}]) {
        await make();
        const answers = await answersFor(join(viaRoot, "gone.txt"));
        const kept = await read();
        expect(JSON.parse(kept.body)).toMatchObject({ content: "inside" });
        seen.push(answers);
        await rm(join(allowedRoot, "via-data", "gone.txt"), { recursive: true, force: true });
        await writeFile(join(allowedRoot, "hello.txt"), "hi");
        await rm(join(allowedRoot, "moved.txt"), { recursive: true, force: true });
        await rm(probe, { recursive: true, force: true });
      }
      // A refusal is compared whole; an answer about something that was made
      // holds times and ids, so there the status is.
      const comparable = (answers: Awaited<ReturnType<typeof answersFor>>) =>
        Object.entries(answers).map(([route, { status, body }]) => [
          route,
          status,
          status === 200 || status === 201 ? "" : body,
        ]);
      expect(comparable(seen[1])).toEqual(comparable(seen[0]));
      expect(comparable(seen[2])).toEqual(comparable(seen[0]));
    }
  } finally {
    await rm(current, { force: true });
    await symlink(join(allowedRoot, "via-data"), current);
  }
});

test("C2-1o: a root whose real name is not valid UTF-8 opens nothing, and never the entry that its text form names", async () => {
  await writeFile(join(outsideRoot, "odd-secret.txt"), "outside words");
  const answers = await answersFor(join(oddRoot, "odd-secret.txt"));
  for (const [route, { status, body }] of Object.entries(answers)) {
    expect([route, status]).toEqual([route, 403]);
    expect(body).not.toContain("outside words");
  }
  const made = await send("PUT", "/api/files/content", { path: join(oddRoot, "new.txt"), content: "new" });
  expect(made.status).toBe(403);
  expect((await readdir(outsideRoot)).includes("new.txt")).toBe(false);
  await rm(join(outsideRoot, "odd-secret.txt"), { force: true });
});

test("C2-1j: what is made through a link inside a root is named by its real place, in the answer and in the audit row", async () => {
  const folder = join(allowedRoot, "made");
  const real = (name: string) => join(folder, "real", name);
  const at = (name: string) => join(folder, "link", name);
  await mkdir(join(folder, "real"), { recursive: true });
  await symlink("real", join(folder, "link"));
  const save = await send("PUT", "/api/files/content", { path: at("a.txt"), content: "a" });
  expect(JSON.parse(save.body)).toMatchObject({ ok: true, path: real("a.txt") });
  expect(
    queryAudit("action = ? and data_json like ?", "file.write", `%${real("a.txt")}%`).length,
  ).toBe(1);
  const made = await send("POST", `/api/files/mkdir?path=${encodeURIComponent(at("sub"))}`);
  expect(JSON.parse(made.body)).toEqual({ ok: true, path: real("sub") });
  const renamed = await send("POST", "/api/files/rename", { from: at("a.txt"), to: at("b.txt") });
  expect(JSON.parse(renamed.body)).toEqual({ ok: true });
  expect((await readdir(join(folder, "real"))).sort()).toEqual(["b.txt", "sub"]);
});

test("C2-1l: how many links are read for a request, a listing, and a search with many matches", async () => {
  const folder = join(allowedRoot, "count", "many");
  await mkdir(join(folder, "deep"), { recursive: true });
  for (let i = 0; i < 300; i += 1) await writeFile(join(folder, `f${i}.txt`), "needle\n");
  await writeFile(join(folder, "deep", "lines.txt"), "haystack\n".repeat(40));
  const reads = spyOn(fsPromises, "readlink");
  const readsOf = async (request: () => Promise<{ status: number; body: string }>) => {
    reads.mockClear();
    const { status, body } = await request();
    expect(status).toBe(200);
    return { reads: reads.mock.calls.length, answer: JSON.parse(body) };
  };
  try {
    const asked = encodeURIComponent(folder);
    // One for each name below the root, however much the folder holds.
    const read = await readsOf(() =>
      send("GET", `/api/files/content?path=${encodeURIComponent(join(folder, "deep", "lines.txt"))}`),
    );
    expect(read.reads).toBe(4);
    const browse = await readsOf(() => send("GET", `/api/browse?files=true&path=${asked}`));
    expect([browse.answer.files.length, browse.reads]).toEqual([300, 2]);
    const tree = await readsOf(() => send("GET", `/api/files/tree?cwd=${asked}`));
    expect([tree.answer.files.length, tree.reads]).toEqual([301, 2]);
    // A search follows the folder once, and each file with a match once.
    const files = await readsOf(() => send("POST", "/api/files/search", { cwd: folder, query: "needle" }));
    expect([files.answer.matches.length, files.reads]).toEqual([300, 2 + 300 * 3]);
    const lines = await readsOf(() => send("POST", "/api/files/search", { cwd: folder, query: "haystack" }));
    expect([lines.answer.matches.length, lines.reads]).toEqual([40, 2 + 4]);
  } finally {
    reads.mockRestore();
    await rm(join(allowedRoot, "count"), { recursive: true });
  }
});

test("C2-1m: a path with a NUL character or of an extreme length is refused, never a server error", async () => {
  for (const [path, words] of [
    [join(allowedRoot, "a\0b"), true],
    [join(allowedRoot, "hello.txt\0"), true],
    [`${allowedRoot}/${"n".repeat(300)}`, true],
    [`${allowedRoot}${"/a".repeat(20_000)}`, true],
    [`${outsideRoot}${"/a".repeat(20_000)}`, false],
  ] as const) {
    const answer = await refusedRead(path);
    expect(answer.status).toBe(403);
    expect(JSON.parse(answer.body).message.includes("does not exist")).toBe(words);
    for (const { status } of Object.values(await answersFor(path))) {
      expect([400, 403]).toContain(status);
    }
  }
});

test("C2-2: task create with a forbidden root is denied and writes a foundation audit deny row", async () => {
  const res = await app.fetch(
    new Request("http://deckterm.test/api/tasks", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        title: "Forbidden root task",
        description: "Should be rejected before the task runner sees it.",
        projectRoot: outsideRoot,
        useWorktree: false,
      }),
    }),
  );
  expect(res.status).toBe(403);
  const denied = await res.json();
  expect(denied.error).toBe("Forbidden project root");
  expect(denied.reason).toBe("forbidden_root");
  expect(denied.path).toBe(outsideRoot);
  expect(denied.message).toContain("ALLOWED_FILE_ROOTS");
  // outsideRoot exists, so the denial says plainly that it is out of bounds.
  expect(denied.message).not.toContain("does not exist");

  // taskRunner already throws for forbidden roots, but C2 routes the decision
  // through the foundation layer so it is audited consistently with file/git/terminal.
  const rows = queryAudit("action = ? and decision = ?", "task.create", "deny");
  expect(rows.length).toBeGreaterThan(0);
});

test("C2-3: onboarding remediate route returns success:false for an unknown remediation id", async () => {
  const res = await app.fetch(
    new Request("http://deckterm.test/api/onboarding/remediate", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ remediationId: "does-not-exist" }),
    }),
  );
  expect(res.status).toBe(200);
  const data = await res.json();
  expect(data.success).toBe(false);
});

test("C2-2b: file content roundtrip — GET reads, PUT saves atomically with conflict guard", async () => {
  const target = join(allowedRoot, "hello.txt");

  const getRes = await app.fetch(
    new Request(
      `http://deckterm.test/api/files/content?path=${encodeURIComponent(target)}`,
    ),
  );
  expect(getRes.status).toBe(200);
  const getBody = await getRes.json();
  expect(getBody.content).toBe("hi");
  expect(typeof getBody.mtimeMs).toBe("number");

  const putRes = await app.fetch(
    new Request("http://deckterm.test/api/files/content", {
      method: "PUT",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        path: target,
        content: "hello editor",
        expectedMtimeMs: getBody.mtimeMs,
      }),
    }),
  );
  expect(putRes.status).toBe(200);
  expect(await readFile(target, "utf8")).toBe("hello editor");

  // Stale expectedMtimeMs (pre-save) must 409 instead of clobbering.
  const conflictRes = await app.fetch(
    new Request("http://deckterm.test/api/files/content", {
      method: "PUT",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        path: target,
        content: "lost update",
        expectedMtimeMs: getBody.mtimeMs,
      }),
    }),
  );
  expect(conflictRes.status).toBe(409);
  expect(await readFile(target, "utf8")).toBe("hello editor");
});

test("C2-2c: file content endpoints deny outside registered roots", async () => {
  const res = await app.fetch(
    new Request(
      `http://deckterm.test/api/files/content?path=${encodeURIComponent(
        join(outsideRoot, "hello.txt"),
      )}`,
    ),
  );
  expect(res.status).toBe(403);
  const body = await res.json();
  expect(body.reason).toBe("no_matching_root");
});
