import crypto from "node:crypto";
import type { AddressInfo } from "node:net";
import type { Server } from "node:http";
import { createApp } from "../src/app.ts";
import { hashToken } from "../src/crypto.ts";
import { openDb } from "../src/db.ts";
import { LogTransport } from "../src/push/transport.ts";
import { Herald } from "../src/service.ts";
import * as e2e from "../packages/client/e2e.mjs";

export { e2e };

/** An agent as the CLI drives it: a token plus the name that goes into every key id and AAD. */
export interface Agent {
  token: string;
  name: string;
}

/** A phone as the app drives it. */
export interface Phone {
  token: string;
  id: string;
  pushToken: string;
}

export interface Harness {
  herald: Herald;
  push: LogTransport;
  clock: { t: number };
  base: string;
  admin: string;
  keys: e2e.Keys;
  close(): Promise<void>;
  req(method: string, path: string, token?: string, body?: unknown): Promise<{ status: number; body: any }>;
  setup(opts?: { agent?: string; readAll?: boolean; pushToken?: boolean }): Promise<{ agent: Agent; device: Phone; pushToken: string }>;
  /** Agents default to the extended tier here; quota tests ask for standard. */
  addAgent(name: string, readAll?: boolean, tier?: "standard" | "extended"): Promise<Agent>;
  /** `features`: what its app says it can show; a current app's by default. */
  addPhone(opts?: { pushToken?: boolean; features?: string | null }): Promise<Phone>;
  keyId(agent: string, key: string): string;
  /** What `herald post` does: validate, encrypt, PUT. */
  post(agent: Agent, key: string, input: Record<string, unknown>, flags?: { realert?: boolean; reopen?: boolean }): Promise<{ status: number; body: any }>;
  /** The phone: an inbox item by key, decrypted. */
  phoneItem(phone: Phone, agent: string, key: string): Promise<{ raw: any; content: any }>;
  /** The phone answers what it showed: shown_mac comes from inside the envelope it decrypted. */
  phoneAnswer(
    phone: Phone,
    agent: string,
    key: string,
    answer: { option_id?: string; option_label?: string; text?: string },
    opts?: { shown?: { raw: any; content: any }; answerId?: string; updatedAt?: string }
  ): Promise<{ status: number; body: any }>;
  /** What `herald events` / `wait` decrypt to. */
  agentEvents(agent: Agent, after?: number): Promise<any[]>;
}

// 2026-12-07 12:00 UTC: outside default quiet hours (22:30-07:30 London).
export const NOON = Date.parse("2026-12-07T12:00:00Z");

export async function harness(): Promise<Harness> {
  const clock = { t: NOON };
  const push = new LogTransport();
  const origLog = console.log;
  const herald = new Herald({ db: openDb(":memory:"), push, publicUrl: "https://herald.test", now: () => clock.t });
  const { adminToken } = herald.createAccount("test");
  const keys = e2e.deriveKeys(crypto.randomBytes(32));
  herald.setKeyFingerprint(1, keys.fingerprint);
  const server: Server = await new Promise((resolve) => {
    const s = createApp(herald).listen(0, "127.0.0.1", () => resolve(s));
  });
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  console.log = () => {}; // silence [push:log] and [retention]

  const req: Harness["req"] = async (method, path, token, body) => {
    const res = await fetch(base + path, {
      method,
      headers: {
        ...(token ? { authorization: `Bearer ${token}` } : {}),
        ...(body !== undefined ? { "content-type": "application/json" } : {}),
      },
      body: body !== undefined ? JSON.stringify(body) : undefined,
    });
    const text = await res.text();
    return { status: res.status, body: text ? JSON.parse(text) : null };
  };

  let n = 0;
  const h: Harness = {
    herald,
    push,
    clock,
    base,
    admin: adminToken,
    keys,
    req,
    async close() {
      console.log = origLog;
      server.closeAllConnections();
      await new Promise((r) => server.close(r));
      herald.db.close();
    },
    async addAgent(name, readAll = false, tier = "extended") {
      const a = await req("POST", "/v1/admin/agents", adminToken, { name, read_all: readAll });
      if (a.status !== 201) throw new Error(JSON.stringify(a.body));
      const t = await req("PATCH", `/v1/admin/agents/${name}`, adminToken, { tier });
      if (t.status !== 200) throw new Error(JSON.stringify(t.body));
      return { token: a.body.token, name };
    },
    async addPhone(opts = {}) {
      const id = crypto.randomUUID();
      const token = "hd_" + crypto.randomBytes(32).toString("base64url");
      const r = await req("POST", "/v1/admin/devices", adminToken, { id, name: "Test iPhone", secret_hash: hashToken(token) });
      if (r.status !== 201) throw new Error(JSON.stringify(r.body));
      const pushToken = (++n).toString(16).padStart(64, "0");
      const me = await req("PATCH", "/v1/devices/me", token, {
        tz: "Europe/London",
        features: opts.features === undefined ? "status" : opts.features,
        ...(opts.pushToken === false ? {} : { push_token: pushToken, push_env: "sandbox" }),
      });
      if (me.status !== 200) throw new Error(JSON.stringify(me.body));
      return { token, id, pushToken };
    },
    async setup(opts = {}) {
      const agent = await h.addAgent(opts.agent ?? `agent-${++n}`, opts.readAll);
      const device = await h.addPhone({ pushToken: opts.pushToken });
      return { agent, device, pushToken: device.pushToken };
    },
    keyId: (agent, key) => e2e.keyId(keys, agent, key),
    async post(agent, key, input, flags = {}) {
      const content = e2e.validateContent(key, input);
      const sealed = e2e.encryptItem(keys, agent.name, content);
      return req("PUT", `/v1/items/${sealed.key_id}`, agent.token, {
        envelope: sealed.envelope,
        preview: sealed.preview,
        content_mac: sealed.content_mac,
        priority: content.priority,
        notify_at: content.notify_at,
        expires_at: content.expires,
        realert: !!flags.realert,
        reopen: !!flags.reopen,
        images: sealed.images,
        ...(content.kind === "status" ? { status: true } : {}),
      });
    },
    async phoneItem(phone, agent, key) {
      const kid = h.keyId(agent, key);
      const raw = (await req("GET", "/v1/inbox", phone.token)).body.items.find((i: any) => i.key_id === kid && i.agent === agent);
      if (!raw) throw new Error(`no inbox item ${agent}/${key}`);
      const content = raw.envelope ? e2e.open(keys, e2e.aad.item(agent, kid), raw.envelope) : null;
      return { raw, content };
    },
    async phoneAnswer(phone, agent, key, answer, opts = {}) {
      const shown = opts.shown ?? (await h.phoneItem(phone, agent, key));
      const kid = h.keyId(agent, key);
      const envelope = e2e.encryptAnswer(keys, agent, kid, {
        ...answer,
        shown_mac: shown.content.mac,
        device_id: phone.id,
        at: new Date(clock.t).toISOString(),
      });
      return req("POST", `/v1/inbox/${shown.raw.id}/answer`, phone.token, {
        envelope,
        answer_id: opts.answerId ?? crypto.randomUUID(),
        shown_revision: shown.raw.revision,
        updated_at: opts.updatedAt,
      });
    },
    async agentEvents(agent, after) {
      const r = await req("GET", `/v1/events${after !== undefined ? `?after=${after}` : ""}`, agent.token);
      return r.body.events.map((e: any) => {
        const out: any = { id: e.id, key_id: e.key_id, type: e.type, device: e.device };
        if (e.answer) {
          const a = e.answer.envelope ? e2e.open(keys, e2e.aad.answer(agent.name, e.key_id), e.answer.envelope) : null;
          Object.assign(out, { answer: a, server_stale: e.answer.stale, current_mac: e.item.content_mac });
        }
        if (e.until) out.until = e.until;
        return out;
      });
    },
  };
  return h;
}
