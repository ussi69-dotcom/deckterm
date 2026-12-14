// The multiuser enablement gate of per-user isolation (B3 §1.6, invariant
// §9.8), as data. Start-up with DECKTERM_OS_ISOLATION=1 (backend/server.ts,
// startOwnedWebServer) refuses while any violation below holds, and writes the
// multiuser.gate audit row; the isolation switch command
// (scripts/isolation-on.ts) refuses the same violations before it writes
// anything. Both call this one function, so the two cannot drift apart.
//
// It only reads: the users, the wildcard grant principals and the given
// environment. The sentences each caller prints stay with the caller.

import type { Database } from "bun:sqlite";
import { isLegacyBootstrapBypassAllowed } from "./foundation-authorization";
import {
  listFoundationUsers,
  listWildcardGrantPrincipals,
  type FoundationEnv,
  type FoundationUser,
} from "./foundation-state";

export type MultiuserGateViolation =
  | "no_owner"
  | "unreviewed_admin"
  | "unreviewed_wildcard_grants"
  | "legacy_bypass_conflict";

export type MultiuserGateFindings = {
  owner: FoundationUser | null;
  unreviewedAdmins: FoundationUser[];
  /** Wildcard-grant principals whose own role is not "owner" (an admin, a
   *  member, or an orphan principal with no users row at all). */
  wildcardPrincipals: ReturnType<typeof listWildcardGrantPrincipals>;
  /** DECKTERM_LEGACY_NO_BOOTSTRAP=1 is in effect in this environment. */
  legacyBypass: boolean;
  /** In this order: no_owner, unreviewed_admin, unreviewed_wildcard_grants,
   *  legacy_bypass_conflict. Empty: the gate passes. */
  violations: MultiuserGateViolation[];
};

export function evaluateMultiuserGate(
  db: Database,
  env: FoundationEnv,
): MultiuserGateFindings {
  const users = listFoundationUsers(db);
  const owner = users.find((user) => user.role === "owner") ?? null;
  const unreviewedAdmins = users.filter(
    (user) => user.role === "admin" && user.multiuserReviewedAt === null,
  );
  // The owner's implicit bundle is exempt; every other wildcard-bearing
  // principal must be reviewed.
  const wildcardPrincipals = listWildcardGrantPrincipals(db).filter(
    (principal) => principal.role !== "owner",
  );
  // DECKTERM_LEGACY_NO_BOOTSTRAP bypasses DB-backed authorization on
  // terminal/root surfaces, so "disabled wins" and the role/grant precedence
  // the gate protects cannot hold under it: the combination fails closed.
  const legacyBypass = isLegacyBootstrapBypassAllowed(env);
  const violations: MultiuserGateViolation[] = [];
  if (!owner) violations.push("no_owner");
  if (unreviewedAdmins.length > 0) violations.push("unreviewed_admin");
  if (wildcardPrincipals.length > 0) violations.push("unreviewed_wildcard_grants");
  if (legacyBypass) violations.push("legacy_bypass_conflict");
  return { owner, unreviewedAdmins, wildcardPrincipals, legacyBypass, violations };
}
