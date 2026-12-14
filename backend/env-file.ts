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
import { lstat, open, readFile, realpath, rename, stat, unlink } from "node:fs/promises";
import type { FileHandle } from "node:fs/promises";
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
  /** What systemd hands the service: the last assignment of each name. An
   *  object without a prototype, so names such as __proto__ or toString are
   *  ordinary settings. */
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

  const values: Record<string, string> = Object.create(null);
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

  // Line breaks at the end are kept as they are (a blank line can be what
  // ends a continued line); one is added only when the text has none.
  if (next && !next.endsWith("\n")) next += "\n";
  if (pending.size > 0) {
    const added = [...pending].map(([key, value]) => formatEnvAssignment(key, value));
    next += `${added.join("\n")}\n`;
  }

  // Check the result the way systemd will read it: every updated name has
  // exactly its new value and every other name keeps its old one.
  const before = parseEnvFile(content).values;
  const after = parseEnvFile(next).values;
  const names = new Set([...Object.keys(before), ...Object.keys(after), ...Object.keys(updates)]);
  for (const name of names) {
    const expected = Object.hasOwn(updates, name) ? updates[name] : before[name];
    if (after[name] !== expected) {
      throw new EnvFileValueError(
        `the settings file cannot be updated safely: after the change ${name} would not read back as intended (the file probably ends inside an unfinished quoted value or a continued line); fix the file by hand first, nothing was written`,
      );
    }
  }
  return next;
}

/** The owner and group a replacement file must be given so that it matches
 *  the file it replaces, or null when they already match (or there was no
 *  file). */
export function ownershipChange(
  original: { uid: number; gid: number } | null,
  created: { uid: number; gid: number },
): { uid: number; gid: number } | null {
  if (!original) return null;
  if (original.uid === created.uid && original.gid === created.gid) return null;
  return { uid: original.uid, gid: original.gid };
}

/** The settings file is not the text a caller's checks read: another writer
 *  changed it meanwhile, and nothing was written. */
export class EnvFileChangedError extends Error {
  constructor() {
    super("the settings file changed while it was being checked; nothing was written");
    this.name = "EnvFileChangedError";
  }
}

/**
 * Applies updateEnvContent to a file and replaces it atomically: a new file
 * in the same folder, then a rename.
 * - An existing file keeps its mode, owner and group; when the owner and group
 *   cannot be given to the new file, nothing is written.
 * - A link is followed, so the file it points to is the one replaced; a link
 *   whose target does not exist is refused (the rename would replace the link).
 * - A missing plain path is created 0600, because it may hold sign-in settings.
 */
export async function writeEnvFileUpdates(
  path: string,
  updates: Record<string, string>,
  io: {
    /** For tests: how the new file gets the original's owner and group. */
    chown?: (handle: FileHandle, uid: number, gid: number) => Promise<void>;
    /** The text the caller's checks read (null: there was no file). When
     *  given, a file whose text is not that any more is not written
     *  (EnvFileChangedError). */
    expectedText?: string | null;
    /** For tests: runs after the new file is written and synced, right
     *  before the last comparison and the rename. */
    beforeRename?: () => Promise<void>;
  } = {},
): Promise<void> {
  let target = path;
  let content = "";
  let mode = 0o600;
  let original: { uid: number; gid: number } | null = null;
  const link = await lstat(path).catch((err: any) => {
    if (err?.code === "ENOENT") return null;
    throw err;
  });
  if (link?.isSymbolicLink()) {
    try {
      target = await realpath(path);
    } catch (err: any) {
      if (err?.code === "ENOENT") {
        throw new EnvFileValueError(
          "the settings path is a link to a file that does not exist; create the target first",
        );
      }
      throw err;
    }
  }
  if (link) {
    content = await readFile(target, "utf8");
    const info = await stat(target);
    mode = info.mode & 0o777;
    original = { uid: info.uid, gid: info.gid };
  }
  if (io.expectedText !== undefined && (link ? content : null) !== io.expectedText) {
    throw new EnvFileChangedError();
  }
  const next = updateEnvContent(content, updates);
  const temp = join(
    dirname(target),
    `.${basename(target)}.${process.pid}.${randomBytes(6).toString("hex")}.tmp`,
  );
  const chown =
    io.chown ?? ((handle: FileHandle, uid: number, gid: number) => handle.chown(uid, gid));
  const handle = await open(temp, "wx", 0o600);
  try {
    try {
      await handle.writeFile(next, "utf8");
      const created = await handle.stat();
      const change = ownershipChange(original, { uid: created.uid, gid: created.gid });
      if (change) {
        try {
          await chown(handle, change.uid, change.gid);
        } catch (err) {
          throw new EnvFileValueError(
            `the settings file's owner and group could not be kept (${err instanceof Error ? err.message : String(err)}); nothing was written`,
          );
        }
      }
      await handle.chmod(mode);
      await handle.sync();
    } finally {
      await handle.close();
    }
    if (io.expectedText !== undefined) {
      await io.beforeRename?.();
      // Once more right before the rename: a change made while the new file
      // was written is not written over. A change in the last few system
      // calls (between this read and the rename) can still be lost.
      const now = await readFile(target, "utf8").catch((err: any) => {
        if (err?.code === "ENOENT") return null;
        throw err;
      });
      if (now !== io.expectedText) throw new EnvFileChangedError();
    }
    await rename(temp, target);
  } catch (err) {
    await unlink(temp).catch(() => {});
    throw err;
  }
}
