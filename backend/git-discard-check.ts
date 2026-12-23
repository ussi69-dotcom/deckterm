import { posix } from "node:path";
import { FsExecError, type DirEntry, type FsExecutor } from "./services/fs-executor";

/**
 * What the Git panel's Discard looks at before it changes anything.
 *
 * `git restore` removes whatever sits in the place of a file it writes back,
 * or in the place of a folder above that file, and says nothing: a file of
 * the person's own named "docs" is gone once docs/guide.md is restored, and so
 * is a folder with all its files (ignored ones too) in the place of a tracked
 * file. `git clean -f` is the opposite: it leaves an untracked folder that is
 * a repository of its own where it is and exits 0, as if it had removed it.
 * So the route asks here first and refuses the whole request.
 */
export type DiscardRefusal = {
  reason: "path_in_the_way" | "nested_repository";
  /** What the refusal is about, as git status writes it: a folder ends with a slash. */
  paths: string[];
  /** One sentence for the person; it names the first of the paths. */
  message: string;
};

type Kind = DirEntry["kind"];

/**
 * Whether git has something to write back for this status entry. An entry
 * that is gone from the index has no content there, and an unmerged one is
 * refused by git itself before it restores anything.
 */
function canBeRestored(rawStatus: string): boolean {
  return rawStatus[0] !== "D" && rawStatus !== "AA" && !rawStatus.includes("U");
}

/**
 * The status entries a discard acts on. A requested path that is exactly an
 * untracked file or link means "remove this one": git also lists the tracked
 * entries below that path (docs/guide.md for a file named docs that sits in
 * the folder's place), but nobody asked to restore those. They stay only when
 * another requested path names them or a folder above them. A path that
 * cannot be compared with the listed ones (an absolute one, or one that leads
 * out of the top folder) counts as naming everything, so nothing is left out.
 */
export function entriesToDiscard<Entry extends { rawStatus: string; path: string }>(
  requested: string[],
  entries: Entry[],
): Entry[] {
  // Status ends an untracked folder with a slash.
  const files = new Set(
    entries
      .filter(({ rawStatus, path }) => rawStatus === "??" && !path.endsWith("/"))
      .map(({ path }) => path),
  );
  const alone = requested.filter((path) => files.has(path));
  if (alone.length === 0) return entries;
  const others = requested
    .filter((path) => !files.has(path))
    .map((path) => posix.normalize(path).replace(/\/+$/, ""));
  // An absolute path of slashes only is "" here.
  if (others.some((path) => path === "" || /^(\/|\.$|\.\.(\/|$))/.test(path))) {
    return entries;
  }
  return entries.filter(
    ({ rawStatus, path }) =>
      rawStatus === "??" ||
      !alone.some((file) => path.startsWith(`${file}/`)) ||
      others.some((other) => path === other || path.startsWith(`${other}/`)),
  );
}

/**
 * Looks at the paths of a discard, given from the folder `top` (the
 * repository's top folder, itself given from the granted folder `root`).
 * Returns the refusal, or null when nothing is in the way. A look that fails
 * (no permission, a busy root helper) throws: the caller must not go on then.
 *
 * It only lists folders, because a listing tells a link from the folder it
 * leads to both directly and through the root helper; statPath follows a link
 * in one of the two. Folders are listed from the top down and only below real
 * folders, so no link is ever followed.
 */
export async function checkDiscard(
  fx: Pick<FsExecutor, "list">,
  root: string,
  top: string,
  asked: {
    tracked: Array<{ rawStatus: string; path: string }>;
    untracked?: string[];
  },
): Promise<DiscardRefusal | null> {
  const listed = new Map<string, Map<string, Kind>>();
  // The entries of a folder below `top`; none when it is not there.
  const entriesOf = async (folder: string): Promise<Map<string, Kind>> => {
    let entries = listed.get(folder);
    if (!entries) {
      entries = new Map();
      const place = [top, folder].filter(Boolean).join("/");
      try {
        for (const { name, kind } of await fx.list(root, place)) {
          entries.set(name, kind);
        }
      } catch (err) {
        const code = (err as { code?: string } | null)?.code;
        if (code === "EACCES" || code === "EPERM") {
          throw new FsExecError("permission", `cannot list ${place || "."}`);
        }
        // Not there: the root helper's word, or the system's own.
        if (code !== "not_found" && code !== "ENOENT") throw err;
      }
      listed.set(folder, entries);
    }
    return entries;
  };

  const blocking = new Map<string, string>();
  for (const { rawStatus, path } of asked.tracked) {
    if (!canBeRestored(rawStatus)) continue;
    const parts = path.split("/").filter(Boolean);
    let place = "";
    for (const [i, part] of parts.entries()) {
      const kind = (await entriesOf(place)).get(part);
      place = place ? `${place}/${part}` : part;
      if (kind === undefined) break; // free: git creates the rest
      if (i < parts.length - 1) {
        if (kind === "dir") continue;
        blocking.set(
          place,
          `"${place}" is ${WHAT_IT_IS[kind]} now, where the folder of "${path}" has to be.`,
        );
        break;
      }
      // The path itself. A folder there is in the way of a file only when the
      // status says that the file is gone (D) or became something else (T): a
      // submodule is rightly a folder and is listed as modified. An empty
      // folder holds nothing that could be lost. Anything but a folder at
      // this very path is the change the person discards.
      if (
        kind === "dir" &&
        /[DT]/.test(rawStatus[1] ?? "") &&
        (await entriesOf(place)).size > 0
      ) {
        blocking.set(
          `${place}/`,
          `"${place}" is a folder with something in it now, where a file has to be.`,
        );
      }
    }
  }
  const [first] = blocking.values();
  if (first !== undefined) {
    return {
      reason: "path_in_the_way",
      paths: [...blocking.keys()],
      message: `${first} Move or delete it, then discard again.`,
    };
  }

  // A .git folder counts when it holds what git asks of a repository, and a
  // .git file or link (a second work tree, a submodule) always. A repository
  // deeper in an untracked folder is not looked for: git clean keeps it and
  // removes what is around it.
  const nested: string[] = [];
  for (const path of asked.untracked ?? []) {
    if (!path.endsWith("/")) continue; // a file
    const folder = path.slice(0, -1);
    const dotGit = (await entriesOf(folder)).get(".git");
    if (dotGit === undefined) continue;
    if (dotGit === "dir") {
      const inside = await entriesOf(`${folder}/.git`);
      if (!["HEAD", "objects", "refs"].every((name) => inside.has(name))) continue;
    }
    nested.push(path);
  }
  if (nested.length > 0) {
    return {
      reason: "nested_repository",
      paths: nested,
      message: `"${nested[0].slice(0, -1)}" is a Git repository of its own, so Discard does not remove it. Delete it in Files if you no longer need it.`,
    };
  }
  return null;
}

const WHAT_IT_IS: Record<Exclude<Kind, "dir">, string> = {
  file: "a file",
  symlink: "a symbolic link",
  other: "a special file",
};
