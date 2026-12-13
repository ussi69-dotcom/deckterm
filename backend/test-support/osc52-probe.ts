// A program in a tmux pane copies a secret with OSC 52, then asks for the
// clipboard back (OSC 52 with "?"), and records whatever comes back within two
// seconds (S12b, docs/plans/2026-12-12-terminal-clipboard-design.md). Used by
// the tests that run DeckTerm's tmux options (and the root helper's) on the
// real tmux programs of the machine. The probe's window ends by itself.
import { existsSync, mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";

export const PROBE_SECRET = "copied-secret";

/** Runs the probe in a new window of the server on `socket` with `binary`;
 *  returns the reply (empty when tmux did not answer) and the newest paste
 *  buffer ("" when there is none). */
export async function probeClipboardRead({
  binary,
  socket,
  dir,
  env,
}: {
  binary: string;
  socket: string;
  dir: string;
  env: Record<string, string | undefined>;
}): Promise<{ reply: string; buffer: string }> {
  const out = join(dir, "reply");
  const probe = join(dir, "probe.sh");
  await Bun.write(
    probe,
    [
      `printf '\\033]52;c;%s\\007' "$(printf '${PROBE_SECRET}' | base64)"`,
      "sleep 0.3",
      "stty raw -echo",
      "printf '\\033]52;c;?\\007'",
      "reply=''",
      'IFS= read -r -t 2 -d "$(printf \'\\007\')" reply',
      "stty sane",
      'printf \'%s\' "$reply" > "$1"',
      "printf 'done' > \"$1.done\"",
      "",
    ].join("\n"),
  );
  const started = Bun.spawnSync(
    [binary, "-S", socket, "new-window", "-d", `bash ${probe} ${out}`],
    { env, stdout: "pipe", stderr: "pipe" },
  );
  if (started.exitCode !== 0) {
    throw new Error(`the probe did not start: ${started.stderr.toString()}`);
  }
  const deadline = Date.now() + 8_000;
  while (!existsSync(out + ".done")) {
    if (Date.now() > deadline) throw new Error("the probe did not finish");
    await Bun.sleep(50);
  }
  const shown = Bun.spawnSync([binary, "-S", socket, "show-buffer"], {
    env,
    stdout: "pipe",
    stderr: "pipe",
  });
  return {
    reply: await Bun.file(out).text(),
    buffer: shown.exitCode === 0 ? shown.stdout.toString() : "",
  };
}

/** Whether a tmux program has the get-clipboard option, asked through a
 *  throwaway server (no session, so it exits by itself). */
export function tmuxHasGetClipboard(binary: string): boolean | null {
  const dir = mkdtempSync(join(tmpdir().length > 60 ? "/tmp" : tmpdir(), "dkcp-"));
  try {
    const run = Bun.spawnSync(
      [binary, "-f", "/dev/null", "-S", join(dir, "p"), "start-server", ";", "show-options", "-s", "get-clipboard"],
      { stdout: "pipe", stderr: "pipe", env: { PATH: dirname(binary) + ":/usr/bin:/bin" } },
    );
    const said = run.stdout.toString() + run.stderr.toString();
    if (run.exitCode === 0 && /^get-clipboard\s/.test(run.stdout.toString())) return true;
    if (/(invalid|unknown) option: get-clipboard/.test(said)) return false;
    return null;
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

/**
 * The tmux programs on this machine, one per real file: the first tmux on
 * PATH, /usr/bin/tmux, and every path in DECKTERM_TEST_TMUX (colon-separated,
 * for example a tmux built with scripts/build-tmux.sh). Sorted into those
 * that have get-clipboard and those that have not.
 */
export function tmuxProgramsOnThisMachine(): {
  withGetClipboard: string | null;
  withoutGetClipboard: string | null;
} {
  const candidates = [
    Bun.which("tmux"),
    "/usr/bin/tmux",
    ...(process.env.DECKTERM_TEST_TMUX ?? "").split(":"),
  ].filter((p): p is string => Boolean(p) && existsSync(p!));
  const seen = new Set<string>();
  let withGetClipboard: string | null = null;
  let withoutGetClipboard: string | null = null;
  for (const candidate of candidates) {
    let real: string;
    try {
      real = realpathSync(candidate);
    } catch {
      continue;
    }
    if (seen.has(real)) continue;
    seen.add(real);
    const has = tmuxHasGetClipboard(candidate);
    if (has === true && !withGetClipboard) withGetClipboard = candidate;
    if (has === false && !withoutGetClipboard) withoutGetClipboard = candidate;
  }
  return { withGetClipboard, withoutGetClipboard };
}
