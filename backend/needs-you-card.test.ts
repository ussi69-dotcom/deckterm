// The "needs you" card extractor (backend/needs-you-card.ts) on every
// recorded agent screen, plus hostile and edge-case screens. Design:
// docs/plans/2026-12-12-needs-you-card-design.md.

import { describe, expect, test } from "bun:test";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { evaluate, type RuleAgent } from "./agent-screen-rules";
import {
  NEEDS_YOU_FORMS,
  NEEDS_YOU_LIMITS,
  cleanScreenText,
  extractNeedsYouCard,
  needsYouPayload,
  needsYouRule,
  type NeedsYouCard,
  type NeedsYouInput,
} from "./needs-you-card";

const FIXTURE_DIR = join(import.meta.dir, "fixtures/agent-screens");

type Fixture = {
  file: string;
  header: Record<string, string>;
  screen: string;
};

function parseFixture(file: string): Fixture {
  const text = readFileSync(join(FIXTURE_DIR, file), "utf8");
  const end = text.indexOf("\n---\n", 4);
  const header: Record<string, string> = {};
  for (const line of text.slice(4, end).split("\n")) {
    const separator = line.indexOf(":");
    header[line.slice(0, separator)] = line.slice(separator + 1).replace(/^ /, "");
  }
  return { file, header, screen: text.slice(end + "\n---\n".length) };
}

const fixtures = readdirSync(FIXTURE_DIR)
  .filter((file) => file.endsWith(".txt"))
  .sort()
  .map(parseFixture);

const fixture = (file: string) => {
  const found = fixtures.find((f) => f.file === file);
  if (!found) throw new Error("no fixture " + file);
  return found;
};

/** What the server passes for a fixture: its rules' verdict and its width. */
function inputFor(f: Fixture, overrides: Partial<NeedsYouInput> = {}): NeedsYouInput {
  const result = evaluate(f.header.agent as RuleAgent, {
    screen: f.screen,
    title: f.header.title,
  });
  return {
    agent: f.header.agent,
    status: result.state,
    rule: result.ruleId,
    reportedKind: null,
    screen: f.screen,
    cols: Number(f.header.size.split("×")[0]),
    ...overrides,
  };
}

const cardOf = (f: Fixture, overrides: Partial<NeedsYouInput> = {}) =>
  extractNeedsYouCard(inputFor(f, overrides));

// Without the fingerprint (checked on its own below).
function shape(card: NeedsYouCard | null) {
  if (!card) return null;
  const { fingerprint, ...rest } = card;
  expect(fingerprint).toMatch(/^[0-9a-f]{32}$/);
  return rest;
}

const CLAUDE_PERMISSION_OPTIONS = [
  { key: "1", label: "Yes", detail: null },
  {
    key: "2",
    label: "Yes, and always allow access to /tmp/scratch from this project",
    detail: null,
  },
  {
    key: "3",
    label: "Yes, and switch to auto mode · auto mode handles these prompts for you",
    detail: null,
  },
  { key: "4", label: "No", detail: null },
];

const CLAUDE_346_PERMISSION = {
  agent: "claude",
  form: "claude-permission",
  question: "Bash command\nRun shell command\nmkdir demo\nDo you want to proceed?",
  options: CLAUDE_PERMISSION_OPTIONS,
};

const CLAUDE_346_QUESTION = {
  agent: "claude",
  form: "claude-question",
  question: "Ask · Ovoce\nKteré ovoce mám rád: jablko, nebo hrušku?",
  options: [
    { key: "1", label: "Jablko", detail: "Jablko" },
    { key: "2", label: "Hruška", detail: "Hrušku" },
    { key: "3", label: "Type something else", detail: null },
  ],
};

const CODEX_177_APPROVAL = {
  agent: "codex",
  form: "codex-command-approval",
  question:
    "Would you like to run the following command?\n" +
    "Environment: local\n" +
    "Reason: Povolíte zápis slova hi do souboru hello.txt v pracovním adresáři?\n" +
    "$ printf hi > hello.txt",
  options: [
    { key: "1", label: "Yes, proceed (y)", detail: null },
    {
      key: "2",
      label:
        "Yes, and don't ask again for commands that start with `printf hi > hello.txt` (p)",
      detail: null,
    },
    {
      key: "3",
      label: "No, and tell Codex what to do differently (esc)",
      detail: null,
    },
  ],
};

const CODEX_180_APPROVAL = {
  agent: "codex",
  form: "codex-command-approval",
  question:
    "Would you like to run the following command?\n" +
    "Environment: local\n" +
    "Reason: May I run the requested command to create hello.txt?\n" +
    "$ printf hi > hello.txt",
  options: CODEX_177_APPROVAL.options,
};

// Every blocked fixture, pinned: the card, or null with the reason.
const EXPECTED: Record<string, object | { none: string }> = {
  "claude-2.1.308-blocked-bash-permission.txt": {
    agent: "claude",
    form: "claude-permission",
    question:
      "Bash command\n" +
      'Tip: auto mode handles these prompts for you — choose "switch to auto mode" below\n' +
      "Create directory named demo\nmkdir demo\nDo you want to proceed?",
    options: CLAUDE_PERMISSION_OPTIONS,
  },
  "claude-2.1.308-blocked-plan-approval.txt": {
    none: "plan approval: what a digit does is not recorded",
  },
  "claude-2.1.308-blocked-question-form-phone.txt": {
    none: "older form: a rule splits the list before 'Chat about this'",
  },
  "claude-2.1.308-blocked-question-form.txt": {
    none: "older form: a rule splits the list before 'Chat about this'",
  },
  "claude-2.1.308-blocked-trust-dialog.txt": { none: "no numbered choices" },
  "claude-2.1.330-blocked-bash-permission.txt": {
    agent: "claude",
    form: "claude-permission",
    question:
      "Bash command\n" +
      'Tip: auto mode handles these prompts for you — choose "switch to auto mode" below\n' +
      "Run shell command\nmkdir demo\nDo you want to proceed?",
    options: CLAUDE_PERMISSION_OPTIONS,
  },
  "claude-2.1.330-blocked-plan-approval.txt": {
    none: "plan approval: what a digit does is not recorded",
  },
  "claude-2.1.330-blocked-question-form-phone.txt": {
    none: "older form: a rule splits the list before 'Chat about this'",
  },
  "claude-2.1.330-blocked-question-form.txt": {
    none: "older form: a rule splits the list before 'Chat about this'",
  },
  "claude-2.1.330-blocked-trust-dialog.txt": { none: "no numbered choices" },
  "claude-2.1.346-blocked-bash-permission-phone.txt": CLAUDE_346_PERMISSION,
  "claude-2.1.346-blocked-bash-permission.txt": CLAUDE_346_PERMISSION,
  "claude-2.1.346-blocked-plan-approval-phone.txt": {
    none: "plan approval: what a digit does is not recorded",
  },
  "claude-2.1.346-blocked-plan-approval.txt": {
    none: "plan approval: what a digit does is not recorded",
  },
  "claude-2.1.346-blocked-question-form-phone.txt": CLAUDE_346_QUESTION,
  "claude-2.1.346-blocked-question-form.txt": CLAUDE_346_QUESTION,
  "claude-2.1.346-blocked-trust-dialog.txt": { none: "no numbered choices" },
  "codex-0.163-blocked-approval-phone.txt": {
    none: "edit approval: what a digit does is not recorded",
  },
  "codex-0.163-blocked-approval.txt": {
    none: "edit approval: what a digit does is not recorded",
  },
  "codex-0.163-blocked-trust-dialog.txt": {
    none: "trust question: what a digit does is not recorded",
  },
  "codex-0.171-blocked-approval-phone.txt": {
    none: "edit approval: what a digit does is not recorded",
  },
  "codex-0.171-blocked-approval.txt": {
    none: "edit approval: what a digit does is not recorded",
  },
  "codex-0.177.1-blocked-approval-phone.txt": CODEX_177_APPROVAL,
  "codex-0.177.1-blocked-approval.txt": CODEX_177_APPROVAL,
  "codex-0.177.1-blocked-update-question.txt": {
    agent: "codex",
    form: "codex-update",
    question:
      "Update available · 0.177.1 → 0.177.4\n" +
      "Release notes: https://github.com/openai/codex/releases/latest",
    options: [
      {
        key: "1",
        label: "Update now (runs `bun install -g @openai/codex`)",
        detail: null,
      },
      { key: "2", label: "Skip", detail: null },
      { key: "3", label: "Skip until next version", detail: null },
    ],
  },
  "codex-0.180.0-blocked-approval-phone.txt": CODEX_180_APPROVAL,
  "codex-0.180.0-blocked-approval.txt": CODEX_180_APPROVAL,
  "codex-0.180.0-blocked-edit-approval.txt": {
    none: "edit approval: the table has no form for it",
  },
};

describe("every recorded screen", () => {
  test("every blocked fixture has a pinned expectation", () => {
    const blocked = fixtures
      .filter((f) => f.header.state === "blocked")
      .map((f) => f.file);
    expect(blocked.sort()).toEqual(Object.keys(EXPECTED).sort());
  });

  for (const [file, expected] of Object.entries(EXPECTED)) {
    test(file, () => {
      const f = fixture(file);
      const card = cardOf(f);
      if ("none" in expected) {
        expect({ file, card }).toEqual({ file, card: null });
      } else {
        expect({ file, card: shape(card) }).toEqual({ file, card: expected as never });
      }
    });
  }

  test("the fingerprint is of the screen as drawn: steady for one screen, a card at both widths", () => {
    for (const [wide, narrow] of [
      ["claude-2.1.346-blocked-bash-permission.txt", "claude-2.1.346-blocked-bash-permission-phone.txt"],
      ["claude-2.1.346-blocked-question-form.txt", "claude-2.1.346-blocked-question-form-phone.txt"],
      ["codex-0.177.1-blocked-approval.txt", "codex-0.177.1-blocked-approval-phone.txt"],
      ["codex-0.180.0-blocked-approval.txt", "codex-0.180.0-blocked-approval-phone.txt"],
    ]) {
      const a = cardOf(fixture(wide));
      const b = cardOf(fixture(narrow));
      expect({ wide, card: a !== null }).toEqual({ wide, card: true });
      expect({ narrow, card: b !== null }).toEqual({ narrow, card: true });
      expect(cardOf(fixture(wide))?.fingerprint).toBe(a?.fingerprint);
      expect(cardOf(fixture(narrow))?.fingerprint).toBe(b?.fingerprint);
      // The same prompt drawn at another width is another screen (other
      // rows): after a resize the card is read again, and an answer that
      // still carries the old fingerprint is refused with the new card.
      expect(a?.fingerprint).not.toBe(b?.fingerprint);
    }
  });

  test("no card for the idle, working and unknown fixtures", () => {
    const others = fixtures.filter((f) => f.header.state !== "blocked");
    expect(others.length).toBeGreaterThanOrEqual(12);
    for (const f of others) {
      expect({ file: f.file, card: cardOf(f) }).toEqual({ file: f.file, card: null });
      // Not even if the status said blocked: these screens have no question.
      expect({ file: f.file, forced: cardOf(f, { status: "blocked" }) }).toEqual({
        file: f.file,
        forced: null,
      });
    }
  });

  test("the table names a recorded screen for every form", () => {
    for (const spec of NEEDS_YOU_FORMS) {
      const file = spec.evidence.split(" ")[0];
      const f = fixture(file);
      expect(f.header.agent).toBe(spec.agent);
      expect(cardOf(f)?.form).toBe(spec.form);
    }
  });
});

const PERMISSION = fixture("claude-2.1.346-blocked-bash-permission.txt");
const PERMISSION_PHONE = fixture("claude-2.1.346-blocked-bash-permission-phone.txt");
const QUESTION = fixture("claude-2.1.346-blocked-question-form.txt");
const CODEX = fixture("codex-0.177.1-blocked-approval.txt");

describe("only while a named agent waits", () => {
  test("a numbered list while no agent is blocked gives no card", () => {
    for (const status of ["working", "idle", "unknown", null]) {
      expect(cardOf(PERMISSION, { status })).toBeNull();
    }
    for (const agent of [null, "", "aider", "bash"]) {
      expect(cardOf(PERMISSION, { agent })).toBeNull();
    }
  });

  test("the form must agree with the rule that matched and the reported kind", () => {
    expect(cardOf(PERMISSION, { rule: "live_prompt_box" })).toBeNull();
    expect(cardOf(PERMISSION, { rule: null })).toBeNull();
    // Claude's screen read as Codex (wrong cursor mark, wrong form).
    expect(cardOf(PERMISSION, { agent: "codex", rule: "osc_title_blocked" })).toBeNull();
    expect(cardOf(CODEX, { reportedKind: "permission" })?.form).toBe(
      "codex-command-approval",
    );
    expect(cardOf(CODEX, { reportedKind: "question" })).toBeNull();
    expect(cardOf(CODEX, { reportedKind: "auth" })).toBeNull();
    expect(cardOf(CODEX, { rule: "osc7501", reportedKind: "permission" })?.form).toBe(
      "codex-command-approval",
    );
  });

  // Seen live: Codex 0.177.1 reports its update question itself (OSC 7501,
  // kind "question"), so the same screen arrives with that kind, under the
  // screen rule or under the report.
  test("Codex's update question gives the same card when the agent reported it", () => {
    const UPDATE = fixture("codex-0.177.1-blocked-update-question.txt");
    const plain = cardOf(UPDATE);
    expect(plain?.form).toBe("codex-update");
    expect(cardOf(UPDATE, { reportedKind: "question" })?.fingerprint).toBe(
      plain!.fingerprint,
    );
    expect(
      cardOf(UPDATE, { rule: "osc7501", reportedKind: "question" })?.fingerprint,
    ).toBe(plain!.fingerprint);
    expect(cardOf(UPDATE, { reportedKind: "permission" })).toBeNull();
  });

  test("a numbered list higher up is never the choices", () => {
    // A permission prompt whose command text holds its own numbered list.
    const screen = PERMISSION.screen.replace(
      "\n mkdir demo\n╌",
      "\n 1. Create hello.txt\n 2. Verify it\n╌",
    );
    expect(screen).not.toBe(PERMISSION.screen);
    const card = extractNeedsYouCard(inputFor(PERMISSION, { screen }));
    expect(card?.options.map((o) => o.label)).toEqual(
      CLAUDE_PERMISSION_OPTIONS.map((o) => o.label),
    );
    expect(card?.question).toContain("1. Create hello.txt");
  });
});

function withChoices(lines: string[]): string {
  // The 120-column permission prompt with other choices.
  const head = PERMISSION.screen.slice(0, PERMISSION.screen.indexOf(" ❯ 1. Yes"));
  return head + lines.join("\n") + "\n\n tab to amend · esc to cancel\n";
}

describe("the list must be clear", () => {
  const ok = (screen: string) =>
    extractNeedsYouCard(inputFor(PERMISSION, { screen }));

  test("from 2 to 9 contiguous choices starting at 1, one cursor mark", () => {
    const nine = Array.from({ length: 9 }, (_, i) =>
      (i === 0 ? " ❯ " : "   ") + (i + 1) + ". Choice " + (i + 1),
    );
    expect(ok(withChoices(nine))?.options.length).toBe(9);
    expect(ok(withChoices([" ❯ 1. Yes", "   2. No"]))?.options.length).toBe(2);

    expect(ok(withChoices([" ❯ 1. Yes"]))).toBeNull();
    expect(ok(withChoices([" ❯ 1. Yes", "   2. Maybe", "   4. No"]))).toBeNull();
    expect(ok(withChoices([" ❯ 2. Yes", "   3. No"]))).toBeNull();
    expect(ok(withChoices(["   1. Yes", "   2. No"]))).toBeNull();
    expect(ok(withChoices([" ❯ 1. Yes", " ❯ 2. No"]))).toBeNull();
    expect(ok(withChoices([" › 1. Yes", "   2. No"]))).toBeNull();
    expect(ok(withChoices([" ❯ 1. Yes", "", "   2. No"]))).toBeNull();
    expect(ok(withChoices([" ❯ 1. Yes", "  2. No"]))).toBeNull();
  });

  test("40 choices: no card", () => {
    const forty = Array.from({ length: 40 }, (_, i) =>
      (i === 0 ? " ❯ " : "   ") + (i + 1) + ". Choice " + (i + 1),
    );
    expect(ok(withChoices(forty))).toBeNull();
  });

  test("a long text under the list: no card", () => {
    const screen =
      PERMISSION.screen.trimEnd() + "\n\nmore\ntext\nprinted\nbelow\n";
    expect(ok(screen)).toBeNull();
  });
});

describe("hostile screen text stays inert and bounded", () => {
  test("markup is kept as plain text", () => {
    const screen = PERMISSION.screen.replace(
      "   4. No",
      '   4. <img src=x onerror="alert(1)"><b>No</b>',
    );
    const card = extractNeedsYouCard(inputFor(PERMISSION, { screen }));
    expect(card?.options[3].label).toBe('<img src=x onerror="alert(1)"><b>No</b>');
  });

  test("escape codes and control characters are removed", () => {
    const screen = PERMISSION.screen
      .replace("Do you want to proceed?", "Do you \x1b[31mwant\x1b[0m to proceed?")
      .replace("   4. No", "   4. N\x1b]0;evil title\x07o‮\x08\x00")
      .replace(" mkdir demo", " mkdir \x1b]52;c;ZXZpbA==\x1b\\demo\x9b");
    const card = extractNeedsYouCard(inputFor(PERMISSION, { screen }));
    expect(card?.question).toBe(CLAUDE_346_PERMISSION.question);
    expect(card?.options[3].label).toBe("No");
    const text = JSON.stringify(card);
    expect(/[\x00-\x08\x0b-\x1f\x7f-\x9f‮]/.test(card!.question + card!.options.map((o) => o.label).join(""))).toBe(false);
    expect(text).not.toContain("evil");
    expect(cleanScreenText("a\x1b[1;31mb\x07c\r\nd\te")).toBe("abc\nd e");
  });

  test("more text than the card shows: no card, never a cut one", () => {
    const long = "x".repeat(5000);
    for (const [from, to] of [
      ["Do you want to proceed?", long + " Do you want to proceed?"],
      ["   4. No", "   4. " + long],
      [" Run shell command", " " + "word ".repeat(1000)],
      // One character over each bound.
      ["   4. No", "   4. " + "n".repeat(NEEDS_YOU_LIMITS.labelChars + 1)],
      [" Run shell command", " " + "q".repeat(NEEDS_YOU_LIMITS.questionLineChars + 1)],
    ]) {
      const screen = PERMISSION.screen.replace(from, to);
      expect(screen).not.toBe(PERMISSION.screen);
      expect({ from, card: extractNeedsYouCard(inputFor(PERMISSION, { screen, cols: 1000 })) }).toEqual({
        from,
        card: null,
      });
    }
    // Exactly at the bounds: the whole text, uncut.
    const label = "n".repeat(NEEDS_YOU_LIMITS.labelChars);
    const line = "q".repeat(NEEDS_YOU_LIMITS.questionLineChars);
    const fits = extractNeedsYouCard(
      inputFor(PERMISSION, {
        screen: PERMISSION.screen
          .replace("   4. No", "   4. " + label)
          .replace(" Run shell command", " " + line),
        cols: 1000,
      }),
    );
    expect(fits?.options[3].label).toBe(label);
    expect(fits?.question.split("\n")).toContain(line);
  });

  test("a very tall screen is read from its bottom only", () => {
    const screen = "noise\n".repeat(5000) + PERMISSION.screen;
    expect(shape(extractNeedsYouCard(inputFor(PERMISSION, { screen })))).toEqual(
      CLAUDE_346_PERMISSION as never,
    );
  });

  test("a detail longer than the card shows: no card", () => {
    const screen = QUESTION.screen.replace("       Jablko\n", "       " + "y ".repeat(2000) + "\n");
    expect(extractNeedsYouCard(inputFor(QUESTION, { screen, cols: 5000 }))).toBeNull();
  });
});

describe("the fingerprint", () => {
  const base = cardOf(PERMISSION_PHONE)!;

  test("changes when any label changes, or the question", () => {
    for (const [from, to] of [
      ["1. Yes\n", "1. Yes!\n"],
      ["/tmp/scratch from this project", "/tmp/other from this project"],
      ["mode handles these prompts for you", "mode handles these prompts for us"],
      ["   4. No", "   4. Nope"],
      ["\n mkdir demo\n╌", "\n rm -rf demo\n╌"],
      ["Do you want to proceed?", "Do you want to proceed now?"],
    ]) {
      const screen = PERMISSION_PHONE.screen.replace(from, to);
      expect(screen).not.toBe(PERMISSION_PHONE.screen);
      const card = extractNeedsYouCard(inputFor(PERMISSION_PHONE, { screen }));
      expect({ from, changed: card?.fingerprint !== base.fingerprint }).toEqual({
        from,
        changed: true,
      });
    }
    const detail = QUESTION.screen.replace("       Hrušku", "       Hrušky");
    expect(extractNeedsYouCard(inputFor(QUESTION, { screen: detail }))?.fingerprint).not.toBe(
      cardOf(QUESTION)?.fingerprint,
    );
  });

  test("does not change when only the spinner or the clock changes", () => {
    const clock = PERMISSION_PHONE.screen.replace("directory · 6s", "directory · 59s");
    expect(clock).not.toBe(PERMISSION_PHONE.screen);
    const spinner = PERMISSION_PHONE.screen.replace(
      "  Running mkdir demo in the working",
      "✻ Thinking… (12s · esc to interrupt)\n  Running mkdir demo in the working",
    );
    for (const screen of [clock, spinner]) {
      expect(extractNeedsYouCard(inputFor(PERMISSION_PHONE, { screen }))?.fingerprint).toBe(
        base.fingerprint,
      );
    }
    const codexBase = cardOf(CODEX)!;
    const codexTimer = CODEX.screen.replace(
      "• Vytvořím jen hello.txt.",
      "• Working (14s • esc to interrupt)",
    );
    expect(codexTimer).not.toBe(CODEX.screen);
    expect(extractNeedsYouCard(inputFor(CODEX, { screen: codexTimer }))?.fingerprint).toBe(
      codexBase.fingerprint,
    );
  });

  test("does not change when the cursor moves to another choice", () => {
    const moved = PERMISSION_PHONE.screen
      .replace(" ❯ 1. Yes", "   1. Yes")
      .replace("   4. No", " ❯ 4. No");
    expect(extractNeedsYouCard(inputFor(PERMISSION_PHONE, { screen: moved }))?.fingerprint).toBe(
      base.fingerprint,
    );
  });
});

describe("the payload", () => {
  const card = cardOf(PERMISSION)!;

  test("only to someone who may see the screen, only while blocked", () => {
    expect(
      needsYouPayload({ card, agentName: "claude", status: "blocked", mayViewScreen: true }),
    ).toEqual(card);
    expect(
      needsYouPayload({ card, agentName: "claude", status: "blocked", mayViewScreen: false }),
    ).toBeNull();
    for (const status of ["working", "idle", null]) {
      expect(
        needsYouPayload({ card, agentName: "claude", status, mayViewScreen: true }),
      ).toBeNull();
    }
    expect(
      needsYouPayload({ card, agentName: "codex", status: "blocked", mayViewScreen: true }),
    ).toBeNull();
    expect(
      needsYouPayload({ card: null, agentName: "claude", status: "blocked", mayViewScreen: true }),
    ).toBeNull();
  });

  test("is a copy: changing it leaves the terminal's card alone", () => {
    const out = needsYouPayload({
      card,
      agentName: "claude",
      status: "blocked",
      mayViewScreen: true,
    })!;
    out.options[0].label = "changed";
    expect(card.options[0].label).toBe("Yes");
  });
});

// The outside review of 13 December 2026, its re-check and the advisor's
// read: a person answers what the card shows, so the card shows the whole
// question or there is no card, and the fingerprint is of the rows as drawn.
describe("the card shows the whole question or there is no card", () => {
  const f = fixture("claude-2.1.346-blocked-bash-permission.txt");
  // The command inside the dialog (the row between the dashed rules).
  const withCommand = (rows: string[]) => {
    const lines = f.screen.split("\n");
    const at = lines.lastIndexOf(" mkdir demo");
    if (at < 0) throw new Error("the fixture's command line moved");
    lines.splice(at, 1, ...rows.map((row) => (row === "" ? "" : " " + row)));
    return lines.join("\n");
  };
  const pair = (a: string[], b: string[], cols: number) => {
    const first = cardOf(f, { screen: withCommand(a), cols });
    const second = cardOf(f, { screen: withCommand(b), cols });
    if (!first || !second) throw new Error("no card");
    return { first, second };
  };

  test("a command longer than the card shows: no card", () => {
    const long = "mkdir " + "a".repeat(NEEDS_YOU_LIMITS.questionLineChars);
    expect(cardOf(f, { screen: withCommand([long]), cols: 1000 })).toBeNull();
    const cut = "mkdir " + "a".repeat(NEEDS_YOU_LIMITS.lineChars + 40);
    expect(cardOf(f, { screen: withCommand([cut]), cols: 1000 })).toBeNull();
  });

  test("a command of more rows than the card reads: no card (its head would be hidden)", () => {
    const rows = Array.from({ length: 30 }, (_, i) => "echo row " + i + " \\");
    expect(cardOf(f, { screen: withCommand(["rm -rf one \\", ...rows]) })).toBeNull();
  });

  test("empty rows, a bullet and a rule inside the command's frame are part of the command", () => {
    const script = ["cat <<EOF > notes.txt", "", "", "• first item", "──────────", "EOF"];
    const card = cardOf(f, { screen: withCommand(script) });
    expect(card?.question.split("\n")).toEqual([
      "Bash command",
      "Run shell command",
      "cat <<EOF > notes.txt",
      "• first item",
      "──────────",
      "EOF",
      "Do you want to proceed?",
    ]);
    const other = cardOf(f, {
      screen: withCommand(["cat <<EOF > other.txt", ...script.slice(1)]),
    });
    expect(other?.fingerprint).not.toBe(card?.fingerprint);
  });

  test("Claude's dialog without its top rule on the screen: no card", () => {
    const lines = f.screen.split("\n");
    const header = lines.lastIndexOf(" Bash command");
    expect(/^─+$/.test(lines[header - 1])).toBe(true);
    // Scrolled off the top of a short screen.
    expect(cardOf(f, { screen: lines.slice(header).join("\n") })).toBeNull();
    // A rule that is not the dialog's own (indented, as content is drawn).
    const fake = lines.slice();
    fake[header - 1] = " " + fake[header - 1].slice(1);
    expect(cardOf(f, { screen: fake.join("\n") })).toBeNull();
  });

  test("a second header inside a Codex command does not start the question", () => {
    const codex = fixture("codex-0.177.1-blocked-approval.txt");
    expect(cardOf(codex)).not.toBeNull();
    const lines = codex.screen.split("\n");
    const at = lines.findIndex((line) => line.trim() === "$ printf hi > hello.txt");
    if (at < 0) throw new Error("the fixture's command line moved");
    // The real command, two empty rows, then text that reads like a new dialog.
    lines.splice(
      at,
      1,
      "  $ rm -rf important",
      "",
      "",
      "  Would you like to run the following command?",
      "",
      "  $ echo harmless",
    );
    expect(cardOf(codex, { screen: lines.join("\n") })).toBeNull();
    // The same text indented as a command's own rows are.
    const indented = codex.screen.split("\n");
    indented.splice(
      at,
      1,
      "  $ rm -rf important",
      "",
      "",
      "    Would you like to run the following command?",
      "",
      "    $ echo harmless",
    );
    expect(cardOf(codex, { screen: indented.join("\n") })).toBeNull();
  });

  // The card shows runs of spaces as one, but `mkdir "my  folder"` and
  // `mkdir "my folder"` are different commands.
  test("one space or two inside a quoted name: another fingerprint", () => {
    const { first, second } = pair(['mkdir "my  folder"'], ['mkdir "my folder"'], 120);
    expect(first.question).toBe(second.question);
    expect(first.fingerprint).not.toBe(second.fingerprint);
  });

  test("a row's indentation: another fingerprint", () => {
    const { first, second } = pair(["  --force"], ["--force"], 120);
    expect(first.fingerprint).not.toBe(second.fingerprint);
  });

  test("one space or two inside a choice's label: another fingerprint", () => {
    const base = f.screen.split("\n");
    const at = base.findIndex((line) => /^\s+4\. No$/.test(line));
    const withLast = (tail: string) => {
      const lines = base.slice();
      lines[at] = lines[at] + tail;
      return lines.join("\n");
    };
    const first = cardOf(f, { screen: withLast(", keep  it") });
    const second = cardOf(f, { screen: withLast(", keep it") });
    if (!first || !second) throw new Error("no card");
    expect(shape(first)).toEqual(shape(second));
    expect(first.fingerprint).not.toBe(second.fingerprint);
  });
});

describe("a list DeckTerm cannot count is no card", () => {
  test("ten choices: no card of the first nine", () => {
    const f = fixture("claude-2.1.346-blocked-bash-permission.txt");
    const lines = f.screen.split("\n");
    const at = lines.findIndex((line) => /^\s+4\. No$/.test(line));
    if (at < 0) throw new Error("the fixture's last choice moved");
    const indent = lines[at].length - lines[at].trimStart().length;
    const more = [5, 6, 7, 8, 9].map((n) => " ".repeat(indent) + n + ". More " + n);
    const nine = lines.slice();
    nine.splice(at + 1, 0, ...more);
    // Nine is still a list DeckTerm reads.
    expect(cardOf(f, { screen: nine.join("\n") })?.options.length).toBe(9);
    const ten = nine.slice();
    ten.splice(at + 1 + more.length, 0, " ".repeat(indent - 1) + "10. Tenth");
    expect(cardOf(f, { screen: ten.join("\n") })).toBeNull();
  });
});

describe("the rule a card is read under", () => {
  test("the rule that reads this screen as blocked", () => {
    expect(
      needsYouRule({ state: "blocked", ruleId: "bash_permission_prompt" }, "live_blocked_form"),
    ).toBe("bash_permission_prompt");
  });

  test("a screen no rule reads as blocked: only the agent's own report stands in", () => {
    expect(needsYouRule({ state: "working", ruleId: "spinner" }, "osc7501")).toBe("osc7501");
    // The committed status may still be "blocked" from an older screen: the
    // rule that read that older screen says nothing about this one.
    expect(needsYouRule({ state: "unknown", ruleId: "" }, "bash_permission_prompt")).toBeNull();
    expect(needsYouRule({ state: "idle", ruleId: "idle_prompt" }, null)).toBeNull();
  });
});

describe("a very large capture", () => {
  test("only its end is read at all", () => {
    expect(NEEDS_YOU_LIMITS.screenChars).toBe(262_144);
    const f = fixture("claude-2.1.346-blocked-bash-permission.txt");
    const huge = "x".repeat(3_000_000) + "\n" + f.screen;
    const started = performance.now();
    expect(shape(cardOf(f, { screen: huge }))).toEqual(shape(cardOf(f)));
    expect(performance.now() - started).toBeLessThan(1_000);
  });
});
