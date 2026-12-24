import { afterEach, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import {
  RELEASE_DRIVER_EXCLUDES,
  RUNTIME_INSTALL_ARGS,
  buildRelease,
  type InstallRuntimePackages,
} from "./build-release";
import { MANIFEST_NAME, verifyTree } from "./release-manifest";

// The release archive builder (installer plan, slice 12). Every test builds
// from a small throwaway git repository and replaces the package install with
// a fake that writes a known tree, so no test needs the network or touches
// this repository's node_modules.

const repoRoot = resolve(import.meta.dir, "..");
const roots: string[] = [];
afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

function scratch(): string {
  const root = mkdtempSync(join(tmpdir(), "build-release-test-"));
  roots.push(root);
  return root;
}

function put(root: string, path: string, text: string, mode = 0o644): void {
  mkdirSync(join(root, path, ".."), { recursive: true });
  writeFileSync(join(root, path), text, { mode });
  chmodSync(join(root, path), mode);
}

function git(repo: string, ...args: string[]): string {
  const run = Bun.spawnSync(["git", "-C", repo, ...args], {
    env: {
      PATH: process.env.PATH ?? "/usr/bin:/bin",
      HOME: repo,
      GIT_CONFIG_GLOBAL: "/dev/null",
      GIT_CONFIG_NOSYSTEM: "1",
      GIT_AUTHOR_NAME: "Release Test",
      GIT_AUTHOR_EMAIL: "",
      GIT_COMMITTER_NAME: "Release Test",
      GIT_COMMITTER_EMAIL: "",
      GIT_AUTHOR_DATE: "2026-12-12T10:00:00Z",
      GIT_COMMITTER_DATE: "2026-12-12T10:00:00Z",
    },
  });
  if (run.exitCode !== 0) throw new Error("git " + args.join(" ") + ": " + run.stderr.toString());
  return run.stdout.toString().trim();
}

const PACKAGE_JSON = JSON.stringify(
  {
    name: "deckterm",
    version: "2.1.0-rc.1",
    dependencies: { alpha: "1.0.0", beta: "1.0.0", "@scope/gamma": "1.0.0" },
    devDependencies: { delta: "1.0.0" },
  },
  null,
  2,
);

/** A repository whose one commit holds everything the archive must leave out
 *  next to what it must keep. Returns the repository and the commit. */
function makeRepo(extra: (repo: string) => void = () => {}): { repo: string; commit: string } {
  const repo = join(scratch(), "repo");
  mkdirSync(repo);
  git(repo, "init", "--quiet", "--initial-branch=main");
  put(repo, "package.json", PACKAGE_JSON + "\n");
  put(repo, "bun.lock", "{}\n");
  put(repo, "LICENSE", "MIT\n");
  put(repo, "backend/index.ts", "export const committed = true;\n");
  put(repo, "backend/index.test.ts", "test\n");
  put(repo, "web/app.js", "app\n");
  put(repo, "web/app.test.js", "test\n");
  put(repo, "scripts/deploy_release.sh", "#!/usr/bin/env bash\n", 0o755);
  put(repo, "scripts/isolation-e2e/run.sh", "#!/usr/bin/env bash\n", 0o755);
  put(repo, "scripts/fresh-install-e2e/steps.ts", "steps\n");
  put(repo, "tests/smoke.spec.ts", "spec\n");
  put(repo, ".github/workflows/ci.yml", "name: CI\n");
  put(repo, ".claude/settings.json", "{}\n");
  put(repo, ".env.example", "PORT=4174\n");
  put(repo, "docs/.env.sample", "X=1\n");
  extra(repo);
  git(repo, "add", "-A");
  git(repo, "commit", "--quiet", "-m", "release fixture");
  const commit = git(repo, "rev-parse", "HEAD");
  // The working tree differs from the commit afterwards: none of it may reach the archive.
  put(repo, "backend/index.ts", "export const committed = false;\n");
  put(repo, "backend/uncommitted.ts", "uncommitted\n");
  put(repo, ".env", "SECRET=working-tree-only\n");
  return { repo, commit };
}

function pkg(name: string, deps: Record<string, string> = {}): string {
  return JSON.stringify({ name, version: "1.0.0", dependencies: deps }) + "\n";
}

/** A fake install: the three runtime packages, one package alpha depends on,
 *  a cache, and the .bin links bun makes. */
const fakeInstall: InstallRuntimePackages = async (dir) => {
  expect(existsSync(join(dir, "package.json"))).toBe(true);
  expect(existsSync(join(dir, ".env"))).toBe(false);
  put(dir, "node_modules/alpha/package.json", pkg("alpha", { epsilon: "1.0.0" }));
  put(dir, "node_modules/alpha/index.js", "alpha\n");
  put(dir, "node_modules/epsilon/package.json", pkg("epsilon"));
  put(dir, "node_modules/epsilon/index.js", "epsilon\n");
  put(dir, "node_modules/beta/package.json", pkg("beta"));
  put(dir, "node_modules/beta/lib/index.js", "beta\n");
  put(dir, "node_modules/@scope/gamma/package.json", pkg("@scope/gamma"));
  put(dir, "node_modules/@scope/gamma/index.js", "gamma\n");
  put(dir, "node_modules/.cache/blob", "cache\n");
  mkdirSync(join(dir, "node_modules/.bin"), { recursive: true });
  symlinkSync("../alpha/index.js", join(dir, "node_modules/.bin/alpha"));
};

function listArchive(archive: string): string[] {
  const run = Bun.spawnSync(["tar", "-tzf", archive]);
  expect(run.exitCode).toBe(0);
  return run.stdout.toString().trim().split("\n");
}

function unpack(archive: string): string {
  const dir = join(scratch(), "unpacked");
  mkdirSync(dir);
  const run = Bun.spawnSync(["tar", "-xzf", archive, "-C", dir]);
  expect(run.exitCode).toBe(0);
  return dir;
}

test("the archive holds the commit, the runtime packages, VERSION and the manifest, and nothing else", async () => {
  const { repo, commit } = makeRepo();
  const out = join(scratch(), "dist");
  const result = await buildRelease({ repo, commit: "main", outDir: out, expectVersion: "2.1.0-rc.1", install: fakeInstall });
  expect(result.commit).toBe(commit);
  expect(result.archive).toBe(join(out, "deckterm-2.1.0-rc.1.tar.gz"));
  expect(readdirSync(out).sort()).toEqual(["SHA256SUMS", "deckterm-2.1.0-rc.1.tar.gz"]);

  const entries = listArchive(result.archive);
  // One top folder.
  expect(new Set(entries.map((entry) => entry.split("/")[0]))).toEqual(new Set(["deckterm-2.1.0-rc.1"]));
  const files = entries
    .filter((entry) => !entry.endsWith("/"))
    .map((entry) => entry.slice("deckterm-2.1.0-rc.1/".length))
    .sort();
  expect(files).toEqual(
    [
      "LICENSE",
      MANIFEST_NAME,
      "VERSION",
      "backend/index.ts",
      "bun.lock",
      "node_modules/@scope/gamma/index.js",
      "node_modules/@scope/gamma/package.json",
      "node_modules/alpha/index.js",
      "node_modules/alpha/package.json",
      "node_modules/beta/lib/index.js",
      "node_modules/beta/package.json",
      "node_modules/epsilon/index.js",
      "node_modules/epsilon/package.json",
      "package.json",
      "scripts/deploy_release.sh",
      "web/app.js",
    ].sort(),
  );
  // Spelled out: what must never be there.
  for (const file of files) {
    expect(file).not.toMatch(/(^|\/)\.env/);
    expect(file).not.toMatch(/^(tests|\.github|\.claude)\//);
    expect(file).not.toMatch(/\.test\.(ts|js)$/);
    expect(file).not.toMatch(/^node_modules\/(\.cache|\.bin|delta)(\/|$)/);
  }

  const dir = join(unpack(result.archive), "deckterm-2.1.0-rc.1");
  // The commit's content, not the working tree's.
  expect(readFileSync(join(dir, "backend/index.ts"), "utf8")).toBe("export const committed = true;\n");
  expect(readFileSync(join(dir, "VERSION"), "utf8")).toBe("2.1.0-rc.1\n" + commit + "\n");
  // The manifest describes the unpacked tree exactly.
  expect(verifyTree(dir)).toEqual([]);

  // SHA256SUMS matches the archive, in the sha256sum format.
  const digest = createHash("sha256").update(readFileSync(result.archive)).digest("hex");
  expect(result.archiveSha256).toBe(digest);
  expect(readFileSync(result.sums, "utf8")).toBe(digest + "  deckterm-2.1.0-rc.1.tar.gz\n");
  const check = Bun.spawnSync(["sha256sum", "--check", "--strict", "SHA256SUMS"], { cwd: out });
  expect(check.exitCode).toBe(0);

  // Owner and group 0, no write bit for group or others, executables kept.
  const verbose = Bun.spawnSync(["tar", "-tvzf", result.archive]).stdout.toString();
  expect(verbose).toMatch(/^-rwxr-xr-x 0\/0 .* deckterm-2\.1\.0-rc\.1\/scripts\/deploy_release\.sh$/m);
  expect(verbose).toMatch(/^-rw-r--r-- 0\/0 .* deckterm-2\.1\.0-rc\.1\/web\/app\.js$/m);
  expect(verbose).not.toMatch(/^.....w/m);
  expect(verbose).not.toMatch(/^l/m);
}, 30_000);

test("the same commit and packages give the same archive", async () => {
  const { repo, commit } = makeRepo();
  const first = await buildRelease({ repo, commit, outDir: join(scratch(), "a"), install: fakeInstall });
  const second = await buildRelease({ repo, commit, outDir: join(scratch(), "b"), install: fakeInstall });
  expect(second.archiveSha256).toBe(first.archiveSha256);
}, 30_000);

test("a development package or a missing runtime package refuses the build and writes nothing", async () => {
  const { repo, commit } = makeRepo();
  const withDev: InstallRuntimePackages = async (dir) => {
    await fakeInstall(dir);
    put(dir, "node_modules/delta/package.json", pkg("delta"));
  };
  const out = join(scratch(), "dist");
  await expect(buildRelease({ repo, commit, outDir: out, install: withDev })).rejects.toThrow(
    "the development package delta was installed but no runtime package needs it",
  );
  const withoutBeta: InstallRuntimePackages = async (dir) => {
    await fakeInstall(dir);
    rmSync(join(dir, "node_modules/beta"), { recursive: true });
  };
  await expect(buildRelease({ repo, commit, outDir: out, install: withoutBeta })).rejects.toThrow(
    "the runtime package beta was not installed",
  );
  expect(readdirSync(out)).toEqual([]);
}, 30_000);

test("a link left by a package, or a link or a VERSION file in the commit, refuses the build", async () => {
  const plain = makeRepo();
  const withLink: InstallRuntimePackages = async (dir) => {
    await fakeInstall(dir);
    symlinkSync("/etc", join(dir, "node_modules/alpha/etc"));
  };
  await expect(
    buildRelease({ repo: plain.repo, commit: plain.commit, outDir: join(scratch(), "dist"), install: withLink }),
  ).rejects.toThrow('is a link (a release archive holds none): "node_modules/alpha/etc"');

  const linked = makeRepo((repo) => symlinkSync("app.js", join(repo, "web/alias.js")));
  await expect(
    buildRelease({ repo: linked.repo, commit: linked.commit, outDir: join(scratch(), "dist"), install: fakeInstall }),
  ).rejects.toThrow('the commit holds a link, which a release archive cannot carry: "web/alias.js"');

  const versioned = makeRepo((repo) => put(repo, "VERSION", "9.9.9\n"));
  await expect(
    buildRelease({ repo: versioned.repo, commit: versioned.commit, outDir: join(scratch(), "dist"), install: fakeInstall }),
  ).rejects.toThrow('the commit already holds "VERSION"');
}, 30_000);

test("the version must match the tag, the commit must exist and carry a licence", async () => {
  const { repo, commit } = makeRepo();
  await expect(
    buildRelease({ repo, commit, outDir: join(scratch(), "dist"), expectVersion: "2.1.0", install: fakeInstall }),
  ).rejects.toThrow('package.json says version 2.1.0-rc.1, but the release is for "2.1.0"');
  await expect(
    buildRelease({ repo, commit: "no-such-branch", outDir: join(scratch(), "dist"), install: fakeInstall }),
  ).rejects.toThrow("Release build refused");
  await expect(
    buildRelease({ repo, commit: "--output=/tmp/x", outDir: join(scratch(), "dist"), install: fakeInstall }),
  ).rejects.toThrow("name the commit to build with --commit");

  const unlicensed = makeRepo((dir) => rmSync(join(dir, "LICENSE")));
  await expect(
    buildRelease({ repo: unlicensed.repo, commit: unlicensed.commit, outDir: join(scratch(), "dist"), install: fakeInstall }),
  ).rejects.toThrow("the commit has no LICENSE");
}, 30_000);

test("a version that has the form of a checkout's release id refuses the build and writes nothing", async () => {
  const { repo, commit } = makeRepo((dir) => put(dir, "package.json", PACKAGE_JSON.replace("2.1.0-rc.1", "2.0.0-20261224") + "\n"));
  const out = join(scratch(), "dist");
  await expect(buildRelease({ repo, commit, outDir: out, expectVersion: "2.0.0-20261224", install: fakeInstall })).rejects.toThrow(
    "Release build refused: package.json version \"2.0.0-20261224\" has the form of a git checkout's release id: a version that ends in a dash and 7 to 40 hex digits is kept for installs made from a checkout, which an upgrade never orders as older or newer",
  );
  expect(existsSync(out) ? readdirSync(out) : []).toEqual([]);
}, 30_000);

test("an output folder that already holds a release is refused", async () => {
  const { repo, commit } = makeRepo();
  const out = join(scratch(), "dist");
  await buildRelease({ repo, commit, outDir: out, install: fakeInstall });
  await expect(buildRelease({ repo, commit, outDir: out, install: fakeInstall })).rejects.toThrow("already exists");
}, 30_000);

test("the real install step is bun install --production --frozen-lockfile --ignore-scripts", () => {
  expect(["bun", ...RUNTIME_INSTALL_ARGS].join(" ")).toBe("bun install --production --frozen-lockfile --ignore-scripts");
  const source = readFileSync(join(import.meta.dir, "build-release.ts"), "utf8");
  // Run with the builder's own bun, with no .env file loaded.
  expect(source).toContain('Bun.spawn([process.execPath, "--no-env-file", ...RUNTIME_INSTALL_ARGS]');
});

test("the builder's copy of the driver's exclude list is the one scripts/deploy_release.sh gives rsync", () => {
  const driver = readFileSync(join(repoRoot, "scripts", "deploy_release.sh"), "utf8");
  const excludes = [...driver.matchAll(/--exclude '([^']+)'/g)].map((m) => m[1]);
  expect(excludes.length).toBeGreaterThan(5);
  expect([...RELEASE_DRIVER_EXCLUDES] as string[]).toEqual(excludes as string[]);
});

test("the command line refuses without a commit and prints one plain line", () => {
  const run = Bun.spawnSync([process.execPath, "--no-env-file", join(import.meta.dir, "build-release.ts"), "--out", scratch()]);
  expect(run.exitCode).toBe(1);
  expect(run.stderr.toString().trim()).toStartWith("Usage: bun run scripts/build-release.ts --commit <commit>");
});

// ── Round 2 (review findings 3 to 6) ─────────────────────────────────────────

function expectRefused(promise: Promise<unknown>, text: string) {
  return expect(promise).rejects.toThrow(text);
}

test("an install step that adds or changes a file outside node_modules refuses the build", async () => {
  const { repo, commit } = makeRepo();
  const adds: InstallRuntimePackages = async (dir) => {
    await fakeInstall(dir);
    put(dir, "postinstall-payload.js", "payload\n");
  };
  await expectRefused(
    buildRelease({ repo, commit, outDir: join(scratch(), "dist"), install: adds }),
    'the install step changed files outside node_modules: "postinstall-payload.js"',
  );
  const changes: InstallRuntimePackages = async (dir) => {
    await fakeInstall(dir);
    put(dir, "backend/index.ts", "export const committed = 'changed by install';\n");
  };
  await expectRefused(
    buildRelease({ repo, commit, outDir: join(scratch(), "dist"), install: changes }),
    'the install step changed files outside node_modules: "backend/index.ts"',
  );
  const removes: InstallRuntimePackages = async (dir) => {
    await fakeInstall(dir);
    rmSync(join(dir, "web/app.js"));
  };
  await expectRefused(
    buildRelease({ repo, commit, outDir: join(scratch(), "dist"), install: removes }),
    'the install step changed files outside node_modules: "web/app.js"',
  );
}, 30_000);

test("an entry starting with a dot inside any node_modules folder refuses the build", async () => {
  const { repo, commit } = makeRepo();
  const top: InstallRuntimePackages = async (dir) => {
    await fakeInstall(dir);
    put(dir, "node_modules/.payload/extra.js", "payload\n");
  };
  await expectRefused(
    buildRelease({ repo, commit, outDir: join(scratch(), "dist"), install: top }),
    'a node_modules folder holds an entry whose name starts with ".": "node_modules/.payload"',
  );
  const nested: InstallRuntimePackages = async (dir) => {
    await fakeInstall(dir);
    put(dir, "node_modules/alpha/node_modules/.hidden", "payload\n");
  };
  await expectRefused(
    buildRelease({ repo, commit, outDir: join(scratch(), "dist"), install: nested }),
    '"node_modules/alpha/node_modules/.hidden"',
  );
}, 30_000);

test("a runtime package must be at node_modules/<name>, not only inside another package", async () => {
  const { repo, commit } = makeRepo();
  const tucked: InstallRuntimePackages = async (dir) => {
    await fakeInstall(dir);
    rmSync(join(dir, "node_modules/beta"), { recursive: true });
    put(dir, "node_modules/alpha/node_modules/beta/package.json", pkg("beta"));
  };
  await expectRefused(
    buildRelease({ repo, commit, outDir: join(scratch(), "dist"), install: tucked }),
    "the runtime package beta is installed only inside another package, not at node_modules/beta",
  );
}, 30_000);

test("a package's dependency must resolve from its own folder; an absent optional or peer one is fine", async () => {
  const { repo, commit } = makeRepo();
  // epsilon sits inside beta, where alpha's lookup never reaches.
  const unreachable: InstallRuntimePackages = async (dir) => {
    await fakeInstall(dir);
    rmSync(join(dir, "node_modules/epsilon"), { recursive: true });
    put(dir, "node_modules/beta/package.json", pkg("beta", { epsilon: "1.0.0" }));
    put(dir, "node_modules/beta/node_modules/epsilon/package.json", pkg("epsilon"));
    put(dir, "node_modules/beta/node_modules/epsilon/index.js", "epsilon\n");
  };
  await expectRefused(
    buildRelease({ repo, commit, outDir: join(scratch(), "dist"), install: unreachable }),
    "node_modules/alpha needs epsilon, which does not resolve from its folder",
  );
  // A nested copy found from the package's own folder, and absent optional and peer dependencies, pass.
  const nestedAndOptional: InstallRuntimePackages = async (dir) => {
    await fakeInstall(dir);
    rmSync(join(dir, "node_modules/epsilon"), { recursive: true });
    put(dir, "node_modules/alpha/node_modules/epsilon/package.json", pkg("epsilon"));
    put(dir, "node_modules/alpha/node_modules/epsilon/index.js", "epsilon\n");
    put(
      dir,
      "node_modules/beta/package.json",
      JSON.stringify({ name: "beta", version: "1.0.0", optionalDependencies: { zeta: "1" }, peerDependencies: { eta: "1" } }) + "\n",
    );
  };
  const built = await buildRelease({ repo, commit, outDir: join(scratch(), "dist"), install: nestedAndOptional });
  expect(listArchive(built.archive)).toContain("deckterm-2.1.0-rc.1/node_modules/alpha/node_modules/epsilon/index.js");
}, 30_000);

test("node_modules as a link refuses before anything behind it is removed", async () => {
  const { repo, commit } = makeRepo();
  const outside = join(scratch(), "outside-modules");
  put(outside, ".cache/keep", "keep\n");
  put(outside, ".bin/keep", "keep\n");
  const linked: InstallRuntimePackages = async (dir) => {
    symlinkSync(outside, join(dir, "node_modules"));
  };
  await expectRefused(
    buildRelease({ repo, commit, outDir: join(scratch(), "dist"), install: linked }),
    "the install step left node_modules as a link or a file, not a folder",
  );
  expect(readFileSync(join(outside, ".cache/keep"), "utf8")).toBe("keep\n");
  expect(readFileSync(join(outside, ".bin/keep"), "utf8")).toBe("keep\n");
}, 30_000);

test("a commit that holds RELEASE_ID, the driver's own file, refuses the build", async () => {
  const marked = makeRepo((repo) => put(repo, "RELEASE_ID", "planted\n"));
  await expectRefused(
    buildRelease({ repo: marked.repo, commit: marked.commit, outDir: join(scratch(), "dist"), install: fakeInstall }),
    'the commit already holds "RELEASE_ID"',
  );
}, 30_000);

// ── Round 3 ──────────────────────────────────────────────────────────────────

test("an install step that changes a file's executable bit outside node_modules refuses the build", async () => {
  const { repo, commit } = makeRepo();
  const dropsExec: InstallRuntimePackages = async (dir) => {
    await fakeInstall(dir);
    chmodSync(join(dir, "scripts/deploy_release.sh"), 0o644);
  };
  await expectRefused(
    buildRelease({ repo, commit, outDir: join(scratch(), "dist"), install: dropsExec }),
    'the install step changed files outside node_modules: "scripts/deploy_release.sh" (its executable bit changed)',
  );
  const addsExec: InstallRuntimePackages = async (dir) => {
    await fakeInstall(dir);
    chmodSync(join(dir, "web/app.js"), 0o755);
  };
  await expectRefused(
    buildRelease({ repo, commit, outDir: join(scratch(), "dist"), install: addsExec }),
    'the install step changed files outside node_modules: "web/app.js" (its executable bit changed)',
  );
}, 30_000);

test("a commit that holds RELEASE_ID, VERSION or MANIFEST.sha256 as a folder refuses the build", async () => {
  for (const name of ["RELEASE_ID", "VERSION", MANIFEST_NAME]) {
    const marked = makeRepo((repo) => put(repo, name + "/x", "planted\n"));
    await expectRefused(
      buildRelease({ repo: marked.repo, commit: marked.commit, outDir: join(scratch(), "dist"), install: fakeInstall }),
      "the commit already holds " + JSON.stringify(name + "/x"),
    );
  }
}, 30_000);
