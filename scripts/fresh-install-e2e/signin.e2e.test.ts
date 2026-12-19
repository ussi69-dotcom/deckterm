/**
 * Fresh-install end-to-end test of the company sign-in profile (installer
 * slice 15: docs/plans/2026-12-12-first-run-and-installer.md). The second CI
 * job, fresh-install-signin, runs it on its own throwaway GitHub-hosted Ubuntu
 * 24.04 machine. It makes a new account and follows
 * docs/install-dedicated-server.md section 8.0: Bun, the key and certificate
 * made with the guide's openssl command, install.sh with the --entra-*
 * options, the root step as install.sh prints it, install.sh again. Then it
 * checks that an install with a wrong key file refuses and changes nothing,
 * that DeckTerm runs with company sign-in on, answers a caller without a
 * session only briefly, sends the browser to the configured issuer, and that
 * the first person signs in, becomes the owner with the setup token and types
 * in a terminal; that a second run has nothing to do, that neither the token
 * nor the key leaks, and that --uninstall keeps the state and the key.
 *
 * Microsoft Entra ID itself is not reachable from CI: a stand-in issuer
 * (signin-flow.ts) runs in this process on 127.0.0.1, and a test-only
 * preload in a test-only drop-in sends the service's requests for
 * https://login.microsoftonline.com there. DeckTerm runs in production mode
 * (no development flag), with exactly the settings the installer wrote.
 *
 * Not part of test:unit (the test census skips *.e2e.test.ts here). Start it
 * only through scripts/fresh-install-e2e/run.sh --signin, which refuses to
 * run outside CI.
 */

import { afterAll, beforeAll, test } from "bun:test";
import { mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { parseEnvFile } from "../../backend/env-file.ts";
import { findFreePort, waitForHealth } from "../isolation-e2e/harness.ts";
import { validInstallRecord } from "../install.ts";
import { startStandInIssuer, walkSignIn, type StandIn } from "./signin-flow.ts";
import {
  ENTRA_ORIGIN,
  NO_USER_MANAGER_YET,
  PUBLIC_ORIGIN,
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
  secretTraces,
  shownToken,
  signInKeyCommands,
  signinInstallerArgs,
  signinPhase,
  signinTestOnlyDropIn,
  stepName,
  stripAnsi,
  type Account,
} from "./steps.ts";

const REPO_ROOT = join(import.meta.dir, "..", "..");
const LOG_DIR = process.env.FRESH_INSTALL_E2E_LOG_DIR ?? "";
// Armed only by run.sh --signin on a GitHub-hosted machine.
const ARMED =
  process.env.GITHUB_ACTIONS === "true" &&
  process.env.FRESH_INSTALL_E2E === "signin" &&
  LOG_DIR.startsWith("/");
const UNIT = "deckterm.service";
// Made up for this run: lower-case GUIDs, as Entra writes them.
const TENANT = crypto.randomUUID();
const CLIENT = crypto.randomUUID();
const OWNER = { oid: crypto.randomUUID(), name: "Fresh Install Owner", email: "owner@fresh-install.test" };
const SESSION_COOKIE = "__Host-deckterm_session";
// Built from parts, so this file holds no literal key header.
const KEY_HEADER = "-".repeat(5) + "BEGIN PRIVATE " + "KEY" + "-".repeat(5);

let account: Account | null = null;
let source = "";
let scratch = "";
let standIn: StandIn | null = null;
let baseUrl = "";
let tokenCommand = "";
let token: string | null = null;
let keyLines: string[] = [];
let terminalId = "";
let journalSince = "";
const jar = new Map<string, string>();
/** The installer's output as printed, before any redaction (for S11, S20). */
const installerOutputs: string[] = [];
let brokenAt: string | null = null;

// ── Small tools ─────────────────────────────────────────────────────────────

/** Every trace of the setup token and of the private key replaced. */
function scrub(text: string): string {
  let out = redact(text, token);
  for (const line of keyLines) out = out.split(line).join("[private key]");
  return out;
}

function say(line: string): void {
  console.log("[fresh-install-signin] " + scrub(line));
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

function args(): string[] {
  return signinInstallerArgs({ origin: PUBLIC_ORIGIN, tenant: TENANT, client: CLIENT, keyFile: keyFile(), certFile: certFile() });
}

async function installerRun(extra: string[] | null, name: string, timeoutMs = 60_000): Promise<Ran> {
  const r = await as(["bash", "scripts/install.sh", ...(extra ?? args())], { cwd: source, timeoutMs });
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
  check(r.code === 0, "systemctl --user show -p " + name + " failed (exit " + r.code + ")");
  return r.out.trim();
}

/** A request as the signed-in browser makes it: its cookies, the public
 *  origin, and DeckTerm's request marker. */
async function api(method: string, path: string, body?: unknown): Promise<Response> {
  const headers: Record<string, string> = { "X-DeckTerm-Request": "1", origin: PUBLIC_ORIGIN, cookie: cookieHeader(jar) };
  if (body !== undefined) headers["content-type"] = "application/json";
  const res = await fetch(baseUrl + path, { method, headers, body: body === undefined ? undefined : JSON.stringify(body), redirect: "manual" });
  applySetCookies(jar, res.headers.getSetCookie());
  return res;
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

function step(id: string, body: () => Promise<void>): void {
  const p = signinPhase(id);
  const name = stepName(p);
  test(
    name,
    async () => {
      if (!ARMED) {
        throw new Error("not run: start this test only through scripts/fresh-install-e2e/run.sh --signin on a throwaway CI machine");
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
  scratch = mkdtempSync(join(tmpdir(), "deckterm-fresh-signin-"));
});

afterAll(async () => {
  if (!ARMED) return;
  if (brokenAt && account) {
    const journal = await run(["sudo", "-n", "journalctl", "--no-pager", "-o", "short-precise", "_UID=" + account.uid, "--since", journalSince], { quiet: true });
    keep("account-journal.txt", journal.out);
    show("the account's journal (last 120 lines, the token and key redacted)", journal.out.split("\n").slice(-120).join("\n"));
  }
  standIn?.stop();
  if (scratch) rmSync(scratch, { recursive: true, force: true });
});

// ── The steps ──────────────────────────────────────────────────────────────

step("S01", async () => {
  const existing = await run(["getent", "passwd", SERVICE_ACCOUNT], { quiet: true });
  check(existing.code !== 0, "an account named " + SERVICE_ACCOUNT + " exists already: this test needs a fresh machine");
  const made = await run(["sudo", "-n", "useradd", "--create-home", "--shell", "/bin/bash", SERVICE_ACCOUNT]);
  check(made.code === 0, "useradd failed (exit " + made.code + ")");
  const entry = (await run(["getent", "passwd", SERVICE_ACCOUNT], { quiet: true })).out.trim().split(":");
  account = { name: SERVICE_ACCOUNT, uid: Number(entry[2]), home: entry[5] ?? "" };
  check(Number.isInteger(account.uid) && account.uid > 0 && account.home.startsWith("/"), "the new account has no usable uid or home");
});

step("S02", async () => {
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

step("S03", async () => {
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
  check((await as(["test", "-f", join(source, "scripts", "install.sh")], { quiet: true })).code === 0, "install.sh not found in the unpacked commit");
});

step("S04", async () => {
  // The administrator's part (install guide 8.3), as the service account.
  const made = await as(["bash", "-c", signInKeyCommands()], { cwd: me().home, quiet: true, timeoutMs: 25_000 });
  check(made.code === 0, "the guide's openssl command failed (exit " + made.code + "; its output is withheld)");
  const modes = await as(["stat", "-c", "%a %U", keyFile(), certFile()], { quiet: true });
  check(modes.out.trim().split("\n").join(" | ") === "600 " + SERVICE_ACCOUNT + " | 644 " + SERVICE_ACCOUNT, "the key and certificate have modes and owners " + JSON.stringify(modes.out.trim()));
  // The guide's own check of the form: the first line names PKCS#8.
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
});

step("S05", async () => {
  const r = await installerRun(null, "signin-1-before-root-step.txt");
  check(r.code === 1, "install.sh should stop before the root step (exit 1), but exited " + r.code);
  check(r.out.includes("nothing was changed"), "install.sh did not say that nothing was changed");
  const unexpected = refusalLines(r.out).filter((line) => !NO_USER_MANAGER_YET.test(line));
  check(unexpected.length === 0, "install.sh refused for other reasons than the missing root step: " + unexpected.join(" | "));
  const root = printedRootStep(r.out);
  check(root.user === SERVICE_ACCOUNT, "the printed root step names the account " + root.user);
  check(root.script === join(source, "scripts", "install-root.sh"), "the printed root step copies " + root.script + ", not this tree's script");
  await nothingInstalled();
});

step("S06", async () => {
  const root = printedRootStep(readFileSync(join(LOG_DIR, "signin-1-before-root-step.txt"), "utf8"));
  for (const line of root.lines) {
    const r = await run(["bash", "-c", line], { timeoutMs: 140_000, label: "as the administrator: " + line });
    check(r.code === 0, "the printed root-step line failed (exit " + r.code + "): " + line);
  }
  const linger = await run(["loginctl", "show-user", SERVICE_ACCOUNT, "--property=Linger", "--value"], { quiet: true });
  check(linger.out.trim() === "yes", "lingering is not on for " + SERVICE_ACCOUNT + " after the root step");
});

step("S07", async () => {
  const deadline = Date.now() + 25_000;
  while (true) {
    const r = await as(["systemctl", "--user", "show-environment"], { quiet: true });
    if (r.code === 0) break;
    check(Date.now() < deadline, "the account's own systemd did not answer within 25 s after the root step turned lingering on");
    await Bun.sleep(1000);
  }
});

step("S08", async () => {
  const aside = keyFile() + ".e2e-aside";
  check((await as(["mv", keyFile(), aside], { quiet: true })).code === 0, "could not move the key aside");
  let r: Ran;
  try {
    r = await installerRun(null, "signin-2-missing-key.txt");
  } finally {
    check((await as(["mv", aside, keyFile()], { quiet: true })).code === 0, "could not put the key back");
  }
  check(r.code === 1, "install.sh with a missing key file exited " + r.code + ", not 1");
  check(r.out.includes("refused, nothing was changed"), "install.sh did not refuse");
  check(
    refusalLines(r.out).some((line) => line.startsWith("--entra-key-file: ") && line.includes("does not exist") && line.includes("Fix: ")),
    "the refusal does not say, by option, that the key file does not exist and what to do",
  );
  await nothingInstalled();
});

step("S09", async () => {
  const name = me().name;
  // Another owner: root owns the key (mode 644, so the account can still read
  // it and the check reaches the owner rule).
  check((await run(["sudo", "-n", "chown", "root:root", keyFile()], { quiet: true })).code === 0, "could not give the key to root");
  check((await run(["sudo", "-n", "chmod", "644", keyFile()], { quiet: true })).code === 0, "could not change the key's mode");
  let r: Ran;
  try {
    r = await installerRun(null, "signin-3-key-of-another-owner.txt");
  } finally {
    check((await run(["sudo", "-n", "chown", name + ":" + name, keyFile()], { quiet: true })).code === 0, "could not give the key back");
    check((await run(["sudo", "-n", "chmod", "600", keyFile()], { quiet: true })).code === 0, "could not make the key private again");
  }
  check(r.code === 1, "install.sh with a key of another owner exited " + r.code);
  check(refusalLines(r.out).some((line) => line.startsWith("--entra-key-file: ") && line.includes("not owned by the account DeckTerm runs as")), "the refusal does not name the key's owner");
  await nothingInstalled();
  // Readable by its group: the installer says how to fix it.
  check((await as(["chmod", "640", keyFile()], { quiet: true })).code === 0, "could not change the key's mode");
  let g: Ran;
  try {
    g = await installerRun(null, "signin-4-key-group-readable.txt");
  } finally {
    check((await as(["chmod", "600", keyFile()], { quiet: true })).code === 0, "could not make the key private again");
  }
  check(g.code === 1, "install.sh with a group-readable key exited " + g.code);
  check(refusalLines(g.out).some((line) => line.startsWith("--entra-key-file: ") && line.includes("chmod 600")), "the refusal does not say chmod 600");
  await nothingInstalled();
});

step("S10", async () => {
  const r = await installerRun(null, "signin-5-install.txt", 170_000);
  check(r.code === 0, "install.sh failed (exit " + r.code + ")");
  check(r.out.includes("installed and running with company sign-in"), "install.sh did not report a running install with company sign-in");
  tokenCommand = printedTokenCommand(r.out);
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
  check((await unitProperty("ActiveState")) === "active", UNIT + " is not active after the install");
  await waitForHealth(baseUrl, 20_000);
});

step("S11", async () => {
  const settingsText = (await as(["cat", home("apps", "deckterm", "shared", ".env")], { quiet: true })).out;
  const settings = parseEnvFile(settingsText).values;
  const expected: Record<string, string> = {
    DECKTERM_PUBLISH_MODE: "nginx",
    HOST: "127.0.0.1",
    CF_ACCESS_REQUIRED: "0",
    DECKTERM_OIDC_REQUIRED: "1",
    DECKTERM_OIDC_TENANT_ID: TENANT,
    DECKTERM_OIDC_CLIENT_ID: CLIENT,
    DECKTERM_OIDC_ISSUER: ENTRA_ORIGIN + "/" + TENANT + "/v2.0",
    DECKTERM_OIDC_REDIRECT_URI: PUBLIC_ORIGIN + "/auth/callback",
    DECKTERM_OIDC_CLIENT_KEY_FILE: keyFile(),
    DECKTERM_OIDC_CLIENT_CERT_FILE: certFile(),
    TRUSTED_ORIGINS: PUBLIC_ORIGIN,
  };
  for (const [name, value] of Object.entries(expected)) {
    check(settings[name] === value, "the settings file has " + name + "=" + JSON.stringify(settings[name] ?? null) + ", not the expected value");
  }
  for (const name of ["CF_ACCESS_TEAM_NAME", "CF_ACCESS_AUD", "DECKTERM_BOOTSTRAP_ADMIN_EMAIL", "DECKTERM_RUNTIME_ENV", "DECKTERM_OIDC_DEV_ALLOW_HTTP", "DECKTERM_LEGACY_NO_BOOTSTRAP"]) {
    check(!(name in settings), "the settings file sets " + name);
  }
  const record = (await as(["cat", home("apps", "deckterm", "shared", "install.json")], { quiet: true })).out;
  for (const [where, text] of [["the settings file", settingsText], ["install.json", record], ["the installer's output", installerOutputs.join("\n")]] as const) {
    check(!keyLines.some((line) => text.includes(line)), where + " holds a line of the private key");
  }
  for (const value of [TENANT, CLIENT, keyFile()]) check(!record.includes(value), "install.json holds a sign-in value");
});

step("S12", async () => {
  const res = await fetch(baseUrl + "/api/health");
  const body = (await res.json()) as Record<string, unknown>;
  check(res.status === 200 && body.status === "ok", "/api/health answered " + res.status);
  check(Object.keys(body).sort().join(",") === "release,status", "without a session /api/health answered with " + Object.keys(body).sort().join(",") + ", not only status and release");
});

step("S13", async () => {
  const apiRes = await fetch(baseUrl + "/api/terminals");
  const body = (await apiRes.json().catch(() => ({}))) as { reason?: string };
  check(apiRes.status === 401 && body.reason === "signin_required", "GET /api/terminals without a session answered " + apiRes.status + " " + String(body.reason));
  const page = await fetch(baseUrl + "/", { redirect: "manual" });
  check(page.status === 302 && (page.headers.get("location") ?? "").startsWith("/auth/login"), "GET / without a session answered " + page.status + ", not a redirect to /auth/login");
});

step("S14", async () => {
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
  check((await as(["systemctl", "--user", "daemon-reload"])).code === 0, "daemon-reload failed");
  check((await as(["systemctl", "--user", "restart", UNIT])).code === 0, "restarting " + UNIT + " with the drop-in failed");
  check((await unitProperty("Environment")).includes("DECKTERM_E2E_ENTRA_TO="), "the drop-in is not in effect");
  await waitForHealth(baseUrl, 30_000);
});

step("S15", async () => {
  const res = await fetch(baseUrl + "/auth/login", { redirect: "manual" });
  const location = res.headers.get("location") ?? "";
  check(res.status === 302, "/auth/login answered " + res.status + ", not 302");
  check(location.startsWith(ENTRA_ORIGIN + "/" + TENANT + "/oauth2/v2.0/authorize?"), "/auth/login sent the browser to " + JSON.stringify(location.split("?")[0]) + ", not the configured issuer's authorization address");
  const q = new URL(location).searchParams;
  check(q.get("client_id") === CLIENT, "the authorization request names another client");
  check(q.get("redirect_uri") === PUBLIC_ORIGIN + "/auth/callback", "the authorization request names redirect_uri " + JSON.stringify(q.get("redirect_uri")));
  check(q.get("response_type") === "code" && q.get("code_challenge_method") === "S256" && (q.get("scope") ?? "").split(" ").includes("openid"), "the authorization request is not a code flow with PKCE (S256) and the openid scope");
  check(res.headers.getSetCookie().some((c) => c.startsWith("__Host-deckterm_signin=")), "/auth/login set no sign-in cookie");
});

step("S16", async () => {
  if (!standIn) throw new Error("the stand-in issuer is not running");
  const walk = await walkSignIn({ base: baseUrl, publicOrigin: PUBLIC_ORIGIN, standIn, person: OWNER, jar });
  check(walk.callbackStatus === 302, "the callback answered " + walk.callbackStatus + ", not 302 (landing " + JSON.stringify(walk.landing) + ")");
  check(jar.has(SESSION_COOKIE), "the callback set no session cookie (landing " + JSON.stringify(walk.landing) + ")");
  check((walk.landing ?? "").startsWith("/signin"), "before setup the callback sent the browser to " + JSON.stringify(walk.landing) + ", not the sign-in page with the setup form");
  // DeckTerm signed its request to the token endpoint with the key the
  // administrator made, and the stand-in checked it against the certificate.
  check(standIn.issuer.clientAssertions.length > 0, "the stand-in saw no signed client assertion from DeckTerm");
  const res = await api("POST", "/api/terminals", { cwd: me().home, cols: 80, rows: 24 });
  const body = (await res.json().catch(() => ({}))) as { reason?: string };
  check(res.status === 403 && body.reason === "bootstrap_required", "a terminal request of the waiting session answered " + res.status + " " + String(body.reason));
});

step("S17", async () => {
  check(tokenCommand, "install.sh printed no token command in step S10");
  const r = await as(["script", "-q", "-e", "-c", tokenCommand, "/dev/null"], { cwd: me().home, quiet: true });
  check(r.code === 0, "the printed token command exited " + r.code + " (its output is withheld: it may hold the token)");
  token = shownToken(r.out);
  check(token, "setup-token.ts --show printed no token line (its output is withheld)");
  const res = await api("POST", "/api/bootstrap", { token });
  const body = (await res.json().catch(() => ({}))) as { ok?: boolean; error?: string };
  check(res.status === 200 && body.ok === true, "the token did not make the signed-in person the owner: " + res.status + " " + String(body.error ?? ""));
  const who = await api("GET", "/api/auth/me");
  const whoBody = (await who.json().catch(() => ({}))) as { role?: string };
  check(who.status === 200 && whoBody.role === "owner", "after setup /api/auth/me answered " + who.status + " with role " + String(whoBody.role));
  const health = (await (await api("GET", "/api/health")).json()) as Record<string, unknown>;
  check(typeof health.version === "string", "with the owner's session /api/health did not give the full answer");
});

step("S18", async () => {
  const res = await api("POST", "/api/terminals", { cwd: me().home, cols: 80, rows: 24 });
  const body = (await res.json().catch(() => ({}))) as { id?: string; error?: string };
  check(res.status === 200 && typeof body.id === "string", "opening a terminal answered " + res.status + " " + String(body.error ?? ""));
  terminalId = body.id;
  const probe = echoProbe("signin");
  await typeInTerminal(terminalId, probe.command, probe.expected);
});

step("S19", async () => {
  const r = await installerRun(null, "signin-6-again.txt");
  check(r.code === 0, "a second install.sh exited " + r.code);
  check(r.out.trimStart().startsWith("Nothing to do"), "a second install.sh did not report nothing to do");
});

step("S20", async () => {
  check(token, "no token was read in step S17, so there is nothing to look for");
  check(keyLines.length > 0, "no key was read in step S04, so there is nothing to look for");
  const sources: Array<[string, string]> = [["the job log so far", readFileSync(join(LOG_DIR, "job.log"), "utf8")]];
  for (const name of readdirSync(LOG_DIR).filter((n) => n.endsWith(".txt")).sort()) sources.push([name, readFileSync(join(LOG_DIR, name), "utf8")]);
  sources.push(["the installer's output as printed", installerOutputs.join("\n")]);
  const system = await run(["sudo", "-n", "journalctl", "--no-pager", "-o", "json", "--since", journalSince], { quiet: true, timeoutMs: 25_000 });
  check(system.code === 0, "journalctl failed (exit " + system.code + ")");
  sources.push(["the journal (every unit and account, since the job began)", journalMessages(system.out).join("\n")]);
  const own = await as(["journalctl", "--user", "--no-pager", "-o", "json"], { quiet: true, timeoutMs: 25_000 });
  sources.push(["the account's own journal (journalctl --user)", journalMessages(own.out).join("\n")]);
  say("looked for the token and the key in: " + sources.map(([name, text]) => name + " (" + text.length + " characters)").join(", "));
  const leaks = sources.flatMap(([name, text]) => [
    ...secretTraces(text, token!).map((trace) => name + " holds " + trace),
    ...(keyLines.some((line) => text.includes(line)) ? [name + " holds a line of the private key"] : []),
  ]);
  check(leaks.length === 0, "a secret leaked: " + leaks.join("; "));
});

step("S21", async () => {
  const r = await installerRun(["--uninstall"], "signin-7-uninstall.txt");
  check(r.code === 0, "install.sh --uninstall exited " + r.code);
  const exists = async (flag: string, path: string) => (await as(["test", flag, path], { quiet: true })).code === 0;
  check(await exists("-f", home(".deckterm", "deckterm.db")), "--uninstall removed the state database");
  check(await exists("-f", home("apps", "deckterm", "shared", ".env")), "--uninstall removed the settings file");
  check((await exists("-f", keyFile())) && (await exists("-f", certFile())), "--uninstall removed the key or the certificate, which it never created");
  check(!(await exists("-e", home(".config", "systemd", "user", UNIT))), "--uninstall left the unit file");
  check(!(await exists("-L", home("apps", "deckterm", "current"))), "--uninstall left the current link");
  const active = await as(["systemctl", "--user", "is-active", UNIT], { quiet: true });
  check(active.out.trim() !== "active", UNIT + " is still active after --uninstall");
});
