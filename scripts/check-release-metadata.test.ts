import { expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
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

// A checkout's release id is a version, a dash and the commit's hex digits, and
// the upgrade never orders such an id. A published version of that form would
// not be ordered either, so no release may carry one.

const checkoutForm = (version: string) =>
  'package.json version "' + version + '" has the form of a git checkout\'s release id: ' +
  "a version that ends in a dash and 7 to 40 hex digits is kept for installs made from a checkout, which an upgrade never orders as older or newer";

test("a version that has the form of a checkout's release id is refused with the reason, with and without a tag", () => {
  for (const version of ["2.0.0-20261224", "1.0.0-rc.1-deadbeef", "1.0.0-0123456789ab"]) {
    const text = changelog("## [Unreleased]", "## [" + version + "] - 2026-12-24");
    expect(checkReleaseMetadata(pkg(version), text)).toEqual([checkoutForm(version)]);
    expect(checkReleaseMetadata(pkg(version), text, { tag: "v" + version })).toEqual([checkoutForm(version)]);
  }
});

test("versions in use, and the version of this repository, do not have that form and pass", () => {
  const own = JSON.parse(readFileSync(resolve(import.meta.dir, "..", "package.json"), "utf8")).version as string;
  for (const version of ["1.0.0", "1.0.0-rc.19", "1.0.0-rc.20", "1.0.0-beta.2", own]) {
    const text = changelog("## [Unreleased]", "## [" + version + "] - 2026-12-24");
    expect(checkReleaseMetadata(pkg(version), text)).toEqual([]);
    expect(checkReleaseMetadata(pkg(version), text, { tag: "v" + version })).toEqual([]);
  }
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

// Strict mode (installer plan, slice 12): the release workflow passes the
// pushed tag. The tag must name package.json's version and that version must
// have its own heading; "Unreleased" alone no longer passes.

test("strict: a tag that names the version, which has its own heading, passes", () => {
  expect(
    checkReleaseMetadata(pkg("1.0.0-rc.1"), changelog("## [Unreleased]", "## [1.0.0-rc.1] - 2026-12-20"), {
      tag: "v1.0.0-rc.1",
    }),
  ).toEqual([]);
});

test("strict: Unreleased alone does not pass for a tag", () => {
  expect(checkReleaseMetadata(pkg("1.0.0"), changelog("## [Unreleased]"), { tag: "v1.0.0" })).toEqual([
    'a release needs its own heading: CHANGELOG.md has no heading "## [1.0.0]"',
  ]);
});

test("strict: a tag that does not name package.json's version fails", () => {
  const text = changelog("## [Unreleased]", "## [1.0.0] - 2026-12-20");
  expect(checkReleaseMetadata(pkg("1.0.0"), text, { tag: "v1.0.1" })).toEqual([
    'the tag "v1.0.1" does not name package.json\'s version: it must be "v1.0.0"',
  ]);
  expect(checkReleaseMetadata(pkg("1.0.0"), text, { tag: "1.0.0" })).toHaveLength(1);
  expect(checkReleaseMetadata(pkg("1.0.0"), text, { tag: "v1.0.0-rc.1" })).toHaveLength(1);
});

test("strict: the command takes --tag and exits 1 with one line per problem", async () => {
  const script = resolve(import.meta.dir, "check-release-metadata.ts");
  const dir = mkdtempSync(join(tmpdir(), "release-metadata-strict-"));
  try {
    writeFileSync(join(dir, "package.json"), pkg("2.0.0"));
    writeFileSync(join(dir, "CHANGELOG.md"), changelog("## [Unreleased]"));
    const run = async (...args: string[]) => {
      const child = Bun.spawn([process.execPath, script, ...args], { stdout: "pipe", stderr: "pipe" });
      const [err, code] = await Promise.all([new Response(child.stderr).text(), child.exited]);
      return { err, code };
    };
    // Without --tag, Unreleased alone passes as before.
    expect(await run(dir)).toEqual({ err: "", code: 0 });
    let result = await run(dir, "--tag", "v2.0.0");
    expect(result.code).toBe(1);
    expect(result.err.trim()).toBe('a release needs its own heading: CHANGELOG.md has no heading "## [2.0.0]"');
    result = await run("--tag", "v2.0.1", dir);
    expect(result.code).toBe(1);
    expect(result.err.trim().split("\n")).toHaveLength(2);
    writeFileSync(join(dir, "CHANGELOG.md"), changelog("## [Unreleased]", "## [2.0.0] - 2026-12-21"));
    expect(await run(dir, "--tag", "v2.0.0")).toEqual({ err: "", code: 0 });
    result = await run(dir, "--tag");
    expect(result.code).toBe(1);
    expect(result.err.trim()).toBe("--tag needs a value, such as --tag v1.0.0-rc.1");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});


// Release download lines (guided install, 13 December 2026): the install guide
// and the README show how to download one named release. Every version named in
// such a line (a line that names deckterm-<version>.tar.gz or
// /releases/download/v<version>/; a command continued with a backslash counts as
// one line) must be package.json's version, so a release commit that forgets the
// snippet fails the same check as a missing changelog heading.

const GUIDE = "docs/install-dedicated-server.md";
const okHeadings = changelog("## [Unreleased]", "## [1.0.0-rc.2] - 2026-12-13");
const downloadDoc = (version: string, tagVersion = version) =>
  [
    "# Install",
    "",
    "~~~bash",
    "cd ~",
    "curl -fLO https://github.com/example/deckterm/releases/download/v" + version + "/deckterm-" + version + ".tar.gz",
    "curl -fLO https://github.com/example/deckterm/releases/download/v" + version + "/SHA256SUMS",
    "sha256sum -c SHA256SUMS",
    "gh attestation verify deckterm-" + version + ".tar.gz --repo example/deckterm \\",
    "  --signer-workflow example/deckterm/.github/workflows/release.yml \\",
    "  --source-ref refs/tags/v" + tagVersion + " --deny-self-hosted-runners",
    "tar -xzf deckterm-" + version + ".tar.gz && cd deckterm-" + version,
    "~~~",
  ].join("\n");

test("download lines: the install guide's lines with package.json's version pass", () => {
  expect(checkReleaseMetadata(pkg("1.0.0-rc.2"), okHeadings, { documents: { [GUIDE]: downloadDoc("1.0.0-rc.2") } })).toEqual([]);
});

test("download lines: an archive or download address with another version fails, one line per version and line", () => {
  const stale = downloadDoc("1.0.0-rc.1");
  expect(checkReleaseMetadata(pkg("1.0.0-rc.2"), okHeadings, { documents: { [GUIDE]: stale } })).toEqual([
    GUIDE + ", line 5: a release download line names version 1.0.0-rc.1, but package.json says 1.0.0-rc.2; update the line",
    GUIDE + ", line 6: a release download line names version 1.0.0-rc.1, but package.json says 1.0.0-rc.2; update the line",
    GUIDE + ", line 8: a release download line names version 1.0.0-rc.1, but package.json says 1.0.0-rc.2; update the line",
    GUIDE + ", line 11: a release download line names version 1.0.0-rc.1, but package.json says 1.0.0-rc.2; update the line",
  ]);
});

test("download lines: a command continued with a backslash is one line, so a stale tag on a later line fails", () => {
  expect(checkReleaseMetadata(pkg("1.0.0-rc.2"), okHeadings, { documents: { "README.md": downloadDoc("1.0.0-rc.2", "1.0.0-rc.1") } })).toEqual([
    "README.md, line 8: a release download line names version 1.0.0-rc.1, but package.json says 1.0.0-rc.2; update the line",
  ]);
});

test("download lines: a placeholder, a file with no download line, a missing file and versions in other lines pass", () => {
  const text = [
    "It downloads deckterm-<version>.tar.gz and SHA256SUMS.",
    "bash upgrade.sh --archive <folder>/deckterm-<version>.tar.gz --sums <folder>/SHA256SUMS",
    "Bun 1.4.5 at the time of writing; DeckTerm 0.9.0 was older.",
  ].join("\n");
  expect(checkReleaseMetadata(pkg("1.0.0-rc.2"), okHeadings, { documents: { [GUIDE]: text, "README.md": "# DeckTerm\n", "OTHER.md": null } })).toEqual([]);
});

test("download lines: strict mode for a tag checks them too", () => {
  expect(
    checkReleaseMetadata(pkg("1.0.0-rc.2"), okHeadings, { tag: "v1.0.0-rc.2", documents: { [GUIDE]: downloadDoc("1.0.0-rc.1") } }),
  ).toHaveLength(4);
  expect(checkReleaseMetadata(pkg("1.0.0-rc.2"), okHeadings, { tag: "v1.0.0-rc.2", documents: { [GUIDE]: downloadDoc("1.0.0-rc.2") } })).toEqual([]);
});

test("download lines: the command reads the install guide and README.md of the folder, and a folder without them passes", async () => {
  const script = resolve(import.meta.dir, "check-release-metadata.ts");
  const dir = mkdtempSync(join(tmpdir(), "release-metadata-docs-"));
  try {
    writeFileSync(join(dir, "package.json"), pkg("1.0.0-rc.2"));
    writeFileSync(join(dir, "CHANGELOG.md"), okHeadings);
    const run = async (...args: string[]) => {
      const child = Bun.spawn([process.execPath, script, dir, ...args], { stdout: "pipe", stderr: "pipe" });
      const [err, code] = await Promise.all([new Response(child.stderr).text(), child.exited]);
      return { err, code };
    };
    expect(await run()).toEqual({ err: "", code: 0 });
    mkdirSync(join(dir, "docs"));
    writeFileSync(join(dir, GUIDE), downloadDoc("1.0.0-rc.1"));
    let result = await run();
    expect(result.code).toBe(1);
    expect(result.err.trim().split("\n")).toHaveLength(4);
    expect(result.err).toContain(GUIDE + ", line 5: ");
    expect((await run("--tag", "v1.0.0-rc.2")).code).toBe(1);
    writeFileSync(join(dir, GUIDE), downloadDoc("1.0.0-rc.2"));
    writeFileSync(join(dir, "README.md"), "curl -fLO https://github.com/example/deckterm/releases/download/v1.0.0-rc.1/SHA256SUMS\n");
    result = await run();
    expect(result.code).toBe(1);
    expect(result.err.trim()).toBe("README.md, line 1: a release download line names version 1.0.0-rc.1, but package.json says 1.0.0-rc.2; update the line");
    writeFileSync(join(dir, "README.md"), "# DeckTerm\n");
    expect(await run()).toEqual({ err: "", code: 0 });
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});


// Round 2 of the review: a continued line is read as the shell reads it (the
// backslash and the line break go, nothing takes their place), and the archive
// name counts only as a name of its own, not inside another one.

test("download lines: a version split across a backslash break is seen, and the next line's own spaces stay", () => {
  const split = "curl -fLO https://github.com/example/deckterm/releases/download/v1.2.3/deckterm-1.2.\\\n4.tar.gz\n";
  expect(checkReleaseMetadata(pkg("1.2.3"), changelog("## [1.2.3]"), { documents: { README: split } })).toEqual([
    "README, line 1: a release download line names version 1.2.4, but package.json says 1.2.3; update the line",
  ]);
  const indented = "gh attestation verify deckterm-1.2.3.tar.gz \\\n  --source-ref refs/tags/v1.2.4\n";
  expect(checkReleaseMetadata(pkg("1.2.3"), changelog("## [1.2.3]"), { documents: { README: indented } })).toHaveLength(1);
  // Two backslashes are one escaped backslash: the line ends there.
  const escaped = "curl -fLO https://github.com/example/deckterm/releases/download/v1.2.3/deckterm-1.2.3.tar.gz \\\\\n--source-ref refs/tags/v1.2.4\n";
  expect(checkReleaseMetadata(pkg("1.2.3"), changelog("## [1.2.3]"), { documents: { README: escaped } })).toEqual([]);
});

test("download lines: the archive name counts only on its own, not inside another name", () => {
  const check = (line: string) => checkReleaseMetadata(pkg("1.2.3"), changelog("## [1.2.3]"), { documents: { README: line + "\n" } });
  expect(check("curl -O https://example.org/mydeckterm-9.0.0.tar.gz")).toEqual([]);
  expect(check("curl -O https://example.org/my_deckterm-9.0.0.tar.gz")).toEqual([]);
  expect(check("curl -O https://example.org/x-deckterm-9.0.0.tar.gz")).toEqual([]);
  expect(check("curl -O https://example.org/deckterm-9.0.0.tar.gz")).toHaveLength(1);
  expect(check("tar -xzf  deckterm-9.0.0.tar.gz")).toHaveLength(1);
  expect(check("deckterm-9.0.0.tar.gz is the archive")).toHaveLength(1);
});
