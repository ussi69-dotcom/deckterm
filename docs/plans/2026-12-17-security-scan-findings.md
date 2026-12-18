# Three findings of a security scan (17 December 2026)

Status: two fixes and the documentation are on `dev` since 17 December 16:11 UTC, and the
follow-up for git (finding 3, "Follow-up" below) since 20:50 UTC. The owner decided finding 1
on 18 December (refuse a request with no header); that change is the section "The owner's
decision and the change" below. Nothing of this note is in production yet.

## In plain words

A security scan of DeckTerm's code, forwarded by the owner on 17 December 2026, reported three
things. Each was read against the code and the documents and, where that settled it, tried on a
private instance. One is a real fault and is fixed. One is true as written, lies inside a limit
the security model already states, and gets one more hurdle, which is not a boundary. One describes a mode that is
documented as "one person only": the documents now say plainly what that mode does not hold
against, and since the owner's decision of 18 December the mode refuses the request the
finding is about.

| Finding | Is it true? | What it is | What changes |
| --- | --- | --- | --- |
| 1. In `cloudflare-tunnel` mode a request with no identity header is let in as a default person | Yes | The documented behaviour of a mode for one person behind a tunnel | The documents (17 December) and, by the owner's decision of 18 December, a refusal: such a request gets 401. The header itself stays unverified |
| 2. A push subscription's endpoint may be any https address, so a signed-in person can make the server call hosts inside its own network | Yes | A fault | Fixed: endpoints only on the browsers' push services |
| 3. The file routes read the state folder, because it lies in the home folder that is the allowed root | Yes | Inside a stated limit (without per-user isolation every shell is the service account) | The file and search routes refuse the state folder, and the git routes a repository that holds it (follow-up below); a repository set up on purpose and the settings file are not covered |

## Finding 1: `cloudflare-tunnel` mode trusts a header

What the code does (`backend/services/foundation-actors.ts`, `resolveActorFromAccessPayload`):
in `DECKTERM_PUBLISH_MODE=cloudflare-tunnel` the person is the e-mail in the header
`Cf-Access-Authenticated-User-Email`, unverified, and until 18 December a request with no such
header became the default person `tunnel`. Both were then allowed everything
(`edge_trusted_tunnel`). The mode
was built in May 2026 (`2026-05-29-cloudflare-tunnel-actor-design.md`) and is documented as
single-tenant: the installer wants `--single-tenant` for it and refuses it with per-user
isolation, start-up refuses an address that is not loopback, company sign-in refuses to be
combined with it, and under isolation its actors are denied (`scripts/isolation-e2e`, "tunnel
actors denied").

What the documents did not say plainly, and now do:

- A loopback port is open to every account and program on the same server, and each of them can
  write the header itself. The mode fits only a machine where nobody else has an account.
- Because a request with no header is let in, a tunnel host name without a Cloudflare Access
  application in front of it lets in anybody who knows the address.

The other modes do not have this: `cloudflare-access` verifies Cloudflare's signed token on
every request, and company sign-in keeps its own server-side session.

The question to the owner (asked on 17 December): refuse a request with no header (401) in this
mode? It does nothing against a local caller, who can send the header, and it locks out an
installation that works without the header (an Access policy of the "bypass" kind, a service
token). It changes how people sign in, so it waited for the owner's word. The question also
said that a tunnel without an Access application would then let nobody in. That was too
strong, and "What this does not do" below says what holds.

### The owner's decision and the change (18 December)

The owner chose "refuse" on 18 December 2026 (07:05 UTC). Since then, in `cloudflare-tunnel`
mode:

1. `resolveActorFromAccessPayload` answers 401 (`tunnel_identity_required`) for a request with
   no `Cf-Access-Authenticated-User-Email` header, or with one that is empty or white space. The
   default person `tunnel` no longer exists: the actor source `tunnel_default` is gone from the
   code, so nothing can make such an actor. The development flags are no way round it (the mode
   decides before they are looked at). Where the server also verifies Access tokens
   (`CF_ACCESS_REQUIRED=1`), a verified token that names a person still comes first and needs
   no header; a service token names nobody and is refused.
2. A gate in `createWebApp` puts the same question before any route and before the page's
   files, and answers a plain `401 Unauthorized`. Only reading `/api/health` (GET, HEAD) stays
   open, as in `cloudflare-access` mode: the release driver, the installer and the doctor read
   it over loopback, where no edge adds a header. The checks that sit before the gate keep
   their own answers: `OPTIONS` is answered by the CORS layer with no data, and a change
   without the page's own marker gets the browser boundary's 403.
3. The terminal socket (`/ws/terminals/...`) asks the same function and refuses the upgrade.
4. Such a request writes no audit row, and the journal gets at most one line a minute with the
   number refused since the line before, so a flood from outside fills neither.

Why a gate and not item 1 alone. Tried with item 1 alone, a sweep of all 87 registered routes
with no header found `GET /api/stats` answering 200 (it never looks at the person), the page
and its files served, and 22 routes answering 400 or 403 from a check of their input that comes
before the person. The sweep is now a test (`backend/foundation-tunnel.test.ts`, "every
registered route refuses a request with no e-mail header"), with the allowlist written out in
it.

What this does not do. It checks that a person is named, not that the name is true: the header
is still unverified in this mode. A caller who writes the header into the request is let in as
before: another account or program on the same server, and a visitor of a tunnel host name
that has no Access application in front of it. DeckTerm cannot tell a header Cloudflare Access
added from one the visitor wrote, and Cloudflare's documents do not say that the edge removes
one on a host name without Access. So the refusal stops the request that brings no header at
all (a browser, a scanner, a followed link) and nobody who knows which header to write. A
terminal connection that is already open is not asked again (the same holds in
`cloudflare-access` mode). The mode in which DeckTerm verifies Cloudflare's signed token is
`cloudflare-access`.

Who is locked out by an upgrade. A server whose requests arrive without the header: one with no
Access application in front of the tunnel (the case the finding is about), or with an Access
policy that lets requests through without a person. Cloudflare's documents describe two such
kinds: a service token, whose signed token holds a `common_name` and no e-mail, and a Bypass
policy, which switches Access off for the traffic it matches. Such a server answers 401 to
everything after the upgrade, and the journal line says why. What belonged to the default
person `tunnel` (terminals, settings, saved commands, audit rows) stays in the database.
DeckTerm makes nobody that person any more and nothing moves it to another person (a caller
who writes the header can write any name, this one too, as before). Its terminals keep running
until they are ended on the server.

Decided without asking: no setting brings the default person back. That is the plain reading of
the owner's choice, and such a switch would keep the fault in the product. The way back for a
locked-out server is an Access policy that signs people in, or `cloudflare-access` mode.

Does a correctly set up tunnel send the header, also on a terminal's WebSocket upgrade? No
test here can show that, and Cloudflare's documents show the header only in examples: the
contract they state is the signed token ("When Cloudflare sends a request to your origin, the
request will include an application token as a `Cf-Access-Jwt-Assertion` request header").
DeckTerm's own record is the evidence. The project's production ran in this mode behind an
Access application from 31 May to 12 June 2026. Its audit rows of those days, read from a
backup copy of 4 July 2026 (a row is written for a gated action, not for every request), name
the person by e-mail in 399 rows on eight days, 99 of them terminal attaches, which are
WebSocket upgrades. They name `tunnel` in 56 rows, all on 1 June between 06:32 and 15:29 UTC,
the day requests without a header were made straight to the port for a test
(`2026-06-01-sessions-drawer-attach-design.md`, "Co bylo ověřeno"). The runbook of the switch
(`2026-06-12-cloudflare-access-switch-runbook.md`) says everyone was the one actor `tunnel` in
that mode; the audit rows do not bear that out. That production has run `cloudflare-access`
mode since 12 June 2026, so this change does not touch it.

Looked at in a browser (a private instance in this mode, production-like, 18 December). With no
header the page is the one word "Unauthorized" (401), and so are its files and every API call
tried, while `/api/health` answers; a socket upgrade gets 401. With the header the page loads
and the person is the header's e-mail; once the first owner is made, terminals open and their
sockets carry data (before that the page shows its "Terminal access is locked" card, as it did
before this change). When the header goes away while a page is open, the page's API calls get
401 and the page says nothing about it, and sockets that are open stay open; a reload shows
"Unauthorized". The project's own `dev` instance does not run this publish mode: asked with no
header it answers as the development person, before the change and after it. So there only
"nothing changed" can be checked (the same answers to eleven addresses before and after the
restart, and the smoke browser specs, 34 of 34). The development flags alone would not have
kept the rule away: the publish mode decides first.

Tests. `backend/foundation-actors.test.ts`: the refusal for a missing, empty and white-space
header, with the development flags, with a verified token and with a service token, and the
journal line. `backend/foundation-tunnel.test.ts` (its own process, in tunnel mode, not
bootstrapped): 401 for routes, the page and its files with `no-store` and no audit row; the
sweep of every registered route; `/api/health` by method and against eleven addresses that
only look like it; the checks that come before identity; the socket; the same routes with the
header. `scripts/isolation-e2e` (CI only): under per-user isolation the request with no
header gets 401 before the isolation refusal. Red first: the resolver test fails on the old
code, and with the resolver change alone the sweep fails as told above.

Review (Codex, one pass, text only, 18 December): nothing that blocks. Taken from it: the
health exemption holds for GET and HEAD only; the documents no longer promise 401 where an
earlier check answers 403, they say that a verified token that names a person counts without
the header, and that DeckTerm no longer makes anyone the person `tunnel` while a header can
still spell that name; the journal line uses the process's own clock, and a line that cannot
be written is dropped.

## Finding 2: a push endpoint could be any https address

What the code did: `validatePushSubscriptionInput` accepted any `https:` address up to 2048
characters. `POST /api/notifications/push` stored it for the signed-in person, and every
notification then sent one request to it (`web-push`, a POST with an encrypted body). The
person chose the host, the path and the query, not the body, and saw no answer. The route
answers 503 before storing anything when the server has no push keys, so only servers with
notifications configured were affected, and only signed-in, enabled people could do it.

The fix (`backend/services/push-endpoint-hosts.ts`):

- An endpoint is accepted only over https, on the default port, with no user name or password,
  on one of the browsers' push services: `fcm.googleapis.com` and `jmt17.google.com` (Chrome
  and the browsers built on it), `updates.push.services.mozilla.com` (Firefox), a name below
  `push.apple.com` (Safari), a name below `notify.windows.com` (Edge). Read on 17 December
  2026 from Google's FCM network page, Chromium's `push_messaging_constants.cc`, Mozilla's
  autopush HTTP page and Microsoft's WNS firewall page; Apple's entry is from the community
  list `pushpad/known-push-services`, because Apple's own page could not be fetched for this
  note. `jmt17.google.com` is the staging endpoint host in Chromium's source and is on the
  community list; it is Google's own host, so it is accepted. `android.googleapis.com` (the
  push service Google shut down) and Mozilla's two test hosts are left out on purpose.
- `DECKTERM_PUSH_EXTRA_HOSTS` lists more hosts (a self-hosted push service, a browser with
  another one). Entries are host names with a dot, optionally with a leading `*.`; anything
  else is ignored and start-up warns with the number of ignored entries, never their text.
- The check runs when a subscription is stored and again before every send, so a row stored
  before this fix is never sent to. Such a row counts as a failed delivery and stays.
- What is sent is the address as the check read it, not the stored text. The push library
  reads addresses with Node's older parser, the check with the standard one; handing over the
  canonical text means the two cannot read different hosts out of the same characters.
- A refused subscription answers 400 with reason `endpoint_host_not_allowed` and the host, and
  writes an audit deny row (`push.subscribe`) with the host only.

Neither the development nor the production database of this project's own server held a stored
subscription when this was written, so no device there is affected.

## Finding 3: the file routes read the state folder

Tried on a private instance of 1.0.0-rc.10 with the state folder inside the allowed root:
`GET /api/files/download` returned the database and `GET /api/files/content` returned the
setup token file. That layout is the usual one: the state folder is `.deckterm` in the service
account's home, and the home is the allowed root.

Where it sits in the security model: without per-user isolation everyone DeckTerm serves is the
service account, and a terminal reads the same files with one command; the model says so (§5)
and refuses a second person unless isolation is on or a trusted team is declared. With
isolation the file routes run as the person's own Unix account, which cannot enter the service
account's folder (mode 0700); the isolation run in CI now checks that with real accounts. So
the routes crossed no boundary the model claims. What they did add: one request was enough to
fetch the database.

The guard (`backend/services/state-folder-guard.ts`, used by `resolveAllowedPath` in
`backend/server.ts`, the path check of the file, tree, search and git routes without
isolation, and by the two checks that do not go through it: the files named for a replace in
files, and the entries of a file tree):

- A path in the state folder is refused like a path outside every allowed root, for reading,
  listing, searching and writing, also through a link.
- Task worktrees (`<state folder>/worktrees/<name>/…`) stay reachable: the Git and Files panels
  work in them.
- An allowed root that is the state folder itself, or a folder in it, opens what it names: an
  administrator who lists it asked for it (and many tests use such a root).
- Not changed: where a terminal may start, and what a shell can read.

What the guard does not cover, tried on the same private instance with the fix:

- Git in a repository whose work tree holds the state folder (a home folder kept in git).
  With the first fix alone, `GET /api/git/status` listed the state folder's files as untracked
  and `GET /api/git/diff` with a path showed a text file in it: the git routes checked the
  folder git starts in, not what the repository around it holds. The follow-up below refuses
  that plain case.
- A repository set up on purpose. The file routes can create a `.git` folder and write into
  it, and a repository's own configuration decides what git reads and which programs it
  starts on a call that changes something. This is the stated limit of running everyone as
  one account; the guard and the follow-up are hurdles, not a boundary for a person who has
  files but no terminal.
- The settings file and the key files: they lie where the administrator put them, often in the
  same home folder, and the file routes serve them to whoever may use that root. The scan's
  "configuration secrets" are these files, so a second scan will report them again.
- Another DeckTerm instance under the same account: each instance refuses its own state folder
  only.

### Follow-up of the same day: git in a repository that holds the state folder

The rule (`gitStateFolderRefusal` in `backend/server.ts`, called by `resolveGitCwd`, which
each of the 18 git routes calls before anything else; the decision is
`stateFoldersOfGitWorkTree` in `backend/services/state-folder-guard.ts`). Without per-user
isolation, for every git call:

1. git is asked for the top folder of the work tree the asked folder belongs to
   (`git rev-parse --show-toplevel`, hardened like every read-only call), and its links are
   resolved.
2. A top folder that is itself a refused part of the state folder: refused. (Only a repository
   configured to have its work tree there gets this far; a task worktree and a repository in
   an allowed root that lies in the state folder are not refused, as in the first fix.)
3. A top folder that holds the state folder: refused, unless the repository ignores the folder
   (`git check-ignore`) and tracks nothing in it (`git ls-files`). Git then neither lists
   nor shows nor stages nor stashes the folder's files, and a person who keeps the home folder
   in git keeps the Git panel with one line in `.gitignore`. An ignore rule does not hide a
   tracked file, hence the second question.
4. git's own statement that there is no work tree here (not a repository, inside a `.git`
   folder, a bare one): nothing is refused; git reads no work tree then and the route gives
   git's own answer. The exit code alone (128) does not count, since it is every fatal error
   of git: the message must say it too.
5. git cannot say (another fatal error such as a configuration it cannot read, a kill at the
   time limit, a busy server, an answer that cannot be read): the folders above the asked one
   stand in. Every folder with a `.git` entry counts, the asked one and each one above it,
   because git passes over an entry that is no repository. Where the state folder has to do
   with one of them the call is refused as "cannot tell" (503, a retry can clear it).
   Everywhere else the routes behave as before this rule.
6. The ignore question ends in git's own statement that the folder lies inside a submodule:
   refused, with a sentence of its own (this repository's ignore rules do not reach into a
   submodule, and a retry changes nothing). Any other fatal answer to it, or to the
   tracked-files question: "cannot tell" (503).

The rule's own git calls have a time limit of 2 s each (the route's calls keep their 10 s):
they run before a read route asks for its longer answer limit
(`backend/services/slow-answers.ts`, where each git read's bound grew by 6 s).

The refusal is 403 with the reason `git_state_folder`, one sentence that says what to do, and
the folder's place seen from the repository's top folder. The Git panel shows the sentence
(`web/git-error.js`); no page code changed. Under isolation nothing is asked: git runs as the
person's own account, which cannot enter the folder.

Tried on a private instance (state folder `st` in an allowed root that is a repository),
before and after the rule:

| Call | Before | After |
| --- | --- | --- |
| Status in the root, and in a folder of it that is no repository of its own | 200, lists the state folder's files | 403 `git_state_folder` |
| Diff of the setup token file, of `runtime.json` | 200, shows the file | 403 |
| Log, branches, stash list, show; stage, unstage, commit, checkout, branch, stash, discard, the merge step, push, pull, fetch | 200 or git's own answer | 403 |
| Status and diff in a repository of its own inside the root | 200 | 200 |
| In that repository: a path through a link to the state folder, a link to a file in it, the file named outright or by way of `..` | nothing of the file (git does not follow a link and refuses a path outside the repository) | the same |
| A repository configured with its work tree in the state folder, or in the root | lists the folder's files | 403 |
| A task's worktree in the state folder | 200 | 200 |
| The root with `st/` in its `.gitignore`: status, diff of a state file, stage of one | (not tried) | 200 without the folder's files; an empty diff; git refuses to stage an ignored path |
| The same with one file of the folder tracked | (not tried) | 403 |

What it does not stop:

- A repository set up on purpose, as listed above. The rule sees a configured work tree; it
  does not see a program a repository's configuration starts.
- What the repository already holds: a file of the state folder in an earlier commit is shown
  by the history calls, and a checkout of a branch that tracks such files writes them. The
  rule looks at the ignore rules and the index as they are at the moment of the call.
- A change of the repository between the rule's questions and the route's own git call.
- Git calls that do not go through the git routes: the file tree's listing (names, filtered
  since the first fix), the task runner's summary for a judge (`git status` and
  `git diff --stat` in the task's folder: names, no file content) and the agent badges'
  project detector (`git rev-parse --show-toplevel`: a folder, no file name).
- The names: the refusal says where the state folder lies.

Looked at in a browser on a private instance whose home folder is a repository: the Git panel
and the IDE's source-control view show the one sentence, no notice pops up, the panel asks
once and not in a loop (one status call in 25 seconds), the command palette and the file
explorer stay quiet, the "cannot tell" answer shows its own sentence instead of an empty
panel, and with the ignore line the panel lists the repository again. On the development
server the rule cannot fire, because its home folder is no repository; there the check was
that nothing changed: status, diff, log and branches in a repository, the answer outside
one, and 48 browser tests of the Git, Files and search panels.

Cost: one more `git rev-parse` for every git call without isolation, and two more calls in a
repository that holds the state folder and ignores it. While git cannot answer, a repository
of its own below a repository that holds the state folder is refused as well (503).

## Tests

- `backend/services/push-endpoint-hosts.test.ts`: the endpoints browsers hand out; hosts that
  are no push service (private and link-local addresses, look-alike names, the bare name under
  a wildcard); other ports and user names; the canonical address; the setting and its warning.
- `backend/push-notifications.test.ts`: validation with and without an extra host; a stored row
  on another host is not sent to and stays; the address sent is the checked one; the push
  library itself (`generateRequestDetails`, no request sent) builds its request and signs its
  token for the checked host.
- `backend/push-api.test.ts`: the route refuses such a subscription, stores nothing and writes
  the deny row with the host only.
- `backend/services/state-folder-guard.test.ts`: the rule alone, and the rule for a git work
  tree (holds the folder, lies beside it, lies in it, a task worktree, a root in the folder).
- `backend/files-state-folder.test.ts`: the routes, with a real owner and the state folder
  inside the allowed root: read, download, link, tree, search, folder picker, replace in files,
  write, mkdir, rename in and out, delete, upload, a git call started in the folder, and a task
  worktree that still opens. For the follow-up, with the root as a repository: each of the 18
  git routes refused from the top folder and from a folder below it; an ignored folder (status,
  diff, stage, a stash with untracked files, then one tracked file); a repository of its own
  with links and outright paths into the folder; a task worktree's git; two configured work
  trees; a git that is killed on every `rev-parse`; a configuration git cannot read; and an
  ignore question that git answers with a fatal error (a submodule, a broken index). Without
  the rule six of the file's 19 tests fail, and with "every exit 128 passes" the
  configuration case fails.
- `backend/git-readonly.test.ts`: `check-ignore` runs hardened like the other read-only calls;
  git's line about a submodule is read whole, and no other fatal line is taken for it.
- `backend/services/slow-answers.test.ts`: the git reads' answer limits with the rule's calls
  in them, and the rule's time limit equal to its copy there.
- `web/access-denied.test.js`: the new reason is known to the page's list of refusals, its
  three sentences are sentences, and the Git panel shows the route's words followed by the
  sentence.
- `backend/git-actions.test.ts` (82 tests, unchanged): the Git panel's behaviour when git
  cannot name a top folder stays as it was outside a repository that holds the state folder.
- `scripts/isolation-e2e/alice-bob.e2e.test.ts` (runs in CI, with real accounts): under
  isolation a person reads the database neither through the file routes nor in her shell.

## Review

One review by another provider's model (Codex, text of the code diff only, 17 December 2026).
It was a limited review by its own words: it judged the rules as written, would not look for
inputs that get past them, and could not tell from excerpts whether every route is covered. It
named no first-priority regression. Of its four lesser points, one became a test (the push
library's older address parser reads the checked host out of the address that is sent, in this
runtime) and one a clause in `docs/configuration.md` (an extra host with letters outside ASCII
is listed in its `xn--` form). Two are as intended: a new folder directly in the `worktrees`
folder cannot be made through the file routes (the task runner makes worktrees itself), and the
resolved state folder is remembered for the life of the process (the setting is read once at
start-up anyway). The route coverage it could not judge was then tried by hand: the git gap
above came out of that.

The follow-up for git had a review of its own by the same model (the code diff, the diff
route's fallback and the list of what was tried, as text) and one re-check of the fixes. The
review named one first-priority fault: the rule let every exit 128 of the top-folder question
pass, and 128 is every fatal error of git. Now only git's own "no work tree here" message
passes, and the test with a configuration git cannot read fails without that. Four lesser
points were taken too: an error other than "not there" no longer reads as "the state folder
does not exist"; the rule's calls got a 2 s limit and the git reads' answer limits grew by
them, because the calls run before a route asks for its longer limit; the stand-in looks at
every folder with a `.git` entry, not only the nearest; and a fatal answer to the ignore
question no longer becomes a 503 that never clears. The re-check found all five resolved and
added one lesser point, taken: only git's statement about a submodule gets a refusal of its
own, any other fatal answer stays "cannot tell". Not taken: asking for the longer answer
limit inside `resolveGitCwd` (the rule's six seconds do not count a slow file system; they
stay under Bun's ten).

## Not done here

- Verifying the header in `cloudflare-tunnel` mode. The mode stays what it was built as: trust
  in the edge, for one person. `cloudflare-access` mode verifies.
- A repository set up on purpose, the settings file, the key files and another instance's
  state folder, as listed under finding 3.
