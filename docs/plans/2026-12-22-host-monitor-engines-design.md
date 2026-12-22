# Host monitor, slice 6: the engines' own figures: design

Date: 22 December 2026. Builds on the holders
([2026-12-22-host-monitor-holders-design.md](2026-12-22-host-monitor-holders-design.md)), the record of runs
([2026-12-22-host-monitor-runs-design.md](2026-12-22-host-monitor-runs-design.md)) and what a run used
([2026-12-22-host-monitor-run-usage-design.md](2026-12-22-host-monitor-run-usage-design.md)).
Delivery record: `2026-12-22-host-monitor-engines.md`.

## What this is

The monitor knows who holds each card, how busy the cards are and what a run used. It does not
know **what an engine got done**: how many requests it is serving and holding back, and how many
tokens a second it writes. Only the engine knows that, and inference engines publish it on a
page of plain numbers (the Prometheus text format) on their own port.

This slice reads that page for the engines whose page is safe to read, turns two reads into
rates, shows them beside each holder and over time, and adds to every run what it produced.

It is **off by default, separately from the monitor**: switching the monitor on never makes it
ask an engine. On a server where the engines are measured, their owner decides.

## Which engines, and which not

| Engine | Read | Why |
|---|---|---|
| vLLM | yes | the page is on by default, needs no key, and reading it changes nothing |
| SGLang | yes, when it was started with its metrics switch | the same |
| llama.cpp server | **no** | every read of its page resets its two tokens-per-second figures, so a second reader changes what the first one sees; the page also needs the API key |
| Text Generation Inference | not in this slice | its token counts move only when a request ends: a rate over seconds would jump |
| others | no | nothing known about their page |

The engine is the holder's (from the earlier slice); the page must agree: its figures must carry
that engine's prefix (`vllm:`, `sglang:`), or nothing is taken from it.

## The read

- One `GET http://127.0.0.1:<port>/metrics` per engine, where the port is the engine's port on
  this server (next section). Only the server's own local address; an engine whose port on this
  server cannot be told is not read.
- `Accept: text/plain`, no key, no cookie, no other header of the monitor's. Redirects are not
  followed. At most 2 seconds, at most 2 MiB (the rest is not read), one request per engine at
  a time.
- Never more often than the list of holders (15 seconds, or the sample interval when longer), and
  only right after a list that names the engine.
- **Under the quiet switch**: no request while the reader is paused or being paused; a request in
  flight is abandoned when the pause begins.
- Only numbers are taken: the wanted figures by name. No label value of the page is shown or
  kept (a model label can be a file path); the model stays the holder's.
- A page that cannot be read, or does not look like the engine's, gives "not known" for that
  engine and nothing else: the holder, the cards' figures and the other engines are unaffected.

## Where an engine's page is

An engine's command line names the port it listens on (`--port`), or none, and then it is the
engine's default (vLLM 8000, SGLang 30000). Not when the command line names a settings file that
may set the port (`--config`) or a socket file to listen on instead (vLLM's `--uds`): then the
port is not known. That is a port in the network of the engine's process,
which need not be the server's: a container usually has a network of its own, and its port is
reached on the server through another port, if at all. A port taken from the command line alone
could be someone else's.

So the list of holders, where engines are read, also says for each engine **its port on this
server**, from the process table alone:

- The addresses of the network the engine's process lives in are read
  (`/proc/<pid>/net/fib_trie`) and compared with the monitor's own.
- The same addresses: the engine shares the server's network (no container, or a container on the
  host's network). Its port on this server is its own port.
- Other addresses: the engine has a network of its own. Its port on this server is the host port
  that the container runtime's port forwarder maps to one of those addresses and the engine's
  port: a `docker-proxy` process of the system account, over TCP, listening on the local address
  or on all addresses. Its command line names both ends.
- Anything else is "not known": no such forwarder, a network that cannot be read, an engine
  without a known port. Such an engine is not read.

The container runtime is never asked. Nothing new leaves the list of holders but that one number.
Where engines are not read, none of this is read either.

Two holders with the same port on this server: processes outside a container with the same engine
are the parts of one engine; in every other case nobody knows whose page it is, and it is not
read.

A local process can put any port into its command line and so make the monitor ask that local
port for `/metrics`. The request is fixed (a GET of that one path with no body and no secret),
and nothing of the answer but known numbers is used.

## The figures

From one read: requests running, requests waiting, KV-cache in use.
From two reads, over the measured time between them: tokens per second written and read, and the
mean time to first token of the requests whose first token came in that time.

| Figure | vLLM | SGLang |
|---|---|---|
| Requests running | `vllm:num_requests_running` | `sglang:num_running_reqs` |
| Requests waiting | `vllm:num_requests_waiting` | `sglang:num_queue_reqs` |
| Tokens out per second | difference of `vllm:generation_tokens_total` | difference of `sglang:realtime_tokens_total` with mode decode |
| Tokens in per second | difference of `vllm:prompt_tokens_total` | difference of `sglang:realtime_tokens_total` with mode prefill_compute |
| Time to first token, mean | differences of sum and count of `vllm:time_to_first_token_seconds` | the same of `sglang:time_to_first_token_seconds` |
| KV-cache in use | `vllm:kv_cache_usage_perc` times 100 | `sglang:token_usage` times 100 |

Rules of the arithmetic:

- Differences are taken per series (a name with all its labels) and then added up over the page.
- A counter that went down, or a series that is gone: the engine was started again; the window
  has no value. Never a negative rate, never a zero in its place.
- No request in the window: the mean time to first token is "not known", not zero.
- The first read gives no rate.
- The page is read in both of its forms (the classic text form and the OpenMetrics form):
  sample names with and without `_total` on the type line, `3` and `3.0`, labels in any
  order, `_created` lines ignored, an end mark honoured.

The mean time to first token covers only requests that got their first token; under a growing
queue it looks better than it is. The page therefore always shows the waiting requests beside it.

## Where it shows

- **Holders**: a line under the holder's row: requests running and waiting, tokens per second
  out (and in), the mean time to first token, the KV-cache share.
- **Charts**: one more panel, "Tokens per second", a line per engine over the chosen range.
- **Runs**: what a run produced: the tokens it wrote, its mean tokens per second, and tokens per
  watt-hour (its tokens over its cards' energy, when both are known for the same time).

## History

The figures go into the same history as the cards', one series per engine port on this server and figure
(`engine.<port>.out`, `.in`, `.running`, `.waiting`, `.first`, `.cache`). Ports are few; the
store's limit on the number of series holds for them as for all others.

## Settings

`DECKTERM_HOST_MONITOR_ENGINES`: `off` (default) or `auto`. With `auto`, and only while the
monitor reads real cards, the pages of the engines in the table are read as described. The example
provider has example figures of its own and never asks anything, whatever this setting says.

## Limits of this slice

- Engines behind an address other than the server's local one (a container without a published
  port) are not read. A published port is found only where the runtime forwards it with a process
  that names both ends (Docker's port forwarder), and only over IPv4; with another runtime, or with
  that forwarder switched off, a container's engine is not read.
- The rates are means over one window; a peak between two reads is not seen, and exact
  percentiles cannot be had from two reads.
- With SGLang's pipeline-parallel mode it is not known whether each stage repeats the same token
  counts; the figures of such an engine are not shown.
- The figures were written from the engines' source code, not from a captured page. The first
  read of a real page is to be checked by eye.

## Tests

- The parser: constructed pages of vLLM in both forms and of SGLang; labels in any order, escaped
  label values, `+Inf`, `NaN`, `_created`, the end mark, a page of another engine, a page cut at
  the size limit, a thousand unwanted lines.
- The arithmetic: two reads, a restart between them, a series that appears, no request in the
  window, the first read.
- The port on this server, from folders that stand in for the process table: an engine on the
  server's network with and without `--port`; a container with a forwarder to another host port, with
  two forwarders, with none, with a forwarder of another container, of another account, over UDP or
  on an address the local one does not reach; a network that cannot be read; nothing of it read where
  engines are not read. Also a `--port` that is no port and a command line that was cut (not known,
  never the default), a forwarder whose flags are incomplete or malformed, a network's table that
  was cut or names no address of the server, and that no forwarder is looked for when no holder
  needs one.
- Who gets that port: the reader asks it and never the port setting; a run keeps the newest one
  known, also over a restart of the server; a run recorded without it is still a run, without a
  port; the reader of real cards tells it exactly when the engines are read.
- The reader, with a stand-in page server on the local address: the request's exact shape (method,
  path, headers), the time limit, the size limit, a redirect not followed, never two at once,
  never while paused, never for an engine outside the table, never without a port.
- The service: off by default; example figures with the example provider; the series recorded;
  a run's tokens.
- The page: the holder's line, the panel, the run's figures, "n/a", an older server (without the
  port on this server a holder or a run has none, whatever its port setting says).
