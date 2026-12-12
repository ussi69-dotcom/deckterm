// Release metadata check (installer plan, slice 11). The version in
// package.json must have its own heading in CHANGELOG.md ("## [1.2.3]",
// optionally followed by " - <date>"). Before the first release the changelog
// has only "## [Unreleased]", and that alone is fine.
//
// Strict mode (installer plan, slice 12), for the release workflow: with
// --tag <tag> the tag must be "v" followed by package.json's version, and that
// version must have its own heading; "Unreleased" alone does not pass.
//
// Reads only package.json and CHANGELOG.md, uses no network, prints one plain
// line per problem and exits 1 when there is any.
//
//   bun run scripts/check-release-metadata.ts [<folder>] [--tag <tag>]   (default: this repository)
import { readFileSync } from "node:fs";
import { join, resolve } from "node:path";

// Semantic Versioning: 1.2.3, optionally with a pre-release such as -rc.1.
const VERSION_PATTERN = /^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?$/;
const HEADING_PATTERN = /^## \[([^\]]+)\]/gm;

export function checkReleaseMetadata(
  packageJsonText: string,
  changelogText: string,
  options: { tag?: string } = {},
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
  const headings = [...changelogText.matchAll(HEADING_PATTERN)].map((m) => m[1]!.trim());
  if (options.tag !== undefined) {
    const problems: string[] = [];
    if (options.tag !== "v" + version) {
      problems.push(`the tag ${JSON.stringify(options.tag)} does not name package.json's version: it must be "v${version}"`);
    }
    if (!headings.includes(version)) {
      problems.push(`a release needs its own heading: CHANGELOG.md has no heading "## [${version}]"`);
    }
    return problems;
  }
  if (headings.includes(version)) return [];
  // Nothing released yet: only the Unreleased section exists.
  if (headings.length > 0 && headings.every((h) => h === "Unreleased")) return [];
  return [`package.json says version ${version}, but CHANGELOG.md has no heading "## [${version}]"`];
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
    problems.push(...checkReleaseMetadata(packageJsonText, changelogText, tag === undefined ? {} : { tag }));
  }
  for (const problem of problems) console.error(problem);
  process.exit(problems.length ? 1 : 0);
}
