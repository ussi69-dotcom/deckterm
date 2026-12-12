#!/usr/bin/env bun
// Hands the owner role of this DeckTerm server to another person, from the
// server itself, while DeckTerm is stopped. It replaces the manual database
// step of docs/upgrade-and-backup-runbook.md, section 6 (sign-in follow-up
// slice O9):
//
//   bun scripts/owner-transfer.ts --list
//   bun scripts/owner-transfer.ts --to <user id> [--yes]
//   bun scripts/owner-transfer.ts --to-object-id <object ID>
//       [--email <address>] [--name <display name>] [--yes]
//
// Run it as the account that owns the state folder (the one DeckTerm runs
// under), in DeckTerm's folder, with the service's settings: its DECKTERM_STATE_DIR (default ~/.deckterm) and, for
// --to-object-id, its company sign-in settings, for example
//   bun --env-file=<settings file> scripts/owner-transfer.ts --list
// It takes the state folder's lock, the one a running server holds, so it
// refuses while a server runs. Without --yes it changes nothing and prints
// what it would change.
//
// --to: that person becomes the owner and is enabled if they were disabled.
// The previous owner (if any) becomes an admin and otherwise keeps what they
// had (sign-in, enabled or disabled, grants, Unix account), except that their
// wildcard grants are removed and they count as reviewed: what "keep as
// admin" in Settings, Users leaves, so a server with per-user isolation
// starts with them as an admin.
// --to-object-id: adds a company sign-in person the way "Add a person" does
// (POST /api/users with provider oidc and role admin: the same object ID
// rule, the issuer from the validated sign-in settings, the same team guard,
// the same store function createInvitedUser), then makes them the owner.
//
// Either way it is one database transaction: exactly one owner afterwards,
// every sign-in session ended and every sign-in in progress removed (as
// scripts/auth-sessions-revoke.ts does, revoke reason command_line), and one
// audit row (users.owner_transfer). No person is signed in, so the row has no
// actor (actor_user_id NULL) and data.source names this script, as the revoke
// tool records itself.
//
// It prints ids, roles, e-mail addresses, names and object IDs from the
// database, each made printable (control and direction characters become
// "?", long values are cut); never a session handle or its hash, a token or a
// key, and not the --email or --name values given on the command line.
//
// Exit codes: 0 done, dry run or list shown, or the person already is the
// enabled owner (nothing to do, nothing changed); 1 a refusal (nothing
// changed); 2 a usage error.
import { Database } from "bun:sqlite";
import { lstat, unlink } from "node:fs/promises";
import { join, resolve } from "node:path";
import { revokeAllSessions } from "../backend/services/auth-sessions";
import { oidcSubjectFromObjectId } from "../backend/services/foundation-actors";
import {
  isLegacyBootstrapBypassAllowed,
  isOsIsolationEnabled,
} from "../backend/services/foundation-authorization";
import {
  BOOTSTRAP_TOKEN_FILE,
  createInvitedUser,
  getFoundationUserById,
  IdentityConflictError,
  InvalidIdentityError,
  listFoundationUsers,
  markUserReviewed,
  setUserDisabled,
  setUserRole,
  writeAuditEvent,
  type FoundationUser,
} from "../backend/services/foundation-state";
import {
  oidcSignInRequested,
  validateOidcConfig,
} from "../backend/services/oidc-config";
import { acquireStateOwnership } from "../backend/services/state-ownership";
import {
  decideNewPersonAllowed,
  isTrustedTeamDeclared,
} from "../backend/services/team-guard";

const USAGE = [
  "usage: bun scripts/owner-transfer.ts --list",
  "       bun scripts/owner-transfer.ts --to <user id> [--yes]",
  "       bun scripts/owner-transfer.ts --to-object-id <object ID> [--email <address>] [--name <display name>] [--yes]",
].join("\n");
const SOURCE = "scripts/owner-transfer.ts";
const MANUAL =
  "the last-resort manual procedure in docs/upgrade-and-backup-runbook.md, section 6";

function fail(message: string, exitCode = 1): never {
  console.error(`owner-transfer: ${message}`);
  process.exit(exitCode);
}

// ── arguments ───────────────────────────────────────────────────────────────
// A value is never echoed back in an error: it could be something pasted by
// mistake (a token or a session handle).
const options: Record<string, string> = {};
let list = false;
let yes = false;
const argv = process.argv.slice(2);
for (let i = 0; i < argv.length; i++) {
  const arg = argv[i];
  if (arg === "--list") list = true;
  else if (arg === "--yes") yes = true;
  else if (arg === "--help" || arg === "-h") {
    console.log(USAGE);
    process.exit(0);
  } else if (["--to", "--to-object-id", "--email", "--name"].includes(arg)) {
    const value = argv[++i];
    if (value === undefined) fail(`${arg} needs a value. ${USAGE}`, 2);
    if (arg in options) fail(`${arg} is given twice. ${USAGE}`, 2);
    options[arg] = value;
  } else {
    fail(`unknown argument. ${USAGE}`, 2);
  }
}
const toUser = options["--to"]?.trim() ?? null;
const toObject = options["--to-object-id"]?.trim() ?? null;
if ([list, toUser !== null, toObject !== null].filter(Boolean).length !== 1) {
  fail(`give exactly one of --list, --to or --to-object-id. ${USAGE}`, 2);
}
if (toObject === null && ("--email" in options || "--name" in options)) {
  fail(`--email and --name go only with --to-object-id. ${USAGE}`, 2);
}
if (list && yes) fail(`--list changes nothing and takes no --yes. ${USAGE}`, 2);
if (toUser === "") fail(`--to needs a user id (see --list). ${USAGE}`, 2);
// Display only, never used to recognise the person; trimmed and empty as
// nothing, as POST /api/users does.
const email = options["--email"]?.trim() || null;
const displayName = options["--name"]?.trim() || null;
// Checked, and never repeated in what this command prints: a value pasted by
// mistake (a token, say) stays only on the command line it was typed into.
const CONTROL = /[\u0000-\u001f\u007f-\u009f]/;
if (
  email !== null &&
  (email.length > 254 ||
    email.split("@").length !== 2 ||
    /\s/.test(email) ||
    CONTROL.test(email))
) {
  fail(
    "the value given with --email is not an e-mail address DeckTerm stores: at most 254 characters, exactly one @, no spaces and no control characters.",
  );
}
if (displayName !== null && (displayName.length > 200 || CONTROL.test(displayName))) {
  fail(
    "the value given with --name is not a name DeckTerm stores: at most 200 characters and no control characters.",
  );
}

// The same rule as "Add a person": a GUID in any case, stored as
// "oid:" + the lower-case GUID.
let oidcSubject: string | null = null;
if (toObject !== null) {
  oidcSubject = oidcSubjectFromObjectId(toObject);
  if (!oidcSubject) {
    fail(
      "that is not an Entra object ID. It is a GUID such as 00000000-0000-0000-0000-000000000000: copy it from the person's \"You do not have a DeckTerm account yet\" page or from their page in the Entra admin center.",
    );
  }
}

// ── company sign-in settings, read as the server reads them ────────────────
let oidcIssuer = "";
// For --to: the setting names that keep the sign-in check from running
// (the role change itself does not depend on them).
let signInCheckProblems: string[] = [];
if (toUser !== null && oidcSignInRequested(process.env)) {
  const checked = await validateOidcConfig(process.env);
  const errors = checked.problems.filter((problem) => problem.level === "error");
  if (checked.config && errors.length === 0) oidcIssuer = checked.config.issuer;
  else {
    signInCheckProblems = [...new Set(errors.map((problem) => problem.key))];
    if (signInCheckProblems.length === 0) signInCheckProblems = ["DECKTERM_OIDC_REQUIRED"];
  }
}
if (toObject !== null) {
  if (!oidcSignInRequested(process.env)) {
    fail(
      "company sign-in is not switched on in the settings this command was given (DECKTERM_OIDC_REQUIRED=1 is missing), so it cannot add a company sign-in person. Give it the service's settings file: bun --env-file=<settings file> scripts/owner-transfer.ts --to-object-id <object ID>",
    );
  }
  const checked = await validateOidcConfig(process.env);
  const errors = checked.problems.filter((problem) => problem.level === "error");
  if (!checked.config || errors.length > 0) {
    fail(
      [
        "the company sign-in settings this command was given would stop DeckTerm from starting, so nobody is added. Fix them first:",
        ...errors.map((problem) => `  - ${problem.key}: ${problem.problem}`),
      ].join("\n"),
    );
  }
  oidcIssuer = checked.config.issuer;
  // The guard POST /api/users applies before it adds anyone (isolation plan,
  // slice I1), with the inputs the server reads from its environment.
  const guard = decideNewPersonAllowed({
    isolation: isOsIsolationEnabled(process.env),
    trustedTeam: isTrustedTeamDeclared(process.env),
    legacyBypass: isLegacyBootstrapBypassAllowed(process.env),
    action: "invite",
    targetIsOwner: false,
  });
  if (!guard.allowed) {
    fail(
      `this server keeps everyone under one Unix account (DECKTERM_OS_ISOLATION=1 is not set and no trusted team is declared), so DeckTerm adds nobody: Settings, Users refuses the same (team_requires_isolation). Turn on per-user isolation, or give someone who already exists the owner role with --to <user id>, or use ${MANUAL}.`,
    );
  }
}

// ── the state folder ───────────────────────────────────────────────────────
const home = process.env.HOME || "";
if (!process.env.DECKTERM_STATE_DIR && !home) {
  fail("neither DECKTERM_STATE_DIR nor HOME is set, so the state folder is unknown.");
}
const stateDir = resolve(process.env.DECKTERM_STATE_DIR || join(home, ".deckterm"));
const folder = await lstat(stateDir).catch(() => null);
if (!folder) {
  fail(
    `there is no DeckTerm state folder at ${printable(stateDir)}. Set DECKTERM_STATE_DIR to the folder the server uses and run this as the account that owns it (the one DeckTerm runs under).`,
  );
}
if (
  !folder.isDirectory() ||
  folder.uid !== process.getuid?.() ||
  (folder.mode & 0o077) !== 0
) {
  fail(
    `${printable(stateDir)} must be a real folder (not a link) owned by this account with mode 0700.`,
  );
}
const dbPath = join(stateDir, "deckterm.db");
const dbFile = await lstat(dbPath).catch(() => null);
if (!dbFile || !dbFile.isFile()) {
  fail(`${printable(stateDir)} has no DeckTerm database. Check DECKTERM_STATE_DIR.`);
}

// A running server holds this lock for as long as it runs. The owner changes
// only while it is stopped: it reads the new owner, and finds every sign-in
// ended, when it starts.
let lease: { release(): void };
try {
  lease = acquireStateOwnership(stateDir);
} catch (err) {
  if (String((err as Error).message).includes("already owned")) {
    fail(
      "a DeckTerm server is running on this state folder. Stop the service first (systemctl --user stop deckterm.service), then run this again.",
    );
  }
  fail((err as Error).message);
}

// ── what happens inside the transaction ────────────────────────────────────
type Outcome = {
  previousOwner: FoundationUser | null;
  /** The new owner before the change; null when this command added them. */
  targetBefore: FoundationUser | null;
  newOwner: FoundationUser;
  wildcardGrantsRemoved: number;
  sessionsRevoked: number;
  loginTransactionsDeleted: number;
  noCompanySignIn: boolean;
  /** Records of the same object ID under another issuer (--to-object-id). */
  otherIssuerRecords: Array<{ user: FoundationUser | null; userId: string; issuer: string }>;
};
/** Thrown to roll a dry run back after every check and change was made. */
class DryRun extends Error {
  constructor(readonly outcome: Outcome) {
    super("dry run");
  }
}
/** Thrown for a refusal: the transaction rolls back, nothing changes. */
class Refusal extends Error {}
/** The person already is the enabled owner: nothing to do. */
class AlreadyOwner extends Error {
  constructor(readonly user: FoundationUser) {
    super("already the owner");
  }
}

/** Every value from the database or the settings goes through this before it
 * is printed: control characters (C0, DEL, C1), line and paragraph separators
 * and direction marks (U+061C among them) become "?", so a stored name cannot forge lines or turn
 * text around; a value longer than 200 characters is cut. */
function printable(value: string): string {
  const safe = value.replace(
    /[\u0000-\u001f\u007f-\u009f\u061c\u2028\u2029\u200e\u200f\u202a-\u202e\u2066-\u2069]/g,
    "?",
  );
  return safe.length > 200 ? `${safe.slice(0, 200)}…` : safe;
}

function who(user: FoundationUser | null): string {
  if (!user) return "nobody";
  const label = user.email || user.displayName;
  return label ? `${printable(user.id)} (${printable(label)})` : printable(user.id);
}

function signInText(identities: Array<{ provider: string; subject: string }>): string {
  if (identities.length === 0) return "no sign-in recorded";
  return identities
    .map((identity) => {
      if (identity.provider === "oidc") {
        return identity.subject.startsWith("oid:")
          ? `company sign-in, object ID ${printable(identity.subject.slice(4))}`
          : "company sign-in";
      }
      if (identity.provider === "cloudflare_access") return "Cloudflare Access";
      return printable(identity.provider);
    })
    .join("; ");
}

const REQUIRED_TABLES = [
  "users",
  "auth_identities",
  "scoped_grants",
  "audit_events",
  "auth_sessions",
  "oidc_login_transactions",
];

let exitCode = 0;
const out: string[] = [];
const tokenPath = join(stateDir, BOOTSTRAP_TOKEN_FILE);
// A setup token is kept only while nobody owns the server; once an owner
// exists it can never be used.
const tokenFilePresent = Boolean(await lstat(tokenPath).catch(() => null));
let tokenFileRemoved = false;
let tokenRemoveError: string | null = null;
try {
  const db = new Database(dbPath);
  try {
    db.exec("PRAGMA busy_timeout = 5000");
    const present = new Set(
      (
        db
          .query("SELECT name FROM sqlite_master WHERE type = 'table'")
          .all() as Array<{ name: string }>
      ).map((row) => row.name),
    );
    const missing = REQUIRED_TABLES.filter((table) => !present.has(table));
    if (missing.length > 0) {
      throw new Refusal(
        `the database has no ${missing.join(", ")} table, so it is from an older DeckTerm or partly restored. Start this DeckTerm version once (it updates the database) or restore the database fully, stop it, then run this again.`,
      );
    }

    if (list) {
      const users = listFoundationUsers(db);
      out.push(`${users.length} person(s) on this DeckTerm server (state folder ${printable(stateDir)}):`);
      for (const user of users) {
        out.push(
          `  ${printable(user.id)}: ${printable(user.role)}, ${user.disabled ? "disabled" : "enabled"}, ${printable(user.email || user.displayName || "no e-mail or name")}; signs in with ${signInText(user.identities)}`,
        );
      }
      if (users.length === 0) {
        out.push(
          "Nobody has been added yet. The first owner is made with the setup token (bun scripts/setup-token.ts), or with --to-object-id under company sign-in.",
        );
      } else if (!users.some((user) => user.role === "owner")) {
        out.push("Nobody is the owner. Give the role to someone with --to <user id>.");
      }
    } else {
      const outcome = db
        .transaction((): Outcome => {
          const now = new Date();
          const owners = db
            .query("SELECT id FROM users WHERE role = 'owner' ORDER BY created_at, id")
            .all() as Array<{ id: string }>;
          if (owners.length > 1) {
            throw new Refusal(
              `this server has ${owners.length} owners (${owners.map((row) => printable(row.id)).join(", ")}); DeckTerm never makes two, and this command does not choose between them. Use ${MANUAL}.`,
            );
          }
          const previousOwner = owners[0]
            ? getFoundationUserById(db, owners[0].id)
            : null;

          let targetBefore: FoundationUser | null = null;
          let targetId: string;
          let otherIssuerRecords: Outcome["otherIssuerRecords"] = [];
          if (toUser !== null) {
            targetBefore = getFoundationUserById(db, toUser);
            if (!targetBefore) {
              throw new Refusal(
                "no person on this server has that id. Run this command with --list to see the ids.",
              );
            }
            if (targetBefore.role === "owner" && !targetBefore.disabled) {
              throw new AlreadyOwner(targetBefore);
            }
            targetId = targetBefore.id;
          } else {
            const holder = db
              .query(
                `SELECT user_id FROM auth_identities
                 WHERE provider = 'oidc' AND issuer = ? AND provider_subject = ?`,
              )
              .get(oidcIssuer, oidcSubject) as { user_id: string } | null;
            if (holder) {
              const person = getFoundationUserById(db, holder.user_id);
              if (person && person.role === "owner" && !person.disabled) {
                throw new AlreadyOwner(person);
              }
              throw new Refusal(
                `that object ID already belongs to ${who(person)}. Run this command with --to ${printable(holder.user_id)} instead.`,
              );
            }
            // An identity is issuer + object ID, as in "Add a person". After
            // a change of issuer the old record cannot sign in, and adding a
            // new one is the recovery this command is for; it is said.
            otherIssuerRecords = (
              db
                .query(
                  `SELECT user_id, issuer FROM auth_identities
                   WHERE provider = 'oidc' AND provider_subject = ? AND issuer != ?
                   ORDER BY created_at, user_id`,
                )
                .all(oidcSubject, oidcIssuer) as Array<{ user_id: string; issuer: string }>
            ).map((row) => ({
              user: getFoundationUserById(db, row.user_id),
              userId: row.user_id,
              issuer: row.issuer,
            }));
            try {
              targetId = createInvitedUser(
                db,
                {
                  provider: "oidc",
                  issuer: oidcIssuer,
                  subject: oidcSubject as string,
                  email,
                  displayName,
                  role: "admin",
                  now,
                },
                process.env,
              ).user.id;
            } catch (err) {
              if (err instanceof IdentityConflictError) {
                throw new Refusal(
                  "that object ID is already recorded for someone on this server (identity_exists). Run this command with --list and use --to <user id>.",
                );
              }
              if (err instanceof InvalidIdentityError) {
                throw new Refusal(
                  "DeckTerm refuses this identity (identity_invalid): the object ID or the configured issuer is not one it stores.",
                );
              }
              throw err;
            }
          }

          let wildcardGrantsRemoved = 0;
          if (previousOwner && previousOwner.id !== targetId) {
            setUserRole(db, { userId: previousOwner.id, role: "admin", now });
            // What the review "Keep admin" in Settings, Users does: the admin works
            // from the role bundle, not from wildcard rows, and counts as
            // reviewed, so the per-user isolation start-up gate accepts them.
            wildcardGrantsRemoved = db
              .query(
                `DELETE FROM scoped_grants
                 WHERE user_id = ? AND (resource_type = '*' OR resource_id = '*')`,
              )
              .run(previousOwner.id).changes;
            markUserReviewed(db, { userId: previousOwner.id, now });
          }
          const current = getFoundationUserById(db, targetId);
          if (current && current.role !== "owner") {
            setUserRole(db, { userId: targetId, role: "owner", now });
          }
          if (current && current.disabled) {
            setUserDisabled(db, { userId: targetId, disabled: false, now });
          }

          const newOwner = getFoundationUserById(db, targetId);
          const ownerCount = (
            db
              .query("SELECT COUNT(*) AS n FROM users WHERE role = 'owner'")
              .get() as { n: number }
          ).n;
          if (!newOwner || newOwner.role !== "owner" || newOwner.disabled || ownerCount !== 1) {
            throw new Refusal(
              `the change would not leave exactly one enabled owner, so nothing was changed. Use ${MANUAL}.`,
            );
          }

          const ended = revokeAllSessions(db, { now, reason: "command_line" });
          // Can the new owner sign in? Checked against the issuer of the
          // validated settings this command was given.
          const noCompanySignIn =
            oidcIssuer !== "" &&
            !(
              db
                .query(
                  "SELECT 1 FROM auth_identities WHERE user_id = ? AND provider = 'oidc' AND issuer = ? LIMIT 1",
                )
                .get(targetId, oidcIssuer)
            );
          writeAuditEvent(db, {
            actorUserId: null,
            action: "users.owner_transfer",
            resourceType: "user",
            resourceId: targetId,
            decision: "allow",
            reason: "command_line",
            data: {
              source: SOURCE,
              previousOwnerId: previousOwner?.id ?? null,
              newOwnerId: targetId,
              newOwnerPreviousRole: targetBefore?.role ?? null,
              newOwnerWasDisabled: targetBefore?.disabled ?? false,
              added:
                toObject !== null
                  ? { provider: "oidc", issuer: oidcIssuer, subject: oidcSubject }
                  : null,
              previousOwnerWildcardGrantsRemoved: wildcardGrantsRemoved,
              ...(toObject !== null
                ? {
                    sameObjectIdUnderOtherIssuer: otherIssuerRecords.map(
                      (record) => record.userId,
                    ),
                  }
                : {}),
              ...ended,
            },
            now,
          });
          const outcome: Outcome = {
            previousOwner,
            targetBefore,
            newOwner,
            wildcardGrantsRemoved,
            sessionsRevoked: ended.sessionsRevoked,
            loginTransactionsDeleted: ended.loginTransactionsDeleted,
            noCompanySignIn,
            otherIssuerRecords,
          };
          if (!yes) throw new DryRun(outcome);
          return outcome;
        })
        .immediate();

      // An owner exists now, so a setup token left in the state folder can
      // never be used: remove it (unlink never follows a link).
      if (tokenFilePresent) {
        try {
          await unlink(tokenPath);
          tokenFileRemoved = true;
        } catch (err) {
          const code = (err as { code?: string }).code;
          // Gone already: nothing to say.
          if (code !== "ENOENT") tokenRemoveError = printable(code || "unknown error");
        }
      }
      report(outcome, false);
    }
  } catch (err) {
    if (err instanceof DryRun) {
      report(err.outcome, true);
    } else if (err instanceof AlreadyOwner) {
      out.push(
        `${who(err.user)} already is the owner of this DeckTerm server and is enabled. Nothing to do; nothing was changed.`,
      );
    } else if (err instanceof Refusal) {
      console.error(`owner-transfer: ${err.message}`);
      exitCode = 1;
    } else {
      throw err;
    }
  } finally {
    db.close();
  }
} finally {
  lease.release();
}
if (out.length > 0) console.log(out.join("\n"));
process.exit(exitCode);

function report(outcome: Outcome, dryRun: boolean) {
  const { previousOwner, targetBefore, newOwner } = outcome;
  // A person this command added is named by id only: their e-mail and name
  // came from the command line and are not repeated.
  const newOwnerName = targetBefore ? who(newOwner) : printable(newOwner.id);
  const sessions = `${outcome.sessionsRevoked} sign-in session(s)`;
  const inProgress = `${outcome.loginTransactionsDeleted} sign-in(s) in progress`;
  const previousLine = previousOwner && previousOwner.id !== newOwner.id
    ? `${who(previousOwner)} ${dryRun ? "would become" : "is now"} an admin and keeps their sign-in, grants and ${previousOwner.disabled ? "disabled" : "enabled"} state; ${outcome.wildcardGrantsRemoved} wildcard grant(s) ${dryRun ? "would be" : "were"} removed and they count as reviewed, as the review "Keep admin" in Settings, Users does.`
    : null;
  let targetLine: string;
  if (!targetBefore) {
    const given =
      email && displayName
        ? ", with the e-mail and the name given on the command line"
        : email
          ? ", with the e-mail given on the command line"
          : displayName
            ? ", with the name given on the command line"
            : "";
    targetLine = `a new person with company sign-in, object ID ${printable((oidcSubject as string).slice(4))}${given}, ${dryRun ? "would be added (as Settings, Users adds a person) and become" : "was added (as Settings, Users adds a person) and is now"} the owner${dryRun ? "" : `: ${printable(newOwner.id)}`}.`;
  } else {
    const from = `${printable(targetBefore.role)}${targetBefore.disabled ? ", disabled" : ""}`;
    targetLine = `${who(targetBefore)} ${dryRun ? "would become" : "is now"} the owner (was: ${from})${targetBefore.disabled ? (dryRun ? " and would be enabled" : " and is enabled") : ""}.`;
  }
  if (dryRun) {
    out.push("Dry run: nothing was changed. Run the same command with --yes to do it.");
    out.push(`State folder: ${printable(stateDir)}`);
    out.push(
      previousOwner
        ? `The owner now: ${who(previousOwner)}, ${previousOwner.disabled ? "disabled" : "enabled"}.`
        : "This server has no owner now.",
    );
    out.push("It would change this:");
    out.push(`  - ${targetLine}`);
    if (previousLine) out.push(`  - ${previousLine}`);
    out.push(`  - Every sign-in ends: ${sessions} and ${inProgress} now; everyone signs in again.`);
    if (tokenFilePresent) out.push("  - The setup token file is removed: with an owner it can never be used.");
    if (!targetBefore && (email || displayName)) {
      out.push(
        "  - What you gave with --email and --name is stored as typed and shown to administrators (Settings, Users, and --list): check it before --yes.",
      );
    }
    out.push("  - One audit row records it (users.owner_transfer).");
  } else {
    out.push(`Done: ${newOwnerName} is now the owner of this DeckTerm server.`);
    if (!targetBefore) out.push(`  - ${targetLine}`);
    else if (targetBefore.disabled) out.push(`  - ${who(newOwner)} was disabled and is enabled again.`);
    if (previousLine) out.push(`  - ${previousLine}`);
    out.push(`  - Ended ${sessions} and removed ${inProgress}.`);
    if (tokenFileRemoved) out.push("  - Removed the setup token file: with an owner it can never be used.");
    out.push("  - One audit row written (users.owner_transfer).");
    if (tokenRemoveError) {
      out.push(
        `The setup token file could not be removed (${tokenRemoveError}). Remove it by hand: with an owner it can never be used, but it should not stay.`,
      );
    }
  }
  for (const record of outcome.otherIssuerRecords) {
    out.push(
      `Note: this object ID is also recorded for ${record.user ? who(record.user) : printable(record.userId)} under another issuer (${printable(record.issuer)}). That identity does not sign in with the current settings, so a new person is added. Once the new owner works, look at the old record in Settings, Users and disable it if it is no longer needed.`,
    );
  }
  if (outcome.noCompanySignIn) {
    out.push(
      `Warning: company sign-in is on, but ${newOwnerName} has no company sign-in identity for the issuer in the current settings (${printable(oidcIssuer)}), so they cannot sign in as the owner. Choose someone who signs in with Entra under that issuer (see --list), or add them with --to-object-id.`,
    );
  }
  if (signInCheckProblems.length > 0) {
    out.push(
      `Could not check whether the new owner can sign in: the company sign-in settings this command was given are not valid (${signInCheckProblems.map(printable).join(", ")}).`,
    );
  }
  out.push(dryRun ? "After --yes:" : "What to do next:");
  out.push("  1. Start DeckTerm: systemctl --user start deckterm.service");
  out.push("  2. The new owner signs in.");
  if (previousLine) {
    out.push("  3. If the previous owner has left, disable them in Settings, Users.");
  }
}
