import assert from "node:assert/strict";
import { afterEach, beforeEach, describe, test } from "node:test";
import { harness, type Harness } from "./helpers.ts";

/** A device that keeps its list the way the app does. */
class Phone {
  items = new Map<number, any>();
  constructor(private h: Harness, private token: string) {}

  async sync() {
    const known = Object.fromEntries([...this.items.values()].map((i) => [i.id, i.etag]));
    const r = await this.h.req("POST", "/v1/inbox/sync", this.token, { known });
    assert.equal(r.status, 200);
    for (const i of r.body.items) this.items.set(i.id, i);
    for (const id of r.body.gone) assert.ok(this.items.delete(id));
    // Whatever happened, the list is now the full inbox.
    const full = (await this.h.req("GET", "/v1/inbox", this.token)).body;
    const mine = [...this.items.values()].sort((a, b) => a.id - b.id).map(({ etag, ...i }) => i);
    assert.deepEqual(mine, full.items);
    assert.equal(r.body.badge, full.badge);
    assert.equal(r.body.key_fingerprint, full.key_fingerprint);
    return { changed: r.body.items.map((i: any) => i.id), gone: r.body.gone };
  }
}

describe("inbox sync", () => {
  let h: Harness;
  beforeEach(async () => (h = await harness()));
  afterEach(() => h.close());

  test("only what changed comes back", async () => {
    const { agent, device } = await h.setup({ agent: "hos" });
    const phone = new Phone(h, device.token);
    for (const k of ["a", "b", "c"]) await h.post(agent, k, { title: `Item ${k}` });
    const ids = (await phone.sync()).changed;
    assert.equal(ids.length, 3, "nothing known: everything");
    const [a, b, c] = ids;
    assert.deepEqual(await phone.sync(), { changed: [], gone: [] });

    h.clock.t += 1000;
    await h.post(agent, "b", { title: "Item b, again" });
    assert.deepEqual(await phone.sync(), { changed: [b], gone: [] });

    // Opened on another device: moves seen_at but not updated_at.
    const shown = phone.items.get(a).updated_at;
    h.clock.t += 1000;
    assert.equal((await h.req("POST", `/v1/inbox/${a}/seen`, device.token, { updated_at: shown })).status, 200);
    assert.deepEqual(await phone.sync(), { changed: [a], gone: [] });

    await h.req("POST", `/v1/inbox/${a}/done`, device.token, {});
    assert.deepEqual(await phone.sync(), { changed: [a], gone: [] });

    await h.req("DELETE", `/v1/items/${h.keyId("hos", "c")}`, agent.token);
    assert.deepEqual(await phone.sync(), { changed: [], gone: [c] });

    // Closed long enough ago to leave the list, which changes nothing on the item itself.
    h.clock.t += 8 * 86_400_000;
    assert.deepEqual((await phone.sync()).gone, [a]);
  });

  test("bad input", async () => {
    const { device } = await h.setup({ agent: "hos2" });
    for (const body of [{ known: [] }, { known: "x" }, { known: { 1: 2 } }, { known: null }]) {
      assert.equal((await h.req("POST", "/v1/inbox/sync", device.token, body)).status, 400, JSON.stringify(body));
    }
    const r = await h.req("POST", "/v1/inbox/sync", device.token, { known: { 999999: "x", nope: "x", __proto__x: "x" } });
    assert.equal(r.status, 200);
    assert.deepEqual(r.body.gone, [999999], "only ids can be gone");
    assert.equal((await h.req("POST", "/v1/inbox/sync", device.token, {})).status, 200);
  });
});
