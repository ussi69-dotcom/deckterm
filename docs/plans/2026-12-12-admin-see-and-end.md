# An administrator sees and ends, but never reads or types: implementation plan

Plan for the design `docs/plans/2026-12-12-admin-see-and-end-design.md`, 12 December 2026. Audit item M10.
Branch `feature/admin-see-and-end` into `dev`. Nothing here touches `main` or production.

## In plain words

Seven small slices. The first only counts, so it can prove on the owner's own servers that nobody loses a session
before the rule changes. Slices 2 and 3 are the security change and go to `dev` together, because the rule without
the grant closure leaves a back door. Slices 4 to 6 give the administrator the list and the End button and give the
person a fair notice. Slice 7 updates the documents. Every slice starts with tests that fail on today's code.

## Ground rules for every slice

- Read `CLAUDE.md` first. Gates: `bun run test:unit` and `bun x tsc --noEmit`, both green, run with a short
  `TMPDIR` (`mktemp -d /tmp/dk.XXXX`). Run foundation-bearing files alone or through `test:unit`, never batched
  with others (shared singleton and environment).
- Foundation-bearing API tests pin or delete `DECKTERM_PUBLISH_MODE`, `DECKTERM_LEGACY_NO_BOOTSTRAP`,
  `DECKTERM_OS_ISOLATION`, and pin `DECKTERM_STATE_DIR` to a fresh path that does not exist yet (pattern:
  `backend/foundation-terminal-member.test.ts:33-46` and `:117-134`).
- New test files are added to the `test:unit` script in `package.json`: pure files in the first `bun test` list,
  foundation-bearing files as their own chained `&& bun test ./backend/<file>`.
- Changing an existing test is a behaviour change: each one is named below with the reason.
- Schema: no change to an existing table (the release driver refuses non-additive schema). This plan needs none.
- Two people over HTTP with one test actor: create the terminal as the test actor `anonymous`, invite person B,
  then point `terminal_sessions.actor_user_id` of that terminal at B. Every terminal check reads the recorded row
  (`foundation-authorization.ts:89-95`), so the actor is now "another person". The same technique already runs in
  `backend/foundation-bootstrap.test.ts:229-237`, including a real WebSocket upgrade through
  `startWebServer("127.0.0.1", 0)` (151, 239-250).

## Slice 1: count first (no behaviour change)

Goal: a start-up line, an audit row and a doctor check that say how many sessions and grants the rule would affect.

Files: new `backend/services/admin-policy.ts` (pure functions over the database and a list of live terminals),
`backend/server.ts` (exported `announceAdminPolicyAtBoot`, called where `announceTrustedTeamAtBoot` is called),
`backend/onboarding-doctor.ts` (check `admin-see-and-end`).

Tests first:

| Test | File | Proves | Today |
|---|---|---|---|
| P1 `countForeignPersonSessions: 0 on a one-person state with legacy, test-actor and own rows` | `backend/services/admin-policy.test.ts` (new, pure) | the owner's servers report 0 | fails: module missing |
| P2 `countForeignPersonSessions: counts another person's live and active rows per owner and admin, never ended rows` | same | the count finds what the rule changes | fails: module missing |
| P3 `countIgnoredTerminalGrants: counts attach, write and manage grants on another existing person's terminal, not on terminals of no person` | same | existing grants that stop counting are visible | fails: module missing |
| D1 `evaluateAdminPolicyCheck: ok at zero, warning naming both counts otherwise` | same | the doctor wording | fails: module missing |
| A12 `start-up: announceAdminPolicyAtBoot writes one policy.admin_see_and_end row with the counts` | `backend/foundation-admin-see-and-end.test.ts` (new, foundation-bearing, own chained run) | the boot record exists | fails: export missing |

Done when: on `dev` the journal shows `[admin-policy] sessions of other people, per administrator: <user id>=0;
terminal grants on other people's terminals: 0` (one pair per enabled owner or admin, user ids only; read it with `journalctl --user -u deckterm-dev.service`). The same line on production after any
later promotion is the check named in the promotion checklist.

## Slice 2: the rule at the chokepoint, and end separated from manage

Goal: design 3.1-3.4.

Changes:

- `backend/services/foundation-authorization.ts`: `FoundationCapability` and the `authorizeTerminalSessionAccess`
  request accept `"terminal.end"` (check only; not in `VALID_CAPS`, not grantable). After the disabled check and
  the owner short-circuit, read the recorded owner's users row. If it exists and is not the caller:
  attach, write and manage are refused with reason `foreign_person_terminal` (role bundle and grants both
  skipped); end is allowed for owner and admin with reason `role_end`, refused for others with
  `foreign_person_terminal`. Otherwise (terminal of no person) today's order applies, and `terminal.end` passes
  for the role bundle (reason `role_bundle`) and for a `terminal.manage` grant (reason `granted`).
  `getRouteCapability`: `DELETE /api/terminals/:id` answers `terminal.end`; resize and both close-later routes keep
  `terminal.manage`.
- `backend/server.ts`: `requireTerminalSessionAccess` accepts `terminal.end` and writes the session owner's id into
  the audit row's data when it differs from the caller; the development-bypass branch (2550-2558) is unchanged.
  `DELETE /api/terminals/:id` (10418) asks for `terminal.end`. The WS upgrade, the write-mode decision and
  `validateLiveSocket` need no edit: they call the changed function.
- Not touched: `roleImpliesCapability` and the role bundle list (`operator-alerts.ts` and folder checks keep using
  them).

Tests first:

| Test | File | Proves | Today |
|---|---|---|---|
| U1 `authorizeTerminalSessionAccess: admin is refused attach/write/manage on another person's terminal (foreign_person_terminal)` | `backend/foundation-authorization.test.ts` | the core rule | fails: allow `role_bundle`. **Replaces** the test at line 154, which asserts today's `role_bundle` allow |
| U2 `authorizeTerminalSessionAccess: owner role is refused attach/write/manage on another person's terminal` | same | the rule holds for `owner` too | fails: allow `role_bundle` |
| U3 `authorizeTerminalSessionAccess: owner and admin may end another person's terminal (terminal.end, role_end)` | same | end stays | fails: no such capability |
| U4 `authorizeTerminalSessionAccess: the terminal's own person passes attach, write, manage and end` | same | nothing lost for the person | fails on end only |
| U5 `authorizeTerminalSessionAccess: a terminal of no person keeps the role bundle for attach, write and manage` | same | legacy rows and test actors unchanged | guard: passes today, must stay green |
| U6 `authorizeTerminalSessionAccess: a grant on another person's terminal does not count (foreign_person_terminal)` | same | the grant back door is shut at check time | fails: allow `granted`. **Replaces** the test at line 236 ("member with an exact scoped grant is allowed"), whose terminal belongs to an existing member |
| U7 `authorizeTerminalSessionAccess: a grant on a terminal of no person still counts` | same | sharing on rows without a person unchanged | guard |
| U8 `authorizeTerminalSessionAccess: a terminal.manage grant on a terminal of no person passes terminal.end` | same | manage grants keep ending | fails: no such capability |
| U9 `authorizeTerminalSessionAccess: a member is refused terminal.end on another person's terminal (foreign_person_terminal)` | same | members cannot end colleagues' sessions | fails on the reason (today `missing_capability`) |
| U10 `authorizeTerminalSessionAccess: disabled wins over terminal.end` | same | precedence kept | fails: no such capability |
| U11 `getRouteCapability: DELETE /api/terminals/:id asks for terminal.end; resize and close-later keep terminal.manage` | same | the route split | fails: DELETE answers manage |
| A1 `resize of another person's terminal is refused 403 foreign_person_terminal and audited` | `backend/foundation-admin-see-and-end.test.ts` | type-class route shut | fails: 200 |
| A2 `close-later POST and DELETE on another person's terminal are refused 403` | same | both close-later routes shut | fails: 200 |
| A3 `linked view of another person's terminal is refused 403 before anything else` | same | the linked-view door is shut | fails: today 400 "Linked view requires tmux backend" (the access check passes first) |
| A4 `an admin ends another person's terminal: 200; audit terminal.end allow role_end with data.sessionOwnerId; row ended` | same | end works and names who ended whose session | fails: audit action is `terminal.manage`, no owner in data |
| A11 `validateLiveSocket: an admin socket on another person's terminal is closed (grant_revoked_postcheck)` | same | the post-open check follows | fails: `ok: true` |
| X1 `real WebSocket: an admin's upgrade on another person's terminal answers 403 and audits foreign_person_terminal` | same, through `startWebServer("127.0.0.1", 0)` as in `foundation-bootstrap.test.ts:151` | the real upgrade path | fails: 101 upgrade |

Existing test also changed: `backend/foundation-c1.test.ts:339-343` expects `terminal.manage` for
`DELETE /api/terminals/:id`; it becomes `terminal.end` (U11 states the new contract).

## Slice 3: no new grants on another person's terminal

Goal: design 5, option A. `POST /api/grants` (`server.ts:7705`): after the owner-required and capability checks,
when `resourceType === "terminal"` and the capability is attach, write or manage, look up the recorded session.
No row: refuse `terminal_session_not_found` (400). A row whose owner is an existing person other than the target:
refuse `foreign_person_terminal` (403). Both write today's deny audit row shape (7724-7735).

| Test | File | Proves | Today |
|---|---|---|---|
| A7 `POST /api/grants on another person's terminal is refused foreign_person_terminal; on an unrecorded id terminal_session_not_found` | `backend/foundation-admin-see-and-end.test.ts` | an admin cannot hand a second account the door | fails: 200 |
| A8 `POST /api/grants on a terminal of no person still works` | same | legacy sharing unchanged | guard |

Existing test changed: `backend/foundation-users.test.ts:754` ("grants a scoped capability to a member, then DELETE
revokes it") grants on the unrecorded id `term-abc123`; it records that id first as a session of no person.
`:809` keeps its `owner_required` answer because that check runs first.

Slices 2 and 3 merge into `dev` together. Before that merge: one Codex review, text only (paste the diff, "do not
read the repository"), as the operator's handoff sets for this item.

## Slice 4: ending someone else's session is fair to them

Goal: design 7, second list. In `DELETE /api/terminals/:id`, when the caller is not the recorded owner:
`forgetAgentResumeOnUserClose` (1085) is not called, so the person can still resume the agent conversation; before
`closeTerminalSockets`, the person's sockets get `{"type":"terminal_ended","by":"administrator"}`
(`closeTerminalSockets` already takes a message, 5524-5535). In `web/app.js`, the socket message handler shows one
toast through the toast service: "An administrator ended this session."

| Test | File | Proves | Today |
|---|---|---|---|
| A5 `ending another person's terminal keeps their agent Resume data` | `backend/foundation-admin-see-and-end.test.ts` (agent columns set on the row before the end) | Resume survives an administrator's end | fails: `clearAgentSession` wipes it |
| A6 `a person ending their own terminal still clears Resume data` | same | today's own-close behaviour kept | guard |
| N1 `terminalEndedFrame: names the administrator and nothing else` | `backend/services/admin-policy.test.ts` | the frame carries no other data | fails: function missing |

The toast is checked by hand on a private instance (the e2e suite runs as one person under the development bypass,
so it cannot show two people).

## Slice 5: the administrator's session list

Goal: design 4. `GET /api/admin/sessions`, gated by `requireRole(c, ["owner", "admin"], "sessions.list")`
(2354). One row per live terminal: built by `serializeSessionForAdmin` in `admin-policy.ts` from fields already in
memory and the users table; no `syncTmuxRuntimeStateShared`, no pipe read, no capture.

| Test | File | Proves | Today |
|---|---|---|---|
| P4 `serializeSessionForAdmin: emits exactly the allow-listed keys` (input carries attention, OSC title, progress, recent tools, ports, cwd, exit code) | `backend/services/admin-policy.test.ts` | no content can leak through the list | fails: function missing |
| P5 `serializeSessionForAdmin: folder is the allowed root's name, never the path` | same | design 4, folder option B | fails |
| P6 `serializeSessionForAdmin: status is working, needs-you, idle or null` | same | the badge is an enum only | fails |
| A9 `GET /api/admin/sessions: admin sees another person's session with only allow-listed fields; member gets 403 missing_role; both audited sessions.list` | `backend/foundation-admin-see-and-end.test.ts` | the route and its gate | fails: 404 |

## Slice 6: the screens

Goal: design 7, first list. `web/users-admin.js`: a Sessions section (person, since, agent, status, someone
attached) with one End button per row behind a confirmation that names the person; no Open. `web/access-denied.js`:
a case for `foreign_person_terminal` with the design's wording and no Setup action. If End is ever added to the
palette or tools sheet, add its line to `web/feature-guide.js`.

| Test | File | Proves | Today |
|---|---|---|---|
| W1 `describeAccessDenied explains foreign_person_terminal without a Setup action` | `web/access-denied.test.js` (registered) | an explainable refusal | fails: returns null |
| W2 `buildSessionRows renders person, since, agent, status and an End action, never Open` | `web/users-admin.test.js` (registered) | the list offers no way in | fails: function missing |

Visual check: a private instance without the development bypass (ports 4291-4299, `env -i`, short state
folder), signed in as owner with one invited member, at phone and desktop width.

## Slice 7: documents

- `docs/security-model.md`: after line 31, one sentence that the DeckTerm roles `owner` and `admin` see and end
  other people's sessions but do not read or type into them, and that root and the service account still can; in
  section 5, one sentence that with isolation off the rule holds in DeckTerm's own screens only.
- `README.md` or `docs/product-guide.md` (whichever lists roles): the same rule in one line.
- For the operator's handoff, "Before a promotion to main": "Before the admin rule reaches production: the start-up
  line `[admin-policy]` on dev and production shows 0 sessions of other people. If not, find out whose they are
  before promoting."
- Project log (OpenKnowledge) at the end, by the operator.

## Later, only after the owner answers

- Folders of other people under isolation (design 12, question 2): if he chooses to stop it, a separate slice makes
  the role bundle's `root.use` and `terminal.create` skip roots recorded as another person's mapped home, with its
  own failing tests.
- Sharing a terminal with a colleague (design 12, question 3): only if he asks; design 5 option B.

## Order and risk

| Slice | Depends on | Risk | Reversible |
|---|---|---|---|
| 1 count | none | low: log and doctor only | yes |
| 2 rule | 1 on `dev` showing 0 | medium: every terminal check passes through it | yes, revert |
| 3 grants | 2 (same merge) | low | yes |
| 4 fair end | 2 | low | yes |
| 5 list | 2 | low: read-only route | yes |
| 6 screens | 4, 5 | low | yes |
| 7 documents | 2-6 | none | yes |
