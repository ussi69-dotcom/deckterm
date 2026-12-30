# Host monitor, slice 19: who has reserved the cards: design

Since 29 December 2026 the tab Measuring is called Runs: see [one
screen](2026-12-29-host-monitor-one-screen-design.md).

Date: 26 December 2026. Builds on [the tabs and the overview](2026-12-24-host-monitor-tabs-design.md),
[what the Monitor reads](2026-12-24-host-monitor-reads-design.md) and
[the pause from the host](2026-12-25-host-monitor-host-pause-design.md).

## What this is

DeckTerm is a terminal workspace in the browser. Its **Monitor** shows the server's GPU cards: what they do, who holds memory
on them, which runs there were. It cannot say what somebody has *agreed*: that the cards are reserved for a measurement until
six o'clock, although two of them stand empty at the moment. On a machine that several people or scripts share, that agreement
is often one small file: whoever takes the cards writes it, and removes it afterwards.

With this step the Monitor reads that one file and says **who has reserved the cards, for what and until when**. It is
display only: nothing in DeckTerm takes, frees or judges a reservation, and no action waits for it.

**Words.** The **slot file** is that file. A **reservation** is what it says. A **holder** is a process that has memory on a card
(the driver says so); a reservation is what somebody wrote.

## The setting

**`DECKTERM_HOST_MONITOR_SLOT_FILE`**: the absolute path of one file, checked like `DECKTERM_HOST_MONITOR_QUIET_FILE` (the
sort of setting `kind: "file"`; without: "have no slot file"). Unset or empty: nothing is read, the summary has no field
`slot`, and the page shows nothing of this. With `DECKTERM_HOST_MONITOR=synthetic` the setting is ignored and there is an
example reservation. The file is opened for reading only: DeckTerm never writes, locks or removes it. The path never leaves the server: no answer, no error text and no log line has it; the log gets the code
of an error.

## The file

Plain text in UTF-8, at most 4 KiB, one `key: value` per line. The keys below are read, in any order and any letter case; of
a key that comes twice the first counts; every other line is ignored and never told.

| Key | Value | Told as |
|---|---|---|
| `who` | text | at most 80 characters, without control and direction characters |
| `job` | text | at most 160 characters, the same |
| `since` | a time as `2026-01-31T09:30:00Z`, with its zone | milliseconds |
| `until` | the same | milliseconds |
| `cards` | numbers of cards with blanks or commas between them | a list, ascending, each once |

A value that does not fit is not said (null); it never spoils the others. A list of cards with one part that is no whole number
from 0 to 999 is not said as a whole: half a list would name the wrong cards.

**That the file is there is the reservation.** A file that was read and has none of the keys, or is empty, says that the cards
are reserved and nothing more. Only a clear "it is not there", with its folder there, says that nobody has reserved them. Whatever
cannot be read is "not known", never "nobody".

| What the system says | Told |
|---|---|
| Not there, its folder is there | not reserved |
| There, and read | reserved, with what it says |
| There, and not to be read: no permission, a link, a folder, a pipe, more than 4 KiB | not known |
| Not there and its folder neither, or no answer within 2 seconds | not known |

## When it is read

Every 15 seconds, or with every sample when those are rarer, on the timer that is there already. Never two at once: while one
has not come back no other begins, and the answer is "not known" after its limit of 2 seconds. A pause from the host ends this read
too, and what was known is dropped at once: after the pause it is read anew. The quiet switch does not end it: it is no read of
the cards. It is one kind more in "What the Monitor reads" (`slot`, by the system's files, every 15 seconds, limit 2 seconds).

It is not kept in the history, and nothing is worked out from it: a run is still what was seen on the cards.

## The answer

`GET /api/host/summary` gets one field, `slot` (`HostSlot` in `backend/services/host-monitor-types.ts`):

- absent: no slot file is set (also an older server);
- null: not known now: before the first read, in a pause from the host, after a read without a clear answer, or when the newest
  answer is older than three of its intervals;
- `{ taken: false, readAtMs }`: nobody has reserved the cards;
- `{ taken: true, who, job, sinceMs, untilMs, cards, readAtMs }`.

Whoever may read the summary may read this: owners and administrators, as before. Whoever writes the file must know that its
words are shown to them.

## What the page says

One part, "Reserved", stands first on the tab Overview and first on the tab Measuring, with the same words in both. It is there
only where the summary has the field.

| Summary | Words |
|---|---|
| `null` | Who has reserved the cards is not known now |
| not taken | Nobody has reserved the cards |
| taken | the job, then who, then the cards, then the time, each only when it is said |
| taken, neither who nor job | The cards are reserved; by whom is not said |

- The cards: "GPU 0 and 1"; without a list: "which cards is not said".
- The time: "until 17:55, in 3 h 8 min"; the day is said when it is not today; "was to end at 17:55, 12 min ago" once it is past.
  That is said and not judged: the cards count as reserved until the file has gone. Without `until`: "since 14:45"; without
  both: nothing. "In" and "ago" go by `readAtMs`, the server's clock, never by the page's.
- A card outside: with a list of cards, and while the holders are known, a card that is held and not in the list is named below in one
  plain line: "GPU 3 is in use outside the reservation". It is a statement, no warning: it carries no sign, no colour of an alarm,
  and does not count to what needs a look. A reserved card that stands empty is nothing special and is not mentioned.

All text of the file is written as text, never as markup. On a phone the parts wrap; nothing is cut without its full text in the
title.

## What it is not

No button, no form to reserve the cards, no queue of who comes next, no warning at the end of a reservation, no event, no
history. The check that a reservation allows an *action* belongs to the host's helper for services, which looks at the file itself at the
moment of the action; this read is up to 15 seconds old and is no ground for anything.

## What it reuses

The timer, the ledger of reads and the pause of the Monitor; the safe read of a small plain file and the cleaning of foreign words
from the reader of run records (`host-monitor-records.ts`); the sort of setting of the pause file; the names of cards and the
words for spans from `web/host-monitor-data.js`.

## Tests

- The parser: every key, letter case, doubled keys, lines without a colon, a value with a colon in it, bad times, bad lists, a
  direction character, cut words, an empty file, 4 KiB and one byte more.
- The read against real files in a scratch folder: there, not there, no folder, a link, a folder, no permission, a pipe (never
  waits), a read that hangs (never a second one; not known after 2 seconds by the clock).
- The monitor: the pace, the pause and its end, the age of three intervals, the field that is absent without the setting, no path in
  any answer.
- The page: every row of the words, the past end, another day, the card outside, holders not known, and no part without the field.
