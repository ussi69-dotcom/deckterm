/**
 * Pure helpers and the step list of the fresh-install CI test (installer plan,
 * slice 10: docs/plans/2026-12-12-first-run-and-installer.md). The privileged
 * test itself is fresh-install.e2e.test.ts, started by run.sh on a throwaway
 * GitHub-hosted Ubuntu 24.04 machine only. Everything here is pure (no disk,
 * no network, no root), so steps.test.ts runs it in the ordinary unit run.
 *
 *   bun scripts/fresh-install-e2e/steps.ts --list   prints the steps and their time budgets
 */

/** The account the test creates: the guide's own example name. */
export const SERVICE_ACCOUNT = "deckterm";
/** The address people would open. Under .test, a name that can never resolve;
 *  it passes the installer's refusal of example values honestly. */
export const PUBLIC_ORIGIN = "https://deckterm.fresh-install.test";
/** A plain PATH, as a login shell of a new Ubuntu account has it. */
export const ACCOUNT_PATH = "/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin";
/** Where the test keeps its own scaffolding in the account's home (the mock
 *  edge's certificate and the preload). The installer never writes here. */
export const TEST_ONLY_FOLDER = ".deckterm-e2e-test-only";
/** The drop-in that carries the test-only preload. */
export const TEST_ONLY_DROP_IN = "deckterm.service.d/90-e2e-test-only.conf";
/** Seconds one attempt of the documented Bun command may take (installBunWithOneRetry). */
export const BUN_ATTEMPT_SECONDS = 55;
/** What timeout(1) waits after its TERM before it sends KILL. */
const BUN_KILL_AFTER_SECONDS = 5;
/** The step limit of 02, S02, R02 and G02: two attempts and the version check. */
export const BUN_STEP_LIMIT_SECONDS = 2 * (BUN_ATTEMPT_SECONDS + BUN_KILL_AFTER_SECONDS) + 10;

// ── The steps, in the plan's order, with their time budgets ─────────────

export type Phase = {
  id: string;
  /** The promise the step checks; the test is named after it. */
  title: string;
  /** How long it should take on a hosted runner. */
  expectedSeconds: number;
  /** The step's own timeout: past it the step fails with its name. */
  limitSeconds: number;
};

/** run.sh's own preflight and the probe of a fresh account's systemd. */
export const PREFLIGHT: Phase = {
  id: "00",
  title: "preflight: a fresh account's own systemd is reachable after loginctl enable-linger",
  expectedSeconds: 10,
  limitSeconds: 45,
};

export const PHASES: Phase[] = [
  { id: "01", title: "the service account is created", expectedSeconds: 2, limitSeconds: 20 },
  { id: "02", title: "Bun is installed with the documented command and the version of .bun-version", expectedSeconds: 10, limitSeconds: BUN_STEP_LIMIT_SECONDS },
  { id: "03", title: "the commit is unpacked from git archive into the account's home", expectedSeconds: 3, limitSeconds: 20 },
  { id: "04", title: "install.sh stops before changing anything and prints the root step", expectedSeconds: 5, limitSeconds: 45 },
  { id: "05", title: "the printed root step runs as root, from a root-only copy", expectedSeconds: 40, limitSeconds: 150 },
  { id: "06", title: "the account's own systemd is reachable after the root step", expectedSeconds: 3, limitSeconds: 30 },
  { id: "07", title: "install.sh installs and starts DeckTerm in cloudflare-access mode, and its daily backup timer runs a backup that leaves a checked archive", expectedSeconds: 85, limitSeconds: 210 },
  { id: "08", title: "the test-only preload is added through a drop-in and the service restarts with it", expectedSeconds: 10, limitSeconds: 45 },
  { id: "09", title: "systemd-analyze verify --user passes on the installed unit", expectedSeconds: 2, limitSeconds: 20 },
  { id: "10", title: "KillMode of the installed unit is process", expectedSeconds: 1, limitSeconds: 10 },
  { id: "11", title: "an unauthenticated request is refused with 401", expectedSeconds: 1, limitSeconds: 15 },
  { id: "12", title: "an authenticated terminal request before setup is refused with 403 bootstrap_required", expectedSeconds: 1, limitSeconds: 15 },
  { id: "13", title: "setup-token.ts --show, through a pseudo-terminal, gives a token that makes the signed-in person the owner", expectedSeconds: 3, limitSeconds: 30 },
  { id: "14", title: "a terminal opens and echoes over its WebSocket", expectedSeconds: 3, limitSeconds: 30 },
  { id: "15", title: "systemctl --user restart deckterm.service brings the service back", expectedSeconds: 8, limitSeconds: 45 },
  { id: "16", title: "after the restart the same terminal is listed and echoes again", expectedSeconds: 3, limitSeconds: 30 },
  { id: "17", title: "a second install.sh reports nothing to do", expectedSeconds: 3, limitSeconds: 30 },
  { id: "18", title: "install.sh on a host with state it did not record refuses and changes nothing", expectedSeconds: 3, limitSeconds: 30 },
  { id: "19", title: "an nginx configuration without a sign-in source refuses to start with the start-up check's message", expectedSeconds: 3, limitSeconds: 30 },
  { id: "20", title: "the job log, the installer's output and the journal do not contain the setup token", expectedSeconds: 3, limitSeconds: 30 },
  { id: "21", title: "install.sh --uninstall removes the service and leaves the state folder", expectedSeconds: 5, limitSeconds: 45 },
];

/** The job's own timeout (ci.yml, plan: 20 minutes). */
export const JOB_LIMIT_SECONDS = 20 * 60;
/** Check-out, Bun for the test runner and its packages, the upload on failure. */
export const JOB_OVERHEAD_SECONDS = 120;

export function phase(id: string): Phase {
  const found = PHASES.find((p) => p.id === id);
  if (!found) throw new Error("unknown step " + id);
  return found;
}

export function stepName(p: Phase): string {
  return p.id + " " + p.title;
}

export function listSteps(): string[] {
  const all = [PREFLIGHT, ...PHASES];
  const lines = all.map(
    (p) => p.id + "  " + String(p.expectedSeconds).padStart(3) + " s (limit " + String(p.limitSeconds).padStart(3) + " s)  " + p.title,
  );
  const expected = all.reduce((sum, p) => sum + p.expectedSeconds, 0);
  const limit = all.reduce((sum, p) => sum + p.limitSeconds, 0);
  lines.push(
    "total: about " + Math.ceil(expected / 60) + " min expected; at most " + Math.ceil(limit / 60) +
      " min of step limits, plus about " + JOB_OVERHEAD_SECONDS / 60 + " min of job set-up, inside the job's " + JOB_LIMIT_SECONDS / 60 + " min",
  );
  return lines;
}

// ── Running commands as the new account ──────────────────────────────────

export type Account = { name: string; uid: number; home: string };

const ACCOUNT_NAME = /^[a-z_][a-z0-9_-]{0,31}$/;
const SAFE_ENV_VALUE = /^[^\0\n\r]*$/;

/**
 * The argument list that runs `argv` as the account, through sudo, with a
 * clean environment. A brand-new account has no login session, so its own
 * systemd (systemctl --user, journalctl --user) is reached through the
 * runtime folder that lingering creates: XDG_RUNTIME_DIR=/run/user/<uid>,
 * where systemctl finds the bus. That variable is what a login over SSH would
 * set; nothing else is added.
 */
export function accountArgv(
  account: Account,
  argv: string[],
  opts: { cwd?: string; env?: Record<string, string> } = {},
): string[] {
  if (!ACCOUNT_NAME.test(account.name) || account.name === "root") throw new Error("not a service account name");
  if (!Number.isInteger(account.uid) || account.uid <= 0) throw new Error("the account's uid must be a positive integer");
  if (!account.home.startsWith("/")) throw new Error("the account's home must be an absolute path");
  if (argv.length === 0) throw new Error("no command");
  const env: Record<string, string> = {
    HOME: account.home,
    USER: account.name,
    LOGNAME: account.name,
    SHELL: "/bin/bash",
    LANG: "C.UTF-8",
    PATH: ACCOUNT_PATH,
    XDG_RUNTIME_DIR: "/run/user/" + account.uid,
    ...opts.env,
  };
  const pairs = Object.entries(env).map(([key, value]) => {
    if (!/^[A-Z_][A-Z0-9_]*$/.test(key) || !SAFE_ENV_VALUE.test(value)) throw new Error("unsafe environment entry " + key);
    return key + "=" + value;
  });
  const chdir = opts.cwd ? ["-C", opts.cwd] : [];
  return ["sudo", "-n", "-u", account.name, "--", "env", "-i", ...chdir, ...pairs, ...argv];
}

/** The guide's Bun command, for the version in .bun-version. */
export function documentedBunCommand(bunVersionFile: string): string {
  const version = bunVersionFile.trim();
  if (!/^[0-9]+\.[0-9]+\.[0-9]+$/.test(version)) throw new Error(".bun-version does not hold one version number");
  return 'curl -fsSL https://bun.com/install | bash -s "bun-v' + version + '"';
}

// The documented Bun command downloads Bun from the internet, and a download
// that hangs once (CI job fresh-install-restore, step R02, 16 Dec 2026: the
// test ran out of its 60 seconds and a re-run passed) is not what these
// tests prove. So steps 02, S02, R02 and G02 give it a second attempt. Each
// attempt runs under timeout(1), which stops the whole process group (the
// pipe's curl and bash too), so nothing of the first attempt is still writing
// when the second starts. A half-made ~/.bun needs no clean-up: the installer
// makes its folder with mkdir -p, downloads with curl --output (which
// overwrites), unpacks with unzip -o and moves the program over the old one.

/** One attempt: the documented command, unchanged, under timeout(1). */
export function bunAttemptArgv(command: string): string[] {
  return ["timeout", "--kill-after=" + BUN_KILL_AFTER_SECONDS, String(BUN_ATTEMPT_SECONDS), "bash", "-c", command];
}

/** The time the test's own runner allows one attempt: timeout(1) ends it first. */
export const BUN_ATTEMPT_RUNNER_MS = (BUN_ATTEMPT_SECONDS + BUN_KILL_AFTER_SECONDS + 2) * 1000;

/** Why an attempt failed, in words for the job log. */
export function bunAttemptFailure(r: { code: number | null; out: string }): string {
  const last = r.out.trim().split("\n").at(-1)?.trim() ?? "";
  const why =
    r.code === 124 || r.code === 137
      ? "it did not finish within " + BUN_ATTEMPT_SECONDS + " seconds and was stopped"
      : r.code === 0
        ? "it exited with 0 but ~/.bun/bin/bun is not there"
        : "it exited with " + r.code;
  return why + (last ? '; its last line: "' + last.slice(0, 200) + '"' : "");
}

/**
 * Runs the documented Bun command (attempt runs one argv as the account), and
 * once more when the first attempt fails or times out, saying so in the job
 * log. landed says whether ~/.bun/bin/bun is there: the command is a pipe, so
 * when its curl fails fast bash reads an empty script and the pipe exits 0
 * with nothing installed; such an attempt counts as failed too. Gives back
 * the last attempt's result.
 */
export async function installBunWithOneRetry(
  command: string,
  attempt: (argv: string[], timeoutMs: number) => Promise<{ code: number | null; out: string }>,
  landed: () => Promise<boolean>,
  say: (line: string) => void,
): Promise<{ code: number | null; out: string; attempts: number }> {
  const once = async () => {
    const r = await attempt(bunAttemptArgv(command), BUN_ATTEMPT_RUNNER_MS);
    return { ...r, ok: r.code === 0 && (await landed()) };
  };
  const first = await once();
  if (first.ok) return { code: first.code, out: first.out, attempts: 1 };
  say("the first attempt of the documented Bun command failed (" + bunAttemptFailure(first) + "); trying it once more");
  const second = await once();
  if (!second.ok) say("the second attempt failed too (" + bunAttemptFailure(second) + ")");
  return { code: second.code, out: second.out, attempts: 2 };
}

/** The installer's options for this test: the guide's command in
 *  cloudflare-access mode, with values made for the test. */
export function installerArgs(values: { origin: string; team: string; aud: string }): string[] {
  // --with-backup: step 07 also proves the daily backup timer and one backup run.
  return ["--public-origin", values.origin, "--cf-team", values.team, "--cf-aud", values.aud, "--with-backup"];
}

/** An audience tag made for one run: letters and digits, as Access prints it. */
export function testAudience(random: Uint8Array): string {
  if (random.length < 12) throw new Error("need at least 12 random bytes");
  return "freshinstall" + Array.from(random, (b) => b.toString(16).padStart(2, "0")).join("");
}

// ── Reading what the installer prints ─────────────────────────────────────

/** The refusal lines of an installer run ("  - ..." under its refused line). */
export function refusalLines(output: string): string[] {
  const lines = output.split("\n").map((line) => line.replace(/\r$/, ""));
  const at = lines.findIndex((line) => line.startsWith("DeckTerm installer: refused"));
  if (at < 0) return [];
  const out: string[] = [];
  for (const line of lines.slice(at + 1)) {
    if (!line.startsWith("  - ")) break;
    out.push(line.slice(4));
  }
  return out;
}

/** The one refusal a brand-new account reached without a login session gets
 *  before the root step: its own systemd is not running yet (lingering, which
 *  the root step turns on, starts it). Any other refusal fails the test. */
export const NO_USER_MANAGER_YET = /^the account's own systemd \(systemctl --user\) cannot be reached/;

const ROOT_STEP_LEAD = "Copy that one script to a place only root can write, read the copy there, then run the copy:";
const ROOT_COPY_LINE = /^sudo install -o root -g root -m 0700 (\/[A-Za-z0-9._\/-]+\/scripts\/install-root\.sh) \/root\/deckterm-install-root\.sh$/;
const ROOT_RUN_LINE = /^sudo bash \/root\/deckterm-install-root\.sh --user ([a-z_][a-z0-9_-]{0,31})$/;

/**
 * The two command lines the installer prints for a person (without
 * --isolation): copy the one root script to a place only root can write, then
 * run that copy. Each line must have exactly the expected shape, so the job
 * never runs anything else as root.
 */
export function printedRootStep(output: string): { lines: [string, string]; script: string; user: string } {
  const lines = output.split("\n").map((line) => line.replace(/\r$/, ""));
  const at = lines.findIndex((line) => line.trim() === ROOT_STEP_LEAD);
  if (at < 0) throw new Error("the installer printed no root step for a person (the line \"" + ROOT_STEP_LEAD + "\" is missing)");
  const copy = (lines[at + 1] ?? "").trim();
  const run = (lines[at + 2] ?? "").trim();
  const copyMatch = ROOT_COPY_LINE.exec(copy);
  const runMatch = ROOT_RUN_LINE.exec(run);
  if (!copyMatch) throw new Error("the first printed root-step line is not the expected copy into /root: " + JSON.stringify(copy));
  if (!runMatch) throw new Error("the second printed root-step line is not the expected run of the copy: " + JSON.stringify(run));
  return { lines: [copy, run], script: copyMatch[1]!, user: runMatch[1]! };
}

const TOKEN_LEAD = /in a terminal on this server:$/;
const TOKEN_COMMAND = /^cd ~\/apps\/deckterm\/current && env -i HOME="\$HOME" PATH="\$PATH" ~\/\.bun\/bin\/bun --env-file="\$HOME\/apps\/deckterm\/shared\/\.env" scripts\/setup-token\.ts --show$/;

/** The command the installer prints to show the setup token. */
export function printedTokenCommand(output: string): string {
  const lines = output.split("\n").map((line) => line.replace(/\r$/, ""));
  const at = lines.findIndex((line) => TOKEN_LEAD.test(line.trimEnd()));
  if (at < 0) throw new Error("the installer printed no command that shows the setup token");
  const command = (lines[at + 1] ?? "").trim();
  if (!TOKEN_COMMAND.test(command)) throw new Error("the printed token command has an unexpected shape: " + JSON.stringify(command));
  return command;
}

const ANSI = /\x1b\[[0-9;?]*[A-Za-z]|\x1b\][^\x07]*\x07|\x1b[()][A-Z0-9]/g;

export function stripAnsi(text: string): string {
  return text.replace(ANSI, "");
}

/**
 * The token from setup-token.ts --show output, or null. The caller never
 * prints the output: it holds the token.
 */
export function shownToken(output: string): string | null {
  const match = /^[ \t]*Token:[ \t]+([A-Za-z0-9_-]{16,})[ \t]*$/m.exec(stripAnsi(output).replace(/\r/g, ""));
  return match ? match[1]! : null;
}

// ── Looking for the token where it must not be ───────────────────────────

/**
 * Which traces of the secret a text holds: the whole value, or either half
 * (a value cut at a line end or a column still counts). Returns names, never
 * the value, so a failure message cannot print it.
 */
export function secretTraces(text: string, secret: string): string[] {
  if (secret.length < 16) throw new Error("the secret is too short to look for");
  const found: string[] = [];
  if (text.includes(secret)) found.push("the whole token");
  if (secret.length >= 32) {
    const half = Math.floor(secret.length / 2);
    if (text.includes(secret.slice(0, half))) found.push("the first half of the token");
    if (text.includes(secret.slice(half))) found.push("the second half of the token");
  }
  return found;
}

/** The text with every trace of the secret replaced, for diagnostics. */
export function redact(text: string, secret: string | null): string {
  if (!secret || secret.length < 16) return text;
  const half = Math.floor(secret.length / 2);
  let out = text.split(secret).join("[setup token]");
  if (secret.length >= 32) {
    out = out.split(secret.slice(0, half)).join("[setup token]").split(secret.slice(half)).join("[setup token]");
  }
  return out;
}

/**
 * The text of every entry of `journalctl -o json`. journald stores a message
 * with control characters (a terminal's colours, for example) as an array of
 * bytes instead of a string, so a scan of the raw JSON alone would miss
 * text inside such a message. A line that is not JSON is kept as it is: the
 * scan never drops anything.
 */
export function journalMessages(jsonLines: string): string[] {
  const out: string[] = [];
  for (const line of jsonLines.split("\n")) {
    if (!line.trim()) continue;
    let entry: unknown;
    try {
      entry = JSON.parse(line);
    } catch {
      out.push(line);
      continue;
    }
    if (!entry || typeof entry !== "object") {
      out.push(line);
      continue;
    }
    for (const value of Object.values(entry as Record<string, unknown>)) {
      if (typeof value === "string") out.push(value);
      else if (Array.isArray(value) && value.every((b) => Number.isInteger(b) && b >= 0 && b <= 255)) {
        out.push(new TextDecoder().decode(new Uint8Array(value as number[])));
      }
    }
  }
  return out;
}

// ── The test-only drop-in ─────────────────────────────────────────────────

const DROP_IN_VALUE = /^[A-Za-z0-9._:\/=-]+$/;

/**
 * TEST SCAFFOLDING: the drop-in the job writes after the install so the
 * service sends its one Cloudflare key fetch to the job's mock edge. It is
 * never part of the installer or a release. BUN_OPTIONS reaches the Bun that
 * "bun run start" starts, and --preload= must be one word: Bun (1.3.5 and
 * 1.4.5 alike) ignores the start command when the path follows after a space.
 */
export function testOnlyDropIn(values: { preloadPath: string; caCertPath: string; jwksFrom: string; jwksTo: string }): string {
  for (const [name, value] of Object.entries(values)) {
    if (!DROP_IN_VALUE.test(value)) throw new Error(name + " has a character a drop-in would read differently");
  }
  if (!values.preloadPath.startsWith("/") || !values.caCertPath.startsWith("/")) throw new Error("drop-in paths must be absolute");
  return [
    "# TEST SCAFFOLDING, written by the fresh-install CI job (scripts/fresh-install-e2e),",
    "# never by the installer or a release. It sends the Cloudflare Access key fetch",
    "# to the job's local mock edge and trusts that edge's one-run certificate.",
    "[Service]",
    "Environment=BUN_OPTIONS=--preload=" + values.preloadPath,
    "Environment=NODE_EXTRA_CA_CERTS=" + values.caCertPath,
    "Environment=DECKTERM_E2E_JWKS_FROM=" + values.jwksFrom,
    "Environment=DECKTERM_E2E_JWKS_TO=" + values.jwksTo,
    "",
  ].join("\n");
}

// ── Talking to a terminal ─────────────────────────────────────────────────

/** A command whose output differs from its typed text, so the echo of the
 *  typed line never counts as the answer. */
export function echoProbe(tag: string): { command: string; expected: string } {
  if (!/^[a-z0-9]{1,20}$/.test(tag)) throw new Error("tag must be lower-case letters and digits");
  return { command: "echo fresh-install-" + tag + "-$((6*7))", expected: "fresh-install-" + tag + "-42" };
}

/** The terminal text in one WebSocket frame: raw output is kept, JSON control
 *  frames (pong, exit, state) are dropped, output events are unwrapped. */
export function frameText(data: unknown): string {
  let text: string;
  if (typeof data === "string") text = data;
  else if (data instanceof ArrayBuffer) text = new TextDecoder().decode(data);
  else if (ArrayBuffer.isView(data)) text = new TextDecoder().decode(data as ArrayBufferView);
  else return "";
  if (text.trimStart().startsWith("{")) {
    try {
      const parsed = JSON.parse(text);
      if (parsed && typeof parsed.type === "string") {
        return parsed.type === "terminal_event" && parsed.kind === "output" ? String(parsed.data ?? "") : "";
      }
    } catch {
      // not JSON: raw output
    }
  }
  return text;
}

// ── The company sign-in pass (installer slice 15) ─────────────────────────
//
// A second CI job (fresh-install-signin) installs on its own clean machine
// with the installer's company sign-in profile (--entra-*), against a
// stand-in for Microsoft Entra ID that runs inside the test process: the
// in-process test issuer of backend/oidc-test-issuer.ts, the same one
// scripts/oidc-dev-issuer.ts puts behind a port, here pretending to live at
// https://login.microsoftonline.com. The service reaches it through a
// test-only preload (entra-redirect-preload.ts) that sends exactly that
// address to 127.0.0.1; the test itself plays the browser.

/** Where Entra lives; the stand-in pretends to be it. */
export const ENTRA_ORIGIN = "https://login.microsoftonline.com";
/** The key and certificate folder of the install guide (8.3). */
export const SIGN_IN_FILES_FOLDER = ".config/deckterm";
export const SIGN_IN_KEY_FILE = "deckterm-oidc-key.pem";
export const SIGN_IN_CERT_FILE = "deckterm-oidc-cert.pem";
/** The drop-in that carries the sign-in pass's test-only preload. */
export const SIGNIN_TEST_ONLY_DROP_IN = "deckterm.service.d/90-e2e-signin-test-only.conf";

/** The sign-in pass's own steps (its job runs PREFLIGHT first, from run.sh). */
export const SIGNIN_PHASES: Phase[] = [
  { id: "S01", title: "the service account is created", expectedSeconds: 2, limitSeconds: 20 },
  { id: "S02", title: "Bun is installed with the documented command and the version of .bun-version", expectedSeconds: 10, limitSeconds: BUN_STEP_LIMIT_SECONDS },
  { id: "S03", title: "the commit is unpacked from git archive into the account's home", expectedSeconds: 3, limitSeconds: 20 },
  { id: "S04", title: "the sign-in key and certificate are made as the account with the guide's openssl command", expectedSeconds: 3, limitSeconds: 30 },
  { id: "S05", title: "install.sh with company sign-in stops before changing anything and prints the root step", expectedSeconds: 5, limitSeconds: 45 },
  { id: "S06", title: "the printed root step runs as root, from a root-only copy", expectedSeconds: 40, limitSeconds: 150 },
  { id: "S07", title: "the account's own systemd is reachable after the root step", expectedSeconds: 3, limitSeconds: 30 },
  { id: "S08", title: "an install with a missing key file refuses with the installer's message and changes nothing", expectedSeconds: 3, limitSeconds: 30 },
  { id: "S09", title: "an install with a key file of another owner, or readable by its group, refuses and changes nothing", expectedSeconds: 6, limitSeconds: 45 },
  { id: "S10", title: "install.sh installs and starts DeckTerm with company sign-in on", expectedSeconds: 70, limitSeconds: 180 },
  { id: "S11", title: "the settings file switches company sign-in on, and no key material is in it, in install.json or in the installer's output", expectedSeconds: 2, limitSeconds: 15 },
  { id: "S12", title: "/api/health gives a caller without a session only the short answer", expectedSeconds: 1, limitSeconds: 15 },
  { id: "S13", title: "without a session an API request is 401 and a page is sent to /auth/login", expectedSeconds: 1, limitSeconds: 15 },
  { id: "S14", title: "the test-only preload that sends Entra's address to the stand-in is added through a drop-in and the service restarts with it", expectedSeconds: 10, limitSeconds: 45 },
  { id: "S15", title: "/auth/login sends the browser to the configured issuer", expectedSeconds: 2, limitSeconds: 20 },
  { id: "S16", title: "the first person signs in at the stand-in issuer and comes back with a session that waits for setup", expectedSeconds: 3, limitSeconds: 30 },
  { id: "S17", title: "the setup token from setup-token.ts --show makes the signed-in person the owner", expectedSeconds: 3, limitSeconds: 30 },
  { id: "S18", title: "a terminal opens and echoes over its WebSocket with the owner's session", expectedSeconds: 3, limitSeconds: 30 },
  { id: "S19", title: "a second install.sh with the same options reports nothing to do", expectedSeconds: 3, limitSeconds: 30 },
  { id: "S20", title: "the job log, the installer's output and the journal hold neither the setup token nor the private key", expectedSeconds: 3, limitSeconds: 30 },
  { id: "S21", title: "install.sh --uninstall removes the service and keeps the state folder, the settings file and the key files", expectedSeconds: 5, limitSeconds: 45 },
];

export function signinPhase(id: string): Phase {
  const found = SIGNIN_PHASES.find((p) => p.id === id);
  if (!found) throw new Error("unknown sign-in step " + id);
  return found;
}

export function listSigninSteps(): string[] {
  const all = [PREFLIGHT, ...SIGNIN_PHASES];
  const lines = all.map(
    (p) => p.id.padEnd(3) + " " + String(p.expectedSeconds).padStart(3) + " s (limit " + String(p.limitSeconds).padStart(3) + " s)  " + p.title,
  );
  const expected = all.reduce((sum, p) => sum + p.expectedSeconds, 0);
  const limit = all.reduce((sum, p) => sum + p.limitSeconds, 0);
  lines.push(
    "company sign-in pass (job fresh-install-signin): about " + Math.ceil(expected / 60) + " min expected; at most " + Math.ceil(limit / 60) +
      " min of step limits, plus about " + JOB_OVERHEAD_SECONDS / 60 + " min of job set-up, inside the job's " + JOB_LIMIT_SECONDS / 60 + " min",
  );
  return lines;
}

/** The guide's commands (install guide 8.3) that make the key and the
 *  certificate, run as the service account in its home folder. */
export function signInKeyCommands(): string {
  return [
    "install -d -m 0700 ~/" + SIGN_IN_FILES_FOLDER,
    "cd ~/" + SIGN_IN_FILES_FOLDER,
    'openssl req -x509 -newkey rsa:3072 -noenc -days 365 -subj "/CN=DeckTerm sign-in" -keyout ' + SIGN_IN_KEY_FILE + " -out " + SIGN_IN_CERT_FILE,
    "chmod 600 " + SIGN_IN_KEY_FILE,
    "chmod 644 " + SIGN_IN_CERT_FILE,
  ].join(" && ");
}

/** The installer's options for the sign-in pass: the guide's company sign-in
 *  command (install guide 8.0), with values made for the test. */
export function signinInstallerArgs(values: { origin: string; tenant: string; client: string; keyFile: string; certFile: string }): string[] {
  return [
    "--public-origin", values.origin,
    "--entra-tenant", values.tenant,
    "--entra-client-id", values.client,
    "--entra-key-file", values.keyFile,
    "--entra-cert-file", values.certFile,
  ];
}

/**
 * TEST SCAFFOLDING: the drop-in the sign-in job writes after the install, so
 * the service's requests to Entra's address reach the stand-in on 127.0.0.1.
 * Never part of the installer or a release.
 */
export function signinTestOnlyDropIn(values: { preloadPath: string; standIn: string }): string {
  if (!DROP_IN_VALUE.test(values.preloadPath) || !values.preloadPath.startsWith("/")) throw new Error("preloadPath must be an absolute path a drop-in reads as it is");
  if (!/^http:\/\/127\.0\.0\.1:[0-9]{1,5}$/.test(values.standIn)) throw new Error("the stand-in must be http://127.0.0.1:<port>");
  return [
    "# TEST SCAFFOLDING, written by the fresh-install-signin CI job (scripts/fresh-install-e2e),",
    "# never by the installer or a release. It sends DeckTerm's requests to Microsoft",
    "# Entra ID's address to the job's local stand-in issuer.",
    "[Service]",
    "Environment=BUN_OPTIONS=--preload=" + values.preloadPath,
    "Environment=DECKTERM_E2E_ENTRA_TO=" + values.standIn,
    "",
  ].join("\n");
}

/** Where a browser goes for an address on Entra: the stand-in's own port. */
export function viaStandIn(url: string, standIn: string): string {
  if (!url.startsWith(ENTRA_ORIGIN + "/")) throw new Error("not an address on " + ENTRA_ORIGIN);
  return standIn + url.slice(ENTRA_ORIGIN.length);
}

/** An address on the public origin, sent to the service's own port instead
 *  (the test has no reverse proxy). */
export function viaService(url: string, publicOrigin: string, base: string): string {
  if (url !== publicOrigin && !url.startsWith(publicOrigin + "/")) throw new Error("not an address on " + publicOrigin);
  return base + url.slice(publicOrigin.length);
}

/** Applies Set-Cookie headers to a cookie jar as a browser would: a value
 *  sets the cookie, an empty value or Max-Age=0 removes it. Attributes are
 *  not kept: the test sends every cookie to the one service. */
export function applySetCookies(jar: Map<string, string>, setCookies: string[]): void {
  for (const header of setCookies) {
    const [pair = "", ...attributes] = header.split(";");
    const eq = pair.indexOf("=");
    if (eq <= 0) continue;
    const name = pair.slice(0, eq).trim();
    const value = pair.slice(eq + 1).trim();
    const expired = attributes.some((a) => /^\s*max-age\s*=\s*0\s*$/i.test(a));
    if (!value || expired) jar.delete(name);
    else jar.set(name, value);
  }
}

export function cookieHeader(jar: Map<string, string>): string {
  return [...jar].map(([name, value]) => name + "=" + value).join("; ");
}

/** The private key's body lines (between its header and footer), to look
 *  for where the key must not be. Returns lines, never prints them. */
export function keyBodyLines(pem: string): string[] {
  return pem
    .split("\n")
    .map((line) => line.trim())
    .filter((line) => /^[A-Za-z0-9+/=]{40,}$/.test(line));
}

// ── The restore pass (restore R2) ──────────────────────────────────────────
//
// A third CI job (fresh-install-restore) proves that a backup restores on a
// clean machine (docs/install-dedicated-server.md, "Restore on a new
// machine"). It installs with the company sign-in profile and the daily
// backup, makes state worth restoring, takes a backup, loses the machine
// (uninstall, then the deploy folder, the state folder and the key folder
// moved out of the account's reach), installs the same release again as on a
// new machine and restores with the guide's commands. It runs on its own
// machine because two installs do not fit the 20 minutes of the first two
// jobs' budget; it reuses their stand-in issuer and their helpers.

/** The restore job's own timeout (ci.yml): two installs and a restore. */
export const RESTORE_JOB_LIMIT_SECONDS = 25 * 60;
/** Where the guide puts a backup set brought to the new machine:
 *  ~/deckterm-restore/backups/. A folder of its own, outside the state folder. */
export const RESTORE_FOLDER = "deckterm-restore";

export const RESTORE_PHASES: Phase[] = [
  { id: "R01", title: "the service account is created", expectedSeconds: 2, limitSeconds: 20 },
  { id: "R02", title: "Bun is installed with the documented command and the version of .bun-version", expectedSeconds: 10, limitSeconds: BUN_STEP_LIMIT_SECONDS },
  { id: "R03", title: "the commit is unpacked from git archive into the account's home", expectedSeconds: 3, limitSeconds: 20 },
  { id: "R04", title: "the sign-in key and certificate are made with the guide's openssl command, and the stand-in issuer starts", expectedSeconds: 3, limitSeconds: 30 },
  { id: "R05", title: "install.sh prints the root step, the root step runs as root, and the account's own systemd answers", expectedSeconds: 50, limitSeconds: 180 },
  { id: "R06", title: "install.sh with company sign-in and the daily backup installs and starts DeckTerm, with the test-only preload", expectedSeconds: 80, limitSeconds: 200 },
  { id: "R07", title: "the first person signs in, becomes the owner with the setup token and types in a terminal", expectedSeconds: 8, limitSeconds: 45 },
  { id: "R08", title: "state worth restoring: a trusted team declared, a second person, a folder grant, one setting and their audit rows", expectedSeconds: 12, limitSeconds: 60 },
  { id: "R09", title: "the daily backup's service makes a backup that the restore tool verifies, and the set is copied off the machine", expectedSeconds: 10, limitSeconds: 60 },
  { id: "R10", title: "the machine is lost: install.sh --uninstall, then the deploy folder, the state folder and the key folder are moved out of reach", expectedSeconds: 8, limitSeconds: 45 },
  { id: "R11", title: "as on a new machine: the key brought back, install.sh with the same options runs a fresh DeckTerm that nobody owns yet", expectedSeconds: 80, limitSeconds: 200 },
  { id: "R12", title: "the restore command refuses a damaged set and a running DeckTerm, and changes nothing", expectedSeconds: 6, limitSeconds: 45 },
  { id: "R13", title: "the guide's restore: stop DeckTerm, restore-state.ts new-machine, start; the state folder keeps its mode and owner", expectedSeconds: 12, limitSeconds: 60 },
  { id: "R14", title: "the old browser session is refused; the owner signs in again and finds both people, their roles, the grant, the setting and the audit rows", expectedSeconds: 6, limitSeconds: 45 },
  { id: "R15", title: "the owner opens a terminal on the restored server and it echoes", expectedSeconds: 3, limitSeconds: 30 },
  { id: "R16", title: "the job log, the kept outputs and the journal hold neither setup token nor the private key", expectedSeconds: 3, limitSeconds: 30 },
];

export function restorePhase(id: string): Phase {
  const found = RESTORE_PHASES.find((p) => p.id === id);
  if (!found) throw new Error("unknown restore step " + id);
  return found;
}

export function listRestoreSteps(): string[] {
  const all = [PREFLIGHT, ...RESTORE_PHASES];
  const lines = all.map(
    (p) => p.id.padEnd(3) + " " + String(p.expectedSeconds).padStart(3) + " s (limit " + String(p.limitSeconds).padStart(3) + " s)  " + p.title,
  );
  const expected = all.reduce((sum, p) => sum + p.expectedSeconds, 0);
  const limit = all.reduce((sum, p) => sum + p.limitSeconds, 0);
  lines.push(
    "restore pass (job fresh-install-restore): about " + Math.ceil(expected / 60) + " min expected; at most " + Math.ceil(limit / 60) +
      " min of step limits, plus about " + JOB_OVERHEAD_SECONDS / 60 + " min of job set-up, inside the job's " + RESTORE_JOB_LIMIT_SECONDS / 60 + " min",
  );
  return lines;
}

/**
 * The guide's restore command (install guide, "Restore on a new machine"),
 * as the account runs it from ~/apps/deckterm/current. The settings file
 * gives it the state folder; the job's own runner already starts every
 * command with a clean environment (env -i), as the guide's line does.
 */
export function restoreCommand(home: string, manifest: string): string[] {
  if (!home.startsWith("/") || !manifest.startsWith(home + "/" + RESTORE_FOLDER + "/backups/") || !manifest.endsWith(".manifest.json")) {
    throw new Error("the manifest must lie in ~/" + RESTORE_FOLDER + "/backups/, as the guide says");
  }
  return [home + "/.bun/bin/bun", "--env-file=" + home + "/apps/deckterm/shared/.env", "scripts/restore-state.ts", "new-machine", manifest];
}

/** The line of the guide that restore-state.ts new-machine is run with. */
export const GUIDE_RESTORE_LINE =
  'env -i HOME="$HOME" PATH="$PATH" ~/.bun/bin/bun --env-file="$HOME/apps/deckterm/shared/.env" scripts/restore-state.ts new-machine ~/' +
  RESTORE_FOLDER + "/backups/deckterm-<time>.manifest.json";

/** What a successful restore prints first, and the number of sign-ins it ended. */
export function restoredLines(output: string): { backupId: string; sessionsEnded: number; kept: string } | null {
  const text = stripAnsi(output).replace(/\r/g, "");
  const restored = /^Restored backup (\d{8}T\d{6}Z) into \/\S+\.$/m.exec(text);
  const ended = /^Ended (\d+) company sign-in session\(s\)/m.exec(text);
  const kept = /^The fresh install's state folder was kept as (\/\S+);/m.exec(text);
  if (!restored || !ended || !kept) return null;
  return { backupId: restored[1]!, sessionsEnded: Number(ended[1]), kept: kept[1]! };
}

// ── The guided pass (bash scripts/install.sh --guide) ─────────────────────
//
// A fourth CI job (fresh-install-guide) installs through the guide on its own
// clean machine: bash scripts/install.sh --guide, with the answers piped on
// standard input as a person would type them, one line per question. A first
// run stops at the root step and writes nothing; the root step runs exactly as
// the guide printed it; a run answered "n" at the last question writes
// nothing; the two other ways in are answered up to that "n" too; a run
// answered "y" installs, and the job checks that the installed DeckTerm is the
// one the answers and the approved plan describe. It reuses the steps of the
// first pass for the account, Bun and the archive.

/** The guided job's own timeout (ci.yml). */
export const GUIDE_JOB_LIMIT_SECONDS = 20 * 60;
/** The Cloudflare Zero Trust team name the guided pass types: made up, it
 *  passes the installer's refusal of example values honestly. */
export const GUIDE_TEAM = "fresh-install-guide";

export const GUIDE_PHASES: Phase[] = [
  { id: "G01", title: "the service account is created", expectedSeconds: 2, limitSeconds: 20 },
  { id: "G02", title: "Bun is installed with the documented command and the version of .bun-version", expectedSeconds: 10, limitSeconds: BUN_STEP_LIMIT_SECONDS },
  { id: "G03", title: "the commit is unpacked from git archive into the account's home", expectedSeconds: 3, limitSeconds: 20 },
  { id: "G04", title: "reached through sudo before any login the guide stops before its first question, names the one command that starts the account's own systemd and writes nothing; then that systemd starts as a login starts it, and lingering is still off", expectedSeconds: 8, limitSeconds: 60 },
  { id: "G05", title: "the guide, with way 1's answers piped in, stops at the root step and prints the command to keep and the root step; nothing is written in the home and no unit exists", expectedSeconds: 10, limitSeconds: 60 },
  { id: "G06", title: "the root-step lines the guide printed run as root, from a root-only copy, and lingering is on", expectedSeconds: 40, limitSeconds: 150 },
  { id: "G07", title: "the guide with the same answers and n at \"Install now?\" installs nothing: nothing is written in the home and no unit exists", expectedSeconds: 10, limitSeconds: 60 },
  { id: "G08", title: "the other two ways (one person through a tunnel, a company with Entra ID) answered up to an n write nothing in the home", expectedSeconds: 20, limitSeconds: 90 },
  { id: "G09", title: "the guide with the same answers and y installs and starts DeckTerm, carrying out exactly the plan it showed", expectedSeconds: 85, limitSeconds: 210 },
  { id: "G10", title: "the service is active, /api/health on the chosen port names the archive's version, and the settings, the port and the daily backup are the ones the answers chose", expectedSeconds: 5, limitSeconds: 40 },
  { id: "G11", title: "the command the guide printed to keep, run exactly as printed, says Nothing to do and changes nothing", expectedSeconds: 3, limitSeconds: 30 },
  { id: "G12", title: "setup-token.ts --show gives a token, and the job log, the guide's output and the journal do not contain it", expectedSeconds: 5, limitSeconds: 45 },
];

export function guidePhase(id: string): Phase {
  const found = GUIDE_PHASES.find((p) => p.id === id);
  if (!found) throw new Error("unknown guided step " + id);
  return found;
}

export function listGuideSteps(): string[] {
  const all = [PREFLIGHT, ...GUIDE_PHASES];
  const lines = all.map(
    (p) => p.id.padEnd(3) + " " + String(p.expectedSeconds).padStart(3) + " s (limit " + String(p.limitSeconds).padStart(3) + " s)  " + p.title,
  );
  const expected = all.reduce((sum, p) => sum + p.expectedSeconds, 0);
  const limit = all.reduce((sum, p) => sum + p.limitSeconds, 0);
  lines.push(
    "guided pass (job fresh-install-guide): about " + Math.ceil(expected / 60) + " min expected; at most " + Math.ceil(limit / 60) +
      " min of step limits, plus about " + JOB_OVERHEAD_SECONDS / 60 + " min of job set-up, inside the job's " + GUIDE_JOB_LIMIT_SECONDS / 60 + " min",
  );
  return lines;
}

// What the guide writes. These sentences are not exported by scripts/install.ts;
// steps.test.ts checks that each one is there word for word, so a changed
// sentence fails the unit run instead of the CI machine.

/** The line before the command to keep. */
export const GUIDE_COMMAND_INTRO =
  'The same install as one command: keep it, or run it on another server without the questions (once it has installed here, running it again on this server says "Nothing to do"):';
/** The last question (standard error, like every question). */
export const GUIDE_INSTALL_NOW = "Install now? [y/N]: ";
/** The last line after an "n" at the last question. */
export const GUIDE_NOTHING_INSTALLED = "Nothing was installed. To install later, run the command above.";
/** The line after a "y". */
export const GUIDE_INSTALLING = "Installing: the installer looks at the machine again and carries out its plan, exactly as the command above does.";
/** How a question asked again starts. */
export const GUIDE_NOT_ACCEPTED = "Not accepted:";
/** The plan's first line when the root step has to run first. */
export const PLAN_NOT_READY = "DeckTerm installer: the machine is not ready yet, nothing was changed.";
/** The first line after a finished install without company sign-in. */
export const INSTALLED_AND_RUNNING = "DeckTerm is installed and running";

export type GuideWay = "access" | "tunnel" | "entra";

/** One way through the guide: what the pass types, what the guide asks, and
 *  the options the answers must make. */
export type GuideCase = {
  way: GuideWay;
  /** One line per question, in the guide's order; "" is Enter (the value in brackets). */
  answers: string[];
  /** The last line of each question, as scripts/install.ts writes it, in order. */
  prompts: string[];
  /** The options of the command the guide must print for these answers. */
  args: string[];
};

const KEY_PROMPT = "Key file [~/" + SIGN_IN_FILES_FOLDER + "/" + SIGN_IN_KEY_FILE + "]: ";
const CERT_PROMPT = "Certificate file [~/" + SIGN_IN_FILES_FOLDER + "/" + SIGN_IN_CERT_FILE + "]: ";

/**
 * The answers of each way, Enter wherever the guide has a default. Only what
 * has no default is typed: the address, and the values the way needs
 * (Cloudflare's team name and audience tag; Entra's tenant and client ID).
 * Way 1 also takes the default at the first question (Enter is 1) and leaves
 * the owner e-mail out, so the first owner needs the setup token, which the
 * pass then looks for where it must not be.
 */
export function guideCase(
  way: GuideWay,
  v: { origin: string; team: string; aud: string; tenant: string; client: string; home: string },
): GuideCase {
  const values = [v.origin, v.team, v.aud, v.tenant, v.client];
  if (values.some((value) => !value || /[\s\x00-\x1f]/.test(value))) throw new Error("an answer must be one word on one line");
  if (!v.home.startsWith("/")) throw new Error("the home folder must be an absolute path");
  const access = [v.origin, v.team, v.aud];
  if (way === "access") {
    return {
      way,
      answers: ["", ...access, "", "", "", ""],
      prompts: ["Answer [1]: ", "Address: ", "Team name: ", "AUD tag: ", "Owner e-mail [none]: ", "Per-user isolation? [y/N]: ", "Daily backup? [Y/n]: ", "Keep these? [Y/n]: "],
      args: ["--public-origin", v.origin, "--cf-team", v.team, "--cf-aud", v.aud, "--with-backup"],
    };
  }
  if (way === "tunnel") {
    return {
      way,
      answers: ["2", v.origin, "", ""],
      prompts: ["Answer [1]: ", "Address: ", "Daily backup? [Y/n]: ", "Keep these? [Y/n]: "],
      args: ["--public-origin", v.origin, "--publish-mode", "cloudflare-tunnel", "--single-tenant", "--with-backup"],
    };
  }
  const folder = v.home + "/" + SIGN_IN_FILES_FOLDER;
  return {
    way,
    answers: ["3", v.origin, v.tenant, v.client, "", "", "", "", ""],
    prompts: ["Answer [1]: ", "Address: ", "Tenant ID: ", "Client ID: ", KEY_PROMPT, CERT_PROMPT, "Per-user isolation? [y/N]: ", "Daily backup? [Y/n]: ", "Keep these? [Y/n]: "],
    args: [
      "--public-origin", v.origin,
      "--entra-tenant", v.tenant,
      "--entra-client-id", v.client,
      "--entra-key-file", folder + "/" + SIGN_IN_KEY_FILE,
      "--entra-cert-file", folder + "/" + SIGN_IN_CERT_FILE,
      "--with-backup",
    ],
  };
}

/** What is piped into the guide: one line per answer, then the answer to
 *  "Install now?" when the run gets that far. */
export function guideInput(answers: string[], last?: "y" | "n"): string {
  const all = last ? [...answers, last] : answers;
  if (all.some((a) => /[\r\n]/.test(a))) throw new Error("an answer must not hold a line break");
  return all.map((a) => a + "\n").join("");
}

/**
 * What is wrong with the questions a guided run asked (its standard error,
 * where every question goes): each expected question in order, the last one
 * when given, no answer refused, and nothing asked after that. An empty list
 * means every piped answer was taken at its question. After a "y" the
 * installer's own commands (the release driver, systemctl) write to the same
 * standard error, so othersFollow skips the check of what comes after the
 * last question; the caller then looks for a second question itself.
 */
export function questionProblems(stderr: string, c: GuideCase, last: string | null, othersFollow = false): string[] {
  const text = stderr.replace(/\r/g, "");
  const problems: string[] = [];
  let at = 0;
  for (const prompt of last ? [...c.prompts, last] : c.prompts) {
    const found = text.indexOf(prompt, at);
    if (found < 0) {
      problems.push("the guide did not ask " + JSON.stringify(prompt) + (at > 0 ? " after the question before it" : ""));
      return problems;
    }
    at = found + prompt.length;
  }
  const refused = text.slice(0, at).split("\n").find((line) => line.includes(GUIDE_NOT_ACCEPTED));
  if (refused !== undefined) problems.push("the guide did not accept an answer: " + JSON.stringify(refused.trim()));
  const rest = text.slice(at).trim();
  if (rest && !othersFollow) problems.push("the guide asked more than the pass answered: " + JSON.stringify(rest.slice(-300)));
  return problems;
}

/** The line after the first line that is exactly `lead` (trimmed), or null. */
export function lineAfter(output: string, lead: string): string | null {
  const lines = output.split("\n").map((line) => line.replace(/\r$/, ""));
  const at = lines.findIndex((line) => line.trim() === lead.trim());
  return at < 0 || at + 1 >= lines.length ? null : lines[at + 1]!.trim();
}

const GUIDE_COMMAND_LINE = /^cd (\/[A-Za-z0-9._\/-]+) && bash scripts\/install\.sh((?: [A-Za-z0-9._:\/@,=+-]+)*)$/;

/**
 * The command the guide prints to keep: "cd <folder> && bash scripts/install.sh
 * <options>". Only words without quotes or shell characters are accepted, so
 * running the line as the account (step G11) runs exactly that command.
 */
export function guideCommand(output: string): { line: string; folder: string; args: string[] } {
  const line = lineAfter(output, GUIDE_COMMAND_INTRO);
  if (line === null) throw new Error("the guide printed no command to keep (the line \"" + GUIDE_COMMAND_INTRO + "\" is missing)");
  const match = GUIDE_COMMAND_LINE.exec(line);
  if (!match) throw new Error("the command the guide printed to keep has an unexpected shape: " + JSON.stringify(line));
  return { line, folder: match[1]!, args: match[2]!.trim() ? match[2]!.trim().split(" ") : [] };
}

const PLAN_HEADER = /^DeckTerm installer \(install\) for [a-z_][a-z0-9_-]{0,31}, in this order:$/;

/** The steps of the plan the guide showed ("  1. ..." under its header). */
export function plannedSteps(output: string): string[] {
  const lines = output.split("\n").map((line) => line.replace(/\r$/, ""));
  const at = lines.findIndex((line) => PLAN_HEADER.test(line));
  if (at < 0) return [];
  const out: string[] = [];
  for (const line of lines.slice(at + 1)) {
    const match = /^ {2}(\d+)\. (.+)$/.exec(line);
    if (!match || Number(match[1]) !== out.length + 1) break;
    out.push(match[2]!);
  }
  return out;
}

/** The steps the installer carried out ("[1] ...", "[2] ...", in order; other
 *  lines, such as the release driver's, are skipped). */
export function carriedOutSteps(output: string): string[] {
  const out: string[] = [];
  for (const line of output.split("\n").map((l) => l.replace(/\r$/, ""))) {
    const match = /^\[(\d+)\] (.+)$/.exec(line);
    if (match && Number(match[1]) === out.length + 1) out.push(match[2]!);
  }
  return out;
}

/** The release and the ports in the plan's release-driver step. */
export function plannedRelease(steps: string[]): { release: string; trialPort: number; port: number } | null {
  for (const step of steps) {
    const match = /^Install release (\S+) with the release driver \(--first-install\): trial on port (\d+), then start deckterm\.service on port (\d+)$/.exec(step);
    if (match) return { release: match[1]!, trialPort: Number(match[2]), port: Number(match[3]) };
  }
  return null;
}

/** The settings the access answers must leave in the settings file, and the
 *  names that must not be in it (no owner e-mail, no company sign-in, no
 *  development or test switch, no isolation). */
export function guideSettingsExpected(v: { origin: string; team: string; aud: string; port: number; home: string }): {
  expected: Record<string, string>;
  absent: string[];
} {
  return {
    expected: {
      DECKTERM_PUBLISH_MODE: "cloudflare-access",
      HOST: "127.0.0.1",
      PORT: String(v.port),
      CF_ACCESS_REQUIRED: "1",
      CF_ACCESS_TEAM_NAME: v.team,
      CF_ACCESS_AUD: v.aud,
      TRUSTED_ORIGINS: v.origin,
      DECKTERM_STATE_DIR: v.home + "/.deckterm",
      ALLOWED_FILE_ROOTS: v.home,
      TMUX_BACKEND: "1",
    },
    absent: ["DECKTERM_BOOTSTRAP_ADMIN_EMAIL", "DECKTERM_OIDC_REQUIRED", "DECKTERM_RUNTIME_ENV", "DECKTERM_LEGACY_NO_BOOTSTRAP", "DECKTERM_OS_ISOLATION"],
  };
}

/** The format of one line of the home listing (find -printf): type, mode,
 *  owner, size, modification time, path. */
export const LISTING_FORMAT = "%y %m %U %s %T@ %p\\n";

/**
 * The differences between two listings of the home folder: every path added,
 * removed or changed (type, mode, owner, size or time). Names paths only.
 */
export function listingDifferences(before: string, after: string): string[] {
  const read = (text: string) => {
    const map = new Map<string, string>();
    for (const line of text.split("\n")) {
      if (!line.trim()) continue;
      const parts = line.split(" ");
      map.set(parts.slice(5).join(" "), parts.slice(0, 5).join(" "));
    }
    return map;
  };
  const a = read(before);
  const b = read(after);
  const out: string[] = [];
  for (const [path, info] of b) {
    if (!a.has(path)) out.push("added " + path);
    else if (a.get(path) !== info) out.push("changed " + path);
  }
  for (const path of a.keys()) if (!b.has(path)) out.push("removed " + path);
  return out;
}

// ── The company install with per-user isolation (job fresh-install-isolation) ──
//
// A fifth CI job installs on its own clean machine exactly the combination a
// company runs: company sign-in with Microsoft Entra ID (install guide 8.0)
// AND per-user isolation (section 7), where every person's shells and files
// run under that person's own Unix account through the root helper. It walks
// the guide from the first command to a colleague's terminal: install.sh with
// --entra-* and --isolation stops at the root step; the root step runs from a
// root-owned copy of the release, as the installer prints it; install.sh
// again; the first owner; isolation switched on with the command the installer's last line
// names; two colleagues with their own Unix accounts, linked through the
// Users panel's routes; their terminals under their own accounts; three
// crossings of the wall that must be refused; a restart; the Setup doctor.
// The stand-in for Entra is the sign-in pass's (signin-flow.ts).
//
// Round 2 (the first upgrade of the company's server): U18 to U23 build a
// stand-in next release whose root helper differs by one comment line,
// upgrade to it with the guide's command for a server without internet
// access, read what the server and the installer say, run the root step again
// from a root-owned copy of the new release, and roll back. A later round
// appends its steps after U23 and before U99, which stays the last step, so
// no step is renumbered or reordered.
//
// Limits (round 2): the steps U01 to U17 ran in 0.2 to 7.1 s each in round 1
// (CI job of round 1, 31.6 s of test time). Each limit is at least five times
// that, never under 20 s, with more room where a step downloads (Bun, the
// release's packages) or may install packages (the root step).

/** The isolation job's own timeout (ci.yml). */
export const ISOLATION_JOB_LIMIT_SECONDS = 25 * 60;
/** The closing step: it stays last whatever a later round appends. */
export const ISOLATION_CLOSING_STEP = "U99";

export const ISOLATION_PHASES: Phase[] = [
  { id: "U01", title: "the service account is created", expectedSeconds: 1, limitSeconds: 20 },
  { id: "U02", title: "Bun is installed with the documented command and the version of .bun-version", expectedSeconds: 2, limitSeconds: 30 },
  { id: "U03", title: "the commit is unpacked from git archive into the account's home", expectedSeconds: 1, limitSeconds: 20 },
  { id: "U04", title: "the sign-in key and certificate are made with the guide's openssl command, and the stand-in issuer starts", expectedSeconds: 1, limitSeconds: 20 },
  { id: "U05", title: "install.sh with company sign-in and --isolation stops before changing anything and prints the root step for isolation: the commands that make a root-owned copy of the release and the line that runs that copy", expectedSeconds: 1, limitSeconds: 20 },
  { id: "U06", title: "the root-owned copy is made as printed: the folder, the release archive and SHA256SUMS built with scripts/build-release.ts (by the CI user, standing in for the build as root the printed sentence asks for) and copied in as root, then checked and unpacked as root under the archive's printed name", expectedSeconds: 3, limitSeconds: 40 },
  { id: "U07", title: "the printed root step runs as root from that copy: lingering is on, the account's own systemd answers and the root helper's own check passes", expectedSeconds: 1, limitSeconds: 75 },
  { id: "U08", title: "install.sh with the same options installs and starts DeckTerm with company sign-in, /api/health names the release, and the installer names the command that switches isolation on once the first owner exists; run now, before anyone owns the server, that command refuses with the no-owner sentence alone and leaves the settings file as it was; three calls of the root helper through sudo leave one sudo line each and no PAM session line in the journal", expectedSeconds: 8, limitSeconds: 100 },
  { id: "U09", title: "the test-only preload that sends Entra's address to the stand-in is added through a drop-in and the service restarts with it", expectedSeconds: 1, limitSeconds: 30 },
  { id: "U10", title: "the first person signs in at the stand-in issuer and becomes the owner with the setup token the printed command shows", expectedSeconds: 1, limitSeconds: 20 },
  { id: "U11", title: "the owner opens a terminal while isolation is off, and its shell runs under the service account; isolation is switched on with the command the installer's line names, which names that one open terminal's folder, writes DECKTERM_OS_ISOLATION=1 alone and keeps the settings file's mode; the restart it prints starts DeckTerm with the root helper, which reports isolation on, ends that terminal with its shell (gone as root sees it, no longer listed, counted in the start-up line), and the server's own helper calls leave no PAM session line; run again it says Nothing to do and writes nothing", expectedSeconds: 8, limitSeconds: 90 },
  { id: "U12", title: "two colleagues' Unix accounts are made as section 7 says: a private group, the group deckterm-users, a home closed to others", expectedSeconds: 2, limitSeconds: 20 },
  { id: "U13", title: "each colleague signs in and is shown their object ID; the owner adds each by it, links their Unix account and gives their home folder through the Users panel's routes; each signs in again", expectedSeconds: 3, limitSeconds: 30 },
  { id: "U14", title: "each colleague's terminal runs under their own Unix account, as root sees the shell and as id -u prints it inside, never under the service account", expectedSeconds: 8, limitSeconds: 45 },
  { id: "U15", title: "the wall holds: B cannot attach to A's terminal, B cannot list or read A's home through the Files routes, A's shell cannot read a file in B's home", expectedSeconds: 4, limitSeconds: 30 },
  { id: "U16", title: "systemctl --user restart deckterm.service keeps A's terminal: it is listed, the same shell still runs under A's account and answers", expectedSeconds: 5, limitSeconds: 60 },
  { id: "U17", title: "the Setup doctor reports the root helper as fitting this release and no failed line; every warning is printed", expectedSeconds: 1, limitSeconds: 20 },
  { id: "U18", title: "a stand-in next release is built in a scratch clone: a higher version and one comment line changed in one program of the root helper, its archive and SHA256SUMS made with scripts/build-release.ts and copied in for the service account", expectedSeconds: 8, limitSeconds: 60 },
  { id: "U19", title: "upgrade.sh --archive --sums (the guide's command for a server without internet access) installs it: Done, then the plain order for an administrator naming the old release whose copy the root helper is and the one program that differs, the restart after the root step and the installer command; A's terminal is still there and B still cannot attach to it", expectedSeconds: 25, limitSeconds: 150 },
  { id: "U20", title: "meanwhile the Setup doctor warns that the root helper's files differ, naming that program, and the installer command the upgrade pointed to exits 1 with the same plain order, the root step for the new release and the restart after it", expectedSeconds: 4, limitSeconds: 40 },
  { id: "U21", title: "the root step runs again from a root-owned copy of the new release, made by the printed lines (the archive copied in, as the printed sentence says for a release that is not published on GitHub); the helper's own check passes and A's terminal is still there", expectedSeconds: 6, limitSeconds: 100 },
  { id: "U22", title: "after the root step the pointed-to installer command says Nothing to do while the Setup doctor still names the old difference; the printed restart makes the doctor find the helper fitting, A's terminal survives it, the wall holds, and a new terminal of B runs under B's account with the new helper", expectedSeconds: 15, limitSeconds: 120 },
  { id: "U23", title: "rollback.sh (the guide's command, no release) goes back to the old release and says the root helper is the newer release's copy and needs nothing; the installer says Nothing to do with that one added line, the doctor warns of files that differ, and A's terminal is still there", expectedSeconds: 20, limitSeconds: 170 },
  { id: "U99", title: "the job log, the kept outputs, the root helper's log and the journal hold no setup token, no session cookie and no line of the private key", expectedSeconds: 1, limitSeconds: 20 },
];

export function isolationPhase(id: string): Phase {
  const found = ISOLATION_PHASES.find((p) => p.id === id);
  if (!found) throw new Error("unknown isolation step " + id);
  return found;
}

export function listIsolationSteps(): string[] {
  const all = [PREFLIGHT, ...ISOLATION_PHASES];
  const lines = all.map(
    (p) => p.id.padEnd(3) + " " + String(p.expectedSeconds).padStart(3) + " s (limit " + String(p.limitSeconds).padStart(3) + " s)  " + p.title,
  );
  const expected = all.reduce((sum, p) => sum + p.expectedSeconds, 0);
  const limit = all.reduce((sum, p) => sum + p.limitSeconds, 0);
  lines.push(
    "company install with per-user isolation (job fresh-install-isolation): about " + Math.ceil(expected / 60) + " min expected; at most " + Math.ceil(limit / 60) +
      " min of step limits, plus about " + JOB_OVERHEAD_SECONDS / 60 + " min of job set-up, inside the job's " + ISOLATION_JOB_LIMIT_SECONDS / 60 + " min",
  );
  return lines;
}

// ── Per-user isolation added later (job fresh-install-isolation-later) ──────
//
// A sixth CI job walks, on its own clean machine, the order of the install
// guide's section 7, "Add it to a server installed without it": a plain
// install with company sign-in and WITHOUT --isolation, the first owner, a
// terminal the owner opens; then the installer with --isolation from the
// running release (it changes nothing and prints the root step for isolation
// of that release, the switch and the guide's line), the root-owned copy and
// the root step as printed, the installer again (no root step needed), the
// switch and the restart it prints, and a colleague's terminal under their own
// Unix account. It runs the same privileged test file as the isolation job
// (isolation.e2e.test.ts, FRESH_INSTALL_E2E=isolation-later) and reuses its
// step bodies; the upgrade and rollback of that job are not repeated.

/** The added-later job's own timeout (ci.yml): its step limits (720 s), the
 *  preflight (45 s) and the job set-up (120 s), 885 s, fit inside it. */
export const ISOLATION_LATER_JOB_LIMIT_SECONDS = 15 * 60;
/** The closing step: it stays last whatever a later round appends. */
export const ISOLATION_LATER_CLOSING_STEP = "L99";

export const ISOLATION_LATER_PHASES: Phase[] = [
  { id: "L01", title: "the service account is created", expectedSeconds: 1, limitSeconds: 20 },
  { id: "L02", title: "Bun is installed with the documented command and the version of .bun-version", expectedSeconds: 2, limitSeconds: 30 },
  { id: "L03", title: "the commit is unpacked from git archive into the account's home", expectedSeconds: 1, limitSeconds: 20 },
  { id: "L04", title: "the sign-in key and certificate are made with the guide's openssl command, and the stand-in issuer starts", expectedSeconds: 1, limitSeconds: 20 },
  { id: "L05", title: "install.sh with company sign-in and WITHOUT --isolation stops before changing anything and prints the plain root step: copy the one root script to /root and run that copy", expectedSeconds: 1, limitSeconds: 20 },
  { id: "L06", title: "the printed plain root step runs as root, exactly the two printed lines: lingering is on and the account's own systemd answers", expectedSeconds: 5, limitSeconds: 90 },
  { id: "L07", title: "install.sh with the same options installs and starts DeckTerm with company sign-in, /api/health names the release, the settings file does not switch isolation on, and the installer names no isolation switch", expectedSeconds: 8, limitSeconds: 100 },
  { id: "L08", title: "the test-only preload that sends Entra's address to the stand-in is added through a drop-in and the service restarts with it", expectedSeconds: 1, limitSeconds: 30 },
  { id: "L09", title: "the first person signs in at the stand-in issuer and becomes the owner with the setup token the printed command shows", expectedSeconds: 1, limitSeconds: 20 },
  { id: "L10", title: "the owner opens a terminal, whose shell runs under the service account; then the installer with --isolation from the running release exits 1, says nothing was changed, prints the root step for isolation of the running release, then the switch line without a number and the guide's line, and leaves the settings file as it was", expectedSeconds: 3, limitSeconds: 30 },
  { id: "L11", title: "the root-owned copy is made as printed: the folder, the release archive and SHA256SUMS built with scripts/build-release.ts (by the CI user, standing in for the build as root the printed sentence asks for) and copied in as root, then checked and unpacked as root under the archive's printed name", expectedSeconds: 3, limitSeconds: 40 },
  { id: "L12", title: "the printed root step runs as root from that copy: lingering is on, the account's own systemd answers and the root helper's own check passes", expectedSeconds: 1, limitSeconds: 75 },
  { id: "L13", title: "the installer with --isolation again exits 0: nothing was changed, the root helper is the running release's copy so no root step is needed, then the switch line and the guide's line; the settings file is as it was", expectedSeconds: 1, limitSeconds: 20 },
  { id: "L14", title: "isolation is switched on with the command the installer named, which names the owner's open terminal's folder and writes DECKTERM_OS_ISOLATION=1 alone; the restart it prints starts DeckTerm with the root helper and isolation on, ends that terminal with its shell, and run again the switch says Nothing to do", expectedSeconds: 8, limitSeconds: 90 },
  { id: "L15", title: "a colleague's Unix account is made as section 7 says: a private group, the group deckterm-users, a home closed to others", expectedSeconds: 1, limitSeconds: 20 },
  { id: "L16", title: "the colleague signs in and is shown their object ID; the owner adds them by it, links their Unix account and gives their home folder through the Users panel's routes; they sign in again", expectedSeconds: 2, limitSeconds: 30 },
  { id: "L17", title: "the colleague's terminal runs under their own Unix account, as root sees the shell and as id -u prints it inside, never under the service account", expectedSeconds: 4, limitSeconds: 45 },
  { id: "L99", title: "the job log, the kept outputs, the root helper's log and the journal hold no setup token, no session cookie and no line of the private key", expectedSeconds: 1, limitSeconds: 20 },
];

export function isolationLaterPhase(id: string): Phase {
  const found = ISOLATION_LATER_PHASES.find((p) => p.id === id);
  if (!found) throw new Error("unknown step " + id + " of the isolation-added-later pass");
  return found;
}

export function listIsolationLaterSteps(): string[] {
  const all = [PREFLIGHT, ...ISOLATION_LATER_PHASES];
  const lines = all.map(
    (p) => p.id.padEnd(3) + " " + String(p.expectedSeconds).padStart(3) + " s (limit " + String(p.limitSeconds).padStart(3) + " s)  " + p.title,
  );
  const expected = all.reduce((sum, p) => sum + p.expectedSeconds, 0);
  const limit = all.reduce((sum, p) => sum + p.limitSeconds, 0);
  lines.push(
    "per-user isolation added to an install without it (job fresh-install-isolation-later): about " + Math.ceil(expected / 60) + " min expected; at most " + Math.ceil(limit / 60) +
      " min of step limits, plus about " + JOB_OVERHEAD_SECONDS / 60 + " min of job set-up, inside the job's " + ISOLATION_LATER_JOB_LIMIT_SECONDS / 60 + " min",
  );
  return lines;
}

// What the installer prints for the root step with --isolation. These
// sentences are copies: steps.test.ts checks each against scripts/install.ts
// (ISOLATION_ROOT_COPY, CHECKOUT_COPY_SENTENCE, ROOT_OWNED_RELEASE_EXAMPLE),
// so a changed sentence fails the unit run instead of the CI machine.

/** Why the root step with --isolation runs from a root-owned copy. */
export const ISOLATION_ROOT_COPY_NOTE =
  "per-user isolation installs programs that root will run, so the root step must run from a copy of the release that only root can write: fetch the release as root into a root-owned folder (for example /usr/local/src/deckterm), check it there, and run that copy's scripts/install-root.sh with the same arguments";
/** Printed before the copy commands when the release is not a published one
 *  (the pass installs from git archive of the commit: no VERSION file). On a
 *  real server it asks for an archive built as root from a clone root owns;
 *  the pass builds it as the CI user, who stands in for the administrator. */
export const ISOLATION_CHECKOUT_LEAD =
  "This release is not a published one, so there is nothing to download. For per-user isolation a published release is recommended: its checksum and attestation say who built it. From a checkout (for development), build the release archive and SHA256SUMS as root, with scripts/build-release.ts, from a clone that root owns, never from a build the service account made; put them into that folder, then check and unpack them there:";
/** The line before the command that runs the root-owned copy. */
export const ISOLATION_RUN_LEAD = "Read the script first, then run:";
/** The installer's (and section 7's) root-owned folder. */
export const ROOT_COPY_FOLDER = "/usr/local/src/deckterm";
const ISO_COPY_LINES = [
  "sudo install -d -o root -g root -m 0755 " + ROOT_COPY_FOLDER,
  "cd " + ROOT_COPY_FOLDER,
  "sudo sha256sum -c SHA256SUMS",
] as const;
/** A release id, as the installer and scripts/release-version.ts accept it. */
const RELEASE_ID = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;
/** The archive scripts/build-release.ts makes for a version. */
export function releaseArchive(version: string): string {
  if (!RELEASE_ID.test(version)) throw new Error("not a release version: " + JSON.stringify(version));
  return "deckterm-" + version + ".tar.gz";
}
/** The printed line that unpacks that archive in the root-owned folder (for
 *  a checkout the installer names the archive by package.json's version). */
export function unpackLine(version: string): string {
  return "sudo tar -xzf " + releaseArchive(version) + " --strip-components=1";
}
const UNPACK_LINE = /^sudo tar -xzf deckterm-([A-Za-z0-9][A-Za-z0-9._-]{0,127})\.tar\.gz --strip-components=1$/;
const ISO_RUN_LINE = /^sudo bash \/usr\/local\/src\/deckterm\/scripts\/install-root\.sh --user ([a-z_][a-z0-9_-]{0,31}) --isolation$/;

export type IsolationRootStep = {
  folderLine: string;
  cdLine: string;
  checkLine: string;
  unpackLine: string;
  /** The archive the unpack line names (deckterm-<package.json version>.tar.gz). */
  archive: string;
  runLine: string;
  folder: string;
  script: string;
  user: string;
};

/**
 * The root step the installer prints with --isolation for a release that is
 * not a published one: the note, the four lines that make the root-owned
 * copy (folder, cd, check, and the unpack of the archive by its real name)
 * and the line that runs the copy's install-root.sh. Every line must have exactly the expected shape, so the
 * job never runs anything else as root.
 */
export function printedIsolationRootStep(output: string): IsolationRootStep {
  const lines = output.split("\n").map((line) => line.replace(/\r$/, "").trim());
  const lead = "Before you run it: " + ISOLATION_ROOT_COPY_NOTE + ".";
  const at = lines.indexOf(lead);
  if (at < 0) {
    const published = lines.some((line) => line.startsWith("Before you run it: " + ISOLATION_ROOT_COPY_NOTE + ". The commands"));
    throw new Error(
      published
        ? "the installer printed the download lines of a published release, but this pass installs from git archive of the commit (no VERSION file)"
        : 'the installer printed no root step for isolation (the line "' + lead + '" is missing)',
    );
  }
  if (lines[at + 1] !== ISOLATION_CHECKOUT_LEAD) {
    throw new Error("after the isolation note the installer printed " + JSON.stringify(lines[at + 1] ?? null) + ", not the sentence for a release that is not a published one");
  }
  const copy = lines.slice(at + 2, at + 6);
  ISO_COPY_LINES.forEach((expected, i) => {
    if (copy[i] !== expected) {
      throw new Error("root-owned copy line " + (i + 1) + " is " + JSON.stringify(copy[i] ?? null) + ", not the expected " + JSON.stringify(expected));
    }
  });
  const unpack = UNPACK_LINE.exec(copy[3] ?? "");
  if (!unpack) {
    throw new Error("root-owned copy line 4 is " + JSON.stringify(copy[3] ?? null) + ", not " + JSON.stringify("sudo tar -xzf deckterm-<package.json version>.tar.gz --strip-components=1"));
  }
  const runLead = lines[at + 6];
  if (runLead !== ISOLATION_RUN_LEAD) {
    throw new Error("after the copy lines the installer printed " + JSON.stringify(runLead ?? null) + ", not " + JSON.stringify(ISOLATION_RUN_LEAD));
  }
  const runLine = lines[at + 7] ?? "";
  const match = ISO_RUN_LINE.exec(runLine);
  if (!match) throw new Error("the printed line that runs the root-owned copy is not the expected one: " + JSON.stringify(runLine));
  return {
    folderLine: copy[0]!,
    cdLine: copy[1]!,
    checkLine: copy[2]!,
    unpackLine: copy[3]!,
    archive: releaseArchive(unpack[1]!),
    runLine,
    folder: ROOT_COPY_FOLDER,
    script: ROOT_COPY_FOLDER + "/scripts/install-root.sh",
    user: match[1]!,
  };
}

/** Every folder from path up to /, path first. */
export function foldersOnTheWay(path: string): string[] {
  if (!path.startsWith("/")) throw new Error("an absolute path is needed");
  const out: string[] = [];
  let dir = path.replace(/\/+$/, "") || "/";
  while (true) {
    out.push(dir);
    if (dir === "/") return out;
    dir = dir.slice(0, dir.lastIndexOf("/")) || "/";
  }
}

const ISOLATION_SWITCH = /^\s*\d+\. Per-user isolation: once the first owner exists, run (bash (~\/apps\/deckterm\/current\/scripts\/isolation-on\.sh)) as this account\. It checks what DeckTerm checks at start-up with isolation on, writes DECKTERM_OS_ISOLATION=1 and prints the restart \(DeckTerm refuses isolation while nobody owns the server\)\.$/;

/** The last line a finished install with --isolation prints: the command
 *  that switches isolation on (scripts/isolation-on.sh). Only that exact
 *  shape is accepted, so the job runs nothing else. */
export function isolationSwitchLine(output: string): { command: string; script: string } {
  const line = output.split("\n").map((l) => l.replace(/\r$/, "")).find((l) => ISOLATION_SWITCH.test(l));
  if (!line) throw new Error('the installer printed no "Per-user isolation: once the first owner exists, run bash ..." line after the install');
  const match = ISOLATION_SWITCH.exec(line)!;
  return { command: match[1]!, script: match[2]! };
}

// What the installer prints with --isolation on an installed server whose
// settings file does not switch isolation on (scripts/install.ts,
// isolationAddedLater). Copies: steps.test.ts checks each against the
// installer's own output, so a changed sentence fails the unit run instead of
// the CI machine.

/** The first line: installed, and nothing was changed. */
export function installedNothingChangedLine(user: string): string {
  return "DeckTerm is already installed for " + user + " (~/apps/deckterm/shared/install.json); nothing was changed.";
}
const ADDED_LATER_OFF = "Per-user isolation is not switched on in this install (DECKTERM_OS_ISOLATION=1 is not in ~/apps/deckterm/shared/.env)";
/** The second line when the root step is left for an administrator. */
export function addedLaterRootStepLine(release: string): string {
  return (
    ADDED_LATER_OFF + ". To add it, an administrator first runs the root step below, which installs the root helper from the running release " + release +
    "; then this account switches isolation on with the command after it."
  );
}
/** The second line when the root helper is the running release's copy. */
export function addedLaterFitsLine(release: string): string {
  return ADDED_LATER_OFF + ", and the root helper on this server is the running release " + release + "'s copy, so no root step is needed.";
}
/** The heading above the root step there, and the reason for a server that
 *  has no root helper yet. */
export const ROOT_STEP_FIRST_HEADING = "The root step has to run first, once, as root. It is needed because:";
export const HELPER_MISSING_REASON = "  - the launch broker for per-user isolation is not installed";
/** The last line: the install guide's section. */
export const ADDED_LATER_GUIDE_LINE =
  'Before you switch it on, read docs/install-dedicated-server.md, section 7, "Add it to a server installed without it": what to check first, and what the switch does to the terminals open now.';
/** The switch line as printed there: the line of a finished install with
 *  --isolation, without its number. */
const ADDED_LATER_SWITCH = (() => {
  const source = ISOLATION_SWITCH.source.replace("^\\s*\\d+\\. ", "^");
  if (source === ISOLATION_SWITCH.source) throw new Error("the numbered switch line's pattern no longer starts as expected");
  return new RegExp(source);
})();

/** The switch line the installer prints on an installed server without
 *  isolation (no number in front). Only that exact shape is accepted, so the
 *  job runs nothing else. */
export function addedLaterSwitchLine(output: string): { command: string; script: string; line: string } {
  const line = outputLines(output).find((l) => ADDED_LATER_SWITCH.test(l));
  if (!line) throw new Error('the installer printed no "Per-user isolation: once the first owner exists, run bash ..." line (without a number) on the installed server');
  const match = ADDED_LATER_SWITCH.exec(line)!;
  return { command: match[1]!, script: match[2]!, line };
}

/** The setting the isolation switch writes, and nothing else. */
export const ISOLATION_SETTING = { name: "DECKTERM_OS_ISOLATION", value: "1" } as const;
/** scripts/isolation-on.ts's own sentences, word for word (steps.test.ts
 *  compares them with that file's exports). */
export const ISOLATION_ON_REFUSED_LEAD = "Per-user isolation was not switched on, and nothing was written:";
export const ISOLATION_ON_NO_OWNER =
  "Nobody owns this DeckTerm server yet, and DeckTerm refuses per-user isolation until someone does. Become the owner first (the setup card, docs/install-dedicated-server.md, section 1.6), then run this command again.";
export const ISOLATION_ON_SWITCHED = "Per-user isolation is switched on in ~/apps/deckterm/shared/.env (DECKTERM_OS_ISOLATION=1); the file keeps its mode. Nothing was restarted.";
export const ISOLATION_ON_NOTHING_TO_DO = "Nothing to do: DECKTERM_OS_ISOLATION=1 is already set in ~/apps/deckterm/shared/.env; nothing was written.";
export const ISOLATION_ON_RESTART_LEAD = "It takes effect when DeckTerm restarts. Restart it as this account:";
export const ISOLATION_ON_NO_TERMINAL = "No terminal opened under the service account is open now, so the restart ends none.";
export const ISOLATION_ON_ONE_TERMINAL =
  "The restart ends the 1 terminal open now and the programs running in it: it was opened under the service account, and DeckTerm does not keep such a terminal with isolation on. Finish or save what runs there first:";
export const ISOLATION_ON_DETACHED =
  "A program that detached itself from its terminal (nohup, setsid) keeps running under the service account after the restart; ending it is the administrator's task. A terminal whose session could not be ended is named in DeckTerm's journal.";
const OPEN_TERMINAL_LINE = /^ {2}- (.+) \(opened ([a-z0-9 ]+ ago)\)$/;

/** The open terminals the isolation switch named under its sentence: each
 *  one's folder and how long ago it was opened (lines of exactly that shape;
 *  "and N more" is not one). */
export function isolationOnOpenTerminals(output: string, lead: string): Array<{ folder: string; ago: string }> {
  const lines = outputLines(output);
  const at = lines.indexOf(lead);
  if (at < 0) return [];
  const out: Array<{ folder: string; ago: string }> = [];
  for (const line of lines.slice(at + 1)) {
    const match = OPEN_TERMINAL_LINE.exec(line);
    if (!match) break;
    out.push({ folder: match[1]!, ago: match[2]! });
  }
  return out;
}

/** The start-up line of the isolation branch when it ended terminals opened
 *  before isolation, with how many of them had their shared session ended. */
export function earlierTerminalsEndedLine(journal: string): { ended: number; withSession: number } | null {
  const match = /\[reconciliation\] isolation: adopted \d+, ended \d+ \((\d+) opened before isolation, (\d+) of them with their tmux session ended\)/.exec(journal);
  return match ? { ended: Number(match[1]), withSession: Number(match[2]) } : null;
}
const ISOLATION_ON_RESTART = /^ {2}(systemctl --user restart (deckterm\.service))$/;

/** The refusal lines of scripts/isolation-on.ts: the lines after its lead,
 *  each without its "  - ". Empty when it printed no refusal. */
export function isolationOnRefusals(output: string): string[] {
  const lines = outputLines(output);
  const at = lines.indexOf(ISOLATION_ON_REFUSED_LEAD);
  if (at < 0) return [];
  const out: string[] = [];
  for (const line of lines.slice(at + 1)) {
    if (!line.startsWith("  - ")) break;
    out.push(line.slice(4));
  }
  return out;
}

/** The restart command scripts/isolation-on.ts printed under its lead; only
 *  that exact shape is accepted. */
export function isolationOnRestart(output: string): { line: string; argv: string[] } {
  const lines = outputLines(output);
  const at = lines.indexOf(ISOLATION_ON_RESTART_LEAD);
  const match = at < 0 ? null : ISOLATION_ON_RESTART.exec(lines[at + 1] ?? "");
  if (!match) throw new Error('the isolation switch printed no restart line under "' + ISOLATION_ON_RESTART_LEAD + '"');
  return { line: match[1]!, argv: ["systemctl", "--user", "restart", match[2]!] };
}

/**
 * The service account's sudo lines for the root helper in the journal
 * (journalctl -o json, SYSLOG_IDENTIFIER=sudo), from sinceMicros on
 * (__REALTIME_TIMESTAMP). commands: sudo's own line for each call
 * ("<account> : ... COMMAND=<helper> ..."), its arguments after the
 * helper's path; sessions: every pam_unix(sudo:session) line written by one
 * of those same sudo processes (the same _PID), which the sudoers default
 * !pam_session for the helper leaves out. Another account's sudo (the CI
 * user's sudo -u, whose COMMAND is env) is not counted.
 */
export function helperSudoJournal(
  jsonLines: string,
  account: string,
  helper: string,
  sinceMicros: number,
): { commands: string[]; sessions: string[] } {
  type Entry = { pid: string; message: string };
  const entries: Entry[] = [];
  for (const line of jsonLines.split("\n")) {
    if (!line.trim()) continue;
    let entry: Record<string, unknown>;
    try {
      entry = JSON.parse(line) as Record<string, unknown>;
    } catch {
      continue;
    }
    if (!entry || typeof entry !== "object" || entry.SYSLOG_IDENTIFIER !== "sudo") continue;
    if (Number(entry.__REALTIME_TIMESTAMP) < sinceMicros) continue;
    const raw = entry.MESSAGE;
    const message =
      typeof raw === "string"
        ? raw
        : Array.isArray(raw) && raw.every((b) => Number.isInteger(b) && b >= 0 && b <= 255)
          ? new TextDecoder().decode(new Uint8Array(raw as number[]))
          : null;
    if (message === null) continue;
    entries.push({ pid: String(entry._PID ?? ""), message });
  }
  const lead = account + " : ";
  const marker = "COMMAND=" + helper;
  const pids = new Set<string>();
  const commands: string[] = [];
  for (const { pid, message } of entries) {
    const text = message.trim();
    const at = text.indexOf(marker);
    if (!text.startsWith(lead) || at < 0) continue;
    const rest = text.slice(at + marker.length);
    if (rest !== "" && !rest.startsWith(" ")) continue;
    commands.push(rest.trim());
    if (pid) pids.add(pid);
  }
  const sessions = entries
    .filter(({ pid, message }) => pids.has(pid) && message.includes("pam_unix(sudo:session)"))
    .map(({ message }) => message.trim());
  return { commands, sessions };
}

/** The root helper's program, as the root step installs it. */
export const ROOT_HELPER = "/usr/local/lib/deckterm/deckterm-broker";
/** Section 7's own check of the root helper ("Limits per person"). */
export const GUIDE_HELPER_CHECK = "sudo " + ROOT_HELPER + " check";
/** The guide's command-line doctor (1.7), run as the service account. */
export const GUIDE_CLI_DOCTOR = 'cd ~/apps/deckterm/current && PATH="$HOME/.bun/bin:$PATH" bash scripts/doctor.sh --unit deckterm.service';
/** The group every linked person's account must be in (section 7). */
export const PERSON_GROUP = "deckterm-users";
/** The colleagues' throwaway Unix accounts: neutral names, as run.sh's probe. */
export const COLLEAGUE_ACCOUNTS = ["dtcolleague1", "dtcolleague2"] as const;

/**
 * How an administrator makes a colleague's account, as section 7 asks: an
 * account of its own (useradd as the guide's 1.1 makes the service account;
 * Ubuntu's USERGROUPS_ENAB gives it a private group), a member of
 * deckterm-users, its home closed to others (sudo chmod 0700 /home/<account>).
 */
export function colleagueAccountCommands(name: string): string[][] {
  if (!ACCOUNT_NAME.test(name) || name === "root") throw new Error("not an account name");
  return [
    ["sudo", "-n", "useradd", "--create-home", "--shell", "/bin/bash", name],
    ["sudo", "-n", "usermod", "-aG", PERSON_GROUP, name],
    ["sudo", "-n", "chmod", "0700", "/home/" + name],
  ];
}

/** A command that prints who runs the shell; its answer differs from its
 *  typed text, so the echo of the typed line never counts as the answer. */
export function identityProbe(tag: string): { command: string; pattern: RegExp } {
  if (!/^[a-z0-9]{1,20}$/.test(tag)) throw new Error("tag must be lower-case letters and digits");
  return {
    command: 'echo "dt-' + tag + '-$((6*7)) pid=$$ uid=$(id -u) user=$(id -un)"',
    pattern: new RegExp("dt-" + tag + "-42 pid=(\\d+) uid=(\\d+) user=([a-z_][a-z0-9_-]*)"),
  };
}

/** What the identity probe printed: the shell's process id, uid and name. */
export function readIdentity(text: string, tag: string): { pid: number; uid: number; user: string } | null {
  const match = identityProbe(tag).pattern.exec(stripAnsi(text));
  return match ? { pid: Number(match[1]), uid: Number(match[2]), user: match[3]! } : null;
}

/** The object ID the "You do not have a DeckTerm account yet" page shows. */
export const NOT_INVITED_TITLE = "You do not have a DeckTerm account yet";
export function objectIdOnPage(html: string): string | null {
  const match = /<code id="signin-object-id">([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})<\/code>/.exec(html);
  return match ? match[1]! : null;
}

/** The Setup doctor's line for a root helper that fits this release and
 *  whose installed files match it (backend/onboarding-doctor.ts). */
export const BROKER_DOCTOR_ID = "broker-version";
export const BROKER_FITS = /^launch broker speaks protocol \d+ \(this release needs \d+\) and its installed files match this release$/;
/** The one failed doctor line this pass expects: it does not set up the
 *  reverse proxy of install guide 8.5, so nginx is not installed. Both the
 *  Setup doctor's own check and the command-line doctor's line end so. */
export const NO_PROXY_DOCTOR_FAILURE = "nginx is not installed";

/** Which of the named secret values a text holds. Returns names, never a
 *  value, so a failure message cannot print one. */
export function valueTraces(text: string, values: Array<[string, string]>): string[] {
  const found: string[] = [];
  for (const [name, value] of values) {
    if (value.length < 16) throw new Error(name + " is too short to look for");
    if (text.includes(value)) found.push(name);
  }
  return found;
}

/** The text with each of these values replaced, for diagnostics. */
export function redactValues(text: string, values: string[], label: string): string {
  let out = text;
  for (const value of values) if (value.length >= 16) out = out.split(value).join(label);
  return out;
}

// ── Round 2: the first upgrade of the company's server ─────────────────────
//
// Every sentence of upgrade.sh, rollback.sh, the installer and the doctor that
// the round-2 steps assert on is built HERE, once, from its fixed parts;
// steps.test.ts builds each one with the scripts' own variable names
// ("$version", "$helper_names", ...) and finds it in the script's text, or
// runs the installer's real plan, so a reworded sentence is one edit here.

/** The one program of the root helper the stand-in next release changes. */
export const STAND_IN_PROGRAM = "deckterm-capture";
/** The stand-in's one change to that program: a comment line at its end. */
export const STAND_IN_COMMENT =
  "# Stand-in next release of the fresh-install-isolation CI test: this comment line is its one change to the root helper.";
/** Where the archive and SHA256SUMS are copied in for the service account
 *  (install guide 4: "download the two files elsewhere, copy them in"). */
export const UPGRADE_FOLDER = "deckterm-upgrade";

/** The stand-in's version: the next patch release, newer than the running
 *  version whether or not that is a pre-release (1.0.0-rc.3 gives 1.0.1). */
export function nextVersion(version: string): string {
  const match = /^(\d+)\.(\d+)\.(\d+)(?:-[0-9A-Za-z.-]+)?$/.exec(version);
  if (!match) throw new Error("not a Semantic Version: " + JSON.stringify(version));
  return match[1] + "." + match[2] + "." + (Number(match[3]) + 1);
}

/** package.json with its version replaced, and nothing else changed. */
export function standInPackageJson(text: string, version: string): string {
  const pattern = /("version"\s*:\s*")([^"]+)(")/;
  if (!pattern.test(text)) throw new Error("package.json has no version");
  const out = text.replace(pattern, (_all, open: string, _old: string, close: string) => open + version + close);
  if ((JSON.parse(out) as { version?: unknown }).version !== version) throw new Error("the version was not replaced");
  return out;
}

/** The program's text with the stand-in's comment line added at its end. */
export function standInProgramText(text: string): string {
  if (text.includes(STAND_IN_COMMENT)) throw new Error("the program already holds the stand-in's comment");
  return (text.endsWith("\n") ? text : text + "\n") + STAND_IN_COMMENT + "\n";
}

/** The lines of an output, without carriage returns and trailing blanks. */
export function outputLines(output: string): string[] {
  return stripAnsi(output).split("\n").map((line) => line.replace(/\r$/, "").trimEnd());
}

/** upgrade.sh and rollback.sh after a success (the same words in both). */
export function doneLine(version: string): string {
  return "Done: DeckTerm " + version + " is running (current -> releases/" + version + ").";
}

/**
 * upgrade.sh, after the Done lines, when the installed helper is an OLDER
 * kept release's copy (the usual case after an upgrade): a plain order,
 * naming that release, without a condition. The restart line and the line
 * with the installer command follow.
 */
export function helperOlderLines(old: string, version: string, names: string): [string, string, string] {
  return [
    "One more step is left for an administrator: the root helper installed on this server is release " + old + "'s copy, older than release " + version + "'s (" + names + ").",
    "DeckTerm runs meanwhile, and the Setup panel's doctor says the same.",
    "As root, run the root step again from a root-owned copy of release " + version + ': docs/install-dedicated-server.md, section 7, "After every upgrade".',
  ];
}
/** The wording for a helper that is no kept release's copy: a "may" and a
 *  condition. Neither may follow this upgrade (the old release is kept). */
export const HELPER_MAY_BE_LEFT = "One more step may be left for an administrator";
export const HELPER_CONDITION = "If a newer release's root helper was installed on this server before upgrading to that release";

/** upgrade.sh, after the order: restart DeckTerm once the root step has run. */
export function upgradeRestartLine(unit: string): string {
  return "After the root step, restart DeckTerm as this account, because it reads the root helper when it starts (people's terminals stay): systemctl --user restart " + unit;
}
const UPGRADE_RESTART = /^After the root step, restart DeckTerm as this account, because it reads the root helper when it starts \(people's terminals stay\): (systemctl --user restart ([A-Za-z0-9_.@-]{1,100}\.service))$/;

/** The restart command read from upgrade.sh's line; only that exact shape
 *  is accepted, so the job runs nothing else. */
export function upgradeRestart(output: string): { line: string; argv: string[] } {
  const line = outputLines(output).find((l) => UPGRADE_RESTART.test(l));
  if (!line) throw new Error('the upgrade printed no line that says to restart DeckTerm after the root step ("After the root step, restart DeckTerm as this account, ...")');
  const match = UPGRADE_RESTART.exec(line)!;
  return { line: match[1]!, argv: ["systemctl", "--user", "restart", match[2]!] };
}

/** upgrade.sh, before the Done lines, when the helper fits or is a newer kept
 *  release's copy (both start so); and how a comparison that could not run
 *  starts. Neither may follow this upgrade. */
export const HELPER_CHECKED_LEAD = "Checked: the root helper installed on this server is release ";
export const HELPER_NOT_CHECKED_LEAD = "Not checked: the root helper installed on this server was not compared with release ";
export function helperFitsLine(version: string): string {
  return HELPER_CHECKED_LEAD + version + "'s copy.";
}

/** upgrade.sh's last line when the helper differs: the installer command. */
export function installerPointerLine(installer: string): string {
  return "With per-user isolation switched on (DECKTERM_OS_ISOLATION=1), this command prints the exact lines: bash " + installer + " --isolation";
}
const INSTALLER_POINTER = /^With per-user isolation switched on \(DECKTERM_OS_ISOLATION=1\), this command prints the exact lines: bash (\/[A-Za-z0-9._\/-]+\/apps\/deckterm\/current\/scripts\/install\.sh) --isolation$/;

/** The installer command upgrade.sh pointed to, read from its own output;
 *  only that exact shape is accepted, so the job runs nothing else. */
export function installerPointer(output: string): { line: string; argv: string[] } {
  const line = outputLines(output).find((l) => INSTALLER_POINTER.test(l));
  if (!line) throw new Error("the upgrade printed no line that names the installer command (\"" + installerPointerLine("<installer>").split(": bash")[0] + ": bash ...\")");
  const installer = INSTALLER_POINTER.exec(line)![1]!;
  return { line: line.slice(line.indexOf("bash ")), argv: ["bash", installer, "--isolation"] };
}

/** rollback.sh, after its Done lines, when the installed helper is a NEWER
 *  kept release's copy (the release it came back from): nothing is needed. */
export function rollbackNewerLine(newer: string, version: string, names: string): string {
  return (
    "A rollback does not change the root helper: the one installed on this server is release " + newer + "'s copy, newer than release " + version + "'s (" + names + "). " +
    "It still serves release " + version + ", so nothing is needed (the Setup panel's doctor reports files that differ; that needs no action)."
  );
}

/** The installer on an installed server with isolation on. */
export function installedLead(user: string): string {
  return "DeckTerm is already installed for " + user + " (";
}
/** Why the root step is left, when the installed helper is an OLDER kept
 *  release's copy: the end of the first line, and the reason under the
 *  heading. */
export function installedOlder(old: string, version: string, names: string): string {
  return "the root helper installed on this server is release " + old + "'s copy, older than the copy in the running release " + version + " (" + names + ")";
}
/** The installer's second line in that case: a plain order. */
export const INSTALLED_LEFT_LINE =
  "One thing is left for an administrator: run the root step below. DeckTerm's own check reports the same difference in the Setup panel's doctor and in its log.";
/** The plain heading above the root step on an installed server. */
export const ROOT_STEP_AGAIN_HEADING = "The root step has to run again, once, as root. It is needed because:";
/** The installer's last line after a root step on an installed server. */
export function installedRestartLine(unit: string): string {
  return (
    "After it has run, restart DeckTerm as this account (systemctl --user restart " + unit + "; people's terminals stay), because DeckTerm reads the root helper when it starts. " +
    'Then this command says "Nothing to do" again.'
  );
}
const INSTALLED_RESTART = /^After it has run, restart DeckTerm as this account \((systemctl --user restart ([A-Za-z0-9_.@-]{1,100}\.service)); people's terminals stay\), because DeckTerm reads the root helper when it starts\. Then this command says "Nothing to do" again\.$/;
/** The restart command read from the installer's last line, exact shape only. */
export function installedRestart(output: string): { line: string; argv: string[] } {
  const line = outputLines(output).find((l) => INSTALLED_RESTART.test(l));
  if (!line) throw new Error('the installer printed no line that says to restart DeckTerm after the root step ("After it has run, restart DeckTerm as this account (...)")');
  const match = INSTALLED_RESTART.exec(line)!;
  return { line: match[1]!, argv: ["systemctl", "--user", "restart", match[2]!] };
}
export const NOTHING_TO_DO_LEAD = "Nothing to do: DeckTerm is already installed for ";
/** The one line "Nothing to do" adds when the installed helper is a NEWER
 *  kept release's copy (after a rollback). */
export function installedNewerLine(newer: string, version: string, names: string): string {
  return (
    "The root helper installed on this server is release " + newer + "'s copy, newer than the running release " + version + "'s (" + names + "); " +
    "it still serves this release, so nothing is needed (the Setup panel's doctor reports files that differ; that needs no action)."
  );
}

/** The Setup doctor's line for a helper whose protocol fits but whose files
 *  differ from this release's copy (backend/onboarding-doctor.ts). */
const BROKER_DIFFERS = /^launch broker protocol \d+ fits this release \(needs \d+\), but its installed files differ from this release's copy: ([a-z, -]+)\. As root, run scripts\/broker\/install-broker\.sh from this release$/;
export function brokerDiffers(message: string): string[] | null {
  const match = BROKER_DIFFERS.exec(message);
  return match ? match[1]!.split(", ") : null;
}

/** Printed after the copy commands of a published release. The stand-in
 *  next release is its second case: a release that is not published on GitHub. */
export const OFFLINE_COPY_SENTENCE =
  "(On a server without internet access, or for a release that is not published on GitHub, copy the release archive and its SHA256SUMS file into that folder as root instead of the two downloads.)";
const DOWNLOAD_LINE = /^sudo curl -fLO https:\/\/github\.com\/[A-Za-z0-9._-]+\/[A-Za-z0-9._-]+\/releases\/download\/v([0-9A-Za-z.-]+)\/(deckterm-[0-9A-Za-z.-]+\.tar\.gz|SHA256SUMS)$/;

export type PublishedIsolationRootStep = {
  folderLine: string;
  cdLine: string;
  downloadLines: [string, string];
  checkLine: string;
  unpackLine: string;
  runLine: string;
  version: string;
  folder: string;
  script: string;
  user: string;
};

/**
 * The root step the installer prints with isolation for a PUBLISHED release
 * (one with a VERSION file): the folder, cd, the two downloads, the check and
 * the unpack, the sentence for a server without internet access, and the line
 * that runs the copy. Every line must have exactly the expected shape.
 */
export function printedPublishedIsolationRootStep(output: string): PublishedIsolationRootStep {
  const lines = output.split("\n").map((line) => line.replace(/\r$/, "").trim());
  const lead = "Before you run it: " + ISOLATION_ROOT_COPY_NOTE + ". The commands, for an administrator:";
  const at = lines.indexOf(lead);
  if (at < 0) {
    const checkout = lines.includes("Before you run it: " + ISOLATION_ROOT_COPY_NOTE + ".");
    throw new Error(
      checkout
        ? "the installer printed the copy lines of a release that is not a published one, but the running release has a VERSION file"
        : 'the installer printed no root step for a published release (the line "' + lead + '" is missing)',
    );
  }
  const copy = lines.slice(at + 1, at + 7);
  const expect = (i: number, ok: boolean, what: string) => {
    if (!ok) throw new Error("root-owned copy line " + (i + 1) + " is " + JSON.stringify(copy[i] ?? null) + ", not " + what);
  };
  expect(0, copy[0] === ISO_COPY_LINES[0], JSON.stringify(ISO_COPY_LINES[0]));
  expect(1, copy[1] === ISO_COPY_LINES[1], JSON.stringify(ISO_COPY_LINES[1]));
  const archive = DOWNLOAD_LINE.exec(copy[2] ?? "");
  expect(2, archive !== null && archive[2] === "deckterm-" + archive[1] + ".tar.gz", "the download of deckterm-<version>.tar.gz");
  const version = archive![1]!;
  const sums = DOWNLOAD_LINE.exec(copy[3] ?? "");
  expect(3, sums !== null && sums[1] === version && sums[2] === "SHA256SUMS", "the download of that release's SHA256SUMS");
  expect(4, copy[4] === ISO_COPY_LINES[2], JSON.stringify(ISO_COPY_LINES[2]));
  const unpack = unpackLine(version);
  expect(5, copy[5] === unpack, JSON.stringify(unpack));
  if (lines[at + 7] !== OFFLINE_COPY_SENTENCE) {
    throw new Error("after the copy lines the installer printed " + JSON.stringify(lines[at + 7] ?? null) + ", not the sentence for a server without internet access or a release that is not published on GitHub");
  }
  if (lines[at + 8] !== ISOLATION_RUN_LEAD) {
    throw new Error("after that sentence the installer printed " + JSON.stringify(lines[at + 8] ?? null) + ", not " + JSON.stringify(ISOLATION_RUN_LEAD));
  }
  const runLine = lines[at + 9] ?? "";
  const run = ISO_RUN_LINE.exec(runLine);
  if (!run) throw new Error("the printed line that runs the root-owned copy is not the expected one: " + JSON.stringify(runLine));
  return {
    folderLine: copy[0]!,
    cdLine: copy[1]!,
    downloadLines: [copy[2]!, copy[3]!],
    checkLine: copy[4]!,
    unpackLine: copy[5]!,
    runLine,
    version,
    folder: ROOT_COPY_FOLDER,
    script: ROOT_COPY_FOLDER + "/scripts/install-root.sh",
    user: run[1]!,
  };
}

/** The paths an archive holds below its one top folder (folders without
 *  their trailing slash), from tar -tzf. */
export function archivePaths(listing: string): Set<string> {
  const out = new Set<string>();
  for (const line of listing.split("\n")) {
    const path = line.trim().replace(/\/+$/, "");
    const cut = path.indexOf("/");
    if (cut > 0 && cut < path.length - 1) out.add(path.slice(cut + 1));
  }
  return out;
}

if (import.meta.main) {
  if (process.argv.slice(2).join(" ") !== "--list") {
    console.error("usage: bun scripts/fresh-install-e2e/steps.ts --list");
    process.exit(2);
  }
  console.log(listSteps().join("\n"));
  console.log("");
  console.log(listSigninSteps().join("\n"));
  console.log("");
  console.log(listRestoreSteps().join("\n"));
  console.log("");
  console.log(listGuideSteps().join("\n"));
  console.log("");
  console.log(listIsolationSteps().join("\n"));
  console.log("");
  console.log(listIsolationLaterSteps().join("\n"));
}
