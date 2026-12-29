// The Monitor's first tab, Overview (design:
// docs/plans/2026-12-29-host-monitor-one-screen-design.md), as data: what runs on which
// cards, what needs a look and how the server is. Pure; web/host-monitor-view.js draws it,
// with the lanes and the charts that stand between them. Every text is one that another
// tab shows too, by the rules of web/host-monitor-data.js.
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
    now: "Running now",
    lanes: "What ran on the cards",
    look: "Needs a look",
    server: "This server",
  };
  const MOST_CONCERNS = 3;

  // ------------------------------------------------------------ running now

  const holdersIn = (summary) => (Array.isArray(summary?.holders?.list) ? summary.holders.list : []);
  const isOn = ({ cards }, index) => (Array.isArray(cards) ? cards : []).some((card) => card.index === index);

  // What is said of who holds a card, or null where the server does not tell it. An old list
  // still names a holder, but that it has nobody does not make the card free now.
  function lineOf(summary, index, gpu, { missedPolls, unheld, held }) {
    const tells = summary?.holders !== undefined;
    if (tells && !held && unheld === null && !knowsHolders(summary, { missedPolls })) return data.holderLine(null, index);
    if (gpu) return cardLine(summary, gpu, { missedPolls });
    return data.holderLine(summary?.holders, index, { missing: true, unheld });
  }

  // The cards from left to right, in the order of their numbers: those of the reading, those
  // that were seen before (lost, each { gpu, note } without a figure and since when it is
  // missing), and those that only the list of holders has. notes: a Map from a card of the
  // reading to when it was read last, where its figures are not of now. name: the card's own
  // model. slows: the temperature at which it slows down, or "". words: what is to be said of
  // who holds it, where no head above it says it. token: the colour of the model on it, or null.
  function cardsNow(summary, { missedPolls, lost, notes, looks }) {
    const read = summary?.gpus ?? [];
    const list = holdersIn(summary);
    const seen = [...read, ...lost.map(({ gpu }) => gpu)];
    const held = [...new Set(list.flatMap(({ cards }) => (cards ?? []).map(({ index }) => index)))];
    const unread = held.filter((index) => !seen.some((gpu) => gpu.index === index)).map((index) => ({ index }));
    return data.tiles({ gpus: [...seen, ...unread] }).map(({ index, label, name, busy, memory, power, temperature }) => {
      const gpu = read.find((each) => each.index === index);
      const unheld = data.unheldState(summary, index, { missedPolls });
      const [first] = list.filter((holder) => isOn(holder, index));
      const line = lineOf(summary, index, gpu, { missedPolls, unheld, held: first !== undefined });
      const says = line !== null && line.text !== data.NOT_REPORTED && (!first || unheld !== null);
      const note = lost.find((each) => each.gpu.index === index)?.note ?? notes.get(index) ?? "";
      const slows = temperature.limit;
      return {
        index,
        label,
        name,
        busy,
        memory,
        power: power.text,
        temp: temperature.text,
        slows,
        token: first ? looks.get(data.holderText(first)).style.token : null,
        words: says ? line.text : "",
        title: says ? line.title : "",
        note,
        spoken:
          `${label}${name && `, ${name}`}: busy ${busy.text}, memory ${memory.text}, power ${power.text}, temperature ${temperature.text}${slows && ` (${slows})`}` +
          `${line ? `, ${line.spoken}` : ""}.${note && ` ${note}.`}`,
      };
    });
  }

  // Columns that lie side by side, as { from, count }.
  function stretchesOf(columns) {
    const stretches = [];
    for (const column of columns) {
      const last = stretches.at(-1);
      if (last && last.from + last.count === column) last.count += 1;
      else stretches.push({ from: column, count: 1 });
    }
    return stretches;
  }

  // What stands over the cards of one holder. holder: its id. run: the key of its run that
  // goes on, or null while none is known. name: the model, short; title: in full. figures: the
  // engine's own, or null where it is not read.
  function headOf(holder, summary, answer, { rangeS, told, looks }) {
    const run = told(holder.id) ? answer?.runs.find(({ id, endedAtS }) => id === holder.id && data.known(endedAtS) === null) : undefined;
    const range = { fromS: answer?.fromS, toS: answer?.toS, rangeS };
    const { since, lasted } = data.heldTimes(holder, { run: run ?? null, answer, range, atMs: summary.holders.atMs });
    const { name, beside } = data.holderParts(holder);
    const full = data.holderText(holder);
    const label = run?.record?.label ?? "";
    const { style, sample } = looks.get(full);
    return {
      holder: holder.id,
      run: run ? data.runKey(run) : null,
      name,
      beside: [label, beside].filter(Boolean).join(" · "),
      title: full,
      token: style.token,
      sample,
      figures: data.engineParts(summary.engines, holder.id),
      since: since && `since ${since}`,
      lasted: lasted && `for ${lasted}`,
      spokenName: run ? data.withLabel(run, full) : full,
    };
  }

  // The heads over the cards: one for each holder and each group of its cards that lie side
  // by side. from, count: the columns below it; row: two that share a card lie one below
  // the other.
  function headsNow(summary, answer, cards, options) {
    const rows = [];
    const rowFor = (columns) => {
      const free = rows.findIndex((taken) => !columns.some((column) => taken.has(column)));
      const row = free === -1 ? rows.push(new Set()) - 1 : free;
      for (const column of columns) rows[row].add(column);
      return row;
    };
    return holdersIn(summary)
      .map((holder) => ({ holder, columns: [...cards.keys()].filter((column) => isOn(holder, cards[column].index)) }))
      .filter(({ columns }) => columns.length > 0)
      .sort((a, b) => a.columns[0] - b.columns[0] || (a.holder.id < b.holder.id ? -1 : 1))
      .flatMap(({ holder, columns }) => {
        const { spokenName, ...head } = headOf(holder, summary, answer, options);
        const all = data.shortCards(columns.map((column) => cards[column].index));
        const { tokens = "", queue = "", firstToken = "", note = "" } = head.figures ?? {};
        const spoken = [spokenName, `on ${all}`, tokens, queue, firstToken, note.replace(/\.$/, ""), head.since, head.lasted].filter(Boolean).join(", ");
        return stretchesOf(columns).map(({ from, count }) => ({
          key: `${holder.id} ${cards[from].index}`,
          ...head,
          from,
          count,
          row: rowFor(Array.from({ length: count }, (_, place) => from + place)),
          cards: all,
          spoken,
        }));
      });
  }

  // The cards with the heads over them, in parts from left to right that share no head: so
  // they are read, and stand in a narrow window, a head before its own cards. apart: a card
  // without a head that follows a part with one.
  function partsNow(heads, cards) {
    const parts = [];
    for (let from = 0; from < cards.length; ) {
      let end = from + 1;
      const inside = () => heads.filter((head) => head.from >= from && head.from < end);
      for (let before = 0; before !== end; ) {
        before = end;
        end = Math.max(end, ...inside().map((head) => head.from + head.count));
      }
      const own = inside().sort((a, b) => a.from - b.from || a.row - b.row);
      const apart = own.length === 0 && (parts.at(-1)?.heads.length ?? 0) > 0;
      parts.push({ heads: own, cards: cards.slice(from, end).map((card, place) => ({ ...card, column: from + place, apart: apart && place === 0 })) });
      from = end;
    }
    return parts;
  }

  // The run that ended last, told only when none goes on: { id, text }, id being its key in
  // the band, or null. A record may give no end.
  function lastRun(answer, { rangeS }) {
    if (!answer || answer.runs.some(({ endedAtS }) => data.known(endedAtS) === null)) return null;
    const last = data.runRows(answer, { rangeS }).find(({ ended }) => ended !== data.NOT_REPORTED);
    return last ? { id: last.key, text: `Last run ended ${last.ended}` } : null;
  }

  // What runs on which cards; null: there is no card to tell of. text: what is to be said
  // above the cards: that nobody knows who holds them, also when an old list still names
  // somebody, or that no run goes on. A server that does not tell of holders gets no word.
  function runningNow(summary, answer, { missedPolls, rangeS, lost, notes, told, looks }) {
    const cards = cardsNow(summary, { missedPolls, lost, notes, looks });
    if (cards.length === 0) return null;
    const heads = headsNow(summary, answer, cards, { rangeS, told, looks });
    const all = { columns: cards.length, rows: Math.max(0, ...heads.map(({ row }) => row + 1)), parts: partsNow(heads, cards), text: "", last: null };
    if (summary.holders === undefined) return all;
    if (!knowsHolders(summary, { missedPolls })) return { ...all, text: "Who holds the cards is not known now" };
    return heads.length > 0 ? all : { ...all, text: "No run is going on", last: lastRun(answer, { rangeS }) };
  }

  // ---------------------------------------------- what needs a look, the server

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
  // also where the server's health is not read. An engine has its place there too, with the
  // processes on the cards, and is no thing of the server itself. Healthy is said only when
  // both are known.
  // While the pause file holds nothing of the server is read, and what was open is told as past,
  // also after it until all of that was read again.
  // Without the field the server does not tell its health at all; null is one that is
  // switched off or could not be read, and the page cannot tell which.
  function serverNow(summary, line, held, { missedPolls }) {
    // The line has one item for each concern, in the same order.
    const isOfServer = (panel) => tabOf(panel) === "server" && panel !== data.HOLDERS_PLACE;
    const own = (line?.items ?? []).flatMap(({ panel }, place) => (isOfServer(panel) ? [summary.watch.concerns[place]] : []));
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
  // longer trusts what it says of the present; rangeS: the range it was asked for; told(id):
  // whether that answer can know this holder. No part needs the page's own clock: all times
  // are the server's. lost, notes: see cardsNow. looks: as the charts have them (modelLooks).
  function overview(summary, runs, { missedPolls = 0, rangeS, lost = [], notes = new Map(), told = () => true, looks = data.modelLooks(runs, summary) } = {}) {
    const line = data.watchLine(summary, { missedPolls });
    const held = heldNow(summary, { missedPolls });
    return {
      running: runningNow(summary, runs, { missedPolls, rangeS, lost, notes, told, looks }),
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
