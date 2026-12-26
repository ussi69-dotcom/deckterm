// One start-up configuration check (installer plan, slice 1:
// docs/plans/2026-12-12-first-run-and-installer.md).
//
// A pure function: it reads only the env object and bind address it is given,
// touches no file and no network, and returns every problem at once so an
// installer learns all missing settings from one start instead of one per
// restart. Start-up (backend/server.ts startOwnedWebServer) refuses when any
// problem has level "error" and prints warnings; backend/index.ts prints a
// StartupConfigError as plain lines without a stack trace.
//
// Checks that need the database or the launch broker (the isolation gates,
// the preflight integrity check, the port and state-folder locks) stay where
// they are in server.ts: they are not configuration and keep their own order.

import { normalizeAudienceList } from "./cloudflare-access-guards";
import { configuredBrowserBoundary } from "./services/browser-boundary";
import {
  hasExplicitLegacyDevActorMode,
  isEdgeProtectedTunnelMode,
} from "./services/foundation-actors";
import {
  NO_NEW_PRIVILEGES_ISOLATION,
  type NoNewPrivsFact,
} from "./no-new-privileges";
import { HOST_SERVICES_SOCKET_MAX_BYTES } from "./services/host-services-socket";
import { checkSettings, readChoiceSetting, settingRelationWarnings } from "./settings-check";
import {
  checkTmuxClient,
  tmuxClientFinding,
  tmuxClipboardFinding,
  tmuxSplitFinding,
  type TmuxClipboardFact,
  type TmuxFacts,
} from "./tmux-version";

type StartupEnv = Record<string, string | undefined>;

export type StartupProblem = {
  /** "error" refuses the start; "warning" is printed and the start goes on. */
  level: "error" | "warning";
  /** The setting to change. */
  key: string;
  /** What is wrong, in one plain sentence. */
  problem: string;
  /** What to do about it. */
  fix: string;
};

/**
 * Publish modes start-up accepts (DECKTERM_PUBLISH_MODE). The value is matched
 * exactly, as the rest of the server matches it; anything else is an unknown
 * mode. The mode says how the server is reached; who signs a visitor in is the
 * separate table SIGN_IN_SOURCES below.
 */
export const PUBLISH_MODES: Record<string, string> = {
  "": "not set; the same as local",
  local: "reached on this machine only",
  "cloudflare-access":
    "behind Cloudflare Tunnel; DeckTerm checks Cloudflare Access's signed token itself (CF_ACCESS_REQUIRED=1)",
  cloudflare: "older name of cloudflare-access, still accepted",
  "cloudflare-tunnel":
    "behind Cloudflare Tunnel; DeckTerm trusts the e-mail header the tunnel adds and refuses a request without one (single-tenant, loopback bind only)",
  nginx: "behind a TLS reverse proxy on the same machine",
  direct: "reached directly on its port",
};

/**
 * Where a visitor's identity can come from (backend/services/foundation-actors.ts
 * resolveActorFromAccessPayload). Outside development a configuration with
 * none of these answers 401 to every request, so start-up refuses it.
 */
export const SIGN_IN_SOURCES: ReadonlyArray<{
  id: string;
  settings: string;
  active(env: StartupEnv): boolean;
}> = [
  {
    // HTTP routes get a verified identity only through the Access middleware,
    // which is installed when CF_ACCESS_REQUIRED=1 (with team and audience,
    // both checked below), in any publish mode.
    id: "cloudflare-access",
    settings:
      "CF_ACCESS_REQUIRED=1 with CF_ACCESS_TEAM_NAME and CF_ACCESS_AUD, in publish mode cloudflare-access or with nginx or direct behind Cloudflare Access",
    active: (env) => env.CF_ACCESS_REQUIRED === "1",
  },
  {
    id: "cloudflare-tunnel",
    settings:
      "DECKTERM_PUBLISH_MODE=cloudflare-tunnel on a loopback bind, single-tenant only",
    active: (env) => isEdgeProtectedTunnelMode(env),
  },
  {
    // The anonymous development actor: development, CI and test runtimes only.
    id: "development",
    settings:
      "DECKTERM_RUNTIME_ENV=development (or CI/test); never on a real server",
    active: (env) => hasExplicitLegacyDevActorMode(env),
  },
  {
    // Company sign-in (docs/plans/2026-12-12-company-sign-in-oidc-design.md).
    // Its own refusals are in backend/services/oidc-config.ts, which
    // startOwnedWebServer runs next to this check; a complete configuration
    // starts.
    id: "oidc",
    settings:
      "DECKTERM_OIDC_REQUIRED=1 with the DECKTERM_OIDC_* values (Microsoft Entra ID), usually behind nginx",
    active: (env) => env.DECKTERM_OIDC_REQUIRED === "1",
  },
];

/** Loopback bind targets: only local processes can reach them. server.ts uses
 *  this same function for the preflight bind check. */
export function isLoopbackBindHost(host: string): boolean {
  const h = (host || "")
    .trim()
    .toLowerCase()
    .replace(/^\[|\]$/g, "");
  if (h === "localhost" || h === "::1" || h === "0:0:0:0:0:0:0:1") return true;
  // A numeric address in 127.0.0.0/8 only: a DNS name that merely starts
  // with "127." can point at a public interface.
  const octets = /^127\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(h);
  return Boolean(octets && octets.slice(1).every((part) => Number(part) <= 255));
}

/**
 * The mode as it may be printed. A misspelt mode is letters, hyphens and
 * spaces; anything else (a value pasted into the wrong setting) is not
 * echoed into the journal.
 */
export function shownMode(mode: string): string {
  return /^[A-Za-z][A-Za-z -]{0,31}$/.test(mode) ? `"${mode}"` : "(value not shown: it does not look like a mode name)";
}

/**
 * The bind host as it may be printed: one line of host-name or address
 * characters (letters, digits, dots, colons, hyphens, square brackets), at
 * most 255 of them. Anything else, such as a value that swallowed the next
 * lines of a settings file through an unclosed quote, is not echoed.
 */
export function shownHost(host: string): string {
  return /^[A-Za-z0-9.:[\]-]{1,255}$/.test(host) ? host : "(value not shown)";
}

/** The longest instance name, in characters (DECKTERM_INSTANCE_NAME). */
export const INSTANCE_NAME_MAX_CHARS = 32;

// Control characters (C0, DEL, C1), the invisible formatting marks that can
// reorder or hide text (bidi overrides, zero-width characters), the line and
// paragraph separators, and every other character Unicode lets a renderer
// draw as nothing (U+034F, Hangul fillers, variation selectors, tag
// characters; the set the agent title drops, agent-title.ts). A name with
// one of them could pass for another: "pr\u034Fod" looks like "prod".
const INSTANCE_NAME_REFUSED =
  /[\p{Cc}\p{Cf}\p{Cs}\p{Default_Ignorable_Code_Point}\u2028\u2029]/u;

/**
 * DECKTERM_INSTANCE_NAME: a short plain-text name of this instance ("dev",
 * "OVH", "Company") that the page shows in the toolbar and the browser tab
 * title, so that a command is not typed into the wrong server. Unset or empty:
 * no name and no problem (the page looks as before). The value is trimmed; a
 * value longer than INSTANCE_NAME_MAX_CHARS characters, one with a control or
 * invisible formatting character, or one made of spaces only gives no name
 * and a problem sentence, which never repeats the value. The server reads the
 * name through this function wherever it answers it (GET
 * /api/foundation/status); start-up prints the problem once.
 */
export function readInstanceName(env: StartupEnv): {
  name: string | null;
  problem: string | null;
} {
  const raw = env.DECKTERM_INSTANCE_NAME;
  if (raw === undefined || raw === "") return { name: null, problem: null };
  const name = raw.trim();
  if (!name) {
    return {
      name: null,
      problem: "DECKTERM_INSTANCE_NAME is set but holds only spaces, so no name is shown.",
    };
  }
  if (INSTANCE_NAME_REFUSED.test(name)) {
    return {
      name: null,
      problem:
        "DECKTERM_INSTANCE_NAME holds a control or invisible formatting character, so it is ignored (the value is not shown).",
    };
  }
  if (Array.from(name).length > INSTANCE_NAME_MAX_CHARS) {
    return {
      name: null,
      problem: `DECKTERM_INSTANCE_NAME is longer than ${INSTANCE_NAME_MAX_CHARS} characters, so it is ignored (the value is not shown).`,
    };
  }
  return { name, problem: null };
}

function validModesText(): string {
  return "local, cloudflare-access, cloudflare-tunnel, nginx, direct (cloudflare is the older name of cloudflare-access; empty means local)";
}

/**
 * The services of the host monitor (DECKTERM_HOST_SERVICES,
 * docs/plans/2026-12-25-host-monitor-services-design.md): values that are each
 * fine and do not fit together. They refuse the start, unlike the pairs of
 * settingRelationWarnings: whoever wrote "act" believes that it is on, so it is
 * not taken for "off" in silence. The socket's path is never shown.
 */
function hostServicesProblems(env: StartupEnv): StartupProblem[] {
  const problems: StartupProblem[] = [];
  const error = (key: string, problem: string, fix: string) =>
    problems.push({ level: "error", key, problem, fix });
  // A word that is refused by itself reads as "off", and is told by its own check.
  const services = readChoiceSetting(env, "DECKTERM_HOST_SERVICES");
  const monitor = readChoiceSetting(env, "DECKTERM_HOST_MONITOR");
  const place = (env.DECKTERM_HOST_SERVICES_SOCKET || "").trim();

  if (Buffer.byteLength(place) > HOST_SERVICES_SOCKET_MAX_BYTES) {
    error(
      "DECKTERM_HOST_SERVICES_SOCKET",
      `DECKTERM_HOST_SERVICES_SOCKET is longer than a socket's path can be (${HOST_SERVICES_SOCKET_MAX_BYTES} bytes).`,
      "Ask the host's operator for a shorter path, or remove the line to have no helper for services.",
    );
  }
  if (services === "example" && monitor !== "synthetic") {
    error(
      "DECKTERM_HOST_SERVICES",
      "DECKTERM_HOST_SERVICES is example, but DECKTERM_HOST_MONITOR is not synthetic: example services would stand beside real cards.",
      "Set DECKTERM_HOST_MONITOR to synthetic, or remove the line.",
    );
  }
  if (services === "preview" || services === "act") {
    if (place === "") {
      error(
        "DECKTERM_HOST_SERVICES_SOCKET",
        `DECKTERM_HOST_SERVICES is ${services}, but DECKTERM_HOST_SERVICES_SOCKET names no socket: there is nobody to ask.`,
        "Write the path that the host's operator gave, or set DECKTERM_HOST_SERVICES to off.",
      );
    }
    if (monitor !== "auto") {
      error(
        "DECKTERM_HOST_SERVICES",
        `DECKTERM_HOST_SERVICES is ${services}, but DECKTERM_HOST_MONITOR is not auto: real services need the monitor that counts what is read and that the host can pause.`,
        "Set DECKTERM_HOST_MONITOR to auto, or DECKTERM_HOST_SERVICES to off.",
      );
    }
  }
  return problems;
}

export function validateStartupConfig(
  env: StartupEnv,
  {
    host,
    port,
    tmux,
    tmuxClipboard,
    noNewPrivileges,
  }: {
    host: string;
    port: number;
    /** Whether the tmux program can refuse a program's clipboard read
     *  (askTmuxClipboardRefusal, S12b). Start-up gathers it beside `tmux`. */
    tmuxClipboard?: TmuxClipboardFact | null;
    /** What asking tmux found (installer plan slice 9). Start-up gathers it
     *  in backend/server.ts (gatherTmuxFacts) and passes it in, so this check
     *  stays pure; the doctors pass none and print their own tmux lines. */
    tmux?: TmuxFacts | null;
    /** Whether the service runs with no-new-privileges
     *  (backend/no-new-privileges.ts). Start-up passes its own flag when the
     *  broker check runs; the command-line doctor with --unit passes the
     *  unit's NoNewPrivileges property; none means not known. */
    noNewPrivileges?: NoNewPrivsFact | null;
  },
): StartupProblem[] {
  const problems: StartupProblem[] = [];
  const error = (key: string, problem: string, fix: string) =>
    problems.push({ level: "error", key, problem, fix });
  const warning = (key: string, problem: string, fix: string) =>
    problems.push({ level: "warning", key, problem, fix });

  const mode = env.DECKTERM_PUBLISH_MODE || "";
  const accessRequired = env.CF_ACCESS_REQUIRED === "1";
  const development = hasExplicitLegacyDevActorMode(env);
  const trustedOrigins = (env.TRUSTED_ORIGINS || "")
    .split(",")
    .map((origin) => origin.trim())
    .filter(Boolean);

  if (!Object.hasOwn(PUBLISH_MODES, mode)) {
    // The server matches the mode exactly, so a value that differs only by
    // case or spaces is not that mode; say so instead of leaving a guess.
    const tidy = mode.trim().toLowerCase();
    const near = tidy !== "" && tidy !== mode && Object.hasOwn(PUBLISH_MODES, tidy);
    error(
      "DECKTERM_PUBLISH_MODE",
      `Unknown publish mode ${shownMode(mode)}.${near ? ` Write it exactly as "${tidy}": lower case, no spaces.` : ""}`,
      `Set DECKTERM_PUBLISH_MODE to one of: ${validModesText()}.`,
    );
  }

  if (accessRequired && !(env.CF_ACCESS_TEAM_NAME || "").trim()) {
    error(
      "CF_ACCESS_TEAM_NAME",
      "CF_ACCESS_REQUIRED=1 but CF_ACCESS_TEAM_NAME is empty. Server-side JWT validation cannot run; refusing to start in a silently-unprotected state.",
      "Set CF_ACCESS_TEAM_NAME or unset CF_ACCESS_REQUIRED.",
    );
  }
  if (accessRequired && !(env.CF_ACCESS_AUD || "").trim()) {
    error(
      "CF_ACCESS_AUD",
      "CF_ACCESS_REQUIRED=1 but CF_ACCESS_AUD is empty. Server-side audience pinning cannot run; refusing to start in a silently-unprotected state.",
      "Set CF_ACCESS_AUD or unset CF_ACCESS_REQUIRED.",
    );
  } else if (accessRequired && normalizeAudienceList(env.CF_ACCESS_AUD).length === 0) {
    // Split at commas as the server splits it: with no audience left, the
    // server would not compare the token's audience at all.
    error(
      "CF_ACCESS_AUD",
      "CF_ACCESS_REQUIRED=1 but CF_ACCESS_AUD names no audience (only commas and spaces), so a token made for any application of the team would be accepted; refusing to start in a silently-unprotected state.",
      "Set CF_ACCESS_AUD to the Access application's audience tag or unset CF_ACCESS_REQUIRED.",
    );
  }

  // Exact origins only (the browser boundary's own rule, which throws).
  let originsValid = true;
  try {
    configuredBrowserBoundary({ ...env, HOST: host, PORT: String(port) });
  } catch (err) {
    originsValid = false;
    error(
      "TRUSTED_ORIGINS",
      err instanceof Error ? `${err.message}.` : "TRUSTED_ORIGINS is invalid.",
      "List exact origins such as https://deckterm.example.test, separated by commas, without paths or a trailing slash.",
    );
  }

  if (
    originsValid &&
    (accessRequired ||
      !["", "local"].includes(mode) ||
      !isLoopbackBindHost(host)) &&
    trustedOrigins.length === 0
  ) {
    error(
      "TRUSTED_ORIGINS",
      "Public and proxy modes require explicit TRUSTED_ORIGINS (CF_ACCESS_REQUIRED=1, a publish mode other than local, or a non-loopback HOST).",
      "Set TRUSTED_ORIGINS to the public address people open, for example https://deckterm.example.test.",
    );
  }

  if (
    !development &&
    isEdgeProtectedTunnelMode(env) &&
    !isLoopbackBindHost(host) &&
    env.DECKTERM_DANGEROUSLY_TRUST_PROXY_HEADERS !== "1"
  ) {
    error(
      "HOST",
      `DECKTERM_PUBLISH_MODE=cloudflare-tunnel refuses to bind non-loopback host ${shownHost(host)}: ` +
        "in tunnel mode identity is edge-asserted, so a public bind is only safe behind a trusted proxy.",
      "Bind a loopback address (HOST=127.0.0.1), or set DECKTERM_DANGEROUSLY_TRUST_PROXY_HEADERS=1 to accept the risk.",
    );
  }

  if (!SIGN_IN_SOURCES.some((source) => source.active(env))) {
    error(
      "DECKTERM_PUBLISH_MODE",
      `No sign-in source: outside development this configuration (publish mode ${shownMode(mode || "local")}) can sign nobody in, so every request would be refused with 401.`,
      `Configure a sign-in source: ${SIGN_IN_SOURCES.filter(
        (source) => source.id !== "development",
      )
        .map((source) => `${source.id}: ${source.settings}`)
        .join("; or ")}.`,
    );
  }

  if (env.DECKTERM_LEGACY_NO_BOOTSTRAP === "1" && !development) {
    warning(
      "DECKTERM_LEGACY_NO_BOOTSTRAP",
      "DECKTERM_LEGACY_NO_BOOTSTRAP=1 is set outside development, CI and tests, where it is ignored and grants nothing.",
      "Remove DECKTERM_LEGACY_NO_BOOTSTRAP from this server's settings.",
    );
  }

  // The instance name is optional decoration of the page: a value that does
  // not pass is ignored, never a reason to refuse the start.
  const instanceName = readInstanceName(env);
  if (instanceName.problem) {
    warning(
      "DECKTERM_INSTANCE_NAME",
      instanceName.problem,
      `Set DECKTERM_INSTANCE_NAME to a short plain name such as dev, OVH or Company: at most ${INSTANCE_NAME_MAX_CHARS} characters, no control characters; or remove it.`,
    );
  }

  // Isolation reaches the launch broker through sudo, which no-new-privileges
  // makes fail. This refusal comes before the broker handshake in server.ts,
  // so the plain reason is printed instead of "the broker self-check failed".
  // DECKTERM_OS_ISOLATION=1 is the switch (isOsIsolationEnabled in
  // services/foundation-authorization.ts, not imported here to keep this
  // module free of the foundation state). Isolation off: nothing here.
  if (env.DECKTERM_OS_ISOLATION === "1" && noNewPrivileges === "set") {
    error("DECKTERM_OS_ISOLATION", NO_NEW_PRIVILEGES_ISOLATION.problem, NO_NEW_PRIVILEGES_ISOLATION.fix);
  }

  // Checked settings (audit item R2, backend/settings-check.ts): every number
  // and choice setting with its bounds; a value that cannot be read refuses
  // instead of silently meaning "no limit" or "off".
  problems.push(...checkSettings(env));
  problems.push(...hostServicesProblems(env));
  // Settings that are each fine but do not fit together: warnings only
  // (limits S11: a per-person terminal cap above the server-wide one).
  problems.push(...settingRelationWarnings(env));

  // tmux (installer plan slice 9): below the minimum refuses; an unreadable
  // or silent tmux -V and a client/server version split are warnings; tmux
  // missing adds nothing here (start-up says what it said before).
  if (env.TMUX_BACKEND === "1" && tmux) {
    const client = checkTmuxClient(tmux.client);
    const finding = tmuxClientFinding(client);
    if (finding) problems.push({ ...finding, key: "PATH" });
    if (client.kind === "supported" || client.kind === "too_old") {
      const split = tmux.server ? tmuxSplitFinding(client.version, tmux.server) : null;
      if (split) problems.push({ ...split, key: "PATH" });
    }
    // S12b: a tmux without get-clipboard runs with set-clipboard external;
    // one warning says what that costs and how to get it back.
    const clipboard = tmuxClipboardFinding(tmuxClipboard);
    if (clipboard) problems.push({ ...clipboard, key: "PATH" });
  }

  return problems;
}

function problemLine(p: StartupProblem): string {
  return `- ${p.key}: ${p.problem} Fix: ${p.fix}`;
}

/** Plain lines for the start-up refusal; no stack, no source excerpt. */
export function formatStartupProblems(problems: StartupProblem[]): string {
  const count = problems.length;
  return [
    `DeckTerm did not start: ${count} configuration problem${count === 1 ? "" : "s"}. Fix ${count === 1 ? "it" : "them"} and start again.`,
    ...problems.map(problemLine),
  ].join("\n");
}

export function formatStartupWarnings(problems: StartupProblem[]): string {
  return problems.map((p) => `[config] warning: ${problemLine(p).slice(2)}`).join("\n");
}

/** A configuration refusal: backend/index.ts prints it without a stack trace. */
export class StartupConfigError extends Error {
  readonly problems: StartupProblem[];
  constructor(problems: StartupProblem[]) {
    super(formatStartupProblems(problems));
    this.name = "StartupConfigError";
    this.problems = problems;
  }
}
