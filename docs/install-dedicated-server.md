# Install DeckTerm On A Dedicated Server

This guide describes a conservative production-style install where DeckTerm is
reachable only through Cloudflare Access, Cloudflare Tunnel, or a local reverse
proxy. Do not expose the Bun server directly to the public internet.

There are two ways to install. Section 1, one command, is the supported one.
Section 2 does the same by hand, for people who want to see or change each step.

## 1. Install with one command

DeckTerm runs as an ordinary account on the server, the **service account** (for
example an account named `deckterm` that runs nothing else), never as root.
The installer, `scripts/install.sh`, runs as that account. The few things that
need root are one short script an administrator runs once, the **root step**.

### What you need first

- A Linux server with systemd (Ubuntu 24.04 is what DeckTerm is tested on), the
  service account, and someone who can run one command as root. When the
  service account does not exist yet, that person makes it:

  ```bash
  sudo useradd --create-home --shell /bin/bash deckterm
  ```
- Bun, at exactly the version in the file `.bun-version`, installed as the
  service account in its home folder (`~/.bun`), because the service unit starts
  `~/.bun/bin/bun`. The documented command, for the version in `.bun-version`
  (1.3.5 at the time of writing), run as the service account:

  ```bash
  curl -fsSL https://bun.com/install | bash -s "bun-v1.3.5"
  ```

  The installer checks the version and prints this command when Bun is missing;
  it never downloads or runs anything itself. Bun's install script needs
  `unzip`; a minimal server may lack it (`sudo apt-get install -y unzip`).
- For Cloudflare Access (the default): the Zero Trust team name, and the Access
  application's audience tag (Zero Trust > Access controls > Applications > the
  application's "Application Audience (AUD) Tag"). The public address people
  will open, such as `https://deckterm.example.com`.

### Run it

As the service account, from a checkout (or an unpacked release). Log in as
that account itself, for example over SSH: the installer needs the account's
own systemd (`systemctl --user`), which a login starts. `su` and `sudo -u`
start none; there the account's systemd is reachable only once the root step
has turned lingering on (it starts a few seconds later) and with
`XDG_RUNTIME_DIR=/run/user/$(id -u)` set, which is how the CI test runs the
installer.

```bash
git clone https://github.com/ussi69-dotcom/deckterm.git
cd deckterm
bash scripts/install.sh --public-origin https://<public host name> \
  --cf-team <team name> --cf-aud <AUD tag>
```

First the installer looks at the machine and lists **every** problem it finds at
once, before it writes anything. On a new machine it usually stops at the root
step and prints it. Without `--isolation` the root script needs nothing else
from the release, so the printed step first copies that one file to a place only
root can write; read the copy, then run it:

```bash
sudo install -o root -g root -m 0700 /path/to/deckterm/scripts/install-root.sh /root/deckterm-install-root.sh
sudo less /root/deckterm-install-root.sh
sudo bash /root/deckterm-install-root.sh --user <service account>
```

This way the file root runs is the file you read: the service account can change
its own checkout, but not the copy in `/root`.

The root step (`scripts/install-root.sh`) does exactly this, and nothing else:

1. installs the distribution packages `tmux`, `curl` and `rsync` when one is
   missing;
2. `loginctl enable-linger <service account>`, so the service starts at boot and
   keeps running after logout;
3. writes `/etc/needrestart/conf.d/deckterm.conf`, so unattended upgrades never
   restart DeckTerm (see 4b); the text is inside the script, so nothing the
   service account can change is copied into a place root reads;
4. only with `--isolation`: runs `scripts/broker/install-broker.sh` for per-user
   isolation.

It is safe to run twice. After it, run `install.sh` again with the same options.
Or add `--sudo`: the installer then shows the two lines above and runs exactly
them with `sudo` (it copies the script to `/root`, then runs that copy, so root
never runs a file the service account can still change), and runs nothing else
as root. Use `--sudo` only where the service account is already trusted with
root (it must be allowed to run `sudo` anyway); for any other account, run the
lines yourself as above, after reading the copy.

With `--isolation` the root step installs programs that root will run, so it
must run from a copy of the release that only root can write: the script, the
`scripts/broker` folder and everything in it, and every folder above it must be
owned by root and not writable by group or others. Otherwise it refuses and
changes nothing. Fetch the release as root into a root-owned folder (for example
`/usr/local/src/deckterm`), check it there, and run that copy's
`scripts/install-root.sh` with the same arguments. `--sudo` cannot do this for
you, so the installer refuses `--sudo` when this root step is still needed.

When the machine is ready, the installer prints its steps and carries them out:

1. creates `~/apps/deckterm/shared` and the state folder (both mode 0700);
2. writes the settings file `~/apps/deckterm/shared/.env` (mode 0600) and checks
   it with DeckTerm's own start-up check;
3. copies the unit `deploy/systemd/deckterm.service` to
   `~/.config/systemd/user/`, reloads the account's systemd and enables the unit
   without starting it;
4. installs the first release with the release driver's `--first-install`
   (`deploy/README.md`, "First install on an empty server"): a trial start on a
   spare port, then the service;
5. records what it installed in `~/apps/deckterm/shared/install.json` (mode 0600):
   the version, the port, the trial port, the unit name, the publish mode, the
   tmux it found, the time, and each file it created (its path, size and
   SHA-256). Nothing else, and no secret;
6. prints the address to open and the command that shows the one-time setup
   token. Open the address, paste the token into the setup card, and you are the
   server's owner. The token itself is never printed by the installer.

If a step fails before the release is live, the installer removes what that run
created (and only that) and says what it removed. It keeps, and names, a file
that is no longer the one it created, and anything below a folder that another
account can change by then. Run it again after fixing the
problem. A run on a machine that is already installed says "Nothing to do" and
changes nothing.

### Options

| Option | What it does |
|---|---|
| `--public-origin https://host` | The address people open (required). |
| `--publish-mode cloudflare-access` | The default: DeckTerm checks Cloudflare Access's signed token itself; needs `--cf-team` and `--cf-aud`. |
| `--publish-mode cloudflare-tunnel --single-tenant` | DeckTerm trusts an e-mail header the tunnel adds. For one person only, so it needs `--single-tenant`, and it cannot be combined with `--isolation`. |
| `--port <port>` | The local port. Without it, the first free port from 4173. A port in use is refused. |
| `--state-dir <absolute folder>` | The state folder. Default `~/.deckterm`. It must be new or empty. |
| `--allowed-roots <folder,folder>` | Folders the Files and Git panels may use. Default: the home folder. |
| `--owner-email <address>` | Cloudflare Access only: that account finishes setup with one click, no token. |
| `--with-backup` | Installs the daily backup timer (`deploy/systemd/deckterm-backup.*`); with another state folder it adds a drop-in that names it. |
| `--isolation` | Per-user isolation: adds the launch broker to the root step. Turn it on with `DECKTERM_OS_ISOLATION=1` after the first owner exists; DeckTerm refuses isolation while nobody owns the server. |
| `--sudo` | Runs the two printed root-step lines with `sudo` (copy the root script to `/root`, then run the copy), after showing them. |

The installer always binds DeckTerm to `127.0.0.1` and never changes a firewall.
It refuses, among others: running as root; a placeholder value (such as
`your-team-name` or an `example.com` address); an unknown publish mode; a value
with `$`, a backtick, a quote, a backslash, a line break or " #" (systemd and
Bun read such values differently, and no setting needs them); a port, state
folder or unit that another install uses; and anything left from an earlier
install. To register an install that was set up by hand, use `--adopt`: it
records the install in `install.json` and writes nothing into its state folder.
From then on `--uninstall` treats it as the installer's own: `--adopt` followed by
`--uninstall` removes that install's unit, links and release folders (never its
state folder, which must not lie inside them).

It also refuses folders that another account on the server could change.
`~/.config`, `~/.config/systemd` and `~/.config/systemd/user` may be writable by
their group only when that group is the account's own private group: its primary
group, with no other member in `/etc/group` and no other account in `/etc/passwd`
that has it as its primary group. The installer reads those two local files, not
a directory service such as LDAP, so a group it does not find there counts as
not private. Otherwise it names the folder and refuses (the fix:
`chmod g-w <folder>`). Every folder above the state folder,
`~/apps/deckterm/releases` and `~/apps/deckterm/shared`, up to `/`, must be
owned by root or the service account and not writable by group or others (the
account's private group is fine); a shared temporary folder such as `/tmp` is
not, so a state folder under it is refused. It checks these folders again right
before `--uninstall` removes anything and before a failed run removes what it
created. A link on the way is followed one step at a time, and every folder it
passes through is checked too; more than 40 links in a row are refused. It does
not read access control lists (ACLs), so a folder that an ACL opens to another
account is not detected: keep ACLs off these folders. The group files are read
as they are now, but a session that is already running keeps the groups it
started with: after you remove somebody from the service account's group, end
that person's sessions before you install or uninstall.

The release you install from is checked the same way. `scripts/install-root.sh`
(which the root step copies and runs as root) and the unit files in
`deploy/systemd/` that the installer installs must be plain files (not links)
owned by root or the service account, not writable by others, and writable by
their group only when it is the account's private group; so must every folder on
the way to them. Otherwise the installer names the file or folder, says who can
write it and the command that fixes it (`chmod o-w`, `chmod g-w` or `chown`),
and refuses; it then prints no root step to run. With `--sudo` it checks the root script once more right before the copy.

Before it installs a release (every install, and `--adopt` when there is no
`current` link yet), it also checks everything the release driver copies, that
is, the whole checkout except what the driver leaves out (`.git`, `node_modules`,
`.env` files and test output). Every folder and file must be owned by root or
the service account and not writable by others (by its group only when that
group is the account's private one); a link must stay inside the release;
anything else is refused. The installer names the first five problems and gives
one command that fixes the usual case, such as `chmod -R o-w <release>`. Not
covered: the packages in `node_modules`, which the release driver installs into
the new release from the package registry (`bun install --frozen-lockfile
--ignore-scripts`, the versions pinned in `bun.lock`), and a change the service
account itself makes to the checkout between the check and the copy.

### Remove it

```bash
bash scripts/install.sh --uninstall
```

stops the service (and refuses when the account's systemd cannot be reached, when
the service is still running afterwards, or while a backup runs), then removes the
unit, the release folders and, when the installer installed them, the backup
timer files. With the backup timer, it checks that no backup runs, stops the
timer, then waits up to 60 seconds for a backup the timer started in between; if
one still runs, it refuses, removes nothing and leaves the timer stopped. A backup
file is removed only when `install.json` lists it as a file the installer created
and it is unchanged; a backup file added or changed later is kept and named, and
with an `install.json` from an older installer (without that list) no backup file
is removed. It refuses when the state folder, its database file `deckterm.db` or
the settings file lies inside the release folders it deletes (or is a link into
them), or when the real path of one of the three cannot be read. It keeps the state folder and the settings file, and records that in
`~/apps/deckterm/shared/uninstalled.json`. `--uninstall --purge` (right away, or
later from that record) deletes those too, but only after you type the state
folder's path back exactly, and only when that path has no link in it, is a
folder this account owns and is still the one the settings file names; it stops,
deleting nothing, when that folder cannot be checked (for example, when a folder
above it cannot be read). It removes
only an install the installer made or registered (`install.json`), and it refuses
a record it does not understand.

## 2. Install by hand

The same layout and the same files, step by step. The release driver's own
first-install mode is described in `deploy/README.md`.

### 2.1 Prerequisites

```bash
sudo apt-get update
sudo apt-get install -y git tmux curl rsync
```

Install Bun as the service account with the documented command in section 1.

Optional, depending on how you publish the service:

```bash
sudo apt-get install -y nginx
# or install cloudflared from Cloudflare's package repository
```

### 2.2 The settings file

Create `~/apps/deckterm/shared/.env` (mode 0600) from `.env.example`:

```bash
mkdir -p -m 0700 ~/apps/deckterm/shared
install -m 0600 .env.example ~/apps/deckterm/shared/.env
```

Edit it:

```dotenv
PORT=4173
HOST=127.0.0.1
DECKTERM_PUBLISH_MODE=cloudflare-access
DECKTERM_STATE_DIR=<home>/.deckterm
TMUX_BACKEND=1
ALLOWED_FILE_ROOTS=<home>
CF_ACCESS_REQUIRED=1
CF_ACCESS_TEAM_NAME=<team name>
CF_ACCESS_AUD=<AUD tag>
TRUSTED_ORIGINS=https://<public host name>
```

`<home>` stands for the service account's home folder, written out as an
absolute path: systemd does not expand `$HOME` or `~` in this file.
Use `HOST=127.0.0.1` when nginx or cloudflared is on the same server. Use
`HOST=0.0.0.0` only on a trusted private network.

`DECKTERM_PUBLISH_MODE` accepts `cloudflare-tunnel` (edge-only enforcement,
server-side JWT validation off — keep `CF_ACCESS_REQUIRED=0`),
`cloudflare-access` (DeckTerm also validates the Cloudflare Access JWT itself —
requires `CF_ACCESS_REQUIRED=1` plus `CF_ACCESS_TEAM_NAME`/`CF_ACCESS_AUD`, as
in the block above), or `nginx` for a local reverse proxy. (`cloudflare` is
accepted as a legacy alias for `cloudflare-access`, kept for backward
compatibility — prefer the explicit name in new installs.) The Setup doctor
uses that value to check the expected binary, auth, and bind-address
requirements.

### 2.3 Supported tmux versions

DeckTerm keeps every terminal inside tmux (`TMUX_BACKEND=1`) and needs **tmux
3.4 or newer**. Ubuntu 24.04 ships 3.4 (`apt-get install tmux`), which is
enough. Ubuntu 22.04 ships 3.2a: with `TMUX_BACKEND=1` DeckTerm refuses to
start on it and says which tmux it found and the minimum. Start-up, the
command-line doctor (`bash scripts/doctor.sh`) and the Setup panel all ask the
first `tmux` on the service's `PATH`, the same one the server runs.

**One version per instance.** A tmux client of one version cannot reliably talk
to a tmux server of another: a 3.4 client fails against a 3.8 server, and a 3.8
client cannot attach to a 3.4 server. DeckTerm attaches on every terminal open,
so when a tmux server is already running on DeckTerm's socket with another
version than the first `tmux` on the service's `PATH`, the doctor and the
Setup panel show one warning naming both versions, and start-up writes the same
warning to the log (it still starts: the sessions in that server keep
running). To fix it, stop that tmux server before switching versions (its
sessions end), or put the matching tmux first on the service's `PATH`.

**Optional: a newer tmux without root.** `scripts/build-tmux.sh` builds the
pinned tmux release (3.8) into `~/opt/tmux-3.8` as the service account. It
checks the release archive's SHA-256 against the value pinned in the script
before unpacking, lists missing build tools with their package names instead
of installing them, and prints the systemd drop-in that puts the new tmux
first on the service's `PATH`; it writes no drop-in and restarts nothing.

```bash
bash scripts/build-tmux.sh            # or --prefix <absolute folder>
```

## 3. Firewall

Recommended public firewall:

```bash
sudo ufw allow OpenSSH
sudo ufw allow 443/tcp
sudo ufw enable
```

Do not open `4174/tcp` publicly when using nginx or Cloudflare Tunnel.

## 4. Run as a user service

Copy the shipped unit unchanged; every path in it starts with `%h`, systemd's
placeholder for the account's home folder, so it needs no editing:

```bash
mkdir -p ~/.config/systemd/user
cp deploy/systemd/deckterm.service ~/.config/systemd/user/
systemctl --user daemon-reload
systemctl --user enable deckterm.service
sudo loginctl enable-linger <service account>
```

`KillMode=process` in the unit keeps the tmux server, and every shell in it,
alive across a restart of the service. Then put the first release in place and
start the service with the release driver's first-install mode
(`deploy/README.md`, "First install on an empty server").

## 4b. Unattended upgrades, needrestart and reboots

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

Install the shipped needrestart override so automatic mode never restarts the
unit (the deploy pipeline restarts it deliberately):

```bash
sudo install -m 0644 deploy/needrestart/deckterm.conf /etc/needrestart/conf.d/deckterm.conf
```

DeckTerm checks the first and third item itself: the Setup Doctor (More →
Setup → Check) reports `KillMode`, needrestart mode and whether the service
account's home is inside `ALLOWED_FILE_ROOTS`, and the service logs a
`[lifecycle]` warning at startup when sessions would not survive a restart.

## 5. Publish through Cloudflare Tunnel

Example config: `deploy/cloudflared/config.example.yml`.

Cloudflare Zero Trust setup:

1. Create a self-hosted Access application for `https://deckterm.example.com`.
2. Add your email/domain/group policy.
3. Copy the application audience tag into `CF_ACCESS_AUD`.
4. Route the tunnel hostname to `http://127.0.0.1:4174`.

Only Cloudflare should reach the local service. The browser still talks HTTP and
WebSocket through the same hostname.

## 6. Publish through nginx

Example config: `deploy/nginx/deckterm.conf.example`.

Important proxy settings:

- preserve `Upgrade` and `Connection` headers for WebSockets
- disable proxy buffering
- set long read/send timeouts
- keep DeckTerm bound to `127.0.0.1`

## 7. Verify

```bash
bash scripts/doctor.sh /path/to/the/settings/file
bash scripts/doctor.sh --unit deckterm.service
```

The doctor reads the settings file as data, with the same rules systemd uses
for `EnvironmentFile=`; it never runs anything written in it. Pass the file the
service uses (the unit's `EnvironmentFile=`); without an argument it reads
`DECKTERM_DOCTOR_ENV`, then `.env` in the current folder. Run it as the
service account, so it finds the same state folder and the same `PATH`.

A unit can set settings too, with `Environment=` lines in the unit or its
drop-in files. With `--unit <name>` the doctor also asks the account's own
systemd (`systemctl --user show`) for that unit's `Environment=` values and
counts them as settings. When the unit and the settings file set the same name,
the file wins, as it does for the service (systemd applies `EnvironmentFile=`
after `Environment=`). Without a settings-file argument, a unit that names
exactly one `EnvironmentFile=` gives the file to read. The first line of the
output names what was read. If systemctl is missing, the account's systemd
cannot be reached or the unit does not exist, that is one `FAIL:` line and
the rest of the checks run on the file alone. The unit's values are never
printed, only their names.

It prints every problem in one run, one line each (`OK:`, `WARN:` or
`FAIL:`), and exits 1 when any line is `FAIL:`:

- configuration problems, from the same check the server runs at start-up, so
  a file the doctor accepts is a file the server starts with;
- settings still holding an example value from `.env.example` (such as
  `your-team-name` or `deckterm.example.com`);
- the tools the publish mode needs (`cloudflared`, `nginx`) and tmux 3.4 or
  newer when `TMUX_BACKEND=1`;
- with `--unit`, the unit's `NoNewPrivileges=` setting: with per-user
  isolation on (`DECKTERM_OS_ISOLATION=1`) it is a `FAIL:`, because isolation
  reaches its root helper through `sudo`, which cannot work under it (start-up
  refuses the same way); with isolation off it is a note that `sudo` does not
  work in terminals;
- the running server, found through `runtime.json` in the state folder, which
  the server writes (mode 0600) once it is bound. The doctor shows
  `running_port` next to the configured `port`, warns when they differ (the
  next restart moves the server to the configured port), and asks that port's
  `/api/health`. Without `runtime.json` it says so and probes no port.

It never prints a secret: for values it shows only the bind host, the port and
the publish mode; credential-like settings are listed as present, placeholder
or missing. It writes no file.

You can run the same deployment checks from the browser through
`More -> Setup -> Run Doctor`. The Setup panel also lets you choose the target
publishing profile and generates remediation rows plus `.env`, systemd,
firewall, cloudflared, or nginx snippets for that profile. You can call the JSON
endpoint directly:

```bash
curl http://127.0.0.1:4174/api/onboarding/doctor
curl 'http://127.0.0.1:4174/api/onboarding/doctor?profile=cloudflare'
```

Expected local health shape:

```json
{ "status": "ok", "terminals": 0, "maxTerminals": 10, "uptime": 1 }
```

From the public hostname, verify:

- unauthenticated access redirects or fails at Cloudflare Access
- authenticated access loads the UI
- terminal input works, which confirms WebSocket proxying
- Files/Git can only operate under `ALLOWED_FILE_ROOTS`
