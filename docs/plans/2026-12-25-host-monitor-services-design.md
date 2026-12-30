# Host monitor: services and their control: design

Since 29 December 2026 there is no tab Services: the list of the defined services stands on Overview, below the
charts: see [one screen](2026-12-29-host-monitor-one-screen-design.md).

Date: 25 December 2026. Builds on [the host monitor](2026-12-22-host-monitor-design.md), on [who holds the
cards](2026-12-22-host-monitor-holders-design.md), on [the tabs](2026-12-24-host-monitor-tabs-design.md), on [the
details](2026-12-24-host-monitor-details-design.md), on [what the Monitor
reads](2026-12-24-host-monitor-reads-design.md) and on [the pause from the
host](2026-12-25-host-monitor-host-pause-design.md).

**State: nothing of this is built.** All of it can be built, tested and shown on example data. **A real action waits for
three things that are not there: a definition of what production is on such a server, the host's helper (part 2), and a
mark on each card that a measurement and a service both take.** The main points of the contract are agreed with the
host's operator; part 10 says what is not.

## 1. What this is

DeckTerm is a terminal workspace in the browser. Its **Monitor** shows the server's GPU cards and the server itself, on
six tabs. It only looks; whoever wants to start or stop a model server needs a shell. This slice adds **services**: what
the host defines to run there for others, the state of each, and three buttons, start, stop and restart. Each button
first shows a **preview**: what would happen, every condition with its ground, and why it would be refused.

- **It reuses** the Monitor's one sampler, its count of reads, its pauses, its details with an address, the decision who
  may read, the audit trail, and the example mode.
- **It does not build** a way to a container runtime. DeckTerm never runs a container command and never uses `sudo` for
  this. It asks a small program of the host, the **helper**, which decides everything by itself.
- **It does not build** a scheduler, a store of models, logs, a shell in a container, or anything that acts on a
  measurement.

**Words.** The **host's operator** runs the server and owns the helper. The **measuring side** is whoever uses the cards
to measure. An **inference engine** is a program that serves a model. A **service** is one entry of the host's list. A
**ground** is one condition of a decision: whether it is met, by which source, seen when. An **operation** is one start,
stop or restart that has begun. The **ledger** counts every read of the machine. The **switch** is the page's button
"Pause GPU sampling"; the **pause file** is the file by which the host pauses all reading. The **stand-in** plays the
helper for example data. A **mark** is a small file per card that says who has the card; only one can make it. A **sign
of a measurement** is anything by which the measuring side or the host's operator says that one is on: the file that
names the taken cards, the measuring side's note, a start without an end, a window of the operator.

`hm` stands for `backend/services/host-monitor`. Line numbers are those of the code this was written against.

### Four things, not one list of states

| Thing | States | Who can say it |
|---|---|---|
| **Definition**: what is wanted | should run · should be off · taken out | the host's list; who sets it stands in part 2 |
| **Instance**: the running copy | starting · running · ending · ended · failed, with a reason | what starts it |
| **Model** in the instance | not loaded · loading · ready · unloading · failed, with a reason | what starts it, or the engine |
| **Intake** of requests | off · on · finishing | whatever stands in front of the engine |

Each can also be **not known**. Each is told with its source and the time at which that was last confirmed. No state is
worked out from another one: a card whose memory fills up is no proof that a model is loading.

### What is there today

| What | Where |
|---|---|
| The tab Services has the holders' table and the engines' chart, nothing else | `web/host-monitor-view.js` `build()` (parts.services), `web/host-monitor-view-services.js` |
| It is offered when the summary has `holders` or `engines` | `web/host-monitor-tabs.js` `tabsFor` |
| Every timed read of the server itself begins in one function, behind the question whether the file holds | hm.ts:1344 `sampleHost` |
| Which reads a pause ends: two lists, and one of what goes on | hm.ts:260-270 `ENDED_BY_SWITCH`, `ENDED_BY_FILE`, `PAUSED_BY`; hm-reads.ts `HOST_PAUSE_GOES_ON` |
| Seventeen kinds of reads, 37 series, both fixed by a test | hm-reads.ts `HOST_READ_SOURCES`; hm-reads.test.ts:35 |
| Who may read: the decision of Setup | server.ts:4613 `hostMonitorAccess`, `services/setup-access.ts` `decideSetupAccess` |
| The only POST of the Monitor asks first, then audits | server.ts:14973 `/api/host/quiet` |
| A request from another site is refused before any route | server.ts:12849, `services/browser-boundary.ts` `browserRequestAllowed` |
| The engines that are recognised, and which flags may be shown | hm-holders.ts `ENGINES` |
| A holder's container: the first 12 characters of its id | hm-types.ts `HostHolder.container` |
| A card's number: the driver's own index, for the figures and, through the card's identifier, for the holders | hm-nvidia.ts:34 and 88 (`index`), 103-108 and 595 (`--query-gpu=index,uuid`); "GPU 4" on the page is `namedCard`, `web/host-monitor-data.js`:1081 |
| A setting for the path of one file; its words speak of the pause file | `backend/settings-check.ts`:79 `FileSetting`, :447 `fixText` |

## 2. The contract with the host's helper

The helper is a program that root owns. The system starts it on a **unix socket**: no network, a group of its own on the
socket. **It is the host's, and DeckTerm is one client of it.** So the host's operator names the socket's place, for
example `/run/host-services/control.sock`, and DeckTerm learns it from a setting without a default (part 3). The helper
knows a list of services that root owns and acts on nothing else. Both sides agree this part in writing before either
builds against it. What DeckTerm builds first is the client and the stand-in.

### One exchange

The client connects, sends **one line** of JSON (at most 512 bytes, ended by a line feed), gets **one line** of JSON (at
most 64 KiB, ended by a line feed), and the helper closes. No second request on one connection.

```ts
export type HelperRequest =
  | { v: 1; verb: "list" }
  | { v: 1; verb: "status" | "preview"; name: string }
  | { v: 1; verb: "start" | "stop" | "restart"; name: string; preview: string };
```

`name` is `[a-z0-9][a-z0-9-]{0,39}` and must stand in the host's list. `preview` is 32 hexadecimal digits that the
helper itself gave out. There is no other field and no free text: a request with one more field is refused.

```json
{"v":1,"verb":"list"}
{"v":1,"verb":"preview","name":"chat-large"}
{"v":1,"verb":"start","name":"chat-large","preview":"6b1f0c9e2d7a4835b0c1d2e3f4a59687"}
```

**`list` is the one addition to the five verbs.** Without it the panel would need its own copy of the names, which would
differ from the host's sooner or later. It answers the status of every service at once, so the panel asks one question
per turn, however many services there are.

### The status of one service

```json
{
  "name": "chat-large", "revision": "9f2c41d07ab3",
  "engine": "vLLM", "model": "example-org/example-model-70b", "cards": [4], "container": "5f0c2a91be37",
  "states": {
    "definition": { "state": "should-run", "sinceMs": 1799999699000, "reason": null, "source": "definition", "confirmedAtMs": 1800000000000 },
    "instance":   { "state": "starting", "sinceMs": 1799999700000, "reason": null, "source": "unit", "confirmedAtMs": 1800000000000 },
    "model":      { "state": "loading", "sinceMs": 1799999712000, "reason": null, "source": "launcher", "confirmedAtMs": 1799999998000 },
    "intake":     { "state": "unknown", "sinceMs": null, "reason": null, "source": null, "confirmedAtMs": null }
  },
  "operations": [
    { "id": "6b1f0c9e2d7a4835b0c1d2e3f4a59687", "verb": "start", "state": "going", "beganAtMs": 1799999699000, "endedAtMs": null, "reason": null }
  ],
  "deciding": false
}
```

```ts
type Source = "definition" | "unit" | "launcher" | "engine" | "gateway" | "note" | "driver" | "record" | "helper";
type Told<S extends string> = {
  state: S | "unknown"; sinceMs: number | null; reason: Reason | null;
  source: Source | null;          // null only with "unknown"
  confirmedAtMs: number | null;   // null only with "unknown"
};
type Reason = "never-started" | "host-restarted" | "start-timeout" | "exited" | "out-of-memory" | "image-missing" | "model-missing"
  | "model-failed" | "stop-timeout" | "stopped" | "not-known";
type HelperOperation = {
  id: string;                     // the id of the preview it was begun with
  verb: "start" | "stop" | "restart"; state: "going" | "done" | "failed";
  beganAtMs: number; endedAtMs: number | null; reason: Reason | null;
};
export type HelperService = {
  name: string;
  revision: string;               // 12 hexadecimal digits: another one when the image, model, cards or settings are; not for a new state
  engine: string | null; model: string | null;
  cards: number[];                // the driver's index numbers; what the definition asks for
  container: string | null;       // the first 12 characters of the id, while there is an instance in one
  states: {
    definition: Told<"should-run" | "should-be-off" | "taken-out">;
    instance: Told<"starting" | "running" | "ending" | "ended" | "failed">;
    model: Told<"not-loaded" | "loading" | "ready" | "unloading" | "failed">;
    intake: Told<"off" | "on" | "finishing">;
  };
  operations: HelperOperation[];  // the newest two, the newest first
  deciding: boolean;              // a request for this service is being decided at this moment
};
```

- **Cards are the driver's index numbers**, here and in every ground and effect, the same that the measuring side's file
  names. The Monitor uses the same number today ("What is there today"), so the page joins by it and translates nothing.
  A definition of the host may name its cards by their unchanging identifiers; the helper answers the index of now.
- A service that was never started is `ended` with the reason `never-started`; that is no fifth state. One that ran
  until the host was restarted is `ended` with `host-restarted`, and `sinceMs` is null when nobody saw the end.
- **"Ready" is what the unit says**, the system's own entry for the service: what starts the engine waits for the
  engine's own sign and only then tells the system that it is up. The helper reads that state and asks no engine. Until
  then the instance is `starting`, and the model is `loading` only where the launcher says so, else not known.
- The intake is `unknown` until something stands in front of the engine that tells it.
- An operation is `done` when what it was for is confirmed: a start when the model is `ready`, a stop when the instance
  has ended **and its cards are given back**.
- All times are milliseconds of the host's clock, which is the clock of DeckTerm's server too.

### Who sets the definition's state

| State | Set by |
|---|---|
| `should-run` | a start or a restart through the helper, at the moment it is begun |
| `should-be-off` | a stop through the helper, at the moment it is begun |
| `taken-out` | the host's operator alone: maintenance, or a definition that is withdrawn |

- A request that is refused sets nothing. A start that is begun and then fails leaves `should-run`: it is still wanted,
  and that it failed needs a look. A stop that fails leaves `should-be-off` with an instance that may still be there.
- A stop of a service that is taken out ends it and leaves it `taken-out`. Only the host's operator puts it back.
- **After a restart of the host** a service can stand at `should-run` without an instance. In the first version nothing
  starts it. The page shows that as it is, and says why and what to do (part 5).
- **A stop without an instance** has one use: it takes back the wish. While the definition says `should-run` and nothing
  runs, after a restart of the host or a failure, a stop `begin`s, ends nothing and sets `should-be-off`. Without that
  nobody could say on the page "leave it off". When it is `should-be-off` already, a stop answers `nothing`.

### The answers

```json
{"v":1,"ok":true,"verb":"list","atMs":1800000000000,"services":[ ]}
{"v":1,"ok":true,"verb":"status","atMs":1800000000000,"service":{ }}
```

At most 32 services, by name. **An empty list is an answer**: nothing is defined to run here.

**A preview** answers all three decisions at once, so the request keeps its one verb and one name. "What would `start`
decide" is then the part `start` of it, and stop and restart have their preview too. Here of a service on cards 0 and 1
that is off, while the measuring side has them, on a host that has no marks yet (some grounds are left out):

```json
{
  "v": 1, "ok": true, "verb": "preview", "atMs": 1800000000000,
  "preview": { "id": "0d4e8a7b1c2f4356a9b8c7d6e5f40312", "validForMs": 60000 },
  "service": { },
  "decisions": {
    "start": {
      "would": "refuse",
      "grounds": [
        { "id": "not-running", "met": true, "source": "unit", "seenAtMs": 1800000000000, "cards": [], "text": null },
        { "id": "cards-note", "met": false, "source": "note", "seenAtMs": 1800000000000, "cards": [0, 1], "text": null },
        { "id": "measuring-note", "met": false, "source": "note", "seenAtMs": 1800000000000, "cards": [], "text": null },
        { "id": "cards-taken-for-it", "met": null, "source": "helper", "seenAtMs": 1800000000000, "cards": [0, 1], "text": "no exclusive mark exists yet" },
        { "id": "cards-idle", "met": null, "source": "driver", "seenAtMs": null, "cards": [0, 1], "text": null }
      ],
      "effect": { "cards": [0, 1], "endsRequests": null, "usualMs": 240000 }
    },
    "stop": { "would": "nothing", "grounds": [], "effect": { "cards": [], "endsRequests": null, "usualMs": null } },
    "restart": { "would": "nothing", "grounds": [], "effect": { "cards": [], "endsRequests": null, "usualMs": null } }
  }
}
```

```ts
export type HelperGround = {
  id: string; met: boolean | null; source: Source; seenAtMs: number | null;
  cards: number[]; text: string | null;
};
export type HelperDecision = {
  would: "begin" | "nothing" | "refuse"; grounds: HelperGround[];
  effect: { cards: number[]; endsRequests: number | null; usualMs: number | null };
};
```

- `would`: `begin`; `nothing`, as it is so already; or `refuse`.
- `met`: `true`, `false`, or `null`. **Null counts as not met.** A note that is missing, old or contradicts another one
  is null or false, never true.
- `seenAtMs` parts the two kinds of null: with a time it was looked at and could not be told; without one it was **not
  looked at, on purpose**. Every other ground has a time.
- `cards` of the effect: those a start takes, or a stop gives back. `endsRequests`: how many requests a stop would cut
  off; null is not known, never 0. `usualMs`: how long it usually takes; null when nobody knows.

**The grounds, in the order in which the helper looks.** The host decides which it has. These have words in DeckTerm:

| `id` | It is met when | Usual source | Start | Stop | Restart |
|---|---|---|---|---|---|
| `definition` | the definition is complete, and its image and model are on the server | definition | yes | | yes |
| `not-taken-out` | the service is not taken out | definition | yes | | yes |
| `not-running` | no instance of it is there | unit | yes | | |
| `service-there` | there is an instance that can be ended | unit | | while there is one to end | yes |
| `no-operation` | no other operation of it is going on | record | yes | but for a start or restart, whose place it takes | yes |
| `cards-note` | the measuring side's file that names taken cards is not there, for any card of the host | note | yes | **yes** | **yes** |
| `measuring-note` | the measuring side's note says that nothing of it runs | note | yes | **yes** | **yes** |
| `measuring-over` | every start the measuring side wrote down has its end, and the cards were given free | record | yes | **yes** | **yes** |
| `host-window` | the host's operator has no window of its own | record | yes | **yes** | **yes** |
| `cards-taken-for-it` | the marks of these cards are free, or this service has them already | helper | yes | | yes |
| `cards-idle` | the driver lists nobody on these cards and their memory is at its idle level | driver | yes, **last** | | |

- **While a measurement is on anywhere on the host, all three are refused**, a stop and a restart too, also for a
  service on other cards: a stop changes power and heat for the cards beside it. The emergency way is the host's own
  tools.
- **The driver is asked last, and only when every ground before it is met.** Else the decision is `refuse` on the notes
  alone, and `cards-idle` is `met: null`, source `driver`, `seenAtMs: null`.
- **Until there is a mark per card**, `cards-taken-for-it` is `met: null` with the host's text "no exclusive mark exists
  yet", and **every start is refused**. As it stands before the driver, no preview asks the driver either until then.

A `text` is a sentence of the host of at most 160 characters. With a ground of the table it is shown behind DeckTerm's
own words. A ground with another `id` is shown with its text alone; without one DeckTerm does not understand it, and
then no action is offered: nobody confirms what the page cannot show.

**An action** answers when it is **decided**, not when it is finished: loading a model takes minutes.

```json
{"v":1,"ok":true,"verb":"start","atMs":1800000004000,"result":"begun","repeated":false,"refusal":null,"decision":{ },"service":{ }}
{"v":1,"ok":true,"verb":"start","atMs":1800000004000,"result":"refused","repeated":false,"refusal":"grounds","decision":{ },"service":{ }}
```

`result` is `begun`, `nothing` or `refused`. `refusal` is `grounds` (one is not met now), `preview-changed`,
`preview-expired` or `preview-unknown`, else null. `decision` is the decision made now, in the shape of the preview.

**Errors**, with which nothing has changed:

```json
{"v":1,"ok":false,"error":"unknown-name","speaks":[1]}
```

`bad-request` · `unsupported-version` · `unknown-verb` · `unknown-name` · `not-allowed` (this caller) · `busy` (another
request for this name is being decided) · `internal`. `speaks` names the versions the helper knows. An error has no
text: a text could name a path.

### What the helper promises

Everything the page says rests on these. They are the core of the agreement.

1. **`list` and `status` are light.** They ask neither the cards' driver nor an engine. Readiness comes from whatever
   started the engine, not from a common probe: the health page of one known engine can make it generate a token.
2. **`preview` changes nothing; it asks the driver at most once, and never while any sign of a measurement is on.**
3. **A start takes the cards before it uses them**, by a **mark per card that everybody takes**: every measuring start,
   every window of the host's operator, and the helper. Looking at notes and then starting leaves a gap in which another
   can take the cards. The order: check every ground anew; compare with the preview; take the marks; look at the signs
   of a measurement once more; write the operation down; only then start. When a mark cannot be taken, or a sign has
   come, the marks just taken are given back and the start is refused. (Open point 1. Until the marks exist, every start
   is refused.)
4. **The marks stay** until the end of the instance is confirmed, also when the helper dies or the start fails. A mark
   whose holder died is cleared by whoever wrote it or by the host's operator by hand after a look, **never taken over
   by a program**. A helper that was started anew is the writer of those marks alone that its record on disk names with
   an operation. One that it finds without a record, from an end between the mark and the writing down, waits for the
   operator. A restart of the host clears them all, which is right: nothing runs then.
5. **An action is tied to its preview** (below), and one preview begins at most one operation.
6. **The operation is written down before anything is started or ended**, in a place that outlives the helper and a
   restart of the host.
7. **Nothing else starts these services, and the host makes that a fact**: their units are not enabled, have no
   automatic restart, and carry a condition that only the helper meets, right before a start. A start by hand that goes
   round the helper is skipped by the system itself.
8. **It limits itself**: 3 seconds for `list`, `status` and `preview`, 10 seconds to decide an action. A request that
   was not read whole does nothing.
9. **One operation per service at a time**, with one exception: a stop may take the place of a start or restart that
   goes on; that one then ends as `failed` with the reason `stopped`. Else a start that hangs could not be ended.
10. **No answer has** a command line, an environment, a key, a path, an address, a line of a log or a request's content.

### The mark

- **What there is today** is one file for the whole host. Making it fails when it is there, and a line in it names the
  cards. It means **"a measurement is on, the host keeps quiet"**, and other guards of the host read it so. A service
  that runs must not say that, so the helper cannot take this file.
- **What is proposed**: a mark per card, made so that only one can make it, taken by everybody in ascending order of the
  cards. Each names its holder and its **kind: measuring or serving**. The one file of today stays the sign "a
  measurement is on".
- That changes the measuring side's own tools, so it needs its yes and its work. The contract does not change with it:
  what a client sees is the ground `cards-taken-for-it`.

### What the helper writes down

Every preview and every action, in the host's own log: the caller, the name, the verb, the id, the decision and each
ground. **The caller is the process and unit that the socket itself names**; DeckTerm sends nothing for it and could not
claim to be another. Which person it was stands only in DeckTerm's audit row, and the preview's id joins the two. `list`
and `status` are only counted, or the log would fill at the pace of 15 seconds.

### The id of the preview

**Decided: the helper gives every preview an id, and an action must bring it.** The other way was to repeat the grounds
in the request. That would make the request long and free in form, and the helper would have to compare a text that the
caller wrote. An id says only "this one", and the helper compares with what it knows itself.

- The helper refuses with `preview-changed` when for this verb one of these is another than in the preview: the
  definition's revision, the instance, the cards, which grounds there are, or whether each is met. How many requests a
  stop would end is not compared: it changes all the time, and the page says as of when it was.
- It is valid for 60 seconds by the monotonic clock, which nobody sets. The helper judges this under its own lock,
  before it writes the operation down.
- **A helper that was started anew knows no earlier preview** and answers `preview-unknown`. So one helper must live
  from the preview to the press: one that is started for each connection would refuse every action. An id that stands
  with one of the two operations on record is still found there first.
- **It is what makes an action idempotent.** The same id again answers the same operation with `repeated: true` and
  begins nothing. This holds as long as that operation is one of the newest two; after that the id is long expired. So a
  request may be repeated without harm. A second start with a new preview answers `nothing`.
- **It makes a lost answer decidable.** Once an id has expired, and no operation has it, and `deciding` is false, it did
  not begin and never will.
- DeckTerm has a check of its own in front: it passes on only an id that it gave to this very person since its start.

### What the client does with a bad answer

Every request has one limit for all of it, connecting included: 5 seconds, 15 for an action. **Before connecting** the
client looks whether the place is a socket that root owns, itself and no link; anything else is `no-helper`, and nothing
is sent.

| What happens | State | The ledger | An action |
|---|---|---|---|
| Nothing at that place, or no socket of root's | `no-helper` | failed | certainly not sent |
| Nobody listens | `no-helper` | failed | certainly not sent |
| No permission, or the helper's error `not-allowed` | `not-allowed` | failed | certainly not begun |
| No answer in time | `no-answer` | failed | **outcome not known** |
| Closed before the line feed, or longer than 64 KiB | `not-understood` | failed | **outcome not known** |
| No JSON, a field that is missing or of another type, a contradiction (`begin` with a ground that is not met, or a result that does not follow from the decision beside it, but for a repeated one) | `not-understood` | failed | **outcome not known** |
| Another `v`, or `unsupported-version` | `other-version` | failed | outcome not known; with the error certainly not begun |
| Any other error, also one with a code that DeckTerm does not know | `helper-error` with its code | failed; `busy` and `unknown-name` whole | certainly not begun: with an error nothing has changed, whatever its word |
| A field more than the contract has | ignored | whole | as answered |
| A word for one of the four states, a source or a reason that DeckTerm does not know | that one is "not known" | whole | as answered |

A word by which the page would act is never guessed: with another word for a verb, an operation's state, a decision, a
result or a refusal the whole answer is not understood. The client reads up to the line feed and closes; what a helper
sends behind it in the same piece makes the answer not understood, and what would come later is not waited for.

A newer helper is thus never half understood: it either still speaks version 1, or nothing is told and nothing is
offered. **No request is ever sent again by itself.** What a lost answer leads to is in part 3.

### How often the helper is asked

Two new kinds in the ledger, with a new source `of: "helper"` (a table of its own on the page "What the Monitor reads"):

| Kind | One read is | Pace | Limit |
|---|---|---|---|
| `services` | one `list` or one `status` | with every third sample, and at least 15 s apart, as the groups; with every sample while an operation goes on or an outcome is open, for at most 30 minutes after it began | 5 s |
| `service-actions` | one preview or one action, after a press | none | 5 s; 15 s for an action |

Nobody who looks causes either: `services` goes by the sampler alone, `service-actions` by presses alone. The kinds are
then nineteen and their series 41.

**This is a new regular activity on the host, and it goes on while the measuring side measures.** Only the pause file
stops it, and a measurement does not always bring that file. The questions are light and ask no card, but the measuring
side hears of them, with the Monitor's other reads, **before** the setting is switched on.

**In the three lists of the host's pause:**

| Kind | Ended by the file | Held back | Goes on | By the switch |
|---|---|---|---|---|
| `services` | **yes** | no | no | goes on: it asks no card |
| `service-actions` | **yes** | no | no | **ended**: a preview can have the helper look at the cards |

**An action while the host pauses is refused, a stop too, and so is a preview.** "In force" promises a script that
DeckTerm starts nothing on the machine; a start would change the measurement, and a stop frees memory and power in the
middle of it. Whoever must stop a service then has the host's own tools, which need no DeckTerm. The same holds while
the file could not be checked or was not looked at yet. With the switch, a person can resume first; "paused" would else
not be true.

A request that is under way when the file is seen is let finish and is waited for: it keeps the pause from being in
force for up to 15 seconds. **An operation that has begun goes on in the pause**: it is the host's by then. Against a
measurement on the same cards stand the marks (promise 3), not the pause.

**A measurement without a pause file** pauses nothing in DeckTerm. The preview then still answers, without a look at the
cards, and the helper refuses all three actions by its own grounds.

## 3. The server's part

### The two settings

**`DECKTERM_HOST_SERVICES`** says what this part does, one of four words; `off` by default:

| Value | What it does |
|---|---|
| `off` | Nothing is asked, no route answers, the summary has no field for it. The page is as today. |
| `example` | The stand-in, in the same process. Only together with `DECKTERM_HOST_MONITOR=synthetic`. |
| `preview` | The host's helper is asked for its list and for previews. **No action is ever sent.** Only with `DECKTERM_HOST_MONITOR=auto` and with the socket's place. |
| `act` | As `preview`, and start, stop and restart are sent. Worth nothing before the marks exist (part 7). |

**`DECKTERM_HOST_SERVICES_SOCKET`** says where the host's helper listens: the absolute path of its socket, for example
`/run/host-services/control.sock`. **No default.** Unset or empty: there is no helper, and nothing is asked. The host's
operator names it.

The first is of the sort `choice` in `backend/settings-check.ts`, so another word stops the start with a plain sentence,
as for the other settings (`checkSetting`, `fixText`). The second is of the sort `file`, which has the right check
already (`isFilePath`: absolute, in its normal form) and never shows the value. **What changes there:** the fix of that
sort ends today with "or remove the line to have no pause file", for whatever setting. So `FileSetting` gets one field
more,

```ts
/** What it means to leave the line out, behind "or remove the line to". */
without: string;
```

with "have no pause file" for `DECKTERM_HOST_MONITOR_QUIET_FILE`, whose message stays the same to the letter, and "have
no helper for services" for this one; `fixText` writes the field in place of the fixed words. The problem's sentence, "…
is (value not shown), which is not the absolute path of one file.", fits both, as a socket is a file. `readFileSetting`
stays as it is.

**How the two sit together.** Pairs that do not fit stop the start, in `validateStartupConfig`
(`backend/startup-config.ts`), as errors:

- `preview` or `act` without a place: "DECKTERM_HOST_SERVICES is act, but DECKTERM_HOST_SERVICES_SOCKET names no socket:
  there is nobody to ask." Fix: "Write the path that the host's operator gave, or set DECKTERM_HOST_SERVICES to off."
  Whoever wrote `act` believes that it is on, so this is said and not taken for "off".
- A place longer than 107 bytes, which the system cannot connect to: "DECKTERM_HOST_SERVICES_SOCKET is longer than a
  socket's path can be (107 bytes)."
- `example` without the example monitor: "DECKTERM_HOST_SERVICES is example, but DECKTERM_HOST_MONITOR is not synthetic:
  example services would stand beside real cards." Fix: "Set DECKTERM_HOST_MONITOR to synthetic, or remove the line."
- `preview` or `act` without `auto`: "DECKTERM_HOST_SERVICES is act, but DECKTERM_HOST_MONITOR is not auto: real
  services need the monitor that counts what is read and that the host can pause." Fix: "Set DECKTERM_HOST_MONITOR to
  auto, or DECKTERM_HOST_SERVICES to off."

A place with `off` is fine: it is prepared and not used. With `example` it is not used either.

**Why the place may be a setting.** The helper is the host's, so the place is the host's to name. What protects is the
check that stays in the client: before every request the place must be a **socket that root owns**. Whoever can write
DeckTerm's settings acts as its account already and cannot make such a socket. A wrong line could at most name another
program's socket of root's: that gets the one harmless line of `list`, gives no answer of the contract, and is never
sent an action, as an action needs a preview first. The path stands in no answer, no log and no audit row. A test hands
its own place and its own owner to the client as options.

`preview` exists so that the host can try the whole way, with all its grounds, before one action is possible.

### The provider

```ts
/** Who answers: the stand-in, or the host's helper over its socket. Both answer text, which goes through one parser. */
export interface HostServicesProvider {
  readonly id: "example" | "socket";
  /** Never rejects. sent: false when it is certain that the helper did not get it. */
  ask(line: string, limitMs: number): Promise<
    { text: string } | { fault: "no-helper" | "not-allowed" | "no-answer" | "not-understood"; sent: boolean }
  >;
}
```

The example thus passes the same check as a real answer. The rest is one object, `createHostServices(…)`
(`host-services.ts`, new): what was told last, the open outcomes, the previews given out, the limits. **It has no timer
of its own.** `sampleHost` calls `services.sample(atMs)` behind `fileHolds()`, as for the groups; `dropOwnFigures()`
calls `services.drop()`; the ledger gets the reads from it. The monitor gets one new method, `pauseCause()`: `null`,
`"switch"`, `"file"`, `"unchecked"` or `"first-look"`.

### What is told

```ts
export type HostServicesState =
  | "ok" | "not-asked-yet" | "paused"      // paused: only by the file
  | "no-helper" | "not-allowed" | "no-answer" | "not-understood" | "other-version" | "helper-error";

/** In the summary: absent where the part is off, or on an older server. */
export type HostServicesSummary = {
  state: HostServicesState; atMs: number | null;     // the newest list that came
  defined: number | null; ready: number | null; needLook: number | null;   // null: not known now
};

/** GET /api/host/services */
export type HostServicesAnswer = {
  atMs: number; mode: "example" | "preview" | "act"; state: HostServicesState; code: string | null;
  failingSinceMs: number | null;
  toldAtMs: number | null;                           // the time of the list, by the helper
  list: HostService[] | null;                        // null: not known now; empty: nothing is defined
  may: { act: boolean; whyNot: null | "mode" | "role" };
};
/** GET /api/host/service?name=chat-large */
export type HostOneService = Omit<HostServicesAnswer, "list"> & {
  service: HostService | null;                       // null with state "ok": the host defines no such service
  trail: HostServiceAct[]; trailCut: boolean;        // the newest 20 acts, the newest first; cut: there may be older ones
};
/** What the helper told of it, with what DeckTerm adds. */
export type HostService = HelperService & {
  look: Array<"should-run" | "should-be-off" | "failed" | "model-failed" | "state-not-known">;   // empty while an operation goes on
  asked: { verb: HostServiceVerb; sinceMs: number } | null;   // an action whose outcome is not known yet
};
export type HostServiceVerb = "start" | "stop" | "restart";
export type HostServiceAct = {
  atMs: number; verb: HostServiceVerb;
  who: string | null;                                // null: not through this DeckTerm
  outcome: "going" | "done" | "failed" | "refused" | "not-begun" | "not-known"; reason: string | null;
  endedAtMs?: number | null;                         // when its outcome was written down; null or absent: not ended, or not known
  idle?: boolean;                                    // a stop that found no instance to end: it only took the wish back
};
```

A list older than three of its intervals counts as not known, by the rule of the other readers (`STALE_INTERVALS`).
After a failed request the last list stays until then, with its time.

Two questions can be under way side by side, and the later one may be answered first. Of two such answers the one that
the helper gave later holds, by its own time. When both have the same time, the one that tells more of the operations
holds: the end of one that goes on in the other, or a newer one that the other does not have yet. Else the answer to the
later question holds.

### The routes

They stand in a file of their own, `host-services-routes.ts`, which the server registers as it does the sign-in routes
(`registerOidcAuthRoutes`). All are JSON with `no-store`.

| Route | Answers | Asks the helper |
|---|---|---|
| `GET /api/host/services` | the list, from memory | never |
| `GET /api/host/service?name=` | one service and its trail | never |
| `POST /api/host/services/preview` `{"name"}` | the preview, checked, with `state` | once |
| `POST /api/host/services/act` `{"name","verb","preview"}` | the result | once |

```ts
export type HostServicePreview = {
  name: string; atMs: number; id: string; validForMs: number;
  service: HostService; decisions: Record<HostServiceVerb, HelperDecision>;
};
export type HostServiceResult =
  | { result: "begun" | "nothing"; repeated: boolean; service: HostService }          // 200
  | { result: "not-known"; service: HostService | null }                              // 202
  | { result: "refused"; reason: string; error: string; decision: HelperDecision | null };   // 409
```

**The refusals of DeckTerm itself**, in this order; for none of them is the helper asked:

| Status | `reason` | When |
|---|---|---|
| 404 | `off` | the monitor or this part is off, before anything else, as for the other routes |
| 401, 403 | as for `/api/host/quiet` | not signed in; may not read; may read and not act (`may_not_act`) |
| 400 | `invalid_name`, `invalid_verb`, `invalid_preview` | another form than in part 2, or one field too many |
| 429 | `rate_limited` | too often |
| 404 | `unknown_service` | not in the newest list; while no list is known it is 503 with the state as the reason |
| 403 | `not_switched_on` | an action with the setting `preview` |
| 409 | `preview_unknown` | an id that this person did not get here |
| 409 | `action_under_way` | an action: another one for this service has no outcome yet, but for a stop; a look: another person's look at this service is under way |
| 409 | `paused_by_host`, `paused_on_page` | a pause |
| 503 | `audit_unavailable` | the row before the action could not be written; or, but for a stop, the rows from before DeckTerm's start could not be read yet, so nobody knows whether an action of then is still open |

A person whose account is turned off is answered 403 by the server's early answer before these routes run, also where
the monitor or this part is off (`docs/plans/2026-12-26-turned-off-account.md`).

A fault of the client is 503 with its state as the reason, where it is certain that nothing was sent or begun; else the
answer is 202, "not known".

**One turn.** After the last thing that is awaited (who asks, and the body), the check of the pause, the audit row, the
count's begin and the send happen in one turn. So a look that sees the pause file finds either nothing or a read that is
open and is waited for.

### Who may read, who may act

- **Reading** is behind `hostMonitorAccess` (`backend/server.ts`), the decision of Setup, as every route of the Monitor.
- **An action and a preview need more.** `decideSetupAccess` lets anyone in under two modes: a development instance
  without sign-in, and the single-person tunnel. For reading that is fine; for a button that starts something real it is
  not. So a new function beside it, in `host-services-access.ts`:

```ts
/** Real services: an enabled owner or administrator who signed in, whatever the mode. Example services: whoever may read. */
export function decideServiceAct(
  facts: SetupAccessFacts,
  { isExample, isSignedIn }: { isExample: boolean; isSignedIn: boolean },
): SetupAccessDecision;
```

Whoever comes without a login can have a person too, even an owner: that person is then everybody who reaches the
server, so for a real service it counts as none.

That is the strictness of `requireRole(c, ["owner", "admin"], …)`, which guards the management of people, and it uses
the same facts (`setupAccessFacts`). **No new capability**: the capabilities of today are for terminals and folders and
are given per resource (`FoundationCapability` in `foundation-authorization.ts`), and nobody but an administrator is to
have this one. A grant for one service can come when a second kind of person needs it.

The page gets `may` with the answer and shows no button where it is false. The button is a courtesy; the route is the
gate. `may.act` is that decision for the person who asks, and `may.whyNot` says why it is false: `"role"` for a
person who signed in and is neither owner nor administrator, `"mode"` for whoever one of the two modes alone let in, or who has no login.
That only previews are switched on is told by `mode`, never by `may`: an owner under the setting `preview` gets
`may.act` true and buttons that only look.

### The audit

Resource type `host-service`, resource id the service's name. The rule is that of a change to files
(`beginPanelChange`): **the row is written before the change, and without it nothing is sent.**

| Action | When | Decision, reason | Data |
|---|---|---|---|
| `host.service.read` | a refused read | deny, as the access says | none |
| `host.service.preview` | a refused preview, by DeckTerm or by the helper, and one without a usable answer; also an action without a valid verb by a person who may not act | deny, the reason | none |
| `host.service.start`, `.stop`, `.restart` | refused by DeckTerm | deny, the reason | the verb |
| the same | before it is sent | allow, `change` | preview id, revision, cards, each ground's id with met or not, `example` |
| the same | it ended well | allow, `change_done` | preview id |
| the same | refused by the helper, not begun, or failed | allow, `change_failed` | preview id, the reason's word |
| the same | nobody can tell any more | allow, `change_unknown` | preview id |

An allowed preview writes no row: it changes nothing, it is counted in the ledger, and what it said stands in the row of
the action. The second row is needed here, other than for files, because the outcome comes minutes later. A row holds
words of fixed lists, ids and card positions, checked before writing; never the host's `text`. The helper writes its own
record of each preview and action, with the calling process and not the person; the preview's id is in both.

A refusal of the right always leaves a row: where the request names no valid verb, it is written as a refused preview,
because the right is the same for a look and for an action and every action begins with a look. When a look is sent
again after its end is written down, no other second row is written, whatever comes back: the end of the first press
stays. One that is sent again while its operation goes on is followed as the one operation that it began.

**The trail on the page** is read from these rows with `listAuditPage` (`services/audit-trail.ts`) by type and name,
joined with the helper's two operations by the preview's id. An operation without a row was not begun through this
DeckTerm, and is told as that. The table of audit rows has no index for this, so it is read once for a name and kept
until this process writes its next row of this part, whether the service or a route writes it. At most 200 rows are
read for the newest 20 acts: an act that ended has two rows, and a refused look has one that is no act. A look that was
sent twice is one act, with the time of its last press. "Cut" is said when 200 rows came or more than 20 acts were
found.

### Limits on how often

`createTerminalRateLimiter` (`services/terminal-rate-limiter.ts`), as for the answers to an agent's question: 10
previews a minute per person and 30 in all; 4 actions a minute per person and 8 in all. One preview per service at a
time: a second press gets the answer of the first when it is the same person's. Another person's look is answered 409
`action_under_way` meanwhile, not 429, which is only for too many presses. An action is never held back by somebody
else's look: it is sent, and the helper decides.

**A request from another site** is refused by what stands in front of every route: `browserRequestAllowed` wants a
trusted origin and, for a POST, the header `X-DeckTerm-Request`, which `web/api-client.js` sets and another site cannot.
Beside that an action needs an id that only an answer to this person had. The two GET routes cause nothing.

### An action whose answer never comes

1. The person gets "not known", at once and in those words. The service has `asked`, and its buttons are off but for a
   stop.
2. With every sample `status` of that service is asked, but not while the host pauses.
3. **An operation with this preview's id is there**: it began. From then on its state is told, and its end written down.
   What a list told of it while the answer was still awaited counts too, and an end that was told stays the end when an
   older answer comes after it.
4. **There is none, `deciding` is false, and 70 seconds have passed since the request was sent**: it did not begin and
   cannot any more (promises 5 and 6). This holds for a helper that was started anew too: it knows the operations on
   record and no preview from before. `change_failed`, "not begun".
   When the host defines the service no more, nobody can tell it: `change_unknown`, after the same time.
5. **There is none, but both operations are newer than the request**: `change_unknown`. This needs two others in the
   meantime.
6. While the helper gives no answer it stays "not known", however long.

DeckTerm never sends the action a second time, although it could without harm: a person decides after a new look.

### A restart of DeckTerm in the middle

The operation goes on: the helper has it. DeckTerm has forgotten its previews, so an old page's confirmation is refused
with `preview_unknown` and the person looks again. Whatever has a row `change` of the last 24 hours without a second row
is taken up as "outcome open" with the first list, and points 3 to 6 apply; the 70 seconds then count from the row's
time or from the start, whichever is later. What was sent since the start is not taken up, also while its second row
still waits to be written. A stop of the service waits for requests in flight as today, 5 seconds; an answer that comes
later is found by the same way.

### What needs a look

"Nothing needs a look" stands on every tab and would be false while a service that should run does not. So the watch
(`host-monitor-watch.ts`) gets one kind, `service-down`:

- **It holds** while the definition says "should run" and the instance has ended or failed, or the model has failed, for
  whatever reason.
- **Its subject** is `{ service: { name, part: "instance" | "model", reason } }`. The key (`keyOf`) takes the name
  alone, so another reason is the same concern, and the reason told is the newest. The sentence needs it, as the summary
  has no list of services.
- **It begins** with the second list in a row and **ends** with the first in which the model is ready or the definition
  is another one. A stop sets "should be off", so a service that a person stopped is none, without a rule of its own.
  After three lists without that service it is no longer followed.
- An operation that goes on and a state that is not known neither begin nor end it. No list during a pause: it stays
  open, as the others do.
- **After a restart of the host** every service that was wanted holds it, with the reason `host-restarted`, until
  somebody starts it or says by a stop that it stays off. That is meant: nothing starts it by itself.

## 4. The stand-in

`backend/services/host-services-example.ts`. **It runs in the same process, without a socket.** It takes the client's
line and gives a line, so everything but the transport is the same. The transport has a test of its own with a small
server on a socket in a temporary folder, which sends given bytes: whole, cut, late, too long, nothing.

**Two objects**, because the test of the race needs them apart:

- `ExampleHost` is what outlives the helper: the definitions with their state, the instances, the mark on each card with
  its holder and kind, the operations, the signs of the measuring side. `restart()` is a restart of the host: no
  instance, no mark, the definitions and operations as they were.
- `createExampleHelper({ host, now, steps })` is the helper. It keeps only the previews it gave. Killing it is making a
  new one over the same host, which knows none of them.

States move with the clock that is handed in and are worked out at each request; there is no timer.

| Example service | Cards | Definition | At the start | Shows |
|---|---|---|---|---|
| `chat-large` | 4 | should run | running, ready, takes requests | **a refused stop** and a refused restart while the example's measurement is on; between two of them a stop with requests that end, after which it is "should be off", and a restart |
| `embed-small` | 5 | should be off | never started | between two measurements a start that succeeds: 5 s starting, 40 s loading, ready, and "should run" from its beginning |
| `rerank-small` | 5 | should run | not running: the host was started anew | what needs a look, and why; a start that fails after 20 s; a stop that only says "leave it off"; beside `embed-small` marks that are taken for serving |
| `chat-next` | 0, 1 | should be off | never started | **a start that is always refused**: the measuring side keeps the marks of these cards, also between its runs |
| `chat-old` | 4 | taken out | never started | a refusal that no waiting changes |

A stop takes 10 s to finish the requests and 5 s to end. After a restart of DeckTerm the example begins anew.

**The example's measurement.** The example cards run a cycle of 20 minutes by the clock: from minute 3 to minute 16 its
runs hold the cards 0 to 3 (`LOAD_FROM_MS`, `COOL_FROM_MS` in `host-monitor-synthetic.ts`). In these 13 minutes the
stand-in has the signs of a measurement, and **every start, stop and restart is refused**, as on a real host. In the 7
minutes between, all of it works. So that nobody takes that for a fault, the stand-in's ground `cards-note` has a text:
"the example's measurement is over at 14:16 UTC". The example host has marks per card; that a host has none is shown by a
test and by a fixed answer in the browser, as with it nothing could be started in the example.

**The example cards.** Today the example has four, and `syntheticHolders` repeats its holders on any further card (by
the position modulo four). With example services there are six: 0 to 3 as today, **whose marks the measuring side keeps
all the time**, also between its example runs; 4 and 5 for the services. So an example service can never stand on a card
on which an example run begins. `createSyntheticGpuProvider` gets one option:

```ts
/** Cards behind the first four, which only services hold: who is on them, and what they read. */
services?: { cards: number; at: (atMs: number) => { holders: HostHolder[]; readings: Map<number, Partial<GpuReading>> } };
```

Without it nothing changes, for any test or picture of today. The holders have the engine, model and container of the
service, so they stand in the holders' table, on the tiles and in the record of runs by the ways that are there.

**How a test scripts it.** By the clock; by changing `ExampleHost` directly (a note that is missing, old or contradicts;
a holder without a note; no marks at all; a mark whose holder is gone; a card whose look fails; a definition that
changes between preview and action; a restart of the host); by `answer(line)`, which replaces one answer by any text or
by none; and by `steps`, a function that is called before each step of an action and may throw, which is the kill:

`lock` → `check` → `look-at-cards` → `mark` (one step per card, ascending) → `check-signs-again` → `write-down` →
`launch` → `answer`, and for the end `finish` → `end` → `confirm` → `give-back`. The stand-in counts its looks at the
cards, so a test can say that there was none.

## 5. The page

### The tab Services, today and then

Today it has the table "Who holds the cards" (a row per holder: its name leads to its run, its cards to theirs) and the
engines' chart. Both stay. **In front of them comes the part "Defined services".** The tab is offered when the summary
has `services` too (`tabsFor`), so also on a server without a card. It asks for `GET /api/host/services` when it is
shown and every 15 seconds, by the same rules as the runs; an answer comes from memory.

A holder that belongs to a service gets the service's name behind its own in the holders' table: "vLLM · service
chat-large". It is joined by the 12 characters of the container, not by the cards: two can hold one card. **Models as a
second view inside the tab** are not in this slice: without a read of what is on disk they would only repeat this table.

### The list

| Column | Content |
|---|---|
| Service | its name, a button that opens the detail |
| State | the four things in one line: "Should run · Running · Model ready · Takes requests" |
| Cards | the cards of the definition as "GPU 4", by the driver's index as everywhere in the Monitor, each a button to its detail |
| Model | the model, with the engine in front |
| Since | since when the instance is in this state |
| Look | what needs a look, or empty |

Above the rows one line: "Told by the host at 14:02:10." In the order of the host's list, which is by name. **The list
has no buttons that act.** They stand in the detail, where the state and the reason are in view, and where a thumb on a
phone does not meet them by accident.

### The detail of a service

Its line "Told by the host at 14:02:10." has the time of the newest thing in it: a service that is asked for by itself is
newer there than the list.

A panel in place of the tab's content, like that of a run: `?monitor=service&service=chat-large&from=services`.
`DETAIL_KINDS`, `parseAddress` and `writeAddress` (`web/host-monitor-detail.js`) learn the kind `service` with a name of
the contract's form. "Back", Escape, the scroll place and the focus on the row that was pressed work as for the other
details. A name of another form shows the tab; one that the host does not define says so. Its sections, always in this
order:

1. **State**: the four things, a line each, with since when, the source and when it was last confirmed.
2. **What can be done**: the buttons, or one sentence why there are none. A preview takes the place of this section.
3. **What it is**: engine, model, cards (each leads to its detail), the revision of the definition, and "Its run", which
   leads to the detail of the run while the Monitor sees its holder.
4. **What was done**: the trail, the newest first: when, what, by whom, how it ended.

**A preview has no address and is lost with a reload**: else opening an address would make the host look, perhaps at its
cards.

### From the button to the result

| Step | What is seen |
|---|---|
| 1. Press "Start…", "Stop…" or "Restart…" | "Asking the host what this would do." The host is asked once. |
| 2. The preview | heading, the effect, every ground with its mark, its source and its time; "Cancel", and below all of it the button that acts |
| 3. Press "Start chat-large now" | the button is off at once; "Asked for. The host is deciding." |
| 4. The result | in the same place, and the state above follows with the lists |

- **The button of step 3 is there only when** `would` is `begin`, every ground is met, everything in the preview has
  words, and the setting is `act` or `example`. The page does not judge a ground: it shows what the host said, and the
  host decides again.
- **After 55 seconds** the button goes and "Look again" takes its place, so that nobody presses on an old picture. 5
  seconds are left for the way. They count from the moment the look was asked for, so that the way of its answer is in
  them.
- **In its first 500 milliseconds** the button of a new preview is off: a quick second tap on the button before it,
  which not every browser tells as a double click, cannot land on it. A timer only enables it and never sends anything.
  A limit: the time counts from the first drawing of the preview, so a button that appears in an open preview only later,
  because the right or the setting changed, takes a press at once.
- The keyboard goes to the heading of the preview and never to the button that acts. Enter on a button that was held
  from step 1 does nothing (`event.repeat`). Escape is "Cancel".
- **Which buttons there are:** start while no instance is there; stop and restart while one is; "Stop…" also without an
  instance while the definition says "should run"; all three while that is not known, as the preview says it. While an
  operation goes on: only "Stop…", and not while a stop goes on.
- When the detail was left before the answer came, the answer is told once by the toast service: "chat-large: start
  asked for, the host has begun it", with the action "Show". Nothing else of this part makes a toast.

### Every sentence

All words stand in one pure file, `web/host-services.js`. {name}, {time} and the like are filled in; a time is of the
server's clock, written as elsewhere in the Monitor.

**The four things**

| Thing, state | In the list | In the detail |
|---|---|---|
| definition: should-run | Should run | It should run, since {time}. |
| should-be-off | Should be off | It should be off, since {time}, until somebody starts it. |
| taken-out | Taken out | The host's operator has taken this service out: it cannot be started, and only the operator puts it back. |
| unknown | Definition not known | Whether it should run is not known. |
| instance: starting | Starting | Starting since {time}. |
| running | Running | Running since {time}. |
| ending | Ending | Ending since {time}. |
| ended | Ended | Ended at {time}. |
| ended, never-started | Not started | It was not started since the host keeps a record. |
| ended, host-restarted | Not running | Not running since the host was started anew. |
| failed | Failed | Failed at {time}: {reason}. |
| unknown | Instance not known | Whether it runs is not known. |
| model: not-loaded | No model loaded | No model is loaded. |
| loading | Model loading | The model is being loaded since {time}. |
| ready | Model ready | The model is ready since {time}. |
| unloading | Model unloading | The model is being unloaded. |
| failed | Model failed | The model could not be loaded: {reason}. |
| unknown | Model not known | Whether the model is loaded is not known. |
| intake: off | Takes no requests | It takes no requests. |
| on | Takes requests | It takes requests. |
| finishing | Finishing requests | It takes no new requests and finishes those it has. |
| unknown | Intake not known | Nothing on this server tells whether requests reach it. |

Without a time the part with "since" is left out. Behind each in the detail: "{source}, confirmed {time}", or "Nothing
confirms it". The sources: "the definition", "what starts it", "the engine", "the gateway", "a note", "the cards'
driver", "the host's record", "the host's helper"; `unit` and `launcher` are both "what starts it".

**The reasons**: host-restarted "the host was started anew" · start-timeout "it did not get ready in time" · exited "its
program ended by itself" · out-of-memory "there was not enough memory" · image-missing "its image is not on the server"
· model-missing "its model is not on the server" · model-failed "the model could not be loaded" · stop-timeout "it did
not end in time" · stopped "it was stopped before it was ready" · not-known and any other word "the reason is not
known".

**What needs a look**

| `look` | In the list | In the detail and on Events |
|---|---|---|
| should-run, after a restart of the host | Should run, but does not | chat-large should run and does not: the host was started anew, and nothing starts it by itself. Start it under Services, or stop it there to leave it off |
| should-run, ended for another reason | Should run, but does not | chat-large should run and does not: {reason}. Nothing starts it by itself. Start it under Services, or stop it there to leave it off |
| failed | Failed | chat-large should run and has failed: {reason}. Nothing starts it again by itself |
| model-failed | Model failed | chat-large should run, but its model could not be loaded: {reason} |
| should-be-off | Runs, but should be off | (Services only) It should be off and still runs. A stop did not finish, or it was started past the host's helper. |
| state-not-known | State not known | (Services only) The host cannot tell the state of this service. |

The first four are the watch's kind `service-down`, and the sentence leads to the part "Defined services". Behind the
first two, in the detail: "While a measurement is on, the host refuses both."

A stop that a person asked for leaves nothing that needs a look: "Stopped at {time} by {who}. It stays off until
somebody starts it." A concern that is over: "chat-large should have run and did not". In a pause by the file: the words
for the past with " · not read while the host pauses", as the others.

**The preview: heading and effect**

| | Start | Stop | Restart |
|---|---|---|---|
| Heading | What a start of {name} would do | What a stop of {name} would do | What a restart of {name} would do |
| begin | It would take {GPU 4} and load {model}. From then on it counts as "should run". | It would end {name} and give {GPU 4} back. It will stay off until somebody starts it. | It would end {name} and start it again. It keeps {GPU 4} meanwhile. |
| begin, without an instance | | It does not run. It would only be noted that it stays off until somebody starts it. | |
| begin, taken out | | It would end {name} and give {GPU 4} back. It stays taken out. | |
| nothing | It runs already. Nothing would change. | It does not run. Nothing would change. | It does not run, so there is nothing to restart. |
| refuse | It would be refused. {2} of {8} conditions are not met{, and 1 was not looked at}: | the same | the same |
| Button | Start {name} now | Stop {name} now | Restart {name} now |

- `usualMs`: "It is usually ready after about {4 min}." Null: "How long it takes is not known."
- `endsRequests` of a stop or restart: 0 "No request was running at {time}." · 3 "3 requests were running at {time} and
  would be cut off if they are not finished in time." · null "Whether requests are running is not known. They may be cut
  off."
- Refused with a sign of a measurement among the grounds, above them: "A measurement is on. Until it is over the host
  starts, stops and restarts no service, on any card. In an emergency the host's own tools can."
- A start that is refused because the host has no marks (`cards-taken-for-it` is null), above the grounds: "**This
  server cannot start any service yet.** It has no mark that keeps a measurement and a service off each other's cards,
  and until it has one the host refuses every start. That is a state of the server and no fault of {name}."
- Below all: "The host looks at all of this again when you press." With the setting `preview`: "Starting, stopping and
  restarting are not switched on here: this is only a look." With example data: "This is example data. Nothing on this
  server is started or stopped."

**The grounds**, in the host's order. Each line begins with "Met", "Not met", "Not known" or "Not looked at", as a word
and a mark, never by colour alone. The last two count as not met.

| `id` | Met | Not met | Not known (counts as not met) |
|---|---|---|---|
| definition | The definition is complete. | The definition is not complete, or its image or model is missing. | Whether the definition is complete could not be checked. |
| not-taken-out | It is not taken out. | The host has taken it out. | Whether it is taken out is not known. |
| not-running | No instance of it is there. | An instance of it is there. | Whether an instance is there is not known. |
| no-operation | Nothing else is being done with it. (a stop in the middle of another operation: "A {start} of it is going on since {time}. The stop would end that too.") | A {start} of it is going on since {time}. | Whether something is being done with it is not known. |
| cards-note | No card of this server is taken for a measurement. | {GPU 0, GPU 1} are taken for a measurement. | Whether cards are taken for a measurement could not be read. |
| measuring-note | The measuring side says that nothing of it runs. | The measuring side says that it is running something. | What the measuring side says could not be read, or is too old. |
| measuring-over | Every measurement that began is over, and the cards were given free. | A measurement began and is not told as over, or the cards were not given free. | Whether the last measurement is over is not known. |
| host-window | The host's operator has no window now. | The host's operator has a window now. | Whether the host's operator has a window is not known. |
| cards-taken-for-it | The cards can be taken for it. | {GPU 5} are taken by somebody else. | The host cannot take the cards for a service. |
| cards-idle | {GPU 4} are free by the driver's own list. | Somebody holds {GPU 4}. | The cards were asked and gave no usable answer. |
| cards-idle, not looked at (no time) | | | "Not looked at: The cards were left alone on purpose. The host asks them only when nothing else stands against it, and never while a measurement is on." |
| another ground without a time | | | "Not looked at: The host left this out on purpose, as the start is refused already." |
| service-there | There is an instance to end. | There is no instance to end. | Whether there is an instance is not known. |
| one of these with a text | behind the sentence: "The host says: {text}" | the same | the same |
| another, with a text | {text} (in the host's words) | the same | the same |
| another, without | | "The host has a condition that this DeckTerm does not know ({id}). Nothing can be started from here until DeckTerm knows it." | |

Behind each that was looked at: "{source}, seen {time}".

**The result of a press**

| Case | Text |
|---|---|
| begun | "The host has begun it." Then the state above: "Starting since …". |
| begun, repeated | "The host had begun it already with this same look." |
| nothing | "Nothing had to be done: it is so already." |
| refused, grounds | "Refused: something changed since you looked. Nothing was started." with the grounds of now and "Look again". A stop: "Nothing was stopped." |
| refused, preview-changed | "Refused: it is not any more what you looked at. Look again before you decide." |
| refused, preview-expired | "This look is older than a minute. Look again." |
| refused, preview-unknown (by the helper) | "The host's helper was started anew since you looked and does not know this look any more. Nothing was changed. Look again." |
| `preview_unknown` (by DeckTerm) | "DeckTerm does not know this look: it was started anew since, or the look was somebody else's. Nothing was sent. Look again." |
| busy; `action_under_way` | "Something is being decided for this service right now. Try again in a few seconds." |
| not known (202) | "The host gave no answer. Whether it began is not known yet. DeckTerm asks for the state and says it here. Do not press again." |
| … resolved: began | "It had begun, at {time}." |
| … resolved: not begun, or refused | "It did not begin. Nothing was started or ended." |
| … resolved: done, without its operation | "It is done. Look at its state above." |
| … resolved: failed, without its operation | "It failed. Look at its state above." |
| no answer at all, and no trace 70 seconds after the press | "It did not begin. Nothing was started or ended." |
| … cannot be told, also where after 70 seconds the trail is cut or could not be read | "Whether it began can no longer be told. Look at its state above." |
| done: start, stop, restart | "It got ready at {time}." · "Ended at {time}. {GPU 4} given back. It stays off until somebody starts it." (without an instance: "Noted: it stays off until somebody starts it.") · "Restarted. It got ready at {time}." |
| failed | "The start failed at {time}: {reason}." (stop, restart likewise). For a stop also: "Its cards may still be in use." |

**No trace** means: an answer about the service that came at least 70 seconds after the press has no operation of it, no
`asked`, and no row with the id of its look, and the trail reaches back to the look. That is safe to
say: DeckTerm writes its row before it sends anything to the host, and a preview is of no use after 60 seconds, so a
request that still arrives later is refused. Before that the sentence of "not known" stays. Where the trail is cut or
could not be read, it cannot be told, until a later trail can tell it. A limit: the 70 seconds go by the longer of the page's two clocks, so when the computer's clock is
set forward just after a lost press, the sentence can come too early; no action follows from it.

**Why there is no button, or why DeckTerm refuses**

| Case | Text |
|---|---|
| may read, may not act | "You can see the services here. Only an owner or administrator who signed in can start or stop them." |
| setting `preview` | "Starting and stopping are not switched on here. You can look at what would happen." |
| pause by the file | "The host pauses DeckTerm. Nothing can be started, stopped or looked up until the pause is over. The host's own tools still work." |
| … not checked | "The pause file could not be checked, so nothing can be started, stopped or looked up now." |
| … not looked at yet | "DeckTerm has just started and is looking whether the host pauses. Try again in a few seconds." |
| pause by the switch | "GPU sampling is paused on this page. A look can make the host ask the cards, so resume first." |
| an operation goes on | "A {start} is going on since {time}." |
| an outcome is open | "The outcome of the last {start} is not known yet." |
| taken out | "The host has taken this service out." |
| too often | "Too many looks in a minute. Wait a moment." · "Too many actions in a minute. Wait a moment." |
| audit row | "Nothing was sent, because the audit trail could not be read or written. Try again." |
| the part was switched off since | "The services are switched off on this server. Nothing was sent." |
| 403 without a reason that is known here | the server's own words; without any, the sentence of the first row |

**In place of the list**

| State | Text |
|---|---|
| nothing defined | "Nothing is defined to run here yet: the host's operator keeps the list of services, and it is empty. What holds the cards now stands below." On a server without cards the last sentence is left out. |
| not asked yet | "The host was not asked yet." |
| no-helper | "The host's helper is not there, or not where DeckTerm was told to look, so nothing is known of the services. DeckTerm asks again every 15 seconds." |
| not-allowed | "DeckTerm may not ask the host's helper. The host's operator gives it that right." |
| no-answer | "The host's helper gave no answer in time." |
| not-understood | "The host's helper answered something that DeckTerm does not understand." |
| other-version | "The host's helper speaks another version than this DeckTerm. One of the two has to be updated." |
| helper-error | "The host's helper reports a fault ({code})." |
| … with an older list | "Last told at {time}. " in front, and the rows stay, muted, for three intervals; then only the sentence |
| pause by the file | "The services are not read while the host pauses." (not checked: "until the pause file can be checked") |
| no list for the detail's name | "The host defines no service with this name." |

**The trail**: "Start by {who}, done after 47 s" · "Start by {who}, failed: {reason}" · "Stop by {who}, refused: {first
ground that was not met}" · "Start by {who}, did not begin" · "Start by {who}, outcome not known" · "Start, not through
this DeckTerm, …". A stop without an instance: "Left off by {who}". A change of the definition by the host's operator is
no act of the trail: the State section tells it with its time. Empty: "Nothing was done with it through this DeckTerm."
Cut: "Older ones stand in Settings, Audit trail."

### Pauses, other servers, phones

| Case | What is shown |
|---|---|
| Pause by the file | the part stays with the one sentence, no rows; an open detail keeps its heading, its trail and that sentence; a preview that is open is closed. An answer that is under way is still told. |
| Pause by the switch | the list goes on, as it reads no card; the holders below are not known, as today; no buttons |
| A measurement without a pause | all is shown as usual, as nothing here reads a card; a preview says that and why everything is refused |
| Part switched off, or an older server | the summary has no `services`: the tab is as today, its address leads to the tab, nothing is asked |
| 404 of the route | asked once, and the part goes until the page is loaded anew, as with the runs |
| An older page with a newer server | ignores the field; a new kind of read has no row there |
| A server without cards | the part is there where services are defined, without the holders |

**On a phone** the list is a card per service: the name and what needs a look in the first line, the four things below
each other, then cards and model. The preview fills the sheet and scrolls; its button stands at the end, behind every
ground, over the whole width and at least 44 pixels high, "Cancel" above it with a gap. Nothing scrolls sideways at 320
pixels.

### Other words on the page

- **What the Monitor reads**: the table "Asks the host's helper" with "The state of the services that the host defines"
  (every 15 s; more often while one is being started or stopped) and "Looks and actions for a service" (only when
  somebody presses). The sentence of what is not read in the host's pause names the first. "Not counted: what a person
  starts by a click" gets ", but for its questions to DeckTerm's own terminal server and to the host's helper, which are
  counted above". A run's sentence counts both with the Monitor's own.
- **`web/audit-trail.js`** gets "Start a service", "Stop a service", "Restart a service", "Look at a service", "Read the
  services", the resource "Service", and the reasons "Done", "Did not happen", "Outcome not known".
  The Monitor's two older actions have no words there yet and get them with this: "Read the host monitor" (`host.read`)
  and "Pause or resume GPU sampling" (`host.quiet`), with the resource "Host monitor".
- **`web/access-denied.test.js`**: every refusal reason of the four routes is a stated exception there, as the pause's
  is: the Services part tells them in its own words (the tables above), not the general notice.
- **`web/feature-guide.js`**, one line per new action (each under its limit of 110 characters):

| Key | Line |
|---|---|
| `monitor-services` | What the host defines to run here, the state of each service, and what would start, stop or restart it |
| `service-start` | Shows first what a start would do and what stands against it; only then can you start the service |
| `service-stop` | Shows first what a stop would end; only then can you stop the service and give its cards back |
| `service-restart` | Shows first what a restart would end and start again; the service keeps its cards meanwhile |

They are the tooltips of the part's heading and of the three buttons.

## 6. Cards

**A running service is a holder like any other.** The driver lists it, so it stands in the holders' table, on its cards'
tiles, in the line on top and in the record of runs, by the ways that exist, and with nothing read anew. DeckTerm adds
only the service's name, joined by the container. When the two sources differ, both are told: "Running" by the helper,
and "Nobody is listed on GPU 4" by the driver. Neither is corrected by the other.

**One number for a card.** The Monitor's figures and its list of holders use the driver's index, a service's cards are
the same index, and so are the numbers in the measuring side's file. So a service's cards lead to the Monitor's cards
without a table between them. When cards are moved or one is missing after a restart of the host, the driver counts
anew, and both follow it; the history under a number then goes on with another card, as the Monitor's limits say today.

**The other direction is the host's**: the marks on the cards, with the kind "serving", say to the measuring side that a
service has them (promise 3). The file of today cannot say it, as it means that a measurement is on. DeckTerm writes
neither.

**What the panel never offers**

- taking cards from a measurement, ending or restarting one, or asking for its cards;
- anything on a container, process or unit that is not in the host's list, also when it stands in the holders' table;
- "force", "anyway", or a way round a ground that is not met, also for a stop during a measurement;
- clearing a mark that somebody left;
- an action by a rule, a timer or another program: every one has a person, a preview and a press;
- giving cards of a service to a measurement. That is an action of its own (stop, a time limit, start again), and its
  rule is agreed between the host's operator and the measuring side before it is designed.

**Room for a second kind of target.** The reset of a card that hangs may come later. The contract has the room without a
change of what is there: a card would be an entry with a name of its own (`gpu-2`) in an answer of its own kind (a verb
`targets` in a version 2), a preview with the same form of grounds ("nobody holds it", "the measuring side has given it
free"), an id, one action verb, and the same operation. On the page the detail of a card has room for the section "What
can be done", drawn by the same function as that of a service. So the functions for a preview, a ground and a result
take no service, but a name and words. More is not built for it.

## 7. What cannot be told, and what is not built

**Limits**

- **There is nothing real to control yet.** Which services there are, with which model and on which cards, is not
  defined, and the helper is not built. Until both are there, only the example can be started.
- **`act` is worth nothing before the marks exist.** The host then refuses every start, so there is nothing to stop or
  to restart either. `preview` shows the same without the risk. So `act` is not set before.
- **While a measurement is on, no service can be started, stopped or restarted from here**, however long it lasts and
  whatever cards it uses. In an emergency only the host's own tools help.
- **A start just before a measurement goes on into it.** The helper looks at the signs twice, not for as long as the
  model loads. The marks keep the two off each other's cards; the heat and the power beside them are not kept apart.
- **After a restart of the host nothing comes back by itself.** Each service that was wanted stands under what needs a
  look until a person starts it or leaves it off.
- **DeckTerm asks the helper also while others measure**, every 15 seconds. It is light and asks no card, but it is an
  activity on the host that was not there before.
- **The race is proven on the stand-in alone.** The tests show that DeckTerm and a helper of this contract never give a
  card to two. On a real server that holds only when everybody takes the marks (open point 1). A mark protects only from
  those who ask it.
- **The gate of DeckTerm is not the only way to the socket.** The right to it belongs to the account of the service.
  Programs that DeckTerm starts under that account, terminals among them, have it too, and can ask the helper without a
  preview on the page and without DeckTerm's audit row. What holds for them are the helper's own checks and its record,
  which names the calling process. Where that account has all rights on the host anyway, the socket gives it nothing
  new. Where several people work under it, `act` stays off until each has an account of their own. A measuring side with
  an account of its own never gets the right, and the host can narrow it further to DeckTerm's own unit: DeckTerm then
  sees nothing new, as "not allowed" is there already.
- A state is as old as its confirmation: up to 15 seconds in rest, up to 5 while something goes on; with a longer sample
  interval it is that interval.
- After an answer that never came it takes up to 70 seconds, longer in a pause, until the page can say that nothing
  began.
- The pause file is seen up to 5 seconds late (7 when a look hangs). An action that is pressed in that time is sent, and
  the helper's own grounds decide.
- An operation that began before a pause goes on in it. DeckTerm neither ends it nor tells of it meanwhile.
- When DeckTerm gives a request up, it closes its end. Whether the helper stopped working on it is only the helper's
  promise (promise 8).
- A service that should be off and still runs is marked on the tab Services alone, not by what needs a look on top.
- "Ready" means what the source calls so. That answers are good, or come at all, is not said.
- Whether requests reach a service, and how many a stop would cut off, is not known without something in front of the
  engine that tells it.
- The engine's own figures stand where they stand today, only where engines are read. They are not mixed into the four
  states.
- A service that runs as a plain process has no container to join by: its row then has no way to its run.
- Runs of a service stand in the record of runs, and "Runs compared" can list them beside those of a measurement with
  the same model, as any run without a record of its own today.
- The trail shows what went through this DeckTerm and the helper's newest two operations. What the host's operator did
  before that by hand is in the host's own record.

**Not built**

- A way to define, change or remove a service, to choose another model, image, card or setting, or to download a model.
- Taking one instance out of the intake, two instances of one service, a gateway.
- Logs, a shell, a command, an environment or a command line of a service, not even its end after a failure.
- A schedule, a queue ("start when the cards are free"), a repeat after a failure, an action by a rule, several servers.
- A start with the host, and a rule which services come back after a restart of it.
- A measuring window as an object, a way to ask for one, the reset of a card, giving cards of a service to a
  measurement.
- A list of the models on disk; a push message when a service fails; an entry in the command palette for an action.

## 8. The tests

Nothing here reads the machine it runs on, a card, a container runtime or a real helper: a clock of the test's own, the
stand-in, a small server on a socket in a temporary folder. The four that must not be missing are marked **(a)** to
**(d)**.

**`backend/services/host-services-contract.test.ts` (new).** Every example of part 2, word for word; each field missing,
of another type, too long, one too many; every contradiction; words that are not known; another version; a ground with a
text, without one, with control characters in it. An empty list. A ground with `met` null and no time is "not looked
at", with a time "could not be told". No request can be built with another field, another name or no preview's id.

**`backend/services/host-services-socket.test.ts` (new).** Each row of the table of bad answers, with real bytes: whole,
in single bytes, cut before the line feed, too long, nothing until the limit, nobody listening, nothing there, a file in
its place, a link in its place, a socket of another owner, one that may not be opened (a stand-in for the look). A place
of 107 bytes and one of 108. For each: the state, `sent`, and that the connection is closed and no second one is made.

**`backend/services/host-services-example.test.ts` (new).** Each example service through its life by the clock; each
ground met, not met, not known, not looked at; an id used twice, expired, of another service; a definition that changed
in between; a stop in the middle of a start.

- **The order of looking.** The stand-in counts its looks at the cards: 0 for a preview with any one sign of a
  measurement, 0 without marks, 0 for a stop, exactly 1 when all before it is met. Every ground is in the answer all the
  same.
- **A measurement anywhere.** For each of its signs, on a card that the service does not have: start, stop and restart
  are refused, and nothing changed.
- **Without marks** every start is refused with `cards-taken-for-it` not known. **A mark that is left** by a holder that
  died still refuses, and no call clears it.
- **A sign of a measurement that appears between the marks and the launch**: nothing is launched and the marks are given
  back.
- **What is wanted.** A start that begins sets "should run", also when it then fails; a stop that begins sets "should be
  off", also when it fails or finds no instance; a refusal sets nothing; "taken out" stays through a stop.
- **The host started anew**: no instance, no mark, "should run" as before, the reason `host-restarted`, and nothing
  starts within an hour of the clock.
- **The helper started anew**: an id of before is `preview-unknown`, but one that is on record with an operation is
  answered as begun.
- **(a) The race.** An example host with two cards that both want, each with its mark. One side is a start through the
  helper, the other a take by the measuring side; both take the marks by exclusive create, the lowest number first, and
  give back what they have when one is taken. Every order of their steps is played, and in each order the helper is
  killed before every step and made anew over the same host, also twice. After every single step: **no card has two that
  use it, none is used without a mark, and at the end nobody waits for the other.** After a kill the marks stay; the
  helper made anew gives back only those that its record names, and one without a record stays until the test plays the
  operator. The same for a restart, a stop, and two starts of two services that want one card. To prove that the test
  can fail, one variant checks first and marks afterwards, and the test must find it.

**`backend/services/host-services.test.ts` (new).** The pace in rest and while something goes on, its end after 30
minutes; the list that gets old; every fault; the 70 seconds; an operation that shows up, does not, was overtaken; a
restart with an open row, for both outcomes; the pause coming before, in the turn of, and after the send; the trail.

- **(b) The count of reads.** An hour of the test's clock with a start in it, with 0, 1 and 10 viewers who ask every GET
  route and change tabs. The stand-in's own count of requests and the ledger's are the same in all three. The existing
  test of this kind gets the two routes too.
- **(c) No action without a preview of the same grounds.** Through the service and through the stand-in: no id; an
  invented one; another person's; another service's; an expired one; and for each ground, the revision, the instance and
  the cards: changed between preview and press, in both directions. No operation begins in any of them, and the text
  says why.

**`backend/services/host-services-access.test.ts` (new).** The table of who may act: owner, administrator, member,
disabled, no person, identity conflict, no owner yet, in each of the modes, for example and real services.

**`backend/host-services-api.test.ts` (new, a run of its own, as it needs the foundation state).** Every status of the
refusals and its audit row; the row before the send, and that nothing is sent when it cannot be written; the second row;
no text of the host, no path and no key in a row or an answer; too many presses; a POST without the header and from
another origin; the setting off.

- **(d) May read, may not act.** In the single-person tunnel mode without an owner, and as a development instance: the
  list is answered with `may.act` false, a preview and an action of a real service are refused with 403 and a row, and
  the stand-in got nothing. The same person may use the example.

**Changed test files.** `settings-check.test.ts` and `startup-config.test.ts`: the four words, the place, and each pair
that stops the start; the sentence for the pause file stays the same to the letter. `host-monitor-reads.test.ts`:
nineteen kinds, 41 series. `host-monitor.test.ts`: each kind in exactly the lists of part 2; a preview that is open
keeps both pauses from being in force, a list only the file's; no request in an hour of a pause; the summary without the
part is as today, to the field. `host-monitor-watch.test.ts`: the new kind through begin, end, stop, pause and restart;
a reason that changes makes no second concern; a restart of the host shows it until a start or a stop.
`host-monitor-synthetic.test.ts`: without the option every figure as today; with it six cards, and never a service and
an example run on one card.

**The page's words** (`web/host-services.test.js`, new): every row of every table in part 5; "Not looked at" apart from
"Not known"; the sentence of a server without marks; no text with "null", "undefined" or a 0 for what is not known; the
button that acts for every combination of `would`, grounds, words, setting and age. `host-monitor-detail.test.js`,
`-tabs.test.js`, `-data.test.js`, `-reads.test.js`, `audit-trail.test.js` and `feature-guide.test.js` get their part.

**The view** (`web/host-monitor-view.test.js`): what is asked with the tab open, closed and hidden; one press is one
request; no request to act by any single press, key that is held or double click; a late answer after Back; a preview
that gets old, and one that a pause closes; focus and Escape; an older server is asked nothing.

**The browser, with fixed answers** (`tests/host-monitor-services.spec.ts`, new): the list with none, one and five
services; a detail and its address after a reload; start from the press to "Ready"; a refusal; a refusal by a
measurement with "Not looked at"; a host without marks; a lost answer; a person who may only look; both pauses; all of
it at desktop width and at 320 pixels, by mouse and by keyboard.

**Seen once by hand** on an instance of its own with example data, when the machine is free: each of the five example
services.

## 9. How to build it

Six parts, no file in two hands. Where nothing can be run while somebody measures, each can be written and read alone
against the types.

| Part | Files | Must not touch |
|---|---|---|
| **1. The contract** | new: `backend/services/host-services-types.ts` (all shapes of parts 2 and 3), `host-services-contract.ts`, `host-services-socket.ts`, `backend/test-support/host-services-socket.ts`; two tests | any file that is there |
| **2. The stand-in** | new: `host-services-example.ts` with its test; `host-monitor-synthetic.ts` with its test | `host-monitor.ts` |
| **3. The service and its routes** | new: `host-services.ts`, `host-services-access.ts`, `host-services-routes.ts`; three tests | `backend/server.ts` |
| **4. The Monitor and the server** | `host-monitor.ts`, `-types.ts`, `-reads.ts`, `-watch.ts`; `settings-check.ts`, `startup-config.ts`, `backend/server.ts` (makes the service, registers the routes); their tests | `web/`, all new files |
| **5. The words** | new: `web/host-services.js`; `web/host-monitor-detail.js`, `-tabs.js`, `-data.js`, `-reads.js`, `web/audit-trail.js`, `web/feature-guide.js`; their tests; `web/access-denied.test.js` (the stated exceptions) | the view, `backend/` |
| **6. The view** | new: `web/host-monitor-view-production.js` (the list, the detail's sections, the preview), `tests/host-monitor-services.spec.ts`; `web/host-monitor-view.js`, `-view-services.js`, `-view-detail.js`, `web/app.js`, `index.html`, `styles.css`; `host-monitor-view.test.js` | the words, `backend/` |

**The order.** Part 1 first: its types are what the others hold on to. Then 2, 3 and 5 at the same time; 4 when 2 and 3
are there; 6 can be written beside 4 with fixed answers and is joined last. Each step leaves a working tree: until 4
nothing uses the new files, after 4 the setting is off, after 6 the example can be seen.

**What must be run after each**, on the Bun that the repository pins:

| After | Run |
|---|---|
| every part | `bun x tsc --noEmit`; `bash tests/unit-gate.sh` with the part's own test files |
| 2 | also the tests of `host-monitor.test.ts`: they use the example |
| 4 | also `bash tests/unit-gate.sh ./backend/host-monitor-api.test.ts`, then `./backend/host-services-api.test.ts`, each as a run of its own |
| 5, 6 | also `bash tests/unit-gate.sh ./scripts/build-assets.test.ts` (its icon guard: new quoted words of the page) |
| 6 | the browser specs `host-monitor-services`, `host-monitor-view` and `host-monitor-strip` on an instance with fixed answers |
| all | `bun run typecheck:scripts`, the whole unit gate, the run by hand |

**Whoever joins them:** the new test files in `package.json` (`host-services-api.test.ts` as a chained run of its own),
`NOT_ICON_WORDS`, `docs/configuration.md` and `.env.example` (`DECKTERM_HOST_SERVICES` and
`DECKTERM_HOST_SERVICES_SOCKET`, that both are off or empty, that they do nothing without the host's helper),
`docs/security-model.md` (the Monitor's actions, old and new, in the table of what is audited; the socket's right), `CLAUDE.md`, the delivery record.

**The real steps come after that, apart and in this order:**

1. The contract is agreed to its last words (done: part 10).
2. The owner of the server says what production is, and the host's operator defines it (open point 4).
3. The measuring side has heard of the reads every 15 seconds (open point 3), and the owner has said yes to them.
4. The host's operator builds the helper with `list`, `status` and `preview`. DeckTerm gets the place of the socket and
   the setting `preview`.
5. The mark on each card is agreed and taken by everybody who uses the cards (open point 1). The helper learns to start.
6. `act`, with a yes of its own. Before step 5 it would be worth nothing, as every start is refused.

## 10. Decided, and open

**Decided here, each with the other way**

| Choice | Why | The other way |
|---|---|---|
| The preview has an id that the helper gives and checks | short, not writable by the caller, makes a repeat harmless and a lost answer decidable | repeat the grounds in the request |
| One preview answers start, stop and restart | the request stays one verb and one name | a field for the verb that is meant |
| An action answers when it is decided | loading takes minutes; nobody holds a connection for that | wait for "ready" |
| No request is sent again by itself | a person decides after a new look | one repeat with the same id, which would be harmless |
| An action, a preview and a stop are refused in the host's pause | "in force" promises that nothing of DeckTerm works on the machine | let a stop through |
| A preview is refused while the switch pauses | the helper may look at the cards for it, and "paused" says that nothing does | leave the ground "cards idle" out |
| `list` and `status` go on while the switch pauses | they ask no card | stop them too |
| Two kinds in the ledger, with a source of their own | one has a pace and one has not, and the switch ends only one | one kind for both |
| One setting with four words | `preview` alone is a real stage before `act` | a second setting for actions |
| The socket's place is a setting without a default | the place is the host's to name; that root owns the socket is checked either way | a place fixed in the code |
| `preview` or `act` without a place stops DeckTerm's start | a part that was asked for is not left out in silence | count it as off and warn |
| Real services need an enabled owner or administrator in every mode; no new capability | the read decision lets anyone in under two modes | a capability to be granted |
| The example may be used by whoever may read | nothing real happens, and a first look needs no owner's sign-in | the same strictness |
| The stand-in runs in the process, behind the same parser | fewer parts; the transport has its own test | a helper process for the example |
| The example gets two more cards for services | a service never stands where an example run begins | use the four, with refusals that come and go |
| Buttons only in the detail | the state and the reasons are in view | buttons in each row |
| A stop without an instance is allowed while the service should run | else a wish could not be taken back after a restart of the host | only the host's operator can |
| A ground that was left out on purpose has words of its own | "not known" would look like a fault | one word for both |
| The example's measurement goes by the clock | refusals and "Not looked at" can be seen without a person setting anything | a fixed refusal of one service |
| A concern about a service has the service as its key, the reason only as words | a new reason is no new concern | a key with the reason |
| A stop may end a start that goes on | a start that hangs could else not be ended | wait for its time limit |
| "What needs a look" gets a kind for services | "Nothing needs a look" would else be false | only a mark in the list |
| An unknown ground without words blocks the action | nobody confirms what is not shown | show its code and go on |

**Agreed with the host's operator**

| Point | What is agreed |
|---|---|
| The verb `list` | It is there and answers the status of every service at once. |
| The mark | The rule holds: everybody who uses a card takes its mark first, by one mechanism. No real start before the measuring side has agreed to it; `list`, `status` and `preview` may come earlier. Until then every start is refused. |
| The preview's id | It is the one more field of an action, and one preview answers for all three verbs. It holds for 60 seconds by the monotonic clock, and a helper started anew knows none of before. |
| "Ready" and the intake | "Ready" is the state of the unit: what starts the engine waits for the engine's own sign. The helper asks no engine. The intake is not known until something stands in front of the engine. |
| The right to the socket | Accepted for the first version, also for the programs under DeckTerm's account. The measuring side's account never gets it. The helper writes down the calling process and its unit. A narrower rule may come later. |
| Starts past the helper | No start with the host, no automatic restart, and a condition that skips a start by hand. |
| Order of looking | The cheap grounds first; the cards only when all of those are met, at most once, and never while a sign of a measurement is there. |
| While a measurement is on | Start, stop and restart are refused on the whole host. The emergency way is the host's own tools. |
| What is wanted | A start sets it, a stop takes it back, only the operator takes a service out. After a restart of the host nothing starts by itself. |
| Place, numbers, journal | The socket's place comes from a setting; cards are the driver's index; previews and actions are in the host's journal, `list` and `status` are only counted. |

**Open points**

1. **To the host's operator with the measuring side: the mark on each card.** Recommended: as "The mark" in part 2 has
   it. One mark per card, taken by exclusive create with the lowest number first, with its holder and the kind
   "measuring" or "serving"; the file of today stays the sign that a measurement is on.
2. **Agreed since this was written: what this design makes more exact than the first talk did**, each as written in
   part 2:
   - the ground of the marks stands before the look at the cards, so no preview asks the driver before there are marks;
   - a record of a measurement without its end, and the operator's own window, refuse a stop and a restart too, as the
     file of the cards and the note do;
   - `seenAtMs` null with `met` null says "not looked at on purpose";
   - the reason `host-restarted`;
   - an id is looked for among the operations on record before it is called unknown, and one helper process lives from a
     preview to its press;
   - a stop without an instance takes the wish back; a restart that begins sets "should run"; a stop leaves "taken out"
     as it is;
   - the signs of a measurement are looked at once more after the marks are taken;
   - a helper started anew gives back only marks that its record names; one without a record waits for the operator.
3. **To the measuring side, through the host's operator: the reads every 15 seconds go on while it measures.** It hears
   of them before the setting is switched on.
4. **To the owner of the server: what production is on such a server** (which services, models and cards). The host's operator brings
   this question. Recommended: begin with one service on cards that no measurement uses.
5. **To the owner of the server: who may act.** Recommended: the owner and administrators, as for the management of people.
6. **To the owner of the server: a stop while the host pauses.** Recommended: refused, as above; the host's own tools can always stop
   a service.
7. **To the owner of the server: the first real step.** Recommended: `preview` on the real server for some days, then `act` with a yes
   of its own, once the marks are there.
