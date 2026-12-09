// Types for cli/e2e.mjs, so the TypeScript tests can use it.

export interface Keys {
  enc: Buffer;
  mac: Buffer;
  kid: string;
  fingerprint: string;
}

export interface Option {
  id: string;
  label: string;
  recommended?: boolean;
}

export interface Content {
  key: string;
  kind: "notice" | "todo" | "question";
  title: string;
  body: string | null;
  options: Option[] | null;
  allow_text: boolean;
  priority: "low" | "normal" | "high" | "critical";
  private: boolean;
  group: string | null;
  links: { label: string; url: string }[] | null;
  images: ContentImage[] | null;
  due: string | null;
  expires: string | null;
  notify_at: string | null;
  /** Per-ask value (security review M5); set by the CLI, not by validateContent. */
  ask?: string;
}

export interface ContentImage {
  sha256: string;
  mime: "image/png" | "image/jpeg";
  w: number | null;
  h: number | null;
  alt: string | null;
  data: Buffer;
}

export interface Sealed {
  key_id: string;
  envelope: string;
  preview: string | null;
  content_mac: string;
  images: { id: string; envelope: string }[] | null;
}

export const ENVELOPE_RE: RegExp;
export const PREVIEW_MAX: number;
export const MAX_IMAGES: number;
export const IMAGE_MAX_BYTES: number;
export class E2EError extends Error {
  code: "key_mismatch" | "bad_envelope" | "invalid";
}
export function newAccountKey(): Buffer;
export function encodeKey(key: Buffer): string;
export function decodeKey(text: string): Buffer;
export function deriveKeys(key: Buffer): Keys;
export const aad: {
  item(agent: string, keyId: string): string;
  preview(agent: string, keyId: string): string;
  answer(agent: string, keyId: string): string;
  image(agent: string, keyId: string, imageId: string): string;
  message(agent: string, keyId: string, sender: "human" | "agent", messageId: string): string;
};
export function seal(keys: Keys, additionalData: string, value: unknown, nonce?: Buffer): string;
export function sealBytes(keys: Keys, additionalData: string, bytes: Buffer, nonce?: Buffer): string;
export function openBytes(keys: Keys, additionalData: string, envelope: string): Buffer;
export function imageId(keys: Keys, sha256: string): string;
export function sniffImage(data: Buffer): { mime: "image/png" | "image/jpeg"; w: number | null; h: number | null } | null;
export function envelopeKid(envelope: string): string | null;
export function open(keys: Keys, additionalData: string, envelope: string): any;
export function openAny(keyring: Keys[], additionalData: string, envelope: string): any;
export function keyId(keys: Keys, agent: string, key: string): string;
export function contentMac(keys: Keys, content: Content): string;
export function newAsk(): string;
export function validateKey(key: string): string;
export function validateContent(key: string, input: Record<string, unknown>): Content;
export function canonicalContent(content: Content): string;
export function excerpt(markdown: string | null, max?: number): string | null;
export function encryptItem(keys: Keys, agent: string, content: Content, opts?: { imageNonce?: (n: number) => Buffer }): Sealed;
export function encryptAnswer(keys: Keys, agent: string, keyId: string, answer: Record<string, unknown>): string;
export type StaleReason = "server_flagged" | "no_shown_version" | "unknown_current_version" | "conflicting_versions" | "older_version" | "pending_version";
export function judgeStale(v: { server: boolean; shown?: string | null; local?: string | null; sealed?: string | null; pending?: boolean }): StaleReason | null;

export const MESSAGE_MAX_CHARS: number;
export function encryptMessage(
  keys: Keys,
  agent: string,
  kid: string,
  sender: "human" | "agent",
  messageId: string,
  text: string,
  nonce?: Buffer
): string;
