// Release archive builder (installer plan, slice 12).
//
//   bun run scripts/build-release.ts --commit <commit> --out <folder> [--expect-version <version>] [--repo <folder>]
//
// Builds deckterm-<version>.tar.gz and SHA256SUMS in <folder> from one named
// commit, never from the working tree:
//
//   1. "git archive" of the commit is unpacked into a private staging folder.
//   2. What a server does not need is removed: .github/, tests/, .claude/, the
//      two privileged test harnesses under scripts/, every *.test.ts and
//      *.test.js, every .env* file, and the names the release driver never
//      copies (RELEASE_DRIVER_EXCLUDES).
//   3. The runtime packages are installed there with
//      "bun install --production --frozen-lockfile --ignore-scripts"
//      (no package's own scripts run), then node_modules/.cache and
//      node_modules/.bin (links) are removed. The installed packages must be
//      exactly package.json's "dependencies" and what they depend on: a
//      development package, or a missing runtime package, refuses the build.
//   4. VERSION (the version on its first line, the commit on its second) and
//      MANIFEST.sha256 (every file with its SHA-256, see release-manifest.ts)
//      are written.
//   5. The tree is packed under one top folder, deckterm-<version>/, with
//      sorted names, owner and group 0, every time set to the commit's time
//      and modes u+rwX,go+rX,go-w, and compressed without a name or time, so
//      the same commit and packages give the same archive.
//
// The tree must hold only regular files and folders: a link in the commit,
// a submodule or a link a package leaves behind refuses the build. The
// commit must carry LICENSE, package.json and bun.lock.
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  rmdirSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { MANIFEST_NAME, buildManifestText, listTree, manifestPathProblem, verifyTree } from "./release-manifest";

// Semantic Versioning, as scripts/check-release-metadata.ts reads it.
const VERSION_PATTERN = /^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?$/;

/** The install step's command line, run with the bun that runs this builder
 *  inside the staging folder. */
export const RUNTIME_INSTALL_ARGS = ["install", "--production", "--frozen-lockfile", "--ignore-scripts"] as const;

/** scripts/deploy_release.sh's rsync --exclude list (a test keeps the two the
 *  same). A release tree must hold none of these outside node_modules, or the
 *  driver's copy would differ from the manifest. */
export const RELEASE_DRIVER_EXCLUDES = [
  ".git",
  ".github",
  ".worktrees",
  ".env",
  ".env.local",
  ".env.development",
  ".env.production",
  ".env.test",
  "node_modules",
  "tests/node_modules",
  "tests/test-results",
  "playwright-report",
  "blob-report",
  "test-results",
] as const;

/** Top-level folders of the commit a server never needs. */
export const ARCHIVE_DROPPED_FOLDERS = [
  ".github",
  ".claude",
  "tests",
  "scripts/isolation-e2e",
  "scripts/fresh-install-e2e",
] as const;

/** Whether a path of the commit stays out of the archive. */
export function droppedFromArchive(path: string): boolean {
  if (ARCHIVE_DROPPED_FOLDERS.some((folder) => path === folder || path.startsWith(folder + "/"))) return true;
  const names = path.split("/");
  const base = names[names.length - 1]!;
  if (names.some((name) => name.startsWith(".env"))) return true;
  if (base.endsWith(".test.ts") || base.endsWith(".test.js")) return true;
  return names.some((_, i) => {
    const sub = names.slice(0, i + 1).join("/");
    const name = names[i]!;
    return RELEASE_DRIVER_EXCLUDES.some((pattern) =>
      pattern.includes("/") ? sub === pattern || sub.endsWith("/" + pattern) : name === pattern,
    );
  });
}

export type InstallRuntimePackages = (stagingDir: string) => Promise<void>;

/** The real install step: the pinned command in the staging folder, with an
 *  environment cleared to what a package download needs and no .env file. */
export const installRuntimePackages: InstallRuntimePackages = async (stagingDir) => {
  const env: Record<string, string> = {};
  for (const name of ["HOME", "PATH", "TMPDIR", "BUN_INSTALL_CACHE_DIR", "HTTPS_PROXY", "HTTP_PROXY", "NO_PROXY"]) {
    const value = process.env[name];
    if (value !== undefined) env[name] = value;
  }
  const child = Bun.spawn([process.execPath, "--no-env-file", ...RUNTIME_INSTALL_ARGS], {
    cwd: stagingDir,
    env,
    stdout: "inherit",
    stderr: "inherit",
  });
  const code = await child.exited;
  if (code !== 0) throw new Error("bun " + RUNTIME_INSTALL_ARGS.join(" ") + " failed with exit " + code);
};

export interface BuildOptions {
  /** A commit name (hash, tag or branch); resolved to one commit hash. */
  commit: string;
  /** The folder the archive and SHA256SUMS are written to. */
  outDir: string;
  /** The repository; this one by default. */
  repo?: string;
  /** When given, package.json's version must equal it (the tag without "v"). */
  expectVersion?: string;
  /** The install step; the real command by default. Tests pass a fake. */
  install?: InstallRuntimePackages;
}

export interface BuildResult {
  version: string;
  commit: string;
  archive: string;
  sums: string;
  archiveSha256: string;
  fileCount: number;
}

class BuildRefused extends Error {}

function refuse(message: string): never {
  throw new BuildRefused("Release build refused: " + message);
}

function git(repo: string, args: string[], options: { binary?: boolean } = {}): string | Buffer {
  const result = spawnSync("git", ["-C", repo, ...args], {
    encoding: options.binary ? "buffer" : "utf8",
    maxBuffer: 256 * 1024 * 1024,
    env: { PATH: process.env.PATH ?? "/usr/bin:/bin", HOME: process.env.HOME ?? "/", GIT_CONFIG_NOSYSTEM: "1", LANG: "C" },
  });
  if (result.status !== 0) {
    refuse("git " + args[0] + " failed: " + String(result.stderr ?? "").trim());
  }
  return result.stdout;
}

function run(argv: string[], cwd?: string): void {
  const result = spawnSync(argv[0]!, argv.slice(1), { cwd, encoding: "utf8", env: { PATH: process.env.PATH ?? "/usr/bin:/bin", LANG: "C" } });
  if (result.status !== 0) refuse(argv[0] + " failed: " + (result.stderr || result.stdout || "exit " + result.status).trim());
}

type TreeEntry = { mode: string; type: string; path: string };

function listCommit(repo: string, commit: string): TreeEntry[] {
  const raw = git(repo, ["ls-tree", "-r", "-z", "--full-tree", commit]) as string;
  return raw
    .split("\0")
    .filter(Boolean)
    .map((record) => {
      const tab = record.indexOf("\t");
      const [mode, type] = record.slice(0, tab).split(" ");
      return { mode: mode!, type: type!, path: record.slice(tab + 1) };
    });
}

function readJson(path: string): Record<string, unknown> | null {
  try {
    const value = JSON.parse(readFileSync(path, "utf8"));
    return value && typeof value === "object" ? (value as Record<string, unknown>) : null;
  } catch {
    return null;
  }
}

function depNames(pkg: Record<string, unknown> | null, fields: string[]): string[] {
  const names: string[] = [];
  for (const field of fields) {
    const deps = pkg?.[field];
    if (deps && typeof deps === "object") names.push(...Object.keys(deps as Record<string, unknown>));
  }
  return names;
}

/** Every package folder under a node_modules folder (scoped ones included,
 *  nested node_modules too), as name -> package.json paths. */
function installedPackages(nodeModules: string, found = new Map<string, string[]>()): Map<string, string[]> {
  if (!existsSync(nodeModules)) return found;
  for (const entry of readdirSync(nodeModules).sort()) {
    if (entry.startsWith(".")) continue;
    const folders = entry.startsWith("@")
      ? readdirSync(join(nodeModules, entry)).sort().map((name) => [entry + "/" + name, join(nodeModules, entry, name)] as const)
      : [[entry, join(nodeModules, entry)] as const];
    for (const [name, folder] of folders) {
      found.set(name, [...(found.get(name) ?? []), join(folder, "package.json")]);
      installedPackages(join(folder, "node_modules"), found);
    }
  }
  return found;
}

/** Problems with the installed packages: each must be a runtime package or
 *  something one depends on, and every runtime package must be there. */
export function runtimePackageProblems(root: string): string[] {
  const pkg = readJson(join(root, "package.json"));
  const runtime = depNames(pkg, ["dependencies"]);
  const optional = new Set(depNames(pkg, ["optionalDependencies"]));
  const dev = new Set(depNames(pkg, ["devDependencies"]));
  const installed = installedPackages(join(root, "node_modules"));
  const problems: string[] = [];
  const needed = new Set<string>();
  const queue = [...runtime, ...optional];
  while (queue.length) {
    const name = queue.shift()!;
    if (needed.has(name)) continue;
    needed.add(name);
    for (const manifest of installed.get(name) ?? []) {
      queue.push(...depNames(readJson(manifest), ["dependencies", "optionalDependencies", "peerDependencies"]));
    }
  }
  for (const name of runtime) {
    if (!installed.has(name)) problems.push("the runtime package " + name + " was not installed");
  }
  for (const name of installed.keys()) {
    if (!needed.has(name)) {
      problems.push(
        (dev.has(name) ? "the development package " : "the package ") + name + " was installed but no runtime package needs it",
      );
    }
  }
  return problems;
}

function removeEmptyFolders(dir: string, top = true): boolean {
  let empty = true;
  for (const name of readdirSync(dir)) {
    const path = join(dir, name);
    const info = lstatSync(path);
    if (info.isDirectory() && !info.isSymbolicLink()) {
      if (!removeEmptyFolders(path, false)) empty = false;
    } else empty = false;
  }
  if (empty && !top) rmdirSync(dir);
  return empty;
}

export async function buildRelease(options: BuildOptions): Promise<BuildResult> {
  const repo = resolve(options.repo ?? join(import.meta.dir, ".."));
  const outDir = resolve(options.outDir);
  const install = options.install ?? installRuntimePackages;
  if (!options.commit || options.commit.startsWith("-")) refuse("name the commit to build with --commit");

  const commit = (git(repo, ["rev-parse", "--verify", "--quiet", "--end-of-options", options.commit + "^{commit}"]) as string).trim();
  if (!/^[0-9a-f]{40}([0-9a-f]{24})?$/.test(commit)) refuse("cannot resolve " + JSON.stringify(options.commit) + " to a commit");

  const pkg = (() => {
    try {
      return JSON.parse(git(repo, ["show", commit + ":package.json"]) as string) as Record<string, unknown>;
    } catch {
      return refuse("package.json of " + commit + " is not valid JSON");
    }
  })();
  const version = pkg.version;
  if (typeof version !== "string" || !VERSION_PATTERN.test(version)) {
    refuse("package.json of " + commit + " has no version like 1.2.3 or 1.0.0-rc.1");
  }
  if (options.expectVersion !== undefined && options.expectVersion !== version) {
    refuse("package.json says version " + version + ", but the release is for " + JSON.stringify(options.expectVersion));
  }

  // What the commit holds, and what of it goes into the archive.
  const entries = listCommit(repo, commit);
  const kept = entries.filter((entry) => !droppedFromArchive(entry.path));
  for (const required of ["LICENSE", "package.json", "bun.lock"]) {
    if (!kept.some((entry) => entry.path === required)) refuse("the commit has no " + required);
  }
  for (const entry of kept) {
    if (entry.mode === "120000") refuse("the commit holds a link, which a release archive cannot carry: " + JSON.stringify(entry.path));
    if (entry.type !== "blob") refuse("the commit holds a submodule or another non-file entry: " + JSON.stringify(entry.path));
    const why = manifestPathProblem(entry.path);
    if (why) refuse("a path of the commit " + why + ": " + JSON.stringify(entry.path));
    if (entry.path === MANIFEST_NAME || entry.path === "VERSION" || entry.path === "node_modules" || entry.path.startsWith("node_modules/")) {
      refuse("the commit already holds " + JSON.stringify(entry.path) + ", which the builder writes");
    }
  }
  if (entries.some((entry) => entry.path.endsWith(".gitattributes"))) {
    // git archive would apply export-ignore and export-subst, so the archive
    // would no longer be the commit as it is.
    refuse("the commit has a .gitattributes file; the builder does not support archive attributes");
  }

  const archiveName = "deckterm-" + version + ".tar.gz";
  const archive = join(outDir, archiveName);
  const sums = join(outDir, "SHA256SUMS");
  mkdirSync(outDir, { recursive: true });
  for (const path of [archive, sums]) {
    if (existsSync(path)) refuse(path + " already exists; use an empty output folder");
  }

  const staging = mkdtempSync(join(tmpdir(), "deckterm-release-"));
  try {
    const top = "deckterm-" + version;
    const root = join(staging, top);
    mkdirSync(root, { mode: 0o700 });
    const tarball = join(staging, "commit.tar");
    git(repo, ["archive", "--format=tar", "-o", tarball, commit]);
    run(["tar", "-x", "--no-same-owner", "--no-same-permissions", "-f", tarball, "-C", root]);
    rmSync(tarball);

    // Remove what stays out; then the files left must be exactly the kept ones.
    const extracted = listTree(root);
    if (extracted.problems.length) refuse("the unpacked commit is not plain files:\n" + extracted.problems.join("\n"));
    for (const path of extracted.files) {
      if (droppedFromArchive(path)) rmSync(join(root, path));
    }
    removeEmptyFolders(root);
    const unpacked = listTree(root).files;
    const expected = kept.map((entry) => entry.path).sort((a, b) => Buffer.compare(Buffer.from(a), Buffer.from(b)));
    if (unpacked.length !== expected.length || unpacked.some((path, i) => path !== expected[i])) {
      refuse("git archive did not give exactly the files of the commit");
    }

    await install(root);
    rmSync(join(root, "node_modules", ".cache"), { recursive: true, force: true });
    rmSync(join(root, "node_modules", ".bin"), { recursive: true, force: true });
    if (!existsSync(join(root, "node_modules"))) refuse("the install step left no node_modules folder");
    const packageProblems = runtimePackageProblems(root);
    if (packageProblems.length) refuse("the installed packages are not the runtime packages:\n" + packageProblems.join("\n"));
    removeEmptyFolders(root);

    const tree = listTree(root);
    if (tree.problems.length) refuse("the release tree holds something a release archive cannot carry:\n" + tree.problems.join("\n"));
    for (const path of tree.files) {
      // The driver copies node_modules as a whole; everything else goes through
      // its exclude list, which must not drop anything.
      if (!path.startsWith("node_modules/") && droppedFromArchive(path)) refuse("the release tree holds " + JSON.stringify(path));
      if (path.startsWith("node_modules/") && path.split("/").some((name) => name.startsWith(".env"))) {
        refuse("a package holds a .env file: " + JSON.stringify(path));
      }
    }

    writeFileSync(join(root, "VERSION"), version + "\n" + commit + "\n", { mode: 0o644 });
    writeFileSync(join(root, MANIFEST_NAME), buildManifestText(root), { mode: 0o644 });
    const check = verifyTree(root);
    if (check.length) refuse("the new tree does not match its own manifest:\n" + check.join("\n"));
    const fileCount = listTree(root).files.length;

    const commitTime = (git(repo, ["show", "-s", "--format=%ct", commit]) as string).trim();
    if (!/^\d+$/.test(commitTime)) refuse("cannot read the commit time");
    const tarPath = join(staging, top + ".tar");
    run([
      "tar",
      "--create",
      "--file=" + tarPath,
      "--format=pax",
      "--pax-option=delete=atime,delete=ctime",
      "--sort=name",
      "--owner=0",
      "--group=0",
      "--numeric-owner",
      "--mtime=@" + commitTime,
      "--mode=u+rwX,go+rX,go-w",
      "--hard-dereference",
      "--directory=" + staging,
      "--",
      top,
    ]);
    run(["gzip", "-n", "-9", tarPath]);
    const packed = readFileSync(tarPath + ".gz");
    writeFileSync(archive, packed, { mode: 0o644 });
    const archiveSha256 = createHash("sha256").update(packed).digest("hex");
    writeFileSync(sums, archiveSha256 + "  " + archiveName + "\n", { mode: 0o644 });
    return { version, commit, archive, sums, archiveSha256, fileCount };
  } finally {
    rmSync(staging, { recursive: true, force: true });
  }
}

function parseArgs(argv: string[]): BuildOptions {
  const options: Partial<BuildOptions> = {};
  const names: Record<string, keyof BuildOptions> = {
    "--commit": "commit",
    "--out": "outDir",
    "--repo": "repo",
    "--expect-version": "expectVersion",
  };
  for (let i = 0; i < argv.length; i += 2) {
    const key = names[argv[i]!];
    const value = argv[i + 1];
    if (!key || value === undefined || (options as Record<string, unknown>)[key] !== undefined) {
      throw new BuildRefused(
        "Usage: bun run scripts/build-release.ts --commit <commit> --out <folder> [--expect-version <version>] [--repo <folder>]",
      );
    }
    (options as Record<string, unknown>)[key] = value;
  }
  if (!options.commit || !options.outDir) {
    throw new BuildRefused("Usage: bun run scripts/build-release.ts --commit <commit> --out <folder> [--expect-version <version>] [--repo <folder>]");
  }
  return options as BuildOptions;
}

if (import.meta.main) {
  try {
    const result = await buildRelease(parseArgs(process.argv.slice(2)));
    console.log("Built " + result.archive + " (" + result.fileCount + " files) from commit " + result.commit + ".");
    console.log("SHA-256 " + result.archiveSha256 + ", written to " + result.sums + ".");
  } catch (err) {
    console.error(err instanceof BuildRefused ? err.message : String((err as Error)?.stack ?? err));
    process.exit(1);
  }
}
