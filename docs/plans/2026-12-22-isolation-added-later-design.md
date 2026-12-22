# Per-user isolation added to a server installed without it (design note)

Status: built on `feature/isolation-added-later`. Delivery record:
[2026-12-22-isolation-added-later.md](2026-12-22-isolation-added-later.md).

## The problem

Per-user isolation (`DECKTERM_OS_ISOLATION=1`) was described only as a choice made at install time (install guide,
section 7, "Install it"). A server installed without it can get it later with the pieces that exist: the root step
with `--isolation` from a root-owned copy of the release, `scripts/isolation-on.sh`, then Unix accounts and links.
Nothing said so. Worse, the installer run again with `--isolation` on such a server answered a bare "Nothing to do",
because an installed server's second run looks only at the settings file, and that file did not switch isolation on.

## What the administrator gets

- `bash scripts/install.sh --isolation` on an installed server whose settings file does not switch isolation on
  shows the way and changes nothing:
  - when the root helper is missing, is not the running release's copy, or is installed but names nobody in its
    settings file: that DeckTerm is installed and nothing was changed, the root step for isolation built for the
    running release, then the switch command and the guide's section; exit status 1;
  - when the root helper fits the running release (or is a newer kept release's copy, which still serves it), or
    cannot be compared with it: the same first line, a line that says so, then the switch command and the guide's
    section; exit status 0.
- It refuses, with the sentences a new machine gets, what isolation cannot work with: the publish mode
  `cloudflare-tunnel`, a drop-in that sets `NoNewPrivileges`, a root helper that serves another account or whose
  settings file cannot be read, and `--sudo` when the root step is needed. All refusals are listed at once.
- The install guide's section 7 has a new subsection, "Add it to a server installed without it": what to check first,
  then the order by reference to the existing steps 2, 4 and 5.

## Decisions and why

- **The settings file decides, as before.** The new answer comes only with `--isolation` on the command line and a
  settings file that can be read and does not set `DECKTERM_OS_ISOLATION=1`. Without `--isolation` every output
  is the one from before, byte for byte; with isolation already on in the settings file the answer is the one from
  before too (the option on the command line does not count there). A settings file that exists but cannot be read
  keeps the old answer: the installer cannot tell what it says.
- **The root step is built for the running release, by the same code as for a server that uses isolation.** The
  pieces of `installedHelperLeftover` (the comparison with the running release, the reason, the root step with the
  copy lines of that release) became small functions both use; the old answers did not change.
- **Plain order, not the conditional one.** On a server that uses isolation, a helper that is no kept release's copy
  gets the cautious heading, because it may be a newer helper installed ahead of an upgrade. Here isolation is not
  on yet and the switch refuses such a helper, so the root step is printed as needed ("has to run first").
- **A helper whose programs fit but whose settings file names nobody needs the root step.** The switch refuses such a
  helper ("serves nobody yet"), so the installer does not tell the administrator to skip the root step.
- **Status and exit code follow the existing patterns.** A root step left for an administrator is
  `root-step-needed` with exit status 1, as on a server that uses isolation; the lines after the root step are the
  switch and the guide's section instead of the restart line (the switch prints its own restart). When nothing is
  left for an administrator the plan is `nothing-to-do` with exit status 0, as for a newer kept release's helper;
  what is left is a command of the service account itself, as at the end of a new install with `--isolation`.
- **The refusals keep their sentences.** The tunnel, `NoNewPrivileges` and `--sudo` sentences became shared
  constants (`ISOLATION_TUNNEL_REFUSAL`, `ISOLATION_SUDO_REFUSAL`, `noNewPrivilegesRefusal`); a helper of
  another account gets the new machine's sentence, which says to leave out `--isolation`.

## Left out on purpose

- The installer writes nothing and switches nothing on; `scripts/isolation-on.sh` stays the switch, with its own
  checks.
- The guided mode (`--guide`) on an installed server still says there is nothing to do and asks nothing.
- The end-to-end job for this order (`fresh-install-isolation-later`) does not repeat the upgrade and rollback of
  the job `fresh-install-isolation`, and links one colleague, not two.
- Moving files that the service account made before the switch to the people who use them is not covered; the guide
  says they belong to the service account and points to "Before the first colleague".
