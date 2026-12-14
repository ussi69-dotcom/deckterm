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
// Exit 0 with that line; 3 when the release's folder given is not a folder
// that can be read (nothing was compared); 2 for a wrong command line.
// The release's files are only read and hashed, never run; a link is never
// followed, neither for an installed program nor for the settings file.

import { createHash } from "node:crypto";
import { constants } from "node:fs";
import { lstat, open } from "node:fs/promises";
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
  | { state: "differs"; differing: string[] };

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

/** The SHA-256 of a regular file reached without following a link at its
 *  last step, or null when it is not one or cannot be read. With owner, also
 *  null unless it belongs to that user id and neither group nor others may
 *  write it. */
async function hashFile(path: string, owner: number | null): Promise<string | null> {
  let handle;
  try {
    handle = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  } catch {
    return null;
  }
  try {
    const info = await handle.stat();
    if (!info.isFile() || info.size > MAX_PROGRAM_BYTES) return null;
    if (owner !== null && (info.uid !== owner || (info.mode & 0o022) !== 0)) return null;
    return createHash("sha256").update(await handle.readFile()).digest("hex");
  } catch {
    return null;
  } finally {
    await handle.close().catch(() => {});
  }
}

/** Whose helper it is: the settings file's service_uid compared with uid. */
export async function readRootHelperOwner(settingsFile: string, uid: number): Promise<RootHelperOwner> {
  let handle;
  try {
    handle = await open(settingsFile, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  } catch {
    return "unknown";
  }
  try {
    const info = await handle.stat();
    if (!info.isFile() || info.size > MAX_SETTINGS_BYTES) return "unknown";
    const value: unknown = JSON.parse(await handle.readFile("utf8"));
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

/** The installed programs compared with this release's copy. */
export async function compareRootHelper(paths: Omit<RootHelperPaths, "settingsFile" | "uid">): Promise<RootHelperState> {
  const installedDir = paths.installedDir ?? ROOT_HELPER_DIR;
  const ownerUid = paths.ownerUid ?? 0;
  const main = await lstat(join(installedDir, MAIN_PROGRAM)).catch((error: NodeJS.ErrnoException) => error);
  if (main instanceof Error) {
    if (main.code === "ENOENT" || main.code === "ENOTDIR") return { state: "missing" };
  }
  // The folder itself must be a real folder: a link there is never followed.
  const folder = await lstat(installedDir).catch(() => null);
  const folderIsReal = folder !== null && folder.isDirectory();
  const differing: string[] = [];
  for (const name of ROOT_HELPER_PROGRAMS) {
    const installed = folderIsReal ? await hashFile(join(installedDir, name), ownerUid) : null;
    const release = await hashFile(join(paths.releaseDir, name), null);
    if (installed === null || release === null || installed !== release) differing.push(name);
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
  const names = reading.state === "differs" ? reading.differing : [];
  process.stdout.write([reading.state, owner, ...names].join(" ") + "\n");
  return 0;
}

if (import.meta.main) {
  process.exit(await main(process.argv.slice(2)));
}
