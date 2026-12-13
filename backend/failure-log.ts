// Failures are logged without debug mode (audit of 11 December, item R2;
// plan note docs/plans/2026-12-12-operator-visibility.md).
//
// Before, a failed "ended" write, a failed tmux kill-session, a failed audit
// row and about forty other failures went through server.ts's debug(), which
// prints only with OPENCODE_WEB_DEBUG=1, so an operator who saw a session row
// stuck "active" had no line explaining why. logFailure prints such a failure
// always, as one error line:
//
//   [tag] what failed: ErrorName: first line of the error message
//
// What it never prints: a stack, a second line, more than 160 characters of
// the error message, or anything the caller did not pass. Callers pass a fixed
// text and ids (terminal ids, user ids), never a token, file contents or what
// a person typed; for an error whose message could carry such things the
// caller passes { detail: false } and only the error's name is printed.
//
// A failure that repeats (a pump that fails on every tick) prints once per
// FAILURE_LOG_REPEAT_MS per tag and text, and the next line says how many
// were held back. Debug output (what is merely interesting) stays behind
// OPENCODE_WEB_DEBUG.

export const FAILURE_LOG_REPEAT_MS = 60_000;

function errorSummary(err: unknown, detail: boolean): string {
  if (err === undefined) return "";
  if (err instanceof Error) {
    const name = err.name || "Error";
    if (!detail) return name;
    const line = (err.message || "").split(/\r?\n/, 1)[0] ?? "";
    const short = line.length > 160 ? `${line.slice(0, 157)}...` : line;
    return short ? `${name}: ${short}` : name;
  }
  if (!detail) return typeof err;
  const line = String(err).split(/\r?\n/, 1)[0] ?? "";
  return line.length > 160 ? `${line.slice(0, 157)}...` : line;
}

/** The one line logFailure prints (exported for tests). */
export function failureLine(
  tag: string,
  what: string,
  err?: unknown,
  { detail = true }: { detail?: boolean } = {},
): string {
  const summary = errorSummary(err, detail);
  const text = `[${tag}] ${what}${summary ? `: ${summary}` : ""}`;
  return text.replace(/[\r\n]+/g, " ");
}

export type FailureLogger = (
  tag: string,
  what: string,
  err?: unknown,
  options?: { detail?: boolean },
) => void;

/**
 * A failure logger with its own repeat memory. `key` is tag and text, so two
 * different terminals' failures are separate lines only when the text
 * differs; the text usually carries the terminal id.
 */
export function createFailureLogger({
  print = (line: string) => console.error(line),
  now = () => Date.now(),
  repeatMs = FAILURE_LOG_REPEAT_MS,
  maxKeys = 500,
}: {
  print?: (line: string) => void;
  now?: () => number;
  repeatMs?: number;
  maxKeys?: number;
} = {}): FailureLogger {
  const seen = new Map<string, { at: number; held: number }>();
  return (tag, what, err, options) => {
    const key = `${tag}\u0000${what}`;
    const at = now();
    const last = seen.get(key);
    if (last && at - last.at < repeatMs) {
      last.held += 1;
      return;
    }
    const held = last?.held ?? 0;
    seen.delete(key);
    seen.set(key, { at, held: 0 });
    if (seen.size > maxKeys) {
      const oldest = seen.keys().next().value;
      if (oldest !== undefined) seen.delete(oldest);
    }
    const line = failureLine(tag, what, err, options);
    print(held > 0 ? `${line} (${held} more like this held back)` : line);
  };
}

/** The server's failure logger. */
export const logFailure: FailureLogger = createFailureLogger();
