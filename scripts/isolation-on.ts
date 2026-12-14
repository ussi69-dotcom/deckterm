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
//   no-new-privileges fact (start-up reads the service's own flag);
// - the multiuser gate (evaluateMultiuserGate): an owner, no unreviewed
//   admin, no unreviewed wildcard grant, no DECKTERM_LEGACY_NO_BOOTSTRAP in
//   effect;
// - the root helper read as data (scripts/root-helper-check.ts): installed,
//   serving this account and this running release's copy (or a newer kept
//   release's, which still serves it);
// - the root helper asked as start-up asks it (sudo -n <helper> check --json)
//   and its protocol decided as start-up decides it
//   (decideBrokerCompatibility, REQUIRED_BROKER_PROTOCOL).
// Every check that fails is one refusal line; with any refusal nothing is
// written and the exit status is 1.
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
import { delimiter, join, resolve } from "node:path";
import { constants } from "node:fs";
import { access } from "node:fs/promises";
import { problemMessage } from "../backend/doctor-rules";
import { unitNoNewPrivileges, type NoNewPrivsFact } from "../backend/no-new-privileges";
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
import { UNIT_SHOW_PROPERTIES, parseUnitShow, type UnitShow } from "../backend/systemd-unit-show";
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
export function nothingToDoLine(settingsFile: string): string {
  return "Nothing to do: per-user isolation is already on (DECKTERM_OS_ISOLATION=1 in " + settingsFile + "); nothing was written.";
}
export function switchedOnLine(settingsFile: string): string {
  return "Per-user isolation is switched on in " + settingsFile + " (DECKTERM_OS_ISOLATION=1); the file keeps its mode. Nothing was restarted.";
}
export const RESTART_LEAD = "It takes effect when DeckTerm restarts. Restart it as this account:";
export function terminalsLine(open: number): string {
  if (open === 0) return "No terminal is open now, so the restart ends none.";
  const these = open === 1 ? "The 1 terminal open now was" : "The " + open + " terminals open now were";
  return (
    these +
    " opened under the service account. The restart ends " + (open === 1 ? "it" : "them") +
    " in DeckTerm, which never gives such a terminal back with isolation on, but " + (open === 1 ? "its shell keeps" : "their shells keep") +
    " running under the service account in DeckTerm's own tmux server, out of sight, until the machine restarts: type exit in each of them before the restart."
  );
}
export const NEXT_LINE =
  "Next: give every person, the owner included, their own Unix account and link it in Settings, Users (" + GUIDE_LINK_ACCOUNTS + ").";

// ── What the command needs from the machine (tests give stand-ins) ─────────

export type UnitReading = { ok: true; show: UnitShow } | { ok: false; problem: string };

export type IsolationOnDeps = {
  home: string;
  uid: number;
  euid: number;
  /** The release folder this command runs from. */
  releaseDir: string;
  readUnit: (unit: string) => Promise<UnitReading>;
  /** The root helper's check, as start-up asks it (sudo -n <helper> check --json). */
  brokerCheck: (settings: Record<string, string | undefined>) => Promise<BrokerCheckReport | null>;
  readHelper: (paths: RootHelperPaths) => Promise<RootHelperReading>;
  out: (line: string) => void;
  err: (line: string) => void;
};

function tilde(path: string, home: string): string {
  if (path === home) return "~";
  return path.startsWith(home + "/") ? "~" + path.slice(home.length) : path;
}

async function sameFolder(a: string, b: string): Promise<boolean> {
  const [x, y] = await Promise.all([realpath(a).catch(() => null), realpath(b).catch(() => null)]);
  return x !== null && x === y;
}

/** The refusals of the multiuser gate, and the number of terminals open now. */
function gateRefusals(stateDir: string, after: Record<string, string | undefined>, settingsFile: string): { lines: string[]; open: number } {
  let db: Database;
  try {
    db = new Database(join(stateDir, "deckterm.db"), { readwrite: true, create: false });
  } catch {
    return {
      lines: [
        "DeckTerm's database was not found in its state folder (" + stateDir + "), so whether someone owns the server cannot be read. Check DECKTERM_STATE_DIR in " + settingsFile + ", start DeckTerm and become the owner, then run this command again.",
      ],
      open: 0,
    };
  }
  try {
    db.exec("PRAGMA busy_timeout = 5000");
    db.exec("PRAGMA query_only = 1");
    const tables = new Set(
      (db.query("SELECT name FROM sqlite_master WHERE type = 'table'").all() as Array<{ name: string }>).map((row) => row.name),
    );
    const missing = ["users", "scoped_grants", "terminal_sessions"].filter((name) => !tables.has(name));
    if (missing.length > 0) {
      return {
        lines: ["DeckTerm's database has no " + missing.join(", ") + " table, so it is from an older DeckTerm or partly restored. Start this DeckTerm once (it updates the database), then run this command again."],
        open: 0,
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
            "), and DeckTerm refuses isolation until each is. The owner reviews each person in Settings, Users; a grant whose person no longer exists is reviewed with POST /api/grants/review (docs/security-model.md, section 9). Then run this command again.",
        );
      } else {
        lines.push(
          "DECKTERM_LEGACY_NO_BOOTSTRAP=1 is in effect (a development or test setting), and it skips the per-person checks isolation relies on, so DeckTerm refuses isolation beside it. Remove DECKTERM_LEGACY_NO_BOOTSTRAP from " + settingsFile + ", then run this command again.",
        );
      }
    }
    const open = (db.query("SELECT COUNT(*) AS n FROM terminal_sessions WHERE status = 'active'").get() as { n: number }).n;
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
  if (!(await sameFolder(deps.releaseDir, layout.currentLink))) {
    return refuse(["This command must run from the running release, which it checks against. Run: " + ISOLATION_ON_COMMAND]);
  }
  const release = record.version;
  const releaseBrokerDir = join(deps.releaseDir, "scripts", "broker");

  const unit = await deps.readUnit(record.unit);
  const unitLines: string[] = [];
  let noNewPrivileges: NoNewPrivsFact | null = null;
  const env: Record<string, string | undefined> = Object.create(null);
  if (!unit.ok) unitLines.push(unit.problem);
  else {
    if (unit.show.environment === null) {
      unitLines.push(
        "The Environment= settings of unit " + record.unit + " could not be read exactly, so the settings DeckTerm would start with are not known. Check them with systemctl --user cat " + record.unit + ", then run this command again.",
      );
    } else Object.assign(env, unit.show.environment);
    noNewPrivileges = unitNoNewPrivileges(unit.show.noNewPrivileges);
  }
  env.HOME = deps.home;

  let open = 0;
  let helperNote: string | null = null;
  let outcome;
  try {
    outcome = await switchIsolationOnInSettingsFile({
      envFile: layout.settingsFile,
      env,
      noNewPrivileges,
      refusals: async (settings) => {
        const after: Record<string, string | undefined> = Object.assign(Object.create(null), settings, ISOLATION_SWITCH_UPDATES);
        const lines = [...unitLines];
        const port = Number.parseInt(after.PORT || "", 10);
        for (const problem of validateStartupConfig(after, {
          host: after.HOST || "127.0.0.1",
          port: Number.isFinite(port) ? port : 0,
          noNewPrivileges,
        })) {
          if (problem.level === "error") lines.push(problemMessage(problem));
        }
        const stateDir = resolve(after.DECKTERM_STATE_DIR?.trim() || join(deps.home, ".deckterm"));
        const gate = gateRefusals(stateDir, after, t(layout.settingsFile));
        lines.push(...gate.lines);
        open = gate.open;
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
    if (error instanceof OnboardingApplyRefusedError) return refuse([error.message.replace(/^Not applied: /, "")]);
    throw error;
  }
  if (outcome.outcome === "already_on") {
    deps.out(nothingToDoLine(t(layout.settingsFile)));
    return 0;
  }
  deps.out(switchedOnLine(t(layout.settingsFile)));
  deps.out(
    "Checked first, as DeckTerm checks at start-up with isolation on: an owner exists and nobody waits for review, the unit does not set NoNewPrivileges, and the root helper is installed for this account and answers in protocol " +
      REQUIRED_BROKER_PROTOCOL + " or newer.",
  );
  if (helperNote) deps.out(helperNote);
  deps.out(RESTART_LEAD);
  deps.out("  systemctl --user restart " + record.unit);
  deps.out(terminalsLine(open));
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

/** The unit through the account's own systemd, as the command-line doctor
 *  reads it with --unit: only PATH and the two variables that lead
 *  systemctl --user to the user manager, and a time limit. */
async function readUnitWithSystemctl(unit: string): Promise<UnitReading> {
  const systemctl = await findOnPath("systemctl", process.env.PATH);
  if (!systemctl) return { ok: false, problem: "systemctl is not on this shell's PATH, so unit " + unit + " was not read. Run this command as the service account in a login shell." };
  const env: Record<string, string> = { PATH: process.env.PATH || "" };
  for (const name of ["XDG_RUNTIME_DIR", "DBUS_SESSION_BUS_ADDRESS"]) {
    const value = process.env[name];
    if (value) env[name] = value;
  }
  try {
    const proc = Bun.spawn([systemctl, "--user", "show", unit, ...UNIT_SHOW_PROPERTIES.flatMap((p) => ["-p", p])], {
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
    if (timedOut || code !== 0) {
      return {
        ok: false,
        problem: "This account's systemd user manager did not answer (systemctl --user show " + unit + "), so the unit was not read. Run this command as the service account in a login shell, where systemctl --user works.",
      };
    }
    const show = parseUnitShow(stdout);
    if (show.loadState !== "loaded") {
      return { ok: false, problem: "Unit " + unit + " is not loaded in this account's systemd, so its settings were not read. Check it with systemctl --user status " + unit + ", then run this command again." };
    }
    return { ok: true, show };
  } catch {
    return { ok: false, problem: "systemctl --user show " + unit + " could not be run, so the unit was not read. Run this command as the service account in a login shell." };
  }
}

if (import.meta.main) {
  const code = await runIsolationOn(process.argv.slice(2), {
    home: process.env.HOME || "",
    uid: process.getuid?.() ?? -1,
    euid: process.geteuid?.() ?? -1,
    releaseDir: resolve(import.meta.dir, ".."),
    readUnit: readUnitWithSystemctl,
    brokerCheck: (settings) => brokerCheckDetailed(settings),
    readHelper: (paths) => readRootHelper(paths),
    out: (line) => console.log(line),
    err: (line) => console.error(line),
  });
  process.exit(code);
}
