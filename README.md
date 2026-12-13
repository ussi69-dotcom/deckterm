<p align="center"><img src="docs/brand/deckterm-mark.svg" width="72" height="72" alt="DeckTerm mark"></p>

<h1 align="center">DeckTerm</h1>

<p align="center"><b>A self-hosted browser terminal that keeps your coding agents running on your server<br>and lets you answer them from your phone.</b></p>

<p align="center"><a href="#install">Install</a> · <a href="#how-deckterm-compares">Compare</a> · <a href="#documentation">Documentation</a></p>

<p align="center"><img src="https://raw.githubusercontent.com/ussi69-dotcom/deckterm/media/v1/hero.gif" width="1000" alt="An agent in a terminal asks which tests to run. The session turns to needs-you on the desktop and on the phone. A tap on the phone's answer button sends the answer, and the work goes on."></p>

<p align="center"><sub>Recorded in DeckTerm on demo data. The agent's side is scripted; the page is the real one.</sub></p>

## Walk away. Your sessions stay.

Every terminal lives in tmux on your server. Close the laptop, lose the connection,
restart the DeckTerm service or install a new release: the session keeps running, and
the page picks it up where it is now, scrollback included. A reboot of the machine
ends its processes, as it does everywhere; DeckTerm then offers one tap to resume an
agent's conversation.

<p align="center"><img src="https://raw.githubusercontent.com/ussi69-dotcom/deckterm/media/v1/still-running.gif" width="800" alt="A task counts in a terminal. The server is restarted while the page is open; the page reconnects and shows the same task further along."></p>

## Know which agent needs you

Each session carries one shape: working, needs you, done or error. It sits on the
session's tab and in the Agents panel, so several conversations read at a glance
without opening any of them. DeckTerm knows Claude Code and Codex: Codex reports its
own state, Claude Code's is read from its screen. Anything else is a plain terminal.

<p align="center"><img src="https://raw.githubusercontent.com/ussi69-dotcom/deckterm/media/v1/waiting-agent.gif" width="800" alt="The Agents panel lists several sessions; one needs you. Opening it shows the agent's question."></p>

## A terminal made for thumbs

On a phone it is the same page, laid out for one hand. When an agent asks, a card
shows its question with one button per answer. An extra-keys bar holds Esc, Tab,
Ctrl and the arrows, and a compose sheet sends several lines as one paste. With push
keys set up on your server, the phone is told when an agent needs input.

<p align="center"><img src="https://raw.githubusercontent.com/ussi69-dotcom/deckterm/media/v1/phone-compose.gif" width="300" alt="On a phone, the compose sheet opens, two lines are written and sent, and they arrive in the terminal."></p>

## A workspace when you are back at your desk

Workspace tabs, split tiles and movable windows; a command palette; and an IDE mode
with files, an editor, search and a git panel with diffs, staging and stash, beside
the terminal that made the change.

<p align="center"><img src="https://raw.githubusercontent.com/ussi69-dotcom/deckterm/media/v1/review-diff.gif" width="800" alt="Two terminal tiles; the page switches to IDE mode, the Git panel opens and a changed file shows its diff."></p>

## How DeckTerm compares

Facts as of 13 December 2026, each from the project's own pages (sources below).
None of these tools was installed for this table. Corrections are welcome.

| | DeckTerm | herdr | T3 Code | tmux over SSH | VS Code Remote Tunnels | Claude Code Remote Control |
| --- | --- | --- | --- | --- | --- | --- |
| Runs on | your server; any browser | a desktop app; a core on your machines | your machine; desktop, web and phone apps | your server; an SSH client | your machine; VS Code or a browser | your machine; the Claude app or web |
| A dropped connection | session keeps running | session keeps running | host must stay up | session keeps running | reconnects | reconnects |
| A restart of its own server | sessions survive (tmux) | panes return; a program resumes or gets a fresh shell | not stated | sessions end if the tmux server stops | the process is relaunched | the session waits until you bring it back |
| Answering a waiting agent from a phone | web page: a card with answer buttons; push | native app, by typing | native app: approval cards; push | an SSH app, by typing | not stated | the Claude app: prompts; push |
| Knows the agent's state | Claude Code, Codex | reported by the agent (app); read from the screen for 23 agents (terminal app) | structured, from the agents' own interfaces | no | a session list for Copilot, Claude and Codex | Claude Code only |
| Several people with company sign-in | yes: Cloudflare Access or Microsoft Entra ID; optional Unix account per person | no: one account | no: one operating-system user | Unix accounts over SSH | one user per tunnel | per Claude account |
| Files, git, editor | all three | files and changes panels (app) | files, diffs, git, pull requests | terminal tools only | a full IDE | not stated |
| Licence | MIT | Apache-2.0; the phone app is closed | MIT | ISC (tmux) | the server is proprietary | proprietary |

**When another tool fits better**

- You want a native phone app: herdr, T3 Code and Claude Code have one. DeckTerm is a
  web page you can add to the home screen.
- You do not want to run a web server at all: Claude Code Remote Control and VS Code
  Remote Tunnels need none, and no open port.
- You use many kinds of agents: herdr's terminal app recognises 23, T3 Code drives
  about ten. DeckTerm knows two.
- You want pull requests and review comments next to the agent, or a debugger: T3
  Code and VS Code.
- You watch several machines in one list: herdr, T3 Code and VS Code do that.
  DeckTerm is one server per page.

<details>
<summary>Sources</summary>

- herdr: <https://herdr.dev/>, <https://herdr.dev/mobile/>, <https://herdr.dev/docs/agents/>, and the READMEs, changelogs and security page of its app and core repositories.
- T3 Code: <https://github.com/pingdotgg/t3code> (its user documentation, `SECURITY.md` and release notes).
- tmux: <https://man.openbsd.org/tmux.1>.
- VS Code: <https://code.visualstudio.com/docs/remote/tunnels>, <https://code.visualstudio.com/docs/terminal/advanced>, <https://code.visualstudio.com/docs/agents/run/sessions/manage-sessions>, <https://code.visualstudio.com/docs/remote/vscode-server>.
- Claude Code Remote Control: <https://code.claude.com/docs/en/remote-control>.
- DeckTerm: this repository; the claims above are described in the [product guide](docs/product-guide.md), the [security model](docs/security-model.md) and the [install guide](docs/install-dedicated-server.md).

</details>

## Install

DeckTerm installs on a Debian or Ubuntu server with systemd, under an ordinary
account. The installer asks how people will get in, shows its plan, and changes
nothing before you say yes.

```bash
curl -fsSLO https://github.com/ussi69-dotcom/deckterm/releases/download/v1.0.0-rc.2/deckterm-1.0.0-rc.2.tar.gz
curl -fsSLO https://github.com/ussi69-dotcom/deckterm/releases/download/v1.0.0-rc.2/SHA256SUMS
sha256sum -c SHA256SUMS
tar -xzf deckterm-1.0.0-rc.2.tar.gz
cd deckterm-1.0.0-rc.2
bash scripts/install.sh --guide
```

| You are | People get in through | Have ready |
| --- | --- | --- |
| one person | a Cloudflare Tunnel that signs you in | a tunnel with a sign-in policy for your account, as the only way to the server |
| a team | Cloudflare Access, checked again by DeckTerm | a tunnel, an Access application, your team name and its audience tag |
| a company | Microsoft Entra ID sign-in, behind your own reverse proxy | an app registration in Entra, and nginx or another TLS proxy |

This is a release candidate. The installer never runs as root and never downloads
anything: it needs Bun 1.3.5 in the account's home and tells you the one line that
installs it, and it prints the one short root step for an administrator to run.
The [install guide](docs/install-dedicated-server.md) walks through every step;
[upgrade, rollback, backup and restore](docs/upgrade-and-backup-runbook.md) have
their own page.

## Running it for a team

- **Sign-in and roles.** People sign in with the company's account. The owner
  invites people and gives roles; a disabled person's sign-ins end.
- **Administrators see, but do not read.** An administrator sees that a session
  exists and can end it, and cannot read it or type into it.
- **Separate Unix accounts, if you want them.** With per-user isolation each
  person's shells, files, git and search run as their own Unix account. Without it
  every shell runs as the one service account, so let in only people you would
  trust with that account. The [security model](docs/security-model.md) and the
  one-page [threat model](docs/threat-model.md) say what is and is not protected.
- **A record and limits.** An audit log of sign-ins, grants and administrator
  actions; limits on terminals and work per person.
- **Releases you can check.** Every release has checksums and a provenance
  attestation. The upgrade checks the checksum (and the attestation, when the
  GitHub command-line tool is there), tries the new release on a spare port and
  switches only when it answers; a rollback goes back. A daily backup can be
  restored on a new machine with one documented command.

## Documentation

- [Product guide](docs/product-guide.md): everything the page does.
- [Install guide](docs/install-dedicated-server.md), including company sign-in with Microsoft Entra ID.
- [Upgrade, rollback, backup and restore](docs/upgrade-and-backup-runbook.md) and the [operations guide](docs/operations-guide.md).
- [Configuration](docs/configuration.md): every setting with its default.
- [Security model](docs/security-model.md), [threat model](docs/threat-model.md) and [how to report a vulnerability](SECURITY.md).
- [Developing DeckTerm](docs/development.md) and the [changelog](CHANGELOG.md).

## Licence

MIT: see [LICENSE](./LICENSE). Built on Bun, Hono, xterm.js and tmux.
