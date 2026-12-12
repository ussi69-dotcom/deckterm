// S3 one-tap resume: the session row remembers the agent alive in it, written
// from the shell marker's agent start and done (server.ts,
// recordAgentResumeEvents). The markers are terminal output, so anything
// printed can forge them, as often as it likes. S12: only the last start or
// done of a read counts, and at most one write waits behind the running one,
// always for the newest marker, so a marker printed in a loop cannot queue a
// write (and, under tmux, a tmux question for the folder) per marker.

import { isAgentSessionId } from "../agent-resume";
import type { AgentName, ShellIntegrationEvent } from "../telemetry";

export type AgentResumeIntent =
  | { type: "start"; agentName: AgentName; sessionId: string | null }
  | { type: "done" };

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
