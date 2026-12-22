#!/usr/bin/env bun
// DeckTerm installer (installer plan, slice 8:
// docs/plans/2026-12-12-first-run-and-installer.md and the design's section 3.2).
// Run it through the wrapper, as the account DeckTerm will run under:
//
//   bash scripts/install.sh --guide
//   bash scripts/install.sh --public-origin https://deckterm.example.test \
//     --cf-team <team> --cf-aud <aud tag>
//   bash scripts/install.sh --public-origin https://deckterm.example.test \
//     --entra-tenant <tenant id> --entra-client-id <client id> \
//     --entra-key-file <key path> --entra-cert-file <certificate path>
//   bash scripts/install.sh --uninstall [--purge]
//   bash scripts/install.sh --adopt
//
// The first form asks a few questions and builds the argument list of a new
// install for the person (guided mode, near the end of this file).
// The third form is company sign-in with Microsoft Entra ID (installer slice
// 15): DeckTerm's own company sign-in check (backend/services/oidc-config.ts,
// the one the server runs at start-up) reads the key and certificate before
// anything changes, and again on the written settings file.
//
// It is built in three parts, so each can be tested on its own:
// - gatherFacts() looks at the machine and changes nothing;
// - planInstall(facts, flags) is a pure function: it finds every refusal at
//   once and otherwise returns the list of steps, with what each prints;
// - executePlan() carries a plan out and, when a step fails before the release
//   is live, removes only what this run created.
//
// What it never does (design 3.2, "What the installer must never do"): it
// never overwrites or deletes an existing state folder, database, settings
// file, unit or current link without a named flag; never prints, logs or
// stores the setup token; never runs as root and runs nothing as root except
// the printed root step (with --sudo, after showing it); never binds anything
// but 127.0.0.1 and never touches a firewall; never chooses cloudflare-tunnel
// without --single-tenant, or with isolation; never accepts a placeholder or an
// unknown publish mode; never pipes a downloaded script into a shell; never
// writes a fixed path in /tmp; refuses a port, state folder or unit that is in
// use; and never copies a secret into install.json, a release folder or its
// output. Its output names the port, the unit and the URL, never another value
// of the settings file.

import { constants, type Stats } from "node:fs";
import { createHash } from "node:crypto";
import {
  access,
  chmod,
  copyFile,
  lstat,
  mkdir,
  open,
  readFile,
  readdir,
  readlink,
  realpath,
  rm,
  rmdir,
  stat,
  unlink,
} from "node:fs/promises";
import type { FileHandle } from "node:fs/promises";
import { basename, delimiter, dirname, isAbsolute, join, normalize, resolve } from "node:path";
import { parseEnvFile, writeEnvFileUpdates } from "../backend/env-file";
import {
  PUBLISH_MODES,
  validateStartupConfig,
  type StartupProblem,
} from "../backend/startup-config";
import { SECRET_NAME_PATTERN, isPlaceholderValue } from "../backend/doctor-rules";
import { TMUX_MINIMUM, isBelowTmuxMinimum, parseTmuxVersion } from "../backend/tmux-version";
import { OIDC_CALLBACK_PATH, nodeOidcFileAccess, validateOidcConfig, type OidcFileAccess } from "../backend/services/oidc-config";
import { ROOT_HELPER_DIR, ROOT_HELPER_SETTINGS, compareRootHelper, helperNames, readRootHelperOwner, type RootHelperOwner, type RootHelperState } from "./root-helper-check";

// ── Fixed names ──────────────────────────────────────────────────────────

export const UNIT_NAME = "deckterm.service";
export const BACKUP_SERVICE = "deckterm-backup.service";
export const BACKUP_TIMER = "deckterm-backup.timer";
/** The drop-in the installer writes for the backup unit when the state folder
 *  is not the default ~/.deckterm that the shipped backup unit assumes. */
export const BACKUP_DROP_IN = "deckterm-backup.service.d/state-folder.conf";
/** The packages the root step installs from the distribution, exactly. */
export const ROOT_PACKAGES = ["tmux", "curl", "rsync"] as const;
/** What shared/install.json holds (design 3.2 item 1), and nothing else. */
export const INSTALL_RECORD_KEYS = [
  "version",
  "port",
  "candidatePort",
  "unit",
  "publishMode",
  "tmuxPath",
  "installedAt",
  "backupInstalled",
  "createdFiles",
] as const;
/** How long --uninstall waits for a running backup to finish once the backup
 *  timer is stopped (hardening slice H1, review C7). */
export const BACKUP_WAIT_MS = 60_000;
/** What shared/uninstalled.json holds after a plain --uninstall: enough for
 *  --uninstall --purge to know the host was this installer's, and no secret. */
export const UNINSTALLED_RECORD_KEYS = ["unit", "stateKept", "settingsKept", "uninstalledAt"] as const;
/** The example root-owned copy of the release for the root step with
 *  --isolation (the installer never makes it; a person does). */
export const ROOT_OWNED_RELEASE_EXAMPLE = "/usr/local/src/deckterm";
/** The GitHub repository the releases are published in (scripts/upgrade.sh
 *  downloads from the same one). */
export const RELEASE_REPOSITORY = "ussi69-dotcom/deckterm";
/** The command that switches per-user isolation on once the first owner
 *  exists (scripts/isolation-on.sh): run from the running release, as the
 *  service account. The installer's last lines name it. */
export const ISOLATION_ON_COMMAND = "bash ~/apps/deckterm/current/scripts/isolation-on.sh";
/** The installer's last step for an install with --isolation (without its
 *  number). */
export function isolationSwitchStep(): string {
  return (
    "Per-user isolation: once the first owner exists, run " + ISOLATION_ON_COMMAND +
    " as this account. It checks what DeckTerm checks at start-up with isolation on, writes DECKTERM_OS_ISOLATION=1 and prints the restart (DeckTerm refuses isolation while nobody owns the server)."
  );
}
/** Where the printed root step copies the one root script without --isolation. */
export const ROOT_SCRIPT_COPY = "/root/deckterm-install-root.sh";
/** The publish modes the installer sets up. nginx, local and direct sign
 *  nobody in on their own (backend/startup-config.ts), so they are not offered;
 *  nginx comes only with company sign-in (COMPANY_SIGN_IN_MODE, slice 15). */
export const INSTALLER_MODES = ["cloudflare-access", "cloudflare-tunnel"] as const;
/** Company sign-in (installer slice 15): the publish mode it uses. DeckTerm
 *  sits behind the company's TLS reverse proxy on the same machine, as the
 *  company sign-in design documents (section 7). */
export const COMPANY_SIGN_IN_MODE = "nginx";
/** The company sign-in options, each with where the administrator gets the
 *  value (docs/install-dedicated-server.md, section 8). */
export const COMPANY_SIGN_IN_OPTIONS = [
  ["entraTenant", "--entra-tenant", "the Directory (tenant) ID from the Overview page of DeckTerm's app registration in the Microsoft Entra admin center; the company's Entra administrator sends it (install guide 8.2)"],
  ["entraClientId", "--entra-client-id", "the Application (client) ID from the same Overview page; the company's Entra administrator sends it (install guide 8.2)"],
  ["entraKeyFile", "--entra-key-file", "the full path of the private key you make on this server, as this account, with the install guide's openssl command (8.3); give the path, never the key itself"],
  ["entraCertFile", "--entra-cert-file", "the full path of the certificate made by that same openssl command; the Entra administrator uploads this file to the app registration (install guide 8.3)"],
] as const;
/** Which installer option a company sign-in setting comes from, so a problem
 *  that DeckTerm's own check names by setting is shown by option. */
const COMPANY_SIGN_IN_SETTING_OPTION: Record<string, string> = {
  DECKTERM_OIDC_TENANT_ID: "--entra-tenant",
  DECKTERM_OIDC_ISSUER: "--entra-tenant",
  DECKTERM_OIDC_CLIENT_ID: "--entra-client-id",
  DECKTERM_OIDC_CLIENT_KEY_FILE: "--entra-key-file",
  DECKTERM_OIDC_CLIENT_CERT_FILE: "--entra-cert-file",
  DECKTERM_OIDC_REDIRECT_URI: "--public-origin",
  TRUSTED_ORIGINS: "--public-origin",
};
const ENTRA_ISSUER_ORIGIN = "https://login.microsoftonline.com";
/** A key or certificate path: absolute, characters that systemd and Bun read
 *  the same way, so a pasted key (spaces, dashes and all) is never a path. */
const SIGN_IN_FILE_PATTERN = /^\/[A-Za-z0-9._\/-]+$/;
const LOWER_CASE_GUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
/** Ports tried, in order, when --port is not given. */
export const SERVICE_PORTS = Array.from({ length: 27 }, (_, i) => 4173 + i);
/** The same ports as a range, as the refusal and the guide name it. */
export const SERVICE_PORT_RANGE = SERVICE_PORTS[0] + "-" + SERVICE_PORTS.at(-1);
export const CANDIDATE_PORTS = Array.from({ length: 27 }, (_, i) => 4273 + i);
/** Why the root step with --isolation must run from a root-owned copy of the
 *  release. scripts/install-root.sh refuses with the same sentence. */
export const ISOLATION_ROOT_COPY =
  "per-user isolation installs programs that root will run, so the root step must run from a copy of the release that only root can write: fetch the release as root into a root-owned folder (for example /usr/local/src/deckterm), check it there, and run that copy's scripts/install-root.sh with the same arguments";
/** Account names the root step accepts; the root script uses the same pattern. */
export const ACCOUNT_PATTERN = /^[a-z_][a-z0-9_-]{0,31}$/;
const RELEASE_ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;
/** The state folder goes into the settings file and, with --with-backup, into
 *  a unit drop-in, so it is kept to characters both read the same way. */
const STATE_DIR_PATTERN = /^\/[A-Za-z0-9._\/-]+$/;
/** What DeckTerm writes into its state folder when it runs (the release
 *  driver's own list): any of them shows an earlier install. */
export const STATE_FILE_NAMES = [
  "deckterm.db",
  "deckterm.db-wal",
  "deckterm.db-shm",
  "deckterm.db-journal",
  "bootstrap-token",
  "state-owner.lock.sqlite",
  "runtime.json",
  "backups",
  "tmux",
] as const;
const BUN_INSTALL_DOC = "https://bun.com/docs/installation";

// ── Types ────────────────────────────────────────────────────────────────

export type InstallFlags = {
  mode: "install" | "uninstall" | "adopt";
  publicOrigin?: string;
  publishMode?: string;
  cfTeam?: string;
  cfAud?: string;
  port?: string;
  allowedRoots?: string;
  ownerEmail?: string;
  stateDir?: string;
  singleTenant: boolean;
  isolation: boolean;
  withBackup: boolean;
  sudo: boolean;
  purge: boolean;
  /** --purge only: the state folder's path as the person typed it back. */
  typedPath?: string | null;
  /** Company sign-in (installer slice 15). Any of them chooses the profile. */
  entraTenant?: string;
  entraClientId?: string;
  /** Paths only: the installer never takes a key as a value. */
  entraKeyFile?: string;
  entraCertFile?: string;
};

export type ToolName = "systemctl" | "loginctl" | "flock" | "rsync" | "ss" | "curl" | "sudo";

export type StateFolderFacts = {
  /** Absolute path as given (or the default), not resolved through links. */
  path: string;
  kind: "missing" | "folder" | "not-a-folder";
  /** Entries of STATE_FILE_NAMES found in it. */
  deckTermFiles: string[];
  /** Number of entries in it (0 for missing, null when it cannot be read). */
  entries: number | null;
};

/** An existing folder the installer uses: it must be this account's own, a
 *  real folder, not writable by group or others (the unit folder may be
 *  writable by the account's own primary group), and readable. */
export type FolderFacts = {
  path: string;
  role: "state" | "deployRoot" | "shared" | "unitDir";
  kind: "missing" | "folder" | "link" | "not-a-folder";
  uid: number | null;
  /** The folder's group (only the unit folder's matters). */
  gid: number | null;
  mode: number | null;
  readable: boolean;
};

export type InstallFacts = {
  euid: number;
  uid: number;
  /** The account's primary group. */
  gid: number;
  user: string;
  home: string;
  platform: string;
  systemd: boolean;
  userManager: boolean;
  bun: { path: string; version: string | null };
  pinnedBunVersion: string | null;
  tmux: { path: string | null; versionOutput: string | null };
  tools: Record<ToolName, string | null>;
  linger: boolean;
  needrestartInstalled: boolean;
  /** The root helper of per-user isolation as installed on this server
   *  (scripts/root-helper-check.ts). gatherFacts always sets it; a plan test
   *  that leaves it out describes a server with no helper installed. */
  helper?: HelperFacts;
  listeningPorts: number[];
  xdgRuntimeDir: string;
  /** The tree to install (this checkout or an unpacked release). */
  sourceDir: string;
  releaseId: string | null;
  /** Round 4: the release has the VERSION file the published release archive
   *  carries (a checkout has none). gatherFacts always sets it; plan tests
   *  that leave it out describe a checkout. */
  publishedRelease?: boolean;
  /** A checkout's package.json version: the name scripts/build-release.ts
   *  gives its archive (deckterm-<version>.tar.gz). gatherFacts sets it. */
  packageVersion?: string | null;
  /** The settings file as systemd reads it, when it exists. Values are used
   *  for --adopt and --uninstall and are never printed. */
  settings: Record<string, string> | null;
  existing: {
    settingsFile: boolean;
    installRecord: boolean;
    currentLink: boolean;
    previousLink: boolean;
    /** null: the folder exists but cannot be read. */
    releases: number | null;
    contracts: number | null;
    unitFile: boolean;
    /** The user manager knows a unit of this name (from any folder). */
    unitKnown: boolean;
    backupService: boolean;
    backupTimer: boolean;
    backupDropIn: boolean;
    /** shared/uninstalled.json, left by a plain --uninstall. */
    uninstalledRecord: boolean;
  };
  /** The state folder this run would use: --state-dir, the settings file's
   *  DECKTERM_STATE_DIR (adopt, uninstall), or ~/.deckterm. */
  state: StateFolderFacts;
  /** Allowed roots from --allowed-roots (or the home folder) that exist. */
  existingRoots: string[];
  /** Drop-in files of the unit that set NoNewPrivileges to true. */
  noNewPrivilegesDropIns: string[];
  /** The state folder, the deploy root, its shared folder and the unit folder. */
  folders: FolderFacts[];
  /** Real paths (every link followed), null when the path does not exist. */
  realPaths: {
    state: string | null;
    releasesDir: string | null;
    current: string | null;
    previous: string | null;
    /** Hardening slice H1, review C6: the database file and the settings file. */
    database?: string | null;
    settings?: string | null;
    /** Which of the three could not be resolved, for a reason other than "does not exist". */
    unresolved?: Array<{ what: string; code: string }>;
  };
  /** install.json as read and checked; null when there is none. createdFiles
   *  is null (or left out) for a record from an older installer, which did
   *  not list the files it created (hardening slice H1, review C5). */
  record: { valid: boolean; backupInstalled: boolean; createdFiles?: CreatedFile[] | null } | null;
  /** Hardening slice H1, review C3: the account's primary group is private to
   *  it (see groupIsPrivate). gatherFacts always sets it; only plan tests
   *  written before H1 leave it out, and then the earlier rule applies. */
  primaryGroupPrivate?: boolean;
  /** Hardening slice H1, review C4: refusals for folders above the state
   *  folder, the release folders and the shared folder that another account
   *  could change, and the rule the executor checks again before it removes
   *  anything. gatherFacts always sets them; only plan tests leave them out. */
  ancestorProblems?: string[];
  ancestorGuard?: AncestorGuard;
  /** F2 of the independent review: for ROOT_SCRIPT_SOURCE and each of
   *  UNIT_SOURCES, the refusal line when another account could change it,
   *  else null. gatherFacts always sets it; only plan tests leave it out. */
  sourceProblems?: Record<string, string | null>;
  /** Round 3, R2: what another account could change in the whole release
   *  the driver copies. gatherFacts sets it for install and --adopt. */
  releaseTree?: ReleaseTreeProblems;
  /** uninstalled.json as read and checked; null when there is none. */
  uninstalled: { valid: boolean } | null;
  /** Installer slice 15: what DeckTerm's own company sign-in check
   *  (validateOidcConfig, the server's start-up check) said about the values
   *  the installer would write, with the real key and certificate files.
   *  gatherFacts sets it when the company sign-in options are complete and
   *  well-formed; a plan without it never treats the files as checked. */
  companySignIn?: { problems: StartupProblem[] } | null;
  /** Installer slice 15, fix round 1: where the key, the certificate and the
   *  folders they must stay out of really are (every link followed), and
   *  whether key and certificate are one file (same device and inode, so a
   *  hard link counts). gatherFacts sets it for the company profile; the plan
   *  never prints these resolved paths. */
  companySignInFiles?: CompanySignInFiles | null;
};

/** The root helper compared with two copies of it: this tree's (the release
 *  this run would install) and, on a server with a running release, that
 *  release's (the one the helper must fit now). */
export type HelperFacts = {
  /** Whose helper it is: its settings file names this account (this), another
   *  one (other), or cannot tell (unknown: no file, or not what the helper's
   *  installer writes). Left out: unknown. */
  owner?: RootHelperOwner;
  source: RootHelperState;
  /** null when the current link does not lead to a release folder. */
  running: { state: RootHelperState; releaseId: string | null; published: boolean } | null;
};

export type CompanySignInFiles = {
  key: string | null;
  cert: string | null;
  sourceDir: string;
  deployRoot: string;
  stateDir: string;
  sameFile: boolean;
};

export type Layout = {
  deployRoot: string;
  releasesDir: string;
  currentLink: string;
  previousLink: string;
  sharedDir: string;
  settingsFile: string;
  installRecord: string;
  uninstalledRecord: string;
  contractsDir: string;
  unitDir: string;
  unitFile: string;
  backupService: string;
  backupTimer: string;
  backupDropIn: string;
  bun: string;
};

export function layoutFor(home: string): Layout {
  const deployRoot = join(home, "apps", "deckterm");
  const sharedDir = join(deployRoot, "shared");
  const unitDir = join(home, ".config", "systemd", "user");
  return {
    deployRoot,
    releasesDir: join(deployRoot, "releases"),
    currentLink: join(deployRoot, "current"),
    previousLink: join(deployRoot, "previous"),
    sharedDir,
    settingsFile: join(sharedDir, ".env"),
    installRecord: join(sharedDir, "install.json"),
    uninstalledRecord: join(sharedDir, "uninstalled.json"),
    contractsDir: join(sharedDir, "schema-contracts"),
    unitDir,
    unitFile: join(unitDir, UNIT_NAME),
    backupService: join(unitDir, BACKUP_SERVICE),
    backupTimer: join(unitDir, BACKUP_TIMER),
    backupDropIn: join(unitDir, BACKUP_DROP_IN),
    bun: join(home, ".bun", "bin", "bun"),
  };
}

export type InstallRecord = {
  version: string;
  port: number;
  candidatePort: number;
  unit: string;
  publishMode: string;
  tmuxPath: string;
  installedAt: string;
  /** The installer installed the backup pair (and its drop-in, if any). */
  backupInstalled: boolean;
  /** Each file this installer created, so --uninstall removes only those and
   *  only while unchanged (hardening slice H1, review C5). The plan leaves it
   *  empty; the executor fills it in as it creates the files. */
  createdFiles: CreatedFile[];
};

/** A file the installer created: enough to recognise it later. */
export type CreatedFile = { path: string; size: number; sha256: string };

/** Hardening slice H1, review C4: what a folder above a path the installer
 *  writes or removes must be. Owned by root or this account (uid), not
 *  writable by others, and writable by its group only when that group is
 *  privateGid (the account's private primary group, or null). trusted is a
 *  test seam: folders accepted as they are (the temporary folder a test runs
 *  in); the command line passes none. home: the account's home folder, used
 *  only to word the advice for a folder that is not this account's
 *  (aboveFolderFix); the check ignores it. */
export type AncestorGuard = { uid: number; privateGid: number | null; trusted: string[]; home?: string };

export type Action =
  | { kind: "mkdir"; path: string; mode: number }
  | {
      kind: "settings";
      path: string;
      values: Record<string, string>;
      host: string;
      port: number;
      /** Installer slice 15, fix round 1: set for the company sign-in profile.
       *  The executor then requires the written file to switch sign-in on with
       *  exactly these values and runs DeckTerm's sign-in check on it, whatever
       *  the file itself says. */
      companySignIn?: CompanySignInExpected;
    }
  | { kind: "copy"; from: string; to: string; mode: number }
  | { kind: "write"; path: string; content: string; mode: number }
  | {
      kind: "run";
      argv: string[];
      env?: Record<string, string>;
      /** Undo when a later step fails (before the release is live). */
      undo?: string[];
      /** A failure is reported and the run goes on (uninstall). */
      lenient?: boolean;
      /** The release is live once this step succeeded. */
      commits?: boolean;
      /** For "systemctl --user is-active <unit>": the unit must be inactive
       *  (inactive, failed or unknown), or the run stops here. */
      expectInactive?: string;
      /** With expectInactive: ask again once a second, at most this long,
       *  before stopping (review C7: a backup that just started). */
      waitMs?: number;
    }
  | { kind: "record"; path: string; record: InstallRecord }
  | {
      kind: "remove";
      path: string;
      what: "file" | "link" | "tree" | "empty-folder";
      /** The state folder: checked again before anything runs and right
       *  before the delete (real path, owner, and still the settings file's). */
      verifyState?: { settingsFile: string; uid: number };
      /** Remove the file only when install.json lists it as created by the
       *  installer (recorded) and it is unchanged; otherwise keep it and say
       *  so (hardening slice H1, review C5). */
      created?: { recorded: CreatedFile | null };
    }
  | { kind: "remove-candidates"; sharedDir: string };

export type Step = { title: string; action: Action };

/** What the company sign-in profile must have written (fix round 1). */
export type CompanySignInExpected = { tenantId: string; clientId: string; issuer: string; redirectUri: string };

export type RootStep = {
  /** The command the administrator runs, as an argument list (without sudo). */
  argv: string[];
  /** The same command as one line, with sudo, as printed. */
  display: string;
  /** What it does, one line each (exactly what the root script does). */
  does: string[];
  /** Why it is needed now. */
  missing: string[];
  /** The command lines printed for a person: without --isolation, copy the
   *  one script to /root and run the copy; with it, the root-owned copy's. */
  personLines: string[];
  /** With --isolation only: ISOLATION_ROOT_COPY, printed before the command. */
  note?: string;
  /** With --isolation only: the commands that make that root-owned copy
   *  (rootOwnedCopyCommands), printed after the note. */
  copyLines?: string[];
  /** With --isolation only: whether copyLines download a published release
   *  (false: a checkout, nothing to download). */
  copyPublished?: boolean;
};

export type InstallPlan =
  | { status: "refused"; refusals: string[]; rootStep: RootStep | null }
  | { status: "nothing-to-do"; lines: string[] }
  /** installed: on a server that is already installed, the lines printed
   *  before the root step (what is left for an administrator). after: on
   *  such a server that does not use isolation yet, run with --isolation, the
   *  lines printed after the root step (the switch) in place of the restart
   *  line; the heading above the root step then says "first". */
  | { status: "root-step-needed"; rootStep: RootStep; installed?: string[]; conditional?: boolean; after?: string[] }
  | {
      status: "ready";
      mode: InstallFlags["mode"];
      steps: Step[];
      finalLines: string[];
      rootStep: RootStep | null;
      /** Checked again before each removal and each undo (review C4). */
      guard?: AncestorGuard;
    };

// ── Small pure helpers ───────────────────────────────────────────────────

/** Characters the installer never writes into the settings file. systemd and
 *  Bun's own reader (the release driver's trial start) do not read them the
 *  same way: Bun expands $NAME even inside single quotes and cuts an unquoted
 *  value at " #". None of the installer's settings needs them. */
export function forbiddenCharacter(value: string): string | null {
  if (value.includes("$")) return '"$"';
  if (value.includes("`")) return "a backtick";
  if (value.includes("'")) return "a single quote";
  if (value.includes('"')) return "a double quote";
  if (value.includes("\\")) return "a backslash";
  if (/[\r\n]/.test(value)) return "a line break";
  if (/\s#/.test(value)) return '" #" (a space before #)';
  if (/[\0-\x1f\x7f]/.test(value)) return "a control character";
  return null;
}

function tilde(path: string, home: string): string {
  if (path === home) return "~";
  return path.startsWith(home + "/") ? "~" + path.slice(home.length) : path;
}

function shellWord(word: string): string {
  return /^[A-Za-z0-9_./:=@%+,-]+$/.test(word) ? word : "'" + word.replace(/'/g, "'\\''") + "'";
}

function pickPort(preferred: number[], used: Set<number>): number | null {
  for (const port of preferred) if (!used.has(port)) return port;
  return null;
}

function inside(path: string, folder: string): boolean {
  return path === folder || path.startsWith(folder.endsWith("/") ? folder : folder + "/");
}

/** Refusals for existing folders the installer uses (review C3). The state
 *  folder is a value of the settings file, so it is not named by path. */
function folderRefusals(facts: InstallFacts): string[] {
  const out: string[] = [];
  for (const f of facts.folders) {
    if (f.kind === "missing") continue;
    const name = f.role === "state" ? "the state folder" : tilde(f.path, facts.home);
    if (f.kind === "link") out.push(name + " is a link; DeckTerm uses only a real folder there");
    else if (f.kind === "not-a-folder") {
      if (f.role !== "state") out.push(name + " exists and is not a folder");
    } else {
      if (f.uid !== facts.uid) out.push(name + " is not owned by this account");
      if (f.mode !== null && f.role === "unitDir") {
        // Ubuntu gives an account's folders the group write bit, with the
        // account's own private group, so that is accepted for the unit
        // folder and the folders above it up to the home folder; any other
        // group, a primary group that is not private (hardening slice H1,
        // review C3), or everyone, is not. ACLs are not read.
        if ((f.mode & 0o002) !== 0) out.push(name + " can be written by others; make it private (chmod o-w)");
        if ((f.mode & 0o020) !== 0 && f.gid !== facts.gid) {
          out.push(name + " can be written by a group other than this account's own; make it private (chmod g-w)");
        } else if ((f.mode & 0o020) !== 0 && facts.primaryGroupPrivate === false) {
          out.push(
            name + " can be written by this account's primary group, but that group is not private to this account (another account is a member of it or has it as its primary group); make the folder private (chmod g-w " + name + ")",
          );
        }
      } else if (f.mode !== null && (f.mode & 0o022) !== 0) {
        // The state folder, ~/apps/deckterm and its shared folder hold secrets
        // or code the service runs, and the installer creates them private.
        out.push(name + " can be written by group or others; make it private (chmod go-w)");
      }
      if (!f.readable) out.push(name + " cannot be read by this account");
    }
  }
  return out;
}

/** The state folder lies inside something a plain --uninstall deletes: the
 *  release folders, or the target of the current or previous link (review C6). */
function stateInReleases(facts: InstallFacts, layout: Layout): boolean {
  const state = facts.realPaths.state ?? facts.state.path;
  const places = [layout.releasesDir, facts.realPaths.releasesDir, facts.realPaths.current, facts.realPaths.previous];
  return places.some((place) => place !== null && inside(state, place));
}

/** Hardening slice H1, review C6: the database file and the settings file
 *  must not be links into what a plain --uninstall deletes either, and none
 *  of the three may have a real path that cannot be read. */
function releaseLinkRefusals(facts: InstallFacts, layout: Layout): string[] {
  const out: string[] = [];
  const places = [layout.releasesDir, facts.realPaths.releasesDir, facts.realPaths.current, facts.realPaths.previous];
  const within = (real: string | null | undefined) => typeof real === "string" && places.some((place) => place !== null && inside(real, place));
  const where = "inside the release folders or inside a release that the current or previous link points to, which --uninstall deletes";
  if (within(facts.realPaths.database)) {
    out.push("the database file (deckterm.db in the state folder) is a link to a file " + where + "; put the database itself in the state folder first; nothing was changed");
  }
  if (within(facts.realPaths.settings)) {
    out.push("the settings file " + tilde(layout.settingsFile, facts.home) + " is a link to a file " + where + "; put the file itself there first; nothing was changed");
  }
  for (const u of facts.realPaths.unresolved ?? []) {
    out.push("the real path of " + u.what + " cannot be read (" + u.code + "), so the installer cannot tell whether --uninstall would delete it; nothing was changed");
  }
  return out;
}

const STATE_IN_RELEASES =
  "the state folder lies inside the release folders or inside a release that the current or previous link points to, which --uninstall deletes; move the state out (and change DECKTERM_STATE_DIR) first; nothing was changed";

/** install.json as this installer writes it: exactly its keys, this unit,
 *  sane types (review C5). */
export function validInstallRecord(value: unknown): value is InstallRecord {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const r = value as Record<string, unknown>;
  // A record from before hardening slice H1 has no createdFiles; it is still
  // read, and then no backup file counts as the installer's (review C5).
  const keys = Object.keys(r).sort().join();
  const older = INSTALL_RECORD_KEYS.filter((key) => key !== "createdFiles").sort().join();
  if (keys !== [...INSTALL_RECORD_KEYS].sort().join() && keys !== older) return false;
  if ("createdFiles" in r && !validCreatedFiles(r.createdFiles)) return false;
  const port = (v: unknown) => Number.isInteger(v) && (v as number) >= 1 && (v as number) <= 65535;
  return (
    r.unit === UNIT_NAME &&
    typeof r.version === "string" && RELEASE_ID_PATTERN.test(r.version) &&
    port(r.port) && port(r.candidatePort) &&
    typeof r.publishMode === "string" && Object.hasOwn(PUBLISH_MODES, r.publishMode) &&
    typeof r.tmuxPath === "string" && isAbsolute(r.tmuxPath) &&
    typeof r.installedAt === "string" && !Number.isNaN(Date.parse(r.installedAt)) &&
    typeof r.backupInstalled === "boolean"
  );
}

function validCreatedFiles(value: unknown): value is CreatedFile[] {
  return (
    Array.isArray(value) &&
    value.every(
      (f) =>
        f && typeof f === "object" && !Array.isArray(f) &&
        Object.keys(f).sort().join() === "path,sha256,size" &&
        typeof f.path === "string" && isAbsolute(f.path) &&
        Number.isInteger(f.size) && f.size >= 0 &&
        typeof f.sha256 === "string" && /^[0-9a-f]{64}$/.test(f.sha256),
    )
  );
}

/** Hardening slice H1, review C3: whether the group gid is private to the
 *  account, read from the local group and account files (/etc/group and
 *  /etc/passwd). Private means: the group is listed there, no other account is
 *  named as its member, the account itself is listed, and no other account
 *  has the group as its primary group. A directory service (LDAP, SSSD) is
 *  not asked, so a group or an account only it knows is not seen: a group not
 *  listed locally is never private. */
export function groupIsPrivate(gid: number, user: string, groupText: string, passwdText: string): boolean {
  let listed = false;
  for (const line of groupText.split("\n")) {
    const f = line.split(":");
    if (f.length < 4 || f[2] !== String(gid)) continue;
    listed = true;
    if (f[3]!.split(",").map((m) => m.trim()).some((m) => m !== "" && m !== user)) return false;
  }
  if (!listed) return false;
  let self = false;
  for (const line of passwdText.split("\n")) {
    const f = line.split(":");
    if (f.length < 7) continue;
    if (f[0] === user) self = true;
    else if (f[3] === String(gid)) return false;
  }
  return self;
}

/** Hardening slice H1, review C4 (and F1 of the independent review): the
 *  first folder that another account could change on the way to dir, or
 *  null. The path is walked one name at a time from "/": each folder passed
 *  through is checked and entered; a link is read and its target walked in
 *  its place (an absolute target from "/", a relative one from the folder that
 *  holds the link, which has just been checked), so every folder actually
 *  passed through is checked, not only the written path and the final one.
 *  More than MAX_LINKS links is a refusal (a loop). Only "does not exist" ends
 *  the walk quietly (the rest will be created); any other error is a refusal. */
export async function unsafeFolderAbove(dir: string, guard: AncestorGuard): Promise<{ dir: string; why: string } | null> {
  const found = await findUnsafeFolderAbove(dir, guard);
  return found ? { dir: found.dir, why: found.why } : null;
}

/** A folder found by the walk below: mine says whether it belongs to this
 *  account, which only the advice reads (aboveFolderFix). */
export type UnsafeFolder = { dir: string; why: string; mine: boolean };

/** The walk of unsafeFolderAbove, which also says whose the folder it found
 *  is. What it refuses, and when, is unsafeFolderAbove's. */
async function findUnsafeFolderAbove(dir: string, guard: AncestorGuard): Promise<UnsafeFolder | null> {
  const rule = (d: string, info: Stats): UnsafeFolder | null => {
    if (guard.trusted.includes(d)) return null;
    const mine = info.uid === guard.uid;
    if (!info.isDirectory()) return { dir: d, why: "is not a folder", mine };
    if (info.uid !== 0 && info.uid !== guard.uid) return { dir: d, why: "belongs to another account", mine };
    if ((info.mode & 0o002) !== 0) return { dir: d, why: "can be written by other accounts", mine };
    if ((info.mode & 0o020) !== 0 && info.gid !== guard.privateGid) {
      return { dir: d, why: "can be written by its group, which is not this account's private group", mine };
    }
    return null;
  };
  const look = async (d: string): Promise<{ info: Stats; code: null } | { info: null; code: string }> => {
    try {
      return { info: await lstat(d), code: null };
    } catch (err) {
      return { info: null, code: (err as NodeJS.ErrnoException)?.code ?? "error" };
    }
  };
  const root = await look("/");
  if (!root.info) return { dir: "/", why: "cannot be checked (" + root.code + ")", mine: false };
  const atRoot = rule("/", root.info);
  if (atRoot) return atRoot;
  let current = "/";
  let links = 0;
  const pending = resolve(dir).split("/").filter(Boolean);
  while (pending.length > 0) {
    const name = pending.shift()!;
    if (name === ".") continue;
    if (name === "..") {
      current = dirname(current); // a folder already checked on the way in
      continue;
    }
    const next = current === "/" ? "/" + name : current + "/" + name;
    const seen = await look(next);
    if (!seen.info) {
      if (seen.code === "ENOENT") return null; // not there yet: nothing below it to swap
      return { dir: next, why: "cannot be checked (" + seen.code + ")", mine: false };
    }
    const info = seen.info;
    if (info.isSymbolicLink()) {
      if (++links > MAX_LINKS) return { dir: next, why: "leads through more than " + MAX_LINKS + " links (a loop of links)", mine: info.uid === guard.uid };
      const read = await readLinkTarget(next);
      if (read.target === null) return { dir: next, why: read.why, mine: info.uid === guard.uid };
      const target = read.target;
      if (target.startsWith("/")) current = "/";
      pending.unshift(...target.split("/").filter(Boolean));
      continue;
    }
    const problem = rule(next, info);
    if (problem) return problem;
    current = next;
  }
  return null;
}

/** What lies below a folder another account could change, for the advice:
 *  the release being installed, the state folder, or the folders DeckTerm
 *  keeps in the home folder (~/apps/deckterm). */
export type AboveSubject = "release" | "state" | "home";

/** The advice for a folder on the way that another account could change
 *  (a trial install on 13 December 2026 was told "chmod o-w /tmp", which
 *  would break the machine's shared temporary folder). chmod is suggested
 *  only for a folder that belongs to this account. Any other folder is never
 *  to be changed: the advice is to put what lies below it somewhere only this
 *  account can write. null: a folder of this account with another problem,
 *  for which the caller's own advice stands. The check itself is not here. */
export function aboveFolderFix(found: UnsafeFolder, subject: AboveSubject, home?: string): string | null {
  if (found.mine) {
    // A path in a command for a person to copy is one shell word (review round 2).
    if (found.why === "can be written by other accounts") return "chmod o-w " + shellWord(found.dir);
    if (found.why.startsWith("can be written by its group")) return "chmod g-w " + shellWord(found.dir);
    return null;
  }
  const leave = "; leave " + found.dir + " as it is (it is not this account's folder)";
  if (home !== undefined && inside(home, found.dir)) {
    return (
      "this account's home folder lies under " + found.dir + " too, and DeckTerm keeps its releases and settings there, " +
      "so install as an account whose home folder does not" + (subject === "release" ? ", and unpack the release in that home folder" : "") + leave
    );
  }
  if (subject === "release") {
    return "unpack the release in a folder that only this account can write, for example in its home folder, and run its installer from there" + leave;
  }
  if (subject === "state") {
    return "put the state folder (--state-dir) in a folder that only this account can write, for example in its home folder" + leave;
  }
  return "DeckTerm keeps these folders in ~/apps/deckterm, so install as an account whose home folder holds only folders of its own on the way there" + leave;
}

/** The kernel's own limit on links followed in one path. */
const MAX_LINKS = 40;

/** A link's target, read as bytes (round 3, R1): a target that is not valid
 *  UTF-8 would be read lossily as text and then point somewhere else than it
 *  does for the kernel, so it is refused. */
async function readLinkTarget(path: string): Promise<{ target: string; why: null } | { target: null; why: string }> {
  let bytes: Buffer;
  try {
    bytes = await readlink(path, { encoding: "buffer" });
  } catch (err) {
    return { target: null, why: "is a link that cannot be read (" + ((err as NodeJS.ErrnoException)?.code ?? "error") + ")" };
  }
  const text = bytes.toString("utf8");
  if (!Buffer.from(text, "utf8").equals(bytes)) return { target: null, why: "is a link whose target is not plain text (not valid UTF-8)" };
  return { target: text, why: null };
}

/** What the release driver does not copy (scripts/deploy_release.sh, its
 *  rsync --exclude list; a test keeps the two the same). A name without a "/"
 *  matches an entry of that name at any depth; one with a "/" matches a path
 *  that ends with it, as rsync reads it. */
export const RELEASE_EXCLUDES = [
  ".git",
  ".github",
  ".worktrees",
  ".env",
  ".env.local",
  ".env.development",
  ".env.production",
  ".env.test",
  "node_modules",
  "tests/node_modules",
  "tests/test-results",
  "playwright-report",
  "blob-report",
  "test-results",
] as const;

function excludedFromRelease(rel: string): boolean {
  const base = rel.slice(rel.lastIndexOf("/") + 1);
  return RELEASE_EXCLUDES.some((pattern) => (pattern.includes("/") ? rel === pattern || rel.endsWith("/" + pattern) : base === pattern));
}

export type ReleaseTreeProblems = {
  /** How many files, folders or links another account could change. */
  count: number;
  /** The first few of them, each with the command that fixes it. */
  problems: Array<{ path: string; why: string; fix: string }>;
  /** One command that fixes the usual case for the whole release, or null. */
  fixAll: string | null;
};

/** Round 3, R2: the release driver copies the whole release (except
 *  RELEASE_EXCLUDES) and the service runs it, so no other account may be able
 *  to change any of it. The folders above the release are walked first
 *  (unsafeFolderAbove); then every entry: a folder or a regular file must be
 *  owned by root or this account, not writable by others, and writable by its
 *  group only when that group is the account's private one; a link must stay
 *  inside the release; anything else, and any error (also "does not exist":
 *  the entry was just listed), is a problem. */
export async function unsafeReleaseTree(sourceDir: string, guard: AncestorGuard, user: string, keep = 5): Promise<ReleaseTreeProblems> {
  const out: ReleaseTreeProblems = { count: 0, problems: [], fixAll: null };
  const whys = new Set<string>();
  const add = (path: string, why: string, fix?: string) => {
    out.count++;
    whys.add(why);
    if (out.problems.length < keep) out.problems.push({ path, why, fix: fix ?? releaseFix(path, why, user) });
  };
  const above = await findUnsafeFolderAbove(sourceDir, guard);
  if (above) {
    add(above.dir, above.why, aboveFolderFix(above, "release", guard.home) ?? undefined);
    return out;
  }
  const ownerMode = (info: Stats): string | null => {
    if (info.uid !== 0 && info.uid !== guard.uid) return "belongs to another account";
    if ((info.mode & 0o002) !== 0) return "can be written by other accounts";
    if ((info.mode & 0o020) !== 0 && info.gid !== guard.privateGid) return "can be written by its group, which is not this account's private group";
    return null;
  };
  const top = resolve(sourceDir);
  const realTop = await realpath(top).catch(() => top);
  const folders = [""];
  while (folders.length > 0) {
    const rel = folders.shift()!;
    const dir = rel ? join(top, rel) : top;
    let names: string[];
    try {
      names = (await readdir(dir)).sort();
    } catch (err) {
      add(dir, "cannot be listed (" + ((err as NodeJS.ErrnoException)?.code ?? "error") + ")");
      continue;
    }
    for (const name of names) {
      const childRel = rel ? rel + "/" + name : name;
      if (excludedFromRelease(childRel)) continue;
      const path = join(dir, name);
      let info: Stats;
      try {
        info = await lstat(path);
      } catch (err) {
        // It was just listed: gone, or a name that does not read back, cannot be vouched for.
        add(path, "cannot be checked (" + ((err as NodeJS.ErrnoException)?.code ?? "error") + ")");
        continue;
      }
      if (info.isSymbolicLink()) {
        const read = await readLinkTarget(path);
        if (read.target === null) {
          add(path, read.why);
          continue;
        }
        const real = await realpath(path).then(
          (p) => ({ p, code: null as string | null }),
          (err: NodeJS.ErrnoException) => ({ p: null as string | null, code: err?.code ?? "error" }),
        );
        if (real.code && real.code !== "ENOENT") add(path, "is a link that cannot be resolved (" + real.code + ")");
        // Both as written (rsync copies the link as it is, so the copy follows
        // the same names) and, when it resolves, where the kernel ends up.
        else if (!inside(resolve(dir, read.target), top) || (real.p !== null && !inside(real.p, realTop))) add(path, "is a link that leads out of the release");
        continue;
      }
      if (info.isDirectory()) {
        const problem = ownerMode(info);
        if (problem) add(path, problem);
        folders.push(childRel);
      } else if (info.isFile()) {
        const problem = ownerMode(info);
        if (problem) add(path, problem);
      } else {
        add(path, "is not a file, folder or link (a socket, pipe or device)");
      }
    }
  }
  const all: string[] = [];
  if (whys.has("belongs to another account")) all.push("sudo chown -R " + shellWord(user) + " " + shellWord(top));
  if (whys.has("can be written by other accounts")) all.push("chmod -R o-w " + shellWord(top));
  if ([...whys].some((w) => w.startsWith("can be written by its group"))) all.push("chmod -R g-w " + shellWord(top));
  out.fixAll = all.length ? all.join(" && ") : null;
  return out;
}

function releaseFix(path: string, why: string, user: string): string {
  const word = shellWord(path);
  if (why === "can be written by other accounts") return "chmod o-w " + word;
  if (why.startsWith("can be written by its group")) return "chmod g-w " + word;
  if (why === "belongs to another account") return "have root run: chown " + shellWord(user) + " " + word;
  if (why.startsWith("is a link")) return "remove the link: rm " + word;
  if (why.startsWith("is not a file")) return "remove it: rm " + word;
  return "make it readable by this account, or remove it";
}

/** The refusal lines for a release that another account could change
 *  (round 3, R2), leaving out a path another refusal already names. */
function releaseTreeRefusals(facts: InstallFacts, refusals: string[]): void {
  const tree = facts.releaseTree;
  if (!tree || tree.count === 0) return;
  let named = 0;
  for (const p of tree.problems) {
    if (refusals.some((line) => line.includes(p.path + " " + p.why))) {
      named++;
      continue;
    }
    refusals.push(
      "the release you install from is not safe: " + p.path + " " + p.why +
        "; the release driver copies the whole release and the service runs it, so another account could change it. Fix: " + p.fix + "; nothing was changed",
    );
  }
  if (named === tree.count) return;
  refusals.push(
    "the release you install from has " + tree.count + " file" + (tree.count === 1 ? "" : "s") + ", folder" + (tree.count === 1 ? "" : "s") +
      " or link" + (tree.count === 1 ? "" : "s") + " that another account could change" +
      (tree.count > tree.problems.length ? " (the first " + tree.problems.length + " are listed above)" : "") +
      (tree.fixAll ? "; to fix the usual case for the whole release at once: " + tree.fixAll : "") + "; nothing was changed",
  );
}

/** Hardening slice H1, F2 of the independent review: a file the installer
 *  copies or runs as root, or installs as a unit, must be a regular file
 *  (not a link) owned by root or this account, not writable by others, and
 *  writable by its group only when that group is the account's private one;
 *  and no other account may change a folder on the way to it. */
export async function unsafeSourceFile(path: string, guard: AncestorGuard): Promise<{ path: string; why: string; fix?: string } | null> {
  const above = await findUnsafeFolderAbove(dirname(path), guard);
  if (above) {
    // A folder that is not this account's gets its own advice (aboveFolderFix);
    // for a folder of this account sourceRefusal's advice stands.
    const fix = above.mine ? null : aboveFolderFix(above, "release", guard.home);
    return fix ? { path: above.dir, why: above.why, fix } : { path: above.dir, why: above.why };
  }
  let info: Stats;
  try {
    info = await lstat(path);
  } catch (err) {
    return { path, why: "cannot be checked (" + ((err as NodeJS.ErrnoException)?.code ?? "error") + ")" };
  }
  if (!info.isFile()) return { path, why: "is not a regular file (a link or something else)" };
  if (info.uid !== 0 && info.uid !== guard.uid) return { path, why: "belongs to another account" };
  if ((info.mode & 0o002) !== 0) return { path, why: "can be written by other accounts" };
  if ((info.mode & 0o020) !== 0 && info.gid !== guard.privateGid) {
    return { path, why: "can be written by its group, which is not this account's private group" };
  }
  return null;
}

/** The files of the release the installer copies or runs as root (the root
 *  step without --isolation reads nothing else from the tree) and the unit
 *  sources it installs, relative to the release folder (review F2). */
export const ROOT_SCRIPT_SOURCE = "scripts/install-root.sh";
export const UNIT_SOURCES = [UNIT_NAME, BACKUP_SERVICE, BACKUP_TIMER].map((name) => "deploy/systemd/" + name);

/** The refusal for an unsafe release file (review F2): which file or
 *  folder, who can write it, and the command that fixes it (problem.fix, when
 *  unsafeSourceFile gives one, for a folder that is not this account's). */
export function sourceRefusal(rel: string, problem: { path: string; why: string; fix?: string }, user: string): string {
  const role = rel === ROOT_SCRIPT_SOURCE ? "the root step copies it and runs it as root" : "the installer installs it as a systemd unit of the service";
  const fix =
    problem.fix ?? (problem.why === "belongs to another account"
      ? "use a release this account owns, or have root run: chown " + shellWord(user) + " " + shellWord(problem.path)
      : problem.why === "can be written by other accounts"
        ? "chmod o-w " + shellWord(problem.path)
        : problem.why.startsWith("can be written by its group")
          ? "chmod g-w " + shellWord(problem.path)
          : "use a release in folders only root and this account can write, with plain files");
  return (
    "the release you install from is not safe: " + problem.path + " " + problem.why + ", and " + rel + " is in it (" + role +
    "), so another account could change it. Fix: " + fix + "; nothing was changed"
  );
}

/** uninstalled.json as a plain --uninstall writes it (review C8). */
export function validUninstalledRecord(value: unknown): boolean {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const r = value as Record<string, unknown>;
  return (
    Object.keys(r).sort().join() === [...UNINSTALLED_RECORD_KEYS].sort().join() &&
    r.unit === UNIT_NAME && r.stateKept === true && r.settingsKept === true &&
    typeof r.uninstalledAt === "string" && !Number.isNaN(Date.parse(r.uninstalledAt))
  );
}

export function rootStepFor(facts: InstallFacts, isolation: boolean, missing: string[]): RootStep {
  const treeScript = join(facts.sourceDir, "scripts", "install-root.sh");
  // With --isolation the root step must run from a root-owned copy of the
  // release, so the command names the example copy, never this tree.
  const script = isolation ? ROOT_OWNED_RELEASE_EXAMPLE + "/scripts/install-root.sh" : treeScript;
  const args = ["--user", facts.user, ...(isolation ? ["--isolation"] : [])];
  const argv = ["bash", script, ...args];
  const does = [
    "install the distribution packages " + ROOT_PACKAGES.join(" "),
    "loginctl enable-linger " + facts.user,
    "write /etc/needrestart/conf.d/deckterm.conf (its text is inside the script)",
  ];
  if (isolation) does.push("run scripts/broker/install-broker.sh --service-user " + facts.user + " (per-user isolation)");
  const display = ["sudo", ...argv].map(shellWord).join(" ");
  // Without --isolation the script needs nothing else from the release, so a
  // person copies that one file where only root can write, reads the copy and
  // runs it: nothing the service account can change runs as root.
  const personLines = isolation ? [display] : rootCopyCommands(treeScript, args).map((argv) => argv.map(shellWord).join(" "));
  const step: RootStep = { argv, display, does, missing, personLines };
  if (isolation) {
    step.note = ISOLATION_ROOT_COPY;
    const published = facts.publishedRelease === true && facts.releaseId !== null;
    step.copyLines = rootOwnedCopyCommands(facts.releaseId, published, facts.packageVersion ?? null);
    step.copyPublished = published;
  }
  return step;
}

/** Without --isolation: copy the one root script to a place only root can
 *  write, then run that copy. These are the two lines printed for a person,
 *  and exactly what --sudo runs (hardening slice H1, review C1), so root never
 *  runs a file the account can still change. */
export function rootCopyCommands(treeScript: string, args: string[]): string[][] {
  return [
    ["sudo", "install", "-o", "root", "-g", "root", "-m", "0700", treeScript, ROOT_SCRIPT_COPY],
    ["sudo", "bash", ROOT_SCRIPT_COPY, ...args],
  ];
}

/** With --isolation: the commands that make the root-owned copy of this
 *  release in ROOT_OWNED_RELEASE_EXAMPLE, as the install guide's section 7
 *  prints them: as root, make the folder, download the release archive and
 *  SHA256SUMS, check the archive, unpack it there (the archive's files belong
 *  to root and are not writable by group or others). The installer never runs
 *  them; a person does. A release that is not a published one (a checkout,
 *  round 4) has nothing to download: the folder, the check and the unpack,
 *  after CHECKOUT_COPY_SENTENCE, with the archive's name scripts/build-release.ts
 *  gives it (archiveVersion, the checkout's package.json version), or a
 *  placeholder when that is not known. */
export function rootOwnedCopyCommands(version: string | null, published: boolean, archiveVersion: string | null = null): string[] {
  const words = (argv: string[]) => argv.map(shellWord).join(" ");
  const folder = [words(["sudo", "install", "-d", "-o", "root", "-g", "root", "-m", "0755", ROOT_OWNED_RELEASE_EXAMPLE]), words(["cd", ROOT_OWNED_RELEASE_EXAMPLE])];
  const check = words(["sudo", "sha256sum", "-c", "SHA256SUMS"]);
  if (!published || version === null) {
    const known = archiveVersion !== null && RELEASE_ID_PATTERN.test(archiveVersion);
    const unpack = known
      ? words(["sudo", "tar", "-xzf", "deckterm-" + archiveVersion + ".tar.gz", "--strip-components=1"])
      : "sudo tar -xzf deckterm-<version>.tar.gz --strip-components=1";
    return [...folder, check, unpack];
  }
  const archive = "deckterm-" + version + ".tar.gz";
  const base = "https://github.com/" + RELEASE_REPOSITORY + "/releases/download/v" + version + "/";
  return [
    ...folder,
    words(["sudo", "curl", "-fLO", base + archive]),
    words(["sudo", "curl", "-fLO", base + "SHA256SUMS"]),
    check,
    words(["sudo", "tar", "-xzf", archive, "--strip-components=1"]),
  ];
}

/** Printed before the copy commands of a release that is not a published one. */
export const CHECKOUT_COPY_SENTENCE =
  "This release is not a published one, so there is nothing to download. For per-user isolation a published release is recommended: its checksum and attestation say who built it. From a checkout (for development), build the release archive and SHA256SUMS as root, with scripts/build-release.ts, from a clone that root owns, never from a build the service account made; put them into that folder, then check and unpack them there:";

/** The command that shows the setup token, as printed. It clears the
 *  environment first: an inherited DECKTERM_STATE_DIR (a DeckTerm terminal
 *  sets one) would win over the settings file. */
export function tokenCommand(layout: Layout, home: string): string {
  return (
    "cd " + tilde(layout.currentLink, home) +
    ' && env -i HOME="$HOME" PATH="$PATH" ' + tilde(layout.bun, home) +
    ' --env-file="$HOME/' + layout.settingsFile.slice(home.length + 1) + '" scripts/setup-token.ts --show'
  );
}

/**
 * Why systemctl --user does not answer for this account, and the shortest way
 * on from where the person stands. On a new server the usual case is an
 * account reached through su or sudo before the root step: nobody is logged
 * in as it and lingering is off, so its systemd does not run yet. The line
 * then names the one command that starts it (the root step runs the same one)
 * and the shell that finds it afterwards. Every case starts with the same
 * words; the fresh-install tests match that start.
 */
export function noUserManagerRefusal(facts: Pick<InstallFacts, "user" | "uid" | "linger" | "xdgRuntimeDir">): string {
  const head = "the account's own systemd (systemctl --user) cannot be reached: ";
  // A name the installer refuses anyway is not put into a command.
  if (!ACCOUNT_PATTERN.test(facts.user)) return head + "log in as the account itself (not through su or sudo)";
  const own = "/run/user/" + facts.uid;
  const login = "log in as " + facts.user + " itself (for example over SSH, not through su or sudo)";
  const loginShell = "a login shell of the account (sudo -iu " + facts.user + ", or su - " + facts.user + ")";
  const elsewhere = facts.xdgRuntimeDir !== own;
  // The value comes from the environment: it is printed back only when it is a plain path.
  const lookedIn = /^\/[A-Za-z0-9._\/-]{0,200}$/.test(facts.xdgRuntimeDir) ? facts.xdgRuntimeDir : "another folder";
  const looksElsewhere = "this shell looks for it in " + lookedIn + " (its XDG_RUNTIME_DIR), not in " + own;
  if (!facts.linger) {
    return (
      head + "it runs only while " + facts.user + " is logged in, or once lingering is on. Either " + login +
      " and run this again; or an administrator turns lingering on (sudo loginctl enable-linger " + facts.user +
      "; the root step does the same), and a few seconds later you run this again from " +
      (elsewhere ? loginShell + ", because " + looksElsewhere : "this shell")
    );
  }
  if (elsewhere) {
    return head + "lingering is on, so it should be running, but " + looksElsewhere + ". Run this again from " + loginShell + ", or " + login;
  }
  return (
    head + "lingering is on, so it should be running. If lingering was turned on a moment ago, wait a few seconds and run this again; otherwise " +
    login + ", or have an administrator look at: systemctl status user@" + facts.uid + ".service"
  );
}

// ── The root helper on an installed server ──────────────────────────────

/** A root helper that is not installed (the sentence from before the helper
 *  was compared with the release's copy). */
export const HELPER_MISSING = "the launch broker for per-user isolation is not installed";

/** Printed after the root step on an installed server: DeckTerm reads the
 *  root helper when it starts, so a root step after the fact needs a restart. */
export const INSTALLED_AFTER_ROOT_STEP =
  'After it has run, restart DeckTerm as this account (systemctl --user restart deckterm.service; people\'s terminals stay), because DeckTerm reads the root helper when it starts. Then this command says "Nothing to do" again.';

/** A helper settings file that is there but cannot be read (re-check P1-1):
 *  nobody can tell whose the helper is. One fixed sentence, in both places. */
export const HELPER_SETTINGS_UNREADABLE =
  "the root helper's settings file (/etc/deckterm/broker.json) exists but this account cannot read it, so the installer cannot tell whose the helper is. An administrator makes it readable as the helper's installer leaves it (the file mode 0644, the folder /etc/deckterm mode 0755), or choose no isolation";

/** A helper whose settings file names another account (review P1-1): one
 *  machine holds one root helper. Nothing read from the file is printed. */
export const HELPER_OTHER_ACCOUNT_NEW =
  "a root helper on this server already serves another account: one machine holds one root helper, so a second DeckTerm with per-user isolation cannot be installed beside it. Choose no isolation (leave out --isolation) or another machine";
export const HELPER_OTHER_ACCOUNT_INSTALLED =
  "a root helper on this server serves another account: one machine holds one root helper, so this DeckTerm cannot use per-user isolation beside it. Choose no isolation (take DECKTERM_OS_ISOLATION=1 out of ~/apps/deckterm/shared/.env and restart deckterm.service) or another machine";
/** This release's copy of the helper cannot be read (review P2-4). */
export const HELPER_RELEASE_UNREADABLE =
  "this release's copy of the root helper (scripts/broker/deckterm-broker, deckterm-capture and deckterm-fs-helper in the folder you install from) cannot be read, so the installer cannot tell whether the root helper on this server is this release's; make those three files readable, or use an unpacked published release";
/** --isolation with the publish mode cloudflare-tunnel: under isolation
 *  DeckTerm does not accept a tunnel's sign-in (isTrustedActorSourceForIsolation). */
export const ISOLATION_TUNNEL_REFUSAL = "cloudflare-tunnel cannot be used with per-user isolation; use cloudflare-access";
/** --sudo with a root step for isolation: only a person can make the
 *  root-owned copy it runs from. */
export const ISOLATION_SUDO_REFUSAL =
  "--sudo cannot run this root step: " + ISOLATION_ROOT_COPY + ". Run it yourself from that copy, then run this installer again without --sudo";
/** --isolation with drop-ins of the unit that set NoNewPrivileges. */
function noNewPrivilegesRefusal(facts: InstallFacts): string {
  return (
    "per-user isolation needs sudo from the service, but a drop-in sets NoNewPrivileges for " + UNIT_NAME + ": " +
    facts.noNewPrivilegesDropIns.map((path) => tilde(path, facts.home)).join(", ") + ". Remove that line or choose no isolation"
  );
}
/** A root helper whose programs fit but whose settings file is missing or
 *  not what its installer writes: it serves nobody yet (the sentence of
 *  scripts/isolation-on.ts, which refuses such a helper). */
export const HELPER_SERVES_NOBODY =
  "the root helper's programs are installed, but its settings file (/etc/deckterm/broker.json) is missing or not the one its installer writes, so it serves nobody yet";
/** The last line of a run with --isolation on an installed server that does
 *  not use isolation yet: where the guide says what to check first. */
export const ISOLATION_ADDED_LATER_GUIDE =
  'Before you switch it on, read docs/install-dedicated-server.md, section 7, "Add it to a server installed without it": what to check first, and what the switch does to the terminals open now.';

/** Whose helper it is (unknown when the facts do not say). */
function helperOwnerOf(facts: InstallFacts): RootHelperOwner {
  return facts.helper?.owner ?? "unknown";
}

/** The helper compared with this tree's copy (none installed when the facts
 *  do not say). */
function helperOf(facts: InstallFacts): RootHelperState {
  return facts.helper?.source ?? { state: "missing" };
}

type RunningRelease = NonNullable<HelperFacts["running"]>;

/** How the plans name the running release. */
function runningReleaseName(running: RunningRelease): string {
  return running.releaseId === null ? "the running release" : "the running release " + running.releaseId;
}

/** The root step for isolation built for the running release: the copy lines
 *  name it; for one that is not published, its archive carries its own id as
 *  the name. */
function runningReleaseRootStep(facts: InstallFacts, running: RunningRelease, missing: string[]): RootStep {
  return rootStepFor({ ...facts, releaseId: running.releaseId, publishedRelease: running.published, packageVersion: running.releaseId }, true, missing);
}

/** Why the root helper does not fit the running release: missing, an older
 *  kept release's copy, or no kept release's copy (older: that release).
 *  null: it fits, it is a newer kept release's copy (which still serves this
 *  release, re-check P1-2), or the running release's own copy cannot be read. */
function runningHelperMisfit(running: RunningRelease): { why: string; older: string | null } | null {
  const state = running.state;
  if (state.state === "missing") return { why: HELPER_MISSING, older: null };
  if (state.state !== "differs" || state.kept?.relation === "newer") return null;
  const release = runningReleaseName(running);
  const older = state.kept?.relation === "older" ? state.kept.release : null;
  return {
    older,
    why:
      older !== null
        ? "the root helper installed on this server is release " + older + "'s copy, older than the copy in " + release + " (" + helperNames(state.differing) + ")"
        : "the root helper installed on this server differs from the copy in " + release + " (" + helperNames(state.differing) + ") and is no kept release's copy",
  };
}

/** The line about a root helper that is a newer kept release's copy. */
function newerHelperLine(running: RunningRelease): string | null {
  const state = running.state;
  if (state.state !== "differs" || state.kept?.relation !== "newer") return null;
  return (
    "The root helper installed on this server is release " + state.kept.release + "'s copy, newer than " + runningReleaseName(running) + "'s (" + helperNames(state.differing) +
    "); it still serves this release, so nothing is needed (the Setup panel's doctor reports files that differ; that needs no action)."
  );
}

/**
 * An installed server whose install uses per-user isolation (the settings
 * file sets DECKTERM_OS_ISOLATION=1, the switch the server itself reads; the
 * option on this command line does not count) and whose root helper does not
 * fit the running release's copy: one thing is left for an administrator, the
 * root step for isolation from a root-owned copy of the running release. The
 * comparison is with the running release, not with this tree, so an installer
 * kept from an older release never asks for an older helper. null: the usual
 * "Nothing to do".
 */
function installedHelperLeftover(facts: InstallFacts, layout: Layout, machineMissing: string[], nothingToDo: string[]): InstallPlan | null {
  if (facts.settings?.DECKTERM_OS_ISOLATION !== "1") return null;
  // A helper that serves another account, or whose settings file cannot be
  // read: a refusal, never a root step that would rewrite settings another
  // account's DeckTerm may use.
  if (helperOwnerOf(facts) === "other") return { status: "refused", refusals: [HELPER_OTHER_ACCOUNT_INSTALLED], rootStep: null };
  if (helperOwnerOf(facts) === "unreadable") return { status: "refused", refusals: [HELPER_SETTINGS_UNREADABLE], rootStep: null };
  const running = facts.helper?.running ?? null;
  if (!running) return null;
  const t = (path: string) => tilde(path, facts.home);
  const release = runningReleaseName(running);
  const state = running.state;
  // The installed helper IS a newer kept release's copy (after a rollback):
  // it still serves this release, nothing is ordered (re-check P1-2).
  const newer = newerHelperLine(running);
  if (newer !== null) return { status: "nothing-to-do", lines: [nothingToDo[0]!, newer, ...nothingToDo.slice(1)] };
  // Fits, or the running release's own copy cannot be read: nothing to say.
  const misfit = runningHelperMisfit(running);
  if (!misfit) return null;
  const { why, older } = misfit;
  const rootStep = runningReleaseRootStep(facts, running, [...machineMissing, why]);
  return {
    status: "root-step-needed",
    rootStep,
    // A helper that is no kept release's copy may be a newer one installed
    // ahead of an upgrade (the safe order): the heading above the root step
    // keeps that condition (formatPlan). An older kept release's copy, and a
    // missing helper, get the plain order.
    ...(state.state === "differs" && older === null ? { conditional: true } : {}),
    installed:
      state.state === "missing"
        ? [
            "DeckTerm is already installed for " + facts.user + " (" + t(layout.installRecord) + "); nothing was changed.",
            "One thing is left for an administrator: this install uses per-user isolation (DECKTERM_OS_ISOLATION in " + t(layout.settingsFile) +
              "), and its root helper is not installed on this server: run the root step below, which installs it from " + release + ". " +
              "DeckTerm's own check reports the same in the Setup panel's doctor and in its log.",
          ]
        : older !== null
          ? [
              "DeckTerm is already installed for " + facts.user + " (" + t(layout.installRecord) + "); nothing was changed. " +
                "This install uses per-user isolation (DECKTERM_OS_ISOLATION in " + t(layout.settingsFile) + "), and " + why + ".",
              "One thing is left for an administrator: run the root step below. DeckTerm's own check reports the same difference in the Setup panel's doctor and in its log.",
            ]
          : [
              "DeckTerm is already installed for " + facts.user + " (" + t(layout.installRecord) + "); nothing was changed. " +
                "This install uses per-user isolation (DECKTERM_OS_ISOLATION in " + t(layout.settingsFile) + "), and " + why + ".",
              "If a newer release's root helper was installed on this server before upgrading to that release (the safe order of docs/install-dedicated-server.md, section 7), " +
                "nothing is needed. Otherwise (the usual case) run the root step below. DeckTerm's own check reports the same difference in the Setup panel's doctor and in its log.",
            ],
  };
}

/**
 * Per-user isolation added later: a run with --isolation on an installed
 * server whose settings file does not switch isolation on. It changes
 * nothing. It refuses what isolation cannot work with (a tunnel's sign-in, a
 * NoNewPrivileges drop-in, a root helper of another account or one whose
 * settings file cannot be read, --sudo for the root step); otherwise it shows
 * the way: the root step for isolation built for the RUNNING release, as
 * installedHelperLeftover builds it, when the helper does not fit that
 * release (exit 1, as every root step left for an administrator), then the
 * switch (scripts/isolation-on.sh) and the guide's section; when the helper
 * fits, the switch and the guide's section only (exit 0, as "Nothing to do").
 */
function isolationAddedLater(facts: InstallFacts, flags: InstallFlags, layout: Layout, machineMissing: string[]): InstallPlan {
  const t = (path: string) => tilde(path, facts.home);
  const refusals: string[] = [];
  if (facts.settings?.DECKTERM_PUBLISH_MODE === "cloudflare-tunnel") refusals.push(ISOLATION_TUNNEL_REFUSAL);
  if (facts.noNewPrivilegesDropIns.length > 0) refusals.push(noNewPrivilegesRefusal(facts));
  const owner = helperOwnerOf(facts);
  // As on a new machine: no root step that would rewrite settings another
  // account's DeckTerm may use.
  if (owner === "other") refusals.push(HELPER_OTHER_ACCOUNT_NEW);
  else if (owner === "unreadable") refusals.push(HELPER_SETTINGS_UNREADABLE);
  const running = owner === "other" || owner === "unreadable" ? null : (facts.helper?.running ?? null);
  const misfit = running ? runningHelperMisfit(running) : null;
  // Programs that fit (or a newer kept release's) whose settings file names
  // nobody: the switch refuses such a helper, so the root step writes it.
  const unclaimed = running !== null && misfit === null && owner === "unknown" && (running.state.state === "fits" || newerHelperLine(running) !== null);
  const why = misfit?.why ?? (unclaimed ? HELPER_SERVES_NOBODY : null);
  const rootStep = running && why !== null ? runningReleaseRootStep(facts, running, [...machineMissing, why]) : null;
  if (rootStep && flags.sudo) refusals.push(ISOLATION_SUDO_REFUSAL);
  if (refusals.length > 0) return { status: "refused", refusals, rootStep };

  const installed = "DeckTerm is already installed for " + facts.user + " (" + t(layout.installRecord) + "); nothing was changed.";
  const off = "Per-user isolation is not switched on in this install (DECKTERM_OS_ISOLATION=1 is not in " + t(layout.settingsFile) + ")";
  if (running && rootStep) {
    return {
      status: "root-step-needed",
      rootStep,
      installed: [
        installed,
        off + ". To add it, an administrator first runs the root step below, which installs the root helper from " + runningReleaseName(running) +
          "; then this account switches isolation on with the command after it.",
      ],
      after: [isolationSwitchStep(), ISOLATION_ADDED_LATER_GUIDE],
    };
  }
  let helper: string;
  if (running === null || running.state.state === "release-unreadable") {
    helper = "; the installer could not compare the root helper on this server with the running release's copy, so the switch below checks it itself.";
  } else {
    const newer = running.state.state === "differs" && running.state.kept?.relation === "newer" ? running.state : null;
    helper = newer
      ? ", and the root helper on this server is release " + newer.kept!.release + "'s copy, newer than " + runningReleaseName(running) + "'s (" + helperNames(newer.differing) +
        "); it still serves this release, so no root step is needed."
      : ", and the root helper on this server is " + (running.releaseId === null ? "the running release's" : "the running release " + running.releaseId + "'s") +
        " copy, so no root step is needed.";
  }
  return { status: "nothing-to-do", lines: [installed, off + helper, isolationSwitchStep(), ISOLATION_ADDED_LATER_GUIDE] };
}

// ── The plan ─────────────────────────────────────────────────────────────

/**
 * The whole decision, without side effects: every refusal at once, or the
 * steps to carry out. Nothing here reads the disk, the clock or the network.
 */
export function planInstall(facts: InstallFacts, flags: InstallFlags, now: Date = new Date(0)): InstallPlan {
  const layout = layoutFor(facts.home);
  const refusals: string[] = [];
  const refuse = (line: string) => refusals.push(line);
  const t = (path: string) => tilde(path, facts.home);

  // Never as root, whatever else is asked.
  if (facts.euid === 0) {
    refuse("this installer never runs as root: run it as the account DeckTerm will run under (the root step is a separate, printed command)");
  }
  if (!ACCOUNT_PATTERN.test(facts.user) || facts.user === "root" || facts.uid === 0) {
    refuse("the account name must be lower-case letters, digits, _ and - (at most 32) and not root; this account cannot be used");
  }
  if (!isAbsolute(facts.home) || facts.home === "/" || normalize(facts.home) !== facts.home) {
    refuse("HOME must be the account's absolute home folder");
  }

  // Flag combinations.
  const settingFlags: Array<[keyof InstallFlags, string]> = [
    ["publicOrigin", "--public-origin"],
    ["publishMode", "--publish-mode"],
    ["cfTeam", "--cf-team"],
    ["cfAud", "--cf-aud"],
    ["port", "--port"],
    ["allowedRoots", "--allowed-roots"],
    ["ownerEmail", "--owner-email"],
    ["stateDir", "--state-dir"],
    ...COMPANY_SIGN_IN_OPTIONS.map(([key, name]) => [key, name] as [keyof InstallFlags, string]),
  ];
  const givenSettingFlags = settingFlags.filter(([key]) => flags[key] !== undefined).map(([, name]) => name);
  if (flags.purge && flags.mode !== "uninstall") refuse("--purge works only together with --uninstall");
  if (flags.mode !== "install" && givenSettingFlags.length > 0) {
    refuse(
      (flags.mode === "adopt" ? "--adopt keeps the existing settings file" : "--uninstall changes no settings") +
        ", so these flags do not apply: " + givenSettingFlags.join(", "),
    );
  }
  if (flags.mode === "uninstall" && (flags.withBackup || flags.sudo || flags.singleTenant || flags.isolation)) {
    refuse("--uninstall takes only --purge");
  }

  // Existing folders it uses must be this account's own and private (review C3).
  for (const line of folderRefusals(facts)) refuse(line);
  // And no other account may change a folder above what it writes or removes
  // (hardening slice H1, review C4).
  for (const line of facts.ancestorProblems ?? []) refuse(line);

  if (flags.mode === "uninstall") return planUninstall(facts, flags, layout, refusals, now);

  // Machine checks shared by install and adopt.
  if (facts.platform !== "linux") refuse("DeckTerm installs on Linux only");
  if (!facts.systemd) refuse("this machine does not run systemd");
  else if (!facts.userManager) {
    refuse(noUserManagerRefusal(facts));
  }
  if (!facts.pinnedBunVersion) refuse("the release has no .bun-version file, so the Bun version cannot be checked");
  else if (facts.bun.version !== facts.pinnedBunVersion) {
    refuse(
      (facts.bun.version ? "Bun " + facts.bun.version + " is installed in ~/.bun" : "Bun is not installed in ~/.bun") +
        ", but DeckTerm needs exactly Bun " + facts.pinnedBunVersion + " there (the service starts ~/.bun/bin/bun). " +
        "Install it as this account (Bun's install script needs unzip: sudo apt-get install -y unzip); the documented command is: curl -fsSL https://bun.com/install | bash -s \"bun-v" +
        facts.pinnedBunVersion + "\" (see " + BUN_INSTALL_DOC + "). The installer never runs it for you.",
    );
  }
  for (const tool of ["flock", "ss"] as const) {
    if (!facts.tools[tool]) refuse(tool + " is missing (packages util-linux and iproute2); install it first");
  }
  if (!facts.tools.systemctl) refuse("systemctl is missing");
  if (facts.tmux.path && facts.tmux.versionOutput !== null) {
    const version = parseTmuxVersion(facts.tmux.versionOutput);
    const minimum = TMUX_MINIMUM.major + "." + TMUX_MINIMUM.minor;
    if (!version) refuse("tmux -V printed something unexpected; DeckTerm needs tmux " + minimum + " or newer");
    else if (isBelowTmuxMinimum(version)) {
      refuse("tmux " + version.text + " is older than " + minimum + ", the oldest version DeckTerm supports");
    }
  }
  if (flags.sudo && !facts.tools.sudo) refuse("--sudo was given but sudo is missing");
  if (facts.releaseId === null || !RELEASE_ID_PATTERN.test(facts.releaseId)) {
    refuse("the release to install has no readable version (package.json or VERSION)");
  }
  if (inside(facts.sourceDir, layout.deployRoot) && flags.mode === "install") {
    refuse("run the installer from a checkout or an unpacked release outside " + t(layout.deployRoot));
  }
  if (flags.isolation && facts.noNewPrivilegesDropIns.length > 0) refuse(noNewPrivilegesRefusal(facts));

  // The root step: what it would fix is not a refusal of its own.
  const rootMissing: string[] = [];
  for (const name of ROOT_PACKAGES) {
    if (name === "tmux" ? !facts.tmux.path : !facts.tools[name]) rootMissing.push(name + " is not installed");
  }
  if (!facts.linger) rootMissing.push("lingering is off for " + facts.user + " (the service would stop at logout and not start at boot)");
  if (!facts.needrestartInstalled) rootMissing.push("the needrestart exemption is not installed");
  // What the root step fixes on an installed server too (see below).
  const machineMissing = [...rootMissing];
  const sourceHelper = helperOf(facts);
  // A helper that serves another account, or a copy of it in this release that
  // cannot be read: refusals, and no root step for isolation is printed.
  const helperBlocks =
    flags.isolation && (helperOwnerOf(facts) === "other" || helperOwnerOf(facts) === "unreadable" || sourceHelper.state === "release-unreadable");
  if (flags.isolation && helperOwnerOf(facts) === "other") refuse(HELPER_OTHER_ACCOUNT_NEW);
  else if (flags.isolation && helperOwnerOf(facts) === "unreadable") refuse(HELPER_SETTINGS_UNREADABLE);
  else if (flags.isolation && sourceHelper.state === "release-unreadable") refuse(HELPER_RELEASE_UNREADABLE);
  else if (flags.isolation && sourceHelper.state === "missing") rootMissing.push(HELPER_MISSING);
  else if (flags.isolation && sourceHelper.state === "differs") {
    rootMissing.push(
      "the root helper installed on this server differs from this release's copy (" + helperNames(sourceHelper.differing) +
        "); the root step replaces it with this release's copy",
    );
  }
  let rootStep = rootMissing.length && !helperBlocks ? rootStepFor(facts, flags.isolation, rootMissing) : null;
  // Review F2: without --isolation the root step copies and runs this tree's
  // root script, so the script must be one only root and this account can
  // change; otherwise neither the printed lines nor --sudo are offered.
  // (With --isolation it runs from a root-owned copy, which it checks itself.)
  const rootScriptProblem = facts.sourceProblems?.[ROOT_SCRIPT_SOURCE] ?? null;
  if (rootStep && !flags.isolation && rootScriptProblem) {
    refuse(rootScriptProblem);
    rootStep = null;
  }
  const unitSourceProblems = (units: string[]) => {
    for (const unit of units) {
      const problem = facts.sourceProblems?.["deploy/systemd/" + unit] ?? null;
      if (problem) refuse(problem);
    }
  };
  // The installer cannot make a root-owned copy of the release; a person does.
  if (rootStep && flags.isolation && flags.sudo) {
    refuse(ISOLATION_SUDO_REFUSAL);
  }

  if (flags.mode === "adopt") {
    if (!facts.existing.unitFile && !facts.existing.unitKnown) unitSourceProblems([UNIT_NAME]);
    return planAdopt(facts, flags, layout, refusals, rootStep, now);
  }

  // A second run on an installed host: nothing to do, nothing written.
  const e = facts.existing;
  const installedParts = [e.installRecord, e.settingsFile, e.currentLink, e.unitFile];
  if (installedParts.every(Boolean)) {
    // Unless the install uses per-user isolation and its root helper does not
    // fit the running release: then that is left for an administrator.
    const nothingToDo = [
      "Nothing to do: DeckTerm is already installed for " + facts.user + " (" + t(layout.installRecord) + ").",
      "To change a setting, edit " + t(layout.settingsFile) + " and run systemctl --user restart " + UNIT_NAME + ".",
      "To remove it: bash scripts/install.sh --uninstall.",
    ];
    // A run with --isolation on a server that does not use it yet: the way
    // to add it (a settings file that cannot be read: as before).
    if (flags.isolation && facts.settings !== null && facts.settings.DECKTERM_OS_ISOLATION !== "1") {
      return isolationAddedLater(facts, flags, layout, machineMissing);
    }
    const leftover = installedHelperLeftover(facts, layout, machineMissing, nothingToDo);
    if (leftover) return leftover;
    return { status: "nothing-to-do", lines: nothingToDo };
  }
  if (e.installRecord) {
    refuse(
      "this host is partly installed: " + t(layout.installRecord) + " exists but " +
        [
          !e.settingsFile && "the settings file",
          !e.currentLink && "the current link",
          !e.unitFile && "the unit file",
        ].filter(Boolean).join(", ") +
        " is missing. Run --uninstall first, or repair it by hand",
    );
  }

  // Review F2: the unit sources it installs.
  unitSourceProblems(flags.withBackup ? [UNIT_NAME, BACKUP_SERVICE, BACKUP_TIMER] : [UNIT_NAME]);
  // Round 3, R2: the release driver copies the whole release (--first-install).
  releaseTreeRefusals(facts, refusals);

  // Nothing of an earlier install may be in the way (all listed at once).
  const found: string[] = [];
  if (e.settingsFile) found.push("the settings file " + t(layout.settingsFile));
  if (e.currentLink) found.push("the current link " + t(layout.currentLink));
  if (e.previousLink) found.push("the previous link " + t(layout.previousLink));
  if (e.releases !== null && e.releases > 0) found.push("release folders in " + t(layout.releasesDir));
  if (e.contracts !== null && e.contracts > 0) found.push("schema contracts in " + t(layout.contractsDir));
  if (e.unitFile) found.push("the unit file " + t(layout.unitFile));
  else if (e.unitKnown) found.push("a unit named " + UNIT_NAME + " that systemd already knows");
  if (flags.withBackup && (e.backupService || e.backupTimer || e.backupDropIn)) found.push("backup unit files in " + t(layout.unitDir));
  if (!e.installRecord) {
    for (const what of found) refuse("found " + what + ": DeckTerm is (or was) installed here. Use --adopt to register it, or --uninstall a host the installer set up; nothing was changed");
  }
  // A folder that cannot be read is never counted as empty (review C3).
  if (e.releases === null) refuse(t(layout.releasesDir) + " cannot be read, so the installer cannot tell whether releases are there");
  if (e.contracts === null) refuse(t(layout.contractsDir) + " cannot be read, so the installer cannot tell whether schema contracts are there");

  // Settings from flags. Any --entra-* option chooses company sign-in
  // (installer slice 15), which runs behind the company's own TLS reverse
  // proxy, so its publish mode is nginx.
  const companySignIn = companySignInChosen(flags);
  const mode = flags.publishMode ?? (companySignIn ? COMPANY_SIGN_IN_MODE : "cloudflare-access");
  const values: Record<string, string> = Object.create(null);
  const checkValue = (flag: string, value: string | undefined): value is string => {
    if (value === undefined) return false;
    const bad = forbiddenCharacter(value);
    if (bad) {
      refuse(flag + " contains " + bad + ", which the installer does not write into the settings file (systemd and Bun read it differently); no DeckTerm setting needs it");
      return false;
    }
    if (isPlaceholderValue(value)) {
      refuse(flag + " still holds an example value (such as your-... or example.com); give the real one");
      return false;
    }
    return true;
  };

  if (companySignIn) {
    if (mode !== COMPANY_SIGN_IN_MODE) {
      refuse(
        "company sign-in runs behind your own TLS reverse proxy on this server (publish mode " + COMPANY_SIGN_IN_MODE + "), so --publish-mode " +
          (Object.hasOwn(PUBLISH_MODES, mode) && mode !== "" ? mode : "with that value") +
          " cannot be combined with it: leave --publish-mode out, or leave out the --entra-* options",
      );
    }
  } else if (!Object.hasOwn(PUBLISH_MODES, mode) || mode === "") {
    refuse("unknown publish mode for --publish-mode; the installer sets up " + INSTALLER_MODES.join(" or ") + " (and " + COMPANY_SIGN_IN_MODE + " with company sign-in, the --entra-* options)");
  } else if (!(INSTALLER_MODES as readonly string[]).includes(mode)) {
    refuse(
      "the installer sets up " + INSTALLER_MODES.join(" or ") + "; publish mode " + mode + " cannot sign anybody in on its own" +
        (mode === COMPANY_SIGN_IN_MODE ? " (with company sign-in it can: give the --entra-* options)" : ""),
    );
  }
  if (mode === "cloudflare-tunnel" && !companySignIn) {
    if (!flags.singleTenant) {
      refuse("cloudflare-tunnel trusts an e-mail header the tunnel adds, so it is for one person only: add --single-tenant to choose it, or use cloudflare-access");
    }
    if (flags.isolation) refuse(ISOLATION_TUNNEL_REFUSAL);
  }

  if (flags.publicOrigin === undefined) {
    refuse("--public-origin is required: the https address people open, such as https://deckterm.example.test");
  } else if (checkValue("--public-origin", flags.publicOrigin)) {
    const originProblem = publicOriginProblem(flags.publicOrigin);
    if (originProblem) refuse(originProblem);
    else values.TRUSTED_ORIGINS = flags.publicOrigin;
  }
  let signInExpected: CompanySignInExpected | null = null;
  if (companySignIn) {
    // Installer slice 15: one sign-in method per DeckTerm (company sign-in
    // design, section 7); the first owner comes only from the setup token.
    const cloudflare = [flags.cfTeam !== undefined && "--cf-team", flags.cfAud !== undefined && "--cf-aud"].filter(Boolean);
    if (cloudflare.length > 0) {
      refuse(
        cloudflare.join(" and ") + " belong to Cloudflare Access, which cannot be combined with company sign-in (the --entra-* options): one DeckTerm uses exactly one sign-in method. Leave out one or the other",
      );
    }
    if (flags.ownerEmail !== undefined) {
      refuse("--owner-email does not work with company sign-in: the first owner is made only with the one-time setup token, because an e-mail address must never be the key to the owner role");
    }
    if (flags.singleTenant) {
      refuse("--single-tenant is for cloudflare-tunnel (one person) and does not apply to company sign-in; the Entra app's own \"single tenant\" setting is made in Entra (install guide 8.2)");
    }
    const signIn = companySignInSettings(flags, { home: facts.home, sourceDir: facts.sourceDir, stateDir: facts.state.path, real: facts.companySignInFiles ?? null });
    for (const line of signIn.refusals) refuse(line);
    if (signIn.values) {
      // DeckTerm's own check of these values and of the key and certificate
      // files (gatherFacts ran it; the plan itself reads no file).
      if (!facts.companySignIn) {
        refuse("DeckTerm's company sign-in check did not run on these values, so the key and certificate files are unchecked; nothing was changed");
      } else {
        for (const problem of facts.companySignIn.problems) {
          if (problem.level !== "error") continue;
          refuse((COMPANY_SIGN_IN_SETTING_OPTION[problem.key] ?? "company sign-in (" + problem.key + ")") + ": " + problem.problem + " Fix: " + problem.fix);
        }
      }
      Object.assign(values, signIn.values);
      signInExpected = {
        tenantId: signIn.values.DECKTERM_OIDC_TENANT_ID!,
        clientId: signIn.values.DECKTERM_OIDC_CLIENT_ID!,
        issuer: signIn.values.DECKTERM_OIDC_ISSUER!,
        redirectUri: signIn.values.DECKTERM_OIDC_REDIRECT_URI!,
      };
    }
    values.CF_ACCESS_REQUIRED = "0";
  } else if (mode === "cloudflare-access") {
    if (flags.cfTeam === undefined) refuse("--cf-team is required for cloudflare-access: the Cloudflare Zero Trust team name");
    else if (checkValue("--cf-team", flags.cfTeam)) {
      if (!/^[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?$/.test(flags.cfTeam)) refuse("--cf-team must be the team name: lower-case letters, digits and -");
      else values.CF_ACCESS_TEAM_NAME = flags.cfTeam;
    }
    if (flags.cfAud === undefined) refuse("--cf-aud is required for cloudflare-access: the Access application's audience (AUD) tag");
    else if (checkValue("--cf-aud", flags.cfAud)) {
      if (!/^[A-Za-z0-9]{16,256}$/.test(flags.cfAud)) refuse("--cf-aud must be the audience tag: letters and digits only");
      else values.CF_ACCESS_AUD = flags.cfAud;
    }
    values.CF_ACCESS_REQUIRED = "1";
  } else {
    if (flags.cfTeam !== undefined || flags.cfAud !== undefined) refuse("--cf-team and --cf-aud belong to cloudflare-access");
    values.CF_ACCESS_REQUIRED = "0";
  }
  if (flags.ownerEmail !== undefined && !companySignIn) {
    if (mode !== "cloudflare-access") refuse("--owner-email works only with cloudflare-access");
    else if (checkValue("--owner-email", flags.ownerEmail)) {
      if (!/^[^\s@,;<>]+@[A-Za-z0-9-]+(\.[A-Za-z0-9-]+)+$/.test(flags.ownerEmail)) refuse("--owner-email must be one e-mail address");
      else values.DECKTERM_BOOTSTRAP_ADMIN_EMAIL = flags.ownerEmail;
    }
  }

  // State folder: always written as an absolute path.
  const state = facts.state;
  if (flags.stateDir !== undefined && checkValue("--state-dir", flags.stateDir) === false) {
    // refused above
  } else if (!STATE_DIR_PATTERN.test(state.path) || normalize(state.path) !== state.path || state.path.endsWith("/")) {
    refuse("--state-dir must be an absolute path of letters, digits and . _ - / without .. or a trailing slash");
  } else if (state.path === facts.home || inside(layout.deployRoot, state.path) || inside(state.path, layout.deployRoot)) {
    refuse("the state folder must not be the home folder, and must not be inside or around " + t(layout.deployRoot));
  } else {
    if (state.kind === "not-a-folder") refuse("the state folder path exists and is not a folder");
    if (state.entries === null) refuse("the state folder cannot be read, so the installer cannot tell whether it is empty");
    if (state.deckTermFiles.length > 0) {
      refuse(
        "the state folder already holds DeckTerm state (" +
          state.deckTermFiles.join(", ") +
          "): another install uses it, or an earlier install here failed after the service had started. For an install that runs, use --adopt. After a failed install, find out why in the service's journal (journalctl --user -u " +
          UNIT_NAME +
          ") and, only if this server holds nothing you need, empty the state folder yourself or choose another --state-dir; nothing was changed",
      );
    } else if (state.kind === "folder" && state.entries !== null && state.entries > 0) {
      refuse("the state folder is not empty; choose an empty or new folder with --state-dir");
    }
    values.DECKTERM_STATE_DIR = state.path;
  }

  // Allowed roots: absolute, existing folders.
  const roots = (flags.allowedRoots ?? facts.home).split(",").map((r) => r.trim()).filter(Boolean);
  if (flags.allowedRoots !== undefined && !checkValue("--allowed-roots", flags.allowedRoots)) {
    // refused above
  } else if (roots.length === 0) refuse("--allowed-roots needs at least one folder");
  else {
    const bad = roots.filter((r) => !isAbsolute(r) || normalize(r) !== r);
    const missing = roots.filter((r) => !bad.includes(r) && !facts.existingRoots.includes(r));
    if (bad.length) refuse("--allowed-roots takes absolute folder paths, separated by commas");
    if (missing.length) refuse("--allowed-roots names " + missing.length + " folder(s) that do not exist");
    if (!bad.length && !missing.length) values.ALLOWED_FILE_ROOTS = roots.join(",");
  }

  // Ports: never one in use.
  const used = new Set(facts.listeningPorts);
  let port: number | null = null;
  if (flags.port !== undefined) {
    if (!/^[0-9]{1,5}$/.test(flags.port) || Number(flags.port) < 1024 || Number(flags.port) > 65535) {
      refuse("--port must be a number from 1024 to 65535");
    } else if (used.has(Number(flags.port))) {
      refuse("port " + flags.port + " is already in use by another program; choose another --port or leave it out");
    } else port = Number(flags.port);
  } else {
    port = pickPort(SERVICE_PORTS, used);
    if (port === null) refuse("no free port in " + SERVICE_PORT_RANGE + "; choose one with --port");
  }
  const candidatePort = pickPort(CANDIDATE_PORTS.filter((p) => p !== port), used);
  if (candidatePort === null) refuse("no free trial port in " + CANDIDATE_PORTS[0] + "-" + CANDIDATE_PORTS.at(-1));

  if (refusals.length > 0) return { status: "refused", refusals, rootStep };
  if (rootStep) return { status: "root-step-needed", rootStep };

  values.PORT = String(port);
  values.HOST = "127.0.0.1";
  values.DECKTERM_PUBLISH_MODE = mode;
  values.TMUX_BACKEND = "1";

  const systemctl = facts.tools.systemctl!;
  const steps: Step[] = [];
  steps.push({ title: "Create " + t(layout.sharedDir) + " (0700)", action: { kind: "mkdir", path: layout.sharedDir, mode: 0o700 } });
  steps.push({ title: "Create the state folder (0700)", action: { kind: "mkdir", path: state.path, mode: 0o700 } });
  steps.push({
    title: "Write the settings file " + t(layout.settingsFile) + " (0600; port " + port + ", other values not shown) and check it with DeckTerm's start-up check",
    action: { kind: "settings", path: layout.settingsFile, values, host: "127.0.0.1", port: port!, ...(signInExpected ? { companySignIn: signInExpected } : {}) },
  });
  steps.push({ title: "Create " + t(layout.unitDir), action: { kind: "mkdir", path: layout.unitDir, mode: 0o755 } });
  steps.push({
    title: "Copy the unit " + UNIT_NAME + " to " + t(layout.unitFile) + " (the template, unchanged)",
    action: { kind: "copy", from: join(facts.sourceDir, "deploy", "systemd", UNIT_NAME), to: layout.unitFile, mode: 0o644 },
  });
  if (flags.withBackup) {
    steps.push({
      title: "Copy the backup pair " + BACKUP_SERVICE + " and " + BACKUP_TIMER + " to " + t(layout.unitDir),
      action: { kind: "copy", from: join(facts.sourceDir, "deploy", "systemd", BACKUP_SERVICE), to: layout.backupService, mode: 0o644 },
    });
    steps.push({
      title: "(backup timer)",
      action: { kind: "copy", from: join(facts.sourceDir, "deploy", "systemd", BACKUP_TIMER), to: layout.backupTimer, mode: 0o644 },
    });
    if (state.path !== join(facts.home, ".deckterm")) {
      steps.push({ title: "Create " + t(dirname(layout.backupDropIn)), action: { kind: "mkdir", path: dirname(layout.backupDropIn), mode: 0o755 } });
      steps.push({
        title: "Write the drop-in " + t(layout.backupDropIn) + " that points the backup at this install's state folder",
        action: { kind: "write", path: layout.backupDropIn, content: backupDropIn(state.path), mode: 0o644 },
      });
    }
  }
  steps.push({ title: "Reload the user manager", action: { kind: "run", argv: [systemctl, "--user", "daemon-reload"] } });
  steps.push({
    title: "Enable " + UNIT_NAME + " without starting it",
    action: { kind: "run", argv: [systemctl, "--user", "enable", UNIT_NAME], undo: [systemctl, "--user", "disable", UNIT_NAME] },
  });
  const driverEnv = driverEnvironment(facts, layout, port!, candidatePort!);
  steps.push({
    title: "Install release " + facts.releaseId + " with the release driver (--first-install): trial on port " + candidatePort + ", then start " + UNIT_NAME + " on port " + port,
    action: {
      kind: "run",
      argv: ["bash", join(facts.sourceDir, "scripts", "deploy_release.sh"), "--first-install", facts.releaseId!],
      env: driverEnv,
      commits: true,
    },
  });
  const record: InstallRecord = {
    version: facts.releaseId!,
    port: port!,
    candidatePort: candidatePort!,
    unit: UNIT_NAME,
    publishMode: mode,
    tmuxPath: facts.tmux.path!,
    installedAt: now.toISOString(),
    backupInstalled: flags.withBackup,
    createdFiles: [],
  };
  steps.push({ title: "Record the install in " + t(layout.installRecord) + " (0600)", action: { kind: "record", path: layout.installRecord, record } });
  if (flags.withBackup) {
    steps.push({
      title: "Start the daily backup timer " + BACKUP_TIMER,
      action: { kind: "run", argv: [systemctl, "--user", "enable", "--now", BACKUP_TIMER] },
    });
  }
  if (e.uninstalledRecord) {
    steps.push({ title: "Remove " + t(layout.uninstalledRecord) + ", left by an earlier --uninstall", action: { kind: "remove", path: layout.uninstalledRecord, what: "file" } });
  }

  const finalLines = companySignIn
    ? companySignInFinalLines(flags.publicOrigin!, port!, facts.user, tokenCommand(layout, facts.home))
    : [
    "DeckTerm is installed and running: unit " + UNIT_NAME + ", port " + port + " on 127.0.0.1.",
    "Next:",
    "  1. Make " + flags.publicOrigin + " reach 127.0.0.1:" + port + " (your Cloudflare tunnel" + (mode === "cloudflare-access" ? " and Access application" : "") + "), then open " + flags.publicOrigin + " in a browser.",
    values.DECKTERM_BOOTSTRAP_ADMIN_EMAIL
      ? "  2. Sign in as the account given with --owner-email and press Finish setup on the first screen."
      : "  2. Paste the one-time setup token into the setup card. To see it, run as " + facts.user + " in a terminal on this server:\n       " + tokenCommand(layout, facts.home) + "\n     Each run writes a new token, valid for one hour, and prints it only to a terminal.",
  ];
  if (flags.isolation) {
    finalLines.push(
      "  " + (companySignIn ? 4 : 3) + ". " + isolationSwitchStep(),
    );
  }
  return { status: "ready", mode: "install", steps, finalLines, rootStep: null, ...guardOf(facts) };
}

/** Installer slice 15: whether the company sign-in profile is chosen (any
 *  --entra-* option). */
export function companySignInChosen(flags: InstallFlags): boolean {
  return COMPANY_SIGN_IN_OPTIONS.some(([key]) => flags[key] !== undefined);
}

/** --public-origin as the installer accepts it: https://<host name>[:port]
 *  in lower case, no path, no trailing slash. */
export const PUBLIC_ORIGIN_PATTERN = /^https:\/\/[a-z0-9]([a-z0-9-]*[a-z0-9])?(\.[a-z0-9]([a-z0-9-]*[a-z0-9])?)+(:[0-9]{1,5})?$/;

/**
 * Fix round 1 (finding 5): --public-origin must also parse as a URL, use
 * https, carry a port only from 1 to 65535 without a leading zero, and be
 * exactly its own origin, so the value written into TRUSTED_ORIGINS and the
 * redirect address is the one browsers send. The default port 443 written out
 * is refused ("leave the port out"): browsers drop it from the origin, so it
 * would never match. Returns the refusal, or null.
 */
export function publicOriginProblem(value: string): string | null {
  const shape = "--public-origin must be https://<host name>[:port] in lower case, without a path or a trailing slash";
  if (!PUBLIC_ORIGIN_PATTERN.test(value)) return shape;
  const port = /:([0-9]+)$/.exec(value)?.[1];
  if (port !== undefined) {
    const number = Number(port);
    if (String(number) !== port || number < 1 || number > 65535) {
      return "--public-origin has a port outside 1 to 65535, or one written with a leading zero; give the port as browsers show it, or leave it out";
    }
    if (number === 443) {
      return "--public-origin names the default HTTPS port 443: leave the port out (https://<host name>), because browsers leave it out of the address they send";
    }
  }
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    return shape;
  }
  if (url.protocol !== "https:" || url.username || url.password || url.pathname !== "/" || url.search || url.hash || url.origin !== value) {
    return shape;
  }
  return null;
}

/**
 * Installer slice 15: the company sign-in settings from the options alone,
 * and the refusals of their form (missing, not a lower-case GUID, not a
 * path, in a place the installer or the release driver copies or deletes).
 * Pure: whether the files are right is DeckTerm's own check's question
 * (validateOidcConfig, which gatherFacts runs on these values). values is
 * null while anything here is refused. No refusal repeats a value: a pasted
 * key must never reach the screen or a log.
 */
export function companySignInSettings(
  flags: InstallFlags,
  places: { home: string; sourceDir: string; stateDir: string; real?: CompanySignInFiles | null },
): { values: Record<string, string> | null; refusals: string[] } {
  const refusals: string[] = [];
  for (const [key, name, where] of COMPANY_SIGN_IN_OPTIONS) {
    if (flags[key] === undefined) refusals.push(name + " is required for company sign-in: " + where);
  }
  const guid = (name: string, value: string | undefined) => {
    if (value === undefined) return;
    const what = name === "--entra-tenant" ? "the Directory (tenant) ID" : "the Application (client) ID";
    if (["common", "organizations", "consumers"].includes(value.trim().toLowerCase())) {
      refusals.push(name + " names a multi-tenant endpoint, which would let accounts from any directory in; give " + what + ", a GUID");
    } else if (LOWER_CASE_GUID.test(value.toLowerCase()) && value !== value.toLowerCase()) {
      refusals.push(name + " must be written in lower case, the form Entra puts in its tokens");
    } else if (!LOWER_CASE_GUID.test(value)) {
      refusals.push(name + " must be " + what + ": a GUID such as 3f2b1c4d-5e6f-4a7b-8c9d-0e1f2a3b4c5d, in lower case");
    } else if (new Set(value.replace(/-/g, "")).size === 1) {
      refusals.push(name + " still holds an example value (a GUID of one repeated digit); give the real one");
    }
  };
  guid("--entra-tenant", flags.entraTenant);
  guid("--entra-client-id", flags.entraClientId);
  const inside = (path: string, folder: string) => path === folder || path.startsWith(folder.endsWith("/") ? folder : folder + "/");
  const file = (name: string, value: string | undefined) => {
    if (value === undefined) return;
    const what = name === "--entra-key-file" ? "the private key" : "the certificate";
    if (!SIGN_IN_FILE_PATTERN.test(value) || normalize(value) !== value || value.endsWith("/") || forbiddenCharacter(value)) {
      refusals.push(
        name + " takes the full path of " + what + " file (starting with /, letters, digits and . _ - / only, without ..), never the file's contents; the value given is not such a path and is not shown",
      );
      return;
    }
    const layout = layoutFor(places.home);
    // Fix round 1 (finding 3): compared as written and where every link
    // leads (gatherFacts resolves both), so a linked folder cannot carry the
    // file into a place it must stay out of. The resolved paths are never shown.
    const real = places.real ?? null;
    const realValue = real ? (name === "--entra-key-file" ? real.key : real.cert) : null;
    const values = [value, ...(realValue ? [realValue] : [])];
    for (const [folder, realFolder, why] of [
      [places.sourceDir, real?.sourceDir, "the release you install from, which the release driver copies into every release"],
      [layout.deployRoot, real?.deployRoot, "~/apps/deckterm, whose release folders --uninstall deletes"],
      [places.stateDir, real?.stateDir, "the state folder, which must be new or empty and which --uninstall --purge deletes"],
    ] as const) {
      const folders = [folder, ...(realFolder ? [realFolder] : [])];
      if (values.some((v) => folders.some((f) => inside(v, f) || inside(f, v)))) {
        refusals.push(name + ": " + what + " file must lie outside " + why + "; keep it, for example, in ~/.config/deckterm (install guide 8.3)");
      }
    }
  };
  file("--entra-key-file", flags.entraKeyFile);
  file("--entra-cert-file", flags.entraCertFile);
  const sameReal = places.real ? places.real.sameFile || (places.real.key !== null && places.real.key === places.real.cert) : false;
  if (flags.entraKeyFile !== undefined && (flags.entraKeyFile === flags.entraCertFile || sameReal)) {
    refusals.push("--entra-key-file and --entra-cert-file must name two different files: the certificate file must never hold the key");
  }
  const origin = flags.publicOrigin;
  if (refusals.length > 0 || origin === undefined || forbiddenCharacter(origin) || publicOriginProblem(origin)) {
    return { values: null, refusals };
  }
  return {
    values: {
      DECKTERM_OIDC_REQUIRED: "1",
      DECKTERM_OIDC_TENANT_ID: flags.entraTenant!,
      DECKTERM_OIDC_CLIENT_ID: flags.entraClientId!,
      DECKTERM_OIDC_ISSUER: ENTRA_ISSUER_ORIGIN + "/" + flags.entraTenant! + "/v2.0",
      DECKTERM_OIDC_REDIRECT_URI: origin + OIDC_CALLBACK_PATH,
      DECKTERM_OIDC_CLIENT_KEY_FILE: flags.entraKeyFile!,
      DECKTERM_OIDC_CLIENT_CERT_FILE: flags.entraCertFile!,
    },
    refusals,
  };
}

/** Installer slice 15: everything company sign-in puts into the settings
 *  file, as DeckTerm's own check reads it (gatherFacts and the executor). */
export function companySignInEnvironment(flags: InstallFlags, values: Record<string, string>): Record<string, string> {
  return { ...values, TRUSTED_ORIGINS: flags.publicOrigin!, CF_ACCESS_REQUIRED: "0", DECKTERM_PUBLISH_MODE: COMPANY_SIGN_IN_MODE };
}

/** Installer slice 15: what the administrator does next. It names the
 *  public address and the port, never an ID, a file path or the token. */
export function companySignInFinalLines(origin: string, port: number, user: string, showToken: string): string[] {
  return [
    "DeckTerm is installed and running with company sign-in (Microsoft Entra ID): unit " + UNIT_NAME + ", port " + port + " on 127.0.0.1.",
    "Next:",
    "  1. Make " + origin + " reach 127.0.0.1:" + port + " through your TLS reverse proxy on this server (nginx; install guide 8.5), and check with the company's Entra administrator that DeckTerm's app registration has exactly the redirect URIs " +
      origin + OIDC_CALLBACK_PATH + " and " + origin + "/auth/signed-out and the certificate you gave with --entra-cert-file (install guide 8.2).",
    "  2. Open " + origin + " and sign in with your company account. Back in DeckTerm the page asks for the one-time setup token; the first person who pastes it becomes the owner. To see it, run as " + user + " in a terminal on this server:\n       " +
      showToken + "\n     Each run writes a new token, valid for one hour, and prints it only to a terminal.",
    "  3. DeckTerm adds nobody but the owner until per-user isolation is on (install guide 7) or a trusted team is declared (8.7); then the owner adds colleagues by their Entra object ID in Settings, Users.",
  ];
}

export function backupDropIn(stateDir: string): string {
  return [
    "# Written by the DeckTerm installer: this install keeps its state in another",
    "# folder than the ~/.deckterm that " + BACKUP_SERVICE + " assumes.",
    "[Unit]",
    "ConditionPathIsDirectory=",
    "ConditionPathExists=",
    "ConditionPathIsDirectory=" + stateDir,
    "ConditionPathExists=" + stateDir + "/deckterm.db",
    "",
    "[Service]",
    "Environment=DECKTERM_STATE_DIR=" + stateDir,
    "",
  ].join("\n");
}

/** Everything the release driver takes from its environment, always given,
 *  so nothing depends on its built-in defaults (one account's fixed paths). */
export function driverEnvironment(facts: InstallFacts, layout: Layout, port: number, candidatePort: number): Record<string, string> {
  return {
    HOME: facts.home,
    PATH: [dirname(layout.bun), ...unitPath(facts.home).filter((p) => p !== dirname(layout.bun))].join(":"),
    LANG: "C.UTF-8",
    XDG_RUNTIME_DIR: facts.xdgRuntimeDir,
    SOURCE_DIR: facts.sourceDir,
    DEPLOY_ROOT: layout.deployRoot,
    RELEASES_DIR: layout.releasesDir,
    CURRENT_LINK: layout.currentLink,
    PREVIOUS_LINK: layout.previousLink,
    SHARED_DIR: layout.sharedDir,
    SHARED_ENV: layout.settingsFile,
    SCHEMA_CONTRACTS_DIR: layout.contractsDir,
    TARGET_PORT: String(port),
    CANDIDATE_PORT: String(candidatePort),
    HEALTH_PATH: "/api/health",
    KEEP_RELEASES: "5",
    SYSTEMD_SERVICE: UNIT_NAME,
    SYSTEMCTL_BIN: facts.tools.systemctl ?? "systemctl",
    FLOCK_BIN: facts.tools.flock ?? "flock",
    BUN_BIN: layout.bun,
  };
}

/** The PATH the unit template gives the service. */
export function unitPath(home: string): string[] {
  return [join(home, ".local", "bin"), join(home, ".bun", "bin"), "/usr/local/bin", "/usr/bin", "/bin"];
}

function planAdopt(
  facts: InstallFacts,
  flags: InstallFlags,
  layout: Layout,
  refusals: string[],
  rootStep: RootStep | null,
  now: Date,
): InstallPlan {
  const refuse = (line: string) => refusals.push(line);
  const t = (path: string) => tilde(path, facts.home);
  const e = facts.existing;
  if (e.installRecord) {
    if (refusals.length === 0) {
      return { status: "nothing-to-do", lines: ["Nothing to do: this install is already registered (" + t(layout.installRecord) + ")."] };
    }
    return { status: "refused", refusals, rootStep };
  }
  const s = facts.settings;
  if (!e.settingsFile || !s) refuse("--adopt needs the existing settings file " + t(layout.settingsFile) + "; it is not there (for a new server, run without --adopt)");
  if (facts.state.deckTermFiles.indexOf("deckterm.db") < 0) {
    refuse("--adopt registers an install that has run: no deckterm.db in its state folder (DECKTERM_STATE_DIR of the settings file, or ~/.deckterm). For a new server, run without --adopt");
  }
  const portText = s?.PORT ?? "";
  if (s && !/^[0-9]{1,5}$/.test(portText)) refuse("PORT in the settings file is not a port number");
  const mode = s?.DECKTERM_PUBLISH_MODE ?? "";
  if (s && !Object.hasOwn(PUBLISH_MODES, mode)) refuse("DECKTERM_PUBLISH_MODE in the settings file is not a known publish mode");
  const port = Number(portText);
  const used = new Set(facts.listeningPorts);
  const candidatePort = pickPort(CANDIDATE_PORTS.filter((p) => p !== port), used);
  if (candidatePort === null) refuse("no free trial port in " + CANDIDATE_PORTS[0] + "-" + CANDIDATE_PORTS.at(-1));
  if (!facts.tmux.path) refuse("tmux is not installed");
  if (stateInReleases(facts, layout)) refuse(STATE_IN_RELEASES);
  for (const line of releaseLinkRefusals(facts, layout)) refuse(line);
  // Round 3, R2: without a current link, the release driver copies the release.
  if (!e.currentLink) releaseTreeRefusals(facts, refusals);
  if (refusals.length) return { status: "refused", refusals, rootStep };
  if (rootStep) return { status: "root-step-needed", rootStep };

  const systemctl = facts.tools.systemctl!;
  const steps: Step[] = [];
  if (!e.unitFile && !e.unitKnown) {
    steps.push({ title: "Create " + t(layout.unitDir), action: { kind: "mkdir", path: layout.unitDir, mode: 0o755 } });
    steps.push({
      title: "Copy the unit " + UNIT_NAME + " to " + t(layout.unitFile) + " (the template, unchanged)",
      action: { kind: "copy", from: join(facts.sourceDir, "deploy", "systemd", UNIT_NAME), to: layout.unitFile, mode: 0o644 },
    });
    steps.push({ title: "Reload the user manager", action: { kind: "run", argv: [systemctl, "--user", "daemon-reload"] } });
    steps.push({
      title: "Enable " + UNIT_NAME,
      action: { kind: "run", argv: [systemctl, "--user", "enable", UNIT_NAME], undo: [systemctl, "--user", "disable", UNIT_NAME] },
    });
  }
  if (!e.currentLink) {
    steps.push({
      title: "Install release " + facts.releaseId + " with the release driver in its normal mode (a verified backup of the state first), port " + port,
      action: {
        kind: "run",
        argv: ["bash", join(facts.sourceDir, "scripts", "deploy_release.sh"), facts.releaseId!],
        env: driverEnvironment(facts, layout, port, candidatePort!),
        commits: true,
      },
    });
  }
  steps.push({
    title: "Record the install in " + t(layout.installRecord) + " (0600)",
    action: {
      kind: "record",
      path: layout.installRecord,
      record: {
        version: facts.releaseId!,
        port,
        candidatePort: candidatePort!,
        unit: UNIT_NAME,
        publishMode: mode,
        tmuxPath: facts.tmux.path!,
        installedAt: now.toISOString(),
        backupInstalled: false,
        createdFiles: [],
      },
    },
  });
  if (e.uninstalledRecord) {
    steps.push({ title: "Remove " + t(layout.uninstalledRecord) + ", left by an earlier --uninstall", action: { kind: "remove", path: layout.uninstalledRecord, what: "file" } });
  }
  return {
    status: "ready",
    mode: "adopt",
    steps,
    finalLines: ["DeckTerm is registered: unit " + UNIT_NAME + ", port " + port + ". Its state and settings were not changed."],
    rootStep: null,
    ...guardOf(facts),
  };
}

function planUninstall(facts: InstallFacts, flags: InstallFlags, layout: Layout, refusals: string[], now: Date): InstallPlan {
  const refuse = (line: string) => refusals.push(line);
  const t = (path: string) => tilde(path, facts.home);
  const e = facts.existing;
  const hasRecord = e.installRecord;
  const afterUninstall = !hasRecord && e.uninstalledRecord;
  if (!hasRecord && !afterUninstall) {
    refuse("--uninstall removes only an install the installer made, and " + t(layout.installRecord) + " is not there; nothing was changed");
  }
  // Review C5 and C8: act only on a record this installer wrote.
  if (hasRecord && !facts.record?.valid) {
    refuse(t(layout.installRecord) + " is not a record this installer understands (other keys, another unit or wrong types); nothing was changed");
  }
  if (afterUninstall && !facts.uninstalled?.valid) {
    refuse(t(layout.uninstalledRecord) + " is not a record this installer understands; nothing was changed");
  }
  if (!facts.tools.systemctl) refuse("systemctl is missing");
  // Review C7: the service is stopped through the account's systemd first.
  if (!facts.systemd || !facts.userManager) {
    refuse("the account's own systemd (systemctl --user) cannot be reached, and --uninstall stops the service through it before it removes anything: log in as the account itself (not through su or sudo)");
  }
  // Review C6: a plain uninstall never deletes state.
  if (stateInReleases(facts, layout)) refuse(STATE_IN_RELEASES);
  for (const line of releaseLinkRefusals(facts, layout)) refuse(line);
  const state = facts.state.path;
  if (flags.purge) {
    const fromSettings = facts.settings?.DECKTERM_STATE_DIR;
    if (!fromSettings || !isAbsolute(fromSettings) || normalize(fromSettings) !== fromSettings || fromSettings !== state) {
      refuse("--purge needs DECKTERM_STATE_DIR in the settings file as an absolute path, to know which folder to delete; nothing was changed");
    } else if (state === "/" || state === facts.home || inside(facts.home, state) || inside(layout.deployRoot, state)) {
      refuse("--purge refuses to delete a state folder that is the home folder or holds it; nothing was changed");
    } else if (facts.realPaths.state !== null && facts.realPaths.state !== state) {
      // Review C4: no link in any part of the path.
      refuse("--purge refuses: the state folder's path passes through a link (its real path differs); nothing was changed");
    } else if (typeof flags.typedPath !== "string" || flags.typedPath !== state) {
      refuse("--purge deletes the state folder only when its path is typed back exactly; what was typed does not match, so nothing was changed");
    }
  }
  if (refusals.length) return { status: "refused", refusals, rootStep: null };
  if (afterUninstall && !flags.purge) {
    return {
      status: "nothing-to-do",
      lines: [
        "Nothing to do: DeckTerm was already uninstalled here (" + t(layout.uninstalledRecord) + "); its state folder and settings file were kept.",
        "To delete them too: bash scripts/install.sh --uninstall --purge.",
      ],
    };
  }

  const systemctl = facts.tools.systemctl!;
  const steps: Step[] = [];
  const backup = hasRecord && facts.record!.backupInstalled;
  const isActive = (unit: string, waitMs?: number): Action => ({ kind: "run", argv: [systemctl, "--user", "is-active", unit], expectInactive: unit, ...(waitMs ? { waitMs } : {}) });
  if (backup) {
    // A backup in progress is refused, not waited for: the run stops before
    // anything changed, and the person runs --uninstall again afterwards.
    steps.push({ title: "Check that no backup is running (" + BACKUP_SERVICE + ")", action: isActive(BACKUP_SERVICE) });
    if (e.backupTimer) steps.push({ title: "Stop and disable " + BACKUP_TIMER, action: { kind: "run", argv: [systemctl, "--user", "disable", "--now", BACKUP_TIMER] } });
    // Hardening slice H1, review C7: the timer can start a backup between the
    // check above and its stop, so once it is stopped the backup must be
    // inactive (waited for, briefly) before anything is stopped or removed.
    // The backup (scripts/backup-state.ts) takes only its own lock in the
    // state folder's backups folder, which the installer does not share, so
    // no lock is taken here.
    steps.push({
      title: "Wait until no backup is running (at most " + BACKUP_WAIT_MS / 1000 + " s), now that no timer can start one",
      action: isActive(BACKUP_SERVICE, BACKUP_WAIT_MS),
    });
  }
  if (hasRecord && (e.unitFile || e.unitKnown)) {
    steps.push({ title: "Stop and disable " + UNIT_NAME, action: { kind: "run", argv: [systemctl, "--user", "disable", "--now", UNIT_NAME] } });
  }
  steps.push({ title: "Check that " + UNIT_NAME + " is no longer active", action: isActive(UNIT_NAME) });
  if (hasRecord) {
    if (e.unitFile) steps.push({ title: "Remove " + t(layout.unitFile), action: { kind: "remove", path: layout.unitFile, what: "file" } });
    // Hardening slice H1, review C5: a backup file goes only when install.json
    // lists it as created by the installer and it is unchanged.
    const created = (path: string) => ({ recorded: facts.record?.createdFiles?.find((f) => f.path === path) ?? null });
    if (backup && e.backupService) steps.push({ title: "Remove " + t(layout.backupService), action: { kind: "remove", path: layout.backupService, what: "file", created: created(layout.backupService) } });
    if (backup && e.backupTimer) steps.push({ title: "Remove " + t(layout.backupTimer), action: { kind: "remove", path: layout.backupTimer, what: "file", created: created(layout.backupTimer) } });
    if (backup && e.backupDropIn) {
      steps.push({ title: "Remove " + t(layout.backupDropIn), action: { kind: "remove", path: layout.backupDropIn, what: "file", created: created(layout.backupDropIn) } });
      steps.push({ title: "(its folder, when empty)", action: { kind: "remove", path: dirname(layout.backupDropIn), what: "empty-folder" } });
    }
    steps.push({ title: "Reload the user manager", action: { kind: "run", argv: [systemctl, "--user", "daemon-reload"], lenient: true } });
    if (e.currentLink) steps.push({ title: "Remove the current link", action: { kind: "remove", path: layout.currentLink, what: "link" } });
    if (e.previousLink) steps.push({ title: "Remove the previous link", action: { kind: "remove", path: layout.previousLink, what: "link" } });
    steps.push({ title: "Remove the release folders " + t(layout.releasesDir), action: { kind: "remove", path: layout.releasesDir, what: "tree" } });
    steps.push({ title: "Remove trial leftovers in " + t(layout.sharedDir), action: { kind: "remove-candidates", sharedDir: layout.sharedDir } });
    steps.push({ title: "Remove " + t(layout.installRecord), action: { kind: "remove", path: layout.installRecord, what: "file" } });
  }

  const finalLines: string[] = [];
  if (flags.purge) {
    steps.push({
      title: "Delete the state folder (the path you typed)",
      action: { kind: "remove", path: state, what: "tree", verifyState: { settingsFile: layout.settingsFile, uid: facts.uid } },
    });
    steps.push({ title: "Delete the settings file " + t(layout.settingsFile), action: { kind: "remove", path: layout.settingsFile, what: "file" } });
    steps.push({ title: "Delete the schema contracts " + t(layout.contractsDir), action: { kind: "remove", path: layout.contractsDir, what: "tree" } });
    steps.push({ title: "Delete " + t(join(layout.sharedDir, ".release-operation.lock")), action: { kind: "remove", path: join(layout.sharedDir, ".release-operation.lock"), what: "file" } });
    steps.push({ title: "Delete " + t(layout.uninstalledRecord) + " (when there is one)", action: { kind: "remove", path: layout.uninstalledRecord, what: "file" } });
    steps.push({ title: "Remove " + t(layout.sharedDir) + " when empty", action: { kind: "remove", path: layout.sharedDir, what: "empty-folder" } });
    steps.push({ title: "Remove " + t(layout.deployRoot) + " when empty", action: { kind: "remove", path: layout.deployRoot, what: "empty-folder" } });
    finalLines.push("DeckTerm is removed, with its state folder and settings file.");
  } else {
    if (e.uninstalledRecord) {
      steps.push({ title: "(an older uninstalled.json)", action: { kind: "remove", path: layout.uninstalledRecord, what: "file" } });
    }
    const kept = { unit: UNIT_NAME, stateKept: true, settingsKept: true, uninstalledAt: now.toISOString() };
    steps.push({
      title: "Record what was kept in " + t(layout.uninstalledRecord) + " (0600)",
      action: { kind: "write", path: layout.uninstalledRecord, content: JSON.stringify(kept, null, 2) + "\n", mode: 0o600 },
    });
    finalLines.push(
      "DeckTerm is removed. Kept: the state folder (DECKTERM_STATE_DIR in the settings file), the settings file " +
        t(layout.settingsFile) + " and the schema contracts. To delete them too: bash scripts/install.sh --uninstall --purge.",
    );
  }
  finalLines.push(
    "Terminal sessions that were open keep running in their tmux server (the unit stops with KillMode=process); end them inside DeckTerm before uninstalling, or end that tmux server yourself.",
  );
  return { status: "ready", mode: "uninstall", steps, finalLines, rootStep: null, ...guardOf(facts) };
}

function guardOf(facts: InstallFacts): { guard?: AncestorGuard } {
  return facts.ancestorGuard ? { guard: facts.ancestorGuard } : {};
}

// ── Printing ─────────────────────────────────────────────────────────────

/** In a guided run (round 5, N2): --sudo goes on the command the guide
 *  printed, because --guide takes no other option. */
export const GUIDE_SUDO_HINT =
  "Or, only where this account is already trusted with root, add --sudo to the command the guide printed (not to --guide): it then runs these two lines itself, after showing them.";

/** The plan as printed. guided: the guide prints it, so nothing points at an
 *  option of a run with typed options (round 5, N2). */
export function formatPlan(plan: InstallPlan, facts: InstallFacts, guided = false): string[] {
  const lines: string[] = [];
  const root = (step: RootStep, heading: "first" | "again" | "conditional" = "first") => {
    // conditional: on an installed server whose helper differs, the lines above
    // say when it is needed (a newer helper kept on purpose needs nothing).
    lines.push(
      heading === "conditional"
        ? "The root step, when it is needed (see above), runs once, as root. What it would fix:"
        : "The root step has to run " + heading + ", once, as root. It is needed because:",
    );
    for (const why of step.missing) lines.push("  - " + why);
    lines.push("It does exactly this, and nothing else:");
    for (const what of step.does) lines.push("  - " + what);
    if (step.note) {
      // One statement (the sentence scripts/install-root.sh refuses with: why
      // a root-owned copy, and where), then the commands that make it, then
      // the line that runs it (round 5, N4).
      if (step.copyLines && step.copyPublished) {
        lines.push("Before you run it: " + step.note + ". The commands, for an administrator:");
        for (const line of step.copyLines) lines.push("  " + line);
        lines.push("(On a server without internet access, or for a release that is not published on GitHub, copy the release archive and its SHA256SUMS file into that folder as root instead of the two downloads.)");
      } else if (step.copyLines) {
        lines.push("Before you run it: " + step.note + ".");
        lines.push(CHECKOUT_COPY_SENTENCE);
        for (const line of step.copyLines) lines.push("  " + line);
      } else {
        lines.push("Before you run it: " + step.note + ".");
      }
      lines.push("Read the script first, then run:");
      for (const line of step.personLines) lines.push("  " + line);
      lines.push(
        guided
          ? "(from that root-owned copy; the installer cannot run this step itself, because only a person can make the copy)."
          : "(from that root-owned copy; --sudo cannot run this one, because only a person can make the copy).",
      );
    } else {
      lines.push("Copy that one script to a place only root can write, read the copy there, then run the copy:");
      for (const line of step.personLines) lines.push("  " + line);
      lines.push("(To read the copy: sudo less " + ROOT_SCRIPT_COPY + ". Without --isolation the script needs nothing else from the release.)");
      lines.push(
        guided
          ? GUIDE_SUDO_HINT
          : "Or, only where this account is already trusted with root, run this installer again with --sudo: it then runs these two lines itself, after showing them.",
      );
    }
  };
  switch (plan.status) {
    case "refused":
      lines.push("DeckTerm installer: refused, nothing was changed (" + plan.refusals.length + " problem" + (plan.refusals.length === 1 ? "" : "s") + "):");
      for (const refusal of plan.refusals) lines.push("  - " + refusal);
      if (plan.rootStep) root(plan.rootStep);
      break;
    case "nothing-to-do":
      lines.push(...plan.lines);
      break;
    case "root-step-needed":
      if (plan.installed) {
        lines.push(...plan.installed);
        root(plan.rootStep, plan.after ? "first" : plan.conditional ? "conditional" : "again");
        lines.push(...(plan.after ?? [INSTALLED_AFTER_ROOT_STEP]));
        break;
      }
      lines.push("DeckTerm installer: the machine is not ready yet, nothing was changed.");
      root(plan.rootStep);
      break;
    case "ready": {
      lines.push("DeckTerm installer (" + plan.mode + ") for " + facts.user + ", in this order:");
      let n = 0;
      for (const step of plan.steps) {
        if (step.title.startsWith("(")) continue;
        lines.push("  " + ++n + ". " + step.title);
      }
      break;
    }
  }
  return lines;
}

// ── Gathering facts (reads the machine, changes nothing) ─────────────────

export type GatherDeps = {
  /** The installer's own PATH, where systemctl, loginctl, sudo and the other
   *  tools are looked up. */
  path: string;
  home: string;
  user: string;
  uid: number;
  euid: number;
  /** The account's primary group (default: this process's group id). */
  gid?: number;
  sourceDir: string;
  platform?: string;
  xdgRuntimeDir?: string;
  /** Folders searched for tmux: the unit's PATH by default. */
  servicePath?: string[];
  /** Present on a machine that runs systemd. */
  systemdMarker?: string;
  needrestartFile?: string;
  /** The folder of the root helper's installed programs (default
   *  /usr/local/lib/deckterm). */
  helperDir?: string;
  /** Older form of helperDir: the broker program's path, of which only the
   *  folder is used; without helperSettingsFile, the settings file is taken as
   *  broker.json in that folder, so a test that gives only brokerPath never
   *  reads the real /etc/deckterm. */
  brokerPath?: string;
  /** The root helper's settings file (default /etc/deckterm/broker.json). */
  helperSettingsFile?: string;
  /** Test seam only: the user id the root helper's installed programs must
   *  belong to (default 0, root); a test cannot make a file that belongs to root. */
  helperOwnerUid?: number;
  /** Drop-in folders outside the home folder that apply to user units. */
  systemDropInDirs?: string[];
  /** The local group and account files (default /etc/group, /etc/passwd),
   *  read to tell whether the primary group is private (review C3). */
  groupFile?: string;
  passwdFile?: string;
  /** Test seam only (installer slice 15): how DeckTerm's company sign-in
   *  check reads the key and certificate (default: the real file system and
   *  this process's account, as at the server's start-up). */
  oidcFiles?: OidcFileAccess;
  /** Test seam only (hardening slice H1, review C4): folders accepted as
   *  they are when the folders above the state folder, the release folders and
   *  the shared folder are checked (the temporary folder a test runs in). The
   *  check itself always runs; the command line trusts no folder. */
  trustedFolders?: string[];
};

async function exists(path: string): Promise<boolean> {
  return lstat(path).then(() => true, () => false);
}

async function findExecutable(name: string, dirs: string[]): Promise<string | null> {
  for (const dir of dirs) {
    if (!dir) continue;
    const candidate = join(dir, name);
    try {
      const info = await stat(candidate);
      if (!info.isFile()) continue;
      await access(candidate, constants.X_OK);
      return candidate;
    } catch {
      // next folder
    }
  }
  return null;
}

async function capture(argv: string[], env: Record<string, string>): Promise<{ code: number; stdout: string }> {
  try {
    const proc = Bun.spawn(argv, { env, stdin: "ignore", stdout: "pipe", stderr: "ignore" });
    const timer = setTimeout(() => proc.kill(), 10_000);
    const [stdout, code] = await Promise.all([new Response(proc.stdout).text(), proc.exited]);
    clearTimeout(timer);
    return { code, stdout };
  } catch {
    return { code: 127, stdout: "" };
  }
}

/** Entries in a folder: 0 when it does not exist, null when it exists but
 *  cannot be read (never 0 then: review C3). */
async function countEntries(dir: string): Promise<number | null> {
  return readdir(dir).then(
    (names) => names.length,
    (err: NodeJS.ErrnoException) => (err?.code === "ENOENT" ? 0 : null),
  );
}

async function folderFacts(path: string, role: FolderFacts["role"]): Promise<FolderFacts> {
  const info = await lstat(path).catch(() => null);
  if (!info) return { path, role, kind: "missing", uid: null, gid: null, mode: null, readable: false };
  const kind = info.isSymbolicLink() ? "link" : info.isDirectory() ? "folder" : "not-a-folder";
  const readable = kind === "folder" ? await readdir(path).then(() => true, () => false) : false;
  return { path, role, kind, uid: info.uid, gid: info.gid, mode: info.mode & 0o7777, readable };
}

async function realPathOrNull(path: string): Promise<string | null> {
  return realpath(path).catch(() => null);
}

/** The real path, null when the path does not exist, and the error code for
 *  any other failure (review C6: that is never read as "does not exist"). */
async function realPathOrError(path: string): Promise<{ real: string | null; code: string | null }> {
  return realpath(path).then(
    (real) => ({ real, code: null }),
    (err: NodeJS.ErrnoException) => ({ real: null, code: err?.code === "ENOENT" ? null : String(err?.code ?? "error") }),
  );
}

async function readJson(path: string): Promise<{ found: boolean; value: unknown }> {
  const text = await readFile(path, "utf8").catch(() => null);
  if (text === null) return { found: await exists(path), value: null };
  try {
    return { found: true, value: JSON.parse(text) };
  } catch {
    return { found: true, value: null };
  }
}

export async function readPinnedBunVersion(sourceDir: string): Promise<string | null> {
  const text = await readFile(join(sourceDir, ".bun-version"), "utf8").catch(() => null);
  const version = text?.trim() ?? "";
  return /^[0-9]+\.[0-9]+\.[0-9]+$/.test(version) ? version : null;
}

/** A JSON object read from path, or null when the file cannot be read, is not
 *  JSON or is not an object; never throws. */
async function readJsonOrNull(path: string): Promise<Record<string, unknown> | null> {
  try {
    const value: unknown = JSON.parse(await readFile(path, "utf8"));
    return value && typeof value === "object" && !Array.isArray(value) ? (value as Record<string, unknown>) : null;
  } catch {
    return null;
  }
}

async function readReleaseId(sourceDir: string, env: Record<string, string>): Promise<string | null> {
  const marker = await readFile(join(sourceDir, "VERSION"), "utf8").catch(() => null);
  if (marker !== null) {
    const id = marker.split("\n")[0]!.trim();
    return RELEASE_ID_PATTERN.test(id) ? id : null;
  }
  // A package.json that cannot be read or is not JSON gives no id (re-check
  // P1-4: JSON.parse must never end the installer with an exception).
  const pkg = await readJsonOrNull(join(sourceDir, "package.json"));
  const version = typeof pkg?.version === "string" ? pkg.version : null;
  if (!version) return null;
  // A checkout: the version and the commit, so two checkouts of one version
  // do not share a release folder name.
  const git = (await exists(join(sourceDir, ".git")))
    ? await capture(["git", "-C", sourceDir, "rev-parse", "--short=12", "HEAD"], env)
    : { code: 1, stdout: "" };
  const commit = git.code === 0 ? git.stdout.trim() : "";
  const id = /^[0-9a-f]{7,40}$/.test(commit) ? version + "-" + commit : version;
  return RELEASE_ID_PATTERN.test(id) ? id : null;
}

export async function gatherFacts(flags: InstallFlags, deps: GatherDeps): Promise<InstallFacts> {
  const layout = layoutFor(deps.home);
  const pathDirs = deps.path.split(delimiter);
  const env = { PATH: deps.path, HOME: deps.home, LANG: "C.UTF-8", XDG_RUNTIME_DIR: deps.xdgRuntimeDir ?? "/run/user/" + deps.uid };
  const tools = {} as Record<ToolName, string | null>;
  for (const name of ["systemctl", "loginctl", "flock", "rsync", "ss", "curl", "sudo"] as ToolName[]) {
    tools[name] = await findExecutable(name, pathDirs);
  }
  const systemctl = tools.systemctl;

  const settingsText = await readFile(layout.settingsFile, "utf8").catch(() => null);
  const settings = settingsText === null ? null : parseEnvFile(settingsText).values;

  // The state folder this run is about.
  let statePath: string;
  if (flags.mode === "install") statePath = flags.stateDir ?? join(deps.home, ".deckterm");
  else {
    const fromSettings = settings?.DECKTERM_STATE_DIR;
    statePath = fromSettings && isAbsolute(fromSettings) ? fromSettings : join(deps.home, ".deckterm");
  }
  const stateInfo = await lstat(statePath).catch(() => null);
  const deckTermFiles: string[] = [];
  let entries: number | null = 0;
  if (stateInfo?.isDirectory()) {
    for (const name of STATE_FILE_NAMES) if (await exists(join(statePath, name))) deckTermFiles.push(name);
    entries = await countEntries(statePath);
  }
  const state: StateFolderFacts = {
    path: statePath,
    kind: !stateInfo ? "missing" : stateInfo.isDirectory() ? "folder" : "not-a-folder",
    deckTermFiles,
    entries,
  };

  const servicePath = deps.servicePath ?? unitPath(deps.home);
  const tmuxPath = await findExecutable("tmux", servicePath);
  const tmuxOut = tmuxPath ? await capture([tmuxPath, "-V"], env) : null;
  const bunVersion = (await exists(layout.bun)) ? await capture([layout.bun, "--version"], env) : null;

  const listening = new Set<number>();
  if (tools.ss) {
    const out = await capture([tools.ss, "-ltnH"], env);
    for (const line of out.stdout.split("\n")) {
      const local = line.trim().split(/\s+/)[3] ?? "";
      const match = /:(\d+)$/.exec(local);
      if (match) listening.add(Number(match[1]));
    }
  }

  const linger = tools.loginctl
    ? (await capture([tools.loginctl, "show-user", deps.user, "--property=Linger", "--value"], env)).stdout.trim() === "yes"
    : false;
  const userManager = systemctl ? (await capture([systemctl, "--user", "show-environment"], env)).code === 0 : false;
  const unitKnown = systemctl ? (await capture([systemctl, "--user", "cat", UNIT_NAME], env)).code === 0 : false;

  const expectedNeedrestart = await readFile(join(deps.sourceDir, "deploy", "needrestart", "deckterm.conf"), "utf8").catch(() => null);
  const installedNeedrestart = await readFile(deps.needrestartFile ?? "/etc/needrestart/conf.d/deckterm.conf", "utf8").catch(() => null);

  const dropInDirs = [
    join(layout.unitDir, UNIT_NAME + ".d"),
    join(layout.unitDir, "service.d"),
    ...(deps.systemDropInDirs ?? [
      "/etc/systemd/user/" + UNIT_NAME + ".d",
      "/etc/systemd/user/service.d",
      "/usr/lib/systemd/user/" + UNIT_NAME + ".d",
      "/usr/lib/systemd/user/service.d",
    ]),
  ];
  const noNewPrivilegesDropIns: string[] = [];
  for (const dir of dropInDirs) {
    const names = await readdir(dir).catch(() => [] as string[]);
    for (const name of names.filter((n) => n.endsWith(".conf")).sort()) {
      const text = await readFile(join(dir, name), "utf8").catch(() => "");
      if (/^\s*NoNewPrivileges\s*=\s*(yes|true|on|1)\s*$/im.test(text)) noNewPrivilegesDropIns.push(join(dir, name));
    }
  }

  const installJson = await readJson(layout.installRecord);
  const uninstalledJson = await readJson(layout.uninstalledRecord);

  // Review C3: is the primary group private to this account?
  const gid = deps.gid ?? process.getgid?.() ?? -1;
  const groupText = await readFile(deps.groupFile ?? "/etc/group", "utf8").catch(() => "");
  const passwdText = await readFile(deps.passwdFile ?? "/etc/passwd", "utf8").catch(() => "");
  const primaryGroupPrivate = groupIsPrivate(gid, deps.user, groupText, passwdText);

  // Review C6: the real paths of the state folder, its database and the settings file.
  const resolvedState = await realPathOrError(statePath);
  const resolvedDatabase = await realPathOrError(join(statePath, "deckterm.db"));
  const resolvedSettings = await realPathOrError(layout.settingsFile);
  const unresolved: Array<{ what: string; code: string }> = [];
  if (resolvedState.code) unresolved.push({ what: "the state folder", code: resolvedState.code });
  if (resolvedDatabase.code) unresolved.push({ what: "the database file (deckterm.db in the state folder)", code: resolvedDatabase.code });
  if (resolvedSettings.code) unresolved.push({ what: "the settings file " + tilde(layout.settingsFile, deps.home), code: resolvedSettings.code });

  // Review C4: no other account may change a folder above what it writes or removes.
  // Always checked; deps.trustedFolders is only the tests' seam.
  const ancestorGuard: AncestorGuard = { uid: deps.uid, privateGid: primaryGroupPrivate ? gid : null, trusted: [...(deps.trustedFolders ?? [])], home: deps.home };
  const ancestorProblems: string[] = [];
  const named = new Set<string>();
  for (const [path, what] of [
    [statePath, "the state folder"],
    [layout.releasesDir, "the release folders " + tilde(layout.releasesDir, deps.home)],
    [layout.sharedDir, "the shared folder " + tilde(layout.sharedDir, deps.home)],
  ] as const) {
    if (!isAbsolute(path)) continue; // a relative --state-dir is refused on its own
    const unsafe = await findUnsafeFolderAbove(dirname(path), ancestorGuard);
    if (!unsafe || named.has(unsafe.dir)) continue;
    named.add(unsafe.dir);
    // The refusal is the same as before the trial of 13 December 2026; only
    // the advice depends on whose the folder is (aboveFolderFix).
    const fix = aboveFolderFix(unsafe, path === statePath ? "state" : "home", deps.home);
    ancestorProblems.push(
      what + " lies under " + unsafe.dir + ", which " + unsafe.why +
        ": another account could swap a folder in that path before the installer writes or deletes there. " +
        (fix
          ? "Fix: " + fix
          : "Use a place where every folder above is owned by root or this account and not writable by group or others (for a folder of this account: chmod go-w)") +
        "; nothing was changed",
    );
  }

  // Round 3, R2: the whole release the driver copies (install and --adopt only).
  const releaseTree = flags.mode === "uninstall" ? undefined : await unsafeReleaseTree(deps.sourceDir, ancestorGuard, deps.user);

  // Review F2: what is copied or run as root, and the unit sources.
  const sourceProblems: Record<string, string | null> = {};
  for (const rel of [ROOT_SCRIPT_SOURCE, ...UNIT_SOURCES]) {
    const unsafe = await unsafeSourceFile(join(deps.sourceDir, rel), ancestorGuard);
    sourceProblems[rel] = unsafe ? sourceRefusal(rel, unsafe, deps.user) : null;
  }

  // Installer slice 15: DeckTerm's own company sign-in check (the server's
  // start-up check) on the values this run would write, with the real key and
  // certificate files, before anything changes. It reads the two files and
  // keeps nothing: the key it imports is dropped with the result.
  let companySignIn: InstallFacts["companySignIn"] = null;
  let companySignInFiles: InstallFacts["companySignInFiles"] = null;
  if (flags.mode === "install" && companySignInChosen(flags)) {
    companySignInFiles = await signInFilePlaces(flags, { sourceDir: deps.sourceDir, deployRoot: layout.deployRoot, stateDir: statePath });
    const signIn = companySignInSettings(flags, { home: deps.home, sourceDir: deps.sourceDir, stateDir: statePath, real: companySignInFiles });
    if (signIn.values) {
      const checked = await validateOidcConfig(companySignInEnvironment(flags, signIn.values), { files: deps.oidcFiles ?? nodeOidcFileAccess });
      companySignIn = { problems: checked.problems };
    }
  }

  const roots = (flags.allowedRoots ?? deps.home).split(",").map((r) => r.trim()).filter(Boolean);
  const existingRoots: string[] = [];
  for (const root of roots) {
    if (isAbsolute(root) && (await stat(root).then((s) => s.isDirectory(), () => false))) existingRoots.push(root);
  }

  return {
    euid: deps.euid,
    uid: deps.uid,
    gid,
    user: deps.user,
    home: deps.home,
    platform: deps.platform ?? process.platform,
    systemd: await exists(deps.systemdMarker ?? "/run/systemd/system"),
    userManager,
    bun: { path: layout.bun, version: bunVersion && bunVersion.code === 0 ? bunVersion.stdout.trim() : null },
    pinnedBunVersion: await readPinnedBunVersion(deps.sourceDir),
    tmux: { path: tmuxPath, versionOutput: tmuxOut ? tmuxOut.stdout.trim() : null },
    tools,
    linger,
    needrestartInstalled: expectedNeedrestart !== null && installedNeedrestart === expectedNeedrestart,
    helper: await gatherHelper(deps, layout, env),
    packageVersion: await readPackageVersion(deps.sourceDir),
    listeningPorts: [...listening].sort((a, b) => a - b),
    xdgRuntimeDir: env.XDG_RUNTIME_DIR,
    sourceDir: deps.sourceDir,
    releaseId: await readReleaseId(deps.sourceDir, env),
    publishedRelease: await exists(join(deps.sourceDir, "VERSION")),
    settings,
    existing: {
      settingsFile: await exists(layout.settingsFile),
      installRecord: await exists(layout.installRecord),
      currentLink: await exists(layout.currentLink),
      previousLink: await exists(layout.previousLink),
      releases: await countEntries(layout.releasesDir),
      contracts: await countEntries(layout.contractsDir),
      unitFile: await exists(layout.unitFile),
      unitKnown,
      backupService: await exists(layout.backupService),
      backupTimer: await exists(layout.backupTimer),
      backupDropIn: await exists(layout.backupDropIn),
      uninstalledRecord: uninstalledJson.found,
    },
    state,
    existingRoots,
    noNewPrivilegesDropIns,
    folders: [
      await folderFacts(statePath, "state"),
      await folderFacts(layout.deployRoot, "deployRoot"),
      await folderFacts(layout.sharedDir, "shared"),
      await folderFacts(layout.unitDir, "unitDir"),
      // Review C3: the folders above the unit folder, up to the home folder.
      await folderFacts(join(deps.home, ".config"), "unitDir"),
      await folderFacts(join(deps.home, ".config", "systemd"), "unitDir"),
    ],
    realPaths: {
      state: resolvedState.real,
      releasesDir: await realPathOrNull(layout.releasesDir),
      current: await realPathOrNull(layout.currentLink),
      previous: await realPathOrNull(layout.previousLink),
      database: resolvedDatabase.real,
      settings: resolvedSettings.real,
      unresolved,
    },
    record: installJson.found
      ? {
          valid: validInstallRecord(installJson.value),
          backupInstalled: validInstallRecord(installJson.value) && installJson.value.backupInstalled,
          createdFiles: validInstallRecord(installJson.value) && Array.isArray(installJson.value.createdFiles) ? installJson.value.createdFiles : null,
        }
      : null,
    primaryGroupPrivate,
    ancestorGuard,
    ancestorProblems,
    sourceProblems,
    ...(releaseTree ? { releaseTree } : {}),
    uninstalled: uninstalledJson.found ? { valid: validUninstalledRecord(uninstalledJson.value) } : null,
    companySignIn,
    companySignInFiles,
  };
}

/** The root helper compared with this tree's copy and, when the current link
 *  leads to a release folder in the releases folder, with that release's copy.
 *  The running release is named by its folder (the release driver names it by
 *  the release id). */
async function gatherHelper(deps: GatherDeps, layout: Layout, env: Record<string, string>): Promise<HelperFacts> {
  const installedDir = deps.helperDir ?? (deps.brokerPath ? dirname(deps.brokerPath) : ROOT_HELPER_DIR);
  const settingsFile = deps.helperSettingsFile ?? (deps.brokerPath ? join(dirname(deps.brokerPath), "broker.json") : ROOT_HELPER_SETTINGS);
  const ownerUid = deps.helperOwnerUid;
  const owner = await readRootHelperOwner(settingsFile, deps.uid);
  const source = await compareRootHelper({ installedDir, releaseDir: join(deps.sourceDir, "scripts", "broker"), ownerUid });
  const current = await realPathOrNull(layout.currentLink);
  const releases = await realPathOrNull(layout.releasesDir);
  const isFolder = current ? await lstat(current).then((s) => s.isDirectory(), () => false) : false;
  if (!current || !releases || dirname(current) !== releases || !isFolder) return { owner, source, running: null };
  // The running release's own identity, read the way the tree to install is
  // read (review P2-7), used only when it agrees with the folder's name;
  // published only with a real VERSION file (not a link).
  const folderName = basename(current);
  const ownId = await readReleaseId(current, env);
  const agrees = ownId !== null && ownId === folderName;
  const versionFile = await lstat(join(current, "VERSION")).then((s) => s.isFile(), () => false);
  return {
    owner,
    source,
    running: {
      // Compared also with every kept release, to say which one it is.
      state: await compareRootHelper({
        installedDir,
        releaseDir: join(current, "scripts", "broker"),
        ownerUid,
        ...(agrees ? { kept: { releasesDir: releases, releaseId: folderName } } : {}),
      }),
      releaseId: agrees ? folderName : null,
      published: agrees && versionFile,
    },
  };
}

/** A checkout's package.json version (the name of the archive
 *  scripts/build-release.ts makes from it), or null. */
async function readPackageVersion(sourceDir: string): Promise<string | null> {
  const pkg = await readJsonOrNull(join(sourceDir, "package.json"));
  const version = typeof pkg?.version === "string" ? pkg.version : null;
  return version !== null && RELEASE_ID_PATTERN.test(version) ? version : null;
}

/** The real path (every link followed) of a path that may not exist yet:
 *  the nearest existing folder above is resolved and the rest added. */
async function realPathLoose(path: string): Promise<string> {
  try {
    return await realpath(path);
  } catch {
    const parent = dirname(path);
    if (parent === path) return path;
    return join(await realPathLoose(parent), basename(path));
  }
}

/**
 * Fix round 1 (finding 3): where the key and certificate options really lead
 * and whether they are one file. There is no adversary at install time (the
 * administrator runs it on their own files), so a resolve-then-compare is
 * enough; the server's start-up check still opens each file without
 * following a link.
 */
export async function signInFilePlaces(
  flags: InstallFlags,
  places: { sourceDir: string; deployRoot: string; stateDir: string },
): Promise<CompanySignInFiles> {
  const usable = (p: string | undefined): p is string => typeof p === "string" && isAbsolute(p);
  const key = usable(flags.entraKeyFile) ? await realPathLoose(flags.entraKeyFile) : null;
  const cert = usable(flags.entraCertFile) ? await realPathLoose(flags.entraCertFile) : null;
  let sameFile = false;
  if (usable(flags.entraKeyFile) && usable(flags.entraCertFile)) {
    const [a, b] = await Promise.all([stat(flags.entraKeyFile).catch(() => null), stat(flags.entraCertFile).catch(() => null)]);
    sameFile = a !== null && b !== null && a.dev === b.dev && a.ino === b.ino;
  }
  return {
    key,
    cert,
    sourceDir: await realPathLoose(places.sourceDir),
    deployRoot: await realPathLoose(places.deployRoot),
    stateDir: isAbsolute(places.stateDir) ? await realPathLoose(places.stateDir) : places.stateDir,
    sameFile,
  };
}

// ── Carrying a plan out ──────────────────────────────────────────────────

export type ExecDeps = {
  log: (line: string) => void;
  /** Runs a command with its output passed through; resolves the exit code. */
  run?: (argv: string[], env: Record<string, string> | undefined) => Promise<number>;
  /** The start-up check run on the written settings file. */
  validate?: (env: Record<string, string>, bind: { host: string; port: number }) => StartupProblem[];
  /** The environment for commands without their own (systemctl). */
  env: Record<string, string>;
  /** Runs a command and returns what it printed (for "is-active"). */
  capture?: (argv: string[], env: Record<string, string>) => Promise<{ code: number; stdout: string }>;
  /** Not used by the executor: the state check carries its own account id. */
  uid?: number;
  /** Waits between two questions to systemctl (review C7); default a timer. */
  sleep?: (ms: number) => Promise<void>;
  /** Installer slice 15: DeckTerm's company sign-in check, run again on the
   *  written settings file when it switches company sign-in on. */
  validateCompanySignIn?: (env: Record<string, string>) => Promise<StartupProblem[]>;
  /** Test seam only (fix round 1): how the written settings file is read
   *  back (default: the file itself). */
  readSettings?: (path: string) => Promise<string>;
};

class StopError extends Error {}
/** An undo that found its file replaced: the file is kept (review C4). */
class KeptError extends Error {}

async function captureOutput(argv: string[], env: Record<string, string>): Promise<{ code: number; stdout: string }> {
  return capture(argv, env);
}

async function defaultRun(argv: string[], env: Record<string, string> | undefined): Promise<number> {
  const proc = Bun.spawn(argv, { env, stdin: "ignore", stdout: "inherit", stderr: "inherit" });
  return proc.exited;
}

/**
 * Creates a file that must not exist yet; fails when anything is there. The
 * undo is registered right after the file exists, and a write that fails (a
 * full disk) removes the file at once, so no half-written file stays behind
 * to make the next run refuse (review C9).
 */
export async function createExclusive(
  path: string,
  content: string,
  mode: number,
  register: (undo: () => Promise<void>) => void = () => {},
  io: { open?: (path: string, flags: string, mode: number) => Promise<FileHandle> } = {},
): Promise<void> {
  const handle = await (io.open ?? open)(path, "wx", mode);
  // Hardening slice H1, review C4: the undo removes the file only while it is
  // still the one created here (same device and inode).
  const made = await lstat(path).catch(() => null);
  register(() => removeIfSame(path, made));
  try {
    await handle.writeFile(content, "utf8");
    await handle.chmod(mode);
  } catch (err) {
    await handle.close().catch(() => {});
    await unlink(path).catch(() => {});
    throw err;
  }
  await handle.close();
}

/** Removes the file only while it is the one seen in made (same device and
 *  inode); otherwise keeps it and says why (review C4). */
async function removeIfSame(path: string, made: Stats | null): Promise<void> {
  const now = await lstat(path).catch(() => null);
  if (!now) return;
  if (!made || now.dev !== made.dev || now.ino !== made.ino) {
    throw new KeptError("it is no longer the file this run created, so it was left in place");
  }
  await rm(path, { force: true });
}

/** The state folder is still what the plan saw: its real path is its path
 *  (no link anywhere in it), it is a folder this account owns, and the
 *  settings file still names it (review C4). Returns why not, or null. */
async function stateFolderProblem(path: string, check: { settingsFile: string; uid: number }): Promise<string | null> {
  const resolved = await realPathOrError(path);
  // Review C4: only "does not exist" means gone; any other error is a stop.
  if (resolved.code) return "the state folder cannot be checked (" + resolved.code + ")";
  const real = resolved.real;
  if (real === null) return null; // gone already: nothing to delete
  if (real !== path) return "the state folder's path now passes through a link";
  const info = await lstat(path).catch(() => null);
  if (!info || !info.isDirectory() || info.isSymbolicLink()) return "the state folder is no longer a folder";
  if (info.uid !== check.uid) return "the state folder is not owned by this account";
  const text = await readFile(check.settingsFile, "utf8").catch(() => null);
  if (text === null || parseEnvFile(text).values.DECKTERM_STATE_DIR !== path) {
    return "the settings file no longer names this state folder";
  }
  return null;
}

export async function executePlan(plan: InstallPlan & { status: "ready" }, deps: ExecDeps): Promise<number> {
  const run = deps.run ?? defaultRun;
  const validate = deps.validate ?? validateStartupConfig;
  const validateCompanySignIn = deps.validateCompanySignIn ?? (async (env: Record<string, string>) => (await validateOidcConfig(env)).problems);
  const log = deps.log;
  const created: Array<{ undo: () => Promise<void>; what: string; path?: string }> = [];
  const capture = deps.capture ?? captureOutput;
  const sleep = deps.sleep ?? ((ms: number) => new Promise<void>((done) => setTimeout(done, ms)));
  // Review C5: the files this run creates, for install.json.
  const createdFiles: CreatedFile[] = [];
  const noteCreated = async (path: string) => {
    const data = await readFile(path);
    createdFiles.push({ path, size: data.length, sha256: createHash("sha256").update(data).digest("hex") });
  };
  // Review C4: a folder above a path that another account could change.
  const unsafeAbove = async (path: string) => (plan.guard ? unsafeFolderAbove(dirname(path), plan.guard) : null);
  let committed = false;
  let n = 0;

  // Before anything runs: the state folder a --purge would delete is checked
  // now, and again right before the delete; so are the folders above every
  // path the plan removes.
  for (const step of plan.steps) {
    const a = step.action;
    if (a.kind === "remove" && a.verifyState) {
      const problem = await stateFolderProblem(a.path, a.verifyState);
      if (problem) {
        log("Stopped: " + problem + "; nothing was deleted.");
        return 1;
      }
    }
    if (a.kind === "remove" || a.kind === "remove-candidates") {
      const unsafe = await unsafeAbove(a.kind === "remove" ? a.path : join(a.sharedDir, ".candidate-"));
      if (unsafe) {
        log("Stopped: " + unsafe.dir + " " + unsafe.why + ", so another account could change what lies below it; nothing was deleted.");
        return 1;
      }
    }
  }

  try {
    for (const step of plan.steps) {
      const a = step.action;
      if (!step.title.startsWith("(")) log("[" + ++n + "] " + step.title);
      switch (a.kind) {
        case "mkdir": {
          if (await exists(a.path)) {
            const info = await lstat(a.path);
            if (!info.isDirectory()) throw new StopError(a.path + " exists and is not a folder");
            break;
          }
          // Create each missing parent, so a stop removes only what was created.
          const missing: string[] = [];
          for (let dir = a.path; !(await exists(dir)); dir = dirname(dir)) missing.unshift(dir);
          for (const dir of missing) {
            await mkdir(dir, { mode: dir === a.path ? a.mode : 0o700 });
            await chmod(dir, dir === a.path ? a.mode : 0o700);
            created.push({ what: "the folder " + dir, undo: () => rmdir(dir), path: dir });
          }
          break;
        }
        case "settings": {
          if (await exists(a.path)) throw new StopError("the settings file appeared while the installer ran; it was left as it is");
          const header =
            "# DeckTerm settings, written by scripts/install.ts. systemd reads this file\n" +
            "# for the service (EnvironmentFile=); the release driver reads it too.\n" +
            "# Keep it mode 0600: it holds sign-in settings.\n";
          // Created exclusively, so an existing file is never overwritten.
          await createExclusive(a.path, header, 0o600, (undo) => created.push({ what: "the settings file " + a.path, undo, path: a.path }));
          await writeEnvFileUpdates(a.path, a.values);
          // The update replaces the file with a new one (a rename), so its undo
          // now recognises that one (review C4).
          const rewritten = await lstat(a.path).catch(() => null);
          for (const item of created) if (item.path === a.path) item.undo = () => removeIfSame(a.path, rewritten);
          const info = await stat(a.path);
          if ((info.mode & 0o777) !== 0o600) throw new StopError("the settings file is not mode 0600");
          const readBack = parseEnvFile(await (deps.readSettings ?? ((path: string) => readFile(path, "utf8")))(a.path)).values;
          for (const [key, value] of Object.entries(a.values)) {
            if (readBack[key] !== value) throw new StopError("the settings file does not read back as written (" + key + ")");
          }
          // Fix round 1 (finding 2): the plan, not the written file, decides
          // that this is the company sign-in profile; the file must switch
          // sign-in on with exactly the planned values.
          const expected = a.companySignIn;
          if (expected) {
            const differ: string[] = [];
            if (readBack.DECKTERM_OIDC_REQUIRED !== "1") differ.push("DECKTERM_OIDC_REQUIRED");
            for (const [key, want] of [
              ["DECKTERM_OIDC_TENANT_ID", expected.tenantId],
              ["DECKTERM_OIDC_CLIENT_ID", expected.clientId],
              ["DECKTERM_OIDC_ISSUER", expected.issuer],
              ["DECKTERM_OIDC_REDIRECT_URI", expected.redirectUri],
            ] as const) {
              if (readBack[key] !== want) differ.push(key);
            }
            if (differ.length > 0) {
              throw new StopError(
                "the written settings file does not switch company sign-in on as planned (" + differ.join(", ") + " differ from the plan); nothing was started",
              );
            }
          }
          const errors = validate(readBack, { host: a.host, port: a.port }).filter((p) => p.level === "error");
          if (errors.length > 0) {
            throw new StopError(
              "DeckTerm's start-up check refuses the written settings file:\n" + errors.map((p) => "  - " + p.key + ": " + p.problem).join("\n"),
            );
          }
          // Installer slice 15: with company sign-in, the server's own sign-in
          // check on the file as written, key and certificate included, so the
          // service is never started with a file it would refuse.
          if (expected || readBack.DECKTERM_OIDC_REQUIRED === "1") {
            const signInErrors = (await validateCompanySignIn(readBack)).filter((p) => p.level === "error");
            if (signInErrors.length > 0) {
              throw new StopError(
                "DeckTerm's company sign-in check refuses the written settings file:\n" + signInErrors.map((p) => "  - " + p.key + ": " + p.problem + " Fix: " + p.fix).join("\n"),
              );
            }
          }
          break;
        }
        case "copy": {
          await copyFile(a.from, a.to, constants.COPYFILE_EXCL);
          // Its undo, too, removes the file only while it is the one copied here.
          const made = await lstat(a.to).catch(() => null);
          created.push({ what: "the file " + a.to, undo: () => removeIfSame(a.to, made), path: a.to });
          await chmod(a.to, a.mode);
          await noteCreated(a.to);
          break;
        }
        case "write": {
          await createExclusive(a.path, a.content, a.mode, (undo) => created.push({ what: "the file " + a.path, undo, path: a.path }));
          await noteCreated(a.path);
          break;
        }
        case "run": {
          if (a.expectInactive) {
            const unit = a.expectInactive;
            const inactive = (text: string) => ["inactive", "failed", "unknown"].includes(text);
            let answer = (await capture(a.argv, a.env ?? deps.env)).stdout.trim();
            // Review C7: ask again once a second, at most waitMs.
            for (let waited = 0; a.waitMs && waited < a.waitMs && !inactive(answer); waited += 1000) {
              await sleep(1000);
              answer = (await capture(a.argv, a.env ?? deps.env)).stdout.trim();
            }
            if (!inactive(answer)) {
              const shown = /^[a-z-]{1,20}$/.test(answer) ? answer : "in an unknown state";
              if (a.waitMs && unit === BACKUP_SERVICE) {
                throw new StopError(
                  "a backup is still running (" + unit + " is " + shown + ") " + a.waitMs / 1000 + " s after its timer was stopped; " +
                    "wait for it to finish, then run --uninstall again; nothing was removed. The timer stays stopped " +
                    "(to keep DeckTerm as it is: systemctl --user enable --now " + BACKUP_TIMER + ")",
                );
              }
              throw new StopError(
                unit === BACKUP_SERVICE
                  ? "a backup is running (" + unit + " is " + shown + "); wait for it to finish, then run --uninstall again; nothing was removed"
                  : unit + " is still " + shown + "; stop it first; nothing was removed",
              );
            }
            break;
          }
          const code = await run(a.argv, a.env ?? deps.env);
          if (code !== 0) {
            if (a.lenient) {
              log("    (exit " + code + "; going on)");
              break;
            }
            throw new StopError(
              (a.commits ? "the release driver stopped (exit " + code + "); it removed what it had created itself" : a.argv.slice(1).join(" ") + " failed (exit " + code + ")"),
            );
          }
          if (a.undo) {
            const undo = a.undo;
            created.push({ what: "(" + undo.slice(1).join(" ") + ")", undo: async () => void (await run(undo, deps.env)) });
          }
          if (a.commits) committed = true;
          break;
        }
        case "record": {
          const keys = Object.keys(a.record).sort();
          if (keys.join() !== [...INSTALL_RECORD_KEYS].sort().join()) throw new StopError("install.json would hold other facts than the design lists");
          const record: InstallRecord = { ...a.record, createdFiles: [...a.record.createdFiles, ...createdFiles] };
          await createExclusive(a.path, JSON.stringify(record, null, 2) + "\n", 0o600, (undo) => created.push({ what: "the file " + a.path, undo, path: a.path }));
          break;
        }
        case "remove": {
          if (a.verifyState) {
            const problem = await stateFolderProblem(a.path, a.verifyState);
            if (problem) throw new StopError(problem + "; the state folder was not deleted");
          }
          const unsafe = await unsafeAbove(a.path);
          if (unsafe) throw new StopError(unsafe.dir + " " + unsafe.why + "; " + a.path + " was not removed");
          if (a.created) {
            const kept = await notCreatedHere(a.path, a.created.recorded);
            if (kept) {
              log("    kept " + a.path + ": " + kept);
              break;
            }
          }
          await removePath(a.path, a.what);
          break;
        }
        case "remove-candidates": {
          const unsafe = await unsafeAbove(join(a.sharedDir, ".candidate-"));
          if (unsafe) throw new StopError(unsafe.dir + " " + unsafe.why + "; nothing in " + a.sharedDir + " was removed");
          const names = await readdir(a.sharedDir).catch(() => [] as string[]);
          for (const name of names.filter((n) => n.startsWith(".candidate-"))) await removePath(join(a.sharedDir, name), "tree");
          break;
        }
      }
    }
  } catch (err) {
    const message = err instanceof StopError ? err.message : err instanceof Error ? err.message : String(err);
    log("Stopped: " + message);
    if (committed) {
      log("The release is already live, so nothing was removed; fix the step above and run it by hand.");
      return 1;
    }
    if (created.length === 0) {
      log("Nothing had been created, so nothing was removed.");
      return 1;
    }
    log("Removing only what this run created:");
    let reload = false;
    for (const item of created.reverse()) {
      // Review C4: checked again right before each undo removal.
      const unsafe = item.path ? await unsafeAbove(item.path) : null;
      if (unsafe) {
        log("  - kept " + item.what + " (" + unsafe.dir + " " + unsafe.why + ", so it was not removed)");
        continue;
      }
      try {
        await item.undo();
        if (item.what.startsWith("the file ") && item.what.includes("/systemd/user/")) reload = true;
        log("  - removed " + item.what);
      } catch (err) {
        log("  - kept " + item.what + " (" + (err instanceof KeptError ? err.message : "it is no longer empty or could not be removed") + ")");
      }
    }
    if (reload && plan.steps.some((s) => s.action.kind === "run" && s.action.argv[1] === "--user")) {
      const systemctl = plan.steps.find((s) => s.action.kind === "run" && s.action.argv[1] === "--user")!.action as { argv: string[] };
      await run([systemctl.argv[0]!, "--user", "daemon-reload"], deps.env);
    }
    return 1;
  }
  for (const line of plan.finalLines) log(line);
  return 0;
}

/** Why a file must be kept although the plan removes it (review C5): it is
 *  not listed in install.json as created by the installer, or it changed
 *  since. null: remove it (or it is gone). */
async function notCreatedHere(path: string, recorded: CreatedFile | null): Promise<string | null> {
  if (!(await exists(path))) return null;
  if (!recorded) {
    return "install.json does not list it as a file the installer created (an install.json from an older installer, or a file added later); remove it yourself if it is not needed";
  }
  const data = await readFile(path).catch(() => null);
  if (data === null || data.length !== recorded.size || createHash("sha256").update(data).digest("hex") !== recorded.sha256) {
    return "it changed after the installer created it; remove it yourself if it is not needed";
  }
  return null;
}

async function removePath(path: string, what: "file" | "link" | "tree" | "empty-folder"): Promise<void> {
  const info = await lstat(path).catch(() => null);
  if (!info) return;
  if (what === "link") {
    if (!info.isSymbolicLink()) throw new StopError(path + " is not a link; it was left in place");
    await unlink(path);
  } else if (what === "file") {
    if (info.isDirectory()) throw new StopError(path + " is a folder; it was left in place");
    await unlink(path);
  } else if (what === "empty-folder") {
    if (info.isDirectory()) await rmdir(path).catch(() => {});
  } else {
    // A link is removed as a link; the tree it points to is never followed.
    if (info.isSymbolicLink()) await unlink(path);
    else await rm(path, { recursive: true, force: true });
  }
}

// ── Command line ─────────────────────────────────────────────────────────

export const USAGE = [
  "usage: bash scripts/install.sh --guide                      (start here: asks a few questions, then shows the command and the plan)",
  "       bash scripts/install.sh --public-origin <https://host> [options]",
  "       bash scripts/install.sh --adopt",
  "       bash scripts/install.sh --uninstall [--purge]",
  "",
  "--guide takes no other option: at the end it prints the whole command, to keep, review or run again (add --sudo there if you want it).",
  "",
  "options for a new install:",
  "  --publish-mode cloudflare-access|cloudflare-tunnel   (default cloudflare-access)",
  "  --cf-team <team name> --cf-aud <AUD tag>             (cloudflare-access)",
  "  --single-tenant                                      (needed for cloudflare-tunnel)",
  "  --port <port>                                        (default: the first free one from 4173)",
  "  --state-dir <absolute folder>                        (default ~/.deckterm)",
  "  --allowed-roots <folder,folder>                      (default: the home folder)",
  "  --owner-email <address>                              (cloudflare-access: that account finishes setup, no token)",
  "  --isolation                                          (per-user isolation: adds the launch broker to the root step)",
  "  --with-backup                                        (installs the daily backup timer)",
  "  --sudo                                               (runs the two printed root-step lines with sudo, after showing them)",
  "",
  "company sign-in with Microsoft Entra ID instead of Cloudflare Access (install guide, section 8):",
  "  --entra-tenant <Directory (tenant) ID>               (from the app registration's Overview page)",
  "  --entra-client-id <Application (client) ID>          (from the same page)",
  "  --entra-key-file <absolute path>                     (the private key made with the guide's openssl command, mode 600)",
  "  --entra-cert-file <absolute path>                    (the certificate uploaded to the app registration)",
  "  DeckTerm then runs behind your TLS reverse proxy (publish mode nginx); not with --cf-team, --cf-aud or --owner-email.",
].join("\n");

export class UsageError extends Error {}

/** The options that take a value, and the flag each one sets (parseArgs, and
 *  the guide, which names an option only through this table). */
export const VALUE_FLAGS: Readonly<Record<string, keyof InstallFlags>> = {
  "--public-origin": "publicOrigin",
  "--publish-mode": "publishMode",
  "--cf-team": "cfTeam",
  "--cf-aud": "cfAud",
  "--port": "port",
  "--allowed-roots": "allowedRoots",
  "--owner-email": "ownerEmail",
  "--state-dir": "stateDir",
  "--entra-tenant": "entraTenant",
  "--entra-client-id": "entraClientId",
  "--entra-key-file": "entraKeyFile",
  "--entra-cert-file": "entraCertFile",
};

export function parseArgs(argv: string[]): InstallFlags {
  const flags: InstallFlags = {
    mode: "install",
    singleTenant: false,
    isolation: false,
    withBackup: false,
    sudo: false,
    purge: false,
  };
  const valueFlags = VALUE_FLAGS;
  let uninstall = false;
  let adopt = false;
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i]!;
    const eq = arg.indexOf("=");
    const name = arg.startsWith("--") && eq > 0 ? arg.slice(0, eq) : arg;
    if (Object.hasOwn(valueFlags, name)) {
      const value = eq > 0 && arg.startsWith("--") ? arg.slice(eq + 1) : argv[++i];
      if (value === undefined) throw new UsageError(name + " needs a value");
      const key = valueFlags[name]!;
      if (flags[key] !== undefined) throw new UsageError(name + " is given twice");
      (flags as Record<string, unknown>)[key] = value;
      continue;
    }
    switch (arg) {
      case "--single-tenant": flags.singleTenant = true; break;
      case "--isolation": flags.isolation = true; break;
      case "--with-backup": flags.withBackup = true; break;
      case "--sudo": flags.sudo = true; break;
      case "--purge": flags.purge = true; break;
      case "--uninstall": uninstall = true; break;
      case "--adopt": adopt = true; break;
      default:
        // The argument itself is not echoed: it could be a pasted secret.
        throw new UsageError("unknown argument (number " + (i + 1) + ")");
    }
  }
  if (uninstall && adopt) throw new UsageError("--uninstall and --adopt cannot be combined");
  flags.mode = uninstall ? "uninstall" : adopt ? "adopt" : "install";
  return flags;
}

export type MainDeps = GatherDeps & {
  log: (line: string) => void;
  readLine: (prompt: string) => Promise<string | null>;
  run?: ExecDeps["run"];
  validate?: ExecDeps["validate"];
  validateCompanySignIn?: ExecDeps["validateCompanySignIn"];
  readSettings?: ExecDeps["readSettings"];
  now?: () => Date;
  /** Guided mode only: the plan the person said yes to. The installer prints
   *  its plan again only when it differs (GUIDE_PLAN_CHANGED), and then asks
   *  again before it carries anything out (round 4): again() gives null for
   *  yes, or the exit code to end with. */
  approved?: { plan: string[]; again: () => Promise<number | null> };
};

const ROOT_REFUSAL =
  "install: refused: this installer never runs as root. Run it as the account DeckTerm will run under; the root step is a separate command it prints.";

export async function runInstaller(argv: string[], deps: MainDeps): Promise<number> {
  // Guided mode stands alone: the dialogue is never the way to a root command
  // (--sudo), and no other option is mixed into its answers.
  if (argv.includes("--guide")) {
    if (argv.length !== 1) {
      deps.log(GUIDE_STANDS_ALONE);
      return 2;
    }
    return runGuide(deps);
  }
  // Only a run with no arguments at all gets this line; then the same output as before.
  if (argv.length === 0) deps.log(GUIDE_POINTER);
  if (argv.includes("--help") || argv.includes("-h")) {
    deps.log(USAGE);
    return 0;
  }
  let flags: InstallFlags;
  try {
    flags = parseArgs(argv);
  } catch (err) {
    deps.log("install: " + (err as Error).message);
    deps.log(USAGE);
    return 2;
  }
  if (deps.euid === 0) {
    deps.log(ROOT_REFUSAL);
    return 1;
  }
  if (flags.mode === "uninstall" && flags.purge) {
    flags.typedPath = await deps.readLine(
      "--purge deletes the state folder (DECKTERM_STATE_DIR in ~/apps/deckterm/shared/.env) with its database.\nType that folder's path exactly to confirm: ",
    );
  }
  const now = deps.now ?? (() => new Date());
  const env = { PATH: deps.path, HOME: deps.home, LANG: "C.UTF-8", XDG_RUNTIME_DIR: deps.xdgRuntimeDir ?? "/run/user/" + deps.uid };
  let facts = await gatherFacts(flags, deps);
  let plan = planInstall(facts, flags, now());
  const approved = deps.approved;
  const lines = formatPlan(plan, facts, approved !== undefined);
  const changed = approved !== undefined && lines.join("\n") !== approved.plan.join("\n");
  if (approved === undefined || changed) {
    if (changed) deps.log(GUIDE_PLAN_CHANGED);
    for (const line of lines) deps.log(line);
  }
  // Guided mode: a plan that is not the one the person said yes to is asked
  // about again before anything is carried out; a no writes nothing.
  if (changed && approved && plan.status === "ready") {
    const end = await approved.again();
    if (end !== null) return end;
  }

  if (plan.status === "root-step-needed" && flags.sudo && !plan.rootStep.note) {
    // Review C1: the same two lines as printed for a person: copy the one
    // root script to a place only root can write, then run that copy.
    const rootScript = join(facts.sourceDir, ROOT_SCRIPT_SOURCE);
    // Review F2: the root script again, right before sudo copies it.
    const unsafe = await unsafeSourceFile(rootScript, facts.ancestorGuard ?? { uid: deps.uid, privateGid: null, trusted: [] });
    if (unsafe) {
      deps.log("install: refused: " + sourceRefusal(ROOT_SCRIPT_SOURCE, unsafe, facts.user) + " (it changed after the check above; the root step was not run).");
      return 1;
    }
    const commands = rootCopyCommands(rootScript, plan.rootStep.argv.slice(2));
    deps.log("Running the root step with sudo, exactly the two lines shown above:");
    for (const line of plan.rootStep.personLines) deps.log("  " + line);
    for (const argv of commands) {
      const code = await (deps.run ?? defaultRun)([facts.tools.sudo!, ...argv.slice(1)], env);
      if (code !== 0) {
        deps.log("The root step stopped (exit " + code + "); nothing else was done.");
        return 1;
      }
    }
    facts = await gatherFacts(flags, deps);
    plan = planInstall(facts, flags, now());
    if (plan.status === "root-step-needed") {
      deps.log("The root step ran, but the machine still is not ready:");
      for (const why of plan.rootStep.missing) deps.log("  - " + why);
      return 1;
    }
    for (const line of formatPlan(plan, facts)) deps.log(line);
  }

  if (plan.status === "refused" || plan.status === "root-step-needed") return 1;
  if (plan.status === "nothing-to-do") return 0;
  return executePlan(plan, { log: deps.log, run: deps.run, validate: deps.validate, validateCompanySignIn: deps.validateCompanySignIn, readSettings: deps.readSettings, env });
}

// ── Guided mode ──────────────────────────────────────────────────────────
//
// bash scripts/install.sh --guide asks a few questions in plain words and
// turns the answers into the argument list a person would otherwise type. It
// holds no rule of its own about which values or combinations are valid:
// after each answer the argument list so far goes through parseArgs,
// gatherFacts and planInstall, exactly as in a flag-driven run, and a refusal
// that names the question's option, or that this answer alone brought in, is
// shown and the question asked again; a refusal no answer can change is shown
// before the first question, and the guide stops. Then it prints the same install as one
// command and the installer's plan, and only after a final yes does it call
// runInstaller with that argument list: the same code path as the command,
// never with --sudo. Nothing is written, created or started before that yes
// (gatherFacts only reads the machine). The guide prints back only values it
// asked for by name and the installer accepted (in that command); an answer it
// does not take is never repeated, and the installer's refusals repeat none.

/** The extra first line of a run with no arguments at all. */
export const GUIDE_POINTER =
  "New here? bash scripts/install.sh --guide asks a few questions, then shows the command and the plan before anything changes.";
/** --guide with anything else, --sudo included: one line, nothing asked. */
export const GUIDE_STANDS_ALONE =
  "install: --guide stands alone: run bash scripts/install.sh --guide with nothing after it. It prints the whole command at the end; add an option such as --sudo to that command instead.";
export const GUIDE_INPUT_ENDED =
  "The guide stops: the input ended (no terminal, or a closed pipe) before every question was answered. Nothing was changed.";
export const GUIDE_THREE_TIMES =
  "The guide stops: three answers to the same question were not accepted. Nothing was changed. docs/install-dedicated-server.md explains each value.";
export const GUIDE_KEY_PASTED =
  "The guide stops: that looks like a key or certificate. The guide takes only the path of a file, never its contents, so it read the rest of the pasted block without keeping it. Nothing was changed. Section 8.3 of docs/install-dedicated-server.md makes the key file; give its path.";
export const GUIDE_ROOT_STEP_AGAIN = "After the root step, run this again:";
/** Before the guide reads on after the first line of a pasted key, so that a
 *  person who typed or pasted only that line does not wait on silence. */
export const GUIDE_PEM_READING =
  "That looks like the start of a key or certificate. The guide now reads the rest of what was pasted, without keeping it; if nothing follows, press Ctrl-D to end.";
/** Before the first question, over the refusals no answer can change (the
 *  release, Bun, tmux, an earlier install, the machine), one per line. */
export const GUIDE_BEFORE_ANY_QUESTION =
  "Before any question: DeckTerm cannot be installed from here yet, and no answer to a question can change that:";
export const GUIDE_FIX_THEN_AGAIN =
  "Fix what the list names, then start the guide again: bash scripts/install.sh --guide. Nothing was changed.";
/** After the yes, when the installer's plan is not the one the person saw. */
export const GUIDE_PLAN_CHANGED =
  "The machine changed after the plan above was shown, so the installer's plan is now different. Its plan now:";
/** Then asked once more, before anything is carried out (round 4). */
export const GUIDE_ASK_AGAIN = "Install with this plan? [y/N]: ";
/** Company sign-in: the key or the certificate file (or both) does not
 *  exist yet. Named by its question, with where the guide says how to make
 *  the pair; such an answer is not counted as one of the three tries. */
export function guideMissingPairNote(missing: Array<"key" | "cert">): string {
  const which =
    missing.length > 1
      ? 'Neither the file at "Key file" nor the one at "Certificate file" exists yet.'
      : missing[0] === "key"
        ? 'The file you gave at "Key file" does not exist yet.'
        : 'The file you gave at "Certificate file" does not exist yet.';
  return which + ' Make the pair on this server with the openssl command in section 8.3, "Make the key and certificate", of docs/install-dedicated-server.md, then press Enter here.';
}

type GuideWay = "access" | "tunnel" | "entra";
type GuideValueKey =
  | "publicOrigin"
  | "cfTeam"
  | "cfAud"
  | "ownerEmail"
  | "entraTenant"
  | "entraClientId"
  | "entraKeyFile"
  | "entraCertFile"
  | "port"
  | "stateDir"
  | "allowedRoots";

/** The answers so far; only guideArgs turns them into options. */
export type GuideAnswers = {
  way: GuideWay | null;
  values: Partial<Record<GuideValueKey, string>>;
  isolation: boolean;
  withBackup: boolean;
};

type GuideState = {
  answers: GuideAnswers;
  /** "Keep these?" for the port, the state folder and the allowed folders. */
  keepDefaults: boolean;
  /** Questions of those three asked anyway, because the installer refused their default. */
  askAlso: Set<string>;
};

/** The options a Cloudflare Tunnel for one person becomes (install guide 1.5). */
const GUIDE_TUNNEL_OPTIONS = ["--publish-mode", "cloudflare-tunnel", "--single-tenant"];
const GUIDE_VALUE_ORDER: GuideValueKey[] = [
  "cfTeam",
  "cfAud",
  "ownerEmail",
  "entraTenant",
  "entraClientId",
  "entraKeyFile",
  "entraCertFile",
  "port",
  "stateDir",
  "allowedRoots",
];
const GUIDE_DEFAULTED = ["port", "stateDir", "allowedRoots"];

function guideOption(key: keyof InstallFlags): string {
  const found = Object.entries(VALUE_FLAGS).find(([, flag]) => flag === key);
  if (!found) throw new Error("no installer option sets " + key);
  return found[0];
}

/** The argument list the answers make, in a fixed order. Never --sudo. */
export function guideArgs(a: GuideAnswers): string[] {
  const argv: string[] = [];
  const add = (key: GuideValueKey) => {
    const value = a.values[key];
    if (value !== undefined) argv.push(guideOption(key), value);
  };
  add("publicOrigin");
  if (a.way === "tunnel") argv.push(...GUIDE_TUNNEL_OPTIONS);
  for (const key of GUIDE_VALUE_ORDER) add(key);
  if (a.isolation) argv.push("--isolation");
  if (a.withBackup) argv.push("--with-backup");
  return argv;
}

/** The questions for the answers so far, in order; all: with the three
 *  defaulted ones even when they are kept. */
function guideQuestionIds(s: GuideState, all = false): string[] {
  const way = s.answers.way;
  const ids = ["way", "publicOrigin"];
  if (way === "access") ids.push("cfTeam", "cfAud", "ownerEmail");
  if (way === "entra") ids.push("entraTenant", "entraClientId", "entraKeyFile", "entraCertFile");
  if (way !== "tunnel") ids.push("isolation");
  ids.push("withBackup", "defaults");
  for (const id of GUIDE_DEFAULTED) if (all || !s.keepDefaults || s.askAlso.has(id)) ids.push(id);
  return ids;
}

type GuideQuestion = {
  /** The options whose refusals belong to this question. */
  options: string[];
  /** The question with its one-line explanation; the last line is the prompt. */
  text: string[];
  /** Takes the trimmed answer. Returns why it was not taken (only the guide's
   *  own questions of form: 1, 2 or 3; y or n; an empty answer with no
   *  default), or null. */
  take: (answer: string, s: GuideState, home: string) => string | null;
  /** Removes this question's part of the answers. */
  clear: (s: GuideState) => void;
};

const GUIDE_ANSWER_NEEDED = "this question needs an answer; it has no default.";
/** Arrow keys and pasted binary arrive as control characters. They never reach
 *  the checks: a command line cannot carry a NUL byte at all, and the installer
 *  refuses the others in a value anyway. */
const GUIDE_CONTROL_CHARACTER = "the answer holds a control character (an arrow key, or something pasted); type it again.";
const GUIDE_Y_OR_N = "answer y or n, or press Enter for the value in brackets.";

function guideYesNo(answer: string, fallback: boolean): boolean | null {
  const a = answer.toLowerCase();
  if (a === "") return fallback;
  if (a === "y" || a === "yes") return true;
  if (a === "n" || a === "no") return false;
  return null;
}

/** ~ and ~/... as the shell turns them into the home folder at the start of a word. */
function guideHomePath(value: string, home: string): string {
  if (value === "~") return home;
  return value.startsWith("~/") ? home + value.slice(1) : value;
}

function guideValue(
  key: GuideValueKey,
  q: { text: string[]; required?: boolean; fallback?: string; path?: boolean; normalize?: (value: string, home: string) => string },
): GuideQuestion {
  return {
    options: [guideOption(key)],
    text: q.text,
    take: (answer, s, home) => {
      let value = answer === "" ? q.fallback : answer;
      if (value === undefined) {
        if (q.required) return GUIDE_ANSWER_NEEDED;
        delete s.answers.values[key];
        return null;
      }
      if (q.path) value = guideHomePath(value, home);
      if (q.normalize) value = q.normalize(value, home);
      s.answers.values[key] = value;
      return null;
    },
    clear: (s) => {
      delete s.answers.values[key];
    },
  };
}

function guideYesNoQuestion(text: string[], fallback: boolean, set: (s: GuideState, value: boolean) => void, options: string[]): GuideQuestion {
  return {
    options,
    text,
    take: (answer, s) => {
      const value = guideYesNo(answer, fallback);
      if (value === null) return GUIDE_Y_OR_N;
      set(s, value);
      return null;
    },
    clear: (s) => set(s, false),
  };
}

const GUIDE_QUESTIONS: Record<string, GuideQuestion> = {
  way: {
    options: ["--publish-mode", "--single-tenant"],
    text: [
      "How will people reach DeckTerm?",
      "  1. A team, through Cloudflare Access: Cloudflare asks each person to sign in, and DeckTerm checks Cloudflare's signed token.",
      "  2. Only you, through a Cloudflare Tunnel: DeckTerm trusts what the tunnel tells it, so this is for one person.",
      "  3. A company, with Microsoft Entra ID (people's work accounts), behind the company's own reverse proxy (nginx or another) on this server.",
      "Answer [1]: ",
    ],
    take: (answer, s) => {
      let way: GuideWay;
      if (answer === "" || answer === "1") way = "access";
      else if (answer === "2") way = "tunnel";
      else if (answer === "3") way = "entra";
      else return "answer 1, 2 or 3, or press Enter for 1.";
      s.answers.way = way;
      // An answer that belongs only to another way does not travel along.
      const kept = guideQuestionIds(s, true);
      for (const key of Object.keys(s.answers.values) as GuideValueKey[]) if (!kept.includes(key)) delete s.answers.values[key];
      if (way === "tunnel") s.answers.isolation = false;
      return null;
    },
    clear: (s) => {
      s.answers.way = null;
    },
  },
  publicOrigin: guideValue("publicOrigin", {
    text: [
      "The public address people will open in a browser, such as https://deckterm.example.test (https:// is added when you leave it out).",
      "Address: ",
    ],
    required: true,
    normalize: (value) => (/^[A-Za-z][A-Za-z0-9+.-]*:\/\//.test(value) ? value : "https://" + value).replace(/\/+$/, ""),
  }),
  cfTeam: guideValue("cfTeam", {
    text: ["Your Cloudflare Zero Trust team name: the part before .cloudflareaccess.com.", "Team name: "],
    required: true,
  }),
  cfAud: guideValue("cfAud", {
    text: [
      "The audience (AUD) tag of the Access application for this address: Zero Trust > Access > Applications > the application's \"Application Audience (AUD) Tag\".",
      "AUD tag: ",
    ],
    required: true,
  }),
  ownerEmail: guideValue("ownerEmail", {
    text: [
      "Optional: the e-mail address of the first owner, who then finishes setup with one click instead of a one-time setup token. Press Enter to use the token.",
      "Owner e-mail [none]: ",
    ],
  }),
  entraTenant: guideValue("entraTenant", {
    text: [
      "The Directory (tenant) ID from the Overview page of DeckTerm's app registration; the company's Entra administrator sends it (install guide 8.2).",
      "Tenant ID: ",
    ],
    required: true,
  }),
  entraClientId: guideValue("entraClientId", {
    text: ["The Application (client) ID from the same Overview page.", "Client ID: "],
    required: true,
  }),
  entraKeyFile: guideValue("entraKeyFile", {
    text: [
      "The full path of the private key file. You make it on this server with the openssl command in section 8.3 of docs/install-dedicated-server.md. Give the path, never the key itself.",
      "Key file [~/.config/deckterm/deckterm-oidc-key.pem]: ",
    ],
    fallback: "~/.config/deckterm/deckterm-oidc-key.pem",
    path: true,
  }),
  entraCertFile: guideValue("entraCertFile", {
    text: [
      "The full path of the certificate file the same command made; the Entra administrator uploads this file.",
      "Certificate file [~/.config/deckterm/deckterm-oidc-cert.pem]: ",
    ],
    fallback: "~/.config/deckterm/deckterm-oidc-cert.pem",
    path: true,
  }),
  isolation: guideYesNoQuestion(
    [
      "Should every person get their own Unix account (per-user isolation)? Then nobody can reach another person's files. With yes, an administrator runs a root step from a root-owned copy of the release first; the install happens after that (install guide, section 7).",
      "Per-user isolation? [y/N]: ",
    ],
    false,
    (s, value) => {
      s.answers.isolation = value;
    },
    ["--isolation"],
  ),
  withBackup: guideYesNoQuestion(
    ["A daily backup of DeckTerm's database, kept in the state folder (the newest 7)?", "Daily backup? [Y/n]: "],
    true,
    (s, value) => {
      s.answers.withBackup = value;
    },
    ["--with-backup"],
  ),
  defaults: {
    options: [],
    text: [
      "Port: the first free one in " + SERVICE_PORT_RANGE + " (DeckTerm listens on 127.0.0.1 only). State folder: ~/.deckterm. Allowed folders (what the Files and Git panels may open): your home folder.",
      "Keep these? [Y/n]: ",
    ],
    take: (answer, s) => {
      const keep = guideYesNo(answer, true);
      if (keep === null) return GUIDE_Y_OR_N;
      s.keepDefaults = keep;
      return null;
    },
    clear: () => {},
  },
  port: guideValue("port", { text: ["The local port.", "Port [first free in " + SERVICE_PORT_RANGE + "]: "] }),
  stateDir: guideValue("stateDir", {
    text: ["The state folder, where DeckTerm keeps its database: a new or empty folder.", "State folder [~/.deckterm]: "],
    path: true,
  }),
  allowedRoots: guideValue("allowedRoots", {
    text: ["The folders the Files and Git panels may open, separated by commas.", "Allowed folders [your home folder]: "],
    normalize: (value, home) =>
      value
        .split(",")
        .map((root) => guideHomePath(root.trim(), home))
        .filter(Boolean)
        .join(","),
  }),
};

function guidePrompt(question: GuideQuestion, reasons: string[], note?: string): string {
  const lines = [""];
  if (note) lines.push(note);
  if (reasons.length === 1) lines.push("Not accepted: " + reasons[0]);
  else if (reasons.length > 1) lines.push("Not accepted:", ...reasons.map((reason) => "  - " + reason));
  lines.push(...question.text);
  return lines.join("\n");
}

/** Whether a refusal names this option (as a word, not inside a longer one). */
function namesOption(refusal: string, option: string): boolean {
  for (let at = refusal.indexOf(option); at !== -1; at = refusal.indexOf(option, at + 1)) {
    const before = at === 0 ? "" : refusal[at - 1]!;
    const after = refusal[at + option.length] ?? "";
    if (!/[A-Za-z0-9-]/.test(before) && !/[A-Za-z0-9-]/.test(after)) return true;
  }
  return false;
}

/** The key and certificate questions asked again: the path given before is
 *  in the brackets, and Enter keeps it. */
function guideQuestionFor(id: string, s: GuideState, home: string): GuideQuestion {
  const question = GUIDE_QUESTIONS[id]!;
  if (id !== "entraKeyFile" && id !== "entraCertFile") return question;
  const value = s.answers.values[id];
  if (value === undefined) return question;
  const label = id === "entraKeyFile" ? "Key file" : "Certificate file";
  return guideValue(id, { text: [question.text[0]!, label + " [" + tilde(value, home) + "]: "], fallback: value, path: true });
}

/** Which of the two company sign-in files given so far does not exist. */
async function guideMissingFiles(values: GuideAnswers["values"]): Promise<Array<"key" | "cert">> {
  const missing: Array<"key" | "cert"> = [];
  for (const [which, path] of [["key", values.entraKeyFile], ["cert", values.entraCertFile]] as const) {
    if (path === undefined) continue;
    const code = await lstat(path).then(
      () => null,
      (err) => (err as NodeJS.ErrnoException)?.code ?? "error",
    );
    if (code === "ENOENT") missing.push(which);
  }
  return missing;
}

/** The port question in plain words: the installer's own refusals name its
 *  option, which a person answering the guide never typed. */
function guideReasons(id: string, reasons: string[]): string[] {
  if (id !== "port") return reasons;
  return reasons.map((reason) => {
    if (reason.startsWith("no free port in ")) return "No free port in " + SERVICE_PORT_RANGE + ": type a port.";
    return reason
      .replace("choose another --port or leave it out", "type another port, or press Enter for the first free one")
      .replace(/^--port must be/, "The port must be")
      .replace(/--port/g, "the port");
  });
}

function guideCopy(s: GuideState): GuideState {
  return { answers: { ...s.answers, values: { ...s.answers.values } }, keepDefaults: s.keepDefaults, askAlso: new Set(s.askAlso) };
}

const PEM_BEGIN = /-----BEGIN [A-Z0-9 ]*-----/;
const PEM_END = /-----END [A-Z0-9 ]*-----/;

export async function runGuide(deps: MainDeps): Promise<number> {
  if (deps.euid === 0) {
    deps.log(ROOT_REFUSAL);
    return 1;
  }
  const now = deps.now ?? (() => new Date());
  const planned = async (argv: string[]) => {
    const flags = parseArgs(argv);
    const facts = await gatherFacts(flags, deps);
    return { facts, plan: planInstall(facts, flags, now()) };
  };
  const refusalsFor = async (argv: string[]) => {
    const { plan } = await planned(argv);
    return plan.status === "refused" ? plan.refusals : [];
  };

  // A host that is already installed: the plan says so before it looks at any option.
  const start = await planned([]);
  if (start.plan.status === "nothing-to-do") {
    for (const line of formatPlan(start.plan, start.facts)) deps.log(line);
    return 0;
  }
  // Or installed, with the root step for per-user isolation left to do.
  if (start.plan.status === "root-step-needed" && start.plan.installed) {
    for (const line of formatPlan(start.plan, start.facts, true)) deps.log(line);
    return 1;
  }
  // Refusals no answer can change (the release, Bun, tmux, an earlier install,
  // the machine) come before the first question, and the guide stops there.
  // They are those of the plan with the defaults and without the daily backup
  // (round 4): a refusal that only the backup brings, such as backup units of
  // an earlier install, belongs to the backup question, where a no avoids it.
  // A refusal that names an option a question sets belongs to that question,
  // and one that goes away with another state folder belongs to the state
  // folder question; neither stops the guide here.
  const asked = Object.values(GUIDE_QUESTIONS).flatMap((q) => q.options);
  let early = (start.plan.status === "refused" ? start.plan.refusals : []).filter((r) => !asked.some((option) => namesOption(r, option)));
  if (early.length > 0) {
    const elsewhere = await refusalsFor(["--state-dir", join(deps.home, ".deckterm-guide-check")]);
    early = early.filter((r) => elsewhere.includes(r));
  }
  if (early.length > 0) {
    deps.log(GUIDE_BEFORE_ANY_QUESTION);
    for (const refusal of early) deps.log("  - " + refusal);
    deps.log(GUIDE_FIX_THEN_AGAIN);
    return 1;
  }

  deps.log("DeckTerm guided install: a few questions, then the same install as one command and the installer's plan.");
  deps.log("Nothing on this machine changes until you answer yes at the end. Press Enter to take the value in [brackets].");
  deps.log("Your answers are shown again at the end as one command. None of them is a secret, so never paste a password, token or key.");

  const s: GuideState = { answers: { way: null, values: {}, isolation: false, withBackup: false }, keepDefaults: true, askAlso: new Set() };
  const answered = new Set<string>();
  const strikes = new Map<string, number>();
  const reasonsFor = new Map<string, string[]>();
  // A line shown before a question asked again that is not a refusal.
  const notes = new Map<string, string>();
  // Counts a refused answer; true when it was the third for that question.
  const notAccepted = (id: string, reasons: string[]): boolean => {
    const count = (strikes.get(id) ?? 0) + 1;
    strikes.set(id, count);
    reasonsFor.set(id, guideReasons(id, reasons));
    return count >= 3;
  };
  const stop = () => {
    deps.log(GUIDE_THREE_TIMES);
    return 1;
  };
  // A pasted key or certificate, at any question: read it to its end, so that
  // no line of it reaches the shell after the guide stops, and keep none of it.
  // One line first, so that a person who typed or pasted only the first line
  // knows why nothing happens and how to end it.
  const pastedKey = async (answer: string): Promise<boolean> => {
    if (!PEM_BEGIN.test(answer)) return false;
    if (!PEM_END.test(answer)) {
      deps.log(GUIDE_PEM_READING);
      for (let n = 0; n < 500; n++) {
        const line = await deps.readLine("");
        if (line === null || PEM_END.test(line)) break;
      }
    }
    deps.log(GUIDE_KEY_PASTED);
    return true;
  };

  for (;;) {
    const id = guideQuestionIds(s).find((q) => !answered.has(q));
    if (id === undefined) break;
    const question = guideQuestionFor(id, s, deps.home);
    const raw = await deps.readLine(guidePrompt(question, reasonsFor.get(id) ?? [], notes.get(id)));
    reasonsFor.delete(id);
    notes.delete(id);
    if (raw === null) {
      deps.log(GUIDE_INPUT_ENDED);
      return 1;
    }
    const answer = raw.trim();
    if (await pastedKey(answer)) return 1;
    const formProblem = /[\x00-\x1f\x7f]/.test(answer) ? GUIDE_CONTROL_CHARACTER : question.take(answer, s, deps.home);
    if (formProblem !== null) {
      if (notAccepted(id, [formProblem])) return stop();
      continue;
    }

    // The installer's own checks, on everything answered so far.
    const { facts, plan } = await planned(guideArgs(s.answers));
    // Company sign-in: a key or certificate file that does not exist yet is
    // not a wrong answer. Once DeckTerm's own check has run on both paths, the
    // guide names the missing file by its question, says where the pair is
    // made, and asks that question again without counting a try; the paths
    // given stay. A file that exists and is wrong still counts.
    if ((id === "entraKeyFile" || id === "entraCertFile") && facts.companySignIn) {
      const missing = await guideMissingFiles(s.answers.values);
      if (missing.length > 0) {
        const other = id === "entraKeyFile" ? "entraCertFile" : "entraKeyFile";
        const target = missing.includes(id === "entraKeyFile" ? "key" : "cert") ? id : other;
        answered.add(id);
        answered.delete(target);
        notes.set(target, guideMissingPairNote(missing));
        continue;
      }
    }
    const after = plan.status === "refused" ? plan.refusals : [];
    const order = guideQuestionIds(s);
    const every = guideQuestionIds(s, true);
    const own: string[] = [];
    const back = new Map<string, string[]>();
    const unskip = new Map<string, string[]>();
    let before: string[] | null = null;
    for (const refusal of after) {
      const named = every.filter((q) => GUIDE_QUESTIONS[q]!.options.some((option) => namesOption(refusal, option)));
      if (named.includes(id)) {
        own.push(refusal);
        continue;
      }
      const earlier = order.filter((q) => named.includes(q) && answered.has(q));
      if (earlier.length > 0) {
        back.set(earlier[0]!, [...(back.get(earlier[0]!) ?? []), refusal]);
        continue;
      }
      const kept = named.filter((q) => !order.includes(q));
      if (kept.length > 0 && (id === "defaults" || answered.has("defaults"))) {
        unskip.set(kept[0]!, [...(unskip.get(kept[0]!) ?? []), refusal]);
        continue;
      }
      if (named.length === 0) {
        // A refusal that names no option belongs to this answer when the
        // argument list without it does not bring it (a state folder under a
        // shared folder, a drop-in that rules out isolation).
        if (before === null) {
          const without = guideCopy(s);
          question.clear(without);
          before = await refusalsFor(guideArgs(without.answers));
        }
        if (!before.includes(refusal)) own.push(refusal);
      }
      // Anything else names a question still to come, or the machine: the plan shows it.
    }
    if (own.length > 0) {
      question.clear(s);
      if (notAccepted(id, own)) return stop();
      continue;
    }
    answered.add(id);
    if (back.size > 0) {
      for (const [q, reasons] of back) {
        answered.delete(q);
        if (notAccepted(q, reasons)) return stop();
      }
      continue;
    }
    for (const [q, reasons] of unskip) {
      s.askAlso.add(q);
      reasonsFor.set(q, guideReasons(q, reasons));
    }
  }

  const argv = guideArgs(s.answers);
  const final = await planned(argv);
  const planLines = formatPlan(final.plan, final.facts, true);
  if (final.plan.status === "nothing-to-do") {
    for (const line of planLines) deps.log(line);
    return 0;
  }
  // It starts in the folder the guide ran from, so it works from anywhere.
  const command = ["cd", deps.sourceDir].map(shellWord).join(" ") + " && " + ["bash", "scripts/install.sh", ...argv].map(shellWord).join(" ");
  deps.log("");
  deps.log('The same install as one command: keep it, or run it on another server without the questions (once it has installed here, running it again on this server says "Nothing to do"):');
  deps.log("  " + command);
  deps.log("");
  for (const line of planLines) deps.log(line);
  if (final.plan.status === "root-step-needed") {
    deps.log(GUIDE_ROOT_STEP_AGAIN);
    deps.log("  " + command);
    return 1;
  }
  if (final.plan.status === "refused") {
    deps.log("Fix what the list names, then run this again:");
    deps.log("  " + command);
    return 1;
  }
  // A yes or no, no by default: null for yes, else the exit code to end with
  // (a no writes nothing; three answers that are neither end the guide).
  const yesOrEnd = async (question: string, noLine: string): Promise<number | null> => {
    let reason = "";
    for (let tries = 0; ; ) {
      const raw = await deps.readLine("\n" + (reason ? "Not accepted: " + reason + "\n" : "") + question);
      if (raw === null) {
        deps.log(GUIDE_INPUT_ENDED);
        return 1;
      }
      if (await pastedKey(raw.trim())) return 1;
      const yes = guideYesNo(raw.trim(), false);
      if (yes === null) {
        if (++tries >= 3) return stop();
        reason = GUIDE_Y_OR_N;
        continue;
      }
      if (!yes) {
        deps.log(noLine);
        return 0;
      }
      return null;
    }
  };
  const end = await yesOrEnd("Install now? [y/N]: ", "Nothing was installed. To install later, run the command above.");
  if (end !== null) return end;
  deps.log("Installing: the installer looks at the machine again and carries out its plan, exactly as the command above does.");
  // The plan is printed again only when it is not the one the person saw,
  // and then asked about once more (round 4).
  return runInstaller(argv, { ...deps, approved: { plan: planLines, again: () => yesOrEnd(GUIDE_ASK_AGAIN, "Nothing was installed.") } });
}

/**
 * Reads one line at a time from a stream (stdin), for the --purge
 * confirmation and the guide. It opens the stream only when first asked,
 * keeps what arrived after a line for the next question, gives a last line
 * without a newline once and then null (the end of input). A line comes back
 * as typed, a carriage return before the newline included, and so does a
 * byte-order mark at the start (a default TextDecoder drops it, and the
 * --purge confirmation must compare what was sent, review round 2); bytes
 * that are not UTF-8 become U+FFFD, never a clean line. Bun's own
 * line-by-line reading of stdin gave a last line without a newline again on
 * every later call, so a guide fed by a pipe would never see the end.
 */
export function lineReader(open: () => ReadableStream<Uint8Array>, write: (text: string) => void): (prompt: string) => Promise<string | null> {
  let reader: ReadableStreamDefaultReader<Uint8Array> | null = null;
  const decoder = new TextDecoder("utf-8", { ignoreBOM: true });
  let buffered = "";
  let ended = false;
  return async (prompt) => {
    if (prompt) write(prompt);
    for (;;) {
      const newline = buffered.indexOf("\n");
      if (newline !== -1) {
        const line = buffered.slice(0, newline);
        buffered = buffered.slice(newline + 1);
        return line;
      }
      if (ended) {
        if (buffered === "") return null;
        const line = buffered;
        buffered = "";
        return line;
      }
      reader ??= open().getReader();
      const chunk = await reader.read();
      if (chunk.done) {
        ended = true;
        buffered += decoder.decode();
      } else {
        buffered += decoder.decode(chunk.value, { stream: true });
      }
    }
  };
}

if (import.meta.main) {
  const home = process.env.HOME ?? "";
  const userName = (await capture(["id", "-un"], { PATH: process.env.PATH ?? "/usr/bin:/bin" })).stdout.trim();
  const code = await runInstaller(process.argv.slice(2), {
    path: process.env.PATH ?? "/usr/bin:/bin",
    home: home ? resolve(home) : "",
    user: userName,
    uid: process.getuid?.() ?? -1,
    euid: process.geteuid?.() ?? -1,
    gid: process.getgid?.() ?? -1,
    sourceDir: resolve(import.meta.dir, ".."),
    xdgRuntimeDir: process.env.XDG_RUNTIME_DIR,
    log: (line) => console.log(line),
    readLine: lineReader(() => Bun.stdin.stream(), (text) => process.stderr.write(text)),
  });
  process.exit(code);
}
