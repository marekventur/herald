// Herald's end-to-end encryption, agent side. Dependency-free (Node >= 22).
//
// The server never sees the account key and never runs this code. The iOS app
// implements the same construction with CryptoKit (HeraldCore); the two are
// kept in step by shared test vectors. See docs/security.md.
//
//   account key K (32 bytes)
//   ├─ HKDF-SHA256(K, salt = none, info = "herald/v1/enc")          → AES-256-GCM key
//   ├─ HKDF-SHA256(K, salt = none, info = "herald/v1/mac")          → HMAC-SHA256 key
//   └─ HKDF-SHA256(K, salt = none, info = "herald/v1/fingerprint")  → 8 bytes, shown to humans;
//                                                                     the first 4 (hex) tag envelopes
//
//   envelope = "hv1." + kid + "." + base64url(nonce[12] | ciphertext | tag[16])
//   (nonce | ciphertext | tag is CryptoKit's AES.GCM.SealedBox.combined layout)
//
// Every envelope is bound to its place by additional authenticated data, so the
// server cannot move one between agents, items or roles:
//   item     "herald/item/v1|<agent>|<key_id>"
//   preview  "herald/preview/v1|<agent>|<key_id>"
//   answer   "herald/answer/v1|<agent>|<key_id>"
//   image    "herald/image/v1|<agent>|<key_id>|<image_id>"
//   message  "herald/message/v1|<agent>|<key_id>|<sender>|<message_id>"   sender: human | agent

import crypto from "node:crypto";
import { checkWidget } from "./widget.mjs";

export const ENVELOPE_RE = /^hv1\.[0-9a-f]{8}\.[A-Za-z0-9_-]{40,}$/;

export class E2EError extends Error {
  constructor(code, message) {
    super(message);
    this.code = code; // "key_mismatch" | "bad_envelope" | "invalid"
  }
}

// ---------------------------------------------------------------- keys

export function newAccountKey() {
  return crypto.randomBytes(32);
}

export function encodeKey(key) {
  return Buffer.from(key).toString("base64url");
}

export function decodeKey(text) {
  const key = Buffer.from(String(text).trim(), "base64url");
  if (key.length !== 32) throw new E2EError("invalid", "the account key must be 32 bytes, base64url-encoded");
  return key;
}

/** Subkeys and the fingerprint of an account key. */
export function deriveKeys(key) {
  if (!Buffer.isBuffer(key) || key.length !== 32) throw new E2EError("invalid", "the account key must be 32 bytes");
  const sub = (info, length) => Buffer.from(crypto.hkdfSync("sha256", key, Buffer.alloc(0), Buffer.from(info), length));
  const fp = sub("herald/v1/fingerprint", 8);
  return {
    enc: sub("herald/v1/enc", 32),
    mac: sub("herald/v1/mac", 32),
    /** Tags every envelope, so a wrong key is reported as such. Not secret. */
    kid: fp.subarray(0, 4).toString("hex"),
    /** For humans to compare between terminal and phone: "4F2A-91C3-0B7E-55D1". Not secret. */
    fingerprint: fp.toString("hex").toUpperCase().match(/.{4}/g).join("-"),
  };
}

/**
 * An agent's own key, derived from the account key: give an app this instead of the account key, and it can read
 * and write only its own agent's items. Phones and the CLI derive it themselves from the account key, and tell it
 * apart by its kid. Rotating the account key changes every agent key.
 */
export function agentKey(accountKey, agent) {
  if (!Buffer.isBuffer(accountKey) || accountKey.length !== 32) throw new E2EError("invalid", "the account key must be 32 bytes");
  if (typeof agent !== "string" || !/^[a-z0-9][a-z0-9-]{0,47}$/.test(agent)) throw new E2EError("invalid", "not an agent name");
  return Buffer.from(crypto.hkdfSync("sha256", accountKey, Buffer.alloc(0), Buffer.from(`herald/v1/agent|${agent}`), 32));
}

// ---------------------------------------------------------------- envelopes

export const aad = {
  item: (agent, keyId) => `herald/item/v1|${agent}|${keyId}`,
  preview: (agent, keyId) => `herald/preview/v1|${agent}|${keyId}`,
  answer: (agent, keyId) => `herald/answer/v1|${agent}|${keyId}`,
  image: (agent, keyId, imageId) => `herald/image/v1|${agent}|${keyId}|${imageId}`,
  message: (agent, keyId, sender, messageId) => `herald/message/v1|${agent}|${keyId}|${sender}|${messageId}`,
};

/** Longest message text, in characters. */
export const MESSAGE_MAX_CHARS = 8000;

/**
 * A message under an item, from either side: { v: 1, text, at }. The sender
 * and the sender's message_id are bound in the AAD, so the server can neither
 * swap who said it nor replay it as another message.
 */
export function encryptMessage(keys, agent, kid, sender, messageId, text, nonce) {
  if (sender !== "human" && sender !== "agent") throw new E2EError("invalid", "sender must be human or agent");
  if (typeof text !== "string" || !text.trim()) throw new E2EError("invalid", "a message needs text");
  if ([...text].length > MESSAGE_MAX_CHARS) throw new E2EError("invalid", `a message is at most ${MESSAGE_MAX_CHARS} characters`);
  return seal(keys, aad.message(agent, kid, sender, messageId), { v: 1, text, at: new Date().toISOString() }, nonce);
}

/** Encrypt a JSON value. `nonce` is for test vectors only. */
export function seal(keys, additionalData, value, nonce = crypto.randomBytes(12)) {
  const cipher = crypto.createCipheriv("aes-256-gcm", keys.enc, nonce);
  cipher.setAAD(Buffer.from(additionalData, "utf8"));
  const ct = Buffer.concat([cipher.update(JSON.stringify(value), "utf8"), cipher.final()]);
  return `hv1.${keys.kid}.` + Buffer.concat([nonce, ct, cipher.getAuthTag()]).toString("base64url");
}

/** Encrypt raw bytes (an image); same envelope format as seal(). `nonce` is for test vectors only. */
export function sealBytes(keys, additionalData, bytes, nonce = crypto.randomBytes(12)) {
  const cipher = crypto.createCipheriv("aes-256-gcm", keys.enc, nonce);
  cipher.setAAD(Buffer.from(additionalData, "utf8"));
  const ct = Buffer.concat([cipher.update(bytes), cipher.final()]);
  return `hv1.${keys.kid}.` + Buffer.concat([nonce, ct, cipher.getAuthTag()]).toString("base64url");
}

/** Envelope's key tag, without decrypting. */
export function envelopeKid(envelope) {
  const m = /^hv1\.([0-9a-f]{8})\./.exec(String(envelope));
  return m ? m[1] : null;
}

export function open(keys, additionalData, envelope) {
  return JSON.parse(openBytes(keys, additionalData, envelope).toString("utf8"));
}

export function openBytes(keys, additionalData, envelope) {
  if (typeof envelope !== "string" || !ENVELOPE_RE.test(envelope)) throw new E2EError("bad_envelope", "not a Herald envelope");
  const kid = envelopeKid(envelope);
  if (kid !== keys.kid) {
    throw new E2EError("key_mismatch", `encrypted with key ${kid}, but this key is ${keys.kid}`);
  }
  const raw = Buffer.from(envelope.slice(13), "base64url");
  if (raw.length < 12 + 16) throw new E2EError("bad_envelope", "envelope too short");
  const decipher = crypto.createDecipheriv("aes-256-gcm", keys.enc, raw.subarray(0, 12));
  decipher.setAAD(Buffer.from(additionalData, "utf8"));
  decipher.setAuthTag(raw.subarray(raw.length - 16));
  let plain;
  try {
    plain = Buffer.concat([decipher.update(raw.subarray(12, raw.length - 16)), decipher.final()]);
  } catch {
    throw new E2EError("bad_envelope", "envelope failed authentication (tampered, or moved from another item)");
  }
  return plain;
}

/** Open with whichever of several keys (current, previous) tagged it. */
export function openAny(keyring, additionalData, envelope) {
  const kid = envelopeKid(envelope);
  const keys = keyring.find((k) => k.kid === kid);
  if (!keys) throw new E2EError("key_mismatch", `encrypted with key ${kid}, which this machine does not have`);
  return open(keys, additionalData, envelope);
}

function hmac16(keys, text) {
  return crypto.createHmac("sha256", keys.mac).update(text, "utf8").digest().subarray(0, 16).toString("base64url");
}

/** What the server knows an item by, instead of its key. */
export function keyId(keys, agent, key) {
  return hmac16(keys, `key\0${agent}\0${key}`);
}

/** What the server stores an image under: keyed, so it reveals nothing about the image. */
export function imageId(keys, sha256) {
  return hmac16(keys, `image\0${sha256}`);
}

/** Identifies one version of an item's content, without revealing it. */
export function contentMac(keys, content) {
  return hmac16(keys, `content\0${canonicalContent(content)}`);
}

// ---------------------------------------------------------------- content

export const KINDS = ["notice", "todo", "question", "status"];

/** The JSON of a status widget tree, at most. */
export const WIDGET_MAX = 100_000;
export const PRIORITIES = ["low", "normal", "high", "critical"];
const KEY_RE = /^[A-Za-z0-9._:@-]{1,128}$/;
const OPTION_ID_RE = /^[A-Za-z0-9_-]{1,32}$/;
// The app opens only these (security review M1; docs/security.md). http: is refused here so an agent
// learns at post time rather than posting a link that does nothing.
const LINK_SCHEMES = ["https:", "mailto:", "message:"];
export const MAX_IMAGES = 4;
export const IMAGE_MAX_BYTES = 1024 * 1024;

/** PNG or JPEG, with its pixel size, from the file's own header. */
export function sniffImage(data) {
  if (data.length >= 24 && data.readUInt32BE(0) === 0x89504e47 && data.readUInt32BE(4) === 0x0d0a1a0a) {
    return { mime: "image/png", w: data.readUInt32BE(16), h: data.readUInt32BE(20) };
  }
  if (data.length >= 4 && data[0] === 0xff && data[1] === 0xd8) {
    let i = 2;
    while (i + 9 < data.length) {
      if (data[i] !== 0xff) {
        i++;
        continue;
      }
      const marker = data[i + 1];
      if (marker === 0xff) {
        i++;
        continue;
      }
      const len = data.readUInt16BE(i + 2);
      // SOF0-15, except DHT (C4), JPG (C8) and DAC (CC), carry the frame size.
      if (marker >= 0xc0 && marker <= 0xcf && ![0xc4, 0xc8, 0xcc].includes(marker)) {
        return { mime: "image/jpeg", w: data.readUInt16BE(i + 7), h: data.readUInt16BE(i + 5) };
      }
      i += 2 + len;
    }
    return { mime: "image/jpeg", w: null, h: null };
  }
  return null;
}

function bad(message) {
  throw new E2EError("invalid", message);
}

function str(v, field, max, required = false) {
  if (v === undefined || v === null || v === "") {
    if (required) bad(`${field} is required`);
    return null;
  }
  if (typeof v !== "string") bad(`${field} must be a string`);
  if (v.length > max) bad(`${field} is longer than ${max} characters`);
  return v;
}

function iso(v, field) {
  if (v === undefined || v === null || v === "") return null;
  const t = Date.parse(v);
  if (Number.isNaN(t)) bad(`${field} is not a valid ISO-8601 time: ${v}`);
  return new Date(t).toISOString();
}

export function validateKey(key) {
  if (typeof key !== "string" || !KEY_RE.test(key)) bad("key must be 1-128 characters of A-Z a-z 0-9 . _ : @ -");
  return key;
}

/**
 * Validate and normalise what an agent posts. The server cannot see content,
 * so the CLI is where it is checked.
 */
export function validateContent(key, input) {
  validateKey(key);
  const title = str(input.title, "title", 200, true);
  const body = str(input.body, "body", 20000);
  const group = str(input.group, "group", 40);

  let options = null;
  if (input.options !== undefined && input.options !== null) {
    if (!Array.isArray(input.options)) bad("options must be an array");
    // One option is enough beside a free-text answer ("Use these, or write your own").
    const min = input.allow_text === true ? 1 : 2;
    if (input.options.length < min || input.options.length > 4) {
      bad(min === 1 ? "a question needs 1-4 options with allow_text" : "a question needs 2-4 options (or 1 with allow_text)");
    }
    const seen = new Set();
    let recommended = 0;
    options = input.options.map((o, i) => {
      if (typeof o !== "object" || o === null) bad(`options[${i}] must be an object`);
      if (typeof o.id !== "string" || !OPTION_ID_RE.test(o.id)) bad(`options[${i}].id must match ${OPTION_ID_RE}`);
      if (seen.has(o.id)) bad(`duplicate option id: ${o.id}`);
      seen.add(o.id);
      const label = str(o.label, `options[${i}].label`, 40, true);
      if (o.recommended) recommended++;
      return o.recommended ? { id: o.id, label, recommended: true } : { id: o.id, label };
    });
    if (recommended > 1) bad("at most one option may be recommended");
  }
  const allow_text = input.allow_text === true;

  let kind = input.kind ?? (options || allow_text ? "question" : "notice");
  if (!KINDS.includes(kind)) bad(`kind must be one of ${KINDS.join(", ")}`);
  if (kind === "question" && !options && !allow_text) bad("a question needs options or allow_text");
  if (kind !== "question" && (options || allow_text)) bad("only a question can have options or allow_text");

  // A status: a widget on the Home Screen, never an alert (docs/widgets.md).
  const value = str(input.value, "value", 40);
  let widget = null;
  if (kind === "status") {
    if (input.due !== undefined && input.due !== null) bad("a status can't have a due date");
    if (input.images?.length) bad("a status can't have images (yet)");
    if (input.widget !== undefined && input.widget !== null) {
      if (JSON.stringify(input.widget).length > WIDGET_MAX) bad(`widget is over ${WIDGET_MAX / 1000} KB of JSON`);
      const check = checkWidget(input.widget);
      if (!check.ok) bad(`widget: ${check.errors.join("; ")}`);
      widget = input.widget;
    }
  } else if (value !== null || (input.widget !== undefined && input.widget !== null)) {
    bad("only a status can have value or widget");
  }

  const priority = input.priority ?? "normal";
  if (!PRIORITIES.includes(priority)) bad(`priority must be one of ${PRIORITIES.join(", ")}`);

  let links = null;
  if (input.links !== undefined && input.links !== null) {
    if (!Array.isArray(input.links)) bad("links must be an array");
    if (input.links.length > 10) bad("at most 10 links");
    links = input.links.map((l, i) => {
      const url = str(l?.url, `links[${i}].url`, 2000, true);
      let scheme;
      try {
        scheme = new URL(url).protocol;
      } catch {
        bad(`links[${i}].url is not a URL`);
      }
      if (!LINK_SCHEMES.includes(scheme)) {
        bad(`links[${i}].url scheme must be one of ${LINK_SCHEMES.join(" ")}` + (scheme === "http:" ? " (use https)" : ""));
      }
      return { label: str(l.label, `links[${i}].label`, 60, true), url };
    });
    if (links.length === 0) links = null;
  }

  // Images arrive as bytes ({data, alt}); content keeps their metadata and the
  // bytes (`data`), which encryptItem seals separately and never puts in the item.
  let images = null;
  if (input.images !== undefined && input.images !== null) {
    if (!Array.isArray(input.images)) bad("images must be an array");
    if (input.images.length > MAX_IMAGES) bad(`at most ${MAX_IMAGES} images`);
    images = input.images.map((img, i) => {
      const data = img?.data;
      if (!Buffer.isBuffer(data)) bad(`images[${i}] has no data`);
      if (data.length > IMAGE_MAX_BYTES) bad(`images[${i}] is ${Math.ceil(data.length / 1024)} KB; the limit is 1024 KB`);
      const kind = sniffImage(data);
      if (!kind) bad(`images[${i}] is not a PNG or JPEG`);
      const sha256 = crypto.createHash("sha256").update(data).digest("base64url");
      return { sha256, mime: kind.mime, w: kind.w, h: kind.h, alt: str(img.alt, `images[${i}].alt`, 200), data };
    });
    if (images.length === 0) images = null;
  }

  return {
    key,
    kind,
    title,
    body,
    options,
    allow_text,
    priority,
    private: input.private === true,
    group,
    links,
    images,
    due: iso(input.due, "due"),
    expires: iso(input.expires, "expires"),
    notify_at: iso(input.notify_at, "notify_at"),
    ...(kind === "status" ? { value, widget } : {}),
  };
}

/** Fixed field order, so the same content always gives the same content_mac. */
export function canonicalContent(c) {
  const fields = [
    1, c.key, c.kind, c.title, c.body, c.options, c.allow_text, c.priority, c.private,
    c.group, c.links, c.due, c.expires, c.notify_at,
  ];
  // Appended only when present, so content without images keeps its mac.
  if (c.images) fields.push(c.images.map((i) => [i.sha256, i.mime, i.alt ?? null]));
  // Likewise only for a status.
  if (c.kind === "status") fields.push([c.value ?? null, c.widget ?? null]);
  return JSON.stringify(fields);
}

/** A rough plain-text excerpt of markdown for the lock screen. */
export function excerpt(markdown, max = 180) {
  if (!markdown) return null;
  const plain = markdown
    .replace(/```[\s\S]*?```/g, " ")
    .replace(/!\[[^\]]*\]\([^)]*\)/g, "")
    .replace(/\[([^\]]*)\]\([^)]*\)/g, "$1")
    .replace(/[*_`>#~|]/g, "")
    .replace(/\s+/g, " ")
    .trim();
  return plain.length > max ? plain.slice(0, max - 1) + "…" : plain;
}

/** Push payloads are capped at 4 KB, so the preview envelope must stay well under that. */
export const PREVIEW_MAX = 2400;

/**
 * Everything the server stores and relays for one item. The full content goes
 * in `envelope`; `preview` is the small part the phone's notification extension
 * decrypts to show a push before the app has synced. Both carry `mac`, the
 * version id an answer must echo back as `shown_mac`.
 */
export function encryptItem(keys, agent, content, opts = {}) {
  const kid = keyId(keys, agent, content.key);
  // The version id travels inside the ciphertext too, so the phone reports the
  // version it actually decrypted, not whatever the server claims is current.
  const mac = contentMac(keys, content);
  // Each image is its own envelope, stored by an opaque id. The item lists the
  // images with their SHA-256, which the phone checks after decrypting.
  const images = (content.images ?? []).map((img, n) => {
    const id = imageId(keys, img.sha256);
    return {
      meta: { id, sha256: img.sha256, mime: img.mime, w: img.w, h: img.h, alt: img.alt },
      upload: { id, envelope: sealBytes(keys, aad.image(agent, kid, id), img.data, opts.imageNonce?.(n)) },
    };
  });
  const item = {
    v: 1, key: content.key, mac, kind: content.kind, title: content.title, body: content.body,
    options: content.options, allow_text: content.allow_text, private: content.private,
    group: content.group, links: content.links, due: content.due,
    images: images.length ? images.map((i) => i.meta) : null,
    ...(content.kind === "status" ? { value: content.value ?? null, widget: content.widget ?? null } : {}),
  };
  // The first image, so the notification can show it (unless the item is private).
  const first = images.length && !content.private ? images[0].meta : null;
  const previewFor = (title, ex, withOptions) => ({
    v: 1, kind: content.kind, title, excerpt: ex,
    options: withOptions ? content.options : null, allow_text: content.allow_text,
    private: content.private, group: content.group, mac,
    image: first ? { id: first.id, sha256: first.sha256, mime: first.mime } : null,
  });
  // Shrink until it fits: shorter excerpt, then no excerpt, then a shorter title.
  // Without options the phone falls back to Open/Snooze buttons.
  const attempts = [
    [content.title, excerpt(content.body, 180), true],
    [content.title, excerpt(content.body, 60), true],
    [content.title, null, true],
    [content.title.slice(0, 80), null, true],
    [content.title.slice(0, 80), null, false],
  ];
  let preview;
  for (const [t, ex, opts] of attempts) {
    preview = seal(keys, aad.preview(agent, kid), previewFor(t, ex, opts));
    if (preview.length <= PREVIEW_MAX) break;
  }
  return {
    key_id: kid,
    envelope: seal(keys, aad.item(agent, kid), item),
    preview: preview.length <= PREVIEW_MAX ? preview : null,
    content_mac: mac,
    images: images.length ? images.map((i) => i.upload) : null,
  };
}

/**
 * The phone's side, here for tests and as the reference for the Swift app.
 * `answer`: { option_id, option_label } or { text }, plus shown_mac (the `mac`
 * inside the envelope or preview the human saw), device_id and at.
 */
export function encryptAnswer(keys, agent, kid, answer) {
  return seal(keys, aad.answer(agent, kid), { v: 1, ...answer });
}

/**
 * Fail-safe stale check: an answer counts as current only when the version the
 * human saw is known to be the latest one. Anything it can't tell is stale.
 *
 * - `server`: the server's own flag (shown revision older than current). Only
 *   this catches a question reopened with identical content.
 * - `shown`: the `mac` the phone sealed into the answer.
 * - `sealed`: the `mac` sealed inside the server's current item envelope,
 *   which any key holder can check and the server can't forge.
 *
 * The server's unsealed content_mac is never trusted here. A malicious server
 * could still replay an old item with its own answer under the same key: see
 * docs/security.md, "Answers", for why a key should name one decision.
 */
export function judgeStale({ server, shown, sealed }) {
  if (server) return "server_flagged";
  if (!shown) return "no_shown_version";
  if (!sealed) return "unknown_current_version";
  if (shown !== sealed) return "older_version";
  return null;
}
