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
 * The blocked episodes, by operator name. An episode starts when the rule
 * status becomes "blocked" and ends at "working" or "idle", when the agent
 * changes or exits, or when the operator is gone. "Unknown" (no status) keeps
 * it, as a terminal keeps its committed status when no rule decides. The
 * episodes live in memory only, like a terminal's: after a server restart an
 * operator that is still blocked is announced once more.
 */
export function createOperatorBlockedTracker() {
  const episodes = new Map<string, string>();
  return {
    /** The operators whose blocked episode starts with this observation. */
    observe(operators: OperatorInfo[]): OperatorInfo[] {
      const started: OperatorInfo[] = [];
      const seen = new Set<string>();
      for (const operator of operators) {
        seen.add(operator.name);
        const agent = operator.agentName;
        if (!agent || (episodes.has(operator.name) && episodes.get(operator.name) !== agent)) {
          episodes.delete(operator.name);
        }
        if (!agent) continue;
        if (operator.agentStatus === "blocked") {
          if (!episodes.has(operator.name)) {
            episodes.set(operator.name, agent);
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

export function createOperatorBlockedAlerts(deps: OperatorBlockedAlertDeps) {
  const tracker = createOperatorBlockedTracker();
  let running = false;
  return {
    async tick(): Promise<void> {
      // A slow tmux or push must not stack looks on top of each other.
      if (running) return;
      running = true;
      try {
        const started = tracker.observe(await deps.discover());
        if (!started.length) return;
        const users = await deps.recipients();
        for (const operator of started) {
          for (const userId of users) {
            if (await deps.mayView(userId, operator)) {
              await deps.send(userId, operator);
            }
          }
        }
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
 * edge-trusted tunnel, bootstrap, role bundle, scoped grant.
 */
export function operatorVisibleToPushUser(input: {
  legacyBypass: boolean;
  edgeTrustedTunnel: boolean;
  bootstrapComplete: boolean;
  user: { role: FoundationUserRole; disabled: boolean } | null;
  rootId: string | null;
  hasGrant(capability: string, resourceType: string, resourceId: string): boolean;
}): boolean {
  const { user, rootId } = input;
  if (!rootId) return false;
  if (input.legacyBypass) return true;
  if (!user || user.disabled) return false;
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
