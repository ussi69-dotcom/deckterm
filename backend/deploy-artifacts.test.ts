// Contract tests for the deploy artifacts shipped in this repo. A fresh
// install is built from these files, not from the tuned production host —
// so the things that host learned the hard way must be encoded here.
import { afterAll, describe, expect, test } from "bun:test";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { chmod, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import * as doctor from "./onboarding-doctor";

const repoRoot = join(import.meta.dir, "..");
const read = (rel: string) => readFileSync(join(repoRoot, rel), "utf8");

describe("shipped systemd unit", () => {
  const unit = read("deploy/systemd/deckterm.service");

  test("keeps the tmux server alive across service restarts", () => {
    expect(unit).toMatch(/^KillMode=process$/m);
  });

  test("carries the agent CLI PATH the harness registry probes", () => {
    expect(unit).toMatch(/^Environment=PATH=.*\.local\/bin/m);
  });
});

describe("backup timer templates", () => {
  const service = read("ops/systemd/deckterm-backup.service");
  const timer = read("ops/systemd/deckterm-backup.timer");
  const devService = read("ops/systemd/deckterm-backup-dev.service");
  const devTimer = read("ops/systemd/deckterm-backup-dev.timer");

  test("runs the verified backup wrapper against production state with a private umask", () => {
    expect(service).toMatch(/^UMask=0077$/m);
    expect(service).toMatch(
      /^Environment=DECKTERM_STATE_DIR=\/home\/deploy\/\.deckterm$/m,
    );
    expect(service).toMatch(/ExecStart=.*scripts\/backup-state\.sh$/m);
  });

  test("is persistent and daily but remains an operator-installed template", () => {
    expect(timer).toMatch(/^OnCalendar=.*$/m);
    expect(timer).toMatch(/^Persistent=true$/m);
    expect(timer).toMatch(/^Unit=deckterm-backup\.service$/m);
  });

  test("has a separate development pair with the dev state and checkout paths", () => {
    expect(devService).toMatch(/^UMask=0077$/m);
    expect(devService).toMatch(
      /^Environment=DECKTERM_STATE_DIR=\/home\/deploy\/\.deckterm-dev$/m,
    );
    expect(devService).toMatch(
      /^ExecStart=\/home\/deploy\/deckterm_dev\/scripts\/backup-state\.sh$/m,
    );
    expect(devTimer).toMatch(/^Persistent=true$/m);
    expect(devTimer).toMatch(/^Unit=deckterm-backup-dev\.service$/m);
  });
});

describe("needrestart override", () => {
  const conf = read("deploy/needrestart/deckterm.conf");

  test("tells needrestart never to auto-restart the DeckTerm units", () => {
    expect(conf).toMatch(/\$nrconf\{override_rc\}\{qr\(.*deckterm.*\)\} = 0;/);
  });
});

describe("shipped .env.example", () => {
  const example = read(".env.example");

  test("does not pin the old 2h/8h reaper ceilings a fresh install would copy back", () => {
    // Active (uncommented) assignments only — commented hints are fine.
    const active = example
      .split("\n")
      .filter((line) =>
        /^\s*(TERMINAL_IDLE_TIMEOUT_MS|DECKTERM_ORPHAN_TTL_HOURS)=/.test(line),
      );
    expect(active).toEqual([]);
  });
});

describe("dedicated-server install doc", () => {
  const doc = read("docs/install-dedicated-server.md");

  test("documents unattended upgrades, needrestart and automatic reboots", () => {
    expect(doc).toMatch(/needrestart/);
    expect(doc).toMatch(/Automatic-Reboot/);
    expect(doc).toMatch(/deploy\/needrestart\/deckterm\.conf/);
  });
});

// Installer plan, slice 6 (docs/plans/2026-12-12-first-run-and-installer.md):
// one user unit that is copied as it is, with %h (systemd's placeholder for the
// home folder) in every path, and the Setup wizard shows that same text.
// A file that does not exist yet reads as "" so each case fails on its own.
const readIfExists = (rel: string) =>
  existsSync(join(repoRoot, rel)) ? read(rel) : "";
const ABSOLUTE_HOME = /\/home\/|\/root\b|\/Users\//;

describe("installer unit template", () => {
  const unit = readIfExists("deploy/systemd/deckterm.service");

  test("is a user unit: no User= line, started with the user's own manager", () => {
    expect(unit).toMatch(/^WantedBy=default\.target$/m);
    expect(unit).not.toMatch(/^\s*(User|Group)=/m);
    expect(unit).not.toMatch(/multi-user\.target/);
  });

  test("keeps tmux alive across restarts and restarts on failure", () => {
    expect(unit).toMatch(/^KillMode=process$/m);
    expect(unit).toMatch(/^Restart=on-failure$/m);
  });

  test("leaves NoNewPrivileges out on purpose and says why", () => {
    // Every shell DeckTerm starts inherits it (sudo would fail in terminals),
    // and per-user isolation reaches its root helper through sudo.
    expect(unit).toContain("[Service]");
    expect(unit).not.toMatch(/^\s*NoNewPrivileges\s*=/m);
    expect(unit).toMatch(/^#.*NoNewPrivileges/m);
    expect(unit).toMatch(/^#.*sudo/m);
    expect(unit).toMatch(/^#.*isolation/m);
    expect(unit).toMatch(/^#.*drop-in/m);
  });

  test("takes every path through %h and names no home folder or account", () => {
    expect(unit).toMatch(/^WorkingDirectory=%h\/apps\/deckterm\/current$/m);
    expect(unit).toMatch(/^EnvironmentFile=%h\/apps\/deckterm\/shared\/\.env$/m);
    expect(unit).toMatch(
      /^Environment=PATH=%h\/\.local\/bin:%h\/\.bun\/bin:\/usr\/local\/bin:\/usr\/bin:\/bin$/m,
    );
    expect(unit).toMatch(/^ExecStart=%h\/\.bun\/bin\/bun run start$/m);
    expect(unit).not.toMatch(ABSOLUTE_HOME);
    expect(unit).not.toMatch(/deploy/);
  });

  test("says at its top why KillMode=process is there", () => {
    const header = unit.slice(0, unit.indexOf("[Unit]"));
    expect(header).toMatch(/^#.*KillMode=process/m);
    expect(header).toMatch(/tmux/);
  });

  test("replaces the old system-unit example, which is gone", () => {
    expect(unit).not.toBe("");
    expect(
      existsSync(join(repoRoot, "deploy/systemd/deckterm-prod.service.example")),
    ).toBe(false);
  });
});

describe("Setup wizard unit text", () => {
  const tempDirs: string[] = [];
  afterAll(async () => {
    await Promise.all(
      tempDirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })),
    );
  });

  test("is the template's text, read from the release tree whatever the working folder", async () => {
    const dir = await mkdtemp(join(tmpdir(), "dk-wizard-unit-"));
    tempDirs.push(dir);
    const script = join(dir, "doctor.sh");
    await writeFile(script, "#!/usr/bin/env bash\necho 'OK: doctor checks completed'\n");
    await chmod(script, 0o755);
    const envFile = join(dir, "settings.env");
    await writeFile(envFile, "PORT=4174\nHOST=127.0.0.1\n");
    // The working folder holds no deploy/ tree: the text must come from the
    // module's own release, not from wherever the server was started.
    const report = await doctor.runOnboardingDoctor({
      cwd: dir,
      scriptPath: script,
      envFile,
      env: {
        PATH: "/usr/bin:/bin",
        HOME: dir,
        DECKTERM_RUNTIME_ENV: "development",
        DECKTERM_DOCTOR_LIFECYCLE: "0",
      },
      lifecycle: null,
      needrestartConfigDir: join(dir, "needrestart"),
    });
    const template = read("deploy/systemd/deckterm.service");
    expect(template).toContain("ExecStart=");
    expect(report.wizard.snippets.systemd).toBe(template);
    expect(
      report.wizard.snippetList.find((s) => s.label === "systemd user service")
        ?.content,
    ).toBe(template);
  });

  test("the tunnel example is YAML that gives back every value as it is, and quotes only what needs it", async () => {
    const dir = await mkdtemp(join(tmpdir(), "dk-wizard-tunnel-"));
    tempDirs.push(dir);
    const script = join(dir, "doctor.sh");
    await writeFile(script, "#!/usr/bin/env bash\necho 'OK: doctor checks completed'\n");
    await chmod(script, 0o755);
    const envFile = join(dir, "settings.env");
    const example = async (home: string, hostname: string, port = "4174") => {
      await writeFile(envFile, `PORT="${port}"\nHOST=127.0.0.1\n`);
      const report = await doctor.runOnboardingDoctor({
        cwd: dir,
        scriptPath: script,
        envFile,
        env: {
          PATH: "/usr/bin:/bin",
          HOME: home,
          DECKTERM_RUNTIME_ENV: "development",
          DECKTERM_DOCTOR_LIFECYCLE: "0",
        },
        profile: "cloudflare",
        publicOrigin: "https://" + hostname,
        lifecycle: null,
        needrestartConfigDir: join(dir, "needrestart"),
      });
      const text = report.wizard.snippets.cloudflared ?? "";
      expect(Bun.YAML.parse(text)).toEqual({
        tunnel: "deckterm",
        "credentials-file": home + "/.cloudflared/deckterm.json",
        ingress: [
          { hostname, service: "http://127.0.0.1:" + port },
          { service: "http_status:404" },
        ],
      });
      return text;
    };
    const lineOf = (text: string, key: string) =>
      text.split("\n").find((line) => line.includes(key + ": "))!.split(key + ": ").slice(1).join(key + ": ");

    // As it always looked.
    for (const home of [dir, join(dir, "two words"), join(dir, "a#b:c'd\"e\\f"), join(dir, "\u017elu\u0165")]) {
      const text = await example(home, "deckterm.example.com");
      expect(text).toBe(
        `tunnel: deckterm\ncredentials-file: ${home}/.cloudflared/deckterm.json\n\ningress:\n  - hostname: deckterm.example.com\n    service: http://127.0.0.1:4174\n  - service: http_status:404\n`,
      );
    }
    // Double-quoted YAML; JSON reads every escape that is used in it.
    for (const name of ["a #b", "a: b", 'a #"b"\\c', "a\tb", "a\nb: c", "a\u0085b", "a\u2028b"]) {
      const written = lineOf(await example(join(dir, name), "deckterm.example.com"), "credentials-file");
      expect(written).toMatch(/^".*"$/);
      expect(JSON.parse(written)).toBe(join(dir, name) + "/.cloudflared/deckterm.json");
    }
    for (const hostname of ["*.example.com", "[::1]:4174", "null", "0x10", "2026-12-29", "a #b"]) {
      expect(lineOf(await example(dir, hostname), "hostname")).toBe(JSON.stringify(hostname));
    }
    for (const hostname of ["10.0.0.1", "10.0.0.1:4174", "localhost:4174"]) {
      expect(lineOf(await example(dir, hostname), "hostname")).toBe(hostname);
    }
    expect(lineOf(await example(dir, "deckterm.example.com", "41 #74"), "service")).toBe(
      '"http://127.0.0.1:41 #74"',
    );
  });

  test("names the template file in one line when it cannot be read", () => {
    const text = doctor.readSystemdUnitTemplate(
      join(tmpdir(), "dk-no-such-folder", "deckterm.service"),
    );
    expect(text.trimEnd().split("\n")).toHaveLength(1);
    expect(text).toMatch(/^# /);
    expect(text).toContain("deploy/systemd/deckterm.service");
    expect(text).not.toMatch(ABSOLUTE_HOME);
  });
});

describe("installer backup pair", () => {
  const service = readIfExists("deploy/systemd/deckterm-backup.service");
  const timer = readIfExists("deploy/systemd/deckterm-backup.timer");

  test("runs the same verified backup wrapper with a private umask, through %h", () => {
    expect(service).toMatch(/^UMask=0077$/m);
    expect(service).toMatch(/^Environment=DECKTERM_STATE_DIR=%h\/\.deckterm$/m);
    expect(service).toMatch(
      /^ExecStart=%h\/apps\/deckterm\/current\/scripts\/backup-state\.sh$/m,
    );
    expect(service).not.toMatch(ABSOLUTE_HOME);
    expect(service).not.toMatch(/^\s*(User|Group)=/m);
  });

  test("needs no privileges, so it gains none", () => {
    expect(service).toMatch(/^NoNewPrivileges=true$/m);
  });

  test("has a persistent daily timer for that service", () => {
    expect(timer).toMatch(/^OnCalendar=.*$/m);
    expect(timer).toMatch(/^Persistent=true$/m);
    expect(timer).toMatch(/^Unit=deckterm-backup\.service$/m);
    expect(timer).not.toMatch(ABSOLUTE_HOME);
  });

  // Round 2 of the installer documentation sweep: the account's own systemd
  // does not put ~/.bun/bin on a unit's PATH, so the unit names Bun itself.
  test("tells the backup wrapper where Bun is, through %h", () => {
    expect(service).toMatch(/^Environment=BUN_BIN=%h\/\.bun\/bin\/bun$/m);
  });

  // A home folder written out (/home/<account>, /Users/<account>): a fixed
  // path of one account has no place in what every install runs. Test files
  // keep their own fixtures. The file helper's header comment names an
  // example folder ("/home/alice"); it is left as it is because every change
  // to that root-owned program changes the hash the start-up check compares
  // with the installed copy.
  const HOME_PATH = /\/home\/[A-Za-z0-9_.-]+|\/Users\/[A-Za-z0-9_.-]+/;
  const EXAMPLE_ONLY = new Set(["scripts/broker/deckterm-fs-helper"]);
  const walk = (rel: string): string[] =>
    readdirSync(join(repoRoot, rel), { withFileTypes: true }).flatMap((entry) =>
      entry.isDirectory()
        ? // __pycache__: the Python interpreter's own cache of the root helper,
          // written beside it when a test imports it; never part of a release,
          // and it holds the absolute path of this checkout.
          entry.name === "node_modules" || entry.name === "__pycache__"
          ? []
          : walk(join(rel, entry.name))
        : entry.isFile()
          ? [join(rel, entry.name)]
          : [],
    );

  test("no script under scripts/ and no file under deploy/ names an absolute home folder", () => {
    const files = [...walk("scripts"), ...walk("deploy")].filter(
      (rel) => !/\.test\.(ts|js)$/.test(rel) && !EXAMPLE_ONLY.has(rel),
    );
    expect(files).toContain("scripts/backup-state.sh");
    expect(files).toContain("deploy/systemd/deckterm-backup.service");
    const found = files.flatMap((rel) =>
      read(rel)
        .split("\n")
        .map((line, i) => rel + ":" + (i + 1) + ": " + line.trim())
        .filter((line) => HOME_PATH.test(line.slice(line.indexOf(": ") + 2))),
    );
    expect(found).toEqual([]);
  });
});

// scripts/backup-state.sh finds Bun in this order: BUN_BIN when set, then bun
// on PATH, then ~/.bun/bin/bun of the account running it. A stand-in bun
// prints which one ran and exits, so no backup is taken.
describe("backup wrapper finds Bun", () => {
  const scratch = mkdtempSync(join(tmpdir(), "dk-backup-bun-"));
  afterAll(() => rmSync(scratch, { recursive: true, force: true }));
  const fake = (dir: string, label: string): string => {
    mkdirSync(dir, { recursive: true });
    const path = join(dir, "bun");
    writeFileSync(path, "#!/bin/sh\necho ran:" + label + "\n");
    chmodSync(path, 0o755);
    return path;
  };
  // Only the one tool the wrapper needs besides bash builtins, so a bun the
  // machine has elsewhere cannot answer.
  const tools = join(scratch, "tools");
  mkdirSync(tools, { recursive: true });
  for (const tool of ["dirname"]) {
    const found = ["/usr/bin/" + tool, "/bin/" + tool].find((p) => existsSync(p));
    if (found) symlinkSync(found, join(tools, tool));
  }
  const explicit = fake(join(scratch, "explicit"), "BUN_BIN");
  const onPath = join(scratch, "on-path");
  fake(onPath, "PATH");
  const home = join(scratch, "home");
  fake(join(home, ".bun", "bin"), "home");
  const emptyHome = join(scratch, "empty-home");
  mkdirSync(emptyHome, { recursive: true });

  const wrapper = (env: Record<string, string>) => {
    const r = Bun.spawnSync(["/bin/bash", join(repoRoot, "scripts", "backup-state.sh")], {
      env: { DECKTERM_STATE_DIR: join(scratch, "state"), ...env },
      stdout: "pipe",
      stderr: "pipe",
    });
    return { code: r.exitCode, out: r.stdout.toString() + r.stderr.toString() };
  };

  test("BUN_BIN wins over bun on PATH and ~/.bun/bin/bun", () => {
    const r = wrapper({ BUN_BIN: explicit, PATH: onPath + ":" + tools, HOME: home });
    expect(r).toEqual({ code: 0, out: "ran:BUN_BIN\n" });
  });

  test("without BUN_BIN, bun on PATH comes next", () => {
    const r = wrapper({ PATH: onPath + ":" + tools, HOME: home });
    expect(r).toEqual({ code: 0, out: "ran:PATH\n" });
  });

  test("then ~/.bun/bin/bun of the account running it", () => {
    const r = wrapper({ PATH: tools, HOME: home });
    expect(r).toEqual({ code: 0, out: "ran:home\n" });
  });

  test("with none of the three it refuses and names all three places", () => {
    const r = wrapper({ PATH: tools, HOME: emptyHome });
    expect(r.code).toBe(1);
    expect(r.out).toContain("BUN_BIN");
    expect(r.out).toContain("PATH");
    expect(r.out).toContain("~/.bun/bin/bun");
  });
});

describe("optional tmux unit template", () => {
  const tmuxUnit = read("deploy/systemd/deckterm-tmux.service.example");

  test("is a user unit with %h paths and the same PATH as the service", () => {
    expect(tmuxUnit).toMatch(/^WantedBy=default\.target$/m);
    expect(tmuxUnit).not.toMatch(/^\s*(User|Group)=/m);
    expect(tmuxUnit).toMatch(/^EnvironmentFile=%h\/apps\/deckterm\/shared\/\.env$/m);
    expect(tmuxUnit).toMatch(
      /^ExecStart=%h\/\.bun\/bin\/bun run backend\/tmux-server-launch\.ts$/m,
    );
    expect(tmuxUnit).toMatch(
      /^Environment=PATH=%h\/\.local\/bin:%h\/\.bun\/bin:\/usr\/local\/bin:\/usr\/bin:\/bin$/m,
    );
    expect(tmuxUnit).not.toMatch(ABSOLUTE_HOME);
  });

  test("sets no NoNewPrivileges: people's shells are its children", () => {
    expect(tmuxUnit).toContain("[Service]");
    expect(tmuxUnit).not.toMatch(/^\s*NoNewPrivileges\s*=/m);
  });
});

describe("deploy/README.md", () => {
  const readme = read("deploy/README.md");

  test("installs user units, not system units", () => {
    expect(readme).toContain("deploy/systemd/deckterm.service");
    expect(readme).toContain("systemctl --user");
    expect(readme).not.toContain("/etc/systemd/system");
    expect(readme).not.toContain("deckterm-prod.service.example");
  });

  test("explains the optional hardening drop-in and its limit", () => {
    expect(readme).toMatch(/^#+ Hardening$/m);
    expect(readme).toContain("deckterm.service.d/hardening.conf");
    expect(readme).toMatch(/\[Service\]\nNoNewPrivileges=true/);
    expect(readme).toMatch(/isolation/);
  });
});

// Installer plan, slice 14 (docs/plans/2026-12-12-first-run-and-installer.md):
// the documents describe the one supported install and nothing host-specific.
describe("documents for a first-time installer", () => {
  test("the install guide names the installer, the token command and the upgrade command", () => {
    const guide = read("docs/install-dedicated-server.md");
    expect(guide).toContain("scripts/install.sh");
    expect(guide).toContain("setup-token.ts");
    expect(guide).toContain("upgrade.sh");
  });

  // A home folder written out (/home/<account>, /Users/<account>). The
  // installer's own fixed path for root's copy of the root step
  // (/root/deckterm-install-root.sh) is a system location every install
  // prints, not a host's, so it is not counted here.
  const HOME_PATH = /\/home\/[A-Za-z0-9_.-]+|\/Users\/[A-Za-z0-9_.-]+/;
  const filesUnder = (rel: string): string[] =>
    readdirSync(join(repoRoot, rel), { withFileTypes: true }).flatMap((entry) =>
      entry.isDirectory()
        ? filesUnder(join(rel, entry.name))
        : entry.isFile()
          ? [join(rel, entry.name)]
          : [],
    );
  const documents = [
    ...filesUnder("deploy"),
    "docs/install-dedicated-server.md",
    ".env.example",
    "README.md",
    "docs/operations-guide.md",
    "docs/security-model.md",
    "AGENTS.md",
  ];

  test("the list covers every file under deploy/", () => {
    expect(documents).toContain("deploy/README.md");
    expect(documents).toContain("deploy/systemd/deckterm.service");
    expect(documents).toContain("deploy/cloudflared/config.example.yml");
  });

  for (const rel of documents) {
    test(`${rel} names no absolute home folder`, () => {
      const found = read(rel)
        .split("\n")
        .map((line, i) => `${i + 1}: ${line}`)
        .filter((line) => HOME_PATH.test(line));
      expect(found).toEqual([]);
    });
  }
});
