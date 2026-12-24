// Release ids and their order, shared by scripts/install-record.ts (the
// upgrade's "older" check) and scripts/root-helper-check.ts (which kept
// release the installed root helper is). Pure: no file, no process.

/** A release id: what the release driver names a release folder by. */
export const RELEASE_ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;
/** semver.org 2.0.0, without build metadata (a "+" is not a release id character). */
const SEMVER_PATTERN = /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(-[0-9A-Za-z-]+(\.[0-9A-Za-z-]+)*)?$/;

/** A checkout's release id, as scripts/install.ts names it: the version of
 *  package.json (which may itself be a pre-release, such as 1.0.0-rc.3), a
 *  dash and 7 to 40 hex digits of the commit. It reads as a Semantic Version
 *  pre-release, but its order (by commit text) says nothing about which is
 *  newer: 1.0.0-rc.17 would sort below 1.0.0-rc.3-0123456789ab, because a
 *  number sorts below a text. So isOlderVersion never orders it. Any id that
 *  ends this way counts. */
export function isCheckoutReleaseId(id: string): boolean {
  return /^[0-9]+\.[0-9]+\.[0-9]+(-[0-9A-Za-z.-]+)?-[0-9a-f]{7,40}$/.test(id);
}

/** True when both are Semantic Versions and a is older than b. A release id
 *  that is not a version, or that is a checkout's (a version and a commit),
 *  is never ordered: false in both directions. */
export function isOlderVersion(a: string, b: string): boolean {
  if (!SEMVER_PATTERN.test(a) || !SEMVER_PATTERN.test(b)) return false;
  if (isCheckoutReleaseId(a) || isCheckoutReleaseId(b)) return false;
  return Bun.semver.order(a, b) < 0;
}
