# A pasted text arrives as one paste: the page is told that bracketed paste is on

Date: 13 December 2026. Status: built on `fix/paste-arrives-as-one-block`, not on the development branch yet.

## In plain words

A text of several lines pasted into a DeckTerm terminal was sent as if it had been typed. A shell ran every pasted
line but the last at once, before the person pressed Enter, and an agent could read each line break as Enter. The cause
is one terminal setting, "bracketed paste", that the page never learned was on. The server now tells every page, and a
paste arrives as one block again. Nothing changes for a single-line paste.

"Bracketed paste" is the agreement by which a terminal wraps a pasted text in two markers, so the program can tell a
paste from typing. A shell then shows the pasted lines and waits for Enter; an agent takes the whole text as one paste.

## What was found

A walk through the phone layout (13 December 2026) reported that "Insert without Enter" in the compose sheet ran the
first of two lines. Measured on a private instance of the development branch, in a desktop page as well: in a fresh
terminal, after a page reload and in a terminal made after the reload, the page's terminal reported bracketed paste
off, and of two pasted `echo` lines one had run before Enter.

Why: with the tmux backend the program does not talk to the page. tmux sits between them and

- turns bracketed paste on for its own client once, when that client attaches, whether or not the program in the pane
  asked for it (one sequence at the start of the attach, one at its end; the same on tmux 3.4 and 3.8);
- for each paste that arrives between the markers, gives the pane the markers only if its program asked for them.

DeckTerm's attach client starts when the terminal is made, before any page is connected, and what a page receives when
it reconnects is a text capture of the screen. So the one sequence never reached the page's terminal. The page code
was written for it to be there: `executePaste` in `web/app.js` and `web/compose-sheet.js` both say that the terminal
adds the markers "when the running program asked for them".

## The change

`backend/services/terminal-replay.ts` names the sequence (`TMUX_CLIENT_MODE_RESTORE`, "bracketed paste on") and decides
who gets it (`clientModeRestoreFor`: a tmux-backed terminal, nobody else). `backend/server.ts` sends it to a page

- when the page first connects to a terminal, and
- after every reconnect replay, also after the fallback replay.

The page's terminal then wraps a paste in the markers, and tmux hands the text on as the pane asked. Nothing in the page
changed.

## What stays as it was

- A terminal without tmux (the raw backend, used in development and tests): there the program's own sequences reach
  the page as they happen. After a reload such a page still depends on what the in-memory replay holds.
- "Send" in the compose sheet still sends the text and then a separate Enter after a short pause.
- A program that did not ask for bracketed paste gets the pasted text as plain text, as in any terminal.
- Only bracketed paste is told to the page. The other modes tmux sets on its client (the alternate screen, application
  keys, focus reports) change what the page shows or sends in ways the page was built without; each would be its own
  change.

## Checks

- `backend/services/tmux-bracketed-paste.test.ts`, with a real private tmux: tmux turns the mode on for its client also
  when the pane never asked; a paste between the markers reaches a pane that asked with its markers, once; the same
  paste reaches a pane that did not ask as plain text. It runs on the tmux it finds: 3.8 on the development host, the
  distribution's 3.4 in CI.
- `backend/paste-mode-on-connect.test.ts`, with a real server as a child process: a page gets the sequence at its
  first connection and, on a reconnect, after the screen capture and before the end of the replay. It failed before the
  change (no sequence within five seconds).
- On a private instance, before and after: the three cases above went from "one line ran before Enter" to "none ran
  before Enter, both after". With a live Codex: two pasted lines stood in its input box and nothing was sent.
- Not tried with a live Claude Code session.
