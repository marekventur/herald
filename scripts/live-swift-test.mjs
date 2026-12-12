#!/usr/bin/env node
// The whole chain, minus iOS: real server.js, real CLI, and HeraldCore's
// Swift client acting as the phone.
//
//   node scripts/live-swift-test.mjs
//
// 1. Starts a throwaway server (temp DB, log-only pushes) and bootstraps it.
// 2. CLI: init, agent add, device add (setup link), post a question.
// 3. Swift (`swift test --filter LiveServerTests`): scan the link, activate,
//    decrypt the inbox and the preview, answer "yes".
// 4. CLI: wait → the decrypted answer, not stale.
// Needs a Swift toolchain (swift on PATH, or swiftly's in ~/.local/share/swiftly).

import { execFile, execFileSync, spawn } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";

const sha256 = (b) => crypto.createHash("sha256").update(b).digest("base64url");
const ROOT = path.resolve(import.meta.dirname, "..");
const CLI = path.join(ROOT, "cli", "herald.mjs");
const SWIFTLY = path.join(os.homedir(), ".local/share/swiftly/bin/swift");
const SWIFT = fs.existsSync(SWIFTLY) ? SWIFTLY : "swift";

const port = await new Promise((resolve) => {
  const s = net.createServer().listen(0, "127.0.0.1", () => {
    const p = s.address().port;
    s.close(() => resolve(p));
  });
});
const dir = fs.mkdtempSync(path.join(os.tmpdir(), "herald-live-"));
const url = `http://127.0.0.1:${port}`;
const serverEnv = {
  ...process.env, NODE_ENV: "development", PORT: String(port),
  DATABASE_PATH: path.join(dir, "app.db"), HERALD_PUBLIC_URL: url, HERALD_PUSH: "log",
};
const cfg = path.join(dir, "config");
fs.mkdirSync(cfg);
const env = { ...process.env, HERALD_CONFIG_DIR: cfg, HERALD_AGENT: "hos" };
delete env.HERALD_TOKEN;
delete env.HERALD_URL;
const herald = (...args) => JSON.parse(execFileSync("node", [CLI, ...args, "--json"], { env, encoding: "utf8" }));

let server;
try {
  const admin = execFileSync("node", ["--import", "tsx", "src/admin.ts", "bootstrap", "live"], {
    cwd: ROOT, env: serverEnv, encoding: "utf8", stdio: ["ignore", "pipe", "ignore"],
  }).trim();
  fs.writeFileSync(path.join(cfg, "config.json"), JSON.stringify({ url }));
  fs.writeFileSync(path.join(cfg, "admin.token"), admin);
  server = spawn("node", ["server.js"], { cwd: ROOT, env: serverEnv, stdio: ["ignore", "pipe", "inherit"] });
  await new Promise((resolve, reject) => {
    server.stdout.on("data", (b) => b.toString().includes("listening") && resolve());
    server.on("exit", (code) => reject(new Error(`server exited ${code}`)));
  });

  herald("init");
  herald("agent", "add", "hos");
  herald("agent", "set", "hos", "--tier", "extended"); // the standard tier takes no images
  const { uri } = herald("device", "add", "Swift live test", "--no-wait", "--print-secret");
  const title = "Live test: deploy build 7?";
  // A small real PNG (1x1), attached so the Swift side fetches and verifies an image too.
  const png = path.join(dir, "dot.png");
  fs.writeFileSync(png, Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==", "base64"));
  herald("post", "--key", "live-1", "--title", title, "--option", "yes:Deploy", "--option", "no:Not yet", "--image", png, "--alt", "a dot");

  console.log("→ swift test --filter LiveServerTests");
  const out = execFileSync(SWIFT, ["test", "--filter", "LiveServerTests"], {
    cwd: path.join(ROOT, "apple/HeraldCore"),
    env: { ...process.env, HERALD_LIVE_SETUP: uri, HERALD_LIVE_TITLE: title, HERALD_LIVE_IMAGE_SHA: sha256(fs.readFileSync(png)) },
    encoding: "utf8",
  });
  if (!/✔ Test scanActivateDecryptAnswer\(\) passed/.test(out)) throw new Error(`the live Swift test didn't run or pass:\n${out}`);
  console.log("✔ swift: scanned, activated, decrypted, answered");

  const events = JSON.parse(
    await new Promise((resolve, reject) =>
      execFile("node", [CLI, "wait", "--timeout", "5", "--json"], { env }, (err, out) => (err ? reject(err) : resolve(out)))
    )
  );
  const ev = events.find((e) => e.key === "live-1");
  if (!ev || ev.type !== "answered" || ev.option_id !== "yes" || ev.option_label !== "Deploy" || ev.stale !== false) {
    throw new Error(`unexpected events: ${JSON.stringify(events)}`);
  }
  console.log(`✔ the CLI read the Swift client's answer: ${ev.option_label} (stale: ${ev.stale})`);
} finally {
  server?.kill("SIGTERM");
  fs.rmSync(dir, { recursive: true, force: true });
}
