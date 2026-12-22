# The sign-in in front of DeckTerm has ended on an open page (design note)

Status: built on `fix/access-session-ended`. Delivery record:
[2026-12-22-edge-signin-ended.md](2026-12-22-edge-signin-ended.md).

## The problem

Where people sign in at Cloudflare Access, in front of DeckTerm (the publish modes `cloudflare-access` and
`cloudflare-tunnel`), a sign-in lasts as long as the Access application's session duration says. When it ended while
a DeckTerm page was open, the page never learned it. Access answers a request without a good sign-in with a redirect
to its sign-in page on another host. A page's `fetch` cannot follow that redirect, so every request of the page
ended as a network failure: the background checks failed quietly, Files and Git showed general errors, and a terminal
whose connection dropped went from "Reconnecting" to "Connection lost". Nothing told the person that a reload of the
page, which leads through the sign-in, would bring everything back.

Company sign-in (section 8 of the install guide) has had its own notice for this since it was built; the sign-in at
the edge had none.

## What the person gets

- One notice, "Your sign-in has ended", with one action, "Reload page". Its body says that the terminals keep running
  on the server. The reload leads through Cloudflare's sign-in and back to the same page.
- A terminal that is still connected is left alone: the notice never closes a connection. A terminal whose
  connection dropped, and whose reconnect finds the sign-in ended, stops with the overlay company sign-in already
  uses ("Your sign-in has ended. This terminal keeps running; sign in again to reconnect.") instead of trying ten
  times, and instead of the overlay of a server that is not set up.
- The notice can be closed, because a connected terminal keeps working under it and on a phone the notice lies over
  the terminal's top rows. A refused background check does not bring it back. A refused request of the person, or a
  terminal that stops for the sign-in, does, so nothing they do goes unexplained.
- Company sign-in keeps its notice as it was: "Sign in again", not closable.

## How the page learns it

1. **Every same-origin `/api/` request carries `X-Requested-With: XMLHttpRequest`** (`web/api-client.js`).
   Cloudflare's documentation for Access says that a request with this header gets `401` instead of the redirect
   when its session has expired, and recommends that a page reloads or tells the person. DeckTerm never reads the
   header and it grants nothing.
2. **A 401 is told apart by who wrote it.** An answer that Cloudflare Access wrote names itself in
   `WWW-Authenticate` (`Cloudflare-Access ...`) and has an HTML body; DeckTerm sets that header nowhere. Such an
   answer means "the sign-in ended" in every mode, also for a DeckTerm with company sign-in that someone put behind
   an Access application. An answer with a JSON body is read as the server's own whatever headers it carries, so
   company sign-in's `signin_required` keeps its meaning.
3. **Any other 401 counts only where this page's person signed in at the edge.** The status answer names where the
   person came from; once it named Cloudflare (a verified Access token, or the tunnel's e-mail header) the page
   remembers that until it is reloaded. There every 401 of the server says that the request named nobody the server
   accepts, and a reload is the first cure. This second rule does not depend on the header of rule 2, which is
   observed behaviour and not part of the documentation named in rule 1.

On a page that has just loaded neither rule holds yet for the server's own 401 (no status answer named anyone), so a
server that can sign nobody in still gets the sentence "This server could not sign you in (reason: ...)" with the
doctor's command. That is also what a person sees after "Reload page" when the cause was not an ended sign-in but
the server's own check.

## Decisions and why

- **The header goes on every `/api/` request, not only on some.** Any of them can be the first to meet the ended
  sign-in, and a request without the header would again end as a network failure.
- **The terminal's refusal check stays without it.** It is a `POST` to the socket's own path, outside `/api/`.
  Behind an ended sign-in it fails as before, and the catalog request that follows it in the same step gets the 401.
- **No recovery without a reload.** When the person signs in again in another tab, this page's requests work again,
  but the notice stays until it is closed or used. Clearing it on the first good answer would make it flicker where
  one route answers 401 and the health check answers 200. A stale notice costs one click on a reload that is safe.
- **Nothing on the server changed.** The page decides no access here; the edge and the server do.

## Limits

- What Access answers was observed for a request without a sign-in and for one with an invalid sign-in cookie
  (in both: 401 with the `WWW-Authenticate` header when the request carries `X-Requested-With`, a redirect when it
  does not). The answer for a sign-in that ran out by time was not observed; the documentation says 401.
- A terminal connection that was open when the sign-in ended is assumed to stay open, as any open socket does. When
  it drops, the terminal stops as described; the page does not close it earlier.
- A page that was loaded before this change keeps the old behaviour until it is reloaded.
