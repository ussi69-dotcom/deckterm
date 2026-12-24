import { describe, expect, test } from "bun:test";
import { decideSetupAccess } from "./setup-access";

// Who may change things in Setup (POST /api/onboarding/apply and
// /remediate). One pure decision, used by the server's gate and by the
// status answer's `auth.maySetup`, so the page's "Open Setup" button and the
// server cannot disagree. No foundation state is involved here.

const owner = { role: "owner", disabled: false };
const admin = { role: "admin", disabled: false };
const member = { role: "member", disabled: false };

describe("decideSetupAccess", () => {
  test("legacy bypass lets anyone in, also a login with no person", () => {
    for (const user of [null, member, { ...admin, disabled: true }]) {
      for (const bootstrapped of [false, true]) {
        expect(
          decideSetupAccess({ legacyBypass: true, edgeTunnel: false, bootstrapped, user }),
        ).toEqual({ allow: true, reason: "legacy_bypass" });
      }
    }
  });

  test("edge-tunnel mode lets in everyone who is not disabled, also a login with no person", () => {
    for (const user of [null, member]) {
      for (const bootstrapped of [false, true]) {
        expect(
          decideSetupAccess({ legacyBypass: false, edgeTunnel: true, bootstrapped, user }),
        ).toEqual({ allow: true, reason: "edge_trusted_tunnel" });
      }
    }
  });

  test("a disabled person and an identity conflict are refused before edge-tunnel mode lets anyone in", () => {
    for (const bootstrapped of [false, true]) {
      for (const edgeTunnel of [false, true]) {
        const facts = { legacyBypass: false, edgeTunnel, bootstrapped };
        for (const user of [owner, admin, member]) {
          expect(decideSetupAccess({ ...facts, user: { ...user, disabled: true } })).toEqual({
            allow: false,
            reason: "user_disabled",
          });
        }
        expect(decideSetupAccess({ ...facts, identityConflict: true, user: null })).toEqual({
          allow: false,
          reason: "identity_conflict",
        });
      }
    }
  });

  test("after bootstrap the owner and administrators may", () => {
    for (const user of [owner, admin]) {
      expect(
        decideSetupAccess({ legacyBypass: false, edgeTunnel: false, bootstrapped: true, user }),
      ).toEqual({ allow: true, reason: "role_admin" });
    }
  });

  test("a member, an unknown person and a turned-off owner or administrator may not", () => {
    const facts = { legacyBypass: false, edgeTunnel: false, bootstrapped: true };
    expect(decideSetupAccess({ ...facts, user: member })).toEqual({ allow: false, reason: "missing_role" });
    expect(decideSetupAccess({ ...facts, user: null })).toEqual({ allow: false, reason: "missing_role" });
    expect(decideSetupAccess({ ...facts, user: { role: "someone_else", disabled: false } })).toEqual({
      allow: false,
      reason: "missing_role",
    });
    for (const user of [owner, admin]) {
      expect(decideSetupAccess({ ...facts, user: { ...user, disabled: true } })).toEqual({
        allow: false,
        reason: "user_disabled",
      });
    }
  });

  test("an identity conflict is refused after bootstrap, whatever the person row says", () => {
    for (const user of [null, owner, admin]) {
      expect(
        decideSetupAccess({
          legacyBypass: false,
          edgeTunnel: false,
          bootstrapped: true,
          identityConflict: true,
          user,
        }),
      ).toEqual({ allow: false, reason: "identity_conflict" });
    }
    // The legacy bypass lets anyone in before any person is looked at.
    expect(
      decideSetupAccess({ legacyBypass: true, edgeTunnel: false, bootstrapped: true, identityConflict: true, user: null }),
    ).toEqual({ allow: true, reason: "legacy_bypass" });
  });

  test("before the first owner exists, nobody may (as the gate answered before)", () => {
    for (const user of [null, owner, member]) {
      expect(
        decideSetupAccess({ legacyBypass: false, edgeTunnel: false, bootstrapped: false, user }),
      ).toEqual({ allow: false, reason: "bootstrap_required" });
    }
  });
});
