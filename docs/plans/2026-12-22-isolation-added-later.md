# Per-user isolation added to a server installed without it (delivery record)

Design: [2026-12-22-isolation-added-later-design.md](2026-12-22-isolation-added-later-design.md). Built on
`feature/isolation-added-later`.

## What was built

1. **Installer** (`scripts/install.ts`). In `planInstall`, on an installed server, a run with `--isolation`
   whose settings file can be read and does not set `DECKTERM_OS_ISOLATION=1` goes to the new
   `isolationAddedLater`. The comparison with the running release and the root step for it were taken out of
   `installedHelperLeftover` into `runningReleaseName`, `runningReleaseRootStep`, `runningHelperMisfit` and
   `newerHelperLine`, which both use. The plan type `root-step-needed` has an optional `after` (the lines printed
   after the root step; with it the heading is "has to run first"), and `formatPlan` prints it in place of the
   restart line. New exported sentences: `ISOLATION_TUNNEL_REFUSAL`, `ISOLATION_SUDO_REFUSAL`,
   `HELPER_SERVES_NOBODY`, `ISOLATION_ADDED_LATER_GUIDE`; the new machine's plan uses the first two as well.
2. **Guide** (`docs/install-dedicated-server.md`, section 7). "Add it to a server installed without it".
3. **Docs.** `CHANGELOG.md`, this pair.
4. **End to end in CI.** A sixth fresh-install job, `fresh-install-isolation-later`
   (`bash scripts/fresh-install-e2e/run.sh --isolation-later`, 15 minutes), walks the order of the guide's section
   on a clean machine: the company install with company sign-in and without `--isolation`, the first owner and a
   terminal the owner opens; the installer with `--isolation` from the running release (exit 1, nothing changed,
   the root step for isolation of that release, the switch line and the guide's line); the root-owned copy and the
   root step as printed; the installer again (exit 0, no root step needed); the switch, which names the open
   terminal, and the restart it prints (isolation on, that terminal ended); a colleague's terminal under their own
   Unix account. It runs the same privileged file as the job `fresh-install-isolation`
   (`scripts/fresh-install-e2e/isolation.e2e.test.ts`, steps L01 to L99, `FRESH_INSTALL_E2E=isolation-later`);
   that job's step bodies became named functions both passes call, and its steps, order and limits are unchanged.
   The step list and the readers of the installer's lines are in `scripts/fresh-install-e2e/steps.ts`.

## Tests

- `scripts/install.test.ts`, new describe "per-user isolation added later": a missing helper (the printed lines in
  full), a helper that differs from the running release (also an older kept release's copy, and a tree that differs
  while the running release fits), a helper that fits (also a newer kept release's copy and no running release to
  compare with), programs that fit with a settings file that names nobody, `cloudflare-tunnel`, a
  `NoNewPrivileges` drop-in, a helper of another account, a helper settings file that cannot be read, `--sudo`,
  every refusal at once, the same servers without `--isolation` (exactly the three "Nothing to do" lines, also with
  `--sudo`), and a settings file that switches isolation on or cannot be read (as before).
- Three existing assertions in that file pinned the old answer to `--isolation` on a server without isolation
  ("Nothing to do"); they now expect the new answer.
- Run alone through `tests/unit-gate.sh`: `scripts/install.test.ts`, `scripts/install-guide.test.ts`,
  `scripts/fresh-install-e2e/steps.test.ts`, `scripts/check-release-metadata.test.ts`, `scripts/upgrade.test.ts`,
  `backend/deploy-artifacts.test.ts`; `bun x tsc --noEmit` and `bun run typecheck:scripts`.
- `scripts/install-exec.test.ts`, the installer run through its real facts: the test "a helper that fits, or an
  install without isolation" now also asks for the new answer (exit 1 with the root step and the switch, exit 0
  with the switch only, nothing written, nothing run as root).
- `scripts/fresh-install-e2e/steps.test.ts`, new describe "per-user isolation added later": the step list (ids,
  limits inside the job's 15 minutes), the privileged file defines each L step once and in order and the U steps as
  before, the CI job (runner, timeout, the isolation job's pinned actions), `run.sh --isolation-later` outside CI,
  and the readers against the installer's own output (the plain root step and an install without a switch line,
  the lines the job reads before and after the root step, a switch line of another shape refused).
- The order is walked in CI by the job `fresh-install-isolation-later`.

## Not verified

- No run on a server outside CI: the order is walked only on the CI job's throwaway machine, with a stand-in for
  the company's sign-in and a release built from the commit, not a published one.
- A server whose unit sets `DECKTERM_OS_ISOLATION` in `Environment=` and not in the settings file gets the new
  answer; the switch then says that isolation is already set. Not tried.
