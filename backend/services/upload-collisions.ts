import { chmod, link, rm, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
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
 * Never replaces an entry, also not one that appears meanwhile. Under
 * isolation it is the file helper's exclusive create, as the person. Without
 * isolation (one service account) the content is written to a private
 * temporary file beside the target and hard-linked to the name (link() never
 * replaces anything), because the helper's request limit (32 MiB, base64)
 * is smaller than the 25 MiB upload limit. */
export async function createNoReplace(
  fx: FsExecutor,
  root: string,
  relPath: string,
  content: Buffer,
  mode?: number,
): Promise<void> {
  if (fx.brokered) {
    await fx.create(root, relPath, content, mode);
    return;
  }
  const target = relPath ? join(root, relPath) : root;
  const tmp = join(
    dirname(target),
    `.deckterm-upload-${process.pid}-${Math.random().toString(36).slice(2)}`,
  );
  await writeFile(tmp, content, { mode: 0o600, flag: "wx" });
  try {
    await chmod(tmp, mode ?? 0o666 & ~process.umask());
    try {
      await link(tmp, target);
    } catch (err) {
      if ((err as { code?: string })?.code === "EEXIST")
        throw new FsExecError("exists", "a file with that name already exists");
      throw err;
    }
  } finally {
    await rm(tmp, { force: true }).catch(() => {});
  }
}

/** Create the upload under the first free name of the kind "name (1).ext"
 * in the folder `dirRel`. Returns the name used. Lists the folder once to
 * skip names already taken; a name taken meanwhile is skipped too. */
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
