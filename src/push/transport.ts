import crypto from "node:crypto";
import fs from "node:fs";
import http2 from "node:http2";
import type { ApnsConfig } from "../config.ts";
import type { ApnsPayload } from "./payload.ts";

export interface PushTarget {
  token: string;
  env: "sandbox" | "production";
}

export interface PushHeaders {
  collapseId?: string;
  /** "widgets": a WidgetKit content-changed push to a widget token (no alert, no collapse id). */
  kind?: "alert" | "widgets";
}

export interface PushResult {
  ok: boolean;
  status: number;
  id?: string;
  reason?: string;
  /** The device token is permanently invalid: stop sending to it. */
  dead?: boolean;
}

/** Pluggable so FCM can join later without touching the dispatcher. */
export interface PushTransport {
  readonly name: string;
  send(target: PushTarget, payload: ApnsPayload, headers: PushHeaders): Promise<PushResult>;
  close?(): void;
}

/** The stub: nothing leaves the process. Default everywhere but production. */
export class LogTransport implements PushTransport {
  readonly name = "log";
  sent: { target: PushTarget; payload: ApnsPayload; headers: PushHeaders }[] = [];

  async send(target: PushTarget, payload: ApnsPayload, headers: PushHeaders): Promise<PushResult> {
    this.sent.push({ target, payload, headers });
    const alert = payload.aps.alert as { title?: string } | undefined;
    if (headers.kind === "widgets") {
      console.log(`[push:log] widgets → …${target.token.slice(-6)} (${target.env})`);
      return { ok: true, status: 200, id: `log-${this.sent.length}` };
    }
    console.log(
      `[push:log] → …${target.token.slice(-6)} (${target.env}) category=${payload.aps.category} ` +
        `badge=${payload.aps.badge} title=${JSON.stringify(alert?.title ?? "")}`
    );
    return { ok: true, status: 200, id: `log-${this.sent.length}` };
  }
}

const HOSTS = {
  production: "https://api.push.apple.com",
  sandbox: "https://api.sandbox.push.apple.com",
};
const JWT_TTL_MS = 50 * 60 * 1000; // Apple accepts 20-60 min
const JWT_MIN_REFRESH_MS = 20 * 60 * 1000;
const DEAD_REASONS = new Set(["BadDeviceToken", "Unregistered", "DeviceTokenNotForTopic"]);

/**
 * APNs over HTTP/2 with a token-based (.p8) ES256 JWT, no dependencies.
 * Ported from beforetheboard/api/src/apns.js; one cached session per host.
 */
export class ApnsTransport implements PushTransport {
  readonly name = "apns";
  private jwt: { token: string; at: number } | null = null;
  private sessions = new Map<string, http2.ClientHttp2Session>();

  constructor(private cfg: ApnsConfig) {
    if (!cfg.keyPath || !cfg.keyId || !cfg.teamId) {
      throw new Error("APNs needs APNS_KEY_PATH, APNS_KEY_ID and APNS_TEAM_ID. To run without Apple, set HERALD_PUSH=log");
    }
    // Fail at startup, not at the first push.
    fs.accessSync(cfg.keyPath, fs.constants.R_OK);
  }

  private token(): string {
    if (this.jwt && Date.now() - this.jwt.at < JWT_TTL_MS) return this.jwt.token;
    const key = fs.readFileSync(this.cfg.keyPath, "utf8");
    const b64 = (o: object) => Buffer.from(JSON.stringify(o)).toString("base64url");
    const unsigned = `${b64({ alg: "ES256", kid: this.cfg.keyId })}.${b64({
      iss: this.cfg.teamId,
      iat: Math.floor(Date.now() / 1000),
    })}`;
    // ES256 JWTs carry the raw R||S signature, not ASN.1 DER.
    const sig = crypto.sign("sha256", Buffer.from(unsigned), { key, dsaEncoding: "ieee-p1363" });
    this.jwt = { token: `${unsigned}.${sig.toString("base64url")}`, at: Date.now() };
    return this.jwt.token;
  }

  private session(host: string): http2.ClientHttp2Session {
    const existing = this.sessions.get(host);
    if (existing && !existing.closed && !existing.destroyed) return existing;
    const s = http2.connect(host);
    const drop = () => {
      if (this.sessions.get(host) === s) this.sessions.delete(host);
    };
    s.on("error", drop);
    s.on("goaway", drop);
    s.on("close", drop);
    s.unref();
    this.sessions.set(host, s);
    return s;
  }

  send(target: PushTarget, payload: ApnsPayload, headers: PushHeaders): Promise<PushResult> {
    const host = HOSTS[target.env] ?? HOSTS.production;
    return new Promise((resolve, reject) => {
      let session: http2.ClientHttp2Session;
      try {
        session = this.session(host);
      } catch (err) {
        reject(err);
        return;
      }
      const req = session.request({
        ":method": "POST",
        ":path": `/3/device/${target.token}`,
        authorization: `bearer ${this.token()}`,
        ...(headers.kind === "widgets"
          ? {
              "apns-topic": `${this.cfg.topic}.push-type.widgets`,
              "apns-push-type": "widgets",
              "apns-priority": "5",
              // A stale "fetch again" is worthless: the next timeline refresh covers it.
              "apns-expiration": String(Math.floor(Date.now() / 1000) + 3600),
            }
          : { "apns-topic": this.cfg.topic, "apns-push-type": "alert", "apns-priority": "10" }),
        ...(headers.collapseId ? { "apns-collapse-id": headers.collapseId } : {}),
        "content-type": "application/json",
      });
      req.setTimeout(15_000, () => {
        req.close();
        reject(new Error("APNs request timed out"));
      });
      let status = 0;
      let apnsId: string | undefined;
      let body = "";
      req.on("response", (h) => {
        status = Number(h[":status"]);
        apnsId = h["apns-id"] as string | undefined;
      });
      req.setEncoding("utf8");
      req.on("data", (chunk) => (body += chunk));
      req.on("error", reject);
      req.on("end", () => {
        let reason: string | undefined;
        try {
          reason = body ? JSON.parse(body).reason : undefined;
        } catch {
          reason = body || undefined;
        }
        // Apple rejects refreshes more often than every 20 minutes (429
        // TooManyProviderTokenUpdates), so drop the cached JWT only when it is
        // reported expired, and only if it is at least 20 minutes old.
        if (status === 403 && reason === "ExpiredProviderToken" && this.jwt) {
          const age = Date.now() - this.jwt.at;
          if (age >= JWT_MIN_REFRESH_MS) {
            this.jwt = null;
          } else {
            console.warn(
              `[apns] ExpiredProviderToken for a JWT only ${Math.round(age / 1000)}s old: clock skew or a revoked/rotated key? ` +
                `Not refreshing before ${JWT_MIN_REFRESH_MS / 60_000} min (Apple's limit).`
            );
          }
        }
        resolve({
          ok: status === 200,
          status,
          id: apnsId,
          reason,
          dead: status === 410 || (status === 400 && !!reason && DEAD_REASONS.has(reason)),
        });
      });
      req.end(JSON.stringify(payload));
    });
  }

  close(): void {
    for (const s of this.sessions.values()) s.close();
    this.sessions.clear();
  }
}
