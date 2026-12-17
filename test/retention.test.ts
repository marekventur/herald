// The retention table (docs/self-hosting.md, Retention): the server is a relay, not an archive.
import assert from "node:assert/strict";
import { afterEach, beforeEach, describe, test } from "node:test";
import { RETENTION } from "../src/service.ts";
import { harness, type Harness } from "./helpers.ts";

let h: Harness;
beforeEach(async () => (h = await harness()));
afterEach(async () => h.close());

const DAY = 86_400_000;
const row = (sql: string, ...p: unknown[]) => h.herald.db.prepare(sql).get(...p) as any;

describe("retention", () => {
  test("the windows are the agreed ones", () => {
    assert.deepEqual(
      Object.fromEntries(Object.entries(RETENTION).map(([k, v]) => [k, v / DAY])),
      { openWithoutRepost: 30, statusWithoutRepost: 90, closedContent: 7, tombstone: 90, ackedEvents: 7, unackedEvents: 30, pushes: 7, revokedDevices: 30, pendingDevices: 1 }
    );
  });

  test("an open item nobody re-posts for 30 days expires; a re-post keeps it alive", async () => {
    const { agent } = await h.setup({ agent: "hos" });
    await h.post(agent, "kept", { title: "kept" });
    await h.post(agent, "abandoned", { title: "abandoned" });
    h.clock.t += 20 * DAY;
    await h.post(agent, "kept", { title: "kept" }); // unchanged, but refreshes last_posted_at
    h.clock.t += 11 * DAY;
    h.herald.applyRetention();
    assert.equal(row("SELECT state FROM items WHERE key_id = ?", h.keyId("hos", "abandoned")).state, "expired");
    assert.equal(row("SELECT state FROM items WHERE key_id = ?", h.keyId("hos", "kept")).state, "open");
    assert.deepEqual((await h.agentEvents(agent)).map((e) => e.type), ["expired"]);
  });

  test("closed content goes after 7 days, the tombstone after 90", async () => {
    const { agent, device } = await h.setup({ agent: "hos" });
    await h.post(agent, "q", { title: "Q?", options: [{ id: "y", label: "Y" }, { id: "n", label: "N" }] });
    await h.phoneAnswer(device, "hos", "q", { option_id: "y" });
    const kid = h.keyId("hos", "q");
    const [answered] = await h.agentEvents(agent);
    await h.req("POST", "/v1/events/ack", agent.token, { through: answered.id });

    h.clock.t += 6 * DAY;
    h.herald.applyRetention();
    assert.ok(row("SELECT envelope FROM items WHERE key_id = ?", kid).envelope, "still there on day 6");
    assert.equal((await h.req("GET", "/v1/inbox", device.token)).body.items.length, 1, "recently done");

    h.clock.t += 2 * DAY;
    h.herald.applyRetention();
    const tomb = row("SELECT * FROM items WHERE key_id = ?", kid);
    assert.equal(tomb.envelope, null);
    assert.equal(tomb.preview, null);
    assert.equal(tomb.state, "answered");
    assert.equal((await h.post(agent, "q", { title: "Q?" })).body.result, "closed", "closed stays closed");

    h.clock.t += 83 * DAY;
    h.herald.applyRetention();
    assert.equal(row("SELECT COUNT(*) AS n FROM items WHERE key_id = ?", kid).n, 0);
    assert.equal(row("SELECT COUNT(*) AS n FROM events").n, 0);
  });

  test("an unacked answer or message keeps its item's content, for at most 30 days", async () => {
    const { agent, device } = await h.setup({ agent: "hos" });
    for (const k of ["acked", "unacked"]) {
      await h.post(agent, k, { title: "Q?", options: [{ id: "y", label: "Y" }, { id: "n", label: "N" }] });
      await h.phoneAnswer(device, "hos", k, { option_id: "y" });
    }
    await h.post(agent, "todo", { title: "todo", kind: "todo", priority: "low" });
    const todo = await h.phoneItem(device, "hos", "todo");
    await h.req("POST", `/v1/inbox/${todo.raw.id}/done`, device.token);
    const [first] = await h.agentEvents(agent);
    await h.req("POST", "/v1/events/ack", agent.token, { through: first.id });
    const kept = (k: string) => row("SELECT envelope FROM items WHERE key_id = ?", h.keyId("hos", k)).envelope !== null;

    h.clock.t += 8 * DAY;
    h.herald.applyRetention();
    assert.deepEqual(["acked", "unacked", "todo"].map(kept), [false, true, false], "an unacked done needs no check");
    h.clock.t += 23 * DAY;
    h.herald.applyRetention();
    assert.equal(kept("unacked"), false);
  });

  test("acked events go after 7 days, unacked ones after 30", async () => {
    const { agent, device } = await h.setup({ agent: "hos" });
    for (const k of ["a", "b"]) {
      await h.post(agent, k, { title: k, kind: "todo", priority: "low" });
      const it = await h.phoneItem(device, "hos", k);
      await h.req("POST", `/v1/inbox/${it.raw.id}/done`, device.token);
    }
    const [first] = await h.agentEvents(agent);
    await h.req("POST", "/v1/events/ack", agent.token, { through: first.id });

    h.clock.t += 8 * DAY;
    h.herald.applyRetention();
    const left = (await h.agentEvents(agent, 0)).map((e) => e.key_id);
    assert.deepEqual(left, [h.keyId("hos", "b")], "the acked one is gone, the unacked one is still deliverable");

    h.clock.t += 23 * DAY;
    h.herald.applyRetention();
    assert.deepEqual(await h.agentEvents(agent, 0), []);
  });

  test("push records go after 7 days; revoked devices after 30; never-activated devices after a day", async () => {
    const { agent, device } = await h.setup({ agent: "hos" });
    await h.post(agent, "x", { title: "x" });
    await h.herald.flush();
    await h.req("POST", `/v1/admin/devices/${device.id}/revoke`, h.admin);
    await h.req("POST", "/v1/admin/devices", h.admin, {
      id: "00000000-0000-4000-8000-000000000000",
      name: "never scanned",
      secret_hash: "0".repeat(64),
    });

    h.clock.t += 8 * DAY;
    h.herald.applyRetention();
    assert.equal(row("SELECT COUNT(*) AS n FROM pushes").n, 0);
    assert.equal(row("SELECT COUNT(*) AS n FROM devices WHERE status = 'pending'").n, 0);
    assert.equal(row("SELECT COUNT(*) AS n FROM devices WHERE id = ?", device.id).n, 1);
    assert.equal(row("SELECT push_token FROM devices WHERE id = ?", device.id).push_token, null, "token gone at revocation");

    h.clock.t += 23 * DAY;
    h.herald.applyRetention();
    assert.equal(row("SELECT COUNT(*) AS n FROM devices WHERE id = ?", device.id).n, 0);
  });

  test("retention runs from the scheduler tick, at most hourly", async () => {
    const { agent } = await h.setup({ agent: "hos" });
    await h.post(agent, "old", { title: "old", priority: "low" });
    await h.herald.tick();
    h.clock.t += 31 * DAY;
    await h.herald.tick();
    assert.equal(row("SELECT state FROM items").state, "expired");
  });
});
