// DeckTerm's own state folder is not served by the file and search routes.
//
// The state folder holds the database (people, grants, the audit trail), the
// setup token file, backups and transcripts of terminals
// (docs/configuration.md, DECKTERM_STATE_DIR). In the usual layout it lies
// in the service account's home folder, and that home is the allowed root of
// the Files, Git and search panels, so without this rule those panels handed
// out everything in it with one request (found by a security scan of
// 17 December 2026; plan note docs/plans/2026-12-17-security-scan-findings.md).
//
// What the rule is: one more hurdle for the file routes (read, download,
// write, rename, delete, tree, search, replace), for the folder a git call
// starts in, and for the git routes in a repository whose work tree holds
// the state folder (stateFoldersOfGitWorkTree below: refused unless the
// repository ignores the folder and tracks nothing in it). A folder that
// holds the state folder is not renamed, moved or put in the Trash by the
// file routes (holdsStateFolder below): that would take the live folder
// along, to a path this rule no longer knows.
//
// What it is not: a boundary. Without per-user isolation everyone DeckTerm
// serves is the service account. A terminal reads the folder with one
// command, and a repository's own configuration decides what git reads and
// runs (the file routes can write such a configuration), so a repository
// set up on purpose still gets at the folder. Only isolation keeps people
// out of it (docs/security-model.md, sections 5 and 8).

/** Task worktrees live in the state folder, and the Git and Files panels
 *  work in them; everything below this folder stays reachable. */
export const STATE_FOLDER_OPEN_SUBFOLDER = "worktrees";

function isInside(path: string, folder: string): boolean {
  return path === folder || path.startsWith(`${folder}/`);
}

/**
 * Must the file, git and search routes refuse this path because it is part
 * of the state folder?
 *
 * - `realPath`: the path with every link resolved.
 * - `stateFolders`: the state folder as it is set and with its links
 *   resolved (both, since the two can differ).
 * - `roots`: the allowed roots, links resolved.
 *
 * Not refused: a path outside the state folder; a path below its
 * `worktrees` folder; and a path inside an allowed root that is the state
 * folder itself or lies in it, because an administrator who names such a
 * root asked for it.
 */
export function isReservedStatePath(
  realPath: string,
  stateFolders: readonly string[],
  roots: readonly string[],
): boolean {
  for (const state of stateFolders) {
    if (!state || !isInside(realPath, state)) continue;
    if (realPath.startsWith(`${state}/${STATE_FOLDER_OPEN_SUBFOLDER}/`)) continue;
    if (roots.some((root) => isInside(root, state) && isInside(realPath, root))) {
      continue;
    }
    return true;
  }
  return false;
}

/** Is `path` below `folder` (not the folder itself)? "/" holds every other
 *  absolute path. */
function isBelow(path: string, folder: string): boolean {
  if (path === folder) return false;
  return folder === "/" ? path.startsWith("/") : path.startsWith(`${folder}/`);
}

/**
 * Does this folder hold the state folder, so that renaming, moving or
 * deleting it would take the live state folder along?
 *
 * - `path`: the folder a file route would rename, move or delete.
 * - `stateFolders`: as for isReservedStatePath.
 *
 * True when a state folder lies below `path` ("/" holds every other absolute
 * path). The state folder itself and the paths inside it do not hold it:
 * they are left to isReservedStatePath and its exceptions. An allowed root
 * gets no exemption here: a folder above the state folder holds it, whatever
 * root it lies in.
 */
export function holdsStateFolder(
  path: string,
  stateFolders: readonly string[],
): boolean {
  return stateFolders.some((state) => Boolean(state) && isBelow(state, path));
}

/** What the work tree of a git repository has to do with the state folder. */
export type GitWorkTreeStateFolders = {
  /** The top folder is itself a part of the state folder that the routes
   *  refuse (isReservedStatePath): no git call belongs there. */
  topIsReserved: boolean;
  /** The state folders that lie below the top folder: git started anywhere
   *  in this work tree lists them and shows their files, unless the
   *  repository ignores them. */
  held: string[];
};

/**
 * The state folders a git work tree touches, for the git routes without
 * per-user isolation.
 *
 * - `topRealPath`: the work tree's top folder as git names it
 *   (`git rev-parse --show-toplevel`), links resolved.
 * - `stateFolders`, `roots`: as for isReservedStatePath.
 *
 * A task worktree, and a repository inside an allowed root that is the state
 * folder or lies in it, have a top folder in the state folder that is not
 * reserved and hold no state folder: both come back empty.
 */
export function stateFoldersOfGitWorkTree(
  topRealPath: string,
  stateFolders: readonly string[],
  roots: readonly string[],
): GitWorkTreeStateFolders {
  const held = new Set<string>();
  for (const state of stateFolders) {
    if (state && isBelow(state, topRealPath)) held.add(state);
  }
  return {
    topIsReserved: isReservedStatePath(topRealPath, stateFolders, roots),
    held: [...held],
  };
}
