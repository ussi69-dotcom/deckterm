/**
 * Fresh-install end-to-end test (installer plan, slice 10:
 * docs/plans/2026-12-12-first-run-and-installer.md). On a throwaway
 * GitHub-hosted Ubuntu 24.04 machine it makes a new account and follows
 * docs/install-dedicated-server.md section 1 as written: Bun with the
 * documented command, install.sh, the root step exactly as install.sh prints
 * it for a person, install.sh again. Then it checks, in the plan's order, that
 * DeckTerm runs, signs a person in, opens a terminal and survives a restart,
 * that the setup token leaks nowhere, and that --uninstall keeps the state.
 *
 * Not part of test:unit (the test census skips it): it creates an account,
 * runs the root step with sudo and installs for real. Start it only through
 * scripts/fresh-install-e2e/run.sh, which refuses to run outside CI.
 *
 * Each test is one step of steps.ts PHASES, named after the promise it
 * checks. A step that breaks stops the later ones ("not run: ..."), so a red
 * job names the first promise that broke. The setup token lives only in this
 * process: it is never printed, and every failure message is redacted.
 */

import { afterAll, beforeAll, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { findFreePort, genCert, waitForHealth } from "../isolation-e2e/harness.ts";
import { MockEdge, type Persona } from "../isolation-e2e/mock-edge.ts";
import { validInstallRecord } from "../install.ts";
import {
  NO_USER_MANAGER_YET,
  PUBLIC_ORIGIN,
  SERVICE_ACCOUNT,
  TEST_ONLY_DROP_IN,
  TEST_ONLY_FOLDER,
  accountArgv,
  documentedBunCommand,
  installBunWithOneRetry,
  echoProbe,
  frameText,
  installerArgs,
  journalMessages,
  phase,
  printedRootStep,
  printedTokenCommand,
  redact,
  refusalLines,
  secretTraces,
  shownToken,
  stepName,
  stripAnsi,
  testAudience,
  testOnlyDropIn as dropIn,
  type Account,
} from "./steps.ts";

const REPO_ROOT = join(import.meta.dir, "..", "..");
const LOG_DIR = process.env.FRESH_INSTALL_E2E_LOG_DIR ?? "";
// Armed only by run.sh on a GitHub-hosted machine: both of its marks must be
// there, so setting one variable by hand on a real server starts nothing.
const ARMED =
  process.env.GITHUB_ACTIONS === "true" &&
  process.env.FRESH_INSTALL_E2E === "1" &&
  LOG_DIR.startsWith("/");
const OWNER: Persona = { sub: "fresh-install-owner", email: "owner@fresh-install.test" };
const UNIT = "deckterm.service";

let account: Account | null = null;
let source = "";
let edge: MockEdge | null = null;
let edgeDir = "";
let caCertPath = "";
let aud = "";
let baseUrl = "";
let tokenCommand = "";
let token: string | null = null;
let terminalId = "";
let journalSince = "";
let brokenAt: string | null = null;

// ── Small tools ─────────────────────────────────────────────────────────────

function say(line: string): void {
  console.log("[fresh-install] " + redact(line, token));
}

/** Keeps a command's output for the failure upload (never the token). */
function keep(name: string, text: string): void {
  writeFileSync(join(LOG_DIR, name), redact(text, token), { mode: 0o600 });
}

function show(label: string, text: string): void {
  const body = redact(text, token).trimEnd();
  say(label + (body ? ":\n" + body.replace(/^/gm, "    ") : " (no output)"));
}

type Ran = { code: number | null; out: string };

async function run(
  argv: string[],
  opts: { timeoutMs?: number; quiet?: boolean; label?: string } = {},
): Promise<Ran> {
  const proc = Bun.spawn(argv, {
    cwd: "/",
    env: { PATH: process.env.PATH ?? "/usr/bin:/bin", HOME: process.env.HOME ?? "/", LANG: "C.UTF-8" },
    stdin: "ignore",
    stdout: "pipe",
    stderr: "pipe",
  });
  // SIGTERM first: sudo passes it on to the command it runs.
  const timer = setTimeout(() => {
    proc.kill("SIGTERM");
    setTimeout(() => proc.kill("SIGKILL"), 5000);
  }, opts.timeoutMs ?? 120_000);
  const [stdout, stderr, code] = await Promise.all([
    new Response(proc.stdout).text(),
    new Response(proc.stderr).text(),
    proc.exited,
  ]);
  clearTimeout(timer);
  const out = stdout + stderr;
  if (!opts.quiet) show((opts.label ?? argv.join(" ")) + " (exit " + code + ")", out);
  return { code, out };
}

function me(): Account {
  if (!account) throw new Error("the service account was not created");
  return account;
}

/** Runs a command as the service account (see accountArgv). */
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

async function jwt(): Promise<string> {
  if (!edge) throw new Error("the mock edge is not running");
  return edge.mint(OWNER);
}

async function api(method: string, path: string, body?: unknown, signedIn = true): Promise<Response> {
  const headers: Record<string, string> = { "X-DeckTerm-Request": "1" };
  if (body !== undefined) headers["content-type"] = "application/json";
  if (signedIn) headers["cf-access-jwt-assertion"] = await jwt();
  return fetch(baseUrl + path, { method, headers, body: body === undefined ? undefined : JSON.stringify(body) });
}

/** Opens the terminal's WebSocket as the owner, types one line and waits
 *  until the expected text comes back (or the time runs out). */
async function typeInTerminal(id: string, command: string, expected: string, timeoutMs = 15_000): Promise<string> {
  const url = baseUrl.replace(/^http/, "ws") + "/ws/terminals/" + id;
  const headers = { origin: PUBLIC_ORIGIN, "cf-access-jwt-assertion": await jwt() };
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

async function terminalIds(): Promise<string[]> {
  const res = await api("GET", "/api/terminals");
  check(res.status === 200, "GET /api/terminals answered " + res.status);
  const body = (await res.json()) as unknown;
  const list = Array.isArray(body) ? body : ((body as { terminals?: unknown[] }).terminals ?? []);
  return (list as Array<{ id?: string }>).map((t) => String(t.id));
}

async function unitProperty(name: string): Promise<string> {
  const r = await as(["systemctl", "--user", "show", "-p", name, "--value", UNIT], { quiet: true });
  check(r.code === 0, "systemctl --user show -p " + name + " failed (exit " + r.code + ")");
  return r.out.trim();
}

async function installerRun(args: string[], name: string, timeoutMs = 60_000): Promise<Ran> {
  const r = await as(["bash", "scripts/install.sh", ...args], { cwd: source, timeoutMs });
  keep(name, r.out);
  return r;
}

function args(): string[] {
  if (!edge) throw new Error("the mock edge is not running");
  return installerArgs({ origin: PUBLIC_ORIGIN, team: edge.teamName, aud });
}

/** One step of PHASES: named after its promise, with its own time limit. */
function step(id: string, body: () => Promise<void>): void {
  const p = phase(id);
  const name = stepName(p);
  test(
    name,
    async () => {
      if (!ARMED) {
        throw new Error("not run: start this test only through scripts/fresh-install-e2e/run.sh on a throwaway CI machine");
      }
      if (brokenAt) throw new Error('not run: step "' + brokenAt + '" broke first');
      brokenAt = name; // stays set when the step fails or runs out of time
      say("step " + name);
      try {
        await body();
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err);
        throw new Error(redact("step " + name + " broke: " + message, token));
      }
      brokenAt = null;
    },
    p.limitSeconds * 1000,
  );
}

// ── Set-up that needs no root: the mock edge ──────────────────────────────

beforeAll(async () => {
  if (!ARMED) return;
  journalSince = "@" + Math.floor(Date.now() / 1000);
  aud = testAudience(crypto.getRandomValues(new Uint8Array(16)));
  // The mock Cloudflare Access edge of the isolation suite: a local JWKS
  // over TLS and tokens this process signs. Its key dies with the job.
  edgeDir = mkdtempSync(join(tmpdir(), "deckterm-fresh-edge-"));
  const cert = genCert(edgeDir);
  caCertPath = cert.certPath;
  edge = new MockEdge({ port: await findFreePort(), aud, certPath: cert.certPath, keyPath: cert.keyPath });
  await edge.start();
});

afterAll(async () => {
  if (!ARMED) return;
  if (brokenAt && account) {
    // Diagnostics for a red job, with every trace of the token replaced.
    const journal = await run(["sudo", "-n", "journalctl", "--no-pager", "-o", "short-precise", "_UID=" + account.uid, "--since", journalSince], { quiet: true });
    keep("account-journal.txt", journal.out);
    show("the account's journal (last 120 lines, the token redacted)", journal.out.split("\n").slice(-120).join("\n"));
  }
  await edge?.stop().catch(() => {});
  if (edgeDir) rmSync(edgeDir, { recursive: true, force: true });
});

// ── The steps, in the plan's order ─────────────────────────────────────────

step("01", async () => {
  const existing = await run(["getent", "passwd", SERVICE_ACCOUNT], { quiet: true });
  check(existing.code !== 0, "an account named " + SERVICE_ACCOUNT + " exists already: this test needs a fresh machine");
  // The guide asks for a service account; this is the command it now names.
  const made = await run(["sudo", "-n", "useradd", "--create-home", "--shell", "/bin/bash", SERVICE_ACCOUNT]);
  check(made.code === 0, "useradd failed (exit " + made.code + ")");
  const entry = (await run(["getent", "passwd", SERVICE_ACCOUNT], { quiet: true })).out.trim().split(":");
  account = { name: SERVICE_ACCOUNT, uid: Number(entry[2]), home: entry[5] ?? "" };
  check(Number.isInteger(account.uid) && account.uid > 0 && account.home.startsWith("/"), "the new account has no usable uid or home");
});

step("02", async () => {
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

step("03", async () => {
  // The plan: install from a git archive of the commit (from slice 12 on,
  // from the built release archive). The guide's "git clone" gives the same
  // tree; the archive works for a pull request's merge commit too.
  source = home("deckterm");
  const made = await as(["mkdir", source], { quiet: true });
  check(made.code === 0, "could not create " + source);
  // The archive is handed over as a file the account owns, as a person copies
  // one in (nothing is piped through sudo).
  const draft = join(edgeDir, "source.tar");
  const archived = await run(["git", "-C", REPO_ROOT, "archive", "--format=tar", "-o", draft, "HEAD"], { label: "git archive HEAD" });
  check(archived.code === 0, "git archive failed (exit " + archived.code + ")");
  const handed = home("deckterm-source.tar");
  const name = me().name;
  check((await run(["sudo", "-n", "install", "-o", name, "-g", name, "-m", "0600", draft, handed], { quiet: true })).code === 0, "could not hand the archive to the account");
  const unpacked = await as(["tar", "-x", "-f", handed, "-C", source]);
  check(unpacked.code === 0, "tar -x as the account failed (exit " + unpacked.code + ")");
  await as(["rm", "-f", handed], { quiet: true });
  const found = await as(["test", "-f", join(source, "scripts", "install.sh")], { quiet: true });
  check(found.code === 0, "install.sh not found in the unpacked commit");
});

step("04", async () => {
  const r = await installerRun(args(), "install-1-before-root-step.txt");
  check(r.code === 1, "install.sh should stop before the root step (exit 1), but exited " + r.code);
  check(r.out.includes("nothing was changed"), "install.sh did not say that nothing was changed");
  // Reached through sudo, a brand-new account has no systemd of its own until
  // lingering is on; that is the only refusal accepted here.
  const unexpected = refusalLines(r.out).filter((line) => !NO_USER_MANAGER_YET.test(line));
  check(unexpected.length === 0, "install.sh refused for other reasons than the missing root step: " + unexpected.join(" | "));
  const root = printedRootStep(r.out);
  check(root.user === SERVICE_ACCOUNT, "the printed root step names the account " + root.user);
  check(root.script === join(source, "scripts", "install-root.sh"), "the printed root step copies " + root.script + ", not this tree's script");
  for (const path of [home("apps"), home(".deckterm"), home(".config", "systemd", "user", UNIT)]) {
    check((await as(["test", "-e", path], { quiet: true })).code !== 0, "install.sh created " + path + " before the root step");
  }
});

step("05", async () => {
  const output = readFileSync(join(LOG_DIR, "install-1-before-root-step.txt"), "utf8");
  const root = printedRootStep(output);
  // The administrator's part: the two lines exactly as printed (the guide's
  // "sudo less" in between is reading, not doing).
  for (const line of root.lines) {
    const r = await run(["bash", "-c", line], { timeoutMs: 140_000, label: "as the administrator: " + line });
    check(r.code === 0, "the printed root-step line failed (exit " + r.code + "): " + line);
  }
  const linger = await run(["loginctl", "show-user", SERVICE_ACCOUNT, "--property=Linger", "--value"], { quiet: true });
  check(linger.out.trim() === "yes", "lingering is not on for " + SERVICE_ACCOUNT + " after the root step");
  check((await run(["tmux", "-V"], { quiet: true })).code === 0, "tmux is not installed after the root step");
});

step("06", async () => {
  // Not in the guide: lingering starts the account's own systemd a moment
  // after the root step, and without a login session (sudo -u) it is reached
  // through XDG_RUNTIME_DIR=/run/user/<uid>. Wait for it, as run.sh's probe did.
  const deadline = Date.now() + 25_000;
  while (true) {
    const r = await as(["systemctl", "--user", "show-environment"], { quiet: true });
    if (r.code === 0) break;
    check(Date.now() < deadline, "the account's own systemd did not answer within 25 s after the root step turned lingering on");
    await Bun.sleep(1000);
  }
});

step("07", async () => {
  const r = await installerRun(args(), "install-2-install.txt", 200_000);
  check(r.code === 0, "install.sh failed (exit " + r.code + ")");
  check(r.out.includes("DeckTerm is installed and running"), "install.sh did not report a running install");
  tokenCommand = printedTokenCommand(r.out);
  const record = await as(["cat", home("apps", "deckterm", "shared", "install.json")], { quiet: true });
  let parsed: unknown = null;
  try {
    parsed = JSON.parse(record.out);
  } catch {
    // checked below
  }
  if (!validInstallRecord(parsed)) throw new Error("install.json is missing or not the record the installer writes");
  baseUrl = "http://127.0.0.1:" + parsed.port;
  check((await unitProperty("ActiveState")) === "active", UNIT + " is not active after the install");
  await waitForHealth(baseUrl, 20_000);
  // --with-backup: the timer is installed, enabled and waiting, and one run of
  // the backup service ends with exit 0 and leaves a backup set that the
  // release's own restore tool verifies.
  const timer = "deckterm-backup.timer";
  const backup = "deckterm-backup.service";
  const enabled = await as(["systemctl", "--user", "is-enabled", timer], { quiet: true });
  check(enabled.out.trim() === "enabled", timer + " is " + JSON.stringify(enabled.out.trim()) + ", not enabled");
  const waiting = await as(["systemctl", "--user", "is-active", timer], { quiet: true });
  check(waiting.out.trim() === "active", timer + " is " + JSON.stringify(waiting.out.trim()) + ", not active");
  const ran = await as(["systemctl", "--user", "start", backup], { timeoutMs: 90_000 });
  check(ran.code === 0, "systemctl --user start " + backup + " exited " + ran.code);
  const props = await as(["systemctl", "--user", "show", "-p", "ConditionResult", "-p", "Result", "-p", "ExecMainStatus", backup], { quiet: true });
  const prop = (name: string) => (props.out.split("\n").find((line) => line.startsWith(name + "=")) ?? "").slice(name.length + 1).trim();
  check(prop("ConditionResult") === "yes", backup + " was skipped by its conditions (ConditionResult=" + prop("ConditionResult") + ")");
  check(prop("Result") === "success" && prop("ExecMainStatus") === "0", backup + " ended with Result=" + prop("Result") + ", exit " + prop("ExecMainStatus"));
  const listed = await as(["find", home(".deckterm", "backups"), "-maxdepth", "1", "-type", "f", "-name", "deckterm-*.manifest.json"], { quiet: true });
  const manifests = listed.out.split("\n").map((line) => line.trim()).filter(Boolean);
  check(manifests.length === 1, "the backup run left " + manifests.length + " manifest(s) in ~/.deckterm/backups, not 1");
  const verified = await as(
    [home(".bun", "bin", "bun"), "--no-env-file", home("apps", "deckterm", "current", "scripts", "restore-state.ts"), "verify", manifests[0]!],
    { cwd: me().home },
  );
  check(verified.code === 0, "restore-state.ts verify refused the backup the timer's service made (exit " + verified.code + ")");
});

step("08", async () => {
  if (!edge) throw new Error("the mock edge is not running");
  // TEST SCAFFOLDING, not part of the guide or of anything the installer or a
  // release ships: the service must fetch its keys from the job's mock edge.
  const dir = home(TEST_ONLY_FOLDER);
  const preload = join(dir, "jwks-redirect-preload.ts");
  const cert = join(dir, "mock-edge-ca.pem");
  const name = me().name;
  for (const argv of [
    ["sudo", "-n", "install", "-d", "-o", name, "-g", name, "-m", "0700", dir],
    ["sudo", "-n", "install", "-o", name, "-g", name, "-m", "0644", join(REPO_ROOT, "scripts", "isolation-e2e", "jwks-redirect-preload.ts"), preload],
    ["sudo", "-n", "install", "-o", name, "-g", name, "-m", "0644", caCertPath, cert],
  ]) {
    check((await run(argv, { quiet: true })).code === 0, "could not place the test-only files: " + argv.join(" "));
  }
  const dropInPath = home(".config", "systemd", "user", TEST_ONLY_DROP_IN);
  const draft = join(edgeDir, "drop-in.conf");
  writeFileSync(draft, testOnlyDropIn(), { mode: 0o644 });
  check((await as(["mkdir", "-p", join(dropInPath, "..")], { quiet: true })).code === 0, "could not create the drop-in folder");
  check(
    (await run(["sudo", "-n", "install", "-o", name, "-g", name, "-m", "0644", draft, dropInPath], { quiet: true })).code === 0,
    "could not write the test-only drop-in",
  );
  check((await as(["systemctl", "--user", "daemon-reload"])).code === 0, "daemon-reload failed");
  check((await as(["systemctl", "--user", "restart", UNIT])).code === 0, "restarting " + UNIT + " with the drop-in failed");
  check((await unitProperty("Environment")).includes("DECKTERM_E2E_JWKS_TO="), "the drop-in is not in effect");
  await waitForHealth(baseUrl, 30_000);
});

function testOnlyDropIn(): string {
  if (!edge) throw new Error("the mock edge is not running");
  const dir = home(TEST_ONLY_FOLDER);
  return dropIn({
    preloadPath: join(dir, "jwks-redirect-preload.ts"),
    caCertPath: join(dir, "mock-edge-ca.pem"),
    jwksFrom: edge.certsUrl,
    jwksTo: edge.localCertsUrl,
  });
}

step("09", async () => {
  const r = await as(["systemd-analyze", "--user", "verify", home(".config", "systemd", "user", UNIT)]);
  check(r.code === 0, "systemd-analyze verify --user failed (exit " + r.code + ")");
});

step("10", async () => {
  const mode = await unitProperty("KillMode");
  check(mode === "process", "KillMode is " + JSON.stringify(mode) + ", not process: a restart would end every terminal");
});

step("11", async () => {
  const res = await api("GET", "/api/terminals", undefined, false);
  check(res.status === 401, "an unauthenticated GET /api/terminals answered " + res.status + ", not 401");
});

step("12", async () => {
  const res = await api("POST", "/api/terminals", { cwd: me().home, cols: 80, rows: 24 });
  const body = (await res.json().catch(() => ({}))) as { reason?: string };
  check(res.status === 403, "a signed-in terminal request before setup answered " + res.status + ", not 403");
  check(body.reason === "bootstrap_required", "the 403 carries reason " + JSON.stringify(body.reason) + ", not bootstrap_required");
});

step("13", async () => {
  check(tokenCommand, "install.sh printed no token command in step 07");
  // Through a pseudo-terminal (script), as a person runs it: --show prints
  // only to a terminal. The output holds the token, so it is never shown.
  const r = await as(["script", "-q", "-e", "-c", tokenCommand, "/dev/null"], { cwd: me().home, quiet: true });
  check(r.code === 0, "the printed token command exited " + r.code + " (its output is withheld: it may hold the token)");
  token = shownToken(r.out);
  check(token, "setup-token.ts --show printed no token line (its output is withheld)");
  const res = await api("POST", "/api/bootstrap", { token });
  const body = (await res.json().catch(() => ({}))) as { ok?: boolean; error?: string };
  check(res.status === 200 && body.ok === true, "the token did not make the signed-in person the owner: " + res.status + " " + String(body.error ?? ""));
});

step("14", async () => {
  const res = await api("POST", "/api/terminals", { cwd: me().home, cols: 80, rows: 24 });
  const body = (await res.json().catch(() => ({}))) as { id?: string; error?: string };
  check(res.status === 200 && typeof body.id === "string", "opening a terminal answered " + res.status + " " + String(body.error ?? ""));
  terminalId = body.id;
  const probe = echoProbe("first");
  await typeInTerminal(terminalId, probe.command, probe.expected);
});

step("15", async () => {
  const before = await unitProperty("MainPID");
  const r = await as(["systemctl", "--user", "restart", UNIT]);
  check(r.code === 0, "systemctl --user restart " + UNIT + " failed (exit " + r.code + ")");
  await waitForHealth(baseUrl, 30_000);
  const after = await unitProperty("MainPID");
  check(after !== before && after !== "0", "the service's main process did not change (" + before + " before, " + after + " after)");
});

step("16", async () => {
  const deadline = Date.now() + 20_000;
  let ids: string[] = [];
  while (!(ids = await terminalIds()).includes(terminalId)) {
    check(Date.now() < deadline, "the terminal opened before the restart is not listed after it (listed: " + ids.length + ")");
    await Bun.sleep(1000);
  }
  const probe = echoProbe("again");
  await typeInTerminal(terminalId, probe.command, probe.expected);
});

step("17", async () => {
  const r = await installerRun(args(), "install-3-again.txt");
  check(r.code === 0, "a second install.sh exited " + r.code);
  check(r.out.trimStart().startsWith("Nothing to do"), "a second install.sh did not report nothing to do");
});

step("18", async () => {
  // A host with DeckTerm state the installer has no record of (an install
  // made by hand, or a leftover): install.json is moved aside for this one
  // run and put back, so the same state stands in for such a host.
  const record = home("apps", "deckterm", "shared", "install.json");
  const aside = record + ".e2e-aside";
  const watched = [home("apps", "deckterm", "shared", ".env"), home(".config", "systemd", "user", UNIT), home(".deckterm", "deckterm.db")];
  const fingerprint = async () =>
    (await as(["sha256sum", ...watched], { quiet: true })).out + (await as(["readlink", home("apps", "deckterm", "current")], { quiet: true })).out;
  const before = await fingerprint();
  check((await as(["mv", record, aside], { quiet: true })).code === 0, "could not move install.json aside");
  let r: Ran;
  try {
    r = await installerRun(args(), "install-4-host-with-state.txt");
  } finally {
    check((await as(["mv", aside, record], { quiet: true })).code === 0, "could not put install.json back");
  }
  check(r.code === 1, "install.sh on a host with state exited " + r.code + ", not 1");
  check(r.out.includes("refused, nothing was changed"), "install.sh did not refuse on a host with state");
  check(refusalLines(r.out).some((line) => line.includes("already holds DeckTerm state")), "the refusal does not name the existing state");
  check((await fingerprint()) === before, "the refused run changed the settings file, the unit, the database or the current link");
  check((await unitProperty("ActiveState")) === "active", "the service is no longer active after the refused run");
});

step("19", async () => {
  // The installed release started the way the service starts it, with an
  // nginx configuration that has no sign-in source, on a spare port and a
  // state folder of its own. timeout(1) stops it if it starts after all.
  const port = await findFreePort();
  const r = await as(
    ["timeout", "20", home(".bun", "bin", "bun"), "--no-env-file", "backend/index.ts"],
    {
      cwd: home("apps", "deckterm", "current"),
      env: {
        PORT: String(port),
        HOST: "127.0.0.1",
        DECKTERM_PUBLISH_MODE: "nginx",
        TRUSTED_ORIGINS: PUBLIC_ORIGIN,
        TMUX_BACKEND: "1",
        DECKTERM_STATE_DIR: home(TEST_ONLY_FOLDER, "nginx-state"),
      },
      timeoutMs: 25_000,
    },
  );
  check(r.code === 1, "an nginx configuration without a sign-in source exited " + r.code + ", not 1 (124 means it started)");
  check(r.out.includes("No sign-in source"), "the refusal does not carry the start-up check's \"No sign-in source\" message");
  check(!/\n\s+at /.test(r.out), "the refusal printed a stack trace");
});

step("20", async () => {
  check(token, "no token was read in step 13, so there is nothing to look for");
  const sources: Array<[string, string]> = [];
  sources.push(["the job log so far", readFileSync(join(LOG_DIR, "job.log"), "utf8")]);
  for (const name of readdirSync(LOG_DIR).filter((n) => n.endsWith(".txt")).sort()) {
    sources.push([name, readFileSync(join(LOG_DIR, name), "utf8")]);
  }
  const system = await run(["sudo", "-n", "journalctl", "--no-pager", "-o", "json", "--since", journalSince], { quiet: true, timeoutMs: 25_000 });
  check(system.code === 0, "journalctl failed (exit " + system.code + ")");
  sources.push(["the journal (every unit and account, since the job began)", journalMessages(system.out).join("\n")]);
  const own = await as(["journalctl", "--user", "--no-pager", "-o", "json"], { quiet: true, timeoutMs: 25_000 });
  sources.push(["the account's own journal (journalctl --user)", journalMessages(own.out).join("\n")]);
  say("looked for the token in: " + sources.map(([name, text]) => name + " (" + text.length + " characters)").join(", "));
  const leaks = sources.flatMap(([name, text]) => secretTraces(text, token!).map((trace) => name + " holds " + trace));
  check(leaks.length === 0, "the setup token leaked: " + leaks.join("; "));
});

step("21", async () => {
  const r = await installerRun(["--uninstall"], "install-5-uninstall.txt");
  check(r.code === 0, "install.sh --uninstall exited " + r.code);
  const exists = async (flag: string, path: string) => (await as(["test", flag, path], { quiet: true })).code === 0;
  check(await exists("-f", home(".deckterm", "deckterm.db")), "--uninstall removed the state database");
  check(await exists("-f", home("apps", "deckterm", "shared", ".env")), "--uninstall removed the settings file");
  check(await exists("-f", home("apps", "deckterm", "shared", "uninstalled.json")), "--uninstall wrote no uninstalled.json");
  check(!(await exists("-e", home(".config", "systemd", "user", UNIT))), "--uninstall left the unit file");
  check(!(await exists("-L", home("apps", "deckterm", "current"))), "--uninstall left the current link");
  const active = await as(["systemctl", "--user", "is-active", UNIT], { quiet: true });
  check(active.out.trim() !== "active", UNIT + " is still active after --uninstall");
});
