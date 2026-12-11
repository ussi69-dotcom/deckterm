// Operator blocked alerts (owner decision 2026-12-11): an operator session
// (operator-sessions.ts) whose screen turns to "needs you" sends the same
// "needs your input" push as a blocked DeckTerm terminal, once per blocked
// episode, to the people who may see that operator row.
//
// Operators are otherwise read only when a browser asks GET /api/operators,
// so a phone with every tab closed would never hear of one. The server
// therefore looks every OPERATOR_ALERT_POLL_INTERVAL_MS through the SAME
// shared discovery (and its 3 s cache) the list uses: no new tmux command,
// only the reads the Agents panel already makes (list-panes, capture-pane).

import type { FoundationUserRole } from "./foundation-state";
import { roleImpliesCapability } from "./foundation-authorization";
import type { OperatorInfo } from "./operator-sessions";

/**
 * How often the server looks at the operators while push is configured. Per
 * look (shared with any browser poll inside the 3 s discovery cache): one
 * readdir and one lstat per socket, one `ps`, and per running operator one
 * `list-panes` plus one `capture-pane` when an agent runs in it.
 */
// 20 s: an alert a few seconds later costs nothing, and this host runs
// several operators; every look spawns a `ps` and up to two tmux reads each.
export const OPERATOR_ALERT_POLL_INTERVAL_MS = 20_000;

/**
 * Longest wait for one send. The push library's own timeout only covers an
 * idle socket, so a device that keeps the connection busy could otherwise
 * hold the pass, and every later alert behind it, forever.
 */
export const OPERATOR_ALERT_SEND_TIMEOUT_MS = 15_000;

type OperatorBlockedEpisode = {
  agent: string;
  /** Every recipient was decided on (sent, refused, or the send failed). */
  announced: boolean;
  /** Recipients already decided on in this episode. */
  decided: Set<string>;
};

/**
 * The blocked episodes, by operator name. An episode starts when the rule
 * status becomes "blocked" and ends at "working" or "idle", when the agent
 * changes or exits, or when the operator is gone. "Unknown" (no status) keeps
 * it, as a terminal keeps its committed status when no rule decides, and so
 * does a look that could not read the operator (`unreadable`): a failed read
 * says nothing about the wait. The episodes live in memory only, like a
 * terminal's: after a server restart an operator that is still blocked is
 * announced once more.
 */
export function createOperatorBlockedTracker() {
  const episodes = new Map<string, OperatorBlockedEpisode>();
  return {
    /** The operators whose blocked episode starts with this observation. */
    observe(operators: OperatorInfo[]): OperatorInfo[] {
      const started: OperatorInfo[] = [];
      const seen = new Set<string>();
      for (const operator of operators) {
        seen.add(operator.name);
        if (operator.unreadable) continue;
        const agent = operator.agentName;
        const episode = episodes.get(operator.name);
        if (!agent || (episode && episode.agent !== agent)) {
          episodes.delete(operator.name);
        }
        if (!agent) continue;
        if (operator.agentStatus === "blocked") {
          if (!episodes.has(operator.name)) {
            episodes.set(operator.name, { agent, announced: false, decided: new Set() });
            started.push(operator);
          }
        } else if (operator.agentStatus !== null) {
          episodes.delete(operator.name);
        }
      }
      for (const name of [...episodes.keys()]) {
        if (!seen.has(name)) episodes.delete(name);
      }
      return started;
    },
    /**
     * The operators of this observation whose episode has not been announced
     * yet: it started now, or an earlier pass stopped before it had decided
     * on every recipient.
     */
    unannounced(operators: OperatorInfo[]): OperatorInfo[] {
      return operators.filter((operator) => {
        if (operator.unreadable) return false;
        const episode = episodes.get(operator.name);
        return Boolean(episode && !episode.announced);
      });
    },
    wasDecided(name: string, userId: string): boolean {
      return episodes.get(name)?.decided.has(userId) ?? false;
    },
    decided(name: string, userId: string): void {
      episodes.get(name)?.decided.add(userId);
    },
    announced(name: string): void {
      const episode = episodes.get(name);
      if (episode) episode.announced = true;
    },
  };
}

export type OperatorBlockedAlertDeps = {
  /** The shared operator discovery (what GET /api/operators lists). */
  discover(): Promise<OperatorInfo[]>;
  /** User ids that have at least one push subscription. */
  recipients(): Promise<string[]>;
  /** Whether this user would see the operator's row in GET /api/operators. */
  mayView(userId: string, operator: OperatorInfo): Promise<boolean>;
  send(userId: string, operator: OperatorInfo): Promise<void> | void;
};

/**
 * Waits for one send, at most `limitMs`. A send that fails or outlives the
 * limit counts as done: one unreachable device is no reason to send again.
 */
async function sendWithinLimit(
  send: () => Promise<void> | void,
  limitMs: number,
): Promise<void> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const limit = new Promise<void>((resolve) => {
    timer = setTimeout(resolve, limitMs);
  });
  try {
    await Promise.race([
      Promise.resolve()
        .then(send)
        .catch(() => {}),
      limit,
    ]);
  } finally {
    clearTimeout(timer);
  }
}

export function createOperatorBlockedAlerts(
  deps: OperatorBlockedAlertDeps,
  { sendTimeoutMs = OPERATOR_ALERT_SEND_TIMEOUT_MS }: { sendTimeoutMs?: number } = {},
) {
  const tracker = createOperatorBlockedTracker();
  let running = false;
  return {
    async tick(): Promise<void> {
      // A slow tmux or push must not stack looks on top of each other.
      if (running) return;
      running = true;
      try {
        const operators = await deps.discover();
        tracker.observe(operators);
        const due = tracker.unannounced(operators);
        if (!due.length) return;
        // An error here or while deciding on a recipient leaves the episode
        // unannounced: the next pass (the normal poll interval) tries again,
        // skipping the recipients already decided on.
        const users = await deps.recipients();
        let failure: unknown = null;
        for (const operator of due) {
          try {
            for (const userId of users) {
              if (tracker.wasDecided(operator.name, userId)) continue;
              if (await deps.mayView(userId, operator)) {
                await sendWithinLimit(() => deps.send(userId, operator), sendTimeoutMs);
              }
              tracker.decided(operator.name, userId);
            }
            tracker.announced(operator.name);
          } catch (err) {
            failure ??= err;
          }
        }
        if (failure) throw failure;
      } finally {
        running = false;
      }
    },
  };
}

/**
 * The decision GET /api/operators makes for an actor, restated for a user id
 * (a push has no request, so no actor): the operator's folder maps to an
 * allowed root (`rootId`), and the user passes terminal.create on
 * "operator:*" and terminal.create + root.use on that root with the same
 * precedence as requireFoundationCapability: legacy bypass, disabled,
 * identity conflict, edge-trusted tunnel, bootstrap, role bundle, scoped
 * grant.
 */
export function operatorVisibleToPushUser(input: {
  legacyBypass: boolean;
  edgeTrustedTunnel: boolean;
  bootstrapComplete: boolean;
  user: { role: FoundationUserRole; disabled: boolean } | null;
  /**
   * The identities recorded for this user id resolve to exactly this user
   * (userIdentitiesResolveToUser). False: a sign-in the list would refuse
   * with identity_conflict, or one that resolves to another user.
   */
  identityResolvesToUser: boolean;
  rootId: string | null;
  hasGrant(capability: string, resourceType: string, resourceId: string): boolean;
}): boolean {
  const { user, rootId } = input;
  if (!rootId) return false;
  if (input.legacyBypass) return true;
  if (!user || user.disabled) return false;
  if (!input.identityResolvesToUser) return false;
  if (input.edgeTrustedTunnel) return true;
  if (!input.bootstrapComplete) return false;
  const allowed = (capability: string, resourceType: string, resourceId: string) =>
    roleImpliesCapability(user.role, capability) ||
    input.hasGrant(capability, resourceType, resourceId);
  return (
    allowed("terminal.create", "operator", "*") &&
    allowed("terminal.create", "root", rootId) &&
    allowed("root.use", "root", rootId)
  );
}
