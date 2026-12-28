# A turned-off account: one answer in front of every route (delivery record)

The rules first, then who gets what, the limits that stay, and the tests that hold the rules (section 9). This record
covers the requests of a person whose account is turned off, what their open page does, and the order of checks when
anybody opens a terminal. What becomes of the person's running sessions is in
`docs/plans/2026-12-24-session-end-proof.md`, section 6.

## 1. What this is

An owner or administrator turns a person's account off with Disable in Settings, Users. The server ends the person's
sign-ins, terminals and connections. It also answers every further request of that person in one place, in front of all
routes, so that no route has to remember the question, a new one included.

Words used here: the **early answer** is that one check in front of the routes; a **turned-off person** is one whose
account is disabled; the **open list** is the few addresses that still answer them; a session is **brought back** when
the server attaches a recorded, running session to a terminal in its memory again.

## 2. The rules

1. **Every `/api` address refuses a turned-off person** with 403 `user_disabled`, registered or not, before a body is
   read, an upload takes its transfer slot or a route runs. Only the open list (section 3) answers. The routes keep their
   own checks right before a side effect, for an account that is turned off while a request is under way. The
   `/api/host/*` routes are no exception: such a person gets the 403 also where others get the summary's quiet answer
   `{"enabled": false}` or the 404 of a monitor or of services that are off.
2. **The audit trail records the refusals** as `account.refused`, at a limited pace (section 4).
3. **A test-run cookie that is not accepted is refused by every `/api` route but the health answer**, whoever sends it.
   Such a cookie counts only in the development setup of the browser tests. `GET /api/stats` and `GET /api/host/summary`
   can answer without asking who somebody is, so they look at the cookie first.
4. **The page says it once and stops asking** (section 7).
5. **Opening a terminal asks for permission first.** The turned-off check and the attach decision come before a recorded
   session is brought back, and permission is asked again after that wait (section 5). A turned-off person gets 403 for
   every terminal id, known or not. A request of somebody without the right brings no session back and ends no linked
   view. An upgrade waits at most 8 seconds for a session to come back, the page's question why its socket was refused
   2.5 seconds; then the answer is 503 `session_unavailable`, and the attempt goes on.
6. **Under per-user isolation, connecting to a terminal in memory looks the person's Unix account up first**, with the
   same six lookups a file request makes. When the account has changed or no longer meets the rules, the terminal is not
   attached and the person's access is taken away. When the account cannot be checked, the answer is 503 and nothing is
   ended. A sign-in that DeckTerm did not check itself is refused before any lookup, and brings no session back.

## 3. The early answer and the open list

| Address | Open | Why |
|---|---|---|
| `GET /api/health` | always | the deploy, the installer, the doctor and the page's release check read it |
| `GET /api/foundation/status` | always | the page learns from it that the account is turned off; it names no folder to such a person |
| `GET /api/auth/me`, `POST /api/auth/logout` | with company sign-in only | who is signed in, and signing out |

The method and the path have to match exactly; a HEAD request counts as the GET that answers it. With company sign-in
the session check stands in front of the early answer. Turning an account off ends its sign-in sessions, so such a
person usually gets 401 there, also from the status.

The early answer asks in this order:

1. Is the address on the open list? Then the request goes on to its route.
2. Is the development bypass (`DECKTERM_LEGACY_NO_BOOTSTRAP`) in force? Then nobody is looked up.
3. Who is it? The lookup only reads: it changes no person and no login, and all its reads see the same state of the
   database. A request without an identity, with an identity conflict or of a login without a person goes on to its
   route, which has its own answer for it.
4. Is this person's account turned off? Then the answer is 403, and no browser or edge keeps it.

When the person cannot be looked up, the answer is 500 and no route runs.

## 4. The audit row and its pace

| Field | Value |
|---|---|
| `action` | `account.refused`; the audit page calls it "Use a turned-off account" |
| `resource_type` | `route` |
| `resource_id` | the route's pattern, such as `POST /api/terminals/:id/resize`; `/api/ (no such route)` for an address without a route |
| `decision`, `reason` | `deny`, `user_disabled` |
| `data_json` | `suppressed`: the refusals since the row before; `id`: the value of the first parameter in the address (an id or a name), if the pattern has one, at most 128 characters |

- A refused change has one row per person and route in 10 minutes. All refused reads of a person share one row an hour,
  because an open page asks for its lists again and again.
- Refused tries to open a terminal have the action `terminal.attach` and the terminal's id (at most 128 characters).
  They share one row per person in 10 minutes, with the same `suppressed`.
- The pace is kept in memory and forgotten at a restart. It holds one small entry per person and route.
- When the row cannot be written, or the database cannot be taken for it, the refusal stands, the server logs a line
  that begins `[account]`, and the next refusal tries again.
- A check inside a route, or the one right before a socket opens, writes its own row without a pace.
- Every deny row about opening a terminal keeps at most the first 128 characters of the terminal's id.

## 5. The order of checks when a terminal is opened

An upgrade of `/ws/terminals/:id` and the page's question (a POST to the same address) go through the same checks. An
upgrade that is refused answers with its status and a short plain text. The reasons named here and in section 6 are in
the JSON answer to the question.

1. The origin rule: 403.
2. The sign-in: 401.
3. An identity that two people claim: 403 `identity_conflict`.
4. A turned-off account: 403 `user_disabled`. Nothing about the terminal has been looked up at this point.
5. A server without an owner: 403 `bootstrap_required`.
6. Something to open: a terminal in memory or, when DeckTerm runs with tmux, an active row. Else 404.
7. The attach decision: 403 with its reason. Then, whether the access of the session's person is being taken away at this
   moment: 503.
8. Under per-user isolation, the sign-in: one that DeckTerm did not check itself gets 403 `actor_source_untrusted`, whether
   the terminal is in memory or its session would have to be brought back. Then, for a terminal in memory, the Unix
   account (section 6).
9. Without a terminal in memory, the session is brought back. An upgrade waits at most 8 seconds for it, the question 2.5.
10. After that wait the server looks again at the terminal and the row it holds. Without a terminal and without an active
    row the answer is 404. Else step 7 again: somebody who lost the right meanwhile is refused.
11. Still no terminal: 503 `session_unavailable`. The attempt goes on, and the next try joins it or finds the terminal.

The question ends here with `{"ok": true}`. An upgrade writes its allow row, cancels a scheduled close, looks once more
whether the account is turned off, and opens the socket. The development bypass skips steps 4 and 5.

## 6. Who gets what when opening a terminal

| Who asks | Answer |
|---|---|
| The person whose session it is | it opens, after it has been brought back if need be; 503 while it cannot be brought back |
| A person with a `terminal.attach` grant, or an owner or administrator, on a terminal of nobody | the same |
| Anybody else on somebody's terminal, owners, administrators and people with a grant included | 403 `foreign_person_terminal` |
| Somebody with no right at all, on a terminal of nobody | 403 `missing_capability` |
| A turned-off person | 403 `user_disabled`, for every id |
| Under isolation, a person whose link is suspended, missing, or names another account than the terminal runs as | 503. For a terminal in memory nothing is ended and no audit row is written; a session that has to be brought back is judged first (`docs/plans/2026-12-24-session-end-proof.md`, sections 6 and 10) |
| Under isolation, a person whose account has changed or no longer meets the rules | 503. The link is suspended and the person's access is taken away; 404 once the stop of the session is proven |
| Under isolation, a person whose account cannot be checked | 503. The link, the session and the pages that are already open stay |
| Anybody whose account is on, for an id that has ended or was never recorded | 404 |

For a changed account on a terminal in memory the audit trail gets one `terminal.attach` deny row with the reason, and
the rows of taking the access away have the reason `os_mapping:<reason>`. The answer does not wait for the stop. A lookup
that failed leaves a log line, at most once a minute per person and reason, and no audit row. When a terminal in memory
has no session row, that row is recorded before the account is checked, whatever the check says.

A sign-in that DeckTerm did not check itself uses no terminal that runs as a person's Unix account: 403
`actor_source_untrusted`, with a `terminal.attach` deny row. It is refused before a session is brought back, so nobody is
asked about the session or the account. A session that is brought back for anybody else is judged by the same lookup, and
the account is not looked up a second time.

## 7. The page

- With Cloudflare Access or the tunnel sign-in, the page shows one card when no terminal is open, and one notice when
  some are. Both say "You cannot use DeckTerm right now" and "Your DeckTerm account is turned off. The DeckTerm owner or
  an administrator can turn it on again in Settings, Users; then sign in again.", with the button "Reload page".
- The notice cannot be closed. The terminals' last output stays readable, without an overlay.
- When the account is turned off, the server closes the person's terminal sockets with the code 4403 and the reason
  `user_disabled`. The code says why; nothing is written into the terminal. The page then reads the status before it
  connects again. When the answer has not ended after 8 seconds, it connects again as after any other close.
- A refusal alone never closes a working page: on 403 `user_disabled` the page reads the status, and only that answer
  decides.
- From then on the page stops asking the server and reconnecting. Every poll asks one flag first, `callerAccountOff()` in
  `web/access-denied.js`. Only the check for a new release, which reads the health answer, goes on.
- Once it knows, the page writes no setting either: a change made meanwhile is shown, but neither sent nor kept for
  later. The page start writes none before it knows either: when the first read of the settings is refused, every write
  waits until an answer says whose settings they are.
- The New buttons are disabled, the plus included. What a person asks for in another way sends nothing either: a new
  terminal from the palette or by the keyboard shortcut, a linked view, an operator, a session from the Sessions list, the
  Agents panel, a push message or Undo, Settings and Files. Such a press leads to the card or the notice; on the card the
  button takes the focus. The same holds for Git and every press in an open Git panel, and for the close of a terminal's
  tab: the tab goes, and its session stays as it is. The Sessions list says the sentence instead of asking.
- Settings that are open when the page learns of the account are closed, because a change there would not be saved, also a
  Settings tab that IDE mode keeps while the terminals are shown. In IDE mode no editor tab of an earlier visit is
  opened again, a saved Settings tab included.
- What the page cannot read any more does not stay as if it were of now: the CPU, RAM and disk figures and the counts of
  sessions are hidden, as the GPU group is, and the lists of sessions are greyed. The browser tab's title and the app
  icon's badge show no number of waiting sessions. The Git panel, the IDE's Source Control and Files show the sentence
  instead of asking. An open Monitor asks nothing more and ends as after a refusal, and the command palette offers no
  branches and no files.
- The flag stays until the page is loaded again and is stored nowhere. A reload brings everything back once the account
  is on again.
- With company sign-in the server signs such a person out, and the page says that their sign-in has ended.

## 8. Limits that stay

- With Cloudflare Access or the tunnel sign-in, a turned-off person who still passes the sign-in in front of DeckTerm can
  load the page's public files, the health answer and the status answer. The status holds their own id and role, the fact
  that the account is off, and general facts about the server. With company sign-in only the health answer and the
  sign-in pages with their files stay open.
- The early answer looks at the start of a request. A request that is already under way when the person is turned off is
  stopped only by the checks right before its side effect.
- Refusals are recorded at a limited pace, which is forgotten at a restart. The last refusals of a burst are counted only
  when another one follows.
- Under isolation, a page that is already connected when its Unix account is changed or removed outside DeckTerm stays
  connected until its next connection, its person's next checked request, a revocation in DeckTerm or a restart. No timer
  looks at the account. To end it at once, disable the person or suspend the link.
- Each connection to a terminal in memory makes six account lookups under isolation, one after another, and the server
  answers nobody while they run: about 3 ms with local accounts. A page with ten terminals makes sixty; with an account
  directory that takes 50 ms per lookup, a reload of ten terminals holds everybody up for about 3 seconds. A lookup that
  hangs costs 3 seconds once and is then not started again for 10 seconds.
- A session that takes longer than 8 seconds to come back is answered 503 once or more while the attempt goes on, and the
  page tries again, once or twice after 3 seconds and then with 30 seconds between such tries. Bun's own 10-second limit
  does not end an upgrade (seen with Bun 1.4.5: still waiting after 20 seconds); DeckTerm's 8 seconds do.
- A signed-in person who knows the id of somebody else's session can tell an active session (403) from one that has ended
  or never existed (404).
- `GET /api/stats` does not look at an identity conflict; the sign-in in front of it is its protection.
- The early answer opens the database for every `/api` request that carries an identity, except on the open addresses, so
  with a broken database light routes such as `GET /api/stats` answer 500 as well.

## 9. Where the rules are tested

| Rule | Test file | Test |
|---|---|---|
| 1: every route | `backend/foundation-disabled-gate.test.ts` | "every registered route refuses a turned-off person, before it reads a body; only the open ones answer"; "an address without a route, another method on an open address and one that only looks open are refused too" |
| 1: who goes on to the routes | the same | "an enabled person, a login without a person, two claims on one login and a token that names nobody get the routes' own answers"; "a person who cannot be looked up is not let through: the answer is 500" |
| 1: the lookup only reads | the same | "asking who somebody is changes no person and no login: on routes that never ask, and on an address without a route"; "the lookup that only reads finds the same person as the one the routes use, for every kind of login"; "the lookup that only reads sees one state of the database, also when another process gives the login its issuer meanwhile" |
| 1: a request under way | the same | "an account that is turned off while a request is under way is refused by the route's own check, with its own row" |
| 1: company sign-in | the same | "with company sign-in a session of a turned-off person is asked to sign in, as before; an account turned off right after that check is refused by every route but the open ones" |
| 1: the open list and the order of the questions | `backend/services/disabled-person-gate.test.ts` | the groups "what stays open to a person whose account is turned off" and "the decision" |
| 1: the host monitor | `backend/host-monitor-api.test.ts` | "a turned-off administrator is told nothing by the summary"; "in the one-person tunnel mode a turned-off person is refused on every host route, and a login that is nobody's reads them as before" |
| 2: the rows and their pace | `backend/foundation-disabled-gate.test.ts` | "a refused change has one row per person and route in 10 minutes; the next row says how many came in between"; "all refused reads of a person share one row an hour, however often a page asks"; "a row that cannot be written is one line in the log; the refusal stands, and the next one has the row"; "the rows of a refused change and of a refused read keep an id of 128 characters whole and cut a longer one there" |
| 2: names and pace alone | `backend/services/disabled-person-gate.test.ts` | the groups "how a refused request is named" and "the pace of the rows" |
| 2: the words of the audit page | `web/audit-trail.test.js` | "a request of a person whose account is turned off: plain words, the route it asked for, and account. among the suggestions" |
| 3 | `backend/foundation-disabled-gate.test.ts` | "with a test-run cookie that is not accepted no registered route answers but the health answer, whoever asks"; "the routes that tell everybody the same refuse such a cookie like the others do, with no audit row, and answer without it" |
| 4: the notice, the card and the stop | `web/refusal-surfaces.test.js` | "with terminals open, a turned-off account gives one lasting notice, however many requests are refused"; "with no terminal open, a turned-off account gives the card, and the card asks nothing"; "a refused request alone closes nothing: the status answer decides"; "a status read without an end is given up: the terminal goes on as with an unknown answer, and a later close asks again"; "every poll of the page asks the server nothing while the account is turned off"; "a turned-off account ends a terminal's reconnect, and nothing opens it again on this page"; "company sign-in keeps its own way: no status read, no card, no notice" |
| 4: the flag, the event, the card, the task list, push | `web/access-denied.test.js`; `web/api-client.test.js`; `web/workspace-launcher.test.js`; `web/tasks-view.test.js`; `web/push-notifications.test.js` | "the account flag starts off and takes only true"; "a 403 user_disabled answer is announced as a turned-off account, no other answer is"; "planLauncherSetup: a person whose account is turned off gets one card with Reload page"; "the Tasks view poll asks nothing once the person's account is turned off"; "a refused configuration (403) is unavailable for this account, not an error" |
| 4: no setting is written | `web/refusal-surfaces.test.js`; `web/settings-store.test.js` | "the page start writes no setting for a turned-off account"; "a turned-off account: no setting is sent, none is kept, and no caller sees an error"; "a refused first load (401 or 403): writes wait until an answer names whose settings they are" |
| 4: what a person presses, and what is shown | `web/refusal-surfaces.test.js` | "nothing the person presses sends a request while the account is turned off, and each press leads to the one card or notice"; "a press while the account is turned off gives the card's button the focus, and adds no second notice"; "Settings that are open when the page learns of the account are closed: a change there would not be saved"; "the Sessions list of a turned-off account says so and asks nothing"; "a press in an open Git panel sends nothing while the account is turned off, and the panel's own reads show the sentence"; "the GPU group asks nothing while the account is turned off, and goes as after a refusal"; "the browser tab's title counts nobody who waits while the account is turned off"; "the app icon's badge goes with the count in the title while the account is turned off"; "the open Monitor asks nothing while the account is turned off, and gets the refusal the server would give"; "a Settings tab that IDE mode holds while the terminals are shown is closed too, and does not come back with it"; "from the moment the page knows of the account the load figures and the counts are hidden, and the lists of sessions are greyed" |
| 4: Files and the command palette | `web/file-explorer.test.js`; `web/command-palette.test.js` | "a folder is not read while the person's account is turned off: the list says why, as after the server's refusal"; "the palette reads no branches and no files while the account is turned off, and keeps none from before" |
| 4: the close of the sockets | `backend/attach-exit-liveness.test.ts`; `backend/brokered-attach-exit.test.ts`; `web/reconnect-classify.test.js` | "the pages of a person who is disabled close with 4403 user_disabled, on their own session and on one of nobody, and nothing is written into the terminal"; "the pages of a person who is turned off close with 4403 user_disabled, and nothing is written into the terminal"; "app.js: a socket closed with 4403 asks for the status first; an account that is off ends it, another answer reconnects" |
| 5: permission first, without isolation | `backend/attach-exit-liveness.test.ts` | "a caller without a right, and a disabled person, bring no session back: tmux is asked nothing about it, and its person opens it"; "a session of no person is brought back for an administrator and for a person with a grant; who loses the right meanwhile is refused"; "the request of somebody who may not open a linked view does not end it; its person's own request does" |
| 5: permission first, under isolation | `backend/foundation-isolation-restart.test.ts` | "a caller without a right starts no restore: 403 at once, nobody is asked about the session and its row stays as it is"; "a disabled person gets 403 for every terminal id, known or not, and nobody is asked; their tries share one audit row in 10 minutes"; "permission is asked again after a restore that was waited for: a person who is disabled meanwhile gets 403" |
| 5: the two waits | the same | "a socket waits for a restore longer than the page's question does, and less than Bun gives an ordinary request"; "a socket does not wait for a server that stays silent: 503 at its limit, and the restore it left running still opens the terminal"; "a slow restore that ends within the socket's limit opens the terminal, also when the page's question was answered before" |
| 5: what the server holds after the wait | `backend/brokered-attach-exit.test.ts` | "a session whose attach client exits at once is not opened: 503 while its row is active, and 404 without a new row when the row is gone" |
| 5: the length of the id in the rows | the same | "every refusal keeps the terminal id only up to its first 128 characters in the audit trail" |
| 6: a changed account | the same | "the uid of a person's Unix account has changed while their terminal is open: a socket is refused, the link is suspended and the session is stopped" (and the same for the page's question); "while the stop for a changed account is not proven, the person's pages get 503 and nobody is asked again" |
| 6: an account that cannot be checked, another link, who causes a lookup | the same | "a person's Unix account cannot be checked: 503 for the page that connects, while the link, the terminal and the pages that are open stay; it opens once the lookup answers"; "a terminal in memory is not attached while the person's link is suspended or names another account than the terminal runs as; nothing is stopped or written"; "somebody without the right to open a terminal causes no account lookup, and a session that is brought back is looked up once"; "a sign-in that DeckTerm did not check itself attaches no terminal that runs as a person's Unix account" |
| 6: the sign-in before a session is brought back | the same | "a sign-in that DeckTerm did not check itself brings no session back: 403, and nobody is asked about the session or the account"; "a sign-in that DeckTerm did not check itself gets 403 also for a session that cannot be brought back now, where a checked one gets 503" |
| 6: without isolation the kind of sign-in refuses nobody | `backend/attach-exit-liveness.test.ts` | "without per-user isolation the kind of sign-in refuses nobody: the development person's session is brought back for its socket" |
| The log lines | `backend/failure-log.test.ts` | the table of the failure lines |
