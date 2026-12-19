// How long a file or folder name may be.
//
// The usual Linux file systems take a name (one part of a path) of at most
// 255 bytes and a whole path of at most 4095 bytes (NAME_MAX and PATH_MAX
// less its closing zero). Both limits count bytes of UTF-8, not characters:
// 100 characters of Japanese are 300 bytes. A longer name cannot be created,
// so the file routes refuse it with one plain answer before they touch a
// file, instead of ending in a failure the person cannot read. A file
// system with a shorter limit, or a whole path that only the file system
// can measure (links resolved), still ends in ENAMETOOLONG; that error gets
// the same answer (isNameTooLongError).

export const NAME_MAX_BYTES = 255;
export const PATH_MAX_BYTES = 4095;

/** The answer of every file route to a name it cannot create (HTTP 400). */
export const NAME_TOO_LONG_ANSWER = {
  error: "The name is too long",
  reason: "bad_request",
} as const;

/** Is this one name (no slashes) longer than a file system takes? */
export function nameTooLong(name: string): boolean {
  return Buffer.byteLength(name, "utf8") > NAME_MAX_BYTES;
}

/** Does this path have a part longer than a name may be, or is the whole
 *  path longer than a path may be? */
export function pathTooLong(path: string): boolean {
  return (
    Buffer.byteLength(path, "utf8") > PATH_MAX_BYTES ||
    path.split("/").some(nameTooLong)
  );
}

/** Thrown where DeckTerm itself makes a name that turns out too long (the
 *  numbered name of an upload's "keep both"). It carries the code of the
 *  file system's own error, so one check answers both. */
export class NameTooLongError extends Error {
  readonly code = "ENAMETOOLONG";
  constructor(message = "the name is too long") {
    super(message);
    this.name = "NameTooLongError";
  }
}

/** The file system's ENAMETOOLONG, or a NameTooLongError. */
export function isNameTooLongError(err: unknown): boolean {
  return (
    typeof err === "object" &&
    err !== null &&
    (err as { code?: unknown }).code === "ENAMETOOLONG"
  );
}
