import path from "node:path";
import { createApp } from "./app.ts";
import { scheduleDbBackup } from "./backup.ts";
import { loadConfig } from "./config.ts";
import { openDb } from "./db.ts";
import { ApnsTransport, LogTransport, type PushTransport } from "./push/transport.ts";
import { Herald } from "./service.ts";

const TICK_MS = 5_000;

// Everything this process creates (the database, its WAL, backup copies) is
// readable by its own user only.
process.umask(0o077);

const config = loadConfig();
const db = openDb(config.dbPath);
const push: PushTransport = config.push === "apns" ? new ApnsTransport(config.apns) : new LogTransport();
const herald = new Herald({ db, push, publicUrl: config.publicUrl });

console.log(
  `[herald] ${config.production ? "production" : "development"}; push=${push.name}` +
    (push.name === "apns" ? ` key=${config.apns.keyId} topic=${config.apns.topic}` : "")
);
console.log(`[herald] database ${path.resolve(config.dbPath)}`);

const app = createApp(herald);
const server = app.listen(config.port, config.host, () => {
  console.log(`[herald] listening on http://${config.host}:${config.port}`);
});
// Long-polls hold a request up to 120 s; keep Node's own timeouts out of the way.
// Receiving a request must finish in time (security review L1); long-polls are unaffected, because these
// limits cover the request coming in, not the response going out.
server.requestTimeout = 120_000; // a 6 MB item PUT on a slow uplink; headers still have to arrive in 15 s
server.headersTimeout = 15_000;

let ticking = false;
const timer = setInterval(async () => {
  if (ticking) return;
  ticking = true;
  try {
    await herald.tick();
  } catch (err) {
    console.error("[tick] failed:", err);
  } finally {
    ticking = false;
  }
}, TICK_MS);

scheduleDbBackup(db);

function shutdown(signal: string) {
  console.log(`[herald] ${signal}: shutting down`);
  clearInterval(timer);
  server.close();
  server.closeAllConnections();
  push.close?.();
  db.close();
  process.exit(0);
}
process.on("SIGINT", () => shutdown("SIGINT"));
process.on("SIGTERM", () => shutdown("SIGTERM"));
