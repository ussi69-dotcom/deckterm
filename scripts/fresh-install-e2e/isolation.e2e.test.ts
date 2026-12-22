/**
 * Fresh-install end-to-end test of the company install: company sign-in with
 * Microsoft Entra ID (docs/install-dedicated-server.md section 8.0) AND
 * per-user isolation (section 7), the one combination the company runs. The
 * fifth CI job, fresh-install-isolation, runs it on its own throwaway
 * GitHub-hosted Ubuntu 24.04 machine. It walks the guide from its first
 * command to a colleague's terminal under the colleague's own Unix account:
 *
 *   - the service account, Bun, the commit (git archive, as the sign-in pass),
 *     the key and certificate with the guide's openssl command;
 *   - install.sh with --entra-* and --isolation stops and prints the root step
 *     for isolation; the root-owned copy of the release is made exactly as
 *     the installer prints it (the archive and SHA256SUMS built with
 *     scripts/build-release.ts and copied in as root; the printed sentence
 *     asks for a build made as root from a clone root owns, and the CI user
 *     stands in for that administrator); the printed line runs that copy's
 *     install-root.sh;
 *   - install.sh again, to the end; the first owner with the setup token;
 *     isolation switched on as the installer's last line says;
 *   - two colleagues' Unix accounts made as section 7 says; each colleague
 *     signs in, the owner adds and links them through the Users panel's
 *     routes; each one's terminal runs under their own account (seen from
 *     outside as root and from inside with id -u);
 *   - three crossings of the wall, each refused; a restart that keeps a
 *     terminal; the Setup doctor; no secret in any log.
 *
 * Microsoft Entra ID itself is not reachable from CI: the sign-in pass's
 * stand-in issuer (signin-flow.ts) runs in this process on 127.0.0.1, and a
 * test-only preload in a test-only drop-in sends the service's requests for
 * https://login.microsoftonline.com there. DeckTerm runs in production mode
 * with exactly the settings the installer wrote, plus the one line the
 * isolation switch (scripts/isolation-on.sh, section 7 step 4) writes.
 *
 * A step that had to work around a place where the guide's commands did not
 * work as written carries a comment that starts with "WORKAROUND, see report
 * finding N". There is one, acting only when its condition is seen: U06
 * (finding 2: folders above the guide's example folder not root's alone).
 *
 * Round 2 (U18 to U23): the first upgrade of this install, to a stand-in next
 * release whose root helper differs by one comment line in one program:
 * upgrade.sh with --archive and --sums, what the doctor and the installer say
 * meanwhile, the root step again from a root-owned copy of the new release,
 * the restart the tools print after it, and rollback.sh. A colleague's
 * terminal must survive all of it, and B must never reach it. Round 3 asserts
 * the tools' final words: the installed helper is named as an older (after
 * the upgrade) or newer (after the rollback) kept release's copy. A later round appends its steps after U23 and before U99.
 *
 * The same file holds a second pass, the job fresh-install-isolation-later
 * (FRESH_INSTALL_E2E=isolation-later, steps L01 to L99): per-user isolation
 * added to a server installed without it (section 7, "Add it to a server
 * installed without it"). A plain install with company sign-in, the first
 * owner and a terminal the owner opens; then the installer with --isolation
 * from the running release, which changes nothing and prints the root step for
 * isolation; the root-owned copy and the root step as printed; the installer
 * again; the switch and its restart; a colleague's terminal under their own
 * account. Its steps call the step bodies of this pass (as functions named
 * after what they do); the upgrade and rollback are not repeated. Each pass
 * defines only its own steps.
 *
 * Not part of test:unit (the test census skips *.e2e.test.ts here). Start it
 * only through scripts/fresh-install-e2e/run.sh --isolation (or
 * --isolation-later), which refuses to run outside CI.
 */

import { afterAll, beforeAll, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { parseEnvFile } from "../../backend/env-file.ts";
import type { TestPerson } from "../../backend/oidc-test-issuer.ts";
import { findFreePort, waitForHealth } from "../isolation-e2e/harness.ts";
import { validInstallRecord } from "../install.ts";
import { startStandInIssuer, walkSignIn, type StandIn } from "./signin-flow.ts";
import {
  BROKER_DOCTOR_ID,
  BROKER_FITS,
  HELPER_CHECKED_LEAD,
  HELPER_CONDITION,
  HELPER_MAY_BE_LEFT,
  HELPER_NOT_CHECKED_LEAD,
  INSTALLED_LEFT_LINE,
  ROOT_STEP_AGAIN_HEADING,
  NOTHING_TO_DO_LEAD,
  STAND_IN_PROGRAM,
  UPGRADE_FOLDER,
  NO_PROXY_DOCTOR_FAILURE,
  COLLEAGUE_ACCOUNTS,
  ENTRA_ORIGIN,
  GUIDE_CLI_DOCTOR,
  GUIDE_HELPER_CHECK,
  NOT_INVITED_TITLE,
  NO_USER_MANAGER_YET,
  PERSON_GROUP,
  PUBLIC_ORIGIN,
  ROOT_HELPER,
  SERVICE_ACCOUNT,
  SIGNIN_TEST_ONLY_DROP_IN,
  SIGN_IN_CERT_FILE,
  SIGN_IN_FILES_FOLDER,
  SIGN_IN_KEY_FILE,
  TEST_ONLY_FOLDER,
  accountArgv,
  applySetCookies,
  archivePaths,
  brokerDiffers,
  colleagueAccountCommands,
  cookieHeader,
  documentedBunCommand,
  doneLine,
  foldersOnTheWay,
  frameText,
  helperOlderLines,
  identityProbe,
  installedLead,
  installedNewerLine,
  installedOlder,
  installedRestart,
  installerPointer,
  isolationPhase,
  isolationLaterPhase,
  addedLaterFitsLine,
  addedLaterRootStepLine,
  addedLaterSwitchLine,
  installedNothingChangedLine,
  printedRootStep,
  ADDED_LATER_GUIDE_LINE,
  HELPER_MISSING_REASON,
  ROOT_STEP_FIRST_HEADING,
  type Phase,
  isolationSwitchLine,
  isolationOnRefusals,
  isolationOnRestart,
  helperSudoJournal,
  ISOLATION_SETTING,
  ISOLATION_ON_NO_OWNER,
  ISOLATION_ON_ONE_TERMINAL,
  ISOLATION_ON_DETACHED,
  ISOLATION_ON_RESTART_LEAD,
  isolationOnOpenTerminals,
  earlierTerminalsEndedLine,
  ISOLATION_ON_NOTHING_TO_DO,
  ISOLATION_ON_SWITCHED,
  journalMessages,
  keyBodyLines,
  nextVersion,
  objectIdOnPage,
  outputLines,
  printedIsolationRootStep,
  printedPublishedIsolationRootStep,
  printedTokenCommand,
  readIdentity,
  redact,
  redactValues,
  refusalLines,
  rollbackNewerLine,
  secretTraces,
  shownToken,
  signInKeyCommands,
  signinInstallerArgs,
  signinTestOnlyDropIn,
  standInPackageJson,
  standInProgramText,
  stepName,
  stripAnsi,
  upgradeRestart,
  upgradeRestartLine,
  valueTraces,
  viaService,
  viaStandIn,
  type Account,
  type IsolationRootStep,
  type PublishedIsolationRootStep,
} from "./steps.ts";

const REPO_ROOT = join(import.meta.dir, "..", "..");
const LOG_DIR = process.env.FRESH_INSTALL_E2E_LOG_DIR ?? "";
// Which pass this run is: run.sh --isolation (an install with --isolation,
// steps U01 to U99) or run.sh --isolation-later (isolation added to an
// install without it, steps L01 to L99). Only that pass's steps are defined.
const SCENARIO: "isolation" | "isolation-later" = process.env.FRESH_INSTALL_E2E === "isolation-later" ? "isolation-later" : "isolation";
// Armed only by run.sh --isolation or --isolation-later on a GitHub-hosted machine.
const ARMED =
  process.env.GITHUB_ACTIONS === "true" &&
  (process.env.FRESH_INSTALL_E2E === "isolation" || process.env.FRESH_INSTALL_E2E === "isolation-later") &&
  LOG_DIR.startsWith("/");
/** The step of this pass that reads or makes a thing a later step needs,
 *  named in that step's message when it is missing. */
const STEP_OF =
  SCENARIO === "isolation"
    ? { key: "U04", isolationRootStep: "U05", install: "U08", switchLine: "U08", owner: "U10" }
    : { key: "L04", isolationRootStep: "L10", install: "L07", switchLine: "L10", owner: "L09" };
const UNIT = "deckterm.service";
// Made up for this run: lower-case GUIDs, as Entra writes them.
const TENANT = crypto.randomUUID();
const CLIENT = crypto.randomUUID();
const OWNER: TestPerson = { oid: crypto.randomUUID(), name: "Fresh Install Owner", email: "owner@fresh-install.test" };
const SESSION_COOKIE = "__Host-deckterm_session";
// Built from parts, so this file holds no literal key header.
const KEY_HEADER = "-".repeat(5) + "BEGIN PRIVATE " + "KEY" + "-".repeat(5);
const VERSION = (JSON.parse(readFileSync(join(REPO_ROOT, "package.json"), "utf8")) as { version: string }).version;

/** One colleague: the person at the stand-in, their Unix account, their
 *  browser's cookie jar and what the steps learn about them. */
type Colleague = {
  label: "A" | "B";
  person: TestPerson;
  unix: string;
  uid: number;
  home: string;
  jar: Map<string, string>;
  userId: string;
  homeRootId: string;
  terminalId: string;
  shellPid: number;
  marker: string;
};

let account: Account | null = null;
let source = "";
let scratch = "";
let standIn: StandIn | null = null;
let baseUrl = "";
let tokenCommand = "";
let token: string | null = null;
let keyLines: string[] = [];
let journalSince = "";
let rootStep: IsolationRootStep | null = null;
type IsolationSwitchLine = { command: string; script: string };
let isolationSwitch: IsolationSwitchLine | null = null;
/** The added-later pass: the plain root step L05 read, and the terminal the
 *  owner opened under the service account in L10. */
let plainRootStep: ReturnType<typeof printedRootStep> | null = null;
let serviceTerminal: ServiceAccountTerminal | null = null;
const ownerJar = new Map<string, string>();
/** Round 2: the stand-in next release (U18), the installer command the
 *  upgrade pointed to (U19) and the root step it printed (U20). */
let nextRelease: { version: string; out: string; archive: string } | null = null;
let pointer: { line: string; argv: string[] } | null = null;
/** The restart command the upgrade printed for after the root step. */
let restartCommand: { line: string; argv: string[] } | null = null;
let newRootStep: PublishedIsolationRootStep | null = null;
/** Every session cookie value handed out, to look for it where it must not be. */
const sessionValues: string[] = [];
const colleagues: Colleague[] = COLLEAGUE_ACCOUNTS.map((unix, i) => ({
  label: i === 0 ? "A" : "B",
  person: { oid: crypto.randomUUID(), name: "Fresh Install Colleague " + (i + 1), email: "colleague" + (i + 1) + "@fresh-install.test" },
  unix,
  uid: 0,
  home: "",
  jar: new Map<string, string>(),
  userId: "",
  homeRootId: "",
  terminalId: "",
  shellPid: 0,
  marker: "",
}));
/** The installer's output as printed, before any redaction (for U99). */
const installerOutputs: string[] = [];
let brokenAt: string | null = null;

// ── Small tools ─────────────────────────────────────────────────────────────

/** Every trace of the setup token, the private key and a session cookie replaced. */
function scrub(text: string): string {
  let out = redact(text, token);
  for (const line of keyLines) out = out.split(line).join("[private key]");
  return redactValues(out, sessionValues, "[session cookie]");
}

function say(line: string): void {
  console.log("[fresh-install-isolation] " + scrub(line));
}

function keep(name: string, text: string): void {
  writeFileSync(join(LOG_DIR, name), scrub(text), { mode: 0o600 });
}

function show(label: string, text: string): void {
  const body = scrub(text).trimEnd();
  say(label + (body ? ":\n" + body.replace(/^/gm, "    ") : " (no output)"));
}

/** The last lines of an output, redacted, for a failure message. */
function lastLines(text: string, count = 20): string {
  const lines = scrub(text).trimEnd().split("\n");
  return lines.slice(-count).map((line) => "    " + line).join("\n") || "    (no output)";
}

type Ran = { code: number | null; out: string };

async function run(argv: string[], opts: { timeoutMs?: number; quiet?: boolean; label?: string } = {}): Promise<Ran> {
  const proc = Bun.spawn(argv, {
    cwd: "/",
    env: { PATH: process.env.PATH ?? "/usr/bin:/bin", HOME: process.env.HOME ?? "/", LANG: "C.UTF-8" },
    stdin: "ignore",
    stdout: "pipe",
    stderr: "pipe",
  });
  const timer = setTimeout(() => {
    proc.kill("SIGTERM");
    setTimeout(() => proc.kill("SIGKILL"), 5000);
  }, opts.timeoutMs ?? 120_000);
  const [stdout, stderr, code] = await Promise.all([new Response(proc.stdout).text(), new Response(proc.stderr).text(), proc.exited]);
  clearTimeout(timer);
  const out = stdout + stderr;
  if (!opts.quiet) show((opts.label ?? argv.join(" ")) + " (exit " + code + ")", out);
  return { code, out };
}

/** A failure message for a command: what ran, its exit status, its last lines. */
function failed(what: string, r: Ran): string {
  return what + " (exit " + r.code + "); its last lines:\n" + lastLines(r.out);
}

function me(): Account {
  if (!account) throw new Error("the service account was not created");
  return account;
}

function as(
  argv: string[],
  opts: { cwd?: string; env?: Record<string, string>; timeoutMs?: number; quiet?: boolean; label?: string } = {},
): Promise<Ran> {
  return run(accountArgv(me(), argv, { cwd: opts.cwd, env: opts.env }), {
    timeoutMs: opts.timeoutMs,
    quiet: opts.quiet,
    label: opts.label ?? "as " + me().name + ": " + argv.join(" "),
  });
}

function check(ok: unknown, message: string): asserts ok {
  if (!ok) throw new Error(message);
}

function home(...parts: string[]): string {
  return join(me().home, ...parts);
}

const keyFile = () => home(SIGN_IN_FILES_FOLDER, SIGN_IN_KEY_FILE);
const certFile = () => home(SIGN_IN_FILES_FOLDER, SIGN_IN_CERT_FILE);

/** The guide's company sign-in command (8.0) with --isolation (section 7),
 *  or without it (the added-later pass's first install). */
function args(isolation = true): string[] {
  return [...signinInstallerArgs({ origin: PUBLIC_ORIGIN, tenant: TENANT, client: CLIENT, keyFile: keyFile(), certFile: certFile() }), ...(isolation ? ["--isolation"] : [])];
}

async function installerRun(name: string, timeoutMs = 60_000, isolation = true): Promise<Ran> {
  const r = await as(["bash", "scripts/install.sh", ...args(isolation)], { cwd: source, timeoutMs });
  installerOutputs.push(r.out);
  keep(name, r.out);
  return r;
}

/** Nothing of an install exists yet: no deploy folder, state folder or unit. */
async function nothingInstalled(): Promise<void> {
  for (const path of [home("apps"), home(".deckterm"), home(".config", "systemd", "user", UNIT)]) {
    check((await as(["test", "-e", path], { quiet: true })).code !== 0, "a refused install.sh created " + path);
  }
}

async function unitProperty(name: string): Promise<string> {
  const r = await as(["systemctl", "--user", "show", "-p", name, "--value", UNIT], { quiet: true });
  check(r.code === 0, failed("systemctl --user show -p " + name, r));
  return r.out.trim();
}

/** The service account's sudo lines for the root helper in the system
 *  journal from sinceMicros on, read again for up to 10 s until at least
 *  `wanted` of them are there (the journal can lag behind sudo). */
async function helperSudoLines(sinceMicros: number, wanted: number): Promise<{ commands: string[]; sessions: string[] }> {
  const deadline = Date.now() + 10_000;
  for (;;) {
    const j = await run(["sudo", "-n", "journalctl", "--no-pager", "-o", "json", "SYSLOG_IDENTIFIER=sudo", "--since", journalSince], { quiet: true, timeoutMs: 8_000 });
    check(j.code === 0, failed("journalctl SYSLOG_IDENTIFIER=sudo", j));
    const found = helperSudoJournal(j.out, SERVICE_ACCOUNT, ROOT_HELPER, sinceMicros);
    if (found.commands.length >= wanted || Date.now() > deadline) return found;
    await Bun.sleep(500);
  }
}

/** The unit's properties that decide whether DeckTerm can reach its root
 *  helper through sudo, printed before a step depends on them. */
async function showUnitFacts(): Promise<void> {
  const names = ["ActiveState", "SubState", "MainPID", "NoNewPrivileges", "RestrictSUIDSGID", "ProtectSystem", "PrivateTmp", "PrivateUsers", "SystemCallFilter", "CapabilityBoundingSet", "KillMode", "ExecStart", "Environment", "EnvironmentFiles", "DropInPaths"];
  await as(["systemctl", "--user", "show", UNIT, ...names.map((n) => "--property=" + n)], { label: "the unit's sandbox, PATH and drop-ins (systemctl --user show)" });
  // Variables that would make DeckTerm skip its start-up check of the root
  // helper (CI, NODE_ENV, BUN_ENV): names and values, never a secret.
  const env = await as(["systemctl", "--user", "show-environment"], { quiet: true });
  const telling = env.out.split("\n").filter((line) => /^(CI|NODE_ENV|BUN_ENV|PATH)=/.test(line));
  show("the account's systemd environment, the variables that matter here", telling.join("\n") || "(none of CI, NODE_ENV, BUN_ENV, PATH set)");
}

/** The service's own journal, its last lines, redacted. */
async function serviceJournal(lines = 60): Promise<string> {
  const unitOnly = await run(
    ["sudo", "-n", "journalctl", "--no-pager", "-o", "short-precise", "-n", String(lines), "_UID=" + me().uid, "_SYSTEMD_USER_UNIT=" + UNIT],
    { quiet: true, timeoutMs: 20_000 },
  );
  if (unitOnly.out.trim() && !unitOnly.out.includes("-- No entries --")) return scrub(unitOnly.out);
  const all = await run(["sudo", "-n", "journalctl", "--no-pager", "-o", "short-precise", "-n", String(lines), "_UID=" + me().uid], { quiet: true, timeoutMs: 20_000 });
  return scrub(all.out);
}

/** Waits for /api/health; when it does not come, fails with the unit's state
 *  and the last 60 lines of its journal. */
async function healthy(what: string, timeoutMs: number): Promise<void> {
  try {
    await waitForHealth(baseUrl, timeoutMs);
  } catch {
    const state = await as(["systemctl", "--user", "status", "--no-pager", "--lines=0", UNIT], { quiet: true });
    throw new Error(
      what + " did not answer /api/health within " + timeoutMs / 1000 + " s.\n  systemctl --user status:\n" + lastLines(state.out, 12) +
        "\n  the service's journal, last 60 lines (redacted):\n" + (await serviceJournal(60)).trimEnd().split("\n").map((l) => "    " + l).join("\n"),
    );
  }
}

function rememberSession(jar: Map<string, string>): void {
  const value = jar.get(SESSION_COOKIE);
  if (value && !sessionValues.includes(value)) sessionValues.push(value);
}

/** A request as a signed-in browser makes it: its cookies, the public
 *  origin, and DeckTerm's request marker. */
async function apiAs(jar: Map<string, string>, method: string, path: string, body?: unknown, extra: Record<string, string> = {}): Promise<Response> {
  const headers: Record<string, string> = { "X-DeckTerm-Request": "1", origin: PUBLIC_ORIGIN, cookie: cookieHeader(jar), ...extra };
  if (body !== undefined) headers["content-type"] = "application/json";
  const res = await fetch(baseUrl + path, { method, headers, body: body === undefined ? undefined : JSON.stringify(body), redirect: "manual" });
  applySetCookies(jar, res.headers.getSetCookie());
  rememberSession(jar);
  return res;
}

async function jsonOf(res: Response): Promise<Record<string, unknown>> {
  return ((await res.json().catch(() => ({}))) ?? {}) as Record<string, unknown>;
}

/**
 * One sign-in as a browser walks it (as signin-flow.ts walkSignIn does), but
 * keeping the callback's page: a person nobody added gets the "You do not
 * have a DeckTerm account yet" page with their object ID, not a redirect.
 */
async function signIn(person: TestPerson, jar: Map<string, string>): Promise<{ status: number; landing: string | null; page: string }> {
  if (!standIn) throw new Error("the stand-in issuer is not running");
  const login = await fetch(baseUrl + "/auth/login", { redirect: "manual", headers: { cookie: cookieHeader(jar) } });
  applySetCookies(jar, login.headers.getSetCookie());
  const location = login.headers.get("location") ?? "";
  check(login.status === 302 && location.startsWith(ENTRA_ORIGIN + "/"), "/auth/login answered " + login.status + " and did not send the browser to Entra's address");
  standIn.issuer.signInAs(person);
  const authorize = await fetch(viaStandIn(location, standIn.url), { redirect: "manual" });
  const back = authorize.headers.get("location") ?? "";
  check(authorize.status === 302 && back.startsWith(PUBLIC_ORIGIN + "/auth/callback?"), "the stand-in issuer answered " + authorize.status + " instead of sending the browser back to the callback");
  const callback = await fetch(viaService(back, PUBLIC_ORIGIN, baseUrl), { redirect: "manual", headers: { cookie: cookieHeader(jar) } });
  applySetCookies(jar, callback.headers.getSetCookie());
  rememberSession(jar);
  const page = callback.status === 302 ? "" : await callback.text();
  return { status: callback.status, landing: callback.headers.get("location"), page };
}

/** Types a command into a terminal over its WebSocket (cookie and page
 *  origin, as a browser) and waits until the output matches. */
async function inTerminal(jar: Map<string, string>, id: string, command: string, until: RegExp, timeoutMs = 15_000): Promise<{ match: RegExpExecArray; text: string }> {
  const url = baseUrl.replace(/^http/, "ws") + "/ws/terminals/" + id;
  const headers = { origin: PUBLIC_ORIGIN, cookie: cookieHeader(jar) };
  return await new Promise((resolve, reject) => {
    let text = "";
    let opened = false;
    let done = false;
    const ws = new WebSocket(url, { headers } as never);
    const finish = (error: Error | null, match?: RegExpExecArray) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      try {
        ws.close();
      } catch {
        // already closing
      }
      if (error) reject(error);
      else resolve({ match: match!, text: stripAnsi(text) });
    };
    const timer = setTimeout(
      () =>
        finish(
          new Error(
            opened
              ? "terminal " + id + " did not answer " + JSON.stringify(command) + " within " + timeoutMs / 1000 + " s; it showed: " + JSON.stringify(scrub(stripAnsi(text)).slice(-400))
              : "the WebSocket of terminal " + id + " did not open within " + timeoutMs / 1000 + " s",
          ),
        ),
      timeoutMs,
    );
    ws.addEventListener("open", () => {
      opened = true;
      setTimeout(() => ws.send(JSON.stringify({ type: "input", data: command + "\n" })), 700);
    });
    ws.addEventListener("message", (event) => {
      text += frameText((event as MessageEvent).data);
      const match = until.exec(stripAnsi(text));
      if (match) finish(null, match);
    });
    ws.addEventListener("close", (event) => {
      if (!opened) finish(new Error("the WebSocket of terminal " + id + " was refused (close code " + (event as CloseEvent).code + ")"));
      else finish(new Error("the WebSocket of terminal " + id + " closed before the answer came; it showed: " + JSON.stringify(scrub(stripAnsi(text)).slice(-400))));
    });
  });
}

/** Tries to attach to a terminal's WebSocket; whether it opened. */
async function attachAs(jar: Map<string, string>, id: string): Promise<{ opened: boolean; closeCode?: number }> {
  const url = baseUrl.replace(/^http/, "ws") + "/ws/terminals/" + id;
  return await new Promise((resolve) => {
    let settled = false;
    const ws = new WebSocket(url, { headers: { origin: PUBLIC_ORIGIN, cookie: cookieHeader(jar) } } as never);
    const done = (opened: boolean, closeCode?: number) => {
      if (settled) return;
      settled = true;
      try {
        ws.close();
      } catch {
        // already closing
      }
      resolve({ opened, closeCode });
    };
    ws.addEventListener("open", () => done(true));
    ws.addEventListener("error", () => done(false));
    ws.addEventListener("close", (e) => done(false, (e as CloseEvent).code));
    setTimeout(() => done(false), 5000);
  });
}

/** The process's owner as root sees it: uid and name, or null when the
 *  process does not exist. */
async function processOwner(pid: number): Promise<{ uid: number; user: string; line: string } | null> {
  const r = await run(["sudo", "-n", "ps", "-o", "uid=,user=,pid=,comm=", "-p", String(pid)], { label: "as root: ps -o uid=,user=,pid=,comm= -p " + pid });
  const line = r.out.trim().split("\n")[0]?.trim() ?? "";
  const match = /^(\d+)\s+(\S+)\s+\d+\s+/.exec(line);
  return r.code === 0 && match ? { uid: Number(match[1]), user: match[2]!, line } : null;
}

/** The Setup doctor (More, Setup, Run Doctor) as the owner's browser asks it,
 *  behind the reverse proxy of 8.5 (X-Forwarded-Proto https): every line is
 *  printed and kept, the warnings printed again on their own. */
async function doctorReport(when: string, keepName: string): Promise<{ checks: Array<{ id?: string; status?: string; message?: string }>; lines: string[] }> {
  const res = await apiAs(ownerJar, "GET", "/api/onboarding/doctor?publicOrigin=" + encodeURIComponent(PUBLIC_ORIGIN), undefined, { "x-forwarded-proto": "https" });
  const body = await jsonOf(res);
  check(res.status === 200 && Array.isArray(body.checks), "GET /api/onboarding/doctor " + when + " answered " + res.status);
  const checks = body.checks as Array<{ id?: string; status?: string; message?: string }>;
  const lines = checks.map((c) => String(c.status).toUpperCase() + " [" + String(c.id) + "] " + String(c.message));
  keep(keepName, lines.join("\n") + "\n");
  show("the Setup doctor's lines " + when + " (" + checks.length + ")", lines.join("\n"));
  show("the Setup doctor's warnings " + when, lines.filter((l) => l.startsWith("WARNING")).join("\n") || "(none)");
  return { checks, lines };
}

/** Failed doctor lines besides the expected missing nginx (no reverse proxy). */
function unexpectedFailures(lines: string[]): string[] {
  return lines.filter((l) => l.startsWith("FAILED") && !l.endsWith(NO_PROXY_DOCTOR_FAILURE));
}

/** GET /api/terminals as someone: the list holds live terminals and the
 *  newest ended rows too, so each entry keeps its sessionStatus ("active" or
 *  "ended"). */
async function listedTerminals(jar: Map<string, string>): Promise<{ status: number; list: Array<{ id: string; sessionStatus: string | null }> }> {
  const res = await apiAs(jar, "GET", "/api/terminals");
  const body = (await res.json().catch(() => [])) as unknown;
  const raw = (Array.isArray(body) ? body : ((body as { terminals?: unknown[] }).terminals ?? [])) as Array<{ id?: unknown; sessionStatus?: unknown }>;
  return {
    status: res.status,
    list: raw.map((t) => ({ id: String(t.id), sessionStatus: typeof t.sessionStatus === "string" ? t.sessionStatus : null })),
  };
}

/** Waits until the terminal is listed as active (listed alone is no proof:
 *  an ended row is listed too). */
async function listedAsActive(jar: Map<string, string>, terminalId: string, what: string): Promise<void> {
  const deadline = Date.now() + 20_000;
  while (true) {
    const { status, list } = await listedTerminals(jar);
    const entry = list.find((t) => t.id === terminalId);
    if (entry?.sessionStatus === "active") return;
    check(Date.now() < deadline, what + " is not listed as active (GET /api/terminals answered " + status + " with " + list.length + " terminal(s); this one: " + JSON.stringify(entry ?? null) + ")");
    await Bun.sleep(1000);
  }
}

/** A colleague's terminal from U14 is still there after something: listed as
 *  active, the same shell process answers under the same account, as it says
 *  itself and as root sees it. */
async function terminalStillThere(c: Colleague, tag: string, after: string): Promise<void> {
  await listedAsActive(c.jar, c.terminalId, "after " + after + ", colleague " + c.label + "'s terminal " + c.terminalId);
  const probe = identityProbe(tag);
  const answer = await inTerminal(c.jar, c.terminalId, probe.command, probe.pattern, 20_000);
  const inside = readIdentity(answer.text, tag);
  check(inside, "after " + after + ", colleague " + c.label + "'s terminal answered, but the answer could not be read");
  check(inside.uid === c.uid, "after " + after + ", colleague " + c.label + "'s shell says uid " + inside.uid + ", not " + c.uid);
  check(inside.pid === c.shellPid, "after " + after + ", colleague " + c.label + "'s terminal answers from shell " + inside.pid + ", not the shell " + c.shellPid + " it had: the session was replaced");
  const owner = await processOwner(inside.pid);
  check(owner?.uid === c.uid, "after " + after + ", as root, the shell " + inside.pid + " belongs to " + JSON.stringify(owner?.line ?? null) + ", not uid " + c.uid);
  say("after " + after + ", colleague " + c.label + "'s terminal is still there: the same shell (pid " + inside.pid + ") under uid " + inside.uid + " answers");
}

/** One cheap crossing after a restart or a helper install: B cannot attach
 *  to A's terminal. */
async function wallHolds(after: string): Promise<void> {
  const [a, b] = colleagues as [Colleague, Colleague];
  const attach = await attachAs(b.jar, a.terminalId);
  check(!attach.opened, "after " + after + ", colleague B attached to colleague A's terminal (the WebSocket opened)");
  say("after " + after + ", B's attach to A's terminal is still refused (close code " + String(attach.closeCode ?? "none") + ")");
}

/** The health answer's release, with a message that says what answered. */
async function runningRelease(): Promise<string> {
  const res = await fetch(baseUrl + "/api/health");
  const health = await jsonOf(res);
  check(res.status === 200 && health.status === "ok", "/api/health answered " + res.status + " " + String(health.status));
  return String(health.release);
}

/** One step of the install with --isolation (U01 to U99): defined only in that pass. */
function step(id: string, body: () => Promise<void>, opts: { always?: boolean } = {}): void {
  if (SCENARIO !== "isolation") return;
  defineStep(isolationPhase(id), body, opts);
}

/** One step of the added-later pass (L01 to L99): defined only in that pass. */
function laterStep(id: string, body: () => Promise<void>, opts: { always?: boolean } = {}): void {
  if (SCENARIO !== "isolation-later") return;
  defineStep(isolationLaterPhase(id), body, opts);
}

function defineStep(p: Phase, body: () => Promise<void>, opts: { always?: boolean }): void {
  const name = stepName(p);
  test(
    name,
    async () => {
      if (!ARMED) {
        throw new Error("not run: start this test only through scripts/fresh-install-e2e/run.sh --" + SCENARIO + " on a throwaway CI machine");
      }
      // A closing step (always) runs even after an earlier step broke: it
      // looks for secrets in whatever the run has produced so far.
      if (brokenAt && !opts.always) throw new Error('not run: step "' + brokenAt + '" broke first');
      const earlier = brokenAt;
      brokenAt = name;
      say("step " + name);
      try {
        await body();
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err);
        throw new Error(scrub("step " + name + " broke: " + message));
      }
      brokenAt = earlier;
    },
    p.limitSeconds * 1000,
  );
}

beforeAll(() => {
  if (!ARMED) return;
  journalSince = "@" + Math.floor(Date.now() / 1000);
  scratch = mkdtempSync(join(tmpdir(), "deckterm-fresh-isolation-"));
});

afterAll(async () => {
  if (!ARMED) return;
  if (brokenAt && account) {
    const journal = await run(["sudo", "-n", "journalctl", "--no-pager", "-o", "short-precise", "_UID=" + account.uid, "--since", journalSince], { quiet: true });
    keep("account-journal.txt", journal.out);
    show("the account's journal (last 120 lines, the token, the key and session cookies redacted)", journal.out.split("\n").slice(-120).join("\n"));
    const helperLog = await run(["sudo", "-n", "tail", "-n", "60", "/var/log/deckterm-broker.log"], { quiet: true });
    keep("root-helper-log.txt", helperLog.out);
    show("the root helper's log (last 60 lines)", helperLog.out);
  }
  standIn?.stop();
  if (scratch) rmSync(scratch, { recursive: true, force: true });
});

// ── The steps ──────────────────────────────────────────────────────────────

step("U01", () => createServiceAccount());

/** U01 and L01: the service account, with the guide's command. */
async function createServiceAccount(): Promise<void> {
  const existing = await run(["getent", "passwd", SERVICE_ACCOUNT], { quiet: true });
  check(existing.code !== 0, "an account named " + SERVICE_ACCOUNT + " exists already: this test needs a fresh machine");
  // The guide's command (1.1).
  const made = await run(["sudo", "-n", "useradd", "--create-home", "--shell", "/bin/bash", SERVICE_ACCOUNT]);
  check(made.code === 0, failed("useradd " + SERVICE_ACCOUNT, made));
  const entry = (await run(["getent", "passwd", SERVICE_ACCOUNT], { quiet: true })).out.trim().split(":");
  account = { name: SERVICE_ACCOUNT, uid: Number(entry[2]), home: entry[5] ?? "" };
  check(Number.isInteger(account.uid) && account.uid > 0 && account.home.startsWith("/"), "the new account has no usable uid or home");
}

step("U02", () => installBun());

/** U02 and L02: Bun, with the documented command and the version of .bun-version. */
async function installBun(): Promise<void> {
  const pinned = readFileSync(join(REPO_ROOT, ".bun-version"), "utf8").trim();
  const r = await as(["bash", "-c", documentedBunCommand(pinned)], { cwd: me().home, timeoutMs: 25_000 });
  check(r.code === 0, failed("the documented Bun command", r));
  const version = await as([home(".bun", "bin", "bun"), "--version"], { quiet: true });
  check(version.out.trim() === pinned, "~/.bun/bin/bun reports " + JSON.stringify(version.out.trim()) + ", .bun-version pins " + pinned);
}

step("U03", () => unpackCommit());

/** U03 and L03: the commit, from git archive, in the account's home. */
async function unpackCommit(): Promise<void> {
  source = home("deckterm");
  check((await as(["mkdir", source], { quiet: true })).code === 0, "could not create " + source);
  const draft = join(scratch, "source.tar");
  const archived = await run(["git", "-C", REPO_ROOT, "archive", "--format=tar", "-o", draft, "HEAD"], { label: "git archive HEAD" });
  check(archived.code === 0, failed("git archive", archived));
  const handed = home("deckterm-source.tar");
  const name = me().name;
  check((await run(["sudo", "-n", "install", "-o", name, "-g", name, "-m", "0600", draft, handed], { quiet: true })).code === 0, "could not hand the archive to the account");
  const unpacked = await as(["tar", "-x", "-f", handed, "-C", source]);
  check(unpacked.code === 0, failed("tar -x as the account", unpacked));
  await as(["rm", "-f", handed], { quiet: true });
  check((await as(["test", "-f", join(source, "scripts", "install.sh")], { quiet: true })).code === 0, "install.sh not found in the unpacked commit");
}

step("U04", () => makeKeyAndStartStandIn());

/** U04 and L04: the sign-in key and certificate, and the stand-in issuer. */
async function makeKeyAndStartStandIn(): Promise<void> {
  // The administrator's part (install guide 8.3), as the service account.
  const made = await as(["bash", "-c", signInKeyCommands()], { cwd: me().home, quiet: true, timeoutMs: 15_000 });
  check(made.code === 0, "the guide's openssl command failed (exit " + made.code + "; its output is withheld)");
  const modes = await as(["stat", "-c", "%a %U", keyFile(), certFile()], { quiet: true });
  check(modes.out.trim().split("\n").join(" | ") === "600 " + SERVICE_ACCOUNT + " | 644 " + SERVICE_ACCOUNT, "the key and certificate have modes and owners " + JSON.stringify(modes.out.trim()));
  const first = await as(["head", "-n", "1", keyFile()], { quiet: true });
  check(first.out.trim() === KEY_HEADER, "the key made by openssl is not in the PKCS#8 form DeckTerm reads");
  // The key body, held only here, to look for it where it must not be.
  const key = await as(["cat", keyFile()], { quiet: true });
  keyLines = keyBodyLines(key.out);
  check(keyLines.length > 10, "the key file holds no PEM body");
  const cert = await as(["cat", certFile()], { quiet: true });
  standIn = await startStandInIssuer({
    tenantId: TENANT,
    clientId: CLIENT,
    redirectUri: PUBLIC_ORIGIN + "/auth/callback",
    certificatePem: cert.out,
    port: await findFreePort(),
  });
  say("the stand-in issuer for " + ENTRA_ORIGIN + " listens on " + standIn.url);
}

/** U05 and L05: install.sh stopped before the root step, changed nothing,
 *  and refused nothing but the account's own systemd, which the root step
 *  starts. */
function stoppedBeforeRootStep(r: Ran): void {
  check(r.code === 1, failed("install.sh should stop before the root step with exit 1, but it did not", r));
  check(r.out.includes("nothing was changed"), "install.sh did not say that nothing was changed; its last lines:\n" + lastLines(r.out));
  const unexpected = refusalLines(r.out).filter((line) => !NO_USER_MANAGER_YET.test(line));
  check(unexpected.length === 0, "install.sh refused for other reasons than the missing root step: " + unexpected.join(" | "));
}

step("U05", async () => {
  const r = await installerRun("isolation-1-before-root-step.txt", 15_000);
  stoppedBeforeRootStep(r);
  rootStep = printedIsolationRootStep(r.out);
  check(rootStep.user === SERVICE_ACCOUNT, "the printed root step names the account " + rootStep.user);
  say(
    "the installer printed, for the administrator:\n" +
      [rootStep.folderLine, rootStep.cdLine, rootStep.checkLine, rootStep.unpackLine, rootStep.runLine].map((l) => "    " + l).join("\n"),
  );
  await nothingInstalled();
});

step("U06", () => makeRootOwnedCopy());

/** U06 and L11: the root-owned copy of the release, made exactly as the installer printed it. */
async function makeRootOwnedCopy(): Promise<void> {
  const rs = rootStep;
  check(rs, "step " + STEP_OF.isolationRootStep + " read no root step");
  // 1. The printed line that makes the root-owned folder.
  const folder = await run(["bash", "-c", rs.folderLine], { label: "as the administrator: " + rs.folderLine });
  check(folder.code === 0, failed("the printed line " + JSON.stringify(rs.folderLine), folder));
  // install-root.sh --isolation refuses unless every folder above the copy
  // belongs to root and nobody else may write it. Whether the machine's own
  // folders above the guide's example folder pass is not something the guide
  // can promise (on some systems /usr/local/src is group-writable by staff),
  // so it is looked at first and said loudly.
  const above = foldersOnTheWay(rs.folder).slice(1);
  const owners = await run(["sudo", "-n", "stat", "-c", "%u %a %U:%G %n", ...above], { label: "owner and mode of every folder above " + rs.folder });
  const loose = owners.out
    .trim()
    .split("\n")
    .map((line) => line.split(" "))
    .filter(([uid, mode]) => uid !== "0" || (Number.parseInt(mode ?? "0", 8) & 0o022) !== 0)
    .map((parts) => parts.slice(3).join(" "));
  if (loose.length > 0) {
    say("FINDING (report finding 2): folders above " + rs.folder + " are not root's alone: " + loose.join(", ") + "; install-root.sh --isolation would refuse the guide's example folder on this machine");
    // WORKAROUND, see report finding 2: those folders are given to root and
    // made unwritable by group and others, so that the later steps still run.
    for (const dir of loose) {
      check((await run(["sudo", "-n", "chown", "root", dir])).code === 0, "the workaround could not give " + dir + " to root");
      check((await run(["sudo", "-n", "chmod", "go-w", dir])).code === 0, "the workaround could not make " + dir + " unwritable by group and others");
    }
  }
  // 2. The printed sentence: "From a checkout (for development), build the
  // release archive and SHA256SUMS as root, with scripts/build-release.ts,
  // from a clone that root owns, ...; put them into that folder". The archive
  // is built from the same commit the account installs from, by the CI user
  // standing in for that administrator, then copied into the folder as root.
  say("on a real server the printed sentence asks for the archive to be built as root from a clone that root owns, never from a build the service account made; here the CI user builds it from the commit under test, standing in for that administrator");
  const out = join(scratch, "release");
  const built = await run(["bun", "run", join(REPO_ROOT, "scripts", "build-release.ts"), "--commit", "HEAD", "--out", out], { timeoutMs: 30_000, label: "bun run scripts/build-release.ts --commit HEAD --out <scratch folder>" });
  check(built.code === 0, failed("scripts/build-release.ts", built));
  // The unpack line names the archive by package.json's version, the name
  // scripts/build-release.ts gives it.
  const archive = rs.archive;
  check(archive === "deckterm-" + VERSION + ".tar.gz", "the printed unpack line names the archive " + JSON.stringify(archive) + ", not deckterm-" + VERSION + ".tar.gz (package.json's version)");
  check(existsSync(join(out, archive)), "scripts/build-release.ts made no " + archive);
  for (const name of [archive, "SHA256SUMS"]) {
    const copied = await run(["sudo", "-n", "install", "-o", "root", "-g", "root", "-m", "0644", join(out, name), join(rs.folder, name)], { label: "as the administrator: copy " + name + " into " + rs.folder + " as root" });
    check(copied.code === 0, failed("copying " + name + " into " + rs.folder + " as root", copied));
  }
  // 3. The printed lines, exactly as printed, in one shell as an
  // administrator types them one after another: cd, check, unpack.
  const typed = [rs.cdLine, rs.checkLine, rs.unpackLine];
  const r = await run(["bash", "-c", ["set -e", ...typed].join("\n")], { timeoutMs: 15_000, label: "as the administrator: " + typed.join(" ; ") });
  check(r.code === 0, failed("the printed lines " + JSON.stringify(typed.join(" ; ")), r));
  check(r.out.includes(archive + ": OK"), "sha256sum -c did not print " + JSON.stringify(archive + ": OK") + "; its output:\n" + lastLines(r.out));
  // The facts install-root.sh --isolation checks (every folder from the
  // broker folder up to / owned by root, not writable by group or others),
  // printed here so a refusal in U07 can be read without another round.
  const way = foldersOnTheWay(join(rs.folder, "scripts", "broker"));
  await run(["sudo", "-n", "stat", "-c", "%a %u:%g %U:%G %n", rs.script, ...way], { label: "owner and mode of the root step's script and of every folder from scripts/broker up to /" });
  await run(["sudo", "-n", "find", join(rs.folder, "scripts", "broker"), "-printf", "%m %u:%g %p\n"], { label: "owner and mode of everything in scripts/broker" });
}

/** After a root step: lingering is on and the account's own systemd answers. */
async function lingeringAndOwnSystemd(): Promise<void> {
  const linger = await run(["loginctl", "show-user", SERVICE_ACCOUNT, "--property=Linger", "--value"], { quiet: true });
  check(linger.out.trim() === "yes", "lingering is not on for " + SERVICE_ACCOUNT + " after the root step");
  const deadline = Date.now() + 25_000;
  while (true) {
    const reached = await as(["systemctl", "--user", "show-environment"], { quiet: true });
    if (reached.code === 0) break;
    check(Date.now() < deadline, "the account's own systemd did not answer within 25 s after the root step turned lingering on");
    await Bun.sleep(1000);
  }
}

step("U07", () => runIsolationRootStep());

/** U07 and L12: the printed root step for isolation, run as root from that copy. */
async function runIsolationRootStep(): Promise<void> {
  const rs = rootStep;
  check(rs, "step " + STEP_OF.isolationRootStep + " read no root step");
  const r = await run(["bash", "-c", rs.runLine], { timeoutMs: 60_000, label: "as the administrator: " + rs.runLine });
  keep("isolation-root-step.txt", r.out);
  check(r.code === 0, failed("the printed root-step line " + JSON.stringify(rs.runLine), r));
  check(r.out.includes("Installing the launch broker for per-user isolation."), "the root step did not install the root helper; its last lines:\n" + lastLines(r.out));
  check(r.out.includes("Root step done for " + SERVICE_ACCOUNT + "."), "the root step did not end with \"Root step done for " + SERVICE_ACCOUNT + ".\"");
  await lingeringAndOwnSystemd();
  // Section 7's check of the root helper, with -n (CI has no password prompt).
  const helper = await run(["sudo", "-n", ROOT_HELPER, "check"], { label: "as the administrator: " + GUIDE_HELPER_CHECK + " (run with sudo -n)" });
  check(helper.code === 0 && /^ok$/m.test(helper.out), failed("the root helper's own check " + JSON.stringify(GUIDE_HELPER_CHECK), helper));
  const group = await run(["getent", "group", PERSON_GROUP], { label: "getent group " + PERSON_GROUP });
  check(group.code === 0, "the root step did not make the group " + PERSON_GROUP);
  // Facts for U11 (DeckTerm reaches the root helper through sudo, as the
  // service account): the sudo rule as the account sees it, and the same
  // check run as the account.
  await run(["sudo", "-n", "stat", "-c", "%a %U:%G %n", ROOT_HELPER, "/etc/deckterm/broker.json", "/etc/sudoers.d/deckterm-broker"], { label: "the root helper's installed files" });
  await as(["sudo", "-n", "-l"], { label: "as " + SERVICE_ACCOUNT + ": sudo -n -l (the rule the root step wrote)" });
  await as(["sudo", "-n", ROOT_HELPER, "check"], { label: "as " + SERVICE_ACCOUNT + ": sudo -n " + ROOT_HELPER + " check (what DeckTerm runs at start-up)" });
}

/** U08 and L07: install.sh installed and started DeckTerm with company
 *  sign-in; the record, the unit, /api/health and the settings it wrote. With
 *  --isolation it names the isolation switch (read here); without, it names none. */
async function checkCompanyInstall(r: Ran, isolation: boolean): Promise<void> {
  check(r.code === 0, failed("install.sh with the same options", r));
  check(r.out.includes("installed and running with company sign-in"), "install.sh did not report a running install with company sign-in; its last lines:\n" + lastLines(r.out));
  tokenCommand = printedTokenCommand(r.out);
  if (isolation) {
    isolationSwitch = isolationSwitchLine(r.out);
    check(isolationSwitch.script === "~/apps/deckterm/current/scripts/isolation-on.sh", "the installer names the isolation switch " + isolationSwitch.script + ", not the running release's scripts/isolation-on.sh");
  } else {
    check(!r.out.includes("isolation-on.sh"), "install.sh without --isolation named the isolation switch; its last lines:\n" + lastLines(r.out));
  }
  const record = await as(["cat", home("apps", "deckterm", "shared", "install.json")], { quiet: true });
  let parsed: unknown = null;
  try {
    parsed = JSON.parse(record.out);
  } catch {
    // checked below
  }
  if (!validInstallRecord(parsed)) throw new Error("install.json is missing or not the record the installer writes");
  check(parsed.publishMode === "nginx", "install.json records publish mode " + parsed.publishMode + ", not nginx");
  baseUrl = "http://127.0.0.1:" + parsed.port;
  await showUnitFacts();
  check((await unitProperty("ActiveState")) === "active", UNIT + " is not active after the install");
  await healthy("DeckTerm after the install", 20_000);
  const res = await fetch(baseUrl + "/api/health");
  const health = await jsonOf(res);
  check(res.status === 200 && health.status === "ok", "/api/health answered " + res.status + " " + String(health.status));
  check(health.release === VERSION, "/api/health names release " + JSON.stringify(health.release) + ", the commit's package.json says " + VERSION);
  // The settings the installer wrote (never printed). Isolation is not on
  // yet: the installer leaves it to the administrator once the first owner
  // exists (install guide 7, steps 3 and 4, and the line read above); U11
  // runs the command it names.
  const settings = parseEnvFile((await as(["cat", home("apps", "deckterm", "shared", ".env")], { quiet: true })).out).values;
  const expected: Record<string, string> = {
    DECKTERM_PUBLISH_MODE: "nginx",
    HOST: "127.0.0.1",
    DECKTERM_OIDC_REQUIRED: "1",
    DECKTERM_OIDC_TENANT_ID: TENANT,
    DECKTERM_OIDC_CLIENT_ID: CLIENT,
    TRUSTED_ORIGINS: PUBLIC_ORIGIN,
  };
  for (const [name, value] of Object.entries(expected)) {
    check(settings[name] === value, "the settings file has " + name + "=" + JSON.stringify(settings[name] ?? null) + ", not the expected value");
  }
  for (const name of ["DECKTERM_OS_ISOLATION", "DECKTERM_LEGACY_NO_BOOTSTRAP", "DECKTERM_RUNTIME_ENV", "DECKTERM_TRUSTED_TEAM"]) {
    check(!(name in settings), "the settings file sets " + name + " right after the install");
  }
}

step("U08", async () => {
  const r = await installerRun("isolation-2-install.txt", 55_000);
  await checkCompanyInstall(r, true);
  check(isolationSwitch, "install.sh printed no isolation line");
  // The isolation switch the installer names (U11 runs it), before anyone
  // owns the server: one refusal, the no-owner sentence, and the settings
  // file exactly as it was. Every other check it runs (the unit, the
  // start-up check, the root helper as data and through sudo) passes here.
  const settingsFile = home("apps", "deckterm", "shared", ".env");
  const beforeText = (await as(["cat", settingsFile], { quiet: true })).out;
  const beforeMode = (await as(["stat", "-c", "%a", settingsFile], { quiet: true })).out.trim();
  const script = isolationSwitch.script.replace(/^~(?=\/)/, me().home);
  const refused = await as(["bash", script], { cwd: me().home, timeoutMs: 30_000, label: "as " + SERVICE_ACCOUNT + ": " + isolationSwitch.command + " (before the first owner exists)" });
  keep("isolation-switch-before-owner.txt", refused.out);
  check(refused.code === 1, failed("before the first owner exists the isolation switch should refuse with exit status 1, but it did not", refused));
  const why = isolationOnRefusals(refused.out);
  check(
    why.length === 1 && why[0] === ISOLATION_ON_NO_OWNER,
    "before the first owner exists the isolation switch should refuse with exactly the no-owner sentence; its refusal lines:\n" + (why.map((line) => "    " + line).join("\n") || "    (none)"),
  );
  check((await as(["cat", settingsFile], { quiet: true })).out === beforeText, "the refused isolation switch changed the settings file");
  check((await as(["stat", "-c", "%a", settingsFile], { quiet: true })).out.trim() === beforeMode, "the refused isolation switch changed the settings file's mode");
  // One journal line per root helper call (the sudoers default !pam_session
  // the root step wrote): three calls as the service account, as DeckTerm
  // makes them, leave sudo's own COMMAND= line each and no PAM session line.
  await Bun.sleep(500);
  const since = Date.now() * 1000;
  const calls = 3;
  for (let i = 0; i < calls; i++) {
    const r = await as(["sudo", "-n", ROOT_HELPER, "check"], { quiet: true });
    check(r.code === 0, failed("as " + SERVICE_ACCOUNT + ": sudo -n " + ROOT_HELPER + " check", r));
  }
  await run(["sudo", "-n", "cat", "/etc/sudoers.d/deckterm-broker"], { label: "the sudoers drop-in the root step wrote" });
  const lines = await helperSudoLines(since, calls);
  show("the service account's sudo lines for the root helper since the three calls", [...lines.commands.map((c) => "COMMAND=" + ROOT_HELPER + (c ? " " + c : "")), ...lines.sessions].join("\n"));
  check(
    lines.commands.filter((c) => c === "check").length === calls,
    "the journal holds " + lines.commands.filter((c) => c === "check").length + " sudo line(s) for the " + calls + " calls of " + ROOT_HELPER + " check, not one per call",
  );
  check(lines.sessions.length === 0, "the journal holds " + lines.sessions.length + " pam_unix(sudo:session) line(s) of the service account's sudo for the root helper:\n" + lines.sessions.map((l) => "    " + l).join("\n"));
  // A site that needs sudo's PAM session for the helper's calls adds one
  // drop-in that sorts after the root step's (sudoers.d files are read in
  // sorted lexical order, and the last matching Defaults entry is used):
  // the session lines are back; without it they are gone again. The file is
  // removed also when a check fails.
  const siteDropIn = "/etc/sudoers.d/zz-deckterm-site";
  const siteSource = join(mkdtempSync(join(tmpdir(), "dk-sudoers-")), "zz-deckterm-site");
  writeFileSync(siteSource, "Defaults!" + ROOT_HELPER + " pam_session\n", { mode: 0o644 });
  try {
    const checked = await run(["sudo", "-n", "visudo", "-c", "-f", siteSource], { label: "visudo -cf of the site drop-in" });
    check(checked.code === 0, failed("visudo -c -f " + siteSource, checked));
    const placed = await run(["sudo", "-n", "install", "-m", "0440", "-o", "root", "-g", "root", siteSource, siteDropIn], { label: "as root: the site drop-in " + siteDropIn });
    check(placed.code === 0, failed("install " + siteDropIn, placed));
    // The whole configuration's check reports each file. Its exit status also
    // counts the machine's own files (on CI's runner a file of its own has
    // the wrong mode), so only this file's own line is required.
    const whole = await run(["sudo", "-n", "visudo", "-c"], { label: "visudo -c with the site drop-in" });
    check(
      whole.out.split("\n").some((line) => line.trim() === siteDropIn + ": parsed OK"),
      "visudo -c did not report " + siteDropIn + " as parsed OK (exit " + whole.code + "); its last lines:\n" + lastLines(whole.out),
    );
    await Bun.sleep(500);
    const sinceSite = Date.now() * 1000;
    const withSite = await as(["sudo", "-n", ROOT_HELPER, "check"], { quiet: true });
    check(withSite.code === 0, failed("as " + SERVICE_ACCOUNT + ": sudo -n " + ROOT_HELPER + " check, with the site drop-in", withSite));
    let back = await helperSudoLines(sinceSite, 1);
    const backBy = Date.now() + 10_000;
    while (back.sessions.length === 0 && Date.now() < backBy) {
      await Bun.sleep(500);
      back = await helperSudoLines(sinceSite, 1);
    }
    show("the helper call's sudo lines with the site drop-in", [...back.commands.map((c) => "COMMAND=" + ROOT_HELPER + (c ? " " + c : "")), ...back.sessions].join("\n"));
    check(back.sessions.length > 0, "with " + siteDropIn + " (Defaults!" + ROOT_HELPER + " pam_session) the helper call left no pam_unix(sudo:session) line: the later drop-in did not win");
  } finally {
    const gone = await run(["sudo", "-n", "unlink", siteDropIn], { label: "as root: remove " + siteDropIn });
    if (gone.code !== 0) {
      // Not there (the install above failed) is fine; still there is not.
      const still = await run(["sudo", "-n", "test", "-e", siteDropIn], { quiet: true });
      check(still.code !== 0, "the site drop-in " + siteDropIn + " could not be removed");
    }
  }
  await Bun.sleep(500);
  const sinceGone = Date.now() * 1000;
  const without = await as(["sudo", "-n", ROOT_HELPER, "check"], { quiet: true });
  check(without.code === 0, failed("as " + SERVICE_ACCOUNT + ": sudo -n " + ROOT_HELPER + " check, after the site drop-in was removed", without));
  const after = await helperSudoLines(sinceGone, 1);
  check(after.commands.length === 1 && after.sessions.length === 0, "after the site drop-in was removed the helper call left " + after.commands.length + " sudo line(s) and " + after.sessions.length + " pam_unix(sudo:session) line(s), not one and none");
});

step("U09", () => addTestOnlyPreload());

/** U09 and L08: the test-only preload, through a test-only drop-in. */
async function addTestOnlyPreload(): Promise<void> {
  if (!standIn) throw new Error("the stand-in issuer is not running");
  // TEST SCAFFOLDING, not part of the guide or of anything the installer or a
  // release ships: the service's requests to Entra go to the stand-in.
  const dir = home(TEST_ONLY_FOLDER);
  const preload = join(dir, "entra-redirect-preload.ts");
  const name = me().name;
  for (const argv of [
    ["sudo", "-n", "install", "-d", "-o", name, "-g", name, "-m", "0700", dir],
    ["sudo", "-n", "install", "-o", name, "-g", name, "-m", "0644", join(REPO_ROOT, "scripts", "fresh-install-e2e", "entra-redirect-preload.ts"), preload],
  ]) {
    check((await run(argv, { quiet: true })).code === 0, "could not place the test-only preload: " + argv.join(" "));
  }
  const dropInPath = home(".config", "systemd", "user", SIGNIN_TEST_ONLY_DROP_IN);
  const draft = join(scratch, "drop-in.conf");
  writeFileSync(draft, signinTestOnlyDropIn({ preloadPath: preload, standIn: standIn.url }), { mode: 0o644 });
  check((await as(["mkdir", "-p", join(dropInPath, "..")], { quiet: true })).code === 0, "could not create the drop-in folder");
  check((await run(["sudo", "-n", "install", "-o", name, "-g", name, "-m", "0644", draft, dropInPath], { quiet: true })).code === 0, "could not write the test-only drop-in");
  const reload = await as(["systemctl", "--user", "daemon-reload"]);
  check(reload.code === 0, failed("systemctl --user daemon-reload", reload));
  const restart = await as(["systemctl", "--user", "restart", UNIT]);
  check(restart.code === 0, failed("restarting " + UNIT + " with the drop-in", restart));
  check((await unitProperty("Environment")).includes("DECKTERM_E2E_ENTRA_TO="), "the drop-in is not in effect");
  await healthy("DeckTerm with the test-only drop-in", 15_000);
}

step("U10", () => becomeOwner());

/** U10 and L09: the first person signs in and becomes the owner with the setup token. */
async function becomeOwner(): Promise<void> {
  if (!standIn) throw new Error("the stand-in issuer is not running");
  const walk = await walkSignIn({ base: baseUrl, publicOrigin: PUBLIC_ORIGIN, standIn, person: OWNER, jar: ownerJar });
  rememberSession(ownerJar);
  check(walk.callbackStatus === 302 && ownerJar.has(SESSION_COOKIE), "the first person's callback answered " + walk.callbackStatus + " (landing " + JSON.stringify(walk.landing) + ") and set no session cookie");
  check((walk.landing ?? "").startsWith("/signin"), "before setup the callback sent the browser to " + JSON.stringify(walk.landing) + ", not the sign-in page with the setup form");
  check(standIn.issuer.clientAssertions.length > 0, "the stand-in saw no signed client assertion from DeckTerm");
  // The command the installer printed (1.6), through a pseudo-terminal.
  check(tokenCommand, "install.sh printed no token command in step " + STEP_OF.install);
  const r = await as(["script", "-q", "-e", "-c", tokenCommand, "/dev/null"], { cwd: me().home, quiet: true });
  check(r.code === 0, "the printed token command exited " + r.code + " (its output is withheld: it may hold the token)");
  token = shownToken(r.out);
  check(token, "setup-token.ts --show printed no token line (its output is withheld)");
  const res = await apiAs(ownerJar, "POST", "/api/bootstrap", { token });
  const body = await jsonOf(res);
  check(res.status === 200 && body.ok === true, "the token did not make the signed-in person the owner: " + res.status + " " + String(body.error ?? ""));
  const who = await jsonOf(await apiAs(ownerJar, "GET", "/api/auth/me"));
  check(who.role === "owner", "after setup /api/auth/me answered role " + String(who.role));
}

step("U11", async () => {
  const before = await beforeSwitch();
  const terminal = await openServiceAccountTerminal();
  await switchOn(before, terminal);
});

type BeforeSwitch = { sw: IsolationSwitchLine; settingsFile: string; beforeText: string };
type ServiceAccountTerminal = { ownerTerminal: string; inside: NonNullable<ReturnType<typeof readIdentity>> };

/** U11 and L14, first part: the switch line was read, the settings file does
 *  not switch isolation on yet, and the facts that decide whether DeckTerm
 *  reaches its root helper are printed. */
async function beforeSwitch(): Promise<BeforeSwitch> {
  const sw = isolationSwitch;
  check(sw, "step " + STEP_OF.switchLine + " read no isolation line from the installer");
  const settingsFile = home("apps", "deckterm", "shared", ".env");
  const beforeText = (await as(["cat", settingsFile], { quiet: true })).out;
  const before = parseEnvFile(beforeText).values;
  check(!(ISOLATION_SETTING.name in before), "the settings file already sets " + ISOLATION_SETTING.name);
  // The facts that decide whether DeckTerm reaches its root helper from the
  // user service, printed before the restart that needs them.
  await showUnitFacts();
  await as(["sudo", "-n", ROOT_HELPER, "check"], { label: "as " + SERVICE_ACCOUNT + ": sudo -n " + ROOT_HELPER + " check" });
  return { sw, settingsFile, beforeText };
}

/** U11 and L10: a terminal the owner opens while isolation is off. */
async function openServiceAccountTerminal(): Promise<ServiceAccountTerminal> {
  // A terminal the owner opens while isolation is still off: its shell runs
  // under the service account, in DeckTerm's shared tmux server.
  const opened = await apiAs(ownerJar, "POST", "/api/terminals", { cwd: me().home, cols: 80, rows: 24 });
  const openedBody = await jsonOf(opened);
  check(opened.status === 200 && typeof openedBody.id === "string", "the owner opening a terminal before the switch answered " + opened.status + " " + JSON.stringify(openedBody.reason ?? openedBody.error ?? null));
  const ownerTerminal = openedBody.id as string;
  const probe = identityProbe("owner");
  const answer = await inTerminal(ownerJar, ownerTerminal, probe.command, probe.pattern);
  const inside = readIdentity(answer.text, "owner");
  check(inside, "the owner's terminal's answer could not be read");
  say("the owner's terminal before the switch says: pid " + inside.pid + ", uid " + inside.uid + ", user " + inside.user);
  check(inside.uid === me().uid, "before the switch the owner's shell says uid " + inside.uid + ", not the service account's " + me().uid);
  const shellBefore = await processOwner(inside.pid);
  check(shellBefore?.uid === me().uid, "as root, the owner's shell " + inside.pid + " belongs to " + JSON.stringify(shellBefore?.line ?? null) + ", not the service account");
  return { ownerTerminal, inside };
}

/** U11 and L14: the switch the installer named, the restart it prints, and
 *  what the restart does: isolation on, the terminal opened before it gone. */
async function switchOn(pre: BeforeSwitch, terminal: ServiceAccountTerminal): Promise<void> {
  const { sw, settingsFile, beforeText } = pre;
  const { ownerTerminal, inside } = terminal;
  // The command the installer's last line names (install guide 7, step 4),
  // as the service account: it checks what start-up checks, writes the one
  // line through the Setup panel's write and prints the restart.
  const script = sw.script.replace(/^~(?=\/)/, me().home);
  const switched = await as(["bash", script], { cwd: me().home, timeoutMs: 30_000, label: "as " + SERVICE_ACCOUNT + ": " + sw.command + " (the installer's line)" });
  keep("isolation-switch.txt", switched.out);
  check(switched.code === 0, failed(sw.command + " (the isolation switch)", switched));
  const said = outputLines(switched.out);
  check(said[0] === ISOLATION_ON_SWITCHED, "the isolation switch's first line is " + JSON.stringify(said[0] ?? null) + ", not " + JSON.stringify(ISOLATION_ON_SWITCHED));
  check(said.includes(ISOLATION_ON_ONE_TERMINAL), "the isolation switch did not say that one terminal is open and what the restart does to it: " + JSON.stringify(ISOLATION_ON_ONE_TERMINAL));
  // What the restart ends and what it does not end, before the restart line.
  check(said.includes(ISOLATION_ON_DETACHED), "the isolation switch did not say what the restart does not end: " + JSON.stringify(ISOLATION_ON_DETACHED));
  check(said.indexOf(ISOLATION_ON_ONE_TERMINAL) < said.indexOf(ISOLATION_ON_RESTART_LEAD) && said.indexOf(ISOLATION_ON_DETACHED) < said.indexOf(ISOLATION_ON_RESTART_LEAD), "the isolation switch printed its restart line before the lines about the open terminal");
  const named = isolationOnOpenTerminals(switched.out, ISOLATION_ON_ONE_TERMINAL);
  check(named.length === 1 && named[0]!.folder === "~", "the isolation switch should name the one open terminal's folder ~ (the service account's home); it named: " + JSON.stringify(named));
  const restartCommand = isolationOnRestart(switched.out);
  const mode = await as(["stat", "-c", "%a", settingsFile], { quiet: true });
  check(mode.out.trim() === "600", "the settings file has mode " + mode.out.trim() + " after the isolation switch, not 600");
  const written = (await as(["cat", settingsFile], { quiet: true })).out;
  check(written === beforeText + (beforeText === "" || beforeText.endsWith("\n") ? "" : "\n") + ISOLATION_SETTING.name + "=" + ISOLATION_SETTING.value + "\n", "the isolation switch changed more than the one line " + ISOLATION_SETTING.name + "=" + ISOLATION_SETTING.value + " at the end of the settings file");
  const pidBefore = await unitProperty("MainPID");
  // Microseconds, as the journal's __REALTIME_TIMESTAMP: the root helper
  // calls of the restarted server are read from here on.
  const sinceRestart = Date.now() * 1000;
  const restart = await as(restartCommand.argv, { label: "as " + SERVICE_ACCOUNT + ": " + restartCommand.line + " (the isolation switch's line)" });
  check(restart.code === 0, failed(restartCommand.line, restart));
  await healthy("DeckTerm with " + ISOLATION_SETTING.name + "=" + ISOLATION_SETTING.value, 40_000);
  const pidAfter = await unitProperty("MainPID");
  check(pidAfter !== pidBefore && pidAfter !== "0", "the service's main process did not change (" + pidBefore + " before, " + pidAfter + " after)");
  // What it said when it started, for the reader of the log.
  show("the service's journal after the restart with isolation (last 25 lines)", await serviceJournal(25));
  // The owner's earlier terminal ended with its shell: gone as root sees it,
  // no longer listed, and counted in the start-up line.
  const goneBy = Date.now() + 15_000;
  let shellAfter = await processOwner(inside.pid);
  while (shellAfter && Date.now() < goneBy) {
    await Bun.sleep(500);
    shellAfter = await processOwner(inside.pid);
  }
  check(shellAfter === null, "after the restart with isolation the owner's earlier shell " + inside.pid + " still runs: " + JSON.stringify(shellAfter?.line ?? null));
  // The list holds the newest ended rows too: the earlier terminal is either
  // not listed or listed as ended.
  const listed = await listedTerminals(ownerJar);
  const earlierEntry = listed.list.find((t) => t.id === ownerTerminal);
  check(listed.status === 200 && (!earlierEntry || earlierEntry.sessionStatus === "ended"), "after the restart GET /api/terminals as the owner answered " + listed.status + " and lists the earlier terminal with sessionStatus " + JSON.stringify(earlierEntry?.sessionStatus ?? null) + ", not ended");
  say("after the restart the earlier terminal is " + (earlierEntry ? "listed with sessionStatus " + earlierEntry.sessionStatus : "not listed"));
  const startupLine = earlierTerminalsEndedLine(await serviceJournal(400));
  check(startupLine?.ended === 1 && startupLine.withSession === 1, "the service's journal holds no start-up line \"... (1 opened before isolation, 1 of them with their tmux session ended)\"; read: " + JSON.stringify(startupLine));
  const settings = parseEnvFile((await as(["cat", settingsFile], { quiet: true })).out).values;
  check(settings[ISOLATION_SETTING.name] === ISOLATION_SETTING.value, "the settings file has " + ISOLATION_SETTING.name + "=" + JSON.stringify(settings[ISOLATION_SETTING.name] ?? null));
  check(settings.DECKTERM_OIDC_REQUIRED === "1" && settings.DECKTERM_PUBLISH_MODE === "nginx", "the isolation switch changed the company sign-in settings");
  // In force: the running server tells its owner that isolation is on.
  const status = await apiAs(ownerJar, "GET", "/api/foundation/status");
  const body = await jsonOf(status);
  const isolation = body.isolation as { enabled?: unknown } | undefined;
  check(status.status === 200 && isolation?.enabled === true, "GET /api/foundation/status as the owner answered " + status.status + " with isolation " + JSON.stringify(isolation ?? null) + ", not on");
  // The server's own root helper calls since the restart (its start-up
  // check among them): sudo's line each, and no PAM session line.
  const serverCalls = await helperSudoLines(sinceRestart, 1);
  check(serverCalls.commands.length > 0, "the journal holds no sudo line of the service account for the root helper since the restart, though DeckTerm checks the helper when it starts with isolation on");
  check(serverCalls.sessions.length === 0, "the journal holds " + serverCalls.sessions.length + " pam_unix(sudo:session) line(s) of the service's own sudo for the root helper since the restart:\n" + serverCalls.sessions.map((l) => "    " + l).join("\n"));
  // Run again: isolation is on, so nothing to do, exit 0, nothing written.
  const again = await as(["bash", script], { cwd: me().home, timeoutMs: 30_000, label: "as " + SERVICE_ACCOUNT + ": " + sw.command + " (again, with isolation on)" });
  keep("isolation-switch-again.txt", again.out);
  check(again.code === 0, failed(sw.command + " run again with isolation on should say Nothing to do and exit 0, but it did not", again));
  check(outputLines(again.out)[0] === ISOLATION_ON_NOTHING_TO_DO, "run again, the isolation switch said " + JSON.stringify(outputLines(again.out)[0] ?? null) + ", not " + JSON.stringify(ISOLATION_ON_NOTHING_TO_DO));
  check((await as(["cat", settingsFile], { quiet: true })).out === written, "the isolation switch run again changed the settings file");
}

step("U12", () => makeColleagueAccounts());

/** U12 and L15: the colleagues' Unix accounts, as section 7 says. */
async function makeColleagueAccounts(list: Colleague[] = colleagues): Promise<void> {
  await run(["grep", "-E", "^(USERGROUPS_ENAB|HOME_MODE|UMASK)", "/etc/login.defs"], { label: "what useradd does here (/etc/login.defs)" });
  for (const c of list) {
    const existing = await run(["getent", "passwd", c.unix], { quiet: true });
    check(existing.code !== 0, "an account named " + c.unix + " exists already: this test needs a fresh machine");
    for (const argv of colleagueAccountCommands(c.unix)) {
      const r = await run(argv, { label: "as the administrator: " + argv.filter((w) => w !== "-n").join(" ") });
      check(r.code === 0, failed(argv.join(" "), r));
    }
    const entry = (await run(["getent", "passwd", c.unix], { quiet: true })).out.trim().split(":");
    c.uid = Number(entry[2]);
    c.home = entry[5] ?? "";
    check(c.home === "/home/" + c.unix, "the account's home is " + c.home + ", not /home/" + c.unix + " as section 7's chmod line assumes");
    check(Number.isInteger(c.uid) && c.uid >= 1000 && c.uid !== me().uid, c.unix + " has uid " + c.uid + ", not 1000 or above (section 7)");
    const ids = await run(["id", c.unix], { label: "id " + c.unix });
    check(new RegExp("gid=\\d+\\(" + c.unix + "\\)").test(ids.out), c.unix + " has no private primary group of its own: " + ids.out.trim());
    check(new RegExp("\\(" + PERSON_GROUP + "\\)").test(ids.out), c.unix + " is not in " + PERSON_GROUP + ": " + ids.out.trim());
    const stat = await run(["sudo", "-n", "stat", "-c", "%a %U:%G", c.home], { label: "the home of " + c.unix });
    check(stat.out.trim() === "700 " + c.unix + ":" + c.unix, "the home of " + c.unix + " is " + JSON.stringify(stat.out.trim()) + ", not 700 and its own");
  }
}

step("U13", () => addAndLinkColleagues());

/** U13 and L16: each colleague signs in, is added, linked and given their home, and signs in again. */
async function addAndLinkColleagues(list: Colleague[] = colleagues): Promise<void> {
  for (const c of list) {
    // 8.7, step 1: the colleague signs in; DeckTerm does not know them yet.
    const first = await signIn(c.person, c.jar);
    check(first.status === 403, "colleague " + c.label + "'s first sign-in answered " + first.status + " (landing " + JSON.stringify(first.landing) + "), not the page for a person nobody added");
    check(first.page.includes(NOT_INVITED_TITLE), "colleague " + c.label + "'s first sign-in did not show " + JSON.stringify(NOT_INVITED_TITLE));
    const shown = objectIdOnPage(first.page);
    check(shown === c.person.oid, "the page shows object ID " + JSON.stringify(shown) + ", not the one the stand-in signed in");
    check(!c.jar.has(SESSION_COOKIE), "DeckTerm gave a session to a person nobody added");
    // 8.7, step 2: the owner adds them by that object ID (the Users panel's
    // "Add a person" form: POST /api/users with provider oidc).
    const add = await apiAs(ownerJar, "POST", "/api/users", { provider: "oidc", objectId: shown, email: c.person.email, displayName: c.person.name, role: "member" });
    const added = await jsonOf(add);
    const user = added.user as { id?: unknown } | undefined;
    check(add.status === 200 && typeof user?.id === "string", "adding colleague " + c.label + " answered " + add.status + " " + JSON.stringify(added.reason ?? added.error ?? null));
    c.userId = user.id as string;
    // Section 7 step 5 and 8.7: "Unix account", "Link" (POST /api/os-mappings).
    const link = await apiAs(ownerJar, "POST", "/api/os-mappings", { userId: c.userId, osUsername: c.unix });
    const linked = await jsonOf(link);
    check(link.status === 200, "linking colleague " + c.label + " to " + c.unix + " answered " + link.status + " " + JSON.stringify(linked.reason ?? linked.error ?? null) + (linked.message ? " (" + String(linked.message) + ")" : ""));
    check(typeof linked.rootProvisioned === "string" && linked.rootProvisioned, "the link did not give " + c.unix + "'s home as a folder (rootProvisioned " + JSON.stringify(linked.rootProvisioned ?? null) + "): the home did not pass DeckTerm's checks");
    c.homeRootId = linked.rootProvisioned as string;
    const roots = ((await jsonOf(await apiAs(ownerJar, "GET", "/api/foundation/status"))).roots ?? []) as Array<{ id?: string; path?: string }>;
    const root = roots.find((r) => r.id === c.homeRootId);
    check(root?.path === c.home, "the folder the link gave is " + JSON.stringify(root?.path ?? null) + ", not " + c.home);
    // 8.7: "Folders", "Give folder" gives root.use and terminal.create on
    // the folder, whatever of the two is still missing (web/users-admin.js).
    const grants = ((await jsonOf(await apiAs(ownerJar, "GET", "/api/grants?userId=" + encodeURIComponent(c.userId)))).grants ?? []) as Array<{ capability?: string; resourceType?: string; resourceId?: string }>;
    for (const capability of ["root.use", "terminal.create"]) {
      if (grants.some((g) => g.capability === capability && g.resourceType === "root" && g.resourceId === c.homeRootId)) continue;
      const give = await apiAs(ownerJar, "POST", "/api/grants", { userId: c.userId, capability, resourceType: "root", resourceId: c.homeRootId });
      const given = await jsonOf(give);
      check(give.status === 200, "giving colleague " + c.label + " " + capability + " on their home answered " + give.status + " " + JSON.stringify(given.reason ?? given.error ?? null));
    }
    // 8.7, step 3: the colleague signs in again and is in.
    const again = await signIn(c.person, c.jar);
    check(again.status === 302 && c.jar.has(SESSION_COOKIE), "colleague " + c.label + "'s second sign-in answered " + again.status + " (landing " + JSON.stringify(again.landing) + ") without a session");
    const who = await jsonOf(await apiAs(c.jar, "GET", "/api/auth/me"));
    check(who.role === "member", "colleague " + c.label + " is signed in with role " + String(who.role) + ", not member");
  }
}

step("U14", () => openColleagueTerminals());

/** U14 and L17: each colleague's terminal runs under their own Unix account. */
async function openColleagueTerminals(list: Colleague[] = colleagues): Promise<void> {
  for (const c of list) {
    const res = await apiAs(c.jar, "POST", "/api/terminals", { cwd: c.home, cols: 80, rows: 24 });
    const body = await jsonOf(res);
    check(res.status === 200 && typeof body.id === "string", "colleague " + c.label + " opening a terminal in their home answered " + res.status + " " + JSON.stringify(body.reason ?? body.error ?? null));
    c.terminalId = body.id as string;
    // Inside: what the shell itself says.
    const tag = "who" + c.label.toLowerCase();
    const probe = identityProbe(tag);
    const answer = await inTerminal(c.jar, c.terminalId, probe.command, probe.pattern);
    const inside = readIdentity(answer.text, tag);
    check(inside, "the terminal's answer could not be read");
    say("colleague " + c.label + "'s terminal says: pid " + inside.pid + ", uid " + inside.uid + ", user " + inside.user);
    check(inside.uid === c.uid && inside.user === c.unix, "colleague " + c.label + "'s shell says uid " + inside.uid + " (" + inside.user + "), not " + c.uid + " (" + c.unix + ")");
    check(inside.uid !== me().uid, "colleague " + c.label + "'s shell runs as the service account");
    c.shellPid = inside.pid;
    // Outside: the process's owner as root sees it.
    const owner = await processOwner(inside.pid);
    check(owner, "as root, no process " + inside.pid + " was found");
    check(owner.uid === c.uid && owner.uid !== me().uid, "as root, the shell " + inside.pid + " belongs to uid " + owner.uid + " (" + owner.user + "), not " + c.uid + " (" + c.unix + ")");
    // Facts: everything that runs under the account, and its tmux unit.
    await run(["sudo", "-n", "ps", "-o", "pid=,uid=,user=,cmd=", "-u", String(c.uid)], { label: "as root: every process of " + c.unix });
    await run(["sudo", "-n", "systemctl", "status", "--no-pager", "--lines=0", "deckterm-tmuxsrv-" + c.uid + ".scope"], { label: "as root: the tmux unit of " + c.unix });
  }
}

step("U15", async () => {
  const [a, b] = colleagues as [Colleague, Colleague];
  // Each one leaves a marker in their own home, through their own shell, with
  // the shell's default mode (readable by all): only the closed home keeps it
  // private, as section 7 says.
  for (const c of colleagues) {
    c.marker = "WALL" + c.label + "-" + crypto.randomUUID().slice(0, 8);
    const [label, rest] = c.marker.split("-") as [string, string];
    await inTerminal(c.jar, c.terminalId, "printf '%s-%s\\n' " + label + " " + rest + " > ~/wall-check.txt; echo made-$((6*7))", /made-42/);
    const st = await run(["sudo", "-n", "stat", "-c", "%U %a", join(c.home, "wall-check.txt")], { label: "as root: the marker file of " + c.unix });
    check(st.out.trim().startsWith(c.unix + " "), "the marker file in " + c.home + " is not " + c.unix + "'s own: " + JSON.stringify(st.out.trim()));
  }
  // 1. B attaches to A's terminal.
  const attach = await attachAs(b.jar, a.terminalId);
  check(!attach.opened, "colleague B attached to colleague A's terminal (the WebSocket opened)");
  say("B's attach to A's terminal was refused (close code " + String(attach.closeCode ?? "none") + ")");
  // 2. B lists and reads A's home through the Files routes.
  const listing = await apiAs(b.jar, "GET", "/api/browse?path=" + encodeURIComponent(a.home));
  const listingText = await listing.text();
  check(listing.status >= 400, "colleague B listed colleague A's home: GET /api/browse answered " + listing.status);
  check(!listingText.includes("wall-check.txt") && !listingText.includes(a.marker), "the refused listing of A's home still names A's file");
  const read = await apiAs(b.jar, "GET", "/api/files/content?path=" + encodeURIComponent(join(a.home, "wall-check.txt")));
  const readText = await read.text();
  check(read.status >= 400, "colleague B read a file in colleague A's home: GET /api/files/content answered " + read.status);
  check(!readText.includes(a.marker), "the refused read of A's file still holds A's marker");
  say("B's Files requests for A's home were refused (" + listing.status + " and " + read.status + ")");
  // 3. A's shell reads a file in B's home.
  const cross = await inTerminal(a.jar, a.terminalId, "cat " + join(b.home, "wall-check.txt") + " 2>&1; echo crossed-$((6*7))", /crossed-42/);
  check(!cross.text.includes(b.marker), "colleague A's shell read colleague B's file");
  check(cross.text.includes("Permission denied"), "colleague A's shell did not say Permission denied for B's file; it showed: " + JSON.stringify(cross.text.slice(-300)));
  say("A's shell could not read B's file: Permission denied");
});

step("U16", async () => {
  const a = colleagues[0]!;
  const pidBefore = await unitProperty("MainPID");
  // The documented way (install guide 7 step 4, 8.6): as the service account.
  const restart = await as(["systemctl", "--user", "restart", UNIT]);
  check(restart.code === 0, failed("systemctl --user restart " + UNIT, restart));
  await healthy("DeckTerm after systemctl --user restart", 40_000);
  const pidAfter = await unitProperty("MainPID");
  check(pidAfter !== pidBefore && pidAfter !== "0", "the service's main process did not change (" + pidBefore + " before, " + pidAfter + " after)");
  await listedAsActive(a.jar, a.terminalId, "after the restart, colleague A's terminal " + a.terminalId);
  const probe = identityProbe("again");
  const answer = await inTerminal(a.jar, a.terminalId, probe.command, probe.pattern, 20_000);
  const inside = readIdentity(answer.text, "again");
  check(inside, "the terminal's answer after the restart could not be read");
  check(inside.uid === a.uid, "after the restart A's shell says uid " + inside.uid + ", not " + a.uid);
  check(inside.pid === a.shellPid, "after the restart A's terminal answers from shell " + inside.pid + ", not the shell " + a.shellPid + " it had before");
  const owner = await processOwner(inside.pid);
  check(owner?.uid === a.uid, "as root, A's shell " + inside.pid + " belongs to " + JSON.stringify(owner?.line ?? null) + " after the restart");
});

step("U17", async () => {
  const doc = await doctorReport("after the install", "isolation-doctor.txt");
  // The guide's command-line doctor (1.7), printed for the reader; the
  // assertions below are on the Setup doctor, which also checks the root helper.
  const cli = await as(["bash", "-c", GUIDE_CLI_DOCTOR], { cwd: me().home, timeoutMs: 10_000, label: "as " + SERVICE_ACCOUNT + ": " + GUIDE_CLI_DOCTOR });
  keep("isolation-cli-doctor.txt", cli.out);
  const broker = doc.checks.find((c) => c.id === BROKER_DOCTOR_ID);
  check(broker, "the Setup doctor printed no line about the root helper (" + BROKER_DOCTOR_ID + ")");
  check(broker.status === "ok" && BROKER_FITS.test(String(broker.message)), "the Setup doctor says about the root helper: " + String(broker.status) + ": " + String(broker.message));
  // The pass sets up no reverse proxy (install guide 8.5), so a line that
  // says nginx is not installed is expected; any other failed line is not.
  const failedLines = unexpectedFailures(doc.lines);
  check(failedLines.length === 0, "the Setup doctor printed " + failedLines.length + " failed line(s) besides the missing nginx:\n" + failedLines.map((l) => "    " + l).join("\n"));
});

// ── Round 2: the first upgrade of the company's server ────────────────────

step("U18", async () => {
  // A stand-in "next release", made on this machine outside the service
  // account's install: the commit under test, then one commit that raises the
  // version (package.json; nothing else in the tree names it for the build or
  // the upgrade) and adds one comment line to one program of the root helper.
  const next = nextVersion(VERSION);
  const repo = join(scratch, "next-release");
  mkdirSync(repo, { mode: 0o700 });
  const copied = await run(["bash", "-c", 'set -o pipefail; git -C "$1" archive --format=tar HEAD | tar -x -C "$2"', "copy-commit", REPO_ROOT, repo], { label: "git archive HEAD of the commit under test, unpacked into a scratch folder" });
  check(copied.code === 0, failed("copying the commit under test into the scratch clone", copied));
  const git = async (args: string[], quiet = true) => {
    const r = await run(["git", "-c", "user.name=fresh-install-isolation", "-c", "user.email=fresh-install-isolation@ci.invalid", "-c", "init.defaultBranch=main", "-C", repo, ...args], { quiet, label: "git " + args.join(" ") });
    check(r.code === 0, failed("git " + args.join(" ") + " in the scratch clone", r));
    return r;
  };
  await git(["init", "-q"]);
  await git(["add", "-A", "-f"]);
  await git(["commit", "-q", "-m", "the commit under test"]);
  const pkg = join(repo, "package.json");
  writeFileSync(pkg, standInPackageJson(readFileSync(pkg, "utf8"), next));
  const program = join(repo, "scripts", "broker", STAND_IN_PROGRAM);
  writeFileSync(program, standInProgramText(readFileSync(program, "utf8")));
  await git(["add", "-A", "-f"]);
  await git(["commit", "-q", "-m", "stand-in next release " + next + ": a higher version and one comment line in " + STAND_IN_PROGRAM]);
  await git(["diff", "--stat", "HEAD~1", "HEAD"], false);
  await git(["diff", "HEAD~1", "HEAD"], false);
  // Its archive and SHA256SUMS, as U06 builds the first one.
  const out = join(scratch, "next-release-archive");
  const built = await run(["bun", "run", join(repo, "scripts", "build-release.ts"), "--commit", "HEAD", "--out", out], { timeoutMs: 30_000, label: "bun run <scratch clone>/scripts/build-release.ts --commit HEAD --out <scratch folder>" });
  check(built.code === 0, failed("scripts/build-release.ts for the stand-in", built));
  const archive = "deckterm-" + next + ".tar.gz";
  check(existsSync(join(out, archive)) && existsSync(join(out, "SHA256SUMS")), "the build made no " + archive + " and SHA256SUMS in its output folder");
  // "Download the two files elsewhere, copy them in" (install guide 4): into
  // a folder of the service account's own.
  const dir = home(UPGRADE_FOLDER);
  const made = await as(["install", "-d", "-m", "0700", dir], { quiet: true });
  check(made.code === 0, failed("making " + dir, made));
  const name = me().name;
  for (const file of [archive, "SHA256SUMS"]) {
    const r = await run(["sudo", "-n", "install", "-o", name, "-g", name, "-m", "0600", join(out, file), join(dir, file)], { label: "copy " + file + " in for " + name });
    check(r.code === 0, failed("copying " + file + " in for the service account", r));
  }
  nextRelease = { version: next, out, archive };
  say("the stand-in next release " + next + " is ready; it differs from " + VERSION + " in package.json's version and in one comment line of scripts/broker/" + STAND_IN_PROGRAM);
});

step("U19", async () => {
  const nr = nextRelease;
  check(nr, "step U18 built no stand-in release");
  const a = colleagues[0]!;
  const dir = home(UPGRADE_FOLDER);
  const pidBefore = await unitProperty("MainPID");
  // The guide's command for a server without internet access (section 4),
  // as the service account, from the running release.
  const r = await as(
    ["bash", home("apps", "deckterm", "current", "scripts", "upgrade.sh"), "--archive", join(dir, nr.archive), "--sums", join(dir, "SHA256SUMS")],
    { cwd: me().home, timeoutMs: 100_000, label: "as " + SERVICE_ACCOUNT + ": bash ~/apps/deckterm/current/scripts/upgrade.sh --archive ~/" + UPGRADE_FOLDER + "/" + nr.archive + " --sums ~/" + UPGRADE_FOLDER + "/SHA256SUMS" },
  );
  keep("isolation-upgrade.txt", r.out);
  check(r.code === 0, failed("upgrade.sh", r));
  const lines = outputLines(r.out);
  const helperLines = lines.filter((l) => l.includes("root helper")).map((l) => "    " + l).join("\n") || "    (none)";
  const done = lines.findIndex((l) => l.startsWith(doneLine(nr.version)));
  check(done >= 0, "upgrade.sh did not print " + JSON.stringify(doneLine(nr.version)) + "; its last lines:\n" + lastLines(r.out));
  // The installed helper is the old release's copy, and the old release is
  // kept (previous): a plain order that names it, the restart after the root
  // step, then the installer command, one line after another.
  const order = helperOlderLines(VERSION, nr.version, STAND_IN_PROGRAM);
  const left = lines.indexOf(order[0]);
  check(left >= 0, "upgrade.sh did not print " + JSON.stringify(order[0]) + "; its lines about the root helper:\n" + helperLines);
  check(left > done, "upgrade.sh printed the step left for an administrator before its Done line, not after it");
  order.forEach((sentence, i) => {
    check(lines[left + i] === sentence, "upgrade.sh's line " + (i + 1) + " of the step left for an administrator is " + JSON.stringify(lines[left + i] ?? null) + ", not " + JSON.stringify(sentence));
  });
  restartCommand = upgradeRestart(r.out);
  check(lines[left + order.length] === upgradeRestartLine(UNIT), "after the order upgrade.sh printed " + JSON.stringify(lines[left + order.length] ?? null) + ", not " + JSON.stringify(upgradeRestartLine(UNIT)));
  pointer = installerPointer(r.out);
  check(lines[left + order.length + 1]?.endsWith(pointer.line), "upgrade.sh did not print the line with the installer command right after the restart line");
  check(!lines.some((l) => l.startsWith(HELPER_MAY_BE_LEFT) || l.startsWith(HELPER_CONDITION)), "upgrade.sh gave the cautious wording with a condition, though the old release whose copy the helper is, is kept; its lines about the root helper:\n" + helperLines);
  check(!lines.some((l) => l.startsWith(HELPER_CHECKED_LEAD)), "upgrade.sh said the root helper fits or is a newer release's copy, though it is the old release's; its lines about the root helper:\n" + helperLines);
  check(!lines.some((l) => l.startsWith(HELPER_NOT_CHECKED_LEAD)), "upgrade.sh could not compare the root helper; its lines about the root helper:\n" + helperLines);
  say("the upgrade says to restart with: " + restartCommand.line + "; and points to: " + pointer.line);
  await healthy("DeckTerm after the upgrade", 30_000);
  const pidAfter = await unitProperty("MainPID");
  check(pidAfter !== pidBefore && pidAfter !== "0", "the service's main process did not change with the upgrade (" + pidBefore + " before, " + pidAfter + " after)");
  const release = await runningRelease();
  check(release === nr.version, "/api/health names release " + JSON.stringify(release) + " after the upgrade, not " + nr.version);
  show("the service's journal after the upgrade (last 25 lines)", await serviceJournal(25));
  await terminalStillThere(a, "afterup", "the upgrade");
  await wallHolds("the upgrade");
});

step("U20", async () => {
  const nr = nextRelease;
  const p = pointer;
  check(nr && p, "steps U18 and U19 left no release or installer command to look at");
  // The Setup doctor meanwhile: a warning that names the program, not a failure.
  const doc = await doctorReport("after the upgrade", "isolation-doctor-after-upgrade.txt");
  const broker = doc.checks.find((c) => c.id === BROKER_DOCTOR_ID);
  check(broker, "the Setup doctor printed no line about the root helper (" + BROKER_DOCTOR_ID + ") after the upgrade");
  const names = brokerDiffers(String(broker.message));
  check(broker.status === "warning" && names?.join(", ") === STAND_IN_PROGRAM, "after the upgrade the Setup doctor says about the root helper: " + String(broker.status) + ": " + String(broker.message) + " (expected a warning that names " + STAND_IN_PROGRAM + ")");
  const failedLines = unexpectedFailures(doc.lines);
  check(failedLines.length === 0, "after the upgrade the Setup doctor printed failed line(s) besides the missing nginx:\n" + failedLines.map((l) => "    " + l).join("\n"));
  // The installer command the upgrade pointed to, exactly as printed.
  const r = await as(p.argv, { cwd: me().home, timeoutMs: 15_000, label: "as " + SERVICE_ACCOUNT + ": " + p.line + " (the line the upgrade printed)" });
  keep("isolation-installer-after-upgrade.txt", r.out);
  check(r.code === 1, failed("the installer command the upgrade pointed to should exit 1 with the root step, but it did not", r));
  const lines = outputLines(r.out);
  const first = lines.slice(0, 6).map((l) => "    " + l).join("\n");
  // The same plain order as the upgrade's: the old release named, no condition.
  const why = installedOlder(VERSION, nr.version, STAND_IN_PROGRAM);
  check(lines[0]?.startsWith(installedLead(SERVICE_ACCOUNT)) && lines[0].endsWith(", and " + why + "."), "the installer's first line is " + JSON.stringify(lines[0] ?? null) + ", not " + JSON.stringify(installedLead(SERVICE_ACCOUNT) + "... , and " + why + "."));
  check(lines[1] === INSTALLED_LEFT_LINE, "the installer's second line is " + JSON.stringify(lines[1] ?? null) + ", not " + JSON.stringify(INSTALLED_LEFT_LINE));
  check(lines[2] === ROOT_STEP_AGAIN_HEADING, "the installer's third line is " + JSON.stringify(lines[2] ?? null) + ", not the plain heading " + JSON.stringify(ROOT_STEP_AGAIN_HEADING));
  // The reasons under the heading, up to the list of what the step does.
  const doesAt = lines.indexOf("It does exactly this, and nothing else:");
  const reasons = doesAt > 3 ? lines.slice(3, doesAt) : [];
  check(reasons.includes("  - " + why), "the installer's reasons for the root step are " + JSON.stringify(reasons) + ", without " + JSON.stringify("  - " + why) + "; its first lines:\n" + first);
  if (reasons.length > 1) say("the installer names other reasons beside the root helper: " + reasons.filter((l) => l !== "  - " + why).join(" | "));
  check(!lines.some((l) => l.includes(HELPER_CONDITION)), "the installer gave the condition for a helper that is no kept release's copy; its first lines:\n" + first);
  // Its last line: restart DeckTerm after the root step, with the same command
  // the upgrade printed.
  const restart = installedRestart(r.out);
  check(restartCommand !== null && restart.line === restartCommand.line, "the installer says to restart with " + JSON.stringify(restart.line) + ", the upgrade with " + JSON.stringify(restartCommand?.line ?? null));
  check(lines.filter(Boolean).at(-1)?.startsWith("After it has run, restart DeckTerm"), "the installer's last line is " + JSON.stringify(lines.filter(Boolean).at(-1) ?? null) + ", not the line that says to restart DeckTerm after the root step");
  // The running release has a VERSION file, so it is treated as a published
  // one: download lines, and under them the sentence for "a server without
  // internet access, or for a release that is not published on GitHub". The
  // stand-in is that second case.
  newRootStep = printedPublishedIsolationRootStep(r.out);
  check(newRootStep.version === nr.version, "the printed root step is for release " + newRootStep.version + ", not the running " + nr.version);
  check(newRootStep.user === SERVICE_ACCOUNT, "the printed root step names the account " + newRootStep.user);
  say(
    "the installer printed, for the administrator:\n" +
      [newRootStep.folderLine, newRootStep.cdLine, ...newRootStep.downloadLines, newRootStep.checkLine, newRootStep.unpackLine, newRootStep.runLine].map((l) => "    " + l).join("\n"),
  );
});

step("U21", async () => {
  const rs = newRootStep;
  const nr = nextRelease;
  check(rs && nr, "step U20 read no root step for the new release");
  const a = colleagues[0]!;
  await run(["sudo", "-n", "ls", "-la", rs.folder], { label: "what the root-owned folder holds before, left from the first install" });
  // 1. The printed folder line (the folder is there already; install -d keeps it).
  const folder = await run(["bash", "-c", rs.folderLine], { label: "as the administrator: " + rs.folderLine });
  check(folder.code === 0, failed("the printed line " + JSON.stringify(rs.folderLine), folder));
  // 2. Instead of the two printed downloads, the printed sentence: "On a
  // server without internet access, or for a release that is not published
  // on GitHub, copy the release archive and its SHA256SUMS file into that
  // folder as root". The stand-in is a release that is not published on
  // GitHub, so its two files are copied in as root.
  say("release " + nr.version + " is not published on GitHub, so its archive and SHA256SUMS are copied into " + rs.folder + " as root, as the sentence under the download lines says");
  for (const name of [nr.archive, "SHA256SUMS"]) {
    const copied = await run(["sudo", "-n", "install", "-o", "root", "-g", "root", "-m", "0644", join(nr.out, name), join(rs.folder, name)], { label: "as the administrator: copy " + name + " into " + rs.folder + " as root (a release that is not published on GitHub, instead of its download)" });
    check(copied.code === 0, failed("copying " + name + " into " + rs.folder + " as root", copied));
  }
  // 3. The printed cd, check and unpack lines, in one shell.
  const typed = [rs.cdLine, rs.checkLine, rs.unpackLine];
  const unpacked = await run(["bash", "-c", ["set -e", ...typed].join("\n")], { timeoutMs: 15_000, label: "as the administrator: " + typed.join(" ; ") });
  check(unpacked.code === 0, failed("the printed lines " + JSON.stringify(typed.join(" ; ")), unpacked));
  check(unpacked.out.includes(nr.archive + ": OK"), "sha256sum -c did not print " + JSON.stringify(nr.archive + ": OK") + "; its output:\n" + lastLines(unpacked.out));
  // What is left there from the old release: paths the new archive does not hold.
  const members = archivePaths((await run(["tar", "-tzf", join(nr.out, nr.archive)], { quiet: true })).out);
  const present = (await run(["sudo", "-n", "find", rs.folder, "-mindepth", "1", "-printf", "%P\\n"], { quiet: true })).out.split("\n").filter(Boolean);
  const leftover = present.filter((path) => !members.has(path) && path !== nr.archive && path !== "SHA256SUMS");
  show("paths in " + rs.folder + " that the new release does not hold (left from the first install)", leftover.join("\n") || "(none)");
  // 4. The printed line that runs the copy's install-root.sh.
  const r = await run(["bash", "-c", rs.runLine], { timeoutMs: 45_000, label: "as the administrator: " + rs.runLine });
  keep("isolation-root-step-again.txt", r.out);
  check(r.code === 0, failed("the printed root-step line " + JSON.stringify(rs.runLine), r));
  check(r.out.includes("Installing the launch broker for per-user isolation."), "the root step did not install the root helper again; its last lines:\n" + lastLines(r.out));
  const helper = await run(["sudo", "-n", ROOT_HELPER, "check"], { label: "as the administrator: " + GUIDE_HELPER_CHECK + " (run with sudo -n)" });
  check(helper.code === 0 && /^ok$/m.test(helper.out), failed("the root helper's own check after the root step", helper));
  // The installed program is now the running release's copy.
  const sums = await run(["sudo", "-n", "sha256sum", join("/usr/local/lib/deckterm", STAND_IN_PROGRAM), home("apps", "deckterm", "current", "scripts", "broker", STAND_IN_PROGRAM)], { label: "the installed " + STAND_IN_PROGRAM + " and the running release's copy" });
  const hashes = sums.out.trim().split("\n").map((line) => line.split(" ")[0]);
  check(sums.code === 0 && hashes.length === 2 && hashes[0] === hashes[1], "the installed " + STAND_IN_PROGRAM + " is not the running release's copy after the root step:\n" + lastLines(sums.out));
  // Installing the helper again must not end a person's session.
  await terminalStillThere(a, "afterhelper", "the root step installed the root helper again");
  await wallHolds("the root helper was installed again");
});

step("U22", async () => {
  const p = pointer;
  const restart = restartCommand;
  check(p && restart, "step U19 read no installer command or restart command");
  const [a, b] = colleagues as [Colleague, Colleague];
  // The command the upgrade pointed to, now that the helper fits.
  const r = await as(p.argv, { cwd: me().home, timeoutMs: 15_000, label: "as " + SERVICE_ACCOUNT + ": " + p.line });
  keep("isolation-installer-after-root-step.txt", r.out);
  check(r.code === 0, failed("the installer command after the root step should say Nothing to do and exit 0, but it did not", r));
  check(outputLines(r.out)[0]?.startsWith(NOTHING_TO_DO_LEAD), "after the root step the installer's first line is " + JSON.stringify(outputLines(r.out)[0] ?? null) + ", not " + JSON.stringify(NOTHING_TO_DO_LEAD + "..."));
  // Before the restart: DeckTerm reads the root helper when it starts, so its
  // doctor still names the old difference (what the restart line explains).
  const before = await doctorReport("after the root step, before the restart", "isolation-doctor-before-restart.txt");
  const old = before.checks.find((c) => c.id === BROKER_DOCTOR_ID);
  check(
    old?.status === "warning" && brokerDiffers(String(old.message))?.join(", ") === STAND_IN_PROGRAM,
    "after the root step and before the restart the Setup doctor says about the root helper: " + String(old?.status) + ": " + String(old?.message) + " (expected the warning from DeckTerm's start, naming " + STAND_IN_PROGRAM + ")",
  );
  // The restart the upgrade and the installer print for after the root step
  // (section 7's order), as the service account, exactly as printed.
  const pidBefore = await unitProperty("MainPID");
  const restarted = await as(restart.argv, { label: "as " + SERVICE_ACCOUNT + ": " + restart.line + " (the line the upgrade printed)" });
  check(restarted.code === 0, failed(restart.line, restarted));
  await healthy("DeckTerm after the restart that follows the root step", 40_000);
  const pidAfter = await unitProperty("MainPID");
  check(pidAfter !== pidBefore && pidAfter !== "0", "the service's main process did not change with " + restart.line + " (" + pidBefore + " before, " + pidAfter + " after)");
  // After it: the doctor finds the helper fitting.
  const doc = await doctorReport("after the root step and the restart", "isolation-doctor-after-restart.txt");
  const broker = doc.checks.find((c) => c.id === BROKER_DOCTOR_ID);
  check(broker?.status === "ok" && BROKER_FITS.test(String(broker.message)), "after the root step and the restart the Setup doctor says about the root helper: " + String(broker?.status) + ": " + String(broker?.message));
  const failedLines = unexpectedFailures(doc.lines);
  check(failedLines.length === 0, "after the root step and the restart the Setup doctor printed failed line(s) besides the missing nginx:\n" + failedLines.map((l) => "    " + l).join("\n"));
  // People's terminals stay, and the wall still holds.
  await terminalStillThere(a, "afterrestart", "the restart after the root step");
  await wallHolds("the restart after the root step");
  // A new terminal of B, with the new helper.
  const res = await apiAs(b.jar, "POST", "/api/terminals", { cwd: b.home, cols: 80, rows: 24 });
  const body = await jsonOf(res);
  check(res.status === 200 && typeof body.id === "string", "colleague B opening a new terminal after the root step answered " + res.status + " " + JSON.stringify(body.reason ?? body.error ?? null));
  const id = body.id as string;
  const probe = identityProbe("newb");
  const answer = await inTerminal(b.jar, id, probe.command, probe.pattern);
  const inside = readIdentity(answer.text, "newb");
  check(inside && inside.uid === b.uid && inside.user === b.unix, "colleague B's new shell says " + JSON.stringify(inside) + ", not uid " + b.uid + " (" + b.unix + ")");
  const owner = await processOwner(inside.pid);
  check(owner?.uid === b.uid, "as root, B's new shell " + inside.pid + " belongs to " + JSON.stringify(owner?.line ?? null));
  const processes = await run(["sudo", "-n", "ps", "-o", "pid=,uid=,cmd=", "-u", String(b.uid)], { label: "as root: every process of " + b.unix });
  check(processes.out.split("\n").some((l) => l.includes("/usr/local/lib/deckterm/" + STAND_IN_PROGRAM) && l.includes(id)), "no " + STAND_IN_PROGRAM + " from /usr/local/lib/deckterm runs for B's new terminal " + id);
});

step("U23", async () => {
  const nr = nextRelease;
  const p = pointer;
  check(nr && p, "steps U18 and U19 left no release or installer command to look at");
  const a = colleagues[0]!;
  const pidBefore = await unitProperty("MainPID");
  // The guide's command (section 5), without a release: back to the previous one.
  const r = await as(["bash", home("apps", "deckterm", "current", "scripts", "rollback.sh")], { cwd: me().home, timeoutMs: 90_000, label: "as " + SERVICE_ACCOUNT + ": bash ~/apps/deckterm/current/scripts/rollback.sh" });
  keep("isolation-rollback.txt", r.out);
  if (r.code !== 0) {
    // A refused rollback is a finding of its own (round 2 report): the lines
    // and the journal say why, and the step stops here.
    throw new Error(failed("FINDING: the rollback did not finish; rollback.sh", r) + "\n  the service's journal, last 60 lines (redacted):\n" + (await serviceJournal(60)).trimEnd().split("\n").map((l) => "    " + l).join("\n"));
  }
  const lines = outputLines(r.out);
  check(lines.some((l) => l.startsWith(doneLine(VERSION))), "rollback.sh did not print " + JSON.stringify(doneLine(VERSION)) + "; its last lines:\n" + lastLines(r.out));
  // The installed helper is the copy of the release it came back from, still
  // kept: the "newer" sentence, nothing needed, no order and no restart.
  const newer = rollbackNewerLine(nr.version, VERSION, STAND_IN_PROGRAM);
  const helperLines = lines.filter((l) => l.includes("root helper")).map((l) => "    " + l).join("\n") || "    (none)";
  check(lines.includes(newer), "rollback.sh did not print " + JSON.stringify(newer) + "; its lines about the root helper:\n" + helperLines);
  check(!lines.some((l) => l.includes("run the root step again") || l.includes(HELPER_CONDITION)), "rollback.sh asked for the root step or gave a condition, though the helper is a newer kept release's copy; its lines about the root helper:\n" + helperLines);
  await healthy("DeckTerm after the rollback", 30_000);
  const pidAfter = await unitProperty("MainPID");
  check(pidAfter !== pidBefore && pidAfter !== "0", "the service's main process did not change with the rollback (" + pidBefore + " before, " + pidAfter + " after)");
  const release = await runningRelease();
  check(release === VERSION, "/api/health names release " + JSON.stringify(release) + " after the rollback, not " + VERSION);
  // The installer command, now with a newer kept release's helper beside the
  // older running release: "Nothing to do", one added line, exit 0.
  const again = await as(p.argv, { cwd: me().home, timeoutMs: 15_000, label: "as " + SERVICE_ACCOUNT + ": " + p.line + " (after the rollback)" });
  keep("isolation-installer-after-rollback.txt", again.out);
  check(again.code === 0, failed("after the rollback the installer command should say Nothing to do and exit 0, but it did not", again));
  const said = outputLines(again.out);
  const first = said.slice(0, 6).map((l) => "    " + l).join("\n");
  check(said[0]?.startsWith(NOTHING_TO_DO_LEAD), "after the rollback the installer's first line is " + JSON.stringify(said[0] ?? null) + ", not " + JSON.stringify(NOTHING_TO_DO_LEAD + "..."));
  const added = installedNewerLine(nr.version, VERSION, STAND_IN_PROGRAM);
  check(said[1] === added, "after the rollback the installer's second line is " + JSON.stringify(said[1] ?? null) + ", not " + JSON.stringify(added));
  check(!said.some((l) => l === ROOT_STEP_AGAIN_HEADING || l.startsWith("The root step")), "after the rollback the installer printed a root step; its first lines:\n" + first);
  // The doctor: files differ (a newer helper), a warning, as the sentences say; DeckTerm runs.
  const doc = await doctorReport("after the rollback", "isolation-doctor-after-rollback.txt");
  const broker = doc.checks.find((c) => c.id === BROKER_DOCTOR_ID);
  check(
    broker?.status === "warning" && brokerDiffers(String(broker.message))?.join(", ") === STAND_IN_PROGRAM,
    "after the rollback the Setup doctor says about the root helper: " + String(broker?.status) + ": " + String(broker?.message) + " (expected the warning that files differ, naming " + STAND_IN_PROGRAM + ")",
  );
  await terminalStillThere(a, "afterback", "the rollback");
  await wallHolds("the rollback");
});

step("U99", () => noSecretLeaked(), { always: true });

/** U99 and L99: no secret in the job log, the kept outputs, the installer's
 *  output, the journals or the root helper's log. */
async function noSecretLeaked(): Promise<void> {
  // After an earlier break it looks for whatever the run has produced.
  check(token || keyLines.length > 0, "neither a setup token (" + STEP_OF.owner + ") nor the key (" + STEP_OF.key + ") was read, so there is nothing to look for yet");
  if (!token) say("no setup token was read (" + STEP_OF.owner + " did not run), so only the key and the session cookies are looked for");
  const sources: Array<[string, string]> = [["the job log so far", readFileSync(join(LOG_DIR, "job.log"), "utf8")]];
  for (const name of readdirSync(LOG_DIR).filter((n) => n.endsWith(".txt")).sort()) sources.push([name, readFileSync(join(LOG_DIR, name), "utf8")]);
  sources.push(["the installer's output as printed", installerOutputs.join("\n")]);
  const system = await run(["sudo", "-n", "journalctl", "--no-pager", "-o", "json", "--since", journalSince], { quiet: true, timeoutMs: 8_000 });
  check(system.code === 0, "journalctl failed (exit " + system.code + ")");
  sources.push(["the journal (every unit and account, since the job began)", journalMessages(system.out).join("\n")]);
  const own = await as(["journalctl", "--user", "--no-pager", "-o", "json"], { quiet: true, timeoutMs: 8_000 });
  sources.push(["the account's own journal (journalctl --user)", journalMessages(own.out).join("\n")]);
  const helperLog = await run(["sudo", "-n", "cat", "/var/log/deckterm-broker.log"], { quiet: true });
  sources.push(["the root helper's log", helperLog.out]);
  say("looked for the token, the key and " + sessionValues.length + " session cookie(s) in: " + sources.map(([name, text]) => name + " (" + text.length + " characters)").join(", "));
  const cookies = sessionValues.map((value, i): [string, string] => ["session cookie " + (i + 1), value]);
  const leaks = sources.flatMap(([name, text]) => [
    ...(token ? secretTraces(text, token).map((trace) => name + " holds " + trace) : []),
    ...(keyLines.some((line) => text.includes(line)) ? [name + " holds a line of the private key"] : []),
    ...valueTraces(text, cookies).map((what) => name + " holds " + what),
  ]);
  check(leaks.length === 0, "a secret leaked: " + leaks.join("; "));
}

// ── The added-later pass (job fresh-install-isolation-later) ──────────────
//
// Per-user isolation added to a server installed without it, in the order
// of section 7, "Add it to a server installed without it". The steps call the
// bodies of the steps above; what is new here is the order and the
// installer's answer on an installed server.

/** The installer with --isolation from the running release, as the guide's
 *  section runs it (and as upgrade.sh names it), as the service account. */
async function installedIsolationRun(name: string): Promise<Ran> {
  const installer = home("apps", "deckterm", "current", "scripts", "install.sh");
  const r = await as(["bash", installer, "--isolation"], {
    cwd: me().home,
    timeoutMs: 15_000,
    label: "as " + SERVICE_ACCOUNT + ": bash ~/apps/deckterm/current/scripts/install.sh --isolation",
  });
  installerOutputs.push(r.out);
  keep(name, r.out);
  return r;
}

/** The settings file's text and mode, to show that a run changed nothing. */
async function settingsSnapshot(): Promise<{ text: string; mode: string }> {
  const settingsFile = home("apps", "deckterm", "shared", ".env");
  return {
    text: (await as(["cat", settingsFile], { quiet: true })).out,
    mode: (await as(["stat", "-c", "%a", settingsFile], { quiet: true })).out.trim(),
  };
}

laterStep("L01", () => createServiceAccount());
laterStep("L02", () => installBun());
laterStep("L03", () => unpackCommit());
laterStep("L04", () => makeKeyAndStartStandIn());

laterStep("L05", async () => {
  const r = await installerRun("later-1-before-root-step.txt", 15_000, false);
  stoppedBeforeRootStep(r);
  // Without --isolation: the plain root step, the one root script copied
  // into /root and that copy run; nothing of the root helper.
  plainRootStep = printedRootStep(r.out);
  check(plainRootStep.user === SERVICE_ACCOUNT, "the printed root step names the account " + plainRootStep.user);
  check(plainRootStep.script === join(source, "scripts", "install-root.sh"), "the printed root step copies " + plainRootStep.script + ", not this tree's script");
  check(!r.out.includes("install-broker.sh"), "install.sh without --isolation printed a root step that installs the root helper; its last lines:\n" + lastLines(r.out));
  say("the installer printed, for the administrator:\n" + plainRootStep.lines.map((l) => "    " + l).join("\n"));
  await nothingInstalled();
});

laterStep("L06", async () => {
  const root = plainRootStep;
  check(root, "step L05 read no root step");
  // Exactly the two printed lines, as an administrator types them.
  for (const line of root.lines) {
    const r = await run(["bash", "-c", line], { timeoutMs: 60_000, label: "as the administrator: " + line });
    check(r.code === 0, failed("the printed root-step line " + JSON.stringify(line), r));
  }
  await lingeringAndOwnSystemd();
});

laterStep("L07", async () => {
  const r = await installerRun("later-2-install.txt", 55_000, false);
  await checkCompanyInstall(r, false);
});

laterStep("L08", () => addTestOnlyPreload());
laterStep("L09", () => becomeOwner());

laterStep("L10", async () => {
  // A terminal the owner opens while isolation is off: its shell runs under
  // the service account. The switch (L14) must name it and its restart end it.
  serviceTerminal = await openServiceAccountTerminal();
  const before = await settingsSnapshot();
  const release = await runningRelease();
  const r = await installedIsolationRun("later-3-installer-isolation.txt");
  check(r.code === 1, failed("on the installed server the installer with --isolation should stop with exit 1 and the root step for isolation, but it did not", r));
  const lines = outputLines(r.out).filter((l) => l !== "");
  const first = lines.slice(0, 6).map((l) => "    " + l).join("\n");
  const expectedHead = [installedNothingChangedLine(SERVICE_ACCOUNT), addedLaterRootStepLine(release), ROOT_STEP_FIRST_HEADING];
  expectedHead.forEach((expected, i) => {
    check(lines[i] === expected, "the installer's line " + (i + 1) + " is " + JSON.stringify(lines[i] ?? null) + ", not " + JSON.stringify(expected) + "; its first lines:\n" + first);
  });
  // The reasons under the heading, up to the list of what the step does.
  const doesAt = lines.indexOf("It does exactly this, and nothing else:");
  const reasons = doesAt > 3 ? lines.slice(3, doesAt) : [];
  check(reasons.includes(HELPER_MISSING_REASON), "the installer's reasons for the root step are " + JSON.stringify(reasons) + ", without " + JSON.stringify(HELPER_MISSING_REASON) + "; its first lines:\n" + first);
  if (reasons.length > 1) say("the installer names other reasons beside the root helper: " + reasons.filter((l) => l !== HELPER_MISSING_REASON).join(" | "));
  // The root step for isolation of the running release, read as U05 reads it.
  rootStep = printedIsolationRootStep(r.out);
  check(rootStep.user === SERVICE_ACCOUNT, "the printed root step names the account " + rootStep.user);
  check(rootStep.archive === "deckterm-" + release + ".tar.gz", "the printed unpack line names " + rootStep.archive + ", not the archive of the running release " + release);
  // Then the switch line without a number, and the guide's line, last.
  const sw = addedLaterSwitchLine(r.out);
  check(sw.script === "~/apps/deckterm/current/scripts/isolation-on.sh", "the installer names the isolation switch " + sw.script + ", not the running release's scripts/isolation-on.sh");
  check(lines.at(-2) === sw.line && lines.at(-1) === ADDED_LATER_GUIDE_LINE, "the installer's last two lines are not the switch line and the guide's line; they are:\n" + lines.slice(-2).map((l) => "    " + l).join("\n"));
  isolationSwitch = { command: sw.command, script: sw.script };
  // Nothing changed: the settings file as it was, and no root helper.
  const after = await settingsSnapshot();
  check(after.text === before.text, "the installer with --isolation changed the settings file");
  check(after.mode === before.mode, "the installer with --isolation changed the settings file's mode (" + before.mode + " before, " + after.mode + " after)");
  check((await run(["sudo", "-n", "test", "-e", ROOT_HELPER], { quiet: true })).code !== 0, "a root helper is installed at " + ROOT_HELPER + " although no root step for isolation has run");
  say(
    "the installer printed, for the administrator:\n" +
      [rootStep.folderLine, rootStep.cdLine, rootStep.checkLine, rootStep.unpackLine, rootStep.runLine].map((l) => "    " + l).join("\n") +
      "\nand for this account: " + sw.command,
  );
});

laterStep("L11", () => makeRootOwnedCopy());
laterStep("L12", () => runIsolationRootStep());

laterStep("L13", async () => {
  const before = await settingsSnapshot();
  const release = await runningRelease();
  const r = await installedIsolationRun("later-4-installer-isolation-again.txt");
  check(r.code === 0, failed("after the root step the installer with --isolation should exit 0 (no root step needed), but it did not", r));
  const sw = addedLaterSwitchLine(r.out);
  check(sw.command === isolationSwitch?.command, "the installer now names the switch " + JSON.stringify(sw.command) + ", not the one of step L10");
  const lines = outputLines(r.out).filter((l) => l !== "");
  const expected = [installedNothingChangedLine(SERVICE_ACCOUNT), addedLaterFitsLine(release), sw.line, ADDED_LATER_GUIDE_LINE];
  check(
    lines.length === expected.length && expected.every((line, i) => lines[i] === line),
    "the installer printed:\n" + lines.map((l) => "    " + l).join("\n") + "\nnot these four lines:\n" + expected.map((l) => "    " + l).join("\n"),
  );
  const after = await settingsSnapshot();
  check(after.text === before.text && after.mode === before.mode, "the installer with --isolation run again changed the settings file");
});

laterStep("L14", async () => {
  const terminal = serviceTerminal;
  check(terminal, "step L10 opened no terminal under the service account");
  const before = await beforeSwitch();
  await switchOn(before, terminal);
});

// One colleague is enough to show a terminal under a linked account.
laterStep("L15", () => makeColleagueAccounts([colleagues[0]!]));
laterStep("L16", () => addAndLinkColleagues([colleagues[0]!]));
laterStep("L17", () => openColleagueTerminals([colleagues[0]!]));

laterStep("L99", () => noSecretLeaked(), { always: true });
