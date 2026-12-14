#!/usr/bin/env bun
// The root helper of per-user isolation (docs/install-dedicated-server.md,
// section 7): three programs that the root step copies to
// /usr/local/lib/deckterm/ and the settings file /etc/deckterm/broker.json,
// which the helper's installer rewrites with the service account's user id.
// The helper lives outside the release, so an upgrade does not change it. This
// is the one reading of it that both the installer (scripts/install.ts) and
// the upgrade (scripts/upgrade.sh, through the command below) use.
//
//   bun --no-env-file --no-install scripts/root-helper-check.ts compare <release's scripts/broker folder>
//     [--installed <folder>] [--settings <file>] [--owner-uid <user id>]
//
// compare prints one line, "<state> <whose> [names]", made only of fixed words
// and names from ROOT_HELPER_PROGRAMS (nothing read from a file is printed):
//   whose: this (the helper's settings file names this account as its service
//     account), other (it names another account) or unknown (the file is
//     missing, unreadable or not what the helper's installer writes);
//   state: fits, differs or missing as readRootHelper says; "-" when the helper
//     is not this account's (then nothing is compared);
//   names: with differs, the programs that differ.
// Exit 0 with that line; 3 when the release's copy cannot be read (the folder
// given, or any of its three programs: nothing was compared); 2 for a wrong
// command line.
// The release's files are only read and hashed, never run. What is checked
// about links: the last step of every path read (each program, the settings
// file) is never a link, and the installed programs' folder itself must be a
// real folder; a link among the folders above them is followed. This reading
// only prints; what root runs is checked by the root step's own walk and by
// the helper itself.

import { createHash } from "node:crypto";
import { constants } from "node:fs";
import { lstat, open, type FileHandle } from "node:fs/promises";
import { isAbsolute, join } from "node:path";
import { BROKER_INSTALLED_FILES } from "../backend/services/broker-client";

/** The installed programs, in the order the helper's installer copies them.
 *  The server's own list (BROKER_INSTALLED_FILES, kept equal to the helper's
 *  INSTALLED_FILES by backend/broker-version.test.ts), not a copy of it.
 *  broker.json is not among them: the helper's installer rewrites it. */
export const ROOT_HELPER_PROGRAMS: readonly string[] = BROKER_INSTALLED_FILES;
/** Where scripts/broker/install-broker.sh puts the programs. */
export const ROOT_HELPER_DIR = "/usr/local/lib/deckterm";
/** Where scripts/broker/install-broker.sh writes the helper's settings. */
export const ROOT_HELPER_SETTINGS = "/etc/deckterm/broker.json";
/** The program whose absence means the helper is not installed. */
const MAIN_PROGRAM = "deckterm-broker";
const MAX_PROGRAM_BYTES = 16 * 1024 * 1024;
const MAX_SETTINGS_BYTES = 1024 * 1024;

export type RootHelperState =
  | { state: "missing" }
  | { state: "fits" }
  /** differing: names from ROOT_HELPER_PROGRAMS only, in that order. */
  | { state: "differs"; differing: string[] }
  /** The release's own copy could not be read: nothing was compared. */
  | { state: "release-unreadable" };

export type RootHelperOwner = "this" | "other" | "unknown";

export type RootHelperReading = RootHelperState & { owner: RootHelperOwner };

export type RootHelperPaths = {
  /** The installed programs' folder (default ROOT_HELPER_DIR). */
  installedDir?: string;
  /** The helper's settings file (default ROOT_HELPER_SETTINGS); null: not
   *  read, and the owner is "unknown". */
  settingsFile?: string | null;
  /** This release's scripts/broker folder. */
  releaseDir: string;
  /** The account whose helper it should be (the service account). */
  uid: number;
  /** The user id an installed program must belong to: root (0). Test seam
   *  only: a test cannot make a file that belongs to root. */
  ownerUid?: number;
};

/** The modes install-broker.sh gives each program (0755): run by everyone,
 *  written by nobody but the owner. */
const PROGRAM_EXECUTE = 0o111;
const GROUP_OTHERS_WRITE = 0o022;

/** At most max bytes of an open file, read in pieces; null when it holds
 *  more (the cap bounds what is read, not only the size stat saw). */
export async function readBounded(handle: FileHandle, max: number): Promise<Buffer | null> {
  const chunks: Buffer[] = [];
  let total = 0;
  for (;;) {
    const room = max + 1 - total;
    const buffer = Buffer.alloc(Math.min(64 * 1024, room));
    const { bytesRead } = await handle.read(buffer, 0, buffer.length, null);
    if (bytesRead === 0) return Buffer.concat(chunks, total);
    chunks.push(buffer.subarray(0, bytesRead));
    total += bytesRead;
    if (total > max) return null;
  }
}

/** The SHA-256 of a regular file whose last step is not a link (O_NOFOLLOW;
 *  the folders above are followed), or null when it is not one, cannot be
 *  read or is larger than MAX_PROGRAM_BYTES. With owner (an installed
 *  program), also null unless it belongs to that user id, neither group nor
 *  others may write it, and owner, group and others may run it. */
async function hashFile(path: string, owner: number | null): Promise<string | null> {
  let handle: FileHandle;
  try {
    handle = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  } catch {
    return null;
  }
  try {
    const info = await handle.stat();
    if (!info.isFile()) return null;
    if (owner !== null) {
      if (info.uid !== owner || (info.mode & GROUP_OTHERS_WRITE) !== 0) return null;
      if ((info.mode & PROGRAM_EXECUTE) !== PROGRAM_EXECUTE) return null;
    }
    const data = await readBounded(handle, MAX_PROGRAM_BYTES);
    return data === null ? null : createHash("sha256").update(data).digest("hex");
  } catch {
    return null;
  } finally {
    await handle.close().catch(() => {});
  }
}

/** Whose helper it is: the settings file's service_uid compared with uid.
 *  The file's last step must not be a link; at most MAX_SETTINGS_BYTES are read. */
export async function readRootHelperOwner(settingsFile: string, uid: number): Promise<RootHelperOwner> {
  let handle: FileHandle;
  try {
    handle = await open(settingsFile, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  } catch {
    return "unknown";
  }
  try {
    const info = await handle.stat();
    if (!info.isFile()) return "unknown";
    const data = await readBounded(handle, MAX_SETTINGS_BYTES);
    if (data === null) return "unknown";
    const value: unknown = JSON.parse(data.toString("utf8"));
    if (!value || typeof value !== "object" || Array.isArray(value)) return "unknown";
    const settings = value as Record<string, unknown>;
    // What install-broker.sh writes: a positive service_uid and a namespace.
    const serviceUid = settings.service_uid;
    if (typeof serviceUid !== "number" || !Number.isSafeInteger(serviceUid) || serviceUid < 1) return "unknown";
    if (typeof settings.namespace !== "string") return "unknown";
    return serviceUid === uid ? "this" : "other";
  } catch {
    return "unknown";
  } finally {
    await handle.close().catch(() => {});
  }
}

/** The installed programs compared with this release's copy. A helper that
 *  is not installed is "missing" (the release's copy is not needed for that);
 *  otherwise, when any of the release's three copies cannot be read, nothing
 *  is compared ("release-unreadable"). */
export async function compareRootHelper(paths: Omit<RootHelperPaths, "settingsFile" | "uid">): Promise<RootHelperState> {
  const installedDir = paths.installedDir ?? ROOT_HELPER_DIR;
  const ownerUid = paths.ownerUid ?? 0;
  const main = await lstat(join(installedDir, MAIN_PROGRAM)).catch((error: NodeJS.ErrnoException) => error);
  if (main instanceof Error) {
    if (main.code === "ENOENT" || main.code === "ENOTDIR") return { state: "missing" };
  }
  const release: string[] = [];
  for (const name of ROOT_HELPER_PROGRAMS) {
    const hash = await hashFile(join(paths.releaseDir, name), null);
    if (hash === null) return { state: "release-unreadable" };
    release.push(hash);
  }
  // The programs' folder itself must be a real folder, not a link to one (a
  // link among the folders above it is followed).
  const folder = await lstat(installedDir).catch(() => null);
  const folderIsReal = folder !== null && folder.isDirectory();
  const differing: string[] = [];
  for (const [index, name] of ROOT_HELPER_PROGRAMS.entries()) {
    const installed = folderIsReal ? await hashFile(join(installedDir, name), ownerUid) : null;
    if (installed === null || installed !== release[index]) differing.push(name);
  }
  return differing.length === 0 ? { state: "fits" } : { state: "differs", differing };
}

/** The whole reading: the programs compared with this release's copy, and
 *  whose helper it is. */
export async function readRootHelper(paths: RootHelperPaths): Promise<RootHelperReading> {
  const settingsFile = paths.settingsFile === undefined ? ROOT_HELPER_SETTINGS : paths.settingsFile;
  const owner = settingsFile === null ? "unknown" : await readRootHelperOwner(settingsFile, paths.uid);
  return { ...(await compareRootHelper(paths)), owner };
}

/** The names as printed: "deckterm-broker, deckterm-capture". */
export function helperNames(differing: readonly string[]): string {
  return differing.filter((name) => ROOT_HELPER_PROGRAMS.includes(name)).join(", ");
}

const USAGE =
  "usage: root-helper-check.ts compare <release's scripts/broker folder> [--installed <folder>] [--settings <file>] [--owner-uid <user id>]";

async function main(argv: string[]): Promise<number> {
  const [command, releaseDir, ...rest] = argv;
  if (command !== "compare" || releaseDir === undefined || !isAbsolute(releaseDir)) {
    console.error(USAGE);
    return 2;
  }
  let installedDir = ROOT_HELPER_DIR;
  let settingsFile = ROOT_HELPER_SETTINGS;
  let ownerUid = 0;
  for (let i = 0; i < rest.length; i += 2) {
    const [option, value] = [rest[i], rest[i + 1]];
    if (value === undefined) {
      console.error(USAGE);
      return 2;
    }
    if (option === "--installed" && isAbsolute(value)) installedDir = value;
    else if (option === "--settings" && isAbsolute(value)) settingsFile = value;
    else if (option === "--owner-uid" && /^[0-9]{1,10}$/.test(value)) ownerUid = Number(value);
    else {
      console.error(USAGE);
      return 2;
    }
  }
  const uid = process.getuid?.() ?? -1;
  const owner = await readRootHelperOwner(settingsFile, uid);
  if (owner !== "this") {
    process.stdout.write("- " + owner + "\n");
    return 0;
  }
  const folder = await lstat(releaseDir).catch(() => null);
  if (!folder || !folder.isDirectory()) {
    console.error("this release's copy of the root helper is not a folder that can be read");
    return 3;
  }
  const reading = await compareRootHelper({ installedDir, releaseDir, ownerUid });
  if (reading.state === "release-unreadable") {
    console.error("this release's copy of the root helper cannot be read");
    return 3;
  }
  const names = reading.state === "differs" ? reading.differing : [];
  process.stdout.write([reading.state, owner, ...names].join(" ") + "\n");
  return 0;
}

if (import.meta.main) {
  process.exit(await main(process.argv.slice(2)));
}
