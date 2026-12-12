import { lstatSync, readlinkSync } from "node:fs";
import { join } from "node:path";

/**
 * The server's copy of the root helper's trusted walk (resolve_granted_path in
 * scripts/broker/deckterm-broker; isolation plan slice I14, design 5.13).
 *
 * Under per-user isolation the server resolves a link on a granted folder's
 * path, when it STORES that folder (the allowed-folder list at start, a
 * person's home when their Unix account is linked or loaded back), only if
 * the root helper would follow it: every folder walked so far, from `start`
 * down to the folder that holds the link, is trusted (owned by one of
 * `trustedUids` and writable by neither its group nor others; no exception
 * for the sticky bit or a private group), and the link itself is owned by one
 * of `trustedUids`. Otherwise the folder is stored as it is spelled, so the
 * root helper meets the link on every request and refuses it
 * (cwd_link_untrusted). Absolute targets start again at `start`, relative
 * ones go on from the folder that holds the link, `..` steps back on a stack
 * (restoring that folder's trust), at most 40 links. A name that cannot be
 * read (missing, refused, or not a folder) stops the walk and the rest is
 * kept as given, refused only when it holds "." or "..".
 *
 * It works on path names (lstat, readlink), not on descriptors as the root
 * helper does, and that is enough here: inside a trusted chain nobody but
 * root or the trusted accounts can swap a name; after the first untrusted
 * folder the walk follows nothing; and whatever spelling the server stores is
 * judged again by the root helper's own descriptor walk on every request, so
 * a swap during this walk can at worst store a spelling the root helper then
 * refuses.
 */

export type TrustedWalk =
  | { kind: "resolved"; path: string }
  /** A link the root helper would not follow; `holder` is the folder that
   *  holds it, as walked. */
  | { kind: "untrusted_link"; holder: string }
  /** Too many links, an empty link, or "." / ".." after a name that could
   *  not be read: the root helper refuses these too (cwd_unsafe). */
  | { kind: "unsafe"; reason: string };

export type TrustedWalkStat = {
  uid: number;
  mode: number;
  isSymbolicLink(): boolean;
  isDirectory(): boolean;
};

export type TrustedWalkOptions = {
  trustedUids: Iterable<number>;
  /** The folder the walk starts at and absolute targets return to ("/"). */
  start?: string;
  lstat?: (path: string) => TrustedWalkStat;
  readlink?: (path: string) => string;
};

export const TRUSTED_WALK_MAX_LINKS = 40;

const STOP_CODES = new Set(["ENOENT", "EACCES", "ENOTDIR"]);

function folderTrusted(st: TrustedWalkStat, trusted: Set<number>): boolean {
  return trusted.has(st.uid) && (st.mode & 0o022) === 0;
}

export function resolveTrustedPath(
  path: string,
  options: TrustedWalkOptions,
): TrustedWalk {
  if (typeof path !== "string" || !path.startsWith("/") || path.includes("\0")) {
    return { kind: "unsafe", reason: "the folder must be an absolute path" };
  }
  const trusted = new Set(options.trustedUids);
  const start = options.start ?? "/";
  const lstat = options.lstat ?? ((p: string) => lstatSync(p));
  const readlink = options.readlink ?? ((p: string) => readlinkSync(p, "utf8"));
  const at = (names: string[]) => join(start, ...names);
  const spelled = (names: string[]) => `/${names.join("/")}`;

  // stack[i].trusted: this folder and every folder above it are trusted.
  const stack: Array<{ name: string; trusted: boolean }> = [];
  const startTrusted = folderTrusted(lstat(start), trusted);
  const names = () => stack.map((entry) => entry.name);
  const topTrusted = () =>
    stack.length === 0 ? startTrusted : stack[stack.length - 1]!.trusted;

  let todo = path.split("/").filter((s) => s !== "");
  let links = 0;
  let rest: string[] = [];
  while (todo.length > 0) {
    const name = todo.shift()!;
    if (name === ".") continue;
    if (name === "..") {
      stack.pop();
      continue;
    }
    let st: TrustedWalkStat;
    try {
      st = lstat(at([...names(), name]));
    } catch (err) {
      const code = (err as NodeJS.ErrnoException).code ?? "";
      if (!STOP_CODES.has(code)) {
        return { kind: "unsafe", reason: `${name} (${code || "error"})` };
      }
      rest = [name, ...todo];
      break;
    }
    if (st.isSymbolicLink()) {
      links += 1;
      if (links > TRUSTED_WALK_MAX_LINKS) {
        return {
          kind: "unsafe",
          reason: `more than ${TRUSTED_WALK_MAX_LINKS} links on the folder's path`,
        };
      }
      if (!(topTrusted() && trusted.has(st.uid))) {
        return { kind: "untrusted_link", holder: spelled(names()) };
      }
      const target = readlink(at([...names(), name]));
      if (!target) return { kind: "unsafe", reason: "an empty link" };
      if (target.startsWith("/")) stack.length = 0;
      todo = [...target.split("/").filter((s) => s !== ""), ...todo];
      continue;
    }
    if (st.isDirectory()) {
      stack.push({ name, trusted: topTrusted() && folderTrusted(st, trusted) });
      continue;
    }
    rest = [name, ...todo];
    break;
  }
  if (rest.some((seg) => seg === "." || seg === "..")) {
    return {
      kind: "unsafe",
      reason: "'.' or '..' after a name that could not be opened",
    };
  }
  return { kind: "resolved", path: spelled([...names(), ...rest]) };
}
