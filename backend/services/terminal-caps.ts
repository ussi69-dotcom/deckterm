// What a person is told when a terminal cap stops a new terminal (limits S11,
// part 2). The `error` sentences are the ones the page (web/access-denied.js)
// and existing clients match, so they stay word for word; `reason`, `limit`
// and `hint` add which cap was hit and what to do about it.

export type TerminalCapRefusal = {
  error: string;
  reason: "terminal_cap_per_person" | "terminal_cap_server";
  limit: number;
  hint: string;
};

export function terminalCapRefusal(
  cap: "per_person" | "server",
  limit: number,
): TerminalCapRefusal {
  if (cap === "per_person") {
    return {
      error: `Maximum terminals per user (${limit}) reached.`,
      reason: "terminal_cap_per_person",
      limit,
      hint: `You have ${limit} terminals open, the most one person may have on this server. Close a terminal you no longer need, or ask an administrator to raise the per-person limit (MAX_TERMINALS_PER_USER).`,
    };
  }
  return {
    error: `Maximum terminals (${limit}) reached.`,
    reason: "terminal_cap_server",
    limit,
    hint: `The server already runs ${limit} terminals, the most it allows for everyone together. Close a terminal you no longer need, or ask an administrator to raise the server-wide limit (OPENCODE_WEB_MAX_TERMINALS).`,
  };
}
