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

## Not proven yet

- A real phone's picker, camera and keyboard: whether iOS Safari and Android Chrome offer camera and gallery for this
  list of kinds, whether iOS hands over a JPEG rather than HEIC, and whether the keyboard comes back after picking.
- iOS Safari's decoding with the EXIF orientation, and a real phone's memory with a 48-megapixel photo (about 190 MB
  to decode; a tab that runs out of memory may be killed rather than fail with an error).
- A slow phone uplink against the server's 30 s budget for reading an upload (`boundedRequest` in
  `backend/services/transfers.ts`, answered with 408): read in the code, not measured. A shrunk photo is small, so it
  should matter only on a very slow link.
- The sheet under per-user isolation, live (it uses the desktop paste's path, which writes into the person's home).
