# Uploads check permission before they read the body

Lead (h) of the operator's list. Branch `fix/upload-check-before-body`.

## What was wrong

`POST /api/files/upload` and `POST /api/clipboard/image` go through one middleware in
`backend/server.ts` that took a slot of the transfer budget (two per person, eight in all), gave
the request Bun's longer limit (35 s, `services/slow-answers.ts`) and then read the whole body into
memory with `boundedRequest` (`services/transfers.ts`): up to 25 MiB + 64 KiB for a file, 10 MiB +
64 KiB for an image, for up to 15 or 6 minutes. Only then did the route run its own checks, none of
which needs the body: the path and `onExists` (query), the folder's grant
(`resolveExecFsContext`, `resolveScopedFsPath`), the target being a folder; for an image the
clipboard writer (`requireClipboardWriter` / `resolveClipboardHomeTarget`) and the content type.
So a signed-in person with no grant for the folder held one of their two slots, and the bytes, until
the body had arrived, and was refused after that.

## What changed

- The middleware still takes the slot and gives it back in its `finally`, the only place that does
  either, so every way out (an answer, a refusal, a thrown error, a client that went away) frees it.
  It no longer reads the body. It leaves a reader on the request's Hono context (a `WeakMap` keyed
  by the context, removed in the same `finally`).
- Each route calls `readUploadBody(c)` once its checks have passed: the file route after the
  folder stat, the image route after the content-type whitelist. It sets the route's 35 s limit
  (`allowSlowAnswer`) and then reads with `boundedRequest` exactly as before: same size limits,
  30 s idle rule, 6 and 15 minute totals, same answers.
- How a refusal of the read becomes its answer: a route's thrown error does not come back through
  the middleware's `await next()`. Hono hands it to `app.onError`, and the middleware sees
  `next()` return with a 500 already set (checked with a small Hono app: the handler threw a
  413 error, the middleware's `catch` never ran, the answer was `onError`'s 500). So
  `readUploadBody` returns the JSON answer (408 or 413, the same texts) for the route to return,
  and `app.onError` also maps a `TransferError` to its own status as a safety net.
- A declared `Content-Length` over the limit is still refused in the middleware, before the
  route's checks. It reads nothing, needs no permission to decide, and the 413 says nothing about
  the folder or the person; moving it after the checks would only make an honest oversized upload
  wait for a stat first. A 429 (budget full) still comes before it, as before.
- `services/slow-answers.ts` no longer lists the uploads as an exception to "the limit is set after
  the checks"; the sign-in callback is the one exception left.

## Measurements (private instance on 127.0.0.1:4297, Bun 1.3.5, a 20 MiB file, a folder outside the allowed root)

| Client | Before (body read first) | After |
|---|---|---|
| curl, form upload (sends `Expect: 100-continue`) | 403 JSON after the whole body, 0.021 s | 403 JSON, 0.006 s, 2.4 MB sent, then curl stopped |
| curl with `-H 'Expect:'` | 403 after the whole body, 0.014 s | 403, 0.0008 s, 3.3 MB sent |
| curl `-H 'Expect:'` at 4 MB/s (`--limit-rate 4M`) | 403 after 5.006 s (all 20 MiB) | 403 after 0.014 s, 64 KiB sent |
| curl at 4 MB/s, with Expect | 403 after 5.006 s | 403 after 0.015 s, 64 KiB sent |
| Bun `fetch` with the same form | 403 after 0.019 s | 403 after 0.007 s |
| curl `-v`, then `/api/health` with `--next` | | 403, curl: "HTTP error before end of send, stop sending", closes its connection; the next request on a new one gets 200 |
| a raw socket that ignores the answer and sends all 20 MiB at about 3 MB/s, then a GET on the same connection | | 403 after 1 ms; the server kept the connection, took the rest of the body and answered the GET with 200 (three runs). server RSS 112,456 KB before and 91,748 KB after the three runs |
| a 27 MB form (curl) or a 20 MB raw image body | | 413 "Upload exceeds the size limit" at once from the declared length, nothing sent |

No client got a reset or a connection error instead of the answer. Bun itself reads and throws away
a body that the handler did not read, without buffering it (the memory did not grow) and keeping
the request framing, so the next request on a kept-alive connection is parsed correctly. A
separate drain in DeckTerm is therefore not added: it would hold the slot longer and duplicate what
Bun already does. A client that keeps sending a refused body only keeps its socket, under Bun's
10 s idle rule (the 35 s limit is not set for a refused upload), and no slot.

## Tests

`backend/upload-check-first.test.ts` (new, in `test:unit` as its own `bun test`): a real server in a
child process with every setting pinned (state folder, home, roots).

- A folder outside the roots, no `path`, a bad `onExists`, and an image with a type that is not
  allowed: two such uploads at once, each with a body that never ends, are answered within 2 s
  with the route's own status and text, and a third upload of the same person then gets 200.
  Red on the old code: "no answer within 2000 ms".
- An allowed upload stores the file; a declared length over the limit and a chunked body over it
  get 413; a third concurrent upload gets 429, and closing the two held connections frees their
  slots; a quiet body gets 408 "Upload timed out" after 30 s.

## Not covered

- The refused clipboard writer (a person who is not known or is disabled) and the refusal under
  per-user isolation are not in the new test; they run before the same `readUploadBody` call as
  the content-type refusal, and `foundation-clipboard-isolation.test.ts` still passes.
- The HTTP/2 or Cloudflare edge in front of a deployment was not measured; the numbers above are
  plain HTTP/1.1 on loopback.
- Lead (i), waits longer than Bun's 255 s maximum, is a separate task.
