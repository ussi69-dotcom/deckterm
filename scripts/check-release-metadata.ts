// Release metadata check (installer plan, slice 11). The version in
// package.json must have its own heading in CHANGELOG.md ("## [1.2.3]",
// optionally followed by " - <date>"). Before the first release the changelog
// has only "## [Unreleased]", and that alone is fine. The version may not end in
// a dash and 7 to 40 hex digits: that form is a git checkout's release id
// (scripts/release-version.ts), which an upgrade never orders.
//
// Strict mode (installer plan, slice 12), for the release workflow: with
// --tag <tag> the tag must be "v" followed by package.json's version, and that
// version must have its own heading; "Unreleased" alone does not pass.
//
// Release download lines (guided install), in both modes: the install guide
// (docs/install-dedicated-server.md) and README.md show how to download one
// named release. In a line that names deckterm-<version>.tar.gz or
// /releases/download/v<version>/ (a command continued with a backslash counts
// as one line, joined as the shell joins it), every version named must be
// package.json's version. A file
// without such a line, or no file at all, passes.
//
// Reads only package.json, CHANGELOG.md and those two documents, uses no
// network, prints one plain line per problem and exits 1 when there is any.
//
//   bun run scripts/check-release-metadata.ts [<folder>] [--tag <tag>]   (default: this repository)
import { readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { CHECKOUT_FORM_REFUSAL, isCheckoutReleaseId } from "./release-version";

// Semantic Versioning: 1.2.3, optionally with a pre-release such as -rc.1.
const VERSION_PATTERN = /^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?$/;
const HEADING_PATTERN = /^## \[([^\]]+)\]/gm;
/** A release download line: it names the archive (as a name of its own, not
 *  inside another one such as mydeckterm-...) or a download address. */
const DOWNLOAD_LINE_PATTERN =
  /(?<![A-Za-z0-9_-])deckterm-\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+?)?\.tar\.gz|\/releases\/download\/v\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?\//;
/** Every version a line names (after ".tar.gz" is taken out), with or without "v". */
const VERSION_IN_LINE_PATTERN = /(?<![0-9A-Za-z.])v?(\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]*[0-9A-Za-z])?)(?![0-9A-Za-z]|\.[0-9])/g;
/** The documents the command checks, relative to the repository folder. */
export const DOWNLOAD_DOCUMENTS = ["docs/install-dedicated-server.md", "README.md"] as const;

/** Whether the shell continues a line on the next: it ends with an odd
 *  number of backslashes (two are one escaped backslash). */
function continues(line: string): boolean {
  let count = 0;
  while (count < line.length && line[line.length - 1 - count] === "\\") count++;
  return count % 2 === 1;
}

/** The release download lines of one document that name another version than
 *  package.json's, one problem per line and version. */
export function checkDownloadLines(version: string, name: string, text: string): string[] {
  const problems: string[] = [];
  const physical = text.split("\n");
  for (let i = 0; i < physical.length; i++) {
    const first = i + 1;
    let line = physical[i]!;
    // A command continued with a backslash is one line, joined as the shell
    // joins it: the backslash and the line break go, nothing takes their
    // place, and the next line keeps its own leading spaces.
    while (continues(line) && i + 1 < physical.length) line = line.slice(0, -1) + physical[++i];
    if (!DOWNLOAD_LINE_PATTERN.test(line)) continue;
    const named = new Set([...line.replace(/\.tar\.gz/g, " ").matchAll(VERSION_IN_LINE_PATTERN)].map((m) => m[1]!));
    for (const other of named) {
      if (other !== version) {
        problems.push(`${name}, line ${first}: a release download line names version ${other}, but package.json says ${version}; update the line`);
      }
    }
  }
  return problems;
}

export function checkReleaseMetadata(
  packageJsonText: string,
  changelogText: string,
  options: { tag?: string; documents?: Record<string, string | null> } = {},
): string[] {
  let pkg: unknown;
  try {
    pkg = JSON.parse(packageJsonText);
  } catch {
    return ["package.json is not valid JSON"];
  }
  const version = (pkg as { version?: unknown } | null)?.version;
  if (typeof version !== "string" || version === "") return ["package.json has no version"];
  if (!VERSION_PATTERN.test(version)) {
    return [`package.json version "${version}" is not a version number like 1.2.3 or 1.0.0-rc.1`];
  }
  if (isCheckoutReleaseId(version)) return [`package.json version "${version}" ${CHECKOUT_FORM_REFUSAL}`];
  const headings = [...changelogText.matchAll(HEADING_PATTERN)].map((m) => m[1]!.trim());
  const documents = Object.entries(options.documents ?? {}).flatMap(([name, text]) =>
    text === null ? [] : checkDownloadLines(version, name, text),
  );
  if (options.tag !== undefined) {
    const problems: string[] = [];
    if (options.tag !== "v" + version) {
      problems.push(`the tag ${JSON.stringify(options.tag)} does not name package.json's version: it must be "v${version}"`);
    }
    if (!headings.includes(version)) {
      problems.push(`a release needs its own heading: CHANGELOG.md has no heading "## [${version}]"`);
    }
    return [...problems, ...documents];
  }
  if (headings.includes(version)) return documents;
  // Nothing released yet: only the Unreleased section exists.
  if (headings.length > 0 && headings.every((h) => h === "Unreleased")) return documents;
  return [`package.json says version ${version}, but CHANGELOG.md has no heading "## [${version}]"`, ...documents];
}

if (import.meta.main) {
  const args = process.argv.slice(2);
  let tag: string | undefined;
  const tagAt = args.indexOf("--tag");
  if (tagAt !== -1) {
    tag = args[tagAt + 1];
    if (tag === undefined) {
      console.error("--tag needs a value, such as --tag v1.0.0-rc.1");
      process.exit(1);
    }
    args.splice(tagAt, 2);
  }
  if (args.length > 1 || args.some((arg) => arg.startsWith("--"))) {
    console.error("Usage: bun run scripts/check-release-metadata.ts [<folder>] [--tag <tag>]");
    process.exit(1);
  }
  const root = resolve(args[0] ?? join(import.meta.dir, ".."));
  const read = (name: string): string | null => {
    try {
      return readFileSync(join(root, name), "utf8");
    } catch {
      return null;
    }
  };
  const packageJsonText = read("package.json");
  const changelogText = read("CHANGELOG.md");
  const problems: string[] = [];
  if (packageJsonText === null) problems.push("package.json is missing or cannot be read");
  if (changelogText === null) problems.push("CHANGELOG.md is missing or cannot be read");
  if (packageJsonText !== null && changelogText !== null) {
    const documents = Object.fromEntries(DOWNLOAD_DOCUMENTS.map((name) => [name, read(name)]));
    problems.push(...checkReleaseMetadata(packageJsonText, changelogText, tag === undefined ? { documents } : { tag, documents }));
  }
  for (const problem of problems) console.error(problem);
  process.exit(problems.length ? 1 : 0);
}
