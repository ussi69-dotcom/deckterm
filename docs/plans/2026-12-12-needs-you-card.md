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
- `web/needs-you-card.js` (new): the page's checks and the drawing (text only, with the head that folds the
  card); `web/app.js` shows the card above the chips, posts a tap, folds and unfolds, and explains a refusal;
  `web/index.html` (the card's anchor above the extra-keys bar, and the script); `web/styles.css` (the card
  floating over the terminal, tokens only, reduced motion respected).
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
  refusal sentences, drawing with text only and no preselected choice, the head that folds the card, and the
  card's place (an anchor of no height outside the extra-keys bar, so it cannot resize the terminal).
- `backend/needs-you-answer.test.ts` also pins that a fresh capture's reading replaces the remembered card.

## The outside review (13 December 2026)

One review of the backend and page code, seven points:

1. A refused answer returned the card now on screen to anyone who may type, without the attach check: **taken**
   (`mayViewTerminalScreen`, shared with the terminal list).
2. The fingerprint was taken over the card's cut text, so two questions that differ only beyond the cut had the
   same one: **taken** (the fingerprint reads the uncut question to the dialog's edge and every choice's rows; four
   tests that failed first). The one re-check found the point still open in a narrower form: runs of spaces were
   folded, so `mkdir "my  folder"` and `mkdir "my folder"` shared a fingerprint. **Taken** as well: the
   fingerprint is now over the rows exactly as drawn (three more tests that failed first). The price: the same
   prompt at another width has another fingerprint, which a resize settles by itself (design, section 3).
3. Only the last answered fingerprint is kept, so A, B, A within three seconds answers A twice: **rejected**. The
   second A is a question that is on the screen again after B was answered; the settle time exists so that a
   second tap does not land in what comes next, and it still does that.
4. With a fresh screen that no rule reads as blocked, the rule of the older screen was used: **taken**
   (`needsYouRule`: only the agent's own report stands in).
5. A list of ten gave a card of its first nine: **taken** (a longer list gives no card).
6. No bound on the capture before it is cleaned and split: **taken** (only the last 262,144 characters are read).
   The re-check confirmed point 1 closed and found no new serious point.
7. A refused right to type writes no `terminal.answer` row, and a rate-limited or malformed request writes one
   without a choice: **rejected**. The refusal has its own `terminal.write` deny row (section 5, step 2), and a
   request that was never parsed has no choice to record.

## The advisor's read before landing (13 December 2026)

- **Taken, the one that mattered:** the card showed the last six lines of a question and dropped the rest without
  a mark, so a long command's head could be hidden from the person who taps "Yes". Now the card holds the whole
  question or there is no card (design, section 3): the top of the dialog must be known, nothing is cut, and rows
  inside Claude's command frame are the command. Seven tests failed first, among them a 31-row command, a script
  with empty rows, a bullet and a rule inside the frame, a dialog whose top rule is off the screen, and a second
  header inside a Codex command.
- **Checked, the resize path:** a live Codex asked its question at 120 columns, then the terminal was resized to
  49 by 22 (a phone attaching). The list's card changed by itself after 1.8 s, the old fingerprint was refused with
  the new card, the new one was written. A changed card now also sends the "agents changed" signal (test failed
  first), so a page does not wait for its next poll.
- **Checked, the card's new place:** nothing but the `hidden` class hides the keys bar; fullscreen fixes the bar
  to the bottom, and the card now follows it. Pictures at 430 by 740 (also fullscreen) and 1024 by 768 (touch):
  the card sits above the keys, a tap lands on it.
- **Checked:** Codex's recorded session reports `kind=permission` for a command approval, which the table holds.
- This was the slice's third and last fix round. No further Codex call: the round only removes cards.

## The phone trial (13 December 2026)

On a private instance, a phone-sized page (430 by 740, touch) and a recorded Claude permission screen held open
by a stand-in process: the card showed, and the tap was refused as `question_gone`. Cause: the card sat inside the
extra-keys bar, so showing it shrank the terminal from 24 rows to 8 and the server's fresh capture no longer held
the question. Fix: the card floats over the terminal (design, section 6), its head folds it, and an answer's fresh
capture replaces the remembered card. After the fix the terminal keeps its size while the card shows, folds and
unfolds, and the tap on "4" is written once. A live Codex update question on the same instance: stale fingerprint
409, a choice the card does not have 400, "2" written, the same answer again 409.

Headless Chromium draws xterm's WebGL canvas at the wrong scale under an emulated pixel ratio of 3 (the canvas
buffer follows the CSS size); the pictures were taken with the default renderer. Nothing in the product changed
for that.

## The keyboard fix (13 December 2026)

A walk through the phone layout found that with the on-screen keyboard up (390 by 500, the keyboard emulated by a
shorter viewport while the terminal has focus) the unfolded card spanned the terminal (card at y 98 to 398 over a
terminal at 55 to 402) and "4 No" and Cancel lay below its visible edge. Now the card shows folded to its head while
the keyboard is open; a tap on the head unfolds it for as long as that keyboard stays up and keeps the terminal's
focus (before, the tap moved focus to the head, which closes a phone's keyboard); when the keyboard closes the card
is as it was before. The decision is `planNeedsYouFold` in `web/needs-you-card.js`, unit-tested with its cases
(keyboard closed and open, a tap while open, the keyboard closing, the next keyboard, a new question while open);
`tests/needs-you-card.spec.ts` has a second case for it. Checked on a private instance at 390 by 500 and 360 by
480: folded with the keyboard up, unfolded after a tap with the focus still in the terminal, "4 No" and Cancel
inside the card after a touch swipe, and a tap on "4" reached the server.

## Landed, and the limits that stay (13 December 2026)

The owner looked at the phone pictures and chose to land the card. It is on the development version since
13 December 2026; its end-to-end spec and the browser suite passed there. Limits that stay:

- A question in the session in view shows three ways at once: the toast, the card and the quick-reply chips.
- The card shows the whole question or there is no card. With the on-screen keyboard open a phone's terminal keeps
  about 15 rows; a question that no longer fits on the agent's redrawn screen has no card until the keyboard closes.
- With the keyboard open the card shows folded to its head (the keyboard fix above); the answers are one tap on the
  head away.

## Open points

- Claude's plan approval and Codex's edit approval stay on the chips until a digit press is recorded on each.
