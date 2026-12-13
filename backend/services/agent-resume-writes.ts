// S3 one-tap resume: the session row remembers the agent alive in it, written
// from the shell marker's agent start and done (server.ts,
// recordAgentResumeEvents). The markers are terminal output, so anything
// printed can forge them, as often as it likes. S12: only the last start or
// done of a read counts, and at most one write waits behind the running one,
// always for the newest marker, so a marker printed in a loop cannot queue a
// write (and, under tmux, a tmux question for the folder) per marker.
//
// S12b: the agent-done marker no longer clears the record by itself. A done
// marker is a claim; it goes to the agent-done gate (agent-done-gate.ts, the
// same check the task runner's edge goes through), and only the gate's
// verdict that the agent's process has really ended clears the record
// (createAgentResumeRecorder below, wired in server.ts).

import { isAgentSessionId } from "../agent-resume";
import type { AgentName, ShellIntegrationEvent } from "../telemetry";

export type AgentResumeIntent =
  | { type: "start"; agentName: AgentName; sessionId: string | null }
  | { type: "done" }
  // S12b: the agent-done gate saw this agent's process gone; clears the
  // record only when it names this agent.
  | { type: "ended"; agentName: AgentName };

export type AgentResumeWriter = {
  push(intent: AgentResumeIntent): void;
};

/**
 * One write at a time. An intent pushed while a write runs waits; a newer one
 * replaces it, so the waiting write always carries the latest marker.
 */
export function createAgentResumeWriter(
  run: (intent: AgentResumeIntent) => Promise<void>,
): AgentResumeWriter {
  let waiting: AgentResumeIntent | null = null;
  let active = false;
  async function drain() {
    try {
      while (waiting) {
        const intent = waiting;
        waiting = null;
        try {
          await run(intent);
        } catch {
          // The caller logs its own failures; the next intent still runs.
        }
      }
    } finally {
      active = false;
    }
  }
  return {
    push(intent) {
      waiting = intent;
      if (active) return;
      active = true;
      void drain();
    },
  };
}

/** Hands the last agent start or done of one read to the writer. */
export function queueAgentResumeEvents(
  writer: AgentResumeWriter,
  events: ShellIntegrationEvent[],
): void {
  let last: AgentResumeIntent | null = null;
  for (const event of events) {
    if (event.type === "agent-start") {
      last = {
        type: "start",
        agentName: event.agentName,
        sessionId: isAgentSessionId(event.sessionId) ? event.sessionId : null,
      };
    } else if (event.type === "agent-done") {
      last = { type: "done" };
    }
  }
  if (last) writer.push(last);
}

/**
 * S12b: what one terminal's agent markers may do to its resume record.
 *
 * - output(): the agent starts of a read go to the writer (the last one, as
 *   queueAgentResumeEvents takes it). A done in the output changes nothing
 *   here beyond a note: the caller hands it to the agent-done gate. The note
 *   (review point 3) is per agent: how many starts had been seen when that
 *   agent's done marker arrived. A done marker for agent B leaves agent A's
 *   note alone.
 * - agentEnded(): the gate's verdict that this agent's process has ended.
 *   It becomes an "ended" write only when no start came after this agent's
 *   last done marker (a newer start's record stays, also when the verdict
 *   about an earlier end arrives late) and the last start named this agent
 *   (a done marker for an agent that is not the recorded one clears nothing).
 *   The write itself clears only a record that names this agent
 *   (clearAgentSessionOf), which also covers a recorder that knows no start
 *   yet after a restart of the server.
 */
export function createAgentResumeRecorder(writer: AgentResumeWriter): {
  output(events: ShellIntegrationEvent[]): void;
  agentEnded(agentName: AgentName): void;
} {
  let lastStartedAgent: AgentName | null = null;
  let startsSeen = 0;
  const startsSeenAtDone = new Map<AgentName, number>();
  return {
    output(events) {
      const starts: ShellIntegrationEvent[] = [];
      for (const event of events) {
        if (event.type === "agent-start") {
          lastStartedAgent = event.agentName;
          startsSeen += 1;
          starts.push(event);
        } else if (event.type === "agent-done") {
          startsSeenAtDone.set(event.agentName, startsSeen);
        }
      }
      queueAgentResumeEvents(writer, starts);
    },
    agentEnded(agentName) {
      // No done marker of this agent seen (a recorder that knows nothing yet
      // after a restart): it counts as one seen now.
      const atDone = startsSeenAtDone.get(agentName) ?? startsSeen;
      if (startsSeen !== atDone) return;
      if (lastStartedAgent !== null && lastStartedAgent !== agentName) return;
      writer.push({ type: "ended", agentName });
    },
  };
}
