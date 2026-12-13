// Which host folders an actor may see in setup and status answers (audit
// 2026-12-11). Owners and admins see everything; a member sees only the roots
// they hold root.use on, never the state folder or the home folder; anyone
// else sees none. Pure: the server works out the visibility and the paths.

export type PathVisibility =
  | { all: true }
  | { all: false; rootIds: ReadonlySet<string> };

/** label === path keeps the path as it is (a root the actor may see). */
export type PathLabel = { path: string; label: string };

export const HIDDEN_ROOT_LABEL = "[allowed root]";

export function canSeeRoot(visibility: PathVisibility, rootId: string): boolean {
  return visibility.all || visibility.rootIds.has(rootId);
}

/**
 * One pass over the text with every path in a single alternation, longest
 * first: a visible root inside a hidden home folder is matched as itself
 * before the home folder can be. A match must start and end on a path
 * boundary: a sentence's full stop, a comma, a quote or a bracket ends a
 * path, but `/srv/proj.bak` or `/srv/projects` never match `/srv/proj`.
 */
export function buildPathRedactor(labels: PathLabel[]): (text: string) => string {
  const byPath = new Map<string, string>();
  for (const { path, label } of labels) {
    const trimmed = path.replace(/\/+$/, "");
    // "/" (or a relative path) would match everywhere and hide nothing.
    if (!trimmed.startsWith("/") || byPath.has(trimmed)) continue;
    byPath.set(trimmed, label);
  }
  if (byPath.size === 0) return (text) => text;
  const alternation = [...byPath.keys()]
    .sort((a, b) => b.length - a.length)
    .map((path) => path.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"))
    .join("|");
  const pattern = new RegExp(
    `(?<![\\w.-])(?:${alternation})(?![\\w-])(?!\\.[\\w-])`,
    "g",
  );
  return (text) => text.replace(pattern, (match) => byPath.get(match) ?? match);
}

type StatusRoot = {
  id: string;
  name: string | null;
  path: string | null;
  status: string;
  warning: string | null;
};

/**
 * The roots list of GET /api/foundation/status. A root the actor may not see
 * keeps its id and status but loses its path and name (the name is the
 * folder's basename, often the user name of a home root), and any of the
 * hidden paths inside its warning is replaced.
 */
export function statusRoots(
  roots: StatusRoot[],
  visibility: PathVisibility,
  extraHidden: PathLabel[],
): StatusRoot[] {
  if (visibility.all) return roots.map((root) => ({ ...root }));
  const redact = buildPathRedactor([
    ...roots
      .filter((root) => root.path)
      .map((root) => ({
        path: root.path as string,
        label: canSeeRoot(visibility, root.id) ? (root.path as string) : HIDDEN_ROOT_LABEL,
      })),
    ...extraHidden,
  ]);
  return roots.map((root) =>
    canSeeRoot(visibility, root.id)
      ? { ...root }
      : {
          ...root,
          name: null,
          path: null,
          warning: root.warning === null ? null : redact(root.warning),
        },
  );
}
