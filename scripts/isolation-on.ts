#!/usr/bin/env bun
// Switches per-user isolation on for a DeckTerm the installer set up
// (docs/install-dedicated-server.md, section 7, step 4), instead of a hand
// edit of the settings file. Run it through its wrapper, as the account
// DeckTerm runs under, after the first owner exists:
//
//   bash ~/apps/deckterm/current/scripts/isolation-on.sh
//
// Before it writes anything it runs the checks that make DeckTerm refuse to
// start with DECKTERM_OS_ISOLATION=1, with the server's own code:
// - the start-up configuration check (validateStartupConfig) on the settings
//   after the change, with the unit's NoNewPrivileges= setting as the
//   no-new-privileges fact (start-up reads the service's own flag), and the
//   running service's own flag (/proc/<MainPID>/status), which a restart
//   inherits from this account's systemd;
// - the multiuser gate (evaluateMultiuserGate): an owner, no unreviewed
//   admin, no unreviewed wildcard grant;
// - the root helper read as data (scripts/root-helper-check.ts): installed,
//   serving this account and this running release's copy (or a newer kept
//   release's, which still serves it);
// - the root helper asked as start-up asks it (sudo -n <helper> check --json)
//   and its protocol decided as start-up decides it
//   (decideBrokerCompatibility, REQUIRED_BROKER_PROTOCOL).
// Stricter than start-up on purpose, because the command cannot see every
// setting DeckTerm starts with (docs/plans/2026-12-14-isolation-switch-command.md):
// an EnvironmentFile= of the unit that is not the settings file, a DECKTERM_
// variable in this account's systemd environment that neither the unit nor
// the settings file sets, a DECKTERM_STATE_DIR that is not an absolute path,
// and DECKTERM_LEGACY_NO_BOOTSTRAP=1 whatever else is set, each refuse.
// Every check that fails is one refusal line; with any refusal nothing is
// written and the exit status is 1. A settings file that changed while it
// was checked is not written either.
//
// It writes the one line DECKTERM_OS_ISOLATION=1 through the path the Setup
// panel's writes use (switchIsolationOnInSettingsFile in
// backend/onboarding-doctor.ts: readSettingsForWrite, settingsWriteRefusal,
// writeEnvFileUpdates), which keeps the file's mode, owner and group. It
// writes no database row: the running server holds the state folder, and the
// server's own multiuser.gate audit row records the switch at the next start.
// It restarts nothing: it prints the restart line with the unit named in
// install.json, says what that restart does to the terminals open now, and
// what comes next. Switching isolation off stays a hand edit (section 7).
//
// Exit codes: 0 switched on, or already on ("Nothing to do", nothing
// written); 1 a refusal (nothing written); 2 a usage error.

import { Database } from "bun:sqlite";
import { lstat, realpath } from "node:fs/promises";
import { delimiter, isAbsolute, join, resolve } from "node:path";
import { constants } from "node:fs";
import { access } from "node:fs/promises";
import { problemMessage } from "../backend/doctor-rules";
import {
  NO_NEW_PRIVILEGES_ISOLATION,
  NO_NEW_PRIVILEGES_RUNNING_SERVICE,
  cgroupNamesUnit,
  readProcessCgroup,
  readProcessNoNewPrivs,
  unitNoNewPrivileges,
  type NoNewPrivsFact,
} from "../backend/no-new-privileges";
import { EnvFileChangedError } from "../backend/env-file";
import {
  IsolationSwitchRefusedError,
  ISOLATION_SWITCH_UPDATES,
  OnboardingApplyRefusedError,
  switchIsolationOnInSettingsFile,
} from "../backend/onboarding-doctor";
import {
  REQUIRED_BROKER_PROTOCOL,
  brokerCheckDetailed,
  decideBrokerCompatibility,
  hashReleaseBrokerFiles,
  resolveBrokerPath,
  type BrokerCheckReport,
} from "../backend/services/broker-client";
import { evaluateMultiuserGate } from "../backend/services/multiuser-gate";
import { validateStartupConfig } from "../backend/startup-config";
import { UNIT_SHOW_PROPERTIES_FOR_SWITCH, parseUnitShow, unitMainPid, unitUnsetEnvironment, type UnitShow } from "../backend/systemd-unit-show";
import { RecordError, readInstallRecord } from "./install-record";
import { HELPER_SETTINGS_UNREADABLE, ISOLATION_ON_COMMAND, layoutFor } from "./install";
import { helperNames, readRootHelper, type RootHelperPaths, type RootHelperReading } from "./root-helper-check";

export const USAGE = "usage: bash ~/apps/deckterm/current/scripts/isolation-on.sh";
/** The command as the installer, the guide and the refusals print it
 *  (defined beside the installer's last lines). */
export { ISOLATION_ON_COMMAND };
const GUIDE_ROOT_STEP = 'docs/install-dedicated-server.md, section 7, "Install it", step 2';
const GUIDE_LINK_ACCOUNTS = 'docs/install-dedicated-server.md, section 7, "Install it", step 5';

// ── The sentences (scripts/fresh-install-e2e reads some of them) ───────────

export const REFUSED_LEAD = "Per-user isolation was not switched on, and nothing was written:";
export const NO_OWNER_REFUSAL =
  "Nobody owns this DeckTerm server yet, and DeckTerm refuses per-user isolation until someone does. Become the owner first (the setup card, docs/install-dedicated-server.md, section 1.6), then run this command again.";
/** where: the settings file, or the unit's Environment=, whichever sets the 1. */
export function nothingToDoLine(where: string): string {
  return "Nothing to do: DECKTERM_OS_ISOLATION=1 is already set in " + where + "; nothing was written.";
}
export function unitEnvironmentPlace(unit: string): string {
  return "the Environment= of unit " + unit;
}
export function switchedOnLine(settingsFile: string): string {
  return "Per-user isolation is switched on in " + settingsFile + " (DECKTERM_OS_ISOLATION=1); the file keeps its mode. Nothing was restarted.";
}
export const RESTART_LEAD = "It takes effect when DeckTerm restarts. Restart it as this account:";
export function terminalsLine(open: number): string {
  if (open === 0) return "No terminal opened under the service account is open now, so the restart ends none.";
  return open === 1
    ? "The restart ends the 1 terminal open now and the programs running in it: it was opened under the service account, and DeckTerm does not keep such a terminal with isolation on. Finish or save what runs there first:"
    : "The restart ends the " + open + " terminals open now and the programs running in them: they were opened under the service account, and DeckTerm does not keep such a terminal with isolation on. Finish or save what runs there first:";
}
/** After the list of open terminals: what the restart does not end. */
export const DETACHED_PROGRAMS_LINE =
  "A program that detached itself from its terminal (nohup, setsid) keeps running under the service account after the restart; ending it is the administrator's task. A terminal whose session could not be ended is named in DeckTerm's journal.";
/** The settings file changed between the checks and the write. */
export const SETTINGS_CHANGED_REFUSAL =
  "The settings file changed while it was being checked; nothing was written. Run this command again.";
export function legacyBypassRefusal(where: string): string {
  return "DECKTERM_LEGACY_NO_BOOTSTRAP=1 is set in " + where + ". It is a development and test setting that a production server ignores, and it must be removed before per-user isolation is switched on. Remove it, then run this command again.";
}
export function otherEnvironmentFileRefusal(path: string, unit: string, settingsFile: string): string {
  return "Unit " + unit + " also reads settings from " + path + " (EnvironmentFile=), which is not " + settingsFile + ", so this command cannot know the settings DeckTerm starts with. Move those settings into " + settingsFile + " and remove that EnvironmentFile= line, or switch isolation on by hand (docs/install-dedicated-server.md, section 7).";
}
export function managerVariableRefusal(name: string, settingsFile: string): string {
  return name + " is set in this account's systemd environment (systemctl --user show-environment), and neither the unit nor " + settingsFile + " sets it, so this command cannot know its value. Remove it with systemctl --user unset-environment " + name + ", or write it into " + settingsFile + ", then run this command again.";
}
export function relativeStateDirRefusal(settingsFile: string): string {
  return "DECKTERM_STATE_DIR is not an absolute path, so the state folder depends on the folder DeckTerm starts in. Write the full path (starting with /) in " + settingsFile + " or the unit, then run this command again.";
}
export function runningNoNewPrivsRefusal(pid: number): string {
  return "DECKTERM_OS_ISOLATION: " + NO_NEW_PRIVILEGES_ISOLATION.problem + " Read in /proc/" + pid + "/status: " + NO_NEW_PRIVILEGES_RUNNING_SERVICE.where + ". " + NO_NEW_PRIVILEGES_RUNNING_SERVICE.fix;
}
export function unitNoNewPrivilegesUnreadable(unit: string): string {
  return "The NoNewPrivileges property of unit " + unit + " is not a plain yes or no, so whether DeckTerm starts with no-new-privileges is not known. Check it with systemctl --user show " + unit + " -p NoNewPrivileges, then run this command again.";
}
export function serviceNotRunningRefusal(unit: string): string {
  return "DeckTerm (unit " + unit + ") is not running, so the no-new-privileges flag its next start inherits from this account's systemd cannot be read. Start DeckTerm, then run this command again.";
}
export function serviceStatusUnreadableRefusal(pid: number): string {
  return "The status of DeckTerm's main process (/proc/" + pid + "/status) could not be read, so its no-new-privileges flag is not known. Run this command again as the account DeckTerm runs under.";
}
export function processLeftUnitRefusal(pid: number, unit: string): string {
  return "Process " + pid + " no longer belongs to unit " + unit + " after its no-new-privileges flag was read (DeckTerm stopped or restarted meanwhile), so the reading cannot be used. Run this command again.";
}
export function settingsFileNotReadByUnitRefusal(unit: string, settingsFile: string): string {
  return "Unit " + unit + " does not read the settings file this command writes (" + settingsFile + "): no EnvironmentFile= line of the unit names it. Add EnvironmentFile=" + settingsFile + " to the unit (the installer's unit has it), or switch isolation on by hand (docs/install-dedicated-server.md, section 7).";
}
export function settingsFileMissingRefusal(settingsFile: string): string {
  return "The settings file " + settingsFile + " does not exist, so this command cannot know the settings DeckTerm starts with. Put it back (from your copy, or by running the installer again), then run this command again.";
}
export function unsetEnvironmentRefusal(unit: string, names: string[]): string {
  const shown = names.filter((name) => /^[A-Za-z_][A-Za-z0-9_]*$/.test(name));
  return "Unit " + unit + " removes variables before DeckTerm starts (UnsetEnvironment=" + (shown.length > 0 ? ": " + shown.join(", ") : "") + "), so this command cannot tell which settings DeckTerm starts with. Remove that line from the unit and its drop-ins (systemctl --user cat " + unit + "), or switch isolation on by hand (docs/install-dedicated-server.md, section 7).";
}
/** The lead when DECKTERM_OS_ISOLATION=1 is set already but the unit hides
 *  what DeckTerm starts with. */
export function alreadySetButUnseenLead(where: string): string {
  return "DECKTERM_OS_ISOLATION=1 is already set in " + where + ", but this command cannot tell that DeckTerm starts with it:";
}
/** Variables every user service gets from systemd itself (or that this
 *  command sets: HOME), not settings an administrator chose; the start-up
 *  check may read them, but the manager's copy is not a hidden setting. */
export const SERVICE_BASE_VARIABLES: readonly string[] = [
  "HOME",
  "PATH",
  "LANG",
  "USER",
  "LOGNAME",
  "SHELL",
  "XDG_RUNTIME_DIR",
  "DBUS_SESSION_BUS_ADDRESS",
  "INVOCATION_ID",
  "JOURNAL_STREAM",
  "MANAGERPID",
  "SYSTEMD_EXEC_PID",
];

export const MANAGER_ENVIRONMENT_UNREADABLE =
  "This account's systemd environment (systemctl --user show-environment) could not be read, so whether it sets a variable DeckTerm's start-up reads is not known. Run this command as the service account in a login shell, where systemctl --user works.";

/** How many open terminals are named one by one; the rest are counted. */
export const OPEN_TERMINALS_SHOWN = 10;

/** One open terminal under terminalsLine: its folder and how long ago it
 *  was opened. */
export function openTerminalLine(folder: string, ago: string): string {
  return "  - " + folder + " (opened " + ago + ")";
}

/** "5 minutes ago", "1 hour ago", "3 days ago"; "less than a minute ago". */
export function agoText(openedAt: string, now: Date): string {
  const opened = Date.parse(openedAt);
  if (!Number.isFinite(opened)) return "at a time not recorded";
  const minutes = Math.floor(Math.max(0, now.getTime() - opened) / 60_000);
  const unit = (n: number, word: string) => n + " " + word + (n === 1 ? "" : "s") + " ago";
  if (minutes < 1) return "less than a minute ago";
  if (minutes < 60) return unit(minutes, "minute");
  if (minutes < 48 * 60) return unit(Math.floor(minutes / 60), "hour");
  return unit(Math.floor(minutes / 1440), "day");
}

/** A folder as printed: under the home as ~, control and direction
 *  characters as "?", at most 200 characters. */
function shownFolder(path: string, home: string): string {
  const safe = tilde(path, home).replace(
    /[\u0000-\u001f\u007f-\u009f\u061c\u2028\u2029\u200e\u200f\u202a-\u202e\u2066-\u2069]/g,
    "?",
  );
  return safe.length > 200 ? safe.slice(0, 200) + "…" : safe;
}

/** The lines that say what the restart ends: terminalsLine, then each open
 *  terminal (at most OPEN_TERMINALS_SHOWN), then "and N more". */
export function openTerminalLines(open: Array<{ cwd: string; createdAt: string }>, home: string, now: Date): string[] {
  const lines = [terminalsLine(open.length)];
  for (const terminal of open.slice(0, OPEN_TERMINALS_SHOWN)) {
    lines.push(openTerminalLine(shownFolder(terminal.cwd, home), agoText(terminal.createdAt, now)));
  }
  if (open.length > OPEN_TERMINALS_SHOWN) lines.push("  - and " + (open.length - OPEN_TERMINALS_SHOWN) + " more");
  return lines;
}
export const NEXT_LINE =
  "Next: give every person, the owner included, their own Unix account and link it in Settings, Users (" + GUIDE_LINK_ACCOUNTS + ").";

// ── What the command needs from the machine (tests give stand-ins) ─────────

/** mainPid: the service's main process (0: not running; null or absent:
 *  not read). unsetEnvironment: the unit's UnsetEnvironment= entries. */
export type UnitReading =
  | { ok: true; show: UnitShow; mainPid?: number | null; unsetEnvironment?: string[] }
  | { ok: false; problem: string };

/** The NAMES of this account's systemd environment (never a value). */
export type ManagerEnvironmentReading = { ok: true; names: string[] } | { ok: false };

export type IsolationOnDeps = {
  home: string;
  uid: number;
  euid: number;
  /** The release folder this command runs from. */
  releaseDir: string;
  readUnit: (unit: string) => Promise<UnitReading>;
  /** systemctl --user show-environment, names only. */
  readManagerEnvironment: () => Promise<ManagerEnvironmentReading>;
  /** The no-new-privileges flag of a running process (/proc/<pid>/status). */
  serviceNoNewPrivs?: (pid: number) => NoNewPrivsFact;
  /** /proc/<pid>/cgroup of that process, null when it cannot be read. */
  serviceCgroup?: (pid: number) => string | null;
  /** The root helper's check, as start-up asks it (sudo -n <helper> check --json). */
  brokerCheck: (settings: Record<string, string | undefined>) => Promise<BrokerCheckReport | null>;
  readHelper: (paths: RootHelperPaths) => Promise<RootHelperReading>;
  out: (line: string) => void;
  err: (line: string) => void;
  /** The clock for "opened ... ago" (tests give a fixed one). */
  now?: () => Date;
};

function tilde(path: string, home: string): string {
  if (path === home) return "~";
  return path.startsWith(home + "/") ? "~" + path.slice(home.length) : path;
}

/** The names read from a settings object (property reads and `in` tests),
 *  through a recording wrapper; the values are not changed. */
function recordingReads(values: Record<string, string | undefined>): {
  values: Record<string, string | undefined>;
  read: Set<string>;
} {
  const read = new Set<string>();
  const proxy = new Proxy(values, {
    get(target, name, receiver) {
      if (typeof name === "string") read.add(name);
      return Reflect.get(target, name, receiver);
    },
    has(target, name) {
      if (typeof name === "string") read.add(name);
      return Reflect.has(target, name);
    },
  });
  return { values: proxy, read };
}

/** The same file or folder: two identical path strings are, otherwise links
 *  are followed and a path that cannot be resolved is not the same as
 *  anything. */
async function samePath(a: string, b: string): Promise<boolean> {
  if (a === b) return true;
  const [x, y] = await Promise.all([realpath(a).catch(() => null), realpath(b).catch(() => null)]);
  return x !== null && x === y;
}

/** The refusals of the multiuser gate, and the terminals open now that the
 *  restart ends: those not brokered (the condition start-up's adoption
 *  decision ends a row by, isolation-adoption.ts, A1). */
type OpenTerminal = { cwd: string; createdAt: string };

function gateRefusals(stateDir: string, after: Record<string, string | undefined>, settingsFile: string): { lines: string[]; open: OpenTerminal[] } {
  let db: Database;
  try {
    db = new Database(join(stateDir, "deckterm.db"), { readwrite: true, create: false });
  } catch {
    return {
      lines: [
        "DeckTerm's database was not found in its state folder (" + stateDir + "), so whether someone owns the server cannot be read. Check DECKTERM_STATE_DIR in " + settingsFile + ", start DeckTerm and become the owner, then run this command again.",
      ],
      open: [],
    };
  }
  try {
    db.exec("PRAGMA busy_timeout = 5000");
    db.exec("PRAGMA query_only = 1");
    const tables = new Set(
      (db.query("SELECT name FROM sqlite_master WHERE type = 'table'").all() as Array<{ name: string }>).map((row) => row.name),
    );
    const missing = ["users", "scoped_grants", "terminal_sessions"].filter((name) => !tables.has(name));
    if (missing.length === 0) {
      const columns = new Set(
        (db.query("PRAGMA table_info(terminal_sessions)").all() as Array<{ name: string }>).map((row) => row.name),
      );
      for (const column of ["exec_kind", "os_uid"]) if (!columns.has(column)) missing.push("terminal_sessions." + column);
    }
    if (missing.length > 0) {
      return {
        lines: ["DeckTerm's database has no " + missing.join(", ") + " table, so it is from an older DeckTerm or partly restored. Start this DeckTerm once (it updates the database), then run this command again."],
        open: [],
      };
    }
    const gate = evaluateMultiuserGate(db, after);
    const lines: string[] = [];
    for (const violation of gate.violations) {
      if (violation === "no_owner") lines.push(NO_OWNER_REFUSAL);
      else if (violation === "unreviewed_admin") {
        lines.push(
          gate.unreviewedAdmins.length + " admin(s) are not yet reviewed for per-user isolation (" + gate.unreviewedAdmins.map((user) => user.id).join(", ") +
            "), and DeckTerm refuses isolation until each is. The owner reviews each in Settings, Users (the row marked Needs review), then run this command again.",
        );
      } else if (violation === "unreviewed_wildcard_grants") {
        lines.push(
          gate.wildcardPrincipals.length + " account(s) still hold grants to everything that are not reviewed (" + gate.wildcardPrincipals.map((p) => p.userId).join(", ") +
            "), and DeckTerm refuses isolation until each is. The owner reviews each person in Settings, Users; a grant whose person no longer exists is reviewed with POST /api/grants/review (docs/product-guide.md, \"People and session APIs\"; the fields to send are in docs/plans/2026-07-03-b3-user-provisioning-roles-revocation.md, section 4). Then run this command again.",
        );
      }
      // legacy_bypass_conflict needs DECKTERM_LEGACY_NO_BOOTSTRAP=1, which
      // the command refuses by itself whatever else is set (legacyBypassRefusal).
    }
    const open = (
      db
        .query(
          "SELECT cwd, created_at FROM terminal_sessions WHERE status = 'active' AND (exec_kind IS NOT 'brokered' OR os_uid IS NULL) ORDER BY created_at, id",
        )
        .all() as Array<{ cwd: string; created_at: string }>
    ).map((row) => ({ cwd: String(row.cwd), createdAt: String(row.created_at) }));
    return { lines, open };
  } finally {
    db.close();
  }
}

/** The refusals of the root helper as data; null when it can be asked. */
function helperRefusals(reading: RootHelperReading, release: string): { lines: string[]; ask: boolean; note: string | null } {
  const rootStep = "An administrator runs the root step for isolation from a root-owned copy of the running release " + release + " (" + GUIDE_ROOT_STEP + "), then run this command again.";
  if (reading.owner === "other") {
    return {
      lines: ["The root helper on this server serves another account: one machine holds one root helper, so this DeckTerm cannot use per-user isolation beside it. Use another machine for this DeckTerm, or leave isolation off."],
      ask: false,
      note: null,
    };
  }
  if (reading.owner === "unreadable") return { lines: ["Per-user isolation cannot be checked: " + HELPER_SETTINGS_UNREADABLE + "."], ask: false, note: null };
  if (reading.state === "missing") return { lines: ["The root helper of per-user isolation is not installed on this server. " + rootStep], ask: false, note: null };
  if (reading.owner === "unknown") {
    return {
      lines: ["The root helper's programs are installed, but its settings file (/etc/deckterm/broker.json) is missing or not the one its installer writes, so it serves nobody yet. " + rootStep],
      ask: false,
      note: null,
    };
  }
  if (reading.state === "release-unreadable") {
    return {
      lines: ["This release's own copy of the root helper (scripts/broker in the running release) cannot be read, so the installed helper was not compared with it. Make deckterm-broker, deckterm-capture and deckterm-fs-helper there readable, then run this command again."],
      ask: false,
      note: null,
    };
  }
  if (reading.state === "differs") {
    if (reading.kept?.relation === "newer") {
      return {
        lines: [],
        ask: true,
        note: "The root helper installed on this server is release " + reading.kept.release + "'s copy, newer than " + release + "'s (" + helperNames(reading.differing) + "); it still serves this release.",
      };
    }
    const which =
      reading.kept?.relation === "older"
        ? "is release " + reading.kept.release + "'s copy, older than the running release " + release + "'s (" + helperNames(reading.differing) + ")"
        : "differs from the running release " + release + "'s copy (" + helperNames(reading.differing) + ") and is no kept release's copy";
    return { lines: ["The root helper installed on this server " + which + ". " + rootStep], ask: true, note: null };
  }
  return { lines: [], ask: true, note: null };
}

async function brokerRefusals(report: BrokerCheckReport | null, releaseBrokerDir: string, brokerPath: string, release: string): Promise<string[]> {
  const rootStep = "An administrator runs the root step for isolation from a root-owned copy of the running release " + release + " (" + GUIDE_ROOT_STEP + "), then run this command again.";
  if (!report) {
    return [
      "The root helper did not answer the check DeckTerm runs at start-up (sudo -n " + brokerPath + " check), so DeckTerm would refuse to start with isolation on. " + rootStep,
    ];
  }
  const compatibility = decideBrokerCompatibility(report, REQUIRED_BROKER_PROTOCOL, await hashReleaseBrokerFiles(releaseBrokerDir));
  if (compatibility.decision !== "refuse") return [];
  return [
    compatibility.reason === "broker_too_old"
      ? "The root helper speaks protocol " + report.protocol + "; this release needs protocol " + REQUIRED_BROKER_PROTOCOL + ", so DeckTerm would refuse to start with isolation on. " + rootStep
      : "The root helper speaks protocol " + report.protocol + " and no longer serves anything older than protocol " + report.compatibleFrom + "; this release needs protocol " + REQUIRED_BROKER_PROTOCOL + ", so DeckTerm would refuse to start with isolation on. Upgrade DeckTerm to the release that installed this root helper, or run the root step for isolation from a root-owned copy of the running release " + release + " (" + GUIDE_ROOT_STEP + ").",
  ];
}

export async function runIsolationOn(argv: string[], deps: IsolationOnDeps): Promise<number> {
  if (argv.includes("--help") || argv.includes("-h")) {
    deps.out(USAGE);
    return 0;
  }
  if (argv.length > 0) {
    deps.err(USAGE);
    return 2;
  }
  const refuse = (lines: string[]): number => {
    deps.err(REFUSED_LEAD);
    for (const line of lines) deps.err("  - " + line);
    return 1;
  };
  if (deps.euid === 0) {
    return refuse(["This command never runs as root. Run it as the account DeckTerm runs under: " + ISOLATION_ON_COMMAND]);
  }
  const layout = layoutFor(deps.home);
  const t = (path: string) => tilde(path, deps.home);
  let record;
  try {
    record = await readInstallRecord(layout.installRecord);
  } catch (error) {
    const why = error instanceof RecordError ? error.message.split(deps.home).join("~") : "the install record could not be read";
    return refuse([
      "This command is for a DeckTerm the installer set up, and its record cannot be used: " + why + ". Register a DeckTerm set up by hand first (docs/install-dedicated-server.md, section 11), then run this command again.",
    ]);
  }
  if (!(await samePath(deps.releaseDir, layout.currentLink))) {
    return refuse(["This command must run from the running release, which it checks against. Run: " + ISOLATION_ON_COMMAND]);
  }
  const release = record.version;
  const releaseBrokerDir = join(deps.releaseDir, "scripts", "broker");

  const [unit, manager] = await Promise.all([deps.readUnit(record.unit), deps.readManagerEnvironment()]);
  // What the command cannot see of the settings DeckTerm starts with: these
  // refuse also when DECKTERM_OS_ISOLATION=1 is set already.
  const unseenLines: string[] = [];
  // The no-new-privileges evidence, which must be there before a write.
  const flagLines: string[] = [];
  let noNewPrivileges: NoNewPrivsFact | null = null;
  let runningFlag: { pid: number; fact: NoNewPrivsFact } | null = null;
  const env: Record<string, string | undefined> = Object.create(null);
  const settingsFileExists = await lstat(layout.settingsFile).then(
    () => true,
    () => false,
  );
  if (!settingsFileExists) unseenLines.push(settingsFileMissingRefusal(t(layout.settingsFile)));
  if (!unit.ok) unseenLines.push(unit.problem);
  else {
    if (unit.show.environment === null) {
      unseenLines.push(
        "The Environment= settings of unit " + record.unit + " could not be read exactly, so the settings DeckTerm would start with are not known. Check them with systemctl --user cat " + record.unit + ", then run this command again.",
      );
    } else Object.assign(env, unit.show.environment);
    let readsSettingsFile = false;
    for (const path of unit.show.environmentFiles) {
      if (await samePath(path, layout.settingsFile)) readsSettingsFile = true;
      else unseenLines.push(otherEnvironmentFileRefusal(t(path), record.unit, t(layout.settingsFile)));
    }
    if (!readsSettingsFile) unseenLines.push(settingsFileNotReadByUnitRefusal(record.unit, t(layout.settingsFile)));
    const unset = unit.unsetEnvironment ?? [];
    if (unset.length > 0) unseenLines.push(unsetEnvironmentRefusal(record.unit, unset));
    noNewPrivileges = unitNoNewPrivileges(unit.show.noNewPrivileges);
    if (noNewPrivileges === "unknown") flagLines.push(unitNoNewPrivilegesUnreadable(record.unit));
    // The running service's own flag, which its next start inherits: it
    // must run, its status file must be readable, and after the read the
    // process must still belong to the unit.
    const pid = unit.mainPid ?? 0;
    if (pid <= 0) flagLines.push(serviceNotRunningRefusal(record.unit));
    else {
      const fact = (deps.serviceNoNewPrivs ?? readProcessNoNewPrivs)(pid);
      if (fact === "unknown") flagLines.push(serviceStatusUnreadableRefusal(pid));
      else {
        const cgroup = (deps.serviceCgroup ?? readProcessCgroup)(pid);
        if (cgroup === null || !cgroupNamesUnit(cgroup, record.unit)) flagLines.push(processLeftUnitRefusal(pid, record.unit));
        else {
          runningFlag = { pid, fact };
          if (fact === "set") flagLines.push(runningNoNewPrivsRefusal(pid));
        }
      }
    }
  }
  if (!manager.ok) unseenLines.push(MANAGER_ENVIRONMENT_UNREADABLE);
  // Without the settings file every check below would judge settings that
  // are not DeckTerm's: refuse with what is known.
  if (!settingsFileExists) return refuse([...unseenLines, ...flagLines]);
  env.HOME = deps.home;

  let open: OpenTerminal[] = [];
  let helperNote: string | null = null;
  let outcome;
  try {
    outcome = await switchIsolationOnInSettingsFile({
      envFile: layout.settingsFile,
      env,
      // The write check's fact: set when either place has the flag.
      noNewPrivileges: runningFlag?.fact === "set" ? "set" : noNewPrivileges,
      refusals: async (settings, fileValues) => {
        const after: Record<string, string | undefined> = Object.assign(Object.create(null), settings, ISOLATION_SWITCH_UPDATES);
        const lines = [...unseenLines, ...flagLines];
        if (after.DECKTERM_LEGACY_NO_BOOTSTRAP === "1") {
          lines.push(
            legacyBypassRefusal(fileValues.DECKTERM_LEGACY_NO_BOOTSTRAP === "1" ? t(layout.settingsFile) : unitEnvironmentPlace(record.unit)),
          );
        }
        // The names the start-up check of the settings reads, recorded while
        // it runs (no hand-kept list). HOST and PORT are read through the
        // same wrapper: start-up takes them from the settings too.
        const recorded = recordingReads(after);
        const port = Number.parseInt(recorded.values.PORT || "", 10);
        for (const problem of validateStartupConfig(recorded.values, {
          host: recorded.values.HOST || "127.0.0.1",
          port: Number.isFinite(port) ? port : 0,
          noNewPrivileges,
        })) {
          if (problem.level === "error") lines.push(problemMessage(problem));
        }
        // A variable of this account's systemd environment reaches the
        // service unless the unit or the settings file sets it (both are in
        // `settings`). Every DECKTERM_ name, and every name the check above
        // read, refuses; its value is never read.
        if (manager.ok) {
          for (const name of manager.names) {
            if (name in settings || SERVICE_BASE_VARIABLES.includes(name)) continue;
            if (name.startsWith("DECKTERM_") || recorded.read.has(name)) lines.push(managerVariableRefusal(name, t(layout.settingsFile)));
          }
        }
        // Never resolved against the folder this command runs in.
        const stateDirSetting = after.DECKTERM_STATE_DIR?.trim() || "";
        if (stateDirSetting !== "" && !isAbsolute(stateDirSetting)) {
          lines.push(relativeStateDirRefusal(t(layout.settingsFile)));
        } else {
          const stateDir = stateDirSetting !== "" ? resolve(stateDirSetting) : join(deps.home, ".deckterm");
          const gate = gateRefusals(stateDir, after, t(layout.settingsFile));
          lines.push(...gate.lines);
          open = gate.open;
        }
        const helper = helperRefusals(
          await deps.readHelper({ releaseDir: releaseBrokerDir, uid: deps.uid, kept: { releasesDir: layout.releasesDir, releaseId: release } }),
          release,
        );
        lines.push(...helper.lines);
        helperNote = helper.note;
        if (helper.ask) {
          lines.push(...(await brokerRefusals(await deps.brokerCheck(after), releaseBrokerDir, resolveBrokerPath(after), release)));
        }
        return lines;
      },
    });
  } catch (error) {
    if (error instanceof IsolationSwitchRefusedError) return refuse(error.lines);
    if (error instanceof EnvFileChangedError) return refuse([SETTINGS_CHANGED_REFUSAL]);
    if (error instanceof OnboardingApplyRefusedError) return refuse([error.message.replace(/^Not applied: /, "")]);
    throw error;
  }
  if (outcome.outcome === "already_on") {
    const where = outcome.source === "settings_file" ? t(layout.settingsFile) : unitEnvironmentPlace(record.unit);
    if (unseenLines.length > 0) {
      deps.err(alreadySetButUnseenLead(where));
      for (const line of unseenLines) deps.err("  - " + line);
      return 1;
    }
    deps.out(nothingToDoLine(where));
    return 0;
  }
  deps.out(switchedOnLine(t(layout.settingsFile)));
  deps.out(
    "Checked first, as DeckTerm checks at start-up with isolation on: an owner exists and nobody waits for review, neither the unit nor the running service (process " +
      (runningFlag?.pid ?? "?") +
      ") has the no-new-privileges flag, and the root helper is installed for this account and answers in protocol " +
      REQUIRED_BROKER_PROTOCOL + " or newer.",
  );
  if (helperNote) deps.out(helperNote);
  // What the restart ends comes before the restart line.
  for (const line of openTerminalLines(open, deps.home, deps.now?.() ?? new Date())) deps.out(line);
  if (open.length > 0) deps.out(DETACHED_PROGRAMS_LINE);
  deps.out(RESTART_LEAD);
  deps.out("  systemctl --user restart " + record.unit);
  deps.out(NEXT_LINE);
  return 0;
}

// ── The real machine ───────────────────────────────────────────────────────

async function findOnPath(command: string, path: string | undefined): Promise<string | null> {
  for (const dir of String(path || "").split(delimiter)) {
    if (!dir) continue;
    const candidate = join(dir, command);
    try {
      await access(candidate, constants.X_OK);
      return candidate;
    } catch {
      // the next PATH entry
    }
  }
  return null;
}

/** One systemctl --user call through the account's own systemd, as the
 *  command-line doctor runs it with --unit: only PATH and the two variables
 *  that lead systemctl --user to the user manager, and a time limit. Null
 *  when it could not run, did not answer in time or failed. */
async function systemctlUser(systemctl: string, args: string[]): Promise<string | null> {
  const env: Record<string, string> = { PATH: process.env.PATH || "" };
  for (const name of ["XDG_RUNTIME_DIR", "DBUS_SESSION_BUS_ADDRESS"]) {
    const value = process.env[name];
    if (value) env[name] = value;
  }
  try {
    const proc = Bun.spawn([systemctl, "--user", ...args], {
      stdin: "ignore",
      stdout: "pipe",
      stderr: "ignore",
      env,
    });
    let timedOut = false;
    const timer = setTimeout(() => {
      timedOut = true;
      proc.kill("SIGKILL");
    }, 3_000);
    const [stdout, code] = await Promise.all([new Response(proc.stdout).text(), proc.exited]);
    clearTimeout(timer);
    return timedOut || code !== 0 ? null : stdout;
  } catch {
    return null;
  }
}

/** The unit (its settings and its main process) through the account's own
 *  systemd. */
async function readUnitWithSystemctl(unit: string): Promise<UnitReading> {
  const systemctl = await findOnPath("systemctl", process.env.PATH);
  if (!systemctl) return { ok: false, problem: "systemctl is not on this shell's PATH, so unit " + unit + " was not read. Run this command as the service account in a login shell." };
  const stdout = await systemctlUser(systemctl, ["show", unit, ...UNIT_SHOW_PROPERTIES_FOR_SWITCH.flatMap((p) => ["-p", p])]);
  if (stdout === null) {
    return {
      ok: false,
      problem: "This account's systemd user manager did not answer (systemctl --user show " + unit + "), so the unit was not read. Run this command as the service account in a login shell, where systemctl --user works.",
    };
  }
  const show = parseUnitShow(stdout);
  if (show.loadState !== "loaded") {
    return { ok: false, problem: "Unit " + unit + " is not loaded in this account's systemd, so its settings were not read. Check it with systemctl --user status " + unit + ", then run this command again." };
  }
  return { ok: true, show, mainPid: unitMainPid(stdout), unsetEnvironment: unitUnsetEnvironment(stdout) };
}

/** The names in this account's systemd environment: the text before the
 *  first "=" of each line of systemctl --user show-environment. A value is
 *  never parsed, kept or printed. A line without a valid name makes the whole
 *  answer unreadable. */
export function managerEnvironmentNames(output: string): ManagerEnvironmentReading {
  const names: string[] = [];
  for (const line of output.split("\n")) {
    if (line === "") continue;
    const eq = line.indexOf("=");
    const name = eq > 0 ? line.slice(0, eq) : "";
    if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(name)) return { ok: false };
    names.push(name);
  }
  return { ok: true, names };
}

async function readManagerEnvironmentWithSystemctl(): Promise<ManagerEnvironmentReading> {
  const systemctl = await findOnPath("systemctl", process.env.PATH);
  if (!systemctl) return { ok: false };
  const stdout = await systemctlUser(systemctl, ["show-environment"]);
  return stdout === null ? { ok: false } : managerEnvironmentNames(stdout);
}

if (import.meta.main) {
  const code = await runIsolationOn(process.argv.slice(2), {
    home: process.env.HOME || "",
    uid: process.getuid?.() ?? -1,
    euid: process.geteuid?.() ?? -1,
    releaseDir: resolve(import.meta.dir, ".."),
    readUnit: readUnitWithSystemctl,
    readManagerEnvironment: readManagerEnvironmentWithSystemctl,
    serviceNoNewPrivs: readProcessNoNewPrivs,
    brokerCheck: (settings) => brokerCheckDetailed(settings),
    readHelper: (paths) => readRootHelper(paths),
    out: (line) => console.log(line),
    err: (line) => console.error(line),
  });
  process.exit(code);
}
