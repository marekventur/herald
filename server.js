// Entry point for `node server.js` (pm2 runs exactly this).
//
// Registers tsx so the TypeScript sources run directly: there is no build step. Then loads the env
// files (src/env.ts), before anything reads the environment.
const { register } = await import("tsx/esm/api");
register();
await import("./src/env.ts");
await import("./src/main.ts");
