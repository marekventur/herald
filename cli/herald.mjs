#!/usr/bin/env node
// herald: the agent-side CLI. Dependency-free (Node >= 22), apart from an
// optional QR renderer for `herald device add`. See docs/api.md and README.md.
//
// A thin wrapper around the client library (packages/client): config files, flags, output and exit codes
// live here. Content is end-to-end encrypted with the account key in ~/.config/herald/key; the server only
// ever sees ciphertext.
//
// Exit codes: 0 ok (including `wait` timing out with []), 2 usage/invalid,
// 3 auth, 4 not found, 5 conflict, 6 key problem, 7 network/server (safe to
// retry: every write is idempotent by key), 8 refused by a quota or because the
// server is short of storage (don't retry as is), 1 anything else.

import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { E2EError, agentKey, decodeKey, deriveKeys, encodeKey, newAccountKey } from "../packages/client/e2e.mjs";
import { Herald, HeraldError, request } from "../packages/client/index.mjs";
import { CLASSES, checkWidget, widgetSvg } from "../packages/client/widget.mjs";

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
  "no-wait", "done", "dismiss", "print-secret", "show-link", "dark",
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
  "priority", "priority-cap", "recommend", "since", "state", "tier", "timeout", "title", "url", "value", "widget", "svg",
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

/** The current key first, then the previous one (after a rotation), for decrypting. Raw: agent keys derive from them. */
function keyring() {
  const current = loadKey(KEY_FILE);
  if (!current) throw new CliError(`no account key at ${KEY_FILE}: run \`herald init\` (or \`herald init --import KEY\`)`, EXIT.key);
  const prev = loadKey(PREV_KEY_FILE);
  return [current, ...(prev ? [prev] : [])];
}

// ---------------------------------------------------------------- http

const EXIT_FOR = { usage: EXIT.usage, auth: EXIT.auth, not_found: EXIT.notFound, conflict: EXIT.conflict, refused: EXIT.refused, network: EXIT.network, key: EXIT.key, other: EXIT.other };

function rateLimitNotice(seconds) {
  if (process.stderr.isTTY) process.stderr.write(`herald: rate limited; retrying in ${seconds}s\n`);
}

/** A request with any token (the admin commands use this). */
function api(flags, token, method, urlPath, body, opts = {}) {
  return request({ url: serverUrl(flags), token }, method, urlPath, body, { onRateLimit: rateLimitNotice, ...opts });
}

// ---------------------------------------------------------------- the client

/**
 * The library, set up from the config directory and the flags. `key: false` for commands that need no account key
 * (ack, whoami). The agent's name comes from the server once and is cached: it is part of every key id and AAD.
 */
async function client(flags, { key = true } = {}) {
  const token = agentToken(flags);
  const url = serverUrl(flags);
  const ring = key ? keyring() : null;
  const file = path.join(CONFIG_DIR, "state", `whoami-${crypto.createHash("sha256").update(token).digest("hex").slice(0, 16)}.json`);
  let identity;
  try {
    identity = JSON.parse(fs.readFileSync(file, "utf8"));
  } catch {
    // not cached yet
  }
  const herald = new Herald({ url, token, key: ring?.[0], previousKey: ring?.[1], identity, onRateLimit: rateLimitNotice });
  if (!identity && key) {
    const me = await herald.identity();
    fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
    fs.writeFileSync(file, JSON.stringify(me) + "\n", { mode: 0o600 });
  }
  return herald;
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
  const input = { key: flags.key, title: flags.title, body: readBody(flags), kind: flags.kind, priority: flags.priority, group: flags.group };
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
  if (flags.value !== undefined) input.value = flags.value;
  if (flags.widget !== undefined) {
    input.widget = readWidget(flags.widget);
    // The library checks it too, but here each problem gets its own line.
    const check = checkWidget(input.widget);
    if (!check.ok) throw new CliError(`the widget doesn't pass its check:\n  ${check.errors.join("\n  ")}`, EXIT.usage);
  }
  return input; // the library validates it
}

/** A widget tree from a JSON file, or stdin for "-". */
function readWidget(file) {
  let text;
  try {
    text = fs.readFileSync(file === "-" ? 0 : file, "utf8");
  } catch (err) {
    throw new CliError(`--widget ${file}: ${err.message}`, EXIT.usage);
  }
  try {
    return JSON.parse(text);
  } catch (err) {
    throw new CliError(`--widget ${file} is not JSON: ${err.message}`, EXIT.usage);
  }
}

const enc = encodeURIComponent;

const COMMANDS = {
  async post({ flags }) {
    const herald = await client(flags);
    const input = contentFromFlags(flags, await herald.identity());
    const r = await herald.post(input, { realert: flags.realert, reopen: flags.reopen });
    if (r.warning) process.stderr.write(`herald: warning: ${r.warning}\n`);
    const { state, revision, closed_at, closed_by } = r.item;
    if (r.result === "closed") {
      // Not an error: the human already dealt with it. Tell the agent to stop.
      out(flags, { result: "closed", key: input.key, state, closed_at, closed_by }, (v) =>
        `${v.key} is ${v.state} (closed ${v.closed_at} by ${v.closed_by}); not reopened. Use --reopen to reopen it.`
      );
      return;
    }
    out(flags, { result: r.result, key: input.key, revision, state }, (v) => `${v.result} ${v.key} (revision ${v.revision}, ${v.state})`);
  },

  /** A status item: a Home Screen widget, never an alert (docs/widgets.md). Same as post --kind status. */
  async status({ positional, flags }) {
    const key = positional[0] ?? flags.key;
    if (!key || !flags.title) throw new CliError("usage: herald status KEY --title T [--value V] [--widget FILE]", EXIT.usage);
    if (flags.kind && flags.kind !== "status") throw new CliError("herald status posts a status; use herald post for other kinds", EXIT.usage);
    return COMMANDS.post({ flags: { ...flags, key, kind: "status" } });
  },

  /** Lays a widget tree out in every size class, as `herald status` does before posting; --svg draws them. */
  async widget({ positional, flags }) {
    const [sub, file] = positional;
    if (sub !== "check" || !file) throw new CliError("usage: herald widget check FILE [--svg DIR] [--dark]", EXIT.usage);
    const tree = readWidget(file);
    const check = checkWidget(tree);
    const drawn = [];
    if (flags.svg && check.errors.every((e) => /^(small|wide|tall|large): /.test(e))) {
      fs.mkdirSync(flags.svg, { recursive: true });
      for (const cls of CLASSES) {
        const f = path.join(flags.svg, `${cls}${flags.dark ? "-dark" : ""}.svg`);
        fs.writeFileSync(f, widgetSvg(tree, cls, { dark: !!flags.dark }));
        drawn.push(f);
      }
    }
    out(flags, { ...check, ...(drawn.length ? { svg: drawn } : {}) }, (v) =>
      [
        v.ok ? "ok: fits every size class" : `${v.errors.length} error(s):`,
        ...v.errors.map((e) => `  ${e}`),
        ...(v.warnings.length ? ["warnings:", ...v.warnings.map((w) => `  ${w}`)] : []),
        ...v.notes.map((n) => `note: ${n}`),
        ...(v.svg ? [`drew ${v.svg.join(", ")}`] : []),
      ].join("\n")
    );
    if (!check.ok) throw new CliError("the widget doesn't pass its check", EXIT.usage);
  },

  async resolve({ positional, flags }) {
    const key = positional[0];
    if (!key) throw new CliError("usage: herald resolve KEY [--state done|dismissed]", EXIT.usage);
    const item = await (await client(flags)).resolve(key, flags.state ?? "done");
    out(flags, { key, state: item.state }, (i) => `${i.key} is ${i.state}`);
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
    const close = flags.done ? "done" : flags.dismiss ? "dismissed" : undefined;
    const r = await (await client(flags)).reply(key, text, { close });
    out(flags, { key, state: r.item.state, messages: r.item.messages.length }, (v) => `replied under ${v.key} (${v.state})`);
  },

  /** Wipe the item's content on the server now (and from the app at its next sync). */
  async delete({ positional, flags }) {
    const key = positional[0];
    if (!key) throw new CliError("usage: herald delete KEY", EXIT.usage);
    const item = await (await client(flags)).delete(key);
    out(flags, { key, state: item.state, content_deleted: item.content_deleted }, (i) => `${i.key} deleted`);
  },

  async list({ flags }) {
    const herald = await client(flags);
    const items = await herald.list({
      state: flags.open ? "open" : flags.state,
      agent: flags.all ? "all" : flags.agent,
    });
    out(flags, items, (is) => (is.length ? is.map(itemLine).join("\n") : "(no items)"));
  },

  async get({ positional, flags }) {
    const key = positional[0];
    if (!key) throw new CliError("usage: herald get KEY [--agent NAME]", EXIT.usage);
    out(flags, await (await client(flags)).get(key, { agent: flags.agent }), null);
  },

  async events({ flags }) {
    const events = await (await client(flags)).events({ since: flags.since, agents: flags.agents });
    // Always JSON: this is for scripts.
    process.stdout.write(JSON.stringify(events) + "\n");
  },

  async ack({ positional, flags }) {
    const id = Number(positional[0]);
    if (!Number.isInteger(id) || id < 0) throw new CliError("usage: herald ack EVENT_ID", EXIT.usage);
    const r = await (await client(flags, { key: false })).ack(id);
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
    const herald = await client(flags);
    const events = await herald.wait({
      timeout: flags.timeout !== undefined ? Number(flags.timeout) : Infinity,
      since: flags.since,
      agents: flags.agents,
      ackThrough: flags["ack-through"],
      onRetry: (err, ms) => process.stderr.write(`herald wait: ${err.message}; retrying in ${ms / 1000}s\n`),
    });
    process.stdout.write(JSON.stringify(events) + "\n");
  },

  async whoami({ flags }) {
    const r = await api(flags, agentToken(flags), "GET", "/v1/whoami");
    out(flags, r, (v) => `${v.agent}${v.read_all ? " (read_all)" : ""} at ${v.account.url}`);
  },

  /** A synthetic question, for checking a new device end to end. */
  async test({ flags }) {
    const herald = await client(flags);
    const key = `herald-test-${new Date().toISOString().replace(/[^0-9]/g, "").slice(0, 14)}`;
    const r = await herald.post({
      key,
      title: "Herald test: does this reach you?",
      body: "A **synthetic** test item from `herald test`. Answer it from the lock screen.",
      options: [{ id: "yes", label: "Yes", recommended: true }, { id: "no", label: "No" }],
      priority: "high",
      expires: new Date(Date.now() + 3_600_000).toISOString(),
    });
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
          "4. Apps with their own agent key need a new one: run `herald agent key NAME` again for each and update its secret.",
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
      case "key": {
        // The agent's own key, for an app that should read and write only its own items (security.md, Agent keys).
        // A secret, like the account key: a terminal only, or --print-secret into a pipe that stores it.
        if (!name) throw new CliError("usage: herald agent key NAME [--print-secret]", EXIT.usage);
        if (!secretOutputAllowed(flags)) throw refuseSecret("an agent key");
        const account = loadKey(KEY_FILE);
        if (!account) throw new CliError(`no account key at ${KEY_FILE}`, EXIT.key);
        let raw;
        try {
          raw = agentKey(account, name);
        } catch (err) {
          throw new CliError(err.message, EXIT.usage);
        }
        const { kid } = deriveKeys(raw);
        const known = (await api(flags, tok, "GET", "/v1/admin/agents")).agents.find((a) => a.name === name);
        if (known?.open_items > 0 && !known.key_kid) {
          // It has been posting with the account key: its own key makes other key ids.
          process.stderr.write(
            `herald: warning: ${name} has ${known.open_items} open item(s) posted with the account key. With its own key ` +
              "it can't reach or read them, and re-posting them makes duplicates. Close them first, or use a new agent.\n"
          );
        }
        if (flags.json) out(flags, { agent: name, key: encodeKey(raw), kid }, null);
        else if (!process.stdout.isTTY) process.stdout.write(encodeKey(raw) + "\n"); // --print-secret into a pipe: the key alone
        else {
          process.stdout.write(
            `Agent key for ${name} (kid ${kid}):\n${encodeKey(raw)}\n\n` +
              "Give it to the app as its Herald key, in place of the account key. It reads and writes only " +
              `${name}'s items.\nRotating the account key changes it: run this again then.\n`
          );
        }
        // After the key is out: if registering fails, it can simply be run again (the key is the same).
        // The server learns the kid (public), so the badge counts this agent's items.
        try {
          await api(flags, tok, "PATCH", `/v1/admin/agents/${enc(name)}`, { key_kid: kid });
        } catch (err) {
          err.message = `the key was printed, but registering its kid failed (run this again): ${err.message}`;
          throw err;
        }
        return;
      }
      case "revoke": {
        if (!name) throw new CliError("usage: herald agent revoke NAME", EXIT.usage);
        await api(flags, tok, "POST", `/v1/admin/agents/${enc(name)}/revoke`);
        out(flags, { agent: name, revoked: true }, (v) => `${v.agent} revoked`);
        return;
      }
      default:
        throw new CliError("usage: herald agent add|token|key|set|list|revoke ...", EXIT.usage);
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
  // The app takes plain http only from its own machine (HeraldCore, SetupLink), so a phone would refuse the link.
  if (!account.url.startsWith("https:")) {
    process.stderr.write(
      `herald: warning: the server's public URL is ${account.url}, and a phone only accepts https. ` +
        "Set HERALD_PUBLIC_URL on the server and restart it.\n"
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
        : `(no QR renderer installed: run \`npm ci\` in the Herald checkout, or open this link on the phone instead)\n${uri}`),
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
                                                       use one key per decision (deploy-42, not deploy)
  herald status K --title T [--value V] [--widget FILE|-] [--link label=url] [--reopen]
                                                       a Home Screen widget, updated in place; never alerts
                                                       (docs/widgets.md). Checks the widget before posting
  herald widget check FILE [--svg DIR] [--dark]        lay a widget out in every size class; --svg draws them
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
  herald agent key NAME                          the agent's own key, for an app (instead of the account key)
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
    if (err instanceof HeraldError) {
      process.stderr.write(`herald: ${err.message}\n`);
      return EXIT_FOR[err.code] ?? EXIT.other;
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
