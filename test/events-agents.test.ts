import assert from "node:assert/strict";
import crypto from "node:crypto";
import { afterEach, beforeEach, describe, test } from "node:test";
import * as e2e from "../packages/client/e2e.mjs";
import { harness, type Agent, type Harness, type Phone } from "./helpers.ts";

let h: Harness;
let hos: Agent;
let ops: Agent;
let other: Agent;
let device: Phone;
beforeEach(async () => {
  h = await harness();
  ({ agent: hos, device } = await h.setup({ agent: "hos", readAll: true }));
  ops = await h.addAgent("ops");
  other = await h.addAgent("other");
  for (const a of [hos, ops, other]) await h.post(a, "k", { title: `From ${a.name}` });
});
afterEach(async () => h.close());

/** The human writes under the agent's item. */
async function say(agent: Agent, text = "hello") {
  const { raw } = await h.phoneItem(device, agent.name, "k");
  const messageId = crypto.randomUUID();
  const envelope = e2e.encryptMessage(h.keys, agent.name, raw.key_id, "human", messageId, text);
  assert.equal((await h.req("POST", `/v1/inbox/${raw.id}/messages`, device.token, { message_id: messageId, envelope })).status, 200);
}
const get = (path: string, agent: Agent) => h.req("GET", path, agent.token);

describe("events of several agents", () => {
  test("the named agents' events, labelled, in id order; nobody else's", async () => {
    for (const a of [ops, other, hos, ops]) await say(a);
    const r = await get("/v1/events?agents=hos,ops,ops", hos);
    assert.equal(r.status, 200);
    assert.deepEqual(r.body.agents, ["hos", "ops"]);
    assert.deepEqual(r.body.events.map((e: any) => e.agent), ["ops", "hos", "ops"]);
    const ids = r.body.events.map((e: any) => e.id);
    assert.deepEqual(ids, [...ids].sort((a, b) => a - b));
    const rest = await get(`/v1/events?agents=hos,ops&after=${ids[1]}`, hos);
    assert.deepEqual(rest.body.events.map((e: any) => e.id), [ids[2]]);
  });

  test("without agents nothing changes: own events, no label", async () => {
    await say(ops);
    await say(hos);
    const { events, ...more } = (await get("/v1/events", hos)).body;
    assert.equal(events.length, 1);
    assert.ok(!("agent" in events[0]));
    assert.deepEqual(Object.keys(more), ["acked_through"]);
  });

  test("other agents need read_all (403); your own name doesn't; unknown is 404, empty 400", async () => {
    await say(ops);
    for (const path of ["/v1/events?agents=", "/v1/events/wait?timeout=0&agents="]) {
      for (const names of ["hos", "ops,hos", "nobody"]) assert.equal((await get(path + names, ops)).status, 403, path + names);
      const own = await get(`${path}ops`, ops);
      assert.equal(own.status, 200);
      assert.equal(own.body.events[0].agent, "ops");
      assert.equal((await get(`${path}ops,nobody`, hos)).status, 404);
      assert.equal((await get(`${path},`, hos)).status, 400);
      assert.equal((await get(path, hos)).status, 400);
    }
  });

  test("reading never acks, moves the other's cursor or marks messages seen; ack stays own-agent", async () => {
    await say(ops);
    const id = (await get("/v1/events/wait?timeout=0&agents=ops", hos)).body.events[0].id;
    const acked = () => h.herald.db.prepare(`SELECT acked_through FROM agents WHERE name = 'ops'`).pluck().get();
    const seen = async () => (await h.phoneItem(device, "ops", "k")).raw.messages[0].seen;
    assert.equal(acked(), 0);
    assert.equal(await seen(), false);
    assert.equal((await get("/v1/events", ops)).body.events[0].id, id, "the owner still gets it");
    await h.req("POST", "/v1/events/ack", hos.token, { through: id }); // not hos's event: refused
    await say(hos);
    const own = (await get("/v1/events", hos)).body.events[0].id;
    assert.equal((await h.req("POST", "/v1/events/ack", hos.token, { through: own })).status, 200);
    assert.equal(acked(), 0);
    assert.equal(await seen(), false);
  });

  test("without after, each agent starts after its own ack", async () => {
    await say(ops);
    await say(other);
    const id = (await get("/v1/events", ops)).body.events[0].id;
    await h.req("POST", "/v1/events/ack", ops.token, { through: id });
    const r = await get("/v1/events?agents=ops,other", hos);
    assert.deepEqual(r.body.events.map((e: any) => e.agent), ["other"]);
    assert.equal((await get("/v1/events?agents=ops,other&after=0", hos)).body.events.length, 2);
  });

  test("wait wakes on a named agent's event", async () => {
    const started = Date.now();
    const wait = get("/v1/events/wait?timeout=30&agents=hos,ops", hos);
    await new Promise((r) => setTimeout(r, 200));
    await say(ops);
    const r = await wait;
    assert.deepEqual(r.body.events.map((e: any) => e.agent), ["ops"]);
    assert.ok(Date.now() - started < 5_000, "woken, not timed out");
  });

  test("revoking the caller ends its wait, even one that doesn't name it", async () => {
    const started = Date.now();
    const wait = get("/v1/events/wait?timeout=30&agents=ops", hos);
    await new Promise((r) => setTimeout(r, 200));
    await h.req("POST", "/v1/admin/agents/hos/revoke", h.admin);
    assert.equal((await wait).status, 401);
    assert.ok(Date.now() - started < 5_000, "woken, not timed out");
  });
});
