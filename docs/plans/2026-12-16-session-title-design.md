# Sessions named by the agent's own title (design note)

Status: on `dev` since 16 December 2026 (built in the night before; one independent review, its cures are in). Delivery record:
[2026-12-16-session-title.md](2026-12-16-session-title.md).

## What the person gets

Three agents in one folder all read "shop-api", on their tabs and in the Agents panel (audit of 11 December, H3). An
agent sets a window title that says what its session is about, and DeckTerm now names the session after it: "Mkdir
demo shell command", "Folder listing with Bash". The same name shows on the tab, in the Agents panel and the phone's
Sessions sheet, in the command palette's `@` list (which also finds a session by its title), and in the page's
notices. The folder stays as the Agents group heading and in the tab's tooltip, under the title. A plain shell keeps
its folder name.

## Decisions and why

- **Only where an agent runs.** The server sends `agentTitle` in `GET /api/terminals` only while it knows an agent
  runs in the session. A shell's title is usually `user@host:folder`, which says less than the folder.
- **Program text, cleaned on the server and shown as text.** Any program can print a title. `cleanAgentTitle`
  (`backend/agent-title.ts`) removes control characters, invisible formatting characters and every character Unicode
  lets a renderer draw as nothing, collapses white space, drops the animated glyph in front ("✳ ", "⠋ ", Codex's
  "[ ! ] "), drops the "Action Required | " that Codex puts in front of its task while it waits (taken from the
  recorded titles in `backend/fixtures/agent-screens`, never leaving the title empty), and cuts it at 60 characters.
  The page writes it with `textContent` only; a title names a session and never triggers anything.
- **Paced.** Agents animate their title many times a second. The glyph is cleaned away, so a spinner changes nothing;
  a real change wakes the person's pages through the existing `agents_changed` signal at once, then at most once per
  5 s per session, and the last title is always sent. There is no new poll. The 5 s is a judgement call
  (`AGENT_TITLE_SIGNAL_INTERVAL_MS`).
- **One rule names a session.** `TaskSignals.describeSessionTitle`: a name a person gave, then the agent's title, then
  the folder's last part. Every place in the page asks it, so the tab, the rows, the palette and the notices agree.
- **Lock screens get no program text.** Push notifications stay generic, and the browser's system notifications keep
  the folder name, because both can show on a locked phone.
- **A permission prompt gets no program text either.** The prompt that asks whether a program may copy to the
  clipboard names the session through `TaskSignals.sessionPermissionTitle`: a name the person gave, else the folder.
  The program chose its title and could word it as a request of its own.
- **The title survives a re-attach and a restart.** One function, `updateShownAgentTitle`, decides the shown title
  wherever the raw title or the agent is set or brought back. After a service restart the new attach reads the log
  from its end, so the title is read back from the log's last 64 KiB: only a title printed after the current command
  started counts (one printed before it is the shell's), none after a command ended, and nothing is guessed from a
  log without DeckTerm's markers.

## Left out on purpose

- No way to rename a tab: DeckTerm has none today. The rule already puts a person's name first, so a later rename wins.
- Terminals under per-user isolation are not read back after a restart: their logs are read through the person's
  account's helper. They show the folder until the agent sets its title again.
- The admin view of sessions (`serializeSessionForAdmin`) leaves the title out, as before.
- No remembered title: a title set before DeckTerm knew the agent (one started without DeckTerm's shell wrapper) stays
  unshown until the agent's next title, and an idle Codex whose title is only its folder shows that.
