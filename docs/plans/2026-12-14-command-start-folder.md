# The folder a command is started in (14 December 2026)

## In plain words

DeckTerm's administrator commands are small shell wrappers that start Bun on a script. Bun reads a
configuration file, `bunfig.toml`, from the folder it is started in and runs the programs that file
names before the script. So a person who started one of these commands while standing in a folder that
another person on the machine can write could run that other person's code as the account DeckTerm
runs under. Since this change no wrapper lets Bun read such a file from a folder the caller chose, and
a test keeps it so for wrappers added later. With a release up to 1.0.0-rc.4, start the commands from
your home folder.

A second part came after release 1.0.0-rc.5: the backup command also no longer lets Bun load a `.env`
from that folder (such a file could lower the number of backup sets it keeps and so delete older ones).
The wrapper names its own release's settings file, and the backup reads that one number from it as
data. With a release up to 1.0.0-rc.5, start a hand-run of the backup in the release's folder, as the
guide shows.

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
| `scripts/backup-state.sh` | the same; Bun also loaded a `.env` from that folder | `--config=/dev/null`, for the same reason; after release 1.0.0-rc.5 also `--no-env-file`, and the wrapper names its release's settings file with `--settings-file`, from which the backup reads `DECKTERM_BACKUP_KEEP` as data (below) |
| `scripts/isolation-on.sh` (new in this release) | | changes into the release's folder first |
| `scripts/fresh-install-e2e/run.sh --list` (CI only) | started Bun before its change into the checkout | changes into the checkout first |
| `scripts/upgrade.sh`, `scripts/rollback.sh`, `scripts/root-helper-lines.sh`, `scripts/backup-offhost.sh` | already started every Bun after a change into a release folder (or `/`) | unchanged |

**The backup command and `.env` (after release 1.0.0-rc.5).** Bun also loads a `.env` from the folder
it is started in, and the backup deletes the oldest backup sets beyond the number it keeps
(`DECKTERM_BACKUP_KEEP`), so a `.env` in a folder someone else can write could make a hand-run delete
older local backup sets. The documented hand-run, started in the release's folder whose `.env` is a
link to the settings file, relied on that loading for the number, so `--no-env-file` alone would have
made it keep the default 7. Now:

- The wrapper starts Bun with `--no-env-file` and passes `--settings-file "$REPO_ROOT/.env"`, its own
  release's settings file, in every mode (`--verify` ignores it).
- `scripts/backup-state.ts` reads a settings file only when `--settings-file <absolute path>` names
  one (at most once; a missing value, a second one or a relative path is a usage error, exit 2). It
  never guesses where its release is: the release driver starts its own copy of the tool directly,
  without the option, and passes its settings with `--env-file`, so the driver's backup reads no
  settings file, as before.
- From that file it takes only `DECKTERM_BACKUP_KEEP`, parsed with the project's settings-file parser
  (`backend/env-file.ts`). Nothing else from the file enters the backup's environment, and no value of
  it is printed. The parser is loaded only then, so the release driver's trusted copies of the backup
  and restore tools still need nothing beside them for `--verify` and restore.
- The number is taken, first match wins, from: the `keep` option of `runBackup` (for callers in code;
  the command has no such option), the environment (the timer units set it), the settings file the
  wrapper names, then the default 7. An empty or all-blank value counts as not set in the environment
  and in the file, so the next source applies; before, it kept one set. Every number gets the same
  checks (rounded down, at least 1, so `0` and negative numbers keep one; anything else is 7).
- A named settings file that is missing, unreadable, not UTF-8 text or ends inside an unfinished quoted
  value or a continued line gives no number: the default applies and one line on the error output says
  that the file could not be read for the number. The backup still runs.

A hand-run through the wrapper now keeps the number in the release's settings file from any folder.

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

`backend/backup-state.test.ts`, "the number of backup sets to keep": each case copies the wrapper, the
backup tool and the settings-file parser into a scratch release, takes older backup sets and starts
the wrapper (or the tool directly) once. A `.env` in the starting folder that says 1 deletes nothing the real setting keeps;
the release's settings file sets the number from another folder; the environment wins over the file
and `runBackup`'s option over the environment; a number from the file gets the same checks; a file
that is missing, unreadable, broken (or a release without the parser) gives the default, one line and a
backup; and a stand-in Bun that preloads a probe shows that no other name of the file reaches the
backup's environment, also when the backup is started in the release's own folder. The tool started
directly, as the release driver starts it, reads no `.env` one folder above it; `--verify` through the
wrapper prints what the tool prints; a wrong `--settings-file` is a usage error that backs up and
deletes nothing; and an empty value counts as not set in the environment and in the file.

## Review

One independent review (Codex, text only) of this slice together with the isolation switch's last
round. It accepted the wrapper changes, asked for a positive control in the planted-file cases (there
is one) and named the `.env` of the backup command (above).

## Leads

- The release drivers start Bun in their own release folder by themselves.
- The shipped backup timer units set `DECKTERM_BACKUP_KEEP=7` with `Environment=` and read no
  settings file, so a number written in the settings file applies to hand-runs but not to the daily
  backup. Whether the units should leave the number to the settings file is a separate decision.
