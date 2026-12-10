// The browser wallet's core (apps/wallet). Bundled for the browser by
// `npm run wallet` into apps/wallet/wallet-core.js; it also runs in Node 20+,
// which is how the end-to-end test drives it.
//
// The 12 words are made on the person's device and kept there, encrypted with
// their password (PBKDF2-SHA256 600k + AES-GCM). Nothing is sent to Kaptra or
// to the AI assistant: signing happens in the page.
import { DirectSecp256k1HdWallet } from "@cosmjs/proto-signing";
import { KaptraOwner, KaptraReader, PREFIX, DENOM } from "./client.js";
import { addressProblem, budgetLink, fromUnits, knownTokens, parseFragment, paymentLink, refMemo, toUnits } from "./requests.js";

export { addressProblem, budgetLink, fromUnits, knownTokens, parseFragment, paymentLink, refMemo, toUnits };

const te = new TextEncoder(), td = new TextDecoder();
const b64 = (b: Uint8Array) => btoa(String.fromCharCode(...b));
const unb64 = (s: string) => Uint8Array.from(atob(s), (c) => c.charCodeAt(0));
const ITER = 600_000;

export async function generate(words: 12 | 24 = 12): Promise<{ mnemonic: string; address: string }> {
  const w = await DirectSecp256k1HdWallet.generate(words, { prefix: PREFIX });
  return { mnemonic: w.mnemonic, address: (await w.getAccounts())[0].address };
}
export async function addressOf(mnemonic: string): Promise<string> {
  const w = await DirectSecp256k1HdWallet.fromMnemonic(normalize(mnemonic), { prefix: PREFIX });
  return (await w.getAccounts())[0].address;
}
export const normalize = (m: string) => String(m).toLowerCase().replace(/[^a-z]+/g, " ").trim();

export interface Vault { v: 1; address: string; salt: string; iv: string; data: string; iter: number }

async function keyFrom(password: string, salt: Uint8Array, iter: number) {
  const base = await crypto.subtle.importKey("raw", te.encode(password), "PBKDF2", false, ["deriveKey"]);
  return crypto.subtle.deriveKey({ name: "PBKDF2", hash: "SHA-256", salt: salt as BufferSource, iterations: iter }, base, { name: "AES-GCM", length: 256 }, false, ["encrypt", "decrypt"]);
}
export async function lock(mnemonic: string, password: string): Promise<Vault> {
  if (String(password).length < 8) throw new Error("the password must have at least 8 characters");
  const m = normalize(mnemonic);
  const address = await addressOf(m);
  const salt = crypto.getRandomValues(new Uint8Array(16)), iv = crypto.getRandomValues(new Uint8Array(12));
  const ct = new Uint8Array(await crypto.subtle.encrypt({ name: "AES-GCM", iv }, await keyFrom(password, salt, ITER), te.encode(m)));
  return { v: 1, address, salt: b64(salt), iv: b64(iv), data: b64(ct), iter: ITER };
}
export async function unlock(vault: Vault, password: string): Promise<string> {
  try {
    const pt = await crypto.subtle.decrypt({ name: "AES-GCM", iv: unb64(vault.iv) as BufferSource }, await keyFrom(password, unb64(vault.salt), vault.iter || ITER), unb64(vault.data) as BufferSource);
    return td.decode(pt);
  } catch { throw new Error("wrong password"); }
}

export interface Config { rpc: string; kusdtDenom?: string; explorer?: string }

export async function balances(cfg: Config, address: string) {
  const r = await KaptraReader.connectReader(cfg.rpc);
  try {
    const out: { symbol: string; amount: string; denom: string }[] = [];
    for (const t of knownTokens(cfg.kusdtDenom)) out.push({ symbol: t.symbol, denom: t.denom, amount: fromUnits(await r.balanceOf(address, t.denom), t.decimals) });
    return out;
  } finally { r.disconnect(); }
}

/** Budgets this wallet gave to AI assistants, with what is left today. */
export async function budgets(cfg: Config, owner: string) {
  const r = await KaptraReader.connectReader(cfg.rpc);
  try {
    const out = [];
    for (const g of await r.grantsByOwner(owner)) {
      const st = await r.grant(owner, g.agent);
      const k = (cs: { denom: string; amount: string }[]) => fromUnits(cs.find((c) => c.denom === DENOM)?.amount ?? "0", 6);
      out.push({
        agent: g.agent, label: g.label, daily: g.dailyLimit.length ? k(g.dailyLimit) : "", per: g.perPaymentLimit.length ? k(g.perPaymentLimit) : "",
        left: st && g.dailyLimit.length ? k(st.remainingToday) : "", recipients: g.allowedRecipients,
        expires: g.expiresAt ? Number(g.expiresAt) : 0,
      });
    }
    return out;
  } finally { r.disconnect(); }
}

export async function pay(cfg: Config, mnemonic: string, req: { to: string; units: string; denom: string; ref?: string; note?: string }) {
  const bad = addressProblem(req.to);
  if (bad) throw new Error(bad);
  const o = await KaptraOwner.connect({ rpc: cfg.rpc, mnemonic: normalize(mnemonic) });
  try {
    const res = await o.transfer(req.to, req.units, req.denom, req.ref ? refMemo(req.ref, req.note) : (req.note ?? ""));
    return { tx: res.transactionHash, height: res.height };
  } finally { o.disconnect(); }
}

export async function grantBudget(cfg: Config, mnemonic: string, b: { agent: string; daily: string; per?: string; days: number; to: string[]; label?: string }) {
  const o = await KaptraOwner.connect({ rpc: cfg.rpc, mnemonic: normalize(mnemonic) });
  try {
    const expiresAt = b.days ? Math.floor(Date.now() / 1000) + b.days * 86400 : 0;
    // gas for the assistant's payments comes from the owner too, up to 1 KPTR
    const res = await o.grantAgent(b.agent, { dailyKptr: b.daily, perPaymentKptr: b.per, recipients: b.to, expiresAt, label: b.label, feeAllowanceKptr: "1" });
    return { tx: res.transactionHash, height: res.height };
  } finally { o.disconnect(); }
}

export async function revokeBudget(cfg: Config, mnemonic: string, agent: string) {
  const o = await KaptraOwner.connect({ rpc: cfg.rpc, mnemonic: normalize(mnemonic) });
  try {
    const res = await o.revokeAgent(agent);
    return { tx: res.transactionHash, height: res.height };
  } finally { o.disconnect(); }
}
