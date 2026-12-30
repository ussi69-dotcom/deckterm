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
 * a repository of its own where it is and exits 0, as if it had removed it,
 * and it removes a bare one, which it does not take for a repository.
 * And neither can tell which one is meant when a deletion is staged and
 * something new is at the same path. So the route asks here first and refuses
 * the whole request.
 */
export type DiscardRefusal = {
  reason:
    | "path_in_the_way"
    | "nested_repository"
    | "staged_deletion"
    | "unresolved_conflict"
    | "intent_to_add"
    | "submodule"
    | "only_staged"
    | "nothing_to_discard";
  /** What the refusal is about, as git status writes it: a folder ends with a slash. */
  paths: string[];
  /** One sentence for the person; it names the first of the paths. */
  message: string;
};

type Kind = DirEntry["kind"];

/** Git's status codes of a path with a merge conflict. */
function isUnmerged(rawStatus: string): boolean {
  return rawStatus === "AA" || rawStatus === "DD" || rawStatus.includes("U");
}

/**
 * A file added with `git add -N`: the index holds its name and no text. Only
 * such a file is added, renamed or copied on the work tree's side of a status.
 */
function isIntentToAdd(rawStatus: string): boolean {
  return /[ARC]/.test(rawStatus[1] ?? "") && !isUnmerged(rawStatus);
}

/**
 * Whether all changes of a tracked entry are staged: the file on the disk is
 * the one in the index, and git restore has nothing to do. A staged deletion
 * is not one of them, because the route brings its file back.
 */
export function isOnlyStaged(rawStatus: string): boolean {
  return rawStatus[1] === " " && rawStatus !== "D ";
}

/** The refusal when a request names nothing but such entries. */
export function onlyStagedRefusal(paths: string[]): DiscardRefusal {
  return {
    reason: "only_staged",
    paths,
    message: `The changes of "${paths[0]}" are staged, so nothing was discarded: unstage them first, then discard.`,
  };
}

/** The refusal when nothing of a request can be discarded: ignored, not there, or without a change of the asked kind. */
export function nothingRefusal(paths: string[]): DiscardRefusal {
  return {
    reason: "nothing_to_discard",
    paths,
    message: `There was nothing to discard at "${paths[0]}".`,
  };
}

/**
 * Whether git has something to write back for this status entry. For a staged
 * deletion that is the last commit's file, once the route has unstaged the
 * deletion. An unmerged entry is refused by git itself before it restores
 * anything.
 */
function canBeRestored(rawStatus: string): boolean {
  return rawStatus === "D " || (rawStatus[0] !== "D" && !isUnmerged(rawStatus));
}

const withoutSlash = (path: string): string => posix.normalize(path).replace(/\/+$/, "");

/** The top folder itself, or a path that cannot be compared with the listed
 *  ones. An absolute path of slashes only is "" after withoutSlash(). */
const isNotBelowTop = (path: string): boolean =>
  path === "" || /^(\/|\.$|\.\.(\/|$))/.test(path);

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
  const others = requested.filter((path) => !files.has(path)).map(withoutSlash);
  if (others.some(isNotBelowTop)) return entries;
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
 * What sits at a place is read from the listing of its folder, because a
 * listing tells a link from the folder it leads to both directly and through
 * the root helper; statPath follows a link in one of the two. Folders are
 * listed from the top down and only below real folders, so no link is ever
 * followed.
 *
 * Some disks keep the spelling of a name but find it under another one too
 * (upper and lower case, or two Unicode forms of a letter). There a file
 * "DOCS" is in the way of docs/guide.md although no "docs" is listed. So when
 * only another spelling is listed, the disk is asked once whether the tracked
 * one is there: through statPath, or through identity when a link is among
 * the listed ones, because statPath may follow a link and says "not there"
 * for one that leads nowhere.
 */
export async function checkDiscard(
  fx: Pick<FsExecutor, "list" | "statPath" | "identity">,
  root: string,
  top: string,
  asked: {
    tracked: Array<{ rawStatus: string; path: string }>;
    untracked?: string[];
    /** The paths of the request, and all that status lists for them. */
    requested?: string[];
    listed?: Array<{ rawStatus: string; path: string }>;
  },
): Promise<DiscardRefusal | null> {
  // With something new at the path of a staged deletion nobody can tell which
  // of the two is meant. The panel lists the new file in a row of its own; a
  // request from there names untracked files only and brings no tracked entry.
  // A new folder there is one entry, or with -uall the files in it.
  const fresh = new Set(asked.untracked);
  const holdsFresh = new Set<string>();
  for (const path of fresh) {
    for (const folder of foldersAbove(path)) holdsFresh.add(`${folder}/`);
  }
  const replaced = asked.tracked
    .filter(({ rawStatus }) => rawStatus === "D ")
    .flatMap(({ path }) => [
      ...(fresh.has(path) ? [path] : []),
      ...(holdsFresh.has(`${path}/`) ? [`${path}/`] : []),
    ]);
  if (replaced.length > 0) {
    return {
      reason: "staged_deletion",
      paths: replaced,
      message: `The deletion of "${replaced[0].replace(/\/$/, "")}" is staged, and something new is at the same path. Nothing was discarded. To delete the new one, use Discard in its row under Untracked. To get the old file back, unstage its deletion first.`,
    };
  }

  // git restore would write the empty text of the index over the only copy.
  const nameOnly = asked.tracked.filter(({ rawStatus }) => isIntentToAdd(rawStatus));
  if (nameOnly.length > 0) {
    return {
      reason: "intent_to_add",
      paths: nameOnly.map(({ path }) => path),
      message: `Git knows only the name of "${nameOnly[0].path}" and not its text (it was added with "git add -N"), so nothing was discarded: delete the file yourself, or stage and unstage it and then discard again.`,
    };
  }

  // git clean runs before git restore, and git restore stops at an unmerged
  // file before it restores anything: the untracked paths would be gone and
  // nothing else done.
  const unmerged = asked.tracked.filter(({ rawStatus }) => isUnmerged(rawStatus));
  if (unmerged.length > 0 && fresh.size > 0) {
    return {
      reason: "unresolved_conflict",
      paths: unmerged.map(({ path }) => path),
      message: `"${unmerged[0].path}" has a merge conflict, so nothing was discarded: resolve the conflict first, or discard the other files without it.`,
    };
  }

  const fromRoot = (place: string) => [top, place].filter(Boolean).join("/");
  const listed = new Map<string, Map<string, Kind>>();
  // The entries of a folder below `top`; none when it is not there.
  const entriesOf = async (folder: string): Promise<Map<string, Kind>> => {
    let entries = listed.get(folder);
    if (!entries) {
      entries = new Map();
      try {
        for (const { name, kind } of await fx.list(root, fromRoot(folder))) {
          entries.set(name, kind);
        }
      } catch (err) {
        throwUnlessMissing(err);
      }
      listed.set(folder, entries);
    }
    return entries;
  };

  // The listed names of a folder by their folded form. Made once per folder,
  // at the first name that is not listed as it is written, so that many such
  // names in one large folder cost one pass over its listing, not one each.
  const foldedOf = new Map<string, Map<string, string[]>>();
  const spellingsOf = async (folder: string, part: string): Promise<string[]> => {
    let folded = foldedOf.get(folder);
    if (!folded) {
      folded = new Map();
      for (const name of (await entriesOf(folder)).keys()) {
        const key = foldName(name);
        const same = folded.get(key);
        if (same) same.push(name);
        else folded.set(key, [name]);
      }
      foldedOf.set(folder, folded);
    }
    return folded.get(foldName(part)) ?? [];
  };

  const found = new Map<string, string[]>();
  // The listed names that `part` in `folder` can mean: itself, otherwise
  // the other spellings when the disk takes one of them for it.
  const namesOf = async (folder: string, part: string): Promise<string[]> => {
    const entries = await entriesOf(folder);
    if (entries.has(part)) return [part];
    const place = folder ? `${folder}/${part}` : part;
    let names = found.get(place);
    if (!names) {
      names = await spellingsOf(folder, part);
      if (names.length > 0) {
        const link = names.some((name) => entries.get(name) === "symlink");
        try {
          if (link) await fx.identity(root, fromRoot(place));
          else await fx.statPath(root, fromRoot(place));
        } catch (err) {
          // identity refuses to describe a link or a special file: it is there.
          const code = (err as { code?: string } | null)?.code;
          if (!link || (code !== "escape_denied" && code !== "not_regular")) {
            throwUnlessMissing(err);
            names = []; // this disk tells the spellings apart
          }
        }
      }
      found.set(place, names);
    }
    return names;
  };

  const submodules: string[] = [];
  const blocking = new Map<string, string>();
  for (const { rawStatus, path } of asked.tracked) {
    if (!canBeRestored(rawStatus)) continue;
    const parts = path.split("/").filter(Boolean);
    // The path so far, as git tracks it and as the disk spells it.
    let place = "";
    let onDisk = "";
    for (const [i, part] of parts.entries()) {
      const entries = await entriesOf(place);
      const names = await namesOf(place, part);
      const spelled = names.map((name) => (onDisk ? `${onDisk}/${name}` : name));
      place = place ? `${place}/${part}` : part;
      if (names.length === 0) break; // free: git creates the rest
      if (names.length > 1) {
        const either = spelled.map((name) => `"${name}"`).join(" and ");
        const message = `This disk takes one of ${either} for "${place}", and DeckTerm cannot tell which. Move or delete them, then discard again.`;
        names.forEach((name, n) =>
          blocking.set(entries.get(name) === "dir" ? `${spelled[n]}/` : spelled[n], message),
        );
        break;
      }
      const kind = entries.get(names[0]) as Kind;
      onDisk = spelled[0];
      const sameName =
        names[0] === part
          ? ""
          : `: this disk takes "${onDisk}" and "${place}" for the same name`;
      if (i < parts.length - 1) {
        if (kind === "dir") continue;
        blocking.set(
          onDisk,
          `"${onDisk}" is ${WHAT_IT_IS[kind]} now, where the folder of "${path}" has to be${sameName}. ${MOVE_IT}`,
        );
        break;
      }
      // The path itself. A file whose deletion is staged may still be there,
      // with text that is nowhere else (kept, and ignored from now on).
      const gone = rawStatus === "D ";
      if (gone && kind !== "dir") {
        blocking.set(
          onDisk,
          `"${onDisk}" is still there although its deletion is staged, so nothing was discarded: unstage the deletion to have Git track the file again.`,
        );
        break;
      }
      // A folder there is in the way of a file only when the status says
      // that the file is gone (D) or became something else (T): a
      // submodule is rightly a folder and is listed as modified. An empty
      // folder holds nothing that could be lost. Anything but a folder at
      // this very path is the change the person discards.
      if (kind !== "dir") continue;
      if (!gone && !/[DT]/.test(rawStatus[1] ?? "")) {
        submodules.push(path);
      } else if ((await entriesOf(place)).size > 0) {
        blocking.set(
          `${onDisk}/`,
          `"${onDisk}" is a folder with something in it now, where a file has to be${sameName}. ${MOVE_IT}`,
        );
      }
    }
  }
  const [first] = blocking.values();
  if (first !== undefined) {
    return {
      reason: "path_in_the_way",
      paths: [...blocking.keys()],
      message: first,
    };
  }

  // A .git folder counts as soon as it holds HEAD: its objects and refs may
  // lie elsewhere, where a file "commondir" in it points. A .git file or link
  // (a second work tree, a submodule) always counts, a pipe or the like never,
  // as git sees it. What HEAD or the file say is not read, so a few folders
  // that git would remove are refused too (a .git link that leads nowhere is
  // one: its target may only be away for now). A repository deeper in an
  // untracked folder is found by repositoryInside().
  const holdsRepository = async (folder: string): Promise<boolean> => {
    const dotGit = (await entriesOf(folder)).get(".git");
    if (dotGit === "dir") return (await entriesOf(`${folder}/.git`)).has("HEAD");
    return dotGit !== undefined && dotGit !== "other";
  };
  // An untracked path can also lie inside a repository: git lists the files of
  // one that was made in a folder with tracked files, or of a bare one, as
  // untracked files of the outer repository, and git clean removes them.
  const nested: Array<{ path: string; repository: string }> = [];
  for (const path of asked.untracked ?? []) {
    // Of a path that ends with a slash these are the folder itself too.
    for (const folder of foldersAbove(path)) {
      if (!looksBare(await entriesOf(folder)) && !(await holdsRepository(folder))) continue;
      nested.push({ path, repository: folder });
      break;
    }
  }
  if (nested.length > 0) {
    const [{ path, repository }] = nested;
    const what =
      path === `${repository}/`
        ? `"${repository}" is`
        : `"${path.replace(/\/$/, "")}" lies in "${repository}", which is`;
    return {
      reason: "nested_repository",
      paths: nested.map((each) => each.path),
      message: `${what} a Git repository of its own, so Discard does not remove it. Delete it in Files if you no longer need it.`,
    };
  }

  // git restore leaves a submodule as it is, or with submodule.recurse resets
  // the work inside it, which the list never showed. Status lists nothing for
  // a path inside one, and one whose commit is staged is not among the tracked
  // entries here, so the requested paths themselves are looked at too.
  if (submodules.length > 0) return submoduleRefusal(submodules);
  const listedAs = new Map(
    (asked.listed ?? [])
      .filter(({ rawStatus }) => rawStatus !== "??")
      .map(({ rawStatus, path }) => [path, rawStatus]),
  );
  const covered = new Set(
    (asked.listed ?? []).flatMap(({ path }) => [withoutSlash(path), ...foldersAbove(path)]),
  );
  for (const path of (asked.requested ?? []).map(withoutSlash)) {
    if (isNotBelowTop(path)) continue;
    const rawStatus = listedAs.get(path);
    if (rawStatus !== undefined) {
      if (rawStatus[0] === "D" || /[DT]/.test(rawStatus[1])) continue;
      const { dir, base } = posix.parse(path);
      if ((await entriesOf(dir)).get(base) === "dir") return submoduleRefusal([path]);
    }
    if (covered.has(path)) continue;
    let above = "";
    for (const folder of [...foldersAbove(path), path]) {
      const kind = (await entriesOf(above)).get(posix.basename(folder));
      if (kind !== "dir") break; // no folder, or a link, which is not followed
      if (await holdsRepository(folder)) {
        const what = folder === path ? `"${folder}" is` : `"${path}" lies in "${folder}", which is`;
        return {
          reason: "submodule",
          paths: [path],
          message: `${what} a Git repository of its own (a submodule, for example), so nothing was discarded: DeckTerm does not discard changes there, do that inside it.`,
        };
      }
      above = folder;
    }
  }
  return null;
}

function submoduleRefusal(paths: string[]): DiscardRefusal {
  return {
    reason: "submodule",
    paths,
    message: `"${paths[0]}" is a submodule, so nothing was discarded: DeckTerm does not discard the changes of a submodule, do that inside it.`,
  };
}

/** Whether a folder with these entries is a bare repository: it has no .git, and git clean removes it. */
function looksBare(entries: Map<string, Kind>): boolean {
  const is = (name: string, kind: Kind) =>
    entries.get(name) === kind || entries.get(name) === "symlink";
  return is("HEAD", "file") && is("objects", "dir") && is("refs", "dir");
}

/**
 * The bare repositories among the folders of the `listed` files, each with a
 * slash at its end, for repositoryInside(): git status -uall enters such a
 * folder and lists its files. Only the folder of a file "HEAD" is looked at.
 */
export async function bareRepositories(
  fx: Pick<FsExecutor, "list">,
  root: string,
  top: string,
  listed: string[],
): Promise<string[]> {
  const found: string[] = [];
  for (const path of listed) {
    if (!path.endsWith("/HEAD")) continue;
    const folder = posix.dirname(path);
    try {
      const entries = await fx.list(root, [top, folder].filter(Boolean).join("/"));
      if (looksBare(new Map(entries.map(({ name, kind }) => [name, kind])))) found.push(`${folder}/`);
    } catch (err) {
      throwUnlessMissing(err);
    }
  }
  return found;
}

const foldersAbove = (path: string): string[] =>
  path.split("/").slice(0, -1).map((_, i, parts) => parts.slice(0, i + 1).join("/"));

/** The paths whose status stagedInPlaceOf() needs: the deleted ones and every folder above them. */
export function placesOf(deleted: string[]): string[] {
  return [...new Set(deleted.flatMap((path) => [...foldersAbove(path), path]))];
}

/**
 * The refusal when something else is staged in the place of a staged deletion:
 * a file where a folder above it was, or files below its own path. Unstaging
 * the deletion would take them out of the index without a word, and the index
 * may hold their only copy. `listed` is the status of placesOf(`deleted`).
 */
export function stagedInPlaceOf(
  deleted: string[],
  listed: Array<{ rawStatus: string; path: string }>,
): DiscardRefusal | null {
  const gone = new Set(deleted);
  const above = new Map(deleted.flatMap((path) => foldersAbove(path).map((at) => [at, path])));
  for (const { rawStatus, path } of listed) {
    if (/[ ?D]/.test(rawStatus[0])) continue;
    const replaced = above.get(path) ?? foldersAbove(path).find((at) => gone.has(at));
    if (replaced === undefined) continue;
    return {
      reason: "path_in_the_way",
      paths: [path],
      message: `"${path}" is staged in the place of "${replaced}", so nothing was discarded: commit or unstage "${path}" first.`,
    };
  }
  return null;
}

/**
 * The argument that makes git status list what is untracked whatever the
 * repository's own status.showUntrackedFiles says: with "no" nothing untracked
 * is listed, and nobody would look into a folder. An untracked folder is one
 * entry then. The root helper of per-user isolation refuses that argument and
 * takes -uall, in every version that this server starts with: there a folder
 * is listed as the files in it, so these are removed one by one and the folder
 * itself stays.
 */
export function untrackedMode(kind: "legacy" | "brokered"): string[] {
  return [kind === "brokered" ? "-uall" : "-unormal"];
}

/**
 * The refusal when a repository of its own lies somewhere below one of the
 * untracked `folders`: git clean would keep it, remove everything around it
 * and exit 0. `listed` is what `git status -uall` lists below them: every
 * file by its own path, so an entry that ends with a slash is a folder git
 * does not enter, which is such a repository. The bare ones, which git enters
 * and git clean removes, come from bareRepositories(). One in an ignored folder
 * is not listed; git clean keeps it with that folder (untrackedLeft tells).
 */
export function repositoryInside(
  folders: string[],
  listed: string[],
): DiscardRefusal | null {
  const outer = (path: string) =>
    folders.find((folder) => path !== folder && path.startsWith(folder));
  const inside = listed.filter((path) => path.endsWith("/") && outer(path) !== undefined);
  if (inside.length === 0) return null;
  const [first] = inside;
  return {
    reason: "nested_repository",
    paths: inside,
    message: `"${first.slice(0, -1)}" is a Git repository of its own inside the untracked folder "${outer(first)?.slice(0, -1)}", so nothing was discarded. Move it elsewhere or delete it in Files, then discard again.`,
  };
}

/**
 * The untracked `paths` that are still there after git clean, which keeps
 * ignored files and exits 0; what is ignored can change after the route's
 * status. Read from the listing of the folder each one is in, once for all in
 * the same one; a listing follows no link. When it is not possible they count
 * as still there: only a look proves that something is gone.
 */
export async function untrackedLeft(
  fx: Pick<FsExecutor, "list">,
  root: string,
  top: string,
  paths: string[],
): Promise<string[]> {
  const listed = new Map<string, Set<string> | null>();
  const left: string[] = [];
  for (const path of paths) {
    const { dir, base } = posix.parse(path);
    let names = listed.get(dir);
    if (names === undefined) {
      try {
        const entries = await fx.list(root, [top, dir].filter(Boolean).join("/"));
        names = new Set(entries.map(({ name }) => name));
      } catch (err) {
        const code = (err as { code?: string } | null)?.code;
        names = code === "not_found" || code === "ENOENT" ? new Set() : null;
      }
      listed.set(dir, names);
    }
    if (names === null || names.has(base)) left.push(path);
  }
  return left;
}

/**
 * One form for all spellings of a name that some disk may take for the same:
 * decomposed Unicode letters, characters without a shape of their own left
 * out, and capitals made from small letters, so that a letter whose
 * capital is two letters ("ß", "SS") meets them. It may put together more than a disk does,
 * which costs one question to the disk; a pair it missed would never be asked.
 */
function foldName(name: string): string {
  return name
    .normalize("NFD")
    .replace(/\p{Default_Ignorable_Code_Point}/gu, "")
    .toLowerCase()
    .toUpperCase()
    .normalize("NFD");
}

/** Goes on when the place is not there: the root helper's word for it, or the
 *  system's own. Any other failure means that the look was not possible. */
function throwUnlessMissing(err: unknown): void {
  const code = (err as { code?: string } | null)?.code;
  if (code === "not_found" || code === "ENOENT") return;
  if (code === "EACCES" || code === "EPERM") {
    throw new FsExecError("permission", "cannot look at a folder of the discard");
  }
  throw err;
}

const MOVE_IT = "Move or delete it, then discard again.";

const WHAT_IT_IS: Record<Exclude<Kind, "dir">, string> = {
  file: "a file",
  symlink: "a symbolic link",
  other: "a special file",
};
