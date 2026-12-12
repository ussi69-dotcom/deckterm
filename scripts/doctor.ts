#!/usr/bin/env bun
// DeckTerm command-line doctor (installer plan, slice 5:
// docs/plans/2026-12-12-first-run-and-installer.md). Run it through the
// wrapper the product and the documents call:
//
//   bash scripts/doctor.sh [settings-file]
//
// The settings file is the first argument, else DECKTERM_DOCTOR_ENV, else
// .env in the current folder. It is read as data with systemd's rules
// (backend/env-file.ts): nothing in it is sourced, run or expanded. A setting
// the file does not name falls back to the doctor's own environment, as the
// Setup panel's doctor does.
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
  askTmuxServerVersion,
  parseTmuxVersion,
  tmuxSplitMessage,
  tmuxVersionVerdict,
} from "../backend/tmux-version";
import { getTmuxSocketPath, resolveTmuxSessionNamespace } from "../backend/tmux-session-names";
import { RUNTIME_FILE, readRuntimeFile } from "../backend/services/runtime-file";

const USAGE = "usage: bash scripts/doctor.sh [settings-file]";

const args = process.argv.slice(2);
if (args.includes("--help") || args.includes("-h")) {
  console.log(USAGE);
  process.exit(0);
}
if (args.length > 1 || args.some((arg) => arg.startsWith("-"))) {
  console.error(USAGE);
  process.exit(2);
}

const inherited = process.env as Record<string, string | undefined>;
const settingsFile = resolve(
  args[0] || inherited.DECKTERM_DOCTOR_ENV?.trim() || ".env",
);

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
const values: Record<string, string | undefined> = Object.assign(
  Object.create(null),
  inherited,
  fileValues,
);
// Programs are run only from the doctor's own PATH. A PATH in the settings
// file is used to look a program up, never to run one.
const ownPath = inherited.PATH || "";
const fileSetsPath = Object.hasOwn(fileValues, "PATH");
const host = values.HOST || "127.0.0.1";
const portText = values.PORT || "4174";
const portValid = /^\d{1,5}$/.test(portText) && Number(portText) <= 65535;
const port = portValid ? Number(portText) : Number.NaN;
const mode = values.DECKTERM_PUBLISH_MODE || "";

console.log("DeckTerm doctor");
console.log(`settings_file=${settingsFile}`);
console.log(`host=${shownHost(host)}`);
console.log(`port=${portValid ? portText : "(value not shown: it is not a port number)"}`);
console.log(`publish_mode=${shownMode(mode || "local")}`);

// Credential-like settings: present, placeholder or missing, never the value.
const secretNames = [
  ...new Set(["CF_ACCESS_TEAM_NAME", "CF_ACCESS_AUD", ...fileKeys.filter((key) => SECRET_NAME_PATTERN.test(key))]),
];
console.log("settings (values not shown):");
for (const name of secretNames) {
  console.log(`  ${name}: ${settingPresence(values[name])}`);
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
for (const problem of validateStartupConfig(values, { host, port: portValid ? port : 0 })) {
  if (problem.level === "error") fail(problemMessage(problem));
  else warn(problemMessage(problem));
}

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
    if (!res.ok || health?.status !== "ok") {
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
