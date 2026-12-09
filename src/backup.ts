import fs from "node:fs";
import path from "node:path";
import type { DB } from "./db.ts";

/**
 * Nightly SQLite backup to GCS, as default-app and Before the Board do it.
 *
 * Uses SQLite's online backup API, not a file copy: with WAL on, a plain copy
 * of a live DB can capture a torn state. Item content is AES-GCM sealed in the
 * DB, so the object in the bucket is ciphertext for everything sensitive. The
 * server holds no content key: it lives only with the account's devices.
 *
 * Guarded on NODE_ENV, not on credentials: a dev copy with the same .env must
 * never overwrite production's backup.
 */

const IS_PRODUCTION = process.env.NODE_ENV === "production";
const BUCKET = process.env.GCS_BACKUP_BUCKET ?? "general-backup-marekventur";
const OBJECT = process.env.GCS_BACKUP_OBJECT ?? `${process.env.NAME ?? "herald"}.db`;

function credentials(): object | null {
  // A key file is preferred: inline JSON in env files is fragile (see ~/CLAUDE.md
  // on EnvironmentFile mangling \n in the PEM). Inline is accepted for parity
  // with default-app.
  const file = process.env.GCS_BACKUP_KEY_FILE;
  if (file) return JSON.parse(fs.readFileSync(file, "utf8"));
  const inline = process.env.GCS_BACKUP_CREDENTIALS;
  return inline ? JSON.parse(inline) : null;
}

export async function runBackup(db: DB): Promise<void> {
  const creds = credentials();
  if (!creds) {
    console.warn("[backup] No GCS credentials (GCS_BACKUP_KEY_FILE / GCS_BACKUP_CREDENTIALS); skipping");
    return;
  }
  const { Storage } = await import("@google-cloud/storage");
  // Beside the database, not in /tmp: /tmp is RAM on vps3, and data/ is the one
  // directory the app user owns (0700). The process umask (main.ts) makes it 0600.
  const tmp = path.join(path.dirname(db.name), `.backup-${OBJECT}-${Date.now()}`);
  console.log("[backup] Starting DB backup...");
  try {
    await db.backup(tmp);
    fs.chmodSync(tmp, 0o600);
    await new Storage({ credentials: creds }).bucket(BUCKET).upload(tmp, { destination: OBJECT });
    console.log(`[backup] Uploaded to gs://${BUCKET}/${OBJECT}`);
  } finally {
    // Also after a failed backup, so no partial copy is left in data/.
    fs.rmSync(tmp, { force: true });
  }
}

function msUntil(hourUtc: number): number {
  const now = new Date();
  const next = new Date(now);
  next.setUTCHours(hourUtc, 0, 0, 0);
  if (next.getTime() <= now.getTime()) next.setUTCDate(next.getUTCDate() + 1);
  return next.getTime() - now.getTime();
}

/**
 * A backup killed mid-way (SIGKILL, power) leaves its full copy in data/:
 * remove any older than 10 minutes at startup. Younger ones may belong to a
 * `backup:now` still running. Never stops startup.
 */
export function removeStaleBackups(db: DB, now = Date.now()): void {
  if (db.name === ":memory:") return;
  try {
    const dir = path.dirname(db.name);
    for (const f of fs.readdirSync(dir)) {
      if (!f.startsWith(".backup-")) continue;
      const file = path.join(dir, f);
      if (now - fs.statSync(file).mtimeMs < 10 * 60_000) continue;
      fs.rmSync(file, { force: true });
      console.log(`[backup] Removed stale ${f}`);
    }
  } catch (err) {
    console.error("[backup] Couldn't clean up stale backups:", err);
  }
}

export function scheduleDbBackup(db: DB, hourUtc = 3): void {
  removeStaleBackups(db);
  if (!IS_PRODUCTION) {
    console.log("[backup] Skipped (not production).");
    return;
  }
  const next = () => {
    const delay = msUntil(hourUtc);
    console.log(`[backup] Next backup at ${hourUtc}:00 UTC (in ${Math.round(delay / 60000)} min)`);
    setTimeout(async () => {
      try {
        await runBackup(db);
      } catch (err) {
        console.error("[backup] Backup failed:", err);
      }
      next();
    }, delay).unref();
  };
  next();
}
