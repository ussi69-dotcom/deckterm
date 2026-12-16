# Photos in the Compose sheet (design note)

Status: on `dev` since 16 December 2026 (built in the night before; one independent review, its cures are in). Delivery record:
[2026-12-16-compose-photo.md](2026-12-16-compose-photo.md).

## What the person gets

On a phone, an agent often needs to see something: a screenshot of an error, a photo of a screen. The Compose sheet
now has a photo button. It opens the device's picker, which on a phone offers the camera and the gallery. Each chosen
picture uploads at once and shows as a thumbnail, dimmed with a bar while it uploads, then with a remove button. Up to
four pictures go with one message. Send types each picture's saved path and a space, then the person's words, as one
message, which is what an image pasted on a desktop already types. A large camera photo is drawn smaller in the
browser before it uploads, so it fits the route's limit.

## Decisions and why

- **The desktop paste's route, unchanged.** Pictures go to `POST /api/clipboard/image` through one shared upload,
  `web/image-upload.js`, which the desktop paste now uses too. The route checks the person, the four picture kinds
  and the 10 MB limit, and writes the file as the person under per-user isolation; reusing it adds no new server
  surface. The page repeats the kinds and the limit only to say no before a phone uploads 10 MB for nothing.
- **One upload after another.** The server lets one person run two transfers at a time and answers a third with 429
  (`TransferBudget` in `backend/services/transfers.ts`). The first build started every upload at once, so with three
  or four photos only two arrived; the night's review found it. The sheet now keeps a small queue. A photo that still
  gets 429 (the person's desktop is uploading too) waits 1.5 s and tries once more before a plain notice. Removing a
  photo stops its request, and an upload with no answer for five minutes is given up, so one stuck photo cannot hold
  the queue and Send (the night's re-check found that it could).
- **Shrinking in the browser, only in Compose.** A PNG, JPEG or WebP over 3 MB, or with a side over 3000 px, is drawn
  on a canvas with its longer side at 2560 px and saved as JPEG at quality 0.85 (`web/image-shrink.js`). It is decoded
  through an `<img>`, which applies the photo's EXIF orientation, so a phone photo stays upright. A GIF is never
  redrawn; a smaller picture uploads untouched. This needs no image library on the server and no change to the route.
  If the browser cannot do it, the original goes when it fits, otherwise the "too large" notice.
- **The words are never held back.** A picture that is too large, not a picture, refused or cut off by a lost
  connection leaves the tray with a plain notice; Send is disabled only while a photo is uploading. A photo that waited
  in the sheet longer than 50 minutes is dropped with a notice, because the route removes saved pictures after an hour
  and the sheet must not type the path of a file that is gone. The recent-messages list keeps only the words.
- **A picture is named after its kind.** The route takes a picture's kind from the file name of the form part; the
  shared upload used to send every picture as `clipboard-image.png`, so a JPEG was saved under a `.png` name.

## Left out on purpose

- The route was not changed beyond a 400 for a body that is not a multipart form; its checks of what is uploaded are
  a slice of their own. It has no delete: a photo removed from the sheet stays until the one-hour clean-up (under
  isolation, until the person's next paste).
- No upload percentage: `fetch` cannot report upload progress, and an `XMLHttpRequest` would bypass the page's
  request wrapper (`web/api-client.js`).
- The desktop paste does not shrink anything, and HEIC is not in the picker's list of kinds.
