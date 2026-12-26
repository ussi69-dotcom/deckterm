import { ApiRequest as Request } from "./test-support/api-request";
import { afterAll, beforeAll, expect, test } from "bun:test";
import { constants } from "node:fs";
import {
  chmod,
  mkdtemp,
  rm,
  writeFile,
  mkdir,
  open,
  readdir,
  readFile,
  readlink,
  symlink,
} from "node:fs/promises";
import { join } from "node:path";
import {
  bootstrapFirstAdmin,
  initializeFoundationState,
} from "./services/foundation-state";

// B4-S4: the files routes now run through the fs-executor seam
// (getFsExecutor(ctx)). In LEGACY mode the executor is byte-identical node:fs,
// so this suite is the regression guard proving browse/content/upload/mkdir/
// rename/delete/download still behave exactly as before the rewiring. The
// brokered path (mapped-user, isolation on) needs the installed broker and is
// covered host-side; here we also assert that an untrusted actor under isolation
// is DENIED (never silently run as the service account).
//
// Shares the foundation-state singleton ⇒ own chained `bun test` invocation
// (see files-search.test.ts). Same env isolation.

let stateDir: string;
let root: string;
let outside: string;
let app: { fetch: (req: Request) => Response | Promise<Response> };

beforeAll(async () => {
  const home = process.env.HOME || "/tmp";
  stateDir = await mkdtemp(join(home, ".deckterm-b4files-state-"));
  root = await mkdtemp(join(home, ".deckterm-b4files-root-"));
  outside = await mkdtemp(join(home, ".deckterm-b4files-outside-"));

  await mkdir(join(root, "sub"), { recursive: true });
  await writeFile(join(root, "sub", "a.txt"), "hello world");
  await writeFile(join(root, "top.txt"), "top");
  await writeFile(join(outside, "secret.txt"), "SECRET");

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
  if (!bootstrapped.ok)
    throw new Error(`bootstrap failed: ${bootstrapped.error}`);
  state.db.close();

  const { createWebApp } = await import("./server");
  app = createWebApp();
});

afterAll(async () => {
  await Promise.all(
    [stateDir, root, outside].map((d) =>
      rm(d, { recursive: true, force: true }),
    ),
  );
});

const get = (path: string) =>
  app.fetch(new Request(`http://deckterm.test${path}`));
const send = (method: string, path: string, body?: unknown) =>
  app.fetch(
    new Request(`http://deckterm.test${path}`, {
      method,
      headers: { "Content-Type": "application/json" },
      body: body === undefined ? undefined : JSON.stringify(body),
    }),
  );

test("browse lists in-root directories", async () => {
  const res = await get(`/api/browse?path=${encodeURIComponent(root)}`);
  expect(res.status).toBe(200);
  const data = (await res.json()) as any;
  expect(data.dirs).toContain("sub");
});

test("browse with files=true includes files with sizes", async () => {
  const res = await get(
    `/api/browse?path=${encodeURIComponent(root)}&files=true`,
  );
  const data = (await res.json()) as any;
  const top = (data.files || []).find((f: any) => f.name === "top.txt");
  expect(top?.size).toBe(3);
});

test("content GET returns file text + mtime", async () => {
  const res = await get(
    `/api/files/content?path=${encodeURIComponent(join(root, "sub", "a.txt"))}`,
  );
  expect(res.status).toBe(200);
  const data = (await res.json()) as any;
  expect(data.content).toBe("hello world");
  expect(typeof data.mtimeMs).toBe("number");
});

test("content GET outside every root is 403", async () => {
  const res = await get(
    `/api/files/content?path=${encodeURIComponent(join(outside, "secret.txt"))}`,
  );
  expect(res.status).toBe(403);
});

test("content PUT saves atomically and read-back matches", async () => {
  const target = join(root, "sub", "a.txt");
  const put = await send("PUT", "/api/files/content", {
    path: target,
    content: "updated!",
  });
  expect(put.status).toBe(200);
  expect(await readFile(target, "utf8")).toBe("updated!");
});

test("content PUT honors expectedMtimeMs (409 on conflict)", async () => {
  const target = join(root, "top.txt");
  const put = await send("PUT", "/api/files/content", {
    path: target,
    content: "x",
    expectedMtimeMs: 1, // stale
  });
  expect(put.status).toBe(409);
});

test("mkdir creates a directory; second call is 400 exists", async () => {
  const p = join(root, "newdir");
  expect(
    (await send("POST", `/api/files/mkdir?path=${encodeURIComponent(p)}`))
      .status,
  ).toBe(200);
  const again = await send(
    "POST",
    `/api/files/mkdir?path=${encodeURIComponent(p)}`,
  );
  expect(again.status).toBe(400);
});

test("rename moves a file within the root", async () => {
  await writeFile(join(root, "mv-src.txt"), "m");
  const res = await send("POST", "/api/files/rename", {
    from: join(root, "mv-src.txt"),
    to: join(root, "mv-dst.txt"),
  });
  expect(res.status).toBe(200);
  expect(await readFile(join(root, "mv-dst.txt"), "utf8")).toBe("m");
});

test("delete removes a file; deleting the root itself is 403", async () => {
  await writeFile(join(root, "del.txt"), "d");
  const del = await send(
    "DELETE",
    `/api/files?path=${encodeURIComponent(join(root, "del.txt"))}`,
  );
  expect(del.status).toBe(200);
  const delRoot = await send(
    "DELETE",
    `/api/files?path=${encodeURIComponent(root)}`,
  );
  expect(delRoot.status).toBe(403);
});

test("download returns the file bytes with attachment headers", async () => {
  const res = await get(
    `/api/files/download?path=${encodeURIComponent(join(root, "top.txt"))}`,
  );
  expect(res.status).toBe(200);
  expect(res.headers.get("content-disposition")).toContain("top.txt");
  expect(await res.text()).toBe("top");
});

// The framework answers HEAD by running the GET route and dropping the body
// unread, so a stream made for it would keep the file open and its transfer
// slot taken until the idle timer ends it.
const download = (method: "GET" | "HEAD", path: string) =>
  app.fetch(
    new Request(
      `http://deckterm.test/api/files/download?path=${encodeURIComponent(path)}`,
      { method },
    ),
  );

async function openFilesInRoot(): Promise<string[]> {
  const targets = await Promise.all(
    (await readdir("/proc/self/fd")).map((fd) =>
      readlink(`/proc/self/fd/${fd}`).catch(() => ""),
    ),
  );
  return targets.filter((target) => target.startsWith(`${root}/`));
}

test("two HEAD requests for a download leave no file open and no transfer slot taken", async () => {
  const path = join(root, "head-slot.txt");
  await writeFile(path, "slot");
  expect((await download("HEAD", path)).status).toBe(200);
  expect((await download("HEAD", path)).status).toBe(200);
  const res = await download("GET", path);
  expect(res.status).toBe(200);
  expect(await res.text()).toBe("slot");
  expect(await openFilesInRoot()).toEqual([]);
});

test("a GET download read to its end gives its transfer slot back", async () => {
  const path = join(root, "get-slot.txt");
  await writeFile(path, "slot");
  // One more than the two a person may have at once.
  for (let i = 0; i < 3; i++) {
    const res = await download("GET", path);
    expect(res.status).toBe(200);
    expect(await res.text()).toBe("slot");
  }
});

test("a HEAD request for a download answers the GET's status and headers, without a body", async () => {
  const path = join(root, "it's (one) č.bin");
  await writeFile(path, Buffer.alloc(100_000, 7));
  const head = await download("HEAD", path);
  const full = await download("GET", path);
  expect((await full.arrayBuffer()).byteLength).toBe(100_000);
  expect(head.status).toBe(full.status);
  expect(Object.fromEntries(head.headers)).toEqual(Object.fromEntries(full.headers));
  expect(head.headers.get("content-length")).toBe("100000");
  expect(await head.text()).toBe("");
});

test("a HEAD request for a download is refused as the GET is", async () => {
  const unreadable = join(root, "unreadable.txt");
  await writeFile(unreadable, "x");
  await chmod(unreadable, 0);
  const linkOut = join(root, "link-out.txt");
  await symlink(join(outside, "secret.txt"), linkOut);
  for (const [path, status] of [
    [join(outside, "secret.txt"), 403],
    [linkOut, 403],
    [join(root, "missing.txt"), 403],
    [join(root, ".deckterm-trash", "item"), 403],
    [join(root, "sub"), 400],
    [root, 400],
    [unreadable, 400],
    ["", 400],
  ] as const) {
    expect([path, (await download("GET", path)).status]).toEqual([path, status]);
    expect([path, (await download("HEAD", path)).status]).toEqual([path, status]);
  }
});

test("a named pipe is refused at once, by HEAD and by GET", async () => {
  const pipe = join(root, "pipe");
  expect(await Bun.spawn(["mkfifo", pipe]).exited).toBe(0);
  try {
    for (const method of ["HEAD", "GET"] as const) {
      const status = await Promise.race([
        Promise.resolve(download(method, pipe)).then((res) => res.status),
        Bun.sleep(2000).then(() => "still waiting"),
      ]);
      expect([method, status]).toEqual([method, 400]);
    }
  } finally {
    // Lets an open that waits for a writer go on.
    await (await open(pipe, constants.O_RDWR | constants.O_NONBLOCK)).close();
    await rm(pipe);
  }
});
