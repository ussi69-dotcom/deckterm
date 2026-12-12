import { stat } from "node:fs/promises";

/**
 * Isolation plan slice I10 (round 2): the uid that owns a running process,
 * read from /proc/<pid>; null when it cannot be read (no such process, or a
 * /proc that hides it). The runtime sync reads a brokered pane's process tree
 * only when the pane process the person's tmux server names is that person's
 * own.
 */
export async function readProcessOwnerUid(pid: number): Promise<number | null> {
  if (!Number.isInteger(pid) || pid <= 0) return null;
  try {
    return (await stat(`/proc/${pid}`)).uid;
  } catch {
    return null;
  }
}
