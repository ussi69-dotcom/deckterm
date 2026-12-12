// The settings file ("environment file") as data: one parser and one writer
// (installer plan, slice 5: docs/plans/2026-12-12-first-run-and-installer.md).
//
// systemd reads this file for the service (EnvironmentFile=), so this module
// follows systemd's own parser, parse_env_file_internal() in
// src/basic/env-file.c, rule for rule, and the quoting rules of
// systemd.exec(5):
// - Blank lines and lines whose first non-blank character is "#" or ";" are
//   comments. A line without "=" is ignored.
// - The name is everything before the first "=", with surrounding blanks
//   removed; a name that is not letters, digits and "_" (or starts with a
//   digit) is ignored by systemd, so "export NAME=value" is ignored too.
// - An unquoted value loses its leading and trailing blanks; inside it a
//   backslash keeps the next character as it is, and a backslash at the end
//   of a line joins the next line. Quotes after the first character are kept.
// - A single-quoted value is taken verbatim and may span lines; no escapes.
// - A double-quoted value may span lines; a backslash before one of
//   " \\ ` $ keeps that character, a backslash before a newline joins the
//   lines, and a backslash before anything else is kept with that character.
// - After a closing quote the value goes on, so 'a'"b" is ab.
// - When a name appears twice, the last one wins.
//
// Nothing here runs a shell, sources the file or expands anything in it: a
// value such as $(command) or `command` is only text.

import { randomBytes } from "node:crypto";
import { chmod, open, readFile, realpath, rename, stat, unlink } from "node:fs/promises";
import { basename, dirname, join } from "node:path";

export type EnvFileEntry = {
  key: string;
  value: string;
  /** 1-based line where the assignment starts. */
  line: number;
  /** Character offsets of the whole assignment (start of the name to the end
   *  of its value, before the line break). */
  start: number;
  end: number;
};

export type EnvFileIgnoredLine = {
  line: number;
  reason: "no_equals_sign" | "invalid_name";
};

export type ParsedEnvFile = {
  /** What systemd hands the service: the last assignment of each name. */
  values: Record<string, string>;
  /** Every valid assignment in file order (duplicates included). */
  entries: EnvFileEntry[];
  /** Lines systemd skips although they are not comments; the doctor names
   *  them by line number. */
  ignored: EnvFileIgnoredLine[];
};

const WHITESPACE = " \t\n\r";
const NEWLINE = "\n\r";
const COMMENTS = "#;";
const SHELL_NEED_ESCAPE = '"\\`$';

/** systemd's env_name_is_valid(): ASCII letters, digits and "_", not empty,
 *  not starting with a digit. */
export function isValidEnvName(name: string): boolean {
  return /^[A-Za-z_][A-Za-z0-9_]*$/.test(name);
}

export function parseEnvFile(content: string): ParsedEnvFile {
  type State =
    | "PRE_KEY"
    | "KEY"
    | "PRE_VALUE"
    | "VALUE"
    | "VALUE_ESCAPE"
    | "SINGLE_QUOTE_VALUE"
    | "DOUBLE_QUOTE_VALUE"
    | "DOUBLE_QUOTE_VALUE_ESCAPE"
    | "COMMENT"
    | "COMMENT_ESCAPE";

  const values: Record<string, string> = {};
  const entries: EnvFileEntry[] = [];
  const ignored: EnvFileIgnoredLine[] = [];

  let state: State = "PRE_KEY";
  let key = "";
  let value = "";
  // Index in key/value where trailing blanks start (-1: none), as systemd's
  // last_key_whitespace / last_value_whitespace.
  let lastKeyWhitespace = -1;
  let lastValueWhitespace = -1;
  let line = 1;
  let entryLine = 1;
  let entryStart = 0;

  const push = (end: number, trimValue: boolean) => {
    let k = key;
    if (lastKeyWhitespace !== -1) k = k.slice(0, lastKeyWhitespace);
    let v = value;
    if (trimValue && lastValueWhitespace !== -1) v = v.slice(0, lastValueWhitespace);
    if (isValidEnvName(k)) {
      values[k] = v;
      entries.push({ key: k, value: v, line: entryLine, start: entryStart, end });
    } else {
      ignored.push({ line: entryLine, reason: "invalid_name" });
    }
    key = "";
    value = "";
  };

  for (let i = 0; i < content.length; i++) {
    const c = content[i]!;
    switch (state) {
      case "PRE_KEY":
        if (COMMENTS.includes(c)) state = "COMMENT";
        else if (!WHITESPACE.includes(c)) {
          state = "KEY";
          lastKeyWhitespace = -1;
          key = c;
          entryLine = line;
          entryStart = i;
        } else if (c === "\n") line++;
        break;

      case "KEY":
        if (NEWLINE.includes(c)) {
          ignored.push({ line: entryLine, reason: "no_equals_sign" });
          state = "PRE_KEY";
          key = "";
          if (c === "\n") line++;
        } else if (c === "=") {
          state = "PRE_VALUE";
          lastValueWhitespace = -1;
          value = "";
        } else {
          if (!WHITESPACE.includes(c)) lastKeyWhitespace = -1;
          else if (lastKeyWhitespace === -1) lastKeyWhitespace = key.length;
          key += c;
        }
        break;

      case "PRE_VALUE":
        if (NEWLINE.includes(c)) {
          push(i, false);
          state = "PRE_KEY";
          if (c === "\n") line++;
        } else if (c === "'") state = "SINGLE_QUOTE_VALUE";
        else if (c === '"') state = "DOUBLE_QUOTE_VALUE";
        else if (c === "\\") state = "VALUE_ESCAPE";
        else if (!WHITESPACE.includes(c)) {
          state = "VALUE";
          value += c;
        }
        break;

      case "VALUE":
        if (NEWLINE.includes(c)) {
          push(i, true);
          state = "PRE_KEY";
          if (c === "\n") line++;
        } else if (c === "\\") {
          state = "VALUE_ESCAPE";
          lastValueWhitespace = -1;
        } else {
          if (!WHITESPACE.includes(c)) lastValueWhitespace = -1;
          else if (lastValueWhitespace === -1) lastValueWhitespace = value.length;
          value += c;
        }
        break;

      case "VALUE_ESCAPE":
        state = "VALUE";
        // An escaped line break joins the lines and is dropped.
        if (!NEWLINE.includes(c)) value += c;
        else if (c === "\n") line++;
        break;

      case "SINGLE_QUOTE_VALUE":
        if (c === "'") state = "PRE_VALUE";
        else {
          value += c;
          if (c === "\n") line++;
        }
        break;

      case "DOUBLE_QUOTE_VALUE":
        if (c === '"') state = "PRE_VALUE";
        else if (c === "\\") state = "DOUBLE_QUOTE_VALUE_ESCAPE";
        else {
          value += c;
          if (c === "\n") line++;
        }
        break;

      case "DOUBLE_QUOTE_VALUE_ESCAPE":
        state = "DOUBLE_QUOTE_VALUE";
        if (SHELL_NEED_ESCAPE.includes(c)) value += c;
        else if (c !== "\n") value += "\\" + c;
        else line++;
        break;

      case "COMMENT":
        if (c === "\\") state = "COMMENT_ESCAPE";
        else if (NEWLINE.includes(c)) {
          state = "PRE_KEY";
          if (c === "\n") line++;
        }
        break;

      case "COMMENT_ESCAPE":
        if (NEWLINE.includes(c)) {
          state = "PRE_KEY";
          if (c === "\n") line++;
        } else state = "COMMENT";
        break;
    }
  }

  if (
    state === "PRE_VALUE" ||
    state === "VALUE" ||
    state === "VALUE_ESCAPE" ||
    state === "SINGLE_QUOTE_VALUE" ||
    state === "DOUBLE_QUOTE_VALUE" ||
    state === "DOUBLE_QUOTE_VALUE_ESCAPE"
  ) {
    push(content.length, state === "VALUE");
  } else if (state === "KEY") {
    ignored.push({ line: entryLine, reason: "no_equals_sign" });
  }

  return { values, entries, ignored };
}

/** The values systemd would hand the service, as a plain object. */
export function parseEnvContent(content: string): Record<string, string> {
  return parseEnvFile(content).values;
}

export class EnvFileValueError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "EnvFileValueError";
  }
}

/**
 * One value in the written form. Plain values (letters, digits and
 * _ . / : , @ + = % -) stay unquoted; everything else is single-quoted, which
 * systemd.exec(5) and a POSIX shell both take verbatim. A value that itself
 * contains a single quote is double-quoted instead, with a backslash before
 * each of " \\ ` $ (the escapes systemd and a shell both undo).
 */
export function formatEnvValue(value: string): string {
  if (typeof value !== "string") throw new EnvFileValueError("value must be a string");
  if (value.includes("\0")) throw new EnvFileValueError("a value cannot contain a NUL character");
  if (!value.isWellFormed()) throw new EnvFileValueError("a value must be valid UTF-8 text");
  if (/^[A-Za-z0-9_./:,@+=%-]*$/.test(value)) return value;
  if (!value.includes("'")) return `'${value}'`;
  return `"${value.replace(/["\\\`$]/g, (ch) => `\\${ch}`)}"`;
}

export function formatEnvAssignment(key: string, value: string): string {
  if (!isValidEnvName(key)) {
    throw new EnvFileValueError(
      "a setting name must be letters, digits and _ and must not start with a digit",
    );
  }
  return `${key}=${formatEnvValue(value)}`;
}

/**
 * The file's text with the given settings changed or added. The last
 * assignment of a name (the one systemd uses) is replaced in place; earlier
 * assignments of the same name are removed so the file says one thing;
 * comments, ignored lines and every other setting stay byte for byte.
 * New names are appended at the end.
 */
export function updateEnvContent(
  content: string,
  updates: Record<string, string>,
): string {
  const { entries } = parseEnvFile(content);
  const replacements: Array<{ start: number; end: number; text: string }> = [];
  const pending = new Map(Object.entries(updates));
  for (const [key, value] of pending) formatEnvAssignment(key, value);

  for (const [key, value] of pending) {
    const matches = entries.filter((entry) => entry.key === key);
    if (matches.length === 0) continue;
    matches.forEach((entry, index) => {
      if (index === matches.length - 1) {
        replacements.push({ start: entry.start, end: entry.end, text: formatEnvAssignment(key, value) });
      } else {
        // Remove the earlier assignment and its line break.
        let end = entry.end;
        if (content[end] === "\r") end++;
        if (content[end] === "\n") end++;
        replacements.push({ start: entry.start, end, text: "" });
      }
    });
    pending.delete(key);
  }

  let next = content;
  for (const r of replacements.sort((a, b) => b.start - a.start)) {
    next = next.slice(0, r.start) + r.text + next.slice(r.end);
  }

  if (pending.size > 0) {
    next = next.replace(/\n*$/, "");
    const added = [...pending].map(([key, value]) => formatEnvAssignment(key, value));
    next = next ? `${next}\n${added.join("\n")}\n` : `${added.join("\n")}\n`;
  } else if (next && !next.endsWith("\n")) {
    next += "\n";
  }
  return next;
}

/**
 * Applies updateEnvContent to a file and replaces it atomically: a new file
 * in the same folder, then a rename. An existing file keeps its mode (a link
 * is followed, so the file it points to is the one replaced); a new file is
 * created 0600 because it may hold sign-in settings.
 */
export async function writeEnvFileUpdates(
  path: string,
  updates: Record<string, string>,
): Promise<void> {
  let target = path;
  let content = "";
  let mode = 0o600;
  try {
    target = await realpath(path);
    content = await readFile(target, "utf8");
    mode = (await stat(target)).mode & 0o777;
  } catch (err: any) {
    if (err?.code !== "ENOENT") throw err;
  }
  const next = updateEnvContent(content, updates);
  const temp = join(
    dirname(target),
    `.${basename(target)}.${process.pid}.${randomBytes(6).toString("hex")}.tmp`,
  );
  const handle = await open(temp, "wx", 0o600);
  try {
    await handle.writeFile(next, "utf8");
    await handle.sync();
  } finally {
    await handle.close();
  }
  try {
    await chmod(temp, mode);
    await rename(temp, target);
  } catch (err) {
    await unlink(temp).catch(() => {});
    throw err;
  }
}
