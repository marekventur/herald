# Herald HTTP API (v1)

JSON over HTTPS. Every request carries `Authorization: Bearer <token>`. The token's prefix says what it is: `ha_`
agent, `hk_` admin, `hd_` device. Times are ISO-8601 strings; the server stores UTC.

**The server relays ciphertext.** Item content and answers are end-to-end encrypted with the account key, which the
server never sees (see [Encryption](#encryption)). Most clients should use the `herald` CLI or its library (`packages/client`), which do the
encryption, rather than this API directly.

Errors are always:

```json
{ "error": { "code": "invalid", "message": "envelope must be an hv1 envelope" } }
```

| HTTP | `code` | meaning |
|---|---|---|
| 400 | `invalid`, `invalid_json` | the request is wrong; retrying will not help |
| 401 | `unauthorized` | missing, unknown or revoked token, or a device whose activation window passed |
| 403 | `forbidden` | right token, wrong kind or scope (e.g. reading another agent's items without `read_all`) |
| 404 | `not_found` | no such item, agent, device or endpoint |
| 409 | `exists`, `item_closed` | conflicts with the current state |
| 413 | `too_large` | body over its limit: 6 MB for an item PUT, 32 KB for a message, 64 KB otherwise. Bodies are read only after the token is checked, so a bad token gets 401 first. |
| 429 | `too_many_waits` | more than 4 `events/wait` at once on one token |
| 429 | `rate_limited` | writing faster than the agent's tier allows. `Retry-After` (and `retry_after` in the body) says how many seconds to wait; the CLI waits and retries once. |
| 429 | `bad_token_blocked` | a wrong token, after more than 50 wrong tokens a minute from one address. Requests with a valid token are never blocked by it. The CLI treats it as an auth failure (exit 3): a stale token fails fast instead of retrying. |
| 429 | `quota` | over one of the agent's quotas; `quota`, `limit` and `tier` in the body say which. Retrying will not help until something is closed or deleted. The CLI exits 8. |
| 507 | `storage_full` | the server is short of disk; writes that add data are refused, reads still work. The CLI exits 8. |
| 5xx | `internal` | safe to retry: every write is idempotent |

### Quotas

Each agent has a **tier**, set by the admin (`herald agent set NAME --tier ...`). New agents are `standard`.

| | `standard` | `extended` |
|---|---|---|
| open or snoozed items | 20 | 200 |
| stored (envelopes, previews, images, messages) | 2 MB | 100 MB |
| image bytes stored per 24 h | none: no images | 50 MB |
| the agent's own messages per item | 20 | 200 |
| writes per minute (burst) | 10 (10) | 60 (20) |
| alerting pushes per hour | 6 | 20 |
| ...covering | `normal` and `high` | `normal` only |

Past the push budget nothing is dropped: the item is listed as usual, and its push waits until the hour frees up,
then arrives with any others as one summary. Priorities the budget doesn't cover always alert at once, so an
`extended` agent's `high` items are never held or summarised. Each agent also has a **priority cap** (default `high`); an item's
priority is the lowest of what it asks, the human's cap from the phone and the admin's cap. `critical` therefore
needs the admin to set the agent's cap to `critical`; no tier's push budget covers it.

`GET /healthz` (no auth) returns `{"ok": true}`, or **503** `{"ok": false, "storage": "..."}` while writes are refused
for lack of disk (less than 1 GB free, or the database over 2 GB), or **503** `{"ok": false, "push_errors":
{"production": {at, status, reason}}}` while APNs refuses the server's credentials in that environment. Pushes are held, not dropped, until
that's fixed.

## Encryption

One 32-byte **account key**, made by `herald init`. Three keys are derived from it with HKDF-SHA256 (empty salt):

| info | length | use |
|---|---|---|
| `herald/v1/enc` | 32 | AES-256-GCM for envelopes |
| `herald/v1/mac` | 32 | HMAC-SHA256 for `key_id` and `content_mac` |
| `herald/v1/fingerprint` | 8 | shown as `XXXX-XXXX-XXXX-XXXX` (uppercase hex); its first 4 bytes, lowercase hex, are the `kid` |

**Agent keys.** An agent can have its own key, derived from the account key:
`HKDF-SHA256(account key, salt empty, info "herald/v1/agent|<agent name>", 32 bytes)`. From it, the same three keys
are derived as above, so it has its own `kid`. An app given only its agent key can read and write only that agent's
items. The agent seals and computes `key_id`s with whichever key it holds. The phone and the account-key holder derive
the agent key themselves and open an envelope with whichever key its `kid` names. **The phone seals each answer and
human message with the key that sealed its item**, so the agent can read it whichever key it holds; agents without
their own key get the account key, as before. The server
learns an agent key's `kid` (`PATCH /v1/admin/agents/:name {key_kid}`, which `herald agent key` does), only so that
the badge counts that agent's items. Rotating the account key changes every agent key, and setting a new
fingerprint clears every `key_kid`.

**Envelope:** `hv1.<kid>.<base64url(nonce[12] | ciphertext | tag[16])>`. The plaintext is UTF-8 JSON. The layout is
CryptoKit's `AES.GCM.SealedBox.combined`. Every envelope is bound to where it belongs by its additional data:

| envelope | AAD |
|---|---|
| item | `herald/item/v1\|<agent>\|<key_id>` |
| preview | `herald/preview/v1\|<agent>\|<key_id>` |
| answer | `herald/answer/v1\|<agent>\|<key_id>` |
| image | `herald/image/v1\|<agent>\|<key_id>\|<image_id>` |
| message | `herald/message/v1\|<agent>\|<key_id>\|<sender>\|<message_id>` (`sender`: `human` or `agent`) |

An envelope copied to another item, agent or role fails to open.

**`key_id`:** the agent's own item key (`deploy-41`) never reaches the server. Instead:
`base64url(HMAC(mac, "key\0" + agent + "\0" + key)[0:16])`, 22 characters.

**`content_mac`:** a version id for the content, `base64url(HMAC(mac, "content\0" + canonical JSON)[0:16])`. It is
also sealed inside the item and preview envelopes as `mac`. The phone puts the `mac` it showed into the answer as
`shown_mac`, so the CLI can tell a stale answer even if the server lied about revisions.

**Item plaintext:** `{v: 1, key, mac, kind, title, body, options, allow_text, private, group, links, due}`. Items
posted before December 13, 2026 may also carry an `ask` field; readers ignore it.
**Preview plaintext** (≤ 2400 characters as an envelope, for the notification extension):
`{v: 1, kind, title, excerpt, options, allow_text, private, group, mac}`. The CLI shrinks the excerpt, then the title,
then drops the options until it fits.
**Answer plaintext:** `{v: 1, option_id, option_label, text, shown_mac, device_id, at}`.

`packages/client/e2e.mjs` is the reference implementation and its tests (`test/e2e.test.ts`) pin the construction.

## Items

An item is identified by `(agent, key_id)`. Content limits (title ≤ 200, body ≤ 20 000 markdown, 2–4 options (1–4 with `allow_text`) with
stable ids, ≤ 10 links with `https:`/`mailto:`/`message:` URLs (the app opens no others), …) are enforced by the CLI, since the server
can't read them. The server sees only:

| field | |
|---|---|
| `envelope` | the item, ≤ 160 000 characters |
| `preview` | ≤ 2400 characters, or `null` |
| `content_mac` | 22 characters |
| `priority` | `low` \| `normal` \| `high` \| `critical`. `low`: no push. `high`/`critical`: time-sensitive, ignore quiet hours. |
| `notify_at` | create now, push then |
| `expires_at` | the item closes as `expired` and the agent gets an `expired` event |

States: `open`, `snoozed`, and the closed states `answered`, `done`, `dismissed`, `expired`, `deleted`.

### Item as returned

```json
{
  "id": 12, "agent": "head-of-staff", "key_id": "q3J0…", "envelope": "hv1.…", "preview": "hv1.…",
  "content_mac": "…", "priority": "normal", "notify_at": null, "expires_at": null,
  "state": "answered", "snooze_until": null, "revision": 2,
  "created_at": "…", "updated_at": "…", "last_posted_at": "…", "closed_at": "…",
  "closed_by": "device:Sam's iPhone", "content_deleted": false, "status": false,
  "answer": { "envelope": "hv1.…", "answer_id": "…", "shown_revision": 2, "stale": false,
              "device": "Sam's iPhone", "device_id": "…", "at": "…" }
}
```

`closed_by` is `device:<name>`, `agent` or `system`. `content_deleted` is true once retention or `DELETE` has removed
the ciphertext; the row stays as a tombstone so a re-post stays closed.

## Agent endpoints (`ha_` token)

### `PUT /v1/items/:key_id`: create or update

Body: the fields above, plus these flags:

- `realert` (default false): if the content changed, push again. Without it an update is silent. A push that has not
  gone out yet (held by quiet hours, or waiting for `notify_at`) is always sent once, with the latest content.
- `reopen` (default false): the **only** way to reopen a closed item.
- `status` (default false): a status item, shown in a Home Screen widget instead of the inbox
  ([widgets.md](widgets.md)). It never alerts (the widgets are poked instead), doesn't count in the badge and expires
  only after 90 days without a re-post. Plaintext, so the server knows not to alert; the content (`kind:
  "status"`, `value`, `widget`) is sealed as usual. Each post sets it, so an item can become a status and back.
  A status counts as an open item for the agent's quota. It is refused with 409 `status_unsupported` while any active
  device's app hasn't reported `features` containing `status` (`PATCH /v1/devices/me`, sent with `app_version`): an
  older build would show it as an item it can't decrypt. Treat that 409 as "retry later": one device not yet updated
  holds up every status. The check is made at post time only, so a device added later on an old build still gets the
  statuses already there. Only a new status is checked: re-posting one that exists always works. The flag is what makes
  an item a status for the server: a raw-API client that seals `kind: "status"` without `status: true` gets an
  ordinary, alerting item (the client library and CLI always send both). A status expires after 90 days without a re-post instead of 30, messages under it send no
  push, and making an item a status ends a repeating critical alert.
- `images` (optional): `[{id, envelope}]`, at most 4, the item's whole image set. Each is one image (PNG or JPEG,
  at most 1 MB before encryption) sealed by the CLI with AAD `herald/image/v1|<agent>|<key_id>|<id>`. `id` is
  HMAC(mac key, `image\0<sha256>`) truncated like `key_id`, so it reveals nothing about the image. The item's own
  envelope lists the images as `images: [{id, sha256, mime, w, h, alt}]`, and the phone checks each decrypted image
  against that `sha256`. A changed post replaces the set; an `unchanged` or `closed` post leaves it alone. Images are
  deleted with the item's content. This route accepts bodies up to 6 MB; every other route accepts 256 KB.

| status | `result` | when |
|---|---|---|
| 201 | `created` | new key |
| 200 | `updated` | `content_mac` changed; `revision` + 1 |
| 200 | `unchanged` | same `content_mac`: no new revision, no push. Refreshes `last_posted_at`, which keeps the item from expiring. |
| 200 | `closed` | the item is closed and `reopen` was not set. **Nothing changed**; `item` shows the state and any answer. This is how an agent learns to stop asking. |
| 200 | `reopened` | `reopen: true` on a closed or deleted item; `revision` + 1, also when the content is the same. On an item that is still open, `reopen` does nothing. |

The response may also carry `warning`: for now only when the agent has its own key registered (`key_kid`) and the
envelope was sealed with another, which usually means the account key was used by mistake. The CLI prints it.

### `GET /v1/items?state=open|closed|<state>&agent=all|<name>`

This agent's items, newest first (max 500). `agent=` needs a token with the `read_all` grant.

### `GET /v1/items/:key_id?agent=<name>`

One item. `agent=` needs `read_all`.

### `POST /v1/items/:key_id/resolve`

`{"state": "done" | "dismissed"}` (default `done`). The agent closes its own item. Idempotent; produces no event in the
agent's own stream.

### `POST /v1/items/:key_id/messages`

`{"message_id", "envelope"}`: the agent's side of the conversation under its item. The envelope is
`{"v": 1, "text", "at"}` sealed with the message AAD (sender `agent`); text up to 8,000 characters. `message_id`
(8–64 characters of `A-Z a-z 0-9 _ -`) is chosen by the sender and makes retries idempotent. Allowed on closed items
(a closing note: `herald reply KEY "Merged ✓" --done`), not once the content is deleted (`409`). At most 200 messages
an item. Pushes `category: herald.message` with `herald.message: true`, never batched, and also for a `low` item
(someone is waiting for the reply); an agent capped at `low` still doesn't push. Talking never changes the item's
state.

The push also carries `herald.message_row_id`: the message's row id (not `message_id`, the sender's own id). Acting on
the notification marks the item's agent replies read **up to** that message, since replies to one item share a
collapse id and the notification on screen stands for the newest one pushed so far. The field is missing from summary
pushes and from pushes queued before it existed; the app then goes by the notification's delivery time.

Items carry their conversation as `messages: [{id, message_id, sender, envelope, at}]`, oldest first; human messages
add `device` and `seen` (the agent has acked the message's event). Deleting the item, or retention deleting its
content, deletes its messages.

### `DELETE /v1/items/:key_id`

Deletes the item's ciphertext and its answers' at once. The item becomes `deleted`, a tombstone; phones drop it at their
next sync.

### `POST /v1/items/:key_id/retire`

The same delete, but only for an item the human hasn't touched: still `open` or `snoozed`, and no answer or message from them (an answered item the agent reopened counts as touched).
Otherwise `409 touched` and nothing changes. The check and the delete are one transaction. The CLI uses this to
retire an item's copy under the previous key when it re-posts that key after a rotation. It is a separate route so
that a server without it answers 404 and nothing is deleted.

### Events: what the human did

| `type` | extra fields |
|---|---|
| `answered` | `answer` (as in the item, with its `envelope`) |
| `done`, `dismissed` | |
| `snoozed` | `until` |
| `expired` | (none; the clock did it) |
| `message` | `message: {message_id, envelope}`: the human wrote under the item (sender `human`) |
| `undone` | (none): the human took back their last `done`, `dismissed` or `snoozed` within 10 minutes; the item is open again |

Every event has `id` (monotonic, the cursor), `key_id`, `type`, `at`, `revision` (the item's at the time), `device`,
`device_id`, and `item: {content_mac, revision}` (the item now).

**Delivery is at-least-once.** Reading never acks. A per-agent `acked_through` cursor moves only on an explicit ack,
so an agent that dies between receiving an answer and acting on it gets the answer again.

**Stale answers.** An answer is never rejected for being out of date, because a lock-screen tap cannot refresh. The
server sets `answer.stale` when `shown_revision` (default 1) is older than the item's revision. In events it compares
with the revision at the time of reading, so an answer read after the question was reopened is stale. The CLI then decides,
**failing safe** (`judgeStale` in `packages/client/e2e.mjs`). An answer is current only if all of these hold:
- the server didn't flag it;
- the `shown_mac` sealed in the answer is present;
- that `shown_mac` equals the `mac` sealed inside the server's current item envelope.

Otherwise the answer is stale, with `stale_reason`:

| `stale_reason` | meaning |
|---|---|
| `server_flagged` | the server's revision check says so |
| `older_version` | the human saw an earlier version |
| `unknown_current_version` | the server's sealed copy is gone or unreadable |
| `no_shown_version` | the answer doesn't say what the human saw |

The server's unsealed `content_mac` is never used for this. **A stale answer is not approval**: re-ask.

An item's content, which holds its key's name and the version to check against, is kept for 7 days after it closes, and
up to 30 days while an answer or message under it is unacked. After that, or after `herald delete`, events carry
`key: null` with the `key_id`.

**Use one key per decision** (`deploy-42`, not `deploy`). The CLI keeps no record of what it posted, so a key that is
reused for different questions is only as safe as the server ([security.md](security.md#answers)), and two processes
asking different things under one key can each take the other's answer for their own.

- `GET /v1/events?after=<id>`: events after `id` (default: after `acked_through`). Returns
  `{"events": [...], "acked_through": N}`.
- `GET /v1/events/wait?after=<id>&timeout=<seconds>`: same, but blocks until at least one event exists or `timeout`
  passes (max 120 s, default 60). Returns `{"events": []}` on timeout. At most 4 at once per token (429 beyond).
  Revoking the agent wakes its waits, which then answer 401.
- Both take `agents=<name>,<name>`: the events of exactly those agents (include your own name to get yours too), in id
  order, each with an `agent` field; the response also echoes `agents`. Any name but your own needs `read_all` (403
  without it, 404 if there is no such agent). This only reads: it never acks, moves another agent's cursor or marks a
  message `seen`. Without `after`, each agent's events start after its own `acked_through`, so pass the last `id` you
  got as `after` to keep your place. The response's `acked_through` is always your own.
- `POST /v1/events/ack` `{"through": <id>}`: acks every one of this agent's own events up to and including `id`. Never moves backwards.

### `GET /v1/whoami`

`{"kind": "agent", "agent": "head-of-staff", "read_all": true, "account": {name, key_fingerprint, url}}`

## Admin endpoints (`hk_` token)

| | |
|---|---|
| `GET /v1/admin/account` | `{name, key_fingerprint, url}` |
| `PUT /v1/admin/account` | `{key_fingerprint}`: set by `herald init` and `key rotate`. Only the fingerprint, never the key. |
| `GET /v1/admin/agents` | list agents: `{name, max_priority, tier, priority_cap, key_kid, open_items, revoked}` |
| `PATCH /v1/admin/agents/:name` | `{tier?: "standard" \| "extended", priority_cap?: priority, key_kid?: 8 hex \| null}` → `{agent}`. `key_kid`: the kid of the agent's own key, if it has one ([Encryption](#encryption)); the badge counts its items. |
| `POST /v1/admin/agents` | `{name, read_all?, label?}` → `201 {agent, token}`; the token is shown once. Names: `[a-z0-9-]`, ≤ 48. |
| `POST /v1/admin/agents/:name/tokens` | `{read_all?, label?}` → another token for an existing agent |
| `POST /v1/admin/agents/:name/revoke` | revoke the agent and all its tokens |
| `GET /v1/admin/devices` | list devices |
| `POST /v1/admin/devices` | `{id: uuid, name, secret_hash: sha256 hex of the device token}` → `201 {device}`, status `pending`. The device must make its first request within 10 minutes. |
| `POST /v1/admin/devices/:id/revoke` | revoke a device: its token stops working, its push token is deleted, its pending pushes are cancelled |

## Device endpoints (`hd_` token; used by the app)

The app gets everything from the setup QR code,
`herald://pair?v=1&u=<server url>&d=<device uuid>&s=<device token>&k=<account key, base64url>`, which `herald device
add` prints. No device registration endpoint is open to the internet.

| | |
|---|---|
| `GET /v1/devices/me` | `{device, account: {name, key_fingerprint, url}}`. The app compares `key_fingerprint` with its own key's. The first authenticated request activates a pending device. |
| `PATCH /v1/devices/me` | `{push_token, push_env: sandbox\|production, widget_token, tz, app_version, features, name}`. `features` is what the app can show, comma-separated (`status`). A `tz` update moves the account's time zone when `tz_follows_device` is on. `widget_token` is the WidgetKit push token (hex; `""` or `null` clears it): whenever the account's items change, at most once a minute, the server sends it a content-free widget push (`{"aps": {"content-changed": true}}`) so the widget fetches again. |
| `GET /v1/inbox` | `{items, badge, key_fingerprint, server_time}`: open and snoozed items plus anything closed in the last 7 days. Items come without `preview` (`GET /v1/inbox/:id` has it). Gzipped if the request accepts it. |
| `POST /v1/inbox/sync` | `{known: {"<id>": "<etag>"}}` → `{items, gone, badge, key_fingerprint, server_time}`: the same list as `GET /v1/inbox`, as a difference from what the device has. `items` holds the new and changed ones, each with an `etag` to send next time; `gone` the known ids no longer listed (deleted, or closed too long ago). With nothing known, everything. Changes nothing, so it is safe to retry. |
| `GET /v1/inbox/:id` | the item plus `history` |
| `GET /v1/inbox/:id/images/:image_id` | `{envelope}`: one image, sealed (see `PUT /v1/items` above). The item's preview carries its first image's `{id, sha256, mime}` (not for private items), so the notification can show it. |
| `POST /v1/inbox/:id/answer` | `{envelope, answer_id, shown_revision}`. `answer_id` (8–64 characters, a UUID is fine) makes retries idempotent. `shown_revision` is the revision the human saw: the push carries it as `herald.revision`. A *different* answer to a closed item is `409 item_closed`. |
| `POST /v1/inbox/:id/messages` | `{envelope, message_id}`: the human writes under an item (sender `human`). Same rules as the agent's; becomes a `message` event for the agent. |
| `POST /v1/inbox/:id/done` / `dismiss` | idempotent |
| `POST /v1/inbox/:id/snooze` | `{for: "30m"\|"2h"\|"1d"}` or `{until: iso}`; default 1 h. When it ends, the item reopens and pushes again. |
| `POST /v1/inbox/:id/seen` | `{updated_at?}` → `{ok: true}`. The human has seen the item (the app sends it when an item is on screen): a critical item stops re-alerting. If `updated_at` (the item's, as the device showed it) equals the item's current one and the item changed since it was last seen, its `seen_at` (in `GET /v1/inbox` only, never shown to agents) moves to now, so the other devices clear its notifications. Doesn't move `updated_at`; idempotent. Done, dismiss, snooze and undo move `seen_at` too; an answer or a message does if it carries the `updated_at` the device showed and that is still current (a lock-screen reply sends none, so an unread agent message isn't cleared with it). |
| `POST /v1/inbox/:id/undo` | reopens an item the human marked done, dismissed or snoozed in the last 10 minutes, with no push; the agent gets an `undone` event. 409 `cannot_undo` (answered, expired, closed by the agent, deleted) or `undo_expired`. Idempotent. |
| `GET /v1/settings` / `PATCH /v1/settings` | `{quiet_start: "22:30", quiet_end: "07:30", tz, tz_follows_device, sound, urgent_sound}`; `null` start/end disables quiet hours. `urgent_sound` for whatever is pushed at high or critical (an item, a reply under such an item, a summary that holds one; after the per-agent caps) and `sound` for the rest are `default` (the system sound), `none`, or one of the app's bundled sounds: `chime`, `ping`, `bell`, `pulse`, `alert`. Low items are always silent. |
| `PATCH /v1/settings/agents/:name` | `{max_priority: low\|normal\|high\|critical\|null}`. `"low"` = list only. |

### Pushes

One APNs alert per device, with `apns-collapse-id: item-<id>` so an update replaces the earlier notification:

```json
{
  "aps": { "alert": { "title": "head-of-staff", "body": "New item" }, "badge": 3, "sound": "default",
           "mutable-content": 1, "category": "herald.e2e", "thread-id": "agent.head-of-staff",
           "interruption-level": "time-sensitive" },
  "herald": { "item_id": 12, "key_id": "q3J0…", "agent": "head-of-staff", "revision": 2, "preview": "hv1.…" }
}
```

The alert is generic. The app's Notification Service Extension decrypts `herald.preview` and replaces the title, body
and buttons before iOS shows it. If it can't (no key, or the preview was dropped to keep the payload under 4096
bytes), the generic text shows and the app syncs on open. `interruption-level` is `time-sensitive` for
everything above `low`, including agent messages and burst summaries; only the quiet-hours summary is `active`. A push held by quiet hours is sent when they end.

**Critical repeats until acknowledged.** An item pushed at `critical` (which needs the admin's opt-in for the
agent) alerts again every 3 minutes, for up to an hour after its alert started, like a pager. Anything the human
does with the item ends it: opening it in the app (`POST /v1/inbox/:id/seen`), answering, a message, done,
dismiss, snooze or undo. So does the item closing, or the agent's cap dropping below `critical`. A re-alert
(`--realert`, a reopen, a snooze ending, or an update that raises the item to critical) starts a new hour. Replies under the item alert once, as always. Repeats skip quiet hours, batching and the push budget, as critical
always does; the 3 minutes and the hour bound them.

**Bursts are batched.** The first `normal` push to a device goes out at once. Further `normal` pushes to it within
the next 90 seconds are held and sent when that window ends. `high`/`critical` never wait, and an item with a future
`notify_at` is pushed at that time on its own. Several held pushes for one device (a burst, or quiet hours) arrive as one summary push:
`herald: {summary: N, items: [{id, agent, key_id}, …]}` (up to 20), with `mutable-content: 1`. The extension fetches
those items and shows their titles ("head-of-staff: 3 new", one line each). A single held push goes out as a normal
item push, with its buttons. An agent that posts five items in a daily run therefore produces two alerts: the first
item and a summary.
