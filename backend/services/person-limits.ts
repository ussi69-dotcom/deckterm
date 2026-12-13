// Per-person limits under per-user isolation (audit M7; design
// docs/plans/2026-12-12-per-person-limits-design.md). The root helper (the
// broker) starts every scope of a person inside that person's systemd slice,
// deckterm-u<uid>.slice, and sets the slice's limits from the root-owned
// /etc/deckterm/broker.json. This module is the Setup doctor's side: it asks
// systemd (read-only, no root needed) which person slices and tmux server
// scopes run now and what limits are in force on them, and turns that into
// one doctor line. It never reads the broker's configuration.

import type { DoctorCheck } from "../onboarding-doctor";

/** A person's slice as systemd reports it. Values as `systemctl show`
 *  prints them: a number of bytes or tasks, "infinity", or "[not set]". */
export type PersonSlice = {
  uid: number;
  cpuWeight: string | null;
  memoryHigh: string | null;
  memoryMax: string | null;
  memorySwapMax: string | null;
  tasksMax: string | null;
};

export type PersonLimitFacts =
  | { ok: false }
  | {
      ok: true;
      slices: PersonSlice[];
      /** Each running per-person tmux server and the slice it runs in. */
      servers: Array<{ uid: number; slice: string | null }>;
    };

export type SystemctlRunner = (
  args: string[],
) => Promise<{ code: number; stdout: string }>;

const SLICE_RE = /^deckterm-u([1-9][0-9]{0,9})\.slice$/;
const SERVER_RE = /^deckterm-tmuxsrv-([1-9][0-9]{0,9})\.scope$/;
const SHOW_PROPERTIES = [
  "Id",
  "Slice",
  "CPUWeight",
  "MemoryHigh",
  "MemoryMax",
  "MemorySwapMax",
  "TasksMax",
] as const;
const SYSTEMCTL_TIMEOUT_MS = 3_000;

/** The unit names in an answer of `systemctl list-units --plain
 *  --no-legend`: the first word of each line, kept only when it is a person
 *  slice or a per-person tmux server scope with a well-formed uid. Slices
 *  first, then servers, each in the order listed. */
export function parsePersonLimitUnits(text: string): string[] {
  const slices: string[] = [];
  const servers: string[] = [];
  for (const line of String(text || "").split("\n")) {
    const name = line.trim().split(/\s+/)[0] ?? "";
    if (SLICE_RE.test(name)) slices.push(name);
    else if (SERVER_RE.test(name)) servers.push(name);
  }
  return [...slices, ...servers];
}

/** `systemctl show` for several units: one block of Name=value lines per
 *  unit, blocks separated by an empty line. */
export function parseSystemctlShowBlocks(text: string): Array<Record<string, string>> {
  const blocks: Array<Record<string, string>> = [];
  for (const chunk of String(text || "").split(/\n\s*\n/)) {
    const block: Record<string, string> = {};
    for (const line of chunk.split("\n")) {
      const eq = line.indexOf("=");
      if (eq > 0) block[line.slice(0, eq)] = line.slice(eq + 1);
    }
    if (Object.keys(block).length > 0) blocks.push(block);
  }
  return blocks;
}

async function runSystemctl(args: string[]): Promise<{ code: number; stdout: string }> {
  try {
    const proc = Bun.spawn(["systemctl", ...args], {
      stdin: "ignore",
      stdout: "pipe",
      stderr: "ignore",
      env: { PATH: "/usr/bin:/bin", LC_ALL: "C" },
    });
    const timer = setTimeout(() => {
      try {
        proc.kill();
      } catch {
        // already gone
      }
    }, SYSTEMCTL_TIMEOUT_MS);
    try {
      const [stdout, code] = await Promise.all([
        new Response(proc.stdout).text(),
        proc.exited,
      ]);
      return { code, stdout };
    } finally {
      clearTimeout(timer);
    }
  } catch {
    return { code: -1, stdout: "" };
  }
}

/** What systemd has in force now for the people with something running
 *  under isolation. { ok: false } when systemctl fails. */
export async function readPersonLimitFacts(
  run: SystemctlRunner = runSystemctl,
): Promise<PersonLimitFacts> {
  const listed = await run([
    "list-units",
    "--plain",
    "--no-legend",
    "--no-pager",
    "--type=slice,scope",
    "deckterm-u*.slice",
    "deckterm-tmuxsrv-*.scope",
  ]);
  if (listed.code !== 0) return { ok: false };
  const units = parsePersonLimitUnits(listed.stdout);
  if (units.length === 0) return { ok: true, slices: [], servers: [] };
  const shown = await run([
    "show",
    "--no-pager",
    ...SHOW_PROPERTIES.map((p) => `--property=${p}`),
    ...units,
  ]);
  if (shown.code !== 0) return { ok: false };
  const slices: PersonSlice[] = [];
  const servers: Array<{ uid: number; slice: string | null }> = [];
  for (const block of parseSystemctlShowBlocks(shown.stdout)) {
    const id = block.Id ?? "";
    const sliceMatch = SLICE_RE.exec(id);
    const serverMatch = SERVER_RE.exec(id);
    if (sliceMatch) {
      slices.push({
        uid: Number(sliceMatch[1]),
        cpuWeight: block.CPUWeight ?? null,
        memoryHigh: block.MemoryHigh ?? null,
        memoryMax: block.MemoryMax ?? null,
        memorySwapMax: block.MemorySwapMax ?? null,
        tasksMax: block.TasksMax ?? null,
      });
    } else if (serverMatch) {
      servers.push({ uid: Number(serverMatch[1]), slice: block.Slice || null });
    }
  }
  return { ok: true, slices, servers };
}

function isBytes(value: string | null): value is string {
  return typeof value === "string" && /^[0-9]{1,20}$/.test(value);
}

function bytesText(value: string): string {
  const n = Number(value);
  const gib = n / 1024 ** 3;
  if (gib >= 1) return `${gib.toFixed(1)} GiB`;
  return `${Math.round(n / 1024 ** 2)} MiB`;
}

/** The limits of one slice in words. */
function describeSlice(s: PersonSlice): string {
  const parts: string[] = [];
  const weight = s.cpuWeight && /^[0-9]+$/.test(s.cpuWeight) ? s.cpuWeight : "100";
  parts.push(`CPU weight ${weight}`);
  if (isBytes(s.memoryHigh)) parts.push(`slowed above ${bytesText(s.memoryHigh)} of memory`);
  parts.push(isBytes(s.memoryMax) ? `ended above ${bytesText(s.memoryMax)}` : "no memory ceiling");
  if (isBytes(s.memorySwapMax)) parts.push(`swap at most ${bytesText(s.memorySwapMax)}`);
  parts.push(
    s.tasksMax && /^[0-9]+$/.test(s.tasksMax)
      ? `at most ${s.tasksMax} processes`
      : "no process ceiling",
  );
  return parts.join(", ");
}

function people(n: number): string {
  return n === 1 ? "1 person" : `${n} people`;
}

/**
 * The Setup doctor's line for owners and administrators with isolation on:
 * what systemd has in force for each person now. Null with isolation off.
 */
export function personLimitsDoctorCheck(
  isolation: boolean,
  facts: PersonLimitFacts,
): DoctorCheck | null {
  if (!isolation) return null;
  const line = (status: DoctorCheck["status"], message: string): DoctorCheck => ({
    id: "person-limits",
    status,
    message,
    raw: `${status.toUpperCase()}: ${message}`,
    source: "config",
  });
  if (!facts.ok) {
    return line(
      "warning",
      "per-person limits could not be read from systemd (systemctl list-units or show failed)",
    );
  }
  const { slices, servers } = facts;
  if (slices.length === 0 && servers.length === 0) {
    return line(
      "ok",
      "no person has a running session under isolation; the per-person limits are read back here once someone starts one",
    );
  }
  const warnings: string[] = [];
  const outside = servers.filter((s) => s.slice !== `deckterm-u${s.uid}.slice`).length;
  if (outside === 1) {
    warnings.push(
      "1 person's tmux server runs outside their person slice, without per-person limits (it was started by an older root helper, or /etc/deckterm/broker.json has no person_limits); it gets the limits when it next starts",
    );
  } else if (outside > 1) {
    warnings.push(
      `${outside} people's tmux servers run outside their person slice, without per-person limits (they were started by an older root helper, or /etc/deckterm/broker.json has no person_limits); they get the limits when they next start`,
    );
  }
  const unbounded = slices.filter((s) => !isBytes(s.memoryMax) && !/^[0-9]+$/.test(s.tasksMax ?? "")).length;
  if (unbounded > 0) {
    warnings.push(
      `${unbounded === 1 ? "1 person slice has" : `${unbounded} person slices have`} neither a memory nor a process ceiling (set MemoryMax and TasksMax in person_limits of /etc/deckterm/broker.json)`,
    );
  }
  let inForce = "";
  if (slices.length > 0) {
    const described = slices.map((s) => ({ uid: s.uid, text: describeSlice(s) }));
    inForce = described.every((d) => d.text === described[0]!.text)
      ? `per-person limits in force for ${people(slices.length)}: ${described[0]!.text}`
      : `per-person limits in force: ${described.map((d) => `uid ${d.uid}: ${d.text}`).join("; ")}`;
  }
  const message = [...warnings, ...(inForce ? [inForce] : [])].join(". ");
  return line(warnings.length > 0 ? "warning" : "ok", message);
}
