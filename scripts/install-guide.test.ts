// Guided mode, bash scripts/install.sh --guide: the installer asks the
// questions itself, prints the same install as one command and the plan, and
// installs only after a final yes, through the same code path as that command
// (runInstaller with the argument list the answers make). Every run happens in
// a temporary home folder with the stand-ins of install-exec.test.ts:
// systemctl, loginctl, sudo, ss, tmux, curl and the release driver only write
// to a log in that folder. No test runs the real installer, the root step or sudo.
import { afterEach, describe, expect, test } from "bun:test";
import { chmodSync, copyFileSync, existsSync, lstatSync, mkdirSync, readFileSync, readdirSync, realpathSync, renameSync, writeFileSync } from "node:fs";
import { chmod, mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { createTestClientCredential } from "../backend/oidc-test-issuer";
import * as Inst from "./install";
import { USAGE, formatPlan, gatherFacts, layoutFor, parseArgs, planInstall, runInstaller, type MainDeps } from "./install";

const repoRoot = resolve(import.meta.dir, "..");
const USER = Bun.spawnSync(["id", "-un"]).stdout.toString().trim();
const ORIGIN = "https://deckterm.example.test";
const TEAM = "example-team";
const AUD = "0123456789abcdef0123456789abcdef";
const OWNER = "owner@example.test";
const TENANT = "3f2b1c4d-5e6f-4a7b-8c9d-0e1f2a3b4c5d";
const CLIENT = "9a8b7c6d-5e4f-4321-8fed-cba987654321";
const NOW = new Date("2026-12-13T10:00:00Z");
const SLOW = 120_000;

const boxes: string[] = [];
// Test seam (hardening slice H1): the system temporary folder and the folders
// above it are accepted as they are; only what each test makes below is judged.
const TMP_CHAIN: string[] = [];
for (let d = realpathSync(tmpdir()); ; d = dirname(d)) {
  TMP_CHAIN.push(d);
  if (d === "/") break;
}

afterEach(async () => {
  await Promise.all(boxes.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
});

async function tool(dir: string, name: string, body: string) {
  await writeFile(join(dir, name), "#!/usr/bin/env bash\n" + body + "\n");
  await chmod(join(dir, name), 0o755);
}

const BOX = 'box=$(cd "$HOME/.." && pwd)';
const FAKE_DRIVER = [
  "set -euo pipefail",
  BOX,
  "{ printf 'ARGS %s\\n' \"$*\"; env | sort; } >\"$box/log/driver.log\"",
  "id=$" + "{@: -1}",
  "mkdir -p \"$RELEASES_DIR/$id\" \"$SCHEMA_CONTRACTS_DIR\"",
  "ln -s \"$RELEASES_DIR/$id\" \"$CURRENT_LINK\"",
  "echo '{}' >\"$SCHEMA_CONTRACTS_DIR/$id.json\"",
  "state=$(grep '^DECKTERM_STATE_DIR=' \"$SHARED_ENV\" | cut -d= -f2-)",
  ": >\"$state/deckterm.db\"",
  "echo \"Verified: DeckTerm is serving release $id.\"",
].join("\n");
const FAKE_SYSTEMCTL = [
  BOX,
  "printf '%s\\n' \"$*\" >>\"$box/log/systemctl.log\"",
  "case \"$*\" in",
  "  \"--user show-environment\") [[ -e \"$box/no-user-manager\" ]] && exit 1; exit 0 ;;",
  "  \"--user cat deckterm.service\") [[ -e \"$box/unit-known\" ]] && exit 0; exit 1 ;;",
  "esac",
  "if [[ \"$1 $2\" == \"--user is-active\" ]]; then echo inactive; exit 3; fi",
  "exit 0",
].join("\n");

async function sandbox() {
  const root = await mkdtemp(join(tmpdir(), "guide-"));
  boxes.push(root);
  const p = { root, home: join(root, "home"), bin: join(root, "bin"), log: join(root, "log"), src: join(root, "src"), etc: join(root, "etc") };
  for (const dir of [p.home, p.bin, p.log, join(p.src, "scripts"), join(p.src, "deploy", "systemd"), join(p.src, "deploy", "needrestart"), p.etc]) {
    await mkdir(dir, { recursive: true, mode: 0o700 });
  }
  await tool(p.bin, "systemctl", FAKE_SYSTEMCTL);
  await tool(p.bin, "loginctl", BOX + "\nprintf '%s\\n' \"$*\" >>\"$box/log/loginctl.log\"; [[ -e \"$box/linger\" ]] && echo yes || echo no");
  await tool(p.bin, "sudo", BOX + "\nprintf '%s\\n' \"$*\" >>\"$box/log/sudo.log\"");
  await tool(p.bin, "ss", BOX + "\ncat \"$box/ports\" 2>/dev/null || true");
  await tool(p.bin, "tmux", "echo 'tmux 3.4'");
  await tool(p.bin, "curl", BOX + "\nprintf '%s\\n' \"$*\" >>\"$box/log/curl.log\"; exit 1");
  await tool(p.bin, "flock", "exit 0");
  await tool(p.bin, "rsync", "exit 0");
  await mkdir(join(p.home, ".bun", "bin"), { recursive: true });
  await tool(join(p.home, ".bun", "bin"), "bun", "echo " + readFileSync(join(repoRoot, ".bun-version"), "utf8").trim());
  for (const rel of [
    ".bun-version",
    "package.json",
    "deploy/systemd/deckterm.service",
    "deploy/systemd/deckterm-backup.service",
    "deploy/systemd/deckterm-backup.timer",
    "deploy/needrestart/deckterm.conf",
    "scripts/install-root.sh",
  ]) {
    copyFileSync(join(repoRoot, rel), join(p.src, rel));
  }
  await tool(join(p.src, "scripts"), "deploy_release.sh", FAKE_DRIVER);
  // The root step has run: linger on, needrestart file in place.
  writeFileSync(join(p.root, "linger"), "");
  copyFileSync(join(repoRoot, "deploy/needrestart/deckterm.conf"), join(p.etc, "needrestart.conf"));
  return p;
}
type Box = Awaited<ReturnType<typeof sandbox>>;

function deps(p: Box, sink: { push: (...lines: string[]) => unknown }, over: Partial<MainDeps> = {}): MainDeps {
  return {
    path: p.bin + ":/usr/bin:/bin",
    home: p.home,
    user: USER,
    uid: process.getuid!(),
    euid: process.geteuid!(),
    sourceDir: p.src,
    xdgRuntimeDir: join(p.root, "run"),
    servicePath: [p.bin],
    systemdMarker: p.root,
    needrestartFile: join(p.etc, "needrestart.conf"),
    brokerPath: join(p.etc, "no-broker"),
    systemDropInDirs: [],
    trustedFolders: TMP_CHAIN,
    log: (line) => sink.push(...line.split("\n")),
    readLine: async () => null,
    run: async (argv, env) => {
      const proc = Bun.spawn(argv, { env, stdin: "ignore", stdout: "pipe", stderr: "pipe" });
      const [out, err, code] = await Promise.all([new Response(proc.stdout).text(), new Response(proc.stderr).text(), proc.exited]);
      for (const line of (out + err).split("\n")) if (line) sink.push(line);
      return code;
    },
    now: () => NOW,
    ...over,
  };
}

const readLog = (p: Box, name: string) => (existsSync(join(p.log, name)) ? readFileSync(join(p.log, name), "utf8") : "");

/** Every entry under dir with its mode, time and size (the log folder left out). */
function snapshot(p: Box): string[] {
  const out: string[] = [];
  const walk = (d: string) => {
    for (const name of readdirSync(d).sort()) {
      const full = join(d, name);
      if (full === p.log) continue;
      const info = lstatSync(full);
      out.push(full.slice(p.root.length) + " " + (info.mode & 0o7777).toString(8) + " " + info.mtimeMs + " " + info.size);
      if (info.isDirectory()) walk(full);
    }
  };
  walk(p.root);
  return out;
}

/** Only the reading calls gatherFacts makes; nothing enabled, started or installed. */
function nothingRun(p: Box) {
  const calls = readLog(p, "systemctl.log").split("\n").filter(Boolean);
  expect(calls.filter((c) => c !== "--user show-environment" && c !== "--user cat deckterm.service")).toEqual([]);
  expect(readLog(p, "driver.log")).toBe("");
  expect(readLog(p, "sudo.log")).toBe("");
  expect(readLog(p, "curl.log")).toBe("");
}

type Answer = string | (() => string | Promise<string>);
type GuideRun = {
  code: number;
  /** What the installer wrote: log lines and prompts. */
  shown: string[];
  /** What a person sees: the same, with each typed answer after its prompt. */
  screen: string[];
  /** The prompt lines (the last line of each question). */
  prompts: string[];
  runCalls: string[][];
  /** Answers the guide never read. */
  left: Answer[];
};

async function guide(p: Box, answers: Answer[], over: Partial<MainDeps> = {}, argv: string[] = ["--guide"]): Promise<GuideRun> {
  const shown: string[] = [];
  const screen: string[] = [];
  const prompts: string[] = [];
  const runCalls: string[][] = [];
  const queue = [...answers];
  const sink = { push: (...lines: string[]) => { shown.push(...lines); screen.push(...lines); } };
  const base = deps(p, sink);
  const code = await runInstaller(argv, {
    ...base,
    readLine: async (prompt) => {
      const parts = prompt.split("\n");
      const last = parts.pop()!;
      shown.push(...parts, last);
      prompts.push(last);
      const next = queue.shift();
      const answer = next === undefined ? null : typeof next === "function" ? await next() : next;
      screen.push(...parts, last + (answer ?? ""));
      return answer;
    },
    run: async (argv, env) => {
      runCalls.push(argv);
      return base.run!(argv, env);
    },
    ...over,
  });
  return { code, shown, screen, prompts, runCalls, left: queue };
}

async function signInFiles(p: Box, keyMode = 0o600) {
  const dir = join(p.home, ".config", "deckterm");
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const credential = await createTestClientCredential();
  const key = join(dir, "deckterm-oidc-key.pem");
  const cert = join(dir, "deckterm-oidc-cert.pem");
  writeFileSync(key, credential.privateKeyPem, { mode: 0o600 });
  chmodSync(key, keyMode);
  writeFileSync(cert, credential.certificatePem, { mode: 0o644 });
  const keyLines = credential.privateKeyPem.split("\n").filter((line) => /^[A-Za-z0-9+/=]{40,}$/.test(line));
  return { key, cert, keyLines };
}

/** The three ways in, as a person answers them with Enter wherever a default fits. */
const WAYS = {
  access: {
    answers: ["1", ORIGIN, TEAM, AUD, OWNER, "", "", ""],
    argv: (_p: Box) => ["--public-origin", ORIGIN, "--cf-team", TEAM, "--cf-aud", AUD, "--owner-email", OWNER, "--with-backup"],
    prepare: async (_p: Box) => {},
  },
  tunnel: {
    answers: ["2", ORIGIN, "", ""],
    argv: (_p: Box) => ["--public-origin", ORIGIN, "--publish-mode", "cloudflare-tunnel", "--single-tenant", "--with-backup"],
    prepare: async (_p: Box) => {},
  },
  entra: {
    answers: ["3", ORIGIN, TENANT, CLIENT, "", "", "", "", ""],
    argv: (p: Box) => [
      "--public-origin", ORIGIN, "--entra-tenant", TENANT, "--entra-client-id", CLIENT,
      "--entra-key-file", join(p.home, ".config", "deckterm", "deckterm-oidc-key.pem"),
      "--entra-cert-file", join(p.home, ".config", "deckterm", "deckterm-oidc-cert.pem"),
      "--with-backup",
    ],
    prepare: async (p: Box) => {
      await signInFiles(p);
    },
  },
} as const;
type Way = keyof typeof WAYS;
const WAY_NAMES = Object.keys(WAYS) as Way[];

const COMMAND_INTRO =
  'The same install as one command: keep it, or run it on another server without the questions (once it has installed here, running it again on this server says "Nothing to do"):';
function printedCommand(run: GuideRun): string {
  const at = run.shown.indexOf(COMMAND_INTRO);
  expect(at).toBeGreaterThan(-1);
  return run.shown[at + 1]!.trim();
}
/** The command the guide prints: a cd into the folder it ran from, then the installer with the answers' options. */
const commandLine = (p: Box, argv: string[], src = p.src) => "cd " + src + " && " + ["bash", "scripts/install.sh", ...argv].join(" ");
const normalize = (text: string, ...boxesToHide: Box[]) => boxesToHide.reduce((t, b) => t.split(b.root).join("<box>"), text);

describe("guided mode: the three ways in", () => {
  test("each way asks only what it needs, prints the same install as one command and the plan, and after yes installs exactly as that command does", async () => {
    for (const way of WAY_NAMES) {
      const p = await sandbox();
      await WAYS[way].prepare(p);
      const run = await guide(p, [...WAYS[way].answers, "y"]);
      expect([way, run.code]).toEqual([way, 0]);
      expect([way, run.prompts.length]).toEqual([way, WAYS[way].answers.length + 1]);
      // The command the guide prints is the argument list it installs with.
      const command = printedCommand(run);
      expect(command).toBe(commandLine(p, WAYS[way].argv(p)));
      expect(command).not.toContain("--sudo");
      const printedArgs = command.split(" ").slice(5);
      expect(parseArgs(printedArgs)).toEqual(parseArgs(WAYS[way].argv(p)));

      // The same install by flags, in a second box exactly like the first.
      const q = await sandbox();
      await WAYS[way].prepare(q);
      const flagLines: string[] = [];
      expect(await runInstaller(WAYS[way].argv(q), deps(q, flagLines))).toBe(0);
      const startAt = run.screen.findIndex((line) => line.startsWith("Install now? [y/N]: "));
      expect(startAt).toBeGreaterThan(-1);
      // After the yes: one line saying what happens, then byte for byte the flag run's output
      // without its plan, which the person saw and approved just before (round 3, N12).
      const after = run.screen.slice(startAt + 2);
      const stepsAt = flagLines.findIndex((line) => line.startsWith("[1] "));
      expect(stepsAt).toBeGreaterThan(0);
      expect([way, normalize(after.join("\n"), p)]).toEqual([way, normalize(flagLines.slice(stepsAt).join("\n"), q)]);
      // The plan printed before the question is the flag run's plan.
      const planAt = run.shown.indexOf(flagLines[0]!);
      expect(planAt).toBeGreaterThan(run.shown.indexOf(COMMAND_INTRO));
      // And the same files: the settings file and the install record.
      const lp = layoutFor(p.home);
      const lq = layoutFor(q.home);
      expect(normalize(readFileSync(lp.settingsFile, "utf8"), p)).toBe(normalize(readFileSync(lq.settingsFile, "utf8"), q));
      expect(normalize(readFileSync(lp.installRecord, "utf8"), p)).toBe(normalize(readFileSync(lq.installRecord, "utf8"), q));
    }
  }, SLOW);

  test("on no, or Enter, at the last question nothing is written, enabled or started, and the exit code is 0", async () => {
    for (const way of WAY_NAMES) {
      for (const last of ["", "n", " No "]) {
        const p = await sandbox();
        await WAYS[way].prepare(p);
        const before = snapshot(p);
        const run = await guide(p, [...WAYS[way].answers, last]);
        expect([way, last, run.code]).toEqual([way, last, 0]);
        expect(run.shown.at(-1)).toBe("Nothing was installed. To install later, run the command above.");
        expect(run.runCalls).toEqual([]);
        expect(snapshot(p)).toEqual(before);
        nothingRun(p);
      }
    }
  }, SLOW);

  test("flag-driven runs of each way print exactly the plan, as before: no line added", async () => {
    for (const way of WAY_NAMES) {
      const p = await sandbox();
      await WAYS[way].prepare(p);
      await rm(join(p.root, "linger"));
      const lines: string[] = [];
      expect(await runInstaller(WAYS[way].argv(p), deps(p, lines))).toBe(1);
      const d = deps(p, [] as string[]);
      const flags = parseArgs(WAYS[way].argv(p));
      const facts = await gatherFacts(flags, d);
      expect([way, lines]).toEqual([way, formatPlan(planInstall(facts, flags, NOW), facts)]);
    }
  }, SLOW);
});

describe("guided mode: what it refuses and how it ends", () => {
  test("--guide stands alone: with any other argument, --sudo included, it prints one line, asks nothing and runs nothing", async () => {
    for (const argv of [["--guide", "--sudo"], ["--sudo", "--guide"], ["--guide", "--public-origin", ORIGIN], ["--guide", "--help"], ["--guide", "--guide"]]) {
      const p = await sandbox();
      const before = snapshot(p);
      const run = await guide(p, ["1"], {}, argv);
      expect([argv, run.code]).toEqual([argv, 2]);
      expect([argv, run.shown]).toEqual([argv, [Inst.GUIDE_STANDS_ALONE]]);
      expect(run.prompts).toEqual([]);
      expect(readLog(p, "systemctl.log")).toBe("");
      expect(snapshot(p)).toEqual(before);
    }
    expect(Inst.GUIDE_STANDS_ALONE).toContain("--sudo");
  });

  test("as root the guide asks nothing", async () => {
    const p = await sandbox();
    const run = await guide(p, ["1"], { euid: 0 });
    expect(run.code).toBe(1);
    expect(run.shown.join("\n")).toContain("never runs as root");
    expect(run.prompts).toEqual([]);
    expect(readLog(p, "systemctl.log")).toBe("");
  });

  test("the end of input at any question ends the guide with one clear line and nothing changed", async () => {
    const cases: Array<[Way, number]> = [];
    for (let k = 0; k <= WAYS.entra.answers.length; k++) cases.push(["entra", k]);
    for (const way of ["access", "tunnel"] as const) cases.push([way, 0], [way, 2], [way, WAYS[way].answers.length]);
    for (const [way, k] of cases) {
      const p = await sandbox();
      await WAYS[way].prepare(p);
      const before = snapshot(p);
      const run = await guide(p, WAYS[way].answers.slice(0, k));
      expect([way, k, run.code]).toEqual([way, k, 1]);
      expect([way, k, run.shown.at(-1)]).toEqual([way, k, Inst.GUIDE_INPUT_ENDED]);
      expect(run.prompts).toHaveLength(k + 1);
      expect(run.runCalls).toEqual([]);
      expect(snapshot(p)).toEqual(before);
      nothingRun(p);
    }
  }, SLOW);

  test("an answer the installer refuses is asked again with the installer's own reason; the answer itself is never printed back", async () => {
    const p = await sandbox();
    const pasted = "ghp_SECRETvalue0123456789 extra";
    const run = await guide(p, ["1", pasted, ORIGIN, TEAM, "tooShort", AUD, "", "", "", "", ""]);
    expect(run.code).toBe(0);
    const shown = run.shown.join("\n");
    expect(shown).toContain("Not accepted: --public-origin must be https://<host name>[:port] in lower case, without a path or a trailing slash");
    expect(shown).toContain("Not accepted: --cf-aud must be the audience tag: letters and digits only");
    expect(shown).not.toContain("SECRETvalue");
    expect(shown).not.toContain("tooShort");
    // The reason is the plan's own sentence for that value, not a copy of the rule.
    const flags = parseArgs(["--public-origin", "https://" + pasted, "--cf-team", TEAM, "--cf-aud", AUD]);
    const plan = planInstall(await gatherFacts(flags, deps(p, [] as string[])), flags, NOW);
    expect(plan.status).toBe("refused");
    const own = plan.status === "refused" ? plan.refusals.filter((r) => r.startsWith("--public-origin")) : [];
    expect(own).toHaveLength(1);
    expect(shown).toContain("Not accepted: " + own[0]);
    expect(printedCommand(run)).toBe(commandLine(p, WAYS.access.argv(p).filter((a) => a !== "--owner-email" && a !== OWNER)));
  }, SLOW);

  test("three refusals of the same question end the guide with nothing changed", async () => {
    for (const answers of [["1", "not an address", "http://deckterm.example.test", "https://Deckterm.Example.Test"], ["7", "x", "maybe"], ["2", ORIGIN, "perhaps", "?", "yes please"]]) {
      const p = await sandbox();
      const before = snapshot(p);
      const run = await guide(p, [...answers, ORIGIN, "y"]);
      expect([answers, run.code]).toEqual([answers, 1]);
      expect(run.shown.at(-1)).toBe(Inst.GUIDE_THREE_TIMES);
      expect(run.prompts).toHaveLength(answers.length);
      expect(run.runCalls).toEqual([]);
      expect(snapshot(p)).toEqual(before);
      nothingRun(p);
    }
  }, SLOW);

  test("input with spaces around it, an address without https:// or with a trailing slash, ~ paths and an empty answer where there is no default", async () => {
    const p = await sandbox();
    mkdirSync(join(p.home, "projects"), { mode: 0o700 });
    const run = await guide(p, ["  2  ", "", "  deckterm.example.test/ ", "n", "n", " ", " ~/dk-state ", " ~ , ~/projects ", ""]);
    expect(run.code).toBe(0);
    expect(run.shown.join("\n")).toContain("Not accepted: this question needs an answer; it has no default.");
    expect(printedCommand(run)).toBe(
      commandLine(p, ["--public-origin", ORIGIN, "--publish-mode", "cloudflare-tunnel", "--single-tenant",
        "--state-dir", join(p.home, "dk-state"), "--allowed-roots", p.home + "," + join(p.home, "projects")]),
    );
  }, SLOW);

  test("a relative key path is refused with the installer's reason; Enter then takes the path the install guide's command makes", async () => {
    const p = await sandbox();
    await signInFiles(p);
    const run = await guide(p, ["3", ORIGIN, TENANT, CLIENT, "keys/deckterm-oidc-key.pem", "", "", "", "", "", ""]);
    expect(run.code).toBe(0);
    expect(run.shown.join("\n")).toContain("Not accepted: --entra-key-file takes the full path of the private key file");
    expect(run.shown.join("\n")).not.toContain("keys/deckterm-oidc-key.pem");
    expect(printedCommand(run)).toBe(commandLine(p, WAYS.entra.argv(p)));
  }, SLOW);

  test("a key problem found once all four Entra values are known goes back to the key question; the certificate is not asked again", async () => {
    const p = await sandbox();
    const files = await signInFiles(p, 0o640);
    const run = await guide(p, ["3", ORIGIN, TENANT, CLIENT, "", "", () => { chmodSync(files.key, 0o600); return ""; }, "", "", "", ""]);
    expect(run.code).toBe(0);
    const reason = run.shown.find((line) => line.startsWith("Not accepted: --entra-key-file: "));
    expect(reason).toBeDefined();
    expect(reason).toContain("Fix: ");
    expect(run.prompts.filter((line) => line.startsWith("Key file ["))).toHaveLength(2);
    expect(run.prompts.filter((line) => line.startsWith("Certificate file ["))).toHaveLength(1);
    // No byte of the key reaches the screen.
    for (const line of files.keyLines) expect(run.shown.join("\n")).not.toContain(line);
  }, SLOW);

  test("a default the installer refuses is asked for by itself, with the reason", async () => {
    const p = await sandbox();
    mkdirSync(join(p.home, ".deckterm"), { mode: 0o700 });
    writeFileSync(join(p.home, ".deckterm", "notes.txt"), "mine");
    const run = await guide(p, ["2", ORIGIN, "n", "", "~/dk-state", ""]);
    expect(run.code).toBe(0);
    expect(run.shown.join("\n")).toContain("Not accepted: the state folder is not empty; choose an empty or new folder with --state-dir");
    expect(run.prompts.filter((line) => line.startsWith("Port ["))).toEqual([]);
    expect(printedCommand(run)).toBe(
      commandLine(p, ["--public-origin", ORIGIN, "--publish-mode", "cloudflare-tunnel", "--single-tenant", "--state-dir", join(p.home, "dk-state")]),
    );
  }, SLOW);

  test("a pasted key is read to its end without being kept or printed, and the guide stops", async () => {
    const p = await sandbox();
    const before = snapshot(p);
    const body = "MIIEvQIBADANBgkqhkiG9w0BAQEFAASCBKcwggSjAgEAAoIBAQC7guidetest";
    const dashes = "-".repeat(5);
    const run = await guide(p, ["3", ORIGIN, TENANT, CLIENT, dashes + "BEGIN PRIVATE " + "KEY" + dashes, body, body, dashes + "END PRIVATE " + "KEY" + dashes, "y", "y"]);
    expect(run.code).toBe(1);
    expect(run.shown.at(-1)).toBe(Inst.GUIDE_KEY_PASTED);
    expect(run.shown.join("\n")).not.toContain(body);
    expect(run.left).toEqual(["y", "y"]);
    expect(snapshot(p)).toEqual(before);
    nothingRun(p);
  }, SLOW);

  test("when the root step is needed the guide prints the plan as the command does, adds the command to run again, never asks to install and never runs sudo", async () => {
    for (const isolation of ["", "y"]) {
      const p = await sandbox();
      await rm(join(p.root, "linger"));
      const answers = ["1", ORIGIN, TEAM, AUD, "", isolation, "n", ""];
      const run = await guide(p, answers);
      expect(run.code).toBe(1);
      const argv = ["--public-origin", ORIGIN, "--cf-team", TEAM, "--cf-aud", AUD, ...(isolation ? ["--isolation"] : [])];
      const command = commandLine(p, argv);
      expect(printedCommand(run)).toBe(command);
      const flagLines: string[] = [];
      expect(await runInstaller(argv, deps(p, flagLines))).toBe(1);
      // The plan as the guide prints it (round 5, N2): the command's plan, but
      // the line about --sudo points at the printed command, or, with
      // isolation, does not name --sudo.
      const typed = parseArgs(argv);
      const now = await gatherFacts(typed, deps(p, [] as string[]));
      const guidedLines = formatPlan(planInstall(now, typed, NOW), now, true);
      expect(run.shown.slice(-(guidedLines.length + 2))).toEqual([...guidedLines, Inst.GUIDE_ROOT_STEP_AGAIN, "  " + command]);
      expect(guidedLines.filter((line, at) => line !== flagLines[at])).toEqual(
        isolation ? ["(from that root-owned copy; the installer cannot run this step itself, because only a person can make the copy)."] : [Inst.GUIDE_SUDO_HINT],
      );
      expect(guidedLines).toHaveLength(flagLines.length);
      expect(run.prompts.some((line) => line.startsWith("Install now?"))).toBe(false);
      expect(run.runCalls).toEqual([]);
      expect(readLog(p, "sudo.log")).toBe("");
      if (isolation) expect(run.shown.join("\n")).toContain("root-owned copy");
    }
  }, SLOW);

  test("an installed host: the guide says there is nothing to do and asks nothing", async () => {
    const p = await sandbox();
    expect(await runInstaller(WAYS.tunnel.argv(p), deps(p, [] as string[]))).toBe(0);
    const run = await guide(p, ["1"]);
    expect(run.code).toBe(0);
    expect(run.shown[0]).toStartWith("Nothing to do");
    expect(run.prompts).toEqual([]);
  }, SLOW);

  test("an answer with a control character (an arrow key, a paste) is asked again and never printed back", async () => {
    const p = await sandbox();
    const run = await guide(p, ["\x1b[A", "2", "deckterm.example.test\x00x", ORIGIN, "", "", ""]);
    expect(run.code).toBe(0);
    expect(run.shown.filter((line) => line.startsWith("Not accepted: the answer holds a control character"))).toHaveLength(2);
    for (const line of run.shown) expect([line, /[\x00-\x1f\x7f]/.test(line)]).toEqual([line, false]);
    expect(printedCommand(run)).toBe(commandLine(p, WAYS.tunnel.argv(p)));
  }, SLOW);

  test("plain lines only: no escape sequence, carriage return or other control character, for a phone or a slow terminal", async () => {
    const p = await sandbox();
    const run = await guide(p, ["1", "deckterm", ORIGIN, TEAM, AUD, "", "maybe", "", "n", "", "", "", ""]);
    expect(run.code).toBe(0);
    for (const line of run.shown) expect([line, /[\x00-\x1f\x7f]/.test(line)]).toEqual([line, false]);
  }, SLOW);
});

describe("guided mode: the command line around it", () => {
  test("--help names the guide first", async () => {
    expect(USAGE.split("\n")[0]).toContain("bash scripts/install.sh --guide");
    const p = await sandbox();
    const lines: string[] = [];
    expect(await runInstaller(["--help"], deps(p, lines))).toBe(0);
    expect(lines[0]).toContain("--guide");
  });

  test("a run with no arguments points to the guide first, then prints exactly what it printed before", async () => {
    const p = await sandbox();
    const lines: string[] = [];
    expect(await runInstaller([], deps(p, lines))).toBe(1);
    expect(lines[0]).toBe(Inst.GUIDE_POINTER);
    expect(Inst.GUIDE_POINTER).toContain("bash scripts/install.sh --guide");
    const flags = parseArgs([]);
    const facts = await gatherFacts(flags, deps(p, [] as string[]));
    expect(lines.slice(1)).toEqual(formatPlan(planInstall(facts, flags, NOW), facts));
    expect(lines[1]).toStartWith("DeckTerm installer: refused, nothing was changed");
  });

  test("the guide holds no copy of the installer's rules: it calls the installer's own functions and none of its checks", () => {
    const source = readFileSync(join(repoRoot, "scripts", "install.ts"), "utf8");
    const start = source.indexOf("// ── Guided mode");
    expect(start).toBeGreaterThan(-1);
    const end = source.indexOf("\n// ── ", start + 10);
    const section = source.slice(start, end === -1 ? undefined : end);
    for (const call of ["parseArgs(", "gatherFacts(", "planInstall(", "formatPlan(", "runInstaller("]) expect([call, section.includes(call)]).toEqual([call, true]);
    for (const rule of [
      "PUBLIC_ORIGIN_PATTERN", "publicOriginProblem", "LOWER_CASE_GUID", "SIGN_IN_FILE_PATTERN", "STATE_DIR_PATTERN",
      "ACCOUNT_PATTERN", "forbiddenCharacter", "isPlaceholderValue", "companySignInSettings", "companySignInChosen",
      "INSTALLER_MODES", "validateOidcConfig", "validateStartupConfig", "SERVICE_PORTS", "COMPANY_SIGN_IN_MODE",
    ]) {
      expect([rule, section.includes(rule)]).toEqual([rule, false]);
    }
  });

  test("the line reader gives one line per question, keeps what came after it, gives a last line without a newline once, then the end", async () => {
    const letter = new TextEncoder().encode("é");
    const chunks = [
      new TextEncoder().encode("1\nhttps://deck"),
      new TextEncoder().encode("term.example.test\r\n"),
      new Uint8Array(0),
      // A two-byte letter split between two chunks.
      letter.slice(0, 1),
      new Uint8Array([...letter.slice(1), ...new TextEncoder().encode("té\n")]),
      new TextEncoder().encode("last"),
    ];
    let opened = 0;
    const written: string[] = [];
    const read = Inst.lineReader(() => {
      opened++;
      return new ReadableStream<Uint8Array>({ start(c) { for (const chunk of chunks) c.enqueue(chunk); c.close(); } });
    }, (text) => written.push(text));
    expect(opened).toBe(0);
    expect(await read("Answer [1]: ")).toBe("1");
    expect(opened).toBe(1);
    expect(await read("Address: ")).toBe("https://deckterm.example.test\r");
    expect(await read("")).toBe("été");
    expect(await read("")).toBe("last");
    expect(await read("")).toBe(null);
    expect(await read("Install now? [y/N]: ")).toBe(null);
    expect(written).toEqual(["Answer [1]: ", "Address: ", "Install now? [y/N]: "]);
    const empty = Inst.lineReader(() => new ReadableStream<Uint8Array>({ start(c) { c.close(); } }), () => {});
    expect(await empty("x")).toBe(null);
    expect(await empty("x")).toBe(null);
  });
});


describe("guided mode, round 2 of the review", () => {
  test("the opening lines say that the answers are shown again as one command and that none of them is a secret", async () => {
    const p = await sandbox();
    const run = await guide(p, [...WAYS.tunnel.answers, ""]);
    expect(run.code).toBe(0);
    expect(run.shown.slice(0, 3)).toEqual([
      "DeckTerm guided install: a few questions, then the same install as one command and the installer's plan.",
      "Nothing on this machine changes until you answer yes at the end. Press Enter to take the value in [brackets].",
      "Your answers are shown again at the end as one command. None of them is a secret, so never paste a password, token or key.",
    ]);
  }, SLOW);

  test("a key whose first line alone was typed or pasted: one line says the guide reads on and that Ctrl-D ends it, before it reads on", async () => {
    const p = await sandbox();
    const before = snapshot(p);
    const dashes = "-".repeat(5);
    const run = await guide(p, ["3", ORIGIN, TENANT, CLIENT, dashes + "BEGIN PRIVATE " + "KEY" + dashes]);
    expect(run.code).toBe(1);
    const at = run.shown.indexOf(Inst.GUIDE_PEM_READING);
    expect(at).toBeGreaterThan(-1);
    expect(Inst.GUIDE_PEM_READING).toContain("Ctrl-D");
    // The line comes first; then the guide reads on (a read with no prompt), then it stops.
    expect(run.shown[at + 1]).toBe("");
    expect(run.shown.at(-1)).toBe(Inst.GUIDE_KEY_PASTED);
    expect(snapshot(p)).toEqual(before);
    nothingRun(p);
  }, SLOW);

  test("a key pasted at the final question is read to its end the same way, nothing is installed, and what follows it stays unread", async () => {
    const p = await sandbox();
    const before = snapshot(p);
    const dashes = "-".repeat(5);
    const body = "MIIEvQIBADANBgkqhkiG9w0BAQEFAASCBKcwggSjAgEAAoIBAQC7roundtwo";
    const run = await guide(p, [...WAYS.tunnel.answers, dashes + "BEGIN PRIVATE " + "KEY" + dashes, body, dashes + "END PRIVATE " + "KEY" + dashes, "y"]);
    expect(run.code).toBe(1);
    expect(run.shown).toContain(Inst.GUIDE_PEM_READING);
    expect(run.shown.at(-1)).toBe(Inst.GUIDE_KEY_PASTED);
    expect(run.shown.join("\n")).not.toContain(body);
    expect(run.left).toEqual(["y"]);
    expect(run.runCalls).toEqual([]);
    expect(snapshot(p)).toEqual(before);
    nothingRun(p);
  }, SLOW);

  test("the line reader keeps a byte-order mark and does not turn bytes that are not UTF-8 into a clean line", async () => {
    const path = "/home/svc/.deckterm";
    const stream = (bytes: Uint8Array) => () => new ReadableStream<Uint8Array>({ start(c) { c.enqueue(bytes); c.close(); } });
    const withMark = new Uint8Array([0xef, 0xbb, 0xbf, ...new TextEncoder().encode(path + "\n")]);
    const line = await Inst.lineReader(stream(withMark), () => {})("");
    expect(line).not.toBe(path);
    expect(line).toBe("﻿" + path);
    const broken = new Uint8Array([...new TextEncoder().encode("/home/svc/.deck"), 0xff, 0xfe, ...new TextEncoder().encode("term\n")]);
    const read = await Inst.lineReader(stream(broken), () => {})("");
    expect(read).not.toBe(path);
    expect(read).not.toBe("/home/svc/.deckterm");
    expect(read).toContain("�");
  });
});


describe("guided mode, round 3: a stranger's notes", () => {
  const cmd = commandLine;

  test("N1, N2: a refusal that no answer can cure is told before the first question, and the guide stops", async () => {
    for (const rel of ["deploy/systemd/deckterm-backup.service", "deploy/systemd/deckterm.service"]) {
      const p = await sandbox();
      chmodSync(join(p.src, rel), 0o666);
      const before = snapshot(p);
      const run = await guide(p, [...WAYS.tunnel.answers, "y"]);
      expect([rel, run.code]).toEqual([rel, 1]);
      expect([rel, run.prompts]).toEqual([rel, []]);
      expect(run.shown[0]).toBe(Inst.GUIDE_BEFORE_ANY_QUESTION);
      expect(run.shown.some((line) => line.startsWith("  - the release you install from is not safe") && line.includes(rel) && line.includes("Fix: "))).toBe(true);
      expect(run.shown.at(-1)).toBe(Inst.GUIDE_FIX_THEN_AGAIN);
      expect(run.shown.join("\n")).not.toContain("Not accepted");
      expect(snapshot(p)).toEqual(before);
      nothingRun(p);
    }
  }, SLOW);

  test("N8: the key pair not made yet: the guide names the missing files by their questions, points to section 8.3, and a missing file is not one of the three tries", async () => {
    const p = await sandbox();
    let files: Awaited<ReturnType<typeof signInFiles>> | null = null;
    const make = async () => {
      files = await signInFiles(p);
      return "";
    };
    // Key and certificate: Enter (the paths of 8.3); then Enter four times with no files, then make them.
    const run = await guide(p, ["3", ORIGIN, TENANT, CLIENT, "", "", "", "", "", make, "", "", "", ""]);
    expect(run.code).toBe(0);
    const shown = run.shown.join("\n");
    expect(shown).toContain(Inst.guideMissingPairNote(["key", "cert"]));
    expect(Inst.guideMissingPairNote(["key", "cert"])).toContain('"Key file"');
    expect(Inst.guideMissingPairNote(["key", "cert"])).toContain('"Certificate file"');
    expect(Inst.guideMissingPairNote(["key", "cert"])).toContain('section 8.3, "Make the key and certificate", of docs/install-dedicated-server.md');
    expect(shown).not.toContain("DECKTERM_");
    expect(shown).not.toContain(Inst.GUIDE_THREE_TIMES);
    expect(shown).not.toContain("Not accepted");
    expect(files).not.toBeNull();
    expect(printedCommand(run)).toBe(cmd(p, WAYS.entra.argv(p)));
  }, SLOW);

  test("N8: only the certificate missing, then only the key missing: each is named alone, at its own question", async () => {
    {
      const p = await sandbox();
      const files = await signInFiles(p);
      renameSync(files.cert, files.cert + ".away");
      const run = await guide(p, ["3", ORIGIN, TENANT, CLIENT, "", "", () => { renameSync(files.cert + ".away", files.cert); return ""; }, "", "", "", ""]);
      expect(run.code).toBe(0);
      expect(run.shown).toContain(Inst.guideMissingPairNote(["cert"]));
      expect(run.prompts.filter((line) => line.startsWith("Certificate file ["))).toHaveLength(2);
    }
    {
      const p = await sandbox();
      const files = await signInFiles(p);
      renameSync(files.key, files.key + ".away");
      const run = await guide(p, ["3", ORIGIN, TENANT, CLIENT, "", "", () => { renameSync(files.key + ".away", files.key); return ""; }, "", "", "", ""]);
      expect(run.code).toBe(0);
      const at = run.shown.indexOf(Inst.guideMissingPairNote(["key"]));
      expect(at).toBeGreaterThan(-1);
      // Shown at the key question, which is asked again; the certificate is not.
      expect(run.shown[at + 2]).toStartWith("Key file [");
      expect(run.prompts.filter((line) => line.startsWith("Key file ["))).toHaveLength(2);
      expect(run.prompts.filter((line) => line.startsWith("Certificate file ["))).toHaveLength(1);
    }
  }, SLOW);

  test("N8: a key file that exists and is wrong still counts as a try", async () => {
    const p = await sandbox();
    await signInFiles(p, 0o640);
    const run = await guide(p, ["3", ORIGIN, TENANT, CLIENT, "", "", "", "", ""]);
    expect(run.code).toBe(1);
    expect(run.shown.at(-1)).toBe(Inst.GUIDE_THREE_TIMES);
  }, SLOW);

  test("N9: the port question names its range, and when none is free the guide asks for a port without naming an option", async () => {
    const p = await sandbox();
    const busy = [...Array.from({ length: 27 }, (_, i) => 4173 + i), 4300];
    writeFileSync(join(p.root, "ports"), busy.map((port) => "LISTEN 0 4096 127.0.0.1:" + port + " 0.0.0.0:*").join("\n") + "\n");
    const run = await guide(p, ["2", ORIGIN, "n", "", "4300", "not a port", "4301", ""]);
    expect(run.code).toBe(0);
    const shown = run.shown.join("\n");
    expect(shown).toContain("Port: the first free one in 4173-4199");
    expect(run.prompts).toContain("Port [first free in 4173-4199]: ");
    expect(shown).toContain("Not accepted: No free port in 4173-4199: type a port.");
    expect(shown).toContain("Not accepted: port 4300 is already in use by another program; type another port, or press Enter for the first free one");
    expect(shown).toContain("Not accepted: The port must be a number from 1024 to 65535");
    const beforeCommand = run.shown.slice(0, run.shown.indexOf(COMMAND_INTRO)).join("\n");
    expect(beforeCommand).not.toContain("--port");
    expect(printedCommand(run)).toBe(cmd(p, ["--public-origin", ORIGIN, "--publish-mode", "cloudflare-tunnel", "--single-tenant", "--port", "4301"]));
  }, SLOW);

  test("N10, N11: the printed command starts with a cd into the release folder, as one shell word, and says what it is for", async () => {
    const p = await sandbox();
    const odd = join(p.root, "my release");
    renameSync(p.src, odd);
    const run = await guide(p, [...WAYS.tunnel.answers, ""], { sourceDir: odd });
    expect(run.code).toBe(0);
    expect(printedCommand(run)).toBe("cd '" + odd + "' && " + ["bash", "scripts/install.sh", ...WAYS.tunnel.argv(p)].join(" "));
    expect(COMMAND_INTRO).toContain("on another server");
    expect(COMMAND_INTRO).toContain('"Nothing to do"');
  }, SLOW);

  test("N12: after the yes the plan is not printed a second time when it did not change", async () => {
    const p = await sandbox();
    const run = await guide(p, [...WAYS.tunnel.answers, "y"]);
    expect(run.code).toBe(0);
    expect(run.screen.filter((line) => line.startsWith("DeckTerm installer (install) for "))).toHaveLength(1);
    expect(run.shown).not.toContain(Inst.GUIDE_PLAN_CHANGED);
  }, SLOW);

  test("N12: when the machine changed between the plan and the yes, the plan is printed again with a line that says so", async () => {
    const p = await sandbox();
    const run = await guide(p, [...WAYS.tunnel.answers, () => {
      writeFileSync(join(p.root, "ports"), "LISTEN 0 4096 127.0.0.1:4173 0.0.0.0:*\n");
      return "y";
    }, "y"]);
    expect(run.code).toBe(0);
    const at = run.shown.indexOf(Inst.GUIDE_PLAN_CHANGED);
    expect(at).toBeGreaterThan(-1);
    expect(run.shown[at + 1]).toStartWith("DeckTerm installer (install) for ");
    expect(run.shown.slice(at).join("\n")).toContain("port 4174");
    // Round 4: the changed plan is asked about again; with yes it is carried out.
    expect(run.prompts.at(-1)).toBe(Inst.GUIDE_ASK_AGAIN);
    expect(readFileSync(layoutFor(p.home).settingsFile, "utf8")).toContain("PORT=4174");
  }, SLOW);

  test("N13: the isolation question says that a yes means a root step from a root-owned copy first, and the install after that", async () => {
    const p = await sandbox();
    const run = await guide(p, [...WAYS.access.answers, ""]);
    expect(run.code).toBe(0);
    const at = run.prompts.indexOf("Per-user isolation? [y/N]: ");
    expect(at).toBeGreaterThan(-1);
    expect(run.shown.join("\n")).toContain("With yes, an administrator runs a root step from a root-owned copy of the release first; the install happens after that");
  }, SLOW);
});


// Guided install, round 4: the coordinator's rulings on round 3.
describe("guided mode, round 4", () => {
  test("R1: a plan that changed after the yes is asked about again, and a no installs nothing", async () => {
    const p = await sandbox();
    const run = await guide(p, [...WAYS.tunnel.answers, () => {
      writeFileSync(join(p.root, "ports"), "LISTEN 0 4096 127.0.0.1:4173 0.0.0.0:*\n");
      return "y";
    }, "n"]);
    expect(run.code).toBe(0);
    const at = run.shown.indexOf(Inst.GUIDE_PLAN_CHANGED);
    expect(at).toBeGreaterThan(-1);
    expect(run.prompts.at(-1)).toBe(Inst.GUIDE_ASK_AGAIN);
    expect(run.shown.at(-1)).toBe("Nothing was installed.");
    expect(existsSync(layoutFor(p.home).settingsFile)).toBe(false);
    expect(existsSync(join(p.home, ".deckterm"))).toBe(false);
    expect(run.runCalls).toEqual([]);
    nothingRun(p);
  }, SLOW);

  test("R1: a flag-driven run never asks again", async () => {
    const p = await sandbox();
    const lines: string[] = [];
    const asked: string[] = [];
    expect(await runInstaller(WAYS.tunnel.argv(p), deps(p, lines, { readLine: async (prompt) => { asked.push(prompt); return null; } }))).toBe(0);
    expect(asked).toEqual([]);
    expect(lines).not.toContain(Inst.GUIDE_PLAN_CHANGED);
  }, SLOW);

  test("R3: backup units of an earlier install do not stop the guide early: the backup question shows why, and a no goes on", async () => {
    const p = await sandbox();
    const unitDir = join(p.home, ".config", "systemd", "user");
    mkdirSync(unitDir, { recursive: true, mode: 0o700 });
    writeFileSync(join(unitDir, "deckterm-backup.service"), "[Unit]\n", { mode: 0o644 });
    writeFileSync(join(unitDir, "deckterm-backup.timer"), "[Unit]\n", { mode: 0o644 });
    const before = snapshot(p);
    const run = await guide(p, ["2", ORIGIN, "", "n", "", "n"]);
    expect(run.code).toBe(0);
    expect(run.shown).not.toContain(Inst.GUIDE_BEFORE_ANY_QUESTION);
    const reason = run.shown.findIndex((line) => line.startsWith("Not accepted: found backup unit files in "));
    expect(reason).toBeGreaterThan(-1);
    expect(run.shown.slice(reason + 1).find((line) => line.endsWith(": "))).toBe("Daily backup? [Y/n]: ");
    expect(run.prompts.filter((line) => line === "Daily backup? [Y/n]: ")).toHaveLength(2);
    expect(printedCommand(run)).toBe(commandLine(p, ["--public-origin", ORIGIN, "--publish-mode", "cloudflare-tunnel", "--single-tenant"]));
    expect(snapshot(p)).toEqual(before);
    nothingRun(p);
  }, SLOW);

  test("R3: the walk's case, a release under a folder others can write, still stops before the first question, with what is there without the backup", async () => {
    const p = await sandbox();
    const open = join(p.root, "open");
    mkdirSync(open);
    chmodSync(open, 0o777);
    const src = join(open, "src");
    renameSync(p.src, src);
    const run = await guide(p, [...WAYS.tunnel.answers, "y"], { sourceDir: src });
    expect(run.code).toBe(1);
    expect(run.prompts).toEqual([]);
    expect(run.shown[0]).toBe(Inst.GUIDE_BEFORE_ANY_QUESTION);
    expect(run.shown.some((line) => line.startsWith("  - the release you install from is not safe: " + open + " ") && line.includes("deploy/systemd/deckterm.service is in it"))).toBe(true);
    // The backup units come only with the backup; the list holds what is there without it.
    expect(run.shown.join("\n")).not.toContain("deckterm-backup");
    expect(run.shown.at(-1)).toBe(Inst.GUIDE_FIX_THEN_AGAIN);
    nothingRun(p);
  }, SLOW);
});


// Guided install, round 5: the second walk's notes N2 and N4.
describe("guided mode, round 5", () => {
  test("N2: in a guided run the root step points --sudo at the printed command, never at --guide", async () => {
    const p = await sandbox();
    await rm(join(p.root, "linger"));
    const run = await guide(p, [...WAYS.tunnel.answers]);
    expect(run.code).toBe(1);
    const text = run.shown.join("\n");
    expect(text).toContain(Inst.GUIDE_SUDO_HINT);
    expect(Inst.GUIDE_SUDO_HINT).toContain("add --sudo to the command the guide printed (not to --guide)");
    expect(text).not.toContain("run this installer again with --sudo");
    // The command it means is printed right after the plan.
    expect(run.shown.indexOf(Inst.GUIDE_ROOT_STEP_AGAIN)).toBeGreaterThan(run.shown.indexOf(Inst.GUIDE_SUDO_HINT));
    nothingRun(p);
  }, SLOW);

  test("N2: with per-user isolation the guided root step does not mention --sudo at all", async () => {
    const p = await sandbox();
    await rm(join(p.root, "linger"));
    const run = await guide(p, ["1", ORIGIN, TEAM, AUD, "", "y", "", ""]);
    expect(run.code).toBe(1);
    expect(run.shown.filter((line) => line.includes("--sudo"))).toEqual([]);
    expect(run.shown.some((line) => line.startsWith("  sudo bash /usr/local/src/deckterm/scripts/install-root.sh --user "))).toBe(true);
    nothingRun(p);
  }, SLOW);
});

// Reached through su or sudo on a new server, before any login and before the
// root step: the account's own systemd does not run yet.
describe("guided mode: the account's own systemd does not answer yet", () => {
  const uid = process.getuid!();

  test("the stop before the first question is one line that names the command to run and the shell to come back to; nothing is written", async () => {
    const p = await sandbox();
    await rm(join(p.root, "linger"));
    writeFileSync(join(p.root, "no-user-manager"), "");
    const before = snapshot(p);
    // No XDG_RUNTIME_DIR in the shell, as after sudo -u, sudo -i or su -: the installer looks in /run/user/<uid>.
    const run = await guide(p, [...WAYS.tunnel.answers, "y"], { xdgRuntimeDir: undefined });
    expect(run.code).toBe(1);
    expect(run.prompts).toEqual([]);
    const wayOn = Inst.noUserManagerRefusal({ user: USER, uid, linger: false, xdgRuntimeDir: "/run/user/" + uid });
    expect(run.shown).toEqual([Inst.GUIDE_BEFORE_ANY_QUESTION, "  - " + wayOn, Inst.GUIDE_FIX_THEN_AGAIN]);
    expect(wayOn).toContain("sudo loginctl enable-linger " + USER);
    expect(wayOn.endsWith("run this again from this shell")).toBe(true);
    expect(snapshot(p)).toEqual(before);
    nothingRun(p);
  }, SLOW);

  test("with another account's runtime folder in the shell (plain su) the line sends to a login shell, also once lingering is on", async () => {
    const p = await sandbox();
    writeFileSync(join(p.root, "no-user-manager"), "");
    const lingering = await guide(p, [...WAYS.tunnel.answers, "y"]);
    expect(lingering.code).toBe(1);
    expect(lingering.prompts).toEqual([]);
    expect(lingering.shown[1]).toBe("  - " + Inst.noUserManagerRefusal({ user: USER, uid, linger: true, xdgRuntimeDir: join(p.root, "run") }));
    expect(lingering.shown[1]).toContain("Run this again from a login shell of the account (sudo -iu " + USER + ", or su - " + USER + ")");
    expect(lingering.shown[1]).not.toContain("enable-linger");
    await rm(join(p.root, "linger"));
    const off = await guide(p, [...WAYS.tunnel.answers, "y"]);
    expect(off.code).toBe(1);
    expect(off.shown[1]).toContain("sudo loginctl enable-linger " + USER);
    expect(off.shown[1]).toContain("from a login shell of the account (sudo -iu " + USER + ", or su - " + USER + ")");
    nothingRun(p);
  }, SLOW);
});

// The root helper on an installed server (brief helper-fresh): the guide goes
// through the same plan, so on a server whose install uses per-user isolation
// and whose root helper differs from the running release's copy it says what
// is left, prints the root step for isolation and asks nothing.
describe("the guide on an installed server whose root helper differs", () => {
  test("says DeckTerm is installed, prints the root step for isolation of the running release, asks nothing, exit 1", async () => {
    const p = await sandbox();
    expect(await runInstaller(WAYS.tunnel.argv(p), deps(p, [] as string[]))).toBe(0);
    const layout = layoutFor(p.home);
    const releaseId = readdirSync(layout.releasesDir)[0]!;
    const running = join(layout.releasesDir, releaseId, "scripts", "broker");
    const helperDir = join(p.root, "helper-lib");
    mkdirSync(running, { recursive: true });
    mkdirSync(helperDir, { mode: 0o755 });
    // The running release names itself (its package.json agrees with its folder).
    writeFileSync(join(layout.releasesDir, releaseId, "package.json"), JSON.stringify({ version: releaseId }));
    for (const name of ["deckterm-broker", "deckterm-capture", "deckterm-fs-helper"]) {
      writeFileSync(join(running, name), "# " + name + " of the running release\n");
      writeFileSync(join(helperDir, name), "# " + name + (name === "deckterm-broker" ? " of another release" : " of the running release") + "\n");
      chmodSync(join(helperDir, name), 0o755);
    }
    writeFileSync(layout.settingsFile, readFileSync(layout.settingsFile, "utf8") + "DECKTERM_OS_ISOLATION=1\n");
    const run = await guide(p, ["1"], { helperDir, helperSettingsFile: join(p.root, "no-helper-settings.json"), helperOwnerUid: process.getuid!() });
    expect(run.code).toBe(1);
    expect(run.prompts).toEqual([]);
    expect(run.runCalls).toEqual([]);
    expect(run.shown.slice(0, 4)).toEqual([
      "DeckTerm is already installed for " + USER + " (~/apps/deckterm/shared/install.json); nothing was changed. This install uses per-user isolation (DECKTERM_OS_ISOLATION in ~/apps/deckterm/shared/.env), and the root helper installed on this server differs from the copy in the running release " +
        releaseId + " (deckterm-broker) and is no kept release's copy.",
      "If a newer release's root helper was installed on this server before upgrading to that release (the safe order of docs/install-dedicated-server.md, section 7), nothing is needed. Otherwise (the usual case) run the root step below. DeckTerm's own check reports the same difference in the Setup panel's doctor and in its log.",
      "The root step, when it is needed (see above), runs once, as root. What it would fix:",
      "  - the root helper installed on this server differs from the copy in the running release " + releaseId + " (deckterm-broker) and is no kept release's copy",
    ]);
    expect(run.shown).toContain("  sudo bash /usr/local/src/deckterm/scripts/install-root.sh --user " + USER + " --isolation");
    expect(run.shown.slice(-2)).toEqual([
      "(from that root-owned copy; the installer cannot run this step itself, because only a person can make the copy).",
      'After it has run, restart DeckTerm as this account (systemctl --user restart deckterm.service; people\'s terminals stay), because DeckTerm reads the root helper when it starts. Then this command says "Nothing to do" again.',
    ]);
    expect(readLog(p, "sudo.log")).toBe("");
  }, SLOW);
});
