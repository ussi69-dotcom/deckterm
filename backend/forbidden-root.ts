// Human detail for "path outside the allowed roots" denials (terminal create,
// file/git/search access, task project roots). The 403 status and the
// machine-readable `error` / `reason` fields stay exactly as before; this adds
// `path` (the rejected value), `setting` (what governs it) and a `message` +
// `hint` that say how to fix it. The configured root paths are deliberately NOT
// echoed: /api/onboarding/env hides them from actors without a filesystem
// capability, so a denial must not leak them either.

import fsPromises, { stat as fsStat } from "node:fs/promises";
import { dirname, resolve } from "node:path";

export const ALLOWED_ROOTS_SETTING = "ALLOWED_FILE_ROOTS";
export const GRANTED_ROOTS_SETTING = "root_grants";

const MAX_ECHOED_PATH_LENGTH = 512;

export type ForbiddenRootSubject = "terminal" | "path" | "search" | "project";

export interface ForbiddenRootDetail {
  path: string | null;
  setting: string;
  message: string;
  hint: string;
}

function echoPath(value: unknown): string | null {
  if (typeof value !== "string") return null;
  // eslint-disable-next-line no-control-regex
  const clean = value.replace(/[\u0000-\u001f\u007f]/g, "");
  if (!clean) return null;
  return clean.length > MAX_ECHOED_PATH_LENGTH
    ? `${clean.slice(0, MAX_ECHOED_PATH_LENGTH)}…`
    : clean;
}

function leadIn(subject: ForbiddenRootSubject, path: string | null): string {
  const quoted = path ? `"${path}"` : null;
  switch (subject) {
    case "terminal":
      return quoted
        ? `Cannot start a terminal in ${quoted}: it`
        : "Cannot start a terminal there: the directory";
    case "search":
      return quoted
        ? `Cannot search ${quoted}: it`
        : "Cannot search there: the directory";
    case "project":
      return quoted ? `Task project root ${quoted}` : "The task project root";
    default:
      return quoted ?? "The requested path";
  }
}

export function forbiddenRootDetail({
  path,
  subject,
  scope = "allowed",
  mayBeMissing = false,
}: {
  path: unknown;
  subject: ForbiddenRootSubject;
  scope?: "allowed" | "granted";
  mayBeMissing?: boolean;
}): ForbiddenRootDetail {
  const echoed = echoPath(path);
  const lead = leadIn(subject, echoed);
  const missing = mayBeMissing ? " or does not exist" : "";

  if (scope === "granted") {
    const hint =
      "Use a path inside one of your folders, or ask the DeckTerm owner or an administrator to give you this folder in Settings, Users.";
    return {
      path: echoed,
      setting: GRANTED_ROOTS_SETTING,
      message: `${lead} is outside the roots granted to you${missing}. ${hint}`,
      hint,
    };
  }

  const where = subject === "terminal" ? "Choose a directory" : "Use a path";
  const hint =
    `${where} inside an allowed root, or add the directory to ` +
    `${ALLOWED_ROOTS_SETTING} in the DeckTerm service environment and restart DeckTerm.`;
  return {
    path: echoed,
    setting: ALLOWED_ROOTS_SETTING,
    message: `${lead} is outside the allowed roots (${ALLOWED_ROOTS_SETTING})${missing}. ${hint}`,
    hint,
  };
}

/** Whether `path` (normalised, no symlink resolution) lies inside a root. */
export function isLexicallyWithinRoots(path: string, roots: string[]): boolean {
  const candidate = resolve(path);
  return roots.some((rawRoot) => {
    const root = resolve(rawRoot);
    if (root === "/") return true;
    return candidate === root || candidate.startsWith(`${root}/`);
  });
}

async function defaultStat(path: string): Promise<void> {
  await fsStat(path);
}

/**
 * Whether a path refused by allowed-roots resolution should be described as
 * "outside the allowed roots or does not exist" (`mayBeMissing`). For a path
 * whose way does not leave the roots (followPathWay below); the caller asks
 * that first, because the stat here follows links.
 *
 * Only a path that lies lexically INSIDE an allowed root is stat'ed: there the
 * refusal means realpath failed (missing) or a symlink escapes the root. A path
 * outside every root is outside whether or not it exists, so it is never
 * stat'ed — otherwise the wording would tell any caller (before any grant
 * check) whether an arbitrary host path exists as the service account.
 * Legacy (service-account) view only; OS isolation denies earlier.
 */
export async function rejectedPathMayBeMissing(
  inputPath: string,
  roots: string[],
  statPath: (path: string) => Promise<unknown> = defaultStat,
): Promise<boolean> {
  if (typeof inputPath !== "string" || !inputPath) return false;
  if (!isLexicallyWithinRoots(inputPath, roots)) return false;
  try {
    await statPath(resolve(inputPath));
    return false;
  } catch {
    return true;
  }
}

/** An allowed root as it is set (absolute) and with its links resolved. */
export interface AllowedRoot {
  configured: string;
  real: string;
}

/**
 * Where a path leads (followPathWay):
 * - "place": this place inside a root, with every link on the way resolved,
 *   and whether something is there;
 * - "leaves": the way goes through a place outside the roots;
 * - "unknown": a place inside a root could not be looked at (a file in the
 *   place of a folder, a folder that may not be entered, too many links).
 */
export type PathWay =
  | { kind: "place"; path: string; there: boolean }
  | { kind: "leaves" }
  | { kind: "unknown" };

// As many links as Linux follows on one path.
const MAX_LINKS_ON_THE_WAY = 40;

function isAtOrBelow(path: string, folder: string): boolean {
  return folder === "/" || path === folder || path.startsWith(`${folder}/`);
}

/** The names of a path, the last one first. */
function namesLastFirst(path: string): string[] {
  return path
    .split("/")
    .filter((name) => name !== "" && name !== ".")
    .reverse();
}

function defaultReadLink(path: string): Promise<Buffer> {
  return fsPromises.readlink(path, { encoding: "buffer" });
}

/**
 * Follow a path name by name and say whether its way stays in the allowed
 * roots. A path that leaves them is refused wherever it would end, so the
 * answer never depends on what is outside: a link is read only strictly
 * inside a real root, nothing else is looked at anywhere. The folders above a
 * root are stepped through by name, and a root that is set through links is
 * replaced by its real path, so neither needs a look.
 */
export async function followPathWay(
  inputPath: string,
  roots: AllowedRoot[],
  readLink: (path: string) => Promise<Buffer> = defaultReadLink,
): Promise<PathWay> {
  const inside = (path: string) =>
    roots.some(({ real }) => isAtOrBelow(path, real));
  const belowARoot = (path: string) =>
    roots.some(({ real }) => path !== real && isAtOrBelow(path, real));
  const aboveReal = (path: string) =>
    roots.some(({ real }) => isAtOrBelow(real, path));
  const aboveConfigured = (path: string) =>
    roots.some(({ configured }) => isAtOrBelow(configured, path));

  let place = "/";
  let links = 0;
  const ahead = namesLastFirst(resolve(inputPath));
  while (ahead.length > 0) {
    const name = ahead.pop() as string;
    if (name === "..") {
      // Above a root only as it is set, a folder can itself be a link, and
      // then ".." does not lead to the folder its name says.
      if (!inside(place) && !aboveReal(place)) return { kind: "leaves" };
      place = dirname(place);
      continue;
    }
    const next = place === "/" ? `/${name}` : `${place}/${name}`;
    if (!belowARoot(next)) {
      const set = roots.find(({ configured }) => configured === next);
      if (inside(next)) place = next;
      else if (set) place = set.real;
      else if (aboveReal(next) || aboveConfigured(next)) place = next;
      else return { kind: "leaves" };
      continue;
    }
    let target: Buffer;
    try {
      target = await readLink(next);
    } catch (err: unknown) {
      const code = (err as { code?: string }).code;
      if (code === "EINVAL") {
        place = next; // there, and no link
        continue;
      }
      if (code !== "ENOENT") return { kind: "unknown" };
      // Nothing is below a name that is not there, so no link is left to
      // read, and there is no way back up from it.
      if (ahead.includes("..")) return { kind: "leaves" };
      return {
        kind: "place",
        path: [next, ...ahead.reverse()].join("/"),
        there: false,
      };
    }
    links += 1;
    if (links > MAX_LINKS_ON_THE_WAY) return { kind: "unknown" };
    // A name that is not UTF-8 has no spelling as text: as text it would
    // name another entry.
    const text = target.toString("utf8");
    if (!Buffer.from(text, "utf8").equals(target)) return { kind: "leaves" };
    if (text.startsWith("/")) place = "/";
    ahead.push(...namesLastFirst(text));
  }
  return inside(place)
    ? { kind: "place", path: place, there: true }
    : { kind: "leaves" };
}
