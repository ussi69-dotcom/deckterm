# Setup and the server's own token check (delivery record)

Built on `fix/setup-keeps-token-check`. Each change came with tests that failed before it.

## What happened

DeckTerm verifies Cloudflare Access's signed token itself when `CF_ACCESS_REQUIRED=1` is set with a team name and an
audience, in any publish mode. In `cloudflare-tunnel` mode the server otherwise trusts the e-mail header the tunnel
adds, and everyone who is signed in may use Setup. On a tunnel server that had the token check on, "Apply safe
settings" with the tunnel profile (the one the page sends there) wrote `CF_ACCESS_REQUIRED=0` without saying so:
the profile set the key without looking at it, and the check in front of every write compares ranks, where tunnel
mode has one rank with the token check on and off. After the next restart the server no longer verified the token.

## The rules now (`backend/onboarding-doctor.ts`, `backend/startup-config.ts`)

- The tunnel profile leaves a token check that is on as it is: Apply does not write the key, and neither Apply's
  answer nor the doctor's report names it as a change.
- The check in front of every write from Setup (Apply and every fix) has a rule of its own beside the rank, in every
  publish mode: when the running server or the settings file verifies the token, the settings after the write must
  verify it too (the switch on, a team name, at least one audience). Otherwise the write is refused with a sentence
  and nothing is written. The one exception is a change to company sign-in outside tunnel mode, which is DeckTerm's
  own check as well. The rank of tunnel mode is unchanged.
- While the running server verifies the token, a write from Setup must also leave the team name and the set of
  audiences as the settings have them. A write that names another team, another audience or one more audience is
  refused: tokens of that team or application would otherwise be let in after the next restart.
- The "Configure Cloudflare Access" fix and the settings text to copy keep a team name and an audience that are
  set; example values appear only where a server has none.
- Start-up refuses `CF_ACCESS_REQUIRED=1` with an audience setting that names no audience (only commas and
  spaces): the server would otherwise not compare a token's audience at all.

## Limits that stay

Before the restart that starts the token check, while only the settings file asks for it, the team name and the
audience can still be entered and corrected from the page. In tunnel mode without the token check, everyone who is
signed in can still apply a stricter profile. A settings file changed by hand on the server is not covered: a
person with a shell on the server can lower any check, which is the documented way to do it.
