// Player tokens: base64url(payload).base64url(hmac). The game keeps the token;
// it proves which player is calling but grants nothing a player could abuse
// beyond the rules in kaptra-game.json.
import { createHmac, timingSafeEqual } from "node:crypto";

const b64u = (b: Buffer) => b.toString("base64url");

export interface TokenPayload { p: string; exp: number }

export function signToken(secret: string, playerId: string, ttlSec = 30 * 24 * 3600): string {
  const body = b64u(Buffer.from(JSON.stringify({ p: playerId, exp: Math.floor(Date.now() / 1000) + ttlSec } satisfies TokenPayload)));
  const mac = b64u(createHmac("sha256", secret).update("kaptra-game:" + body).digest());
  return `${body}.${mac}`;
}

export function verifyToken(secret: string, token: string): TokenPayload | null {
  const [body, mac] = token.split(".");
  if (!body || !mac) return null;
  const want = createHmac("sha256", secret).update("kaptra-game:" + body).digest();
  const got = Buffer.from(mac, "base64url");
  if (got.length !== want.length || !timingSafeEqual(got, want)) return null;
  try {
    const p = JSON.parse(Buffer.from(body, "base64url").toString()) as TokenPayload;
    if (typeof p.p !== "string" || typeof p.exp !== "number" || p.exp < Date.now() / 1000) return null;
    return p;
  } catch { return null; }
}

/** Constant-time check of the studio's server secret. */
export function isServerSecret(secret: string, given: string | undefined): boolean {
  if (!given) return false;
  const a = Buffer.from(secret), b = Buffer.from(given);
  return a.length === b.length && timingSafeEqual(a, b);
}
