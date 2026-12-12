// runtime.json: what the running server is really bound to (installer plan,
// slice 5). Written into the state folder right after the server binds, so
// the doctors report the real port instead of guessing one. It holds only the
// process id, bind host, port, publish mode, release and start time: no
// secret, no token. Mode 0600, replaced atomically (a new file in the same
// folder, then a rename), removed again when the server stops cleanly.

import { randomBytes } from "node:crypto";
import { readFileSync, unlinkSync } from "node:fs";
import { chmod, open, readFile, rename, unlink } from "node:fs/promises";
import { join } from "node:path";

export const RUNTIME_FILE = "runtime.json";

export type RuntimeInfo = {
  pid: number;
  host: string;
  port: number;
  publishMode: string;
  release: string;
  startedAt: string;
};

let boundRuntime: { host: string; port: number } | null = null;

/** The address this process's server is bound to, or null before binding
 *  (and in tests that only build the app). */
export function getBoundRuntime(): { host: string; port: number } | null {
  return boundRuntime;
}

export function setBoundRuntime(value: { host: string; port: number } | null): void {
  boundRuntime = value ? { host: value.host, port: value.port } : null;
}

/** Only the listed fields, so nothing else can slip into the file. */
function pick(info: RuntimeInfo): RuntimeInfo {
  return {
    pid: info.pid,
    host: info.host,
    port: info.port,
    publishMode: info.publishMode,
    release: info.release,
    startedAt: info.startedAt,
  };
}

export async function writeRuntimeFile(stateDir: string, info: RuntimeInfo): Promise<string> {
  const target = join(stateDir, RUNTIME_FILE);
  const temp = join(stateDir, `.${RUNTIME_FILE}.${process.pid}.${randomBytes(6).toString("hex")}.tmp`);
  const handle = await open(temp, "wx", 0o600);
  try {
    await handle.writeFile(`${JSON.stringify(pick(info), null, 2)}\n`, "utf8");
  } finally {
    await handle.close();
  }
  try {
    await chmod(temp, 0o600);
    await rename(temp, target);
  } catch (err) {
    await unlink(temp).catch(() => {});
    throw err;
  }
  return target;
}

export type RuntimeFileRead =
  | { status: "ok"; info: RuntimeInfo }
  | { status: "missing" }
  | { status: "invalid" };

export async function readRuntimeFile(stateDir: string): Promise<RuntimeFileRead> {
  let text: string;
  try {
    text = await readFile(join(stateDir, RUNTIME_FILE), "utf8");
  } catch (err: any) {
    if (err?.code === "ENOENT") return { status: "missing" };
    return { status: "invalid" };
  }
  try {
    const data = JSON.parse(text);
    if (
      !data ||
      typeof data !== "object" ||
      !Number.isInteger(data.pid) ||
      data.pid <= 0 ||
      !Number.isInteger(data.port) ||
      data.port <= 0 ||
      data.port > 65535 ||
      typeof data.host !== "string"
    ) {
      return { status: "invalid" };
    }
    return {
      status: "ok",
      info: {
        pid: data.pid,
        host: data.host,
        port: data.port,
        publishMode: String(data.publishMode ?? ""),
        release: String(data.release ?? ""),
        startedAt: String(data.startedAt ?? ""),
      },
    };
  } catch {
    return { status: "invalid" };
  }
}

/** Removes runtime.json when this process wrote it (a newer server may have
 *  replaced it). Synchronous, for the shutdown path that exits right after. */
export function removeRuntimeFileSync(stateDir: string, pid = process.pid): void {
  const target = join(stateDir, RUNTIME_FILE);
  try {
    const data = JSON.parse(readFileSync(target, "utf8"));
    if (data?.pid === pid) unlinkSync(target);
  } catch {
    // Missing or unreadable: nothing of ours to remove.
  }
}
