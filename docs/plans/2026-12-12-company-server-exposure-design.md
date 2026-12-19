# Reaching the company server from outside — design

Date: 12 December 2026. Status: proposal, no code. Evidence: this tree (branch `feature/company-exposure-plan`,
based on `dev` at `a68f264`; file and line numbers below refer to it) and Microsoft's documentation, read on
12 December 2026 (sources M1-M16 at the end). Related plans: company sign-in
(`docs/plans/2026-12-12-company-sign-in-oidc-design.md`, called "the sign-in design" below) and installation
(`docs/plans/2026-12-12-first-run-and-installer-design.md`, called "the installer design").

## In plain words

DeckTerm can be reached from a phone anywhere through Microsoft's own gate (option B) without opening any inbound
port on the company network, and that is the recommendation, on the conditions in section 3. It matters because
the owner wants to react quickly from a phone without a VPN, and a browser terminal on a company AI server is
the most powerful thing on that network. Next step: the company's IT publishes DeckTerm to a small test group and
runs the 15-minute test in section 6. The most important limit: Microsoft documents almost nothing about
WebSockets (the live terminal connection), idle limits or size limits of the gate, so the terminal's behaviour
through the gate is known only after that test.

## Words used here

| Word | Meaning |
| --- | --- |
| **The gate** | Microsoft Entra application proxy: a Microsoft cloud service that publishes an internal web application at a public address and checks the Microsoft sign-in before any request goes further [M1]. |
| **Connector** | Microsoft Entra private network connector: a small Windows Server program inside the company network. It opens only outbound connections to the gate and carries requests to the application [M1, M11]. |
| **Pre-authentication** | The gate's setting that sends every visitor to the Microsoft sign-in first. The alternative, **passthrough**, lets anyone through to the application [M3, M6]. |
| **Conditional Access** | The company's Microsoft Entra rules about who may sign in, from where, with which second factor and on which device [M6, M15]. |
| **TLS proxy** | A web server on the DeckTerm machine (typically nginx) that holds the HTTPS certificate and forwards to DeckTerm on the loopback address `127.0.0.1`. |
| **Publish mode** | DeckTerm's `DECKTERM_PUBLISH_MODE` setting: how the server is reached and whom it trusts. `nginx` means "behind a TLS proxy on the same machine" (installer design, section "Words"). |
| **`TRUSTED_ORIGINS`** | DeckTerm's list of web addresses whose pages may call it; checked against the browser's `Origin` header (`backend/services/browser-boundary.ts:6-13`). |
| **Doctor** | DeckTerm's configuration check (`backend/onboarding-doctor.ts`, `scripts/doctor.sh`). |

## 1. The choice

**What it is about.** How a colleague's browser, often a phone outside the office, reaches DeckTerm on the company
server, and who checks the person before any byte reaches the server.

| Option | What it is | Plus in practice | Minus in practice |
| --- | --- | --- | --- |
| **A. Company network and VPN only** | DeckTerm is reachable only inside the company network or over the company VPN. Nothing listens to the internet. | Smallest attack surface: an outsider cannot even reach the sign-in page. No extra Microsoft licence or Windows connector. | A phone needs the VPN client, connected, before every look. Slower to react, and a VPN that drops on mobile data drops the terminal too. |
| **B. Microsoft's gate** | The gate publishes DeckTerm at a public HTTPS address. Microsoft checks the sign-in and Conditional Access first; a connector inside the network carries the traffic; no inbound port is opened [M1, M6]. | Works from any browser without a VPN. The company's existing Microsoft rules (second factor, device, location) apply before DeckTerm sees a request [M6]. Microsoft's DDoS protection sits in front [M6]. | Needs Entra ID P1 or P2 [M2] and one or more Windows Servers for the connector [M12]. WebSocket limits are not documented (section 4). The server's sign-in is checked twice, so two sessions exist. |
| **C. Cloudflare, as on the owner's own servers** | Cloudflare Access in front, with Entra as Cloudflare's identity provider (the sign-in design, option A, cites Cloudflare's docs for this). | Known setup: the owner runs DeckTerm this way today. | The company must adopt Cloudflare for its AI server, which nobody has promised; the sign-in design already chose sign-in inside DeckTerm for that reason (sign-in design, lines 158-168). |

**The owner's direction** (12 December 2026): B if it is safe, and so that he can still react quickly from a
phone; A is the fallback.

**Recommendation: B**, with every condition of section 3, a company-owned domain (not Microsoft's default domain),
and the section 6 test passed before anyone else is added. Reason: it is the only option that gives a phone
without a VPN a path to DeckTerm while the company's own Microsoft rules decide who gets through, and nothing on
the company network listens to the internet.

## 2. How option B works

```text
 Phone or laptop browser (anywhere)
        |  (1) HTTPS to https://<outside address>/
        v
 +---------------------------------------------+        (2) sign-in, Conditional Access
 |  Microsoft cloud: the gate                  | <----> Microsoft Entra ID
 |  pre-authentication = Microsoft Entra ID    |        (login.microsoftonline.com)
 +---------------------------------------------+
        ^  (3) the connector keeps OUTBOUND connections open (443);
        |      requests travel back down them. No inbound port.
 ======================= company firewall ==========================
        |
 +---------------------------------------------+
 |  Connector (Windows Server, 2 or more)      |
 +---------------------------------------------+
        |  (4) HTTPS on the company network, opened by the connector
        v
 +---------------------------------------------+
 |  The company server                         |
 |   TLS proxy (nginx) on the network address  |
 |        |  (5) plain HTTP on 127.0.0.1:4174  |
 |        v                                    |
 |   DeckTerm: its own Entra sign-in (OIDC),   |
 |   session cookie, Origin check              |
 +---------------------------------------------+
        |  (6) outbound only: Entra (sign-in), browsers' push services
        v
     internet
```

The browser only ever talks to Microsoft's cloud. The gate sends a visitor without its cookie to the Microsoft
sign-in, where Conditional Access applies; the gate then checks the token, sets its own encrypted cookie and sends
the browser back to the address it asked for [M6, "Under the hood"]. The connector, inside the company network,
holds outbound connections open to the gate and picks requests up from them; all of these connections start at the
connector [M1, M6, M11]. The connector then opens an HTTPS connection to the TLS proxy on the company server, which
forwards to DeckTerm on the loopback address only. DeckTerm then checks the person a **second** time with its own
Entra sign-in and session cookie (sign-in design, sections 5.2-5.4). The first check keeps strangers off the
network; the second decides what the person may do in DeckTerm and lets DeckTerm end a session on its own. The
gate strips its own cookie before forwarding: "data from the encrypted cookie is sent with the request, the
authentication cookie itself isn't" [M6]. The server opens connections out to Entra (sign-in) and to the push
services of the browsers (notifications); nothing connects in.

## 3. Conditions for B to be safe

| # | Condition | Who sets it | How it is checked |
| --- | --- | --- | --- |
| 1 | **Pre-authentication = Microsoft Entra ID, never passthrough.** Passthrough gives up the gate's protection, and Conditional Access "can't be enforced" for it [M2, M6]. | Company administrators (gate application setting [M3]). | Test step 1. Later a doctor check: an unsigned request to the outside address must end at Microsoft's sign-in, never at DeckTerm. |
| 2 | **Only assigned people.** "Assignment required = Yes" (Microsoft's default [M2]) and only the DeckTerm group assigned. | Company administrators. | Test step 2 (a person outside the group is refused by Microsoft). |
| 3 | **Conditional Access policy on the gate application**: second factor at least; device or location rules as the company decides [M6, M15]. | Company administrators. | Entra sign-in logs of the test; test step 3 asks for the second factor. |
| 4 | **Gate cookie settings**: HTTP-Only = Yes (default No), Secure = Yes (default), Persistent = No (default) [M4]. | Company administrators. | Admin center screenshot, or the PowerShell read-out in [M4]. |
| 5 | **No identity header from the gate is trusted.** The gate can send user attributes as headers ("header-based single sign-on" [M14]); DeckTerm must ignore any such header and the gate application should not use that mode. | Company administrators (single sign-on mode off) and DeckTerm (company sign-in mode refuses the header-trusting tunnel mode at start-up: sign-in design, lines 267-269, 599-603). | Admin confirms the mode; DeckTerm start-up refuses a mixed configuration. |
| 6 | **DeckTerm's own sign-in stays on.** The gate never replaces it. | DeckTerm configuration (installer). | Test steps 3 and 10; the doctor reports the sign-in mode. |
| 7 | **DeckTerm listens only on loopback; only the TLS proxy listens on the network, and only connector hosts may reach its port** (plus the office network, if open question 1 says so). | DeckTerm installer (loopback default: installer design, lines 375 and 450); server administrator (firewall). | Doctor: bind address. Administrator: firewall rules list only the connector addresses. |
| 8 | **HTTPS on every network hop**: connector to TLS proxy is HTTPS, with "Validate Backend TLS Certificate" on [M3]; Microsoft advises TLS between connector and application [M9]. | Company administrators and whoever runs the TLS proxy. | Gate application settings; test step 3 works with validation on. |
| 9 | **The client address is read only from the entry the gate added** (slice 1 in section 5). | DeckTerm. | Slice 1's test. |
| 10 | **`TRUSTED_ORIGINS` and the sign-in redirect address name the outside address.** DeckTerm already refuses to start in proxy modes without `TRUSTED_ORIGINS` (`backend/server.ts:13087-13094`) and when the redirect address's origin is not in it (sign-in design, line 601). | DeckTerm configuration (installer). | Start-up refuses; test steps 3-4. |
| 11 | **Connectors kept healthy**: at least two per group, "three is optimal" [M9]; version 1.5.612.0 or later for WebSockets [M3]; automatic updates running [M11]. | Company administrators. | Connector page in the admin center. |
| 12 | **A way to cut access fast.** The gate's "Maintenance Mode" disables access "for all users" [M3]; DeckTerm can disable a person and close their sockets (sign-in design, section 5.4). | Company administrators; DeckTerm administrator. | Tried once during the test (optional step 11). |

## 4. What DeckTerm relies on, and whether the gate carries it

"Documented" means a Microsoft page says so (URL in the source list, read 12 December 2026). "Must be tested"
means the pages are silent or ambiguous.

| What DeckTerm relies on | DeckTerm today | What Microsoft documents | Status |
| --- | --- | --- | --- |
| **Live terminal connection** (WebSocket upgrade on `/ws/terminals/:id`) | The upgrade must carry an `Origin` from `TRUSTED_ORIGINS` (`backend/server.ts:13372-13378`, `browser-boundary.ts:16-23`) and the session cookie (sign-in design, section 5.4). | WebSockets "are now supported"; the server's cookie on the upgrade response is discarded; "no SSO" on WebSocket requests [M2]; connectors 1.5.612.0 or later [M3]. Whether pre-authentication checks the upgrade itself, and whether `Origin` and cookies are passed unchanged: not documented. | Documented: supported. **Must be tested:** Origin and cookie on the upgrade. |
| **Heartbeat** | The browser sends a ping every 25 s and closes the socket if no pong comes within 5 s (`web/app.js:1042-1066`); the server answers (`backend/server.ts:13717-13718`). | Nothing on WebSocket idle limits. | **Must be tested** (10-minute idle step). |
| **Maximum connection duration** | Reconnects with backoff from 1 s to 30 s, 10 tries (`web/app.js:562-564`); a closed socket is a detach, the terminal keeps running. | Nothing on a maximum WebSocket duration. | **Must be tested** (long session; see open question 5). |
| **Time limit of ordinary requests** | Slowest routes: task checks wait for every check, up to 120 s each, before answering (`backend/server.ts:9041`, `backend/task-runner.ts:1247`); git push, pull and fetch up to 30 s (`backend/server.ts:12789`); upload body read up to 30 s (`backend/services/transfers.ts:52`). | Backend timeout 85 s by default, 180 s with "Long", cannot be extended [M2, M3]. (The deployment plan page says "more than 75 seconds" [M9]; the FAQ and tutorial say 85.) | Documented. Task checks can exceed it (slice 2). |
| **Request and response size** | Upload limit 25 MB (`backend/services/transfers.ts:11`) plus 64 KB form overhead; Bun refuses bodies over 26 MB (`backend/server.ts:13370`); downloads stream without a size cap (`backend/server.ts:10911-10931`). | No size limit documented. Documented: 500 requests per second per application, 750 per tenant, then 429 [M10]; POST bodies stream through the connector [M6]. | **Must be tested** (upload of 20 MB, download of 50 MB). |
| **Host header** | DeckTerm never builds an address from `Host` or forwarded headers (`browser-boundary.ts:6`; sign-in design, lines 608-609). Only the doctor's display reads them (`backend/server.ts:8268-8273`). | "Translate URLs in Headers": keep on "unless your application requires the original host header" [M3]; header and cookie translation is separate from body translation [M8]. Identical internal and external addresses are Microsoft's best practice [M2, M5]. | Documented enough: no effect on DeckTerm when internal and external addresses are identical. |
| **Origin header** | Every unsafe request and every WebSocket needs the outside origin in `TRUSTED_ORIGINS` (`browser-boundary.ts:12-13`, `26-29`). | Not documented whether the gate passes `Origin` unchanged or translates it. | **Must be tested** (steps 3-4). With identical addresses a translation would still yield the outside origin. |
| **Sign-in redirect address** | Comes from configuration, never from `Host` (sign-in design, line 608); must be `https://<outside address>/auth/callback` and `/auth/signed-out` (sign-in design, line 694). | With pre-authentication, a first visit to an address with `#` loses everything after `#` [M2]. DeckTerm's deep links use `?session=` (`web/service-worker.js:31-39`), not `#`. | Documented; no conflict found. |
| **Client address** | No address is stored in audit rows (`backend/services/foundation-state.ts:1590-1593`); the terminal rate limit is per person, not per address (`backend/services/terminal-rate-limiter.ts:1-8`). The planned sign-in limits (20 per address per minute, deny-row caps) use the **rightmost** `X-Forwarded-For` entry from a loopback peer in `nginx` mode (sign-in design, lines 300-307). | The connector "adds the X-Forwarded-For header field with the originating client IP address" [M7]; if the header already exists, the client address "is added to the end" [M1]. Each connector uses its own IP address towards the application [M7]. | Documented. Consequence: a TLS proxy that appends its peer makes the rightmost entry the **connector's** address, so every colleague shares one or a few sign-in buckets (slice 1). **Built:** with the connector hosts' addresses in `DECKTERM_SIGNIN_GATE_ADDRESSES`, DeckTerm counts against the entry the connector appended (slice 1); proven against the header shape Microsoft documents, not yet against a real connector. |
| **Cookies** | `__Host-deckterm_session`: `Secure`, `HttpOnly`, `SameSite=Lax`, `Path=/`, no `Domain` (sign-in design, lines 376-377). | The gate sets its own encrypted cookie [M6], with `SameSite=None` for its session cookies; HTTP-Only, Secure and Persistent settings as in condition 4; "application proxy translates the `Set-Cookie` header to its URLs" [M4]. Cookie names are not documented. | Documented: no name clash expected. **Must be tested:** that the translation leaves the `__Host-` cookie valid (it must stay host-only, `Path=/`). |
| **Service worker and web manifest** | `/service-worker.js` is registered by the page (`web/push-notifications.js:146`); it has no fetch handler, only push and notification click (`web/service-worker.js:66-129`). The manifest link has no `crossorigin` attribute (`web/index.html:13`). | Nothing on service workers, manifests or background fetches behind pre-authentication. | **Must be tested**, both with a live and with an expired gate session. |
| **Push notifications** | The server sends to the `https` endpoint in each subscription (`backend/services/push-notifications.ts:86`, `148`); a click opens a same-origin `/?session=<id>` (`web/service-worker.js:100-129`). | The gate is not involved in sending. After sign-in the gate "redirects the user back to the originally requested URL" [M6]. | Documented for the return after sign-in. **Must be tested:** the click with an expired gate session. The company firewall must let the server reach the push services outbound. |
| **Sign-out** | Revokes DeckTerm's session, closes its sockets with 4401, sends the browser to Entra's sign-out (sign-in design, lines 452-458, 475-478). | The gate's cookie carries an expiry "based on the token from Microsoft Entra ID" [M6]. Whether Entra sign-out ends the gate's cookie: not documented. | DeckTerm's own revocation ends access regardless. **Must be tested:** step 10. |
| **Session lifetime** | Absolute 12 h, idle 2 h, both owner decisions (sign-in design, lines 390-391); on expiry the sockets close with 4401. | The gate's cookie lives as long as the token; Persistent = No ends it with the browser [M4, M6]. Conditional Access sign-in frequency asks for a new sign-in; for browsers it is deferred "until the next user interaction" [M13]. Whether the gate closes an open WebSocket when its cookie expires: not documented. | **Must be tested** (slice 3). |
| **Outside address and certificate** | Needs one stable `https` origin for `TRUSTED_ORIGINS` and the redirect addresses. | Default domain `<app>-<tenant>.msappproxy.net`, or a custom domain: verified in Entra, PFX certificate with the private key and full chain, CNAME to `msappproxy.net` [M5]. External port is always 443 [M2]. Microsoft advises against its default suffixes for users [M9]. | Documented. Recommended: the company's own domain, the same name inside (split DNS [M5]). |

## 5. What DeckTerm would have to change

Candidate slices, not designs. Each says whether it is needed and which test proves it.

1. **Read the client address behind the connector. Built** (`DECKTERM_SIGNIN_GATE_ADDRESSES`,
   `backend/services/signin-limits.ts`). With the connector in front of the TLS proxy, the rightmost
   `X-Forwarded-For` entry is the connector, so the per-address sign-in limit (20 a minute) and the deny-row caps
   treated the whole company as one or a few addresses: a burst of colleagues signing in could get "too many
   attempts". The setting lists the connector hosts' exact addresses. When the rightmost entry is one of them
   (compared by value), DeckTerm counts against the entry directly before it, the one the connector appended
   [M1, M7]; it never reads further left and never skips twice, so a forged left-hand entry moves no bucket. A
   malformed list refuses the start; outside `nginx` mode the list does nothing and start-up warns. Unit and HTTP
   tests prove the rule. Limits that stay: it is proven against the header shape Microsoft documents, not against
   a real connector; many people behind one office NAT address still share one bucket; a listed address is
   trusted to append honestly, so list only hosts you run. nginx's real-IP module (`set_real_ip_from`,
   `real_ip_header X-Forwarded-For`, `real_ip_recursive on`) can also restore the client address, which then
   becomes the rightmost entry, but DeckTerm cannot see or check that configuration, so the setting is the
   documented way. Test on the real gate: one person starts sign-in 21 times within a minute and gets "Too many
   sign-in attempts" while a colleague on another network signs in at the same time; a forged left-hand
   `X-Forwarded-For` does not move either bucket.
2. **Task checks answer before the gate's time limit. Needed** if Tasks checks are used through the gate. The
   route waits for all checks, up to 120 s each (`backend/server.ts:9041`, `backend/task-runner.ts:1247`),
   while the gate gives up after 85 or 180 s [M2]. The route should answer at once and report results through the
   task's status. Test: a task with a check of `sleep 200`; the page shows the result instead of a gateway
   time-out.
3. **The page reacts to an expired gate session. Depends on the test.** When the gate's cookie has expired, a
   request from the page may get the gate's answer instead of DeckTerm's 401, and the sign-in design's rule (after
   a failed connect, ask `/api/auth/me`; section 5.4) may never see a 401. The page would then reload itself at
   the top level so the person meets the Microsoft sign-in. Test: Conditional Access sign-in frequency of 1 hour
   for the test group, page left open; after the hour, the page either recovers with one sign-in or loops.
4. **Origin translation. Probably not needed** with identical internal and external addresses. Test: steps 3-4
   pass with `TRUSTED_ORIGINS` set to the outside origin only.
5. **Upload size and time window. Depends on the test**, and on an owner decision if more than 25 MB is wanted.
   DeckTerm reads an upload within 30 s (`backend/services/transfers.ts:52`): 25 MB in 30 s needs about
   7 Mbit/s, which a phone may not have. Test: step 9 on mobile data.
6. **Manifest and service worker behind pre-authentication. Depends on the test.** If the browser fetches the
   manifest or the service worker script without the gate's cookie, "add to home screen" or notification set-up
   fails. Test: step 8, plus "add to home screen" on the test phone.
7. **Heartbeat interval or reconnect tuning. Depends on the test.** Needed only if the gate closes idle or
   long-lived WebSockets despite the 25-second heartbeat. Test: steps 5 and 6.
8. **Doctor checks for the gate. Needed.** Checks a server can run alone: loopback bind; `TRUSTED_ORIGINS` and
   redirect addresses equal the outside origin; the outside address answers an unsigned request with Microsoft's
   sign-in (condition 1); the TLS proxy forwards a WebSocket upgrade locally; outbound HTTPS reaches Entra and the
   push service hosts of stored subscriptions. Test: each check fails on a deliberately wrong setting.
9. **Sign-out also ends the gate session. Probably not needed**: DeckTerm's own revocation already ends access
   (sign-in design, section 5.5). Test: step 10.
10. **Outbound access for push. Probably not needed** as code: a firewall rule on the company side. Test: step 8.

## 6. The test for the company's IT

Before: DeckTerm installed with company sign-in; the gate application published with conditions 1-11; a test group
of two people; one phone on mobile data. About 15 minutes.

| # | Step | Expected | A failure means |
| --- | --- | --- | --- |
| 1 | In a private browser window, open `https://<outside address>/`. | Microsoft's sign-in page; nothing from DeckTerm is shown. | Passthrough is on (condition 1). Stop. |
| 2 | Sign in as a person **outside** the test group. | Microsoft refuses access. | Assignment is not required (condition 2). |
| 3 | Sign in as a test person. | Second factor asked; DeckTerm loads and is signed in (a second Microsoft sign-in may flash past without a prompt). | Loop: cookie or redirect address problem. "Untrusted origin" or 403: `Origin` changed by the gate (slice 4). Gateway error: connector cannot reach the TLS proxy, or certificate validation fails. |
| 4 | Open a terminal and type `echo hello`. | `hello` appears at once. | Upgrade refused or dropped: WebSocket, `Origin` or cookie not carried; check connector version 1.5.612.0 or later [M3]. |
| 5 | Leave the terminal untouched for 10 minutes, then type `date`. | Answer appears; no reconnect notice. | The gate has an idle limit shorter than DeckTerm's heartbeat; note the minute it dropped (slice 7). |
| 6 | On the phone with a terminal open, switch from Wi-Fi to mobile data. | Terminal reconnects within about 30 s and shows the same session. | Reconnect blocked by the gate (slice 3 or 7). |
| 7 | Optional: run `sleep 200` as a task check. | The result appears in the Tasks panel. | Gateway time-out after 85/180 s (slice 2). |
| 8 | On the phone, turn on notifications, run `sleep 60` in a terminal and lock the phone. | A "work finished" notification arrives when the command ends (`backend/server.ts:993-994`); tapping it opens DeckTerm on that terminal. The notice relies on DeckTerm's shell integration in that terminal, which tells the server that a command runs: if nothing arrives, check first that the tab showed the command as running. | No notification: the server cannot reach the push service, or the service worker did not register behind the gate (slice 6, 10). Sign-in loop on tap: slice 3. |
| 9 | Upload a 20 MB file (DeckTerm's own limit is 25 MB), then download a 50 MB file from the server; compare checksums. | Both complete; checksums match. | 413 or a time-out from the gate: undocumented size or time limit (slice 5). Same failure on a fast link: gate limit; only on mobile data: DeckTerm's 30-second window. |
| 10 | Sign out in DeckTerm, then press Back and try to type in a terminal. | The signed-out page; no terminal accepts input; a second tab with DeckTerm stops too. | DeckTerm did not revoke its session: a DeckTerm defect, stop the rollout. |
| 11 | Optional: an administrator turns on the gate's Maintenance Mode [M3]. | The phone loses access within the time Microsoft takes to apply it. | Note the delay: it is the company's emergency switch. |

**What a future `doctor` check could automate** (slice 8): step 1 (an unsigned request ends at Microsoft's
sign-in), the server side of steps 3-4 (loopback bind, matching `TRUSTED_ORIGINS` and redirect addresses, a local
WebSocket upgrade through the TLS proxy), and the outbound half of step 8 (the server reaches the push services).
Steps 2-6 and 8-11 through the gate need a real company account and a second factor, so they stay manual.

## 7. The fallback: option A

If the company says no to B, or the test fails in a way no slice can fix, DeckTerm stays inside the company network
and VPN. What changes:

- No gate, no connector, no Windows Server, no application proxy licence. Conditional Access still applies to
  DeckTerm's own Entra sign-in, because that is an ordinary Entra application [M15] (sign-in design, section 9).
- The TLS proxy listens on the company network; the firewall admits the office and VPN address ranges.
- The outside address becomes an internal name with an internal or public certificate; `TRUSTED_ORIGINS` and the
  redirect addresses name it.
- Slice 1 is not needed: the TLS proxy's peer is the real client (or the VPN's address). Slices 2, 3 and 6 are
  not needed unless the VPN or a company proxy adds its own limits. Slices 5, 7 and 8 keep their tests.
- Notifications still arrive on a phone without the VPN, because the server sends them outbound; opening the
  page from the notification needs the VPN connected. That is the owner's "react quickly" cost.

## 8. What the company must provide

| Item | Detail | Source |
| --- | --- | --- |
| Outside address and certificate | A name in a domain verified in Entra; a PFX certificate with private key and full chain; a CNAME to `msappproxy.net`; the same name resolving internally to the server (split DNS) | [M5] |
| Certificate on the server | For the same name, on the TLS proxy, trusted by the connector hosts (backend validation on) | [M3, M9] |
| Licence | Microsoft Entra ID P1 or P2 for the application proxy; P1 for Conditional Access | [M2, M16] |
| Application registrations | (a) the gate's enterprise application, with admin consent for `User.Read` (required for gate applications created after 30 June 2026); (b) DeckTerm's own sign-in registration, separate, as listed in the sign-in design, section 9. Microsoft warns not to change the gate application's public-client, credential or permission settings, so the two stay separate. | [M2, M3] |
| Connectors | Two or more Windows Server 2016 or later machines, TLS 1.2 on, HTTP/2 off in WinHTTP on Windows Server 2019 or later, outbound 80 and 443, able to reach the TLS proxy | [M9, M12] |
| Conditional Access | A policy targeting the gate application (and DeckTerm's registration): second factor, device and location rules | [M6, M15] |
| The allowed group | One group assigned to both applications; "Assignment required = Yes" | [M2] |
| Administrators | Application Administrator for publishing; Conditional Access needs its own role | [M9] |
| Firewall | TLS proxy port open only to the connector hosts (and the office, if so decided); the server reaches Entra and the browsers' push services outbound | this design |

## 9. Open questions

1. **Inside the office: through the gate or direct?** Microsoft says the gate "isn't designed for internal users"
   [M1], and split DNS sends them straight to the server [M5]. Then only DeckTerm's own sign-in protects the
   office path. A security trade-off for the company and the owner.
2. **Upload size.** Is DeckTerm's 25 MB upload limit enough for the company? Raising it is a product decision.
3. **Session lengths.** Gate session (token lifetime, sign-in frequency) against DeckTerm's 12 h and 2 h. Too short
   and a phone asks for sign-in at every look; too long weakens sign-out. Company and owner decide together.
4. **Persistent gate cookie.** Microsoft advises "No" [M4]; on a phone that may mean a Microsoft sign-in after the
   browser is closed. Accept that friction, or accept the risk?
5. **Long-lived connections.** If the test shows the gate closes WebSockets after a fixed time, is a short
   reconnect acceptable for watching agents?
6. **Who looks after the connectors** and who is alerted when they are down: the owner's quick reaction depends on
   them.
7. **Tasks through the gate.** Will the company use Tasks checks from outside (slice 2 priority)?

## Sources

All read on 12 December 2026. "Updated" is the date the page itself gives.

| Ref | Page | Updated |
| --- | --- | --- |
| M1 | https://learn.microsoft.com/en-us/entra/identity/app-proxy/overview-what-is-app-proxy | 2026-12-07 |
| M2 | https://learn.microsoft.com/en-us/entra/identity/app-proxy/application-proxy-faq | 2026-11-09 |
| M3 | https://learn.microsoft.com/en-us/entra/identity/app-proxy/application-proxy-add-on-premises-application | 2026-07-10 |
| M4 | https://learn.microsoft.com/en-us/entra/identity/app-proxy/application-proxy-configure-cookie-settings | 2026-12-07 |
| M5 | https://learn.microsoft.com/en-us/entra/identity/app-proxy/how-to-configure-custom-domain | 2026-03-25 |
| M6 | https://learn.microsoft.com/en-us/entra/identity/app-proxy/application-proxy-security | 2026-05-01 |
| M7 | https://learn.microsoft.com/en-us/entra/identity/app-proxy/application-proxy-high-availability-load-balancing | 2026-03-25 |
| M8 | https://learn.microsoft.com/en-us/entra/identity/app-proxy/application-proxy-configure-hard-coded-link-translation | 2026-03-26 |
| M9 | https://learn.microsoft.com/en-us/entra/identity/app-proxy/conceptual-deployment-plan | 2026-03-27 |
| M10 | https://learn.microsoft.com/en-us/entra/identity/users/directory-service-limits-restrictions | 2026-12-07 |
| M11 | https://learn.microsoft.com/en-us/entra/global-secure-access/concept-connectors | 2026-09-28 |
| M12 | https://learn.microsoft.com/en-us/entra/global-secure-access/how-to-configure-connectors | 2026-09-28 |
| M13 | https://learn.microsoft.com/en-us/entra/identity/conditional-access/concept-session-lifetime | 2026-11-17 |
| M14 | https://learn.microsoft.com/en-us/entra/identity/app-proxy/application-proxy-configure-single-sign-on-with-headers | 2026-03-25 |
| M15 | https://learn.microsoft.com/en-us/entra/identity/conditional-access/concept-conditional-access-cloud-apps | 2026-11-17 |
| M16 | https://learn.microsoft.com/en-us/entra/identity/conditional-access/overview | 2026-04-28 |

Searched and not found on learn.microsoft.com (WebSearch and Context7 `/microsoftdocs/entra-docs`): a WebSocket
idle or maximum-duration limit, a request or response size limit, how `Origin` is handled, the gate's cookie
names, and service-worker or manifest behaviour behind pre-authentication.
