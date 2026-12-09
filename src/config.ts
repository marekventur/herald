import path from "node:path";

export interface ApnsConfig {
  keyPath: string;
  keyId: string;
  teamId: string;
  topic: string;
}

export interface Config {
  production: boolean;
  host: string;
  port: number;
  dbPath: string;
  /** Public base URL of this instance; the CLI puts it in the setup QR code. */
  publicUrl: string;
  /** "log" never leaves the process; "apns" talks to Apple. */
  push: "log" | "apns";
  apns: ApnsConfig;
}

export function loadConfig(env: NodeJS.ProcessEnv = process.env): Config {
  const production = env.NODE_ENV === "production";

  // There is deliberately no content key here: content is end-to-end
  // encrypted by the CLI and the phone, and the server never holds the key.

  // Sending a push is an outward effect, so it follows the NODE_ENV rule: a
  // non-production instance logs pushes unless HERALD_PUSH=apns is set on
  // purpose. That is safe only because a dev DB is never seeded from prod, so
  // it holds no production devices.
  const push = (env.HERALD_PUSH ?? (production ? "apns" : "log")) as Config["push"];
  if (push !== "log" && push !== "apns") {
    throw new Error(`HERALD_PUSH must be "log" or "apns", not "${push}"`);
  }

  const port = Number.parseInt(env.PORT ?? "3018", 10);
  return {
    production,
    host: env.HOST ?? "127.0.0.1",
    port,
    dbPath: env.DATABASE_PATH ?? path.join(process.cwd(), "data", "app.db"),
    publicUrl: env.HERALD_PUBLIC_URL ?? `http://127.0.0.1:${port}`,
    push,
    apns: {
      keyPath: env.APNS_KEY_PATH ?? "",
      keyId: env.APNS_KEY_ID ?? "",
      teamId: env.APNS_TEAM_ID ?? "C44RY2DMX8",
      topic: env.APNS_TOPIC ?? "uk.computerthings.herald",
    },
  };
}
