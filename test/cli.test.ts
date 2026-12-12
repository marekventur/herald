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
import * as e2e from "../cli/e2e.mjs";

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

test("agents: hos (read_all) and health (sensitive: private by default)", async () => {
  await json(["agent", "add", "hos", "--read-all"]);
  await json(["agent", "add", "health", "--sensitive"]);
  // New agents start on the standard tier; these tests post more than it allows.
  for (const a of ["hos", "health"]) assert.equal((await json(["agent", "set", a, "--tier", "extended"])).tier, "extended");
  const agents = await json(["agent", "list"]);
  assert.deepEqual(agents.map((a: any) => [a.name, a.sensitive]), [["health", true], ["hos", false]]);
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
  // As on another machine: without the owner's local records the key's name comes from the sealed item.
  const state = path.join(cfg, "state", "ops");
  assert.ok(fs.existsSync(state));
  fs.renameSync(state, state + ".away");
  try {
    for (const cmd of [["wait", "--timeout", "5"], ["events"]]) {
      const r = await run([...cmd, "--agents", "hos,ops", "--since", String(before)]);
      assert.equal(r.code, 0, r.stderr);
      const events = JSON.parse(r.stdout);
      assert.deepEqual(events.map((e: any) => [e.agent, e.key, e.type]), [["ops", "reboot", "message"], ["ops", "reboot", "answered"]]);
      assert.equal(events[0].text, "after 2am please");
      assert.equal(events[1].option_id, "y");
      assert.ok(!fs.existsSync(state), "the other agent's local records are not written");
    }
  } finally {
    fs.renameSync(state + ".away", state);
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

test("lost or wrong local state never turns an answer into approval", async () => {
  const yesNo = ["--option", "y:Yes", "--option", "n:No"];
  const stateDir = path.join(cfg, "state", "hos");
  const waitOne = async () => {
    const [ev] = JSON.parse((await run(["wait", "--timeout", "5"])).stdout);
    await run(["ack", String(ev.id)]);
    return ev;
  };

  // State file deleted, answer to an older version: stale.
  await json(["post", "--key", "parcel", "--title", "Parcel to the office?", ...yesNo]);
  const old = await phone.item(/Parcel to the office/);
  await json(["post", "--key", "parcel", "--title", "Parcel to home?", ...yesNo]);
  fs.rmSync(stateDir, { recursive: true, force: true });
  await phone.answer(old, "y");
  const a = await waitOne();
  assert.equal(a.key, "parcel", "the key's name comes back from the sealed copy");
  assert.equal(a.stale, true);
  assert.ok(a.stale_reason);

  // State file deleted, answer to the current version: checked against the
  // version sealed in the server's copy, which the server can't forge.
  await json(["post", "--key", "bins", "--title", "Bins out tonight?", ...yesNo]);
  fs.rmSync(stateDir, { recursive: true, force: true });
  await phone.answer(await phone.item(/Bins out/), "y");
  const b = await waitOne();
  assert.equal(b.stale, false);

  // Local record disagrees with the server's latest (another process or
  // machine posted): stale, even though the human saw what this machine posted.
  await json(["post", "--key", "keys", "--title", "Spare keys to Joyce?", ...yesNo]);
  const shown = await phone.item(/Spare keys/);
  const kid = fs.readdirSync(stateDir).find((f) => JSON.parse(fs.readFileSync(path.join(stateDir, f), "utf8")).key === "keys")!;
  const file = path.join(stateDir, kid);
  const rec = JSON.parse(fs.readFileSync(file, "utf8"));
  fs.writeFileSync(file, JSON.stringify({ ...rec, content_mac: "C".repeat(22) }));
  await phone.answer(shown, "y");
  const c = await waitOne();
  assert.equal(c.stale, true);
  assert.equal(c.stale_reason, "conflicting_versions");
});

test("a replayed answer to an earlier asking of the same question is stale (security review M5)", async () => {
  const yesNo = ["--option", "y:Yes", "--option", "n:No"];
  const q = ["post", "--key", "deploy-prod", "--title", "Deploy to production?", ...yesNo];
  const first = await json(q);
  assert.equal(first.result, "created");
  assert.equal((await json(q)).result, "unchanged", "an unchanged re-post keeps its ask, so it stays unchanged");
  const shown = await phone.item(/Deploy to production/);
  assert.equal((await phone.answer(shown, "y")).status, 200);
  const answered = await json(["get", "deploy-prod"]);
  assert.equal(answered.answer.stale, false);

  // The same question, asked again, word for word.
  assert.equal((await json([...q, "--reopen"])).result, "reopened");
  const again = await phone.item(/Deploy to production/);
  assert.notEqual(again.content.mac, shown.content.mac, "a new asking has a new mac");

  // A malicious server marks it answered again and serves the old "Yes" as the answer.
  const { default: Database } = await import("better-sqlite3");
  const db = new Database(dbPath);
  db.prepare(`UPDATE items SET state = 'answered' WHERE id = ?`).run(again.raw.id);
  db.close();
  const replayed = await json(["get", "deploy-prod"]);
  assert.equal(replayed.answer.option_id, "y");
  assert.equal(replayed.answer.stale, true, "the old answer echoes the old mac");
  assert.equal(replayed.answer.stale_reason, "older_version");

  // A --reopen whose response never arrives: the new ask is saved first, so a plain retry reuses it
  // instead of putting the earlier asking's mac back.
  const stateDir0 = path.join(cfg, "state", "hos");
  const recFor = () => fs.readdirSync(stateDir0).filter((f) => f.endsWith(".json"))
    .map((f) => JSON.parse(fs.readFileSync(path.join(stateDir0, f), "utf8"))).find((r) => r.key === "deploy-prod");
  const beforeLost = recFor();
  const lost = await run([...q, "--reopen", "--json"], { HERALD_URL: "http://127.0.0.1:9" });
  assert.notEqual(lost.code, 0);
  const pending = recFor();
  assert.ok(pending.pending_ask && pending.pending_ask !== beforeLost.ask, "the new ask is saved before the PUT");
  assert.equal(pending.content_mac, beforeLost.content_mac, "the confirmed record is untouched");
  // Until a PUT confirms, the current version is unknown: the old "Yes" is stale, from get and from events.
  const pendingGet = await json(["get", "deploy-prod"]);
  assert.equal(pendingGet.answer.option_id, "y");
  assert.equal(pendingGet.answer.stale, true);
  assert.equal(pendingGet.answer.stale_reason, "pending_version");
  const evs = await json(["events", "--since", "0"]);
  const oldYes = evs.filter((e: any) => e.type === "answered" && e.key === "deploy-prod");
  assert.ok(oldYes.length > 0);
  for (const e of oldYes) assert.equal(e.stale_reason, "pending_version");
  // As if the server had committed the reopen and only the response was lost.
  const db2 = new Database(dbPath);
  db2.prepare(`UPDATE items SET state = 'open', closed_at = NULL, closed_by = NULL WHERE id = ?`).run(again.raw.id);
  db2.close();
  assert.equal((await json(q)).result, "updated");
  const retried = await phone.item(/Deploy to production/);
  assert.equal(retried.content.ask, pending.pending_ask, "the plain retry used the pending ask");
  const confirmed = recFor();
  assert.equal(confirmed.ask, pending.pending_ask);
  assert.equal(confirmed.pending_ask, undefined, "cleared once a PUT is confirmed");

  // After a delete, the next post is a new question too: the record keeps only the key's name.
  await json(["delete", "deploy-prod"]);
  const stateDir = path.join(cfg, "state", "hos");
  const rec = fs.readdirSync(stateDir).map((f) => JSON.parse(fs.readFileSync(path.join(stateDir, f), "utf8")))
    .find((r) => r.key === "deploy-prod");
  assert.deepEqual(rec, { key: "deploy-prod" });
});

test("a post refused as closed leaves no pending ask: answers stay judged as before (review of #46)", async () => {
  const yesNo = ["--option", "y:Yes", "--option", "n:No"];
  const q = ["post", "--key", "gate-code", "--title", "Share the gate code with the courier?", ...yesNo];
  await json(q);
  await phone.answer(await phone.item(/gate code/), "y");
  // Another machine, or this one after losing its state: no record of the key.
  const stateDir = path.join(cfg, "state", "hos");
  for (const f of fs.readdirSync(stateDir)) {
    if (JSON.parse(fs.readFileSync(path.join(stateDir, f), "utf8")).key === "gate-code") fs.rmSync(path.join(stateDir, f));
  }
  assert.equal((await json(q)).result, "closed");
  const rec = fs.readdirSync(stateDir).map((f) => JSON.parse(fs.readFileSync(path.join(stateDir, f), "utf8")))
    .find((r) => r.key === "gate-code");
  assert.equal(rec, undefined, "no record left behind, and no pending ask");
  const got = await json(["get", "gate-code"]);
  assert.equal(got.answer.option_id, "y");
  assert.equal(got.answer.stale, false, "judged against the sealed copy, as before the post");
});

test("closed after a lost --reopen: the reopen went through, so its asking becomes current (review of #46)", async () => {
  const yesNo = ["--option", "y:Yes", "--option", "n:No"];
  const q = ["post", "--key", "spare-key", "--title", "Leave the spare key with the neighbour?", ...yesNo];
  await json(q);
  await phone.answer(await phone.item(/spare key/), "n");
  const stateDir = path.join(cfg, "state", "hos");
  const file = path.join(stateDir, fs.readdirSync(stateDir).find((f) =>
    JSON.parse(fs.readFileSync(path.join(stateDir, f), "utf8")).key === "spare-key")!);
  // --reopen fails to reach the server: pending_ask saved.
  assert.notEqual((await run([...q, "--reopen", "--json"], { HERALD_URL: "http://127.0.0.1:9" })).code, 0);
  const pendingRec = fs.readFileSync(file, "utf8");
  // A retry reaches it and reopens with the pending ask, but its response is "lost" too.
  assert.equal((await json([...q, "--reopen"])).result, "reopened");
  fs.writeFileSync(file, pendingRec);
  // The human answers the new asking, which closes it again; then a plain re-post comes back closed.
  await phone.answer(await phone.item(/spare key/), "y");
  assert.equal((await json(q)).result, "closed");
  const rec = JSON.parse(fs.readFileSync(file, "utf8"));
  assert.equal(rec.pending_ask, undefined);
  assert.equal(rec.ask, JSON.parse(pendingRec).pending_ask, "the pending asking is promoted");
  const got = await json(["get", "spare-key"]);
  assert.equal(got.answer.option_id, "y");
  assert.equal(got.answer.stale, false, "the answer to the new asking is current");
});

test("closed while an earlier ask is pending and unproven: it stays pending until delete (review of #46)", async () => {
  const yesNo = ["--option", "y:Yes", "--option", "n:No"];
  const q = ["post", "--key", "plant-water", "--title", "Water the plants while we're away?", ...yesNo];
  await json(q);
  await phone.answer(await phone.item(/Water the plants/), "y");
  assert.notEqual((await run([...q, "--reopen", "--json"], { HERALD_URL: "http://127.0.0.1:9" })).code, 0);
  const stateDir = path.join(cfg, "state", "hos");
  const rec = () => fs.readdirSync(stateDir).map((f) => JSON.parse(fs.readFileSync(path.join(stateDir, f), "utf8")))
    .find((x) => x.key === "plant-water");
  const pendingAsk = rec().pending_ask;
  assert.ok(pendingAsk);
  // The server still has the old asking, closed: a "closed" can't prove the reopen never happened.
  assert.equal((await json(q)).result, "closed");
  assert.equal(rec().pending_ask, pendingAsk, "still pending");
  assert.equal((await json(["get", "plant-water"])).answer.stale_reason, "pending_version");
  // herald delete is the way out.
  await json(["delete", "plant-water"]);
  assert.deepEqual(rec(), { key: "plant-water" });
});

test("a server that answers closed to --reopen: protocol error, the new ask stays pending (review of #46)", async () => {
  const yesNo = ["--option", "y:Yes", "--option", "n:No"];
  const q = ["post", "--key", "wifi-pw", "--title", "Send the guest wifi password?", ...yesNo];
  await json(q);
  const real = (await json(["get", "wifi-pw"]));
  // A hostile server: every PUT answers "closed" with the old item.
  const http = await import("node:http");
  const hostile = http.createServer((req, res) => {
    let body = "";
    req.on("data", (c) => (body += c));
    req.on("end", () => {
      res.setHeader("content-type", "application/json");
      if (req.method === "PUT") res.end(JSON.stringify({ result: "closed", item: { ...real, state: "answered" } }));
      else res.end(JSON.stringify({ agent: "hos", read_all: true }));
    });
  });
  await new Promise<void>((r) => hostile.listen(0, "127.0.0.1", () => r()));
  const port = (hostile.address() as net.AddressInfo).port;
  const r = await run([...q, "--reopen", "--json"], { HERALD_URL: `http://127.0.0.1:${port}` });
  hostile.close();
  assert.equal(r.code, 5, r.stderr);
  assert.match(r.stderr, /closed.*--reopen/);
  const stateDir = path.join(cfg, "state", "hos");
  const rec = fs.readdirSync(stateDir).map((f) => JSON.parse(fs.readFileSync(path.join(stateDir, f), "utf8")))
    .find((x) => x.key === "wifi-pw");
  assert.ok(rec.pending_ask, "the new ask is kept");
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

test("delete wipes the content; the CLI still knows the key", async () => {
  const r = await json(["delete", "bloods"], { HERALD_AGENT: "health" });
  assert.equal(r.state, "deleted");
  const listed = (await json(["list"], { HERALD_AGENT: "health" })).find((i: any) => i.key === "bloods");
  assert.equal(listed.content_deleted, true);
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
