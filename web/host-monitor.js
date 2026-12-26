// The GPU group beside the CPU / RAM / Disk chips: asks the server for the
// newest reading and draws it. The wording and the levels live in
// web/host-monitor-format.js. The server reads the cards on its own schedule;
// a request from here never causes a query of them.

// Wrapped so its helpers never leak into (or clash with) the other classic
// <script> globals; the public surface is the exported object below.
(function () {
  const POLL_MS = 10000;
  // Missed polls in a row before the figures on screen are called stale.
  const STALE_AFTER_MISSES = 3;
  const OPEN_EVENT = "deckterm:host-monitor-open";
  // The states of the quiet switch while it is not off. Somebody may measure by
  // them, so their word always has room: it takes the place of the busy share.
  const SWITCH_STATES = ["paused", "pausing", "failed"];

  function resolveFormat() {
    if (typeof window !== "undefined" && window.HostMonitorFormat) {
      return window.HostMonitorFormat;
    }
    return typeof require !== "undefined" ? require("./host-monitor-format") : null;
  }

  // Asks every 10 s while the page is visible, one request at a time.
  //   onUpdate(summary, missedPolls): after every request, with the last good
  //     answer (null before the first) and how many failed since then;
  //   onEnd(answer): there is nothing to show this person: the monitor is off,
  //     the host has no card source (it cannot get one while the server runs) and
  //     does not say what needs a look, the person may not read it (HTTP 403) or is signed out (HTTP 401); the
  //     last two give no answer (null). Nothing is asked again until the page
  //     is loaded anew.
  function createSummaryPoll({
    fetchSummary,
    onUpdate,
    onEnd,
    setTimer = (fn, ms) => setTimeout(fn, ms),
    clearTimer = (id) => clearTimeout(id),
    isHidden = () => false,
  }) {
    let running = false;
    let ended = false;
    let timer = null;
    // The request on its way; an answer to any other one is dropped.
    let pending = null;
    let summary = null;
    let missed = 0;

    function stop() {
      running = false;
      pending = null;
      if (timer !== null) clearTimer(timer);
      timer = null;
    }

    async function ask() {
      const request = {};
      pending = request;
      let answer = null;
      let refused = false;
      try {
        const res = await fetchSummary();
        refused = res.status === 401 || res.status === 403;
        if (res.ok) answer = await res.json();
      } catch {
        // No answer, or not one the page can read: a missed poll.
      }
      if (pending !== request) return;
      pending = null;
      const nothingToShow = answer?.provider === "none" && answer.watch === undefined;
      if (refused || answer?.enabled === false || nothingToShow) {
        ended = true;
        stop();
        onEnd?.(answer);
        return;
      }
      if (answer?.enabled === true) {
        summary = answer;
        missed = 0;
      } else {
        missed += 1;
      }
      onUpdate?.(summary, missed);
    }

    function refresh() {
      if (!running || pending || isHidden()) return;
      void ask();
    }

    function tick() {
      timer = setTimer(tick, POLL_MS);
      refresh();
    }

    function start() {
      if (running || ended) return;
      running = true;
      tick();
    }

    return { start, stop, refresh };
  }

  // Draws into root, an empty container the page keeps hidden. onChange runs
  // when the group may have another width than before (shown, hidden, another
  // mark, longer text), so the toolbar can share out its room again.
  // onAvailable(available) runs when it turns out that this person has the
  // Monitor or has it no more: the server answered them, also from a host
  // without cards, whose own figures it still has. A missed poll changes
  // nothing. isAvailable() says the same when asked; false until an answer.
  // onVolumes(given) runs in the same way when the server begins or ceases to say
  // how full its filesystems are. A pause by the host changes nothing of that.
  // chip: the load chip that says that something needs a look on a host without
  // cards, where there is no group to say it.
  function createHostMonitorStrip({ root, chip = null, onChange, onAvailable, onVolumes, ...pollOptions }) {
    const doc = root.ownerDocument;
    const format = resolveFormat();
    const buttons = new Map();
    let stateMark = null;
    let demoMark = null;
    let layout = "";
    let available = false;
    let volumesGiven = false;
    // The sign of what needs a look, by the element it is on.
    const signs = new Map();

    // On the corner of its place and out of the flow, so no width changes.
    function buildSign(place) {
      const sign = element("span", "host-look-sign");
      sign.setAttribute("role", "img");
      sign.id = `host-look-sign-${place === chip ? "chip" : "group"}`;
      sign.addEventListener("mousedown", (event) => event.preventDefault());
      sign.addEventListener("click", (event) => {
        // The chip would lead to its own chart; what needs a look is on top.
        event.stopPropagation();
        doc.dispatchEvent(new CustomEvent(OPEN_EVENT, { detail: {} }));
      });
      place.append(sign);
      signs.set(place, sign);
      return sign;
    }

    // count: how many things, null when that is not known; summary: for whether they are of now.
    function showLook(count, place, summary = null) {
      for (const [other, sign] of signs) sign.hidden = !count || other !== place;
      // The chip is a button with a name of its own: what is on it is not read out.
      if (count && place && place === chip) chip.setAttribute("aria-describedby", "host-look-sign-chip");
      else chip?.removeAttribute("aria-describedby");
      if (!count || !place) return;
      const sign = signs.get(place) ?? buildSign(place);
      sign.title = format.lookText(count, summary);
      sign.setAttribute("aria-label", sign.title);
    }

    function takeVolumes(summary) {
      const given = (summary?.volumes?.list?.length ?? 0) > 0;
      if (given === volumesGiven) return;
      volumesGiven = given;
      onVolumes?.(given);
    }

    function setAvailable(next) {
      if (next === available) return;
      available = next;
      onAvailable?.(available);
    }

    function element(tag, className) {
      const el = doc.createElement(tag);
      el.className = className;
      return el;
    }

    function createFigure(figure) {
      const button = element("button", "host-gpu-figure");
      button.type = "button";
      button.dataset.action = "monitor";
      button.dataset.series = figure.series;
      const label = element("span", "host-gpu-label");
      label.textContent = figure.label;
      const value = element("span", "host-gpu-value");
      let bars = null;
      if (figure.bars) {
        bars = element("span", "host-gpu-bars");
        bars.setAttribute("aria-hidden", "true");
        button.append(label, bars, value);
      } else {
        button.append(label, value);
      }
      // A press must not take the keyboard from the terminal.
      button.addEventListener("mousedown", (event) => event.preventDefault());
      button.addEventListener("click", () => {
        doc.dispatchEvent(new CustomEvent(OPEN_EVENT, { detail: { series: figure.series } }));
      });
      const entry = { button, value, bars };
      buttons.set(figure.id, entry);
      return entry;
    }

    // read: false before the first reading, when every track is just empty.
    function drawBars(container, shares, read) {
      if (container.children.length !== shares.length) {
        container.replaceChildren(
          ...shares.map(() => {
            const track = element("span", "host-gpu-bar");
            track.append(element("span", "host-gpu-fill"));
            return track;
          }),
        );
      }
      shares.forEach((share, index) => {
        const track = container.children[index];
        track.classList.toggle("unknown", read && share === null);
        track.children[0].style.height = `${share ?? 0}%`;
      });
    }

    function build(view) {
      root.append(...view.figures.map((figure) => createFigure(figure).button));
      stateMark = element("span", "host-gpu-mark");
      stateMark.dataset.mark = "state";
      demoMark = element("span", "host-gpu-mark host-gpu-demo");
      demoMark.dataset.mark = "demo";
      demoMark.textContent = "demo";
      root.append(stateMark, demoMark);
    }

    function draw(view) {
      if (buttons.size === 0) build(view);
      const switched = SWITCH_STATES.includes(view.state);
      // A level speaks of now, and in a pause that is in force the figures are the last ones read.
      const isPaused = view.state === "paused";
      for (const figure of view.figures) {
        const { button, value, bars } = buttons.get(figure.id);
        const word = switched && Boolean(bars);
        value.textContent = word ? view.mark : figure.value;
        value.style.minWidth = word ? "" : `${figure.chars}ch`;
        value.classList.toggle("host-gpu-word", word);
        const tooltip = format.figureTooltip(view, figure);
        button.title = tooltip;
        button.setAttribute("aria-label", tooltip);
        button.classList.toggle("warning", !isPaused && figure.level === "warning");
        button.classList.toggle("danger", !isPaused && figure.level === "danger");
        if (bars) {
          drawBars(bars, figure.bars, view.read);
          // Beside a word the toolbar may leave the bars out.
          if (word) bars.dataset.mark = "bars";
          else delete bars.dataset.mark;
        }
      }
      root.dataset.state = view.state;
      stateMark.hidden = !view.mark || switched;
      stateMark.textContent = view.mark || "";
      demoMark.hidden = !view.synthetic;
      // The toolbar may have no room for a mark: the group itself says it too.
      root.setAttribute(
        "aria-label",
        ["GPU cards", view.mark, view.synthetic && "example data"].filter(Boolean).join(", "),
      );
      root.title = view.synthetic ? format.EXAMPLE_NOTE : "";
    }

    function show(view) {
      if (view) draw(view);
      root.hidden = !view;
      const nextLayout = view
        ? [
            view.state,
            view.synthetic,
            ...view.figures.map((figure) => `${Math.max(figure.chars, figure.value.length)}/${figure.bars?.length ?? 0}`),
          ].join(" ")
        : "";
      if (nextLayout === layout) return;
      layout = nextLayout;
      onChange?.();
    }

    const poll = createSummaryPoll({
      ...pollOptions,
      onUpdate: (summary, missed) => {
        if (summary) setAvailable(true);
        // While the host pauses no filesystem is listed, and their history is still there.
        if (!format?.hostPauses(summary)) takeVolumes(summary);
        const missedPolls = missed >= STALE_AFTER_MISSES ? missed : 0;
        show(format?.describeHostSummary(summary, { missedPolls }) || null);
        showLook(format?.lookCount(summary, { missedPolls }), root.hidden ? chip : root, summary);
      },
      onEnd: (answer) => {
        setAvailable(answer?.enabled === true);
        takeVolumes(answer);
        show(null);
        showLook(null, null);
      },
    });
    return { ...poll, isAvailable: () => available };
  }

  // Load chips that lead to their own history, like the GPU figures, while the
  // Monitor is available. Only attributes and listeners come and go, so a chip
  // keeps its look and width and is the plain chip again without them.
  // chips: [{ el, series }].
  function createChipLinks(chips) {
    const present = chips.filter(({ el }) => el);
    let linked = false;

    const links = present.map(({ el, series }) => {
      const open = () =>
        el.ownerDocument.dispatchEvent(new CustomEvent(OPEN_EVENT, { detail: { series } }));
      return {
        el,
        listeners: {
          click: open,
          // A press must not take the keyboard from the terminal.
          mousedown: (event) => event.preventDefault(),
          keydown: (event) => {
            if (event.key !== "Enter" && event.key !== " ") return;
            event.preventDefault();
            if (!event.repeat) open();
          },
        },
      };
    });

    function setLinked(next) {
      if (next === linked) return;
      linked = next;
      for (const { el, listeners } of links) {
        if (linked) {
          el.setAttribute("role", "button");
          el.setAttribute("tabindex", "0");
        } else {
          el.removeAttribute("role");
          el.removeAttribute("tabindex");
        }
        for (const [type, listener] of Object.entries(listeners)) {
          if (linked) el.addEventListener(type, listener);
          else el.removeEventListener(type, listener);
        }
      }
    }

    return { setLinked };
  }

  const HostMonitor = {
    createHostMonitorStrip,
    createChipLinks,
    createSummaryPoll,
  };

  if (typeof window !== "undefined") {
    window.HostMonitor = HostMonitor;
  }

  if (typeof module !== "undefined" && module.exports) {
    module.exports = HostMonitor;
  }
})();
