/**
 * Fresh-install end-to-end test of the guided install. The fourth CI job,
 * fresh-install-guide, runs it on its own throwaway GitHub-hosted Ubuntu 24.04
 * machine. It makes a new account and installs through the guide,
 * bash scripts/install.sh --guide (docs/install-dedicated-server.md, 1.2 to
 * 1.4), with the answers piped on standard input as a person would type them:
 *
 *   1. way 1's answers: the guide stops at the root step, prints the command
 *      to keep and the root step, and writes nothing;
 *   2. the root-step lines exactly as the guide printed them, as root;
 *   3. the same answers and "n" at "Install now?": nothing is written;
 *   4. the two other ways in, answered up to that "n": nothing is written;
 *   5. the same answers and "y": DeckTerm is installed, runs on the chosen
 *      port with the archive's version and the settings the answers chose,
 *      and the installer carried out exactly the plan the guide showed;
 *   6. the command the guide printed to keep, run as printed: "Nothing to do";
 *   7. the setup token is in no log.
 *
 * Not part of test:unit (the test census skips *.e2e.test.ts here). Start it
 * only through scripts/fresh-install-e2e/run.sh --guide, which refuses to run
 * outside CI.
 *
 * Each test is one step of steps.ts GUIDE_PHASES. A step that breaks stops the
 * later ones ("not run: ..."), so a red job names the first promise that
 * broke. The setup token lives only in this process: it is never printed, and
 * every failure message is redacted.
 */

import { afterAll, beforeAll, test } from "bun:test";
import { mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { parseEnvFile } from "../../backend/env-file.ts";
import { waitForHealth } from "../isolation-e2e/harness.ts";
import {
  GUIDE_ASK_AGAIN,
  GUIDE_BEFORE_ANY_QUESTION,
  GUIDE_FIX_THEN_AGAIN,
  GUIDE_INPUT_ENDED,
  GUIDE_PLAN_CHANGED,
  GUIDE_ROOT_STEP_AGAIN,
  GUIDE_THREE_TIMES,
  SERVICE_PORT_RANGE,
  noUserManagerRefusal,
  validInstallRecord,
} from "../install.ts";
import {
  GUIDE_INSTALLING,
  GUIDE_INSTALL_NOW,
  GUIDE_NOTHING_INSTALLED,
  GUIDE_TEAM,
  INSTALLED_AND_RUNNING,
  LISTING_FORMAT,
  PLAN_NOT_READY,
  PUBLIC_ORIGIN,
  SERVICE_ACCOUNT,
  accountArgv,
  carriedOutSteps,
  documentedBunCommand,
  installBunWithOneRetry,
  guideCase,
  guideCommand,
  guideInput,
  guidePhase,
  guideSettingsExpected,
  journalMessages,
  lineAfter,
  listingDifferences,
  plannedRelease,
  plannedSteps,
  printedRootStep,
  printedTokenCommand,
  questionProblems,
  redact,
  secretTraces,
  shownToken,
  signInKeyCommands,
  stepName,
  testAudience,
  type Account,
  type GuideCase,
} from "./steps.ts";

const REPO_ROOT = join(import.meta.dir, "..", "..");
const LOG_DIR = process.env.FRESH_INSTALL_E2E_LOG_DIR ?? "";
// Armed only by run.sh --guide on a GitHub-hosted machine.
const ARMED =
  process.env.GITHUB_ACTIONS === "true" &&
  process.env.FRESH_INSTALL_E2E === "guide" &&
  LOG_DIR.startsWith("/");
const UNIT = "deckterm.service";
const BACKUP_TIMER = "deckterm-backup.timer";
// Made up for this run. Way 3 is answered only up to an "n", so nothing ever
// asks Entra about them.
const TENANT = crypto.randomUUID();
const CLIENT = crypto.randomUUID();

let account: Account | null = null;
let source = "";
let scratch = "";
let aud = "";
let way1: GuideCase | null = null;
/** The command the guide printed to keep, from the first run. */
let command = "";
/** The two root-step lines the guide printed in G05. */
let rootLines: string[] = [];
/** The output of the run that installed (G09). */
let installOutput = "";
let baseUrl = "";
let token: string | null = null;
let journalSince = "";
let brokenAt: string | null = null;

// ── Small tools ─────────────────────────────────────────────────────────────

function say(line: string): void {
  console.log("[fresh-install-guide] " + redact(line, token));
}

/** Keeps a command's output for the failure upload (never the token). */
function keep(name: string, text: string): void {
  writeFileSync(join(LOG_DIR, name), redact(text, token), { mode: 0o600 });
}

function show(label: string, text: string): void {
  const body = redact(text, token).trimEnd();
  say(label + (body ? ":\n" + body.replace(/^/gm, "    ") : " (no output)"));
}

type Ran = { code: number | null; stdout: string; stderr: string; out: string };

async function run(
  argv: string[],
  opts: { timeoutMs?: number; quiet?: boolean; label?: string; input?: string } = {},
): Promise<Ran> {
  const proc = Bun.spawn(argv, {
    cwd: "/",
    env: { PATH: process.env.PATH ?? "/usr/bin:/bin", HOME: process.env.HOME ?? "/", LANG: "C.UTF-8" },
    // The guide's answers arrive as a pipe that ends after the last line,
    // as with: printf '...' | bash scripts/install.sh --guide
    stdin: opts.input === undefined ? "ignore" : new TextEncoder().encode(opts.input),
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
  return { code, stdout, stderr, out };
}

function me(): Account {
  if (!account) throw new Error("the service account was not created");
  return account;
}

/** Runs a command as the service account (see accountArgv). */
function as(
  argv: string[],
  opts: { cwd?: string; env?: Record<string, string>; timeoutMs?: number; quiet?: boolean; label?: string; input?: string } = {},
): Promise<Ran> {
  return run(accountArgv(me(), argv, { cwd: opts.cwd, env: opts.env }), {
    timeoutMs: opts.timeoutMs,
    quiet: opts.quiet,
    label: opts.label ?? "as " + me().name + ": " + argv.join(" "),
    input: opts.input,
  });
}

function check(ok: unknown, message: string): asserts ok {
  if (!ok) throw new Error(message);
}

function home(...parts: string[]): string {
  return join(me().home, ...parts);
}

function values() {
  return { origin: PUBLIC_ORIGIN, team: GUIDE_TEAM, aud, tenant: TENANT, client: CLIENT, home: me().home };
}

function access(): GuideCase {
  if (!way1) throw new Error("way 1's answers were not set up in G05");
  return way1;
}

async function unitProperty(name: string): Promise<string> {
  const r = await as(["systemctl", "--user", "show", "-p", name, "--value", UNIT], { quiet: true });
  check(r.code === 0, "systemctl --user show -p " + name + " failed (exit " + r.code + ")");
  return r.out.trim();
}

/**
 * One guided run as the account, from the unpacked archive, with the answers
 * piped in. Its two streams are kept apart: the guide writes its questions to
 * standard error and everything else (the command, the plan, the installer's
 * lines) to standard output.
 */
async function guide(input: string, name: string, timeoutMs = 60_000): Promise<Ran> {
  const r = await run(accountArgv(me(), ["bash", "scripts/install.sh", "--guide"], { cwd: source }), {
    input,
    timeoutMs,
    quiet: true,
  });
  keep(name, "--- what the guide printed (standard output) ---\n" + r.stdout + "\n--- its questions (standard error) ---\n" + r.stderr);
  show("as " + me().name + ": bash scripts/install.sh --guide, " + (input.split("\n").length - 1) + " answer line(s) piped in (exit " + r.code + "); what it printed", r.stdout);
  show("its questions", r.stderr);
  return r;
}

/** The guide took every piped answer at its question, asked nothing else,
 *  and did not stop on its own. */
function checkQuestions(r: Ran, c: GuideCase, last: string | null, othersFollow = false): void {
  const problems = questionProblems(r.stderr, c, last, othersFollow);
  check(problems.length === 0, "way " + c.way + ": " + problems.join("; "));
  for (const line of [GUIDE_INPUT_ENDED, GUIDE_THREE_TIMES, GUIDE_BEFORE_ANY_QUESTION]) {
    check(!r.stdout.includes(line), "way " + c.way + ": the guide stopped on its own: " + JSON.stringify(line));
  }
}

/** The command the guide printed to keep, checked against the answers. */
function checkCommand(r: Ran, c: GuideCase): string {
  const kept = guideCommand(r.stdout);
  check(kept.folder === source, "the command to keep starts in " + kept.folder + ", not in the folder the guide ran from (" + source + ")");
  check(
    JSON.stringify(kept.args) === JSON.stringify(c.args),
    "way " + c.way + ": the command to keep has the options " + JSON.stringify(kept.args) + ", not the ones the answers make: " + JSON.stringify(c.args),
  );
  return kept.line;
}

/** Every entry under the account's home with its type, mode, owner, size and
 *  time, read as root so that nothing is left out. */
async function homeListing(): Promise<string> {
  const r = await run(["sudo", "-n", "find", me().home, "-printf", LISTING_FORMAT], { quiet: true });
  check(r.code === 0, "could not list the account's home folder (find exited " + r.code + ")");
  return r.stdout.split("\n").filter(Boolean).sort().join("\n");
}

async function checkNothingWritten(before: string, when: string): Promise<void> {
  const changes = listingDifferences(before, await homeListing());
  check(changes.length === 0, when + " wrote in the account's home folder (" + changes.length + " change(s)): " + changes.slice(0, 20).join("; "));
  const unit = await as(["systemctl", "--user", "cat", UNIT], { quiet: true });
  check(unit.code !== 0, "after " + when + " the account's own systemd knows " + UNIT);
}

/** One step of GUIDE_PHASES: named after its promise, with its own time limit. */
function step(id: string, body: () => Promise<void>): void {
  const p = guidePhase(id);
  const name = stepName(p);
  test(
    name,
    async () => {
      if (!ARMED) {
        throw new Error("not run: start this test only through scripts/fresh-install-e2e/run.sh --guide on a throwaway CI machine");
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

beforeAll(() => {
  if (!ARMED) return;
  journalSince = "@" + Math.floor(Date.now() / 1000);
  aud = testAudience(crypto.getRandomValues(new Uint8Array(16)));
  scratch = mkdtempSync(join(tmpdir(), "deckterm-fresh-guide-"));
});

afterAll(async () => {
  if (!ARMED) return;
  if (brokenAt && account) {
    // Diagnostics for a red job, with every trace of the token replaced.
    const journal = await run(["sudo", "-n", "journalctl", "--no-pager", "-o", "short-precise", "_UID=" + account.uid, "--since", journalSince], { quiet: true });
    keep("account-journal.txt", journal.out);
    show("the account's journal (last 120 lines, the token redacted)", journal.out.split("\n").slice(-120).join("\n"));
  }
  if (scratch) rmSync(scratch, { recursive: true, force: true });
});

// ── The steps ──────────────────────────────────────────────────────────────

step("G01", async () => {
  const existing = await run(["getent", "passwd", SERVICE_ACCOUNT], { quiet: true });
  check(existing.code !== 0, "an account named " + SERVICE_ACCOUNT + " exists already: this test needs a fresh machine");
  // The install guide's own command (1.1).
  const made = await run(["sudo", "-n", "useradd", "--create-home", "--shell", "/bin/bash", SERVICE_ACCOUNT]);
  check(made.code === 0, "useradd failed (exit " + made.code + ")");
  const entry = (await run(["getent", "passwd", SERVICE_ACCOUNT], { quiet: true })).out.trim().split(":");
  account = { name: SERVICE_ACCOUNT, uid: Number(entry[2]), home: entry[5] ?? "" };
  check(Number.isInteger(account.uid) && account.uid > 0 && account.home.startsWith("/"), "the new account has no usable uid or home");
});

step("G02", async () => {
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

step("G03", async () => {
  // As the first pass does: a git archive of the commit, handed to the
  // account as a file it owns and unpacked by the account in its home.
  source = home("deckterm");
  check((await as(["mkdir", source], { quiet: true })).code === 0, "could not create " + source);
  const draft = join(scratch, "source.tar");
  const archived = await run(["git", "-C", REPO_ROOT, "archive", "--format=tar", "-o", draft, "HEAD"], { label: "git archive HEAD" });
  check(archived.code === 0, "git archive failed (exit " + archived.code + ")");
  const handed = home("deckterm-source.tar");
  const name = me().name;
  check((await run(["sudo", "-n", "install", "-o", name, "-g", name, "-m", "0600", draft, handed], { quiet: true })).code === 0, "could not hand the archive to the account");
  const unpacked = await as(["tar", "-x", "-f", handed, "-C", source]);
  check(unpacked.code === 0, "tar -x as the account failed (exit " + unpacked.code + ")");
  await as(["rm", "-f", handed], { quiet: true });
  check((await as(["test", "-f", join(source, "scripts", "install.sh")], { quiet: true })).code === 0, "install.sh not found in the unpacked commit");
});

step("G04", async () => {
  // First what a person sees who reached the account through sudo on a new
  // server: no login has started the account's own systemd and the root step
  // has not turned lingering on, so the guide stops before its first question.
  // Its one line names the way on (one command for an administrator, then this
  // same shell), and nothing is written. A question asked anyway would end in
  // GUIDE_INPUT_ENDED, because no answer is piped in.
  const before = await homeListing();
  const early = await guide("", "guide-0-no-systemd-yet.txt");
  check(early.code === 1, "reached through sudo before any login, the guide should stop (exit 1), but exited " + early.code);
  const printed = early.stdout.split("\n").map((line) => line.replace(/\r$/, "")).filter(Boolean);
  const wayOn = noUserManagerRefusal({ user: SERVICE_ACCOUNT, uid: me().uid, linger: false, xdgRuntimeDir: "/run/user/" + me().uid });
  const at = printed.indexOf(GUIDE_BEFORE_ANY_QUESTION);
  check(
    at >= 0 && printed[at + 1] === "  - " + wayOn && printed[at + 2] === GUIDE_FIX_THEN_AGAIN,
    "before any login the guide did not stop with the one line that names the way on; it printed: " + JSON.stringify(printed),
  );
  check(wayOn.includes("sudo loginctl enable-linger " + SERVICE_ACCOUNT), "the way on does not name the command that turns lingering on");
  check(!early.stdout.includes(GUIDE_INPUT_ENDED), "the guide asked a question before it stopped");
  await checkNothingWritten(before, "the guide's stop before the first question");

  // Then the stand-in for a login. Not in the guide, and not the root step. The guide says to log in as the
  // account (for example over SSH, 1.2), and a login starts the account's own
  // systemd: the login manager starts the unit user@<uid>.service. The job
  // has no login, so it starts that same unit. Without it, a run through
  // sudo -u stops before the first question, because the account's systemd
  // cannot be reached (the guide's own words: log in as the account itself).
  // Lingering stays off: turning it on is the root step's work.
  const unitName = "user@" + me().uid + ".service";
  const started = await run(["sudo", "-n", "systemctl", "start", unitName]);
  check(started.code === 0, "could not start " + unitName + " (exit " + started.code + "): this host cannot stand in for a login");
  const deadline = Date.now() + 20_000;
  while (true) {
    const r = await as(["systemctl", "--user", "show-environment"], { quiet: true });
    if (r.code === 0) break;
    check(Date.now() < deadline, "the account's own systemd did not answer within 20 s after " + unitName + " was started");
    await Bun.sleep(1000);
  }
  // Let it finish starting, so nothing it writes while it starts lands
  // between two listings of the home folder.
  const state = await as(["systemctl", "--user", "is-system-running", "--wait"], { timeoutMs: 15_000, quiet: true });
  say("the account's own systemd: " + (state.out.trim() || "no answer"));
  const linger = await run(["test", "-e", "/var/lib/systemd/linger/" + SERVICE_ACCOUNT], { quiet: true });
  check(linger.code !== 0, "lingering is already on for " + SERVICE_ACCOUNT + " before the root step ran");
});

step("G05", async () => {
  way1 = guideCase("access", values());
  const before = await homeListing();
  const r = await guide(guideInput(way1.answers), "guide-1-before-root-step.txt");
  check(r.code === 1, "the guide should stop at the root step (exit 1), but exited " + r.code);
  checkQuestions(r, way1, null);
  command = checkCommand(r, way1);
  check(!r.stderr.includes(GUIDE_INSTALL_NOW), "the guide asked " + JSON.stringify(GUIDE_INSTALL_NOW) + " before the root step had run");
  check(r.stdout.includes(PLAN_NOT_READY), "the guide's plan does not say " + JSON.stringify(PLAN_NOT_READY));
  check(lineAfter(r.stdout, GUIDE_ROOT_STEP_AGAIN) === command, "after " + JSON.stringify(GUIDE_ROOT_STEP_AGAIN) + " the guide did not print the command to keep");
  const root = printedRootStep(r.stdout);
  check(root.user === SERVICE_ACCOUNT, "the printed root step names the account " + root.user);
  check(root.script === join(source, "scripts", "install-root.sh"), "the printed root step copies " + root.script + ", not this tree's script");
  rootLines = root.lines;
  await checkNothingWritten(before, "the guide's run before the root step");
});

step("G06", async () => {
  check(rootLines.length === 2, "G05 kept no root-step lines");
  // The administrator's part: the two lines exactly as the guide printed them
  // (the guide's "sudo less" in between is reading, not doing).
  for (const line of rootLines) {
    const r = await run(["bash", "-c", line], { timeoutMs: 140_000, label: "as the administrator: " + line });
    check(r.code === 0, "the printed root-step line failed (exit " + r.code + "): " + line);
  }
  const linger = await run(["loginctl", "show-user", SERVICE_ACCOUNT, "--property=Linger", "--value"], { quiet: true });
  check(linger.out.trim() === "yes", "lingering is not on for " + SERVICE_ACCOUNT + " after the root step");
  check((await run(["tmux", "-V"], { quiet: true })).code === 0, "tmux is not installed after the root step");
  check((await as(["systemctl", "--user", "show-environment"], { quiet: true })).code === 0, "the account's own systemd does not answer after the root step");
});

step("G07", async () => {
  const c = access();
  const before = await homeListing();
  const r = await guide(guideInput(c.answers, "n"), "guide-2-answered-no.txt");
  check(r.code === 0, "the guide answered n at the last question exited " + r.code + ", not 0");
  checkQuestions(r, c, GUIDE_INSTALL_NOW);
  check(checkCommand(r, c) === command, "after the root step the guide printed another command to keep");
  check(!r.stdout.includes(GUIDE_ROOT_STEP_AGAIN), "the guide still asks for the root step after it ran");
  check(plannedSteps(r.stdout).length > 0, "the guide showed no plan before its last question");
  const last = r.stdout.trimEnd().split("\n").at(-1)?.trim();
  check(last === GUIDE_NOTHING_INSTALLED, "after n the guide's last line is " + JSON.stringify(last) + ", not " + JSON.stringify(GUIDE_NOTHING_INSTALLED));
  check(!r.stdout.includes(GUIDE_INSTALLING), "the guide started installing after n");
  await checkNothingWritten(before, "the guide answered n");
});

step("G08", async () => {
  // Way 2: one person through a Cloudflare Tunnel.
  const tunnel = guideCase("tunnel", values());
  let before = await homeListing();
  let r = await guide(guideInput(tunnel.answers, "n"), "guide-3-tunnel-answered-no.txt");
  check(r.code === 0, "way 2 answered n exited " + r.code + ", not 0");
  checkQuestions(r, tunnel, GUIDE_INSTALL_NOW);
  checkCommand(r, tunnel);
  check(r.stdout.trimEnd().split("\n").at(-1)?.trim() === GUIDE_NOTHING_INSTALLED, "way 2: after n the guide's last line is not " + JSON.stringify(GUIDE_NOTHING_INSTALLED));
  await checkNothingWritten(before, "way 2 answered n");

  // Way 3: a company with Microsoft Entra ID. The key and certificate are made
  // first with the install guide's own commands (8.3), as the account, where
  // the guide's questions expect them; then the listing is taken.
  const made = await as(["bash", "-c", signInKeyCommands()], { cwd: me().home, quiet: true });
  check(made.code === 0, "the install guide's openssl commands failed as the account (exit " + made.code + ")");
  const entra = guideCase("entra", values());
  before = await homeListing();
  r = await guide(guideInput(entra.answers, "n"), "guide-4-entra-answered-no.txt");
  check(r.code === 0, "way 3 answered n exited " + r.code + ", not 0");
  checkQuestions(r, entra, GUIDE_INSTALL_NOW);
  checkCommand(r, entra);
  check(r.stdout.trimEnd().split("\n").at(-1)?.trim() === GUIDE_NOTHING_INSTALLED, "way 3: after n the guide's last line is not " + JSON.stringify(GUIDE_NOTHING_INSTALLED));
  await checkNothingWritten(before, "way 3 answered n");
});

step("G09", async () => {
  const c = access();
  const r = await guide(guideInput(c.answers, "y"), "guide-5-answered-yes.txt", 200_000);
  installOutput = r.stdout;
  check(r.code === 0, "the guide answered y exited " + r.code + ", not 0");
  // After the yes, the installer's commands write to standard error too.
  checkQuestions(r, c, GUIDE_INSTALL_NOW, true);
  check(checkCommand(r, c) === command, "the guide that installed printed another command to keep");
  check(r.stdout.includes(GUIDE_INSTALLING), "after y the guide did not say " + JSON.stringify(GUIDE_INSTALLING));
  // The plan the person approved is the plan that was carried out.
  check(!r.stdout.includes(GUIDE_PLAN_CHANGED), "the installer's plan was not the one the guide showed: it printed " + JSON.stringify(GUIDE_PLAN_CHANGED));
  check(!r.stderr.includes(GUIDE_ASK_AGAIN.trim()), "the guide asked " + JSON.stringify(GUIDE_ASK_AGAIN.trim()) + ", which it asks only when the plan changed");
  const planned = plannedSteps(r.stdout);
  const done = carriedOutSteps(r.stdout);
  check(planned.length > 0, "the guide showed no plan before " + JSON.stringify(GUIDE_INSTALL_NOW));
  check(
    JSON.stringify(done) === JSON.stringify(planned),
    "the installer did not carry out exactly the plan the person approved; planned: " + JSON.stringify(planned) + "; carried out: " + JSON.stringify(done),
  );
  check(r.stdout.includes(INSTALLED_AND_RUNNING), "the installer did not report a running install");
});

step("G10", async () => {
  const planned = plannedRelease(plannedSteps(installOutput));
  check(planned, "the approved plan names no release and port");
  const [low, high] = SERVICE_PORT_RANGE.split("-").map(Number);
  // "Keep these?" was answered with Enter: the first free port of the range.
  check(planned.port >= low! && planned.port <= high!, "the plan's port " + planned.port + " is outside " + SERVICE_PORT_RANGE + ", the default the answer kept");
  check((await unitProperty("ActiveState")) === "active", UNIT + " is not active after the guided install");
  baseUrl = "http://127.0.0.1:" + planned.port;
  await waitForHealth(baseUrl, 20_000);
  const res = await fetch(baseUrl + "/api/health");
  const body = (await res.json().catch(() => ({}))) as { status?: string; version?: string; release?: string };
  const pkg = JSON.parse(readFileSync(join(REPO_ROOT, "package.json"), "utf8")) as { version: string };
  check(res.status === 200 && body.status === "ok", "/api/health on port " + planned.port + " answered " + res.status + " " + String(body.status));
  check(body.version === pkg.version, "/api/health names version " + JSON.stringify(body.version) + ", the archive's package.json says " + pkg.version);
  // An unpacked archive without a VERSION file and without .git is installed
  // under its package.json version.
  check(planned.release === pkg.version, "the plan installs release " + planned.release + ", not the archive's version " + pkg.version);
  check(body.release === planned.release, "/api/health names release " + JSON.stringify(body.release) + ", the approved plan installs " + planned.release);

  const recordText = (await as(["cat", home("apps", "deckterm", "shared", "install.json")], { quiet: true })).out;
  let record: unknown = null;
  try {
    record = JSON.parse(recordText);
  } catch {
    // checked below
  }
  if (!validInstallRecord(record)) throw new Error("install.json is missing or not the record the installer writes");
  check(record.version === planned.release, "install.json records release " + record.version + ", the approved plan installs " + planned.release);
  check(record.port === planned.port, "install.json records port " + record.port + ", the approved plan uses " + planned.port);
  check(record.publishMode === "cloudflare-access", "install.json records publish mode " + record.publishMode + ", not way 1's cloudflare-access");
  check(record.backupInstalled === true, "install.json says the daily backup is not installed, though the answer kept it");

  // The settings the answers chose, read as the existing passes read them
  // (never printed).
  const settings = parseEnvFile((await as(["cat", home("apps", "deckterm", "shared", ".env")], { quiet: true })).out).values;
  const want = guideSettingsExpected({ origin: PUBLIC_ORIGIN, team: GUIDE_TEAM, aud, port: planned.port, home: me().home });
  for (const [name, value] of Object.entries(want.expected)) {
    check(settings[name] === value, "the settings file has " + name + "=" + JSON.stringify(settings[name] ?? null) + ", not the value the answers chose");
  }
  for (const name of want.absent) check(!(name in settings), "the settings file sets " + name + ", which no answer chose");

  const enabled = await as(["systemctl", "--user", "is-enabled", BACKUP_TIMER], { quiet: true });
  check(enabled.out.trim() === "enabled", BACKUP_TIMER + " is " + JSON.stringify(enabled.out.trim()) + ", not enabled, though the answer kept the daily backup");
  const waiting = await as(["systemctl", "--user", "is-active", BACKUP_TIMER], { quiet: true });
  check(waiting.out.trim() === "active", BACKUP_TIMER + " is " + JSON.stringify(waiting.out.trim()) + ", not active");
});

step("G11", async () => {
  check(command, "G05 kept no command to keep");
  const watched = [
    home("apps", "deckterm", "shared", ".env"),
    home("apps", "deckterm", "shared", "install.json"),
    home(".config", "systemd", "user", UNIT),
    home(".config", "systemd", "user", "deckterm-backup.service"),
    home(".config", "systemd", "user", BACKUP_TIMER),
  ];
  const fingerprint = async () =>
    (await as(["sha256sum", ...watched], { quiet: true })).out +
    (await as(["readlink", home("apps", "deckterm", "current")], { quiet: true })).out +
    (await unitProperty("MainPID"));
  const before = await fingerprint();
  // Exactly the line the guide printed, as the account would paste it into
  // its shell (its shape was checked in G05: no quotes, no shell characters).
  const r = await as(["bash", "-c", command], { cwd: me().home, label: "as " + me().name + ", the printed command exactly: " + command });
  keep("guide-6-printed-command.txt", r.out);
  check(r.code === 0, "the printed command exited " + r.code + " on the installed machine");
  check(r.stdout.trimStart().startsWith("Nothing to do"), "the printed command did not report nothing to do on the installed machine");
  check((await fingerprint()) === before, "the printed command changed the settings file, install.json, a unit, the current link or the running service");
  check((await unitProperty("ActiveState")) === "active", UNIT + " is no longer active after the printed command");
});

step("G12", async () => {
  const tokenCommand = printedTokenCommand(installOutput);
  // Through a pseudo-terminal (script), as a person runs it: --show prints
  // only to a terminal. The output holds the token, so it is never shown.
  const r = await as(["script", "-q", "-e", "-c", tokenCommand, "/dev/null"], { cwd: me().home, quiet: true });
  check(r.code === 0, "the printed token command exited " + r.code + " (its output is withheld: it may hold the token)");
  token = shownToken(r.out);
  check(token, "setup-token.ts --show printed no token line (its output is withheld)");
  const sources: Array<[string, string]> = [];
  sources.push(["the job log so far", readFileSync(join(LOG_DIR, "job.log"), "utf8")]);
  for (const name of readdirSync(LOG_DIR).filter((n) => n.endsWith(".txt")).sort()) {
    sources.push([name, readFileSync(join(LOG_DIR, name), "utf8")]);
  }
  const system = await run(["sudo", "-n", "journalctl", "--no-pager", "-o", "json", "--since", journalSince], { quiet: true, timeoutMs: 25_000 });
  check(system.code === 0, "journalctl failed (exit " + system.code + ")");
  sources.push(["the journal (every unit and account, since the job began)", journalMessages(system.stdout).join("\n")]);
  const own = await as(["journalctl", "--user", "--no-pager", "-o", "json"], { quiet: true, timeoutMs: 25_000 });
  sources.push(["the account's own journal (journalctl --user)", journalMessages(own.stdout).join("\n")]);
  say("looked for the token in: " + sources.map(([name, text]) => name + " (" + text.length + " characters)").join(", "));
  const leaks = sources.flatMap(([name, text]) => secretTraces(text, token!).map((trace) => name + " holds " + trace));
  check(leaks.length === 0, "the setup token leaked: " + leaks.join("; "));
});
