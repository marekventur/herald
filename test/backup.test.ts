import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { removeStaleBackups } from "../src/backup.ts";
import { openDb } from "../src/db.ts";

test("stale backup copies in data/ are removed at startup; recent ones and nothing else stay", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "herald-backup-"));
  try {
    const db = openDb(path.join(dir, "app.db"));
    const old = path.join(dir, ".backup-herald.db-1765249200000");
    fs.writeFileSync(old, "partial");
    const hourAgo = new Date(Date.now() - 60 * 60_000);
    fs.utimesSync(old, hourAgo, hourAgo);
    fs.writeFileSync(path.join(dir, ".backup-herald.db-running"), "in progress");
    removeStaleBackups(db);
    assert.deepEqual(fs.readdirSync(dir).sort(), [".backup-herald.db-running", "app.db", "app.db-shm", "app.db-wal"]);
    db.close();
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
