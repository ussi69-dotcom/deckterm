import { expect, test } from "bun:test";
import {
  buildTmuxClientResizeCommands,
  createLatestWinsRunner,
  parseTmuxSessionClients,
  parseTmuxWindowSize,
  planTmuxResize,
  resizeTmuxInOrder,
  tmuxClientsHaveSize,
  TmuxResizeRefusedError,
  type TmuxSize,
} from "./tmux-client-size";

test("parseTmuxSessionClients returns tty and pid for each client in the session", () => {
  const output = [
    "/dev/pts/12\t1843479\tdeckterm_alpha",
    "/dev/pts/14\t1845923\tdeckterm_alpha",
    "/dev/pts/2\t1834704\tdeckterm_beta",
    "\t0\tdeckterm_alpha",
    "",
  ].join("\n");

  expect(parseTmuxSessionClients(output, "deckterm_alpha")).toEqual([
    { tty: "/dev/pts/12", pid: 1843479 },
    { tty: "/dev/pts/14", pid: 1845923 },
  ]);
});

test("buildTmuxClientResizeCommands applies stty and then SIGWINCH for each client", () => {
  expect(
    buildTmuxClientResizeCommands(
      [
        { tty: "/dev/pts/12", pid: 1843479 },
        { tty: "/dev/pts/14", pid: 1845923 },
      ],
      88,
      20,
    ),
  ).toEqual([
    ["stty", "-F", "/dev/pts/12", "rows", "20", "cols", "88"],
    ["kill", "-WINCH", "1843479"],
    ["stty", "-F", "/dev/pts/14", "rows", "20", "cols", "88"],
    ["kill", "-WINCH", "1845923"],
  ]);
});

// R1 (2026-10-12 polish): a tmux window smaller than its client makes tmux
// paint a '│···' fill frame at the client size. Written into an xterm that
// already has the new, smaller size, those rows wrap and land in scrollback.
// The resize plan keeps the window at least as large as the client at every
// step: grow the window first, then the client, then trim the window.
test("planTmuxResize grows the window before a larger client", () => {
  expect(
    planTmuxResize({ cols: 175, rows: 38 }, { cols: 235, rows: 47 }),
  ).toEqual({
    growFirst: { cols: 235, rows: 47 },
    final: { cols: 235, rows: 47 },
  });
});

test("planTmuxResize shrinks the client before the window", () => {
  expect(
    planTmuxResize({ cols: 235, rows: 47 }, { cols: 175, rows: 38 }),
  ).toEqual({ growFirst: null, final: { cols: 175, rows: 38 } });
});

test("planTmuxResize grows only the dimensions that grow when they mix", () => {
  expect(
    planTmuxResize({ cols: 175, rows: 47 }, { cols: 235, rows: 38 }),
  ).toEqual({
    growFirst: { cols: 235, rows: 47 },
    final: { cols: 235, rows: 38 },
  });
});

test("planTmuxResize skips the grow step for an unknown or equal window", () => {
  expect(planTmuxResize(null, { cols: 80, rows: 24 })).toEqual({
    growFirst: null,
    final: { cols: 80, rows: 24 },
  });
  expect(
    planTmuxResize({ cols: 80, rows: 24 }, { cols: 80, rows: 24 }),
  ).toEqual({ growFirst: null, final: { cols: 80, rows: 24 } });
});

/** Runs one resize from 80 x 24 whose window steps end with `outcomes`: an
 *  exit code each, or an error the step throws. Answers the steps taken. */
async function resizeFrom80x24(next: TmuxSize, outcomes: Array<number | null | Error>) {
  const steps: string[] = [];
  const left = [...outcomes];
  let error: unknown = null;
  try {
    await resizeTmuxInOrder(
      {
        readWindowSize: async () => ({ cols: 80, rows: 24 }),
        resizeWindow: async ({ cols, rows }) => {
          steps.push(`window ${cols}x${rows}`);
          const outcome = left.shift()!;
          if (outcome instanceof Error) throw outcome;
          return outcome;
        },
        resizeClient: () => {
          steps.push("client");
        },
        waitForClient: async () => {},
      },
      next,
    );
  } catch (err) {
    error = err;
  }
  expect(left).toEqual([]);
  return { steps, error };
}
const GROW = { cols: 120, rows: 40 };
const GROW_STEPS = ["window 120x40", "client", "window 120x40"];

test("resizeTmuxInOrder: a window the grow step put at the final size is taken, also when the last step fails", async () => {
  expect(await resizeFrom80x24(GROW, [0, 143])).toEqual({ steps: GROW_STEPS, error: null });
  // A step that got no answer throws instead of ending with a code.
  expect(await resizeFrom80x24(GROW, [0, new Error("no answer")])).toEqual({
    steps: GROW_STEPS,
    error: null,
  });
});

test("resizeTmuxInOrder: a grow step to another size than the final one does not make a failed last step good", async () => {
  const mixed = { cols: 120, rows: 20 };
  const steps = ["window 120x24", "client", "window 120x20"];
  const refused = await resizeFrom80x24(mixed, [0, 1]);
  expect(refused.steps).toEqual(steps);
  expect(refused.error).toBeInstanceOf(TmuxResizeRefusedError);
  const noAnswer = new Error("no answer");
  expect(await resizeFrom80x24(mixed, [0, noAnswer])).toEqual({ steps, error: noAnswer });
});

test("resizeTmuxInOrder: after a refused grow step the last step decides", async () => {
  expect(await resizeFrom80x24(GROW, [1, 0])).toEqual({ steps: GROW_STEPS, error: null });
  const refused = await resizeFrom80x24(GROW, [1, 1]);
  expect(refused.steps).toEqual(GROW_STEPS);
  expect(refused.error).toBeInstanceOf(TmuxResizeRefusedError);
});

test("resizeTmuxInOrder: without a grow step a failed last step is a refusal", async () => {
  const refused = await resizeFrom80x24({ cols: 70, rows: 20 }, [1]);
  expect(refused.steps).toEqual(["client", "window 70x20"]);
  expect(refused.error).toBeInstanceOf(TmuxResizeRefusedError);
});

test("parseTmuxWindowSize reads 'cols rows' and rejects junk", () => {
  expect(parseTmuxWindowSize("235 47\n")).toEqual({ cols: 235, rows: 47 });
  expect(parseTmuxWindowSize("")).toBeNull();
  expect(parseTmuxWindowSize("can't find session")).toBeNull();
});

test("tmuxClientsHaveSize is true only when every session client has the size", () => {
  const output = [
    "/dev/pts/3\t175\t38\tdeckterm_a",
    "/dev/pts/4\t175\t38\tdeckterm_a",
    "/dev/pts/9\t80\t24\tdeckterm_b",
  ].join("\n");
  expect(tmuxClientsHaveSize(output, "deckterm_a", 175, 38)).toBe(true);
  expect(tmuxClientsHaveSize(output, "deckterm_a", 235, 47)).toBe(false);
  expect(
    tmuxClientsHaveSize(
      output + "\n/dev/pts/5\t235\t47\tdeckterm_a",
      "deckterm_a",
      175,
      38,
    ),
  ).toBe(false);
  // No client attached: nothing to wait for.
  expect(tmuxClientsHaveSize(output, "deckterm_c", 175, 38)).toBe(true);
});

test("createLatestWinsRunner applies the newest request after the one in flight", async () => {
  const applied: number[] = [];
  let release!: () => void;
  const gate = new Promise<void>((resolve) => (release = resolve));
  const run = createLatestWinsRunner<number>(async (value) => {
    applied.push(value);
    if (value === 1) await gate;
  });

  const first = run(1);
  const second = run(2);
  const third = run(3);
  release();
  await Promise.all([first, second, third]);

  // 2 was superseded by 3 while 1 was in flight; it is never applied.
  expect(applied).toEqual([1, 3]);
});

test("createLatestWinsRunner keeps running after an apply throws", async () => {
  const applied: number[] = [];
  const run = createLatestWinsRunner<number>(async (value) => {
    applied.push(value);
    if (value === 1) throw new Error("tmux gone");
  });
  await run(1);
  await run(2);
  expect(applied).toEqual([1, 2]);
});
