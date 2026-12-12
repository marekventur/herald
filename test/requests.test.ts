import assert from "node:assert/strict";
import { afterEach, beforeEach, describe, test } from "node:test";
import { harness, type Harness } from "./helpers.ts";

let h: Harness;
beforeEach(async () => (h = await harness()));
afterEach(async () => h.close());

async function raw(method: string, path: string, token: string | undefined, body: string) {
  const r = await fetch(h.base + path, {
    method,
    headers: { ...(token ? { authorization: `Bearer ${token}` } : {}), "content-type": "application/json" },
    body,
  });
  return { status: r.status, body: await r.json() };
}

describe("request handling (security review L1, L2, I2)", () => {
  test("without a valid token, a large body gets 401, not 413: it is never read", async () => {
    const big = JSON.stringify({ pad: "x".repeat(1_000_000) });
    assert.equal((await raw("POST", "/v1/events/ack", "ha_nope", big)).status, 401);
    assert.equal((await raw("POST", "/v1/admin/agents", undefined, big)).status, 401);
    assert.equal((await raw("PATCH", "/v1/devices/me", "hd_nope", big)).status, 401);
  });

  test("with a token, bodies have per-route limits: 64 KB by default, 32 KB for messages", async () => {
    const { agent } = await h.setup({ agent: "hos" });
    const over64 = JSON.stringify({ through: 0, pad: "x".repeat(70_000) });
    assert.equal((await raw("POST", "/v1/events/ack", agent.token, over64)).status, 413);
    const under64 = JSON.stringify({ through: 0, pad: "x".repeat(50_000) });
    assert.equal((await raw("POST", "/v1/events/ack", agent.token, under64)).status, 200);
    await h.post(agent, "k", { title: "x" });
    const over32 = JSON.stringify({ envelope: "x".repeat(40_000), message_id: "m" });
    const m = await raw("POST", `/v1/items/${h.keyId("hos", "k")}/messages`, agent.token, over32);
    assert.equal(m.status, 413);
  });

  test("an item PUT still takes a large body (images)", async () => {
    const { agent } = await h.setup({ agent: "hos" });
    const body = JSON.stringify({ envelope: "hv1.x." + "A".repeat(200_000) });
    const r = await raw("PUT", `/v1/items/${h.keyId("hos", "k")}`, agent.token, body);
    assert.notEqual(r.status, 413, "past the 64 KB default; refused, if at all, by validation");
  });

  test("a fifth concurrent wait on one token gets 429", async () => {
    const { agent } = await h.setup({ agent: "hos" });
    const ctrls = Array.from({ length: 4 }, () => new AbortController());
    const waits = ctrls.map((c) =>
      fetch(`${h.base}/v1/events/wait?timeout=30`, { headers: { authorization: `Bearer ${agent.token}` }, signal: c.signal }).catch(() => null)
    );
    await new Promise((r) => setTimeout(r, 200));
    const fifth = await h.req("GET", "/v1/events/wait?timeout=1", agent.token);
    assert.equal(fifth.status, 429);
    assert.equal(fifth.body.error.code, "too_many_waits");
    for (const c of ctrls) c.abort();
    await Promise.all(waits);
    await new Promise((r) => setTimeout(r, 100));
    assert.equal((await h.req("GET", "/v1/events/wait?timeout=0", agent.token)).status, 200, "slots come back");
  });

  test("revoking an agent wakes its wait, which answers 401", async () => {
    const { agent } = await h.setup({ agent: "hos" });
    const started = Date.now();
    const wait = h.req("GET", "/v1/events/wait?timeout=30", agent.token);
    await new Promise((r) => setTimeout(r, 200));
    assert.equal((await h.req("POST", "/v1/admin/agents/hos/revoke", h.admin)).status, 200);
    const r = await wait;
    assert.equal(r.status, 401);
    assert.ok(Date.now() - started < 5_000, "woken, not timed out");
  });

  test("a malformed percent-escape is a 400, not a 500", async () => {
    const { agent } = await h.setup({ agent: "hos" });
    const r = await h.req("GET", "/v1/items/%E0%A4%A", agent.token);
    assert.equal(r.status, 400);
  });

  test("the inbox is gzipped for clients that take it, and leaves previews out", async () => {
    const { agent, device } = await h.setup({ agent: "hos" });
    const get = (encoding: string) =>
      fetch(`${h.base}/v1/inbox`, { headers: { authorization: `Bearer ${device.token}`, "accept-encoding": encoding } });
    assert.equal((await get("gzip")).headers.get("content-encoding"), null, "not worth it for an empty one");
    for (const k of ["a", "b", "c"]) await h.post(agent, k, { title: `Item ${k}`, body: "Some text. ".repeat(20) });
    const zipped = await get("gzip, deflate, br");
    const plain = await get("identity");
    assert.equal(zipped.headers.get("content-encoding"), "gzip");
    assert.equal(plain.headers.get("content-encoding"), null);
    for (const r of [zipped, plain]) {
      assert.match(r.headers.get("content-type")!, /^application\/json/);
      assert.match(r.headers.get("vary")!, /accept-encoding/i);
    }
    const items = ((await zipped.json()) as any).items;
    assert.deepEqual(items, ((await plain.json()) as any).items);
    assert.equal(items.length, 3);
    assert.ok(items.every((i: any) => i.envelope && !("preview" in i)));
    assert.ok((await h.req("GET", `/v1/inbox/${items[0].id}`, device.token)).body.item.preview, "the single item has it");
    assert.equal((await fetch(`${h.base}/v1/inbox?since=nope`, { headers: { authorization: `Bearer ${device.token}` } })).status, 400);
  });
});
