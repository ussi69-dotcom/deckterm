import { describe, expect, test } from "bun:test";
import { parse as olderParse } from "node:url";
import {
  PUSH_SERVICE_HOSTS,
  checkPushEndpoint,
  readPushExtraHosts,
} from "./push-endpoint-hosts";
import { settingRelationWarnings } from "../settings-check";

describe("push endpoint hosts", () => {
  test("the endpoints browsers hand out are accepted", () => {
    for (const endpoint of [
      "https://fcm.googleapis.com/fcm/send/abc:def",
      "https://fcm.googleapis.com/wp/abc-def",
      "https://jmt17.google.com/fcm/send/abc:def",
      "https://updates.push.services.mozilla.com/wpush/v2/gAAAAAB",
      "https://web.push.apple.com/QGuQyavXutnMH",
      "https://wns2-par02p.notify.windows.com/w/?token=BQYAAAD%2b",
    ]) {
      const check = checkPushEndpoint(endpoint);
      expect(check).toEqual({
        ok: true,
        host: new URL(endpoint).hostname,
        href: endpoint,
      });
    }
  });

  test("a host that is no push service is refused, with the host", () => {
    for (const [endpoint, host] of [
      ["https://intranet.example.test/admin", "intranet.example.test"],
      ["https://localhost/x", "localhost"],
      ["https://10.0.0.5/x", "10.0.0.5"],
      ["https://169.254.169.254/latest/meta-data", "169.254.169.254"],
      ["https://[::1]/x", "[::1]"],
      // A listed name as a part of another name.
      ["https://fcm.googleapis.com.example.test/x", "fcm.googleapis.com.example.test"],
      ["https://evilfcm.googleapis.com/x", "evilfcm.googleapis.com"],
      ["https://other.google.com/x", "other.google.com"],
      ["https://android.googleapis.com/gcm/send/x", "android.googleapis.com"],
      ["https://fcm.googleapis.com./x", "fcm.googleapis.com."],
      // "*." covers the names below, never the name itself.
      ["https://push.apple.com/x", "push.apple.com"],
      ["https://notify.windows.com/x", "notify.windows.com"],
      ["https://xpush.apple.com/x", "xpush.apple.com"],
    ] as const) {
      expect(checkPushEndpoint(endpoint)).toEqual({
        ok: false,
        reason: "endpoint_host_not_allowed",
        host,
      });
    }
  });

  test("a listed host with another port, a user name or a password is refused", () => {
    for (const endpoint of [
      "https://fcm.googleapis.com:8443/fcm/send/abc",
      "https://user@fcm.googleapis.com/fcm/send/abc",
      "https://user:secret@fcm.googleapis.com/fcm/send/abc",
      // What looks like the listed host is the user name here.
      "https://fcm.googleapis.com@intranet.example.test/x",
    ]) {
      const check = checkPushEndpoint(endpoint);
      expect(check.ok).toBe(false);
      if (!check.ok) expect(check.reason).toBe("endpoint_host_not_allowed");
    }
  });

  test("no https address is an invalid endpoint", () => {
    for (const endpoint of [
      "http://fcm.googleapis.com/fcm/send/abc",
      "file:///etc/passwd",
      "fcm.googleapis.com/fcm/send/abc",
      "",
    ]) {
      expect(checkPushEndpoint(endpoint)).toEqual({
        ok: false,
        reason: "invalid_endpoint",
      });
    }
  });

  test("what is sent is the address as the check read it", () => {
    // A backslash and upper-case letters: the check reads the listed host,
    // and the text handed to the sender says so in plain form.
    const check = checkPushEndpoint("https://FCM.googleapis.com\\fcm/send/abc");
    expect(check).toEqual({
      ok: true,
      host: "fcm.googleapis.com",
      href: "https://fcm.googleapis.com/fcm/send/abc",
    });
    // A tab inside the host is dropped by the parser; the result is another,
    // unlisted host and is refused.
    expect(checkPushEndpoint("https://fcm.googleapis.com\t.example.test/x").ok).toBe(false);
  });

  test("the push library's older address parser reads the checked host out of what is sent", () => {
    // web-push reads the endpoint with Node's older url.parse; the check
    // reads it with the standard parser. The sender gets `href`, and both
    // parsers must agree on it, in this runtime.
    for (const endpoint of [
      "https://fcm.googleapis.com/fcm/send/abc:def",
      "https://updates.push.services.mozilla.com/wpush/v2/gAAAAAB",
      "https://web.push.apple.com/QGuQyavXutnMH",
      "https://wns2-par02p.notify.windows.com/w/?token=BQYAAAD%2b",
      "https://FCM.googleapis.com\\fcm/send/abc",
      "https://fcm.googleapis.com:443/fcm/send/abc",
      "https://fcm.googleapis.com/a/../b?x=@intranet.example.test#@other.example.test",
      "https://fcm.googleapis.com?@intranet.example.test/",
      "https://fcm.googleapis.com#@intranet.example.test/",
    ]) {
      const check = checkPushEndpoint(endpoint);
      expect(check.ok).toBe(true);
      if (!check.ok) continue;
      const older = olderParse(check.href);
      expect(older.protocol).toBe("https:");
      expect(older.hostname).toBe(check.host);
      expect(older.port).toBeNull();
      expect(older.auth).toBeNull();
    }
  });

  test("extra hosts: exact names and names below a wildcard", () => {
    const extra = ["push.example.test", "*.push.corp.example"];
    expect(checkPushEndpoint("https://push.example.test/device", extra).ok).toBe(true);
    expect(checkPushEndpoint("https://a.push.corp.example/device", extra).ok).toBe(true);
    expect(checkPushEndpoint("https://push.corp.example/device", extra).ok).toBe(false);
    expect(checkPushEndpoint("https://other.example.test/device", extra).ok).toBe(false);
    expect(checkPushEndpoint("https://push.example.test/device").ok).toBe(false);
  });

  test("the built-in list holds host names only", () => {
    expect(PUSH_SERVICE_HOSTS).toEqual([
      "fcm.googleapis.com",
      "jmt17.google.com",
      "updates.push.services.mozilla.com",
      "*.push.apple.com",
      "*.notify.windows.com",
    ]);
  });

  test("the setting is read as host names; anything else is counted and ignored", () => {
    expect(readPushExtraHosts({})).toEqual({ hosts: [], rejected: 0 });
    expect(
      readPushExtraHosts({
        DECKTERM_PUSH_EXTRA_HOSTS:
          " Push.Example.test , *.push.corp.example ,, push.example.test, 10.0.0.1, localhost, *, *.com, https://push.example.test, push.example.test:8443, push.example.test/path, [::1]",
      }),
    ).toEqual({
      hosts: ["push.example.test", "*.push.corp.example"],
      rejected: 8,
    });
  });

  test("start-up warns about ignored entries by their number, never by their text", () => {
    expect(settingRelationWarnings({})).toEqual([]);
    expect(
      settingRelationWarnings({ DECKTERM_PUSH_EXTRA_HOSTS: "push.example.test" }),
    ).toEqual([]);
    const warnings = settingRelationWarnings({
      DECKTERM_PUSH_EXTRA_HOSTS: "push.example.test, pasted-secret-value, 10.0.0.1",
    });
    expect(warnings).toHaveLength(1);
    expect(warnings[0].level).toBe("warning");
    expect(warnings[0].key).toBe("DECKTERM_PUSH_EXTRA_HOSTS");
    expect(warnings[0].problem).toContain("2 entries that are not host names");
    expect(warnings[0].problem).not.toContain("pasted-secret-value");
    expect(warnings[0].fix).not.toContain("pasted-secret-value");
  });
});
