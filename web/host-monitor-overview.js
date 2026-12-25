// The Monitor's first tab, Overview (design:
// docs/plans/2026-12-24-host-monitor-tabs-design.md), as data: what is on the cards, what
// runs, what needs a look and how the server is, in a few rows each. Pure;
// web/host-monitor-view.js draws it. Every text is one that another tab shows too, by
// the rules of web/host-monitor-data.js.
//
// What is not known says so: a missing figure reads "n/a", never 0.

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
  const { cardLine, knowsHolders, tabOf } = resolveTabs();

  const HEADINGS = {
    cards: "On the cards now",
    running: "Running now",
    look: "Needs a look",
    server: "This server",
  };
  const MOST_RUNS = 4;
  const MOST_CONCERNS = 3;

  // name: the card's model, as in its tile; "" when it is not known. lost: the cards that
  // were seen before and are not in the reading, each { gpu, note } without a figure and
  // with what its tile says of that.
  function cardRows(summary, { missedPolls, lost }) {
    const read = summary?.gpus ?? [];
    const tiles = data.tiles({ gpus: [...read, ...lost.map(({ gpu }) => gpu)] });
    if (tiles.length === 0) return null;
    return tiles.map(({ index, name, busy, memory, power, temperature }) => {
      const missing = lost.find(({ gpu }) => gpu.index === index);
      const unheld = data.unheldState(summary, index, { missedPolls });
      return {
        index,
        name,
        busy: busy.text,
        memory: memory.text,
        power: power.text,
        temp: temperature.text,
        holder: missing
          ? data.holderLine(summary?.holders, index, { missing: true, unheld })
          : cardLine(summary, read.find((gpu) => gpu.index === index), { missedPolls }),
        ...(missing && { note: missing.note }),
      };
    });
  }

  // The runs that go on, those that began last first, by the answer's own time; last:
  // the one that ended last, said only when none goes on. While nobody reads who holds
  // the cards it is not known whether any does; the summary may know that before the
  // answer does. id: the run's key in the band.
  function runningNow(summary, answer, { missedPolls, rangeS }) {
    if (!answer || !knowsHolders(summary, { missedPolls })) return { known: false };
    const range = { fromS: answer.fromS, toS: answer.toS, rangeS };
    if (data.unreadStretches(answer, range).some(({ toS }) => toS === range.toS)) return { known: false };
    const going = answer.runs
      .map((run) => ({ run, times: data.runTimes(run, answer, range) }))
      .filter(({ times }) => times.state === "running")
      .sort((a, b) => b.run.firstSeenS - a.run.firstSeenS || (a.run.id < b.run.id ? -1 : 1));
    const rows = going.slice(0, MOST_RUNS).map(({ run, times }) => ({
      id: data.runKey(run),
      who: data.withLabel(run, data.holderName(run)),
      model: run.model || data.NOT_REPORTED,
      cards: run.cards.map(data.namedCard),
      since: times.began,
      lasted: times.length,
    }));
    // A record may give no end.
    const last = rows.length > 0 ? null : data.runRows(answer, { rangeS }).find(({ ended }) => ended !== data.NOT_REPORTED);
    return {
      known: true,
      rows,
      more: going.length - rows.length,
      last: last ? { id: last.key, text: `Last run ended ${last.ended}` } : null,
    };
  }

  // Did the page get no answer for a while? Only that is asked of a summary without cards.
  const unanswered = (missedPolls) => data.stateLine({ enabled: true, provider: "none" }, { missedPolls }).kind !== "none";

  // The clauses of a pause by the pause file, or null without one. Without an answer for a
  // while nobody knows whether it still holds.
  const heldNow = (summary, { missedPolls }) => (unanswered(missedPolls) ? null : data.heldWords(summary));

  // known: false when nobody says what needs a look, which is not nothing; why: the reason,
  // where the pause file is one.
  function lookNow(line, held) {
    const items = (line?.items ?? []).map(({ id, text, panel = null }) => ({ id, text, panel }));
    return {
      known: line !== null,
      items: items.slice(0, MOST_CONCERNS),
      more: Math.max(0, items.length - MOST_CONCERNS),
      ...(line === null && held !== null && { why: `Not read ${held.during}` }),
    };
  }

  // One sentence. What needs a look on the Server tab comes first: a full disk is told
  // also where the server's health is not read. Healthy is said only when both are known.
  // While the pause file holds nothing of the server is read, and what was open is told as past,
  // also after it until all of that was read again.
  // Without the field the server does not tell its health at all; null is one that is
  // switched off or could not be read, and the page cannot tell which.
  function serverNow(summary, line, held, { missedPolls }) {
    // The line has one item for each concern, in the same order.
    const own = (line?.items ?? []).flatMap(({ panel }, place) => (tabOf(panel) === "server" ? [summary.watch.concerns[place]] : []));
    const count = own.length;
    const when = data.neededWhen(summary, own);
    if (count > 0 && when !== null) {
      return { state: "look", text: `${count === 1 ? "1 thing" : `${count} things`} on the server needed a look ${when}` };
    }
    if (count > 0) {
      return { state: "look", text: count === 1 ? "1 thing on the server needs a look" : `${count} things on the server need a look` };
    }
    if (held !== null) return { state: "unread", text: `The server is not read ${held.during}` };
    if (summary && summary.health === undefined) return { state: "unread", text: "The server's health is not read here" };
    if (summary && summary.health === null && !unanswered(missedPolls)) return { state: "unread", text: "The server's health is not known" };
    if (!line) return { state: "unread", text: "The server's health is not known now" };
    return { state: "fine", text: "The server reads healthy" };
  }

  // runs: the newest answer for the runs, or null when there is none or the view no
  // longer trusts what it says of the present; rangeS: the range it was asked for. No
  // part needs the page's own clock: all times are the server's. lost: see cardRows.
  function overview(summary, runs, { missedPolls = 0, rangeS, lost = [] } = {}) {
    const line = data.watchLine(summary, { missedPolls });
    const held = heldNow(summary, { missedPolls });
    return {
      cards: cardRows(summary, { missedPolls, lost }),
      running: runningNow(summary, runs, { missedPolls, rangeS }),
      look: lookNow(line, held),
      server: serverNow(summary, line, held, { missedPolls }),
    };
  }

  const HostMonitorOverview = { HEADINGS, overview };

  if (typeof window !== "undefined") {
    window.HostMonitorOverview = HostMonitorOverview;
  }

  if (typeof module !== "undefined" && module.exports) {
    module.exports = HostMonitorOverview;
  }
})();
