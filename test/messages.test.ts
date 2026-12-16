import assert from "node:assert/strict";
import crypto from "node:crypto";
import { afterEach, beforeEach, describe, test } from "node:test";
import * as e2e from "../packages/client/e2e.mjs";
import { harness, type Agent, type Harness, type Phone } from "./helpers.ts";

let h: Harness;
beforeEach(async () => (h = await harness()));
afterEach(async () => h.close());

const mid = () => crypto.randomBytes(12).toString("base64url");

/** What `herald reply` does. */
async function agentSays(agent: Agent, key: string, text: string, messageId = mid()) {
  const kid = h.keyId(agent.name, key);
  const envelope = e2e.encryptMessage(h.keys, agent.name, kid, "agent", messageId, text);
  return h.req("POST", `/v1/items/${kid}/messages`, agent.token, { message_id: messageId, envelope });
}

describe("reply sounds", () => {
  test("a reply under a high item plays the urgent sound; under a normal item, the normal one", async () => {
    const { agent, device } = await h.setup();
    await h.req("PATCH", "/v1/settings", device.token, { sound: "none", urgent_sound: "alert" });
    await h.post(agent, "hi", { title: "urgent", priority: "high" });
    await h.post(agent, "lo", { title: "normal", priority: "normal" });
    await h.herald.flush();
    const before = h.push.sent.length;
    assert.equal((await agentSays(agent, "hi", "update")).status, 200);
    await h.herald.flush();
    assert.equal((await agentSays(agent, "lo", "update")).status, 200);
    await h.herald.flush();
    const replies = h.push.sent.slice(before).map((p) => p.payload.aps as any);
    assert.equal(replies.length, 2);
    assert.equal(replies[0].sound, "alert.caf");
    assert.equal(replies[1].sound, undefined);
  });
});

/** What the app does when Marek writes under an item. */
async function phoneSays(phone: Phone, agent: string, key: string, text: string, messageId = mid()) {
  const { raw } = await h.phoneItem(phone, agent, key);
  const envelope = e2e.encryptMessage(h.keys, agent, h.keyId(agent, key), "human", messageId, text);
  return h.req("POST", `/v1/inbox/${raw.id}/messages`, phone.token, { message_id: messageId, envelope });
}

function readThread(agent: string, key: string, messages: any[]) {
  const kid = h.keyId(agent, key);
  return messages.map((m) => ({
    from: m.sender,
    text: e2e.open(h.keys, e2e.aad.message(agent, kid, m.sender, m.message_id), m.envelope).text,
    ...(m.sender === "human" ? { seen: m.seen } : {}),
  }));
}

describe("conversations", () => {
  test("both ways under one item; the agent gets the human's as an event; seen once acked", async () => {
    const { agent, device } = await h.setup({ agent: "hos" });
    await h.post(agent, "ralf", { title: "Reply to Ralf ready", kind: "question", options: [{ id: "send", label: "Send" }, { id: "skip", label: "Skip" }] });

    assert.equal((await phoneSays(device, "hos", "ralf", "Make it shorter")).status, 200);
    const events = await h.req("GET", "/v1/events", agent.token);
    const ev = events.body.events.find((e: any) => e.type === "message");
    assert.ok(ev, "a message event for the agent");
    const kid = h.keyId("hos", "ralf");
    assert.equal(e2e.open(h.keys, e2e.aad.message("hos", kid, "human", ev.message.message_id), ev.message.envelope).text, "Make it shorter");

    let item = (await h.phoneItem(device, "hos", "ralf")).raw;
    assert.deepEqual(readThread("hos", "ralf", item.messages), [{ from: "human", text: "Make it shorter", seen: false }]);

    await h.req("POST", "/v1/events/ack", agent.token, { through: ev.id });
    assert.equal((await agentSays(agent, "ralf", "Shortened it; options unchanged.")).status, 200);
    item = (await h.phoneItem(device, "hos", "ralf")).raw;
    assert.deepEqual(readThread("hos", "ralf", item.messages), [
      { from: "human", text: "Make it shorter", seen: true },
      { from: "agent", text: "Shortened it; options unchanged." },
    ]);
    assert.equal(item.state, "open", "talking does not close or answer the item");
  });

  test("retries are idempotent; a message_id can't be reused by the other side", async () => {
    const { agent, device } = await h.setup({ agent: "hos" });
    await h.post(agent, "k", { title: "x" });
    const id = mid();
    assert.equal((await phoneSays(device, "hos", "k", "hello", id)).status, 200);
    assert.equal((await phoneSays(device, "hos", "k", "hello", id)).status, 200);
    const item = (await h.phoneItem(device, "hos", "k")).raw;
    assert.equal(item.messages.length, 1);
    assert.equal((await h.req("GET", "/v1/events", agent.token)).body.events.filter((e: any) => e.type === "message").length, 1);
    assert.equal((await agentSays(agent, "k", "hi", id)).status, 409);
  });

  test("the AAD binds sender and message id: a swapped envelope doesn't open", async () => {
    const kid = h.keyId("hos", "k");
    const env = e2e.encryptMessage(h.keys, "hos", kid, "agent", "aaaaaaaa", "from the agent");
    assert.throws(() => e2e.open(h.keys, e2e.aad.message("hos", kid, "human", "aaaaaaaa"), env));
    assert.throws(() => e2e.open(h.keys, e2e.aad.message("hos", kid, "agent", "bbbbbbbb"), env));
    assert.throws(() => e2e.encryptMessage(h.keys, "hos", kid, "agent", "aaaaaaaa", "   "), /needs text/);
  });

  test("an agent's reply pushes (not batched, even on a low item), also after the item closed", async () => {
    const { agent, device } = await h.setup({ agent: "hos" });
    await h.post(agent, "fyi", { title: "FYI", priority: "low" });
    await h.herald.flush();
    assert.equal(h.push.sent.length, 0, "a low item itself is list-only");
    await phoneSays(device, "hos", "fyi", "why?");
    await agentSays(agent, "fyi", "Because the backup moved.");
    await h.herald.flush();
    assert.equal(h.push.sent.length, 1);
    const p = h.push.sent[0].payload;
    assert.equal(p.aps.category, "herald.message");
    assert.equal(p.aps["interruption-level"], "time-sensitive");
    assert.equal(p.herald.message, true);
    assert.equal(p.aps["mutable-content"], 1);

    // Closed by the agent with a closing note: the note still arrives.
    await h.post(agent, "pr", { title: "Merge #16", kind: "todo" });
    await h.herald.flush();
    const kid = h.keyId("hos", "pr");
    await h.req("POST", `/v1/items/${kid}/resolve`, agent.token, { state: "done" });
    await agentSays(agent, "pr", "Merged, deployed ✓");
    await h.herald.flush();
    const last = h.push.sent.at(-1)!.payload;
    assert.equal(last.herald.item_id, (await h.phoneItem(device, "hos", "pr")).raw.id);
    assert.equal(last.aps.category, "herald.message");
  });

  test("each reply push names its own message (message_row_id), even two in quick succession", async () => {
    const { agent, device } = await h.setup({ agent: "hos" });
    await h.post(agent, "q", { title: "Which one?", kind: "todo" });
    await h.herald.flush();
    const before = h.push.sent.length;
    await agentSays(agent, "q", "First thought");
    await agentSays(agent, "q", "Second thought");
    await h.herald.flush();
    const replies = h.push.sent.slice(before).map((s) => s.payload.herald);
    const rows = h.herald.db
      .prepare(`SELECT m.id FROM messages m JOIN items i ON i.id = m.item_id WHERE i.key_id = ? AND m.sender = 'agent' ORDER BY m.id`)
      .all(h.keyId("hos", "q").replace(/^.*\//, "")) as { id: number }[];
    assert.equal(rows.length, 2);
    assert.deepEqual(replies.map((r) => r.message_row_id), rows.map((r) => r.id));
    assert.ok(replies.every((r) => r.message === true && r.message_id === undefined), "message_id stays the sender's own id");
  });

  test("deleting the item wipes the conversation; messages can't be added to deleted content", async () => {
    const { agent, device } = await h.setup({ agent: "hos" });
    await h.post(agent, "k", { title: "x" });
    await phoneSays(device, "hos", "k", "secret thoughts");
    await h.req("DELETE", `/v1/items/${h.keyId("hos", "k")}`, agent.token);
    const n = (h.herald.db.prepare(`SELECT COUNT(*) AS n FROM messages`).get() as { n: number }).n;
    assert.equal(n, 0);
    const ev = (await h.req("GET", "/v1/events", agent.token)).body.events.find((e: any) => e.type === "message");
    assert.equal(ev.message.envelope, null);
    assert.equal((await agentSays(agent, "k", "too late")).status, 409);
  });

  test("malformed messages are refused", async () => {
    const { agent } = await h.setup({ agent: "hos" });
    await h.post(agent, "k", { title: "x" });
    const kid = h.keyId("hos", "k");
    assert.equal((await h.req("POST", `/v1/items/${kid}/messages`, agent.token, { message_id: "short", envelope: "x" })).status, 400);
    assert.equal((await h.req("POST", `/v1/items/${kid}/messages`, agent.token, { message_id: mid() })).status, 400);
    assert.equal((await h.req("POST", `/v1/items/${h.keyId("hos", "nope")}/messages`, agent.token, {
      message_id: mid(),
      envelope: e2e.encryptMessage(h.keys, "hos", kid, "agent", "aaaaaaaa", "x"),
    })).status, 404);
  });
});
