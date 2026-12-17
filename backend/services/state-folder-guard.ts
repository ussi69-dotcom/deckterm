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
// write, rename, delete, tree, search, replace) and for the folder a git
// call starts in.
//
// What it is not: a boundary. Without per-user isolation everyone DeckTerm
// serves is the service account. A terminal reads the folder with one
// command, and git started in a repository whose work tree holds the state
// folder still lists and shows its files, because a repository's own
// configuration decides what git reads (and the file routes can write such a
// repository). Only isolation keeps people out of the folder
// (docs/security-model.md, sections 5 and 8).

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
