import { afterEach, expect, test } from "bun:test";
import { mkdtemp, readFile, rm, stat, symlink, writeFile, chmod, readdir } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  formatEnvAssignment,
  formatEnvValue,
  parseEnvFile,
  updateEnvContent,
  writeEnvFileUpdates,
} from "./env-file";

const dirs: string[] = [];
afterEach(async () => {
  await Promise.all(dirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
});
async function tempDir() {
  const dir = await mkdtemp(join(tmpdir(), "envfile-"));
  dirs.push(dir);
  return dir;
}

// Values a person may paste: spaces, both quotes, shell syntax, a newline.
const HOSTILE_VALUES: Record<string, string> = {
  SPACES: "  two  inner  spaces  ",
  SINGLE: "it's",
  DOUBLE: 'say "hi"',
  BOTH: `it's "both"`,
  DOLLAR_PAREN: "$(touch /tmp/should-never-exist)",
  BACKTICK: "`touch /tmp/should-never-exist`",
  VARIABLE: "$HOME and ${HOME}",
  BACKSLASH: "a\\b\\\\c\\",
  NEWLINE: "line one\nline two",
  HASH: "#not a comment; nor this",
  EQUALS: "a=b=c",
  SEMICOLON: "a; rm -rf ~",
  EMPTY: "",
  UNICODE: "Žluťoučký kůň",
  TAB: "a\tb",
};

test("values with spaces, quotes and shell-special characters are written and read back exactly", () => {
  const content = updateEnvContent("", HOSTILE_VALUES);
  expect(parseEnvFile(content).values).toEqual(HOSTILE_VALUES);
  expect(parseEnvFile(content).ignored).toEqual([]);
});

test("the written form follows systemd.exec(5): plain values bare, the rest single-quoted, a value with a single quote double-quoted with escapes", () => {
  expect(formatEnvValue("127.0.0.1")).toBe("127.0.0.1");
  expect(formatEnvValue("https://deckterm.example.test,https://b.example.test")).toBe(
    "https://deckterm.example.test,https://b.example.test",
  );
  expect(formatEnvValue("")).toBe("");
  expect(formatEnvValue("two words")).toBe("'two words'");
  expect(formatEnvValue("$(touch /tmp/x)")).toBe("'$(touch /tmp/x)'");
  expect(formatEnvValue("`id`")).toBe("'`id`'");
  expect(formatEnvValue('say "hi"')).toBe("'say \"hi\"'");
  expect(formatEnvValue("a\nb")).toBe("'a\nb'");
  expect(formatEnvValue("it's $x `y` \"z\" \\")).toBe('"it\'s \\$x \\`y\\` \\"z\\" \\\\"');
  expect(() => formatEnvValue("nul\0byte")).toThrow();
  expect(() => formatEnvAssignment("export X", "1")).toThrow();
  expect(() => formatEnvAssignment("1X", "1")).toThrow();
});

test("the parser follows systemd's rules for comments, blanks, escapes, quotes and duplicates", () => {
  const parsed = parseEnvFile(
    [
      "# comment",
      "; also a comment",
      "   ",
      "PLAIN=  value with  inner  space   ",
      "  KEY_WITH_BLANKS   =   x",
      "ESCAPED=a\\ b\\\\c\\$d",
      "JOINED=first\\",
      "second",
      "SINGLE='verbatim \\n $x \"q\"'",
      "DOUBLE=\"a\\\"b\\\\c\\\`d\\$e\\zf\"",
      "MULTI='one",
      "two'",
      "GLUED='a'\"b\"c",
      "QUOTE_INSIDE=a'b\"c",
      "HASH=a#b",
      "export EXPORTED=1",
      "NO_EQUALS_LINE",
      "1BAD=1",
      "DUP=first",
      "DUP=second",
      "EMPTY=",
      "CRLF=x\r",
      "LAST=end",
    ].join("\n"),
  );
  expect(parsed.values).toEqual({
    PLAIN: "value with  inner  space",
    KEY_WITH_BLANKS: "x",
    ESCAPED: "a b\\c$d",
    JOINED: "firstsecond",
    SINGLE: 'verbatim \\n $x "q"',
    DOUBLE: 'a"b\\c`d$e\\zf',
    MULTI: "one\ntwo",
    GLUED: "abc",
    QUOTE_INSIDE: "a'b\"c",
    HASH: "a#b",
    DUP: "second",
    EMPTY: "",
    CRLF: "x",
    LAST: "end",
  });
  expect(parsed.ignored).toEqual([
    { line: 16, reason: "invalid_name" },
    { line: 17, reason: "no_equals_sign" },
    { line: 18, reason: "invalid_name" },
  ]);
});

test("an update replaces the effective assignment in place, removes earlier duplicates and keeps every other line byte for byte", () => {
  const before = [
    "# keep this comment",
    "HOST=0.0.0.0",
    "export IGNORED=1",
    "MULTI='one",
    "two'",
    "HOST=10.0.0.1",
    "OTHER=keep me",
    "",
  ].join("\n");
  const after = updateEnvContent(before, { HOST: "127.0.0.1", MULTI: "x y", NEW_ONE: "it's new" });
  expect(after).toBe(
    [
      "# keep this comment",
      "export IGNORED=1",
      "MULTI='x y'",
      "HOST=127.0.0.1",
      "OTHER=keep me",
      `NEW_ONE="it's new"`,
      "",
    ].join("\n"),
  );
  expect(parseEnvFile(after).values).toEqual({
    HOST: "127.0.0.1",
    MULTI: "x y",
    OTHER: "keep me",
    NEW_ONE: "it's new",
  });
});

test("reading and writing a file runs nothing in it: a value with command substitution, a backtick, a quote or a newline comes back exactly and no command runs", async () => {
  const dir = await tempDir();
  const marker = join(dir, "pwned");
  const envFile = join(dir, "settings.env");
  const hostile = {
    SUBST: `$(touch ${marker})`,
    TICKS: `\`touch ${marker}\``,
    QUOTED: `'; touch ${marker}; '`,
    NEWLINE: `x\ntouch ${marker}`,
  };
  await writeEnvFileUpdates(envFile, hostile);
  const text = await readFile(envFile, "utf8");
  expect(parseEnvFile(text).values).toEqual(hostile);
  // Update again (the wizard's path) and read once more.
  await writeEnvFileUpdates(envFile, { HOST: "127.0.0.1" });
  expect(parseEnvFile(await readFile(envFile, "utf8")).values).toEqual({ ...hostile, HOST: "127.0.0.1" });
  expect(await Bun.file(marker).exists()).toBe(false);
});

test("the writer creates a new file 0600, keeps an existing file's mode, follows a link and leaves no temporary file", async () => {
  const dir = await tempDir();
  const fresh = join(dir, "fresh.env");
  await writeEnvFileUpdates(fresh, { A: "1" });
  expect((await stat(fresh)).mode & 0o777).toBe(0o600);

  const existing = join(dir, "existing.env");
  await writeFile(existing, "A=1\n");
  await chmod(existing, 0o640);
  await writeEnvFileUpdates(existing, { B: "2" });
  expect((await stat(existing)).mode & 0o777).toBe(0o640);
  expect(await readFile(existing, "utf8")).toBe("A=1\nB=2\n");

  const link = join(dir, "link.env");
  await symlink(existing, link);
  await writeEnvFileUpdates(link, { C: "3" });
  expect(await readFile(existing, "utf8")).toBe("A=1\nB=2\nC=3\n");
  expect((await readdir(dir)).sort()).toEqual(["existing.env", "fresh.env", "link.env"]);
});
