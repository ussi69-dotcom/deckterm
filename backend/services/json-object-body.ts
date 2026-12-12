/**
 * Request bodies that the API routes read as JSON objects.
 *
 * A route that reads named fields from its body (`body.path`, `const { cwd } =
 * body`) must never see `null`, a number, a string or an array: reading a
 * field of `null` throws and the caller gets a 500. Broken JSON and an empty
 * body already became `{}`; this treats every body that is not a plain object
 * the same way, so the route answers with its own "missing field" refusal.
 */

/** The value itself when it is a plain object (not null, not an array), else `{}`. */
export function jsonObjectOrEmpty(value: unknown): Record<string, any> {
  return value !== null && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, any>)
    : {};
}

/**
 * Parses a request body and keeps it only when it is a plain object; broken
 * JSON, an empty body and any other JSON value give `{}`. Typed `any`, like
 * the `c.req.json()` it replaces, so each route keeps its own annotation.
 */
export async function readJsonObjectBody(source: {
  json(): Promise<unknown>;
}): Promise<any> {
  try {
    return jsonObjectOrEmpty(await source.json());
  } catch {
    return {};
  }
}
