#!/usr/bin/env node
// herald: the agent-side CLI. Dependency-free (Node >= 22), apart from an
// optional QR renderer for `herald device add`. See docs/api.md and README.md.
//
// Content is end-to-end encrypted here (cli/e2e.mjs) with the account key in
// ~/.config/herald/key; the server only ever sees ciphertext.
//
// Exit codes: 0 ok (including `wait` timing out with []), 2 usage/invalid,
// 3 auth, 4 not found, 5 conflict, 6 key problem, 7 network/server (safe to
// retry: every write is idempotent by key), 8 refused by a quota or because the
// server is short of storage (don't retry as is), 1 anything else.

import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  E2EError,
  aad,
  decodeKey,
  encryptMessage,
  deriveKeys,
  encodeKey,
  encryptItem,
  judgeStale,
  newAsk,
  keyId,
  newAccountKey,
  openAny,
  validateContent,
} from "./e2e.mjs";

// 8: refused by a quota or because the server is short of storage. Not worth retrying as is.
const EXIT = { ok: 0, other: 1, usage: 2, auth: 3, notFound: 4, conflict: 5, key: 6, network: 7, refused: 8 };

class CliError extends Error {
  constructor(message, code = EXIT.other, body = null) {
    super(message);
    this.code = code;
    this.body = body;
  }
}

// ---------------------------------------------------------------- args

const REPEATABLE = new Set(["option", "link", "image", "alt"]);
const BOOLEAN = new Set([
  "json", "allow-text", "private", "realert", "reopen", "open", "all", "sensitive", "read-all", "force", "print", "help",
  "no-wait", "done", "dismiss", "print-secret", "show-link",
]);

/**
 * The account key, and pairing links that carry it, go only to a person at a
 * terminal: never into a pipe, a log or an agent's transcript (security review
 * H1), unless the caller says so with --print-secret.
 */
function secretOutputAllowed(flags) {
  return flags["print-secret"] || (process.stdout.isTTY && !flags.json);
}

function refuseSecret(what) {
  return new CliError(
    `refusing to print ${what}: stdout is not a terminal (or --json). Run it yourself in a terminal; ` +
      "never inside an agent session. Pass --print-secret only if a script really needs it.",
    EXIT.usage
  );
}
const VALUED = new Set([
  "ack-through", "agent", "agents", "as", "body", "body-file", "due", "expires", "group", "import", "key", "kind", "notify-at",
  "priority", "priority-cap", "recommend", "since", "state", "tier", "timeout", "title", "url",
]);

function parseArgs(argv) {
  const positional = [];
  const flags = {};
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === "--") {
      positional.push(...argv.slice(i + 1));
      break;
    }
    if (a.startsWith("--")) {
      let [name, value] = a.slice(2).split(/=(.*)/s, 2);
      // A typo, or a flag this copy of the CLI predates, must not be dropped silently.
      if (!BOOLEAN.has(name) && !REPEATABLE.has(name) && !VALUED.has(name)) {
        throw new CliError(`unknown option --${name} (try herald help)`, EXIT.usage);
      }
      if (BOOLEAN.has(name)) {
        flags[name] = value === undefined ? true : value !== "false";
        continue;
      }
      if (value === undefined) {
        if (i + 1 >= argv.length) throw new CliError(`--${name} needs a value`, EXIT.usage);
        value = argv[++i];
      }
      if (REPEATABLE.has(name)) (flags[name] ??= []).push(value);
      else flags[name] = value;
    } else if (a === "-h") {
      flags.help = true;
    } else {
      positional.push(a);
    }
  }
  return { positional, flags };
}

// ---------------------------------------------------------------- config

const CONFIG_DIR = process.env.HERALD_CONFIG_DIR || path.join(os.homedir(), ".config", "herald");
const KEY_FILE = path.join(CONFIG_DIR, "key");
const PREV_KEY_FILE = path.join(CONFIG_DIR, "key.prev");

function ensureConfigDir() {
  fs.mkdirSync(CONFIG_DIR, { recursive: true, mode: 0o700 });
}

function writeSecret(file, content) {
  ensureConfigDir();
  const tmp = `${file}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, content, { mode: 0o600 });
  fs.chmodSync(tmp, 0o600);
  fs.renameSync(tmp, file);
}

function readConfig() {
  try {
    return JSON.parse(fs.readFileSync(path.join(CONFIG_DIR, "config.json"), "utf8"));
  } catch {
    return {};
  }
}

function updateConfig(fn) {
  const c = readConfig();
  fn(c);
  ensureConfigDir();
  fs.writeFileSync(path.join(CONFIG_DIR, "config.json"), JSON.stringify(c, null, 2) + "\n", { mode: 0o600 });
}

function serverUrl(flags) {
  const url = flags.url || process.env.HERALD_URL || readConfig().url;
  if (!url) {
    throw new CliError(`no server URL: set HERALD_URL or write {"url": "..."} to ${path.join(CONFIG_DIR, "config.json")}`, EXIT.usage);
  }
  return url.replace(/\/+$/, "");
}

function readFile(file) {
  try {
    return fs.readFileSync(file, "utf8").trim();
  } catch {
    return null;
  }
}

function agentToken(flags) {
  if (process.env.HERALD_TOKEN) return process.env.HERALD_TOKEN;
  const name = flags.as || process.env.HERALD_AGENT || readConfig().agent;
  if (!name) {
    throw new CliError("no agent token: set HERALD_TOKEN, or HERALD_AGENT (or --as NAME) to use ~/.config/herald/NAME.token", EXIT.usage);
  }
  const t = readFile(path.join(CONFIG_DIR, `${name}.token`));
  if (!t) throw new CliError(`no token file ${path.join(CONFIG_DIR, `${name}.token`)}`, EXIT.auth);
  return t;
}

function adminToken() {
  const t = process.env.HERALD_ADMIN_TOKEN || readFile(path.join(CONFIG_DIR, "admin.token"));
  if (!t) throw new CliError(`no admin token: set HERALD_ADMIN_TOKEN or write ${path.join(CONFIG_DIR, "admin.token")}`, EXIT.auth);
  return t;
}

// ---------------------------------------------------------------- keys

function loadKey(file) {
  const text = readFile(file);
  if (!text) return null;
  try {
    return decodeKey(text);
  } catch (err) {
    throw new CliError(`${file}: ${err.message}`, EXIT.key);
  }
}

/** The current key first, then the previous one (after a rotation), for decrypting. */
function keyring() {
  const current = loadKey(KEY_FILE);
  if (!current) throw new CliError(`no account key at ${KEY_FILE}: run \`herald init\` (or \`herald init --import KEY\`)`, EXIT.key);
  const prev = loadKey(PREV_KEY_FILE);
  return [deriveKeys(current), ...(prev ? [deriveKeys(prev)] : [])];
}

// ---------------------------------------------------------------- http

async function api(flags, token, method, urlPath, body, opts = {}) {
  try {
    return await apiOnce(flags, token, method, urlPath, body, opts);
  } catch (err) {
    // A write rate limit: wait as told (up to a minute) and try once more. Quotas are not retried.
    const retry = err instanceof CliError && err.body?.error?.code === "rate_limited" ? Number(err.body.error.retry_after) : 0;
    if (!(retry > 0 && retry <= 60)) throw err;
    if (process.stderr.isTTY) process.stderr.write(`herald: rate limited; retrying in ${retry}s\n`);
    await new Promise((r) => setTimeout(r, retry * 1000));
    return apiOnce(flags, token, method, urlPath, body, opts);
  }
}

async function apiOnce(flags, token, method, urlPath, body, { timeoutMs = 30_000 } = {}) {
  const url = serverUrl(flags) + urlPath;
  let res;
  try {
    res = await fetch(url, {
      method,
      headers: {
        authorization: `Bearer ${token}`,
        ...(body !== undefined ? { "content-type": "application/json" } : {}),
      },
      body: body !== undefined ? JSON.stringify(body) : undefined,
      signal: AbortSignal.timeout(timeoutMs),
    });
  } catch (err) {
    throw new CliError(`cannot reach ${serverUrl(flags)}: ${err.cause?.code ?? err.message}`, EXIT.network);
  }
  const text = await res.text();
  let json = null;
  try {
    json = text ? JSON.parse(text) : null;
  } catch {
    // not JSON (a proxy error page, say)
  }
  if (res.ok) return json;
  const message = json?.error?.message ?? `HTTP ${res.status}`;
  const code =
    res.status === 400 ? EXIT.usage
    : res.status === 401 || res.status === 403 || json?.error?.code === "bad_token_blocked" ? EXIT.auth
    : res.status === 404 ? EXIT.notFound
    : res.status === 409 ? EXIT.conflict
    : json?.error?.code === "quota" || res.status === 507 ? EXIT.refused
    : res.status >= 500 || res.status === 429 ? EXIT.network
    : EXIT.other;
  throw new CliError(message, code, json);
}

// ---------------------------------------------------------------- agent identity and local state

/** The agent a token belongs to. It is part of every key id and AAD, so it must be right: ask the server once, then cache. */
async function whoami(flags, token) {
  const file = path.join(CONFIG_DIR, "state", `whoami-${crypto.createHash("sha256").update(token).digest("hex").slice(0, 16)}.json`);
  try {
    return JSON.parse(fs.readFileSync(file, "utf8"));
  } catch {
    const r = await api(flags, token, "GET", "/v1/whoami");
    const me = { agent: r.agent, read_all: r.read_all };
    fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
    fs.writeFileSync(file, JSON.stringify(me) + "\n", { mode: 0o600 });
    return me;
  }
}

/**
 * What this machine last posted under each key: the key's name (the server
 * only knows its HMAC) and the content_mac of the current version. An answer's
 * staleness is checked against this record rather than the server's word.
 */
function stateFile(agent, kid) {
  return path.join(CONFIG_DIR, "state", agent, `${kid}.json`);
}

function readState(agent, kid) {
  try {
    return JSON.parse(fs.readFileSync(stateFile(agent, kid), "utf8"));
  } catch {
    return null;
  }
}

function writeState(agent, kid, value) {
  const file = stateFile(agent, kid);
  fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
  const tmp = `${file}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(value) + "\n", { mode: 0o600 });
  fs.renameSync(tmp, file);
}

// ---------------------------------------------------------------- decryption

function decryptAnswer(ring, agent, kid, answer, versions) {
  if (!answer) return null;
  const base = { device: answer.device, at: answer.at };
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
    ...staleFields(judgeStale({ server: answer.stale === true, shown: a.shown_mac, ...versions })),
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

function staleFields(reason) {
  return reason ? { stale: true, stale_reason: reason } : { stale: false };
}

/** Server item JSON (ciphertext) → what the agent sees. */
function decryptItem(ring, item) {
  const local = readState(item.agent, item.key_id);
  const meta = {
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
  if (!item.envelope) return { key: local?.key ?? null, key_id: item.key_id, ...meta, content_deleted: true };
  let c;
  try {
    c = openAny(ring, aad.item(item.agent, item.key_id), item.envelope);
  } catch (err) {
    return { key: local?.key ?? null, key_id: item.key_id, ...meta, error: err.code ?? "undecryptable", message: err.message };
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
    answer: decryptAnswer(ring, item.agent, item.key_id, item.answer, { local: local?.content_mac, sealed: c.mac, pending: !!local?.pending_ask }),
    ...(item.messages?.length ? { messages: decryptMessages(ring, item.agent, item.key_id, item.messages) } : {}),
  };
}

/** `--agents a,b` as a query parameter, or "". */
function agentsQuery(flags) {
  if (flags.agents === undefined) return "";
  if (!flags.agents.split(",").some((n) => n.trim())) throw new CliError("--agents needs agent names: a,b", EXIT.usage);
  return `&agents=${enc(flags.agents)}`;
}

/** A server from before --agents ignores it and would silently cover this agent only. */
function checkAgents(flags, r) {
  if (flags.agents !== undefined && !r.agents) throw new CliError("this server doesn't support --agents; update it", EXIT.other);
}

/** Server events → what the agent sees: the item's key, and the answer decrypted and checked. */
async function decryptEvents(flags, token, ring, me, events) {
  const out = [];
  for (const e of events) {
    const agent = e.agent ?? me.agent; // named only with --agents
    const other = agent !== me.agent;
    const local = readState(agent, e.key_id);
    let key = local?.key ?? null;
    let sealed = null;
    if (e.type === "answered" || !key) {
      // The current version as sealed in the server's copy: needed for every
      // answer (see judgeStale), and for the key's name when this machine has
      // no record of it (posted elsewhere, or the state file was lost).
      try {
        const r = await api(flags, token, "GET", `/v1/items/${e.key_id}${other ? `?agent=${enc(agent)}` : ""}`);
        if (r.item.envelope) {
          const c = openAny(ring, aad.item(agent, e.key_id), r.item.envelope);
          sealed = c.mac ?? null;
          if (!key && c.key) {
            key = c.key;
            // Remember the name only. The version stays unknown locally, so a
            // later answer is still judged against the sealed copy. Another
            // agent's records are its own to write.
            if (!other) writeState(agent, e.key_id, { key, from: "server" });
          }
        }
      } catch {
        // Keep going: the event must still be delivered, or it can never be
        // acked. Without a sealed version an answer can only come out stale.
      }
    }
    const ev = { id: e.id, ...(e.agent ? { agent: e.agent } : {}), key, ...(key ? {} : { key_id: e.key_id }), type: e.type, at: e.at, device: e.device };
    if (e.type === "answered") Object.assign(ev, decryptAnswer(ring, agent, e.key_id, e.answer, { local: local?.content_mac, sealed, pending: !!local?.pending_ask }));
    if (e.type === "snoozed") ev.until = e.until;
    if (e.type === "message") {
      if (!e.message?.envelope) ev.content_deleted = true;
      else {
        try {
          ev.text = openAny(ring, aad.message(agent, e.key_id, "human", e.message.message_id), e.message.envelope).text;
        } catch (err) {
          ev.error = err.code ?? "undecryptable";
        }
      }
    }
    out.push(ev);
  }
  return out;
}

// ---------------------------------------------------------------- output

function wantJson(flags) {
  return flags.json || !process.stdout.isTTY;
}

function out(flags, value, human) {
  if (wantJson(flags) || !human) process.stdout.write(JSON.stringify(value, null, wantJson(flags) ? 0 : 2) + "\n");
  else process.stdout.write(human(value) + "\n");
}

function itemLine(i) {
  const due = i.due ? ` due ${i.due.slice(0, 16).replace("T", " ")}` : "";
  const a = i.answer;
  const ans = a ? ` → ${a.option_label ?? a.text ?? a.error ?? "(deleted)"}${a.stale ? " (stale)" : ""}` : "";
  const title = i.title ?? (i.content_deleted ? "(content deleted)" : `(${i.error ?? "unreadable"})`);
  return `${i.state.padEnd(9)} ${i.priority.padEnd(8)} ${i.agent}/${i.key ?? i.key_id}  ${title}${due}${ans}`;
}

// ---------------------------------------------------------------- time

function parseWhen(v, flag) {
  if (v === undefined) return undefined;
  if (v === "" || v === "none") return null;
  const rel = /^\+(\d+)([mhd])$/.exec(v);
  if (rel) return new Date(Date.now() + Number(rel[1]) * { m: 60_000, h: 3_600_000, d: 86_400_000 }[rel[2]]).toISOString();
  const t = Date.parse(v);
  if (Number.isNaN(t)) throw new CliError(`--${flag}: use ISO-8601 (2026-12-08T09:00) or +30m / +2h / +1d`, EXIT.usage);
  return new Date(t).toISOString();
}

// ---------------------------------------------------------------- commands

function readBody(flags) {
  if (flags["body-file"]) return fs.readFileSync(flags["body-file"], "utf8");
  if (flags.body === "-") return fs.readFileSync(0, "utf8");
  return flags.body;
}

function contentFromFlags(flags, me) {
  if (!flags.key) throw new CliError("--key is required", EXIT.usage);
  if (!flags.title) throw new CliError("--title is required", EXIT.usage);
  const input = { title: flags.title, body: readBody(flags), kind: flags.kind, priority: flags.priority, group: flags.group };
  if (flags.option) {
    input.options = flags.option.map((o) => {
      const m = /^([^:]+):(.+)$/s.exec(o);
      if (!m) throw new CliError(`--option must be id:Label, got "${o}"`, EXIT.usage);
      return { id: m[1], label: m[2], ...(flags.recommend === m[1] ? { recommended: true } : {}) };
    });
    if (flags.recommend && !input.options.some((o) => o.recommended)) {
      throw new CliError(`--recommend ${flags.recommend} is not one of the option ids`, EXIT.usage);
    }
  }
  if (flags["allow-text"]) input.allow_text = true;
  // Agents marked sensitive (`herald agent add --sensitive`) post private items by default.
  input.private = flags.private ?? (readConfig().private_agents ?? []).includes(me.agent);
  if (flags.link) {
    input.links = flags.link.map((l) => {
      const m = /^([^=]+)=(.+)$/s.exec(l);
      if (!m) throw new CliError(`--link must be label=url, got "${l}"`, EXIT.usage);
      return { label: m[1], url: m[2] };
    });
  }
  if (flags.image) {
    // --alt applies to the --image in the same position (optional).
    input.images = flags.image.map((file, i) => {
      let data;
      try {
        data = fs.readFileSync(file);
      } catch (err) {
        throw new CliError(`--image ${file}: ${err.message}`, EXIT.usage);
      }
      return { data, alt: flags.alt?.[i] };
    });
  } else if (flags.alt) {
    throw new CliError("--alt describes an --image; give the image too", EXIT.usage);
  }
  input.due = parseWhen(flags.due, "due");
  input.expires = parseWhen(flags.expires, "expires");
  input.notify_at = parseWhen(flags["notify-at"], "notify-at");
  try {
    return validateContent(flags.key, input);
  } catch (err) {
    if (err instanceof E2EError) throw new CliError(err.message, EXIT.usage);
    throw err;
  }
}

async function postItem(flags, token, content, opts = {}) {
  const ring = keyring();
  const me = await whoami(flags, token);
  // Security review M5: a fresh `ask` for every new question, so an old answer can't pass for an
  // answer to this one. Reused while this machine's record says it is the same asking, so an
  // unchanged re-post stays unchanged. New when there is no current record (a new key, another
  // machine, after `herald delete`) or on --reopen, also when the item is in fact still open: the
  // server's word on its state can't decide this, or a hostile server could claim "open" to keep
  // the old ask. A record from before `ask` existed has none, and the item keeps its old mac until
  // it is reopened.
  //
  // A new ask is saved as `pending_ask` before the PUT, and every post reuses it until a PUT is
  // confirmed. Otherwise a lost response to `--reopen` followed by a plain re-post would put the
  // earlier asking's mac back on an item the server had already reopened.
  const kid = keyIdFor(ring, me.agent, content.key);
  const local = readState(me.agent, kid);
  const ask = local?.pending_ask ?? (opts.reopen || !local?.content_mac ? newAsk() : local.ask);
  if (ask && ask !== local?.ask && ask !== local?.pending_ask) {
    writeState(me.agent, kid, { ...(local ?? {}), key: content.key, pending_ask: ask });
  }
  const sealed = encryptItem(ring[0], me.agent, ask ? { ...content, ask } : content);
  const r = await api(flags, token, "PUT", `/v1/items/${sealed.key_id}`, {
    envelope: sealed.envelope,
    preview: sealed.preview,
    content_mac: sealed.content_mac,
    priority: content.priority,
    notify_at: content.notify_at,
    expires_at: content.expires,
    realert: !!opts.realert,
    reopen: !!opts.reopen,
    images: sealed.images,
  });
  if (r.result !== "closed") {
    // Confirmed: the pending ask (if any) is now the current one.
    writeState(me.agent, sealed.key_id, { key: content.key, content_mac: sealed.content_mac, revision: r.item.revision, ask });
    // Only when the new item is live: if the human closed it, the old one stays as it is.
    await retireOldKeyTwin(flags, token, ring, me.agent, content.key);
  } else if (opts.reopen) {
    // A server that follows the protocol always reopens on --reopen. "closed" here may be a hostile
    // server trying to make the CLI forget the new ask, so keep pending_ask and stop.
    throw new CliError(
      `the server answered "closed" to --reopen for ${content.key}, which it never should. The new asking stays ` +
        `pending: answers for this key are stale (pending_version) until a post is confirmed.`,
      EXIT.conflict
    );
  } else {
    // The server kept the closed item. If its sealed copy is the pending asking, an earlier --reopen
    // did go through (only its response was lost): that asking is current. If a pending ask was
    // already here before this post, a "closed" can't prove that reopen didn't happen: keep it
    // (answers stay pending_version; `herald delete` clears it). Only an ask made by this very post
    // is known never to have been asked: then put back what was here before.
    let sealedMac = null;
    try {
      if (r.item.envelope) sealedMac = openAny(ring, aad.item(me.agent, kid), r.item.envelope).mac ?? null;
    } catch {
      // unreadable: not the pending asking
    }
    if (local?.pending_ask && sealedMac === sealed.content_mac) {
      writeState(me.agent, kid, { key: content.key, content_mac: sealed.content_mac, revision: r.item.revision, ask });
    } else if (local?.pending_ask) {
      // keep the record as it is, pending ask included
    } else {
      const { pending_ask: _dropped, ...before } = local ?? {};
      if (local) writeState(me.agent, kid, before);
      else fs.rmSync(stateFile(me.agent, kid), { force: true });
    }
  }
  return r;
}

/**
 * After a key rotation the same item key maps to a new key_id, so re-posting
 * makes a new item and the old one stays on the phone, unreadable. Delete the
 * old one, but only if the human hasn't touched it (still open or snoozed, no
 * message from them): the server checks that in one transaction, so an answer
 * or message the agent hasn't read is never wiped. Best effort; never fails
 * the post. One extra request per post while key.prev exists; delete key.prev
 * once the old items are gone (docs/self-hosting.md, Keys).
 */
async function retireOldKeyTwin(flags, token, ring, agent, key) {
  if (ring.length < 2) return;
  const oldKid = keyId(ring[1], agent, key);
  try {
    await api(flags, token, "POST", `/v1/items/${oldKid}/retire`, {}, { timeoutMs: 5_000 });
  } catch {
    // 404 (no old twin), 409 (the human touched it) or a network hiccup: leave it.
  }
}

function keyIdFor(ring, agent, key) {
  try {
    return keyId(ring[0], agent, key);
  } catch (err) {
    throw new CliError(err.message, EXIT.usage);
  }
}

const enc = encodeURIComponent;

const COMMANDS = {
  async post({ flags }) {
    const token = agentToken(flags);
    const me = await whoami(flags, token);
    const content = contentFromFlags(flags, me);
    const r = await postItem(flags, token, content, { realert: flags.realert, reopen: flags.reopen });
    const { state, revision, closed_at, closed_by } = r.item;
    if (r.result === "closed") {
      // Not an error: the human already dealt with it. Tell the agent to stop.
      out(flags, { result: "closed", key: content.key, state, closed_at, closed_by }, (v) =>
        `${v.key} is ${v.state} (closed ${v.closed_at} by ${v.closed_by}); not reopened. Use --reopen to reopen it.`
      );
      return;
    }
    out(flags, { result: r.result, key: content.key, revision, state }, (v) => `${v.result} ${v.key} (revision ${v.revision}, ${v.state})`);
  },

  async resolve({ positional, flags }) {
    const key = positional[0];
    if (!key) throw new CliError("usage: herald resolve KEY [--state done|dismissed]", EXIT.usage);
    const token = agentToken(flags);
    const me = await whoami(flags, token);
    const ring = keyring();
    const r = await api(flags, token, "POST", `/v1/items/${keyIdFor(ring, me.agent, key)}/resolve`, { state: flags.state ?? "done" });
    out(flags, { key, state: r.item.state }, (i) => `${i.key} is ${i.state}`);
  },

  /**
   * A message under one of this agent's items: the agent's side of the
   * conversation. --done / --dismiss also close the item, with the message as
   * the closing note ("Merged, deployed").
   */
  async reply({ positional, flags }) {
    const [key, ...words] = positional;
    let text = flags.body ?? words.join(" ");
    if (flags["body-file"] !== undefined) text = fs.readFileSync(flags["body-file"] === "-" ? 0 : flags["body-file"], "utf8");
    if (!key || !text.trim()) throw new CliError('usage: herald reply KEY "text" [--done|--dismiss]', EXIT.usage);
    if (flags.done && flags.dismiss) throw new CliError("--done or --dismiss, not both", EXIT.usage);
    const token = agentToken(flags);
    const me = await whoami(flags, token);
    const ring = keyring();
    const kid = keyIdFor(ring, me.agent, key);
    const messageId = crypto.randomBytes(12).toString("base64url");
    let envelope;
    try {
      envelope = encryptMessage(ring[0], me.agent, kid, "agent", messageId, text);
    } catch (err) {
      if (err instanceof E2EError) throw new CliError(err.message, EXIT.usage);
      throw err;
    }
    let r = await api(flags, token, "POST", `/v1/items/${kid}/messages`, { message_id: messageId, envelope });
    if (flags.done || flags.dismiss) {
      r = await api(flags, token, "POST", `/v1/items/${kid}/resolve`, { state: flags.done ? "done" : "dismissed" });
    }
    out(flags, { key, state: r.item.state, messages: r.item.messages.length }, (v) => `replied under ${v.key} (${v.state})`);
  },

  /** Wipe the item's content on the server now (and from the app at its next sync). */
  async delete({ positional, flags }) {
    const key = positional[0];
    if (!key) throw new CliError("usage: herald delete KEY", EXIT.usage);
    const token = agentToken(flags);
    const me = await whoami(flags, token);
    const ring = keyring();
    const kid = keyIdFor(ring, me.agent, key);
    const r = await api(flags, token, "DELETE", `/v1/items/${kid}`);
    // The next post under this key is a new question: forget its version and `ask` (security
    // review M5), but keep the key's name, which the server doesn't know.
    const local = readState(me.agent, kid);
    writeState(me.agent, kid, { key: local?.key ?? key });
    out(flags, { key, state: r.item.state, content_deleted: r.item.content_deleted }, (i) => `${i.key} deleted`);
  },

  async list({ flags }) {
    const token = agentToken(flags);
    const ring = keyring();
    const q = new URLSearchParams();
    if (flags.open) q.set("state", "open");
    else if (flags.state) q.set("state", flags.state);
    if (flags.all) q.set("agent", "all");
    else if (flags.agent) q.set("agent", flags.agent);
    const r = await api(flags, token, "GET", `/v1/items?${q}`);
    const items = r.items.map((i) => decryptItem(ring, i));
    out(flags, items, (is) => (is.length ? is.map(itemLine).join("\n") : "(no items)"));
  },

  async get({ positional, flags }) {
    const key = positional[0];
    if (!key) throw new CliError("usage: herald get KEY [--agent NAME]", EXIT.usage);
    const token = agentToken(flags);
    const me = await whoami(flags, token);
    const ring = keyring();
    const agent = flags.agent ?? me.agent;
    const q = flags.agent ? `?agent=${enc(flags.agent)}` : "";
    const r = await api(flags, token, "GET", `/v1/items/${keyIdFor(ring, agent, key)}${q}`);
    out(flags, decryptItem(ring, r.item), null);
  },

  async events({ flags }) {
    const token = agentToken(flags);
    const me = await whoami(flags, token);
    const ring = keyring();
    const q = (flags.since !== undefined ? `&after=${enc(flags.since)}` : "") + agentsQuery(flags);
    const r = await api(flags, token, "GET", `/v1/events${q.replace("&", "?")}`);
    checkAgents(flags, r);
    // Always JSON: this is for scripts.
    process.stdout.write(JSON.stringify(await decryptEvents(flags, token, ring, me, r.events)) + "\n");
  },

  async ack({ positional, flags }) {
    const id = Number(positional[0]);
    if (!Number.isInteger(id) || id < 0) throw new CliError("usage: herald ack EVENT_ID", EXIT.usage);
    const r = await api(flags, agentToken(flags), "POST", "/v1/events/ack", { through: id });
    if (process.stdout.isTTY && !flags.json) process.stdout.write(`acked through ${r.acked_through}\n`);
    else process.stdout.write(JSON.stringify(r) + "\n");
  },

  /**
   * Block until there are unacked events, print them as a JSON array, exit 0.
   * Never acks on delivery: ack with `herald ack ID` or the next call's
   * --ack-through, once the events have been acted on. On --timeout, prints [].
   * stdout carries the JSON array and nothing else.
   * With --agents (read_all), the named agents' events, each with its `agent`.
   * Those are only read, so keep your place with --since; acks stay your own.
   */
  async wait({ flags }) {
    const token = agentToken(flags);
    const ring = keyring();
    const me = await whoami(flags, token);
    const agents = agentsQuery(flags);
    if (flags["ack-through"] !== undefined) {
      const id = Number(flags["ack-through"]);
      if (!Number.isInteger(id) || id < 0) throw new CliError("--ack-through needs an event id", EXIT.usage);
      await api(flags, token, "POST", "/v1/events/ack", { through: id });
    }
    const total = flags.timeout !== undefined ? Number(flags.timeout) : Infinity;
    if (Number.isNaN(total) || total < 0) throw new CliError("--timeout must be seconds", EXIT.usage);
    let after = "";
    if (flags.since !== undefined) {
      const id = Number(flags.since);
      if (!Number.isInteger(id) || id < 0) throw new CliError("--since needs an event id", EXIT.usage);
      after = `&after=${id}`;
    }
    const deadline = Date.now() + total * 1000;
    let backoff = 1000;
    for (;;) {
      const left = Math.ceil((deadline - Date.now()) / 1000);
      const slice = Math.max(0, Math.min(left, 110));
      try {
        const r = await api(flags, token, "GET", `/v1/events/wait?timeout=${slice}${after}${agents}`, undefined, { timeoutMs: (slice + 30) * 1000 });
        checkAgents(flags, r);
        backoff = 1000;
        if (r.events.length > 0 || Date.now() >= deadline) {
          process.stdout.write(JSON.stringify(await decryptEvents(flags, token, ring, me, r.events)) + "\n");
          return;
        }
      } catch (err) {
        // Keep waiting through server restarts and network blips; give up on auth errors.
        if (!(err instanceof CliError) || err.code !== EXIT.network) throw err;
        // Out of time while the server is unreachable: that is an outage, not a quiet timeout.
        if (Date.now() + backoff >= deadline) throw err;
        process.stderr.write(`herald wait: ${err.message}; retrying in ${backoff / 1000}s\n`);
        await new Promise((r) => setTimeout(r, backoff));
        backoff = Math.min(backoff * 2, 60_000);
      }
    }
  },

  async whoami({ flags }) {
    const r = await api(flags, agentToken(flags), "GET", "/v1/whoami");
    out(flags, r, (v) => `${v.agent}${v.read_all ? " (read_all)" : ""} at ${v.account.url}`);
  },

  /** A synthetic question, for checking a new device end to end. */
  async test({ flags }) {
    const token = agentToken(flags);
    const key = `herald-test-${new Date().toISOString().replace(/[^0-9]/g, "").slice(0, 14)}`;
    const content = validateContent(key, {
      title: "Herald test: does this reach you?",
      body: "A **synthetic** test item from `herald test`. Answer it from the lock screen.",
      options: [{ id: "yes", label: "Yes", recommended: true }, { id: "no", label: "No" }],
      priority: "high",
      expires: new Date(Date.now() + 3_600_000).toISOString(),
    });
    const r = await postItem(flags, token, content);
    out(flags, { key, result: r.result }, (v) => `posted ${v.key}; answer it on the phone, then: herald wait --timeout 300`);
  },

  // ---------------- admin ----------------

  /** Make the account key (or import it from a backup) and register its fingerprint. */
  async init({ flags }) {
    if (fs.existsSync(KEY_FILE) && !flags.force) {
      throw new CliError(`${KEY_FILE} already exists. \`herald key show\` prints it; \`herald key rotate\` replaces it.`, EXIT.conflict);
    }
    let key;
    try {
      key = flags.import ? decodeKey(flags.import) : newAccountKey();
    } catch (err) {
      throw new CliError(err.message, EXIT.key);
    }
    const keys = deriveKeys(key);
    const r = await api(flags, adminToken(), "PUT", "/v1/admin/account", { key_fingerprint: keys.fingerprint });
    writeSecret(KEY_FILE, encodeKey(key) + "\n");
    out(flags, { key_file: KEY_FILE, fingerprint: keys.fingerprint, server: r.account.url, imported: !!flags.import }, (v) =>
      [
        `Account key ${v.imported ? "imported" : "created"}: ${v.key_file}`,
        `Fingerprint: ${v.fingerprint}`,
        "",
        v.imported ? "" : "Save it in your password manager now: `herald key show`. Without it, nothing on the server can be read.",
        "Next: herald device add \"iPhone\"",
      ].join("\n")
    );
  },

  async key({ positional, flags }) {
    const sub = positional[0];
    if (sub === "show") {
      if (!secretOutputAllowed(flags)) throw refuseSecret("the account key");
      const key = loadKey(KEY_FILE);
      if (!key) throw new CliError(`no account key at ${KEY_FILE}`, EXIT.key);
      const keys = deriveKeys(key);
      out(flags, { key: encodeKey(key), fingerprint: keys.fingerprint }, (v) =>
        `Key:         ${v.key}\nFingerprint: ${v.fingerprint}\n\nKeep the key secret. Restore it with: herald init --import KEY`
      );
      return;
    }
    if (sub === "rotate") {
      const old = loadKey(KEY_FILE);
      if (!old) throw new CliError(`no account key at ${KEY_FILE}`, EXIT.key);
      const key = newAccountKey();
      const keys = deriveKeys(key);
      await api(flags, adminToken(), "PUT", "/v1/admin/account", { key_fingerprint: keys.fingerprint });
      writeSecret(PREV_KEY_FILE, encodeKey(old) + "\n");
      writeSecret(KEY_FILE, encodeKey(key) + "\n");
      out(flags, { fingerprint: keys.fingerprint, previous_key_file: PREV_KEY_FILE }, (v) =>
        [
          `New account key, fingerprint ${v.fingerprint}. The old one is kept in ${v.previous_key_file}`,
          "so answers already sealed with it can still be read here.",
          "",
          "1. Save the new key in your password manager: herald key show",
          "2. Add each phone again (herald device add NAME), then revoke its old entry (herald device revoke UUID).",
          "3. Open items switch to the new key the next time their agent posts them.",
        ].join("\n")
      );
      return;
    }
    throw new CliError("usage: herald key show | herald key rotate", EXIT.usage);
  },

  async agent({ positional, flags }) {
    const [sub, name] = positional;
    const tok = adminToken();
    switch (sub) {
      case "add":
      case "token": {
        if (!name) throw new CliError(`usage: herald agent ${sub} NAME [--sensitive] [--read-all]`, EXIT.usage);
        const file = path.join(CONFIG_DIR, `${name}.token`);
        if (!flags.print && fs.existsSync(file) && !flags.force) {
          throw new CliError(`${file} exists; use --force to replace it`, EXIT.conflict);
        }
        const r =
          sub === "add"
            ? await api(flags, tok, "POST", "/v1/admin/agents", { name, read_all: !!flags["read-all"] })
            : await api(flags, tok, "POST", `/v1/admin/agents/${enc(name)}/tokens`, { read_all: !!flags["read-all"] });
        if (flags.sensitive) {
          // Sensitivity is a client-side default now: the server can't see what is private.
          updateConfig((c) => {
            c.private_agents = [...new Set([...(c.private_agents ?? []), name])].sort();
          });
        }
        if (flags.print) {
          process.stdout.write(r.token + "\n");
          return;
        }
        writeSecret(file, r.token + "\n");
        out(flags, { agent: name, token_file: file, sensitive: !!flags.sensitive }, (v) =>
          `token for ${v.agent} written to ${v.token_file}${v.sensitive ? " (posts private by default)" : ""}`
        );
        return;
      }
      case "list": {
        const r = await api(flags, tok, "GET", "/v1/admin/agents");
        const priv = new Set(readConfig().private_agents ?? []);
        const agents = r.agents.map((a) => ({ ...a, sensitive: priv.has(a.name) }));
        out(flags, agents, (as) =>
          as
            .map(
              (a) =>
                `${a.name}${a.sensitive ? " (sensitive)" : ""} tier=${a.tier} cap=${a.priority_cap}` +
                `${a.max_priority ? ` max=${a.max_priority}` : ""}${a.revoked ? " REVOKED" : ""}`
            )
            .join("\n")
        );
        return;
      }
      case "set": {
        // The admin's knobs: quota tier and priority cap. (max_priority is the human's, set on the phone.)
        if (!name || (!flags.tier && !flags["priority-cap"])) {
          throw new CliError("usage: herald agent set NAME [--tier standard|extended] [--priority-cap low|normal|high|critical]", EXIT.usage);
        }
        const r = await api(flags, tok, "PATCH", `/v1/admin/agents/${enc(name)}`, {
          ...(flags.tier ? { tier: flags.tier } : {}),
          ...(flags["priority-cap"] ? { priority_cap: flags["priority-cap"] } : {}),
        });
        out(flags, r.agent, (a) => `${a.name}: tier ${a.tier}, priority cap ${a.priority_cap}`);
        return;
      }
      case "revoke": {
        if (!name) throw new CliError("usage: herald agent revoke NAME", EXIT.usage);
        await api(flags, tok, "POST", `/v1/admin/agents/${enc(name)}/revoke`);
        out(flags, { agent: name, revoked: true }, (v) => `${v.agent} revoked`);
        return;
      }
      default:
        throw new CliError("usage: herald agent add|token|list|revoke ...", EXIT.usage);
    }
  },

  /**
   * herald device add NAME | herald device list | herald device revoke UUID
   * (also: herald devices [revoke UUID])
   */
  async device({ positional, flags }) {
    const sub = positional[0];
    if (sub === "add") return deviceAdd(positional[1], flags);
    if (sub === "list") positional = positional.slice(1);
    return COMMANDS.devices({ positional, flags });
  },

  async devices({ positional, flags }) {
    const tok = adminToken();
    if (positional[0] === "revoke") {
      if (!positional[1]) throw new CliError("usage: herald device revoke UUID", EXIT.usage);
      await api(flags, tok, "POST", `/v1/admin/devices/${enc(positional[1])}/revoke`);
      out(flags, { device: positional[1], revoked: true }, () => `device ${positional[1]} revoked`);
      return;
    }
    const r = await api(flags, tok, "GET", "/v1/admin/devices");
    out(flags, r.devices, (ds) =>
      ds.length
        ? ds.map((d) => `${d.id}  ${d.status.padEnd(7)}  ${d.name}  push=${d.push ?? "none"}  seen=${d.last_seen_at ?? "never"}`).join("\n")
        : "(no devices)"
    );
  },
};

/**
 * Pre-register a device and hand it everything it needs in one QR code: the
 * server URL, its UUID and secret, and the account key. The QR goes from the
 * terminal straight to the phone's camera; the server sees only the secret's
 * hash and never the key.
 */
async function deviceAdd(name, flags) {
  if (!name) throw new CliError('usage: herald device add NAME [--no-wait] [--show-link]', EXIT.usage);
  // Before anything is created: the link carries the account key.
  if (!secretOutputAllowed(flags)) throw refuseSecret("a pairing link");
  const key = loadKey(KEY_FILE);
  if (!key) throw new CliError(`no account key at ${KEY_FILE}: run \`herald init\` first`, EXIT.key);
  const keys = deriveKeys(key);
  const tok = adminToken();
  const account = (await api(flags, tok, "GET", "/v1/admin/account")).account;
  if (account.key_fingerprint !== keys.fingerprint) {
    throw new CliError(
      `the server expects key ${account.key_fingerprint ?? "(none)"} but ${KEY_FILE} is ${keys.fingerprint}. ` +
        "Run `herald init` (new account) or `herald init --import KEY` (restore).",
      EXIT.key
    );
  }
  const id = crypto.randomUUID();
  const secret = "hd_" + crypto.randomBytes(32).toString("base64url");
  const r = await api(flags, tok, "POST", "/v1/admin/devices", {
    id,
    name,
    secret_hash: crypto.createHash("sha256").update(secret).digest("hex"),
  });
  const uri = `herald://pair?v=1&u=${enc(account.url)}&d=${id}&s=${secret}&k=${encodeKey(key)}`;
  const result = { id, name, fingerprint: keys.fingerprint, pending_until: r.device.pending_until, uri };

  const interactive = process.stdout.isTTY && !flags.json && !flags["no-wait"];
  if (!interactive) {
    // For scripts and tests. The URI carries the account key: treat it like the key.
    out(flags, result, null);
    return;
  }
  let qr = null;
  try {
    // --show-link: for a Mac, which can't scan its own screen. Copy the link and paste it in the app.
    if (flags["show-link"]) throw new Error("link wanted");
    const QR = (await import("qrcode")).default;
    qr = await QR.toString(uri, { type: "terminal", small: true, errorCorrectionLevel: "M" });
  } catch {
    // optional dependency missing: fall back to the link
  }
  process.stdout.write(
    [
      (flags["show-link"] ? `Set up "${name}"` : `Scan with the Herald app to set up "${name}"`) +
        ` (valid until ${new Date(result.pending_until).toLocaleTimeString()}):`,
      "",
      qr ?? (flags["show-link"]
        ? `Click this link to open it in Herald, or copy it and choose "Paste Setup Link" in Herald:\n${uri}`
        : `(no QR renderer installed; open this link on the phone instead)\n${uri}`),
      "",
      `Key fingerprint: ${keys.fingerprint}   (the app must show the same)`,
      "Waiting for the device… (Ctrl-C to stop waiting; it stays pending for 10 minutes)",
    ].join("\n") + "\n"
  );
  const deadline = Date.parse(result.pending_until);
  while (Date.now() < deadline) {
    await new Promise((res) => setTimeout(res, 2000));
    const ds = (await api(flags, tok, "GET", "/v1/admin/devices")).devices;
    const d = ds.find((x) => x.id === id);
    if (d?.status === "active") {
      // The QR code carries the key: take it off the screen and out of scrollback.
      process.stdout.write("\x1b[2J\x1b[3J\x1b[H");
      process.stdout.write(`${name} is set up (${id}). Try it: herald test --as AGENT\n`);
      return;
    }
  }
  process.stdout.write("\x1b[2J\x1b[3J\x1b[H");
  throw new CliError(`${name} was not activated within 10 minutes; run \`herald device add\` again`, EXIT.other);
}

const HELP = `herald: post end-to-end encrypted items to the human, and read their answers.

Agent commands (token: HERALD_TOKEN, or ~/.config/herald/$HERALD_AGENT.token, or --as NAME):
  herald post --key K --title T [--body TEXT | --body - | --body-file F]
              [--kind notice|todo|question] [--option id:Label ...] [--recommend id] [--allow-text]
              [--priority low|normal|high|critical] [--due WHEN] [--expires WHEN] [--notify-at WHEN]
              [--link label=url ...] [--image FILE [--alt TEXT] ...] [--group G] [--private] [--realert] [--reopen]
  herald resolve K [--state done|dismissed]
  herald delete K                                      wipe its content from the server now
  herald list [--open | --state S] [--all | --agent NAME]
  herald get K [--agent NAME]
  herald wait [--timeout SECONDS] [--ack-through ID] [--since ID] [--agents A,B]
                                                       JSON array of unacked events (after ID); [] on timeout,
                                                       exit 7 if the server was unreachable at the deadline.
                                                       --agents: these agents' events, each with its "agent" (others
                                                       need a read_all token). Never acks theirs: pass the last id
                                                       as --since. --ack-through is for your own events only
  herald ack ID                                        ack every event up to and including ID
  herald reply KEY "TEXT" [--done|--dismiss]           a message under an item; optionally close it with it
  herald events [--since ID] [--agents A,B]            poll; does not ack
  herald whoami
  herald test                                          a synthetic question, to check a device

Admin commands (token: HERALD_ADMIN_TOKEN or ~/.config/herald/admin.token):
  herald init [--import KEY]                     make the account key (or restore it from a backup)
  herald key show | herald key rotate     (show and device add print secrets: terminal only, or --print-secret)
  herald agent set NAME [--tier standard|extended] [--priority-cap high|critical]   quotas and the priority cap
  herald device add NAME [--no-wait] [--show-link]  register a phone (QR code) or a Mac (--show-link: a link to paste)
  herald device list | herald device revoke UUID cut a lost phone off at once
  herald agent add NAME [--sensitive] [--read-all] [--print]
  herald agent token NAME [--read-all] [--print] another token for an existing agent
  herald agent list | herald agent revoke NAME

The account key lives in ~/.config/herald/key and never leaves this machine except in a setup QR code.
WHEN is ISO-8601 (2026-12-08T09:00, local time unless it has an offset) or +30m / +2h / +1d.
Server: HERALD_URL or "url" in ~/.config/herald/config.json. Output is JSON when stdout is not a terminal.
Exit codes: 0 ok, 2 usage/invalid, 3 auth, 4 not found, 5 conflict, 6 key problem, 7 network/server (retry),
8 refused: over a quota or the server is short of storage (don't retry as is), 1 other.`;

async function main() {
  let parsed;
  try {
    parsed = parseArgs(process.argv.slice(2));
  } catch (err) {
    process.stderr.write(`herald: ${err.message}\n`);
    return EXIT.usage;
  }
  const [cmd, ...rest] = parsed.positional;
  if (!cmd || parsed.flags.help || cmd === "help") {
    process.stdout.write(HELP + "\n");
    return cmd || parsed.flags.help ? EXIT.ok : EXIT.usage;
  }
  const fn = COMMANDS[cmd];
  if (!fn) {
    process.stderr.write(`herald: unknown command "${cmd}" (try herald help)\n`);
    return EXIT.usage;
  }
  try {
    await fn({ positional: rest, flags: parsed.flags });
    return EXIT.ok;
  } catch (err) {
    if (err instanceof CliError) {
      process.stderr.write(`herald: ${err.message}\n`);
      return err.code;
    }
    if (err instanceof E2EError) {
      process.stderr.write(`herald: ${err.message}\n`);
      return EXIT.key;
    }
    process.stderr.write(`herald: ${err.stack ?? err}\n`);
    return EXIT.other;
  }
}

process.exitCode = await main();
