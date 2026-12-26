# Install DeckTerm on a dedicated server

## In plain words

DeckTerm is a terminal workspace you open in a browser; this guide puts it on a
Linux server of your own with one command, `scripts/install.sh`, which can ask
its questions itself (`--guide`). At the end
DeckTerm runs as a background service under an ordinary account, people reach it
through Cloudflare Access (or, with section 8, through company sign-in with
Microsoft Entra ID), and you become its owner by pasting a one-time token into
the page. Later sections show backups, upgrades, rollback and removal. The most
important limit: without per-user isolation (section 7) every shell runs as that
one account, so give access only to people you would trust with it.
Before you let several colleagues in, read `docs/threat-model.md`: one page on
who could attack a shared server, what DeckTerm does about it and what is left
to you. `SECURITY.md` says how to report a vulnerability.

## Words used in this guide

- **Service account**: the ordinary Unix account DeckTerm runs under, for
  example an account named `deckterm` that runs nothing else. Never root.
- **Release archive**: the file `deckterm-<version>.tar.gz` that each published
  release offers on the project's Releases page, next to `SHA256SUMS`, the file
  with its checksum. Unpacked, it is the folder `deckterm-<version>` you install
  from (the unpacked release).
- **Guided installer**: `bash scripts/install.sh --guide`, which asks a few
  questions and builds the installer's command for you (1.2).
- **Root step**: the one short script (`scripts/install-root.sh`) that needs root.
  An administrator runs it once; the installer only prints it.
- **Settings file**: `~/apps/deckterm/shared/.env` of the service account, mode
  0600. The service reads its settings from it.
- **State folder**: where DeckTerm keeps its database, the setup token file and
  its tmux sockets (default `~/.deckterm`, mode 0700).
- **Release**: one installed copy of the program in
  `~/apps/deckterm/releases/<release id>`. The link `~/apps/deckterm/current`
  names the one that runs.
- **Release driver**: `scripts/deploy_release.sh`, which copies a release, tries
  it on a spare port and switches to it only when it answers.
- **Setup token**: a one-time secret DeckTerm writes into a file in the state
  folder while nobody owns the server. Whoever pastes it into the page becomes
  the owner.
- **First-run card**: the card "Finish setting up this server" that the empty
  DeckTerm page shows until the server has an owner.
- **Per-user isolation**: a mode in which each person's shells, files, git and
  search run as that person's own Unix account (section 7).
- **Root helper**: the small root-owned program that per-user isolation uses to
  start work as each person's account. The code and its messages also call it the
  launch broker.
- **Trusted team**: a declaration, `DECKTERM_TRUSTED_TEAM=1`, that several people
  may share the service account while per-user isolation is off.

## What you end up with

```text
~/apps/deckterm/
├── releases/<release id>/   one folder per installed release
├── current -> releases/<release id>    the release the service runs
├── previous -> releases/<release id>   the one before it, for rollback
└── shared/
    ├── .env                 the settings file (mode 0600)
    ├── install.json         what the installer installed (no secrets)
    └── schema-contracts/    one small file per release, read before a rollback
~/.config/systemd/user/deckterm.service   the service unit
~/.deckterm/                 the state folder (mode 0700)
```

DeckTerm listens only on `127.0.0.1`, on the first free port from 4173 unless you
choose one. The service starts at boot and keeps running after you log out.
Terminal sessions live in tmux, so they survive a restart of the service, but not
a reboot of the machine.

## 1. Install with one command

First choose how people will reach DeckTerm; the guided installer (1.2) asks
this first.

**Which way in?**

| Way in | Who it is for | What you need beforehand | The options it becomes |
|---|---|---|---|
| 1. A team behind Cloudflare Access | Several people, each signing in through Cloudflare | A Cloudflare Zero Trust account with its team name, a self-hosted Access application for the public address and that application's AUD tag (1.1), and a Cloudflare Tunnel to this server (1.5) | `--public-origin https://<host> --cf-team <team name> --cf-aud <AUD tag>` |
| 2. One person through a Cloudflare Tunnel | You alone | A Cloudflare Tunnel that is the only way to reach DeckTerm (1.5) | `--public-origin https://<host> --publish-mode cloudflare-tunnel --single-tenant` |
| 3. A company with Microsoft Entra ID | Colleagues who sign in with their company Microsoft account | The values of 8.2 from the company's Entra administrator, a key and certificate made on this server (8.3) and a TLS reverse proxy such as nginx on this server (8.5) | `--public-origin https://<host> --entra-tenant <tenant ID> --entra-client-id <client ID> --entra-key-file <path> --entra-cert-file <path>` |

Ways 1 and 3 can add per-user isolation (`--isolation`, section 7); every way
can add the daily backup (`--with-backup`, section 3).

### 1.1 What you need first

- A Linux server with systemd. DeckTerm is tested on Ubuntu 24.04; the root step
  installs packages with `apt-get` (on another distribution, install `tmux`,
  `curl` and `rsync` yourself first).
- Someone who can run commands as root once, for the root step.
- The service account. When it does not exist yet, that person makes it:

  ```bash
  sudo useradd --create-home --shell /bin/bash deckterm
  ```

- Bun, the JavaScript runtime DeckTerm runs on, at exactly the version in the
  file `.bun-version` of the release, installed as the service account in its
  home folder (`~/.bun`), because the service unit starts `~/.bun/bin/bun`. The
  documented command (https://bun.com/docs/installation), for the version in
  `.bun-version` (1.4.5 at the time of writing), run as the service account:

  ```bash
  curl -fsSL https://bun.com/install | bash -s "bun-v1.4.5"
  ```

  Bun's install script needs `unzip`; a minimal server may lack it
  (`sudo apt-get install -y unzip`). The installer checks the version and prints
  this command when Bun is missing or different; it never downloads anything
  itself. On a server that cannot reach `bun.com` and GitHub, copy Bun in as
  9.5 shows.
- For Cloudflare Access (the default way people sign in): a Cloudflare Zero
  Trust account with its team name, a self-hosted Access application for the
  address people will open, and that application's audience tag (Zero Trust >
  Access controls > Applications > the application's "Application Audience (AUD)
  Tag").
- The public address people will open, such as `https://deckterm.example.com`,
  and a way for it to reach the server: usually a Cloudflare Tunnel (1.5).
- For company sign-in with Microsoft Entra ID instead of Cloudflare Access: the
  values of 8.2 from the company's Entra administrator and a TLS reverse proxy on
  the server; the one command is in 8.0.

### 1.2 Get the release and start the guided installer

Log in as the service account itself, for example over SSH. The installer needs
the account's own systemd (`systemctl --user`), which a login starts; `su` and
`sudo -u` start none. (Reached that way on a new server, the installer stops
before it asks anything and names the way on: an administrator runs
`sudo loginctl enable-linger <account>`, which the root step would run later
anyway, and a few seconds later the installer works from a shell opened with
`sudo -iu <account>` or `su - <account>`. The project's own CI test runs the
installer through `sudo -u`, with `XDG_RUNTIME_DIR=/run/user/$(id -u)` set.)

Download and unpack the release in the service account's home folder, never in
`/tmp` or another folder other accounts can write: the installer refuses a
release that lies under such a folder. After the install you may delete the two
downloaded files and the unpacked folder; the service runs its own copy in
`~/apps/deckterm/releases`.

**Download one named release and check it** (`curl` comes with Ubuntu):

```bash
cd ~
curl -fLO https://github.com/ussi69-dotcom/deckterm/releases/download/v1.0.0-rc.21/deckterm-1.0.0-rc.21.tar.gz
curl -fLO https://github.com/ussi69-dotcom/deckterm/releases/download/v1.0.0-rc.21/SHA256SUMS
sha256sum -c SHA256SUMS
```

`sha256sum -c` must print `deckterm-1.0.0-rc.21.tar.gz: OK`: the archive arrived
whole. These lines name one release by its version. The releases so far are
release candidates (pre-releases), which GitHub's "latest release" link does
not show; https://github.com/ussi69-dotcom/deckterm/releases lists every
release, and for another one you change the version in every line. If you have
the GitHub command-line tool `gh`, signed in, `gh attestation verify`
additionally proves which workflow of the repository built the archive, from
which tag, with the same options `upgrade.sh` uses (section 4):

```bash
gh attestation verify deckterm-1.0.0-rc.21.tar.gz --repo ussi69-dotcom/deckterm \
  --signer-workflow ussi69-dotcom/deckterm/.github/workflows/release.yml \
  --source-ref refs/tags/v1.0.0-rc.21 --deny-self-hosted-runners
```

**Unpack it and start the guided installer:**

```bash
tar -xzf deckterm-1.0.0-rc.21.tar.gz && cd deckterm-1.0.0-rc.21
bash scripts/install.sh --guide
```

The guide asks, one question at a time: how people will reach DeckTerm (the
three ways of the table above); the public address; what that way needs; for
ways 1 and 3, whether every person gets their own Unix account (per-user
isolation, section 7); whether to install the daily backup (section 3); and
whether to keep the default port, state folder and allowed folders. Press Enter
to take the value shown in brackets. It never asks for a secret: for company
sign-in it asks for the paths of the key and certificate files, which 8.3 shows
how to make. Each answer goes through the installer's own checks; a refused
answer is asked again with the reason, and three refusals of the same question
end the guide with nothing changed. A key or certificate file that does not
exist yet is not counted as a refusal: the guide names it and asks again. A
problem that no answer can change, such as a missing Bun or a release another
account could change, is shown before the first question, and the guide stops.

Then the guide prints the same install as one command,
`cd <the release folder> && bash scripts/install.sh ...` (keep it, or run it on
another server without the questions; on this server, once it has installed, a
second run says "Nothing to do"), the installer's plan, and the question
"Install now? [y/N]". After `y` the plan is not printed again unless the machine
changed meanwhile; then the guide shows the new plan and asks once more, and `n`
installs nothing. Nothing on the machine
changes before you answer `y`; Enter or `n` ends it with nothing changed. On a
new machine the plan usually stops at the root step instead (1.3): the guide
then ends with "After the root step, run this again:" and the command.

To skip the questions, give the options yourself ("Installer options" below;
`bash scripts/install.sh --help` lists them), for example for way 1:

```bash
bash scripts/install.sh --public-origin https://<public host name> \
  --cf-team <team name> --cf-aud <AUD tag>
```

`--guide` takes no other option: to add one, such as `--sudo` (1.3), add it to
the command the guide printed. A checkout of the repository
(`git clone https://github.com/ussi69-dotcom/deckterm.git`) works the same way;
the release driver then installs the packages from the package registry.

What you should see: the installer looks at the machine and lists every refusal
it finds in one run, before it writes anything; the root step is printed once
the release itself is safe. On a new machine it usually stops and prints the
root step (1.3). Fix anything else it names, and run it again.

### 1.3 The root step

DeckTerm itself never runs as root, but a few things on a new machine need root:
the packages `tmux`, `curl` and `rsync`, "lingering" for the service account
(so its systemd starts at boot and keeps DeckTerm running after logout), and an
exemption that stops unattended upgrades from restarting DeckTerm (a restart by
needrestart would end every session; see 9.2). The installer prints these lines;
run them as an administrator:

```bash
sudo install -o root -g root -m 0700 <unpacked release>/scripts/install-root.sh /root/deckterm-install-root.sh
sudo less /root/deckterm-install-root.sh
sudo bash /root/deckterm-install-root.sh --user <service account>
```

The first line copies the one script to a place only root can write, so the file
root runs is the file you read: the service account can change its own unpacked
release (or checkout), but not the copy in `/root`. The root step does exactly
this, and nothing else:

1. installs `tmux`, `curl` and `rsync` from the distribution when one is missing;
2. runs `loginctl enable-linger <service account>`;
3. writes `/etc/needrestart/conf.d/deckterm.conf` from text inside the script
   (the same text as `deploy/needrestart/deckterm.conf`);
4. only with `--isolation`: installs the root helper for per-user isolation
   (section 7).

What you should see: one line per step, ending with "Root step done for <service
account>. Now run, as <service account>: bash scripts/install.sh with the same
options as before." With the guide, those options are the command it printed
after "After the root step, run this again:". It is safe to run twice.

Instead of running the lines yourself you can add `--sudo` to the installer's
command (the guide itself never takes it): it shows the same two lines (the copy
and the run) and runs exactly them with `sudo`, and nothing else as root. Use
`--sudo` only where the service account is already trusted with root.

With `--isolation` the root step installs programs that root will run, so it
must run from a copy of the release that only root can write (section 7); the
installer then prints the commands that make that copy (section 7) and the line
that runs it, and refuses `--sudo`.

### 1.4 Run the installer again

Run the command the guide printed (or start the guide again and give the same
answers). When the machine is ready, the installer prints its steps (the guide
asks "Install now?" first) and carries them out:

1. creates `~/apps/deckterm/shared` and the state folder (both mode 0700);
2. writes the settings file (mode 0600) and checks it with DeckTerm's own
   start-up check;
3. copies the unit `deploy/systemd/deckterm.service` unchanged to
   `~/.config/systemd/user/`, reloads the account's systemd and enables the unit;
4. installs the first release with the release driver's `--first-install`: a
   trial start on a spare port (4273 to 4299), then the service on its port;
5. records what it installed in `~/apps/deckterm/shared/install.json` (mode
   0600): the release, the port, the trial port, the unit name, the publish
   mode, the tmux it found, the time and each file it created with its size and
   SHA-256. No secret.

What you should see at the end:

```text
DeckTerm is installed and running: unit deckterm.service, port 4173 on 127.0.0.1.
Next:
  1. Make https://<public host name> reach 127.0.0.1:4173 (your Cloudflare tunnel and Access application), then open https://<public host name> in a browser.
  2. Paste the one-time setup token into the setup card. To see it, run as <service account> in a terminal on this server:
       cd ~/apps/deckterm/current && env -i HOME="$HOME" PATH="$PATH" ~/.bun/bin/bun --env-file="$HOME/apps/deckterm/shared/.env" scripts/setup-token.ts --show
     Each run writes a new token, valid for one hour, and prints it only to a terminal.
```

If a step fails before the release is live, the installer removes what that run
created (and only that) and says what it removed. Fix the problem and run it
again. One case needs a step of yours first: when the release driver had
already started the service and the service wrote into the state folder before
the failure, the installer keeps that folder (it never removes a state folder
that is not empty), and the next run refuses it because it already holds
DeckTerm state. Find out why the service failed in its journal
(`journalctl --user -u deckterm.service`) and, only if this new server holds
nothing you need, empty the state folder yourself (or choose another
`--state-dir`), then run the installer again. A run on a machine that is
already installed says "Nothing to do" and changes nothing.

One exception: when the install uses per-user isolation (`DECKTERM_OS_ISOLATION=1`
in `~/apps/deckterm/shared/.env`, section 7) and the root helper installed on the
server differs from the running release's copy, or is not installed, the run says
"DeckTerm is already installed" and prints the root step for isolation for the
running release: the commands that make the root-owned copy and the line that
runs it, as in section 7. A helper that differs is compared with the copy of
every release kept in `~/apps/deckterm/releases`, so the run says which one it
is:

- the copy of an OLDER kept release (the usual case after an upgrade): "One
  thing is left for an administrator", and the root step;
- the copy of a NEWER kept release (the usual case after a rollback): "Nothing
  to do" with one more line, that it still serves this release; nothing is
  needed, and the run ends with exit status 0;
- the copy of no kept release: the one case the installer cannot tell. If a
  newer release's root helper was installed on this server before upgrading to
  that release (the safe order of section 7), nothing is needed; otherwise (the
  usual case) run the root step it prints (its heading says "when it is
  needed");
- not installed: "One thing is left for an administrator", and the root step.

After that root step, restart DeckTerm as the service account
(`systemctl --user restart deckterm.service`; people's terminals stay): DeckTerm
reads the root helper when it starts. A run that prints the root step changes
nothing and ends with exit status 1, like any run that stops at the root step.
When the helper's settings file names another account, the run is refused
instead: one machine holds one root helper, so a second DeckTerm with per-user
isolation cannot use it; choose no isolation or another machine. When that file
is there but this account cannot read it, the run is refused too, because
nobody can tell whose the helper is: an administrator makes it readable as the
helper's installer leaves it (the file mode 0644, `/etc/deckterm` mode 0755), or
you choose no isolation. Both refusals also stop a new install with
`--isolation` on such a machine. When this
release's own copy of the root helper cannot be read, a new install with
`--isolation` is refused, and an installed server says "Nothing to do" (nothing
can be compared).
Whether `--isolation` is on the command line does not matter: the settings file
decides. The helper is compared with the running release, not with the folder you
run the installer from, so an installer kept from an older release never asks for
an older helper. To see this for the running release from anywhere, run
`bash ~/apps/deckterm/current/scripts/install.sh --isolation`.

### 1.5 Make the public address reach DeckTerm

DeckTerm listens only on `127.0.0.1`; something on the same server must carry
the public address to that port. The installer offers two ways people sign in,
and both use a Cloudflare Tunnel:

- **`cloudflare-access` (the default).** Cloudflare Access asks people to sign
  in, and DeckTerm itself checks Cloudflare's signed token on every request,
  against the team name and audience tag you gave. In the Zero Trust dashboard:
  create a self-hosted Access application for the public address, add a policy
  for the people who may use it, and route the tunnel's host name to
  `http://127.0.0.1:<port>`. `deploy/cloudflared/config.example.yml` is an
  example tunnel configuration.
- **`cloudflare-tunnel`, for one person only**
  (`--publish-mode cloudflare-tunnel --single-tenant`). DeckTerm trusts the
  e-mail header the tunnel adds and checks no token itself, so it is safe only
  for a single person, with DeckTerm reachable solely through the tunnel. Two
  things follow. Every account and every program on the same server can reach
  DeckTerm's port and write that header itself, so use this mode only on a
  machine where nobody else has an account. And DeckTerm answers 401 to a
  request with no such header, so the tunnel's host name must be behind a
  Cloudflare Access application whose policy signs people in. Without one a
  browser gets 401, and whoever writes that header into a request is still
  let in: DeckTerm cannot tell a header Cloudflare Access added from one a
  visitor wrote. A Bypass policy or a service token does not work here,
  because neither sends an e-mail. It cannot be combined with per-user
  isolation.

**From inside the server's own network.** In both modes every browser reaches
DeckTerm through Cloudflare, also a browser on the same network as the server.
Some company networks answer names with a DNS server of their own that does not
know the public name, or do not let a workstation reach Cloudflare; the public
address then opens from home and not from the office. That is a matter for the
people who run that network: inside, the name must resolve as it does outside,
and a workstation must reach Cloudflare on port 443. No DeckTerm setting changes
it. Pointing the name at the server's own address does not help: DeckTerm
listens only on `127.0.0.1`, nothing on the server answers HTTPS for that name,
and a browser that did not come through Cloudflare carries no sign-in, so
DeckTerm answers 401. An SSH port forward to DeckTerm's port gets the same 401.
A way in that stays inside the network is company sign-in behind your own
reverse proxy (section 8); one DeckTerm uses exactly one sign-in method, so
that is another install, not an addition to this one.

**When a Cloudflare sign-in ends.** How long a sign-in lasts is the session
duration of the Access application, not a DeckTerm setting. When it ends while
a DeckTerm page is open, the page shows "Your sign-in has ended" with one
action, "Reload page"; the reload leads through Cloudflare's sign-in and back.
The terminals and the programs in them keep running on the server. A terminal
that is connected at that moment can go on working until its connection drops;
everything else the page asks the server for (files, git, a new terminal, a
reconnect) is refused until the reload. The notice can be closed, and comes
back when something you ask for is refused.

For company sign-in behind your own reverse proxy (nginx), see section 8.

### 1.6 Become the owner: the first-run card and the setup token

Open the public address. After Cloudflare's sign-in, DeckTerm shows the
first-run card, "Finish setting up this server", which asks for the one-time
setup token. Get the token by running the command the installer printed, as the
service account, in a terminal on the server:

```bash
cd ~/apps/deckterm/current && env -i HOME="$HOME" PATH="$PATH" ~/.bun/bin/bun --env-file="$HOME/apps/deckterm/shared/.env" scripts/setup-token.ts --show
```

It writes a new token into `bootstrap-token` in the state folder and prints the
file, its expiry and the token. Paste the token into the card and choose "Finish
setup": you are the server's owner, and DeckTerm opens.

The token rules:

- The token makes whoever pastes it the owner, so it is kept only in the token
  file (mode 0600, in the 0700 state folder). The installer and the release driver
  never print it, and `--show` prints it only to a terminal, never into a pipe, a
  file or a log. Without `--show` the command prints only the file's path, and
  you read it with `cat`.
- A token is valid for one hour after it is written (the service setting
  `DECKTERM_BOOTSTRAP_TOKEN_TTL_MS` changes that). Each run of the command
  writes a new token and the previous one stops working. A restart of DeckTerm
  also writes a new one while nobody owns the server, and the service log names
  the file and its expiry: `journalctl --user -u deckterm.service | grep setup`.
- Once the server has an owner, the command refuses: no further token is
  written. To give the owner role to someone else later, see
  `docs/upgrade-and-backup-runbook.md`, section 6.

With `--owner-email <address>` (Cloudflare Access only) no token is used: the
person who signs in with that address sees "Finish setup as <address>" on the
card and becomes the owner with one click.

DeckTerm compares that address with the e-mail in Cloudflare's token character
by character, capital letters included, so write it exactly as your identity
provider spells it. When the card says "You are signed in as … Only … can
finish setup" and the two addresses are the same mailbox in another spelling,
set `DECKTERM_BOOTSTRAP_ADMIN_EMAIL` in the settings file to the spelling after
"signed in as" and restart DeckTerm (section 2). The setting is read only while
the server has no owner.

### 1.7 Check that it works

On the server, as the service account:

```bash
curl -s http://127.0.0.1:4173/api/health
cd ~/apps/deckterm/current && PATH="$HOME/.bun/bin:$PATH" bash scripts/doctor.sh --unit deckterm.service
```

Use your port instead of 4173. The health answer is one line of JSON with
`"status":"ok"`, the `version`, the `release` the service runs, the number of
terminals and the uptime. The doctor (the command-line health check) reads the
settings file the unit names and the unit's own settings, and prints every
problem in one run, one line each (`OK:`, `WARN:` or `FAIL:`); it exits 1 when a
line is `FAIL:`. It checks the configuration with the same rules the server uses
at start-up, example values left from `.env.example`, the tools the publish mode
needs, tmux 3.4 or newer, the unit's `NoNewPrivileges=` setting, and the running
server (found through `runtime.json` in the state folder). It never prints a
secret and writes no file. In the browser, More → Setup → Run Doctor shows the
same checks.

From the public address, check that:

- a browser that is not signed in stops at Cloudflare Access;
- a signed-in browser loads DeckTerm, and typing in a terminal works (this proves
  the WebSocket passes the tunnel);
- the Files and Git panels open only folders under `ALLOWED_FILE_ROOTS`.

### 1.8 Add a colleague

This section is for installs that use Cloudflare Access (1.5). With company
sign-in, see 8.7.

Passing Cloudflare Access and having a DeckTerm account are two separate
things. The Access application's policy decides who reaches DeckTerm at all
(1.5); DeckTerm's own list in Settings → Users decides who may work in it.

1. The colleague opens DeckTerm and passes Cloudflare Access. Because DeckTerm
   has no account for them, they see "You do not have a DeckTerm account yet"
   with their e-mail, their **ID** and a **Copy** button. They send you the ID.
2. You (the owner, or an admin for the member role) open **Settings → Users**,
   fill in **Add a person**: ID from Cloudflare Access (required), e-mail and
   display name (shown only, never used to recognise the person), and the role
   (`member`; only the owner can add an `admin`). Choose **Add person**.
3. The colleague reloads the page and is in.

DeckTerm refuses step 2 with "This server keeps everyone under one Unix account,
so it does not add more people" (`team_requires_isolation`) while per-user
isolation is off and no trusted team is declared. The two answers are the same
as in 8.7: per-user isolation (section 7), or a declared trusted team
(`DECKTERM_TRUSTED_TEAM=1`). 8.7 says what each one means. The list "What a
newly added person can do at once" in 8.7 applies unchanged.

What the ID is: the person's user ID in your Cloudflare Zero Trust
organization, the `sub` value of the Access token. DeckTerm recognises the
person by this ID, never by the e-mail. Cloudflare's documentation of the
application token says a person gets a different ID when they are removed from
the Zero Trust organization and added again, or when they sign in through
another organization. To DeckTerm the new ID is a person it does not know: they
see the card again. Add the new ID as in step 2; the new row starts without the
folders and the Unix account link of the old one. Turn the old row off
(**Disable**) in Settings → Users.

With per-user isolation (section 7), one Unix account is linked to one person
at a time, and the old row keeps its link even when it is disabled. So first
choose **Remove link** under **Unix account** on the old row (only the owner
can): it ends that person's sessions under the account and takes away the
right to use its home folder. Then link the account to the new row. The saved
settings stay with the old row too: DeckTerm keeps them per row.

Whoever's ID you add gets the account, so take the ID from the person over a
channel you trust.

### Installer options

`bash scripts/install.sh --guide` asks for these values one question at a time
and prints the command they make (1.2); `--guide` takes no other option.

| Option | What it does |
|---|---|
| `--public-origin https://host` | The address people open (required). |
| `--publish-mode cloudflare-access` | The default. Needs `--cf-team` and `--cf-aud`. |
| `--publish-mode cloudflare-tunnel --single-tenant` | For one person only (1.5). Not with `--isolation`. |
| `--port <port>` | The local port. Without it, the first free port from 4173 to 4199. A port in use is refused. |
| `--state-dir <absolute folder>` | The state folder. Default `~/.deckterm`. It must be new or empty. |
| `--allowed-roots <folder,folder>` | Folders the Files and Git panels may use. Default: the home folder. |
| `--owner-email <address>` | Cloudflare Access only: that account finishes setup with one click, no token. Spelled exactly as your identity provider gives it (1.6). |
| `--with-backup` | Installs the daily backup timer (section 3). |
| `--isolation` | Per-user isolation: adds the root helper to the root step (section 7). |
| `--sudo` | Runs the two printed root-step lines with `sudo`, after showing them. |
| `--uninstall [--purge]` | Removes the install (section 6). |
| `--adopt` | Registers an install that was set up by hand (section 11). |
| `--entra-tenant <tenant ID>` | Company sign-in (8.0): the Directory (tenant) ID. With it, DeckTerm runs behind your TLS reverse proxy (publish mode `nginx`). |
| `--entra-client-id <client ID>` | Company sign-in: the Application (client) ID. |
| `--entra-key-file <absolute path>` | Company sign-in: the private key's path (never the key itself). |
| `--entra-cert-file <absolute path>` | Company sign-in: the certificate's path. |

The installer always binds DeckTerm to `127.0.0.1` and never changes a firewall.
Section 10 lists what it refuses.

## 2. Where things live, and changing a setting

- The settings file `~/apps/deckterm/shared/.env` holds every setting
  (`README.md`, "Configuration", lists them). To change one, edit the file and
  run `systemctl --user restart deckterm.service`. If the service does not come
  back, `journalctl --user -u deckterm.service` lists every setting to fix, and
  the doctor (1.7) shows the same.
- The state folder (`DECKTERM_STATE_DIR`, default `~/.deckterm`) holds the
  database `deckterm.db` with users, grants and the audit log, the setup token
  file while nobody owns the server, `runtime.json` (the port the running server
  bound), the tmux sockets and their transcripts under `tmux/`, and backups under
  `backups/`. Keep it private (mode 0700) and include it in your own server
  backups.
- `~/apps/deckterm/shared/install.json` is the installer's record; `upgrade.sh`,
  `rollback.sh` and `--uninstall` read the port and unit from it.
- The service's log: `journalctl --user -u deckterm.service`.

## 3. Backups and restore

A backup is a consistent copy of the state database, taken while the service
runs, checked with SQLite's integrity check, and described by a manifest file
(`deckterm-<time>.manifest.json`) with the size and SHA-256 of each file. Backups
go into `backups/` in the state folder (mode 0700); the newest 7 are kept
(`DECKTERM_BACKUP_KEEP`). The wrapper takes that number from its environment
first (the shipped timer unit sets 7), then from the release's settings file,
else 7; an empty value counts as not set. Only a whole number of at least 1
deletes older backups: any other value (`30 # monthly`, where you write the
number alone, or `0`, a negative number or a fraction such as `0.5`) deletes no
older backup in that run and says so, and a `.env` in the folder you start it
in plays no part. Users' own home folders are not part of it.

**Daily, automatically.** Install with `--with-backup`, or later copy
`deploy/systemd/deckterm-backup.service` and `deckterm-backup.timer` unchanged to
`~/.config/systemd/user/` and run
`systemctl --user daemon-reload && systemctl --user enable --now deckterm-backup.timer`.
The timer runs once a day and catches up a day the machine was off. The shipped
service assumes the state folder `~/.deckterm`; with another state folder,
`--with-backup` adds a drop-in that names it. The service tells the backup
wrapper where Bun is (`Environment=BUN_BIN=%h/.bun/bin/bun`), because the
account's own systemd does not put `~/.bun/bin` on a unit's `PATH`. You can run
the first backup at once and read its log:

```bash
systemctl --user start deckterm-backup.service
journalctl --user -u deckterm-backup.service -n 20 --no-pager
```

The log ends with the path of the new backup. The project's own CI test of this
guide installs with `--with-backup`, runs the backup service once this way and
checks the result with the restore tool below.

**By hand**, as the service account:

```bash
cd ~/apps/deckterm/current
DECKTERM_STATE_DIR=<state folder> bash scripts/backup-state.sh
```

It prints the path of the new backup. The wrapper takes Bun from `BUN_BIN` when
that is set, else the `bun` on your `PATH`, else `~/.bun/bin/bun`.

**Check a backup** without restoring it:

```bash
~/.bun/bin/bun ~/apps/deckterm/current/scripts/restore-state.ts verify <state folder>/backups/deckterm-<time>.manifest.json
```

**Restore.** The restore command never overwrites anything: it restores into a
new folder that must not exist yet, outside the state folder, checks every file
against the manifest and SQLite's integrity check again, and writes
`RESTORE_RECEIPT.json` there:

```bash
~/.bun/bin/bun ~/apps/deckterm/current/scripts/restore-state.ts restore \
  <state folder>/backups/deckterm-<time>.manifest.json <new absolute folder>
```

Putting a restored database in place of the live one is a separate step with the
service stopped; `docs/upgrade-and-backup-runbook.md`, section 5, describes it.

### Restore on a new machine

When the server is lost, or DeckTerm moves to another machine, install the same
release on the new machine and put the backup in place of its empty state. The
project's CI proves this sequence on a clean machine (the job
`fresh-install-restore`, below).

**What the backup holds, and what you bring yourself.** A backup set is three
files at most: the manifest, the database and, when the manifest lists one, the
audit anchor. The database holds the people, their roles, their sign-in
identities, the links to their Unix accounts, the folders and grants, each
person's settings, the audit trail, the records of terminal sessions and the
company sign-in sessions. It does not hold, on purpose:

| What | Where it comes from on the new machine |
|---|---|
| The settings file `~/apps/deckterm/shared/.env` | The installer writes a new one from its options. Add back the lines you added by hand (for example `DECKTERM_TRUSTED_TEAM=1`, the push keys below) from your own copy of the old file. Switch per-user isolation on again with `bash ~/apps/deckterm/current/scripts/isolation-on.sh` (section 7, step 4). |
| The company sign-in key and certificate (8.3) | Your own safe copy, kept where your company keeps secrets, never next to the backup. Or make a new pair (8.3) and have the new certificate uploaded to Entra. |
| The push-notification keys (`DECKTERM_VAPID_*` in the settings file) | Your copy of the old settings file. Without them, every phone and computer turns notifications on again in Settings → Notifications. |
| `install.json`, the service unit, the backup timer | The installer writes them. |
| The root helper and `/etc/deckterm/broker.json` (section 7) | The root step with `--isolation`. Each link to a Unix account records the account's name, user id and group id, and DeckTerm checks them again: make each person's account again with the same three values (`sudo useradd -u <uid> ...`), or link it again in Settings → Users. |
| The running terminals (tmux) | Nothing: they ended with the old machine. Their records end at the first start. |
| People's home folders and project folders | Your own server backup; DeckTerm's backup never holds them. |

**The commands.** As the service account on the new machine:

1. Set it up as a new server (1.1 to 1.3): the service account (same name as
   before, so that paths stay the same), Bun at the version of `.bun-version`,
   the root step. For company sign-in, put the key and certificate back first, at
   the same paths and with the same modes (8.3).
2. Install the same release with the same options as before (1.4 or 8.0,
   including `--with-backup` when you used it), then add back your own lines of
   the settings file. Do not sign in or finish setup: the restore needs a fresh
   install that nobody owns yet.
3. Copy the backup set into a folder of its own, outside the state folder:

   ```bash
   install -d -m 0700 ~/deckterm-restore/backups
   install -m 0600 <where you keep it>/deckterm-<time>.* ~/deckterm-restore/backups/
   ```

4. Stop DeckTerm, restore, start:

   ```bash
   systemctl --user stop deckterm.service
   cd ~/apps/deckterm/current
   env -i HOME="$HOME" PATH="$PATH" ~/.bun/bin/bun --env-file="$HOME/apps/deckterm/shared/.env" scripts/restore-state.ts new-machine ~/deckterm-restore/backups/deckterm-<time>.manifest.json
   systemctl --user start deckterm.service
   ```

What you should see: "Restored backup <time> into <state folder>.", how many
company sign-in sessions it ended, where it kept the fresh install's state
folder, and "Next: systemctl --user start deckterm.service".

**What the restore command does.** It checks the set again (every file there,
sizes and SHA-256 as the manifest says, SQLite's integrity check) and that its
database has exactly the schema steps of this release. It takes the state
folder's lock, which a running DeckTerm holds, and checks that the state folder
belongs to a fresh install: nobody in it yet. Then it moves the fresh state folder
aside to `<state folder>.before-restore-<time>` (it deletes nothing), restores
the set into a new private folder at the state folder's path (mode 0700, files
0600, owned by the service account), and ends every company sign-in session in
it, with one audit row (`auth.sessions.revoke_all`, reason `restore`). Ending
them follows the rule of 8.10: sign-ins from before must not come back to life,
and a backup holds the ones that were live when it ran, including ones ended
since. Everyone signs in again; their terminals are new ones.

It refuses, says why and changes nothing, when:

- a file of the set is missing, or its size or SHA-256 differs from the manifest;
- the set was made by another release (its database has other schema steps):
  install the release the backup was made with, restore there, and upgrade
  afterwards with `upgrade.sh` (section 4);
- DeckTerm is running on the state folder (stop it first);
- the state folder already has people in it (it is not a fresh install; to go
  back to a backup on the same server, see `docs/upgrade-and-backup-runbook.md`,
  section 5);
- the state folder is missing, a link, not the account's, or open to other
  accounts; or the set lies inside the state folder.

**Afterwards.** Sign in as the owner and check Settings → Users and the audit
trail. Then delete the kept folder `<state folder>.before-restore-<time>` and
`~/deckterm-restore`. The next daily backup runs as before.

**How the project tests it.** The CI job `fresh-install-restore`
(`bash scripts/fresh-install-e2e/run.sh --list` lists its steps) installs with
company sign-in and the daily backup on a throwaway machine, makes the first
owner, adds a second person, gives them a folder and saves a setting, lets the
backup timer's service make a backup and copies it off the machine. Then it loses
the machine (`--uninstall`, and the deploy folder, the state folder and the key
folder moved out of reach), installs the same release again, restores with the
commands above, and checks through the API that the people, roles, grant, setting
and audit rows are back, that the owner opens a terminal, and that the browser
session from before the loss is refused. It also checks that a damaged set and a
running DeckTerm are refused and that no setup token or key reaches a log. What it
cannot show: the account, its Bun and the root step's packages stay from the
first install on the same runner. The job has a budget of 25 minutes; it prints
how long the stop, restore and start took ("the restore ... took N s"). Its first
measured time is recorded in `docs/plans/2026-12-12-restore-on-clean-machine.md`
once the job has run.

## 4. Upgrade

`scripts/upgrade.sh` moves the server to a newer published release. Run it as the
service account, from the running release:

```bash
bash ~/apps/deckterm/current/scripts/upgrade.sh <version> --require-attestation
```

It downloads `deckterm-<version>.tar.gz` and `SHA256SUMS` from the project's
GitHub release, checks the checksum, checks the provenance attestation (a signed
record of which workflow built the archive) when the GitHub command-line tool
`gh` is installed and signed in, reads every name in the archive before unpacking
it, and hands over to the running release's own release driver. That driver backs
up the database, tries the new release on the trial port and switches only when
it answers; otherwise the running release stays. `--require-attestation` refuses
when the attestation cannot be checked; use it on any server that matters. On a
server without internet access, download the two files elsewhere, copy them in
and run:

```bash
bash ~/apps/deckterm/current/scripts/upgrade.sh --archive <folder>/deckterm-<version>.tar.gz --sums <folder>/SHA256SUMS
```

What you should see at the end: "Done: DeckTerm <version> is running (current ->
releases/<version>)." A refusal ends with "Nothing was installed" and a "Next:"
line. `upgrade.sh` only moves forward: a release that is already installed or
older than the running one is refused (use `rollback.sh`); a release installed
from a git checkout is not ordered against published ones. Every step and what
each check proves: `docs/upgrade-and-backup-runbook.md`, section 8.

**When a release names a newer Bun.** `upgrade.sh` installs DeckTerm's own
files. It does not change Bun: the release driver tries and starts the new
release with the Bun that is already in `~/.bun`. The releases up to
`1.0.0-rc.14` name Bun 1.3.5 in `.bun-version`; `1.0.0-rc.15` names 1.4.5, which
fixes two security advisories of Bun's maintainers (`CHANGELOG.md`). Update Bun
first, as the service account, with the command of section 1.1 for the new
version (without internet access: the steps of section 9.5), then run
`upgrade.sh`. Bun's install script and the steps of 9.5 put the new program in
place by renaming it, so the running service keeps its old one until it
restarts, and the upgrade's own restart starts the new release on the new Bun.
When the running release is newer than `1.0.0-rc.15`, its `upgrade.sh` checks
this itself: before it unpacks anything it reads the new release's
`.bun-version` and refuses when the Bun in `~/.bun` is another version, naming
the one to install. `--with-installed-bun` upgrades with the installed Bun
anyway. The `upgrade.sh` of `1.0.0-rc.15` and of earlier releases does not
check.
If you upgraded first, update Bun afterwards and restart DeckTerm as the service
account (`systemctl --user restart deckterm.service`; people's terminals stay).
`bash ~/apps/deckterm/current/scripts/doctor.sh` warns as long as the `bun` it
finds is not the version the release names.

With per-user isolation the root helper is not part of the release (section 7).
When its settings file names the service account, the upgrade compares it with
the new release's copy at the end. When they match it prints "Checked: the root
helper installed on this server is release <version>'s copy." When they differ,
it compares the installed helper with the copy of every release kept in
`~/apps/deckterm/releases` and says which one it is:

- an OLDER kept release's copy (the usual case): after the "Done" lines, "One
  more step is left for an administrator", with the names of the programs, and
  the root step from a root-owned copy of the new release (section 7, "After
  every upgrade");
- a NEWER kept release's copy: a "Checked:" line that it still serves the new
  release, and nothing to do;
- the copy of no kept release: "One more step may be left for an
  administrator", with the condition an administrator decides by a fact: if a
  newer release's root helper was installed on this server before upgrading to
  that release (the safe order of section 7), nothing is needed; otherwise (the
  usual case) the root step;
- not installed: the root step, with no condition.

These lines come from the `upgrade.sh` of the release you upgrade from, because
that is the one you run. A release up to 1.0.0-rc.3 does not print them: an
upgrade from such a release ends with "Done" and says nothing about the root
helper, also on a server that has one. After such an upgrade, run
`bash ~/apps/deckterm/current/scripts/install.sh --isolation` as the service
account (section 1.4): it compares the helper with the release that now runs and
prints the root step when one is left.

After the root step, restart DeckTerm as the service account
(`systemctl --user restart deckterm.service`; people's terminals stay): DeckTerm
reads the root helper when it starts, and its Setup doctor keeps naming the old
difference until then. Either way the upgrade has succeeded and ends with exit
status 0. When the comparison itself cannot
run, it says "Not checked:" and why, and the upgrade's outcome stays the same.

When the release driver stops, the new release is not running and the command
ends with "the release driver stopped". It then says where the reason is: in the
driver's lines above, and, when the new release did not start or did not answer
after the switch, only in the service's own log:

```bash
journalctl --user -u deckterm.service -n 200 --no-pager
```

When the installed root helper differs from the new release's copy, it adds
which one it is: an older kept release's copy, with the safe order (the root step
from a root-owned copy of the new release first, then `upgrade.sh` again, which
restarts DeckTerm itself); a newer kept release's copy, which is not the reason;
or the copy of no kept release, with the same condition as above and then the
safe order.

## 5. Roll back

```bash
bash ~/apps/deckterm/current/scripts/rollback.sh             # back to the previous release
bash ~/apps/deckterm/current/scripts/rollback.sh <release>   # back to a release still in ~/apps/deckterm/releases
```

The rollback changes the program, not the data: it refuses when the older release
cannot use the current database, switches `current`, restarts the service, checks
that it answers, and switches back by itself when it does not. On success it ends
with "Done: DeckTerm <release> is running". The driver keeps the five newest
releases, so a rollback can reach only those. A rollback does not change the root
helper of per-user isolation (section 7): when the installed one differs from the
copy of the release now running, it says which kept release's copy it is: a
newer one (the usual case after a rollback) still serves this release and needs
no action, although the Setup doctor reports files that differ; an older one
needs the root step again and then a restart of DeckTerm
(`systemctl --user restart deckterm.service`); the copy of no kept release gets
the same condition as the upgrade. When the comparison cannot run it says "Not
checked:" and why. When the rollback does not
finish it says where the reason is, as the upgrade does (the lines above, or
`journalctl --user -u deckterm.service -n 200 --no-pager` when the release did not
start or did not answer).

**A rollback does not change Bun.** The service starts the Bun in `~/.bun`, so
after a rollback the older release runs on the Bun that is installed. That may
be a newer one, installed for the release you left (section 4, "When a release
names a newer Bun"), while a release is tested on exactly the Bun it names in
`.bun-version`. When the two differ, `rollback.sh` says so after "Done", with
both versions, and `bash ~/apps/deckterm/current/scripts/doctor.sh` warns as
long as they differ. To run the older release on the Bun it names, install that
version as the service account with the command of section 1.1 (without
internet access: the steps of section 9.5), then restart DeckTerm
(`systemctl --user restart deckterm.service`; people's terminals stay): the
running service keeps the Bun it was started with until then. When the rollback
does not finish and the two differ, it names both versions before "Next:". When
the comparison cannot run it says "Not checked:" and why. These lines only
inform: they never stop a rollback. A rollback is run by the release that is
running, and the `rollback.sh` of `1.0.0-rc.15` and of earlier releases says
nothing about Bun.

## 6. Remove DeckTerm

```bash
bash scripts/install.sh --uninstall
```

run in the unpacked release or checkout you installed from (after you deleted
it, unpack the same release again as in 1.2), stops the service (and refuses when the account's systemd cannot be reached, when
the service is still running afterwards, or while a backup runs), then removes the
unit, the release folders and, when the installer installed them, the backup
timer files. With the backup timer, it stops the timer, then waits up to 60
seconds for a backup the timer started in between; if one still runs, it refuses,
removes nothing and leaves the timer stopped. A backup unit file is removed only
when `install.json` lists it as a file the installer created and it is unchanged;
a file added or changed later is kept and named. It refuses when the state
folder, its database or the settings file lies inside the release folders it
deletes (or is a link into them), or when the real path of one of the three
cannot be read.

It keeps the state folder and the settings file, and records that in
`~/apps/deckterm/shared/uninstalled.json`. `--uninstall --purge` (right away, or
later from that record) deletes those too, but only after you type the state
folder's path back exactly, and only when that path has no link in it, is a
folder this account owns and is still the one the settings file names. It removes
only an install the installer made or registered (`install.json`) and refuses a
record it does not understand.

Terminal sessions that were open keep running in their tmux server after the
service stops (the unit stops with `KillMode=process`): end them in DeckTerm
before you uninstall. The root step's changes (packages, lingering, the
needrestart file, the root helper) stay; an administrator removes them by hand if
wanted.

## 7. Per-user isolation

### What it is

With per-user isolation (`DECKTERM_OS_ISOLATION=1`) every person's terminals,
file operations, git and search run as that person's own Unix account, through
the root helper, so one person cannot reach another person's files. Without it
every shell runs as the service account, and DeckTerm refuses to add a second
person unless a trusted team is declared. What it protects and what it does not,
which features are unavailable under it, and what survives a restart:
`docs/security-model.md`, section 9.

### Install it

1. Install with `--isolation`. The root step then also installs the root helper
   (`scripts/broker/install-broker.sh`): its programs in
   `/usr/local/lib/deckterm/`, its configuration in `/etc/deckterm/broker.json`, a
   `sudo` rule that lets only the service account run it, and the group
   `deckterm-users`. The `sudo` rule (`/etc/sudoers.d/deckterm-broker`) keeps
   sudo's own journal line for every call of the root helper (`COMMAND=...`, who
   ran what as root) and leaves out the two PAM session lines per call
   (`pam_unix(sudo:session)`), for the root helper alone (`!pam_session`). So
   sudo's PAM session is off for the helper's command only: whatever else your
   site put into sudo's session stack (limits, namespaces, auditing modules) does
   not run for the helper's calls. A site that needs it adds one file of its own
   that sorts after the root step's (sudo reads `/etc/sudoers.d` in sorted order,
   and the last matching `Defaults` entry wins), for example
   `/etc/sudoers.d/zz-deckterm-site`, mode 0440, checked with `visudo -cf`:
   `Defaults!/usr/local/lib/deckterm/deckterm-broker pam_session`. The root step
   never touches that file. A server whose root step ran with an earlier release
   keeps its older rule, with the session lines, until the root step runs again;
   the comparison of the installed root helper covers its three programs only and
   does not report the rule.
2. Because root will run programs from the release, this root step must run from
   a copy of the release that only root can write: the script, the
   `scripts/broker` folder and everything in it, and every folder above them must
   be owned by root and not writable by group or others. Otherwise it refuses and
   changes nothing. Fetch the release as root into a root-owned folder (for
   example `/usr/local/src/deckterm`), check it there and unpack it; the
   installer prints the same commands for the release you install from:

   ```bash
   sudo install -d -o root -g root -m 0755 /usr/local/src/deckterm
   cd /usr/local/src/deckterm
   sudo curl -fLO https://github.com/ussi69-dotcom/deckterm/releases/download/v1.0.0-rc.21/deckterm-1.0.0-rc.21.tar.gz
   sudo curl -fLO https://github.com/ussi69-dotcom/deckterm/releases/download/v1.0.0-rc.21/SHA256SUMS
   sudo sha256sum -c SHA256SUMS
   sudo tar -xzf deckterm-1.0.0-rc.21.tar.gz --strip-components=1
   ```

   On a server without internet access, copy the release archive and its
   `SHA256SUMS` file into that folder as root instead of the two downloads.

   Use a published release for per-user isolation: its checksum and its
   provenance attestation say who built it. A checkout (for development) is not
   a published release, so the installer prints no download lines. Then build the
   archive and `SHA256SUMS` as root, with `scripts/build-release.ts`, from a clone
   of the repository that root owns, and put them into that folder; never copy in
   an archive the service account built, because root would then run programs
   that account could have changed. Check and unpack them there as above (the
   installer prints the archive's name in the unpack line).
   The archive's files belong to root and are not writable by group or others.
   Then read the script and run:

   ```bash
   sudo bash /usr/local/src/deckterm/scripts/install-root.sh --user <service account> --isolation
   ```

3. Finish the install and become the owner (1.4 to 1.6). DeckTerm refuses
   isolation while nobody owns the server, so the installer does not switch it on.
4. Switch isolation on, as the service account (the installer's last line names
   the same command):

   ```bash
   bash ~/apps/deckterm/current/scripts/isolation-on.sh
   ```

   It first runs the checks DeckTerm runs when it starts with isolation on, with
   DeckTerm's own code: someone owns the server and no admin or grant waits for
   review (Settings → Users), neither the unit nor the running service has
   no-new-privileges (`NoNewPrivileges=true`; the root helper is reached through
   `sudo`), DeckTerm's start-up check accepts the settings, and the root helper is
   installed for this account, is the running release's copy and answers in the
   protocol version this release needs. Because it cannot see every setting
   DeckTerm starts with, it also refuses a unit that does not read the settings
   file, reads another one (`EnvironmentFile=`) or removes variables
   (`UnsetEnvironment=`), a variable in this account's systemd environment that
   DeckTerm's start-up check would read and that neither the unit nor the
   settings file sets, a `DECKTERM_STATE_DIR` that is not a full path, and
   `DECKTERM_LEGACY_NO_BOOTSTRAP=1`. DeckTerm must be running, so that the
   no-new-privileges flag its next start inherits can be read. When a check
   fails it says what is wrong and the one way on, writes nothing and exits with
   status 1; the same when it sees that the settings file changed while it was
   checked (a change in the last instant before its own write can still be
   lost). Otherwise it adds
   `DECKTERM_OS_ISOLATION=1` to `~/apps/deckterm/shared/.env` (the file keeps its
   mode) and prints what the restart does, then the restart,
   `systemctl --user restart deckterm.service`; it restarts nothing itself. Run
   again with isolation on, it says "Nothing to do".

   The restart ends every terminal that is open in DeckTerm under the service
   account, together with the programs running in it: DeckTerm does not keep such
   a terminal with isolation on (at its first start with isolation on it ends their
   tmux sessions too). The command lists them, each with its folder and how long
   ago it was opened (ten at most, then how many more); finish or save what runs
   there before the restart. A program that detached itself from its terminal
   (`nohup`, `setsid`) keeps running under the service account; ending it is
   yours. A terminal whose session could not be ended is named in DeckTerm's
   journal. After the restart, every person opens new terminals, which run under
   their own Unix account.

   Switching isolation off is a hand edit: take the line `DECKTERM_OS_ISOLATION=1`
   out of `~/apps/deckterm/shared/.env` and restart DeckTerm.
5. Give every person, the owner included, their own Unix account, never one
   another person has used: user id 1000 or above (`DECKTERM_MIN_UID`), a member
   of `deckterm-users`, not root's group, `sudo`, `wheel` or `admin`, not the
   service account or a member of its group, a login shell, and unable to write
   DeckTerm's own files. For a new colleague, as an administrator:

   ```bash
   sudo useradd --create-home --shell /bin/bash <account>   # the account, with a home folder and a login shell
   sudo usermod -aG deckterm-users <account>                # a member of deckterm-users, the group the root helper accepts
   sudo chmod 0700 /home/<account>                          # the home folder closed to every other account
   ```

   Then link each account in Settings → Users ("Unix
   account", "Link"); a refusal names the rule the account does not meet. A new
   link also gives the person their own home folder as a folder they may use,
   when that home is owned by them and not writable by group or others. Before
   you link the first colleague, set up the server as "Before the first
   colleague" below says.

Run only one DeckTerm with isolation on per machine: the root helper names each
person's tmux unit by their user id, not by DeckTerm instance.

### Add it to a server installed without it

A server that was installed without `--isolation` can get it later. Check
first:

- DeckTerm runs under an account of its own. A person's Unix account may not be
  the service account or a member of its group (step 5 above), so where
  DeckTerm runs under someone's personal account, that person needs another
  Unix account for their own terminals.
- The publish mode (`DECKTERM_PUBLISH_MODE` in `~/apps/deckterm/shared/.env`)
  is not `cloudflare-tunnel`: with isolation on, DeckTerm refuses to open
  terminals or files for anyone signed in through the tunnel.
- Neither the unit nor a drop-in sets `NoNewPrivileges=true`: the root helper
  is reached through `sudo`.
- No other DeckTerm on this machine uses isolation (the paragraph above).
- The restart that switches isolation on ends every terminal open under the
  service account, with the programs in it (step 4 above).
- Files and folders made in DeckTerm so far belong to the service account,
  because without isolation every shell runs as that account. Afterwards each
  person reaches them only as their own account's Unix permissions allow;
  "Before the first colleague" below says how to set up groups and folders.

Then, in this order:

1. Run the installer again with `--isolation`, as the service account, for
   example the running release's copy:
   `bash ~/apps/deckterm/current/scripts/install.sh --isolation`. It changes
   nothing. When it refuses, put right what it names and run it again.
   Otherwise it prints the command that switches isolation on and, before it,
   the root step for isolation built for the running release, when one is
   needed: the root helper is missing, is not that release's copy (a newer
   kept release's copy still serves it), or names no account in its settings
   file.
2. When it printed a root step, an administrator runs it from a root-owned
   copy of the running release, as step 2 above says.
3. Switch isolation on as step 4 above says.
4. Give every person their own Unix account and link it, as step 5 above says.

### Before the first colleague: Unix permissions are the wall

With per-user isolation on, everything DeckTerm does for a person runs as that person's Unix account: their
terminals and every program in them, the Files panel and the editor, upload and download, Trash, git, search and
replace, and pasted images. From then on the account's Unix permissions (who owns each folder, which groups the
account is in, the mode of each folder) decide what the person can reach. The folders you give a person in
Settings → Users (the grants) sit on top of that: they decide what DeckTerm's own panels agree to do, and they do
not confine a shell. Two mismatches follow:

- **Given, but the account cannot enter it.** The grant does nothing for that person: their terminals, the Files
  panel, git and search all act as the account, and the account cannot open the folder.
- **Not given, but the account can read it.** The Files panel does not show it, but a terminal holds a shell:
  `cd` and `cat` reach every folder and file the account may read, given or not.

What the grant decides and what the account decides, surface by surface (owners and administrators may use every
registered folder through their role; a member only the folders given to them):

| Surface | What the grant decides | What the account's permissions decide |
| --- | --- | --- |
| Terminal | The folder a terminal starts in must lie inside a folder the person may use. | Everything after the start: the shell goes wherever the account may `cd`. |
| Files panel, editor, upload, download, Trash | Only folders the person may use; a link inside such a folder is never followed. | Inside such a folder, which files the account may read or write. |
| Git and search | They start inside a folder the person may use and do not look above it for a repository. | What git and search read as the account; a repository's own settings could still reach other files the account may read (`docs/security-model.md`, section 8.1). |
| Pasted images | The person must be able to use their own home (a new link gives it when the home passes DeckTerm's checks). | The image is written as the person into `.deckterm-clipboard` in that home. |

#### Set up the server so that grants and accounts agree

You do these with the system's own tools. DeckTerm checks only what an item says it checks; the rest is yours.

1. **One account per person**, never shared and never handed on to a new person. DeckTerm checks the link rules
   (user id, groups, login shell and more) and that one account belongs to one person
   (`docs/security-model.md`, section 9.2).
2. **A private primary group for each person**, as `useradd` makes when `USERGROUPS_ENAB yes` is set in
   `/etc/login.defs`. Never put people into one shared primary group such as `users`: every folder and file a
   person makes would then be open to all of them.
3. **A home folder per person, closed to others**: `sudo chmod 0700 /home/<account>` (with a private group,
   `0750` is the same). DeckTerm gives a person their home only when the home is theirs and not writable by its
   group or by others; it does not refuse a home others may read, but the Setup doctor warns about one. A shell
   starts with umask 022, so files a person makes are readable by everyone who can enter the folder they are in:
   the closed home is what keeps them private.
4. **One group per project folder, with exactly the people given that folder**:

   ```bash
   sudo groupadd <project group>
   sudo usermod -aG <project group> <account>     # once for each person given the folder
   sudo install -d -o root -g <project group> -m 2770 /srv/projects/<project>
   ```

   Mode `2770`: the group may read and write, others may do nothing, and the set-group-id bit (the 2) makes new
   files and folders inside belong to the project group. Then give the folder in Settings → Users to the same
   people. When you take the folder away from someone, also take them out of the group
   (`sudo gpasswd -d <account> <project group>`); otherwise their shell still reads it.
5. **The folder that holds project folders writable only by root**, for example `/srv/projects` with mode `0755`
   (`0711` if others should not even list the project names). In a folder that other accounts may write, one of
   them can rename a granted folder away and put its own in its place (`docs/security-model.md`, section 9.7).
6. **No project data open to everyone**: no project folder that every account may read or write
   (`chmod o-rwx`). A folder every account may write can be changed from any colleague's shell, whatever DeckTerm
   grants.
7. **Group changes reach running terminals late.** The Files panel, git and search read the account's groups again
   at every request. A person's terminals all come from their tmux server, which keeps the groups it started with
   (`docs/security-model.md`, section 9.7). To make a removal count at once, suspend the person's link in
   Settings → Users, which ends all their sessions and stops their tmux server (section 9.3 there), then press
   Reactivate.
8. **A network mount** (NFS, SMB): the file server decides, by the numeric user and group ids it receives, and may
   apply rules of its own that `stat` on this server does not show. Give each person the same user id and group
   ids there as here, and before you give a folder on such a mount, try it as the person
   (`sudo -u <account> ls <folder>`). The root helper looks at the given folder's own path as root before it
   becomes the person (`docs/security-model.md`, section 9.7); on a mount that treats root as nobody
   (`root_squash`), a folder only its owner may enter may then be refused. This has not been tried on a network
   mount.
9. **A shared scratch folder** that everyone may write: give it the sticky bit (`chmod 1777`, as `/tmp` has), so
   nobody can delete or rename another person's files there. Anything put there can be read by every account
   whose permissions on the file allow it, and files from a shell are readable by all by default (umask 022), so
   keep project data out of it.
10. **sudo.** DeckTerm refuses to link an account in root's group, `sudo`, `wheel`, `admin` or a group in
    `DECKTERM_PRIVILEGED_GIDS`, and everything the root helper starts for a person runs with the kernel's
    no-new-privileges flag, so `sudo` and other set-user-id programs cannot raise privileges from a DeckTerm
    terminal. DeckTerm does not read the sudo rules themselves: a rule that names a person's account directly is not
    seen, and it works wherever that account logs in without DeckTerm. Give no person's account a sudo rule,
    administer the server from an account that is not linked in DeckTerm, and give the service account no rule
    beyond the one the root step writes for the root helper.
11. **Logins without DeckTerm.** A linked account must have a login shell (a link rule), so if SSH accepts it, the
    person can also log in directly, where DeckTerm's grants do not exist at all. Decide that with your SSH
    settings (for example `AllowGroups`).
12. **A server installed before the clipboard change: run the root step again.** A person's tmux server could
    answer a program's request to read the clipboard with what another of that person's terminals had copied
    (`docs/plans/2026-12-12-terminal-clipboard-design.md`). The root helper of this release starts each person's
    tmux server so that it never answers such a request; on a tmux without the `get-clipboard` option (the
    system tmux of Ubuntu 24.04) that also means a copy made in a tmux inside a terminal no longer reaches the
    browser, and the Setup doctor says so. Run the root step of section 7 ("Install it", step 2) again with this
    release. A person's tmux server that is already running keeps its old settings until it stops: suspend and
    reactivate the person's link in Settings → Users, or restart the machine.
13. **A server installed before the start-folder fix: run the root step again.** A person's tmux server kept the
    folder of that person's first terminal as its own working folder. With tmux 3.8, once that folder was removed
    (a finished task's folder, say), every later terminal of that person started in the removed folder. The root
    helper of this release runs every tmux command from `/`, so this no longer happens: run the root step of
    section 7 ("Install it", step 2) again with this release. A person's tmux server that is already running keeps
    its folder until it ends, which it does by itself when the person's last session ends (suspending and
    reactivating the person's link in Settings → Users ends all their sessions at once). Separately, with any tmux,
    attaching to, asking about or ending a session failed once the folder DeckTerm had noted for it (the folder it
    started in, or after a restart the folder its shell was in) was removed; DeckTerm itself now sends that folder
    only when it creates a session, so this is fixed by the upgrade alone, also with an older root helper.

#### What DeckTerm does not do

- A grant narrows DeckTerm's own panels; it does not confine a shell. Confinement inside one account (a
  container, a chroot or a mount namespace) is not built (`docs/security-model.md`, section 4).
- DeckTerm never changes Unix permissions, groups or accounts. It does not read ACLs (`setfacl`) or a network
  file server's own rules.

#### What the Setup doctor shows

With isolation on, the Setup panel's doctor shows owners and administrators, for each person whose link is
active, how the folders given to that person by name compare with what their account may do. It warns when:

- the account cannot enter a folder it was given, or can enter it but not list it; the line names the folder on
  the way that stops it, with its mode, owner and group;
- a granted folder or a person's home can be read or changed by every account on the server;
- a granted folder can be read by the account of a member who was not given it (through the folder's group, or as
  its owner);
- an account no longer matches what was linked (removed, or its user or group id changed);
- a folder could not be read at all for a reason other than "not there" or "not allowed" (for example a failing
  disk, a stale network mount or a loop of links); the line names the folder and the error code.

A last line, "Unix permissions compared with the folders given by name …", says how many people and folders were
compared and how many folders could not be checked; when some could not be checked and nothing else was found,
it says "no mismatch in what could be checked", not that grants and permissions agree. The doctor reads owner, group and mode with `stat`, as the
service account sees them, and each account's groups with `getent` and `id`, the lookup the link itself uses. It
runs nothing as the person and asks the root helper nothing. So it does not see ACLs or a file server's own
rules and can be wrong on such folders; it looks at the folders of the path as spelled and of its final real
path, not at each hop of a chain of links, so when a link leads to another link that sits in a folder the account
cannot pass, it can say the account may enter a folder that its terminal then refuses; a folder inside a home closed to the service account is counted as not
checked, not judged; and for owners and administrators only the folders given to them by name are compared, not
every folder their role lets them use.

### Limits per person

So that one colleague cannot take the whole server, the root helper puts
everything it starts for a person (their tmux server and terminals, file
operations, git and search) into one systemd group of that person's own, the
slice `deckterm-u<uid>.slice`, and sets limits on it. They are set only here, in
`/etc/deckterm/broker.json`, in the `person_limits` block; a person, the service
account and the browser cannot change them. The installer writes these defaults
on a first install and keeps your block when it runs again:

```json
"person_limits": {
  "CPUWeight": 100,
  "MemoryHigh": "40%",
  "MemoryMax": "50%",
  "TasksMax": "10%",
  "OOMPolicy": "continue"
}
```

- `CPUWeight`: each person's share of the CPU when it is busy (1 to 10000; equal
  values give equal shares; an idle CPU is still free to use).
- `MemoryHigh`: above this a person's programs are slowed down and memory is
  taken back from them first. `MemoryMax`: the hard ceiling; past it the kernel
  ends one of their programs. Either is a percentage of the machine's memory, a
  size such as `8G` (at least `64M`), or `infinity`.
- `MemorySwapMax` (not in the defaults): most swap per person, a size such as
  `2G`, `0` for none, or `infinity`.
- `TasksMax`: most processes and threads per person, a percentage of the
  system's limit, a number from 16 to 4194304, or `infinity`.
- `OOMPolicy`: `continue` (only the program that ran out of memory ends; the
  person's other terminals keep running) or `stop`. It needs systemd 253 or newer
  (Ubuntu 24.04 has 255). On an older systemd the root step leaves this line out
  of the defaults it writes and prints one line that says so. An `OOMPolicy` line
  you wrote there yourself is kept, and the root helper's check then refuses it
  with a sentence that names it and your systemd version; remove the line.

After a change, run `sudo /usr/local/lib/deckterm/deckterm-broker check`: it
refuses a value it does not accept with one sentence that names it, and then
every request is refused too (and DeckTerm, with isolation on, refuses its next
start) until the value is fixed. A new value is set on a person's slice the next
time anything of theirs starts, and from then on it holds for everything of
theirs that is already running in that slice. To lift one limit, set it to
`"infinity"`; without the block the root helper uses no person slice at all, as
before this release. The Setup panel's doctor shows, for owners and
administrators, what systemd has in force for each person who has something
running, and warns about a person's tmux server that still runs without them (one
started by an older root helper gets them when it next starts). A GPU cannot be
limited this way. Background: `docs/security-model.md`, section 9.8.

### After every upgrade

The root helper is installed outside the release, so an upgrade does not change
it. With each new release, run the root step with `--isolation` again from a
root-owned copy of that release (step 2). Doing it before `upgrade.sh` is the
safe order: a newer root helper still serves the older release, while a release
that needs a newer protocol than the installed helper speaks refuses to start
("speaks protocol N; this release needs protocol M").

DeckTerm reads the root helper when it starts: the protocol it uses, the
warning in its log and the Setup doctor's report all come from that start. So a
root step that runs AFTER the upgrade needs a restart of DeckTerm, as the
service account:

```bash
systemctl --user restart deckterm.service   # people's terminals stay
```

In the safe order (root step first, upgrade after) the upgrade's own restart does
it.

The two commands you run say it themselves. At the end of an upgrade,
`upgrade.sh` says which kept release's copy the installed root helper is when it
differs from the new release's copy, and whether anything is left, and when the
driver stops it says whether the helper can be the reason (section 4). Running the installer again on this server,
`bash ~/apps/deckterm/current/scripts/install.sh --isolation`, prints the exact
root step for the running release (section 1.4). Both only print: neither runs
the root step or `sudo`. When the protocol fits but
the installed files differ from the release's copy, DeckTerm starts and writes a
warning to its log that begins "[broker] warning: the installed launch broker's
files differ from this release's copy"; the doctor in the Setup panel reports the
same.

A granted folder whose own path goes through a symbolic link (a folder in a home
when `/home` is a link to a data volume, for example) needs the root helper of
this release for file operations: one whose files differ from this release's
copy may refuse every file list, read, write and Trash move there. Until the root
step has run again, the Setup panel's doctor names such folders. The root helper
follows such a link only when every folder on its way and the link itself belong
to root or the person and nobody else may write them; a link in a shared or
group-writable folder is refused with "This folder is reached through a link that
another account could change". Grant such a folder by its real path, or make the
folder that holds the link writable only by its owner. A link inside a granted
folder is never followed under isolation (`docs/security-model.md`, section 9.7).

## 8. Company sign-in with Microsoft Entra ID

### In plain words

Company sign-in lets colleagues open DeckTerm and sign in with their normal
company Microsoft account (Microsoft Entra ID); DeckTerm checks Microsoft's answer
itself and lets in only the people its owner has added. From the company's Entra
administrator you need an app registration for DeckTerm: two IDs, the upload of
one certificate you make on the server, two addresses, and a list of who may use
it (8.2 is the checklist to send). Once those values have arrived, switching it on
takes about fifteen minutes: put the files and settings in place, restart, and
sign in as the first owner. If it goes wrong, stop DeckTerm, put the previous
settings back and start it again (8.10); DeckTerm refuses to start rather than
run with a half-finished sign-in.

Words used below:

- **Entra ID**: Microsoft's company directory and sign-in service (formerly Azure
  AD). The **tenant** is the company's one directory; the **app registration** is
  the entry in it that describes DeckTerm.
- **Object ID**: the fixed identifier Entra gives every person. DeckTerm adds a
  person by their object ID, never by e-mail address.
- **Owner**: the first person, who may add everyone else. **Member** and
  **admin** are the other roles.
- **Per-user isolation** (`DECKTERM_OS_ISOLATION=1`): each person's shells run
  under their own Unix account. **Trusted team** (`DECKTERM_TRUSTED_TEAM=1`): a
  declaration that everyone may act as the one service account instead.
- **Setup doctor**: the health check behind More → Setup → Run Doctor.

Two limits to know before you start:

- The one-command installer of section 1 sets company sign-in up too (8.0): you
  give it the two IDs and the paths of the key and certificate, and it checks
  them with DeckTerm's own start-up check before it changes anything. It sets up
  DeckTerm behind your own TLS reverse proxy on the same server; see the end of
  8.0 for what is not decided yet.
- Sign-in decides **who** a person is, not **what their shell can touch**. With
  per-user isolation off, every shell runs as the service account and can read the
  sign-in key and rewrite DeckTerm's user database. DeckTerm therefore adds nobody
  but the owner until you switch per-user isolation on (recommended) or declare a
  trusted team (8.7).

### 8.0 Install with company sign-in: one command

Do 1.1 first (the service account and Bun), and download and unpack the release
as 1.2 shows. Then, as the service account, in the unpacked release:

1. **Ask the company's Entra administrator** for the values of 8.2, and send them
   the certificate of step 2. You can do step 2 while you wait for the IDs.
2. **Make the key and certificate** with the commands of 8.3. They stay in
   `~/.config/deckterm`; only the certificate goes to the administrator.
3. **Run the installer** with the values the administrator sent: back in the
   unpacked release, start `bash scripts/install.sh --guide` and choose 3 (it takes the two paths below
   when you press Enter), or give the options yourself:

   ```bash
   bash scripts/install.sh --public-origin https://<public host name> \
     --entra-tenant <Directory (tenant) ID> \
     --entra-client-id <Application (client) ID> \
     --entra-key-file ~/.config/deckterm/deckterm-oidc-key.pem \
     --entra-cert-file ~/.config/deckterm/deckterm-oidc-cert.pem
   ```

   Write the two paths as shown, after a space, or as full paths: the shell
   turns `~` into the home folder only at the start of a word, and the installer
   takes only absolute paths. On a new machine the installer first stops and
   prints the root step (1.3); run it, then start the same command again.

| Option | What to give | Where it comes from |
|---|---|---|
| `--public-origin` | The exact address people open, `https://<host name>` | Your host name, served over HTTPS by the reverse proxy (8.5) |
| `--entra-tenant` | The Directory (tenant) ID, a GUID in lower case | The Entra administrator: the app registration's Overview page (8.2) |
| `--entra-client-id` | The Application (client) ID, a GUID in lower case | The same page |
| `--entra-key-file` | The full path of the private key: the path only, never the key | The openssl command of 8.3, run on this server |
| `--entra-cert-file` | The full path of the certificate | The same command; the administrator uploads this file |

What the installer writes: the settings of 8.4, with DeckTerm bound to
`127.0.0.1` behind your TLS reverse proxy (`DECKTERM_PUBLISH_MODE=nginx`), the
issuer `https://login.microsoftonline.com/<tenant ID>/v2.0` and the redirect
address `<public origin>/auth/callback`, both made from your values. It copies
neither the key nor the certificate: the settings file names their paths, and
`install.json` holds none of these values.

What it refuses before it changes anything, all listed in one run (the root
step is printed once the release itself is safe):

- a missing option, each with where its value comes from;
- a tenant or client ID that is not a GUID in lower case, a multi-tenant name
  (`common`, `organizations`, `consumers`), or an example GUID of one
  repeated digit;
- a key or certificate option that is not an absolute path (a pasted key is
  refused and never shown), one file for both (also under two names, as a hard
  link), or a file inside the release you install from (the release driver
  copies that whole folder), inside `~/apps/deckterm` or inside the state
  folder, also when a linked folder on the way leads there;
- a `--public-origin` that is not exactly an https origin: a path or a trailing
  slash, a port outside 1 to 65535, or the default port `:443` written out
  (leave it out: browsers send the address without it);
- everything DeckTerm's own start-up check refuses about these settings and
  files, in that check's words and named by the option: a missing file, a link,
  a key not owned by the service account or readable by group or others (the fix
  is `chmod 600`), a key in the old PKCS#1 form or with a pass phrase, a key
  shorter than 2048 bits, a certificate that does not belong to the key (8.3);
- `--cf-team`, `--cf-aud`, `--owner-email`, `--single-tenant` and any
  `--publish-mode` other than `nginx`: one DeckTerm uses one sign-in method,
  and the first owner comes only from the setup token.

After it has written the settings file it runs the same check again on the file
as written, key and certificate included, so the service never starts with a
file it would refuse; if the check refuses then, the installer removes what this
run created. A second run of the same command says "Nothing to do".

What you see at the end:

```text
DeckTerm is installed and running with company sign-in (Microsoft Entra ID): unit deckterm.service, port 4173 on 127.0.0.1.
Next:
  1. Make https://<public host name> reach 127.0.0.1:4173 through your TLS reverse proxy on this server (nginx; install guide 8.5), and check with the company's Entra administrator that DeckTerm's app registration has exactly the redirect URIs https://<public host name>/auth/callback and https://<public host name>/auth/signed-out and the certificate you gave with --entra-cert-file (install guide 8.2).
  2. Open https://<public host name> and sign in with your company account. Back in DeckTerm the page asks for the one-time setup token; the first person who pastes it becomes the owner. To see it, run as <service account> in a terminal on this server:
       cd ~/apps/deckterm/current && env -i HOME="$HOME" PATH="$PATH" ~/.bun/bin/bun --env-file="$HOME/apps/deckterm/shared/.env" scripts/setup-token.ts --show
     Each run writes a new token, valid for one hour, and prints it only to a terminal.
  3. DeckTerm adds nobody but the owner until per-user isolation is on (install guide 7) or a trusted team is declared (8.7); then the owner adds colleagues by their Entra object ID in Settings, Users.
```

Then set up the reverse proxy (8.5) and make the first owner (8.6): open the
address, sign in at Microsoft, and paste the token the printed command shows
into "Setup token" on the page that says "Finish setting up DeckTerm".

**Check that it works.** On the server, as the service account (use your port):

```bash
curl -s http://127.0.0.1:4173/api/health
curl -s -o /dev/null -w '%{http_code} %{redirect_url}\n' http://127.0.0.1:4173/auth/login
```

The first answers only `{"status":"ok","release":"..."}`: without a sign-in
DeckTerm says no more. The second prints `302` and an address that starts with
`https://login.microsoftonline.com/<tenant ID>/oauth2/v2.0/authorize`, the
company's sign-in. In a browser, the public address sends you to Microsoft; after
the first owner exists, signing in opens DeckTerm and typing in a terminal works
(the WebSocket passes the proxy). More → Setup → Run Doctor checks the sign-in
settings by name (8.4).

**Switch it off again**: 8.10 (stop, end every sign-in, change the settings,
start). `bash scripts/install.sh --uninstall` removes the service as for any
install and keeps the state folder, the settings file and the key and
certificate, which the installer never created: delete those two files yourself
when nothing uses them, and ask the Entra administrator to remove the
certificate. `--adopt`, `upgrade.sh` and `rollback.sh` work on a server
installed this way as on any other.

**Not decided yet.** The installer sets up the direct case of the company
server design: your own TLS reverse proxy on this server, reached directly or
over the company network. Whether DeckTerm behind Microsoft's Entra application
proxy (the "gate" of `docs/plans/2026-12-12-company-server-exposure-design.md`)
keeps this publish mode is still open with the owner and the company's network
team. How DeckTerm counts sign-in attempts behind such a gate is settled: list
the gate hosts' addresses in `DECKTERM_SIGNIN_GATE_ADDRESSES` (8.4, 8.5). The
installer does not write that setting; add it to the settings file by hand.

### 8.0a The same by hand

The installer does all of this. To do it by hand instead (for example on a
release older than the installer's company sign-in options), follow these steps
and then register the result with the installer (`--adopt`), so that upgrade,
rollback and removal work as for any other install. Do them as the service
account, in the unpacked release (1.2) or a checkout of the repository, after
everything in 1.1 is in place.

1. **The root step.** Copy the root script to a place only root can write, read
   the copy, and run it (1.3 explains why):

   ```bash
   sudo install -o root -g root -m 0700 scripts/install-root.sh /root/deckterm-install-root.sh
   sudo less /root/deckterm-install-root.sh
   sudo bash /root/deckterm-install-root.sh --user <service account>
   ```

2. **The settings file**, from the example, readable only by the service account:

   ```bash
   mkdir -p -m 0700 ~/apps/deckterm/shared
   install -m 0600 .env.example ~/apps/deckterm/shared/.env
   ```

   Edit it: `PORT=4173` (or another free port), `HOST=127.0.0.1`,
   `TMUX_BACKEND=1`, `DECKTERM_STATE_DIR=<home>/.deckterm` and
   `ALLOWED_FILE_ROOTS=<home>`, where `<home>` is the service account's home
   folder written out as an absolute path (systemd does not expand `~` or
   `$HOME` in this file, and the first install refuses a state folder that is
   not set there). The state folder must be new or empty. Then
   `DECKTERM_PUBLISH_MODE=nginx`, `CF_ACCESS_REQUIRED=0` and the company sign-in
   values of 8.4. Write no value with `$`, a quote, a backtick, a backslash or
   " #": systemd and Bun read such values differently.

3. **The service unit**, copied unchanged (every path in it starts with `%h`,
   systemd's placeholder for the account's home folder):

   ```bash
   mkdir -p ~/.config/systemd/user
   cp deploy/systemd/deckterm.service ~/.config/systemd/user/
   systemctl --user daemon-reload
   systemctl --user enable deckterm.service
   ```

4. **The first release**, with the release driver's first-install mode (the
   driver copies this folder into `~/apps/deckterm/releases/<release id>`, tries
   it on a spare port, then starts the service; `deploy/README.md`, "First
   install on an empty server", lists what it refuses). The release id is a name
   of letters, digits, dots, dashes and underscores, for example the version in
   `package.json`:

   ```bash
   DEPLOY_ROOT="$HOME/apps/deckterm" \
   SHARED_ENV="$HOME/apps/deckterm/shared/.env" \
   SOURCE_DIR="$PWD" \
   TARGET_PORT=4173 CANDIDATE_PORT=4273 \
   SYSTEMD_SERVICE=deckterm.service \
   BUN_BIN="$HOME/.bun/bin/bun" \
   bash scripts/deploy_release.sh --first-install <release id>
   ```

   Use the port of step 2 as `TARGET_PORT`. If the service does not start, its
   log (`journalctl --user -u deckterm.service`) lists every setting to fix.

5. **Register it** with the installer, which then writes
   `~/apps/deckterm/shared/install.json` (the record that `upgrade.sh`,
   `rollback.sh` and `--uninstall` read):

   ```bash
   bash scripts/install.sh --adopt
   ```

6. **The reverse proxy.** Use `deploy/nginx/deckterm.conf.example` with the
   additions of 8.5. It must pass the `Upgrade` and `Connection` headers for
   WebSockets, turn proxy buffering off, set long read and send timeouts, and
   proxy to DeckTerm's own port on `127.0.0.1`.

Then make the first owner as 8.6 describes.

### 8.1 What you need

- DeckTerm on its own host name (for example `deckterm.example.com`), served over
  HTTPS by a reverse proxy on the same server, with DeckTerm bound to
  `127.0.0.1` (8.0). The sign-in cookie needs HTTPS, and browsers
  share cookies between all ports of one host name, so do not run another service
  you do not trust on the same host name.
- Outbound HTTPS from the server to `login.microsoftonline.com`: DeckTerm talks
  to Entra directly when someone signs in.
- OpenSSL 3 on the server (Ubuntu 24.04 has it) to make the key and certificate.
- The values of 8.2 from the company's Entra administrator.

### 8.2 What to ask the company's Entra administrator

Send this list as it is. Replace `deckterm.example.com` with the real host name
first. DeckTerm needs nothing else: no group IDs, no app roles, no optional
claims, no Microsoft Graph permissions beyond `openid` and `profile`.

1. **Register an application** in the Microsoft Entra admin center: Entra ID →
   App registrations → New registration. Name: for example "DeckTerm". Supported
   account types: **Accounts in this organizational directory only** (single
   tenant). Redirect URI: platform **Web**, address
   `https://deckterm.example.com/auth/callback`.
2. **Add the second redirect URI** on the app's Authentication page, also of
   platform Web: `https://deckterm.example.com/auth/signed-out` (Entra sends the
   browser there after sign-out). Leave the front-channel logout URL empty.
3. **Upload our certificate**: Certificates & secrets → Certificates → Upload
   certificate, the file `deckterm-oidc-cert.pem` we send you (8.3). Do not
   create a client secret; DeckTerm does not use one. The private key never
   leaves our server.
4. **Permissions**: under API permissions, add the Microsoft Graph delegated
   permissions `openid` and `profile` if they are not listed, then select
   "Grant admin consent" for the company.
5. **Restrict who may sign in**: Entra ID → Enterprise apps → All applications →
   DeckTerm → Properties → **Assignment required?** = Yes → Save. Then, under
   Users and groups, assign the colleagues (or a group) who may use DeckTerm.
   Microsoft notes that assignment does not apply to Global Administrators, which
   is one reason DeckTerm also keeps its own list of people.
6. **Send back** the **Directory (tenant) ID** and the **Application (client) ID**
   from the app's Overview page (both are GUIDs, for example
   `00000000-0000-0000-0000-000000000000`), and confirm steps 1 to 5.

On our side we confirm that a TLS reverse proxy serves the host name and that it
does not write query strings of `/auth/callback` to its logs (8.5).

| What arrives | DeckTerm setting |
|---|---|
| Directory (tenant) ID | `DECKTERM_OIDC_TENANT_ID`, and inside `DECKTERM_OIDC_ISSUER` |
| Application (client) ID | `DECKTERM_OIDC_CLIENT_ID` |
| "Certificate uploaded" | `DECKTERM_OIDC_CLIENT_KEY_FILE`, `DECKTERM_OIDC_CLIENT_CERT_FILE` (the files of 8.3) |
| "Single tenant, Web, these two redirect URIs" | `DECKTERM_OIDC_REDIRECT_URI` |
| "Assignment required, people assigned, admin consent granted" | no setting; checked at the first sign-ins |
| Host name, TLS proxy, no query strings in its logs | `TRUSTED_ORIGINS`, `DECKTERM_OIDC_REDIRECT_URI`, the proxy (8.5) |

### 8.3 Make the key and certificate

DeckTerm proves itself to Entra with a certificate. Make the pair on the server,
as the service account, in a folder only that account can enter, and send only
the certificate to the Entra administrator:

```bash
install -d -m 0700 ~/.config/deckterm
cd ~/.config/deckterm
openssl req -x509 -newkey rsa:3072 -noenc -days 365 -subj "/CN=DeckTerm sign-in" \
  -keyout deckterm-oidc-key.pem -out deckterm-oidc-cert.pem
chmod 600 deckterm-oidc-key.pem
chmod 644 deckterm-oidc-cert.pem
head -n 1 deckterm-oidc-key.pem
```

The last line must say `BEGIN PRIVATE KEY` (the PKCS#8 form DeckTerm reads). If
it says `BEGIN RSA PRIVATE KEY`, convert the key once and use the new file:

```bash
openssl pkcs8 -topk8 -nocrypt -in deckterm-oidc-key.pem -out deckterm-oidc-key-pkcs8.pem
chmod 600 deckterm-oidc-key-pkcs8.pem
```

What DeckTerm checks when it starts, and refuses otherwise:

- both settings are absolute paths to regular files, not links;
- the key file is owned by the service account and not readable or writable by
  group or others (mode 600 or 400), holds exactly one unencrypted RSA key of at
  least 2048 bits, and the certificate belongs to it;
- the certificate file holds only the certificate (never the key).

DeckTerm reads the key once at start-up into memory and never writes it to a log,
an audit row, the settings API or the Setup doctor. The certificate is valid for
365 days. Before it expires, make a new pair the same way under new file names,
have the new certificate uploaded, point the two settings at the new files and
restart DeckTerm; signed-in people stay signed in, because the tenant and client
IDs did not change. Remove the old certificate in Entra afterwards.

### 8.4 The settings

Put these into the settings file (`~/apps/deckterm/shared/.env`, mode 0600),
written out as absolute paths (systemd does not expand `~` there). The values
below are examples:

```dotenv
HOST=127.0.0.1
DECKTERM_PUBLISH_MODE=nginx
TRUSTED_ORIGINS=https://deckterm.example.com
CF_ACCESS_REQUIRED=0
DECKTERM_OIDC_REQUIRED=1
DECKTERM_OIDC_TENANT_ID=00000000-0000-0000-0000-000000000000
DECKTERM_OIDC_CLIENT_ID=11111111-1111-1111-1111-111111111111
DECKTERM_OIDC_ISSUER=https://login.microsoftonline.com/00000000-0000-0000-0000-000000000000/v2.0
DECKTERM_OIDC_REDIRECT_URI=https://deckterm.example.com/auth/callback
DECKTERM_OIDC_CLIENT_KEY_FILE=<home>/.config/deckterm/deckterm-oidc-key.pem
DECKTERM_OIDC_CLIENT_CERT_FILE=<home>/.config/deckterm/deckterm-oidc-cert.pem
```

| Setting | What it is for | Example |
|---|---|---|
| `DECKTERM_OIDC_REQUIRED` | Switches company sign-in on. Only `1` counts; any other value except empty or `0` refuses to start. | `1` |
| `DECKTERM_OIDC_TENANT_ID` | Pins DeckTerm to the company's one directory. A GUID in lower case; `common`, `organizations` and `consumers` are refused. | `00000000-0000-0000-0000-000000000000` |
| `DECKTERM_OIDC_CLIENT_ID` | The app registration DeckTerm signs in as. A GUID in lower case. | `11111111-1111-1111-1111-111111111111` |
| `DECKTERM_OIDC_ISSUER` | Who must have signed the answer. Exactly `https://login.microsoftonline.com/<tenant ID>/v2.0`, nothing added. | `https://login.microsoftonline.com/00000000-0000-0000-0000-000000000000/v2.0` |
| `DECKTERM_OIDC_REDIRECT_URI` | Where Entra sends the browser back. Exactly the public origin plus `/auth/callback`; that origin must be in `TRUSTED_ORIGINS`; at most 256 characters. | `https://deckterm.example.com/auth/callback` |
| `DECKTERM_OIDC_CLIENT_KEY_FILE` | The private key of 8.3 (a path; the key itself never goes into a setting). | `<home>/.config/deckterm/deckterm-oidc-key.pem` |
| `DECKTERM_OIDC_CLIENT_CERT_FILE` | The certificate uploaded to the app registration. | `<home>/.config/deckterm/deckterm-oidc-cert.pem` |
| `DECKTERM_SESSION_IDLE_MINUTES` | Optional. Minutes without real use after which a sign-in ends (8.8). Default `120`, at least `5`. | `120` |
| `DECKTERM_SESSION_MAX_HOURS` | Optional. Hours after which every sign-in ends. Default `12`, from `1` to `168`. | `12` |
| `DECKTERM_OIDC_PROFILE` | Optional. The only profile in this version is `entra`, the default. | `entra` |
| `DECKTERM_SIGNIN_GATE_ADDRESSES` | Optional, only with a gate in front of nginx (8.5). The exact IP addresses of the gate's hosts, separated by commas, at most 16; no ranges, host names or ports. A malformed value refuses to start; outside publish mode `nginx` it has no effect and the log shows a warning. | `192.0.2.10,192.0.2.11` |
| `TRUSTED_ORIGINS` | Required: the exact public origin people open. | `https://deckterm.example.com` |

With `DECKTERM_OIDC_REQUIRED=1` DeckTerm also refuses to start together with
`CF_ACCESS_REQUIRED=1`, `DECKTERM_PUBLISH_MODE=cloudflare-tunnel`,
`DECKTERM_LEGACY_NO_BOOTSTRAP=1`, `DECKTERM_BOOTSTRAP_ADMIN_EMAIL` (the first
owner comes only from the setup token), or a client secret
(`DECKTERM_OIDC_CLIENT_SECRET`, `DECKTERM_OIDC_CLIENT_SECRET_FILE`). It lists
every problem at once, by setting name, in the service log
(`journalctl --user -u deckterm.service`). In any publish mode other than
`nginx` it starts but warns there, because it then counts sign-in attempts
against the address that connects to it, which behind a proxy is the proxy, so
everyone would share one allowance of 20 a minute.

The Setup doctor checks the same rules with the same words. Choose the profile
"nginx reverse proxy + company sign-in (Entra ID)" in More → Setup, or ask the
JSON endpoint with `?profile=nginx-oidc`. It names every missing or malformed
setting and never shows a value of a key, certificate, secret or token. With
company sign-in switched on, a problem is a failed line (DeckTerm would not
start); with the profile only chosen, it is a warning. The doctor's generated
nginx block for this profile already contains the lines of 8.5. The command-line
doctor (`bash scripts/doctor.sh`) does not check these settings yet; read the
service log or the Setup doctor for them.

### 8.5 The reverse proxy

Use the nginx example of 8.0 with three additions for company sign-in:

```nginx
    # Entra's one-time code and state arrive in the query string of this one
    # address: keep it out of the access log.
    location = /auth/callback {
        access_log off;
        proxy_pass http://127.0.0.1:4173;
        proxy_http_version 1.1;
        proxy_set_header Host $host;
        proxy_set_header X-Forwarded-For $proxy_add_x_forwarded_for;
        proxy_set_header X-Forwarded-Proto $scheme;
    }

    location / {
        proxy_pass http://127.0.0.1:4173;
        proxy_http_version 1.1;
        proxy_set_header Host $host;
        proxy_set_header X-Forwarded-For $proxy_add_x_forwarded_for;
        proxy_set_header X-Forwarded-Proto $scheme;
        proxy_set_header Upgrade $http_upgrade;
        proxy_set_header Connection $connection_upgrade;
        proxy_read_timeout 86400;
        proxy_send_timeout 86400;
        proxy_buffering off;
    }
```

(Use DeckTerm's own port in `proxy_pass`; `$connection_upgrade` comes from the
`map` block in `deploy/nginx/deckterm.conf.example`.)

- **Do not log query strings on `/auth/callback`.** The code in it is used once
  and is useless without the server's own secrets, but it should not sit in log
  files. nginx's standard access-log format writes the whole request line, query
  included, so this location turns the access log off. nginx's error log also
  names the request line when it logs an error for a request (for example while
  DeckTerm is down): keep that file readable by administrators only. DeckTerm
  itself never logs the callback.
- **Headers that must pass:** `Cookie` and `Set-Cookie` (nginx passes them
  unchanged), `Origin` (DeckTerm compares it with `TRUSTED_ORIGINS`; do not
  rewrite it), DeckTerm's own `X-DeckTerm-Request` and `X-DeckTerm-Active`
  request headers (passed unchanged), and `X-Forwarded-For` as above: in
  `nginx` mode DeckTerm counts sign-in attempts per address (an IPv6 address by
  its /64 network) using the last entry of that header, the one nginx appends.
  Without it, every colleague shares one allowance of 20 sign-ins a minute. With
  a second proxy in front of nginx (a
  "gate", such as the connectors of the Microsoft Entra application proxy), that
  last entry is the gate host's address, and everyone behind the gate would
  again share one allowance. Put the gate hosts' addresses in
  `DECKTERM_SIGNIN_GATE_ADDRESSES` (8.4): when the last entry is one of them,
  DeckTerm counts against the entry just before it, the person's address that
  the gate added. It never reads further left, because a browser can write
  anything there. List only hosts you run: DeckTerm trusts a listed host to add
  the real address. People who share one outside address (an office network
  behind one NAT address) still share one allowance; a browser that brings the
  session cookie of someone who signed in there before has that person's extra
  allowance of 20 a minute besides (design 5.1).
- **WebSocket upgrade:** `Upgrade` and `Connection` as above, HTTP/1.1, no
  buffering and long timeouts, as 8.0 says. Terminals use the same session
  cookie over the WebSocket.

**Behind a gate, check the count once.** With `DECKTERM_SIGNIN_GATE_ADDRESSES`
set and DeckTerm restarted, one person starts sign-in 21 times within a minute:
open `https://<public address>/auth/login` in a private window (a browser that
holds a DeckTerm session cookie has 20 more), stop at Microsoft's
sign-in page and open the address again. The 21st time DeckTerm shows "Too many
sign-in attempts". In that same minute a colleague on another network (for
example on mobile data) signs in normally. If the colleague also gets "Too many
sign-in attempts", the addresses in the setting are not the ones nginx sees:
compare them with the addresses in nginx's access log.

**Behind a gate, sign in once with a long address.** A sign-in in progress
travels in a cookie of up to about 3.3 KB, and a gate that limits the size of
request headers below that breaks sign-ins that return to a long address. Print
a sign-in address that returns to a page address of about 2,000 characters:

```bash
printf 'https://%s/auth/login?return_to=/?check=%s\n' '<public address>' "$(head -c 2000 /dev/zero | tr '\0' a)"
```

Open it in a browser and sign in. You land on DeckTerm (the address ends in
`check=aaa...`). If you get `state_invalid` instead, the gate dropped or cut the
cookie: raise its request header limit.

### 8.6 Switch it on and make the first owner

With the installer (8.0) DeckTerm is already running, and the command it printed
shows the setup token (1.6); go on with step 3. By hand (8.0a):

1. Restart DeckTerm (`systemctl --user restart deckterm.service`). If it does not
   come up, the log lists what to fix (8.4).
2. Read the setup token. While DeckTerm has no owner it writes a one-time token
   into `<state folder>/bootstrap-token`, and the log says where and until when
   it is valid (one hour by default):

   ```bash
   journalctl --user -u deckterm.service | grep '\[setup\]'
   cat <state folder>/bootstrap-token
   ```

3. Open `https://deckterm.example.com`. DeckTerm sends you to Microsoft; sign in
   with your company account. Back in DeckTerm the page says "Finish setting up
   DeckTerm". Paste the token into "Setup token" and choose "Become the owner".
   You are the owner, and DeckTerm opens.

The first person who signs in and pastes the token becomes the owner. Anyone else
who signed in meanwhile sees the same form; their waiting sign-in ends when the
owner is made, and they sign in again later as an ordinary person (8.7).

When the token stops working:

- **Expired** ("The setup token has expired or is missing"): run, as the service
  account in DeckTerm's release folder with the service's `DECKTERM_STATE_DIR`,

  ```bash
  bun scripts/setup-token.ts
  ```

  It writes a new token file and prints its path and expiry; the old token stops
  working.
- **Used up without making an owner.** DeckTerm deletes the token file once the
  token matched, before it writes the owner. If your sign-in ended in the moment
  between the two (an idle or absolute expiry, or a sign-out in another tab), no
  owner is made and the token is gone. The page then says "The setup token was
  used up, but your sign-in ended before you became the owner" and offers "Sign
  in again". Make a new token by restarting DeckTerm
  (`systemctl --user restart deckterm.service`): with no owner it writes a new
  token when it starts. While DeckTerm runs and has no token file,
  `bun scripts/setup-token.ts` refuses and says so; with the service stopped it
  also works.

### 8.7 Add a colleague

1. The colleague opens DeckTerm and signs in with Entra. Because DeckTerm does
   not know them yet, they see "You do not have a DeckTerm account yet" with their
   name, their **object ID** and a **Copy** button. DeckTerm stores nothing about
   them. They send you the object ID (it is also in the Entra admin center, on the
   person's page).
2. You (the owner, or an admin for the member role) open **Settings → Users**,
   fill in **Add a person**: Object ID (required), e-mail and display name
   (shown only, never used to recognise the person), and the role (`member`;
   only the owner can add an `admin`). Choose **Add person**.
3. The colleague signs in again and is in.

DeckTerm refuses step 2 with "This server keeps everyone under one Unix account,
so it does not add more people" (`team_requires_isolation`) while per-user
isolation is off and no trusted team is declared. Per-user isolation
(`DECKTERM_OS_ISOLATION=1`, see `docs/security-model.md` section 4) is the
recommended answer for a company server. `DECKTERM_TRUSTED_TEAM=1` is the
exception for people who all trust each other with the service account; the
Setup doctor then shows: "Trusted team declared: every member's shell runs as the
service account, can read the sign-in credential and can rewrite the user
database."

What a newly added person can do at once:

- A **member** can sign in and see DeckTerm, but cannot open a terminal or a
  folder yet: a member works only in the folders someone gives them. In
  Settings → Users, in the person's row, choose the folder under **Folders** and
  press **Give folder**: it gives the right to use the folder and to open
  terminals in it. **Take away** removes both. The "Add a person" form can give
  the first folder in the same step.
- An **admin** can open terminals and folders in every registered folder at
  once, and can add members.
- **With per-user isolation on**, every person, the owner included, also needs
  their own Unix account (uid 1000 or above, in the group
  `deckterm-users`) linked to them before a terminal or folder opens; until then
  DeckTerm refuses rather than use the service account. The owner links it in
  Settings → Users, in the person's row: enter the account name under **Unix
  account** and press **Link** (the "Add a person" form can do it in the same
  step). A refusal says which rule the account does not meet. A new link also
  gives the right to use the person's own home folder when that folder passes
  DeckTerm's checks; to let them open terminals there, give it under Folders.
  Under isolation the account's Unix permissions, not these folders, are the
  wall between people: read "Before the first colleague" in section 7 first.

### 8.8 Sessions and signing out

- A sign-in ends after **`DECKTERM_SESSION_IDLE_MINUTES`** without real use
  (default 120 minutes) and in any case **`DECKTERM_SESSION_MAX_HOURS`** after it
  started (default 12 hours).
- **What counts as use:** typing (or pasting) into a terminal, and DeckTerm's own
  requests made within 60 seconds of a real key press, click or touch on the
  page. Resizing, the page's own background checks and terminal output do not
  count, so a page left open that only shows an agent working ends its sign-in
  after the idle time.
- **When a sign-in ends**, the page shows "Your sign-in has ended" with one action,
  "Sign in again". Terminal connections close, but the terminals and the programs
  in them keep running on the server; after signing in again they are there,
  output caught up. While the browser's Microsoft sign-in is still valid, signing
  in again usually needs no password.
- **Sign out**: More → Sign out (or "Sign Out" in the command palette). DeckTerm
  ends the session on the server, closes its terminal connections, sends the
  browser through Microsoft's sign-out and shows "You are signed out". Terminals
  keep running.

### 8.9 Offboarding: disable in DeckTerm first

When someone leaves or must lose access:

1. **Disable them in DeckTerm**: Settings → Users → **Disable** on their row (the
   owner disables admins; an admin can disable members). In the same moment
   DeckTerm ends all their sign-ins, **stops their terminals** (the programs in
   them end) and closes their connections; in the tests this takes well under a
   second. A disabled person who signs in at Microsoft gets "Your DeckTerm
   account is turned off". With Cloudflare Access or the tunnel sign-in, a page
   that is still open says the same and stops asking the server; it works again
   after a reload once the account is enabled. When DeckTerm cannot prove that
   everything they ran has stopped, a warning in their row says so and what comes
   next, and **Disable again** repeats the stop; suspending a Unix account link
   warns in the same way. The answer of the request itself says it in the field `revocation`
   (`docs/security-model.md`, section 9.3).
2. **Then remove them in Entra** (unassign them from the app, or block the
   account), as the company's process requires.

The order matters: DeckTerm does not ask Entra again during a sign-in, so a
change made only in Entra takes effect at the latest when that person's DeckTerm
sign-in ends (up to the 12-hour limit). The owner cannot be disabled. Turning a
person on again (Enable) counts as adding a person, so it needs per-user
isolation or a trusted team, like 8.7.

### 8.10 Switching sign-in off or back, and getting in again

To go back to the previous sign-in method (or to switch from it to company
sign-in), as the service account:

```bash
systemctl --user stop deckterm.service
cd ~/apps/deckterm/current
DECKTERM_STATE_DIR=<state folder> bun scripts/auth-sessions-revoke.ts --all
```

The tool ends every company sign-in session and deletes every sign-in in
progress, writes one audit row with the counts, and prints them. It takes the
state folder's lock, so it refuses while DeckTerm runs. Then change the settings
(for example remove `DECKTERM_OIDC_REQUIRED` and set the Cloudflare Access
settings again, or the reverse) and start DeckTerm:

```bash
systemctl --user start deckterm.service
```

Without the revoke step, the sign-ins from before would come back to life when
company sign-in is switched on again with the same tenant and app; as a safety
net, every start without company sign-in ends them too. A configuration with no
sign-in method at all refuses to start, so switching company sign-in off can
never leave DeckTerm open.

People are known to DeckTerm by how they sign in. Someone added under company
sign-in has only their Entra identity, and someone added under Cloudflare Access
only their Cloudflare identity. A server whose owner was made under company
sign-in therefore has no owner DeckTerm recognises under another method; going
back is meant for a server that used that method before.

If you locked yourself out:

- **DeckTerm does not start** after a change: the service log names every
  setting that is wrong (8.4). Fix it, or put the previous settings back, and
  start again.
- **Nobody can sign in** although DeckTerm runs: the sign-in page shows a reason
  code; 8.12 says what to do. An expired or replaced certificate is the most
  common cause (8.3).
- **The owner is disabled, no owner exists, or the owner's own Entra account can
  no longer sign in** (the person left, or the account was removed or moved to
  another directory): give the owner role to someone else from the server. No
  web page or API can make or change an owner. As the service account, in
  DeckTerm's release folder:

  ```bash
  systemctl --user stop deckterm.service
  cd ~/apps/deckterm/current
  bun --env-file=$HOME/apps/deckterm/shared/.env scripts/owner-transfer.ts --list
  bun --env-file=$HOME/apps/deckterm/shared/.env scripts/owner-transfer.ts --to <user id>
  bun --env-file=$HOME/apps/deckterm/shared/.env scripts/owner-transfer.ts --to <user id> --yes
  systemctl --user start deckterm.service
  ```

  `--list` shows everyone with their id, role and object ID. Without `--yes` the
  command only prints what it would change. With `--yes` the chosen person
  becomes the owner (and is enabled if they were disabled), the previous owner
  becomes an admin, every sign-in ends, and one audit row records it. If the
  person who should be the owner was never added, use
  `--to-object-id <their object ID>` instead of `--to` (optionally with
  `--email` and `--name`): it adds them as "Add a person" would (8.7) and makes
  them the owner; like 8.7 it needs per-user isolation or a trusted team. Then
  the new owner signs in, and disables the previous owner in Settings, Users if
  they left. Details and the last-resort database step:
  `docs/upgrade-and-backup-runbook.md`, section 6.

### 8.11 A rehearsal without Entra: the development issuer

`scripts/oidc-dev-issuer.ts` is a small stand-in for Entra, for trying the whole
flow (first owner, "not invited" page, adding a colleague, sign-out, 8.10) on a
private development copy on one machine. **It signs in anybody as anybody**: its
page lets whoever opens it choose one of three made-up test people. It is never
for a real server, and both sides make sure of that:

- the issuer refuses to start unless `DECKTERM_RUNTIME_ENV` is `development`
  or `test` in its own environment, and it listens only on `127.0.0.1`;
- DeckTerm accepts a plain-http issuer only when `DECKTERM_OIDC_DEV_ALLOW_HTTP=1`
  is set **and** DeckTerm itself runs as development, CI or test
  (`DECKTERM_RUNTIME_ENV=development`, `CI=true` or `NODE_ENV=test`) **and**
  the address is a loopback one. Outside development the flag is ignored with a
  warning and plain http stays refused; an https issuer must be exactly
  `https://login.microsoftonline.com/<tenant ID>/v2.0`.

Start it from a DeckTerm checkout with a new, empty folder for its test key:

```bash
DECKTERM_RUNTIME_ENV=development bun scripts/oidc-dev-issuer.ts \
  --port 4298 --dir "$(mktemp -d)/issuer-key" --deckterm http://localhost:4297
```

It prints the settings a development DeckTerm needs (paths and IDs only). Start a
private development DeckTerm on port 4297 with those settings, its own new state
folder, and `DECKTERM_TRUSTED_TEAM=1` so that a colleague can be added. DeckTerm
must run at `http://localhost:4297` while the issuer runs at
`http://127.0.0.1:4298`: two different host names, because cookies are shared
between the ports of one host name. Never point the shared development service
or a real server at it.

### 8.12 When sign-in fails

A refused sign-in ends on DeckTerm's sign-in page, which says in one sentence
what happened; the reason code is in the page's address (`?reason=...`). DeckTerm
writes no log line for a refused sign-in (so that Entra's code never reaches a
log); it keeps an audit row with the reason only.

| Reason code | What the person sees | What the administrator does |
|---|---|---|
| `user_disabled` | "Your DeckTerm account is turned off" | Intended after offboarding. Otherwise Settings → Users → Enable (needs isolation or a trusted team). |
| `rate_limited` | "Too many sign-in attempts" | Wait one minute. If it happens to many people at once, nginx probably does not send `X-Forwarded-For`, or DeckTerm sits behind a gate whose host addresses are not all in `DECKTERM_SIGNIN_GATE_ADDRESSES` (8.5). People who share one outside address (an office behind one NAT address) share one allowance; a browser that still holds the DeckTerm session cookie of someone who signed in before has that person's 20 more. |
| `state_invalid` | The sign-in was used already, or started in another browser or tab | Sign in again from the same browser. If it always happens: the person must open the same host name as in `DECKTERM_OIDC_REDIRECT_URI`, over HTTPS, and the proxy must pass cookies. |
| `transaction_expired` | The sign-in took longer than ten minutes | Sign in again. |
| `server_restarted` | "DeckTerm restarted while you were signing in" | Sign in again. A sign-in in progress lives in a cookie that only the running DeckTerm can open, so every restart (an update, a crash, a configuration change) ends the sign-ins that were in progress at that moment. If it happens without a restart, check that only one DeckTerm answers the public address. |
| `config_changed` | The sign-in settings changed meanwhile | Sign in again (the tenant, client ID or issuer changed and DeckTerm restarted). |
| `bootstrap_complete` | DeckTerm got its owner meanwhile | Sign in again. |
| `identity_changed`, `user_missing` | The account changed meanwhile | Sign in again. |
| `authorization_denied` | The company sign-in did not finish | Entra answered with an error: the person cancelled, is not assigned to the app (8.2 step 5), or admin consent is missing (step 4). Entra may show its own error page instead. |
| `tenant_mismatch`, `issuer_mismatch` | The account belongs to another organisation | The person must use their company account. If everyone gets it, check `DECKTERM_OIDC_TENANT_ID` and `DECKTERM_OIDC_ISSUER`. |
| `issuer_unreachable`, `issuer_timeout`, `discovery_failed`, `response_too_large` | DeckTerm could not reach the company sign-in service | Check outbound HTTPS from the server to `login.microsoftonline.com` (DNS, firewall, proxy). After a failed read of the service's metadata DeckTerm asks again only after ten seconds, so this answer can outlast the repair by that long. |
| `token_expired`, `token_not_yet_valid` | The answer did not fit the server's time | Fix the server's clock (`timedatectl`); DeckTerm allows 30 seconds of difference. |
| `token_request_failed` | General sentence | Entra refused DeckTerm's own request. Most often the certificate: not uploaded, expired, or not the one in `DECKTERM_OIDC_CLIENT_CERT_FILE` (8.3, `openssl x509 -in <certificate file> -noout -dates`); or the client ID, or a redirect URI that is not registered exactly. |
| `audience_invalid`, `azp_invalid` | General sentence | The answer was not issued for DeckTerm: check `DECKTERM_OIDC_CLIENT_ID` against the Application (client) ID. |
| `subject_invalid` | General sentence | The answer had no usable object ID: check that `profile` is among the granted permissions (8.2 step 4). |
| `callback_invalid` | General sentence | The answer did not come back to DeckTerm's address: check that Entra's redirect URI is exactly `DECKTERM_OIDC_REDIRECT_URI`. |
| `token_invalid`, `signature_invalid`, `nonce_mismatch` | General sentence | The answer failed a check. Ask the person to sign in again; if it repeats, check that the issuer is Entra's address and report it. |
| `issuer_insecure` | General sentence | The issuer is plain http, allowed only for the development issuer (8.11). |
| `transaction_invalid`, `identity_invalid`, `internal_error` | General sentence | Read the service log and report it. |

Two other answers are full pages, not codes: "You do not have a DeckTerm account
yet" (add the person, 8.7) and "Too many sign-in attempts" (the 21st start of a
sign-in from one address, or one IPv6 /64 network, within a minute; from a
browser that brings the session cookie of someone who signed in before, after
that person's 20 more). A sign-in
in progress is kept in an encrypted cookie in the person's own browser, not on
the server, so other
people's sign-ins never end it; starting a sign-in writes nothing to the
database. Audit rows named `auth.signin.evicted` come only from earlier
releases.

## 9. Care for the host

### 9.1 Firewall

DeckTerm listens only on `127.0.0.1`, so no DeckTerm port needs to be open. A
firewall that allows only SSH (and 443 when a reverse proxy runs on the server):

```bash
sudo ufw allow OpenSSH
sudo ufw allow 443/tcp
sudo ufw enable
```

Never open DeckTerm's own port to the public. For a network that lets the
server reach only listed hosts, 9.5 names every connection DeckTerm needs.

### 9.2 Unattended upgrades, needrestart and reboots

Sessions live inside the tmux server, and the tmux server lives inside the
service unit. Three host mechanisms can end them without anyone touching
DeckTerm; check all three once after installing:

```bash
# 1. needrestart mode — 'a' (automatic) restarts services after library
#    upgrades, which would restart deckterm.service and end every session.
grep -r 'nrconf{restart}' /etc/needrestart/ || echo "default (list-only)"

# 2. Automatic reboots after kernel updates end every session regardless of
#    unit layout — nothing in DeckTerm can survive a reboot.
grep -E 'Automatic-Reboot' /etc/apt/apt.conf.d/50unattended-upgrades
last -x reboot | head -3

# 3. The unit itself: without KillMode=process every restart kills tmux.
systemctl --user show -p KillMode --value deckterm.service   # expect: process
```

The root step already writes the needrestart exemption, the same text as
`deploy/needrestart/deckterm.conf`. On a server set up without it:

```bash
sudo install -m 0644 deploy/needrestart/deckterm.conf /etc/needrestart/conf.d/deckterm.conf
```

DeckTerm checks the first and third item itself: the Setup doctor (More → Setup →
Run Doctor) reports `KillMode`, the needrestart mode and whether the service
account's home is inside `ALLOWED_FILE_ROOTS`, and the service logs a
`[lifecycle]` warning at start-up when sessions would not survive a restart.

### 9.3 Supported tmux versions

DeckTerm keeps every terminal inside tmux (`TMUX_BACKEND=1`, which the installer
sets) and needs **tmux 3.4 or newer**. Ubuntu 24.04 ships 3.4, which is enough.
Ubuntu 22.04 ships 3.2a: DeckTerm then refuses to start and says which tmux it
found and the minimum. Start-up, the command-line doctor and the Setup panel all
ask the first `tmux` on the service's `PATH`, the same one the server runs.

**One version per instance.** A tmux client of one version cannot reliably talk
to a tmux server of another: a 3.4 client fails against a 3.8 server, and a 3.8
client cannot attach to a 3.4 server. When a tmux server is already running on
DeckTerm's socket with another version than the first `tmux` on the service's
`PATH`, the doctor and the Setup panel show one warning naming both versions, and
start-up writes the same warning to the log (it still starts). To fix it, stop
that tmux server before switching versions (its sessions end), or put the
matching tmux first on the service's `PATH`.

**Optional: a newer tmux without root.** `scripts/build-tmux.sh` builds the
pinned tmux release (3.8) into `~/opt/tmux-3.8` as the service account, on
Debian and Ubuntu. It checks the release archive's SHA-256 against the value
pinned in the script before unpacking, lists missing build tools with their
package names instead of installing them, and prints the systemd drop-in that
puts the new tmux first on the service's `PATH`; it writes no drop-in and
restarts nothing.

```bash
bash scripts/build-tmux.sh            # or --prefix <absolute folder>
```

### 9.4 More about the unit

`deploy/README.md` explains the unit's settings, the optional hardening drop-in
(`NoNewPrivileges=true`, only for a server without per-user isolation where
nobody needs `sudo` in a terminal) and the optional unit that runs the tmux
server on its own.

### 9.5 A server that may reach only listed hosts, or none

Some servers sit in a network that lets them open connections only to hosts on
a list, or to none. This section names every connection DeckTerm needs, so that
the list can go to whoever keeps the firewall. DeckTerm itself needs little;
most rows are about installing.

**Connections into the server**

| From | To | For |
|---|---|---|
| What stands in front of DeckTerm: people's browsers on the office or VPN network, or the hosts of a gate, such as the connectors of the Microsoft Entra application proxy (`docs/plans/2026-12-12-company-server-exposure-design.md`); list the gate hosts' addresses in `DECKTERM_SIGNIN_GATE_ADDRESSES` too, so that sign-in attempts are counted per person (8.5) | Port 443 of the TLS reverse proxy on the server (8.5) | The page and its live terminal connections (WebSockets) |
| Administrators | SSH | Installing, upgrading, the root step |

DeckTerm's own port listens on `127.0.0.1` and is never opened (9.1). A
Cloudflare Tunnel (1.5) needs no connection into the server: the tunnel program
on the server connects out to Cloudflare, and Cloudflare's documentation lists
what that program must reach.

**Connections out of the server while DeckTerm runs**

| Used by | Host | Port | Without it |
|---|---|---|---|
| Company sign-in (section 8) | `login.microsoftonline.com` | 443 | Nobody can sign in (8.12, `issuer_unreachable`). DeckTerm reads the sign-in service's description there, exchanges the sign-in code and downloads the signing keys, and it refuses a description that names an address on another host, so this one host is enough. |
| Cloudflare Access (1.5) | `<team name>.cloudflareaccess.com` | 443 | DeckTerm cannot check the Access token that comes with each request. |
| Notifications on a phone or computer (optional: they need the push keys of `docs/operations-guide.md`) | The push service of each person's browser: `fcm.googleapis.com` or `jmt17.google.com` (Chrome and the browsers built on it), `updates.push.services.mozilla.com` (Firefox), a name below `push.apple.com` (Safari) or below `notify.windows.com` (Edge). DeckTerm sends to no other host unless you list it in `DECKTERM_PUSH_EXTRA_HOSTS` (`docs/configuration.md`) | 443 | Notifications do not arrive. Nothing else changes. |
| The Git panel's Fetch, Pull and Push, when a person uses them or sets an auto-fetch interval (off by default). Not with per-user isolation, which refuses the three (`docs/security-model.md`, section 9.5): there people use git in the terminal | The host of the repository's remote | As the remote's address says (443 or 22) | That action ends with "Git fetch failed" (or pull, push), after 30 seconds at the latest. Nothing else changes. |

Besides these, DeckTerm opens no connection of its own: it has no update check
and reports no usage, and its page loads nothing from another host (the page's
content security policy allows only its own address). Bun, the runtime, is a
separate program. Its documentation says that it can upload a report to
`bun.report` when it crashes, by default on macOS and Windows only, and that
the environment variable `DO_NOT_TRACK=1` turns this off; for the service that
is a line `Environment=DO_NOT_TRACK=1` in a drop-in of its unit (9.4).

For company sign-in each person's browser must reach
`login.microsoftonline.com` as well. What people run in their terminals, and
what a task starts for them (git, package managers, AI agents), reaches
whatever those programs reach; that list is theirs to make, not DeckTerm's.

**Connections to install or upgrade**

| What | With internet access | Without |
|---|---|---|
| The release archive and `SHA256SUMS` (1.2, section 4, the root-owned copy of section 7) | `github.com`, which sends the download on to `release-assets.githubusercontent.com` (seen in December 2026; GitHub chooses that host) | Download both files on another machine, copy them to the server over SSH and check them there with `sha256sum -c SHA256SUMS`. An upgrade takes them with `--archive` and `--sums` (section 4). |
| The packages DeckTerm is built on | Nothing: the archive of a published release carries them, and neither the installer nor an upgrade fetches a package | The same |
| Bun (1.1) | `bun.com` for the install script, then `github.com` and `release-assets.githubusercontent.com` for Bun itself | Copy Bun's own release file in, as shown below |
| `tmux`, `curl` and `rsync` (the root step), `unzip`, the reverse proxy | The distribution's package source | The network's own mirror of it, or the packages copied in |
| The provenance check (`gh attestation verify`, `--require-attestation`) | GitHub, through a signed-in `gh` | Run `gh attestation verify` (1.2) on the machine that downloaded the archive, then copy the archive in. On a server whose `gh` is missing or not signed in, `upgrade.sh` says "Not checked", and with `--require-attestation` it refuses. |

**Bun without internet access.** A Bun release is one program in a zip file,
and Bun's install script does no more than download that file and unpack it. On
a machine with internet access, download the file for the server's processor
and the checksum list of the same release (replace `1.4.5` with the version in
the release's `.bun-version`):

```bash
curl -fLO https://github.com/oven-sh/bun/releases/download/bun-v1.4.5/bun-linux-x64.zip
curl -fLO https://github.com/oven-sh/bun/releases/download/bun-v1.4.5/SHASUMS256.txt
```

`bun-linux-x64.zip` is for a 64-bit Intel or AMD processor with AVX2
(`grep -c avx2 /proc/cpuinfo` prints a number above 0). The install script
takes `bun-linux-x64-baseline.zip` for one without it and
`bun-linux-aarch64.zip` for a 64-bit ARM processor; use that name in every line
then. Copy both files into the service account's home folder on the server and
run, as the service account:

```bash
cd ~
grep ' bun-linux-x64.zip$' SHASUMS256.txt | sha256sum -c -
mkdir -p ~/.bun/bin
unzip -o -q bun-linux-x64.zip -d ~/.bun/bin
mv ~/.bun/bin/bun-linux-x64/bun ~/.bun/bin/bun
rmdir ~/.bun/bin/bun-linux-x64
~/.bun/bin/bun --version
```

The check must print `bun-linux-x64.zip: OK`, and the last line the version of
`.bun-version`. The install script would also add lines to the shell's
start-up file that put `~/.bun/bin` on the `PATH`. The service does not need
them, because its unit names `~/.bun/bin/bun` in full; where a command of this
guide starts with plain `bun`, write `~/.bun/bin/bun` instead.

## 10. What the installer refuses, in detail

It lists every refusal it finds in one run, before anything is written:
running as root; a placeholder value
(such as `your-team-name` or an `example.com` address); an
unknown publish mode, and the modes `nginx` (except with company sign-in, 8.0),
`local` and `direct`, which sign nobody in on their own; with company sign-in,
everything 8.0 lists; a value with `$`, a backtick, a quote, a backslash, a line
break or " #" (systemd and Bun read such values differently, and no setting needs
them); a port in use; a state folder that is not new or empty, or that lies
inside or around `~/apps/deckterm`; and anything left from an earlier install (a
settings file, a `current` or `previous` link, release folders, schema contracts
or a unit), with the advice to use `--adopt` or `--uninstall`. One thing waits
its turn: while the release you install from is not safe (see below), it does
not print the root step (1.3), because that step copies a script out of the
release and runs it as root. Fix the release first; the next run prints the root
step if the machine still needs it.

It also refuses folders that another account on the server could change.
`~/.config`, `~/.config/systemd` and `~/.config/systemd/user` may be writable by
their group only when that group is the account's own private group: its primary
group, with no other member in `/etc/group` and no other account in `/etc/passwd`
that has it as its primary group. The installer reads those two local files, not
a directory service such as LDAP, so a group it does not find there counts as not
private. Otherwise it names the folder and refuses (the fix:
`chmod g-w <folder>`). Every folder above the state folder,
`~/apps/deckterm/releases` and `~/apps/deckterm/shared`, up to `/`, must be owned
by root or the service account and not writable by group or others (the
account's private group is fine); a shared temporary folder such as `/tmp` is
not, so a state folder under it is refused, and so is a release unpacked under
it. Unpack the release, and keep the state folder, in a folder that only the
service account can write, such as its home folder. Never change the permissions
of `/tmp` itself: every account on the machine needs to write there. The
installer suggests `chmod` only for a folder that belongs to the service
account; for any other folder it says what to move instead. It checks these
folders again right
before `--uninstall` removes anything and before a failed run removes what it
created. A link on the way is followed one step at a time, and every folder it
passes through is checked too; more than 40 links in a row are refused. It does
not read access control lists (ACLs), so a folder that an ACL opens to another
account is not detected: keep ACLs off these folders. A session that is already
running keeps the groups it started with: after you remove somebody from the
service account's group, end that person's sessions before you install or
uninstall.

The release you install from is checked the same way. `scripts/install-root.sh`
and the unit files in `deploy/systemd/` must be plain files (not links) owned by
root or the service account, not writable by others, and writable by their group
only when it is the account's private group; so must every folder on the way to
them. Before it installs a release, it also checks everything the release driver
copies, that is, the whole checkout except what the driver leaves out (`.git`,
`node_modules`, `.env` files and test output); a link must stay inside the
release. It names the first five problems and one command that fixes the usual
case, such as `chmod -R o-w <release>`. Not covered: the packages in
`node_modules`, which the release driver installs into a release made from a
checkout from the package registry (`bun install --frozen-lockfile
--ignore-scripts`, the versions pinned in `bun.lock`), and a change the service
account itself makes to the checkout between the check and the copy.

## 11. Register an install made by hand

`bash scripts/install.sh --adopt` registers an install that was set up without
the installer (section 8.0a, or an older hand-made one) in the same layout: it
needs the settings file `~/apps/deckterm/shared/.env` and a state folder in
which DeckTerm has already run, writes `install.json`, and writes nothing into
the state folder. From then on `upgrade.sh`, `rollback.sh` and `--uninstall`
treat it as the installer's own. `--uninstall` then removes that install's unit,
links and release folders, never its state folder, which must not lie inside
them.
