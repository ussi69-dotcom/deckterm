# Per-person limits under per-user isolation (audit M7): delivery record

Design: [2026-12-12-per-person-limits-design.md](./2026-12-12-per-person-limits-design.md). Branch
`feature/limits-m7-per-person`, made from `dev` on 12 December 2026. Nothing was installed or changed on any host;
the two-accounts suite has not run these cases yet.

## What was built

- **Root helper** (`scripts/broker/deckterm-broker`). New: `person_limits()` checks the configuration's
  `person_limits` block (allowed names `CPUWeight`, `MemoryHigh`, `MemoryMax`, `MemorySwapMax`, `TasksMax` for
  the slice and `OOMPolicy` for each scope; types, ranges and forms as in design section 2.4) and returns the
  broker's own spelling of each value; `apply_person_limits()` runs `systemctl set-property --runtime
  deckterm-u<uid>.slice …` with a 3 second limit and refuses the request when it fails;
  `check_scope_oom_policy_supported()` makes `check` refuse `OOMPolicy` on systemd older than 253.
  `systemd_run_scope()` takes the person and adds `--slice=deckterm-u<uid>.slice` and the scope properties.
  `do_spawn()` checks the block right after the profile is known and sets the slice's limits right before the
  first scope of the request starts; `do_check()` checks the block (exit 1 with the sentence). Without the block
  every argument list is exactly as before. Protocol stays 3, `check --json` keeps exactly its keys, no new verb.
- **Configuration** (`scripts/broker/broker.json`): the `person_limits` block with the defaults of design section
  2.2.
- **Installer root step** (`scripts/broker/install-broker.sh`): keeps an installed `person_limits` block when it
  writes `/etc/deckterm/broker.json` again; a first install (or a file without the block) gets the release's
  defaults. Its existing `check` at the end now also checks the block.
- **Setup doctor** (`backend/services/person-limits.ts`, wired in `backend/server.ts` next to the other isolation
  lines): the `person-limits` line for owners and administrators with isolation on, read from systemd
  (`systemctl list-units` and `systemctl show`, no root), as in design section 2.5.
- **Tests**: `backend/broker-person-limits.test.ts` (26 cases, registered in `test:unit`), and two cases in
  `scripts/isolation-e2e/alice-bob.e2e.test.ts` (describe "per-person limits").
- **Documents**: `docs/security-model.md` section 9.8 (and one sentence in 9.1), `docs/install-dedicated-server.md`
  section 7 "Limits per person", a `CHANGELOG.md` line under Unreleased, and the design.

## Differences from the design

None in behaviour. One placement detail: the design said the limits are set "before it starts a scope"; the
code sets them right before the request's first `systemd-run`, after the request's own checks, so a request that
is refused for another reason (a bad folder, a tmux value) changes nothing on systemd.

## How the new tests were seen to fail first

`backend/broker-person-limits.test.ts` was written before the code. Run against this branch's copies of the
three broker files taken from `dev` (`git show HEAD:…`), 11 broker and installer cases failed and 2 passed: the
case "without the block a request starts exactly as before" and the case "the request cannot name a slice or a
limit" guard behaviour that already held and must keep holding. The 13 doctor and parsing cases failed because
`backend/services/person-limits.ts` did not exist yet ("Cannot find module"). After the change: 26 pass.

## Not proven

- Nothing here ran against a real systemd as root. That `systemctl set-property --runtime` works on a person
  slice that does not exist yet, that `systemd-run --scope --slice=… --property=OOMPolicy=continue` is accepted on
  systemd 255, that the percentages turn into the expected bytes and task counts, and that the tmux server and
  adoption across a restart behave the same inside a person slice: the two new cases in the two-accounts suite and
  the suite's existing restart, adoption and revocation cases cover these, and they are unproven until CI runs
  them.
- What a person sees at each limit (design section 2.6) is from the systemd and kernel documentation, not
  observed.
- The cost of one extra `systemctl` call per request was not measured.

## Follow-ups (not built)

- If the extra call shows in a measurement: set the slice's limits once per boot (a marker in the broker's
  registry), as weighed in design section 2.1.
- A ceiling for all colleagues together on `deckterm.slice`, and disk speed (`IOWeight`), if the pilot asks.
