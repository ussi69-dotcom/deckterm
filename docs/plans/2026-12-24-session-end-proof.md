# Ending a session: "ended" only after the stop is proven (delivery record)

The rules first, with the tests that hold them (section 11), then the limits that stay. This change covers ending a
session on request, by the timers, at an attach client's exit and by taking a person's access away. It also covers
linked views, and what becomes of recorded sessions at a start or when somebody opens one again (section 10).

## 1. What happened, and what changes

A terminal session is recorded in three places: its row in the database, the tmux session (or the program itself when
DeckTerm runs without tmux), and the terminal the server holds in memory with its attach client and its open pages.
An end used to mark the row as ended first and try the stop afterwards. When the stop failed, the page said the
session had ended while its programs ran on, and nobody could end it from the page any more, because only a terminal in
memory could be ended.

Now the stop comes first. Only a proven stop ends the row and takes the terminal down. A stop that is not proven
changes nothing: the session stays listed, the caller is told, and the end can be repeated, with or without a terminal
in the server's memory. Taking a person's access away is the one exception to that order: their pages close first, and
only the row waits for the proof (section 6).

Words used here: the **shared server** is DeckTerm's own tmux server; a **person's own server** is the tmux server of
one Unix account under per-user isolation, reached through the root helper; an **attach client** is the tmux program
that connects a terminal to its session; a **linked view** is a second terminal on another terminal's tmux session.

## 2. What counts as proof

`backend/services/session-stop.ts` holds the one stop. It always gives a result, and each call in it has a time limit.

| Kind of session | The stop | Proven when |
|---|---|---|
| In the shared server | tmux is told to end the session, by its exact name (5 s) | tmux carried it out; else the question whether the session is still there (5 s) is answered "missing" |
| In a person's own server | the root helper asks that person's tmux, as their account, to end the session (15 s) | tmux carried it out; else the question (two requests, 5 s each) is answered "missing" |
| Without tmux | SIGTERM and the closed terminal line, 2 s, then SIGKILL, 2 s | the program has exited |
| Without tmux, under isolation | the root helper stops the unit of that terminal (15 s) | the root helper answers that the unit is gone |

So a refused stop of a session that is already gone is a success, and a stop that ran out of time is one too when the
session is missing. Everything else is a failure with one word for its cause, the `detail`:

| Detail | Meaning |
|---|---|
| `no_answer` | the stop got no answer in time and what followed told nothing, or an earlier end or restore of the session took too long |
| `still_running` | the session is there after the stop |
| `unknown` | the stop failed, and whether the session is there cannot be told |
| `account_unavailable` | the session runs as a Unix account that is not the person's linked account now, so there is nobody to ask as |
| `process_remains` | the program has not exited, not even after SIGKILL |
| `revocation_unproven` | only taking the person's access away may end this session (section 6) |

## 3. One end, in one order

`endTerminalSession` in `backend/server.ts` serves the End request, the timers, the end of a linked view that has no
attach client any more and, without per-user isolation, taking a person's access away:

1. A second end of the same terminal joins the one that runs.
2. A session that only taking the person's access away may end is refused at once.
3. The end waits for a restore of the session that is under way and for other ends of the same tmux session, 25 seconds
   for both together. Ends of one tmux session run one after another, so a terminal and its linked view that are closed
   together leave no session behind.
4. Right before the stop a timer's own condition is asked again: a tab that was opened again is left alone.
5. When another open terminal, another active linked view or the active terminal the session was made for uses the tmux
   session, no stop is asked. Only this terminal ends, and the session goes on.
6. The session is stopped as section 2 says.
7. After a proven stop the row is ended, then the open pages are told, and the terminal and its attach client are taken
   down. After anything else the row, the terminal and its pages stay as they were. (When a person's access is taken
   away, the pages and usually the terminal are gone before step 1; only the row is left to end.) The log of a session
   on the shared server is deleted once the session is proven gone.

While an end runs, the server attaches no terminal to that session again. When the session stopped but its row cannot
be written, the end fails as "not recorded"; the next one finds the session gone and only writes the row. The agent
data for Resume is dropped only after a successful end that the person whose session it is asked for, with End or by
closing the tab.

**The exit of an attach client** is a different event from the end of a session. It now waits for a running end of
its session. If that end succeeded, the exit only cleans up, because what took the terminal down has written the row.
If the end failed and the attach client died anyway, the rule of before applies: the row ends only when the tmux
session is proven missing, and otherwise the server attaches again.

**A linked view is not attached again.** When its attach client exits, the view ends in the order above, with and
without per-user isolation. While something else uses the tmux session, only the view's row ends. When nothing else uses
it, the session is stopped first and the row ends on that proof. In both cases the view's pages get the exit frame. When
the stop is not proven, the pages' sockets close without an exit frame, and the row stays active without a terminal. It
can be ended by hand, and the server tries again (section 5).

## 4. The requests and their answers

| Request | Answer | When |
|---|---|---|
| `DELETE /api/terminals/:id` | 200 `{"ok":true}` | the session is stopped, or had already ended, and its row says so |
| | 200 `{"ok":true,"sessionKept":true}` | another view uses the session: only this terminal ended |
| | 503, reason `session_stop_failed`, with `detail` | not proven; nothing changed. "This session could not be ended: the server did not get proof that it stopped, so it may still be running. Try again in a moment." |
| | 503, reason `end_not_recorded` | the row could not be written. "The session was stopped, but that could not be recorded. Try again." With another view open: "This terminal's end could not be recorded. Its session is still open in another view. Try again." |
| | 404 | the terminal has ended or was never recorded |
| `POST /api/terminals/:id/close-later` | 200 with `terminationScheduledAt` | the end is scheduled (null, with `preservedByOtherClient`, when another page has the terminal open) |
| | 404 | the terminal has ended or was never recorded |
| `DELETE /api/terminals/:id/close-later` (Restore) | 200 `{"ok":true}`, or 404 as above | the scheduled end is cancelled |
| `PATCH /api/users/:id` with `disabled` true; `POST /api/users/:id/review` and `POST /api/grants/review` with the decision `disable`; `POST /api/os-mappings/:userId/suspend` | 200 with `revocation` | the person's access is taken away; the field says what became of their sessions |
| `POST /api/terminals/:id/linked-view` | 403, reason `user_disabled_postcheck` or `os_mapping_postcheck` | while the view's client started, the person was disabled, or their active link stopped naming the same Unix account |
| | 503 | their access is being taken away at that moment, or the view's client has exited already: "The linked view was not opened. Try again." When the Unix account could not be checked, the answer is the one a new terminal gets |
| | 503 | the view could not be recorded (section 9): "The linked view was not opened, because it could not be recorded. Try again." |
| `GET /api/terminals` | 403, reason `user_disabled` | the person is disabled: the server's early answer refuses them before the route runs, so nothing is listed and no session is opened again. All refused reads of a person share one `account.refused` audit row an hour (`docs/plans/2026-12-26-turned-off-account.md`) |

The sentence of a 503 is in `message`; the two sentences about a linked view are in `error`. The three requests that end
a terminal, schedule its end or cancel that work on an active session that no terminal in the server's memory belongs
to. The permission check is the one for an open terminal, with the same refusals (403).

`DELETE /api/terminals/:id` may stay silent for up to 55 seconds: 25 for the stop and the question after it, 25 for
what has to finish first, and 5 as margin (`backend/services/slow-answers.ts`). A suspend without per-user isolation may
stay silent for 60 seconds for a person with up to four active sessions, and for 35 more for each further four.

**The field `revocation`** has three parts:

- `stopped`: whether every stop the request asked for is proven. Without per-user isolation a suspend speaks only of the
  person's sessions. The account's own tmux server is told to stop as well, but a call that fails is only logged.
- `keptSessions`: how many sessions of the person are still recorded as active after the request. With isolation off, a
  session started under isolation is not counted.
- `retry`: `automatic` when the server tries again by itself, which it does for a disabled person without per-user
  isolation; else `manual`. The same request sent again then repeats the stop. `POST /api/grants/review` is the
  exception, because it works only on somebody who is not in the list of people yet: repeat it with
  `PATCH /api/users/:id`.

**Audit rows.** The permission check writes its `terminal.end` row before the stop, as before. A successful end adds
none. A failed one adds a second `terminal.end` row with the reason `change_failed`. Its details name the `detail` and
whose session it is or, for a timer, the `detail` and which timer (`close-later`, `cleanup` or `reaper`). A timer has no
permission check, so its only row is the one of its first failure; its later failures of that session add none. The end
of a linked view that nobody asked for is written in the same way, with the name `linked-view`.

A linked view that is refused after its client has started leaves a `terminal.create` deny row with the reason
`user_disabled_postcheck`, `os_mapping_postcheck` or `session_unavailable`. Its details name the terminal it was opened
from (`linkedViewOf`). Only the view's own client is taken down, no active row of the view stays, and the terminal it
was opened from goes on. A view that could not be recorded leaves a log line and no deny row.

Taking a person's access away writes `terminal.revoked` rows. A session that ended gets an allow row with the reason the
access was taken away. Without per-user isolation a session that is kept gets a deny row with the reason
`session_stop_failed`, or `session_record_failed` when it stopped but its row could not be written, and the details name
the `detail` and the reason the access was taken away (`revocationReason`). Under isolation one `tmux_server.stop` deny
row for the person says that the stop is not proven.

## 5. The timers

Three timers end sessions: the one for closed tabs (after `DECKTERM_TAB_CLOSE_GRACE_MS`), the one for idle open
terminals (`TERMINAL_IDLE_TIMEOUT_MS`) and the one for terminals nobody is attached to
(`DECKTERM_ORPHAN_TTL_HOURS`). The last two are off unless they are set.

- The timer for closed tabs reads the deadlines from the rows, so a session without a terminal in memory ends too.
- A failed end is tried again after 1 minute, then after 5, then every 15 minutes, for as long as the timer's condition
  holds. The look for closed tabs, which runs at least every 10 seconds, hands over the due tries of all three timers.
- The end of a linked view that has no attach client any more is tried again at the same pace, and by the same look. The
  tries stop when the view has ended, or when its person is disabled or loses their access: then that decides about it.
- At most four sessions are ended in these ways at once, and one whose end runs is not taken a second time, so a session
  that does not stop holds up no other.
- An End that a person asks for is never held back by this pace and does not count in it.
- The first three failures of a session get a log line, later ones one an hour.
- `GET /api/terminals` lists such a session with `endFailed: true` while its end is wanted. Opening a closed tab again
  stops the tries.
- An idle terminal's page is told `idle_timeout` only once the session has ended.
- Without per-user isolation the look for closed tabs also ends the active sessions of disabled people: those whose
  stop was not proven, and those of a server that stopped in the middle of a disable. The pace and the limit of four
  are the same, and the tries go on until the session has ended or the person is enabled again. A failed try writes a
  log line but no audit row; the end writes one `terminal.revoked` row.

## 6. Taking a person's access away, and per-user isolation

**What comes first.** Disabling a person, a review that disables them, and suspending or removing their Unix account
link close every page the person has open, on their own terminals and on other people's, before any session is asked to
stop. Under per-user isolation a disable and a suspend do this also before they wait for another action on the same
Unix account or for a terminal of the person that is just starting. Their terminals leave the server's memory before
the first stop as well (without tmux see below). While this runs, none of their sessions is opened again, with
and without isolation. A page of theirs that reconnects is answered at once: 403 for a disabled person, 503
`session_unavailable` for one whose link is being suspended.

**Without per-user isolation** every active session of the person is then stopped on the shared server, also one that no
terminal in memory belongs to, and its row ends only on proof. The server first asks tmux once which sessions it has. One
that is not there needs no stop. When tmux gives no answer, every row stays active and nothing more is asked. At most
four sessions are stopped at once. A terminal without tmux loses its pages at once and stays in memory until its program
has exited, because the program can be reached only through it. A session of nobody, the sessions of other people and a
session started under per-user isolation are not touched. A new terminal that is refused because its person was disabled
while it started ends in the same way. A disabled person's session is not opened again, neither at a start nor when
somebody asks for it.

**Whose account is asked.** This and the next rule are for per-user isolation. The stop, and the question after it, go
to the tmux server of the person whose session it is, whoever ends it, and only while that person's active link names
the account the session was started as. The link is read again before the question and again before the row is written.
When it was suspended, removed or changed in the meantime, what was answered as the old account does not count: the end
fails with `account_unavailable`. A row that was ended in the meantime because the person's access was taken away is
answered as ended.

**Sessions only a revocation may end.** When a person's access is taken away, their sessions end once all their programs
are proven stopped. The end of one session proves less, so it may not end such a row. This holds in two cases:

- the row was kept because that stop was not proven, and the session runs in the person's own server;
- isolation is on and the person is disabled, whatever kind of session it is, with or without a terminal in memory, and
  also after a restart.

An End then asks nobody, changes nothing and answers 503 `session_stop_failed` with the detail `revocation_unproven`,
also while the person is disabled during a running stop. The timers leave the session alone and count no failed try.
What to do: press "Disable again" in the person's row in Settings, Users, or Disable for a person who is not disabled.
`PATCH /api/users/:id` with `{"disabled":true}` does the same. That repeats the stop of all their programs and ends the
rows once it is proven.

**When DeckTerm finds by itself that the access is gone.** Under per-user isolation a start, or somebody who may open a
recorded session and asks for it, can find that the session's person is disabled, that their link is suspended, or that
their Unix account has changed or no longer meets the rules (which suspends the link). Connecting to a terminal in the
server's memory looks the account up first, so it can find a changed account too. Then their access is taken away as
above, in one go for all of the person's sessions.

- When the stop is not proven, the rows stay active. As long as the person is disabled or has no active link, a page
  that waits for such a session, or a list, asks nobody again and writes nothing. A repeated request of an administrator
  tries the stop again, and so does the next start.
- Such a stop may have to wait for another action on the same Unix account. After that wait it looks again: when the
  person is enabled and their active link names the same account, it stops nothing and ends no row. A request of an
  administrator is always carried out.

A failed lookup of a person's Unix account is logged at most once a minute per person and reason, because a page that
waits for a session makes the server ask again and again.

## 7. A session that cannot be opened right now

A row can be active while its session cannot be reached, for example because tmux or the account lookup gives no usable
answer, or because the row is a linked view that waits for its end (section 10). Opening the terminal's socket
(`/ws/terminals/:id`) then answers 503 with "This session is still running, but DeckTerm cannot open it right now." The
page's question why the socket was refused (a POST to the same address) gets the same as JSON, with the reason
`session_unavailable`. 404 stays for a terminal that has ended or was never recorded, and for every terminal without a
process when DeckTerm runs without tmux. The permission to attach is decided before the session is brought back, and
again after the wait for it, so a person who may not attach gets the refusal of an open terminal and starts nothing. A
disabled person gets 403 for every terminal id, known or not.

An upgrade waits at most 8 seconds for the session to come back. The page gives up on its question after 5 seconds, so
the server waits at most 2.5 seconds before it answers that one. The attempt goes on in both cases, and the next
connection uses it. While it goes on, the answer to the question has `restoring: true`.

## 8. The page

- **Waiting.** On `session_unavailable` the page tries again every 30 seconds for up to 60 minutes, and at once when the
  browser is online again or the page becomes visible. With `restoring: true` the tries of the first 6 seconds come after
  3 seconds. After a restart of the server the page asks after each failed quick try, so the wait starts with the new
  server's first such answer. The overlay says "This session is still running, but DeckTerm
  cannot open it right now. Trying again in 30 s.", counts down, and offers Retry and Close. The wait uses none of the
  ten tries of an ordinary outage. Only a 404 makes the terminal one that no longer exists; after the hour the overlay
  says "Connection lost" with Retry. When the question gets no usable answer, a session listed as `detached` is waited
  for in the same way.
- **Closing a terminal.** When the end could not be scheduled, the notice is "<name> is still running" with "DeckTerm
  could not schedule its end. Open it from Sessions and close it again." When the session had already ended, it is
  "<name> closed" with "It had already ended." A scheduled close keeps its words.
- **Sessions.** A row with `endFailed` says "Could not be ended yet. DeckTerm is trying again." in place of the
  countdown.
- **A session ended for being idle.** The overlay says "This session was ended because nothing happened in it for a long
  time." and offers New Terminal and Close.
- **End in Settings, Users.** A failed End shows the sentence for its reason and the session stays in the list. Two
  details have a sentence of their own. `revocation_unproven`: "This session belongs to a person whose access was taken
  away, and the stop of their programs is not proven yet. Ending this one session cannot prove it. To repeat the stop,
  press Disable (or Disable again) for that person in the Users list." `account_unavailable`: "This session could not
  be ended: it runs as a Unix account that is not this person's linked account now, so DeckTerm has nobody to act as.
  Give the person back the link to that account and end it again, or stop its programs on the server." For every other
  detail the page of the owner of a server with per-user isolation adds: "If it keeps failing, disable the person or
  suspend their Unix account link; that stops everything they run through DeckTerm." When another view keeps the
  session, the notice is "Terminal closed" with "Its session is still open in another view."
- **The sessions list in Settings, Users.** It has every running session. One that no terminal in the server's memory
  belongs to is shown as "Not connected" with what its row holds, and it can be ended like any other. Nothing is asked
  of tmux or the root helper for the list. Refresh reads the people as well as the sessions.
- **Taking access away in Settings, Users.** While the server stops the sessions, the pressed button says "Stopping…"
  and the row's access buttons are off. When not everything is proven stopped, a warning stays in the person's row
  until it is dismissed or a later action settles it; one that names sessions also goes when the list of people counts
  no running session of that person any more. It says: "<name> is disabled, but <n> of their sessions could
  not be stopped and may still run." After a Suspend it begins "<name> can no longer open terminals". With no session
  kept it says "but DeckTerm could not prove that everything they ran has stopped." The last sentence says what
  follows:
  - "DeckTerm keeps trying." when `retry` is `automatic`;
  - "Press Disable again to retry." for a disabled person;
  - "Disable the person to stop everything they run." after a Suspend of a person who is not disabled;
  - "Reactivate the link and press Suspend again to retry." after a Suspend of the owner's own link.
- **A disabled person with running sessions.** The row says "<n> of their sessions may still be running." and has
  "Disable again" beside Enable. It asks "Try again to stop everything this person still runs? They stay disabled." and
  sends the disable again.
- **The audit trail.** A row for a session that could not be ended says why in a sentence, and names the timer or "the
  clean-up of linked views that are no longer open" when nobody asked for the end. A session that was left behind
  (section 10) reads "DeckTerm stopped its session, which was still running after the terminal had ended". The Result
  column says "Failed" for a change that was allowed and then failed, and for a session that could not be stopped when
  its person's access was taken away. The filter for the result goes by the decision the row was written with.

## 9. The record of a linked view's session

A linked view uses another terminal's tmux session, so its session cannot be worked out from its own id. Migration 16 adds
the table `terminal_linked_views` for that: the view's terminal id, the terminal it was opened from, the name of the tmux
session, and the time. A view of a view gets the session of the first terminal.

Opening a linked view writes its session row and this record in one transaction, with and without per-user isolation:
both are there, or neither. When they cannot be written, the view is not opened (section 4) and the terminal it was
opened from goes on. An end reads the table to find a view's session and to see whether another active view uses it;
without a record it uses the session name of the open terminal. The session list names a view's session from the record
as well (`sharedSessionKey`), also when no terminal belongs to the view.

The record is not a binding: it says nothing about a person or an account, and it never lets a session be given back
after a restart. The retention job deletes a record in one transaction with its ended session row. The table is new and
no existing table changes, so an older release runs on the same database and ignores it. A start with tmux deletes the
records whose session row is gone.

## 10. At a start, and when a session is opened again

When the server starts, it holds no terminals, only rows. It judges each active row: the session is attached again, or
the row ends, or the row stays active because nothing is proven. A row that the start did not get to in its time
(`DECKTERM_STARTUP_TMUX_TIMEOUT_MS`) stays active. The same rules apply later when somebody who may open an active
session that no terminal belongs to asks for it, by opening its page or by reading their session list. This section is
about a server that runs with tmux; without tmux every active row ends at a start (section 12).

**A linked view is never opened again**, with and without per-user isolation. While another active row or another open
terminal uses its tmux session, only the view's row ends. When nothing else uses it, the session is stopped first and
the row ends on proof. A stop that is not proven leaves the row active; it can be ended by hand, and the server tries
again (section 5). A page that asks for the view gets 503 `session_unavailable` while the row is active, and 404 after
that. Among the requests, only one of somebody who may open the view starts its end.

**Without per-user isolation:**

- A row whose session is proven missing ends. When tmux gives no answer, the row stays.
- A session that is there is attached again, except a disabled person's. The look for the sessions of disabled people
  ends that one (section 5).
- A session that was started under per-user isolation runs in a person's own server. The shared server is asked nothing
  about it, and its row stays active, at a start and when somebody asks for it.
- A session in the shared server whose own row has ended, and that no terminal and no active row uses, is stopped at a
  start as section 2 says. A stop that is not proven is logged, and the next start tries again.

**Under per-user isolation** a session is given back only when it passes every check in section 9.4 of
`docs/security-model.md`. These rows are never given back, and each ends only once its stop is proven (section 12 names
the exceptions):

| Row | What is stopped first |
|---|---|
| A session with no record of its creation (a binding) | the unit of that terminal, through the root helper; then its tmux session, as the account the person is linked to |
| A session whose binding names another session, person or account, or no creation time | its tmux session, as the account the person is linked to |
| A linked view | its tmux session, when nothing else uses it. A start decides the person's other sessions under isolation first |
| A session or a linked view opened before isolation was switched on | its tmux session in the shared server |

- The tmux session of the first two kinds goes on while a linked view uses it; then only the row ends.
- The stops in a person's own server wait for other actions on the same Unix account. While the person's access is being
  taken away they leave the row alone.
- A stop that is not proven leaves the row active and writes a log line. The row can be ended by hand. The stop is tried
  again when somebody who may open the session asks for it, at the pace of section 5, and at the next start.
- A row that ends in this way gets one `session.reconcile_denied` audit row. For a linked view its `detail` is
  `linked_view`.
- When the person is disabled, their link is suspended or their account has changed, their access is taken away instead
  (section 6).
- When the link was removed and made again for the same account, the row ends without a stop. The next look for
  left-behind sessions, described below, stops its session.
- Every other case is in the table of section 5.4 of `docs/plans/2026-12-12-isolation-survives-restart-design.md`.

**Sessions that were left behind.** Under per-user isolation a tmux session can run on in a person's own server although
its row has ended. No active row names it, so nobody could open or end it. Each start looks for such sessions once,
after the port is open, and neither the start nor a request waits for that. It looks at the server of every person who
is enabled, has an active link and whose Unix account passes the usual check. A session is stopped only when all of this
holds, and it is asked again right before the stop:

1. the root helper proves the server, as for giving a session back;
2. the session has exactly the name made from the id of an ended row, and that row is this person's and ran as the
   account their active link names;
3. no terminal, no active row and no active linked view uses it;
4. it was created at the time the row's binding says, if the row has a binding.

No row changes. Each stopped session gets one `terminal.end` allow row with the reason `session_left_behind` and the
session's name. The row is written under the name of the session's person, although DeckTerm acted by itself. A stop
that is not proven is logged and tried again at the next start. A stop that gets no answer ends the look at that
person's server for this start, and at most 20 sessions of one person are asked to stop at one start. A session with a
name of this DeckTerm but without any row is only counted in the log line.

## 11. Where the rules are tested

| Rule | Test file |
|---|---|
| Proof per kind of session, time limits, the pace of the tries, log lines | `backend/services/session-stop.test.ts` |
| End against a real tmux server that is silent or unreachable, a terminal and its view closed together, the attach answer; taking access away on the shared server and the later tries | `backend/attach-exit-liveness.test.ts` |
| Person's own server, whose account is asked, held sessions, the idle and detached timers, the exit of an attach client; pages closed before the first stop, a page that reconnects meanwhile | `backend/brokered-attach-exit.test.ts` |
| The field `revocation` with and without isolation, terminals without tmux, the audit rows of sessions that are kept | `backend/foundation-isolation-revocation.test.ts` |
| Running sessions counted per person; the row of a session without a terminal | `backend/foundation-users.test.ts`; `backend/services/admin-policy.test.ts` |
| A disabled person gets no list of terminals | `backend/brokered-attach-exit.test.ts`; `backend/attach-exit-liveness.test.ts` |
| Answers of DELETE and its audit rows, sessions without a terminal | `backend/foundation-admin-see-and-end.test.ts` |
| The timer for closed tabs, its tries, four at once, Resume data, close-later and Restore by row | `backend/foundation-agent-resume.test.ts` |
| The due deadlines and the sessions of disabled people read from the rows | `backend/foundation-c1.test.ts` |
| 503 `session_unavailable`, the 2.5 seconds, the limited lookup warning | `backend/foundation-isolation-restart.test.ts` |
| A linked view: its record, the refusals while it opens, the exit of its attach client | `backend/attach-exit-liveness.test.ts`; `backend/brokered-attach-exit.test.ts` |
| A start and a session that is asked for again without isolation: linked views, sessions started under isolation, sessions whose row has ended, disabled people | `backend/attach-exit-liveness.test.ts` |
| The same under isolation: rows without a usable binding, linked views, sessions opened before isolation, sessions left behind | `backend/foundation-isolation-restart.test.ts`; the decisions alone in `backend/services/isolation-adoption.test.ts` |
| Taking access away when DeckTerm finds by itself that it is gone | `backend/brokered-attach-exit.test.ts` |
| The table for linked views and its prune | `backend/foundation-schema-rollback.test.ts`, `backend/services/foundation-c1-multisession.test.ts`, `backend/services/retention.test.ts` |
| The 55 seconds and the suspend's time; the log lines' texts | `backend/services/slow-answers.test.ts`; `backend/failure-log.test.ts` |
| The page: waiting and the idle sentence; notices and list rows; refusals; End, Disable again and the warnings in Settings, Users; the audit trail | `web/reconnect-classify.test.js`; `web/session-actions.test.js`; `web/access-denied.test.js`; `web/users-admin.test.js`; `web/audit-trail.test.js` |

## 12. Limits that stay

- Under isolation an End trusts the answer of the person's own tmux server, which that person controls. Only taking the
  person's access away proves that everything they run through DeckTerm has stopped.
- "Stopped" means that the tmux session, or the terminal's own program, is gone. A program that detached itself from it
  (with `setsid`, for example) survives an End.
- Without tmux a session is a child of the server's own process. A row that no terminal belongs to then has nothing the
  server could find, so it is ended without a stop. An End of a session under per-user isolation is the exception: there
  the root helper is asked. A start without tmux ends every active row without a stop, also under isolation; the
  terminal line of such a session closed when the server stopped.
- A linked view does not come back after a restart. When it was the last to use its session, what ran in that session is
  ended with it.
- A linked view that a release before 1.0.0-rc.20 opened has no record of its session (section 9). At the first start of
  a newer release its row ends without a stop, because the session name made from its own id never existed. The session
  it showed is then judged like any other: attached again while its own row is active, and stopped when that row had
  ended and nothing else uses it.
- Under isolation a row ends without a stop of its tmux session when its person has no link to a Unix account any more,
  or the link names another account than the one the session ran as: DeckTerm has no account to act as. What still runs
  there has to be stopped on the server. This can arise when isolation was off, the link was removed, and isolation was
  switched on again. When the link names that account again, a later start finds the session as left behind.
- When another tmux server than the one the root helper started answers on a person's socket, the row ends and that
  server is asked nothing. What the person's first server still runs stays inside their account and its limits until
  their access is taken away.
- The look for left-behind sessions needs the ended row. The retention job deletes old ended rows together with their
  bindings, and a session whose row is gone is only counted, never stopped.
- Under isolation a session's name carries `TMUX_SESSION_NAMESPACE`, which by default is made from `PORT`. After a
  change of either on the same state folder a start asks for the session under the new name, finds none and ends the
  row without a stop of the session that runs under the old name, and the look for left-behind sessions reads only
  names of the new value. End the sessions before such a change; afterwards only a stop of the person's tmux server
  or a reboot ends them.
- When the root helper cannot tell whether a session is still there, a failed stop stays failed, also when the session
  was already gone.
- The count of failed tries is kept in memory and forgotten at a restart. A closed tab's deadline is in its row, and
  a disabled person's sessions and linked views are found by their rows, so these ends are then tried at once.
- A failed stop of a terminal without tmux has already closed its terminal line, so the terminal that stays shows
  nothing new. It can be ended again.
- When a person is enabled again after a stop that was not proven, a session kept for that reason can be ended once
  DeckTerm has judged it again, which the person's session list asks for, or after a restart.
- With isolation off, a session that was started under isolation is not ended by taking its person's access away, by the
  timers, by a start or by an End, and `keptSessions` does not count it. Settings, Users counts it while its row is
  active, so a disabled person's row can say that a session may still be running although "Disable again" does nothing
  for it in this mode. With isolation on again, disabling the person once more asks for the stop of their own tmux
  server, when they have a link to a Unix account, and ends the rows on that proof.
- Nobody can mark a session as ended by hand when its stop is not proven, and there is no button that forces an end. For
  a session that will not stop, an administrator presses End again first. With isolation on, the next step is to disable
  the person or suspend their link: that stops everything they run through DeckTerm, and a stop that is not proven is
  reported. With isolation off, the next step is on the server: end the process in the session's pane, or restart the
  shared tmux server, which ends everybody's sessions.
