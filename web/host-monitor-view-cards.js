// The tiles of the Monitor's tab Cards, one per card, each with a button to the card's
// detail beside it, and the marks that tie a card to the rows of its holders.
// A part of web/host-monitor-view.js, which joins it with the others.

// Wrapped so its helpers never leak into (or clash with) the other classic
// <script> globals; the public surface is the exported function below.
(function () {
  function cardsPart(view, kit) {
    const { now, data, NO_FIGURES, element, button, onPoint, write } = kit;

    function buildTile(index) {
      const el = button("tile", "", () => view.setMode(view.mode === index ? "cards" : index));
      onPoint(el, (on) => view.setHighlight(on ? index : null));
      // A tile is a button itself, so this one stands beside it.
      const more = button("tile-details", "Details", () => view.openDetail({ kind: "card", index }, more));
      more.dataset.opens = `tile ${index}`;
      view.leadTo(more, { kind: "card", index });
      more.setAttribute("aria-label", `Details of GPU ${index}`);
      const place = element("div", "tile-place");
      place.append(el, more);
      // place: the two of them, as they stand in the row of tiles.
      const tile = { el, place };
      const { mark, token } = data.cardStyle(index);
      const head = element("span", "tile-head");
      const sign = element("span", "mark", mark);
      sign.style.color = `var(${token})`;
      tile.busy = element("span", "tile-busy");
      head.append(sign, element("span", "tile-label", `GPU ${index}`), tile.busy);
      const bar = (name) => {
        const track = element("span", name);
        const fill = element("span", "fill");
        track.append(fill);
        return { track, fill };
      };
      const busyBar = bar("busy-bar");
      busyBar.fill.style.background = `var(${token})`;
      const memoryBar = bar("memory-bar");
      const row = (label, name = "tile-value") => {
        const line = element("span", "tile-row");
        const value = element("span", name);
        line.append(element("span", "tile-name", label), value);
        return { line, value };
      };
      const memory = row("Memory");
      const temperature = row("Temp");
      const power = row("Power");
      const held = row("Held by", "tile-holder");
      held.line.classList.toggle("host-monitor-tile-held", true);
      const degrees = element("span", "tile-figure");
      tile.slows = element("span", "tile-limit");
      temperature.value.append(degrees, tile.slows);
      tile.note = element("span", "tile-note");
      el.append(head, busyBar.track, memory.line, memoryBar.track, temperature.line, power.line, held.line, tile.note);
      Object.assign(tile, {
        busyFill: busyBar.fill,
        memoryFill: memoryBar.fill,
        memory: memory.value,
        temperature: degrees,
        power: power.value,
        held: held.line,
        holder: held.value,
      });
      return tile;
    }

    // What a tile says besides its figures: why they may not be the present
    // ones. With nothing to say the line names the card's model.
    function tileNote(tile, reported, line) {
      const { atMs } = view.seen.get(tile.index);
      const time = atMs === null ? "" : data.clockText(atMs);
      const parts = line.demo ? ["Example data"] : [];
      if (!reported) parts.push(time ? `Missing since ${time}` : "Missing");
      else if ((!tile.live || line.kind === "stale") && time) parts.push(`Last reading ${time}`);
      return parts.join(" · ");
    }

    function drawTiles() {
      const line = data.stateLine(view.summary, { missedPolls: view.missed, nowMs: now() });
      const reported = new Map((view.summary?.gpus || []).map((gpu) => [gpu.index, gpu]));
      const gpus = view.cards().map((index) => reported.get(index) ?? { ...view.seen.get(index).gpu, ...NO_FIGURES });
      if (gpus.length !== view.ui.tiles.size) {
        for (const { index } of gpus) if (!view.ui.tiles.has(index)) view.ui.tiles.set(index, buildTile(index));
        view.ui.tileRow.replaceChildren(...gpus.map(({ index }) => view.ui.tiles.get(index).place));
        view.ui.tileRow.dataset.count = String(gpus.length);
      } else if (gpus.length === 0) {
        write(view.ui.tileRow, view.summary ? "No card has reported yet" : line.text);
      }
      for (const tile of data.tiles({ gpus })) {
        const shown = view.ui.tiles.get(tile.index);
        const note = tileNote(tile, reported.has(tile.index), line);
        const holder = data.holderLine(view.summary?.holders, tile.index, {
          missing: !reported.has(tile.index),
          memoryUsedBytes: reported.get(tile.index)?.memoryUsedBytes,
          utilPercent: reported.get(tile.index)?.utilPercent,
          powerW: reported.get(tile.index)?.powerW,
          unheld: data.unheldState(view.summary, tile.index, { missedPolls: view.missed }),
        });
        write(shown.busy, tile.busy.text);
        write(shown.memory, tile.memory.text);
        write(shown.temperature, tile.temperature.text);
        write(shown.slows, tile.temperature.limit);
        write(shown.power, tile.power.text);
        shown.held.hidden = holder === null;
        write(shown.holder, holder?.text ?? "");
        shown.holder.title = holder?.title ?? "";
        write(shown.note, note || tile.name);
        shown.busyFill.style.width = `${tile.busy.share ?? 0}%`;
        shown.memoryFill.style.width = `${tile.memory.share ?? 0}%`;
        shown.el.dataset.live = String(tile.live);
        shown.el.title = tile.name;
        shown.el.setAttribute("aria-pressed", String(view.mode === tile.index));
        const slows = tile.temperature.limit ? ` (${tile.temperature.limit})` : "";
        shown.el.setAttribute(
          "aria-label",
          `${tile.label}: busy ${tile.busy.text}, memory ${tile.memory.text}, ` +
            `temperature ${tile.temperature.text}${slows}, power ${tile.power.text}${holder ? `, ${holder.spoken}` : ""}.${note ? ` ${note}.` : ""}`,
        );
      }
    }

    // A card that is pointed at marks its holders' rows, and a row the tiles
    // of its cards.
    function drawMarks() {
      const pointed = view.ui.rows.get(view.pointedHolder)?.indexes ?? [];
      for (const [index, { el }] of view.ui.tiles) el.dataset.lit = String(pointed.includes(index));
      for (const { el, indexes } of view.ui.rows.values()) el.dataset.lit = String(indexes.includes(view.highlighted));
    }

    return { tileNote, drawTiles, drawMarks };
  }

  if (typeof window !== "undefined") {
    window.HostMonitorViewParts = { ...window.HostMonitorViewParts, cards: cardsPart };
  }

  if (typeof module !== "undefined" && module.exports) {
    module.exports = cardsPart;
  }
})();
