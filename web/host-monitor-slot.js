// Who has reserved the cards (design: docs/plans/2026-12-26-host-monitor-slot-design.md), as
// words: what the summary's field "slot" says of the slot file. Pure;
// web/host-monitor-view-slot.js draws it. The names of cards, the times and the spans are
// those of web/host-monitor-data.js, so that every tab says them alike.
//
// It is what somebody wrote, told and not judged: a reservation past its end still counts
// until its file has gone. What is not known says so, and never "nobody".

// Wrapped so its helpers never leak into (or clash with) the other classic
// <script> globals; the public surface is the exported object below.
(function () {
  function resolveData() {
    if (typeof window !== "undefined" && window.HostMonitorData) return window.HostMonitorData;
    return typeof require !== "undefined" ? require("./host-monitor-data") : null;
  }

  function resolveTabs() {
    if (typeof window !== "undefined" && window.HostMonitorTabs) return window.HostMonitorTabs;
    return typeof require !== "undefined" ? require("./host-monitor-tabs") : null;
  }

  const data = resolveData();
  const { knowsHolders } = resolveTabs();

  const NOTHING = { said: "", job: "", who: "", cards: "", time: "", outside: "" };

  // Did the page get no answer for a while? Then what the last one said may be over.
  const unanswered = (missedPolls) => data.stateLine({ enabled: true, provider: "none" }, { missedPolls }).kind !== "none";

  // "GPU 0", "GPU 0 and 1", "GPU 0, 1 and 2"
  function cardNames([first, ...others]) {
    const names = [data.namedCard(first).label, ...others];
    return names.length < 2 ? names.join("") : `${names.slice(0, -1).join(", ")} and ${names.at(-1)}`;
  }

  // "3 h 8 min"
  const lengthText = (ms) => data.runningText(ms / 1000);

  // By the time at which the server read the file: the browser's clock may differ.
  function timeText({ sinceMs, untilMs, readAtMs }) {
    const clock = (atMs) => data.datedClock(atMs, { besideMs: readAtMs, seconds: false });
    if (untilMs === null) return sinceMs === null ? "" : `since ${clock(sinceMs)}`;
    if (untilMs > readAtMs) return `until ${clock(untilMs)}, in ${lengthText(untilMs - readAtMs)}`;
    return `was to end at ${clock(untilMs)}, ${lengthText(readAtMs - untilMs)} ago`;
  }

  // The cards that somebody holds beside the reserved ones; "" also while it is not known
  // who holds the cards.
  function outsideText(summary, reserved, { missedPolls }) {
    if (!summary.holders || !knowsHolders(summary, { missedPolls })) return "";
    const held = new Set(summary.holders.list.flatMap(({ cards }) => (cards ?? []).map(({ index }) => index)));
    const outside = [...held].filter((index) => !reserved.includes(index)).sort((a, b) => a - b);
    if (outside.length === 0) return "";
    return `${cardNames(outside)} ${outside.length === 1 ? "is" : "are"} in use outside the reservation`;
  }

  // null: there is nothing to say, before the first summary and from a server that has no
  // slot file or does not know of one. Else the words of each part, "" for one that is not
  // there. said: the sentence in place of the job and of who.
  function slotWords(summary, { missedPolls = 0 } = {}) {
    if (!summary || summary.slot === undefined) return null;
    const { slot } = summary;
    if (slot === null || unanswered(missedPolls)) return { ...NOTHING, said: "Who has reserved the cards is not known now" };
    if (!slot.taken) return { ...NOTHING, said: "Nobody has reserved the cards" };
    const { job, who } = slot;
    const cards = slot.cards ?? [];
    return {
      said: job || who ? "" : "The cards are reserved; by whom is not said",
      job: job ?? "",
      who: who ?? "",
      cards: cards.length === 0 ? "which cards is not said" : cardNames(cards),
      time: timeText(slot),
      outside: cards.length === 0 ? "" : outsideText(summary, cards, { missedPolls }),
    };
  }

  const HostMonitorSlot = { slotWords };

  if (typeof window !== "undefined") {
    window.HostMonitorSlot = HostMonitorSlot;
  }

  if (typeof module !== "undefined" && module.exports) {
    module.exports = HostMonitorSlot;
  }
})();
