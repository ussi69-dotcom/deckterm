// Installer plan, slice 8: the executor, the wrapper and the root step, run
// in a temporary home folder. systemctl, loginctl, sudo, ss, tmux, curl and
// the release driver are stand-ins that only write to a log in that folder:
// no test calls the real ones, installs a unit, binds a port or runs as root.
import { afterEach, describe, expect, test } from "bun:test";
import { copyFileSync, existsSync, lstatSync, mkdirSync, readFileSync, readdirSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { chmod, mkdir, mkdtemp, rename, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join, relative, resolve } from "node:path";
import { chmodSync, realpathSync, renameSync } from "node:fs";
import { createHash } from "node:crypto";
import { SECRET_NAME_PATTERN } from "../backend/doctor-rules";
import * as Inst from "./install";
import { parseEnvFile } from "../backend/env-file";
import { createTestClientCredential } from "../backend/oidc-test-issuer";
import { nodeOidcFileAccess, validateOidcConfig } from "../backend/services/oidc-config";
import { linkSync, rmSync } from "node:fs";
import {
  INSTALL_RECORD_KEYS,
  ISOLATION_ROOT_COPY,
  createExclusive,
  executePlan,
  gatherFacts,
  layoutFor,
  parseArgs,
  planInstall,
  runInstaller,
  type MainDeps,
} from "./install";

const repoRoot = resolve(import.meta.dir, "..");
// The release id the installer hands to the release driver is this tree's own
// version, so the cases read it from package.json instead of naming one release.
const REPO_VERSION = String(JSON.parse(readFileSync(join(repoRoot, "package.json"), "utf8")).version);
const TEAM = "acme-zt-team";
const AUD = "0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef";
const ORIGIN = "https://deck.acme.test";
const FAKE_TOKEN = "f00dfeedf00dfeedf00dfeedf00dfeedf00dfeedf00dfeedf00dfeedf00dfeed";
// The account name as the system knows it (userInfo() reads $USER, which a
// clean test environment does not set).
const USER = Bun.spawnSync(["id", "-un"]).stdout.toString().trim();
const boxes: string[] = [];
// Test seam (hardening slice H1, review C4): the system temporary folder and
// every folder above it are accepted as they are, so only the folders each
// test makes below it are judged.
const TMP_CHAIN: string[] = [];
for (let d = realpathSync(tmpdir()); ; d = dirname(d)) {
  TMP_CHAIN.push(d);
  if (d === "/") break;
}

afterEach(async () => {
  await Promise.all(boxes.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
});

async function tool(dir: string, name: string, body: string) {
  await writeFile(join(dir, name), "#!/usr/bin/env bash\n" + body + "\n");
  await chmod(join(dir, name), 0o755);
}

const BOX = 'box=$(cd "$HOME/.." && pwd)';

const FAKE_DRIVER = [
  "set -euo pipefail",
  BOX,
  "{ printf 'ARGS %s\\n' \"$*\"; env | sort; } >\"$box/log/driver.log\"",
  "code=$(cat \"$box/driver-exit\" 2>/dev/null || echo 0)",
  "if [[ \"$code\" != 0 ]]; then echo \"driver: failing on purpose\" >&2; exit \"$code\"; fi",
  "id=${@: -1}",
  "mkdir -p \"$RELEASES_DIR/$id\" \"$SCHEMA_CONTRACTS_DIR\"",
  "ln -s \"$RELEASES_DIR/$id\" \"$CURRENT_LINK\"",
  "echo '{}' >\"$SCHEMA_CONTRACTS_DIR/$id.json\"",
  "if [[ \"$1\" == \"--first-install\" ]]; then",
  "  state=$(grep '^DECKTERM_STATE_DIR=' \"$SHARED_ENV\" | cut -d= -f2-)",
  "  printf '%s' '" + FAKE_TOKEN + "' >\"$state/bootstrap-token\"",
  "  : >\"$state/deckterm.db\"",
  "fi",
  "echo \"Verified: DeckTerm is serving release $id.\"",
].join("\n");

const FAKE_SYSTEMCTL = [
  BOX,
  "printf '%s\\n' \"$*\" >>\"$box/log/systemctl.log\"",
  "case \"$*\" in",
  "  \"--user show-environment\") exit 0 ;;",
  "  \"--user cat deckterm.service\") [[ -e \"$box/unit-known\" ]] && exit 0; exit 1 ;;",
  "esac",
  "if [[ -f \"$box/systemctl-fail\" && \"$*\" == \"$(cat \"$box/systemctl-fail\")\" ]]; then exit 1; fi",
  "if [[ \"$1 $2\" == \"--user is-active\" ]]; then",
  "  if [[ -e \"$box/active-$3\" ]]; then echo active; exit 0; fi",
  "  echo inactive; exit 3",
  "fi",
  "exit 0",
].join("\n");

async function sandbox() {
  const root = await mkdtemp(join(tmpdir(), "inst-"));
  boxes.push(root);
  const p = {
    root,
    home: join(root, "home"),
    bin: join(root, "bin"),
    log: join(root, "log"),
    src: join(root, "src"),
    etc: join(root, "etc"),
  };
  for (const dir of [p.home, p.bin, p.log, join(p.src, "scripts"), join(p.src, "deploy", "systemd"), join(p.src, "deploy", "needrestart"), p.etc]) {
    await mkdir(dir, { recursive: true, mode: 0o700 });
  }
  await tool(p.bin, "systemctl", FAKE_SYSTEMCTL);
  await tool(p.bin, "loginctl", BOX + "\nprintf '%s\\n' \"$*\" >>\"$box/log/loginctl.log\"; [[ -e \"$box/linger\" ]] && echo yes || echo no");
  await tool(p.bin, "sudo", BOX + "\nprintf '%s\\n' \"$*\" >>\"$box/log/sudo.log\"; touch \"$box/linger\"");
  await tool(p.bin, "ss", BOX + "\ncat \"$box/ports\" 2>/dev/null || true");
  await tool(p.bin, "tmux", "echo 'tmux 3.4'");
  await tool(p.bin, "curl", BOX + "\nprintf '%s\\n' \"$*\" >>\"$box/log/curl.log\"; exit 1");
  await tool(p.bin, "flock", "exit 0");
  await tool(p.bin, "rsync", "exit 0");
  await mkdir(join(p.home, ".bun", "bin"), { recursive: true });
  await tool(join(p.home, ".bun", "bin"), "bun", "echo 1.4.5");
  // The tree to install: the real templates and root script, a stand-in driver.
  for (const rel of [
    ".bun-version",
    "package.json",
    "deploy/systemd/deckterm.service",
    "deploy/systemd/deckterm-backup.service",
    "deploy/systemd/deckterm-backup.timer",
    "deploy/needrestart/deckterm.conf",
    "scripts/install-root.sh",
  ]) {
    copyFileSync(join(repoRoot, rel), join(p.src, rel));
    // A copy keeps the mode the file has in this checkout, and a checkout made
    // under umask 002 has group-writable files. The cases below describe a
    // release whose files are 0644 (0755 for a script), whatever the checkout.
    chmodSync(join(p.src, rel), (statSync(join(repoRoot, rel)).mode & 0o100) !== 0 ? 0o755 : 0o644);
  }
  await tool(join(p.src, "scripts"), "deploy_release.sh", FAKE_DRIVER);
  // The root step has run: linger on, needrestart file in place.
  writeFileSync(join(p.root, "linger"), "");
  copyFileSync(join(repoRoot, "deploy/needrestart/deckterm.conf"), join(p.etc, "needrestart.conf"));
  return p;
}

type Box = Awaited<ReturnType<typeof sandbox>>;

function deps(p: Box, lines: string[], over: Partial<MainDeps> = {}): MainDeps {
  return {
    path: p.bin + ":/usr/bin:/bin",
    home: p.home,
    user: USER,
    uid: process.getuid!(),
    euid: process.geteuid!(),
    sourceDir: p.src,
    xdgRuntimeDir: join(p.root, "run"),
    servicePath: [p.bin],
    systemdMarker: p.root,
    needrestartFile: join(p.etc, "needrestart.conf"),
    brokerPath: join(p.etc, "no-broker"),
    systemDropInDirs: [],
    trustedFolders: TMP_CHAIN,
    log: (line) => lines.push(...line.split("\n")),
    readLine: async () => null,
    run: async (argv, env) => {
      const proc = Bun.spawn(argv, { env, stdin: "ignore", stdout: "pipe", stderr: "pipe" });
      const [out, err, code] = await Promise.all([new Response(proc.stdout).text(), new Response(proc.stderr).text(), proc.exited]);
      for (const line of (out + err).split("\n")) if (line) lines.push(line);
      return code;
    },
    now: () => new Date("2026-12-12T10:00:00Z"),
    ...over,
  };
}

const ARGS = ["--public-origin", ORIGIN, "--cf-team", TEAM, "--cf-aud", AUD];
const readLog = (p: Box, name: string) => (existsSync(join(p.log, name)) ? readFileSync(join(p.log, name), "utf8") : "");
const mode = (path: string) => statSync(path).mode & 0o777;

function snapshot(dir: string): string[] {
  const out: string[] = [];
  const walk = (d: string) => {
    for (const name of readdirSync(d).sort()) {
      const full = join(d, name);
      const info = lstatSync(full);
      out.push(full.slice(dir.length) + " " + (info.mode & 0o7777).toString(8) + " " + info.mtimeMs + " " + info.size);
      if (info.isDirectory()) walk(full);
    }
  };
  if (existsSync(dir)) walk(dir);
  return out;
}

describe("a fresh install", () => {
  test("lands with modes 0700 and 0600, an absolute state folder, and the driver given every location", async () => {
    const p = await sandbox();
    const lines: string[] = [];
    const code = await runInstaller(ARGS, deps(p, lines));
    expect(code).toBe(0);
    const layout = layoutFor(p.home);
    const state = join(p.home, ".deckterm");
    expect(mode(state)).toBe(0o700);
    expect(mode(layout.sharedDir)).toBe(0o700);
    expect(mode(layout.settingsFile)).toBe(0o600);
    expect(mode(layout.installRecord)).toBe(0o600);
    const settings = parseEnvFile(readFileSync(layout.settingsFile, "utf8")).values;
    expect(settings.DECKTERM_STATE_DIR).toBe(state);
    expect(settings.HOST).toBe("127.0.0.1");
    expect(readFileSync(layout.unitFile, "utf8")).toBe(readFileSync(join(repoRoot, "deploy/systemd/deckterm.service"), "utf8"));

    const driver = readLog(p, "driver.log");
    expect(driver).toContain("ARGS --first-install " + REPO_VERSION + "\n");
    for (const [key, value] of Object.entries({
      DEPLOY_ROOT: layout.deployRoot,
      RELEASES_DIR: layout.releasesDir,
      CURRENT_LINK: layout.currentLink,
      PREVIOUS_LINK: layout.previousLink,
      SHARED_DIR: layout.sharedDir,
      SHARED_ENV: layout.settingsFile,
      SCHEMA_CONTRACTS_DIR: layout.contractsDir,
      SYSTEMD_SERVICE: "deckterm.service",
      SYSTEMCTL_BIN: join(p.bin, "systemctl"),
    })) {
      expect(driver).toContain("\n" + key + "=" + value + "\n");
    }
    // The driver's environment carries no setting value and nothing inherited.
    expect(driver).not.toContain(TEAM);
    expect(driver).not.toContain(AUD);
    expect(driver).not.toContain("CF_ACCESS");

    const calls = readLog(p, "systemctl.log").split("\n");
    expect(calls).toContain("--user daemon-reload");
    expect(calls).toContain("--user enable deckterm.service");
    expect(calls.some((c) => /start|restart/.test(c))).toBe(false);
    expect(readLog(p, "sudo.log")).toBe("");
  });

  test("install.json holds only the listed facts: no credential-like name, no other setting value", async () => {
    const p = await sandbox();
    const roots = join(p.root, "projects-root");
    mkdirSync(roots);
    const state = join(p.root, "dk-state");
    const code = await runInstaller([...ARGS, "--allowed-roots", roots, "--state-dir", state, "--owner-email", "first.owner@acme.test"], deps(p, []));
    expect(code).toBe(0);
    const text = readFileSync(layoutFor(p.home).installRecord, "utf8");
    const record = JSON.parse(text);
    expect(Object.keys(record).sort()).toEqual([...INSTALL_RECORD_KEYS].sort());
    for (const key of Object.keys(record)) expect(SECRET_NAME_PATTERN.test(key)).toBe(false);
    const settings = parseEnvFile(readFileSync(layoutFor(p.home).settingsFile, "utf8")).values;
    expect(settings.DECKTERM_BOOTSTRAP_ADMIN_EMAIL).toBe("first.owner@acme.test");
    for (const [key, value] of Object.entries(settings)) {
      if (key === "PORT" || key === "DECKTERM_PUBLISH_MODE") continue;
      if (value.length < 3) continue; // "1" and "0" are not values that can leak
      expect(text).not.toContain(value);
    }
    expect(text).not.toContain(FAKE_TOKEN);
  });

  test("the output never shows the token or a setting other than the port, the unit and the URL, and ends with what to do next", async () => {
    const p = await sandbox();
    const roots = join(p.root, "projects-root");
    mkdirSync(roots);
    const state = join(p.root, "dk-state");
    const lines: string[] = [];
    expect(await runInstaller([...ARGS, "--allowed-roots", roots, "--state-dir", state], deps(p, lines))).toBe(0);
    expect(readFileSync(join(state, "bootstrap-token"), "utf8")).toBe(FAKE_TOKEN);
    const text = lines.join("\n");
    for (const hidden of [FAKE_TOKEN, TEAM, AUD, state, roots]) expect(text).not.toContain(hidden);
    expect(text).toContain("deckterm.service");
    expect(text).toContain("port 4173");
    const tail = lines.slice(-4).join("\n");
    expect(tail).toContain("open " + ORIGIN);
    expect(tail).toContain("scripts/setup-token.ts --show");
  });

  test("a second run is nothing to do: exit 0 and nothing written", async () => {
    const p = await sandbox();
    expect(await runInstaller(ARGS, deps(p, []))).toBe(0);
    const before = snapshot(p.home);
    const callsBefore = readLog(p, "systemctl.log");
    const lines: string[] = [];
    expect(await runInstaller(ARGS, deps(p, lines))).toBe(0);
    expect(lines.join("\n")).toContain("Nothing to do");
    expect(snapshot(p.home)).toEqual(before);
    const newCalls = readLog(p, "systemctl.log").slice(callsBefore.length).split("\n").filter(Boolean);
    expect(newCalls.every((c) => c === "--user show-environment" || c === "--user cat deckterm.service")).toBe(true);
  });

  test("--with-backup and another state folder add a drop-in naming that folder, and start the timer after the release", async () => {
    const p = await sandbox();
    const state = join(p.root, "dk-state");
    expect(await runInstaller([...ARGS, "--state-dir", state, "--with-backup"], deps(p, []))).toBe(0);
    const unitDir = layoutFor(p.home).unitDir;
    const dropIn = readFileSync(join(unitDir, "deckterm-backup.service.d", "state-folder.conf"), "utf8");
    expect(dropIn).toContain("Environment=DECKTERM_STATE_DIR=" + state + "\n");
    expect(dropIn).not.toContain(TEAM);
    expect(dropIn).not.toContain("EnvironmentFile");
    expect(existsSync(join(unitDir, "deckterm-backup.timer"))).toBe(true);
    const calls = readLog(p, "systemctl.log").split("\n");
    expect(calls.indexOf("--user enable --now deckterm-backup.timer")).toBeGreaterThan(-1);
  });
});

describe("when a step fails, only what this run created is removed", () => {
  test("a start-up check refusal of the written file removes the file and the folders this run made, and keeps a folder that was there", async () => {
    const p = await sandbox();
    const state = join(p.root, "dk-state");
    mkdirSync(state, { mode: 0o700 });
    const lines: string[] = [];
    const code = await runInstaller([...ARGS, "--state-dir", state], deps(p, lines, {
      validate: () => [{ level: "error", key: "TRUSTED_ORIGINS", problem: "made-up refusal.", fix: "none" }],
    }));
    expect(code).toBe(1);
    const layout = layoutFor(p.home);
    expect(existsSync(layout.settingsFile)).toBe(false);
    expect(existsSync(join(p.home, "apps"))).toBe(false);
    expect(existsSync(layout.unitFile)).toBe(false);
    expect(existsSync(state)).toBe(true);
    expect(readLog(p, "driver.log")).toBe("");
    const text = lines.join("\n");
    expect(text).toContain("made-up refusal");
    expect(text).toContain("removed the settings file " + layout.settingsFile);
    expect(text).toContain("removed the folder " + layout.deployRoot);
  });

  test("a failed release driver leaves no settings file, no unit and no enabled unit", async () => {
    const p = await sandbox();
    writeFileSync(join(p.root, "driver-exit"), "3");
    const lines: string[] = [];
    expect(await runInstaller(ARGS, deps(p, lines))).toBe(1);
    const layout = layoutFor(p.home);
    expect(existsSync(layout.settingsFile)).toBe(false);
    expect(existsSync(layout.unitFile)).toBe(false);
    expect(existsSync(join(p.home, ".deckterm"))).toBe(false);
    const calls = readLog(p, "systemctl.log").split("\n");
    const disable = calls.indexOf("--user disable deckterm.service");
    expect(disable).toBeGreaterThan(calls.indexOf("--user enable deckterm.service"));
    expect(calls.lastIndexOf("--user daemon-reload")).toBeGreaterThan(disable);
    expect(lines.join("\n")).toContain("the release driver stopped (exit 3)");
  });

  test("a settings file that appears after the plan is never overwritten", async () => {
    const p = await sandbox();
    const flags = parseArgs(ARGS);
    const d = deps(p, []);
    const plan = planInstall(await gatherFacts(flags, d), flags);
    expect(plan.status).toBe("ready");
    const layout = layoutFor(p.home);
    mkdirSync(layout.sharedDir, { recursive: true });
    writeFileSync(layout.settingsFile, "PORT=1\n");
    const lines: string[] = [];
    expect(await executePlan(plan as Extract<typeof plan, { status: "ready" }>, { log: (l) => lines.push(l), run: d.run, env: {} })).toBe(1);
    expect(readFileSync(layout.settingsFile, "utf8")).toBe("PORT=1\n");
  });
});

describe("refusals change nothing", () => {
  test("EUID 0 is refused before anything is looked at or run", async () => {
    const p = await sandbox();
    const before = snapshot(p.home);
    const lines: string[] = [];
    expect(await runInstaller(ARGS, deps(p, lines, { euid: 0 }))).toBe(1);
    expect(lines.join("\n")).toContain("never runs as root");
    expect(readLog(p, "systemctl.log")).toBe("");
    expect(snapshot(p.home)).toEqual(before);
  });

  test("another instance's port, state folder and unit are refused together and left alone", async () => {
    const p = await sandbox();
    const state = join(p.root, "other-state");
    mkdirSync(join(state, "tmux"), { recursive: true });
    writeFileSync(join(state, "deckterm.db"), "other");
    writeFileSync(join(p.root, "ports"), "LISTEN 0 4096 127.0.0.1:4300 0.0.0.0:*\n");
    writeFileSync(join(p.root, "unit-known"), "");
    const before = snapshot(p.root);
    const lines: string[] = [];
    expect(await runInstaller([...ARGS, "--port", "4300", "--state-dir", state], deps(p, lines))).toBe(1);
    const text = lines.join("\n");
    expect(text).toContain("port 4300 is already in use");
    expect(text).toContain("already holds DeckTerm state");
    // The same finding is what a failed install leaves once the service has
    // written its state folder; the line says what to do in both cases.
    expect(text).toContain("For an install that runs, use --adopt.");
    expect(text).toContain("journalctl --user -u deckterm.service");
    expect(text).toContain("only if this server holds nothing you need, empty the state folder yourself or choose another --state-dir");
    expect(text).toContain("a unit named deckterm.service");
    expect(snapshot(p.root).filter((l) => !l.startsWith("/log"))).toEqual(before.filter((l) => !l.startsWith("/log")));
  });

  test("without --sudo the root step is printed, sudo is never called and nothing is written", async () => {
    const p = await sandbox();
    await rm(join(p.root, "linger"));
    const before = snapshot(p.home);
    const lines: string[] = [];
    expect(await runInstaller(ARGS, deps(p, lines))).toBe(1);
    expect(lines).toContain("  sudo install -o root -g root -m 0700 " + join(p.src, "scripts", "install-root.sh") + " /root/deckterm-install-root.sh");
    expect(lines).toContain("  sudo bash /root/deckterm-install-root.sh --user " + USER);
    expect(readLog(p, "sudo.log")).toBe("");
    expect(snapshot(p.home)).toEqual(before);
  });

  test("with --sudo, exactly the two printed root-step lines run with sudo (copy to /root, then run the copy), then the install goes on", async () => {
    const p = await sandbox();
    await rm(join(p.root, "linger"));
    const lines: string[] = [];
    expect(await runInstaller([...ARGS, "--sudo"], deps(p, lines))).toBe(0);
    const shown = lines.indexOf("Running the root step with sudo, exactly the two lines shown above:");
    expect(shown).toBeGreaterThan(-1);
    const printedLines = [lines[shown + 1]!.trim(), lines[shown + 2]!.trim()];
    expect(printedLines).toEqual([
      "sudo install -o root -g root -m 0700 " + join(p.src, "scripts", "install-root.sh") + " /root/deckterm-install-root.sh",
      "sudo bash /root/deckterm-install-root.sh --user " + USER,
    ]);
    // The same two lines as printed for a person, before the run.
    expect(lines.indexOf("  " + printedLines[0])).toBeLessThan(shown);
    expect(readLog(p, "sudo.log")).toBe(printedLines.map((l) => l.slice("sudo ".length)).join("\n") + "\n");
  });
});

describe("--uninstall and --purge", () => {
  test("--uninstall keeps the state folder and the settings file", async () => {
    const p = await sandbox();
    expect(await runInstaller(ARGS, deps(p, []))).toBe(0);
    const layout = layoutFor(p.home);
    const lines: string[] = [];
    expect(await runInstaller(["--uninstall"], deps(p, lines))).toBe(0);
    expect(existsSync(join(p.home, ".deckterm", "deckterm.db"))).toBe(true);
    expect(existsSync(layout.settingsFile)).toBe(true);
    expect(existsSync(layout.unitFile)).toBe(false);
    expect(existsSync(layout.currentLink)).toBe(false);
    expect(existsSync(layout.releasesDir)).toBe(false);
    expect(existsSync(layout.installRecord)).toBe(false);
    expect(readLog(p, "systemctl.log")).toContain("--user disable --now deckterm.service");
  });

  test("--uninstall --purge refuses unless the typed path matches, then deletes state and settings", async () => {
    const p = await sandbox();
    expect(await runInstaller(ARGS, deps(p, []))).toBe(0);
    const state = join(p.home, ".deckterm");
    const layout = layoutFor(p.home);
    const before = snapshot(p.home);
    expect(await runInstaller(["--uninstall", "--purge"], deps(p, [], { readLine: async () => state + "/" }))).toBe(1);
    expect(snapshot(p.home)).toEqual(before);
    expect(await runInstaller(["--uninstall", "--purge"], deps(p, [], { readLine: async () => state }))).toBe(0);
    expect(existsSync(state)).toBe(false);
    expect(existsSync(layout.settingsFile)).toBe(false);
    expect(existsSync(layout.deployRoot)).toBe(false);
  });
});

describe("--adopt", () => {
  test("registers an existing install and writes nothing into its state folder", async () => {
    const p = await sandbox();
    const layout = layoutFor(p.home);
    const state = join(p.root, "old-state");
    mkdirSync(join(state, "tmux"), { recursive: true, mode: 0o700 });
    writeFileSync(join(state, "deckterm.db"), "db");
    mkdirSync(layout.sharedDir, { recursive: true, mode: 0o700 });
    writeFileSync(layout.settingsFile, "PORT=4300\nDECKTERM_PUBLISH_MODE=cloudflare-access\nDECKTERM_STATE_DIR=" + state + "\n", { mode: 0o600 });
    const settingsBefore = readFileSync(layout.settingsFile, "utf8");
    const stateBefore = snapshot(state);
    const lines: string[] = [];
    expect(await runInstaller(["--adopt"], deps(p, lines))).toBe(0);
    expect(snapshot(state)).toEqual(stateBefore);
    expect(readFileSync(layout.settingsFile, "utf8")).toBe(settingsBefore);
    expect(JSON.parse(readFileSync(layout.installRecord, "utf8")).port).toBe(4300);
    // No current link yet: the driver runs in its normal mode (a backup first).
    expect(readLog(p, "driver.log")).toContain("ARGS " + REPO_VERSION + "\n");
  });
});

describe("the tools it runs are the stand-ins", () => {
  test("every program the installer found is in the test's own folder", async () => {
    const p = await sandbox();
    const facts = await gatherFacts(parseArgs(ARGS), deps(p, []));
    for (const [name, path] of Object.entries(facts.tools)) expect(path).toBe(join(p.bin, name));
    expect(facts.tmux.path).toBe(join(p.bin, "tmux"));
  });
});

describe("scripts/install.sh", () => {
  async function wrapper(p: Box, args: string[]) {
    const proc = Bun.spawn(["bash", join(repoRoot, "scripts", "install.sh"), ...args], {
      env: { HOME: p.home, PATH: p.bin + ":/usr/bin:/bin", LANG: "C.UTF-8" },
      stdout: "pipe",
      stderr: "pipe",
    });
    const [out, err, code] = await Promise.all([new Response(proc.stdout).text(), new Response(proc.stderr).text(), proc.exited]);
    return { code, output: out + err };
  }

  test("without Bun in ~/.bun it prints the documented command, runs nothing and writes nothing", async () => {
    const p = await sandbox();
    await rm(join(p.home, ".bun"), { recursive: true });
    const before = snapshot(p.home);
    const run = await wrapper(p, ARGS);
    expect(run.code).toBe(1);
    const pinned = readFileSync(join(repoRoot, ".bun-version"), "utf8").trim();
    expect(run.output).toContain('curl -fsSL https://bun.com/install | bash -s "bun-v' + pinned + '"');
    expect(run.output).toContain("never runs it");
    expect(readLog(p, "curl.log")).toBe("");
    expect(snapshot(p.home)).toEqual(before);
  });

  test("another Bun version in ~/.bun is refused", async () => {
    const p = await sandbox();
    await tool(join(p.home, ".bun", "bin"), "bun", "echo 1.3.4");
    const run = await wrapper(p, ARGS);
    expect(run.code).toBe(1);
    expect(run.output).toContain("Bun 1.3.4 is installed");
  });

  test("refuses root before anything else, and starts the TypeScript part without loading a .env or installing a package", () => {
    const text = readFileSync(join(repoRoot, "scripts", "install.sh"), "utf8");
    const body = text.split("\n").filter((l) => l && !l.startsWith("#"));
    expect(body.slice(0, 4).join("\n")).toContain('if [[ "${EUID}" -eq 0 ]]; then');
    expect(text).toContain('exec "$bun_bin" --no-env-file --no-install "$source_dir/scripts/install.ts" "$@"');
  });
});

describe("scripts/install-root.sh", () => {
  const script = join(repoRoot, "scripts", "install-root.sh");
  const text = readFileSync(script, "utf8");

  async function root(args: string[]) {
    const proc = Bun.spawn(["bash", script, ...args], { env: { PATH: "/usr/bin:/bin", LANG: "C.UTF-8" }, stdout: "pipe", stderr: "pipe" });
    const [out, err, code] = await Promise.all([new Response(proc.stdout).text(), new Response(proc.stderr).text(), proc.exited]);
    return { code, output: out + err };
  }

  test("checks its argument before anything else: a bad name, root, an unknown account, a missing --user", async () => {
    for (const args of [["--user", "bad;name"], ["--user", "Bad"], ["--user", "root"], ["--user", "no_such_account_x9"]]) {
      const run = await root(args);
      expect(run.code).toBe(1);
      expect(run.output).toContain("refused");
      expect(run.output).toContain("Nothing was changed");
    }
    expect((await root([])).code).toBe(2);
    expect((await root(["--user"])).code).toBe(2);
    expect((await root(["--user", USER, "--other"])).code).toBe(2);
  });

  test("as an ordinary account with a valid name it stops at the root check and changes nothing", async () => {
    if (process.geteuid!() === 0) return;
    const run = await root(["--user", USER]);
    expect(run.code).toBe(1);
    expect(run.output).toContain("run it as root");
    expect(run.output).not.toContain("Installing");
  });

  test("embeds the needrestart file's text and copies nothing from the release tree", () => {
    const marker = "<<'DECKTERM_NEEDRESTART'\n";
    const start = text.indexOf(marker) + marker.length;
    const end = text.indexOf("DECKTERM_NEEDRESTART\nchown");
    expect(text.slice(start, end)).toBe(readFileSync(join(repoRoot, "deploy/needrestart/deckterm.conf"), "utf8"));
    expect(text).toMatch(/needrestart reads its configuration files as Perl code,\n# as root/);
    const commands = text.split("\n").filter((l) => !l.trim().startsWith("#"));
    expect(commands.some((l) => /\bcp\b/.test(l))).toBe(false);
    expect(commands.some((l) => /\b(mv|ln|rsync|tee)\b/.test(l) && /script_dir|broker_installer|deploy\//.test(l))).toBe(false);
    // The release tree is named in exactly these lines: finding this script's
    // folder, the broker folder (used only with --isolation: the ownership
    // check and the broker installer), and this script itself (the check).
    expect(commands.filter((l) => l.includes("script_dir")).map((l) => l.trim())).toEqual([
      'script_dir=$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd -P)',
      'broker_dir="$script_dir/broker"',
      'self="$script_dir/$(basename "${BASH_SOURCE[0]}")"',
    ]);
  });

  test("does only the listed steps, and the broker only with --isolation", () => {
    const commands = text.split("\n").filter((l) => !l.trim().startsWith("#")).join("\n");
    expect(commands).toContain("apt-get install -y --no-install-recommends tmux curl rsync");
    expect(commands).toContain('loginctl enable-linger "$account"');
    expect(commands).toContain("/etc/needrestart/conf.d/deckterm.conf");
    expect(commands).toMatch(/if \[\[ "\$isolation" -eq 1 \]\]; then\n[^\n]*\n  bash "\$broker_installer" --service-user "\$account"\nfi/);
    expect((commands.match(/\$broker_installer"/g) || []).length).toBe(2);
    for (const forbidden of ["ufw", "iptables", "systemctl", "useradd", "chmod 4", "sudoers", "curl -", "wget", "| bash", "| sh"]) {
      expect(commands).not.toContain(forbidden);
    }
    expect(commands).not.toContain("/tmp");
  });
});

// Operator follow-up (slice 8).
describe("scripts/install-root.sh with --isolation", () => {
  const script = join(repoRoot, "scripts", "install-root.sh");
  const text = readFileSync(script, "utf8");

  test("run from a tree root does not own, it refuses with the root-owned-copy sentence and changes nothing", async () => {
    if (process.geteuid!() === 0) return;
    const proc = Bun.spawn(["bash", script, "--user", USER, "--isolation"], {
      env: { PATH: "/usr/bin:/bin", LANG: "C.UTF-8" },
      stdout: "pipe",
      stderr: "pipe",
    });
    const [out, err, code] = await Promise.all([new Response(proc.stdout).text(), new Response(proc.stderr).text(), proc.exited]);
    const output = out + err;
    expect(code).toBe(1);
    expect(output).toContain("install-root: refused: ");
    expect(output).toContain(ISOLATION_ROOT_COPY);
    expect(output).toContain("Nothing was changed.");
    expect(output).not.toContain("run it as root");
    expect(output).not.toContain("Installing");
  });

  test("checks ownership after the argument and account checks and before the root check", () => {
    const commands = text.split("\n").filter((l) => !l.trim().startsWith("#")).join("\n");
    const account = commands.indexOf('entry=$(getent passwd "$account")');
    const ownership = commands.indexOf("check_root_owned_tree");
    const call = commands.indexOf("\n  check_root_owned_tree\n");
    const rootCheck = commands.indexOf('if [[ "$EUID" -ne 0 ]]; then');
    expect(account).toBeGreaterThan(-1);
    expect(ownership).toBeGreaterThan(account);
    expect(call).toBeGreaterThan(account);
    expect(call).toBeLessThan(rootCheck);
    expect(commands).toMatch(/if \[\[ "\$isolation" -eq 1 \]\]; then\n  check_root_owned_tree\nfi/);
    expect(text).toContain(ISOLATION_ROOT_COPY);
  });

  test("the needrestart temporary file is removed on exit, and the comment says why its name is never read", () => {
    const lines = text.split("\n");
    const mk = lines.findIndex((l) => l.startsWith("needrestart_tmp=$(mktemp "));
    expect(lines[mk + 1]).toBe("trap 'rm -f -- \"$needrestart_tmp\"' EXIT");
    expect(text).toMatch(/needrestart reads only names ending in\s+(# )?\.conf/);
  });
});

// The import graph of scripts/install.ts, following only imports that load
// code at run time (an "import type" is erased).
type Import = { spec: string; typeOnly: boolean };
function importsOf(source: string): Import[] {
  const found: Import[] = [];
  for (const m of source.matchAll(/(?:^|\n)\s*(import|export)\s+(type\s+)?([^"';]*?)\s*from\s*["']([^"']+)["']/g)) {
    let typeOnly = Boolean(m[2]);
    const braces = /^\{([\s\S]*)\}$/.exec(m[3]!.trim());
    if (braces) {
      const names = braces[1]!.split(",").map((s) => s.trim()).filter(Boolean);
      if (names.length > 0 && names.every((n) => n.startsWith("type "))) typeOnly = true;
    }
    found.push({ spec: m[4]!, typeOnly });
  }
  for (const m of source.matchAll(/(?:^|\n)\s*import\s*["']([^"']+)["']/g)) found.push({ spec: m[1]!, typeOnly: false });
  for (const m of source.matchAll(/\b(?:import|require)\(\s*["']([^"']+)["']\s*\)/g)) found.push({ spec: m[1]!, typeOnly: false });
  return found;
}

function importWalk(entry: string): { files: string[]; external: string[] } {
  const files: string[] = [];
  const external = new Set<string>();
  const queue = [resolve(entry)];
  while (queue.length) {
    const path = queue.shift()!;
    if (files.includes(path)) continue;
    files.push(path);
    for (const { spec, typeOnly } of importsOf(readFileSync(path, "utf8"))) {
      if (typeOnly) continue;
      if (!spec.startsWith(".")) {
        external.add(spec);
        continue;
      }
      const base = resolve(dirname(path), spec);
      const target = [base, base + ".ts", base + ".js", join(base, "index.ts")].find((c) => existsSync(c) && statSync(c).isFile());
      if (!target) throw new Error("cannot resolve " + spec + " from " + path);
      queue.push(target);
    }
  }
  return { files, external: [...external].sort() };
}

describe("the installer needs no package and fetches nothing", () => {
  test("nothing scripts/install.ts loads, directly or through its imports, is a package", () => {
    const { files, external } = importWalk(join(repoRoot, "scripts", "install.ts"));
    expect(files.length).toBeGreaterThan(3);
    expect(external.filter((spec) => !spec.startsWith("node:") && !spec.startsWith("bun:"))).toEqual([]);
  });

  test("install.sh runs from a copy with no node_modules anywhere above it", async () => {
    const p = await sandbox();
    const copy = join(p.root, "copy");
    const { files } = importWalk(join(repoRoot, "scripts", "install.ts"));
    for (const rel of [...files.map((f) => relative(repoRoot, f)), "scripts/install.sh", ".bun-version"]) {
      mkdirSync(dirname(join(copy, rel)), { recursive: true });
      copyFileSync(join(repoRoot, rel), join(copy, rel));
    }
    for (let dir = copy; dir !== "/"; dir = dirname(dir)) expect(existsSync(join(dir, "node_modules"))).toBe(false);
    // ~/.bun/bin/bun is the real Bun of this test run.
    await rm(join(p.home, ".bun", "bin", "bun"));
    symlinkSync(process.execPath, join(p.home, ".bun", "bin", "bun"));
    const proc = Bun.spawn(["bash", join(copy, "scripts", "install.sh"), "--help"], {
      cwd: copy,
      env: { HOME: p.home, PATH: "/usr/bin:/bin", LANG: "C.UTF-8", TMPDIR: p.root },
      stdout: "pipe",
      stderr: "pipe",
    });
    const [out, err, code] = await Promise.all([new Response(proc.stdout).text(), new Response(proc.stderr).text(), proc.exited]);
    expect(err).toBe("");
    expect(code).toBe(0);
    expect(out).toContain("usage: bash scripts/install.sh");
    expect(existsSync(join(copy, "node_modules"))).toBe(false);
  });
});

// Review fixes C1 to C9 (slice 8).
describe("review C1: the root script works as one copied file without --isolation", () => {
  test("a copy of install-root.sh alone, in another folder, runs its argument checks and stops at the root check", async () => {
    const p = await sandbox();
    const alone = join(p.root, "alone");
    mkdirSync(alone);
    copyFileSync(join(repoRoot, "scripts", "install-root.sh"), join(alone, "deckterm-install-root.sh"));
    const runCopy = async (args: string[]) => {
      const proc = Bun.spawn(["bash", join(alone, "deckterm-install-root.sh"), ...args], { cwd: alone, env: { PATH: "/usr/bin:/bin", LANG: "C.UTF-8" }, stdout: "pipe", stderr: "pipe" });
      const [out, err, code] = await Promise.all([new Response(proc.stdout).text(), new Response(proc.stderr).text(), proc.exited]);
      return { code, output: out + err };
    };
    const bad = await runCopy(["--user", "bad;name"]);
    expect(bad.code).toBe(1);
    expect(bad.output).toContain("refused");
    if (process.geteuid!() === 0) return;
    const good = await runCopy(["--user", USER]);
    expect(good.code).toBe(1);
    expect(good.output).toContain("run it as root");
    expect(good.output).not.toContain("No such file");
    const text = readFileSync(join(repoRoot, "scripts", "install-root.sh"), "utf8");
    const scriptDirLine = text.indexOf("script_dir=$(");
    expect(text.lastIndexOf('if [[ "$isolation" -eq 1 ]]; then', scriptDirLine)).toBeGreaterThan(-1);
    expect(text.slice(text.lastIndexOf('if [[ "$isolation" -eq 1 ]]; then', scriptDirLine), scriptDirLine)).not.toContain("\nfi\n");
  });
});

describe("review C2: the ownership walk notices failures and checks the broker files by name", () => {
  const text = readFileSync(join(repoRoot, "scripts", "install-root.sh"), "utf8");
  const commands = text.split("\n").filter((l) => !l.trim().startsWith("#")).join("\n");

  test("find and stat are not read through a process substitution, and their exit status is required", () => {
    expect(commands).not.toMatch(/<\s*<\(\s*(find|stat)\b/);
    expect(commands).toMatch(/if ! listing=\$\(find "\$broker_dir" -mindepth 1 -printf '%p\\n'\); then/);
    expect(commands).toMatch(/if ! info=\$\(stat -c '%u %a' -- "\$path"\); then/);
  });

  test("the files checked by name are exactly the ones install-broker.sh installs or runs", () => {
    const broker = readFileSync(join(repoRoot, "scripts", "broker", "install-broker.sh"), "utf8");
    const used = [...new Set([...broker.matchAll(/\$SRC_DIR\/([A-Za-z0-9._-]+)/g)].map((m) => m[1]!))];
    const listed = /broker_files=\(([^)]*)\)/.exec(commands)![1]!.trim().split(/\s+/);
    expect(listed.sort()).toEqual(["install-broker.sh", ...used].sort());
  });
});

describe("review C3 to C9 in a temporary home", () => {
  test("C3: an existing ~/apps/deckterm that group or others can write is refused by name, and nothing is written", async () => {
    const p = await sandbox();
    const deployRoot = layoutFor(p.home).deployRoot;
    mkdirSync(deployRoot, { recursive: true, mode: 0o700 });
    await chmod(deployRoot, 0o775);
    const before = snapshot(p.home);
    const lines: string[] = [];
    expect(await runInstaller(ARGS, deps(p, lines))).toBe(1);
    expect(lines.join("\n")).toContain("~/apps/deckterm can be written by group or others");
    expect(snapshot(p.home)).toEqual(before);
  });

  test("C4: when the state folder became a link after planning, --purge stops and deletes nothing", async () => {
    const p = await sandbox();
    expect(await runInstaller(ARGS, deps(p, []))).toBe(0);
    const state = join(p.home, ".deckterm");
    const flags = { ...parseArgs(["--uninstall", "--purge"]), typedPath: state };
    const d = deps(p, []);
    const plan = planInstall(await gatherFacts(flags, d), flags);
    expect(plan.status).toBe("ready");
    const moved = join(p.root, "moved-state");
    await rename(state, moved);
    symlinkSync(moved, state);
    const lines: string[] = [];
    expect(await executePlan(plan as Extract<typeof plan, { status: "ready" }>, { log: (l) => lines.push(l), run: d.run, env: {}, uid: process.getuid!() })).toBe(1);
    expect(existsSync(join(moved, "deckterm.db"))).toBe(true);
    expect(existsSync(layoutFor(p.home).currentLink)).toBe(true);
    expect(existsSync(layoutFor(p.home).installRecord)).toBe(true);
    expect(lines.join("\n")).toContain("nothing was deleted");
  });

  test("C4: when the settings file names another state folder by then, --purge stops and deletes nothing", async () => {
    const p = await sandbox();
    expect(await runInstaller(ARGS, deps(p, []))).toBe(0);
    const state = join(p.home, ".deckterm");
    const flags = { ...parseArgs(["--uninstall", "--purge"]), typedPath: state };
    const d = deps(p, []);
    const plan = planInstall(await gatherFacts(flags, d), flags);
    const settingsFile = layoutFor(p.home).settingsFile;
    writeFileSync(settingsFile, readFileSync(settingsFile, "utf8").replace("DECKTERM_STATE_DIR=" + state, "DECKTERM_STATE_DIR=" + join(p.root, "other")));
    expect(await executePlan(plan as Extract<typeof plan, { status: "ready" }>, { log: () => {}, run: d.run, env: {}, uid: process.getuid!() })).toBe(1);
    expect(existsSync(join(state, "deckterm.db"))).toBe(true);
    expect(existsSync(layoutFor(p.home).currentLink)).toBe(true);
  });

  test("C5: uninstall leaves backup units the installer did not install", async () => {
    const p = await sandbox();
    expect(await runInstaller(ARGS, deps(p, []))).toBe(0);
    const unitDir = layoutFor(p.home).unitDir;
    writeFileSync(join(unitDir, "deckterm-backup.service"), "# the owner's own\n");
    writeFileSync(join(unitDir, "deckterm-backup.timer"), "# the owner's own\n");
    expect(JSON.parse(readFileSync(layoutFor(p.home).installRecord, "utf8")).backupInstalled).toBe(false);
    expect(await runInstaller(["--uninstall"], deps(p, []))).toBe(0);
    expect(readFileSync(join(unitDir, "deckterm-backup.service"), "utf8")).toBe("# the owner's own\n");
    expect(existsSync(join(unitDir, "deckterm-backup.timer"))).toBe(true);
    expect(readLog(p, "systemctl.log")).not.toContain("deckterm-backup.timer");
  });

  test("C5: uninstall refuses an install.json it does not understand", async () => {
    const p = await sandbox();
    expect(await runInstaller(ARGS, deps(p, []))).toBe(0);
    const record = layoutFor(p.home).installRecord;
    writeFileSync(record, JSON.stringify({ ...JSON.parse(readFileSync(record, "utf8")), unit: "other.service" }));
    const lines: string[] = [];
    expect(await runInstaller(["--uninstall"], deps(p, lines))).toBe(1);
    expect(existsSync(layoutFor(p.home).currentLink)).toBe(true);
    expect(lines.join("\n")).toContain("install.json");
  });

  test("C6: --adopt refuses a state folder inside the release folders", async () => {
    const p = await sandbox();
    const layout = layoutFor(p.home);
    const state = join(layout.releasesDir, "r1", "state");
    mkdirSync(state, { recursive: true, mode: 0o700 });
    mkdirSync(layout.sharedDir, { mode: 0o700 });
    writeFileSync(join(state, "deckterm.db"), "db");
    writeFileSync(join(layout.sharedDir, ".env"), "PORT=4300\nDECKTERM_PUBLISH_MODE=cloudflare-access\nDECKTERM_STATE_DIR=" + state + "\n", { mode: 0o600 });
    const lines: string[] = [];
    expect(await runInstaller(["--adopt"], deps(p, lines))).toBe(1);
    expect(existsSync(layout.installRecord)).toBe(false);
    expect(lines.join("\n")).toContain("release folders");
  });

  test("C7: a failing stop leaves everything in place", async () => {
    const p = await sandbox();
    expect(await runInstaller(ARGS, deps(p, []))).toBe(0);
    writeFileSync(join(p.root, "systemctl-fail"), "--user disable --now deckterm.service");
    expect(await runInstaller(["--uninstall"], deps(p, []))).toBe(1);
    const layout = layoutFor(p.home);
    expect(existsSync(layout.currentLink)).toBe(true);
    expect(existsSync(layout.releasesDir)).toBe(true);
    expect(existsSync(layout.installRecord)).toBe(true);
    expect(existsSync(layout.unitFile)).toBe(true);
  });

  test("C7: a unit that is still active after the stop leaves everything in place", async () => {
    const p = await sandbox();
    expect(await runInstaller(ARGS, deps(p, []))).toBe(0);
    writeFileSync(join(p.root, "active-deckterm.service"), "");
    const lines: string[] = [];
    expect(await runInstaller(["--uninstall"], deps(p, lines))).toBe(1);
    expect(existsSync(layoutFor(p.home).currentLink)).toBe(true);
    expect(existsSync(layoutFor(p.home).unitFile)).toBe(true);
    expect(lines.join("\n")).toContain("deckterm.service is still active");
  });

  test("C7: a backup in progress is refused before the timer is touched", async () => {
    const p = await sandbox();
    expect(await runInstaller([...ARGS, "--with-backup"], deps(p, []))).toBe(0);
    writeFileSync(join(p.root, "active-deckterm-backup.service"), "");
    const callsBefore = readLog(p, "systemctl.log");
    const lines: string[] = [];
    expect(await runInstaller(["--uninstall"], deps(p, lines))).toBe(1);
    expect(readLog(p, "systemctl.log").slice(callsBefore.length)).not.toContain("disable");
    expect(existsSync(layoutFor(p.home).currentLink)).toBe(true);
    expect(lines.join("\n")).toContain("a backup is running");
  });

  test("C8: install, uninstall, uninstall again, purge, install again", async () => {
    const p = await sandbox();
    const layout = layoutFor(p.home);
    const state = join(p.home, ".deckterm");
    expect(await runInstaller(ARGS, deps(p, []))).toBe(0);
    const first: string[] = [];
    expect(await runInstaller(["--uninstall"], deps(p, first))).toBe(0);
    const kept = JSON.parse(readFileSync(join(layout.sharedDir, "uninstalled.json"), "utf8"));
    expect(kept).toEqual({ unit: "deckterm.service", stateKept: true, settingsKept: true, uninstalledAt: "2026-12-12T10:00:00.000Z" });
    expect(mode(join(layout.sharedDir, "uninstalled.json"))).toBe(0o600);
    expect(first.join("\n")).toContain("bash scripts/install.sh --uninstall --purge");
    const again: string[] = [];
    expect(await runInstaller(["--uninstall"], deps(p, again))).toBe(0);
    expect(again.join("\n")).toContain("Nothing to do");
    expect(await runInstaller(["--uninstall", "--purge"], deps(p, [], { readLine: async () => state }))).toBe(0);
    expect(existsSync(state)).toBe(false);
    expect(existsSync(layout.settingsFile)).toBe(false);
    expect(existsSync(layout.deployRoot)).toBe(false);
    expect(await runInstaller(ARGS, deps(p, []))).toBe(0);
    expect(existsSync(join(layout.sharedDir, "uninstalled.json"))).toBe(false);
  });

  test("C8: --adopt after a plain uninstall registers the install and removes uninstalled.json", async () => {
    const p = await sandbox();
    const layout = layoutFor(p.home);
    expect(await runInstaller(ARGS, deps(p, []))).toBe(0);
    expect(await runInstaller(["--uninstall"], deps(p, []))).toBe(0);
    expect(existsSync(join(layout.sharedDir, "uninstalled.json"))).toBe(true);
    expect(await runInstaller(["--adopt"], deps(p, []))).toBe(0);
    expect(existsSync(layout.installRecord)).toBe(true);
    expect(existsSync(join(layout.sharedDir, "uninstalled.json"))).toBe(false);
  });

  test("C9: a write that fails after the file was created removes the file, and the undo is registered first", async () => {
    const p = await sandbox();
    const path = join(p.root, "half.json");
    const order: string[] = [];
    let thrown: unknown = null;
    try {
      await createExclusive(path, "content", 0o600, () => order.push("registered"), {
        open: async (file: string, flags: string, m: number) => {
          const { open } = await import("node:fs/promises");
          const handle = await open(file, flags, m);
          order.push("created");
          return Object.assign(Object.create(Object.getPrototypeOf(handle)), handle, {
            writeFile: async () => {
              order.push("write failed");
              throw new Error("ENOSPC: no space left on device");
            },
            chmod: (x: number) => handle.chmod(x),
            close: () => handle.close(),
          });
        },
      });
    } catch (err) {
      thrown = err;
    }
    expect(String(thrown)).toContain("ENOSPC");
    expect(order).toEqual(["created", "registered", "write failed"]);
    expect(existsSync(path)).toBe(false);
  });
});

// Hardening slice H1 (after the second review of installer slice 8). Each
// test failed before the change.
describe("hardening slice H1 in a temporary home", () => {
  const gid = process.getgid!();
  async function groupFiles(p: Box, members: string) {
    const group = join(p.etc, "group");
    const passwd = join(p.etc, "passwd");
    writeFileSync(group, "grp:x:" + gid + ":" + members + "\n");
    writeFileSync(passwd, USER + ":x:" + process.getuid!() + ":" + gid + "::" + p.home + ":/bin/bash\n");
    return { groupFile: group, passwdFile: passwd } as Partial<MainDeps>;
  }

  test("C3: a group-writable ~/.config is refused when the primary group has another member, and accepted when it is private", async () => {
    const p = await sandbox();
    mkdirSync(join(p.home, ".config"), { mode: 0o700 });
    chmodSync(join(p.home, ".config"), 0o775);
    const before = snapshot(p.home);
    const lines: string[] = [];
    expect(await runInstaller(ARGS, deps(p, lines, await groupFiles(p, "someone_else")))).toBe(1);
    expect(lines.join("\n")).toContain("~/.config can be written by this account's primary group, but that group is not private to this account");
    expect(lines.join("\n")).toContain("chmod g-w ~/.config");
    expect(snapshot(p.home)).toEqual(before);
    expect(await runInstaller(ARGS, deps(p, [], await groupFiles(p, "")))).toBe(0);
  });

  test("C4: a --state-dir below a folder others can write is refused by name and nothing is written; below a private folder it installs", async () => {
    const p = await sandbox();
    const open = join(p.root, "open");
    mkdirSync(open);
    chmodSync(open, 0o777);
    const before = snapshot(p.root);
    const lines: string[] = [];
    expect(await runInstaller([...ARGS, "--state-dir", join(open, "state")], deps(p, lines))).toBe(1);
    expect(lines.join("\n")).toContain("the state folder lies under " + open + ", which can be written by other accounts");
    expect(snapshot(p.root).filter((l) => !l.startsWith("/log"))).toEqual(before.filter((l) => !l.startsWith("/log")));
    chmodSync(open, 0o700);
    expect(await runInstaller([...ARGS, "--state-dir", join(open, "state")], deps(p, []))).toBe(0);
  });

  test("C4: the command line itself checks the folders above: a home under the shared temporary folder is refused", async () => {
    const p = await sandbox();
    const proc = Bun.spawn([process.execPath, "--no-env-file", "--no-install", join(repoRoot, "scripts", "install.ts"), "--uninstall"], {
      cwd: p.root,
      env: { HOME: p.home, PATH: p.bin + ":/usr/bin:/bin", LANG: "C.UTF-8", XDG_RUNTIME_DIR: join(p.root, "run") },
      stdout: "pipe",
      stderr: "pipe",
    });
    const [out, err, code] = await Promise.all([new Response(proc.stdout).text(), new Response(proc.stderr).text(), proc.exited]);
    expect(code).toBe(1);
    expect(out + err).toMatch(/lies under \/[^,]*, which can be written by other accounts/);
  });

  test("C4: when a folder above becomes writable by others during a run, the undo keeps what it would have removed", async () => {
    const p = await sandbox();
    const lines: string[] = [];
    try {
      const code = await runInstaller(ARGS, deps(p, lines, {
        validate: () => {
          chmodSync(p.home, 0o777);
          return [{ level: "error", key: "TRUSTED_ORIGINS", problem: "made-up refusal.", fix: "none" }];
        },
      }));
      expect(code).toBe(1);
    } finally {
      chmodSync(p.home, 0o700);
    }
    const layout = layoutFor(p.home);
    expect(existsSync(layout.settingsFile)).toBe(true);
    expect(lines.join("\n")).toContain("  - kept the settings file " + layout.settingsFile + " (" + p.home + " can be written by other accounts, so it was not removed)");
    expect(lines.join("\n")).not.toContain("  - removed ");
  });

  test("C4: --purge stops when the state folder's real path cannot be read, instead of taking it as gone", async () => {
    const p = await sandbox();
    const outer = join(p.root, "outer");
    mkdirSync(outer, { mode: 0o700 });
    const state = join(outer, "state");
    expect(await runInstaller([...ARGS, "--state-dir", state], deps(p, []))).toBe(0);
    const flags = { ...parseArgs(["--uninstall", "--purge"]), typedPath: state };
    const d = deps(p, []);
    const plan = planInstall(await gatherFacts(flags, d), flags);
    expect(plan.status).toBe("ready");
    const lines: string[] = [];
    chmodSync(outer, 0o000);
    let code: number;
    try {
      code = await executePlan(plan as Extract<typeof plan, { status: "ready" }>, { log: (l) => lines.push(l), run: d.run, env: {} });
    } finally {
      chmodSync(outer, 0o700);
    }
    expect(code).toBe(1);
    expect(lines.join("\n")).toContain("the state folder cannot be checked (EACCES)");
    expect(existsSync(join(state, "deckterm.db"))).toBe(true);
    expect(existsSync(layoutFor(p.home).currentLink)).toBe(true);
    expect(existsSync(layoutFor(p.home).settingsFile)).toBe(true);
  });

  test("C4: createExclusive's undo leaves a file that was replaced after it was created", async () => {
    const p = await sandbox();
    const path = join(p.root, "made.json");
    let undo: (() => Promise<void>) | null = null;
    await createExclusive(path, "ours", 0o600, (u) => (undo = u));
    const other = join(p.root, "other.json");
    writeFileSync(other, "someone else's");
    renameSync(other, path);
    let thrown: unknown = null;
    await undo!().catch((err: unknown) => (thrown = err));
    expect(String(thrown)).toContain("no longer the file this run created");
    expect(readFileSync(path, "utf8")).toBe("someone else's");
    // Its own file it still removes.
    const own = join(p.root, "own.json");
    let undoOwn: (() => Promise<void>) | null = null;
    await createExclusive(own, "ours", 0o600, (u) => (undoOwn = u));
    await undoOwn!();
    expect(existsSync(own)).toBe(false);
  });

  test("C5: install.json lists each file created, with size and SHA-256; a drop-in added later by someone else survives uninstall", async () => {
    const p = await sandbox();
    expect(await runInstaller([...ARGS, "--with-backup"], deps(p, []))).toBe(0);
    const layout = layoutFor(p.home);
    const record = JSON.parse(readFileSync(layout.installRecord, "utf8"));
    expect(record.createdFiles.map((f: { path: string }) => f.path)).toEqual([layout.unitFile, layout.backupService, layout.backupTimer]);
    for (const f of record.createdFiles) {
      const data = readFileSync(f.path);
      expect(f.size).toBe(data.length);
      expect(f.sha256).toBe(createHash("sha256").update(data).digest("hex"));
    }
    // The review's case: no drop-in was installed; an administrator adds one.
    mkdirSync(dirname(layout.backupDropIn), { recursive: true });
    writeFileSync(layout.backupDropIn, "[Service]\nEnvironment=ADDED_BY_ADMIN=1\n");
    const lines: string[] = [];
    expect(await runInstaller(["--uninstall"], deps(p, lines))).toBe(0);
    expect(readFileSync(layout.backupDropIn, "utf8")).toBe("[Service]\nEnvironment=ADDED_BY_ADMIN=1\n");
    expect(existsSync(layout.backupService)).toBe(false);
    expect(existsSync(layout.backupTimer)).toBe(false);
    expect(lines.join("\n")).toContain("kept " + layout.backupDropIn + ": install.json does not list it as a file the installer created");
  });

  test("C5: a backup file changed after the install, and every backup file of an older install.json without the list, are kept", async () => {
    const p = await sandbox();
    const layout = layoutFor(p.home);
    expect(await runInstaller([...ARGS, "--with-backup"], deps(p, []))).toBe(0);
    writeFileSync(layout.backupTimer, readFileSync(layout.backupTimer, "utf8") + "# changed by the administrator\n");
    const lines: string[] = [];
    expect(await runInstaller(["--uninstall"], deps(p, lines))).toBe(0);
    expect(existsSync(layout.backupTimer)).toBe(true);
    expect(existsSync(layout.backupService)).toBe(false);
    expect(lines.join("\n")).toContain("kept " + layout.backupTimer + ": it changed after the installer created it");

    const q = await sandbox();
    const ql = layoutFor(q.home);
    expect(await runInstaller([...ARGS, "--with-backup"], deps(q, []))).toBe(0);
    const old = JSON.parse(readFileSync(ql.installRecord, "utf8"));
    delete old.createdFiles;
    writeFileSync(ql.installRecord, JSON.stringify(old, null, 2) + "\n");
    const qLines: string[] = [];
    expect(await runInstaller(["--uninstall"], deps(q, qLines))).toBe(0);
    expect(existsSync(ql.backupService)).toBe(true);
    expect(existsSync(ql.backupTimer)).toBe(true);
    expect(existsSync(ql.unitFile)).toBe(false);
    expect(qLines.join("\n")).toContain("kept " + ql.backupService + ": install.json does not list it");
  });

  test("C6: --adopt refuses a database file that is a link into the release folders", async () => {
    const p = await sandbox();
    const layout = layoutFor(p.home);
    const state = join(p.root, "old-state");
    mkdirSync(state, { mode: 0o700 });
    mkdirSync(join(layout.releasesDir, "r1"), { recursive: true, mode: 0o700 });
    writeFileSync(join(layout.releasesDir, "r1", "deckterm.db"), "db");
    symlinkSync(join(layout.releasesDir, "r1", "deckterm.db"), join(state, "deckterm.db"));
    mkdirSync(layout.sharedDir, { recursive: true, mode: 0o700 });
    writeFileSync(layout.settingsFile, "PORT=4300\nDECKTERM_PUBLISH_MODE=cloudflare-access\nDECKTERM_STATE_DIR=" + state + "\n", { mode: 0o600 });
    const lines: string[] = [];
    expect(await runInstaller(["--adopt"], deps(p, lines))).toBe(1);
    expect(existsSync(layout.installRecord)).toBe(false);
    expect(lines.join("\n")).toContain("the database file (deckterm.db in the state folder) is a link to a file inside the release folders");
  });

  test("C6: --uninstall refuses a settings file that is a link into the current release, and removes nothing", async () => {
    const p = await sandbox();
    const layout = layoutFor(p.home);
    expect(await runInstaller(ARGS, deps(p, []))).toBe(0);
    const inRelease = join(realpathSync(layout.currentLink), ".env");
    renameSync(layout.settingsFile, inRelease);
    symlinkSync(inRelease, layout.settingsFile);
    const lines: string[] = [];
    expect(await runInstaller(["--uninstall"], deps(p, lines))).toBe(1);
    expect(existsSync(inRelease)).toBe(true);
    expect(existsSync(layout.unitFile)).toBe(true);
    expect(lines.join("\n")).toContain("the settings file ~/apps/deckterm/shared/.env is a link to a file inside the release folders");
  });

  describe("C7: a backup that starts while the timer is being stopped", () => {
    async function uninstallWith(answers: string[]) {
      const p = await sandbox();
      expect(await runInstaller([...ARGS, "--with-backup"], deps(p, []))).toBe(0);
      const flags = parseArgs(["--uninstall"]);
      const d = deps(p, []);
      const plan = planInstall(await gatherFacts(flags, d), flags);
      expect(plan.status).toBe("ready");
      const events: string[] = [];
      let sleeps = 0;
      const lines: string[] = [];
      const code = await executePlan(plan as Extract<typeof plan, { status: "ready" }>, {
        log: (l) => lines.push(l),
        env: {},
        run: async (argv, env) => {
          events.push(argv.slice(1).join(" "));
          return d.run!(argv, env);
        },
        capture: async (argv) => {
          const unit = argv.at(-1)!;
          events.push("is-active " + unit);
          const answer = unit === "deckterm-backup.service" ? (answers.shift() ?? "active") : "inactive";
          return { code: answer === "active" ? 0 : 3, stdout: answer + "\n" };
        },
        sleep: async () => {
          sleeps++;
        },
      });
      return { p, code, events, sleeps, lines };
    }

    test("still running after the bounded wait: refused, the service not stopped, nothing removed", async () => {
      const { p, code, events, sleeps, lines } = await uninstallWith(["inactive"]);
      expect(code).toBe(1);
      const timer = events.indexOf("--user disable --now deckterm-backup.timer");
      expect(timer).toBeGreaterThan(events.indexOf("is-active deckterm-backup.service"));
      expect(events.lastIndexOf("is-active deckterm-backup.service")).toBeGreaterThan(timer);
      expect(events).not.toContain("--user disable --now deckterm.service");
      expect(sleeps).toBe(60);
      expect(existsSync(layoutFor(p.home).currentLink)).toBe(true);
      expect(lines.join("\n")).toContain("a backup is still running (deckterm-backup.service is active) 60 s after its timer was stopped");
    });

    test("finishing within the wait: the uninstall goes on after it", async () => {
      const { p, code, events, sleeps } = await uninstallWith(["inactive", "active", "active", "inactive"]);
      expect(code).toBe(0);
      expect(sleeps).toBe(2);
      expect(events.indexOf("--user disable --now deckterm.service")).toBeGreaterThan(events.lastIndexOf("is-active deckterm-backup.service"));
      expect(existsSync(layoutFor(p.home).currentLink)).toBe(false);
    });
  });
});

// Hardening slice H1, round 2: the folder check is on by default, and the undo
// of a copied unit file checks it is still the copied file.
describe("hardening slice H1, round 2", () => {
  test("C4: without the test seam the folder check is on: a home below the shared temporary folder is refused and nothing is written", async () => {
    const p = await sandbox();
    const before = snapshot(p.root);
    const lines: string[] = [];
    expect(await runInstaller(ARGS, deps(p, lines, { trustedFolders: undefined }))).toBe(1);
    expect(lines.join("\n")).toMatch(/lies under \/[^,]*, which can be written by other accounts/);
    expect(snapshot(p.root).filter((l) => !l.startsWith("/log"))).toEqual(before.filter((l) => !l.startsWith("/log")));
  });

  test("the undo of a copied unit file leaves it when it was replaced after the copy", async () => {
    const p = await sandbox();
    const layout = layoutFor(p.home);
    const lines: string[] = [];
    const base = deps(p, lines);
    const code = await runInstaller(ARGS, deps(p, lines, {
      run: async (argv, env) => {
        if (argv.some((a) => a.endsWith("deploy_release.sh"))) {
          const other = join(p.root, "replacement.service");
          writeFileSync(other, "# someone else's unit\n");
          renameSync(other, layout.unitFile);
          return 3;
        }
        return base.run!(argv, env);
      },
    }));
    expect(code).toBe(1);
    expect(readFileSync(layout.unitFile, "utf8")).toBe("# someone else's unit\n");
    expect(lines).toContain("  - kept the file " + layout.unitFile + " (it is no longer the file this run created, so it was left in place)");
    expect(existsSync(layout.settingsFile)).toBe(false);
  });
});

// Independent review of hardening slice H1: F1 (every folder a link passes
// through is checked) and F2 (what is copied or run as root, and the unit
// sources, must be changeable only by root and this account). The namespace
// import keeps the named imports above as they were.
describe("independent review F1: the walk through links", () => {
  const guard = () => ({ uid: process.getuid!(), privateGid: null, trusted: TMP_CHAIN });

  test("a two-link chain through a folder others can write is refused and names that folder; through safe folders it passes", async () => {
    const p = await sandbox();
    const a = join(p.root, "A");
    const team = join(p.root, "team");
    mkdirSync(a, { mode: 0o700 });
    mkdirSync(team, { mode: 0o700 });
    chmodSync(team, 0o777);
    symlinkSync(a, join(team, "route"));
    symlinkSync(join(team, "route"), join(p.root, "apps"));
    expect(await Inst.unsafeFolderAbove(join(p.root, "apps", "deckterm"), guard())).toEqual({ dir: team, why: "can be written by other accounts" });
    chmodSync(team, 0o700);
    expect(await Inst.unsafeFolderAbove(join(p.root, "apps", "deckterm"), guard())).toBeNull();
  });

  test("a loop of links is refused", async () => {
    const p = await sandbox();
    symlinkSync(join(p.root, "l2"), join(p.root, "l1"));
    symlinkSync(join(p.root, "l1"), join(p.root, "l2"));
    const found = await Inst.unsafeFolderAbove(join(p.root, "l1", "x"), guard());
    expect(found?.why).toBe("leads through more than 40 links (a loop of links)");
  });

  test("a relative link (../x) is resolved from the folder that holds it, and the folders it passes are checked", async () => {
    const p = await sandbox();
    const open = join(p.root, "open");
    for (const dir of [join(p.root, "dirA"), join(p.root, "B"), open]) mkdirSync(dir, { mode: 0o700 });
    chmodSync(open, 0o777);
    symlinkSync("../B", join(open, "route"));
    symlinkSync("../open/route", join(p.root, "dirA", "rel"));
    expect(await Inst.unsafeFolderAbove(join(p.root, "dirA", "rel", "x"), guard())).toEqual({ dir: open, why: "can be written by other accounts" });
    chmodSync(open, 0o700);
    expect(await Inst.unsafeFolderAbove(join(p.root, "dirA", "rel", "x"), guard())).toBeNull();
    // And it really ended in B: a B others can write is named.
    chmodSync(join(p.root, "B"), 0o777);
    expect(await Inst.unsafeFolderAbove(join(p.root, "dirA", "rel", "x"), guard())).toEqual({ dir: join(p.root, "B"), why: "can be written by other accounts" });
  });
});

describe("independent review F2: the release the installer copies from", () => {
  test("a root script others can write is refused in the printed flow and with --sudo: no root step is printed and sudo never runs", async () => {
    const p = await sandbox();
    await rm(join(p.root, "linger"));
    const script = join(p.src, "scripts", "install-root.sh");
    chmodSync(script, 0o757);
    const before = snapshot(p.home);
    const lines: string[] = [];
    expect(await runInstaller(ARGS, deps(p, lines))).toBe(1);
    const text = lines.join("\n");
    expect(text).toContain("the release you install from is not safe: " + script + " can be written by other accounts");
    expect(text).toContain("Fix: chmod o-w " + script);
    expect(text).not.toContain("sudo bash /root/deckterm-install-root.sh");
    const withSudo: string[] = [];
    expect(await runInstaller([...ARGS, "--sudo"], deps(p, withSudo))).toBe(1);
    expect(readLog(p, "sudo.log")).toBe("");
    expect(snapshot(p.home)).toEqual(before);
  });

  test("a root script owned by another account is refused (the account id of the check is the seam)", async () => {
    const p = await sandbox();
    const script = join(p.src, "scripts", "install-root.sh");
    const otherAccount = { uid: process.getuid!() + 4242, privateGid: null, trusted: [...TMP_CHAIN, p.root, p.src, join(p.src, "scripts")] };
    const found = await Inst.unsafeSourceFile(script, otherAccount);
    expect(found).toEqual({ path: script, why: "belongs to another account" });
    expect(Inst.sourceRefusal("scripts/install-root.sh", found!, "svc")).toContain("Fix: use a release this account owns, or have root run: chown svc " + script);
    // A link in place of the file is refused too.
    await rename(script, script + ".real");
    symlinkSync(script + ".real", script);
    expect((await Inst.unsafeSourceFile(script, { ...otherAccount, uid: process.getuid!() }))?.why).toBe("is not a regular file (a link or something else)");
  });

  test("a unit source others can write is refused and nothing is written", async () => {
    const p = await sandbox();
    const unit = join(p.src, "deploy", "systemd", "deckterm.service");
    chmodSync(unit, 0o646);
    const before = snapshot(p.home);
    const lines: string[] = [];
    expect(await runInstaller(ARGS, deps(p, lines))).toBe(1);
    expect(lines.join("\n")).toContain("the release you install from is not safe: " + unit + " can be written by other accounts, and deploy/systemd/deckterm.service is in it");
    expect(snapshot(p.home)).toEqual(before);
  });

  test("a root script that becomes writable by others right before --sudo copies it is refused, and sudo never runs", async () => {
    const p = await sandbox();
    await rm(join(p.root, "linger"));
    const script = join(p.src, "scripts", "install-root.sh");
    const lines: string[] = [];
    const code = await runInstaller([...ARGS, "--sudo"], deps(p, lines, {
      log: (line) => {
        lines.push(...line.split("\n"));
        if (line.startsWith("Copy that one script")) chmodSync(script, 0o757);
      },
    }));
    expect(code).toBe(1);
    expect(readLog(p, "sudo.log")).toBe("");
    expect(lines.join("\n")).toContain("it changed after the check above; the root step was not run");
  });

  test("an ordinary checkout (files 0664, folders 0775, a private group) installs, with --sudo", async () => {
    const p = await sandbox();
    await rm(join(p.root, "linger"));
    const gid = process.getgid!();
    writeFileSync(join(p.etc, "group"), "grp:x:" + gid + ":\n");
    writeFileSync(join(p.etc, "passwd"), USER + ":x:" + process.getuid!() + ":" + gid + "::" + p.home + ":/bin/bash\n");
    for (const dir of [p.src, join(p.src, "scripts"), join(p.src, "deploy"), join(p.src, "deploy", "systemd")]) chmodSync(dir, 0o775);
    for (const rel of ["scripts/install-root.sh", "deploy/systemd/deckterm.service", "deploy/systemd/deckterm-backup.service", "deploy/systemd/deckterm-backup.timer"]) {
      chmodSync(join(p.src, rel), 0o664);
    }
    const files = { groupFile: join(p.etc, "group"), passwdFile: join(p.etc, "passwd") };
    expect(await runInstaller([...ARGS, "--sudo", "--with-backup"], deps(p, [], files))).toBe(0);
    expect(readLog(p, "sudo.log").split("\n").filter(Boolean)).toHaveLength(2);
  });
});

// Round 3 of hardening slice H1: link targets are read as bytes (R1), and the
// whole release the driver copies is checked (R2).
describe("round 3, R1: a link target that is not valid UTF-8", () => {
  test("a link whose target holds the byte 0xff, through a folder others can write, is refused", async () => {
    const p = await sandbox();
    const open = join(p.root, "open");
    mkdirSync(open, { mode: 0o700 });
    chmodSync(open, 0o777);
    // The folder name and the link target are bytes (Buffer paths), not text.
    const odd = Buffer.concat([Buffer.from(open + "/A"), Buffer.from([0xff])]);
    mkdirSync(odd, { mode: 0o700 });
    symlinkSync(odd, join(p.root, "apps"));
    const guard = { uid: process.getuid!(), privateGid: null, trusted: TMP_CHAIN };
    expect(await Inst.unsafeFolderAbove(join(p.root, "apps", "deckterm"), guard)).toEqual({
      dir: join(p.root, "apps"),
      why: "is a link whose target is not plain text (not valid UTF-8)",
    });
  });
});

describe("round 3, R2: the whole release the driver copies", () => {
  const guard = (over: Record<string, unknown> = {}) => ({ uid: process.getuid!(), privateGid: null, trusted: TMP_CHAIN, ...over });

  test("one file mode 0666 deep in the tree is refused and named, and nothing is written", async () => {
    const p = await sandbox();
    const deep = join(p.src, "web", "a", "b");
    mkdirSync(deep, { recursive: true, mode: 0o700 });
    const loose = join(deep, "app.js");
    writeFileSync(loose, "x");
    chmodSync(loose, 0o666);
    expect(await Inst.unsafeReleaseTree(p.src, guard(), "svc")).toEqual({
      count: 1,
      problems: [{ path: loose, why: "can be written by other accounts", fix: "chmod o-w " + loose }],
      fixAll: "chmod -R o-w " + p.src,
    });
    const before = snapshot(p.home);
    const lines: string[] = [];
    expect(await runInstaller(ARGS, deps(p, lines))).toBe(1);
    const text = lines.join("\n");
    expect(text).toContain("the release you install from is not safe: " + loose + " can be written by other accounts; the release driver copies the whole release");
    expect(text).toContain("to fix the usual case for the whole release at once: chmod -R o-w " + p.src);
    expect(snapshot(p.home)).toEqual(before);
  });

  test("a folder mode 0777 inside the release is refused", async () => {
    const p = await sandbox();
    const open = join(p.src, "web");
    mkdirSync(open, { mode: 0o700 });
    chmodSync(open, 0o777);
    const lines: string[] = [];
    expect(await runInstaller(ARGS, deps(p, lines))).toBe(1);
    expect(lines.join("\n")).toContain("the release you install from is not safe: " + open + " can be written by other accounts");
  });

  test("a file of another owner is refused (the account id of the check is the seam)", async () => {
    const p = await sandbox();
    const other = guard({ uid: process.getuid!() + 4242, trusted: [...TMP_CHAIN, p.root, p.src] });
    const found = await Inst.unsafeReleaseTree(p.src, other, "svc");
    expect(found.count).toBeGreaterThan(5);
    expect(found.problems).toHaveLength(5);
    for (const problem of found.problems) {
      expect(problem.why).toBe("belongs to another account");
      expect(problem.fix).toBe("have root run: chown svc " + problem.path);
    }
    expect(found.fixAll).toBe("sudo chown -R svc " + p.src);
  });

  test("a link that leaves the release is refused; a link that stays inside passes", async () => {
    const p = await sandbox();
    symlinkSync("../scripts", join(p.src, "deploy", "in"));
    symlinkSync(join(p.src, "package.json"), join(p.src, "pkg"));
    expect((await Inst.unsafeReleaseTree(p.src, guard(), "svc")).count).toBe(0);
    symlinkSync(p.root, join(p.src, "deploy", "out"));
    symlinkSync("../../log", join(p.src, "scripts", "up"));
    const found = await Inst.unsafeReleaseTree(p.src, guard(), "svc");
    expect(found.problems.map((x) => [x.path, x.why, x.fix])).toEqual([
      [join(p.src, "deploy", "out"), "is a link that leads out of the release", "remove the link: rm " + join(p.src, "deploy", "out")],
      [join(p.src, "scripts", "up"), "is a link that leads out of the release", "remove the link: rm " + join(p.src, "scripts", "up")],
    ]);
  });

  test("a 0666 file inside an excluded name (.git, node_modules, at any depth) is ignored", async () => {
    const p = await sandbox();
    for (const dir of [join(p.src, ".git", "objects"), join(p.src, "node_modules", "x"), join(p.src, "web", "node_modules", "y"), join(p.src, "tests", "test-results")]) {
      mkdirSync(dir, { recursive: true, mode: 0o700 });
      writeFileSync(join(dir, "loose"), "x");
      chmodSync(join(dir, "loose"), 0o666);
    }
    writeFileSync(join(p.src, ".env"), "PORT=1\n");
    chmodSync(join(p.src, ".env"), 0o666);
    expect((await Inst.unsafeReleaseTree(p.src, guard(), "svc")).count).toBe(0);
    expect(await runInstaller(ARGS, deps(p, []))).toBe(0);
  });

  test("an ordinary checkout (files 0664, folders 0775, a private group) passes the whole-tree check (a guard)", async () => {
    const p = await sandbox();
    const gid = process.getgid!();
    writeFileSync(join(p.etc, "group"), "grp:x:" + gid + ":\n");
    writeFileSync(join(p.etc, "passwd"), USER + ":x:" + process.getuid!() + ":" + gid + "::" + p.home + ":/bin/bash\n");
    mkdirSync(join(p.src, "web", "a"), { recursive: true, mode: 0o775 });
    writeFileSync(join(p.src, "web", "a", "app.js"), "x");
    const walk = (dir: string) => {
      chmodSync(dir, 0o775);
      for (const name of readdirSync(dir)) {
        const full = join(dir, name);
        if (lstatSync(full).isDirectory()) walk(full);
        else chmodSync(full, (statSync(full).mode & 0o111) ? 0o775 : 0o664);
      }
    };
    walk(p.src);
    expect((await Inst.unsafeReleaseTree(p.src, guard({ privateGid: gid }), "svc")).count).toBe(0);
    expect(await runInstaller(ARGS, deps(p, [], { groupFile: join(p.etc, "group"), passwdFile: join(p.etc, "passwd") }))).toBe(0);
  });

  test("the exclude list is the one scripts/deploy_release.sh gives rsync", () => {
    const driver = readFileSync(join(repoRoot, "scripts", "deploy_release.sh"), "utf8");
    const excludes = [...driver.matchAll(/--exclude '([^']+)'/g)].map((m) => m[1]);
    expect(excludes.length).toBeGreaterThan(5);
    expect([...Inst.RELEASE_EXCLUDES] as string[]).toEqual(excludes);
  });
});

// Installer slice 15 (docs/plans/2026-12-12-first-run-and-installer.md): the
// company sign-in profile in a temporary home, with a real key and certificate
// made in memory (backend/oidc-test-issuer.ts) and the same stand-ins as above.
describe("company sign-in profile in a temporary home (installer slice 15)", () => {
  const TENANT = "3f2b1c4d-5e6f-4a7b-8c9d-0e1f2a3b4c5d";
  const CLIENT = "9a8b7c6d-5e4f-4321-8fed-cba987654321";

  async function signInFiles(p: Box, opts: { keyMode?: number; certFor?: Awaited<ReturnType<typeof createTestClientCredential>> } = {}) {
    const dir = join(p.home, ".config", "deckterm");
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    const credential = await createTestClientCredential();
    const key = join(dir, "deckterm-oidc-key.pem");
    const cert = join(dir, "deckterm-oidc-cert.pem");
    writeFileSync(key, credential.privateKeyPem, { mode: 0o600 });
    chmodSync(key, opts.keyMode ?? 0o600);
    writeFileSync(cert, (opts.certFor ?? credential).certificatePem, { mode: 0o644 });
    // One line from the middle of the key: none of it may appear anywhere else.
    const keyLine = credential.privateKeyPem.split("\n")[4]!;
    expect(keyLine.length).toBeGreaterThan(40);
    return { dir, key, cert, keyLine };
  }

  const entraArgs = (files: { key: string; cert: string }) => [
    "--public-origin", ORIGIN,
    "--entra-tenant", TENANT,
    "--entra-client-id", CLIENT,
    "--entra-key-file", files.key,
    "--entra-cert-file", files.cert,
  ];

  function nothingWritten(p: Box) {
    const layout = layoutFor(p.home);
    expect(existsSync(layout.deployRoot)).toBe(false);
    expect(existsSync(join(p.home, ".deckterm"))).toBe(false);
    expect(existsSync(layout.unitFile)).toBe(false);
    expect(readLog(p, "driver.log")).toBe("");
    expect(readLog(p, "systemctl.log")).not.toContain("enable");
  }

  test("installs with company sign-in: a 0600 settings file DeckTerm's own sign-in check accepts, and the key nowhere but in its file", async () => {
    const p = await sandbox();
    const files = await signInFiles(p);
    const lines: string[] = [];
    expect(await runInstaller(entraArgs(files), deps(p, lines))).toBe(0);
    const layout = layoutFor(p.home);
    expect(mode(layout.settingsFile)).toBe(0o600);
    const text = readFileSync(layout.settingsFile, "utf8");
    const settings = parseEnvFile(text).values;
    expect(settings).toMatchObject({
      DECKTERM_PUBLISH_MODE: "nginx",
      CF_ACCESS_REQUIRED: "0",
      DECKTERM_OIDC_REQUIRED: "1",
      DECKTERM_OIDC_TENANT_ID: TENANT,
      DECKTERM_OIDC_CLIENT_ID: CLIENT,
      DECKTERM_OIDC_ISSUER: "https://login.microsoftonline.com/" + TENANT + "/v2.0",
      DECKTERM_OIDC_REDIRECT_URI: ORIGIN + "/auth/callback",
      DECKTERM_OIDC_CLIENT_KEY_FILE: files.key,
      DECKTERM_OIDC_CLIENT_CERT_FILE: files.cert,
      TRUSTED_ORIGINS: ORIGIN,
    });
    // The server's own check, on the file as written, with the real key files.
    const checkedNow = await validateOidcConfig(settings);
    expect(checkedNow.problems.filter((x) => x.level === "error")).toEqual([]);
    expect(checkedNow.config).not.toBeNull();
    for (const [where, body] of [
      ["the settings file", text],
      ["install.json", readFileSync(layout.installRecord, "utf8")],
      ["the driver's environment", readLog(p, "driver.log")],
      ["the output", lines.join("\n")],
    ] as const) {
      expect([where, body.includes(files.keyLine)]).toEqual([where, false]);
    }
    expect(JSON.parse(readFileSync(layout.installRecord, "utf8")).publishMode).toBe("nginx");
    // The output names the port, the unit and the URL, never the files or the IDs.
    for (const value of [files.key, files.cert, TENANT, CLIENT]) expect(lines.join("\n")).not.toContain(value);
    expect(lines.join("\n")).toContain(ORIGIN + "/auth/signed-out");
    expect(lines.join("\n")).not.toContain(FAKE_TOKEN);
  });

  test("a missing key file is refused before anything is written, with DeckTerm's own sentence and what to do", async () => {
    const p = await sandbox();
    const files = await signInFiles(p);
    rmSync(files.key);
    const lines: string[] = [];
    expect(await runInstaller(entraArgs(files), deps(p, lines))).toBe(1);
    const out = lines.join("\n");
    expect(out).toContain("refused, nothing was changed");
    expect(lines.some((l) => l.includes("--entra-key-file: ") && l.includes("does not exist") && l.includes("Fix: "))).toBe(true);
    nothingWritten(p);
  });

  test("a key file readable by its group, or a link, is refused the same way", async () => {
    const p = await sandbox();
    const files = await signInFiles(p, { keyMode: 0o640 });
    const lines: string[] = [];
    expect(await runInstaller(entraArgs(files), deps(p, lines))).toBe(1);
    expect(lines.some((l) => l.includes("--entra-key-file: ") && l.includes("chmod 600"))).toBe(true);
    nothingWritten(p);

    chmodSync(files.key, 0o600);
    const linked = join(files.dir, "linked-key.pem");
    symlinkSync(files.key, linked);
    const again: string[] = [];
    expect(await runInstaller(entraArgs({ key: linked, cert: files.cert }), deps(p, again))).toBe(1);
    expect(again.some((l) => l.includes("--entra-key-file: ") && l.includes("symbolic link"))).toBe(true);
    nothingWritten(p);
  });

  test("a key file owned by another account is refused (the account id of the check is the seam)", async () => {
    const p = await sandbox();
    const files = await signInFiles(p);
    const lines: string[] = [];
    const otherAccount = { ...nodeOidcFileAccess, serviceUid: () => process.getuid!() + 1 };
    expect(await runInstaller(entraArgs(files), deps(p, lines, { oidcFiles: otherAccount } as Partial<MainDeps>))).toBe(1);
    expect(lines.some((l) => l.includes("--entra-key-file: ") && l.includes("not owned by the account DeckTerm runs as") && l.includes("chown"))).toBe(true);
    nothingWritten(p);
  });

  test("a certificate that does not belong to the key is refused", async () => {
    const p = await sandbox();
    const files = await signInFiles(p, { certFor: await createTestClientCredential() });
    const lines: string[] = [];
    expect(await runInstaller(entraArgs(files), deps(p, lines))).toBe(1);
    expect(lines.some((l) => l.includes("--entra-cert-file: ") && l.includes("does not belong"))).toBe(true);
    nothingWritten(p);
  });

  test("the written file is checked again with DeckTerm's sign-in check: a refusal then removes what this run created", async () => {
    const p = await sandbox();
    const files = await signInFiles(p);
    const lines: string[] = [];
    const seen: Array<Record<string, string>> = [];
    const refuse = async (env: Record<string, string>) => {
      seen.push(env);
      return [{ level: "error" as const, key: "DECKTERM_OIDC_CLIENT_KEY_FILE", problem: "The key changed after the check.", fix: "Run the installer again." }];
    };
    expect(await runInstaller(entraArgs(files), deps(p, lines, { validateCompanySignIn: refuse } as Partial<MainDeps>))).toBe(1);
    expect(seen.length).toBe(1);
    expect(seen[0]!.DECKTERM_OIDC_CLIENT_KEY_FILE).toBe(files.key);
    expect(lines.some((l) => l.includes("company sign-in check refuses the written settings file"))).toBe(true);
    const layout = layoutFor(p.home);
    expect(existsSync(layout.settingsFile)).toBe(false);
    expect(existsSync(join(p.home, ".deckterm"))).toBe(false);
    expect(readLog(p, "driver.log")).toBe("");
    // The key files were never the installer's to remove.
    expect(existsSync(files.key) && existsSync(files.cert)).toBe(true);
  });

  test("a second run is nothing to do; --uninstall keeps the state folder, the settings file and the key files", async () => {
    const p = await sandbox();
    const files = await signInFiles(p);
    expect(await runInstaller(entraArgs(files), deps(p, []))).toBe(0);
    const layout = layoutFor(p.home);
    const before = snapshot(p.home);
    const second: string[] = [];
    expect(await runInstaller(entraArgs(files), deps(p, second))).toBe(0);
    expect(second[0]).toStartWith("Nothing to do");
    expect(snapshot(p.home)).toEqual(before);
    expect(await runInstaller(["--uninstall"], deps(p, []))).toBe(0);
    expect(existsSync(layout.unitFile)).toBe(false);
    expect(existsSync(layout.settingsFile)).toBe(true);
    expect(existsSync(join(p.home, ".deckterm", "deckterm.db"))).toBe(true);
    expect(readFileSync(files.key, "utf8")).toContain(files.keyLine);
    expect(existsSync(files.cert)).toBe(true);
  });

  test("--adopt registers a company sign-in install made by hand (guide 8.0) without touching its settings", async () => {
    const p = await sandbox();
    const files = await signInFiles(p);
    expect(await runInstaller(entraArgs(files), deps(p, []))).toBe(0);
    const layout = layoutFor(p.home);
    rmSync(layout.installRecord);
    const settingsBefore = readFileSync(layout.settingsFile, "utf8");
    expect(await runInstaller(["--adopt"], deps(p, []))).toBe(0);
    expect(readFileSync(layout.settingsFile, "utf8")).toBe(settingsBefore);
    const record = JSON.parse(readFileSync(layout.installRecord, "utf8"));
    expect(Inst.validInstallRecord(record)).toBe(true);
    expect(record.publishMode).toBe("nginx");
  });
});

// Installer slice 15, fix round 1 (the independent review): the output rule,
// the executor's check of the written sign-in settings, physical file places,
// and what DeckTerm's own check may print.
describe("installer slice 15, fix round 1", () => {
  const TENANT = "3f2b1c4d-5e6f-4a7b-8c9d-0e1f2a3b4c5d";
  const CLIENT = "9a8b7c6d-5e4f-4321-8fed-cba987654321";
  const OTHER_TENANT = "7e6d5c4b-3a29-4180-9f7e-6d5c4b3a2918";

  async function files(p: Box, opts: { dir?: string; keyMode?: number; certFor?: Awaited<ReturnType<typeof createTestClientCredential>> } = {}) {
    const dir = opts.dir ?? join(p.home, ".config", "deckterm");
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    const credential = await createTestClientCredential();
    const key = join(dir, "deckterm-oidc-key.pem");
    const cert = join(dir, "deckterm-oidc-cert.pem");
    writeFileSync(key, credential.privateKeyPem, { mode: 0o600 });
    chmodSync(key, opts.keyMode ?? 0o600);
    writeFileSync(cert, (opts.certFor ?? credential).certificatePem, { mode: 0o644 });
    const keyLines = credential.privateKeyPem.split("\n").filter((line) => /^[A-Za-z0-9+/=]{40,}$/.test(line));
    return { dir, key, cert, keyLines };
  }
  const entraArgs = (f: { key: string; cert: string }, extra: string[] = []) => [
    "--public-origin", ORIGIN, "--entra-tenant", TENANT, "--entra-client-id", CLIENT,
    "--entra-key-file", f.key, "--entra-cert-file", f.cert, ...extra,
  ];
  function nothingWritten(p: Box) {
    const layout = layoutFor(p.home);
    expect(existsSync(layout.deployRoot)).toBe(false);
    expect(existsSync(join(p.home, ".deckterm"))).toBe(false);
    expect(readLog(p, "driver.log")).toBe("");
  }

  /** The output rule as the coordinator ruled it: no byte of the key file,
   *  no ID but the typed ones, no absolute path but the typed ones and the
   *  installer's own fixed layout. Returns what broke it, never the key. */
  function ruleBreaks(output: string, p: Box, typed: string[], keyLines: string[]): string[] {
    const out: string[] = [];
    if (keyLines.some((line) => output.includes(line))) out.push("a line of the key file");
    for (const m of output.matchAll(/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/gi)) {
      if (m[0] !== TENANT && m[0] !== CLIENT) out.push("the ID " + m[0]);
    }
    const layout = layoutFor(p.home);
    // The installer's own fixed layout, with the folders it makes on the way
    // (an undo names the ones it removes), and root's copy of the root step.
    const own = [
      ...Object.values(layout),
      join(p.home, ".deckterm"),
      join(p.home, "apps"),
      join(p.home, ".config"),
      join(p.home, ".config", "systemd"),
      "/root/deckterm-install-root.sh",
    ];
    for (const m of output.matchAll(/(?<![A-Za-z0-9_:\/.~-])\/[A-Za-z0-9_.\/-]+/g)) {
      const path = m[0].replace(/[.,]+$/, "");
      if (typed.includes(path) || own.includes(path)) continue;
      out.push("the path " + path);
    }
    return out;
  }

  test("F1: refusals and the last lines of the company profile hold no byte of the key, no ID not typed, no absolute path not typed and not the installer's own", async () => {
    const scenarios: Array<[string, (p: Box) => Promise<{ f: { key: string; cert: string; keyLines: string[] }; over?: Partial<MainDeps>; extra?: string[] }>]> = [
      ["installs", async (p) => ({ f: await files(p) })],
      ["installs with --with-backup and another state folder", async (p) => ({ f: await files(p), extra: ["--with-backup", "--state-dir", join(p.root, "dk-state")] })],
      ["a missing key", async (p) => { const f = await files(p); rmSync(f.key); return { f }; }],
      ["a group-readable key", async (p) => ({ f: await files(p, { keyMode: 0o640 }) })],
      ["a linked key", async (p) => { const f = await files(p); const linked = join(f.dir, "linked.pem"); symlinkSync(f.key, linked); return { f: { ...f, key: linked } }; }],
      ["a key of another owner", async (p) => ({ f: await files(p), over: { oidcFiles: { ...nodeOidcFileAccess, serviceUid: () => process.getuid!() + 1 } } as Partial<MainDeps> })],
      ["a certificate of another key", async (p) => ({ f: await files(p, { certFor: await createTestClientCredential() }) })],
      ["the written file refused by the check", async (p) => ({ f: await files(p), over: { validateCompanySignIn: async () => [{ level: "error" as const, key: "DECKTERM_OIDC_CLIENT_KEY_FILE", problem: "The key changed.", fix: "Run again." }] } as Partial<MainDeps> })],
      ["a key value that is no path", async (p) => { const f = await files(p); return { f: { ...f, key: "not a path" } }; }],
    ];
    for (const [name, make] of scenarios) {
      const p = await sandbox();
      const { f, over, extra } = await make(p);
      const lines: string[] = [];
      await runInstaller(entraArgs(f, extra ?? []), deps(p, lines, over ?? {}));
      const typed = [f.key, f.cert, ...(extra ?? []).filter((a) => a.startsWith("/"))];
      expect([name, ruleBreaks(lines.join("\n"), p, typed, f.keyLines)]).toEqual([name, []]);
    }
  });

  test("F2: a planned company profile whose written file does not switch sign-in on is stopped before the release driver, and nothing stays", async () => {
    const p = await sandbox();
    const f = await files(p);
    const lines: string[] = [];
    const d = deps(p, lines);
    const flagsNow = parseArgs(entraArgs(f));
    const plan = planInstall(await gatherFacts(flagsNow, d), flagsNow, new Date("2026-12-12T10:00:00Z"));
    if (plan.status !== "ready") throw new Error("expected a ready plan: " + JSON.stringify(plan));
    const settings = plan.steps.find((s) => s.action.kind === "settings")!.action as Extract<Inst.Action, { kind: "settings" }>;
    delete settings.values.DECKTERM_OIDC_REQUIRED;
    const code = await executePlan(plan, { log: (l) => lines.push(l), run: d.run, validate: () => [], env: { PATH: d.path, HOME: p.home } });
    expect(code).toBe(1);
    expect(lines.some((l) => l.includes("DECKTERM_OIDC_REQUIRED") && l.includes("company sign-in"))).toBe(true);
    expect(readLog(p, "driver.log")).toBe("");
    expect(existsSync(layoutFor(p.home).settingsFile)).toBe(false);
  });

  test("F2: a written file with another tenant (and its matching issuer) than planned is stopped, though DeckTerm's check alone would take it", async () => {
    const p = await sandbox();
    const f = await files(p);
    const lines: string[] = [];
    const d = deps(p, lines);
    const flagsNow = parseArgs(entraArgs(f));
    const plan = planInstall(await gatherFacts(flagsNow, d), flagsNow, new Date("2026-12-12T10:00:00Z"));
    if (plan.status !== "ready") throw new Error("expected a ready plan");
    const settings = plan.steps.find((s) => s.action.kind === "settings")!.action as Extract<Inst.Action, { kind: "settings" }>;
    settings.values.DECKTERM_OIDC_TENANT_ID = OTHER_TENANT;
    settings.values.DECKTERM_OIDC_ISSUER = "https://login.microsoftonline.com/" + OTHER_TENANT + "/v2.0";
    const code = await executePlan(plan, { log: (l) => lines.push(l), run: d.run, env: { PATH: d.path, HOME: p.home } });
    expect(code).toBe(1);
    expect(lines.some((l) => l.includes("DECKTERM_OIDC_TENANT_ID") && l.includes("company sign-in"))).toBe(true);
    expect(readLog(p, "driver.log")).toBe("");
  });

  test("F2: a read-back that lost DECKTERM_OIDC_REQUIRED (injected through the executor's deps) stops the run and removes what it made", async () => {
    const p = await sandbox();
    const f = await files(p);
    const lines: string[] = [];
    const lose = async (path: string) => readFileSync(path, "utf8").split("\n").filter((l) => !l.startsWith("DECKTERM_OIDC_REQUIRED=")).join("\n");
    expect(await runInstaller(entraArgs(f), deps(p, lines, { readSettings: lose } as Partial<MainDeps>))).toBe(1);
    expect(lines.some((l) => l.includes("DECKTERM_OIDC_REQUIRED"))).toBe(true);
    nothingWritten(p);
    expect(existsSync(layoutFor(p.home).settingsFile)).toBe(false);
  });

  test("F3: a key and certificate under a linked folder that points into the release are refused, and the real place is not printed", async () => {
    const p = await sandbox();
    const inSource = join(p.src, "signin-files");
    mkdirSync(inSource, { mode: 0o700 });
    mkdirSync(join(p.home, ".config"), { mode: 0o700 });
    symlinkSync(inSource, join(p.home, ".config", "deckterm"));
    const f = await files(p, { dir: join(p.home, ".config", "deckterm") });
    const lines: string[] = [];
    expect(await runInstaller(entraArgs(f), deps(p, lines))).toBe(1);
    expect(lines.some((l) => l.includes("--entra-key-file") && l.includes("outside the release you install from"))).toBe(true);
    expect(lines.some((l) => l.includes("--entra-cert-file") && l.includes("outside the release you install from"))).toBe(true);
    expect(lines.join("\n")).not.toContain(inSource);
    nothingWritten(p);
  });

  test("F3: a certificate that is a hard link of the key is refused as one file for both", async () => {
    const p = await sandbox();
    const f = await files(p);
    rmSync(f.cert);
    linkSync(f.key, f.cert);
    const lines: string[] = [];
    expect(await runInstaller(entraArgs(f), deps(p, lines))).toBe(1);
    expect(lines.some((l) => l.includes("two different files"))).toBe(true);
    nothingWritten(p);
  });

  test("F4: malformed key and certificate files with a marker, under a linked folder: no marker and no resolved path reach the output", async () => {
    const dashes = "-".repeat(5);
    const header = (label: string) => dashes + "BEGIN " + label + dashes;
    const footer = (label: string) => dashes + "END " + label + dashes;
    const marker = "MARKERq7Zx" + "Kp2Vw9";
    const keys = [
      "garbage " + marker + "\n",
      header("RSA PRIVATE " + "KEY") + "\n" + marker + "\n" + footer("RSA PRIVATE " + "KEY") + "\n",
      header("ENCRYPTED PRIVATE " + "KEY") + "\n" + marker + "\n" + footer("ENCRYPTED PRIVATE " + "KEY") + "\n",
      header("PRIVATE " + "KEY") + "\n" + marker + "AAAA\n" + footer("PRIVATE " + "KEY") + "\n",
    ];
    const certs = ["garbage " + marker + "\n", header("CERTIFICATE") + "\n" + marker + "AAAA\n" + footer("CERTIFICATE") + "\n"];
    for (const [i, keyText] of keys.entries()) {
      for (const [j, certText] of certs.entries()) {
        const p = await sandbox();
        const real = join(p.root, "real-signin-folder");
        mkdirSync(real, { mode: 0o700 });
        mkdirSync(join(p.home, ".config"), { mode: 0o700 });
        symlinkSync(real, join(p.home, ".config", "deckterm"));
        const key = join(p.home, ".config", "deckterm", "k.pem");
        const cert = join(p.home, ".config", "deckterm", "c.pem");
        writeFileSync(key, keyText, { mode: 0o600 });
        chmodSync(key, 0o600);
        writeFileSync(cert, certText, { mode: 0o644 });
        const lines: string[] = [];
        expect(await runInstaller(entraArgs({ key, cert }), deps(p, lines))).toBe(1);
        const out = lines.join("\n");
        expect([i, j, out.includes(marker), out.includes(real)]).toEqual([i, j, false, false]);
        expect([i, j, lines.some((l) => l.startsWith("  - --entra-key-file: ") || l.startsWith("  - --entra-cert-file: "))]).toEqual([i, j, true]);
      }
    }
    // An unreadable key: the reason is an error code, never a message with a path.
    const p = await sandbox();
    const real = join(p.root, "real-signin-folder");
    mkdirSync(real, { mode: 0o700 });
    mkdirSync(join(p.home, ".config"), { mode: 0o700 });
    symlinkSync(real, join(p.home, ".config", "deckterm"));
    const f = await files(p, { dir: join(p.home, ".config", "deckterm") });
    chmodSync(f.key, 0o000);
    const lines: string[] = [];
    try {
      expect(await runInstaller(entraArgs(f), deps(p, lines))).toBe(1);
    } finally {
      chmodSync(f.key, 0o600);
    }
    expect(lines.join("\n")).not.toContain(real);
    expect(ruleBreaks(lines.join("\n"), p, [f.key, f.cert], f.keyLines)).toEqual([]);
  });
});

// A trial install of the published release on 13 December 2026, unpacked below
// /tmp, was told "Fix: chmod o-w /tmp", which would break the machine's shared
// temporary folder. What is refused, and when, stays exactly as it was; only
// the advice for a folder that is not this account's changed: chmod is
// suggested only for a folder of this account.
describe("trial of 13 December 2026: the advice for a folder that is not this account's", () => {
  // A refusal without its advice: everything before " Fix: " or " Use a place ".
  const head = (line: string) => line.replace(/^  - /, "").replace(/ (Fix: |Use a place ).*$/, "");
  const refusalLines = (lines: string[]) => lines.filter((line) => line.startsWith("  - "));

  test("a home and a release below /tmp: the same three refusals as before, and none tells anyone to change /tmp", async () => {
    const p = await sandbox();
    await rm(join(p.root, "linger")); // the root step is needed, so the root script is checked too
    const before = snapshot(p.root);
    const lines: string[] = [];
    // trustedFolders: [] is what the command line uses (it trusts no folder).
    expect(await runInstaller(ARGS, deps(p, lines, { trustedFolders: [] }))).toBe(1);
    expect(lines).toContain("DeckTerm installer: refused, nothing was changed (3 problems):");
    const refusals = refusalLines(lines);
    // These heads are what 1.0.0-rc.2 printed for the same inputs (the advice cut off).
    expect(refusals.map(head)).toEqual([
      "the state folder lies under /tmp, which can be written by other accounts: another account could swap a folder in that path before the installer writes or deletes there.",
      "the release you install from is not safe: /tmp can be written by other accounts, and scripts/install-root.sh is in it (the root step copies it and runs it as root), so another account could change it.",
      "the release you install from is not safe: /tmp can be written by other accounts, and deploy/systemd/deckterm.service is in it (the installer installs it as a systemd unit of the service), so another account could change it.",
    ]);
    for (const line of refusals) {
      expect(line).not.toContain("chmod o-w /tmp");
      expect(line).not.toMatch(/chmod [^;]*\/tmp(;|$| )/);
      expect(line).toContain("leave /tmp as it is (it is not this account's folder); nothing was changed");
      // Here the home folder is below /tmp as well, so the advice is another account's home folder.
      expect(line).toContain("this account's home folder lies under /tmp too");
    }
    expect(refusals[1]).toContain("and unpack the release in that home folder");
    expect(lines.join("\n")).not.toContain("sudo bash /root/deckterm-install-root.sh");
    expect(snapshot(p.root).filter((l) => !l.startsWith("/log"))).toEqual(before.filter((l) => !l.startsWith("/log")));
  });

  test("a folder of this account that others can write: still refused, and the advice is chmod on that folder", async () => {
    const p = await sandbox();
    await rm(join(p.root, "linger"));
    chmodSync(p.root, 0o777);
    const lines: string[] = [];
    try {
      expect(await runInstaller(ARGS, deps(p, lines))).toBe(1);
    } finally {
      chmodSync(p.root, 0o700);
    }
    const refusals = refusalLines(lines);
    expect(refusals.map(head)).toEqual([
      "the state folder lies under " + p.root + ", which can be written by other accounts: another account could swap a folder in that path before the installer writes or deletes there.",
      "the release you install from is not safe: " + p.root + " can be written by other accounts, and scripts/install-root.sh is in it (the root step copies it and runs it as root), so another account could change it.",
      "the release you install from is not safe: " + p.root + " can be written by other accounts, and deploy/systemd/deckterm.service is in it (the installer installs it as a systemd unit of the service), so another account could change it.",
    ]);
    for (const line of refusals) expect(line.endsWith("Fix: chmod o-w " + p.root + "; nothing was changed")).toBe(true);
    // Once it is private again, nothing is refused: only the root step is left.
    const again: string[] = [];
    expect(await runInstaller(ARGS, deps(p, again))).toBe(1);
    expect(again).toContain("DeckTerm installer: the machine is not ready yet, nothing was changed.");
    expect(refusalLines(again).filter((line) => line.includes(" Fix: ") || line.includes("lies under"))).toEqual([]);
  });

  test("the check's own answer is unchanged: unsafeFolderAbove still names /tmp and why, nothing more", async () => {
    const p = await sandbox();
    const guard = { uid: process.getuid!(), privateGid: null, trusted: [] as string[], home: p.home };
    expect(await Inst.unsafeFolderAbove(join(p.src, "scripts"), guard)).toEqual({ dir: "/tmp", why: "can be written by other accounts" });
    // The release check names the same folder, now with advice that leaves /tmp alone.
    expect(await Inst.unsafeReleaseTree(p.src, guard, "svc")).toEqual({
      count: 1,
      problems: [{ path: "/tmp", why: "can be written by other accounts", fix: Inst.aboveFolderFix({ dir: "/tmp", why: "can be written by other accounts", mine: false }, "release", p.home)! }],
      fixAll: null,
    });
    const script = await Inst.unsafeSourceFile(join(p.src, "scripts", "install-root.sh"), guard);
    expect(script?.path).toBe("/tmp");
    expect(script?.why).toBe("can be written by other accounts");
    expect(Inst.sourceRefusal("scripts/install-root.sh", script!, "svc")).not.toContain("chmod");
  });

  test("a folder of another account on the way: still refused, and no chown of that folder is suggested", async () => {
    const p = await sandbox();
    // The account id of the check is the seam: every folder below the
    // temporary folder then belongs to "another account".
    const other = { uid: process.getuid!() + 4242, privateGid: null, trusted: TMP_CHAIN, home: "/home/svc" };
    const found = await Inst.unsafeReleaseTree(p.src, other, "svc");
    expect(found.count).toBe(1);
    expect(found.problems[0]!.path).toBe(p.root);
    expect(found.problems[0]!.why).toBe("belongs to another account");
    expect(found.problems[0]!.fix).not.toContain("chown");
    expect(found.problems[0]!.fix).toBe(
      "unpack the release in a folder that only this account can write, for example in its home folder, and run its installer from there; leave " + p.root + " as it is (it is not this account's folder)",
    );
  });

  test("the advice itself: chmod only for this account's folder; otherwise move what lies below it", () => {
    const tmp = { dir: "/tmp", why: "can be written by other accounts", mine: false };
    expect(Inst.aboveFolderFix(tmp, "release", "/home/svc")).toBe(
      "unpack the release in a folder that only this account can write, for example in its home folder, and run its installer from there; leave /tmp as it is (it is not this account's folder)",
    );
    expect(Inst.aboveFolderFix(tmp, "state", "/home/svc")).toBe(
      "put the state folder (--state-dir) in a folder that only this account can write, for example in its home folder; leave /tmp as it is (it is not this account's folder)",
    );
    expect(Inst.aboveFolderFix(tmp, "state", "/tmp/svc")).toBe(
      "this account's home folder lies under /tmp too, and DeckTerm keeps its releases and settings there, so install as an account whose home folder does not; leave /tmp as it is (it is not this account's folder)",
    );
    expect(Inst.aboveFolderFix({ dir: "/home/svc/apps", why: "can be written by other accounts", mine: false }, "home", "/home/svc")).toBe(
      "DeckTerm keeps these folders in ~/apps/deckterm, so install as an account whose home folder holds only folders of its own on the way there; leave /home/svc/apps as it is (it is not this account's folder)",
    );
    expect(Inst.aboveFolderFix({ dir: "/srv/mine", why: "can be written by other accounts", mine: true }, "release")).toBe("chmod o-w /srv/mine");
    expect(Inst.aboveFolderFix({ dir: "/srv/mine", why: "can be written by its group, which is not this account's private group", mine: true }, "state")).toBe("chmod g-w /srv/mine");
    expect(Inst.aboveFolderFix({ dir: "/srv/mine", why: "is not a folder", mine: true }, "state")).toBeNull();
    for (const subject of ["release", "state", "home"] as const) {
      expect(Inst.aboveFolderFix(tmp, subject, "/home/svc")).not.toContain("chmod");
    }
  });
});


// Round 2 of the review of the guided installer: a path or an account name in
// a command the advice suggests is one shell word, so a folder named with a
// space or with $(...) cannot make the copied command do something else. An
// ordinary path prints exactly as before.
describe("suggested commands quote a path as one shell word", () => {
  const odd = ["/home/svc/drop zone", "/home/svc/drop$(id)"];
  const quoted = (path: string) => "'" + path + "'";

  test("aboveFolderFix: chmod for a folder of this account", () => {
    for (const dir of odd) {
      expect(Inst.aboveFolderFix({ dir, why: "can be written by other accounts", mine: true }, "release")).toBe("chmod o-w " + quoted(dir));
      expect(Inst.aboveFolderFix({ dir, why: "can be written by its group, which is not this account's private group", mine: true }, "state")).toBe("chmod g-w " + quoted(dir));
    }
    expect(Inst.aboveFolderFix({ dir: "/home/svc/drop", why: "can be written by other accounts", mine: true }, "release")).toBe("chmod o-w /home/svc/drop");
  });

  test("sourceRefusal: chmod and chown of an unsafe release file", () => {
    for (const dir of odd) {
      const path = dir + "/scripts/install-root.sh";
      expect(Inst.sourceRefusal("scripts/install-root.sh", { path, why: "can be written by other accounts" }, "svc")).toContain("Fix: chmod o-w " + quoted(path) + ";");
      expect(Inst.sourceRefusal("scripts/install-root.sh", { path, why: "can be written by its group, which is not this account's private group" }, "svc")).toContain("Fix: chmod g-w " + quoted(path) + ";");
      expect(Inst.sourceRefusal("scripts/install-root.sh", { path, why: "belongs to another account" }, "svc")).toContain("have root run: chown svc " + quoted(path) + ";");
    }
    expect(Inst.sourceRefusal("scripts/install-root.sh", { path: "/srv/rel/scripts/install-root.sh", why: "can be written by other accounts" }, "svc")).toContain(
      "Fix: chmod o-w /srv/rel/scripts/install-root.sh;",
    );
  });

  test("unsafeReleaseTree: the advice for one entry and for the whole release", async () => {
    const root = await mkdtemp(join(tmpdir(), "quote-"));
    boxes.push(root);
    const guard = { uid: process.getuid!(), privateGid: null, trusted: TMP_CHAIN };
    for (const name of ["rel dir", "rel$(id)x", "plainrel"]) {
      const top = join(root, name);
      mkdirSync(join(top, "scripts"), { recursive: true, mode: 0o700 });
      const loose = join(top, "scripts", "loose file.txt");
      writeFileSync(loose, "x");
      chmodSync(loose, 0o666);
      symlinkSync("/etc/hostname", join(top, "out link"));
      const found = await Inst.unsafeReleaseTree(top, guard, "svc");
      const fixes = Object.fromEntries(found.problems.map((p) => [p.path, p.fix]));
      const word = (path: string) => (/^[A-Za-z0-9_./:=@%+,-]+$/.test(path) ? path : quoted(path));
      expect([name, fixes[loose]]).toEqual([name, "chmod o-w " + quoted(loose)]);
      expect([name, fixes[join(top, "out link")]]).toEqual([name, "remove the link: rm " + quoted(join(top, "out link"))]);
      expect([name, found.fixAll]).toEqual([name, "chmod -R o-w " + word(top)]);
    }
  });
});


// Guided install, round 3 (a stranger's notes N5 and N6).
describe("round 3: the wrapper", () => {
  test("N5: without Bun the wrapper says that Bun's install script needs unzip", async () => {
    const p = await sandbox();
    await rm(join(p.home, ".bun"), { recursive: true });
    const proc = Bun.spawn(["bash", join(repoRoot, "scripts", "install.sh"), "--help"], {
      env: { HOME: p.home, PATH: p.bin + ":/usr/bin:/bin", LANG: "C.UTF-8" },
      stdout: "pipe",
      stderr: "pipe",
    });
    const [out, err, code] = await Promise.all([new Response(proc.stdout).text(), new Response(proc.stderr).text(), proc.exited]);
    expect(code).toBe(1);
    expect(out + err).toContain("Bun's install script needs unzip: sudo apt-get install -y unzip");
  });

  test("N6: the wrapper starts Bun without its transpiler cache, so a run that installs nothing writes nothing in the home folder", async () => {
    const text = readFileSync(join(repoRoot, "scripts", "install.sh"), "utf8");
    expect(text.indexOf("export BUN_RUNTIME_TRANSPILER_CACHE_PATH=0")).toBeGreaterThan(-1);
    expect(text.indexOf("export BUN_RUNTIME_TRANSPILER_CACHE_PATH=0")).toBeLessThan(text.indexOf('exec "$bun_bin"'));
    const p = await sandbox();
    // ~/.bun/bin/bun is the real Bun of this test run.
    await rm(join(p.home, ".bun", "bin", "bun"));
    symlinkSync(process.execPath, join(p.home, ".bun", "bin", "bun"));
    const before = snapshot(p.home);
    const proc = Bun.spawn(["bash", join(repoRoot, "scripts", "install.sh"), "--help"], {
      cwd: p.root,
      env: { HOME: p.home, PATH: "/usr/bin:/bin", LANG: "C.UTF-8", TMPDIR: p.root },
      stdout: "pipe",
      stderr: "pipe",
    });
    const [out, code] = await Promise.all([new Response(proc.stdout).text(), proc.exited]);
    expect(code).toBe(0);
    expect(out).toContain("usage: bash scripts/install.sh");
    expect(snapshot(p.home)).toEqual(before);
  });
});


// Round 4: whether the release is a published one (the release archive carries a VERSION file).
describe("round 4: a published release", () => {
  test("R2: gatherFacts marks a release with a VERSION file as published, and a checkout as not", async () => {
    const p = await sandbox();
    const checkout = await gatherFacts(parseArgs(ARGS), deps(p, []));
    expect(checkout.publishedRelease).toBe(false);
    writeFileSync(join(p.src, "VERSION"), "1.0.0-rc.9\n" + "a".repeat(40) + "\n", { mode: 0o644 });
    const archive = await gatherFacts(parseArgs(ARGS), deps(p, []));
    expect([archive.publishedRelease, archive.releaseId]).toEqual([true, "1.0.0-rc.9"]);
  });
});

// The root helper on an installed server (brief helper-fresh): gatherFacts
// compares the installed helper (a scratch folder here, never the real one)
// with the running release's copy; with isolation on in the settings file a
// helper that differs is the one thing left, and the run ends with exit 1, as
// the plan's root-step stop does.
describe("an installed server that uses per-user isolation", () => {
  const PROGRAMS = ["deckterm-broker", "deckterm-capture", "deckterm-fs-helper"];
  /** An installed server with a root helper in a scratch folder (programs
   *  equal to the running release's copy) and its settings file naming this
   *  account, another one, or missing. The running release carries its own
   *  package.json, so the installer can name it (a checkout's release). */
  async function installedWithHelper(isolation: boolean, owner: "this" | "other" | "none" = "this") {
    const p = await sandbox();
    expect(await runInstaller(ARGS, deps(p, []))).toBe(0);
    const layout = layoutFor(p.home);
    const releaseDir = join(layout.releasesDir, REPO_VERSION);
    const running = join(releaseDir, "scripts", "broker");
    const helperDir = join(p.root, "helper-lib");
    const helperSettingsFile = join(p.root, "helper-etc", "broker.json");
    mkdirSync(running, { recursive: true });
    mkdirSync(helperDir, { mode: 0o755 });
    mkdirSync(dirname(helperSettingsFile));
    writeFileSync(join(releaseDir, "package.json"), JSON.stringify({ version: REPO_VERSION }));
    for (const name of PROGRAMS) {
      writeFileSync(join(running, name), "# " + name + " of the running release\n");
      writeFileSync(join(helperDir, name), "# " + name + " of the running release\n");
      chmodSync(join(helperDir, name), 0o755);
    }
    if (owner !== "none") {
      writeFileSync(helperSettingsFile, JSON.stringify({ namespace: "deckterm", service_uid: process.getuid!() + (owner === "other" ? 7 : 0) }));
    }
    if (isolation) writeFileSync(layout.settingsFile, readFileSync(layout.settingsFile, "utf8") + "DECKTERM_OS_ISOLATION=1\n");
    const over = { helperDir, helperSettingsFile, helperOwnerUid: process.getuid!() };
    return { p, helperDir, releaseDir, running, over };
  }

  test("a helper that differs: what is seen, the condition, the root step for the running release; exit 1, nothing written", async () => {
    const { p, helperDir, over } = await installedWithHelper(true);
    writeFileSync(join(helperDir, "deckterm-capture"), "# another deckterm-capture\n");
    const before = snapshot(p.home);
    const lines: string[] = [];
    // The kept command, without --isolation: the settings file decides.
    expect(await runInstaller(ARGS, deps(p, lines, over))).toBe(1);
    const text = lines.join("\n");
    expect(lines[0]).toStartWith("DeckTerm is already installed for " + USER + " (~/apps/deckterm/shared/install.json); nothing was changed.");
    expect(lines[1]).toStartWith("If a newer release's root helper was installed on this server before upgrading to that release");
    expect(lines[2]).toBe("The root step, when it is needed (see above), runs once, as root. What it would fix:");
    expect(text).toContain("  - the root helper installed on this server differs from the copy in the running release " + REPO_VERSION + " (deckterm-capture)");
    // The running release is a checkout's: no download, its archive by name.
    expect(text).toContain("  sudo tar -xzf deckterm-" + REPO_VERSION + ".tar.gz --strip-components=1");
    expect(text).not.toContain("curl -fLO");
    expect(text).toContain("  sudo bash /usr/local/src/deckterm/scripts/install-root.sh --user " + USER + " --isolation");
    expect(lines.at(-1)).toBe('After it has run, restart DeckTerm as this account (systemctl --user restart deckterm.service; people\'s terminals stay), because DeckTerm reads the root helper when it starts. Then this command says "Nothing to do" again.');
    expect(snapshot(p.home)).toEqual(before);
    expect(readLog(p, "sudo.log")).toBe("");
    // With --sudo nothing runs as root either: this root step needs a root-owned copy.
    expect(await runInstaller([...ARGS, "--sudo"], deps(p, [], over))).toBe(1);
    expect(readLog(p, "sudo.log")).toBe("");
  });

  test("a helper whose settings file names another account: a refusal, no root step, exit 1", async () => {
    const { p, helperDir, over } = await installedWithHelper(true, "other");
    writeFileSync(join(helperDir, "deckterm-capture"), "# another deckterm-capture\n");
    const lines: string[] = [];
    expect(await runInstaller(ARGS, deps(p, lines, over))).toBe(1);
    expect(lines).toEqual([
      "DeckTerm installer: refused, nothing was changed (1 problem):",
      "  - " + Inst.HELPER_OTHER_ACCOUNT_INSTALLED,
    ]);
    // The other account's id is never printed.
    expect(lines.join("\n")).not.toContain(String(process.getuid!() + 7));
    // Also when the programs fit.
    const fits = await installedWithHelper(true, "other");
    const fitLines: string[] = [];
    expect(await runInstaller(ARGS, deps(fits.p, fitLines, fits.over))).toBe(1);
    expect(fitLines[1]).toBe("  - " + Inst.HELPER_OTHER_ACCOUNT_INSTALLED);
    // No settings file (unknown): the root step, which writes it.
    const unknown = await installedWithHelper(true, "none");
    writeFileSync(join(unknown.helperDir, "deckterm-broker"), "# another deckterm-broker\n");
    const unknownLines: string[] = [];
    expect(await runInstaller(ARGS, deps(unknown.p, unknownLines, unknown.over))).toBe(1);
    expect(unknownLines.join("\n")).toContain("install-root.sh --user " + USER + " --isolation");
  });

  test("the running release's copy cannot be read, or the release cannot be named: Nothing to do, or no download line", async () => {
    const unreadable = await installedWithHelper(true);
    writeFileSync(join(unreadable.helperDir, "deckterm-broker"), "# another deckterm-broker\n");
    rmSync(join(unreadable.running, "deckterm-fs-helper"));
    const lines: string[] = [];
    expect(await runInstaller(ARGS, deps(unreadable.p, lines, unreadable.over))).toBe(0);
    expect(lines[0]).toStartWith("Nothing to do");

    // A dangling link named VERSION and no package.json: the release is not named.
    const unnamed = await installedWithHelper(true);
    writeFileSync(join(unnamed.helperDir, "deckterm-broker"), "# another deckterm-broker\n");
    rmSync(join(unnamed.releaseDir, "package.json"));
    symlinkSync(join(unnamed.p.root, "no-such-file"), join(unnamed.releaseDir, "VERSION"));
    const unnamedLines: string[] = [];
    expect(await runInstaller(ARGS, deps(unnamed.p, unnamedLines, unnamed.over))).toBe(1);
    const text = unnamedLines.join("\n");
    expect(text).toContain("differs from the copy in the running release (deckterm-broker)");
    expect(text).toContain("  sudo tar -xzf deckterm-<version>.tar.gz --strip-components=1");
    expect(text).not.toContain("curl -fLO");

    // A VERSION file that names another release than the folder: not named either.
    const other = await installedWithHelper(true);
    writeFileSync(join(other.helperDir, "deckterm-broker"), "# another deckterm-broker\n");
    writeFileSync(join(other.releaseDir, "VERSION"), "9.9.9\n");
    const otherLines: string[] = [];
    expect(await runInstaller(ARGS, deps(other.p, otherLines, other.over))).toBe(1);
    expect(otherLines.join("\n")).not.toContain("9.9.9");
    expect(otherLines.join("\n")).not.toContain("curl -fLO");

    // A real VERSION file that agrees with the folder: a published release, with its downloads.
    const published = await installedWithHelper(true);
    writeFileSync(join(published.helperDir, "deckterm-broker"), "# another deckterm-broker\n");
    writeFileSync(join(published.releaseDir, "VERSION"), REPO_VERSION + "\n" + "a".repeat(40) + "\n");
    const publishedLines: string[] = [];
    expect(await runInstaller(ARGS, deps(published.p, publishedLines, published.over))).toBe(1);
    expect(publishedLines.join("\n")).toContain("/releases/download/v" + REPO_VERSION + "/deckterm-" + REPO_VERSION + ".tar.gz");
  });

  test("a helper that fits, or an install without isolation: Nothing to do, exit 0; --isolation on an install without it shows the way", async () => {
    const fits = await installedWithHelper(true);
    const lines: string[] = [];
    expect(await runInstaller([...ARGS, "--isolation"], deps(fits.p, lines, fits.over))).toBe(0);
    expect(lines[0]).toStartWith("Nothing to do");
    const off = await installedWithHelper(false);
    writeFileSync(join(off.helperDir, "deckterm-broker"), "# another deckterm-broker\n");
    const before = snapshot(off.p.home);
    // Without --isolation nothing uses the helper: Nothing to do, exit 0.
    const offLines: string[] = [];
    expect(await runInstaller(ARGS, deps(off.p, offLines, off.over))).toBe(0);
    expect(offLines[0]).toStartWith("Nothing to do");
    // With --isolation (isolation added later): the root step for the running
    // release, then the switch; exit 1 as every root step left for an
    // administrator, nothing written, nothing run as root.
    const addLines: string[] = [];
    expect(await runInstaller([...ARGS, "--isolation"], deps(off.p, addLines, off.over))).toBe(1);
    expect(addLines[0]).toBe("DeckTerm is already installed for " + USER + " (~/apps/deckterm/shared/install.json); nothing was changed.");
    expect(addLines).toContain("  sudo bash /usr/local/src/deckterm/scripts/install-root.sh --user " + USER + " --isolation");
    expect(addLines.slice(-2)).toEqual([Inst.isolationSwitchStep(), Inst.ISOLATION_ADDED_LATER_GUIDE]);
    expect(await runInstaller([...ARGS, "--isolation", "--sudo"], deps(off.p, [], off.over))).toBe(1);
    expect(snapshot(off.p.home)).toEqual(before);
    expect(readLog(off.p, "sudo.log")).toBe("");
    // A helper that fits the running release: the switch only, exit 0.
    const offFits = await installedWithHelper(false);
    const fitLines: string[] = [];
    expect(await runInstaller([...ARGS, "--isolation"], deps(offFits.p, fitLines, offFits.over))).toBe(0);
    expect(fitLines[0]).toBe("DeckTerm is already installed for " + USER + " (~/apps/deckterm/shared/install.json); nothing was changed.");
    expect(fitLines.slice(-2)).toEqual([Inst.isolationSwitchStep(), Inst.ISOLATION_ADDED_LATER_GUIDE]);
  });

  test("brokerPath alone stands for the programs' folder and the settings file in it, so such a test never reads the real ones", async () => {
    const p = await sandbox();
    expect((await gatherFacts(parseArgs(ARGS), deps(p, []))).helper).toEqual({ owner: "unknown", source: { state: "missing" }, running: null });
    writeFileSync(join(p.etc, "broker.json"), JSON.stringify({ namespace: "deckterm", service_uid: process.getuid!() }));
    expect((await gatherFacts(parseArgs(ARGS), deps(p, []))).helper?.owner).toBe("this");
  });
});

// A new machine with --isolation, through gatherFacts: a helper of another
// account, or a release copy of the helper that cannot be read, is a refusal.
describe("a new machine with --isolation and a root helper already there", () => {
  const PROGRAMS = ["deckterm-broker", "deckterm-capture", "deckterm-fs-helper"];
  async function machine(owner: "this" | "other", releaseCopy: boolean) {
    const p = await sandbox();
    const helperDir = join(p.root, "helper-lib");
    const helperSettingsFile = join(p.root, "helper-etc", "broker.json");
    mkdirSync(helperDir, { mode: 0o755 });
    mkdirSync(dirname(helperSettingsFile));
    if (releaseCopy) mkdirSync(join(p.src, "scripts", "broker"));
    for (const name of PROGRAMS) {
      writeFileSync(join(helperDir, name), "# " + name + "\n");
      chmodSync(join(helperDir, name), 0o755);
      if (releaseCopy) writeFileSync(join(p.src, "scripts", "broker", name), "# " + name + "\n");
    }
    writeFileSync(helperSettingsFile, JSON.stringify({ namespace: "deckterm", service_uid: process.getuid!() + (owner === "other" ? 7 : 0) }));
    return { p, over: { helperDir, helperSettingsFile, helperOwnerUid: process.getuid!() } };
  }

  test("another account's helper: refused whatever the programs' state; no root step", async () => {
    const { p, over } = await machine("other", true);
    const lines: string[] = [];
    expect(await runInstaller([...ARGS, "--isolation"], deps(p, lines, over))).toBe(1);
    expect(lines).toContain("  - " + Inst.HELPER_OTHER_ACCOUNT_NEW);
    expect(lines.join("\n")).not.toContain("install-root.sh");
    expect(existsSync(layoutFor(p.home).sharedDir)).toBe(false);
  });

  test("this release's copy of the helper cannot be read: refused; a helper that fits needs nothing", async () => {
    const unreadable = await machine("this", false);
    const lines: string[] = [];
    expect(await runInstaller([...ARGS, "--isolation"], deps(unreadable.p, lines, unreadable.over))).toBe(1);
    expect(lines).toContain("  - " + Inst.HELPER_RELEASE_UNREADABLE);
    const fits = await machine("this", true);
    const facts = await gatherFacts(parseArgs([...ARGS, "--isolation"]), deps(fits.p, [], fits.over));
    expect(facts.helper?.source).toEqual({ state: "fits" });
    expect(facts.helper?.owner).toBe("this");
  });
});

// Round 4: through gatherFacts, which kept release the helper is, and a
// package.json that is not JSON never ends the installer with an exception.
describe("round 4 through the real facts", () => {
  const PROGRAMS = ["deckterm-broker", "deckterm-capture", "deckterm-fs-helper"];
  async function installed(helperOf: string) {
    const p = await sandbox();
    expect(await runInstaller(ARGS, deps(p, []))).toBe(0);
    const layout = layoutFor(p.home);
    const helperDir = join(p.root, "helper-lib");
    const helperSettingsFile = join(p.root, "helper-etc", "broker.json");
    mkdirSync(helperDir, { mode: 0o755 });
    mkdirSync(dirname(helperSettingsFile));
    writeFileSync(helperSettingsFile, JSON.stringify({ namespace: "deckterm", service_uid: process.getuid!() }));
    // The running release REPO_VERSION, and kept releases 0.0.1 and 99.0.0.
    for (const id of [REPO_VERSION, "0.0.1", "99.0.0"]) {
      const dir = join(layout.releasesDir, id);
      mkdirSync(join(dir, "scripts", "broker"), { recursive: true });
      writeFileSync(join(dir, "package.json"), JSON.stringify({ version: id }));
      for (const name of PROGRAMS) writeFileSync(join(dir, "scripts", "broker", name), "# " + name + " of " + id + "\n");
    }
    for (const name of PROGRAMS) {
      writeFileSync(join(helperDir, name), "# " + name + " of " + helperOf + "\n");
      chmodSync(join(helperDir, name), 0o755);
    }
    writeFileSync(layout.settingsFile, readFileSync(layout.settingsFile, "utf8") + "DECKTERM_OS_ISOLATION=1\n");
    return { p, layout, over: { helperDir, helperSettingsFile, helperOwnerUid: process.getuid!() } };
  }

  test("an older kept release's copy: the plain root step, exit 1", async () => {
    const { p, over } = await installed("0.0.1");
    const lines: string[] = [];
    expect(await runInstaller(ARGS, deps(p, lines, over))).toBe(1);
    expect(lines[0]).toContain("the root helper installed on this server is release 0.0.1's copy, older than the copy in the running release " + REPO_VERSION);
    expect(lines).toContain("The root step has to run again, once, as root. It is needed because:");
  });

  test("a newer kept release's copy: Nothing to do with the added line, exit 0", async () => {
    const { p, over } = await installed("99.0.0");
    const lines: string[] = [];
    expect(await runInstaller(ARGS, deps(p, lines, over))).toBe(0);
    expect(lines[0]).toStartWith("Nothing to do");
    expect(lines[1]).toStartWith("The root helper installed on this server is release 99.0.0's copy, newer than the running release " + REPO_VERSION + "'s");
  });

  test("a package.json that is not JSON, in the tree to install or in the running release: no exception", async () => {
    const p = await sandbox();
    writeFileSync(join(p.src, "package.json"), "{ not json");
    const lines: string[] = [];
    expect(await runInstaller(ARGS, deps(p, lines))).toBe(1);
    expect(lines.join("\n")).toContain("the release to install has no readable version");
    const q = await installed("0.0.1");
    writeFileSync(join(q.layout.releasesDir, REPO_VERSION, "package.json"), "{ not json");
    const qLines: string[] = [];
    expect(await runInstaller(ARGS, deps(q.p, qLines, q.over))).toBe(1);
    // The running release cannot be named, so the generic copy lines.
    expect(qLines.join("\n")).toContain("differs from the copy in the running release (");
  });
});
