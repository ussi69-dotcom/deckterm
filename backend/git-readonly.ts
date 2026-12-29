// Hardening for the read-only git invocations the git panel runs on the
// legacy (service-account) path: status, diff, log, ls-files and friends.
//
// A repository's own .git/config can name programs git runs during a plain
// read — core.fsmonitor, hooks (post-index-change fires when `git status`
// refreshes the index), external diff / textconv drivers, and the program that
// checks signatures: log.showSignature, branch.sort and format.pretty can each
// ask for that check in a read. With diff.submodule=diff, git also diffs inside
// a submodule, where that repository's own diff drivers would run. And where the
// configuration marks a remote as the place of missing objects (a repository
// that was cloned only in part), git fetches one that a read needs: it starts
// the program named for that remote and calls the address named there. The git
// panel and the live-cwd follow run these reads in whatever directory a terminal
// enters, so an extracted archive with a hostile .git/config must not get
// code execution from them. A read therefore never fetches: what is not on the
// disk makes it fail, and git in a terminal fetches it. This mirrors the
// broker's fixed git profile (scripts/broker/deckterm-broker build_git_argv),
// which applies the same -c options and variables to every brokered read.
//
// Writes (commit, push, pull, fetch, checkout, add, stash push, …) are left
// alone: users rely on their hooks there. Clean/smudge filter drivers can still
// run during status; the frontend only refreshes git while the panel is visible.

const READ_ONLY_GIT_SUBCOMMANDS = new Set([
  "status",
  "diff",
  "diff-tree",
  "log",
  "ls-files",
  "show",
  "rev-parse",
  // Asked by the state-folder rule of the git routes (server.ts,
  // gitStateFolderRefusal); it reads the index like ls-files.
  "check-ignore",
]);

// Subcommands that can render a content diff (and so run diff drivers).
const DIFF_RENDERING_SUBCOMMANDS = new Set(["diff", "show"]);

const READ_ONLY_GIT_CONFIG = [
  "-c",
  "core.fsmonitor=false",
  "-c",
  "core.hooksPath=/dev/null",
  "-c",
  "log.showSignature=false",
  // git's own default; "diff" starts a git diff in the submodule that does
  // not get the --no-ext-diff and --no-textconv of the outer one.
  "-c",
  "diff.submodule=short",
  // However a read is asked to check a signature (branch.sort=signature, %G?
  // in format.pretty), the check finds no program it could start.
  // log.showSignature=false above saves the tries of a history.
  "-c",
  "gpg.program=/dev/null",
  "-c",
  "gpg.ssh.program=/dev/null",
  "-c",
  "gpg.x509.program=/dev/null",
  // Both for a git that does not know GIT_NO_LAZY_FETCH (see below): a command
  // that is not there is not corrected to a similar one, and no address of a
  // bundle is asked before a fetch.
  "-c",
  "help.autocorrect=0",
  "-c",
  "fetch.bundleURI=",
];

// A read never fetches. GIT_NO_LAZY_FETCH ends it before anything is started;
// the full promise needs a git that knows this variable. An older one starts
// its own "git fetch", and these stand in: GIT_ALLOW_PROTOCOL leaves it no
// protocol to fetch with, whatever protocol.<name>.allow says. The one name
// that stays allowed must mean nothing: git runs "git remote-<name>" for it,
// and an alias of the repository could be that command. On such a git no alias
// can hold the "_", and help.autocorrect=0 keeps git from taking an alias with
// a similar name. The empty fetch.bundleURI ends the one call that git makes
// before it looks at the protocol.
const READ_ONLY_GIT_ENV = {
  GIT_OPTIONAL_LOCKS: "0",
  GIT_NO_LAZY_FETCH: "1",
  GIT_ALLOW_PROTOCOL: "no_protocol",
};

export function isReadOnlyGitInvocation(args: string[]): boolean {
  // Of stash and branch only the lists are reads (a stash list is a log).
  if (args[0] === "stash") return args[1] === "list";
  if (args[0] === "branch") return args[1] === "-a";
  return READ_ONLY_GIT_SUBCOMMANDS.has(args[0] ?? "");
}

/**
 * The argv (after `git`) and extra env for one legacy git run. Read-only
 * subcommands get fsmonitor, hooks and signature programs disabled, external
 * diff / textconv drivers off, and an environment without optional locks (no
 * opportunistic index write) and without a fetch; everything else is returned
 * unchanged. A caller must use both, the argv and the env.
 */
export function hardenGitInvocation(args: string[]): {
  argv: string[];
  env: Record<string, string>;
} {
  if (!isReadOnlyGitInvocation(args)) return { argv: args, env: {} };
  const [sub, ...rest] = args;
  const subArgs = DIFF_RENDERING_SUBCOMMANDS.has(sub)
    ? [sub, "--no-ext-diff", "--no-textconv", ...rest]
    : args;
  return {
    argv: [...READ_ONLY_GIT_CONFIG, ...subArgs],
    env: { ...READ_ONLY_GIT_ENV },
  };
}

/** The folder below the granted root `root` that a `git rev-parse
 * --show-toplevel` answer `top` names: "" for the root itself, or null when
 * the answer is not to be used. It decides only which folder inside the root
 * git is started in; git itself still follows the repository's own
 * configuration from there. The answer comes from git's own output, and a
 * repository's own configuration can make git print another folder, so it is
 * read as untrusted text: it must be an absolute path on one line, without a
 * NUL, without an empty, "." or ".." segment, and inside the root on a whole
 * segment (root /a/b holds /a/b/c, not /a/bc). It compares by spelling, so
 * decideGitTop() uses it only for the one-flag answer of an older root
 * helper. */
export function gitTopReldir(root: string, top: string): string | null {
  if (typeof root !== "string" || typeof top !== "string") return null;
  if (!top.startsWith("/") || /[\n\r\0]/.test(top)) return null;
  const base = root.length > 1 && root.endsWith("/") ? root.slice(0, -1) : root;
  if (top === "/") return base === "/" ? "" : null;
  const segments = top.slice(1).split("/");
  if (segments.some((s) => s === "" || s === "." || s === "..")) return null;
  if (top === base) return "";
  const prefix = base === "/" ? "/" : `${base}/`;
  if (!top.startsWith(prefix)) return null;
  return top.slice(prefix.length);
}

/** The refusal every Git panel path call (stage, unstage, discard, the diff
 * of a path, the resolve's stage step) answers when decideGitTop() refuses. */
export const GIT_TOP_UNAVAILABLE_REASON = "git_top_unavailable";
export const GIT_TOP_UNAVAILABLE_MESSAGE =
  "This folder is inside a repository whose top folder cannot be used from here (it lies outside the folder you have access to, belongs to another repository, or the server's root helper is older than this release). Open the Git panel in the repository's top folder.";

/** The refusal of the same path calls when decideGitTop() cannot tell where
 * they belong: git (or the root helper) was busy, did not answer in time, or
 * failed in a way that is not git's own "no work tree" answer. Nothing ran;
 * the same call a moment later can succeed. */
export const GIT_TOP_UNKNOWN_REASON = "git_top_unknown";
export const GIT_TOP_UNKNOWN_MESSAGE =
  "Git is busy, did not answer in time or could not be started, so DeckTerm could not tell which folder this path belongs to. Nothing was changed. Try again in a moment.";

/** The refusal of the same path calls when the page names the top folder its
 * status showed and the fresh decision names another one: the repository
 * under the panel's folder changed since the list was made (somebody ran
 * `git init` in the subfolder, say), so the path the person clicked was
 * listed by the old one. Nothing ran; a refreshed status lists the paths
 * again. */
export const GIT_TOP_CHANGED_REASON = "git_top_changed";
export const GIT_TOP_CHANGED_MESSAGE =
  "The repository under this folder changed since this list was made. Nothing was changed. Refresh the Git panel and try again.";

/** The refusal of every git route, without per-user isolation, in a
 * repository whose work tree has to do with DeckTerm's own state folder
 * (services/state-folder-guard.ts, stateFoldersOfGitWorkTree): git started
 * there would list the folder's files and show them. Two sentences: the
 * work tree holds the folder and does not ignore it (or tracks a file in
 * it), or the work tree itself lies in the folder. */
export const GIT_STATE_FOLDER_REASON = "git_state_folder";
export const GIT_STATE_FOLDER_HELD_MESSAGE =
  "The folder of this repository holds DeckTerm's own state folder, so the Git panel does not work here: git would list the service's own files and show them. To use Git here, make the repository ignore that folder (a line in its .gitignore file) and keep none of its files in the repository. Git in a terminal works as before.";
export const GIT_STATE_FOLDER_INSIDE_MESSAGE =
  "This repository lies in DeckTerm's own state folder, which the Git panel does not open.";
export const GIT_STATE_FOLDER_SUBMODULE_MESSAGE =
  "The folder of this repository holds DeckTerm's own state folder inside one of its submodules, so the Git panel does not work here. Open the Git panel in a repository that does not hold the state folder, or use git in a terminal.";

/** Whether a read failed for an object that is not on the disk and that git
 * would otherwise have fetched (the repository was cloned only in part): git's
 * warning that it does not fetch, or, from a git that does not know
 * GIT_NO_LAZY_FETCH, its refusal of the protocol. git prints the warning before
 * it fails, and the refusal is then the first failure. What follows the first
 * failure does not count, and only "\n" ends a line: git repeats there what it
 * was asked for, and the name of a file can hold these words and a line break.
 * The calls run with LC_ALL=C. git must say so itself: newer gits print the
 * warning only where a diff asks for many objects at once, and any other read
 * that fails for a missing object is then answered with git's own words. */
export function gitObjectNotHere(stderr: unknown): boolean {
  if (typeof stderr !== "string") return false;
  for (const line of stderr.split("\n")) {
    if (line.startsWith("warning: lazy fetching disabled;")) return true;
    if (line.startsWith("fatal: ") || line.startsWith("error: ")) {
      return /^fatal: transport '[^']*' not allowed$/.test(line);
    }
  }
  return false;
}

/** What a person reads then, in place of git's own lines. */
export const GIT_OBJECT_NOT_HERE_MESSAGE =
  "This repository was cloned only in part and something that is needed here is not on the server's disk: ask git for the same in a terminal, which fetches it, and then try again.";

/** git's own statement that a path lies inside a submodule of the repository
 * it was asked in (`git check-ignore` then exits 128): the first line of its
 * error output that is not a warning or a hint, read whole, as
 * gitNoWorkTreeMessage() reads its lines. The calls run with LC_ALL=C. A path
 * with a line break in it does not match and is read as "git could not say". */
export function gitPathInSubmoduleMessage(stderr: unknown): boolean {
  if (typeof stderr !== "string") return false;
  for (const raw of stderr.split("\n")) {
    const line = raw.endsWith("\r") ? raw.slice(0, -1) : raw;
    if (line === "" || line.startsWith("warning: ") || line.startsWith("hint: ")) {
      continue;
    }
    return /^fatal: Pathspec '.*' is in submodule '.*'$/.test(line);
  }
  return false;
}

/** The time limit of each of the rule's own git calls (at most three, before
 * the route's first call). Short on purpose: they run before a read route
 * asks for its longer answer limit (services/slow-answers.ts, which adds
 * them to each git read's bound), and a call that does not answer in time is
 * read as "git cannot say". */
export const GIT_STATE_FOLDER_CALL_MS = 2_000;

/** git's own failure exit for `rev-parse` (its fatal error). The root helper
 * refuses with 71 (its own die), 2 (its argument parser) or 1 (sudo, an
 * uncaught error), a busy helper is 429 (the server's own slot limit) and a
 * call killed at its time limit ends by a signal (143 for SIGTERM, 137 for
 * SIGKILL); none of them is 128. But git answers 128 for every fatal error
 * (a configuration file it cannot read, an unsafe repository, a lock), so
 * 128 alone does not prove "there is no work tree to name": git's own
 * message must say so too (gitNoWorkTreeMessage). */
export const GIT_NO_WORK_TREE_EXIT = 128;

/** git's own statement in its error output that a folder has no work tree:
 * "not_a_repository" for a plain folder, "no_work_tree" inside a .git folder
 * or a bare repository, else null. Only the FIRST line that is not a warning
 * or a hint decides, and it must be one of git's whole lines below, letter
 * for letter. So the words inside another message do not count, also not at
 * the start of a line: a folder name can hold a line break, and git prints
 * such names inside other fatal messages (an unsafe repository, a file it
 * cannot read). The message is git's English one: direct calls run with
 * LC_ALL=C (GIT_PROBE_ENV in server.ts), and under per-user isolation the
 * root helper starts git with LC_ALL=C too (build_git_env in
 * scripts/broker/deckterm-broker), whatever language its configuration sets.
 * A root helper installed before that pin follows its configured LANG
 * (C.UTF-8 unless an administrator changed it). A translated message reads as
 * null, which the callers treat as "cannot tell" or an ordinary failure, never
 * as "no repository". */
const GIT_NOT_A_REPOSITORY_LINE =
  "fatal: not a git repository (or any of the parent directories): .git";
const GIT_NOT_A_REPOSITORY_MOUNT_LINE =
  /^fatal: not a git repository \(or any parent up to mount point [^\n]*\)$/;
const GIT_NO_WORK_TREE_LINE = "fatal: this operation must be run in a work tree";

export function gitNoWorkTreeMessage(
  stderr: unknown,
): "not_a_repository" | "no_work_tree" | null {
  if (typeof stderr !== "string") return null;
  for (const raw of stderr.split("\n")) {
    const line = raw.endsWith("\r") ? raw.slice(0, -1) : raw;
    if (line === "" || line.startsWith("warning: ") || line.startsWith("hint: ")) {
      continue;
    }
    if (
      line === GIT_NOT_A_REPOSITORY_LINE ||
      GIT_NOT_A_REPOSITORY_MOUNT_LINE.test(line)
    ) {
      return "not_a_repository";
    }
    if (line === GIT_NO_WORK_TREE_LINE) return "no_work_tree";
    return null;
  }
  return null;
}

/** The one rev-parse form decideGitTop() asks first, as fixed tokens (the
 * root helper allows exactly this form and the one-flag `--show-toplevel`).
 * It prints four lines: true or false (inside a work tree), the top folder,
 * the prefix (the asked folder below the top folder: empty, or segments each
 * followed by a slash) and the git directory. */
export const GIT_TOP_FORM = [
  "rev-parse",
  "--is-inside-work-tree",
  "--show-toplevel",
  "--show-prefix",
  "--absolute-git-dir",
];

function readTopForm(
  output: string,
): { inside: boolean; top: string; prefix: string; gitDir: string } | null {
  const lines = output.split("\n");
  if (lines.length !== 5 || lines[4] !== "") return null;
  const [inside, top, prefix, gitDir] = lines as [string, string, string, string];
  if ([inside, top, prefix, gitDir].some((l) => /[\r\0]/.test(l))) return null;
  if (inside !== "true" && inside !== "false") return null;
  if (!top.startsWith("/") || !gitDir.startsWith("/")) return null;
  // Empty, or one or more segments each followed by a slash.
  if (prefix !== "") {
    if (!prefix.endsWith("/")) return null;
    const segments = prefix.slice(0, -1).split("/");
    if (segments.some((s) => s === "" || s === "." || s === "..")) return null;
  }
  return { inside: inside === "true", top, prefix, gitDir };
}

/** Where the Git panel's path calls start, decided once for both its users
 * (the status route's `root` and `rootInGrant`, and the server's stage,
 * unstage, discard and diff calls), so the page and the server cannot
 * disagree. git lists status paths from the repository's top folder and the
 * path calls send them back, so git started anywhere else would read them as
 * paths below that folder and could act on another file of the same name.
 *
 * `run` runs `git rev-parse …` started in a folder below the granted root
 * (directly, or through the root helper under per-user isolation). The first
 * call asks, in the asked folder, for four lines: whether that folder is
 * inside a work tree, the top folder, the asked folder's place below the top
 * folder (the prefix) and the git directory. Every line is untrusted text.
 * The top folder is found from the prefix and OUR OWN `reldir`, never by
 * comparing git's path with the granted root: git prints the real path, and
 * a granted root can be kept as it is spelled, with a symbolic link in it.
 * Three outcomes:
 * - start in the top folder (`start` is that folder, `fromTop` true): the
 *   prefix is empty (the asked folder is the top folder, one call), or the
 *   prefix is the end of `reldir` and the same four-line form started in the
 *   folder above it answers `true`, an empty prefix, the same top folder line
 *   and the same git directory as the first call (a repository's own
 *   configuration can name a top folder that belongs to another repository,
 *   and two work trees can share one git directory). The cut relies on
 *   `reldir` never holding a symbolic link (direct mode derives it from the
 *   real path of the asked folder; under per-user isolation the root helper
 *   opens every segment with O_NOFOLLOW), so the asked folder really is the
 *   top folder plus the prefix, and the folder above it is the top folder;
 * - refuse (`start` null): a top folder is known and the calls cannot be
 *   started there: the asked folder is not inside the work tree git names,
 *   the top folder lies above the granted root (also when the asked folder
 *   is the granted root itself), it belongs to another repository, the
 *   confirming call failed, an answer was not clean, or an older helper
 *   named it only through the one-flag form and it is not the asked folder;
 * - start in the asked folder (`start` is the asked folder, `top` null):
 *   git names no top folder at all (not a repository, inside a .git folder,
 *   a bare or broken one), so git started there gives its own answer.
 * When the four-line call fails (a root helper older than this release, a
 * very old git, a busy helper) the one-flag form every helper version allows
 * is asked once; its answer must be one clean line that gitTopReldir() reads
 * as the asked folder (a comparison by spelling, accepted there), else
 * refuse. That one-flag call decides: only git's own failure exit
 * (GIT_NO_WORK_TREE_EXIT, passed as `code`) together with git's own message
 * that there is no work tree (gitNoWorkTreeMessage on `stderr`) starts in
 * the asked folder; any other failure (another fatal error of git with the
 * same exit, such as a configuration file it cannot read, a message in
 * another language, busy, killed at its time limit, a signal, a refusal by
 * the root helper, a thrown error, an answer without a code) cannot tell, and the
 * decision refuses with `cannotTell` set, so the caller answers
 * GIT_TOP_UNKNOWN_REASON instead of GIT_TOP_UNAVAILABLE_REASON. The confirming
 * call at the top folder follows the same rule: git's own 128 or an answer
 * that does not match is the known refusal, any other failure cannot tell. `top` is
 * git's top folder line when it read cleanly, else null; gitStatusRoot()
 * gives the folder the status route answers. This decides only the folder
 * git is started in; git itself still follows the repository's own
 * configuration. */
export async function decideGitTop<T extends { root: string; reldir: string }>(
  git: T,
  run: (
    at: T,
    args: string[],
  ) => Promise<{ ok: boolean; output: string; code?: number; stderr?: string }>,
): Promise<{
  top: string | null;
  fromTop: boolean;
  start: T | null;
  cannotTell?: true;
}> {
  const refuse = (top: string | null) => ({ top, fromTop: false, start: null });
  const cannotTell = {
    top: null,
    fromTop: false,
    start: null,
    cannotTell: true as const,
  };
  let first: { ok: boolean; output: string } | null;
  try {
    first = await run(git, [...GIT_TOP_FORM]);
  } catch {
    first = null;
  }
  if (!first || !first.ok) {
    // The one-flag form, for a root helper older than this release.
    let one: { ok: boolean; output: string; code?: number; stderr?: string };
    try {
      one = await run(git, ["rev-parse", "--show-toplevel"]);
    } catch {
      return cannotTell;
    }
    if (!one.ok) {
      // git itself says there is no work tree (its exit AND its message):
      // git started in the asked folder gives its own answer. Anything else,
      // also another fatal error with the same exit, cannot tell.
      return one.code === GIT_NO_WORK_TREE_EXIT &&
        gitNoWorkTreeMessage(one.stderr) !== null
        ? { top: null, fromTop: false, start: git }
        : cannotTell;
    }
    const lines = one.output.split("\n");
    if (lines.length !== 2 || lines[1] !== "" || /[\r\0]/.test(lines[0]!)) {
      return refuse(null);
    }
    const top = lines[0]!;
    // Equal: the asked folder is the top folder, nothing moves. Anything
    // else is a known top folder this helper cannot confirm.
    if (gitTopReldir(git.root, top) === git.reldir) {
      return { top, fromTop: true, start: git };
    }
    return refuse(top);
  }
  const asked = readTopForm(first.output);
  if (!asked) return refuse(null);
  const { top } = asked;
  // false: git names a work tree the asked folder is not inside.
  if (!asked.inside) return refuse(top);
  if (asked.prefix === "") return { top, fromTop: true, start: git };
  // Our own folder below the root, the same shape the prefix must have.
  const reldir = git.reldir;
  if (
    reldir !== "" &&
    reldir.split("/").some((s) => s === "" || s === "." || s === "..")
  ) {
    return refuse(top);
  }
  const p = asked.prefix.slice(0, -1);
  let topReldir: string;
  if (reldir === p) topReldir = "";
  else if (reldir.endsWith(`/${p}`)) topReldir = reldir.slice(0, -(p.length + 1));
  else return refuse(top); // the top folder lies above the granted root
  const atTop = { ...git, reldir: topReldir };
  // The confirming call decides the move, so the same rule applies: git's
  // own failure (128) or an answer that does not match is the known refusal;
  // any other failure or a thrown error cannot tell.
  let again: { ok: boolean; output: string; code?: number };
  try {
    again = await run(atTop, [...GIT_TOP_FORM]);
  } catch {
    return cannotTell;
  }
  if (!again.ok && again.code !== GIT_NO_WORK_TREE_EXIT) return cannotTell;
  const there = again.ok ? readTopForm(again.output) : null;
  if (
    !there ||
    !there.inside ||
    there.prefix !== "" ||
    there.top !== asked.top ||
    there.gitDir !== asked.gitDir
  ) {
    return refuse(top);
  }
  return { top, fromTop: true, start: atTop };
}

/** The top folder the status route answers as `root`. When the path calls
 * start in the top folder it is that folder as the server spells it (the
 * granted root joined with the start folder), because the page compares
 * `root` with its own folder as spelled; git's real path would never match
 * under a granted root with a symbolic link in it. Otherwise git's top folder
 * line (for the explorer colours), or null. */
export function gitStatusRoot(decision: {
  top: string | null;
  fromTop: boolean;
  start: { root: string; reldir: string } | null;
}): string | null {
  if (!decision.fromTop || !decision.start) return decision.top;
  const { root, reldir } = decision.start;
  const base = root.length > 1 && root.endsWith("/") ? root.slice(0, -1) : root;
  if (!reldir) return base;
  return base === "/" ? `/${reldir}` : `${base}/${reldir}`;
}
