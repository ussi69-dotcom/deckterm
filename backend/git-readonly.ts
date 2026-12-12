// Hardening for the read-only git invocations the git panel runs on the
// legacy (service-account) path: status, diff, log, ls-files and friends.
//
// A repository's own .git/config can name programs git runs during a plain
// read — core.fsmonitor, hooks (post-index-change fires when `git status`
// refreshes the index), external diff / textconv drivers. The git panel and
// the live-cwd follow run these reads in whatever directory a terminal
// enters, so an extracted archive with a hostile .git/config must not get
// code execution from them. This mirrors the broker's fixed git profile
// (scripts/broker/deckterm-broker build_git_argv), which already applies the
// same -c options to every brokered git call.
//
// Writes (commit, push, pull, fetch, checkout, add, …) are left alone: users
// rely on their hooks there. Clean/smudge filter drivers can still run during
// status; the frontend only refreshes git while the panel is visible.

const READ_ONLY_GIT_SUBCOMMANDS = new Set([
  "status",
  "diff",
  "diff-tree",
  "log",
  "ls-files",
  "show",
  "rev-parse",
]);

// Subcommands that can render a content diff (and so run diff drivers).
const DIFF_RENDERING_SUBCOMMANDS = new Set(["diff", "show"]);

const READ_ONLY_GIT_CONFIG = [
  "-c",
  "core.fsmonitor=false",
  "-c",
  "core.hooksPath=/dev/null",
];

export function isReadOnlyGitInvocation(args: string[]): boolean {
  return READ_ONLY_GIT_SUBCOMMANDS.has(args[0] ?? "");
}

/**
 * The argv (after `git`) and extra env for one legacy git run. Read-only
 * subcommands get fsmonitor and hooks disabled, external diff / textconv
 * drivers off, and GIT_OPTIONAL_LOCKS=0 (no opportunistic index write);
 * everything else is returned unchanged.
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
    env: { GIT_OPTIONAL_LOCKS: "0" },
  };
}

/** The folder below the granted root `root` that a `git rev-parse
 * --show-toplevel` answer `top` names: "" for the root itself, or null when
 * the answer is not to be used. The answer comes from git's own output, and a
 * repository's own configuration can make git print another folder, so it is
 * read as untrusted text: it must be an absolute path on one line, without a
 * NUL, without an empty, "." or ".." segment, and inside the root on a whole
 * segment (root /a/b holds /a/b/c, not /a/bc). */
export function gitTopReldir(root: string, top: string): string | null {
  if (typeof root !== "string" || typeof top !== "string") return null;
  if (!top.startsWith("/") || /[\n\r\0]/.test(top)) return null;
  const segments = top.slice(1).split("/");
  if (segments.some((s) => s === "" || s === "." || s === "..")) return null;
  const base = root.length > 1 && root.endsWith("/") ? root.slice(0, -1) : root;
  if (top === base) return "";
  const prefix = base === "/" ? "/" : `${base}/`;
  if (!top.startsWith(prefix)) return null;
  return top.slice(prefix.length);
}
