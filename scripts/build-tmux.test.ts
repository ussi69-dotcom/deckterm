// Installer plan, slice 9: scripts/build-tmux.sh, the private tmux build as a
// script. These are text and behaviour checks only: nothing is downloaded or
// built. curl, sha256sum, tar and the build tools are stand-ins on a
// temporary PATH.
import { afterAll, describe, expect, test } from "bun:test";
import { existsSync, mkdtempSync, readFileSync, readdirSync, rmSync } from "node:fs";
import { chmod, mkdir, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

const repoRoot = resolve(import.meta.dir, "..");
const scriptPath = join(repoRoot, "scripts", "build-tmux.sh");
const script = readFileSync(scriptPath, "utf8");
const boxes: string[] = [];
afterAll(() => {
  for (const dir of boxes) rmSync(dir, { recursive: true, force: true });
});

/** Script lines without comments and blank lines, with their index. */
const codeLines = script
  .split("\n")
  .map((line, index) => ({ line: line.trim(), index }))
  .filter(({ line }) => line !== "" && !line.startsWith("#"));
function firstIndex(pattern: RegExp): number {
  const found = codeLines.find(({ line }) => pattern.test(line));
  return found ? found.index : -1;
}

async function run(args: string[], env: Record<string, string>) {
  const proc = Bun.spawn(["/bin/bash", scriptPath, ...args], { env, stdout: "pipe", stderr: "pipe" });
  const [stdout, stderr, code] = await Promise.all([
    new Response(proc.stdout).text(),
    new Response(proc.stderr).text(),
    proc.exited,
  ]);
  return { stdout, stderr, code };
}

async function stub(bin: string, name: string, body: string) {
  await writeFile(join(bin, name), `#!/bin/bash\n${body}\n`);
  await chmod(join(bin, name), 0o755);
}

describe("scripts/build-tmux.sh as text", () => {
  test("is valid bash", async () => {
    const proc = Bun.spawn(["bash", "-n", scriptPath], { stdout: "pipe", stderr: "pipe" });
    expect(await proc.exited).toBe(0);
  });

  test("pins the SHA-256 the October tmux plan recorded for the 3.8 release archive", () => {
    const plan = readFileSync(join(repoRoot, "docs", "plans", "2026-10-13-tmux-3.8-upgrade.md"), "utf8");
    const recorded = /sha256sum tmux-3\.8\.tar\.gz\s+#\s*([0-9a-f]{64})/.exec(plan)?.[1];
    expect(recorded).toMatch(/^[0-9a-f]{64}$/);
    expect(script).toContain(`TMUX_VERSION="3.8"`);
    expect(script).toContain(`TMUX_SHA256="${recorded}"`);
    expect(script).toContain("https://github.com/tmux/tmux/releases/download/");
  });

  test("refuses root before it does anything, and checks the checksum before any tar", () => {
    const root = firstIndex(/EUID.*-eq 0/);
    expect(root).toBeGreaterThan(-1);
    for (const later of [/\bcurl\b.*-o/, /\bmktemp\b/, /\bmkdir\b/, /(^|[;&|(]\s*)tar\s+-/]) {
      expect(firstIndex(later)).toBeGreaterThan(root);
    }
    const compare = firstIndex(/!=.*TMUX_SHA256/);
    expect(compare).toBeGreaterThan(-1);
    // Any tar command (unpacking) comes after the comparison.
    expect(firstIndex(/(^|[;&|(]\s*)tar\s+-/)).toBeGreaterThan(compare);
    expect(firstIndex(/\bcurl\b.*-o/)).toBeLessThan(compare);
  });

  test("no sudo, nothing piped into a shell, no fixed path under /tmp", () => {
    expect(script).not.toMatch(/\bsudo\b/);
    expect(script).not.toMatch(/\|\s*(ba)?sh\b/);
    expect(script).not.toContain("/tmp");
  });
});

describe("scripts/build-tmux.sh, run with stand-ins", () => {
  test("--help prints the usage; an unknown option is a usage error", async () => {
    const help = await run(["--help"], { PATH: "/usr/bin:/bin" });
    expect(help.code).toBe(0);
    expect(help.stdout).toContain("usage: bash scripts/build-tmux.sh");
    const bad = await run(["--frobnicate"], { PATH: "/usr/bin:/bin" });
    expect(bad.code).toBe(2);
    expect(bad.stderr).toContain("usage: bash scripts/build-tmux.sh");
  });

  test("missing build tools are listed with their package names, and nothing is created", async () => {
    const dir = mkdtempSync(join(tmpdir(), "bt-"));
    boxes.push(dir);
    const empty = join(dir, "empty");
    await mkdir(empty);
    const prefix = join(dir, "home", "opt", "tmux-3.8");
    const out = await run(["--prefix", prefix], { PATH: empty, HOME: join(dir, "home"), TMPDIR: dir });
    expect(out.code).toBe(1);
    for (const name of ["build-essential", "curl", "coreutils", "tar"]) expect(out.stderr).toContain(name);
    expect(out.stderr).toContain("installs nothing");
    expect(existsSync(join(dir, "home"))).toBe(false);
  });

  test("a wrong checksum stops before unpacking and leaves nothing in the prefix or the temporary folder", async () => {
    const dir = mkdtempSync(join(tmpdir(), "bt-"));
    boxes.push(dir);
    const bin = join(dir, "bin");
    const marks = join(dir, "marks");
    const work = join(dir, "tmp");
    await mkdir(bin);
    await mkdir(marks);
    await mkdir(work);
    // curl writes a stand-in archive to its -o target and logs its address.
    await stub(
      bin,
      "curl",
      `out=""; url=""; while [ $# -gt 0 ]; do case "$1" in -o) out="$2"; shift 2;; -*) shift;; *) url="$1"; shift;; esac; done; echo "$url" > '${marks}/curl'; echo "not the real archive" > "$out"`,
    );
    await stub(bin, "sha256sum", 'echo "0000000000000000000000000000000000000000000000000000000000000000  $1"');
    for (const tool of ["tar", "make", "cc", "gcc", "apt-get", "dpkg-deb", "gzip"]) {
      await stub(bin, tool, `touch '${marks}/${tool}'; exit 0`);
    }
    const prefix = join(dir, "home", "opt", "tmux-3.8");
    const out = await run(["--prefix", prefix], {
      PATH: `${bin}:/usr/bin:/bin`,
      HOME: join(dir, "home"),
      TMPDIR: work,
    });
    expect(out.code).toBe(1);
    expect(out.stderr).toContain("checksum");
    expect(readFileSync(join(marks, "curl"), "utf8").trim()).toBe(
      "https://github.com/tmux/tmux/releases/download/3.8/tmux-3.8.tar.gz",
    );
    expect(readdirSync(marks).sort()).toEqual(["curl"]);
    expect(existsSync(prefix)).toBe(false);
    expect(readdirSync(work)).toEqual([]);
  });

  test("refuses a prefix that already holds a tmux", async () => {
    const dir = mkdtempSync(join(tmpdir(), "bt-"));
    boxes.push(dir);
    const prefix = join(dir, "opt", "tmux-3.8");
    await mkdir(join(prefix, "bin"), { recursive: true });
    await writeFile(join(prefix, "bin", "tmux"), "");
    const out = await run(["--prefix", prefix], { PATH: "/usr/bin:/bin", HOME: dir, TMPDIR: dir });
    expect(out.code).toBe(1);
    expect(out.stderr).toContain("already");
  });

  test("a relative prefix is a usage error", async () => {
    const out = await run(["--prefix", "opt/tmux"], { PATH: "/usr/bin:/bin", HOME: "/nonexistent" });
    expect(out.code).toBe(2);
  });
});
