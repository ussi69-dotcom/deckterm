// Slice I1 of the isolation plan (docs/plans/2026-12-12-isolation-survives-restart-design.md
// §5.9, M2). With per-user isolation off, every person DeckTerm serves runs as
// the one service account, so a second person gets the first person's power.
// Adding a person is therefore refused unless the administrator has declared,
// in the environment, that everyone on this install is a trusted team. Pure:
// the caller reads the environment and writes the audit row.

// "raise": a role change to a role with more capabilities (member to admin);
// it gives an existing person more power over the shared service account.
export type TeamGuardAction = "invite" | "grant" | "reenable" | "raise";

export type TeamGuardDecision =
  | { allowed: true }
  | { allowed: false; reason: "team_requires_isolation" };

/** The declaration is an installation decision, not a browser setting: only
 *  the exact value "1" counts, so a stray "true" or "0" never opens the door. */
export function isTrustedTeamDeclared(
  env: Record<string, string | undefined>,
): boolean {
  return env.DECKTERM_TRUSTED_TEAM === "1";
}

export function decideNewPersonAllowed(input: {
  isolation: boolean;
  trustedTeam: boolean;
  legacyBypass: boolean;
  action: TeamGuardAction;
  targetIsOwner: boolean;
}): TeamGuardDecision {
  // Isolation gives each person their own Unix account; the legacy bypass
  // (development and CI only) has no authorization at all, so a guard there
  // would protect nothing.
  if (input.isolation || input.trustedTeam || input.legacyBypass) {
    return { allowed: true };
  }
  // The owner exists from bootstrap and is covered by the role bundle, so a
  // grant to (or re-enable of) the owner adds nobody. An invite always adds
  // someone. The owner's role never changes through the API, so a raise
  // always has a non-owner target.
  if (input.action !== "invite" && input.targetIsOwner) {
    return { allowed: true };
  }
  return { allowed: false, reason: "team_requires_isolation" };
}
