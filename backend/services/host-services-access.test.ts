import { describe, expect, test } from "bun:test";
import { decideServiceAct } from "./host-services-access";
import type { SetupAccessFacts } from "./setup-access";

// Who may start, stop or restart a service. No foundation state is involved here.

const MODES = {
  neither: { legacyBypass: false, edgeTunnel: false },
  "legacy bypass": { legacyBypass: true, edgeTunnel: false },
  "tunnel for one person": { legacyBypass: false, edgeTunnel: true },
};

type Who = Omit<SetupAccessFacts, "legacyBypass" | "edgeTunnel">;

/** Who asks, and what the decision is where no mode lets everybody in. */
const PEOPLE: ReadonlyArray<[string, Who, ReturnType<typeof decideServiceAct>]> = [
  ["an owner", { bootstrapped: true, user: { role: "owner", disabled: false } }, { allow: true, reason: "role_admin" }],
  ["an administrator", { bootstrapped: true, user: { role: "admin" } }, { allow: true, reason: "role_admin" }],
  ["a member", { bootstrapped: true, user: { role: "member" } }, { allow: false, reason: "missing_role" }],
  [
    "an owner who is disabled",
    { bootstrapped: true, user: { role: "owner", disabled: true } },
    { allow: false, reason: "user_disabled" },
  ],
  ["a login without a person", { bootstrapped: true, user: null }, { allow: false, reason: "missing_role" }],
  [
    "a login that is in conflict with a person",
    { bootstrapped: true, identityConflict: true, user: { role: "owner" } },
    { allow: false, reason: "identity_conflict" },
  ],
  ["somebody before there is an owner", { bootstrapped: false, user: null }, { allow: false, reason: "bootstrap_required" }],
];

describe("decideServiceAct", () => {
  for (const [who, facts, decision] of PEOPLE) {
    for (const [mode, flags] of Object.entries(MODES)) {
      test("a real service, " + who + ", mode: " + mode, () => {
        // No mode stands in for a person here.
        expect(decideServiceAct({ ...facts, ...flags }, false)).toEqual(decision);
      });
    }

    test("an example service, " + who, () => {
      expect(decideServiceAct({ ...facts, ...MODES.neither }, true)).toEqual(decision);
      expect(decideServiceAct({ ...facts, ...MODES["legacy bypass"] }, true)).toEqual({
        allow: true,
        reason: "legacy_bypass",
      });
      expect(decideServiceAct({ ...facts, ...MODES["tunnel for one person"] }, true)).toEqual({
        allow: true,
        reason: "edge_trusted_tunnel",
      });
    });
  }

  test("the facts that were handed in stay as they were", () => {
    const facts: SetupAccessFacts = { legacyBypass: true, edgeTunnel: true, bootstrapped: true, user: null };
    decideServiceAct(facts, false);
    expect(facts).toEqual({ legacyBypass: true, edgeTunnel: true, bootstrapped: true, user: null });
  });
});
