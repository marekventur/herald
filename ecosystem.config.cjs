/** @type {{apps: import('pm2').StartOptions[]}} */
// For running the server by hand with pm2. Production does not use this file: app-deploy, in
// vps-setup, has its own, and runs the process as the system user `herald`, which can write
// data/ and read its env and key files, and nothing else.
//
// NODE_ENV=production is a safety switch here, not just a mode: it is what
// turns on real APNs pushes and the nightly GCS backup. The dev instance runs
// with NODE_ENV=development from vps-setup's dev pm2 manifest.
const NAME = process.env.NAME || "herald";
const PORT = process.env.PORT || 3018;

const env = { NODE_ENV: "production", NAME, PORT, HOST: "127.0.0.1" };

module.exports = {
  apps: [
    {
      name: NAME,
      script: "server.js",
      cwd: __dirname,
      instances: 1, // long-poll wake-ups are in-process: never run more than one
      exec_mode: "fork",
      env,
      env_production: env,
    },
  ],
};
