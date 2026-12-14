import { describe, expect, test } from "bun:test";
import { UNIT_SHOW_PROPERTIES, checkedUnitName, parseShowEnvironment, parseUnitShow, unitMainPid, unitUnsetEnvironment } from "./systemd-unit-show";

// What `systemctl --user show <unit> -p ...` prints, written the way systemd
// v255 writes it (shell_maybe_quote: see the comment in systemd-unit-show.ts).

const entries = (value: string) => {
  const parsed = parseShowEnvironment(value);
  if (!parsed.ok) throw new Error(`not parsed: ${value}`);
  return parsed.entries;
};

describe("parseShowEnvironment", () => {
  test("an empty answer is an empty list", () => {
    expect(entries("")).toEqual([]);
  });

  test("bare words, split on single spaces", () => {
    expect(entries("DECKTERM_RUNTIME_ENV=development DECKTERM_LEGACY_NO_BOOTSTRAP=1 PATH=/opt/a/bin:/usr/bin:/bin EMPTY=")).toEqual([
      ["DECKTERM_RUNTIME_ENV", "development"],
      ["DECKTERM_LEGACY_NO_BOOTSTRAP", "1"],
      ["PATH", "/opt/a/bin:/usr/bin:/bin"],
      ["EMPTY", ""],
    ]);
    // Non-ASCII text that is valid UTF-8 is printed as it is.
    expect(entries("NAME=žluťoučký")).toEqual([["NAME", "žluťoučký"]]);
  });

  test("quoted words: spaces, quotes, the characters systemd escapes, and = in the value", () => {
    expect(entries('"GREETING=hello world" A=1')).toEqual([
      ["GREETING", "hello world"],
      ["A", "1"],
    ]);
    expect(entries('"Q=say \\"hi\\" \\$HOME \\`x\\` back\\\\slash"')).toEqual([
      ["Q", 'say "hi" $HOME `x` back\\slash'],
    ]);
    expect(entries('"G=*.log" "S=it\'s" "U=a=b;c"')).toEqual([
      ["G", "*.log"],
      ["S", "it's"],
      ["U", "a=b;c"],
    ]);
  });

  test("C escapes for control characters and octal bytes are decoded", () => {
    expect(entries('"B=line1\\nline2\\tend\\r\\a\\b\\f\\v" "C=x\\001y" "D=\\303\\251"')).toEqual([
      ["B", "line1\nline2\tend\r\x07\b\f\v"],
      ["C", "x\x01y"],
      ["D", "é"],
    ]);
    // A backslash written as \\ followed by digits is not an octal escape.
    expect(entries('"E=a\\\\123"')).toEqual([["E", "a\\123"]]);
  });

  test("anything systemd would not print is refused, not guessed", () => {
    for (const bad of [
      '"A=unclosed',
      '"A=\\q"',
      '"A=\\',
      "A=1  B=2",
      "A=1 ",
      " A=1",
      "NOEQUALS",
      "=value",
      "1A=x",
      "A-B=x",
      'A=b"c',
      "A=b\\c",
      "A=*",
      '"A=1"B=2',
    ]) {
      expect(parseShowEnvironment(bad)).toEqual({ ok: false });
    }
  });
});

describe("parseUnitShow", () => {
  test("reads the four properties; a later Environment entry for the same name wins", () => {
    const shown = parseUnitShow(
      [
        "NoNewPrivileges=yes",
        'Environment=PORT=4291 "GREETING=hello world" PORT=4292',
        "EnvironmentFiles=/srv/deck/shared/.env (ignore_errors=no)",
        "EnvironmentFiles=/srv/deck/shared/extra env (ignore_errors=yes)",
        "LoadState=loaded",
        "",
      ].join("\n"),
    );
    expect(shown.loadState).toBe("loaded");
    expect(shown.noNewPrivileges).toBe("yes");
    expect({ ...shown.environment }).toEqual({ PORT: "4292", GREETING: "hello world" });
    expect(shown.environmentFiles).toEqual(["/srv/deck/shared/.env", "/srv/deck/shared/extra env"]);
    expect(shown.unreadable).toBe(false);
  });

  test("a unit with no Environment= line has no values; an unknown unit says not-found", () => {
    const none = parseUnitShow("LoadState=loaded\nNoNewPrivileges=no\n");
    expect({ ...none.environment }).toEqual({});
    expect(none.environmentFiles).toEqual([]);
    expect(parseUnitShow("LoadState=not-found\nNoNewPrivileges=no\n").loadState).toBe("not-found");
    expect(parseUnitShow("").loadState).toBeNull();
  });

  test("a multi-line or unparsable Environment answer gives no values and no crash", () => {
    const multi = parseUnitShow("LoadState=loaded\nEnvironment=A=1 B=two\nlines C=3\nNoNewPrivileges=no\n");
    expect(multi.unreadable).toBe(true);
    expect(multi.environment).toBeNull();
    expect(multi.loadState).toBe("loaded");
    const broken = parseUnitShow('LoadState=loaded\nEnvironment="A=unclosed\n');
    expect(broken.environment).toBeNull();
    expect(broken.unreadable).toBe(false);
  });
});

describe("checkedUnitName", () => {
  test("accepts unit names and adds .service when it is missing", () => {
    expect(checkedUnitName("deckterm-dev.service")).toBe("deckterm-dev.service");
    expect(checkedUnitName("deckterm")).toBe("deckterm.service");
    expect(checkedUnitName("deck_term@main:1.service")).toBe("deck_term@main:1.service");
  });

  test("refuses anything else before it reaches a program", () => {
    for (const bad of [
      "",
      "-H",
      "--host=evil",
      "a b",
      "a;touch x",
      "$(touch x)",
      "`touch x`",
      "../x",
      "a/b",
      "deck\\x2dterm",
      "*",
      "deck?",
      "x".repeat(201),
      "a\nb",
    ]) {
      expect(checkedUnitName(bad)).toBeNull();
    }
  });
});

describe("unitMainPid (the isolation switch only)", () => {
  const answer = (pid: string) => ["LoadState=loaded", "Environment=PATH=/usr/bin", "NoNewPrivileges=no", "MainPID=" + pid, ""].join("\n");

  test("reads the MainPID= line; 0 is a service that is not running", () => {
    expect(unitMainPid(answer("4242"))).toBe(4242);
    expect(unitMainPid(answer("0"))).toBe(0);
    expect(unitMainPid("LoadState=loaded\n")).toBeNull();
    expect(unitMainPid(answer("12x"))).toBeNull();
  });

  test("the doctor's reading is unchanged: it does not ask for MainPID, and the line changes nothing in parseUnitShow", () => {
    expect([...UNIT_SHOW_PROPERTIES]).toEqual(["LoadState", "Environment", "EnvironmentFiles", "NoNewPrivileges"]);
    const withPid = parseUnitShow(answer("4242"));
    const without = parseUnitShow(answer("4242").replace("MainPID=4242\n", ""));
    expect(withPid).toEqual(without);
    expect(withPid.unreadable).toBe(false);
  });
});

describe("unitUnsetEnvironment (the isolation switch only)", () => {
  test("an absent or empty line is an empty list; each entry is cut to its name", () => {
    expect(unitUnsetEnvironment("LoadState=loaded\n")).toEqual([]);
    expect(unitUnsetEnvironment("UnsetEnvironment=\n")).toEqual([]);
    expect(unitUnsetEnvironment("UnsetEnvironment=DECKTERM_X CF_ACCESS_REQUIRED=1\n")).toEqual(["DECKTERM_X", "CF_ACCESS_REQUIRED"]);
  });
});
