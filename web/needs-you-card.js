// The "needs you" card on phones and tablets: when an agent (Claude Code,
// Codex) waits for an answer, the card shows its question and one button per
// labelled choice ("1 Yes"), above the answer chips (quick-replies.js). Design:
// docs/plans/2026-12-12-needs-you-card-design.md.
//
// The server reads the card from the agent's screen and sends it with the
// terminal list (GET /api/terminals, field needsYou). That text is untrusted:
// this module checks its shape and bounds again, and the card is drawn with
// textContent only. Nothing is sent without a tap. A tap posts the choice
// with the card's fingerprint; the server re-reads the screen and types the
// digit only if the question is still the same (409 otherwise).
//
// No choice is preselected and Enter is never offered: the agent's own
// default (Codex's "Update now", for example) must not look like the safe one.
//
// Pure decisions are unit-tested in needs-you-card.test.js; app.js reads them
// via window.NeedsYouCard (loaded as a <script> before app.js).

(function () {
  // What a card holds; the same bounds as the server's (backend/needs-you-card.ts).
  // Text over a bound gives no card: a person answers what the card shows,
  // so the card is never a cut version of what the agent asks.
  const LIMITS = Object.freeze({
    questionChars: 1200,
    questionLines: 12,
    questionLineChars: 300,
    labelChars: 200,
    detailChars: 300,
    minOptions: 2,
    maxOptions: 9,
  });

  // Control characters and the invisible marks that can reorder or hide text.
  const CONTROL =
    /[\x00-\x09\x0b-\x1f\x7f-\x9f\u061c\u200b-\u200f\u202a-\u202e\u2060-\u2069\ufeff]/g;

  const AGENT_NAMES = Object.freeze({ claude: "Claude", codex: "Codex" });

  /**
   * The text cleaned (control characters out, spaces folded), or null when
   * it is not a string or is longer than the card holds.
   */
  function wholeText(value, max, { lines = 1, lineChars = max } = {}) {
    if (typeof value !== "string") return null;
    const parts = value
      .replace(/\r\n?/g, "\n")
      .split("\n")
      .map((line) => line.replace(CONTROL, "").replace(/\s+/g, " ").trim())
      .filter(Boolean);
    if (parts.length > lines) return null;
    if (parts.some((line) => Array.from(line).length > lineChars)) return null;
    const text = parts.join("\n");
    return Array.from(text).length > max ? null : text;
  }

  /**
   * The card from a terminal row, checked again: plain strings within the
   * bounds, choices "1".."n" in order (2 to 9), a 32-character hex
   * fingerprint. Anything else: null (the chips stay).
   */
  function normalizeNeedsYouCard(raw) {
    if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
    if (typeof raw.fingerprint !== "string" || !/^[0-9a-f]{32}$/.test(raw.fingerprint)) {
      return null;
    }
    if (!Array.isArray(raw.options)) return null;
    const count = raw.options.length;
    if (count < LIMITS.minOptions || count > LIMITS.maxOptions) return null;
    const options = [];
    for (let i = 0; i < count; i++) {
      const option = raw.options[i];
      if (!option || typeof option !== "object") return null;
      if (option.key !== String(i + 1)) return null;
      const label = wholeText(option.label, LIMITS.labelChars);
      if (!label) return null;
      const detail =
        option.detail == null ? "" : wholeText(option.detail, LIMITS.detailChars);
      if (detail === null) return null;
      options.push(Object.freeze({ key: option.key, label, detail: detail || null }));
    }
    const question = wholeText(raw.question, LIMITS.questionChars, {
      lines: LIMITS.questionLines,
      lineChars: LIMITS.questionLineChars,
    });
    if (!question) return null;
    return Object.freeze({
      agent: Object.hasOwn(AGENT_NAMES, raw.agent) ? raw.agent : null,
      form: typeof raw.form === "string" ? raw.form : null,
      question,
      options: Object.freeze(options),
      fingerprint: raw.fingerprint,
    });
  }

  /**
   * The card shows where the chips show (quick-replies.js decides: touch
   * layouts, an agent running), only while the agent's status is blocked, and
   * not again for a question this page already answered.
   */
  function shouldShowNeedsYouCard({
    chipsVisible = false,
    agentStatus = null,
    card = null,
    answeredFingerprint = null,
  } = {}) {
    if (!chipsVisible || agentStatus !== "blocked" || !card) return false;
    return card.fingerprint !== answeredFingerprint;
  }

  /** The answered mark lasts while the agent still waits; then it is cleared. */
  function keepAnsweredFingerprint(answeredFingerprint, agentStatus) {
    return agentStatus === "blocked" ? answeredFingerprint ?? null : null;
  }

  function needsYouTitle(card) {
    const name = AGENT_NAMES[card?.agent] || "The agent";
    return name + " asks";
  }

  /**
   * The head's switch. The card floats over the bottom rows of the terminal
   * (it must not take rows from it: the server reads the question there), so
   * the head folds it to one line when the person wants to see underneath.
   */
  function needsYouToggleText(collapsed) {
    return collapsed ? "Show" : "Hide";
  }

  /**
   * Whether the card shows folded to its head, and what the page keeps for the
   * next call. `question` names the question on show ("" for none),
   * `keyboardOpen` is the on-screen keyboard (mobile-layout.js decides), and
   * `tap` is a tap on the head.
   *
   * With the keyboard closed the card is as the person left it: unfolded,
   * unless they folded this question. While the keyboard is open the card
   * shows folded, so the terminal they type into stays in view; a tap on the
   * head unfolds it for as long as this keyboard stays open. A tap made while
   * the keyboard is open never changes how the card is once it closes.
   */
  function planNeedsYouFold(state, { question = "", keyboardOpen = false, tap = false } = {}) {
    const open = Boolean(keyboardOpen);
    // The question the person folded while the keyboard was closed.
    let folded = typeof state?.folded === "string" ? state.folded : "";
    // The question the person unfolded while this keyboard is open; it ends
    // when the keyboard closes (or a new one opens).
    let keyboardUnfolded =
      open && state?.keyboardOpen === true && typeof state.keyboardUnfolded === "string"
        ? state.keyboardUnfolded
        : "";
    if (tap && question) {
      if (open) keyboardUnfolded = keyboardUnfolded === question ? "" : question;
      else folded = folded === question ? "" : question;
    }
    const collapsed = Boolean(question) && (open ? keyboardUnfolded !== question : folded === question);
    return { collapsed, state: { folded, keyboardUnfolded, keyboardOpen: open } };
  }

  /** "1 Yes": the digit the agent expects, then its label. */
  function needsYouChoiceText(option) {
    return option.key + " " + option.label;
  }

  function needsYouChoiceAriaLabel(option) {
    return "Answer " + option.key + ": " + option.label;
  }

  /** The POST body for a tap, or null for a choice the card does not have. */
  function buildNeedsYouAnswerBody(card, choice) {
    if (!card) return null;
    if (choice !== "cancel" && !card.options.some((o) => o.key === choice)) {
      return null;
    }
    return { choice, fingerprint: card.fingerprint };
  }

  /**
   * What the page does with the answer: "sent" hides the card for this
   * question; "refused" shows the server's reason in one sentence
   * (access-denied.js, passed in as `describe`) and, when the server sent the
   * card now on screen (or null: no question), redraws with it.
   */
  function planNeedsYouAnswerResult({ status, payload, describe } = {}) {
    if (status === 200 && payload?.ok === true) return { kind: "sent" };
    const message =
      (typeof describe === "function" ? describe(payload ?? {}, status) : "") ||
      "The answer was not sent. Try again.";
    const result = { kind: "refused", message };
    if (payload && typeof payload === "object" && "needsYou" in payload) {
      result.card = normalizeNeedsYouCard(payload.needsYou);
    }
    return result;
  }

  /**
   * Draws the card into `root` (browser-only, but needs only createElement,
   * textContent and attributes, so tests pass a small fake document). Every
   * piece of agent text is set with textContent.
   */
  function renderNeedsYouCard(doc, root, card, { collapsed = false } = {}) {
    const el = (tag, className, text) => {
      const node = doc.createElement(tag);
      if (className) node.className = className;
      if (text !== undefined) node.textContent = text;
      return node;
    };
    const title = needsYouTitle(card);
    const head = el("button", "needs-you-head");
    head.setAttribute("type", "button");
    head.setAttribute("data-toggle", "collapse");
    head.setAttribute("aria-expanded", collapsed ? "false" : "true");
    head.setAttribute(
      "aria-label",
      title + ". " + needsYouToggleText(collapsed) + " the question",
    );
    head.appendChild(el("span", "needs-you-title", title));
    head.appendChild(el("span", "needs-you-toggle", needsYouToggleText(collapsed)));
    root.setAttribute("data-collapsed", collapsed ? "true" : "false");
    if (collapsed) {
      // Folded: nothing of the question is left to tap or to read out.
      root.replaceChildren(head);
      return;
    }
    const question = el("p", "needs-you-question", card.question);
    const choices = el("div", "needs-you-choices");
    for (const option of card.options) {
      const button = el("button", "needs-you-choice");
      button.setAttribute("type", "button");
      button.setAttribute("data-choice", option.key);
      button.setAttribute("aria-label", needsYouChoiceAriaLabel(option));
      button.appendChild(el("span", "needs-you-key", option.key));
      button.appendChild(el("span", "needs-you-label", option.label));
      if (option.detail) {
        button.appendChild(el("span", "needs-you-detail", option.detail));
      }
      choices.appendChild(button);
    }
    const cancel = el("button", "needs-you-cancel", "Cancel");
    cancel.setAttribute("type", "button");
    cancel.setAttribute("data-choice", "cancel");
    cancel.setAttribute("aria-label", "Cancel: send Esc");
    choices.appendChild(cancel);
    root.replaceChildren(head, question, choices);
  }

  const NeedsYouCard = {
    LIMITS,
    normalizeNeedsYouCard,
    shouldShowNeedsYouCard,
    keepAnsweredFingerprint,
    needsYouTitle,
    needsYouToggleText,
    planNeedsYouFold,
    needsYouChoiceText,
    needsYouChoiceAriaLabel,
    buildNeedsYouAnswerBody,
    planNeedsYouAnswerResult,
    renderNeedsYouCard,
  };

  if (typeof window !== "undefined") {
    window.NeedsYouCard = NeedsYouCard;
  }

  if (typeof module !== "undefined" && module.exports) {
    module.exports = NeedsYouCard;
  }
})();
