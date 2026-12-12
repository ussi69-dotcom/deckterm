#!/usr/bin/env bun
// install.json for scripts/upgrade.sh and scripts/rollback.sh (installer plan,
// slice 13). The two shell scripts never parse JSON themselves: they ask this
// command, which accepts only the record scripts/install.ts writes
// (validInstallRecord) and prints only values that record checks (a release
// id, two port numbers and the fixed unit name), one per line.
//
//   bun --no-env-file --no-install scripts/install-record.ts read <install.json>
//   bun --no-env-file --no-install scripts/install-record.ts set-version <install.json> <release id>
//   bun --no-env-file --no-install scripts/install-record.ts older <release id> <running release id>
//
// read: prints version, port, candidatePort and unit on four lines; exit 1
//   with one line when the file is missing, a link, not a regular file, not
//   JSON or not the installer's record.
// set-version: after an upgrade or a rollback, writes the record again with
//   only "version" changed: a new 0600 file beside it, then a rename, so a
//   reader sees the old or the new record, never half of one.
// older: exit 0 when both are Semantic Versions and the first is older than
//   the second, exit 1 otherwise (a release id that is not a version, such as
//   a commit-named one, is never "older").

import { constants } from "node:fs";
import { lstat, open, readFile, rename, rm } from "node:fs/promises";
import { basename, dirname, join } from "node:path";
import { validInstallRecord, type InstallRecord } from "./install";

const RELEASE_ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;
/** semver.org 2.0.0, without build metadata (a "+" is not a release id character). */
const SEMVER_PATTERN = /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(-[0-9A-Za-z-]+(\.[0-9A-Za-z-]+)*)?$/;

export class RecordError extends Error {}

/** The installer's record at path, checked; throws RecordError with a plain sentence. */
export async function readInstallRecord(path: string): Promise<InstallRecord> {
  const info = await lstat(path).catch(() => null);
  if (!info) throw new RecordError(path + " does not exist");
  if (info.isSymbolicLink()) throw new RecordError(path + " is a link, not the file the installer writes");
  if (!info.isFile()) throw new RecordError(path + " is not a regular file");
  let value: unknown;
  try {
    value = JSON.parse(await readFile(path, "utf8"));
  } catch {
    throw new RecordError(path + " is not valid JSON");
  }
  if (!validInstallRecord(value)) {
    throw new RecordError(path + " is not a record this installer writes (other keys, another unit or wrong types)");
  }
  return value;
}

/** The lines the shell scripts read: version, port, candidate port, unit. */
export function recordLines(record: InstallRecord): string {
  return [record.version, String(record.port), String(record.candidatePort), record.unit].join("\n") + "\n";
}

/** Rewrites the record with only its version changed (0600, new file, rename). */
export async function setRecordVersion(path: string, version: string): Promise<void> {
  if (!RELEASE_ID_PATTERN.test(version)) throw new RecordError("not a release id");
  const record = await readInstallRecord(path);
  const next: InstallRecord = { ...record, version };
  if (!validInstallRecord(next)) throw new RecordError("the new record would not be valid");
  const temp = join(dirname(path), "." + basename(path) + "." + process.pid + ".new");
  const handle = await open(temp, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW, 0o600);
  try {
    await handle.writeFile(JSON.stringify(next, null, 2) + "\n");
    await handle.sync();
  } catch (error) {
    await handle.close();
    await rm(temp, { force: true });
    throw error;
  }
  await handle.close();
  try {
    await rename(temp, path);
  } catch (error) {
    await rm(temp, { force: true });
    throw error;
  }
}

/** True when both are Semantic Versions and a is older than b. */
export function isOlderVersion(a: string, b: string): boolean {
  if (!SEMVER_PATTERN.test(a) || !SEMVER_PATTERN.test(b)) return false;
  return Bun.semver.order(a, b) < 0;
}

async function main(argv: string[]): Promise<number> {
  const [command, first, second, ...rest] = argv;
  try {
    if (command === "read" && first !== undefined && second === undefined) {
      process.stdout.write(recordLines(await readInstallRecord(first)));
      return 0;
    }
    if (command === "set-version" && first !== undefined && second !== undefined && rest.length === 0) {
      await setRecordVersion(first, second);
      return 0;
    }
    if (command === "older" && first !== undefined && second !== undefined && rest.length === 0) {
      return isOlderVersion(first, second) ? 0 : 1;
    }
  } catch (error) {
    // Only RecordError text is printed: it holds the path and a fixed sentence.
    console.error(error instanceof RecordError ? error.message : "could not read or write the install record");
    return 1;
  }
  console.error("usage: install-record.ts read <install.json> | set-version <install.json> <release id> | older <id> <running id>");
  return 2;
}

if (import.meta.main) {
  process.exit(await main(process.argv.slice(2)));
}
