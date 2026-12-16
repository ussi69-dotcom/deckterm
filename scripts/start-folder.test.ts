// No Bun process of an administrator's command may start in a folder the
// caller chose unless it is told to read no local configuration. Bun reads a
// bunfig.toml from the folder it is started in and runs its "preload" entries
// before the script (also with --no-env-file --no-install), so a command
// started from a folder another person on the machine can write would
// otherwise run that person's code as the account DeckTerm runs under.
//
// Part 1 reads every scripts/**/*.sh and finds each line that starts Bun on a
// script. Such a line must carry --config=/dev/null, or come after a change of
// folder into the script's own release (in the same subshell or earlier in
// the script). The two release drivers are held to more: the only folder they
// may start Bun in without --config=/dev/null is the release folder they make
// themselves, and every Bun start in them loads no .env or names its settings
// file. Part 2 starts each changed wrapper from a scratch folder that
// holds a bunfig.toml whose preload writes a marker file, and checks that the
// marker never appears.
import { afterAll, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";

const repoRoot = resolve(import.meta.dir, "..");
const scriptsDir = join(repoRoot, "scripts");

// ── Part 1: the static rule ────────────────────────────────────────────────

/** The release drivers. A driver can be started from a copy anywhere, so a
 *  folder it derives from its own path (the folder above it, say) can be
 *  anyone's: none counts for them. Each names the one folder its Bun starts
 *  may run in without --config=/dev/null, with the reason. */
const DRIVERS: Record<string, Record<string, string>> = {
  "scripts/deploy_release.sh": {
    release_dir:
      "the new release's folder: the driver refuses one that already exists, makes it, fills it from the release it deploys (checked against its manifest when there is one), and runs that release there anyway (the package install and the trial server)",
  },
  "scripts/rollback_release.sh": {},
};

/** Folder variables that a file uses but does not derive from BASH_SOURCE
 *  itself, each a release folder no caller chooses. */
const RELEASE_FOLDERS: Record<string, Record<string, string>> = {
  "scripts/root-helper-lines.sh": {
    script_dir: "set by the script that sources this file (upgrade.sh, rollback.sh) from its own BASH_SOURCE",
  },
  "scripts/upgrade.sh": {
    active_dir: "the running release: where ~/apps/deckterm/current points",
  },
  "scripts/rollback.sh": {
    active_dir: "the running release: where ~/apps/deckterm/current points",
  },
};

/** Masks what is not shell code: comments and single-quoted text become
 *  spaces; inside double quotes the characters that mean something to the
 *  shell outside quotes (parentheses, braces, ; & | # !) become spaces, while
 *  variable expansions and command substitutions are kept. Heredoc bodies become empty lines. */
export function maskShell(text: string): string[] {
  const out: string[] = [];
  type Ctx = { kind: "code"; depth: number; sub: boolean } | { kind: "dq" };
  const stack: Ctx[] = [{ kind: "code", depth: 0, sub: false }];
  let heredoc: string | null = null;
  const pendingHeredocs: string[] = [];
  for (const rawLine of text.split("\n")) {
    if (heredoc !== null) {
      if (rawLine.replace(/^\t+/, "") === heredoc) heredoc = pendingHeredocs.shift() ?? null;
      out.push("");
      continue;
    }
    let line = "";
    let i = 0;
    while (i < rawLine.length) {
      const ctx = stack[stack.length - 1]!;
      const c = rawLine[i]!;
      if (ctx.kind === "dq") {
        if (c === "\\") {
          line += "  ";
          i += 2;
        } else if (c === '"') {
          stack.pop();
          line += c;
          i++;
        } else if (c === "$" && rawLine[i + 1] === "(") {
          stack.push({ kind: "code", depth: 0, sub: true });
          line += "$(";
          i += 2;
        } else if (c === "$" && rawLine[i + 1] === "{") {
          const end = rawLine.indexOf("}", i);
          const stop = end === -1 ? rawLine.length : end + 1;
          line += rawLine.slice(i, stop);
          i = stop;
        } else {
          line += "(){};&|#!".includes(c) ? " " : c;
          i++;
        }
        continue;
      }
      // code
      if (c === "\\") {
        line += rawLine.slice(i, i + 2);
        i += 2;
      } else if (c === "'") {
        const end = rawLine.indexOf("'", i + 1);
        const stop = end === -1 ? rawLine.length : end + 1;
        line += "'" + " ".repeat(Math.max(0, stop - i - 2)) + (end === -1 ? "" : "'");
        i = stop;
      } else if (c === '"') {
        stack.push({ kind: "dq" });
        line += c;
        i++;
      } else if (c === "#" && (i === 0 || /[\s;&|(]/.test(rawLine[i - 1]!))) {
        line += " ".repeat(rawLine.length - i);
        i = rawLine.length;
      } else if (c === "(") {
        ctx.depth++;
        line += c;
        i++;
      } else if (c === ")") {
        if (ctx.sub && ctx.depth === 0) stack.pop();
        else ctx.depth = Math.max(0, ctx.depth - 1);
        line += c;
        i++;
      } else if (c === "<" && rawLine.startsWith("<<", i) && rawLine[i + 2] !== "<") {
        const m = /^<<-?\s*(['"]?)([A-Za-z_][A-Za-z0-9_]*)\1/.exec(rawLine.slice(i));
        if (m) {
          pendingHeredocs.push(m[2]!);
          line += m[0];
          i += m[0].length;
        } else {
          line += "<<";
          i += 2;
        }
      } else {
        line += c;
        i++;
      }
    }
    // A case label ("--archive)", "fits|missing)") closes no subshell.
    line = line.replace(/^(\s*)[^\s()]+\)/, (m, lead: string) => lead + " ".repeat(m.length - lead.length));
    out.push(line);
    if (heredoc === null && pendingHeredocs.length > 0) heredoc = pendingHeredocs.shift()!;
  }
  return out;
}

/** A word that names Bun: bun, a variable whose name holds bun or BUN, or a
 *  path ending in /bun. */
const BUN_WORD = /(bun|"?\$\{?[A-Za-z_]*(?:bun|BUN)[A-Za-z_]*\}?"?|"?\$\{?[A-Za-z_]+\}?(?:\/[^\s"]*)*\/bun"?)/;
/** That word where a command starts: at the start of a line, after ; & | ( !
 *  or $(, after exec, then, do, else, if or time, after env and its flags, and
 *  after VAR=value assignments. */
const COMMAND_START = /(?:^|[;&|(!]|\$\(|\b(?:exec|then|do|else|if|time)\s)\s*(?:env(?:\s+-[A-Za-z]+)*\s+)?(?:[A-Za-z_][A-Za-z0-9_]*=\S*\s+)*/;
const BUN_START = new RegExp(COMMAND_START.source + BUN_WORD.source + /(?=\s|$|\))/.source, "dg");
const CD = /(?:^|[;&|(!{]|\b(?:then|do|else)\s)\s*(?:cd|pushd)(?:\s+--)?\s+("[^"]*"|[^\s;&|)]+)/g;

/** Variables this file sets to its own folder or a parent of it, from BASH_SOURCE. */
export function releaseVariables(text: string): Set<string> {
  const vars = new Set<string>();
  const assigned = new Map<string, number>();
  const lines = text.split("\n");
  for (const line of lines) {
    const any = /^\s*(?:readonly\s+|local\s+|export\s+)?([A-Za-z_][A-Za-z0-9_]*)=/.exec(line);
    if (any) assigned.set(any[1]!, (assigned.get(any[1]!) ?? 0) + 1);
  }
  let grew = true;
  while (grew) {
    grew = false;
    for (const line of lines) {
      const m = /^(?:readonly\s+)?([A-Za-z_][A-Za-z0-9_]*)="?\$\(cd\s+(?:--\s+)?"(.+)"\s*&&\s*pwd(?:\s+-P)?\s*\)"?\s*$/.exec(line);
      if (!m || vars.has(m[1]!) || assigned.get(m[1]!) !== 1) continue;
      const inner = m[2]!;
      const fromSource = /^\$\(dirname\s+(?:--\s+)?"\$\{BASH_SOURCE\[0\]\}"\)(?:\/\.\.)*$/.test(inner);
      const fromVar = /^\$\{?([A-Za-z_][A-Za-z0-9_]*)\}?(?:\/\.\.)*$/.exec(inner);
      if (fromSource || (fromVar && vars.has(fromVar[1]!))) {
        vars.add(m[1]!);
        grew = true;
      }
    }
  }
  return vars;
}

function safeTarget(target: string, vars: Set<string>): boolean {
  const t = target.replace(/^"|"$/g, "");
  if (t === "/") return true;
  const m = /^\$\{?([A-Za-z_][A-Za-z0-9_]*)\}?(?:\/\.\.)*$/.exec(t);
  return m !== null && vars.has(m[1]!);
}

/** dotenv: how the start keeps Bun from loading a .env from the folder it runs
 *  in ("--no-env-file", or "--env-file=" naming the one file it loads, which
 *  is envFile as written), or null. */
export type BunStart = { line: number; text: string; safe: boolean; why: string; dotenv: string | null; envFile: string | null };

/** Bun options that take the next word as their value. */
const BUN_VALUE_OPTIONS = new Set([
  "--preload", "-r", "--require", "--import", "--config", "-c", "--cwd", "--env-file",
  "--tsconfig-override", "--define", "-d", "--loader", "-l", "--conditions", "--main-fields",
  "--extension-order", "--port", "--target", "--external",
]);

/** Bun's own options on a masked line after the Bun word: the words up to the
 *  script operand. The operand is the first word that is not an option (a
 *  script, or a subcommand such as install), or the code after --eval, -e,
 *  --print or -p; a line that ends in a continuation stops there too. Words
 *  after it belong to the program, or to the subcommand. (Bun itself still
 *  reads its options after the code of --eval; the rule does not count them,
 *  so a start puts them first.) */
export function bunOptions(rest: string): string[] {
  const words = rest.trim().split(/\s+/).filter(Boolean);
  const options: string[] = [];
  for (let i = 0; i < words.length; i++) {
    const word = words[i]!;
    if (!word.startsWith("-") || word === "--" || /^(?:--eval|-e|--print|-p)$/.test(word)) break;
    options.push(word);
    if (BUN_VALUE_OPTIONS.has(word)) i++;
  }
  return options;
}

/** Every line that starts Bun on a script, and whether it is protected. With
 *  ownFolders false, a folder the file derives from its own path does not
 *  count; only the extra variables and "/" do. Flags count only as Bun's own
 *  options (bunOptions): shell words after the Bun word on that line and
 *  before the script operand, not in a comment or a quoted text. */
export function bunStarts(text: string, extraVars: string[] = [], opts: { ownFolders?: boolean } = {}): BunStart[] {
  const raw = text.split("\n");
  const masked = maskShell(text);
  const vars = opts.ownFolders === false ? new Set<string>() : releaseVariables(text);
  for (const v of extraVars) vars.add(v);
  const starts: BunStart[] = [];
  masked.forEach((line, index) => {
    for (const m of line.matchAll(BUN_START)) {
      const at = m.indices![1]![0];
      const rest = line.slice(m.indices![1]![1]);
      if (/^\s+--version\b/.test(rest)) continue;
      const text = raw[index]!.trim();
      const options = bunOptions(rest);
      // One choice only: --no-env-file with no --env-file at all, or exactly
      // one --env-file=<file> (not the two-word form) without --no-env-file.
      const envFileOptions = options.filter((o) => /^--env-file(?:=|$)/.test(o));
      const noEnvFile = options.includes("--no-env-file");
      const named = envFileOptions.length === 1 && !noEnvFile && /^--env-file=\S/.test(envFileOptions[0]!) ? envFileOptions[0]! : undefined;
      const envFile = named === undefined ? null : named.slice("--env-file=".length);
      const dotenv = noEnvFile && envFileOptions.length === 0 ? "--no-env-file" : named !== undefined ? "--env-file=" : null;
      if (options.includes("--config=/dev/null")) {
        starts.push({ line: index + 1, text, safe: true, why: "--config=/dev/null", dotenv, envFile });
        continue;
      }
      const found = nearestCd(masked, index, at);
      if (found === null) starts.push({ line: index + 1, text, safe: false, why: "no change of folder before it", dotenv, envFile });
      else if (safeTarget(found.target, vars)) starts.push({ line: index + 1, text, safe: true, why: "cd " + found.target + " (line " + found.line + ")", dotenv, envFile });
      else starts.push({ line: index + 1, text, safe: false, why: "cd " + found.target + " (line " + found.line + ") is not the script's own release", dotenv, envFile });
    }
  });
  return starts;
}

/** For a release driver: the start loads no .env, or names the settings file
 *  "$shared_env" (an absolute path: the driver refuses any other). */
export function driverDotenvOk(s: BunStart): boolean {
  return s.dotenv === "--no-env-file" || (s.dotenv === "--env-file=" && /^(?:"\$shared_env"|"\$\{shared_env\}")$/.test(s.envFile ?? ""));
}

/** Walks back from a position to the nearest cd that is in force there: in
 *  the same subshell or an enclosing one, never in a subshell, group or
 *  function body that closed before it. */
function nearestCd(masked: string[], lineIndex: number, column: number): { target: string; line: number } | null {
  let depth = 0;
  for (let l = lineIndex; l >= 0; l--) {
    const line = l === lineIndex ? masked[l]!.slice(0, column) : masked[l]!;
    const cds = [...line.matchAll(CD)].map((m) => ({ at: (m.index ?? 0) + m[0].search(/(?:cd|pushd)\b/), target: m[1]! }));
    for (let c = line.length - 1; c >= -1; c--) {
      const hit = cds.filter((x) => x.at === c + 1).pop();
      if (hit && depth === 0) return { target: hit.target, line: l + 1 };
      if (c < 0) break;
      const ch = line[c]!;
      if (ch === ")" || ch === "}") depth++;
      else if ((ch === "(" || ch === "{") && depth > 0) depth--;
    }
  }
  return null;
}

function shellScripts(): string[] {
  return [...new Bun.Glob("**/*.sh").scanSync({ cwd: scriptsDir })].map((f) => "scripts/" + f).sort();
}

describe("every Bun start in scripts/**/*.sh reads no configuration from the caller's folder", () => {
  const files = shellScripts();

  test("finds the scripts and their Bun starts", () => {
    expect(files).toContain("scripts/install.sh");
    expect(files).toContain("scripts/fresh-install-e2e/run.sh");
    const install = bunStarts(readFileSync(join(repoRoot, "scripts/install.sh"), "utf8"));
    expect(install.length).toBe(1);
  });

  for (const file of files) {
    test(file, () => {
      const text = readFileSync(join(repoRoot, file), "utf8");
      const driver = DRIVERS[file];
      const starts = driver
        ? bunStarts(text, Object.keys(driver), { ownFolders: false })
        : bunStarts(text, Object.keys(RELEASE_FOLDERS[file] ?? {}));
      const unsafe = starts.filter((s) => !s.safe);
      expect(unsafe.map((s) => file + ":" + s.line + ": " + s.text + " (" + s.why + ")")).toEqual([]);
    });
  }

  test("root-helper-lines.sh is sourced only by scripts that set script_dir from their own BASH_SOURCE", () => {
    const sourcers = files.filter((f) => /source\s+"\$script_dir\/root-helper-lines\.sh"/.test(readFileSync(join(repoRoot, f), "utf8")));
    expect(sourcers).toEqual(["scripts/rollback.sh", "scripts/upgrade.sh"]);
    for (const f of sourcers) expect(releaseVariables(readFileSync(join(repoRoot, f), "utf8")).has("script_dir")).toBe(true);
  });

  test("upgrade.sh and rollback.sh set active_dir only from the current link", () => {
    for (const f of ["scripts/upgrade.sh", "scripts/rollback.sh"]) {
      const sets = readFileSync(join(repoRoot, f), "utf8").split("\n").filter((l) => /^\s*active_dir=/.test(l));
      expect(sets).toEqual(['active_dir=$(readlink -f -- "$current_link" 2>/dev/null || true)']);
    }
  });

  test("deploy_release.sh sets release_dir only to a new folder in the releases folder, made after it refused an existing one", () => {
    const text = readFileSync(join(repoRoot, "scripts/deploy_release.sh"), "utf8");
    const lines = text.split("\n");
    expect(lines.filter((l) => /^\s*release_dir=/.test(l))).toEqual(['release_dir=""', 'release_dir="$' + '{releases_dir}/$' + '{release_id}"']);
    const refuse = lines.findIndex((l) => l.includes('echo "Release already exists: $release_dir"'));
    const made = lines.findIndex((l) => l.trim() === 'mkdir "$release_dir"');
    expect(refuse).toBeGreaterThan(0);
    expect(made).toBeGreaterThan(refuse);
    const cds = lines.flatMap((l, i) => (/cd\s+"\$release_dir"/.test(l) ? [i] : []));
    expect(cds.length).toBeGreaterThan(0);
    for (const i of cds) expect(i).toBeGreaterThan(made);
  });

  for (const file of Object.keys(DRIVERS)) {
    test(file + ": every Bun start loads no .env or names the settings file it loads", () => {
      const text = readFileSync(join(repoRoot, file), "utf8");
      const starts = bunStarts(text, Object.keys(DRIVERS[file]!), { ownFolders: false });
      expect(starts.length).toBeGreaterThan(0);
      expect(starts.filter((s) => !driverDotenvOk(s)).map((s) => file + ":" + s.line + ": " + s.text)).toEqual([]);
    });
  }

  test("only Bun's own options count: a flag after the script operand is the program's, and a driver's settings file is \"$shared_env\"", () => {
    const head = '#!/usr/bin/env bash\nscript_dir=$(cd "$(dirname "$' + '{BASH_SOURCE[0]}")" && pwd -P)\n';
    const driver = (body: string) => bunStarts(head + body, ["release_dir"], { ownFolders: false });
    // After the script operand the flags go to the tool, not to Bun.
    expect(driver('"$bun_bin" "$trusted_tool" --no-env-file --config=/dev/null\n').map((s) => [s.safe, s.dotenv])).toEqual([[false, null]]);
    expect(driver('"$bun_bin" --no-env-file "$trusted_tool" --config=/dev/null\n').map((s) => [s.safe, s.dotenv])).toEqual([[false, "--no-env-file"]]);
    // A subcommand and the code of --eval end Bun's options too.
    expect(driver('"$bun_bin" install --no-env-file --config=/dev/null\n').map((s) => [s.safe, s.dotenv])).toEqual([[false, null]]);
    expect(driver('"$bun_bin" --eval "$code" --no-env-file --config=/dev/null\n').map((s) => [s.safe, s.dotenv])).toEqual([[false, null]]);
    expect(driver('"$bun_bin" --env-file="$shared_env" --config=/dev/null --eval \\\n').map((s) => [s.safe, s.dotenv])).toEqual([[true, "--env-file="]]);
    // An option that takes the next word as its value does not end them.
    expect(driver('"$bun_bin" --preload "$probe" --no-env-file --config=/dev/null "$tool"\n').map((s) => [s.safe, s.dotenv])).toEqual([[true, "--no-env-file"]]);
    // In a driver, --env-file= keeps out the start folder's .env only when it names the settings file.
    const ok = (body: string) => driver(body).map(driverDotenvOk);
    expect(ok('"$bun_bin" --env-file=./.env --config=/dev/null "$tool"\n')).toEqual([false]);
    expect(ok('"$bun_bin" --env-file="$other_env" --config=/dev/null "$tool"\n')).toEqual([false]);
    expect(ok('"$bun_bin" --env-file="$shared_env" --config=/dev/null "$tool"\n')).toEqual([true]);
    expect(ok('"$bun_bin" --no-env-file --config=/dev/null "$tool"\n')).toEqual([true]);
    // One choice only, spelled exactly: a second file, a stray brace, the
    // two-word form and --no-env-file beside a named file are all refused.
    expect(ok('"$bun_bin" --env-file="$shared_env" --env-file=./.env --config=/dev/null "$tool"\n')).toEqual([false]);
    expect(ok('"$bun_bin" --env-file="$shared_env}" --config=/dev/null "$tool"\n')).toEqual([false]);
    expect(ok('"$bun_bin" --env-file "$shared_env" --config=/dev/null "$tool"\n')).toEqual([false]);
    expect(ok('"$bun_bin" --no-env-file --env-file=./.env --config=/dev/null "$tool"\n')).toEqual([false]);
    expect(ok('"$bun_bin" --env-file="$' + '{shared_env}" --config=/dev/null "$tool"\n')).toEqual([true]);
  });

  test("for the release drivers the rule trusts no folder derived from the driver's own path", () => {
    const head = '#!/usr/bin/env bash\nscript_dir=$(cd "$(dirname "$' + '{BASH_SOURCE[0]}")" && pwd -P)\n';
    const driver = (body: string) => bunStarts(head + body, ["release_dir"], { ownFolders: false }).map((s) => s.safe);
    // --env-file= picks the .env, but Bun still reads the folder's bunfig.toml.
    expect(driver('(cd "$script_dir/.." && "$bun_bin" --env-file="$shared_env" "$script_dir/x.ts")\n')).toEqual([false]);
    expect(driver('(cd "$script_dir/.." && "$bun_bin" --env-file="$shared_env" --config=/dev/null "$script_dir/x.ts")\n')).toEqual([true]);
    expect(driver('(cd "$script_dir" && "$bun_bin" --no-env-file "$script_dir/x.ts")\n')).toEqual([false]);
    expect(driver('"$bun_bin" "$script_dir/x.ts"\n')).toEqual([false]);
    expect(driver('(\n  cd "$release_dir"\n  "$bun_bin" --no-env-file install\n)\n')).toEqual([true]);
    // A helper that starts Bun on its own line is a start like any other.
    expect(driver('run_trusted() {\n  "$bun_bin" --no-env-file --config=/dev/null "$@"\n}\n')).toEqual([true]);
    // The same body with ownFolders left on: the old rule took the folder above the driver.
    expect(bunStarts(head + '(cd "$script_dir/.." && "$bun_bin" --env-file="$shared_env" "$script_dir/x.ts")\n').map((s) => s.safe)).toEqual([true]);
    // How each start keeps out a .env.
    expect(bunStarts(head + '"$bun_bin" --no-env-file --config=/dev/null x.ts\n"$bun_bin" --env-file="$shared_env" --config=/dev/null x.ts\n"$bun_bin" --config=/dev/null x.ts\n').map((s) => s.dotenv)).toEqual(["--no-env-file", "--env-file=", null]);
  });

  test("the rule catches the shapes it is for", () => {
    const head = '#!/usr/bin/env bash\nscript_dir=$(cd "$(dirname "$' + '{BASH_SOURCE[0]}")" && pwd -P)\nsource_dir=$(cd "$script_dir/.." && pwd -P)\n';
    const verdict = (body: string) => bunStarts(head + body).map((s) => s.safe);
    // A wrapper that changes into its release folder before one exec of Bun.
    expect(verdict('cd "$source_dir"\nexec "$bun_bin" --no-env-file "$source_dir/scripts/x.ts" "$@"\n')).toEqual([true]);
    expect(verdict('(cd "$script_dir/.." && "$bun_bin" "$script_dir/x.ts")\n')).toEqual([true]);
    expect(verdict('exec bun --no-env-file --config=/dev/null "$script_dir/x.ts"\n')).toEqual([true]);
    expect(verdict('exec "$BUN_BIN" "$script_dir/x.ts"\n')).toEqual([false]);
    expect(verdict('(cd "$script_dir" && true)\n"$bun_bin" "$script_dir/x.ts"\n')).toEqual([false]);
    expect(verdict('cd "$PWD"\n"$bun_bin" "$script_dir/x.ts"\n')).toEqual([false]);
    expect(verdict('here=$(pwd)\ncd "$here"\nbun "$script_dir/x.ts"\n')).toEqual([false]);
    expect(verdict('cd "$source_dir"\ncd "$1"\nbun "$script_dir/x.ts"\n')).toEqual([false]);
    // The flag counts only as a shell word after Bun, not in a comment or a text.
    expect(verdict('"$bun_bin" "$script_dir/x.ts" # not --config=/dev/null\n')).toEqual([false]);
    expect(verdict('"$bun_bin" "$script_dir/x.ts" "--config=/dev/null; (text)"\n')).toEqual([false]);
    // Not starts: a version check, a test of the file, a message, a lookup.
    expect(verdict('installed=$("$bun_bin" --version || true)\n[[ -x "$bun_bin" ]]\necho "bun is missing; (run it)"\ncommand -v bun\n')).toEqual([]);
  });
});

// ── Part 2: the changed wrappers, started from a planted folder ───────────

// With CDPATH in the environment, "cd" with a relative name looks in those
// folders first and prints the folder it chose. A script's own-folder line,
// $(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd), then captures two lines when
// the script is started by a relative path. Every script that changes folder
// unsets CDPATH before its first change of folder.
describe("no script lets an inherited CDPATH choose a folder", () => {
  /** Files that are only ever sourced, with who unsets CDPATH for them. */
  const SOURCED_ONLY: Record<string, string[]> = {
    "scripts/root-helper-lines.sh": ["scripts/rollback.sh", "scripts/upgrade.sh"],
  };
  const firstCd = (masked: string[]) => masked.findIndex((line) => new RegExp(CD.source).test(line));
  const unsetLine = (masked: string[]) => masked.findIndex((line) => /^unset CDPATH(?:\s|$)/.test(line));
  const files = [...shellScripts(), "tests/unit-gate.sh"];

  test("the rule sees the scripts that change folder", () => {
    const changing = files.filter((file) => firstCd(maskShell(readFileSync(join(repoRoot, file), "utf8"))) >= 0);
    expect(changing).toContain("scripts/deploy_release.sh");
    expect(changing).toContain("scripts/install.sh");
    expect(changing).toContain("tests/unit-gate.sh");
    expect(changing.length).toBeGreaterThan(12);
  });

  for (const file of files) {
    test(file, () => {
      const masked = maskShell(readFileSync(join(repoRoot, file), "utf8"));
      const cd = firstCd(masked);
      if (cd < 0) return;
      const sourcers = SOURCED_ONLY[file];
      if (sourcers) {
        // A sourced file runs in its sourcer's shell: each sourcer unsets it.
        for (const sourcer of sourcers) {
          expect(unsetLine(maskShell(readFileSync(join(repoRoot, sourcer), "utf8"))), sourcer).toBeGreaterThanOrEqual(0);
        }
        return;
      }
      const unset = unsetLine(masked);
      expect(
        unset >= 0 && unset < cd,
        file + ": 'unset CDPATH' must stand on a line of its own before the first change of folder (line " + (cd + 1) + ")",
      ).toBe(true);
    });
  }
});

describe("the changed wrappers never run a bunfig.toml preload from the folder they are started in", () => {
  const scratch = mkdtempSync(join(tmpdir(), "dk-start-folder-"));
  afterAll(() => rmSync(scratch, { recursive: true, force: true }));
  const planted = join(scratch, "planted");
  mkdirSync(planted);
  const marker = join(scratch, "marker");
  writeFileSync(join(planted, "bunfig.toml"), 'preload = ["./plant.ts"]\n');
  writeFileSync(
    join(planted, "plant.ts"),
    'import { writeFileSync } from "node:fs";\nwriteFileSync(' + JSON.stringify(marker) + ', "planted\\n");\n',
  );
  const bun = process.execPath;
  const bunDir = dirname(bun);
  const home = join(scratch, "home");
  mkdirSync(join(home, ".bun", "bin"), { recursive: true });
  symlinkSync(bun, join(home, ".bun", "bin", "bun"));
  const state = join(scratch, "state-not-made");

  const start = (argv: string[], env: Record<string, string>) => {
    rmSync(marker, { force: true });
    const r = Bun.spawnSync(argv, {
      cwd: planted,
      env: { HOME: home, LANG: "C.UTF-8", TMPDIR: scratch, ...env },
      stdout: "pipe",
      stderr: "pipe",
    });
    return { code: r.exitCode, out: r.stdout.toString() + r.stderr.toString(), planted: existsSync(marker) };
  };

  test("the planted file works: Bun started plainly in that folder runs it", () => {
    const script = join(scratch, "hello.ts");
    writeFileSync(script, 'console.log("hello");\n');
    const r = start([bun, script], { PATH: bunDir + ":/usr/bin:/bin" });
    expect(r.out).toBe("hello\n");
    expect(r.planted).toBe(true);
  });

  test("install.sh --help", () => {
    const pinned = readFileSync(join(repoRoot, ".bun-version"), "utf8").trim();
    expect(Bun.version).toBe(pinned);
    const r = start(["bash", join(scriptsDir, "install.sh"), "--help"], { PATH: "/usr/bin:/bin" });
    expect(r.out).toStartWith("usage: bash scripts/install.sh --guide");
    expect(r.code).toBe(0);
    expect(r.planted).toBe(false);
  });

test("install.sh starts its children in the release's folder, so the release driver's own Bun starts run there too", () => {
    const fakeBin = join(scratch, "fake-bin");
    mkdirSync(fakeBin);
    const seen = join(scratch, "systemctl-folder");
    writeFileSync(join(fakeBin, "systemctl"), "#!/bin/sh\npwd >> " + JSON.stringify(seen) + "\nexit 1\n", { mode: 0o755 });
    const r = start(["bash", join(scriptsDir, "install.sh"), "--uninstall"], { PATH: fakeBin + ":/usr/bin:/bin" });
    expect(r.out).toContain("DeckTerm installer: refused, nothing was changed");
    const folders = [...new Set(readFileSync(seen, "utf8").trim().split("\n"))];
    expect(folders).toEqual([repoRoot]);
    expect(r.planted).toBe(false);
  });

  test("doctor.sh --help, and a relative settings-file path still means the file in the folder it is started in", () => {
    const help = start(["bash", join(scriptsDir, "doctor.sh"), "--help"], { PATH: bunDir + ":/usr/bin:/bin" });
    expect(help).toEqual({ code: 0, out: "usage: bash scripts/doctor.sh [settings-file] [--unit <name>]\n", planted: false });
    writeFileSync(join(planted, "settings.env"), "DECKTERM_STATE_DIR=" + state + "\nHOST=127.0.0.1\nPORT=4291\n");
    const run = start(["bash", join(scriptsDir, "doctor.sh"), "settings.env"], { PATH: bunDir + ":/usr/bin:/bin" });
    expect(run.out.split("\n")[0]).toBe("DeckTerm doctor: read the settings file " + join(planted, "settings.env"));
    expect(run.out).not.toContain("WARN: settings file not found");
    expect(run.planted).toBe(false);
  });

  test("backup-state.sh, and a relative manifest path still means the file in the folder it is started in", () => {
    const r = start(["bash", join(scriptsDir, "backup-state.sh"), "--verify", "missing.manifest.json"], {
      PATH: "/usr/bin:/bin",
      BUN_BIN: bun,
      DECKTERM_STATE_DIR: state,
    });
    expect(r.code).toBe(1);
    expect(r.out).toContain("backup verification failed: ");
    expect(r.out).toContain(join(planted, "missing.manifest.json"));
    expect(r.planted).toBe(false);
  });

  test("fresh-install-e2e/run.sh --list (the CI runner's one Bun start that ran before its change into the checkout)", () => {
    const r = start(["bash", join(scriptsDir, "fresh-install-e2e", "run.sh"), "--list"], { PATH: bunDir + ":/usr/bin:/bin" });
    expect(r.code).toBe(0);
    expect(r.out).toContain("preflight: a fresh account's own systemd is reachable");
    expect(r.planted).toBe(false);
  });
});
