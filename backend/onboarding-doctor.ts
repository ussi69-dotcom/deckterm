import { constants, lstatSync, readFileSync } from "node:fs";
import { access, readFile, stat } from "node:fs/promises";
import { homedir } from "node:os";
import { delimiter, join, resolve } from "node:path";
import {
  evaluateHomeRootCoverage,
  evaluateNeedrestartConfig,
  evaluateTmuxPersistence,
  getServiceLifecycle,
  readNeedrestartConfig,
  resolveDoctorEnvFile,
  type ServiceLifecycle,
} from "./service-lifecycle";
import { buildPathRedactor } from "./services/path-visibility";
import type { BrokerHandshakeResult } from "./services/broker-client";
import { resolveTrustedPath } from "./services/trusted-path";
import { normalizeAudienceList } from "./cloudflare-access-guards";
import { parseEnvFile, writeEnvFileUpdates } from "./env-file";
import {
  PUBLISH_MODES,
  validateStartupConfig,
  type StartupProblem,
} from "./startup-config";
import {
  TMUX_BACKEND_OFF_MESSAGE,
  TMUX_MISSING_MESSAGE,
  multiLineValueMessage,
  portDiffersMessage,
  problemMessage,
} from "./doctor-rules";
import {
  askTmuxClipboardRefusal,
  askTmuxServerVersion,
  parseTmuxVersion,
  tmuxClipboardMessage,
  tmuxSplitMessage,
  tmuxVersionVerdict,
  type TmuxFacts,
} from "./tmux-version";
import {
  NO_NEW_PRIVILEGES_ISOLATION,
  NO_NEW_PRIVILEGES_NOTE,
  type NoNewPrivsFact,
} from "./no-new-privileges";
import { isOsIsolationEnabled } from "./services/foundation-authorization";
import {
  OIDC_CALLBACK_PATH,
  oidcSignInRequested,
  validateOidcConfig,
} from "./services/oidc-config";
import { isTrustedTeamDeclared } from "./services/team-guard";
import { resolveTmuxSessionNamespace } from "./tmux-session-names";

// The settings file is read and written only through backend/env-file.ts
// (systemd's rules, as data). Kept as an export for existing importers.
export { parseEnvContent } from "./env-file";

export type DoctorCheckStatus = "ok" | "warning" | "failed";
export type DoctorPublishMode =
  | "local"
  | "cloudflare"
  | "cloudflare-tunnel"
  | "cloudflare-access"
  | "nginx"
  | "direct";

/**
 * What the Setup wizard can aim at: the publish modes, plus company sign-in
 * behind nginx (docs/plans/2026-12-12-company-sign-in-oidc.md, slice O8),
 * which is publish mode nginx with DECKTERM_OIDC_REQUIRED=1 and the
 * DECKTERM_OIDC_* settings.
 */
export type DoctorProfile = DoctorPublishMode | "nginx-oidc";

/** The settings company sign-in cannot start without (besides
 *  DECKTERM_OIDC_REQUIRED and TRUSTED_ORIGINS), checked by name only. */
const OIDC_REQUIRED_SETTINGS = [
  "DECKTERM_OIDC_TENANT_ID",
  "DECKTERM_OIDC_CLIENT_ID",
  "DECKTERM_OIDC_ISSUER",
  "DECKTERM_OIDC_REDIRECT_URI",
  "DECKTERM_OIDC_CLIENT_KEY_FILE",
  "DECKTERM_OIDC_CLIENT_CERT_FILE",
] as const;

/** The doctor's line for DECKTERM_TRUSTED_TEAM=1 with company sign-in and
 *  per-user isolation off: the sentence of the sign-in design (section 6.3),
 *  word for word. */
export const OIDC_TRUSTED_TEAM_SENTENCE =
  "Trusted team declared: every member's shell runs as the service account, can read the sign-in credential and can rewrite the user database.";

/** Where an administrator reads how to switch company sign-in on. */
const OIDC_GUIDE = "docs/install-dedicated-server.md, section 8";

function isCloudflareMode(mode: DoctorPublishMode): boolean {
  return (
    mode === "cloudflare" ||
    mode === "cloudflare-tunnel" ||
    mode === "cloudflare-access"
  );
}

function isStrictAccessMode(mode: DoctorPublishMode): boolean {
  // Legacy `cloudflare` keeps the historical strict semantics; explicit
  // `cloudflare-access` opts into them; `cloudflare-tunnel` does not.
  return mode === "cloudflare" || mode === "cloudflare-access";
}

/**
 * A server in tunnel mode that also verifies Cloudflare's signed token itself
 * keeps that check when the tunnel profile is applied to it: Apply then does
 * not write CF_ACCESS_REQUIRED. Only for a server that is in tunnel mode
 * already. Every other profile without a token check, and
 * the tunnel profile on a server in another mode, still asks for 0, so the
 * check in front of the write (settingsWriteRefusal) sees it and refuses.
 */
function tunnelKeepsTokenCheck(
  mode: DoctorPublishMode,
  config: DoctorConfig,
): boolean {
  return (
    mode === "cloudflare-tunnel" &&
    config.publishMode === "cloudflare-tunnel" &&
    tokenCheckConfigured(config)
  );
}

/** The settings ask for the token check and hold both values it needs. */
function tokenCheckConfigured(config: DoctorConfig): boolean {
  return (
    config.cfAccessRequired &&
    config.cfAccessTeamConfigured &&
    config.cfAccessAudienceConfigured
  );
}

/** Example values, shown and written only where a server has none of its own. */
const EXAMPLE_ACCESS_TEAM_NAME = "your-team-name";
const EXAMPLE_ACCESS_AUD = "your-cloudflare-access-application-aud";

export type DoctorCheck = {
  id: string;
  status: DoctorCheckStatus;
  message: string;
  raw: string;
  source?: "script" | "config";
};

export type DoctorConfig = {
  envFile: string;
  envFileExists: boolean;
  host: string;
  port: string;
  tmuxBackend: boolean;
  cfAccessRequired: boolean;
  cfAccessTeamConfigured: boolean;
  cfAccessAudienceConfigured: boolean;
  trustedOrigins: string[];
  trustedOriginsConfigured: boolean;
  allowedFileRoots: string[];
  publishMode: DoctorPublishMode;
  /** DECKTERM_OIDC_REQUIRED is set (company sign-in is switched on). */
  oidcRequired: boolean;
  /** Names of the company sign-in settings that are empty; never a value. */
  oidcSettingsMissing: string[];
};

export type DoctorRequestContext = {
  viaCloudflare: boolean;
  cfAccessJwtPresent: boolean;
  publicOrigin: string;
  host: string;
  forwardedProto: string;
};

export type SetupWizardRemediation = {
  id: string;
  title: string;
  detail: string;
  env?: Record<string, string>;
  commands?: string[];
};

export type SetupWizardSnippet = {
  label: string;
  language: string;
  content: string;
};

export type SetupWizardPlan = {
  profile: DoctorProfile;
  profileLabel: string;
  profileOptions: Array<{ value: DoctorProfile; label: string }>;
  remediations: SetupWizardRemediation[];
  snippets: {
    env: string;
    systemd: string;
    firewall: string;
    cloudflared?: string;
    nginx?: string;
  };
  snippetList: SetupWizardSnippet[];
};

export type OnboardingDoctorResult = {
  status: DoctorCheckStatus;
  generatedAt: string;
  envFile: string;
  scriptPath: string;
  exitCode: number | null;
  timedOut: boolean;
  stdout: string;
  stderr: string;
  checks: DoctorCheck[];
  config: DoctorConfig;
  requestContext: DoctorRequestContext;
  /** What this server is really bound to (null before binding, for example
   *  in tests that only build the app). `config.port` is what the settings
   *  file says; the two differ until the next restart. */
  runtime: { host: string | null; port: string | null };
  recommendations: string[];
  wizard: SetupWizardPlan;
};

export type OnboardingApplyResult = {
  profile: DoctorProfile;
  envFile: string;
  applied: string[];
  manualSteps: string[];
  report: OnboardingDoctorResult;
};

type RunDoctorOptions = {
  cwd?: string;
  envFile?: string;
  scriptPath?: string;
  timeoutMs?: number;
  env?: NodeJS.ProcessEnv;
  profile?: string;
  publicOrigin?: string;
  requestContext?: Partial<DoctorRequestContext>;
  /**
   * Host lifecycle facts (systemd unit, KillMode, EnvironmentFiles). Omit to
   * detect from the running process; pass `null` to assert "not under
   * systemd". `DECKTERM_DOCTOR_LIFECYCLE=0` in env disables detection and the
   * needrestart read entirely (tests, CI runners inside foreign units).
   */
  lifecycle?: ServiceLifecycle | null;
  /** needrestart config directory (default /etc/needrestart). */
  needrestartConfigDir?: string;
  /** Checks computed by the server from its own state (for example
   *  `admin-see-and-end`), appended to the report as they are. */
  extraChecks?: DoctorCheck[];
  /** The address the running server is bound to (backend/services/runtime-file.ts). */
  runtime?: { host: string; port: number } | null;
  /** This server's own tmux socket (TMUX_BACKEND=1 only): the running tmux
   *  server there is asked for its version to warn about a version split. */
  tmuxSocketPath?: string;
  /** Inside the service (review of the integrated sign-in pass, F3): what
   *  start-up established about company sign-in (its problems, no key
   *  material; null when the service started without it), and whether this
   *  caller may have the settings file's sign-in settings checked afresh,
   *  which opens the key and certificate files. Omitted: checked afresh. */
  companySignIn?: CompanySignInDoctorContext;
};

export type CompanySignInDoctorContext = Readonly<{
  startup: Readonly<{ problems: readonly StartupProblem[] }> | null;
  freshRead: boolean;
}>;

// No allowedFileRoots: Apply never writes ALLOWED_FILE_ROOTS (production
// findings, round 2); the folders DeckTerm may use are set on the server.
type ApplyOnboardingOptions = RunDoctorOptions & {
  publicOrigin?: string;
  cfAccessTeamName?: string;
  cfAccessAud?: string;
};

function slugifyCheckId(value: string) {
  return (
    value
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, "-")
      .replace(/^-+|-+$/g, "")
      .slice(0, 64) || "check"
  );
}

export function parseDoctorChecks(output: string): DoctorCheck[] {
  return output
    .split(/\r?\n/)
    .map((line): DoctorCheck | null => {
      const match = line.match(/^(OK|WARN|FAIL):\s*(.+)$/);
      if (!match) return null;

      const [, prefix, message] = match;
      const status =
        prefix === "OK" ? "ok" : prefix === "WARN" ? "warning" : "failed";
      return {
        id: slugifyCheckId(message),
        status,
        message,
        raw: line,
        source: "script",
      };
    })
    .filter((check): check is DoctorCheck => Boolean(check));
}

function splitCsv(value: string | undefined) {
  return String(value || "")
    .split(",")
    .map((entry) => entry.trim())
    .filter(Boolean);
}

function normalizePublicOrigin(value: string | undefined) {
  const origin = String(value || "").trim();
  if (!origin) return "";
  if (/^https?:\/\//i.test(origin)) return origin.replace(/\/+$/, "");
  return `https://${origin.replace(/\/+$/, "")}`;
}

function normalizePublishMode(value: string | undefined): DoctorPublishMode {
  const normalized = String(value || "")
    .trim()
    .toLowerCase();
  if (
    normalized === "local" ||
    normalized === "cloudflare" ||
    normalized === "cloudflare-tunnel" ||
    normalized === "cloudflare-access" ||
    normalized === "nginx" ||
    normalized === "direct"
  ) {
    return normalized;
  }
  return "local";
}

function normalizeProfile(value: string | undefined): DoctorProfile {
  return String(value || "").trim().toLowerCase() === "nginx-oidc"
    ? "nginx-oidc"
    : normalizePublishMode(value);
}

/** The publish mode a profile writes and checks. */
function profilePublishMode(profile: DoctorProfile): DoctorPublishMode {
  return profile === "nginx-oidc" ? "nginx" : profile;
}

/** The profile a settings file describes when none is asked for. */
function detectedProfile(config: DoctorConfig): DoctorProfile {
  return config.oidcRequired && config.publishMode === "nginx"
    ? "nginx-oidc"
    : config.publishMode;
}

function isLocalhostBind(host: string) {
  return host === "127.0.0.1" || host === "::1" || host === "localhost";
}

const PROFILE_OPTIONS: SetupWizardPlan["profileOptions"] = [
  { value: "cloudflare-tunnel", label: "Cloudflare Tunnel (edge access only)" },
  {
    value: "cloudflare-access",
    label: "Cloudflare Tunnel + Access JWT (strict)",
  },
  { value: "nginx", label: "nginx reverse proxy" },
  {
    value: "nginx-oidc",
    label: "nginx reverse proxy + company sign-in (Entra ID)",
  },
  { value: "local", label: "Local only" },
  { value: "direct", label: "Direct LAN" },
];

function getProfileLabel(profile: DoctorProfile) {
  return (
    PROFILE_OPTIONS.find((option) => option.value === profile)?.label || profile
  );
}

async function commandPath(command: string, env: NodeJS.ProcessEnv) {
  for (const dir of String(env.PATH || "").split(delimiter)) {
    if (!dir) continue;
    try {
      await access(join(dir, command), constants.X_OK);
      return join(dir, command);
    } catch {
      // Try the next PATH entry.
    }
  }
  return null;
}

async function commandOutput(
  binary: string,
  args: string[],
  env: NodeJS.ProcessEnv,
): Promise<string> {
  try {
    const proc = Bun.spawn([binary, ...args], {
      stdout: "pipe",
      stderr: "ignore",
      env: { PATH: env.PATH || "" },
    });
    const timer = setTimeout(() => proc.kill(), 3_000);
    const [out] = await Promise.all([
      new Response(proc.stdout).text(),
      proc.exited,
    ]);
    clearTimeout(timer);
    return out;
  } catch {
    return "";
  }
}

async function commandExists(command: string, env: NodeJS.ProcessEnv) {
  for (const dir of String(env.PATH || "").split(delimiter)) {
    if (!dir) continue;
    try {
      await access(join(dir, command), constants.X_OK);
      return true;
    } catch {
      // Try the next PATH entry.
    }
  }
  return false;
}

// The settings file's values (read as data, systemd's rules) over the
// process environment: the same merge the command-line doctor uses.
async function readSettingsValues({
  envFile,
  env,
}: {
  envFile: string;
  env: NodeJS.ProcessEnv;
}): Promise<{
  envFileExists: boolean;
  values: Record<string, string | undefined>;
  /** Settings in the file whose value spans lines (an unclosed quote). */
  multiLine: Array<{ key: string; line: number }>;
}> {
  // No prototype: a setting named __proto__ or toString is an ordinary name.
  const values: Record<string, string | undefined> = Object.assign(
    Object.create(null),
    env,
  );
  try {
    const parsed = parseEnvFile(await readFile(envFile, "utf8"));
    return {
      envFileExists: true,
      values: Object.assign(values, parsed.values),
      multiLine: parsed.entries
        .filter((entry) => /[\r\n]/.test(entry.value))
        .map(({ key, line }) => ({ key, line })),
    };
  } catch {
    return { envFileExists: false, values, multiLine: [] };
  }
}

async function readEnvConfig({
  envFile,
  env,
}: {
  envFile: string;
  env: NodeJS.ProcessEnv;
}): Promise<DoctorConfig> {
  const { envFileExists, values } = await readSettingsValues({ envFile, env });
  return configFromSettings({ envFile, envFileExists, envValues: values });
}

/**
 * The settings a write of the settings file starts from (round 5): the
 * file's values over the process environment, as readSettingsValues reads
 * them, except that only a file that does not exist counts as no file. Any
 * other read or parse error refuses the write (settings_unreadable): a write
 * built on a file read as empty would rank, check and rewrite settings that
 * are not the server's. The doctor's reading for display stays forgiving.
 */
async function readSettingsForWrite({
  envFile,
  env,
}: {
  envFile: string;
  env: NodeJS.ProcessEnv;
}): Promise<{
  envFileExists: boolean;
  values: Record<string, string | undefined>;
  /** The file's text as read; null when there is no file. */
  content: string | null;
  /** The file's own values, without env. */
  fileValues: Record<string, string>;
}> {
  const values: Record<string, string | undefined> = Object.assign(
    Object.create(null),
    env,
  );
  const unreadable = (why: string | undefined) =>
    new OnboardingApplyRefusedError(SETTINGS_UNREADABLE, settingsUnreadableMessage(envFile, why));
  const code = (err: unknown) => (err as NodeJS.ErrnoException)?.code;
  // Round 6: only a regular file (also through a link) is read. A named pipe
  // or a device would make the read wait for ever while it holds the lock
  // every later Setup write waits for.
  try {
    if (!(await stat(envFile)).isFile()) throw unreadable("not a regular file");
  } catch (err) {
    if (err instanceof OnboardingApplyRefusedError) throw err;
    if (code(err) === "ENOENT") return { envFileExists: false, values, content: null, fileValues: {} };
    throw unreadable(code(err));
  }
  let content: string;
  try {
    content = await readFile(envFile, "utf8");
  } catch (err) {
    if (code(err) === "ENOENT") return { envFileExists: false, values, content: null, fileValues: {} };
    throw unreadable(code(err));
  }
  try {
    const fileValues = parseEnvFile(content).values;
    return { envFileExists: true, values: Object.assign(values, fileValues), content, fileValues };
  } catch (err) {
    throw unreadable(code(err));
  }
}

function configFromSettings({
  envFile,
  envFileExists,
  envValues,
}: {
  envFile: string;
  envFileExists: boolean;
  envValues: Record<string, string | undefined>;
}): DoctorConfig {
  // A value that spans lines is never shown (it may hold what an unclosed
  // quote swallowed); settingsChecks reports the setting and its line.
  const value = (key: string, fallback = "") => {
    const found = envValues[key] ?? fallback;
    return /[\r\n]/.test(found) ? "" : found;
  };

  const trustedOrigins = splitCsv(value("TRUSTED_ORIGINS"));

  return {
    envFile,
    envFileExists,
    host: value("HOST", "127.0.0.1"),
    port: value("PORT", "4174"),
    tmuxBackend: value("TMUX_BACKEND", "0") === "1",
    cfAccessRequired: value("CF_ACCESS_REQUIRED", "0") === "1",
    cfAccessTeamConfigured: Boolean(value("CF_ACCESS_TEAM_NAME")),
    cfAccessAudienceConfigured: Boolean(value("CF_ACCESS_AUD")),
    trustedOrigins,
    trustedOriginsConfigured: trustedOrigins.length > 0,
    allowedFileRoots: splitCsv(value("ALLOWED_FILE_ROOTS")),
    publishMode: normalizePublishMode(value("DECKTERM_PUBLISH_MODE", "")),
    oidcRequired: oidcSignInRequested({
      DECKTERM_OIDC_REQUIRED: value("DECKTERM_OIDC_REQUIRED"),
    }),
    oidcSettingsMissing: OIDC_REQUIRED_SETTINGS.filter(
      (key) => !value(key).trim(),
    ),
  };
}

function createConfigCheck(
  status: DoctorCheckStatus,
  message: string,
): DoctorCheck {
  return {
    id: slugifyCheckId(message),
    status,
    message,
    raw: `${status.toUpperCase()}: ${message}`,
    source: "config",
  };
}

/**
 * The doctor line for the launch broker's version (isolation plan slice I2).
 * Reports what the start-up handshake found; it never calls the broker
 * itself. Null with isolation off: no broker is used, so no line.
 */
export function brokerVersionDoctorCheck(
  isolation: boolean,
  handshake: BrokerHandshakeResult | null,
): DoctorCheck | null {
  if (!isolation) return null;
  let status: DoctorCheckStatus;
  let message: string;
  if (!handshake) {
    status = "warning";
    message =
      "launch broker version was not checked at start-up (CI, test and preflight runs skip the check)";
  } else {
    const { report, required, compatibility } = handshake;
    if (compatibility.decision === "start") {
      status = "ok";
      message = `launch broker speaks protocol ${report.protocol} (this release needs ${required}) and its installed files match this release`;
    } else if (compatibility.decision === "start_warn") {
      status = "warning";
      message = `launch broker protocol ${report.protocol} fits this release (needs ${required}), but its installed files differ from this release's copy: ${compatibility.differing.join(", ")}. As root, run scripts/broker/install-broker.sh from this release`;
    } else {
      status = "failed";
      message = `launch broker protocol ${report.protocol} does not fit this release (needs ${required}): ${compatibility.reason}. As root, run scripts/broker/install-broker.sh from this release`;
    }
  }
  return {
    id: "broker-version",
    status,
    message,
    raw: `${status.toUpperCase()}: ${message}`,
    source: "config",
  };
}

/**
 * The granted folders whose OWN path goes through a symbolic link, as far as
 * the service account can see (isolation plan slice I14, design 5.13). Every
 * name from "/" down is looked at with lstat, which does not follow a link;
 * the first link found counts. A name that cannot be looked at (a folder the
 * service account may not enter, a missing one) ends the look for that
 * folder, so a link further down is not seen. Links inside a granted folder
 * are not on its own path and never count.
 */
export function grantedRootsReachedThroughLink(
  paths: string[],
  lstat: (path: string) => { isSymbolicLink(): boolean } = lstatSync,
): string[] {
  const linked: string[] = [];
  for (const path of paths) {
    if (typeof path !== "string" || !path.startsWith("/")) continue;
    let prefix = "";
    for (const segment of path.split("/")) {
      if (!segment) continue;
      prefix += `/${segment}`;
      let isLink: boolean;
      try {
        isLink = lstat(prefix).isSymbolicLink();
      } catch {
        break;
      }
      if (isLink) {
        linked.push(path);
        break;
      }
    }
  }
  return linked;
}

/**
 * The doctor lines for granted folders the server kept as they are spelled
 * because a symbolic link on their way could be changed by another account
 * (isolation plan slice I14, fix round 2; the root's warning
 * "link_untrusted", set when the folder was stored). The root helper refuses
 * every file, git and search call there (cwd_link_untrusted). One line per
 * folder, naming the folder that holds the link when the server's own walk
 * still finds it. None with isolation off.
 */
export function untrustedLinkRootDoctorChecks(
  isolation: boolean,
  roots: Array<{ path: string; warning: string | null }>,
  trustedUids: number[] = [0, process.getuid?.() ?? 0],
): DoctorCheck[] {
  if (!isolation) return [];
  const lines: DoctorCheck[] = [];
  for (const root of roots) {
    if (root.warning !== "link_untrusted") continue;
    const walk = resolveTrustedPath(root.path, { trustedUids });
    const where =
      walk.kind === "untrusted_link" ? ` (the link is in ${walk.holder})` : "";
    const status: DoctorCheckStatus = "warning";
    const message = `granted folder ${root.path} is kept as it is spelled because a symbolic link on its way could be changed by another account${where}: file, git and search calls there are refused (cwd_link_untrusted). Grant the folder by its real path, or make the folder that holds the link writable only by its owner`;
    lines.push({
      id: `untrusted-link-root-${lines.length + 1}`,
      status,
      message,
      raw: `${status.toUpperCase()}: ${message}`,
      source: "config",
    });
  }
  return lines;
}

/** The installed files that file operations under isolation depend on: the
 *  broker resolves a granted folder's own path and the file helper uses that
 *  resolution. The capture helper plays no part. */
const LINKED_ROOT_HELPER_FILES = ["deckterm-broker", "deckterm-fs-helper"];

/**
 * The doctor line for a granted folder reached through a symbolic link while
 * the installed root helper files differ from this release's copy (isolation
 * plan slice I14): only this release's copy opens such a folder for file
 * operations, and only when the link could not have been placed by another
 * account (fix round 1). The service account often cannot see inside a home
 * folder, so the line gives that advice without testing it ahead. Reports what the start-up handshake found and never calls
 * the broker itself. Null with isolation off, when start-up did not check the
 * broker (the broker-version line says so), when no granted folder goes
 * through a link, or when the broker and the file helper match this release.
 */
export function linkedRootDoctorCheck(
  isolation: boolean,
  handshake: BrokerHandshakeResult | null,
  linkedRoots: string[],
): DoctorCheck | null {
  if (!isolation || !handshake || linkedRoots.length === 0) return null;
  const { compatibility } = handshake;
  const stale =
    compatibility.decision === "start_warn"
      ? compatibility.differing.filter((name) =>
          LINKED_ROOT_HELPER_FILES.includes(name),
        )
      : [];
  if (stale.length === 0) return null;
  const shown = linkedRoots.slice(0, 3).join(", ");
  const more =
    linkedRoots.length > 3 ? ` and ${linkedRoots.length - 3} more` : "";
  const status: DoctorCheckStatus = "warning";
  const which =
    linkedRoots.length === 1
      ? `granted folder ${shown} is`
      : `granted folders ${shown}${more} are`;
  const message = `${which} reached through a symbolic link, and the installed root helper files differ from this release's copy (${stale.join(", ")}); only this release's copy opens such a folder for file operations. As root, run scripts/broker/install-broker.sh from this release. The link is followed only when every folder on its way and the link itself belong to root or the person and no one else may write them; otherwise the folder is refused (cwd_link_untrusted), so grant the folder by its real path or make the folder that holds the link writable only by its owner`;
  return {
    id: "linked-root-helper",
    status,
    message,
    raw: `${status.toUpperCase()}: ${message}`,
    source: "config",
  };
}

/**
 * The doctor line for no-new-privileges (backend/no-new-privileges.ts), from
 * the service's own flag: with isolation on, a failed check with the start-up
 * refusal's sentence (the command-line doctor with --unit prints the same
 * text); with isolation off, a note that terminals cannot use sudo. Null when
 * the flag is not set or not known.
 */
export function noNewPrivilegesDoctorCheck(
  isolation: boolean,
  fact: NoNewPrivsFact,
): DoctorCheck | null {
  if (fact !== "set") return null;
  return isolation
    ? createConfigCheck(
        "failed",
        problemMessage({ level: "error", key: "DECKTERM_OS_ISOLATION", ...NO_NEW_PRIVILEGES_ISOLATION }),
      )
    : createConfigCheck("ok", NO_NEW_PRIVILEGES_NOTE);
}

async function buildDeploymentChecks({
  config,
  env,
  lifecycle,
  needrestartConfigDir,
  tmuxSocketPath,
}: {
  config: DoctorConfig;
  env: NodeJS.ProcessEnv;
  lifecycle: ServiceLifecycle | null;
  needrestartConfigDir?: string;
  tmuxSocketPath?: string;
}): Promise<DoctorCheck[]> {
  const checks: DoctorCheck[] = [];
  const proxyMode =
    isCloudflareMode(config.publishMode) || config.publishMode === "nginx";

  checks.push(
    createConfigCheck(
      config.envFileExists ? "ok" : "warning",
      config.envFileExists
        ? "environment file is present"
        : "environment file is missing",
    ),
  );

  if (proxyMode) {
    const localhost = isLocalhostBind(config.host);
    checks.push(
      createConfigCheck(
        localhost ? "ok" : "failed",
        localhost
          ? "DeckTerm app port is bound to localhost for proxy or tunnel publishing"
          : "DeckTerm app port must bind to localhost when published through a proxy or tunnel",
      ),
    );
  } else if (config.host === "0.0.0.0") {
    checks.push(
      createConfigCheck(
        "warning",
        "DeckTerm app port is reachable on every interface",
      ),
    );
  } else {
    checks.push(
      createConfigCheck("ok", "DeckTerm app port is limited to a local bind"),
    );
  }

  if (config.tmuxBackend) {
    const tmuxAvailable = await commandExists("tmux", env);
    checks.push(
      createConfigCheck(
        tmuxAvailable ? "ok" : "failed",
        tmuxAvailable ? "tmux is installed" : TMUX_MISSING_MESSAGE,
      ),
    );
    // The version the service would start (same rule as the command-line
    // doctor). An unreadable version adds no line here.
    const tmuxPath = tmuxAvailable ? await commandPath("tmux", env) : null;
    const versionOutput = tmuxPath
      ? await commandOutput(tmuxPath, ["-V"], env)
      : "";
    const verdict = tmuxPath ? tmuxVersionVerdict(versionOutput) : null;
    if (verdict) {
      checks.push(createConfigCheck(verdict.status, verdict.message));
    }
    // A tmux server already running on this server's socket with another
    // version (installer plan slice 9): one warning line, the same text the
    // command-line doctor prints. It only asks; it never touches the server.
    const clientVersion = parseTmuxVersion(versionOutput);
    if (tmuxPath && clientVersion && tmuxSocketPath) {
      const split = tmuxSplitMessage(
        clientVersion,
        await askTmuxServerVersion({
          binary: tmuxPath,
          socketPath: tmuxSocketPath,
          env: { PATH: env.PATH || "" },
        }),
      );
      if (split) checks.push(createConfigCheck("warning", split));
    }
    // S12b: a tmux that cannot refuse a program's clipboard read runs with
    // set-clipboard external; the same line start-up logs. Asked of the
    // program through a throwaway server, never this server's own.
    if (tmuxPath && clientVersion) {
      const clipboard = tmuxClipboardMessage(
        await askTmuxClipboardRefusal({
          binary: tmuxPath,
          env: { PATH: env.PATH || "" },
        }),
      );
      if (clipboard) checks.push(createConfigCheck("warning", clipboard));
    }
  } else {
    checks.push(createConfigCheck("warning", TMUX_BACKEND_OFF_MESSAGE));
  }

  if (isCloudflareMode(config.publishMode)) {
    const cloudflaredAvailable = await commandExists("cloudflared", env);
    if (isStrictAccessMode(config.publishMode)) {
      const accessConfigured =
        config.cfAccessRequired &&
        config.cfAccessTeamConfigured &&
        config.cfAccessAudienceConfigured;
      checks.push(
        createConfigCheck(
          accessConfigured ? "ok" : "failed",
          accessConfigured
            ? "Cloudflare Access credentials are configured"
            : "Cloudflare Access credentials are incomplete",
        ),
      );
    }
    checks.push(
      createConfigCheck(
        cloudflaredAvailable ? "ok" : "failed",
        cloudflaredAvailable
          ? "cloudflared is installed"
          : "cloudflared is not installed",
      ),
    );
  }

  if (config.publishMode === "nginx") {
    const nginxAvailable = await commandExists("nginx", env);
    checks.push(
      createConfigCheck(
        nginxAvailable ? "ok" : "failed",
        nginxAvailable ? "nginx is installed" : "nginx is not installed",
      ),
    );
  }

  checks.push(
    createConfigCheck(
      config.trustedOriginsConfigured ? "ok" : "warning",
      config.trustedOriginsConfigured
        ? "TRUSTED_ORIGINS is configured"
        : "TRUSTED_ORIGINS is not configured",
    ),
  );

  checks.push(
    createConfigCheck(
      config.allowedFileRoots.length ? "ok" : "warning",
      config.allowedFileRoots.length
        ? "ALLOWED_FILE_ROOTS is configured"
        : "ALLOWED_FILE_ROOTS is not configured",
    ),
  );

  // 1. State Directory Presence and Permissions Check
  const stateDir =
    env.DECKTERM_STATE_DIR || join(env.HOME || homedir(), ".deckterm");
  try {
    const dirStat = await stat(stateDir);
    checks.push(
      createConfigCheck("ok", `State directory exists at ${stateDir}`),
    );
    const isSecureDir = (dirStat.mode & 0o077) === 0;
    checks.push(
      createConfigCheck(
        isSecureDir ? "ok" : "warning",
        isSecureDir
          ? "State directory permissions are secure (0700)"
          : `State directory permissions should be 0700 (currently ${dirStat.mode.toString(8).slice(-3)})`,
      ),
    );
  } catch {
    // First-run: the state dir is created automatically on start, so its
    // absence is expected and must not downgrade the overall doctor status
    // (consistent with the state-DB check below).
    checks.push(
      createConfigCheck(
        "ok",
        `State directory at ${stateDir} will be created automatically on start`,
      ),
    );
  }

  // 2. State DB Writable Check
  const dbPath = join(stateDir, "deckterm.db");
  try {
    await access(dbPath, constants.W_OK);
    checks.push(
      createConfigCheck("ok", "State database file exists and is writable"),
    );
  } catch (err: any) {
    if (err.code === "ENOENT") {
      checks.push(
        createConfigCheck(
          "ok",
          "State database will be initialized automatically on start",
        ),
      );
    } else {
      checks.push(
        createConfigCheck(
          "failed",
          `State database file at ${dbPath} is not writable: ${err.message}`,
        ),
      );
    }
  }

  // 3. Bootstrap Token Check
  const tokenPath = join(stateDir, "bootstrap-token");
  try {
    const tokenStat = await stat(tokenPath);
    const isSecureToken = (tokenStat.mode & 0o077) === 0;
    checks.push(
      createConfigCheck(
        isSecureToken ? "ok" : "failed",
        isSecureToken
          ? "Bootstrap token file permissions are secure (0600)"
          : `Bootstrap token file permissions should be 0600 (currently ${tokenStat.mode.toString(8).slice(-3)})`,
      ),
    );
  } catch {}

  // Host lifecycle facts a fresh install keeps rediscovering: KillMode
  // (tmux survives restarts), needrestart auto-restart mode, and whether the
  // service home is a usable terminal cwd. Best-effort; each degrades to
  // "no check" when the fact cannot be read.
  const lifecycleChecks = [
    evaluateTmuxPersistence({
      tmuxBackend: config.tmuxBackend,
      unit: lifecycle?.unit ?? null,
      killMode: lifecycle?.killMode ?? null,
    }),
    evaluateNeedrestartConfig({
      confText: lifecycle
        ? await readNeedrestartConfig(needrestartConfigDir)
        : null,
      unit: lifecycle?.unit ?? null,
    }),
    evaluateHomeRootCoverage({
      home: env.HOME || "",
      allowedRoots: config.allowedFileRoots,
    }),
  ];
  for (const check of lifecycleChecks) {
    if (check) checks.push(check);
  }

  return checks;
}

const LIVE_JWT_DOWNGRADE_IDS = new Set([
  "cf-access-required-1-but-cf-access-team-name-is-empty",
  "cf-access-required-1-but-cf-access-aud-is-empty",
  "cloudflare-access-credentials-are-incomplete",
]);
// The same two findings as the command-line doctor prints them since slice 5
// (the start-up check's problem, prefixed with the setting's name).
const LIVE_JWT_DOWNGRADE_PREFIXES = [
  "CF_ACCESS_TEAM_NAME: CF_ACCESS_REQUIRED=1 but CF_ACCESS_TEAM_NAME is empty",
  "CF_ACCESS_AUD: CF_ACCESS_REQUIRED=1 but CF_ACCESS_AUD is empty",
];

function applyLiveCloudflareEvidence(
  checks: DoctorCheck[],
  requestContext: DoctorRequestContext,
) {
  if (!(requestContext.viaCloudflare && requestContext.cfAccessJwtPresent)) {
    return;
  }
  for (const check of checks) {
    if (
      check.status === "failed" &&
      (LIVE_JWT_DOWNGRADE_IDS.has(check.id) ||
        LIVE_JWT_DOWNGRADE_PREFIXES.some((prefix) =>
          check.message.startsWith(prefix),
        ))
    ) {
      check.status = "warning";
      check.raw = check.raw.replace(/^FAIL(ED)?:/i, "WARN:");
    }
  }
  checks.push({
    id: "cloudflare-tunnel-and-access-reach-deckterm",
    status: "ok",
    message: "Cloudflare Tunnel and Access JWT reach DeckTerm right now",
    raw: "OK: Cloudflare Tunnel and Access JWT reach DeckTerm right now",
    source: "config",
  });
}

function buildRecommendations(
  config: DoctorConfig,
  checks: DoctorCheck[],
  requestContext: DoctorRequestContext,
) {
  const recommendations: string[] = [];
  const hasFailedCheck = checks.some((check) => check.status === "failed");
  const liveJwtIncompleteAudience =
    requestContext.viaCloudflare &&
    requestContext.cfAccessJwtPresent &&
    config.cfAccessRequired &&
    (!config.cfAccessTeamConfigured || !config.cfAccessAudienceConfigured);

  if (liveJwtIncompleteAudience) {
    recommendations.push(
      "Cloudflare Tunnel and Access already reach DeckTerm. Set CF_ACCESS_TEAM_NAME and CF_ACCESS_AUD so DeckTerm validates the JWT itself - until then server-side JWT validation stays off and you rely entirely on the Cloudflare edge.",
    );
  }

  if (
    config.host === "0.0.0.0" ||
    ((isCloudflareMode(config.publishMode) || config.publishMode === "nginx") &&
      !isLocalhostBind(config.host))
  ) {
    recommendations.push(
      "Use HOST=127.0.0.1 when DeckTerm is published through Cloudflare Tunnel or nginx.",
    );
  }

  if (isStrictAccessMode(config.publishMode) && !config.cfAccessRequired) {
    recommendations.push(
      "Set CF_ACCESS_REQUIRED=1 for the strict Cloudflare Access profile, or switch DECKTERM_PUBLISH_MODE to cloudflare-tunnel for edge-only protection.",
    );
  } else if (config.cfAccessRequired) {
    if (!config.cfAccessTeamConfigured) {
      recommendations.push(
        "Set CF_ACCESS_TEAM_NAME for Cloudflare Access JWT validation.",
      );
    }
    if (!config.cfAccessAudienceConfigured) {
      recommendations.push(
        "Set CF_ACCESS_AUD to the Cloudflare Access application audience tag.",
      );
    }
  }

  if (!config.trustedOriginsConfigured) {
    recommendations.push(
      "Set TRUSTED_ORIGINS to the public DeckTerm hostname.",
    );
  }

  if (!config.allowedFileRoots.length) {
    recommendations.push(
      "Set ALLOWED_FILE_ROOTS to the directories users may browse or edit.",
    );
  }

  if (!config.tmuxBackend) {
    recommendations.push(
      "Enable TMUX_BACKEND=1 for persistent terminal sessions on a server.",
    );
  }

  if (config.publishMode === "local") {
    recommendations.push(
      "Set DECKTERM_PUBLISH_MODE=cloudflare or DECKTERM_PUBLISH_MODE=nginx before publishing this server.",
    );
  }

  if (hasFailedCheck) {
    recommendations.push(
      "Fix failed doctor checks before opening public access.",
    );
  }

  recommendations.push(
    "Keep only SSH and HTTPS public; do not open the DeckTerm app port directly.",
  );

  recommendations.push(AGENT_NOTIFICATION_TIP);

  return recommendations;
}

// Informational only — DeckTerm never edits agent config. DeckTerm reads
// OSC 9 / 777 / 99 notifications from pane output (tab dot, app badge, push).
// Inside DeckTerm's tmux neither agent auto-detects a notifying terminal:
// Claude Code "auto" and Codex "auto" fall back to nothing / a bare bell, and
// Codex's default "unfocused" condition may never see the pane as unfocused.
export const AGENT_NOTIFICATION_TIP =
  'Optional agent alerts: so DeckTerm can mark a tab and push "needs your input" or "finished", let your agent send terminal notifications. Claude Code: set "preferredNotifChannel": "iterm2" in ~/.claude/settings.json ("ghostty" and "kitty" work too; "auto" and "terminal_bell" send nothing DeckTerm reads). Codex: in ~/.codex/config.toml under [tui] set notifications = true, notification_method = "osc9" and notification_condition = "always".';

function getPrimaryOrigin(config: DoctorConfig, publicOrigin?: string) {
  return (
    normalizePublicOrigin(publicOrigin) ||
    config.trustedOrigins[0] ||
    "https://deckterm.example.com"
  );
}

function getAllowedRoots(config: DoctorConfig, env: NodeJS.ProcessEnv) {
  return config.allowedFileRoots.length
    ? config.allowedFileRoots.join(",")
    : env.HOME || homedir();
}

function buildApplyEnvUpdates({
  config,
  settings,
  profile,
  options,
}: {
  config: DoctorConfig;
  /** The settings file's values over the running environment. */
  settings: Record<string, string | undefined>;
  profile: DoctorProfile;
  options: ApplyOnboardingOptions;
}) {
  const publicOrigin = normalizePublicOrigin(options.publicOrigin);
  // The nginx + company sign-in profile writes what the nginx profile writes.
  // It never writes a DECKTERM_OIDC_* setting: those come from the company's
  // administrator and are set by hand (buildManualSteps says so).
  const mode = profilePublishMode(profile);
  const proxyMode = isCloudflareMode(mode) || mode === "nginx";
  const updates: Record<string, string> = {
    PORT: config.port || "4174",
    HOST:
      mode === "direct"
        ? config.host || "0.0.0.0"
        : proxyMode || mode === "local"
          ? "127.0.0.1"
          : config.host || "127.0.0.1",
    DECKTERM_PUBLISH_MODE: mode,
    TMUX_BACKEND: "1",
  };

  // The tmux namespace names the socket of the running sessions: a new one
  // would hide them after the restart. An existing value (in the settings
  // file or the running environment) is never rewritten; with none, the
  // namespace the server derives today (p<PORT>) is written, so nothing moves.
  // Round 6: a key that is there at all, also a blank one, is kept.
  if (settings.TMUX_SESSION_NAMESPACE === undefined) {
    updates.TMUX_SESSION_NAMESPACE = resolveTmuxSessionNamespace({
      port: config.port,
    });
  }
  // ALLOWED_FILE_ROOTS is never written here: an existing value stays, and
  // with none the server's own default applies.

  if (mode !== "local" && publicOrigin) {
    updates.TRUSTED_ORIGINS = publicOrigin;
  }

  if (isStrictAccessMode(mode)) {
    updates.CF_ACCESS_REQUIRED = "1";
    if (options.cfAccessTeamName) {
      updates.CF_ACCESS_TEAM_NAME = String(options.cfAccessTeamName).trim();
    }
    if (options.cfAccessAud) {
      updates.CF_ACCESS_AUD = String(options.cfAccessAud).trim();
    }
  } else if (!tunnelKeepsTokenCheck(mode, config)) {
    updates.CF_ACCESS_REQUIRED = "0";
  }

  return updates;
}

function buildManualSteps({
  profile,
  options,
}: {
  profile: DoctorProfile;
  options: ApplyOnboardingOptions;
}) {
  const mode = profilePublishMode(profile);
  const steps = [
    "Restart the DeckTerm service so the new .env values are used.",
  ];
  if (profile === "nginx-oidc") {
    steps.push(
      `Before that restart, set the company sign-in settings (DECKTERM_OIDC_REQUIRED=1 and the DECKTERM_OIDC_* values) by hand, as ${OIDC_GUIDE} describes; the Setup wizard never writes them.`,
    );
  }
  if (mode !== "local" && !normalizePublicOrigin(options.publicOrigin)) {
    steps.push("Set the public hostname before exposing the install.");
  }
  if (isCloudflareMode(mode)) {
    if (
      isStrictAccessMode(mode) &&
      (!options.cfAccessTeamName || !options.cfAccessAud)
    ) {
      steps.push("Fill Cloudflare Access team name and application AUD.");
    }
    steps.push("Create the Cloudflare Tunnel and route DNS to this server.");
  }
  if (mode === "nginx") {
    steps.push(
      "Install nginx, configure TLS, and proxy HTTPS to the local DeckTerm port.",
    );
  }
  if (mode === "direct") {
    steps.push(
      "Open only the DeckTerm port you intentionally want available on the LAN.",
    );
  }
  return steps;
}

function buildWizardEnv({
  config,
  env,
  profile,
  publicOrigin,
}: {
  config: DoctorConfig;
  env: NodeJS.ProcessEnv;
  profile: DoctorProfile;
  publicOrigin?: string;
}) {
  const mode = profilePublishMode(profile);
  const proxyMode = isCloudflareMode(mode) || mode === "nginx";
  const origin = getPrimaryOrigin(config, publicOrigin);
  const lines = [
    `PORT=${config.port || "4174"}`,
    `HOST=${proxyMode ? "127.0.0.1" : config.host === "0.0.0.0" ? "127.0.0.1" : config.host || "127.0.0.1"}`,
    `DECKTERM_PUBLISH_MODE=${mode}`,
    "TMUX_BACKEND=1",
    "TMUX_SESSION_NAMESPACE=deckterm",
    `ALLOWED_FILE_ROOTS=${getAllowedRoots(config, env)}`,
    `TRUSTED_ORIGINS=${origin}`,
  ];

  // A token check that is on stays on in the text for every profile but
  // company sign-in, which replaces it (start-up refuses the two together).
  // The report never holds the team name or the audience, only whether they
  // are set, so a value the server has is named in a comment, not shown.
  if (
    isStrictAccessMode(mode) ||
    (tokenCheckConfigured(config) && profile !== "nginx-oidc")
  ) {
    const keep = (key: string) => `# ${key}: already set on this server; keep its value`;
    lines.push(
      "CF_ACCESS_REQUIRED=1",
      config.cfAccessTeamConfigured
        ? keep("CF_ACCESS_TEAM_NAME")
        : `CF_ACCESS_TEAM_NAME=${EXAMPLE_ACCESS_TEAM_NAME}`,
      config.cfAccessAudienceConfigured
        ? keep("CF_ACCESS_AUD")
        : `CF_ACCESS_AUD=${EXAMPLE_ACCESS_AUD}`,
    );
  } else {
    lines.push("CF_ACCESS_REQUIRED=0");
  }

  if (profile === "nginx-oidc") {
    // Placeholders and paths only: the IDs come from the company's
    // administrator, and the key stays in its file (see OIDC_GUIDE).
    const keyFolder = `${env.HOME || "<home>"}/.config/deckterm`;
    lines.push(
      "DECKTERM_OIDC_REQUIRED=1",
      "DECKTERM_OIDC_TENANT_ID=your-directory-tenant-id",
      "DECKTERM_OIDC_CLIENT_ID=your-application-client-id",
      "DECKTERM_OIDC_ISSUER=https://login.microsoftonline.com/your-directory-tenant-id/v2.0",
      `DECKTERM_OIDC_REDIRECT_URI=${origin}${OIDC_CALLBACK_PATH}`,
      `DECKTERM_OIDC_CLIENT_KEY_FILE=${keyFolder}/deckterm-oidc-key.pem`,
      `DECKTERM_OIDC_CLIENT_CERT_FILE=${keyFolder}/deckterm-oidc-cert.pem`,
    );
  }

  return `${lines.join("\n")}\n`;
}

// The wizard shows the shipped unit template as it is (installer plan,
// slice 6), read from this release's own tree, never from the working folder.
const SYSTEMD_UNIT_TEMPLATE = "deploy/systemd/deckterm.service";
const SYSTEMD_UNIT_TEMPLATE_PATH = resolve(
  import.meta.dir,
  "..",
  SYSTEMD_UNIT_TEMPLATE,
);

/** The unit template's text, or, when it cannot be read, one comment line
 *  that names the file (no host path), so the wizard still says where it is. */
export function readSystemdUnitTemplate(
  path: string = SYSTEMD_UNIT_TEMPLATE_PATH,
): string {
  try {
    return readFileSync(path, "utf8");
  } catch {
    return `# The unit template ${SYSTEMD_UNIT_TEMPLATE} could not be read from this release; copy that file from the release folder to ~/.config/systemd/user/deckterm.service.\n`;
  }
}

let systemdUnitSnippet: string | undefined;

function buildSystemdSnippet() {
  systemdUnitSnippet ??= readSystemdUnitTemplate();
  return systemdUnitSnippet;
}

/** A value of the YAML example below, written so that YAML reads back exactly
 *  this text: as it is where that is enough, else in double quotes. */
function yamlValue(value: string): string {
  const needsQuotes =
    // An indicator at the start, a space at an end, a comment or a key inside.
    /^[-?:](\s|$)|^[,[\]{}#&*!|>'"%@`]|^\s|\s$|:\s|:$|\s#/.test(value) ||
    /[\x00-\x1f\x7f-\x9f\u2028\u2029\ufeff]/.test(value) ||
    // Text that YAML takes for nothing, a truth value, a number or a date.
    /^(|~|null|true|false|yes|no|on|off|y|n|[-+]?\.(inf|nan)|\d{4}-\d\d?-\d\d?.*)$/i.test(value) ||
    !Number.isNaN(Number(value.replaceAll("_", "")));
  if (!needsQuotes) return value;
  // JSON's escapes are YAML's too; it leaves some line breaks as they are.
  return JSON.stringify(value).replace(
    /[\x7f-\x9f\u2028\u2029\ufeff]/g,
    (char) => `\\u${char.charCodeAt(0).toString(16).padStart(4, "0")}`,
  );
}

function buildCloudflaredSnippet(
  config: DoctorConfig,
  env: NodeJS.ProcessEnv,
  publicOrigin?: string,
) {
  const origin = getPrimaryOrigin(config, publicOrigin);
  const hostname = origin.replace(/^https?:\/\//, "");
  return `tunnel: deckterm
credentials-file: ${yamlValue(`${env.HOME || "<home>"}/.cloudflared/deckterm.json`)}

ingress:
  - hostname: ${yamlValue(hostname)}
    service: ${yamlValue(`http://127.0.0.1:${config.port || "4174"}`)}
  - service: http_status:404
`;
}

function buildNginxSnippet(
  config: DoctorConfig,
  publicOrigin?: string,
  companySignIn = false,
) {
  const origin = getPrimaryOrigin(config, publicOrigin);
  const hostname = origin.replace(/^https?:\/\//, "");
  const upstream = `http://127.0.0.1:${config.port || "4174"}`;
  // Company sign-in: the issuer's one-time code and state arrive in the query
  // string of the callback, so that one address is not written to the access
  // log; X-Forwarded-For lets DeckTerm count sign-in attempts per person
  // rather than for everyone at once (signin-limits.ts). Behind a gate in
  // front of this proxy that also needs DECKTERM_SIGNIN_GATE_ADDRESSES;
  // companySignInChecks reports on it in the start-up check's own words, as
  // on every sign-in setting.
  const signInBlock = companySignIn
    ? `
    location = ${OIDC_CALLBACK_PATH} {
        access_log off;
        proxy_pass ${upstream};
        proxy_http_version 1.1;
        proxy_set_header Host $host;
        proxy_set_header X-Forwarded-For $proxy_add_x_forwarded_for;
        proxy_set_header X-Forwarded-Proto $scheme;
    }
`
    : "";
  const forwardedFor = companySignIn
    ? "\n        proxy_set_header X-Forwarded-For $proxy_add_x_forwarded_for;"
    : "";
  return `server {
    listen 443 ssl http2;
    server_name ${hostname};
${signInBlock}
    location / {
        proxy_pass http://127.0.0.1:${config.port || "4174"};
        proxy_http_version 1.1;
        proxy_set_header Upgrade $http_upgrade;
        proxy_set_header Connection "upgrade";
        proxy_set_header Host $host;${forwardedFor}
        proxy_buffering off;
        proxy_read_timeout 3600s;
        proxy_send_timeout 3600s;
    }
}
`;
}

function buildFirewallSnippet() {
  return `sudo ufw allow OpenSSH
sudo ufw allow 443/tcp
sudo ufw deny 4174/tcp
sudo ufw enable
`;
}

function buildWizardRemediations({
  config,
  env,
  profile,
}: {
  config: DoctorConfig;
  env: NodeJS.ProcessEnv;
  profile: DoctorProfile;
}) {
  const remediations: SetupWizardRemediation[] = [];
  const mode = profilePublishMode(profile);
  const proxyMode = isCloudflareMode(mode) || mode === "nginx";

  if (config.publishMode !== mode) {
    remediations.push({
      id: "publish-mode",
      title: `Use ${getProfileLabel(profile)} profile`,
      detail:
        "Set the publish profile so doctor checks match the intended exposure path.",
      env: { DECKTERM_PUBLISH_MODE: mode },
    });
  }

  if (proxyMode && !isLocalhostBind(config.host)) {
    remediations.push({
      id: "bind-localhost",
      title: "Bind DeckTerm to localhost",
      detail:
        "Cloudflare Tunnel and nginx should proxy to a local-only Bun server.",
      env: { HOST: "127.0.0.1" },
    });
  }

  if (!config.tmuxBackend) {
    remediations.push({
      id: "enable-tmux",
      title: "Enable persistent tmux sessions",
      detail: "Dedicated installs should survive browser and service restarts.",
      // The namespace the server derives today, as Apply writes it; a key
      // already there is never rewritten (planOnboardingRemediation).
      env: {
        TMUX_BACKEND: "1",
        TMUX_SESSION_NAMESPACE: resolveTmuxSessionNamespace({ port: config.port }),
      },
      commands: ["sudo apt-get install -y tmux"],
    });
  }

  if (!config.allowedFileRoots.length) {
    remediations.push({
      id: "allowed-file-roots",
      title: "Restrict file and git roots",
      detail:
        "Files and git APIs should operate only inside explicit workspace roots.",
      env: { ALLOWED_FILE_ROOTS: getAllowedRoots(config, env) },
    });
  }

  if (!config.trustedOriginsConfigured && profile !== "local") {
    remediations.push({
      id: "trusted-origins",
      title: "Set trusted browser origin",
      detail:
        "Published installs should accept browser requests only from the public hostname.",
      env: { TRUSTED_ORIGINS: getPrimaryOrigin(config) },
    });
  }

  if (
    isStrictAccessMode(mode) &&
    (!config.cfAccessRequired ||
      !config.cfAccessTeamConfigured ||
      !config.cfAccessAudienceConfigured)
  ) {
    remediations.push({
      id: "cloudflare-access",
      title: "Configure Cloudflare Access",
      detail:
        "Cloudflare Tunnel should require Access JWT validation before DeckTerm accepts requests.",
      // A value that is set is left out, so the fix keeps it.
      env: {
        CF_ACCESS_REQUIRED: "1",
        ...(config.cfAccessTeamConfigured
          ? {}
          : { CF_ACCESS_TEAM_NAME: EXAMPLE_ACCESS_TEAM_NAME }),
        ...(config.cfAccessAudienceConfigured
          ? {}
          : { CF_ACCESS_AUD: EXAMPLE_ACCESS_AUD }),
      },
    });
  }

  if (isCloudflareMode(mode)) {
    remediations.push({
      id: "cloudflared-service",
      title: "Install and route cloudflared",
      detail:
        "Route the public hostname to the local DeckTerm port through Cloudflare Tunnel.",
      commands: [
        "cloudflared tunnel create deckterm",
        "cloudflared tunnel route dns deckterm deckterm.example.com",
        "sudo systemctl enable --now cloudflared",
      ],
    });
  }

  if (mode === "nginx") {
    remediations.push({
      id: "nginx-proxy",
      title: "Install nginx reverse proxy",
      detail: "Proxy HTTPS and WebSocket traffic to the local DeckTerm port.",
      commands: [
        "sudo apt-get install -y nginx",
        "sudo systemctl enable --now nginx",
      ],
    });
  }

  // Company sign-in: by name only, and never written by the wizard (the
  // values come from the company's administrator; the key stays in a file).
  if (
    profile === "nginx-oidc" &&
    (!config.oidcRequired || config.oidcSettingsMissing.length > 0)
  ) {
    const missing = [
      ...config.oidcSettingsMissing,
      ...(config.oidcRequired ? [] : ["DECKTERM_OIDC_REQUIRED=1 (last)"]),
    ];
    remediations.push({
      id: "company-sign-in",
      title: "Configure company sign-in (Microsoft Entra ID)",
      detail: `Set these by hand, as ${OIDC_GUIDE} describes: ${missing.join(", ")}.`,
    });
  }

  return remediations;
}

function buildSetupWizard({
  config,
  env,
  requestedProfile,
  publicOrigin,
}: {
  config: DoctorConfig;
  env: NodeJS.ProcessEnv;
  requestedProfile?: string;
  publicOrigin?: string;
}): SetupWizardPlan {
  const profile = requestedProfile
    ? normalizeProfile(requestedProfile)
    : detectedProfile(config);
  const mode = profilePublishMode(profile);
  const snippets: SetupWizardPlan["snippets"] = {
    env: buildWizardEnv({ config, env, profile, publicOrigin }),
    systemd: buildSystemdSnippet(),
    firewall: buildFirewallSnippet(),
  };

  if (isCloudflareMode(mode)) {
    snippets.cloudflared = buildCloudflaredSnippet(config, env, publicOrigin);
  }
  if (mode === "nginx") {
    snippets.nginx = buildNginxSnippet(
      config,
      publicOrigin,
      profile === "nginx-oidc",
    );
  }

  const snippetList: SetupWizardSnippet[] = [
    { label: ".env", language: "dotenv", content: snippets.env },
    {
      label: "systemd user service",
      language: "ini",
      content: snippets.systemd,
    },
    { label: "firewall", language: "bash", content: snippets.firewall },
  ];
  if (snippets.cloudflared) {
    snippetList.push({
      label: "cloudflared config",
      language: "yaml",
      content: snippets.cloudflared,
    });
  }
  if (snippets.nginx) {
    snippetList.push({
      label: "nginx server block",
      language: "nginx",
      content: snippets.nginx,
    });
  }

  return {
    profile,
    profileLabel: getProfileLabel(profile),
    profileOptions: PROFILE_OPTIONS,
    remediations: buildWizardRemediations({ config, env, profile }),
    snippets,
    snippetList,
  };
}

function resolveStatus({
  checks,
  exitCode,
  timedOut,
}: {
  checks: DoctorCheck[];
  exitCode: number | null;
  timedOut: boolean;
}): DoctorCheckStatus {
  if (
    timedOut ||
    exitCode !== 0 ||
    checks.some((check) => check.status === "failed")
  ) {
    return "failed";
  }
  if (checks.some((check) => check.status === "warning")) {
    return "warning";
  }
  return "ok";
}

function buildRequestContext({
  config,
  publicOrigin,
  requestContext,
}: {
  config: DoctorConfig;
  publicOrigin?: string;
  requestContext?: Partial<DoctorRequestContext>;
}): DoctorRequestContext {
  return {
    viaCloudflare: Boolean(requestContext?.viaCloudflare),
    cfAccessJwtPresent: Boolean(requestContext?.cfAccessJwtPresent),
    publicOrigin:
      normalizePublicOrigin(publicOrigin) ||
      normalizePublicOrigin(requestContext?.publicOrigin) ||
      config.trustedOrigins[0] ||
      "",
    host: requestContext?.host || "",
    forwardedProto: requestContext?.forwardedProto || "",
  };
}

// Shared by doctor / apply / remediate so they read AND write the same file.
// Backlog P2: under systemd the config the service *actually* runs with is
// the unit's EnvironmentFile=, not `.env` in the working directory — a stale
// checkout .env made the doctor report a healthy deploy as broken.
async function resolveDoctorContext(options: RunDoctorOptions) {
  const cwd = options.cwd || process.cwd();
  const env = options.env || process.env;
  const lifecycle =
    env.DECKTERM_DOCTOR_LIFECYCLE === "0"
      ? null
      : options.lifecycle !== undefined
        ? options.lifecycle
        : await getServiceLifecycle();
  const envFile = resolveDoctorEnvFile({
    cwd,
    explicit: options.envFile || env.DECKTERM_DOCTOR_ENV,
    lifecycle,
  });
  return { cwd, env, lifecycle, envFile };
}

/**
 * Checks on the settings file that the generic config above cannot show:
 * an unknown publish mode is an error (the slice 1 start-up check's own
 * problem, so the server, this report and the command-line doctor say the
 * same; DoctorConfig.publishMode falls back to "local" for display), and the
 * port the file names against the port this server is bound to.
 */
async function settingsChecks({
  envFile,
  env,
  config,
  runtime,
}: {
  envFile: string;
  env: NodeJS.ProcessEnv;
  config: DoctorConfig;
  runtime?: { host: string; port: number } | null;
}): Promise<DoctorCheck[]> {
  const checks: DoctorCheck[] = [];
  const { values, multiLine } = await readSettingsValues({ envFile, env });
  for (const { key, line } of multiLine) {
    checks.push(createConfigCheck("failed", multiLineValueMessage(key, line)));
  }
  const mode = values.DECKTERM_PUBLISH_MODE || "";
  if (!Object.hasOwn(PUBLISH_MODES, mode)) {
    const port = Number.parseInt(config.port, 10);
    for (const problem of validateStartupConfig(values, {
      host: config.host,
      port: Number.isFinite(port) ? port : 0,
    })) {
      if (
        problem.key === "DECKTERM_PUBLISH_MODE" &&
        problem.problem.startsWith("Unknown publish mode")
      ) {
        checks.push(createConfigCheck("failed", problemMessage(problem)));
      }
    }
  }
  if (runtime && String(runtime.port) !== String(config.port)) {
    checks.push(
      createConfigCheck(
        "warning",
        portDiffersMessage(String(config.port), String(runtime.port)),
      ),
    );
  }
  return checks;
}

/**
 * Company sign-in checks (slice O8), when DECKTERM_OIDC_REQUIRED is set or the
 * nginx + company sign-in profile is asked for. Every finding is the start-up
 * check's own (backend/services/oidc-config.ts), so a missing or malformed
 * setting is named and never shown: no key, certificate, secret or token,
 * not even its length. A server that has company sign-in on fails on an
 * error (it would not start); a profile only asked for warns.
 */
async function companySignInChecks({
  envFile,
  env,
  profile,
  companySignIn,
}: {
  envFile: string;
  env: NodeJS.ProcessEnv;
  profile?: string;
  companySignIn?: CompanySignInDoctorContext;
}): Promise<DoctorCheck[]> {
  const { values } = await readSettingsValues({ envFile, env });
  const switchedOn = oidcSignInRequested(values);
  const asked = Boolean(profile) && normalizeProfile(profile) === "nginx-oidc";
  if (!switchedOn && !asked) return [];
  const checks: DoctorCheck[] = [];
  if (!switchedOn) {
    checks.push(
      createConfigCheck(
        "warning",
        `DECKTERM_OIDC_REQUIRED: company sign-in is not switched on. Fix: set the DECKTERM_OIDC_* settings, then DECKTERM_OIDC_REQUIRED=1, and restart DeckTerm (${OIDC_GUIDE})`,
      ),
    );
  }
  // The running service read the key at start-up only (design 8). A fresh
  // check of the settings file opens the key and certificate files, so only
  // a caller who may see everything in Setup gets it: the next start reads
  // these settings, which can differ from the ones this start read (a new
  // certificate, an edited setting, the profile asked before switching on).
  // Everyone else gets what start-up established, which names no file.
  let problems: readonly StartupProblem[] | null = null;
  if (!companySignIn || companySignIn.freshRead) {
    ({ problems } = await validateOidcConfig(
      switchedOn ? values : { ...values, DECKTERM_OIDC_REQUIRED: "1" },
    ));
  } else if (companySignIn.startup) {
    problems = companySignIn.startup.problems;
  } else {
    checks.push(
      createConfigCheck(
        "warning",
        "company sign-in: this server did not start with it, so its settings are checked when DeckTerm starts; an administrator who may see everything in Setup sees each setting here",
      ),
    );
  }
  for (const problem of problems ?? []) {
    checks.push(
      createConfigCheck(
        problem.level === "error" && switchedOn ? "failed" : "warning",
        problemMessage(problem),
      ),
    );
  }
  if (problems && !problems.some((problem) => problem.level === "error")) {
    checks.push(
      createConfigCheck(
        "ok",
        "company sign-in settings are complete, and the certificate belongs to the private key",
      ),
    );
  }
  // Who may be added (isolation plan slice I1, sign-in design 6.3).
  if (!isOsIsolationEnabled(values)) {
    checks.push(
      isTrustedTeamDeclared(values)
        ? createConfigCheck("warning", OIDC_TRUSTED_TEAM_SENTENCE)
        : createConfigCheck(
            "warning",
            "per-user isolation is off and no trusted team is declared, so DeckTerm adds nobody but the owner (team_requires_isolation); set DECKTERM_OS_ISOLATION=1 (recommended) or DECKTERM_TRUSTED_TEAM=1",
          ),
    );
  }
  return checks;
}

export async function runOnboardingDoctor(
  options: RunDoctorOptions = {},
): Promise<OnboardingDoctorResult> {
  const { cwd, env, lifecycle, envFile } = await resolveDoctorContext(options);
  const scriptPath = resolve(
    cwd,
    options.scriptPath || env.DECKTERM_DOCTOR_SCRIPT || "scripts/doctor.sh",
  );
  const timeoutMs = Math.max(1_000, options.timeoutMs || 15_000);
  const config = await readEnvConfig({ envFile, env });
  const requestContext = buildRequestContext({
    config,
    publicOrigin: options.publicOrigin,
    requestContext: options.requestContext,
  });

  let stdout = "";
  let stderr = "";
  let exitCode: number | null = null;
  let timedOut = false;
  let checks: DoctorCheck[] = [];

  try {
    const proc = Bun.spawn(["bash", scriptPath, envFile], {
      cwd,
      stdout: "pipe",
      stderr: "pipe",
      env: env as Record<string, string>,
    });
    const timeout = setTimeout(() => {
      timedOut = true;
      proc.kill();
    }, timeoutMs);
    [stdout, stderr, exitCode] = await Promise.all([
      new Response(proc.stdout).text(),
      new Response(proc.stderr).text(),
      proc.exited,
    ]);
    clearTimeout(timeout);
    checks = parseDoctorChecks(`${stdout}\n${stderr}`);
  } catch (err) {
    stderr = err instanceof Error ? err.message : String(err);
    checks = [
      {
        id: "doctor-script",
        status: "failed",
        message: "doctor script could not be executed",
        raw: stderr,
        source: "script",
      },
    ];
  }

  // The server's own checks. A line the command-line doctor already printed
  // (the same message, so the same id) is not repeated.
  const scriptIds = new Set(checks.map((check) => check.id));
  const ownChecks = [
    ...(await settingsChecks({
      envFile,
      env,
      config,
      runtime: options.runtime,
    })),
    ...(await buildDeploymentChecks({
      config,
      env,
      lifecycle,
      needrestartConfigDir: options.needrestartConfigDir,
      tmuxSocketPath: options.tmuxSocketPath,
    })),
    ...(await companySignInChecks({
      envFile,
      env,
      profile: options.profile,
      companySignIn: options.companySignIn,
    })),
  ].filter((check) => !scriptIds.has(check.id));
  checks = [...checks, ...ownChecks, ...(options.extraChecks ?? [])];
  applyLiveCloudflareEvidence(checks, requestContext);
  const liveJwtRescue =
    requestContext.viaCloudflare &&
    requestContext.cfAccessJwtPresent &&
    !checks.some((c) => c.status === "failed");
  const effectiveExitCode = liveJwtRescue ? 0 : exitCode;
  const status = resolveStatus({
    checks,
    exitCode: effectiveExitCode,
    timedOut,
  });
  return {
    status,
    generatedAt: new Date().toISOString(),
    envFile,
    scriptPath,
    exitCode,
    timedOut,
    stdout,
    stderr,
    checks,
    config,
    requestContext,
    runtime: {
      host: options.runtime?.host ?? null,
      port: options.runtime ? String(options.runtime.port) : null,
    },
    recommendations: buildRecommendations(config, checks, requestContext),
    wizard: buildSetupWizard({
      config,
      env,
      requestedProfile: options.profile,
      publicOrigin: requestContext.publicOrigin,
    }),
  };
}

/**
 * Replaces every occurrence of the given host paths in a doctor report's
 * strings with a label, keeping the report's shape so the Setup page still renders.
 * Used for an actor who may not see every path (path-visibility.ts): a path
 * whose label is itself stays. Matching and boundaries: buildPathRedactor.
 */
export function redactDoctorPaths(
  report: OnboardingDoctorResult,
  paths: Array<{ path: string; label: string }>,
): OnboardingDoctorResult {
  const redact = buildPathRedactor(paths);
  const walk = (node: unknown): unknown => {
    if (typeof node === "string") return redact(node);
    if (Array.isArray(node)) return node.map(walk);
    if (node && typeof node === "object") {
      return Object.fromEntries(
        Object.entries(node).map(([key, entry]) => [key, walk(entry)]),
      );
    }
    return node;
  };
  const redacted = walk(report) as OnboardingDoctorResult;
  // Most check ids are a slug of the message, so they carry the path too.
  redacted.checks = redacted.checks.map((check, index) => {
    const original = report.checks[index];
    return original && original.id === slugifyCheckId(original.message)
      ? { ...check, id: slugifyCheckId(check.message) }
      : check;
  });
  return redacted;
}

// ── Apply never lowers who checks a person's sign-in ──────────────────────
//
// Production findings, round 2 (owner's ruling, 13 December 2026, with its
// amendment). A rank for who checks a person's sign-in, by what a set of
// settings ENFORCES (not by the profile's name):
//   2  DeckTerm checks it itself: Cloudflare Access's signed token
//      (CF_ACCESS_REQUIRED=1, in any publish mode: the Access middleware is
//      installed whenever it is on) or company sign-in when it is required
//      (DECKTERM_OIDC_REQUIRED set and not "0");
//   1  DeckTerm trusts what the Cloudflare edge in front of it says
//      (DECKTERM_PUBLISH_MODE=cloudflare-tunnel: the e-mail header,
//      unverified; a request without one is refused;
//      foundation-actors.ts isEdgeProtectedTunnelMode). Round
//      4 (ruling 6): tunnel mode ranks 1 even with CF_ACCESS_REQUIRED=1,
//      because it skips per-person grants and opens Setup to everyone who is
//      signed in (signInCheckRank below);
//   0  nobody: any other mode with neither check on (local, direct, nginx,
//      or cloudflare-access with CF_ACCESS_REQUIRED=0). DeckTerm then trusts
//      no header at all; only the development stand-in person exists, and
//      outside development start-up refuses such settings.
// The baseline is the HIGHER of what the running process enforces now (its
// own environment) and what the settings file would enforce at the next
// start (the file over that environment, as the doctor reads it). The asked
// side is ranked by what the file would enforce AFTER the write. A lower
// asked rank is refused before anything is written. There is no
// confirmation: a mistaken or hijacked click must not switch the check off
// at the next deploy, and a person who really wants that has a shell on the
// server.
//
// The rank says nothing about one thing: in tunnel mode it is 1 with the token
// check (Access's signed token, verified by DeckTerm) on and with it off, so a
// write that switches the check off there leaves the rank as it was. That
// check therefore has a rule of its own beside the rank (tokenCheckOn and
// settingsWriteRefusal below), in every publish mode. A running check is also
// not pointed at another team or application from the page: tokens of those
// would then be let in, which is the same loss.
//
// Ruling 4 (amendment): Apply also refuses settings that DeckTerm's own
// start-up check (validateStartupConfig) would refuse, naming what is
// missing, so a click can never leave a server that does not start.

export type SignInCheckRank = 0 | 1 | 2;

type SettingsValues = Record<string, string | undefined>;

/** True when DeckTerm checks the sign-in itself (Access token or company sign-in). */
function deckTermChecksSignIn(values: SettingsValues): boolean {
  return values.CF_ACCESS_REQUIRED === "1" || oidcSignInRequested(values);
}

/**
 * The rank of what a set of settings enforces for sign-in AND for
 * per-person rights (see above). Ruling 6 (round 4): in the
 * cloudflare-tunnel publish mode everyone who gets in is treated alike,
 * whatever CF_ACCESS_REQUIRED says: no per-person grant is asked for
 * (requireFoundationCapability in server.ts), Setup is open to every
 * signed-in person (setup-access.ts), and every path is shown to them. So
 * tunnel mode ranks at most 1.
 */
export function signInCheckRank(values: SettingsValues): SignInCheckRank {
  if (values.DECKTERM_PUBLISH_MODE === "cloudflare-tunnel") return 1;
  if (deckTermChecksSignIn(values)) return 2;
  return 0;
}

/**
 * True when these settings make DeckTerm verify Cloudflare Access's signed
 * token on every request: CF_ACCESS_REQUIRED=1 with a team name and at least
 * one audience. The server installs the check on the first two (createWebApp
 * in server.ts), start-up refuses without all three (startup-config.ts), and
 * the audience is split at commas as the server splits it: with none left a
 * token made for any application of the team would pass.
 */
function tokenCheckOn(values: SettingsValues): boolean {
  return (
    values.CF_ACCESS_REQUIRED === "1" &&
    Boolean((values.CF_ACCESS_TEAM_NAME || "").trim()) &&
    normalizeAudienceList(values.CF_ACCESS_AUD).length > 0
  );
}

/** Whose tokens the check accepts: the team name and the set of audiences, in
 *  a form where spaces, order and repeats make no difference. */
function tokenCheckTarget(values: SettingsValues): string {
  return JSON.stringify([
    (values.CF_ACCESS_TEAM_NAME || "").trim(),
    [...new Set(normalizeAudienceList(values.CF_ACCESS_AUD))].sort(),
  ]);
}

/** The profile a set of settings names, as the doctor shows it. */
function profileOfValues(values: SettingsValues): DoctorProfile {
  const mode = normalizePublishMode(values.DECKTERM_PUBLISH_MODE);
  return oidcSignInRequested(values) && mode === "nginx" ? "nginx-oidc" : mode;
}

export const SIGN_IN_CHECK_LOWERED = "sign_in_check_lowered";
/** Ruling 6: the sign-in is still checked, but per-person rights would go. */
export const RIGHTS_CHECK_LOWERED = "rights_check_lowered";
export const STARTUP_CHECK_FAILED = "startup_check_failed";
/** Round 5: the settings file exists but could not be read or parsed. */
export const SETTINGS_UNREADABLE = "settings_unreadable";

type SettingsWriteRefusalReason =
  | typeof SIGN_IN_CHECK_LOWERED
  | typeof RIGHTS_CHECK_LOWERED
  | typeof STARTUP_CHECK_FAILED
  | typeof SETTINGS_UNREADABLE;

/** Apply refused: nothing was written. */
export class OnboardingApplyRefusedError extends Error {
  readonly reason: SettingsWriteRefusalReason;
  readonly status = 409;

  constructor(reason: SettingsWriteRefusalReason, message: string) {
    super(message);
    this.name = "OnboardingApplyRefusedError";
    this.reason = reason;
  }
}

/** What a refused write was asked for, in the words of its sentence. */
type SettingsWriteSubject = {
  /** "the profile \"…\"" or "the fix \"…\"". */
  name: string;
  /** What it would do to sign-ins, completing "which … less strictly". */
  effect: string;
};

function profileSubject(profile: DoctorProfile): SettingsWriteSubject {
  return { name: `the profile "${getProfileLabel(profile)}"`, effect: "checks sign-ins" };
}

function remediationSubject(title: string): SettingsWriteSubject {
  return { name: `the fix "${title}"`, effect: "would leave sign-ins checked" };
}

/**
 * Which side the higher rank came from (round 5): the running process, or
 * the settings file (what the next start will enforce). A tie names the
 * running process.
 */
type SettingsWriteBaseline = "running" | "settings_file";

export function signInCheckLoweredMessage(
  subject: SettingsWriteSubject,
  baselineProfile: DoctorProfile,
  baseline: SettingsWriteBaseline = "running",
): string {
  const than =
    baseline === "settings_file"
      ? "than this server's settings file asks for"
      : "than this server does now";
  return `Not applied: you asked for ${subject.name}, which ${subject.effect} less strictly ${than} (profile "${getProfileLabel(baselineProfile)}"); DeckTerm does not lower its own sign-in check from the page, so if you want that, change the publish mode in the settings file on the server and restart DeckTerm.`;
}

/** The write would leave the server without its own check of Access's signed token. */
export function tokenCheckLostMessage(
  subject: SettingsWriteSubject,
  baseline: SettingsWriteBaseline = "running",
): string {
  const side =
    baseline === "settings_file" ? "this server's settings file asks for it" : "this server makes it now";
  return `Not applied: after ${subject.name} DeckTerm's own check of Cloudflare's signed token (CF_ACCESS_REQUIRED=1 with CF_ACCESS_TEAM_NAME and CF_ACCESS_AUD) would be switched off, while ${side}; DeckTerm does not lower its own sign-in check from the page, so if you want that, change CF_ACCESS_REQUIRED in the settings file on the server and restart DeckTerm.`;
}

/** The write would make the running check accept another team's or application's tokens. */
export function tokenCheckMovedMessage(subject: SettingsWriteSubject): string {
  return `Not applied: ${subject.name} would change the team name or the audience (CF_ACCESS_TEAM_NAME, CF_ACCESS_AUD) of the check of Cloudflare's signed token that this server makes now; DeckTerm does not change them from the page while that check runs, so if you want that, change them in the settings file on the server and restart DeckTerm.`;
}

/** Ruling 6: the write keeps DeckTerm's own sign-in check but drops per-person rights. */
export function rightsCheckLoweredMessage(
  subject: SettingsWriteSubject,
  baselineProfile: DoctorProfile,
  baseline: SettingsWriteBaseline = "running",
): string {
  const unlike =
    baseline === "settings_file" ? "unlike this server's settings file" : "unlike this server now";
  return `Not applied: you asked for ${subject.name}, which would give everyone who signs in the same rights, without per-person grants, ${unlike} (profile "${getProfileLabel(baselineProfile)}"); DeckTerm does not lower its own checks from the page, so if you want that, change the publish mode in the settings file on the server and restart DeckTerm.`;
}

/** Round 5: the file exists but could not be read; nothing is written. */
export function settingsUnreadableMessage(envFile: string, why: string | undefined): string {
  return `Not applied: DeckTerm could not read its settings file ${envFile}${why ? ` (${why})` : ""}, so it wrote nothing; make the file readable for the user DeckTerm runs as, then try again.`;
}

export function startupCheckFailedMessage(
  subject: SettingsWriteSubject,
  problems: readonly StartupProblem[],
): string {
  const what = problems.map((p) => `${p.key}: ${p.problem}`).join(" ");
  return `Not applied: with ${subject.name} DeckTerm would refuse to start, so nothing was written. ${what}`;
}

/**
 * Ruling 5: the ONE check in front of every write of the settings file that
 * a request from the page can cause (Apply and every Setup fix). It returns
 * the refusal (nothing may be written) or null:
 * - ruling 1: the rank of what the file would enforce after the write must
 *   not be lower than the higher of what the running process enforces (its
 *   own environment) and what the file enforces now (the file over that
 *   environment, the next start);
 * - the token check: when the running process or the file verifies Access's
 *   signed token, the settings after the write must verify it too, whatever
 *   the rank says. The one exception is a change to company sign-in, which is
 *   DeckTerm's own check as well (the same rank). While the running process
 *   verifies the token, the write must also leave the team name and the
 *   audiences as the settings have them. Limit: when only the settings file
 *   asks for the check, before the restart that starts it, both can still be
 *   entered and corrected from the page;
 * - ruling 4: DeckTerm's own start-up check must accept the settings after
 *   the write.
 * planCheckAndWrite runs it and writes; nothing else in this file writes
 * the settings file.
 */
export function settingsWriteRefusal({
  env,
  settings,
  updates,
  subject,
  tmux = null,
  noNewPrivileges = null,
}: {
  env: NodeJS.ProcessEnv;
  settings: SettingsValues;
  updates: Record<string, string>;
  subject: SettingsWriteSubject;
  /** Round 6: what asking tmux found, gathered only for a write that turns
   *  the tmux backend on while the running server has it off. */
  tmux?: TmuxFacts | null;
  /** The service unit's no-new-privileges fact, given only by the isolation
   *  switch command (it reads the unit; the page's writes give none). */
  noNewPrivileges?: NoNewPrivsFact | null;
}): OnboardingApplyRefusedError | null {
  const running = Object.assign(Object.create(null), env) as SettingsValues;
  const after = Object.assign(Object.create(null), settings, updates) as SettingsValues;
  const side: SettingsWriteBaseline =
    signInCheckRank(running) >= signInCheckRank(settings) ? "running" : "settings_file";
  const baseline = side === "running" ? running : settings;
  if (signInCheckRank(after) < signInCheckRank(baseline)) {
    // Sign-in still checked by DeckTerm after the write: what is lost is the
    // per-person rights (tunnel mode, ruling 6), and the sentence says so.
    // The sentence names the side the higher rank came from (round 5).
    return deckTermChecksSignIn(after) &&
      after.DECKTERM_PUBLISH_MODE === "cloudflare-tunnel"
      ? new OnboardingApplyRefusedError(
          RIGHTS_CHECK_LOWERED,
          rightsCheckLoweredMessage(subject, profileOfValues(baseline), side),
        )
      : new OnboardingApplyRefusedError(
          SIGN_IN_CHECK_LOWERED,
          signInCheckLoweredMessage(subject, profileOfValues(baseline), side),
        );
  }
  // Not in tunnel mode: there company sign-in is no replacement, the e-mail
  // header would name the person.
  const companySignInTakesOver =
    oidcSignInRequested(after) && after.DECKTERM_PUBLISH_MODE !== "cloudflare-tunnel";
  if (
    (tokenCheckOn(running) || tokenCheckOn(settings)) &&
    !tokenCheckOn(after) &&
    !companySignInTakesOver
  ) {
    return new OnboardingApplyRefusedError(
      SIGN_IN_CHECK_LOWERED,
      tokenCheckLostMessage(subject, tokenCheckOn(running) ? "running" : "settings_file"),
    );
  }
  if (
    tokenCheckOn(running) &&
    tokenCheckOn(after) &&
    tokenCheckTarget(after) !== tokenCheckTarget(settings)
  ) {
    return new OnboardingApplyRefusedError(SIGN_IN_CHECK_LOWERED, tokenCheckMovedMessage(subject));
  }
  const port = Number.parseInt(after.PORT || "", 10);
  const errors = validateStartupConfig(after, {
    host: after.HOST || "127.0.0.1",
    port: Number.isFinite(port) ? port : 0,
    tmux,
    noNewPrivileges,
  }).filter((problem) => problem.level === "error");
  return errors.length
    ? new OnboardingApplyRefusedError(
        STARTUP_CHECK_FAILED,
        startupCheckFailedMessage(subject, errors),
      )
    : null;
}


/**
 * The final decision on one attempt to write the settings file, made inside
 * the lock (round 5): allowed (written, or nothing to write), refused (the
 * refusal's reason), or failed with an error (apply_failed). The routes write
 * the attempt's one audit row from it.
 */
export type SettingsWriteOutcome =
  | { allow: true }
  | { allow: false; reason: SettingsWriteRefusalReason | typeof SETTINGS_WRITE_FAILED };

/** The audit reason of an attempt that failed with an error (never sent to the page). */
export const SETTINGS_WRITE_FAILED = "apply_failed";

export type SettingsWriteControl = {
  /** Called once, inside the lock, with the attempt's final decision; for
   *  an allowed attempt before the file is written (round 6). If it throws,
   *  nothing is written. */
  onDecision?: (outcome: SettingsWriteOutcome) => void;
  /** Round 6: asks tmux (start-up's gatherTmuxFacts). Called inside the
   *  lock only for a write that turns the tmux backend on while the running
   *  server has it off. */
  gatherTmuxFacts?: () => Promise<TmuxFacts | null>;
};

/** A write turns the tmux backend on while the running server has it off. */
function turnsTmuxOn(check: Parameters<typeof settingsWriteRefusal>[0]): boolean {
  const after = { ...check.settings, ...check.updates };
  return after.TMUX_BACKEND === "1" && check.env.TMUX_BACKEND !== "1";
}

/** For tests only: called inside the locked section right after the settings were read. */
export const settingsWriteTestHooks: {
  afterSettingsRead?: () => Promise<void> | void;
} = {};

// Round 5, findings 1 and 2: one lock (a promise chain: one server process
// writes this file) around the whole of "read the settings, build the
// changes, check, write" of Apply and of every Setup fix, so no write is
// built on settings another write is changing.
let settingsWriteQueue: Promise<unknown> = Promise.resolve();

function underSettingsWriteLock<T>(work: () => Promise<T>): Promise<T> {
  const run = settingsWriteQueue.then(work);
  settingsWriteQueue = run.catch(() => undefined);
  return run;
}

/**
 * Reads, builds, checks and writes under the lock, and reports the final
 * decision (control.onDecision) before the lock is let go: a refusal before
 * it throws, an allowed attempt before the file is written. A plan with no
 * check writes nothing and is allowed (an unknown Setup fix).
 */
function planCheckAndWrite<
  P extends {
    envFile: string;
    check: Parameters<typeof settingsWriteRefusal>[0] | null;
    /** The file's text the plan's checks read (null: no file). Given only by
     *  the isolation switch: a file changed since is not written. */
    expectedText?: string | null;
  },
>(
  plan: () => Promise<P>,
  control: SettingsWriteControl,
): Promise<P> {
  return underSettingsWriteLock(async () => {
    let planned: P;
    let refusal: OnboardingApplyRefusedError | null = null;
    try {
      planned = await plan();
      const check = planned.check;
      if (check) {
        const tmux =
          control.gatherTmuxFacts && turnsTmuxOn(check) ? await control.gatherTmuxFacts() : null;
        refusal = settingsWriteRefusal({ ...check, tmux });
      }
    } catch (err) {
      control.onDecision?.(
        err instanceof OnboardingApplyRefusedError
          ? { allow: false, reason: err.reason }
          : { allow: false, reason: SETTINGS_WRITE_FAILED },
      );
      throw err;
    }
    if (refusal) {
      control.onDecision?.({ allow: false, reason: refusal.reason });
      throw refusal;
    }
    // Round 6: the allow row first, then the file. A row that cannot be
    // written stops the attempt with the file untouched; a file write that
    // fails after it stays that allow row with an error answer.
    control.onDecision?.({ allow: true });
    if (planned.check) {
      await writeEnvFileUpdates(
        planned.envFile,
        planned.check.updates,
        planned.expectedText !== undefined ? { expectedText: planned.expectedText } : {},
      );
    }
    return planned;
  });
}

/** What Apply would write; reads the settings strictly (readSettingsForWrite). */
async function planOnboardingApply(options: ApplyOnboardingOptions) {
  const context = await resolveDoctorContext(options);
  const { env, envFile } = context;
  const profile = normalizeProfile(options.profile);
  const { envFileExists, values: settings } = await readSettingsForWrite({ envFile, env });
  await settingsWriteTestHooks.afterSettingsRead?.();
  const config = configFromSettings({ envFile, envFileExists, envValues: settings });
  const updates = buildApplyEnvUpdates({ config, settings, profile, options });
  const check = { env, settings, updates, subject: profileSubject(profile) };
  return { ...context, profile, updates, check };
}

export async function applyOnboardingProfile(
  options: ApplyOnboardingOptions = {},
  control: SettingsWriteControl = {},
): Promise<OnboardingApplyResult> {
  const { cwd, env, envFile, profile, updates } = await planCheckAndWrite(
    () => planOnboardingApply(options),
    control,
  );

  return {
    profile,
    envFile,
    applied: Object.keys(updates),
    manualSteps: buildManualSteps({ profile, options }),
    report: await runOnboardingDoctor({
      ...options,
      cwd,
      envFile,
      env,
      profile,
    }),
  };
}

/** What a Setup fix would write (check null: no such fix); reads the settings strictly. */
async function planOnboardingRemediation(
  remediationId: string,
  options: ApplyOnboardingOptions,
) {
  const context = await resolveDoctorContext(options);
  const { env, envFile } = context;
  const { envFileExists, values: settings } = await readSettingsForWrite({ envFile, env });
  await settingsWriteTestHooks.afterSettingsRead?.();
  const config = configFromSettings({ envFile, envFileExists, envValues: settings });
  const profile = options.profile
    ? normalizeProfile(options.profile)
    : detectedProfile(config);
  const remediations = buildWizardRemediations({ config, env, profile });
  const found = remediations.find((r) => r.id === remediationId);
  if (!found) return { ...context, profile, check: null };

  const updates: Record<string, string> = { ...found.env };

  // Handle placeholders. Only spaces count as no value given.
  if (remediationId === "cloudflare-access") {
    const teamName = String(options.cfAccessTeamName || "").trim();
    const audience = String(options.cfAccessAud || "").trim();
    if (teamName) updates.CF_ACCESS_TEAM_NAME = teamName;
    if (audience) updates.CF_ACCESS_AUD = audience;
  } else if (remediationId === "trusted-origins" && options.publicOrigin) {
    updates.TRUSTED_ORIGINS = String(options.publicOrigin).trim();
  }
  // Round 6: a tmux namespace the settings file or the running environment
  // has (also a blank one) is never rewritten: it names the running sessions.
  if (settings.TMUX_SESSION_NAMESPACE !== undefined) delete updates.TMUX_SESSION_NAMESPACE;

  const check = { env, settings, updates, subject: remediationSubject(found.title) };
  return { ...context, profile, check };
}

export async function applyOnboardingRemediation(
  remediationId: string,
  options: ApplyOnboardingOptions = {},
  control: SettingsWriteControl = {},
): Promise<{
  success: boolean;
  applied: string[];
  report?: OnboardingDoctorResult;
}> {
  const { cwd, env, envFile, profile, check } = await planCheckAndWrite(
    () => planOnboardingRemediation(remediationId, options),
    control,
  );
  if (!check) {
    return { success: false, applied: [] };
  }

  const report = await runOnboardingDoctor({
    ...options,
    cwd,
    envFile,
    env,
    profile,
  });

  return {
    success: true,
    applied: Object.keys(check.updates),
    report,
  };
}

// ── The isolation switch command (scripts/isolation-on.ts) ────────────────
// The one write of the settings file that does not come from the page. It
// goes through the same read (readSettingsForWrite), check
// (settingsWriteRefusal, here with the unit's no-new-privileges fact) and
// write (writeEnvFileUpdates, which keeps the file's mode, owner and group)
// as Apply and every Setup fix, under the same lock. That lock is a promise
// chain inside one process: it orders the writes of one server, not a
// command-line process beside it (docs/plans/2026-12-14-isolation-switch-command.md).

/** What the isolation switch writes, and nothing else. */
export const ISOLATION_SWITCH_UPDATES: Readonly<Record<string, string>> = Object.freeze({
  DECKTERM_OS_ISOLATION: "1",
});

/** The switch changes no sign-in setting: the settings after it check
 *  sign-ins exactly as the settings file does now, so its words say "would
 *  leave sign-ins checked" (round 2: "checks sign-ins" would claim that
 *  isolation itself checks them). */
export const ISOLATION_SWITCH_SUBJECT: SettingsWriteSubject = {
  name: "per-user isolation (DECKTERM_OS_ISOLATION=1)",
  effect: "would leave sign-ins checked",
};

/** A refusal of the isolation switch: one plain sentence per line. */
export class IsolationSwitchRefusedError extends Error {
  readonly lines: string[];
  constructor(lines: string[]) {
    super(lines.join("\n"));
    this.name = "IsolationSwitchRefusedError";
    this.lines = lines;
  }
}

export type IsolationSwitchOutcome =
  /** source: where the 1 comes from (the settings file wins over env). */
  | { outcome: "already_on"; source: "settings_file" | "env" }
  | { outcome: "written"; settings: SettingsValues };

/**
 * Switches per-user isolation on in the settings file, or says it is on
 * already. Inside the lock: the settings are read strictly; when they (the
 * file over env) already set DECKTERM_OS_ISOLATION=1 nothing is checked or
 * written; otherwise refusals() runs with them (the checks that need the
 * database or the root helper) and any line it returns refuses the write
 * (IsolationSwitchRefusedError); then settingsWriteRefusal runs on the
 * settings after the write, and only then is the one line written, and only
 * when the file's text is still the text the checks read (EnvFileChangedError
 * otherwise: another writer changed it meanwhile). A file that cannot be read
 * refuses as Apply does (OnboardingApplyRefusedError).
 */
export async function switchIsolationOnInSettingsFile(options: {
  envFile: string;
  /** What the service gets besides the settings file (the unit's
   *  Environment= values and HOME); the file's values win over it. */
  env: NodeJS.ProcessEnv;
  noNewPrivileges: NoNewPrivsFact | null;
  /** fileValues: the settings file's own values (without env), so a
   *  refusal can say where a setting comes from. */
  refusals: (settings: SettingsValues, fileValues: Record<string, string>) => Promise<string[]>;
}): Promise<IsolationSwitchOutcome> {
  let result: IsolationSwitchOutcome = { outcome: "already_on", source: "settings_file" };
  await planCheckAndWrite(async () => {
    const { values: settings, content, fileValues } = await readSettingsForWrite({
      envFile: options.envFile,
      env: options.env,
    });
    if (settings.DECKTERM_OS_ISOLATION === "1") {
      result = {
        outcome: "already_on",
        source: fileValues.DECKTERM_OS_ISOLATION === "1" ? "settings_file" : "env",
      };
      return { envFile: options.envFile, check: null };
    }
    const lines = await options.refusals(settings, fileValues);
    if (lines.length > 0) throw new IsolationSwitchRefusedError(lines);
    result = {
      outcome: "written",
      settings: Object.assign(Object.create(null), settings, ISOLATION_SWITCH_UPDATES),
    };
    return {
      envFile: options.envFile,
      // The checks above took time (the root helper, the database): the
      // write is refused when the file is not the text they read.
      expectedText: content,
      check: {
        // The running server's settings are the unit's values with the
        // settings file over them, which is `settings`; the unit's values
        // alone would let a value the file overrides count as the running
        // server's and refuse a write that changes no sign-in setting.
        env: settings,
        settings,
        updates: { ...ISOLATION_SWITCH_UPDATES },
        subject: ISOLATION_SWITCH_SUBJECT,
        noNewPrivileges: options.noNewPrivileges,
      },
    };
  }, {});
  return result;
}
