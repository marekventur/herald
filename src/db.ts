import Database from "better-sqlite3";
import fs from "node:fs";
import path from "node:path";

export type DB = Database.Database;

/**
 * Migrations run in order; PRAGMA user_version records how many have run.
 * Append only once an instance exists: never edit a migration that has run
 * anywhere but a test. (The v1 schema was replaced wholesale on 2026-12-07,
 * before any instance existed, when Herald moved to end-to-end encryption.)
 *
 * The server never sees content. `envelope`, `preview` and answer envelopes
 * are ciphertext made by the CLI or the phone with a key the server does not
 * have (packages/client/e2e.mjs). Clear columns are only what scheduling, authorisation
 * and retention need. All times are integer milliseconds since the epoch.
 */
export const MIGRATIONS: string[] = [
  `
  CREATE TABLE accounts (
    id                INTEGER PRIMARY KEY,
    name              TEXT NOT NULL,
    quiet_start       TEXT,            -- "HH:MM" local; NULL = no quiet hours
    quiet_end         TEXT,
    tz                TEXT NOT NULL DEFAULT 'Europe/London',
    tz_follows_device INTEGER NOT NULL DEFAULT 1,
    key_fingerprint   TEXT,            -- public; lets clients notice a key mismatch
    created_at        INTEGER NOT NULL
  );

  CREATE TABLE admin_tokens (
    id           INTEGER PRIMARY KEY,
    account_id   INTEGER NOT NULL REFERENCES accounts(id),
    token_hash   TEXT NOT NULL UNIQUE,
    label        TEXT,
    created_at   INTEGER NOT NULL,
    last_used_at INTEGER,
    revoked_at   INTEGER
  );

  CREATE TABLE agents (
    id            INTEGER PRIMARY KEY,
    account_id    INTEGER NOT NULL REFERENCES accounts(id),
    name          TEXT NOT NULL,
    max_priority  TEXT,                -- cap: 'low' = list only, no pushes
    acked_through INTEGER NOT NULL DEFAULT 0,
    created_at    INTEGER NOT NULL,
    revoked_at    INTEGER,
    UNIQUE (account_id, name)
  );

  CREATE TABLE agent_tokens (
    id           INTEGER PRIMARY KEY,
    agent_id     INTEGER NOT NULL REFERENCES agents(id),
    token_hash   TEXT NOT NULL UNIQUE,
    label        TEXT,
    read_all     INTEGER NOT NULL DEFAULT 0,   -- may read every agent's items and events (never ack them)
    created_at   INTEGER NOT NULL,
    last_used_at INTEGER,
    revoked_at   INTEGER
  );

  -- Pre-registered by the admin (herald device add). The CLI makes the UUID and
  -- the secret; the server only ever sees the secret's hash.
  CREATE TABLE devices (
    id            TEXT PRIMARY KEY,    -- UUID
    account_id    INTEGER NOT NULL REFERENCES accounts(id),
    name          TEXT NOT NULL,
    secret_hash   TEXT NOT NULL UNIQUE,
    status        TEXT NOT NULL,       -- pending | active | revoked
    pending_until INTEGER,             -- a pending device must be activated before this
    push_token    TEXT,
    push_env      TEXT,                -- sandbox | production
    tz            TEXT,
    app_version   TEXT,
    created_at    INTEGER NOT NULL,
    activated_at  INTEGER,
    last_seen_at  INTEGER,
    revoked_at    INTEGER
  );

  CREATE TABLE items (
    id                 INTEGER PRIMARY KEY,
    account_id         INTEGER NOT NULL REFERENCES accounts(id),
    agent_id           INTEGER NOT NULL REFERENCES agents(id),
    key_id             TEXT NOT NULL,  -- HMAC of the agent's key; the key itself stays with the agent
    envelope           TEXT,           -- ciphertext; NULL once deleted (retention or herald delete)
    preview            TEXT,           -- small ciphertext for the push payload
    content_mac        TEXT,
    priority           TEXT NOT NULL,
    notify_at          INTEGER,
    expires_at         INTEGER,
    state              TEXT NOT NULL,  -- open | snoozed | answered | done | dismissed | expired | deleted
    snooze_until       INTEGER,
    revision           INTEGER NOT NULL,
    last_posted_at     INTEGER NOT NULL,
    created_at         INTEGER NOT NULL,
    updated_at         INTEGER NOT NULL,
    closed_at          INTEGER,
    closed_by          TEXT,           -- 'agent' | 'system' | 'device:<uuid>'
    content_deleted_at INTEGER,
    UNIQUE (agent_id, key_id)
  );
  CREATE INDEX items_account_state ON items (account_id, state);

  CREATE TABLE events (
    id             INTEGER PRIMARY KEY AUTOINCREMENT,  -- the agents' cursor; never reused
    item_id        INTEGER NOT NULL REFERENCES items(id),
    agent_id       INTEGER NOT NULL REFERENCES agents(id),
    account_id     INTEGER NOT NULL REFERENCES accounts(id),
    type           TEXT NOT NULL,
    actor          TEXT NOT NULL,      -- human | agent | system
    device_id      TEXT,
    revision       INTEGER NOT NULL,   -- the item's revision when this happened
    shown_revision INTEGER,            -- answers: the revision the human saw
    stale          INTEGER NOT NULL DEFAULT 0,
    answer_id      TEXT,               -- answers: client-chosen, for idempotent retries
    envelope       TEXT,               -- answers: ciphertext from the phone
    until          INTEGER,            -- snoozes
    at             INTEGER NOT NULL
  );
  CREATE INDEX events_agent ON events (agent_id, id);
  CREATE INDEX events_item ON events (item_id, id);

  CREATE TABLE pushes (
    id            INTEGER PRIMARY KEY,
    account_id    INTEGER NOT NULL REFERENCES accounts(id),
    item_id       INTEGER NOT NULL REFERENCES items(id),
    device_id     TEXT NOT NULL REFERENCES devices(id),
    reason        TEXT NOT NULL,
    scheduled_for INTEGER NOT NULL,
    held          INTEGER NOT NULL DEFAULT 0,  -- 0 no, 1 quiet hours, 2 burst batching
    attempts      INTEGER NOT NULL DEFAULT 0,
    sent_at       INTEGER,
    cancelled_at  INTEGER,
    status        INTEGER,
    apns_id       TEXT,
    error         TEXT,
    created_at    INTEGER NOT NULL
  );
  CREATE INDEX pushes_pending ON pushes (scheduled_for) WHERE sent_at IS NULL AND cancelled_at IS NULL;
  `,
  // 2026-12-08: images. Ciphertext only (sealed by the CLI with the account key),
  // stored under an opaque keyed id; the item's own envelope lists them. Wiped
  // with the item's content.
  `
  CREATE TABLE images (
    item_id       INTEGER NOT NULL REFERENCES items(id),
    image_id      TEXT NOT NULL,
    envelope      TEXT NOT NULL,
    created_at    INTEGER NOT NULL,
    PRIMARY KEY (item_id, image_id)
  );
  `,
  // 2026-12-08: conversations. Messages under an item, either way, sealed with
  // the account key (the server stores ciphertext only). A human message is also
  // an event, so agents get it through wait; event_id says whether it was acked.
  `
  CREATE TABLE messages (
    id          INTEGER PRIMARY KEY,
    item_id     INTEGER NOT NULL REFERENCES items(id),
    sender      TEXT NOT NULL,      -- human | agent
    device_id   TEXT,               -- human messages: the phone it came from
    message_id  TEXT NOT NULL,      -- chosen by the sender; makes retries idempotent and is sealed into the AAD
    envelope    TEXT NOT NULL,
    event_id    INTEGER,            -- human messages: the agent's event
    created_at  INTEGER NOT NULL,
    UNIQUE (item_id, message_id)
  );
  `,
  // 2026-12-09: quota tiers and the admin's priority cap (security review M2, L8). New agents are
  // `standard`; agents that already exist move to `extended`, so their quotas don't shrink. Every agent,
  // existing ones included, is capped at `high` (the operator's choice): `critical` is an explicit admin
  // opt-in per agent, `herald agent set NAME --priority-cap critical`.
  `
  ALTER TABLE agents ADD COLUMN tier TEXT NOT NULL DEFAULT 'standard';
  ALTER TABLE agents ADD COLUMN priority_cap TEXT NOT NULL DEFAULT 'high';
  UPDATE agents SET tier = 'extended';

  -- What each item holds (envelope, preview, images, messages), kept on write so a quota check
  -- sums small integers through an index instead of reading every envelope.
  ALTER TABLE items ADD COLUMN stored INTEGER NOT NULL DEFAULT 0;
  ALTER TABLE images ADD COLUMN size INTEGER NOT NULL DEFAULT 0;
  UPDATE images SET size = LENGTH(envelope);
  UPDATE items SET stored =
      COALESCE(LENGTH(envelope), 0) + COALESCE(LENGTH(preview), 0)
    + (SELECT COALESCE(SUM(size), 0) FROM images WHERE item_id = items.id)
    + (SELECT COALESCE(SUM(LENGTH(envelope)), 0) FROM messages WHERE item_id = items.id)
    WHERE envelope IS NOT NULL;
  CREATE INDEX items_agent ON items (agent_id, state, stored);
  -- The priority a push was sent at, so the push budget counts only the priorities it covers.
  ALTER TABLE pushes ADD COLUMN priority TEXT;
  `,
  // 2026-12-09: a reply push names its message (messages.id). Acting on the notification marks the
  // item's agent replies read *up to* that message: replies to one item share a collapse id, so the
  // notification on screen stands for the newest one pushed so far. Null for pushes that aren't
  // replies, and for any queued before this migration; the app then goes by delivery time.
  `
  ALTER TABLE pushes ADD COLUMN message_row_id INTEGER;
  `,
  // 2026-12-09: notification sounds, per account. "default" is iOS's own sound, "none" is silent, any
  // other value is one of the app's bundled sounds (SOUNDS in push/payload.ts). `sound` is for normal
  // items, replies and summaries; `urgent_sound` for high and critical items. Low items stay silent.
  `
  ALTER TABLE accounts ADD COLUMN sound TEXT NOT NULL DEFAULT 'default';
  ALTER TABLE accounts ADD COLUMN urgent_sound TEXT NOT NULL DEFAULT 'default';
  `,
  // 2026-12-09: a critical item re-alerts until the human acknowledges it, like a pager. `repeat_from`
  // is when the current alert started (set when a push is queued at critical, cleared by anything the
  // human does with the item, including just opening it); repeats stop REPEAT_FOR after it.
  `
  ALTER TABLE items ADD COLUMN repeat_from INTEGER;
  `,
  // 2026-12-10: the device's WidgetKit push token (iOS/macOS 26+). A widget push carries no content,
  // only "fetch again"; it goes to the same APNs environment as the device's push_token.
  `
  ALTER TABLE devices ADD COLUMN widget_token TEXT;
  `,
  // 2026-12-10: when the human last opened the item on any device, so the others can take its
  // notifications away. Shown to devices only, never to agents; doesn't move updated_at (that
  // orders the inbox).
  `
  ALTER TABLE items ADD COLUMN seen_at INTEGER;
  `,
  // 2026-12-16: an agent that seals with its own key (derived from the account key for that agent, so an
  // app holds only its own) has that key's kid here. Public: it only tags envelopes. The badge counts an
  // item if its envelope carries the account key's kid or its agent's.
  `
  ALTER TABLE agents ADD COLUMN key_kid TEXT;
  `,
  // A status item (docs/widgets.md): shown in a Home Screen widget, never alerts, not in the badge, and not
  // expired for going without a re-post. Plaintext on purpose: the server must know not to alert.
  `
  ALTER TABLE items ADD COLUMN status INTEGER NOT NULL DEFAULT 0;
  `,
  // What a device's app can show, comma-separated ("status"). An app build that predates a feature sends
  // nothing, so the server can refuse what it would choke on.
  `
  ALTER TABLE devices ADD COLUMN features TEXT;
  `,
];

/** `upTo` is for tests that need a database as an older version left it. */
export function migrate(db: DB, upTo = MIGRATIONS.length): void {
  const current = db.pragma("user_version", { simple: true }) as number;
  for (let v = current; v < upTo; v++) {
    db.transaction(() => {
      db.exec(MIGRATIONS[v]);
      db.pragma(`user_version = ${v + 1}`);
    })();
  }
}

export function openDb(dbPath: string): DB {
  if (dbPath !== ":memory:") fs.mkdirSync(path.dirname(dbPath), { recursive: true });
  const db = new Database(dbPath);
  db.pragma("journal_mode = WAL");
  db.pragma("foreign_keys = ON");
  db.pragma("busy_timeout = 5000");
  migrate(db);
  return db;
}
