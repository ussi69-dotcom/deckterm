# Security policy

DeckTerm runs shells, reads and writes files and runs git on the server it is
installed on, so a flaw in it can give someone access to that server. This page
says which versions get fixes and how to report a vulnerability privately.

## Supported versions

Fixes go into the latest release only. Upgrade to it to receive a fix
(`scripts/upgrade.sh`, see `docs/install-dedicated-server.md` section 4).
Older releases do not get separate fixes.

## Reporting a vulnerability

Please report a vulnerability privately, not in a public issue or pull request.

1. Open this repository on GitHub and go to the **Security** tab.
2. Choose **Report a vulnerability** and fill in the form.

The report is visible only to you and the maintainers of this repository. Please
include what an attacker can do, the steps to reproduce it, the DeckTerm version
or commit, and how DeckTerm was set up (sign-in mode, per-user isolation on or
off), if you know them. Do not include real passwords, keys or other people's
data.

## What to expect

- An acknowledgement of your report, as soon as the maintainer can. DeckTerm is
  maintained by a small team, so no fixed response time is promised.
- An assessment: whether it is a vulnerability, how serious it is and what a fix
  needs. You may be asked questions in the same private report.
- When a fix is released, a note in `CHANGELOG.md` and, where it helps people
  who run DeckTerm, a published security advisory. You are credited there if
  you wish.

Please give the maintainer a reasonable chance to release a fix before you
publish details.

## What DeckTerm protects against

`docs/security-model.md` says what DeckTerm defends against and, as plainly,
what it does not. The most important limit: the DeckTerm server process can see
and type into every terminal it hosts, so whoever controls it controls every
live session. `docs/threat-model.md` is the short version for administrators
of a shared company server: who the attackers are, what DeckTerm does about
each, and what is left to the company. `third-party-inventory.json` lists the
third-party code DeckTerm ships outside the package manager.
