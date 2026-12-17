// End to end: the real server.js process and the real CLI, talking HTTP, with
// a simulated phone that does what the app will: read the setup link, activate,
// decrypt, answer.
import assert from "node:assert/strict";
import { execFile, spawn, type ChildProcess } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { after, before, test } from "node:test";
import * as e2e from "../packages/client/e2e.mjs";

const ROOT = path.resolve(import.meta.dirname, "..");
const CLI = path.join(ROOT, "cli", "herald.mjs");
let dir: string;
let cfg: string;
let dbPath: string;
let server: ChildProcess;
let env: NodeJS.ProcessEnv;
let url: string;

function freePort(): Promise<number> {
  return new Promise((resolve) => {
    const s = net.createServer().listen(0, "127.0.0.1", () => {
      const port = (s.address() as net.AddressInfo).port;
      s.close(() => resolve(port));
    });
  });
}

function run(args: string[], extraEnv: NodeJS.ProcessEnv = {}): Promise<{ code: number; stdout: string; stderr: string }> {
  return new Promise((resolve) => {
    execFile("node", [CLI, ...args], { env: { ...env, ...extraEnv } }, (err, stdout, stderr) => {
      resolve({ code: err ? ((err as { code?: number }).code ?? 1) : 0, stdout, stderr });
    });
  });
}

async function json(args: string[], extraEnv: NodeJS.ProcessEnv = {}) {
  const r = await run([...args, "--json"], extraEnv);
  assert.equal(r.code, 0, `herald ${args.join(" ")}: ${r.stderr}`);
  return JSON.parse(r.stdout);
}

before(async () => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), "herald-cli-"));
  const port = await freePort();
  url = `http://127.0.0.1:${port}`;
  dbPath = path.join(dir, "app.db");
  const serverEnv = {
    ...process.env,
    NODE_ENV: "development",
    PORT: String(port),
    DATABASE_PATH: dbPath,
    HERALD_PUBLIC_URL: url,
    HERALD_PUSH: "log",
  };
  // Bootstrap the account the way an operator would.
  const adminToken: string = await new Promise((resolve, reject) =>
    execFile("node", ["--import", "tsx", "src/admin.ts", "bootstrap", "test"], { cwd: ROOT, env: serverEnv }, (err, stdout) =>
      err ? reject(err) : resolve(stdout.trim())
    )
  );
  cfg = path.join(dir, "config");
  fs.mkdirSync(cfg);
  fs.writeFileSync(path.join(cfg, "config.json"), JSON.stringify({ url }));
  fs.writeFileSync(path.join(cfg, "admin.token"), adminToken);
  env = { ...process.env, HERALD_CONFIG_DIR: cfg, HERALD_AGENT: "hos" };
  delete env.HERALD_TOKEN;
  delete env.HERALD_URL;

  server = spawn("node", ["server.js"], { cwd: ROOT, env: serverEnv, stdio: ["ignore", "pipe", "inherit"] });
  await new Promise<void>((resolve, reject) => {
    server.stdout!.on("data", (b: Buffer) => b.toString().includes("listening") && resolve());
    server.on("exit", (code) => reject(new Error(`server exited ${code}`)));
  });
});

after(() => {
  server?.kill("SIGTERM");
  fs.rmSync(dir, { recursive: true, force: true });
});

/** The app's side: everything comes from the setup link. */
class Phone {
  token: string;
  id: string;
  keys: e2e.Keys;
  constructor(uri: string) {
    const u = new URL(uri);
    assert.equal(u.protocol, "herald:");
    assert.equal(u.searchParams.get("u"), url);
    this.id = u.searchParams.get("d")!;
    this.token = u.searchParams.get("s")!;
    this.keys = e2e.deriveKeys(e2e.decodeKey(u.searchParams.get("k")!));
  }
  async call(method: string, p: string, body?: unknown) {
    const r = await fetch(url + p, {
      method,
      headers: { authorization: `Bearer ${this.token}`, ...(body ? { "content-type": "application/json" } : {}) },
      body: body ? JSON.stringify(body) : undefined,
    });
    return { status: r.status, body: await r.json() };
  }
  async item(title: RegExp) {
    const items = (await this.call("GET", "/v1/inbox")).body.items;
    for (const raw of items) {
      if (!raw.envelope) continue;
      const content = e2e.open(this.keys, e2e.aad.item(raw.agent, raw.key_id), raw.envelope);
      if (title.test(content.title)) return { raw, content };
    }
    throw new Error(`no item matching ${title}`);
  }
  async answer(shown: { raw: any; content: any }, optionId: string) {
    const envelope = e2e.encryptAnswer(this.keys, shown.raw.agent, shown.raw.key_id, {
      option_id: optionId,
      option_label: shown.content.options.find((o: any) => o.id === optionId).label,
      shown_mac: shown.content.mac,
      device_id: this.id,
      at: new Date().toISOString(),
    });
    return this.call("POST", `/v1/inbox/${shown.raw.id}/answer`, {
      envelope,
      answer_id: crypto.randomUUID(),
      shown_revision: shown.raw.revision,
    });
  }
  async say(shown: { raw: any }, text: string) {
    const messageId = crypto.randomUUID();
    const envelope = e2e.encryptMessage(this.keys, shown.raw.agent, shown.raw.key_id, "human", messageId, text);
    return this.call("POST", `/v1/inbox/${shown.raw.id}/messages`, { envelope, message_id: messageId });
  }
  thread(raw: any) {
    return raw.messages.map((m: any) => ({
      from: m.sender,
      text: e2e.open(this.keys, e2e.aad.message(raw.agent, raw.key_id, m.sender, m.message_id), m.envelope).text,
    }));
  }
}

let phone: Phone;

test("init makes the key (0600), registers its fingerprint, and refuses to run twice", async () => {
  assert.equal((await run(["post", "--key", "x", "--title", "x"])).code, 3, "no agent token yet");
  const r = await json(["init"]);
  assert.match(r.fingerprint, /^[0-9A-F]{4}(-[0-9A-F]{4}){3}$/);
  const stat = fs.statSync(path.join(cfg, "key"));
  assert.equal(stat.mode & 0o777, 0o600);
  assert.equal((await run(["init"])).code, 5);
  assert.equal((await json(["key", "show", "--print-secret"])).fingerprint, r.fingerprint);
});

test("agent key: refused without a terminal, derived from the account key, kid registered", async () => {
  await json(["agent", "add", "app1"]);
  await json(["agent", "add", "app0"]);
  assert.equal((await run(["post", "--as", "app0", "--key", "k", "--title", "posted with the account key"])).code, 0);
  const warned = await run(["agent", "key", "app0", "--print-secret", "--json"]);
  assert.equal(warned.code, 0);
  assert.match(warned.stderr, /app0 has 1 open item/);
  const mistaken = await run(["post", "--as", "app0", "--key", "k2", "--title", "with the account key again"]);
  assert.equal(mistaken.code, 0);
  assert.match(mistaken.stderr, /warning: app0 has its own key/);
  assert.doesNotMatch((await run(["agent", "key", "app1", "--print-secret", "--json"])).stderr, /warning/);
  const refused = await run(["agent", "key", "app1"]);
  assert.equal(refused.code, 2);
  assert.match(refused.stderr, /refusing to print/);
  const r = await json(["agent", "key", "app1", "--print-secret"]);
  const account = e2e.decodeKey((await json(["key", "show", "--print-secret"])).key);
  assert.equal(r.key, e2e.encodeKey(e2e.agentKey(account, "app1")));
  assert.equal(r.kid, e2e.deriveKeys(e2e.agentKey(account, "app1")).kid);
  const bare = await run(["agent", "key", "app1", "--print-secret"]);
  assert.equal(bare.stdout.trim(), r.key, "into a pipe: the key alone");
  assert.equal((await json(["agent", "list"])).find((a: any) => a.name === "app1").key_kid, r.kid);
});

test("agents: hos (read_all) and health (sensitive: private by default)", async () => {
  await json(["agent", "add", "hos", "--read-all"]);
  await json(["agent", "add", "health", "--sensitive"]);
  // New agents start on the standard tier; these tests post more than it allows.
  for (const a of ["hos", "health"]) assert.equal((await json(["agent", "set", a, "--tier", "extended"])).tier, "extended");
  const agents = await json(["agent", "list"]);
  assert.deepEqual(
    agents.filter((a: any) => !["app0", "app1"].includes(a.name)).map((a: any) => [a.name, a.sensitive]),
    [["health", true], ["hos", false]]
  );
});

test("device add: the setup link carries URL, id, secret and key; the phone activates itself", async () => {
  const d = await json(["device", "add", "Test phone", "--no-wait", "--print-secret"]);
  phone = new Phone(d.uri);
  assert.equal(phone.keys.fingerprint, d.fingerprint);
  assert.equal((await json(["device", "list"])).find((x: any) => x.id === d.id).status, "pending");
  const me = await phone.call("PATCH", "/v1/devices/me", { push_token: "ab".repeat(32), push_env: "sandbox", tz: "Europe/London" });
  assert.equal(me.status, 200);
  const info = await phone.call("GET", "/v1/devices/me");
  assert.equal(info.body.account.key_fingerprint, phone.keys.fingerprint, "the app can check its key against the account's");
  assert.equal((await json(["device", "list"])).find((x: any) => x.id === d.id).status, "active");
});

test("wait --agents: another agent's message and answer, decrypted and labelled, and still the owner's to ack", async () => {
  await json(["agent", "add", "ops"]);
  await json(["post", "--as", "ops", "--key", "reboot", "--title", "Reboot tonight?", "--option", "y:Yes", "--option", "n:No"]);
  const before = Math.max(0, ...JSON.parse((await run(["events", "--since", "0"])).stdout).map((e: any) => e.id));
  const shown = await phone.item(/Reboot tonight/);
  assert.equal((await phone.say(shown, "after 2am please")).status, 200);
  assert.equal((await phone.answer(shown, "y")).status, 200);
  for (const cmd of [["wait", "--timeout", "5"], ["events"]]) {
    const r = await run([...cmd, "--agents", "hos,ops", "--since", String(before)]);
    assert.equal(r.code, 0, r.stderr);
    const events = JSON.parse(r.stdout);
    assert.deepEqual(events.map((e: any) => [e.agent, e.key, e.type]), [["ops", "reboot", "message"], ["ops", "reboot", "answered"]]);
    assert.equal(events[0].text, "after 2am please");
    assert.equal(events[1].option_id, "y");
  }
  const own = JSON.parse((await run(["wait", "--as", "ops", "--timeout", "5"])).stdout);
  assert.equal(own.length, 2, "nothing was acked");
  assert.ok(!("agent" in own[0]));
  const denied = await run(["wait", "--as", "ops", "--agents", "hos", "--timeout", "5"]);
  assert.equal(denied.code, 3, denied.stderr);
  assert.equal((await run(["wait", "--agents", ",", "--timeout", "1"])).code, 2);
});

test("post → stale answer → wait decrypts it and flags it stale → ack", async () => {
  const yesNo = ["--option", "yes:Yes", "--option", "no:No"];
  const a = await json(["post", "--key", "deploy", "--title", "Deploy build 41?", ...yesNo]);
  assert.deepEqual([a.result, a.revision], ["created", 1]);
  const shown41 = await phone.item(/build 41/);
  const b = await json(["post", "--key", "deploy", "--title", "Deploy build 42?", ...yesNo]);
  assert.deepEqual([b.result, b.revision], ["updated", 2]);
  assert.equal((await phone.answer(shown41, "yes")).status, 200);

  const events = JSON.parse((await run(["wait", "--timeout", "5"])).stdout);
  assert.equal(events.length, 1);
  assert.equal(events[0].key, "deploy");
  assert.equal(events[0].type, "answered");
  assert.equal(events[0].option_id, "yes");
  assert.equal(events[0].option_label, "Yes");
  assert.equal(events[0].stale, true, "a yes to build 41 is not approval of build 42");
  assert.equal((await run(["ack", String(events[0].id)])).code, 0);
  assert.equal((await run(["wait", "--timeout", "1"])).stdout.trim(), "[]");
});

test("a current answer is not stale; C1: the answered key stays closed on re-post", async () => {
  await json(["post", "--key", "lunch", "--title", "Lunch at 1?", "--option", "y:Yes", "--option", "n:No"]);
  await phone.answer(await phone.item(/Lunch/), "y");
  const [ev] = JSON.parse((await run(["wait", "--timeout", "5"])).stdout);
  assert.equal(ev.key, "lunch");
  assert.equal(ev.stale, false);
  const again = await json(["post", "--key", "lunch", "--title", "Lunch at 1:30?", "--option", "y:Yes", "--option", "n:No"]);
  assert.equal(again.result, "closed");
  assert.equal(again.state, "answered");
  await run(["ack", String(ev.id)]);
});

test("wait --since skips events the caller already holds but has not acked", async () => {
  const yn = ["--option", "y:Yes", "--option", "n:No"];
  await json(["post", "--key", "since-a", "--title", "First?", ...yn]);
  await json(["post", "--key", "since-b", "--title", "Second?", ...yn]);
  await phone.answer(await phone.item(/First\?/), "y");
  const [first] = JSON.parse((await run(["wait", "--timeout", "5"])).stdout);
  assert.equal(first.key, "since-a");
  // Not acked yet: a plain wait returns it again at once; --since waits for what comes next.
  const pending = run(["wait", "--timeout", "10", "--since", String(first.id)]);
  await new Promise((r) => setTimeout(r, 500));
  await phone.answer(await phone.item(/Second\?/), "n");
  const later = JSON.parse((await pending).stdout);
  assert.deepEqual(later.map((e: { key: string }) => e.key), ["since-b"]);
  await run(["ack", String(later[0].id)]);
  assert.equal((await run(["wait", "--since", "x"])).code, 2);
});

test("conversation: wait decrypts the human's message, reply answers under the item, --done closes with a note", async () => {
  await json(["post", "--key", "pr-16", "--kind", "todo", "--title", "Merge Spielwörter #16"]);
  const shown = await phone.item(/Spielwörter #16/);
  assert.equal((await phone.say(shown, "Does this deploy?")).status, 200);

  const events = JSON.parse((await run(["wait", "--timeout", "5"])).stdout);
  const ev = events.find((e: { type: string }) => e.type === "message");
  assert.equal(ev.key, "pr-16");
  assert.equal(ev.text, "Does this deploy?");
  await run(["ack", String(events.at(-1).id)]);

  assert.equal((await json(["reply", "pr-16", "Yes,", "it", "deploys."])).state, "open");
  const done = await json(["reply", "pr-16", "--body", "Merged, deployed ✓", "--done"]);
  assert.equal(done.state, "done");

  const item = (await phone.call("GET", `/v1/inbox/${shown.raw.id}`)).body.item;
  assert.deepEqual(phone.thread(item), [
    { from: "human", text: "Does this deploy?" },
    { from: "agent", text: "Yes, it deploys." },
    { from: "agent", text: "Merged, deployed ✓" },
  ]);
  assert.equal(item.messages[0].seen, true, "acked, so the phone can show it was picked up");
  const got = await json(["get", "pr-16"]);
  assert.equal(got.messages.length, 3);
  assert.equal(got.messages[2].text, "Merged, deployed ✓");
  assert.equal((await run(["reply", "pr-16"])).code, 2);
});

test("an unknown option is refused, not ignored", async () => {
  const r = await run(["post", "--key", "typo", "--title", "x", "--imgae", "chart.png"]);
  assert.equal(r.code, 2);
  assert.match(r.stderr, /unknown option --imgae/);
});

test("wait exits 7, not [], when the server is unreachable at the deadline", async () => {
  const r = await run(["wait", "--timeout", "2"], { HERALD_URL: "http://127.0.0.1:9" });
  assert.equal(r.code, 7, r.stderr);
  assert.equal(r.stdout, "");
});

test("the CLI keeps no record of items: answers are checked against the server's sealed copy", async () => {
  const yesNo = ["--option", "y:Yes", "--option", "n:No"];
  const waitOne = async () => {
    const [ev] = JSON.parse((await run(["wait", "--timeout", "5"])).stdout);
    await run(["ack", String(ev.id)]);
    return ev;
  };

  // Answered after the question changed.
  await json(["post", "--key", "parcel", "--title", "Parcel to the office?", ...yesNo]);
  const old = await phone.item(/Parcel to the office/);
  await json(["post", "--key", "parcel", "--title", "Parcel to home?", ...yesNo]);
  await phone.answer(old, "y");
  const a = await waitOne();
  assert.equal(a.key, "parcel", "the key's name comes from the sealed copy");
  assert.equal(a.stale, true);

  await json(["post", "--key", "bins", "--title", "Bins out tonight?", ...yesNo]);
  await phone.answer(await phone.item(/Bins out/), "y");
  const b = await waitOne();
  assert.equal(b.stale, false);
  assert.ok(b.key_id && b.device_id, "scripts can tell which item and which device");
  const got = await json(["get", "bins"]);
  assert.equal(got.key_id, b.key_id);
  assert.equal(got.answer.device_id, b.device_id);

  assert.equal(fs.existsSync(path.join(cfg, "state", "hos")), false, "no per-item files");
});

test("an answer to an earlier asking of the same question, word for word, is stale", async () => {
  const q = ["post", "--key", "deploy-prod", "--title", "Deploy to production?", "--option", "y:Yes", "--option", "n:No"];
  assert.equal((await json(q)).result, "created");
  assert.equal((await json(q)).result, "unchanged");
  const first = await phone.item(/Deploy to production/);
  assert.equal((await phone.answer(first, "y")).status, 200);
  assert.equal((await json(["get", "deploy-prod"])).answer.stale, false);
  const answers = async () => (await json(["events", "--since", "0"])).filter((e: any) => e.type === "answered" && e.key === "deploy-prod");
  assert.deepEqual((await answers()).map((e: any) => e.stale), [false]);

  // Asked again. Repeating the command (its response was lost, say) doesn't ask a third time.
  const re = await json([...q, "--reopen"]);
  assert.equal(re.result, "reopened");
  const repeat = await json([...q, "--reopen"]);
  assert.equal(repeat.result, "unchanged");
  assert.equal(repeat.revision, re.revision);
  assert.equal((await json(q)).result, "unchanged");

  // The old Yes, read only now, is not an answer to the new asking.
  const [e] = await answers();
  assert.equal(e.option_id, "y");
  assert.equal(e.stale, true);
  assert.equal(e.stale_reason, "server_flagged");

  // Nor is a late tap on the first notification.
  assert.equal((await phone.answer(first, "y")).status, 200);
  const late = await json(["get", "deploy-prod"]);
  assert.equal(late.answer.stale, true);
  assert.equal(late.answer.stale_reason, "server_flagged");

  // An answer to the current asking is current.
  await json([...q, "--reopen"]);
  await phone.answer(await phone.item(/Deploy to production/), "n");
  assert.equal((await json(["get", "deploy-prod"])).answer.stale, false);
  assert.deepEqual((await answers()).map((x: any) => x.stale), [true, true, false]);
});

test("an answer moved to another item doesn't open: one key per decision is safe from replay", async () => {
  const yesNo = ["--option", "y:Yes", "--option", "n:No"];
  for (const n of [1, 2]) await json(["post", "--key", `release-${n}`, "--title", `Release ${n}?`, ...yesNo]);
  await phone.answer(await phone.item(/Release 1/), "y");
  // A malicious server claims release-2 was answered, with the Yes to release-1.
  const { default: Database } = await import("better-sqlite3");
  const db = new Database(dbPath);
  const id = (n: number) => (db.prepare(`SELECT id FROM items WHERE key_id = ?`).get(kids[n]) as { id: number }).id;
  const kids: Record<number, string> = {};
  for (const n of [1, 2]) kids[n] = (await json(["get", `release-${n}`])).key_id;
  db.prepare(
    `INSERT INTO events (item_id, agent_id, account_id, type, actor, device_id, revision, shown_revision, stale, answer_id, envelope, at)
     SELECT ?, agent_id, account_id, type, actor, device_id, 1, 1, 0, 'replayed-1', envelope, at FROM events WHERE item_id = ? AND type = 'answered'`
  ).run(id(2), id(1));
  db.prepare(`UPDATE items SET state = 'answered' WHERE id = ?`).run(id(2));
  db.close();
  const got = await json(["get", "release-2"]);
  assert.equal(got.state, "answered");
  assert.equal(got.answer.option_id, undefined);
  assert.ok(got.answer.error);
});

test("an item posted with the former `ask` value still reads and answers as current", async () => {
  const q = ["post", "--key", "legacy", "--title", "Old CLI question?", "--option", "y:Yes", "--option", "n:No"];
  await json(q);
  const kid = (await json(["get", "legacy"])).key_id;
  const keys = e2e.deriveKeys(e2e.decodeKey(fs.readFileSync(path.join(cfg, "key"), "utf8").trim()));
  const { default: Database } = await import("better-sqlite3");
  const db = new Database(dbPath);
  const row = db.prepare(`SELECT envelope FROM items WHERE key_id = ?`).get(kid) as { envelope: string };
  const item = e2e.open(keys, e2e.aad.item("hos", kid), row.envelope);
  const mac = "L".repeat(22); // what the old CLI computed over the content and the ask
  db.prepare(`UPDATE items SET envelope = ?, content_mac = ? WHERE key_id = ?`)
    .run(e2e.seal(keys, e2e.aad.item("hos", kid), { ...item, ask: "x".repeat(22), mac }), mac, kid);
  db.close();
  await phone.answer(await phone.item(/Old CLI question/), "y");
  const got = await json(["get", "legacy"]);
  assert.equal(got.answer.option_id, "y");
  assert.equal(got.answer.stale, false);

  // Re-posted while still open, it gets a new version once; after that a re-post is unchanged.
  await json([...q, "--reopen"]);
  const db2 = new Database(dbPath);
  db2.prepare(`UPDATE items SET content_mac = ? WHERE key_id = ?`).run(mac, kid);
  db2.close();
  assert.equal((await json(q)).result, "updated");
  assert.equal((await json(q)).result, "unchanged");
});

test("events wait for the item lookup: an unreachable or failing server loses nothing", async () => {
  // Serves one event, then fails the item lookup: the CLI must not hand out an answer it couldn't check.
  const http = await import("node:http");
  const srv = http.createServer((req, res) => {
    res.setHeader("content-type", "application/json");
    if (req.url!.startsWith("/v1/whoami")) return void res.end(JSON.stringify({ agent: "hos", read_all: true }));
    if (req.url!.startsWith("/v1/events")) {
      return void res.end(JSON.stringify({ events: [{ id: 1, key_id: "k".repeat(22), type: "done", at: "2026-12-13T00:00:00Z", device: "x" }], acked_through: 0 }));
    }
    res.statusCode = 503;
    res.end("{}");
  });
  await new Promise<void>((r) => srv.listen(0, "127.0.0.1", () => r()));
  const url = { HERALD_URL: `http://127.0.0.1:${(srv.address() as net.AddressInfo).port}` };
  const ev = await run(["events"], url);
  const w = await run(["wait", "--timeout", "1"], url);
  srv.close();
  assert.equal(ev.code, 7, ev.stderr);
  assert.equal(ev.stdout, "");
  assert.equal(w.code, 7, w.stderr);
  assert.equal(w.stdout, "");
});

test("a failing item lookup holds back only the events from it on, and wait backs off", async () => {
  const http = await import("node:http");
  const kids = ["a", "b"].map((c) => c.repeat(22));
  let events = [0, 1, 0].map((k, n) => ({ id: n + 1, key_id: kids[k], type: "done", at: "2026-12-13T00:00:00Z", device: "x" }));
  let polls = 0;
  const srv = http.createServer((req, res) => {
    if (req.url!.startsWith("/v1/whoami")) return void res.end(JSON.stringify({ agent: "hos", read_all: true }));
    if (req.url!.startsWith("/v1/events")) {
      polls++;
      return void res.end(JSON.stringify({ events, acked_through: 0 }));
    }
    if (req.url!.includes(kids[1])) res.statusCode = 503;
    res.end(JSON.stringify(res.statusCode === 200 ? { item: { envelope: null } } : {}));
  });
  await new Promise<void>((r) => srv.listen(0, "127.0.0.1", () => r()));
  const url = { HERALD_URL: `http://127.0.0.1:${(srv.address() as net.AddressInfo).port}` };
  const first = await run(["wait", "--timeout", "5"], url);
  assert.equal(first.code, 0, first.stderr);
  assert.deepEqual(JSON.parse(first.stdout).map((e: any) => e.id), [1], "not 3: acking it would ack 2 unseen");

  events = events.slice(1);
  polls = 0;
  const stuck = await run(["wait", "--timeout", "6"], url);
  srv.close();
  assert.equal(stuck.code, 7);
  assert.equal(stuck.stdout, "");
  assert.equal(polls, 3, "at 0, 1 and 3 s: the delay doubles");
});

test("wait survives a connection that drops in the middle of an item lookup", async () => {
  const http = await import("node:http");
  let lookups = 0;
  const srv = http.createServer((req, res) => {
    if (req.url!.startsWith("/v1/whoami")) return void res.end(JSON.stringify({ agent: "hos", read_all: true }));
    if (req.url!.startsWith("/v1/events")) {
      return void res.end(JSON.stringify({ events: [{ id: 1, key_id: "k".repeat(22), type: "done", at: "2026-12-13T00:00:00Z", device: "x" }], acked_through: 0 }));
    }
    if (++lookups === 1) {
      res.writeHead(200, { "content-length": "1000" });
      res.write('{"item":');
      return void setTimeout(() => res.destroy(), 50);
    }
    res.end(JSON.stringify({ item: { envelope: null } }));
  });
  await new Promise<void>((r) => srv.listen(0, "127.0.0.1", () => r()));
  const r = await run(["wait", "--timeout", "20"], { HERALD_URL: `http://127.0.0.1:${(srv.address() as net.AddressInfo).port}` });
  srv.close();
  assert.equal(r.code, 0, r.stderr);
  assert.equal(JSON.parse(r.stdout)[0].id, 1);
  assert.equal(lookups, 2);
});

test("sensitive agents post private items; read_all lists everything, decrypted", async () => {
  await json(["post", "--key", "bloods", "--title", "Blood test results are in"], { HERALD_AGENT: "health" });
  const all = await json(["list", "--all"]);
  const bloods = all.find((i: any) => i.key === "bloods");
  assert.equal(bloods.agent, "health");
  assert.equal(bloods.title, "Blood test results are in");
  assert.equal(bloods.private, true);
  assert.equal((await run(["list", "--all"], { HERALD_AGENT: "health" })).code, 3, "health has no read_all");
});

test("the server's database holds no plaintext", async () => {
  const raw = fs.readFileSync(dbPath).toString("latin1") + (fs.existsSync(dbPath + "-wal") ? fs.readFileSync(dbPath + "-wal").toString("latin1") : "");
  for (const s of ["Deploy build", "Blood test", "Lunch", "bloods", "deploy"]) assert.ok(!raw.includes(s), s);
});

test("delete wipes the content, the key's name included", async () => {
  const r = await json(["delete", "bloods"], { HERALD_AGENT: "health" });
  assert.equal(r.state, "deleted");
  const got = await json(["get", "bloods"], { HERALD_AGENT: "health" });
  assert.equal(got.key, "bloods");
  assert.equal(got.content_deleted, true);
  const listed = (await json(["list"], { HERALD_AGENT: "health" })).find((i: any) => i.key_id === got.key_id);
  assert.equal(listed.content_deleted, true);
  assert.equal(listed.key, null, "only its HMAC is left, and the CLI keeps no list of keys");
});

test("key rotate: new fingerprint, and items under the old key still read here", async () => {
  const before = (await json(["key", "show", "--print-secret"])).fingerprint;
  const r = await json(["key", "rotate"]);
  assert.notEqual(r.fingerprint, before);
  const lunch = (await json(["list"])).find((i: any) => i.key === "lunch");
  assert.equal(lunch.title, "Lunch at 1?", "decrypted with key.prev");
  // A device added now gets the new key.
  const d = await json(["device", "add", "New phone", "--no-wait", "--print-secret"]);
  assert.equal(new Phone(d.uri).keys.fingerprint, r.fingerprint);
});

test("after a rotation, re-posting a key retires its open twin under the old key", async () => {
  await json(["post", "--key", "coffee", "--title", "Coffee at 3?"]);
  await json(["key", "rotate"]);
  await json(["post", "--key", "coffee", "--title", "Coffee at 3?"]);
  const coffee = (await json(["list"])).filter((i: any) => i.key === "coffee" && i.state !== "deleted");
  assert.equal(coffee.length, 1, "the new item only; the open old one is deleted");
});

test("…but not one the human wrote under: their message stays for the agent", async () => {
  await json(["post", "--key", "tea", "--title", "Tea at 4?"]);
  const old = (await json(["list"])).find((i: any) => i.key === "tea");
  const current = e2e.deriveKeys(e2e.decodeKey(fs.readFileSync(path.join(cfg, "key"), "utf8").trim()));
  const kid = e2e.keyId(current, old.agent, "tea");
  const raw = (await phone.call("GET", "/v1/inbox")).body.items.find((i: any) => i.key_id === kid);
  assert.equal((await phone.say({ raw }, "Make it 5")).status, 200);
  await json(["key", "rotate"]);
  await json(["post", "--key", "tea", "--title", "Tea at 4?"]);
  const tea = (await json(["list"])).filter((i: any) => i.key === "tea" && i.state !== "deleted");
  assert.equal(tea.length, 2, "the old item, with the message, is kept");
});

test("…nor an answered one", async () => {
  await json(["post", "--key", "cake", "--title", "Cake?", "--option", "y:Yes", "--option", "n:No"]);
  const current = e2e.deriveKeys(e2e.decodeKey(fs.readFileSync(path.join(cfg, "key"), "utf8").trim()));
  const agent = (await json(["list"])).find((i: any) => i.key === "cake").agent;
  const raw = (await phone.call("GET", "/v1/inbox")).body.items.find((i: any) => i.key_id === e2e.keyId(current, agent, "cake"));
  const shown = { raw, content: { options: [{ id: "y", label: "Yes" }], mac: "x" } };
  assert.equal((await phone.answer(shown, "y")).status, 200);
  await json(["key", "rotate"]);
  await json(["post", "--key", "cake", "--title", "Cake?", "--option", "y:Yes", "--option", "n:No"]);
  const cake = (await json(["list"])).filter((i: any) => i.key === "cake" && i.state !== "deleted");
  assert.equal(cake.length, 2, "the answered old item is kept");
});

test("…and nothing is retired when the human already closed the new item", async () => {
  await json(["post", "--key", "mug", "--title", "Wash the mug"]);
  await json(["key", "rotate"]);
  // Make the new-key item without retiring the old one, then close it from the phone.
  const prev = path.join(cfg, "key.prev");
  fs.renameSync(prev, prev + ".away");
  try {
    await json(["post", "--key", "mug", "--title", "Wash the mug"]);
  } finally {
    fs.renameSync(prev + ".away", prev);
  }
  const current = e2e.deriveKeys(e2e.decodeKey(fs.readFileSync(path.join(cfg, "key"), "utf8").trim()));
  const agent = (await json(["list"])).find((i: any) => i.key === "mug").agent;
  const fresh = (await phone.call("GET", "/v1/inbox")).body.items.find((i: any) => i.key_id === e2e.keyId(current, agent, "mug"));
  assert.equal((await phone.call("POST", `/v1/inbox/${fresh.id}/dismiss`, {})).status, 200);
  const r = await json(["post", "--key", "mug", "--title", "Wash the mug"]);
  assert.equal(r.result, "closed");
  const mugs = (await json(["list"])).filter((i: any) => i.key === "mug" && i.state !== "deleted");
  assert.equal(mugs.length, 2, "the old item stays: no live replacement");
});

test("key show and device add refuse to print secrets into a pipe without --print-secret", async () => {
  for (const args of [["key", "show"], ["device", "add", "Piped phone", "--no-wait"]]) {
    const r = await run(args);
    assert.equal(r.code, 2, args.join(" "));
    assert.match(r.stderr, /refusing to print/);
    assert.ok(!/herald:\/\/pair|"key"/.test(r.stdout), "nothing secret on stdout");
  }
  const devices = await json(["device", "list"]);
  assert.ok(!devices.some((d: any) => d.name === "Piped phone"), "no device was created");
});

test("a quota refusal exits 8, not 7: callers retry 7", async () => {
  await json(["agent", "add", "tiny"]); // standard: no images
  const png = Buffer.concat([Buffer.from("89504e470d0a1a0a0000000d49484452000000010000000100", "hex"), Buffer.alloc(100)]);
  const file = path.join(dir, "one.png");
  fs.writeFileSync(file, png);
  const r = await run(["post", "--as", "tiny", "--key", "pic", "--title", "pic", "--image", file]);
  assert.equal(r.code, 8, r.stderr);
  assert.match(r.stderr, /image quota/);
});

test("herald status posts a widget after checking it; herald widget check draws it", async () => {
  const good = path.join(dir, "good.json");
  const bad = path.join(dir, "bad.json");
  fs.writeFileSync(good, JSON.stringify({ stack: "v", children: [{ text: "Sales", size: 13 }, { text: "£148", size: 34, weight: "bold" }] }));
  fs.writeFileSync(bad, JSON.stringify({ text: "A headline far too long for any widget", size: 34 }));

  const checked = await json(["widget", "check", good, "--svg", path.join(dir, "svg")]);
  assert.equal(checked.ok, true);
  assert.equal(checked.svg.length, 4);
  assert.match(fs.readFileSync(path.join(dir, "svg", "small.svg"), "utf8"), /£148/);
  const failed = await run(["widget", "check", bad]);
  assert.equal(failed.code, 2);
  assert.match(failed.stdout, /small: widget: text .* doesn't fit/);

  const tooOld = await run(["status", "sales", "--title", "Sales"]);
  assert.equal(tooOld.code, 5, "the phone hasn't said it can show statuses");
  assert.match(tooOld.stderr, /newer Herald app/);
  assert.equal((await phone.call("PATCH", "/v1/devices/me", { features: "status" })).status, 200);
  const refused = await run(["status", "sales", "--title", "Sales", "--widget", bad]);
  assert.equal(refused.code, 2);
  assert.match(refused.stderr, /doesn't pass its check:\n  small:/);
  const posted = await json(["status", "sales", "--title", "Sales", "--value", "£148", "--widget", good]);
  assert.equal(posted.result, "created");
  const item = await json(["get", "sales"]);
  assert.equal(item.kind, "status");
  assert.equal(item.value, "£148");
  assert.equal(item.widget.children[1].text, "£148");
});

test("device revoke cuts the phone off", async () => {
  assert.equal((await run(["device", "revoke", phone.id])).code, 0);
  assert.equal((await phone.call("GET", "/v1/inbox")).status, 401);
});

test("without the key file the CLI says so (exit 6), rather than posting plaintext", async () => {
  fs.renameSync(path.join(cfg, "key"), path.join(cfg, "key.away"));
  try {
    const r = await run(["post", "--key", "x", "--title", "x"]);
    assert.equal(r.code, 6);
    assert.match(r.stderr, /herald init/);
  } finally {
    fs.renameSync(path.join(cfg, "key.away"), path.join(cfg, "key"));
  }
});
