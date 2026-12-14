import { afterEach, expect, test } from "bun:test";
import { mkdtemp, readFile, rm, stat, symlink, writeFile, chmod, readdir, chown, lstat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  EnvFileChangedError,
  EnvFileValueError,
  ownershipChange,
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

// --- Review fixes (B2, B3, B4, B7) ---------------------------------------

test("an update after a continued line and a blank line does not join the new setting to that line (B3)", () => {
  const next = updateEnvContent("X=ok\\\n\n", { NEW_ONE: "1" });
  expect(parseEnvFile(next).values).toEqual(Object.assign(Object.create(null), { X: "ok", NEW_ONE: "1" }));
});

test("a file that ends inside an open quote is refused and nothing is written (B3)", async () => {
  expect(() => updateEnvContent("A='unterminated\n", { B: "1" })).toThrow(EnvFileValueError);
  const dir = await tempDir();
  const envFile = join(dir, "open.env");
  await writeFile(envFile, "A='unterminated\n");
  await expect(writeEnvFileUpdates(envFile, { B: "1" })).rejects.toThrow(EnvFileValueError);
  expect(await readFile(envFile, "utf8")).toBe("A='unterminated\n");
  expect(await readdir(dir)).toEqual(["open.env"]);
});

test("names such as __proto__, constructor and toString are kept as settings (B4)", () => {
  const parsed = parseEnvFile("__proto__=a\nconstructor=b\ntoString=c\nHOST=127.0.0.1\n");
  expect(Object.getPrototypeOf(parsed.values)).toBe(null);
  for (const [key, value] of [["__proto__", "a"], ["constructor", "b"], ["toString", "c"]]) {
    expect(Object.hasOwn(parsed.values, key)).toBe(true);
    expect(parsed.values[key]).toBe(value);
  }
  const merged = { ...parsed.values };
  expect(Object.hasOwn(merged, "__proto__")).toBe(true);
  const updates = Object.fromEntries([["__proto__", "x y"], ["toString", "z"]]);
  const next = updateEnvContent("__proto__=a\nconstructor=b\n", updates);
  const back = parseEnvFile(next).values;
  expect([back["__proto__"], back.constructor, back.toString]).toEqual(["x y", "b", "z"]);
});

test("ownership decision: same owner and group change nothing; a different group asks for the original's (B2)", () => {
  expect(ownershipChange({ uid: 1, gid: 2 }, { uid: 1, gid: 2 })).toBe(null);
  expect(ownershipChange({ uid: 1, gid: 3 }, { uid: 1, gid: 2 })).toEqual({ uid: 1, gid: 3 });
  expect(ownershipChange(null, { uid: 1, gid: 2 })).toBe(null);
});

const otherGroup = (process.getgroups?.() ?? []).find((gid) => gid !== process.getgid?.());

test.skipIf(otherGroup === undefined)(
  "a file in another of the account's groups keeps that group and its mode after an update (B2; skipped when the account has only its primary group)",
  async () => {
    const dir = await tempDir();
    const envFile = join(dir, "group.env");
    await writeFile(envFile, "A=1\n");
    await chown(envFile, process.getuid!(), otherGroup!);
    await chmod(envFile, 0o640);
    await writeEnvFileUpdates(envFile, { B: "2" });
    const after = await stat(envFile);
    expect(after.gid).toBe(otherGroup!);
    expect(after.uid).toBe(process.getuid!());
    expect(after.mode & 0o777).toBe(0o640);
    expect(await readFile(envFile, "utf8")).toBe("A=1\nB=2\n");
  },
);

test.skipIf(otherGroup === undefined)(
  "when the owner and group cannot be kept the write is refused, the original is untouched and no temporary file is left (B2)",
  async () => {
    const dir = await tempDir();
    const envFile = join(dir, "group.env");
    await writeFile(envFile, "A=1\n");
    await chown(envFile, process.getuid!(), otherGroup!);
    await chmod(envFile, 0o640);
    const failingChown = async () => {
      throw Object.assign(new Error("operation not permitted"), { code: "EPERM" });
    };
    await expect(writeEnvFileUpdates(envFile, { B: "2" }, { chown: failingChown })).rejects.toThrow(
      /owner and group could not be kept/,
    );
    expect(await readFile(envFile, "utf8")).toBe("A=1\n");
    expect((await stat(envFile)).gid).toBe(otherGroup!);
    expect(await readdir(dir)).toEqual(["group.env"]);
  },
);

test("a link whose target does not exist is refused, and the link stays a link (B7)", async () => {
  const dir = await tempDir();
  const link = join(dir, "link.env");
  await symlink(join(dir, "missing-target.env"), link);
  await expect(writeEnvFileUpdates(link, { A: "1" })).rejects.toThrow(/create the target first/);
  expect((await lstat(link)).isSymbolicLink()).toBe(true);
  expect(await readdir(dir)).toEqual(["link.env"]);
});

test("a missing plain path is still created 0600 (B7)", async () => {
  const dir = await tempDir();
  const envFile = join(dir, "new.env");
  await writeEnvFileUpdates(envFile, { A: "1" });
  expect((await lstat(envFile)).isFile()).toBe(true);
  expect((await stat(envFile)).mode & 0o777).toBe(0o600);
});

test("with an expected text, a file another writer changed is not written (the isolation switch, round 3)", async () => {
  const dir = await tempDir();
  const envFile = join(dir, "settings.env");
  await writeFile(envFile, "A=1\n");
  await expect(writeEnvFileUpdates(envFile, { B: "2" }, { expectedText: "A=0\n" })).rejects.toBeInstanceOf(EnvFileChangedError);
  expect(await readFile(envFile, "utf8")).toBe("A=1\n");
  expect(await readdir(dir)).toEqual(["settings.env"]);
  // A file that appeared after the checks found none.
  await expect(writeEnvFileUpdates(envFile, { B: "2" }, { expectedText: null })).rejects.toBeInstanceOf(EnvFileChangedError);
  // The text the checks read: written.
  await writeEnvFileUpdates(envFile, { B: "2" }, { expectedText: "A=1\n" });
  expect(await readFile(envFile, "utf8")).toBe("A=1\nB=2\n");
});

test("with an expected text, a change made while the new file was written is not written over (round 4)", async () => {
  const dir = await tempDir();
  const envFile = join(dir, "settings.env");
  await writeFile(envFile, "A=1\n");
  await expect(
    writeEnvFileUpdates(envFile, { B: "2" }, {
      expectedText: "A=1\n",
      // Another writer replaces the file after the first comparison passed.
      beforeRename: () => writeFile(envFile, "A=1\nC=3\n"),
    }),
  ).rejects.toBeInstanceOf(EnvFileChangedError);
  expect(await readFile(envFile, "utf8")).toBe("A=1\nC=3\n");
  expect(await readdir(dir)).toEqual(["settings.env"]);
});
