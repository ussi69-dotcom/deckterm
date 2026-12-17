# Three findings of a security scan (17 December 2026)

Status: two fixes and the documentation are on the branch `fix/security-scan-findings`; one
question is open with the owner (finding 1, below).

## In plain words

A security scan of DeckTerm's code, forwarded by the owner on 17 December 2026, reported three
things. Each was read against the code and the documents and, where that settled it, tried on a
private instance. One is a real fault and is fixed. One is true as written, lies inside a limit
the security model already states, and gets one more hurdle, which is not a boundary. One describes a mode that is
documented as "one person only", and the documents now say plainly what that mode does not hold
against.

| Finding | Is it true? | What it is | What changes |
| --- | --- | --- | --- |
| 1. In `cloudflare-tunnel` mode a request with no identity header is let in as a default person | Yes | The documented behaviour of a mode for one person behind a tunnel | Documents only; refusing such a request is the owner's decision |
| 2. A push subscription's endpoint may be any https address, so a signed-in person can make the server call hosts inside its own network | Yes | A fault | Fixed: endpoints only on the browsers' push services |
| 3. The file routes read the state folder, because it lies in the home folder that is the allowed root | Yes | Inside a stated limit (without per-user isolation every shell is the service account) | The file and search routes refuse the state folder; git and the settings file are not covered (below) |

## Finding 1: `cloudflare-tunnel` mode trusts a header

What the code does (`backend/services/foundation-actors.ts`, `resolveActorFromAccessPayload`):
in `DECKTERM_PUBLISH_MODE=cloudflare-tunnel` the person is the e-mail in the header
`Cf-Access-Authenticated-User-Email`, unverified, and a request with no such header becomes
the default person `tunnel`. Both are then allowed everything (`edge_trusted_tunnel`). The mode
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

Open decision (asked on 17 December): refuse a request with no header (401) in this mode. It
would turn "tunnel without an Access application" from open to closed. It does nothing against a
local caller, who can send the header, and it would lock out an installation that today works
without the header (an Access policy of the "bypass" kind, a service token). It changes how
people sign in, so it waits for the owner's word. No code of this note changes the mode.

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
  `GET /api/git/status` lists the state folder's files as untracked and `GET /api/git/diff`
  with a path shows a text file in it. The git routes check the folder git starts in, not the
  paths git is given, and a repository's own configuration decides what git reads. The file
  routes can also create a `.git` folder and write into it, so a person with Files can make
  such a repository. This is the stated limit of running everyone as one account; the guard is
  one more hurdle for the file routes, not a boundary for a person who has files but no
  terminal. A rule that refuses git where the work tree holds the state folder would stop the
  plain case and is a possible follow-up; it could not stop a repository configured on purpose.
- The settings file and the key files: they lie where the administrator put them, often in the
  same home folder, and the file routes serve them to whoever may use that root. The scan's
  "configuration secrets" are these files, so a second scan will report them again.
- Another DeckTerm instance under the same account: each instance refuses its own state folder
  only.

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
- `backend/services/state-folder-guard.test.ts`: the rule alone.
- `backend/files-state-folder.test.ts`: the routes, with a real owner and the state folder
  inside the allowed root: read, download, link, tree, search, folder picker, replace in files,
  write, mkdir, rename in and out, delete, upload, a git call started in the folder, and a task
  worktree that still opens.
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

## Not done here

- Refusing a request with no header in `cloudflare-tunnel` mode (the open decision above).
- Git, the settings file, the key files and another instance's state folder, as listed under
  finding 3.
