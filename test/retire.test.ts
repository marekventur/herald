import assert from "node:assert/strict";
import { afterEach, beforeEach, describe, test } from "node:test";
import { harness, type Harness } from "./helpers.ts";

let h: Harness;
beforeEach(async () => (h = await harness()));
afterEach(async () => h.close());

describe("retire (delete only if untouched)", () => {
  test("an open item nobody touched is deleted", async () => {
    const { agent } = await h.setup({ agent: "hos" });
    await h.post(agent, "q", { title: "FYI", kind: "notice" });
    const r = await h.req("POST", `/v1/items/${h.keyId("hos", "q")}/retire`, agent.token, {});
    assert.equal(r.status, 200);
    assert.equal(r.body.item.state, "deleted");
  });

  test("answered, then reopened by the agent: still touched, the answer is kept", async () => {
    const { agent, device } = await h.setup({ agent: "hos" });
    const q = { title: "Lunch?", options: [{ id: "y", label: "Yes" }, { id: "n", label: "No" }] };
    await h.post(agent, "q", q);
    assert.equal((await h.phoneAnswer(device, "hos", "q", { option_id: "y", option_label: "Yes" })).status, 200);
    await h.post(agent, "q", q, { reopen: true });
    const item = (await h.req("GET", `/v1/items/${h.keyId("hos", "q")}`, agent.token)).body.item;
    assert.equal(item.state, "open", "reopened");
    const r = await h.req("POST", `/v1/items/${h.keyId("hos", "q")}/retire`, agent.token, {});
    assert.equal(r.status, 409);
    assert.equal(r.body.error.code, "touched");
  });
});
