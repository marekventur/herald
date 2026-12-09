// The encryption construction (cli/e2e.mjs) on its own.
import assert from "node:assert/strict";
import crypto from "node:crypto";
import { describe, test } from "node:test";
import * as e2e from "../cli/e2e.mjs";

const key = Buffer.alloc(32, 7);
const keys = e2e.deriveKeys(key);

describe("keys", () => {
  test("derivation is deterministic, and the fingerprint is human-comparable", () => {
    assert.deepEqual(e2e.deriveKeys(Buffer.alloc(32, 7)), keys);
    assert.match(keys.fingerprint, /^[0-9A-F]{4}(-[0-9A-F]{4}){3}$/);
    assert.equal(keys.kid, keys.fingerprint.replace(/-/g, "").slice(0, 8).toLowerCase());
    assert.notDeepEqual(keys.enc, keys.mac);
  });
  test("keys round-trip through their text form", () => {
    assert.deepEqual(e2e.decodeKey(e2e.encodeKey(key)), key);
    assert.throws(() => e2e.decodeKey("short"), /32 bytes/);
  });
});

describe("envelopes", () => {
  const aad = e2e.aad.item("hos", "AAAAAAAAAAAAAAAAAAAAAA");
  test("round-trip", () => {
    const env = e2e.seal(keys, aad, { title: "Hi" });
    assert.match(env, e2e.ENVELOPE_RE);
    assert.deepEqual(e2e.open(keys, aad, env), { title: "Hi" });
  });
  test("an envelope moved to another item, agent or role fails", () => {
    const env = e2e.seal(keys, aad, { title: "Hi" });
    assert.throws(() => e2e.open(keys, e2e.aad.item("hos", "BBBBBBBBBBBBBBBBBBBBBB"), env), /authentication/);
    assert.throws(() => e2e.open(keys, e2e.aad.item("health", "AAAAAAAAAAAAAAAAAAAAAA"), env), /authentication/);
    assert.throws(() => e2e.open(keys, e2e.aad.answer("hos", "AAAAAAAAAAAAAAAAAAAAAA"), env), /authentication/);
  });
  test("tampering fails; the wrong key says so", () => {
    const env = e2e.seal(keys, aad, { title: "Hi" });
    const flipped = env.slice(0, -2) + (env.at(-2) === "A" ? "B" : "A") + env.at(-1);
    assert.throws(() => e2e.open(keys, aad, flipped), /authentication/);
    const other = e2e.deriveKeys(crypto.randomBytes(32));
    assert.throws(() => e2e.open(other, aad, env), (err: e2e.E2EError) => err.code === "key_mismatch");
    // ...but a keyring holding the previous key still opens it (after a rotation).
    assert.deepEqual(e2e.openAny([other, keys], aad, env), { title: "Hi" });
  });
  test("layout is nonce | ciphertext | tag (CryptoKit's combined form)", () => {
    const nonce = Buffer.alloc(12, 1);
    const env = e2e.seal(keys, aad, "x", nonce);
    const raw = Buffer.from(env.split(".")[2], "base64url");
    assert.deepEqual(raw.subarray(0, 12), nonce);
    assert.equal(raw.length, 12 + Buffer.byteLength(JSON.stringify("x")) + 16);
  });
});

describe("items", () => {
  const content = e2e.validateContent("deploy-41", {
    title: "Deploy build 41?",
    body: "Release notes…",
    options: [{ id: "yes", label: "Yes" }, { id: "no", label: "No" }],
  });
  test("the server-visible parts reveal nothing; the version id is inside the ciphertext too", () => {
    const s = e2e.encryptItem(keys, "hos", content);
    assert.equal(s.key_id, e2e.keyId(keys, "hos", "deploy-41"));
    assert.ok(!JSON.stringify(s).includes("Deploy"));
    assert.ok(!JSON.stringify(s).includes("deploy-41"));
    const item = e2e.open(keys, e2e.aad.item("hos", s.key_id), s.envelope);
    const preview = e2e.open(keys, e2e.aad.preview("hos", s.key_id), s.preview!);
    assert.equal(item.mac, s.content_mac);
    assert.equal(preview.mac, s.content_mac);
    assert.equal(preview.title, "Deploy build 41?");
  });
  test("content_mac changes with any content change, and only then", () => {
    const again = e2e.validateContent("deploy-41", { ...content, options: content.options });
    assert.equal(e2e.contentMac(keys, again), e2e.contentMac(keys, content));
    const v42 = e2e.validateContent("deploy-41", { ...content, title: "Deploy build 42?" });
    assert.notEqual(e2e.contentMac(keys, v42), e2e.contentMac(keys, content));
    const louder = e2e.validateContent("deploy-41", { ...content, priority: "high" });
    assert.notEqual(e2e.contentMac(keys, louder), e2e.contentMac(keys, content));
  });
  test("ask (security review M5): a new asking of identical content has a new mac; no ask keeps the old mac", () => {
    const a1 = { ...content, ask: e2e.newAsk() };
    const a2 = { ...content, ask: e2e.newAsk() };
    assert.notEqual(a1.ask, a2.ask);
    assert.notEqual(e2e.contentMac(keys, a1), e2e.contentMac(keys, a2));
    assert.notEqual(e2e.contentMac(keys, a1), e2e.contentMac(keys, content));
    assert.equal(e2e.canonicalContent(content).includes("ask"), false, "items without ask keep their mac");
    const s = e2e.encryptItem(keys, "hos", a1);
    const item = e2e.open(keys, e2e.aad.item("hos", s.key_id), s.envelope);
    assert.equal(item.ask, a1.ask, "sealed in the item");
    assert.equal(item.mac, e2e.contentMac(keys, a1));
  });
  test("the preview always fits a push", () => {
    const huge = e2e.validateContent("k", {
      title: "😀".repeat(100), // 200 UTF-16 units, the maximum
      body: "😀".repeat(5000),
      options: [1, 2, 3, 4].map((i) => ({ id: `o${i}`, label: "😀".repeat(20) })),
    });
    const s = e2e.encryptItem(keys, "hos", huge);
    assert.ok(s.preview === null || s.preview.length <= e2e.PREVIEW_MAX);
  });
  test("content is validated on the client, since the server can't", () => {
    assert.throws(() => e2e.validateContent("k", {}), /title is required/);
    assert.throws(() => e2e.validateContent("bad key!", { title: "x" }), /key must be/);
    assert.throws(() => e2e.validateContent("k", { title: "x", options: [{ id: "a", label: "A" }] }), /2-4 options/);
    // …but one option is fine beside a free-text answer, and none at all with allow_text alone.
    assert.equal(e2e.validateContent("k", { title: "x", options: [{ id: "a", label: "Use these" }], allow_text: true }).options?.length, 1);
    assert.equal(e2e.validateContent("k", { title: "x", allow_text: true }).kind, "question");
    assert.throws(() => e2e.validateContent("k", { title: "x", links: [{ label: "x", url: "javascript:alert(1)" }] }), /scheme/);
  });
});

describe("stale check (fail-safe)", () => {
  const v41 = "AAAAAAAAAAAAAAAAAAAAAA";
  const v42 = "BBBBBBBBBBBBBBBBBBBBBB";
  test("current only when everything the CLI knows agrees", () => {
    assert.equal(e2e.judgeStale({ server: false, shown: v42, local: v42, sealed: v42 }), null);
    assert.equal(e2e.judgeStale({ server: false, shown: v42, local: v42, sealed: null }), null, "item content deleted");
    assert.equal(e2e.judgeStale({ server: false, shown: v42, local: null, sealed: v42 }), null, "state file lost");
  });
  test("anything it can't tell is stale, with a reason", () => {
    assert.equal(e2e.judgeStale({ server: true, shown: v42, local: v42, sealed: v42 }), "server_flagged");
    assert.equal(e2e.judgeStale({ server: false, shown: null, local: v42, sealed: v42 }), "no_shown_version");
    assert.equal(e2e.judgeStale({ server: false, shown: v41, local: v41, sealed: v41, pending: true }), "pending_version", "a new asking is unconfirmed");
    assert.equal(e2e.judgeStale({ server: false, shown: v42, local: null, sealed: null }), "unknown_current_version");
    assert.equal(e2e.judgeStale({ server: false, shown: v41, local: v41, sealed: v42 }), "conflicting_versions");
    assert.equal(e2e.judgeStale({ server: false, shown: v41, local: v42, sealed: v42 }), "older_version");
    assert.equal(e2e.judgeStale({ server: false, shown: v41, local: null, sealed: v42 }), "older_version");
  });
});
