// OSC 7501, the "Program Status Protocol": a program says in an invisible
// terminal code whether it is idle, working, blocked (waiting for the
// person), done or in error. Followed: revision 0.4 of 10 October 2026
// (https://control-codes.page/proposals/osc-7501/ and
// https://www.superlogical.com/rex/docs/build/program-status). Design:
// docs/plans/2026-12-12-agent-reported-status-design.md.
//
//   ESC ] 7501 ; state=blocked:app=codex:kind=permission ESC \
//
// Fields are key=value pairs joined by ":", ended by ST (ESC \) or BEL. Read
// from the same raw source as the notification escapes and the window title
// (the tmux pipe log, or the raw PTY stream). Untrusted terminal output: any
// program can print it, so a report is only the program's claim.
//
// - Chunk-safe and bounded: an unfinished sequence at the end of a read is
//   carried into the next one, at most PROGRAM_STATUS_MAX_CHARS; a longer or
//   unterminated one is dropped, never buffered further.
// - Strict: unknown keys and malformed pairs are skipped, an unknown state or
//   a bad id drops the report, an app or kind outside its set counts as
//   absent, the probe "ESC ] 7501 ; ?" (and any body starting with "?") is
//   ignored. DeckTerm never answers the probe.
// - msg and title (base64 text) are checked against the specification's
//   limits (size, base64, no control characters once decoded) and then
//   dropped: they are never part of a report.

/** The specification's cap for a whole sequence, introducer and ST included.
 *  Every legal report is ASCII, so characters stand for bytes. */
export const PROGRAM_STATUS_MAX_CHARS = 4096;

const INTRODUCER = "\x1b]7501;";

export type ProgramStatusState =
  | "idle"
  | "working"
  | "blocked"
  | "done"
  | "error"
  | "clear";
export type ProgramStatusKind = "permission" | "question" | "auth";

export type ProgramStatusReport = {
  state: ProgramStatusState;
  /** "/"-separated path of the record; "" is the root record (no id). */
  id: string;
  /** The program's name, or null when absent or outside its character set. */
  app: string | null;
  /** Only for blocked; null otherwise or when not one of the three kinds. */
  kind: ProgramStatusKind | null;
};

export type ProgramStatusParseState = { carry: string };

const STATES: ReadonlySet<string> = new Set([
  "idle",
  "working",
  "blocked",
  "done",
  "error",
  "clear",
]);
const KINDS: ReadonlySet<string> = new Set(["permission", "question", "auth"]);
const KEY_RE = /^[a-z]{1,16}$/;
const VALUE_RE = /^[A-Za-z0-9_.,+/=-]*$/;
const APP_RE = /^[A-Za-z0-9_.+-]{1,32}$/;
const ID_SEGMENT_RE = /^[A-Za-z0-9_.,+=-]{1,32}$/;
const ID_MAX_CHARS = 128;
const ID_MAX_SEGMENTS = 8;
const BASE64_RE = /^[A-Za-z0-9+/]*={0,2}$/;
// C0, DEL and C1 control characters (newline and tab included).
const CONTROL_RE = /[\u0000-\u001f\u007f-\u009f]/;
const TEXT_LIMITS: Record<"msg" | "title", { encoded: number; decoded: number }> = {
  msg: { encoded: 2732, decoded: 2048 },
  title: { encoded: 256, decoded: 192 },
};

export function createProgramStatusParseState(): ProgramStatusParseState {
  return { carry: "" };
}

function validId(id: string): boolean {
  if (id.length > ID_MAX_CHARS) return false;
  const segments = id.split("/");
  if (segments.length > ID_MAX_SEGMENTS) return false;
  return segments.every((segment) => ID_SEGMENT_RE.test(segment));
}

/** Base64 of UTF-8 text without control characters, within the limits. */
function validText(value: string, limits: { encoded: number; decoded: number }): boolean {
  if (value.length > limits.encoded || !BASE64_RE.test(value)) return false;
  const unpadded = value.replace(/=+$/, "");
  if (unpadded.length % 4 === 1) return false;
  if (value.length !== unpadded.length && value.length % 4 !== 0) return false;
  const bytes = Buffer.from(unpadded, "base64");
  if (bytes.length > limits.decoded) return false;
  let text: string;
  try {
    text = new TextDecoder("utf-8", { fatal: true }).decode(bytes);
  } catch {
    return false;
  }
  return !CONTROL_RE.test(text);
}

/** One report body (between "ESC ] 7501 ;" and ST), or null when ignored. */
export function parseProgramStatusBody(body: string): ProgramStatusReport | null {
  if (body.trimStart().startsWith("?")) return null;
  const fields = new Map<string, string>();
  // An id whose value is outside the character set is a malformed pair. Only
  // skipping it would turn the report into one about the root record (a
  // clear into "remove everything"), so it drops the report, as a bad id
  // does. The last id of a report counts.
  let malformedId = false;
  for (const pair of body.split(":")) {
    const eq = pair.indexOf("=");
    if (eq < 0) continue;
    const key = pair.slice(0, eq).trim();
    const value = pair.slice(eq + 1).trim();
    if (!KEY_RE.test(key)) continue;
    if (!VALUE_RE.test(value)) {
      if (key === "id") malformedId = true;
      continue;
    }
    if (key === "id") malformedId = false;
    fields.set(key, value);
  }
  if (malformedId) return null;
  const state = fields.get("state");
  if (!state || !STATES.has(state)) return null;
  const id = fields.get("id") ?? "";
  if (id !== "" && !validId(id)) return null;
  for (const key of ["msg", "title"] as const) {
    const value = fields.get(key);
    if (value !== undefined && !validText(value, TEXT_LIMITS[key])) return null;
  }
  const app = fields.get("app");
  const kind = fields.get("kind");
  return {
    state: state as ProgramStatusState,
    id,
    app: app !== undefined && APP_RE.test(app) ? app : null,
    kind:
      state === "blocked" && kind !== undefined && KINDS.has(kind)
        ? (kind as ProgramStatusKind)
        : null,
  };
}

/**
 * Every complete report in `chunk` (after the carried tail of the last read),
 * in order. An unfinished sequence at the end is carried, bounded.
 */
export function parseProgramStatusReports(
  chunk: string,
  state: ProgramStatusParseState = createProgramStatusParseState(),
): { reports: ProgramStatusReport[]; state: ProgramStatusParseState } {
  const input = `${state.carry || ""}${chunk || ""}`;
  const reports: ProgramStatusReport[] = [];
  if (input.indexOf("\x1b") === -1) return { reports, state: { carry: "" } };
  let from = 0;
  for (;;) {
    const start = input.indexOf(INTRODUCER, from);
    if (start === -1) break;
    let at = start + INTRODUCER.length;
    let end = -1;
    let stLength = 0;
    let aborted = false;
    for (; at < input.length; at++) {
      if (at - start + 1 > PROGRAM_STATUS_MAX_CHARS) {
        aborted = true; // over the cap: dropped, the rest is plain bytes
        break;
      }
      const code = input.charCodeAt(at);
      if (code === 0x07) {
        end = at;
        stLength = 1;
        break;
      }
      if (code === 0x1b) {
        if (at + 1 >= input.length) break; // maybe ST, split by the read
        if (input[at + 1] === "\\") {
          end = at;
          stLength = 2;
        } else {
          aborted = true; // another escape starts here
        }
        break;
      }
      if (code < 0x20 || code === 0x7f) {
        aborted = true;
        break;
      }
    }
    if (end !== -1) {
      if (end + stLength - start <= PROGRAM_STATUS_MAX_CHARS) {
        const report = parseProgramStatusBody(
          input.slice(start + INTRODUCER.length, end),
        );
        if (report) reports.push(report);
      }
      from = end + stLength;
      continue;
    }
    if (aborted) {
      from = at;
      continue;
    }
    // Unterminated at the end of the read: carry it (it is under the cap).
    return { reports, state: { carry: input.slice(start) } };
  }
  // A partial introducer at the very end ("ESC", "ESC ]", "ESC ] 75", ...).
  const lastEscape = input.lastIndexOf("\x1b");
  if (lastEscape >= from && INTRODUCER.startsWith(input.slice(lastEscape))) {
    return { reports, state: { carry: input.slice(lastEscape) } };
  }
  return { reports, state: { carry: "" } };
}
