# Per-user isolation: account lookups that fail, and resize (delivery record)

Built on `fix/isolation-lookup-resize`. Each fix came with tests that failed before it. Rules first, then the limits
that stay.

## 1. A lookup that failed was read as "the account is gone"

**What happened.** With per-user isolation on, every terminal, file, search and git request first checks that the
person's Unix account still is what the link says, with `getent passwd`, `id -G` and `getent group`. A lookup that
itself failed (a program that could not be started, any non-zero exit, no output) was read as "not there", and a
failed `id -G` as "no groups". Either one suspended the person's link and ended all their sessions. A lookup that
did not return blocked the whole server, because the server waits for it.

**The rules now** (`backend/services/os-mapping-eligibility.ts`):

- A lookup has three answers: there, not there, could not be checked. "Not there" is only `getent`'s own exit
  status 2 without output. `id -G` is asked only for an account `getent` has just found, so its failure is never
  "no groups". Everything else could not be checked: not started, ended by a signal, another exit status, output
  that is not an entry, no answer within 3 seconds (the program is then ended).
- A lookup's answer is exactly one line; an answer of several lines could not be checked.
- A lookup that could not be checked throws an error of its own. A caller that does not handle it changes nothing.
- The passwd entry is compared with the link before the account's groups are looked up, on a request and at
  start-up. An account that is gone, or has another user or group number than the link records, suspends the link
  although a group lookup failed.
- A request that meets it is refused with 503 and the reason `os_account_unchecked`, with one audit row that names
  the failed lookup and no account. The link stays active and no session is ended. The page shows a sentence that
  says so and offers to try again.
- A lookup of the required group or of one of the privileged groups that could not be checked refuses the request
  too: without the number of a privileged group its members would pass as ordinary accounts.
- Start-up leaves a recorded session of such an account active and unattached, and judges it again when it is next
  opened.
- A new terminal whose second check, after it has started, could not check the account is taken down again; only
  that terminal. Two audit rows follow: the refusal, and `os_mapping_postcheck` for the terminal, whose details name
  the refusal's reason.
- An account link is neither made nor reactivated for an account that could not be checked (503
  `account_unchecked`). The list of links says "could not be checked" for that row, and the Setup report has a
  warning of its own.
- Removing a link does not wait for the lookup. It needs the passwd entry alone; when that cannot be read, the
  recorded home folders are revoked and one log line says that a folder given outside the record may be left.
- A lookup that ran into the time limit is not started again for 10 seconds, per program and arguments. Only a
  time-out is remembered; an answer never is, so every request still checks the live account.
- An account that is really gone, a changed user or group number, a lost required group and a gained privileged
  group suspend the link and end the sessions as before.

**Limits that stay.** A directory service that is down in a way that makes the lookup answer "not found", or list
fewer groups without an error, cannot be told from an account that is gone or changed. The list of links, the
Setup report and start-up check the people one after another, so a directory that hangs costs up to 3 seconds per
linked person there.

## 2. A terminal's resize went to the shared tmux server

**What happened.** Under isolation a terminal's session lives in the person's own tmux server, reached through the
root helper. The resize, the size set before a reconnect's replay, the replay's capture and the size a linked view
starts with asked the shared server instead, which does not have that session. The window kept the size of its
last attach (cut off in a smaller tile or on a phone), the replay fell back to the text held in memory, and the
resize was answered as done.

**The rules now** (`backend/server.ts`, `backend/services/brokered-tmux-backend.ts`, `backend/tmux-client-size.ts`):

- Every tmux call about one terminal goes to the backend that created it, else to the shared server.
- The person's own server is resized in the same order as the shared one (grow the window first where it grows,
  then the attach client, then the final size); both backends use one function for the order. Only request forms
  the root helper already allows are used, and a test passes each of them through the helper's own check.
- A resize that tmux does not confirm is an error on both backends: it is logged with the terminal's id, and the
  resize route answers 502 ("The server could not confirm that the terminal took the new size"). The socket has no
  answer for a resize, so there it is only logged. A replay whose resize is refused still sends the screen. A create
  or an attach goes on when the size is refused, as before.
- When the first step of a resize already put the window at the final size, the resize counts as taken, also when
  the repeated last step fails.
- A linked view takes only the size from the person's own server, within the usual limits, and keeps the folder
  the server checked for the source.

**Limits that stay.** The resize through the root helper was tested against a real tmux server with the attach
client on its own terminal, and each request against the helper's check, but not through an installed root helper.
With two views of one session open under isolation, the other view's attach client keeps its own size. Each resize
of an isolated terminal is several runs of the root helper, bounded at 5 seconds each. The size set before a
reconnect's replay is applied to the window first, as before this change; when the window is larger than the
terminal's recorded size, another open view of the same session can show tmux's fill frame for a moment.

## 3. A resize rearranged the panes of a split window

**What happened.** After every `resize-window` both backends also sent `resize-pane` with the window's size. For
a window with one pane that changes nothing: the pane always fills its window. In a window a person had split, it
gave one pane nearly everything (two halves of 70 and 69 columns became 1 and 138) and ended a pane's zoom, on
every resize of the terminal.

**The rule now.** A resize sizes the window only. Create, attach, the live resize, the size before a replay and a
linked view all use the one helper. The root helper still allows the request; it is no longer sent, so a resize of
an isolated terminal needs fewer runs of the helper.

**Limit that stays.** tmux spreads a size change evenly over the panes of a split window, not in proportion to
their sizes.
