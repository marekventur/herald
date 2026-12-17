# Widgets

An agent can put a live tile on the human's Home Screen: a **status item**. It's an item like any other
(sealed, posted under a key, updated in place), but it shows in a widget instead of the inbox and never
alerts. The agent sends the finished picture as a small tree of nodes; the phone only draws it. There is
no code and no template language on the phone: whatever logic a widget needs (sums, thresholds, what to
show) runs in the agent before it posts.

```sh
herald status today --title "Quiz Your Guests" --value "£148" --widget today.json
```

```js
await herald.post({ key: "today", kind: "status", title: "Quiz Your Guests", value: "£148", widget: tree });
```

The human adds a Herald **Status** widget and picks which status it shows. When the agent posts again, the
server pokes the phone's widgets (the same content-free "fetch again" push the inbox widget uses), and the
widget fetches and decrypts the new tree itself. The tree never travels in a push.

## What the server sees

The same as for any item: ciphertext, plus a plaintext `status: true` on the post. That flag only tells it
to treat the item as a status: no alert push (the widgets are still poked), not counted in the app's badge,
and it expires only after 90 days without a re-post (30 for other items). A re-post renews it, changed or not, so an
agent that keeps a status quiet for weeks re-posts it now and then. It counts as an open item for the agent's quota.
Messages under a status send no push either.

Until every phone and Mac on the account runs an app that can show statuses, the server refuses them (409,
`status_unsupported`, naming the devices). Treat that as "try again later", not as a failure: one phone that hasn't
been updated, or not opened since, holds up every new status on the account until it is. Only new statuses are
checked: re-posting one that exists always works, so it stays alive. A device added later on an old build therefore
still receives the statuses already there, and shows them as items it can't decrypt until it's updated.
Everything about the widget is inside the envelope.

## Status content

| Field | |
|---|---|
| `kind` | `"status"` |
| `title` | What it is, shown in the widget picker and as the fallback. Up to 200 characters. |
| `value` | Optional, up to 40 characters: the one number or word that matters (`"£148"`, `"3 open"`, `"OK"`). The Lock Screen shows `title` and `value`, and so does any size the tree can't fill. |
| `widget` | The tree (below). Optional: without one the widget shows `title` and `value`. |
| `links` | As for any item. The first one is where a tap on the widget goes, unless the tree says otherwise. |

A status can't have options, `allow_text`, `due` or images. `priority` is ignored. The human can dismiss a
status (the widget then shows that it's gone); posting it again with `reopen` brings it back.

## Sizes

A widget is one of four size classes, chosen by the human when they add it. Each class is a range, because
phones differ (and Android widgets can be resized):

| Class | When | iPhone | Smallest room checked (inside the 16 pt margin) |
|---|---|---|---|
| `small` | narrow and short | small | 109 × 109 |
| `wide` | 250 pt wide or more | medium | 260 × 109 |
| `tall` | 280 pt high or more | (none) | 109 × 260 |
| `large` | both | large, extra large | 260 × 279 |

Sizes are in points (dp on Android). One tree serves every class, the way Tailwind serves every screen:

- **`show`** on any node: the classes it appears in, `"wide"` or `["wide", "large"]`. Without it, everywhere.
- **`wide:`, `tall:`, `large:` prefixes** on any property override it in that class and up: `"size": 34,
  "wide:size": 48`. `wide:` applies in `wide` and `large`, `tall:` in `tall` and `large`, `large:` only in
  `large`. More specific wins: base, then `wide:`, then `tall:`, then `large:`.
- A part that needs a different layout in one class is two sibling nodes with opposite `show`.

Write for the smallest room and let more room add parts, rather than squeezing one layout into every class.
Most widgets show a hero value and a label in `small`, add a chart or a few rows in `wide`, and more rows in
`large`.

## Nodes

Every node is a JSON object with one **type key** (`stack`, `text`, ...) and some properties. Unknown keys are
an error, so typos are caught by `herald widget check`.

| Node | Type key and value | Properties |
|---|---|---|
| Stack | `"stack": "v" \| "h" \| "z"` | `children` (nodes), `spacing` (default 6), `align`: `start` `center` `end` (across the stack; for `z` also `top-start` `top-end` `bottom-start` `bottom-end`) |
| Text | `"text": "£148"` | `size` (11–64, default 15), `weight`: `regular` `medium` `semibold` `bold`, `color`, `lines` (1–6, default 1), `minScale` (0.5–1: may shrink to fit), `align`: `start` `center` `end`, `mono` (digits of equal width) |
| Live time | `"timer": "2026-12-24T18:00:00Z"` | `style`: `timer` (counts down to the time, then up from it: `1:04:09`) or `relative` (`in 3 hours`, `5 min ago`); `size`, `weight`, `color`, `align`. It keeps moving between posts. |
| Icon | `"icon": "heart"` | `size` (default 17), `color`. Names below. |
| Spacer | `"spacer": true` or a minimum length | Takes the slack along its stack. |
| Divider | `"divider": true` | `color` |
| Shape | `"shape": "rect" \| "circle" \| "capsule"` | `fill` (colour). Give it `width`/`height` or let it fill. |
| Path | `"path": "M0 1 L0.5 0.2 L1 0.6"` | Absolute `M L Q C Z` commands in 0–1 coordinates of its box (top left is 0 0). `fill`, or `stroke` and `lineWidth`. |
| Progress | `"progress": 0.4` | `style`: `bar` (default) or `ring`, `color`, `track`, `lineWidth` (ring) |
| Chart | `"chart": "line" \| "bar" \| "area"` | `data` (numbers, up to 60), `color`, `goal` (a dashed line at that value) |
| Dots | `"dots": [1, 0.5, 0, null, ...]` | Up to 400 marks: 0–1 is the strength of `color`, `null` a blank. `columns` (default 7), `color` |
| List | `"list": [row, row, ...]` | `rowHeight` (24–80, required), `spacing`. Shows as many whole rows as fit, in order; put what matters first. Up to 40 rows. |

**Properties on every node:** `show`, `padding` (a number, or `{"h": 8, "v": 4}`), `background` (colour),
`radius`, `width`, `height`, `fill` (`width`, `height` or `both`: take all the room along that axis),
`opacity` (0–1), `privacy` (true: hidden while the phone is locked: money, health, names), `open` (an
`https:` link a tap opens; on iPhone only the whole `small` widget can be tapped, so `open` on parts works
from `wide` up).

**Colours** are `#RRGGBB`, a pair `{"light": "#...", "dark": "#..."}`, or a role that follows the phone's
look: `primary` (the ink), `secondary`, `tertiary`, `accent`, `background`, and `red` `orange` `yellow`
`green` `teal` `blue` `purple` `pink` `gray`. Text needs 3:1 against what's behind it (4.5:1 below 18 pt);
the checker measures that wherever both colours are hex.

**Icons:** `check` `x` `plus` `minus` `star` `heart` `bell` `calendar` `clock` `timer` `money` `pound`
`dollar` `euro` `cart` `bag` `gift` `user` `users` `mail` `chat` `phone` `warning` `info` `question`
`arrow-up` `arrow-down` `arrow-right` `trend-up` `trend-down` `sun` `cloud` `rain` `snow` `moon` `bolt`
`flame` `drop` `leaf` `home` `car` `bus` `train` `plane` `bike` `walk` `pin` `globe` `flag` `trophy` `chart`
`server` `database` `code` `shield` `lock` `key` `camera` `music` `book` `doc` `link` `wifi` `battery`
`ring` `cake` `party`.

**Limits:** 300 nodes, 12 levels deep, the sealed item under the usual envelope limit.

## Example

```json
{
  "stack": "v", "align": "start", "fill": "both", "background": {"light": "#FFF6E5", "dark": "#2A2113"},
  "wide:stack": "h", "wide:spacing": 16, "large:stack": "v",
  "children": [
    {"stack": "v", "align": "start", "spacing": 2, "children": [
      {"text": "Today", "size": 13, "color": "secondary"},
      {"text": "£148", "size": 34, "wide:size": 48, "weight": "bold", "minScale": 0.6, "privacy": true},
      {"spacer": true},
      {"stack": "h", "spacing": 4, "children": [
        {"icon": "ring", "size": 13, "color": "pink"},
        {"text": "3 weddings", "size": 13}
      ]}
    ]},
    {"chart": "area", "data": [20, 40, 35, 80, 148], "color": "orange", "show": ["wide", "large"]},
    {"list": [
      {"text": "Anna & Ben, £49", "size": 13},
      {"text": "Chloe & Dev, £49", "size": 13}
    ], "rowHeight": 24, "show": ["tall", "large"]}
  ]
}
```

## Checking before posting

An agent can't see what it drew, so the client library lays the tree out before it posts:

```sh
herald widget check today.json            # lays out every class at its smallest room
herald widget check today.json --svg out/ # also draws out/small.svg, out/wide.svg, ...
```

`herald status` and the library's `post` run the same check and refuse a tree with errors: a node that
doesn't fit its room, text that can't fit its lines even shrunk to `minScale`, a list that shows no row,
unreadable contrast, unknown keys. Warnings (very small text, a class showing almost nothing) don't stop a
post. The checker's layout is a cautious model of the phone's, not the phone itself: when it passes, the
widget fits; the SVG is close, not exact.

The checker is a pure function of the tree, in `packages/client/widget.mjs` (`checkWidget`, `resolveWidget`,
`widgetSvg`), so an agent can call it in its own tests too.

## Not yet

Buttons that answer from the widget, images, and future states (a `timeline`) are planned. An Android app
would draw the same trees: nothing in the format is specific to the iPhone.
