import { ApiRequest as Request } from "./test-support/api-request";
import { afterEach, expect, test } from "bun:test";
import { mkdir, mkdtemp, rm, symlink, writeFile } from "node:fs/promises";
import { basename, join } from "node:path";

// Terminal start-dir resolution: a stale/deleted saved cwd (e.g. a
// `files.defaultCwd` whose directory was later removed) must NOT brick terminal
// creation — it should fall back to an allowed root. A cwd genuinely OUTSIDE the
// allowed roots must still be denied (security). Both facets share one app /
// foundation state because foundationStatePromise is a module-level singleton
// (one foundation-bearing test per file — see CLAUDE.md).

const tempDirs: string[] = [];
const ISOLATED_ENV_KEYS = [
  "HOME",
  "DECKTERM_STATE_DIR",
  "ALLOWED_FILE_ROOTS",
  "TMUX_BACKEND",
  "CF_ACCESS_REQUIRED",
  "DECKTERM_RUNTIME_ENV",
  "DECKTERM_PUBLISH_MODE",
  "DECKTERM_LEGACY_NO_BOOTSTRAP",
  "SHELL",
] as const;
const previousEnv: Record<string, string | undefined> = {};
for (const key of ISOLATED_ENV_KEYS) {
  previousEnv[key] = process.env[key];
}

async function createTempDir(prefix: string) {
  const dir = await mkdtemp(join(process.env.HOME || "/tmp", prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(async () => {
  for (const key of ISOLATED_ENV_KEYS) {
    if (previousEnv[key] === undefined) {
      delete process.env[key];
    } else {
      process.env[key] = previousEnv[key];
    }
  }
  await Promise.all(
    tempDirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })),
  );
});

test("terminal create falls back to an allowed root for a within-roots-but-deleted cwd, still denies an out-of-roots cwd", async () => {
  const stateDir = await createTempDir(".deckterm-cwd-state-");
  const projectRoot = await createTempDir(".deckterm-cwd-root-");
  const outsideRoot = await createTempDir(".deckterm-cwd-outside-");

  // The service's home folder is a link, and the allowed root names the place
  // it leads to.
  const linkedHome = join(outsideRoot, "home");
  await symlink(projectRoot, linkedHome);

  process.env.HOME = linkedHome;
  process.env.DECKTERM_STATE_DIR = stateDir;
  // A second allowed root is set through a link that lies inside the first.
  const viaRoot = join(outsideRoot, "via");
  const viaCurrent = join(projectRoot, "via-current");
  await mkdir(join(projectRoot, "via-data"));
  await symlink("via-data", viaCurrent);
  await symlink(viaCurrent, viaRoot);
  process.env.ALLOWED_FILE_ROOTS = `${projectRoot},${viaRoot}`;
  process.env.TMUX_BACKEND = "0";
  process.env.CF_ACCESS_REQUIRED = "0";
  process.env.DECKTERM_RUNTIME_ENV = "development";
  // Legacy bypass so this focuses on cwd resolution, not the bootstrap gate.
  // Pin away tunnel mode / leaked service env for deterministic behavior.
  delete process.env.DECKTERM_PUBLISH_MODE;
  process.env.DECKTERM_LEGACY_NO_BOOTSTRAP = "1";
  process.env.SHELL = "/bin/bash";

  const { createWebApp } = await import("./server");
  const app = createWebApp();

  // A path INSIDE the allowed root whose directory does not exist — the exact
  // shape of a stale files.defaultCwd pointing at a removed fixture dir.
  const missingCwd = join(projectRoot, "deleted-picker-dir", "child");
  const fallbackRes = await app.fetch(
    new Request("http://deckterm.test/api/terminals", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ cwd: missingCwd, cols: 80, rows: 24 }),
    }),
  );
  expect(fallbackRes.status).toBe(200);
  const created = (await fallbackRes.json()) as { id: string; cwd: string };
  // Fell back to the nearest existing ancestor within roots (the root itself),
  // instead of returning 403 "Forbidden terminal root".
  expect(created.cwd).toBe(projectRoot);

  // A cwd genuinely outside the allowed roots is still a hard denial.
  const deniedRes = await app.fetch(
    new Request("http://deckterm.test/api/terminals", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ cwd: outsideRoot, cols: 80, rows: 24 }),
    }),
  );
  expect(deniedRes.status).toBe(403);
  const denied = (await deniedRes.json()) as Record<string, string>;
  expect(denied).toMatchObject({
    error: "Forbidden terminal root",
    reason: "forbidden_root",
    path: outsideRoot,
    setting: "ALLOWED_FILE_ROOTS",
  });
  // The detail names the rejected value, the governing setting and the fix,
  // without echoing the configured roots themselves.
  expect(denied.message).toContain(`"${outsideRoot}"`);
  expect(denied.message).toContain("ALLOWED_FILE_ROOTS");
  expect(denied.message.toLowerCase()).toContain("restart");
  expect(denied.message).not.toContain(projectRoot);

  const start = async (cwd: string) => {
    const res = await app.fetch(
      new Request("http://deckterm.test/api/terminals", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ cwd, cols: 80, rows: 24 }),
      }),
    );
    return { status: res.status, body: await res.text() };
  };

  // The home folder is where a terminal starts by default, so its own link is
  // followed; no other link outside the allowed roots is.
  expect(JSON.parse((await start(linkedHome)).body).cwd).toBe(projectRoot);
  expect(JSON.parse((await start(join(linkedHome, "gone"))).body).cwd).toBe(projectRoot);
  await symlink(projectRoot, join(outsideRoot, "other"));
  expect((await start(join(outsideRoot, "other"))).status).toBe(403);

  // A folder whose way leaves the allowed roots is refused, and the answer is
  // the same whether the place outside is there or not: no fallback to a
  // folder inside. Written out, not joined: join() would take the ".." away.
  const probe = join(outsideRoot, "probe");
  const link = join(projectRoot, "link");
  for (const target of [probe, `${probe}/../../${basename(projectRoot)}`]) {
    await symlink(target, link);
    for (const cwd of [link, join(link, "gone")]) {
      await mkdir(probe);
      const there = await start(cwd);
      await rm(probe, { recursive: true });
      const gone = await start(cwd);
      expect(there.status).toBe(403);
      expect(JSON.parse(there.body)).toMatchObject({ reason: "forbidden_root", path: cwd });
      expect(gone).toEqual(there);
    }
    await rm(link);
  }

  // Where that second root leads is read once. When the link inside is changed
  // later, a terminal still starts there, whatever is outside.
  expect(JSON.parse((await start(viaRoot)).body).cwd).toBe(join(projectRoot, "via-data"));
  await rm(viaCurrent);
  await symlink(`${probe}/../../${basename(projectRoot)}/via-data`, viaCurrent);
  await mkdir(probe);
  expect(JSON.parse((await start(viaRoot)).body).cwd).toBe(join(projectRoot, "via-data"));
  await rm(probe, { recursive: true });
  expect(JSON.parse((await start(viaRoot)).body).cwd).toBe(join(projectRoot, "via-data"));

  // A link to a folder inside is followed; when that folder is gone, the
  // terminal starts in the nearest folder that is there, as for any other.
  await mkdir(join(projectRoot, "work"));
  await symlink("work", link);
  expect(JSON.parse((await start(link)).body).cwd).toBe(join(projectRoot, "work"));
  expect(JSON.parse((await start(join(link, "gone"))).body).cwd).toBe(join(projectRoot, "work"));
  await rm(join(projectRoot, "work"), { recursive: true });
  expect(JSON.parse((await start(link)).body).cwd).toBe(projectRoot);
  await rm(link);

  // A person may have ten terminals open.
  const get = (path: string, method = "GET") =>
    app.fetch(new Request(`http://deckterm.test${path}`, { method }));
  for (const { id } of (await (await get("/api/terminals")).json()) as Array<{ id: string }>)
    expect((await get(`/api/terminals/${id}`, "DELETE")).status).toBe(200);

  // A path that is there and is no folder: the folder that holds it. A link to
  // a file is held by its own folder. A file that is itself outside is refused.
  const docs = join(projectRoot, "docs");
  await mkdir(docs);
  await writeFile(join(docs, "notes.txt"), "notes");
  await symlink("docs/notes.txt", link);
  await writeFile(join(outsideRoot, "secret.txt"), "secret");
  expect(JSON.parse((await start(join(docs, "notes.txt"))).body).cwd).toBe(docs);
  expect(JSON.parse((await start(link)).body).cwd).toBe(projectRoot);
  expect((await start(join(outsideRoot, "secret.txt"))).status).toBe(403);
});
