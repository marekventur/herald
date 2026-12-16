import assert from "node:assert/strict";
import { afterEach, beforeEach, describe, test } from "node:test";
import * as e2e from "../packages/client/e2e.mjs";
import { harness, type Harness } from "./helpers.ts";

let h: Harness;
beforeEach(async () => (h = await harness()));
afterEach(async () => h.close());

const yesNo = [{ id: "yes", label: "Yes" }, { id: "no", label: "No" }];

describe("answers and the event stream", () => {
  test("C2: an answer reaches the agent encrypted, is delivered until acked, and wait returns [] on timeout", async () => {
    const { agent, device } = await h.setup({ agent: "hos" });
    assert.deepEqual((await h.req("GET", "/v1/events/wait?timeout=0", agent.token)).body.events, []);
    await h.post(agent, "q1", { title: "Go?", options: yesNo });
    await h.phoneAnswer(device, "hos", "q1", { option_id: "yes", option_label: "Yes" });

    const events = await h.agentEvents(agent);
    assert.equal(events.length, 1);
    assert.equal(events[0].type, "answered");
    assert.equal(events[0].answer.option_id, "yes");
    assert.equal(events[0].answer.device_id, device.id);
    assert.equal(events[0].answer.shown_mac, events[0].current_mac, "answered the current version");
    // Not acked by delivery.
    assert.equal((await h.agentEvents(agent)).length, 1);
    await h.req("POST", "/v1/events/ack", agent.token, { through: events[0].id });
    assert.equal((await h.agentEvents(agent)).length, 0);
  });

  test("the server never sees the answer", async () => {
    const { agent, device } = await h.setup({ agent: "hos" });
    await h.post(agent, "q", { title: "Go?", allow_text: true });
    await h.phoneAnswer(device, "hos", "q", { text: "only on Tuesdays" });
    assert.ok(!JSON.stringify(h.herald.db.prepare("SELECT * FROM events").all()).includes("Tuesdays"));
  });

  test("long-poll wakes up on an answer", async () => {
    const { agent, device } = await h.setup({ agent: "hos" });
    await h.post(agent, "q", { title: "Go?", options: yesNo });
    setTimeout(() => void h.phoneAnswer(device, "hos", "q", { option_id: "no", option_label: "No" }), 100);
    const started = Date.now();
    const r = await h.req("GET", "/v1/events/wait?timeout=10", agent.token);
    assert.equal(r.body.events.length, 1);
    assert.ok(Date.now() - started < 5000);
  });

  test("stale: 'Deploy build 41?' re-posted as build 42, a tap on 41 is stale by both checks", async () => {
    const { agent, device } = await h.setup({ agent: "hos" });
    await h.post(agent, "deploy", { title: "Deploy build 41 to prod?", options: yesNo });
    const shown41 = await h.phoneItem(device, "hos", "deploy"); // what the push showed
    await h.post(agent, "deploy", { title: "Deploy build 42 to prod?", options: yesNo });
    await h.phoneAnswer(device, "hos", "deploy", { option_id: "yes", option_label: "Yes" }, { shown: shown41 });
    const [ev] = await h.agentEvents(agent);
    assert.equal(ev.server_stale, true, "server: shown revision 1 < current 2");
    assert.notEqual(ev.answer.shown_mac, ev.current_mac, "client: the sealed version id is the old one");
  });

  test("an answer that can't say which revision it saw counts as revision 1", async () => {
    const { agent, device } = await h.setup({ agent: "hos" });
    await h.post(agent, "d", { title: "One", options: yesNo });
    await h.post(agent, "d", { title: "Two", options: yesNo });
    const item = await h.phoneItem(device, "hos", "d");
    const envelope = e2e.encryptAnswer(h.keys, "hos", h.keyId("hos", "d"), { option_id: "yes", shown_mac: item.content.mac });
    const r = await h.req("POST", `/v1/inbox/${item.raw.id}/answer`, device.token, { envelope, answer_id: "abcdefgh" });
    assert.equal(r.status, 200);
    assert.equal((await h.agentEvents(agent))[0].server_stale, true);
  });

  test("answers are idempotent by answer_id; a different second answer is a 409", async () => {
    const { agent, device } = await h.setup({ agent: "hos" });
    await h.post(agent, "q", { title: "Go?", options: yesNo });
    const shown = await h.phoneItem(device, "hos", "q");
    const a = await h.phoneAnswer(device, "hos", "q", { option_id: "yes" }, { shown, answerId: "answer-1" });
    const b = await h.phoneAnswer(device, "hos", "q", { option_id: "yes" }, { shown, answerId: "answer-1" });
    assert.equal(a.status, 200);
    assert.equal(b.status, 200);
    assert.equal((await h.agentEvents(agent)).length, 1);
    const c = await h.phoneAnswer(device, "hos", "q", { option_id: "no" }, { shown, answerId: "answer-2" });
    assert.equal(c.status, 409);
  });

  test("done / dismiss / snooze from the phone reach the agent", async () => {
    const { agent, device } = await h.setup({ agent: "hos" });
    await h.post(agent, "t", { title: "Todo", kind: "todo" });
    await h.post(agent, "s", { title: "Later", kind: "todo" });
    const t = await h.phoneItem(device, "hos", "t");
    const s = await h.phoneItem(device, "hos", "s");
    await h.req("POST", `/v1/inbox/${t.raw.id}/done`, device.token);
    await h.req("POST", `/v1/inbox/${s.raw.id}/snooze`, device.token, { for: "2h" });
    const evs = await h.agentEvents(agent);
    assert.deepEqual(evs.map((e) => [e.key_id, e.type]), [[h.keyId("hos", "t"), "done"], [h.keyId("hos", "s"), "snoozed"]]);
    assert.ok(evs[1].until);
  });

  test("ack moves only the caller's own cursor", async () => {
    const a = (await h.setup({ agent: "a", readAll: true })).agent;
    const { agent: b, device } = await h.setup({ agent: "b" });
    await h.post(b, "q", { title: "Go?", options: yesNo });
    await h.phoneAnswer(device, "b", "q", { option_id: "yes" });
    const [ev] = await h.agentEvents(b);
    assert.equal((await h.req("POST", "/v1/events/ack", a.token, { through: ev.id })).status, 400, "not a's event");
    assert.equal((await h.agentEvents(b)).length, 1);
  });
});
