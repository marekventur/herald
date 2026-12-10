import type { Priority } from "../model.ts";

/**
 * APNs payloads. The server cannot read content, so every push carries a
 * generic alert plus the encrypted preview; the app's Notification Service
 * Extension (mutable-content: 1) decrypts the preview, replaces the text and
 * sets the category for the item's options. If the extension can't decrypt,
 * the generic text shows: nothing readable is lost or leaked.
 */

export interface ApnsPayload {
  aps: Record<string, unknown>;
  herald: Record<string, unknown>;
}

export interface PushableItem {
  id: number;
  key_id: string;
  agent: string;
  priority: Priority;
  revision: number;
  preview: string | null;
}

/**
 * Sound choices. "default" is iOS's own, "none" is silent, the rest are bundled with the app as
 * `<name>.caf` (apple/Herald/App/Sounds, made by apple/sounds/make.py).
 */
export const SOUNDS = ["default", "none", "chime", "ping", "bell", "pulse", "alert"] as const;
export type Sound = (typeof SOUNDS)[number];

/**
 * The account's choices: `urgent` for anything pushed at high or critical (an item, a reply under such an
 * item, or a summary that holds one, so a silenced Normal can't swallow an urgent item); `normal` for the
 * rest. "Pushed at" is the effective priority, after the human's and the admin's caps.
 */
export interface SoundChoice {
  normal: Sound;
  urgent: Sound;
}

export const DEFAULT_SOUNDS: SoundChoice = { normal: "default", urgent: "default" };

/** `aps.sound` for a choice: omitted when silent. */
export function apsSound(sound: Sound): string | undefined {
  if (sound === "none") return undefined;
  return sound === "default" ? "default" : `${sound}.caf`;
}

/** APNs rejects payloads over 4096 bytes. */
export const APNS_MAX_BYTES = 4096;

/** The app registers this as an Open/Snooze category; the extension swaps in the item's own. */
export const E2E_CATEGORY = "herald.e2e";

/**
 * Agents push when they need the human, so everything above `low` is
 * time-sensitive: it shows through Focus and skips the scheduled summary.
 * iOS honours this only when the app has the time-sensitive entitlement;
 * without it the push arrives as `active`.
 */
export function interruptionLevel(priority: string): "active" | "time-sensitive" {
  return priority === "low" ? "active" : "time-sensitive";
}

export function itemPayload(item: PushableItem, badge: number, sounds: SoundChoice = DEFAULT_SOUNDS): ApnsPayload {
  const sound =
    item.priority === "low" ? undefined : apsSound(item.priority === "normal" ? sounds.normal : sounds.urgent);
  const payload: ApnsPayload = {
    aps: {
      alert: { title: item.agent, body: "New item" },
      badge,
      sound,
      "mutable-content": 1,
      category: E2E_CATEGORY,
      "thread-id": `agent.${item.agent}`,
      "interruption-level": interruptionLevel(item.priority),
    },
    herald: { item_id: item.id, key_id: item.key_id, agent: item.agent, revision: item.revision, preview: item.preview },
  };
  // The extension fetches the item itself if the preview doesn't fit.
  if (Buffer.byteLength(JSON.stringify(payload)) > APNS_MAX_BYTES) payload.herald.preview = null;
  return payload;
}

/** Lock-screen category for a message: Reply (text) and Open. */
export const MESSAGE_CATEGORY = "herald.message";

/**
 * An agent's reply under an item. The text is generic; the extension fetches
 * the item and shows the newest agent message, decrypted.
 */
export function messagePayload(
  item: { id: number; key_id: string; agent: string; priority?: Priority },
  badge: number,
  messageRowId: number | null = null,
  sounds: SoundChoice = DEFAULT_SOUNDS
): ApnsPayload {
  return {
    aps: {
      alert: { title: item.agent, body: "New message" },
      badge,
      sound: apsSound(item.priority === "high" || item.priority === "critical" ? sounds.urgent : sounds.normal),
      "mutable-content": 1,
      category: MESSAGE_CATEGORY,
      "thread-id": `agent.${item.agent}`,
      "interruption-level": "time-sensitive",
    },
    // message_row_id: the reply's row id (not message_id, the sender's own string id). Acting on the
    // notification marks the item's agent replies read up to it: replies share a collapse id, so the
    // one on screen stands for the newest pushed so far. Missing from summary pushes and from pushes
    // queued before the field existed; the app then goes by delivery time.
    herald: {
      item_id: item.id, key_id: item.key_id, agent: item.agent, message: true,
      ...(messageRowId !== null ? { message_row_id: messageRowId } : {}),
    },
  };
}

export interface SummaryItem {
  id: number;
  agent: string;
  key_id: string;
  /** A held agent reply rather than the item itself: the app keeps the summary until it's read. */
  reply?: true;
}

/** Most items listed in a summary push (the extension shows a few titles and "+N more"). */
export const SUMMARY_MAX_ITEMS = 20;

/**
 * One push for several held items. The server can't read titles, so the text
 * is generic; the extension fetches the listed items and writes their titles.
 */
export function summaryPayload(
  items: SummaryItem[],
  badge: number,
  opts: { quiet: boolean; urgent?: boolean },
  sounds: SoundChoice = DEFAULT_SOUNDS
): ApnsPayload {
  const agents = [...new Set(items.map((i) => i.agent))];
  const n = items.length;
  return {
    aps: {
      alert: {
        title: agents.length === 1 ? agents[0] : "Herald",
        body: opts.quiet ? `${n} items arrived during quiet hours` : `${n} new items`,
      },
      badge,
      sound: apsSound(opts.urgent ? sounds.urgent : sounds.normal),
      "mutable-content": 1,
      category: "herald.open",
      "thread-id": agents.length === 1 ? `agent.${agents[0]}` : "herald.summary",
      // What piled up overnight can wait for the morning summary; a burst can't.
      "interruption-level": opts.quiet ? "active" : "time-sensitive",
    },
    herald: { summary: n, items: items.slice(0, SUMMARY_MAX_ITEMS) },
  };
}
