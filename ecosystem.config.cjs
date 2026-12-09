/** @type {{apps: import('pm2').StartOptions[]}} */
// Production process for vps3, started by post_deploy.sh under pm2-root.
//
// NODE_ENV=production is a safety switch here, not just a mode: it is what
// turns on real APNs pushes and the nightly GCS backup. The dev instance runs
// with NODE_ENV=development from vps-setup's dev pm2 manifest.
//
// pm2-root manages it, but the process runs as the system user `herald`
// (created by post_deploy.sh): it can write data/ and read its env and key
// files, and nothing else. pm2 leaves HOME and USER unreliable for a dropped
// user, so HOME is set here.
const NAME = process.env.NAME || "herald";
const PORT = process.env.PORT || 3018;

const env = { NODE_ENV: "production", NAME, PORT, HOST: "127.0.0.1", HOME: `${__dirname}/data` };

module.exports = {
  apps: [
    {
      name: NAME,
      script: "server.js",
      cwd: __dirname,
      instances: 1, // long-poll wake-ups are in-process: never run more than one
      exec_mode: "fork",
      uid: "herald",
      gid: "herald",
      env,
      env_production: env,
    },
  ],
};
