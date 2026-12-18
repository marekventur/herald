// Types for index.mjs.

import type { Keys } from "./e2e.mjs";
export { E2EError } from "./e2e.mjs";

export type ErrorCode = "usage" | "auth" | "not_found" | "conflict" | "refused" | "network" | "key" | "other";

export class HeraldError extends Error {
  code: ErrorCode;
  /** The HTTP status, when the server answered. */
  status: number | null;
  /** The server's JSON error body, when there was one. */
  body: any;
}

export type Priority = "low" | "normal" | "high" | "critical";
export type State = "open" | "snoozed" | "answered" | "done" | "dismissed" | "expired" | "deleted";

export interface PostInput {
  /** The item's key: one per decision (`deploy-42`, not `deploy`). */
  key: string;
  title: string;
  body?: string | null;
  kind?: "notice" | "todo" | "question" | "status";
  options?: { id: string; label: string; recommended?: boolean }[];
  allow_text?: boolean;
  priority?: Priority;
  private?: boolean;
  group?: string | null;
  links?: { label: string; url: string }[];
  images?: { data: Buffer; alt?: string }[];
  /** ISO-8601. */
  due?: string | null;
  expires?: string | null;
  notify_at?: string | null;
  /** A status only: the one number or word that matters, up to 40 characters (docs/widgets.md). */
  value?: string | null;
  /** A status only: the widget tree, checked before it's sealed (docs/widgets.md). */
  widget?: import("./widget.mjs").WidgetNode | null;
}

export interface Answer {
  option_id?: string | null;
  option_label?: string | null;
  text?: string | null;
  /** Not approval when true: the person answered an older version, or it can't be shown otherwise. Ask again, under a new key. */
  stale?: boolean;
  stale_reason?: "server_flagged" | "no_shown_version" | "unknown_current_version" | "older_version";
  /** The server's record of which device answered. */
  device?: string;
  device_id?: string;
  at?: string;
  content_deleted?: true;
  error?: string;
  message?: string;
}

export interface Item {
  key: string | null;
  key_id: string;
  agent: string;
  priority: Priority;
  notify_at: string | null;
  expires: string | null;
  state: State;
  snooze_until: string | null;
  revision: number;
  created_at: string;
  updated_at: string;
  closed_at: string | null;
  closed_by: string | null;
  kind?: "notice" | "todo" | "question" | "status";
  title?: string;
  body?: string | null;
  options?: { id: string; label: string; recommended?: boolean }[] | null;
  allow_text?: boolean;
  private?: boolean;
  group?: string | null;
  links?: { label: string; url: string }[] | null;
  due?: string | null;
  value?: string | null;
  widget?: import("./widget.mjs").WidgetNode | null;
  answer?: Answer | null;
  messages?: { from: "human" | "agent"; text?: string; error?: string; at: string; device?: string; seen?: boolean }[];
  content_deleted?: true;
  error?: string;
  message?: string;
}

export interface Event extends Answer {
  id: number;
  /** Only when reading other agents' events. */
  agent?: string;
  /** Null when the item's content is gone or can't be read. */
  key: string | null;
  key_id: string;
  type: "answered" | "message" | "snoozed" | "done" | "dismissed" | "expired" | "reopened" | (string & {});
  device?: string;
  /** For `snoozed`. */
  until?: string;
  /** For `message`. */
  text?: string;
}

export interface Identity {
  agent: string;
  read_all: boolean;
}

export interface RequestOptions {
  timeoutMs?: number;
  onRateLimit?: (seconds: number) => void;
}

export function request(
  server: { url: string; token: string; fetch?: typeof fetch },
  method: string,
  path: string,
  body?: unknown,
  opts?: RequestOptions
): Promise<any>;

export class Herald {
  constructor(opts: {
    url: string;
    token: string;
    /** Raw (text or bytes) to read other agents' items sealed with their own keys; derived `Keys` can't derive those. */
    key?: string | Uint8Array | Keys;
    previousKey?: string | Uint8Array | Keys;
    identity?: Identity;
    /** Post private items unless an item says otherwise. Set it for an agent added with `--sensitive`. */
    private?: boolean;
    onRateLimit?: (seconds: number) => void;
    fetch?: typeof fetch;
  });
  readonly url: string;
  request(method: string, path: string, body?: unknown, opts?: RequestOptions): Promise<any>;
  identity(): Promise<Identity>;
  post(input: PostInput, opts?: { reopen?: boolean; realert?: boolean }): Promise<{ result: "created" | "updated" | "unchanged" | "reopened" | "closed"; item: any; warning?: string }>;
  resolve(key: string, state?: "done" | "dismissed"): Promise<any>;
  /** Pass the same `messageId` when retrying, or a retry can post the message twice. */
  reply(key: string, text: string, opts?: { close?: "done" | "dismissed"; messageId?: string }): Promise<{ item: any }>;
  delete(key: string): Promise<any>;
  list(opts?: { state?: string; agent?: string }): Promise<Item[]>;
  get(key: string, opts?: { agent?: string }): Promise<Item>;
  events(opts?: { since?: number | string; agents?: string | string[] }): Promise<Event[]>;
  wait(opts?: {
    /** Seconds; default: for ever. */
    timeout?: number;
    since?: number | string;
    agents?: string | string[];
    ackThrough?: number | string;
    onRetry?: (error: HeraldError, delayMs: number) => void;
  }): Promise<Event[]>;
  ack(through: number | string): Promise<{ acked_through: number }>;
}
