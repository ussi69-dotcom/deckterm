import {
  evaluateOsAccountEligibility,
  type EligibilityPolicy,
  type OsAccountFacts,
} from "./os-mapping-eligibility";

/**
 * Isolation plan slice I7 (design
 * docs/plans/2026-12-12-isolation-survives-restart-design.md, section 5.4):
 * what DeckTerm does, at start-up under per-user isolation, with one terminal
 * session recorded as active. A session is given back ("adopted") only when
 * every condition A1 to A9 of the design holds: the row is brokered (A1), it
 * has a binding written at creation (A2), the person exists and is not
 * disabled (A3), the person's mapping is active and is the very mapping the
 * binding names (A4), the Unix account is still that account and still
 * eligible (A5), the broker proved the tmux server is the one it started for
 * that account (A7), and that server lists the same session with the same
 * creation time (A8). A6 (the broker's protocol) is checked by the caller:
 * without protocol 3 no proof is asked and every row that reaches the server
 * stage is "unknown". A9 (grants) is not re-checked, as on a running server.
 *
 * Everything here is pure: the caller gathers the facts (database rows, the
 * account probe, the broker's verify-server answer and the session list read
 * as the person) and carries out the effect. Each "end" names exactly one
 * audit reason. "unknown" (no usable answer) never ends a row.
 *
 * A proof decides only its own account: the server facts passed in must be
 * the answer for the uid the mapping names, and they are used only for a row
 * whose binding and record name that same uid.
 *
 * The check is one moment. A person who renames their own sessions right
 * after it can make their own row show another of their own sessions,
 * exactly as they can on a running server (which re-attaches by name); it
 * never reaches another person's row.
 */

export type AdoptionEndReason =
  | "isolation_reconcile_legacy_row"
  | "isolation_reconcile_unbound"
  | "isolation_reconcile_user_disabled"
  | "isolation_reconcile_mapping_changed"
  | "isolation_reconcile_drift"
  | "isolation_reconcile_missing"
  | "isolation_reconcile_foreign_server"
  | "isolation_reconcile_session_replaced";

export const ADOPTED_REASON = "isolation_reconcile_adopted" as const;

/** The session row as recorded in terminal_sessions. */
export type AdoptionRow = {
  id: string;
  actorUserId: string | null;
  execKind: string | null;
  osUid: number | null;
};

/** The person the row names; null when there is no such user. */
export type AdoptionUser = { disabled: boolean } | null;

/** The person's mapping now, with its version (updated_at as stored). */
export type AdoptionMapping = {
  osUsername: string;
  osUid: number;
  osGid: number;
  status: string;
  updatedAt: string;
} | null;

/** The binding written when the terminal was created. */
export type AdoptionBinding = {
  userId: string;
  osUsername: string;
  osUid: number;
  osGid: number;
  mappingUpdatedAt: string;
  tmuxSessionName: string;
  tmuxSessionCreated: number | null;
} | null;

/** The live account probe, the same one resolveExecutionContext runs before
 *  every spawn. An account whose facts could not be gathered has no value of
 *  this type: the caller passes null, never facts that read as a missing
 *  account. `policy` is null when only the group lookups behind it failed. */
export type AdoptionAccount = {
  facts: OsAccountFacts;
  policy: EligibilityPolicy | null;
};

/** The broker's verify-server answer for the mapping's uid; null when there
 *  was no usable answer (a refusal, a timeout, a broker that does not know the
 *  request). */
export type AdoptionServer = {
  scopeActive: boolean;
  serverProven: boolean | null;
  listenerPid: number | null;
} | null;

/** One line of `list-sessions -F "#{session_name}\t#{session_created}\t#{pid}"`.
 *  `created` and `pid` are null when the line does not have that shape. */
export type AdoptionSessionLine = {
  name: string;
  created: number | null;
  pid: number | null;
};

export type AdoptionSessionList = {
  /** The one server pid every well-formed line names; null when the lines
   *  name none or more than one. */
  serverPid: number | null;
  lines: AdoptionSessionLine[];
  /** Every line by the session name it names, built once per list, so each
   *  row is looked up instead of scanning the whole list. */
  byName: Map<string, AdoptionSessionLine[]>;
};

/** A session list longer than this (UTF-8 bytes) is not parsed at all: it
 *  reads as unreadable, like a refused read. The list is the person's own
 *  word and can be made as long as they like. */
export const ADOPTION_SESSION_LIST_MAX_BYTES = 1024 * 1024;

export type AdoptionEndEffect =
  | "end"
  | "stop_session_first"
  | "end_view"
  | "end_and_kill_session"
  | "revoke";

export type AdoptionExec = { uid: number; gid: number; osUsername: string };

export type AdoptionDecision =
  | { kind: "adopt"; reason: typeof ADOPTED_REASON; exec: AdoptionExec }
  | {
      kind: "end";
      reason: AdoptionEndReason;
      /** What exactly failed, for the audit row's data and the log. */
      detail: string;
      /**
       * "end": mark the row ended. "stop_session_first": stop the row's tmux
       * session as the mapped account (exec) and mark the row ended only when
       * that is proven. "end_view": the same for a linked view, whose session
       * is stopped only when nothing else uses it. "end_and_kill_session":
       * mark the row ended, then kill the session that has its name now, as
       * the mapped account. "revoke":
       * the person's revocation path (stop the mapping's scope under the
       * account lock, end the rows only on proof), after suspending the
       * mapping with suspendReason when that is set.
       */
      effect: AdoptionEndEffect;
      suspendReason: string | null;
      exec: AdoptionExec | null;
      /**
       * True only for a row with no binding: it may be a terminal started
       * without tmux, whose own broker unit is named by the terminal id. The
       * caller stops that unit first and ends the row only when the stop is
       * proven.
       */
      stopRowUnit: boolean;
    }
  | { kind: "unknown"; detail: string }
  /** Only from decideBeforeServer: every check that needs no broker passed;
   *  the server facts of exec.uid decide the rest. */
  | { kind: "verify"; exec: AdoptionExec };

const CREATED_RE = /^[1-9][0-9]{0,11}$/;
const PID_RE = /^[1-9][0-9]{0,9}$/;

/**
 * Reads the person's session list. A line counts for a session name when the
 * text before its first tab is that name, so a line that names the session
 * but is malformed (a missing or extra field, a creation time that is not a
 * whole number) is still seen and can never be skipped in favour of another.
 * Null (unreadable) when the text is longer than
 * ADOPTION_SESSION_LIST_MAX_BYTES.
 */
export function parseAdoptionSessionList(
  stdout: string,
): AdoptionSessionList | null {
  if (Buffer.byteLength(stdout, "utf8") > ADOPTION_SESSION_LIST_MAX_BYTES) {
    return null;
  }
  const lines: AdoptionSessionLine[] = [];
  const byName = new Map<string, AdoptionSessionLine[]>();
  const pids = new Set<number>();
  for (const line of stdout.split("\n")) {
    if (line === "") continue;
    const fields = line.split("\t");
    const wellFormed =
      fields.length === 3 && CREATED_RE.test(fields[1]) && PID_RE.test(fields[2]);
    const created = wellFormed ? Number(fields[1]) : null;
    const pid = wellFormed ? Number(fields[2]) : null;
    if (pid !== null) pids.add(pid);
    const entry = { name: fields[0], created, pid };
    lines.push(entry);
    const named = byName.get(entry.name);
    if (named) named.push(entry);
    else byName.set(entry.name, [entry]);
  }
  return {
    serverPid: pids.size === 1 ? [...pids][0] : null,
    lines,
    byName,
  };
}

function end(
  reason: AdoptionEndReason,
  detail: string,
  effect: AdoptionEndEffect = "end",
  extra: { suspendReason?: string; exec?: AdoptionExec } = {},
): AdoptionDecision {
  return {
    kind: "end",
    reason,
    detail,
    effect,
    suspendReason: extra.suspendReason ?? null,
    exec: extra.exec ?? null,
    stopRowUnit: detail === "no_binding",
  };
}

/**
 * The checks that need no broker: A1 to A5 and the binding (A2, and the
 * parts of A4 and A8 the binding records). Returns an "end", an "unknown"
 * (only when the account of an active mapping could not be checked: no facts,
 * or facts that match the mapping but no policy), or
 * "verify" with the account whose server facts decide the rest.
 *
 * Precedence: a row that is not brokered is ended as such whoever it names;
 * a missing or disabled person wins over everything else (and is revoked
 * when a mapping still names an account); then the mapping, then the
 * account, then the linked view's record or the binding.
 */
export function decideBeforeServer(input: {
  row: AdoptionRow;
  /** The tmux session name this server gives the row's id. */
  expectedSessionName: string;
  user: AdoptionUser;
  mapping: AdoptionMapping;
  /** Read when the mapping is active, ignored otherwise; null when the
   *  account could not be checked. */
  account: AdoptionAccount | null;
  /** The row has a linked view's record: it shows another terminal's session. */
  linkedView: boolean;
  binding: AdoptionBinding;
}): AdoptionDecision {
  const { row, user, mapping, binding, account } = input;
  // A1
  if (row.execKind !== "brokered" || row.osUid == null) {
    return end("isolation_reconcile_legacy_row", "not_brokered");
  }
  // A3: disabled wins. With a mapping the revocation path stops that
  // mapping's own scope; without one no account is this person's any more,
  // so the row is only ended.
  if (!user || user.disabled) {
    return end(
      "isolation_reconcile_user_disabled",
      user ? "user_disabled" : "user_missing",
      mapping ? "revoke" : "end",
    );
  }
  // A4 (status). A missing mapping names no account this person still has:
  // never a scope stop from it. A suspended one takes the revocation path.
  if (!mapping) {
    return end("isolation_reconcile_mapping_changed", "mapping_missing");
  }
  if (mapping.status !== "active") {
    return end("isolation_reconcile_mapping_changed", "mapping_suspended", "revoke");
  }
  // A5: the same probe and policy as before every spawn. Drift or lost
  // eligibility suspends the mapping (with the resolver's own reasons) and
  // revokes. An account that could not be checked is neither: the row is left
  // as it is and judged again later. As in the resolver, the account is
  // compared before the policy is needed, so a failed group lookup never hides
  // an account that is gone or changed.
  if (!account) return { kind: "unknown", detail: "account_not_checked" };
  const facts = account.facts;
  if (
    !facts.exists ||
    facts.uid !== mapping.osUid ||
    facts.gid !== mapping.osGid
  ) {
    return end("isolation_reconcile_drift", "account_changed", "revoke", {
      suspendReason: "os_mapping_drift",
    });
  }
  if (!account.policy) return { kind: "unknown", detail: "account_not_checked" };
  const eligibility = evaluateOsAccountEligibility(facts, account.policy);
  if (!eligibility.ok) {
    return end("isolation_reconcile_drift", "account_ineligible", "revoke", {
      suspendReason: `ineligible:${eligibility.reason}`,
    });
  }
  const exec: AdoptionExec = {
    uid: mapping.osUid,
    gid: mapping.osGid,
    osUsername: mapping.osUsername,
  };
  // The session of a row can be asked about only as the account it runs as:
  // without that account the row ends, and nothing says what became of the
  // session.
  const endOnProof = (detail: string) =>
    row.osUid === mapping.osUid
      ? end("isolation_reconcile_unbound", detail, "stop_session_first", { exec })
      : end("isolation_reconcile_unbound", detail);
  // A linked view has a record in place of a binding and is never given back.
  if (input.linkedView) {
    return row.osUid === mapping.osUid
      ? end("isolation_reconcile_unbound", "linked_view", "end_view", { exec })
      : end("isolation_reconcile_mapping_changed", "mapping_differs_from_row");
  }
  // A2: a row made before the upgrade has no binding.
  if (!binding) return endOnProof("no_binding");
  if (
    binding.userId !== row.actorUserId ||
    binding.osUid !== row.osUid ||
    binding.tmuxSessionName !== input.expectedSessionName
  ) {
    return endOnProof("binding_does_not_match_row");
  }
  // A4 (identity): the mapping now must be the mapping the binding recorded,
  // version included, and the row must run under it.
  if (
    binding.osUsername !== mapping.osUsername ||
    binding.osUid !== mapping.osUid ||
    binding.osGid !== mapping.osGid ||
    binding.mappingUpdatedAt !== mapping.updatedAt ||
    row.osUid !== mapping.osUid
  ) {
    return end("isolation_reconcile_mapping_changed", "mapping_differs_from_binding");
  }
  const created = binding.tmuxSessionCreated;
  if (created === null || !Number.isSafeInteger(created) || created < 1) {
    return endOnProof("no_creation_time");
  }
  return { kind: "verify", exec };
}

/**
 * A7 and A8, from the broker's verify-server answer for exec.uid and the
 * session list read as that account. Only proof of absence ends a row as
 * missing: the scope is inactive, or the proven server does not list the
 * session. A server that is not the broker's own is never adopted. A list
 * that names the session in a way that cannot be read as exactly one
 * well-formed line is not the recorded session: ended, never guessed.
 */
export function decideFromServer(input: {
  exec: AdoptionExec;
  expectedSessionName: string;
  bindingCreated: number;
  server: AdoptionServer;
  sessions: AdoptionSessionList | null;
}): AdoptionDecision {
  const { server, sessions, exec } = input;
  if (!server) return { kind: "unknown", detail: "no_server_answer" };
  if (!server.scopeActive) {
    return end("isolation_reconcile_missing", "scope_inactive");
  }
  if (server.serverProven === false) {
    return end("isolation_reconcile_foreign_server", "server_not_proven");
  }
  if (server.serverProven !== true || server.listenerPid === null) {
    return { kind: "unknown", detail: "server_cannot_tell" };
  }
  if (!sessions) return { kind: "unknown", detail: "session_list_unreadable" };
  if (sessions.serverPid === null || sessions.serverPid !== server.listenerPid) {
    return { kind: "unknown", detail: "session_list_not_from_proven_server" };
  }
  const named = sessions.byName.get(input.expectedSessionName) ?? [];
  if (named.length === 0) {
    return end("isolation_reconcile_missing", "session_absent");
  }
  if (named.length > 1) {
    return end("isolation_reconcile_session_replaced", "session_listed_twice");
  }
  const [line] = named;
  if (line.created === null || line.pid !== server.listenerPid) {
    return end("isolation_reconcile_session_replaced", "session_line_unreadable");
  }
  if (line.created !== input.bindingCreated) {
    return end(
      "isolation_reconcile_session_replaced",
      "creation_time_differs",
      "end_and_kill_session",
      { exec },
    );
  }
  return { kind: "adopt", reason: ADOPTED_REASON, exec };
}

/**
 * The whole decision for one row, the table of design section 5.4 in one
 * call. `server` and `sessions` are the facts of the account the mapping
 * names; they are read only when every check before them passed.
 */
export function decideBrokeredAdoption(input: {
  row: AdoptionRow;
  expectedSessionName: string;
  user: AdoptionUser;
  mapping: AdoptionMapping;
  account: AdoptionAccount | null;
  linkedView: boolean;
  binding: AdoptionBinding;
  server: AdoptionServer;
  sessions: AdoptionSessionList | null;
}): AdoptionDecision {
  const before = decideBeforeServer(input);
  if (before.kind !== "verify") return before;
  return decideFromServer({
    exec: before.exec,
    expectedSessionName: input.expectedSessionName,
    bindingCreated: input.binding!.tmuxSessionCreated!,
    server: input.server,
    sessions: input.sessions,
  });
}
