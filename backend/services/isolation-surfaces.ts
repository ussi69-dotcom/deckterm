// Per-user isolation (plan slice I12): the one list of surfaces that are not
// available while each person works under their own Unix account. Both
// isolation deny functions in server.ts, the network-git refusal, the
// operator attach refusal and the brokered upload limit read their surface
// name and reason from here, and GET /api/foundation/status lists the same
// entries (runtime.unavailableSurfaces), so the page's buttons and the
// server's refusals cannot drift apart. The page has one sentence per entry
// (web/access-denied.js).

export const ISOLATION_UNSUPPORTED = "os_isolation_unsupported";
export const ISOLATION_PENDING = "os_isolation_pending";

/** The largest file an upload may have under isolation: the root helper's
 * file protocol carries at most this much (the editor's limit). */
export const ISOLATION_UPLOAD_MAX_BYTES = 2 * 1024 * 1024;

export const ISOLATION_UNAVAILABLE_SURFACES = Object.freeze([
  // Supervised tasks: workspaces live under the service-owned state folder.
  Object.freeze({ surface: "tasks", reason: ISOLATION_UNSUPPORTED }),
  // Push, pull and fetch: they need the person's own credentials.
  Object.freeze({ surface: "git", reason: ISOLATION_UNSUPPORTED }),
  // Operator views: operators belong to the service account.
  Object.freeze({ surface: "operators", reason: ISOLATION_UNSUPPORTED }),
  // Quick-open file list: the walk is not brokered yet.
  Object.freeze({ surface: "files_tree", reason: ISOLATION_PENDING }),
  // Uploads above the root helper's file limit.
  Object.freeze({
    surface: "upload",
    reason: ISOLATION_PENDING,
    limitBytes: ISOLATION_UPLOAD_MAX_BYTES,
  }),
] as const);

type Entry = (typeof ISOLATION_UNAVAILABLE_SURFACES)[number];
export type IsolationSurface = Entry["surface"];
/** The surfaces refused with the given reason. */
export type IsolationSurfaceWith<R extends string> = Extract<
  Entry,
  { reason: R }
>["surface"];

/** A defence-in-depth refusal that is never listed: requireFileAccess()
 * refuses "files" under isolation, but no file route reaches it then (every
 * file route is brokered; only its legacy branches call it). */
export const ISOLATION_BACKSTOP_SURFACE = "files";

/** The entry of one listed surface. */
export function isolationSurface<S extends IsolationSurface>(
  surface: S,
): Extract<Entry, { surface: S }> {
  const entry = ISOLATION_UNAVAILABLE_SURFACES.find((e) => e.surface === surface);
  if (!entry) throw new Error(`unknown isolation surface: ${surface}`);
  return entry as Extract<Entry, { surface: S }>;
}

/** What GET /api/foundation/status lists: nothing with isolation off. */
export function listUnavailableSurfaces(
  isolationEnabled: boolean,
): Array<{ surface: string; reason: string; limitBytes?: number }> {
  if (!isolationEnabled) return [];
  return ISOLATION_UNAVAILABLE_SURFACES.map((entry) => ({ ...entry }));
}
