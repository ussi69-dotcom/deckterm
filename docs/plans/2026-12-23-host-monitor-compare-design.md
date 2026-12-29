# Host monitor, slice 12: runs compared: design

Since 29 December 2026 "Runs compared" is "Compare configurations" on the tab Runs, with "Median" and
"Lowest–highest": see [one screen](2026-12-29-host-monitor-one-screen-design.md).

Date: 23 December 2026. Builds on the record of runs
([2026-12-22-host-monitor-runs-design.md](2026-12-22-host-monitor-runs-design.md)), on what a run used
([2026-12-22-host-monitor-run-usage-design.md](2026-12-22-host-monitor-run-usage-design.md)) and on the engines' own figures
([2026-12-22-host-monitor-engines-design.md](2026-12-22-host-monitor-engines-design.md)). Delivery record:
`2026-12-23-host-monitor-compare.md`.

## What this is

Someone who tunes an inference engine starts the same engine with the same model many times: eight runs of one configuration, or
five runs of a reference and five with one flag changed, mixed in time. The Monitor lists these runs one by one. It does not
answer the two questions they were made for:

- **Do the runs of one configuration agree?** How far apart are they, and is one of them apart from the rest?
- **How does one configuration stand against another?**

This part puts the runs of one configuration together and shows both, in the panel "Runs". Nothing new is read, neither from the
cards nor from an engine: it is arithmetic over the record of runs and the history. It says what was measured and how far it
scattered. It never says that a difference is proven.

## The same configuration

Two runs have the same configuration when these are equal: the engine, the model as the record has it, every recorded setting but
the port (which says where an engine listens, not how it works) by name and value, the number of cards the run held, and the run's
label.

**A run's label** is a short text that tells it from others with the same settings. Configurations often differ in something the
monitor does not see, such as an environment variable; where the engines' own figures are not read either, a reference and its
variant would be one row without it. So the label is part of the key from the start: a run has the field, and runs without one are
compared as if it were not there. Nothing sets it yet. Where it comes from is a decision of its own (below, "Where a label can come
from").

Not in the key: the container and its name (a new one at every start), the account, the program, and **which** cards were held.
Rejected: the cards themselves in the key. Runs that moved from one card to another would then never be compared; the list of a
configuration's runs shows each run's cards instead.

- `served-model-name` stays in the key. It is a name somebody gave on purpose, and wrongly splitting a group is seen at once,
  while wrongly joining two is not.
- Values are compared as they were written: `0.9` and `0.90` are two configurations.
- **Only runs with a known engine and a known model are compared.** "python" twice is not the same configuration twice. How many
  ended runs were left out for that is said below the tables.
- **Parts of one engine.** Outside a container every process on the cards is a run of its own, so an engine on two cards can be
  two runs. Runs of the kind "process" with the same key and the same port setting (or none) that overlap for more than half of
  the shorter one are taken for such parts and left out, which is said with their number. Counted one by one, they would make
  eight runs look like sixteen.

### What a configuration is called

Configurations of one model stand together under the model's name. A configuration is called by its engine, its number of cards
and **the settings in which those of this model differ**: "vLLM · 2 cards · max-num-seqs 256", and "max-num-seqs not set" where a
run did not have it. At most three such settings, then "and 2 more". Only where two or more would still read the same do those
name further ones, in the same order and until they differ, so that no two configurations of one model read the same. The title
and the opened configuration have all recorded settings.

### What the Monitor cannot see

Two runs that differ only in one of these look the same and are put together:

- environment variables, settings of the host, the driver, or a settings file (`--config`);
- **a flag that is not in the engine table** of `host-monitor-holders.ts`, and every switch without a value;
- the version of the engine or its image, and two models whose folders have the same last name;
- the load: how many requests were sent, and how long they were.

The page says so in one sentence that is always there when the comparison is open: "Runs are put together by engine, model, number
of cards and the settings listed here. Other flags, environment variables, the engine's version and the load are not seen: runs
that differ only in those count as the same."

Rejected: a fingerprint of the whole command line in the key. It would find an unlisted flag, but a command line can carry a key
and often has something new at every start, and the page could not say what differs.

### Where a label can come from

Not decided, and not built: the tool that starts the runs knows best what differs between them, so its own notes on a run are the
first choice. Otherwise a person writes a short label at a run on the page (at most 40 characters, no control characters, shown as
plain text). It is then given to runs, one or several at once, and not to a group, because the group is what has to be divided.
Writing one is a route of its own behind the same decision as the other `/api/host/*` routes, with an audit row. Until then vLLM's
`--served-model-name` does the same for the one who starts the engine; requests must then use that name.

The server only passes a label through: when a run's row has one that is a text, it is in the answer, and it stays with the run
until its end.

## The time that counts

A mean over a whole run mixes loading and warm-up into it. This part compares the **steady part** of each run, found by one rule
over the history's rows of a minute. The power of a run's cards decides, because it is there for every run and falls while an
engine loads or waits. The busy share does not fall as clearly.

1. Take the whole minutes between the run's first sight and its end (its last sight when it ended unseen). A minute's power is the
   sum over the run's cards; without a row for every card the minute is not known.
2. A minute is a **working** one when its power is at least three quarters of the bar. The bar is the higher of two: the minute
   that nine tenths of the run's known minutes do not exceed (their 90th percentile), and the seventh-highest known minute. Seven
   minutes are the fewest that a part that counts can span (points 4 and 5), so what at least seven minutes reach is work and no spike,
   however long the engine waited besides.
3. Take the longest stretch that begins and ends with a working minute and in which no more than two minutes in a row are not
   working or not known; of two equal ones the later.
4. Leave out its first and its last minute, in which the load came and went.
5. At least five minutes must be left. Otherwise the run has no steady part.

A run of 13 minutes that loads for two and then works for eleven has nine steady minutes, and the same nine when its engine then
holds the cards for hours. In a run of up to about an hour the 90th percentile is the higher of the two. A short stall stays inside and
lowers the figures, as it should. A run of more than 24 hours is a service and no trial, and gets none.

The rule was tried on recorded runs. Those with a constant load, two minutes of loading at about a third of the power and then a
flat line, get all but the loading and the ends, whatever the share is between 0.6 and 0.9. Runs of about 35 minutes whose power
kept moving, by up to two fifths, showed why the bar is **not the highest minute**: a single minute at the top set it, and three or
four minutes were left of the whole run. By the 90th percentile they get 14 and 21 minutes, and the flat ones the same as before.
Runs of three or four minutes get none, as intended.

Rejected: "the last N minutes". An engine often holds its cards for a while after the last request, and N would have to be chosen
anew for every kind of run. Rejected too: the whole run in place of a missing steady part. Two kinds of means in one row cannot be
compared.

### New arithmetic, and where

| Where | What |
|---|---|
| `host-monitor-store.ts` | `minutesIn(keys, fromS, toS)`: the means of the whole minutes between two moments, per series, from the rows of a minute alone, and only as far back as `figuresIn` takes those rows. A read, no new table |
| `host-monitor.ts` | `steadyPart(minutes)`: the rule above, a pure function from the sums per minute to `{ fromS, toS }` or null |
| `host-monitor.ts` | `hostRunSteady(store, run, untilS)`: finds the part, then calls `figuresIn` for it as `hostRunUsage` does. The part begins and ends at full minutes, so no row is cut and the weighing stays as it is |
| `host-monitor-runs.ts` | asks for it once, when a run's end is written down, and keeps it with the run |
| `host-monitor.ts` | `fillSteady()`: after a start, the same for the runs that were recorded before |
| `host-monitor-runs.ts` | `shared`, for every steady part in an answer: did another run hold one of the run's cards meanwhile. Worked out with the first answer that has the part and then kept in memory, never stored |

It is worked out **at the run's end and kept**, because the rows of a minute are gone after 48 hours, and in a quarter of an hour
a run of 13 minutes cannot be found. The cost is one read of at most 1440 rows per card and run. When it fails, the run is kept
without it.

**Runs recorded before** get it once, after a start: every ended run whose row says nothing of a steady part and that ended less
than 48 hours ago. At most 200 of them, those that ended last first, five at a time with a pause after each five, so that neither
the start nor a request waits for them. One without a steady part gets that written down and is not asked again; when the minutes
cannot be read, the rest is left for the next start.

A run has one more field beside `usage`, `steady`: `fromS`, `toS`, `utilPercent`, `powerW`, `hottestC`, `coveredS` (seconds with
power figures, on the least-covered card), `tokensOutPerS` and `tokensCoveredS` (seconds with a rate of the engine, which is read
more rarely than the cards). It is null without a steady part, for a run that is still going and for one recorded before whose
minutes are gone. It is
not put into `usage`, because the events carry that and would grow. The store checks it field by field, as it does `usage`; one
that does not fit is null and the run stays.

In an answer a steady part has one more field, `shared`: true when another run of the record held at least one of this run's cards
during the part. It is not stored: it follows from the record, which has the other runs. The types keep the two apart:
`HostRunSteady` is stored, `HostRunSteadyAnswer` is answered.

## The figures and the statistics

One figure is shown at a time, chosen above the tables. All are of the steady part.

| Figure | How | Differences told in |
|---|---|---|
| Tokens per second | the mean of the engine's rates; the first choice when any counted run has it | percent |
| Tokens per Wh | that rate times 3600, divided by the mean power | percent |
| Mean power | the run's cards added up; the first choice without the engines' figures | percent |
| Busy | the mean busy share of the cards | points |
| Hottest | the highest temperature | °C |

Not compared: energy and tokens written. They grow with the length of a run, and the runs are not equally long. Where the engines
are not read, the choices with tokens are missing and a sentence says why: power and busy share alone do not say which
configuration is faster.

For each configuration:

- **Runs**: how many count, and of how many: "8", or "5 of 6".
- **Middle**: the median; with an even number the mean of the two in the middle. Rejected: the mean, which one bad run of five
  moves by a fifth of its distance.
- **Lowest to highest**: the two runs at the ends, not an interval that was worked out.
- **Spread**: highest minus lowest, divided by the middle, in percent; for busy and hottest the plain difference. In percent it is "n/a" when the
  middle is 0; a plain difference is told then as well. Rejected: a standard deviation, which for five runs looks more exact than it is.

**Which runs count.** Every ended run of the group is listed; one that does not count for the chosen figure says why:

| The run | Counted | Said at the run |
|---|---|---|
| is still going | no, and not in "of" either | "still running" |
| has no steady part | no | "no steady part" |
| its steady part was read for less than nine tenths (for tokens: by the engine's rates) | no | "read for 5 of 9 min" |
| the figure is not known | no | "n/a", never 0 |
| began or ended unseen, but has a steady part | yes | "beginning not seen", "end not seen" |
| shared a card with another run during its steady part (the server says so: `shared`) | yes | "shared a card" |

A shared card is marked and not left out: where a small service always sits on one of the cards, nothing could be compared
otherwise.

**One run apart.** From five counted runs on, the lowest or the highest is called "apart" when the distance from the lowest to the
highest without it would be at most a third of what it is with it (the plain distance in the figure's own unit, whatever the middle is). It can only be one of the two. It is still counted: a person decides what it means. It is not marked
when the spread is under 2 (percent, points or degrees). This happens by chance as well: with five runs scattered evenly in about
one group of thirteen.

**With few runs.** One run has its value and no spread ("one run"). None that counts: "n/a" and the reasons.

**Against the reference.** In each model's table one configuration is the reference: the one whose first run in the range is the
oldest, until a person chooses another ("Compare against this"; kept until the page is loaded anew). The others say how far their
middle is from the reference's and whether the runs overlap: "+4.2 %, every run above every run of the reference" (or "below"),
"+1.1 %, the runs overlap", or "+4.2 %, too few runs to say more" when one of the two has fewer than three that count.

There is no test of significance and no word like "better". The sentence below the tables says: "The runs show what was measured,
not what is certain: with few runs a small difference can be chance."

## The page

In the panel **Runs**, between the band and "Earlier runs", behind a line of its own: "Runs compared (2 configurations)". It is
closed at first, like the earlier runs, and is not there while no ended run in the range has a known engine and model. Rejected: a
window of its own. The way from a configuration to its runs on the band would then lead out of sight.

Opened, it has the choice of the figure (radio buttons, as "Processors" and "Memory" have them) and one table per model:

| Configuration | Runs | Middle | Lowest to highest | Spread | Against the reference | |
|---|---|---|---|---|---|---|
| vLLM · 2 cards · max-num-seqs 128 | 5 | 1,840/s | 1,822 to 1,861/s | 2.1 % | reference | strip |
| vLLM · 2 cards · max-num-seqs 256 | 5 of 6 | 1,917/s | 1,902 to 1,934/s | 1.7 % | +4.2 %, every run above every run of the reference | strip |

- **The strip**: a thin bar from the lowest to the highest run, a dot per run, a line at the middle; a run that is apart is a
  ring. All strips of one table have one scale, whose two ends are written in the head of the column. It does not begin at zero,
  which is why the runs are dots and no bars from the edge. The strip has a neutral colour: a card's colour means a card.
- **From a configuration to its runs**: pointing at a row, or focusing its name, lights all its runs on the band and in the
  earlier runs. Choosing it opens its runs below the table, one configuration at a time and the oldest first, so that a drift over
  time is seen: start, cards, the figure, the steady part ("9 of 13 min, 14:02 to 14:11"), and what is to be said of it. Choosing
  a run there does what choosing it in the band does: "Earlier runs" opens at its row, and its segment is lit. Its settings and
  the button "Compare against this" stand above that list.
- **The range** is the Monitor's. A run that overlaps it counts with its whole steady part. The usual 6 hours can hold only one run or
  two; with fewer than two that count in every configuration a line says "Choose a longer range to compare more runs". When the
  answer was cut at 200 runs, the sentence of the band says so.
- **One card chosen** above the charts changes the band and not the comparison, as it does not change the earlier runs.
- **Keyboard**: the line, the choice (one stop, arrow keys), the name of each configuration (a button that says whether it is
  open), the button and the runs. When what had the focus goes, the focus goes to the line. A new answer moves neither the focus
  nor the opened configuration: both are held by the key.
- **Screen readers**: real table roles from `buildTable`, with the model in the table's name. The strip is hidden from them,
  because the cells say the same. "Apart" and "reference" are words, never only a shape.
- **On a phone** every configuration is a card, as a run is: the name, the strip over the full width with the ends of its scale
  below it, then the figures as pairs of name and value. The choice of the figure wraps. Nothing scrolls sideways.

Reused: `buildTable`, `buildRow`, `buildRadios`, `arrange`, `reveal`, `selectRun`, `holderText`, the formats and the nine tenths
of `host-monitor-data.js`. `drawRunMarks` lights one run today and must take several.

## Server or page

**No new route.** `GET /api/host/runs` carries `steady` with every run, some 200 bytes each. Who may read the runs reads this.

**Whether a run shared a card is worked out by the server**, from the whole record, those still going
included. The runs of an answer are not enough for it: one that ended before the range can have been on the same card during the
steady part of one that reaches into it, and an answer is cut at 200 runs. What was found is kept in memory for each run and its
part, as a run that begins later cannot have been there. So an answer needs one read of the record at most, from the beginning of
the earliest steady part that is not known yet to the end of the latest, and none when all are known. What is known of a part is
worked out anew when a run with a first sight before the part's end is new, as after the clock was set back, or gains a card. A run was
there from its first sight to its end, as when the runs of a range are looked for; one that ended at the moment the part begins,
or began at the moment it ends, does not count. The page only reads the field; a steady part without it, from an older server,
is taken as not shared.

The page groups, counts and words: at most 200 runs, worked out anew with each answer about the runs. The functions are pure and stand
in `host-monitor-data.js`: `configurationKey(run)`, `compareRuns(answer, { figure, references, range })`.

Rejected: a route for the usage of any window, bounded as `GET /api/host/energy` is. The page would first need the minutes of
every run to find its window, and after 48 hours there would be none. An older server sends no `steady`; the line is then not
there.

## Limits of this slice

- What the Monitor cannot see, above. It is the most important one: a changed flag outside the engine table puts both
  configurations into one group.
- The steady part is a rule and not the person's own measured window. It is exact to a minute, and its figures differ from those
  of the tool that sent the load. Warm-up at full load counts as steady, a run with long pauses in its load has only its longest
  stretch, and one whose engine only waited all the time has a steady part too, an idle one.
- A run with fewer than seven minutes at working power, for example six minutes in two hours, or two bursts of three minutes with
  a short pause between them and then a wait of about an hour, is described by its waiting: the steady part is nearly the whole
  run. The page shows how long the part is.
- In a run of more than about an hour seven minutes set the bar wherever they lie. When they are more than a third above the
  ordinary ones, the ordinary ones do not count as working, and the run has a short steady part or none.
- Runs that ended more than 48 hours before the first start with this slice have no steady part. One of which only the first
  minutes are gone gets the steady part of what is left.
- The bar passes over one known minute in ten, and over six at the most. In a run of fewer than ten the highest minute sets it, so
  a single spike there can still leave no steady part.
- While the reader is paused nothing is recorded, so runs that are measured under the quiet switch cannot be compared here.
- A spread grows with the number of runs: that of eight is not to be held against that of three.
- Tokens per second need the engines' own figures, which are off by default, and only vLLM and SGLang are read. A rate covers the
  time since the read before, so the first one can reach 15 seconds back before the steady part.
- Whether a steady part was shared is told from the runs the record still holds. Once the other run has left the record (30 days
  after its end, or as the oldest of more than 5,000), a start of the server can turn the answer into not shared.
- On a shared card the figures are not the run's alone. An engine that was started again inside its container without leaving the
  cards for a whole list is one run.
- The reference nobody chose can become another one when its first run leaves the range.

Left out: a way to set a label, a chart of one run over another, a window chosen by hand, an export, a comparison over more
than the Monitor's ranges, first-token times and other engine figures, and a verdict.

## Tests

No test reads the machine it runs on. All runs are invented.

- **The steady part**: loading then work, a short stall inside, a pause of three minutes (longer and equal sides), a peak while
  loading, a minute that one card lacks, four and five minutes left, a flat line, a flat line after two minutes at a third of the
  power, power that keeps moving with one spike and one dip, nothing at all; eleven minutes of work with none, one, two and ten
  hours of waiting after them (the same part), seven minutes of work in two hours, and six; how many spikes the bar passes over in
  runs from 13 minutes to ten hours.
- **The store**: `minutesIn` with cut minutes at both ends, gaps and an unknown series; `steady` written and read back; a row
  without it and one that does not fit (the run stays); which runs say nothing of it, and that writing it changes nothing else.
- **The record**: once at a seen and an unseen end, never for a run that is still going; null over 24 hours, when the minutes are
  gone and when it throws; the events do not carry it. The runs recorded before: once, in small parts, not before the start has ended, and
  not again at the next. **Sharing**: a run that ended inside the part but before the range, one that is still going, one on
  another card, one that ended as the part began or began as it ended, one the file does not have yet; one read for all runs, and
  nothing of it in the file. **The route**: the fields in the answer, the refusals as before.
- **The key**: what splits (a value, a setting not set, the number of cards, the served name, a label) and what does not (the port, other
  cards, the container); no engine or no model; the parts of one engine, and two engines that only follow each other.
- **The statistics**: one, two, five and eight runs, a middle of 0, null beside 0, every row of the table of what counts, just
  under and at nine tenths; apart at either end, with four runs, with a spread under 2; above, below, touching and overlapping,
  two against five; a chosen reference that left the range. **The words**:
  labels with no, one and five differing settings; percent, points and degrees; never "significant" or "better".
- **The view on the stand-in page**: when the line is there, the choice, opening, several lit runs, choosing a run, the focus over
  a new answer, a failed request, an older server.
- **In the browser, with fixed answers**: two configurations of five runs mixed in time, one run apart, a group of one, no engine
  figures, from a configuration to a run's row by keyboard, inside the screen of a phone.

**The example provider** has the same two engines in every cycle of 20 minutes, so several runs of one configuration exist after an
hour. So that they are not all but equal, and that there is a second configuration, the vLLM example alternates by the
number of its cycle between two values of `max-num-seqs` in a fixed mixed order, and its tokens and the cards' power get a small
fixed factor per cycle, with one cycle in ten well apart. The same moment still gives the same figures. The count of tokens must
follow the same factor as the rate. An example instance needs some hours to have a full table, so the browser cases use fixed
answers.

## Build order

1. `steadyPart` and `minutesIn`, with their tests. Nothing calls them yet.
2. `hostRunSteady`, the field in the record, the store's check and the route's answer. From here on runs are kept with it, so this
   step is worth shipping early.
3. The example provider's two configurations and its factors.
4. `configurationKey` and `compareRuns` in `host-monitor-data.js`: groups, statistics, words.
5. The line, the choice, the tables and the strip in the view and the style sheet, desktop first.
6. The opened configuration, the lit runs, the reference, the keyboard.
7. The phone, the browser cases, the documents (`CHANGELOG.md`, `docs/configuration.md`, the guide's line, the delivery record).
