/**
 * Host-side admin: run on the server box with direct DB access.
 *
 *   npm run admin -- bootstrap NAME           create an account; print its admin token
 *   npm run admin -- admin-token ACCOUNT_ID   mint another admin token
 *   npm run admin -- accounts                 list accounts
 *
 * Everything else (the account key, agents, devices) goes through the HTTP API
 * with the admin token: `herald init`, `herald agent add`, `herald device add`.
 */
import path from "node:path";

// The app runs as its own user, which owns data/. Run as root, this would
// create root-owned database files (app.db, -wal, -shm) that the app can't
// write, and it would crash-loop until the next deploy repaired ownership.
if (process.getuid?.() === 0 && process.env.HERALD_ALLOW_ROOT !== "1") {
  console.error("Refusing to run as root. Run it as the user the server runs as, with a home that user can write to:");
  console.error("  sudo -u APP_USER env HOME=DIR npm run ...");
  process.exit(2);
}
// Files it creates (database, WAL, backup copy) are the app user's only, as in main.ts.
process.umask(0o077);

await import("./env.ts");

const { loadConfig } = await import("./config.ts");
const { openDb } = await import("./db.ts");
const { LogTransport } = await import("./push/transport.ts");
const { Herald } = await import("./service.ts");

const config = loadConfig();
const db = openDb(config.dbPath);
const herald = new Herald({ db, push: new LogTransport(), publicUrl: config.publicUrl });

const [cmd, arg] = process.argv.slice(2);
switch (cmd) {
  case "bootstrap": {
    if (!arg) throw new Error("usage: bootstrap NAME");
    const { accountId, adminToken } = herald.createAccount(arg);
    console.error(`account ${accountId} (${arg}) created in ${path.resolve(config.dbPath)}. Admin token (shown once):`);
    console.log(adminToken);
    break;
  }
  case "admin-token": {
    const id = Number(arg);
    if (!db.prepare("SELECT 1 FROM accounts WHERE id = ?").get(id)) throw new Error(`no account ${arg}`);
    console.log(herald.createAdminToken(id, "admin-cli"));
    break;
  }
  case "accounts": {
    for (const a of db.prepare("SELECT id, name, tz, quiet_start, quiet_end FROM accounts").all()) console.log(JSON.stringify(a));
    break;
  }
  default:
    console.error("usage: npm run admin -- bootstrap NAME | admin-token ACCOUNT_ID | accounts");
    process.exit(2);
}
db.close();
