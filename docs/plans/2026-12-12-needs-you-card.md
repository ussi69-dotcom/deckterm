# The "needs you" card: delivery record

Design: [2026-12-12-needs-you-card-design.md](2026-12-12-needs-you-card-design.md). Branch `feature/needs-you-card`,
not merged: it lands after the owner has seen a phone picture taken on a private instance.

## What was built

- `backend/needs-you-card.ts` (new): reads the card from a captured screen, the table of forms and what a digit
  does there, the fingerprint, and the payload rule (only while blocked, only to someone who may see the screen).
- `backend/needs-you-answer.ts` (new): the answer check: fresh capture, read again, compare, then write one
  choice or Esc; one answer at a time per terminal, none twice for the same question within 3 seconds.
- `backend/agent-screen-runner.ts`: an optional `readCard` step reads the card from the capture that was just
  evaluated.
- `backend/server.ts`: the card reader wired into the screen runner; `needsYou` on live rows of
  `GET /api/terminals` (attach check); `POST /api/terminals/:id/needs-you` (terminal.write, rate limit,
  `terminal.answer` audit row, the terminal's own capture and input path).
- `web/needs-you-card.js` (new): the page's checks and the drawing (text only); `web/app.js` shows the card
  above the chips, posts a tap and explains a refusal; `web/index.html` (the card's place and script);
  `web/styles.css` (the card, tokens only, reduced motion respected).
- `web/access-denied.js`: one sentence each for `question_changed`, `question_gone`, `question_answered`,
  `screen_unreadable`, `invalid_answer`. `web/feature-guide.js`: the card's line and a Help entry.
  `web/audit-trail.js`: "Answer an agent's question". `CHANGELOG.md`: one line under Unreleased.

## Tests

- `backend/needs-you-card.test.ts`: every blocked fixture pinned (card or none, Czech and English text as
  recorded), the same fingerprint at 120 and 44 columns, no card for idle, working and unknown screens, a list
  while no agent waits, form/rule/kind agreement, list shape (2 to 9, contiguous, one cursor mark, 40 choices),
  hostile text (markup, escape codes, 5,000 characters, a 5,000-line screen), fingerprint changes and non-changes.
- `backend/needs-you-answer.test.ts`: the request shape; stale fingerprint, changed label, no question, agent no
  longer waiting, failed capture: nothing written; matching fingerprint: exactly the digit; Cancel: Esc; a second
  tap and two answers at once: one write.
- `backend/foundation-needs-you.test.ts` (own `bun test` run: foundation state): no right to type refused and
  audited, a disabled person refused, an allowed answer's outcome audited, bad bodies, unknown terminal, the
  list's `needsYou` field, the rate limit audited.
- `backend/agent-screen-runner.test.ts`: the card comes from the evaluated capture and goes when the agent is idle.
- `web/needs-you-card.test.js`: the page's re-check, when the card shows, the answer body (never Enter), the
  refusal sentences, drawing with text only and no preselected choice.

## Open points

- The owner's look at a phone picture (taken by the operator on a private instance).
- Claude's plan approval and Codex's edit approval stay on the chips until a digit press is recorded on each.
