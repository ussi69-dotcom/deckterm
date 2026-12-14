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

A third part, also after release 1.0.0-rc.5: the two release drivers no longer let Bun read either
file from the folder they are started in, or from the folder above a copy of a driver. An upgrade is
run by the driver of the release that is running, so this part holds from the upgrade after the one
that installs it; until then, start a driver from the release's folder.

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
| `scripts/deploy_release.sh`, `scripts/rollback_release.sh` (after release 1.0.0-rc.5) | started the tools they trust in the folder the driver was started in, and the backup and the first install's question about the state folder in the folder above the driver | every trusted tool starts through `run_trusted` (`--no-env-file --config=/dev/null`); the two starts that need the settings keep `--env-file="$shared_env"` and add `--config=/dev/null`; the package install and the trial server stay in the release folder the driver makes; the deploy driver refuses a settings-file path that is not absolute (it is used after changes of folder, and the release's `.env` link is made to it as written) |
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
- **A number that is set but unclear never deletes.** The project's parser keeps a comment after an
  unquoted value, where Bun's own loader dropped it: `DECKTERM_BACKUP_KEEP=30 # monthly` read 30 before
  and is not a number now. Reading that as the default 7 would have deleted 23 sets on the next
  hand-run. So a value that is set, not empty and not a number (in the environment or in the named
  file), and a named settings file that is there but cannot be read or understood (permission, not
  UTF-8 text, an unfinished quoted value, any line that ends in a backslash, no parser beside the
  tool), delete no older
  set in that run; the backup still runs and one line on the error output says why and how to write the
  number. A named file that does not exist means the default 7, with one line.

A hand-run through the wrapper now keeps the number in the release's settings file from any folder.

The service unit starts Bun in the running release (`WorkingDirectory=`). The backup unit has no
`WorkingDirectory=`, so it runs in the service account's home folder, which nobody else can write.

## What is left as it is, and why

- **The package install and the trial server of the release driver** still start in the new release's
  folder. The driver makes that folder itself (it refuses one that exists) and fills it from the release
  it deploys, which runs there anyway. `bun install` runs no preload entry, and `--config=/dev/null`
  would only drop the release's own install settings.
- **The folder a release is deployed from is the release.** `SOURCE_DIR`, or without it the folder the
  driver is started in, is copied and run as the service, so whoever can write it decides what runs,
  with or without a `bunfig.toml`. That is what the driver is for, not something this change can close;
  `deploy/README.md` now says so, and says what the manifest of a release archive checks.
- **The drivers' change takes effect one upgrade late.** `upgrade.sh`, `rollback.sh` and the deploy
  workflow run the driver of the release that is running, so the upgrade that installs the changed
  driver is still run by the old one. The documents that show a driver started by hand
  (`deploy/README.md`, `docs/operations-guide.md`) keep their change into the release's folder first.
- Starting one of the TypeScript files with Bun directly goes around the wrappers; the documents name
  only the wrappers.

## The test

`scripts/start-folder.test.ts`:

1. **A rule over every `scripts/**/*.sh`.** Each line that starts Bun on a script must carry
   `--config=/dev/null` or come after a change into the script's own release folder (a variable
   derived from the script's own path, or `/`), in the same subshell or an enclosing one. The two
   release drivers are held to more: no folder worked out from the driver's own path counts, only the
   release folder the driver makes; every Bun start in them loads no `.env` or names its settings file;
   and a flag counts only as a shell word after the Bun word, not in a comment or a quoted text.
2. **One case per changed wrapper.** The wrapper is started from a scratch folder that holds a
   `bunfig.toml` whose preload writes a marker file. The case first shows that the script's own code
   ran, then that the marker is not there. A control case shows that the same planted file does run
   under a plain Bun start.
3. **The drivers, run whole** (`backend/deploy-release.test.ts`). Each driver (an upgrade, a rollback, a
   first install) is started from a folder with a planted `bunfig.toml` and `.env`, and a copy of the
   driver is started with both planted one folder above it, with a stand-in Bun that records every
   start. The marker never appears, the `.env`'s name reaches no Bun process, and the run ends as a
   control run from an empty folder does.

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

The two parts after release 1.0.0-rc.5 (the backup's number, the release drivers) had one independent
review of their own (Codex, text only). It asked for two things in the drivers, and both are taken in
the way that fits: the folder a release is deployed from is stated as a precondition (above), and a
settings-file path that is not absolute is refused. It doubted that the project's parser reads the
number as Bun's loader did; a probe showed four forms that differ (`30 # monthly` among them), which
became the rule that an unclear number never deletes. It also had the static rule count a flag only
among Bun's own options. Its one re-check confirmed those and kept two points open, and it was right
on both: a number whose line ends in a backslash (Bun's loader kept the backslash and so read no
number, the project's parser reads the number, so the backup would have kept fewer sets than before;
such a file now deletes nothing), and two gaps of the static rule (a second settings file on one
start, a loose spelling). Both were fixed after the re-check, each with cases seen red first, and had
no further outside reading.

## Leads

- The shipped backup timer units set `DECKTERM_BACKUP_KEEP=7` with `Environment=` and read no
  settings file, so a number written in the settings file applies to hand-runs but not to the daily
  backup. Whether the units should leave the number to the settings file is a separate decision.
