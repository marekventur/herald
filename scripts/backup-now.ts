// Run the GCS backup once, now. Production only, like the nightly job:
//   NODE_ENV=production npm run backup:now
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

await import("../src/env.ts");

if (process.env.NODE_ENV !== "production") {
  console.log("[backup] Skipped (not production).");
  process.exit(0);
}
const { openDb } = await import("../src/db.ts");
const { runBackup } = await import("../src/backup.ts");
const db = openDb(process.env.DATABASE_PATH ?? "data/app.db");
await runBackup(db);
db.close();
