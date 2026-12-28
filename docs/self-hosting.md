# Running your own Herald

Herald has three parts: the server (this repository's `src/`), the `herald` CLI that agents use (`cli/`), and the
iPhone and Mac app (`apple/`). Running your own means your own server **and** your own build of the app: Apple
delivers pushes only when they are signed with the key of the app's own developer team, so you need an Apple
developer account, your own bundle IDs and an APNs key. The server's address travels in the setup QR code, but
your identifiers are in a few places: see [Building the app](#building-the-app).

You can try the server and the CLI first, without an Apple account: set `HERALD_PUSH=log`, and pushes only go to the
server's log.

You need Node 22 or later and git on both machines, and a domain name with a TLS certificate for the server: the app
only accepts `https`.

## Configuration

The server and the admin commands read `.env`, then `.env.local`, then `.env.<NODE_ENV>.local` in the folder they
start in, later files winning among themselves. Anything already in the process environment wins over every file.
None are committed. **Put everything in `.env`**, `NODE_ENV` included. The third file is chosen by the `NODE_ENV` of the
process environment only, so an admin command run without it would skip your `.env.production.local`, and could create
the account in a different database.

**The server has no content key.** The CLI and the phones encrypt content end to end with the account key, which
exists only on the agent's machine (`~/.config/herald/key`), on the paired devices, and wherever you keep a backup
of it.

| variable | default | |
|---|---|---|
| `NODE_ENV` | | `production` turns on real pushes and the nightly backup. Anything else is a dev instance. |
| `PORT` / `HOST` | `3018` / `127.0.0.1` | put a TLS reverse proxy in front |
| `DATABASE_PATH` | `./data/app.db` | |
| `HERALD_PUBLIC_URL` | `http://127.0.0.1:$PORT` | **set this**: the `https` address phones reach the server at. It goes into a device's setup QR code, and the app refuses plain `http` |
| `HERALD_PUSH` | `apns` in production, else `log` | a dev instance pushes for real only if this is set to `apns` on purpose |
| `APNS_KEY_PATH`, `APNS_KEY_ID` | | your APNs `.p8` key |
| `APNS_TEAM_ID` | this project's team | your Apple team ID |
| `APNS_TOPIC` | `uk.computerthings.herald` | your app's bundle ID |
| `GCS_BACKUP_KEY_FILE` | | optional: a Google Cloud service-account key file for the nightly backup; without one, there's no backup, and the log says so every night |
| `GCS_BACKUP_BUCKET`, `GCS_BACKUP_OBJECT` | this project's bucket, `herald.db` | set the bucket to your own |

The defaults marked "this project's" belong to the hosted instance; a self-hosted server sets its own.

Keep key files outside the app's directory, readable only by the app's user. The APNs environment (sandbox or
production) is per device: the app reports it with its token. TestFlight and App Store builds use production;
development builds use sandbox.

**Backups without Google Cloud:** don't copy the database file while the server runs, because recent writes are in the
`-wal` file beside it. Use `sqlite3 data/app.db ".backup 'copy.db'"`.

## First start

### The server

As the user the app runs as, not root: if root opens the database, it creates the `-wal` and `-shm` files and the app
can't write. The admin commands refuse to run as root for this reason.

```bash
git clone https://github.com/marekventur/herald.git && cd herald
npm ci

cat > .env <<'EOF'
NODE_ENV=production
HERALD_PUBLIC_URL=https://herald.example.com
HERALD_PUSH=log
EOF

npm run admin -- bootstrap NAME    # NAME labels the account, e.g. your own; prints the admin token once
npm start                          # listens on 127.0.0.1:3018
```

`HERALD_PUSH=log` is for trying it out. For real pushes, replace that line with your four `APNS_` settings. Without
either, the server stops at once with `APNs needs APNS_KEY_PATH…`.

To keep it running, use a process manager. With systemd, for example, in `/etc/systemd/system/herald.service`:

```ini
[Unit]
Description=Herald
After=network-online.target
Wants=network-online.target

[Service]
User=herald
WorkingDirectory=/srv/herald
ExecStart=/usr/bin/node server.js
Restart=on-failure

[Install]
WantedBy=multi-user.target
```

Run only one instance: it wakes waiting agents from memory.

**Reverse proxy:** long-polls (`herald wait`) hold a request open for up to two minutes, so the proxy must not cut
responses short. The server drops a request body that hasn't arrived within 30 s (120 s for an item upload); what
the slow client then sees is up to the proxy. Caddy needs no extra settings, and gets the certificate itself:

```
herald.example.com {
	reverse_proxy 127.0.0.1:3018
}
```

nginx cuts a silent response after 60 s by default: raise `proxy_read_timeout` to `150s`, and `client_max_body_size`
to `6m` for images.

Check it from another machine: `curl https://herald.example.com/healthz` answers `{"ok":true}`.

### The agent's machine

```bash
git clone https://github.com/marekventur/herald.git && cd herald
npm ci                                     # optional: only `herald device add` needs it, to draw the QR code
mkdir -p ~/bin                             # or any folder on your PATH
ln -s "$PWD/cli/herald.mjs" ~/bin/herald   # a link, not a copy: the CLI imports ../packages/client

mkdir -p ~/.config/herald && chmod 700 ~/.config/herald
echo '{"url": "https://herald.example.com"}' > ~/.config/herald/config.json
(umask 077; echo "hk_…" > ~/.config/herald/admin.token)   # the token `bootstrap` printed

herald init                              # makes ~/.config/herald/key and registers its fingerprint
herald agent add assistant               # writes ~/.config/herald/assistant.token
```

If `herald` isn't found, `~/bin` isn't on your `PATH`. Some systems add it only at the next login.

To check everything except the phone, post something and read it back:

```bash
herald post --as assistant --key hello --title "Hello"
herald list --as assistant --open
herald delete hello --as assistant
```

### The phone or Mac

With your own build of the app installed:

```bash
herald device add "My iPhone"            # QR code for the app; waits until the phone has scanned it
herald device add "My Mac" --show-link   # a Mac has no camera: prints the link to click or paste instead
herald test --as assistant               # posts a synthetic question; answer it on the phone
herald wait --as assistant --timeout 60  # prints your answer: "option_id":"yes"
```

The app warns that a self-hosted server "isn't your Herald server" unless you change `expectedHost` (see
[Building the app](#building-the-app)). Check that it shows the fingerprint `herald device add` printed.

New agents start on the conservative `standard` tier and are capped at priority `high`; `herald agent set` changes
both ([api.md, Quotas](api.md#quotas)). Pushes of priority `normal` are held between 22:30 and 07:30 in the phone's
time zone; change the quiet hours in the app's settings.

## Building the app

You need a Mac with Xcode, [XcodeGen](https://github.com/yonaskolb/XcodeGen) and a paid Apple developer account. In
`apple/Herald`, `xcodegen` writes `Herald.xcodeproj` from `project.yml`.

This project's team ID (`C44RY2DMX8`) and bundle ID (`uk.computerthings.herald`) are in these places. Replace both
everywhere:

| Where | What |
|---|---|
| `apple/Herald/project.yml` | `DEVELOPMENT_TEAM`, every `PRODUCT_BUNDLE_IDENTIFIER`, the `keychain-access-groups`, and the provisioning profile names |
| `apple/Herald/Shared/SetupStore.swift` | `accessGroup`: your team ID, then the same group as in `project.yml`. If the two differ, the app can't save its pairing |
| `apple/Herald/App/AppModel.swift` | `expectedHost`: your server's host name, so that pairing shows no warning |
| `apple/Herald/ExportOptions.plist`, `ExportOptions-macOS.plist` | team ID, bundle IDs and profile names, for App Store and TestFlight exports |
| the server's `.env` | `APNS_TEAM_ID`, and `APNS_TOPIC` = the app's bundle ID |

In your Apple developer account, register the app's bundle ID and those of its extensions (`.NotificationService`,
and `.Widget` on iOS). The app needs Push Notifications and Time Sensitive Notifications; the iOS widget needs Push
Notifications. Signing is manual, with an Apple Distribution certificate and one App Store profile per target.
`.github/workflows/ios.yml` and `macos.yml` show a complete build, with the secrets they need.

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

```bash
git pull && npm ci    # then restart the server; database migrations run at startup
```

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
