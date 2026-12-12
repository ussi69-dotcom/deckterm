// Installer plan, slice 10 (docs/plans/2026-12-12-first-run-and-installer.md):
// the pure helpers of the fresh-install CI test. The privileged test itself
// (fresh-install.e2e.test.ts) runs only in CI through run.sh; these checks
// run anywhere: no account, no root, no network.
import { describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { isPlaceholderValue } from "../../backend/doctor-rules";
import { MockEdge } from "../isolation-e2e/mock-edge";
import { uncoveredTests } from "../check-test-census";
import {
  formatPlan,
  forbiddenCharacter,
  layoutFor,
  parseArgs,
  planInstall,
  tokenCommand,
  type InstallFacts,
  type InstallPlan,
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
    bun: { path: HOME + "/.bun/bin/bun", version: "1.3.5" },
    pinnedBunVersion: "1.3.5",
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
    brokerInstalled: false,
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
    expect(command).toBe('curl -fsSL https://bun.com/install | bash -s "bun-v1.3.5"');
    expect(guide.includes(command)).toBe(true);
    expect(() => documentedBunCommand("latest")).toThrow();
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
