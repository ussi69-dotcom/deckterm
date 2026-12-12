# Per-person limits under per-user isolation (audit M7): design

Status: built on branch `feature/limits-m7-per-person` (12 December 2026), not yet merged or proven in CI. The
delivery record is [2026-12-12-per-person-limits.md](./2026-12-12-per-person-limits.md).

## In plain words

With per-user isolation on, each colleague's terminals, file operations, git and search run as their own Unix
account, started by the root helper (`scripts/broker/deckterm-broker`, "the broker": the one small program that runs
as root and starts things as a person). Until now nothing stopped one colleague from using up the server's memory,
its process table or most of its CPU time for everyone else. This change puts everything the broker starts for one
person into one systemd group of their own (a "slice", `deckterm-u<uid>.slice`) and gives that group a memory
ceiling, a process ceiling and an equal share of the CPU. The values are set only by root, in the broker's
configuration file; a person, the DeckTerm service and anything the browser sends cannot change them.

Audit reference: `docs/audits/2026-12-11-project-upgrade.md`, part (c) row M7 (second half) and the pilot bar line
"One colleague cannot starve the others".

## 1. What is set today (before this change)

Read from `scripts/broker/deckterm-broker` (`systemd_run_scope`, `do_spawn`), `scripts/broker/broker.json`,
`scripts/broker/install-broker.sh`, `docs/security-model.md` section 9 and the isolation plan.

The broker starts every request in a systemd scope (`systemd-run --scope`). Each profile in `broker.json` carries
a fixed set of `properties` that the broker passes to `systemd-run` as they are, without any check. No `--slice`
is given, so every scope lands in `system.slice` (systemd's default for scopes, `man systemd.slice`), next to the
DeckTerm service and every other system service.

| Profile and unit | CPU | Memory | Processes | Lifetime |
| --- | --- | --- | --- | --- |
| `tmux`: the person's tmux server, `deckterm-tmuxsrv-<uid>.scope` (one per person; it holds the shells of all their tmux terminals) | `CPUWeight=100` | `MemoryMax=4G` | `TasksMax=1024` | none |
| `tmux`: each tmux client request, `deckterm-<session>-<random>.scope` | same profile, per request | 4G per request | 1024 per request | none |
| `pty`: a raw terminal (no tmux), `deckterm-<session>.scope` | `CPUWeight=100` | `MemoryMax=2G` | `TasksMax=512` | none |
| `fs`, `search`: one file operation or search | `CPUWeight=50` | `512M` | 16 | `RuntimeMaxSec=30` |
| `git`: one git command | `CPUWeight=50` | `1G` | 64 | `RuntimeMaxSec=30` |

What that means:

- **CPU: no limit, per scope.** A weight is a share that matters only when the CPU is busy, and each scope competes
  on its own in `system.slice`. A person with more scopes running gets more shares; nobody is capped.
- **Memory: a limit, absolute, per scope.** With the tmux backend (the one deployed servers use) all of a person's
  shells share their tmux server's 4 GiB, so for terminals this is per person; every other scope has its own
  ceiling. 4 GiB is half of an 8 GiB server and a rounding error on a 256 GiB one: two colleagues can fill a small
  server, and the value does not grow with a large one.
- **Processes: a limit, per scope** (1024 for a person's tmux shells, 512 per raw terminal). A person with ten raw
  terminals may run 5,120 processes.
- **Session lifetime: none** for terminals (the server's idle reaper is off by default); 30 seconds for one file,
  git or search operation.
- **What a person sees at the memory ceiling today:** the kernel ends their biggest program, and then systemd stops
  the whole scope, because scopes follow systemd's default `OOMPolicy=stop` (scopes honour `OOMPolicy=` since
  systemd 253; Ubuntu 24.04 has 255). For the tmux server scope that ends **every terminal of that person**.
- **Configuration:** only `/etc/deckterm/broker.json` (root-owned). The installer rewrites that file from the
  release's copy on every run, so an administrator's change is lost at the next install.
- **Documents:** `docs/security-model.md` does not mention resource limits; the isolation plan lists "per-person CPU
  and memory limits beyond the broker's scope properties (M7)" as out of its scope.

Answer to the audit's question: per-session limits exist for memory and processes, none for CPU, and none bounds
one person as a whole except, by accident of the tmux design, their tmux shells.

## 2. The design

### 2.1 One slice per person

Every scope the broker starts for a person gets `--slice=deckterm-u<uid>.slice`. A dash in a slice name means
"inside", so all those slices sit in one parent, `deckterm.slice`, which systemd creates on its own. The uid is the
one the broker has already checked against the account database; nothing in the name comes from the caller.

The person's limits go on that slice, so they bound everything the person runs through DeckTerm at once: their tmux
server, every tmux client, raw terminals, file operations, git and search. The existing per-profile scope
properties stay as they are, as a ceiling for each unit inside the person's ceiling.

Before it starts a scope the broker sets the slice's properties with
`systemctl set-property --runtime deckterm-u<uid>.slice CPUWeight=… MemoryHigh=… MemoryMax=… MemorySwapMax=… TasksMax=…`.
`--runtime` keeps the setting in `/run` until the next reboot (the sessions do not survive a reboot either);
systemd applies it at once to a running slice and keeps it for a slice that is not running yet. All five properties
are always sent, a missing one as `infinity` (`CPUWeight` as 100, the kernel's own default), so removing a value
from the configuration takes effect at that person's next start. When the command fails or takes longer than
3 seconds the broker refuses the request and starts nothing ("fail closed": no session runs without its limits).

Alternatives dropped:

- *Limits on each scope only (today's model, with bigger or relative values).* A person with ten sessions still
  gets ten times the ceiling. Dropped: it does not make the pilot line true.
- *A drop-in file `/etc/systemd/system/deckterm-.slice.d/limits.conf` written by the installer.* systemd would
  apply it to every person's slice without a call per request. Dropped: the values would live in a second file the
  broker cannot check, the broker could not refuse a bad one, and a change would need a `daemon-reload`.
- *Setting the properties only once per boot (a marker file in the broker's registry).* Saves one `systemctl` call
  per request (a few milliseconds). Dropped for now: it adds a cache that can go stale (`systemctl revert`); worth
  doing only if a measurement shows the call matters.
- *A ceiling on the parent `deckterm.slice` for everyone together.* Protects the system from all colleagues at
  once, which is not the pilot line (one colleague against the others). Left for later; the weight of
  `deckterm.slice` against `system.slice` already keeps the DeckTerm service itself responsive.

### 2.2 The properties and their defaults

| Property | Default | What it does | Why this value |
| --- | --- | --- | --- |
| `CPUWeight` | `100` | The person's share of CPU time when the CPU is busy; an idle CPU is still free to use. | Equal shares: when everyone is busy, ten colleagues get a tenth each, whatever the machine. A share instead of `CPUQuota`: `CPUQuota` is a fixed number of CPUs (`200%` = two), not relative to the machine, and it would waste an idle CPU. |
| `MemoryHigh` | `40%` | Above this the kernel slows the person's programs down and takes memory back from them first. | Relative to the machine's memory (systemd reads a percentage that way), so it fits an 8 GiB and a 256 GiB server. |
| `MemoryMax` | `50%` | The hard ceiling; past it the kernel ends one of the person's programs. | One person can never hold more than half the memory, so the others always keep half. |
| `TasksMax` | `10%` | Most processes and threads the person may have at once. | Relative to the system's own maximum (systemd's percentage), so a fork bomb ("a program that copies itself until the process table is full") stops at a tenth and leaves nine tenths to the others. systemd's own default for a service is 15%. |
| `MemorySwapMax` | not set (`infinity`) | Most swap the person may use. | Allowed so an administrator of a server with swap can cap it; systemd takes no percentage here, only a size, so no safe default fits every machine. |
| `OOMPolicy` (on each scope, not the slice) | `continue` | What systemd does to the scope after the kernel ended one of its programs for lack of memory. | `continue`: only that program ends; the person's other terminals keep running. systemd's default `stop` would end all of them (section 1). |

A GPU cannot be limited this way: systemd has no GPU controller, so a person's GPU use is not bounded by DeckTerm.

### 2.3 Where an administrator sets them

In `/etc/deckterm/broker.json` (root-owned, mode 0644, read only by the broker), in one block:

```json
"person_limits": {
  "CPUWeight": 100,
  "MemoryHigh": "40%",
  "MemoryMax": "50%",
  "TasksMax": "10%",
  "OOMPolicy": "continue"
}
```

- A new value applies to a person at their next start of anything (a terminal, a file operation); `sudo
  /usr/local/lib/deckterm/deckterm-broker check` checks the file first.
- `scripts/broker/install-broker.sh` keeps an installed `person_limits` block when it installs again (until now it
  rewrote the whole file from the release's copy); a first install writes the release's defaults.
- Without the block the broker starts scopes exactly as before (no slice, no limits) and the Setup doctor warns.
  To lift one limit, set it to `"infinity"`.

Nobody else can change a limit: the file and its folders must be root-owned and not writable by group or others or
the broker refuses to run at all (existing rule); the server passes no limit and no slice name to the broker, and
the broker takes neither from its command line.

### 2.4 The broker checks every value itself

Only the property names above are accepted; any other key in `person_limits` is refused. Each value is parsed and
then written back by the broker in its own canonical form, so no configured text reaches `systemctl` or
`systemd-run` as it was typed:

- `CPUWeight`: a whole number from 1 to 10000.
- `MemoryHigh`, `MemoryMax`: `infinity`, a whole percentage from 1% to 100%, or a size of at least 64M with an
  optional K, M, G or T. When both are percentages or both sizes, `MemoryHigh` may not be above `MemoryMax`.
- `MemorySwapMax`: `infinity` or a size (0 allowed: no swap).
- `TasksMax`: `infinity`, a whole percentage from 1% to 100%, or a whole number from 16 to 4194304.
- `OOMPolicy`: `continue` or `stop`. Set, it needs systemd 253 or newer; `check` asks `systemctl --version` and
  refuses an older one with the sentence to remove the key.
- With `person_limits` set, a profile's own `properties` may not name `Slice` or `OOMPolicy` (either would undo
  the person's limits without a word).

A refused value stops `check` (exit 1) and every request (exit 71) with one plain sentence that names the key, the
accepted forms and the value found, for example
`person_limits: MemoryMax must be infinity, a percentage of the machine's memory from 1% to 100%, or a size of at
least 64M such as 8G; found '50 percent'`. DeckTerm asks `check` at start-up, so with isolation on a bad value also stops
DeckTerm's next start ("the launch broker self-check failed"), never a silent run without limits.

The broker's protocol stays 3: nothing the server sends or reads changes, `check --json` keeps exactly its keys, and
a server with an older broker behaves as before (its scopes simply have no person slice, which the doctor shows).

### 2.5 What the Setup doctor shows

A new line, `person-limits`, for owners and administrators with isolation on. It reads what systemd has in force,
not the configuration: `systemctl list-units` for the running `deckterm-u*.slice` and `deckterm-tmuxsrv-*.scope`
units, then `systemctl show` for their limits and their slice (both work without root).

- ok: "per-person limits in force for 3 people: CPU weight 100, slowed above 6.3 GiB, ended above 7.9 GiB, at most
  6371 processes" (the values systemd worked out for this machine); when people's values differ, each uid's.
- ok: "no person has a running session under isolation; the limits are read back here once someone starts one".
- warning: "2 people's tmux servers run outside their person slice, without per-person limits" (they were started by
  an older broker, or the configuration has no `person_limits`); they get the limits when that person's tmux server
  next starts (after all their sessions end, or a revocation).
- warning: a person slice with neither a memory nor a process ceiling.
- warning: systemd could not be asked.

### 2.6 What a person sees at a limit

- **CPU weight:** nothing breaks; when the machine is busy their programs run slower, never slower than an equal
  share.
- **MemoryHigh:** their programs slow down while the kernel takes memory back; nothing is ended.
- **MemoryMax:** the kernel ends one of their programs, normally the biggest; the shell prints `Killed`. With
  `OOMPolicy=continue` their terminals and their tmux server keep running. If the biggest program is the tmux server
  itself (unlikely: it holds the scrollback), all their terminals end.
- **TasksMax:** starting one more process fails; the shell says `fork: Resource temporarily unavailable` (or
  `retry: Resource temporarily unavailable`). Opening a new terminal or a file operation can fail the same way until
  they end something; nothing running is ended.
- Other colleagues see none of this.

### 2.7 What this does not cover

- Programs a person starts outside DeckTerm (an SSH login, cron, `systemd-run --user`) run in their own
  `user-<uid>.slice` and are not in these limits.
- A tmux server started by an older broker stays in `system.slice` until it next starts.
- Disk space and disk speed (`IOWeight`) are not limited.
- GPU (section 2.2).
- Sessions do not survive a reboot, and neither do the runtime settings; both start fresh.

## 3. Tests

- Broker, from Python through `backend/broker-person-limits.test.ts` (no root): the validation (every property, the
  ranges, unknown keys, a non-object block, MemoryHigh above MemoryMax, profiles naming `Slice` or `OOMPolicy`), the
  canonical values, the `set-property` and `systemd-run` argument lists for each unit kind, the refusal when
  `set-property` fails, `check` refusing a bad value and an old systemd, and an unchanged argument list without the
  block. The shipped `broker.json` validates, and the installer's merge keeps an administrator's block.
- Doctor: the parsing of `systemctl` answers and each line of section 2.5.
- Two-accounts suite in CI (`scripts/isolation-e2e/`, root, real systemd): alice's tmux server runs in
  `deckterm-u<uid>.slice` with `OOMPolicy=continue`, and that slice has the four limits in force (read back with
  `systemctl show`); a `broker.json` with a refused value makes `check` fail with the sentence. Unproven until CI
  runs them.
