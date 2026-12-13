#!/usr/bin/env bun
// DeckTerm command-line doctor (installer plan, slice 5:
// docs/plans/2026-12-12-first-run-and-installer.md). Run it through the
// wrapper the product and the documents call:
//
//   bash scripts/doctor.sh [settings-file] [--unit <name>]
//
// The settings file is the first argument, else (with --unit) the unit's
// EnvironmentFile= when it names exactly one, else DECKTERM_DOCTOR_ENV, else
// .env in the current folder. It is read as data with systemd's rules
// (backend/env-file.ts): nothing in it is sourced, run or expanded. A setting
// the file does not name falls back to the doctor's own environment, as the
// Setup panel's doctor does.
//
// --unit <name> also reads that unit of the account's own systemd
// (`systemctl --user show`, run only from the doctor's own PATH, with a time
// limit): its Environment= values (drop-ins included) count as settings, and
// its NoNewPrivileges= setting is checked against per-user isolation. Without
// --unit nothing is asked of systemd.
//
// It prints every problem in one run, one per line, starting OK:, WARN: or
// FAIL:. Configuration problems come from validateStartupConfig, the check
// start-up uses, so the server, the Setup panel and this command agree. It
// never prints a secret: for values it prints only the bind host, the port
// and the publish mode (when it looks like a mode name); for credential-like
// settings it says present, placeholder or missing.
//
// The running server is found only through runtime.json in the state folder,
// which the server writes once it is bound. Without that file no port is
// probed. The doctor writes no file. Exit: 0 without a FAIL line, 1 with one,
// 2 for a usage error.

import { constants } from "node:fs";
import { access, readFile, stat } from "node:fs/promises";
import { homedir } from "node:os";
import { delimiter, join, resolve } from "node:path";
import { parseEnvFile } from "../backend/env-file";
import {
  isLoopbackBindHost,
  shownHost,
  shownMode,
  validateStartupConfig,
} from "../backend/startup-config";
import {
  SECRET_NAME_PATTERN,
  TMUX_BACKEND_OFF_MESSAGE,
  bunVersionVerdict,
  TMUX_MISSING_MESSAGE,
  isPlaceholderValue,
  multiLineValueMessage,
  portDiffersMessage,
  problemMessage,
  settingPresence,
} from "../backend/doctor-rules";
import {
  askTmuxClipboardRefusal,
  askTmuxServerVersion,
  parseTmuxVersion,
  tmuxClipboardMessage,
  tmuxSplitMessage,
  tmuxVersionVerdict,
} from "../backend/tmux-version";
import { getTmuxSocketPath, resolveTmuxSessionNamespace } from "../backend/tmux-session-names";
import { RUNTIME_FILE, readRuntimeFile } from "../backend/services/runtime-file";
import { UNIT_SHOW_PROPERTIES, checkedUnitName, parseUnitShow, type UnitShow } from "../backend/systemd-unit-show";
import { NO_NEW_PRIVILEGES_NOTE, unitNoNewPrivileges } from "../backend/no-new-privileges";

const USAGE = "usage: bash scripts/doctor.sh [settings-file] [--unit <name>]";

const args = process.argv.slice(2);
if (args.includes("--help") || args.includes("-h")) {
  console.log(USAGE);
  process.exit(0);
}
const positional: string[] = [];
let unitArg: string | null = null;
for (let i = 0; i < args.length; i++) {
  const arg = args[i];
  if (arg === "--unit" && unitArg === null && i + 1 < args.length) {
    unitArg = args[++i];
  } else if (arg.startsWith("-")) {
    console.error(USAGE);
    process.exit(2);
  } else {
    positional.push(arg);
  }
}
if (positional.length > 1) {
  console.error(USAGE);
  process.exit(2);
}
// The unit name is checked before anything runs, and a refused name is not
// echoed.
const unit = unitArg === null ? null : checkedUnitName(unitArg);
if (unitArg !== null && !unit) {
  console.error(
    "the unit name was refused: use only letters, digits and _ . : @ - (for example deckterm.service)",
  );
  console.error(USAGE);
  process.exit(2);
}

const inherited = process.env as Record<string, string | undefined>;

let failed = false;
const ok = (message: string) => console.log(`OK: ${message}`);
const warn = (message: string) => console.log(`WARN: ${message}`);
const fail = (message: string) => {
  failed = true;
  console.log(`FAIL: ${message}`);
};

async function findOnPath(command: string, path: string | undefined): Promise<string | null> {
  for (const dir of String(path || "").split(delimiter)) {
    if (!dir) continue;
    const candidate = join(dir, command);
    try {
      await access(candidate, constants.X_OK);
      return candidate;
    } catch {
      // Try the next PATH entry.
    }
  }
  return null;
}

/** Runs a program with a fixed environment and a time limit; never throws. */
async function commandResult(
  binary: string,
  argv: string[],
  env: Record<string, string>,
): Promise<{ exitCode: number | null; stdout: string; timedOut: boolean }> {
  try {
    const proc = Bun.spawn([binary, ...argv], { stdin: "ignore", stdout: "pipe", stderr: "ignore", env });
    let timedOut = false;
    const timer = setTimeout(() => {
      timedOut = true;
      proc.kill("SIGKILL");
    }, 3_000);
    const [stdout, exitCode] = await Promise.all([new Response(proc.stdout).text(), proc.exited]);
    clearTimeout(timer);
    return { exitCode: timedOut ? null : exitCode, stdout, timedOut };
  } catch {
    return { exitCode: null, stdout: "", timedOut: false };
  }
}

async function commandOutput(binary: string, argv: string[], path: string): Promise<string> {
  try {
    const proc = Bun.spawn([binary, ...argv], {
      stdout: "pipe",
      stderr: "pipe",
      env: { PATH: path },
    });
    const timer = setTimeout(() => proc.kill(), 3_000);
    const [stdout] = await Promise.all([new Response(proc.stdout).text(), proc.exited]);
    clearTimeout(timer);
    return stdout;
  } catch {
    return "";
  }
}

function processIsRunning(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (err: any) {
    return err?.code === "EPERM";
  }
}

// --- The unit, through the account's own systemd (--unit only) ------------
// systemctl is run only from the doctor's own PATH. It gets that PATH and the
// two variables that lead `systemctl --user` to the account's user manager,
// nothing else. A problem here is one FAIL line; the doctor then goes on with
// the settings file alone.
let unitShow: UnitShow | null = null;
let unitProblem: string | null = null;
if (unit) {
  const systemctl = await findOnPath("systemctl", inherited.PATH);
  if (!systemctl) {
    unitProblem = `systemctl is not on the doctor's PATH, so unit ${unit} was not read; the checks below use the settings file alone`;
  } else {
    const env: Record<string, string> = { PATH: inherited.PATH || "" };
    for (const name of ["XDG_RUNTIME_DIR", "DBUS_SESSION_BUS_ADDRESS"]) {
      const value = inherited[name];
      if (value) env[name] = value;
    }
    const run = await commandResult(
      systemctl,
      ["--user", "show", unit, ...UNIT_SHOW_PROPERTIES.flatMap((property) => ["-p", property])],
      env,
    );
    if (run.timedOut) {
      unitProblem = `systemctl --user show did not answer within 3 seconds, so unit ${unit} was not read; the checks below use the settings file alone`;
    } else if (run.exitCode !== 0) {
      unitProblem = `this account's systemd user manager could not be reached (systemctl --user show exited ${run.exitCode ?? "abnormally"}), so unit ${unit} was not read; run the doctor as the service account in a login session. The checks below use the settings file alone`;
    } else {
      const shown = parseUnitShow(run.stdout);
      if (shown.loadState === "loaded") unitShow = shown;
      else {
        const state = /^[a-z-]{1,32}$/.test(shown.loadState ?? "") ? shown.loadState : "unknown";
        unitProblem =
          state === "not-found"
            ? `unit ${unit} does not exist in this account's systemd (systemctl --user show says LoadState=not-found); check the name with systemctl --user list-unit-files. The checks below use the settings file alone`
            : `unit ${unit} is not loaded (LoadState=${state}), so its settings were not read; the checks below use the settings file alone`;
      }
    }
  }
}
// The unit's Environment= values: null when not read or not readable exactly.
const unitValues: Record<string, string> | null = unitShow?.environment ?? null;
const unitFiles = unitShow?.environmentFiles ?? [];

// The settings file: the argument, else the unit's one EnvironmentFile=, else
// DECKTERM_DOCTOR_ENV, else .env here.
const settingsFile = resolve(
  positional[0] ||
    (unitFiles.length === 1 ? unitFiles[0] : "") ||
    inherited.DECKTERM_DOCTOR_ENV?.trim() ||
    ".env",
);

// --- The settings file, as data -------------------------------------------
let fileValues: Record<string, string> = Object.create(null);
let fileEntries: Array<{ key: string; value: string; line: number }> = [];
let fileKeys: string[] = [];
let fileFound = false;
let fileUnreadable = false;
let ignoredLines: Array<{ line: number; reason: string }> = [];
try {
  const parsed = parseEnvFile(await readFile(settingsFile, "utf8"));
  fileValues = parsed.values;
  fileEntries = parsed.entries;
  fileKeys = [...new Set(parsed.entries.map((entry) => entry.key))];
  ignoredLines = parsed.ignored;
  fileFound = true;
} catch (err: any) {
  fileUnreadable = err?.code !== "ENOENT";
}

// No prototype: a setting named __proto__ or toString is an ordinary name.
// When the unit and the settings file both set a name, the file wins: systemd
// applies EnvironmentFile= after Environment= ("Settings from these files
// override settings made with Environment=", systemd.exec(5), EnvironmentFile=).
// That holds when the file is the unit's EnvironmentFile=; a warning below
// says when it is not.
const values: Record<string, string | undefined> = Object.assign(
  Object.create(null),
  inherited,
  unitValues ?? {},
  fileValues,
);
// Programs are run only from the doctor's own PATH. A PATH in the settings
// file is used to look a program up, never to run one; nor is a PATH the
// unit sets, unless the program it finds is the one on the doctor's own PATH.
const ownPath = inherited.PATH || "";
const fileSetsPath = Object.hasOwn(fileValues, "PATH");
const unitSetsPath = !fileSetsPath && unitValues !== null && Object.hasOwn(unitValues, "PATH");
const host = values.HOST || "127.0.0.1";
const portText = values.PORT || "4174";
const portValid = /^\d{1,5}$/.test(portText) && Number(portText) <= 65535;
const port = portValid ? Number(portText) : Number.NaN;
const mode = values.DECKTERM_PUBLISH_MODE || "";

// The first line names the sources, so two runs can be told apart.
console.log(`DeckTerm doctor: read the settings file ${settingsFile}${unit ? ` and the systemd user unit ${unit}` : ""}`);
console.log(`settings_file=${settingsFile}`);
if (unit) console.log(`unit=${unit}`);
console.log(`host=${shownHost(host)}`);
console.log(`port=${portValid ? portText : "(value not shown: it is not a port number)"}`);
console.log(`publish_mode=${shownMode(mode || "local")}`);

// Credential-like settings: present, placeholder or missing, never the value.
// The two Cloudflare Access values are used only with Cloudflare Access
// (CF_ACCESS_REQUIRED=1, or publish mode cloudflare-access or the older
// cloudflare). In any other way in (one person through a tunnel, company
// sign-in, ...) a missing one is not mentioned, and a set one is marked as
// not used, so nothing reads as missing that the server does not need.
const CF_ACCESS_NAMES = ["CF_ACCESS_TEAM_NAME", "CF_ACCESS_AUD"];
const cfAccessUsed = values.CF_ACCESS_REQUIRED === "1" || mode === "cloudflare-access" || mode === "cloudflare";
const secretNames = [
  ...new Set([
    ...CF_ACCESS_NAMES,
    ...[...fileKeys, ...Object.keys(unitValues ?? {})].filter((key) => SECRET_NAME_PATTERN.test(key)),
  ]),
];
const settingLines: string[] = [];
for (const name of secretNames) {
  const presence = settingPresence(values[name]);
  if (cfAccessUsed || !CF_ACCESS_NAMES.includes(name)) settingLines.push(`  ${name}: ${presence}`);
  else if (presence !== "missing") settingLines.push(`  ${name}: ${presence} (not used in this mode)`);
}
if (settingLines.length) {
  console.log("settings (values not shown):");
  for (const line of settingLines) console.log(line);
}

// --- The unit: names and verdicts only ------------------------------------
if (unitProblem) fail(unitProblem);
if (unitShow) {
  if (unitValues === null) {
    warn(
      `the Environment= answer of unit ${unit} could not be read exactly (it runs over several lines or is not in the form systemctl prints), so none of its values were used`,
    );
  } else {
    const names = Object.keys(unitValues).sort();
    console.log(`unit_settings=${names.length ? names.join(",") : "(none)"}`);
    const both = names.filter((name) => Object.hasOwn(fileValues, name));
    if (both.length) {
      console.log(`settings_file_wins=${both.join(",")} (set by both; systemd applies EnvironmentFile= after Environment=)`);
    }
  }
  if (unitFiles.length > 1 && !positional[0]) {
    warn(
      `unit ${unit} names ${unitFiles.length} settings files (EnvironmentFile=); the doctor read only one, so give the one to check as the first argument`,
    );
  } else if (unitFiles.length > 0 && !unitFiles.some((path) => resolve(path) === settingsFile)) {
    warn(
      `the settings file is not an EnvironmentFile= of unit ${unit}, so the service does not read it; check the file the unit names`,
    );
  }
}

if (fileUnreadable) fail(`settings file could not be read: ${settingsFile}`);
else if (!fileFound) warn(`settings file not found: ${settingsFile}`);
for (const ignored of ignoredLines) {
  warn(
    ignored.reason === "invalid_name"
      ? `settings file line ${ignored.line} is ignored by systemd: the name before "=" is not letters, digits and _ (an "export " prefix is not allowed)`
      : `settings file line ${ignored.line} is ignored by systemd: it has no "="`,
  );
}
if (!portValid) fail("PORT is not a port number from 0 to 65535");
// A value with a line break almost always means a quote that is not closed
// and swallowed the following lines (which may hold a secret): name the
// setting and its line, never the value.
for (const entry of fileEntries) {
  if (/[\r\n]/.test(entry.value)) fail(multiLineValueMessage(entry.key, entry.line));
}
if (fileSetsPath) {
  warn(
    "the settings file sets PATH: the service gets that PATH only if its unit passes this file, and the doctor runs no program found through it (tools are only looked up there)",
  );
}

// --- Configuration: the start-up check ------------------------------------
// With --unit, the unit's NoNewPrivileges= setting is the fact start-up
// would read from the service's own flag (this shell's flag says nothing
// about the service). Without --unit there is no such fact.
const noNewPrivileges = unitShow ? unitNoNewPrivileges(unitShow.noNewPrivileges) : null;
for (const problem of validateStartupConfig(values, { host, port: portValid ? port : 0, noNewPrivileges })) {
  if (problem.level === "error") fail(problemMessage(problem));
  else warn(problemMessage(problem));
}
if (noNewPrivileges === "set" && values.DECKTERM_OS_ISOLATION !== "1") ok(NO_NEW_PRIVILEGES_NOTE);

for (const key of fileKeys) {
  if (isPlaceholderValue(fileValues[key] ?? "")) {
    fail(`${key} still holds an example value (a placeholder from .env.example or a guide); set the real value`);
  }
}

// --- Exposure and the tools the publish mode needs ------------------------
const cloudflareMode = mode === "cloudflare" || mode === "cloudflare-tunnel" || mode === "cloudflare-access";
if (host === "0.0.0.0") warn("HOST=0.0.0.0 exposes DeckTerm on every interface");
if ((cloudflareMode || mode === "nginx") && !isLoopbackBindHost(host)) {
  fail(`DECKTERM_PUBLISH_MODE=${mode} requires HOST=127.0.0.1`);
}
if (cloudflareMode && !(await findOnPath("cloudflared", values.PATH))) {
  fail(`DECKTERM_PUBLISH_MODE=${mode} but cloudflared is not installed`);
}
if (mode === "cloudflare-tunnel" && values.CF_ACCESS_REQUIRED === "1") {
  warn("DECKTERM_PUBLISH_MODE=cloudflare-tunnel sets CF_ACCESS_REQUIRED=1; switch to cloudflare-access for strict server-side validation");
}
if (mode === "nginx" && !(await findOnPath("nginx", values.PATH))) {
  fail("DECKTERM_PUBLISH_MODE=nginx but nginx is not installed");
}
if (mode === "direct") {
  warn("direct publishing exposes the Bun app port; prefer a cloudflare-* or nginx mode");
}

// The state folder (the server's default when the settings name none): it
// holds the tmux socket and runtime.json.
const stateDirFromSettings = values.DECKTERM_STATE_DIR?.trim();
const stateDir = stateDirFromSettings || join(values.HOME || homedir(), ".deckterm");

// --- tmux, from the PATH the service gets ---------------------------------
if (values.TMUX_BACKEND === "1") {
  const tmux = await findOnPath("tmux", values.PATH);
  if (!tmux) fail(TMUX_MISSING_MESSAGE);
  else if (fileSetsPath) {
    warn(
      "tmux version was not checked: tmux was found through the PATH the settings file sets, and the doctor does not run programs found that way",
    );
  } else if (unitSetsPath && tmux !== (await findOnPath("tmux", ownPath))) {
    warn(
      "tmux version was not checked: the tmux first on the PATH the unit sets is not the one first on the doctor's own PATH, and the doctor does not run programs found only through the unit's PATH",
    );
  } else {
    const versionOutput = await commandOutput(tmux, ["-V"], ownPath);
    const verdict = tmuxVersionVerdict(versionOutput);
    if (!verdict) warn("could not read the tmux version (tmux -V printed something unexpected); DeckTerm needs tmux 3.4 or newer");
    else if (verdict.status === "failed") fail(verdict.message);
    else ok(verdict.message);
    // A tmux server already running on DeckTerm's own socket with another
    // version (installer plan slice 9). It is only asked, never touched.
    const clientVersion = parseTmuxVersion(versionOutput);
    if (clientVersion) {
      const split = tmuxSplitMessage(
        clientVersion,
        await askTmuxServerVersion({
          binary: tmux,
          socketPath: getTmuxSocketPath({
            namespace: resolveTmuxSessionNamespace({
              namespace: values.TMUX_SESSION_NAMESPACE,
              port: values.PORT,
            }),
            stateDir,
          }),
          env: { PATH: ownPath },
        }),
      );
      if (split) warn(split);
      // S12b: a tmux that cannot refuse a program's clipboard read runs with
      // set-clipboard external (the same line start-up logs). Asked of the
      // program through a throwaway server, never DeckTerm's own.
      const clipboard = tmuxClipboardMessage(
        await askTmuxClipboardRefusal({ binary: tmux, env: { PATH: ownPath } }),
      );
      if (clipboard) warn(clipboard);
    }
  }
} else {
  warn(TMUX_BACKEND_OFF_MESSAGE);
}

// --- Bun: the version this release pins (.bun-version) --------------------
{
  const pinnedText = await readFile(join(import.meta.dir, "..", ".bun-version"), "utf8").catch(() => "");
  const pinned = /^\d+\.\d+\.\d+$/.test(pinnedText.trim()) ? pinnedText.trim() : null;
  const verdict = bunVersionVerdict(Bun.version, pinned);
  if (verdict.status === "ok") ok(verdict.message);
  else warn(verdict.message);
}

// --- Allowed roots (the paths themselves are not printed) -----------------
const roots = String(values.ALLOWED_FILE_ROOTS || "")
  .split(",")
  .map((root) => root.trim())
  .filter(Boolean);
if (roots.length === 0) {
  warn("ALLOWED_FILE_ROOTS is empty; file and git APIs will fall back to the runtime home");
}
for (const [index, root] of roots.entries()) {
  const isDir = await stat(root).then((s) => s.isDirectory()).catch(() => false);
  if (!isDir) fail(`ALLOWED_FILE_ROOTS entry ${index + 1} of ${roots.length} does not exist or is not a folder`);
}

// --- The running server, only through runtime.json ------------------------
console.log(
  `state_folder=${stateDirFromSettings ? "from DECKTERM_STATE_DIR" : "default (~/.deckterm)"}`,
);
const runtime = await readRuntimeFile(stateDir);
if (runtime.status === "missing") {
  warn(
    `no ${RUNTIME_FILE} in the state folder, so no running server was found and no port was probed (the server writes it once it is bound)`,
  );
} else if (runtime.status === "invalid") {
  fail(`${RUNTIME_FILE} in the state folder is not valid; restart the server to rewrite it`);
} else if (!processIsRunning(runtime.info.pid)) {
  warn(
    `the server recorded in ${RUNTIME_FILE} (process ${runtime.info.pid}) is not running, so no port was probed`,
  );
} else {
  const running = runtime.info;
  console.log(`running_host=${running.host}`);
  console.log(`running_port=${running.port}`);
  if (portValid && String(running.port) !== String(port)) {
    warn(portDiffersMessage(String(port), String(running.port)));
  }
  const probeHost =
    running.host === "0.0.0.0" || running.host === ""
      ? "127.0.0.1"
      : running.host === "::"
        ? "::1"
        : running.host;
  const url = `http://${probeHost.includes(":") ? `[${probeHost.replace(/^\[|\]$/g, "")}]` : probeHost}:${running.port}/api/health`;
  try {
    const res = await fetch(url, { signal: AbortSignal.timeout(3_000) });
    const health = (await res.json().catch(() => null)) as { status?: string; release?: string } | null;
    if (res.status === 503 && health?.status === "failing") {
      // Audit item R2: a server check fails (database, state folder, tmux
      // server or root helper). Which one is not in the health answer; it is
      // in Setup (the server-health line, administrators only) and in the
      // service journal on a [health] line.
      fail(
        `the server on port ${running.port} reports a failing check (HTTP 503): an administrator sees which in Setup (server-health), and the service journal names it on a [health] line`,
      );
    } else if (!res.ok || health?.status !== "ok") {
      fail(`health endpoint on port ${running.port} did not answer ok (HTTP ${res.status})`);
    } else if (running.release && health.release !== running.release) {
      fail(
        `another program answers on port ${running.port}: its health answer does not name release ${running.release}, which ${RUNTIME_FILE} records, so it is not this server`,
      );
    } else {
      ok(`health endpoint responded on port ${running.port}${health.release ? ` (release ${health.release})` : ""}`);
    }
  } catch {
    fail(`health endpoint did not respond on port ${running.port}`);
  }
}

if (failed) process.exit(1);
ok("doctor checks completed");
