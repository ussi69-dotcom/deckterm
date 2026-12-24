import { describe, expect, test } from "bun:test";
import {
  decideBeforeServer,
  decideBrokeredAdoption,
  decideFromServer,
  parseAdoptionSessionList,
  ADOPTION_SESSION_LIST_MAX_BYTES,
  type AdoptionAccount,
  type AdoptionBinding,
  type AdoptionMapping,
  type AdoptionRow,
  type AdoptionServer,
} from "./isolation-adoption";
import type { EligibilityPolicy, OsAccountFacts } from "./os-mapping-eligibility";

/**
 * Isolation plan slice I7: the decision table of design section 5.4, one
 * case per line, plus rows made before the upgrade, a binding without a
 * creation time, two rows of one person of which one was replaced, a session
 * renamed by its owner, and a session list with a malformed second line.
 */

const NAME = "deckterm_ns_term-1";
const CREATED = 1_765_000_000;
const PID = 4242;

const policy: EligibilityPolicy = {
  minUid: 1000,
  requiredGroupGid: 900,
  serviceUid: 999,
  servicePrimaryGid: 999,
  privilegedGids: [0, 27],
  nologinShells: ["/nologin", "nologin", "/false", "false"],
};

const facts = (over: Partial<OsAccountFacts> = {}): OsAccountFacts => ({
  exists: true,
  username: "dkalice",
  uid: 61001,
  gid: 61001,
  loginShell: "/bin/bash",
  home: "/home/dkalice",
  groupGids: [61001, 900],
  canWriteProtectedPath: false,
  ...over,
});

const account = (over: Partial<OsAccountFacts> = {}): AdoptionAccount => ({
  facts: facts(over),
  policy,
});

const row = (over: Partial<AdoptionRow> = {}): AdoptionRow => ({
  id: "term-1",
  actorUserId: "user-alice",
  execKind: "brokered",
  osUid: 61001,
  ...over,
});

const mapping = (over: Partial<NonNullable<AdoptionMapping>> = {}): AdoptionMapping => ({
  osUsername: "dkalice",
  osUid: 61001,
  osGid: 61001,
  status: "active",
  updatedAt: "2026-12-12T10:00:00.000Z",
  ...over,
});

const binding = (over: Partial<NonNullable<AdoptionBinding>> = {}): AdoptionBinding => ({
  userId: "user-alice",
  osUsername: "dkalice",
  osUid: 61001,
  osGid: 61001,
  mappingUpdatedAt: "2026-12-12T10:00:00.000Z",
  tmuxSessionName: NAME,
  tmuxSessionCreated: CREATED,
  ...over,
});

const proven: AdoptionServer = { scopeActive: true, serverProven: true, listenerPid: PID };
const list = (text: string) => parseAdoptionSessionList(text);
const oneSession = list(`${NAME}\t${CREATED}\t${PID}\n`);
const EXEC = { uid: 61001, gid: 61001, osUsername: "dkalice" };

function decide(over: Partial<Parameters<typeof decideBrokeredAdoption>[0]> = {}) {
  return decideBrokeredAdoption({
    row: row(),
    expectedSessionName: NAME,
    user: { disabled: false },
    mapping: mapping(),
    account: account(),
    linkedView: false,
    binding: binding(),
    server: proven,
    sessions: oneSession,
    ...over,
  });
}

const reasonOf = (d: ReturnType<typeof decide>) =>
  d.kind === "end" ? [d.kind, d.reason, d.effect] : [d.kind];

describe("the table of design 5.4, one case per line", () => {
  test("row not brokered (legacy kind): end the row only, isolation_reconcile_legacy_row", () => {
    expect(reasonOf(decide({ row: row({ execKind: "legacy" }) }))).toEqual([
      "end",
      "isolation_reconcile_legacy_row",
      "end",
    ]);
  });

  test("row not brokered (no kind, or no uid): the same", () => {
    expect(reasonOf(decide({ row: row({ execKind: null }) }))).toEqual([
      "end",
      "isolation_reconcile_legacy_row",
      "end",
    ]);
    expect(reasonOf(decide({ row: row({ osUid: null }) }))).toEqual([
      "end",
      "isolation_reconcile_legacy_row",
      "end",
    ]);
  });

  test("brokered, no binding (made before the upgrade): stop that session as the mapped account, then end, isolation_reconcile_unbound", () => {
    const d = decide({ binding: null });
    expect(reasonOf(d)).toEqual(["end", "isolation_reconcile_unbound", "stop_session_first"]);
    expect(d.kind === "end" && d.exec).toEqual(EXEC);
  });

  test("user disabled: revocation path (stop the scope), isolation_reconcile_user_disabled", () => {
    expect(reasonOf(decide({ user: { disabled: true } }))).toEqual([
      "end",
      "isolation_reconcile_user_disabled",
      "revoke",
    ]);
  });

  test("user missing: the same reason", () => {
    const d = decide({ user: null });
    expect(reasonOf(d)).toEqual(["end", "isolation_reconcile_user_disabled", "revoke"]);
    expect(d.kind === "end" && d.detail).toBe("user_missing");
  });

  test("mapping missing: end the row, never a scope stop, isolation_reconcile_mapping_changed", () => {
    const d = decide({ mapping: null });
    expect(reasonOf(d)).toEqual(["end", "isolation_reconcile_mapping_changed", "end"]);
    expect(d.kind === "end" && d.detail).toBe("mapping_missing");
  });

  test("mapping suspended: revocation path, isolation_reconcile_mapping_changed", () => {
    expect(reasonOf(decide({ mapping: mapping({ status: "suspended" }) }))).toEqual([
      "end",
      "isolation_reconcile_mapping_changed",
      "revoke",
    ]);
  });

  test("mapping not equal to the binding (a re-map, even of the same account): end the row only", () => {
    for (const changed of [
      mapping({ updatedAt: "2026-12-12T11:00:00.000Z" }),
      mapping({ osUsername: "dkother" }),
    ]) {
      const d = decide({ mapping: changed, account: account({ username: "dkother" }) });
      expect(reasonOf(d)).toEqual(["end", "isolation_reconcile_mapping_changed", "end"]);
    }
    // Another uid or gid is a re-map to another account.
    const otherUid = decide({
      mapping: mapping({ osUid: 61005 }),
      account: account({ uid: 61005 }),
    });
    expect(reasonOf(otherUid)).toEqual(["end", "isolation_reconcile_mapping_changed", "end"]);
    const otherGid = decide({
      mapping: mapping({ osGid: 61005 }),
      account: account({ gid: 61005, groupGids: [61005, 900] }),
    });
    expect(reasonOf(otherGid)).toEqual(["end", "isolation_reconcile_mapping_changed", "end"]);
  });

  test("account drift (uid, gid or name gone): suspend with os_mapping_drift and revoke, isolation_reconcile_drift", () => {
    for (const drifted of [
      account({ uid: 61009 }),
      account({ gid: 61009 }),
      account({ exists: false, uid: -1, gid: -1 }),
    ]) {
      const d = decide({ account: drifted });
      expect(reasonOf(d)).toEqual(["end", "isolation_reconcile_drift", "revoke"]);
      expect(d.kind === "end" && d.suspendReason).toBe("os_mapping_drift");
    }
  });

  test("account gone or changed while the group lookups failed (no policy): suspend and revoke all the same", () => {
    for (const drifted of [
      facts({ uid: 61009 }),
      facts({ gid: 61009 }),
      facts({ exists: false, uid: -1, gid: -1 }),
    ]) {
      const d = decide({ account: { facts: drifted, policy: null } });
      expect(reasonOf(d)).toEqual(["end", "isolation_reconcile_drift", "revoke"]);
      expect(d.kind === "end" && d.suspendReason).toBe("os_mapping_drift");
    }
  });

  test("account as linked while the group lookups failed (no policy), or no facts at all: unknown, the row is left alone", () => {
    for (const unchecked of [{ facts: facts(), policy: null }, null]) {
      expect(decide({ account: unchecked })).toEqual({
        kind: "unknown",
        detail: "account_not_checked",
      });
    }
  });

  test("account no longer eligible (gained a privileged group): suspend with the resolver's reason and revoke", () => {
    const d = decide({ account: account({ groupGids: [61001, 900, 27] }) });
    expect(reasonOf(d)).toEqual(["end", "isolation_reconcile_drift", "revoke"]);
    expect(d.kind === "end" && d.suspendReason).toBe("ineligible:privileged_group_member");
  });

  test("scope inactive: end the row (proof of absence), isolation_reconcile_missing", () => {
    const d = decide({ server: { scopeActive: false, serverProven: null, listenerPid: null } });
    expect(reasonOf(d)).toEqual(["end", "isolation_reconcile_missing", "end"]);
  });

  test("server process not in the scope or not the uid: end, never attach, isolation_reconcile_foreign_server", () => {
    const d = decide({ server: { scopeActive: true, serverProven: false, listenerPid: 5151 } });
    expect(reasonOf(d)).toEqual(["end", "isolation_reconcile_foreign_server", "end"]);
  });

  test("verified server, session absent: end the row (proof of absence), isolation_reconcile_missing", () => {
    const d = decide({ sessions: list(`deckterm_ns_other\t${CREATED}\t${PID}\n`) });
    expect(reasonOf(d)).toEqual(["end", "isolation_reconcile_missing", "end"]);
    expect(d.kind === "end" && d.detail).toBe("session_absent");
  });

  test("verified server, session present, creation time differs: end and kill that session, isolation_reconcile_session_replaced", () => {
    const d = decide({ sessions: list(`${NAME}\t${CREATED + 5}\t${PID}\n`) });
    expect(reasonOf(d)).toEqual(["end", "isolation_reconcile_session_replaced", "end_and_kill_session"]);
    expect(d.kind === "end" && d.exec).toEqual(EXEC);
  });

  test("broker error or timeout: unknown, the row is left alone", () => {
    expect(decide({ server: null })).toEqual({ kind: "unknown", detail: "no_server_answer" });
  });

  test("the broker cannot tell (cgroup v1, a fact unreadable): unknown, never proven", () => {
    expect(
      decide({ server: { scopeActive: true, serverProven: null, listenerPid: PID } }).kind,
    ).toBe("unknown");
    expect(
      decide({ server: { scopeActive: true, serverProven: true, listenerPid: null } }).kind,
    ).toBe("unknown");
  });

  test("socket missing or list unreadable while the scope is active: unknown", () => {
    expect(decide({ sessions: null })).toEqual({
      kind: "unknown",
      detail: "session_list_unreadable",
    });
  });

  test("a list from another server than the proven one: unknown", () => {
    expect(decide({ sessions: list(`${NAME}\t${CREATED}\t${PID + 1}\n`) })).toEqual({
      kind: "unknown",
      detail: "session_list_not_from_proven_server",
    });
  });

  test("all of A1 to A9 hold: adopt, as the mapped account", () => {
    expect(decide()).toEqual({
      kind: "adopt",
      reason: "isolation_reconcile_adopted",
      exec: EXEC,
    });
  });
});

describe("the cases the plan and the review notes name", () => {
  test("rows made before the upgrade: no binding is unbound whatever the server says, and is never adopted", () => {
    for (const server of [proven, null, { scopeActive: false, serverProven: null, listenerPid: null }]) {
      const d = decide({ binding: null, server });
      expect(reasonOf(d)).toEqual(["end", "isolation_reconcile_unbound", "stop_session_first"]);
    }
  });

  test("a row made under another account than the mapping's is unbound, and no session is killed", () => {
    const d = decide({ binding: null, row: row({ osUid: 61005 }) });
    expect(reasonOf(d)).toEqual(["end", "isolation_reconcile_unbound", "end"]);
    expect(d.kind === "end" && d.exec).toBeNull();
  });

  test("a binding with no creation time is never adopted (unbound): its session is stopped as the mapped account before the row ends", () => {
    const d = decide({ binding: binding({ tmuxSessionCreated: null }) });
    expect(reasonOf(d)).toEqual(["end", "isolation_reconcile_unbound", "stop_session_first"]);
    expect(d).toMatchObject({ detail: "no_creation_time", exec: EXEC });
  });

  test("a binding of another person, another uid or another session name is not this row's binding", () => {
    for (const other of [
      binding({ userId: "user-bob" }),
      binding({ osUid: 61005 }),
      binding({ tmuxSessionName: "deckterm_ns_term-2" }),
    ]) {
      const d = decide({ binding: other });
      expect(reasonOf(d)).toEqual(["end", "isolation_reconcile_unbound", "stop_session_first"]);
      expect(d).toMatchObject({ detail: "binding_does_not_match_row", exec: EXEC });
    }
    // Another account than the linked one: nobody to ask about the session as.
    const foreign = decide({ binding: binding(), row: row({ osUid: 61005 }) });
    expect(reasonOf(foreign)).toEqual(["end", "isolation_reconcile_unbound", "end"]);
    expect(foreign).toMatchObject({ detail: "binding_does_not_match_row", exec: null });
  });

  test("a linked view is never given back and never judged by a binding: it ends as a view, as the mapped account", () => {
    for (const other of [null, binding()]) {
      const d = decide({ linkedView: true, binding: other });
      expect(reasonOf(d)).toEqual(["end", "isolation_reconcile_unbound", "end_view"]);
      expect(d).toMatchObject({ detail: "linked_view", exec: EXEC, stopRowUnit: false });
    }
    const foreign = decide({ linkedView: true, binding: null, row: row({ osUid: 61005 }) });
    expect(reasonOf(foreign)).toEqual(["end", "isolation_reconcile_mapping_changed", "end"]);
    expect(foreign).toMatchObject({ detail: "mapping_differs_from_row", stopRowUnit: false });
  });

  test("a linked view of a person without access goes the way of their other sessions, and an account that could not be checked leaves it alone", () => {
    const view = { linkedView: true, binding: null };
    for (const [over, reason] of [
      [{ user: { disabled: true } }, "isolation_reconcile_user_disabled"],
      [{ mapping: mapping({ status: "suspended" }) }, "isolation_reconcile_mapping_changed"],
      [{ account: account({ uid: 61009 }) }, "isolation_reconcile_drift"],
    ] as const) {
      expect(reasonOf(decide({ ...view, ...over }))).toEqual(["end", reason, "revoke"]);
    }
    expect(decide({ ...view, account: null })).toEqual({
      kind: "unknown",
      detail: "account_not_checked",
    });
  });

  test("two rows of one person, one replaced: one adopted, one ended, from the same facts", () => {
    const sessions = list(
      `${NAME}\t${CREATED}\t${PID}\ndeckterm_ns_term-2\t${CREATED + 60}\t${PID}\n`,
    );
    const first = decide({ sessions });
    const second = decide({
      sessions,
      row: row({ id: "term-2" }),
      expectedSessionName: "deckterm_ns_term-2",
      binding: binding({ tmuxSessionName: "deckterm_ns_term-2", tmuxSessionCreated: CREATED + 30 }),
    });
    expect(first.kind).toBe("adopt");
    expect(reasonOf(second)).toEqual(["end", "isolation_reconcile_session_replaced", "end_and_kill_session"]);
  });

  test("a session its owner renamed inside tmux no longer matches its binding: ended as missing, not adopted", () => {
    const d = decide({ sessions: list(`my-renamed-work\t${CREATED}\t${PID}\n`) });
    expect(reasonOf(d)).toEqual(["end", "isolation_reconcile_missing", "end"]);
  });

  test("a malformed second line that names the session ends the row, it is never skipped for the good first line", () => {
    for (const second of [
      `${NAME}\t${CREATED}`,
      `${NAME}\tnot-a-time\t${PID}`,
      `${NAME}\t${CREATED}\t${PID}\textra`,
      `${NAME}`,
    ]) {
      const d = decide({ sessions: list(`${NAME}\t${CREATED}\t${PID}\n${second}\n`) });
      expect(reasonOf(d)).toEqual(["end", "isolation_reconcile_session_replaced", "end"]);
      expect(d.kind === "end" && d.detail).toBe("session_listed_twice");
    }
  });

  test("the only line naming the session is malformed while others are fine: ended, not guessed", () => {
    const d = decide({
      sessions: list(`deckterm_ns_other\t${CREATED}\t${PID}\n${NAME}\t${CREATED}x\t${PID}\n`),
    });
    expect(reasonOf(d)).toEqual(["end", "isolation_reconcile_session_replaced", "end"]);
    expect(d.kind === "end" && d.detail).toBe("session_line_unreadable");
  });

  test("a malformed second line about another session changes nothing", () => {
    const d = decide({ sessions: list(`${NAME}\t${CREATED}\t${PID}\nweird line\n`) });
    expect(d.kind).toBe("adopt");
  });

  test("disabled wins over every other finding", () => {
    const d = decide({
      user: { disabled: true },
      mapping: mapping({ status: "suspended" }),
      binding: null,
      server: null,
    });
    expect(reasonOf(d)).toEqual(["end", "isolation_reconcile_user_disabled", "revoke"]);
  });

  test("a disabled person without a mapping: the row is ended, no scope is stopped", () => {
    expect(reasonOf(decide({ user: { disabled: true }, mapping: null }))).toEqual([
      "end",
      "isolation_reconcile_user_disabled",
      "end",
    ]);
  });

  test("a legacy row of a disabled person is ended as a legacy row (never revoked from it)", () => {
    expect(
      reasonOf(decide({ row: row({ execKind: "legacy" }), user: { disabled: true } })),
    ).toEqual(["end", "isolation_reconcile_legacy_row", "end"]);
  });

  test("an active mapping without an account probe is unknown, never adopted", () => {
    expect(decide({ account: null })).toEqual({ kind: "unknown", detail: "account_not_checked" });
  });
});

describe("the two steps", () => {
  test("decideBeforeServer stops at verify with the mapping's account when nothing local fails", () => {
    expect(
      decideBeforeServer({
        row: row(),
        expectedSessionName: NAME,
        user: { disabled: false },
        mapping: mapping(),
        account: account(),
        linkedView: false,
        binding: binding(),
      }),
    ).toEqual({ kind: "verify", exec: EXEC });
  });

  test("decideFromServer never adopts on a proof that is not true", () => {
    for (const server of [
      null,
      { scopeActive: true, serverProven: null, listenerPid: PID },
      { scopeActive: true, serverProven: false, listenerPid: PID },
    ] as AdoptionServer[]) {
      const d = decideFromServer({
        exec: EXEC,
        expectedSessionName: NAME,
        bindingCreated: CREATED,
        server,
        sessions: oneSession,
      });
      expect(d.kind).not.toBe("adopt");
    }
  });
});

describe("parseAdoptionSessionList", () => {
  test("reads each line and the one server pid", () => {
    const parsed = list(`a\t1\t7\nb\t2\t7\n`)!;
    expect(parsed.serverPid).toBe(7);
    expect(parsed.lines).toEqual([
      { name: "a", created: 1, pid: 7 },
      { name: "b", created: 2, pid: 7 },
    ]);
  });

  test("two different server pids, or none, give no server pid", () => {
    expect(list(`a\t1\t7\nb\t2\t8\n`)!.serverPid).toBeNull();
    expect(list(`a\tx\t7\n`)!.serverPid).toBeNull();
    expect(list("")!.serverPid).toBeNull();
  });

  test("a malformed line keeps its name and has no numbers", () => {
    expect(list(`a\t01\t7\n`)!.lines).toEqual([{ name: "a", created: null, pid: null }]);
  });
});

describe("a long session list (review P1-3)", () => {
  test("the list is indexed by session name once, and a row is decided by looking its name up", () => {
    const parsed = list(`a\t1\t7\nb\t2\t7\na\tx\t7\n`)!;
    expect(parsed.byName.get("a")).toEqual([
      { name: "a", created: 1, pid: 7 },
      { name: "a", created: null, pid: null },
    ]);
    expect(parsed.byName.get("b")).toEqual([{ name: "b", created: 2, pid: 7 }]);
    // The decision reads the index, not the line list: an index that holds
    // the session decides it even when the line list is empty.
    const indexed = {
      serverPid: PID,
      lines: [],
      byName: new Map([[NAME, [{ name: NAME, created: CREATED, pid: PID }]]]),
    };
    expect(decide({ sessions: indexed }).kind).toBe("adopt");
  });

  test("a list of 50,000 lines decides ten rows through the index", () => {
    // Short names and times keep 50,000 lines under the 1 MiB bound.
    const names = Array.from({ length: 50_000 }, (_, i) => `s${i}`);
    const text = names.map((name, i) => `${name}\t${i + 1}\t${PID}`).join("\n") + "\n";
    expect(Buffer.byteLength(text)).toBeLessThan(ADOPTION_SESSION_LIST_MAX_BYTES);
    const sessions = list(text)!;
    expect(sessions.byName.size).toBe(50_000);
    for (let k = 0; k < 10; k++) {
      const i = k * 4_999;
      const d = decide({
        sessions,
        row: row({ id: `t${i}` }),
        expectedSessionName: names[i],
        binding: binding({
          tmuxSessionName: names[i],
          tmuxSessionCreated: k % 2 === 0 ? i + 1 : i + 2,
        }),
      });
      expect(d.kind === "adopt" ? "adopt" : d.kind === "end" ? d.reason : d.kind).toBe(
        k % 2 === 0 ? "adopt" : "isolation_reconcile_session_replaced",
      );
    }
  });

  test("a list longer than 1 MiB is not parsed: unknown, like a refused read", () => {
    const line = `${NAME}\t${CREATED}\t${PID}\n`;
    const big = line + "x".repeat(ADOPTION_SESSION_LIST_MAX_BYTES);
    expect(list(big)).toBeNull();
    expect(decide({ sessions: list(big) })).toEqual({
      kind: "unknown",
      detail: "session_list_unreadable",
    });
    // Exactly at the bound it is still read.
    const atBound = line + "y".repeat(ADOPTION_SESSION_LIST_MAX_BYTES - Buffer.byteLength(line) - 1) + "\n";
    expect(Buffer.byteLength(atBound)).toBe(ADOPTION_SESSION_LIST_MAX_BYTES);
    expect(decide({ sessions: list(atBound) }).kind).toBe("adopt");
  });
});

describe("a row without a binding may be a terminal started without tmux (review P2-1)", () => {
  test("both no_binding lines ask for the row's own unit to be stopped first", () => {
    for (const d of [decide({ binding: null }), decide({ binding: null, row: row({ osUid: 61005 }) })]) {
      expect(d.kind === "end" && d.detail).toBe("no_binding");
      expect(d.kind === "end" && d.stopRowUnit).toBe(true);
    }
  });

  test("no other reason asks for a unit stop", () => {
    for (const d of [
      decide({ row: row({ execKind: "legacy" }) }),
      decide({ user: { disabled: true } }),
      decide({ mapping: null }),
      decide({ mapping: mapping({ status: "suspended" }) }),
      decide({ account: account({ uid: 61009 }) }),
      decide({ binding: binding({ tmuxSessionCreated: null }) }),
      decide({ binding: binding({ userId: "user-bob" }) }),
      decide({ mapping: mapping({ updatedAt: "2026-12-12T11:00:00.000Z" }) }),
      decide({ server: { scopeActive: false, serverProven: null, listenerPid: null } }),
      decide({ server: { scopeActive: true, serverProven: false, listenerPid: 5151 } }),
      decide({ sessions: list(`other\t${CREATED}\t${PID}\n`) }),
      decide({ sessions: list(`${NAME}\t${CREATED + 5}\t${PID}\n`) }),
    ]) {
      expect(d.kind).toBe("end");
      expect(d.kind === "end" && d.stopRowUnit).toBe(false);
    }
  });
});
