# The "needs you" card: design

Status: built on `feature/needs-you-card`, waiting for the owner's look at a phone picture before it lands.
Delivery record: [2026-12-12-needs-you-card.md](2026-12-12-needs-you-card.md).

## 1. What and why

When a coding agent (Claude Code or Codex) stops and asks the person something, a phone shows a row of answer
chips (`web/quick-replies.js`): 1, 2, 3, Enter, Esc, Shift+Tab, Ctrl+C. The chips do not say what "2" means; the
person has to read a small terminal to find out.

The card puts the agent's question and its labelled choices above the chips: "Claude asks", the question, one
button per choice ("1 Yes", "4 No", with the choice's second line under it) and Cancel. A tap sends that one key.
Where the card cannot read the prompt with certainty, there is no card and the chips work as before.

The server already captures the agent's visible screen for the screen rules (`backend/agent-screen-rules.ts`,
`backend/agent-screen-runner.ts`) and knows whether the agent is blocked (waiting for an answer). The card is
read from that same capture.

## 2. Two conditions from the audit's outside review

1. **What a program prints is untrusted.** Any program in the terminal can print text that looks like a question.
   The card is plain text only (set with `textContent`, never markup), bounded in length and line count, with
   escape sequences and control characters removed (also the invisible marks that reorder or hide text). A card
   never does anything by itself: no key is sent without the person's tap.
2. **The check and the send happen in one place on the server.** The page sends the choice together with the
   fingerprint of the question it showed. The server takes a fresh capture, reads the question again, compares,
   and only then writes the key. A different question: nothing is written, the answer is 409 with a reason the page
   explains in one sentence (`web/access-denied.js`), and the card redraws with the question now on screen.

## 3. Reading the card from the screen (`backend/needs-you-card.ts`)

Input: the captured screen, the agent's name, the terminal's committed status, the screen rule that matched (or
`osc7501` when the status came from the agent's own report), the kind the agent reported, and the pane width.
Output: nothing, or `{ agent, form, question, options: [{ key, label, detail }], fingerprint }`.

A card only when all of this holds:

- the committed status is `blocked` and the agent is `claude` or `codex`;
- the choices are a numbered list at the bottom of the screen: the last numbered line, its own continuation lines,
  then at most three short lines (the footer). The list starts at 1, counts up by one with nothing but continuation
  lines between choices, has 2 to 9 entries, keeps one column for digits and labels, and has exactly one cursor
  mark (`❯` for Claude, `›` for Codex). A numbered list higher up (Claude's plan steps) is never the choices;
- the question is the text right above the list, up to the dialog's edge: a solid rule (`─`, `▔`), two empty
  lines in a row, a transcript line (`❯ • ● ⎿ ▸ ✻` and the like) or 24 rows. Claude's dashed frame (`╌`, from
  the first column) around a command is skipped and its question bar (`│`) is removed; between the frame's two
  rules every row is the command itself, so an empty row, a bullet or a rule there never ends the question;
- the top of the dialog is known, so nothing of the question can be above what the card shows. Claude's forms
  must end at the dialog's own top rule (a row that is nothing but a solid rule and starts in the first column;
  what the dialog holds is drawn indented). Codex's forms start with their header in the dialog's text column
  (a command's own rows are drawn further in), with the top of the screen or a transcript line above. A dialog
  whose top is off the screen, or a command longer than the rows read, gives no card;
- the card holds the whole question and every choice whole. Text over a bound (below) gives no card: a person
  answers what the card shows, so the card is never a cut version of what the agent asks;
- a numbered line with two or more digits under the last choice (a list that goes past 9) gives no card of the
  first nine;
- the form is in the table below, under one of its rules, with a reported kind that agrees. The rule is the one
  that reads this very screen as blocked; when no rule does, only the agent's own report (`osc7501`) may stand in.
  A committed "blocked" that an older screen's rule gave says nothing about this screen: no card
  (`needsYouRule`).

Wrapped rows are joined: a row continues the one above when the first word of the row would not have fitted on the
row above (with two columns of slack, because dialogs pad their text on the right; Codex wraps an approval's reason
two columns early). Otherwise a row under a choice is that choice's detail (Claude's option description). A wrong
guess only moves text between a label and its detail; it never changes which key a choice sends.

Bounds: of a very large capture only the last 262,144 characters, then the bottom 200 lines. A card holds a
question of at most 12 lines, 300 characters a line and 1,200 in all, labels of at most 200 characters and details
of at most 300, read from rows of at most 512 characters. Over any of these there is no card; nothing is cut. The
page checks the same bounds again.

The fingerprint is a SHA-256 (first 32 hex characters) over the agent, the form, every row of the question (from
the row it starts on down to the list) and every row of every choice, exactly as the screen draws them: runs of
spaces are not folded. Only the padding at a row's end is gone, and the cursor mark is not part of a choice. The
card shows tidier text (wrapped rows joined, runs of spaces as one), but an answer given to one question must
never confirm another that differs only in its spacing (`mkdir "my  folder"` and `mkdir "my folder"`).

A spinner or a clock is outside the dialog, so neither changes the fingerprint; moving the cursor does not either;
any change to the question or to a choice does. The same prompt drawn at another width has other rows and so
another fingerprint: after a resize the agent redraws, the card is read again, and an answer that still carries
the old fingerprint is refused with the new card.

### What a digit does (the table, `NEEDS_YOU_FORMS`)

| Agent | Form | Rules | A digit | Rests on |
| --- | --- | --- | --- | --- |
| Claude Code | permission ("Do you want to proceed?") | `bash_permission_prompt`, `generic_permission_prompt` | selects and confirms | `claude-2.1.346-blocked-bash-permission.txt`: the digit 4 alone answered No |
| Claude Code | one-question form ("Ask · <label>") | `live_blocked_form`, `deckterm_blocked_form_wrapped`, `deckterm_blocked_form_narrow` | selects and confirms | `claude-2.1.346-blocked-question-form.txt`: the digit 2 alone answered and submitted |
| Codex | command approval ("Would you like to run the following command?") | `osc_title_blocked`, `live_strong_blocker`, `osc7501` (kind none or permission) | selects and confirms | `codex-0.177.1-blocked-approval.txt`: the digit 3 alone answered No |
| Codex | update question ("Update available ·") | `startup_update`, `osc7501` (kind none or question) | selects and confirms | `codex-0.177.1-blocked-update-question.txt`: the digit 2 alone skipped |

Forms that stay on the chips (no card), because what a digit does there is not recorded or there are no digits:
Claude's plan approval, Claude's trust dialog (no numbers), the older Claude question form (2.1.308 and 2.1.330:
a rule splits the list before "Chat about this"), Codex's edit approval ("make the following edits"), Codex's trust
question, any Codex question form, and any prompt no rule reads as blocked.

## 4. The card in the terminal list

The screen runner reads the card from the capture it has just evaluated, after the status is committed
(`readCard` in `agent-screen-runner.ts`), and keeps it on the terminal. `GET /api/terminals` adds `needsYou` to a
live terminal's row only while the committed status is blocked for the agent the card was read for, and only for a
caller who passes the attach check on that terminal (the same check as seeing its screen; asked without an audit
row because the list is polled). Ended sessions and other people's terminals carry nothing.

A card that changes while the status stays blocked (the agent redrew its question after a resize, or asked the
next one) sends the pages the same "agents changed" signal as a status change, so they fetch the new card at once;
an answer with the old card's fingerprint would be refused.

## 5. The answer (`POST /api/terminals/:id/needs-you`, `backend/needs-you-answer.ts`)

Body: `{ "choice": "1".."9" | "cancel", "fingerprint": "<32 hex>" }`, nothing else accepted.

1. The terminal must exist (404) and be in the caller's test namespace.
2. `terminal.write` on that terminal, exactly as typing: the same function as every terminal route, disabled wins,
   owner or grant, an allow or deny audit row. A refusal ends here.
3. A rate limit per person: 10 answers in 10 seconds (429).
4. One answer at a time per terminal. A fresh visible capture through the terminal's own backend (the person's own
   account under per-user isolation), the rules evaluated on it, the card read again.
5. No card: 409 `question_gone`. Another fingerprint: 409 `question_changed` with the card now on screen. The same
   question answered less than 3 seconds ago: 409 `question_answered` (a second tap or a second device must not
   send a digit into whatever comes next). A choice the card does not have: 400 `invalid_answer`. A failed
   capture: 503 `screen_unreadable`. Whatever this capture read (a card, or none) replaces the card the terminal
   remembered from its last evaluation, so a question that is gone stops being sent with the terminal list. The
   card a refusal returns is screen text: it passes the same attach check as the list's card, so the right to type
   alone never shows it.
6. Otherwise the digit (or Esc for Cancel) is written through the same input path the terminal socket uses, and
   nothing else (no Enter).

Every outcome after step 2 is recorded as `terminal.answer` with the choice and the form (never screen text).

## 6. The page (`web/needs-you-card.js`, `web/app.js`)

- The card shows where the chips show (`shouldShowQuickReplies`, unchanged: touch layouts, an agent running),
  only while the agent's status is blocked, and not again for a question this page has just answered.
- The page checks the card's shape and bounds again and draws it with `textContent` only.
- No choice is preselected or styled as the default, and Enter is never offered: Codex puts its cursor on
  "Update now", and a card must not make that look like the safe choice.
- A refusal shows its one sentence as a toast and redraws with the card the server sent (or hides it).
- The card floats over the bottom rows of the terminal, above the chips, from an anchor of no height between the
  terminal and the extra-keys bar. It must never change the terminal's size: the server reads the question from the
  terminal's visible screen. The first build put the card inside the bar; on a phone that took the terminal from 24
  rows to 8, the question no longer fitted on the screen, and every answer was refused as `question_gone` (found in
  the phone trial, 13 December 2026).
- Because it covers part of the terminal, the card's head ("Claude asks") is a switch: Hide folds the card to that
  one line, Show opens it again. A folded card holds no question and no choice. A new question shows unfolded.
- While the on-screen keyboard is open (the page's existing keyboard check in `web/mobile-layout.js`), the card
  shows folded to its head, so the terminal the person types into stays in view: unfolded under a keyboard it
  covered the whole terminal and hid its last answers (phone walk, 13 December 2026). A tap on the head unfolds it
  until that keyboard closes, and the tap does not take focus from the terminal, so the keyboard stays up; an
  unfolded card scrolls to every answer. When the keyboard closes the card is as the person left it before it
  opened. The rule is `planNeedsYouFold` in `web/needs-you-card.js`.
- It is at most 60 % of the visible height (the keyboard may be up) and scrolls when longer, uses the design tokens
  (amber `--needs` marks "needs you"), and its entry animation runs only without reduced motion. It hides with the
  chips: with the extra-keys bar, and on a landscape phone with the keyboard up.
- `web/feature-guide.js` has its line; the audit trail names `terminal.answer` "Answer an agent's question".

## 7. What this does not do

- No card for forms outside the table; no guessing of keys. A new agent version that changes a form's shape
  simply gives no card until its screen is recorded and the table checked again.
- No Enter, no typed text. "Type something else" (Claude) and "No, and tell Codex what to do differently" are
  offered like any other choice: their digit selects that row; typing the text is left to the keyboard.
- Between the server's fresh capture and the write there is no lock on the agent; the gap is a few milliseconds.
- A card needs the whole question on the visible screen. On a screen too short for it (a phone with the keyboard
  up and a long question) there is no card and the chips stay.
- A change of the terminal's size that makes the agent print nothing does not refresh the remembered card; the
  next output does, and so does the fresh capture of an answer.
- A long command, a long choice or a dialog taller than the screen gives no card; the chips stay and the terminal
  shows the whole prompt.
- A word the screen broke across two rows (a long address) shows with a space at the break.
- The fingerprint is taken after escape codes, control characters and invisible marks are removed, as is the
  card's text.
- A program that prints a look-alike of an agent's dialog while that agent waits can get a card drawn for its
  text. A tap still only sends one digit to that same terminal, which the person could type anyway.
- In fullscreen the card floats a little above the keys bar.
