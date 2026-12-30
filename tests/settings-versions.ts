// The versions of the two lists in the settings, for the stand-ins of
// /api/settings in these tests. The same as the server's (settingsVersions and
// the compare in backend/services/person-settings.ts, which this folder cannot
// load: it needs Bun); person-settings.test.ts there compares the two.
import { createHash } from "node:crypto";

const LISTS = ["palette.savedCommands", "workspace.recentFolders"];

export function settingsVersions(settings: Record<string, unknown>): Record<string, string> {
  const versions: Record<string, string> = {};
  for (const key of LISTS) {
    if (settings[key] === undefined) continue;
    versions[key] = createHash("sha256")
      .update(JSON.stringify(settings[key]))
      .digest("hex")
      .slice(0, 16);
  }
  return versions;
}

/** False when a list has changed since the page read the versions it expects. */
export function expectedVersionsHold(
  settings: Record<string, unknown>,
  expected: Record<string, string | null> = {},
): boolean {
  const versions = settingsVersions(settings);
  return Object.entries(expected).every(([key, version]) => (versions[key] ?? null) === version);
}
