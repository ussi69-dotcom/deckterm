#!/usr/bin/env bun
// DEVELOPMENT TOOL ONLY. This issuer signs in ANYBODY as ANYBODY: whoever opens
// its page picks a made-up test person and DeckTerm receives a validly signed
// ID token for that person. Never run it anywhere but a private development
// instance on this machine's loopback address.
//
// The standalone development issuer of the company sign-in design
// (docs/plans/2026-12-12-company-sign-in-oidc-design.md, section 11, last
// bullet; docs/plans/2026-12-12-company-sign-in-oidc.md, 12.5 "Verify on
// development"). It puts the in-process test issuer (backend/oidc-test-issuer.ts)
// behind Bun.serve on 127.0.0.1, so a browser can walk the real sign-in flow
// of a private development DeckTerm:
//
//   DECKTERM_RUNTIME_ENV=development bun scripts/oidc-dev-issuer.ts \
//     --port 4298 --dir <new empty folder> --deckterm http://localhost:4297
//
// - Discovery, keys, the token endpoint with its PKCE and certificate
//   client-assertion checks are the test issuer's own. This file adds only
//   two things: a "choose a test person" page in front of the authorization
//   step (three fixed, made-up people; plain links, no script), and the
//   sign-out address, which sends the browser back to post_logout_redirect_uri
//   when that address is on the DeckTerm origin given with --deckterm.
// - It writes DeckTerm's client key (mode 0600) and certificate into the
//   folder given with --dir (made with mode 0700; a folder that exists and is
//   not empty is refused) and prints the settings lines a development DeckTerm
//   needs: paths only, never key material.
// - DeckTerm runs under another host name than the issuer (localhost against
//   127.0.0.1), because cookies are not separated by port (RFC 6265 section
//   8.5); DeckTerm accepts both plain-http loopback addresses only in a
//   development or test runtime with DECKTERM_OIDC_DEV_ALLOW_HTTP=1.
//
// Refusals (exit 2): DECKTERM_RUNTIME_ENV in this command's own environment is
// not "development" or "test"; a bind address other than 127.0.0.1; a missing
// or invalid port; a DeckTerm address that is not a bare http(s) origin, or
// that uses the issuer's host name 127.0.0.1; a key folder that exists and is
// not empty, or is not a folder.

import { chmod, lstat, mkdir, readdir, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import {
  createTestClientCredential,
  createTestIssuer,
  type TestIssuer,
  type TestPerson,
} from "../backend/oidc-test-issuer";

export const DEV_ISSUER_WARNING =
  "DEVELOPMENT TOOL: this OIDC issuer signs in anybody as anybody. Use it only for a private development DeckTerm on this machine.";

/** The only address the issuer listens on. */
export const DEV_ISSUER_HOST = "127.0.0.1";

/** Made-up directory and application IDs (lower-case GUIDs, as Entra writes them). */
export const DEV_TENANT_ID = "00000000-0000-4000-8000-00000000d001";
export const DEV_CLIENT_ID = "00000000-0000-4000-8000-00000000c001";

/** Three made-up people; their object IDs are obviously not real ones. */
export const DEV_PEOPLE: readonly TestPerson[] = Object.freeze([
  { oid: "00000000-0000-4000-8000-0000000000a1", name: "Test Person One", email: "test.person.one@example.test" },
  { oid: "00000000-0000-4000-8000-0000000000b2", name: "Test Person Two", email: "test.person.two@example.test" },
  { oid: "00000000-0000-4000-8000-0000000000c3", name: "Test Person Three", email: "test.person.three@example.test" },
]);

/** The query parameter the chooser's links add to the authorization address. */
export const PERSON_PARAMETER = "dev_person";

export const KEY_FILE_NAME = "client-key.pem";
export const CERT_FILE_NAME = "client-cert.pem";

const USAGE =
  "usage: DECKTERM_RUNTIME_ENV=development bun scripts/oidc-dev-issuer.ts --port <port> --dir <new empty folder> --deckterm <DeckTerm origin, e.g. http://localhost:4297> [--host 127.0.0.1]";

export type DevIssuerArgs = {
  host: string;
  port: number;
  /** Absolute path of the folder for the client key and certificate. */
  dir: string;
  /** DeckTerm's origin, for example http://localhost:4297. */
  deckterm: string;
};

export type Parsed<T> = { ok: true; value: T } | { ok: false; error: string };

/** Refuses unless this process runs in a development or test runtime. */
export function runtimeRefusal(env: Record<string, string | undefined>): string | null {
  const runtime = env.DECKTERM_RUNTIME_ENV;
  if (runtime === "development" || runtime === "test") return null;
  return "refused: DECKTERM_RUNTIME_ENV must be \"development\" or \"test\" in this command's own environment; this issuer signs in anybody and must never run elsewhere.";
}

/** Parses the command line; never echoes a value it refuses. */
export function parseDevIssuerArgs(argv: readonly string[], cwd: string): Parsed<DevIssuerArgs> {
  const values: Record<string, string> = {};
  const known = new Set(["--host", "--port", "--dir", "--deckterm"]);
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === "--help" || arg === "-h") return { ok: false, error: USAGE };
    const eq = arg.indexOf("=");
    const name = eq > 0 ? arg.slice(0, eq) : arg;
    if (!known.has(name)) return { ok: false, error: "unknown argument. " + USAGE };
    if (name in values) return { ok: false, error: name + " is given twice. " + USAGE };
    let value: string | undefined;
    if (eq > 0) value = arg.slice(eq + 1);
    else {
      value = argv[i + 1];
      i++;
    }
    if (value === undefined || value === "" || value.startsWith("--")) {
      return { ok: false, error: name + " needs a value. " + USAGE };
    }
    values[name] = value;
  }
  const host = values["--host"] ?? DEV_ISSUER_HOST;
  if (host !== DEV_ISSUER_HOST) {
    return { ok: false, error: "refused: the development issuer listens only on " + DEV_ISSUER_HOST + "." };
  }
  const portText = values["--port"];
  if (portText === undefined) return { ok: false, error: "--port is required. " + USAGE };
  if (!/^[0-9]{1,5}$/.test(portText) || Number(portText) < 1 || Number(portText) > 65535) {
    return { ok: false, error: "--port must be a whole number from 1 to 65535." };
  }
  const dirText = values["--dir"];
  if (dirText === undefined) return { ok: false, error: "--dir is required. " + USAGE };
  const decktermText = values["--deckterm"];
  if (decktermText === undefined) return { ok: false, error: "--deckterm is required. " + USAGE };
  const deckterm = decktermOrigin(decktermText);
  if (!deckterm.ok) return deckterm;
  return {
    ok: true,
    value: { host, port: Number(portText), dir: resolve(cwd, dirText), deckterm: deckterm.value },
  };
}

/** DeckTerm's address must be a bare http(s) origin on another host name
 * than the issuer's (cookies are not separated by port). */
export function decktermOrigin(text: string): Parsed<string> {
  let url: URL;
  try {
    url = new URL(text);
  } catch {
    return { ok: false, error: "--deckterm is not a URL; give DeckTerm's origin, e.g. http://localhost:4297." };
  }
  const bare = text.replace(/\/$/, "");
  if (!["http:", "https:"].includes(url.protocol) || url.origin !== bare || url.username || url.password) {
    return { ok: false, error: "--deckterm must be a bare http or https origin (no path, query or user), e.g. http://localhost:4297." };
  }
  if (url.hostname === DEV_ISSUER_HOST) {
    return {
      ok: false,
      error: "--deckterm must use another host name than the issuer (" + DEV_ISSUER_HOST + "), e.g. localhost: browsers do not separate cookies by port.",
    };
  }
  return { ok: true, value: url.origin };
}

/** The key folder: made here with mode 0700, or an existing empty folder.
 * Returns a refusal, or null when the folder is ready. */
export async function prepareKeyFolder(dir: string): Promise<string | null> {
  const existing = await lstat(dir).catch((err: { code?: string }) => {
    if (err?.code === "ENOENT") return null;
    throw err;
  });
  if (existing) {
    if (!existing.isDirectory() || existing.isSymbolicLink()) {
      return "refused: --dir names something that is not a folder.";
    }
    if ((await readdir(dir)).length > 0) {
      return "refused: the folder given with --dir is not empty; name a new or empty folder.";
    }
  } else {
    try {
      await mkdir(dir, { mode: 0o700 });
    } catch (err) {
      const code = (err as { code?: unknown })?.code;
      return "refused: the folder given with --dir cannot be made (" + (typeof code === "string" ? code : "error") + "); its parent folder must exist.";
    }
  }
  await chmod(dir, 0o700);
  return null;
}

export type DevSettings = {
  issuer: string;
  deckterm: string;
  keyFile: string;
  certFile: string;
};

/** The settings lines a development DeckTerm needs (paths and IDs only). */
export function settingsLines(s: DevSettings): string[] {
  return [
    "DECKTERM_RUNTIME_ENV=development",
    "DECKTERM_OIDC_REQUIRED=1",
    "DECKTERM_OIDC_DEV_ALLOW_HTTP=1",
    "DECKTERM_OIDC_ISSUER=" + s.issuer,
    "DECKTERM_OIDC_TENANT_ID=" + DEV_TENANT_ID,
    "DECKTERM_OIDC_CLIENT_ID=" + DEV_CLIENT_ID,
    "DECKTERM_OIDC_REDIRECT_URI=" + s.deckterm + "/auth/callback",
    "DECKTERM_OIDC_CLIENT_KEY_FILE=" + s.keyFile,
    "DECKTERM_OIDC_CLIENT_CERT_FILE=" + s.certFile,
    "TRUSTED_ORIGINS=" + s.deckterm,
  ];
}

function escapeHtml(text: string): string {
  return text
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

const PAGE_HEADERS = {
  "content-type": "text/html; charset=utf-8",
  "cache-control": "no-store",
  "referrer-policy": "no-referrer",
  // No script at all; only the page's own small style block.
  "content-security-policy": "default-src 'none'; style-src 'unsafe-inline'; form-action 'none'; frame-ancestors 'none'",
};

function page(title: string, body: string, status = 200): Response {
  const html = [
    "<!doctype html>",
    '<html lang="en">',
    "<head>",
    '<meta charset="utf-8">',
    '<meta name="viewport" content="width=device-width, initial-scale=1">',
    "<title>" + escapeHtml(title) + " - DeckTerm development issuer</title>",
    "<style>body{font-family:system-ui,sans-serif;max-width:36rem;margin:3rem auto;padding:0 1rem;line-height:1.5;color:#1b1b1b}" +
      ".warn{background:#fff3cd;border:1px solid #c69500;padding:.5rem .75rem;border-radius:4px}" +
      "li{margin:.5rem 0}a{font-size:1.1rem}code{font-size:.9rem;color:#555}</style>",
    "</head>",
    "<body>",
    '<p class="warn"><strong>Development issuer.</strong> It signs in anybody as anybody; it is not the company sign-in.</p>',
    "<h1>" + escapeHtml(title) + "</h1>",
    body,
    "</body>",
    "</html>",
    "",
  ].join("\n");
  return new Response(html, { status, headers: PAGE_HEADERS });
}

/** The "choose a test person" page: one plain link per person, each the
 * same authorization address with the person's number added. */
export function chooserPage(authorizeUrl: URL): Response {
  const items = DEV_PEOPLE.map((person, index) => {
    const link = new URL(authorizeUrl);
    link.searchParams.set(PERSON_PARAMETER, String(index + 1));
    return (
      '<li><a href="' + escapeHtml(link.href) + '">' + escapeHtml(person.name) + "</a><br>" +
      "<code>" + escapeHtml(person.email) + " &middot; object ID " + escapeHtml(person.oid) + "</code></li>"
    );
  });
  return page(
    "Choose a test person",
    "<p>DeckTerm sent you here to sign in. Choose who you want to be:</p>\n<ul>\n" + items.join("\n") + "\n</ul>",
  );
}

/** Where the sign-out address sends the browser: post_logout_redirect_uri
 * when it is on DeckTerm's origin, otherwise nowhere (a plain page). */
export function postLogoutTarget(value: string | null, decktermOriginValue: string): string | null {
  if (!value) return null;
  try {
    const url = new URL(value);
    return url.origin === decktermOriginValue && !url.username && !url.password ? url.href : null;
  } catch {
    return null;
  }
}

/** The request handler: the chooser and the sign-out address here, all else
 * the test issuer's own answer. */
export function createDevIssuerHandler(
  issuer: Pick<TestIssuer, "authorizationEndpoint" | "endSessionEndpoint" | "fetch" | "signInAs">,
  options: { clientId: string; redirectUri: string; deckterm: string },
): (request: Request) => Promise<Response> {
  return async (request) => {
    const url = new URL(request.url);
    const path = url.origin + url.pathname;
    if (request.method === "GET" && path === issuer.authorizationEndpoint) {
      const chosen = url.searchParams.get(PERSON_PARAMETER);
      const known =
        url.searchParams.get("client_id") === options.clientId &&
        url.searchParams.get("redirect_uri") === options.redirectUri;
      // An unknown client or redirect address gets the test issuer's own
      // error answer, never the chooser.
      if (!known) return issuer.fetch(request);
      if (chosen === null) return chooserPage(url);
      const index = /^[1-9][0-9]?$/.test(chosen) ? Number(chosen) - 1 : -1;
      const person = DEV_PEOPLE[index];
      if (!person) return page("Unknown test person", "<p>Go back and choose one of the listed people.</p>", 400);
      url.searchParams.delete(PERSON_PARAMETER);
      // signInAs and the authorization step run without a pause between
      // them, so two browsers cannot swap people.
      issuer.signInAs(person);
      return issuer.fetch(new Request(url.href, { method: "GET" }));
    }
    if (request.method === "GET" && path === issuer.endSessionEndpoint) {
      const target = postLogoutTarget(url.searchParams.get("post_logout_redirect_uri"), options.deckterm);
      if (target) return new Response(null, { status: 302, headers: { location: target, "cache-control": "no-store" } });
      return page("Signed out of the development issuer", "<p>You can close this tab.</p>");
    }
    return issuer.fetch(request);
  };
}

async function main(): Promise<void> {
  console.log(DEV_ISSUER_WARNING);
  const refusal = runtimeRefusal(process.env);
  if (refusal) {
    console.error("oidc-dev-issuer: " + refusal);
    process.exit(2);
  }
  const parsed = parseDevIssuerArgs(process.argv.slice(2), process.cwd());
  if (!parsed.ok) {
    console.error("oidc-dev-issuer: " + parsed.error);
    process.exit(2);
  }
  const args = parsed.value;
  const folderRefusal = await prepareKeyFolder(args.dir);
  if (folderRefusal) {
    console.error("oidc-dev-issuer: " + folderRefusal);
    process.exit(2);
  }

  const credential = await createTestClientCredential({ commonName: "DeckTerm development sign-in" });
  const keyFile = join(args.dir, KEY_FILE_NAME);
  const certFile = join(args.dir, CERT_FILE_NAME);
  await writeFile(keyFile, credential.privateKeyPem, { mode: 0o600, flag: "wx" });
  await chmod(keyFile, 0o600);
  await writeFile(certFile, credential.certificatePem, { mode: 0o644, flag: "wx" });

  const redirectUri = args.deckterm + "/auth/callback";
  const issuer = await createTestIssuer({
    clientId: DEV_CLIENT_ID,
    tenantId: DEV_TENANT_ID,
    redirectUris: [redirectUri],
    clientCertificate: { der: credential.certificateDer, publicKey: credential.publicKey },
    baseUrl: "http://" + args.host + ":" + args.port,
  });
  const handler = createDevIssuerHandler(issuer, {
    clientId: DEV_CLIENT_ID,
    redirectUri,
    deckterm: args.deckterm,
  });
  const server = Bun.serve({ hostname: args.host, port: args.port, fetch: handler });

  console.log("Settings for the development DeckTerm (paths only; the key stays in its file):");
  for (const line of settingsLines({ issuer: issuer.issuer, deckterm: args.deckterm, keyFile, certFile })) {
    console.log(line);
  }
  console.log("Development issuer listening on http://" + args.host + ":" + server.port + " (stop with Ctrl-C)");

  const stop = () => {
    server.stop(true);
    process.exit(0);
  };
  process.on("SIGINT", stop);
  process.on("SIGTERM", stop);
}

if (import.meta.main) await main();
