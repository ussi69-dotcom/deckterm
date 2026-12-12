# Install DeckTerm On A Dedicated Server

This guide describes a conservative production-style install where DeckTerm is
reachable only through Cloudflare Access, Cloudflare Tunnel, or a local reverse
proxy. Do not expose the Bun server directly to the public internet. Section 8
adds company sign-in with Microsoft Entra ID, for a server people reach through
nginx without Cloudflare.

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
- with company sign-in, also the lines of section 8.5 (no access log for
  `/auth/callback`, and `X-Forwarded-For`)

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

- The one-command installer of section 1 sets up only the two Cloudflare modes in
  this version. For company sign-in, install by hand (section 2) and use the
  settings of 8.4 in the settings file instead of the Cloudflare ones.
- Sign-in decides **who** a person is, not **what their shell can touch**. With
  per-user isolation off, every shell runs as the service account and can read the
  sign-in key and rewrite DeckTerm's user database. DeckTerm therefore adds nobody
  but the owner until you switch per-user isolation on (recommended) or declare a
  trusted team (8.7).

### 8.1 What you need

- DeckTerm on its own host name (for example `deckterm.example.com`), served over
  HTTPS by a reverse proxy on the same server, with DeckTerm bound to
  `127.0.0.1` (sections 2 and 6). The sign-in cookie needs HTTPS, and browsers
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
| `TRUSTED_ORIGINS` | Required: the exact public origin people open. | `https://deckterm.example.com` |

With `DECKTERM_OIDC_REQUIRED=1` DeckTerm also refuses to start together with
`CF_ACCESS_REQUIRED=1`, `DECKTERM_PUBLISH_MODE=cloudflare-tunnel`,
`DECKTERM_LEGACY_NO_BOOTSTRAP=1`, `DECKTERM_BOOTSTRAP_ADMIN_EMAIL` (the first
owner comes only from the setup token), or a client secret
(`DECKTERM_OIDC_CLIENT_SECRET`, `DECKTERM_OIDC_CLIENT_SECRET_FILE`). It lists
every problem at once, by setting name, in the service log
(`journalctl --user -u deckterm.service`).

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

Use the nginx example of section 6 with three additions for company sign-in:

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
  `nginx` mode DeckTerm counts sign-in attempts per address using the last entry
  of that header, the one nginx appends. Without it, every colleague shares one
  allowance of 20 sign-ins a minute. With a second proxy in front of nginx, that
  last entry is the second proxy's address.
- **WebSocket upgrade:** `Upgrade` and `Connection` as above, HTTP/1.1, no
  buffering and long timeouts, as section 6 says. Terminals use the same session
  cookie over the WebSocket.

### 8.6 Switch it on and make the first owner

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
   account is turned off".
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
| `rate_limited` | "Too many sign-in attempts" | Wait one minute. If it happens to many people at once, nginx probably does not send `X-Forwarded-For` (8.5). |
| `state_invalid` | The sign-in was used already, or started in another browser or tab | Sign in again from the same browser. If it always happens: the person must open the same host name as in `DECKTERM_OIDC_REDIRECT_URI`, over HTTPS, and the proxy must pass cookies. |
| `transaction_expired` | The sign-in took longer than ten minutes | Sign in again. |
| `config_changed` | The sign-in settings changed meanwhile | Sign in again (the tenant, client ID or issuer changed and DeckTerm restarted). |
| `bootstrap_complete` | DeckTerm got its owner meanwhile | Sign in again. |
| `identity_changed`, `user_missing` | The account changed meanwhile | Sign in again. |
| `authorization_denied` | The company sign-in did not finish | Entra answered with an error: the person cancelled, is not assigned to the app (8.2 step 5), or admin consent is missing (step 4). Entra may show its own error page instead. |
| `tenant_mismatch`, `issuer_mismatch` | The account belongs to another organisation | The person must use their company account. If everyone gets it, check `DECKTERM_OIDC_TENANT_ID` and `DECKTERM_OIDC_ISSUER`. |
| `issuer_unreachable`, `issuer_timeout`, `discovery_failed`, `response_too_large` | DeckTerm could not reach the company sign-in service | Check outbound HTTPS from the server to `login.microsoftonline.com` (DNS, firewall, proxy). |
| `token_expired`, `token_not_yet_valid` | The answer did not fit the server's time | Fix the server's clock (`timedatectl`); DeckTerm allows 30 seconds of difference. |
| `token_request_failed` | General sentence | Entra refused DeckTerm's own request. Most often the certificate: not uploaded, expired, or not the one in `DECKTERM_OIDC_CLIENT_CERT_FILE` (8.3, `openssl x509 -in <certificate file> -noout -dates`); or the client ID, or a redirect URI that is not registered exactly. |
| `audience_invalid`, `azp_invalid` | General sentence | The answer was not issued for DeckTerm: check `DECKTERM_OIDC_CLIENT_ID` against the Application (client) ID. |
| `subject_invalid` | General sentence | The answer had no usable object ID: check that `profile` is among the granted permissions (8.2 step 4). |
| `callback_invalid` | General sentence | The answer did not come back to DeckTerm's address: check that Entra's redirect URI is exactly `DECKTERM_OIDC_REDIRECT_URI`. |
| `token_invalid`, `signature_invalid`, `nonce_mismatch` | General sentence | The answer failed a check. Ask the person to sign in again; if it repeats, check that the issuer is Entra's address and report it. |
| `issuer_insecure` | General sentence | The issuer is plain http, allowed only for the development issuer (8.11). |
| `transaction_invalid`, `identity_invalid`, `internal_error` | General sentence | Read the service log and report it. |

Three other answers are full pages, not codes: "You do not have a DeckTerm account
yet" (add the person, 8.7), "Too many sign-in attempts" (the 21st start of a
sign-in from one address within a minute), and "Sign-in is busy" (1,000 sign-ins
in progress at once; wait a few minutes).
