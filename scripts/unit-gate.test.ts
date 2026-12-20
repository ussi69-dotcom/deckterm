// tests/unit-gate.sh runs the unit tests with a home folder of their own and
// a clean environment, so that a test which falls back to "the default state
// folder" can never reach the live one of the account that runs the tests.
// These cases start the script with a stand-in for Bun that records what it
// was given, once per start. Asked for its version, the stand-in answers with
// the text of the file "version" beside it and records nothing.
import { afterAll, describe, expect, test } from "bun:test";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";

const repoRoot = resolve(import.meta.dir, "..");
const script = join(repoRoot, "tests", "unit-gate.sh");
/** The version of Bun this checkout names: the one the script lets through. */
const pinned = readFileSync(join(repoRoot, ".bun-version"), "utf8").trim();

// Scratch folders live under HOME, not under the temporary folder: the script
// refuses a home folder below /tmp, as DeckTerm does.
const base = mkdtempSync(join(process.env.HOME || "/tmp", ".deckterm-unit-gate-"));
afterAll(() => rmSync(base, { recursive: true, force: true }));

const FAKE_BUN = `#!/usr/bin/env bash
if [[ "\${1:-}" == "--version" ]]; then cat "$(dirname "$0")/version"; exit 0; fi
{
  echo "call"
  printf 'cwd=%s\\n' "$PWD"
  for a in "$@"; do printf 'arg=%s\\n' "$a"; done
  env | sort | sed 's/^/env:/'
  if [[ -e "$DECKTERM_STATE_DIR" ]]; then echo "state=exists"; else echo "state=absent"; fi
  if [[ -d "$TMPDIR" ]]; then echo "tmp=folder"; else echo "tmp=missing"; fi
} >> "$HOME/bun.log"
if [[ -e "$HOME/plant-state" ]]; then mkdir -p "$HOME/.deckterm"; fi
if [[ -e "$HOME/exit-code.$2" ]]; then exit "$(cat "$HOME/exit-code.$2")"; fi
if [[ -e "$HOME/exit-code" ]]; then exit "$(cat "$HOME/exit-code")"; fi
exit 0
`;

let count = 0;
/** A caller's home, a folder with the stand-in Bun, and a home for the tests. */
function box() {
  const root = join(base, "box" + ++count);
  const bin = join(root, "bin");
  const callerHome = join(root, "caller");
  const gateHome = join(root, "gate");
  mkdirSync(bin, { recursive: true });
  mkdirSync(callerHome, { recursive: true });
  writeFileSync(join(bin, "bun"), FAKE_BUN);
  chmodSync(join(bin, "bun"), 0o755);
  writeFileSync(join(bin, "version"), pinned + "\n");
  return { root, bin, callerHome, gateHome };
}

/** A folder with only the commands the script itself starts: no bun is on this PATH, whatever the machine has in /usr/bin. */
function toolsOnly(): string {
  const dir = join(base, "tools");
  if (!existsSync(dir)) {
    mkdirSync(dir);
    for (const name of ["bash", "chmod", "dirname", "env", "mkdir", "mktemp", "rm", "tr"]) {
      const found = Bun.which(name, { PATH: "/usr/bin:/bin" });
      if (!found) throw new Error("no " + name + " in /usr/bin or /bin");
      symlinkSync(found, join(dir, name));
    }
  }
  return dir;
}

function run(b: ReturnType<typeof box>, args: string[] = [], env: Record<string, string> = {}, scriptPath: string = script) {
  const result = Bun.spawnSync(["bash", scriptPath, ...args], {
    cwd: b.root,
    env: {
      PATH: b.bin + ":/usr/bin:/bin",
      HOME: b.callerHome,
      DECKTERM_GATE_HOME: b.gateHome,
      ...env,
    },
  });
  return { code: result.exitCode, err: result.stderr.toString(), out: result.stdout.toString() };
}

function log(home: string): string[] {
  return readFileSync(join(home, "bun.log"), "utf8").trim().split("\n");
}

/** What each start of the stand-in recorded, in the order of the starts. */
function calls(home: string): string[][] {
  const starts: string[][] = [];
  for (const line of log(home)) {
    if (line === "call") starts.push([]);
    else starts[starts.length - 1]!.push(line);
  }
  return starts;
}

describe("tests/unit-gate.sh", () => {
  test("with no arguments it runs the whole gate from the checkout: the push tests, then the unit tests, each with a home and an environment of its own", () => {
    const b = box();
    const r = run(b, [], {
      DECKTERM_PUBLISH_MODE: "cloudflare-tunnel",
      DECKTERM_LEGACY_NO_BOOTSTRAP: "1",
      DECKTERM_STATE_DIR: join(b.callerHome, ".deckterm"),
      TMUX: "/somewhere/else,1,0",
    });
    expect(r.err).toContain("[unit-gate] home folder of the tests: " + b.gateHome);
    expect(r.code).toBe(0);
    // The two test commands of CI's unit job, in its order.
    const starts = calls(b.gateHome);
    expect(starts.map((lines) => lines.filter((l) => l.startsWith("arg=")))).toEqual([
      ["arg=run", "arg=test:push"],
      ["arg=run", "arg=test:unit"],
    ]);
    const stateFolders: string[] = [];
    for (const lines of starts) {
      expect(lines).toContain("cwd=" + repoRoot);
      const env = Object.fromEntries(
        lines.filter((l) => l.startsWith("env:")).map((l) => {
          const at = l.indexOf("=");
          return [l.slice(4, at), l.slice(at + 1)];
        }),
      );
      // Nothing of the caller's but PATH; the shell adds its own three names.
      expect(Object.keys(env).filter((k) => !["PWD", "SHLVL", "_", "OLDPWD"].includes(k)).sort()).toEqual([
        "DECKTERM_STATE_DIR",
        "HOME",
        "LANG",
        "PATH",
        "TMPDIR",
      ]);
      expect(env.HOME).toBe(b.gateHome);
      expect(env.LANG).toBe("C.UTF-8");
      expect(env.PATH).toBe(b.bin + ":/usr/bin:/bin");
      // Short enough for a tmux socket below it, and gone afterwards.
      expect(env.TMPDIR).toMatch(/^\/tmp\/dk\.[A-Za-z0-9]{6}$/);
      expect(env.DECKTERM_STATE_DIR!.startsWith(env.TMPDIR + "/")).toBe(true);
      expect(lines).toContain("state=absent");
      expect(lines).toContain("tmp=folder");
      expect(existsSync(env.TMPDIR!)).toBe(false);
      stateFolders.push(env.DECKTERM_STATE_DIR!);
    }
    // Each command gets a state folder that does not exist yet: the unit tests
    // must see DeckTerm create theirs, also after the push tests made one.
    expect(new Set(stateFolders).size).toBe(2);
    expect(stateFolders[1]).toMatch(/\/s$/);
    expect((Bun.spawnSync(["stat", "-c", "%a", b.gateHome]).stdout.toString()).trim()).toBe("700");
  });

  test("with arguments it runs bun test with exactly those arguments", () => {
    const b = box();
    const r = run(b, ["./backend/health-route.test.ts", "-t", "a name with spaces"]);
    expect(r.code).toBe(0);
    expect(log(b.gateHome).filter((l) => l.startsWith("arg="))).toEqual([
      "arg=test",
      "arg=./backend/health-route.test.ts",
      "arg=-t",
      "arg=a name with spaces",
    ]);
  });

  test("the exit status of the tests is its own", () => {
    const b = box();
    mkdirSync(b.gateHome, { recursive: true });
    writeFileSync(join(b.gateHome, "exit-code"), "7\n");
    expect(run(b).code).toBe(7);
  });

  test("when one of the two commands fails the other still runs, and the run fails with the first failure's status", () => {
    const pushRed = box();
    mkdirSync(pushRed.gateHome, { recursive: true });
    writeFileSync(join(pushRed.gateHome, "exit-code.test:push"), "3\n");
    expect(run(pushRed).code).toBe(3);
    expect(calls(pushRed.gateHome).length).toBe(2);
    const unitRed = box();
    mkdirSync(unitRed.gateHome, { recursive: true });
    writeFileSync(join(unitRed.gateHome, "exit-code.test:unit"), "5\n");
    expect(run(unitRed).code).toBe(5);
    expect(calls(unitRed.gateHome).length).toBe(2);
  });

  test("a .deckterm folder that appears in the tests' home fails the run, also when the tests passed", () => {
    const b = box();
    mkdirSync(b.gateHome, { recursive: true });
    writeFileSync(join(b.gateHome, "plant-state"), "");
    const r = run(b);
    expect(r.code).toBe(1);
    expect(r.err).toContain("FAIL: " + join(b.gateHome, ".deckterm") + " appeared during the run: a test started DeckTerm without naming a state folder.");
    // The next run refuses before it starts anything, until a person looked.
    rmSync(join(b.gateHome, "bun.log"));
    const again = run(b);
    expect(again.code).toBe(2);
    expect(again.err).toContain(join(b.gateHome, ".deckterm") + " exists: an earlier test run started DeckTerm without naming a state folder.");
    expect(existsSync(join(b.gateHome, "bun.log"))).toBe(false);
  });

  test("without DECKTERM_GATE_HOME the home is deckterm-gate-home in the caller's cache folder", () => {
    const b = box();
    const byHome = Bun.spawnSync(["bash", script], { cwd: b.root, env: { PATH: b.bin + ":/usr/bin:/bin", HOME: b.callerHome } });
    expect(byHome.exitCode).toBe(0);
    expect(existsSync(join(b.callerHome, ".cache", "deckterm-gate-home", "bun.log"))).toBe(true);
    const cache = join(b.root, "xdg");
    const byXdg = Bun.spawnSync(["bash", script], { cwd: b.root, env: { PATH: b.bin + ":/usr/bin:/bin", HOME: b.callerHome, XDG_CACHE_HOME: cache } });
    expect(byXdg.exitCode).toBe(0);
    expect(existsSync(join(cache, "deckterm-gate-home", "bun.log"))).toBe(true);
  });

  test("it refuses a home that is relative, below /tmp, or the caller's own, and starts nothing", () => {
    const b = box();
    for (const [home, sentence] of [
      ["gate", "must be an absolute path"],
      ["/tmp/deckterm-gate-home-refused", "must not be below /tmp or /var/tmp"],
      ["/var/tmp/deckterm-gate-home-refused", "must not be below /tmp or /var/tmp"],
      [b.callerHome, "must not be your own home folder"],
      [b.callerHome + "/", "must not be your own home folder"],
    ] as const) {
      const r = run(b, [], { DECKTERM_GATE_HOME: home });
      expect(r.code).toBe(2);
      expect(r.err).toContain(sentence);
    }
    expect(existsSync(join(b.callerHome, "bun.log"))).toBe(false);
    expect(existsSync("/tmp/deckterm-gate-home-refused")).toBe(false);
    const noHome = Bun.spawnSync(["bash", script], { cwd: b.root, env: { PATH: b.bin + ":/usr/bin:/bin" } });
    expect(noHome.exitCode).toBe(2);
    expect(noHome.stderr.toString()).toContain("HOME is not set");
  });

  test("it refuses a bun that is not the version .bun-version names, and starts nothing", () => {
    const b = box();
    writeFileSync(join(b.bin, "version"), "0.0.1\n");
    const r = run(b);
    expect(r.code).toBe(2);
    expect(r.err).toContain(
      "the tests expect Bun " + pinned + " (.bun-version), but the bun on PATH is 0.0.1 (" + join(b.bin, "bun") + "). Put the folder of a Bun " + pinned + " first on PATH and run again.",
    );
    // A bun that does not tell its version is no better than another version.
    writeFileSync(join(b.bin, "version"), "");
    const silent = run(b, ["./backend/health-route.test.ts"]);
    expect(silent.code).toBe(2);
    expect(silent.err).toContain("but the bun on PATH is of an unknown version (" + join(b.bin, "bun") + ").");
    // No bun at all is said as that.
    const none = run(b, [], { PATH: toolsOnly() });
    expect(none.code).toBe(2);
    expect(none.err).toContain("there is no bun on PATH.");
    expect(existsSync(join(b.gateHome, "bun.log"))).toBe(false);
  });

  test("DECKTERM_GATE_ANY_BUN=1 runs on another version and says so; the tests do not get the variable", () => {
    const b = box();
    writeFileSync(join(b.bin, "version"), "0.0.1\n");
    const r = run(b, ["./backend/health-route.test.ts"], { DECKTERM_GATE_ANY_BUN: "1" });
    expect(r.err).toContain(
      "DECKTERM_GATE_ANY_BUN=1: the tests run on Bun 0.0.1 (" + join(b.bin, "bun") + "); .bun-version names " + pinned,
    );
    expect(r.code).toBe(0);
    const lines = log(b.gateHome);
    expect(lines.filter((l) => l.startsWith("arg="))).toEqual(["arg=test", "arg=./backend/health-route.test.ts"]);
    expect(lines.filter((l) => l.startsWith("env:DECKTERM_GATE_ANY_BUN"))).toEqual([]);
    // Only "1" is a yes, and without a bun on PATH there is nothing to run on.
    const other = box();
    writeFileSync(join(other.bin, "version"), "0.0.1\n");
    for (const value of ["0", "yes", ""]) {
      expect(run(other, [], { DECKTERM_GATE_ANY_BUN: value }).code).toBe(2);
    }
    const none = run(other, [], { DECKTERM_GATE_ANY_BUN: "1", PATH: toolsOnly() });
    expect(none.code).toBe(2);
    expect(none.err).toContain("there is no bun on PATH.");
    expect(existsSync(join(other.gateHome, "bun.log"))).toBe(false);
  });

  test("a checkout whose .bun-version is missing or is not one version number is refused", () => {
    const b = box();
    // A copy of the script in a checkout of its own: it reads the file beside its tests folder.
    const checkout = join(b.root, "checkout");
    mkdirSync(join(checkout, "tests"), { recursive: true });
    const copy = join(checkout, "tests", "unit-gate.sh");
    writeFileSync(copy, readFileSync(script));
    chmodSync(copy, 0o644);
    const missing = run(b, [], {}, copy);
    expect(missing.code).toBe(2);
    expect(missing.err).toContain("this checkout has no valid .bun-version file, so the version of Bun cannot be checked.");
    for (const text of ["", "latest\n", "1.4\n", pinned + "-canary\n"]) {
      writeFileSync(join(checkout, ".bun-version"), text);
      const r = run(b, [], {}, copy);
      expect(r.code).toBe(2);
      expect(r.err).toContain("this checkout has no valid .bun-version file");
    }
    expect(existsSync(join(b.gateHome, "bun.log"))).toBe(false);
    // With one version number in the file, and that Bun on PATH, the copy runs in its own checkout.
    writeFileSync(join(checkout, ".bun-version"), "  " + pinned + "\n");
    const ok = run(b, ["./x.test.ts"], {}, copy);
    expect(ok.code).toBe(0);
    expect(log(b.gateHome)).toContain("cwd=" + checkout);
  });
});
