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
  const LIMITS = Object.freeze({
    questionChars: 600,
    questionLines: 6,
    labelChars: 160,
    detailChars: 240,
    minOptions: 2,
    maxOptions: 9,
  });

  // Control characters and the invisible marks that can reorder or hide text.
  const CONTROL =
    /[\x00-\x09\x0b-\x1f\x7f-\x9f؜​-‏‪-‮⁠-⁩﻿]/g;

  const AGENT_NAMES = Object.freeze({ claude: "Claude", codex: "Codex" });

  function cleanText(value, max, { lines = 1 } = {}) {
    if (typeof value !== "string") return "";
    const parts = value
      .replace(/\r\n?/g, "\n")
      .split("\n")
      .map((line) => line.replace(CONTROL, "").replace(/\s+/g, " ").trim())
      .filter(Boolean)
      .slice(-lines);
    const text = parts.join("\n");
    const chars = Array.from(text);
    return chars.length > max ? chars.slice(0, max - 1).join("") + "…" : text;
  }

  /**
   * The card from a terminal row, checked again: plain strings within the
   * limits, choices "1".."n" in order (2 to 9), a 32-character hex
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
      const label = cleanText(option.label, LIMITS.labelChars);
      if (!label) return null;
      const detail =
        option.detail == null ? "" : cleanText(option.detail, LIMITS.detailChars);
      options.push(Object.freeze({ key: option.key, label, detail: detail || null }));
    }
    const question = cleanText(raw.question, LIMITS.questionChars, {
      lines: LIMITS.questionLines,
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
