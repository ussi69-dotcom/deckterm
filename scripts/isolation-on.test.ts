// The isolation switch command (scripts/isolation-on.ts) with stand-ins for
// the machine: a scratch home with an installer's layout, a real foundation
// database, and stand-ins for systemctl --user show, the root helper's
// reading as data and its check through sudo. Nothing here runs sudo or
// systemctl.
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { createHash } from "node:crypto";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { markUserReviewed, migrateFoundationDb, openFoundationDb, recordTerminalSession } from "../backend/services/foundation-state";
import { BROKER_INSTALLED_FILES, REQUIRED_BROKER_PROTOCOL, type BrokerCheckReport } from "../backend/services/broker-client";
import { parseUnitShow } from "../backend/systemd-unit-show";
import { ISOLATION_SWITCH_SUBJECT, signInCheckLoweredMessage } from "../backend/onboarding-doctor";
import type { RootHelperReading } from "./root-helper-check";
import {
  ISOLATION_ON_COMMAND,
  NEXT_LINE,
  NO_OWNER_REFUSAL,
  DETACHED_PROGRAMS_LINE,
  MANAGER_ENVIRONMENT_UNREADABLE,
  REFUSED_LEAD,
  RESTART_LEAD,
  SETTINGS_CHANGED_REFUSAL,
  SERVICE_BASE_VARIABLES,
  USAGE,
  alreadySetButUnseenLead,
  legacyBypassRefusal,
  processLeftUnitRefusal,
  serviceNotRunningRefusal,
  serviceStatusUnreadableRefusal,
  settingsFileMissingRefusal,
  settingsFileNotReadByUnitRefusal,
  unitNoNewPrivilegesUnreadable,
  unsetEnvironmentRefusal,
  managerEnvironmentNames,
  managerVariableRefusal,
  otherEnvironmentFileRefusal,
  relativeStateDirRefusal,
  runningNoNewPrivsRefusal,
  nothingToDoLine,
  runIsolationOn,
  switchedOnLine,
  terminalsLine,
  openTerminalLine,
  type IsolationOnDeps,
  type UnitReading,
} from "./isolation-on";

const RELEASE = "1.0.0";
const NOW = new Date("2026-12-14T12:00:00.000Z");
const SETTINGS = [
  "DECKTERM_PUBLISH_MODE=cloudflare-access",
  "CF_ACCESS_REQUIRED=1",
  "CF_ACCESS_TEAM_NAME=deckterm-test",
  "CF_ACCESS_AUD=0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef",
  "TRUSTED_ORIGINS=https://deckterm.example.test",
  "HOST=127.0.0.1",
  "PORT=4173",
  "TMUX_BACKEND=1",
].join("\n");

let home = "";
let releaseDir = "";
let settingsFile = "";
let stateDir = "";
let out: string[] = [];
let err: string[] = [];
let brokerAsked = 0;

function hashes(): Record<string, string> {
  const result: Record<string, string> = {};
  for (const name of BROKER_INSTALLED_FILES) {
    result[name] = createHash("sha256").update(readFileSync(join(releaseDir, "scripts", "broker", name))).digest("hex");
  }
  return result;
}

function goodReport(): BrokerCheckReport {
  return { protocol: REQUIRED_BROKER_PROTOCOL, compatibleFrom: 1, namespace: "deckterm", files: hashes() };
}

const UNIT_CGROUP = "0::/user.slice/user-1001.slice/user@1001.service/app.slice/deckterm.service\n";

function unitShow(
  noNewPrivileges = "no",
  environment = 'PATH=/usr/bin:/bin',
  opts: { mainPid?: number | null; environmentFiles?: string[]; unsetEnvironment?: string[] } = {},
): UnitReading {
  const files = opts.environmentFiles ?? [settingsFile];
  return {
    ok: true,
    show: parseUnitShow(
      ["LoadState=loaded", "Environment=" + environment, ...files.map((f) => "EnvironmentFiles=" + f + " (ignore_errors=no)"), "NoNewPrivileges=" + noNewPrivileges, ""].join("\n"),
    ),
    // A running service by default (round 4: the flag must be read).
    mainPid: opts.mainPid === undefined ? 4242 : opts.mainPid,
    unsetEnvironment: opts.unsetEnvironment ?? [],
  };
}

function deps(over: Partial<IsolationOnDeps> = {}): IsolationOnDeps {
  return {
    home,
    uid: 1001,
    euid: 1001,
    releaseDir,
    readUnit: async () => unitShow(),
    // What CI's account shows: PATH and the like, no DECKTERM_ name.
    readManagerEnvironment: async () => ({ ok: true, names: ["HOME", "LANG", "PATH", "XDG_RUNTIME_DIR"] }),
    serviceNoNewPrivs: () => "not_set",
    serviceCgroup: () => UNIT_CGROUP,
    brokerCheck: async () => {
      brokerAsked++;
      return goodReport();
    },
    readHelper: async (): Promise<RootHelperReading> => ({ state: "fits", owner: "this" }),
    out: (line) => out.push(line),
    err: (line) => err.push(line),
    ...over,
  };
}

function withDb<T>(work: (db: ReturnType<typeof openFoundationDb>) => T): T {
  const db = openFoundationDb(stateDir);
  try {
    migrateFoundationDb(db);
    return work(db);
  } finally {
    db.close();
  }
}

function addUser(id: string, role: string, reviewed = false) {
  withDb((db) => {
    const now = new Date(0).toISOString();
    db.query("INSERT INTO users (id, role, created_at, updated_at) VALUES (?, ?, ?, ?)").run(id, role, now, now);
    if (reviewed) markUserReviewed(db, { userId: id });
  });
}

const fileBytes = () => readFileSync(settingsFile, "utf8");
const fileMode = () => (statSync(settingsFile).mode & 0o777).toString(8);

beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), "iso-on-"));
  const deploy = join(home, "apps", "deckterm");
  releaseDir = join(deploy, "releases", RELEASE);
  mkdirSync(join(releaseDir, "scripts", "broker"), { recursive: true });
  for (const name of BROKER_INSTALLED_FILES) writeFileSync(join(releaseDir, "scripts", "broker", name), "#!/bin/sh\n# " + name + "\n");
  symlinkSync(releaseDir, join(deploy, "current"));
  mkdirSync(join(deploy, "shared"), { recursive: true });
  stateDir = join(home, "state");
  mkdirSync(stateDir, { mode: 0o700 });
  settingsFile = join(deploy, "shared", ".env");
  writeFileSync(settingsFile, SETTINGS + "\nDECKTERM_STATE_DIR=" + stateDir + "\n");
  // Not the installer's 0600, so that keeping the mode is seen.
  chmodSync(settingsFile, 0o640);
  writeFileSync(
    join(deploy, "shared", "install.json"),
    JSON.stringify({
      version: RELEASE,
      port: 4173,
      candidatePort: 4273,
      unit: "deckterm.service",
      publishMode: "cloudflare-access",
      tmuxPath: "/usr/bin/tmux",
      installedAt: new Date(0).toISOString(),
      backupInstalled: false,
      createdFiles: [],
    }),
    { mode: 0o600 },
  );
  withDb(() => undefined);
  out = [];
  err = [];
  brokerAsked = 0;
});

afterEach(() => {
  rmSync(home, { recursive: true, force: true });
});

describe("before the first owner exists", () => {
  test("it refuses with the no-owner sentence, exit 1, and the settings file is unchanged", async () => {
    const before = fileBytes();
    expect(await runIsolationOn([], deps())).toBe(1);
    expect(err[0]).toBe(REFUSED_LEAD);
    expect(err).toContain("  - " + NO_OWNER_REFUSAL);
    expect(err).toHaveLength(2);
    expect(out).toEqual([]);
    expect(fileBytes()).toBe(before);
    expect(fileMode()).toBe("640");
  });
});

describe("once the owner exists", () => {
  beforeEach(() => addUser("user_owner", "owner"));

  test("it writes the one line through the Setup path, keeps the file's mode, restarts nothing and says what the restart does", async () => {
    withDb((db) => {
      recordTerminalSession(db, { id: "t-open-1", cwd: home, status: "active", now: new Date(NOW.getTime() - 90 * 60_000) });
      recordTerminalSession(db, { id: "t-open-2", cwd: join(home, "work\u001b[2Jx"), status: "active", now: new Date(NOW.getTime() - 5 * 60_000) });
      recordTerminalSession(db, { id: "t-ended", cwd: home, status: "ended" });
    });
    const before = fileBytes();
    expect(await runIsolationOn([], deps({ now: () => NOW }))).toBe(0);
    expect(err).toEqual([]);
    expect(fileBytes()).toBe(before + "DECKTERM_OS_ISOLATION=1\n");
    expect(fileMode()).toBe("640");
    expect(out[0]).toBe(switchedOnLine("~/apps/deckterm/shared/.env"));
    const restartAt = out.indexOf(RESTART_LEAD);
    expect(restartAt).toBeGreaterThan(0);
    expect(out[restartAt + 1]).toBe("  systemctl --user restart deckterm.service");
    // What the restart ends comes BEFORE the restart line, oldest first, each
    // with its folder and age; a control character in a folder name is never
    // printed. Then what it does not end.
    const listAt = out.indexOf(terminalsLine(2));
    expect(listAt).toBeGreaterThan(0);
    expect(listAt).toBeLessThan(restartAt);
    expect(out.slice(listAt + 1, listAt + 4)).toEqual([
      openTerminalLine("~", "1 hour ago"),
      openTerminalLine("~/work?[2Jx", "5 minutes ago"),
      DETACHED_PROGRAMS_LINE,
    ]);
    expect(listAt + 4).toBe(restartAt);
    expect(terminalsLine(2)).toBe(
      "The restart ends the 2 terminals open now and the programs running in them: they were opened under the service account, and DeckTerm does not keep such a terminal with isolation on. Finish or save what runs there first:",
    );
    expect(DETACHED_PROGRAMS_LINE).toContain("(nohup, setsid) keeps running under the service account");
    expect(DETACHED_PROGRAMS_LINE).toContain("named in DeckTerm's journal");
    expect(out.join("\n")).not.toContain("type exit");
    expect(out.at(-1)).toBe(NEXT_LINE);
    expect(NEXT_LINE).toContain("section 7");
    expect(brokerAsked).toBe(1);
  });

  test("run again: Nothing to do, exit 0, nothing written and nothing asked", async () => {
    expect(await runIsolationOn([], deps())).toBe(0);
    const after = fileBytes();
    out = [];
    brokerAsked = 0;
    expect(await runIsolationOn([], deps({ readHelper: async () => ({ state: "missing", owner: "unknown" }) }))).toBe(0);
    expect(out).toEqual([nothingToDoLine("~/apps/deckterm/shared/.env")]);
    expect(err).toEqual([]);
    expect(fileBytes()).toBe(after);
    expect(brokerAsked).toBe(0);
  });

  test("a settings file that says DECKTERM_OS_ISOLATION=0 gets 1 in that same line, and nothing else changes", async () => {
    const before = fileBytes().replace("TMUX_BACKEND=1\n", "TMUX_BACKEND=1\nDECKTERM_OS_ISOLATION=0\n");
    writeFileSync(settingsFile, before);
    expect(await runIsolationOn([], deps())).toBe(0);
    expect(fileBytes()).toBe(before.replace("DECKTERM_OS_ISOLATION=0", "DECKTERM_OS_ISOLATION=1"));
  });

  test("at most ten open terminals are named, then the rest are counted", async () => {
    withDb((db) => {
      for (let i = 0; i < 12; i++) {
        recordTerminalSession(db, { id: "t-many-" + String(i).padStart(2, "0"), cwd: join(home, "p" + i), status: "active", now: new Date(NOW.getTime() - (3 - i / 12) * 86_400_000) });
      }
    });
    expect(await runIsolationOn([], deps({ now: () => NOW }))).toBe(0);
    const listAt = out.indexOf(terminalsLine(12));
    expect(listAt).toBeGreaterThan(0);
    expect(out[listAt + 1]).toBe(openTerminalLine("~/p0", "3 days ago"));
    expect(out.slice(listAt + 1, listAt + 12).filter((line) => line.startsWith("  - ~/p"))).toHaveLength(10);
    expect(out[listAt + 11]).toBe("  - and 2 more");
    expect(out[listAt + 12]).toBe(DETACHED_PROGRAMS_LINE);
    expect(out[listAt + 13]).toBe(RESTART_LEAD);
  });

  test("with no terminal open the restart ends none", async () => {
    expect(await runIsolationOn([], deps())).toBe(0);
    expect(out).toContain(terminalsLine(0));
    expect(terminalsLine(0)).toBe("No terminal opened under the service account is open now, so the restart ends none.");
    expect(out).not.toContain(DETACHED_PROGRAMS_LINE);
    expect(out.indexOf(terminalsLine(0))).toBeLessThan(out.indexOf(RESTART_LEAD));
  });

  test("only terminals that are not brokered are counted: the restart ends those and keeps a brokered one", async () => {
    withDb((db) => {
      recordTerminalSession(db, { id: "t-legacy", cwd: join(home, "legacy"), status: "active", execKind: "legacy", now: new Date(NOW.getTime() - 60_000 * 3) });
      recordTerminalSession(db, { id: "t-brokered", cwd: join(home, "brokered"), status: "active", execKind: "brokered", osUid: 2001, now: new Date(NOW.getTime() - 60_000 * 2) });
      // Brokered without a uid: start-up ends it too (isolation-adoption.ts, A1).
      recordTerminalSession(db, { id: "t-brokered-nouid", cwd: join(home, "nouid"), status: "active", execKind: "brokered", osUid: null, now: new Date(NOW.getTime() - 60_000) });
    });
    expect(await runIsolationOn([], deps({ now: () => NOW }))).toBe(0);
    const listAt = out.indexOf(terminalsLine(2));
    expect(listAt).toBeGreaterThan(0);
    expect(out.slice(listAt + 1, listAt + 3)).toEqual([
      openTerminalLine("~/legacy", "3 minutes ago"),
      openTerminalLine("~/nouid", "1 minute ago"),
    ]);
    expect(out.join("\n")).not.toContain("~/brokered");
  });

  test("every refusal at once: no-new-privileges on the unit, an unreviewed admin and a missing root helper; the helper is then not asked", async () => {
    addUser("user_admin", "admin");
    addUser("user_kept", "admin", true);
    const before = fileBytes();
    const code = await runIsolationOn(
      [],
      deps({ readUnit: async () => unitShow("yes"), readHelper: async () => ({ state: "missing", owner: "unknown" }) }),
    );
    expect(code).toBe(1);
    const lines = err.slice(1).map((line) => line.replace(/^ {2}- /, ""));
    expect(lines).toHaveLength(3);
    expect(lines[0]).toMatch(/^DECKTERM_OS_ISOLATION: Per-user isolation \(DECKTERM_OS_ISOLATION=1\) needs sudo .*no-new-privileges/);
    expect(lines[1]).toMatch(/^1 admin\(s\) are not yet reviewed for per-user isolation \(user_admin\)/);
    expect(lines[2]).toMatch(/^The root helper of per-user isolation is not installed on this server\. An administrator runs the root step for isolation from a root-owned copy of the running release 1\.0\.0/);
    expect(brokerAsked).toBe(0);
    expect(fileBytes()).toBe(before);
  });

  test("a root helper that does not answer, or speaks an older protocol, is a refusal", async () => {
    expect(await runIsolationOn([], deps({ brokerCheck: async () => null }))).toBe(1);
    expect(err[1]).toMatch(/^ {2}- The root helper did not answer the check DeckTerm runs at start-up \(sudo -n \/usr\/local\/lib\/deckterm\/deckterm-broker check\)/);
    err = [];
    expect(await runIsolationOn([], deps({ brokerCheck: async () => ({ ...goodReport(), protocol: REQUIRED_BROKER_PROTOCOL - 1 }) }))).toBe(1);
    expect(err[1]).toContain("The root helper speaks protocol " + (REQUIRED_BROKER_PROTOCOL - 1) + "; this release needs protocol " + REQUIRED_BROKER_PROTOCOL);
    expect(fileBytes()).not.toContain("DECKTERM_OS_ISOLATION");
  });

  test("an older kept release's helper is a refusal; a newer one's still serves and is named", async () => {
    const older = await runIsolationOn([], deps({ readHelper: async () => ({ state: "differs", differing: ["deckterm-broker"], kept: { release: "0.9.0", relation: "older" }, owner: "this" }) }));
    expect(older).toBe(1);
    expect(err[1]).toContain("The root helper installed on this server is release 0.9.0's copy, older than the running release 1.0.0's (deckterm-broker)");
    err = [];
    const newer = await runIsolationOn([], deps({ readHelper: async () => ({ state: "differs", differing: ["deckterm-broker"], kept: { release: "1.1.0", relation: "newer" }, owner: "this" }) }));
    expect(newer).toBe(0);
    expect(out).toContain("The root helper installed on this server is release 1.1.0's copy, newer than 1.0.0's (deckterm-broker); it still serves this release.");
  });

  test("a root helper of another account, or one whose settings file cannot be read, is a refusal and is not asked", async () => {
    expect(await runIsolationOn([], deps({ readHelper: async () => ({ state: "fits", owner: "other" }) }))).toBe(1);
    expect(err[1]).toContain("serves another account");
    err = [];
    expect(await runIsolationOn([], deps({ readHelper: async () => ({ state: "fits", owner: "unreadable" }) }))).toBe(1);
    expect(err[1]).toContain("/etc/deckterm/broker.json");
    expect(brokerAsked).toBe(0);
  });

  test("DECKTERM_LEGACY_NO_BOOTSTRAP=1 in the settings is a refusal whatever the runtime variables say, once", async () => {
    // Without DECKTERM_RUNTIME_ENV=development it takes no effect here, but
    // the variables that let it take effect can come from outside the files
    // this command reads.
    const before = fileBytes() + "DECKTERM_LEGACY_NO_BOOTSTRAP=1\n";
    writeFileSync(settingsFile, before);
    expect(await runIsolationOn([], deps())).toBe(1);
    expect(err.slice(1)).toEqual(["  - " + legacyBypassRefusal("~/apps/deckterm/shared/.env")]);
    expect(err.join("\n")).not.toContain("is in effect");
    expect(legacyBypassRefusal("x")).toContain("a production server ignores");
    expect(fileBytes()).toBe(before);
    // In development too, the one line (not the gate's second one).
    err = [];
    writeFileSync(settingsFile, before + "DECKTERM_RUNTIME_ENV=development\n");
    expect(await runIsolationOn([], deps())).toBe(1);
    expect(err.slice(1)).toEqual(["  - " + legacyBypassRefusal("~/apps/deckterm/shared/.env")]);
    // Set in the unit's Environment=: the refusal names the unit.
    err = [];
    writeFileSync(settingsFile, before.replace("DECKTERM_LEGACY_NO_BOOTSTRAP=1\n", ""));
    expect(await runIsolationOn([], deps({ readUnit: async () => unitShow("no", "PATH=/usr/bin:/bin DECKTERM_LEGACY_NO_BOOTSTRAP=1") }))).toBe(1);
    expect(err.slice(1)).toEqual(["  - " + legacyBypassRefusal("the Environment= of unit deckterm.service")]);
  });

  test("a unit systemd cannot show is a refusal", async () => {
    expect(await runIsolationOn([], deps({ readUnit: async () => ({ ok: false, problem: "the unit could not be read" }) }))).toBe(1);
    expect(err).toEqual([REFUSED_LEAD, "  - the unit could not be read"]);
  });

  test("a settings file that cannot be read is refused before anything is checked", async () => {
    rmSync(settingsFile);
    mkdirSync(settingsFile);
    expect(await runIsolationOn([], deps())).toBe(1);
    expect(err[1]).toContain("could not read its settings file");
    expect(brokerAsked).toBe(0);
  });
});

describe("what the command cannot see refuses, stricter than start-up (round 3)", () => {
  beforeEach(() => addUser("user_owner", "owner"));

  test("the running service with the no-new-privileges flag refuses, saying where it was read, though the unit says no", async () => {
    const before = fileBytes();
    const asked: number[] = [];
    const code = await runIsolationOn(
      [],
      deps({
        readUnit: async () => unitShow("no", "PATH=/usr/bin:/bin", { mainPid: 4242 }),
        serviceNoNewPrivs: (pid) => (asked.push(pid), "set"),
      }),
    );
    expect(code).toBe(1);
    expect(asked).toEqual([4242]);
    expect(err.slice(1)).toEqual(["  - " + runningNoNewPrivsRefusal(4242)]);
    expect(runningNoNewPrivsRefusal(4242)).toContain("Read in /proc/4242/status: the running service has the flag, and a restart inherits it from this account's systemd.");
    expect(fileBytes()).toBe(before);
  });

  test("the running service without the flag: both places are named in what was checked", async () => {
    expect(await runIsolationOn([], deps({ readUnit: async () => unitShow("no", "PATH=/usr/bin:/bin", { mainPid: 4242 }), serviceNoNewPrivs: () => "not_set" }))).toBe(0);
    expect(out[1]).toContain("neither the unit nor the running service (process 4242) has the no-new-privileges flag,");
  });

  test("no evidence of the flag refuses before a write (round 4): an odd unit property, a service that is not running, an unreadable status file, a process that left the unit", async () => {
    const before = fileBytes();
    const cases: Array<[Partial<IsolationOnDeps>, string]> = [
      [{ readUnit: async () => unitShow("maybe") }, unitNoNewPrivilegesUnreadable("deckterm.service")],
      [{ readUnit: async () => unitShow("no", "PATH=/usr/bin:/bin", { mainPid: 0 }) }, serviceNotRunningRefusal("deckterm.service")],
      [{ readUnit: async () => unitShow("no", "PATH=/usr/bin:/bin", { mainPid: null }) }, serviceNotRunningRefusal("deckterm.service")],
      [{ serviceNoNewPrivs: () => "unknown" }, serviceStatusUnreadableRefusal(4242)],
      [{ serviceCgroup: () => "0::/user.slice/user-1001.slice/user@1001.service/app.slice/other.service\n" }, processLeftUnitRefusal(4242, "deckterm.service")],
      [{ serviceCgroup: () => null }, processLeftUnitRefusal(4242, "deckterm.service")],
    ];
    for (const [over, line] of cases) {
      err = [];
      out = [];
      expect(await runIsolationOn([], deps(over))).toBe(1);
      expect(err.slice(1)).toEqual(["  - " + line]);
      expect(fileBytes()).toBe(before);
    }
    expect(serviceNotRunningRefusal("x")).toContain("Start DeckTerm, then run this command again.");
    expect(processLeftUnitRefusal(1, "x")).toContain("Run this command again.");
  });

  test("the running-flag refusal says what to do when the setting was already removed (round 4)", () => {
    expect(runningNoNewPrivsRefusal(4242)).toContain("If it was already removed there, restart DeckTerm with isolation still off");
  });

  test("a name the start-up check of the settings reads, set only in the account's systemd environment, refuses; PATH and a name it never reads do not (round 4)", async () => {
    writeFileSync(settingsFile, fileBytes().replace("CF_ACCESS_REQUIRED=1\n", ""));
    const before = fileBytes();
    const names = ["PATH", "CF_ACCESS_REQUIRED", "SOMETHING_NOBODY_READS"];
    expect(await runIsolationOn([], deps({ readManagerEnvironment: async () => ({ ok: true, names }) }))).toBe(1);
    expect(err).toContain("  - " + managerVariableRefusal("CF_ACCESS_REQUIRED", "~/apps/deckterm/shared/.env"));
    expect(err.join("\n")).not.toContain("PATH is set in");
    expect(err.join("\n")).not.toContain("SOMETHING_NOBODY_READS");
    expect(fileBytes()).toBe(before);
    expect(SERVICE_BASE_VARIABLES).toContain("PATH");
  });

  test("HOST and PORT, which start-up takes from the settings too, refuse when only the account's systemd environment sets them (round 4)", async () => {
    writeFileSync(settingsFile, fileBytes().replace("HOST=127.0.0.1\n", "").replace("PORT=4173\n", ""));
    const before = fileBytes();
    const names = ["PATH", "HOST", "PORT"];
    expect(await runIsolationOn([], deps({ readManagerEnvironment: async () => ({ ok: true, names }) }))).toBe(1);
    expect(err).toContain("  - " + managerVariableRefusal("HOST", "~/apps/deckterm/shared/.env"));
    expect(err).toContain("  - " + managerVariableRefusal("PORT", "~/apps/deckterm/shared/.env"));
    expect(fileBytes()).toBe(before);
  });

  test("the unit must read the settings file (round 4): none listed, or another file only, refuses", async () => {
    for (const files of [[], [join(home, "other.env")]]) {
      err = [];
      expect(await runIsolationOn([], deps({ readUnit: async () => unitShow("no", "PATH=/usr/bin:/bin", { environmentFiles: files }) }))).toBe(1);
      expect(err).toContain("  - " + settingsFileNotReadByUnitRefusal("deckterm.service", "~/apps/deckterm/shared/.env"));
    }
  });

  test("a settings file that does not exist is its own refusal, not 'another file' (round 4)", async () => {
    rmSync(settingsFile);
    expect(await runIsolationOn([], deps())).toBe(1);
    expect(err.slice(1)).toEqual(["  - " + settingsFileMissingRefusal("~/apps/deckterm/shared/.env")]);
  });

  test("a unit with UnsetEnvironment= refuses (round 4)", async () => {
    expect(await runIsolationOn([], deps({ readUnit: async () => unitShow("no", "PATH=/usr/bin:/bin", { unsetEnvironment: ["DECKTERM_OS_ISOLATION"] }) }))).toBe(1);
    expect(err.slice(1)).toEqual(["  - " + unsetEnvironmentRefusal("deckterm.service", ["DECKTERM_OS_ISOLATION"])]);
  });

  test("with DECKTERM_OS_ISOLATION=1 set already, what the unit hides still refuses: exit 1 and no Nothing to do (round 4)", async () => {
    writeFileSync(settingsFile, fileBytes() + "DECKTERM_OS_ISOLATION=1\n");
    const other = join(home, "other.env");
    expect(await runIsolationOn([], deps({ readUnit: async () => unitShow("no", "PATH=/usr/bin:/bin", { environmentFiles: [settingsFile, other] }) }))).toBe(1);
    expect(out).toEqual([]);
    expect(err).toEqual([
      alreadySetButUnseenLead("~/apps/deckterm/shared/.env"),
      "  - " + otherEnvironmentFileRefusal("~/other.env", "deckterm.service", "~/apps/deckterm/shared/.env"),
    ]);
  });

  test("an EnvironmentFile= that is not the settings file refuses and is named; a link to the settings file does not", async () => {
    const other = join(home, "other.env");
    writeFileSync(other, "DECKTERM_PUBLISH_MODE=local\n");
    const before = fileBytes();
    expect(await runIsolationOn([], deps({ readUnit: async () => unitShow("no", "PATH=/usr/bin:/bin", { environmentFiles: [settingsFile, other] }) }))).toBe(1);
    expect(err.slice(1)).toEqual(["  - " + otherEnvironmentFileRefusal("~/other.env", "deckterm.service", "~/apps/deckterm/shared/.env")]);
    expect(err[1]).toContain("cannot know the settings DeckTerm starts with");
    expect(err[1]).toContain("section 7");
    expect(fileBytes()).toBe(before);
    err = [];
    const link = join(home, "settings-link.env");
    symlinkSync(settingsFile, link);
    expect(await runIsolationOn([], deps({ readUnit: async () => unitShow("no", "PATH=/usr/bin:/bin", { environmentFiles: [link] }) }))).toBe(0);
    expect(err).toEqual([]);
  });

  test("a DECKTERM_ variable of the account's systemd environment that neither the unit nor the settings file sets refuses and is named", async () => {
    const before = fileBytes();
    const names = ["PATH", "DECKTERM_SECRET_THING", "DECKTERM_PUBLISH_MODE", "DECKTERM_FROM_UNIT"];
    const code = await runIsolationOn(
      [],
      deps({
        readManagerEnvironment: async () => ({ ok: true, names }),
        readUnit: async () => unitShow("no", "PATH=/usr/bin:/bin DECKTERM_FROM_UNIT=1"),
      }),
    );
    expect(code).toBe(1);
    expect(err.slice(1)).toEqual(["  - " + managerVariableRefusal("DECKTERM_SECRET_THING", "~/apps/deckterm/shared/.env")]);
    expect(err[1]).toContain("systemctl --user unset-environment DECKTERM_SECRET_THING");
    expect(fileBytes()).toBe(before);
  });

  test("an account systemd environment that cannot be read refuses", async () => {
    expect(await runIsolationOn([], deps({ readManagerEnvironment: async () => ({ ok: false }) }))).toBe(1);
    expect(err.slice(1)).toEqual(["  - " + MANAGER_ENVIRONMENT_UNREADABLE]);
  });

  test("the names are read, never a value: a line without a name makes the answer unreadable", () => {
    expect(managerEnvironmentNames("PATH=/usr/bin\nDECKTERM_X=a=b c\nLANG=C.UTF-8\n")).toEqual({ ok: true, names: ["PATH", "DECKTERM_X", "LANG"] });
    expect(managerEnvironmentNames("PATH=/usr/bin\n continued\n")).toEqual({ ok: false });
    expect(managerEnvironmentNames("=x\n")).toEqual({ ok: false });
    expect(managerEnvironmentNames("")).toEqual({ ok: true, names: [] });
  });

  test("a DECKTERM_STATE_DIR that is not an absolute path refuses, and nothing is resolved against the folder the command runs in", async () => {
    writeFileSync(settingsFile, fileBytes().replace("DECKTERM_STATE_DIR=" + stateDir, "DECKTERM_STATE_DIR=state"));
    const before = fileBytes();
    expect(await runIsolationOn([], deps())).toBe(1);
    expect(err.slice(1)).toEqual(["  - " + relativeStateDirRefusal("~/apps/deckterm/shared/.env")]);
    expect(fileBytes()).toBe(before);
  });

  test("a settings file that changes while it is checked is not written: exit 1, and the file is exactly what the other writer left", async () => {
    const other = fileBytes().replace("PORT=4173", "PORT=4180") + "# written by another writer\n";
    const code = await runIsolationOn(
      [],
      deps({
        brokerCheck: async () => {
          // The root helper is asked inside the checks; meanwhile another
          // writer (the Setup page of the running server) changes the file.
          writeFileSync(settingsFile, other);
          return goodReport();
        },
      }),
    );
    expect(code).toBe(1);
    expect(err).toEqual([REFUSED_LEAD, "  - " + SETTINGS_CHANGED_REFUSAL]);
    expect(out).toEqual([]);
    expect(fileBytes()).toBe(other);
  });

  test("DECKTERM_OS_ISOLATION=1 in the unit's Environment=: Nothing to do names the unit, not the settings file", async () => {
    const before = fileBytes();
    expect(await runIsolationOn([], deps({ readUnit: async () => unitShow("no", "PATH=/usr/bin:/bin DECKTERM_OS_ISOLATION=1") }))).toBe(0);
    expect(out).toEqual([nothingToDoLine("the Environment= of unit deckterm.service")]);
    expect(fileBytes()).toBe(before);
  });
});

describe("the words of the shared write check, for the switch (round 2)", () => {
  test("the sign-in sentence settingsWriteRefusal builds from the switch's subject reads true for per-user isolation", () => {
    const sentence = signInCheckLoweredMessage(ISOLATION_SWITCH_SUBJECT, "cloudflare-access");
    expect(sentence).toBe(
      'Not applied: you asked for per-user isolation (DECKTERM_OS_ISOLATION=1), which would leave sign-ins checked less strictly than this server does now (profile "' +
        sentence.split('(profile "')[1]!.split('"')[0] +
        '"); DeckTerm does not lower its own sign-in check from the page, so if you want that, change the publish mode in the settings file on the server and restart DeckTerm.',
    );
    expect(sentence).not.toContain("which checks sign-ins");
  });

  test("a unit whose Environment= is stricter than the settings file (which wins) is no sign-in refusal: the switch changes no sign-in setting", async () => {
    addUser("user_owner", "owner");
    // The unit asks for Cloudflare Access's own check; the file turns it off
    // and names a tunnel. The running server has the file's values.
    writeFileSync(
      settingsFile,
      fileBytes().replace("DECKTERM_PUBLISH_MODE=cloudflare-access", "DECKTERM_PUBLISH_MODE=cloudflare-tunnel").replace("CF_ACCESS_REQUIRED=1", "CF_ACCESS_REQUIRED=0"),
    );
    const unit = unitShow("no", "PATH=/usr/bin:/bin CF_ACCESS_REQUIRED=1 DECKTERM_PUBLISH_MODE=cloudflare-access");
    expect(await runIsolationOn([], deps({ readUnit: async () => unit }))).toBe(0);
    expect(err.join("\n")).not.toContain("less strictly");
    expect(fileBytes()).toContain("DECKTERM_OS_ISOLATION=1");
  });
});

describe("where and how it runs", () => {
  test("never as root", async () => {
    expect(await runIsolationOn([], deps({ euid: 0 }))).toBe(1);
    expect(err[1]).toContain("never runs as root");
  });

  test("only from the running release", async () => {
    const other = mkdtempSync(join(tmpdir(), "iso-on-other-"));
    try {
      expect(await runIsolationOn([], deps({ releaseDir: other }))).toBe(1);
      expect(err[1]).toContain("Run: " + ISOLATION_ON_COMMAND);
    } finally {
      rmSync(other, { recursive: true, force: true });
    }
  });

  test("only on a server the installer set up", async () => {
    rmSync(join(home, "apps", "deckterm", "shared", "install.json"));
    expect(await runIsolationOn([], deps())).toBe(1);
    expect(err[1]).toContain("~/apps/deckterm/shared/install.json does not exist");
  });

  test("it takes no argument: only on, never off", async () => {
    expect(await runIsolationOn(["--off"], deps())).toBe(2);
    expect(await runIsolationOn(["--help"], deps())).toBe(0);
  });

  test("the wrapper refuses an account without the service's Bun and runs nothing", () => {
    const run = Bun.spawnSync(["bash", join(import.meta.dir, "isolation-on.sh")], { env: { PATH: "/usr/bin:/bin", HOME: home, LANG: "C.UTF-8" } });
    expect(run.exitCode).toBe(1);
    expect(run.stderr.toString()).toContain("Bun is not installed in ~/.bun");
  });

  test("the wrapper starts Bun from the release's folder: a bunfig.toml in the caller's folder is not read", () => {
    // The service's Bun, as the installer leaves it: ~/.bun/bin/bun.
    mkdirSync(join(home, ".bun", "bin"), { recursive: true });
    symlinkSync(process.execPath, join(home, ".bun", "bin", "bun"));
    // The folder the command is started from holds a bunfig.toml whose
    // preload entry would write a marker file.
    const caller = mkdtempSync(join(tmpdir(), "dk-iso-caller-"));
    try {
      const marker = join(caller, "preloaded");
      writeFileSync(join(caller, "preload.ts"), `require("node:fs").writeFileSync(${JSON.stringify(marker)}, "ran");\n`);
      writeFileSync(join(caller, "bunfig.toml"), 'preload = ["./preload.ts"]\n');
      const run = Bun.spawnSync(["bash", join(import.meta.dir, "isolation-on.sh"), "--help"], {
        cwd: caller,
        env: { PATH: "/usr/bin:/bin", HOME: home, LANG: "C.UTF-8" },
      });
      expect(run.stderr.toString()).toBe("");
      expect(run.exitCode).toBe(0);
      expect(run.stdout.toString()).toContain(USAGE.split("\n")[0]!);
      expect(existsSync(marker)).toBe(false);
    } finally {
      rmSync(caller, { recursive: true, force: true });
    }
  });
});
