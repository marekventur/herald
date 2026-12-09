import assert from "node:assert/strict";
import crypto from "node:crypto";
import { afterEach, beforeEach, describe, test } from "node:test";
import { hashToken } from "../src/crypto.ts";
import { harness, type Harness } from "./helpers.ts";

let h: Harness;
beforeEach(async () => (h = await harness()));
afterEach(async () => h.close());

function newDevice() {
  const id = crypto.randomUUID();
  const token = "hd_" + crypto.randomBytes(32).toString("base64url");
  return { id, token, body: { id, name: "Phone", secret_hash: hashToken(token) } };
}

describe("pre-registered devices", () => {
  test("there is no unauthenticated pairing endpoint", async () => {
    assert.equal((await h.req("POST", "/v1/devices/pair", undefined, { code: "ABCD-EFGH" })).status, 401);
  });

  test("a device registers pending, activates with its first request, and reports the account key's fingerprint", async () => {
    const d = newDevice();
    const r = await h.req("POST", "/v1/admin/devices", h.admin, d.body);
    assert.equal(r.status, 201);
    assert.equal(r.body.device.status, "pending");
    const me = await h.req("GET", "/v1/devices/me", d.token);
    assert.equal(me.status, 200);
    assert.equal(me.body.device.status, "active");
    assert.equal(me.body.account.key_fingerprint, h.keys.fingerprint);
    assert.equal(me.body.account.url, "https://herald.test");
  });

  test("a pending device that isn't activated within 10 minutes is refused", async () => {
    const d = newDevice();
    await h.req("POST", "/v1/admin/devices", h.admin, d.body);
    h.clock.t += 10 * 60_000 + 1;
    assert.equal((await h.req("GET", "/v1/devices/me", d.token)).status, 401);
  });

  test("the server never sees a device secret, only its hash; ids and hashes are unique", async () => {
    const d = newDevice();
    await h.req("POST", "/v1/admin/devices", h.admin, d.body);
    assert.ok(!JSON.stringify(h.herald.db.prepare("SELECT * FROM devices").all()).includes(d.token));
    assert.equal((await h.req("POST", "/v1/admin/devices", h.admin, d.body)).status, 409);
    assert.equal((await h.req("POST", "/v1/admin/devices", h.admin, { ...d.body, id: "not-a-uuid" })).status, 400);
    assert.equal((await h.req("POST", "/v1/admin/devices", h.admin, { ...d.body, secret_hash: "plain" })).status, 400);
  });

  test("revocation cuts a device off at once: no auth, no answers, no pushes", async () => {
    const { agent, device } = await h.setup({ agent: "hos" });
    const other = await h.addPhone();
    const r = await h.req("POST", `/v1/admin/devices/${device.id}/revoke`, h.admin);
    assert.equal(r.status, 200);
    assert.equal((await h.req("GET", "/v1/inbox", device.token)).status, 401);
    await h.post(agent, "x", { title: "after revocation" });
    await h.herald.flush();
    const targets = h.push.sent.map((s) => s.target.token);
    assert.ok(!targets.includes(device.pushToken));
    assert.ok(targets.includes(other.pushToken));
    const list = (await h.req("GET", "/v1/admin/devices", h.admin)).body.devices;
    assert.equal(list.find((d: any) => d.id === device.id).status, "revoked");
    assert.equal((await h.req("POST", `/v1/admin/devices/${device.id}/revoke`, h.admin)).status, 404);
  });

  test("admin and device tokens can't use each other's routes", async () => {
    const { device } = await h.setup();
    assert.equal((await h.req("GET", "/v1/admin/devices", device.token)).status, 403);
    assert.equal((await h.req("GET", "/v1/inbox", h.admin)).status, 403);
  });
});
