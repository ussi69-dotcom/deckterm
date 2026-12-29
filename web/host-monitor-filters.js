// What the Monitor can be narrowed to, as data (design:
// docs/plans/2026-12-29-host-monitor-one-screen-design.md, "The filters"): which values a filter
// can have, how a stretch of time is chosen, and the words of the chips, of the menu and of a part
// with nothing left. What passes a filter is said by web/host-monitor-data.js, whose filter
// { model, card, time } is taken here too; web/host-monitor-view-filters.js draws it. Pure.
//
// The name of a model comes from a command line, or from an address that somebody wrote: it is
// text everywhere.

// Wrapped so its helpers never leak into (or clash with) the other classic
// <script> globals; the public surface is the exported object below.
(function () {
  function resolveData() {
    if (typeof window !== "undefined" && window.HostMonitorData) return window.HostMonitorData;
    return typeof require !== "undefined" ? require("./host-monitor-data") : null;
  }

  const data = resolveData();
  const { known } = data;

  const NOTHING_TEXT = "Nothing matches the filter";
  // In the list of ended runs: one that goes on may match and stand on the lanes above it.
  const NONE_ENDED_TEXT = "No ended run matches the filter";
  const CLEAR_TEXT = "Clear all";
  const MINUTE_S = 60;
  // As the server takes a span of its history.
  const LONGEST_S = 30 * 86_400;
  // The server gives a model at most 96 characters; its engine and some room beside it.
  const LONGEST_MODEL = 200;

  // ------------------------------------------------------- what can be chosen

  // The full name of a model as an address may have it, or null. Without a control character, and
  // without half of a pair of characters, which no address can be written with.
  function modelIn(value) {
    if (typeof value !== "string" || value.trim() === "" || value.length > LONGEST_MODEL) return null;
    return /[\u0000-\u001f\u007f]|[\ud800-\udfff]/u.test(value) ? null : value;
  }

  // A stretch of time in whole seconds, from a minute to 30 days, or null.
  function timeIn(value) {
    const [fromS, toS] = [value?.fromS, value?.toS];
    const fits = Number.isSafeInteger(fromS) && Number.isSafeInteger(toS) && fromS >= 0 && toS - fromS >= MINUTE_S && toS - fromS <= LONGEST_S;
    return fits ? { fromS, toS } : null;
  }

  // The same as an address has it: "1800000000-1800002100".
  function timeNamed(text) {
    const found = /^(\d{1,11})-(\d{1,11})$/.exec(text ?? "");
    return found ? timeIn({ fromS: Number(found[1]), toS: Number(found[2]) }) : null;
  }
  const timeName = ({ fromS, toS }) => `${fromS}-${toS}`;

  const sameTime = (one, other) => one?.fromS === other?.fromS && one?.toS === other?.toS;

  // The whole minutes around two moments, in any order, as the server's history has one step for
  // each: at least one, at most 30 days, and none that is not over by nowS, the server's time of
  // now. So a chosen time does not change any more and is asked for once.
  function timeBetween(oneS, otherS, nowS) {
    const lastS = Math.floor(nowS / MINUTE_S) * MINUTE_S;
    const toS = Math.min(lastS, Math.ceil(Math.max(oneS, otherS) / MINUTE_S) * MINUTE_S);
    const fromS = Math.floor(Math.min(oneS, otherS) / MINUTE_S) * MINUTE_S;
    if (fromS > toS - MINUTE_S) {
      const endS = Math.min(lastS, fromS + MINUTE_S);
      return timeIn({ fromS: endS - MINUTE_S, toS: endS });
    }
    return timeIn({ fromS: Math.max(fromS, toS - LONGEST_S), toS });
  }

  // The time in which a run was seen, or by its record alone the time that this gives; null: not
  // known, or no whole minute of it is over. goesOn: until now, so it is another one every minute.
  function timeOfRun(run, nowS) {
    const seenS = known(run.firstSeenS);
    const goesOn = seenS !== null && known(run.endedAtS) === null;
    const fromS = seenS ?? known(run.startedAtS);
    const endedAtS = run.endedUnseen ? known(run.lastSeenS) : known(run.endedAtS);
    const toS = goesOn ? nowS : endedAtS;
    if (fromS === null || toS === null || toS < fromS || fromS >= Math.floor(nowS / MINUTE_S) * MINUTE_S) return null;
    const time = timeBetween(fromS, toS, nowS);
    return time && { time, goesOn };
  }

  // Is this chosen time that of the run (timeOfRun)? One that goes on has it from its beginning
  // to any end; that of one that has just ended can lack its last minute.
  function isTimeOfRun(chosen, own) {
    if (chosen === null || own === null || chosen.fromS !== own.time.fromS) return false;
    return own.goesOn || Math.abs(chosen.toS - own.time.toS) <= MINUTE_S;
  }

  // --------------------------------------------------------------- the words

  // "example-model" of "vLLM · example-org/example-model".
  function shortName(model) {
    const at = model.indexOf(" · ");
    return data.shortModel(at === -1 ? model : model.slice(at + 3));
  }

  // "10:12–10:47", with the day where that is another one than today, and again where the end
  // is on another one than the beginning.
  function timeText({ fromS, toS }, nowMs) {
    const from = data.datedClock(fromS * 1000, { besideMs: nowMs, seconds: false });
    return `${from}–${data.datedClock(toS * 1000, { besideMs: fromS * 1000, seconds: false })}`;
  }

  // One for each filter that holds: { id, text, title, spoken }, spoken being the name of the
  // button that takes it away.
  function chips({ model, card, time }, nowMs) {
    const chip = (id, text, full = text) => ({ id, text, title: full === text ? "" : full, spoken: `Remove the filter ${full}` });
    return [
      ...(model === null ? [] : [chip("model", `Model: ${shortName(model)}`, `Model: ${model}`)]),
      ...(card === null ? [] : [chip("card", `GPU ${card}`)]),
      ...(time === null ? [] : [chip("time", timeText(time, nowMs))]),
    ];
  }

  // The models of the shown range and of now for the menu, in the order of their looks
  // (data.modelLooks): { model, label, token, sample }. The label is the short name, or the full
  // one where two would read the same. A program without a model is none.
  function modelsOf(answer, summary, looks) {
    const named = new Set([...(answer?.runs ?? []), ...(summary?.holders?.list ?? [])].map(data.modelNameOf).filter((name) => name !== null));
    const models = [...looks].filter(([model]) => named.has(model));
    return models.map(([model, { style, sample }]) => {
      const alone = models.filter(([other]) => shortName(other) === shortName(model)).length === 1;
      return { model, label: alone ? shortName(model) : model, token: style.token, sample };
    });
  }

  // What a filter does not narrow says so meanwhile, by the place where it stands; "" where there
  // is nothing to say. rangeS: the chosen range, which the energy is always of.
  function notes({ model, time }, rangeS) {
    const range = data.RANGES.find(({ seconds }) => seconds === rangeS)?.label;
    const ofModel = (why) => (model === null ? "" : `Not narrowed by the model: ${why}.`);
    const energy = [
      ofModel("a card's energy cannot be told apart by model"),
      time === null ? "" : `This is the energy of the last ${range}, not of the chosen time.`,
    ];
    return {
      cards: ofModel("a card's figures cannot be told apart by model"),
      server: ofModel("these are the figures of the whole server"),
      energy: energy.filter(Boolean).join(" "),
    };
  }

  const HostMonitorFilters = {
    CLEAR_TEXT, NONE_ENDED_TEXT, NOTHING_TEXT, chips, isTimeOfRun, modelIn, modelsOf, notes, sameTime, shortName, timeBetween, timeIn, timeName, timeNamed,
    timeOfRun, timeText,
  };

  if (typeof window !== "undefined") {
    window.HostMonitorFilters = HostMonitorFilters;
  }

  if (typeof module !== "undefined" && module.exports) {
    module.exports = HostMonitorFilters;
  }
})();
