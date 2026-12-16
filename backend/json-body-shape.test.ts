import { ApiRequest as Request } from "./test-support/api-request";
import { afterAll, beforeAll, expect, test } from "bun:test";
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
