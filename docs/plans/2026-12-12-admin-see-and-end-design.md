# An administrator sees and ends, but never reads or types: design

Design for one security slice, 12 December 2026. Audit item M10 of `docs/audits/2026-12-11-project-upgrade.md`
(part (c), line 329). Branch: `feature/admin-see-and-end` from `dev`. Implementation plan:
`docs/plans/2026-12-12-admin-see-and-end.md`. Nothing in this document has been built or run; every claim about
today's behaviour was read in this tree at commit `a68f264`.

## In plain words

Today a DeckTerm administrator can open any colleague's terminal, read everything on its screen and type into it.
The owner decided that on the company server an administrator may only see the list of sessions and end one. This
design makes that true inside DeckTerm with one change at the single place that decides terminal access, plus two
small closures around it: an administrator can no longer give themselves (or a second account) a grant to someone
else's terminal, and a new admin list shows who runs which agent since when, without any terminal content. On the
owner's own one-person servers nothing changes, and a start-up count proves it before the rule lands.

The biggest limit: this is a wall only when per-user Unix accounts are switched on (`DECKTERM_OS_ISOLATION=1`),
which the owner already chose for the company server. Without them every shell runs as the same Unix account, and
any shell can reach every other session behind DeckTerm's back. A person with root or the DeckTerm service account
on the machine can always read every session; no application rule can change that.

## Names used here

- **Person**: a row in the `users` table (roles `owner`, `admin`, `member`). "Another person's terminal" means a
  terminal whose recorded owner (`terminal_sessions.actor_user_id`) is an existing user who is not you.
- **Terminal of no person**: a terminal whose recorded owner has no `users` row: legacy rows from before user rows
  existed, the development actor `anonymous` when it has no row, end-to-end test actors (`e2e-run:...`), the
  `tunnel` actor. These stay exactly as today.
- **Role bundle**: the rule that the roles `owner` and `admin` imply five capabilities on every resource, decided at
  check time (`backend/services/foundation-authorization.ts:27-46`).
- **Capability**: a named permission: `terminal.create`, `terminal.attach` (read the screen), `terminal.write`
  (type), `terminal.manage` (end, resize, schedule a close), `root.use` (use an allowed folder).
- **Grant**: a row in `scoped_grants` that gives one user one capability on one resource
  (`backend/services/foundation-state.ts:261-271`).
- **Attach**: opening the WebSocket `/ws/terminals/:id`, which streams the terminal's output and, in write mode,
  carries typing.
- **Linked view**: a second DeckTerm terminal attached to the same tmux session as an existing one
  (`POST /api/terminals/:id/linked-view`).
- **Isolation**: `DECKTERM_OS_ISOLATION=1`; each person's shells run under their own Unix account through the
  root-owned broker. **Trusted team**: `DECKTERM_TRUSTED_TEAM=1`, the declaration that lets a second person in
  without isolation (`backend/services/team-guard.ts:15-44`).
- **Audit row**: a row in `audit_events` (actor, action, resource, allow or deny, reason, data;
  `foundation-state.ts:236-246`).
- **See, end, read, type**: the four classes used below. See = metadata about a session. End = stop it. Read =
  anything taken from its output or screen. Type = anything that changes what runs in it or how it looks.

## 1. The decision

The owner was asked "Firemní server: smí správce psát do terminálu kolegy?" and chose the variant "Jen vidět, kdo co
spustil, a ukončit". The approved wording, verbatim:

> "Správce uvidí seznam sezení a může sezení ukončit; cizí terminál nečte a nepíše do něj. Postavím to s testy na
> vývojové verzi."

In English: an administrator sees the list of sessions and can end a session; they do not read another person's
terminal and do not type into it. Nothing wider is approved.

Today's behaviour is a recorded decision, not a defect: the July plan made `owner`/`admin` imply every capability
on every resource (`docs/plans/2026-07-03-b3-user-provisioning-roles-revocation.md:93-96`, commit `b2bf304` of
3 July 2026). The owner's answer of 11 December replaces that decision for terminal content.

## 2. Today: every way one person reaches another person's terminal

All checks for terminal content go through `authorizeTerminalSessionAccess`
(`foundation-authorization.ts:66-113`): a disabled user is refused (84-87), the recorded owner passes (93-95), then
the role bundle passes owner and admin on any terminal (99-101), then a grant on that terminal passes (102-111).
HTTP routes reach it through `requireTerminalSessionAccess` (`backend/server.ts:2538`, decision and audit row at
2607-2622); in the development bypass that helper only compares owners (2550-2558).

| # | Way in | Route or message | Check today | Class | Admin on another person's terminal today |
|---|---|---|---|---|---|
| 1 | Open the terminal | `GET /ws/terminals/:id` upgrade (`server.ts:13380`) | `authorizeTerminalAttach` (13486), audited (13489-13509) | read | allowed, `role_bundle` |
| 2 | Write mode on that socket | `mode` query, decided by `authorizeTerminalWrite` (13523-13544) | write capability | type | allowed, `role_bundle` |
| 3 | Screen history on attach | reconnect replay of the tmux pane and state events (`completeTmuxReconnectReplay`, `listTerminalEventsAfter` 6056-6061) | covered by #1 | read | allowed |
| 4 | Typing | WS `input` (13773), raw text (13799) and binary (13805) | write-mode socket; read mode drops them (13679-13705) | type | allowed |
| 5 | Resize from the socket | WS `resize` (13760) | write-mode socket | type | allowed |
| 6 | Scrolling the person's pane | WS `scrollback` (13736) and `touch-scroll`/`scroll-to`/`scroll-latest` (13721) | write-mode socket (read mode allows only `ping`, `resume-ready`: `backend/services/terminal-scroll-control.ts:45`) | type (moves the person's copy mode) and read | allowed |
| 7 | Live state frames | `terminal_state` broadcast to every socket of the terminal (`server.ts:875-895`) | covered by #1 | see (derived from output) | allowed |
| 8 | Taking the session over | `handoffTmuxSession` on attach (13596, 5406) sends the person's other browser a `session_handoff` | covered by #1 | type (displaces the person) | allowed |
| 9 | Cancel a scheduled close | WS attach clears the person's pending close (`cancelTerminalSessionTermination`, 13512) | covered by #1 | type | allowed |
| 10 | Linked view | `POST /api/terminals/:id/linked-view` (9608), source check `terminal.attach` (9627) | attach; under isolation also the same Unix account (9674-9685) | read and type (the new terminal is owned by the admin) | allowed without isolation; refused under isolation (`os_mapping_changed`) |
| 11 | Resize over HTTP | `POST /api/terminals/:id/resize` (10457) | `terminal.manage` (`foundation-authorization.ts:292-298`) | type | allowed |
| 12 | Schedule a close | `POST /api/terminals/:id/close-later` (10336) | `terminal.manage` (299-308) | end (delayed) | allowed |
| 13 | Cancel a scheduled close | `DELETE /api/terminals/:id/close-later` (10388) | `terminal.manage` | type | allowed |
| 14 | End | `DELETE /api/terminals/:id` (10418) | `terminal.manage` (285-291) | end | allowed, `role_bundle` audit row; also deletes the person's agent Resume data (10446, `forgetAgentResumeOnUserClose` 1085-1091) |
| 15 | Session list | `GET /api/terminals` (9711) | lists only the caller's own rows (9739, 9816) | see | not reachable: an admin sees only own sessions |
| 16 | User list | `GET /api/users` (7276) | `requireRole` owner/admin | see: live terminal count per person (7290; shown at `web/users-admin.js:253`) | allowed (count only) |
| 17 | Resume an ended agent | `POST /api/terminals/:id/resume` (9844) | own rows only; foreign answers 404 and audits `foreign_session` (9869-9887) | type | refused |
| 18 | Task messages into an agent terminal | `POST /api/tasks/:id/messages` (8503) | task owner only; terminal write only when `target.ownerId === ownerId` (8547) | type | refused |
| 19 | Pushes ("done", "needs you") | `notifyCompletionPush` (1953) | sent only to `term.ownerId` (1973) | read (attention text) | not reachable |
| 20 | Agents panel, Sessions sheet, quick replies, attention text, ports, recent tools | built from `GET /api/terminals` (#15) and the person's own socket | own rows only | read | not reachable |
| 21 | Operator sessions (started outside DeckTerm) | `GET /api/operators` (10131), attach (10175), blocked alert (`backend/services/operator-alerts.ts:192-221`) | folder access with the role bundle (10090-10101, 10158) | read and type | belong to no person; attach refused under isolation (10186) |
| 22 | Grants | `POST /api/grants` (7705) | `requireRole` owner/admin; a target admin or owner needs the owner (7754); team guard (7769) | back door to #1-#14 | see section 5 |

Outside DeckTerm's checks (read, not run):

| Way in | Evidence | With isolation off | With isolation on |
|---|---|---|---|
| A shell reaches the shared tmux server | one socket per instance under the state folder (`server.ts:681-684`) | every shell runs as the service account and can attach to any session | per-account socket folders, mode 0700, owned by the account (`scripts/broker/deckterm-broker:650-680`) |
| A shell reads transcripts | "Pipe logs are full terminal transcripts" in the state folder (`server.ts:685-687`) | readable by every shell (same account) | brokered capture folders are group-readable by the service group only; a mapped account may not be in that group (`backend/services/os-mapping-eligibility.ts:85-89`) |
| Root or the service account on the machine | `docs/security-model.md:31` | reads everything | reads everything |

## 3. The rule

### 3.1 Statement

For a terminal whose recorded owner is an existing person other than the caller, the role bundle no longer implies
`terminal.attach`, `terminal.write` or `terminal.manage`. It implies one new, narrower check, **end**, used only by
`DELETE /api/terminals/:id`. This holds for the roles `admin` and `owner` alike: the owner asked about "správce"
without knowing DeckTerm's role names, and on a shared server the sentence must hold for whoever administers it.

Unchanged:

- your own terminals (the owner short-circuit at `foundation-authorization.ts:93-95` comes first);
- terminals of no person (legacy rows, test and tunnel actors, operator views, which are owned by whoever opened
  them): the role bundle keeps all five capabilities there;
- `terminal.create` and `root.use` (folders), except the open question in section 9;
- the disabled check, which still wins over everything (84-87).

### 3.2 Where the rule lives

**What it is about**: the rule can sit in one function or be repeated at each route.

| Option | Plus in practice | Minus in practice |
|---|---|---|
| A. In `authorizeTerminalSessionAccess` only: after the owner check, look up whether the recorded owner is an existing user; if so, skip the role bundle and the grant for attach/write/manage | One place; every HTTP route, the WS upgrade, the write-mode decision and the post-open check `validateLiveSocket` (`server.ts:5772-5799`) already call it, so all of #1-#14 follow at once | Needs one more user lookup per check (an indexed primary-key read) |
| B. A check in each route | Each route can word its own refusal | Fourteen places; a new route forgets it; the WS and post-check paths need separate copies |
| C. Remove attach/write from the role bundle entirely | Smallest diff | Owners lose terminals of no person (legacy rows, test runs), which section 6 must keep |

**Recommendation: A.** It is the existing chokepoint, and the July plan already routed every surface through it.

### 3.3 End is not manage

`terminal.manage` covers four things today: end (#14), resize (#11), schedule a close (#12) and cancel a scheduled
close (#13). Only end is approved.

| Option | Plus in practice | Minus in practice |
|---|---|---|
| A. A check-only capability `terminal.end`: the owner of the row, the role bundle (on any terminal) and a `terminal.manage` grant pass it; only `DELETE /api/terminals/:id` asks for it; resize and both close-later routes keep `terminal.manage` and so stop at the person boundary | Exactly the approved sentence; no new grant vocabulary (`VALID_CAPS` at `server.ts:7759-7765` stays) | One more name in `FoundationCapability` and `getRouteCapability` |
| B. Keep `terminal.manage` whole for administrators | No change | Resize changes the person's screen and cancelling their close changes their session: both are "typing" in effect |
| C. A grantable `terminal.end` | Could later let a member end sessions | More surface nobody asked for |

**Recommendation: A.** Scheduling a close (#12) is also an end, but a delayed one that the person's own attach
silently cancels (#9); the administrator gets the immediate end only, which is what the owner approved.

### 3.4 Decision table after the change

| Caller | Own terminal | Another person's terminal | Terminal of no person |
|---|---|---|---|
| owner or admin | everything | see (new list), end | everything (as today) |
| member with a grant on the terminal | everything granted | nothing (section 5) | the grant (as today) |
| member without a grant | own only | nothing | nothing |
| disabled | nothing | nothing | nothing |

## 4. What "see" contains

A new route `GET /api/admin/sessions` (role-gated like `GET /api/users`, audited `sessions.list`) answers one row
per live terminal of every person, built by an allow-list serializer that reads only fields already held in memory.
It never triggers the runtime sync that `GET /api/terminals` runs per row (pane capture, pipe drain: `server.ts:9748-9765`,
6390-6417), so listing does not itself read anyone's screen.

| Field | Where it comes from | Shown | Why |
|---|---|---|---|
| Person (user id, display name, e-mail) | `terminal_sessions.actor_user_id` joined to `users` | yes | "kdo" |
| Started at | `createdAt` | yes | "since when" |
| Last activity | `max(lastActivityAt, lastOutputAt)` (`server.ts:5156`): timestamps of input and output, never their content | yes, rounded to the minute | lets the administrator judge whether ending is safe |
| Agent name (`claude`, `codex`, ...) | process tree of the pane (`server.ts:6399-6417`, `inferTmuxRuntimeState`) and shell-integration markers | yes | "co spustil" |
| Status badge: working, needs you, idle | `agentStatus` from the screen rules and `agentState` from output phases (`serializeAgentStatus` 5128-5136) | yes, as one of these values only | derived from output, but a fixed short list reveals no text; it is what tells an administrator not to end a session that is mid-turn |
| Running a command, last exit code | shell-integration markers in the output stream | running yes/no only; no exit code | yes/no is enough to judge an end; an exit code can hint at what failed |
| Folder | `cwd` | the allowed root's name only, never the path | see options below |
| Has someone attached | socket count (`getTerminalSocketStats` 5091) | yes/no | tells the administrator that the person is watching |
| Attention text, OSC title, progress text | `term.attention`, `agentOscTitle`, `agentOscProgress` (5154-5155) | never | content written by the program |
| Recent tools | `recentTools` (5153): tool names and summaries from output | never | content |
| Ports | `extractPortsFromScrollback` (`backend/telemetry.ts:505`) | never | read from scrollback |
| Scrollback, previews, quick replies | client side from the socket | never | content |
| Command line arguments | process table | never | can hold secrets |

**What it is about: the folder.**

| Option | Plus in practice | Minus in practice |
|---|---|---|
| A. Full path | Easiest to tell two sessions apart | Names client projects and private folders; under isolation it is a look into the person's home |
| B. The allowed root's name only | Enough to tell "which project area"; no path detail | Under isolation the root is the person's home, so it adds little |
| C. Nothing | Least exposure | Two sessions of one person with the same agent look identical |

**Recommendation: B.** The approved sentence names sessions, not folders; the root name is the least that still
separates sessions.

## 5. No back door through grants

Today an administrator cannot grant themselves anything: a grant whose target is an admin or owner needs the owner
(`server.ts:7752-7757`). But the hole is still open in three ways (read, not run):

1. An administrator invites a second identity they control as a `member` (`POST /api/users`; owner-only only for
   new admins) and grants it `terminal.attach` + `terminal.write` on a colleague's terminal (`POST /api/grants`
   accepts any `resourceType`/`resourceId` that is not `*`, 7737-7748).
2. An administrator grants a colleague access to a third colleague's terminal.
3. The owner can grant themselves anything (the owner-only branch does not apply to the owner acting), although the
   role bundle makes that moot today.

The grant check sits after the role bundle (`foundation-authorization.ts:102-111`), so with the rule in 3.1 a grant
would become the only way in, and these grants must not count.

**What it is about: terminal grants on another person's terminal.**

| Option | Plus in practice | Minus in practice |
|---|---|---|
| A. Remove: a grant of attach, write or manage on a terminal whose recorded owner is an existing person other than the grantee does not count, and `POST /api/grants` refuses to create one (reason `foreign_person_terminal`) or one on a terminal id that is not recorded (`terminal_session_not_found`) | Closes all three ways; no new table; existing grants stop counting without being deleted | Nobody can share a terminal with a colleague. No screen offers sharing today: the only way is typing a resource type into the admin form (`web/users-admin.js:204`), and members cannot call `/api/grants` at all |
| B. Only the terminal's own person may share it: a new table records who created each terminal grant; a grant counts only when its creator is the terminal's person | Keeps a sharing ability | New table, new rules, a sharing feature nobody has asked for; existing grants have no creator and would stop counting anyway |
| C. Keep grants, audit them | No change | The rule is empty |

**Recommendation: A (remove).** Remove ranks before simplify; sharing can come back as option B when the owner asks
for it as a feature. Grants on terminals of no person keep working, so the existing C1b tests of sharing on rows
without a person stay green (`backend/services/foundation-c1-multisession.test.ts:24-96` uses `user_owner`, which
has no users row).

**Grants that exist already.** Under option A they stop counting at once, in the check itself, and are not deleted
(deleting is irreversible, and counting them is enough). The start-up check of section 6 logs how many there are;
the owner can revoke them in the admin screen. Terminal ids are random per session, so such grants die with their
session anyway.

**Other ways checked:** resume (#17) and task messages (#18) already refuse other people; the linked view (#10) runs
its source check through the same function, so it is refused by 3.1; operator views (#21) are terminals of whoever
opened them.

## 6. Single-owner installs must not change

The owner's own servers run with one person. An owner reaches a terminal through the role bundle only when its
recorded owner is not his own canonical user id (`resolveCanonicalOwnerId`, `server.ts:1914-1923`).

| Kind of session | Recorded owner | Through the bundle today? | After the change |
|---|---|---|---|
| His own terminals in production | his user id (`bootstrapFirstAdmin` writes his actor id as the user id, `foundation-state.ts:2612`) | no, owner short-circuit | unchanged |
| Rows from before user rows existed, rows of `anonymous`, `tunnel` or a raw e-mail | an id with no users row | yes | unchanged (terminal of no person) |
| End-to-end test runs (`e2e-run:...`) | an id with no users row; and the development bypass skips the database check (`server.ts:2550-2558`) | no | unchanged |
| Task worker and judge terminals | the canonical id, which a task requires to equal the raw id (`denyTaskIdentityMismatch` 8739-8770) | no | unchanged |
| Operator views | the person who opened the view | no | unchanged |
| A second identity of the same person that got its own users row (for example a later company sign-in that is not linked to his existing user) | a different existing person | yes | **lost**: he could see and end, not open |

The last row is the only real risk, and it can only arise once identities are linked by the company sign-in plan
(`docs/plans/2026-12-12-company-sign-in-oidc-design.md`). So the first slice ships a count before any rule changes:

- **Start-up log line** (and one audit row `policy.admin_see_and_end`): for each enabled owner or admin, how many
  live or recorded-active sessions belong to another existing person, and how many terminal grants would stop
  counting. Pattern: `announceTrustedTeamAtBoot` (`server.ts:1885-1903`).
  Example: `[admin-policy] sessions of other people, per administrator: <user id>=0, <user id>=5; terminal grants on
  other people's terminals: 0` (user ids, never e-mail addresses; the audit row keeps the totals and the same
  per-administrator map, and the doctor check lists the pairs with display names). A total alone misleads when a
  leftover admin row sits beside the owner.
- **Doctor check** `admin-see-and-end` in `backend/onboarding-doctor.ts`: "ok" when both counts are 0 or isolation
  is on with more than one person; a warning naming the counts otherwise. Only an enabled owner or admin gets this
  check, because it names the administrators; the role is asked on its own, not through the path rule of Setup
  (which answers "everything" to anyone in tunnel mode and before bootstrap).
- **Promotion checklist line** for the operator's handoff "Before a promotion to main": "Before the admin rule
  reaches production: the start-up line `[admin-policy]` on dev and production shows 0 sessions of other people.
  If not, find out whose they are before promoting."

## 7. What happens at the switch

The rule is code, so it starts with a restart. A restart closes every socket; each browser reconnects, and every
reconnect is decided by the new rule. So no attachment that the old rule allowed survives the switch, and
`closeUserForeignAttachments` (`server.ts:5728-5762`) is not needed for the switch itself. Linked views do not
survive a restart either: restore looks for a tmux session named after the row's own id (1717), which a linked view
does not have (read, not run).

One runtime case remains: a terminal of no person becomes another person's terminal when an invite creates a users
row for an id that already owns live terminals. An administrator attached at that moment stays attached until the
socket closes. This needs an invite of an id that already has sessions, which the invite route does not produce
(it creates new `user_<hex>` ids). Accepted as residual; noted in the plan.

What the administrator's browser shows:

- The Users screen gets a Sessions list (section 4) with one action per row: **End**, behind a confirmation that
  names the person ("End this session of <name>? Their program stops; they can resume an agent conversation
  later."). There is no Open or Attach.
- A refused route called anyway (an old link, a typed URL, the API) answers 403 with reason
  `foreign_person_terminal` through `foundationGateJson`. `web/access-denied.js` gets its own wording, because
  the generic `missing_capability` text tells the reader that "An admin can grant it in Setup" (line 69), which is
  wrong here: "This session belongs to another person. Administrators can see it in the session list and end it,
  but cannot open it or type into it." No Setup button.
- The WS upgrade keeps answering a bare 403 (browsers cannot read the body); the app's reconnect logic already
  classifies refusals from the session list (`web/reconnect-classify.js:26`), and the row is not in the
  administrator's own list.

What the person sees when an administrator ends their session:

- Before closing, the server sends the person's sockets `{"type":"terminal_ended","by":"administrator"}`; the
  app shows one toast through the toast service: "An administrator ended this session."
- The person's agent Resume data is kept: `forgetAgentResumeOnUserClose` (1085) runs only when the person ends
  their own session. The owner's wording "Postavím to..." does not cover destroying the conversation, and Resume is
  how they continue.

## 8. Audit trail

| Event | Action | Decision and reason | Data |
|---|---|---|---|
| Owner or admin attaches, writes, resizes or changes the close of another person's terminal | the capability (`terminal.attach`, ...) | deny, `foreign_person_terminal` | `{ sessionOwnerId }` |
| Post-open check closes such a socket | `terminal.attach` | deny, `grant_revoked_postcheck` (existing, 13636-13660) | |
| Owner or admin ends another person's terminal | `terminal.end` | allow, `role_end` | `{ sessionOwnerId, ended: true }`: names who ended whose session |
| A person ends their own terminal | `terminal.end` | allow, `owner` | |
| A grant on another person's terminal does not count | the capability | deny, `foreign_person_terminal` (not `granted`) | `{ sessionOwnerId, grantIgnored: true }` |
| Creating such a grant | `grants.create` | deny, `foreign_person_terminal` or `terminal_session_not_found` | as today's deny rows (7724-7735) |
| Listing sessions | `sessions.list` | allow `role_owner`/`role_admin` or deny `missing_role` (from `requireRole`, 2354-2525) | |
| Start-up count | `policy.admin_see_and_end` | allow, `counted` | `{ foreignSessions, ignoredGrants }` |

The actor is always the caller's canonical id, as today (`server.ts:2607-2622`).

## 9. Under per-user Unix accounts

- The rule matters most here. Without it an administrator's browser reads and types into an isolated colleague's
  shell, because the PTY sits in the DeckTerm server and the WS attach never compares Unix accounts (#1, #2; the
  audit's "also into isolated shells"). With it, isolation and the application agree.
- The linked view is already refused across Unix accounts (9674-9685); nothing else differs.
- Operators cannot be attached under isolation (10186); unchanged.
- **`root.use` on another person's folders is an open product question.** When the owner maps a person, DeckTerm
  adds their home as an allowed root and grants them `root.use` on it (`docs/plans/2026-12-12-isolation-survives-restart-design.md`
  §1.3). The role bundle gives every administrator `root.use` on that root too (`server.ts:2135-2148`), so the file
  explorer, search and folder pickers offer a colleague's home to an administrator. What they can then read is
  decided by Unix permissions, because file access runs as the administrator's own Unix account. Whether the role
  bundle should stop at other people's home roots is for the owner (section 12).

## 10. Remedies, ranked

1. **Remove**: the role bundle's attach, write and manage on another person's terminal (3.1); terminal grants on
   another person's terminal (5, option A); the deletion of the person's Resume data when someone else ends the
   session (7).
2. **Simplify**: one check-only `terminal.end` instead of the four-in-one `terminal.manage` for administrators
   (3.3).
3. **Optimize**: the admin list reads in-memory fields only, no pane capture per row (4).
4. **Automate**: the start-up count and the doctor check (6).

## 11. What this does not change

- A person with root, or with the DeckTerm service account, can read every session. `docs/security-model.md:31`
  says so; that line stays and gets one sentence that the DeckTerm role `admin` is no longer such a person.
- With isolation off (a declared trusted team) the rule holds in DeckTerm's own screens and API only: any shell can
  attach to the shared tmux server and read the transcripts (section 2). The security model's section 5 gets that
  sentence.
- `terminal.create` and `root.use` stay in the role bundle; the e2e namespace rules, task rules and operator rules
  are untouched.

## 12. What needs the owner

1. **Who is "správce"?** The rule binds the DeckTerm roles `admin` and `owner`. Whoever has root or the DeckTerm
   service account on the company server can still read every session; no application change can stop that. Is
   that acceptable, and who on the company server will hold root?
2. **Folders of other people under isolation.** Should an administrator's DeckTerm role still reach a colleague's
   home folder (Unix permissions then decide what is readable), or should it stop at other people's home roots like
   terminals do? Recommendation: stop it, because the files of a session are as private as its screen; it is a
   separate small slice either way.
3. **Sharing a terminal with a colleague** is switched off by this slice (option 5A). Nobody uses it today. Confirm
   that it may stay off until you ask for it.

### Where these stand (operator, 12 December 2026)

- The recommendations of sections 3.2, 3.3, 4 (folder: the root's name only), 5 (option A) and 7 (the person keeps
  their Resume data and is told who ended the session) are taken as written.
- Question 1 is a fact to tell the owner with the result, not a choice: root and the service account read
  everything, whatever DeckTerm does.
- Question 2 is decided for now and reported back to the owner with the result (12 December 2026): an administrator's
  role stops at other people's home roots, as it does at their terminals. It is its own small slice, built with the
  isolation plan; nothing in this slice depends on it, and he can change it.
- Question 3 is decided for now and reported back to the owner: sharing stays off (nobody uses it, no screen offers
  it); it returns as design 5 option B when he asks for it.

## 13. Read, not run

- Every behaviour above was read in the code; no test, server or instance was run for this design.
- Two hole paths in section 5 (a second identity, granting to a third colleague) are inferred from the route code;
  no request was sent.
- Linked views not surviving a restart (section 7) is read from the restore path only.
- The Unix-permission statements in section 2 and 9 come from the broker and eligibility code, not from a mapped
  host.
