import type { DeckTermActor } from "./foundation-actors";

// Whether GET /api/foundation/status tells the caller that they need a
// DeckTerm account and have none (auth.notInvited). The page then shows a card
// with the caller's own e-mail and ID instead of refusals that assume an
// account. True only in the one state where an account is required and
// missing: a Cloudflare Access sign-in the server verified, no legacy bypass,
// not the one-person tunnel mode, an owner exists, and the caller's identity
// found no person. In every other state the field is left out, so the answer
// stays what it was.

export type AccountNoticeFacts = {
  /** The source of the caller's actor (services/foundation-actors.ts). */
  actorSource: DeckTermActor["source"];
  /** DECKTERM_LEGACY_NO_BOOTSTRAP in CI, tests or development. */
  legacyBypass: boolean;
  /** DECKTERM_PUBLISH_MODE=cloudflare-tunnel: one person behind the edge. */
  edgeTunnel: boolean;
  /** An owner exists. */
  bootstrapped: boolean;
  /** Finding the caller's person hit a self-heal collision
   *  (IdentityConflictError). */
  identityConflict: boolean;
  /** The caller's DeckTerm person, enabled or turned off, or null when the
   *  login has none. */
  user: { disabled: boolean } | null;
};

/**
 * The configured owner e-mail (bootstrap.expectedEmail) as GET
 * /api/foundation/status gives it: null to a caller that gets the account
 * notice. Such a caller signed in but has no DeckTerm account, so the owner's
 * address is nothing they need; every other caller gets it as stored.
 */
export function statusExpectedEmail(
  expectedEmail: string | null,
  notInvited: boolean,
): string | null {
  return notInvited ? null : expectedEmail;
}

export function needsAccountNotice(facts: AccountNoticeFacts): boolean {
  if (facts.actorSource !== "cloudflare_access") return false;
  if (facts.legacyBypass) return false;
  if (facts.edgeTunnel) return false;
  if (!facts.bootstrapped) return false;
  if (facts.identityConflict) return false;
  return facts.user === null;
}
