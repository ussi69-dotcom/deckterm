# Threat model for a shared company server

## In plain words

This page is for the administrator who runs DeckTerm for several colleagues on
one company server, each under their own Unix account. It names who could
attack such a server through DeckTerm, says in one line what DeckTerm does about
each and links to the section of `docs/security-model.md` that has the detail,
and lists what DeckTerm leaves to the company. DeckTerm is a browser terminal: it
runs shells, reads and writes files and runs git on the server, so whoever gets
through it gets a shell. Read the security model for the full picture; this page
does not replace it.

Words used here: **per-user isolation** runs each person's shells, files, git and
search as that person's own Unix account (`DECKTERM_OS_ISOLATION=1`, install
guide section 7); the **root helper** is the small root-owned program it uses to
start work as each account; the **service account** is the Unix account the
DeckTerm server itself runs as.

## Who the attackers are, and what DeckTerm does

| Attacker | What DeckTerm does | What is left to the company |
| --- | --- | --- |
| A colleague with an account who wants another person's files or sessions | With per-user isolation every terminal, file, git and search request runs as the requesting person's own Unix account, so Unix permissions decide; owners and administrators can list and end other sessions but not open them; a second person is refused unless isolation is on or a trusted team is declared. [Security model §3](security-model.md#3-threat-model), [§5](security-model.md#5-deployment-modes-and-their-trust-assumptions), [§9](security-model.md#9-per-user-isolation) | One Unix account per person, sensible groups and folder permissions; never give a person the service account or root. |
| A program whose output reaches a terminal (a malicious file you `cat`, a hostile server you connect to, an agent) | The page loads code only from DeckTerm's own address (its Content-Security-Policy allows no other origin); the terminal library draws program output as text, and session names and terminal text elsewhere on the page are shown as text, never as page markup; the server reads terminal output only to show status, such as whether an agent waits for an answer. Honest limits: such a program can put text into your browser clipboard (the page says "Clipboard updated by terminal") and print links, which open only when you click them. [Security model §5.1](security-model.md#51-browser-websocket-and-transfer-boundary) | Telling people to read before they paste or click, as in any terminal. |
| Someone with a stolen browser session (an unlocked laptop, a copied cookie) | Company sign-in keeps sessions on the server, ends a sign-in after a period without use (`DECKTERM_SESSION_IDLE_MINUTES`, default 120), and an administrator on the server can end every sign-in at once (`scripts/auth-sessions-revoke.ts`); disabling a person ends their sign-ins, terminals and connections; changes and refusals are written to the audit trail. [Security model §3](security-model.md#3-threat-model), [§7](security-model.md#7-auditability), [§9.3](security-model.md#93-taking-access-away) | Locked screens and managed devices; the identity provider's own rules (multi-factor sign-in, conditional access). |
| The network between the browser and the server | DeckTerm checks the origin of every changing request and WebSocket, refuses to start on a public address without explicit trusted origins, and needs HTTPS for the company sign-in cookie. It does not terminate TLS itself. [Security model §5.1](security-model.md#51-browser-websocket-and-transfer-boundary), [§6](security-model.md#6-fail-closed-rules) | The reverse proxy or Cloudflare Access in front: valid TLS certificates, HTTPS only, and DeckTerm itself bound to a loopback address. |
| A compromised dependency (a package, the terminal library, a build step) | Packages are pinned exactly in `bun.lock`; files the package manager does not install are listed with their SHA-256 in `third-party-inventory.json` and checked in CI; workflow steps are pinned by commit; a release archive lists every file's SHA-256 and carries a build attestation that `scripts/upgrade.sh` checks. [SECURITY.md](../SECURITY.md) | Reading the release notes, upgrading when a fix is released, and switching on the repository's update alerts (see `SECURITY.md`). |

## What DeckTerm does not protect against

The DeckTerm server process and its service account are trusted: whoever
controls them can see and type into every live session, with or without
per-user isolation ([security model §2](security-model.md#2-trusted-computing-base--stated-plainly)).
Isolation is Unix accounts, not containers, so a kernel flaw or a side channel
between processes is out of scope.

## What is left to the company

- **Accounts and groups** on the operating system: one account per person, the
  service account and root kept for administrators only, accounts removed when
  people leave (disable the person in DeckTerm first, install guide section 8.9).
- **The proxy in front**: TLS, the public address, and who may reach the page at
  all (company sign-in or Cloudflare Access).
- **Backups** of the state folder and of people's home folders, kept off the
  server (install guide section 3).
- **Updates** of the operating system and of DeckTerm, and watching the audit
  trail (Settings, Audit trail).
