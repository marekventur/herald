# Running your own Herald

Herald has three parts: the server (this repository's `src/`), the `herald` CLI that agents use (`cli/`), and the
iPhone and Mac app (`apple/`). Running your own means your own server **and** your own build of the app: Apple
delivers pushes only when they are signed with the key of the app's own developer team, so you need an Apple
developer account, your own bundle IDs and an APNs key. The server's address travels in the setup QR code, so
the app needs no code changes for a different server, only your identifiers in `apple/Herald/project.yml`.

## Configuration

`server.js` loads `.env`, then `.env.local`, then `.env.<NODE_ENV>.local`, later files winning among themselves.
Anything already in the process environment wins over every file. None are committed.

**The server has no content key.** The CLI and the phones encrypt content end to end with the account key, which
exists only on the agent's machine (`~/.config/herald/key`), on the paired devices, and wherever you keep a backup
of it.

| variable | default | |
|---|---|---|
| `NODE_ENV` | | `production` turns on real pushes and the nightly backup. Anything else is a dev instance. |
| `PORT` / `HOST` | `3018` / `127.0.0.1` | put a TLS reverse proxy in front |
| `DATABASE_PATH` | `./data/app.db` | |
| `HERALD_PUBLIC_URL` | `http://127.0.0.1:$PORT` | the URL the CLI puts in a device's setup QR code |
| `HERALD_PUSH` | `apns` in production, else `log` | a dev instance pushes for real only if this is set to `apns` on purpose |
| `APNS_KEY_PATH`, `APNS_KEY_ID` | | your APNs `.p8` key |
| `APNS_TEAM_ID` | this project's team | your Apple team ID |
| `APNS_TOPIC` | `uk.computerthings.herald` | your app's bundle ID |
| `GCS_BACKUP_KEY_FILE` | | optional: a Google Cloud service-account key file for the nightly backup; without one, there's no backup |
| `GCS_BACKUP_BUCKET`, `GCS_BACKUP_OBJECT` | this project's bucket, `herald.db` | set the bucket to your own |

The defaults marked "this project's" belong to the hosted instance; a self-hosted server sets its own.

Keep key files outside the app's directory, readable only by the app's user. The APNs environment (sandbox or
production) is per device: the app reports it with its token. TestFlight and App Store builds use production;
development builds use sandbox.

**Reverse proxy:** long-polls (`herald wait`) hold a request open for up to two minutes, so the proxy must not cut
responses short. The server drops a request body that hasn't arrived within 30 s (120 s for an item upload); what
the slow client then sees is up to the proxy.

## First start

On the server, as the user the app runs as (not root: if root opens the database, it creates the `-wal` and `-shm`
files and the app can't write; the admin commands refuse to run as root for this reason):

```bash
npm ci
npm run admin -- bootstrap NAME    # prints the admin token once
```

On the agent's machine:

```bash
ln -s "$PWD/cli/herald.mjs" ~/bin/herald   # a link, not a copy: the CLI imports ../packages/client
mkdir -p ~/.config/herald && chmod 700 ~/.config/herald
echo '{"url": "https://herald.example.com"}' > ~/.config/herald/config.json
(umask 077; echo "hk_…" > ~/.config/herald/admin.token)

herald init                              # makes ~/.config/herald/key and registers its fingerprint
herald agent add assistant               # writes ~/.config/herald/assistant.token
herald device add "My iPhone"            # QR code for the app; waits until the phone has scanned it
herald device add "My Mac" --show-link  # a Mac has no camera: prints the link to click or paste instead
herald test --as assistant               # a synthetic question, to check the whole path
```

New agents start on the conservative `standard` tier and are capped at priority `high`; `herald agent set` changes
both ([api.md, Quotas](api.md#quotas)).

## Keys

**Run `herald key show` and `herald device add` yourself, in a terminal, never inside an agent session.** Their
output is the account key (the pairing link carries it too), and an agent's transcript keeps everything it saw.
Both refuse to print to a pipe or as JSON unless given `--print-secret`.

- **Back up the key** (`herald key show`) somewhere safe, such as a password manager. After rebuilding the agent's
  machine, `herald init --import KEY` restores it.
- **`herald key rotate`** makes a new key and keeps the old one as `key.prev`, so answers sealed with the old key can
  still be read. Then add each device again and revoke its old entry. Open items move to the new key the next time
  their agent posts them; until then the app lists them apart, under "Sealed with your old key". While `key.prev`
  exists, each post also deletes the old copy of its item if the human hasn't touched it. Once the old items are
  gone, delete `key.prev`.
- **Give an app its agent's key, not the account key**: `herald agent add quiz-app`, then
  `herald agent key quiz-app`. **Use a new agent** for this: an agent that posted with the account key and switches to
  its own key computes different key ids, so its open items can't be reached or read by it any more, and re-posting
  them makes duplicates. Close them first (`herald resolve`) if you do switch one. Store it as the app's secret, next to its token. Only that agent's items can be read
  with it. The command also tells the server the key's public `kid`, so the badge counts those items. After
  `herald key rotate`, run it again for each app: agent keys derive from the account key, and the rotation clears the
  registered kids. Phones need an app version
  that knows agent keys (December 2026 or later).
- **A lost key** makes everything on the server unreadable. Make a new one with `herald init --force`, add the
  devices again, and let agents re-post their open items. Unacked answers are lost.

## When the disk is nearly full

Below 1 GB free on the database's disk, or with the database over 2 GB, the server refuses writes that add data
(507 `storage_full`, CLI exit 8). Reads, resolving and deleting still work, and `GET /healthz` answers 503 with
`{"ok": false, "storage": "..."}`. Free space, and the limit clears within a minute by itself.

`GET /healthz` also answers 503 with `push_errors` while APNs refuses the server's credentials. Pushes are held,
not dropped, until that's fixed.

## Updating

Update the server before the CLI. The CLI from December 13, 2026 on relies on the server to make every reopen a new
version: with an older server, an earlier answer to a question reopened word for word could pass as current.

The CLI needs `packages/client/` beside `cli/`, as in the repository: keep the two together (a checkout, or a link to
`cli/herald.mjs` in one). A copy of `cli/herald.mjs` on its own fails with `ERR_MODULE_NOT_FOUND`.

Older CLIs kept a file per item in `~/.config/herald/state/<agent>/`. They are no longer used and can be deleted.

## Retention

The server is a relay, not an archive. An hourly pass applies this:

| What | Kept until | Then |
|---|---|---|
| Open item | closed, its `expires_at`, or 30 days without a re-post (a status: 90 days) | expires; the agent gets an `expired` event |
| Closed item's content | 7 days (up to 30 while an answer or message under it is unacked) | ciphertext deleted, tombstone stays |
| Tombstone | 90 days | deleted |
| Event | acked and 7 days old (unacked: 30 days) | deleted |
| Push record | 7 days | deleted |
| Revoked device | 30 days (its push token goes at once) | deleted |
| Device never activated | 1 day | deleted |

Closed items count towards their agent's stored-bytes quota until their content is deleted. An agent that reads
answers without ever acking them (with `herald get`, say) holds on to them for 30 days: ack, or `herald delete` the item.

`herald delete KEY` wipes an item's ciphertext, and its answers', at once. Backups keep what they captured for as
long as you keep them.
