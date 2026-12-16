import crypto from "node:crypto";
import assert from "node:assert/strict";
import { afterEach, beforeEach, describe, test } from "node:test";
import type { PushTarget } from "../src/push/transport.ts";
import { harness, NOON, type Harness } from "./helpers.ts";
import { isQuiet, releaseTime } from "../src/quiet.ts";
import * as e2e from "../packages/client/e2e.mjs";

let h: Harness;
beforeEach(async () => (h = await harness()));
afterEach(async () => h.close());

const MIN = 60_000;
const at = (s: string) => Date.parse(s);

describe("quiet hours math", () => {
  const q = { start: "22:30", end: "07:30", tz: "Europe/London" };
  test("window across midnight", () => {
    assert.equal(isQuiet(at("2026-12-07T23:00:00Z"), q), true);
    assert.equal(isQuiet(at("2026-12-07T07:29:00Z"), q), true);
    assert.equal(isQuiet(at("2026-12-07T07:30:00Z"), q), false);
    assert.equal(isQuiet(at("2026-12-07T12:00:00Z"), q), false);
  });
  test("release time is the end of the window, in the account's time zone", () => {
    assert.equal(releaseTime(at("2026-12-07T23:10:42Z"), q), at("2026-12-08T07:30:00Z"));
    assert.equal(releaseTime(at("2026-07-01T02:00:00Z"), q), at("2026-07-01T06:30:00Z"));
    assert.equal(releaseTime(at("2026-12-07T14:00:00Z"), { ...q, tz: "Asia/Tokyo" }), at("2026-12-07T22:30:00Z"));
    assert.equal(releaseTime(at("2026-12-07T12:00:00Z"), q), at("2026-12-07T12:00:00Z"));
  });
});

describe("push dispatch", () => {
  test("payload: generic alert, encrypted preview for the extension, no plaintext; low priority sends nothing", async () => {
    const { agent } = await h.setup({ agent: "trip-assistant" });
    await h.post(agent, "fyi", { title: "Quiet note", priority: "low" });
    await h.post(agent, "q", {
      title: "Book the 09:00?",
      body: "**Eurostar** [details](https://x.test)",
      options: [{ id: "yes", label: "Book", recommended: true }, { id: "no", label: "Skip" }],
      priority: "high",
    });
    await h.herald.flush();
    assert.equal(h.push.sent.length, 1);
    const { payload, target } = h.push.sent[0];
    assert.equal(target.env, "sandbox");
    const aps = payload.aps as any;
    assert.deepEqual(aps.alert, { title: "trip-assistant", body: "New item" });
    assert.equal(aps["mutable-content"], 1);
    assert.equal(aps["interruption-level"], "time-sensitive");
    assert.equal(aps.badge, 2, "low items still count");
    assert.ok(!JSON.stringify(payload).includes("Eurostar"));
    assert.ok(!JSON.stringify(payload).includes("Book"));
    assert.ok(Buffer.byteLength(JSON.stringify(payload)) <= 4096);

    // What the extension does with it.
    const hp = payload.herald as any;
    const preview = e2e.open(h.keys, e2e.aad.preview("trip-assistant", hp.key_id), hp.preview);
    assert.equal(preview.title, "Book the 09:00?");
    assert.equal(preview.excerpt, "Eurostar details");
    assert.deepEqual(preview.options.map((o: any) => o.id), ["yes", "no"]);
    assert.equal(hp.revision, 1);
  });

  test("quiet hours: normal is held and released (as a summary when several), high goes now", async () => {
    const { agent } = await h.setup();
    h.clock.t = at("2026-12-07T23:00:00Z");
    await h.post(agent, "n1", { title: "one" });
    await h.post(agent, "n2", { title: "two" });
    await h.post(agent, "urgent", { title: "now", priority: "high" });
    await h.herald.tick();
    assert.equal(h.push.sent.length, 1);
    assert.equal((h.push.sent[0].payload.herald as any).key_id, h.keyId(agent.name, "urgent"));

    h.clock.t = at("2026-12-08T07:29:00Z");
    await h.herald.tick();
    assert.equal(h.push.sent.length, 1, "nothing dropped, nothing early");

    h.clock.t = at("2026-12-08T07:30:05Z");
    await h.herald.tick();
    assert.equal(h.push.sent.length, 2);
    assert.match((h.push.sent[1].payload.aps as any).alert.body, /^2 items/);
  });

  test("a burst: the first item now, the rest as one summary when the window ends; high never waits", async () => {
    const { agent } = await h.setup({ agent: "head-of-staff" });
    const t0 = h.clock.t;
    await h.post(agent, "a", { title: "first" });
    await h.herald.flush();
    assert.equal(h.push.sent.length, 1, "the first goes at once");

    h.clock.t = t0 + 5_000;
    await h.post(agent, "b", { title: "second" });
    h.clock.t = t0 + 10_000;
    await h.post(agent, "c", { title: "third", kind: "todo" });
    await h.post(agent, "u", { title: "urgent", priority: "high" });
    await h.herald.tick();
    assert.equal(h.push.sent.length, 2, "high goes at once, normal waits");
    assert.equal((h.push.sent[1].payload.herald as any).key_id, h.keyId(agent.name, "u"));

    h.clock.t = t0 + 89_000;
    await h.herald.tick();
    assert.equal(h.push.sent.length, 2, "nothing early");

    h.clock.t = t0 + 91_000;
    await h.herald.tick();
    assert.equal(h.push.sent.length, 3);
    const { payload } = h.push.sent[2];
    const aps = payload.aps as any;
    assert.deepEqual(aps.alert, { title: "head-of-staff", body: "2 new items" });
    assert.equal(aps["mutable-content"], 1, "the extension fills in the titles");
    assert.equal(aps["thread-id"], "agent.head-of-staff");
    const items = (payload.herald as any).items;
    assert.deepEqual(items.map((i: any) => i.key_id), [h.keyId(agent.name, "b"), h.keyId(agent.name, "c")]);
    assert.ok(!JSON.stringify(payload).includes("second"), "no plaintext");

    h.clock.t = t0 + 200_000;
    await h.post(agent, "d", { title: "later" });
    await h.herald.flush();
    assert.equal(h.push.sent.length, 4, "a new burst starts at once");
    assert.equal((h.push.sent[3].payload.herald as any).key_id, h.keyId(agent.name, "d"));
  });

  test("a burst of two: the second arrives as a normal item push, with its buttons", async () => {
    const { agent } = await h.setup();
    const t0 = h.clock.t;
    await h.post(agent, "a", { title: "first" });
    h.clock.t = t0 + 3_000;
    await h.post(agent, "b", { title: "second", options: [{ id: "y", label: "Yes" }, { id: "n", label: "No" }] });
    await h.herald.tick();
    assert.equal(h.push.sent.length, 1);
    assert.equal((h.push.sent[0].payload.aps as any)["interruption-level"], "time-sensitive", "normal is time-sensitive");
    h.clock.t = t0 + 95_000;
    await h.herald.tick();
    assert.equal(h.push.sent.length, 2);
    assert.equal((h.push.sent[1].payload.herald as any).key_id, h.keyId(agent.name, "b"));
    assert.ok((h.push.sent[1].payload.herald as any).preview, "a single item keeps its encrypted preview");
  });

  test("a held push for an item closed overnight is not sent", async () => {
    const { agent } = await h.setup();
    h.clock.t = at("2026-12-07T23:00:00Z");
    await h.post(agent, "n1", { title: "one", kind: "todo" });
    await h.req("POST", `/v1/items/${h.keyId(agent.name, "n1")}/resolve`, agent.token, { state: "done" });
    h.clock.t = at("2026-12-08T08:00:00Z");
    await h.herald.tick();
    assert.equal(h.push.sent.length, 0);
  });

  test("notify_at defers the push; an update before then is pushed once, with the new version", async () => {
    const { agent, device } = await h.setup();
    const later = new Date(NOON + 30 * MIN).toISOString();
    await h.post(agent, "rem", { title: "Call the bank", notify_at: later });
    await h.herald.tick();
    assert.equal(h.push.sent.length, 0);
    assert.equal((await h.req("GET", "/v1/inbox", device.token)).body.badge, 0, "Later items don't count");
    await h.post(agent, "rem", { title: "Call the bank before 5", notify_at: later });
    h.clock.t = NOON + 31 * MIN;
    await h.herald.tick();
    assert.equal(h.push.sent.length, 1);
    const hp = h.push.sent[0].payload.herald as any;
    assert.equal(hp.revision, 2);
    assert.equal(e2e.open(h.keys, e2e.aad.preview(agent.name, hp.key_id), hp.preview).title, "Call the bank before 5");
    assert.equal((h.push.sent[0].payload.aps as any).badge, 1, "counts once due");
  });

  test("items sealed with a replaced key don't count in the badge", async () => {
    const { agent, device } = await h.setup();
    await h.post(agent, "a", { title: "one" });
    await h.post(agent, "b", { title: "two" });
    assert.equal((await h.req("GET", "/v1/inbox", device.token)).body.badge, 2, "the current key's items count");
    h.herald.setKeyFingerprint(1, e2e.deriveKeys(crypto.randomBytes(32)).fingerprint);
    assert.equal((await h.req("GET", "/v1/inbox", device.token)).body.badge, 0, "after a rotation they don't");
  });

  test("per-agent cap: list only", async () => {
    const { agent, device } = await h.setup({ agent: "noisy" });
    await h.req("PATCH", "/v1/settings/agents/noisy", device.token, { max_priority: "low" });
    await h.post(agent, "x", { title: "x", priority: "high" });
    await h.herald.tick();
    assert.equal(h.push.sent.length, 0);
    assert.equal((await h.req("GET", "/v1/inbox", device.token)).body.badge, 1);
  });

  describe("critical repeats until acknowledged", () => {
    async function critical(name = "pager") {
      const { agent, device } = await h.setup({ agent: name });
      await h.req("PATCH", `/v1/admin/agents/${name}`, h.admin, { priority_cap: "critical" });
      return { agent, device };
    }
    const reasons = () => h.push.sent.map((p) => (p.payload.herald as any).item_id);
    async function minutes(n: number) {
      for (let i = 0; i < n; i++) {
        h.clock.t += MIN;
        await h.herald.tick();
      }
    }

    test("every 3 minutes until opened; opening stops it", async () => {
      const { agent, device } = await critical();
      await h.post(agent, "fire", { title: "Prod is down", priority: "critical" });
      await h.herald.tick();
      assert.equal(h.push.sent.length, 1);
      await minutes(2);
      assert.equal(h.push.sent.length, 1, "not before 3 minutes");
      await minutes(1);
      assert.equal(h.push.sent.length, 2, "again at 3 minutes");
      assert.equal((h.push.sent[1].payload.aps as any)["interruption-level"], "time-sensitive");
      await minutes(3);
      assert.equal(h.push.sent.length, 3);

      const { raw } = await h.phoneItem(device, agent.name, "fire");
      assert.equal((await h.req("POST", `/v1/inbox/${raw.id}/seen`, device.token)).status, 200);
      await minutes(15);
      assert.equal(h.push.sent.length, 3, "seen: no more");
      assert.equal((await h.req("GET", `/v1/items/${h.keyId(agent.name, "fire")}`, agent.token)).body.item.state, "open", "still open");
    });

    test("gives up an hour after the alert started", async () => {
      const { agent } = await critical();
      await h.post(agent, "fire", { title: "Prod is down", priority: "critical" });
      await h.herald.tick();
      await minutes(60);
      const n = h.push.sent.length;
      assert.ok(n >= 18 && n <= 21, `about 20 alerts in the hour, got ${n}`);
      await minutes(30);
      assert.equal(h.push.sent.length, n, "none after the hour");
      const row = h.herald.db.prepare(`SELECT repeat_from FROM items`).get() as { repeat_from: number | null };
      assert.equal(row.repeat_from, null, "and the alert is forgotten");
    });

    test("snoozing or dismissing stops it; a plain GET (as the notification extension does) doesn't", async () => {
      const { agent, device } = await critical();
      await h.post(agent, "a", { title: "a", priority: "critical" });
      await h.post(agent, "b", { title: "b", priority: "critical" });
      await h.herald.tick();
      const a = (await h.phoneItem(device, agent.name, "a")).raw.id;
      const b = (await h.phoneItem(device, agent.name, "b")).raw.id;
      await h.req("GET", `/v1/inbox/${b}`, device.token);
      await h.req("POST", `/v1/inbox/${a}/snooze`, device.token, { for: "2h" });
      const before = h.push.sent.length;
      await minutes(3);
      assert.deepEqual(reasons().slice(before), [b], "only b repeats");
      await h.req("POST", `/v1/inbox/${b}/dismiss`, device.token);
      await minutes(10);
      assert.equal(reasons().slice(before).length, 1);
    });

    test("high items alert once; so does critical from an agent not opted in", async () => {
      const { agent } = await h.setup({ agent: "plain" });
      await h.post(agent, "h", { title: "high", priority: "high" });
      await h.post(agent, "c", { title: "capped", priority: "critical" });
      await h.herald.tick();
      const n = h.push.sent.length;
      await minutes(10);
      assert.equal(h.push.sent.length, n);
    });

    test("an answer from the phone stops it", async () => {
      const { agent, device } = await critical();
      await h.post(agent, "q", {
        title: "Fail over?", priority: "critical",
        options: [{ id: "yes", label: "Yes" }, { id: "no", label: "No" }],
      });
      await h.herald.tick();
      assert.equal((await h.phoneAnswer(device, agent.name, "q", { option_id: "yes", option_label: "Yes" })).status, 200);
      await minutes(10);
      assert.equal(h.push.sent.length, 1);
    });

    test("a message from the phone stops it, and the item stays open", async () => {
      const { agent, device } = await critical();
      await h.post(agent, "m", { title: "Disk full", priority: "critical" });
      await h.herald.tick();
      const { raw } = await h.phoneItem(device, agent.name, "m");
      const messageId = "msg-" + "a".repeat(12);
      const envelope = e2e.encryptMessage(h.keys, agent.name, h.keyId(agent.name, "m"), "human", messageId, "On it");
      assert.equal((await h.req("POST", `/v1/inbox/${raw.id}/messages`, device.token, { message_id: messageId, envelope })).status, 200);
      await minutes(10);
      assert.equal(h.push.sent.filter((p) => !(p.payload.herald as any).message).length, 1);
      assert.equal((await h.req("GET", `/v1/items/${h.keyId(agent.name, "m")}`, agent.token)).body.item.state, "open");
    });

    test("a re-alert after it was seen starts a new hour", async () => {
      const { agent, device } = await critical();
      await h.post(agent, "fire", { title: "Prod is down", priority: "critical" });
      await h.herald.tick();
      const { raw } = await h.phoneItem(device, agent.name, "fire");
      await h.req("POST", `/v1/inbox/${raw.id}/seen`, device.token);
      await minutes(10);
      assert.equal(h.push.sent.length, 1);
      await h.post(agent, "fire", { title: "Prod is still down", priority: "critical" }, { realert: true });
      await h.herald.tick();
      assert.equal(h.push.sent.length, 2, "the re-alert");
      await minutes(3);
      assert.equal(h.push.sent.length, 3, "and it repeats again");
    });

    test("an agent update that re-queues a pending push keeps it seen", async () => {
      const { agent, device } = await critical();
      // Pending: due in 10 minutes. The human opens it in the list before then.
      await h.post(agent, "later", { title: "Rotate keys", priority: "critical", notify_at: new Date(h.clock.t + 10 * MIN).toISOString() });
      await h.herald.tick();
      assert.equal(h.push.sent.length, 0);
      const { raw } = await h.phoneItem(device, agent.name, "later");
      await h.req("POST", `/v1/inbox/${raw.id}/seen`, device.token);
      // A plain update re-queues the pending push: not a new alert.
      await h.post(agent, "later", { title: "Rotate keys (updated)", priority: "critical", notify_at: new Date(h.clock.t + 10 * MIN).toISOString() });
      await minutes(30);
      assert.equal(h.push.sent.length, 1, "alerts once at notify_at, no repeats");
    });

    test("an update raising the item to critical alerts and starts repeating", async () => {
      const { agent } = await critical();
      await h.post(agent, "disk", { title: "Disk at 80%", priority: "high" });
      await h.herald.tick();
      await minutes(10);
      assert.equal(h.push.sent.length, 1, "high: once");
      await h.post(agent, "disk", { title: "Disk at 99%", priority: "critical" });
      await h.herald.tick();
      assert.equal(h.push.sent.length, 2, "escalation alerts");
      await minutes(3);
      assert.equal(h.push.sent.length, 3, "and repeats");
    });

    test("an update that leaves it critical doesn't restart a seen alert", async () => {
      const { agent, device } = await critical();
      await h.post(agent, "fire", { title: "Prod is down", priority: "critical" });
      await h.herald.tick();
      const { raw } = await h.phoneItem(device, agent.name, "fire");
      await h.req("POST", `/v1/inbox/${raw.id}/seen`, device.token);
      await h.post(agent, "fire", { title: "Prod is down (details)", priority: "critical" });
      await minutes(10);
      assert.equal(h.push.sent.length, 1);
    });

    test("lowering the cap mid-alert ends the repeats", async () => {
      const { agent } = await critical();
      await h.post(agent, "fire", { title: "x", priority: "critical" });
      await h.herald.tick();
      await h.req("PATCH", "/v1/admin/agents/pager", h.admin, { priority_cap: "high" });
      await minutes(10);
      assert.equal(h.push.sent.length, 1);
    });
  });

  test("sounds: the account's choice for normal, another for urgent; low stays silent; bad values refused", async () => {
    const { agent, device } = await h.setup();
    const before = (await h.req("GET", "/v1/settings", device.token)).body;
    assert.equal(before.sound, "default");
    assert.equal(before.urgent_sound, "default");

    const r = await h.req("PATCH", "/v1/settings", device.token, { sound: "chime", urgent_sound: "alert" });
    assert.equal(r.status, 200);
    assert.equal(r.body.sound, "chime");
    assert.equal(r.body.urgent_sound, "alert");
    for (const bad of ["siren", "", null, 3, "../x"]) {
      assert.equal((await h.req("PATCH", "/v1/settings", device.token, { sound: bad })).status, 400, String(bad));
    }

    await h.post(agent, "n", { title: "normal", priority: "normal" });
    await h.herald.flush();
    await h.post(agent, "u", { title: "urgent", priority: "high" });
    await h.herald.flush();
    await h.post(agent, "l", { title: "low", priority: "low" });
    await h.herald.flush();
    assert.deepEqual(h.push.sent.map((p) => (p.payload.aps as any).sound), ["chime.caf", "alert.caf"]);

    h.clock.t += 61 * MIN; // past the agent's push budget window
    await h.req("PATCH", "/v1/settings", device.token, { sound: "none", urgent_sound: "default" });
    await h.post(agent, "n2", { title: "normal again", priority: "normal" });
    await h.herald.flush();
    await h.post(agent, "u2", { title: "urgent again", priority: "high" });
    await h.herald.flush();
    const last = h.push.sent.slice(-2).map((p) => p.payload.aps as any);
    assert.equal(last[0].sound, undefined, "none: no sound");
    assert.equal(last[1].sound, "default");
  });

  test("sounds follow the capped priority: a high item from an agent capped at normal plays the normal sound", async () => {
    const { agent, device } = await h.setup({ agent: "capped" });
    await h.req("PATCH", "/v1/settings", device.token, { sound: "chime", urgent_sound: "alert" });
    await h.req("PATCH", "/v1/settings/agents/capped", device.token, { max_priority: "normal" });
    await h.post(agent, "x", { title: "x", priority: "high" });
    await h.herald.flush();
    const aps = h.push.sent.at(-1)!.payload.aps as any;
    assert.equal(aps.sound, "chime.caf");
  });

  test("snooze ends with a push; expiry closes the item and tells the agent", async () => {
    const { agent, device } = await h.setup();
    await h.post(agent, "s", { title: "later", kind: "todo" });
    await h.post(agent, "e", { title: "soon gone", expires: new Date(NOON + 10 * MIN).toISOString() });
    await h.herald.tick();
    const sent = h.push.sent.length;
    const s = await h.phoneItem(device, agent.name, "s");
    await h.req("POST", `/v1/inbox/${s.raw.id}/snooze`, device.token, { for: "1h" });

    h.clock.t = NOON + 61 * MIN;
    await h.herald.tick();
    assert.equal(h.push.sent.length, sent + 1);
    assert.equal((await h.req("GET", `/v1/items/${h.keyId(agent.name, "s")}`, agent.token)).body.item.state, "open");
    assert.equal((await h.req("GET", `/v1/items/${h.keyId(agent.name, "e")}`, agent.token)).body.item.state, "expired");
    const types = (await h.agentEvents(agent)).map((e) => e.type);
    assert.deepEqual(types, ["snoozed", "expired"]);
  });

  test("a dead device token is cleared", async () => {
    const { agent, device } = await h.setup();
    h.push.send = async () => ({ ok: false, status: 410, reason: "Unregistered", dead: true });
    await h.post(agent, "x", { title: "x" });
    await h.herald.flush();
    const d = h.herald.db.prepare("SELECT push_token FROM devices WHERE id = ?").get(device.id) as { push_token: string | null };
    assert.equal(d.push_token, null);
  });
});

describe("push failures", () => {
  test("one failing device does not block another; it retries with backoff and eventually gives up", async () => {
    const bad = await h.setup({ agent: "a" });
    const good = await h.addPhone();
    const delivered: string[] = [];
    let attemptsOnBad = 0;
    h.push.send = async (target: PushTarget) => {
      if (target.token === bad.pushToken) {
        attemptsOnBad++;
        throw new Error("connect ETIMEDOUT");
      }
      delivered.push(target.token);
      return { ok: true, status: 200, id: "x" };
    };
    await h.post(bad.agent, "x", { title: "x" });
    await h.herald.flush();
    assert.ok(delivered.includes(good.pushToken), "the healthy device got its push");
    assert.equal(attemptsOnBad, 1);
    await h.herald.tick();
    assert.equal(attemptsOnBad, 1, "not retried before the backoff");
    for (let i = 0; i < 20; i++) {
      h.clock.t += 11 * MIN;
      await h.herald.tick();
    }
    assert.equal(attemptsOnBad, 10);
    const row = h.herald.db.prepare("SELECT cancelled_at, error FROM pushes WHERE device_id = ?").get(bad.device.id) as {
      cancelled_at: number | null;
      error: string;
    };
    assert.ok(row.cancelled_at);
    assert.match(row.error, /gave up after 10 attempts/);
  });

  test("a 403 (credentials refused) holds pushes, surfaces in /healthz, and recovers", async () => {
    const { agent } = await h.setup();
    let refuse = true;
    const sent: string[] = [];
    h.push.send = async () => {
      if (refuse) return { ok: false, status: 403, reason: "TopicDisallowed" };
      sent.push("ok");
      return { ok: true, status: 200 };
    };
    await h.post(agent, "x", { title: "x" });
    await h.herald.flush();
    let health = await fetch(`${h.base}/healthz`);
    assert.equal(health.status, 503);
    assert.equal((await health.json()).push_errors.sandbox.reason, "TopicDisallowed");
    const p = h.herald.db.prepare("SELECT sent_at, cancelled_at FROM pushes").get() as { sent_at: number | null; cancelled_at: number | null };
    assert.equal(p.sent_at, null, "not counted as sent");
    assert.equal(p.cancelled_at, null, "not dropped");
    for (let i = 0; i < 15; i++) {
      h.clock.t += 11 * MIN;
      await h.herald.tick();
    }
    refuse = false;
    h.clock.t += 11 * MIN;
    await h.herald.tick();
    assert.equal(sent.length, 1);
    health = await fetch(`${h.base}/healthz`);
    assert.equal(health.status, 200);
  });
});

describe("widget pushes", () => {
  const widgetPushes = () => h.push.sent.filter((s) => s.headers.kind === "widgets");

  test("any change to the items, low ones too, tells the widgets to fetch again; at most once a minute", async () => {
    const { agent, device } = await h.setup();
    const widgetToken = "ab".repeat(32);
    assert.equal((await h.req("PATCH", "/v1/devices/me", device.token, { widget_token: widgetToken })).status, 200);
    await h.herald.tick(); // the first look only records the state
    assert.equal(widgetPushes().length, 0);

    await h.post(agent, "fyi", { title: "Quiet note", priority: "low" });
    await h.herald.tick();
    assert.equal(widgetPushes().length, 1, "a low item sends no alert, but the widget hears of it");
    const w = widgetPushes()[0];
    assert.equal(w.target.token, widgetToken);
    assert.equal(w.target.env, "sandbox");
    assert.deepEqual(w.payload.aps, { "content-changed": true });

    h.clock.t += 10_000;
    await h.post(agent, "fyi2", { title: "Another", priority: "low" });
    await h.herald.tick();
    assert.equal(widgetPushes().length, 1, "inside the minute: waits");
    h.clock.t += 51_000;
    await h.herald.tick();
    assert.equal(widgetPushes().length, 2, "the waiting change goes when the minute is up");
    h.clock.t += 120_000;
    await h.herald.tick();
    assert.equal(widgetPushes().length, 2, "nothing changed: nothing sent");
  });

  test("a scheduled item coming due counts as a change; a device without a widget token gets none", async () => {
    const { agent, device } = await h.setup();
    await h.addPhone(); // no widget token
    await h.req("PATCH", "/v1/devices/me", device.token, { widget_token: "cd".repeat(32) });
    await h.post(agent, "later", { title: "Later", priority: "low", notify_at: new Date(h.clock.t + 30 * MIN).toISOString() });
    await h.herald.tick();
    h.clock.t += 5 * MIN;
    await h.herald.tick();
    const before = widgetPushes().length;
    h.clock.t += 26 * MIN;
    await h.herald.tick();
    assert.equal(widgetPushes().length, before + 1);
    assert.ok(widgetPushes().every((s) => s.target.token === "cd".repeat(32)));
  });

  test("widget_token must be hex; null clears it", async () => {
    const { device } = await h.setup();
    assert.equal((await h.req("PATCH", "/v1/devices/me", device.token, { widget_token: "nope" })).status, 400);
    const me = await h.req("PATCH", "/v1/devices/me", device.token, { widget_token: "ef".repeat(32) });
    assert.equal(me.status, 200);
    assert.equal(JSON.stringify(me.body).includes('"widgets":true'), true);
    const cleared = await h.req("PATCH", "/v1/devices/me", device.token, { widget_token: null });
    assert.equal(JSON.stringify(cleared.body).includes('"widgets":false'), true);
  });
});

describe("seen", () => {
  test("opening an item sets seen_at for devices, not agents, and doesn't move updated_at", async () => {
    const { agent, device } = await h.setup();
    await h.post(agent, "q", { title: "Look" });
    const before = (await h.req("GET", "/v1/inbox", device.token)).body.items[0];
    assert.equal(before.seen_at, null);
    h.clock.t += 60_000;
    assert.equal((await h.req("POST", `/v1/inbox/${before.id}/seen`, device.token, { updated_at: before.updated_at })).status, 200);
    const after = (await h.req("GET", "/v1/inbox", device.token)).body.items[0];
    assert.equal(after.seen_at, new Date(h.clock.t).toISOString());
    assert.equal(after.updated_at, before.updated_at);
    const own = await h.req("GET", `/v1/items/${h.keyId(agent.name, "q")}`, agent.token);
    assert.equal(JSON.stringify(own.body).includes("seen_at"), false);
  });
});

describe("widget token rejections", () => {
  test("a widget token APNs refuses is kept until five refusals in a row", async () => {
    const { agent, device } = await h.setup();
    await h.req("PATCH", "/v1/devices/me", device.token, { widget_token: "aa".repeat(32) });
    const send = h.push.send.bind(h.push);
    let widgetCalls = 0;
    h.push.send = async (target, payload, headers) => {
      if (headers.kind !== "widgets") return send(target, payload, headers);
      widgetCalls++;
      return { ok: false, status: 400, reason: "BadDeviceToken", dead: true };
    };
    const token = () => (h.herald.db.prepare(`SELECT widget_token FROM devices WHERE id = ?`).get(device.id) as any).widget_token;
    await h.herald.tick();
    for (let i = 1; i <= 5; i++) {
      await h.post(agent, `k${i}`, { title: `n${i}`, priority: "low" });
      h.clock.t += 61_000;
      await h.herald.tick();
      await new Promise((r) => setImmediate(r)); // the push isn't awaited by tick
      assert.equal(widgetCalls, i);
      assert.equal(token(), i < 5 ? "aa".repeat(32) : null, `after ${i} refusals`);
    }
  });
});

describe("summaries", () => {
  test("a held reply is marked as one in the summary, so the app keeps it until it's read", async () => {
    const { agent } = await h.setup();
    await h.post(agent, "done-already", { title: "Earlier" });
    await h.herald.flush();
    const sentBefore = h.push.sent.length;
    h.clock.t = at("2026-12-07T23:00:00Z");
    await h.post(agent, "n1", { title: "one" });
    const kid = h.keyId(agent.name, "done-already");
    const messageId = crypto.randomBytes(12).toString("base64url");
    const envelope = e2e.encryptMessage(h.keys, agent.name, kid, "agent", messageId, "a reply");
    assert.equal((await h.req("POST", `/v1/items/${kid}/messages`, agent.token, { message_id: messageId, envelope })).status, 200);
    h.clock.t = at("2026-12-08T07:30:05Z");
    await h.herald.tick();
    const summary = h.push.sent.slice(sentBefore).find((s) => (s.payload.herald as any).summary);
    assert.ok(summary, "the held item and reply arrive as one summary");
    const items = (summary!.payload.herald as any).items as { id: number; reply?: boolean }[];
    assert.deepEqual(items.map((i) => !!i.reply).sort(), [false, true]);
  });
});

describe("seen, unchanged", () => {
  test("seeing an item again without a change since leaves seen_at alone", async () => {
    const { agent, device } = await h.setup();
    await h.post(agent, "q", { title: "Look" });
    const { id, updated_at } = (await h.req("GET", "/v1/inbox", device.token)).body.items[0];
    h.clock.t += 60_000;
    await h.req("POST", `/v1/inbox/${id}/seen`, device.token, { updated_at });
    const first = (await h.req("GET", "/v1/inbox", device.token)).body.items[0].seen_at;
    assert.ok(first);
    h.clock.t += 60_000;
    await h.req("POST", `/v1/inbox/${id}/seen`, device.token, { updated_at });
    assert.equal((await h.req("GET", "/v1/inbox", device.token)).body.items[0].seen_at, first);
  });
});

describe("seen, stale view", () => {
  test("seen for an older version, or without one, leaves seen_at alone (but still ends a critical alert)", async () => {
    const { agent, device } = await h.setup();
    await h.post(agent, "q", { title: "Look" });
    const shown = (await h.req("GET", "/v1/inbox", device.token)).body.items[0];
    h.clock.t += 60_000;
    await h.post(agent, "q", { title: "Look again" }); // changed after the screen was drawn
    await h.req("POST", `/v1/inbox/${shown.id}/seen`, device.token, { updated_at: shown.updated_at });
    assert.equal((await h.req("GET", "/v1/inbox", device.token)).body.items[0].seen_at, null);
    await h.req("POST", `/v1/inbox/${shown.id}/seen`, device.token, {});
    assert.equal((await h.req("GET", "/v1/inbox", device.token)).body.items[0].seen_at, null);
  });
});

describe("seen, the human's own actions", () => {
  const inboxItem = async (device: { token: string }) => (await h.req("GET", "/v1/inbox", device.token)).body.items[0];
  const seenAsItIs = (item: any) => item.seen_at !== null && Date.parse(item.seen_at) >= Date.parse(item.updated_at);
  const humanMessage = async (device: { token: string }, agent: string, key: string, id: number, updatedAt?: string) => {
    const messageId = "msg-" + crypto.randomUUID();
    const envelope = e2e.encryptMessage(h.keys, agent, h.keyId(agent, key), "human", messageId, "On it");
    const body: Record<string, unknown> = { message_id: messageId, envelope };
    if (updatedAt) body.updated_at = updatedAt;
    assert.equal((await h.req("POST", `/v1/inbox/${id}/messages`, device.token, body)).status, 200);
  };

  test("a message on the version shown marks it seen; without one, or on an older one, it doesn't", async () => {
    const { agent, device } = await h.setup();
    await h.post(agent, "m", { title: "Look" });
    let item = await inboxItem(device);
    h.clock.t += 60_000;
    await humanMessage(device, agent.name, "m", item.id); // a lock-screen reply: no version
    item = await inboxItem(device);
    assert.equal(item.seen_at, null);
    const stale = item.updated_at;
    h.clock.t += 60_000;
    await h.post(agent, "m", { title: "Look again" }); // changed since
    h.clock.t += 60_000;
    await humanMessage(device, agent.name, "m", item.id, stale);
    assert.equal((await inboxItem(device)).seen_at, null, "an unread change stays unread");
    const current = (await inboxItem(device)).updated_at;
    h.clock.t += 60_000;
    await humanMessage(device, agent.name, "m", item.id, current);
    assert.ok(seenAsItIs(await inboxItem(device)));
  });

  test("an answer on the version shown marks it seen; without one it doesn't", async () => {
    const { agent, device } = await h.setup();
    await h.post(agent, "q", { title: "Ship it?", options: [{ id: "yes", label: "Yes" }, { id: "no", label: "No" }] });
    h.clock.t += 60_000;
    assert.equal((await h.phoneAnswer(device, agent.name, "q", { option_id: "yes", option_label: "Yes" })).status, 200);
    assert.equal((await inboxItem(device)).seen_at, null);

    await h.post(agent, "q2", { title: "And this?", options: [{ id: "yes", label: "Yes" }, { id: "no", label: "No" }] });
    const shown = await h.phoneItem(device, agent.name, "q2");
    h.clock.t += 60_000;
    const r = await h.phoneAnswer(device, agent.name, "q2", { option_id: "yes", option_label: "Yes" },
      { shown, updatedAt: shown.raw.updated_at });
    assert.equal(r.status, 200);
    const item = (await h.req("GET", "/v1/inbox", device.token)).body.items.find((i: any) => i.id === shown.raw.id);
    assert.ok(seenAsItIs(item));
  });

  test("dismiss marks it seen, with no version needed", async () => {
    const { agent, device } = await h.setup();
    await h.post(agent, "n", { title: "FYI", kind: "notice" });
    const { id } = await inboxItem(device);
    h.clock.t += 60_000;
    assert.equal((await h.req("POST", `/v1/inbox/${id}/dismiss`, device.token, {})).status, 200);
    assert.ok(seenAsItIs(await inboxItem(device)));
  });

  test("an action or an undo from a device marks the item seen as it now is", async () => {
    const { agent, device } = await h.setup();
    await h.post(agent, "q", { title: "Look" });
    const { id } = (await h.req("GET", "/v1/inbox", device.token)).body.items[0];
    const seenNow = async () => {
      const item = (await h.req("GET", "/v1/inbox", device.token)).body.items[0];
      assert.ok(item.seen_at, "seen_at set");
      assert.ok(Date.parse(item.seen_at) >= Date.parse(item.updated_at), "seen at or after the last change");
    };
    h.clock.t += 60_000;
    assert.equal((await h.req("POST", `/v1/inbox/${id}/snooze`, device.token, { for: "2h" })).status, 200);
    await seenNow();
    h.clock.t += 60_000;
    assert.equal((await h.req("POST", `/v1/inbox/${id}/undo`, device.token, {})).status, 200);
    await seenNow();
    h.clock.t += 60_000;
    assert.equal((await h.req("POST", `/v1/inbox/${id}/done`, device.token, {})).status, 200);
    await seenNow();
  });
});

describe("widget pushes, failed flush", () => {
  test("the widgets still hear of a change when the alert flush throws", async () => {
    const { agent, device } = await h.setup();
    assert.equal((await h.req("PATCH", "/v1/devices/me", device.token, { widget_token: "cd".repeat(32) })).status, 200);
    await h.herald.tick();
    await h.post(agent, "fyi", { title: "Quiet note", priority: "low" });
    const herald = h.herald as unknown as { flush: () => Promise<void> };
    const flush = herald.flush;
    herald.flush = async () => {
      throw new Error("flush broke");
    };
    try {
      await assert.rejects(h.herald.tick(), /flush broke/);
    } finally {
      herald.flush = flush;
    }
    assert.equal(h.push.sent.filter((s) => s.headers.kind === "widgets").length, 1);
  });

  test("a widget failure doesn't replace the flush's error", async () => {
    await h.setup();
    const herald = h.herald as unknown as { flush: () => Promise<void>; pokeWidgets: () => Promise<void> };
    const { flush, pokeWidgets } = herald;
    herald.flush = async () => {
      throw new Error("flush broke");
    };
    herald.pokeWidgets = async () => {
      throw new Error("widgets broke");
    };
    const quiet = console.error;
    console.error = () => {};
    try {
      await assert.rejects(h.herald.tick(), /flush broke/);
    } finally {
      Object.assign(herald, { flush, pokeWidgets });
      console.error = quiet;
    }
  });
});
