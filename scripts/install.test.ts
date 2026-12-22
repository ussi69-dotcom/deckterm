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
import { validateStartupConfig } from "../backend/startup-config";
import * as H1 from "./install";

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
    gid: 1001,
    user: "svc",
    home: HOME,
    platform: "linux",
    systemd: true,
    userManager: true,
    bun: { path: HOME + "/.bun/bin/bun", version: "1.4.5" },
    pinnedBunVersion: "1.4.5",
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
    helper: { source: { state: "missing" }, running: null },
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
      uninstalledRecord: false,
    },
    state: { path: HOME + "/.deckterm", kind: "missing", deckTermFiles: [], entries: 0 },
    existingRoots: [HOME],
    noNewPrivilegesDropIns: [],
    folders: [],
    realPaths: { state: null, releasesDir: null, current: null, previous: null },
    record: { valid: true, backupInstalled: false },
    uninstalled: null,
  };
  return { ...base, ...over, existing: { ...base.existing, ...existing } };
}

/** A root helper installed and equal to this tree's copy (no running release). */
const HELPER_FITS: InstallFacts["helper"] = { source: { state: "fits" }, running: null };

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
    const plan = planInstall(facts({ helper: HELPER_FITS }), flags({ ...tunnel, singleTenant: true, isolation: true }));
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
    expect(lines.some((r) => r.includes('bash -s "bun-v1.4.5"') && r.includes("never runs it"))).toBe(true);
    expect(planInstall(facts({ bun: { path: HOME + "/.bun/bin/bun", version: "1.3.4" } }), flags()).status).toBe("refused");
  });

  test("with isolation, a drop-in that sets NoNewPrivileges is refused", () => {
    const f = facts({ helper: HELPER_FITS, noNewPrivilegesDropIns: [HOME + "/.config/systemd/user/deckterm.service.d/hardening.conf"] });
    expect(refusals(planInstall(f, flags({ isolation: true }))).some((r) => r.includes("NoNewPrivileges"))).toBe(true);
    expect(planInstall(f, flags()).status).toBe("ready");
  });

  test("the installer never writes NoNewPrivileges anywhere", () => {
    const plan = ready(
      planInstall(
        facts({ helper: HELPER_FITS, state: { path: "/srv/state", kind: "missing", deckTermFiles: [], entries: 0 } }),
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
  test("without isolation the root step is printed as copy, read and run the one script; the rest of the plan is unchanged", () => {
    const needed = planInstall(facts({ linger: false }), flags());
    if (needed.status !== "root-step-needed") throw new Error("expected the root step");
    expect(needed.rootStep).toEqual({"argv":["bash","/srv/src/deckterm/scripts/install-root.sh","--user","svc"],"display":"sudo bash /srv/src/deckterm/scripts/install-root.sh --user svc","does":["install the distribution packages tmux curl rsync","loginctl enable-linger svc","write /etc/needrestart/conf.d/deckterm.conf (its text is inside the script)"],"missing":["lingering is off for svc (the service would stop at logout and not start at boot)"],"personLines":["sudo install -o root -g root -m 0700 /srv/src/deckterm/scripts/install-root.sh /root/deckterm-install-root.sh","sudo bash /root/deckterm-install-root.sh --user svc"]});
    expect(formatPlan(needed, facts({ linger: false })).join("\n")).toBe("DeckTerm installer: the machine is not ready yet, nothing was changed.\nThe root step has to run first, once, as root. It is needed because:\n  - lingering is off for svc (the service would stop at logout and not start at boot)\nIt does exactly this, and nothing else:\n  - install the distribution packages tmux curl rsync\n  - loginctl enable-linger svc\n  - write /etc/needrestart/conf.d/deckterm.conf (its text is inside the script)\nCopy that one script to a place only root can write, read the copy there, then run the copy:\n  sudo install -o root -g root -m 0700 /srv/src/deckterm/scripts/install-root.sh /root/deckterm-install-root.sh\n  sudo bash /root/deckterm-install-root.sh --user svc\n(To read the copy: sudo less /root/deckterm-install-root.sh. Without --isolation the script needs nothing else from the release.)\nOr, only where this account is already trusted with root, run this installer again with --sudo: it then runs these two lines itself, after showing them.");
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
    expect(planInstall(facts({ helper: HELPER_FITS }), flags({ isolation: true, sudo: true })).status).toBe("ready");
  });
});

// Review fixes C1 to C9 (slice 8).
describe("review C1: the printed root step", () => {
  test("with isolation it names the example root-owned copy, never this tree", () => {
    const plan = planInstall(facts(), flags({ isolation: true }));
    if (plan.status !== "root-step-needed") throw new Error("expected the root step");
    expect(plan.rootStep.argv).toEqual(["bash", "/usr/local/src/deckterm/scripts/install-root.sh", "--user", "svc", "--isolation"]);
    expect(plan.rootStep.display).toBe("sudo bash /usr/local/src/deckterm/scripts/install-root.sh --user svc --isolation");
    const text = formatPlan(plan, facts()).join("\n");
    expect(text).toContain("  sudo bash /usr/local/src/deckterm/scripts/install-root.sh --user svc --isolation");
    expect(text).not.toContain("/srv/src/deckterm");
  });

  test("without isolation the --sudo line says to use it only where this account is trusted with root", () => {
    const plan = planInstall(facts({ linger: false }), flags());
    const sudoLine = formatPlan(plan, facts({ linger: false })).find((l) => l.includes("--sudo"))!;
    expect(sudoLine).toContain("only where this account is already trusted with root");
  });
});

describe("review C3: folders the installer uses", () => {
  type Folder = InstallFacts["folders"][number];
  const folder = (path: string, over: Partial<Folder> = {}): Folder => ({
    path,
    role: "deployRoot",
    kind: "folder",
    uid: 1001,
    gid: 1001,
    mode: 0o700,
    readable: true,
    ...over,
  });

  test("an existing folder that is a link, someone else's, writable by group or others, or unreadable is refused by name", () => {
    const plan = planInstall(
      facts({
        folders: [
          folder(HOME + "/apps/deckterm", { kind: "link" }),
          folder(HOME + "/apps/deckterm/shared", { role: "shared", uid: 0 }),
          folder(HOME + "/.config/systemd/user", { role: "unitDir", mode: 0o777 }),
          folder(HOME + "/.deckterm", { role: "state", readable: false }),
        ],
      }),
      flags(),
    );
    const lines = refusals(plan);
    expect(lines.some((r) => r.includes("~/apps/deckterm is a link"))).toBe(true);
    expect(lines.some((r) => r.includes("~/apps/deckterm/shared is not owned by this account"))).toBe(true);
    expect(lines.some((r) => r.includes("~/.config/systemd/user can be written by others"))).toBe(true);
    // The state folder is a value of the settings file, so it is not printed.
    expect(lines.some((r) => r.startsWith("the state folder cannot be read"))).toBe(true);
    expect(lines.some((r) => r.includes("~/.deckterm"))).toBe(false);
  });

  test("folders that are missing, or this account's own with a private mode, are fine", () => {
    const plan = planInstall(facts({ folders: [folder(HOME + "/apps/deckterm"), folder(HOME + "/.config/systemd/user", { role: "unitDir", mode: 0o755 }), folder(HOME + "/x", { role: "state", kind: "missing", uid: null, mode: null })] }), flags());
    expect(plan.status).toBe("ready");
  });

  test("C3 adjusted: the unit folder may be group-writable only by the account's own primary group", () => {
    const unitDir = (over: Partial<Folder>) => facts({ folders: [folder(HOME + "/.config/systemd/user", { role: "unitDir", ...over })] });
    expect(planInstall(unitDir({ mode: 0o775, gid: 1001 }), flags()).status).toBe("ready");
    const otherGroup = refusals(planInstall(unitDir({ mode: 0o775, gid: 2000 }), flags()));
    expect(otherGroup.some((r) => r.includes("~/.config/systemd/user can be written by a group other than this account's own"))).toBe(true);
    const everyone = refusals(planInstall(unitDir({ mode: 0o777, gid: 1001 }), flags()));
    expect(everyone.some((r) => r.includes("~/.config/systemd/user can be written by others"))).toBe(true);
  });

  test("C3 adjusted: the state folder, ~/apps/deckterm and its shared folder keep the strict rule", () => {
    for (const [path, role] of [
      [HOME + "/apps/deckterm", "deployRoot"],
      [HOME + "/apps/deckterm/shared", "shared"],
      [HOME + "/.deckterm", "state"],
    ] as const) {
      const lines = refusals(planInstall(facts({ folders: [folder(path, { role, mode: 0o770, gid: 1001 })] }), flags()));
      expect(lines.some((r) => r.includes("can be written by group or others"))).toBe(true);
    }
  });

  test("a folder whose entries cannot be counted is a refusal, never 0", () => {
    expect(planInstall(facts({}, { releases: null }), flags()).status).toBe("refused");
    expect(planInstall(facts({}, { contracts: null }), flags()).status).toBe("refused");
    expect(planInstall(facts({ state: { path: HOME + "/.deckterm", kind: "folder", deckTermFiles: [], entries: null } }), flags()).status).toBe("refused");
  });
});

describe("review C4 to C8: uninstall", () => {
  const installed = (over: Partial<InstallFacts> = {}, existing: Partial<InstallFacts["existing"]> = {}) =>
    facts(
      {
        settings: { DECKTERM_STATE_DIR: "/srv/dk-state", PORT: "4173" },
        state: { path: "/srv/dk-state", kind: "folder", deckTermFiles: ["deckterm.db"], entries: 3 },
        realPaths: { state: "/srv/dk-state", releasesDir: HOME + "/apps/deckterm/releases", current: HOME + "/apps/deckterm/releases/r1", previous: null },
        ...over,
      },
      { installRecord: true, settingsFile: true, currentLink: true, unitFile: true, ...existing },
    );
  const uninstall = flags({ mode: "uninstall", publicOrigin: undefined, cfTeam: undefined, cfAud: undefined });
  const purge = { ...uninstall, purge: true, typedPath: "/srv/dk-state" };
  const kinds = (plan: InstallPlan) => ready(plan).steps.map((s) => s.action);

  test("C4: --purge refuses a state folder whose real path differs from its path, and the delete step re-checks it", () => {
    expect(planInstall(installed({ realPaths: { state: "/elsewhere/dk-state", releasesDir: null, current: null, previous: null } }), purge).status).toBe("refused");
    const remove = kinds(planInstall(installed(), purge)).find((a) => a.kind === "remove" && a.path === "/srv/dk-state");
    expect(remove && remove.kind === "remove" && remove.verifyState).toEqual({ settingsFile: layoutFor(HOME).settingsFile, uid: 1001 });
  });

  test("C5: backup unit files are removed only when the installer installed them", () => {
    const withFiles = { backupService: true, backupTimer: true, backupDropIn: true };
    const notOurs = kinds(planInstall(installed({}, withFiles), uninstall)).flatMap((a) => (a.kind === "remove" ? [a.path] : []));
    expect(notOurs.some((p) => p.includes("deckterm-backup"))).toBe(false);
    const ours = kinds(planInstall(installed({ record: { valid: true, backupInstalled: true } }, withFiles), uninstall)).flatMap((a) => (a.kind === "remove" && a.what === "file" ? [a.path] : []));
    expect(ours.filter((p) => p.includes("deckterm-backup")).length).toBe(3);
  });

  test("C5: a record the installer does not understand is refused", () => {
    expect(refusals(planInstall(installed({ record: { valid: false, backupInstalled: false } }), uninstall)).some((r) => r.includes("install.json"))).toBe(true);
  });

  test("C5: install and adopt record whether the backup pair was installed", () => {
    const rec = (plan: InstallPlan) => {
      const step = ready(plan).steps.find((s) => s.action.kind === "record");
      return step && step.action.kind === "record" ? step.action.record : null;
    };
    expect(rec(planInstall(facts(), flags({ withBackup: true })))?.backupInstalled).toBe(true);
    expect(rec(planInstall(facts(), flags()))?.backupInstalled).toBe(false);
  });

  test("C6: --adopt and --uninstall refuse a state folder inside the release folders or a link's target", () => {
    const adopt = flags({ mode: "adopt", publicOrigin: undefined, cfTeam: undefined, cfAud: undefined });
    const adoptFacts = (statePath: string) =>
      facts(
        {
          settings: { PORT: "4300", DECKTERM_PUBLISH_MODE: "cloudflare-access", DECKTERM_STATE_DIR: statePath },
          state: { path: statePath, kind: "folder", deckTermFiles: ["deckterm.db"], entries: 2 },
          realPaths: { state: statePath, releasesDir: HOME + "/apps/deckterm/releases", current: "/opt/rel/r1", previous: null },
        },
        { settingsFile: true },
      );
    expect(planInstall(adoptFacts(HOME + "/apps/deckterm/releases/r1/state"), adopt).status).toBe("refused");
    expect(planInstall(adoptFacts("/opt/rel/r1/state"), adopt).status).toBe("refused");
    expect(planInstall(adoptFacts("/srv/ok-state"), adopt).status).toBe("ready");
    const inside = installed({ realPaths: { state: HOME + "/apps/deckterm/releases/r1/s", releasesDir: HOME + "/apps/deckterm/releases", current: HOME + "/apps/deckterm/releases/r1", previous: null } });
    expect(planInstall(inside, uninstall).status).toBe("refused");
  });

  test("C7: uninstall needs the account's systemd, stops strictly and checks the unit is inactive before removing anything", () => {
    expect(refusals(planInstall(installed({ userManager: false }), uninstall)).some((r) => r.includes("systemctl --user"))).toBe(true);
    const actions = kinds(planInstall(installed(), uninstall));
    const stop = actions.findIndex((a) => a.kind === "run" && a.argv.join(" ").endsWith("disable --now deckterm.service"));
    const check = actions.findIndex((a) => a.kind === "run" && a.expectInactive === "deckterm.service");
    const firstRemove = actions.findIndex((a) => a.kind === "remove");
    expect(stop).toBeGreaterThan(-1);
    expect((actions[stop] as { lenient?: boolean }).lenient).toBeFalsy();
    expect(check).toBeGreaterThan(stop);
    expect(firstRemove).toBeGreaterThan(check);
  });

  test("C7: with the backup pair, a running backup is checked before the timer is stopped", () => {
    const actions = kinds(planInstall(installed({ record: { valid: true, backupInstalled: true } }, { backupTimer: true, backupService: true }), uninstall));
    const backupCheck = actions.findIndex((a) => a.kind === "run" && a.expectInactive === "deckterm-backup.service");
    const timer = actions.findIndex((a) => a.kind === "run" && a.argv.join(" ").endsWith("disable --now deckterm-backup.timer"));
    expect(backupCheck).toBeGreaterThan(-1);
    expect(timer).toBeGreaterThan(backupCheck);
    expect((actions[timer] as { lenient?: boolean }).lenient).toBeFalsy();
  });

  test("C8: a plain uninstall leaves uninstalled.json and recommends a purge that works", () => {
    const plan = ready(planInstall(installed(), uninstall));
    const write = plan.steps.find((s) => s.action.kind === "write" && s.action.path.endsWith("/uninstalled.json"));
    expect(write).toBeDefined();
    const content = write && write.action.kind === "write" ? JSON.parse(write.action.content) : null;
    expect(Object.keys(content).sort()).toEqual(["settingsKept", "stateKept", "uninstalledAt", "unit"]);
    expect(content.unit).toBe("deckterm.service");
    expect(plan.finalLines.join("\n")).toContain("bash scripts/install.sh --uninstall --purge");
    // After that: a plain uninstall is nothing to do, a purge is a plan.
    const after = installed({ uninstalled: { valid: true } }, { installRecord: false, currentLink: false, unitFile: false, uninstalledRecord: true });
    expect(planInstall(after, uninstall).status).toBe("nothing-to-do");
    const purgePlan = ready(planInstall(after, purge));
    expect(purgePlan.steps.some((s) => s.action.kind === "remove" && s.action.path === "/srv/dk-state")).toBe(true);
    expect(planInstall(installed({ uninstalled: { valid: false } }, { installRecord: false, uninstalledRecord: true }), purge).status).toBe("refused");
  });

  test("C8: a new install and --adopt remove a leftover uninstalled.json when they succeed", () => {
    const leftover = layoutFor(HOME).sharedDir + "/uninstalled.json";
    const plan = ready(planInstall(facts({ uninstalled: { valid: true } }, { uninstalledRecord: true }), flags()));
    const last = plan.steps.findIndex((s) => s.action.kind === "remove" && s.action.path === leftover);
    expect(last).toBeGreaterThan(plan.steps.findIndex((s) => s.action.kind === "record"));
  });
});

// Hardening slice H1 (after the second review of installer slice 8). Each
// test failed before the change. The namespace import keeps the earlier
// named imports above as they were.
describe("hardening slice H1", () => {
  type Folder = InstallFacts["folders"][number];
  const unitFolder = (path: string, over: Partial<Folder> = {}): Folder => ({
    path,
    role: "unitDir",
    kind: "folder",
    uid: 1001,
    gid: 1001,
    mode: 0o775,
    readable: true,
    ...over,
  });

  test("C3: groupIsPrivate reads the local group and account files", () => {
    const passwd = "root:x:0:0:root:/root:/bin/bash\nsvc:x:1001:1001::/srv/home/svc:/bin/bash\n";
    expect(H1.groupIsPrivate(1001, "svc", "svc:x:1001:\n", passwd)).toBe(true);
    expect(H1.groupIsPrivate(1001, "svc", "svc:x:1001:svc\n", passwd)).toBe(true);
    // Another member, in this line or in a second line with the same number.
    expect(H1.groupIsPrivate(1001, "svc", "svc:x:1001:svc,bob\n", passwd)).toBe(false);
    expect(H1.groupIsPrivate(1001, "svc", "svc:x:1001:\nstaff2:x:1001:bob\n", passwd)).toBe(false);
    // Another account has it as its primary group.
    expect(H1.groupIsPrivate(1001, "svc", "svc:x:1001:\n", passwd + "bob:x:1002:1001::/home/bob:/bin/sh\n")).toBe(false);
    // Not listed locally (a directory service's group), or the account itself is not.
    expect(H1.groupIsPrivate(1001, "svc", "users:x:100:\n", passwd)).toBe(false);
    expect(H1.groupIsPrivate(1001, "svc", "svc:x:1001:\n", "root:x:0:0:root:/root:/bin/bash\n")).toBe(false);
  });

  test("C3: the unit folder and the folders above it may be group-writable only when the primary group is private", () => {
    for (const path of [HOME + "/.config/systemd/user", HOME + "/.config", HOME + "/.config/systemd"]) {
      const shared = refusals(planInstall(facts({ primaryGroupPrivate: false, folders: [unitFolder(path)] }), flags()));
      const name = path.replace(HOME, "~");
      expect(shared.some((r) => r.startsWith(name + " can be written by this account's primary group, but that group is not private") && r.includes("chmod g-w"))).toBe(true);
      expect(planInstall(facts({ primaryGroupPrivate: true, folders: [unitFolder(path)] }), flags()).status).toBe("ready");
    }
  });

  test("C4: a folder above what the installer writes that another account can change is refused, and the rule goes into the plan", () => {
    const line = "the state folder lies under /srv/open, which can be written by other accounts: another account could swap a folder in that path";
    const plan = planInstall(facts({ ancestorProblems: [line] }), flags());
    expect(refusals(plan)).toContain(line);
    const guard = { uid: 1001, privateGid: 1001, trusted: [] };
    expect(ready(planInstall(facts({ ancestorProblems: [], ancestorGuard: guard }), flags())).guard).toEqual(guard);
    const uninstall = flags({ mode: "uninstall", publicOrigin: undefined, cfTeam: undefined, cfAud: undefined });
    const installed = facts({ ancestorProblems: [line] }, { installRecord: true, settingsFile: true, currentLink: true, unitFile: true });
    expect(refusals(planInstall(installed, uninstall))).toContain(line);
  });

  describe("uninstall", () => {
    const layout = layoutFor(HOME);
    const file = (path: string) => ({ path, size: 10, sha256: "a".repeat(64) });
    const installed = (over: Partial<InstallFacts> = {}, existing: Partial<InstallFacts["existing"]> = {}) =>
      facts(
        {
          settings: { DECKTERM_STATE_DIR: "/srv/dk-state", PORT: "4173" },
          state: { path: "/srv/dk-state", kind: "folder", deckTermFiles: ["deckterm.db"], entries: 3 },
          realPaths: { state: "/srv/dk-state", releasesDir: layout.releasesDir, current: layout.releasesDir + "/r1", previous: null },
          ...over,
        },
        { installRecord: true, settingsFile: true, currentLink: true, unitFile: true, ...existing },
      );
    const uninstall = flags({ mode: "uninstall", publicOrigin: undefined, cfTeam: undefined, cfAud: undefined });
    const withBackup = { backupService: true, backupTimer: true, backupDropIn: true };

    test("C5: install.json records the files the installer created; a record without that list is still read", () => {
      const base = { version: "1.0.0", port: 4173, candidatePort: 4273, unit: UNIT_NAME, publishMode: "cloudflare-access", tmuxPath: "/usr/bin/tmux", installedAt: "2026-12-12T00:00:00.000Z", backupInstalled: true };
      expect(INSTALL_RECORD_KEYS).toContain("createdFiles");
      expect(H1.validInstallRecord({ ...base, createdFiles: [file(layout.backupTimer)] })).toBe(true);
      expect(H1.validInstallRecord(base)).toBe(true);
      expect(H1.validInstallRecord({ ...base, createdFiles: [{ path: "relative", size: 1, sha256: "a".repeat(64) }] })).toBe(false);
      expect(H1.validInstallRecord({ ...base, createdFiles: [{ ...file(layout.backupTimer), extra: 1 }] })).toBe(false);
      expect(H1.validInstallRecord({ ...base, createdFiles: "x" })).toBe(false);
    });

    test("C5: each backup file is removed only as the file install.json lists; with no list, none is", () => {
      const listed = [file(layout.backupService), file(layout.backupTimer)];
      const plan = ready(planInstall(installed({ record: { valid: true, backupInstalled: true, createdFiles: listed } }, withBackup), uninstall));
      const removes = plan.steps.flatMap((s) => (s.action.kind === "remove" && s.action.path.includes("deckterm-backup") && s.action.what === "file" ? [s.action] : []));
      expect(removes.map((a) => [a.path, a.created?.recorded ?? null])).toEqual([
        [layout.backupService, listed[0]],
        [layout.backupTimer, listed[1]],
        [layout.backupDropIn, null],
      ]);
      const older = ready(planInstall(installed({ record: { valid: true, backupInstalled: true, createdFiles: null } }, withBackup), uninstall));
      for (const step of older.steps) {
        if (step.action.kind === "remove" && step.action.path.includes("deckterm-backup") && step.action.what === "file") {
          expect(step.action.created).toEqual({ recorded: null });
        }
      }
    });

    test("C6: the database file or the settings file linked into the release folders, or a real path that cannot be read, is refused", () => {
      const rp = (more: Partial<InstallFacts["realPaths"]>) => ({ state: "/srv/dk-state", releasesDir: layout.releasesDir, current: "/opt/rel/r1", previous: null, ...more });
      const db = refusals(planInstall(installed({ realPaths: rp({ database: layout.releasesDir + "/r0/deckterm.db" }) }), uninstall));
      expect(db.some((r) => r.startsWith("the database file (deckterm.db in the state folder) is a link to a file inside the release folders"))).toBe(true);
      const settings = refusals(planInstall(installed({ realPaths: rp({ settings: "/opt/rel/r1/.env" }) }), uninstall));
      expect(settings.some((r) => r.startsWith("the settings file ~/apps/deckterm/shared/.env is a link to a file inside the release folders"))).toBe(true);
      const unresolved = refusals(planInstall(installed({ realPaths: rp({ unresolved: [{ what: "the state folder", code: "EACCES" }] }) }), uninstall));
      expect(unresolved.some((r) => r.startsWith("the real path of the state folder cannot be read (EACCES)"))).toBe(true);
      const adopt = flags({ mode: "adopt", publicOrigin: undefined, cfTeam: undefined, cfAud: undefined });
      const adoptFacts = facts(
        {
          settings: { PORT: "4300", DECKTERM_PUBLISH_MODE: "cloudflare-access", DECKTERM_STATE_DIR: "/srv/ok-state" },
          state: { path: "/srv/ok-state", kind: "folder", deckTermFiles: ["deckterm.db"], entries: 2 },
          realPaths: rp({ state: "/srv/ok-state", database: "/opt/rel/r1/deckterm.db" }),
        },
        { settingsFile: true },
      );
      expect(refusals(planInstall(adoptFacts, adopt)).some((r) => r.startsWith("the database file"))).toBe(true);
    });

    test("C7: once the timer is stopped, a running backup is waited for (bounded) before the service is stopped or anything removed", () => {
      const actions = ready(planInstall(installed({ record: { valid: true, backupInstalled: true } }, { backupTimer: true, backupService: true }), uninstall)).steps.map((s) => s.action);
      const timer = actions.findIndex((a) => a.kind === "run" && a.argv.join(" ").endsWith("disable --now deckterm-backup.timer"));
      const wait = actions.findIndex((a, i) => i > timer && a.kind === "run" && a.expectInactive === "deckterm-backup.service");
      const stopService = actions.findIndex((a) => a.kind === "run" && a.argv.join(" ").endsWith("disable --now deckterm.service"));
      const firstRemove = actions.findIndex((a) => a.kind === "remove");
      expect(timer).toBeGreaterThan(-1);
      expect(wait).toBeGreaterThan(timer);
      expect((actions[wait] as { waitMs?: number }).waitMs).toBe(60_000);
      expect(stopService).toBeGreaterThan(wait);
      expect(firstRemove).toBeGreaterThan(wait);
    });
  });
});

// Independent review of hardening slice H1, F2: the plan's side.
describe("independent review F2: unsafe release files in the plan", () => {
  test("an unsafe root script is a refusal and no root step is offered; with --isolation (a root-owned copy runs) it does not apply", () => {
    const f = facts({ linger: false, sourceProblems: { "scripts/install-root.sh": "ROOT SCRIPT UNSAFE" } });
    const plan = planInstall(f, flags());
    expect(plan.status).toBe("refused");
    expect(refusals(plan)).toContain("ROOT SCRIPT UNSAFE");
    expect(plan.status === "refused" && plan.rootStep).toBeNull();
    expect(formatPlan(plan, f).join("\n")).not.toContain("sudo bash");
    expect(planInstall({ ...f, linger: false }, flags({ isolation: true })).status).toBe("root-step-needed");
  });

  test("an unsafe unit source is refused for an install, the backup pair only with --with-backup, and for --adopt only when it copies the unit", () => {
    const unit = facts({ sourceProblems: { "deploy/systemd/deckterm.service": "UNIT UNSAFE" } });
    expect(refusals(planInstall(unit, flags()))).toContain("UNIT UNSAFE");
    const timer = facts({ sourceProblems: { "deploy/systemd/deckterm-backup.timer": "TIMER UNSAFE" } });
    expect(planInstall(timer, flags()).status).toBe("ready");
    expect(refusals(planInstall(timer, flags({ withBackup: true })))).toContain("TIMER UNSAFE");
    const adopt = flags({ mode: "adopt", publicOrigin: undefined, cfTeam: undefined, cfAud: undefined });
    const adoptFacts = (existing: Partial<InstallFacts["existing"]>) =>
      facts(
        {
          settings: { PORT: "4300", DECKTERM_PUBLISH_MODE: "cloudflare-access", DECKTERM_STATE_DIR: "/srv/state" },
          state: { path: "/srv/state", kind: "folder", deckTermFiles: ["deckterm.db"], entries: 2 },
          sourceProblems: { "deploy/systemd/deckterm.service": "UNIT UNSAFE" },
        },
        { settingsFile: true, ...existing },
      );
    expect(refusals(planInstall(adoptFacts({}), adopt))).toContain("UNIT UNSAFE");
    expect(planInstall(adoptFacts({ unitFile: true }), adopt).status).toBe("ready");
  });
});

// Round 3, R2: the plan's side of the whole-release check.
describe("round 3, R2: a release another account could change, in the plan", () => {
  const tree = (path: string) => ({
    count: 7,
    problems: [{ path, why: "can be written by other accounts", fix: "chmod o-w " + path }],
    fixAll: "chmod -R o-w /srv/src/deckterm",
  });

  test("an install is refused with the named entries and one line for the whole release; an uninstall is not", () => {
    const plan = planInstall(facts({ releaseTree: tree("/srv/src/deckterm/web/app.js") }), flags());
    const lines = refusals(plan);
    expect(lines.some((r) => r.startsWith("the release you install from is not safe: /srv/src/deckterm/web/app.js can be written by other accounts") && r.includes("Fix: chmod o-w /srv/src/deckterm/web/app.js"))).toBe(true);
    expect(lines).toContain("the release you install from has 7 files, folders or links that another account could change (the first 1 are listed above); to fix the usual case for the whole release at once: chmod -R o-w /srv/src/deckterm; nothing was changed");
    const uninstall = flags({ mode: "uninstall", publicOrigin: undefined, cfTeam: undefined, cfAud: undefined });
    const installed = facts({ releaseTree: tree("/srv/src/deckterm/web/app.js") }, { installRecord: true, settingsFile: true, currentLink: true, unitFile: true });
    expect(refusals(planInstall(installed, uninstall)).some((r) => r.includes("/web/app.js"))).toBe(false);
  });

  test("--adopt is refused only when it copies a release (no current link yet)", () => {
    const adopt = flags({ mode: "adopt", publicOrigin: undefined, cfTeam: undefined, cfAud: undefined });
    const adoptFacts = (existing: Partial<InstallFacts["existing"]>) =>
      facts(
        {
          settings: { PORT: "4300", DECKTERM_PUBLISH_MODE: "cloudflare-access", DECKTERM_STATE_DIR: "/srv/state" },
          state: { path: "/srv/state", kind: "folder", deckTermFiles: ["deckterm.db"], entries: 2 },
          releaseTree: tree("/srv/src/deckterm/web/app.js"),
        },
        { settingsFile: true, ...existing },
      );
    expect(refusals(planInstall(adoptFacts({}), adopt)).some((r) => r.includes("/web/app.js"))).toBe(true);
    expect(planInstall(adoptFacts({ currentLink: true }), adopt).status).toBe("ready");
  });

  test("a path the root-script check already names is not named twice", () => {
    const script = "/srv/src/deckterm/scripts/install-root.sh";
    const line = "the release you install from is not safe: " + script + " can be written by other accounts, and scripts/install-root.sh is in it";
    const one = { count: 1, problems: [{ path: script, why: "can be written by other accounts", fix: "chmod o-w " + script }], fixAll: "chmod -R o-w /srv/src/deckterm" };
    const lines = refusals(planInstall(facts({ linger: false, sourceProblems: { "scripts/install-root.sh": line }, releaseTree: one }), flags()));
    expect(lines.filter((r) => r.includes(script))).toEqual([line]);
    expect(lines.some((r) => r.startsWith("the release you install from has"))).toBe(false);
  });
});

// Installer slice 15 (docs/plans/2026-12-12-first-run-and-installer.md): the
// company sign-in profile. One command, with the values the company's Entra
// administrator hands over, installs DeckTerm with company sign-in on
// (docs/plans/2026-12-12-company-sign-in-oidc-design.md, sections 7 to 9).
describe("company sign-in profile (installer slice 15)", () => {
  const TENANT = "3f2b1c4d-5e6f-4a7b-8c9d-0e1f2a3b4c5d";
  const CLIENT = "9a8b7c6d-5e4f-4321-8fed-cba987654321";
  const KEY = HOME + "/.config/deckterm/deckterm-oidc-key.pem";
  const CERT = HOME + "/.config/deckterm/deckterm-oidc-cert.pem";
  const checked = { companySignIn: { problems: [] } } as Partial<InstallFacts>;
  const entra = (over: Partial<InstallFlags> = {}): InstallFlags =>
    flags({ cfTeam: undefined, cfAud: undefined, entraTenant: TENANT, entraClientId: CLIENT, entraKeyFile: KEY, entraCertFile: CERT, ...over } as Partial<InstallFlags>);

  test("one command writes the company sign-in settings: nginx behind the proxy, the Entra issuer of the tenant, the callback of the public origin, and the file paths only", () => {
    const plan = planInstall(facts(checked), entra());
    const values = settingsOf(plan);
    expect(values).toMatchObject({
      HOST: "127.0.0.1",
      DECKTERM_PUBLISH_MODE: "nginx",
      TRUSTED_ORIGINS: ORIGIN,
      CF_ACCESS_REQUIRED: "0",
      DECKTERM_OIDC_REQUIRED: "1",
      DECKTERM_OIDC_TENANT_ID: TENANT,
      DECKTERM_OIDC_CLIENT_ID: CLIENT,
      DECKTERM_OIDC_ISSUER: "https://login.microsoftonline.com/" + TENANT + "/v2.0",
      DECKTERM_OIDC_REDIRECT_URI: ORIGIN + "/auth/callback",
      DECKTERM_OIDC_CLIENT_KEY_FILE: KEY,
      DECKTERM_OIDC_CLIENT_CERT_FILE: CERT,
    });
    for (const name of ["CF_ACCESS_TEAM_NAME", "CF_ACCESS_AUD", "DECKTERM_BOOTSTRAP_ADMIN_EMAIL", "DECKTERM_OIDC_DEV_ALLOW_HTTP", "DECKTERM_RUNTIME_ENV"]) {
      expect(Object.hasOwn(values, name)).toBe(false);
    }
    // The start-up check (backend/startup-config.ts) takes these values as they are.
    const errors = validateStartupConfig(values, { host: values.HOST!, port: Number(values.PORT) }).filter((p) => p.level === "error");
    expect(errors).toEqual([]);
  });

  test("incomplete input is refused before anything, each missing value named with where the administrator gets it", () => {
    const plan = planInstall(facts(checked), entra({ entraClientId: undefined, entraKeyFile: undefined, entraCertFile: undefined } as Partial<InstallFlags>));
    expect(plan.status).toBe("refused");
    const lines = refusals(plan);
    expect(lines.some((r) => r.startsWith("--entra-client-id is required") && r.includes("Application (client) ID"))).toBe(true);
    expect(lines.some((r) => r.startsWith("--entra-key-file is required") && r.includes("openssl"))).toBe(true);
    expect(lines.some((r) => r.startsWith("--entra-cert-file is required") && r.includes("upload"))).toBe(true);
    const noTenant = refusals(planInstall(facts(checked), entra({ entraTenant: undefined } as Partial<InstallFlags>)));
    expect(noTenant.some((r) => r.startsWith("--entra-tenant is required") && r.includes("Directory (tenant) ID"))).toBe(true);
    expect(refusals(planInstall(facts(checked), entra({ publicOrigin: undefined }))).some((r) => r.startsWith("--public-origin is required"))).toBe(true);
  });

  test("a tenant or client ID that is not a lower-case GUID, a multi-tenant name or an example GUID is refused", () => {
    for (const bad of ["common", "organizations", TENANT.toUpperCase(), "not-a-guid", "00000000-0000-0000-0000-000000000000", "11111111-1111-1111-1111-111111111111"]) {
      expect([bad, refusals(planInstall(facts(checked), entra({ entraTenant: bad } as Partial<InstallFlags>))).some((r) => r.startsWith("--entra-tenant"))]).toEqual([bad, true]);
      expect([bad, refusals(planInstall(facts(checked), entra({ entraClientId: bad } as Partial<InstallFlags>))).some((r) => r.startsWith("--entra-client-id"))]).toEqual([bad, true]);
    }
  });

  test("the key and certificate are taken only as absolute paths; a pasted key is refused and never echoed", () => {
    // Built from parts, so this file holds no literal key header.
    const dashes = "-".repeat(5);
    const body = ["MIIEvg", "IBADAN", "Bgkqhk"].join("");
    const pasted = dashes + "BEGIN PRIVATE " + "KEY" + dashes + " " + body + " " + dashes + "END PRIVATE " + "KEY" + dashes;
    const plan = planInstall(facts(checked), entra({ entraKeyFile: pasted } as Partial<InstallFlags>));
    expect(plan.status).toBe("refused");
    expect(refusals(plan).some((r) => r.startsWith("--entra-key-file"))).toBe(true);
    expect(printed(plan, facts(checked))).not.toContain(body);
    expect(printed(plan, facts(checked))).not.toContain("BEGIN PRIVATE");
    for (const bad of ["deckterm-oidc-key.pem", "~/.config/deckterm/key.pem", "/srv/a b/key.pem", "/srv/../etc/key.pem"]) {
      expect([bad, refusals(planInstall(facts(checked), entra({ entraKeyFile: bad } as Partial<InstallFlags>))).some((r) => r.startsWith("--entra-key-file"))]).toEqual([bad, true]);
    }
    expect(refusals(planInstall(facts(checked), entra({ entraCertFile: KEY } as Partial<InstallFlags>))).some((r) => r.includes("two different files"))).toBe(true);
  });

  test("a key or certificate inside the release, the deploy folder or the state folder is refused (the driver copies the release; --uninstall deletes releases)", () => {
    for (const path of ["/srv/src/deckterm/key.pem", HOME + "/apps/deckterm/shared/key.pem", HOME + "/.deckterm/key.pem"]) {
      const lines = refusals(planInstall(facts(checked), entra({ entraKeyFile: path } as Partial<InstallFlags>)));
      expect([path, lines.some((r) => r.startsWith("--entra-key-file") && r.includes("outside"))]).toEqual([path, true]);
      const cert = refusals(planInstall(facts(checked), entra({ entraCertFile: path } as Partial<InstallFlags>)));
      expect([path, cert.some((r) => r.startsWith("--entra-cert-file") && r.includes("outside"))]).toEqual([path, true]);
    }
  });

  test("DeckTerm's own sign-in check runs on the values before anything changes: each error is a refusal named by its option, a warning is not", () => {
    const problems = [
      { level: "error" as const, key: "DECKTERM_OIDC_CLIENT_KEY_FILE", problem: "The private key file " + KEY + " (DECKTERM_OIDC_CLIENT_KEY_FILE) is not owned by the account DeckTerm runs as.", fix: "Make the service account the owner of " + KEY + " (chown)." },
      { level: "error" as const, key: "DECKTERM_OIDC_CLIENT_CERT_FILE", problem: "The certificate file " + CERT + " (DECKTERM_OIDC_CLIENT_CERT_FILE) does not exist.", fix: "Put the certificate there." },
      { level: "warning" as const, key: "DECKTERM_OIDC_DEV_ALLOW_HTTP", problem: "a warning", fix: "none" },
    ];
    const plan = planInstall(facts({ companySignIn: { problems } } as Partial<InstallFacts>), entra());
    expect(plan.status).toBe("refused");
    const lines = refusals(plan);
    expect(lines.some((r) => r.startsWith("--entra-key-file: ") && r.includes("not owned by the account DeckTerm runs as") && r.includes("Fix: Make the service account the owner"))).toBe(true);
    expect(lines.some((r) => r.startsWith("--entra-cert-file: ") && r.includes("does not exist"))).toBe(true);
    expect(lines.some((r) => r.includes("a warning"))).toBe(false);
    // Facts without the check (it never ran) are never taken as passed.
    expect(planInstall(facts(), entra()).status).toBe("refused");
  });

  test("the profile refuses the Cloudflare Access flags, the other publish modes, --owner-email and --single-tenant", () => {
    const refusedWith = (over: Partial<InstallFlags>) => refusals(planInstall(facts(checked), entra(over)));
    expect(refusedWith({ cfTeam: TEAM }).some((r) => r.includes("company sign-in") && r.includes("--cf-team"))).toBe(true);
    expect(refusedWith({ cfAud: AUD }).some((r) => r.includes("--cf-aud"))).toBe(true);
    for (const mode of ["cloudflare-access", "cloudflare", "cloudflare-tunnel", "local", "direct"]) {
      expect([mode, refusedWith({ publishMode: mode }).some((r) => r.includes("company sign-in"))]).toEqual([mode, true]);
    }
    expect(planInstall(facts(checked), entra({ publishMode: "nginx" })).status).toBe("ready");
    expect(refusedWith({ ownerEmail: "first.owner@acme.test" }).some((r) => r.startsWith("--owner-email") && r.includes("setup token"))).toBe(true);
    expect(refusedWith({ singleTenant: true }).some((r) => r.startsWith("--single-tenant"))).toBe(true);
    // Without the profile nginx still signs nobody in and stays refused.
    expect(planInstall(facts(), flags({ cfTeam: undefined, cfAud: undefined, publishMode: "nginx" })).status).toBe("refused");
  });

  test("a second run on an installed host is nothing to do", () => {
    const installed = facts(checked, { installRecord: true, settingsFile: true, currentLink: true, unitFile: true });
    expect(planInstall(installed, entra()).status).toBe("nothing-to-do");
  });

  test("--uninstall and --adopt take no sign-in option", () => {
    for (const mode of ["uninstall", "adopt"] as const) {
      const plan = planInstall(
        facts(checked, { installRecord: true, settingsFile: true, currentLink: true, unitFile: true }),
        flags({ mode, publicOrigin: undefined, cfTeam: undefined, cfAud: undefined, entraTenant: TENANT } as Partial<InstallFlags>),
      );
      expect([mode, refusals(plan).some((r) => r.includes("--entra-tenant"))]).toEqual([mode, true]);
    }
  });

  test("install.json records publish mode nginx and none of the sign-in values", () => {
    const plan = ready(planInstall(facts(checked), entra()));
    const record = plan.steps.find((s) => s.action.kind === "record")!.action as Extract<Action, { kind: "record" }>;
    expect(record.record.publishMode).toBe("nginx");
    const text = JSON.stringify(record.record);
    for (const value of [TENANT, CLIENT, KEY, CERT]) expect(text).not.toContain(value);
  });

  test("the last lines say what comes next: the proxy, the two redirect addresses, the company sign-in, the setup token command; never a token, an ID or a file path", () => {
    const f = facts(checked);
    const plan = planInstall(f, entra());
    const text = printed(plan, f);
    expect(text).toContain("company sign-in");
    expect(text).toContain(ORIGIN + "/auth/callback");
    expect(text).toContain(ORIGIN + "/auth/signed-out");
    expect(text).toContain("reverse proxy");
    expect(text).toContain("in a terminal on this server:\n       " + H1.tokenCommand(layoutFor(HOME), HOME));
    expect(text).toContain("per-user isolation");
    for (const value of [TENANT, CLIENT, KEY, CERT]) expect(text).not.toContain(value);
    expect(text).not.toMatch(TOKEN_LIKE);
  });

  test("the options parse in both forms, and an option given twice is refused", () => {
    const parsed = parseArgs(["--entra-tenant=" + TENANT, "--entra-client-id", CLIENT, "--entra-key-file", KEY, "--entra-cert-file=" + CERT]) as InstallFlags & Record<string, unknown>;
    expect(parsed).toMatchObject({ entraTenant: TENANT, entraClientId: CLIENT, entraKeyFile: KEY, entraCertFile: CERT });
    expect(() => parseArgs(["--entra-tenant", TENANT, "--entra-tenant", TENANT])).toThrow();
    expect(H1.USAGE).toContain("--entra-tenant");
  });
});

// Installer slice 15, fix round 1, finding 5: --public-origin is parsed as a
// URL as well: https only, a port from 1 to 65535, and written as its
// canonical origin, so an explicit default port is refused ("leave it out").
describe("installer slice 15, fix round 1: --public-origin", () => {
  const refusedOrigin = (origin: string) => refusals(planInstall(facts(), flags({ publicOrigin: origin }))).filter((r) => r.startsWith("--public-origin"));
  test("a port above 65535, or port 0, is refused", () => {
    expect(refusedOrigin("https://deck.acme.test:99999").length).toBe(1);
    expect(refusedOrigin("https://deck.acme.test:0").length).toBe(1);
    expect(refusedOrigin("https://deck.acme.test:00443").length).toBe(1);
  });
  test("the default port written out is refused with 'leave the port out'", () => {
    const lines = refusedOrigin("https://deck.acme.test:443");
    expect(lines.length).toBe(1);
    expect(lines[0]).toContain("leave the port out");
  });
  test("a trailing slash is refused; an ordinary port is kept as written", () => {
    expect(refusedOrigin("https://deck.acme.test/").length).toBe(1);
    expect(settingsOf(planInstall(facts(), flags({ publicOrigin: "https://deck.acme.test:8443" }))).TRUSTED_ORIGINS).toBe("https://deck.acme.test:8443");
  });
});


// Guided install, round 3 (a stranger's notes N5 and N7): the Bun refusal
// names what Bun's own install script needs, and the root step with per-user
// isolation shows how to make the root-owned copy of the release, as the
// install guide's section 7 does.
describe("round 3: the stranger's notes in the plan", () => {
  test("N5: the Bun refusal says that Bun's install script needs unzip", () => {
    const lines = refusals(planInstall(facts({ bun: { path: HOME + "/.bun/bin/bun", version: null } }), flags()));
    expect(lines.some((r) => r.includes("Bun's install script needs unzip: sudo apt-get install -y unzip"))).toBe(true);
  });

  test("N7: with isolation the root step prints the commands that make the root-owned copy, before the sudo line", () => {
    // Round 4: a published release (it has the VERSION file of the release archive).
    const published = facts({ releaseId: "1.0.0-rc.9", publishedRelease: true });
    const plan = planInstall(published, flags({ isolation: true }));
    if (plan.status !== "root-step-needed") throw new Error("expected the root step");
    const lines = formatPlan(plan, published);
    const base = "https://github.com/ussi69-dotcom/deckterm/releases/download/v1.0.0-rc.9/";
    const copy = [
      "  sudo install -d -o root -g root -m 0755 /usr/local/src/deckterm",
      "  cd /usr/local/src/deckterm",
      "  sudo curl -fLO " + base + "deckterm-1.0.0-rc.9.tar.gz",
      "  sudo curl -fLO " + base + "SHA256SUMS",
      "  sudo sha256sum -c SHA256SUMS",
      "  sudo tar -xzf deckterm-1.0.0-rc.9.tar.gz --strip-components=1",
    ];
    const first = lines.indexOf(copy[0]!);
    expect(first).toBeGreaterThan(lines.findIndex((l) => l.includes(ISOLATION_ROOT_COPY)));
    expect(lines.slice(first, first + copy.length)).toEqual(copy);
    expect(first + copy.length).toBeLessThan(lines.indexOf("  sudo bash /usr/local/src/deckterm/scripts/install-root.sh --user svc --isolation"));
    // Without isolation nothing of this is printed.
    expect(formatPlan(planInstall(facts({ linger: false }), flags()), facts({ linger: false })).join("\n")).not.toContain("/usr/local/src/deckterm");
  });

  test("N7: the commands agree with the install guide's section 7, for this release's version", () => {
    const version = String(JSON.parse(readFileSync(join(repoRoot, "package.json"), "utf8")).version);
    const guide = readFileSync(join(repoRoot, "docs", "install-dedicated-server.md"), "utf8");
    const section = guide.slice(guide.indexOf("## 7. Per-user isolation"), guide.indexOf("### Before the first colleague"));
    for (const line of H1.rootOwnedCopyCommands(version, true)) expect([line, section.includes(line)]).toEqual([line, true]);
  });

  test("N7: the release address is the one scripts/upgrade.sh downloads from", () => {
    const upgrade = readFileSync(join(repoRoot, "scripts", "upgrade.sh"), "utf8");
    expect(upgrade).toContain('readonly release_repo="' + H1.RELEASE_REPOSITORY + '"');
  });
});


// Round 4: a release that is not a published one gets no download lines.
describe("round 4: the copy commands from a checkout", () => {
  test("R2: from a checkout (no VERSION file, an id with a commit in it) the root step prints no download lines: the folder, one sentence, the check and the unpack", () => {
    for (const f of [facts(), facts({ publishedRelease: false })]) {
      const plan = planInstall(f, flags({ isolation: true }));
      if (plan.status !== "root-step-needed") throw new Error("expected the root step");
      const lines = formatPlan(plan, f);
      const text = lines.join("\n");
      expect(text).not.toContain("curl -fLO");
      expect(text).not.toContain("releases/download");
      expect(text).not.toContain("without internet access");
      const first = lines.indexOf("  sudo install -d -o root -g root -m 0755 /usr/local/src/deckterm");
      expect(first).toBeGreaterThan(-1);
      expect(lines[first - 1]).toBe(H1.CHECKOUT_COPY_SENTENCE);
      expect(lines.slice(first, first + 4)).toEqual([
        "  sudo install -d -o root -g root -m 0755 /usr/local/src/deckterm",
        "  cd /usr/local/src/deckterm",
        "  sudo sha256sum -c SHA256SUMS",
        "  sudo tar -xzf deckterm-<version>.tar.gz --strip-components=1",
      ]);
      expect(first + 4).toBeLessThan(lines.indexOf("  sudo bash /usr/local/src/deckterm/scripts/install-root.sh --user svc --isolation"));
    }
    expect(H1.CHECKOUT_COPY_SENTENCE).toContain("is not a published one");
    expect(H1.CHECKOUT_COPY_SENTENCE).toContain("SHA256SUMS");
  });

  test("R2: a published release keeps the two downloads, with its version", () => {
    expect(H1.rootOwnedCopyCommands("1.0.0-rc.9", true).filter((line) => line.startsWith("sudo curl -fLO https://github.com/ussi69-dotcom/deckterm/releases/download/v1.0.0-rc.9/"))).toHaveLength(2);
    expect(H1.rootOwnedCopyCommands("1.0.0-rc.9", false).some((line) => line.includes("curl"))).toBe(false);
    expect(H1.rootOwnedCopyCommands(null, true).some((line) => line.includes("curl"))).toBe(false);
  });
});


// Round 5: the second walk's notes N2 (--sudo in a guided run) and N4 (the
// isolation root step said where to make the copy twice).
describe("round 5: the root step's wording", () => {
  const prose = (lines: string[]) => lines.filter((l) => !l.startsWith("  "));

  test("N2: a guided plan points --sudo at the printed command; a plan for typed options keeps its sentence", () => {
    const f = facts({ linger: false });
    const plan = planInstall(f, flags());
    if (plan.status !== "root-step-needed") throw new Error("expected the root step");
    const typed = formatPlan(plan, f);
    const guided = formatPlan(plan, f, true);
    expect(typed).toContain("Or, only where this account is already trusted with root, run this installer again with --sudo: it then runs these two lines itself, after showing them.");
    expect(guided).toContain(H1.GUIDE_SUDO_HINT);
    expect(guided.join("\n")).not.toContain("run this installer again with --sudo");
    expect(guided.filter((l) => l !== H1.GUIDE_SUDO_HINT)).toEqual(typed.filter((l) => !l.startsWith("Or, only where")));
  });

  test("N2: with isolation the guided plan does not mention --sudo; the plan for typed options says it cannot run the step", () => {
    const f = facts({ releaseId: "1.0.0-rc.9", publishedRelease: true });
    const plan = planInstall(f, flags({ isolation: true }));
    if (plan.status !== "root-step-needed") throw new Error("expected the root step");
    expect(formatPlan(plan, f, true).filter((l) => l.includes("--sudo"))).toEqual([]);
    expect(formatPlan(plan, f).some((l) => l.includes("--sudo cannot run this one"))).toBe(true);
  });

  test("N4: with isolation the root step says once why and where the copy is made, then the commands, then the line that runs it", () => {
    for (const f of [facts({ releaseId: "1.0.0-rc.9", publishedRelease: true }), facts()]) {
      const plan = planInstall(f, flags({ isolation: true }));
      if (plan.status !== "root-step-needed") throw new Error("expected the root step");
      for (const lines of [formatPlan(plan, f), formatPlan(plan, f, true)]) {
        const text = lines.join("\n");
        // One statement names the folder; the commands and the run line follow.
        expect(prose(lines).filter((l) => l.includes("/usr/local/src/deckterm"))).toHaveLength(1);
        expect(text).not.toContain("To make that copy");
        const statement = lines.findIndex((l) => l.includes(ISOLATION_ROOT_COPY));
        const first = lines.indexOf("  sudo install -d -o root -g root -m 0755 /usr/local/src/deckterm");
        const run = lines.indexOf("  sudo bash /usr/local/src/deckterm/scripts/install-root.sh --user svc --isolation");
        expect(statement).toBeGreaterThan(-1);
        expect(first).toBeGreaterThan(statement);
        expect(first).toBeLessThanOrEqual(statement + 2);
        expect(run).toBeGreaterThan(first);
      }
    }
  });
});

// The account's own systemd does not answer: the sentence names the way on.
describe("the account's own systemd cannot be reached", () => {
  const START = /^the account's own systemd \(systemctl --user\) cannot be reached: /;
  const only = (f: InstallFacts): string => {
    const lines = refusals(planInstall(f, flags()));
    expect(lines).toHaveLength(1);
    expect(lines[0]).toMatch(START);
    return lines[0]!;
  };

  test("lingering off, the account reached through sudo or su -: the one command for an administrator, then the same shell", () => {
    const f = facts({ userManager: false, linger: false });
    const line = only(f);
    expect(line).toContain("log in as svc itself (for example over SSH, not through su or sudo)");
    expect(line).toContain("an administrator turns lingering on (sudo loginctl enable-linger svc; the root step does the same)");
    expect(line.endsWith("a few seconds later you run this again from this shell")).toBe(true);
    expect(line).not.toContain("XDG_RUNTIME_DIR");
    // A run with typed options still prints the root step below the refusal.
    const plan = planInstall(f, flags());
    expect(plan.status === "refused" && plan.rootStep !== null).toBe(true);
    expect(formatPlan(plan, f).some((l) => l.startsWith("The root step has to run first"))).toBe(true);
  });

  test("lingering off and a shell that carries another account's runtime folder (plain su): the command, then a login shell", () => {
    const line = only(facts({ userManager: false, linger: false, xdgRuntimeDir: "/run/user/1000" }));
    expect(line).toContain("sudo loginctl enable-linger svc");
    expect(line).toContain("a login shell of the account (sudo -iu svc, or su - svc)");
    expect(line).toContain("this shell looks for it in /run/user/1000 (its XDG_RUNTIME_DIR), not in /run/user/1001");
  });

  test("lingering on: no command to turn it on; a wrong runtime folder is named, else waiting and the unit to look at", () => {
    const wrong = only(facts({ userManager: false, xdgRuntimeDir: "/run/user/1000" }));
    expect(wrong).not.toContain("enable-linger");
    expect(wrong).toContain("this shell looks for it in /run/user/1000 (its XDG_RUNTIME_DIR), not in /run/user/1001");
    expect(wrong).toContain("Run this again from a login shell of the account (sudo -iu svc, or su - svc)");
    const right = only(facts({ userManager: false }));
    expect(right).not.toContain("enable-linger");
    expect(right).toContain("wait a few seconds and run this again");
    expect(right).toContain("systemctl status user@1001.service");
  });

  test("a runtime folder that is not a plain path is not printed back, and a refused account name is in no command", () => {
    const odd = only(facts({ userManager: false, linger: false, xdgRuntimeDir: "/tmp/x\u001b[31m $(id)" }));
    expect(odd).not.toContain("\u001b");
    expect(odd).not.toContain("$(id)");
    expect(odd).toContain("this shell looks for it in another folder (its XDG_RUNTIME_DIR)");
    const lines = refusals(planInstall(facts({ userManager: false, linger: false, user: "Bad Name" }), flags()));
    const systemd = lines.filter((l) => START.test(l));
    expect(systemd).toEqual(["the account's own systemd (systemctl --user) cannot be reached: log in as the account itself (not through su or sudo)"]);
    expect(lines.join("\n")).not.toContain("enable-linger Bad");
  });

  test("the sentence is the exported one, for every case", () => {
    for (const over of [{ linger: false }, { linger: false, xdgRuntimeDir: "/run/user/7" }, { xdgRuntimeDir: "/run/user/7" }, {}]) {
      const f = facts({ userManager: false, ...over });
      expect(only(f)).toBe(H1.noUserManagerRefusal(f));
    }
  });
});

// The root helper that is not this release's copy: the installer says so on a
// new machine with --isolation, and on a server that is already installed and
// uses per-user isolation.
describe("a root helper that differs from the release's copy", () => {
  const differs = (...names: string[]) => ({ state: "differs" as const, differing: names });
  const installedParts = { installRecord: true, settingsFile: true, currentLink: true, unitFile: true };
  /** An installed server: isolation on or off in its settings file, and the
   *  helper compared with the running release 2.0.0 (and with this tree). */
  const installed = (
    isolation: boolean,
    running: NonNullable<NonNullable<InstallFacts["helper"]>["running"]>["state"] | null,
    over: { source?: NonNullable<InstallFacts["helper"]>["source"]; published?: boolean; releaseId?: string | null; f?: Partial<InstallFacts> } = {},
  ) =>
    facts(
      {
        settings: isolation ? { PORT: "4173", DECKTERM_OS_ISOLATION: "1" } : { PORT: "4173" },
        helper: {
          source: over.source ?? { state: "fits" },
          running: running ? { state: running, releaseId: over.releaseId === undefined ? "2.0.0" : over.releaseId, published: over.published ?? true } : null,
        },
        ...over.f,
      },
      installedParts,
    );
  const NOTHING_TO_DO =
    "Nothing to do: DeckTerm is already installed for svc (~/apps/deckterm/shared/install.json).\n" +
    "To change a setting, edit ~/apps/deckterm/shared/.env and run systemctl --user restart deckterm.service.\n" +
    "To remove it: bash scripts/install.sh --uninstall.";
  const printed = (f: InstallFacts, fl: InstallFlags, guided = false) => formatPlan(planInstall(f, fl), f, guided).join("\n");

  test("a new machine with --isolation: a differing helper stops the plan with the root step for isolation, by name", () => {
    const f = facts({ helper: { source: differs("deckterm-broker", "deckterm-capture"), running: null } });
    const plan = planInstall(f, flags({ isolation: true }));
    if (plan.status !== "root-step-needed") throw new Error("expected the root step, got " + plan.status);
    expect(plan.rootStep.missing).toEqual(["the root helper installed on this server differs from this release's copy (deckterm-broker, deckterm-capture); the root step replaces it with this release's copy"]);
    expect(plan.rootStep.note).toBe(ISOLATION_ROOT_COPY);
    expect(plan.installed).toBeUndefined();
    const text = formatPlan(plan, f).join("\n");
    expect(text).toStartWith("DeckTerm installer: the machine is not ready yet, nothing was changed.\nThe root step has to run first, once, as root. It is needed because:\n  - the root helper installed on this server differs from this release's copy (deckterm-broker, deckterm-capture); the root step replaces it with this release's copy\n");
    expect(text).toContain("  sudo bash /usr/local/src/deckterm/scripts/install-root.sh --user svc --isolation");
    // A missing helper keeps its sentence; a helper that fits needs no root step.
    const missing = planInstall(facts(), flags({ isolation: true }));
    expect(missing.status === "root-step-needed" && missing.rootStep.missing).toEqual(["the launch broker for per-user isolation is not installed"]);
    expect(planInstall(facts({ helper: HELPER_FITS }), flags({ isolation: true })).status).toBe("ready");
    // Without --isolation nothing uses the helper: the plan does not look at it.
    expect(planInstall(f, flags()).status).toBe("ready");
  });

  test("installed, with isolation on and a helper that differs from the running release's copy: what is left, and the root step for that release", () => {
    const f = installed(true, differs("deckterm-broker", "deckterm-capture"));
    const plan = planInstall(f, flags());
    if (plan.status !== "root-step-needed") throw new Error("expected the root step, got " + plan.status);
    expect(plan.rootStep.argv).toEqual(["bash", "/usr/local/src/deckterm/scripts/install-root.sh", "--user", "svc", "--isolation"]);
    expect(printed(f, flags())).toBe(
      [
        "DeckTerm is already installed for svc (~/apps/deckterm/shared/install.json); nothing was changed. This install uses per-user isolation (DECKTERM_OS_ISOLATION in ~/apps/deckterm/shared/.env), and the root helper installed on this server differs from the copy in the running release 2.0.0 (deckterm-broker, deckterm-capture) and is no kept release's copy.",
        "If a newer release's root helper was installed on this server before upgrading to that release (the safe order of docs/install-dedicated-server.md, section 7), nothing is needed. Otherwise (the usual case) run the root step below. DeckTerm's own check reports the same difference in the Setup panel's doctor and in its log.",
        "The root step, when it is needed (see above), runs once, as root. What it would fix:",
        "  - the root helper installed on this server differs from the copy in the running release 2.0.0 (deckterm-broker, deckterm-capture) and is no kept release's copy",
        "It does exactly this, and nothing else:",
        "  - install the distribution packages tmux curl rsync",
        "  - loginctl enable-linger svc",
        "  - write /etc/needrestart/conf.d/deckterm.conf (its text is inside the script)",
        "  - run scripts/broker/install-broker.sh --service-user svc (per-user isolation)",
        "Before you run it: " + ISOLATION_ROOT_COPY + ". The commands, for an administrator:",
        "  sudo install -d -o root -g root -m 0755 /usr/local/src/deckterm",
        "  cd /usr/local/src/deckterm",
        "  sudo curl -fLO https://github.com/ussi69-dotcom/deckterm/releases/download/v2.0.0/deckterm-2.0.0.tar.gz",
        "  sudo curl -fLO https://github.com/ussi69-dotcom/deckterm/releases/download/v2.0.0/SHA256SUMS",
        "  sudo sha256sum -c SHA256SUMS",
        "  sudo tar -xzf deckterm-2.0.0.tar.gz --strip-components=1",
        "(On a server without internet access, or for a release that is not published on GitHub, copy the release archive and its SHA256SUMS file into that folder as root instead of the two downloads.)",
        "Read the script first, then run:",
        "  sudo bash /usr/local/src/deckterm/scripts/install-root.sh --user svc --isolation",
        "(from that root-owned copy; --sudo cannot run this one, because only a person can make the copy).",
        'After it has run, restart DeckTerm as this account (systemctl --user restart deckterm.service; people\'s terminals stay), because DeckTerm reads the root helper when it starts. Then this command says "Nothing to do" again.',
      ].join("\n"),
    );
    // With --isolation on the command line it is the same answer.
    expect(printed(f, flags({ isolation: true }))).toBe(printed(f, flags()));
  });

  test("installed: the four combinations of isolation on or off and a helper that fits or differs", () => {
    const answers = [true, false].flatMap((isolation) =>
      [{ state: "fits" as const }, differs("deckterm-fs-helper")].map((helper) => {
        const plan = planInstall(installed(isolation, helper), flags());
        return [isolation ? "isolation" : "no isolation", helper.state, plan.status];
      }),
    );
    expect(answers).toEqual([
      ["isolation", "fits", "nothing-to-do"],
      ["isolation", "differs", "root-step-needed"],
      ["no isolation", "fits", "nothing-to-do"],
      ["no isolation", "differs", "nothing-to-do"],
    ]);
    // Where nothing is left, the answer is byte for byte the one from before.
    expect(printed(installed(true, { state: "fits" }), flags())).toBe(NOTHING_TO_DO);
    expect(printed(installed(false, { state: "fits" }), flags())).toBe(NOTHING_TO_DO);
    expect(printed(installed(false, differs("deckterm-fs-helper")), flags())).toBe(NOTHING_TO_DO);
    // --isolation on the command line of a server that does not use it: the
    // way to add it ("per-user isolation added later" below).
    expect(planInstall(installed(false, differs("deckterm-fs-helper")), flags({ isolation: true })).status).toBe("root-step-needed");
    expect(planInstall(installed(false, { state: "missing" }), flags({ isolation: true })).status).toBe("root-step-needed");
  });

  test("installed with isolation on: a missing helper, a checkout as the running release, and no running release to compare with", () => {
    const missing = planInstall(installed(true, { state: "missing" }), flags());
    expect(missing.status === "root-step-needed" && missing.rootStep.missing).toEqual(["the launch broker for per-user isolation is not installed"]);
    expect(formatPlan(missing, installed(true, { state: "missing" })).join("\n")).toContain(
      "One thing is left for an administrator: this install uses per-user isolation (DECKTERM_OS_ISOLATION in ~/apps/deckterm/shared/.env), and its root helper is not installed on this server: run the root step below, which installs it from the running release 2.0.0.",
    );
    // Machine reasons the root step also fixes come first, as on a new machine.
    const noLinger = planInstall(installed(true, differs("deckterm-broker"), { f: { linger: false } }), flags());
    expect(noLinger.status === "root-step-needed" && noLinger.rootStep.missing).toEqual([
      "lingering is off for svc (the service would stop at logout and not start at boot)",
      "the root helper installed on this server differs from the copy in the running release 2.0.0 (deckterm-broker) and is no kept release's copy",
    ]);
    const checkout = installed(true, differs("deckterm-broker"), { releaseId: "1.0.0-abcdef123456", published: false });
    const text = printed(checkout, flags());
    expect(text).toContain("This release is not a published one, so there is nothing to download");
    expect(text).not.toContain("curl -fLO");
    expect(planInstall(installed(true, null), flags()).status).toBe("nothing-to-do");
  });

  test("installed: the helper is compared with the running release, not with the tree the installer runs from", () => {
    // An installer kept from an older release: its copy differs, the running release's fits.
    expect(planInstall(installed(true, { state: "fits" }, { source: differs("deckterm-broker") }), flags({ isolation: true })).status).toBe("nothing-to-do");
    const plan = planInstall(installed(true, differs("deckterm-broker"), { source: { state: "fits" } }), flags());
    expect(plan.status).toBe("root-step-needed");
    // The root-owned copy is of the running release, not of this tree's release 1.0.0-abcdef123456.
    expect(printed(installed(true, differs("deckterm-broker")), flags())).not.toContain("1.0.0-abcdef123456");
  });

  test("installed: --sudo does not run this root step, and the guided wording is the guide's", () => {
    const f = installed(true, differs("deckterm-broker"));
    const withSudo = planInstall(f, flags({ sudo: true }));
    expect(withSudo.status).toBe("root-step-needed");
    expect(withSudo.status === "root-step-needed" && withSudo.rootStep.note).toBe(ISOLATION_ROOT_COPY);
    expect(printed(f, flags(), true)).toContain("(from that root-owned copy; the installer cannot run this step itself, because only a person can make the copy).");
  });
});

// Round 3 (the outside review and the CI pass's findings).
describe("the root helper, round 3", () => {
  const installedParts = { installRecord: true, settingsFile: true, currentLink: true, unitFile: true };
  const isolated = { PORT: "4173", DECKTERM_OS_ISOLATION: "1" };
  const differs = (...names: string[]) => ({ state: "differs" as const, differing: names });
  type Helper = NonNullable<InstallFacts["helper"]>;
  const running = (state: Helper["source"], releaseId: string | null = "2.0.0", published = true): Helper["running"] => ({ state, releaseId, published });

  test("a helper whose settings file names another account: refused on a new machine with --isolation, whatever the programs' state, with no root step", () => {
    for (const source of [{ state: "missing" as const }, { state: "fits" as const }, differs("deckterm-broker")]) {
      const plan = planInstall(facts({ linger: false, helper: { owner: "other", source, running: null } }), flags({ isolation: true }));
      expect(plan.status).toBe("refused");
      expect(refusals(plan)).toContain(H1.HELPER_OTHER_ACCOUNT_NEW);
      expect(plan.status === "refused" && plan.rootStep).toBeNull();
    }
    expect(H1.HELPER_OTHER_ACCOUNT_NEW).toBe(
      "a root helper on this server already serves another account: one machine holds one root helper, so a second DeckTerm with per-user isolation cannot be installed beside it. Choose no isolation (leave out --isolation) or another machine",
    );
    // Without --isolation the helper is not looked at.
    expect(planInstall(facts({ helper: { owner: "other", source: differs("deckterm-broker"), running: null } }), flags()).status).toBe("ready");
    // unknown (no settings file) stays as before: the root step writes it.
    expect(planInstall(facts({ helper: { owner: "unknown", source: differs("deckterm-broker"), running: null } }), flags({ isolation: true })).status).toBe("root-step-needed");
  });

  test("a helper of another account on an installed server with isolation on: that refusal instead of Nothing to do or the root step", () => {
    for (const state of [{ state: "fits" as const }, differs("deckterm-broker"), { state: "missing" as const }]) {
      const f = facts({ settings: isolated, helper: { owner: "other", source: { state: "fits" }, running: running(state) } }, installedParts);
      const plan = planInstall(f, flags());
      expect(plan.status).toBe("refused");
      expect(formatPlan(plan, f)).toEqual(["DeckTerm installer: refused, nothing was changed (1 problem):", "  - " + H1.HELPER_OTHER_ACCOUNT_INSTALLED]);
    }
    // Isolation off: nothing uses the helper, Nothing to do as before; with
    // --isolation (isolation added later) the new machine's refusal.
    const off = facts({ settings: { PORT: "4173" }, helper: { owner: "other", source: { state: "fits" }, running: running(differs("deckterm-broker")) } }, installedParts);
    expect(planInstall(off, flags()).status).toBe("nothing-to-do");
    expect(refusals(planInstall(off, flags({ isolation: true })))).toEqual([H1.HELPER_OTHER_ACCOUNT_NEW]);
  });

  test("this release's copy cannot be read: a refusal on a new machine with --isolation, Nothing to do on an installed server", () => {
    const plan = planInstall(facts({ helper: { owner: "this", source: { state: "release-unreadable" }, running: null } }), flags({ isolation: true }));
    expect(plan.status).toBe("refused");
    expect(refusals(plan)).toEqual([H1.HELPER_RELEASE_UNREADABLE]);
    const f = facts({ settings: isolated, helper: { owner: "this", source: { state: "fits" }, running: running({ state: "release-unreadable" }) } }, installedParts);
    expect(planInstall(f, flags()).status).toBe("nothing-to-do");
  });

  test("on an installed server a missing helper keeps the plain order; a differing one gets the conditional heading", () => {
    const missing = facts({ settings: isolated, helper: { owner: "this", source: { state: "fits" }, running: running({ state: "missing" }) } }, installedParts);
    const text = formatPlan(planInstall(missing, flags()), missing);
    expect(text).toContain("The root step has to run again, once, as root. It is needed because:");
    expect(text.join("\n")).not.toContain("when it is needed");
    const diff = facts({ settings: isolated, helper: { owner: "this", source: { state: "fits" }, running: running(differs("deckterm-broker")) } }, installedParts);
    const diffText = formatPlan(planInstall(diff, flags()), diff);
    expect(diffText).toContain("The root step, when it is needed (see above), runs once, as root. What it would fix:");
    expect(diffText.join("\n")).not.toContain("has to run again");
  });

  test("a checkout: the unpack line names the archive scripts/build-release.ts makes, and the sentence recommends a published release and a build by root", () => {
    const f = facts({ packageVersion: "1.0.0" });
    const plan = planInstall(f, flags({ isolation: true }));
    if (plan.status !== "root-step-needed") throw new Error("expected the root step");
    expect(plan.rootStep.copyLines).toEqual([
      "sudo install -d -o root -g root -m 0755 /usr/local/src/deckterm",
      "cd /usr/local/src/deckterm",
      "sudo sha256sum -c SHA256SUMS",
      "sudo tar -xzf deckterm-1.0.0.tar.gz --strip-components=1",
    ]);
    expect(H1.CHECKOUT_COPY_SENTENCE).toBe(
      "This release is not a published one, so there is nothing to download. For per-user isolation a published release is recommended: its checksum and attestation say who built it. From a checkout (for development), build the release archive and SHA256SUMS as root, with scripts/build-release.ts, from a clone that root owns, never from a build the service account made; put them into that folder, then check and unpack them there:",
    );
    expect(formatPlan(plan, f)).toContain(H1.CHECKOUT_COPY_SENTENCE);
    // Without a known version the placeholder stays.
    expect(H1.rootOwnedCopyCommands(null, false).at(-1)).toBe("sudo tar -xzf deckterm-<version>.tar.gz --strip-components=1");
    // An installed server whose running release is a checkout's: its own id names the archive.
    const inst = facts({ packageVersion: "9.9.9", settings: isolated, helper: { owner: "this", source: { state: "fits" }, running: running(differs("deckterm-broker"), "1.2.3-abcdef123456", false) } }, installedParts);
    const instText = formatPlan(planInstall(inst, flags()), inst).join("\n");
    expect(instText).toContain("  sudo tar -xzf deckterm-1.2.3-abcdef123456.tar.gz --strip-components=1");
    expect(instText).not.toContain("9.9.9");
    // A running release that could not be named: no concrete line.
    const unnamed = facts({ packageVersion: "9.9.9", settings: isolated, helper: { owner: "this", source: { state: "fits" }, running: running(differs("deckterm-broker"), null, false) } }, installedParts);
    expect(formatPlan(planInstall(unnamed, flags()), unnamed).join("\n")).toContain("  sudo tar -xzf deckterm-<version>.tar.gz --strip-components=1");
  });
});

// Round 4 (the re-check and the CI pass).
describe("the root helper, round 4", () => {
  const installedParts = { installRecord: true, settingsFile: true, currentLink: true, unitFile: true };
  const isolated = { PORT: "4173", DECKTERM_OS_ISOLATION: "1" };
  type Helper = NonNullable<InstallFacts["helper"]>;
  const at = (state: Helper["source"]): Helper["running"] => ({ state, releaseId: "2.0.0", published: true });
  const differsKept = (release: string, relation: "older" | "newer") => ({ state: "differs" as const, differing: ["deckterm-broker"], kept: { release, relation } });
  const installedWith = (state: Helper["source"], owner: Helper["owner"] = "this") =>
    facts({ settings: isolated, helper: { owner, source: { state: "fits" }, running: at(state) } }, installedParts);

  test("a settings file there that cannot be read: a refusal with no root step, on a new machine and on an installed server", () => {
    expect(H1.HELPER_SETTINGS_UNREADABLE).toBe(
      "the root helper's settings file (/etc/deckterm/broker.json) exists but this account cannot read it, so the installer cannot tell whose the helper is. An administrator makes it readable as the helper's installer leaves it (the file mode 0644, the folder /etc/deckterm mode 0755), or choose no isolation",
    );
    for (const source of [{ state: "missing" as const }, { state: "differs" as const, differing: ["deckterm-broker"] }]) {
      const plan = planInstall(facts({ helper: { owner: "unreadable", source, running: null } }), flags({ isolation: true }));
      expect(plan.status).toBe("refused");
      expect(refusals(plan)).toEqual([H1.HELPER_SETTINGS_UNREADABLE]);
      expect(plan.status === "refused" && plan.rootStep).toBeNull();
    }
    const inst = installedWith({ state: "differs", differing: ["deckterm-broker"] }, "unreadable");
    expect(formatPlan(planInstall(inst, flags()), inst)).toEqual(["DeckTerm installer: refused, nothing was changed (1 problem):", "  - " + H1.HELPER_SETTINGS_UNREADABLE]);
    // Isolation off: nothing uses the helper; with --isolation (isolation
    // added later) the same refusal.
    const off = facts({ settings: { PORT: "4173" }, helper: { owner: "unreadable", source: { state: "fits" }, running: at({ state: "fits" }) } }, installedParts);
    expect(planInstall(off, flags()).status).toBe("nothing-to-do");
    expect(refusals(planInstall(off, flags({ isolation: true })))).toEqual([H1.HELPER_SETTINGS_UNREADABLE]);
  });

  test("installed, the helper is an older kept release's copy: a plain order, the restart, no condition", () => {
    const f = installedWith(differsKept("1.0.0", "older"));
    const plan = planInstall(f, flags());
    expect(plan.status === "root-step-needed" && plan.conditional).toBeFalsy();
    const text = formatPlan(plan, f);
    expect(text.slice(0, 4)).toEqual([
      "DeckTerm is already installed for svc (~/apps/deckterm/shared/install.json); nothing was changed. This install uses per-user isolation (DECKTERM_OS_ISOLATION in ~/apps/deckterm/shared/.env), and the root helper installed on this server is release 1.0.0's copy, older than the copy in the running release 2.0.0 (deckterm-broker).",
      "One thing is left for an administrator: run the root step below. DeckTerm's own check reports the same difference in the Setup panel's doctor and in its log.",
      "The root step has to run again, once, as root. It is needed because:",
      "  - the root helper installed on this server is release 1.0.0's copy, older than the copy in the running release 2.0.0 (deckterm-broker)",
    ]);
    expect(text.at(-1)).toBe(
      'After it has run, restart DeckTerm as this account (systemctl --user restart deckterm.service; people\'s terminals stay), because DeckTerm reads the root helper when it starts. Then this command says "Nothing to do" again.',
    );
    expect(text.join("\n")).not.toContain("If a newer release");
  });

  test("installed, the helper is a newer kept release's copy: Nothing to do with one added line, and nothing ordered", () => {
    const f = installedWith(differsKept("2.1.0", "newer"));
    const plan = planInstall(f, flags());
    expect(plan.status).toBe("nothing-to-do");
    expect(formatPlan(plan, f)).toEqual([
      "Nothing to do: DeckTerm is already installed for svc (~/apps/deckterm/shared/install.json).",
      "The root helper installed on this server is release 2.1.0's copy, newer than the running release 2.0.0's (deckterm-broker); it still serves this release, so nothing is needed (the Setup panel's doctor reports files that differ; that needs no action).",
      "To change a setting, edit ~/apps/deckterm/shared/.env and run systemctl --user restart deckterm.service.",
      "To remove it: bash scripts/install.sh --uninstall.",
    ]);
  });

  test("installed, the helper is no kept release's copy: the condition by a fact, and the conditional heading", () => {
    const f = installedWith({ state: "differs", differing: ["deckterm-broker"] });
    const plan = planInstall(f, flags());
    expect(plan.status === "root-step-needed" && plan.conditional).toBe(true);
    const text = formatPlan(plan, f);
    expect(text[1]).toBe(
      "If a newer release's root helper was installed on this server before upgrading to that release (the safe order of docs/install-dedicated-server.md, section 7), nothing is needed. Otherwise (the usual case) run the root step below. DeckTerm's own check reports the same difference in the Setup panel's doctor and in its log.",
    );
    expect(text[2]).toBe("The root step, when it is needed (see above), runs once, as root. What it would fix:");
  });

  test("the download lines name the other way in: no internet access, or a release not published on GitHub", () => {
    const f = facts({ publishedRelease: true, releaseId: "1.0.0" });
    const text = formatPlan(planInstall(f, flags({ isolation: true })), f);
    expect(text).toContain(
      "(On a server without internet access, or for a release that is not published on GitHub, copy the release archive and its SHA256SUMS file into that folder as root instead of the two downloads.)",
    );
  });
});

// Per-user isolation added later (docs/plans/2026-12-22-isolation-added-later.md):
// a run with --isolation on an installed server whose settings file does not
// switch isolation on shows the way and changes nothing.
describe("per-user isolation added later", () => {
  const installedParts = { installRecord: true, settingsFile: true, currentLink: true, unitFile: true };
  const plainSettings = { PORT: "4173", DECKTERM_PUBLISH_MODE: "cloudflare-access" };
  type Helper = NonNullable<InstallFacts["helper"]>;
  const differs = (...names: string[]) => ({ state: "differs" as const, differing: names });
  /** An installed server without isolation; the helper compared with the
   *  running release 2.0.0 (published), and fitting this tree's copy. */
  const server = (state: Helper["source"] | null, over: Partial<InstallFacts> = {}, owner: Helper["owner"] = "this") =>
    facts(
      {
        settings: plainSettings,
        helper: { owner, source: { state: "fits" }, running: state ? { state, releaseId: "2.0.0", published: true } : null },
        ...over,
      },
      installedParts,
    );
  const print = (f: InstallFacts, fl: InstallFlags) => formatPlan(planInstall(f, fl), f);
  const NOTHING_TO_DO = [
    "Nothing to do: DeckTerm is already installed for svc (~/apps/deckterm/shared/install.json).",
    "To change a setting, edit ~/apps/deckterm/shared/.env and run systemctl --user restart deckterm.service.",
    "To remove it: bash scripts/install.sh --uninstall.",
  ];
  const INSTALLED = "DeckTerm is already installed for svc (~/apps/deckterm/shared/install.json); nothing was changed.";
  const OFF = "Per-user isolation is not switched on in this install (DECKTERM_OS_ISOLATION=1 is not in ~/apps/deckterm/shared/.env)";
  const SWITCH =
    "Per-user isolation: once the first owner exists, run bash ~/apps/deckterm/current/scripts/isolation-on.sh as this account. It checks what DeckTerm checks at start-up with isolation on, writes DECKTERM_OS_ISOLATION=1 and prints the restart (DeckTerm refuses isolation while nobody owns the server).";
  const GUIDE =
    'Before you switch it on, read docs/install-dedicated-server.md, section 7, "Add it to a server installed without it": what to check first, and what the switch does to the terminals open now.';
  const NNP_DROP_IN = HOME + "/.config/systemd/user/deckterm.service.d/hardening.conf";
  /** The root step for isolation of the running release 2.0.0, for one reason. */
  const rootStepLines = (why: string[]) => [
    "The root step has to run first, once, as root. It is needed because:",
    ...why.map((w) => "  - " + w),
    "It does exactly this, and nothing else:",
    "  - install the distribution packages tmux curl rsync",
    "  - loginctl enable-linger svc",
    "  - write /etc/needrestart/conf.d/deckterm.conf (its text is inside the script)",
    "  - run scripts/broker/install-broker.sh --service-user svc (per-user isolation)",
    "Before you run it: " + ISOLATION_ROOT_COPY + ". The commands, for an administrator:",
    "  sudo install -d -o root -g root -m 0755 /usr/local/src/deckterm",
    "  cd /usr/local/src/deckterm",
    "  sudo curl -fLO https://github.com/ussi69-dotcom/deckterm/releases/download/v2.0.0/deckterm-2.0.0.tar.gz",
    "  sudo curl -fLO https://github.com/ussi69-dotcom/deckterm/releases/download/v2.0.0/SHA256SUMS",
    "  sudo sha256sum -c SHA256SUMS",
    "  sudo tar -xzf deckterm-2.0.0.tar.gz --strip-components=1",
    "(On a server without internet access, or for a release that is not published on GitHub, copy the release archive and its SHA256SUMS file into that folder as root instead of the two downloads.)",
    "Read the script first, then run:",
    "  sudo bash /usr/local/src/deckterm/scripts/install-root.sh --user svc --isolation",
    "(from that root-owned copy; --sudo cannot run this one, because only a person can make the copy).",
  ];
  const LEFT =
    OFF +
    ". To add it, an administrator first runs the root step below, which installs the root helper from the running release 2.0.0; then this account switches isolation on with the command after it.";

  test("the helper is missing: installed, the root step for the running release, then the switch and the guide's section; nothing to run as part of the plan", () => {
    const f = server({ state: "missing" });
    const plan = planInstall(f, flags({ isolation: true }));
    if (plan.status !== "root-step-needed") throw new Error("expected the root step, got " + plan.status);
    expect(plan.rootStep.argv).toEqual(["bash", "/usr/local/src/deckterm/scripts/install-root.sh", "--user", "svc", "--isolation"]);
    expect(plan.rootStep.note).toBe(ISOLATION_ROOT_COPY);
    expect(plan.conditional).toBeUndefined();
    expect(formatPlan(plan, f)).toEqual([INSTALLED, LEFT, ...rootStepLines(["the launch broker for per-user isolation is not installed"]), SWITCH, GUIDE]);
    // The switch line is the one a new install with --isolation ends with, and
    // the guide's section is named by its heading.
    expect(SWITCH).toBe(H1.isolationSwitchStep());
    expect(GUIDE).toBe(H1.ISOLATION_ADDED_LATER_GUIDE);
    const guide = readFileSync(join(repoRoot, "docs", "install-dedicated-server.md"), "utf8");
    expect(guide).toContain("\n### Add it to a server installed without it\n");
    // Machine reasons the root step also fixes come first, as on a new machine.
    const noLinger = planInstall(server({ state: "missing" }, { linger: false }), flags({ isolation: true }));
    expect(noLinger.status === "root-step-needed" && noLinger.rootStep.missing).toEqual([
      "lingering is off for svc (the service would stop at logout and not start at boot)",
      "the launch broker for per-user isolation is not installed",
    ]);
  });

  test("the helper differs from the running release's copy: the same order, plain (the switch refuses such a helper), for the running release and not this tree's", () => {
    const f = server(differs("deckterm-broker", "deckterm-capture"));
    const plan = planInstall(f, flags({ isolation: true }));
    if (plan.status !== "root-step-needed") throw new Error("expected the root step, got " + plan.status);
    expect(plan.conditional).toBeUndefined();
    expect(formatPlan(plan, f)).toEqual([
      INSTALLED,
      LEFT,
      ...rootStepLines(["the root helper installed on this server differs from the copy in the running release 2.0.0 (deckterm-broker, deckterm-capture) and is no kept release's copy"]),
      SWITCH,
      GUIDE,
    ]);
    expect(formatPlan(plan, f).join("\n")).not.toContain("1.0.0-abcdef123456");
    // An older kept release's copy names that release.
    const older = server({ ...differs("deckterm-broker"), kept: { release: "1.9.0", relation: "older" } });
    const olderPlan = planInstall(older, flags({ isolation: true }));
    expect(olderPlan.status === "root-step-needed" && olderPlan.rootStep.missing).toEqual([
      "the root helper installed on this server is release 1.9.0's copy, older than the copy in the running release 2.0.0 (deckterm-broker)",
    ]);
    // The running release decides, not the tree the installer runs from.
    const treeDiffers = server({ state: "fits" }, { helper: { owner: "this", source: differs("deckterm-broker"), running: { state: { state: "fits" }, releaseId: "2.0.0", published: true } } });
    expect(planInstall(treeDiffers, flags({ isolation: true })).status).toBe("nothing-to-do");
  });

  test("the helper fits the running release: Nothing for an administrator, the switch and the guide's section only", () => {
    const f = server({ state: "fits" });
    const plan = planInstall(f, flags({ isolation: true }));
    expect(plan.status).toBe("nothing-to-do");
    expect(formatPlan(plan, f)).toEqual([INSTALLED, OFF + ", and the root helper on this server is the running release 2.0.0's copy, so no root step is needed.", SWITCH, GUIDE]);
    // --sudo changes nothing then: no root step is needed.
    expect(print(f, flags({ isolation: true, sudo: true }))).toEqual(formatPlan(plan, f));
    // A newer kept release's copy still serves this release.
    const newer = server({ ...differs("deckterm-broker"), kept: { release: "2.1.0", relation: "newer" } });
    expect(print(newer, flags({ isolation: true }))).toEqual([
      INSTALLED,
      OFF + ", and the root helper on this server is release 2.1.0's copy, newer than the running release 2.0.0's (deckterm-broker); it still serves this release, so no root step is needed.",
      SWITCH,
      GUIDE,
    ]);
    // Nothing to compare with (no running release, or its copy cannot be read): the switch checks it.
    for (const f2 of [server(null), server({ state: "release-unreadable" })]) {
      expect(print(f2, flags({ isolation: true }))).toEqual([
        INSTALLED,
        OFF + "; the installer could not compare the root helper on this server with the running release's copy, so the switch below checks it itself.",
        SWITCH,
        GUIDE,
      ]);
    }
  });

  test("programs that fit but a helper settings file that names nobody: the root step, which writes it", () => {
    const f = server({ state: "fits" }, {}, "unknown");
    const plan = planInstall(f, flags({ isolation: true }));
    expect(plan.status === "root-step-needed" && plan.rootStep.missing).toEqual([H1.HELPER_SERVES_NOBODY]);
    expect(H1.HELPER_SERVES_NOBODY).toBe(
      "the root helper's programs are installed, but its settings file (/etc/deckterm/broker.json) is missing or not the one its installer writes, so it serves nobody yet",
    );
  });

  test("a helper settings file that names nobody and nothing to compare with: no promise that the root step is not needed", () => {
    for (const f of [server(null, {}, "unknown"), server({ state: "release-unreadable" }, {}, "unknown")]) {
      const plan = planInstall(f, flags({ isolation: true }));
      expect(plan.status).toBe("nothing-to-do");
      const lines = formatPlan(plan, f);
      expect(lines).toEqual([
        INSTALLED,
        OFF + "; the installer could not compare the root helper on this server with the running release's copy, so the switch below checks it itself.",
        SWITCH,
        GUIDE,
      ]);
      expect(lines.join("\n")).not.toContain("no root step is needed");
    }
  });

  test("the publish mode cloudflare-tunnel: refused with the new machine's sentence", () => {
    const f = server({ state: "fits" }, { settings: { PORT: "4173", DECKTERM_PUBLISH_MODE: "cloudflare-tunnel" } });
    expect(print(f, flags({ isolation: true }))).toEqual(["DeckTerm installer: refused, nothing was changed (1 problem):", "  - " + H1.ISOLATION_TUNNEL_REFUSAL]);
    expect(H1.ISOLATION_TUNNEL_REFUSAL).toBe("cloudflare-tunnel cannot be used with per-user isolation; use cloudflare-access");
    // A new machine refuses the same combination with the same sentence.
    const fresh = planInstall(facts({ helper: HELPER_FITS }), flags({ publishMode: "cloudflare-tunnel", cfTeam: undefined, cfAud: undefined, singleTenant: true, isolation: true }));
    expect(refusals(fresh)).toContain(H1.ISOLATION_TUNNEL_REFUSAL);
  });

  test("a drop-in that sets NoNewPrivileges: refused with the new machine's sentence", () => {
    const f = server({ state: "fits" }, { noNewPrivilegesDropIns: [NNP_DROP_IN] });
    const line =
      "per-user isolation needs sudo from the service, but a drop-in sets NoNewPrivileges for deckterm.service: ~/.config/systemd/user/deckterm.service.d/hardening.conf. Remove that line or choose no isolation";
    expect(print(f, flags({ isolation: true }))).toEqual(["DeckTerm installer: refused, nothing was changed (1 problem):", "  - " + line]);
    expect(refusals(planInstall(facts({ helper: HELPER_FITS, noNewPrivilegesDropIns: [NNP_DROP_IN] }), flags({ isolation: true })))).toContain(line);
  });

  test("a root helper of another account: refused, no root step, whatever the programs' state", () => {
    for (const state of [{ state: "missing" as const }, { state: "fits" as const }, differs("deckterm-broker")]) {
      const plan = planInstall(server(state, {}, "other"), flags({ isolation: true }));
      expect(plan.status).toBe("refused");
      expect(refusals(plan)).toEqual([H1.HELPER_OTHER_ACCOUNT_NEW]);
      expect(plan.status === "refused" && plan.rootStep).toBeNull();
    }
  });

  test("a helper settings file that cannot be read: refused, no root step", () => {
    for (const state of [{ state: "missing" as const }, { state: "fits" as const }, differs("deckterm-broker")]) {
      const f = server(state, {}, "unreadable");
      const plan = planInstall(f, flags({ isolation: true }));
      expect(formatPlan(plan, f)).toEqual(["DeckTerm installer: refused, nothing was changed (1 problem):", "  - " + H1.HELPER_SETTINGS_UNREADABLE]);
      expect(plan.status === "refused" && plan.rootStep).toBeNull();
    }
  });

  test("--sudo with a root step needed: refused with the new machine's sentence, the root step printed for a person", () => {
    const f = server({ state: "missing" });
    const plan = planInstall(f, flags({ isolation: true, sudo: true }));
    expect(refusals(plan)).toEqual([H1.ISOLATION_SUDO_REFUSAL]);
    expect(H1.ISOLATION_SUDO_REFUSAL).toBe("--sudo cannot run this root step: " + ISOLATION_ROOT_COPY + ". Run it yourself from that copy, then run this installer again without --sudo");
    expect(formatPlan(plan, f)).toEqual(["DeckTerm installer: refused, nothing was changed (1 problem):", "  - " + H1.ISOLATION_SUDO_REFUSAL, ...rootStepLines(["the launch broker for per-user isolation is not installed"])]);
    expect(refusals(planInstall(facts(), flags({ isolation: true, sudo: true })))).toContain(H1.ISOLATION_SUDO_REFUSAL);
  });

  test("every refusal at once", () => {
    const f = server({ state: "missing" }, { settings: { PORT: "4173", DECKTERM_PUBLISH_MODE: "cloudflare-tunnel" }, noNewPrivilegesDropIns: [NNP_DROP_IN] }, "other");
    const plan = planInstall(f, flags({ isolation: true, sudo: true }));
    expect(refusals(plan)).toHaveLength(3);
    expect(refusals(plan)[0]).toBe(H1.ISOLATION_TUNNEL_REFUSAL);
    expect(refusals(plan)[1]).toContain("NoNewPrivileges");
    expect(refusals(plan)[2]).toBe(H1.HELPER_OTHER_ACCOUNT_NEW);
  });

  test("the same servers without --isolation print exactly today's three Nothing to do lines", () => {
    const servers = [
      server({ state: "missing" }),
      server(differs("deckterm-broker")),
      server({ state: "fits" }),
      server(null),
      server({ state: "fits" }, {}, "unknown"),
      server({ state: "fits" }, {}, "other"),
      server({ state: "fits" }, {}, "unreadable"),
      server({ state: "fits" }, { settings: { PORT: "4173", DECKTERM_PUBLISH_MODE: "cloudflare-tunnel" } }),
      server({ state: "fits" }, { noNewPrivilegesDropIns: [NNP_DROP_IN] }),
    ];
    for (const f of servers) {
      expect(print(f, flags())).toEqual(NOTHING_TO_DO);
      expect(print(f, flags({ sudo: true }))).toEqual(NOTHING_TO_DO);
    }
  });

  test("a settings file that switches isolation on, or that cannot be read: as before", () => {
    // Isolation on: the command-line option does not count, the settings file decides.
    const on = server(differs("deckterm-broker"), { settings: { ...plainSettings, DECKTERM_OS_ISOLATION: "1" } });
    expect(print(on, flags({ isolation: true }))).toEqual(print(on, flags()));
    expect(print(on, flags()).at(-1)).toBe(H1.INSTALLED_AFTER_ROOT_STEP);
    const onFits = server({ state: "fits" }, { settings: { ...plainSettings, DECKTERM_OS_ISOLATION: "1" } });
    expect(print(onFits, flags({ isolation: true }))).toEqual(NOTHING_TO_DO);
    // A settings file that exists but could not be read: the installer cannot tell, so as before.
    expect(print(server({ state: "missing" }, { settings: null }), flags({ isolation: true }))).toEqual(NOTHING_TO_DO);
  });
});
