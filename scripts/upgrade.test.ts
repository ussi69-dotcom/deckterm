// Installer plan, slice 13: scripts/upgrade.sh and scripts/rollback.sh, run
// in a temporary home folder. The running release's driver and rollback
// script, systemctl, flock, curl and gh are stand-ins that only write to a log
// in that folder: no test calls GitHub, binds a port, starts a service or
// runs a real release driver.
import { afterEach, describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import {
  chmodSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  readlinkSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { isOlderVersion } from "./install-record";

const repoRoot = resolve(import.meta.dir, "..");
const UPGRADE = join(repoRoot, "scripts", "upgrade.sh");
const ROLLBACK = join(repoRoot, "scripts", "rollback.sh");
const boxes: string[] = [];

afterEach(() => {
  for (const dir of boxes.splice(0)) rmSync(dir, { recursive: true, force: true });
});

const sha256 = (data: string | Buffer) => createHash("sha256").update(data).digest("hex");

function tool(path: string, body: string) {
  writeFileSync(path, "#!/usr/bin/env bash\n" + body + "\n");
  chmodSync(path, 0o755);
}

// The real commands the scripts use, and nothing else from the system: the
// host's own gh must not be found.
const SYSTEM_TOOLS = [
  "bash", "tar", "gzip", "sha256sum", "mktemp", "chmod", "cp", "stat", "rm", "rmdir", "mkdir",
  "readlink", "dirname", "basename", "grep", "sed", "id", "env", "cat", "ln", "ls", "sort", "printf",
  "head", "touch", "mv",
];

const BOX = 'box=$(cd "$HOME/.." && pwd)';

// The running release's driver: logs its arguments, folder and environment,
// then does what a successful driver does to the links.
const FAKE_DRIVER = [
  "# Understands REQUIRE_RELEASE_MANIFEST (a release-archive driver).",
  "set -euo pipefail",
  BOX,
  "{ printf 'ARGS %s\\n' \"$*\"; printf 'PWD %s\\n' \"$(pwd -P)\"; env | sort; } >\"$box/log/driver.log\"",
  "ls -A \"$SOURCE_DIR\" >\"$box/log/driver-source.txt\"",
  "code=$(cat \"$box/driver-exit\" 2>/dev/null || echo 0)",
  "if [[ \"$code\" != 0 ]]; then echo \"driver: failing on purpose\" >&2; exit \"$code\"; fi",
  "id=$1",
  "mkdir \"$RELEASES_DIR/$id\"",
  "cp -a \"$SOURCE_DIR\"/. \"$RELEASES_DIR/$id\"/",
  "printf '%s\\n' \"$id\" >\"$RELEASES_DIR/$id/RELEASE_ID\"",
  "ln -sfnT \"$(readlink -f \"$CURRENT_LINK\")\" \"$PREVIOUS_LINK\"",
  "ln -sfnT \"$RELEASES_DIR/$id\" \"$CURRENT_LINK\"",
  "echo \"Verified: DeckTerm is serving release $id.\"",
].join("\n");

const FAKE_ROLLBACK = [
  "set -euo pipefail",
  BOX,
  "{ printf 'ARGS %s\\n' \"$*\"; printf 'PWD %s\\n' \"$(pwd -P)\"; env | sort; } >\"$box/log/rollback.log\"",
  "code=$(cat \"$box/rollback-exit\" 2>/dev/null || echo 0)",
  "if [[ \"$code\" != 0 ]]; then echo \"rollback: failing on purpose\" >&2; exit \"$code\"; fi",
  "old=$(readlink -f \"$CURRENT_LINK\")",
  "if [[ $# -eq 1 ]]; then target=\"$RELEASES_DIR/$1\"; else target=$(readlink -f \"$PREVIOUS_LINK\"); fi",
  "ln -sfnT \"$target\" \"$CURRENT_LINK\"",
  "ln -sfnT \"$old\" \"$PREVIOUS_LINK\"",
  "echo \"Verified: DeckTerm is back on release $(basename \"$target\").\"",
].join("\n");

// What the incoming release's own scripts would do if anything ran them.
const INCOMING_DRIVER = BOX + "\ntouch \"$box/INCOMING-CODE-RAN\"; exit 0";

const PORT = 4391;
const CANDIDATE = 4392;
const RECORD = {
  version: "1.0.0",
  port: PORT,
  candidatePort: CANDIDATE,
  unit: "deckterm.service",
  publishMode: "cloudflare-access",
  tmuxPath: "/usr/bin/tmux",
  installedAt: "2026-12-12T10:00:00.000Z",
  backupInstalled: false,
  createdFiles: [],
};

// bunVersion: the text of the release's .bun-version. By default it names the
// Bun that runs this test, which is also the one in the sandbox's ~/.bun.
// null: a release without the file.
function installRelease(releases: string, id: string, bunVersion: string | null = Bun.version + "\n") {
  const dir = join(releases, id);
  mkdirSync(join(dir, "scripts"), { recursive: true });
  writeFileSync(join(dir, "RELEASE_ID"), id + "\n");
  if (bunVersion !== null) writeFileSync(join(dir, ".bun-version"), bunVersion);
  tool(join(dir, "scripts", "deploy_release.sh"), FAKE_DRIVER);
  tool(join(dir, "scripts", "rollback_release.sh"), FAKE_ROLLBACK);
  return dir;
}

function sandbox(opts: { gh?: boolean } = {}) {
  const root = mkdtempSync(join(tmpdir(), "upg-"));
  chmodSync(root, 0o700);
  boxes.push(root);
  const p = {
    root,
    home: join(root, "home"),
    bin: join(root, "bin"),
    log: join(root, "log"),
    server: join(root, "server"),
    copied: join(root, "copied"),
    build: join(root, "build"),
    tmp: join(root, "tmp"),
    deploy: join(root, "home", "apps", "deckterm"),
  };
  for (const dir of [p.home, p.bin, p.log, p.server, p.copied, p.build, p.tmp]) mkdirSync(dir, { recursive: true });
  for (const name of SYSTEM_TOOLS) {
    const real = ["/usr/bin/" + name, "/bin/" + name].find((path) => existsSync(path));
    if (!real) throw new Error("test needs " + name);
    symlinkSync(real, join(p.bin, name));
  }
  tool(join(p.bin, "systemctl"), BOX + "\nprintf '%s\\n' \"$*\" >>\"$box/log/systemctl.log\"");
  tool(join(p.bin, "flock"), "exit 0");
  // curl: serves files from server/ by the URL's last part, logs the URL.
  tool(
    join(p.bin, "curl"),
    [
      BOX,
      "out=''; url=''",
      "while (( $# > 0 )); do case \"$1\" in --output) out=$2; shift 2 ;; -*) shift ;; *) url=$1; shift ;; esac; done",
      "printf '%s\\n' \"$url\" >>\"$box/log/curl.log\"",
      "src=\"$box/server/$(basename \"$url\")\"",
      "[[ -f \"$src\" ]] || { echo 'curl: (22) 404' >&2; exit 22; }",
      "cp \"$src\" \"$out\"",
    ].join("\n"),
  );
  if (opts.gh) {
    tool(
      join(p.bin, "gh"),
      [
        BOX,
        "printf '%s\\n' \"$*\" >>\"$box/log/gh.log\"",
        // "auth token": a login for github.com exists. "auth status" also
        // fails when some other account gh knows is stale (gh-status-broken).
        // An old gh does not know "auth token" (gh-old).
        "if [[ \"$1 $2\" == \"auth token\" && -e \"$box/gh-old\" ]]; then echo 'unknown command \"token\" for \"gh auth\"' >&2; exit 1; fi",
        "if [[ \"$1 $2\" == \"auth token\" ]]; then [[ \"$3 $4\" == \"--hostname github.com\" && -e \"$box/gh-signed-in\" ]] && { echo not-a-real-token; exit 0; }; exit 1; fi",
        "if [[ \"$1 $2\" == \"auth status\" ]]; then [[ -e \"$box/gh-signed-in\" && ! -e \"$box/gh-status-broken\" ]] && exit 0; exit 1; fi",
        // A rollback by someone else while this command works (gh-moves-current).
        "if [[ \"$1 $2\" == \"attestation verify\" && -e \"$box/gh-moves-current\" ]]; then ln -sfnT \"$HOME/apps/deckterm/releases/0.9.0\" \"$HOME/apps/deckterm/current\"; fi",
        "if [[ \"$1 $2\" == \"attestation verify\" ]]; then [[ -e \"$box/gh-verifies\" ]] && { echo 'Verification succeeded!'; exit 0; }; echo 'no matching attestation' >&2; exit 1; fi",
        "exit 2",
      ].join("\n"),
    );
  }
  mkdirSync(join(p.home, ".bun", "bin"), { recursive: true });
  symlinkSync(process.execPath, join(p.home, ".bun", "bin", "bun"));
  // An installed host: release 1.0.0 is running.
  const releases = join(p.deploy, "releases");
  mkdirSync(join(p.deploy, "shared", "schema-contracts"), { recursive: true });
  installRelease(releases, "1.0.0");
  symlinkSync(join(releases, "1.0.0"), join(p.deploy, "current"));
  writeFileSync(join(p.deploy, "shared", "install.json"), JSON.stringify(RECORD, null, 2) + "\n", { mode: 0o600 });
  return p;
}
type Box = ReturnType<typeof sandbox>;

const MANIFEST_TEXT = (v: string) => "0".repeat(64) + "  VERSION\n" + "1".repeat(64) + "  backend/index.ts\n# " + v + "\n";

/** A release archive like scripts/build-release.ts makes, in server/ with SHA256SUMS. */
function makeArchive(
  p: Box,
  version: string,
  opts: { manifest?: boolean; extra?: (top: string) => void; tarArgs?: string[]; versionLine?: string; bunVersion?: string | null } = {},
) {
  const top = "deckterm-" + version;
  const dir = join(p.build, version);
  rmSync(dir, { recursive: true, force: true });
  mkdirSync(join(dir, top, "scripts"), { recursive: true });
  mkdirSync(join(dir, top, "backend"), { recursive: true });
  writeFileSync(join(dir, top, "VERSION"), (opts.versionLine ?? version) + "\n" + "a".repeat(40) + "\n");
  writeFileSync(join(dir, top, "backend", "index.ts"), "console.log('release " + version + "');\n");
  tool(join(dir, top, "scripts", "deploy_release.sh"), INCOMING_DRIVER);
  tool(join(dir, top, "scripts", "rollback_release.sh"), INCOMING_DRIVER);
  if (opts.manifest !== false) writeFileSync(join(dir, top, "MANIFEST.sha256"), MANIFEST_TEXT(version));
  // The Bun the release names: by default the one that runs this test, which
  // is also the one in the sandbox's ~/.bun. null: an archive without the file.
  if (opts.bunVersion !== null) writeFileSync(join(dir, top, ".bun-version"), opts.bunVersion ?? Bun.version + "\n");
  opts.extra?.(join(dir, top));
  const archive = join(p.server, top + ".tar.gz");
  rmSync(archive, { force: true });
  const made = Bun.spawnSync(["tar", "--create", "--gzip", "--format=pax", "--file=" + archive, "--directory=" + dir, ...(opts.tarArgs ?? []), top]);
  if (made.exitCode !== 0) throw new Error(made.stderr.toString());
  const sum = sha256(readFileSync(archive));
  writeFileSync(join(p.server, "SHA256SUMS"), sum + "  " + top + ".tar.gz\n");
  return { archive, sums: join(p.server, "SHA256SUMS"), sum, manifestSha: sha256(MANIFEST_TEXT(version)) };
}

// Where the root helper is "installed": always a folder of the test's own,
// never the real /usr/local/lib/deckterm and /etc/deckterm. Its programs
// belong to the test's own user, which stands in for root.
const helperLib = (p: Box) => join(p.root, "helper-lib");
const helperSettings = (p: Box) => join(p.root, "helper-etc", "broker.json");

function run(p: Box, script: string, args: string[]) {
  const proc = Bun.spawnSync(["/bin/bash", script, ...args], {
    env: {
      HOME: p.home,
      PATH: p.bin,
      LANG: "C.UTF-8",
      TMPDIR: p.tmp,
      XDG_RUNTIME_DIR: join(p.root, "run"),
      DECKTERM_ROOT_HELPER_DIR: helperLib(p),
      DECKTERM_ROOT_HELPER_SETTINGS: helperSettings(p),
      DECKTERM_ROOT_HELPER_OWNER_UID: String(process.getuid!()),
    },
    stdout: "pipe",
    stderr: "pipe",
  });
  return { code: proc.exitCode, out: proc.stdout.toString(), err: proc.stderr.toString(), all: proc.stdout.toString() + proc.stderr.toString() };
}

const readLog = (p: Box, name: string) => (existsSync(join(p.log, name)) ? readFileSync(join(p.log, name), "utf8") : "");
const envOf = (log: string) =>
  Object.fromEntries(log.split("\n").filter((l) => /^[A-Z0-9_]+=/.test(l)).map((l) => [l.slice(0, l.indexOf("=")), l.slice(l.indexOf("=") + 1)]));

/** incoming, releases and the links, with link targets, sizes and contents' hashes. */
function snapshot(p: Box): string[] {
  const out: string[] = [];
  const walk = (d: string) => {
    for (const name of readdirSync(d).sort()) {
      const full = join(d, name);
      const info = lstatSync(full);
      if (info.isSymbolicLink()) out.push(full + " -> " + readlinkSync(full));
      else if (info.isDirectory()) {
        out.push(full + "/");
        walk(full);
      } else out.push(full + " " + sha256(readFileSync(full)) + " " + (info.mode & 0o777).toString(8));
    }
  };
  walk(p.deploy);
  return out;
}

function copyIn(p: Box, a: { archive: string; sums: string }) {
  const archive = join(p.copied, a.archive.split("/").pop()!);
  const sums = join(p.copied, "SHA256SUMS");
  writeFileSync(archive, readFileSync(a.archive));
  writeFileSync(sums, readFileSync(a.sums));
  return ["--archive", archive, "--sums", sums];
}

describe("upgrade.sh", () => {
  test("a good copied-in archive is checked, unpacked and handed to the RUNNING release's driver with install.json's values", () => {
    const p = sandbox();
    const a = makeArchive(p, "2.0.0");
    const r = run(p, UPGRADE, copyIn(p, a));
    expect(r.code).toBe(0);
    const driver = readLog(p, "driver.log");
    expect(driver).toContain("ARGS 2.0.0\n");
    // The running release's own driver ran, from its own folder; nothing of the incoming release ran.
    expect(driver).toContain("PWD " + join(p.deploy, "releases", "1.0.0") + "\n");
    expect(existsSync(join(p.root, "INCOMING-CODE-RAN"))).toBe(false);
    const env = envOf(driver);
    expect(env).toMatchObject({
      TARGET_PORT: String(PORT),
      CANDIDATE_PORT: String(CANDIDATE),
      SYSTEMD_SERVICE: "deckterm.service",
      REQUIRE_RELEASE_MANIFEST: "1",
      RELEASE_MANIFEST_SHA256: a.manifestSha,
      SOURCE_DIR: join(p.deploy, "incoming", "2.0.0"),
      DEPLOY_ROOT: p.deploy,
      RELEASES_DIR: join(p.deploy, "releases"),
      CURRENT_LINK: join(p.deploy, "current"),
      PREVIOUS_LINK: join(p.deploy, "previous"),
      SHARED_DIR: join(p.deploy, "shared"),
      SHARED_ENV: join(p.deploy, "shared", ".env"),
      SCHEMA_CONTRACTS_DIR: join(p.deploy, "shared", "schema-contracts"),
      SYSTEMCTL_BIN: join(p.bin, "systemctl"),
      FLOCK_BIN: join(p.bin, "flock"),
      BUN_BIN: join(p.home, ".bun", "bin", "bun"),
      HOME: p.home,
    });
    // A clean environment: nothing else reaches the driver (PWD, SHLVL and _ are bash's own).
    expect(Object.keys(env).sort()).toEqual(
      ["BUN_BIN", "CANDIDATE_PORT", "CURRENT_LINK", "DEPLOY_ROOT", "FLOCK_BIN", "HEALTH_PATH", "HOME", "KEEP_RELEASES", "LANG", "PATH", "PREVIOUS_LINK",
        "PWD", "RELEASES_DIR", "RELEASE_MANIFEST_SHA256", "REQUIRE_RELEASE_MANIFEST", "SCHEMA_CONTRACTS_DIR", "SHARED_DIR", "SHARED_ENV", "SHLVL",
        "SOURCE_DIR", "SYSTEMCTL_BIN", "SYSTEMD_SERVICE", "TARGET_PORT", "XDG_RUNTIME_DIR", "_"].sort(),
    );
    // The driver saw the unpacked tree (top folder stripped).
    expect(readLog(p, "driver-source.txt").split("\n").filter(Boolean).sort()).toEqual([".bun-version", "MANIFEST.sha256", "VERSION", "backend", "scripts"]);
    // Afterwards: current names the new release, install.json its version, the unpacked copy is gone.
    expect(readlinkSync(join(p.deploy, "current"))).toBe(join(p.deploy, "releases", "2.0.0"));
    const record = JSON.parse(readFileSync(join(p.deploy, "shared", "install.json"), "utf8"));
    expect(record).toEqual({ ...RECORD, version: "2.0.0" });
    expect(lstatSync(join(p.deploy, "shared", "install.json")).mode & 0o777).toBe(0o600);
    expect(existsSync(join(p.deploy, "incoming"))).toBe(false);
    expect(readdirSync(p.tmp)).toEqual([]);
    expect(r.out).toContain("Checked: the SHA-256 of deckterm-2.0.0.tar.gz matches SHA256SUMS (" + a.sum + ").");
    expect(r.out).toContain("Not checked: the GitHub CLI (gh) is not installed.");
    expect(r.out).toContain("Checked: release 2.0.0 names Bun " + Bun.version + " (.bun-version), and that is the Bun in ~/.bun.");
    expect(r.out).toContain("Done: DeckTerm 2.0.0 is running (current -> releases/2.0.0). Release 1.0.0 stays installed (previous -> releases/1.0.0).");
  });

  test("a release that names another Bun than the one in ~/.bun is refused before anything is unpacked", () => {
    const p = sandbox();
    const a = makeArchive(p, "2.0.0", { bunVersion: "0.0.1\n" });
    const before = snapshot(p);
    const r = run(p, UPGRADE, copyIn(p, a));
    expect(r.code).toBe(1);
    expect(r.err).toContain(
      "upgrade: refused: release 2.0.0 names Bun 0.0.1 (.bun-version), but ~/.bun holds Bun " + Bun.version + ", and the release would be tried and started with that one",
    );
    expect(r.err).toContain("Nothing was installed: the incoming and releases folders and the current link are as they were.");
    expect(r.err).toContain(
      'Next: install Bun 0.0.1 as this account first (docs/install-dedicated-server.md, section 4, "When a release names a newer Bun"), then run this command again. To upgrade with the installed Bun anyway, add --with-installed-bun.',
    );
    expect(r.out).not.toContain("Step 5 of 6");
    expect(snapshot(p)).toEqual(before);
    expect(readLog(p, "driver.log")).toBe("");
    expect(readdirSync(p.tmp)).toEqual([]);
    // The downloaded form refuses the same way.
    const byVersion = run(p, UPGRADE, ["2.0.0"]);
    expect(byVersion.code).toBe(1);
    expect(byVersion.err).toContain("upgrade: refused: release 2.0.0 names Bun 0.0.1 (.bun-version), but ~/.bun holds Bun " + Bun.version);
    expect(snapshot(p)).toEqual(before);
  });

  test("a Bun in ~/.bun that does not tell its version is not the version the release names", () => {
    // Stand-ins that are the real Bun for everything but the version question:
    // no answer; the right answer with a failure; an answer that is more than a version number.
    const answers: [string, string][] = [
      ["nothing", "exit 0"],
      ["the version, then a failure", "echo " + Bun.version + "; exit 1"],
      ["the version and a word", "echo " + Bun.version + "-debug; exit 0"],
      ["two lines", "echo " + Bun.version + "; echo " + Bun.version + "; exit 0"],
      ["the version and a second line feed", "printf '%s\\n\\n' " + Bun.version + "; exit 0"],
      ["a NUL inside the version, which the shell would drop", "printf '%s\\0%s\\n' " + Bun.version.slice(0, 2) + " " + Bun.version.slice(2) + "; exit 0"],
      ["the version, then far more", "printf '%s\\n' " + Bun.version + "; head -c 200000 /dev/zero; exit 0"],
    ];
    for (const [label, answer] of answers) {
      const p = sandbox();
      rmSync(join(p.home, ".bun", "bin", "bun"));
      tool(join(p.home, ".bun", "bin", "bun"), 'if [[ "${1:-}" == "--version" ]]; then ' + answer + '; fi\nexec ' + JSON.stringify(process.execPath) + ' "$@"');
      const a = makeArchive(p, "2.0.0");
      const before = snapshot(p);
      const r = run(p, UPGRADE, copyIn(p, a));
      expect([label, r.code]).toEqual([label, 1]);
      expect(r.err).toContain(
        "upgrade: refused: release 2.0.0 names Bun " + Bun.version + " (.bun-version), but ~/.bun holds a Bun that did not tell its version, and the release would be tried and started with that one",
      );
      expect(snapshot(p)).toEqual(before);
      expect(readLog(p, "driver.log")).toBe("");
      // The option goes on, and does not say more than it knows.
      const forced = run(p, UPGRADE, [...copyIn(p, a), "--with-installed-bun"]);
      expect([label, forced.code]).toEqual([label, 0]);
      expect(forced.out).toContain("it will be tried and started with a Bun that did not tell its version from ~/.bun.");
    }
  });

  test("when the checksum tool fails while a version is read, the upgrade refuses in words and never just stops", () => {
    // sha256sum with no file name is what reads the manifest (first such start)
    // and then compares the two version texts (three starts each). A stand-in
    // fails at one chosen start.
    const real = ["/usr/bin/sha256sum", "/bin/sha256sum"].find((path) => existsSync(path))!;
    for (let failsAt = 2; failsAt <= 7; failsAt++) {
      const p = sandbox();
      rmSync(join(p.bin, "sha256sum"));
      tool(
        join(p.bin, "sha256sum"),
        [
          BOX,
          "if (( $# == 0 )); then",
          '  n=$(( $(cat "$box/sum-count" 2>/dev/null || echo 0) + 1 ))',
          '  echo "$n" >"$box/sum-count"',
          '  if [[ "$n" == "' + failsAt + '" ]]; then exit 1; fi',
          "fi",
          "exec " + real + ' "$@"',
        ].join("\n"),
      );
      const a = makeArchive(p, "2.0.0");
      const before = snapshot(p);
      const r = run(p, UPGRADE, copyIn(p, a));
      expect([failsAt, r.code]).toEqual([failsAt, 1]);
      expect([failsAt, r.err.includes(
        failsAt <= 4
          ? "upgrade: refused: the archive has no valid .bun-version file (one version number and a line feed)"
          : "upgrade: refused: release 2.0.0 names Bun " + Bun.version + " (.bun-version), but ~/.bun holds a Bun that did not tell its version",
      )]).toEqual([failsAt, true]);
      expect(r.err).toContain("Nothing was installed: the incoming and releases folders and the current link are as they were.");
      expect(snapshot(p)).toEqual(before);
      expect(readLog(p, "driver.log")).toBe("");
    }
    // The stand-in itself changes nothing when it never fails.
    const p = sandbox();
    rmSync(join(p.bin, "sha256sum"));
    tool(join(p.bin, "sha256sum"), "exec " + real + ' "$@"');
    expect(run(p, UPGRADE, copyIn(p, makeArchive(p, "2.0.0"))).code).toBe(0);
  });

  test("--with-installed-bun upgrades with the Bun in ~/.bun although the release names another, and says so", () => {
    const p = sandbox();
    const a = makeArchive(p, "2.0.0", { bunVersion: "0.0.1\n" });
    const r = run(p, UPGRADE, [...copyIn(p, a), "--with-installed-bun"]);
    expect(r.code).toBe(0);
    expect(r.out).toContain(
      "Not checked: --with-installed-bun was given. Release 2.0.0 names Bun 0.0.1 (.bun-version); it will be tried and started with Bun " + Bun.version +
        " from ~/.bun. A release is tested on the Bun it names, and the doctor warns as long as the two differ.",
    );
    expect(envOf(readLog(p, "driver.log")).BUN_BIN).toBe(join(p.home, ".bun", "bin", "bun"));
    expect(readlinkSync(join(p.deploy, "current"))).toBe(join(p.deploy, "releases", "2.0.0"));
    // The downloaded form takes the option too, before or after the version.
    for (const args of [["2.0.0", "--with-installed-bun"], ["--with-installed-bun", "2.0.0"]]) {
      const d = sandbox();
      makeArchive(d, "2.0.0", { bunVersion: "0.0.1\n" });
      const byVersion = run(d, UPGRADE, args);
      expect(byVersion.code).toBe(0);
      expect(byVersion.out).toContain("Not checked: --with-installed-bun was given. Release 2.0.0 names Bun 0.0.1 (.bun-version)");
      expect(readlinkSync(join(d.deploy, "current"))).toBe(join(d.deploy, "releases", "2.0.0"));
    }
    // With the named Bun installed the option changes nothing: the check passes and says so.
    const same = sandbox();
    const b = makeArchive(same, "2.0.0");
    const ok = run(same, UPGRADE, ["--with-installed-bun", ...copyIn(same, b)]);
    expect(ok.code).toBe(0);
    expect(ok.out).toContain("Checked: release 2.0.0 names Bun " + Bun.version + " (.bun-version), and that is the Bun in ~/.bun.");
    expect(ok.out).not.toContain("Not checked: --with-installed-bun");
  });

  test("an archive without a valid .bun-version is refused; --with-installed-bun installs it and says the file is missing", () => {
    const cases: [string, Parameters<typeof makeArchive>[2]][] = [
      ["no file", { bunVersion: null }],
      ["an empty file", { bunVersion: "" }],
      ["a word", { bunVersion: "latest\n" }],
      ["two numbers", { bunVersion: "1.4\n" }],
      ["a version with a suffix", { bunVersion: Bun.version + "-canary\n" }],
      ["two lines", { bunVersion: Bun.version + "\n" + Bun.version + "\n" }],
      ["two line feeds", { bunVersion: Bun.version + "\n\n" }],
      ["a space before", { bunVersion: " " + Bun.version + "\n" }],
      ["a space after", { bunVersion: Bun.version + " \n" }],
      ["a carriage return", { bunVersion: Bun.version + "\r\n" }],
      ["a NUL inside, which the shell would drop", { bunVersion: Bun.version.slice(0, 2) + "\0" + Bun.version.slice(2) + "\n" }],
      ["a NUL after", { bunVersion: Bun.version + "\0\n" }],
      ["a wide space after", { bunVersion: Bun.version + "\u2003\n" }],
      ["spaces up to 64 bytes", { bunVersion: Bun.version + " ".repeat(63 - Bun.version.length) + "\n" }],
      ["spaces up to 65 bytes", { bunVersion: Bun.version + " ".repeat(64 - Bun.version.length) + "\n" }],
      ["the version, then far more than 65 bytes", { bunVersion: Bun.version + "\n" + "x".repeat(200_000) }],
      ["a number of 40 digits", { bunVersion: "1.4." + "5".repeat(40) + "\n" }],
      ["a folder of that name", { bunVersion: null, extra: (top) => mkdirSync(join(top, ".bun-version")) }],
    ];
    for (const [label, opts] of cases) {
      const p = sandbox();
      const a = makeArchive(p, "2.0.0", opts);
      const before = snapshot(p);
      const r = run(p, UPGRADE, copyIn(p, a));
      expect([label, r.code]).toEqual([label, 1]);
      expect([label, r.err.includes("upgrade: refused: the archive has no valid .bun-version file (one version number and a line feed), so the Bun that release 2.0.0 needs cannot be checked")]).toEqual([label, true]);
      expect(r.err).toContain("--with-installed-bun upgrades with the Bun in ~/.bun without this check.");
      expect(snapshot(p)).toEqual(before);
      expect(readLog(p, "driver.log")).toBe("");
    }
    const p = sandbox();
    const a = makeArchive(p, "2.0.0", { bunVersion: null });
    const r = run(p, UPGRADE, [...copyIn(p, a), "--with-installed-bun"]);
    expect(r.code).toBe(0);
    expect(r.out).toContain(
      "Not checked: --with-installed-bun was given, and the archive has no valid .bun-version file. Release 2.0.0 will be tried and started with Bun " + Bun.version + " from ~/.bun.",
    );
    expect(readlinkSync(join(p.deploy, "current"))).toBe(join(p.deploy, "releases", "2.0.0"));
  });

  test("a .bun-version is one version number with or without its line feed, and this checkout's own file is in that form", () => {
    const p = sandbox();
    const a = makeArchive(p, "2.0.0", { bunVersion: Bun.version });
    const r = run(p, UPGRADE, copyIn(p, a));
    expect(r.code).toBe(0);
    expect(r.out).toContain("Checked: release 2.0.0 names Bun " + Bun.version + " (.bun-version), and that is the Bun in ~/.bun.");
    // What a release built from this checkout carries.
    expect(readFileSync(join(repoRoot, ".bun-version"), "utf8")).toMatch(/^[0-9]+\.[0-9]+\.[0-9]+\n$/);
  });

  test("a wrong checksum refuses and leaves incoming, releases and current untouched", () => {
    const p = sandbox();
    const a = makeArchive(p, "2.0.0");
    writeFileSync(a.sums, "f".repeat(64) + "  deckterm-2.0.0.tar.gz\n");
    // An earlier, unrelated incoming folder must survive too.
    mkdirSync(join(p.deploy, "incoming", "keep"), { recursive: true });
    const before = snapshot(p);
    const r = run(p, UPGRADE, copyIn(p, a));
    expect(r.code).toBe(1);
    expect(r.err).toContain("upgrade: refused: the SHA-256 of deckterm-2.0.0.tar.gz is " + a.sum + ", but SHA256SUMS lists " + "f".repeat(64));
    expect(r.err).toContain("Nothing was installed: the incoming and releases folders and the current link are as they were.");
    expect(snapshot(p)).toEqual(before);
    expect(readLog(p, "driver.log")).toBe("");
    expect(readdirSync(p.tmp)).toEqual([]);
  });

  test("SHA256SUMS that does not name the archive, or names it twice, refuses", () => {
    const p = sandbox();
    const a = makeArchive(p, "2.0.0");
    const before = snapshot(p);
    for (const text of ["", a.sum + "  deckterm-2.0.1.tar.gz\n", a.sum + "  deckterm-2.0.0.tar.gz\n" + a.sum + " *deckterm-2.0.0.tar.gz\n"]) {
      writeFileSync(a.sums, text);
      const r = run(p, UPGRADE, copyIn(p, a));
      expect(r.code).toBe(1);
      expect(r.err).toContain("SHA256SUMS does not list deckterm-2.0.0.tar.gz exactly once");
    }
    expect(snapshot(p)).toEqual(before);
    expect(readLog(p, "driver.log")).toBe("");
  });

  test("--require-attestation without gh, or with gh not signed in, refuses before unpacking", () => {
    for (const gh of [false, true]) {
      const p = sandbox({ gh });
      const a = makeArchive(p, "2.0.0");
      const before = snapshot(p);
      const r = run(p, UPGRADE, [...copyIn(p, a), "--require-attestation"]);
      expect(r.code).toBe(1);
      expect(r.err).toContain(gh ? "--require-attestation was given, but gh is not signed in" : "--require-attestation was given, but the GitHub CLI (gh) is not installed");
      expect(snapshot(p)).toEqual(before);
      expect(readLog(p, "driver.log")).toBe("");
      expect(readLog(p, "gh.log")).not.toContain("attestation verify");
    }
  });

  test("with gh signed in, a failed attestation refuses even without --require-attestation, and a good one names repository, workflow and tag", () => {
    const p = sandbox({ gh: true });
    writeFileSync(join(p.root, "gh-signed-in"), "");
    const a = makeArchive(p, "2.0.0");
    const before = snapshot(p);
    const refused = run(p, UPGRADE, copyIn(p, a));
    expect(refused.code).toBe(1);
    expect(refused.err).toContain("gh could not verify that deckterm-2.0.0.tar.gz was built by the release workflow of ussi69-dotcom/deckterm from the tag v2.0.0");
    expect(snapshot(p)).toEqual(before);
    expect(readLog(p, "driver.log")).toBe("");

    writeFileSync(join(p.root, "gh-verifies"), "");
    const ok = run(p, UPGRADE, [...copyIn(p, a), "--require-attestation"]);
    expect(ok.code).toBe(0);
    const verify = readLog(p, "gh.log").split("\n").filter((l) => l.startsWith("attestation verify")).at(-1)!;
    expect(verify).toMatch(/^attestation verify \S+\/deckterm-2\.0\.0\.tar\.gz --repo ussi69-dotcom\/deckterm --signer-workflow ussi69-dotcom\/deckterm\/\.github\/workflows\/release\.yml --source-ref refs\/tags\/v2\.0\.0 --deny-self-hosted-runners$/);
    expect(ok.out).toContain("Checked: the attestation shows deckterm-2.0.0.tar.gz was built by ussi69-dotcom/deckterm/.github/workflows/release.yml from the tag v2.0.0.");
  });

  test("a download fetches the archive and SHA256SUMS from the GitHub release of that version", () => {
    const p = sandbox();
    makeArchive(p, "2.0.0");
    const r = run(p, UPGRADE, ["v2.0.0"]);
    expect(r.code).toBe(0);
    expect(readLog(p, "curl.log")).toBe(
      "https://github.com/ussi69-dotcom/deckterm/releases/download/v2.0.0/deckterm-2.0.0.tar.gz\n" +
        "https://github.com/ussi69-dotcom/deckterm/releases/download/v2.0.0/SHA256SUMS\n",
    );
    expect(readlinkSync(join(p.deploy, "current"))).toBe(join(p.deploy, "releases", "2.0.0"));

    const q = sandbox();
    const before = snapshot(q);
    const missing = run(q, UPGRADE, ["2.0.0"]);
    expect(missing.code).toBe(1);
    expect(missing.err).toContain("the download of deckterm-2.0.0.tar.gz for release v2.0.0 failed");
    expect(snapshot(q)).toEqual(before);
  });

  test("an archive member that is a link or special file, absolute, has '..', lies outside the top folder, or no manifest is refused before unpacking", () => {
    const cases: Array<[string, Parameters<typeof makeArchive>[2], string]> = [
      ["symbolic link", { extra: (top) => symlinkSync("VERSION", join(top, "link")) }, "not a regular file or folder"],
      ["link leaving the tree", { extra: (top) => symlinkSync("/etc/passwd", join(top, "backend", "passwd")) }, "not a regular file or folder"],
      ["hard link", { extra: (top) => Bun.spawnSync(["ln", join(top, "VERSION"), join(top, "hard")]) }, "not a regular file or folder"],
      ["named pipe", { extra: (top) => Bun.spawnSync(["mkfifo", join(top, "pipe")]) }, "not a regular file or folder"],
      ["'..' path", { extra: (top) => writeFileSync(join(top, "evil"), "x"), tarArgs: ["--transform=s,^deckterm-2.0.0/evil$,deckterm-2.0.0/../evil,"] }, "empty, \".\" or \"..\" part"],
      ["absolute path", { extra: (top) => writeFileSync(join(top, "evil"), "x"), tarArgs: ["--transform=s,^deckterm-2.0.0/evil$,/tmp/evil,"] }, "absolute path"],
      ["outside the top folder", { extra: (top) => writeFileSync(join(top, "evil"), "x"), tarArgs: ["--transform=s,^deckterm-2.0.0/evil$,other/evil,"] }, "outside its one top folder deckterm-2.0.0/"],
      ["name with a line break", { extra: (top) => writeFileSync(join(top, "a\nb"), "x") }, "a name this check does not accept"],
      ["no manifest", { manifest: false }, "the archive has no deckterm-2.0.0/MANIFEST.sha256"],
      ["manifest that is a folder", { manifest: false, extra: (top) => mkdirSync(join(top, "MANIFEST.sha256")) }, "MANIFEST.sha256 is not a regular file"],
    ];
    for (const [what, opts, message] of cases) {
      const p = sandbox();
      const a = makeArchive(p, "2.0.0", opts);
      const before = snapshot(p);
      const r = run(p, UPGRADE, copyIn(p, a));
      expect({ what, code: r.code }).toEqual({ what, code: 1 });
      expect({ what, err: r.err.includes(message) }).toEqual({ what, err: true });
      expect({ what, same: snapshot(p) }).toEqual({ what, same: before });
      expect(existsSync(join(p.deploy, "incoming"))).toBe(false);
      expect(existsSync("/tmp/evil")).toBe(false);
      expect(readLog(p, "driver.log")).toBe("");
    }
  });

  test("a login for github.com is enough for the attestation check: it runs, and refuses, even when gh's overall status fails for another account", () => {
    const p = sandbox({ gh: true });
    writeFileSync(join(p.root, "gh-signed-in"), "");
    writeFileSync(join(p.root, "gh-status-broken"), "");
    const a = makeArchive(p, "2.0.0");
    const before = snapshot(p);
    const r = run(p, UPGRADE, copyIn(p, a));
    expect(r.code).toBe(1);
    expect(r.out).not.toContain("Not checked");
    expect(r.err).toContain("gh could not verify that deckterm-2.0.0.tar.gz was built by the release workflow");
    expect(readLog(p, "gh.log")).toContain("attestation verify");
    expect(r.all).not.toContain("not-a-real-token");
    expect(snapshot(p)).toEqual(before);
    expect(readLog(p, "driver.log")).toBe("");
  });

  test("a gh too old to know 'auth token' but signed in to github.com still gets the attestation checked", () => {
    const p = sandbox({ gh: true });
    writeFileSync(join(p.root, "gh-signed-in"), "");
    writeFileSync(join(p.root, "gh-old"), "");
    const a = makeArchive(p, "2.0.0");
    const before = snapshot(p);
    const r = run(p, UPGRADE, copyIn(p, a));
    expect(r.code).toBe(1);
    expect(r.out).not.toContain("Not checked");
    expect(readLog(p, "gh.log")).toContain("auth status --hostname github.com");
    expect(readLog(p, "gh.log")).toContain("attestation verify");
    expect(snapshot(p)).toEqual(before);
    expect(readLog(p, "driver.log")).toBe("");
  });

  test("a folder name with a second slash at its end is an empty part and is refused before unpacking", () => {
    const p = sandbox();
    const a = makeArchive(p, "2.0.0");
    // GNU tar never writes such a name itself, so the member is added by hand:
    // one ustar header for the folder "deckterm-2.0.0/docs//".
    const tarBytes = Bun.gunzipSync(readFileSync(a.archive));
    let end = tarBytes.length;
    while (end >= 512 && tarBytes.subarray(end - 512, end).every((b) => b === 0)) end -= 512;
    const header = Buffer.alloc(512);
    const put = (text: string, at: number) => header.write(text, at, "latin1");
    put("deckterm-2.0.0/docs//", 0);
    put("0000755\0", 100);
    put("0000000\0", 108);
    put("0000000\0", 116);
    put("00000000000\0", 124);
    put("00000000000\0", 136);
    put("        ", 148);
    put("5", 156);
    put("ustar\0" + "00", 257);
    const sum = header.reduce((total, byte) => total + byte, 0);
    put(sum.toString(8).padStart(6, "0") + "\0 ", 148);
    const crafted = Bun.gzipSync(Buffer.concat([tarBytes.subarray(0, end), header, Buffer.alloc(1024)]));
    writeFileSync(a.archive, crafted);
    writeFileSync(a.sums, sha256(Buffer.from(crafted)) + "  deckterm-2.0.0.tar.gz\n");
    const listing = Bun.spawnSync(["tar", "--list", "--gzip", "--file=" + a.archive]).stdout.toString();
    expect(listing).toContain("deckterm-2.0.0/docs//");
    const before = snapshot(p);
    const r = run(p, UPGRADE, copyIn(p, a));
    expect(r.code).toBe(1);
    expect(r.err).toContain('empty, "." or ".." part');
    expect(snapshot(p)).toEqual(before);
    expect(existsSync(join(p.deploy, "incoming"))).toBe(false);
    expect(readLog(p, "driver.log")).toBe("");
  });

  test("when the running release changes while the command works, nothing is handed to the old driver", () => {
    const p = sandbox({ gh: true });
    installRelease(join(p.deploy, "releases"), "0.9.0");
    writeFileSync(join(p.root, "gh-signed-in"), "");
    writeFileSync(join(p.root, "gh-verifies"), "");
    writeFileSync(join(p.root, "gh-moves-current"), "");
    const a = makeArchive(p, "2.0.0");
    const r = run(p, UPGRADE, copyIn(p, a));
    expect(r.code).toBe(1);
    expect(r.err).toContain("the running release changed while this command was working (it was 1.0.0 at the start)");
    expect(readLog(p, "driver.log")).toBe("");
    expect(readlinkSync(join(p.deploy, "current"))).toBe(join(p.deploy, "releases", "0.9.0"));
    expect(existsSync(join(p.deploy, "incoming"))).toBe(false);
    expect(existsSync(join(p.deploy, "releases", "2.0.0"))).toBe(false);
    expect(JSON.parse(readFileSync(join(p.deploy, "shared", "install.json"), "utf8")).version).toBe("1.0.0");
  });

  test("a refused archive with a folder nobody may write into is still removed, so the next attempt is not blocked", () => {
    const p = sandbox();
    const locked = join(p.build, "2.0.0", "deckterm-2.0.0", "locked");
    const a = makeArchive(p, "2.0.0", {
      versionLine: "2.0.1",
      extra: (top) => {
        mkdirSync(join(top, "locked"));
        writeFileSync(join(top, "locked", "file"), "x");
        chmodSync(join(top, "locked"), 0o555);
      },
    });
    chmodSync(locked, 0o755);
    const before = snapshot(p);
    const r = run(p, UPGRADE, copyIn(p, a));
    // Whatever the outcome, leave the box removable for afterEach.
    Bun.spawnSync(["chmod", "-R", "u+rwX", p.deploy]);
    expect(r.code).toBe(1);
    expect(r.err).toContain("the archive's VERSION file does not name release 2.0.0");
    expect(existsSync(join(p.deploy, "incoming"))).toBe(false);
    expect(snapshot(p)).toEqual(before);
  });

  test("an archive whose VERSION names another release is removed again and refused", () => {
    const p = sandbox();
    const a = makeArchive(p, "2.0.0", { versionLine: "2.0.1" });
    const before = snapshot(p);
    const r = run(p, UPGRADE, copyIn(p, a));
    expect(r.code).toBe(1);
    expect(r.err).toContain("the archive's VERSION file does not name release 2.0.0");
    expect(snapshot(p)).toEqual(before);
    expect(readLog(p, "driver.log")).toBe("");
  });

  test("an already installed version is refused with a clear message that points to rollback.sh, and so is an older one", () => {
    const p = sandbox();
    installRelease(join(p.deploy, "releases"), "2.0.0");
    makeArchive(p, "2.0.0");
    const before = snapshot(p);
    const installed = run(p, UPGRADE, ["2.0.0"]);
    expect(installed.code).toBe(1);
    expect(installed.err).toContain("upgrade: refused: release 2.0.0 is already installed on this server");
    expect(installed.err).toContain("downgrades go through rollback.sh");
    expect(installed.err).toContain("Next: to switch back to it, run: bash " + join(p.deploy, "current") + "/scripts/rollback.sh 2.0.0");

    makeArchive(p, "1.0.0");
    const running = run(p, UPGRADE, ["1.0.0"]);
    expect(running.code).toBe(1);
    expect(running.err).toContain("release 1.0.0 is already the running release, so there is nothing to upgrade");

    makeArchive(p, "0.9.0");
    const older = run(p, UPGRADE, ["0.9.0"]);
    expect(older.code).toBe(1);
    expect(older.err).toContain("release 0.9.0 is older than the running release 1.0.0; upgrade.sh only moves forward, downgrades go through rollback.sh");
    expect(snapshot(p)).toEqual(before);
    expect(readLog(p, "curl.log")).toBe("");
    expect(readLog(p, "driver.log")).toBe("");
  });

  /** A sandbox whose running release is `id` instead of 1.0.0. */
  const boxRunning = (id: string) => {
    const p = sandbox();
    installRelease(join(p.deploy, "releases"), id);
    rmSync(join(p.deploy, "current"));
    symlinkSync(join(p.deploy, "releases", id), join(p.deploy, "current"));
    writeFileSync(join(p.deploy, "shared", "install.json"), JSON.stringify({ ...RECORD, version: id }, null, 2) + "\n", { mode: 0o600 });
    return p;
  };

  test("a server installed from a checkout of a pre-release upgrades to a later published pre-release", () => {
    const p = boxRunning("1.0.0-rc.3-0123456789ab");
    const r = run(p, UPGRADE, copyIn(p, makeArchive(p, "1.0.0-rc.17")));
    expect(r.err).toBe("");
    expect(r.code).toBe(0);
    expect(r.out).toContain("Running now: release 1.0.0-rc.3-0123456789ab (current -> releases/1.0.0-rc.3-0123456789ab).");
    expect(r.out).toContain("Done: DeckTerm 1.0.0-rc.17 is running (current -> releases/1.0.0-rc.17). Release 1.0.0-rc.3-0123456789ab stays installed");
    expect(readlinkSync(join(p.deploy, "current"))).toBe(join(p.deploy, "releases", "1.0.0-rc.17"));
  });

  test("a checkout of a later pre-release is not ordered either: an earlier published one goes on to the driver", () => {
    const p = boxRunning("1.0.0-rc.17-0123456789ab");
    const r = run(p, UPGRADE, copyIn(p, makeArchive(p, "1.0.0-rc.3")));
    expect(r.err).toBe("");
    expect(r.code).toBe(0);
    expect(readLog(p, "driver.log")).toContain("ARGS 1.0.0-rc.3\n");
  });

  test("between two published pre-releases the older one is still refused, and the later one goes through", () => {
    const p = boxRunning("1.0.0-rc.17");
    const before = snapshot(p);
    const older = run(p, UPGRADE, copyIn(p, makeArchive(p, "1.0.0-rc.3")));
    expect(older.code).toBe(1);
    expect(older.err).toContain("upgrade: refused: release 1.0.0-rc.3 is older than the running release 1.0.0-rc.17; upgrade.sh only moves forward, downgrades go through rollback.sh");
    expect(older.err).toContain(
      "Next: to go back to a release this server still has, run: bash " + join(p.deploy, "current") + "/scripts/rollback.sh <release> (without a release it goes back to the previous one).",
    );
    expect(snapshot(p)).toEqual(before);
    expect(readLog(p, "driver.log")).toBe("");
    const later = run(p, UPGRADE, copyIn(p, makeArchive(p, "1.0.0-rc.18")));
    expect(later.err).toBe("");
    expect(later.code).toBe(0);
  });

  test("when the driver refuses, the unpacked copy is removed, install.json and current stay, and the exit is the driver's", () => {
    const p = sandbox();
    writeFileSync(join(p.root, "driver-exit"), "3");
    const a = makeArchive(p, "2.0.0");
    const before = snapshot(p);
    const r = run(p, UPGRADE, copyIn(p, a));
    expect(r.code).toBe(3);
    expect(r.err).toContain("upgrade: the release driver stopped (exit 3); release 2.0.0 is not running.");
    expect(r.err).toContain("current -> releases/1.0.0.");
    expect(snapshot(p)).toEqual(before);
  });

  test("a running release whose driver predates release archives, or no install.json, is refused", () => {
    const p = sandbox();
    makeArchive(p, "2.0.0");
    tool(join(p.deploy, "releases", "1.0.0", "scripts", "deploy_release.sh"), "exit 0");
    const old = run(p, UPGRADE, ["2.0.0"]);
    expect(old.code).toBe(1);
    expect(old.err).toContain("has a release driver from before release archives");

    const q = sandbox();
    makeArchive(q, "2.0.0");
    rmSync(join(q.deploy, "shared", "install.json"));
    const none = run(q, UPGRADE, ["2.0.0"]);
    expect(none.code).toBe(1);
    expect(none.err).toContain("this server has no install record DeckTerm's installer wrote");
    writeFileSync(join(q.deploy, "shared", "install.json"), JSON.stringify({ ...RECORD, port: "4391; rm -rf /" }));
    const bad = run(q, UPGRADE, ["2.0.0"]);
    expect(bad.code).toBe(1);
    expect(bad.err).toContain("is not a record this installer writes");
    expect(readLog(q, "curl.log")).toBe("");
  });

  test("bad arguments: --archive without --sums, a renamed archive, a version with a slash", () => {
    const p = sandbox();
    expect(run(p, UPGRADE, ["--archive", "x.tar.gz"]).code).toBe(2);
    expect(run(p, UPGRADE, ["--archive", "release.tar.gz", "--sums", "SHA256SUMS"]).err).toContain("must keep its published name");
    expect(run(p, UPGRADE, ["../2.0.0"]).code).toBe(2);
    expect(run(p, UPGRADE, []).code).toBe(2);
  });
});

describe("rollback.sh", () => {
  test("passes install.json's port and unit and this installation's folders to the running release's rollback_release.sh", () => {
    const p = sandbox();
    const releases = join(p.deploy, "releases");
    installRelease(releases, "0.9.0");
    symlinkSync(join(releases, "0.9.0"), join(p.deploy, "previous"));
    const r = run(p, ROLLBACK, []);
    expect(r.code).toBe(0);
    const log = readLog(p, "rollback.log");
    expect(log).toContain("ARGS \n");
    expect(log).toContain("PWD " + join(releases, "1.0.0") + "\n");
    const env = envOf(log);
    expect(env).toMatchObject({
      TARGET_PORT: String(PORT),
      SYSTEMD_SERVICE: "deckterm.service",
      DEPLOY_ROOT: p.deploy,
      RELEASES_DIR: releases,
      CURRENT_LINK: join(p.deploy, "current"),
      PREVIOUS_LINK: join(p.deploy, "previous"),
      SHARED_DIR: join(p.deploy, "shared"),
      SCHEMA_CONTRACTS_DIR: join(p.deploy, "shared", "schema-contracts"),
      HEALTH_PATH: "/api/health",
      SYSTEMCTL_BIN: join(p.bin, "systemctl"),
      FLOCK_BIN: join(p.bin, "flock"),
      BUN_BIN: join(p.home, ".bun", "bin", "bun"),
      HOME: p.home,
    });
    expect(Object.keys(env).sort()).toEqual(
      ["BUN_BIN", "CURRENT_LINK", "DEPLOY_ROOT", "FLOCK_BIN", "HEALTH_PATH", "HOME", "LANG", "PATH", "PREVIOUS_LINK", "PWD", "RELEASES_DIR",
        "SCHEMA_CONTRACTS_DIR", "SHARED_DIR", "SHLVL", "SYSTEMCTL_BIN", "SYSTEMD_SERVICE", "TARGET_PORT", "XDG_RUNTIME_DIR", "_"].sort(),
    );
    expect(readlinkSync(join(p.deploy, "current"))).toBe(join(releases, "0.9.0"));
    expect(JSON.parse(readFileSync(join(p.deploy, "shared", "install.json"), "utf8"))).toEqual({ ...RECORD, version: "0.9.0" });
    expect(r.out).toContain("Running now: release 1.0.0 (current -> releases/1.0.0). Going back to: release 0.9.0.");
    expect(r.out).toContain("Done: DeckTerm 0.9.0 is running (current -> releases/0.9.0). Release 1.0.0 stays installed (previous -> releases/1.0.0).");

    // A named release is passed on as the one argument.
    const named = run(p, ROLLBACK, ["1.0.0"]);
    expect(named.code).toBe(0);
    expect(readLog(p, "rollback.log")).toContain("ARGS 1.0.0\n");
    expect(readlinkSync(join(p.deploy, "current"))).toBe(join(releases, "1.0.0"));
  });

  test("a failed rollback leaves install.json, refuses without a record or a previous release, and checks its argument", () => {
    const p = sandbox();
    const releases = join(p.deploy, "releases");
    const noPrevious = run(p, ROLLBACK, []);
    expect(noPrevious.code).toBe(1);
    expect(noPrevious.err).toContain("there is no previous release to go back to");

    installRelease(releases, "0.9.0");
    symlinkSync(join(releases, "0.9.0"), join(p.deploy, "previous"));
    writeFileSync(join(p.root, "rollback-exit"), "1");
    const failed = run(p, ROLLBACK, []);
    expect(failed.code).toBe(1);
    expect(failed.err).toContain("rollback: the rollback did not finish (exit 1); current -> releases/1.0.0. install.json is unchanged.");
    expect(JSON.parse(readFileSync(join(p.deploy, "shared", "install.json"), "utf8"))).toEqual(RECORD);

    expect(run(p, ROLLBACK, ["../x"]).code).toBe(2);
    rmSync(join(p.deploy, "shared", "install.json"));
    rmSync(join(p.log, "rollback.log"));
    const none = run(p, ROLLBACK, ["0.9.0"]);
    expect(none.code).toBe(1);
    expect(none.err).toContain("this server has no install record DeckTerm's installer wrote");
    expect(readLog(p, "rollback.log")).toBe("");
  });

  // A rollback does not change Bun: the service starts the one in ~/.bun, and
  // the release it goes back to may name another. The lines only inform.
  const outLines = (text: string) => text.split("\n").filter((line) => line !== "");
  const returnLine = (p: Box) => "To return to it: bash " + join(p.deploy, "current") + "/scripts/rollback.sh 1.0.0";
  const NOT_FINISHED = (code: number) => [
    "rollback: the rollback did not finish (exit " + code + "); current -> releases/1.0.0. install.json is unchanged.",
    'Where the reason is: the lines above name the check that stopped it. When release 0.9.0 did not start or did not answer ("Rollback target failed health or identity verification" above), the reason is not in these lines but in the service\'s own log: journalctl --user -u deckterm.service -n 200 --no-pager',
  ];
  const NEXT = "Next: read the lines above; a missing or incompatible schema contract means that release cannot use the current database.";
  const NO_VALID_FILE =
    "Not checked: release 0.9.0 has no valid .bun-version file (one version number and a line feed), so the Bun in ~/.bun was not compared with the one it names.";
  const NO_ANSWER =
    "Not checked: the Bun in ~/.bun did not tell its version, so it was not compared with Bun " + Bun.version + ", which release 0.9.0 names (.bun-version).";
  /** Release 0.9.0 as the previous release, with this .bun-version (see installRelease). */
  const previousRelease = (p: Box, bunVersion?: string | null, extra?: (dir: string) => void) => {
    const dir = installRelease(join(p.deploy, "releases"), "0.9.0", bunVersion);
    extra?.(dir);
    symlinkSync(dir, join(p.deploy, "previous"));
    return dir;
  };

  test("a release that names the Bun in ~/.bun, with or without the line feed: no line about Bun, and no temporary folder is left", () => {
    for (const text of [Bun.version + "\n", Bun.version]) {
      const p = sandbox();
      previousRelease(p, text);
      const r = run(p, ROLLBACK, []);
      expect(r.code).toBe(0);
      expect(r.all).not.toContain(".bun-version");
      expect(r.all).not.toContain("does not change Bun");
      expect(outLines(r.out).at(-1)).toBe(returnLine(p));
      expect(readdirSync(p.tmp)).toEqual([]);
    }
  });

  test("a release that names another Bun than the one in ~/.bun: the rollback succeeds and says so after its Done lines", () => {
    const p = sandbox();
    previousRelease(p, "0.0.1\n");
    const r = run(p, ROLLBACK, []);
    expect(r.code).toBe(0);
    expect(outLines(r.out).slice(-3)).toEqual([
      returnLine(p),
      "A rollback does not change Bun: release 0.9.0 names Bun 0.0.1 (.bun-version), and ~/.bun, where the service starts it, holds Bun " + Bun.version +
        ". A release is tested on the Bun it names, and the doctor warns as long as the two differ.",
      'To run release 0.9.0 on Bun 0.0.1: install that version as this account (docs/install-dedicated-server.md, section 5, "A rollback does not change Bun"), then restart DeckTerm, which keeps the Bun it was started with until then (people\'s terminals stay): systemctl --user restart deckterm.service',
    ]);
    expect(readlinkSync(join(p.deploy, "current"))).toBe(join(p.deploy, "releases", "0.9.0"));
    expect(JSON.parse(readFileSync(join(p.deploy, "shared", "install.json"), "utf8"))).toEqual({ ...RECORD, version: "0.9.0" });
    expect(readdirSync(p.tmp)).toEqual([]);
    // The section the two lines name is in the install guide, under "5. Roll back".
    const guide = readFileSync(join(repoRoot, "docs", "install-dedicated-server.md"), "utf8");
    const rollBack = guide.slice(guide.indexOf("\n## 5. Roll back\n"), guide.indexOf("\n## 6. "));
    expect(rollBack).toContain("**A rollback does not change Bun.**");
  });

  test("a .bun-version that is not one version number, or none: one Not checked line, and the rollback still succeeds", () => {
    const file = (text: string | Buffer) => (dir: string) => writeFileSync(join(dir, ".bun-version"), text);
    const forms: [string, (dir: string) => void][] = [
      ["no file", () => {}],
      ["an empty file", file("")],
      ["a word after the number", file(Bun.version + "-debug\n")],
      ["two lines", file(Bun.version + "\n" + Bun.version + "\n")],
      ["a second line feed", file(Bun.version + "\n\n")],
      ["a carriage return", file(Bun.version + "\r\n")],
      ["a NUL inside the version, which the shell would drop", file(Buffer.from(Bun.version.slice(0, 2) + "\0" + Bun.version.slice(2) + "\n"))],
      ["the version, then far more", file(Bun.version + "\n" + "x".repeat(200000))],
      ["a link to a valid file", (dir) => {
        writeFileSync(join(dir, "elsewhere"), Bun.version + "\n");
        symlinkSync(join(dir, "elsewhere"), join(dir, ".bun-version"));
      }],
      ["a folder", (dir) => mkdirSync(join(dir, ".bun-version"))],
    ];
    for (const [label, make] of forms) {
      const p = sandbox();
      previousRelease(p, null, make);
      const r = run(p, ROLLBACK, []);
      expect([label, r.code]).toEqual([label, 0]);
      expect([label, outLines(r.out).slice(-2)]).toEqual([label, [returnLine(p), NO_VALID_FILE]]);
      expect([label, readdirSync(p.tmp)]).toEqual([label, []]);
    }
  });

  test("a Bun that does not tell its version, a checksum tool that fails, no temporary folder: Not checked, and never a stopped rollback", () => {
    // Stand-ins that are the real Bun for everything but the version question.
    const answers: [string, string][] = [
      ["nothing", "exit 0"],
      ["the version, then a failure", "echo " + Bun.version + "; exit 1"],
      ["the version and a word", "echo " + Bun.version + "-debug; exit 0"],
      ["two lines", "echo " + Bun.version + "; echo " + Bun.version + "; exit 0"],
      ["the version, then far more", "printf '%s\\n' " + Bun.version + "; head -c 200000 /dev/zero; exit 0"],
    ];
    for (const [label, answer] of answers) {
      const p = sandbox();
      previousRelease(p);
      rmSync(join(p.home, ".bun", "bin", "bun"));
      tool(join(p.home, ".bun", "bin", "bun"), 'if [[ "${1:-}" == "--version" ]]; then ' + answer + '; fi\nexec ' + JSON.stringify(process.execPath) + ' "$@"');
      const r = run(p, ROLLBACK, []);
      expect([label, r.code]).toEqual([label, 0]);
      expect([label, outLines(r.out).slice(-2)]).toEqual([label, [returnLine(p), NO_ANSWER]]);
      expect([label, readdirSync(p.tmp)]).toEqual([label, []]);
    }

    // sha256sum with no file name compares the two version texts (three starts
    // each). A stand-in fails at one chosen start; one that never fails adds nothing.
    const real = ["/usr/bin/sha256sum", "/bin/sha256sum"].find((path) => existsSync(path))!;
    for (let failsAt = 1; failsAt <= 7; failsAt++) {
      const p = sandbox();
      previousRelease(p);
      rmSync(join(p.bin, "sha256sum"));
      tool(
        join(p.bin, "sha256sum"),
        [
          BOX,
          "if (( $# == 0 )); then",
          '  n=$(( $(cat "$box/sum-count" 2>/dev/null || echo 0) + 1 ))',
          '  echo "$n" >"$box/sum-count"',
          '  if [[ "$n" == "' + failsAt + '" ]]; then exit 1; fi',
          "fi",
          "exec " + real + ' "$@"',
        ].join("\n"),
      );
      const r = run(p, ROLLBACK, []);
      expect([failsAt, r.code]).toEqual([failsAt, 0]);
      const expected = failsAt <= 3 ? [returnLine(p), NO_VALID_FILE] : failsAt <= 6 ? [returnLine(p), NO_ANSWER] : [returnLine(p)];
      expect([failsAt, outLines(r.out).slice(-expected.length)]).toEqual([failsAt, expected]);
      expect([failsAt, r.all.includes("Not checked")]).toEqual([failsAt, failsAt <= 6]);
      // A failed start ends the reading of that text only: the other one is still read.
      expect([failsAt, readFileSync(join(p.root, "sum-count"), "utf8").trim()]).toEqual([failsAt, String(failsAt <= 3 ? failsAt + 3 : Math.min(failsAt, 6))]);
      expect([failsAt, readdirSync(p.tmp)]).toEqual([failsAt, []]);
    }

    // No temporary folder: the reason, whatever the release names.
    const p = sandbox();
    previousRelease(p, "0.0.1\n");
    rmSync(join(p.bin, "mktemp"));
    tool(join(p.bin, "mktemp"), "exit 1");
    const r = run(p, ROLLBACK, []);
    expect(r.code).toBe(0);
    expect(outLines(r.out).slice(-2)).toEqual([
      returnLine(p),
      "Not checked: the Bun in ~/.bun was not compared with the one release 0.9.0 names: a temporary folder could not be made.",
    ]);
  });

  test("when the rollback did not finish and the release names another Bun: both versions before the Next line, and the exit stays", () => {
    const p = sandbox();
    previousRelease(p, "0.0.1\n");
    writeFileSync(join(p.root, "rollback-exit"), "3");
    const r = run(p, ROLLBACK, []);
    expect(r.code).toBe(3);
    expect(outLines(r.err).slice(-4)).toEqual([
      ...NOT_FINISHED(3),
      "A rollback does not change Bun: release 0.9.0 names Bun 0.0.1 (.bun-version), and ~/.bun, where the service starts it, holds Bun " + Bun.version +
        ' (docs/install-dedicated-server.md, section 5, "A rollback does not change Bun").',
      NEXT,
    ]);
    expect(readlinkSync(join(p.deploy, "current"))).toBe(join(p.deploy, "releases", "1.0.0"));
    expect(JSON.parse(readFileSync(join(p.deploy, "shared", "install.json"), "utf8"))).toEqual(RECORD);
    expect(readdirSync(p.tmp)).toEqual([]);

    // The same Bun, nothing to compare, or a release that is not installed: the lines as before.
    for (const [bunVersion, args] of [[undefined, []], [null, []], [undefined, ["0.8.0"]]] as [string | null | undefined, string[]][]) {
      const q = sandbox();
      previousRelease(q, bunVersion);
      writeFileSync(join(q.root, "rollback-exit"), "3");
      const same = run(q, ROLLBACK, args);
      expect(same.code).toBe(3);
      expect(same.all).not.toContain(".bun-version");
      expect(outLines(same.err).at(-1)).toBe(NEXT);
      expect(readdirSync(q.tmp)).toEqual([]);
    }
  });

  test("rollback.sh reads a version with upgrade.sh's own two functions, line for line", () => {
    const part = (script: string) => {
      const text = readFileSync(script, "utf8");
      const end = "    version_read=$line\n  fi\n  return 0\n}\n";
      const from = text.indexOf("# One version number and nothing else:");
      const to = text.indexOf(end, from);
      expect(from).toBeGreaterThan(-1);
      expect(to).toBeGreaterThan(from);
      expect(text.indexOf("read_version_file() {", to)).toBe(-1);
      return text.slice(from, to + end.length);
    };
    expect(part(UPGRADE)).toContain("\nis_version_number() {\n");
    expect(part(UPGRADE)).toContain("\nread_version_file() {\n");
    expect(part(ROLLBACK)).toBe(part(UPGRADE));
  });
});

describe("install-record.ts", () => {
  test("only an older Semantic Version counts as older", () => {
    expect(isOlderVersion("0.9.0", "1.0.0")).toBe(true);
    expect(isOlderVersion("1.0.0-rc.1", "1.0.0")).toBe(true);
    expect(isOlderVersion("1.0.1", "1.0.0")).toBe(false);
    expect(isOlderVersion("1.0.0", "1.0.0-0123456789ab")).toBe(false);
    expect(isOlderVersion("abc", "1.0.0")).toBe(false);
  });

  // Every pair is answered before the comparison, so a failure shows all of them.
  const answers = (pairs: [string, string][]) => pairs.map(([a, b]) => a + " older than " + b + ": " + isOlderVersion(a, b));

  test("a checkout's id (a version and a commit) is never older, and nothing is older than it", () => {
    const pairs: [string, string][] = [
      ["1.0.0-rc.17", "1.0.0-rc.3-0123456789ab"],
      ["1.0.0-rc.3", "1.0.0-rc.17-0123456789ab"],
      ["1.0.0-rc.17", "1.0.0-rc.17-0123456789ab"],
      ["1.0.0-rc.3-0123456789ab", "1.0.0-rc.17"],
      ["1.0.0-rc.3-0123456789ab", "1.0.0"],
      ["1.0.0-rc.3-0123456789ab", "1.0.0-rc.3-fedcba987654"],
      ["0.9.0", "1.0.0-0123456789ab"],
    ];
    expect(answers(pairs)).toEqual(pairs.map(([a, b]) => a + " older than " + b + ": false"));
  });

  test("published pre-releases and their final release keep their order, and ids that are not versions have none", () => {
    expect(
      answers([
        ["1.0.0-rc.3", "1.0.0-rc.17"],
        ["1.0.0-rc.17", "1.0.0-rc.3"],
        ["1.0.0-rc.17", "1.0.0-rc.17"],
        ["1.0.0-rc.17", "1.0.0"],
        ["1.0.0", "1.0.0-rc.17"],
        ["0123456789ab", "1.0.0"],
        ["1.0.0", "0123456789ab"],
        ["abc", "abd"],
      ]),
    ).toEqual([
      "1.0.0-rc.3 older than 1.0.0-rc.17: true",
      "1.0.0-rc.17 older than 1.0.0-rc.3: false",
      "1.0.0-rc.17 older than 1.0.0-rc.17: false",
      "1.0.0-rc.17 older than 1.0.0: true",
      "1.0.0 older than 1.0.0-rc.17: false",
      "0123456789ab older than 1.0.0: false",
      "1.0.0 older than 0123456789ab: false",
      "abc older than abd: false",
    ]);
  });

  // upgrade.sh reads every exit code but 0 as "not older", so a command that
  // could not run would look the same there: the exact code is checked here.
  test("the older command exits 0 for an older version and 1 for a checkout's id", () => {
    const older = (a: string, b: string) => {
      const proc = Bun.spawnSync([process.execPath, "--no-env-file", "--no-install", join(repoRoot, "scripts", "install-record.ts"), "older", a, b], {
        cwd: repoRoot,
        stdout: "pipe",
        stderr: "pipe",
      });
      return { code: proc.exitCode, all: proc.stdout.toString() + proc.stderr.toString() };
    };
    expect(older("1.0.0-rc.3", "1.0.0-rc.17")).toEqual({ code: 0, all: "" });
    expect(older("1.0.0-rc.17", "1.0.0-rc.3-0123456789ab")).toEqual({ code: 1, all: "" });
  });
});

// Installer slice 15: a server installed with the company sign-in profile has
// publish mode nginx in install.json; upgrade and rollback read only the
// port, the trial port and the unit from it, and keep the rest as it is.
describe("a server installed with company sign-in (installer slice 15)", () => {
  const nginxRecord = (p: Box) => {
    const record = { ...RECORD, publishMode: "nginx" };
    writeFileSync(join(p.deploy, "shared", "install.json"), JSON.stringify(record, null, 2) + "\n", { mode: 0o600 });
    return record;
  };

  test("upgrades the same way, and install.json keeps publish mode nginx", () => {
    const p = sandbox();
    const record = nginxRecord(p);
    const up = run(p, UPGRADE, copyIn(p, makeArchive(p, "2.0.0")));
    expect(up.code).toBe(0);
    expect(envOf(readLog(p, "driver.log"))).toMatchObject({ TARGET_PORT: String(PORT), CANDIDATE_PORT: String(CANDIDATE), SYSTEMD_SERVICE: "deckterm.service" });
    expect(JSON.parse(readFileSync(join(p.deploy, "shared", "install.json"), "utf8"))).toEqual({ ...record, version: "2.0.0" });
  });

  test("rolls back the same way, and install.json keeps publish mode nginx", () => {
    const p = sandbox();
    const record = nginxRecord(p);
    const releases = join(p.deploy, "releases");
    installRelease(releases, "0.9.0");
    symlinkSync(join(releases, "0.9.0"), join(p.deploy, "previous"));
    const back = run(p, ROLLBACK, []);
    expect(back.code).toBe(0);
    expect(envOf(readLog(p, "rollback.log"))).toMatchObject({ TARGET_PORT: String(PORT), SYSTEMD_SERVICE: "deckterm.service" });
    expect(readlinkSync(join(p.deploy, "current"))).toBe(join(releases, "0.9.0"));
    expect(JSON.parse(readFileSync(join(p.deploy, "shared", "install.json"), "utf8"))).toEqual({ ...record, version: "0.9.0" });
  });
});

// The root helper of per-user isolation lives outside the release. When its
// settings file names this account, upgrade.sh compares it with the new
// release's copy after a success, and with the incoming copy when the driver
// stops, and says what is left for an administrator (brief helper-fresh).
describe("upgrade.sh and the root helper", () => {
  const PROGRAMS = ["deckterm-broker", "deckterm-capture", "deckterm-fs-helper"];
  // What the release's helper programs would do if anything ran them.
  const program = (name: string, release: string) => BOX + "\n# " + name + " of release " + release + "\ntouch \"$box/INCOMING-CODE-RAN\"; exit 0\n";
  /** A release archive whose scripts/broker holds the three programs. */
  const archiveWithHelper = (p: Box, version: string) =>
    makeArchive(p, version, {
      extra: (top) => {
        mkdirSync(join(top, "scripts", "broker"));
        for (const name of PROGRAMS) writeFileSync(join(top, "scripts", "broker", name), "#!/usr/bin/env bash\n" + program(name, version));
        writeFileSync(join(top, "scripts", "broker", "broker.json"), JSON.stringify({ namespace: "deckterm", service_uid: 0 }));
      },
    });
  /** The installed helper: programs as release `release`'s (0755), and its
   *  settings file naming service_uid. */
  const installHelper = (p: Box, release: string | null, serviceUid: number = process.getuid!()) => {
    mkdirSync(helperLib(p), { recursive: true, mode: 0o755 });
    mkdirSync(join(p.root, "helper-etc"), { recursive: true });
    if (release !== null) {
      for (const name of PROGRAMS) {
        writeFileSync(join(helperLib(p), name), "#!/usr/bin/env bash\n" + program(name, release));
        chmodSync(join(helperLib(p), name), 0o755);
      }
    }
    writeFileSync(helperSettings(p), JSON.stringify({ namespace: "deckterm", service_uid: serviceUid, person_limits: {} }, null, 2));
  };
  const lines = (text: string) => text.split("\n").filter(Boolean);
  /** A kept release folder in releases/ with its own scripts/broker (made
   *  when missing), so the helper can be identified as its copy. */
  const keepBroker = (p: Box, id: string) => {
    const dir = join(p.deploy, "releases", id);
    if (!existsSync(dir)) installRelease(join(p.deploy, "releases"), id);
    mkdirSync(join(dir, "scripts", "broker"), { recursive: true });
    for (const name of PROGRAMS) writeFileSync(join(dir, "scripts", "broker", name), "#!/usr/bin/env bash\n" + program(name, id));
  };
  const RESTART = "After the root step, restart DeckTerm as this account, because it reads the root helper when it starts (people's terminals stay): systemctl --user restart deckterm.service";

  test("a helper that fits the new release's copy: one Checked line, and nothing of the release's helper ran", () => {
    const p = sandbox();
    installHelper(p, "2.0.0");
    const r = run(p, UPGRADE, copyIn(p, archiveWithHelper(p, "2.0.0")));
    expect(r.code).toBe(0);
    const out = lines(r.out);
    expect(out.at(-4)).toBe("Checked: the root helper installed on this server is release 2.0.0's copy.");
    expect(out.at(-3)).toStartWith("Done: DeckTerm 2.0.0 is running");
    expect(out.at(-1)).toBe("To go back: bash " + join(p.deploy, "current") + "/scripts/rollback.sh");
    expect(existsSync(join(p.root, "INCOMING-CODE-RAN"))).toBe(false);
  });

  test("a helper whose settings file names this account but whose program is missing: the same step, in other words", () => {
    const p = sandbox();
    installHelper(p, null);
    const r = run(p, UPGRADE, copyIn(p, archiveWithHelper(p, "2.0.0")));
    expect(r.code).toBe(0);
    expect(r.out).toContain("One more step is left for an administrator: the root helper's settings file names this account, but its program deckterm-broker is not installed on this server.");
    expect(r.out).toContain("As root, run the root step again from a root-owned copy of release 2.0.0");
  });

  test("a helper that is not this account's, or no helper at all: the same lines as before", () => {
    for (const setup of ["other account", "not the helper's settings", "none"] as const) {
      const p = sandbox();
      if (setup === "other account") installHelper(p, "1.0.0", process.getuid!() + 7);
      if (setup === "not the helper's settings") {
        installHelper(p, "1.0.0");
        writeFileSync(helperSettings(p), "{ not json");
      }
      const r = run(p, UPGRADE, copyIn(p, archiveWithHelper(p, "2.0.0")));
      expect([setup, r.code]).toEqual([setup, 0]);
      expect(r.all).not.toContain("root helper");
      expect(r.all).not.toContain("Not checked: the root");
      expect(lines(r.out).at(-1)).toBe("To go back: bash " + join(p.deploy, "current") + "/scripts/rollback.sh");
    }
  });

  test("when the comparison cannot run (the new release has no copy of the helper), one Not checked line and the upgrade still succeeds", () => {
    const p = sandbox();
    installHelper(p, "1.0.0");
    const r = run(p, UPGRADE, copyIn(p, makeArchive(p, "2.0.0")));
    expect(r.code).toBe(0);
    expect(r.out).toContain("Not checked: the root helper installed on this server was not compared with release 2.0.0's copy: that release's copy of the root helper cannot be read.");
    expect(r.out).not.toContain("One more step");
    expect(lines(r.out).at(-1)).toBe("To go back: bash " + join(p.deploy, "current") + "/scripts/rollback.sh");
  });

  test("when the driver stops and the helper fits the incoming copy, or is not this account's: only where the reason is", () => {
    for (const owner of ["this", "other"] as const) {
      const p = sandbox();
      installHelper(p, "2.0.0", owner === "this" ? process.getuid!() : process.getuid!() + 7);
      writeFileSync(join(p.root, "driver-exit"), "3");
      const r = run(p, UPGRADE, copyIn(p, archiveWithHelper(p, "2.0.0")));
      expect(r.code).toBe(3);
      expect(r.err).toContain("Where the reason is:");
      expect(r.err).not.toContain("root helper");
    }
  });

  // rollback.sh (round 2): a rollback does not change the root helper.
  const releaseWithHelper = (p: Box, id: string) => {
    const dir = installRelease(join(p.deploy, "releases"), id);
    mkdirSync(join(dir, "scripts", "broker"));
    for (const name of PROGRAMS) writeFileSync(join(dir, "scripts", "broker", name), "#!/usr/bin/env bash\n" + program(name, id));
    symlinkSync(dir, join(p.deploy, "previous"));
    return dir;
  };

  test("rollback.sh: a helper that fits the release now running, or that is not this account's, adds nothing", () => {
    for (const [release, uid] of [["0.9.0", process.getuid!()], ["1.0.0", process.getuid!() + 7]] as const) {
      const p = sandbox();
      releaseWithHelper(p, "0.9.0");
      installHelper(p, release, uid);
      const r = run(p, ROLLBACK, []);
      expect(r.code).toBe(0);
      expect(r.all).not.toContain("root helper");
      expect(lines(r.out).at(-1)).toBe("To return to it: bash " + join(p.deploy, "current") + "/scripts/rollback.sh 1.0.0");
    }
  });

  test("rollback.sh, when the rollback did not finish: where the reason is, before the Next line, with the unit from install.json", () => {
    const p = sandbox();
    releaseWithHelper(p, "0.9.0");
    writeFileSync(join(p.root, "rollback-exit"), "1");
    const r = run(p, ROLLBACK, []);
    expect(r.code).toBe(1);
    expect(lines(r.err).slice(-3)).toEqual([
      "rollback: the rollback did not finish (exit 1); current -> releases/1.0.0. install.json is unchanged.",
      'Where the reason is: the lines above name the check that stopped it. When release 0.9.0 did not start or did not answer ("Rollback target failed health or identity verification" above), the reason is not in these lines but in the service\'s own log: journalctl --user -u deckterm.service -n 200 --no-pager',
      "Next: read the lines above; a missing or incompatible schema contract means that release cannot use the current database.",
    ]);
  });

  test("both scripts take helper_check from the one shared file, whose branches cannot fail by accident under set -e", () => {
    for (const script of [UPGRADE, ROLLBACK]) {
      const text = readFileSync(script, "utf8");
      expect(text).toContain('source "$script_dir/root-helper-lines.sh"');
      expect(text).not.toContain("root-helper-check.ts\" compare");
    }
    const lib = readFileSync(join(repoRoot, "scripts", "root-helper-lines.sh"), "utf8");
    expect(lib).toContain("helper_check() {");
    // No case branch ends in an AND-list that may be false (set -e).
    expect(lib).not.toMatch(/\) \[\[[^\n]*&& return 0 ;;/);
  });

  // Round 3: an optional diagnostic never stops an upgrade or a rollback. A
  // copy of the two scripts beside a root-helper-lines.sh nobody may read
  // (the TypeScript tools are links to this tree's, which Bun follows).
  const treeWithLines = (p: Box, kind: "unreadable" | "fifo" | "link") => {
    const scripts = join(p.root, "tree", "scripts");
    mkdirSync(scripts, { recursive: true });
    for (const name of ["upgrade.sh", "rollback.sh"]) writeFileSync(join(scripts, name), readFileSync(join(repoRoot, "scripts", name)));
    for (const name of ["install-record.ts", "root-helper-check.ts"]) symlinkSync(join(repoRoot, "scripts", name), join(scripts, name));
    const lib = join(scripts, "root-helper-lines.sh");
    if (kind === "unreadable") {
      writeFileSync(lib, readFileSync(join(repoRoot, "scripts", "root-helper-lines.sh")));
      chmodSync(lib, 0o000);
    } else if (kind === "fifo") {
      const made = Bun.spawnSync(["mkfifo", lib]);
      if (made.exitCode !== 0) throw new Error("mkfifo failed");
    } else {
      symlinkSync(join(repoRoot, "scripts", "root-helper-lines.sh"), lib);
    }
    return { upgrade: join(scripts, "upgrade.sh"), rollback: join(scripts, "rollback.sh") };
  };
  const treeWithUnreadableLines = (p: Box) => treeWithLines(p, "unreadable");
  /** run(), but it may not wait for ever: killed after ms. */
  const runBounded = async (p: Box, script: string, args: string[], ms: number) => {
    const proc = Bun.spawn(["/bin/bash", script, ...args], {
      env: {
        HOME: p.home,
        PATH: p.bin,
        LANG: "C.UTF-8",
        TMPDIR: p.tmp,
        XDG_RUNTIME_DIR: join(p.root, "run"),
        DECKTERM_ROOT_HELPER_DIR: helperLib(p),
        DECKTERM_ROOT_HELPER_SETTINGS: helperSettings(p),
        DECKTERM_ROOT_HELPER_OWNER_UID: String(process.getuid!()),
      },
      stdout: "pipe",
      stderr: "pipe",
    });
    let killed = false;
    const timer = setTimeout(() => {
      killed = true;
      proc.kill();
    }, ms);
    const [out, err, code] = await Promise.all([new Response(proc.stdout).text(), new Response(proc.stderr).text(), proc.exited]);
    clearTimeout(timer);
    return { code, out, err, killed };
  };

  test("an unreadable root-helper-lines.sh on a server without a root helper: the upgrade and the rollback run exactly as before", () => {
    const p = sandbox();
    const tree = treeWithUnreadableLines(p);
    const up = run(p, tree.upgrade, copyIn(p, archiveWithHelper(p, "2.0.0")));
    expect(up.code).toBe(0);
    expect(up.err).toBe("");
    expect(up.all).not.toContain("root helper");
    expect(up.all).not.toContain("root-helper-lines");
    expect(lines(up.out).at(-1)).toBe("To go back: bash " + join(p.deploy, "current") + "/scripts/rollback.sh");
    expect(readlinkSync(join(p.deploy, "current"))).toBe(join(p.deploy, "releases", "2.0.0"));
    // The rollback, on a server with an earlier release to go back to.
    const q = sandbox();
    releaseWithHelper(q, "0.9.0");
    const back = run(q, treeWithUnreadableLines(q).rollback, []);
    expect(back.code).toBe(0);
    expect(back.err).toBe("");
    expect(back.all).not.toContain("root helper");
    expect(lines(back.out).at(-1)).toBe("To return to it: bash " + join(q.deploy, "current") + "/scripts/rollback.sh 1.0.0");
    expect(readlinkSync(join(q.deploy, "current"))).toBe(join(q.deploy, "releases", "0.9.0"));
  });

  test("an unreadable root-helper-lines.sh where a root helper is installed: one Not checked line, the upgrade still succeeds", () => {
    if (process.getuid!() === 0) return; // root reads a file of mode 000
    const p = sandbox();
    installHelper(p, "1.0.0");
    const tree = treeWithUnreadableLines(p);
    const up = run(p, tree.upgrade, copyIn(p, archiveWithHelper(p, "2.0.0")));
    expect(up.code).toBe(0);
    expect(up.out).toContain("Not checked: the root helper installed on this server was not compared with release 2.0.0's copy: the running release's scripts/root-helper-lines.sh is missing or cannot be read.");
    expect(readlinkSync(join(p.deploy, "current"))).toBe(join(p.deploy, "releases", "2.0.0"));
  });

  test("a release copy of the helper with one program missing: Not checked (exit 3 of the comparison), not differs", () => {
    const p = sandbox();
    installHelper(p, "2.0.0");
    const a = makeArchive(p, "2.0.0", {
      extra: (top) => {
        mkdirSync(join(top, "scripts", "broker"));
        for (const name of PROGRAMS.slice(0, 2)) writeFileSync(join(top, "scripts", "broker", name), "#!/usr/bin/env bash\n" + program(name, "2.0.0"));
      },
    });
    const r = run(p, UPGRADE, copyIn(p, a));
    expect(r.code).toBe(0);
    expect(r.out).toContain("Not checked: the root helper installed on this server was not compared with release 2.0.0's copy: that release's copy of the root helper cannot be read.");
    expect(r.out).not.toContain("differs");
  });

  // Round 4 (re-check P1-2): the six answers in the upgrade and the rollback.
  const ALL = "deckterm-broker, deckterm-capture, deckterm-fs-helper";
  const after = (p: Box, extra: string[]) => {
    const current = join(p.deploy, "current");
    return ["To go back: bash " + current + "/scripts/rollback.sh", "", ...extra, "With per-user isolation switched on (DECKTERM_OS_ISOLATION=1), this command prints the exact lines: bash " + current + "/scripts/install.sh --isolation", ""].join("\n");
  };

  test("upgrade, helper is an older kept release's copy: the plain order and the restart, no condition", () => {
    const p = sandbox();
    keepBroker(p, "1.0.0");
    installHelper(p, "1.0.0");
    const r = run(p, UPGRADE, copyIn(p, archiveWithHelper(p, "2.0.0")));
    expect(r.code).toBe(0);
    expect(r.out).toEndWith(
      after(p, [
        "One more step is left for an administrator: the root helper installed on this server is release 1.0.0's copy, older than release 2.0.0's (" + ALL + ").",
        "DeckTerm runs meanwhile, and the Setup panel's doctor says the same.",
        'As root, run the root step again from a root-owned copy of release 2.0.0: docs/install-dedicated-server.md, section 7, "After every upgrade".',
        RESTART,
      ]),
    );
    expect(existsSync(join(p.root, "INCOMING-CODE-RAN"))).toBe(false);
  });

  test("upgrade, helper is a newer kept release's copy: a Checked line, no paragraph", () => {
    const p = sandbox();
    keepBroker(p, "3.0.0");
    installHelper(p, "3.0.0");
    const r = run(p, UPGRADE, copyIn(p, archiveWithHelper(p, "2.0.0")));
    expect(r.code).toBe(0);
    const out = lines(r.out);
    expect(out.at(-4)).toBe(
      "Checked: the root helper installed on this server is release 3.0.0's copy, newer than release 2.0.0's (" + ALL + "); it still serves release 2.0.0, so nothing is needed (the Setup panel's doctor reports files that differ; that needs no action).",
    );
    expect(r.out).not.toContain("One more step");
    expect(out.at(-1)).toBe("To go back: bash " + join(p.deploy, "current") + "/scripts/rollback.sh");
  });

  test("upgrade, helper is no kept release's copy: the condition by a fact, and the restart", () => {
    const p = sandbox();
    installHelper(p, "2.0.0");
    writeFileSync(join(helperLib(p), "deckterm-capture"), "#!/usr/bin/env bash\n# deckterm-capture of another build\n");
    const r = run(p, UPGRADE, copyIn(p, archiveWithHelper(p, "2.0.0")));
    expect(r.code).toBe(0);
    expect(r.out).not.toContain("Checked: the root helper");
    expect(r.out).toEndWith(
      after(p, [
        "One more step may be left for an administrator: the root helper installed on this server differs from release 2.0.0's copy (deckterm-capture), and it is the copy of no release kept on this server.",
        "DeckTerm runs meanwhile, and the Setup panel's doctor says the same.",
        'If a newer release\'s root helper was installed on this server before upgrading to that release (the safe order of section 7), nothing is needed. Otherwise (the usual case), as root, run the root step again from a root-owned copy of release 2.0.0: docs/install-dedicated-server.md, section 7, "After every upgrade".',
        RESTART,
      ]),
    );
  });

  test("upgrade, helper missing: the plain order and the restart", () => {
    const p = sandbox();
    installHelper(p, null);
    const r = run(p, UPGRADE, copyIn(p, archiveWithHelper(p, "2.0.0")));
    expect(r.code).toBe(0);
    expect(r.out).toEndWith(
      after(p, [
        "One more step is left for an administrator: the root helper's settings file names this account, but its program deckterm-broker is not installed on this server.",
        "DeckTerm runs meanwhile, and the Setup panel's doctor says the same.",
        'As root, run the root step again from a root-owned copy of release 2.0.0: docs/install-dedicated-server.md, section 7, "After every upgrade".',
        RESTART,
      ]),
    );
  });

  test("upgrade, a settings file nobody can read: nothing printed about the helper", () => {
    if (process.getuid!() === 0) return; // root reads every file
    const p = sandbox();
    installHelper(p, "1.0.0");
    chmodSync(helperSettings(p), 0o000);
    const r = run(p, UPGRADE, copyIn(p, archiveWithHelper(p, "2.0.0")));
    chmodSync(helperSettings(p), 0o600);
    expect(r.code).toBe(0);
    expect(r.all).not.toContain("root helper");
  });

  const failureLines = (p: Box, helperLine: string | null) => {
    const r = run(p, UPGRADE, copyIn(p, archiveWithHelper(p, "2.0.0")));
    expect(r.code).toBe(3);
    const err = lines(r.err);
    const stopped = err.indexOf("upgrade: the release driver stopped (exit 3); release 2.0.0 is not running.");
    expect(stopped).toBeGreaterThan(-1);
    expect(err.slice(stopped + 2)).toEqual([
      'Where the reason is: the driver lines above name the check that stopped it. When release 2.0.0 did not start or did not answer after the switch ("Restarting deckterm.service failed" or "Live verification failed" above), the reason is not in these lines but in the service\'s own log: journalctl --user -u deckterm.service -n 200 --no-pager',
      ...(helperLine === null ? [] : [helperLine]),
      "Next: read the driver lines above; after fixing the cause, run this command again.",
    ]);
    expect(existsSync(join(p.root, "INCOMING-CODE-RAN"))).toBe(false);
  };

  test("driver stops, helper is an older kept release's copy: the safe order, no condition", () => {
    const p = sandbox();
    keepBroker(p, "1.0.0");
    installHelper(p, "1.0.0");
    writeFileSync(join(p.root, "driver-exit"), "3");
    const before = snapshot(p);
    failureLines(
      p,
      "The root helper installed on this server is release 1.0.0's copy, older than release 2.0.0's (" + ALL + "). A release that needs a newer root helper refuses to start, so the safe order is: as root, run the root step from a root-owned copy of release 2.0.0 first (docs/install-dedicated-server.md, section 7, \"After every upgrade\"; a newer root helper still serves the release running now), then run this command again.",
    );
    // The incoming copy was compared before it was removed, and is removed.
    expect(snapshot(p)).toEqual(before);
  });

  test("driver stops, helper is a newer kept release's copy: it is not the reason", () => {
    const p = sandbox();
    keepBroker(p, "3.0.0");
    installHelper(p, "3.0.0");
    writeFileSync(join(p.root, "driver-exit"), "3");
    failureLines(p, "The root helper installed on this server is release 3.0.0's copy, newer than release 2.0.0's (" + ALL + "), so it is not the reason.");
  });

  test("driver stops, helper is no kept release's copy: the condition by a fact, then the safe order", () => {
    const p = sandbox();
    installHelper(p, "0.5.0");
    writeFileSync(join(p.root, "driver-exit"), "3");
    failureLines(
      p,
      "The root helper installed on this server differs from release 2.0.0's copy (" + ALL + "), and it is the copy of no release kept on this server. If a newer release's root helper was installed on this server before upgrading to that release (the safe order of section 7), it is not the reason. Otherwise (the usual case) a release that needs a newer root helper refuses to start, and the safe order is: as root, run the root step from a root-owned copy of release 2.0.0 first (docs/install-dedicated-server.md, section 7, \"After every upgrade\"; a newer root helper still serves the release running now), then run this command again.",
    );
  });

  test("driver stops, helper missing: the plain order", () => {
    const p = sandbox();
    installHelper(p, null);
    writeFileSync(join(p.root, "driver-exit"), "3");
    failureLines(
      p,
      "The root helper's settings file names this account, but its program deckterm-broker is not installed on this server, and a release with per-user isolation does not start without it: as root, run the root step from a root-owned copy of release 2.0.0 first (docs/install-dedicated-server.md, section 7, \"After every upgrade\"), then run this command again.",
    );
  });

  const rollbackTail = (p: Box, extra: string[]) =>
    ["To return to it: bash " + join(p.deploy, "current") + "/scripts/rollback.sh 1.0.0", ...extra, ""].join("\n");
  const RESTART_ROLLBACK = "restart DeckTerm as this account, because it reads the root helper when it starts (people's terminals stay): systemctl --user restart deckterm.service";

  test("rollback, helper is a newer kept release's copy (the usual case): nothing is needed", () => {
    const p = sandbox();
    releaseWithHelper(p, "0.9.0");
    keepBroker(p, "1.0.0");
    installHelper(p, "1.0.0");
    const r = run(p, ROLLBACK, []);
    expect(r.code).toBe(0);
    expect(r.out).toEndWith(
      rollbackTail(p, [
        "A rollback does not change the root helper: the one installed on this server is release 1.0.0's copy, newer than release 0.9.0's (" + ALL + "). It still serves release 0.9.0, so nothing is needed (the Setup panel's doctor reports files that differ; that needs no action).",
      ]),
    );
    expect(existsSync(join(p.root, "INCOMING-CODE-RAN"))).toBe(false);
  });

  test("rollback, helper is an older kept release's copy: the plain order and the restart", () => {
    const p = sandbox();
    releaseWithHelper(p, "0.9.0");
    keepBroker(p, "0.5.0");
    installHelper(p, "0.5.0");
    const r = run(p, ROLLBACK, []);
    expect(r.code).toBe(0);
    expect(r.out).toEndWith(
      rollbackTail(p, [
        "A rollback does not change the root helper: the one installed on this server is release 0.5.0's copy, older than release 0.9.0's (" + ALL + ").",
        "As root, run the root step again from a root-owned copy of release 0.9.0 (docs/install-dedicated-server.md, section 7), then " + RESTART_ROLLBACK,
      ]),
    );
  });

  test("rollback, helper is no kept release's copy, or missing", () => {
    const p = sandbox();
    releaseWithHelper(p, "0.9.0");
    installHelper(p, "0.5.0");
    const r = run(p, ROLLBACK, []);
    expect(r.code).toBe(0);
    expect(r.out).toEndWith(
      rollbackTail(p, [
        "A rollback does not change the root helper: the one installed on this server differs from release 0.9.0's copy (" + ALL + "), and it is the copy of no release kept on this server.",
        "If a newer release's root helper was installed on this server before upgrading to that release (the safe order of section 7), nothing is needed. Otherwise (the usual case), as root, run the root step again from a root-owned copy of release 0.9.0 (docs/install-dedicated-server.md, section 7), then " + RESTART_ROLLBACK,
      ]),
    );
    const q = sandbox();
    releaseWithHelper(q, "0.9.0");
    installHelper(q, null);
    const m = run(q, ROLLBACK, []);
    expect(m.code).toBe(0);
    expect(m.out).toEndWith(
      rollbackTail(q, [
        "The root helper's settings file names this account, but its program deckterm-broker is not installed on this server: as root, run the root step from a root-owned copy of release 0.9.0 (docs/install-dedicated-server.md, section 7), then " + RESTART_ROLLBACK,
      ]),
    );
  });

  test("rollback that cannot compare (the release has no copy of the helper): the same Not checked line as the upgrade", () => {
    const p = sandbox();
    const releases = join(p.deploy, "releases");
    installRelease(releases, "0.9.0");
    symlinkSync(join(releases, "0.9.0"), join(p.deploy, "previous"));
    installHelper(p, "1.0.0");
    const r = run(p, ROLLBACK, []);
    expect(r.code).toBe(0);
    expect(r.out).toEndWith(
      rollbackTail(p, ["Not checked: the root helper installed on this server was not compared with release 0.9.0's copy: that release's copy of the root helper cannot be read."]),
    );
  });

  test("a FIFO at root-helper-lines.sh never makes the upgrade or the rollback wait", async () => {
    const p = sandbox();
    installHelper(p, "2.0.0");
    const tree = treeWithLines(p, "fifo");
    const up = await runBounded(p, tree.upgrade, copyIn(p, archiveWithHelper(p, "2.0.0")), 20_000);
    expect(up.killed).toBe(false);
    expect(up.code).toBe(0);
    expect(up.out).toContain("Not checked: the root helper installed on this server was not compared with release 2.0.0's copy: the running release's scripts/root-helper-lines.sh is missing or cannot be read.");
    const q = sandbox();
    releaseWithHelper(q, "0.9.0");
    const back = await runBounded(q, treeWithLines(q, "fifo").rollback, [], 20_000);
    expect(back.killed).toBe(false);
    expect(back.code).toBe(0);
  }, 60_000);

  test("a link at root-helper-lines.sh is not followed: the fallback says so where a helper is installed", () => {
    const p = sandbox();
    installHelper(p, "2.0.0");
    const tree = treeWithLines(p, "link");
    const up = run(p, tree.upgrade, copyIn(p, archiveWithHelper(p, "2.0.0")));
    expect(up.code).toBe(0);
    expect(up.out).toContain("Not checked: the root helper installed on this server was not compared with release 2.0.0's copy: the running release's scripts/root-helper-lines.sh is missing or cannot be read.");
    expect(up.out).not.toContain("Checked: the root helper installed on this server is release 2.0.0's copy.");
  });
});
