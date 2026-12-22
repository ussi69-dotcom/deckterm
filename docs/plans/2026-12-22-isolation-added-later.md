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
- `scripts/install-exec.test.ts` holds one assertion of the old answer through the real facts ("a helper that fits,
  or an install without isolation: Nothing to do, exit 0"). That file is outside this slice; its change (the new
  answer through the real facts: exit 1 with the root step and the switch, exit 0 with the switch only, nothing
  written, nothing run as root) is handed over with the slice and must land before the branch merges.

## Not verified

- No run on a real server: the root step and the switch after an install without isolation were not run end to
  end. The order rests on the plan tests and on the existing end-to-end pass of an install with `--isolation`.
- A server whose unit sets `DECKTERM_OS_ISOLATION` in `Environment=` and not in the settings file gets the new
  answer; the switch then says that isolation is already set. Not tried.
