// Checked settings (audit of 11 December, item R2; plan note
// docs/plans/2026-12-12-operator-visibility.md).
//
// Every number, choice and optional path DeckTerm reads from its environment is listed
// here once, with the values it accepts. Start-up runs checkSettings through
// validateStartupConfig (backend/startup-config.ts), so a value that cannot be
// read refuses the start with one plain line that names the setting, what is
// wrong with the value and the form it accepts; the installer and the doctors
// run the same check. A typo can therefore no longer remove a limit: before
// this module, "2O" for a terminal cap read as "no cap".
//
// The readers below (readNumberSetting, numberSettingOrDefault) are what the
// server uses at its parse sites. They never return NaN: a value that did not
// pass the check (which only happens when the server is built without its
// start-up, as in tests) reads as the documented default.
//
// Settings checked elsewhere are not repeated here: DECKTERM_PUBLISH_MODE,
// HOST and TRUSTED_ORIGINS (startup-config.ts), the company sign-in settings
// DECKTERM_OIDC_*, DECKTERM_SESSION_* and DECKTERM_SIGNIN_GATE_ADDRESSES
// (services/oidc-config.ts, only when company sign-in is on; the gate list is
// a list of addresses, not a number or a choice), DECKTERM_RUNTIME_ENV (an
// open value: anything but development, ci or test is a real server) and
// DECKTERM_BACKUP_KEEP, which only scripts/backup-state.sh reads.

import { homedir } from "node:os";
import { isAbsolute, join, resolve } from "node:path";
import type { StartupProblem } from "./startup-config";
import { HOST_READER_STATE_FILE } from "./services/host-monitor-pause";
import { readPushExtraHosts } from "./services/push-endpoint-hosts";

type Env = Record<string, string | undefined>;

export type NumberSetting = {
  kind: "integer" | "number";
  name: string;
  /** Lowest accepted value; a function when it depends on other settings. */
  min: number | ((env: Env) => number);
  max: number;
  /** The value when the setting is unset or empty; null: "off" or "never". */
  default: number | null | ((env: Env) => number);
  /** Plain words for the default, for messages and the documents. */
  defaultText: string;
  /** What 0 means, when 0 is accepted and special. */
  zeroMeans?: string;
  meaning: string;
};

export type SwitchSetting = {
  kind: "switch";
  name: string;
  meaning: string;
};

export type ListSetting = {
  kind: "list";
  name: string;
  allowed: readonly string[];
  defaultText: string;
  meaning: string;
};

/** One word out of a few. */
export type ChoiceSetting = {
  kind: "choice";
  name: string;
  allowed: readonly string[];
  /** The value when the setting is unset or empty. */
  default: string;
  meaning: string;
};

/** One folder by its absolute path; unset or empty: none. Whether it is there is not checked. */
export type FolderSetting = {
  kind: "folder";
  name: string;
  meaning: string;
};

/** One file by its absolute path; unset or empty: none. Whether it is there is not checked. */
export type FileSetting = {
  kind: "file";
  name: string;
  meaning: string;
  /** What it means to leave the line out, behind "or remove the line to". */
  without: string;
};

export type Setting = NumberSetting | SwitchSetting | ListSetting | ChoiceSetting | FolderSetting | FileSetting;

const DAY_MS = 24 * 60 * 60 * 1000;

function int(
  name: string,
  min: NumberSetting["min"],
  max: number,
  def: NumberSetting["default"],
  defaultText: string,
  meaning: string,
  zeroMeans?: string,
): NumberSetting {
  return { kind: "integer", name, min, max, default: def, defaultText, meaning, zeroMeans };
}

function sw(name: string, meaning: string): SwitchSetting {
  return { kind: "switch", name, meaning };
}

/** Every checked setting, in the order the documents list them. */
export const SETTINGS: readonly Setting[] = [
  int("PORT", 0, 65535, 4174, "4174", "HTTP port", "any free port (tests only)"),
  int("OPENCODE_WEB_MAX_TERMINALS", 1, 10_000, 40, "40", "terminals on the whole server"),
  int("MAX_TERMINALS_PER_USER", 1, 10_000, 10, "10", "terminals per person"),
  int(
    "OPENCODE_WEB_TERMINAL_RATE_LIMIT_WINDOW_MS",
    1_000,
    DAY_MS,
    60_000,
    "60000",
    "window of the terminal-create rate limit, in milliseconds",
  ),
  int(
    "OPENCODE_WEB_TERMINAL_RATE_LIMIT_MAX_REQUESTS",
    1,
    1_000_000,
    40,
    "40",
    "terminal creates per window (the per-person default)",
  ),
  int(
    "TERMINAL_RATE_LIMIT_PER_USER_MAX",
    1,
    1_000_000,
    (env) => numberSettingOrDefault(env, "OPENCODE_WEB_TERMINAL_RATE_LIMIT_MAX_REQUESTS"),
    "OPENCODE_WEB_TERMINAL_RATE_LIMIT_MAX_REQUESTS",
    "terminal creates per person per window",
  ),
  int(
    "TERMINAL_RATE_LIMIT_GLOBAL_MAX",
    1,
    1_000_000,
    (env) => 4 * numberSettingOrDefault(env, "TERMINAL_RATE_LIMIT_PER_USER_MAX"),
    "4 times the per-person value",
    "terminal creates on the whole server per window (never below the per-person value)",
  ),
  {
    kind: "number",
    name: "TERMINAL_IDLE_TIMEOUT_MS",
    min: 0,
    max: 365 * DAY_MS,
    default: null,
    defaultText: "unset (never)",
    zeroMeans: "never",
    meaning: "end an attached terminal after this many milliseconds with no input and no output",
  },
  {
    kind: "number",
    name: "DECKTERM_ORPHAN_TTL_HOURS",
    min: 0,
    max: 8_760,
    default: null,
    defaultText: "unset (never)",
    zeroMeans: "never",
    meaning: "end a detached terminal after this many hours with no input and no output",
  },
  int(
    "DECKTERM_TAB_CLOSE_GRACE_MS",
    (env) => (env.DECKTERM_RUNTIME_ENV === "development" ? 250 : 10_000),
    30 * DAY_MS,
    15 * 60 * 1000,
    "900000",
    "how long a tab closed with its X can be restored, in milliseconds (at least 10000 outside development)",
  ),
  int("SCROLLBACK_MAX_LINES", 1, 1_000_000, 2000, "2000", "lines replayed on reconnect"),
  int(
    "SCROLLBACK_MAX_BYTES",
    1024,
    256 * 1024 * 1024,
    1024 * 1024,
    "1048576",
    "bytes replayed on reconnect",
  ),
  int(
    "AGENT_RESPONDING_IDLE_MS",
    10,
    600_000,
    700,
    "700",
    "quiet time after which an agent badge stops showing responding, in milliseconds",
  ),
  int(
    "CLAUDE_AGENT_RESPONDING_IDLE_MS",
    10,
    600_000,
    (env) => Math.max(numberSettingOrDefault(env, "AGENT_RESPONDING_IDLE_MS"), 3000),
    "the larger of AGENT_RESPONDING_IDLE_MS and 3000",
    "the same for Claude",
  ),
  int(
    "DECKTERM_TERMINAL_LIST_ENDED_LIMIT",
    0,
    1_000,
    10,
    "10",
    "ended sessions listed in the sessions drawer",
    "active sessions only",
  ),
  int("DECKTERM_TASK_MAX_ROUNDS", 1, 100, 5, "5", "worker and judge rounds of a task"),
  int(
    "DECKTERM_STARTUP_TMUX_TIMEOUT_MS",
    100,
    600_000,
    15_000,
    "15000",
    "how long start-up waits for the tmux server, in milliseconds",
  ),
  int(
    "DECKTERM_EVENT_RETENTION_DAYS",
    0,
    3_650,
    30,
    "30",
    "days terminal events are kept",
    "prune every event that is not live",
  ),
  int(
    "DECKTERM_SESSION_RETENTION_DAYS",
    0,
    3_650,
    30,
    "30",
    "days ended session rows are kept",
    "prune every ended session",
  ),
  int(
    "DECKTERM_STATE_EVENT_RETENTION_DAYS",
    0,
    3_650,
    2,
    "2",
    "days replay-only state events are kept",
    "prune them all",
  ),
  int(
    "DECKTERM_BOOTSTRAP_TOKEN_TTL_MS",
    0,
    30 * DAY_MS,
    60 * 60 * 1000,
    "3600000 (one hour)",
    "how long a setup token is valid, in milliseconds",
    "never expires",
  ),
  int(
    "DECKTERM_ISOLATION_PER_UID_CAP",
    1,
    1_000,
    8,
    "8",
    "file, git and search operations at once per person under isolation",
  ),
  int(
    "DECKTERM_ISOLATION_GLOBAL_CAP",
    1,
    100_000,
    64,
    "64",
    "the same for the whole server",
  ),
  int(
    "DECKTERM_MIN_UID",
    1,
    2_147_483_647,
    1000,
    "1000",
    "lowest user id a person's Unix account may have",
  ),
  int(
    "DECKTERM_SHUTDOWN_GRACE_MS",
    0,
    60_000,
    5_000,
    "5000",
    "how long a stop waits for requests and writes in flight, in milliseconds (keep it below the unit's TimeoutStopSec)",
    "stop at once",
  ),
  int(
    "DECKTERM_PIPE_LOG_MAX_MB",
    1,
    1024 * 1024,
    16,
    "16",
    "disk space one tmux terminal's pipe log (the copy of its output DeckTerm reads for markers and notifications) may use before the part the server has already read is freed, in MiB",
  ),
  int(
    "DECKTERM_HEALTH_MIN_FREE_MB",
    0,
    16 * 1024 * 1024,
    512,
    "512",
    "free space in the state folder below which the health check reports degraded, in MiB",
    "no floor",
  ),
  sw("TMUX_BACKEND", "keep every terminal in tmux"),
  sw("TMUX_REQUIRE_EXTERNAL_SERVER", "never start the tmux server from the service"),
  sw("OPENCODE_WEB_DEBUG", "debug logging"),
  sw("CF_ACCESS_REQUIRED", "every request needs a valid Cloudflare Access token"),
  sw("DECKTERM_OS_ISOLATION", "per-user isolation"),
  sw("DECKTERM_TRUSTED_TEAM", "the trusted-team declaration"),
  sw("DECKTERM_RETENTION_DISABLED", "turn the retention job off"),
  sw("DECKTERM_ALLOW_ROOT_FILESYSTEM", "allow / itself in ALLOWED_FILE_ROOTS"),
  sw(
    "DECKTERM_DANGEROUSLY_TRUST_PROXY_HEADERS",
    "let cloudflare-tunnel bind an address that is not loopback",
  ),
  sw(
    "DECKTERM_LEGACY_NO_BOOTSTRAP",
    "switch database authorization off (development, CI and tests only)",
  ),
  {
    kind: "list",
    name: "DECKTERM_TASK_PROVIDERS",
    allowed: ["codex", "claude"],
    defaultText: "codex,claude",
    meaning: "agents tasks may use",
  },
  {
    kind: "choice",
    name: "DECKTERM_HOST_MONITOR",
    allowed: ["off", "auto", "synthetic"],
    default: "off",
    meaning:
      "the host monitor: off, the server's own figures and its GPUs (auto), or example figures (synthetic)",
  },
  int(
    "DECKTERM_HOST_MONITOR_INTERVAL_MS",
    1_000,
    60_000,
    5_000,
    "5000",
    "time between two samples of the host monitor, in milliseconds",
  ),
  {
    kind: "choice",
    name: "DECKTERM_HOST_MONITOR_ENGINES",
    allowed: ["off", "auto"],
    default: "off",
    meaning:
      "whether the host monitor asks the inference engines on the cards for their own figures (auto) or asks no engine anything (off)",
  },
  {
    kind: "choice",
    name: "DECKTERM_HOST_MONITOR_GROUPS",
    allowed: ["off", "auto"],
    default: "auto",
    meaning:
      "whether the host monitor reads which accounts, services and containers use the server (auto) or reads nothing of it (off)",
  },
  {
    kind: "choice",
    name: "DECKTERM_HOST_MONITOR_HEALTH",
    allowed: ["off", "auto"],
    default: "auto",
    meaning:
      "whether the host monitor reads what the system reports about the machine, such as temperatures and software arrays (auto), or reads nothing of it (off)",
  },
  {
    kind: "folder",
    name: "DECKTERM_HOST_MONITOR_RUN_RECORDS",
    meaning: "the folder in which a harness keeps its records of the engine runs it started",
  },
  {
    kind: "file",
    name: "DECKTERM_HOST_MONITOR_QUIET_FILE",
    meaning: "the file by which the host pauses the host monitor while it is there",
    without: "have no pause file",
  },
  {
    kind: "file",
    name: "DECKTERM_HOST_MONITOR_SLOT_FILE",
    meaning: "the file in which the host says who has reserved the cards, for what and until when",
    without: "have no slot file",
  },
  {
    kind: "choice",
    name: "DECKTERM_HOST_SERVICES",
    allowed: ["off", "example", "preview", "act"],
    default: "off",
    meaning:
      "the services that the host defines, in the host monitor: off, example services (example), the host's helper asked for its list and for previews (preview), or also to start, stop and restart (act)",
  },
  {
    kind: "file",
    name: "DECKTERM_HOST_SERVICES_SOCKET",
    meaning: "the socket on which the host's helper for services listens",
    without: "have no helper for services",
  },
];

/**
 * Words a switch tolerates as off (any letter case), besides 0 and empty:
 * the server reads only 1 as on, so they have always meant off, and older
 * settings files have them. The accepted form stays "1 on; 0 or empty off".
 */
export const SWITCH_OFF_WORDS: readonly string[] = ["false", "no", "off"];

const BY_NAME = new Map(SETTINGS.map((setting) => [setting.name, setting]));

/**
 * A value as it may be printed in a refusal: short and made of characters a
 * number or a word uses. Anything else (a value pasted into the wrong line,
 * a key) is not echoed into the journal.
 */
export function shownValue(value: string): string {
  return /^[A-Za-z0-9 .,+_-]{1,32}$/.test(value)
    ? `"${value}"`
    : "(value not shown)";
}

/**
 * Is it the absolute path of one file, written in its own normal form? Without an empty part it
 * has no "/" at its end and is not "/" alone.
 */
function isFilePath(path: string): boolean {
  if (!path.startsWith("/")) return false;
  return path.slice(1).split("/").every((part) => part !== "" && part !== "." && part !== "..");
}

/**
 * Is it the file in the state folder in which DeckTerm says whether reading is paused? A start
 * removes that one and the monitor writes it again, so as a pause file it would never go. Only
 * the paths are compared, and nothing is looked up: a link that leads there is not noticed. The
 * folder is the one that the server takes (resolveStateDir in server.ts).
 */
function isHostStateFile(path: string, env: Env): boolean {
  const stateDir = env.DECKTERM_STATE_DIR || join(env.HOME || homedir(), ".deckterm");
  return resolve(path) === resolve(stateDir, HOST_READER_STATE_FILE);
}

function bound(value: NumberSetting["min"] | NumberSetting["default"], env: Env) {
  return typeof value === "function" ? value(env) : value;
}

function formText(setting: NumberSetting, env: Env): string {
  const min = bound(setting.min, env) as number;
  const what = setting.kind === "integer" ? "a whole number" : "a number";
  const zero = setting.zeroMeans && min === 0 ? ` (0: ${setting.zeroMeans})` : "";
  return `${what} from ${min} to ${setting.max}${zero}`;
}

type Parsed = { ok: true; value: number } | { ok: false; problem: string };

function parseNumber(setting: NumberSetting, raw: string, env: Env): Parsed {
  const text = raw.trim();
  const pattern = setting.kind === "integer" ? /^-?\d+$/ : /^-?\d+(\.\d+)?$/;
  if (!pattern.test(text)) {
    return {
      ok: false,
      problem: `${setting.name} is ${shownValue(raw)}, which is not ${setting.kind === "integer" ? "a whole number" : "a number"}.`,
    };
  }
  const value = Number(text);
  const min = bound(setting.min, env) as number;
  if (!Number.isFinite(value) || value < min || value > setting.max) {
    return {
      ok: false,
      problem: `${setting.name} is ${shownValue(raw)}, outside the accepted range ${min} to ${setting.max}.`,
    };
  }
  return { ok: true, value };
}

function fixText(setting: Setting, env: Env): string {
  switch (setting.kind) {
    case "switch":
      return `Write 1 to switch it on, or 0 (or nothing) to leave it off.`;
    case "list":
      return `Write one or more of ${setting.allowed.join(", ")}, separated by commas, or remove the line to use the default (${setting.defaultText}).`;
    case "choice":
      return `Write one of ${setting.allowed.join(", ")}, or remove the line to use the default (${setting.default}).`;
    case "folder":
      return `Write the absolute path of one folder, which begins with "/", or remove the line to name none.`;
    case "file":
      if (isHostStateFile((env[setting.name] ?? "").trim(), env)) {
        return `Write the path of another file, which nothing else uses, or remove the line to ${setting.without}.`;
      }
      return `Write the absolute path of one file, which begins with "/" and has no "." or ".." in it, or remove the line to ${setting.without}.`;
    default:
      return `Write ${formText(setting, env)}, or remove the line to use the default (${setting.defaultText}).`;
  }
}

/** The problem with one setting's value in `env`, or null when it is fine. */
export function checkSetting(setting: Setting, env: Env): string | null {
  const raw = env[setting.name];
  if (raw === undefined || raw.trim() === "") return null;
  switch (setting.kind) {
    case "switch": {
      if (raw === "0" || raw === "1") return null;
      // Every reader compares with "1", so these words have always meant
      // off; older settings files have them, and refusing them would stop a
      // server on its next restart for nothing.
      if (SWITCH_OFF_WORDS.includes(raw.toLowerCase())) return null;
      // Anything else (true, yes, on, a typo) also reads as off, while the
      // person who wrote it believes the switch is on: refuse it.
      const shown = shownValue(raw);
      return `${setting.name} is ${shown}: use 1; ${shown === "(value not shown)" ? "that value" : `\`${raw}\``} has always been read as off.`;
    }
    case "list": {
      const items = raw.split(",").map((item) => item.trim()).filter(Boolean);
      const unknown = items.filter((item) => !setting.allowed.includes(item));
      if (unknown.length > 0) {
        return `${setting.name} names ${unknown.length === 1 ? "an entry" : "entries"} DeckTerm does not know: ${unknown.map(shownValue).join(", ")}.`;
      }
      return items.length === 0 ? `${setting.name} lists nothing.` : null;
    }
    case "choice": {
      if (setting.allowed.includes(raw.trim())) return null;
      return `${setting.name} is ${shownValue(raw)}, which is none of ${setting.allowed.join(", ")}.`;
    }
    case "folder":
      return isAbsolute(raw.trim()) ? null : `${setting.name} is ${shownValue(raw)}, which is not an absolute path.`;
    case "file":
      // Whatever stands there, also a word that shownValue would print.
      if (!isFilePath(raw.trim())) return `${setting.name} is (value not shown), which is not the absolute path of one file.`;
      return isHostStateFile(raw.trim(), env)
        ? `${setting.name} is (value not shown), which is the file in which DeckTerm itself says whether reading is paused.`
        : null;
    default: {
      const parsed = parseNumber(setting, raw, env);
      return parsed.ok ? null : parsed.problem;
    }
  }
}

/** Every refused value in `env`, in start-up's shape (all at once). */
export function checkSettings(env: Env): StartupProblem[] {
  const problems: StartupProblem[] = [];
  for (const setting of SETTINGS) {
    const problem = checkSetting(setting, env);
    if (problem) {
      problems.push({
        level: "error",
        key: setting.name,
        problem,
        fix: fixText(setting, env),
      });
    }
  }
  return problems;
}

/**
 * The value of a number setting: the value in `env` when it passes the
 * check, otherwise (unset, empty or refused) the default. Null when the
 * setting has no default and is unset, empty, 0 meaning "never", or refused.
 */
export function readNumberSetting(env: Env, name: string): number | null {
  const setting = BY_NAME.get(name);
  if (!setting || (setting.kind !== "integer" && setting.kind !== "number")) {
    throw new Error(`not a checked number setting: ${name}`);
  }
  const raw = env[name];
  if (raw !== undefined && raw.trim() !== "") {
    const parsed = parseNumber(setting, raw, env);
    if (parsed.ok) {
      if (parsed.value === 0 && setting.default === null) return null;
      return parsed.value;
    }
  }
  return bound(setting.default, env) as number | null;
}

/**
 * The value of a choice setting: the word in `env` when it is one of the
 * accepted ones, otherwise (unset, empty or refused) the default.
 */
export function readChoiceSetting(env: Env, name: string): string {
  const setting = BY_NAME.get(name);
  if (!setting || setting.kind !== "choice") {
    throw new Error(`not a checked choice setting: ${name}`);
  }
  const raw = (env[name] ?? "").trim();
  return setting.allowed.includes(raw) ? raw : setting.default;
}

/** The value of a folder setting, or null when it is unset, empty or refused. */
export function readFolderSetting(env: Env, name: string): string | null {
  if (BY_NAME.get(name)?.kind !== "folder") throw new Error(`not a checked folder setting: ${name}`);
  const path = (env[name] ?? "").trim();
  return isAbsolute(path) ? path : null;
}

/** The value of a file setting, or null when it is unset, empty or refused. */
export function readFileSetting(env: Env, name: string): string | null {
  const setting = BY_NAME.get(name);
  if (setting?.kind !== "file") throw new Error(`not a checked file setting: ${name}`);
  const path = (env[name] ?? "").trim();
  return path !== "" && checkSetting(setting, env) === null ? path : null;
}

/** readNumberSetting for a setting that always has a default. */
export function numberSettingOrDefault(env: Env, name: string): number {
  const value = readNumberSetting(env, name);
  if (value === null) throw new Error(`${name} has no default`);
  return value;
}

/**
 * The per-person terminal cap that is really applied: MAX_TERMINALS_PER_USER,
 * but never above the server-wide OPENCODE_WEB_MAX_TERMINALS (limits S11). A
 * per-person cap above the server-wide one used to let one person take every
 * terminal on the server.
 */
export function effectivePerPersonTerminalCap(env: Env): number {
  return Math.min(
    numberSettingOrDefault(env, "MAX_TERMINALS_PER_USER"),
    numberSettingOrDefault(env, "OPENCODE_WEB_MAX_TERMINALS"),
  );
}

/**
 * Warnings about settings that are each fine but do not fit together, and
 * about a list with entries DeckTerm ignores. Never a refusal: a server that
 * runs today with such a value must still start after an upgrade. Start-up
 * prints them once to the journal; the doctors (command line and Setup) show
 * them as warning lines.
 */
export function settingRelationWarnings(env: Env): StartupProblem[] {
  const warnings: StartupProblem[] = [];
  const perPerson = BY_NAME.get("MAX_TERMINALS_PER_USER") as NumberSetting;
  const server = BY_NAME.get("OPENCODE_WEB_MAX_TERMINALS") as NumberSetting;
  if (checkSetting(perPerson, env) === null && checkSetting(server, env) === null) {
    const perPersonValue = numberSettingOrDefault(env, perPerson.name);
    const serverValue = numberSettingOrDefault(env, server.name);
    if (perPersonValue > serverValue) {
      warnings.push({
        level: "warning",
        key: perPerson.name,
        problem: `MAX_TERMINALS_PER_USER (${perPersonValue}) is above the server-wide cap OPENCODE_WEB_MAX_TERMINALS (${serverValue}), so one person could open every terminal the server allows. DeckTerm applies the smaller value: each person may open at most ${serverValue}.`,
        fix: `Set MAX_TERMINALS_PER_USER below OPENCODE_WEB_MAX_TERMINALS (or raise OPENCODE_WEB_MAX_TERMINALS) so one person cannot use up the server.`,
      });
    }
  }
  // The entries themselves are not printed: a value pasted into the wrong
  // setting must not reach the journal.
  const ignoredPushHosts = readPushExtraHosts(env).rejected;
  if (ignoredPushHosts > 0) {
    warnings.push({
      level: "warning",
      key: "DECKTERM_PUSH_EXTRA_HOSTS",
      problem: `DECKTERM_PUSH_EXTRA_HOSTS has ${ignoredPushHosts === 1 ? "1 entry that is not a host name" : `${ignoredPushHosts} entries that are not host names`}; DeckTerm ignores ${ignoredPushHosts === 1 ? "it" : "them"}, so a browser whose push service is on that host cannot turn notifications on.`,
      fix: 'List host names separated by commas, each with a dot and no scheme, port or path, for example push.example.com; a leading "*." covers every name below (*.push.example.com).',
    });
  }
  return warnings;
}
