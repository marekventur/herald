// Agent keys: an app holds a key derived from the account key for its agent, and reads and writes only that
// agent's items. Phones and the account-key holder derive it themselves.
import assert from "node:assert/strict";
import crypto from "node:crypto";
import { afterEach, beforeEach, describe, test } from "node:test";
import { Herald } from "../packages/client/index.mjs";
import * as e2e from "../packages/client/e2e.mjs";
import { harness, type Harness } from "./helpers.ts";

let h: Harness;
let accountRaw: Buffer;
beforeEach(async () => {
  h = await harness();
  // The harness made its own account key; use one whose raw bytes we know, so agent keys can derive from it.
  accountRaw = crypto.randomBytes(32);
  const keys = e2e.deriveKeys(accountRaw);
  Object.assign(h.keys, keys);
  h.herald.setKeyFingerprint(1, keys.fingerprint);
});
afterEach(async () => h.close());

const yesNo = [{ id: "yes", label: "Yes" }, { id: "no", label: "No" }];

/** The phone's side, as the app does it: open with whichever key the envelope names; seal with the same key. */
function phoneKeys(agent: string) {
  return [e2e.deriveKeys(accountRaw), e2e.deriveKeys(e2e.agentKey(accountRaw, agent))];
}
async function phoneAnswer(phone: { token: string; id: string }, agent: string, optionId: string) {
  const items = (await h.req("GET", "/v1/inbox", phone.token)).body.items.filter((i: any) => i.agent === agent && i.state === "open");
  const raw = items.at(-1);
  const content = e2e.openAny(phoneKeys(agent), e2e.aad.item(agent, raw.key_id), raw.envelope);
  const sealer = phoneKeys(agent).find((k) => k.kid === e2e.envelopeKid(raw.envelope))!;
  const envelope = e2e.encryptAnswer(sealer, agent, raw.key_id, {
    option_id: optionId,
    option_label: optionId,
    shown_mac: content.mac,
    device_id: phone.id,
    at: new Date(h.clock.t).toISOString(),
  });
  const r = await h.req("POST", `/v1/inbox/${raw.id}/answer`, phone.token, {
    envelope,
    answer_id: crypto.randomUUID(),
    shown_revision: raw.revision,
  });
  assert.equal(r.status, 200, JSON.stringify(r.body));
  return content;
}

describe("agent keys", () => {
  test("derivation: per agent, deterministic, never the account key", () => {
    const a = e2e.agentKey(accountRaw, "qyg");
    assert.equal(a.length, 32);
    assert.deepEqual(e2e.agentKey(accountRaw, "qyg"), a);
    assert.notDeepEqual(e2e.agentKey(accountRaw, "wortopia"), a);
    assert.notDeepEqual(a, accountRaw);
    assert.notEqual(e2e.deriveKeys(a).kid, e2e.deriveKeys(accountRaw).kid);
    assert.throws(() => e2e.agentKey(accountRaw, "Bad Name"), /agent name/);
    assert.throws(() => e2e.agentKey(Buffer.alloc(16), "qyg"), /32 bytes/);
  });

  test("an app with its own key posts; the phone opens it and answers; the app reads the answer", async () => {
    const { agent, device } = await h.setup({ agent: "qyg" });
    const app = new Herald({ url: h.base, token: agent.token, key: e2e.agentKey(accountRaw, "qyg") });
    await app.post({ key: "refund-17", title: "Refund order 17?", options: yesNo });
    const raw = (await h.req("GET", "/v1/inbox", device.token)).body.items[0];
    assert.equal(e2e.envelopeKid(raw.envelope), e2e.deriveKeys(e2e.agentKey(accountRaw, "qyg")).kid, "sealed with the agent key");
    assert.throws(() => e2e.open(e2e.deriveKeys(accountRaw), e2e.aad.item("qyg", raw.key_id), raw.envelope), /key/);

    const shown = await phoneAnswer(device, "qyg", "yes");
    assert.equal(shown.title, "Refund order 17?");
    const [ev] = await app.wait({ timeout: 5 });
    assert.equal(ev.key, "refund-17");
    assert.equal(ev.option_id, "yes");
    assert.equal(ev.stale, false);
  });

  test("the account-key holder reads an app's items and answers, and its own as before", async () => {
    const { agent: qyg, device } = await h.setup({ agent: "qyg" });
    const watcher = await h.addAgent("hos", true);
    const app = new Herald({ url: h.base, token: qyg.token, key: e2e.agentKey(accountRaw, "qyg") });
    await app.post({ key: "q", title: "Go?", options: yesNo });
    await phoneAnswer(device, "qyg", "no");

    const hos = new Herald({ url: h.base, token: watcher.token, key: accountRaw });
    const item = await hos.get("q", { agent: "qyg" });
    assert.equal(item.title, "Go?");
    assert.equal(item.answer?.option_id, "no");
    assert.equal(item.answer?.stale, false);
    assert.equal((await hos.list({ agent: "qyg" }))[0].title, "Go?");
    const evs = await hos.events({ agents: ["qyg"] });
    assert.equal(evs.find((e) => e.type === "answered")?.option_id, "no");

    // hos posts with the account key as before, so the phone answers with that; an old client could read it too.
    await hos.post({ key: "own", title: "Mine?", options: yesNo });
    await phoneAnswer(device, "hos", "yes");
    const own = (await hos.events()).find((e) => e.key === "own");
    assert.equal(own?.option_id, "yes");
    assert.equal(own?.stale, false);
  });

  test("get --agent finds an app's item posted with an agent key from the previous account key", async () => {
    const { agent: qyg } = await h.setup({ agent: "qyg" });
    const watcher = await h.addAgent("hos", true);
    const oldRaw = accountRaw;
    await new Herald({ url: h.base, token: qyg.token, key: e2e.agentKey(oldRaw, "qyg") }).post({ key: "q", title: "Old" });
    const newRaw = crypto.randomBytes(32);
    const hos = new Herald({ url: h.base, token: watcher.token, key: newRaw, previousKey: oldRaw });
    assert.equal((await hos.get("q", { agent: "qyg" })).title, "Old");
    await assert.rejects(hos.get("nope", { agent: "qyg" }), (e: any) => e.code === "not_found");
  });

  test("a client given derived keys still reads answers to its own items", async () => {
    const { agent, device } = await h.setup({ agent: "qyg" });
    const app = new Herald({ url: h.base, token: agent.token, key: e2e.deriveKeys(e2e.agentKey(accountRaw, "qyg")) });
    await app.post({ key: "q", title: "Go?", options: yesNo });
    await phoneAnswer(device, "qyg", "yes");
    assert.equal((await app.events())[0].option_id, "yes");
  });

  test("posting with another key than the agent's registered one is accepted with a warning", async () => {
    const { agent } = await h.setup({ agent: "qyg" });
    const kid = e2e.deriveKeys(e2e.agentKey(accountRaw, "qyg")).kid;
    await h.req("PATCH", "/v1/admin/agents/qyg", h.admin, { key_kid: kid });
    const right = await new Herald({ url: h.base, token: agent.token, key: e2e.agentKey(accountRaw, "qyg") }).post({ key: "a", title: "A" });
    assert.equal(right.warning, undefined);
    const wrong = await new Herald({ url: h.base, token: agent.token, key: accountRaw }).post({ key: "b", title: "B" });
    assert.equal(wrong.result, "created");
    assert.match(wrong.warning ?? "", /has its own key/);
  });

  test("an app's key opens nothing of another agent's", async () => {
    const { agent: qyg } = await h.setup({ agent: "qyg" });
    const other = await h.addAgent("server-admin");
    await new Herald({ url: h.base, token: other.token, key: accountRaw }).post({ key: "secret", title: "Approve?" });
    const raw = h.herald.db.prepare("SELECT envelope, key_id FROM items").get() as { envelope: string; key_id: string };
    const qygKeys = e2e.deriveKeys(e2e.agentKey(accountRaw, "qyg"));
    assert.throws(() => e2e.openAny([qygKeys], e2e.aad.item("server-admin", raw.key_id), raw.envelope), /key/);
    // Deriving further from an agent key gets nowhere either.
    const app = new Herald({ url: h.base, token: qyg.token, key: e2e.agentKey(accountRaw, "qyg") });
    assert.equal((await app.list()).length, 0, "the server shows an agent only its own items anyway");
  });

  test("the badge counts an app's items once its key's kid is registered", async () => {
    const { agent, device } = await h.setup({ agent: "qyg" });
    const app = new Herald({ url: h.base, token: agent.token, key: e2e.agentKey(accountRaw, "qyg") });
    await app.post({ key: "a", title: "One" });
    const badge = async () => (await h.req("GET", "/v1/inbox", device.token)).body.badge;
    assert.equal(await badge(), 0, "an unknown kid looks like a replaced key");
    const kid = e2e.deriveKeys(e2e.agentKey(accountRaw, "qyg")).kid;
    const r = await h.req("PATCH", "/v1/admin/agents/qyg", h.admin, { key_kid: kid });
    assert.equal(r.status, 200);
    assert.equal(r.body.agent.key_kid, kid);
    assert.equal(await badge(), 1);
    for (const bad of ["ABCDEF12", "abc", 5, "zzzzzzzz"]) {
      assert.equal((await h.req("PATCH", "/v1/admin/agents/qyg", h.admin, { key_kid: bad })).status, 400, String(bad));
    }
    assert.equal((await h.req("PATCH", "/v1/admin/agents/qyg", h.admin, { key_kid: null })).body.agent.key_kid, null);
    assert.equal(await badge(), 0);

    // A new account key clears every registered kid: they derive from the old one.
    await h.req("PATCH", "/v1/admin/agents/qyg", h.admin, { key_kid: kid });
    const same = e2e.deriveKeys(accountRaw).fingerprint;
    await h.req("PUT", "/v1/admin/account", h.admin, { key_fingerprint: same });
    assert.equal(await badge(), 1, "the same fingerprint again changes nothing");
    await h.req("PUT", "/v1/admin/account", h.admin, { key_fingerprint: e2e.deriveKeys(crypto.randomBytes(32)).fingerprint });
    const agents = (await h.req("GET", "/v1/admin/agents", h.admin)).body.agents;
    assert.equal(agents.find((a: any) => a.name === "qyg").key_kid, null);
  });
});
