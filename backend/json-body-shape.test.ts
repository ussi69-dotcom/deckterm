import { ApiRequest as Request } from "./test-support/api-request";
import { afterAll, beforeAll, expect, test } from "bun:test";
import { existsSync, readdirSync, readFileSync, readlinkSync, statSync } from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

// A JSON body that is valid but not an object (null, an array, a string, a
// number) and broken JSON must never answer 500 on a route that reads named
// fields from its body: the route answers exactly as it does for {}.
// Foundation-bearing (module-level singleton), so this file runs as its own
// chained `bun test` invocation in package.json.

const ISOLATED_ENV_KEYS = [
  "DECKTERM_STATE_DIR",
  "ALLOWED_FILE_ROOTS",
  "TMUX_BACKEND",
  "CF_ACCESS_REQUIRED",
  "DECKTERM_RUNTIME_ENV",
  "DECKTERM_PUBLISH_MODE",
  "DECKTERM_LEGACY_NO_BOOTSTRAP",
  "MAX_TERMINALS_PER_USER",
  "SHELL",
] as const;
const previousEnv: Record<string, string | undefined> = {};
for (const key of ISOLATED_ENV_KEYS) previousEnv[key] = process.env[key];

let workDir = "";
let root = "";
let terminalId = "";
let app: { fetch: (req: Request) => Response | Promise<Response> };

beforeAll(async () => {
  workDir = await mkdtemp(join(tmpdir(), "dk-json-"));
  root = join(workDir, "root");
  await Bun.write(join(root, "a.txt"), "one\n");

  // A state folder that does not exist yet (the server creates it).
  process.env.DECKTERM_STATE_DIR = join(workDir, "state");
  process.env.ALLOWED_FILE_ROOTS = root;
  process.env.TMUX_BACKEND = "0";
  process.env.CF_ACCESS_REQUIRED = "0";
  process.env.DECKTERM_RUNTIME_ENV = "development";
  delete process.env.DECKTERM_PUBLISH_MODE;
  process.env.DECKTERM_LEGACY_NO_BOOTSTRAP = "1";
  // One terminal per user: the test starts one for the resize route, and
  // every later create answers the same deterministic limit refusal.
  process.env.MAX_TERMINALS_PER_USER = "1";
  process.env.SHELL = "/bin/bash";

  const { createWebApp } = await import("./server");
  app = createWebApp();

  const created = await app.fetch(
    new Request("http://deckterm.test/api/terminals", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ cwd: root, cols: 80, rows: 24 }),
    }),
  );
  expect(created.status).toBe(200);
  terminalId = ((await created.json()) as { id: string }).id;
});

afterAll(async () => {
  if (terminalId && app) {
    await app.fetch(
      new Request(`http://deckterm.test/api/terminals/${terminalId}`, {
        method: "DELETE",
      }),
    );
  }
  for (const key of ISOLATED_ENV_KEYS) {
    if (previousEnv[key] === undefined) delete process.env[key];
    else process.env[key] = previousEnv[key];
  }
  if (workDir) await rm(workDir, { recursive: true, force: true });
});

async function send(method: string, path: string, rawBody: string) {
  const res = await app.fetch(
    new Request(`http://deckterm.test${path}`, {
      method,
      headers: { "content-type": "application/json" },
      body: rawBody,
    }),
  );
  return { status: res.status, body: await res.text() };
}

const BAD_BODIES: Array<[label: string, raw: string]> = [
  ["null", "null"],
  ["an array", "[]"],
  ["a string", JSON.stringify("x")],
  ["a number", "5"],
  ["broken JSON", "{"],
];

// At least one route from each family that reads a JSON body.
const ROUTES: Array<[family: string, method: string, path: () => string]> = [
  ["bootstrap", "POST", () => "/api/bootstrap"],
  ["users", "POST", () => "/api/users"],
  ["users", "PATCH", () => "/api/users/no-such-user"],
  ["users", "POST", () => "/api/users/no-such-user/review"],
  ["grants", "POST", () => "/api/grants"],
  ["grants", "POST", () => "/api/grants/review"],
  ["os-mappings", "POST", () => "/api/os-mappings"],
  ["os-mappings", "POST", () => "/api/os-mappings/no-such-user/suspend"],
  ["onboarding", "POST", () => "/api/onboarding/remediate"],
  ["tasks", "POST", () => "/api/tasks"],
  ["tasks", "PATCH", () => "/api/tasks/no-such-task"],
  ["tasks", "POST", () => "/api/tasks/no-such-task/messages"],
  ["terminals", "POST", () => "/api/terminals"],
  ["terminals", "POST", () => "/api/terminals/no-such-terminal/resume"],
  ["terminals", "POST", () => `/api/terminals/${terminalId || ":id"}/resize`],
  ["operators", "POST", () => "/api/operators/demo/attach"],
  ["files", "POST", () => "/api/files/search"],
  ["files", "PUT", () => "/api/files/content"],
  ["files", "POST", () => "/api/files/replace"],
  ["files", "POST", () => "/api/files/rename"],
  ["files", "POST", () => "/api/files/trash/restore"],
  ["files", "POST", () => "/api/files/trash/purge"],
  ["git", "POST", () => "/api/git/stage"],
  ["git", "POST", () => "/api/git/resolve-stage"],
  ["git", "POST", () => "/api/git/unstage"],
  ["git", "POST", () => "/api/git/commit"],
  ["git", "POST", () => "/api/git/checkout"],
  ["git", "POST", () => "/api/git/branch"],
  ["git", "POST", () => "/api/git/stash"],
  ["git", "POST", () => "/api/git/discard"],
  ["git", "POST", () => "/api/git/fetch"],
  ["settings", "PUT", () => "/api/settings"],
  ["push", "POST", () => "/api/notifications/push"],
  ["push", "DELETE", () => "/api/notifications/push"],
];

for (const [family, method, path] of ROUTES) {
  test(`${family}: ${method} ${path()} answers a non-object body as it answers {}`, async () => {
    const empty = await send(method, path(), "{}");
    expect(empty.status).toBeLessThan(500);
    for (const [label, raw] of BAD_BODIES) {
      const answer = await send(method, path(), raw);
      expect({ body: label, serverError: answer.status >= 500 }).toEqual({
        body: label,
        serverError: false,
      });
      expect({ body: label, answer }).toEqual({ body: label, answer: empty });
    }
  });
}

// A field that names a folder can be valid JSON and still not text (an
// object, an array, a number, true). That is no path: the route answers
// without a 500 (such a value used to reach path.resolve(), which throws).
const NOT_TEXT: Array<[label: string, value: unknown]> = [
  ["an object", { a: 1 }],
  ["an array", ["x"]],
  ["a number", 7],
  ["true", true],
];

for (const [family, method, path] of ROUTES.filter(([family]) => family === "git")) {
  test(`${family}: ${method} ${path()} answers a cwd that is not text without a 500`, async () => {
    for (const [label, value] of NOT_TEXT) {
      const answer = await send(method, path(), JSON.stringify({ cwd: value }));
      expect({ cwd: label, status: answer.status, body: answer.body }).toEqual({
        cwd: label,
        status: 403,
        body: expect.stringContaining("Forbidden"),
      });
    }
  });
}

test("terminals: POST /api/terminals answers a cwd that is not text without a 500", async () => {
  for (const [label, value] of NOT_TEXT) {
    const answer = await send("POST", "/api/terminals", JSON.stringify({ cwd: value }));
    expect({ cwd: label, serverError: answer.status >= 500 }).toEqual({
      cwd: label,
      serverError: false,
    });
  }
});

test("terminals: a resize without tmux sizes the shell's own PTY", async () => {
  // The shell is this process's child on a PTY.
  const children = Bun.spawnSync(["ps", "-o", "pid=", "--ppid", String(process.pid)]).stdout.toString();
  const tty = children.split("\n").map((pid) => {
    try {
      return readlinkSync(`/proc/${pid.trim()}/fd/0`);
    } catch {
      return "";
    }
  }).find((path) => path.startsWith("/dev/pts/"));
  expect(tty).toBeDefined();
  for (const [cols, rows] of [[101, 37], [64, 19]]) {
    const answer = await send("POST", `/api/terminals/${terminalId}/resize`, JSON.stringify({ cols, rows }));
    expect(answer).toEqual({ status: 200, body: JSON.stringify({ ok: true, cols, rows }) });
    const size = Bun.spawnSync(["stty", "-F", tty!, "size"]).stdout.toString().trim();
    expect(size).toBe(`${rows} ${cols}`);
  }
});

test("files: an upload whose body is not a multipart form is refused with 400, not answered as a failed upload", async () => {
  for (const [contentType, body] of [
    ["multipart/form-data; boundary=x", "--x\r\ngarbage"],
    ["multipart/form-data", "zzz"],
    ["text/plain", "zzz"],
  ]) {
    const res = await app.fetch(
      new Request(`http://deckterm.test/api/files/upload?path=${encodeURIComponent(root)}`, {
        method: "POST",
        headers: { "content-type": contentType },
        body,
      }),
    );
    expect({ contentType, status: res.status }).toEqual({ contentType, status: 400 });
  }
});

// The image route reads a multipart form too (a pasted or attached picture);
// a body that only claims to be one is the sender's mistake there as well.
test("clipboard image: a body that claims to be a multipart form and is not one is refused with 400", async () => {
  for (const [contentType, body] of [
    ["multipart/form-data; boundary=x", "--x\r\ngarbage"],
    ["multipart/form-data", "zzz"],
  ]) {
    const res = await app.fetch(
      new Request("http://deckterm.test/api/clipboard/image", {
        method: "POST",
        headers: { "content-type": contentType },
        body,
      }),
    );
    expect({ contentType, status: res.status }).toEqual({ contentType, status: 400 });
  }
});

// The image route stores what it is sent under an image's name and the
// terminal is then handed its path, so a program reads it as a picture.
// It believed the kind it was told (the Content-Type of a raw body; for a
// form, Bun takes the part's kind from its file name) and stored an empty
// file. The first bytes must now be those of the told kind.
type Bytes = Uint8Array<ArrayBuffer>;
const IMAGE_BYTES: Record<string, Bytes> = {
  png: Uint8Array.from(
    atob(
      "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==",
    ),
    (ch) => ch.charCodeAt(0),
  ),
  jpg: Uint8Array.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46, 0x49, 0x46, 0x00, 0x01, 0xff, 0xd9]),
  gif: Uint8Array.from(atob("R0lGODlhAQABAIAAAAAAAP///yH5BAEAAAAALAAAAAABAAEAAAIBRAA7"), (ch) => ch.charCodeAt(0)),
  webp: new TextEncoder().encode("RIFF\x1a\x00\x00\x00WEBPVP8L\x0d\x00\x00\x00/\x00\x00\x00\x10\x07\x10\x11\x11\x88\x88\xfe\x07\x00"),
};
const IMAGE_TYPES: Record<string, string> = {
  png: "image/png",
  jpg: "image/jpeg",
  gif: "image/gif",
  webp: "image/webp",
};

function clipboardFolderEntries(): string[] {
  const dir = join(workDir, "state", "clipboard");
  return existsSync(dir) ? readdirSync(dir).sort() : [];
}

function postImageRaw(contentType: string, bytes: Bytes): Promise<Response> {
  return Promise.resolve(
    app.fetch(
      new Request("http://deckterm.test/api/clipboard/image", {
        method: "POST",
        headers: { "content-type": contentType },
        body: bytes,
      }),
    ),
  );
}

function postImageForm(fileName: string, bytes: Bytes, type = ""): Promise<Response> {
  const form = new FormData();
  form.append("image", new Blob([bytes], { type }), fileName);
  return Promise.resolve(
    app.fetch(new Request("http://deckterm.test/api/clipboard/image", { method: "POST", body: form })),
  );
}

// The upload routes read a body through boundedRequest with their own time
// rule (backend/services/transfers.ts): an upload that arrives in pieces with
// pauses between them, as from a slow phone, is read whole and stored. The
// time limits themselves are proven with short limits in transfers.test.ts.
test("clipboard image: a picture that arrives in pieces with pauses, without a Content-Length, is stored", async () => {
  const before = clipboardFolderEntries();
  const form = new FormData();
  form.append("image", new Blob([IMAGE_BYTES.png], { type: "image/png" }), "slow.png");
  const encoded = new Response(form);
  const contentType = encoded.headers.get("content-type")!;
  const bytes = new Uint8Array(await encoded.arrayBuffer());
  const pieces = 5;
  const step = Math.ceil(bytes.length / pieces);
  let sent = 0;
  const body = new ReadableStream<Uint8Array>({
    async pull(c) {
      if (sent >= bytes.length) {
        c.close();
        return;
      }
      if (sent > 0) await Bun.sleep(30);
      c.enqueue(bytes.slice(sent, sent + step));
      sent += step;
    },
  });
  const res = await app.fetch(
    new Request("http://deckterm.test/api/clipboard/image", {
      method: "POST",
      headers: { "content-type": contentType },
      body,
    }),
  );
  expect(res.status).toBe(200);
  const result = (await res.json()) as { path: string; size: number };
  expect(result.size).toBe(IMAGE_BYTES.png.length);
  expect(clipboardFolderEntries().length).toBe(before.length + 1);
});

test("clipboard image: bytes that are not the told kind are refused with a plain 400 and nothing is stored", async () => {
  const before = clipboardFolderEntries();
  const text = new TextEncoder().encode("#!/bin/sh\necho not a picture\n");
  const svg = new TextEncoder().encode('<svg xmlns="http://www.w3.org/2000/svg"></svg>');
  const cases: Array<[label: string, send: () => Promise<Response>, kind: string]> = [
    ["raw png that is a script", () => postImageRaw("image/png", text), "PNG"],
    ["raw jpeg that is a png", () => postImageRaw("image/jpeg", IMAGE_BYTES.png!), "JPEG"],
    ["raw gif that is svg", () => postImageRaw("image/gif", svg), "GIF"],
    ["raw webp that is a gif", () => postImageRaw("image/webp", IMAGE_BYTES.gif!), "WebP"],
    ["form x.png that is a script", () => postImageForm("x.png", text, "image/png"), "PNG"],
    ["form x.png that is a jpeg", () => postImageForm("x.png", IMAGE_BYTES.jpg!, "image/jpeg"), "PNG"],
    ["form x.jpg that is svg", () => postImageForm("x.jpg", svg, "image/jpeg"), "JPEG"],
    ["form x.gif that is a png", () => postImageForm("x.gif", IMAGE_BYTES.png!, "image/gif"), "GIF"],
    ["form x.webp of three bytes", () => postImageForm("x.webp", new TextEncoder().encode("RIF")), "WebP"],
  ];
  for (const [label, send, kind] of cases) {
    const res = await send();
    const body = (await res.json()) as { error?: string; reason?: string };
    expect({ label, status: res.status, reason: body.reason }).toEqual({
      label,
      status: 400,
      reason: "image_content_mismatch",
    });
    // A sentence the page shows as it is.
    expect(body.error, label).toBe(`The picture is not a ${kind} image.`);
  }
  expect(clipboardFolderEntries()).toEqual(before);
});

test("clipboard image: an empty picture is refused with a plain 400 and nothing is stored", async () => {
  const before = clipboardFolderEntries();
  for (const [label, send] of [
    ["form", () => postImageForm("clipboard-image.png", new Uint8Array(0), "image/png")],
    ["raw", () => postImageRaw("image/png", new Uint8Array(0))],
  ] as const) {
    const res = await send();
    const body = (await res.json()) as { error?: string; reason?: string };
    expect({ label, status: res.status, reason: body.reason }).toEqual({
      label,
      status: 400,
      reason: "image_empty",
    });
    expect(body.error, label).toBe("The picture is empty.");
  }
  expect(clipboardFolderEntries()).toEqual(before);
});

test("clipboard image: each accepted kind is stored under a name and extension the server chose, never the sender's file name", async () => {
  const folder = join(workDir, "state", "clipboard");
  for (const [extension, bytes] of Object.entries(IMAGE_BYTES)) {
    const type = IMAGE_TYPES[extension]!;
    // What the page's client sends (clipboard-image.<kind>), a name that
    // climbs out of the folder, and one with markup in it.
    for (const send of [
      () => postImageRaw(type, bytes),
      () => postImageForm(`clipboard-image.${extension}`, bytes, type),
      () => postImageForm(`../../../../tmp/evil.${extension}`, bytes, type),
      () => postImageForm(`<img src=x onerror=alert(1)>.${extension}`, bytes, type),
    ]) {
      const res = await send();
      expect(res.status).toBe(200);
      const body = (await res.json()) as { path: string; filename: string; size: number };
      expect(body.filename).toMatch(new RegExp(`^clipboard-\\d+-[a-z0-9]+\\.${extension}$`));
      expect(body.path).toBe(join(folder, body.filename));
      expect(body.size).toBe(bytes.length);
      expect(new Uint8Array(readFileSync(body.path))).toEqual(bytes);
      expect(statSync(body.path).mode & 0o777).toBe(0o600);
    }
  }
  expect(statSync(folder).mode & 0o777).toBe(0o700);
  // Nothing but the server's own names in the folder.
  for (const name of clipboardFolderEntries()) {
    expect(name).toMatch(/^clipboard-\d+-[a-z0-9]+\.(png|jpg|gif|webp)$/);
  }
});
