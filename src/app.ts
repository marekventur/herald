import { promisify } from "node:util";
import zlib from "node:zlib";
import express, { type NextFunction, type Request, type Response } from "express";
import { BAD_TOKENS_PER_MINUTE, BODY_DEADLINE_MS, CLOSES_PER_MINUTE, BODY_LIMIT, HttpError, ITEM_BODY_LIMIT, MAX_WAITS_PER_TOKEN, MESSAGE_BODY_LIMIT, TIERS } from "./model.ts";
import type { Auth, Herald } from "./service.ts";

declare global {
  // eslint-disable-next-line @typescript-eslint/no-namespace
  namespace Express {
    interface Request {
      auth?: Auth;
    }
  }
}

type Kind = Auth["kind"];

/**
 * In-memory token buckets: `take` answers 0 when allowed, else the seconds to wait. They reset with the
 * process, which is fine for limits measured in minutes.
 */
export class Buckets {
  private state = new Map<string, { tokens: number; at: number }>();
  constructor(private now: () => number = Date.now) {}

  take(key: string, perMinute: number, burst: number): number {
    const now = this.now();
    const b = this.state.get(key) ?? { tokens: burst, at: now };
    b.tokens = Math.min(burst, b.tokens + ((now - b.at) / 60_000) * perMinute);
    b.at = now;
    this.state.set(key, b);
    if (b.tokens >= 1) {
      b.tokens -= 1;
      return 0;
    }
    return Math.ceil(((1 - b.tokens) / perMinute) * 60);
  }
}

/** Wrong-token requests per client IP: past BAD_TOKENS_PER_MINUTE, that IP is refused for a minute. */
class BadTokens {
  private seen = new Map<string, { n: number; since: number; blockedUntil: number }>();

  blocked(ip: string, now: number): number {
    const s = this.seen.get(ip);
    return s && s.blockedUntil > now ? Math.ceil((s.blockedUntil - now) / 1000) : 0;
  }

  failed(ip: string, now: number) {
    let s = this.seen.get(ip);
    if (!s || now - s.since > 60_000) s = { n: 0, since: now, blockedUntil: 0 };
    s.n++;
    if (s.n > BAD_TOKENS_PER_MINUTE) s.blockedUntil = now + 60_000;
    this.seen.set(ip, s);
    if (this.seen.size > 10_000) this.seen.clear(); // bounded; a reset only forgives
  }
}

function tooMany(retryAfter: number, code: string, message: string) {
  return new HttpError(429, code, message, { retry_after: retryAfter });
}

function requireAuth(herald: Herald, kind: Kind, bad: BadTokens) {
  return (req: Request, _res: Response, next: NextFunction) => {
    // Agents on one machine share an address, so a stale token there must not lock the others out:
    // the block only ever applies to requests whose own token is wrong.
    const ip = req.ip ?? "";
    const m = /^Bearer (\S+)$/.exec(req.get("authorization") ?? "");
    const auth = m ? herald.authenticate(m[1]) : null;
    if (!auth) {
      const wait = bad.blocked(ip, Date.now());
      if (wait) return next(tooMany(wait, "bad_token_blocked", "too many requests with a wrong token from here"));
      bad.failed(ip, Date.now());
      return next(new HttpError(401, "unauthorized", "missing or invalid bearer token"));
    }
    if (auth.kind !== kind) return next(new HttpError(403, "forbidden", `this endpoint needs a ${kind} token`));
    req.auth = auth;
    next();
  };
}

function bearer(req: Request): string {
  return /^Bearer (\S+)$/.exec(req.get("authorization") ?? "")?.[1] ?? "";
}

function agentOf(req: Request) {
  return req.auth as Extract<Auth, { kind: "agent" }>;
}
function deviceOf(req: Request) {
  return (req.auth as Extract<Auth, { kind: "device" }>).device;
}
function accountOf(req: Request) {
  return (req.auth as Extract<Auth, { kind: "admin" }>).accountId;
}

function intParam(v: unknown, name: string): number | undefined {
  if (v === undefined || v === "") return undefined;
  const n = Number(v);
  if (!Number.isInteger(n) || n < 0) throw new HttpError(400, "invalid", `${name} must be a non-negative integer`);
  return n;
}

const gzip = promisify(zlib.gzip);

/** JSON, gzipped if the client takes it. For the inbox: big, and often fetched over a phone's connection. */
async function sendGzipped(req: Request, res: Response, value: unknown) {
  const body = Buffer.from(JSON.stringify(value));
  res.vary("Accept-Encoding").type("json");
  if (body.length < 1024 || !req.acceptsEncodings("gzip")) return void res.send(body);
  const zipped = await gzip(body);
  res.set("Content-Encoding", "gzip").send(zipped);
}

function optString(v: unknown, field: string, max: number): string | null {
  if (v === undefined || v === null) return null;
  if (typeof v !== "string" || v.length > max) throw new HttpError(400, "invalid", `${field} must be a string of at most ${max} characters`);
  return v;
}

/**
 * Every route needs a bearer token. There is no unauthenticated endpoint
 * besides /healthz: devices are pre-registered by the admin (the CLI makes
 * their UUID and secret) and activate themselves with their first request.
 */
/** `bodyDeadlineMs` is for tests; the server uses BODY_DEADLINE_MS. */
export function createApp(herald: Herald, opts: { bodyDeadlineMs?: number } = {}) {
  const bodyDeadlineMs = opts.bodyDeadlineMs ?? BODY_DEADLINE_MS;
  const app = express();
  app.disable("x-powered-by");
  app.set("trust proxy", "loopback"); // Caddy on the same host
  // Bodies are parsed only inside each router, after its token check (security review L1): without a
  // valid token a request gets 401 before any of its body is read. Item PUTs may carry images, so they
  // get their own larger limit; messages a smaller one; everything else BODY_LIMIT.
  const defaultBody = express.json({ limit: BODY_LIMIT });
  const messageBody = express.json({ limit: MESSAGE_BODY_LIMIT });
  const bodyAfterAuth: express.RequestHandler = (req, res, next) => {
    if (req.method === "PUT" && /^\/items\/[^/]+$/.test(req.path)) return next(); // the route parses it
    // The server allows 120 s per request for slow item uploads (main.ts); every other body must arrive
    // within BODY_DEADLINE_MS. Node has no per-route requestTimeout, so this is the per-route part.
    // It protects Node only: in production Caddy sits in front and decides what a slow client sees
    // (it held one until about 60 s and answered 504; see docs/self-hosting.md).
    // Only for requests that carry a body: nothing reads a GET's, so its "end" never comes, and a
    // long-poll must not be cut off.
    // (A GET may still say "Content-Length: 0"; that is no body either.)
    const hasBody = Number(req.headers["content-length"] ?? 0) > 0 || req.headers["transfer-encoding"] !== undefined;
    if (hasBody && req.method !== "GET" && req.method !== "HEAD") {
      const timer = setTimeout(() => req.destroy(), bodyDeadlineMs);
      const clear = () => clearTimeout(timer);
      req.once("end", clear);
      req.once("close", clear);
      res.once("finish", clear);
    }
    if (req.method === "POST" && /\/messages$/.test(req.path)) return messageBody(req, res, next);
    return defaultBody(req, res, next);
  };
  // Long-polls in flight, per agent token.
  const waiting = new Map<string, number>();
  const bad = new BadTokens();
  const writes = new Buckets(() => herald.now()); // the service's clock, so tests can move it
  // Writes to items, per agent and its tier: before the body is parsed.
  const writeLimit: express.RequestHandler = (req, _res, next) => {
    if (req.method === "GET" || !req.path.startsWith("/items/")) return next();
    const a = agentOf(req).agent;
    // Closing (resolve, retire, DELETE) has its own, generous bucket: tidying up is never held back
    // by the tier's write rate, but a runaway loop still is.
    if (req.method === "DELETE" || /\/(resolve|retire)$/.test(req.path)) {
      const wait = writes.take(`close:${a.id}`, CLOSES_PER_MINUTE, CLOSES_PER_MINUTE);
      if (wait) return next(tooMany(wait, "rate_limited", `${a.name} is closing faster than ${CLOSES_PER_MINUTE} a minute`));
      return next();
    }
    const tier = TIERS[a.tier];
    const wait = writes.take(`agent:${a.id}`, tier.writesPerMinute, tier.writeBurst);
    if (wait) return next(tooMany(wait, "rate_limited", `${a.name} is writing faster than ${tier.writesPerMinute} a minute`));
    next();
  };
  // The whole-server storage floor: writes that add data answer 507 past it.
  const storageFloor: express.RequestHandler = (req, _res, next) => {
    const adds =
      (req.method !== "GET" && req.method !== "DELETE" && req.path.startsWith("/items/") && !req.path.endsWith("/resolve") && !req.path.endsWith("/retire")) ||
      (req.method === "POST" && /^\/inbox\/[^/]+\/(messages|answer)$/.test(req.path));
    const problem = adds ? herald.storageStatus() : null;
    if (problem) return next(new HttpError(507, "storage_full", "the server is short of storage; try again later"));
    next();
  };

  // 503 while APNs refuses our credentials, so prodcheck and monitoring see it.
  app.get("/healthz", (_req, res) => {
    herald.db.prepare("SELECT 1").get();
    const storage = herald.storageStatus();
    if (storage) res.status(503).json({ ok: false, storage });
    else if (herald.pushErrors.size) res.status(503).json({ ok: false, push_errors: Object.fromEntries(herald.pushErrors) });
    else res.json({ ok: true });
  });

  // ---------------- agent ----------------
  const agent = express.Router();
  agent.use(requireAuth(herald, "agent", bad), writeLimit, storageFloor, bodyAfterAuth);

  agent.put("/items/:keyId", express.json({ limit: ITEM_BODY_LIMIT }), (req, res) => {
    const out = herald.upsertItem(agentOf(req).agent, req.params.keyId, req.body ?? {});
    res.status(out.status).json({ result: out.result, item: out.item });
  });
  agent.get("/items", (req, res) => {
    const a = agentOf(req);
    const items = herald.listItems(a.agent, a.readAll, {
      state: req.query.state as string | undefined,
      agent: req.query.agent as string | undefined,
    });
    res.json({ items });
  });
  agent.get("/items/:keyId", (req, res) => {
    const a = agentOf(req);
    res.json({ item: herald.getItem(a.agent, req.params.keyId, a.readAll, req.query.agent as string | undefined) });
  });
  agent.post("/items/:keyId/resolve", (req, res) => {
    res.json({ item: herald.resolveItem(agentOf(req).agent, req.params.keyId, req.body?.state ?? "done") });
  });
  agent.post("/items/:keyId/messages", (req, res) => {
    res.json({ item: herald.agentMessage(agentOf(req).agent, req.params.keyId, req.body ?? {}) });
  });
  agent.delete("/items/:keyId", (req, res) => {
    res.json({ item: herald.deleteItem(agentOf(req).agent, req.params.keyId) });
  });
  // Delete only if the human hasn't touched it. A route of its own, not a query parameter, so a
  // server without it answers 404 and the CLI deletes nothing (fails closed).
  agent.post("/items/:keyId/retire", (req, res) => {
    res.json({ item: herald.deleteItem(agentOf(req).agent, req.params.keyId, { ifUntouched: true }) });
  });
  agent.get("/events", (req, res) => {
    const a = agentOf(req);
    res.json(herald.events(a.agent, intParam(req.query.after, "after"), herald.eventAgents(a.agent, a.readAll, req.query.agents)));
  });
  agent.get("/events/wait", async (req, res, next) => {
    const token = bearer(req);
    const n = waiting.get(token) ?? 0;
    if (n >= MAX_WAITS_PER_TOKEN) {
      return next(new HttpError(429, "too_many_waits", `at most ${MAX_WAITS_PER_TOKEN} waits at once per token`));
    }
    waiting.set(token, n + 1);
    try {
      const timeout = intParam(req.query.timeout, "timeout") ?? 60;
      const ctrl = new AbortController();
      res.on("close", () => ctrl.abort());
      const a = agentOf(req);
      const agents = herald.eventAgents(a.agent, a.readAll, req.query.agents);
      const out = await herald.waitEvents(a.agent, intParam(req.query.after, "after"), timeout * 1000, ctrl.signal, agents);
      // The token may have been revoked while we waited (revoking wakes every wait).
      if (!herald.agentTokenActive(token)) throw new HttpError(401, "unauthorized", "token revoked");
      if (!res.writableEnded && !res.destroyed) res.json(out);
    } catch (err) {
      next(err);
    } finally {
      const left = (waiting.get(token) ?? 1) - 1;
      if (left > 0) waiting.set(token, left);
      else waiting.delete(token);
    }
  });
  agent.post("/events/ack", (req, res) => {
    res.json(herald.ack(agentOf(req).agent, Number(req.body?.through)));
  });
  agent.get("/whoami", (req, res) => {
    const a = agentOf(req);
    res.json({ kind: "agent", agent: a.agent.name, read_all: a.readAll, account: herald.account(a.agent.account_id) });
  });

  // ---------------- admin ----------------
  const admin = express.Router();
  admin.use(requireAuth(herald, "admin", bad), bodyAfterAuth);
  admin.get("/account", (req, res) => res.json({ account: herald.account(accountOf(req)) }));
  admin.put("/account", (req, res) => res.json({ account: herald.setKeyFingerprint(accountOf(req), req.body?.key_fingerprint) }));
  admin.get("/agents", (req, res) => res.json({ agents: herald.listAgents(accountOf(req)) }));
  admin.post("/agents", (req, res) => {
    const b = req.body ?? {};
    const out = herald.createAgent(accountOf(req), String(b.name ?? ""), {
      readAll: b.read_all === true,
      label: optString(b.label, "label", 100),
    });
    res.status(201).json(out);
  });
  admin.post("/agents/:name/tokens", (req, res) => {
    const b = req.body ?? {};
    const token = herald.mintAgentTokenByName(accountOf(req), req.params.name, b.read_all === true, optString(b.label, "label", 100));
    res.status(201).json({ token });
  });
  admin.patch("/agents/:name", (req, res) => {
    res.json({ agent: herald.setAgent(accountOf(req), req.params.name, req.body ?? {}) });
  });
  admin.post("/agents/:name/revoke", (req, res) => {
    herald.revokeAgent(accountOf(req), req.params.name);
    res.json({ ok: true });
  });
  admin.get("/devices", (req, res) => res.json({ devices: herald.listDevices(accountOf(req)) }));
  admin.post("/devices", (req, res) => res.status(201).json({ device: herald.registerDevice(accountOf(req), req.body ?? {}) }));
  admin.post("/devices/:id/revoke", (req, res) => {
    herald.revokeDevice(accountOf(req), req.params.id);
    res.json({ ok: true });
  });

  // ---------------- device ----------------
  const device = express.Router();
  device.use(requireAuth(herald, "device", bad), storageFloor, bodyAfterAuth);
  device.get("/devices/me", (req, res) => res.json(herald.me(deviceOf(req))));
  device.patch("/devices/me", (req, res) => res.json({ device: herald.updateDevice(deviceOf(req), req.body ?? {}) }));
  device.get("/inbox", async (req, res) => {
    const since = req.query.since ? Date.parse(String(req.query.since)) : undefined;
    if (since !== undefined && Number.isNaN(since)) throw new HttpError(400, "invalid", "since must be ISO-8601");
    await sendGzipped(req, res, herald.inbox(deviceOf(req), since));
  });
  device.post("/inbox/sync", async (req, res) => {
    await sendGzipped(req, res, herald.syncInbox(deviceOf(req), (req.body ?? {}).known));
  });
  device.get("/inbox/:id", (req, res) => res.json({ item: herald.itemDetail(deviceOf(req), Number(req.params.id)) }));
  device.get("/inbox/:id/images/:imageId", (req, res) => {
    res.json(herald.image(deviceOf(req), Number(req.params.id), req.params.imageId));
  });
  device.post("/inbox/:id/answer", (req, res) => {
    res.json({ item: herald.answer(deviceOf(req), Number(req.params.id), req.body ?? {}) });
  });
  device.post("/inbox/:id/messages", (req, res) => {
    res.json({ item: herald.deviceMessage(deviceOf(req), Number(req.params.id), req.body ?? {}) });
  });
  device.post("/inbox/:id/seen", (req, res) => {
    res.json(herald.seen(deviceOf(req), Number(req.params.id), req.body ?? {}));
  });
  device.post("/inbox/:id/undo", (req, res) => {
    res.json({ item: herald.undo(deviceOf(req), Number(req.params.id)) });
  });
  for (const action of ["done", "dismiss", "snooze"] as const) {
    device.post(`/inbox/:id/${action}`, (req, res) => {
      res.json({ item: herald.act(deviceOf(req), Number(req.params.id), action, req.body ?? {}) });
    });
  }
  device.get("/settings", (req, res) => res.json(herald.settings(deviceOf(req).account_id)));
  device.patch("/settings", (req, res) => res.json(herald.updateSettings(deviceOf(req).account_id, req.body ?? {})));
  device.patch("/settings/agents/:name", (req, res) => {
    res.json({ agent: herald.updateAgentSettings(deviceOf(req).account_id, req.params.name, req.body ?? {}) });
  });

  app.use("/v1/admin", admin);
  app.use("/v1", (req, res, next) => {
    // Route by token kind so agent and device routers never see each other's tokens.
    const token = /^Bearer (\S+)$/.exec(req.get("authorization") ?? "")?.[1] ?? "";
    if (token.startsWith("hd_")) return device(req, res, next);
    return agent(req, res, next);
  });

  app.use((_req, _res, next) => next(new HttpError(404, "not_found", "no such endpoint")));
  // eslint-disable-next-line @typescript-eslint/no-unused-vars
  app.use((err: unknown, req: Request, res: Response, _next: NextFunction) => {
    if (err instanceof HttpError) {
      const retry = (err.extra as { retry_after?: number } | undefined)?.retry_after;
      if (retry) res.set("Retry-After", String(retry));
      res.status(err.status).json({ error: { code: err.code, message: err.message, ...err.extra } });
      return;
    }
    const e = err as { type?: string; status?: number; message?: string };
    if (e?.type === "entity.parse.failed") {
      res.status(400).json({ error: { code: "invalid_json", message: "request body is not valid JSON" } });
      return;
    }
    if (err instanceof URIError) {
      res.status(400).json({ error: { code: "invalid", message: "malformed URL" } });
      return;
    }
    if (e?.type === "entity.too.large") {
      res.status(413).json({ error: { code: "too_large", message: "request body too large" } });
      return;
    }
    if (e?.type === "request.aborted") {
      // The body deadline fired (it destroys the connection), or the client went away mid-body. The
      // socket is gone, so there is no one to answer: no status, no error code, one log line.
      console.warn(`[http] aborted: ${req.method} ${req.path} (body incomplete)`);
      res.destroy();
      return;
    }
    console.error("[http] unhandled:", err);
    res.status(500).json({ error: { code: "internal", message: "internal error" } });
  });

  return app;
}
