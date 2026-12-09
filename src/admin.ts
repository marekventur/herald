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
import { config as loadEnv } from "dotenv";

// On vps3 the app runs as `herald` and owns data/. Run as root, this would
// create root-owned database files (app.db, -wal, -shm) that the app can't
// write, and it would crash-loop until the next deploy repaired ownership.
if (process.getuid?.() === 0 && process.env.HERALD_ALLOW_ROOT !== "1") {
  console.error("Refusing to run as root. Run as the app user:");
  console.error("  sudo -u herald env HOME=/var/www/herald/data npm run ...");
  process.exit(2);
}
// Files it creates (database, WAL, backup copy) are the app user's only, as in main.ts.
process.umask(0o077);

loadEnv({ quiet: true });
loadEnv({ path: ".env.local", override: true, quiet: true });
loadEnv({ path: `.env.${process.env.NODE_ENV ?? "development"}.local`, override: true, quiet: true });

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
    console.error(`account ${accountId} (${arg}) created. Admin token (shown once):`);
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
