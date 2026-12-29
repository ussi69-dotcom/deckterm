# Configuration

Every setting DeckTerm reads, with its default and what it does. This page was the
"Configuration" part of the README until December 2026.

DeckTerm reads its settings from the environment; an installed server keeps them
in its settings file (`docs/install-dedicated-server.md`, section 2), and
`.env.example` is a commented example. The defaults below are the code's own,
used when a variable is unset; where the installer writes another value, the
table says so. Start-up checks every number and switch against its bounds and
refuses a value it cannot read with one line naming the setting and the accepted
form; switches take only `1` or `0`. The bounds are in
`docs/operations-guide.md` ("Checked settings").

## Server and terminals

| Variable | Default | Meaning |
|---|---|---|
| `PORT` | `4174` | HTTP port. The installer picks the first free port from 4173. |
| `HOST` | `127.0.0.1` | Bind address. Any address that is not loopback needs `TRUSTED_ORIGINS`. |
| `DECKTERM_STATE_DIR` | `~/.deckterm` of the service account | The state folder: database, setup token file, `runtime.json`, tmux sockets and transcripts, backups, task workspaces. The Files and search panels do not open it, and do not rename, move or delete a folder that holds it. Where it lies inside a git repository (a home folder kept in git), the Git panel works in that repository only while the repository ignores the folder (a line such as `/.deckterm/` in its `.gitignore`) and keeps none of its files. |
| `ALLOWED_FILE_ROOTS` | the service account's home folder | Folders, separated by commas, that the Files, Git and search panels and new terminals may use. A folder that is not there is left out. When none of them is there, every path is refused; the home folder stands in only for a setting that is empty or not there. |
| `DECKTERM_ALLOW_ROOT_FILESYSTEM` | unset | `1` allows `/` itself in `ALLOWED_FILE_ROOTS`; otherwise it is refused. `/` means every folder, but for DeckTerm's own state folder and the Trash. The Trash has no place in `/`, so what needs it (delete, replace in files, an upload over a file) works only in folders that the setting names beside `/`. |
| `TMUX_BACKEND` | unset (off) | `1` keeps every terminal in tmux, so sessions survive reconnects and restarts. The installer sets `1`. |
| `TMUX_SESSION_NAMESPACE` | `p<PORT>` | Name part of DeckTerm's tmux socket and sessions; two instances must differ. Sessions are found by this name: end them before changing it or `PORT`. |
| `TMUX_REQUIRE_EXTERNAL_SERVER` | unset | `1`: never start the tmux server from the service; it must come from the optional tmux unit (`deploy/README.md`). |
| `OPENCODE_WEB_MAX_TERMINALS` | `40` | Terminals on the whole server, for everyone together. |
| `MAX_TERMINALS_PER_USER` | `10` | Terminals per person; never more than `OPENCODE_WEB_MAX_TERMINALS` (a higher value starts with a warning and the server-wide value applies). |
| `OPENCODE_WEB_TERMINAL_RATE_LIMIT_WINDOW_MS` | `60000` | Window of the terminal-create rate limit. |
| `TERMINAL_RATE_LIMIT_PER_USER_MAX` | `OPENCODE_WEB_TERMINAL_RATE_LIMIT_MAX_REQUESTS`, which defaults to `40` | Terminal creates per person per window. |
| `TERMINAL_RATE_LIMIT_GLOBAL_MAX` | 4 × the per-person value | Terminal creates on the whole server per window. |
| `TERMINAL_IDLE_TIMEOUT_MS` | unset (never) | End an attached terminal after this many milliseconds with no input and no output. `0` or empty: never. Once the session has ended, a page that has it open says "This session was ended because nothing happened in it for a long time." and offers New Terminal and Close. |
| `DECKTERM_ORPHAN_TTL_HOURS` | unset (never) | End a detached terminal after this many hours with no input and no output. `0` or empty: never. |
| `DECKTERM_TAB_CLOSE_GRACE_MS` | `900000` | How long a tab closed with its X can be restored before its session ends (at least 10000 outside development). |
| `SCROLLBACK_MAX_LINES` | `2000` | Lines replayed on reconnect. |
| `SCROLLBACK_MAX_BYTES` | `1048576` | Bytes replayed on reconnect. |
| `AGENT_RESPONDING_IDLE_MS` | `700` | Quiet time after which an agent badge stops showing "responding". |
| `CLAUDE_AGENT_RESPONDING_IDLE_MS` | the larger of `AGENT_RESPONDING_IDLE_MS` and `3000` | The same for Claude. |
| `DECKTERM_TERMINAL_LIST_ENDED_LIMIT` | `10` | Ended sessions listed in the sessions drawer (`0`: active ones only). Retention is unaffected. |
| `DECKTERM_TASK_MAX_ROUNDS` | `5` | Worker and judge rounds of a task. |
| `DECKTERM_TASK_PROVIDERS` | `codex,claude` | Agents tasks may use. |
| `DECKTERM_OPERATOR_TMUX_DIR` | `/tmp/tmux-<uid>` | Folder of the operator tmux sockets listed in the Agents panel. It is used only when the service account owns it and nobody else may write to it (tmux makes it 0700). |
| `DECKTERM_OPERATOR_TMUX_BIN` | `/usr/bin/tmux` | tmux program of the operator sessions. |
| `OPENCODE_WEB_DEBUG` | unset | `1` turns debug logging on (traffic and lifecycle detail). Failures print as one error line each without it. With `1` the answer to a failed API request also carries the error's text: keep it off on a server other people reach. |
| `DECKTERM_SHUTDOWN_GRACE_MS` | `5000` | On a stop, how long DeckTerm waits for requests and database writes in flight before it exits (0 to 60000; keep it below the unit's `TimeoutStopSec`). tmux sessions are never ended by a stop. |
| `DECKTERM_PIPE_LOG_MAX_MB` | `16` | Disk space, in MiB, one tmux terminal's pipe log (the copy of its output DeckTerm reads for markers and notifications) may use before what the server has already read is freed. Not used with per-user isolation on: there the root helper's copy program keeps each log at about 16 MiB, a fixed value. |
| `DECKTERM_HEALTH_MIN_FREE_MB` | `512` | Free space in the state folder, in MiB, below which the health check reports a warning (`0`: no floor). A warning keeps `/api/health` at 200. |
| `DECKTERM_RELEASE` | the release folder's `RELEASE_ID` file, else `dev` | Release identity that `/api/health` reports. |
| `DECKTERM_INSTANCE_NAME` | unset (no name) | A short name of this instance, such as `dev`, `OVH` or `Company`, shown in the browser tab title (`dev · DeckTerm`, with the number of sessions waiting for you in front), beside the brand mark in the desktop toolbar and under the titles of the tools and Sessions sheets (where a phone shows it), so that a command is not typed into the wrong server. Plain text, trimmed, at most 32 characters, no control character and no character that is drawn as nothing (formatting marks, variation selectors, so also an emoji that needs one); any other value is ignored with one start-up warning. The page reads it from `/api/foundation/status`, which is behind the sign-in wherever DeckTerm has one; `/api/health` never reports it. |

## Sign-in and browser boundary

| Variable | Default | Meaning |
|---|---|---|
| `DECKTERM_PUBLISH_MODE` | empty, the same as `local` | How DeckTerm is reached: `local`, `cloudflare-access` (DeckTerm checks the Cloudflare Access token; `cloudflare` is its older name), `cloudflare-tunnel` (trusts the tunnel's e-mail header without verifying it and answers 401 to a request without one; for one person only, on a server where nobody else has an account, behind a Cloudflare Access application, loopback bind), `nginx` or `direct`. Any other value refuses to start. Outside development a server also needs a sign-in source, or it refuses to start: `CF_ACCESS_REQUIRED=1` with team and audience (any mode), `cloudflare-tunnel`, or `DECKTERM_OIDC_REQUIRED=1`; `local`, `nginx` and `direct` alone sign nobody in. The installer writes `cloudflare-access` (or, for one person, `cloudflare-tunnel`). Start-up lists every configuration problem at once. |
| `CF_ACCESS_REQUIRED` | unset (off) | `1`: every request needs a valid Cloudflare Access token. This also works in `cloudflare-tunnel` mode. Setup does not switch it off, except when company sign-in replaces it; to switch it off, change it in the settings file on the server and restart DeckTerm. |
| `CF_ACCESS_TEAM_NAME`, `CF_ACCESS_AUD` | empty | The Zero Trust team name and the Access application's audience tag; required with `CF_ACCESS_REQUIRED=1`. Several audiences are separated by commas; a value that names none refuses to start. While the running server verifies the token, Setup does not change either one: change them in the settings file on the server and restart DeckTerm. |
| `TRUSTED_ORIGINS` | empty | Exact browser origins, separated by commas, without a path. Required unless the server is local on a loopback address. |
| `DECKTERM_DANGEROUSLY_TRUST_PROXY_HEADERS` | unset | `1` lets `cloudflare-tunnel` bind an address that is not loopback. |
| `DECKTERM_BOOTSTRAP_ADMIN_EMAIL` | unset | The account that finishes setup with one click instead of the setup token (Cloudflare Access only; the installer's `--owner-email`). |
| `DECKTERM_BOOTSTRAP_TOKEN_TTL_MS` | `3600000` (one hour) | How long a setup token is valid. |
| `DECKTERM_OIDC_REQUIRED` | unset | `1` switches on company sign-in with Microsoft Entra ID (`docs/install-dedicated-server.md`, section 8). |
| `DECKTERM_OIDC_TENANT_ID`, `DECKTERM_OIDC_CLIENT_ID`, `DECKTERM_OIDC_ISSUER`, `DECKTERM_OIDC_REDIRECT_URI` | empty | Company sign-in: the directory, the app registration, the issuer address and the callback address (section 8.4 of the install guide). |
| `DECKTERM_OIDC_CLIENT_KEY_FILE`, `DECKTERM_OIDC_CLIENT_CERT_FILE` | empty | Company sign-in: paths of the private key (mode 600) and of the certificate uploaded to Entra (section 8.3). |
| `DECKTERM_SESSION_IDLE_MINUTES` | `120` | Company sign-in: a sign-in ends after this many minutes without real use (at least 5). |
| `DECKTERM_SESSION_MAX_HOURS` | `12` | Company sign-in: every sign-in ends after this many hours (1 to 168). |
| `DECKTERM_OIDC_PROFILE` | `entra` | The only profile in this version. |
| `DECKTERM_OIDC_DEV_ALLOW_HTTP` | unset | Plain http only for the development issuer (section 8.11). |
| `DECKTERM_SIGNIN_GATE_ADDRESSES` | unset | Company sign-in behind a gate in front of the local TLS proxy (publish mode `nginx`), such as the connectors of the Microsoft Entra application proxy: the exact IP addresses of the gate's hosts, separated by commas, at most 16 (no ranges, host names or ports). When the last `X-Forwarded-For` entry is one of them, sign-in attempts count against the entry the gate added before it, so each person keeps their own allowance of 20 a minute. A malformed value refuses to start; outside `nginx` mode it has no effect and start-up warns (section 8.5 of the install guide). |
| `DECKTERM_RUNTIME_ENV` | unset | `development` marks a development instance (no sign-in needed). Never on a real server. |
| `DECKTERM_LEGACY_NO_BOOTSTRAP` | unset | `1` switches database authorization off in development, CI and tests only; elsewhere it is ignored with a warning. |

## Per-user isolation and the team guard

| Variable | Default | Meaning |
|---|---|---|
| `DECKTERM_OS_ISOLATION` | unset (off) | `1`: each person's terminals, files, git and search run as their own Unix account through the root helper, or are refused. Start-up refuses without an owner, with unreviewed admins or wildcard grants, together with `DECKTERM_LEGACY_NO_BOOTSTRAP`, under no-new-privileges, or when the root helper is missing or speaks the wrong protocol (`docs/security-model.md`, section 9). On a server the installer set up, switch it on with `bash ~/apps/deckterm/current/scripts/isolation-on.sh`, which runs those checks first and writes nothing when one fails (`docs/install-dedicated-server.md`, section 7, step 4); switching it off is a hand edit. |
| `DECKTERM_TRUSTED_TEAM` | unset | The trusted-team declaration: `1` lets the owner and admins add people, grant to them or re-enable them while isolation is off, accepting that all of them act as the service account. Each start with it writes an audit row. |
| `DECKTERM_MIN_UID` | `1000` | Lowest user id a person's Unix account may have. |
| `DECKTERM_OS_USERS_GROUP` | `deckterm-users` | Group a Unix account must be in to be linked. |
| `DECKTERM_PRIVILEGED_GIDS` | empty | More group ids, separated by commas, that make an account unlinkable (besides root's group, `sudo`, `wheel` and `admin`). |
| `DECKTERM_ISOLATION_PER_UID_CAP` | `8` | File, git and search operations at once per person under isolation (more answer `429`). |
| `DECKTERM_ISOLATION_GLOBAL_CAP` | `64` | The same for the whole server. |
| `DECKTERM_CAPTURE_ROOT` | `/var/lib/deckterm/capture` | Where the root helper keeps terminal output under isolation. |

## Retention, backups, the Setup doctor and push

| Variable | Default | Meaning |
|---|---|---|
| `DECKTERM_EVENT_RETENTION_DAYS` | `30` | Days terminal events are kept. |
| `DECKTERM_SESSION_RETENTION_DAYS` | `30` | Days ended session rows are kept. |
| `DECKTERM_STATE_EVENT_RETENTION_DAYS` | `2` | Days replay-only state events are kept, also for live sessions. |
| `DECKTERM_RETENTION_DISABLED` | unset | `1` turns the retention job off. |
| `DECKTERM_BACKUP_KEEP` | `7` | Backup sets kept by `scripts/backup-state.sh`: the timer units set it; a hand-run reads it from the release's settings file. Only a whole number of at least 1 deletes older sets. A value that is not a number, or a number that is not a whole number of at least 1 (`0`, a negative number, a fraction such as `0.5`), deletes no older set and says so, and so does a settings file that cannot be read or is a link whose target is gone. |
| `DECKTERM_DOCTOR_ENV` | the running unit's first `EnvironmentFile=`, else `.env` in the working folder | Settings file the Setup doctor reads. |
| `DECKTERM_DOCTOR_SCRIPT` | `scripts/doctor.sh` | Command-line doctor the Setup panel runs. |
| `DECKTERM_VAPID_PUBLIC_KEY`, `DECKTERM_VAPID_PRIVATE_KEY`, `DECKTERM_VAPID_SUBJECT` | unset | Key pair and contact for background push notifications (`docs/operations-guide.md`). |
| `DECKTERM_PUSH_EXTRA_HOSTS` | unset | More hosts a push subscription may be on, separated by commas (`push.example.com`; a leading `*.` covers every name below, as in `*.push.example.com`). DeckTerm sends notifications only to the browsers' push services (`fcm.googleapis.com`, `jmt17.google.com`, `updates.push.services.mozilla.com`, names below `push.apple.com` and below `notify.windows.com`) and to the hosts listed here, over https on port 443; a subscription on any other host is refused. An entry that is not a host name is ignored, with a warning at start-up; a name with letters outside ASCII goes in its `xn--` form. |

## Host monitor

What the server and its GPUs are doing, in the toolbar strip and over time
(`docs/plans/2026-12-22-host-monitor-design.md`).

| Variable | Default | Meaning |
|---|---|---|
| `DECKTERM_HOST_MONITOR` | `off` | `off`: nothing is sampled and the page shows no GPU figures. `auto`: one sampler reads the server's own counters and, where `nvidia-smi` answers, the cards, and keeps a history in `host-monitor.sqlite` in the state folder. `synthetic`: example figures of four example cards, for development and tests, kept apart in `host-monitor-synthetic.sqlite`; never on a server whose figures matter. Owners and administrators read it; a development instance and the single-person tunnel mode let their one person read it. |
| `DECKTERM_HOST_MONITOR_INTERVAL_MS` | `5000` | Time between two samples, from 1000 to 60000. Pages never cause a query of their own, so the number of open tabs does not matter. |
| `DECKTERM_HOST_MONITOR_ENGINES` | `off` | `off`: no inference engine is ever asked for anything. `auto`: while the monitor reads real cards (`DECKTERM_HOST_MONITOR=auto`), the page of figures of every vLLM and SGLang engine that holds them is read, see below. It is off by default and separate from `DECKTERM_HOST_MONITOR`: switching the monitor on never makes it ask an engine. Any other value is a configuration problem: the server says so and does not start. |
| `DECKTERM_HOST_MONITOR_GROUPS` | `auto` | `auto`: wherever the monitor is on, it also reads which accounts, services and containers use the server's processors and memory, see below. `off`: nothing of that is read, recorded or shown. Any other value is a configuration problem: the server says so and does not start. |
| `DECKTERM_HOST_MONITOR_HEALTH` | `auto` | `auto`: wherever the monitor is on, it also reads what the system reports about the machine: temperatures, software arrays, memory errors and how much of the time work waits, see below. `off`: nothing of that is read, recorded or shown. Any other value is a configuration problem: the server says so and does not start. |
| `DECKTERM_HOST_MONITOR_RUN_RECORDS` | none | The absolute path of one folder in which a harness (a tuning script, a benchmark) keeps a record of every engine run it started, see below. Unset or empty: nothing is read. A value that is not an absolute path is a configuration problem: the server says so and does not start. A folder that is not there is no such problem; the runs' answer then says that not everything could be read. |
| `DECKTERM_HOST_MONITOR_QUIET_FILE` | none | The absolute path of one file by which the host pauses the monitor: while something is there under that path, or when that cannot be checked, the Monitor reads nothing of the machine, and some reads of the rest of DeckTerm are held back, see below. Unset or empty: there is no such file and nobody looks. A value that is not the absolute path of a file, or that is DeckTerm's own state file (`host-monitor-reader.json` in the state folder), is a configuration problem: the server says so and does not start. |
| `DECKTERM_HOST_MONITOR_SLOT_FILE` | none | The absolute path of one small text file in which somebody on the host says who has reserved the cards, for what and until when, see below. The Monitor shows it and does nothing else with it. Unset or empty: nothing is read and nothing of it is shown. With `DECKTERM_HOST_MONITOR=synthetic` it is ignored, and there is an example reservation. A value that is not the absolute path of a file, or that is DeckTerm's own state file (`host-monitor-reader.json` in the state folder), is a configuration problem: the server says so and does not start. |
| `DECKTERM_HOST_SERVICES` | `off` | What the Monitor does with the services that the host defines. `off`: nothing is asked and nothing is shown. `example`: example services, only together with `DECKTERM_HOST_MONITOR=synthetic`. `preview`: the host's helper is asked what there is and what an action would do, and no action is ever sent. `act`: start, stop and restart are sent too. `preview` and `act` need `DECKTERM_HOST_MONITOR=auto` and the socket below. A pair that does not fit is a configuration problem: the server says so and does not start. |
| `DECKTERM_HOST_SERVICES_SOCKET` | none | The absolute path of the socket on which the host's helper listens, at most 107 bytes. Unset or empty: there is no helper. Before every request DeckTerm checks that it is a socket that root owns. |

**A person** can pause the card reader, if an owner or administrator (`POST /api/host/quiet`): while paused, nothing
queries the cards, the server's own counters keep being sampled, and the pause survives a restart. The answer and the
summary say where the switch stands: `off`, `stopping` (the reader was told to end and has not ended yet), `on` (the stop
is confirmed) or `failed` (the reader could not be stopped and may still run). A pause that could not be written
down is answered with an error, because it would not survive a restart.

**The host can pause it too**, for a measurement on the same machine
(`docs/plans/2026-12-25-host-monitor-host-pause-design.md`). With `DECKTERM_HOST_MONITOR_QUIET_FILE` set, the server
looks every 5 seconds whether that file is there; its content is never read. While it is there the Monitor reads nothing
else of the machine: not the cards, the driver, the processes that hold the cards, the engines, the run records, the
slot file and the control groups, and not the server's own counters, its disks and network, its filesystems and its
health. The charts have a gap for that time, and the counts of reads are zero. The toolbar's figures, the process list
for the pages' lists, the look for operator sessions and git for the list of terminals are not read either: each answers
what was known before, or that nothing is known. The toolbar's answer says so (`pausedBy`) and how old its figures are
(`ageMs`). Still running are DeckTerm's check of itself, its questions to its own tmux server, and its list of the
processes when an agent ends or a session is taken up again; the Monitor shows and counts all of that. No button ends this
pause: a request to resume is answered with 409, and its text says whether the pause is in force or only asked for, and whether
the switch pauses the cards too. It is a pause of reading, not a stop of the service.

**Whoever can create that file decides when the monitor reads.** Take a path for this alone. A path that other
programs use too, such as a lock file, blinds the monitor whenever one of them holds it, and starts and stops its
reads inside other people's measurements without anybody having decided that. Put it into a folder that a restart of
the host clears: on a disk that keeps it, the monitor stays paused until somebody removes the file. The folder itself
must be there again after a restart, before DeckTerm starts, and DeckTerm's account must be able to look into it: a
missing folder or a missing right counts as a pause, and the Monitor says so. Setting this on a running service
changes what is read on that host: tell whoever measures there before.

**A script** creates the file, waits until `host-monitor-reader.json` in the state folder has `"pausedByFile": true` and
was written by the process that runs now: its `"pid"` is that of the running service, and its `"writtenAtMs"` is not
earlier than the start of that process (allow two seconds). It does not compare that time with the time of its own file,
as a pause that already held is not written again. It gives up after a time of its own, for example 30 seconds:
`stillOpen` in the file names what is waited for. After the measurement it removes the file. It needs the rights of
DeckTerm's account to read that state file. `"reader": "stopped"` is not enough, as the switch in the page stops the
reader too. The state file is a help for waiting and no proof: check from outside that no reader runs. The log line
"pause asked for" says only that the file was seen or could not be checked, not that the pause is in force. What was
read in the time of the measurement tells `GET /api/host/reads?fromS=…&toS=…`.

Those who may read the monitor also get the **Monitor** (More menu, command palette, or a click on a GPU figure or on
the CPU, RAM or Disk chip), with three tabs: Overview (what runs on which card, the lanes and charts over time, the
defined services), Runs, and Server (`docs/plans/2026-12-29-host-monitor-one-screen-design.md`). It shows the recorded
history from 5 minutes to 30 days (`docs/plans/2026-12-22-host-monitor-view-design.md`), and how much energy the
cards took in that time, in all, per card and per hour or day (`docs/plans/2026-12-23-host-monitor-energy-design.md`).
It reads only what the sampler recorded and never causes a query of the cards. `GET /api/host/energy?edges=...&cards=0,1` answers with the energy between each two of 2 to
64 moments (seconds since the epoch, ascending, within the last 31 days), of all cards and of up to 32 single ones, and with
how long was read; it is open to those who may read the history. On a server without cards it shows the server's own charts.

It also says **who uses the server**: processors in use, memory held and the number of tasks (processes and their
threads) of each account, service and container, now and over time
(`docs/plans/2026-12-23-host-monitor-groups-design.md`). About every 15 seconds, or with every third sample when samples
are rarer, it reads the counts the system keeps for its control groups (version 2, in
`/sys/fs/cgroup`); without them there is no such part. Programs that start and end within seconds are in these counts. No
list of processes and no command line is read. Shown are account names, the names of units as the system has them, and the
first 12 characters of a container's id. The pause of the card reader does not touch it; the host's pause stops
this too; `DECKTERM_HOST_MONITOR_GROUPS=off` switches it off.

The summary also has **the server's health** (`health`, `docs/plans/2026-12-23-host-monitor-health-design.md`): one
temperature per sensor chip of the processors, the NVMe devices, the network cards and others, with the limit the device
names; the software arrays (md) with their missing devices and what they are doing; the memory errors the system has
counted since its start; and the share of the time in which work waited for processors, memory or disks. About every 30
seconds, or with every sample when samples are rarer, it reads small files of the kernel in `/sys` and `/proc` that any
account may read; no program is started and no rights are needed. The hottest sensor of each kind and the shares are
recorded. What a system does not report is not known (`null`), never 0. The pause of the card reader does not touch it;
the host's pause stops this too; `DECKTERM_HOST_MONITOR_HEALTH=off` switches it off.

A run can have **the record of the harness that started it** (`docs/plans/2026-12-23-host-monitor-records-design.md`):
its label, whether the harness counts it as a measurement, which setting it varied, and its own figures. With
`DECKTERM_HOST_MONITOR_RUN_RECORDS` set, the files named `run.json` at most three folders below that folder are read,
once a minute or with every sample when samples are rarer; the design lists the keys that are read, and nothing else of a
file is kept, no command line either. A record belongs to the run whose container's id it names; links are not followed. The
monitor keeps no copy, so a folder that is removed takes its records out of the answer. A pause of the card reader stops
this too; what was read before stays known. The account the server runs as must be able to read the folder.

With `DECKTERM_HOST_MONITOR_SLOT_FILE` set the summary also says **who has reserved the cards** (`slot`,
`docs/plans/2026-12-26-host-monitor-slot-design.md`). Whoever takes the cards writes that file and removes it afterwards:

```text
who: lab
job: Batch sizes of the example model
since: 2030-01-31T09:30:00Z
until: 2030-01-31T18:00:00Z
cards: 0 1
```

It is plain text in UTF-8, at most 4 KiB, with one `key: value` per line, in any order. Every key may be left out: that the
file is there is the reservation, also when it is empty. `who` has at most 80 characters and `job` 160, a time needs its
zone, and `cards` are the cards' numbers with blanks or commas between them. A value that does not fit is not told, and
neither is any other line. It is read about every 15 seconds, or with every sample when samples are rarer, and never written,
locked or removed. Only when the file is not there and its folder is does the summary say that nobody has reserved the
cards; what cannot be read (no permission, a link, a pipe, a larger file, no folder) is not known (`null`), and the log says
so once, without the path. The account the server runs as must be able to read the file. Its words are shown to everybody who
may read the Monitor. The pause of the card reader does not touch it; the host's pause stops this too. A reservation is only
shown: it stops nobody, and it is no part of the runs or the history.

The cards are read by one `nvidia-smi` that runs for as long as the monitor reads them. A stop or restart of DeckTerm ends
it. So that it does not stay behind when DeckTerm is ended without a stop (killed, out of memory) under a service manager that
ends only the main process, it is started through `setpriv` (util-linux) where the server has it: the kernel then ends it with
DeckTerm. Only a kill within the few milliseconds in which the reader is being started can still leave it behind. Without
`setpriv`, or where it refuses or cannot be run, the reader is started directly, and one that was left behind has to be ended
by hand; a refusal is said in the log once.

The summary also says **who holds the cards**: each container or single process that holds memory on a card, with its
account, age and program and, for a known inference engine, the model and a fixed list of start settings
(`docs/plans/2026-12-22-host-monitor-holders-design.md`). No other argument of a command line is shown. The list is a
second query of the cards: one short run of `nvidia-smi` at most every 15 seconds, or once per sample when samples are
rarer (one more run after a start and when a card appears, to find the cards' positions). A pause stops it with the
rest. While it is not known, the summary says so (`holders` is `null`); an empty list means the cards are free.

From those lists the monitor keeps a record of **runs**: who held which cards from when to when, and the most memory
held (`docs/plans/2026-12-22-host-monitor-runs-design.md`). `GET /api/host/runs?rangeS=3600` (60 seconds to 30 days,
an hour by default) answers with the runs that overlap the range, at most 200, and with the stretches in which the
holders were not read (`unknown`: a pause, a restart, failed reads, the time before the record began); it is open to
those who may read the history. The record is in the same file as the history and causes no query of the cards. A run is
kept for 30 days after its end, at most 5000 of them; its times are exact to one interval of the list, and a run
shorter than that can be missed. An ended run also has its steady part (`steady`,
`docs/plans/2026-12-23-host-monitor-compare-design.md`): the longest time in which its cards worked without a break of more
than two minutes, without its first and its last minute, with the mean busy share, the mean power, the highest temperature and
the mean tokens per second of that time, so that runs can be compared without their loading and their waiting. It is worked out
once, at the run's end, or after a start for runs of the last 48 hours that have none yet; it is `null` for a run that is still
going, for one without five such minutes and for one of more than 24 hours. In an answer a steady part also says whether another
run held one of its cards in that time (`shared`); that is worked out for each answer from the whole record and is not stored.

Every run in that answer, one known from its record alone too, has a short reference (`ref`,
`docs/plans/2026-12-24-host-monitor-details-design.md`): 12 hexadecimal digits worked out from its key, which stay the same
for as long as the run is kept. It names a run in an address and gives no access. `GET /api/host/run?ref=3f9a0c51d2e7` answers
with that one run, however long ago it was, to the same readers. The answer has the shape of the runs' with at most one run in
it, its range goes from the run's beginning to now, and `unique` is `false` when another run has the same reference; the one
that began later is told then. The reference of a run known from its record alone goes on to work once the monitor has seen
the record's container: it is answered with the seen run, the newest one of that container, which carries its own `ref`. A run
that is not kept is an answer without a run (status 200); when not every record of the harness could be read,
`records.incomplete` in it says so. Anything but 12 hexadecimal digits is refused (400, `invalid_ref`). When the history cannot
be read, or the run was not found and the records were never read yet, the answer is 503 (`runs_unreadable`), as nobody knows
then whether it is kept.

The Monitor's first line says **what needs a look** now, as "Alerts", and the "Event history" what did in the chosen range
(`docs/plans/2026-12-23-host-monitor-watch-design.md`): a card within 5 degrees of the temperature at which it slows
down, a card that is gone, a card reader that is silent, a filesystem at least 90 % full, less than 5 % of the memory
free, an engine that has requests waiting and wrote nothing for 2 minutes, and the runs that began and ended. Of the
server's health: an array that misses a device or does not run, any memory error that could not be corrected, corrected
memory errors whose count grew within the last hour, a sensor within 5 degrees of its device's limit (until three reads in a
row are further below it), and three reads in a row in which all work waited for memory for at least 10 % of the time.
It is worked out from the readings above and reads nothing itself. `GET /api/host/events?rangeS=3600` has the same range and the same
readers as the runs, at most 500 entries, the stretches without any sample or from before events were kept (`unknown`) and
those in which who held the cards was not read (`holdersUnread`, the same as the runs' `unknown`). "No alerts" is
said after three samples of the server since a start and, with cards, after three answers in a row of their reader since a
start or a pause. It does not wait for the rules that need longer: three reads of the server's health for the memory
pressure, two minutes for an engine. A card that is gone is told, also across restarts, until it is back or for 7 days
after it was last seen.
The record is in the history file, at most 2000 entries. The thresholds cannot be set, and nothing is sent outside the page.

With `DECKTERM_HOST_SERVICES` the Monitor also shows **the services that the host defines** and can start and stop them
(`docs/plans/2026-12-25-host-monitor-services-design.md`). DeckTerm does not run containers or engines and has no rights on
them. It asks a program of the host's, the helper, over a local socket: one line of JSON there, one back. The list is
asked for about every 15 seconds, one service more often while something is going on with it, and nothing while the
monitor is paused. The helper is not part of DeckTerm: a server that has none keeps the setting `off`. Whoever may read
the Monitor sees the services; a look at what an action would do, and the action, need an owner or administrator who
signed in, in every mode. A page that came in without a login has no such right on a real service. An action needs the id
of a look that is less than a minute old. DeckTerm writes the action to the audit trail before it sends it, and sends
nothing when it cannot. When the answer does not come, the page says that it is not known whether it began and asks for
the state; it never sends an action a second time by itself.

With `DECKTERM_HOST_MONITOR_ENGINES=auto` the monitor also shows **what the engines do**: requests running and
waiting, tokens per second written and read, the mean time to the first token and the share of the KV-cache in use
(`docs/plans/2026-12-22-host-monitor-engines-design.md`). Right after each list of holders it sends one
`GET http://127.0.0.1:<port>/metrics` to each vLLM and SGLang engine whose port on this server it can tell, with no key
and no cookie, for at most 2 seconds and 2 MiB, never through a proxy and never following a redirect. An engine that
shares the server's network is asked on its own port (its `--port`, or its default: vLLM 8000, SGLang 30000). For one
in a container with a network of its own it is the port on which Docker's port forwarder (a `docker-proxy` process)
listens for it on the local address or on all addresses; both are read from the process table, never from the container
runtime. Only the wanted numbers are kept, no text of the page. SGLang has that page only when it was started with
`--enable-metrics` (alone, or as `=true` or `=1`): without that switch in its command line it is not asked at all, and
neither is another engine that names the same port. All requests after one list
together take at most 10 seconds; what is under way then is abandoned, and the next list begins with the pages that
were not asked. A new list ends what is still under way for the one before. A pause stops these requests with the rest and
abandons one that is under way. An engine has no figures when its page cannot be
read, when its port on this server cannot be told (a container without a published port, one published only on another
address or over IPv6, a runtime without that forwarder, a `--port` that is no port number, a settings file (`--config`) without a `--port`,
a socket file in place of a port, a command line longer than the 16 KB that are read), when two holders have the
same port and are not the processes of one engine (nobody knows then whose page it is, and nobody on that port is
asked), or when SGLang runs a pipeline
of more than one stage. A run also keeps what its engine wrote: the engine's own count of tokens since its start, as
last read during the run (with what was counted before, when the engine was started again inside the same holder). The
page says "at least" when that read was more than two lists of holders before the run's end (30 seconds, or longer
when samples are rarer), or before now for a run that is still going, and when nobody saw the end. The example
provider has example figures of its own and never sends a request.

Legacy compatibility note:

- The OpenCode proxy routes were removed in June 2026 (OpenCode is not part of the DeckTerm workflow). The `OPENCODE_WEB_*` env var names remain for deployment compatibility: they configure DeckTerm itself (debug logging, terminal caps, rate limits), not OpenCode.
