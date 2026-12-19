import { lstat, rm } from "node:fs/promises";

export interface RemoveTreeOptions {
  /** How many times the remove is tried before it gives up (default 8). */
  attempts?: number;
  /** The pause between two tries, in milliseconds (default 25). */
  pauseMs?: number;
  /** The remove itself. Tests pass one that leaves something behind. */
  removeOnce?: (path: string) => Promise<void>;
}

/** The folder was still there after the last try. */
export class RemoveTreeError extends Error {
  readonly path: string;
  readonly attempts: number;

  constructor(path: string, attempts: number) {
    super(path + " is still there after " + attempts + " tries to remove it");
    this.name = "RemoveTreeError";
    this.path = path;
    this.attempts = attempts;
  }
}

async function isGone(path: string): Promise<boolean> {
  try {
    await lstat(path);
    return false;
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") return true;
    throw err;
  }
}

/**
 * Removes a folder with everything in it and returns only when it is gone.
 *
 * A recursive remove that ignores missing entries can end without an error
 * and leave the rest of the folder when something else removes one of its
 * entries at the same moment. So the result is looked at and the remove is
 * repeated. A folder that is still there after the last try is an error,
 * never a silent success. A path that does not exist is no error.
 */
export async function removeTreeUntilGone(
  path: string,
  options: RemoveTreeOptions = {},
): Promise<void> {
  const attempts = Math.max(1, Math.floor(options.attempts ?? 8));
  const pauseMs = Math.max(0, options.pauseMs ?? 25);
  const removeOnce =
    options.removeOnce ??
    ((target: string) => rm(target, { recursive: true, force: true }));
  for (let attempt = 1; attempt <= attempts; attempt++) {
    await removeOnce(path);
    if (await isGone(path)) return;
    if (attempt < attempts) await Bun.sleep(pauseMs);
  }
  throw new RemoveTreeError(path, attempts);
}
