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
        expect(decideServiceAct({ ...facts, ...flags }, { isExample: false, isSignedIn: true })).toEqual(decision);
        // Nor does a person whom everybody gets who comes without a login.
        expect(decideServiceAct({ ...facts, ...flags }, { isExample: false, isSignedIn: false }).allow).toBe(false);
      });
    }

    test("an example service, " + who, () => {
      const how = { isExample: true, isSignedIn: false };
      expect(decideServiceAct({ ...facts, ...MODES.neither }, how)).toEqual(decision);
      expect(decideServiceAct({ ...facts, ...MODES["legacy bypass"] }, how)).toEqual({
        allow: true,
        reason: "legacy_bypass",
      });
      // The tunnel lets a login in, but nobody who is disabled or in conflict with a person.
      const isRefusedFirst = facts.identityConflict === true || facts.user?.disabled === true;
      expect(decideServiceAct({ ...facts, ...MODES["tunnel for one person"] }, how)).toEqual(
        isRefusedFirst ? decision : { allow: true, reason: "edge_trusted_tunnel" },
      );
    });
  }

  test("the facts that were handed in stay as they were", () => {
    const facts: SetupAccessFacts = { legacyBypass: true, edgeTunnel: true, bootstrapped: true, user: null };
    decideServiceAct(facts, { isExample: false, isSignedIn: true });
    expect(facts).toEqual({ legacyBypass: true, edgeTunnel: true, bootstrapped: true, user: null });
  });
});
