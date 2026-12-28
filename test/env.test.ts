import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { promisify } from "node:util";

const ROOT = path.resolve(import.meta.dirname, "..");
const TSX = import.meta.resolve("tsx");

/** Runs `admin accounts` in a directory holding these env files, and returns the database it opened. */
async function databaseUsed(files: Record<string, string>, env: Record<string, string> = {}): Promise<string> {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "herald-env-")));
  try {
    for (const [name, text] of Object.entries(files)) fs.writeFileSync(path.join(dir, name), text);
    const { stderr } = await promisify(execFile)(
      process.execPath,
      ["--import", TSX, path.join(ROOT, "src/admin.ts"), "bootstrap", "test"],
      { cwd: dir, env: { PATH: process.env.PATH ?? "", HERALD_ALLOW_ROOT: "1", ...env } }
    );
    return path.relative(dir, /created in (.*)\. Admin token/.exec(stderr)![1]!);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

test("the admin script finds the same database as the server", async () => {
  // Everything in .env, as docs/self-hosting.md sets it up: no NODE_ENV needed on the command line.
  assert.equal(await databaseUsed({ ".env": "NODE_ENV=production\nDATABASE_PATH=env.db\n" }), "env.db");
  // The environment wins over every file, as in the server.
  const local = { ".env": "DATABASE_PATH=env.db\n", ".env.production.local": "DATABASE_PATH=prod.db\n" };
  assert.equal(await databaseUsed(local, { NODE_ENV: "production" }), "prod.db");
  assert.equal(await databaseUsed(local, { NODE_ENV: "production", DATABASE_PATH: "process.db" }), "process.db");
});
