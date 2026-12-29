import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { join } from "node:path";
import { gitObjectNotHere } from "./git-readonly";
import {
  GIT_KINDS,
  makeHostileGitRepo,
  makePartialGitRepo,
  type HostileGitRepo,
  type PartialGitRepo,
} from "./test-support/hostile-git-repo";

/**
 * B4-S2 broker git/search SCHEMA tests. These exercise the broker's pure argv
 * REBUILD logic (`build_git_argv` / `build_search_argv`) directly — no root, no
 * installed broker — by importing the broker script via a Python SourceFileLoader
 * and monkeypatching `die` to raise. So the injection-refusal matrix runs in CI
 * (the full end-to-end drop + fd-cwd path stays in the host-only broker-contract
 * suite). The guarantee under test: no caller token reaches git/grep unchecked;
 * every argv is rebuilt from the fixed schema (B4 §3/§4, invariant §8.5).
 */

const BROKER = join(
  import.meta.dir,
  "..",
  "scripts",
  "broker",
  "deckterm-broker",
);

// One python invocation runs the whole matrix and emits JSON: for each case,
// either {ok:true, argv:[...]} or {ok:false, reason:"..."}.
const DRIVER = `
import importlib.machinery, json, sys
b = importlib.machinery.SourceFileLoader('b', ${JSON.stringify(BROKER)}).load_module()
class Refused(Exception):
    pass
b.die = lambda reason, code=71: (_ for _ in ()).throw(Refused(reason))
cases = json.load(sys.stdin)
out = {}
for name, kind, ops in cases:
    try:
        if kind == 'git':
            argv = b.build_git_argv('/usr/bin/git', ops)
        else:
            argv = b.build_search_argv('/usr/bin/grep', ops, {
                'search_secret_excludes': ['.env', '*.pem'],
                'search_exclude_dirs': ['.git', 'node_modules'],
            })
        out[name] = {'ok': True, 'argv': argv, 'reads': b.git_argv_reads(argv)}
    except Refused as e:
        out[name] = {'ok': False, 'reason': str(e)}
    except SystemExit as e:
        out[name] = {'ok': False, 'reason': 'exit:%s' % e}
sys.stdout.write(json.dumps(out))
`;

type Case = [string, "git" | "search", string[]];
type Result = { ok: boolean; argv?: string[]; reads?: boolean; reason?: string };

function runMatrix(cases: Case[]): Record<string, Result> {
  const proc = Bun.spawnSync(["python3", "-c", DRIVER], {
    stdin: Buffer.from(JSON.stringify(cases), "utf8"),
    stdout: "pipe",
    stderr: "pipe",
  });
  const out = new TextDecoder().decode(proc.stdout);
  try {
    return JSON.parse(out) as Record<string, Result>;
  } catch {
    throw new Error(
      `driver failed: ${new TextDecoder().decode(proc.stderr)} :: ${out}`,
    );
  }
}

const ACCEPT: Case[] = [
  ["status", "git", ["status", "--porcelain", "-uall", "-b"]],
  ["status_paths", "git", ["status", "--porcelain", "--", "a.txt"]],
  ["rev_parse", "git", ["rev-parse", "--show-toplevel"]],
  [
    "rev_parse_top_form",
    "git",
    [
      "rev-parse",
      "--is-inside-work-tree",
      "--show-toplevel",
      "--show-prefix",
      "--absolute-git-dir",
    ],
  ],
  ["diff_staged", "git", ["diff", "--staged", "--color=never", "--", "x/y.ts"]],
  ["show_diffroute", "git", ["show", "--format=", "--color=never", "HEAD~1"]],
  ["show_diffroute_path", "git", ["show", "--format=", "--color=never", "HEAD~1", "--", "x/a b.ts"]],
  ["show_file", "git", ["show", "HEAD:a.txt", "--"]],
  ["show_index", "git", ["show", ":0:a.txt", "--"]],
  [
    "diff_tree",
    "git",
    ["diff-tree", "--no-commit-id", "--name-status", "-r", "--root", "abc123"],
  ],
  // The same form with a range. The routes send "<commit>^{commit}^-1" for the
  // files of a merge commit against its first parent, and
  // "<commit>^{commit}..<commit>^{commit}" to tell whether a commit and its own
  // list of files can be read.
  [
    "diff_tree_first_parent",
    "git",
    [
      "diff-tree",
      "--no-commit-id",
      "--name-status",
      "-r",
      "--root",
      `${"a".repeat(40)}^1..${"a".repeat(40)}`,
    ],
  ],
  ["add", "git", ["add", "--", "a.txt", "b/c.ts"]],
  ["restore_staged", "git", ["restore", "--staged", "--", "a.txt"]],
  ["restore_worktree", "git", ["restore", "--worktree", "--", "a.txt"]],
  ["commit", "git", ["commit", "-m", "hello world"]],
  ["commit_amend", "git", ["commit", "--amend", "-m", "m"]],
  ["branch_list", "git", ["branch", "-a", "--format=%(refname:short)"]],
  ["branch_create", "git", ["branch", "feature/x"]],
  ["branch_del", "git", ["branch", "-D", "feature/x"]],
  ["checkout", "git", ["checkout", "main", "--"]],
  ["checkout_b", "git", ["checkout", "-b", "feature/x"]],
  [
    "log",
    "git",
    ["log", "--max-count=50", "--format=%h|%H|%s|%an|%aI", "--graph"],
  ],
  [
    "log_path",
    "git",
    [
      "log",
      "--max-count=50",
      "--format=%h|%H|%s|%an|%aI",
      "--graph",
      "--",
      "a.txt",
    ],
  ],
  ["stash_list", "git", ["stash", "list", "--format=%gd%x09%s"]],
  ["stash_push", "git", ["stash", "push", "--include-untracked", "-m", "wip"]],
  ["stash_pop", "git", ["stash", "pop", "stash@{2}"]],
  ["clean", "git", ["clean", "-f", "--", "junk.txt"]],
  ["search_literal", "search", ["-F", "needle"]],
  ["search_regex", "search", ["-E", "foo.*bar"]],
];

const REFUSE: Case[] = [
  ["config_c", "git", ["-c", "core.pager=sh", "status"]],
  [
    "no_index",
    "git",
    ["diff", "--no-index", "--color=never", "--", "/dev/null", "/etc/passwd"],
  ],
  ["dash_path", "git", ["add", "--", "-rf"]],
  ["magic_pathspec", "git", ["add", "--", ":(top)/etc/x"]],
  ["escape_dotdot", "git", ["add", "--", "../x"]],
  [
    "upload_pack",
    "git",
    ["show", "--format=", "--color=never", "--upload-pack=sh"],
  ],
  ["checkout_dash", "git", ["checkout", "-hax", "--"]],
  [
    "bad_format",
    "git",
    ["log", "--max-count=5", "--format=%x(evil)", "--graph"],
  ],
  ["unknown_sub", "git", ["gc"]],
  // rev-parse takes only its two fixed forms: no missing or extra flag, no
  // operand, no other order. The two forms added earlier are gone.
  [
    "rev_parse_old_two_line",
    "git",
    ["rev-parse", "--show-toplevel", "--absolute-git-dir"],
  ],
  ["rev_parse_old_git_dir", "git", ["rev-parse", "--absolute-git-dir"]],
  [
    "rev_parse_form_missing_flag",
    "git",
    ["rev-parse", "--is-inside-work-tree", "--show-toplevel", "--show-prefix"],
  ],
  [
    "rev_parse_form_extra_flag",
    "git",
    [
      "rev-parse",
      "--is-inside-work-tree",
      "--show-toplevel",
      "--show-prefix",
      "--absolute-git-dir",
      "--git-dir",
    ],
  ],
  [
    "rev_parse_form_reordered",
    "git",
    [
      "rev-parse",
      "--show-toplevel",
      "--is-inside-work-tree",
      "--show-prefix",
      "--absolute-git-dir",
    ],
  ],
  [
    "rev_parse_form_operand",
    "git",
    [
      "rev-parse",
      "--is-inside-work-tree",
      "--show-toplevel",
      "--show-prefix",
      "--absolute-git-dir",
      "HEAD",
    ],
  ],
  ["rev_parse_operand", "git", ["rev-parse", "--absolute-git-dir", "HEAD"]],
  ["rev_parse_operand_top", "git", ["rev-parse", "--show-toplevel", "HEAD"]],
  ["rev_parse_git_path", "git", ["rev-parse", "--git-path", "config"]],
  ["rev_parse_bare", "git", ["rev-parse"]],
  ["exec_flag", "git", ["status", "--porcelain", "--exec=sh"]],
  ["status_no_porcelain", "git", ["status", "-b"]],
  [
    "log_huge_count",
    "git",
    ["log", "--max-count=999999999", "--format=%h|%H|%s|%an|%aI"],
  ],
  ["search_bad_flag", "search", ["-x", "pat"]],
  ["search_extra_arg", "search", ["-F", "a", "b"]],
];

// The fixed options of every git call, and those that only the reads get.
const GIT_BASE = [
  "/usr/bin/git",
  "-c",
  "core.pager=cat",
  "-c",
  "core.fsmonitor=false",
  "-c",
  "core.hooksPath=/dev/null",
  "-c",
  "log.showSignature=false",
  "-c",
  "diff.submodule=short",
];
const GIT_READ_BASE = [
  ...GIT_BASE,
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
];
// The accepted forms above that change something.
const WRITES = new Set([
  "add",
  "restore_staged",
  "restore_worktree",
  "commit",
  "commit_amend",
  "branch_create",
  "branch_del",
  "checkout",
  "checkout_b",
  "stash_push",
  "stash_pop",
  "clean",
]);

describe("broker git/search schema — accepts canonical route argv", () => {
  const res = runMatrix(ACCEPT);
  for (const [name, , ops] of ACCEPT) {
    test(name, () => {
      expect(res[name]?.ok).toBe(true);
      // The rebuilt argv always starts with the tool binary; git carries the
      // fixed hardening -c options, never a caller-supplied -c.
      const argv = res[name]!.argv!;
      if (name.startsWith("search")) {
        expect(argv[0]).toBe("/usr/bin/grep");
        expect(argv).toContain("--exclude-dir=.git");
      } else {
        const fixed = WRITES.has(name) ? GIT_BASE : GIT_READ_BASE;
        expect(argv.slice(0, fixed.length)).toEqual(fixed);
        // The subcommand follows at once, and a caller-supplied -c can never
        // appear (schema rebuilds argv).
        expect(argv[fixed.length]).toBe(ops[0]!);
        expect(argv.slice(fixed.length)).not.toContain("-c");
      }
    });
  }
});

test("broker git schema — a commit keeps the person's own signing program", () => {
  const res = runMatrix([
    ["commit", "git", ["commit", "-m", "m"]],
    ["amend", "git", ["commit", "--amend", "-m", "m"]],
  ]);
  for (const name of ["commit", "amend"]) {
    expect(res[name]?.ok).toBe(true);
    expect(res[name]!.argv!.filter((arg) => arg.startsWith("gpg."))).toEqual([]);
  }
});

describe("broker git/search schema — refuses injection / escape vectors", () => {
  const res = runMatrix(REFUSE);
  for (const [name] of REFUSE) {
    test(name, () => {
      expect(res[name]?.ok).toBe(false);
    });
  }
});

describe("broker git schema — the diff of a commit takes one path at most", () => {
  const SHOW = ["show", "--format=", "--color=never"];
  const refused: Array<[string, string[]]> = [
    ["a second path", [...SHOW, "main", "--", "a.txt", "b.txt"]],
    ["a path without --", [...SHOW, "main", "a.txt"]],
    ["two words without --", [...SHOW, "main", "a.txt", "b.txt"]],
    ["-- without a path", [...SHOW, "main", "--"]],
    ["no revision", [...SHOW, "--", "a.txt"]],
    ["a second revision", [...SHOW, "main", "other", "--", "a.txt"]],
    ["another flag before the revision", [...SHOW, "--stat", "main", "--", "a.txt"]],
    ["another flag after the revision", [...SHOW, "main", "--stat", "--", "a.txt"]],
    ["another flag in the place of --", [...SHOW, "main", "--stat", "a.txt"]],
    ["another flag in the place of --color=never", ["show", "--format=", "--stat", "main", "--", "a.txt"]],
    ["no --color=never", ["show", "--format=", "main", "--", "a.txt"]],
    ["another format", ["show", "--format=%H", "--color=never", "main", "--", "a.txt"]],
    ["a revision with a dash in front", [...SHOW, "--output=x", "--", "a.txt"]],
    ["a revision with a colon", [...SHOW, "main:a.txt", "--", "a.txt"]],
    ["an empty revision", [...SHOW, "", "--", "a.txt"]],
    ["a revision that is too long", [...SHOW, "b".repeat(129), "--", "a.txt"]],
    ["a path with a dash in front", [...SHOW, "main", "--", "-x"]],
    ["a path with a colon in front", [...SHOW, "main", "--", ":(top)a.txt"]],
    ["an absolute path", [...SHOW, "main", "--", "/etc/passwd"]],
    ["a path that leads up", [...SHOW, "main", "--", "x/../../a.txt"]],
    ["the folder itself", [...SHOW, "main", "--", "."]],
    ["an empty path", [...SHOW, "main", "--", ""]],
    ["a path with a zero byte", [...SHOW, "main", "--", "a\0b"]],
  ];
  const res = runMatrix([
    ["whole", "git", [...SHOW, "main"]],
    ["one path", "git", [...SHOW, "main", "--", "x/a b.ts"]],
    ...refused.map(([name, ops]): Case => [name, "git", ops]),
  ]);
  test("both forms are rebuilt with the same options, as reads", () => {
    const built = [...GIT_READ_BASE, ...SHOW, "--no-ext-diff", "--no-textconv", "main"];
    expect(res.whole).toEqual({ ok: true, argv: built, reads: true });
    expect(res["one path"]).toEqual({ ok: true, argv: [...built, "--", "x/a b.ts"], reads: true });
  });
  for (const [name] of refused) {
    test(name + " is refused", () => {
      expect(res[name]?.ok).toBe(false);
    });
  }
});

describe("broker git schema — rev-parse forms are rebuilt as fixed tokens", () => {
  const res = runMatrix([
    ["top", "git", ["rev-parse", "--show-toplevel"]],
    [
      "top_form",
      "git",
      [
        "rev-parse",
        "--is-inside-work-tree",
        "--show-toplevel",
        "--show-prefix",
        "--absolute-git-dir",
      ],
    ],
  ]);
  test("each accepted form reaches git exactly as asked", () => {
    expect(res.top?.argv?.slice(GIT_READ_BASE.length)).toEqual(["rev-parse", "--show-toplevel"]);
    expect(res.top_form?.argv?.slice(GIT_READ_BASE.length)).toEqual([
      "rev-parse",
      "--is-inside-work-tree",
      "--show-toplevel",
      "--show-prefix",
      "--absolute-git-dir",
    ]);
  });
});

// The argument lists the helper builds, run by git (as this account) in a
// repository whose own settings name a program (the cases of
// git-readonly.test.ts).
describe.skipIf(!Bun.which("git"))(
  "broker git schema — a program the repository names is not started",
  () => {
    const READS: Case[] = [
      ["log", "git", ["log", "--max-count=50", "--format=%h|%H|%s|%an|%aI", "--graph", "--"]],
      ["show_signed", "git", ["show", "--format=", "--color=never", "other"]],
      ["stash_list", "git", ["stash", "list", "--format=%gd%x09%s"]],
      ["branch_list", "git", ["branch", "-a", "--format=%(refname:short)"]],
      ["diff_inner", "git", ["diff", "--color=never"]],
      ["show_inner", "git", ["show", "--format=", "--color=never", "main"]],
      ["show_signed_path", "git", ["show", "--format=", "--color=never", "other", "--", "a.txt"]],
      ["show_inner_path", "git", ["show", "--format=", "--color=never", "main", "--", "inner"]],
      ["show_path_submodule", "git", ["show", "linked:lib", "--"]],
    ];
    const res = runMatrix(READS);
    let hostile: HostileGitRepo;

    beforeAll(() => {
      hostile = makeHostileGitRepo();
    });

    afterAll(() => hostile?.remove());

    for (const [name, , args] of READS) {
      test(name, () => {
        expect(hostile.probe(args).started).toBe(true);
        const run = hostile.probe(res[name]!.argv!.slice(1));
        expect(run.started).toBe(false);
        expect(run.code).toBe(0);
        expect(run.output).not.toBe("");
      });
    }
  },
);

// What the helper starts git with, argument list and environment, taken from
// the record it writes for the start: the whole request is worked through, and
// only the steps that need root are replaced (as in broker-child-env.test.ts).
const START_DRIVER = `
import importlib.machinery, json, os, sys
b = importlib.machinery.SourceFileLoader('b', ${JSON.stringify(BROKER)}).load_module()
class Pw:
    pw_name = 'someone'
    pw_uid = os.getuid()
    pw_gid = os.getgid()
    pw_dir = '/nonexistent-home'
    pw_shell = '/bin/bash'
class Started(Exception):
    pass
seen = {}
def record(cfg, session, unit, pw, gid, groups, cwd, argv, env, nofile, extra=None):
    seen.update(argv=argv, env=env)
    return '0' * 32
def started(path, argv):
    raise Started()
b.write_drop_record = record
b.gc_stale_units = lambda cfg: None
b.resolve_and_check_identity = lambda cfg, name, uid, gid: (Pw(), [gid])
b._log = lambda **fields: None
b.os.execv = started
req = json.load(sys.stdin)
out = {}
for name, kind, ops in req['cases']:
    args = b.build_parser().parse_args([
        'exec', '--session', 'git0123456789', '--username', 'someone',
        '--uid', str(os.getuid()), '--gid', str(os.getgid()),
        '--cwd', req['cwd'], '--profile', 'git', '--'] + ops)
    try:
        b.do_spawn({'profiles': {'git': {'kind': 'git'}}}, args, True)
    except Started:
        out[name] = dict(seen)
sys.stdout.write(json.dumps(out))
`;

type Start = { argv: string[]; env: Record<string, string> };

function startsOf(cwd: string, cases: Case[]): Record<string, Start> {
  const proc = Bun.spawnSync(["python3", "-I", "-c", START_DRIVER], {
    stdin: Buffer.from(JSON.stringify({ cwd, cases }), "utf8"),
    stdout: "pipe",
    stderr: "pipe",
  });
  if (proc.exitCode !== 0) throw new Error(`driver failed: ${proc.stderr.toString()}`);
  return JSON.parse(proc.stdout.toString()) as Record<string, Start>;
}

// git fetches a missing object of a repository that was cloned only in part
// in the middle of a read (the cases of git-readonly.test.ts).
describe.skipIf(!Bun.which("git"))("broker git schema — a read never fetches", () => {
  const FILES = ["diff-tree", "--no-commit-id", "--name-status", "-r", "--root"];
  const FETCHING_READS: Case[] = [
    ["diff", "git", ["diff", "--color=never"]],
    ["diff_path", "git", ["diff", "--color=never", "--", "a.txt"]],
    ["show_commit", "git", ["show", "--format=", "--color=never", "main"]],
    ["show_commit_path", "git", ["show", "--format=", "--color=never", "main", "--", "a.txt"]],
    ["show_commit_typed", "git", ["show", "--format=", "--color=never", "main^{commit}"]],
    ["show_file", "git", ["show", "main~1:a.txt", "--"]],
    ["show_file_typed", "git", ["show", "main~1^{commit}:a.txt", "--"]],
    ["show_index", "git", ["show", ":0:a.txt", "--"]],
    ["files", "git", [...FILES, "other"]],
    ["files_typed", "git", [...FILES, "other^{commit}"]],
    ["files_range", "git", [...FILES, "other^1..other"]],
    ["files_range_short", "git", [...FILES, "other^-1"]],
  ];
  const NO_FETCH = { GIT_NO_LAZY_FETCH: "1", GIT_ALLOW_PROTOCOL: "no_protocol" };
  let partial: PartialGitRepo;
  let starts: Record<string, Start>;

  beforeAll(() => {
    partial = makePartialGitRepo();
    starts = startsOf(partial.repo, [
      ...FETCHING_READS,
      ...ACCEPT.filter(([, kind]) => kind === "git"),
    ]);
  });

  afterAll(() => partial?.remove());

  for (const kind of GIT_KINDS) {
    for (const [name, , args] of FETCHING_READS) {
      test(`${name}: nothing is fetched, and the read fails (${kind})`, () => {
        expect(partial.probe(args).started).toBe(true);
        const { argv, env } = starts[name]!;
        const res = partial.probe(argv.slice(1), { ...env, ...partial.gitEnv(kind) });
        expect(res.started).toBe(false);
        expect(res.code).toBe(128);
        expect(res.output).toBe("");
        expect(res.stderr).toMatch(/^(?:fatal|error): ./m);
        expect(gitObjectNotHere(res.stderr)).toBe(partial.saysNotHere(kind, args));
      });
    }
  }

  // The same without the variable that an older git does not know.
  for (const [name, , args] of FETCHING_READS) {
    test(`${name}: an older git starts nothing and calls no address either`, () => {
      const { argv, env } = starts[name]!;
      const { GIT_NO_LAZY_FETCH, ...older } = env;
      expect(GIT_NO_LAZY_FETCH).toBe("1");
      const allowed = env.GIT_ALLOW_PROTOCOL!;
      const corrected = {
        "remote.origin.vcs": allowed,
        "help.autocorrect": "-1",
        [`alias.remote-${allowed.replace("_", "-")}`]: `!${partial.program}`,
      };
      partial.withSettings(corrected, () => {
        expect(partial.probe(args, older).started).toBe(true);
        const res = partial.probe(argv.slice(1), older);
        expect({ code: res.code, output: res.output, started: res.started }).toEqual({
          code: 128,
          output: "",
          started: false,
        });
      });
      partial.withSettings({ "fetch.bundleURI": "https://bundle.invalid/x" }, () => {
        const traced = { ...older, GIT_TRACE: "1" };
        expect(partial.probe(args, traced).stderr).toContain("bundle.invalid");
        const { stderr } = partial.probe(argv.slice(1), traced);
        expect(stderr).toContain("built-in: git fetch");
        expect(stderr).not.toContain("bundle");
      });
    });
  }

  for (const [name, kind] of ACCEPT) {
    if (kind !== "git") continue;
    test(`${name}: ${WRITES.has(name) ? "a write may fetch" : "a read may not fetch"}`, () => {
      const { GIT_NO_LAZY_FETCH, GIT_ALLOW_PROTOCOL, ...rest } = starts[name]!.env;
      expect({ GIT_NO_LAZY_FETCH, GIT_ALLOW_PROTOCOL }).toEqual(
        WRITES.has(name)
          ? ({ GIT_NO_LAZY_FETCH: undefined, GIT_ALLOW_PROTOCOL: undefined } as never)
          : NO_FETCH,
      );
      // Everything else is the same for both.
      expect(rest).toEqual(starts.restore_worktree!.env);
    });
  }

  test("a restore still fetches what it needs", () => {
    const { argv, env } = starts.restore_worktree!;
    expect(partial.probe(argv.slice(1), env).started).toBe(true);
  });
});
