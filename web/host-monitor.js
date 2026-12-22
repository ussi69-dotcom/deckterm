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

  // How the load chips and the GPU group give way while the group is shown
  // (.toolbar[data-chips], drawn by styles.css), roomiest first:
  //   labels: every figure has its label;
  //   units:  CPU, RAM, Disk and GPU keep theirs, the other GPU figures are
  //           told apart by their units;
  //   values: CPU, RAM and Disk lose theirs too;
  //   busy-labels: of the GPU group only the bars and the busy share remain,
  //           which gives CPU, RAM and Disk their labels back;
  //   busy:   the same without those labels.
  const CHIP_STEPS = ["labels", "units", "values", "busy-labels", "busy"];
  // The steps each density tier of the toolbar may use. A tier is chosen by
  // the width of its last step, so the group gives way before the names of
  // the actions do, and the tabs keep their reserve before either.
  const CHIP_STEPS_BY_TIER = {
    normal: ["labels", "units"],
    compact: ["labels", "units"],
    tight: ["units", "values", "busy-labels", "busy"],
    "icon-only": ["busy-labels", "busy"],
  };

  // The roomiest step that fits. widths: the toolbar's elastic width at each
  // step of the chosen tier. A step up from previousStep must clear the width
  // by upgradeMargin, so a pixel of rounding does not make it flicker.
  function pickChipStep({ availableWidth, widths, previousStep = null, upgradeMargin = 4 }) {
    const steps = CHIP_STEPS.filter((step) => Number.isFinite(widths?.[step]));
    const previous = CHIP_STEPS.indexOf(previousStep);
    for (const step of steps) {
      const margin = CHIP_STEPS.indexOf(step) < previous ? upgradeMargin : 0;
      if (availableWidth >= widths[step] + margin) return step;
    }
    return steps.at(-1) || null;
  }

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
  //     the host has no card source (it cannot get one while the server runs),
  //     the person may not read it (HTTP 403) or is signed out (HTTP 401); the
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
      if (refused || answer?.enabled === false || answer?.provider === "none") {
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
  function createHostMonitorStrip({ root, onChange, onAvailable, ...pollOptions }) {
    const doc = root.ownerDocument;
    const format = resolveFormat();
    const buttons = new Map();
    let stateMark = null;
    let demoMark = null;
    let layout = "";
    let available = false;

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
      // The first letter stays where the tightest tier hides the rest.
      demoMark = element("span", "host-gpu-mark host-gpu-demo");
      const letter = element("span", "");
      letter.textContent = "d";
      const rest = element("span", "host-gpu-demo-rest");
      rest.textContent = "emo";
      demoMark.append(letter, rest);
      demoMark.title = format.EXAMPLE_NOTE;
      root.append(stateMark, demoMark);
    }

    function draw(view) {
      if (buttons.size === 0) build(view);
      for (const figure of view.figures) {
        const { button, value, bars } = buttons.get(figure.id);
        value.textContent = figure.value;
        value.style.minWidth = `${figure.chars}ch`;
        const tooltip = format.figureTooltip(view, figure);
        button.title = tooltip;
        button.setAttribute("aria-label", tooltip);
        button.classList.toggle("warning", figure.level === "warning");
        button.classList.toggle("danger", figure.level === "danger");
        if (bars) drawBars(bars, figure.bars, view.read);
      }
      root.dataset.state = view.state;
      stateMark.hidden = !view.mark;
      stateMark.textContent = view.mark || "";
      demoMark.hidden = !view.synthetic;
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
        const missedPolls = missed >= STALE_AFTER_MISSES ? missed : 0;
        show(format?.describeHostSummary(summary, { missedPolls }) || null);
      },
      onEnd: (answer) => {
        setAvailable(answer?.enabled === true);
        show(null);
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
    CHIP_STEPS_BY_TIER,
    pickChipStep,
  };

  if (typeof window !== "undefined") {
    window.HostMonitor = HostMonitor;
  }

  if (typeof module !== "undefined" && module.exports) {
    module.exports = HostMonitor;
  }
})();
