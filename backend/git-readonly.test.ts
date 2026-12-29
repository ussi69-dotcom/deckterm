import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { existsSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  decideGitTop,
  gitNoWorkTreeMessage,
  gitStatusRoot,
  gitTopReldir,
  hardenGitInvocation,
  isReadOnlyGitInvocation,
  gitObjectNotHere,
  gitPathInSubmoduleMessage,
} from "./git-readonly";
import {
  GIT_KINDS,
  makeHostileGitRepo,
  makePartialGitRepo,
  type HostileGitRepo,
  type PartialGitRepo,
} from "./test-support/hostile-git-repo";

describe("hardenGitInvocation", () => {
  test("read-only subcommands get fsmonitor/hooks off and no optional locks", () => {
    const out = hardenGitInvocation(["status", "--porcelain", "-uall", "-b"]);
    expect(out.argv).toEqual([
      "-c",
      "core.fsmonitor=false",
      "-c",
      "core.hooksPath=/dev/null",
      "-c",
      "log.showSignature=false",
      "-c",
      "diff.submodule=short",
      "-c",
      "gpg.program=/dev/null",
      "-c",
      "gpg.ssh.program=/dev/null",
      "-c",
      "gpg.x509.program=/dev/null",
      "-c",
      "help.autocorrect=0",
      "-c",
      "fetch.bundleURI=",
      "status",
      "--porcelain",
      "-uall",
      "-b",
    ]);
    expect(out.env).toEqual({
      GIT_OPTIONAL_LOCKS: "0",
      GIT_NO_LAZY_FETCH: "1",
      GIT_ALLOW_PROTOCOL: "no_protocol",
    });
    for (const sub of ["log", "ls-files", "diff-tree", "rev-parse", "check-ignore"]) {
      expect(isReadOnlyGitInvocation([sub])).toBe(true);
    }
    expect(isReadOnlyGitInvocation(["stash", "list", "--format=%gd%x09%s"])).toBe(true);
    expect(isReadOnlyGitInvocation(["branch", "-a", "--format=%(refname:short)"])).toBe(true);
  });

  test("diff and show also disable external diff and textconv drivers", () => {
    expect(
      hardenGitInvocation(["diff", "--staged", "--color=never", "--", "a"]).argv,
    ).toEqual([
      "-c",
      "core.fsmonitor=false",
      "-c",
      "core.hooksPath=/dev/null",
      "-c",
      "log.showSignature=false",
      "-c",
      "diff.submodule=short",
      "-c",
      "gpg.program=/dev/null",
      "-c",
      "gpg.ssh.program=/dev/null",
      "-c",
      "gpg.x509.program=/dev/null",
      "-c",
      "help.autocorrect=0",
      "-c",
      "fetch.bundleURI=",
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
      "-c",
      "log.showSignature=false",
      "-c",
      "diff.submodule=short",
      "-c",
      "gpg.program=/dev/null",
      "-c",
      "gpg.ssh.program=/dev/null",
      "-c",
      "gpg.x509.program=/dev/null",
      "-c",
      "help.autocorrect=0",
      "-c",
      "fetch.bundleURI=",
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
      ["branch", "feature/x"],
      ["branch", "-D", "feature/x"],
      ["stash", "push"],
      ["stash", "pop", "stash@{0}"],
      ["stash", "apply", "stash@{0}"],
      ["stash", "drop", "stash@{0}"],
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

// The exact arguments of the server's reads (server.ts) in a repository whose
// own settings name a program: for checking signatures (the history, a signed
// commit, the stash list, the branch list sorted by signature, a commit shown
// in the repository's own format), and as the diff program of a repository
// inside it.
describe("hardened git reads in a repository that names a program", () => {
  let hostile: HostileGitRepo;

  beforeAll(() => {
    if (!GIT_AVAILABLE) return;
    hostile = makeHostileGitRepo();
  });

  afterAll(() => hostile?.remove());

  const READS: [string, string[], string][] = [
    [
      "the history",
      ["log", "--max-count=50", "--format=%h|%H|%s|%an|%aI", "--graph", "--"],
      "|first|",
    ],
    ["a signed commit's diff", ["show", "--format=", "--color=never", "other"], "+one"],
    ["the stash list", ["stash", "list", "--format=%gd%x09%s"], "stash@{0}\t"],
    ["the branch list", ["branch", "-a", "--format=%(refname:short)"], "main\n"],
    ["a changed inner repository", ["diff", "--color=never"], "+Subproject commit"],
    [
      "a commit that changed an inner repository",
      ["show", "--format=", "--color=never", "main"],
      "+Subproject commit",
    ],
    ["a file's path that is a submodule", ["show", "linked:lib", "--"], "first"],
  ];
  for (const [name, args, expected] of READS) {
    test.skipIf(!GIT_AVAILABLE)(`${name}: the repository's program is not started`, () => {
      // As it is, git does start it: the repository really asks for it.
      expect(hostile.probe(args).started).toBe(true);
      const { argv, env } = hardenGitInvocation(args);
      const res = hostile.probe(argv, env);
      expect(res.started).toBe(false);
      expect(res.code).toBe(0);
      expect(res.output).toContain(expected);
    });
  }
});

// The same reads in a repository that was cloned only in part: git fetches a
// missing object in the middle of a read, with the program that the
// repository's own settings name. A commit is named in both ways: alone, and
// with git's mark that it must be a commit; a range in its two spellings.
describe("hardened git reads in a repository that was cloned only in part", () => {
  let partial: PartialGitRepo;

  beforeAll(() => {
    if (!GIT_AVAILABLE) return;
    partial = makePartialGitRepo();
  });

  afterAll(() => partial?.remove());

  const SHOW = ["show", "--format=", "--color=never"];
  const FILES = ["diff-tree", "--no-commit-id", "--name-status", "-r", "--root"];
  const HISTORY = ["log", "--max-count=50", "--format=%h|%H|%s|%an|%aI", "--graph", "--"];
  const FULL_ID = "1234567890".repeat(4);
  const NEEDS_A_MISSING_OBJECT: [string, string[]][] = [
    ["the diff", ["diff", "--color=never"]],
    ["the diff of a file", ["diff", "--color=never", "--", ":(literal)a.txt"]],
    ["the summary of the diff", ["diff", "--stat"]],
    ["a commit's diff", [...SHOW, "main"]],
    ["a commit's diff (^{commit})", [...SHOW, "main^{commit}"]],
    ["a file at a commit", ["show", "main~1:a.txt", "--"]],
    ["a file at a commit (^{commit})", ["show", "main~1^{commit}:a.txt", "--"]],
    ["the staged file", ["show", ":0:a.txt", "--"]],
    ["the files of a commit", [...FILES, "other"]],
    ["the files of a commit (^{commit})", [...FILES, "other^{commit}"]],
    ["the files of a range (^1..)", [...FILES, "other^1..other"]],
    ["the files of a range (^-1)", [...FILES, "other^-1"]],
    ["the files of an unknown commit", [...FILES, FULL_ID]],
    ["a commit compared with itself", [...FILES, `${FULL_ID}..${FULL_ID}`]],
    [
      "a commit compared with itself (^{commit})",
      [...FILES, `${FULL_ID}^{commit}..${FULL_ID}^{commit}`],
    ],
    ["the history of a file", [...HISTORY.slice(0, -1), "other", "--", "sub/b.txt"]],
  ];
  const GIT_FAILURE = /^(?:fatal|error): ./m;
  for (const kind of GIT_KINDS) {
    for (const [name, args] of NEEDS_A_MISSING_OBJECT) {
      test.skipIf(!GIT_AVAILABLE)(`${name}: nothing is fetched, and the read fails (${kind})`, () => {
        // As it is, git does fetch: the repository really asks for it.
        expect(partial.probe(args).started).toBe(true);
        const { argv, env } = hardenGitInvocation(args);
        const git = partial.gitEnv(kind);
        const res = partial.probe(argv, { ...env, ...git });
        expect(res.started).toBe(false);
        expect(res.code).toBe(128);
        expect(res.output).toBe("");
        expect(res.stderr).toMatch(GIT_FAILURE);
        const says = partial.saysNotHere(kind, args);
        expect(gitObjectNotHere(res.stderr)).toBe(says);
        // Also where git knows only one of the two variables. Its refusal of
        // the protocol is always said.
        for (const [name, notHere] of [
          ["GIT_NO_LAZY_FETCH", says],
          ["GIT_ALLOW_PROTOCOL", true],
        ] as const) {
          const alone = partial.probe(argv, { [name]: env[name]!, ...git });
          expect({ name, code: alone.code, output: alone.output, started: alone.started }).toEqual({
            name,
            code: 128,
            output: "",
            started: false,
          });
          expect(alone.stderr).toMatch(GIT_FAILURE);
          expect({ name, notHere: gitObjectNotHere(alone.stderr) }).toEqual({ name, notHere });
        }
      });
    }
  }

  const NEEDS_NONE: [string, string[], string][] = [
    ["the status", ["status", "--porcelain", "-z", "-uall", "-b"], " M a.txt"],
    ["the history", HISTORY, "|second|"],
    ["the stash list", ["stash", "list", "--format=%gd%x09%s"], "stash@{0}\t"],
    ["the branch list", ["branch", "-a", "--format=%(refname:short)"], "other\n"],
    [
      "the top folder",
      [
        "rev-parse",
        "--is-inside-work-tree",
        "--show-toplevel",
        "--show-prefix",
        "--absolute-git-dir",
      ],
      "true\n",
    ],
    ["the tracked files", ["ls-files", "-z", "--", "a.txt"], "a.txt"],
    ["the files of a commit", [...FILES, "main"], "M\ta.txt"],
    ["a file at a commit", ["show", "main:sub/b.txt", "--"], "b one"],
  ];
  for (const kind of GIT_KINDS) {
    for (const [name, args, expected] of NEEDS_NONE) {
      test.skipIf(!GIT_AVAILABLE)(`${name}: answers as before (${kind})`, () => {
        const plain = partial.probe(args);
        const { argv, env } = hardenGitInvocation(args);
        const res = partial.probe(argv, { ...env, ...partial.gitEnv(kind) });
        expect(res).toEqual({ code: 0, output: plain.output, stderr: "", started: false });
        expect(res.output).toContain(expected);
      });
    }
  }

  test.skipIf(!GIT_AVAILABLE)("a file that a commit does not hold is not taken for a missing object", () => {
    const { argv, env } = hardenGitInvocation(["show", "main:gone.txt", "--"]);
    const res = partial.probe(argv, env);
    expect(res.code).toBe(128);
    expect(gitObjectNotHere(res.stderr)).toBe(false);
  });

  test.skipIf(!GIT_AVAILABLE)("a call that writes can still fetch", () => {
    const { argv, env } = hardenGitInvocation(["restore", "--worktree", "--", "a.txt"]);
    expect(partial.probe(argv, env).started).toBe(true);
  });

  // git runs "git remote-<name>" for a protocol it does not know, and a
  // repository can give such a name a meaning with an alias. A git that does
  // not know GIT_NO_LAZY_FETCH must not be led there by the one name allowed.
  test.skipIf(!GIT_AVAILABLE)("no repository can give the one allowed protocol a meaning", () => {
    const { argv, env } = hardenGitInvocation(["show", "main~1:a.txt", "--"]);
    const allowed = env.GIT_ALLOW_PROTOCOL!;
    partial.git("config", "remote.origin.vcs", "none");
    partial.git("config", "alias.remote-none", `!${partial.program}`);
    try {
      expect(partial.probe(argv, { GIT_ALLOW_PROTOCOL: "none" }).started).toBe(true);
      expect(() =>
        partial.git("config", `alias.remote-${allowed}`, `!${partial.program}`),
      ).toThrow("invalid key");
      partial.git("config", "remote.origin.vcs", allowed);
      expect(partial.probe(argv, { GIT_ALLOW_PROTOCOL: allowed }).started).toBe(false);
    } finally {
      partial.git("config", "--unset", "remote.origin.vcs");
    }
  });

  // It stands in for a newer git only where git gets the variable.
  test.skipIf(!GIT_AVAILABLE)("the git that says it less often changes nothing without GIT_NO_LAZY_FETCH", () => {
    for (const [name, args] of NEEDS_A_MISSING_OBJECT) {
      const { argv, env } = hardenGitInvocation(args);
      const { GIT_NO_LAZY_FETCH, ...older } = env;
      const [own, less] = GIT_KINDS.map((kind) =>
        partial.probe(argv, { ...older, ...partial.gitEnv(kind) }),
      );
      expect({ name, ...less! }).toEqual({ name, ...own! });
      expect(own!.stderr).toContain("' not allowed");
    }
  });

  // Without GIT_NO_LAZY_FETCH, as on a git that does not know it, git starts
  // its own "git fetch". It must not get as far as a program or an address.
  for (const [name, args] of NEEDS_A_MISSING_OBJECT) {
    test.skipIf(!GIT_AVAILABLE)(`${name}: an older git starts nothing and calls no address either`, () => {
      const { argv, env } = hardenGitInvocation(args);
      const { GIT_NO_LAZY_FETCH, ...older } = env;
      expect(GIT_NO_LAZY_FETCH).toBe("1");
      const allowed = env.GIT_ALLOW_PROTOCOL!;
      // git corrects the name of a command that is not there to a similar one.
      const corrected = {
        "remote.origin.vcs": allowed,
        "help.autocorrect": "-1",
        [`alias.remote-${allowed.replace("_", "-")}`]: `!${partial.program}`,
      };
      partial.withSettings(corrected, () => {
        expect(partial.probe(args, older).started).toBe(true);
        const res = partial.probe(argv, older);
        expect({ code: res.code, output: res.output, started: res.started }).toEqual({
          code: 128,
          output: "",
          started: false,
        });
      });
      // git asks this address before it asks the remote.
      partial.withSettings({ "fetch.bundleURI": "https://bundle.invalid/x" }, () => {
        const traced = { ...older, GIT_TRACE: "1" };
        expect(partial.probe(args, traced).stderr).toContain("bundle.invalid");
        const { stderr } = partial.probe(argv, traced);
        expect(stderr).toContain("built-in: git fetch");
        expect(stderr).not.toContain("bundle");
      });
    });
  }
});

describe("gitObjectNotHere", () => {
  const WARNING = "warning: lazy fetching disabled; some objects may not be available";
  const TRANSPORT = "fatal: transport 'file' not allowed";

  test("is git's warning before its first failure, or its refusal of the protocol as the first", () => {
    for (const stderr of [
      `${WARNING}\nfatal: bad object main:a.txt\n`,
      `warning: odd\n${WARNING}\nerror: odd\nfatal: unable to read tree 1\n`,
      `${TRANSPORT}\n${TRANSPORT}\nfatal: unable to read 1\n`,
    ]) {
      expect({ stderr, notHere: gitObjectNotHere(stderr) }).toEqual({ stderr, notHere: true });
    }
  });

  test("is not met by the same words in the name of a file", () => {
    for (const text of [WARNING, TRANSPORT]) {
      for (const end of ["\n", "\r\n", "\r", "\u2028", "\u2029"]) {
        for (const stderr of [
          `fatal: bad revision 'main:x${end}${text}'\n`,
          `fatal: bad revision 'main:x${end}${text}${end}y'\n`,
          `error: cannot read 'x${end}${text}${end}y'\nfatal: odd\n`,
        ]) {
          expect({ stderr, notHere: gitObjectNotHere(stderr) }).toEqual({ stderr, notHere: false });
        }
      }
    }
    for (const stderr of ["", undefined, `fatal: ${WARNING}\n`, `${TRANSPORT}, x\n`]) {
      expect({ stderr, notHere: gitObjectNotHere(stderr) }).toEqual({ stderr, notHere: false });
    }
  });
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

// One decision for the status route's rootInGrant and root, and for where
// the panel's path calls start. `run` stands in for git (or the root
// helper): it gets the folder below the root and the rev-parse arguments.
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
  const FOUR =
    "rev-parse --is-inside-work-tree --show-toplevel --show-prefix --absolute-git-dir";
  const TOP = "rev-parse --show-toplevel";
  const four = (inside: string, top: string, prefix: string, gitDir: string) => ({
    ok: true,
    output: `${inside}\n${top}\n${prefix}\n${gitDir}\n`,
  });
  const asked = { root: "/r", reldir: "repo/sub" };

  test("moves to the top folder by the prefix and confirms the same git directory there", async () => {
    const { run, calls } = runner({
      [`repo/sub|${FOUR}`]: four("true", "/r/repo", "sub/", "/r/repo/.git"),
      [`repo|${FOUR}`]: four("true", "/r/repo", "", "/r/repo/.git"),
    });
    const d = await decideGitTop(asked, run);
    expect(d).toEqual({
      top: "/r/repo",
      fromTop: true,
      start: { root: "/r", reldir: "repo" },
    });
    expect(gitStatusRoot(d)).toBe("/r/repo");
    expect(calls).toEqual([`repo/sub|${FOUR}`, `repo|${FOUR}`]);
  });

  test("makes no second call when the asked folder is the top folder", async () => {
    const { run, calls } = runner({
      [`repo|${FOUR}`]: four("true", "/r/repo", "", "/r/repo/.git"),
    });
    const d = await decideGitTop({ root: "/r", reldir: "repo" }, run);
    expect(d.fromTop).toBe(true);
    expect(d.start).toEqual({ root: "/r", reldir: "repo" });
    expect(calls).toEqual([`repo|${FOUR}`]);
  });

  // A granted root kept as it is spelled, with a symbolic link in it (a home
  // folder under a linked /home): git prints the real path, which never
  // starts with the root's spelling.
  test("a root spelled through a link, with the panel in the top folder, starts there after one call", async () => {
    const linked = { root: "/home/u", reldir: "repo" };
    const { run, calls } = runner({
      [`repo|${FOUR}`]: four("true", "/data/home/u/repo", "", "/data/home/u/repo/.git"),
    });
    const d = await decideGitTop(linked, run);
    expect(d).toEqual({ top: "/data/home/u/repo", fromTop: true, start: linked });
    expect(gitStatusRoot(d)).toBe("/home/u/repo");
    expect(calls).toEqual([`repo|${FOUR}`]);
  });

  test("a root spelled through a link, with the panel in a subfolder, moves to the top folder by the prefix", async () => {
    const linked = { root: "/home/u", reldir: "repo/a/b" };
    const { run, calls } = runner({
      [`repo/a/b|${FOUR}`]: four("true", "/data/home/u/repo", "a/b/", "/data/home/u/repo/.git"),
      [`repo|${FOUR}`]: four("true", "/data/home/u/repo", "", "/data/home/u/repo/.git"),
    });
    const d = await decideGitTop(linked, run);
    expect(d).toEqual({
      top: "/data/home/u/repo",
      fromTop: true,
      start: { root: "/home/u", reldir: "repo" },
    });
    // The status answers the top folder as the server spells it, so the
    // page, which spells its own folder the same way, joins paths to it.
    expect(gitStatusRoot(d)).toBe("/home/u/repo");
    expect(calls).toEqual([`repo/a/b|${FOUR}`, `repo|${FOUR}`]);
  });

  test("the granted root that is itself the top folder: the status root is the granted root", async () => {
    const atRoot = { root: "/home/u/", reldir: "a" };
    const { run } = runner({
      [`a|${FOUR}`]: four("true", "/data/u", "a/", "/data/u/.git"),
      [`|${FOUR}`]: four("true", "/data/u", "", "/data/u/.git"),
    });
    const d = await decideGitTop(atRoot, run);
    expect(d.start).toEqual({ root: "/home/u/", reldir: "" });
    expect(gitStatusRoot(d)).toBe("/home/u");
  });

  test("refuses when the asked folder is not inside the work tree git names (first line false)", async () => {
    // core.worktree pointing elsewhere: git answers false, that other
    // folder, an empty prefix and its git directory, with exit code 0.
    const { run, calls } = runner({
      [`repo/sub|${FOUR}`]: four("false", "/elsewhere", "", "/r/repo/sub/.git"),
    });
    const d = await decideGitTop(asked, run);
    expect(d).toEqual({ top: "/elsewhere", fromTop: false, start: null });
    expect(gitStatusRoot(d)).toBe("/elsewhere");
    expect(calls).toEqual([`repo/sub|${FOUR}`]);
  });

  test("refuses a prefix that is not the end of the asked folder: the top folder lies above the granted root", async () => {
    for (const [reldir, prefix] of [
      ["repo/sub", "other/"],
      ["repo/sub", "repo/sub/x/"],
      ["repo/xsub", "sub/"],
      ["", "g/"],
    ]) {
      const { run, calls } = runner({
        [`${reldir}|${FOUR}`]: four("true", "/top", prefix!, "/top/.git"),
      });
      const d = await decideGitTop({ root: "/r/g", reldir: reldir! }, run);
      expect(d).toEqual({ top: "/top", fromTop: false, start: null });
      expect(calls).toHaveLength(1);
    }
  });

  test("refuses a prefix with .., ., an empty segment or no trailing slash", async () => {
    for (const prefix of ["../", "./", "sub//", "a//sub/", "/sub/", "sub", "a/../sub/", "../sub/"]) {
      const { run } = runner({
        [`repo/sub|${FOUR}`]: four("true", "/r/repo", prefix, "/r/repo/.git"),
        [`repo|${FOUR}`]: four("true", "/r/repo", "", "/r/repo/.git"),
        [`|${FOUR}`]: four("true", "/r", "", "/r/repo/.git"),
      });
      const d = await decideGitTop(asked, run);
      expect(d.start).toBeNull();
      expect(d.fromTop).toBe(false);
    }
  });

  test("refuses on an answer that is not exactly four clean lines", async () => {
    for (const output of [
      "true\n/r/repo\nsub/\n",
      "true\n/r/repo\nsub/\n/r/repo/.git",
      "true\n/r/repo\nsub/\n/r/repo/.git\nextra\n",
      "yes\n/r/repo\nsub/\n/r/repo/.git\n",
      "true\nrepo\nsub/\n/r/repo/.git\n",
      "true\n/r/repo\nsub/\nrelative/.git\n",
      "true\n/r/repo\r\nsub/\n/r/repo/.git\n",
      "true\n/r/repo\nsub/\n/r/repo/.git\r\n",
      "true\n/r/repo\nsub/\0\n/r/repo/.git\n",
    ]) {
      const { run } = runner({
        [`repo/sub|${FOUR}`]: { ok: true, output },
        [`repo|${FOUR}`]: four("true", "/r/repo", "", "/r/repo/.git"),
      });
      const d = await decideGitTop(asked, run);
      expect(d.fromTop).toBe(false);
      expect(d.start).toBeNull();
    }
  });

  test("refuses when the confirming call does not answer the same repository's top folder", async () => {
    const first = four("true", "/r/repo", "sub/", "/r/repo/.git");
    for (const again of [
      four("true", "/r/repo", "", "/r/.git"), // another git directory
      four("true", "/r", "repo/", "/r/repo/.git"), // a non-empty prefix
      four("false", "/r/repo", "", "/r/repo/.git"), // not inside a work tree
      { ok: true, output: "true\n/r/repo\n\n" }, // not four lines
      { ok: false, output: "", code: 128 }, // the call failed
    ]) {
      const { run } = runner({
        [`repo/sub|${FOUR}`]: first,
        [`repo|${FOUR}`]: again,
      });
      expect(await decideGitTop(asked, run)).toEqual({
        top: "/r/repo",
        fromTop: false,
        start: null,
      });
    }
    const throwing = async (at: { reldir: string }) => {
      if (at.reldir === "repo/sub") return first;
      throw new Error("helper away");
    };
    const d = await decideGitTop(asked, throwing);
    expect(d.fromTop).toBe(false);
    expect(d.start).toBeNull();
  });

  test("refuses when the confirming call names another top folder with the same git directory", async () => {
    // Two work trees that share one git directory (a hand-made .git file in
    // a second folder) would pass the same-git-directory check alone.
    const { run } = runner({
      [`b/sub|${FOUR}`]: four("true", "/g/b", "sub/", "/g/b/.git"),
      [`b|${FOUR}`]: four("true", "/g/a", "", "/g/b/.git"),
    });
    expect(await decideGitTop({ root: "/g", reldir: "b/sub" }, run)).toEqual({
      top: "/g/b",
      fromTop: false,
      start: null,
    });
  });

  test("a top folder above the granted root refuses, also with the panel at the granted root itself", async () => {
    const atRoot = { root: "/r/g", reldir: "" };
    const current = runner({
      [`|${FOUR}`]: four("true", "/r", "g/", "/r/.git"),
    });
    expect(await decideGitTop(atRoot, current.run)).toEqual({
      top: "/r",
      fromTop: false,
      start: null,
    });
    const older = runner({ [`|${TOP}`]: { ok: true, output: "/r\n" } });
    expect(await decideGitTop(atRoot, older.run)).toEqual({
      top: "/r",
      fromTop: false,
      start: null,
    });
    // The granted root that is itself the top folder starts there.
    const own = runner({
      [`|${FOUR}`]: four("true", "/r/g", "", "/r/g/.git"),
    });
    expect((await decideGitTop(atRoot, own.run)).start).toEqual(atRoot);
  });

  test("when neither form names a top folder (not a repository), the call starts where it was asked", async () => {
    // git answers no top folder at all (not a repository, inside a .git
    // folder, a bare or broken one): git started in the asked folder gives
    // its own answer.
    const calls: string[][] = [];
    const none = async (_at: unknown, args: string[]) => {
      calls.push(args);
      return {
        ok: false,
        output: "",
        code: 128,
        stderr: "fatal: not a git repository (or any of the parent directories): .git\n",
      };
    };
    const d = await decideGitTop(asked, none);
    expect(d).toEqual({ top: null, fromTop: false, start: asked });
    expect(gitStatusRoot(d)).toBeNull();
    expect(calls).toEqual([FOUR.split(" "), TOP.split(" ")]);
    const throwing = async () => {
      throw new Error("helper away");
    };
    expect(await decideGitTop(asked, throwing)).toEqual({
      top: null,
      fromTop: false,
      start: null,
      cannotTell: true,
    });
  });

  // An older root helper (or a very old git) refuses the four-line form and
  // answers the one-flag form every helper version allows. That answer is
  // compared with the root as spelled.
  test("an older root helper with the panel in a subfolder: the top folder is known, so the calls are refused", async () => {
    // The review's layout: changed a.txt at the top and sub/a.txt, panel in
    // sub. Started in sub, git would read the status path a.txt as sub/a.txt.
    const { run, calls } = runner({
      [`repo/sub|${TOP}`]: { ok: true, output: "/r/repo\n" },
    });
    expect(await decideGitTop(asked, run)).toEqual({
      top: "/r/repo",
      fromTop: false,
      start: null,
    });
    expect(calls).toEqual([`repo/sub|${FOUR}`, `repo/sub|${TOP}`]);
  });

  test("an older root helper with the panel in the top folder starts there after exactly two calls", async () => {
    const atTop = { root: "/r", reldir: "repo" };
    const { run, calls } = runner({
      [`repo|${TOP}`]: { ok: true, output: "/r/repo\n" },
    });
    expect(await decideGitTop(atTop, run)).toEqual({
      top: "/r/repo",
      fromTop: true,
      start: atTop,
    });
    expect(calls).toEqual([`repo|${FOUR}`, `repo|${TOP}`]);
  });

  test("an older root helper's answer that is not one clean line naming the asked folder is refused", async () => {
    const atTop = { root: "/r", reldir: "repo" };
    for (const output of [
      "/r/repo",
      "/r/repo\n\n",
      "/r/repo\r\n",
      "/r/repo\nextra\n",
      "repo\n",
      "/r/x/../repo\n",
      "/r\n",
      "/elsewhere\n",
    ]) {
      const { run } = runner({ [`repo|${TOP}`]: { ok: true, output } });
      const d = await decideGitTop(atTop, run);
      expect(d.fromTop).toBe(false);
      expect(d.start).toBeNull();
    }
  });
});

// The last call that decides whether the panel's path calls may start in the
// asked folder must be git's own answer that there is no work tree (exit
// 128, git's failure exit for rev-parse: a plain folder, inside a .git
// folder, a bare repository). A busy root helper (429), a call killed at its
// time limit (signal exits 143 and 137), a refusal by the root helper itself
// (71, sudo 1) or a thrown error cannot tell: the decision refuses instead of
// starting git in a subfolder with a path meant from the top folder.
describe("decideGitTop when git cannot tell", () => {
  type Answer = { ok: boolean; output: string; code?: number };
  const FOUR_ARGS = [
    "rev-parse",
    "--is-inside-work-tree",
    "--show-toplevel",
    "--show-prefix",
    "--absolute-git-dir",
  ];
  const TOP_ARGS = ["rev-parse", "--show-toplevel"];
  const asked = { root: "/r", reldir: "repo/sub" };
  const CANNOT_TELL = {
    top: null,
    fromTop: false,
    start: null,
    cannotTell: true as const,
  };
  function answers(four: Answer | Error, top: Answer | Error) {
    const calls: string[][] = [];
    const run = async (_at: unknown, args: string[]) => {
      calls.push(args);
      const a = args.length === FOUR_ARGS.length ? four : top;
      if (a instanceof Error) throw a;
      return a;
    };
    return { run, calls };
  }
  const failed = (code: number) => ({
    ok: false,
    output: "",
    code,
    // git's own words with its 128 (what a plain folder answers).
    ...(code === 128
      ? { stderr: "fatal: not a git repository (or any of the parent directories): .git\n" }
      : {}),
  });

  test("a root helper that is busy on both calls refuses", async () => {
    const { run, calls } = answers(failed(429), failed(429));
    const d = await decideGitTop(asked, run);
    expect(d).toEqual(CANNOT_TELL);
    expect(gitStatusRoot(d)).toBeNull();
    expect(calls).toEqual([FOUR_ARGS, TOP_ARGS]);
  });

  test("a call killed at its time limit refuses", async () => {
    for (const code of [143, 137]) {
      const { run } = answers(failed(code), failed(code));
      expect(await decideGitTop(asked, run)).toEqual(CANNOT_TELL);
    }
    // git said "no work tree" first, then the deciding call was killed.
    const { run } = answers(failed(128), failed(143));
    expect(await decideGitTop(asked, run)).toEqual(CANNOT_TELL);
  });

  test("a thrown error on the deciding call refuses", async () => {
    const away = new Error("helper away");
    expect(await decideGitTop(asked, answers(away, away).run)).toEqual(CANNOT_TELL);
    expect(await decideGitTop(asked, answers(failed(128), away).run)).toEqual(
      CANNOT_TELL,
    );
  });

  test("a refusal by the root helper itself on the one-flag form refuses", async () => {
    for (const code of [71, 2, 1, 127]) {
      const { run } = answers(failed(71), failed(code));
      expect(await decideGitTop(asked, run)).toEqual(CANNOT_TELL);
    }
    // An answer without an exit code cannot tell either.
    const { run } = answers(failed(71), { ok: false, output: "" });
    expect(await decideGitTop(asked, run)).toEqual(CANNOT_TELL);
  });

  test("git's own \"not a repository\" exit starts in the asked folder", async () => {
    const { run, calls } = answers(failed(128), failed(128));
    const d = await decideGitTop(asked, run);
    expect(d).toEqual({ top: null, fromTop: false, start: asked });
    expect(gitStatusRoot(d)).toBeNull();
    expect(calls).toEqual([FOUR_ARGS, TOP_ARGS]);
    // The four-line form refused by an older root helper, then git's own
    // answer on the one-flag form: the same.
    expect((await decideGitTop(asked, answers(failed(71), failed(128)).run)).start).toEqual(
      asked,
    );
  });

  // The confirming call (the four-line form at the top folder) decides the
  // move: the same rule applies there.
  function confirming(again: Answer | Error) {
    const first = {
      ok: true,
      output: "true\n/r/repo\nsub/\n/r/repo/.git\n",
      code: 0,
    };
    return async (at: { reldir: string }, _args: string[]) => {
      if (at.reldir === "repo/sub") return first;
      if (again instanceof Error) throw again;
      return again;
    };
  }

  test("a confirming call that is busy, killed, refused by the helper, without a code or thrown cannot tell", async () => {
    for (const again of [
      failed(429),
      failed(143),
      failed(137),
      failed(71),
      failed(1),
      { ok: false, output: "" },
      new Error("helper away"),
    ]) {
      expect(await decideGitTop(asked, confirming(again))).toEqual(CANNOT_TELL);
    }
  });

  test("a confirming call that git itself fails with 128 stays the known refusal", async () => {
    expect(await decideGitTop(asked, confirming(failed(128)))).toEqual({
      top: "/r/repo",
      fromTop: false,
      start: null,
    });
  });

  test("busy on the four-line form and a clean one-flag answer behaves as with an older root helper", async () => {
    const atTop = { root: "/r", reldir: "repo" };
    const top = { ok: true, output: "/r/repo\n", code: 0 };
    const here = answers(failed(429), top);
    expect(await decideGitTop(atTop, here.run)).toEqual({
      top: "/r/repo",
      fromTop: true,
      start: atTop,
    });
    expect(here.calls).toEqual([FOUR_ARGS, TOP_ARGS]);
    // From a subfolder the known top folder cannot be confirmed: the
    // existing refusal, not "cannot tell".
    const below = answers(failed(429), top);
    expect(await decideGitTop(asked, below.run)).toEqual({
      top: "/r/repo",
      fromTop: false,
      start: null,
    });
  });
});

// Review of tree K, item 1: git answers 128 for every fatal error, so "start
// in the asked folder" needs git's own message that there is no work tree:
// the first line of its error output that is not a warning or a hint, whole.
describe("decideGitTop needs git's own words with its 128", () => {
  const asked = { root: "/r", reldir: "repo/sub" };
  const CANNOT_TELL = {
    top: null,
    fromTop: false,
    start: null,
    cannotTell: true as const,
  };
  // The four-line form and the one-flag form both answer with this failure.
  const both = (stderr: string | undefined) => async () => ({
    ok: false,
    output: "",
    code: 128,
    ...(stderr === undefined ? {} : { stderr }),
  });

  test("128 with a configuration error cannot tell", async () => {
    for (const stderr of [
      "fatal: bad config line 6 in file .git/config\n",
      "fatal: detected dubious ownership in repository at '/r/repo'\n",
      "fatal: Unable to create '/r/repo/.git/index.lock': File exists.\n",
      "",
      undefined,
    ]) {
      expect(await decideGitTop(asked, both(stderr))).toEqual(CANNOT_TELL);
    }
  });

  test("128 with git's own 'not a repository' or 'must be run in a work tree' starts in the asked folder", async () => {
    for (const stderr of [
      "fatal: not a git repository (or any of the parent directories): .git\n",
      "fatal: this operation must be run in a work tree\n",
      // another line before it: the message still starts its own line
      "warning: something else first\nfatal: not a git repository (or any of the parent directories): .git\n",
    ]) {
      expect(await decideGitTop(asked, both(stderr))).toEqual({
        top: null,
        fromTop: false,
        start: asked,
      });
    }
  });

  test("the words in the middle of a line or inside a path do not count", async () => {
    for (const stderr of [
      "error: fatal: not a git repository\n",
      " fatal: not a git repository\n",
      "fatal: detected dubious ownership in repository at '/srv/fatal: not a git repository'\n",
      "fatal: bad config line 1 in file /r/fatal: this operation must be run in a work tree/config\n",
      "fatal: Not a git repository\n",
    ]) {
      expect(await decideGitTop(asked, both(stderr))).toEqual(CANNOT_TELL);
    }
  });

  test("gitNoWorkTreeMessage reads git's message only at the start of a line", () => {
    expect(
      gitNoWorkTreeMessage(
        "fatal: not a git repository (or any of the parent directories): .git\n",
      ),
    ).toBe("not_a_repository");
    expect(
      gitNoWorkTreeMessage("fatal: this operation must be run in a work tree\n"),
    ).toBe("no_work_tree");
    expect(
      gitNoWorkTreeMessage(
        "fatal: detected dubious ownership in repository at '/x/not a git repository'\n",
      ),
    ).toBeNull();
    expect(
      gitNoWorkTreeMessage("fatal: unsafe 'fatal: not a git repository'\n"),
    ).toBeNull();
    expect(gitNoWorkTreeMessage("")).toBeNull();
    expect(gitNoWorkTreeMessage(undefined)).toBeNull();
    expect(gitNoWorkTreeMessage(128)).toBeNull();
  });

  // A folder name can hold a line break, and git prints such names inside
  // other fatal messages, so git's words can start a line there too. Only the
  // first line that is not a warning or a hint decides, as a whole line.
  test("gitNoWorkTreeMessage: only the first line that is not a warning or a hint, letter for letter", () => {
    const NOT_A_REPO =
      "fatal: not a git repository (or any of the parent directories): .git";
    // a crafted folder name inside the unsafe-repository message, which ends
    // with the name
    expect(
      gitNoWorkTreeMessage(
        "fatal: detected dubious ownership in repository at '/srv/x\n" +
          NOT_A_REPO +
          "'\nTo add an exception for this directory, call:\n\n" +
          "\tgit config --global --add safe.directory /srv/x\n" +
          NOT_A_REPO +
          "\n",
      ),
    ).toBeNull();
    // a crafted name inside a message that goes on after it
    expect(
      gitNoWorkTreeMessage(
        "fatal: unable to access '/srv/x\nfatal: not a git repository/.git/config': Permission denied\n",
      ),
    ).toBeNull();
    // the words only at the start of the first line are not the whole line
    expect(
      gitNoWorkTreeMessage("fatal: not a git repository: '/srv/x/.git'\n"),
    ).toBeNull();
    expect(
      gitNoWorkTreeMessage("fatal: this operation must be run in a work tree, really\n"),
    ).toBeNull();
    // another line that is not a warning or a hint comes first
    expect(gitNoWorkTreeMessage("error: something\n" + NOT_A_REPO + "\n")).toBeNull();
    // warnings, hints and empty lines before it are passed over
    expect(
      gitNoWorkTreeMessage(
        "warning: unable to access '/h/.config/git/config': Permission denied\n\nhint: a hint\n" +
          NOT_A_REPO +
          "\n",
      ),
    ).toBe("not_a_repository");
    // git's other whole line for a plain folder (the search stopped at a mount point)
    expect(
      gitNoWorkTreeMessage(
        "fatal: not a git repository (or any parent up to mount point /mnt)\n" +
          "Stopping at filesystem boundary (GIT_DISCOVERY_ACROSS_FILESYSTEM not set).\n",
      ),
    ).toBe("not_a_repository");
    expect(gitNoWorkTreeMessage(NOT_A_REPO + "\r\n")).toBe("not_a_repository");
  });

  test("a crafted folder name in another fatal message cannot make the decision start in the asked folder", async () => {
    const stderr =
      "fatal: detected dubious ownership in repository at '/r/repo/x\n" +
      "fatal: not a git repository (or any of the parent directories): .git'\n" +
      "To add an exception for this directory, call:\n\n" +
      "\tgit config --global --add safe.directory /r/repo/x\n" +
      "fatal: not a git repository (or any of the parent directories): .git\n";
    expect(await decideGitTop(asked, both(stderr))).toEqual(CANNOT_TELL);
  });
});

describe("git's statement that a path lies inside a submodule", () => {
  // git 2.43, LC_ALL=C: git check-ignore -q -- <path> with a submodule above
  // the path (exit 128).
  const line = "fatal: Pathspec '/home/svc/dots/.deckterm' is in submodule 'dots'";

  test("git's own line is read, also after warnings and hints", () => {
    expect(gitPathInSubmoduleMessage(line + "\n")).toBe(true);
    expect(
      gitPathInSubmoduleMessage("warning: something\nhint: more\n" + line + "\n"),
    ).toBe(true);
  });

  test("another fatal error, the words inside another line, or no text is not that statement", () => {
    for (const stderr of [
      "fatal: bad config line 9 in file .git/config\n",
      "fatal: index file corrupt\n",
      "fatal: cannot open 'x is in submodule 'y''\n",
      "fatal: not a git repository (or any of the parent directories): .git\n",
      "fatal: bad config\n" + line + "\n",
      "",
      undefined,
      128,
    ]) {
      expect(gitPathInSubmoduleMessage(stderr)).toBe(false);
    }
  });
});
