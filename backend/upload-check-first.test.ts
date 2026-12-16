import { afterAll, beforeAll, expect, test } from "bun:test";
import { existsSync, readFileSync } from "node:fs";
import { mkdir, mkdtemp, rename, rm, symlink, writeFile } from "node:fs/promises";
import { connect, type Socket } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";

// The two upload routes (POST /api/files/upload, POST /api/clipboard/image)
// make every check that needs no body (the folder's grant, the path, onExists,
// the clipboard writer, the content type) BEFORE the body is read, so a
// refused upload is answered at once and never held in memory or in one of
// the person's two transfer slots (docs/plans/2026-12-16-upload-check-before-body.md).
// A real server in a child process: Bun's own handling of a body nobody read
// is part of what is proven, and app.fetch would skip it.

const B = "deckterm-test-boundary";
const FORM_START =
  "--" + B + '\r\nContent-Disposition: form-data; name="file"; filename="a.txt"\r\nContent-Type: text/plain\r\n\r\nhello';

let dir = "";
let root = "";
let port = 0;
let child: ReturnType<typeof Bun.spawn> | undefined;
const open: Socket[] = [];

beforeAll(async () => {
  dir = await mkdtemp(join(tmpdir(), "dk-upchk-"));
  root = join(dir, "root");
  await mkdir(join(root, "inbox"), { recursive: true });
  const script = `const {startWebServer} = await import(${JSON.stringify(new URL("./server.ts", import.meta.url).pathname)}); try {const server=await startWebServer('127.0.0.1',0); console.log('READY:'+server.port); setInterval(()=>{},1000);} catch(e) {console.error(e);process.exit(1)}`;
  // Every setting the server reads is pinned: the child never sees the
  // caller's state folder, home or service settings.
  const env: Record<string, string> = {
    PATH: process.env.PATH ?? "/usr/bin:/bin",
    HOME: dir,
    LANG: "C.UTF-8",
    DECKTERM_STATE_DIR: join(dir, "state"),
    ALLOWED_FILE_ROOTS: root,
    HOST: "127.0.0.1",
    PORT: "0",
    DECKTERM_RUNTIME_ENV: "development",
    DECKTERM_PUBLISH_MODE: "local",
    DECKTERM_LEGACY_NO_BOOTSTRAP: "1",
    DECKTERM_OS_ISOLATION: "0",
    CF_ACCESS_REQUIRED: "0",
    TMUX_BACKEND: "0",
    DECKTERM_PREFLIGHT: "0",
  };
  child = Bun.spawn([process.execPath, "--no-env-file", "-e", script], {
    env,
    cwd: dir,
    stdout: "pipe",
    stderr: "inherit",
  });
  const reader = (child.stdout as ReadableStream<Uint8Array>).getReader();
  let text = "";
  while (!port) {
    const result = await reader.read();
    if (result.done) throw new Error("Fixture server failed to start");
    text += new TextDecoder().decode(result.value);
    port = Number(/READY:(\d+)/.exec(text)?.[1] || 0);
  }
  reader.releaseLock();
}, 30_000);

afterAll(async () => {
  for (const socket of open) socket.destroy();
  child?.kill();
  await child?.exited;
  if (dir) await rm(dir, { recursive: true, force: true });
});

type Answer = { status: number; body: { error?: string; reason?: string }; ms: number };

// The requests carry X-DeckTerm-Request and no Origin, like the other API
// tests' client (test-support/api-request.ts).

/** Starts an upload on its own connection: the head and the first piece of
 *  the body, then nothing more (a body that never ends). The connection stays
 *  open until the test ends or closes it. */
function startUpload(
  target: string,
  {
    contentType = "multipart/form-data; boundary=" + B,
    contentLength = 1024 * 1024,
    first = FORM_START,
  }: { contentType?: string; contentLength?: number; first?: string } = {},
): { socket: Socket; answer: Promise<Answer> } {
  const started = performance.now();
  const socket = connect(port, "127.0.0.1");
  open.push(socket);
  const answer = new Promise<Answer>((resolve, reject) => {
    let received = Buffer.alloc(0);
    socket.on("connect", () => {
      socket.write(
        [
          "POST " + target + " HTTP/1.1",
          "Host: 127.0.0.1:" + port,
          "X-DeckTerm-Request: 1",
          "Content-Type: " + contentType,
          "Content-Length: " + contentLength,
          "",
          "",
        ].join("\r\n") + first,
      );
    });
    socket.on("data", (chunk: Buffer) => {
      received = Buffer.concat([received, chunk]);
      const text = received.toString("latin1");
      const end = text.indexOf("\r\n\r\n");
      if (end < 0) return;
      const length = Number(/content-length: *(\d+)/i.exec(text.slice(0, end))?.[1] ?? -1);
      if (length < 0 || received.length - end - 4 < length) return;
      resolve({
        status: Number(text.split(" ")[1]),
        body: JSON.parse(text.slice(end + 4, end + 4 + length)),
        ms: performance.now() - started,
      });
    });
    socket.on("error", reject);
    socket.on("close", () => reject(new Error("closed without an answer")));
  });
  answer.catch(() => {});
  return { socket, answer };
}

function within<T>(promise: Promise<T>, ms: number, what: string): Promise<T> {
  return Promise.race([
    promise,
    new Promise<T>((_, reject) =>
      setTimeout(() => reject(new Error(what + ": no answer within " + ms + " ms")), ms),
    ),
  ]);
}

/** A whole upload of one small file through fetch, as the page sends it. */
async function upload(name: string, content = "hello"): Promise<Response> {
  const form = new FormData();
  form.append("file", new Blob([content]), name);
  return fetch(
    "http://127.0.0.1:" + port + "/api/files/upload?path=" + encodeURIComponent(join(root, "inbox")) + "&onExists=keep_both",
    { method: "POST", body: form, headers: { "X-DeckTerm-Request": "1" } },
  );
}

const q = (value: string) => encodeURIComponent(value);

test("a refused upload is answered while its body is still open, and its slot is free at once", async () => {
  const refused: Array<[label: string, target: string, contentType: string | undefined, status: number, error: string]> = [
    ["a folder outside the allowed roots", "/api/files/upload?path=" + q(dir), undefined, 403, "Forbidden path"],
    ["no path", "/api/files/upload", undefined, 400, "Path required"],
    ["a bad onExists", "/api/files/upload?path=" + q(join(root, "inbox")) + "&onExists=overwrite", undefined, 400, 'onExists must be "keep_both" or "replace"'],
    ["an image of a type that is not allowed", "/api/clipboard/image", "text/plain", 400, "Invalid image type. Allowed: PNG, JPEG, GIF, WEBP"],
  ];
  for (const [label, target, contentType, status, error] of refused) {
    // Two at once: with the old order each held one of the person's two
    // slots until the body ended or went quiet for 30 s.
    const uploads = [startUpload(target, { contentType }), startUpload(target, { contentType })];
    for (const { answer } of uploads) {
      const got = await within(answer, 2_000, label);
      expect({ label, status: got.status, error: got.body.error }).toEqual({ label, status, error });
    }
    // Both refused bodies are still open, yet a third upload of the same
    // person is not refused with 429.
    const third = await upload("after-refusal.txt");
    expect({ label, status: third.status }).toEqual({ label, status: 200 });
  }
});

test("the route's 35 s limit is set once and before its checks: a refused upload already had it", async () => {
  // The same app in this process, with a stand-in for the Bun server that
  // records server.timeout(request, seconds) (services/slow-answers.ts).
  const keys = [
    "DECKTERM_STATE_DIR",
    "ALLOWED_FILE_ROOTS",
    "TMUX_BACKEND",
    "CF_ACCESS_REQUIRED",
    "DECKTERM_RUNTIME_ENV",
    "DECKTERM_PUBLISH_MODE",
    "DECKTERM_LEGACY_NO_BOOTSTRAP",
    "DECKTERM_OS_ISOLATION",
  ] as const;
  const previous = Object.fromEntries(keys.map((key) => [key, process.env[key]]));
  process.env.DECKTERM_STATE_DIR = join(dir, "state-in-process");
  process.env.ALLOWED_FILE_ROOTS = root;
  process.env.TMUX_BACKEND = "0";
  process.env.CF_ACCESS_REQUIRED = "0";
  process.env.DECKTERM_RUNTIME_ENV = "development";
  delete process.env.DECKTERM_PUBLISH_MODE;
  process.env.DECKTERM_LEGACY_NO_BOOTSTRAP = "1";
  process.env.DECKTERM_OS_ISOLATION = "0";
  try {
    const { createWebApp } = await import("./server");
    const app = createWebApp() as unknown as {
      fetch: (request: Request, env: unknown) => Response | Promise<Response>;
    };
    const send = async (target: string, contentType?: string) => {
      const seconds: number[] = [];
      const form = new FormData();
      form.append("file", new Blob(["limit"]), "limit.txt");
      const res = await app.fetch(
        new Request("http://deckterm.test" + target, {
          method: "POST",
          body: contentType ? "not a picture" : form,
          headers: { "X-DeckTerm-Request": "1", ...(contentType ? { "Content-Type": contentType } : {}) },
        }),
        { timeout: (_request: Request, s: number) => seconds.push(s) },
      );
      return { status: res.status, seconds };
    };
    expect(await send("/api/files/upload?path=" + q(dir))).toEqual({ status: 403, seconds: [35] });
    expect(await send("/api/clipboard/image", "text/plain")).toEqual({ status: 400, seconds: [35] });
    expect(await send("/api/files/upload?path=" + q(join(root, "inbox")) + "&onExists=keep_both")).toEqual({
      status: 200,
      seconds: [35],
    });
  } finally {
    for (const key of keys) {
      if (previous[key] === undefined) delete process.env[key];
      else process.env[key] = previous[key];
    }
  }
});

test("the limit is set in the upload middleware before the route runs, and nowhere else", () => {
  // Read as text, like slow-answers.test.ts reads broker-client.ts: the
  // order is the point, and a request cannot observe whether the limit came
  // before or after the route's first decision.
  const source = readFileSync(join(import.meta.dir, "server.ts"), "utf8");
  const start = source.indexOf("const readUploadBody = ");
  const middleware = source.indexOf('app.use("/api/*"', start);
  const end = source.indexOf('app.use("/api/*"', middleware + 1);
  expect(start).toBeGreaterThan(0);
  expect(middleware).toBeGreaterThan(start);
  const block = source.slice(start, end);
  const calls = block.split("allowSlowAnswer(").length - 1;
  expect(calls).toBe(1);
  const limit = block.indexOf("allowSlowAnswer(c, rule.route)");
  const reader = block.indexOf("uploadBodyReaders.set(c, async () => {");
  const next = block.indexOf("await next();");
  // In the middleware, before the reader that readUploadBody runs (so not
  // inside it) and before the route.
  expect(limit).toBeGreaterThan(block.indexOf('app.use("/api/*"'));
  expect(limit).toBeLessThan(reader);
  expect(reader).toBeLessThan(next);
  // The upload routes never set it themselves.
  const routes = source.split('app.post("/api/files/upload"')[1]!.split("// Create directory")[0]! +
    source.split('app.post("/api/clipboard/image"')[1]!.split("app.use(")[0]!;
  expect(routes).not.toContain("allowSlowAnswer(");
});

test("the last decision comes right before the first record or write, after the body is parsed", () => {
  // Read as text, like the case above: this pins the order because a test
  // cannot hit the window itself (a folder replaced by a link in the few
  // milliseconds between the decision and the write). The last decision
  // must come after the parsing of the body (up to 25 MiB), never before it.
  const source = readFileSync(join(import.meta.dir, "server.ts"), "utf8");
  const files = source.split('app.post("/api/files/upload"')[1]!.split("// Create directory")[0]!;
  expect(files.split("await decide()").length - 1).toBe(2);
  const lastDecide = files.lastIndexOf("await decide()");
  expect(lastDecide).toBeGreaterThan(files.indexOf("await c.req.formData()"));
  expect(lastDecide).toBeGreaterThan(files.indexOf("await file.arrayBuffer()"));
  expect(files.indexOf("await c.req.formData()")).toBeGreaterThan(0);
  expect(files.indexOf("await file.arrayBuffer()")).toBeGreaterThan(0);
  expect(lastDecide).toBeLessThan(files.indexOf("await beginPanelChange("));
  // The size limit follows the last decision too (the way the write goes).
  const lateSize = files.indexOf("sizeRefusal(execFsCtx.kind, file.size)");
  expect(lateSize).toBeGreaterThan(lastDecide);
  expect(lateSize).toBeLessThan(files.indexOf("await beginPanelChange("));

  const image = source.split('app.post("/api/clipboard/image"')[1]!.split("app.use(")[0]!;
  expect(image.split("await decideWriter()").length - 1).toBe(2);
  const lastWriter = image.lastIndexOf("await decideWriter()");
  for (const before of ["await c.req.formData()", "await file.arrayBuffer()", "await c.req.arrayBuffer()", "clipboardImageRefusal("]) {
    expect(image.indexOf(before)).toBeGreaterThan(0);
    expect(lastWriter).toBeGreaterThan(image.indexOf(before));
  }
  for (const after of ["pasteClipboardImageIntoHome(", "await ensureClipboardDir()", "writeFileSync("]) {
    expect(image.indexOf(after)).toBeGreaterThan(0);
    expect(lastWriter).toBeLessThan(image.indexOf(after));
  }
});

test("an allowed upload still stores the file", async () => {
  const res = await upload("stored.txt", "stored content");
  expect(res.status).toBe(200);
  const body = (await res.json()) as { ok: boolean; path: string };
  expect(body.ok).toBe(true);
  expect(readFileSync(body.path, "utf8")).toBe("stored content");
});

test("a body over the limit still gets 413, declared or counted", async () => {
  const target = "/api/files/upload?path=" + q(join(root, "inbox")) + "&onExists=keep_both";
  const declared = startUpload(target, { contentLength: 25 * 1024 * 1024 + 64 * 1024 + 1 });
  const got = await within(declared.answer, 2_000, "declared length");
  expect({ status: got.status, error: got.body.error }).toEqual({ status: 413, error: "Upload exceeds the size limit" });

  // No length declared (chunked): the server counts the bytes and stops at
  // the one that crosses the limit.
  const piece = new Uint8Array(1024 * 1024).fill(97);
  let sent = 0;
  const body = new ReadableStream<Uint8Array>({
    pull(c) {
      if (sent === 0) c.enqueue(new TextEncoder().encode(FORM_START));
      if (sent >= 27) return c.close();
      c.enqueue(piece);
      sent++;
    },
  });
  const res = await fetch("http://127.0.0.1:" + port + target, {
    method: "POST",
    body,
    headers: {
      "Content-Type": "multipart/form-data; boundary=" + B,
      "X-DeckTerm-Request": "1",
    },
  });
  expect(res.status).toBe(413);
  expect(((await res.json()) as { error: string }).error).toBe("Upload exceeds the size limit");
  expect(existsSync(join(root, "inbox", "a.txt"))).toBe(false);
});

test("a third concurrent upload still gets 429, and a client that goes away frees its slot", async () => {
  const target = "/api/files/upload?path=" + q(join(root, "inbox")) + "&onExists=keep_both";
  const held = [startUpload(target), startUpload(target)];
  // Give both time to pass their checks and start reading.
  await Bun.sleep(300);
  const third = await upload("third.txt");
  expect(third.status).toBe(429);
  expect(((await third.json()) as { error: string }).error).toBe("Too many concurrent file transfers");

  for (const { socket } of held) socket.destroy();
  let status = 0;
  const deadline = Date.now() + 5_000;
  while (Date.now() < deadline) {
    status = (await upload("after-close.txt")).status;
    if (status === 200) break;
    await Bun.sleep(100);
  }
  expect(status).toBe(200);
}, 15_000);

// The decision is made again once the body has arrived, right before the
// write: what changed while the body was arriving is noticed.
const FORM_END = "\r\n--" + B + "--\r\n";

async function changeWhileArriving(name: string, change: (folder: string) => Promise<void>) {
  const folder = join(root, name);
  await mkdir(folder);
  const { socket, answer } = startUpload("/api/files/upload?path=" + q(folder) + "&onExists=keep_both", {
    contentLength: Buffer.byteLength(FORM_START + FORM_END),
  });
  // The early checks pass and the server waits for the rest of the body.
  await Bun.sleep(300);
  await change(folder);
  // Prove which decision refuses: no answer may come before the body is
  // complete. One that does means the early decision (still running on a
  // slow machine) met the replacement, and the late one was not tested.
  const early = await Promise.race([answer.then(() => true, () => true), Bun.sleep(300).then(() => false)]);
  if (early)
    throw new Error(
      name + ": the server answered before the body was complete, so the early decision saw the replacement; the decision after the body was not tested",
    );
  socket.write(FORM_END);
  return within(answer, 5_000, name);
}

test("a folder swapped for a link to a folder outside the root while the body arrives: refused, nothing written", async () => {
  const outside = join(dir, "outside");
  const moved = join(dir, "moved-linked");
  await mkdir(outside);
  const got = await changeWhileArriving("linked", async (folder) => {
    await rename(folder, moved);
    await symlink(outside, folder);
  });
  expect({ status: got.status, error: got.body.error }).toEqual({ status: 403, error: "Forbidden path" });
  expect(existsSync(join(outside, "a.txt"))).toBe(false);
  expect(existsSync(join(moved, "a.txt"))).toBe(false);
});

test("a folder replaced by a regular file while the body arrives: refused, nothing written", async () => {
  const moved = join(dir, "moved-file");
  const got = await changeWhileArriving("became-file", async (folder) => {
    await rename(folder, moved);
    await writeFile(folder, "a plain file");
  });
  expect({ status: got.status, error: got.body.error }).toEqual({ status: 400, error: "Target must be a directory" });
  expect(readFileSync(join(root, "became-file"), "utf8")).toBe("a plain file");
  expect(existsSync(join(moved, "a.txt"))).toBe(false);
});

test("an allowed upload whose body goes quiet still gets 408 Upload timed out", async () => {
  const target = "/api/files/upload?path=" + q(join(root, "inbox")) + "&onExists=keep_both";
  const quiet = startUpload(target);
  // The idle rule is 30 s (UPLOAD_IDLE_TIMEOUT_MS); the route's longer limit
  // (35 s) keeps Bun from dropping the connection first.
  const got = await within(quiet.answer, 40_000, "quiet body");
  expect({ status: got.status, error: got.body.error }).toEqual({ status: 408, error: "Upload timed out" });
  expect(got.ms).toBeGreaterThan(29_000);
}, 45_000);
