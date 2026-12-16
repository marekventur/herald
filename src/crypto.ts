import crypto from "node:crypto";

/**
 * Server-side crypto is only about tokens. Content is end-to-end encrypted by
 * the CLI and the phone (packages/client/e2e.mjs); the server holds no content key.
 */

/** Tokens are stored only as SHA-256 hashes. 256 bits of entropy, so no salt needed. */
export function hashToken(token: string): string {
  return crypto.createHash("sha256").update(token).digest("hex");
}

export type TokenKind = "agent" | "admin" | "device";
const PREFIX: Record<TokenKind, string> = { agent: "ha_", admin: "hk_", device: "hd_" };

/** Agent and admin tokens are minted here. Device tokens are made by the CLI (`herald device add`). */
export function newToken(kind: TokenKind): string {
  return PREFIX[kind] + crypto.randomBytes(32).toString("base64url");
}

export function tokenKind(token: string): TokenKind | null {
  for (const [kind, prefix] of Object.entries(PREFIX)) {
    if (token.startsWith(prefix)) return kind as TokenKind;
  }
  return null;
}
