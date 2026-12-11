import { describe, expect, test } from "bun:test";
import {
  decideNewPersonAllowed,
  isTrustedTeamDeclared,
  type TeamGuardAction,
} from "./team-guard";

// Slice I1 (isolation plan §5.9, M2): with isolation off every person runs as
// the one service account, so adding a second person is refused unless the
// install declares a trusted team. The table below is the whole rule: it
// refuses only with isolation off, no declaration and no legacy bypass.

const ACTIONS: TeamGuardAction[] = ["invite", "grant", "reenable"];
const BOOLS = [false, true];

describe("decideNewPersonAllowed: full decision table", () => {
  for (const isolation of BOOLS) {
    for (const trustedTeam of BOOLS) {
      for (const legacyBypass of BOOLS) {
        for (const action of ACTIONS) {
          for (const targetIsOwner of BOOLS) {
            // Inviting always adds a person; a grant or a re-enable adds one
            // only when its target is not the owner.
            const addsPerson = action === "invite" || !targetIsOwner;
            const refused =
              !isolation && !trustedTeam && !legacyBypass && addsPerson;
            const name = `isolation=${isolation} trustedTeam=${trustedTeam} legacyBypass=${legacyBypass} action=${action} targetIsOwner=${targetIsOwner} -> ${refused ? "refuse" : "allow"}`;
            test(name, () => {
              const decision = decideNewPersonAllowed({
                isolation,
                trustedTeam,
                legacyBypass,
                action,
                targetIsOwner,
              });
              if (refused) {
                expect(decision).toEqual({
                  allowed: false,
                  reason: "team_requires_isolation",
                });
              } else {
                expect(decision).toEqual({ allowed: true });
              }
            });
          }
        }
      }
    }
  }
});

test("exactly the isolation-off, undeclared, no-bypass cells refuse", () => {
  let refusals = 0;
  for (const isolation of BOOLS)
    for (const trustedTeam of BOOLS)
      for (const legacyBypass of BOOLS)
        for (const action of ACTIONS)
          for (const targetIsOwner of BOOLS) {
            const d = decideNewPersonAllowed({
              isolation,
              trustedTeam,
              legacyBypass,
              action,
              targetIsOwner,
            });
            if (!d.allowed) {
              refusals += 1;
              expect(isolation).toBe(false);
              expect(trustedTeam).toBe(false);
              expect(legacyBypass).toBe(false);
            }
          }
  // invite (owner flag ignored) x2 + grant to a non-owner + re-enable of a
  // non-owner.
  expect(refusals).toBe(4);
});

test("isTrustedTeamDeclared: only the exact value 1 declares a trusted team", () => {
  expect(isTrustedTeamDeclared({ DECKTERM_TRUSTED_TEAM: "1" })).toBe(true);
  for (const value of [undefined, "", "0", "true", "yes", " 1", "1 "]) {
    expect(isTrustedTeamDeclared({ DECKTERM_TRUSTED_TEAM: value })).toBe(false);
  }
  expect(isTrustedTeamDeclared({})).toBe(false);
});

// Round 3 (security review): raising a person's role (member to admin) gives
// a person more power over the shared service account, so it is guarded like
// the other three actions. The owner is never a target (owner immutable).
describe("decideNewPersonAllowed: raising a role", () => {
  for (const isolation of BOOLS) {
    for (const trustedTeam of BOOLS) {
      for (const legacyBypass of BOOLS) {
        const refused = !isolation && !trustedTeam && !legacyBypass;
        test(`raise isolation=${isolation} trustedTeam=${trustedTeam} legacyBypass=${legacyBypass} -> ${refused ? "refuse" : "allow"}`, () => {
          const decision = decideNewPersonAllowed({
            isolation,
            trustedTeam,
            legacyBypass,
            action: "raise",
            targetIsOwner: false,
          });
          expect(decision).toEqual(
            refused
              ? { allowed: false, reason: "team_requires_isolation" }
              : { allowed: true },
          );
        });
      }
    }
  }
});
