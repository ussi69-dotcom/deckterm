import { expect, test } from "bun:test";
import {
  needsAccountNotice,
  type AccountNoticeFacts,
} from "./account-notice";

// The one state where GET /api/foundation/status says auth.notInvited: a
// verified Cloudflare Access sign-in that found no person, after bootstrap,
// with no legacy bypass and outside the one-person tunnel mode.
const NOT_INVITED: AccountNoticeFacts = {
  actorSource: "cloudflare_access",
  legacyBypass: false,
  edgeTunnel: false,
  bootstrapped: true,
  identityConflict: false,
  user: null,
};

test("a verified Cloudflare Access sign-in without a person gets the notice", () => {
  expect(needsAccountNotice(NOT_INVITED)).toBe(true);
});

const NO_NOTICE: Array<[string, Partial<AccountNoticeFacts>]> = [
  ["legacy bypass", { legacyBypass: true }],
  ["tunnel mode", { edgeTunnel: true }],
  ["before bootstrap", { bootstrapped: false }],
  ["a company sign-in actor", { actorSource: "oidc" }],
  ["a legacy actor", { actorSource: "legacy_dev" }],
  ["a tunnel actor", { actorSource: "cloudflare_tunnel" }],
  ["a known person", { user: { disabled: false } }],
  // A turned-off person has a row: their refusals say user_disabled.
  ["a disabled known person", { user: { disabled: true } }],
  ["an identity conflict", { identityConflict: true }],
];

for (const [name, change] of NO_NOTICE) {
  test(`no notice for ${name}`, () => {
    expect(needsAccountNotice({ ...NOT_INVITED, ...change })).toBe(false);
  });
}
