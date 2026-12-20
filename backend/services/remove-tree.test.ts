import { afterEach, expect, test } from "bun:test";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, rm, unlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { RemoveTreeError, removeTreeUntilGone } from "./remove-tree";

const tempDirs: string[] = [];

async function filledFolder(files = 40): Promise<string> {
  const base = await mkdtemp(join(tmpdir(), "deckterm-remove-tree-"));
  tempDirs.push(base);
  const dir = join(base, "tree");
  await mkdir(join(dir, "sub"), { recursive: true });
  for (let index = 0; index < files; index++) {
    await writeFile(join(dir, "file-" + index), "x");
    await writeFile(join(dir, "sub", "inner-" + index), "x");
  }
  return dir;
}

afterEach(async () => {
  for (const dir of tempDirs.splice(0)) await removeTreeUntilGone(dir);
});

test("a folder is removed with everything in it", async () => {
  const dir = await filledFolder();
  await removeTreeUntilGone(dir);
  expect(existsSync(dir)).toBe(false);
});

test("a path that does not exist is no error", async () => {
  const dir = await filledFolder(1);
  let calls = 0;
  await removeTreeUntilGone(join(dir, "never-made"), {
    removeOnce: async () => {
      calls++;
    },
  });
  expect(calls).toBe(1);
});

test("a remove that reports success and leaves the folder is repeated until the folder is gone", async () => {
  const dir = await filledFolder();
  let calls = 0;
  await removeTreeUntilGone(dir, {
    pauseMs: 1,
    removeOnce: async (target) => {
      calls++;
      // The first two tries end early: one file goes, the rest stays.
      if (calls <= 2) await unlink(join(target, "file-" + calls));
      else await rm(target, { recursive: true, force: true });
    },
  });
  expect(calls).toBe(3);
  expect(existsSync(dir)).toBe(false);
});

test("a folder that is still there after the last try is an error, not a success", async () => {
  const dir = await filledFolder(2);
  let calls = 0;
  const attempt = removeTreeUntilGone(dir, {
    attempts: 3,
    pauseMs: 1,
    removeOnce: async () => {
      calls++;
    },
  });
  await expect(attempt).rejects.toBeInstanceOf(RemoveTreeError);
  expect(calls).toBe(3);
  expect(existsSync(dir)).toBe(true);
});

test("an error of the remove itself is passed on at once", async () => {
  const dir = await filledFolder(1);
  let calls = 0;
  const refused = Object.assign(new Error("not allowed"), { code: "EACCES" });
  const attempt = removeTreeUntilGone(dir, {
    removeOnce: async () => {
      calls++;
      throw refused;
    },
  });
  await expect(attempt).rejects.toBe(refused);
  expect(calls).toBe(1);
});

test("entries that vanish while the folder is removed do not leave the rest behind", async () => {
  for (let round = 0; round < 25; round++) {
    const dir = await filledFolder();
    // Something else removes three of the files at the same moment.
    const others = [3, 17, 29].map((index) =>
      unlink(join(dir, "file-" + index)).catch(() => {}),
    );
    await Promise.all([removeTreeUntilGone(dir), ...others]);
    expect(existsSync(dir)).toBe(false);
  }
});
