// The rule for the ID the owner types when adding a person in Cloudflare
// Access mode (POST /api/users): the `sub` of Cloudflare's token, as the
// person's "You do not have a DeckTerm account yet" card shows it.
//
// The rule is for what the owner types, at creation only. It is not a UUID
// check on purpose: Cloudflare's IDs are UUIDs today, but a rule stricter than
// needed that turned out wrong would stop an owner from adding a real person.
// Rows that exist and the way a signed-in person is recognised are untouched.

/** The longest ID accepted, in characters. */
export const ACCESS_SUBJECT_MAX_LENGTH = 128;

export type AccessSubjectCheck = "ok" | "required" | "invalid";

// One or more printable ASCII characters other than a space (0x21 to 0x7E).
const ACCESS_SUBJECT_PATTERN = /^[\x21-\x7e]+$/;

/**
 * Checks an ID after trimming: "required" when it is empty, "invalid" when it
 * is longer than ACCESS_SUBJECT_MAX_LENGTH or holds a character outside 0x21
 * to 0x7E (a space, a tab, a line break, a control character or any
 * non-ASCII character), else "ok".
 */
export function checkAccessSubject(value: unknown): AccessSubjectCheck {
  const subject = typeof value === "string" ? value.trim() : "";
  if (!subject) return "required";
  if (subject.length > ACCESS_SUBJECT_MAX_LENGTH) return "invalid";
  return ACCESS_SUBJECT_PATTERN.test(subject) ? "ok" : "invalid";
}
