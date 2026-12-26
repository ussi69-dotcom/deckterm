// Who may change things in Setup (POST /api/onboarding/apply and
// /api/onboarding/remediate): one decision, from facts the caller gathers.
// The server's gate (requireOnboardingAdmin in server.ts) writes its audit
// rows around it, and GET /api/foundation/status answers the same decision
// as `auth.maySetup`, so the page offers "Open Setup" exactly to the people
// the server lets in (web/access-denied.js). The button is a courtesy; this
// gate is the protection.

export type SetupAccessFacts = {
  /** DECKTERM_LEGACY_NO_BOOTSTRAP in CI, tests or development. */
  legacyBypass: boolean;
  /** DECKTERM_PUBLISH_MODE=cloudflare-tunnel: one person behind the edge. */
  edgeTunnel: boolean;
  /** An owner exists. */
  bootstrapped: boolean;
  /** Finding the caller's person hit a self-heal collision
   *  (IdentityConflictError): refused, as every other gate does. */
  identityConflict?: boolean;
  /** The caller's DeckTerm person (the resolved one, see setupAccessFacts in
   *  server.ts), or null when the login has none. */
  user: { role: string; disabled?: boolean } | null;
};

export type SetupAccessDecision =
  | { allow: true; reason: "legacy_bypass" | "edge_trusted_tunnel" | "role_admin" }
  | {
      allow: false;
      reason: "bootstrap_required" | "identity_conflict" | "missing_role" | "user_disabled";
    };

export function decideSetupAccess(facts: SetupAccessFacts): SetupAccessDecision {
  // The order of requireFoundationCapability (server.ts), so Setup and host
  // access agree on a person: an identity conflict and a disabled person are
  // refused before the tunnel mode lets the login in. A login without a
  // person cannot be disabled: in the tunnel mode it is let in.
  if (facts.legacyBypass) return { allow: true, reason: "legacy_bypass" };
  if (facts.identityConflict) return { allow: false, reason: "identity_conflict" };
  const user = facts.user;
  if (user?.disabled) return { allow: false, reason: "user_disabled" };
  if (facts.edgeTunnel) return { allow: true, reason: "edge_trusted_tunnel" };
  if (!facts.bootstrapped) return { allow: false, reason: "bootstrap_required" };
  if (!user) return { allow: false, reason: "missing_role" };
  if (user.role !== "owner" && user.role !== "admin") {
    return { allow: false, reason: "missing_role" };
  }
  return { allow: true, reason: "role_admin" };
}
