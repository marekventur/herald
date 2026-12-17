// Herald's agent-side client: post end-to-end encrypted items to a person's phone and read their answers.
// Dependency-free (Node >= 22). The `herald` CLI is a thin wrapper around it.
//
//   import { Herald } from "./index.mjs";
//   const herald = new Herald({ url, token, key });
//   await herald.post({ key: "deploy-42", title: "Deploy build 42?", options: [{ id: "yes", label: "Deploy" }, { id: "no", label: "Not yet" }] });
//   const events = await herald.wait({ timeout: 3600 });   // the answer, decrypted and checked
//   await herald.ack(events.at(-1).id);                    // only once you have acted on it
//
// Content is sealed here with the account key; the server only ever sees ciphertext. An answer marked
// `stale` is not approval: ask again, under a new key. See docs/api.md and docs/security.md.

import crypto from "node:crypto";
import {
  E2EError,
  aad,
  agentKey,
  decodeKey,
  deriveKeys,
  encryptItem,
  encryptMessage,
  judgeStale,
  keyId,
  openAny,
  validateContent,
} from "./e2e.mjs";

export { E2EError };

/**
 * Every failure the client reports. `code`:
 * - `usage`: invalid input (400 from the server, or refused before sending);
 * - `auth`: the token was refused (401, 403);
 * - `not_found`, `conflict`: 404, 409;
 * - `refused`: over a quota, or the server is short of storage. Don't retry as is;
 * - `network`: unreachable, timed out, or a 5xx or 429. Safe to retry: post, resolve, delete and ack are idempotent,
 *   and reply is when it is retried with the same `messageId` (without one, a retry can post the message twice);
 * - `key`: the account key is missing, malformed, or doesn't open the content;
 * - `other`: anything else.
 */
export class HeraldError extends Error {
  constructor(message, code = "other", { status = null, body = null } = {}) {
    super(message);
    this.name = "HeraldError";
    this.code = code;
    this.status = status;
    this.body = body;
  }
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const enc = encodeURIComponent;

/** Invalid content or a malformed key name is the caller's mistake. */
function asUsage(fn) {
  try {
    return fn();
  } catch (err) {
    if (err instanceof E2EError) throw new HeraldError(err.message, err.code === "invalid" ? "usage" : "key");
    throw err;
  }
}

/**
 * `{keys, raw}`: raw is null when the caller passed keys already derived. Such a client reads its own items and their
 * answers (the phone seals an answer with the key that sealed the item), but can't derive agent keys, so it can't read
 * another agent's items sealed with that agent's own key. Pass the raw key for that.
 */
function toKeys(key, what) {
  if (key && typeof key === "object" && !(key instanceof Uint8Array) && key.enc && key.mac) return { keys: key, raw: null };
  try {
    const raw = key instanceof Uint8Array ? Buffer.from(key) : decodeKey(key);
    return { keys: deriveKeys(raw), raw };
  } catch (err) {
    throw new HeraldError(`${what}: ${err.message}`, "key");
  }
}

/**
 * One HTTP request with a bearer token, JSON in and out. A write rate limit is waited out (up to a minute) and
 * tried once more; quotas are not retried. Exported for admin tools, which use an admin token.
 */
export async function request({ url, token, fetch: f = globalThis.fetch }, method, urlPath, body, opts = {}) {
  try {
    return await requestOnce(url, token, f, method, urlPath, body, opts);
  } catch (err) {
    const retry = err instanceof HeraldError && err.body?.error?.code === "rate_limited" ? Number(err.body.error.retry_after) : 0;
    if (!(retry > 0 && retry <= 60)) throw err;
    opts.onRateLimit?.(retry);
    await sleep(retry * 1000);
    return requestOnce(url, token, f, method, urlPath, body, opts);
  }
}

async function requestOnce(url, token, f, method, urlPath, body, { timeoutMs = 30_000 } = {}) {
  let res;
  let text;
  try {
    res = await f(url + urlPath, {
      method,
      headers: {
        authorization: `Bearer ${token}`,
        ...(body !== undefined ? { "content-type": "application/json" } : {}),
      },
      body: body !== undefined ? JSON.stringify(body) : undefined,
      signal: AbortSignal.timeout(timeoutMs),
    });
    text = await res.text(); // the connection can also drop here
  } catch (err) {
    throw new HeraldError(`cannot reach ${url}: ${err.cause?.code ?? err.message}`, "network");
  }
  let json = null;
  try {
    json = text ? JSON.parse(text) : null;
  } catch {
    // not JSON (a proxy error page, say)
  }
  if (res.ok) {
    if (text && json === null) throw new HeraldError(`${url} didn't answer with JSON`, "network", { status: res.status });
    return json;
  }
  const message = json?.error?.message ?? `HTTP ${res.status}`;
  const code =
    res.status === 400 ? "usage"
    : res.status === 401 || res.status === 403 || json?.error?.code === "bad_token_blocked" ? "auth"
    : res.status === 404 ? "not_found"
    : res.status === 409 ? "conflict"
    : json?.error?.code === "quota" || res.status === 507 ? "refused"
    : res.status >= 500 || res.status === 429 ? "network"
    : "other";
  throw new HeraldError(message, code, { status: res.status, body: json });
}

function staleFields(reason) {
  return reason ? { stale: true, stale_reason: reason } : { stale: false };
}

/** `sealed`: the version sealed in the server's copy of the item, or null if that can't be read. */
function decryptAnswer(ring, agent, kid, answer, sealed) {
  if (!answer) return null;
  const base = { device: answer.device, device_id: answer.device_id, at: answer.at };
  if (!answer.envelope) return { ...base, content_deleted: true };
  let a;
  try {
    a = openAny(ring, aad.answer(agent, kid), answer.envelope);
  } catch (err) {
    return { ...base, error: err.code ?? "undecryptable", message: err.message };
  }
  return {
    option_id: a.option_id ?? null,
    option_label: a.option_label ?? null,
    text: a.text ?? null,
    ...staleFields(judgeStale({ server: answer.stale === true, shown: a.shown_mac, sealed })),
    ...base,
  };
}

/** An item's conversation, decrypted: [{ from, text, at, seen? }]. */
function decryptMessages(ring, agent, kid, messages) {
  return (messages ?? []).map((m) => {
    const base = { from: m.sender, at: m.at, ...(m.sender === "human" ? { device: m.device, seen: m.seen } : {}) };
    try {
      const c = openAny(ring, aad.message(agent, kid, m.sender, m.message_id), m.envelope);
      return { ...base, text: c.text };
    } catch (err) {
      return { ...base, error: err.code ?? "undecryptable" };
    }
  });
}

/**
 * Server item JSON (ciphertext) → what the agent sees. `key`: the item's key, if the caller knows it; the
 * server doesn't, so once the content is deleted it can't be told from `key_id` alone.
 */
function decryptItem(ring, item, key = null) {
  const meta = {
    key_id: item.key_id,
    agent: item.agent,
    priority: item.priority,
    notify_at: item.notify_at,
    expires: item.expires_at,
    state: item.state,
    snooze_until: item.snooze_until,
    revision: item.revision,
    created_at: item.created_at,
    updated_at: item.updated_at,
    closed_at: item.closed_at,
    closed_by: item.closed_by,
  };
  if (!item.envelope) return { key, ...meta, content_deleted: true };
  let c;
  try {
    c = openAny(ring, aad.item(item.agent, item.key_id), item.envelope);
  } catch (err) {
    return { key, ...meta, error: err.code ?? "undecryptable", message: err.message };
  }
  return {
    key: c.key,
    ...meta,
    kind: c.kind,
    title: c.title,
    body: c.body,
    options: c.options,
    allow_text: c.allow_text,
    private: c.private,
    group: c.group,
    links: c.links,
    due: c.due,
    ...(c.kind === "status" ? { value: c.value ?? null, widget: c.widget ?? null } : {}),
    answer: decryptAnswer(ring, item.agent, item.key_id, item.answer, c.mac ?? null),
    ...(item.messages?.length ? { messages: decryptMessages(ring, item.agent, item.key_id, item.messages) } : {}),
  };
}

/** `agents`: names, as an array or "a,b". */
function agentsParam(agents) {
  if (agents === undefined) return "";
  const list = Array.isArray(agents) ? agents.join(",") : String(agents);
  if (!list.split(",").some((n) => n.trim())) throw new HeraldError("agents needs agent names: a,b", "usage");
  return `&agents=${enc(list)}`;
}

function eventId(v, what) {
  const id = Number(v);
  if (!Number.isInteger(id) || id < 0) throw new HeraldError(`${what} needs an event id`, "usage");
  return id;
}

export class Herald {
  #token;
  #fetch;
  #keys;
  #raws;
  #agentKeys = new Map();
  #identity;
  #onRateLimit;
  #private;

  /**
   * @param {object} o
   * @param {string} o.url        the server, e.g. https://herald.example.com
   * @param {string} o.token      this agent's token (ha_...)
   * @param {string|Buffer} [o.key] the account key (base64url, as `herald key show` prints it), or its 32 bytes.
   *   Needed for everything but `ack` and `identity`.
   * @param {string|Buffer} [o.previousKey]  the key before a rotation, to read what was sealed with it
   * @param {{agent: string, read_all: boolean}} [o.identity]  who the token belongs to, if known (saves a request)
   * @param {boolean} [o.private]  post private items unless an item says otherwise: their title and preview stay off
   *   the lock screen. Set it for an agent added with `--sensitive`; the CLI does that from its config, this can't.
   * @param {(seconds: number) => void} [o.onRateLimit]  told before a rate-limited write is retried
   * @param {typeof fetch} [o.fetch]
   */
  constructor({ url, token, key, previousKey, identity, private: priv = false, onRateLimit, fetch: f = globalThis.fetch } = {}) {
    if (!url) throw new HeraldError("no server URL", "usage");
    if (!token) throw new HeraldError("no agent token", "auth");
    this.url = String(url).replace(/\/+$/, "");
    this.#token = token;
    this.#fetch = f;
    this.#onRateLimit = onRateLimit;
    this.#private = !!priv;
    const given = key ? [toKeys(key, "the account key"), ...(previousKey ? [toKeys(previousKey, "the previous key")] : [])] : [];
    this.#keys = given.length ? given.map((g) => g.keys) : null;
    this.#raws = given.map((g) => g.raw).filter(Boolean);
    this.#identity = identity ? Promise.resolve(identity) : null;
  }

  /** The current key first, then the previous one, for decrypting. */
  get #ring() {
    if (!this.#keys) throw new HeraldError("no account key", "key");
    return this.#keys;
  }

  /**
   * The keys that can open an agent's items: the ones given, plus that agent's own keys derived from them (an app
   * that has one posts with it). Given an agent's own key rather than the account key, the extra ones match nothing.
   */
  #keysFor(agent) {
    let ks = this.#agentKeys.get(agent);
    if (!ks) {
      ks = [...this.#ring];
      for (const raw of this.#raws) {
        try {
          ks.push(deriveKeys(agentKey(raw, agent)));
        } catch {
          // not an agent name this client can derive for
        }
      }
      this.#agentKeys.set(agent, ks);
    }
    return ks;
  }

  /** A request with this agent's token. */
  request(method, urlPath, body, opts = {}) {
    return request({ url: this.url, token: this.#token, fetch: this.#fetch }, method, urlPath, body, { onRateLimit: this.#onRateLimit, ...opts });
  }

  /** `{agent, read_all}`: the agent's name is part of every key id and AAD, so it comes from the server, once. */
  identity() {
    this.#identity ??= this.request("GET", "/v1/whoami").then(
      (r) => ({ agent: r.agent, read_all: r.read_all }),
      (err) => {
        this.#identity = null;
        throw err;
      }
    );
    return this.#identity;
  }

  async #kid(key, agent) {
    const name = agent ?? (await this.identity()).agent;
    return asUsage(() => keyId(this.#ring[0], name, key));
  }

  /**
   * Create or update the item `input.key` (one key per decision: `deploy-42`, not `deploy`). Content fields as in
   * docs/api.md; `images: [{data: Buffer, alt?}]`. Returns the server's `{result, item}`: `created`, `updated`,
   * `unchanged`, `reopened`, or `closed` (the person already dealt with it; nothing changed, so stop asking).
   */
  async post(input, { reopen = false, realert = false } = {}) {
    const { key, ...rest } = input ?? {};
    const content = asUsage(() => validateContent(key, { ...rest, private: rest.private ?? this.#private }));
    const { agent } = await this.identity();
    const sealed = asUsage(() => encryptItem(this.#ring[0], agent, content));
    const r = await this.request("PUT", `/v1/items/${sealed.key_id}`, {
      envelope: sealed.envelope,
      preview: sealed.preview,
      content_mac: sealed.content_mac,
      priority: content.priority,
      notify_at: content.notify_at,
      expires_at: content.expires,
      realert: !!realert,
      reopen: !!reopen,
      images: sealed.images,
      ...(content.kind === "status" ? { status: true } : {}),
    });
    // Only when the new item is live: if the person closed it, the old one stays as it is.
    if (r.result !== "closed") await this.#retireOldKeyTwin(agent, content.key);
    return r;
  }

  /**
   * After a key rotation the same item key maps to a new key_id, so re-posting makes a new item and the old one
   * stays on the phone, unreadable. Delete the old one, but only if the person hasn't touched it (still open or
   * snoozed, no message from them): the server checks that in one transaction, so an answer or message the agent
   * hasn't read is never wiped. Best effort; never fails the post. One extra request per post while a previous
   * key is given; drop it once the old items are gone (docs/self-hosting.md, Keys).
   */
  async #retireOldKeyTwin(agent, key) {
    if (this.#ring.length < 2) return;
    try {
      await this.request("POST", `/v1/items/${keyId(this.#ring[1], agent, key)}/retire`, {}, { timeoutMs: 5_000 });
    } catch {
      // 404 (no old twin), 409 (the person touched it) or a network hiccup: leave it.
    }
  }

  /** The agent closes its own item: `done` or `dismissed`. Returns the server's item. */
  async resolve(key, state = "done") {
    return (await this.request("POST", `/v1/items/${await this.#kid(key)}/resolve`, { state })).item;
  }

  /**
   * A message under one of this agent's items. `close: "done" | "dismissed"` also closes the item, with the message
   * as the closing note ("Merged, deployed"). Returns the server's `{item}`.
   *
   * `messageId` (8-64 of A-Z a-z 0-9 _ -) makes a retry safe: the server keeps one message per id, so the same call
   * after a `network` error posts it once. Without one, each call is a new message. The message and the close are two
   * requests; a retry with the same id finishes whichever is missing.
   */
  async reply(key, text, { close, messageId = crypto.randomBytes(12).toString("base64url") } = {}) {
    if (close !== undefined && close !== "done" && close !== "dismissed") throw new HeraldError("close must be done or dismissed", "usage");
    if (typeof messageId !== "string" || !/^[A-Za-z0-9_-]{8,64}$/.test(messageId)) {
      throw new HeraldError("messageId must be 8-64 characters of A-Z a-z 0-9 _ -", "usage");
    }
    const kid = await this.#kid(key);
    const { agent } = await this.identity();
    const envelope = asUsage(() => encryptMessage(this.#ring[0], agent, kid, "agent", messageId, text));
    let r = await this.request("POST", `/v1/items/${kid}/messages`, { message_id: messageId, envelope });
    if (close) r = await this.request("POST", `/v1/items/${kid}/resolve`, { state: close });
    return r;
  }

  /** Wipe the item's content on the server now (and from the app at its next sync). Returns the server's item. */
  async delete(key) {
    return (await this.request("DELETE", `/v1/items/${await this.#kid(key)}`)).item;
  }

  /**
   * Items, newest first, decrypted. `state`: `open`, `closed` or one state; `agent`: another agent's name or `all`
   * (needs a read_all token).
   */
  async list({ state, agent } = {}) {
    this.#ring; // fail before asking, not only when there is something to read
    const q = new URLSearchParams();
    if (state) q.set("state", state);
    if (agent) q.set("agent", agent);
    const r = await this.request("GET", `/v1/items?${q}`);
    return r.items.map((i) => decryptItem(this.#keysFor(i.agent), i));
  }

  /** One item, decrypted, with its answer checked. `agent`: another agent's (needs read_all). */
  async get(key, { agent } = {}) {
    const q = agent ? `?agent=${enc(agent)}` : "";
    let r;
    try {
      r = await this.request("GET", `/v1/items/${await this.#kid(key, agent)}${q}`);
    } catch (err) {
      if (!(err instanceof HeraldError && err.code === "not_found") || !agent) throw err;
      // Another agent may post with its own key (from the current account key or the previous one), which makes
      // other key ids: try those. One request each, only after a miss.
      for (const k of this.#keysFor(agent).slice(this.#ring.length)) {
        try {
          r = await this.request("GET", `/v1/items/${asUsage(() => keyId(k, agent, key))}${q}`);
          break;
        } catch (e) {
          if (!(e instanceof HeraldError && e.code === "not_found")) throw e;
        }
      }
      if (!r) throw err;
    }
    return decryptItem(this.#keysFor(r.item.agent), r.item, key);
  }

  /** Unacked events (after `since`), decrypted. Never acks. `agents`: those agents' events (read_all). */
  async events({ since, agents } = {}) {
    this.#ring;
    const q = (since !== undefined ? `&after=${eventId(since, "since")}` : "") + agentsParam(agents);
    const r = await this.request("GET", `/v1/events${q.replace("&", "?")}`);
    this.#checkAgents(agents, r);
    return this.#decryptEvents(r.events);
  }

  /**
   * Block until there are unacked events and return them, decrypted; `[]` once `timeout` seconds pass (default:
   * wait for ever). Never acks: ack with `ack(id)` or the next call's `ackThrough`, once you have acted on the events.
   * Rides out server restarts and network blips with backoff, calling `onRetry(error, delayMs)`; throws a `network`
   * error if the server is unreachable at the deadline. `agents`: those agents' events (read_all); those are only
   * read, so keep your place with `since`.
   */
  async wait({ timeout = Infinity, since, agents, ackThrough, onRetry } = {}) {
    if (typeof timeout !== "number" || Number.isNaN(timeout) || timeout < 0) throw new HeraldError("timeout must be seconds", "usage");
    this.#ring; // before acking anything: the events could not be read
    const q = (since !== undefined ? `&after=${eventId(since, "since")}` : "") + agentsParam(agents);
    if (ackThrough !== undefined) await this.ack(eventId(ackThrough, "ackThrough"));
    const deadline = Date.now() + timeout * 1000;
    let backoff = 1000;
    for (;;) {
      const left = Math.ceil((deadline - Date.now()) / 1000);
      const slice = Math.max(0, Math.min(left, 110));
      try {
        const r = await this.request("GET", `/v1/events/wait?timeout=${slice}${q}`, undefined, { timeoutMs: (slice + 30) * 1000 });
        this.#checkAgents(agents, r);
        if (r.events.length > 0 || Date.now() >= deadline) return await this.#decryptEvents(r.events);
        backoff = 1000; // only now: a failing item lookup above must back off too
      } catch (err) {
        // Keep waiting through server restarts and network blips; give up on auth errors.
        if (!(err instanceof HeraldError) || err.code !== "network") throw err;
        // Out of time while the server is unreachable: that is an outage, not a quiet timeout.
        if (Date.now() + backoff >= deadline) throw err;
        onRetry?.(err, backoff);
        await sleep(backoff);
        backoff = Math.min(backoff * 2, 60_000);
      }
    }
  }

  /** Ack every one of this agent's own events up to and including `through`. Returns `{acked_through}`. */
  async ack(through) {
    return this.request("POST", "/v1/events/ack", { through: eventId(through, "ack") });
  }

  /** A server from before `agents` ignores it and would silently cover this agent only. */
  #checkAgents(agents, r) {
    if (agents !== undefined && !r.agents) throw new HeraldError("this server doesn't support reading other agents' events; update it", "other");
  }

  /**
   * The item's key and current version, as sealed in the server's copy. Both null when there is nothing to read
   * (content deleted, or sealed with a key this client doesn't have): the event must still be delivered, or it
   * could never be acked, and an answer then comes out stale. Any other failure (the server is unreachable, say) is
   * thrown: events are read again until acked, so nothing is lost by trying later.
   */
  async #sealedItem(agent, kid, query) {
    try {
      const r = await this.request("GET", `/v1/items/${kid}${query}`);
      if (!r.item.envelope) return { key: null, sealed: null };
      const c = openAny(this.#keysFor(agent), aad.item(agent, kid), r.item.envelope);
      return { key: c.key ?? null, sealed: c.mac ?? null };
    } catch (err) {
      if (err instanceof E2EError || (err instanceof HeraldError && err.code === "not_found")) return { key: null, sealed: null };
      throw err;
    }
  }

  /**
   * Server events → what the agent sees: the item's key, and the answer decrypted and checked. If an item can't be
   * looked up, the events before it are returned, so one bad item doesn't hold back the rest; it throws only when
   * that is the first one. Never skips past it: acking a later event would ack it unseen.
   */
  async #decryptEvents(events) {
    const me = (await this.identity()).agent;
    const out = [];
    const items = new Map(); // one request per item, however many events it has
    for (const e of events) {
      const agent = e.agent ?? me; // named only with `agents`
      const id = `${agent}/${e.key_id}`;
      if (!items.has(id)) {
        try {
          items.set(id, await this.#sealedItem(agent, e.key_id, agent !== me ? `?agent=${enc(agent)}` : ""));
        } catch (err) {
          if (out.length === 0) throw err;
          break;
        }
      }
      const { key, sealed } = items.get(id);
      const ev = { id: e.id, ...(e.agent ? { agent: e.agent } : {}), key, key_id: e.key_id, type: e.type, at: e.at, device: e.device };
      if (e.type === "answered") Object.assign(ev, decryptAnswer(this.#keysFor(agent), agent, e.key_id, e.answer, sealed));
      if (e.type === "snoozed") ev.until = e.until;
      if (e.type === "message") {
        if (!e.message?.envelope) ev.content_deleted = true;
        else {
          try {
            ev.text = openAny(this.#keysFor(agent), aad.message(agent, e.key_id, "human", e.message.message_id), e.message.envelope).text;
          } catch (err) {
            ev.error = err.code ?? "undecryptable";
          }
        }
      }
      out.push(ev);
    }
    return out;
  }
}
