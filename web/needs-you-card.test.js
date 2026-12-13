import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import {
  LIMITS,
  buildNeedsYouAnswerBody,
  keepAnsweredFingerprint,
  needsYouChoiceAriaLabel,
  needsYouChoiceText,
  needsYouTitle,
  needsYouToggleText,
  normalizeNeedsYouCard,
  planNeedsYouFold,
  planNeedsYouAnswerResult,
  renderNeedsYouCard,
  shouldShowNeedsYouCard,
} from "./needs-you-card.js";
import { shouldShowQuickReplies } from "./quick-replies.js";
import { refusalText } from "./access-denied.js";
import { evaluate } from "../backend/agent-screen-rules";
import { extractNeedsYouCard } from "../backend/needs-you-card";

// The page side of the "needs you" card (design
// docs/plans/2026-12-12-needs-you-card-design.md, section 6).

function serverCard(file, cols) {
  const text = readFileSync(
    join(import.meta.dir, "../backend/fixtures/agent-screens", file),
    "utf8",
  );
  const screen = text.slice(text.indexOf("\n---\n", 4) + 5);
  const agent = file.startsWith("codex") ? "codex" : "claude";
  const title = /^title: (.*)$/m.exec(text)?.[1] ?? "";
  const result = evaluate(agent, { screen, title });
  return extractNeedsYouCard({
    agent,
    status: result.state,
    rule: result.ruleId,
    screen,
    cols,
  });
}

const PERMISSION = serverCard("claude-2.1.346-blocked-bash-permission-phone.txt", 44);
const UPDATE = serverCard("codex-0.177.1-blocked-update-question.txt", 120);
const FP = "0123456789abcdef0123456789abcdef";

const card = (overrides = {}) => ({
  agent: "claude",
  form: "claude-permission",
  question: "Do you want to proceed?",
  options: [
    { key: "1", label: "Yes", detail: null },
    { key: "2", label: "No", detail: null },
  ],
  fingerprint: FP,
  ...overrides,
});

describe("the card from the server is checked again", () => {
  test("the server's cards pass unchanged", () => {
    for (const raw of [PERMISSION, UPDATE]) {
      const out = normalizeNeedsYouCard(raw);
      expect(out).toEqual({
        agent: raw.agent,
        form: raw.form,
        question: raw.question,
        options: raw.options,
        fingerprint: raw.fingerprint,
      });
    }
    expect(normalizeNeedsYouCard(PERMISSION).options.map(needsYouChoiceText)).toEqual([
      "1 Yes",
      "2 Yes, and always allow access to /tmp/scratch from this project",
      "3 Yes, and switch to auto mode · auto mode handles these prompts for you",
      "4 No",
    ]);
  });

  test("anything not shaped like a card gives none", () => {
    for (const raw of [
      null,
      undefined,
      "card",
      [],
      card({ fingerprint: "abc" }),
      card({ fingerprint: FP.toUpperCase() }),
      card({ options: [{ key: "1", label: "Yes" }] }),
      card({
        options: Array.from({ length: 10 }, (_, i) => ({ key: String(i + 1), label: "x" })),
      }),
      card({ options: [{ key: "1", label: "Yes" }, { key: "3", label: "No" }] }),
      card({ options: [{ key: "2", label: "Yes" }, { key: "1", label: "No" }] }),
      card({ options: [{ key: "1", label: "" }, { key: "2", label: "No" }] }),
      card({ options: [{ key: "1", label: 5 }, { key: "2", label: "No" }] }),
      card({ options: [{ key: "1", label: "Yes" }, null] }),
      card({ question: "" }),
      card({ question: 42 }),
    ]) {
      expect(normalizeNeedsYouCard(raw)).toBeNull();
    }
  });

  test("hostile text is inert; text over a bound gives no card, never a cut one", () => {
    const out = normalizeNeedsYouCard(
      card({
        question: "a\x1b[31m\u202eb\nc\nd",
        options: [
          { key: "1", label: '<img src=x onerror="alert(1)">', detail: "x".repeat(LIMITS.detailChars) },
          { key: "2", label: "N\x00o\x07" + "o".repeat(LIMITS.labelChars - 2), detail: null },
        ],
      }),
    );
    expect(out.options[0].label).toBe('<img src=x onerror="alert(1)">');
    expect(Array.from(out.options[0].detail).length).toBe(LIMITS.detailChars);
    expect(Array.from(out.options[1].label).length).toBe(LIMITS.labelChars);
    expect(out.options[1].label.startsWith("Nooo")).toBe(true);
    expect(out.question.split("\n").length).toBe(3);
    expect(/[\x00-\x09\x0b-\x1f\x7f-\x9f\u202e]/.test(out.question)).toBe(false);

    // A person answers what the card shows: one character over a bound and
    // there is no card (the chips stay), not a card with the end cut off.
    const yesNo = [
      { key: "1", label: "Yes", detail: null },
      { key: "2", label: "No", detail: null },
    ];
    for (const over of [
      card({ question: Array.from({ length: LIMITS.questionLines + 1 }, (_, i) => "line " + i).join("\n") }),
      card({ question: "q".repeat(LIMITS.questionLineChars + 1) }),
      card({
        question: Array.from({ length: LIMITS.questionLines }, () => "w".repeat(LIMITS.questionLineChars)).join("\n"),
      }),
      card({ options: [{ key: "1", label: "l".repeat(LIMITS.labelChars + 1), detail: null }, yesNo[1]] }),
      card({ options: [{ key: "1", label: "Yes", detail: "d".repeat(LIMITS.detailChars + 1) }, yesNo[1]] }),
      card({ options: [{ key: "1", label: "Yes\nand more", detail: null }, yesNo[1]] }),
    ]) {
      expect(normalizeNeedsYouCard(over)).toBeNull();
    }
    expect(
      normalizeNeedsYouCard(
        card({
          question: Array.from({ length: LIMITS.questionLines }, (_, i) => "line " + i).join("\n"),
          options: yesNo,
        }),
      )?.question.split("\n").length,
    ).toBe(LIMITS.questionLines);
  });
});

describe("when the card shows", () => {
  test("where the chips show, while blocked, not again once answered", () => {
    const c = normalizeNeedsYouCard(card());
    expect(shouldShowNeedsYouCard({ chipsVisible: true, agentStatus: "blocked", card: c })).toBe(true);
    expect(shouldShowNeedsYouCard({ chipsVisible: false, agentStatus: "blocked", card: c })).toBe(false);
    for (const agentStatus of ["working", "idle", null]) {
      expect(shouldShowNeedsYouCard({ chipsVisible: true, agentStatus, card: c })).toBe(false);
    }
    expect(shouldShowNeedsYouCard({ chipsVisible: true, agentStatus: "blocked", card: null })).toBe(false);
    expect(
      shouldShowNeedsYouCard({
        chipsVisible: true,
        agentStatus: "blocked",
        card: c,
        answeredFingerprint: FP,
      }),
    ).toBe(false);
    expect(
      shouldShowNeedsYouCard({
        chipsVisible: true,
        agentStatus: "blocked",
        card: c,
        answeredFingerprint: "f".repeat(32),
      }),
    ).toBe(true);
  });

  test("quick-replies.js still decides where: desktop shows neither", () => {
    const chipsVisible = shouldShowQuickReplies({
      touchLayout: false,
      agentName: "claude",
      agentStatus: "blocked",
    });
    expect(chipsVisible).toBe(false);
    expect(
      shouldShowNeedsYouCard({
        chipsVisible,
        agentStatus: "blocked",
        card: normalizeNeedsYouCard(card()),
      }),
    ).toBe(false);
  });

  test("the answered mark is cleared once the agent stops waiting", () => {
    expect(keepAnsweredFingerprint(FP, "blocked")).toBe(FP);
    expect(keepAnsweredFingerprint(FP, "working")).toBeNull();
    expect(keepAnsweredFingerprint(FP, null)).toBeNull();
    expect(keepAnsweredFingerprint(undefined, "blocked")).toBeNull();
  });
});

describe("the answer", () => {
  const c = normalizeNeedsYouCard(card());

  test("one of the card's choices or Cancel, with the fingerprint; never Enter", () => {
    expect(buildNeedsYouAnswerBody(c, "2")).toEqual({ choice: "2", fingerprint: FP });
    expect(buildNeedsYouAnswerBody(c, "cancel")).toEqual({ choice: "cancel", fingerprint: FP });
    expect(buildNeedsYouAnswerBody(c, "3")).toBeNull();
    expect(buildNeedsYouAnswerBody(c, "enter")).toBeNull();
    expect(buildNeedsYouAnswerBody(null, "1")).toBeNull();
  });

  test("sent, or refused with one sentence and the card now on screen", () => {
    const describe = (payload, status) => refusalText(payload, { status });
    expect(
      planNeedsYouAnswerResult({ status: 200, payload: { ok: true, choice: "1" }, describe }),
    ).toEqual({ kind: "sent" });

    const changed = planNeedsYouAnswerResult({
      status: 409,
      payload: { reason: "question_changed", needsYou: UPDATE },
      describe,
    });
    expect(changed.kind).toBe("refused");
    expect(changed.message).toBe(
      "The agent's question changed before your answer arrived, so nothing was sent. Read the new question, then choose again.",
    );
    expect(changed.card.fingerprint).toBe(UPDATE.fingerprint);

    const gone = planNeedsYouAnswerResult({
      status: 409,
      payload: { reason: "question_gone", needsYou: null },
      describe,
    });
    expect(gone.message).toBe(
      "The agent is no longer waiting for this answer, so nothing was sent.",
    );
    expect(gone.card).toBeNull();

    const limited = planNeedsYouAnswerResult({
      status: 429,
      payload: { error: "Too many answers", message: "Wait a moment, then try again." },
      describe,
    });
    expect(limited.kind).toBe("refused");
    expect("card" in limited).toBe(false);
    expect(limited.message.length).toBeGreaterThan(0);

    expect(planNeedsYouAnswerResult({ status: 0, payload: null }).message).toBe(
      "The answer was not sent. Try again.",
    );
  });
});

function fakeDocument() {
  const make = (tag) => ({
    tagName: tag.toUpperCase(),
    className: "",
    attributes: {},
    children: [],
    text: "",
    set textContent(value) {
      this.text = String(value);
      this.children = [];
    },
    get textContent() {
      return this.text + this.children.map((c) => c.textContent).join("");
    },
    set innerHTML(_value) {
      throw new Error("the card must never set innerHTML");
    },
    setAttribute(name, value) {
      this.attributes[name] = String(value);
    },
    appendChild(child) {
      this.children.push(child);
      return child;
    },
    replaceChildren(...children) {
      this.children = children;
    },
  });
  return { createElement: make };
}

function walk(node, out = []) {
  out.push(node);
  for (const child of node.children) walk(child, out);
  return out;
}

describe("drawing the card", () => {
  test("text only, one button per choice, Cancel, nothing preselected", () => {
    const doc = fakeDocument();
    const root = doc.createElement("div");
    const hostile = normalizeNeedsYouCard(
      card({
        question: "<script>alert(1)</script>",
        options: [
          { key: "1", label: "<b>Yes</b>", detail: "<i>detail</i>" },
          { key: "2", label: "No", detail: null },
        ],
      }),
    );
    renderNeedsYouCard(doc, root, hostile);
    const nodes = walk(root);
    const buttons = nodes.filter(
      (n) => n.tagName === "BUTTON" && n.attributes["data-choice"] !== undefined,
    );
    expect(buttons.map((b) => b.attributes["data-choice"])).toEqual(["1", "2", "cancel"]);
    expect(buttons.map((b) => b.textContent)).toEqual(["1<b>Yes</b><i>detail</i>", "2No", "Cancel"]);
    expect(buttons.every((b) => b.attributes.type === "button")).toBe(true);
    expect(buttons[0].attributes["aria-label"]).toBe("Answer 1: <b>Yes</b>");
    for (const b of buttons) {
      for (const name of ["autofocus", "aria-pressed", "aria-current", "aria-selected"]) {
        expect(b.attributes[name]).toBeUndefined();
      }
    }
    expect(new Set(buttons.slice(0, 2).map((b) => b.className))).toEqual(
      new Set(["needs-you-choice"]),
    );
    expect(nodes.some((n) => n.textContent === "<script>alert(1)</script>")).toBe(true);
    expect(nodes.filter((n) => n.tagName === "SCRIPT")).toEqual([]);
    expect(root.textContent).not.toContain("Enter");
  });

  // The card covers the bottom rows of the terminal, so its head folds it
  // to one line and back.
  test("the head folds the card: Hide, then Show with nothing else in it", () => {
    const doc = fakeDocument();
    const root = doc.createElement("div");
    const shown = normalizeNeedsYouCard(card());
    renderNeedsYouCard(doc, root, shown);
    let heads = walk(root).filter((n) => n.attributes["data-toggle"] === "collapse");
    expect(heads.length).toBe(1);
    expect(heads[0].tagName).toBe("BUTTON");
    expect(heads[0].attributes.type).toBe("button");
    expect(heads[0].attributes["aria-expanded"]).toBe("true");
    expect(heads[0].textContent).toBe("Claude asks" + "Hide");
    expect(heads[0].attributes["aria-label"]).toBe("Claude asks. Hide the question");
    expect(root.attributes["data-collapsed"]).toBe("false");

    renderNeedsYouCard(doc, root, shown, { collapsed: true });
    const nodes = walk(root);
    heads = nodes.filter((n) => n.attributes["data-toggle"] === "collapse");
    expect(heads.length).toBe(1);
    expect(heads[0].attributes["aria-expanded"]).toBe("false");
    expect(heads[0].textContent).toBe("Claude asks" + "Show");
    expect(heads[0].attributes["aria-label"]).toBe("Claude asks. Show the question");
    expect(root.attributes["data-collapsed"]).toBe("true");
    // Folded: no question and no choice is left to tap or to read out.
    expect(nodes.filter((n) => n.attributes["data-choice"] !== undefined)).toEqual([]);
    expect(root.textContent).toBe("Claude asks" + "Show");
    expect(needsYouToggleText(false)).toBe("Hide");
    expect(needsYouToggleText(true)).toBe("Show");
  });

  // With the on-screen keyboard up the card covered the whole terminal and
  // its last answers were out of sight (phone walk, finding 6). So while the
  // keyboard is open it shows folded to its head.
  describe("folded or not", () => {
    const Q = "t1:" + "a".repeat(32);
    const NEW = "t1:" + "b".repeat(32);
    // Steps through the page's calls; each returns whether the card is folded.
    function run(steps) {
      let state = null;
      return steps.map((step) => {
        const out = planNeedsYouFold(state, step);
        state = out.state;
        return out.collapsed;
      });
    }

    test("keyboard closed: unfolded, and the person's tap folds and unfolds it", () => {
      expect(
        run([
          { question: Q, keyboardOpen: false },
          { question: Q, keyboardOpen: false, tap: true },
          { question: Q, keyboardOpen: false },
          { question: Q, keyboardOpen: false, tap: true },
        ]),
      ).toEqual([false, true, true, false]);
    });

    test("keyboard open: folded to the head", () => {
      expect(
        run([
          { question: Q, keyboardOpen: false },
          { question: Q, keyboardOpen: true },
          { question: Q, keyboardOpen: true },
        ]),
      ).toEqual([false, true, true]);
      expect(run([{ question: Q, keyboardOpen: true }])).toEqual([true]);
    });

    test("a tap while the keyboard is open unfolds it, and that holds while it stays open", () => {
      expect(
        run([
          { question: Q, keyboardOpen: true },
          { question: Q, keyboardOpen: true, tap: true },
          { question: Q, keyboardOpen: true },
          { question: Q, keyboardOpen: true },
          { question: Q, keyboardOpen: true, tap: true },
          { question: Q, keyboardOpen: true },
        ]),
      ).toEqual([true, false, false, false, true, true]);
    });

    test("the keyboard closing: the card is as the person left it before it opened", () => {
      // Unfolded before: unfolded after, whatever was tapped meanwhile.
      expect(
        run([
          { question: Q, keyboardOpen: false },
          { question: Q, keyboardOpen: true },
          { question: Q, keyboardOpen: false },
        ]),
      ).toEqual([false, true, false]);
      expect(
        run([
          { question: Q, keyboardOpen: false },
          { question: Q, keyboardOpen: true },
          { question: Q, keyboardOpen: true, tap: true },
          { question: Q, keyboardOpen: true, tap: true },
          { question: Q, keyboardOpen: false },
        ]),
      ).toEqual([false, true, false, true, false]);
      // Folded before: folded after, also when it was unfolded meanwhile.
      expect(
        run([
          { question: Q, keyboardOpen: false, tap: true },
          { question: Q, keyboardOpen: true },
          { question: Q, keyboardOpen: true, tap: true },
          { question: Q, keyboardOpen: false },
        ]),
      ).toEqual([true, true, false, true]);
    });

    test("the next keyboard starts folded again", () => {
      expect(
        run([
          { question: Q, keyboardOpen: true },
          { question: Q, keyboardOpen: true, tap: true },
          { question: Q, keyboardOpen: false },
          { question: Q, keyboardOpen: true },
        ]),
      ).toEqual([true, false, false, true]);
    });

    test("a new question while the keyboard is open shows folded, and unfolded once it closes", () => {
      expect(
        run([
          { question: Q, keyboardOpen: false, tap: true },
          { question: Q, keyboardOpen: true },
          { question: Q, keyboardOpen: true, tap: true },
          { question: NEW, keyboardOpen: true },
          { question: NEW, keyboardOpen: false },
        ]),
      ).toEqual([true, true, false, true, false]);
    });

    test("no question: nothing to fold, and a tap changes nothing", () => {
      expect(
        run([
          { question: "", keyboardOpen: false, tap: true },
          { question: "", keyboardOpen: true, tap: true },
          { question: Q, keyboardOpen: false },
        ]),
      ).toEqual([false, false, false]);
      expect(planNeedsYouFold(undefined).collapsed).toBe(false);
    });
  });

  test("the title names the agent", () => {
    expect(needsYouTitle({ agent: "claude" })).toBe("Claude asks");
    expect(needsYouTitle({ agent: "codex" })).toBe("Codex asks");
    expect(needsYouTitle({ agent: null })).toBe("The agent asks");
    expect(needsYouChoiceAriaLabel({ key: "2", label: "Skip" })).toBe("Answer 2: Skip");
  });
});

// The server reads the question from the terminal's visible screen. A card
// that took room from the terminal made the screen so short (8 rows on a
// phone) that the question no longer fitted, and every answer was refused
// as "gone". So the card floats over the bottom of the terminal instead.
describe("the card floats over the terminal and never changes its size", () => {
  const html = readFileSync(join(import.meta.dir, "index.html"), "utf8");
  const css = readFileSync(join(import.meta.dir, "styles.css"), "utf8").replace(
    /\/\*[\s\S]*?\*\//g,
    "",
  );
  const rule = (selector) => {
    const at = css.indexOf("\n" + selector + " {");
    return at < 0 ? "" : css.slice(at, css.indexOf("}", at));
  };

  test("it sits in an anchor of no height above the keys bar, not inside it", () => {
    const anchor = html.indexOf('class="needs-you-anchor"');
    const cardAt = html.indexOf('id="needs-you-card"');
    const keys = html.indexOf('id="extra-keys"');
    expect(anchor).toBeGreaterThan(0);
    expect(cardAt).toBeGreaterThan(anchor);
    expect(keys).toBeGreaterThan(cardAt);
    expect(rule(".needs-you-anchor")).toMatch(/position:\s*relative;/);
    expect(rule(".needs-you-anchor")).toMatch(/height:\s*0;/);
    expect(rule(".needs-you-card")).toMatch(/position:\s*absolute;/);
    expect(rule(".needs-you-card")).toMatch(/bottom:/);
  });

  test("it goes away with the keys bar, where the chips are", () => {
    expect(css).toContain(".needs-you-anchor:has(+ #extra-keys.hidden)");
  });

  // app.js applies the fold; a tap on the head keeps the terminal's focus,
  // or the tap that unfolds the card would close the on-screen keyboard.
  test("app.js folds it while the keyboard is open, and the head keeps the keyboard up", () => {
    const app = readFileSync(join(import.meta.dir, "app.js"), "utf8");
    expect(app.match(/helpers\.planNeedsYouFold\(/g)?.length).toBe(2);
    expect(app).toMatch(
      /addEventListener\("mousedown", \(e\) => \{\s*if \(e\.target\?\.closest\?\.\("button\[data-toggle\]"\)\) e\.preventDefault\(\);/,
    );
  });
});
