# The folder a command is started in (14 December 2026)

## In plain words

DeckTerm's administrator commands are small shell wrappers that start Bun on a script. Bun reads a
configuration file, `bunfig.toml`, from the folder it is started in and runs the programs that file
names before the script. So a person who started one of these commands while standing in a folder that
another person on the machine can write could run that other person's code as the account DeckTerm
runs under. Since this change no wrapper lets Bun read such a file from a folder the caller chose, and
a test keeps it so for wrappers added later. With a release up to 1.0.0-rc.4, start the commands from
your home folder.

## How it was found

The independent review of the isolation switch command (`docs/plans/2026-12-14-isolation-switch-command.md`)
named it for the new wrapper. A probe on Bun 1.3.5, the version `.bun-version` pins, confirmed it, and
the older wrappers were read for the same thing.

What the probe showed:

- a `bunfig.toml` with a `preload` entry in the current folder runs that entry before the script, also
  with `--no-env-file --no-install`;
- started from the release's own folder, or with `--config=/dev/null`, Bun does not read it;
- a `tsconfig.json`, a `package.json` or a `node_modules` folder in the current folder changes nothing
  for a script that lives elsewhere, and Bun does not change `PATH` for a script given by its path.

## What changed

| Script | Before | Now |
|---|---|---|
| `scripts/install.sh` | started Bun in the caller's folder; the installer's children (the release driver among them) inherited that folder | changes into the release's own folder first, so the children run there too; the installer takes no relative path |
| `scripts/doctor.sh` | started Bun in the caller's folder | `--config=/dev/null`; it stays in the caller's folder, so a relative settings-file path keeps its meaning |
| `scripts/backup-state.sh` | the same | `--config=/dev/null`, for the same reason |
| `scripts/isolation-on.sh` (new in this release) | | changes into the release's folder first |
| `scripts/fresh-install-e2e/run.sh --list` (CI only) | started Bun before its change into the checkout | changes into the checkout first |
| `scripts/upgrade.sh`, `scripts/rollback.sh`, `scripts/root-helper-lines.sh`, `scripts/backup-offhost.sh` | already started every Bun after a change into a release folder (or `/`) | unchanged |

The service unit starts Bun in the running release (`WorkingDirectory=`). The backup unit has no
`WorkingDirectory=`, so it runs in the service account's home folder, which nobody else can write.

## What is left as it is, and why

- **The two release drivers** (`scripts/deploy_release.sh`, `scripts/rollback_release.sh`) still start
  Bun in the folder they are started in. Their callers start them in a release folder: `upgrade.sh` and
  `rollback.sh` in the running release, `install.sh` in the release it installs, the deploy workflow in
  the deploy account's home folder. The documents that show them started by hand
  (`deploy/README.md`, `docs/operations-guide.md`) now change into the release's folder first. The
  drivers themselves are the most sensitive scripts of the repository, and the copy that runs in an
  upgrade is the running release's, so a change there is its own slice.
- **`backup-state.sh` and `.env`.** Bun also reads a `.env` from the folder it is started in, and the
  backup takes the number of backup sets to keep (`DECKTERM_BACKUP_KEEP`) from the environment. The
  documented hand-run starts in the release's folder, whose `.env` is a link to the settings file, and
  relies on exactly that. `--no-env-file` alone would make a hand-run keep the default 7 sets and
  delete the rest, so it was not added. The fix that keeps the behaviour: the backup reads that one name
  from the release's own settings file as data, then the wrapper passes `--no-env-file`. Until then a
  `.env` in a folder someone else can write can make a hand-run delete older local backup sets; it runs
  no code and shows nothing. Start the backup from the release's folder, as the guide shows.
- Starting one of the TypeScript files with Bun directly goes around the wrappers; the documents name
  only the wrappers.

## The test

`scripts/start-folder.test.ts`:

1. **A rule over every `scripts/**/*.sh`.** Each line that starts Bun on a script must carry
   `--config=/dev/null` or come after a change into the script's own release folder (a variable
   derived from the script's own path, or `/`), in the same subshell or an enclosing one. The two
   release drivers are named exceptions with their reasons; an exception that covers nothing fails.
2. **One case per changed wrapper.** The wrapper is started from a scratch folder that holds a
   `bunfig.toml` whose preload writes a marker file. The case first shows that the script's own code
   ran, then that the marker is not there. A control case shows that the same planted file does run
   under a plain Bun start.

## Review

One independent review (Codex, text only) of this slice together with the isolation switch's last
round. It accepted the wrapper changes, asked for a positive control in the planted-file cases (there
is one) and named the `.env` of the backup command (above).

## Leads

- The release drivers start Bun in their own release folder by themselves.
- The backup reads its keep count from the release's settings file as data; then `--no-env-file`.
