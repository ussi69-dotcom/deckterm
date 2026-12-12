// Installer plan, slice 8 (docs/plans/2026-12-12-first-run-and-installer.md):
// the pure plan. planInstall(facts, flags) gets made-up facts here, so these
// tests read no machine state, run no program and bind no port.
import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import {
  INSTALL_RECORD_KEYS,
  ISOLATION_ROOT_COPY,
  ROOT_PACKAGES,
  UNIT_NAME,
  formatPlan,
  layoutFor,
  parseArgs,
  planInstall,
  type Action,
  type InstallFacts,
  type InstallFlags,
  type InstallPlan,
} from "./install";
import { SECRET_NAME_PATTERN } from "../backend/doctor-rules";

const repoRoot = resolve(import.meta.dir, "..");
const HOME = "/srv/home/svc";
const TEAM = "acme-zt-team";
const AUD = "0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef";
const ORIGIN = "https://deck.acme.test";
const TOKEN_LIKE = /[0-9a-f]{32,}/;

function facts(over: Partial<InstallFacts> = {}, existing: Partial<InstallFacts["existing"]> = {}): InstallFacts {
  const base: InstallFacts = {
    euid: 1001,
    uid: 1001,
    user: "svc",
    home: HOME,
    platform: "linux",
    systemd: true,
    userManager: true,
    bun: { path: HOME + "/.bun/bin/bun", version: "1.3.5" },
    pinnedBunVersion: "1.3.5",
    tmux: { path: "/usr/bin/tmux", versionOutput: "tmux 3.4" },
    tools: {
      systemctl: "/usr/bin/systemctl",
      loginctl: "/usr/bin/loginctl",
      flock: "/usr/bin/flock",
      rsync: "/usr/bin/rsync",
      ss: "/usr/bin/ss",
      curl: "/usr/bin/curl",
      sudo: "/usr/bin/sudo",
    },
    linger: true,
    needrestartInstalled: true,
    brokerInstalled: false,
    listeningPorts: [22],
    xdgRuntimeDir: "/run/user/1001",
    sourceDir: "/srv/src/deckterm",
    releaseId: "1.0.0-abcdef123456",
    settings: null,
    existing: {
      settingsFile: false,
      installRecord: false,
      currentLink: false,
      previousLink: false,
      releases: 0,
      contracts: 0,
      unitFile: false,
      unitKnown: false,
      backupService: false,
      backupTimer: false,
      backupDropIn: false,
    },
    state: { path: HOME + "/.deckterm", kind: "missing", deckTermFiles: [], entries: 0 },
    existingRoots: [HOME],
    noNewPrivilegesDropIns: [],
  };
  return { ...base, ...over, existing: { ...base.existing, ...existing } };
}

function flags(over: Partial<InstallFlags> = {}): InstallFlags {
  return {
    mode: "install",
    publicOrigin: ORIGIN,
    cfTeam: TEAM,
    cfAud: AUD,
    singleTenant: false,
    isolation: false,
    withBackup: false,
    sudo: false,
    purge: false,
    ...over,
  };
}

function refusals(plan: InstallPlan): string[] {
  return plan.status === "refused" ? plan.refusals : [];
}

function ready(plan: InstallPlan) {
  if (plan.status !== "ready") throw new Error("expected a ready plan, got " + plan.status + ": " + JSON.stringify(plan));
  return plan;
}

function settingsOf(plan: InstallPlan): Record<string, string> {
  const step = ready(plan).steps.find((s) => s.action.kind === "settings");
  if (!step || step.action.kind !== "settings") throw new Error("no settings step");
  return step.action.values;
}

function actionPaths(action: Action): string[] {
  switch (action.kind) {
    case "mkdir":
    case "settings":
    case "write":
    case "record":
    case "remove":
      return [action.path];
    case "copy":
      return [action.to];
    case "remove-candidates":
      return [action.sharedDir];
    case "run":
      return [];
  }
}

function printed(plan: InstallPlan, f: InstallFacts): string {
  return [...formatPlan(plan, f), ...(plan.status === "ready" ? plan.finalLines : [])].join("\n");
}

describe("never runs as root", () => {
  test("EUID 0 is refused", () => {
    const plan = planInstall(facts({ euid: 0 }), flags());
    expect(plan.status).toBe("refused");
    expect(refusals(plan).some((r) => r.includes("never runs as root"))).toBe(true);
  });

  test("the account root (uid 0) is refused even without EUID 0", () => {
    expect(refusals(planInstall(facts({ user: "root", uid: 0 }), flags())).length).toBeGreaterThan(0);
  });
});

describe("never overwrites an earlier install", () => {
  test("an existing state database, settings file, unit and current link are all listed in one refusal", () => {
    const plan = planInstall(
      facts(
        { state: { path: HOME + "/.deckterm", kind: "folder", deckTermFiles: ["deckterm.db"], entries: 1 } },
        { settingsFile: true, unitFile: true, currentLink: true },
      ),
      flags(),
    );
    const lines = refusals(plan);
    expect(plan.status).toBe("refused");
    expect(lines.some((r) => r.includes("deckterm.db"))).toBe(true);
    expect(lines.some((r) => r.includes("settings file"))).toBe(true);
    expect(lines.some((r) => r.includes("unit file"))).toBe(true);
    expect(lines.some((r) => r.includes("current link"))).toBe(true);
  });

  test("a unit of that name that systemd knows from another folder is refused too", () => {
    expect(refusals(planInstall(facts({}, { unitKnown: true }), flags())).some((r) => r.includes(UNIT_NAME))).toBe(true);
  });

  test("a state folder that is not empty, or lies inside the deploy root, is refused", () => {
    expect(
      refusals(planInstall(facts({ state: { path: "/srv/state", kind: "folder", deckTermFiles: [], entries: 2 } }), flags({ stateDir: "/srv/state" }))).length,
    ).toBe(1);
    const insideRoot = HOME + "/apps/deckterm/state";
    expect(
      refusals(planInstall(facts({ state: { path: insideRoot, kind: "missing", deckTermFiles: [], entries: 0 } }), flags({ stateDir: insideRoot }))).some((r) =>
        r.includes("inside or around"),
      ),
    ).toBe(true);
  });

  test("a second plan on an installed host is nothing to do", () => {
    const plan = planInstall(facts({}, { installRecord: true, settingsFile: true, currentLink: true, unitFile: true }), flags());
    expect(plan.status).toBe("nothing-to-do");
  });
});

describe("--adopt", () => {
  const adoptFacts = facts(
    {
      settings: { PORT: "4300", DECKTERM_PUBLISH_MODE: "cloudflare-access", DECKTERM_STATE_DIR: "/srv/state" },
      state: { path: "/srv/state", kind: "folder", deckTermFiles: ["deckterm.db", "tmux"], entries: 4 },
    },
    { settingsFile: true },
  );
  const adoptFlags = flags({ mode: "adopt", publicOrigin: undefined, cfTeam: undefined, cfAud: undefined });

  test("plans no write into the state folder, and runs the driver in its normal mode", () => {
    const plan = ready(planInstall(adoptFacts, adoptFlags));
    for (const step of plan.steps) {
      for (const path of actionPaths(step.action)) expect(path.startsWith("/srv/state")).toBe(false);
      expect(step.action.kind === "settings").toBe(false);
    }
    const driver = plan.steps.find((s) => s.action.kind === "run" && s.action.argv.some((a) => a.endsWith("deploy_release.sh")));
    expect(driver && driver.action.kind === "run" && driver.action.argv.includes("--first-install")).toBe(false);
  });

  test("refuses when there is nothing to adopt, and refuses settings flags", () => {
    expect(planInstall(facts(), adoptFlags).status).toBe("refused");
    expect(refusals(planInstall(adoptFacts, { ...adoptFlags, port: "4400" })).some((r) => r.includes("--port"))).toBe(true);
  });
});

describe("settings values", () => {
  test("placeholders are refused", () => {
    for (const over of [
      { cfTeam: "your-team-name" },
      { cfAud: "your-cloudflare-access-application-aud" },
      { publicOrigin: "https://deckterm.example.com" },
    ]) {
      expect(refusals(planInstall(facts(), flags(over))).some((r) => r.includes("example value"))).toBe(true);
    }
  });

  test("an unknown publish mode is refused, and modes that sign nobody in are not offered", () => {
    expect(planInstall(facts(), flags({ publishMode: "cloudflare-acess" })).status).toBe("refused");
    expect(planInstall(facts(), flags({ publishMode: "nginx" })).status).toBe("refused");
    expect(planInstall(facts(), flags({ publishMode: "local" })).status).toBe("refused");
  });

  for (const [name, bad] of [
    ["$", "https://deck.acme.test$HOME"],
    ["a backtick", "https://deck.acme.test`id`"],
    ["a single quote", "https://deck.acme.test'"],
    ["a double quote", 'https://deck.acme.test"'],
    ["a backslash", "https://deck.acme.test\\x"],
    ["a line break", "https://deck.acme.test\nCF_ACCESS_REQUIRED=0"],
    ["a space before #", "https://deck.acme.test #x"],
  ] as const) {
    test("a value with " + name + " is refused, not escaped", () => {
      const plan = planInstall(facts(), flags({ publicOrigin: bad }));
      expect(plan.status).toBe("refused");
      expect(refusals(plan).some((r) => r.startsWith("--public-origin contains"))).toBe(true);
    });
  }

  test("an allowed root with $ is refused the same way", () => {
    expect(refusals(planInstall(facts(), flags({ allowedRoots: "/srv/$USER" }))).some((r) => r.startsWith("--allowed-roots contains"))).toBe(true);
  });

  test("HOST is always 127.0.0.1 and there is no flag to change it", () => {
    expect(settingsOf(planInstall(facts(), flags())).HOST).toBe("127.0.0.1");
    expect(() => parseArgs(["--host", "0.0.0.0"])).toThrow();
    expect(() => parseArgs(["--host=0.0.0.0"])).toThrow();
  });

  test("DECKTERM_STATE_DIR is always written as an absolute path, and a relative --state-dir is refused", () => {
    expect(settingsOf(planInstall(facts(), flags())).DECKTERM_STATE_DIR).toBe(HOME + "/.deckterm");
    const relative = planInstall(facts({ state: { path: "state", kind: "missing", deckTermFiles: [], entries: 0 } }), flags({ stateDir: "state" }));
    expect(relative.status).toBe("refused");
  });

  test("cloudflare-access writes the Access settings; the token mode is the default first-owner method", () => {
    const values = settingsOf(planInstall(facts(), flags()));
    expect(values.DECKTERM_PUBLISH_MODE).toBe("cloudflare-access");
    expect(values.CF_ACCESS_REQUIRED).toBe("1");
    expect(values.CF_ACCESS_TEAM_NAME).toBe(TEAM);
    expect(values.CF_ACCESS_AUD).toBe(AUD);
    expect(values.TRUSTED_ORIGINS).toBe(ORIGIN);
    expect(values.DECKTERM_BOOTSTRAP_ADMIN_EMAIL).toBeUndefined();
  });
});

describe("cloudflare-tunnel", () => {
  const tunnel = { publishMode: "cloudflare-tunnel", cfTeam: undefined, cfAud: undefined };

  test("is refused without --single-tenant", () => {
    expect(refusals(planInstall(facts(), flags(tunnel))).some((r) => r.includes("--single-tenant"))).toBe(true);
  });

  test("is refused with per-user isolation, even with --single-tenant", () => {
    const plan = planInstall(facts({ brokerInstalled: true }), flags({ ...tunnel, singleTenant: true, isolation: true }));
    expect(refusals(plan).some((r) => r.includes("isolation"))).toBe(true);
  });

  test("is planned with --single-tenant", () => {
    expect(settingsOf(planInstall(facts(), flags({ ...tunnel, singleTenant: true }))).DECKTERM_PUBLISH_MODE).toBe("cloudflare-tunnel");
  });
});

describe("ports", () => {
  test("picks a free port and a free trial port", () => {
    const plan = ready(planInstall(facts({ listeningPorts: [4173, 4273, 4274] }), flags()));
    expect(settingsOf(plan).PORT).toBe("4174");
    const driver = plan.steps.find((s) => s.action.kind === "run" && s.action.env?.CANDIDATE_PORT);
    expect(driver?.action.kind === "run" && driver.action.env?.CANDIDATE_PORT).toBe("4275");
    expect(driver?.action.kind === "run" && driver.action.env?.TARGET_PORT).toBe("4174");
  });

  test("a --port that something else uses is refused", () => {
    expect(refusals(planInstall(facts({ listeningPorts: [4300] }), flags({ port: "4300" }))).some((r) => r.includes("4300"))).toBe(true);
  });
});

describe("the root step", () => {
  test("is exactly tmux curl rsync, linger for the account and the needrestart file", () => {
    const plan = planInstall(facts({ linger: false }), flags());
    if (plan.status !== "root-step-needed") throw new Error("expected the root step");
    expect([...ROOT_PACKAGES]).toEqual(["tmux", "curl", "rsync"]);
    expect(plan.rootStep.does).toEqual([
      "install the distribution packages tmux curl rsync",
      "loginctl enable-linger svc",
      "write /etc/needrestart/conf.d/deckterm.conf (its text is inside the script)",
    ]);
    expect(plan.rootStep.argv).toEqual(["bash", "/srv/src/deckterm/scripts/install-root.sh", "--user", "svc"]);
    expect(plan.rootStep.display).toBe("sudo bash /srv/src/deckterm/scripts/install-root.sh --user svc");
  });

  test("adds the broker only with isolation", () => {
    const plan = planInstall(facts({ linger: false }), flags({ isolation: true }));
    if (plan.status !== "root-step-needed") throw new Error("expected the root step");
    expect(plan.rootStep.does.at(-1)).toContain("scripts/broker/install-broker.sh --service-user svc");
    expect(plan.rootStep.argv.at(-1)).toBe("--isolation");
  });

  test("a missing tool it installs is not a refusal of its own; it is printed with the other refusals", () => {
    const missingTmux = facts({ tmux: { path: null, versionOutput: null } });
    expect(planInstall(missingTmux, flags()).status).toBe("root-step-needed");
    const both = planInstall(missingTmux, flags({ cfTeam: "your-team" }));
    expect(both.status).toBe("refused");
    expect(both.status === "refused" && both.rootStep?.missing.some((m) => m.startsWith("tmux"))).toBe(true);
  });
});

describe("other machine checks", () => {
  test("tmux older than 3.4 is refused", () => {
    expect(refusals(planInstall(facts({ tmux: { path: "/usr/bin/tmux", versionOutput: "tmux 3.3a" } }), flags())).some((r) => r.includes("3.3a"))).toBe(true);
  });

  test("a missing or wrong Bun is refused with the documented command, which the installer never runs", () => {
    const lines = refusals(planInstall(facts({ bun: { path: HOME + "/.bun/bin/bun", version: null } }), flags()));
    expect(lines.some((r) => r.includes('bash -s "bun-v1.3.5"') && r.includes("never runs it"))).toBe(true);
    expect(planInstall(facts({ bun: { path: HOME + "/.bun/bin/bun", version: "1.3.4" } }), flags()).status).toBe("refused");
  });

  test("with isolation, a drop-in that sets NoNewPrivileges is refused", () => {
    const f = facts({ brokerInstalled: true, noNewPrivilegesDropIns: [HOME + "/.config/systemd/user/deckterm.service.d/hardening.conf"] });
    expect(refusals(planInstall(f, flags({ isolation: true }))).some((r) => r.includes("NoNewPrivileges"))).toBe(true);
    expect(planInstall(f, flags()).status).toBe("ready");
  });

  test("the installer never writes NoNewPrivileges anywhere", () => {
    const plan = ready(
      planInstall(
        facts({ brokerInstalled: true, state: { path: "/srv/state", kind: "missing", deckTermFiles: [], entries: 0 } }),
        flags({ isolation: true, withBackup: true, stateDir: "/srv/state" }),
      ),
    );
    expect(plan.steps.some((s) => s.action.kind === "write")).toBe(true);
    for (const step of plan.steps) {
      if (step.action.kind === "write") expect(step.action.content).not.toContain("NoNewPrivileges");
      if (step.action.kind === "settings") expect(JSON.stringify(step.action.values)).not.toContain("NoNewPrivileges");
    }
  });
});

describe("what it writes and prints", () => {
  const custom = facts({
    state: { path: "/srv/dk-state", kind: "missing", deckTermFiles: [], entries: 0 },
    existingRoots: ["/srv/projects-root"],
  });
  const customFlags = flags({ stateDir: "/srv/dk-state", allowedRoots: "/srv/projects-root", ownerEmail: "first.owner@acme.test" });

  test("the printed plan and the last lines carry the port, the unit and the URL, and no other setting or token", () => {
    const plan = ready(planInstall(custom, customFlags));
    const text = printed(plan, custom);
    for (const secret of [TEAM, AUD, "/srv/dk-state", "/srv/projects-root", "first.owner@acme.test"]) {
      expect(text).not.toContain(secret);
    }
    expect(text).not.toMatch(TOKEN_LIKE);
    expect(text).toContain(ORIGIN);
    expect(text).toContain(UNIT_NAME);
    expect(text).toContain("port " + settingsOf(plan).PORT);
  });

  test("the last lines name the URL and the command that shows the token, not the token", () => {
    const plan = ready(planInstall(facts(), flags()));
    const last = plan.finalLines.join("\n");
    expect(last).toContain("open " + ORIGIN);
    expect(last).toContain("scripts/setup-token.ts --show");
    expect(last).toContain("env -i");
    expect(last).not.toMatch(TOKEN_LIKE);
  });

  test("install.json gets exactly the listed facts, none named like a credential", () => {
    const plan = ready(planInstall(custom, customFlags, new Date("2026-12-12T00:00:00Z")));
    const step = plan.steps.find((s) => s.action.kind === "record");
    if (!step || step.action.kind !== "record") throw new Error("no record step");
    expect(Object.keys(step.action.record).sort()).toEqual([...INSTALL_RECORD_KEYS].sort());
    for (const key of Object.keys(step.action.record)) expect(SECRET_NAME_PATTERN.test(key)).toBe(false);
    const json = JSON.stringify(step.action.record);
    for (const secret of [TEAM, AUD, ORIGIN, "/srv/dk-state", "/srv/projects-root", "first.owner@acme.test"]) {
      expect(json).not.toContain(secret);
    }
  });

  test("the driver gets DEPLOY_ROOT and every location it reads, under the account's home, and no setting value", () => {
    const plan = ready(planInstall(custom, customFlags));
    const driver = plan.steps.find((s) => s.action.kind === "run" && s.action.argv.includes("--first-install"));
    if (!driver || driver.action.kind !== "run") throw new Error("no driver step");
    const env = driver.action.env!;
    const layout = layoutFor(HOME);
    expect(env.DEPLOY_ROOT).toBe(layout.deployRoot);
    expect(env.RELEASES_DIR).toBe(layout.releasesDir);
    expect(env.CURRENT_LINK).toBe(layout.currentLink);
    expect(env.PREVIOUS_LINK).toBe(layout.previousLink);
    expect(env.SHARED_DIR).toBe(layout.sharedDir);
    expect(env.SHARED_ENV).toBe(layout.settingsFile);
    expect(env.SCHEMA_CONTRACTS_DIR).toBe(layout.contractsDir);
    expect(env.SYSTEMD_SERVICE).toBe(UNIT_NAME);
    expect(env.BUN_BIN).toBe(HOME + "/.bun/bin/bun");
    for (const value of Object.values(env)) {
      for (const secret of [TEAM, AUD, ORIGIN, "/srv/dk-state", "first.owner@acme.test"]) expect(value).not.toContain(secret);
    }
  });

  test("every path it writes or removes is in the account's home or the state folder, never a fixed /tmp path", () => {
    for (const [f, fl] of [
      [custom, { ...customFlags, withBackup: true }],
      [facts(), flags({ withBackup: true })],
    ] as const) {
      const plan = ready(planInstall(f, fl));
      for (const step of plan.steps) {
        for (const path of actionPaths(step.action)) {
          expect(path.startsWith(HOME + "/") || path.startsWith(f.state.path)).toBe(true);
          expect(path.startsWith("/tmp")).toBe(false);
        }
      }
    }
  });

  test("--with-backup and another state folder write a backup drop-in that names only that folder", () => {
    const plan = ready(planInstall(custom, { ...customFlags, withBackup: true }));
    const dropIn = plan.steps.find((s) => s.action.kind === "write");
    if (!dropIn || dropIn.action.kind !== "write") throw new Error("no drop-in");
    expect(dropIn.action.path).toBe(HOME + "/.config/systemd/user/deckterm-backup.service.d/state-folder.conf");
    expect(dropIn.action.content).toContain("Environment=DECKTERM_STATE_DIR=/srv/dk-state");
    expect(dropIn.action.content).toContain("ConditionPathExists=/srv/dk-state/deckterm.db");
    expect(dropIn.action.content).not.toContain("EnvironmentFile");
    for (const secret of [TEAM, AUD, ORIGIN, "/srv/projects-root"]) expect(dropIn.action.content).not.toContain(secret);
    // The default state folder needs no drop-in.
    expect(ready(planInstall(facts(), flags({ withBackup: true }))).steps.some((s) => s.action.kind === "write")).toBe(false);
  });
});

describe("--uninstall and --purge", () => {
  const installed = facts(
    {
      settings: { DECKTERM_STATE_DIR: "/srv/dk-state", PORT: "4173" },
      state: { path: "/srv/dk-state", kind: "folder", deckTermFiles: ["deckterm.db"], entries: 3 },
    },
    { installRecord: true, settingsFile: true, currentLink: true, unitFile: true },
  );
  const uninstall = flags({ mode: "uninstall", publicOrigin: undefined, cfTeam: undefined, cfAud: undefined });

  test("keeps the state folder and the settings file", () => {
    const plan = ready(planInstall(installed, uninstall));
    const removed = plan.steps.flatMap((s) => actionPaths(s.action));
    expect(removed.some((p) => p.startsWith("/srv/dk-state"))).toBe(false);
    expect(removed).not.toContain(layoutFor(HOME).settingsFile);
    expect(removed).toContain(layoutFor(HOME).unitFile);
  });

  test("--purge deletes state only when the typed path matches exactly", () => {
    for (const typed of [null, "", "/srv/dk-state/", "/srv/dk-stat", " /srv/dk-state"]) {
      const plan = planInstall(installed, { ...uninstall, purge: true, typedPath: typed });
      expect(plan.status).toBe("refused");
    }
    const plan = ready(planInstall(installed, { ...uninstall, purge: true, typedPath: "/srv/dk-state" }));
    expect(plan.steps.some((s) => s.action.kind === "remove" && s.action.path === "/srv/dk-state" && s.action.what === "tree")).toBe(true);
  });

  test("refuses a host the installer did not set up", () => {
    expect(planInstall(facts({}, { settingsFile: true, unitFile: true }), uninstall).status).toBe("refused");
  });

  test("--purge alone is refused", () => {
    expect(planInstall(facts(), flags({ purge: true })).status).toBe("refused");
  });
});

describe("the pinned Bun version", () => {
  const pinned = readFileSync(join(repoRoot, ".bun-version"), "utf8").trim();

  test("is one exact version, and CI, Deploy Main and the Bun types use the same one", () => {
    expect(pinned).toMatch(/^\d+\.\d+\.\d+$/);
    for (const workflow of [".github/workflows/ci.yml", ".github/workflows/deploy-main.yml"]) {
      const versions = [...readFileSync(join(repoRoot, workflow), "utf8").matchAll(/bun-version:\s*([0-9.]+)/g)].map((m) => m[1]);
      expect(versions.length).toBeGreaterThan(0);
      for (const version of versions) expect(version).toBe(pinned);
    }
    const pkg = JSON.parse(readFileSync(join(repoRoot, "package.json"), "utf8"));
    expect(pkg.devDependencies["bun-types"]).toBe(pinned);
  });
});

// Operator follow-up (slice 8): with --isolation the root step must run from a
// copy of the release that only root can write; without it nothing changes.
describe("the root step with per-user isolation", () => {
  test("without isolation the root step and the printed plan are byte-identical to before", () => {
    const needed = planInstall(facts({ linger: false }), flags());
    if (needed.status !== "root-step-needed") throw new Error("expected the root step");
    expect(needed.rootStep).toEqual({"argv":["bash","/srv/src/deckterm/scripts/install-root.sh","--user","svc"],"display":"sudo bash /srv/src/deckterm/scripts/install-root.sh --user svc","does":["install the distribution packages tmux curl rsync","loginctl enable-linger svc","write /etc/needrestart/conf.d/deckterm.conf (its text is inside the script)"],"missing":["lingering is off for svc (the service would stop at logout and not start at boot)"]});
    expect(formatPlan(needed, facts({ linger: false })).join("\n")).toBe("DeckTerm installer: the machine is not ready yet, nothing was changed.\nThe root step has to run first, once, as root. It is needed because:\n  - lingering is off for svc (the service would stop at logout and not start at boot)\nIt does exactly this, and nothing else:\n  - install the distribution packages tmux curl rsync\n  - loginctl enable-linger svc\n  - write /etc/needrestart/conf.d/deckterm.conf (its text is inside the script)\nRead the script first, then run:\n  sudo bash /srv/src/deckterm/scripts/install-root.sh --user svc\nor run this installer again with --sudo to have it run that one command after showing it.");
    expect(planInstall(facts({ linger: false }), flags({ sudo: true })).status).toBe("root-step-needed");
    const plan = ready(planInstall(facts(), flags()));
    expect(formatPlan(plan, facts()).join("\n")).toBe("DeckTerm installer (install) for svc, in this order:\n  1. Create ~/apps/deckterm/shared (0700)\n  2. Create the state folder (0700)\n  3. Write the settings file ~/apps/deckterm/shared/.env (0600; port 4173, other values not shown) and check it with DeckTerm's start-up check\n  4. Create ~/.config/systemd/user\n  5. Copy the unit deckterm.service to ~/.config/systemd/user/deckterm.service (the template, unchanged)\n  6. Reload the user manager\n  7. Enable deckterm.service without starting it\n  8. Install release 1.0.0-abcdef123456 with the release driver (--first-install): trial on port 4273, then start deckterm.service on port 4173\n  9. Record the install in ~/apps/deckterm/shared/install.json (0600)");
    expect(plan.finalLines.join("\n")).toBe("DeckTerm is installed and running: unit deckterm.service, port 4173 on 127.0.0.1.\nNext:\n  1. Make https://deck.acme.test reach 127.0.0.1:4173 (your Cloudflare tunnel and Access application), then open https://deck.acme.test in a browser.\n  2. Paste the one-time setup token into the setup card. To see it, run as svc in a terminal on this server:\n       cd ~/apps/deckterm/current && env -i HOME=\"$HOME\" PATH=\"$PATH\" ~/.bun/bin/bun --env-file=\"$HOME/apps/deckterm/shared/.env\" scripts/setup-token.ts --show\n     Each run writes a new token, valid for one hour, and prints it only to a terminal.");
  });

  test("the printed root step says, before the command, that it must run from a root-owned copy", () => {
    const plan = planInstall(facts(), flags({ isolation: true }));
    if (plan.status !== "root-step-needed") throw new Error("expected the root step");
    expect(plan.rootStep.note).toBe(ISOLATION_ROOT_COPY);
    expect(ISOLATION_ROOT_COPY).toBe(
      "per-user isolation installs programs that root will run, so the root step must run from a copy of the release that only root can write: fetch the release as root into a root-owned folder (for example /usr/local/src/deckterm), check it there, and run that copy's scripts/install-root.sh with the same arguments",
    );
    const lines = formatPlan(plan, facts());
    const note = lines.findIndex((l) => l.includes(ISOLATION_ROOT_COPY));
    expect(note).toBeGreaterThan(lines.findIndex((l) => l.includes("install-broker.sh")));
    expect(note).toBeLessThan(lines.indexOf("Read the script first, then run:"));
    expect(lines.filter((l) => l.includes(ISOLATION_ROOT_COPY))).toHaveLength(1);
    // It does not offer --sudo, which the plan refuses for this root step.
    expect(lines.some((l) => l.includes("run this installer again with --sudo"))).toBe(false);
  });

  test("--sudo with a needed isolation root step is refused with that sentence", () => {
    const plan = planInstall(facts(), flags({ isolation: true, sudo: true }));
    expect(plan.status).toBe("refused");
    expect(refusals(plan).some((r) => r.includes("--sudo") && r.includes(ISOLATION_ROOT_COPY))).toBe(true);
    expect(plan.status === "refused" && plan.rootStep?.note).toBe(ISOLATION_ROOT_COPY);
    // Once the broker is installed the root step is not needed, and --sudo is harmless.
    expect(planInstall(facts({ brokerInstalled: true }), flags({ isolation: true, sudo: true })).status).toBe("ready");
  });
});
