// Release ids and their order, shared by scripts/install-record.ts (the
// upgrade's "older" check), scripts/root-helper-check.ts (which kept release
// the installed root helper is), scripts/check-release-metadata.ts and
// scripts/build-release.ts (which version a release may carry). Pure: no file,
// no process.

/** A release id: what the release driver names a release folder by. */
export const RELEASE_ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;
/** semver.org 2.0.0, without build metadata (a "+" is not a release id character). */
const SEMVER_PATTERN = /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(-[0-9A-Za-z-]+(\.[0-9A-Za-z-]+)*)?$/;

/** A checkout's release id, as scripts/install.ts names it: the version of
 *  package.json (which may itself be a pre-release, such as 1.0.0-rc.3), a
 *  dash and 7 to 40 hex digits of the commit. It reads as a Semantic Version
 *  pre-release, but its order (by commit text) says nothing about which is
 *  newer: 1.0.0-rc.17 would sort below 1.0.0-rc.3-0123456789ab, because a
 *  number sorts below a text. So isOlderVersion never orders it. The form
 *  belongs to checkouts alone: scripts/check-release-metadata.ts and
 *  scripts/build-release.ts refuse a version that has it. The commit part is
 *  lower-case because git prints it so, and the installer adds nothing else. */
export function isCheckoutReleaseId(id: string): boolean {
  return /^[0-9]+\.[0-9]+\.[0-9]+(-[0-9A-Za-z.-]+)?-[0-9a-f]{7,40}$/.test(id);
}

/** Why a release may not carry a version that isCheckoutReleaseId accepts,
 *  worded to follow the version. */
export const CHECKOUT_FORM_REFUSAL =
  "has the form of a git checkout's release id: a version that ends in a dash and 7 to 40 hex digits " +
  "is kept for installs made from a checkout, which an upgrade never orders as older or newer";

/** True when both are Semantic Versions and a is older than b. A release id
 *  that is not a version, or that is a checkout's (a version and a commit),
 *  is never ordered: false in both directions. */
export function isOlderVersion(a: string, b: string): boolean {
  if (!SEMVER_PATTERN.test(a) || !SEMVER_PATTERN.test(b)) return false;
  if (isCheckoutReleaseId(a) || isCheckoutReleaseId(b)) return false;
  return Bun.semver.order(a, b) < 0;
}
