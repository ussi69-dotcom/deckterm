import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { existsSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  decideGitTop,
  gitTopReldir,
  hardenGitInvocation,
  isReadOnlyGitInvocation,
} from "./git-readonly";

describe("hardenGitInvocation", () => {
  test("read-only subcommands get fsmonitor/hooks off and no optional locks", () => {
    const out = hardenGitInvocation(["status", "--porcelain", "-uall", "-b"]);
    expect(out.argv).toEqual([
      "-c",
      "core.fsmonitor=false",
      "-c",
      "core.hooksPath=/dev/null",
      "status",
      "--porcelain",
      "-uall",
      "-b",
    ]);
    expect(out.env).toEqual({ GIT_OPTIONAL_LOCKS: "0" });
    for (const sub of ["log", "ls-files", "diff-tree", "rev-parse"]) {
      expect(isReadOnlyGitInvocation([sub])).toBe(true);
    }
  });

  test("diff and show also disable external diff and textconv drivers", () => {
    expect(
      hardenGitInvocation(["diff", "--staged", "--color=never", "--", "a"]).argv,
    ).toEqual([
      "-c",
      "core.fsmonitor=false",
      "-c",
      "core.hooksPath=/dev/null",
      "diff",
      "--no-ext-diff",
      "--no-textconv",
      "--staged",
      "--color=never",
      "--",
      "a",
    ]);
    expect(hardenGitInvocation(["show", "HEAD:a.txt", "--"]).argv).toEqual([
      "-c",
      "core.fsmonitor=false",
      "-c",
      "core.hooksPath=/dev/null",
      "show",
      "--no-ext-diff",
      "--no-textconv",
      "HEAD:a.txt",
      "--",
    ]);
  });

  test("writes keep the user's hooks (commit, push, pull, fetch, add, checkout)", () => {
    for (const args of [
      ["commit", "-m", "x"],
      ["push"],
      ["pull", "--ff-only"],
      ["fetch"],
      ["add", "--", "a"],
      ["checkout", "main", "--"],
      ["stash", "push"],
    ]) {
      const out = hardenGitInvocation(args);
      expect(out.argv).toEqual(args);
      expect(out.env).toEqual({});
    }
  });
});

const GIT_AVAILABLE = Boolean(Bun.which("git"));

describe("hardened git status in a hostile repository", () => {
  let repo: string;
  let marker: string;

  beforeAll(async () => {
    if (!GIT_AVAILABLE) return;
    repo = mkdtempSync(join(tmpdir(), "deckterm-git-ro-"));
    marker = join(repo, "..", `${repo.split("/").pop()}-pwned`);
    const env = {
      PATH: process.env.PATH || "/usr/bin:/bin",
      HOME: repo,
      GIT_CONFIG_GLOBAL: "/dev/null",
      GIT_CONFIG_SYSTEM: "/dev/null",
    };
    const run = async (args: string[]) => {
      const proc = Bun.spawn(["git", ...args], { cwd: repo, env });
      expect(await proc.exited).toBe(0);
    };
    await run(["init", "-q"]);
    writeFileSync(join(repo, "a.txt"), "a\n");
    await run(["add", "a.txt"]);
    await run([
      "-c",
      "user.email=t@example.test",
      "-c",
      "user.name=t",
      "commit",
      "-qm",
      "init",
    ]);
    const payload = `sh -c 'touch ${marker}'`;
    await run(["config", "core.fsmonitor", payload]);
    // Touch the file so status refreshes the index (post-index-change).
    writeFileSync(join(repo, "a.txt"), "a\n");
  });

  afterAll(() => {
    if (!GIT_AVAILABLE) return;
    rmSync(repo, { recursive: true, force: true });
    rmSync(marker, { force: true });
  });

  test.skipIf(!GIT_AVAILABLE)(
    "a repo-local core.fsmonitor command does not run",
    async () => {
      const { argv, env } = hardenGitInvocation([
        "status",
        "--porcelain",
        "-uall",
        "-b",
      ]);
      const proc = Bun.spawn(["git", ...argv], {
        cwd: repo,
        stdout: "pipe",
        stderr: "pipe",
        env: {
          PATH: process.env.PATH || "/usr/bin:/bin",
          HOME: repo,
          GIT_CONFIG_GLOBAL: "/dev/null",
          GIT_CONFIG_SYSTEM: "/dev/null",
          ...env,
        },
      });
      expect(await proc.exited).toBe(0);
      expect(existsSync(marker)).toBe(false);
    },
  );
});

// The top folder comes from git's own output, and a repository's own
// configuration can make git print another folder: only a clean absolute
// path inside the granted root is used.
describe("gitTopReldir", () => {
  test("gives the folder below the root, or an empty string for the root", () => {
    expect(gitTopReldir("/a/b", "/a/b")).toBe("");
    expect(gitTopReldir("/a/b", "/a/b/repo")).toBe("repo");
    expect(gitTopReldir("/a/b", "/a/b/x/repo")).toBe("x/repo");
    expect(gitTopReldir("/a/b/", "/a/b/repo")).toBe("repo");
    expect(gitTopReldir("/a/b", "/a/b/my repo")).toBe("my repo");
    expect(gitTopReldir("/", "/")).toBe("");
    expect(gitTopReldir("/", "/repo")).toBe("repo");
  });

  test("refuses an empty or relative answer", () => {
    expect(gitTopReldir("/a/b", "")).toBe(null);
    expect(gitTopReldir("/a/b", "a/b/repo")).toBe(null);
    expect(gitTopReldir("/a/b", "repo")).toBe(null);
  });

  test("refuses . and .. segments", () => {
    expect(gitTopReldir("/a/b", "/a/b/..")).toBe(null);
    expect(gitTopReldir("/a/b", "/a/b/../c")).toBe(null);
    expect(gitTopReldir("/a/b", "/a/b/./repo")).toBe(null);
    expect(gitTopReldir("/a/b", "/a/b/repo/.")).toBe(null);
  });

  test("refuses an empty segment (a double or trailing slash)", () => {
    expect(gitTopReldir("/a/b", "/a/b//repo")).toBe(null);
    expect(gitTopReldir("/a/b", "/a/b/repo/")).toBe(null);
    expect(gitTopReldir("/a/b", "//a/b/repo")).toBe(null);
  });

  test("refuses a line break or a NUL", () => {
    expect(gitTopReldir("/a/b", "/a/b/repo\n/etc")).toBe(null);
    expect(gitTopReldir("/a/b", "/a/b/repo\r")).toBe(null);
    expect(gitTopReldir("/a/b", "/a/b/repo\0")).toBe(null);
  });

  test("refuses a folder outside the root, including a sibling with a longer name", () => {
    expect(gitTopReldir("/a/b", "/a")).toBe(null);
    expect(gitTopReldir("/a/b", "/a/bc")).toBe(null);
    expect(gitTopReldir("/a/b", "/a/bc/repo")).toBe(null);
    expect(gitTopReldir("/a/b", "/etc")).toBe(null);
    expect(gitTopReldir("/a/b", "/")).toBe(null);
  });
});

// One decision for the status route's rootInGrant and for where the panel's
// path calls start. `run` stands in for git (or the root helper): it gets
// the folder below the root and the rev-parse arguments.
describe("decideGitTop", () => {
  type Answer = { ok: boolean; output: string };
  function runner(answers: Record<string, Answer>) {
    const calls: string[] = [];
    const run = async (at: { root: string; reldir: string }, args: string[]) => {
      const key = `${at.reldir}|${args.join(" ")}`;
      calls.push(key);
      return answers[key] ?? { ok: false, output: "" };
    };
    return { run, calls };
  }
  const BOTH = "rev-parse --show-toplevel --absolute-git-dir";
  const GIT_DIR = "rev-parse --absolute-git-dir";
  const asked = { root: "/r", reldir: "repo/sub" };

  test("moves to the top folder when git started there reports the same git directory", async () => {
    const { run, calls } = runner({
      [`repo/sub|${BOTH}`]: { ok: true, output: "/r/repo\n/r/repo/.git\n" },
      [`repo|${GIT_DIR}`]: { ok: true, output: "/r/repo/.git\n" },
    });
    const d = await decideGitTop(asked, run);
    expect(d).toEqual({
      top: "/r/repo",
      fromTop: true,
      start: { root: "/r", reldir: "repo" },
    });
    expect(calls).toEqual([`repo/sub|${BOTH}`, `repo|${GIT_DIR}`]);
  });

  test("makes no second call when the asked folder is the top folder", async () => {
    const { run, calls } = runner({
      [`repo|${BOTH}`]: { ok: true, output: "/r/repo\n/r/repo/.git\n" },
    });
    const d = await decideGitTop({ root: "/r", reldir: "repo" }, run);
    expect(d.fromTop).toBe(true);
    expect(d.start).toEqual({ root: "/r", reldir: "repo" });
    expect(calls).toEqual([`repo|${BOTH}`]);
  });

  test("stays when git started at the top finds another repository", async () => {
    const { run } = runner({
      [`repo/sub|${BOTH}`]: { ok: true, output: "/r\n/r/repo/.git\n" },
      [`|${GIT_DIR}`]: { ok: true, output: "/r/.git\n" },
    });
    const d = await decideGitTop(asked, run);
    expect(d).toEqual({ top: "/r", fromTop: false, start: asked });
  });

  test("stays when the second call fails or throws", async () => {
    const failing = runner({
      [`repo/sub|${BOTH}`]: { ok: true, output: "/r/repo\n/r/repo/.git\n" },
    });
    expect(await decideGitTop(asked, failing.run)).toEqual({
      top: "/r/repo",
      fromTop: false,
      start: asked,
    });
    const throwing = async (_at: unknown, args: string[]) => {
      if (args.length === 3) return { ok: true, output: "/r/repo\n/r/repo/.git\n" };
      throw new Error("helper away");
    };
    expect((await decideGitTop(asked, throwing)).fromTop).toBe(false);
  });

  test("an older root helper that refuses the two-line form leaves the call where it was asked", async () => {
    // What a helper before this release answers: exit 71, "form not allowed".
    const calls: string[][] = [];
    const older = async (_at: unknown, args: string[]) => {
      calls.push(args);
      return { ok: false, output: "" };
    };
    expect(await decideGitTop(asked, older)).toEqual({
      top: null,
      fromTop: false,
      start: asked,
    });
    expect(calls).toHaveLength(1);
  });

  test("stays on an answer that is not exactly two clean lines", async () => {
    for (const output of [
      "/r/repo\n",
      "/r/repo\n/r/repo/.git",
      "/r/repo\n/r/repo/.git\nextra\n",
      "/r/repo\nrelative/.git\n",
      "/r/repo\n/r/repo/.git\r\n",
      "/r/../etc\n/r/repo/.git\n",
      "/elsewhere\n/elsewhere/.git\n",
    ]) {
      const { run } = runner({
        [`repo/sub|${BOTH}`]: { ok: true, output },
        [`repo|${GIT_DIR}`]: { ok: true, output: "/r/repo/.git\n" },
      });
      expect((await decideGitTop(asked, run)).fromTop).toBe(false);
    }
  });
});
