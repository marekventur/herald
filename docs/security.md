# Security

Herald relays messages between agents and a person's phones. The design goal is that the relay can be run by
someone you don't fully trust, and still can't read or forge what passes through it.

## Threat model

**Trusted:** the machines that hold the account key, which are the agent's machine (where the `herald` CLI runs)
and the paired phones and Macs.

**Not trusted for content:** the server, its database, its backups, its operator and anyone with root on its host.
They see ciphertext and metadata only. They can delay, drop or withhold messages, but they cannot:
- read an item, an answer, a message or an image;
- forge an item, an answer or a message;
- move an answer, message or image from one item to another;
- pass off an answer to an earlier version, or an earlier asking, of a question as an answer to the current one.

Apple's push service sees what the server sends it (below).

## What the server sees

Metadata, by design, because it schedules and routes:
- agent names, which also appear in push alert titles before the notification extension replaces them;
- opaque item ids (an HMAC of the agent's item key, never the key itself);
- priority, state, revision counters, `notify_at` / `expires_at` / snooze times, and every timestamp;
- which device answered or acted, and the devices' push tokens and time zones;
- ciphertext sizes, which can hint at which option was chosen when the option labels differ in length;
- state changes without content: `done`, `dismissed`, `snoozed` and `expired` carry no ciphertext.

## Keys and envelopes

- One **account key** (32 random bytes) is made by `herald init` on the agent's machine and never sent to the
  server. It reaches a phone only inside the setup QR code, from the terminal to the camera. HKDF-SHA256 derives an
  encryption key, a MAC key and a public fingerprint, which the CLI and the app both show for comparison.
- Every piece of content is an **AES-256-GCM envelope** whose additional authenticated data binds it to its place:
  agent, item id and, for messages and images, the sender and message or image id. The construction is in
  [api.md](api.md#encryption). `cli/e2e.mjs` is the reference implementation, and shared test vectors make the Swift
  app reproduce it byte for byte.
- Each device has its own id and secret (the server stores only a hash), so it can be revoked on its own, and every
  answer says which device gave it.
- `herald key rotate` makes a new key, keeps the old one for reading, and moves open items to the new key as their
  agents post them again.

## Answers that can't be replayed

An answer is sealed by the phone with the `mac` of the item version it showed. The CLI accepts an answer as
current only if that `mac` equals every current version it knows: its own record of what it posted, and the `mac`
sealed inside the server's copy of the item. Anything it can't confirm comes back `stale`, with a reason, and **a
stale answer is not approval**.

Each asking also carries a random `ask` value sealed into the item and its `mac`, new for every new question and
every reopen. Asking the same question again, word for word, therefore has a new `mac`, and an answer to the
earlier asking is stale. The CLI saves a new `ask` before sending it, and treats every answer as stale
(`pending_version`) until the server has confirmed the new asking.

**Residual risk:** if the CLI has lost its local record, a malicious server could present an older sealed copy of
an item as current. Ruling that out needs signed, monotonic versions.

## What the app opens

Item bodies are Markdown rendered without HTML. Links open only for `https:`, `mailto:` and Mail's `message:`
scheme; `http:` and anything else is shown but not opened. A setup link (`herald://pair`) is never acted on without
asking, and the app shows the server's address and the key's fingerprint before it pairs.

## Abuse limits

Each agent has a tier with quotas on open items, stored bytes, writes per minute and images, plus a priority cap
(`high` by default) and a push budget, so one leaked agent token can't fill the disk or page the human all night
([api.md, Quotas](api.md#quotas)). Request bodies must arrive within 30 s (120 s for an item upload), unauthenticated
requests are refused before their body is read, and long-polls are capped per agent and end when the token is
revoked.

## Security review, December 2026

An internal review on 2026-12-09 found one high, five medium and eight low issues, plus three informational notes.
The code cites them by id. All high and medium findings are fixed:

| Id | Finding | Fix |
|---|---|---|
| H1 | Commands that print the account key or a pairing link printed them into an agent's transcript | `key show` and `device add` refuse to print secrets to a pipe or as JSON without `--print-secret`; the key was rotated |
| M1 | The app accepted setup links without asking, and item links were not filtered | Pairing asks first; links are filtered as above |
| M2 | One agent token could fill the server's disk | Tiers, quotas and a free-disk floor |
| M3, M4 | The server's files and process ran with more privilege than needed | Runs as its own user, files owned by root |
| M5 | A malicious server could replay an old answer when a question was asked again unchanged | The per-asking `ask` value, above |
| L1 | Bodies were read before the token was checked; no request timeout | Token first; body deadlines |
| L2 | No cap on long-polls, and a long-poll outlived revocation | A per-agent cap; revocation ends it |
| L8 | No rate limits, and agents chose their own priority | Write limits, a push budget and a priority cap |
| I2 | A malformed path escape answered 500 | 400 |

The other low findings are operational, or are metadata limits listed under "What the server sees".

## Reporting a vulnerability

See [SECURITY.md](../SECURITY.md).
