/**
 * TEST SCAFFOLDING: a Bun preload for the fresh-install-signin CI job
 * (installer slice 15). Never loaded by the product, never installed by the
 * installer or shipped in a release: the job copies this one file into the
 * service account's test-only folder and names it in a test-only drop-in.
 *
 * DeckTerm with company sign-in talks to Microsoft Entra ID at
 * https://login.microsoftonline.com (the issuer the installer derives from the
 * tenant). On the CI machine a stand-in issuer answers instead, on
 * 127.0.0.1. This preload sends exactly the requests to that address to the
 * stand-in and nothing else. DeckTerm still checks everything it checks
 * against Entra: the issuer in the discovery answer, the signature of the ID
 * token against the published keys, the audience, the tenant, the nonce.
 * Self-contained on purpose (no import): it is copied as one file.
 */

const ENTRA = "https://login.microsoftonline.com/";

/** The stand-in's address for a request to Entra, or null for any other
 *  address. Only a plain http://127.0.0.1:<port> stand-in is honoured. */
export function redirectedEntraUrl(url: string, to: string | undefined): string | null {
  if (!to || !/^http:\/\/127\.0\.0\.1:[0-9]{1,5}$/.test(to)) return null;
  return url.startsWith(ENTRA) ? to + "/" + url.slice(ENTRA.length) : null;
}

const to = process.env.DECKTERM_E2E_ENTRA_TO;
if (to) {
  const realFetch = globalThis.fetch;
  const redirected = ((input: Parameters<typeof fetch>[0], init?: RequestInit) => {
    const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
    const target = redirectedEntraUrl(url, to);
    if (target === null) return realFetch(input, init);
    return input instanceof Request ? realFetch(new Request(target, input), init) : realFetch(target, init);
  }) as typeof fetch;
  globalThis.fetch = Object.assign(redirected, realFetch);
}
