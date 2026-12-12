import { ApiRequest as Request } from "./test-support/api-request";
import { afterAll, beforeAll, expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

// The Trash routes answer a failed restore with the item as the failure left
// it, so the page can show the sentence the item's row will show.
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
] as const;
const previousEnv: Record<string, string | undefined> = {};
for (const key of ISOLATED_ENV_KEYS) previousEnv[key] = process.env[key];

let workDir = "";
let root = "";
let app: { fetch: (req: Request) => Response | Promise<Response> };

beforeAll(async () => {
  workDir = await mkdtemp(join(tmpdir(), "dk-trash-"));
  root = join(workDir, "root");
  await Bun.write(join(root, "docs", "a.txt"), "a\n");

  // A state folder that does not exist yet (the server creates it).
  process.env.DECKTERM_STATE_DIR = join(workDir, "state");
  process.env.ALLOWED_FILE_ROOTS = root;
  process.env.TMUX_BACKEND = "0";
  process.env.CF_ACCESS_REQUIRED = "0";
  process.env.DECKTERM_RUNTIME_ENV = "development";
  delete process.env.DECKTERM_PUBLISH_MODE;
  process.env.DECKTERM_LEGACY_NO_BOOTSTRAP = "1";

  const { createWebApp } = await import("./server");
  app = createWebApp();
});

afterAll(async () => {
  for (const key of ISOLATED_ENV_KEYS) {
    if (previousEnv[key] === undefined) delete process.env[key];
    else process.env[key] = previousEnv[key];
  }
  if (workDir) await rm(workDir, { recursive: true, force: true });
});

async function call(method: string, path: string, body?: unknown) {
  const res = await app.fetch(
    new Request(`http://deckterm.test${path}`, {
      method,
      headers: { "content-type": "application/json" },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    }),
  );
  return { status: res.status, body: (await res.json()) as any };
}

test("a failed restore answers the item with its stored reason; a refused one answers none", async () => {
  const file = await call(
    "DELETE",
    `/api/files?path=${encodeURIComponent(join(root, "docs", "a.txt"))}`,
  );
  expect(file.status).toBe(200);
  const folder = await call(
    "DELETE",
    `/api/files?path=${encodeURIComponent(join(root, "docs"))}`,
  );
  expect(folder.status).toBe(200);
  const trashRoot = file.body.root;

  // The folder it came from is in Trash, so the restore fails as before
  // (404, not_found) and now also answers the item as it left it.
  const failed = await call("POST", "/api/files/trash/restore", {
    root: trashRoot,
    id: file.body.trash.id,
  });
  expect(failed.status).toBe(404);
  expect(failed.body.error).toBe("Trash operation failed");
  expect(failed.body.reason).toBe("not_found");
  expect(failed.body.item).toMatchObject({
    id: file.body.trash.id,
    status: "ready",
    lastError: "restore_not_found",
  });

  // An unknown item changes nothing: no item in the answer.
  const unknown = await call("POST", "/api/files/trash/restore", {
    root: trashRoot,
    id: "trash_does_not_exist",
  });
  expect(unknown.status).toBe(404);
  expect(unknown.body.item).toBeUndefined();

  // The way back still works: the folder first, then the file.
  for (const id of [folder.body.trash.id, file.body.trash.id]) {
    const restored = await call("POST", "/api/files/trash/restore", {
      root: trashRoot,
      id,
    });
    expect(restored.status).toBe(200);
  }
  expect(await Bun.file(join(root, "docs", "a.txt")).text()).toBe("a\n");
});
