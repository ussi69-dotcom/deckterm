# Install DeckTerm On A Dedicated Server

This guide describes a conservative production-style install where DeckTerm is
reachable only through Cloudflare Access, Cloudflare Tunnel, or a local reverse
proxy. Do not expose the Bun server directly to the public internet.

## 1. Install prerequisites

```bash
curl -fsSL https://bun.sh/install | bash
sudo apt-get update
sudo apt-get install -y git tmux curl
```

Optional, depending on how you publish the service:

```bash
sudo apt-get install -y nginx
# or install cloudflared from Cloudflare's package repository
```

## 2. Create the runtime checkout

```bash
git clone https://github.com/ussi69-dotcom/deckterm.git /home/deploy/deckterm
cd /home/deploy/deckterm
bun install --frozen-lockfile
cp .env.example .env
```

Edit `.env`:

```dotenv
PORT=4174
HOST=127.0.0.1
DECKTERM_PUBLISH_MODE=cloudflare-access
TMUX_BACKEND=1
ALLOWED_FILE_ROOTS=/home/deploy
CF_ACCESS_REQUIRED=1
CF_ACCESS_TEAM_NAME=your-team-name
CF_ACCESS_AUD=your-cloudflare-access-application-aud
TRUSTED_ORIGINS=https://deckterm.example.com
```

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

## 3. Firewall

Recommended public firewall:

```bash
sudo ufw allow OpenSSH
sudo ufw allow 443/tcp
sudo ufw enable
```

Do not open `4174/tcp` publicly when using nginx or Cloudflare Tunnel.

## 4. Run as a user service

Create `~/.config/systemd/user/deckterm.service`:

```ini
[Unit]
Description=DeckTerm
After=network-online.target

[Service]
Type=simple
WorkingDirectory=/home/deploy/deckterm
EnvironmentFile=/home/deploy/deckterm/.env
ExecStart=/home/deploy/.bun/bin/bun run start
Restart=on-failure
RestartSec=3
# Required for tmux-backed session persistence: the tmux server is a child of
# bun, and the default KillMode=control-group would kill it (and every shell
# in it) on each service restart. KillMode=process stops only bun; the tmux
# server survives and the restarted backend re-adopts its sessions.
KillMode=process

[Install]
WantedBy=default.target
```

Start it:

```bash
systemctl --user daemon-reload
systemctl --user enable --now deckterm.service
loginctl enable-linger "$USER"
```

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
```

The doctor reads the settings file as data, with the same rules systemd uses
for `EnvironmentFile=`; it never runs anything written in it. Pass the file the
service uses (the unit's `EnvironmentFile=`); without an argument it reads
`DECKTERM_DOCTOR_ENV`, then `.env` in the current folder. Run it as the
service account, so it finds the same state folder and the same `PATH`.

It prints every problem in one run, one line each (`OK:`, `WARN:` or
`FAIL:`), and exits 1 when any line is `FAIL:`:

- configuration problems, from the same check the server runs at start-up, so
  a file the doctor accepts is a file the server starts with;
- settings still holding an example value from `.env.example` (such as
  `your-team-name` or `deckterm.example.com`);
- the tools the publish mode needs (`cloudflared`, `nginx`) and tmux 3.4 or
  newer when `TMUX_BACKEND=1`;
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
