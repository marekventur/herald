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
- move an answer, message or image from one item to another, so an answer to one key never counts for another key.

They can replay an earlier version of an item, with the answer it got, **under the same key**. Callers rule that out by
using one key per decision: see [Answers](#answers).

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
  [api.md](api.md#encryption). `packages/client/e2e.mjs` is the reference implementation, and shared test vectors make the Swift
  app reproduce it byte for byte.
- Each device has its own id and secret (the server stores only a hash), so it can be revoked on its own, and every
  answer says which device gave it.
- **Agent keys** keep apps from holding the account key. `herald agent key NAME` derives a key for one agent from the
  account key ([api.md](api.md#encryption)). An app given that key reads and writes only that agent's items. If the
  app leaks it, the account key and every other agent's content stay safe. The phone and the CLI derive the same key
  themselves. To cut off a leaked agent key, revoke the agent and use a new name; rotating the account key replaces
  every agent key.
- `herald key rotate` makes a new key, keeps the old one for reading, and moves open items to the new key as their
  agents post them again.

## Answers

An answer is sealed by the phone for one agent and one item key, with the `mac` of the version it showed. The CLI
accepts it as current only if the server hasn't flagged it and that `mac` equals the one sealed inside the server's copy
of the item. Anything it can't confirm comes back `stale`, with a reason, and **a stale answer is not approval**.

What a malicious server can't do: read or invent an answer, change one, or pass an answer to one key off as an answer
to another.

**Accepted risk: replay under the same key.** The CLI keeps no record of what it posted, so it can't tell when a server
presents an earlier copy of an item together with the answer given to it, or an earlier answer to a question that was
asked again word for word. An honest server flags both. So **use one key per decision**: `deploy-42`, not `deploy`. A
Yes to `deploy-41` then can't count for `deploy-42`, whatever the server does. Where an answer authorises something
that can't be undone, don't reopen the question under the same key: ask under a new one.

Until December 13, 2026 the CLI did keep such a record, with a random value for every asking (review finding M5). It
was dropped on purpose: it only helped against a compromised server, tied an agent to one machine, and
was the most intricate code in the CLI.

## What the app opens

Item bodies are Markdown rendered without HTML. Links open only for `https:`, `mailto:` and Mail's `message:`
scheme; `http:` and anything else is shown but not opened. A link tapped in a status widget follows the same rule. A setup link (`herald://pair`) is never acted on without
asking, and the app shows the server's address and the key's fingerprint before it pairs.

## Abuse limits

Each agent has a tier with quotas on open items, stored bytes, writes per minute and images, plus a priority cap
(`high` by default) and a push budget, so one leaked agent token can't fill the disk or page the human all night
([api.md, Quotas](api.md#quotas)). Request bodies must arrive within 30 s (120 s for an item upload), unauthenticated
requests are refused before their body is read, and long-polls are capped per agent and end when the token is
revoked.

## Security review, December 2026

An internal review on 2026-12-09 found one high, five medium and eight low issues, plus three informational notes.
The code cites them by id. All high and medium findings were fixed; M5's fix was later replaced by a rule for callers:

| Id | Finding | Fix |
|---|---|---|
| H1 | Commands that print the account key or a pairing link printed them into an agent's transcript | `key show` and `device add` refuse to print secrets to a pipe or as JSON without `--print-secret`; the key was rotated |
| M1 | The app accepted setup links without asking, and item links were not filtered | Pairing asks first; links are filtered as above |
| M2 | One agent token could fill the server's disk | Tiers, quotas and a free-disk floor |
| M3, M4 | The server's files and process ran with more privilege than needed | Runs as its own user, files owned by root |
| M5 | A malicious server could replay an old answer when a question was asked again unchanged | First a random value per asking, kept by the CLI. Since December 13, 2026: one key per decision, and same-key replay is an accepted risk ([Answers](#answers)) |
| L1 | Bodies were read before the token was checked; no request timeout | Token first; body deadlines |
| L2 | No cap on long-polls, and a long-poll outlived revocation | A per-agent cap; revocation ends it |
| L8 | No rate limits, and agents chose their own priority | Write limits, a push budget and a priority cap |
| I2 | A malformed path escape answered 500 | 400 |

The other low findings are operational, or are metadata limits listed under "What the server sees".

## Reporting a vulnerability

See [SECURITY.md](../SECURITY.md).
