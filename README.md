# Herald

End-to-end encrypted push notifications and a to-do inbox for agent-to-human traffic. Agents post items, the human
answers with one tap, and the answer flows back to the agent. The server relays ciphertext only: the `herald` CLI
encrypts with an account key that never leaves the agent's machine except in a phone's setup QR code.

- [docs/security.md](docs/security.md): the threat model, what the server sees, and the security review
- [docs/api.md](docs/api.md): the HTTP API and the encryption format
- [docs/widgets.md](docs/widgets.md): status items, drawn in a Home Screen widget from a tree the agent sends
- [docs/self-hosting.md](docs/self-hosting.md): configuration, first start, keys, retention
- [SECURITY.md](SECURITY.md): reporting a vulnerability

## Layout

```
server.js            entry (pm2 runs this): env files, then tsx, then src/main.ts
src/                 the server: Express + better-sqlite3, TypeScript run by tsx (no build step)
  service.ts         items, events, devices, scheduler, retention, push dispatch
  app.ts             HTTP routes
  push/              APNs payloads and transports (apns, log stub)
cli/herald.mjs       the agent CLI: a thin wrapper around packages/client
packages/client/     the agent side as a library, no dependencies (README there)
  e2e.mjs            the encryption, agent side (the iOS app implements the same construction)
test/                node:test; `npm test` (also checks the cross-language vectors are current)
scripts/test-vectors.mjs   writes apple/HeraldCore/Tests/HeraldCoreTests/vectors.json from packages/client/e2e.mjs
apple/HeraldCore/    Swift package shared by the iOS app and its notification extension: crypto, models, setup
                     link. `swift test` there, on Linux or macOS; it must reproduce the CLI's envelopes byte for byte
```

## Develop

```bash
npm ci
npm run admin -- bootstrap dev     # prints an admin token
npm run dev                        # http://127.0.0.1:3018, pushes go to the log
npm test && npm run typecheck
```

## The CLI in one screen

```bash
export HERALD_AGENT=assistant         # token from ~/.config/herald/assistant.token

herald post --key signups-week-49 --title "Signups this week" --image chart.png --alt "Signups per day"
herald post --key apple-payout-bic --title "Confirm the new BIC?" \
  --option yes:Confirm --option no:"Not yet" --recommend yes \
  --link Gmail=https://mail.google.com/… --group Decisions --due +1d

herald wait --timeout 3600            # → [{"id":17,"key":"apple-payout-bic","type":"answered","option_id":"yes","stale":false,…}]
herald wait --agents assistant,ops --since 17   # with a read_all token: several agents' events, read only
herald ack 17                         # only after acting on it; or: herald wait --ack-through 17

herald reply ralf-draft "Shortened it; same options."   # a message under the item (the human can write too)
herald reply pr-12 "Merged, deployed ✓" --done           # close it with a note

herald resolve pr-12 --state done     # the agent closes its own item
herald delete pr-12                   # and wipes its content from the server now
herald list --open --all              # with a read_all token: every agent's open items
```

A **stale** answer (`"stale": true`, with a `stale_reason`) was given to an older version of the item, or the CLI
couldn't confirm it wasn't. Treat it as a reason to ask again, never as approval. Use one key per decision (`deploy-42`,
not `deploy`), so an answer can never be taken for an answer to something else.

`herald help` has the rest. Exit codes: 0 ok, 2 usage/invalid, 3 auth, 4 not found, 5 conflict, 6 key problem,
7 network/server.

## Self-hosting

Server, CLI and app are open source. Running your own means your own server and your own build of the app: Apple
only delivers pushes signed with the key of the app's own developer team, so you need your own Apple developer
account, bundle ID and APNs key. You can try the server and the CLI without any of that.
[docs/self-hosting.md](docs/self-hosting.md) goes through it step by step.
