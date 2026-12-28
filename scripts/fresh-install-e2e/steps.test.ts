// Installer plan, slice 10 (docs/plans/2026-12-12-first-run-and-installer.md):
// the pure helpers of the fresh-install CI test. The privileged test itself
// (fresh-install.e2e.test.ts) runs only in CI through run.sh; these checks
// run anywhere: no account, no root, no network.
import { describe, expect, test } from "bun:test";
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { isPlaceholderValue } from "../../backend/doctor-rules";
import { MockEdge } from "../isolation-e2e/mock-edge";
import { createTestClientCredential } from "../../backend/oidc-test-issuer";
import * as S from "./steps";
import { redirectedEntraUrl } from "./entra-redirect-preload";
import { uncoveredTests } from "../check-test-census";
import { brokerVersionDoctorCheck } from "../../backend/onboarding-doctor";
import { notInvitedPageHtml } from "../../backend/services/oidc-routes";
import { CHECKOUT_COPY_SENTENCE, INSTALLED_AFTER_ROOT_STEP, ISOLATION_ADDED_LATER_GUIDE, ISOLATION_ON_COMMAND, ISOLATION_ROOT_COPY, ROOT_OWNED_RELEASE_EXAMPLE } from "../install";
import { DETACHED_PROGRAMS_LINE, NO_OWNER_REFUSAL, REFUSED_LEAD, RESTART_LEAD, nothingToDoLine, openTerminalLines, switchedOnLine, terminalsLine } from "../isolation-on";
import { ROOT_HELPER_PROGRAMS } from "../root-helper-check";
import {
  GUIDE_INPUT_ENDED,
  GUIDE_PLAN_CHANGED,
  GUIDE_ROOT_STEP_AGAIN,
  formatPlan,
  forbiddenCharacter,
  layoutFor,
  lineReader,
  parseArgs,
  planInstall,
  runInstaller,
  tokenCommand,
  type InstallFacts,
  type InstallPlan,
  type MainDeps,
} from "../install";
import {
  JOB_LIMIT_SECONDS,
  JOB_OVERHEAD_SECONDS,
  NO_USER_MANAGER_YET,
  PHASES,
  PREFLIGHT,
  PUBLIC_ORIGIN,
  SERVICE_ACCOUNT,
  accountArgv,
  documentedBunCommand,
  echoProbe,
  frameText,
  installerArgs,
  journalMessages,
  listSteps,
  printedRootStep,
  printedTokenCommand,
  redact,
  refusalLines,
  secretTraces,
  shownToken,
  testAudience,
  testOnlyDropIn,
} from "./steps";

const repoRoot = resolve(import.meta.dir, "..", "..");
const HOME = "/home/" + SERVICE_ACCOUNT;
const SOURCE = HOME + "/deckterm";
const ACCOUNT = { name: SERVICE_ACCOUNT, uid: 1001, home: HOME };
const TEAM = (MockEdge.prototype as MockEdge).teamName;
const AUD = testAudience(new Uint8Array(16).fill(171));
const TOKEN = "0123456789abcdeffedcba9876543210";

/** The CI machine as the installer sees it through sudo -u: a fresh account,
 *  before the root step (no lingering, so no user manager yet). */
function freshFacts(over: Partial<InstallFacts> = {}, existing: Partial<InstallFacts["existing"]> = {}): InstallFacts {
  const base: InstallFacts = {
    euid: 1001,
    uid: 1001,
    gid: 1001,
    user: SERVICE_ACCOUNT,
    home: HOME,
    platform: "linux",
    systemd: true,
    userManager: false,
    bun: { path: HOME + "/.bun/bin/bun", version: "1.4.5" },
    pinnedBunVersion: "1.4.5",
    tmux: { path: null, versionOutput: null },
    tools: {
      systemctl: "/usr/bin/systemctl",
      loginctl: "/usr/bin/loginctl",
      flock: "/usr/bin/flock",
      rsync: "/usr/bin/rsync",
      ss: "/usr/bin/ss",
      curl: "/usr/bin/curl",
      sudo: "/usr/bin/sudo",
    },
    linger: false,
    needrestartInstalled: false,
    helper: { source: { state: "missing" }, running: null },
    listeningPorts: [22, 53],
    xdgRuntimeDir: "/run/user/1001",
    sourceDir: SOURCE,
    releaseId: "1.0.0",
    settings: null,
    existing: {
      settingsFile: false,
      installRecord: false,
      currentLink: false,
      previousLink: false,
      releases: 0,
      contracts: 0,
      unitFile: false,
      unitKnown: false,
      backupService: false,
      backupTimer: false,
      backupDropIn: false,
      uninstalledRecord: false,
    },
    state: { path: HOME + "/.deckterm", kind: "missing", deckTermFiles: [], entries: 0 },
    existingRoots: [HOME],
    noNewPrivilegesDropIns: [],
    folders: [],
    realPaths: { state: null, releasesDir: null, current: null, previous: null },
    record: null,
    uninstalled: null,
  };
  return { ...base, ...over, existing: { ...base.existing, ...existing } };
}

/** After the root step: lingering on, the user manager reachable, tmux there. */
const afterRootStep: Partial<InstallFacts> = {
  userManager: true,
  linger: true,
  needrestartInstalled: true,
  tmux: { path: "/usr/bin/tmux", versionOutput: "tmux 3.4" },
};

function printed(plan: InstallPlan, facts: InstallFacts): string {
  return [...formatPlan(plan, facts), ...(plan.status === "ready" ? plan.finalLines : [])].join("\n");
}

function planFor(facts: InstallFacts): InstallPlan {
  return planInstall(facts, parseArgs(installerArgs({ origin: PUBLIC_ORIGIN, team: TEAM, aud: AUD })));
}

describe("running commands as the new account", () => {
  test("sudo -n -u <account>, a clean environment and the runtime folder of the account's own systemd", () => {
    const argv = accountArgv(ACCOUNT, ["systemctl", "--user", "show-environment"], { cwd: SOURCE });
    expect(argv.slice(0, 9)).toEqual(["sudo", "-n", "-u", SERVICE_ACCOUNT, "--", "env", "-i", "-C", SOURCE]);
    expect(argv).toContain("HOME=" + HOME);
    expect(argv).toContain("XDG_RUNTIME_DIR=/run/user/1001");
    expect(argv.slice(-3)).toEqual(["systemctl", "--user", "show-environment"]);
    expect(argv.some((a) => a.startsWith("DBUS_") || a.startsWith("BUN_"))).toBe(false);
  });

  test("extra variables are added; root, a bad uid, a relative home and a line break are refused", () => {
    expect(accountArgv(ACCOUNT, ["true"], { env: { PORT: "4300" } })).toContain("PORT=4300");
    expect(() => accountArgv({ ...ACCOUNT, name: "root" }, ["true"])).toThrow();
    expect(() => accountArgv({ ...ACCOUNT, uid: 0 }, ["true"])).toThrow();
    expect(() => accountArgv({ ...ACCOUNT, home: "home/x" }, ["true"])).toThrow();
    expect(() => accountArgv(ACCOUNT, ["true"], { env: { X: "a\nb" } })).toThrow();
    expect(() => accountArgv(ACCOUNT, [])).toThrow();
  });
});

describe("the job follows the guide", () => {
  const guide = readFileSync(join(repoRoot, "docs", "install-dedicated-server.md"), "utf8");

  test("the Bun command is the guide's, for the version in .bun-version", () => {
    const command = documentedBunCommand(readFileSync(join(repoRoot, ".bun-version"), "utf8"));
    expect(command).toBe('curl -fsSL https://bun.com/install | bash -s "bun-v1.4.5"');
    expect(guide.includes(command)).toBe(true);
    expect(() => documentedBunCommand("latest")).toThrow();
  });

  test("the Bun command gets one more attempt when the first fails or times out, and the job log says why", async () => {
    const command = documentedBunCommand("1.4.5\n");
    // Each attempt is the documented command itself, unchanged, under timeout(1).
    expect(S.bunAttemptArgv(command)).toEqual(["timeout", "--kill-after=5", "55", "bash", "-c", command]);
    // Two attempts and the version check fit the step's own limit.
    expect(2 * S.BUN_ATTEMPT_RUNNER_MS).toBeLessThan(S.BUN_STEP_LIMIT_SECONDS * 1000);
    for (const id of ["02", "S02", "R02", "G02"]) {
      const p = [...PHASES, ...S.SIGNIN_PHASES, ...S.RESTORE_PHASES, ...S.GUIDE_PHASES].find((q) => q.id === id)!;
      expect([id, p.limitSeconds]).toEqual([id, S.BUN_STEP_LIMIT_SECONDS]);
    }
    const runWith = async (codes: number[], landed: boolean[] = codes.map((code) => code === 0)) => {
      const said: string[] = [];
      const seen: Array<[string[], number]> = [];
      const r = await S.installBunWithOneRetry(
        command,
        async (argv, timeoutMs) => {
          seen.push([argv, timeoutMs]);
          return { code: codes[seen.length - 1]!, out: "curl: (28) Operation timed out\n" };
        },
        async () => landed[seen.length - 1]!,
        (line) => said.push(line),
      );
      return { code: r.code, attempts: r.attempts, said, timeouts: seen.map(([, t]) => t) };
    };
    expect(await runWith([0])).toEqual({ code: 0, attempts: 1, said: [], timeouts: [S.BUN_ATTEMPT_RUNNER_MS] });
    const retried = await runWith([124, 0]);
    expect(retried.attempts).toBe(2);
    expect(retried.code).toBe(0);
    expect(retried.said).toEqual([
      'the first attempt of the documented Bun command failed (it did not finish within 55 seconds and was stopped; its last line: "curl: (28) Operation timed out"); trying it once more',
    ]);
    const twice = await runWith([1, 1]);
    expect(twice.code).toBe(1);
    expect(twice.said[1]).toStartWith("the second attempt failed too (it exited with 1;");
    // The pipe exits 0 when its curl fails fast (bash reads an empty script):
    // no program, so that attempt failed too.
    const empty = await runWith([0, 0], [false, true]);
    expect({ code: empty.code, attempts: empty.attempts, lines: empty.said.length }).toEqual({ code: 0, attempts: 2, lines: 1 });
    expect(empty.said[0]).toStartWith("the first attempt of the documented Bun command failed (it exited with 0 but ~/.bun/bin/bun is not there;");
  });

  test("the guide names what the job had to do on its own (account, unzip, reaching the account's systemd)", () => {
    for (const line of ["sudo useradd --create-home --shell /bin/bash deckterm", "unzip", "XDG_RUNTIME_DIR=/run/user/"]) {
      expect([line, guide.includes(line)]).toEqual([line, true]);
    }
  });

  test("the test's values pass the installer's refusals honestly", () => {
    for (const value of [PUBLIC_ORIGIN, TEAM, AUD]) {
      expect(isPlaceholderValue(value)).toBe(false);
      expect(forbiddenCharacter(value)).toBeNull();
    }
    expect(PUBLIC_ORIGIN.endsWith(".test")).toBe(true);
    expect(AUD).toMatch(/^[A-Za-z0-9]{16,256}$/);
    expect(() => testAudience(new Uint8Array(4))).toThrow();
    const flags = parseArgs(installerArgs({ origin: PUBLIC_ORIGIN, team: TEAM, aud: AUD }));
    expect(flags).toMatchObject({ mode: "install", publicOrigin: PUBLIC_ORIGIN, cfTeam: TEAM, cfAud: AUD });
    expect(flags.publishMode).toBeUndefined(); // the default, cloudflare-access
    expect(planFor(freshFacts(afterRootStep)).status).toBe("ready");
  });
});

describe("reading what the installer prints", () => {
  test("before the root step: only the missing user manager is refused, and the person's two lines are read back", () => {
    const facts = freshFacts();
    const plan = planFor(facts);
    const output = printed(plan, facts);
    expect(refusalLines(output).length).toBeGreaterThan(0);
    expect(refusalLines(output).every((line) => NO_USER_MANAGER_YET.test(line))).toBe(true);
    const root = printedRootStep(output);
    expect(plan.status === "refused" && plan.rootStep?.personLines).toEqual(root.lines);
    expect(root.lines).toEqual([
      "sudo install -o root -g root -m 0700 " + SOURCE + "/scripts/install-root.sh /root/deckterm-install-root.sh",
      "sudo bash /root/deckterm-install-root.sh --user " + SERVICE_ACCOUNT,
    ]);
    expect(root).toMatchObject({ script: SOURCE + "/scripts/install-root.sh", user: SERVICE_ACCOUNT });
  });

  test("a logged-in person's run (user manager there) prints the same two lines with no refusal", () => {
    const facts = freshFacts({ userManager: true });
    const plan = planFor(facts);
    expect(plan.status).toBe("root-step-needed");
    expect(refusalLines(printed(plan, facts))).toEqual([]);
    expect(printedRootStep(printed(plan, facts)).user).toBe(SERVICE_ACCOUNT);
  });

  test("a root-step line of any other shape is never accepted", () => {
    const output = printed(planFor(freshFacts()), freshFacts());
    const tampered = [
      output.replace("--user " + SERVICE_ACCOUNT, "--user " + SERVICE_ACCOUNT + "; id"),
      output.replace("/root/deckterm-install-root.sh\n", "/tmp/x.sh\n"),
      output.replace("-m 0700", "-m 0777"),
      output.replace("then run the copy:", "then run it:"),
    ];
    for (const text of tampered) expect(() => printedRootStep(text)).toThrow();
  });

  test("the printed token command is the installer's own, and nothing else is accepted", () => {
    const facts = freshFacts(afterRootStep);
    const plan = planFor(facts);
    expect(plan.status).toBe("ready");
    const command = printedTokenCommand(printed(plan, facts));
    expect(command).toBe(tokenCommand(layoutFor(HOME), HOME));
    expect(() => printedTokenCommand(printed(plan, facts).replace("--show", "--show; id"))).toThrow();
    expect(() => printedTokenCommand("DeckTerm is installed")).toThrow();
  });

  test("a second run on the installed host and a run on a host with unrecorded state print what steps 17 and 18 expect", () => {
    const installed = freshFacts(afterRootStep, { installRecord: true, settingsFile: true, currentLink: true, unitFile: true });
    expect(printed(planFor(installed), installed).startsWith("Nothing to do")).toBe(true);
    const unrecorded = freshFacts(
      { ...afterRootStep, state: { path: HOME + "/.deckterm", kind: "folder", deckTermFiles: ["deckterm.db"], entries: 3 } },
      { settingsFile: true, currentLink: true, unitFile: true, releases: 1, contracts: 1 },
    );
    const output = printed(planFor(unrecorded), unrecorded);
    expect(output).toContain("refused, nothing was changed");
    expect(refusalLines(output).some((line) => line.includes("already holds DeckTerm state"))).toBe(true);
  });

  test("the token is read from setup-token.ts --show output on a terminal (carriage returns, colours)", () => {
    const output =
      "New one-time setup token written. The previous token no longer works.\r\n" +
      "  File:        " + HOME + "/.deckterm/bootstrap-token\r\n" +
      "  Valid until: 2026-12-12T05:00:00.000Z\r\n" +
      "  Token:       \x1b[1m" + TOKEN + "\x1b[0m\r\n" +
      "Paste it into DeckTerm's setup card to become the server's first owner.\r\n";
    expect(shownToken(output)).toBe(TOKEN);
    expect(shownToken(output.replace(/ {2}Token:[^\n]*\n/, ""))).toBeNull();
    expect(shownToken("  Token:       short\n")).toBeNull();
  });
});

describe("looking for the token where it must not be", () => {
  test("the whole token and either half are found; the result names traces, never the value", () => {
    expect(secretTraces("all clear", TOKEN)).toEqual([]);
    expect(secretTraces("x " + TOKEN + " y", TOKEN)).toEqual([
      "the whole token",
      "the first half of the token",
      "the second half of the token",
    ]);
    expect(secretTraces("cut at the edge: " + TOKEN.slice(0, 16) + "\n", TOKEN)).toEqual(["the first half of the token"]);
    expect(secretTraces(TOKEN.slice(16), TOKEN)).toEqual(["the second half of the token"]);
    expect(secretTraces("x " + TOKEN, TOKEN).join(" ")).not.toContain(TOKEN.slice(0, 8));
    expect(() => secretTraces("x", "short")).toThrow();
  });

  test("redaction removes every trace, and is a no-op before a token exists", () => {
    const text = "a " + TOKEN + " b " + TOKEN.slice(16) + " c";
    expect(secretTraces(redact(text, TOKEN), TOKEN)).toEqual([]);
    expect(redact(text, null)).toBe(text);
  });

  test("journal entries are read whether journald stored the message as text or as bytes", () => {
    const bytes = Array.from(new TextEncoder().encode("\x1b[32mtoken " + TOKEN + "\x1b[0m"));
    const lines = [
      JSON.stringify({ MESSAGE: "plain line", _UID: "1001" }),
      JSON.stringify({ MESSAGE: bytes, _SYSTEMD_USER_UNIT: "deckterm.service" }),
      "",
      "not json " + TOKEN.slice(0, 16),
    ].join("\n");
    const messages = journalMessages(lines);
    expect(messages).toContain("plain line");
    expect(messages.some((m) => m.includes(TOKEN))).toBe(true);
    expect(messages).toContain("not json " + TOKEN.slice(0, 16));
    // The raw JSON alone would miss the byte-array message.
    expect(lines.includes(TOKEN)).toBe(false);
    expect(secretTraces(messages.join("\n"), TOKEN)).toContain("the whole token");
  });
});

describe("the test-only drop-in", () => {
  const values = {
    preloadPath: HOME + "/.deckterm-e2e-test-only/jwks-redirect-preload.ts",
    caCertPath: HOME + "/.deckterm-e2e-test-only/mock-edge-ca.pem",
    jwksFrom: "https://deckterm-e2e.cloudflareaccess.com/cdn-cgi/access/certs",
    jwksTo: "https://127.0.0.1:40123/cdn-cgi/access/certs",
  };

  test("says it is test scaffolding and passes the preload as one word", () => {
    const text = testOnlyDropIn(values);
    expect(text.startsWith("# TEST SCAFFOLDING")).toBe(true);
    expect(text).toContain("[Service]\n");
    expect(text).toContain("Environment=BUN_OPTIONS=--preload=" + values.preloadPath + "\n");
    expect(text).toContain("Environment=NODE_EXTRA_CA_CERTS=" + values.caCertPath + "\n");
    expect(text).toContain("Environment=DECKTERM_E2E_JWKS_FROM=" + values.jwksFrom + "\n");
    expect(text).toContain("Environment=DECKTERM_E2E_JWKS_TO=" + values.jwksTo + "\n");
    expect(text).not.toContain("NODE_TLS_REJECT_UNAUTHORIZED");
  });

  test("refuses a space, a systemd specifier or a relative path", () => {
    expect(() => testOnlyDropIn({ ...values, preloadPath: "/a b/p.ts" })).toThrow();
    expect(() => testOnlyDropIn({ ...values, caCertPath: "/%h/ca.pem" })).toThrow();
    expect(() => testOnlyDropIn({ ...values, preloadPath: "p.ts" })).toThrow();
  });
});

describe("talking to a terminal", () => {
  test("the echo probe's answer differs from its typed line", () => {
    const probe = echoProbe("first");
    expect(probe.command.includes(probe.expected)).toBe(false);
    expect(probe.expected).toBe("fresh-install-first-42");
    expect(() => echoProbe("a b")).toThrow();
  });

  test("frames: raw output is kept, control frames are dropped, output events are unwrapped", () => {
    expect(frameText("hello")).toBe("hello");
    expect(frameText(new TextEncoder().encode("bytes").buffer)).toBe("bytes");
    expect(frameText(JSON.stringify({ type: "pong" }))).toBe("");
    expect(frameText(JSON.stringify({ type: "terminal_event", kind: "output", data: "out" }))).toBe("out");
    expect(frameText("{not json")).toBe("{not json");
    expect(frameText(42)).toBe("");
  });
});

describe("the steps", () => {
  test("01 to 21 in order, each named once, inside the job's 20 minutes", () => {
    expect(PHASES.map((p) => p.id)).toEqual(Array.from({ length: 21 }, (_, i) => String(i + 1).padStart(2, "0")));
    expect(new Set(PHASES.map((p) => p.title)).size).toBe(PHASES.length);
    for (const p of [PREFLIGHT, ...PHASES]) expect(p.expectedSeconds).toBeLessThanOrEqual(p.limitSeconds);
    const limits = [PREFLIGHT, ...PHASES].reduce((sum, p) => sum + p.limitSeconds, 0);
    expect(limits + JOB_OVERHEAD_SECONDS).toBeLessThanOrEqual(JOB_LIMIT_SECONDS);
    expect(listSteps().at(-1)).toContain("inside the job's 20 min");
  });

  test("the privileged test defines every step once, in the plan's order", () => {
    const source = readFileSync(join(import.meta.dir, "fresh-install.e2e.test.ts"), "utf8");
    const order = [...source.matchAll(/^step\("(\d{2})"/gm)].map((m) => m[1]);
    expect(order).toEqual(PHASES.map((p) => p.id));
  });

  test("the CI job runs run.sh with the plan's runner, dependency and time limit", () => {
    const ci = readFileSync(join(repoRoot, ".github", "workflows", "ci.yml"), "utf8");
    const start = ci.indexOf("\n  fresh-install:\n");
    expect(start).toBeGreaterThan(0);
    const rest = ci.slice(start + 1);
    const next = rest.slice(1).search(/\n {2}[a-z][\w-]*:\n/);
    const job = next < 0 ? rest : rest.slice(0, next + 1);
    expect(job).toContain("needs: unit");
    expect(job).toContain("runs-on: ubuntu-24.04");
    expect(job).toContain("timeout-minutes: " + JOB_LIMIT_SECONDS / 60);
    expect(job).toContain("run: bash scripts/fresh-install-e2e/run.sh");
    // The root step installs tmux; the job must not do it for the installer.
    expect(job).not.toContain("apt-get");
  });
});

describe("the test census", () => {
  test("skips the privileged fresh-install test but still counts its helper test", async () => {
    const root = mkdtempSync(join(tmpdir(), "fresh-census-"));
    try {
      const files = [
        "scripts/fresh-install-e2e/fresh-install.e2e.test.ts",
        "scripts/fresh-install-e2e/steps.test.ts",
        "scripts/isolation-e2e/alice-bob.e2e.test.ts",
        "backend/a.test.ts",
      ];
      for (const file of files) {
        mkdirSync(dirname(join(root, file)), { recursive: true });
        writeFileSync(join(root, file), "");
      }
      mkdirSync(join(root, "web"));
      writeFileSync(join(root, "package.json"), JSON.stringify({ scripts: { "test:unit": "bun test ./backend/a.test.ts", "test:push": "" } }));
      expect(await uncoveredTests(root)).toEqual(["scripts/fresh-install-e2e/steps.test.ts"]);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});

// Installer slice 15: the company sign-in pass (job fresh-install-signin).
describe("the company sign-in pass (installer slice 15)", () => {
  const tenant = "5d0c9e3a-7b21-4f6e-9a8d-2c4b6e8f0a13";
  const client = "b7e1a2c3-4d5f-4061-8a7b-9c0d1e2f3a4b";
  const keyFile = HOME + "/" + S.SIGN_IN_FILES_FOLDER + "/" + S.SIGN_IN_KEY_FILE;
  const certFile = HOME + "/" + S.SIGN_IN_FILES_FOLDER + "/" + S.SIGN_IN_CERT_FILE;
  const signinArgs = () => S.signinInstallerArgs({ origin: PUBLIC_ORIGIN, tenant, client, keyFile, certFile });
  const checked = { companySignIn: { problems: [] } } as Partial<InstallFacts>;

  test("its steps S01 to S21, each named once, inside its own job's 20 minutes", () => {
    expect(S.SIGNIN_PHASES.map((p) => p.id)).toEqual(Array.from({ length: 21 }, (_, i) => "S" + String(i + 1).padStart(2, "0")));
    expect(new Set(S.SIGNIN_PHASES.map((p) => p.title)).size).toBe(S.SIGNIN_PHASES.length);
    for (const p of S.SIGNIN_PHASES) expect(p.expectedSeconds).toBeLessThanOrEqual(p.limitSeconds);
    const limits = [PREFLIGHT, ...S.SIGNIN_PHASES].reduce((sum, p) => sum + p.limitSeconds, 0);
    expect(limits + JOB_OVERHEAD_SECONDS).toBeLessThanOrEqual(JOB_LIMIT_SECONDS);
    expect(S.listSigninSteps().at(-1)).toContain("fresh-install-signin");
    expect(S.listSigninSteps().at(-1)).toContain("inside the job's 20 min");
    expect(() => S.signinPhase("S99")).toThrow();
  });

  test("the privileged sign-in test defines every step once, in order", () => {
    const source = readFileSync(join(import.meta.dir, "signin.e2e.test.ts"), "utf8");
    expect([...source.matchAll(/^step\("(S\d{2})"/gm)].map((m) => m[1])).toEqual(S.SIGNIN_PHASES.map((p) => p.id));
    // Armed by its own mark, so run.sh without --signin never starts it.
    expect(source).toContain('process.env.FRESH_INSTALL_E2E === "signin"');
  });

  test("a second CI job runs run.sh --signin on its own machine, with the first job's runner, dependency and time limit", () => {
    const ci = readFileSync(join(repoRoot, ".github", "workflows", "ci.yml"), "utf8");
    const start = ci.indexOf("\n  fresh-install-signin:\n");
    expect(start).toBeGreaterThan(0);
    const rest = ci.slice(start + 1);
    const next = rest.slice(1).search(/\n {2}[a-z][\w-]*:\n/);
    const job = next < 0 ? rest : rest.slice(0, next + 1);
    expect(job).toContain("needs: unit");
    expect(job).toContain("runs-on: ubuntu-24.04");
    expect(job).toContain("timeout-minutes: " + JOB_LIMIT_SECONDS / 60);
    expect(job).toContain("run: bash scripts/fresh-install-e2e/run.sh --signin");
    expect(job).not.toContain("apt-get");
  });

  test("run.sh --signin outside CI refuses as the first pass does; an unknown argument gets the usage line", () => {
    // A clean environment: never GITHUB_ACTIONS, so nothing privileged can start.
    const env = { PATH: "/usr/bin:/bin", HOME: "/nonexistent", LANG: "C.UTF-8" };
    const signin = Bun.spawnSync(["bash", join(import.meta.dir, "run.sh"), "--signin"], { env });
    expect(signin.exitCode).toBe(1);
    expect(signin.stderr.toString()).toContain("throwaway GitHub-hosted machine");
    const bogus = Bun.spawnSync(["bash", join(import.meta.dir, "run.sh"), "--signin", "--extra"], { env });
    expect(bogus.exitCode).toBe(2);
    expect(bogus.stderr.toString()).toContain("--signin");
  });

  test("the installer's company sign-in output is what the test reads: the root step before it, the token command after", () => {
    const before = freshFacts(checked);
    const refused = planInstall(before, parseArgs(signinArgs()));
    const out = printed(refused, before);
    expect(refusalLines(out).every((line) => NO_USER_MANAGER_YET.test(line))).toBe(true);
    expect(printedRootStep(out).user).toBe(SERVICE_ACCOUNT);
    const after = freshFacts({ ...afterRootStep, ...checked });
    const plan = planInstall(after, parseArgs(signinArgs()));
    expect(plan.status).toBe("ready");
    expect(printedTokenCommand(printed(plan, after))).toBe(tokenCommand(layoutFor(HOME), HOME));
    expect(printed(plan, after)).toContain("installed and running with company sign-in");
  });

  test("the test's values pass the installer's refusals honestly, and the key lies where the guide puts it", () => {
    for (const value of [tenant, client, keyFile, certFile]) {
      expect(isPlaceholderValue(value)).toBe(false);
      expect(forbiddenCharacter(value)).toBeNull();
    }
    expect(parseArgs(signinArgs())).toMatchObject({ entraTenant: tenant, entraClientId: client, entraKeyFile: keyFile, entraCertFile: certFile });
    expect(keyFile.startsWith(HOME + "/.config/deckterm/")).toBe(true);
  });

  test("the key commands are the install guide's own", () => {
    const guide = readFileSync(join(repoRoot, "docs", "install-dedicated-server.md"), "utf8");
    const commands = S.signInKeyCommands();
    for (const part of [
      "install -d -m 0700 ~/.config/deckterm",
      'openssl req -x509 -newkey rsa:3072 -noenc -days 365 -subj "/CN=DeckTerm sign-in"',
      "-keyout deckterm-oidc-key.pem -out deckterm-oidc-cert.pem",
      "chmod 600 deckterm-oidc-key.pem",
    ]) {
      expect([part, commands.includes(part), guide.includes(part)]).toEqual([part, true, true]);
    }
  });

  test("the test-only drop-in says it is scaffolding and takes only a loopback stand-in and an absolute preload", () => {
    const text = S.signinTestOnlyDropIn({ preloadPath: HOME + "/.deckterm-e2e-test-only/entra-redirect-preload.ts", standIn: "http://127.0.0.1:41234" });
    expect(text.startsWith("# TEST SCAFFOLDING")).toBe(true);
    expect(text).toContain("Environment=BUN_OPTIONS=--preload=" + HOME + "/.deckterm-e2e-test-only/entra-redirect-preload.ts\n");
    expect(text).toContain("Environment=DECKTERM_E2E_ENTRA_TO=http://127.0.0.1:41234\n");
    expect(() => S.signinTestOnlyDropIn({ preloadPath: "p.ts", standIn: "http://127.0.0.1:1" })).toThrow();
    expect(() => S.signinTestOnlyDropIn({ preloadPath: "/a/p.ts", standIn: "https://login.example.test" })).toThrow();
    expect(() => S.signinTestOnlyDropIn({ preloadPath: "/a/p.ts", standIn: "http://10.0.0.1:80" })).toThrow();
  });

  test("addresses: Entra's go to the stand-in, the public origin's to the service; anything else is refused", () => {
    expect(S.viaStandIn("https://login.microsoftonline.com/t/oauth2/v2.0/authorize?a=1", "http://127.0.0.1:4000")).toBe("http://127.0.0.1:4000/t/oauth2/v2.0/authorize?a=1");
    expect(() => S.viaStandIn("https://login.microsoftonline.com.evil.test/x", "http://127.0.0.1:4000")).toThrow();
    expect(S.viaService(PUBLIC_ORIGIN + "/auth/callback?code=c&state=s", PUBLIC_ORIGIN, "http://127.0.0.1:4173")).toBe("http://127.0.0.1:4173/auth/callback?code=c&state=s");
    expect(() => S.viaService("https://other.test/auth/callback", PUBLIC_ORIGIN, "http://127.0.0.1:4173")).toThrow();
    expect(() => S.viaService(PUBLIC_ORIGIN + ".evil.test/x", PUBLIC_ORIGIN, "http://127.0.0.1:4173")).toThrow();
  });

  test("cookies are kept as a browser keeps them: set, replaced, removed by an empty value or Max-Age=0", () => {
    const jar = new Map<string, string>();
    S.applySetCookies(jar, ["__Host-deckterm_signin=abc; Max-Age=600; Path=/; HttpOnly; Secure; SameSite=Lax"]);
    S.applySetCookies(jar, ["__Host-deckterm_session=s1; Max-Age=43200; Path=/", "__Host-deckterm_signin=; Max-Age=0; Path=/"]);
    expect([...jar]).toEqual([["__Host-deckterm_session", "s1"]]);
    S.applySetCookies(jar, ["__Host-deckterm_session=s2; Path=/", "bad-header-without-value"]);
    expect(S.cookieHeader(jar)).toBe("__Host-deckterm_session=s2");
    S.applySetCookies(jar, ["__Host-deckterm_session=gone; max-age=0"]);
    expect(jar.size).toBe(0);
  });

  test("the key's body lines are found for the leak check; its header and footer are not among them", async () => {
    const credential = await createTestClientCredential();
    const lines = S.keyBodyLines(credential.privateKeyPem);
    expect(lines.length).toBeGreaterThan(10);
    expect(lines.every((line) => credential.privateKeyPem.includes(line))).toBe(true);
    // The header and the footer are the two lines with dashes. A body line is base64 and may
    // hold the letters "END" by chance, so the words are not what tells them apart.
    const marks = credential.privateKeyPem.split("\n").map((line) => line.trim()).filter((line) => line.startsWith("-----"));
    expect(marks.length).toBe(2);
    expect(lines.some((line) => marks.includes(line) || line.includes("-"))).toBe(false);
    expect(S.keyBodyLines(credential.certificatePem).some((line) => lines.includes(line))).toBe(false);
  });

  test("a body line that happens to hold the words of the header is still a body line", () => {
    const body = ["ENDBEGIN".padEnd(64, "A"), "xENDx".padEnd(64, "b")];
    expect(S.keyBodyLines(["----- a line with dashes -----", ...body, ""].join("\n"))).toEqual(body);
  });

  test("the preload sends exactly Entra's address to a loopback stand-in, and nothing else anywhere", () => {
    const to = "http://127.0.0.1:41234";
    expect(redirectedEntraUrl("https://login.microsoftonline.com/t/v2.0/.well-known/openid-configuration", to)).toBe(to + "/t/v2.0/.well-known/openid-configuration");
    expect(redirectedEntraUrl("https://login.microsoftonline.com.evil.test/t", to)).toBeNull();
    expect(redirectedEntraUrl("https://graph.microsoft.com/v1.0/me", to)).toBeNull();
    expect(redirectedEntraUrl("http://login.microsoftonline.com/t", to)).toBeNull();
    for (const bad of [undefined, "", "https://127.0.0.1:1", "http://10.0.0.1:80", "http://127.0.0.1:1/x"]) {
      expect(redirectedEntraUrl("https://login.microsoftonline.com/t", bad)).toBeNull();
    }
  });
});

describe("the restore pass (restore R2)", () => {
  test("its steps R01 to R16, each named once, inside its own job's 25 minutes", () => {
    expect(S.RESTORE_PHASES.map((p) => p.id)).toEqual(Array.from({ length: 16 }, (_, i) => "R" + String(i + 1).padStart(2, "0")));
    expect(new Set(S.RESTORE_PHASES.map((p) => p.title)).size).toBe(S.RESTORE_PHASES.length);
    for (const p of S.RESTORE_PHASES) expect(p.expectedSeconds).toBeLessThanOrEqual(p.limitSeconds);
    const limits = [PREFLIGHT, ...S.RESTORE_PHASES].reduce((sum, p) => sum + p.limitSeconds, 0);
    expect(limits + JOB_OVERHEAD_SECONDS).toBeLessThanOrEqual(S.RESTORE_JOB_LIMIT_SECONDS);
    expect(S.listRestoreSteps().at(-1)).toContain("fresh-install-restore");
    expect(S.listRestoreSteps().at(-1)).toContain("inside the job's 25 min");
    expect(() => S.restorePhase("R99")).toThrow();
  });

  test("the privileged restore test defines every step once, in order, and is armed only by its own mark", () => {
    const source = readFileSync(join(import.meta.dir, "restore.e2e.test.ts"), "utf8");
    expect([...source.matchAll(/^step\("(R\d{2})"/gm)].map((m) => m[1])).toEqual(S.RESTORE_PHASES.map((p) => p.id));
    expect(source).toContain('process.env.FRESH_INSTALL_E2E === "restore"');
  });

  test("a third CI job runs run.sh --restore on its own machine, with its own 25-minute limit", () => {
    const ci = readFileSync(join(repoRoot, ".github", "workflows", "ci.yml"), "utf8");
    const start = ci.indexOf("\n  fresh-install-restore:\n");
    expect(start).toBeGreaterThan(0);
    const rest = ci.slice(start + 1);
    const next = rest.slice(1).search(/\n {2}[a-z][\w-]*:\n/);
    const job = next < 0 ? rest : rest.slice(0, next + 1);
    expect(job).toContain("needs: unit");
    expect(job).toContain("runs-on: ubuntu-24.04");
    expect(job).toContain("timeout-minutes: " + S.RESTORE_JOB_LIMIT_SECONDS / 60);
    expect(job).toContain("run: bash scripts/fresh-install-e2e/run.sh --restore");
    expect(job).not.toContain("apt-get");
  });

  test("run.sh --restore outside CI refuses as the other passes do; an extra argument gets the usage line", () => {
    const env = { PATH: "/usr/bin:/bin", HOME: "/nonexistent", LANG: "C.UTF-8" };
    const restore = Bun.spawnSync(["bash", join(import.meta.dir, "run.sh"), "--restore"], { env });
    expect(restore.exitCode).toBe(1);
    expect(restore.stderr.toString()).toContain("throwaway GitHub-hosted machine");
    const bogus = Bun.spawnSync(["bash", join(import.meta.dir, "run.sh"), "--restore", "--extra"], { env });
    expect(bogus.exitCode).toBe(2);
    expect(bogus.stderr.toString()).toContain("--restore");
  });

  test("the job runs the guide's restore command, from a set in ~/deckterm-restore/backups/ only", () => {
    const guide = readFileSync(join(repoRoot, "docs", "install-dedicated-server.md"), "utf8");
    for (const line of ["## 3. Backups and restore", "### Restore on a new machine", S.GUIDE_RESTORE_LINE, "systemctl --user stop deckterm.service"]) {
      expect([line, guide.includes(line)]).toEqual([line, true]);
    }
    const manifest = HOME + "/" + S.RESTORE_FOLDER + "/backups/deckterm-20261212T100000Z.manifest.json";
    expect(S.restoreCommand(HOME, manifest)).toEqual([
      HOME + "/.bun/bin/bun",
      "--env-file=" + HOME + "/apps/deckterm/shared/.env",
      "scripts/restore-state.ts",
      "new-machine",
      manifest,
    ]);
    expect(() => S.restoreCommand(HOME, HOME + "/.deckterm/backups/deckterm-20261212T100000Z.manifest.json")).toThrow();
    expect(() => S.restoreCommand(HOME, HOME + "/" + S.RESTORE_FOLDER + "/backups/deckterm-20261212T100000Z.db")).toThrow();
  });

  test("what a restore prints is read back: the backup, the sign-ins it ended and the kept fresh folder", () => {
    // The lines of scripts/restore-state.ts new-machine (backend/restore-state.test.ts checks them there).
    const out = [
      "Restored backup 20261212T100000Z into " + HOME + "/.deckterm.",
      "Ended 1 company sign-in session(s) and removed 0 sign-in(s) in progress: everyone signs in again.",
      "The fresh install's state folder was kept as " + HOME + "/.deckterm.before-restore-20261212T101500Z; delete it once DeckTerm runs with the restored state.",
      "Next: systemctl --user start deckterm.service",
    ].join("\n");
    expect(S.restoredLines(out)).toEqual({
      backupId: "20261212T100000Z",
      sessionsEnded: 1,
      kept: HOME + "/.deckterm.before-restore-20261212T101500Z",
    });
    expect(S.restoredLines("restore-state refused: DeckTerm is running on this state folder; nothing was changed")).toBeNull();
  });
});

// The guided pass (job fresh-install-guide): bash scripts/install.sh --guide
// with the answers piped in.
describe("the guided pass", () => {
  const installSource = readFileSync(join(repoRoot, "scripts", "install.ts"), "utf8");
  const values = {
    origin: PUBLIC_ORIGIN,
    team: S.GUIDE_TEAM,
    aud: AUD,
    tenant: "5d0c9e3a-7b21-4f6e-9a8d-2c4b6e8f0a13",
    client: "b7e1a2c3-4d5f-4061-8a7b-9c0d1e2f3a4b",
    home: HOME,
  };
  const WAY_NAMES: S.GuideWay[] = ["access", "tunnel", "entra"];

  test("its steps G01 to G12, each named once, inside its own job's 20 minutes", () => {
    expect(S.GUIDE_PHASES.map((p) => p.id)).toEqual(Array.from({ length: 12 }, (_, i) => "G" + String(i + 1).padStart(2, "0")));
    expect(new Set(S.GUIDE_PHASES.map((p) => p.title)).size).toBe(S.GUIDE_PHASES.length);
    for (const p of S.GUIDE_PHASES) expect(p.expectedSeconds).toBeLessThanOrEqual(p.limitSeconds);
    const limits = [PREFLIGHT, ...S.GUIDE_PHASES].reduce((sum, p) => sum + p.limitSeconds, 0);
    expect(limits + JOB_OVERHEAD_SECONDS).toBeLessThanOrEqual(S.GUIDE_JOB_LIMIT_SECONDS);
    expect(S.listGuideSteps().at(-1)).toContain("fresh-install-guide");
    expect(S.listGuideSteps().at(-1)).toContain("inside the job's 20 min");
    expect(() => S.guidePhase("G99")).toThrow();
  });

  test("the privileged guided test defines every step once, in order, and is armed only by its own mark", () => {
    const source = readFileSync(join(import.meta.dir, "guide.e2e.test.ts"), "utf8");
    expect([...source.matchAll(/^step\("(G\d{2})"/gm)].map((m) => m[1])).toEqual(S.GUIDE_PHASES.map((p) => p.id));
    expect(source).toContain('process.env.FRESH_INSTALL_E2E === "guide"');
  });

  test("a fourth CI job runs run.sh --guide on its own machine, with the first job's runner, dependency and time limit", () => {
    const ci = readFileSync(join(repoRoot, ".github", "workflows", "ci.yml"), "utf8");
    const start = ci.indexOf("\n  fresh-install-guide:\n");
    expect(start).toBeGreaterThan(0);
    const rest = ci.slice(start + 1);
    const next = rest.slice(1).search(/\n {2}[a-z][\w-]*:\n/);
    const job = next < 0 ? rest : rest.slice(0, next + 1);
    expect(job).toContain("needs: unit");
    expect(job).toContain("runs-on: ubuntu-24.04");
    expect(job).toContain("timeout-minutes: " + S.GUIDE_JOB_LIMIT_SECONDS / 60);
    expect(job).toContain("run: bash scripts/fresh-install-e2e/run.sh --guide");
    expect(job).toContain("if: failure()");
    // The root step installs tmux; the job must not do it for the installer.
    expect(job).not.toContain("apt-get");
  });

  test("run.sh --guide outside CI refuses as the other passes do; an extra argument gets the usage line", () => {
    const env = { PATH: "/usr/bin:/bin", HOME: "/nonexistent", LANG: "C.UTF-8" };
    const guided = Bun.spawnSync(["bash", join(import.meta.dir, "run.sh"), "--guide"], { env });
    expect(guided.exitCode).toBe(1);
    expect(guided.stderr.toString()).toContain("throwaway GitHub-hosted machine");
    const bogus = Bun.spawnSync(["bash", join(import.meta.dir, "run.sh"), "--guide", "--extra"], { env });
    expect(bogus.exitCode).toBe(2);
    expect(bogus.stderr.toString()).toContain("--guide");
  });

  test("the sentences and questions the pass reads are the installer's own, word for word", () => {
    for (const line of [S.GUIDE_COMMAND_INTRO, S.GUIDE_INSTALL_NOW, S.GUIDE_NOTHING_INSTALLED, S.GUIDE_INSTALLING, S.GUIDE_NOT_ACCEPTED, S.INSTALLED_AND_RUNNING]) {
      expect([line, installSource.includes(line)]).toEqual([line, true]);
    }
    for (const way of WAY_NAMES) {
      for (const prompt of S.guideCase(way, values).prompts) expect([way, prompt, installSource.includes(prompt)]).toEqual([way, prompt, true]);
    }
    const facts = freshFacts({ userManager: true });
    expect(printed(planFor(facts), facts).split("\n")[0]).toBe(S.PLAN_NOT_READY);
  });

  test("the typed values pass the installer's refusals honestly, and way 1's answers make the first pass's command", () => {
    expect(isPlaceholderValue(S.GUIDE_TEAM)).toBe(false);
    expect(S.GUIDE_TEAM).toMatch(/^[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?$/);
    expect(S.guideCase("access", values).args).toEqual(installerArgs({ origin: PUBLIC_ORIGIN, team: S.GUIDE_TEAM, aud: AUD }));
    for (const way of WAY_NAMES) {
      const c = S.guideCase(way, values);
      expect([way, c.answers.length]).toEqual([way, c.prompts.length]);
      expect(parseArgs(c.args).mode).toBe("install");
    }
    expect(S.guideCase("entra", values).args).toContain(HOME + "/" + S.SIGN_IN_FILES_FOLDER + "/" + S.SIGN_IN_KEY_FILE);
    expect(S.guideInput(["", "a"], "y")).toBe("\na\ny\n");
    expect(S.guideInput(["", "a"])).toBe("\na\n");
    expect(() => S.guideInput(["a\nb"])).toThrow();
    expect(() => S.guideCase("access", { ...values, team: "two words" })).toThrow();
  });

  test("the settings the pass expects are exactly the ones the installer's plan writes for way 1's answers", () => {
    const facts = freshFacts(afterRootStep);
    const plan = planInstall(facts, parseArgs(S.guideCase("access", values).args));
    if (plan.status !== "ready") throw new Error("the plan is " + plan.status);
    const action = plan.steps.map((s) => s.action).find((a) => a.kind === "settings");
    if (!action || action.kind !== "settings") throw new Error("the plan writes no settings file");
    const port = S.plannedRelease(plan.steps.map((s) => s.title))!.port;
    const want = S.guideSettingsExpected({ origin: PUBLIC_ORIGIN, team: S.GUIDE_TEAM, aud: AUD, port, home: HOME });
    expect(action.values).toEqual(want.expected);
    for (const name of want.absent) expect(name in action.values).toBe(false);
  });

  test("reading the plan: its steps, the steps carried out, and the release and ports of the driver's step", () => {
    const facts = freshFacts(afterRootStep);
    const plan = planFor(facts);
    if (plan.status !== "ready") throw new Error("the plan is " + plan.status);
    const titles = plan.steps.map((s) => s.title).filter((t) => !t.startsWith("("));
    expect(S.plannedSteps(formatPlan(plan, facts, true).join("\n"))).toEqual(titles);
    expect(S.plannedRelease(titles)).toEqual({ release: "1.0.0", trialPort: 4273, port: 4173 });
    expect(S.plannedRelease(["Create the state folder (0700)"])).toBeNull();
    expect(S.plannedSteps("no plan here")).toEqual([]);
    expect(S.carriedOutSteps("[1] a\n[deploy] driver line\n[3] out of order\n[2] b\r\n")).toEqual(["a", "b"]);
  });

  test("the command to keep: its folder and options are read back; quotes and shell characters are refused", () => {
    const line = "cd " + SOURCE + " && bash scripts/install.sh --public-origin " + PUBLIC_ORIGIN + " --with-backup";
    expect(S.guideCommand("x\n" + S.GUIDE_COMMAND_INTRO + "\n  " + line + "\n")).toEqual({
      line,
      folder: SOURCE,
      args: ["--public-origin", PUBLIC_ORIGIN, "--with-backup"],
    });
    for (const bad of [line + "; id", line + " $(id)", line.replace("cd " + SOURCE, "cd 'a b'"), line + " | sh", "bash scripts/install.sh --guide"]) {
      expect(() => S.guideCommand(S.GUIDE_COMMAND_INTRO + "\n" + bad + "\n")).toThrow();
    }
    expect(() => S.guideCommand("no command")).toThrow();
    expect(S.lineAfter("a\n  lead  \nnext\n", "lead")).toBe("next");
    expect(S.lineAfter("a\nlead", "lead")).toBeNull();
  });

  test("the questions asked: a missing question, a refused answer and a question nobody answered are named", () => {
    const c = S.guideCase("tunnel", values);
    const asked = c.prompts.map((p) => "\nWhy:\n" + p).join("");
    expect(S.questionProblems(asked, c, null)).toEqual([]);
    expect(S.questionProblems(asked + "\n" + S.GUIDE_INSTALL_NOW, c, S.GUIDE_INSTALL_NOW)).toEqual([]);
    expect(S.questionProblems(asked, c, S.GUIDE_INSTALL_NOW)[0]).toContain("did not ask");
    expect(S.questionProblems(asked.replace("Address: ", "Address: \nNot accepted: no\nAddress: "), c, null)[0]).toContain("did not accept");
    expect(S.questionProblems(asked + "\nThe local port.\nPort [first free]: ", c, null)[0]).toContain("asked more");
    // After a yes the installer's own commands write there too.
    const installing = asked + "\n" + S.GUIDE_INSTALL_NOW + "release driver: Not accepted: is not a question\n";
    expect(S.questionProblems(installing, c, S.GUIDE_INSTALL_NOW, true)).toEqual([]);
    expect(S.questionProblems(installing, c, S.GUIDE_INSTALL_NOW)[0]).toContain("asked more");
  });

  test("the home listing: added, removed and changed paths are named, nothing else", () => {
    const before = "d 700 1001 4096 1.0 /home/deckterm\nf 600 1001 10 2.0 /home/deckterm/a b";
    expect(S.listingDifferences(before, before)).toEqual([]);
    const after = "d 700 1001 4096 3.0 /home/deckterm\nf 600 1001 10 2.0 /home/deckterm/a b\nf 600 1001 1 4.0 /home/deckterm/new";
    expect(S.listingDifferences(before, after)).toEqual(["changed /home/deckterm", "added /home/deckterm/new"]);
    expect(S.listingDifferences(after, before)).toEqual(["changed /home/deckterm", "removed /home/deckterm/new"]);
    expect(S.LISTING_FORMAT).toBe("%y %m %U %s %T@ %p\\n");
  });

  // The real guide and its real line reader, fed the bytes the pass pipes in,
  // on a machine of stand-ins (as scripts/install-guide.test.ts builds it):
  // proves that every answer lands on its question and that the pass's
  // readers understand what the guide prints, without root or a service.
  test("the piped answers of each way are taken at their questions, and the pass reads what the guide prints", async () => {
    const top = mkdtempSync(join(tmpdir(), "guide-pass-"));
    try {
      const user = Bun.spawnSync(["id", "-un"]).stdout.toString().trim();
      const trusted: string[] = [];
      for (let d = realpathSync(tmpdir()); ; d = dirname(d)) {
        trusted.push(d);
        if (d === "/") break;
      }
      const tool = (dir: string, name: string, body: string) => writeFileSync(join(dir, name), "#!/usr/bin/env bash\n" + body + "\n", { mode: 0o755 });
      const box = (name: string, rootStepDone: boolean) => {
        const root = join(top, name);
        const p = { root, home: join(root, "home"), bin: join(root, "bin"), src: join(root, "src"), etc: join(root, "etc") };
        for (const dir of [p.home, p.bin, join(p.src, "scripts"), join(p.src, "deploy", "systemd"), join(p.src, "deploy", "needrestart"), p.etc, join(p.home, ".bun", "bin")]) {
          mkdirSync(dir, { recursive: true, mode: 0o700 });
        }
        const boxLine = 'box=$(cd "$HOME/.." && pwd)';
        tool(p.bin, "systemctl", [
          'case "$*" in',
          '  "--user show-environment") exit 0 ;;',
          '  "--user cat deckterm.service") exit 1 ;;',
          "esac",
          'if [[ "$1 $2" == "--user is-active" ]]; then echo inactive; exit 3; fi',
          "exit 0",
        ].join("\n"));
        tool(p.bin, "loginctl", boxLine + '\n[[ -e "$box/linger" ]] && echo yes || echo no');
        tool(p.bin, "sudo", "exit 1");
        tool(p.bin, "ss", "exit 0");
        tool(p.bin, "tmux", "echo 'tmux 3.4'");
        tool(p.bin, "curl", "exit 1");
        tool(p.bin, "flock", "exit 0");
        tool(p.bin, "rsync", "exit 0");
        tool(join(p.home, ".bun", "bin"), "bun", "echo " + readFileSync(join(repoRoot, ".bun-version"), "utf8").trim());
        for (const rel of [".bun-version", "package.json", "deploy/systemd/deckterm.service", "deploy/systemd/deckterm-backup.service", "deploy/systemd/deckterm-backup.timer", "deploy/needrestart/deckterm.conf", "scripts/install-root.sh"]) {
          copyFileSync(join(repoRoot, rel), join(p.src, rel));
        }
        // The release driver's stand-in: what the installer checks after it.
        tool(join(p.src, "scripts"), "deploy_release.sh", [
          "set -euo pipefail",
          "for id; do :; done",
          'mkdir -p "$RELEASES_DIR/$id" "$SCHEMA_CONTRACTS_DIR"',
          'ln -s "$RELEASES_DIR/$id" "$CURRENT_LINK"',
          "echo '{}' >\"$SCHEMA_CONTRACTS_DIR/$id.json\"",
          "state=$(grep '^DECKTERM_STATE_DIR=' \"$SHARED_ENV\" | cut -d= -f2-)",
          ': >"$state/deckterm.db"',
          'echo "[deploy] stand-in: release $id is serving."',
        ].join("\n"));
        if (rootStepDone) {
          writeFileSync(join(p.root, "linger"), "");
          copyFileSync(join(repoRoot, "deploy/needrestart/deckterm.conf"), join(p.etc, "needrestart.conf"));
        }
        return p;
      };
      type Box = ReturnType<typeof box>;
      const guided = async (p: Box, input: string) => {
        const out: string[] = [];
        let stderr = "";
        const deps: MainDeps = {
          path: p.bin + ":/usr/bin:/bin",
          home: p.home,
          user,
          uid: process.getuid!(),
          euid: process.geteuid!(),
          sourceDir: p.src,
          xdgRuntimeDir: join(p.root, "run"),
          servicePath: [p.bin],
          systemdMarker: p.root,
          needrestartFile: join(p.etc, "needrestart.conf"),
          brokerPath: join(p.etc, "no-broker"),
          systemDropInDirs: [],
          trustedFolders: trusted,
          log: (line) => out.push(...line.split("\n")),
          // The pass pipes its answers in: one stream that ends after the last line.
          readLine: lineReader(() => new Blob([input]).stream(), (text) => {
            stderr += text;
          }),
          run: async (argv, env) => {
            const proc = Bun.spawn(argv, { env, stdin: "ignore", stdout: "pipe", stderr: "pipe" });
            const [o, e, code] = await Promise.all([new Response(proc.stdout).text(), new Response(proc.stderr).text(), proc.exited]);
            for (const line of (o + e).split("\n")) if (line) out.push(line);
            return code;
          },
        };
        const code = await runInstaller(["--guide"], deps);
        return { code, stdout: out.join("\n") + "\n", stderr };
      };
      const valuesFor = (p: Box) => ({ ...values, home: p.home });

      // G05: before the root step (a logged-in account, no lingering, no needrestart exemption).
      const fresh = box("fresh", false);
      const way1 = S.guideCase("access", valuesFor(fresh));
      const first = await guided(fresh, S.guideInput(way1.answers));
      expect(first.code).toBe(1);
      expect(S.questionProblems(first.stderr, way1, null)).toEqual([]);
      const kept = S.guideCommand(first.stdout);
      expect(kept).toMatchObject({ folder: fresh.src, args: way1.args });
      expect(S.lineAfter(first.stdout, GUIDE_ROOT_STEP_AGAIN)).toBe(kept.line);
      expect(first.stdout).toContain(S.PLAN_NOT_READY);
      expect(first.stderr).not.toContain(S.GUIDE_INSTALL_NOW);
      expect(S.printedRootStep(first.stdout)).toMatchObject({ script: fresh.src + "/scripts/install-root.sh", user });

      // G07 and G08: after the root step, each way answered up to an n.
      const ready = box("ready", true);
      const dir = join(ready.home, S.SIGN_IN_FILES_FOLDER);
      mkdirSync(dir, { recursive: true, mode: 0o700 });
      const credential = await createTestClientCredential();
      writeFileSync(join(dir, S.SIGN_IN_KEY_FILE), credential.privateKeyPem, { mode: 0o600 });
      writeFileSync(join(dir, S.SIGN_IN_CERT_FILE), credential.certificatePem, { mode: 0o644 });
      for (const way of WAY_NAMES) {
        const c = S.guideCase(way, valuesFor(ready));
        const r = await guided(ready, S.guideInput(c.answers, "n"));
        expect([way, r.code]).toEqual([way, 0]);
        expect([way, S.questionProblems(r.stderr, c, S.GUIDE_INSTALL_NOW)]).toEqual([way, []]);
        expect([way, S.guideCommand(r.stdout).args]).toEqual([way, c.args]);
        expect([way, r.stdout.trimEnd().split("\n").at(-1)]).toEqual([way, S.GUIDE_NOTHING_INSTALLED]);
        expect([way, S.plannedSteps(r.stdout).length > 0]).toEqual([way, true]);
        expect(r.stdout).not.toContain(GUIDE_INPUT_ENDED);
      }

      // G09: way 1 answered y installs (with the stand-ins), exactly the plan it showed.
      const c = S.guideCase("access", valuesFor(ready));
      const yes = await guided(ready, S.guideInput(c.answers, "y"));
      expect(yes.code).toBe(0);
      expect(S.questionProblems(yes.stderr, c, S.GUIDE_INSTALL_NOW, true)).toEqual([]);
      expect(yes.stdout).toContain(S.GUIDE_INSTALLING);
      expect(yes.stdout).not.toContain(GUIDE_PLAN_CHANGED);
      const planned = S.plannedSteps(yes.stdout);
      expect(planned.length).toBeGreaterThan(5);
      expect(S.carriedOutSteps(yes.stdout)).toEqual(planned);
      expect(yes.stdout).toContain("[deploy] stand-in");
      expect(S.plannedRelease(planned)).toMatchObject({ port: 4173 });
      expect(yes.stdout).toContain(S.INSTALLED_AND_RUNNING);
      expect(S.printedTokenCommand(yes.stdout)).toBe(tokenCommand(layoutFor(ready.home), ready.home));
    } finally {
      rmSync(top, { recursive: true, force: true });
    }
  }, 120_000);
});

// The company install with per-user isolation (job fresh-install-isolation).
describe("the company install with per-user isolation", () => {
  const tenant = "5d0c9e3a-7b21-4f6e-9a8d-2c4b6e8f0a13";
  const client = "b7e1a2c3-4d5f-4061-8a7b-9c0d1e2f3a4b";
  const keyFile = HOME + "/" + S.SIGN_IN_FILES_FOLDER + "/" + S.SIGN_IN_KEY_FILE;
  const certFile = HOME + "/" + S.SIGN_IN_FILES_FOLDER + "/" + S.SIGN_IN_CERT_FILE;
  const isolationArgs = () => [...S.signinInstallerArgs({ origin: PUBLIC_ORIGIN, tenant, client, keyFile, certFile }), "--isolation"];
  // The pass installs from git archive of the commit: package.json's version
  // names the archive in the unpack line.
  const checked = { companySignIn: { problems: [] }, packageVersion: "1.0.0-rc.3" } as Partial<InstallFacts>;
  const guide = readFileSync(join(repoRoot, "docs", "install-dedicated-server.md"), "utf8");
  const guideFlat = guide.replace(/\s+/g, " ");
  const installSource = readFileSync(join(repoRoot, "scripts", "install.ts"), "utf8");
  const rootScript = readFileSync(join(repoRoot, "scripts", "install-root.sh"), "utf8");
  const brokerInstaller = readFileSync(join(repoRoot, "scripts", "broker", "install-broker.sh"), "utf8");
  const serverSource = readFileSync(join(repoRoot, "backend", "server.ts"), "utf8");

  test("its steps U01 to U23 and the closing U99, each named once, inside its own job's 25 minutes", () => {
    const ids = S.ISOLATION_PHASES.map((p) => p.id);
    expect(ids).toEqual([...Array.from({ length: 23 }, (_, i) => "U" + String(i + 1).padStart(2, "0")), S.ISOLATION_CLOSING_STEP]);
    expect(ids.at(-1)).toBe("U99");
    expect(new Set(S.ISOLATION_PHASES.map((p) => p.title)).size).toBe(S.ISOLATION_PHASES.length);
    for (const p of S.ISOLATION_PHASES) expect(p.expectedSeconds).toBeLessThanOrEqual(p.limitSeconds);
    const limits = [PREFLIGHT, ...S.ISOLATION_PHASES].reduce((sum, p) => sum + p.limitSeconds, 0);
    expect(limits + JOB_OVERHEAD_SECONDS).toBeLessThanOrEqual(S.ISOLATION_JOB_LIMIT_SECONDS);
    expect(S.listIsolationSteps().at(-1)).toContain("fresh-install-isolation");
    expect(S.listIsolationSteps().at(-1)).toContain("inside the job's 25 min");
    expect(() => S.isolationPhase("U98")).toThrow();
    // No other pass uses the letter U, and the isolation plan's I stays free.
    const others = [...PHASES, ...S.SIGNIN_PHASES, ...S.RESTORE_PHASES, ...S.GUIDE_PHASES].map((p) => p.id);
    expect(others.some((id) => id.startsWith("U") || id.startsWith("I"))).toBe(false);
  });

  test("the privileged isolation test defines every step once, in order, and is armed only by its own mark", () => {
    const source = readFileSync(join(import.meta.dir, "isolation.e2e.test.ts"), "utf8");
    expect([...source.matchAll(/^step\(\n?\s*"(U\d{2})"/gm)].map((m) => m[1])).toEqual(S.ISOLATION_PHASES.map((p) => p.id));
    expect(source).toContain('process.env.FRESH_INSTALL_E2E === "isolation"');
  });

  test("a fifth CI job runs run.sh --isolation on its own machine, with the first job's runner, dependency and time limit", () => {
    const ci = readFileSync(join(repoRoot, ".github", "workflows", "ci.yml"), "utf8");
    const start = ci.indexOf("\n  fresh-install-isolation:\n");
    expect(start).toBeGreaterThan(0);
    const rest = ci.slice(start + 1);
    const next = rest.slice(1).search(/\n {2}[a-z][\w-]*:\n/);
    const job = next < 0 ? rest : rest.slice(0, next + 1);
    expect(job).toContain("needs: unit");
    expect(job).toContain("runs-on: ubuntu-24.04");
    expect(job).toContain("timeout-minutes: " + S.ISOLATION_JOB_LIMIT_SECONDS / 60);
    expect(job).toContain("run: bash scripts/fresh-install-e2e/run.sh --isolation");
    expect(job).toContain("if: failure()");
    // The root step installs tmux; the job must not do it for the installer.
    expect(job).not.toContain("apt-get");
  });

  test("run.sh --isolation outside CI refuses as the other passes do; an extra argument gets the usage line", () => {
    const env = { PATH: "/usr/bin:/bin", HOME: "/nonexistent", LANG: "C.UTF-8" };
    const isolated = Bun.spawnSync(["bash", join(import.meta.dir, "run.sh"), "--isolation"], { env });
    expect(isolated.exitCode).toBe(1);
    expect(isolated.stderr.toString()).toContain("throwaway GitHub-hosted machine");
    const bogus = Bun.spawnSync(["bash", join(import.meta.dir, "run.sh"), "--isolation", "--extra"], { env });
    expect(bogus.exitCode).toBe(2);
    expect(bogus.stderr.toString()).toContain("--isolation");
  });

  test("the installer's output is what the pass reads: the root step for isolation before it, the token command and the isolation line after", () => {
    const before = freshFacts(checked);
    const out = printed(planInstall(before, parseArgs(isolationArgs())), before);
    expect(refusalLines(out).every((line) => NO_USER_MANAGER_YET.test(line))).toBe(true);
    const rs = S.printedIsolationRootStep(out);
    expect(rs.user).toBe(SERVICE_ACCOUNT);
    expect(rs.folder).toBe(ROOT_OWNED_RELEASE_EXAMPLE);
    expect(rs.runLine).toBe("sudo bash " + ROOT_OWNED_RELEASE_EXAMPLE + "/scripts/install-root.sh --user " + SERVICE_ACCOUNT + " --isolation");
    expect([rs.folderLine, rs.cdLine, rs.checkLine]).toEqual([
      "sudo install -d -o root -g root -m 0755 " + ROOT_OWNED_RELEASE_EXAMPLE,
      "cd " + ROOT_OWNED_RELEASE_EXAMPLE,
      "sudo sha256sum -c SHA256SUMS",
    ]);
    // The unpack line names the archive by package.json's version, as
    // scripts/build-release.ts names it.
    expect(rs.unpackLine).toBe("sudo tar -xzf deckterm-1.0.0-rc.3.tar.gz --strip-components=1");
    expect(rs.unpackLine).toBe(S.unpackLine("1.0.0-rc.3"));
    expect(rs.archive).toBe(S.releaseArchive("1.0.0-rc.3"));
    expect(rs.archive).toBe("deckterm-1.0.0-rc.3.tar.gz");
    // Without a readable package.json version the installer prints a
    // placeholder, and the pass never runs such a line.
    const unnamed = freshFacts({ ...checked, packageVersion: null });
    const placeholder = printed(planInstall(unnamed, parseArgs(isolationArgs())), unnamed);
    expect(placeholder).toContain("sudo tar -xzf deckterm-<version>.tar.gz --strip-components=1");
    expect(() => S.printedIsolationRootStep(placeholder)).toThrow("line 4");
    // The person's lines without --isolation are not offered here.
    expect(() => printedRootStep(out)).toThrow();

    const after = freshFacts({ ...afterRootStep, ...checked, helper: { source: { state: "fits" }, running: null } });
    const plan = planInstall(after, parseArgs(isolationArgs()));
    expect(plan.status).toBe("ready");
    const done = printed(plan, after);
    expect(done).toContain("installed and running with company sign-in");
    expect(printedTokenCommand(done)).toBe(tokenCommand(layoutFor(HOME), HOME));
    expect(S.isolationSwitchLine(done)).toEqual({
      command: "bash ~/apps/deckterm/current/scripts/isolation-on.sh",
      script: "~/apps/deckterm/current/scripts/isolation-on.sh",
    });
    expect(S.isolationSwitchLine(done).command).toBe(ISOLATION_ON_COMMAND);
    // No hand edit is printed any more.
    expect(done).not.toContain("add DECKTERM_OS_ISOLATION=1");

    // A published release (a VERSION file) gets download lines instead,
    // which this pass never sees; the reader says so by name.
    const published = freshFacts({ ...checked, publishedRelease: true });
    expect(() => S.printedIsolationRootStep(printed(planInstall(published, parseArgs(isolationArgs())), published))).toThrow("published release");
  });

  test("a root-step line of any other shape is never run", () => {
    const before = freshFacts(checked);
    const out = printed(planInstall(before, parseArgs(isolationArgs())), before);
    const swap = (from: string, to: string) => () => S.printedIsolationRootStep(out.replace(from, to));
    expect(swap("--user " + SERVICE_ACCOUNT + " --isolation", "--user " + SERVICE_ACCOUNT + " --isolation; id")).toThrow("not the expected one");
    expect(swap("cd " + ROOT_OWNED_RELEASE_EXAMPLE, "cd /tmp")).toThrow("line 2");
    expect(swap("sudo sha256sum -c SHA256SUMS", "sudo true")).toThrow("line 3");
    expect(swap(S.ISOLATION_RUN_LEAD, "Run:")).toThrow(S.ISOLATION_RUN_LEAD);
    expect(() => S.printedIsolationRootStep("DeckTerm installer: refused")).toThrow("no root step for isolation");
    expect(swap("--strip-components=1", "--strip-components=1; id")).toThrow("line 4");
    expect(swap("deckterm-1.0.0-rc.3.tar.gz", "../x.tar.gz")).toThrow("line 4");
    expect(() => S.unpackLine("1.0; id")).toThrow();
    expect(() => S.releaseArchive("../1.0")).toThrow();
    expect(() => S.isolationSwitchLine("DeckTerm is installed")).toThrow("Per-user isolation");
  });

  test("the isolation switch: the sentences the pass reads are scripts/isolation-on.ts's own, and the guide names the command", () => {
    expect(S.ISOLATION_ON_REFUSED_LEAD).toBe(REFUSED_LEAD);
    expect(S.ISOLATION_ON_NO_OWNER).toBe(NO_OWNER_REFUSAL);
    expect(S.ISOLATION_ON_SWITCHED).toBe(switchedOnLine("~/apps/deckterm/shared/.env"));
    expect(S.ISOLATION_ON_NOTHING_TO_DO).toBe(nothingToDoLine("~/apps/deckterm/shared/.env"));
    expect(S.ISOLATION_ON_RESTART_LEAD).toBe(RESTART_LEAD);
    expect(S.ISOLATION_ON_NO_TERMINAL).toBe(terminalsLine(0));
    expect(S.ISOLATION_ON_ONE_TERMINAL).toBe(terminalsLine(1));
    expect(S.ISOLATION_ON_DETACHED).toBe(DETACHED_PROGRAMS_LINE);
    // The open terminals under the sentence, as the command prints them.
    const now = new Date("2026-12-14T12:00:00.000Z");
    const listed = openTerminalLines([{ cwd: "/home/x", createdAt: "2026-12-14T11:58:00.000Z" }], "/home/x", now);
    expect(S.isolationOnOpenTerminals(listed.join("\n"), S.ISOLATION_ON_ONE_TERMINAL)).toEqual([{ folder: "~", ago: "2 minutes ago" }]);
    const many = openTerminalLines(
      Array.from({ length: 11 }, (_, i) => ({ cwd: "/home/x/p" + i, createdAt: "2026-12-14T11:00:00.000Z" })),
      "/home/x",
      now,
    );
    expect(S.isolationOnOpenTerminals(many.join("\n"), terminalsLine(11))).toHaveLength(10);
    expect(S.isolationOnOpenTerminals("nothing here", S.ISOLATION_ON_ONE_TERMINAL)).toEqual([]);
    // The server's start-up line, as backend/server.ts prints it.
    expect(
      S.earlierTerminalsEndedLine("Dec 14 deckterm[1]: [reconciliation] isolation: adopted 0, ended 1 (1 opened before isolation, 1 of them with their tmux session ended), left 0 unknown of 1 recorded session(s)"),
    ).toEqual({ ended: 1, withSession: 1 });
    expect(S.earlierTerminalsEndedLine("[reconciliation] isolation: adopted 1, ended 0, left 0 unknown of 1 recorded session(s)")).toBeNull();
    expect(serverSource).toContain("opened before isolation, ${totals.legacySessionsEnded} of them with their tmux session ended)");
    expect(guideFlat).toContain(ISOLATION_ON_COMMAND);
    // The refusal lines and the restart line, read with exact patterns.
    const refused = [REFUSED_LEAD, "  - " + NO_OWNER_REFUSAL, "  - a second reason", "not a refusal line"].join("\n");
    expect(S.isolationOnRefusals(refused)).toEqual([NO_OWNER_REFUSAL, "a second reason"]);
    expect(S.isolationOnRefusals("Per-user isolation is switched on")).toEqual([]);
    const done = [switchedOnLine("~/apps/deckterm/shared/.env"), terminalsLine(0), RESTART_LEAD, "  systemctl --user restart deckterm.service"].join("\n");
    expect(S.isolationOnRestart(done)).toEqual({ line: "systemctl --user restart deckterm.service", argv: ["systemctl", "--user", "restart", "deckterm.service"] });
    expect(() => S.isolationOnRestart(done.replace("deckterm.service", "deckterm.service; id"))).toThrow("no restart line");
    expect(() => S.isolationOnRestart(switchedOnLine("~/x"))).toThrow("no restart line");
  });

  test("the root helper's journal lines: sudo's own line per call of the service account, and the PAM session lines of those same sudo processes", () => {
    const helper = S.ROOT_HELPER;
    const at = (micros: number, pid: number, message: string | number[]) =>
      JSON.stringify({ SYSLOG_IDENTIFIER: "sudo", __REALTIME_TIMESTAMP: String(micros), _PID: String(pid), MESSAGE: message });
    const journal = [
      // Before the window: not counted.
      at(900, 10, SERVICE_ACCOUNT + " : PWD=/ ; USER=root ; COMMAND=" + helper + " check"),
      // The CI user's sudo -u: another account, COMMAND is env.
      at(1000, 11, "runner : PWD=/ ; USER=" + SERVICE_ACCOUNT + " ; COMMAND=/usr/bin/env -i HOME=/home/x sudo -n " + helper + " check"),
      at(1001, 11, "pam_unix(sudo:session): session opened for user " + SERVICE_ACCOUNT + "(uid=1001) by runner(uid=1000)"),
      // The service account's call, with the old drop-in's two session lines.
      at(1100, 12, "  " + SERVICE_ACCOUNT + " : PWD=/home/x ; USER=root ; COMMAND=" + helper + " check"),
      at(1101, 12, "pam_unix(sudo:session): session opened for user root(uid=0) by " + SERVICE_ACCOUNT + "(uid=1001)"),
      at(1102, 12, "pam_unix(sudo:session): session closed for user root"),
      // A call with --json, its message as bytes; and a program whose name
      // only starts with the helper's.
      at(1200, 13, [...new TextEncoder().encode(SERVICE_ACCOUNT + " : PWD=/ ; USER=root ; COMMAND=" + helper + " check --json")]),
      at(1300, 14, SERVICE_ACCOUNT + " : PWD=/ ; USER=root ; COMMAND=" + helper + "-other check"),
      JSON.stringify({ SYSLOG_IDENTIFIER: "systemd", __REALTIME_TIMESTAMP: "1400", _PID: "12", MESSAGE: "pam_unix(sudo:session): not sudo" }),
      "not json",
    ].join("\n");
    expect(S.helperSudoJournal(journal, SERVICE_ACCOUNT, helper, 1000)).toEqual({
      commands: ["check", "check --json"],
      sessions: [
        "pam_unix(sudo:session): session opened for user root(uid=0) by " + SERVICE_ACCOUNT + "(uid=1001)",
        "pam_unix(sudo:session): session closed for user root",
      ],
    });
    // With the new drop-in: the same calls without the session lines.
    const quiet = journal.split("\n").filter((line) => !line.includes('"_PID":"12","MESSAGE":"pam_unix')).join("\n");
    expect(S.helperSudoJournal(quiet, SERVICE_ACCOUNT, helper, 1000).sessions).toEqual([]);
  });

  test("the root step's sudoers drop-in keeps sudo's own line and leaves out PAM sessions for the helper alone", () => {
    expect(brokerInstaller).toContain("Defaults!$LIB_DIR/deckterm-broker env_reset, !pam_session\n");
    // Never a global default: every Defaults line is bound to the helper.
    const defaults = brokerInstaller.split("\n").filter((line) => /^Defaults/.test(line));
    expect(defaults).toEqual(["Defaults!$LIB_DIR/deckterm-broker env_reset, !pam_session"]);
    expect(brokerInstaller).toContain('visudo -c -f "$SUDOERS.tmp"');
  });

  test("the sentences the pass reads are the installer's and the root scripts' own, word for word", () => {
    expect(S.ISOLATION_ROOT_COPY_NOTE).toBe(ISOLATION_ROOT_COPY);
    expect(S.ISOLATION_CHECKOUT_LEAD).toBe(CHECKOUT_COPY_SENTENCE);
    expect(S.ROOT_COPY_FOLDER).toBe(ROOT_OWNED_RELEASE_EXAMPLE);
    expect(installSource).toContain(JSON.stringify(S.ISOLATION_RUN_LEAD));
    expect(rootScript).toContain('echo "Installing the launch broker for per-user isolation."');
    expect(rootScript).toContain('echo "Root step done for $account.');
    expect(brokerInstaller).toContain('LIB_DIR="/usr/local/lib/deckterm"');
    expect(brokerInstaller).toContain('"$LIB_DIR/deckterm-broker" check');
    expect(S.ROOT_HELPER).toBe("/usr/local/lib/deckterm/deckterm-broker");
    expect(brokerInstaller).toContain("getent group " + S.PERSON_GROUP);
  });

  test("the commands the pass takes from the guide are the guide's own", () => {
    const tick = String.fromCharCode(96);
    for (const line of [
      S.GUIDE_HELPER_CHECK,
      S.GUIDE_CLI_DOCTOR,
      "sudo install -d -o root -g root -m 0755 " + S.ROOT_COPY_FOLDER,
      "sudo sha256sum -c SHA256SUMS",
      "sudo bash " + S.ROOT_COPY_FOLDER + "/scripts/install-root.sh --user <service account> --isolation",
      "sudo chmod 0700 /home/<account>",
      "sudo useradd --create-home --shell /bin/bash deckterm",
      tick + S.PERSON_GROUP + tick,
    ]) {
      expect([line, guide.includes(line)]).toEqual([line, true]);
    }
    // Step 4: the isolation switch the installer names (U11 runs it), not a
    // hand edit; switching off stays one.
    expect(guide).toContain("4. Switch isolation on, as the service account");
    expect(guide).toContain("   " + ISOLATION_ON_COMMAND + "\n");
    expect(guideFlat).not.toContain("Add " + tick + "DECKTERM_OS_ISOLATION=1" + tick + " to");
    expect(guideFlat).toContain("Switching isolation off is a hand edit");
    // The colleague's account: the guide's useradd, the group, the closed home.
    expect(S.colleagueAccountCommands("dtcolleague1")).toEqual([
      ["sudo", "-n", "useradd", "--create-home", "--shell", "/bin/bash", "dtcolleague1"],
      ["sudo", "-n", "usermod", "-aG", "deckterm-users", "dtcolleague1"],
      ["sudo", "-n", "chmod", "0700", "/home/dtcolleague1"],
    ]);
    expect(() => S.colleagueAccountCommands("root")).toThrow();
    expect(() => S.colleagueAccountCommands("x; id")).toThrow();
    for (const name of S.COLLEAGUE_ACCOUNTS) expect(name.length).toBeLessThanOrEqual(32);
  });

  test("the doctor's line for a fitting root helper is read; a helper whose files differ is not taken for one", () => {
    const fits = brokerVersionDoctorCheck(true, { report: { protocol: 4 }, required: 4, compatibility: { decision: "start" } } as never);
    expect(fits?.id).toBe(S.BROKER_DOCTOR_ID);
    expect(fits?.status).toBe("ok");
    expect(S.BROKER_FITS.test(fits!.message)).toBe(true);
    const differs = brokerVersionDoctorCheck(true, { report: { protocol: 4 }, required: 4, compatibility: { decision: "start_warn", reason: "files_differ", differing: ["deckterm-broker"] } } as never);
    expect(S.BROKER_FITS.test(differs!.message)).toBe(false);
    const unchecked = brokerVersionDoctorCheck(true, null);
    expect(S.BROKER_FITS.test(unchecked!.message)).toBe(false);
    // The one failed line the pass expects, without the reverse proxy of 8.5.
    const setupDoctor = readFileSync(join(repoRoot, "backend", "onboarding-doctor.ts"), "utf8");
    const cliDoctor = readFileSync(join(repoRoot, "scripts", "doctor.ts"), "utf8");
    expect(setupDoctor).toContain('"' + S.NO_PROXY_DOCTOR_FAILURE + '"');
    expect(cliDoctor).toContain("but " + S.NO_PROXY_DOCTOR_FAILURE + '"');
  });

  test("the not-invited page shows the object ID the pass reads back", () => {
    const oid = "0a1b2c3d-4e5f-4a6b-8c7d-9e0f1a2b3c4d";
    const page = notInvitedPageHtml({ displayName: "Fresh Install Colleague 1", objectId: oid });
    expect(page).toContain(S.NOT_INVITED_TITLE);
    expect(S.objectIdOnPage(page)).toBe(oid);
    expect(S.objectIdOnPage("<p>nothing here</p>")).toBeNull();
  });

  test("who runs a shell is read from its answer, never from the typed line", () => {
    const probe = S.identityProbe("whoa");
    expect(probe.pattern.test(probe.command)).toBe(false);
    const answer = "\x1b[32m" + probe.command + "\r\ndt-whoa-42 pid=4242 uid=1003 user=dtcolleague1\r\n";
    expect(S.readIdentity(answer, "whoa")).toEqual({ pid: 4242, uid: 1003, user: "dtcolleague1" });
    expect(S.readIdentity(probe.command, "whoa")).toBeNull();
    expect(() => S.identityProbe("Bad Tag")).toThrow();
  });

  test("the folders install-root.sh walks, and the secret values looked for by name", () => {
    expect(S.foldersOnTheWay("/usr/local/src/deckterm/scripts/broker")).toEqual([
      "/usr/local/src/deckterm/scripts/broker",
      "/usr/local/src/deckterm/scripts",
      "/usr/local/src/deckterm",
      "/usr/local/src",
      "/usr/local",
      "/usr",
      "/",
    ]);
    expect(() => S.foldersOnTheWay("relative")).toThrow();
    const cookie = "abcdefghijklmnopqrstuvwxyz012345";
    expect(S.valueTraces("x " + cookie + " y", [["session cookie 1", cookie]])).toEqual(["session cookie 1"]);
    expect(S.valueTraces("nothing", [["session cookie 1", cookie]])).toEqual([]);
    expect(() => S.valueTraces("x", [["short", "abc"]])).toThrow();
    expect(S.redactValues("a " + cookie + " b", [cookie], "[session cookie]")).toBe("a [session cookie] b");
  });
});

// Round 2: the first upgrade of the company's server (U18 to U23).
describe("the first upgrade of the company install (rounds 2 and 3)", () => {
  const upgradeSource = readFileSync(join(repoRoot, "scripts", "upgrade.sh"), "utf8");
  const rollbackSource = readFileSync(join(repoRoot, "scripts", "rollback.sh"), "utf8");
  const installSource = readFileSync(join(repoRoot, "scripts", "install.ts"), "utf8");
  const guide = readFileSync(join(repoRoot, "docs", "install-dedicated-server.md"), "utf8");
  const checked = { companySignIn: { problems: [] } } as Partial<InstallFacts>;
  type Running = NonNullable<NonNullable<InstallFacts["helper"]>["running"]>;
  const installed = (running: Running) =>
    freshFacts(
      { ...afterRootStep, ...checked, settings: { DECKTERM_OS_ISOLATION: "1" }, helper: { source: { state: "fits" }, running } },
      { installRecord: true, settingsFile: true, currentLink: true, unitFile: true },
    );
  const differs = { state: "differs" as const, differing: [S.STAND_IN_PROGRAM] };

  test("the stand-in next release: a newer version, and one comment line in one program of the root helper", () => {
    const pkgText = readFileSync(join(repoRoot, "package.json"), "utf8");
    const current = (JSON.parse(pkgText) as { version: string }).version;
    const next = S.nextVersion(current);
    expect(Bun.semver.order(next, current)).toBe(1);
    expect(S.nextVersion("1.0.0-rc.3")).toBe("1.0.1");
    expect(S.nextVersion("2.4.9")).toBe("2.4.10");
    expect(() => S.nextVersion("main")).toThrow();
    const changed = S.standInPackageJson(pkgText, next);
    const before = JSON.parse(pkgText) as Record<string, unknown>;
    const after = JSON.parse(changed) as Record<string, unknown>;
    expect(after.version).toBe(next);
    expect({ ...after, version: before.version } as Record<string, unknown>).toEqual(before);
    expect(changed.split("\n").filter((line, i) => line !== pkgText.split("\n")[i]).length).toBe(1);
    expect(ROOT_HELPER_PROGRAMS).toContain(S.STAND_IN_PROGRAM);
    const program = readFileSync(join(repoRoot, "scripts", "broker", S.STAND_IN_PROGRAM), "utf8");
    const edited = S.standInProgramText(program);
    expect(edited.startsWith(program)).toBe(true);
    expect(edited.slice(program.length)).toBe((program.endsWith("\n") ? "" : "\n") + S.STAND_IN_COMMENT + "\n");
    expect(S.STAND_IN_COMMENT.startsWith("# ")).toBe(true);
    expect(() => S.standInProgramText(edited)).toThrow();
  });

  test("upgrade.sh's and rollback.sh's sentences are built from the scripts' own words", () => {
    expect(upgradeSource).toContain(S.doneLine("$version"));
    // After the upgrade: the plain order naming the older kept release, the
    // restart after the root step, then the installer command, in that order.
    const order = S.helperOlderLines("$helper_release", "$version", "$helper_names");
    // In the script a double quote inside the sentence is written \".
    const at = order.map((sentence) => upgradeSource.indexOf(sentence.replaceAll('"', '\\"')));
    expect(at.every((i) => i > 0)).toBe(true);
    expect(at.every((i) => i > upgradeSource.indexOf(S.doneLine("$version")))).toBe(true);
    expect([...at].sort((x, y) => x - y)).toEqual(at);
    const restartAt = upgradeSource.indexOf(S.upgradeRestartLine("$unit"));
    expect(restartAt).toBeGreaterThan(at[2]!);
    expect(upgradeSource.indexOf(S.installerPointerLine("$current_link/scripts/install.sh"))).toBeGreaterThan(restartAt);
    // The words the pass must NOT see after this upgrade are real ones.
    expect(upgradeSource).toContain('say "' + S.HELPER_MAY_BE_LEFT + ":");
    for (const source of [upgradeSource, rollbackSource, installSource]) expect(source).toContain(S.HELPER_CONDITION);
    expect(upgradeSource).toContain(S.helperFitsLine("$version"));
    expect(upgradeSource).toContain('say "' + S.HELPER_CHECKED_LEAD + "$helper_release's copy, newer than release $version's");
    expect(upgradeSource).toContain(S.HELPER_NOT_CHECKED_LEAD + "$version");
    // After the rollback: the "newer" sentence, nothing needed.
    expect(rollbackSource).toContain(S.doneLine("$target_release"));
    expect(rollbackSource).toContain('say "' + S.rollbackNewerLine("$helper_release", "$target_release", "$helper_names") + '"');
    expect(rollbackSource).toContain("run the root step again");
    // The guide's commands the round runs.
    expect(guide).toContain("bash ~/apps/deckterm/current/scripts/upgrade.sh --archive <folder>/deckterm-<version>.tar.gz --sums <folder>/SHA256SUMS");
    expect(guide).toContain("bash ~/apps/deckterm/current/scripts/rollback.sh             # back to the previous release");
  });

  test("the restart command is read from the upgrade's and the installer's lines, and nothing else is run", () => {
    const argv = ["systemctl", "--user", "restart", "deckterm.service"];
    const fromUpgrade = S.upgradeRestart("Done: ...\n" + S.upgradeRestartLine("deckterm.service") + "\n");
    expect(fromUpgrade).toEqual({ line: "systemctl --user restart deckterm.service", argv });
    expect(() => S.upgradeRestart(S.upgradeRestartLine("deckterm.service; id"))).toThrow("restart DeckTerm");
    expect(() => S.upgradeRestart("Done.")).toThrow("restart DeckTerm");
    // The installer's last line is install.ts's own sentence, word for word.
    expect(S.installedRestartLine("deckterm.service")).toBe(INSTALLED_AFTER_ROOT_STEP);
    expect(S.installedRestart(INSTALLED_AFTER_ROOT_STEP)).toEqual(fromUpgrade);
    expect(() => S.installedRestart(INSTALLED_AFTER_ROOT_STEP.replace("deckterm.service;", "deckterm.service x;"))).toThrow("restart DeckTerm");
  });

  test("the installer command the upgrade points to is read from its line, and nothing else is run", () => {
    const path = "/home/" + SERVICE_ACCOUNT + "/apps/deckterm/current/scripts/install.sh";
    const read = S.installerPointer("Done: ...\n" + S.installerPointerLine(path) + "\n");
    expect(read).toEqual({ line: "bash " + path + " --isolation", argv: ["bash", path, "--isolation"] });
    expect(() => S.installerPointer(S.installerPointerLine(path) + "; id")).toThrow();
    expect(() => S.installerPointer(S.installerPointerLine("scripts/install.sh"))).toThrow();
    expect(() => S.installerPointer("Done.")).toThrow("names the installer command");
  });

  test("the installer on an installed server: an older kept release's helper gets the plain order, the root step of the running published release and the restart", () => {
    const older = { ...differs, kept: { release: "1.0.0-rc.3", relation: "older" as const } };
    const facts = installed({ state: older, releaseId: "1.0.1", published: true });
    const plan = planInstall(facts, parseArgs(["--isolation"]));
    expect(plan.status).toBe("root-step-needed");
    const out = printed(plan, facts);
    const lines = S.outputLines(out);
    const why = S.installedOlder("1.0.0-rc.3", "1.0.1", S.STAND_IN_PROGRAM);
    expect(lines[0]!.startsWith(S.installedLead(SERVICE_ACCOUNT))).toBe(true);
    expect(lines[0]!.endsWith(", and " + why + ".")).toBe(true);
    expect(lines[1]).toBe(S.INSTALLED_LEFT_LINE);
    expect(lines[2]).toBe(S.ROOT_STEP_AGAIN_HEADING);
    expect(lines.slice(3, lines.indexOf("It does exactly this, and nothing else:"))).toEqual(["  - " + why]);
    expect(out).not.toContain(S.HELPER_CONDITION);
    expect(lines.filter(Boolean).at(-1)).toBe(S.installedRestartLine("deckterm.service"));
    expect(S.installedRestart(out).argv).toEqual(["systemctl", "--user", "restart", "deckterm.service"]);
    const rs = S.printedPublishedIsolationRootStep(out);
    expect(rs.version).toBe("1.0.1");
    expect(rs.user).toBe(SERVICE_ACCOUNT);
    expect(rs.unpackLine).toBe("sudo tar -xzf deckterm-1.0.1.tar.gz --strip-components=1");
    expect(rs.downloadLines[0].endsWith("/releases/download/v1.0.1/deckterm-1.0.1.tar.gz")).toBe(true);
    expect(rs.downloadLines[1].endsWith("/releases/download/v1.0.1/SHA256SUMS")).toBe(true);
    // The sentence under the downloads covers a release not published on GitHub.
    expect(installSource).toContain(JSON.stringify(S.OFFLINE_COPY_SENTENCE));
    expect(S.OFFLINE_COPY_SENTENCE).toContain("or for a release that is not published on GitHub");
    // Any other shape of a line is never run.
    expect(() => S.printedPublishedIsolationRootStep(out.replace("/v1.0.1/SHA256SUMS", "/v1.0.2/SHA256SUMS"))).toThrow("line 4");
    expect(() => S.printedPublishedIsolationRootStep(out.replace("--strip-components=1", "--strip-components=1; id"))).toThrow("line 6");
    expect(() => S.printedPublishedIsolationRootStep(out.replace(S.OFFLINE_COPY_SENTENCE, "(copy them)"))).toThrow("not published on GitHub");
    // A running release that is not a published one gets the other lines.
    const checkoutFacts = installed({ state: older, releaseId: "1.0.1", published: false });
    expect(() => S.printedPublishedIsolationRootStep(printed(planInstall(checkoutFacts, parseArgs(["--isolation"])), checkoutFacts))).toThrow("not a published one");
    // A helper that is no kept release's copy gets the condition the pass
    // must not see in its story.
    const unknown = installed({ state: differs, releaseId: "1.0.1", published: true });
    const cautious = printed(planInstall(unknown, parseArgs(["--isolation"])), unknown);
    expect(cautious).toContain(S.HELPER_CONDITION);
    expect(S.outputLines(cautious)).not.toContain(S.ROOT_STEP_AGAIN_HEADING);
    // Once the helper fits: the usual Nothing to do.
    const fits = installed({ state: { state: "fits" }, releaseId: "1.0.1", published: true });
    const done = planInstall(fits, parseArgs(["--isolation"]));
    expect(done.status).toBe("nothing-to-do");
    expect(printed(done, fits).startsWith(S.NOTHING_TO_DO_LEAD)).toBe(true);
  });

  test("the installer after the rollback: a newer kept release's helper gets Nothing to do with one added line", () => {
    const newer = { ...differs, kept: { release: "1.0.1", relation: "newer" as const } };
    const facts = installed({ state: newer, releaseId: "1.0.0-rc.3", published: false });
    const plan = planInstall(facts, parseArgs(["--isolation"]));
    expect(plan.status).toBe("nothing-to-do");
    const lines = S.outputLines(printed(plan, facts));
    expect(lines[0]!.startsWith(S.NOTHING_TO_DO_LEAD)).toBe(true);
    expect(lines[1]).toBe(S.installedNewerLine("1.0.1", "1.0.0-rc.3", S.STAND_IN_PROGRAM));
    const usual = S.outputLines(printed(planInstall(installed({ state: { state: "fits" }, releaseId: "1.0.0-rc.3", published: false }), parseArgs(["--isolation"])), facts));
    expect(lines.filter((l) => l !== lines[1])).toEqual(usual);
    expect(lines.some((l) => l.startsWith("The root step"))).toBe(false);
  });

  test("the doctor's warning for a helper whose files differ names the programs; a fitting helper's line is not taken for it", () => {
    const one = brokerVersionDoctorCheck(true, { report: { protocol: 3 }, required: 3, compatibility: { decision: "start_warn", reason: "files_differ", differing: [S.STAND_IN_PROGRAM] } } as never);
    expect(one?.status).toBe("warning");
    expect(S.brokerDiffers(one!.message)).toEqual([S.STAND_IN_PROGRAM]);
    const two = brokerVersionDoctorCheck(true, { report: { protocol: 3 }, required: 3, compatibility: { decision: "start_warn", reason: "files_differ", differing: ["deckterm-broker", S.STAND_IN_PROGRAM] } } as never);
    expect(S.brokerDiffers(two!.message)).toEqual(["deckterm-broker", S.STAND_IN_PROGRAM]);
    const fits = brokerVersionDoctorCheck(true, { report: { protocol: 3 }, required: 3, compatibility: { decision: "start" } } as never);
    expect(S.brokerDiffers(fits!.message)).toBeNull();
  });

  test("what is left in the root-owned folder is read against the new archive's paths", () => {
    const listing = "deckterm-1.0.1/\ndeckterm-1.0.1/scripts/\ndeckterm-1.0.1/scripts/install-root.sh\ndeckterm-1.0.1/VERSION\n";
    expect([...S.archivePaths(listing)].sort()).toEqual(["VERSION", "scripts", "scripts/install-root.sh"]);
    expect(S.outputLines("a\r\n\x1b[1mb\x1b[0m  \n")).toEqual(["a", "b", ""]);
  });

  test("the privileged test restarts after the root step with the printed command, and U06's is its one workaround left", () => {
    const source = readFileSync(join(import.meta.dir, "isolation.e2e.test.ts"), "utf8");
    expect(source.split("WORKAROUND, see report finding").length).toBe(2);
    expect(source).toContain("WORKAROUND, see report finding 2");
    const u22 = source.slice(source.indexOf('step("U22"'), source.indexOf('step("U23"'));
    expect(u22).toContain("await as(restart.argv");
    expect(u22).not.toContain("WORKAROUND");
    expect(u22.indexOf('"isolation-doctor-before-restart.txt"')).toBeLessThan(u22.indexOf("await as(restart.argv"));
    expect(u22.indexOf("await as(restart.argv")).toBeLessThan(u22.indexOf('"isolation-doctor-after-restart.txt"'));
  });
});

// Per-user isolation added to an install made without it (job
// fresh-install-isolation-later): the same privileged file, steps L01 to L99.
describe("per-user isolation added later", () => {
  const tenant = "5d0c9e3a-7b21-4f6e-9a8d-2c4b6e8f0a13";
  const client = "b7e1a2c3-4d5f-4061-8a7b-9c0d1e2f3a4b";
  const keyFile = HOME + "/" + S.SIGN_IN_FILES_FOLDER + "/" + S.SIGN_IN_KEY_FILE;
  const certFile = HOME + "/" + S.SIGN_IN_FILES_FOLDER + "/" + S.SIGN_IN_CERT_FILE;
  const plainArgs = () => S.signinInstallerArgs({ origin: PUBLIC_ORIGIN, tenant, client, keyFile, certFile });
  const checked = { companySignIn: { problems: [] }, packageVersion: "1.0.0-rc.3" } as Partial<InstallFacts>;
  const installedParts = { installRecord: true, settingsFile: true, currentLink: true, unitFile: true };
  type Helper = NonNullable<InstallFacts["helper"]>;
  /** The installed company server without isolation, its running release a
   *  checkout's (the pass installs from git archive of the commit). */
  const server = (state: Helper["source"], owner: Helper["owner"]) =>
    freshFacts(
      {
        ...afterRootStep,
        ...checked,
        settings: { PORT: "4173", DECKTERM_PUBLISH_MODE: "nginx", DECKTERM_OIDC_REQUIRED: "1" },
        helper: { owner, source: { state: "fits" }, running: { state, releaseId: "1.0.0-rc.3", published: false } },
      },
      installedParts,
    );
  const source = readFileSync(join(import.meta.dir, "isolation.e2e.test.ts"), "utf8");

  test("its steps L01 to L17 and the closing L99, each named once, inside its own job's 15 minutes", () => {
    const ids = S.ISOLATION_LATER_PHASES.map((p) => p.id);
    expect(ids).toEqual([...Array.from({ length: 17 }, (_, i) => "L" + String(i + 1).padStart(2, "0")), S.ISOLATION_LATER_CLOSING_STEP]);
    expect(ids.at(-1)).toBe("L99");
    expect(new Set(S.ISOLATION_LATER_PHASES.map((p) => p.title)).size).toBe(S.ISOLATION_LATER_PHASES.length);
    for (const p of S.ISOLATION_LATER_PHASES) expect(p.expectedSeconds).toBeLessThanOrEqual(p.limitSeconds);
    const limits = [PREFLIGHT, ...S.ISOLATION_LATER_PHASES].reduce((sum, p) => sum + p.limitSeconds, 0);
    expect(limits).toBe(765);
    expect(limits + JOB_OVERHEAD_SECONDS).toBeLessThanOrEqual(S.ISOLATION_LATER_JOB_LIMIT_SECONDS);
    expect(S.listIsolationLaterSteps().at(-1)).toContain("fresh-install-isolation-later");
    expect(S.listIsolationLaterSteps().at(-1)).toContain("inside the job's 15 min");
    expect(() => S.isolationLaterPhase("L98")).toThrow();
    // No other pass uses the letter L, and the new pass uses no U or I.
    const others = [...PHASES, ...S.SIGNIN_PHASES, ...S.RESTORE_PHASES, ...S.GUIDE_PHASES, ...S.ISOLATION_PHASES].map((p) => p.id);
    expect(others.some((id) => id.startsWith("L"))).toBe(false);
    expect(ids.some((id) => id.startsWith("U") || id.startsWith("I"))).toBe(false);
  });

  test("the privileged isolation test defines every L step once, in order, armed only by its own mark; the U steps are as they were", () => {
    expect([...source.matchAll(/^laterStep\(\n?\s*"(L\d{2})"/gm)].map((m) => m[1])).toEqual(S.ISOLATION_LATER_PHASES.map((p) => p.id));
    expect([...source.matchAll(/^step\(\n?\s*"(U\d{2})"/gm)].map((m) => m[1])).toEqual(S.ISOLATION_PHASES.map((p) => p.id));
    expect(source).toContain('process.env.FRESH_INSTALL_E2E === "isolation-later"');
    // Each pass defines only its own steps.
    expect(source).toContain('if (SCENARIO !== "isolation") return;');
    expect(source).toContain('if (SCENARIO !== "isolation-later") return;');
  });

  test("a sixth CI job runs run.sh --isolation-later on its own machine, with the isolation job's runner, set-up and dependency", () => {
    const ci = readFileSync(join(repoRoot, ".github", "workflows", "ci.yml"), "utf8");
    const jobOf = (name: string) => {
      const start = ci.indexOf("\n  " + name + ":\n");
      expect(start).toBeGreaterThan(0);
      const rest = ci.slice(start + 1);
      const next = rest.slice(1).search(/\n {2}[a-z][\w-]*:\n/);
      return next < 0 ? rest : rest.slice(0, next + 1);
    };
    const job = jobOf("fresh-install-isolation-later");
    expect(job).toContain("needs: unit");
    expect(job).toContain("runs-on: ubuntu-24.04");
    expect(job).toContain("timeout-minutes: " + S.ISOLATION_LATER_JOB_LIMIT_SECONDS / 60);
    expect(job).toContain("run: bash scripts/fresh-install-e2e/run.sh --isolation-later");
    expect(job).toContain("if: failure()");
    expect(job).not.toContain("apt-get");
    // The same pinned actions and Bun as the isolation job.
    const uses = (text: string) => text.split("\n").filter((l) => /^\s+(uses|bun-version):/.test(l)).map((l) => l.trim());
    expect(uses(job)).toEqual(uses(jobOf("fresh-install-isolation")));
  });

  test("run.sh --isolation-later outside CI refuses as the other passes do; an extra argument gets the usage line", () => {
    const env = { PATH: "/usr/bin:/bin", HOME: "/nonexistent", LANG: "C.UTF-8" };
    const later = Bun.spawnSync(["bash", join(import.meta.dir, "run.sh"), "--isolation-later"], { env });
    expect(later.exitCode).toBe(1);
    expect(later.stderr.toString()).toContain("throwaway GitHub-hosted machine");
    const bogus = Bun.spawnSync(["bash", join(import.meta.dir, "run.sh"), "--isolation-later", "--extra"], { env });
    expect(bogus.exitCode).toBe(2);
    expect(bogus.stderr.toString()).toContain("--isolation-later");
  });

  test("the first install without --isolation: the plain root step the pass runs, and after it an install that names no switch", () => {
    const before = freshFacts(checked);
    const out = printed(planInstall(before, parseArgs(plainArgs())), before);
    expect(refusalLines(out).every((line) => NO_USER_MANAGER_YET.test(line))).toBe(true);
    expect(printedRootStep(out).user).toBe(SERVICE_ACCOUNT);
    expect(out).not.toContain("install-broker.sh");
    expect(() => S.printedIsolationRootStep(out)).toThrow();
    const after = freshFacts({ ...afterRootStep, ...checked });
    const plan = planInstall(after, parseArgs(plainArgs()));
    expect(plan.status).toBe("ready");
    const done = printed(plan, after);
    expect(done).toContain("installed and running with company sign-in");
    expect(printedTokenCommand(done)).toBe(tokenCommand(layoutFor(HOME), HOME));
    expect(done).not.toContain("isolation-on.sh");
  });

  test("the installer with --isolation on the installed server: the lines L10 reads, the root step of the running release, the unnumbered switch line, the guide's line", () => {
    const f = server({ state: "missing" }, "unknown");
    const plan = planInstall(f, parseArgs(["--isolation"]));
    expect(plan.status).toBe("root-step-needed");
    const out = printed(plan, f);
    const lines = S.outputLines(out).filter((l) => l !== "");
    expect(lines.slice(0, 4)).toEqual([
      S.installedNothingChangedLine(SERVICE_ACCOUNT),
      S.addedLaterRootStepLine("1.0.0-rc.3"),
      S.ROOT_STEP_FIRST_HEADING,
      S.HELPER_MISSING_REASON,
    ]);
    expect(S.installedNothingChangedLine(SERVICE_ACCOUNT).startsWith(S.installedLead(SERVICE_ACCOUNT))).toBe(true);
    const rs = S.printedIsolationRootStep(out);
    expect(rs.archive).toBe("deckterm-1.0.0-rc.3.tar.gz");
    expect(rs.runLine).toBe("sudo bash " + ROOT_OWNED_RELEASE_EXAMPLE + "/scripts/install-root.sh --user " + SERVICE_ACCOUNT + " --isolation");
    const sw = S.addedLaterSwitchLine(out);
    expect({ command: sw.command, script: sw.script }).toEqual({ command: ISOLATION_ON_COMMAND, script: "~/apps/deckterm/current/scripts/isolation-on.sh" });
    expect(lines.slice(-2)).toEqual([sw.line, S.ADDED_LATER_GUIDE_LINE]);
    expect(S.ADDED_LATER_GUIDE_LINE).toBe(ISOLATION_ADDED_LATER_GUIDE);
    // The numbered reader of a new install's last lines does not take it.
    expect(() => S.isolationSwitchLine(out)).toThrow("Per-user isolation");
    expect(out).not.toContain(INSTALLED_AFTER_ROOT_STEP);
  });

  test("after the root step: the four lines L13 reads, and no root step", () => {
    const f = server({ state: "fits" }, "this");
    const plan = planInstall(f, parseArgs(["--isolation"]));
    expect(plan.status).toBe("nothing-to-do");
    const out = printed(plan, f);
    expect(S.outputLines(out).filter((l) => l !== "")).toEqual([
      S.installedNothingChangedLine(SERVICE_ACCOUNT),
      S.addedLaterFitsLine("1.0.0-rc.3"),
      S.addedLaterSwitchLine(out).line,
      S.ADDED_LATER_GUIDE_LINE,
    ]);
    expect(out).not.toContain("The root step");
  });

  test("a switch line of any other shape is never run", () => {
    const f = server({ state: "missing" }, "unknown");
    const out = printed(planInstall(f, parseArgs(["--isolation"])), f);
    const line = S.addedLaterSwitchLine(out).line;
    expect(() => S.addedLaterSwitchLine(out.replace("isolation-on.sh as this account", "isolation-on.sh; id as this account"))).toThrow("without a number");
    expect(() => S.addedLaterSwitchLine(out.replace("~/apps/deckterm/current/scripts/isolation-on.sh", "/tmp/isolation-on.sh"))).toThrow("without a number");
    // The numbered line of a new install is not the added-later line.
    expect(() => S.addedLaterSwitchLine("  3. " + line)).toThrow("without a number");
    expect(S.isolationSwitchLine("  3. " + line).command).toBe(ISOLATION_ON_COMMAND);
  });
});
