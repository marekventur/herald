import assert from "node:assert/strict";
import { afterEach, beforeEach, describe, test } from "node:test";
import * as e2e from "../packages/client/e2e.mjs";
import { harness, type Harness } from "./helpers.ts";

let h: Harness;
beforeEach(async () => (h = await harness()));
afterEach(async () => h.close());

const MIN = 60_000;

describe("undo", () => {
  test("dismiss, then undo: open again, no push, the agent sees dismissed then undone", async () => {
    const { agent, device } = await h.setup({ agent: "hos" });
    await h.post(agent, "n", { title: "FYI", kind: "notice" });
    await h.herald.flush();
    const pushed = h.push.sent.length;
    const { raw } = await h.phoneItem(device, "hos", "n");

    assert.equal((await h.req("POST", `/v1/inbox/${raw.id}/dismiss`, device.token)).body.item.state, "dismissed");
    h.clock.t += 2 * MIN;
    const undone = await h.req("POST", `/v1/inbox/${raw.id}/undo`, device.token);
    assert.equal(undone.status, 200);
    assert.equal(undone.body.item.state, "open");
    assert.equal(undone.body.item.closed_at, null);
    assert.equal((await h.req("POST", `/v1/inbox/${raw.id}/undo`, device.token)).status, 200, "idempotent");

    await h.herald.flush();
    assert.equal(h.push.sent.length, pushed, "undo doesn't push");
    assert.equal((await h.req("GET", "/v1/inbox", device.token)).body.badge, 1);
    const types = (await h.req("GET", "/v1/events", agent.token)).body.events.map((e: any) => e.type);
    assert.deepEqual(types, ["dismissed", "undone"]);
  });

  test("snooze and done can be undone; the snooze doesn't fire later", async () => {
    const { agent, device } = await h.setup({ agent: "hos" });
    await h.post(agent, "t", { title: "Todo", kind: "todo" });
    const { raw } = await h.phoneItem(device, "hos", "t");
    await h.req("POST", `/v1/inbox/${raw.id}/snooze`, device.token, { for: "30m" });
    assert.equal((await h.req("POST", `/v1/inbox/${raw.id}/undo`, device.token)).body.item.snooze_until, null);
    await h.req("POST", `/v1/inbox/${raw.id}/done`, device.token);
    assert.equal((await h.req("POST", `/v1/inbox/${raw.id}/undo`, device.token)).body.item.state, "open");
  });

  test("refused: too late, answered, or closed by the agent", async () => {
    const { agent, device } = await h.setup({ agent: "hos" });
    await h.post(agent, "late", { title: "late", kind: "notice" });
    await h.post(agent, "q", { title: "q?", kind: "question", options: [{ id: "y", label: "Yes" }, { id: "n", label: "No" }] });
    await h.post(agent, "own", { title: "own", kind: "todo" });

    const late = (await h.phoneItem(device, "hos", "late")).raw;
    await h.req("POST", `/v1/inbox/${late.id}/dismiss`, device.token);
    h.clock.t += 11 * MIN;
    const r1 = await h.req("POST", `/v1/inbox/${late.id}/undo`, device.token);
    assert.equal(r1.status, 409);
    assert.equal(r1.body.error.code, "undo_expired");

    await h.phoneAnswer(device, "hos", "q", { option_id: "y" });
    const q = (await h.phoneItem(device, "hos", "q")).raw;
    const r2 = await h.req("POST", `/v1/inbox/${q.id}/undo`, device.token);
    assert.equal(r2.status, 409);
    assert.equal(r2.body.error.code, "cannot_undo");

    // A message refreshes updated_at; an old snooze must stay too late to undo.
    await h.post(agent, "snz", { title: "snz", kind: "todo" });
    const snz = (await h.phoneItem(device, "hos", "snz")).raw;
    await h.req("POST", `/v1/inbox/${snz.id}/snooze`, device.token, { for: "1d" });
    h.clock.t += 6 * 60 * MIN;
    const envelope = e2e.encryptMessage(h.keys, "hos", h.keyId("hos", "snz"), "agent", "msg-after-snooze", "still on it");
    assert.equal((await h.req("POST", `/v1/items/${h.keyId("hos", "snz")}/messages`, agent.token, { message_id: "msg-after-snooze", envelope })).status, 200);
    assert.equal((await h.req("POST", `/v1/inbox/${snz.id}/undo`, device.token)).body.error.code, "undo_expired");

    // An item past its expiry would only reopen to expire again.
    await h.post(agent, "exp", { title: "exp", kind: "notice", expires: new Date(h.clock.t + 3 * MIN).toISOString() });
    const exp = (await h.phoneItem(device, "hos", "exp")).raw;
    await h.req("POST", `/v1/inbox/${exp.id}/dismiss`, device.token);
    h.clock.t += 5 * MIN;
    assert.equal((await h.req("POST", `/v1/inbox/${exp.id}/undo`, device.token)).body.error.code, "cannot_undo");

    await h.req("POST", `/v1/items/${h.keyId("hos", "own")}/resolve`, agent.token, { state: "done" });
    const own = (await h.phoneItem(device, "hos", "own")).raw;
    const r3 = await h.req("POST", `/v1/inbox/${own.id}/undo`, device.token);
    assert.equal(r3.body.error.code, "cannot_undo");
  });
});
