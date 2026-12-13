// Rules both doctors share, so the Setup panel's doctor
// (backend/onboarding-doctor.ts) and the command-line doctor (scripts/doctor.ts)
// print the same line for the same finding (installer plan, slice 5). The
// Setup panel runs the command-line doctor and drops its own copy of a line
// the command-line doctor already printed.
//
// A doctor never prints a secret: it prints setting names and verdicts, and
// for values only the publish mode (when it looks like a mode name), the bind
// host and the port, as start-up does (backend/startup-config.ts).

import type { StartupProblem } from "./startup-config";

/** One configuration problem from validateStartupConfig as a doctor line
 *  (without the OK/WARN/FAIL prefix). */
export function problemMessage(problem: StartupProblem): string {
  return `${problem.key}: ${problem.problem} Fix: ${problem.fix}`;
}

/**
 * A value copied from .env.example or a guide and never filled in:
 * "your-..." names, example.com/.org/.net addresses, "<...>" and "changeme".
 * Addresses under example.test are not placeholders: tests and documents use
 * them on purpose.
 */
export function isPlaceholderValue(value: string): boolean {
  const v = value.trim().toLowerCase();
  if (!v) return false;
  if (/^your[-_]/.test(v)) return true;
  if (/^<[^>]*>$/.test(v)) return true;
  if (/^(changeme|change-me|replace-me|replaceme)$/.test(v)) return true;
  return /(^|[^a-z0-9-])example\.(com|org|net)(?![a-z0-9-])/.test(v);
}

/** Names whose value is a credential or ties the server to an account. Their
 *  values are never printed; the doctor says present, placeholder or missing. */
export const SECRET_NAME_PATTERN =
  /(SECRET|TOKEN|PASSWORD|PASSWD|PRIVATE|CREDENTIAL|API_KEY|_AUD$|TEAM_NAME$)/;

export type SettingPresence = "present" | "placeholder" | "missing";

export function settingPresence(value: string | undefined): SettingPresence {
  if (value === undefined || value.trim() === "") return "missing";
  return isPlaceholderValue(value) ? "placeholder" : "present";
}

export type DoctorVerdict = { status: "ok" | "warning" | "failed"; message: string };

/** The verdict on the Bun that runs the doctor, against the version the
 *  release pins in .bun-version (the installer requires exactly that one in
 *  ~/.bun, where the service unit starts it). */
export function bunVersionVerdict(running: string, pinned: string | null): DoctorVerdict {
  if (!pinned) {
    return { status: "warning", message: "no .bun-version file in this release, so the Bun version was not checked" };
  }
  return running === pinned
    ? { status: "ok", message: `Bun ${running} is the version this release pins (.bun-version)` }
    : {
        status: "warning",
        message: `Bun ${running} runs this doctor, but this release pins Bun ${pinned} (.bun-version); the service starts ~/.bun/bin/bun, which must be ${pinned}`,
      };
}

/** The warning when the settings file names another port than the one the
 *  running server is bound to. Ports are printed; nothing else is. */
export function portDiffersMessage(configured: string, running: string): string {
  return `port differs: the settings file says PORT=${configured}, but the running server is bound to port ${running}; the next restart moves it to ${configured}`;
}

export const TMUX_MISSING_MESSAGE = "TMUX_BACKEND=1 but tmux is not installed";
export const TMUX_BACKEND_OFF_MESSAGE =
  "TMUX_BACKEND is disabled; terminal sessions will not survive server restarts";

/** A setting whose value spans lines (read with systemd's rules): almost
 *  always an unclosed quote that swallowed the following lines. The value is
 *  never shown. */
export function multiLineValueMessage(key: string, line: number): string {
  return `${key} (line ${line}) has a value that runs over several lines; a quote is probably not closed, so the lines after it are part of this value. Close the quote`;
}
