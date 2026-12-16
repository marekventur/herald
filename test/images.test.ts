import assert from "node:assert/strict";
import crypto from "node:crypto";
import { afterEach, beforeEach, describe, test } from "node:test";
import * as e2e from "../packages/client/e2e.mjs";
import { harness, type Harness } from "./helpers.ts";

let h: Harness;
beforeEach(async () => (h = await harness()));
afterEach(async () => h.close());

/** A PNG header (all the sniffer reads) followed by `size` bytes of noise. */
function png(w: number, hgt: number, size = 200): Buffer {
  const head = Buffer.alloc(24);
  head.writeUInt32BE(0x89504e47, 0);
  head.writeUInt32BE(0x0d0a1a0a, 4);
  head.writeUInt32BE(13, 8);
  head.write("IHDR", 12, "ascii");
  head.writeUInt32BE(w, 16);
  head.writeUInt32BE(hgt, 20);
  return Buffer.concat([head, crypto.randomBytes(size)]);
}

/** SOI, an APP0 segment, then SOF0 with height/width. */
function jpeg(w: number, hgt: number): Buffer {
  const app0 = Buffer.from([0xff, 0xe0, 0x00, 0x04, 0x00, 0x00]);
  const sof = Buffer.from([0xff, 0xc0, 0x00, 0x0b, 0x08, hgt >> 8, hgt & 255, w >> 8, w & 255, 0x01, 0x01, 0x11, 0x00]);
  return Buffer.concat([Buffer.from([0xff, 0xd8]), app0, sof, crypto.randomBytes(100)]);
}

/** The inbox leaves previews out; the single item has it. */
async function previewOf(phone: { token: string }, itemId: number) {
  return (await h.req("GET", `/v1/inbox/${itemId}`, phone.token)).body.item.preview;
}

async function fetchImage(phone: { token: string }, itemId: number, imageId: string) {
  return h.req("GET", `/v1/inbox/${itemId}/images/${imageId}`, phone.token);
}

describe("images", () => {
  test("sniffing: PNG and JPEG with their size; anything else is refused", () => {
    assert.deepEqual(e2e.sniffImage(png(640, 480)), { mime: "image/png", w: 640, h: 480 });
    assert.deepEqual(e2e.sniffImage(jpeg(1024, 768)), { mime: "image/jpeg", w: 1024, h: 768 });
    assert.equal(e2e.sniffImage(Buffer.from("GIF89a....")), null);
    assert.throws(() => e2e.validateContent("k", { title: "t", images: [{ data: Buffer.from("not an image") }] }), /PNG or JPEG/);
    assert.throws(
      () => e2e.validateContent("k", { title: "t", images: [{ data: png(1, 1, e2e.IMAGE_MAX_BYTES) }] }),
      /limit is 1024 KB/
    );
    assert.throws(() => e2e.validateContent("k", { title: "t", images: Array(5).fill({ data: png(1, 1) }) }), /at most 4/);
  });

  test("content without images keeps its mac (old items stay current)", () => {
    const a = e2e.validateContent("k", { title: "t" });
    const b = e2e.validateContent("k", { title: "t", images: [] });
    assert.equal(e2e.contentMac(h.keys, a), e2e.contentMac(h.keys, b));
  });

  test("post with images: the phone lists, fetches and verifies them; the server sees only ciphertext", async () => {
    const { agent, device } = await h.setup({ agent: "reports" });
    const chart = png(800, 400, 900_000); // near the 1 MB cap, through the real body limit
    const photo = jpeg(320, 240);
    const r = await h.post(agent, "weekly", {
      title: "Weekly signups",
      images: [{ data: chart, alt: "Signups per day" }, { data: photo }],
    });
    assert.equal(r.status, 201, JSON.stringify(r.body));

    const { raw, content } = await h.phoneItem(device, "reports", "weekly");
    assert.equal(content.images.length, 2);
    assert.deepEqual(
      content.images.map((i: any) => [i.mime, i.w, i.h, i.alt]),
      [["image/png", 800, 400, "Signups per day"], ["image/jpeg", 320, 240, null]]
    );
    for (const [i, original] of [chart, photo].entries()) {
      const meta = content.images[i];
      const got = await fetchImage(device, raw.id, meta.id);
      assert.equal(got.status, 200);
      assert.ok(!got.body.envelope.includes(original.subarray(30, 60).toString("base64url")), "ciphertext only");
      const plain = e2e.openBytes(h.keys, e2e.aad.image("reports", raw.key_id, meta.id), got.body.envelope);
      assert.ok(plain.equals(original));
      assert.equal(crypto.createHash("sha256").update(plain).digest("base64url"), meta.sha256);
    }

    // An image moved to another item fails authentication (the AAD binds it to its item).
    await h.post(agent, "other", { title: "Other" });
    const other = await h.phoneItem(device, "reports", "other");
    const env = (await fetchImage(device, raw.id, content.images[0].id)).body.envelope;
    assert.throws(() => e2e.openBytes(h.keys, e2e.aad.image("reports", other.raw.key_id, content.images[0].id), env), /authentication/);

    // The preview carries the first image, for the notification.
    const preview = e2e.open(h.keys, e2e.aad.preview("reports", raw.key_id), await previewOf(device, raw.id));
    assert.equal(preview.image.id, content.images[0].id);
  });

  test("an update replaces the image set; delete and private items behave", async () => {
    const { agent, device } = await h.setup({ agent: "reports" });
    const a = png(10, 10);
    const b = png(20, 20);
    await h.post(agent, "k", { title: "Two", images: [{ data: a }, { data: b }] });
    const first = await h.phoneItem(device, "reports", "k");
    const [idA, idB] = first.content.images.map((i: any) => i.id);

    await h.post(agent, "k", { title: "Just one now", images: [{ data: a }] });
    assert.equal((await fetchImage(device, first.raw.id, idA)).status, 200);
    assert.equal((await fetchImage(device, first.raw.id, idB)).status, 404);

    await h.req("DELETE", `/v1/items/${h.keyId("reports", "k")}`, agent.token);
    assert.equal((await fetchImage(device, first.raw.id, idA)).status, 404, "deleted with the content");

    await h.post(agent, "p", { title: "Private chart", private: true, images: [{ data: a }] });
    const p = await h.phoneItem(device, "reports", "p");
    assert.equal(e2e.open(h.keys, e2e.aad.preview("reports", p.raw.key_id), await previewOf(device, p.raw.id)).image, null, "not on the lock screen");
    assert.equal(p.content.images.length, 1, "but in the app");
  });

  test("the server refuses malformed image uploads", async () => {
    const { agent } = await h.setup({ agent: "reports" });
    const content = e2e.validateContent("x", { title: "t" });
    const sealed = e2e.encryptItem(h.keys, "reports", content);
    const put = (images: unknown) =>
      h.req("PUT", `/v1/items/${sealed.key_id}`, agent.token, { envelope: sealed.envelope, content_mac: sealed.content_mac, images });
    assert.equal((await put([{ id: "short", envelope: sealed.envelope }])).status, 400);
    assert.equal((await put([{ id: "A".repeat(22), envelope: "plaintext" }])).status, 400);
    assert.equal((await put(Array(5).fill(0).map((_, i) => ({ id: String(i).padEnd(22, "A"), envelope: sealed.envelope })))).status, 400);
  });
});
