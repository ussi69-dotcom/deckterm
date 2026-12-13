// The "needs you" card: the question a coding agent (Claude Code, Codex) is
// waiting on and its labelled choices, read from the captured screen, so a
// phone can show "1 Yes" instead of a bare "1" chip. Design:
// docs/plans/2026-12-12-needs-you-card-design.md.
//
// Pure: no I/O. The server feeds it the visible capture it already takes for
// the screen rules (agent-screen-runner.ts) and, when someone taps a choice,
// a fresh capture (needs-you-answer.ts).
//
// What a program prints is untrusted. Everything returned here is plain text
// (the page sets it with textContent), bounded in length and line count, with
// escape sequences and control characters removed. A card never sends
// anything by itself: it only describes the screen.
//
// Conservative on purpose: a card only for a form in NEEDS_YOU_FORMS (the
// table of what a digit does, built from recorded screens), only while the
// terminal's committed status is "blocked" for that agent, and only when the
// choices are a numbered list at the bottom of the screen that starts at 1,
// is contiguous and has 2 to 9 entries with exactly one cursor mark. Anything
// unclear gives null, and the page keeps today's answer chips.

import { createHash } from "node:crypto";

export type NeedsYouAgent = "claude" | "codex";

export type NeedsYouForm =
  | "claude-permission"
  | "claude-question"
  | "codex-command-approval"
  | "codex-update";

export type NeedsYouOption = {
  /** The digit the choice is answered with ("1".."9"). */
  key: string;
  label: string;
  /** A second line under the choice (Claude's option description). */
  detail: string | null;
};

export type NeedsYouCard = {
  agent: NeedsYouAgent;
  form: NeedsYouForm;
  /** One or more lines, "\n" between them. */
  question: string;
  options: NeedsYouOption[];
  /** Hash over the agent, the form, the question and the choices. */
  fingerprint: string;
};

export type NeedsYouInput = {
  /** DeckTerm's agent name of the terminal ("claude", "codex"). */
  agent: string | null;
  /** The terminal's committed agent status ("working", "blocked", "idle"). */
  status: string | null;
  /** The screen rule that matched this screen, or "osc7501" (reported). */
  rule: string | null;
  /** The kind the agent reported over OSC 7501, when it did. */
  reportedKind?: string | null;
  /** The visible pane capture (plain text, one line per row). */
  screen: string;
  /** The pane width in columns; used to tell a wrapped line from a new one. */
  cols?: number | null;
};

export const NEEDS_YOU_LIMITS = Object.freeze({
  /** Only the end of a very large capture is read at all. */
  screenChars: 262_144,
  /** Only the bottom of a very tall capture is read. */
  screenLines: 200,
  /** A longer captured line is cut. */
  lineChars: 512,
  /** Rows read upwards from the choices for the question. */
  questionScanLines: 24,
  // What a card holds. A question, a label or a detail over its bound gives
  // no card: the card is never a cut version of what the agent asks.
  questionLines: 12,
  questionLineChars: 300,
  questionChars: 1200,
  labelChars: 200,
  detailChars: 300,
  minOptions: 2,
  maxOptions: 9,
  /** Non-empty lines allowed between the last choice and the screen bottom. */
  footerLines: 3,
});

/**
 * What a digit does, per agent and form, and the recorded screen each row
 * rests on. Every form here answers with the digit alone (it selects and
 * confirms; no Enter). A form that is not in this table never gets a card.
 */
export type NeedsYouFormSpec = {
  form: NeedsYouForm;
  agent: NeedsYouAgent;
  /** Screen rules (or "osc7501") under which this form may show a card. */
  rules: readonly string[];
  /** Reported OSC 7501 kinds that agree with this form (null: none reported). */
  kinds: readonly (string | null)[];
  digit: "selects-and-confirms";
  evidence: string;
  /**
   * How the top of the dialog is known, so that the card holds the whole
   * question. "rule": the read upwards must end at the dialog's own solid
   * rule (Claude draws one across the pane). "header": the first line must
   * be the form's header (matches checks it), drawn in the dialog's text
   * column, with nothing of the dialog above it.
   */
  top: "rule" | "header";
  matches(question: readonly string[], footer: string): boolean;
};

const lower = (text: string) => text.toLowerCase();

export const NEEDS_YOU_FORMS: readonly NeedsYouFormSpec[] = Object.freeze([
  {
    // "Do you want to proceed?" over Yes / ... / No (Bash and other tools).
    form: "claude-permission",
    agent: "claude",
    rules: ["bash_permission_prompt", "generic_permission_prompt"],
    kinds: [null],
    top: "rule",
    digit: "selects-and-confirms",
    evidence:
      "claude-2.1.346-blocked-bash-permission.txt (the digit 4 alone answered No)",
    matches: (question, footer) =>
      lower(question.at(-1) ?? "") === "do you want to proceed?" &&
      lower(footer).includes("esc to cancel"),
  },
  {
    // AskUserQuestion with one question: "Ask · <label>" over the question.
    form: "claude-question",
    agent: "claude",
    rules: [
      "live_blocked_form",
      "deckterm_blocked_form_wrapped",
      "deckterm_blocked_form_narrow",
    ],
    kinds: [null],
    top: "rule",
    digit: "selects-and-confirms",
    evidence:
      "claude-2.1.346-blocked-question-form.txt (the digit 2 alone answered and submitted)",
    matches: (question, footer) =>
      question.length >= 2 &&
      /^Ask · \S/.test(question[0]) &&
      lower(footer).includes("enter to select") &&
      lower(footer).includes("esc to cancel"),
  },
  {
    // "Would you like to run the following command?" (exec approval).
    form: "codex-command-approval",
    agent: "codex",
    rules: ["osc_title_blocked", "live_strong_blocker", "osc7501"],
    kinds: [null, "permission"],
    top: "header",
    digit: "selects-and-confirms",
    evidence:
      "codex-0.177.1-blocked-approval.txt (the digit 3 alone answered No)",
    matches: (question, footer) =>
      question[0] === "Would you like to run the following command?" &&
      lower(footer) === "press enter to confirm or esc to cancel",
  },
  {
    // The start-up "Update available" question.
    form: "codex-update",
    agent: "codex",
    // Codex 0.177.1 reports this question itself (kind "question"), so the
    // screen can arrive under the screen rule or under the report.
    rules: ["startup_update", "osc7501"],
    kinds: [null, "question"],
    top: "header",
    digit: "selects-and-confirms",
    evidence:
      "codex-0.177.1-blocked-update-question.txt (the digit 2 alone skipped)",
    matches: (question, footer) =>
      /^Update available · /.test(question[0] ?? "") &&
      lower(footer) === "enter continue · esc skip",
  },
]);

// ---------------------------------------------------------------------------
// Untrusted text
// ---------------------------------------------------------------------------

// CSI, OSC (ended by BEL or ST) and the two-character escapes.
const ESCAPE_SEQUENCE =
  /\x1b(?:\[[0-?]*[ -\/]*[@-~]|\][^\x07\x1b]*(?:\x07|\x1b\\|$)|[@-Z\\-_])/g;
// C0 except the line break, DEL, C1, and the invisible marks that can reorder
// or hide text (bidirectional controls, zero-width characters, BOM).
const CONTROL_CHARACTERS =
  /[\x00-\x08\x0b-\x1f\x7f-\x9f؜​-‏‪-‮⁠-⁩﻿]/g;

/** Plain text: escapes and control characters removed, tabs as spaces. */
export function cleanScreenText(text: string): string {
  return String(text)
    .replace(/\r\n?/g, "\n")
    .replace(/[\u2028\u2029]/g, " ")
    .replace(ESCAPE_SEQUENCE, "")
    .replace(/\t/g, " ")
    .replace(CONTROL_CHARACTERS, "")
    .normalize("NFC");
}

function clip(text: string, max: number): string {
  const chars = Array.from(text);
  if (chars.length <= max) return text;
  return chars.slice(0, max - 1).join("") + "…";
}

function collapse(text: string): string {
  return text.replace(/\s+/g, " ").trim();
}

// ---------------------------------------------------------------------------
// Screen shape
// ---------------------------------------------------------------------------

// "  ❯ 1. Yes" / "  2. No": the prefix (indent, optional cursor mark), the
// digit, the label. One digit only: "10." is not a choice.
const CHOICE_LINE = /^( *(?:[❯›] *)?)([1-9])\. +(\S.*)$/;
// A numbered line with two or more digits: the list goes past 9, and what a
// digit does in such a list is not recorded.
const LONG_NUMBER_LINE = /^ *(?:[❯›] *)?[0-9]{2,}\. +\S/;
const CURSOR_MARK = { claude: "❯", codex: "›" } as const;

function isBlank(line: string): boolean {
  return line.trim() === "";
}

function indentOf(line: string): number {
  return line.length - line.trimStart().length;
}

/** A solid rule (─ or ▔): the edge of a dialog box. */
function isSolidRule(line: string): boolean {
  return /^\s*[─▔]{3,}/.test(line);
}

/**
 * The top edge of Claude's dialog: a row that is nothing but a solid rule
 * and starts in the first column. What the dialog holds is drawn indented,
 * so a rule inside a command is not this.
 */
function isDialogTopRule(line: string): boolean {
  return /^[─▔]{20,}$/.test(line);
}

/**
 * A dashed rule (╌) from the first column: Claude's frame around a command
 * inside the dialog. Between the two the rows are the command itself.
 */
function isDashedRule(line: string): boolean {
  return /^╌{3,}$/.test(line);
}

// A transcript line above the dialog: a prompt, a reply, a tool line, a
// spinner. The question never starts with one of these.
const TRANSCRIPT_MARK = /^\s*[❯›•●⎿▸✻✳✶✢✽]\s/;

function firstWordLength(line: string): number {
  const word = line.trim().split(/\s+/)[0] ?? "";
  return Array.from(word).length;
}

// Dialogs pad their text on the right: Codex wraps an approval's reason two
// columns before the pane edge (codex-0.177.1-blocked-approval-phone.txt,
// "Reason: … hi do" + "souboru …" at 44 columns).
const WRAP_SLACK = 2;

/**
 * Whether `next` continues `previous` because the screen wrapped it: the
 * first word of `next` would not have fitted on `previous`. Both are raw
 * lines, indentation included. A wrong guess only moves text between a
 * label and its detail; it never changes which key a choice sends.
 */
function isWrapped(previous: string, next: string, width: number): boolean {
  return (
    Array.from(previous).length + 1 + firstWordLength(next) > width - WRAP_SLACK
  );
}

type ParsedChoice = {
  key: string;
  prefix: string;
  labelColumn: number;
  marked: boolean;
  /** The row of the screen this choice starts on. */
  row: number;
  line: string;
  continuation: string[];
};

function parseChoiceLine(
  line: string,
  mark: string,
  row: number,
): ParsedChoice | null {
  const m = CHOICE_LINE.exec(line);
  if (!m) return null;
  const marked = m[1].includes("❯") || m[1].includes("›");
  if (marked && !m[1].includes(mark)) return null;
  return {
    key: m[2],
    prefix: m[1],
    labelColumn: m[0].length - m[3].length,
    marked,
    row,
    line,
    continuation: [],
  };
}

/**
 * The screen's rows twice, index for index: `lines` with a long row cut
 * (what the card is read and shown from) and `full` uncut (what the
 * fingerprint is taken over, fingerprintRows).
 */
type ScreenRows = { lines: string[]; full: string[] };

function screenLines(screen: string): ScreenRows {
  // The choices are at the bottom: of a very large capture only the end.
  const tail =
    screen.length > NEEDS_YOU_LIMITS.screenChars
      ? screen.slice(-NEEDS_YOU_LIMITS.screenChars)
      : screen;
  let full = cleanScreenText(tail).split("\n");
  if (full.length > NEEDS_YOU_LIMITS.screenLines) {
    full = full.slice(-NEEDS_YOU_LIMITS.screenLines);
  }
  full = full.map((line) => line.trimEnd());
  while (full.length > 0 && isBlank(full[full.length - 1])) full.pop();
  return {
    full,
    lines: full.map((line) => clip(line, NEEDS_YOU_LIMITS.lineChars)),
  };
}

function screenWidth(lines: string[], cols: number | null | undefined): number {
  if (typeof cols === "number" && Number.isInteger(cols) && cols >= 10 && cols <= 1000) {
    return cols;
  }
  return lines.reduce((max, line) => Math.max(max, Array.from(line).length), 0);
}

type ScreenList = {
  choices: ParsedChoice[];
  top: number;
  /** The first row under the last choice and its own rows. */
  end: number;
  /** The column every choice's digit is in. */
  digitColumn: number;
  footer: string;
};

/** The numbered list at the bottom of the screen, or null. */
function findBottomList(lines: string[], mark: string): ScreenList | null {
  let last = -1;
  for (let i = lines.length - 1; i >= 0; i--) {
    if (CHOICE_LINE.test(lines[i])) {
      last = i;
      break;
    }
  }
  if (last === -1) return null;
  // A list that goes on past 9 ("10. …" under the last one-digit choice) is
  // not a list of 2 to 9: no card of its first nine.
  if (lines.slice(last + 1).some((line) => LONG_NUMBER_LINE.test(line))) {
    return null;
  }
  const bottom = parseChoiceLine(lines[last], mark, last);
  if (!bottom) return null;
  // The last choice's own continuation lines, then at most a short footer.
  let end = last + 1;
  while (
    end < lines.length &&
    !isBlank(lines[end]) &&
    indentOf(lines[end]) >= bottom.labelColumn
  ) {
    bottom.continuation.push(lines[end]);
    end++;
  }
  const footerLines = lines.slice(end).filter((line) => !isBlank(line));
  if (footerLines.length > NEEDS_YOU_LIMITS.footerLines) return null;

  // Upwards to choice 1: every line between two choices continues the
  // choice above it (indented to the label), nothing else.
  const choices: ParsedChoice[] = [bottom];
  let pending: string[] = [];
  let top = last;
  for (let i = last - 1; i >= 0 && choices[0].key !== "1"; i--) {
    const line = lines[i];
    if (isBlank(line)) return null;
    const choice = parseChoiceLine(line, mark, i);
    if (choice) {
      if (Number(choice.key) !== Number(choices[0].key) - 1) return null;
      choice.continuation = pending.reverse();
      pending = [];
      choices.unshift(choice);
      top = i;
      continue;
    }
    if (indentOf(line) < bottom.labelColumn) return null;
    pending.push(line);
  }
  if (choices[0].key !== "1" || pending.length > 0) return null;
  if (
    choices.length < NEEDS_YOU_LIMITS.minOptions ||
    choices.length > NEEDS_YOU_LIMITS.maxOptions
  ) {
    return null;
  }
  // One column for every digit and label, and exactly one cursor mark.
  const digitColumn = (c: ParsedChoice) => c.prefix.length;
  if (choices.some((c) => digitColumn(c) !== digitColumn(bottom))) return null;
  if (choices.some((c) => c.labelColumn !== bottom.labelColumn)) return null;
  if (choices.filter((c) => c.marked).length !== 1) return null;
  return {
    choices,
    top,
    end,
    digitColumn: digitColumn(bottom),
    footer: collapse(footerLines.join(" ")),
  };
}

function fits(text: string, max: number): boolean {
  return Array.from(text).length <= max;
}

/** The choice as the card shows it, or null when it does not fit whole. */
function choiceOption(
  choice: ParsedChoice,
  width: number,
): NeedsYouOption | null {
  let label = choice.line.slice(choice.labelColumn).trim();
  const details: string[] = [];
  let previous = choice.line;
  for (const line of choice.continuation) {
    const text = line.trim();
    if (isWrapped(previous, line, width)) {
      if (details.length > 0) details[details.length - 1] += " " + text;
      else label += " " + text;
    } else {
      details.push(text);
    }
    previous = line;
  }
  const detail = collapse(details.join(" "));
  const text = collapse(label);
  if (
    !fits(text, NEEDS_YOU_LIMITS.labelChars) ||
    !fits(detail, NEEDS_YOU_LIMITS.detailChars)
  ) {
    return null;
  }
  return { key: choice.key, label: text, detail: detail || null };
}

type QuestionRead = {
  /** The question's lines, wrapped rows joined. */
  lines: string[];
  /** The screen row the question starts on. */
  topRow: number;
  /**
   * What ended the read upwards: the dialog's own top rule, a transcript
   * line (or a rule that is not the dialog's), two empty rows, the top of
   * the screen, or the limit of rows read.
   */
  edge: "rule" | "mark" | "blank" | "top" | "cap";
};

/**
 * The question: the text right above the list, up to the dialog's edge.
 * Between Claude's two dashed rules the rows are the command itself: an
 * empty row, a bullet or a rule there is part of the command, never an edge.
 */
function readQuestion(lines: string[], top: number, width: number): QuestionRead {
  let i = top - 1;
  while (i >= 0 && isBlank(lines[i])) i--;
  // [shown text, the row as captured] (the row's length decides wrapping).
  const raw: [string, string][] = [];
  let topRow = i + 1;
  let edge: QuestionRead["edge"] = "top";
  let blankRun = 0;
  let inFrame = false;
  let rows = 0;
  for (; i >= 0; i--) {
    if (rows >= NEEDS_YOU_LIMITS.questionScanLines) {
      edge = "cap";
      break;
    }
    const line = lines[i];
    rows++;
    if (isDashedRule(line)) {
      inFrame = !inFrame;
      blankRun = 0;
      topRow = i;
      continue;
    }
    if (isBlank(line)) {
      if (!inFrame) {
        blankRun++;
        if (blankRun >= 2) {
          edge = "blank";
          break;
        }
      }
      raw.push(["", ""]);
      continue;
    }
    blankRun = 0;
    if (!inFrame) {
      if (isDialogTopRule(line)) {
        edge = "rule";
        break;
      }
      if (isSolidRule(line) || TRANSCRIPT_MARK.test(line)) {
        edge = "mark";
        break;
      }
    }
    // Claude marks the question with a bar ("│ Které ovoce …").
    raw.push([line.replace(/^(\s*)│ ?/, "$1"), line]);
    topRow = i;
  }
  // A frame that never closed: its other rule is above what was read.
  if (inFrame && edge !== "cap") edge = "cap";
  raw.reverse();
  // Join the rows the screen wrapped; an empty row ends a paragraph.
  const joined: string[] = [];
  let previous: string | null = null;
  for (const [text, row] of raw) {
    if (text === "") {
      previous = null;
      continue;
    }
    if (previous !== null && isWrapped(previous, text, width)) {
      joined[joined.length - 1] += " " + text.trim();
    } else {
      joined.push(text.trim());
    }
    previous = row;
  }
  return { lines: joined.map(collapse).filter(Boolean), topRow, edge };
}

/** The question as the card shows it, or null when it does not fit whole. */
function wholeQuestion(lines: string[]): string | null {
  if (lines.length > NEEDS_YOU_LIMITS.questionLines) return null;
  if (lines.some((line) => !fits(line, NEEDS_YOU_LIMITS.questionLineChars))) {
    return null;
  }
  const text = lines.join("\n");
  return fits(text, NEEDS_YOU_LIMITS.questionChars) ? text : null;
}

/**
 * Whether the top of the dialog is known for this form (NeedsYouFormSpec.top),
 * so that nothing of the question can be above what the card shows.
 */
function topIsKnown(
  spec: NeedsYouFormSpec,
  read: QuestionRead,
  lines: string[],
  list: ScreenList,
): boolean {
  if (spec.top === "rule") return read.edge === "rule";
  // "header": the header row sits in the dialog's text column (a command's
  // own rows are drawn further in) ...
  if (indentOf(lines[read.topRow] ?? "") !== list.digitColumn) return false;
  // ... and nothing of the dialog is above it: the top of the screen, or a
  // transcript line (after empty rows).
  if (read.edge === "top" || read.edge === "mark") return true;
  if (read.edge !== "blank") return false;
  let i = read.topRow - 1;
  while (i >= 0 && isBlank(lines[i])) i--;
  return i < 0 || TRANSCRIPT_MARK.test(lines[i]);
}

/**
 * Hash over the agent, the form and the rows of the question and of every
 * choice exactly as the screen draws them (fingerprintRows): no cutting and
 * no folding of spaces, because `mkdir "my  folder"` and `mkdir "my folder"`
 * are different commands.
 */
function fingerprintOf(
  agent: string,
  form: string,
  rows: { question: string[]; choices: [string, string[]][] },
): string {
  const canonical = JSON.stringify([agent, form, rows.question, rows.choices]);
  return createHash("sha256").update(canonical).digest("hex").slice(0, 32);
}

/** The rule id of a status that came from the agent's own report. */
const REPORT_RULE = "osc7501";

/**
 * The rule a screen's card is read under. A screen the rules read as
 * blocked: that rule. Otherwise only the agent's own report may stand in
 * (the status came from the report, and the rules may read nothing on that
 * screen). A committed "blocked" that an older screen's rule gave says
 * nothing about this screen: no rule, so no card.
 */
export function needsYouRule(
  evaluated: { state: string; ruleId: string },
  recordRule: string | null,
): string | null {
  if (evaluated.state === "blocked") return evaluated.ruleId;
  return recordRule === REPORT_RULE ? recordRule : null;
}

function isAgent(name: unknown): name is NeedsYouAgent {
  return name === "claude" || name === "codex";
}

/**
 * The card for one screen, or null when there is no question DeckTerm can
 * read with certainty (the page then keeps its chips).
 */
export function extractNeedsYouCard(input: NeedsYouInput): NeedsYouCard | null {
  if (!input || typeof input.screen !== "string") return null;
  const agent = input.agent;
  if (!isAgent(agent) || input.status !== "blocked") return null;
  const { lines, full } = screenLines(input.screen);
  if (lines.length === 0) return null;
  const width = screenWidth(lines, input.cols);
  const list = findBottomList(lines, CURSOR_MARK[agent]);
  if (!list) return null;
  const read = readQuestion(lines, list.top, width);
  if (read.lines.length === 0) return null;
  const reported = input.reportedKind ?? null;
  const spec = NEEDS_YOU_FORMS.find(
    (candidate) =>
      candidate.agent === agent &&
      input.rule !== null &&
      candidate.rules.includes(input.rule) &&
      candidate.kinds.includes(reported) &&
      candidate.matches(read.lines, list.footer),
  );
  if (!spec || !topIsKnown(spec, read, lines, list)) return null;
  // The card holds the whole question and every choice whole, or there is
  // no card: a person answers what the card shows.
  for (let row = read.topRow; row < list.end; row++) {
    if (lines[row] !== full[row]) return null; // a captured row was cut
  }
  const question = wholeQuestion(read.lines);
  if (question === null) return null;
  const options: NeedsYouOption[] = [];
  for (const choice of list.choices) {
    const option = choiceOption(choice, width);
    if (!option || !option.label) return null;
    options.push(option);
  }
  return {
    agent,
    form: spec.form,
    question,
    options,
    fingerprint: fingerprintOf(
      agent,
      spec.form,
      fingerprintRows(full, list, read.topRow),
    ),
  };
}

/**
 * What the fingerprint is taken over: every row of the question, from the
 * row it starts on down to the list, and every row of every choice, as
 * drawn (only the padding at a row's end is gone, and the cursor mark is not
 * part of a choice). The card shows tidier text (wrapped rows joined, runs
 * of spaces as one), but an answer given to one question must never confirm
 * another that differs only in its spacing.
 *
 * The same prompt drawn at another width has other rows and so another
 * fingerprint. After a resize the agent redraws and the card is read again;
 * an answer that still carries the old fingerprint is refused with the new
 * card.
 */
function fingerprintRows(
  full: string[],
  list: ScreenList,
  topRow: number,
): { question: string[]; choices: [string, string[]][] } {
  const question = full.slice(topRow, list.top);
  const choices = list.choices.map((choice): [string, string[]] => [
    choice.key,
    [
      (full[choice.row] ?? "").slice(choice.labelColumn),
      ...full.slice(choice.row + 1, choice.row + 1 + choice.continuation.length),
    ],
  ]);
  return { question, choices };
}

/**
 * The card a terminal row may carry: only while the committed status is
 * blocked for the agent the card was read for, and only to someone who may
 * see that terminal's screen (the same check as attaching to it).
 */
export function needsYouPayload({
  card,
  agentName,
  status,
  mayViewScreen,
}: {
  card: NeedsYouCard | null | undefined;
  agentName: string | null;
  status: string | null;
  mayViewScreen: boolean;
}): NeedsYouCard | null {
  if (!card || !mayViewScreen) return null;
  if (status !== "blocked" || card.agent !== agentName) return null;
  return {
    agent: card.agent,
    form: card.form,
    question: card.question,
    options: card.options.map((o) => ({ ...o })),
    fingerprint: card.fingerprint,
  };
}
