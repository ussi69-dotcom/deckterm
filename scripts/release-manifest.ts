// Release manifest (installer plan, slice 12): the list of every file of a
// release archive with its SHA-256, kept in the archive as MANIFEST.sha256.
// scripts/build-release.ts writes it; scripts/deploy_release.sh runs
// "verify" before it copies such a release and again on its copy, and
// refuses the release when anything differs.
//
// Format: one line per file, "<64 lowercase hex>  <relative path>", in the
// byte order of the paths, ending with a newline; the same text sha256sum
// writes, so "sha256sum -c MANIFEST.sha256" also reads it. The manifest does
// not list itself. Paths are relative, use "/" between names, and contain no
// empty name, no "." or "..", no backslash and no control character; they are
// compared byte for byte (no Unicode normalisation).
//
// What a release tree may hold: regular files and folders. A link of any kind
// (even one that stays inside the tree), a socket, a pipe or a device, a name
// that is not valid UTF-8 and an empty folder are refused. The builder emits
// none of them, so the verifier is stricter than the installer's release-tree
// walk, which accepts links that stay inside the release.
//
//   bun --no-env-file scripts/release-manifest.ts verify <folder>
//
// prints nothing and exits 0 when the folder matches its MANIFEST.sha256;
// otherwise it prints one line per problem (the first 20) and exits 1.
import { createHash } from "node:crypto";
import { lstatSync, readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";

export const MANIFEST_NAME = "MANIFEST.sha256";

const LINE_PATTERN = /^([0-9a-f]{64}) {2}(.+)$/;
const MAX_MANIFEST_BYTES = 64 * 1024 * 1024;

/** Why a path cannot be held by a manifest, or null when it can. */
export function manifestPathProblem(path: string): string | null {
  if (path === "") return "is empty";
  if (path.startsWith("/")) return "is an absolute path";
  // Backslash and control characters: sha256sum would escape them, and a
  // line break would end the line.
  if (/[\\\u0000-\u001f\u007f]/.test(path)) return "contains a backslash or a control character";
  for (const name of path.split("/")) {
    if (name === "") return "has an empty name (a leading, trailing or double /)";
    if (name === "." || name === "..") return 'has a "." or ".." name';
  }
  return null;
}

function byteOrder(a: string, b: string): number {
  return Buffer.compare(Buffer.from(a, "utf8"), Buffer.from(b, "utf8"));
}

export function sha256Of(path: string): string {
  return createHash("sha256").update(readFileSync(path)).digest("hex");
}

/** Lists every regular file under dir (relative paths, "/" between names) and
 *  every problem: links, other kinds of entries, names that are not UTF-8 or
 *  that a manifest cannot hold, empty folders and entries that cannot be read. */
export function listTree(dir: string): { files: string[]; problems: string[] } {
  const files: string[] = [];
  const problems: string[] = [];
  const walk = (rel: string) => {
    const abs = rel ? join(dir, rel) : dir;
    let names: Buffer[];
    try {
      names = readdirSync(abs, { encoding: "buffer" });
    } catch (err) {
      problems.push("cannot be listed (" + ((err as NodeJS.ErrnoException)?.code ?? "error") + "): " + JSON.stringify(rel || "."));
      return;
    }
    if (names.length === 0 && rel) {
      problems.push("is an empty folder: " + JSON.stringify(rel));
      return;
    }
    for (const entry of names) {
      const raw = Buffer.from(entry);
      const name = raw.toString("utf8");
      const childRel = rel ? rel + "/" + name : name;
      if (!Buffer.from(name, "utf8").equals(raw)) {
        problems.push("has a name that is not valid UTF-8: " + JSON.stringify(childRel));
        continue;
      }
      const why = manifestPathProblem(childRel);
      if (why) {
        problems.push("has a name a manifest cannot hold (" + why + "): " + JSON.stringify(childRel));
        continue;
      }
      let info;
      try {
        info = lstatSync(join(dir, childRel));
      } catch (err) {
        problems.push("cannot be checked (" + ((err as NodeJS.ErrnoException)?.code ?? "error") + "): " + JSON.stringify(childRel));
        continue;
      }
      if (info.isSymbolicLink()) problems.push("is a link (a release archive holds none): " + JSON.stringify(childRel));
      else if (info.isDirectory()) walk(childRel);
      else if (info.isFile()) files.push(childRel);
      else problems.push("is not a file or a folder: " + JSON.stringify(childRel));
    }
  };
  walk("");
  files.sort(byteOrder);
  return { files, problems };
}

/** The manifest text for dir (every regular file except the manifest
 *  itself). Throws when the tree holds anything a manifest cannot describe. */
export function buildManifestText(dir: string): string {
  const { files, problems } = listTree(dir);
  if (problems.length) throw new Error("cannot write a manifest:\n" + problems.join("\n"));
  return files
    .filter((path) => path !== MANIFEST_NAME)
    .map((path) => sha256Of(join(dir, path)) + "  " + path + "\n")
    .join("");
}

/** Reads a manifest's text into path -> hash, or the reasons it is malformed. */
export function parseManifest(text: string): { entries: Map<string, string>; problems: string[] } {
  const entries = new Map<string, string>();
  const problems: string[] = [];
  if (text === "") problems.push("the manifest is empty");
  else if (!text.endsWith("\n")) problems.push("the manifest does not end with a line break");
  const lines = text.endsWith("\n") ? text.slice(0, -1).split("\n") : text.split("\n");
  let previous: string | null = null;
  lines.forEach((line, index) => {
    if (text === "") return;
    const match = LINE_PATTERN.exec(line);
    if (!match) {
      problems.push("manifest line " + (index + 1) + ' is not "<sha256>  <path>"');
      return;
    }
    const [, hash, path] = match as unknown as [string, string, string];
    const why = manifestPathProblem(path);
    if (why) problems.push("manifest line " + (index + 1) + " names a path that " + why + ": " + JSON.stringify(path));
    else if (path === MANIFEST_NAME) problems.push("manifest line " + (index + 1) + " lists the manifest itself");
    else if (previous !== null && byteOrder(previous, path) >= 0) {
      problems.push("manifest line " + (index + 1) + " is out of order or repeats a path: " + JSON.stringify(path));
    } else entries.set(path, hash);
    previous = path;
  });
  return { entries, problems };
}

/** Every way dir differs from the MANIFEST.sha256 inside it; empty when it
 *  matches exactly. */
export function verifyTree(dir: string): string[] {
  const manifestPath = join(dir, MANIFEST_NAME);
  let info;
  try {
    info = lstatSync(manifestPath);
  } catch (err) {
    return [MANIFEST_NAME + " cannot be read (" + ((err as NodeJS.ErrnoException)?.code ?? "error") + ")"];
  }
  if (!info.isFile()) return [MANIFEST_NAME + " is not a regular file (a link or a folder)"];
  if (info.size > MAX_MANIFEST_BYTES) return [MANIFEST_NAME + " is larger than " + MAX_MANIFEST_BYTES + " bytes"];
  const raw = readFileSync(manifestPath);
  const text = raw.toString("utf8");
  if (!Buffer.from(text, "utf8").equals(raw)) return [MANIFEST_NAME + " is not valid UTF-8"];
  const parsed = parseManifest(text);
  const { files, problems } = listTree(dir);
  const out = [...parsed.problems, ...problems];
  const onDisk = new Set(files.filter((path) => path !== MANIFEST_NAME));
  for (const [path, hash] of parsed.entries) {
    if (!onDisk.has(path)) out.push("missing: " + JSON.stringify(path));
    else if (sha256Of(join(dir, path)) !== hash) out.push("different from the manifest: " + JSON.stringify(path));
  }
  for (const path of onDisk) {
    if (!parsed.entries.has(path)) out.push("not in the manifest: " + JSON.stringify(path));
  }
  return out;
}

if (import.meta.main) {
  const [command, dir, ...rest] = process.argv.slice(2);
  if (command !== "verify" || !dir || rest.length > 0) {
    console.error("Usage: bun --no-env-file scripts/release-manifest.ts verify <folder>");
    process.exit(2);
  }
  const problems = verifyTree(dir);
  const shown = 20;
  for (const problem of problems.slice(0, shown)) console.error("  " + problem);
  if (problems.length > shown) console.error("  ... and " + (problems.length - shown) + " more");
  process.exit(problems.length ? 1 : 0);
}
