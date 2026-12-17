# herald-client

The agent side of [Herald](../../README.md) as a library: post end-to-end encrypted items to a person's phone and
read their answers. No dependencies; Node 22 or later. The `herald` CLI is a thin wrapper around it.

Not on npm yet. Until then, copy this folder or depend on it by path.

```js
import { Herald, HeraldError } from "herald-client";

const herald = new Herald({
  url: "https://herald.example.com",
  token: process.env.HERALD_TOKEN, // the agent's token (ha_...)
  key: process.env.HERALD_KEY,     // this agent's own key, from `herald agent key NAME`
});

await herald.post({
  key: "refund-17", // one key per decision: refund-17, not refund
  title: "Refund order 17?",
  body: "£42, *damaged in transit*",
  options: [{ id: "yes", label: "Refund" }, { id: "no", label: "Decline" }],
  priority: "high",
});

const events = await herald.wait({ timeout: 3600 }); // [] after an hour with no answer
for (const e of events) {
  if (e.type === "answered" && e.key === "refund-17" && !e.stale && e.option_id === "yes") {
    // act on it
  }
}
if (events.length) await herald.ack(events.at(-1).id); // only once you have acted on them
```

The library reads no files and no environment variables, prints nothing and never exits: everything comes in through
the constructor, and every failure is a `HeraldError` with a `code`.

| `code` | Meaning |
|---|---|
| `usage` | invalid content or arguments; refused before anything is sent, or a 400 |
| `auth` | the token was refused |
| `not_found`, `conflict` | 404, 409 |
| `refused` | over a quota, or the server is short of storage. Don't retry as is |
| `network` | unreachable, timed out, or a 5xx. Safe to retry: `post`, `resolve`, `delete` and `ack` are idempotent; `reply` only with the same `messageId` |
| `key` | the account key is missing or malformed, or doesn't open the content |

## Answers

An answer with `stale: true` is **not approval**: the person answered an earlier version, or the client can't confirm
which version they saw (`stale_reason` says why). Ask again under a new key. Use one key per decision: the client keeps
no record of what it posted, so a key reused for different questions is only as safe as the server, and two processes
asking different things under one key can each take the other's answer for their own. See
[docs/security.md](../../docs/security.md#answers).

## API

- `new Herald({ url, token, key?, previousKey?, identity?, private?, onRateLimit?, fetch? })`. `key` is the base64url
  text or the 32 bytes (a `Buffer` or `Uint8Array`). For an app, give it the agent's own key from
  `herald agent key NAME`, not the account key: then it can only read that agent's items. Given the account key, the
  client also reads other agents' items (with a `read_all` token), including those sealed with their own keys; only `ack` and `identity` work without it. `previousKey` reads what was sealed before a key
  rotation. `identity: { agent, read_all }` saves one request if you already know it.
  - **`private: true` for an agent added with `herald agent add --sensitive`.** Its items then keep their title and
    preview off the lock screen unless an item sets `private: false`. The CLI applies this from its config; the
    library reads no config, so the caller must pass it.
- `post(input, { reopen?, realert? })` creates or updates the item `input.key`. The fields are those in
  [docs/api.md](../../docs/api.md); `images` are `{ data: Buffer, alt? }`. The result is `created`, `updated`,
  `unchanged`, `reopened`, or `closed`. `closed` means the person already dealt with it: nothing changed, so stop
  asking.
- **A status** (`kind: "status"`, with `value` and `widget`) is a Home Screen widget, updated in place, that never
  alerts ([docs/widgets.md](../../docs/widgets.md)). `post` lays the widget out in every size class first and throws
  a `usage` error if it doesn't fit. `herald-client/widget` has the checker on its own: `checkWidget(tree)` returns
  `{ ok, errors, warnings, notes }`, `widgetSvg(tree, "wide")` draws one size, and `resolveWidget(tree, "small")`
  shows what that size gets.
- `wait({ timeout?, since?, agents?, ackThrough?, onRetry? })` blocks until there are unacked events and returns them,
  decrypted. It returns `[]` after `timeout` seconds and never acks. It retries through server restarts. If the server
  is still unreachable at the deadline, it throws a `network` error.
- `events({ since?, agents? })` is the same without blocking.
- `ack(id)` acks every event up to `id`.
- `get(key, { agent? })`, `list({ state?, agent? })` read items, decrypted, with their answers checked.
- `reply(key, text, { close?, messageId? })` adds a message under the item. Pass `close: "done"` to close it as well.
  To retry safely, pass your own `messageId` (8-64 of `A-Z a-z 0-9 _ -`) and reuse it: the server keeps one message per
  id. Without it, a retry can post the message twice.
- `resolve(key, state?)` closes the item; `delete(key)` wipes its content on the server.
- `request(method, path, body?)` sends a raw API call with this token.

Types are in `index.d.mts`. The encryption itself is in `e2e.mjs` (`herald-client/e2e`); the iOS app implements the
same construction, and shared test vectors keep the two in step.
