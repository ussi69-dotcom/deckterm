// Per-device standards-based Web Push lifecycle. Permission is requested only
// from enable(), which is called by a direct Settings interaction.

function base64UrlToUint8Array(value) {
  const padding = "=".repeat((4 - (value.length % 4)) % 4);
  const base64 = (value + padding).replace(/-/g, "+").replace(/_/g, "/");
  const raw = atob(base64);
  return Uint8Array.from(raw, (character) => character.charCodeAt(0));
}

// True when `subscription` was made for a different server key than
// `publicKey` (the VAPID key pair was rotated): the push service refuses every
// push signed with the new key for it, while the page would still show
// "enabled". False when the browser does not report the key.
function subscriptionKeyMismatch(subscription, publicKey) {
  const key = subscription?.options?.applicationServerKey;
  if (!key || !publicKey) return false;
  const current = base64UrlToUint8Array(publicKey);
  const stored = new Uint8Array(key);
  if (stored.length !== current.length) return true;
  return stored.some((byte, index) => byte !== current[index]);
}

// Set while a subscription made for an earlier key has been dropped and not
// yet renewed, so a renewal that failed is retried on the next load.
const RENEW_PENDING_KEY = "deckterm.push.renewPending";

// How long a sign-out waits for push to be switched off on this device.
const SIGN_OUT_LIMIT_MS = 2000;

class PushNotificationManager {
  constructor({ windowRef, navigatorRef, fetchImpl, onChange } = {}) {
    this.windowRef =
      windowRef || (typeof window !== "undefined" ? window : null);
    this.navigatorRef =
      navigatorRef || (typeof navigator !== "undefined" ? navigator : null);
    this.fetchImpl =
      fetchImpl ||
      (typeof fetch === "function" ? fetch.bind(globalThis) : null);
    this.onChange = typeof onChange === "function" ? onChange : () => {};
    this.registration = null;
    this.subscription = null;
    this.config = null;
    this.state = "loading";
    this.error = null;
    this.renewPendingInPage = false;
  }

  supported() {
    return Boolean(
      this.windowRef?.Notification &&
      this.navigatorRef?.serviceWorker &&
      this.windowRef?.PushManager &&
      this.fetchImpl,
    );
  }

  setState(state, error = null) {
    this.state = state;
    this.error = error;
    this.onChange(this.getStatus());
  }

  getStatus() {
    const permission = this.windowRef?.Notification?.permission || "default";
    const descriptions = {
      loading: "Checking this device…",
      unsupported: "This browser does not support Web Push.",
      unavailable:
        this.config?.available === false
          ? "Push notifications are not available for this account."
          : "The DeckTerm server has not been configured with push keys yet.",
      blocked:
        "Notifications are blocked in browser or system settings for DeckTerm.",
      ready:
        "Send an operating-system notification when an agent or command finishes. Each device is enabled separately.",
      enabled:
        "Enabled on this device. On iPhone/iPad, DeckTerm must remain installed as a Home Screen web app.",
      error: this.error || "Push notification setup failed. Try again.",
    };
    return {
      state: this.state,
      supported: this.supported(),
      configured: Boolean(this.config?.configured && this.config?.publicKey),
      permission,
      enabled: Boolean(this.subscription),
      busy: this.state === "loading",
      description: descriptions[this.state] || descriptions.error,
    };
  }

  async loadConfig() {
    const response = await this.fetchImpl("/api/notifications/push");
    // Refused: this account has no push notifications. That is an answer, not
    // a failure to try again.
    if (response.status === 403) {
      this.config = { available: false, configured: false, publicKey: null };
      return this.config;
    }
    if (!response.ok) throw new Error("Push configuration is unavailable.");
    const body = await response.json();
    this.config = {
      // false: the server answered for an actor without push rights.
      available: body?.available !== false,
      configured: Boolean(body?.configured),
      publicKey:
        typeof body?.publicKey === "string" && body.publicKey
          ? body.publicKey
          : null,
    };
    return this.config;
  }

  // Drops a subscription made for an earlier server key: the server row
  // first (as disable() does), then the browser's. Best effort: a failure
  // leaves a row whose pushes the push service refuses.
  async dropStaleSubscription(subscription) {
    await this.fetchImpl("/api/notifications/push", {
      method: "DELETE",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ endpoint: subscription.endpoint }),
    }).catch(() => null);
    await subscription.unsubscribe().catch(() => false);
  }

  // The mark lives in localStorage so it survives a reload; this page also
  // keeps it in memory for a browser where storage is unavailable.
  renewPending() {
    if (this.renewPendingInPage) return true;
    try {
      return this.windowRef?.localStorage?.getItem(RENEW_PENDING_KEY) === "1";
    } catch {
      return false;
    }
  }

  setRenewPending(pending) {
    this.renewPendingInPage = Boolean(pending);
    try {
      if (pending)
        this.windowRef?.localStorage?.setItem(RENEW_PENDING_KEY, "1");
      else this.windowRef?.localStorage?.removeItem(RENEW_PENDING_KEY);
    } catch {}
  }

  async subscribeWithKey(registration, publicKey) {
    return registration.pushManager.subscribe({
      userVisibleOnly: true,
      applicationServerKey: base64UrlToUint8Array(publicKey),
    });
  }

  async ensureRegistration() {
    if (this.registration) return this.registration;
    this.registration = await this.navigatorRef.serviceWorker.register(
      "/service-worker.js",
      { scope: "/" },
    );
    return this.registration;
  }

  async persistSubscription(subscription) {
    const response = await this.fetchImpl("/api/notifications/push", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ subscription: subscription.toJSON() }),
    });
    if (!response.ok) {
      const body = await response.json().catch(() => ({}));
      const error = new Error(
        body?.error || "Could not save this push subscription.",
      );
      error.reason = body?.reason;
      throw error;
    }
  }

  async initialize() {
    if (!this.supported()) {
      this.setState("unsupported");
      return this.getStatus();
    }
    this.setState("loading");
    try {
      const config = await this.loadConfig();
      if (!config.configured || !config.publicKey) {
        this.setState("unavailable");
        return this.getStatus();
      }
      if (this.windowRef.Notification.permission === "denied") {
        this.setState("blocked");
        return this.getStatus();
      }
      const registration = await this.ensureRegistration();
      this.subscription = await registration.pushManager.getSubscription();
      if (
        this.subscription &&
        subscriptionKeyMismatch(this.subscription, config.publicKey)
      ) {
        // The server key was rotated: drop the old subscription, remember
        // that it needs renewing, and renew below.
        this.setRenewPending(true);
        await this.dropStaleSubscription(this.subscription);
        this.subscription = null;
      }
      if (
        !this.subscription &&
        this.renewPending() &&
        this.windowRef.Notification.permission === "granted"
      ) {
        // Permission is granted, so no prompt. A failure keeps the mark and
        // the next load tries again; without permission the device is
        // offered Enable (permission is asked only from enable()).
        this.subscription = await this.subscribeWithKey(
          registration,
          config.publicKey,
        ).catch(() => null);
      }
      if (this.subscription) {
        // Heal a server row lost to a restore or database rollback.
        try {
          await this.persistSubscription(this.subscription);
        } catch (error) {
          if (error?.reason !== "endpoint_conflict") throw error;
          // The subscription is another account's: this browser gives it up,
          // and the person signed in now switches push on with a press. While
          // the browser does not let go of it, this device is not clean: the
          // error stands, and nothing is forgotten.
          const gone = await this.subscription.unsubscribe().catch(() => false);
          if (!gone) throw error;
          this.subscription = null;
        }
        this.setRenewPending(false);
      }
      this.setState(this.subscription ? "enabled" : "ready");
    } catch (error) {
      this.setState(
        "error",
        error instanceof Error ? error.message : "Push setup failed.",
      );
    }
    return this.getStatus();
  }

  async enable() {
    if (!this.supported()) {
      this.setState("unsupported");
      return false;
    }
    this.setState("loading");
    let created = null;
    try {
      const config = this.config || (await this.loadConfig());
      if (!config.configured || !config.publicKey) {
        this.setState("unavailable");
        return false;
      }
      const permission = await this.windowRef.Notification.requestPermission();
      if (permission !== "granted") {
        this.setState(permission === "denied" ? "blocked" : "ready");
        return false;
      }
      const registration = await this.ensureRegistration();
      let subscription = await registration.pushManager.getSubscription();
      if (
        subscription &&
        subscriptionKeyMismatch(subscription, config.publicKey)
      ) {
        await this.dropStaleSubscription(subscription);
        subscription = null;
      }
      if (!subscription) {
        subscription = await this.subscribeWithKey(
          registration,
          config.publicKey,
        );
        created = subscription;
      }
      await this.persistSubscription(subscription);
      this.subscription = subscription;
      this.setRenewPending(false);
      this.setState("enabled");
      return true;
    } catch (error) {
      if (created) await created.unsubscribe().catch(() => false);
      this.subscription = null;
      this.setState(
        "error",
        error instanceof Error ? error.message : "Push setup failed.",
      );
      return false;
    }
  }

  async disable() {
    this.setState("loading");
    try {
      const registration = await this.ensureRegistration();
      const subscription =
        this.subscription || (await registration.pushManager.getSubscription());
      if (subscription) {
        const response = await this.fetchImpl("/api/notifications/push", {
          method: "DELETE",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ endpoint: subscription.endpoint }),
        });
        if (!response.ok) {
          throw new Error("Could not disable push on the server.");
        }
        await subscription.unsubscribe();
      }
      this.subscription = null;
      this.setState("ready");
      return true;
    } catch (error) {
      this.setState(
        "error",
        error instanceof Error ? error.message : "Could not disable push.",
      );
      return false;
    }
  }

  // Signing out: this device stops showing the person's notifications, and
  // they switch push on again after signing back in. Never rejects, and never
  // takes longer than `limitMs`.
  async disableForSignOut(limitMs = SIGN_OUT_LIMIT_MS) {
    let timer = null;
    try {
      this.setRenewPending(false);
      if (!this.supported() || this.state === "unavailable") return;
      const limit = new Promise((resolve) => {
        timer = setTimeout(resolve, limitMs);
      });
      // Its own catch: it may fail after the limit, when nobody waits for it.
      const off = this.disable().catch(() => false);
      await Promise.race([off, limit]);
    } catch {
      // The sign-out goes on.
    } finally {
      clearTimeout(timer);
    }
  }

  async setEnabled(enabled) {
    return enabled ? this.enable() : this.disable();
  }

  hasActiveSubscription() {
    return Boolean(this.subscription);
  }

  async showLocalFallback(title, options) {
    if (this.hasActiveSubscription()) return false;
    if (this.windowRef?.Notification?.permission !== "granted") return false;
    try {
      // Desktop browsers support the page constructor and it keeps existing
      // behavior/testability. Mobile browsers may reject it, then the service
      // worker registration provides the standards-based fallback.
      new this.windowRef.Notification(title, options);
      return true;
    } catch {
      try {
        const registration = await this.ensureRegistration();
        await registration.showNotification(title, options);
        return true;
      } catch {
        return false;
      }
    }
  }
}

const PushNotifications = {
  base64UrlToUint8Array,
  subscriptionKeyMismatch,
  PushNotificationManager,
};

if (typeof window !== "undefined") window.PushNotifications = PushNotifications;
if (typeof module !== "undefined" && module.exports) {
  module.exports = PushNotifications;
}
