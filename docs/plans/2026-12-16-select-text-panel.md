# Select text on touch (2026-12-16)

## What it is

On a phone the terminal is drawn on a canvas, so the system's selection
handles and its Copy menu cannot reach its text. "Select text" opens a sheet
with a snapshot of what the terminal shows at that moment, as plain text in a
monospace block where native selection and Copy work. The terminal keeps
running underneath; the snapshot holds still. The owner approved it on
16 December 2026 for the development branch.

Entries: the tools sheet (More, next to Clipboard), the command palette
("Select text…"), and a long press (one finger held still 500 ms) on the
terminal on touch layouts with the tmux backend.

## Decisions

1. The snapshot is the page's xterm buffer, read through xterm's public API
   only (`web/terminal-text-snapshot.js`): the rows in view at the
   terminal's current scroll position, newest at the bottom.
2. Rows xterm marks as wrapped join without a line break; cell padding at the
   end of a row goes, leading and inner spaces stay; blank rows at the bottom go.
3. "Include earlier output" takes a fresh snapshot with up to 500 rows of
   xterm's own scrollback above the view; never on the alternate screen
   (full-screen apps), where a line says so instead of the switch.
4. Under tmux the page's xterm often holds little scrollback; when the switch
   adds nothing, a line says to scroll the terminal back first (one-finger
   scrolling brings tmux's history on screen) and open Select text again.
5. A size cap of 200,000 UTF-16 units keeps the newest text, cut at a line
   start, and says "Some earlier text was left out."
6. The snapshot never refreshes on new output, so a selection never moves.
7. Copy all and Copy selection copy exactly the shown text or the selected
   part (only a selection inside the snapshot counts), keep the sheet open
   and report through the toast service; a refused write says to use the
   device's Copy menu, and the selection stays.
8. The sheet reuses the compose sheet's scrim, panel, motion (`sheet-motion`)
   and tokens; a modal dialog with the page behind inert, focus on Close (no
   keyboard), Escape and the scrim close it, focus goes back where it was.
9. The long press lives in `attachTouchScrollGesture` (app.js): more than
   10 px of movement, a scroll, a second finger or touchcancel cancel it;
   after it fires the rest of that touch is ignored until release, so its
   release cannot press anything in the new sheet. Only the terminal surface
   suppresses the browser's own long-press menu.
10. No custom selection handles, no floating toolbar, no horizontal scrolling.

## Left out

- Earlier output from tmux's own history (beyond what the page's xterm holds)
  would need a server route; not in this slice.
- The long press exists only where touch scrolling does (tmux backend, touch
  layout); with the raw backend the tools sheet and palette entries remain.
- The desktop selection (`web/terminal-selection.js`) is unchanged.

## Tests

- `web/terminal-text-snapshot.test.js`, `web/select-text-sheet.test.js`
  (unit, in `test:unit`).
- `tests/select-text.spec.ts` (Playwright, phone viewport with touch).
