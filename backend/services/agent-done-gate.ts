// The agent-done edge (the shell marker `agent;<name>;done`, see
// backend/shell-integration.ts) is read from terminal output, so any program
// can print the same bytes: an agent quoting a file or a web page, or `cat`
// of a file someone else wrote. DeckTerm's own bash wrapper prints it only
// after the agent's process has returned. Before the edge reaches anything
// that acts on it (the task runner's judge step: a supervised task leaves
// "judge-running"), the server checks that no process of that agent still
// runs in the terminal. A check that cannot answer (the process list or the
// pane could not be read) counts as "still running": the edge is dropped, and
// the terminal-exit fallback and the person's own buttons remain.
//
// One check runs at a time per terminal, and checks start at least
// AGENT_DONE_CHECK_SPACING_MS apart. Edges that arrive meanwhile fold into one
// more check, so printing the marker in a loop cannot start `ps` in a loop.
//
// An edge whose agent still shows in the process list gets ONE more look after
// the spacing: the wrapper prints its marker when the agent's main process
// has returned, and a helper process of the agent can take a moment longer to
// go. A forged marker printed while the agent works fails both looks.
//
// The waiting edges and the "one later look still ahead" marks are kept per
// agent name (codex, claude: a small fixed set), so a marker for another agent
// cannot push the real agent's later look out. One round reads the process
// list once and decides every name that waits for it.

import { processTreeRunsAgent, type AgentName } from "../telemetry";

export const AGENT_DONE_CHECK_SPACING_MS = 1_000;

type GateState = {
  running: boolean;
  /** Agents whose edge waits for the next round. */
  pending: Set<AgentName>;
  lastStartedAt: number;
  /** Agents whose first look found them still running and whose one later
   *  look is still ahead (each of them is also in `pending`). */
  lookAgainFor: Set<AgentName>;
};

export function createAgentDoneGate<T extends object>({
  readProcessTree,
  forward,
  now = () => Date.now(),
  wait = (ms) => new Promise<void>((resolve) => setTimeout(resolve, ms)),
  spacingMs = AGENT_DONE_CHECK_SPACING_MS,
}: {
  /** The terminal's process argument lines; null when they cannot be read. */
  readProcessTree: (term: T) => Promise<string[] | null>;
  /** Called only for an edge whose agent no longer runs in the terminal. */
  forward: (term: T, agentName: AgentName) => void;
  now?: () => number;
  wait?: (ms: number) => Promise<void>;
  spacingMs?: number;
}) {
  const states = new WeakMap<T, GateState>();

  async function drain(term: T, state: GateState): Promise<void> {
    try {
      while (state.pending.size > 0) {
        const delay = state.lastStartedAt + spacingMs - now();
        if (delay > 0) await wait(delay);
        // Every name that waits now belongs to this round; edges that arrive
        // during it wait for the next one.
        const agentNames = [...state.pending];
        state.pending.clear();
        if (agentNames.length === 0) break;
        state.lastStartedAt = now();
        let tree: string[] | null = null;
        try {
          tree = await readProcessTree(term);
        } catch {
          tree = null;
        }
        for (const agentName of agentNames) {
          // true when this round is the name's later look
          const secondLook = state.lookAgainFor.delete(agentName);
          if (tree && !processTreeRunsAgent(tree, agentName)) {
            forward(term, agentName);
          } else if (tree && !secondLook) {
            // Still there: one more look after the spacing. An edge for this
            // name that arrived meanwhile is that look, not a third one.
            state.lookAgainFor.add(agentName);
            state.pending.add(agentName);
          }
          // Otherwise (second look still finds it, or the list could not be
          // read) the edge is dropped.
        }
      }
    } finally {
      state.running = false;
    }
  }

  return {
    /** An agent-done edge was parsed from this terminal's output. */
    edge(term: T, agentName: AgentName): void {
      let state = states.get(term);
      if (!state) {
        state = {
          running: false,
          pending: new Set(),
          lastStartedAt: -Infinity,
          lookAgainFor: new Set(),
        };
        states.set(term, state);
      }
      state.pending.add(agentName);
      if (state.running) return;
      state.running = true;
      void drain(term, state);
    },
  };
}
