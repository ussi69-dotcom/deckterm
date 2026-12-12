import { expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { checkReleaseMetadata } from "./check-release-metadata";

// The release metadata check (installer plan, slice 11): package.json's
// version must have a heading in CHANGELOG.md. Before the first release the
// changelog has only an Unreleased section, and that alone is fine.

const pkg = (version: unknown) => JSON.stringify({ name: "deckterm", version });
const changelog = (...headings: string[]) =>
  ["# Changelog", "", ...headings.flatMap((h) => [h, "", "- A change.", ""])].join("\n");

test("a version with its own heading passes", () => {
  expect(
    checkReleaseMetadata(pkg("1.0.0-rc.1"), changelog("## [Unreleased]", "## [1.0.0-rc.1] - 2026-12-20")),
  ).toEqual([]);
});

test("a heading without a date passes too", () => {
  expect(checkReleaseMetadata(pkg("1.2.0"), changelog("## [1.2.0]", "## [1.1.0] - 2026-12-01"))).toEqual([]);
});

test("a version with no heading fails with one plain line", () => {
  const problems = checkReleaseMetadata(pkg("1.1.0"), changelog("## [Unreleased]", "## [1.0.0] - 2026-12-20"));
  expect(problems).toEqual([
    'package.json says version 1.1.0, but CHANGELOG.md has no heading "## [1.1.0]"',
  ]);
});

test("a version that appears only in the text, not as a heading, fails", () => {
  const text = changelog("## [Unreleased]", "## [1.0.0] - 2026-12-20") + "\nSee 1.1.0 for more.\n### [1.1.0]\n";
  expect(checkReleaseMetadata(pkg("1.1.0"), text)).toHaveLength(1);
});

test("Unreleased alone is fine before the first release", () => {
  expect(checkReleaseMetadata(pkg("1.0.0"), changelog("## [Unreleased]"))).toEqual([]);
});

test("a changelog with no Unreleased heading and no version heading fails", () => {
  expect(checkReleaseMetadata(pkg("1.0.0"), "# Changelog\n\nNothing yet.\n")).toEqual([
    'package.json says version 1.0.0, but CHANGELOG.md has no heading "## [1.0.0]"',
  ]);
});

test("a missing or malformed version is reported, one line each", () => {
  expect(checkReleaseMetadata(pkg(undefined), changelog("## [Unreleased]"))).toEqual([
    "package.json has no version",
  ]);
  expect(checkReleaseMetadata(pkg("v1.0"), changelog("## [Unreleased]"))).toEqual([
    'package.json version "v1.0" is not a version number like 1.2.3 or 1.0.0-rc.1',
  ]);
  expect(checkReleaseMetadata("{ not json", changelog("## [Unreleased]"))).toEqual([
    "package.json is not valid JSON",
  ]);
});

test("the command exits 1 with one line per problem, and 0 when all is well", async () => {
  const script = resolve(import.meta.dir, "check-release-metadata.ts");
  const dir = mkdtempSync(join(tmpdir(), "release-metadata-"));
  try {
    writeFileSync(join(dir, "package.json"), pkg("2.0.0"));
    const run = async () => {
      const child = Bun.spawn([process.execPath, script, dir], { stdout: "pipe", stderr: "pipe" });
      const [out, err, code] = await Promise.all([
        new Response(child.stdout).text(),
        new Response(child.stderr).text(),
        child.exited,
      ]);
      return { out, err, code };
    };
    let result = await run();
    expect(result.code).toBe(1);
    expect(result.err.trim()).toBe("CHANGELOG.md is missing or cannot be read");

    writeFileSync(join(dir, "CHANGELOG.md"), changelog("## [Unreleased]", "## [1.0.0] - 2026-12-20"));
    result = await run();
    expect(result.code).toBe(1);
    expect(result.err.trim()).toBe('package.json says version 2.0.0, but CHANGELOG.md has no heading "## [2.0.0]"');

    writeFileSync(join(dir, "CHANGELOG.md"), changelog("## [Unreleased]", "## [2.0.0] - 2026-12-21"));
    result = await run();
    expect(result.code).toBe(0);
    expect(result.err).toBe("");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("this repository passes its own check", async () => {
  const child = Bun.spawn([process.execPath, resolve(import.meta.dir, "check-release-metadata.ts")], {
    stdout: "pipe",
    stderr: "pipe",
  });
  expect(await child.exited).toBe(0);
});
