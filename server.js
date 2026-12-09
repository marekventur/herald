// Entry point for `node server.js` (pm2 runs exactly this).
//
// Loads .env, then .env.local, then .env.<NODE_ENV>.local, later files winning
// among themselves, as in default-app. Then registers tsx so the TypeScript sources run directly:
// there is no build step.
import { config as loadEnv } from "dotenv";

// Anything already in the process environment (pm2's env block: NODE_ENV,
// PORT, HERALD_PUBLIC_URL) wins over every file, so a stray NODE_ENV=production
// in a dev checkout's .env cannot switch on real pushes or backups.
const fromProcess = new Set(Object.keys(process.env));
const files = [".env", ".env.local", `.env.${process.env.NODE_ENV ?? "development"}.local`];
const merged = {};
for (const path of files) loadEnv({ path, processEnv: merged, override: true, quiet: true });
for (const [k, v] of Object.entries(merged)) if (!fromProcess.has(k)) process.env[k] = v;

const { register } = await import("tsx/esm/api");
register();
await import("./src/main.ts");
