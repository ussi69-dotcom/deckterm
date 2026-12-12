import { afterEach, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import {
  MANIFEST_NAME,
  buildManifestText,
  manifestPathProblem,
  parseManifest,
  verifyTree,
} from "./release-manifest";

// The release manifest (installer plan, slice 12): every file of a release
// archive with its SHA-256. The release driver refuses a release whose files
// differ from it in any way.

const roots: string[] = [];
afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

function tree(files: Record<string, string>): string {
  const root = mkdtempSync(join(tmpdir(), "release-manifest-"));
  roots.push(root);
  for (const [path, text] of Object.entries(files)) {
    mkdirSync(join(root, path, ".."), { recursive: true });
    writeFileSync(join(root, path), text);
  }
  return root;
}

function withManifest(files: Record<string, string>): string {
  const root = tree(files);
  writeFileSync(join(root, MANIFEST_NAME), buildManifestText(root));
  return root;
}

const sample = {
  "VERSION": "1.0.0\n",
  "backend/index.ts": "console.log('hi');\n",
  "node_modules/hono/package.json": "{}\n",
  "node_modules/hono/dist/index.js": "export {};\n",
};

const hash = "0".repeat(64);

test("a tree that matches its manifest passes; the manifest is sorted and does not list itself", () => {
  const root = withManifest(sample);
  expect(verifyTree(root)).toEqual([]);
  const text = buildManifestText(root);
  expect(text.split("\n").filter(Boolean).map((line) => line.slice(66))).toEqual([
    "VERSION",
    "backend/index.ts",
    "node_modules/hono/dist/index.js",
    "node_modules/hono/package.json",
  ]);
  expect(text).not.toContain(MANIFEST_NAME);
});

test("the sha256sum tool reads the manifest as its own format", () => {
  const root = withManifest(sample);
  const check = Bun.spawnSync(["sha256sum", "--check", "--strict", "--quiet", MANIFEST_NAME], { cwd: root });
  expect(check.exitCode).toBe(0);
});

test("a changed, an extra and a missing file each refuse", () => {
  const changed = withManifest(sample);
  writeFileSync(join(changed, "backend/index.ts"), "console.log('changed');\n");
  expect(verifyTree(changed)).toEqual(['different from the manifest: "backend/index.ts"']);

  const extra = withManifest(sample);
  writeFileSync(join(extra, "node_modules/hono/extra.js"), "x\n");
  expect(verifyTree(extra)).toEqual(['not in the manifest: "node_modules/hono/extra.js"']);

  const missing = withManifest(sample);
  rmSync(join(missing, "VERSION"));
  expect(verifyTree(missing)).toEqual(['missing: "VERSION"']);
});

test("a link refuses even when it stays inside the tree, and so does an empty folder", () => {
  const linked = withManifest(sample);
  symlinkSync("index.js", join(linked, "node_modules/hono/dist/alias.js"));
  expect(verifyTree(linked)).toEqual(['is a link (a release archive holds none): "node_modules/hono/dist/alias.js"']);

  const swapped = withManifest(sample);
  rmSync(join(swapped, "node_modules/hono/package.json"));
  symlinkSync("/etc/hostname", join(swapped, "node_modules/hono/package.json"));
  const problems = verifyTree(swapped);
  expect(problems).toContain('is a link (a release archive holds none): "node_modules/hono/package.json"');
  expect(problems).toContain('missing: "node_modules/hono/package.json"');

  const empty = withManifest(sample);
  mkdirSync(join(empty, "web"));
  expect(verifyTree(empty)).toEqual(['is an empty folder: "web"']);
});

test("a manifest that is a link, or missing, refuses", () => {
  const root = withManifest(sample);
  const elsewhere = withManifest(sample);
  rmSync(join(root, MANIFEST_NAME));
  expect(verifyTree(root)).toEqual([MANIFEST_NAME + " cannot be read (ENOENT)"]);
  symlinkSync(join(elsewhere, MANIFEST_NAME), join(root, MANIFEST_NAME));
  expect(verifyTree(root)).toEqual([MANIFEST_NAME + " is not a regular file (a link or a folder)"]);
});

test("manifest paths must be relative, without '..', '.', empty names, backslashes or control characters", () => {
  expect(manifestPathProblem("backend/index.ts")).toBeNull();
  expect(manifestPathProblem("node_modules/@hono/cloudflare-access/package.json")).toBeNull();
  expect(manifestPathProblem("/etc/passwd")).toBe("is an absolute path");
  expect(manifestPathProblem("../outside")).toBe('has a "." or ".." name');
  expect(manifestPathProblem("a/../../b")).toBe('has a "." or ".." name');
  expect(manifestPathProblem("./a")).toBe('has a "." or ".." name');
  expect(manifestPathProblem("a//b")).toContain("empty name");
  expect(manifestPathProblem("a/")).toContain("empty name");
  expect(manifestPathProblem("a\\b")).toContain("backslash");
  expect(manifestPathProblem("a\nb")).toContain("control character");
  expect(manifestPathProblem("a\u001b[31mb")).toContain("control character");

  for (const path of ["../outside", "/etc/passwd", "a//b"]) {
    const parsed = parseManifest(hash + "  " + path + "\n");
    expect(parsed.problems).toHaveLength(1);
    expect(parsed.entries.size).toBe(0);
  }
});

test("a manifest that is out of order, repeats a path, lists itself or is malformed refuses", () => {
  expect(parseManifest(hash + "  b\n" + hash + "  a\n").problems[0]).toContain("out of order or repeats");
  expect(parseManifest(hash + "  a\n" + hash + "  a\n").problems[0]).toContain("out of order or repeats");
  expect(parseManifest(hash + "  " + MANIFEST_NAME + "\n").problems[0]).toContain("lists the manifest itself");
  expect(parseManifest(hash + "  a").problems).toContain("the manifest does not end with a line break");
  expect(parseManifest("").problems).toEqual(["the manifest is empty"]);
  expect(parseManifest(hash.toUpperCase().replace(/0/g, "A") + "  a\n").problems[0]).toContain("is not");
  expect(parseManifest(hash + " *a\n").problems[0]).toContain("is not");
  expect(parseManifest(hash + "  a\r\n").problems[0]).toStartWith("manifest line 1 ");
});

test("paths are compared byte for byte: a name in another Unicode form is a different file", () => {
  const composed = "café.txt";
  const decomposed = "café.txt";
  const root = withManifest({ [composed]: "x\n" });
  rmSync(join(root, composed));
  writeFileSync(join(root, decomposed), "x\n");
  expect(verifyTree(root)).toEqual([
    "missing: " + JSON.stringify(composed),
    "not in the manifest: " + JSON.stringify(decomposed),
  ]);
});

test("a file name that is not valid UTF-8 refuses", () => {
  const root = withManifest(sample);
  const name = Buffer.concat([Buffer.from(join(root, "web-")), Buffer.from([0xff, 0xfe])]);
  writeFileSync(name, "x\n");
  const problems = verifyTree(root);
  expect(problems).toHaveLength(1);
  expect(problems[0]).toStartWith("has a name that is not valid UTF-8: ");
});

test("the command exits 0 on a match and 1 with one line per problem otherwise", () => {
  const script = resolve(import.meta.dir, "release-manifest.ts");
  const root = withManifest(sample);
  let run = Bun.spawnSync([process.execPath, "--no-env-file", script, "verify", root]);
  expect(run.exitCode).toBe(0);
  expect(run.stderr.toString()).toBe("");
  writeFileSync(join(root, "extra"), "x\n");
  rmSync(join(root, "VERSION"));
  run = Bun.spawnSync([process.execPath, "--no-env-file", script, "verify", root]);
  expect(run.exitCode).toBe(1);
  expect(run.stderr.toString().split("\n").filter(Boolean)).toEqual(['  missing: "VERSION"', '  not in the manifest: "extra"']);
  run = Bun.spawnSync([process.execPath, "--no-env-file", script, "write", root]);
  expect(run.exitCode).toBe(2);
});

// ── Round 2: a manifest digest held outside the folder ──────────────────────

test("with --manifest-sha256 a consistent rewrite of a file and its manifest line refuses", () => {
  const root = withManifest(sample);
  const pinned = createHash("sha256").update(readFileSync(join(root, MANIFEST_NAME))).digest("hex");
  expect(verifyTree(root, { manifestSha256: pinned })).toEqual([]);
  // The rewrite is consistent: without the digest it passes.
  writeFileSync(join(root, "backend/index.ts"), "console.log('rewritten');\n");
  writeFileSync(join(root, MANIFEST_NAME), buildManifestText(root));
  expect(verifyTree(root)).toEqual([]);
  const problems = verifyTree(root, { manifestSha256: pinned });
  expect(problems).toHaveLength(1);
  expect(problems[0]).toStartWith(MANIFEST_NAME + " is not the manifest of the verified archive: its SHA-256 is ");
  expect(problems[0]).toEndWith(", but " + pinned + " was expected");
});

test("the command takes --manifest-sha256 and refuses a malformed value", () => {
  const script = resolve(import.meta.dir, "release-manifest.ts");
  const root = withManifest(sample);
  const pinned = createHash("sha256").update(readFileSync(join(root, MANIFEST_NAME))).digest("hex");
  const run = (...args: string[]) => Bun.spawnSync([process.execPath, "--no-env-file", script, "verify", root, ...args]);
  expect(run("--manifest-sha256", pinned).exitCode).toBe(0);
  const wrong = run("--manifest-sha256", "f".repeat(64));
  expect(wrong.exitCode).toBe(1);
  expect(wrong.stderr.toString()).toContain("is not the manifest of the verified archive");
  for (const bad of [[], [pinned.toUpperCase()], [pinned.slice(1)], [""], ["--other", pinned]]) {
    const args = bad.length === 2 ? bad : ["--manifest-sha256", ...bad];
    expect(run(...args).exitCode).toBe(2);
  }
});
