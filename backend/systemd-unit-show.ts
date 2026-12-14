// Reading what `systemctl --user show <unit>` prints, exactly (doctor
// follow-up to installer slice 9: the command-line doctor's --unit option,
// scripts/doctor.ts). Pure functions: no process is run here.
//
// How systemd prints the properties read here (systemd v255, checked in its
// source, src/shared/bus-print-properties.c and src/basic/escape.c):
//
// - Environment= is a list of strings. Each string is passed through
//   shell_maybe_quote(s, 0) and the results are joined with one space. A
//   string with no whitespace, no control character, no invalid UTF-8 and
//   none of the characters " \ ` $ * ? [ ' ( ) < > | & ; ! is printed as it
//   is. Any other string is put in double quotes: the part before the first
//   such character is copied as it is; after it, a control character or an
//   invalid UTF-8 byte becomes a C escape (\a \b \f \n \r \t \v, else
//   three octal digits), and " \ ` $ get a backslash. So the answer is
//   always one line, and every backslash inside quotes starts an escape.
// - EnvironmentFiles= is printed once per file, as
//   "EnvironmentFiles=<path> (ignore_errors=yes|no)", the path as it is.
// - LoadState= and NoNewPrivileges= are single words.
//
// A drop-in's lines are already merged into what `show` prints.

import { parseEnvironmentFiles } from "./service-lifecycle";

/**
 * A unit name the doctor accepts: letters, digits and _ . : @ -, starting
 * with a letter, digit or _ (so never an option), at most 200 characters.
 * Anything else (spaces, quotes, slashes, backslash escapes, glob characters)
 * is refused before any program runs. A name without a ".service" suffix gets
 * one, as systemctl itself would add it. Returns null for a refused name.
 */
export function checkedUnitName(name: string): string | null {
  if (!/^[A-Za-z0-9_][A-Za-z0-9_.:@-]{0,199}$/.test(name)) return null;
  return name.endsWith(".service") ? name : `${name}.service`;
}

/** The properties the doctor asks for, in the order it asks. */
export const UNIT_SHOW_PROPERTIES = ["LoadState", "Environment", "EnvironmentFiles", "NoNewPrivileges"] as const;

/** The isolation switch (scripts/isolation-on.ts) asks for the service's
 *  main process too, to read its no-new-privileges flag, and for
 *  UnsetEnvironment=, which removes variables before the service starts.
 *  parseUnitShow ignores the extra lines, so the doctor's reading stays as
 *  it is. */
export const UNIT_SHOW_PROPERTIES_FOR_SWITCH = [...UNIT_SHOW_PROPERTIES, "MainPID", "UnsetEnvironment"] as const;

/** The UnsetEnvironment= line of the same answer: one entry per word (a name,
 *  or NAME=value), each cut to the text before its first "=" and its quote;
 *  an absent or empty line is an empty list. Only "is it empty" decides
 *  anything; the names are only shown. */
export function unitUnsetEnvironment(output: string): string[] {
  const match = /^UnsetEnvironment=(.*)$/m.exec(String(output || ""));
  if (!match) return [];
  return match[1]
    .split(" ")
    .filter(Boolean)
    .map((entry) => entry.replace(/^"/, "").split("=")[0]!);
}

/** The MainPID= line of the same answer: the pid, 0 when the service is not
 *  running, null when the line is absent or not a number. */
export function unitMainPid(output: string): number | null {
  const match = /^MainPID=(\d{1,10})$/m.exec(String(output || ""));
  if (!match) return null;
  const pid = Number(match[1]);
  return Number.isSafeInteger(pid) ? pid : null;
}

/** systemd's own rule for a variable name (VALID_BASH_ENV_NAME_CHARS). */
const ENV_NAME = /^[A-Za-z_][A-Za-z0-9_]*$/;

const SIMPLE_ESCAPES: Record<string, number> = {
  '"': 0x22,
  "\\": 0x5c,
  "`": 0x60,
  $: 0x24,
  "'": 0x27,
  a: 0x07,
  b: 0x08,
  f: 0x0c,
  n: 0x0a,
  r: 0x0d,
  t: 0x09,
  v: 0x0b,
};

/** Characters systemd always quotes, so a bare word never holds one. */
const NEEDS_QUOTES = /[\s"\\`$*?[')(<>|&;!\x00-\x1f\x7f]/;

export type ShowEnvironment =
  | { ok: true; entries: Array<[name: string, value: string]> }
  | { ok: false };

/**
 * Parses the value of the Environment= line (the text after
 * "Environment="). An empty value is an empty list. Anything systemd would
 * not print (an unclosed quote, an unknown escape, two spaces, an entry
 * without "=" or with a name systemd does not accept) is { ok: false }: the
 * caller then uses none of the values rather than a guess.
 */
export function parseShowEnvironment(value: string): ShowEnvironment {
  const entries: Array<[string, string]> = [];
  if (value === "") return { ok: true, entries };
  const encoder = new TextEncoder();
  const decoder = new TextDecoder("utf-8");
  let i = 0;
  while (true) {
    let word: string;
    if (value[i] === '"') {
      const bytes: number[] = [];
      i++;
      let closed = false;
      while (i < value.length) {
        const ch = value[i];
        if (ch === '"') {
          i++;
          closed = true;
          break;
        }
        if (ch === "\\") {
          const next = value[i + 1] ?? "";
          const octal = /^[0-3][0-7][0-7]/.exec(value.slice(i + 1, i + 4));
          if (octal) {
            bytes.push(Number.parseInt(octal[0], 8));
            i += 4;
          } else if (Object.hasOwn(SIMPLE_ESCAPES, next)) {
            bytes.push(SIMPLE_ESCAPES[next]);
            i += 2;
          } else {
            return { ok: false };
          }
          continue;
        }
        const codePoint = value.codePointAt(i)!;
        const char = String.fromCodePoint(codePoint);
        bytes.push(...encoder.encode(char));
        i += char.length;
      }
      if (!closed) return { ok: false };
      word = decoder.decode(new Uint8Array(bytes));
    } else {
      const end = value.indexOf(" ", i);
      word = value.slice(i, end === -1 ? value.length : end);
      if (word === "" || NEEDS_QUOTES.test(word)) return { ok: false };
      i += word.length;
    }
    const eq = word.indexOf("=");
    const name = eq > 0 ? word.slice(0, eq) : "";
    if (!ENV_NAME.test(name)) return { ok: false };
    entries.push([name, word.slice(eq + 1)]);
    if (i === value.length) return { ok: true, entries };
    if (value[i] !== " " || i + 1 === value.length) return { ok: false };
    i++;
  }
}

export type UnitShow = {
  /** LoadState= ("loaded", "not-found", "masked", ...), null when absent. */
  loadState: string | null;
  /** The unit's Environment= values, later entries winning (systemd keeps
   *  one entry per name, the last one set); null when the answer could not
   *  be read exactly. */
  environment: Record<string, string> | null;
  /** EnvironmentFile= paths, in the unit's order. */
  environmentFiles: string[];
  /** NoNewPrivileges= ("yes" or "no"), null when absent. */
  noNewPrivileges: string | null;
  /** The answer had a line that is not "Name=value": not read exactly. */
  unreadable: boolean;
};

/** Parses the whole answer of `systemctl show -p ...` for one unit. */
export function parseUnitShow(output: string): UnitShow {
  const result: UnitShow = {
    loadState: null,
    environment: Object.create(null),
    environmentFiles: [],
    noNewPrivileges: null,
    unreadable: false,
  };
  const files: string[] = [];
  let environmentLines = 0;
  for (const line of output.replace(/\n$/, "").split("\n")) {
    if (line === "" && output.trim() === "") continue;
    const match = /^([A-Za-z]+)=(.*)$/.exec(line);
    if (!match) {
      result.unreadable = true;
      continue;
    }
    const [, key, value] = match;
    if (key === "LoadState") result.loadState = value;
    else if (key === "NoNewPrivileges") result.noNewPrivileges = value;
    else if (key === "EnvironmentFiles") files.push(value);
    else if (key === "Environment") {
      environmentLines++;
      const parsed = parseShowEnvironment(value);
      if (!parsed.ok || environmentLines > 1) result.environment = null;
      else if (result.environment) {
        for (const [name, v] of parsed.entries) result.environment[name] = v;
      }
    }
  }
  if (result.unreadable) {
    // A value that ran over several lines: nothing in it can be trusted.
    result.environment = null;
    return result;
  }
  result.environmentFiles = parseEnvironmentFiles(files.join("\n"));
  return result;
}
