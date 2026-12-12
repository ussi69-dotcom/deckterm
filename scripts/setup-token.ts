#!/usr/bin/env bun
// Writes a new one-time first-owner ("bootstrap") token for this DeckTerm
// server, without a restart, while nobody owns the server yet.
//
//   bun scripts/setup-token.ts          prints the token file's path and expiry
//   bun scripts/setup-token.ts --show   also prints the token, but only when the
//                                       output is a terminal (never a pipe or log)
//
// Run it as the account DeckTerm runs under, with the same DECKTERM_STATE_DIR
// as the service (default: ~/.deckterm). The token makes whoever pastes it the
// owner of the server, so it is written only into the 0600 token file in the
// 0700 state folder and is never printed unless asked for on a terminal.
//
// Refusals (exit 1): the server already has an owner; DECKTERM_BOOTSTRAP_ADMIN_EMAIL
// is set (that server takes no token); the state folder or its database is
// missing or unsafe; the token path is a link, a folder, or readable by others;
// a server owns the state folder but keeps no token file, so it may be set up
// to take no token and would ignore a new one (restart it instead). Usage
// errors exit 2.
import { Database } from "bun:sqlite";
import { lstat, unlink } from "node:fs/promises";
import { join, resolve } from "node:path";
import {
  BOOTSTRAP_TOKEN_FILE,
  bootstrapTokenExpiresAt,
  foundationHasOwner,
  inspectBootstrapTokenFile,
  writeBootstrapTokenFile,
} from "../backend/services/foundation-state";
import { acquireStateOwnership } from "../backend/services/state-ownership";

const USAGE = "usage: bun scripts/setup-token.ts [--show]";

function fail(message: string, exitCode = 1): never {
  console.error(`setup-token: ${message}`);
  process.exit(exitCode);
}

let show = false;
for (const arg of process.argv.slice(2)) {
  if (arg === "--show") show = true;
  else if (arg === "--help" || arg === "-h") {
    console.log(USAGE);
    process.exit(0);
  } else {
    // The argument itself is not echoed: it could be a pasted token.
    fail(`unknown argument. ${USAGE}`, 2);
  }
}

if (show && !process.stdout.isTTY) {
  fail(
    "--show prints the token only to a terminal, never into a pipe, a file or a log. Run it in a terminal, or without --show and read the token file.",
    2,
  );
}

const home = process.env.HOME || "";
if (!process.env.DECKTERM_STATE_DIR && !home) {
  fail("neither DECKTERM_STATE_DIR nor HOME is set, so the state folder is unknown.");
}
const stateDir = resolve(process.env.DECKTERM_STATE_DIR || join(home, ".deckterm"));
const tokenPath = join(stateDir, BOOTSTRAP_TOKEN_FILE);

const folder = await lstat(stateDir).catch(() => null);
if (!folder) {
  fail(
    `there is no DeckTerm state folder at ${stateDir}. Set DECKTERM_STATE_DIR to the folder the server uses and run this as the account DeckTerm runs under.`,
  );
}
if (
  !folder.isDirectory() ||
  folder.uid !== process.getuid?.() ||
  (folder.mode & 0o077) !== 0
) {
  fail(
    `${stateDir} must be a real folder (not a link) owned by this account with mode 0700.`,
  );
}
const dbPath = join(stateDir, "deckterm.db");
const db = await lstat(dbPath).catch(() => null);
if (!db || !db.isFile()) {
  fail(
    `${stateDir} has no DeckTerm database yet. Check DECKTERM_STATE_DIR, or start DeckTerm once: it writes a token when it starts.`,
  );
}
if (process.env.DECKTERM_BOOTSTRAP_ADMIN_EMAIL) {
  fail(
    "DECKTERM_BOOTSTRAP_ADMIN_EMAIL is set: a server with that setting takes no token. The account it names finishes setup with one click on DeckTerm's page.",
  );
}

// A running server holds this lock for as long as it runs. Holding it here
// keeps a server from starting (and writing its own token) while this
// command writes; when a server already holds it, see below.
let lease: { release(): void } | null = null;
try {
  lease = acquireStateOwnership(stateDir);
} catch (err) {
  if (!String((err as Error).message).includes("already owned")) {
    fail((err as Error).message);
  }
}

const OWNER_EXISTS =
  "this server already has an owner, so no setup token is written. To give the owner role to someone else, stop DeckTerm and run bun scripts/owner-transfer.ts (docs/upgrade-and-backup-runbook.md, section 6).";

function ownerExists(): boolean {
  const reader = new Database(dbPath, { readonly: true });
  try {
    return foundationHasOwner(reader);
  } finally {
    reader.close();
  }
}

try {
  if (ownerExists()) fail(OWNER_EXISTS);

  let existing: Awaited<ReturnType<typeof inspectBootstrapTokenFile>>;
  try {
    existing = await inspectBootstrapTokenFile(tokenPath);
  } catch (err) {
    fail((err as Error).message);
  }

  // A running server reads the token file afresh on every setup attempt, so
  // it accepts a new file, but only in token mode. Its mode comes from its own
  // environment, which this command cannot see. A server in token mode always
  // keeps a token file until it has an owner; a server set up for a named
  // account (env_admin) keeps none (it removes a leftover one at start-up).
  if (!lease && !existing) {
    fail(
      "a DeckTerm server is running on this state folder and keeps no token file, so it may be set up to take no token and would ignore a new one. Restart DeckTerm instead: while nobody owns the server, it writes a new token when it starts.",
    );
  }

  const written = await writeBootstrapTokenFile(stateDir);
  // A running server may have finished its setup between the check above and
  // this write. The file is then an unused secret: remove it and say so.
  if (ownerExists()) {
    await unlink(written.tokenPath).catch(() => {});
    fail(OWNER_EXISTS);
  }
  const expiresAt = await bootstrapTokenExpiresAt(written.tokenPath, process.env);
  const lines = [
    "New one-time setup token written. The previous token no longer works.",
    `  File:        ${written.tokenPath}`,
    `  Valid until: ${expiresAt ?? "it is used (no lifetime set)"}`,
  ];
  // The lifetime is the server's setting. Without it in this command's own
  // environment the time above assumes the default.
  if (!process.env.DECKTERM_BOOTSTRAP_TOKEN_TTL_MS) {
    lines.push(
      "               (the default of one hour; if the service sets DECKTERM_BOOTSTRAP_TOKEN_TTL_MS, its value decides and DeckTerm's page shows the real time)",
    );
  }
  if (show) lines.push(`  Token:       ${written.token}`);
  else lines.push(`Read it on this server, as this account: cat ${written.tokenPath}`);
  lines.push("Paste it into DeckTerm's setup card to become the server's first owner.");
  console.log(lines.join("\n"));
} finally {
  lease?.release();
}
