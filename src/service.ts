import crypto from "node:crypto";
import { EventEmitter } from "node:events";
import fs from "node:fs";
import path from "node:path";
import type { DB } from "./db.ts";
import { hashToken, newToken } from "./crypto.ts";
import {
  AGENT_NAME_RE,
  ANSWER_ID_RE,
  ANSWER_MAX,
  MAX_MESSAGES,
  MESSAGE_MAX,
  CLOSED_STATES,
  DB_MAX_BYTES,
  DISK_MIN_FREE_BYTES,
  HASH_RE,
  TIERS,
  TIER_NAMES,
  type TierName,
  HttpError,
  PRIORITIES,
  PRIORITY_RANK,
  UUID_RE,
  envelope,
  iso,
  parseDuration,
  validateItemInput,
  validateKeyId,
  type Priority,
  type State,
} from "./model.ts";
import { isValidHHMM, isValidTimeZone, releaseTime, type QuietHours } from "./quiet.ts";
import { itemPayload, messagePayload, summaryPayload, SOUNDS, type ApnsPayload, type Sound, type SoundChoice } from "./push/payload.ts";
import type { PushTransport } from "./push/transport.ts";

// ---------- row types ----------

interface AccountRow {
  id: number;
  name: string;
  quiet_start: string | null;
  quiet_end: string | null;
  tz: string;
  tz_follows_device: number;
  key_fingerprint: string | null;
  sound: Sound;
  urgent_sound: Sound;
}

export interface AgentRow {
  id: number;
  account_id: number;
  name: string;
  max_priority: Priority | null;
  acked_through: number;
  revoked_at: number | null;
  tier: TierName;
  priority_cap: Priority;
  key_kid: string | null;
}

export interface DeviceRow {
  id: string;
  account_id: number;
  name: string;
  status: "pending" | "active" | "revoked";
  pending_until: number | null;
  push_token: string | null;
  push_env: "sandbox" | "production" | null;
  widget_token: string | null;
  tz: string | null;
  app_version: string | null;
  features: string | null;
  created_at: number;
  activated_at: number | null;
  last_seen_at: number | null;
  revoked_at: number | null;
}

interface ItemRow {
  id: number;
  account_id: number;
  agent_id: number;
  key_id: string;
  envelope: string | null;
  preview: string | null;
  content_mac: string | null;
  priority: Priority;
  notify_at: number | null;
  expires_at: number | null;
  state: State;
  snooze_until: number | null;
  revision: number;
  last_posted_at: number;
  created_at: number;
  updated_at: number;
  closed_at: number | null;
  closed_by: string | null;
  content_deleted_at: number | null;
  repeat_from: number | null;
  seen_at: number | null;
  /** 1 for a status item (a widget): no alerts, not in the badge, no idle expiry. */
  status: number;
}

interface EventRow {
  id: number;
  item_id: number;
  agent_id: number;
  account_id: number;
  type: string;
  actor: "human" | "agent" | "system";
  device_id: string | null;
  revision: number;
  shown_revision: number | null;
  stale: number;
  answer_id: string | null;
  envelope: string | null;
  until: number | null;
  at: number;
}

interface MessageRow {
  id: number;
  item_id: number;
  sender: "human" | "agent";
  device_id: string | null;
  message_id: string;
  envelope: string;
  event_id: number | null;
  created_at: number;
}

interface PushRow {
  id: number;
  account_id: number;
  item_id: number;
  device_id: string;
  reason: string;
  scheduled_for: number;
  held: number;
  attempts: number;
  /** Reply pushes: the message they're for (messages.id). */
  message_row_id: number | null;
  priority: Priority | null;
}

/** Transient delivery failures (network, 429, 5xx) per push before giving up: about 40 minutes of retries. */
const MAX_PUSH_ATTEMPTS = 10;

export type Auth =
  | { kind: "agent"; agent: AgentRow; readAll: boolean }
  | { kind: "admin"; accountId: number }
  | { kind: "device"; device: DeviceRow };

/** Event types an agent sees in its stream: what the human (or the clock) did. */
const AGENT_VISIBLE = ["answered", "done", "dismissed", "snoozed", "expired", "message", "undone"];

/** How long after done / dismiss / snooze a device may take it back. */
export const UNDO_WINDOW_MS = 10 * 60_000;

/** At most one widget push per account in this long; WidgetKit budgets them anyway. */
export const WIDGET_EVERY = 60_000;
/** A widget token APNs refuses this many times in a row is cleared. */
export const WIDGET_MAX_REJECTED = 5;

const WAIT_MAX_MS = 120_000;
const DEVICE_PENDING_MS = 10 * 60_000;
const HOUR = 3_600_000;
/** A critical item re-alerts this often until acknowledged... */
export const REPEAT_EVERY = 3 * 60_000;
/** ...for at most this long after its alert started. */
export const REPEAT_FOR = HOUR;
const DAY = 86_400_000;

/** Retention (docs/self-hosting.md). The server is a relay, not an archive. */
export const RETENTION = {
  /** An open item nobody re-posted for this long is expired. */
  openWithoutRepost: 30 * DAY,
  /**
   * The same for a status (docs/widgets.md), longer: it may rightly sit unchanged for weeks, but one whose agent
   * is gone must not stay on the Home Screen and in the quota for ever. A re-post, changed or not, renews it.
   */
  statusWithoutRepost: 90 * DAY,
  /**
   * A closed item's ciphertext is kept this long (recently done in the app), then deleted. Longer, up to
   * unackedEvents, while the agent hasn't acked an answer or message: it needs the item to check them.
   */
  closedContent: 7 * DAY,
  /** The tombstone (key_id, state) keeps "closed stays closed" working this long. */
  tombstone: 90 * DAY,
  /** Events, once acked (and events agents never see). */
  ackedEvents: 7 * DAY,
  /** Events an agent never acked. */
  unackedEvents: 30 * DAY,
  /** Sent or cancelled push records. */
  pushes: 7 * DAY,
  /** Revoked devices (their push token is deleted at revocation). */
  revokedDevices: 30 * DAY,
  /** Devices registered but never activated. */
  pendingDevices: DAY,
};

const FINGERPRINT_RE = /^[0-9A-F]{4}(-[0-9A-F]{4}){3}$/;

export interface ServiceOptions {
  db: DB;
  push: PushTransport;
  publicUrl: string;
  now?: () => number;
  /**
   * Burst window. The first normal-priority push to a device goes out at once;
   * more within this window are held and sent together at its end (one summary
   * when several). 0 turns batching off. Default 90 s.
   */
  batchMs?: number;
}

/** pushes.held: why a push is waiting. */
const HELD_QUIET = 1;
const HELD_BATCH = 2;
const HELD_BUDGET = 3; // over the agent's hourly push budget

export class Herald {
  readonly db: DB;
  private push: PushTransport;
  readonly publicUrl: string;
  readonly now: () => number;
  readonly batchMs: number;
  private bus = new EventEmitter();
  private flushing: Promise<void> | null = null;
  private flushAgain = false;
  private lastRetention = 0;

  constructor(opts: ServiceOptions) {
    this.db = opts.db;
    this.push = opts.push;
    this.publicUrl = opts.publicUrl;
    this.now = opts.now ?? Date.now;
    this.batchMs = opts.batchMs ?? 90_000;
    this.bus.setMaxListeners(0);
  }

  /**
   * Set while APNs refuses our credentials, per APNs environment (sandbox or
   * production), so a dev build's sandbox token cannot flip production health
   * back and forth. Surfaced by /healthz.
   */
  pushErrors = new Map<string, { at: string; status: number; reason: string | undefined }>();

  // ======================================================================
  // Accounts, tokens, auth
  // ======================================================================

  createAccount(name: string): { accountId: number; adminToken: string } {
    const now = this.now();
    return this.db.transaction(() => {
      const accountId = Number(
        this.db
          .prepare(
            `INSERT INTO accounts (name, quiet_start, quiet_end, tz, tz_follows_device, created_at)
             VALUES (?, '22:30', '07:30', 'Europe/London', 1, ?)`
          )
          .run(name, now).lastInsertRowid
      );
      const adminToken = this.createAdminToken(accountId, "bootstrap");
      return { accountId, adminToken };
    })();
  }

  createAdminToken(accountId: number, label: string | null): string {
    const token = newToken("admin");
    this.db
      .prepare(`INSERT INTO admin_tokens (account_id, token_hash, label, created_at) VALUES (?, ?, ?, ?)`)
      .run(accountId, hashToken(token), label, this.now());
    return token;
  }

  account(accountId: number) {
    const a = this.db.prepare(`SELECT * FROM accounts WHERE id = ?`).get(accountId) as AccountRow;
    return { name: a.name, key_fingerprint: a.key_fingerprint, url: this.publicUrl };
  }

  /** The fingerprint of the account key (public). Clients compare it with their own key's. */
  setKeyFingerprint(accountId: number, fp: unknown) {
    if (typeof fp !== "string" || !FINGERPRINT_RE.test(fp)) {
      throw new HttpError(400, "invalid", "key_fingerprint must look like 4F2A-91C3-0B7E-55D1");
    }
    this.db.transaction(() => {
      const before = this.account(accountId).key_fingerprint;
      this.db.prepare(`UPDATE accounts SET key_fingerprint = ? WHERE id = ?`).run(fp, accountId);
      // Agent keys derive from the account key: a new one makes every registered agent kid stale. Until
      // `herald agent key` is run again for an agent, its items count like any sealed with an old key.
      if (before !== fp) this.db.prepare(`UPDATE agents SET key_kid = NULL WHERE account_id = ?`).run(accountId);
    })();
    return this.account(accountId);
  }

  authenticate(token: string): Auth | null {
    const hash = hashToken(token);
    const now = this.now();
    if (token.startsWith("ha_")) {
      const row = this.db
        .prepare(
          `SELECT t.id AS token_id, t.read_all, a.* FROM agent_tokens t JOIN agents a ON a.id = t.agent_id
           WHERE t.token_hash = ? AND t.revoked_at IS NULL AND a.revoked_at IS NULL`
        )
        .get(hash) as (AgentRow & { token_id: number; read_all: number }) | undefined;
      if (!row) return null;
      this.db.prepare(`UPDATE agent_tokens SET last_used_at = ? WHERE id = ?`).run(now, row.token_id);
      const { token_id: _t, read_all, ...agent } = row;
      return { kind: "agent", agent, readAll: read_all === 1 };
    }
    if (token.startsWith("hk_")) {
      const row = this.db
        .prepare(`SELECT id, account_id FROM admin_tokens WHERE token_hash = ? AND revoked_at IS NULL`)
        .get(hash) as { id: number; account_id: number } | undefined;
      if (!row) return null;
      this.db.prepare(`UPDATE admin_tokens SET last_used_at = ? WHERE id = ?`).run(now, row.id);
      return { kind: "admin", accountId: row.account_id };
    }
    if (token.startsWith("hd_")) {
      const device = this.db.prepare(`SELECT * FROM devices WHERE secret_hash = ?`).get(hash) as DeviceRow | undefined;
      if (!device || device.status === "revoked") return null;
      if (device.status === "pending") {
        // First use activates a pre-registered device, within its window only.
        if ((device.pending_until ?? 0) <= now) return null;
        this.db
          .prepare(`UPDATE devices SET status = 'active', activated_at = ?, pending_until = NULL WHERE id = ?`)
          .run(now, device.id);
        device.status = "active";
        device.activated_at = now;
      }
      this.db.prepare(`UPDATE devices SET last_seen_at = ? WHERE id = ?`).run(now, device.id);
      return { kind: "device", device };
    }
    return null;
  }

  // ======================================================================
  // Agents (admin)
  // ======================================================================

  private agentByName(accountId: number, name: string): AgentRow {
    const a = this.db
      .prepare(`SELECT * FROM agents WHERE account_id = ? AND name = ?`)
      .get(accountId, name) as AgentRow | undefined;
    if (!a) throw new HttpError(404, "not_found", `no agent named ${name}`);
    return a;
  }

  createAgent(accountId: number, name: string, opts: { readAll?: boolean; label?: string | null }) {
    if (!AGENT_NAME_RE.test(name)) {
      throw new HttpError(400, "invalid", "agent name must be lowercase letters, digits and dashes (max 48)");
    }
    const exists = this.db.prepare(`SELECT 1 FROM agents WHERE account_id = ? AND name = ?`).get(accountId, name);
    if (exists) throw new HttpError(409, "exists", `agent ${name} already exists; mint another token instead`);
    return this.db.transaction(() => {
      this.db.prepare(`INSERT INTO agents (account_id, name, created_at) VALUES (?, ?, ?)`).run(accountId, name, this.now());
      const agent = this.agentByName(accountId, name);
      const token = this.mintAgentToken(agent, !!opts.readAll, opts.label ?? null);
      return { agent: this.agentJson(agent), token };
    })();
  }

  mintAgentToken(agent: AgentRow, readAll: boolean, label: string | null): string {
    if (agent.revoked_at) throw new HttpError(409, "revoked", `agent ${agent.name} is revoked`);
    const token = newToken("agent");
    this.db
      .prepare(`INSERT INTO agent_tokens (agent_id, token_hash, read_all, label, created_at) VALUES (?, ?, ?, ?, ?)`)
      .run(agent.id, hashToken(token), readAll ? 1 : 0, label, this.now());
    return token;
  }

  mintAgentTokenByName(accountId: number, name: string, readAll: boolean, label: string | null): string {
    return this.mintAgentToken(this.agentByName(accountId, name), readAll, label);
  }

  revokeAgent(accountId: number, name: string): void {
    const agent = this.agentByName(accountId, name);
    const now = this.now();
    this.db.transaction(() => {
      this.db.prepare(`UPDATE agents SET revoked_at = ? WHERE id = ?`).run(now, agent.id);
      this.db.prepare(`UPDATE agent_tokens SET revoked_at = ? WHERE agent_id = ? AND revoked_at IS NULL`).run(now, agent.id);
    })();
    this.bus.emit(`agent:${agent.id}`);
  }

  listAgents(accountId: number): object[] {
    const rows = this.db.prepare(`SELECT * FROM agents WHERE account_id = ? ORDER BY name`).all(accountId) as AgentRow[];
    return rows.map((a) => this.agentJson(a));
  }

  private agentJson(a: AgentRow) {
    return {
      name: a.name,
      max_priority: a.max_priority,
      tier: a.tier,
      priority_cap: a.priority_cap,
      key_kid: a.key_kid,
      open_items: (
        this.db.prepare(`SELECT COUNT(*) AS n FROM items WHERE agent_id = ? AND state IN ('open', 'snoozed')`).get(a.id) as { n: number }
      ).n,
      revoked: a.revoked_at !== null,
    };
  }

  /** Admin: an agent's quota tier and priority cap (`herald agent set`), and its own key's kid (`herald agent key`). */
  setAgent(accountId: number, name: string, input: Record<string, unknown>) {
    const agent = this.agentByName(accountId, name);
    if (input.tier !== undefined) {
      if (!(TIER_NAMES as readonly unknown[]).includes(input.tier)) {
        throw new HttpError(400, "invalid", `tier must be one of ${TIER_NAMES.join(", ")}`);
      }
      this.db.prepare(`UPDATE agents SET tier = ? WHERE id = ?`).run(input.tier, agent.id);
    }
    if (input.priority_cap !== undefined) {
      if (!(PRIORITIES as readonly unknown[]).includes(input.priority_cap)) {
        throw new HttpError(400, "invalid", `priority_cap must be one of ${PRIORITIES.join(", ")}`);
      }
      this.db.prepare(`UPDATE agents SET priority_cap = ? WHERE id = ?`).run(input.priority_cap, agent.id);
    }
    if (input.key_kid !== undefined) {
      if (input.key_kid !== null && !(typeof input.key_kid === "string" && /^[0-9a-f]{8}$/.test(input.key_kid))) {
        throw new HttpError(400, "invalid", "key_kid must be 8 lowercase hex characters, or null");
      }
      this.db.prepare(`UPDATE agents SET key_kid = ? WHERE id = ?`).run(input.key_kid, agent.id);
    }
    return this.agentJson(this.agentByName(accountId, name));
  }

  /** For the wait recheck: is this agent token still good? Read-only (no last_used_at write). */
  agentTokenActive(token: string): boolean {
    return !!this.db
      .prepare(
        `SELECT 1 FROM agent_tokens t JOIN agents a ON a.id = t.agent_id
          WHERE t.token_hash = ? AND t.revoked_at IS NULL AND a.revoked_at IS NULL`
      )
      .get(hashToken(token));
  }

  // ---------------------------------------------------------------- quotas

  /** 429 with a reason the CLI prints. */
  private overQuota(agent: AgentRow, what: string, limit: number): never {
    throw new HttpError(429, "quota", `${agent.name} is over its ${what} quota (${limit}, tier ${agent.tier})`, {
      quota: what,
      limit,
      tier: agent.tier,
    });
  }

  /** Characters the agent has stored: envelopes, previews, images and messages. */
  storedBytes(agentId: number): number {
    // Sums items.stored through the items_agent index; wiped items hold 0.
    return (this.db.prepare(`SELECT COALESCE(SUM(stored), 0) AS n FROM items WHERE agent_id = ?`).get(agentId) as { n: number }).n;
  }

  /** Recompute one item's stored size, after anything it holds changed. Reads only that item's rows. */
  private resize(itemId: number) {
    this.db
      .prepare(
        `UPDATE items SET stored = CASE WHEN envelope IS NULL THEN 0 ELSE
             LENGTH(envelope) + COALESCE(LENGTH(preview), 0)
           + (SELECT COALESCE(SUM(size), 0) FROM images WHERE item_id = items.id)
           + (SELECT COALESCE(SUM(LENGTH(envelope)), 0) FROM messages WHERE item_id = items.id) END
         WHERE id = ?`
      )
      .run(itemId);
  }

  private openItemCount(agentId: number): number {
    return (this.db.prepare(`SELECT COUNT(*) AS n FROM items WHERE agent_id = ? AND state IN ('open', 'snoozed')`).get(agentId) as { n: number }).n;
  }

  /** After a write, inside its transaction: throwing rolls the write back. */
  /** Refuses a write that leaves the agent over its total *and* grew it: shrinking stays allowed. */
  private checkStored(agent: AgentRow, before: number) {
    const tier = TIERS[agent.tier];
    const after = this.storedBytes(agent.id);
    if (after > tier.storedBytes && after > before) this.overQuota(agent, "stored bytes", tier.storedBytes);
  }

  private checkImages(agent: AgentRow, itemId: number, images: { id: string; envelope: string }[], now: number) {
    if (images.length === 0) return;
    const tier = TIERS[agent.tier];
    const known = new Set(
      (this.db.prepare(`SELECT image_id FROM images WHERE item_id = ?`).all(itemId) as { image_id: string }[]).map((r) => r.image_id)
    );
    const added = images.filter((i) => !known.has(i.id)).reduce((n, i) => n + i.envelope.length, 0);
    // Images the item already has (from before a move to `standard`, say) cost nothing to keep.
    if (added === 0) return;
    if (tier.imageBytesPerDay === 0) this.overQuota(agent, "image", 0);
    const today = (this.db
      .prepare(
        `SELECT COALESCE(SUM(g.size), 0) AS n FROM images g JOIN items i ON i.id = g.item_id
          WHERE i.agent_id = ? AND g.created_at > ?`
      )
      .get(agent.id, now - DAY) as { n: number }).n;
    if (today + added > tier.imageBytesPerDay) this.overQuota(agent, "image bytes per day", tier.imageBytesPerDay);
  }

  // ---------------------------------------------------------------- storage floor

  private storageCheckedAt = 0;
  private storageProblem: string | null = null;

  /** Whole-server floor: the database's size and the free space under it. Checked at most once a minute. */
  storageStatus(): string | null {
    const now = Date.now();
    if (now - this.storageCheckedAt < 60_000) return this.storageProblem;
    this.storageCheckedAt = now;
    let problem: string | null = null;
    const size = (this.db.pragma("page_count", { simple: true }) as number) * (this.db.pragma("page_size", { simple: true }) as number);
    if (size > DB_MAX_BYTES) problem = `database is ${size} bytes (limit ${DB_MAX_BYTES})`;
    const file = this.db.name;
    if (!problem && file && file !== ":memory:") {
      try {
        const st = fs.statfsSync(path.dirname(file));
        const free = st.bavail * st.bsize;
        if (free < DISK_MIN_FREE_BYTES) problem = `${free} bytes free on the database's disk (floor ${DISK_MIN_FREE_BYTES})`;
      } catch (err) {
        console.error("[storage] statfs failed:", err);
      }
    }
    if (problem && problem !== this.storageProblem) console.error(`[storage] refusing writes: ${problem}`);
    if (!problem && this.storageProblem) console.log("[storage] writes allowed again");
    this.storageProblem = problem;
    return problem;
  }

  /** Test hook. */
  setStorageProblem(problem: string | null) {
    this.storageProblem = problem;
    this.storageCheckedAt = problem === null ? 0 : Number.MAX_SAFE_INTEGER;
  }

  // ======================================================================
  // Items (agent side)
  // ======================================================================

  private agentName(agentId: number): string {
    return (this.db.prepare(`SELECT name FROM agents WHERE id = ?`).get(agentId) as { name: string }).name;
  }

  private deviceName(id: string | null): string | null {
    if (id === null) return null;
    const d = this.db.prepare(`SELECT name FROM devices WHERE id = ?`).get(id) as { name: string } | undefined;
    return d?.name ?? null;
  }

  private closedByLabel(closedBy: string | null): string | null {
    if (!closedBy?.startsWith("device:")) return closedBy;
    return `device:${this.deviceName(closedBy.slice(7)) ?? closedBy.slice(7)}`;
  }

  private answerJson(e: EventRow) {
    return {
      envelope: e.envelope,
      answer_id: e.answer_id,
      shown_revision: e.shown_revision,
      stale: e.stale === 1,
      device: this.deviceName(e.device_id),
      device_id: e.device_id,
      at: iso(e.at),
    };
  }

  private lastAnswer(itemId: number) {
    const e = this.db
      .prepare(`SELECT * FROM events WHERE item_id = ? AND type = 'answered' ORDER BY id DESC LIMIT 1`)
      .get(itemId) as EventRow | undefined;
    return e ? this.answerJson(e) : null;
  }

  /** The JSON an agent (via the CLI) and the app see for an item. Content is ciphertext. */
  itemJson(row: ItemRow, agentName?: string) {
    return {
      id: row.id,
      agent: agentName ?? this.agentName(row.agent_id),
      key_id: row.key_id,
      envelope: row.envelope,
      preview: row.preview,
      content_mac: row.content_mac,
      priority: row.priority,
      notify_at: iso(row.notify_at),
      expires_at: iso(row.expires_at),
      state: row.state,
      snooze_until: iso(row.snooze_until),
      revision: row.revision,
      created_at: iso(row.created_at),
      updated_at: iso(row.updated_at),
      last_posted_at: iso(row.last_posted_at),
      closed_at: iso(row.closed_at),
      closed_by: this.closedByLabel(row.closed_by),
      content_deleted: row.content_deleted_at !== null,
      status: row.status === 1,
      answer: row.state === "answered" ? this.lastAnswer(row.id) : null,
      messages: this.messagesJson(row),
    };
  }

  /**
   * The conversation under an item, oldest first. Ciphertext; `seen` says
   * whether the agent has acked a human message's event (read receipts for
   * the phone, without the server reading anything).
   */
  private messagesJson(row: ItemRow) {
    const rows = this.db.prepare(`SELECT * FROM messages WHERE item_id = ? ORDER BY id`).all(row.id) as MessageRow[];
    if (rows.length === 0) return [];
    const acked = this.ackedThrough(row.agent_id);
    return rows.map((m) => ({
      id: m.id,
      message_id: m.message_id,
      sender: m.sender,
      envelope: m.envelope,
      at: iso(m.created_at),
      ...(m.sender === "human" ? { device: this.deviceName(m.device_id), seen: m.event_id !== null && m.event_id <= acked } : {}),
    }));
  }

  private messageInput(input: Record<string, unknown>) {
    const env = envelope(input.envelope, "envelope", MESSAGE_MAX, true)!;
    if (typeof input.message_id !== "string" || !ANSWER_ID_RE.test(input.message_id)) {
      throw new HttpError(400, "invalid", "message_id must be 8-64 characters of A-Z a-z 0-9 _ - (chosen by the sender)");
    }
    return { envelope: env, messageId: input.message_id };
  }

  /** Room for one more message under an item whose content still exists; false if this exact message is already there. */
  private checkMessage(row: ItemRow, messageId: string, sender: "human" | "agent"): boolean {
    const existing = this.db.prepare(`SELECT sender FROM messages WHERE item_id = ? AND message_id = ?`).get(row.id, messageId) as
      | { sender: string }
      | undefined;
    if (existing) {
      if (existing.sender !== sender) throw new HttpError(409, "conflict", "that message_id is taken");
      return false; // idempotent retry
    }
    if (row.state === "deleted" || row.content_deleted_at !== null) {
      throw new HttpError(409, "item_closed", "the item's content is deleted", { state: row.state });
    }
    const n = (this.db.prepare(`SELECT COUNT(*) AS n FROM messages WHERE item_id = ?`).get(row.id) as { n: number }).n;
    if (n >= MAX_MESSAGES) throw new HttpError(409, "too_many_messages", `an item holds at most ${MAX_MESSAGES} messages`);
    return true;
  }

  /**
   * An agent's message under its own item: a reply in the conversation. Allowed
   * on closed items too (a closing note, or an answer to a question asked after
   * the decision). Pushes like an item would, but never batched and never
   * silent: someone is waiting for it.
   */
  agentMessage(agent: AgentRow, keyId: string, input: Record<string, unknown>) {
    const { envelope: env, messageId } = this.messageInput(input);
    const now = this.now();
    const row = this.db.transaction(() => {
      const row = this.itemRow(agent.id, validateKeyId(keyId));
      if (!row) throw new HttpError(404, "not_found", `no item with that key`);
      if (!this.checkMessage(row, messageId, "agent")) return row;
      const before = this.storedBytes(agent.id);
      const tier = TIERS[agent.tier];
      const own = (this.db.prepare(`SELECT COUNT(*) AS n FROM messages WHERE item_id = ? AND sender = 'agent'`).get(row.id) as { n: number }).n;
      if (own >= tier.messagesPerItem) this.overQuota(agent, "messages per item", tier.messagesPerItem);
      const messageRowId = Number(
        this.db
          .prepare(`INSERT INTO messages (item_id, sender, message_id, envelope, created_at) VALUES (?, 'agent', ?, ?, ?)`)
          .run(row.id, messageId, env, now).lastInsertRowid
      );
      this.resize(row.id);
      this.checkStored(agent, before);
      this.db.prepare(`UPDATE items SET updated_at = ? WHERE id = ?`).run(now, row.id);
      this.enqueue(row, agent, "message", messageRowId);
      return this.rowById(row.id);
    })();
    this.kick();
    return this.itemJson(row, agent.name);
  }

  /** The human's message under an item, from the phone. Reaches the agent as a `message` event. */
  deviceMessage(device: DeviceRow, id: number, input: Record<string, unknown>) {
    const { envelope: env, messageId } = this.messageInput(input);
    const now = this.now();
    const row = this.db.transaction(() => {
      const row = this.deviceItem(device, id);
      this.acknowledge(row.id);
      if (!this.checkMessage(row, messageId, "human")) return row;
      const eventId = this.insertEvent(row, "message", "human", { device_id: device.id, answer_id: messageId, envelope: env });
      this.db
        .prepare(
          `INSERT INTO messages (item_id, sender, device_id, message_id, envelope, event_id, created_at) VALUES (?, 'human', ?, ?, ?, ?, ?)`
        )
        .run(row.id, device.id, messageId, env, eventId, now);
      this.resize(row.id);
      // Written on the version the device showed: the human has seen the item, so its notifications go
      // on their other devices. Without it (a lock-screen reply), an agent message the human hasn't read
      // may be there too: seen_at stays.
      const seen = this.shownCurrent(row, input) ? now : row.seen_at;
      this.db.prepare(`UPDATE items SET updated_at = ?, seen_at = ? WHERE id = ?`).run(now, seen, row.id);
      return this.rowById(row.id);
    })();
    return this.itemJson(row);
  }

  private itemRow(agentId: number, keyId: string): ItemRow | undefined {
    return this.db.prepare(`SELECT * FROM items WHERE agent_id = ? AND key_id = ?`).get(agentId, keyId) as
      | ItemRow
      | undefined;
  }

  private rowById(id: number): ItemRow {
    return this.db.prepare(`SELECT * FROM items WHERE id = ?`).get(id) as ItemRow;
  }

  private insertEvent(
    item: { id: number; agent_id: number; account_id: number; revision: number },
    type: string,
    actor: EventRow["actor"],
    extra: {
      device_id?: string;
      shown_revision?: number;
      stale?: boolean;
      answer_id?: string;
      envelope?: string;
      until?: number;
    } = {}
  ): number {
    const id = Number(
      this.db
        .prepare(
          `INSERT INTO events (item_id, agent_id, account_id, type, actor, device_id, revision, shown_revision, stale,
             answer_id, envelope, until, at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
        )
        .run(
          item.id, item.agent_id, item.account_id, type, actor, extra.device_id ?? null, item.revision,
          extra.shown_revision ?? null, extra.stale ? 1 : 0, extra.answer_id ?? null, extra.envelope ?? null,
          extra.until ?? null, this.now()
        ).lastInsertRowid
    );
    if (AGENT_VISIBLE.includes(type)) {
      // Wake long-polls after the surrounding transaction has committed.
      queueMicrotask(() => this.bus.emit(`agent:${item.agent_id}`));
    }
    return id;
  }

  upsertItem(agent: AgentRow, rawKeyId: string, body: Record<string, unknown>) {
    const keyId = validateKeyId(rawKeyId);
    const input = validateItemInput(body);
    const now = this.now();

    const out = this.db.transaction(() => {
      const before = this.storedBytes(agent.id);
      const existing = this.itemRow(agent.id, keyId);
      // Only for a new status: an existing one is already on every device, and must stay renewable by re-posts.
      if (input.status && existing?.status !== 1) this.checkStatusSupported(agent.account_id);

      if (!existing) {
        const id = Number(
          this.db
            .prepare(
              `INSERT INTO items (account_id, agent_id, key_id, envelope, preview, content_mac, priority, notify_at,
                 expires_at, state, revision, last_posted_at, created_at, updated_at, status)
               VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 'open', 1, ?, ?, ?, ?)`
            )
            .run(
              agent.account_id, agent.id, keyId, input.envelope, input.preview, input.content_mac, input.priority,
              input.notify_at, input.expires_at, now, now, now, input.status ? 1 : 0
            ).lastInsertRowid
        );
        const tier = TIERS[agent.tier];
        if (this.openItemCount(agent.id) > tier.openItems) this.overQuota(agent, "open items", tier.openItems);
        const row = this.rowById(id);
        this.checkImages(agent, row.id, input.images, now);
        this.replaceImages(row.id, input.images, now);
        this.resize(row.id);
        this.checkStored(agent, before);
        this.insertEvent(row, "posted", "agent");
        // A status never alerts: the widget push (pokeWidgets) is its only signal.
        if (!row.status) this.enqueue(row, agent, "new");
        return { status: 201, result: "created" as const, row };
      }

      const closed = (CLOSED_STATES as readonly string[]).includes(existing.state);
      if (closed && !input.reopen) {
        // C1: a closed item stays closed, whatever the new content says.
        return { status: 200, result: "closed" as const, row: existing };
      }
      if (!closed && existing.content_mac === input.content_mac && existing.status === (input.status ? 1 : 0)) {
        // Unchanged, but a re-post keeps an open item alive (30-day rule).
        this.db.prepare(`UPDATE items SET last_posted_at = ? WHERE id = ?`).run(now, existing.id);
        return { status: 200, result: "unchanged" as const, row: this.rowById(existing.id) };
      }

      // Also on a reopen with the same content: it is a new question, so an answer to the earlier one
      // (a late tap on its notification, or an event not read yet) must come out stale.
      const revision = existing.revision + 1;
      const state: State = closed ? "open" : existing.state;
      this.db
        .prepare(
          `UPDATE items SET envelope = ?, preview = ?, content_mac = ?, priority = ?, notify_at = ?, expires_at = ?,
             state = ?, snooze_until = ?, revision = ?, last_posted_at = ?, updated_at = ?, closed_at = ?, closed_by = ?,
             content_deleted_at = NULL, status = ?, repeat_from = CASE WHEN ? THEN NULL ELSE repeat_from END
           WHERE id = ?`
        )
        .run(
          input.envelope, input.preview, input.content_mac, input.priority, input.notify_at, input.expires_at,
          state, closed ? null : existing.snooze_until, revision, now, now,
          closed ? null : existing.closed_at, closed ? null : existing.closed_by, input.status ? 1 : 0,
          // A critical alert that was repeating stops: a status never pages.
          input.status ? 1 : 0, existing.id
        );
      if (closed) {
        // Counted after the UPDATE above, so this item is already among the open ones.
        const tier = TIERS[agent.tier];
        if (this.openItemCount(agent.id) > tier.openItems) this.overQuota(agent, "open items", tier.openItems);
      }
      const row = this.rowById(existing.id);
      this.checkImages(agent, row.id, input.images, now);
      this.replaceImages(row.id, input.images, now);
      this.resize(row.id);
      this.checkStored(agent, before);
      this.insertEvent(row, closed ? "reopened" : "updated", "agent");

      // A push not yet delivered (held, or notify_at in the future) is
      // rescheduled against the new content; payloads are built at send time.
      const pending = this.cancelPending(row.id);
      // Raised to critical (after the caps) on an open item: that is a new alert, and it starts repeating.
      const escalated =
        state === "open" &&
        this.effectivePriority({ priority: existing.priority }, agent) !== "critical" &&
        this.effectivePriority({ priority: row.priority }, agent) === "critical";
      if (row.status) {
        // A status never alerts (and one that just became a status drops what was queued, above).
      } else if (closed) this.enqueue(row, agent, "reopen");
      else if (input.realert && state === "open") this.enqueue(row, agent, "realert");
      else if (escalated) this.enqueue(row, agent, "escalated");
      // Re-queued, not a new alert: a critical alert keeps its hour, and one the human has seen stays seen.
      else if (pending > 0 && state === "open") this.enqueue(row, agent, "new", null, { keepRepeat: true });

      return { status: 200, result: (closed ? "reopened" : "updated") as "reopened" | "updated", row };
    })();

    this.kick();
    // An agent registered with its own key (agents.key_kid) that posts with another: likely the account key used
    // by mistake, which makes other key ids than the app's. Said, not refused.
    const kid = typeof input.envelope === "string" ? input.envelope.slice(4, 12) : null;
    const warning =
      agent.key_kid && kid && kid !== agent.key_kid
        ? `${agent.name} has its own key (kid ${agent.key_kid}) but this was sealed with kid ${kid}: its items will have other key ids`
        : undefined;
    return { status: out.status, result: out.result, item: this.itemJson(out.row, agent.name), ...(warning ? { warning } : {}) };
  }

  /**
   * An app build from before status items can't decode their content: it would show them as items it can't
   * decrypt. So a status is refused while any active device hasn't said it can show one (devices.features).
   */
  private checkStatusSupported(accountId: number) {
    const old = this.db
      .prepare(
        `SELECT name FROM devices WHERE account_id = ? AND status = 'active'
           AND (features IS NULL OR instr(',' || features || ',', ',status,') = 0)`
      )
      .all(accountId) as { name: string }[];
    if (old.length) {
      throw new HttpError(
        409,
        "status_unsupported",
        `status items need a newer Herald app on ${old.map((d) => d.name).join(", ")}: update it (and open it once), then post again`
      );
    }
  }

  /** Each post carries the item's whole image set; images it no longer lists are dropped. */
  private replaceImages(itemId: number, images: { id: string; envelope: string }[], now: number) {
    // An image already stored keeps its first created_at, so a re-post doesn't count as new image bytes.
    const keep = images.map((i) => i.id);
    this.db
      .prepare(`DELETE FROM images WHERE item_id = ? AND image_id NOT IN (SELECT value FROM json_each(?))`)
      .run(itemId, JSON.stringify(keep));
    const insert = this.db.prepare(
      `INSERT INTO images (item_id, image_id, envelope, size, created_at) VALUES (?, ?, ?, ?, ?) ON CONFLICT (item_id, image_id) DO NOTHING`
    );
    for (const img of images) insert.run(itemId, img.id, img.envelope, img.envelope.length, now);
  }

  /** Images and messages go when their item's content does (delete, retention). */
  private dropOrphanImages() {
    this.db.prepare(`DELETE FROM messages WHERE item_id IN (SELECT id FROM items WHERE envelope IS NULL)`).run();
    return this.db.prepare(`DELETE FROM images WHERE item_id IN (SELECT id FROM items WHERE envelope IS NULL)`).run().changes;
  }

  /** One image's envelope, for the phone. */
  image(device: DeviceRow, id: number, imageId: string) {
    const row = this.deviceItem(device, id);
    const img = this.db.prepare(`SELECT envelope FROM images WHERE item_id = ? AND image_id = ?`).get(row.id, imageId) as
      | { envelope: string }
      | undefined;
    if (!img) throw new HttpError(404, "not_found", `no such image on item ${id}`);
    return { envelope: img.envelope };
  }

  private requireReadAll(agent: AgentRow, readAll: boolean, name: string): AgentRow {
    if (!readAll) throw new HttpError(403, "forbidden", "this token may only read its own agent's items and events");
    return this.agentByName(agent.account_id, name);
  }

  getItem(agent: AgentRow, keyId: string, readAll: boolean, otherAgent?: string) {
    const target = otherAgent && otherAgent !== agent.name ? this.requireReadAll(agent, readAll, otherAgent) : agent;
    const row = this.itemRow(target.id, validateKeyId(keyId));
    if (!row) throw new HttpError(404, "not_found", `no item with that key`);
    return this.itemJson(row, target.name);
  }

  listItems(agent: AgentRow, readAll: boolean, opts: { state?: string; agent?: string }) {
    let where = `i.account_id = ?`;
    const params: unknown[] = [agent.account_id];
    if (opts.agent === "all") {
      if (!readAll) throw new HttpError(403, "forbidden", "this token may only read its own agent's items");
    } else {
      const target = opts.agent && opts.agent !== agent.name ? this.requireReadAll(agent, readAll, opts.agent) : agent;
      where += ` AND i.agent_id = ?`;
      params.push(target.id);
    }
    if (opts.state === "open") where += ` AND i.state IN ('open', 'snoozed')`;
    else if (opts.state === "closed") where += ` AND i.state NOT IN ('open', 'snoozed')`;
    else if (opts.state) {
      where += ` AND i.state = ?`;
      params.push(opts.state);
    }
    const rows = this.db
      .prepare(
        `SELECT i.*, a.name AS agent_name FROM items i JOIN agents a ON a.id = i.agent_id
         WHERE ${where} ORDER BY i.updated_at DESC LIMIT 500`
      )
      .all(...params) as (ItemRow & { agent_name: string })[];
    return rows.map((r) => this.itemJson(r, r.agent_name));
  }

  resolveItem(agent: AgentRow, keyId: string, state: string) {
    if (state !== "done" && state !== "dismissed") throw new HttpError(400, "invalid", `state must be done or dismissed`);
    const now = this.now();
    const row = this.db.transaction(() => {
      const row = this.itemRow(agent.id, validateKeyId(keyId));
      if (!row) throw new HttpError(404, "not_found", `no item with that key`);
      if ((CLOSED_STATES as readonly string[]).includes(row.state)) return row; // idempotent
      this.db
        .prepare(`UPDATE items SET state = ?, closed_at = ?, closed_by = 'agent', updated_at = ?, snooze_until = NULL WHERE id = ?`)
        .run(state, now, now, row.id);
      this.insertEvent(row, `resolved_${state}`, "agent");
      this.cancelPending(row.id);
      return this.rowById(row.id);
    })();
    return this.itemJson(row, agent.name);
  }

  /**
   * `herald delete`: wipe the item's ciphertext now, including answers to it,
   * instead of waiting for retention. A tombstone stays, so a re-post of the
   * same key stays closed unless it says reopen.
   */
  /**
   * `ifUntouched`: delete only if the human hasn't acted on it or written under it (still open or
   * snoozed, no human message), checked in the same transaction. The CLI uses it to retire an
   * item left behind by a key rotation without losing an answer or a message the agent hasn't read.
   */
  deleteItem(agent: AgentRow, keyId: string, opts: { ifUntouched?: boolean } = {}) {
    const now = this.now();
    const row = this.db.transaction(() => {
      const row = this.itemRow(agent.id, validateKeyId(keyId));
      if (!row) throw new HttpError(404, "not_found", `no item with that key`);
      if (opts.ifUntouched) {
        const touched =
          !["open", "snoozed"].includes(row.state) ||
          this.db
            .prepare(`SELECT 1 FROM events WHERE item_id = ? AND type IN ('message', 'answered') AND actor = 'human' LIMIT 1`)
            .get(row.id);
        if (touched) throw new HttpError(409, "touched", "the human has acted on, answered or written under this item; not deleted");
      }
      this.db
        .prepare(
          `UPDATE items SET state = 'deleted', envelope = NULL, preview = NULL, stored = 0, content_deleted_at = ?, updated_at = ?,
             snooze_until = NULL, closed_at = COALESCE(closed_at, ?), closed_by = COALESCE(closed_by, 'agent')
           WHERE id = ?`
        )
        .run(now, now, now, row.id);
      this.db.prepare(`UPDATE events SET envelope = NULL WHERE item_id = ?`).run(row.id);
      this.dropOrphanImages();
      if (row.state !== "deleted") this.insertEvent(row, "deleted", "agent");
      this.cancelPending(row.id);
      return this.rowById(row.id);
    })();
    return this.itemJson(row, agent.name);
  }

  // ======================================================================
  // Events (agent side): at-least-once, acked explicitly
  // ======================================================================

  /** Events after each agent's own cursor, in id order (ids are shared by all agents). `label` names each event's agent. */
  private agentEvents(from: { agent: AgentRow; after: number }[], label: boolean, limit = 200) {
    const names = new Map(from.map((f) => [f.agent.id, f.agent.name]));
    const rows = this.db
      .prepare(
        `SELECT e.*, i.key_id AS item_key_id, i.content_mac AS item_content_mac, i.revision AS item_revision
         FROM events e JOIN items i ON i.id = e.item_id
         WHERE (${from.map(() => "(e.agent_id = ? AND e.id > ?)").join(" OR ")})
           AND e.type IN (${AGENT_VISIBLE.map(() => "?").join(",")})
         ORDER BY e.id LIMIT ?`
      )
      .all(...from.flatMap((f) => [f.agent.id, f.after]), ...AGENT_VISIBLE, limit) as (EventRow & {
      item_key_id: string;
      item_content_mac: string | null;
      item_revision: number;
    })[];
    return rows.map((e) => ({
      id: e.id,
      ...(label ? { agent: names.get(e.agent_id) } : {}),
      key_id: e.item_key_id,
      type: e.type,
      at: iso(e.at),
      revision: e.revision,
      device: this.deviceName(e.device_id),
      device_id: e.device_id,
      // The item now. The CLI also checks staleness itself, against the version sealed in the item.
      item: { content_mac: e.item_content_mac, revision: e.item_revision },
      // Stale as of now, not only as of the answer: the item may have been reopened since.
      ...(e.type === "answered"
        ? { answer: { ...this.answerJson(e), stale: e.stale === 1 || (e.shown_revision ?? 1) < e.item_revision } }
        : {}),
      ...(e.type === "snoozed" ? { until: iso(e.until) } : {}),
      ...(e.type === "message" ? { message: { message_id: e.answer_id, envelope: e.envelope } } : {}),
    }));
  }

  /**
   * The agents whose events to read: the caller's own, or those named in
   * `agents` (comma-separated), which needs read_all for any but its own.
   */
  eventAgents(agent: AgentRow, readAll: boolean, agents: unknown): AgentRow[] | undefined {
    if (agents === undefined) return undefined;
    const names = typeof agents === "string" ? [...new Set(agents.split(",").map((n) => n.trim()).filter(Boolean))] : [];
    if (names.length === 0) throw new HttpError(400, "invalid", "agents must be agent names separated by commas");
    return names.map((n) => (n === agent.name ? agent : this.requireReadAll(agent, readAll, n)));
  }

  /**
   * Only reads: no cursor moves, whoever's events they are. With `agents`,
   * events carry their agent's name; without `after`, each agent's start after
   * its own ack. `acked_through` is always the caller's.
   */
  events(agent: AgentRow, after?: number, agents?: AgentRow[]) {
    const from = (agents ?? [agent]).map((a) => ({ agent: a, after: after ?? this.ackedThrough(a.id) }));
    return {
      events: this.agentEvents(from, agents !== undefined),
      acked_through: this.ackedThrough(agent.id),
      ...(agents ? { agents: agents.map((a) => a.name) } : {}),
    };
  }

  private ackedThrough(agentId: number): number {
    return (this.db.prepare(`SELECT acked_through FROM agents WHERE id = ?`).get(agentId) as { acked_through: number })
      .acked_through;
  }

  ack(agent: AgentRow, through: number) {
    if (!Number.isInteger(through) || through < 0) throw new HttpError(400, "invalid", "through must be an event id");
    const max = (
      this.db.prepare(`SELECT COALESCE(MAX(id), 0) AS m FROM events WHERE agent_id = ?`).get(agent.id) as { m: number }
    ).m;
    if (through > max) throw new HttpError(400, "invalid", `no event ${through} for this agent (latest is ${max})`);
    this.db.prepare(`UPDATE agents SET acked_through = MAX(acked_through, ?) WHERE id = ?`).run(through, agent.id);
    return { acked_through: this.ackedThrough(agent.id) };
  }

  /** Long-poll: resolves as soon as there is at least one event after the cursor, or on timeout. */
  async waitEvents(agent: AgentRow, after: number | undefined, timeoutMs: number, signal?: AbortSignal, agents?: AgentRow[]) {
    const timeout = Math.max(0, Math.min(timeoutMs, WAIT_MAX_MS));
    const first = this.events(agent, after, agents);
    if (first.events.length > 0 || timeout === 0) return first;
    // The caller's own channel too, always: revoking it must end the wait.
    const channels = new Set([agent, ...(agents ?? [])].map((a) => `agent:${a.id}`));
    await new Promise<void>((resolve) => {
      const done = () => {
        clearTimeout(timer);
        for (const c of channels) this.bus.off(c, done);
        signal?.removeEventListener("abort", done);
        resolve();
      };
      const timer = setTimeout(done, timeout);
      for (const c of channels) this.bus.on(c, done);
      signal?.addEventListener("abort", done);
    });
    return this.events(agent, after, agents);
  }

  // ======================================================================
  // Devices
  // ======================================================================

  /**
   * Pre-register a device (`herald device add`). The CLI made the UUID and the
   * secret; only the secret's hash arrives here. The device activates itself
   * with its first authenticated request, within 10 minutes.
   */
  registerDevice(accountId: number, input: Record<string, unknown>) {
    const id = typeof input.id === "string" ? input.id.toLowerCase() : "";
    if (!UUID_RE.test(id)) throw new HttpError(400, "invalid", "id must be a UUID");
    if (typeof input.secret_hash !== "string" || !HASH_RE.test(input.secret_hash)) {
      throw new HttpError(400, "invalid", "secret_hash must be the SHA-256 (hex) of the device token");
    }
    const name = typeof input.name === "string" && input.name.trim() ? input.name.trim().slice(0, 60) : "iPhone";
    const now = this.now();
    if (this.db.prepare(`SELECT 1 FROM devices WHERE id = ? OR secret_hash = ?`).get(id, input.secret_hash)) {
      throw new HttpError(409, "exists", "a device with this id or secret already exists");
    }
    this.db
      .prepare(
        `INSERT INTO devices (id, account_id, name, secret_hash, status, pending_until, created_at)
         VALUES (?, ?, ?, ?, 'pending', ?, ?)`
      )
      .run(id, accountId, name, input.secret_hash, now + DEVICE_PENDING_MS, now);
    return this.deviceJson(this.deviceRow(id)!);
  }

  private deviceRow(id: string): DeviceRow | undefined {
    return this.db.prepare(`SELECT * FROM devices WHERE id = ?`).get(id) as DeviceRow | undefined;
  }

  updateDevice(device: DeviceRow, input: Record<string, unknown>) {
    const sets: string[] = [];
    const params: unknown[] = [];
    if (input.push_token !== undefined) {
      if (input.push_token !== null && (typeof input.push_token !== "string" || !/^[0-9a-fA-F]{32,200}$/.test(input.push_token))) {
        throw new HttpError(400, "invalid", "push_token must be a hex APNs device token");
      }
      sets.push("push_token = ?");
      params.push(input.push_token);
    }
    if (input.widget_token !== undefined) {
      if (input.widget_token === "") input.widget_token = null; // the app's way of saying "no widgets"
      if (input.widget_token !== null && (typeof input.widget_token !== "string" || !/^[0-9a-fA-F]{32,200}$/.test(input.widget_token))) {
        throw new HttpError(400, "invalid", "widget_token must be a hex WidgetKit push token");
      }
      sets.push("widget_token = ?");
      params.push(input.widget_token);
    }
    if (input.push_env !== undefined) {
      if (input.push_env !== "sandbox" && input.push_env !== "production") {
        throw new HttpError(400, "invalid", "push_env must be sandbox or production");
      }
      sets.push("push_env = ?");
      params.push(input.push_env);
    }
    if (input.app_version !== undefined) {
      sets.push("app_version = ?");
      params.push(String(input.app_version).slice(0, 40));
    }
    if (input.features !== undefined) {
      if (input.features !== null && (typeof input.features !== "string" || !/^[a-z0-9_,-]{0,200}$/.test(input.features))) {
        throw new HttpError(400, "invalid", "features must be comma-separated names");
      }
      sets.push("features = ?");
      params.push(input.features || null);
    }
    if (input.name !== undefined && typeof input.name === "string" && input.name.trim()) {
      sets.push("name = ?");
      params.push(input.name.trim().slice(0, 60));
    }
    if (input.tz !== undefined) {
      if (typeof input.tz !== "string" || !isValidTimeZone(input.tz)) throw new HttpError(400, "invalid", "tz must be an IANA time zone");
      sets.push("tz = ?");
      params.push(input.tz);
      this.db.prepare(`UPDATE accounts SET tz = ? WHERE id = ? AND tz_follows_device = 1`).run(input.tz, device.account_id);
    }
    if (sets.length) this.db.prepare(`UPDATE devices SET ${sets.join(", ")} WHERE id = ?`).run(...params, device.id);
    return this.deviceJson(this.deviceRow(device.id)!);
  }

  deviceJson(d: DeviceRow) {
    return {
      id: d.id,
      name: d.name,
      status: d.status,
      pending_until: iso(d.pending_until),
      push: d.push_token ? d.push_env : null,
      widgets: d.widget_token !== null,
      tz: d.tz,
      app_version: d.app_version,
      features: d.features ? d.features.split(",") : [],
      created_at: iso(d.created_at),
      activated_at: iso(d.activated_at),
      last_seen_at: iso(d.last_seen_at),
      revoked_at: iso(d.revoked_at),
    };
  }

  /** What the app shows about itself and its account (fingerprint to compare with its own key). */
  me(device: DeviceRow) {
    return { device: this.deviceJson(this.deviceRow(device.id)!), account: this.account(device.account_id) };
  }

  listDevices(accountId: number) {
    return (this.db.prepare(`SELECT * FROM devices WHERE account_id = ? ORDER BY created_at`).all(accountId) as DeviceRow[]).map(
      (d) => this.deviceJson(d)
    );
  }

  revokeDevice(accountId: number, id: string) {
    const now = this.now();
    const r = this.db
      .prepare(
        `UPDATE devices SET status = 'revoked', revoked_at = ?, push_token = NULL, widget_token = NULL, pending_until = NULL
         WHERE id = ? AND account_id = ? AND status != 'revoked'`
      )
      .run(now, id.toLowerCase(), accountId);
    if (r.changes === 0) throw new HttpError(404, "not_found", `no active device ${id}`);
    this.db
      .prepare(`UPDATE pushes SET cancelled_at = ?, error = 'device revoked' WHERE device_id = ? AND sent_at IS NULL AND cancelled_at IS NULL`)
      .run(now, id.toLowerCase());
  }

  // ======================================================================
  // Inbox (device side)
  // ======================================================================

  /**
   * Open items that are due. An item with a future `notify_at` sits under
   * Later in the app and only counts once its own push goes out.
   */
  badge(accountId: number): number {
    // Items sealed with a replaced key don't count: the phone lists them apart. An envelope is
    // "hv1.<kid>.…", and kid is the first 4 bytes of the key fingerprint, in lowercase hex. An agent with
    // its own key (agents.key_kid) seals with that one instead.
    const fp = (this.db.prepare(`SELECT key_fingerprint FROM accounts WHERE id = ?`).get(accountId) as
      | { key_fingerprint: string | null }
      | undefined)?.key_fingerprint;
    const kid = fp ? fp.replace(/-/g, "").slice(0, 8).toLowerCase() : null;
    return (
      this.db
        .prepare(
          `SELECT COUNT(*) AS n FROM items i JOIN agents a ON a.id = i.agent_id
            WHERE i.account_id = ? AND i.state = 'open' AND i.status = 0 AND (i.notify_at IS NULL OR i.notify_at <= ?)
              AND (? IS NULL OR i.envelope IS NULL OR substr(i.envelope, 1, 13) = 'hv1.' || ? || '.'
                   OR substr(i.envelope, 1, 13) = 'hv1.' || a.key_kid || '.')`,
        )
        .get(accountId, this.now(), kid, kid) as { n: number }
    ).n;
  }

  /** Open items plus those closed in the last 7 days. */
  inbox(device: DeviceRow) {
    const now = this.now();
    const rows = this.db
      .prepare(
        `SELECT i.*, a.name AS agent_name FROM items i JOIN agents a ON a.id = i.agent_id
         WHERE i.account_id = ? AND i.state != 'deleted' AND (i.state IN ('open', 'snoozed') OR i.closed_at > ?)
         ORDER BY i.id`
      )
      .all(device.account_id, now - RETENTION.closedContent) as (ItemRow & { agent_name: string })[];
    const account = this.account(device.account_id);
    return {
      items: rows.map((r) => {
        // The preview is for pushes; the list has the whole envelope. It was a quarter of the download.
        const { preview: _preview, ...item } = this.itemJson(r, r.agent_name);
        return { ...item, seen_at: iso(r.seen_at) };
      }),
      badge: this.badge(device.account_id),
      key_fingerprint: account.key_fingerprint,
      server_time: iso(now),
    };
  }

  /**
   * The full inbox as a difference from what the device has: `known` maps item ids to the `etag`s it
   * got them with. An etag is a hash of the item as listed, so it catches every change, also those
   * that don't move `updated_at` (seen, a message picked up, a renamed device), and `gone` covers
   * items that only got too old for the list. Nothing to remember here, and no clocks involved.
   */
  syncInbox(device: DeviceRow, known: unknown = {}) {
    if (typeof known !== "object" || known === null || Array.isArray(known) || Object.values(known).some((v) => typeof v !== "string")) {
      throw new HttpError(400, "invalid", "known must map item ids to etags");
    }
    const left = new Map(Object.entries(known as Record<string, string>));
    const { items, ...rest } = this.inbox(device);
    const changed = [];
    for (const item of items) {
      const etag = crypto.createHash("sha256").update(JSON.stringify(item)).digest("base64url").slice(0, 10);
      if (left.get(String(item.id)) !== etag) changed.push({ ...item, etag });
      left.delete(String(item.id));
    }
    return { items: changed, gone: [...left.keys()].map(Number).filter(Number.isSafeInteger), ...rest };
  }

  private deviceItem(device: DeviceRow, id: number): ItemRow {
    const row = this.db.prepare(`SELECT * FROM items WHERE id = ? AND account_id = ?`).get(id, device.account_id) as
      | ItemRow
      | undefined;
    if (!row) throw new HttpError(404, "not_found", `no item ${id}`);
    return row;
  }

  itemDetail(device: DeviceRow, id: number) {
    const row = this.deviceItem(device, id);
    const history = (this.db.prepare(`SELECT * FROM events WHERE item_id = ? ORDER BY id`).all(row.id) as EventRow[]).map((e) => ({
      type: e.type,
      actor: e.actor,
      device: this.deviceName(e.device_id),
      revision: e.revision,
      at: iso(e.at),
      ...(e.type === "answered" ? { answer: this.answerJson(e) } : {}),
      ...(e.type === "snoozed" ? { until: iso(e.until) } : {}),
    }));
    return { ...this.itemJson(row), history };
  }

  /**
   * The human's answer, encrypted on the phone. The server cannot read it, so
   * it cannot check it against the item's options: the CLI does that. Never
   * rejected for being stale (C5): a lock-screen tap cannot refresh, so a 409
   * would lose it silently. If the item changed after the revision the human
   * saw, the answer is flagged stale; the CLI double-checks with the content
   * version sealed inside the answer, which the server cannot forge.
   */
  answer(device: DeviceRow, id: number, input: Record<string, unknown>) {
    const answerEnvelope = envelope(input.envelope, "envelope", ANSWER_MAX, true)!;
    if (typeof input.answer_id !== "string" || !ANSWER_ID_RE.test(input.answer_id)) {
      throw new HttpError(400, "invalid", "answer_id must be 8-64 characters of A-Z a-z 0-9 _ - (a client-chosen id)");
    }
    const answerId = input.answer_id;
    const now = this.now();
    const row = this.db.transaction(() => {
      const row = this.deviceItem(device, id);
      this.acknowledge(row.id);
      if (row.state === "answered") {
        // Idempotent retry of the same answer (lock-screen actions can repeat).
        const last = this.db
          .prepare(`SELECT answer_id FROM events WHERE item_id = ? AND type = 'answered' ORDER BY id DESC LIMIT 1`)
          .get(row.id) as { answer_id: string | null } | undefined;
        if (last?.answer_id === answerId) return row;
      }
      if (row.state !== "open" && row.state !== "snoozed") {
        throw new HttpError(409, "item_closed", `item is already ${row.state}`, { state: row.state });
      }
      // The client echoes the revision from the push or inbox. A missing or
      // unparseable one counts as revision 1, so an answer that cannot say what
      // it saw is stale whenever the item has changed at all.
      const raw = input.shown_revision;
      const parsed = typeof raw === "string" && /^\d+$/.test(raw) ? Number(raw) : raw;
      const shown = Number.isInteger(parsed) && Number(parsed) >= 1 ? Math.min(Number(parsed), row.revision) : 1;

      this.db
        .prepare(
          `UPDATE items SET state = 'answered', closed_at = ?, closed_by = ?, updated_at = ?, seen_at = ?, snooze_until = NULL WHERE id = ?`
        )
        .run(now, `device:${device.id}`, now, this.shownCurrent(row, input) ? now : row.seen_at, row.id); // as in deviceMessage
      this.insertEvent(row, "answered", "human", {
        device_id: device.id,
        shown_revision: shown,
        stale: shown < row.revision,
        answer_id: answerId,
        envelope: answerEnvelope,
      });
      this.cancelPending(row.id);
      return this.rowById(row.id);
    })();
    return this.itemJson(row);
  }

  /**
   * The human has seen the item (opened it, or tapped its notification): a critical item stops
   * re-alerting. With `updated_at` (the version the device showed) equal to the item's, and the item
   * changed since it was last seen, `seen_at` moves to now, so the other devices clear its
   * notifications. Doesn't move updated_at; idempotent.
   */
  seen(device: DeviceRow, id: number, input: Record<string, unknown> = {}) {
    const row = this.deviceItem(device, id);
    this.acknowledge(row.id);
    // seen_at moves only for the version the device showed (`updated_at` as it had it): a reply that
    // arrived after the screen was drawn must not count as read on every device. And only when
    // something changed since it was last seen (an update, a reply, a re-alert): browsing an
    // unchanged item again, history above all, would otherwise spend widget pushes on nothing.
    if (this.shownCurrent(row, input)) {
      this.db
        .prepare(`UPDATE items SET seen_at = ? WHERE id = ? AND updated_at = ? AND (seen_at IS NULL OR seen_at < updated_at)`)
        .run(this.now(), row.id, row.updated_at);
    }
    return { ok: true };
  }

  /** The device sent the item's `updated_at` as it showed it, and that's still the current one. */
  private shownCurrent(row: ItemRow, input: Record<string, unknown>): boolean {
    return typeof input.updated_at === "string" && Date.parse(input.updated_at) === row.updated_at;
  }

  private acknowledge(itemId: number) {
    this.db.prepare(`UPDATE items SET repeat_from = NULL WHERE id = ? AND repeat_from IS NOT NULL`).run(itemId);
  }

  /** done / dismiss / snooze from a device. Idempotent when repeated. */
  act(device: DeviceRow, id: number, action: "done" | "dismiss" | "snooze", input: Record<string, unknown>) {
    const now = this.now();
    const row = this.db.transaction(() => {
      const row = this.deviceItem(device, id);
      this.acknowledge(row.id);
      const target: State = action === "done" ? "done" : action === "dismiss" ? "dismissed" : "snoozed";

      if (action === "snooze") {
        let until: number | null = null;
        if (typeof input.until === "string") until = Date.parse(input.until);
        else if (typeof input.for === "string") {
          const d = parseDuration(input.for);
          until = d === null ? null : now + d;
        } else until = now + HOUR;
        if (until === null || Number.isNaN(until) || until <= now) {
          throw new HttpError(400, "invalid", "snooze needs a future 'until' (ISO) or 'for' (30m, 2h, 1d)");
        }
        if (row.state !== "open" && row.state !== "snoozed") {
          throw new HttpError(409, "item_closed", `item is already ${row.state}`, { state: row.state });
        }
        this.db
          .prepare(`UPDATE items SET state = 'snoozed', snooze_until = ?, updated_at = ?, seen_at = ? WHERE id = ?`)
          .run(until, now, now, row.id);
        this.insertEvent(row, "snoozed", "human", { device_id: device.id, until });
        this.cancelPending(row.id);
        return this.rowById(row.id);
      }

      if (row.state === target) return row; // idempotent
      if (row.state !== "open" && row.state !== "snoozed") {
        throw new HttpError(409, "item_closed", `item is already ${row.state}`, { state: row.state });
      }
      this.db
        .prepare(
          `UPDATE items SET state = ?, closed_at = ?, closed_by = ?, updated_at = ?, seen_at = ?, snooze_until = NULL WHERE id = ?`
        )
        .run(target, now, `device:${device.id}`, now, now, row.id);
      this.insertEvent(row, target, "human", { device_id: device.id });
      this.cancelPending(row.id);
      return this.rowById(row.id);
    })();
    return this.itemJson(row);
  }

  /**
   * Take back a done, dismiss or snooze from a device, within UNDO_WINDOW_MS.
   * The item is open again, with no push (the human is looking at it), and the
   * agent sees an `undone` event after the one it replaces. Answers can't be
   * undone: the agent may already have acted on them.
   */
  undo(device: DeviceRow, id: number) {
    const now = this.now();
    const row = this.db.transaction(() => {
      const row = this.deviceItem(device, id);
      this.acknowledge(row.id);
      if (row.state === "open") return row; // idempotent
      const human = row.state === "snoozed" || (row.closed_by ?? "").startsWith("device:");
      if (!["done", "dismissed", "snoozed"].includes(row.state) || !human || row.envelope === null) {
        throw new HttpError(409, "cannot_undo", `a ${row.state} item can't be undone`, { state: row.state });
      }
      if (row.expires_at !== null && row.expires_at <= now) {
        throw new HttpError(409, "cannot_undo", "the item has expired", { state: "expired" });
      }
      // When the human acted: closed_at for done/dismissed. A snooze sets no
      // closed_at, and updated_at moves with every message or agent update, so
      // take the snooze's own event.
      const actedAt =
        row.state === "snoozed"
          ? (this.db
              .prepare(`SELECT MAX(at) AS at FROM events WHERE item_id = ? AND type = 'snoozed'`)
              .get(row.id) as { at: number | null }).at
          : row.closed_at;
      if (actedAt === null || now - actedAt > UNDO_WINDOW_MS) {
        throw new HttpError(409, "undo_expired", "too late to undo; it was more than 10 minutes ago");
      }
      this.db
        .prepare(
          `UPDATE items SET state = 'open', closed_at = NULL, closed_by = NULL, snooze_until = NULL, updated_at = ?, seen_at = ? WHERE id = ?`
        )
        .run(now, now, row.id);
      this.insertEvent(row, "undone", "human", { device_id: device.id });
      return this.rowById(row.id);
    })();
    return this.itemJson(row);
  }

  // ======================================================================
  // Settings (device side)
  // ======================================================================

  settings(accountId: number) {
    const a = this.db.prepare(`SELECT * FROM accounts WHERE id = ?`).get(accountId) as AccountRow;
    return {
      quiet_start: a.quiet_start,
      quiet_end: a.quiet_end,
      tz: a.tz,
      tz_follows_device: a.tz_follows_device === 1,
      sound: a.sound,
      urgent_sound: a.urgent_sound,
      agents: this.listAgents(accountId),
    };
  }

  updateSettings(accountId: number, input: Record<string, unknown>) {
    const sets: string[] = [];
    const params: unknown[] = [];
    for (const f of ["quiet_start", "quiet_end"] as const) {
      if (input[f] === undefined) continue;
      if (input[f] !== null && (typeof input[f] !== "string" || !isValidHHMM(input[f] as string))) {
        throw new HttpError(400, "invalid", `${f} must be HH:MM or null`);
      }
      sets.push(`${f} = ?`);
      params.push(input[f]);
    }
    if (input.tz !== undefined) {
      if (typeof input.tz !== "string" || !isValidTimeZone(input.tz)) throw new HttpError(400, "invalid", "tz must be an IANA time zone");
      sets.push("tz = ?");
      params.push(input.tz);
    }
    if (input.tz_follows_device !== undefined) {
      if (typeof input.tz_follows_device !== "boolean") throw new HttpError(400, "invalid", "tz_follows_device must be boolean");
      sets.push("tz_follows_device = ?");
      params.push(input.tz_follows_device ? 1 : 0);
    }
    for (const f of ["sound", "urgent_sound"] as const) {
      if (input[f] === undefined) continue;
      if (!(SOUNDS as readonly unknown[]).includes(input[f])) {
        throw new HttpError(400, "invalid", `${f} must be one of ${SOUNDS.join(", ")}`);
      }
      sets.push(`${f} = ?`);
      params.push(input[f]);
    }
    if (sets.length) this.db.prepare(`UPDATE accounts SET ${sets.join(", ")} WHERE id = ?`).run(...params, accountId);
    return this.settings(accountId);
  }

  updateAgentSettings(accountId: number, name: string, input: Record<string, unknown>) {
    const agent = this.agentByName(accountId, name);
    if (input.max_priority !== undefined) {
      if (input.max_priority !== null && !(PRIORITIES as readonly unknown[]).includes(input.max_priority)) {
        throw new HttpError(400, "invalid", `max_priority must be one of ${PRIORITIES.join(", ")} or null`);
      }
      this.db.prepare(`UPDATE agents SET max_priority = ? WHERE id = ?`).run(input.max_priority, agent.id);
    }
    return this.agentJson(this.agentByName(accountId, name));
  }

  // ======================================================================
  // Push scheduling
  // ======================================================================

  private sounds(accountId: number): SoundChoice {
    const a = this.db.prepare(`SELECT sound, urgent_sound FROM accounts WHERE id = ?`).get(accountId) as AccountRow;
    return { normal: a.sound, urgent: a.urgent_sound };
  }

  private quiet(accountId: number): QuietHours {
    const a = this.db.prepare(`SELECT quiet_start, quiet_end, tz FROM accounts WHERE id = ?`).get(accountId) as AccountRow;
    return { start: a.quiet_start, end: a.quiet_end, tz: a.tz };
  }

  /** The lowest of what the item asks, the human's cap for the agent, and the admin's (`priority_cap`). */
  private effectivePriority(item: { priority: Priority }, agent: { max_priority: Priority | null; priority_cap: Priority }): Priority {
    let p = item.priority;
    for (const cap of [agent.max_priority, agent.priority_cap]) {
      if (cap && PRIORITY_RANK[cap] < PRIORITY_RANK[p]) p = cap;
    }
    return p;
  }

  /** Queue one push per active device. `low` (or an agent capped at low) means list only: no push. */
  private enqueue(
    item: ItemRow,
    agent: AgentRow,
    reason: string,
    messageRowId: number | null = null,
    opts: { keepRepeat?: boolean } = {}
  ) {
    // A status item never alerts, whatever happens to it: its widget is poked instead (pokeWidgets).
    if (item.status) return;
    const isMessage = reason === "message";
    const base: Priority = isMessage && item.priority === "low" ? "normal" : item.priority;
    const priority = this.effectivePriority({ priority: base }, agent);
    const now = this.now();
    const wanted = Math.max(now, item.notify_at ?? 0);
    // An alert at critical repeats until acknowledged (see tick); any other alert ends a repeat.
    // Replies don't start one: they alert once.
    if (!isMessage && !opts.keepRepeat) {
      this.db.prepare(`UPDATE items SET repeat_from = ? WHERE id = ?`).run(priority === "critical" ? wanted : null, item.id);
    }
    if (priority === "low") return;
    const scheduled = PRIORITY_RANK[priority] >= PRIORITY_RANK.high ? wanted : releaseTime(wanted, this.quiet(item.account_id));
    const devices = this.db
      .prepare(`SELECT id FROM devices WHERE account_id = ? AND status = 'active' AND push_token IS NOT NULL`)
      .all(item.account_id) as { id: string }[];
    const insert = this.db.prepare(
      `INSERT INTO pushes (account_id, item_id, device_id, reason, scheduled_for, held, priority, message_row_id, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`
    );
    // A burst (e.g. an agent's daily run posting several items) arrives as the
    // first item plus one summary, not as a stack of separate alerts.
    const batchable = !isMessage && this.batchMs > 0 && priority === "normal" && scheduled === now;
    // The agent's hourly push budget (its tier). Past it, a push waits until the budget frees up, and
    // everything waiting by then arrives as one summary. Priorities above the tier's `budgeted` are exempt.
    const tier = TIERS[agent.tier];
    const budgeted = (tier.budgeted as readonly Priority[]).includes(priority);
    // What the budget has spent: pushes at a priority it covers that it let through. Exempt priorities
    // and pushes it held itself don't count, so neither can stretch a hold.
    const recent = this.db.prepare(
      `SELECT COUNT(DISTINCT p.item_id) AS n, MIN(p.created_at) AS first FROM pushes p JOIN items i ON i.id = p.item_id
        WHERE i.agent_id = ? AND p.device_id = ? AND p.item_id != ? AND p.created_at > ? AND p.cancelled_at IS NULL
          AND p.held != ${HELD_BUDGET} AND p.priority IN (SELECT value FROM json_each(?))`
    );
    const burst = this.db.prepare(
      `SELECT MIN(created_at) AS t FROM pushes WHERE device_id = ? AND item_id != ? AND held NOT IN (${HELD_QUIET}, ${HELD_BUDGET}) AND created_at > ?`
    );
    for (const d of devices) {
      if (scheduled > wanted) {
        insert.run(item.account_id, item.id, d.id, reason, scheduled, HELD_QUIET, priority, messageRowId, now);
        continue;
      }
      if (budgeted) {
        const r = recent.get(agent.id, d.id, item.id, now - HOUR, JSON.stringify(tier.budgeted)) as { n: number; first: number | null };
        if (r.n >= tier.pushesPerHour && r.first !== null) {
          insert.run(item.account_id, item.id, d.id, reason, Math.max(scheduled, r.first + HOUR), HELD_BUDGET, priority, messageRowId, now);
          continue;
        }
      }
      const anchor = batchable ? (burst.get(d.id, item.id, now - this.batchMs) as { t: number | null }).t : null;
      if (anchor != null) insert.run(item.account_id, item.id, d.id, reason, anchor + this.batchMs, HELD_BATCH, priority, messageRowId, now);
      else insert.run(item.account_id, item.id, d.id, reason, scheduled, 0, priority, messageRowId, now);
    }
  }

  private cancelPending(itemId: number): number {
    return this.db
      .prepare(`UPDATE pushes SET cancelled_at = ? WHERE item_id = ? AND sent_at IS NULL AND cancelled_at IS NULL`)
      .run(this.now(), itemId).changes;
  }

  /** Start a flush soon without awaiting it (used after writes). */
  private kick() {
    void this.flush().catch((err) => console.error("[push] flush failed:", err));
  }

  private expireItem(row: ItemRow, now: number) {
    this.db
      .prepare(`UPDATE items SET state = 'expired', closed_at = ?, closed_by = 'system', updated_at = ?, snooze_until = NULL WHERE id = ?`)
      .run(now, now, row.id);
    this.insertEvent(row, "expired", "system");
    this.cancelPending(row.id);
  }

  /**
   * The scheduler. Run every few seconds by the server, and directly by tests:
   * releases snoozes, expires items, applies retention once an hour, then sends
   * every due push.
   */
  async tick(): Promise<void> {
    const now = this.now();
    this.db.transaction(() => {
      const unsnooze = this.db.prepare(`SELECT * FROM items WHERE state = 'snoozed' AND snooze_until <= ?`).all(now) as ItemRow[];
      for (const row of unsnooze) {
        this.db.prepare(`UPDATE items SET state = 'open', snooze_until = NULL, updated_at = ? WHERE id = ?`).run(now, row.id);
        this.insertEvent(row, "unsnoozed", "system");
        const agent = this.db.prepare(`SELECT * FROM agents WHERE id = ?`).get(row.agent_id) as AgentRow;
        this.enqueue({ ...row, notify_at: null }, agent, "snooze_end");
      }
      const expire = this.db
        .prepare(`SELECT * FROM items WHERE state IN ('open', 'snoozed') AND expires_at <= ?`)
        .all(now) as ItemRow[];
      for (const row of expire) this.expireItem(row, now);
      this.queueRepeats(now);
    })();
    if (now - this.lastRetention >= HOUR) this.applyRetention();
    try {
      await this.flush();
    } finally {
      // A failed alert flush must not also stop the widgets from hearing about the change, and a
      // failure here must not replace the flush's error.
      try {
        await this.pokeWidgets(now);
      } catch (e) {
        console.error("[herald] widget push check failed:", e);
      }
    }
  }

  /** Per device: widget pushes APNs refused as a bad token in a row (see sendWidgetPush). */
  private widgetRejected = new Map<string, number>();

  /** Per account: what the inbox looked like at the last check, and when widgets were last pushed. */
  private widgetState = new Map<number, { seen: string; sentAt: number; pending: boolean }>();

  /**
   * Tells each device's widgets to fetch again when the account's items changed: any write (every
   * change moves updated_at, a removal changes the count), an item opened on some device (the widget
   * then clears its notifications too), or a scheduled item coming due. Covers
   * what sends no alert: low items, closes from anywhere, held pushes. At most one push per account
   * per WIDGET_EVERY; a change inside that window goes out when it ends. The first look after a
   * start only records the state.
   */
  private async pokeWidgets(now: number) {
    const rows = this.db
      .prepare(
        `SELECT a.id AS account_id, COUNT(i.id) AS n, MAX(i.updated_at) AS u, MAX(i.seen_at) AS s,
                SUM(CASE WHEN i.notify_at IS NOT NULL AND i.notify_at <= ? THEN 1 ELSE 0 END) AS due
           FROM accounts a LEFT JOIN items i ON i.account_id = a.id GROUP BY a.id`
      )
      .all(now) as { account_id: number; n: number; u: number; s: number | null; due: number }[];
    const send: number[] = [];
    for (const r of rows) {
      const seen = `${r.n}:${r.u}:${r.s}:${r.due}`;
      const st = this.widgetState.get(r.account_id);
      if (!st) {
        this.widgetState.set(r.account_id, { seen, sentAt: 0, pending: false });
        continue;
      }
      if (st.seen !== seen) {
        st.seen = seen;
        st.pending = true;
      }
      if (st.pending && now - st.sentAt >= WIDGET_EVERY) {
        st.pending = false;
        st.sentAt = now;
        send.push(r.account_id);
      }
    }
    for (const accountId of send) {
      const devices = this.db
        .prepare(`SELECT * FROM devices WHERE account_id = ? AND status = 'active' AND widget_token IS NOT NULL`)
        .all(accountId) as DeviceRow[];
      // Not awaited: a slow APNs must never hold up the rest of the tick (snooze releases, alerts).
      for (const d of devices) void this.sendWidgetPush(d);
    }
  }

  /**
   * One widget push. The widget token is WidgetKit's, but it lives in the same APNs environment as
   * the app's own token (both come from the same build and its aps-environment), so push_env serves
   * for both.
   */
  private async sendWidgetPush(d: DeviceRow) {
    const token = d.widget_token!;
    try {
      const r = await this.push.send(
        { token, env: d.push_env ?? "production" },
        { aps: { "content-changed": true }, herald: {} },
        { kind: "widgets" }
      );
      if (r.dead) {
        // Not cleared at the first refusal: a wrong topic or environment on our side would wipe every
        // widget token until each app registers again. Cleared after WIDGET_MAX_REJECTED in a row.
        const n = (this.widgetRejected.get(d.id) ?? 0) + 1;
        this.widgetRejected.set(d.id, n);
        console.warn(`[push] device ${d.id} widget token rejected (${r.reason}), ${n} in a row`);
        if (n >= WIDGET_MAX_REJECTED) {
          this.db.prepare(`UPDATE devices SET widget_token = NULL WHERE id = ? AND widget_token = ?`).run(d.id, token);
          this.widgetRejected.delete(d.id);
          console.warn(`[push] device ${d.id} widget token cleared`);
        }
        return;
      }
      if (r.ok) this.widgetRejected.delete(d.id);
      else console.warn(`[push] widget push to device ${d.id} failed: ${r.status} ${r.reason ?? ""}`);
    } catch (err) {
      console.warn(`[push] widget push to device ${d.id} failed:`, err);
    }
  }

  /**
   * Critical items not yet acknowledged alert again, REPEAT_EVERY after the last alert was sent, until
   * REPEAT_FOR after the alert started. Only once an alert has actually gone out, never while one is
   * still queued, and only while the agent may still send critical (a cap lowered since ends it).
   */
  private queueRepeats(now: number) {
    // An alert whose hour is up, or whose item is no longer open, is over: forget it.
    this.db
      .prepare(`UPDATE items SET repeat_from = NULL WHERE repeat_from IS NOT NULL AND (state != 'open' OR repeat_from + ? <= ?)`)
      .run(REPEAT_FOR, now);
    const due = this.db
      .prepare(
        `SELECT i.* FROM items i
          WHERE i.state = 'open' AND i.status = 0 AND i.repeat_from IS NOT NULL AND i.repeat_from <= ? AND ? < i.repeat_from + ?
            AND NOT EXISTS (SELECT 1 FROM pushes p WHERE p.item_id = i.id AND p.sent_at IS NULL AND p.cancelled_at IS NULL)
            AND (SELECT MAX(p.sent_at) FROM pushes p WHERE p.item_id = i.id AND p.reason != 'message' AND p.sent_at >= i.repeat_from) <= ?`
      )
      .all(now, now, REPEAT_FOR, now - REPEAT_EVERY) as ItemRow[];
    for (const row of due) {
      const agent = this.db.prepare(`SELECT * FROM agents WHERE id = ?`).get(row.agent_id) as AgentRow;
      if (this.effectivePriority({ priority: row.priority }, agent) !== "critical") {
        this.acknowledge(row.id);
        continue;
      }
      const devices = this.db
        .prepare(`SELECT id FROM devices WHERE account_id = ? AND status = 'active' AND push_token IS NOT NULL`)
        .all(row.account_id) as { id: string }[];
      const insert = this.db.prepare(
        `INSERT INTO pushes (account_id, item_id, device_id, reason, scheduled_for, held, priority, created_at)
         VALUES (?, ?, ?, 'repeat', ?, 0, 'critical', ?)`
      );
      // Straight in, with held = 0: repeats skip quiet hours, burst batching and the agent's push budget on
      // purpose. Critical already bypasses all three (it needs the admin's opt-in), and a pager that waits
      // for the morning is no pager. REPEAT_EVERY and REPEAT_FOR bound them instead.
      for (const d of devices) insert.run(row.account_id, row.id, d.id, now, now);
    }
  }

  /** Real deletes, per the retention table. Returns what it did, for logs and tests. */
  applyRetention() {
    const now = this.now();
    this.lastRetention = now;
    const visible = AGENT_VISIBLE.map((t) => `'${t}'`).join(",");
    const done = this.db.transaction(() => {
      const abandoned = this.db
        .prepare(
          `SELECT * FROM items WHERE state IN ('open', 'snoozed')
             AND last_posted_at <= CASE WHEN status = 1 THEN ? ELSE ? END`
        )
        .all(now - RETENTION.statusWithoutRepost, now - RETENTION.openWithoutRepost) as ItemRow[];
      for (const row of abandoned) this.expireItem(row, now);

      const contentDeleted = this.db
        .prepare(
          `UPDATE items SET envelope = NULL, preview = NULL, stored = 0, content_deleted_at = ?
           WHERE state NOT IN ('open', 'snoozed') AND closed_at <= ? AND content_deleted_at IS NULL
             AND NOT EXISTS (
               SELECT 1 FROM events e JOIN agents a ON a.id = e.agent_id
               WHERE e.item_id = items.id AND e.type IN ('answered', 'message') AND e.actor = 'human'
                 AND e.id > a.acked_through AND e.at > ?)`
        )
        .run(now, now - RETENTION.closedContent, now - RETENTION.unackedEvents).changes;
      this.dropOrphanImages();

      const tombstones = this.db
        .prepare(`SELECT id FROM items WHERE state NOT IN ('open', 'snoozed') AND closed_at <= ?`)
        .all(now - RETENTION.tombstone) as { id: number }[];
      for (const { id } of tombstones) {
        this.db.prepare(`DELETE FROM pushes WHERE item_id = ?`).run(id);
        this.db.prepare(`DELETE FROM events WHERE item_id = ?`).run(id);
        this.db.prepare(`DELETE FROM images WHERE item_id = ?`).run(id);
        this.db.prepare(`DELETE FROM messages WHERE item_id = ?`).run(id);
        this.db.prepare(`DELETE FROM items WHERE id = ?`).run(id);
      }

      const events =
        this.db
          .prepare(
            `DELETE FROM events WHERE at <= ? AND (type NOT IN (${visible})
               OR id <= (SELECT acked_through FROM agents WHERE agents.id = events.agent_id))`
          )
          .run(now - RETENTION.ackedEvents).changes +
        this.db.prepare(`DELETE FROM events WHERE at <= ?`).run(now - RETENTION.unackedEvents).changes;

      const pushes = this.db
        .prepare(`DELETE FROM pushes WHERE sent_at <= ? OR cancelled_at <= ?`)
        .run(now - RETENTION.pushes, now - RETENTION.pushes).changes;

      const gone = this.db
        .prepare(
          `SELECT id FROM devices WHERE (status = 'revoked' AND revoked_at <= ?) OR (status = 'pending' AND pending_until <= ?)`
        )
        .all(now - RETENTION.revokedDevices, now - RETENTION.pendingDevices) as { id: string }[];
      for (const { id } of gone) {
        this.db.prepare(`DELETE FROM pushes WHERE device_id = ?`).run(id);
        this.db.prepare(`UPDATE events SET device_id = NULL WHERE device_id = ?`).run(id);
        this.db.prepare(`DELETE FROM devices WHERE id = ?`).run(id);
      }
      return {
        expired: abandoned.length,
        content_deleted: contentDeleted,
        tombstones_deleted: tombstones.length,
        events_deleted: events,
        pushes_deleted: pushes,
        devices_deleted: gone.length,
      };
    })();
    if (Object.values(done).some((n) => n > 0)) console.log(`[retention] ${JSON.stringify(done)}`);
    return done;
  }

  /** Send every due push. Serialised: concurrent callers wait for one pass and trigger another. */
  flush(): Promise<void> {
    if (this.flushing) {
      this.flushAgain = true;
      return this.flushing;
    }
    this.flushing = (async () => {
      try {
        do {
          this.flushAgain = false;
          await this.flushOnce();
        } while (this.flushAgain);
      } finally {
        this.flushing = null;
      }
    })();
    return this.flushing;
  }

  private async flushOnce(): Promise<void> {
    const now = this.now();
    const due = this.db
      .prepare(`SELECT p.* FROM pushes p WHERE p.sent_at IS NULL AND p.cancelled_at IS NULL AND p.scheduled_for <= ? ORDER BY p.id`)
      .all(now) as PushRow[];
    if (due.length === 0) return;

    const byDevice = new Map<string, PushRow[]>();
    for (const p of due) {
      // Several pushes for one item on one device collapse to the latest.
      const list = byDevice.get(p.device_id) ?? [];
      const i = list.findIndex((q) => q.item_id === p.item_id);
      if (i >= 0) {
        this.markPush(list[i].id, { cancelled: true });
        list[i] = p;
      } else list.push(p);
      byDevice.set(p.device_id, list);
    }

    for (const [deviceId, pushes] of byDevice) {
      const device = this.deviceRow(deviceId);
      if (!device || device.status !== "active" || !device.push_token) {
        for (const p of pushes) this.markPush(p.id, { cancelled: true, error: "device gone" });
        continue;
      }
      const live: { push: PushRow; item: ItemRow & { agent_name: string } }[] = [];
      for (const p of pushes) {
        const item = this.db
          .prepare(`SELECT i.*, a.name AS agent_name FROM items i JOIN agents a ON a.id = i.agent_id WHERE i.id = ?`)
          .get(p.item_id) as ItemRow & { agent_name: string };
        const deliverable = p.reason === "message" ? item.state !== "deleted" && item.envelope !== null : item.state === "open";
        if (!deliverable) this.markPush(p.id, { cancelled: true, error: `item ${item.state}` });
        else live.push({ push: p, item });
      }
      if (live.length === 0) continue;

      const badge = this.badge(device.account_id);
      const sounds = this.sounds(device.account_id);
      const target = { token: device.push_token, env: device.push_env ?? "production" } as const;
      const held = live.filter((l) => l.push.held !== 0);

      // Several held pushes (quiet hours, or a burst) arrive as one summary.
      const batches: { pushes: PushRow[]; payload: ApnsPayload; collapseId?: string }[] = [];
      if (held.length > 1) {
        const quiet = held.some((l) => l.push.held === HELD_QUIET);
        const urgent = held.some((l) => l.push.priority === "high" || l.push.priority === "critical");
        const items = held.map((l) => ({
          id: l.item.id,
          agent: l.item.agent_name,
          key_id: l.item.key_id,
          ...(l.push.reason === "message" ? { reply: true as const } : {}),
        }));
        batches.push({ pushes: held.map((l) => l.push), payload: summaryPayload(items, badge, { quiet, urgent }, sounds), collapseId: `summary-${device.id}` });
      }
      for (const l of live) {
        if (held.length > 1 && l.push.held !== 0) continue;
        const it = l.item;
        if (l.push.reason === "message") {
          batches.push({
            pushes: [l.push],
            // The push's own priority: the item's, capped as when it was queued.
            payload: messagePayload({ id: it.id, key_id: it.key_id, agent: it.agent_name, priority: l.push.priority ?? it.priority }, badge, l.push.message_row_id ?? null, sounds),
            collapseId: `message-${it.id}`,
          });
          continue;
        }
        batches.push({
          pushes: [l.push],
          payload: itemPayload(
            // The push's own priority, so the human's and the admin's caps also cap sound and interruption level.
            { id: it.id, key_id: it.key_id, agent: it.agent_name, priority: l.push.priority ?? it.priority, revision: it.revision, preview: it.preview },
            badge,
            sounds
          ),
          collapseId: `item-${it.id}`,
        });
      }

      // Each device is isolated: a failure defers this device's remaining
      // pushes with backoff and moves on, so one bad device never blocks another.
      for (let i = 0; i < batches.length; i++) {
        const b = batches[i];
        const rest = batches.slice(i).flatMap((x) => x.pushes);
        let r: Awaited<ReturnType<PushTransport["send"]>>;
        try {
          r = await this.push.send(target, b.payload, { collapseId: b.collapseId });
        } catch (err) {
          // Network error or timeout. A timed-out request may still have been
          // delivered; the retry carries the same apns-collapse-id, so iOS
          // replaces the notification rather than showing it twice.
          console.error(`[push] send to device ${device.id} failed:`, (err as Error).message);
          this.deferPushes(rest, { giveUp: true, error: (err as Error).message });
          break;
        }
        if (r.status === 429 || r.status >= 500) {
          console.error(`[push] APNs ${r.status} ${r.reason ?? ""} for device ${device.id}; will retry`);
          this.deferPushes(rest, { giveUp: true, error: `${r.status} ${r.reason ?? ""}` });
          break;
        }
        if (r.status === 403) {
          // Our credentials are refused (InvalidProviderToken, TopicDisallowed,
          // ExpiredProviderToken, ...): e.g. a key restricted to another app's
          // topic. Every push would fail the same way, so keep them all pending,
          // never drop them, and say so loudly via /healthz.
          if (!this.pushErrors.has(target.env)) {
            console.error(`[push] APNs (${target.env}) refuses our credentials: 403 ${r.reason}. Pushes are held until fixed.`);
          }
          this.pushErrors.set(target.env, { at: iso(this.now())!, status: r.status, reason: r.reason });
          this.deferPushes(rest, { giveUp: false, error: `403 ${r.reason ?? ""}` });
          break;
        }
        this.pushErrors.delete(target.env);
        for (const p of b.pushes) this.markPush(p.id, { sent: true, status: r.status, apnsId: r.id, error: r.ok ? null : r.reason });
        if (r.dead) {
          console.warn(`[push] device ${device.id} token rejected (${r.reason}); clearing it`);
          this.db.prepare(`UPDATE devices SET push_token = NULL WHERE id = ?`).run(device.id);
          for (const p of batches.slice(i + 1).flatMap((x) => x.pushes)) this.markPush(p.id, { cancelled: true, error: "device token dead" });
          break;
        }
        if (!r.ok) console.error(`[push] APNs ${r.status} ${r.reason ?? ""} for device ${device.id}`);
      }
    }
  }

  /**
   * Reschedule pushes after a failed attempt: 10 s, 20 s, 40 s, … capped at
   * 10 minutes. Transient failures give up after MAX_PUSH_ATTEMPTS; credential
   * failures never do (the item is still in the app either way).
   */
  private deferPushes(pushes: PushRow[], opts: { giveUp: boolean; error: string }) {
    const now = this.now();
    for (const p of pushes) {
      const attempts = p.attempts + 1;
      if (opts.giveUp && attempts >= MAX_PUSH_ATTEMPTS) {
        this.db
          .prepare(`UPDATE pushes SET attempts = ?, cancelled_at = ?, error = ? WHERE id = ?`)
          .run(attempts, now, `gave up after ${attempts} attempts: ${opts.error}`, p.id);
        continue;
      }
      const delay = Math.min(10_000 * 2 ** (attempts - 1), 600_000);
      this.db.prepare(`UPDATE pushes SET attempts = ?, scheduled_for = ?, error = ? WHERE id = ?`).run(attempts, now + delay, opts.error, p.id);
    }
  }

  private markPush(id: number, r: { sent?: boolean; cancelled?: boolean; status?: number; apnsId?: string; error?: string | null }) {
    const now = this.now();
    this.db
      .prepare(`UPDATE pushes SET sent_at = ?, cancelled_at = ?, status = ?, apns_id = ?, error = ? WHERE id = ?`)
      .run(r.sent ? now : null, r.cancelled ? now : null, r.status ?? null, r.apnsId ?? null, r.error ?? null, id);
  }
}
