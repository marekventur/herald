import assert from "node:assert/strict";
import crypto from "node:crypto";
import { afterEach, beforeEach, describe, test } from "node:test";
import Database from "better-sqlite3";
import { CLOSES_PER_MINUTE, TIERS } from "../src/model.ts";
import { MIGRATIONS, migrate } from "../src/db.ts";
import { e2e, harness, type Agent, type Harness } from "./helpers.ts";

let h: Harness;
beforeEach(async () => (h = await harness()));
afterEach(async () => h.close());

const MIN = 60_000;
const S = TIERS.standard;

/** A PNG header (all the sniffer reads) followed by noise. */
function png(size = 2000): Buffer {
  const head = Buffer.alloc(24);
  head.writeUInt32BE(0x89504e47, 0);
  head.writeUInt32BE(0x0d0a1a0a, 4);
  head.writeUInt32BE(13, 8);
  head.write("IHDR", 12, "ascii");
  head.writeUInt32BE(10, 16);
  head.writeUInt32BE(10, 20);
  return Buffer.concat([head, crypto.randomBytes(size)]);
}

/** What `herald reply` does. */
function say(agent: Agent, key: string, text: string) {
  const kid = h.keyId(agent.name, key);
  const messageId = crypto.randomBytes(12).toString("base64url");
  const envelope = e2e.encryptMessage(h.keys, agent.name, kid, "agent", messageId, text);
  return h.req("POST", `/v1/items/${kid}/messages`, agent.token, { message_id: messageId, envelope });
}

describe("tiers and quotas (security review M2)", () => {
  test("a new agent is standard, capped at high; the admin can change both", async () => {
    const r = await h.req("POST", "/v1/admin/agents", h.admin, { name: "fresh" });
    assert.equal(r.body.agent.tier, "standard");
    assert.equal(r.body.agent.priority_cap, "high");
    const set = await h.req("PATCH", "/v1/admin/agents/fresh", h.admin, { tier: "extended", priority_cap: "critical" });
    assert.deepEqual([set.body.agent.tier, set.body.agent.priority_cap], ["extended", "critical"]);
    assert.equal((await h.req("PATCH", "/v1/admin/agents/fresh", h.admin, { tier: "gold" })).status, 400);
    assert.equal((await h.req("PATCH", "/v1/admin/agents/fresh", h.admin, { priority_cap: "urgent" })).status, 400);
  });

  test("standard: open items stop at its limit, with a 429 that says why; closing one makes room", async () => {
    const agent = await h.addAgent("small", false, "standard");
    for (let i = 0; i < S.openItems; i++) {
      h.clock.t += MIN; // stay under the write rate
      assert.equal((await h.post(agent, `k${i}`, { title: `item ${i}` })).status, 201);
    }
    h.clock.t += MIN;
    const over = await h.post(agent, "one-more", { title: "one more" });
    assert.equal(over.status, 429);
    assert.equal(over.body.error.code, "quota");
    assert.equal(over.body.error.quota, "open items");
    assert.match(over.body.error.message, /open items quota \(20, tier standard\)/);
    // Updating an open item is fine, and resolving one frees a slot.
    h.clock.t += MIN;
    assert.equal((await h.post(agent, "k0", { title: "item 0, edited" })).status, 200);
    h.clock.t += MIN;
    assert.equal((await h.req("POST", `/v1/items/${h.keyId("small", "k0")}/resolve`, agent.token, { state: "done" })).status, 200);
    h.clock.t += MIN;
    assert.equal((await h.post(agent, "one-more", { title: "one more" })).status, 201);
    // Reopening a closed item needs room too, and fits exactly when there is one slot.
    h.clock.t += MIN;
    assert.equal((await h.post(agent, "k0", { title: "item 0 again" }, { reopen: true })).status, 429);
    h.clock.t += MIN;
    assert.equal((await h.req("POST", `/v1/items/${h.keyId("small", "one-more")}/resolve`, agent.token, { state: "done" })).status, 200);
    h.clock.t += MIN;
    assert.equal((await h.post(agent, "k0", { title: "item 0 again" }, { reopen: true })).status, 200);
  });

  test("standard: no images; extended: images within its daily bytes", async () => {
    const small = await h.addAgent("small", false, "standard");
    const r = await h.post(small, "pic", { title: "pic", images: [{ data: png() }] });
    assert.equal(r.status, 429);
    assert.equal(r.body.error.quota, "image");
    const big = await h.addAgent("big");
    assert.equal((await h.post(big, "pic", { title: "pic", images: [{ data: png() }] })).status, 201);
  });

  test("an item's existing images can be re-posted after the agent moves to standard; new ones can't", async () => {
    const agent = await h.addAgent("mover");
    const img = png();
    assert.equal((await h.post(agent, "pic", { title: "pic", images: [{ data: img }] })).status, 201);
    await h.req("PATCH", "/v1/admin/agents/mover", h.admin, { tier: "standard" });
    h.clock.t += MIN;
    assert.equal((await h.post(agent, "pic", { title: "pic, new title", images: [{ data: img }] })).status, 200);
    h.clock.t += MIN;
    assert.equal((await h.post(agent, "pic", { title: "pic", images: [{ data: img }, { data: png() }] })).status, 429);
  });

  test("stored bytes: a write past the tier's total is refused and rolled back", async () => {
    const agent = await h.addAgent("small", false, "standard");
    const tier = TIERS.standard as { storedBytes: number };
    const saved = tier.storedBytes;
    tier.storedBytes = 30_000;
    try {
      assert.equal((await h.post(agent, "a", { title: "a", body: "x".repeat(10_000) })).status, 201);
      h.clock.t += MIN;
      const r = await h.post(agent, "b", { title: "b", body: "y".repeat(20_000) });
      assert.equal(r.status, 429);
      assert.equal(r.body.error.quota, "stored bytes");
      const n = h.herald.db
        .prepare(`SELECT COUNT(*) AS n FROM items i JOIN agents a ON a.id = i.agent_id WHERE a.name = 'small'`)
        .get() as { n: number };
      assert.equal(n.n, 1, "the refused item was not kept");
      // Over the total (the limit dropped below what is stored), a write that shrinks things still goes.
      tier.storedBytes = 5_000;
      h.clock.t += MIN;
      assert.equal((await h.post(agent, "a", { title: "a", body: "x".repeat(8_000) })).status, 200, "smaller: allowed");
      h.clock.t += MIN;
      assert.equal((await h.post(agent, "a", { title: "a", body: "x".repeat(9_000) })).status, 429, "larger: refused");
    } finally {
      tier.storedBytes = saved;
    }
  });

  test("messages per item follow the tier", async () => {
    const agent = await h.addAgent("small", false, "standard");
    await h.post(agent, "k", { title: "chat" });
    for (let i = 0; i < S.messagesPerItem; i++) {
      h.clock.t += MIN;
      assert.equal((await say(agent, "k", `m${i}`)).status, 200);
    }
    h.clock.t += MIN;
    const r = await say(agent, "k", "one too many");
    assert.equal(r.status, 429);
    assert.equal(r.body.error.quota, "messages per item");
  });

  test("write rate: past the burst, 429 with Retry-After; reads and closing are not limited; time refills it", async () => {
    const agent = await h.addAgent("small", false, "standard");
    for (let i = 0; i < S.writeBurst; i++) assert.equal((await h.post(agent, `k${i}`, { title: `t${i}` })).status, 201);
    const raw = await fetch(`${h.base}/v1/items/${h.keyId("small", "k0")}/messages`, {
      method: "POST",
      headers: { authorization: `Bearer ${agent.token}`, "content-type": "application/json" },
      body: "{}",
    });
    assert.equal(raw.status, 429);
    const body = (await raw.json()) as { error: { code: string } };
    assert.equal(body.error.code, "rate_limited");
    assert.ok(Number(raw.headers.get("retry-after")) >= 1);
    assert.equal((await h.post(agent, "one-more", { title: "x" })).status, 429);
    // Reads, resolving and deleting go through: an agent tidying up is never held back.
    assert.equal((await h.req("GET", "/v1/whoami", agent.token)).status, 200);
    assert.equal((await h.req("POST", `/v1/items/${h.keyId("small", "k0")}/resolve`, agent.token, { state: "done" })).status, 200);
    assert.equal((await h.req("DELETE", `/v1/items/${h.keyId("small", "k1")}`, agent.token)).status, 200);
    h.clock.t += MIN;
    assert.equal((await h.post(agent, "one-more", { title: "x" })).status, 201);
  });

  test("closing has its own bucket: 600 a minute, then 429", async () => {
    const agent = await h.addAgent("tidy", false, "standard");
    const kid = h.keyId("tidy", "gone"); // resolving an unknown key is a 404, which still spends the bucket
    for (let i = 0; i < CLOSES_PER_MINUTE; i++) {
      assert.equal((await h.req("POST", `/v1/items/${kid}/resolve`, agent.token, { state: "done" })).status, 404);
    }
    const r = await h.req("DELETE", `/v1/items/${kid}`, agent.token);
    assert.equal(r.status, 429);
    assert.equal(r.body.error.code, "rate_limited");
    h.clock.t += MIN;
    assert.equal((await h.req("DELETE", `/v1/items/${kid}`, agent.token)).status, 404);
  });

  test("wrong tokens: past 50 a minute from one address, its wrong tokens get 429; its good ones still work", async () => {
    const agent = await h.addAgent("neighbour");
    for (let i = 0; i <= 50; i++) assert.equal((await h.req("GET", "/v1/whoami", `ha_wrong${i}`)).status, 401);
    const blocked = await h.req("GET", "/v1/whoami", "ha_wrong");
    assert.equal(blocked.status, 429);
    assert.equal(blocked.body.error.code, "bad_token_blocked", "not rate_limited, which the CLI retries");
    // Agents on one machine share an address: a stale token there must not lock the others out.
    assert.equal((await h.req("GET", "/v1/whoami", agent.token)).status, 200);
    assert.equal((await h.req("GET", "/v1/admin/agents", h.admin)).status, 200);
  });

  test("stored sizes are kept per item: deleting an item gives its space back", async () => {
    const agent = await h.addAgent("small", false, "standard");
    const id = (h.herald.db.prepare(`SELECT id FROM agents WHERE name = 'small'`).get() as { id: number }).id;
    await h.post(agent, "a", { title: "a", body: "x".repeat(5_000) });
    h.clock.t += MIN;
    await say(agent, "a", "y".repeat(2_000));
    const full = h.herald.storedBytes(id);
    const raw = h.herald.db
      .prepare(
        `SELECT LENGTH(envelope) + COALESCE(LENGTH(preview), 0)
           + (SELECT COALESCE(SUM(LENGTH(envelope)), 0) FROM messages WHERE item_id = items.id) AS n FROM items WHERE agent_id = ?`
      )
      .get(id) as { n: number };
    assert.equal(full, raw.n, "the kept size matches what is stored, message included");
    h.clock.t += MIN;
    assert.equal((await h.req("DELETE", `/v1/items/${h.keyId("small", "a")}`, agent.token)).status, 200);
    assert.equal(h.herald.storedBytes(id), 0);
  });

  test("storage floor: writes that add data get 507 and /healthz says why; reads still work", async () => {
    const { agent, device } = await h.setup({ agent: "hos" });
    h.herald.setStorageProblem("test: disk nearly full");
    try {
      assert.equal((await h.post(agent, "k", { title: "x" })).status, 507);
      assert.equal((await h.req("GET", "/v1/inbox", device.token)).status, 200);
      assert.equal((await h.req("POST", "/v1/inbox/1/messages", device.token, {})).status, 507, "the phone's writes too");
      const hz = await h.req("GET", "/healthz");
      assert.equal(hz.status, 503);
      assert.match(hz.body.storage, /disk nearly full/);
    } finally {
      h.herald.setStorageProblem(null);
    }
    assert.equal((await h.post(agent, "k", { title: "x" })).status, 201);
  });
});

describe("priority cap and push budget (security review L8)", () => {
  async function alerts(cap: "high" | "critical", priority: string) {
    const agent = await h.addAgent("small", false, "standard");
    await h.req("PATCH", "/v1/admin/agents/small", h.admin, { priority_cap: cap });
    await h.addPhone();
    for (let i = 0; i < S.pushesPerHour + 3; i++) {
      h.clock.t += 2 * MIN;
      assert.equal((await h.post(agent, `k${i}`, { title: `t${i}`, priority })).status, 201);
      await h.herald.flush();
    }
    return h.push.sent.length;
  }

  test("past its hourly push budget an agent's pushes wait, then arrive as one summary", async () => {
    assert.equal(await alerts("high", "high"), S.pushesPerHour, "only the budget alerts within the hour");
    h.clock.t += 60 * MIN;
    await h.herald.flush();
    assert.equal(h.push.sent.length, S.pushesPerHour + 1, "the rest come as one summary");
    assert.match(String(h.push.sent.at(-1)!.headers.collapseId), /^summary-/);
  });

  test("a summary holding a high item uses the urgent sound, even with Normal silenced", async () => {
    const agent = await h.addAgent("small", false, "standard");
    const phone = await h.addPhone();
    await h.req("PATCH", "/v1/settings", phone.token, { sound: "none", urgent_sound: "alert" });
    for (let i = 0; i < S.pushesPerHour + 2; i++) {
      h.clock.t += 2 * MIN;
      await h.post(agent, `k${i}`, { title: `t${i}`, priority: "high" });
      await h.herald.flush();
    }
    h.clock.t += 60 * MIN;
    await h.herald.flush();
    const last = h.push.sent.at(-1)!;
    assert.match(String(last.headers.collapseId), /^summary-/);
    assert.equal((last.payload.aps as any).sound, "alert.caf");
  });

  test("critical is capped to high unless the admin opts the agent in, so it stays inside the budget", async () => {
    assert.equal(await alerts("high", "critical"), S.pushesPerHour);
  });

  test("…and with the opt-in, every critical item alerts", async () => {
    assert.equal(await alerts("critical", "critical"), S.pushesPerHour + 3);
  });

  test("an extended agent's high items are never held: only its normal ones count against the budget", async () => {
    const agent = await h.addAgent("hos");
    await h.addPhone();
    const E = TIERS.extended;
    for (let i = 0; i < E.pushesPerHour + 3; i++) {
      h.clock.t += MIN;
      await h.post(agent, `k${i}`, { title: `t${i}`, priority: "high" });
      await h.herald.flush();
    }
    assert.equal(h.push.sent.length, E.pushesPerHour + 3);
    // ...and they don't use up the budget: a normal item still alerts at once (after the 90 s burst window).
    h.clock.t += 2 * MIN;
    await h.post(agent, "n", { title: "normal" });
    await h.herald.flush();
    assert.equal(h.push.sent.length, E.pushesPerHour + 4);
  });

  test("pushes the budget held don't stretch the hold", async () => {
    const agent = await h.addAgent("small", false, "standard");
    await h.addPhone();
    for (let i = 0; i < S.pushesPerHour; i++) {
      await h.post(agent, `k${i}`, { title: `t${i}`, priority: "high" });
      await h.herald.flush();
    }
    assert.equal(h.push.sent.length, S.pushesPerHour);
    // Over budget for the rest of the hour: one held push every few minutes.
    // More of them than the budget, so counting them would keep the hold going.
    for (let i = 0; i < S.pushesPerHour + 1; i++) {
      h.clock.t += 7 * MIN;
      await h.post(agent, `late${i}`, { title: `late ${i}`, priority: "high" });
      await h.herald.flush();
    }
    assert.equal(h.push.sent.length, S.pushesPerHour, "all held");
    // An hour after the first alerts the budget is back, whatever was held meanwhile.
    h.clock.t += 12 * MIN;
    await h.herald.flush();
    assert.equal(h.push.sent.length, S.pushesPerHour + 1, "the held ones arrive as one summary");
    await h.post(agent, "fresh", { title: "fresh", priority: "high" });
    await h.herald.flush();
    assert.equal(h.push.sent.length, S.pushesPerHour + 2, "and the next push alerts at once");
  });
});

describe("migration", () => {
  test("agents that existed before tiers are grandfathered to extended; new ones default to standard", () => {
    const db = new Database(":memory:");
    migrate(db, MIGRATIONS.findIndex((m) => m.includes("ADD COLUMN tier"))); // just before the tiers migration
    db.prepare(`INSERT INTO accounts (name, created_at) VALUES ('a', 0)`).run();
    db.prepare(`INSERT INTO agents (account_id, name, created_at) VALUES (1, 'old', 0)`).run();
    migrate(db);
    db.prepare(`INSERT INTO agents (account_id, name, created_at) VALUES (1, 'new', 0)`).run();
    const rows = db.prepare(`SELECT name, tier, priority_cap FROM agents ORDER BY name`).all();
    assert.deepEqual(rows, [
      { name: "new", tier: "standard", priority_cap: "high" },
      { name: "old", tier: "extended", priority_cap: "high" },
    ]);
    db.close();
  });
});
