import { startWebServer } from "./server";
import { StartupConfigError, shownHost } from "./startup-config";
import { BrokerStartupError } from "./services/broker-client";

const PORT = parseInt(process.env.PORT || "4174", 10);
const HOST = process.env.HOST || "127.0.0.1";

console.log(`Starting web-terminal server on http://${shownHost(HOST)}:${PORT}`);
try {
  await startWebServer(HOST, PORT);
} catch (err) {
  if (err instanceof StartupConfigError || err instanceof BrokerStartupError) {
    // A configuration or broker-version refusal: plain lines, no stack trace.
    console.error(err.message);
    process.exit(1);
  }
  if (shownHost(HOST) !== HOST) {
    // The host is not printable (for example it swallowed the next lines of
    // the settings file): print the message without it and without a stack,
    // which repeats the message.
    const message = err instanceof Error ? err.message : String(err);
    console.error(
      "[FATAL] Failed to start web-terminal server:",
      message.split(HOST).join(shownHost(HOST)),
    );
    process.exit(1);
  }
  console.error("[FATAL] Failed to start web-terminal server:", err);
  process.exit(1);
}
