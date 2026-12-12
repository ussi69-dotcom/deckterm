# The Unix wall for administrators (audit M11): delivery record

Audit row: `docs/audits/2026-12-11-project-upgrade.md`, part (c), row M11 ("under isolation the real wall is each
account's Unix permissions, not DeckTerm's allowed folders"). Branch `feature/admin-m11-unix-wall`, made from `dev`
on 12 December 2026. Nothing was installed or changed on any host.

## In plain words

With per-user isolation on (each person's terminals, files, git and search run as their own Unix account), a
folder given to a person in Settings → Users narrows what DeckTerm's panels do, but the person's Unix account
decides what their shell can reach. Nobody had written down for the server's administrator what must match, and
nothing showed a mismatch. Now the install guide has a checklist, and the Setup doctor shows owners and
administrators where grants and permissions disagree.

## What was true before (checked in the code)

Line numbers are those of this branch.

| Surface | What a grant restricts under isolation | Where |
| --- | --- | --- |
| Terminal | The start folder must lie lexically inside a registered folder, and `terminal.create` and `root.use` must pass on it; after the start the shell is bound only by the account's permissions. | `backend/server.ts` `resolveBrokeredStartDir` (6942-6972) and the terminal create route (13330 onward); root helper `chdir` as the person, `scripts/broker/deckterm-broker` 2100-2106 |
| Files, editor, upload, download, Trash | Confined to the granted folder (`openat2` with `RESOLVE_BENEATH` and no links), as the person. | `backend/server.ts` `resolveScopedFsPath` (6803 onward); `scripts/broker/deckterm-fs-helper` 24-35, 315-319 |
| Git, search | Start below the granted folder through a walk that follows no link; git does not look above it (`GIT_CEILING_DIRECTORIES`); not a chroot. | `scripts/broker/deckterm-broker` 1826-1840, 1932-1971, 1263-1274 |
| Pasted image | Needs `root.use` on the person's own home; written as the person into `.deckterm-clipboard`. | `backend/server.ts` `resolveClipboardHomeTarget` (1606-1614) and `pasteClipboardImageIntoHome` (1747-1754) |
| Groups | The root helper reads the account's groups from the system (`getgrouplist`) at every request and installs exactly that set; a person's terminals come from their tmux server, which keeps the groups it started with. | `scripts/broker/deckterm-broker` 365-376, 1757, 2034-2050; `backend/services/brokered-tmux-backend.ts` 235-247 |
| sudo | Accounts in root's group, `sudo`, `wheel`, `admin` or `DECKTERM_PRIVILEGED_GIDS` cannot be linked; every process the root helper starts has no-new-privileges set; the sudo rules themselves are not read. | `backend/services/os-mapping-eligibility.ts` 75-111; `scripts/broker/deckterm-broker` 379-388, 2052 |
| Shell umask | A shell starts with umask 022. | `scripts/broker/deckterm-broker` 2857 |

The Setup doctor already had, under isolation and for administrators only: granted folders reached through a link
while the installed root helper files differ (`linkedRootDoctorCheck`), granted folders kept as spelled because a
link on their way is untrusted (`untrustedLinkRootDoctorChecks`), and the per-person limits
(`personLimitsDoctorCheck`). Nothing compared grants with permissions. The documents said the principle
(`docs/security-model.md` sections 4, 8.1, 9.1, 9.7) but gave the administrator no checklist.

## What was built

- **Document**: `docs/install-dedicated-server.md`, section 7, new part "Before the first colleague: Unix
  permissions are the wall": what the wall is and is not, a table of what the grant and what the account decide
  per surface, an 11-item checklist (account per person, private primary group, closed home, a group per project
  folder with exactly the people given it, a root-only parent folder, nothing open to everyone, group changes and
  the tmux server, network mounts, a shared scratch folder, sudo, logins without DeckTerm), DeckTerm's own limits,
  and what the new doctor lines show and do not show. It is a part of section 7, not a document of its own: section
  7 is where the administrator sets isolation up, and the part is short enough not to bury the guide. Step 5 of
  "Install it" and section 8.7 point to it; `docs/security-model.md` section 9.1 links it.
- **Setup doctor** (`backend/services/unix-wall.ts`, wired in `backend/server.ts` next to the other isolation
  lines): for owners and administrators with isolation on, for each enabled person with an active link, compares
  the folders given to them by name (`root.use` grants on a registered folder) with what their account may do,
  using `stat` on every folder on the way (also along the real path when a link is on it) and the account's groups
  from `getent` and `id -G` (the existing `gatherOsAccountFacts`). Warnings: cannot enter (naming the folder that
  stops it), can enter but not list, a granted folder or home open to every account (only when every folder above
  it lets others pass), a granted folder a member who was not given it can read, an account that no longer matches
  its link. At most 12 warning lines, then one with the rest, and one summary line `unix-wall`. No new root power,
  no new helper command, nothing run as the person.
- **Tests**: `backend/unix-wall-doctor.test.ts`, 20 cases, registered in `test:unit`.
- **CHANGELOG.md**: one line under Unreleased, Added.

## How the new tests were seen to fail first

The test file was written before the module and run first: it failed with "Cannot find module
'./services/unix-wall'" (0 pass, 1 fail). After the module: 20 pass. Four mutations of the module, one at a
time, each turned exactly one case red (owner class united with the group class; the "every folder above lets
others pass" condition removed; the real path of a link ignored; administrators listed as readers who were not
given a folder); the restored module passes all 20.

## Not proven

- The route glue in `backend/server.ts` is not covered by a test: no existing test runs the doctor route with
  isolation on (it needs the root helper). A one-off script fed a real foundation database (a member, a link, a
  granted folder) through the same list functions into the module and got the expected person and an ok line;
  `bun x tsc --noEmit` covers the types.
- Nothing ran on a host with isolation on, real person accounts, ACLs or a network mount. The network-mount advice
  (root_squash) is marked in the guide as not tried.
- POSIX ACLs are not read: on a folder with ACLs the lines can be wrong in either direction (the guide says so).
- The cost of two `spawnSync` calls (`getent`, `id`) per linked person per doctor request was not measured.

## Follow-ups (not built)

- The planned doctor line for a granted folder inside a folder other accounts may write without the sticky bit
  (`docs/security-model.md` section 9.7) would fit this module.

## Fix round 1 (outside review)

- A stat error other than "not there" (ENOENT, ENOTDIR) or "may not look" (EACCES, EPERM) is now its own probe
  kind, `fault`: one warning line per folder names the folder and the error code, and the summary line is a
  warning. Before, such an error counted as "may not look" and the summary could read "they agree".
- Every distinct folder that one of the three checks (own folders, open to everyone, members not given it) could
  not judge is counted in the summary; before, checks 2 and 3 skipped such a folder silently.
- When something could not be checked and no mismatch was found, the summary says "no mismatch in what could be
  checked" instead of "they agree". One assertion of this branch's own test was changed for that (the case
  "folders the service account may not look into, or that are missing, are counted, not judged").
- Written down (module header, install guide section 7): a chain of links is not followed hop by hop, so a middle
  link in a folder the account cannot pass is not seen.
- Three new cases, written first and seen failing (4 fail with the changed assertion), then 23 pass; four
  mutations of the new code each turned their case red.
