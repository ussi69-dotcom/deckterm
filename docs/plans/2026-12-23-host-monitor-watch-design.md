# Host monitor, slice 9: what needs a look: design

Since 29 December 2026 what needs a look is called "Alerts", and all of them stand with the event history in a
detail at the side: see [one screen](2026-12-29-host-monitor-one-screen-design.md).

Date: 23 December 2026. Builds on the sampler ([2026-12-22-host-monitor-design.md](2026-12-22-host-monitor-design.md)),
the record of runs ([2026-12-22-host-monitor-runs-design.md](2026-12-22-host-monitor-runs-design.md)), the engines' own
figures ([2026-12-22-host-monitor-engines-design.md](2026-12-22-host-monitor-engines-design.md)) and the server's disks
([2026-12-23-host-monitor-disks-design.md](2026-12-23-host-monitor-disks-design.md)).
Delivery record: `2026-12-23-host-monitor-watch.md`.

## What this is

The Monitor shows figures and charts. Whoever opens it has to read all of them to learn whether anything is wrong, and
cannot see what happened while nobody watched. This slice adds two things:

- **one line on top** that says "Nothing needs a look", or names what does and since when;
- **a list of events** with their times: a card that got hot or was gone, a reader that was silent, a filesystem that
  filled up, an engine that had requests waiting and wrote nothing, a run that began or ended.

**Nothing new is read.** It is arithmetic over the readings the sampler has anyway, and one small table in the monitor's
own history file. There is no timer of its own either: time comes with the readings.

## Concerns and happenings

A **concern** holds for a while. It has a kind, a subject (which card, which filesystem, which engine), a beginning, an
end once it is over, and one figure: the worst while it held.

| Kind | Begins | Ends | Figure |
|---|---|---|---|
| `card-hot` | the card is within 5 degrees of the temperature at which it slows down, 3 samples in a row | more than 8 degrees below it, 3 samples in a row | highest temperature |
| `card-gone` | a card the monitor remembers is not in 3 answers of the reader in a row | it is back, or it was last seen 7 days ago | none |
| `card-unheld` | for 60 seconds and at least 3 samples in a row the card reads at least 90 % busy, has at most 256 MiB of its memory in use, and the newest list of the holders, not older than three of its intervals, lists no process on it | under 50 % busy, more memory in use, or a process listed on it, 3 samples in a row | highest power |
| `reader-silent` | the cards' reader gave no answer in more than 6 of the server's samples in a row | its next answer | none |
| `volume-full` | a filesystem is at least 90 % full (the share `df` shows, before its rounding) | below 88 % | highest fill |
| `memory-low` | less than 5 % of the server's memory is free of use, 3 samples in a row | more than 8 % free, 3 samples in a row | least free share |
| `engine-waiting` | an engine has requests waiting and writes no token for 2 minutes | it writes, nothing waits, its holder is gone or has another engine or model, or 3 lists in a row have it without an engine or with one that has no page of figures | most requests waiting |

The numbers are in one table in the code, `WATCH_RULES`.

**A card that reads busy while no process is listed on it.** The bound on the memory leaves out a card that draws a screen, which is busy without a
listed process but mostly has more memory in use, and a job that has just begun, whose memory grows before a list names it. The minute is there because a healthy
card is idle within seconds after a job's end, while the lists come only every 15 seconds. A card can keep reading busy after its last process
ended, so `card-unheld` states a contradiction between two readings and is no diagnosis: the monitor resets nothing and asks nothing more because of it.
It is not raised on patchy evidence: when the rule could not decide for longer than three samples, as while the lists of the holders fail, the minute
starts again. Once it holds, such a time neither ends it nor counts as time in which nobody looked (below).
A list counts as known from one interval of the cards' reader before its own time, as a list and an answer of one moment may be stamped in either order,
until three of its intervals after it; one from further ahead, as after the clock was set back, is not known.
A busy share that is known to be under 90 % starts the minute again, whatever else is not known in that reading.

**Why two rules.** A figure at the edge goes back and forth across it. With one threshold every crossing would be an
event. Between the two rules a concern stays what it is: one that holds goes on, one that does not hold does not begin.

**Since when.** A concern is told once its rule held for long enough, but its beginning is the first reading at which it
held, and its end the first reading at which the weaker rule did.

**What is not known changes nothing.** A figure that is null neither begins nor ends a concern, nor does it break a row
of samples. An engine whose rate is not known is not an engine that writes nothing. Readings that lie further apart than
three of their intervals are not in a row. A figure that is known in a reading by which the rule cannot decide still counts for the
worst: 25 waiting requests are 25, also when the rate of that reading is not known.

**That something was read is kept apart from whether the rule could decide.** While a concern holds whose end needs several readings in a
row (`card-hot`, `card-unheld`, `memory-low`, and `sensor-hot` and `memory-pressure` of the
[server's health](2026-12-23-host-monitor-health-design.md)), readings without the figure do not make it unwatched: it still ends
only by as many readings as its rule asks for, and that end was seen. Good readings with a longer time between them than three intervals are not in a row there
either. Only a gap in the readings themselves, a pause or a restart means that nobody saw the end: then the first reading by which the rule can
decide is enough. A clock that is set back ends no such concern by itself, and it starts the row or the minute before one again.
Good readings from before and after it are not in a row, so the three that end a concern are counted anew from then on.

**An engine is known by its holder**, and a concern never outlives the engine it is about:

- A list that has the holder with this engine but not its port or its model changes nothing. The concern keeps the engine and the
  model it began with; only what was not known then is filled in.
- When a list that was read has no such holder, or has it with another engine or another known model, the concern is over at once,
  under its old name. A container can live on and start something else.
- The two minutes before a concern belong to one engine and model in the same way: with another one the wait starts anew, and
  with the holder it is forgotten.
- When three lists in a row have the holder without any engine, the concern is over since the first of them: the engine was ended and
  another program of its container keeps the card. One or two are no end, because the engine's command line may only not have been
  read, and an engine that hangs completely would never raise the concern again. A list that names the engine begins the count
  anew; lists that were not read count neither way. Since a process is read once, a holder keeps its engine while one of its known
  processes stays listed, so such lists come only when its processes were read anew ("Added later: a process is read once" in the
  [design of the holders](2026-12-22-host-monitor-holders-design.md)).
- A list that names the same engine but whose command line says that it has no page of figures (SGLang without its switch) counts like
  one without an engine, and together with those: the engine was started again, and no figure could ever end the concern.
- While the same engine and model are listed, may have a page, and the figures are not known, the concern stays: an engine
  that hangs completely does not answer for its page of figures either. From the tenth list in a row without any figure of it
  on, the answers mark it (`noFigures`) and its sentence says that too: "… had up to 12 requests waiting and wrote nothing,
  and its figures page no longer answers" when the page was asked after the newest list and did not come (`unanswered`), "…,
  and its figures are not known now" when it was not asked, because its port is not known or claimed by two holders, or came
  without these figures (`unknown`). The reader of the engines' pages tells which holders' pages it asked in vain. The mark
  goes with the first figure and is not kept in the file, so after a restart the lists count anew. When the figures come back,
  the rule decides again; an end it then finds was seen, unless the lists had a gap.

**A silence is counted in the server's own samples**, not by the clock, and begins with the first of them. So a clock that is
set forward or a machine that stood still makes no silence, and a clock that is set back hides none.

**A card that is gone needs a look until it is back, for at most 7 days after it was last seen.** The monitor keeps a list of
the cards in its file, each with the time it was last seen. A card the reader no longer names stays in it as missing. So a
restart changes nothing: a concern that was told goes on as the same one, and one that was not told yet, because the server
stopped after one or two answers without the card, is told after three answers from the start on. With the first answer
without it 7 days or more after it was last seen, the card is dropped from the list and its concern ends: "GPU 1 was gone
and is no longer expected" (`noLongerExpected`). A card that comes back later counts as new. A card that is told as gone or is
dropped is no longer told as hot: that concern ends as ended unseen, because how hot it is nobody knows.

While the cards stay the same their time is written once an hour; a card that goes missing or comes back is written at once.
In a list from before the times were kept every card counts as seen at the start. A concern about a card the list does not
have at all, as when it was lost, is closed at the start as ended unseen.

**Where a rule does not apply.** A card that does not say when it slows down is never hot. The reader is not silent during
a pause, while it is being stopped, and on a server without cards. Engines count only where their figures are read.

A **happening** has a time and no length: a run was seen for the first time, or was found gone. Both come from the record of
runs, with its times. A run that was there in the first list after the monitor started has no beginning in the list. One
that is new in the first list after a pause or a long failure began while the holders were not read (`unseen`): it is told at
that list, the end of the unread time, as a run that was already going. Its holder's own start is no date for it: a container
can be up for days before it takes a card. So when it ends its length counts from that list and reads "at least", as in the list
of runs (`beganUnseen`, see the design of the runs). One that ended while nothing was read says "ended unseen".

## The record

One table, `events`, in the history file (`host-monitor.sqlite`, the example's in its own), never in the server's main
database. A concern is a row from its beginning, with no end while it holds; a happening is a row with one time.

- **At most 2000 rows.** Those that ended first go; one that still holds is never removed.
- **What changed is written at once**, also what a concern learns about its engine (the engine, the model, the port): after a crash
  the file must say which one it is about. A worst figure that only got worse is written at most once a minute, and with a
  clean stop.
- **A restart.** The rows without an end are read back. One that has not met its ending rule goes on as the same row. One
  that has, at the first reading that says something of it, is closed as **ended unseen**: it ended while nothing was
  read, and nobody knows when. The same holds after a pause of the cards' reader, however short, for the cards and the engines, and for what is not read any more: cards on a server that has
  none now, an engine where engines are no longer read.
- **A write that fails** never stops the sampler. What could not be written is kept in memory, is in the answers, and is
  tried again with every sample of the server; of more than a thousand that ended the oldest are lost, whichever write it is that fails.
- **The time without samples** is told with every answer, so that it never reads as "nothing happened". It is taken from the
  history: a minute without a row of the server's memory had no sample. That is exact to a minute up to 48 hours and to a
  quarter of an hour beyond.
- **Since when events are kept** is noted once in the history file, at the first start with this record. The history itself may go
  back further; that earlier time is told as not watched.

## The answers

The summary has `watch: { atMs, concerns } | null`: what holds now, the oldest first. An empty list means that nothing needs a
look. It is null until that can be said: until there are as many samples of the server as the longest rule counted in samples
needs (3) and, with cards, until their reader has answered as often as the rules for a card need (3 in a row), is paused, or was
found silent. The reader's answers count anew from every start and every resume. Without cards there is no reader to wait for.
What is known to need a look is told without waiting for that, also what still held at the start, from the first sample on.

`GET /api/host/events?rangeS=...` has the concerns that overlap the range and the happenings in it, oldest first, at most 500
together. Of more the newest are kept, and what still holds is always there (`truncated`); a row that cannot be told, as of a kind from a newer version, does not count. `unknown` has the time without samples and
the time before events were kept. `holdersUnread` has the stretches in which the lists of who holds the cards were not read, as during a pause: the same as
the unread stretches of `GET /api/host/runs`, empty on a server without cards. The range, who may read and
what is audited are as for `GET /api/host/runs`.

**What leaves the server:** kinds, card numbers, mount points, an engine's name, model, port and the id of its holder, how a run's holder is
named, and numbers. The Monitor shows all of these already. Someone who may not see the Monitor learns nothing of it.

## The page

- **The line** is the first thing under the Monitor's header, in the window and on the phone's sheet, with and without
  cards. Below it is one sentence per concern: "GPU 2 is hot: 87 °C, 3 °C under where it slows down · for 4 min". The
  server sends no sentence; the page builds them. While a concern holds its sentence has the figure of now, and "up to" the
  worst where that is not known; once it is over, the worst. The line goes away when the server has not answered three
  times in a row: then nobody knows.
  While something needs a look the line stays in sight below the header when the content is scrolled, so somebody who opened the
  Monitor at a chart sees what the sign was about. It is as wide as the content and at most a third of the view high; more
  sentences scroll inside it. A jump to a part ends below it. The room for that belongs to the parts and to the controls in the content,
  not to the whole view, so the keyboard in the header never scrolls the content. "Nothing needs a look" scrolls away with the rest.
  When the sentences go while the keyboard is in them, it goes to the chosen range.
- **"Events"** stands after the runs, closed at first, with its count: when, what, how long ("still" while it holds, "ended
  unseen" when nobody saw the end). The newest are first, ten rows and ten more with every press. It is asked for with the
  history, at most every 15 seconds and at once for another range, only while the Monitor is open. A server that answers 404 is asked once.
  When the concerns of a new summary are not those that are open in the list, it is asked for again with that summary, whatever the range. An answer holds as
  long as that of the runs; after that the list says that what happened is not known, and shows no rows.
- **What was not watched** stands above the rows, in a sentence for each: the time in which nothing was watched, and the time in which
  only the holders were not read, so that a run that began or ended then is told later or, when it did both, not at all. Where both hold only
  the first is said. That sentence says nothing of the cards' own figures, which come from another query: a reader that is silent has
  its own concern and its own row.
- **The toolbar** has a warning sign on the corner of the GPU group while something needs a look; its name says how many
  things. On a server without cards it is on the CPU chip. It lies outside the flow, so no width changes.
- **Colour.** A warning is neutral text with a warning sign, as everywhere in DeckTerm, and the words say what it is.

## The example

In the last two and a half minutes of the serving time the first example card gets to about 87 °C, 3 degrees under where it slows
down. So every cycle of 20 minutes has one concern of about two minutes, and the example runs bring their beginnings and ends.

## Limits of this slice

- The thresholds are fixed; there is no setting for them.
- There is no notification outside the open page. The existing push service could carry the same events later.
- The counters of a card's own errors are not read.
- An event shorter than the samples its rule asks for is not seen.
- A stored event whose facts cannot be read is left out of the list.
- A card that was taken out on purpose is told as gone for 7 days after it was last seen: the monitor cannot know that it is
  not to come back. A card that goes missing while the reader does not run for longer than that is never told.
- "Nothing needs a look" does not wait for the two minutes of the rule for engines after a start, nor for the minute of `card-unheld`.
- The list of the holders names compute processes only. Work that only draws, reads at least 90 % busy and uses at most 256 MiB of the
  card's memory raises `card-unheld` too. That is why the page says that no process is listed on the card, not that nothing holds it.
- On a server whose list of the holders never comes the rule for `card-unheld` can never decide, and the line still says "Nothing needs a look".
- What holds during a pause of the card reader stays as it was, with its last worst figure, and "Nothing needs a look" is
  then said without looking at the cards. The state above it says that the reader is paused.
- A filesystem that is in none of ten answers in a row is taken as no longer mounted, and its concern as ended unseen. One
  that only did not answer for that long begins a new concern when it is back.
- An engine whose page stops answering for another reason than that it hangs, or whose port is not known any more, keeps its concern
  too, for as long as it is listed with a page: the monitor cannot tell whether it works. "No longer answers" is also said of a page
  that answers with an error. When the same engine is started again with the same model, the concern goes on until the new
  one's figures end it.
- The engine is known by its command line, which is read once ([design of the holders](2026-12-22-host-monitor-holders-design.md)).
  One that was ended while a known process of its container keeps a card is told as waiting until the holder has left the list, or
  until the third list without the engine after its processes were read anew. One that was started again without a page of figures
  is told so until the third such list, 45 seconds at the usual interval.
  When its processes are read anew and its command line cannot be read, the concern of an engine that is still there ends with the
  third list too; a new one needs figures that show requests waiting again for two minutes.
- Holders that share one engine's page are told as one engine. When the one it is told of ends, a concern that goes on begins anew.
- A restart shorter than a minute, or a stretch without samples shorter than a quarter of an hour on ranges over 48 hours, may not be told.
- A clock that is set while the reader is silent starts the count of silent samples anew, so that concern comes that many samples later.
- Stretches in which the monitor did not sample are found with the sampling interval of today, so after the interval was made longer a
  short gap of the older history is no longer named.
- In a browser without scroll anchoring the content below can move by the line's height when a concern begins or ends while somebody
  reads further down.

## Tests

- The rules, on readings and times of the tests' own: each begins only after its samples in a row, holds at the edge, ends
  only by the weaker rule, keeps the worst figure, and is not changed by what is not known.
- The record, on a temporary file: rows, the cap, restarts, writes that fail, the cap of an answer, rows of another shape.
- The service with stand-in readers: the summary's field, the pause and the answers after it, a server without cards after a
  start and a resume, a missing card across restarts and after 7 days, nothing written after a stop, a cycle of the example.
- The route: who may read, the range, the audit row, 404.
- The page: the line, that it stays in sight only while something needs a look, every sentence in both forms, lengths, the order and the steps of the list, a server without the field or
  the route, the sign in the toolbar; in the browser with fixed answers.
