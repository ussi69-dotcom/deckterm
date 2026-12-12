// Release metadata check (installer plan, slice 11). The version in
// package.json must have its own heading in CHANGELOG.md ("## [1.2.3]",
// optionally followed by " - <date>"). Before the first release the changelog
// has only "## [Unreleased]", and that alone is fine.
//
// Reads only package.json and CHANGELOG.md, uses no network, prints one plain
// line per problem and exits 1 when there is any.
//
//   bun run scripts/check-release-metadata.ts [<folder>]   (default: this repository)
import { readFileSync } from "node:fs";
import { join, resolve } from "node:path";

// Semantic Versioning: 1.2.3, optionally with a pre-release such as -rc.1.
const VERSION_PATTERN = /^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?$/;
const HEADING_PATTERN = /^## \[([^\]]+)\]/gm;

export function checkReleaseMetadata(packageJsonText: string, changelogText: string): string[] {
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
  const headings = [...changelogText.matchAll(HEADING_PATTERN)].map((m) => m[1]!.trim());
  if (headings.includes(version)) return [];
  // Nothing released yet: only the Unreleased section exists.
  if (headings.length > 0 && headings.every((h) => h === "Unreleased")) return [];
  return [`package.json says version ${version}, but CHANGELOG.md has no heading "## [${version}]"`];
}

if (import.meta.main) {
  const root = resolve(process.argv[2] ?? join(import.meta.dir, ".."));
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
    problems.push(...checkReleaseMetadata(packageJsonText, changelogText));
  }
  for (const problem of problems) console.error(problem);
  process.exit(problems.length ? 1 : 0);
}
