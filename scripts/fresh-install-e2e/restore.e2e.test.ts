/**
 * Restore on a clean machine, end to end (restore R2:
 * docs/plans/2026-12-12-restore-on-clean-machine.md). The third CI job,
 * fresh-install-restore, runs it on its own throwaway GitHub-hosted Ubuntu
 * 24.04 machine. It installs DeckTerm as the install guide says, with company
 * sign-in (section 8.0) and the daily backup; the first person becomes the
 * owner, adds a second person, gives them a folder, saves a setting. The
 * backup timer's service makes a backup, and the set is copied off the
 * machine. Then the machine is lost: --uninstall, and the deploy folder, the
 * state folder and the key folder are moved out of the account's reach. The
 * same release is installed again as on a new machine, and the guide's
 * "Restore on a new machine" commands put the backup back. The test checks
 * that the people, their roles, the grant, the setting and the audit rows
 * are back, that the owner opens a terminal, that the browser session from
 * before the loss no longer works, and that no setup token and no line of the
 * private key reached a log.
 *
 * What stays from the first install on this machine (an honest limit of one
 * throwaway runner): the account (same name, user id and home), its Bun, the
 * unpacked commit, and the root step's packages and lingering. A real new
 * machine needs those again (install guide 1.1 to 1.3).
 *
 * Microsoft Entra ID is the stand-in issuer of signin-flow.ts, as in the
 * fresh-install-signin job. Not part of test:unit (the test census skips
 * *.e2e.test.ts here). Start it only through
 * scripts/fresh-install-e2e/run.sh --restore, which refuses to run outside CI.
 */

import { afterAll, beforeAll, test } from "bun:test";
import { mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { findFreePort, waitForHealth } from "../isolation-e2e/harness.ts";
import { validInstallRecord } from "../install.ts";
import { startStandInIssuer, walkSignIn, type StandIn } from "./signin-flow.ts";
import {
  ENTRA_ORIGIN,
  NO_USER_MANAGER_YET,
  PUBLIC_ORIGIN,
  RESTORE_FOLDER,
  SERVICE_ACCOUNT,
  SIGNIN_TEST_ONLY_DROP_IN,
  SIGN_IN_CERT_FILE,
  SIGN_IN_FILES_FOLDER,
  SIGN_IN_KEY_FILE,
  TEST_ONLY_FOLDER,
  accountArgv,
  applySetCookies,
  cookieHeader,
  documentedBunCommand,
  installBunWithOneRetry,
  echoProbe,
  frameText,
  journalMessages,
  keyBodyLines,
  printedRootStep,
  printedTokenCommand,
  redact,
  refusalLines,
  restoreCommand,
  restorePhase,
  restoredLines,
  secretTraces,
  shownToken,
  signInKeyCommands,
  signinInstallerArgs,
  signinTestOnlyDropIn,
  stepName,
  stripAnsi,
  type Account,
} from "./steps.ts";

const REPO_ROOT = join(import.meta.dir, "..", "..");
const LOG_DIR = process.env.FRESH_INSTALL_E2E_LOG_DIR ?? "";
// Armed only by run.sh --restore on a GitHub-hosted machine.
const ARMED =
  process.env.GITHUB_ACTIONS === "true" &&
  process.env.FRESH_INSTALL_E2E === "restore" &&
  LOG_DIR.startsWith("/");
const UNIT = "deckterm.service";
const BACKUP_UNIT = "deckterm-backup.service";
const TENANT = crypto.randomUUID();
const CLIENT = crypto.randomUUID();
const OWNER = { oid: crypto.randomUUID(), name: "Restore Owner", email: "owner@fresh-install.test" };
const MEMBER = { oid: crypto.randomUUID(), name: "Restore Member", email: "member@fresh-install.test" };
const SESSION_COOKIE = "__Host-deckterm_session";
const SETTING_KEY = "e2e.restore.marker";
const SETTING_VALUE = "restored-" + crypto.randomUUID().slice(0, 8);
const KEY_HEADER = "-".repeat(5) + "BEGIN PRIVATE " + "KEY" + "-".repeat(5);

let account: Account | null = null;
let source = "";
let scratch = "";
let lost = "";
let standIn: StandIn | null = null;
let baseUrl = "";
/** Both installs' setup tokens, held only here, to redact and look for. */
const tokens: string[] = [];
let keyLines: string[] = [];
let journalSince = "";
/** The browser of the owner: cookies kept as a browser keeps them. */
let jar = new Map<string, string>();
/** The same browser's cookies as they were when the backup ran. */
let jarAtBackup = new Map<string, string>();
const installerOutputs: string[] = [];
let brokenAt: string | null = null;
// What the backup holds, recorded before the loss and looked for after it.
let ownerId = "";
let memberId = "";
let rootId = "";
let grantId = "";
let auditIds: string[] = [];
let backupId = "";
let setFiles: string[] = [];

// ── Small tools (as in signin.e2e.test.ts) ──────────────────────────────────

function scrub(text: string): string {
  let out = text;
  for (const token of tokens) out = redact(out, token);
  for (const line of keyLines) out = out.split(line).join("[private key]");
  return out;
}

function say(line: string): void {
  console.log("[fresh-install-restore] " + scrub(line));
}

function keep(name: string, text: string): void {
  writeFileSync(join(LOG_DIR, name), scrub(text), { mode: 0o600 });
}

function show(label: string, text: string): void {
  const body = scrub(text).trimEnd();
  say(label + (body ? ":\n" + body.replace(/^/gm, "    ") : " (no output)"));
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
const settingsFile = () => home("apps", "deckterm", "shared", ".env");

/** The guide's company sign-in command (8.0) with the daily backup (section 3). */
function args(): string[] {
  return [...signinInstallerArgs({ origin: PUBLIC_ORIGIN, tenant: TENANT, client: CLIENT, keyFile: keyFile(), certFile: certFile() }), "--with-backup"];
}

async function installerRun(extra: string[] | null, name: string, timeoutMs = 60_000): Promise<Ran> {
  const r = await as(["bash", "scripts/install.sh", ...(extra ?? args())], { cwd: source, timeoutMs });
  installerOutputs.push(r.out);
  keep(name, r.out);
  return r;
}

async function unitProperty(name: string, unit = UNIT): Promise<string> {
  const r = await as(["systemctl", "--user", "show", "-p", name, "--value", unit], { quiet: true });
  check(r.code === 0, "systemctl --user show -p " + name + " " + unit + " failed (exit " + r.code + ")");
  return r.out.trim();
}

async function exists(flag: string, path: string): Promise<boolean> {
  return (await as(["test", flag, path], { quiet: true })).code === 0;
}

/** A request as the owner's browser makes it (the given cookie jar). */
async function api(method: string, path: string, body?: unknown, cookies = jar): Promise<Response> {
  const headers: Record<string, string> = { "X-DeckTerm-Request": "1", origin: PUBLIC_ORIGIN, cookie: cookieHeader(cookies) };
  if (body !== undefined) headers["content-type"] = "application/json";
  const res = await fetch(baseUrl + path, { method, headers, body: body === undefined ? undefined : JSON.stringify(body), redirect: "manual" });
  applySetCookies(cookies, res.headers.getSetCookie());
  return res;
}

async function json<T>(res: Response): Promise<T> {
  return (await res.json().catch(() => ({}))) as T;
}

async function typeInTerminal(id: string, command: string, expected: string, timeoutMs = 15_000): Promise<string> {
  const url = baseUrl.replace(/^http/, "ws") + "/ws/terminals/" + id;
  const headers = { origin: PUBLIC_ORIGIN, cookie: cookieHeader(jar) };
  return await new Promise((resolve, reject) => {
    let text = "";
    let opened = false;
    let done = false;
    const ws = new WebSocket(url, { headers } as never);
    const finish = (error: Error | null) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      try {
        ws.close();
      } catch {
        // already closing
      }
      if (error) reject(error);
      else resolve(stripAnsi(text));
    };
    const timer = setTimeout(
      () =>
        finish(
          new Error(
            opened
              ? "the terminal did not answer " + JSON.stringify(expected) + " within " + timeoutMs / 1000 + " s; it showed: " + JSON.stringify(stripAnsi(text).slice(-400))
              : "the terminal's WebSocket did not open within " + timeoutMs / 1000 + " s",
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
      if (stripAnsi(text).includes(expected)) finish(null);
    });
    ws.addEventListener("close", (event) => {
      if (!opened) finish(new Error("the terminal's WebSocket was refused (close code " + (event as CloseEvent).code + ")"));
      else finish(new Error("the terminal's WebSocket closed before " + JSON.stringify(expected) + " came back"));
    });
  });
}

/** Opens a terminal as the owner and waits for its echo. */
async function terminalEchoes(tag: string): Promise<void> {
  const res = await api("POST", "/api/terminals", { cwd: me().home, cols: 80, rows: 24 });
  const body = await json<{ id?: string; error?: string }>(res);
  check(res.status === 200 && typeof body.id === "string", "opening a terminal answered " + res.status + " " + String(body.error ?? ""));
  const probe = echoProbe(tag);
  await typeInTerminal(body.id, probe.command, probe.expected);
}

/** install.json as the installer wrote it; sets baseUrl from its port. */
async function readInstallRecord(): Promise<void> {
  const record = await as(["cat", home("apps", "deckterm", "shared", "install.json")], { quiet: true });
  let parsed: unknown = null;
  try {
    parsed = JSON.parse(record.out);
  } catch {
    // checked below
  }
  if (!validInstallRecord(parsed)) throw new Error("install.json is missing or not the record the installer writes");
  baseUrl = "http://127.0.0.1:" + parsed.port;
}

/** Reads the setup token through the printed command on a pseudo-terminal,
 *  as a person does. The output holds the token, so it is never shown. */
async function readSetupToken(tokenCommand: string): Promise<string> {
  const r = await as(["script", "-q", "-e", "-c", tokenCommand, "/dev/null"], { cwd: me().home, quiet: true });
  check(r.code === 0, "the printed token command exited " + r.code + " (its output is withheld: it may hold the token)");
  const token = shownToken(r.out);
  check(token, "setup-token.ts --show printed no token line (its output is withheld)");
  tokens.push(token);
  return token;
}

/**
 * The administrator's own line of the old settings file, written again into
 * the new one as the guide says (section 2: edit the file, restart). The
 * file keeps its mode.
 */
async function declareTrustedTeam(): Promise<void> {
  const added = await as(["bash", "-c", 'printf "\\nDECKTERM_TRUSTED_TEAM=1\\n" >> "$HOME/apps/deckterm/shared/.env"'], { quiet: true });
  check(added.code === 0, "could not add DECKTERM_TRUSTED_TEAM=1 to the settings file");
  const mode = await as(["stat", "-c", "%a %U", settingsFile()], { quiet: true });
  check(mode.out.trim() === "600 " + SERVICE_ACCOUNT, "the settings file has mode and owner " + JSON.stringify(mode.out.trim()) + ", not 600 " + SERVICE_ACCOUNT);
}

/**
 * TEST SCAFFOLDING, as step S14 of the sign-in job: the service's requests
 * to Entra's address go to the stand-in. Never part of a release.
 */
async function addTestOnlyDropIn(): Promise<void> {
  if (!standIn) throw new Error("the stand-in issuer is not running");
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
  check((await as(["systemctl", "--user", "daemon-reload"])).code === 0, "daemon-reload failed");
}

async function restartService(): Promise<void> {
  check((await as(["systemctl", "--user", "restart", UNIT])).code === 0, "restarting " + UNIT + " failed");
  await waitForHealth(baseUrl, 30_000);
}

async function signInOwner(): Promise<{ landing: string | null }> {
  if (!standIn) throw new Error("the stand-in issuer is not running");
  const walk = await walkSignIn({ base: baseUrl, publicOrigin: PUBLIC_ORIGIN, standIn, person: OWNER, jar });
  check(walk.callbackStatus === 302, "the callback answered " + walk.callbackStatus + ", not 302 (landing " + JSON.stringify(walk.landing) + ")");
  check(jar.has(SESSION_COOKIE), "the callback set no session cookie");
  return { landing: walk.landing };
}

function step(id: string, body: () => Promise<void>): void {
  const p = restorePhase(id);
  const name = stepName(p);
  test(
    name,
    async () => {
      if (!ARMED) {
        throw new Error("not run: start this test only through scripts/fresh-install-e2e/run.sh --restore on a throwaway CI machine");
      }
      if (brokenAt) throw new Error('not run: step "' + brokenAt + '" broke first');
      brokenAt = name;
      say("step " + name);
      try {
        await body();
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err);
        throw new Error(scrub("step " + name + " broke: " + message));
      }
      brokenAt = null;
    },
    p.limitSeconds * 1000,
  );
}

beforeAll(() => {
  if (!ARMED) return;
  journalSince = "@" + Math.floor(Date.now() / 1000);
  scratch = mkdtempSync(join(tmpdir(), "deckterm-fresh-restore-"));
});

afterAll(async () => {
  if (!ARMED) return;
  if (brokenAt && account) {
    const journal = await run(["sudo", "-n", "journalctl", "--no-pager", "-o", "short-precise", "_UID=" + account.uid, "--since", journalSince], { quiet: true });
    keep("account-journal.txt", journal.out);
    show("the account's journal (last 120 lines, the tokens and key redacted)", journal.out.split("\n").slice(-120).join("\n"));
  }
  standIn?.stop();
  if (scratch) {
    // The off-machine copy of R09 is a root-only folder: the runner's own
    // account cannot remove it.
    await run(["sudo", "-n", "rm", "-rf", "--", join(scratch, "offhost")], { quiet: true });
    rmSync(scratch, { recursive: true, force: true });
  }
});

// ── The first machine ───────────────────────────────────────────────────────

step("R01", async () => {
  const existing = await run(["getent", "passwd", SERVICE_ACCOUNT], { quiet: true });
  check(existing.code !== 0, "an account named " + SERVICE_ACCOUNT + " exists already: this test needs a fresh machine");
  const made = await run(["sudo", "-n", "useradd", "--create-home", "--shell", "/bin/bash", SERVICE_ACCOUNT]);
  check(made.code === 0, "useradd failed (exit " + made.code + ")");
  const entry = (await run(["getent", "passwd", SERVICE_ACCOUNT], { quiet: true })).out.trim().split(":");
  account = { name: SERVICE_ACCOUNT, uid: Number(entry[2]), home: entry[5] ?? "" };
  check(Number.isInteger(account.uid) && account.uid > 0 && account.home.startsWith("/"), "the new account has no usable uid or home");
});

step("R02", async () => {
  const pinned = readFileSync(join(REPO_ROOT, ".bun-version"), "utf8").trim();
  const r = await installBunWithOneRetry(
    documentedBunCommand(pinned),
    (argv, timeoutMs) => as(argv, { cwd: me().home, timeoutMs }),
    async () => (await as(["test", "-x", home(".bun", "bin", "bun")], { quiet: true })).code === 0,
    say,
  );
  check(r.code === 0, "the documented Bun command failed (exit " + r.code + ")");
  const version = await as([home(".bun", "bin", "bun"), "--version"], { quiet: true });
  check(version.out.trim() === pinned, "~/.bun/bin/bun reports " + JSON.stringify(version.out.trim()) + ", .bun-version pins " + pinned);
});

step("R03", async () => {
  source = home("deckterm");
  check((await as(["mkdir", source], { quiet: true })).code === 0, "could not create " + source);
  const draft = join(scratch, "source.tar");
  const archived = await run(["git", "-C", REPO_ROOT, "archive", "--format=tar", "-o", draft, "HEAD"], { label: "git archive HEAD" });
  check(archived.code === 0, "git archive failed (exit " + archived.code + ")");
  const handed = home("deckterm-source.tar");
  const name = me().name;
  check((await run(["sudo", "-n", "install", "-o", name, "-g", name, "-m", "0600", draft, handed], { quiet: true })).code === 0, "could not hand the archive to the account");
  check((await as(["tar", "-x", "-f", handed, "-C", source])).code === 0, "tar -x as the account failed");
  await as(["rm", "-f", handed], { quiet: true });
  check(await exists("-f", join(source, "scripts", "install.sh")), "install.sh not found in the unpacked commit");
});

step("R04", async () => {
  const made = await as(["bash", "-c", signInKeyCommands()], { cwd: me().home, quiet: true, timeoutMs: 25_000 });
  check(made.code === 0, "the guide's openssl command failed (exit " + made.code + "; its output is withheld)");
  const first = await as(["head", "-n", "1", keyFile()], { quiet: true });
  check(first.out.trim() === KEY_HEADER, "the key made by openssl is not in the PKCS#8 form DeckTerm reads");
  keyLines = keyBodyLines((await as(["cat", keyFile()], { quiet: true })).out);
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
});

step("R05", async () => {
  const r = await installerRun(null, "restore-1-before-root-step.txt");
  check(r.code === 1, "install.sh should stop before the root step (exit 1), but exited " + r.code);
  const unexpected = refusalLines(r.out).filter((line) => !NO_USER_MANAGER_YET.test(line));
  check(unexpected.length === 0, "install.sh refused for other reasons than the missing root step: " + unexpected.join(" | "));
  const root = printedRootStep(r.out);
  check(root.user === SERVICE_ACCOUNT && root.script === join(source, "scripts", "install-root.sh"), "the printed root step is not this tree's for " + SERVICE_ACCOUNT);
  for (const line of root.lines) {
    const ran = await run(["bash", "-c", line], { timeoutMs: 140_000, label: "as the administrator: " + line });
    check(ran.code === 0, "the printed root-step line failed (exit " + ran.code + "): " + line);
  }
  const deadline = Date.now() + 25_000;
  while ((await as(["systemctl", "--user", "show-environment"], { quiet: true })).code !== 0) {
    check(Date.now() < deadline, "the account's own systemd did not answer within 25 s after the root step turned lingering on");
    await Bun.sleep(1000);
  }
});

step("R06", async () => {
  const r = await installerRun(null, "restore-2-install.txt", 190_000);
  check(r.code === 0, "install.sh failed (exit " + r.code + ")");
  check(r.out.includes("installed and running with company sign-in"), "install.sh did not report a running install with company sign-in");
  printedTokenCommand(r.out);
  await readInstallRecord();
  check((await as(["systemctl", "--user", "is-enabled", "deckterm-backup.timer"], { quiet: true })).out.trim() === "enabled", "the daily backup timer is not enabled");
  await addTestOnlyDropIn();
  await restartService();
  check((await unitProperty("Environment")).includes("DECKTERM_E2E_ENTRA_TO="), "the drop-in is not in effect");
});

step("R07", async () => {
  const walk = await signInOwner();
  check((walk.landing ?? "").startsWith("/signin"), "before setup the callback sent the browser to " + JSON.stringify(walk.landing) + ", not the sign-in page with the setup form");
  const token = await readSetupToken(printedTokenCommand(installerOutputs.at(-1) ?? ""));
  const res = await api("POST", "/api/bootstrap", { token });
  const body = await json<{ ok?: boolean; error?: string }>(res);
  check(res.status === 200 && body.ok === true, "the token did not make the signed-in person the owner: " + res.status + " " + String(body.error ?? ""));
  const status = await json<{ auth?: { user?: { id?: string; role?: string } } }>(await api("GET", "/api/foundation/status"));
  check(status.auth?.user?.role === "owner" && typeof status.auth.user.id === "string", "after setup the owner is not known to /api/foundation/status");
  ownerId = status.auth.user.id;
  await terminalEchoes("before");
});

step("R08", async () => {
  // Without per-user isolation a second person needs the trusted-team
  // declaration in the settings file (install guide 8.7).
  await declareTrustedTeam();
  await restartService();
  const added = await api("POST", "/api/users", { provider: "oidc", objectId: MEMBER.oid, email: MEMBER.email, displayName: MEMBER.name, role: "member" });
  const user = await json<{ user?: { id?: string }; error?: string }>(added);
  check(added.status === 200 && typeof user.user?.id === "string", "adding the second person answered " + added.status + " " + String(user.error ?? ""));
  memberId = user.user.id;
  const status = await json<{ roots?: Array<{ id: string; path: string }> }>(await api("GET", "/api/foundation/status"));
  const root = (status.roots ?? []).find((r) => r.path === me().home);
  check(root, "the home folder is not among the folders /api/foundation/status lists");
  rootId = root.id;
  const granted = await api("POST", "/api/grants", { userId: memberId, capability: "root.use", resourceType: "root", resourceId: rootId });
  const grant = await json<{ grantId?: string; error?: string }>(granted);
  check(granted.status === 200 && typeof grant.grantId === "string", "the folder grant answered " + granted.status + " " + String(grant.error ?? ""));
  grantId = grant.grantId;
  const saved = await api("PUT", "/api/settings", { settings: { [SETTING_KEY]: SETTING_VALUE } });
  check(saved.status === 200, "saving a setting answered " + saved.status);
  auditIds = [];
  for (const [action, resourceId] of [["users.create", memberId], ["grants.create", grantId]] as const) {
    const page = await json<{ rows?: Array<{ id: string; decision: string }> }>(await api("GET", "/api/audit?action=" + action + "&resourceId=" + encodeURIComponent(resourceId)));
    const row = (page.rows ?? []).find((r) => r.decision === "allow");
    check(row, "the audit trail has no allowed " + action + " row for " + resourceId);
    auditIds.push(row.id);
  }
  say("recorded: owner " + ownerId + ", member " + memberId + ", root " + rootId + ", grant " + grantId + ", audit rows " + auditIds.join(" "));
});

step("R09", async () => {
  jarAtBackup = new Map(jar);
  const ran = await as(["systemctl", "--user", "start", BACKUP_UNIT], { timeoutMs: 50_000 });
  check(ran.code === 0, "systemctl --user start " + BACKUP_UNIT + " exited " + ran.code);
  check((await unitProperty("Result", BACKUP_UNIT)) === "success", BACKUP_UNIT + " did not end with success");
  const listed = await as(["find", home(".deckterm", "backups"), "-maxdepth", "1", "-type", "f", "-name", "deckterm-*.manifest.json"], { quiet: true });
  const manifests = listed.out.split("\n").map((line) => line.trim()).filter(Boolean).sort();
  check(manifests.length >= 1, "the backup left no manifest in ~/.deckterm/backups");
  const manifest = manifests.at(-1)!;
  const verified = await as([home(".bun", "bin", "bun"), "--no-env-file", home("apps", "deckterm", "current", "scripts", "restore-state.ts"), "verify", manifest], { cwd: me().home });
  check(verified.code === 0, "restore-state.ts verify refused the backup (exit " + verified.code + ")");
  const parsed = JSON.parse((await as(["cat", manifest], { quiet: true })).out) as {
    backupId: string;
    database: { fileName: string };
    auditAnchor: { fileName: string } | null;
  };
  backupId = parsed.backupId;
  setFiles = [manifest.split("/").at(-1)!, parsed.database.fileName, ...(parsed.auditAnchor ? [parsed.auditAnchor.fileName] : [])];
  // Off the machine: the administrator's copy (install guide section 3,
  // "Off-host copy"), here a root-only folder of the runner.
  const offhost = join(scratch, "offhost");
  check((await run(["sudo", "-n", "install", "-d", "-m", "0700", offhost], { quiet: true })).code === 0, "could not make the off-machine folder");
  for (const name of setFiles) {
    check((await run(["sudo", "-n", "cp", home(".deckterm", "backups", name), join(offhost, name)], { quiet: true })).code === 0, "could not copy " + name + " off the machine");
  }
  say("backup " + backupId + " (" + setFiles.join(", ") + ") copied off the machine");
});

step("R10", async () => {
  const r = await installerRun(["--uninstall"], "restore-3-uninstall.txt");
  check(r.code === 0, "install.sh --uninstall exited " + r.code);
  // The terminal of R07 still runs in its tmux server (KillMode=process);
  // on a lost machine it would be gone too.
  const sockets = await as(["find", home(".deckterm", "tmux"), "-type", "s"], { quiet: true });
  for (const socket of sockets.out.split("\n").map((line) => line.trim()).filter((line) => line.startsWith("/"))) {
    await as(["tmux", "-S", socket, "kill-server"], { quiet: true });
  }
  lost = "/var/lib/deckterm-e2e-lost-" + crypto.randomUUID().slice(0, 8);
  check((await run(["sudo", "-n", "install", "-d", "-o", "root", "-g", "root", "-m", "0700", lost], { quiet: true })).code === 0, "could not make the folder for what was lost");
  const gone: Array<[string, string]> = [
    [home("apps", "deckterm"), "deploy"],
    [home(".deckterm"), "state"],
    [home(SIGN_IN_FILES_FOLDER), "keys"],
    [home(".config", "systemd", "user", "deckterm.service.d"), "drop-ins"],
  ];
  for (const [from, to] of gone) {
    if (!(await exists("-e", from))) continue;
    check((await run(["sudo", "-n", "mv", from, join(lost, to)], { quiet: true })).code === 0, "could not move " + from + " out of reach");
  }
  check((await run(["sudo", "-n", "test", "-d", join(lost, "state")], { quiet: true })).code === 0, "the state folder was not there to lose");
  check((await as(["systemctl", "--user", "daemon-reload"])).code === 0, "daemon-reload failed");
  for (const [from] of gone) check(!(await exists("-e", from)), from + " is still there");
  check((await as(["systemctl", "--user", "cat", UNIT], { quiet: true })).code !== 0, "systemd still knows " + UNIT + " after the loss");
});

// ── The new machine ─────────────────────────────────────────────────────────

step("R11", async () => {
  // The administrator brings the key and certificate from where they kept
  // them (install guide, "Restore on a new machine"): not in the backup.
  const name = me().name;
  check((await as(["install", "-d", "-m", "0700", home(SIGN_IN_FILES_FOLDER)], { quiet: true })).code === 0, "could not make the key folder");
  check((await run(["sudo", "-n", "install", "-o", name, "-g", name, "-m", "0600", join(lost, "keys", SIGN_IN_KEY_FILE), keyFile()], { quiet: true })).code === 0, "could not bring the key back");
  check((await run(["sudo", "-n", "install", "-o", name, "-g", name, "-m", "0644", join(lost, "keys", SIGN_IN_CERT_FILE), certFile()], { quiet: true })).code === 0, "could not bring the certificate back");
  const r = await installerRun(null, "restore-4-new-machine-install.txt", 190_000);
  check(r.code === 0, "install.sh on the new machine failed (exit " + r.code + ")");
  check(r.out.includes("installed and running with company sign-in"), "install.sh did not report a running install with company sign-in");
  await readInstallRecord();
  // A fresh DeckTerm nobody owns: it has a setup token of its own (read, never shown).
  await readSetupToken(printedTokenCommand(r.out));
  await declareTrustedTeam();
  await addTestOnlyDropIn();
  await restartService();
  check((await unitProperty("Environment")).includes("DECKTERM_E2E_ENTRA_TO="), "the drop-in is not in effect");
});

step("R12", async () => {
  const name = me().name;
  const bring = async (folder: string) => {
    const backups = home(folder, "backups");
    check((await as(["mkdir", "-p", "-m", "0700", home(folder), backups], { quiet: true })).code === 0, "could not make " + backups);
    for (const file of setFiles) {
      check((await run(["sudo", "-n", "install", "-o", name, "-g", name, "-m", "0600", join(scratch, "offhost", file), join(backups, file)], { quiet: true })).code === 0, "could not bring " + file + " in");
    }
    return join(backups, setFiles[0]!);
  };
  await bring(RESTORE_FOLDER);
  // A damaged copy: one byte of the database changed.
  const damagedFolder = RESTORE_FOLDER + "-damaged";
  const damaged = await bring(damagedFolder);
  const damagedDb = home(damagedFolder, "backups", setFiles[1]!);
  check((await as(["bash", "-c", 'printf X | dd of="$1" bs=1 seek=200 count=1 conv=notrunc status=none', "flip", damagedDb], { quiet: true })).code === 0, "could not damage the copy");
  // The names in the state folder and beside it (the running service keeps
  // writing its database, so sizes and times move on their own).
  const fingerprint = async () =>
    (await as(["bash", "-c", "ls -A ~/.deckterm; ls -d ~/.deckterm.before-restore-* 2>/dev/null; true"], { quiet: true })).out;
  const before = await fingerprint();
  const cwd = home("apps", "deckterm", "current");
  // The damaged set is refused by its check (restoreCommand only takes the
  // guide's folder, so this one line is built by hand).
  const bad = await as([home(".bun", "bin", "bun"), "--env-file=" + settingsFile(), "scripts/restore-state.ts", "new-machine", damaged], { cwd });
  keep("restore-5-damaged.txt", bad.out);
  check(bad.code === 1 && bad.out.includes("restore-state refused: the backup set does not pass its check") && bad.out.includes("nothing was changed"), "the damaged set was not refused by its check (exit " + bad.code + ")");
  const running = await as(restoreCommand(me().home, home(RESTORE_FOLDER, "backups", setFiles[0]!)), { cwd });
  keep("restore-6-while-running.txt", running.out);
  check(running.code === 1 && running.out.includes("DeckTerm is running on this state folder: stop it first"), "the restore did not refuse while DeckTerm runs (exit " + running.code + ")");
  check((await unitProperty("ActiveState")) === "active", "DeckTerm is no longer active after the refused restores");
  check((await fingerprint()) === before, "a refused restore changed the state folder or left a folder beside it");
  await as(["rm", "-rf", home(damagedFolder)], { quiet: true });
});

step("R13", async () => {
  const started = Date.now();
  check((await as(["systemctl", "--user", "stop", UNIT])).code === 0, "stopping " + UNIT + " failed");
  const r = await as(restoreCommand(me().home, home(RESTORE_FOLDER, "backups", setFiles[0]!)), { cwd: home("apps", "deckterm", "current") });
  keep("restore-7-restore.txt", r.out);
  check(r.code === 0, "restore-state.ts new-machine exited " + r.code);
  const done = restoredLines(r.out);
  check(done && done.backupId === backupId, "the restore did not report backup " + backupId);
  check(done.sessionsEnded >= 1, "the restore ended " + done.sessionsEnded + " sign-in sessions; the owner's session was live when the backup ran");
  check(await exists("-d", done.kept), "the fresh install's state folder was not kept at " + done.kept);
  const modes = await as(["stat", "-c", "%a %U", home(".deckterm"), home(".deckterm", "deckterm.db"), settingsFile()], { quiet: true });
  check(
    modes.out.trim().split("\n").join(" | ") === ["700", "600", "600"].map((m) => m + " " + SERVICE_ACCOUNT).join(" | "),
    "the state folder, its database and the settings file have modes and owners " + JSON.stringify(modes.out.trim()),
  );
  check((await as(["systemctl", "--user", "start", UNIT])).code === 0, "starting " + UNIT + " failed");
  await waitForHealth(baseUrl, 30_000);
  say("the restore (stop, restore, start, healthy) took " + ((Date.now() - started) / 1000).toFixed(1) + " s");
});

step("R14", async () => {
  // The browser session that was live when the backup ran: ended by the
  // restore, so it cannot come back to life on the new machine.
  const old = await api("GET", "/api/terminals", undefined, jarAtBackup);
  check(old.status === 401, "the browser session from before the loss answered " + old.status + ", not 401");
  jar = new Map();
  const walk = await signInOwner();
  check(!(walk.landing ?? "").startsWith("/signin"), "the owner was sent to the setup page after the restore (landing " + JSON.stringify(walk.landing) + ")");
  const me2 = await json<{ role?: string }>(await api("GET", "/api/auth/me"));
  check(me2.role === "owner", "after the restore the owner signs in with role " + String(me2.role));
  const people = await json<{ users?: Array<{ id: string; role: string }> }>(await api("GET", "/api/users"));
  const roles = new Map((people.users ?? []).map((u) => [u.id, u.role]));
  check(roles.size === 2 && roles.get(ownerId) === "owner" && roles.get(memberId) === "member", "the people after the restore are " + JSON.stringify([...roles]));
  const grants = await json<{ grants?: Array<{ id: string; capability: string; resourceId: string }> }>(await api("GET", "/api/grants?userId=" + encodeURIComponent(memberId)));
  check((grants.grants ?? []).some((g) => g.id === grantId && g.capability === "root.use" && g.resourceId === rootId), "the folder grant is not back");
  const status = await json<{ roots?: Array<{ id: string; path: string }> }>(await api("GET", "/api/foundation/status"));
  check((status.roots ?? []).some((r) => r.id === rootId && r.path === me().home), "the granted folder is not back under its id");
  const settings = await json<{ settings?: Record<string, unknown> }>(await api("GET", "/api/settings"));
  check(settings.settings?.[SETTING_KEY] === SETTING_VALUE, "the owner's setting is not back");
  for (const [i, [action, resourceId]] of ([["users.create", memberId], ["grants.create", grantId]] as const).entries()) {
    const page = await json<{ rows?: Array<{ id: string }> }>(await api("GET", "/api/audit?action=" + action + "&resourceId=" + encodeURIComponent(resourceId)));
    check((page.rows ?? []).some((r) => r.id === auditIds[i]), "the audit row " + auditIds[i] + " (" + action + ") is not back");
  }
  const ended = await json<{ rows?: Array<{ reason: string | null }> }>(await api("GET", "/api/audit?action=auth.sessions.revoke_all"));
  check((ended.rows ?? []).some((r) => r.reason === "restore"), "the audit trail does not record that the restore ended the sign-ins");
});

step("R15", async () => {
  await terminalEchoes("after");
});

step("R16", async () => {
  check(tokens.length === 2, "the two setup tokens were not both read, so there is nothing to look for");
  check(keyLines.length > 0, "no key was read in step R04, so there is nothing to look for");
  const sources: Array<[string, string]> = [["the job log so far", readFileSync(join(LOG_DIR, "job.log"), "utf8")]];
  for (const name of readdirSync(LOG_DIR).filter((n) => n.endsWith(".txt")).sort()) sources.push([name, readFileSync(join(LOG_DIR, name), "utf8")]);
  sources.push(["the installer's output as printed", installerOutputs.join("\n")]);
  const system = await run(["sudo", "-n", "journalctl", "--no-pager", "-o", "json", "--since", journalSince], { quiet: true, timeoutMs: 25_000 });
  check(system.code === 0, "journalctl failed (exit " + system.code + ")");
  sources.push(["the journal (every unit and account, since the job began)", journalMessages(system.out).join("\n")]);
  const own = await as(["journalctl", "--user", "--no-pager", "-o", "json"], { quiet: true, timeoutMs: 25_000 });
  sources.push(["the account's own journal (journalctl --user)", journalMessages(own.out).join("\n")]);
  say("looked for both setup tokens and the key in: " + sources.map(([name, text]) => name + " (" + text.length + " characters)").join(", "));
  const leaks = sources.flatMap(([name, text]) => [
    ...tokens.flatMap((token, i) => secretTraces(text, token).map((trace) => name + " holds " + trace + " (setup token " + (i + 1) + ")")),
    ...(keyLines.some((line) => text.includes(line)) ? [name + " holds a line of the private key"] : []),
  ]);
  check(leaks.length === 0, "a secret leaked: " + leaks.join("; "));
});
