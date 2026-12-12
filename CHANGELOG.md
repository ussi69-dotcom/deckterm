# Changelog

What changed in DeckTerm, for the people who run it and use it. The format follows
[Keep a Changelog](https://keepachangelog.com/en/1.1.0/) and version numbers follow
[Semantic Versioning](https://semver.org/spec/v2.0.0.html). DeckTerm has had no numbered release yet; the first will be
`1.0.0-rc.1`.

## [Unreleased]

### Added

- One command installs DeckTerm on a clean Debian or Ubuntu server under an ordinary account (`scripts/install.sh`). The few steps that need root are a separate, short script it prints for you. It can also uninstall what it installed.
- A setup card in the empty workspace guides the first owner. The one-time setup token renews itself, is never shown on the page or in the log, and the card says when it expires and which command prints a new one.
- Start-up checks the whole configuration and lists every problem at once instead of stopping at the first.
- The doctor (the health check on the command line and in the Setup panel) reports every problem at once, finds the port the server really uses, and with `--unit` also reads the settings of the systemd service.
- Start-up refuses a tmux older than 3.4 and warns when the tmux program and the running tmux server are different versions. A script builds tmux 3.8 in your home folder without root.
- Administrators see a list of everyone's sessions and can end one, but cannot read or type into another person's terminal. A person whose session was ended is told who ended it.
- An agent session started outside DeckTerm that is waiting for an answer now sends the "needs input" push notification.
- DeckTerm has its own logo: app icons, the browser tab icon and the mark in the toolbar and launcher. The toolbar mark gives its room to the tabs when the tab strip is short of space, so a fifth tab still fits one row on a 1400px window.
- The health answer (`/api/health`) includes the version number.
- Company sign-in with a Microsoft account (Entra ID) is built but switched off: no server uses it yet. Signing in, signing out and terminals work in that mode. The app has a Sign out control, tells you once when your sign-in has ended and offers to sign in again (your terminals keep running), and an owner adds a colleague by their Entra object ID in Settings, Users. The install guide has a section for the administrator who switches it on, and the Setup doctor checks its settings by name.
- In Settings, Users the owner links each person to their Unix account (with per-user isolation on), gives a member a folder in one step and takes it away, and can do both while adding the person. Each row says in words what the person can do, a refusal appears in the row as a sentence, and the list fits a narrow window and a phone. A person without a folder is told who gives one and where.
- A version tag can publish a release archive (`deckterm-<version>.tar.gz` with its packages, a checksum file and a build attestation). A server installs it without the package registry, and every file is checked against the archive's own list first. No release has been published yet.
- `scripts/owner-transfer.ts` gives the owner role to another person (with company sign-in also to an Entra account not added yet) from the server while DeckTerm is stopped, ends every sign-in and records one audit row; the sign-in page now says when a setup token was used up without making an owner and that a restart of DeckTerm makes a new one.
- Per-user isolation (each person's shells run as their own Unix account) gained a version check with its root helper, home folders that come back after a restart, ending all of a person's sessions when their access is taken away, and sessions that keep running across a restart of DeckTerm (each is given back only after its owner, account and tmux session are verified). A terminal whose server-side connection dies is connected again instead of being ended. It stays off unless a server turns it on.
- With per-user isolation on, a terminal shows its agent state and the folder its shell is in, and a pasted image lands in a private folder of the person's own home (`.deckterm-clipboard`), where their shell and agent can read it.
- The installer switches company sign-in (Microsoft Entra ID) on in the same one command: `scripts/install.sh` with `--entra-tenant`, `--entra-client-id`, `--entra-key-file` and `--entra-cert-file`. Before it changes anything it checks the IDs, the key and the certificate with DeckTerm's own start-up check and says what is wrong and where the right value comes from; it takes the key only as a file path, never prints it, and refuses to mix company sign-in with Cloudflare Access. The install guide's section 8.0 is that command.
- Settings has an Audit trail for the owner and administrators: who was allowed or refused what, newest first, with filters and "Load more", and an export as CSV (for a spreadsheet) or JSON Lines (for tools), at most 50,000 rows per export. Each export is itself recorded. The trail now also records git changes made in the Git panel (stage, commit, switch branch, stash, discard, push, pull and more), uploads, new folders, renames, and access a person has through a grant. Such a change is recorded before it is made; when it cannot be recorded it is not made, and the page says so.
- `scripts/upgrade.sh <version>` upgrades a server set up by the installer to a published release after checking its checksum, its build attestation and every name in the archive, and `scripts/rollback.sh` goes back to a release that is still installed. Both read the port and the service from the install record.
- An operator can see inside a running server. `/api/health` checks that the database and the state folder can be written, that there is free space, that the tmux server answers and (with per-user isolation) that the root helper fits, and answers 503 "failing" when DeckTerm cannot do its job; a warning such as a nearly full disk keeps it at 200, so a deploy does not roll back for it. Administrators see which check fails in Setup, and the journal gets one `[health]` line when a check changes.
- A restart or a deploy no longer cuts requests and database writes in flight: DeckTerm waits up to 5 seconds (`DECKTERM_SHUTDOWN_GRACE_MS`) and tells open pages that the server is restarting, so they reconnect at once. tmux sessions keep running as before. A second stop signal exits at once.
- Start-up checks every number and switch setting against its bounds and refuses a value it cannot read, naming the setting and the accepted form; a typo can no longer silently remove a limit such as the terminal cap.
- About fifty kinds of failure (a failed write of a session row, a failed tmux kill, a failed audit row and others) are now logged as one error line each without debug mode.

### Changed

- A second person can be invited only when per-user isolation is on or the server declares a trusted team (`DECKTERM_TRUSTED_TEAM=1`). Without it, everyone shares one account's power. People who already exist keep working.
- A misspelled or unknown sign-in mode (`DECKTERM_PUBLISH_MODE`) now stops start-up with a plain message; it used to be ignored. Check yours before you upgrade.
- With per-user isolation on, DeckTerm needs the root helper of this release. Install it again before you upgrade (`scripts/broker/install-broker.sh`); with an older one the server refuses to start and says so.
- A refused request shows a message with the reason and what fixes it, instead of a bare browser alert.
- The systemd service file needs no editing; it is copied as it is. The example settings file now asks for Cloudflare Access sign-in by default.
- The interface has a calmer look: neutral surfaces, one light primary button, and amber only where an agent needs you (agent badges, warnings and git "modified" are neutral now). The Accent setting no longer offers orange (a saved orange becomes blue), and a tab or tile-group colour that was amber or orange changed once.
- With per-user isolation on, the features that do not work in that mode yet (Tasks, push, pull and fetch, operator sessions, the quick-open file list and uploads over 2 MB) say so in one plain sentence with what to use instead, rather than failing with an unexplained refusal.
- Tasks (the supervised task runner) asks the server only while its panel, the IDE Tasks view or the Task Board tab is open on a visible page. With them closed, a page asks once when it loads and once each time you come back to it, so the toolbar badge and the "needs you" toast arrive then instead of within 15 seconds. Before, every open page asked every 15 seconds.
- The task status "draft" is gone: nothing ever set it. For API clients: `PATCH /api/tasks/:id` with `"status": "draft"` is now refused with 400, and a stored task that still says "draft" reads as "needs-user".

### Fixed

- An upload no longer replaces a file of the same name without asking. The Files panel asks once per upload: keep both (yours gets a free name such as "notes (1).txt"), replace (the old file goes to the Trash first; if that fails, nothing is replaced) or cancel. A script or older page that sends no choice is refused with a plain answer and never overwrites (`onExists=keep_both` or `onExists=replace` on `POST /api/files/upload`).
- Saving a file that changed on disk since you opened it now shows both versions side by side and lets you keep yours (the version on disk goes to the Trash first), use the disk version, or save yours as a new file. Before, the only advice was to close and reopen, which lost one of the two.
- Replace across files can be undone. Before a file is changed its earlier content is kept in the Trash for 7 days (for the latest 20 replaces per person and folder), and the result offers Undo, which puts every changed file back and leaves alone, with a reason, a file that changed again since.
- With per-user isolation on, file operations (list, read, write, upload, Trash) now work in a granted folder whose own path goes through a symbolic link, such as a folder in a home under a linked `/home`, when only root or the person could have placed that link. A link that another account could change (one in a shared or group-writable folder, for example) is now refused for files, git and search alike, with a sentence that says to grant the folder by its real path; DeckTerm no longer resolves such a link itself when it stores an allowed folder or a person's home, and the Setup doctor names each folder kept that way. A link inside a granted folder is still never followed. Administrators: run the root step with `--isolation` again from this release (`scripts/broker/install-broker.sh`), as after every upgrade; until then such a folder stays refused and the Setup doctor names it. The root helper also starts git with English messages now, so a folder that is not a repository is recognised whatever language the helper's configuration sets.
- Run Checks in Tasks no longer holds one request open for the whole run (up to two minutes per check). The page asks for an early answer and shows the result when the checks finish. For API clients: `POST /api/tasks/:id/run-checks` with the header `Prefer: respond-async` answers `202` with the task in "checks-running" as soon as the run starts; read the result from `GET /api/tasks/:id`. Without that header nothing changes: `200` with the finished result.

- In replace across files, one file with more matches than the preview can show no longer blocks the replace in every other file; that file is left out and says why and what to do.
- A search with a regular expression that is not valid now says so, with grep's reason for the pattern, instead of answering "No results". A folder with a file that cannot be read no longer makes a valid search look like an invalid pattern.
- A file whose name holds a line break is now found by search and replace under its own name.
- Your own prompt tools (starship, for example) again see whether the last command failed; DeckTerm's prompt hook used to report every command as a success to them.
- In the Git panel, staging, unstaging, discarding or showing the diff of a file while git is busy, does not answer in time or fails for another reason (a configuration file it cannot read, for example) is now refused with a reason and changes nothing, instead of guessing the folder and possibly acting on another file of the same name.
- In the Git panel, staging, unstaging, discarding, the diff or the history of a file is refused with a reason when the repository under the panel's folder changed since the list was shown (a new repository made in a subfolder, for example), instead of acting on another file of the same name; the panel refreshes its list.
- Screen output and a "command finished" or "agent done" signal are no longer lost when DeckTerm's shell signal arrives split across two reads.
- One stopped operator session no longer makes the Agents panel's operator list hang for everyone.
- A long task conversation keeps its newest messages once its message log passes 1 MiB; they used to disappear all at once, and a new message got an empty answer.
- The Setup panel shows the result of a new check after a failed check that followed a good one, instead of staying blank until a reload.
- The command palette asks again whether a folder is a git repository after a failed answer, and shows new branches after a short while, instead of keeping its first answer until a reload.
- A refused background git fetch stops for that folder only; other folders keep fetching.
- Settings search on the Users tab filters the list of people, and typing no longer loads every person and their access again on each key.
- A search that a newer search stops now says it was cut short, and a replace preview built from it offers nothing to apply and asks you to press Replace again, so a replace can no longer change only some of the matching files and call itself complete.
- Search and replace still hide files whose names look like secrets, but now say how many files they left out for that reason (a count only, never their names; "at least" when the search was cut short). With per-user isolation on, search and replace do not give this count yet.
- A request body that is valid JSON but not an object gets a clear answer instead of a server error.
- A folder whose name contains `#` or `%` opens as named, and its terminal transcript is recorded.
- Discarding changes in the git panel works for file names with spaces or other special characters, and the history keeps commit subjects that contain `|`.
- Resizing a tile by a corner, or by its left or top edge, pushes the tiles beside it instead of being refused or covering them.
- A double click on a session in the Agents panel or the Sessions list opens it once instead of twice.
- A second image pasted soon after another clipboard message no longer leaves "Uploading image…" on screen until it is closed by hand.
- In fullscreen, Escape in the scrollback search bar closes only the bar and no longer leaves fullscreen.
- Typing in the toolbar's folder field no longer saves each keystroke as the default folder; the folder is saved when you confirm it.
- A program that reports its folder with a malformed escape no longer stops that terminal's output.
- The git panel works when its folder is a subfolder of the repository and the repository's top folder lies inside the folder you have access to: staging, unstaging, discarding, the diff, opening a file and resolving a merge conflict reach the file git listed. With per-user isolation on, this needs the root helper of this release (run `scripts/broker/install-broker.sh` again as root). Where the top folder cannot be used from there (it lies outside the folder you have access to, belongs to another repository, or the root helper is older), staging, unstaging, discarding and the diff of a file are refused with a reason instead of guessing which file was meant.
- One failed restore, move to Trash or permanent delete no longer leaves the item stuck and the whole Trash of that folder unreadable: the item stays listed with the reason it failed.
- On the Users tab of Settings, the search box says "Search people and sessions" and filters the sessions list as well as the people, and each list says when nothing matches.
- The command palette no longer offers git branch commands for a folder that is not a git repository, or where git fails to list the branches.
- Dragging the corner where four tiles meet moves that point for all four tiles; the tile diagonal to the dragged one is no longer covered.
- In a git panel opened in a subfolder whose repository's top folder lies above the folder you have access to, opening a file, the side-by-side diff and resolving a merge conflict now reach the file git listed, or say that it lies outside your folder, instead of a file of the same name in the subfolder.
- The history of a file opened from a subfolder of a repository now lists that file's commits and shows its own revisions; where the repository's top folder cannot be used from there, the history says why instead of showing an empty list.
- A Trash item whose restore or permanent delete failed now says why on its own row and in the failure message (also the Undo notice's), in a plain sentence with the code an administrator can look up, until the next action on it succeeds; every reason the Trash shows reads as a sentence instead of a bare code.
- A permanent delete that fails on a read-only part, or one that belongs to another account, is reported as a permission problem instead of an input/output error.
- A file that changed or disappeared while it was being moved to Trash no longer leaves a Trash item that "cannot be restored": the delete says that nothing was moved and why, and the Trash stays clean. An older record of a file that never reached the Trash says so and offers "Remove from list", which leaves your folders untouched.

### Security

- Tasks need the same permission as opening a terminal, and their folder checks hold against links, a folder that disappears and access withdrawn while they run.
- The setup answers no longer show folder paths to people who do not need them.
- Names and terminal text in the Sessions sheet and the folder picker are always shown as text, never as page markup.
- The deploy pipeline pins every third-party step and trusts only the server's stored host key; only `main` can deploy.
- Pasting an image needs a known, enabled account. The paste route had no access check: someone who passed the edge sign-in but was never invited, or was disabled, could write files into the server's folder.
- With company sign-in, the health answer tells someone who is not signed in only that the server is up and which release it runs; the number of terminals, the limit and the uptime are for signed-in people.
- With company sign-in, the Setup doctor no longer reads the sign-in key again for people who may not see everything in Setup: they see what start-up found, and no line names a sign-in file. An administrator who may see everything still gets the full check of the settings file.
- When an administrator disables a person, the audit record of the sign-ins this ended now names that administrator.
- Before the first owner exists, wrong setup tokens leave at most a few audit records a minute, then one record with the number held back.