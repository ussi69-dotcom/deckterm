import { afterEach, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { NameTooLongError, nameTooLong, pathTooLong } from "./file-names";
import { FsExecError, getFsExecutor } from "./fs-executor";
import {
  createNoReplace,
  createUnderFreeName,
  firstFreeNumberedName,
  numberedName,
  parseUploadChoice,
} from "./upload-collisions";

// Audit item R6: an upload never replaces a file silently. These are the
// pieces the upload route uses; files-data-loss.test.ts covers the route.

const cleanup: string[] = [];
afterEach(() => {
  for (const dir of cleanup.splice(0)) rmSync(dir, { recursive: true, force: true });
});
function folder(): string {
  const dir = mkdtempSync(join(tmpdir(), "dk-upload-"));
  cleanup.push(dir);
  return dir;
}

test("a request without a choice asks; only the two known choices are accepted", () => {
  expect(parseUploadChoice(undefined)).toBe("ask");
  expect(parseUploadChoice("")).toBe("ask");
  expect(parseUploadChoice("keep_both")).toBe("keep_both");
  expect(parseUploadChoice("replace")).toBe("replace");
  expect(parseUploadChoice("overwrite")).toBeNull();
  expect(parseUploadChoice("REPLACE")).toBeNull();
});

test("numbered names keep the extension; a name without one, or a dot file, gets the number at the end", () => {
  expect(numberedName("report.pdf", 1)).toBe("report (1).pdf");
  expect(numberedName("archive.tar.gz", 2)).toBe("archive.tar (2).gz");
  expect(numberedName("Makefile", 3)).toBe("Makefile (3)");
  expect(numberedName(".env", 1)).toBe(".env (1)");
  expect(firstFreeNumberedName("a.txt", new Set(["a.txt", "a (1).txt"]))).toBe("a (2).txt");
});

test("the exclusive create refuses a name that is taken and leaves that file as it was", async () => {
  const dir = folder();
  writeFileSync(join(dir, "taken.txt"), "old");
  const fx = getFsExecutor({ kind: "legacy" });
  const err = await createNoReplace(fx, dir, "taken.txt", Buffer.from("new")).catch((e) => e);
  expect(err).toBeInstanceOf(FsExecError);
  expect(err.code).toBe("exists");
  expect(readFileSync(join(dir, "taken.txt"), "utf8")).toBe("old");
  // No temporary file is left beside it.
  expect(readdirSync(dir)).toEqual(["taken.txt"]);
});

test("the exclusive create writes a new file with the given mode", async () => {
  const dir = folder();
  const fx = getFsExecutor({ kind: "legacy" });
  await createNoReplace(fx, dir, "new.sh", Buffer.from("echo hi"), 0o750);
  expect(readFileSync(join(dir, "new.sh"), "utf8")).toBe("echo hi");
  expect(statSync(join(dir, "new.sh")).mode & 0o777).toBe(0o750);
  expect(statSync(join(dir, "new.sh")).nlink).toBe(1);
});

test("an upload larger than the file helper's request limit is still created exclusively", async () => {
  const dir = folder();
  const fx = getFsExecutor({ kind: "legacy" });
  const big = Buffer.alloc(25 * 1024 * 1024, 0x61);
  await createNoReplace(fx, dir, "big.bin", big);
  expect(statSync(join(dir, "big.bin")).size).toBe(big.length);
});

test("a create that fails after its temporary file was made leaves no temporary file behind", async () => {
  const dir = folder();
  const fx = getFsExecutor({ kind: "legacy" });
  const longName = "n".repeat(300);
  const err = await createNoReplace(fx, dir, longName, Buffer.from("x")).catch((e) => e);
  expect(err?.code).toBe("ENAMETOOLONG");
  expect(readdirSync(dir)).toEqual([]);
});

test("a name is measured in bytes of UTF-8, not in characters", () => {
  expect(nameTooLong("a".repeat(255))).toBe(false);
  expect(nameTooLong("a".repeat(256))).toBe(true);
  // 100 characters of three bytes each.
  expect(nameTooLong("\u3042".repeat(100))).toBe(true);
  expect(pathTooLong(`/w/${"a".repeat(255)}/b`)).toBe(false);
  expect(pathTooLong(`/w/${"a".repeat(256)}/b`)).toBe(true);
  expect(pathTooLong(`/${"a/".repeat(2046)}aa`)).toBe(false); // 4095 bytes
  expect(pathTooLong(`/${"a/".repeat(2047)}a`)).toBe(true); // 4096 bytes
});

test("keep both never tries a numbered name longer than a file system takes", async () => {
  const dir = folder();
  const name = "q".repeat(253); // fits; "… (1)" would be 257 bytes
  writeFileSync(join(dir, name), "old");
  const fx = getFsExecutor({ kind: "legacy" });
  const err = await createUnderFreeName(fx, dir, "", name, Buffer.from("new")).catch(
    (e) => e,
  );
  expect(err).toBeInstanceOf(NameTooLongError);
  expect(readdirSync(dir)).toEqual([name]);
  expect(readFileSync(join(dir, name), "utf8")).toBe("old");
});

test("keep both picks the first free numbered name in the folder", async () => {
  const dir = folder();
  mkdirSync(join(dir, "sub"));
  writeFileSync(join(dir, "sub", "a.txt"), "1");
  writeFileSync(join(dir, "sub", "a (1).txt"), "2");
  const fx = getFsExecutor({ kind: "legacy" });
  const name = await createUnderFreeName(fx, dir, "sub", "a.txt", Buffer.from("3"));
  expect(name).toBe("a (2).txt");
  expect(readFileSync(join(dir, "sub", "a.txt"), "utf8")).toBe("1");
  expect(readFileSync(join(dir, "sub", "a (2).txt"), "utf8")).toBe("3");
});
