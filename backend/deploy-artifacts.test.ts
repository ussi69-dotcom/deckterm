// Contract tests for the deploy artifacts shipped in this repo. A fresh
// install is built from these files, not from the tuned production host —
// so the things that host learned the hard way must be encoded here.
import { afterAll, describe, expect, test } from "bun:test";
import { existsSync, readFileSync } from "node:fs";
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
