# Slow answers and Bun's idle rule (16 December 2026)

Branch `fix/slow-answers-idle-rule`, made from `dev` at c3b5a1f (1.0.0-rc.8). Code:
`backend/services/slow-answers.ts` (the list of routes and their numbers, with the arithmetic) and
one `allowSlowAnswer(c, "<route>")` call per listed route in `backend/server.ts` and
`backend/services/oidc-routes.ts`.

## The problem in one paragraph

Bun.serve closes a connection that sends and receives nothing for `idleTimeout` seconds: 10 by
default, at most 255, 0 switches the rule off. DeckTerm's server sets no `idleTimeout`. A request
whose handler needs longer than that before its first byte therefore gets no answer at all, while
the work goes on in the server; and an upload whose body pauses that long (a phone that changes
cells) is dropped before DeckTerm's own upload rule (30 s without a byte, then 408 "Upload timed
out") can answer.

## What was measured (Bun 1.3.5, 16 December 2026)

Small probe servers on loopback ports, plus a private DeckTerm instance on port 4297 built from this
branch (`TMUX_BACKEND=0`, legacy no-bootstrap, its own home and state folder).

| Case | Result |
|---|---|
| GET, handler waits 14 s | connection closed after 12.0 s, no answer (curl exit 52) |
| POST with no body, or with `Content-Length: 0`, handler waits 14 s | closed after 12.1 s, no answer |
| DELETE with no body, handler waits 14 s | closed after 12.1 s, no answer |
| POST with a JSON body that has fully arrived, handler waits 14 s or 40 s | 200 after 14 s and after 40 s: **not cut** |
| the same, with `server.timeout(req, 12)`, handler waits 30 s | 200 after 30 s: server.timeout does not re-arm the rule for such a request |
| GET with `server.timeout(req, 0)` or `(req, 30)`, handler waits 14 s | 200 |
| body paused 15 s in the middle | closed after 12.0 s, no answer |
| body paused 15 s, with `server.timeout(req, 35)` | 200 at 15 s |
| two requests on one kept-alive connection: the first with `server.timeout(req, 35)`, the second (no limit of its own) waits 14 s | the second is cut at 12 s like any other: the longer limit does not carry over |
| `idleTimeout: 1`, handler waits 2.5 s, 4 s and 6 s | 2.5 s answered; 4 s and 6 s cut between 2 and 6 s: Bun's timer ticks about every 4 s |
| `development: false` (DeckTerm's setting) | Bun prints **nothing** when it cuts a request; only `development: true` prints "[Bun.serve]: request timed out after 10 seconds" |

On the private DeckTerm instance, before and after the change (`/api/files/upload`, a 200 KB
multipart body: half of it, a pause, the rest; sent over a raw socket by a small script):

| Pause in the body | Before (c3b5a1f) | After (40de739) |
|---|---|---|
| 5 s | 200 | 200 |
| 15 s | connection closed at 12.0 s, no answer | 200 at 15.0 s |
| 40 s | connection closed at 12.0 s, no answer | 408 `{"error":"Upload timed out"}` at 30.0 s, DeckTerm's own answer |

The server printed nothing about the cuts (see the last row of the table above).

`POST /api/git/fetch` in a repository whose `origin` is an http address that accepts the
connection and never answers: **no answer after 120 s before the change, and none after 60 s
after it** (curl gave up). The connection was not cut (a body that has fully arrived) and the
route never answered, although it runs git with a 30 s timeout: runGit sends git SIGTERM after
30 s and then waits for git's output pipes to close, and `git-remote-http`, git's helper
process, survives and keeps the stderr pipe open. Both helper processes were still running
afterwards and had to be killed by hand. That wait has no real upper bound.

## Facts of the brief that are not quite so

- "Every request whose handler needs more than about 10 s is lost": only requests **without a
  body** (GET, DELETE, a POST with an empty body) and bodies that **pause** while arriving. A
  request whose body has fully arrived is not cut while its handler waits (measured up to 120 s),
  so the git network actions, terminal creation, the task routes, the Setup wizard's apply and
  remediate and the Users panel's suspend and reactivate (the page sends `{}`) are not affected.
- "Neither journal shows that Bun line, so nobody has met it yet": DeckTerm runs Bun.serve with
  `development: false`, and then Bun prints nothing when it cuts a request. The journals cannot
  tell whether anyone met it.
- Network git "through a company proxy" under per-user isolation: under isolation the three network
  git routes are refused at once (403, the root helper's git profile has no network); they run only
  without isolation.
- The task runner's 60 and 120 s: a check run answers 202 as soon as it is claimed when the client
  sends `Prefer: respond-async` (the page does); without it the request waits for every check
  (each up to 120 s), but that request has a body and is not cut. The worktree add (60 s) and
  remove (60 s) are inside `POST /api/tasks` and `DELETE /api/tasks/:id`; tasks are refused under
  isolation.
- Push sends are never awaited by a request (fire and forget); the audit export streams its answer.

## The table: what each route can wait for before its first byte

`S` = `backend/server.ts` at 40de739. "Cut today" = would Bun's 10 s rule cut it (no body, or a
pausing body)? "Limit" = the per-request limit this change sets.

| Route | What it waits for | Own bound | Cut today? | Limit |
|---|---|---|---|---|
| POST /api/files/upload (S:16576), POST /api/clipboard/image (S:18917) | the body, read in the upload middleware (S:11101) before the route runs | 30 s without a byte, 6 or 15 min in all (transfers.ts) | yes, a pause of 10 s | 35 s |
| GET /api/onboarding/doctor (S:12827) | 2 systemctl calls (3 s each), health checks (2 s, parallel), scripts/doctor.sh (15 s), tmux version (3 s), a spawnSync per person | 26 s; spawnSync none | yes | 31 s |
| GET /auth/callback (oidc-routes.ts:943) | discovery, token exchange, key set, one after another | 8 s each (OIDC_REQUEST_TIMEOUT_MS) = 24 s | yes | 29 s |
| GET /auth/login, POST /api/auth/logout | discovery (cached 1 h) | 8 s | no (under 10 s) | none |
| GET /api/git/status (S:17782) | 3 git calls | 10 s each = 30 s | yes | 35 s |
| GET /api/git/diff (S:17911) | up to 5 git calls | 50 s | yes | 55 s |
| GET /api/git/log (S:18371) | 1, or 3 with a path | 30 s | yes | 35 s |
| GET /api/git/branches, show, commit-files, stash (S:18313, 18842, 18454, 18593) | 1 git call | 10 s | at the edge | 15 s |
| POST /api/git/push, pull, fetch (S:18826) | 1 git call | 30 s, **not real** (helper keeps the pipe; measured: no answer after 120 s) | no (body) | none; open |
| other git writes (stage, unstage, discard, commit, checkout, branch, stash) | 1 to 5 git calls | 10 to 50 s | no (body) | none |
| GET /api/files/content (S:16051) | under isolation a stat and a read through the root helper | 30 s each = 60 s | yes | 65 s |
| GET /api/files/download (S:15995) | under isolation one read (whole body); without, streamed | 30 s | yes | 35 s |
| GET /api/browse (S:15540) | under isolation one list | 30 s | yes | 35 s |
| POST /api/files/search (S:15659) | grep or the root helper | 5 s (SEARCH_TIMEOUT_MS) | no (body; and under 10 s) | none |
| GET /api/files/tree (S:15916) | git ls-files or a walk, then a realpath of each result | 3 s + 3 s; the realpath pass none | yes if the realpaths are slow | none; open |
| DELETE /api/terminals/:id (S:15305) | under isolation one kill-session through the root helper | 15 s | yes | 55 s (20 s until 24 December 2026, see below) |
| POST /api/terminals (S:14449), task start and judge | under isolation new-session, list, hide status, 2 resizes, pipe capture through the root helper | about 15 s each, about 95 s in all | no (body) | none |
| DELETE /api/os-mappings/:userId (S:12505) | wait for creates (10 s), sweep, server stop, second pass (10 s each), uid check (5 s), one kill per terminal (10 s each); the account's lock | 45 s + 10 s per terminal; the lock none | yes (no body) | 150 s (10 terminals) |
| POST /api/os-mappings/:userId/suspend, reactivate (S:12396), PATCH /api/users/:id | session sweep (10 s + 10 s per terminal), getent/id | as above; spawnSync none | no (the page sends `{}`) | none |
| POST /api/os-mappings | getent/id (spawnSync, blocks the whole server), the uid lock | none | no (body) | none |
| POST /api/onboarding/apply, remediate (S:12997, 13031) | settings queue, tmux facts (2 x 2 s), then the doctor (26 s) | about 30 s; the queue none | no (body) | none |
| POST /api/tasks (S:13096) | rev-parse, worktree add, ln | 10 + 60 + 10 = 80 s | no (body) | none |
| DELETE /api/tasks/:id (S:13909) | worktree remove | 60 s | yes | none; refused under isolation, see open items |
| POST /api/tasks/:id/run-checks (S:13727) | every check | 120 s each, no total | no (body); 202 at once for the page | none; open |
| GET /api/operators (S:15014) | tmux probes, `ps`, pane captures | about 8 s; `ps` none | at the edge | none |
| GET /api/audit/export (S:11400) | streamed | first byte early | no | none |
| Push sends | never inside a request | 10 s per send | no | none |

Changed on 17 December 2026: each of the seven git reads now starts with the state-folder rule
(at most three git calls of 2 s each, `docs/plans/2026-12-17-security-scan-findings.md`), so
their limits are 6 s longer than the table says: 41 s for status and log, 61 s for diff, 21 s for
branches, show, commit-files and stash.

Changed on 23 December 2026: when `git log` fails, the log route asks one more git call (a status, to
tell a repository with no commit yet from a failure), so its limit is 51 s.

Changed on 27 December 2026: `commit-files` asks a second git call for a merge commit, and `show` one when git found
nothing (to tell a missing file from a missing commit), so the limit of both is 31 s.

Changed on 28 December 2026: with per-user isolation `show` may ask a third git call, for a missing file at a merge
named by a long id or name, so its limit is 41 s.
For a missing file in a folder `show` then asks for the folders of its path one by one, at most 20, so its limit is
now 241 s (6 + 3 x 10 + 20 x 10 + 5).

Changed on 24 December 2026: the end of a terminal answers only when the stop is proven, so its limit is 55 s: 25 s for
the stop and the question whether the session is still there (15 + 2 x 5), as long again for another end or a restore of
the same session that has to finish first, and the 5 s margin ([2026-12-24-session-end-proof.md](2026-12-24-session-end-proof.md)).

Also changed on 24 December 2026: without per-user isolation `POST /api/os-mappings/:userId/suspend` waits for the proof
that each session of the person has stopped. A request without a body would be cut, so the route sets its own limit with
`allowAnswerWithin` (`suspendAnswerSeconds`): 60 s for up to four active sessions, 95 s for five to eight, 130 s for nine
to twelve, and so on. That is 10 s before the stops, 35 s for each four sessions, 10 s for the account's own tmux server
and the 5 s margin. Past 255 s it has no idle limit until its own bound has passed.

The upload middleware runs **before** the route's own permission checks: `S:11101` reads the body
(and now sets the 35 s) after the sign-in gates (Cloudflare Access, the company sign-in gate, the
browser boundary) and after the transfer budget, while the folder's grant
(`resolveExecFsContext`, `resolveScopedFsPath` in the upload route) and the clipboard writer check
(`requireClipboardWriter` / `resolveClipboardHomeTarget`) run only when the route starts, after the
body is in memory. So a signed-in person without that permission can keep one of their two upload
slots silent until DeckTerm's own 408 after 30 s, instead of about 12 s (the 35 s are only Bun's
limit behind that answer). Before this change the same person could already hold
the slot for the route's whole total (15 minutes) with a body that trickles. Moving the body read
behind the route's checks is a larger change (both routes, the transfer budget and the error
answers); it is the next step if that difference matters.

**Changed later the same day** ([2026-12-16-upload-check-before-body.md](2026-12-16-upload-check-before-body.md)):
the upload middleware no longer reads the body; the route reads it after its own checks and makes
them again before the write. The 35 s are still set in the middleware, before the route's checks
(they can be slow under per-user isolation while the body pauses); a refused upload is answered as
soon as the checks are done, so the limit no longer lets a refused person hold anything.

## The rule

- `allowSlowAnswer(c, "<METHOD> <path>")` calls `server.timeout(c.req.raw, seconds)` with the
  route's number from `SLOW_ANSWER_SECONDS`. `c.env` is the Bun server (server.ts passes it to
  `app.fetch`); without one (tests that call `app.fetch` directly) nothing happens.
- Each number is the route's own worst case (the timeouts of the calls it makes one after another)
  plus 5 s. It covers those timeouts on the assumption that each call ends when its timeout fires
  and that the work around them takes less than the 5 s margin; it does not cover a wait with no
  timeout of its own (a lock, a child process that keeps its output pipe open after it is told to
  stop) or more work than the arithmetic counts (the unlink entry counts the default terminal cap
  of 10). Such a request can still be cut by Bun, as before. The uploads get the body's idle rule
  (30 s) plus 5 s, so DeckTerm's 408 comes first.
- The call sits after the checks that can refuse the request (sign-in, permission, input checks,
  the transfer slot of a download), right before its first slow call; a refused request keeps
  10 s. Two exceptions: the uploads (described above), and `GET /auth/callback`, where what is
  proven at that point is the sign-in flow's own state (this browser's single-use login
  transaction), not a signed-in person: the person is known only after the three calls to the
  identity provider that the limit is for. The doctor has no permission check of its own: every
  caller past the sign-in gates gets its (role-shaped) answer.
- Every other request keeps Bun's 10 s. No global `idleTimeout`, and the rule is never switched
  off: an idle connection costs a socket, and DeckTerm can listen on more than loopback. The
  WebSocket upgrade, its own idle rule and the trial-start server are untouched.
- Only routes that Bun cuts today are listed. A request with a body is not cut while its handler
  waits, and `server.timeout` does not change that, so listing those routes would do nothing.
- Side effect, measured: a connection that got a longer limit stays open for up to that limit after
  its answer when the client keeps it alive and sends nothing more; the next request on it is back
  on 10 s.

## Tests

- `backend/services/slow-answers.test.ts` (new, in `test:unit`): which route gets which number;
  a route not listed gets none; every number is over 10 and at most 255; the upload limit is a
  little over the body's idle rule; `allowSlowAnswer` calls the server and does nothing without
  one; the timeouts copied from other modules still equal their sources (the sign-in routes import
  this module and must not reach oidc-client.ts, so it cannot import them).
- `backend/git-actions.test.ts` (already a separate chained invocation): with a stand-in server
  passed to `app.fetch`, `GET /api/git/status` asks for 35 s after its checks; the same request
  for `/etc` is refused (403) and asks for nothing; `POST /api/git/fetch` (not listed) asks for
  nothing.
- No test with a real server and `idleTimeout: 1`: Bun's timer ticks about every 4 s, so a cut
  falls anywhere between 2 and 6 s (measured) and a reliable test would need 6 to 8 s per case.
  The proof with a real server is the private instance run above.

## What stays open

1. Network git has no real bound: after its 30 s timeout git gets SIGTERM, but its helper process
   keeps the output pipe open and the request never answers (measured: none after 120 s; the helper
   still ran). The same pattern (SIGTERM, then wait for the pipes) is in `defaultRunCommand` of the
   task runner, the doctor script and brokerExec without output limits. Not changed in this slice.
2. Waits with no bound of their own: the account's uid lock (a second account action waits for the
   first), `spawnSync` getent/id (blocks the whole server), the settings write queue, `ps` for the
   operators list, the realpath pass of the files tree.
3. Done (16 December 2026): waits that can exceed Bun's maximum of 255 s get no idle limit at all.
   Measured with Bun 1.3.5 on 127.0.0.1 with a raw TCP client: `server.timeout(request, 0)` lifts
   the limit (an answer after 270 s arrived, at 270.0 s); without a call a 20 s answer is cut at
   9.9 s. But the 0 stays on the kept-alive connection: after a 1 s answer the idle connection was
   still open when the client gave up (30 s and 45 s), where without the 0 it is closed at 9.9 s,
   and a `Connection: close` header on that answer did not close it either (still open 26 s and
   29 s after the answer). Calling `server.timeout(request, 10)` right before answering puts the
   normal rule back: the connection was closed 11 s after the answer. A next request on the same
   connection is back on the 10 s rule anyway (cut 8.9 s after it was sent). A request with 0 that
   never answers, given 10 s again by a timer after 20 s, was cut at 32.0 s; the same call on a
   request already answered, or whose client had closed, did not throw (and after the answer it no
   longer closes the idle connection: the restore has to come before the answer).
   So `allowAnswerWithin(c, seconds)` (services/slow-answers.ts) sets the route's own bound up to
   255 s and 0 past it; with 0 it also arms one timer for the bound that puts Bun's 10 s back, so
   "no limit" lasts only until the request's own bound has passed. Both routes call
   `restoreBunIdleLimit(c)` in a `finally` before they answer; it puts the 10 s back and clears
   the timer only for a request that still holds "no limit". The unlink route sets its bound a
   second time once the count of terminals is final (the lock held, the mapping suspended, the
   creates in flight waited for, right before the first stop), so the wait for the lock does not
   eat the stops' budget and a terminal created meanwhile is counted. Two routes use it: unlinking an account gets the table's 150 s for up to 10
   terminals and 10 s more for each terminal of the person over that (the ones in memory and the
   brokered sessions recorded active), so no limit from 21 terminals on; a check run without
   `Prefer: respond-async` gets its number of checks x 120 s + 5 s, so no limit from three checks
   on. With the header nothing changed. A request that outlives its own bound (a check whose child
   keeps its output pipes open, item 1; an account lock held by something stuck) is cut about 10 s
   after the bound, as Bun cut it about 12 s after its start before; the work goes on in the
   server either way.
4. `DELETE /api/tasks/:id` (worktree remove, 60 s) has no body and can be cut; it is not listed
   because tasks run only without isolation and a local worktree remove is fast. Add
   `"DELETE /api/tasks/:id": 65` if that turns out wrong.
5. The upload routes' permission checks ran after the body was read (see above); fixed in
   [2026-12-16-upload-check-before-body.md](2026-12-16-upload-check-before-body.md).
6. If a later Bun starts cutting requests whose body has arrived, the routes marked "no (body)"
   need numbers too; the numbers in the table are their bounds.

## Second slice: network git's real bound

**Why the wait went on.** `runGit` (backend/server.ts, the direct branch) started git with
`Bun.spawn`, armed `setTimeout(() => proc.kill(), timeoutMs)` (SIGTERM to git alone) and then
awaited `new Response(proc.stdout).text()`, `new Response(proc.stderr).text()` and `proc.exited`
together. For an http remote git runs `git remote-http` and `git-remote-http` as children, which
inherit git's stderr. After the SIGTERM git was gone but the helpers were not, so stderr never
reached its end and the call never answered. `runBoundedCommand` (services/bounded-command.ts,
the tmux client helper) half-does it right: it kills with SIGKILL at the limit and then waits for
the pipes at most the limit again, so it always answers, but it kills only its own process and
leaves any child running. No helper in the code stopped a whole process group.

**The cure.** `runCommandGroup` (services/bounded-command.ts) starts the command with
`Bun.spawn({ detached: true })`, which calls setsid(): the command leads a new session and process
group whose id is its pid, without a controlling terminal (no `setsid` binary is needed; Bun
1.3.5 does it in the child before exec). A call ends in one of three ways:

- It ends by itself: git exits and both pipes reach their end. Read exactly as before: same
  arguments, same environment, both pipes to their end, decoded as Response.text() did (a byte
  order mark dropped, invalid bytes replaced); a failed read is thrown, as before.
- Git exits by itself before the limit while a pipe is still open (a background child of a hook
  that left the group holds it): the pipes get an idle limit of 1 s (`GROUP_DRAIN_MS`): each
  chunk with bytes starts the wait again (an empty one does not), and the wait is declared over
  only after the reads had a whole turn of the event loop, so a late loop does not cut output that
  was waiting in the pipe. A last bound of 3 s from git's exit (`GROUP_DRAIN_MAX_MS`) ends a pipe
  that keeps trickling; 3 s keep a call within its limit + 3 s, under the 5 s margin of the
  per-request limits above. Either way only the reads stop: the call returns git's own exit code
  with everything read, marked `pipesHeld`, and says for each pipe whether its end was seen
  (`stdoutEnded`, `stderrEnded`). Nothing is signalled; that child is left alone, as in a
  terminal. This is also the path of most ordinary calls (git's exit is often seen before the end
  of its pipes), which then end as soon as the pipes do. runGit (`gitCallResult` in server.ts)
  reports success only when git ended with 0, the output was not cut AND stdout ended; when git
  ended with 0 but stdout did not end, the call fails with "git ended, but something it started
  kept its output open, so the result may be incomplete". For a write (a commit, a push) the
  change may still have happened; the page's next refresh shows it (before this slice such a call
  never answered at all). A stderr that did not end does not make a call fail.
- The time limit, or the output limit of 64 MiB for stdout and stderr together
  (`GROUP_OUTPUT_MAX_BYTES`), fires while git has not ended: the whole group gets SIGTERM (`process.kill(-pgid,
  "SIGTERM")`), and 1 s later (`GROUP_KILL_GRACE_MS`) SIGKILL, also when the call has answered by
  then (an unref'd timer: a child that ignores SIGTERM and closed its pipes would survive
  otherwise). 1 s after the SIGKILL the reads are given up and the call answers at once, without
  waiting any longer for git. So a stopped call answers at most about 2 s after its limit: `{ ok:
  false, output, stderr, code }` with code 143 (SIGTERM) or 137 (SIGKILL), or 124
  (`GROUP_STOPPED_CODE`) when git reported nothing or 0, which the network routes turn into 400
  "Git push/pull/fetch failed". When git wrote nothing to stderr, runGit puts a plain sentence
  there ("git did not finish within 30 seconds and was stopped", or "git wrote more than 64 MiB
  and was stopped"); no caller reads stderr in a way this changes (the not-a-repository check reads
  git's first line, the root helper's prefixes are never this sentence). The output limit reached
  after git ended only stops the reads. A group is stopped at most once per call, by one function
  that also serves a call that threw.

Why the signals reach only this call's processes: the SIGTERM is sent only while DeckTerm has not
seen git end (its exit has not been reported here); until git is reaped its pid cannot be given to
another process, so the group id is still this call's, and Bun reports the exit when it reaps git.
The SIGKILL follows after the grace on a timer, which a blocked event loop can delay; by then git
may have been reaped and the group emptied, and its id could name another group only if the
kernel's pid counter wrapped (pid_max, at least 32,768 process starts) between that reaping and the
SIGKILL. A git that was seen ending by itself before a limit is never signalled. A signal that fails
for another reason than "no such group" is kept in the result (`signalError`), or logged in one line
when the call has already answered. A call that throws (an observer that fails, a read error) first
lets a pending report of git's exit run, then stops what it started through the same one stop;
its timers do not outlive it except that SIGKILL.

Why 64 MiB: no caller of runGit caps its output (diff, show, log and status return what git
prints), so this is the only bound against a hook or a pathological repository filling memory
within the time limit (chunks, the joined buffer and the string are three copies). The largest
honest outputs are a whole working tree's diff or status and `git show` of one file at a ref; the
editor already refuses files over 2 MiB, and a JSON answer of 64 MiB is far past what the panels
can show. An honest call could pass it only with `git show` of a file over 64 MiB, which the
page cannot show either.

`runGit` uses it for every direct git call (reads with their 10 s, network actions with 30 s), so
the Git panel's reads also leave nothing in the group behind when a helper outlives git. A side
effect: git and its children never have a controlling terminal, so nothing can ask on one; under
systemd DeckTerm never had one anyway.

**A remote that asks for a name or a password.** `runGit` sets `GIT_TERMINAL_PROMPT=0`, so git's
own prompt fails at once. The environment keeps `HOME` and `SSH_AUTH_SOCK`
(services/terminal-env.ts), so the person's credential helper and ssh agent apply; `DISPLAY`,
`SSH_ASKPASS` and `GIT_ASKPASS` are not passed by DeckTerm. Without a controlling terminal ssh
cannot ask on a terminal. Whatever waits in another way (a credential helper, an askpass program
named in the person's git configuration, a hook) can still wait, but now only until the time limit,
and it ends with the group. No environment change was made.

**Measured on the private instance** (port 4297, `POST /api/git/fetch` in a repository whose
origin is an http address that accepts the connection and never answers):

| | Answer | Processes left after the answer |
|---|---|---|
| Before (c2ca5be) | none after 45 s (curl gave up) | `git remote-http` and `git-remote-http` still running |
| After | 400 `{"error":"Git fetch failed","message":"git fetch failed"}` after 30.1 s | none |

**What the page shows.** The Git panel's Fetch, Pull and Push show `formatGitError`
(web/git-error.js): now "Git fetch failed: git did not finish within 30 seconds and was stopped"
(before the fix round "Git fetch failed: git fetch failed", because git prints nothing when it is
stopped). The page was not changed. Auto-fetch (web/app.js runAutoFetch, on the interval set in Settings) shows nothing
and simply tries again at the next interval; before this change each of those tries against a
silent remote left a request open and two helper processes running.

**Under per-user isolation** the three network routes are refused with 403 before git starts, and
brokered git goes through the root helper (brokerExec), which this slice does not touch: nothing
to do there.

**The same "signal, then wait for the pipes" shape elsewhere (open; not changed):**
- backend/task-runner.ts:255 `defaultRunCommand` (task checks, `bash -lc` with the person's own
  commands: the likeliest to leave children);
- backend/onboarding-doctor.ts:375 `commandOutput` and :1796 `scripts/doctor.sh`;
- backend/services/broker-client.ts:258 `brokerExec` without output limits (SIGTERM to sudo, then
  the pipes);
- backend/services/fs-executor.ts:247 (the local file helper);
- backend/telemetry.ts:888 `runGitCommand` (the agent badges' git calls);
- backend/server.ts:6837 the files tree's git call, :4816 and :5021 the search's grep passes;
- backend/service-lifecycle.ts:266 and backend/services/person-limits.ts:89 (systemctl),
  backend/services/agent-harnesses.ts:114 (agent version probes).
Each could move to `runCommandGroup`; the task checks and the doctor script first.
