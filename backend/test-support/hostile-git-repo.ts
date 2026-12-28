/**
 * A temporary repository whose own settings name a program for git to start
 * during a plain read. The program only writes a marker file, so a test can
 * tell whether a git call started it. Its newest commit and its newest stash
 * entry carry a signature that git is asked to check; no gpg is needed, the
 * signed commits are written by hand.
 *
 * Every git call here gets a home folder inside the temporary folder and no
 * global or system configuration, so nothing of the machine's own git setup
 * is read.
 */
import { chmodSync, existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { gitObjectNotHere, hardenGitInvocation } from "../git-readonly";

export type HostileGitRepo = {
  /** The repository's folder, and the program its settings name. */
  repo: string;
  program: string;
  /** Whether the program was started since the last call of this or of probe(). */
  started: () => boolean;
  /** Runs git in the repository; throws when it fails. */
  git: (...args: string[]) => string;
  /** Runs git with these arguments and says whether the program was started. */
  probe: (
    argv: string[],
    extraEnv?: Record<string, string>,
  ) => { code: number; output: string; stderr: string; started: boolean };
  remove: () => void;
};

/** The folders, the program and the ways to run git that both repositories share. */
function newRepo(parent: string) {
  const dir = mkdtempSync(join(parent, "deckterm-git-hostile-"));
  const repo = join(dir, "repo");
  const home = join(dir, "home");
  const program = join(dir, "program");
  const marker = join(dir, "started");
  mkdirSync(repo);
  mkdirSync(home);
  writeFileSync(program, `#!/bin/sh\ntouch '${marker}'\nexit 1\n`);
  chmodSync(program, 0o755);
  const run = (argv: string[], extraEnv: Record<string, string> = {}, stdin = "") => {
    const proc = Bun.spawnSync(["git", ...argv], {
      cwd: repo,
      stdin: Buffer.from(stdin),
      stdout: "pipe",
      stderr: "pipe",
      env: {
        PATH: process.env.PATH || "/usr/bin:/bin",
        HOME: home,
        LC_ALL: "C",
        GIT_CONFIG_GLOBAL: "/dev/null",
        GIT_CONFIG_SYSTEM: "/dev/null",
        GIT_AUTHOR_NAME: "t",
        GIT_AUTHOR_EMAIL: "t@example.test",
        GIT_COMMITTER_NAME: "t",
        GIT_COMMITTER_EMAIL: "t@example.test",
        ...extraEnv,
      },
    });
    return {
      code: proc.exitCode,
      output: proc.stdout.toString(),
      stderr: proc.stderr.toString(),
    };
  };
  const git = (...args: string[]) => {
    const res = run(args);
    if (res.code !== 0) throw new Error(`git ${args.join(" ")}: ${res.stderr}`);
    return res.output;
  };
  const started = () => {
    const was = existsSync(marker);
    rmSync(marker, { force: true });
    return was;
  };
  const hostile: HostileGitRepo = {
    repo,
    program,
    started,
    git,
    probe: (argv, extraEnv) => {
      started();
      const { code, output, stderr } = run(argv, extraEnv);
      return { code, output, stderr, started: started() };
    },
    remove: () => rmSync(dir, { recursive: true, force: true }),
  };
  return { repo, program, run, git, hostile };
}

export function makeHostileGitRepo(): HostileGitRepo {
  const { repo, program, run, git, hostile } = newRepo(tmpdir());
  // The commit that `ref` names, once more with a signature header.
  const sign = (ref: string) => {
    const raw = git("cat-file", "commit", ref);
    const end = raw.indexOf("\n\n");
    const signed = `${raw.slice(0, end)}
gpgsig -----BEGIN PGP SIGNATURE-----
 
 AAAA
 -----END PGP SIGNATURE-----${raw.slice(end)}`;
    const res = run(["hash-object", "-t", "commit", "-w", "--stdin"], {}, signed);
    if (res.code !== 0) throw new Error(`git hash-object: ${res.stderr}`);
    git("update-ref", ref, res.output.trim());
  };

  git("init", "-q", "-b", "main");
  writeFileSync(join(repo, "a.txt"), "one\n");
  git("add", "a.txt");
  git("commit", "-qm", "first");
  writeFileSync(join(repo, "a.txt"), "two\n");
  git("stash", "push", "-m", "kept");
  sign("refs/heads/main");
  sign("refs/stash");
  git("config", "log.showSignature", "true");
  git("config", "gpg.program", program);
  // Two branches to sort, by a key for which git checks each one's signature.
  git("branch", "other");
  git("config", "branch.sort", "signature");
  // A repository inside this one with a diff program of its own, and the
  // setting that has git diff show the changes in it.
  git("init", "-q", "-b", "main", "inner");
  git("-C", "inner", "commit", "-q", "--allow-empty", "-m", "empty");
  git("add", "inner");
  git("commit", "-qm", "inner");
  writeFileSync(join(repo, "inner", "b.txt"), "one\n");
  git("-C", "inner", "add", "b.txt");
  git("-C", "inner", "commit", "-qm", "one");
  git("-C", "inner", "config", "diff.external", program);
  git("commit", "-qam", "inner changed");
  writeFileSync(join(repo, "inner", "b.txt"), "two\n");
  git("-C", "inner", "commit", "-qam", "two");
  git("config", "diff.submodule", "diff");
  // A branch whose tree names the signed commit as a submodule: "git show" of
  // that path shows the commit, in the repository's own format, and this one
  // asks for the signature.
  const linked = run(["mktree"], {}, `160000 commit ${git("rev-parse", "other").trim()}\tlib\n`);
  if (linked.code !== 0) throw new Error(`git mktree: ${linked.stderr}`);
  git("branch", "linked", git("commit-tree", "-m", "linked", linked.output.trim()).trim());
  git("config", "format.pretty", "format:%G? %s");

  return hostile;
}

/** The git of this machine, and one that says less about an object that is not
 * on the disk. With GIT_NO_LAZY_FETCH some gits print their "lazy fetching
 * disabled" warning before every such failure. Newer ones print it only where
 * a diff asks for many objects at once, and fail everywhere else with the
 * ordinary words for an object that cannot be read. The second kind stands in
 * for those on a machine that has the first: it runs the machine's own git and
 * leaves the warning out of the error output of the other reads. Which reads
 * those are is taken from a run of these tests on a newer git, not from git's
 * source; its other words can differ from a real one's too. */
export const GIT_KINDS = ["this machine's git", "a git that says it less often"] as const;
export type GitKind = (typeof GIT_KINDS)[number];

const LESS_OFTEN = `#!/bin/sh
sub= skip= says=
for arg; do
  if [ -n "$skip" ]; then skip=
  elif [ -n "$sub" ]; then [ "$sub $arg" != "show --format=" ] || says=1
  elif [ "$arg" = -c ]; then skip=1
  else sub=$arg; [ "$sub" != diff ] || says=1
  fi
done
[ -z "$says" ] || exec "$REAL_GIT" "$@"
exec 3>&1
code=$({ { "$REAL_GIT" "$@" 3>&- 4>&-; echo $? >&4; } 2>&1 >&3 |
  LC_ALL=C sed '/^warning: lazy fetching disabled;/d' >&2; } 4>&1)
exit "$code"
`;

/** A repository that was cloned only in part, as its own settings have it: they
 * mark a remote as the place of missing objects and name the program above for
 * its transport, so a git call that needs a missing object starts the program.
 * Missing are both texts of a.txt on main (the newest commit changed it), and
 * the folder list of the last commit but one on the branch "other". a.txt is
 * changed in the work tree. */
export type PartialGitRepo = HostileGitRepo & {
  /** Removes one more object from the store. */
  lose: (revision: string) => void;
  /** Runs `during` with these settings added to the repository's own. */
  withSettings: (settings: Record<string, string>, during: () => void) => void;
  /** The environment that makes "git" this kind of git. */
  gitEnv: (kind: GitKind) => Record<string, string>;
  /** Whether this kind of git says that it did not fetch when this read (the
   * arguments as a caller names them) needs a missing object. */
  saysNotHere: (kind: GitKind, args: string[]) => boolean;
};

export function makePartialGitRepo(parent = tmpdir()): PartialGitRepo {
  const { repo, program, git, hostile } = newRepo(parent);
  const lose = (revision: string) => {
    const id = git("rev-parse", "--verify", revision).trim();
    rmSync(join(repo, ".git", "objects", id.slice(0, 2), id.slice(2)));
  };
  const change = (path: string, text: string, message: string) => {
    writeFileSync(join(repo, path), text);
    git("add", path);
    git("commit", "-qm", message);
  };
  git("init", "-q", "-b", "main");
  mkdirSync(join(repo, "sub"));
  change("sub/b.txt", "b one\n", "begin");
  change("a.txt", "one\n", "first");
  change("a.txt", "two\n", "second");
  git("checkout", "-q", "-b", "other");
  change("sub/b.txt", "b two\n", "third");
  change("sub/b.txt", "b three\n", "fourth");
  git("checkout", "-q", "main");
  writeFileSync(join(repo, "a.txt"), "kept\n");
  git("stash", "push", "-m", "kept");
  writeFileSync(join(repo, "a.txt"), "three\n");
  for (const revision of ["main~1:a.txt", "main:a.txt", "other~1^{tree}"]) lose(revision);
  git("config", "core.repositoryFormatVersion", "1");
  git("config", "extensions.partialClone", "origin");
  git("config", "remote.origin.promisor", "true");
  git("config", "remote.origin.url", join(repo, "..", "nowhere"));
  git("config", "remote.origin.uploadpack", program);
  const withSettings: PartialGitRepo["withSettings"] = (settings, during) => {
    for (const [name, value] of Object.entries(settings)) git("config", name, value);
    try {
      during();
    } finally {
      for (const name of Object.keys(settings)) git("config", "--unset", name);
    }
  };
  const path = process.env.PATH || "/usr/bin:/bin";
  const bin = join(repo, "..", "bin");
  mkdirSync(bin);
  writeFileSync(
    join(bin, "git"),
    LESS_OFTEN.replaceAll("$REAL_GIT", () => Bun.which("git", { PATH: path })!),
  );
  chmodSync(join(bin, "git"), 0o755);
  // The machine's own git can be of either sort. The stand-in is not asked:
  // where it does not leave the warning out, the tests must fail.
  const { argv, env } = hardenGitInvocation(["show", "main~1:a.txt", "--"]);
  const saysAlways = gitObjectNotHere(hostile.probe(argv, env).stderr);
  return {
    ...hostile,
    lose,
    withSettings,
    gitEnv: (kind) => ({ PATH: kind === GIT_KINDS[0] ? path : `${bin}:${path}` }),
    saysNotHere: (kind, args) =>
      (kind === GIT_KINDS[0] && saysAlways) ||
      args[0] === "diff" ||
      (args[0] === "show" && args.includes("--format=")),
  };
}
