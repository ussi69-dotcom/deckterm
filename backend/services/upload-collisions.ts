import { NameTooLongError, nameTooLong } from "./file-names";
import { FsExecError, type FsExecutor } from "./fs-executor";

// What happens when an upload (POST /api/files/upload) meets a name that is
// already taken in the folder. Without a choice the server refuses (409,
// reason "upload_exists") and never writes, so a page that does not ask (an
// older one) can never overwrite a file. The page then asks the person and
// sends one of two choices in the query string `onExists`:
//   keep_both  the upload gets a free name of the kind "name (1).ext", chosen
//              here, and nothing existing is touched;
//   replace    the existing file goes to the Trash first, then the upload is
//              created; if the move fails, nothing is replaced.

export type UploadChoice = "ask" | "keep_both" | "replace";

/** The choice in a request; null for a value this server does not know. */
export function parseUploadChoice(raw: unknown): UploadChoice | null {
  if (raw === undefined || raw === null || raw === "") return "ask";
  if (raw === "keep_both" || raw === "replace") return raw;
  return null;
}

/** "report.pdf" with n=1 is "report (1).pdf"; a name without an extension,
 * or one that starts with its only dot (".env"), gets the number at the end. */
export function numberedName(name: string, n: number): string {
  const dot = name.lastIndexOf(".");
  if (dot <= 0) return `${name} (${n})`;
  return `${name.slice(0, dot)} (${n})${name.slice(dot)}`;
}

/** How many numbered names keep_both tries before it gives up. */
export const UPLOAD_MAX_NUMBERED_NAMES = 999;

/** The first numbered name not in `taken`. */
export function firstFreeNumberedName(
  name: string,
  taken: ReadonlySet<string>,
): string | null {
  for (let n = 1; n <= UPLOAD_MAX_NUMBERED_NAMES; n++) {
    const candidate = numberedName(name, n);
    if (!taken.has(candidate)) return candidate;
  }
  return null;
}

/** Create a file that must not exist yet; FsExecError "exists" when it does.
 * Never replaces an entry, also not one that appears meanwhile. This is the
 * file executor's exclusive create (fs-executor.ts, createExclusive): under
 * isolation the file helper's, as the person; without isolation a private
 * temporary file published with link(), so the 25 MiB upload limit is not
 * bound by the helper's 32 MiB (base64) request envelope. */
export async function createNoReplace(
  fx: FsExecutor,
  root: string,
  relPath: string,
  content: Buffer,
  mode?: number,
): Promise<void> {
  await fx.createExclusive(root, relPath, content, mode);
}

/** Create the upload under the first free name of the kind "name (1).ext"
 * in the folder `dirRel`. Returns the name used. Lists the folder once to
 * skip names already taken; a name taken meanwhile is skipped too. A
 * numbered name longer than a file system takes is never tried: it throws
 * NameTooLongError before anything is written. */
export async function createUnderFreeName(
  fx: FsExecutor,
  root: string,
  dirRel: string,
  name: string,
  content: Buffer,
): Promise<string> {
  const taken = new Set(
    (await fx.list(root, dirRel).catch(() => [])).map((entry) => entry.name),
  );
  for (let attempt = 0; attempt < 20; attempt++) {
    const candidate = firstFreeNumberedName(name, taken);
    if (!candidate) break;
    if (nameTooLong(candidate)) throw new NameTooLongError();
    const rel = dirRel ? `${dirRel}/${candidate}` : candidate;
    try {
      await createNoReplace(fx, root, rel, content);
      return candidate;
    } catch (err) {
      if (err instanceof FsExecError && err.code === "exists") {
        taken.add(candidate);
        continue;
      }
      throw err;
    }
  }
  throw new FsExecError("exists", "no free name was found for the upload");
}
