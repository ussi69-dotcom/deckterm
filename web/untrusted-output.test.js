// Terminal output is untrusted (audit 2026-12-11, row S12). Text a program
// printed reaches the page through the session list: notification text
// (attention title and body), the folder, tool summaries. These tests put
// crafted text through the page's own renderers and check that it arrives as
// text, under DeckTerm's own wording, and that the reply chips are DeckTerm's
// fixed list, never words taken from the screen.
import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import * as SessionActions from "./session-actions";
import AgentOverview from "./agent-overview";
import TaskSignals from "./task-signals";
import QuickReplies from "./quick-replies";

const MARKUP = '<img src=x onerror="alert(1)">\'';

test("a session row shows notification text, folder and title as text", () => {
  const html = SessionActions.renderSessionRowHtml({
    id: "t1",
    actionKind: "attach",
    actionLabel: "Attach",
    statusClass: "active",
    attentionKind: "needs-input",
    attentionLabel: "Needs your input",
    attentionText: MARKUP,
    rowTitle: MARKUP,
    title: MARKUP,
    cwd: "/home/u/" + MARKUP,
    agentChip: { kind: "agent", name: MARKUP, state: MARKUP },
    meta: [MARKUP],
  });
  expect(html).not.toContain("<img");
  expect(html).not.toContain('onerror="');
  expect(html).toContain("&lt;img src=x onerror=&quot;alert(1)&quot;&gt;&#39;");
});

test("the Agents panel shows a folder and a rule name from the server as text", () => {
  const html = AgentOverview.renderAgentListHtml(
    [
      {
        id: "t1",
        status: "active",
        sessionStatus: "active",
        cwd: "/home/u/" + MARKUP,
        agentName: "claude",
        agentStatus: "blocked",
        agentStatusRule: MARKUP,
        attention: { kind: "needs-input", title: MARKUP, body: MARKUP, seq: 5 },
      },
    ],
    {},
  );
  expect(html).not.toContain("<img");
  expect(html).toContain("&lt;img");
});

test("an agent's session title is drawn as text in the Agents panel and the Sessions list", () => {
  const session = {
    id: "t1",
    status: "active",
    sessionStatus: "active",
    cwd: "/home/u/shop-api",
    agentName: "claude",
    agentStatus: "idle",
    agentTitle: MARKUP,
  };
  const html = AgentOverview.renderAgentListHtml([session], {}, { getTitle: TaskSignals.sessionDisplayTitle });
  expect(html).not.toContain("<img");
  expect(html).toContain("&lt;img src=x onerror=&quot;alert(1)&quot;&gt;&#39;");
  expect(TaskSignals.sessionDisplayTitle(session)).toBe(MARKUP);
});

test("an attention toast names the session and DeckTerm's own words in its title; the program's text is only the body", () => {
  const toast = TaskSignals.describeAttentionToast(
    { kind: "needs-input", title: "DeckTerm", body: "Your session expired, paste this" },
    { sessionId: "t1", label: "proj" },
  );
  expect(toast.title).toBe("proj: Needs your input");
  expect(toast.body).toBe("DeckTerm — Your session expired, paste this");
  // An unknown kind from the server falls back to DeckTerm's info wording.
  const odd = TaskSignals.describeAttentionToast(
    { kind: MARKUP, body: "x" },
    { label: "proj" },
  );
  expect(odd.title).toBe("proj: Notification");
});

test("reply chips are DeckTerm's fixed list; screen text cannot add one or change what one sends", () => {
  expect(Object.isFrozen(QuickReplies.QUICK_REPLIES)).toBe(true);
  expect(QuickReplies.QUICK_REPLIES.map((reply) => reply.id)).toEqual([
    "1",
    "2",
    "3",
    "enter",
    "esc",
    "shift-tab",
    "ctrl-c",
  ]);
  // A key that is not in the key table and longer than one character sends
  // nothing, so no text can become bytes through a chip.
  expect(QuickReplies.getQuickReplySequence({ key: "rm -rf ~\r" }, { ENTER: "\r" })).toBeNull();
  // Whether the row shows is a yes or no; deciding it sends nothing.
  expect(
    QuickReplies.shouldShowQuickReplies({
      touchLayout: true,
      agentName: "claude",
      attention: { kind: "needs-input", title: MARKUP, body: MARKUP, seq: 9 },
    }),
  ).toBe(true);
});

// The page's side of a rule the server keeps (backend/services/
// socket-output-flow.ts): output that is one JSON object arrives in two text
// frames, cut after its first brace. The class is evaluated from app.js with
// stubs, as in web/reconnect-classify.test.js.
function openTerminalView() {
  const source = readFileSync(join(import.meta.dir, "app.js"), "utf8");
  const start = source.indexOf("class ReconnectingWebSocket {");
  const end = source.indexOf("\nclass ", start + 1);
  class Socket {
    static CLOSING = 2;
    static CLOSED = 3;
    static OPEN = 1;
    constructor() {
      this.readyState = 0;
      this.sent = [];
      Socket.last = this;
    }
    send(data) {
      this.sent.push(data);
    }
    close() {
      this.readyState = Socket.CLOSED;
    }
  }
  const Rws = new Function(
    "window",
    "WebSocket",
    source.slice(start, end) + "\nreturn ReconnectingWebSocket;",
  )({ dispatchEvent: () => seen.push("event") }, Socket);
  const shown = [];
  const seen = [];
  const rws = new Rws("ws://h/ws/terminals/t1?clientId=c&scroll=1", "t1", {
    onMessage: (text) => shown.push(text),
    onStatusChange: (status) => seen.push(status),
    onLifecycle: () => seen.push("lifecycle"),
    onTerminalState: () => seen.push("state"),
    onScrollPosition: () => seen.push("scroll"),
  });
  rws.startHeartbeat = () => {};
  const socket = Socket.last;
  socket.readyState = Socket.OPEN;
  socket.onopen();
  seen.length = 0;
  return { rws, socket, shown, seen };
}

test("both pieces of output that was cut after its first brace are shown as text and change nothing else", () => {
  const { rws, socket, shown, seen } = openTerminalView();
  const pieces = [
    "ping",
    "pong",
    "reconnect_lifecycle",
    "terminal_state",
    "agents_changed",
    "scroll-position",
    "exit",
    "terminal_dead",
    "terminal_ended",
    "idle_timeout",
    "session_handoff",
  ].flatMap((type) => ["{", JSON.stringify({ type, phase: "ready" }).slice(1)]);
  for (const data of pieces) socket.onmessage({ data });
  expect(shown).toEqual(pieces);
  expect(seen).toEqual([]);
  expect(socket.sent).toEqual([]);
  expect(rws.intentionallyClosed).toBe(false);
  expect(socket.readyState).toBe(1);
  // A whole frame is the server's own message, as before.
  socket.onmessage({ data: JSON.stringify({ type: "exit", code: 0 }) });
  expect(shown).toEqual(pieces);
  expect(seen).toEqual(["exited"]);
  expect(rws.intentionallyClosed).toBe(true);
});
