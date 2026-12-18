/**
 * What the server validates. Content is end-to-end encrypted, so the server
 * checks only shapes: that envelopes look like envelopes and stay within size,
 * and the clear scheduling fields. Content rules live in packages/client/e2e.mjs.
 */

export class HttpError extends Error {
  constructor(
    public status: number,
    public code: string,
    message: string,
    public extra?: Record<string, unknown>
  ) {
    super(message);
  }
}

export const PRIORITIES = ["low", "normal", "high", "critical"] as const;
export type Priority = (typeof PRIORITIES)[number];
export const PRIORITY_RANK: Record<Priority, number> = { low: 0, normal: 1, high: 2, critical: 3 };

export const OPEN_STATES = ["open", "snoozed"] as const;
export const CLOSED_STATES = ["answered", "done", "dismissed", "expired", "deleted"] as const;
export type State = (typeof OPEN_STATES)[number] | (typeof CLOSED_STATES)[number];

export const AGENT_NAME_RE = /^[a-z0-9][a-z0-9-]{0,47}$/;
export const KEY_ID_RE = /^[A-Za-z0-9_-]{22}$/;
export const MAC_RE = /^[A-Za-z0-9_-]{22}$/;
export const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
export const HASH_RE = /^[0-9a-f]{64}$/;
export const ANSWER_ID_RE = /^[A-Za-z0-9_-]{8,64}$/;
const ENVELOPE_RE = /^hv1\.[0-9a-f]{8}\.[A-Za-z0-9_-]{40,}$/;

/** Item envelopes: a 20 000-character body can be ~80 KB of UTF-8, then base64. */
export const ENVELOPE_MAX = 160_000;
/** Must leave room in APNs' 4 KB payload. Matches PREVIEW_MAX in packages/client/e2e.mjs. */
export const PREVIEW_MAX = 2400;
export const ANSWER_MAX = 24_000;
/** One message's envelope (about 8,000 characters of text). */
export const MESSAGE_MAX = 16_000;
/** Messages kept under one item. */
export const MAX_MESSAGES = 200;
/** Images: 1 MB each before encryption (packages/client/e2e.mjs IMAGE_MAX_BYTES), so about 1.4 M characters sealed. */
export const MAX_IMAGES = 4;
export const IMAGE_ENVELOPE_MAX = 1_450_000;
/** A whole item PUT with its images. */
export const ITEM_BODY_LIMIT = "6mb";
/** Every other request body (security review L1): parsed only after the token is checked. */
export const BODY_LIMIT = "64kb";
/** Messages: MESSAGE_MAX characters of envelope fit with room to spare. */
export const MESSAGE_BODY_LIMIT = "32kb";
/**
 * Quota tiers (security review M2, L8). Each agent has one; new agents get `standard`, and the admin
 * grants `extended` (`herald agent set NAME --tier extended`). Named rather than per-agent numbers so
 * they can later become plans (free / premium) without touching every agent.
 */
export interface Tier {
  /** Items open or snoozed at once. */
  openItems: number;
  /** Envelopes, previews, images and messages the agent has stored, in characters (about bytes). */
  storedBytes: number;
  /** Image bytes stored in any 24 hours. 0: no images at all. */
  imageBytesPerDay: number;
  /** The agent's own messages under one item. */
  messagesPerItem: number;
  /** Writes (item PUTs, messages, resolves, deletes) per minute, and the burst allowed. */
  writesPerMinute: number;
  writeBurst: number;
  /** Alerting pushes per hour; past it, pushes wait and arrive as one summary. */
  pushesPerHour: number;
  /** The priorities that budget covers. Higher ones always alert at once. */
  budgeted: readonly Priority[];
}

export const TIERS = {
  standard: {
    openItems: 20,
    storedBytes: 2_000_000,
    imageBytesPerDay: 0,
    messagesPerItem: 20,
    writesPerMinute: 10,
    writeBurst: 10,
    pushesPerHour: 6,
    budgeted: ["normal", "high"],
  },
  extended: {
    openItems: 200,
    storedBytes: 100_000_000,
    imageBytesPerDay: 50_000_000,
    messagesPerItem: 200,
    writesPerMinute: 60,
    writeBurst: 20,
    pushesPerHour: 20,
    budgeted: ["normal"], // a trusted agent's `high` is page-worthy: never held, never summarised
  },
} as const satisfies Record<string, Tier>;
export type TierName = keyof typeof TIERS;
export const TIER_NAMES = Object.keys(TIERS) as TierName[];

/** A whole-server floor, whatever the quotas say: past either, every write answers 507. */
export const DB_MAX_BYTES = 2_000_000_000;
export const DISK_MIN_FREE_BYTES = 1_000_000_000;

/** Wrong-token requests per client IP per minute before that IP is refused for a minute. */
export const BAD_TOKENS_PER_MINUTE = 50;

/** Every body but an item PUT's must reach Node within this (the server-wide requestTimeout is 120 s, for item
 * uploads). Behind Caddy it frees Node's side only; the client's own connection is Caddy's to end. */
export const BODY_DEADLINE_MS = 30_000;

/** Resolves, retires and deletes per agent per minute, whatever the tier: generous, but a loop stops. */
export const CLOSES_PER_MINUTE = 600;

/** Concurrent long-polls per agent token (security review L2). */
export const MAX_WAITS_PER_TOKEN = 4;

function bad(message: string): never {
  throw new HttpError(400, "invalid", message);
}

export function envelope(v: unknown, field: string, max: number, required: boolean): string | null {
  if (v === undefined || v === null) {
    if (required) bad(`${field} is required`);
    return null;
  }
  if (typeof v !== "string" || !ENVELOPE_RE.test(v)) bad(`${field} must be a Herald envelope (hv1.…)`);
  if (v.length > max) bad(`${field} is larger than ${max} characters`);
  return v;
}

export function validateKeyId(v: string): string {
  if (!KEY_ID_RE.test(v)) bad("key_id must be 22 base64url characters (the CLI computes it)");
  return v;
}

function bool(v: unknown, field: string): boolean {
  if (v === undefined || v === null) return false;
  if (typeof v !== "boolean") bad(`${field} must be true or false`);
  return v;
}

export function parseTime(v: unknown, field: string): number | null {
  if (v === undefined || v === null || v === "") return null;
  if (typeof v !== "string") bad(`${field} must be an ISO-8601 string`);
  const t = Date.parse(v);
  if (Number.isNaN(t)) bad(`${field} is not a valid ISO-8601 time: ${v}`);
  return t;
}

export interface ItemInput {
  envelope: string;
  preview: string | null;
  content_mac: string;
  priority: Priority;
  notify_at: number | null;
  expires_at: number | null;
  realert: boolean;
  reopen: boolean;
  /** A status item: a widget, not an alert. */
  status: boolean;
  images: { id: string; envelope: string }[];
}

export function validateItemInput(input: Record<string, unknown>): ItemInput {
  if (typeof input !== "object" || input === null || Array.isArray(input)) bad("body must be a JSON object");
  if (typeof input.content_mac !== "string" || !MAC_RE.test(input.content_mac)) {
    bad("content_mac must be 22 base64url characters (the CLI computes it)");
  }
  let priority: Priority = "normal";
  if (input.priority !== undefined && input.priority !== null) {
    if (typeof input.priority !== "string" || !(PRIORITIES as readonly string[]).includes(input.priority)) {
      bad(`priority must be one of ${PRIORITIES.join(", ")}`);
    }
    priority = input.priority as Priority;
  }
  return {
    envelope: envelope(input.envelope, "envelope", ENVELOPE_MAX, true)!,
    preview: envelope(input.preview, "preview", PREVIEW_MAX, false),
    content_mac: input.content_mac,
    priority,
    notify_at: parseTime(input.notify_at, "notify_at"),
    expires_at: parseTime(input.expires_at, "expires_at"),
    realert: bool(input.realert, "realert"),
    reopen: bool(input.reopen, "reopen"),
    status: bool(input.status, "status"),
    images: validateImages(input.images),
  };
}

function validateImages(v: unknown): { id: string; envelope: string }[] {
  if (v === undefined || v === null) return [];
  if (!Array.isArray(v)) bad("images must be an array");
  if (v.length > MAX_IMAGES) bad(`at most ${MAX_IMAGES} images`);
  const seen = new Set<string>();
  return v.map((img, i) => {
    if (typeof img !== "object" || img === null) bad(`images[${i}] must be an object`);
    const id = (img as { id?: unknown }).id;
    if (typeof id !== "string" || !MAC_RE.test(id)) bad(`images[${i}].id must be 22 base64url characters`);
    if (seen.has(id)) bad(`duplicate image id ${id}`);
    seen.add(id);
    return { id, envelope: envelope((img as { envelope?: unknown }).envelope, `images[${i}].envelope`, IMAGE_ENVELOPE_MAX, true)! };
  });
}

/** "30m", "2h", "1d" → milliseconds. */
export function parseDuration(s: string): number | null {
  const m = /^(\d{1,4})([mhd])$/.exec(s);
  if (!m) return null;
  return Number(m[1]) * { m: 60_000, h: 3_600_000, d: 86_400_000 }[m[2] as "m" | "h" | "d"];
}

export function iso(t: number | null | undefined): string | null {
  return t === null || t === undefined ? null : new Date(t).toISOString();
}
