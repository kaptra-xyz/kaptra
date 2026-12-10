// kaptra-game.json: what the game may do. Secrets live in the environment, never here.
import { readFileSync } from "node:fs";

export interface RewardRule {
  /** amount in display units, e.g. "10" */
  amount: string;
  /** seconds a player must wait between two claims of this reward */
  cooldownSec?: number;
  /** how many times one player may claim it per UTC day */
  perDay?: number;
}
export interface Item {
  /** price in display units */
  price: string;
  title?: string;
}
export interface GameConfig {
  /** CometBFT RPC, default https://rpc.kaptra.xyz */
  rpc: string;
  /** the currency denom, e.g. factory/kptr1.../gold. Set by `create-currency`. */
  currency: string;
  port: number;
  host: string;
  /** browser origins allowed to call the server; "*" for any (fine for itch.io builds) */
  cors: string[];
  /** let the game log players in by a device id, without accounts */
  guestLogin: boolean;
  /** new guest accounts per IP address per day */
  guestsPerIpPerDay: number;
  /** most a single player can earn from rewards per day, display units */
  playerDailyEarnCap: string;
  /** most all players together can earn from rewards per day, display units */
  totalDailyEarnCap: string;
  rewards: Record<string, RewardRule>;
  items: Record<string, Item>;
  /** let a player send their coins out to their own Kaptra wallet */
  allowWithdraw: boolean;
  /** KPTR the studio wallet gives each player for network fees (fee grant, not a payment) */
  feeAllowanceKptr: string;
  /** where players.json lives */
  dataDir: string;
  gasPrice: string;
  /** behind nginx/Cloudflare: take the client IP from X-Forwarded-For */
  trustProxy: boolean;
}

export const DEFAULTS: GameConfig = {
  rpc: "https://rpc.kaptra.xyz",
  currency: "",
  port: 8787,
  host: "0.0.0.0",
  cors: ["*"],
  guestLogin: true,
  guestsPerIpPerDay: 20,
  playerDailyEarnCap: "1000",
  totalDailyEarnCap: "100000",
  rewards: {},
  items: {},
  allowWithdraw: false,
  feeAllowanceKptr: "1",
  dataDir: "./kaptra-data",
  gasPrice: "0.0025ukptr",
  trustProxy: false,
};

export function loadConfig(path: string): GameConfig {
  const raw = JSON.parse(readFileSync(path, "utf8"));
  const c: GameConfig = { ...DEFAULTS, ...raw };
  for (const [k, r] of Object.entries(c.rewards)) {
    if (!/^[a-z0-9_.-]{1,40}$/i.test(k)) throw new Error(`reward name "${k}": letters, digits, _ . - only`);
    if (!r.amount) throw new Error(`reward "${k}" has no amount`);
  }
  for (const [k, it] of Object.entries(c.items)) {
    if (!/^[a-z0-9_.-]{1,40}$/i.test(k)) throw new Error(`item name "${k}": letters, digits, _ . - only`);
    if (!it.price) throw new Error(`item "${k}" has no price`);
  }
  return c;
}

export interface Secrets {
  /** 24 words of the studio wallet. Players' wallets are derived from it too. */
  mnemonic: string;
  /** signs player tokens and lets the studio's own backend call admin endpoints */
  serverSecret: string;
}

export function loadSecrets(env = process.env): Secrets {
  const mnemonic = (env.KAPTRA_STUDIO_MNEMONIC ?? "").trim();
  const serverSecret = (env.KAPTRA_SERVER_SECRET ?? "").trim();
  if (mnemonic.split(/\s+/).length < 12) throw new Error("KAPTRA_STUDIO_MNEMONIC is not set (run `kaptra-game-server init`)");
  if (serverSecret.length < 32) throw new Error("KAPTRA_SERVER_SECRET is not set or shorter than 32 characters");
  return { mnemonic, serverSecret };
}

/** Reads KEY=value lines from a .env file into process.env (values already set win). */
export function loadDotEnv(path: string) {
  let text: string;
  try { text = readFileSync(path, "utf8"); } catch { return; }
  for (const line of text.split(/\r?\n/)) {
    const m = line.match(/^\s*([A-Z0-9_]+)\s*=\s*(.*)\s*$/);
    if (!m) continue;
    let v = m[2];
    if (/^".*"$/.test(v) || /^'.*'$/.test(v)) v = v.slice(1, -1);
    if (process.env[m[1]] === undefined) process.env[m[1]] = v;
  }
}
