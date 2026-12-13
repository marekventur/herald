import assert from "node:assert/strict";
import { afterEach, beforeEach, describe, test } from "node:test";
import { harness, type Harness } from "./helpers.ts";

let h: Harness;
beforeEach(async () => (h = await harness()));
afterEach(async () => h.close());

describe("items", () => {
  test("upsert: created, unchanged, updated (new revision)", async () => {
    const { agent } = await h.setup({ agent: "hos" });
    const a = await h.post(agent, "k", { title: "One" });
    assert.equal(a.status, 201);
    assert.equal(a.body.result, "created");
    assert.equal(a.body.item.revision, 1);
    const b = await h.post(agent, "k", { title: "One" });
    assert.equal(b.body.result, "unchanged");
    assert.equal(b.body.item.revision, 1);
    const c = await h.post(agent, "k", { title: "Two" });
    assert.equal(c.body.result, "updated");
    assert.equal(c.body.item.revision, 2);
  });

  test("the server stores no plaintext: not the title, body, options or key", async () => {
    const { agent } = await h.setup({ agent: "health" });
    await h.post(agent, "bloods-2026-12", {
      title: "Blood test results are in",
      body: "Cholesterol slightly high",
      options: [{ id: "gp", label: "Book GP" }, { id: "later", label: "Later" }],
    });
    const dump = JSON.stringify(h.herald.db.prepare("SELECT * FROM items").all()) + JSON.stringify(h.herald.db.prepare("SELECT * FROM events").all());
    for (const secret of ["Blood", "Cholesterol", "Book GP", "bloods-2026-12"]) assert.ok(!dump.includes(secret), secret);
  });

  test("C1: a closed item stays closed on re-post, even with new text; reopen reopens", async () => {
    const { agent } = await h.setup({ agent: "hos" });
    await h.post(agent, "k", { title: "One", kind: "todo" });
    await h.req("POST", `/v1/items/${h.keyId("hos", "k")}/resolve`, agent.token, { state: "done" });
    const again = await h.post(agent, "k", { title: "One, reworded", kind: "todo" });
    assert.equal(again.body.result, "closed");
    assert.equal(again.body.item.state, "done");
    assert.equal(again.body.item.closed_by, "agent");
    const re = await h.post(agent, "k", { title: "One, reworded", kind: "todo" }, { reopen: true });
    assert.equal(re.body.result, "reopened");
    assert.equal(re.body.item.state, "open");
  });

  test("reopening always makes a new revision, also with the same content or after a delete", async () => {
    const { agent } = await h.setup({ agent: "hos" });
    const url = `/v1/items/${h.keyId("hos", "k")}`;
    await h.post(agent, "k", { title: "One" });
    await h.req("POST", `${url}/resolve`, agent.token, { state: "done" });
    assert.equal((await h.post(agent, "k", { title: "One" }, { reopen: true })).body.item.revision, 2);
    assert.equal((await h.post(agent, "k", { title: "One" }, { reopen: true })).body.result, "unchanged", "already open");
    await h.req("DELETE", url, agent.token);
    const again = await h.post(agent, "k", { title: "One" }, { reopen: true });
    assert.equal(again.body.result, "reopened");
    assert.equal(again.body.item.revision, 3);
  });

  test("read_all reads other agents' items; writes and events stay own-agent", async () => {
    const hos = (await h.setup({ agent: "hos", readAll: true })).agent;
    const health = await h.addAgent("health");
    await h.post(health, "x", { title: "private stuff" });
    const all = await h.req("GET", "/v1/items?agent=all", hos.token);
    assert.equal(all.body.items.length, 1);
    assert.equal(all.body.items[0].agent, "health");
    const one = await h.req("GET", `/v1/items/${h.keyId("health", "x")}?agent=health`, hos.token);
    assert.equal(one.status, 200);
    // health can't read hos's, and nobody else's events reach hos.
    assert.equal((await h.req("GET", "/v1/items?agent=all", health.token)).status, 403);
    assert.deepEqual(await h.agentEvents(hos), []);
  });

  test("herald delete wipes the ciphertext at once and leaves a tombstone", async () => {
    const { agent, device } = await h.setup({ agent: "hos" });
    await h.post(agent, "k", { title: "Q?", options: [{ id: "y", label: "Y" }, { id: "n", label: "N" }] });
    await h.phoneAnswer(device, "hos", "k", { option_id: "y", option_label: "Y" });
    const d = await h.req("DELETE", `/v1/items/${h.keyId("hos", "k")}`, agent.token);
    assert.equal(d.body.item.state, "deleted");
    assert.equal(d.body.item.envelope, null);
    const leftovers = h.herald.db.prepare("SELECT envelope FROM events WHERE envelope IS NOT NULL").all();
    assert.equal(leftovers.length, 0, "the answer's ciphertext is gone too");
    // The phone drops it at its next sync.
    const id = d.body.item.id;
    assert.deepEqual((await h.req("POST", "/v1/inbox/sync", device.token, { known: { [id]: "x" } })).body.gone, [id]);
    // Tombstone: a re-post stays closed.
    assert.equal((await h.post(agent, "k", { title: "Q?" })).body.result, "closed");
  });

  test("the server validates shapes only", async () => {
    const { agent } = await h.setup({ agent: "hos" });
    const kid = h.keyId("hos", "k");
    assert.equal((await h.req("PUT", "/v1/items/not-a-key-id", agent.token, {})).status, 400);
    assert.equal((await h.req("PUT", `/v1/items/${kid}`, agent.token, { envelope: "plain text", content_mac: "x".repeat(22) })).status, 400);
    assert.equal((await h.req("PUT", `/v1/items/${kid}`, agent.token, { envelope: "hv1.00000000." + "A".repeat(50) })).status, 400);
  });
});
