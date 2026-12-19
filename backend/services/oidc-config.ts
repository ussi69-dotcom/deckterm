// Company sign-in (OpenID Connect with Microsoft Entra ID), slice O1:
// settings, start-up refusals and the client key
// (docs/plans/2026-12-12-company-sign-in-oidc-design.md sections 5.6, 6.2,
// 7, 8 and 10; docs/plans/2026-12-12-company-sign-in-oidc.md, 12.1).
//
// validateOidcConfig is a pure function of an environment object plus a
// small file-reading seam (OidcFileAccess) that tests replace. With
// DECKTERM_OIDC_REQUIRED unset (or 0) it returns at once: no problem, no
// configuration, no file read. Otherwise it reports every problem at once in
// the shape of the start-up check (backend/startup-config.ts), so start-up
// prints them as plain lines and exits.
//
// Secrets: the private key is read from the file named by
// DECKTERM_OIDC_CLIENT_KEY_FILE (never from the environment), checked without
// following a link, imported into a non-extractable WebCrypto key, and the
// byte buffers that held it are overwritten. No refusal text contains a key,
// file contents or a setting's value; only a path the administrator
// configured may be named, and an entry of DECKTERM_SIGNIN_GATE_ADDRESSES
// that is made of address characters (signin-limits.ts quotes nothing
// else). This module keeps no state of its own: the caller holds the
// returned configuration.

import { createHash, createPrivateKey, X509Certificate } from "node:crypto";
import {
  closeSync,
  constants as fsConstants,
  fstatSync,
  lstatSync,
  openSync,
  readSync,
  type Stats,
} from "node:fs";
import { isAbsolute } from "node:path";
import {
  hasExplicitLegacyDevActorMode,
  isEdgeProtectedTunnelMode,
} from "./foundation-actors";
import { isLoopbackBindHost, type StartupProblem } from "../startup-config";
import {
  parseSigninGateAddresses,
  SIGNIN_ATTEMPTS_PER_ADDRESS,
} from "./signin-limits";

type OidcEnv = Record<string, string | undefined>;

/**
 * True since the sign-in routes exist (slice O5b). While it was false, a
 * server started with DECKTERM_OIDC_REQUIRED=1 refused to start even with a
 * correct configuration, because it could sign nobody in.
 */
export const OIDC_SIGN_IN_READY = true;

/** The claim that identifies a person; version 1 uses Entra's object ID. */
export const OIDC_SUBJECT_CLAIM = "oid";

export const OIDC_SESSION_DEFAULTS = Object.freeze({
  maxHours: 12,
  idleMinutes: 120,
});
const SESSION_MAX_HOURS_RANGE = [1, 168] as const;
const SESSION_IDLE_MINUTES_MIN = 5;

/** The path the redirect URI must have (the callback route, slice O5). */
export const OIDC_CALLBACK_PATH = "/auth/callback";

const ENTRA_ORIGIN = "https://login.microsoftonline.com";
const MULTI_TENANT_NAMES = ["common", "organizations", "consumers"];
const LOWER_CASE_GUID =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const ANY_CASE_GUID =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const MIN_RSA_BITS = 2048;
/** Entra's limit for a redirect URI (Microsoft Learn, "Redirect URI restrictions"). */
const MAX_REDIRECT_URI_LENGTH = 256;
/** A PEM key or certificate is a few kilobytes; anything far larger is not one. */
const MAX_PEM_BYTES = 64 * 1024;

/** A PEM header line such as the one opening a PKCS#8 key; built from parts
 * so this file holds no literal key header. */
function pemBegin(label: string): string {
  return "-".repeat(5) + "BEGIN " + label + "-".repeat(5);
}

const PKCS8_CONVERSION =
  "openssl pkcs8 -topk8 -nocrypt -in <old key file> -out <new key file>";

// ── the file-reading seam ─────────────────────────────────────────────────

export type OidcFileStat = {
  isFile: boolean;
  isSymbolicLink: boolean;
  mode: number;
  uid: number;
  dev: number;
  ino: number;
  size: number;
};

export type OidcOpenFile = {
  /** fstat on the open handle. */
  stat(): OidcFileStat;
  /** Reads up to maxBytes from the start of the file. */
  read(maxBytes: number): Uint8Array;
  close(): void;
};

export type OidcFileAccess = {
  /** lstat (never follows a link); null when nothing is at the path. */
  lstat(path: string): OidcFileStat | null;
  /** Opens read-only without following a link; throws when it cannot. */
  openNoFollow(path: string): OidcOpenFile;
  /** The account DeckTerm runs as. */
  serviceUid(): number;
};

function toStat(info: Stats): OidcFileStat {
  return {
    isFile: info.isFile(),
    isSymbolicLink: info.isSymbolicLink(),
    mode: info.mode,
    uid: info.uid,
    dev: info.dev,
    ino: info.ino,
    size: info.size,
  };
}

/** The real file system (synchronous: it runs once, at start-up). */
export const nodeOidcFileAccess: OidcFileAccess = {
  lstat(path) {
    try {
      return toStat(lstatSync(path));
    } catch (err) {
      if ((err as { code?: string }).code === "ENOENT") return null;
      throw err;
    }
  },
  openNoFollow(path) {
    // O_NONBLOCK: lstat has already refused a FIFO; this keeps a FIFO swapped
    // in afterwards from blocking start-up (fstat then refuses it).
    const fd = openSync(
      path,
      fsConstants.O_RDONLY | fsConstants.O_NOFOLLOW | fsConstants.O_NONBLOCK,
    );
    return {
      stat: () => toStat(fstatSync(fd)),
      read(maxBytes) {
        const buffer = Buffer.alloc(maxBytes);
        let filled = 0;
        while (filled < maxBytes) {
          const count = readSync(fd, buffer, filled, maxBytes - filled, null);
          if (count === 0) break;
          filled += count;
        }
        return buffer.subarray(0, filled);
      },
      close: () => closeSync(fd),
    };
  },
  serviceUid: () => process.getuid?.() ?? -1,
};

// ── what the validator returns ────────────────────────────────────────────

export type OidcClientCredential = {
  /** RSA-PSS SHA-256 signing key for the client assertion (slice O2). Not
   * extractable: the key bytes cannot be read back out of it. */
  privateKey: CryptoKey;
  /** x5t#S256: base64url SHA-256 thumbprint of the certificate (public). */
  certificateThumbprintS256: string;
};

export type OidcConfig = Readonly<{
  profile: "entra";
  issuer: string;
  tenantId: string;
  clientId: string;
  redirectUri: string;
  subjectClaim: typeof OIDC_SUBJECT_CLAIM;
  sessionMaxHours: number;
  sessionIdleMinutes: number;
  /** True only when plain http is honoured (development or test, the flag). */
  devAllowHttp: boolean;
  /** Paths, kept for messages; the key itself is only in credential. */
  clientKeyFile: string;
  clientCertFile: string;
  credential: Readonly<OidcClientCredential>;
  /** design 5.6: sessions and login transactions carry it. */
  fingerprint: string;
  /** design 5.1: the canonical addresses of a gate's hosts in front of the
   * local proxy (DECKTERM_SIGNIN_GATE_ADDRESSES); empty when none is set.
   * The sign-in routes count attempts with this list, the one this check
   * accepted, so no second reading of the setting exists. Not part of the
   * fingerprint: changing it ends no sign-in. */
  signinGateAddresses: readonly string[];
}>;

export type OidcConfigResult = {
  problems: StartupProblem[];
  /** Set only when there is no error. */
  config: OidcConfig | null;
};

/** True when DECKTERM_OIDC_REQUIRED is set to anything but empty or 0. The
 * server calls the OIDC check only then. */
export function oidcSignInRequested(env: OidcEnv): boolean {
  const value = env.DECKTERM_OIDC_REQUIRED ?? "";
  return value !== "" && value !== "0";
}

/**
 * design 5.6: SHA-256 of issuer, tenant, client ID and subject-claim kind.
 * Anything else (redirect URI, files, session lengths) does not change it.
 */
export function oidcConfigFingerprint(parts: {
  issuer: string;
  tenantId: string;
  clientId: string;
  subjectClaim: string;
}): string {
  return createHash("sha256")
    .update(
      JSON.stringify([
        "deckterm-oidc-fingerprint-v1",
        parts.issuer,
        parts.tenantId,
        parts.clientId,
        parts.subjectClaim,
      ]),
    )
    .digest("hex");
}

// ── helpers ───────────────────────────────────────────────────────────────

function trimmed(env: OidcEnv, key: string): string {
  return (env[key] ?? "").trim();
}

function parseUrl(value: string): URL | null {
  try {
    return new URL(value);
  } catch {
    return null;
  }
}

function trustedOriginList(env: OidcEnv): string[] {
  const origins: string[] = [];
  for (const entry of (env.TRUSTED_ORIGINS || "").split(",")) {
    const parsed = parseUrl(entry.trim());
    // Invalid entries are the start-up check's to report (TRUSTED_ORIGINS).
    if (parsed && ["http:", "https:"].includes(parsed.protocol)) {
      origins.push(parsed.origin);
    }
  }
  return origins;
}

/** decodeURIComponent that returns null for a malformed escape (a lone
 * "%E0", say) instead of throwing. */
function decodedPathSegment(segment: string): string | null {
  try {
    return decodeURIComponent(segment);
  } catch {
    return null;
  }
}

function parseWholeNumber(value: string): number | null {
  return /^[0-9]{1,6}$/.test(value) ? Number(value) : null;
}

type PemBlock = { label: string; der: Buffer };

function pemBlocks(text: string): PemBlock[] {
  const blocks: PemBlock[] = [];
  const pattern =
    /-----BEGIN ([A-Z0-9 ]+)-----([A-Za-z0-9+/=\s]*?)-----END \1-----/g;
  for (const match of text.matchAll(pattern)) {
    blocks.push({ label: match[1], der: Buffer.from(match[2], "base64") });
  }
  return blocks;
}

function errorCode(err: unknown): string {
  const code = (err as { code?: unknown })?.code;
  return typeof code === "string" && /^[A-Z0-9_]{2,20}$/.test(code)
    ? code
    : "unknown error";
}

type FileRule = { secret: boolean };

/**
 * Reads one configured file the way the bootstrap token file is read
 * (foundation-state.ts): lstat first, a link or anything but a regular file
 * is refused, then open without following a link and check the open file
 * itself (still the same regular file; for the key: owned by the service
 * account, no access for group or others). Returns the bytes or a problem.
 */
function readCheckedFile(
  files: OidcFileAccess,
  key: string,
  path: string,
  rule: FileRule,
): { bytes: Buffer } | { problem: Omit<StartupProblem, "level" | "key"> } {
  const what = rule.secret ? "private key file" : "certificate file";
  const refuse = (problem: string, fix: string) => ({ problem: { problem, fix } });
  if (!isAbsolute(path)) {
    return refuse(
      `${key} must be an absolute path; it is relative, so it would depend on the folder DeckTerm starts in.`,
      `Set ${key} to the full path of the ${what}, starting with /.`,
    );
  }
  let entry: OidcFileStat | null;
  try {
    entry = files.lstat(path);
  } catch (err) {
    return refuse(
      `The ${what} ${path} (${key}) cannot be checked (${errorCode(err)}).`,
      "Make the file and its folders readable by the account DeckTerm runs as.",
    );
  }
  if (!entry) {
    return refuse(
      `The ${what} ${path} (${key}) does not exist.`,
      rule.secret
        ? `Create the key and certificate as the administrator guide describes, or correct ${key}.`
        : `Put the certificate there, or correct ${key}.`,
    );
  }
  if (entry.isSymbolicLink) {
    return refuse(
      `The ${what} ${path} (${key}) is a symbolic link; DeckTerm never follows a link for this file.`,
      `Point ${key} at the real file.`,
    );
  }
  if (!entry.isFile) {
    return refuse(
      `The ${what} ${path} (${key}) is not a regular file.`,
      `Point ${key} at a regular file.`,
    );
  }
  let handle: OidcOpenFile;
  try {
    handle = files.openNoFollow(path);
  } catch (err) {
    return refuse(
      `The ${what} ${path} (${key}) could not be opened without following a link (${errorCode(err)}); it may have been replaced while DeckTerm checked it.`,
      `Make ${path} a regular file readable by the account DeckTerm runs as, then start again.`,
    );
  }
  // Everything after a successful open runs inside inspect(); an error from
  // stat, read or close (EIO, say) becomes one problem line, and the one
  // buffer the read handed out is wiped on every path but success (the
  // caller wipes it then).
  const inspect = (): { bytes: Buffer } | { problem: Omit<StartupProblem, "level" | "key"> } => {
    const opened = handle.stat();
    if (!opened.isFile || opened.dev !== entry.dev || opened.ino !== entry.ino) {
      return refuse(
        `The ${what} ${path} (${key}) changed while DeckTerm checked it.`,
        "Leave the file in place and start again.",
      );
    }
    if (rule.secret) {
      if (opened.uid !== files.serviceUid()) {
        return refuse(
          `The private key file ${path} (${key}) is not owned by the account DeckTerm runs as.`,
          `Make the service account the owner of ${path} (chown).`,
        );
      }
      if ((opened.mode & 0o077) !== 0) {
        return refuse(
          `The private key file ${path} (${key}) can be read or written by group or others.`,
          `Run chmod 600 ${path}.`,
        );
      }
    }
    if (opened.size === 0 || opened.size > MAX_PEM_BYTES) {
      return refuse(
        `The ${what} ${path} (${key}) is ${opened.size === 0 ? "empty" : "too large"} to be a PEM ${rule.secret ? "key" : "certificate"}.`,
        `Point ${key} at the PEM file made as the administrator guide describes.`,
      );
    }
    const raw = handle.read(opened.size);
    // A view on the same memory, not a copy: wiping it wipes what was read.
    return { bytes: Buffer.from(raw.buffer, raw.byteOffset, raw.byteLength) };
  };
  let outcome: ReturnType<typeof inspect> | null = null;
  let failed: unknown = null;
  let didFail = false;
  try {
    outcome = inspect();
  } catch (err) {
    didFail = true;
    failed = err;
  }
  try {
    handle.close();
  } catch (err) {
    if (!didFail) failed = err;
    didFail = true;
  }
  if (didFail || !outcome) {
    if (outcome && "bytes" in outcome) outcome.bytes.fill(0);
    return refuse(
      `The ${what} ${path} (${key}) could not be read (${errorCode(failed)}).`,
      `Check that ${path} is a readable regular file on a working disk, then start again.`,
    );
  }
  return outcome;
}

/** Imports the key; the PEM text never appears in a message. */
async function importClientKey(
  bytes: Buffer,
  path: string,
): Promise<{ key: CryptoKey; der: Buffer } | { problem: string; fix: string }> {
  const text = bytes.toString("latin1");
  const key = "DECKTERM_OIDC_CLIENT_KEY_FILE";
  if (text.includes(pemBegin("RSA PRIVATE KEY"))) {
    return {
      problem: `The private key file ${path} (${key}) holds an RSA key in the old PKCS#1 form (BEGIN RSA PRIVATE KEY); DeckTerm reads PKCS#8 (BEGIN PRIVATE KEY).`,
      fix: `Convert it once with: ${PKCS8_CONVERSION}, then point ${key} at the new file.`,
    };
  }
  if (text.includes(pemBegin("ENCRYPTED PRIVATE KEY"))) {
    return {
      problem: `The private key file ${path} (${key}) is protected by a pass phrase, which DeckTerm cannot ask for at start-up.`,
      fix: `Write an unencrypted PKCS#8 copy with: ${PKCS8_CONVERSION}, keep it at mode 600, and point ${key} at it.`,
    };
  }
  const blocks = pemBlocks(text).filter((block) => block.label === "PRIVATE KEY");
  if (blocks.length !== 1) {
    for (const block of blocks) block.der.fill(0);
    return {
      problem: `The private key file ${path} (${key}) does not hold exactly one PEM private key (BEGIN PRIVATE KEY).`,
      fix: `Point ${key} at the key made with the administrator guide's openssl command.`,
    };
  }
  const der = blocks[0].der;
  let imported: CryptoKey;
  try {
    imported = await crypto.subtle.importKey(
      "pkcs8",
      der as Uint8Array<ArrayBuffer>,
      { name: "RSA-PSS", hash: "SHA-256" },
      false,
      ["sign"],
    );
  } catch {
    der.fill(0);
    return {
      problem: `The private key file ${path} (${key}) does not hold an RSA private key DeckTerm can use.`,
      fix: "Make an RSA key of at least 2048 bits with the administrator guide's openssl command.",
    };
  }
  const bits = (imported.algorithm as RsaHashedKeyAlgorithm).modulusLength;
  if (!(bits >= MIN_RSA_BITS)) {
    der.fill(0);
    return {
      problem: `The private key in ${path} (${key}) is shorter than ${MIN_RSA_BITS} bits, which Microsoft Entra ID does not accept.`,
      fix: "Make a new RSA key of at least 2048 bits (the guide uses 3072) and upload its certificate again.",
    };
  }
  return { key: imported, der };
}

// ── the validator ─────────────────────────────────────────────────────────

/**
 * Checks every company sign-in setting and reads the key and certificate.
 * Pure apart from the file seam; never throws for a configuration problem.
 */
export async function validateOidcConfig(
  env: OidcEnv,
  { files = nodeOidcFileAccess }: { files?: OidcFileAccess } = {},
): Promise<OidcConfigResult> {
  if (!oidcSignInRequested(env)) return { problems: [], config: null };

  const problems: StartupProblem[] = [];
  const error = (key: string, problem: string, fix: string) =>
    problems.push({ level: "error", key, problem, fix });
  const warning = (key: string, problem: string, fix: string) =>
    problems.push({ level: "warning", key, problem, fix });

  if (env.DECKTERM_OIDC_REQUIRED !== "1") {
    error(
      "DECKTERM_OIDC_REQUIRED",
      "DECKTERM_OIDC_REQUIRED has a value other than 1, so it is unclear whether company sign-in is meant to be on.",
      "Set DECKTERM_OIDC_REQUIRED=1 to switch company sign-in on, or remove it to leave it off.",
    );
    return { problems, config: null };
  }

  // ── combinations design section 7 refuses ──
  if (env.CF_ACCESS_REQUIRED === "1") {
    error(
      "CF_ACCESS_REQUIRED",
      "Company sign-in (DECKTERM_OIDC_REQUIRED=1) and Cloudflare Access (CF_ACCESS_REQUIRED=1) are both switched on; one DeckTerm uses exactly one sign-in method.",
      "Remove CF_ACCESS_REQUIRED (or set it to 0) on this server, or remove DECKTERM_OIDC_REQUIRED.",
    );
  }
  if (isEdgeProtectedTunnelMode(env)) {
    error(
      "DECKTERM_PUBLISH_MODE",
      "DECKTERM_PUBLISH_MODE=cloudflare-tunnel trusts an unverified e-mail header from the tunnel and cannot be combined with company sign-in.",
      "Use DECKTERM_PUBLISH_MODE=nginx behind a TLS reverse proxy (or direct), or remove DECKTERM_OIDC_REQUIRED.",
    );
  }
  if (env.DECKTERM_LEGACY_NO_BOOTSTRAP === "1") {
    error(
      "DECKTERM_LEGACY_NO_BOOTSTRAP",
      "DECKTERM_LEGACY_NO_BOOTSTRAP=1 turns permission checks into allow in development and is never allowed with company sign-in.",
      "Remove DECKTERM_LEGACY_NO_BOOTSTRAP from this server's settings.",
    );
  }
  if (trimmed(env, "DECKTERM_BOOTSTRAP_ADMIN_EMAIL")) {
    error(
      "DECKTERM_BOOTSTRAP_ADMIN_EMAIL",
      "DECKTERM_BOOTSTRAP_ADMIN_EMAIL would make an e-mail address the key to the owner role; with company sign-in the first owner is made only with the one-time setup token.",
      "Remove DECKTERM_BOOTSTRAP_ADMIN_EMAIL; the first person to sign in becomes the owner with the setup token (bun run scripts/setup-token.ts).",
    );
  }
  for (const secretKey of ["DECKTERM_OIDC_CLIENT_SECRET", "DECKTERM_OIDC_CLIENT_SECRET_FILE"]) {
    if (trimmed(env, secretKey)) {
      error(
        secretKey,
        `${secretKey} is set, but DeckTerm signs in to Entra only with a certificate; a client secret in the environment would also be inherited by every process DeckTerm starts.`,
        `Remove ${secretKey} from this server's settings (and delete the secret in the app registration); use DECKTERM_OIDC_CLIENT_KEY_FILE and DECKTERM_OIDC_CLIENT_CERT_FILE.`,
      );
    }
  }
  const profile = trimmed(env, "DECKTERM_OIDC_PROFILE");
  if (profile !== "" && profile !== "entra") {
    error(
      "DECKTERM_OIDC_PROFILE",
      "DECKTERM_OIDC_PROFILE names a sign-in profile this version does not have; only Microsoft Entra ID (entra) is supported.",
      "Set DECKTERM_OIDC_PROFILE=entra or remove it (entra is the default).",
    );
  }
  const trustedOrigins = trustedOriginList(env);
  if (!trimmed(env, "TRUSTED_ORIGINS")) {
    error(
      "TRUSTED_ORIGINS",
      "Company sign-in needs TRUSTED_ORIGINS: the redirect URI must belong to an origin listed there.",
      "Set TRUSTED_ORIGINS to the public address people open, for example https://deckterm.example.test.",
    );
  } else if (trustedOrigins.length === 0) {
    error(
      "TRUSTED_ORIGINS",
      "TRUSTED_ORIGINS holds no usable http or https origin, so the redirect URI cannot belong to one.",
      "Set TRUSTED_ORIGINS to the public address people open, for example https://deckterm.example.test.",
    );
  }

  // ── where sign-in attempts are counted (design 5.1) ──
  // DeckTerm does not terminate TLS itself, so a real server always has a
  // proxy in front. Outside nginx mode the sign-in routes count attempts
  // against the connection's peer (signin-limits.ts), which is then that
  // proxy: everyone shares one allowance, and nothing would say so. A
  // warning and not a refusal: sign-in itself works, only the limit is
  // shared. Not in development, CI or tests; not for cloudflare-tunnel,
  // refused above.
  const development = hasExplicitLegacyDevActorMode(env);
  if (
    env.DECKTERM_PUBLISH_MODE !== "nginx" &&
    !development &&
    !isEdgeProtectedTunnelMode(env)
  ) {
    warning(
      "DECKTERM_PUBLISH_MODE",
      `Outside nginx mode DeckTerm counts sign-in attempts against the address that connects to it; behind a proxy that address is the proxy's, so everyone shares one allowance of ${SIGNIN_ATTEMPTS_PER_ADDRESS} sign-in attempts a minute.`,
      "Put DeckTerm behind a TLS reverse proxy on this server that sends X-Forwarded-For, and set DECKTERM_PUBLISH_MODE=nginx (install guide, section 8.5).",
    );
  }

  // ── a gate in front of the local proxy (design 5.1) ──
  // Malformed refuses: a list that silently dropped an entry would put the
  // whole company back into one allowance without anyone noticing. Outside
  // nginx mode the list does nothing, because X-Forwarded-For is read only
  // from the local proxy; that is worth a warning, not a refusal.
  const gate = parseSigninGateAddresses(env.DECKTERM_SIGNIN_GATE_ADDRESSES);
  for (const problem of gate.problems) {
    error(
      "DECKTERM_SIGNIN_GATE_ADDRESSES",
      problem,
      "List the exact IP addresses of the gate's hosts in front of the local TLS proxy, separated by commas (for example 192.0.2.10,2001:db8::10), or remove DECKTERM_SIGNIN_GATE_ADDRESSES.",
    );
  }
  if (gate.addresses.length > 0 && env.DECKTERM_PUBLISH_MODE !== "nginx") {
    warning(
      "DECKTERM_SIGNIN_GATE_ADDRESSES",
      "DECKTERM_SIGNIN_GATE_ADDRESSES is ignored: the gate's addresses are looked for only in the X-Forwarded-For header of nginx mode.",
      "Remove DECKTERM_SIGNIN_GATE_ADDRESSES, or keep it for when this server moves to nginx mode.",
    );
  }

  // ── plain http (design 7): development or test AND loopback AND the flag ──
  const devFlag = env.DECKTERM_OIDC_DEV_ALLOW_HTTP ?? "";
  if (!["", "0", "1"].includes(devFlag)) {
    error(
      "DECKTERM_OIDC_DEV_ALLOW_HTTP",
      "DECKTERM_OIDC_DEV_ALLOW_HTTP has a value other than 1.",
      "Remove DECKTERM_OIDC_DEV_ALLOW_HTTP (it is only for a development test issuer), or set it to 1 in development.",
    );
  } else if (devFlag === "1" && !development) {
    warning(
      "DECKTERM_OIDC_DEV_ALLOW_HTTP",
      "DECKTERM_OIDC_DEV_ALLOW_HTTP=1 is set outside development, CI and tests, where it is ignored: plain http stays refused.",
      "Remove DECKTERM_OIDC_DEV_ALLOW_HTTP from this server's settings.",
    );
  }
  const devAllowHttp = devFlag === "1" && development;
  const plainHttpAllowed = (url: URL) =>
    devAllowHttp && isLoopbackBindHost(url.hostname);
  const httpFix =
    "Use https. Plain http is accepted only for a development test issuer on a loopback address, with DECKTERM_OIDC_DEV_ALLOW_HTTP=1 in a development or test runtime.";

  // ── identifiers ──
  const tenantId = trimmed(env, "DECKTERM_OIDC_TENANT_ID");
  let tenantValid = false;
  if (!tenantId) {
    error(
      "DECKTERM_OIDC_TENANT_ID",
      "DECKTERM_OIDC_TENANT_ID is empty; DeckTerm must be pinned to the company's one Entra directory.",
      "Set DECKTERM_OIDC_TENANT_ID to the Directory (tenant) ID from the company's administrator.",
    );
  } else if (MULTI_TENANT_NAMES.includes(tenantId.toLowerCase())) {
    error(
      "DECKTERM_OIDC_TENANT_ID",
      "DECKTERM_OIDC_TENANT_ID names a multi-tenant endpoint (common, organizations or consumers), which would let accounts from any directory in.",
      "Set DECKTERM_OIDC_TENANT_ID to the company's Directory (tenant) ID, a GUID.",
    );
  } else if (!LOWER_CASE_GUID.test(tenantId)) {
    error(
      "DECKTERM_OIDC_TENANT_ID",
      "DECKTERM_OIDC_TENANT_ID is not a GUID written in lower case (the form Entra puts in its tokens).",
      "Set DECKTERM_OIDC_TENANT_ID to the Directory (tenant) ID, for example 00000000-0000-0000-0000-000000000000, in lower case.",
    );
  } else {
    tenantValid = true;
  }
  const clientId = trimmed(env, "DECKTERM_OIDC_CLIENT_ID");
  if (!clientId) {
    error(
      "DECKTERM_OIDC_CLIENT_ID",
      "DECKTERM_OIDC_CLIENT_ID is empty.",
      "Set DECKTERM_OIDC_CLIENT_ID to the Application (client) ID of the app registration.",
    );
  } else if (!LOWER_CASE_GUID.test(clientId)) {
    error(
      "DECKTERM_OIDC_CLIENT_ID",
      "DECKTERM_OIDC_CLIENT_ID is not a GUID written in lower case (the form Entra puts in its tokens).",
      "Set DECKTERM_OIDC_CLIENT_ID to the Application (client) ID, in lower case.",
    );
  }

  // ── issuer: tenant pinning (design 6.2); parsed, then compared exactly ──
  const issuer = env.DECKTERM_OIDC_ISSUER ?? "";
  const issuerFix =
    "Set DECKTERM_OIDC_ISSUER to exactly https://login.microsoftonline.com/<DECKTERM_OIDC_TENANT_ID>/v2.0.";
  if (!issuer.trim()) {
    error("DECKTERM_OIDC_ISSUER", "DECKTERM_OIDC_ISSUER is empty.", issuerFix);
  } else {
    const url = parseUrl(issuer);
    const tenantSegment = url ? url.pathname.split("/")[1] ?? "" : "";
    const decodedTenant = decodedPathSegment(tenantSegment);
    if (!url) {
      error("DECKTERM_OIDC_ISSUER", "DECKTERM_OIDC_ISSUER is not a URL.", issuerFix);
    } else if (decodedTenant === null) {
      error(
        "DECKTERM_OIDC_ISSUER",
        "DECKTERM_OIDC_ISSUER contains a malformed percent escape in its tenant part.",
        issuerFix,
      );
    } else if (MULTI_TENANT_NAMES.includes(decodedTenant.toLowerCase())) {
      error(
        "DECKTERM_OIDC_ISSUER",
        "DECKTERM_OIDC_ISSUER is a multi-tenant issuer (common, organizations or consumers), which would let accounts from any directory in.",
        issuerFix,
      );
    } else if (url.protocol === "http:" && !plainHttpAllowed(url)) {
      error("DECKTERM_OIDC_ISSUER", "DECKTERM_OIDC_ISSUER uses plain http.", httpFix);
    } else if (url.protocol !== "https:" && url.protocol !== "http:") {
      error("DECKTERM_OIDC_ISSUER", "DECKTERM_OIDC_ISSUER is not an https address.", issuerFix);
    } else if (
      tenantValid &&
      ANY_CASE_GUID.test(tenantSegment) &&
      tenantSegment.toLowerCase() !== tenantId
    ) {
      error(
        "DECKTERM_OIDC_ISSUER",
        "The tenant in DECKTERM_OIDC_ISSUER differs from DECKTERM_OIDC_TENANT_ID.",
        issuerFix,
      );
    } else if (tenantValid) {
      // The single-tenant Entra form, or (development only) the same path on
      // a loopback test issuer. Comparing the raw text with the canonical
      // form refuses another host or port, an extra path or trailing slash,
      // user info, a query or fragment, upper case and a trailing dot.
      const expected =
        url.protocol === "http:"
          ? `http://${url.host}/${tenantId}/v2.0`
          : `${ENTRA_ORIGIN}/${tenantId}/v2.0`;
      if (issuer !== expected || url.username || url.password) {
        error(
          "DECKTERM_OIDC_ISSUER",
          "DECKTERM_OIDC_ISSUER is not exactly the single-tenant Microsoft Entra issuer: another host or port, an extra path or slash, user info, a query, upper case or a trailing dot are all refused.",
          issuerFix,
        );
      }
    }
  }

  // ── redirect URI: from configuration only; its origin must be trusted ──
  const redirectUri = env.DECKTERM_OIDC_REDIRECT_URI ?? "";
  const redirectFix = `Set DECKTERM_OIDC_REDIRECT_URI to exactly <public origin>${OIDC_CALLBACK_PATH}, for example https://deckterm.example.test${OIDC_CALLBACK_PATH}, using an origin listed in TRUSTED_ORIGINS.`;
  let redirectTrusted = false;
  if (!redirectUri.trim()) {
    error("DECKTERM_OIDC_REDIRECT_URI", "DECKTERM_OIDC_REDIRECT_URI is empty.", redirectFix);
  } else if (redirectUri.length > MAX_REDIRECT_URI_LENGTH) {
    error(
      "DECKTERM_OIDC_REDIRECT_URI",
      `DECKTERM_OIDC_REDIRECT_URI is ${redirectUri.length} characters long; Microsoft Entra ID accepts at most ${MAX_REDIRECT_URI_LENGTH}.`,
      "Use a shorter public host name for DeckTerm.",
    );
  } else {
    const url = parseUrl(redirectUri);
    if (!url) {
      error("DECKTERM_OIDC_REDIRECT_URI", "DECKTERM_OIDC_REDIRECT_URI is not a URL.", redirectFix);
    } else if (url.protocol === "http:" && !plainHttpAllowed(url)) {
      error("DECKTERM_OIDC_REDIRECT_URI", "DECKTERM_OIDC_REDIRECT_URI uses plain http.", httpFix);
    } else if (url.protocol !== "https:" && url.protocol !== "http:") {
      error("DECKTERM_OIDC_REDIRECT_URI", "DECKTERM_OIDC_REDIRECT_URI is not an https address.", redirectFix);
    } else if (
      redirectUri !== `${url.origin}${OIDC_CALLBACK_PATH}` ||
      url.username ||
      url.password
    ) {
      error(
        "DECKTERM_OIDC_REDIRECT_URI",
        `DECKTERM_OIDC_REDIRECT_URI is not exactly an origin followed by ${OIDC_CALLBACK_PATH}: another path, user info, a query, a fragment or upper case are refused.`,
        redirectFix,
      );
    } else if (!trustedOrigins.includes(url.origin)) {
      // Checked whatever the list holds. With an empty list the
      // TRUSTED_ORIGINS refusal above already stops start-up, so this line
      // would only repeat it.
      if (trustedOrigins.length > 0) {
        error(
          "DECKTERM_OIDC_REDIRECT_URI",
          "The origin of DECKTERM_OIDC_REDIRECT_URI is not listed in TRUSTED_ORIGINS.",
          "Add that origin to TRUSTED_ORIGINS, or correct DECKTERM_OIDC_REDIRECT_URI.",
        );
      }
    } else {
      redirectTrusted = true;
    }
  }

  // ── session lengths (design 5.3) ──
  let sessionMaxHours: number = OIDC_SESSION_DEFAULTS.maxHours;
  const maxHoursText = trimmed(env, "DECKTERM_SESSION_MAX_HOURS");
  if (maxHoursText) {
    const value = parseWholeNumber(maxHoursText);
    if (value === null || value < SESSION_MAX_HOURS_RANGE[0] || value > SESSION_MAX_HOURS_RANGE[1]) {
      error(
        "DECKTERM_SESSION_MAX_HOURS",
        `DECKTERM_SESSION_MAX_HOURS must be a whole number of hours from ${SESSION_MAX_HOURS_RANGE[0]} to ${SESSION_MAX_HOURS_RANGE[1]}.`,
        `Set it in that range, or remove it for the default of ${OIDC_SESSION_DEFAULTS.maxHours}.`,
      );
    } else {
      sessionMaxHours = value;
    }
  }
  let sessionIdleMinutes: number = OIDC_SESSION_DEFAULTS.idleMinutes;
  const idleText = trimmed(env, "DECKTERM_SESSION_IDLE_MINUTES");
  if (idleText) {
    const value = parseWholeNumber(idleText);
    if (value === null || value < SESSION_IDLE_MINUTES_MIN) {
      error(
        "DECKTERM_SESSION_IDLE_MINUTES",
        `DECKTERM_SESSION_IDLE_MINUTES must be a whole number of minutes, at least ${SESSION_IDLE_MINUTES_MIN}.`,
        `Set it to ${SESSION_IDLE_MINUTES_MIN} or more, or remove it for the default of ${OIDC_SESSION_DEFAULTS.idleMinutes}.`,
      );
    } else {
      sessionIdleMinutes = value;
    }
  }
  if (sessionIdleMinutes > sessionMaxHours * 60) {
    error(
      "DECKTERM_SESSION_IDLE_MINUTES",
      "DECKTERM_SESSION_IDLE_MINUTES is longer than the whole session (DECKTERM_SESSION_MAX_HOURS).",
      "Make the idle time shorter than DECKTERM_SESSION_MAX_HOURS, or remove one of them for its default.",
    );
  }

  // ── the key and the certificate (design 8) ──
  const keyFile = trimmed(env, "DECKTERM_OIDC_CLIENT_KEY_FILE");
  const certFile = trimmed(env, "DECKTERM_OIDC_CLIENT_CERT_FILE");
  if (!keyFile) {
    error(
      "DECKTERM_OIDC_CLIENT_KEY_FILE",
      "DECKTERM_OIDC_CLIENT_KEY_FILE is empty; DeckTerm signs in to Entra with a certificate and needs its private key file.",
      "Set DECKTERM_OIDC_CLIENT_KEY_FILE to the full path of the private key (mode 600, owned by the service account).",
    );
  }
  if (!certFile) {
    error(
      "DECKTERM_OIDC_CLIENT_CERT_FILE",
      "DECKTERM_OIDC_CLIENT_CERT_FILE is empty; DeckTerm needs the certificate uploaded to the app registration.",
      "Set DECKTERM_OIDC_CLIENT_CERT_FILE to the full path of the certificate file.",
    );
  }

  let keyDer: Buffer | null = null;
  let clientKey: CryptoKey | null = null;
  if (keyFile) {
    const read = readCheckedFile(files, "DECKTERM_OIDC_CLIENT_KEY_FILE", keyFile, { secret: true });
    if ("problem" in read) {
      error("DECKTERM_OIDC_CLIENT_KEY_FILE", read.problem.problem, read.problem.fix);
    } else {
      try {
        const imported = await importClientKey(read.bytes, keyFile);
        if ("problem" in imported) {
          error("DECKTERM_OIDC_CLIENT_KEY_FILE", imported.problem, imported.fix);
        } else {
          clientKey = imported.key;
          keyDer = imported.der;
        }
      } finally {
        read.bytes.fill(0);
      }
    }
  }

  let thumbprint: string | null = null;
  try {
    if (certFile) {
      const read = readCheckedFile(files, "DECKTERM_OIDC_CLIENT_CERT_FILE", certFile, { secret: false });
      if ("problem" in read) {
        error("DECKTERM_OIDC_CLIENT_CERT_FILE", read.problem.problem, read.problem.fix);
      } else {
        const text = read.bytes.toString("latin1");
        read.bytes.fill(0);
        const all = pemBlocks(text);
        const beginLines = text.match(/-----BEGIN /g)?.length ?? 0;
        const blocks = all.filter((block) => block.label === "CERTIFICATE");
        // Exactly one PEM block, and it is the certificate: a private key (of
        // any kind) here would sit under the certificate file's looser mode.
        const onlyCertificate =
          all.length === 1 && blocks.length === 1 && beginLines === 1;
        for (const block of all) if (block.label !== "CERTIFICATE") block.der.fill(0);
        let certificate: X509Certificate | null = null;
        const otherBlocks = beginLines > 1 || (all.length > 0 && !onlyCertificate);
        if (otherBlocks) {
          error(
            "DECKTERM_OIDC_CLIENT_CERT_FILE",
            `The certificate file ${certFile} (DECKTERM_OIDC_CLIENT_CERT_FILE) must hold only the certificate: one BEGIN CERTIFICATE block and nothing else, but it holds another PEM block.`,
            "Keep only the certificate in this file; the private key belongs only in DECKTERM_OIDC_CLIENT_KEY_FILE (mode 600). If the key was in this file, make a new key and certificate.",
          );
        } else if (blocks.length === 1) {
          try {
            certificate = new X509Certificate(blocks[0].der);
          } catch {
            certificate = null;
          }
        }
        if (otherBlocks) {
          // Refused above, with its own line.
        } else if (!certificate) {
          error(
            "DECKTERM_OIDC_CLIENT_CERT_FILE",
            `The certificate file ${certFile} (DECKTERM_OIDC_CLIENT_CERT_FILE) does not hold exactly one readable PEM certificate (BEGIN CERTIFICATE).`,
            "Point DECKTERM_OIDC_CLIENT_CERT_FILE at the certificate made with the administrator guide's openssl command.",
          );
        } else {
          thumbprint = createHash("sha256").update(blocks[0].der).digest("base64url");
          if (keyDer) {
            let belongs = false;
            try {
              belongs = certificate.checkPrivateKey(
                createPrivateKey({ key: keyDer, format: "der", type: "pkcs8" }),
              );
            } catch {
              belongs = false;
            }
            if (!belongs) {
              error(
                "DECKTERM_OIDC_CLIENT_CERT_FILE",
                `The certificate ${certFile} does not belong to the private key ${keyFile}, so Entra would refuse DeckTerm's sign-in.`,
                "Point DECKTERM_OIDC_CLIENT_CERT_FILE and DECKTERM_OIDC_CLIENT_KEY_FILE at the two files made together by one openssl command.",
              );
            }
          }
        }
      }
    }
  } finally {
    keyDer?.fill(0);
  }

  if (problems.some((p) => p.level === "error") || !clientKey || !thumbprint || !redirectTrusted) {
    return { problems, config: null };
  }
  const config: OidcConfig = Object.freeze({
    profile: "entra" as const,
    issuer,
    tenantId,
    clientId,
    redirectUri,
    subjectClaim: OIDC_SUBJECT_CLAIM,
    sessionMaxHours,
    sessionIdleMinutes,
    devAllowHttp,
    clientKeyFile: keyFile,
    clientCertFile: certFile,
    credential: Object.freeze({
      privateKey: clientKey,
      certificateThumbprintS256: thumbprint,
    }),
    fingerprint: oidcConfigFingerprint({
      issuer,
      tenantId,
      clientId,
      subjectClaim: OIDC_SUBJECT_CLAIM,
    }),
    signinGateAddresses: Object.freeze([...gate.addresses]),
  });
  return { problems, config };
}

/**
 * The start-up call (backend/server.ts startOwnedWebServer, only when
 * oidcSignInRequested): the validator's problems, plus one refusal while
 * OIDC sign-in is not complete in this version (OIDC_SIGN_IN_READY).
 */
export async function checkOidcAtStartup(
  env: OidcEnv,
  {
    files = nodeOidcFileAccess,
    signInReady = OIDC_SIGN_IN_READY,
  }: { files?: OidcFileAccess; signInReady?: boolean } = {},
): Promise<OidcConfigResult> {
  const result = await validateOidcConfig(env, { files });
  if (!signInReady && env.DECKTERM_OIDC_REQUIRED === "1") {
    result.problems.push({
      level: "error",
      key: "DECKTERM_OIDC_REQUIRED",
      problem:
        "Company sign-in (OIDC) is not complete in this version of DeckTerm: its sign-in pages do not exist yet, so nobody could sign in.",
      fix: "Remove DECKTERM_OIDC_REQUIRED and use another sign-in method until a DeckTerm version with company sign-in is installed.",
    });
    return { problems: result.problems, config: null };
  }
  return result;
}
