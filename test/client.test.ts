// The client library (packages/client) used directly, as an app would: no CLI, no config files.
import assert from "node:assert/strict";
import { afterEach, beforeEach, describe, test } from "node:test";
import { Herald, HeraldError } from "../packages/client/index.mjs";
import * as e2e from "../packages/client/e2e.mjs";
import { harness, type Harness } from "./helpers.ts";

let h: Harness;
beforeEach(async () => (h = await harness()));
afterEach(async () => h.close());

const yesNo = [{ id: "yes", label: "Yes" }, { id: "no", label: "No" }];

/** A fetch that records each request, then hands it to the real one (or to `fake`). */
function spyFetch(fake?: (url: string, init: RequestInit) => Response | undefined) {
  const calls: string[] = [];
  const f = (async (url: string, init: RequestInit) => {
    calls.push(`${init.method} ${new URL(url).pathname}`);
    return fake?.(url, init) ?? fetch(url, init);
  }) as typeof fetch;
  return { calls, fetch: f };
}

async function rejects(p: Promise<unknown>, code: string) {
  await assert.rejects(p, (err: unknown) => {
    assert.ok(err instanceof HeraldError, `expected HeraldError, got ${err}`);
    assert.equal(err.code, code, err.message);
    return true;
  });
}

describe("client library", () => {
  test("post, the phone answers, wait returns it decrypted and checked; ack clears it", async () => {
    const { agent, device } = await h.setup({ agent: "qyg" });
    const herald = new Herald({ url: h.base + "/", token: agent.token, key: h.keys });
    const r = await herald.post({ key: "refund-17", title: "Refund order 17?", options: yesNo, priority: "high" });
    assert.equal(r.result, "created");
    assert.equal((await herald.post({ key: "refund-17", title: "Refund order 17?", options: yesNo, priority: "high" })).result, "unchanged");

    await h.phoneAnswer(device, "qyg", "refund-17", { option_id: "yes", option_label: "Yes" });
    const events = await herald.wait({ timeout: 5 });
    assert.equal(events.length, 1);
    assert.equal(events[0].type, "answered");
    assert.equal(events[0].key, "refund-17");
    assert.equal(events[0].option_id, "yes");
    assert.equal(events[0].stale, false);
    assert.equal(events[0].device_id, device.id);

    // Delivered until acked.
    assert.equal((await herald.events()).length, 1);
    assert.deepEqual(await herald.ack(events[0].id), { acked_through: events[0].id });
    assert.deepEqual(await herald.wait({ timeout: 0 }), []);

    const item = await herald.get("refund-17");
    assert.equal(item.title, "Refund order 17?");
    assert.equal(item.answer?.option_id, "yes");
    assert.equal(item.answer?.stale, false);
  });

  test("a reply retried with the same messageId is posted once; a Uint8Array key works", async () => {
    const { agent } = await h.setup({ agent: "qyg" });
    const herald = new Herald({ url: h.base, token: agent.token, key: h.keys });
    await herald.post({ key: "q", title: "Go?" });
    await herald.reply("q", "On it", { messageId: "retry-0001" });
    const again = await herald.reply("q", "On it", { messageId: "retry-0001", close: "done" });
    assert.equal(again.item.state, "done");
    assert.equal((await herald.get("q")).messages?.length, 1);
    await rejects(herald.reply("q", "x", { messageId: "no" }), "usage");

    const raw = new Uint8Array(32).fill(9);
    const k = new Herald({ url: h.base, token: agent.token, key: raw });
    await k.post({ key: "u", title: "Bytes" });
    assert.equal((await k.get("u")).title, "Bytes");
  });

  test("the key can be given as text or bytes; a reopen makes the old answer stale", async () => {
    const { agent, device } = await h.setup({ agent: "qyg" });
    const raw = Buffer.alloc(32, 7);
    const keys = e2e.deriveKeys(raw);
    h.keys.enc = keys.enc; // the harness phone uses h.keys: give it this key
    h.keys.mac = keys.mac;
    h.keys.kid = keys.kid;
    const herald = new Herald({ url: h.base, token: agent.token, key: e2e.encodeKey(raw) });
    await herald.post({ key: "q", title: "Go?", options: yesNo });
    await h.phoneAnswer(device, "qyg", "q", { option_id: "yes", option_label: "Yes" });
    const bytes = new Herald({ url: h.base, token: agent.token, key: raw });
    assert.equal((await bytes.get("q")).answer?.stale, false);
    assert.equal((await herald.post({ key: "q", title: "Go?", options: yesNo }, { reopen: true })).result, "reopened");
    const answered = (await herald.events()).filter((e) => e.type === "answered");
    assert.equal(answered.length, 1);
    assert.equal(answered[0].stale, true, "an answer to an earlier version is not approval");
  });

  test("list, reply with close, resolve and delete", async () => {
    const { agent } = await h.setup({ agent: "qyg" });
    const herald = new Herald({ url: h.base, token: agent.token, key: h.keys });
    await herald.post({ key: "a", title: "First" });
    await herald.post({ key: "b", title: "Second", kind: "todo" });
    assert.deepEqual((await herald.list({ state: "open" })).map((i) => i.key).sort(), ["a", "b"]);
    const replied = await herald.reply("a", "Handled", { close: "done" });
    assert.equal(replied.item.state, "done");
    assert.equal((await herald.get("a")).messages?.[0]?.text, "Handled");
    assert.equal((await herald.resolve("b", "dismissed")).state, "dismissed");
    assert.equal((await herald.delete("b")).content_deleted, true);
    const gone = await herald.get("b");
    assert.equal(gone.key, "b", "the caller's key, though the content is gone");
    assert.equal(gone.content_deleted, true);
  });

  test("private: true makes items private unless one says otherwise", async () => {
    const { agent } = await h.setup({ agent: "payroll" });
    const herald = new Herald({ url: h.base, token: agent.token, key: h.keys, private: true });
    await herald.post({ key: "a", title: "Salary run" });
    await herald.post({ key: "b", title: "Public note", private: false });
    assert.equal((await herald.get("a")).private, true);
    assert.equal((await herald.get("b")).private, false);
    const plain = new Herald({ url: h.base, token: agent.token, key: h.keys });
    await plain.post({ key: "c", title: "Default" });
    assert.equal((await plain.get("c")).private, false);
  });

  test("invalid content is refused before anything is sent", async () => {
    const { agent } = await h.setup({ agent: "qyg" });
    const spy = spyFetch();
    const herald = new Herald({ url: h.base, token: agent.token, key: h.keys, fetch: spy.fetch });
    await rejects(herald.post({ key: "q", title: "" }), "usage");
    await rejects(herald.post({ key: "bad key!", title: "x" }), "usage");
    await rejects(herald.post({ key: "q", title: "x", priority: "urgent" as any }), "usage");
    await rejects(herald.reply("q", "x", { close: "maybe" as any }), "usage");
    assert.deepEqual(spy.calls, []);
  });

  test("a known identity saves the whoami request", async () => {
    const { agent } = await h.setup({ agent: "qyg" });
    const spy = spyFetch();
    const herald = new Herald({ url: h.base, token: agent.token, key: h.keys, identity: { agent: "qyg", read_all: false }, fetch: spy.fetch });
    await herald.post({ key: "q", title: "x" });
    assert.deepEqual(spy.calls, [`PUT /v1/items/${h.keyId("qyg", "q")}`]);
  });

  test("without a key: ack and identity work, anything with content is a key error", async () => {
    const { agent } = await h.setup({ agent: "qyg" });
    const herald = new Herald({ url: h.base, token: agent.token });
    assert.deepEqual(await herald.identity(), { agent: "qyg", read_all: false });
    assert.deepEqual(await herald.ack(0), { acked_through: 0 });
    await rejects(herald.list(), "key");
    await rejects(herald.post({ key: "q", title: "x" }), "key");
    assert.throws(() => new Herald({ url: h.base, token: agent.token, key: "not a key" }), (e: any) => e.code === "key");
    assert.throws(() => new Herald({ url: "", token: agent.token }), (e: any) => e.code === "usage");
  });

  test("errors are typed: auth, not_found, network", async () => {
    const { agent } = await h.setup({ agent: "qyg" });
    await rejects(new Herald({ url: h.base, token: "ha_wrong", key: h.keys }).list(), "auth");
    await rejects(new Herald({ url: h.base, token: agent.token, key: h.keys }).get("nothing-here"), "not_found");
    await rejects(new Herald({ url: "http://127.0.0.1:1", token: agent.token, key: h.keys }).list(), "network");
    const html = spyFetch(() => new Response("<html>bad gateway</html>", { status: 200 }));
    await rejects(new Herald({ url: h.base, token: agent.token, key: h.keys, fetch: html.fetch }).list(), "network");
    const quota = spyFetch(() => Response.json({ error: { code: "quota", message: "item quota" } }, { status: 429 }));
    await rejects(new Herald({ url: h.base, token: agent.token, key: h.keys, fetch: quota.fetch }).list(), "refused");
  });

  test("a rate-limited write is retried once, after telling the caller", async () => {
    const { agent } = await h.setup({ agent: "qyg" });
    let limited = 0;
    const spy = spyFetch((_url, init) => {
      if (init.method === "PUT" && limited++ === 0) {
        return Response.json({ error: { code: "rate_limited", message: "slow down", retry_after: 0.01 } }, { status: 429 });
      }
      return undefined;
    });
    const waits: number[] = [];
    const herald = new Herald({ url: h.base, token: agent.token, key: h.keys, fetch: spy.fetch, onRateLimit: (s) => waits.push(s) });
    assert.equal((await herald.post({ key: "q", title: "x" })).result, "created");
    assert.deepEqual(waits, [0.01]);
    assert.equal(spy.calls.filter((c) => c.startsWith("PUT")).length, 2);
  });

  test("wait rides out a dropped connection, then gives up at the deadline", async () => {
    const { agent, device } = await h.setup({ agent: "qyg" });
    const herald = new Herald({ url: h.base, token: agent.token, key: h.keys });
    await herald.post({ key: "q", title: "Go?", options: yesNo });
    await h.phoneAnswer(device, "qyg", "q", { option_id: "no", option_label: "No" });

    let dropped = 0;
    const flaky = spyFetch((url) => {
      if (new URL(url).pathname === "/v1/events/wait" && dropped++ === 0) throw new TypeError("fetch failed");
      return undefined;
    });
    const retries: number[] = [];
    const events = await new Herald({ url: h.base, token: agent.token, key: h.keys, fetch: flaky.fetch }).wait({
      timeout: 10,
      onRetry: (_err, ms) => retries.push(ms),
    });
    assert.deepEqual(retries, [1000]);
    assert.equal(events[0].option_id, "no");

    const down = new Herald({ url: "http://127.0.0.1:1", token: agent.token, key: h.keys, identity: { agent: "qyg", read_all: false } });
    await rejects(down.wait({ timeout: 0.5 }), "network");
  });
});
