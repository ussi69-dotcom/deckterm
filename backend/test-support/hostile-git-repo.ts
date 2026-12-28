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

export type HostileGitRepo = {
  /** Runs git in the repository; throws when it fails. */
  git: (...args: string[]) => string;
  /** Runs git with these arguments and says whether the program was started. */
  probe: (
    argv: string[],
    extraEnv?: Record<string, string>,
  ) => { code: number; output: string; started: boolean };
  remove: () => void;
};

export function makeHostileGitRepo(): HostileGitRepo {
  const dir = mkdtempSync(join(tmpdir(), "deckterm-git-hostile-"));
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

  return {
    git,
    probe: (argv, extraEnv) => {
      rmSync(marker, { force: true });
      const { code, output } = run(argv, extraEnv);
      return { code, output, started: existsSync(marker) };
    },
    remove: () => rmSync(dir, { recursive: true, force: true }),
  };
}
