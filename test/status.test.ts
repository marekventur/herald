import assert from "node:assert/strict";
import { afterEach, beforeEach, describe, test } from "node:test";
import { harness, type Harness } from "./helpers.ts";
import * as e2e from "../packages/client/e2e.mjs";

let h: Harness;
beforeEach(async () => (h = await harness()));
afterEach(async () => h.close());

const DAY = 86_400_000;
const TREE = { stack: "v", children: [{ text: "Today", size: 13, color: "secondary" }, { text: "£148", size: 34, weight: "bold" }] };
const alerts = () => h.push.sent.filter((s) => s.headers.kind !== "widgets");
const widgetPushes = () => h.push.sent.filter((s) => s.headers.kind === "widgets");

describe("status items", () => {
  test("never alert, but poke the widgets; flagged in the item JSON; the tree is sealed", async () => {
    const { agent, device } = await h.setup({ agent: "shop" });
    assert.equal((await h.req("PATCH", "/v1/devices/me", device.token, { widget_token: "cd".repeat(32) })).status, 200);
    await h.herald.tick();

    const r = await h.post(agent, "today", { kind: "status", title: "Sales", value: "£148", widget: TREE, priority: "high" });
    assert.equal(r.status, 201);
    assert.equal(r.body.item.status, true);
    await h.herald.tick();
    await h.herald.flush();
    assert.equal(alerts().length, 0, "no alert, even at high priority");
    assert.equal(widgetPushes().length, 1);

    const dump = JSON.stringify(h.herald.db.prepare("SELECT * FROM items").all());
    for (const secret of ["£148", "Sales", "Today"]) assert.ok(!dump.includes(secret), secret);

    const inbox = (await h.req("GET", "/v1/inbox", device.token)).body;
    const raw = inbox.items.find((i: any) => i.key_id === h.keyId("shop", "today"));
    assert.equal(raw.status, true);
    const c = e2e.open(h.keys, e2e.aad.item("shop", raw.key_id), raw.envelope);
    assert.equal(c.kind, "status");
    assert.equal(c.value, "£148");
    assert.deepEqual(c.widget, TREE);
  });

  test("updates in place without alerting; reopen, realert and messages don't alert either", async () => {
    const { agent } = await h.setup({ agent: "shop" });
    await h.post(agent, "today", { kind: "status", title: "Sales", value: "£1" });
    const u = await h.post(agent, "today", { kind: "status", title: "Sales", value: "£2" }, { realert: true });
    assert.equal(u.body.result, "updated");
    await h.req("POST", `/v1/items/${h.keyId("shop", "today")}/resolve`, agent.token, { state: "done" });
    const re = await h.post(agent, "today", { kind: "status", title: "Sales", value: "£3" }, { reopen: true });
    assert.equal(re.body.result, "reopened");
    await h.herald.flush();
    assert.equal(alerts().length, 0);
  });

  test("not in the badge; an ordinary item still is", async () => {
    const { agent, device } = await h.setup({ agent: "shop" });
    await h.post(agent, "today", { kind: "status", title: "Sales" });
    const badge = async () => (await h.req("GET", "/v1/inbox", device.token)).body.badge;
    assert.equal(await badge(), 0);
    await h.post(agent, "note", { title: "A note" });
    assert.equal(await badge(), 1);
  });

  test("expires after 90 days without a re-post (not 30); a re-post renews it", async () => {
    const { agent } = await h.setup({ agent: "shop" });
    await h.post(agent, "today", { kind: "status", title: "Sales" });
    await h.post(agent, "note", { title: "A note" });
    h.clock.t += 31 * DAY;
    h.herald.applyRetention();
    const state = (k: string) => (h.herald.db.prepare("SELECT state FROM items WHERE key_id = ?").get(h.keyId("shop", k)) as any).state;
    assert.equal(state("today"), "open");
    assert.equal(state("note"), "expired");
    await h.post(agent, "kept", { kind: "status", title: "Kept" });
    h.clock.t += 50 * DAY;
    await h.post(agent, "kept", { kind: "status", title: "Kept" }); // unchanged, but renews it
    h.clock.t += 10 * DAY;
    h.herald.applyRetention();
    assert.equal(state("today"), "expired", "91 days without a re-post");
    assert.equal(state("kept"), "open");
  });

  test("an item that becomes a status drops its queued alert; same content but a new flag is an update", async () => {
    const { agent } = await h.setup({ agent: "shop" });
    await h.post(agent, "k", { title: "Later", notify_at: new Date(h.clock.t + 3_600_000).toISOString() });
    const sealed = (status: boolean) => {
      const content = e2e.validateContent("k", { title: "Later", notify_at: new Date(h.clock.t + 3_600_000).toISOString() });
      const s = e2e.encryptItem(h.keys, "shop", content);
      return { envelope: s.envelope, preview: s.preview, content_mac: s.content_mac, notify_at: content.notify_at, status };
    };
    const r = await h.req("PUT", `/v1/items/${h.keyId("shop", "k")}`, agent.token, sealed(true));
    assert.equal(r.body.result, "updated");
    assert.equal(r.body.item.status, true);
    h.clock.t += 2 * 3_600_000;
    await h.herald.tick();
    await h.herald.flush();
    assert.equal(alerts().length, 0);
  });

  test("refused while a device runs an app from before status items; allowed once it says it can show them", async () => {
    const { agent } = await h.setup({ agent: "shop" });
    const old = await h.addPhone({ features: null });
    const r = await h.post(agent, "today", { kind: "status", title: "Sales" });
    assert.equal(r.status, 409);
    assert.equal(r.body.error.code, "status_unsupported");
    assert.match(r.body.error.message, /Test iPhone/);
    assert.equal((await h.post(agent, "note", { title: "An ordinary item" })).status, 201, "other items are fine");
    assert.equal((await h.req("PATCH", "/v1/devices/me", old.token, { features: "status" })).status, 200);
    assert.equal((await h.post(agent, "today", { kind: "status", title: "Sales" })).status, 201);

    // An existing status keeps working (and stays alive) when an old build turns up later.
    await h.addPhone({ features: null });
    assert.equal((await h.post(agent, "today", { kind: "status", title: "Sales", value: "£2" })).body.result, "updated");
    assert.equal((await h.post(agent, "other", { kind: "status", title: "New" })).status, 409, "a new one waits");
  });

  test("a critical alert that was repeating stops when the item becomes a status", async () => {
    const { agent } = await h.setup({ agent: "pager" });
    await h.req("PATCH", "/v1/admin/agents/pager", h.admin, { priority_cap: "critical" });
    await h.post(agent, "fire", { title: "Prod is down", priority: "critical" });
    await h.herald.tick();
    assert.equal(alerts().length, 1);
    await h.post(agent, "fire", { kind: "status", title: "Prod", value: "down", priority: "critical" });
    const row = h.herald.db.prepare("SELECT repeat_from FROM items").get() as { repeat_from: number | null };
    assert.equal(row.repeat_from, null);
    for (let i = 0; i < 20; i++) {
      h.clock.t += 60_000;
      await h.herald.tick();
    }
    assert.equal(alerts().length, 1, "no repeats");
  });

  test("the server rejects a non-boolean status", async () => {
    const { agent } = await h.setup({ agent: "shop" });
    const content = e2e.validateContent("k", { title: "x" });
    const s = e2e.encryptItem(h.keys, "shop", content);
    const r = await h.req("PUT", `/v1/items/${s.key_id}`, agent.token, { envelope: s.envelope, content_mac: s.content_mac, status: "yes" });
    assert.equal(r.status, 400);
  });
});

describe("status content", () => {
  test("validated by the client: kind status takes value and widget; others can't", () => {
    const c = e2e.validateContent("k", { kind: "status", title: "Sales", value: "£148", widget: TREE });
    assert.equal(c.value, "£148");
    assert.throws(() => e2e.validateContent("k", { title: "x", value: "1" }), /only a status/);
    assert.throws(() => e2e.validateContent("k", { title: "x", widget: TREE }), /only a status/);
    assert.throws(() => e2e.validateContent("k", { kind: "status", title: "x", due: "2026-12-24T00:00:00Z" }), /due/);
    assert.throws(() => e2e.validateContent("k", { kind: "status", title: "x", options: [{ id: "a", label: "A" }, { id: "b", label: "B" }] }), /only a question/);
    assert.throws(() => e2e.validateContent("k", { kind: "status", title: "x", value: "x".repeat(41) }), /value/);
  });

  test("a tree that doesn't fit is refused before it's sealed", () => {
    const tooBig = { stack: "v", children: [{ text: "A very long line of text that can't possibly fit in a small widget", size: 34 }] };
    assert.throws(() => e2e.validateContent("k", { kind: "status", title: "x", widget: tooBig }), /doesn't fit/);
    assert.throws(() => e2e.validateContent("k", { kind: "status", title: "x", widget: { text: "x", colour: "red" } }), /unknown property/);
  });

  test("the widget changes the mac; content without one keeps the old mac", () => {
    const base = e2e.validateContent("k", { title: "Note" });
    assert.ok(!("widget" in base), "non-status content has no new fields, so existing macs hold");
    const a = e2e.canonicalContent(e2e.validateContent("k", { kind: "status", title: "S", widget: TREE }));
    const b = e2e.canonicalContent(e2e.validateContent("k", { kind: "status", title: "S", widget: { ...TREE, spacing: 4 } }));
    assert.notEqual(a, b);
  });
});
