# Photos in the Compose sheet (delivery record)

Design: [2026-12-16-compose-photo-design.md](2026-12-16-compose-photo-design.md). Built on `feature/compose-photo`
and `feature/compose-photo-shrink`, joined into the night set `chore/night-all-check` (917538d).

## Files

- `web/image-upload.js` (new): `uploadImage`, `checkImageForUpload`, `imagePasteText`; the form part's name follows
  the picture's kind.
- `web/image-shrink.js` (new): the pure `planImageShrink` and `prepareImageForUpload`; decode and draw are passed in.
- `web/compose-sheet.js`: the photo button and hidden picker, the thumbnail tray, the upload queue with its one retry
  after a 429, the stop of a removed photo's request and the five-minute limit (`COMPOSE_IMAGE_UPLOAD_TIMEOUT_MS`), `COMPOSE_IMAGES_MAX` (4), `COMPOSE_IMAGE_MAX_AGE_MS` (50 minutes), `planComposeSend` with the paths.
- `web/app.js`: the desktop paste uses the shared upload; the sheet gets the upload, the shrinking and the notices.
- `web/styles.css`: the button (44 px on touch), 64 px thumbnails, and the remove button's 44 px tap area on touch
  screens only, growing sideways and down so it stays off the text box and the next thumbnail.
- `web/feature-guide.js`: the line `compose-photo` (the button's tooltip) and a mention in the sheet's intro.
- `backend/server.ts`: the image route answers a body that is not a multipart form with 400 instead of 500.
- `web/index.html` (the scripts), `package.json` (the new test files in `test:unit`).

## Tests

`web/image-upload.test.js` and `web/image-shrink.test.js` (new), `web/compose-sheet.test.js` (the sheet against a
small stand-in document, including a stand-in upload that refuses a third transfer as the server does: two of four
photos arrived before the queue, four after), `web/styles-cascade.test.js` (the tap area's size, touch only, its
clearance), `web/refusal-surfaces.test.js`, `web/feature-guide.test.js`, `backend/json-body-shape.test.ts` (the 400).

## How to try it

On a phone, run `cat` in a terminal, open Compose, press the photo button, take a photo and add a screenshot, type a
word and press Send: the terminal shows the paths (the photo's ends in `.jpg`) and then the word. Choose four photos
at once: all four turn ready one after another. Then send a screenshot to an agent and ask what it shows.

## Slow uploads (fixed 2026-12-16, branch `fix/upload-read-budget`)

Measured on a private instance: a 1.5 MB JPEG sent to the image route at 30 kB/s was cut after 32 s with 408 "Upload
timed out", because the server read the whole body within 30 s whatever the link (`boundedRequest` in
`backend/services/transfers.ts`; the file upload route had the same rule since 1.0.0-rc.1). That rule is now two:
no byte of the body for 30 s ends the upload, and an upload still arriving ends at its route's total, 6 minutes for the
image route (one more than the sheet's own five, so the sheet's notice always comes first) and 15 minutes for file
uploads (25 MiB + 64 KiB at 29.2 kB/s). After the change the same upload at 30 kB/s was stored (200 after 49 s). Why
this is still safe: what one upload holds did not change, one slot of the transfer budget (two per person, eight in all)
and at most its route's size limit in memory (10 MiB or 25 MiB, plus 64 KiB), so one person can hold at most two
slots and about 50 MiB, as before; only the time changed, from at most 30 s per request to at most 6 or 15 minutes. A
trickle that sends a byte just often enough to stay inside the idle rule still ends at the total and holds only its
own person's two slots; in practice it must send more often than every 10 s, because Bun closes a connection that
sends nothing for about 10 s (its default `idleTimeout`, measured: a body paused for 15 s or 35 s was dropped after
12 s with no answer), so the server's own 30 s idle rule is a second line behind it. Holding all eight slots takes
four people signed in at once, each with two trickles; they would then turn away everyone else's transfers with 429 for
up to 15 minutes where one request lasted at most 30 s before. A server without sign-in gives every caller the same
actor ("anonymous" or "tunnel"), so all such callers together hold at most two slots. The 30 s never stopped a
determined caller either: it could start a new upload the moment the old one was cut.

## Not proven yet

- A real phone's picker, camera and keyboard: whether iOS Safari and Android Chrome offer camera and gallery for this
  list of kinds, whether iOS hands over a JPEG rather than HEIC, and whether the keyboard comes back after picking.
- iOS Safari's decoding with the EXIF orientation, and a real phone's memory with a 48-megapixel photo (about 190 MB
  to decode; a tab that runs out of memory may be killed rather than fail with an error).
- The sheet under per-user isolation, live (it uses the desktop paste's path, which writes into the person's home).
