// No-new-privileges and per-user isolation (doctor follow-up to installer
// slice 9). Isolation (DECKTERM_OS_ISOLATION=1) reaches its root helper, the
// launch broker, through `sudo -n`. A process with the kernel's
// no-new-privileges flag (systemd's NoNewPrivileges=yes, set in the unit or a
// drop-in such as the README's "Hardening" one) and everything it starts can
// never gain privileges, so sudo fails for the service and its terminals.
// Without this module that showed up only as "the broker cannot be reached".
//
// Start-up (backend/server.ts gathers the fact, backend/startup-config.ts
// refuses), the Setup panel's doctor (backend/onboarding-doctor.ts, which
// runs inside the service and so sees the service's own flag) and the
// command-line doctor with --unit (scripts/doctor.ts, which reads the unit's
// NoNewPrivileges property instead, as it runs in a person's shell) read the
// fact and the sentences from here.

import { readFileSync } from "node:fs";

/** Whether a process runs with no-new-privileges. */
export type NoNewPrivsFact = "set" | "not_set" | "unknown";

/** Reads the "NoNewPrivs:" line of /proc/<pid>/status. Pure. */
export function parseNoNewPrivs(statusText: string): NoNewPrivsFact {
  const match = /^NoNewPrivs:[ \t]*(\S*)[ \t]*$/m.exec(String(statusText || ""));
  if (match?.[1] === "1") return "set";
  if (match?.[1] === "0") return "not_set";
  return "unknown";
}

/** This process's flag; "unknown" when the status file cannot be read. */
export function readNoNewPrivs(statusPath = "/proc/self/status"): NoNewPrivsFact {
  try {
    return parseNoNewPrivs(readFileSync(statusPath, "utf8"));
  } catch {
    return "unknown";
  }
}

/** A running process's flag by its pid (the service's MainPID); "unknown"
 *  for no pid (0: the service is not running) or a status file that cannot
 *  be read. */
export function readProcessNoNewPrivs(pid: number | null | undefined): NoNewPrivsFact {
  if (!Number.isInteger(pid) || (pid as number) <= 0) return "unknown";
  return readNoNewPrivs(`/proc/${pid}/status`);
}

/** /proc/<pid>/cgroup as text, null for no pid or a file that cannot be
 *  read (the process is gone). Kept apart from readProcessNoNewPrivs. */
export function readProcessCgroup(pid: number | null | undefined): string | null {
  if (!Number.isInteger(pid) || (pid as number) <= 0) return null;
  try {
    return readFileSync(`/proc/${pid}/cgroup`, "utf8");
  } catch {
    return null;
  }
}

/** Whether a cgroup file's text puts the process in that unit: one path
 *  segment of one line is exactly the unit's name. Pure. */
export function cgroupNamesUnit(cgroupText: string, unit: string): boolean {
  return String(cgroupText || "")
    .split("\n")
    .some((line) => {
      const path = line.split(":").slice(2).join(":");
      return path.split("/").includes(unit);
    });
}

/** A unit's NoNewPrivileges= property as `systemctl show` prints it. It is
 *  the unit's own setting: a flag another sandboxing setting turns on is not
 *  in it (the Setup panel, which reads the real flag, sees that too). */
export function unitNoNewPrivileges(value: string | null | undefined): NoNewPrivsFact {
  if (value === "yes") return "set";
  if (value === "no") return "not_set";
  return "unknown";
}

/** The refusal (start-up) and failed check (both doctors) when isolation is
 *  on and the flag is set. The caller adds the setting name. */
export const NO_NEW_PRIVILEGES_ISOLATION = {
  problem:
    "Per-user isolation (DECKTERM_OS_ISOLATION=1) needs sudo to reach its root helper, the launch broker, but this service runs with no-new-privileges, so sudo cannot work for it or for anything it starts.",
  fix: "Remove NoNewPrivileges=yes (or =true) from the unit and its drop-in files (systemctl --user cat <unit> shows them all), run systemctl --user daemon-reload and start again; or run without isolation (remove DECKTERM_OS_ISOLATION=1).",
} as const;

/** The isolation switch (scripts/isolation-on.ts) reads the running
 *  service's flag too: a systemd user manager can pass the flag on while the
 *  unit says "no", and a restart then starts the service with it again. */
export const NO_NEW_PRIVILEGES_RUNNING_SERVICE = {
  where: "the running service has the flag, and a restart inherits it from this account's systemd",
  fix: "Remove NoNewPrivileges= where this account's systemd gets it (the unit and its drop-ins, systemctl --user cat <unit>, or the user manager's own unit, user@.service, and its drop-ins), then restart; or leave isolation off. If it was already removed there, restart DeckTerm with isolation still off (the running process keeps the flag until then), then run this command again.",
} as const;

/** The doctors' note when isolation is off and the flag is set: it explains
 *  a surprise people hit in terminals. */
export const NO_NEW_PRIVILEGES_NOTE =
  "note: this service runs with no-new-privileges (NoNewPrivileges=yes in its unit or a drop-in, as in the Hardening section of deploy/README.md), so sudo and other setuid programs cannot gain privileges in its terminals";
