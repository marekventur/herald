// Loads the env files into process.env, for the server (server.js) and the host-side scripts (admin,
// backup:now) alike: read differently, they could end up on different databases.
//
// .env, then .env.local, then .env.<NODE_ENV>.local, later files winning among themselves, as in
// default-app. Anything already in the process environment (pm2's env block: NODE_ENV, PORT,
// HERALD_PUBLIC_URL) wins over every file, so a stray NODE_ENV=production in a dev checkout's .env
// cannot switch on real pushes or backups.
import { config as loadEnv } from "dotenv";

const fromProcess = new Set(Object.keys(process.env));
const merged: Record<string, string> = {};
for (const path of [".env", ".env.local", `.env.${process.env.NODE_ENV ?? "development"}.local`]) {
  loadEnv({ path, processEnv: merged, override: true, quiet: true });
}
for (const [k, v] of Object.entries(merged)) if (!fromProcess.has(k)) process.env[k] = v;
