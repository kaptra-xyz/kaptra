// Payment requests and budget links shared by the assistant MCP server and the
// browser wallet. A request is only a link: the person opens it in the Kaptra
// wallet in their own browser, sees the amount and the recipient, and signs it
// with their own key. Nothing here can move money by itself.
//
//   https://pay.kaptra.xyz/wallet/#pay?to=kptr1...&amount=2.5&token=KPTR&note=...&ref=K7Q2M9XD
//   https://pay.kaptra.xyz/wallet/#budget?agent=kptr1...&daily=5&per=1&days=30&to=kptr1a,kptr1b&label=Claude
//
// The fragment (#...) never reaches a server, so the request does not end up in
// web server logs.

export const DEFAULT_WALLET_URL = "https://pay.kaptra.xyz/wallet/";

export interface TokenInfo { symbol: string; denom: string; decimals: number }

/** Tokens a request can ask for. USDT is the gateway's KUSDT (factory/<gateway key>/kusdt). */
export function knownTokens(kusdtDenom?: string): TokenInfo[] {
  const out: TokenInfo[] = [{ symbol: "KPTR", denom: "ukptr", decimals: 6 }];
  if (kusdtDenom) out.push({ symbol: "USDT", denom: kusdtDenom, decimals: 6 });
  return out;
}

export function toUnits(amount: string, decimals: number): string {
  const s = String(amount).trim();
  const re = new RegExp(`^\\d+(\\.\\d{1,${decimals}})?$`);
  if (!re.test(s)) throw new Error(`bad amount "${s}": use a number with at most ${decimals} decimals, like 2.5`);
  const [i, f = ""] = s.split(".");
  const v = BigInt(i) * 10n ** BigInt(decimals) + BigInt(f.padEnd(decimals, "0") || "0");
  if (v <= 0n) throw new Error("the amount must be more than zero");
  return v.toString();
}
export function fromUnits(units: string | bigint, decimals: number): string {
  const v = BigInt(units), d = 10n ** BigInt(decimals);
  const f = (v % d).toString().padStart(decimals, "0").replace(/0+$/, "");
  return (v / d).toString() + (f ? "." + f : "");
}

// ---------------------------------------------------------------- bech32 check (no dependencies)

const CHARSET = "qpzry9x8gf2tvdw0s3jn54khce6mua7l";
function polymod(values: number[]): number {
  const G = [0x3b6a57b2, 0x26508e6d, 0x1ea119fa, 0x3d4233dd, 0x2a1462b3];
  let chk = 1;
  for (const v of values) {
    const b = chk >> 25;
    chk = ((chk & 0x1ffffff) << 5) ^ v;
    for (let i = 0; i < 5; i++) if ((b >> i) & 1) chk ^= G[i];
  }
  return chk;
}
/** Why a Kaptra address is wrong, or null when it is a valid kptr1... wallet address. */
export function addressProblem(addr: string): string | null {
  const a = String(addr ?? "").trim();
  if (!a) return "the address is empty";
  if (/^kptrvaloper1/i.test(a)) return "this is a validator address, not a wallet; a wallet address starts with kptr1";
  if (!/^kptr1/i.test(a)) return "a Kaptra wallet address starts with kptr1";
  if (a !== a.toLowerCase() && a !== a.toUpperCase()) return "the address mixes capital and small letters";
  const s = a.toLowerCase();
  const data = s.slice(5);
  if (data.length < 38 || data.length > 58) return "the address has the wrong length";
  const vals: number[] = [];
  for (const c of data) { const v = CHARSET.indexOf(c); if (v < 0) return `the address has a character that cannot be in it: "${c}"`; vals.push(v); }
  const hrp = "kptr";
  const exp = [...[...hrp].map((c) => c.charCodeAt(0) >> 5), 0, ...[...hrp].map((c) => c.charCodeAt(0) & 31)];
  if (polymod([...exp, ...vals]) !== 1) return "there is a typo in the address (its check code does not match)";
  return null;
}

// ---------------------------------------------------------------- links

const REF_ALPHABET = "23456789ABCDEFGHJKMNPQRSTUVWXYZ";
export function newRef(len = 8): string {
  const b = new Uint8Array(len);
  globalThis.crypto.getRandomValues(b);
  return [...b].map((x) => REF_ALPHABET[x % REF_ALPHABET.length]).join("");
}
/** The memo the wallet writes on a request's transfer; the assistant finds the payment by it. */
export const refMemo = (ref: string, note = "") => `kaptra-ref:${ref}${note ? " " + note.replace(/\s+/g, " ").slice(0, 120) : ""}`;
export const refOf = (memo: string) => /(?:^|\s)kaptra-ref:([2-9A-HJKMNP-Z]{6,16})(?:\s|$)/.exec(memo ?? "")?.[1];

export interface PaymentRequest { to: string; amount: string; token: string; note?: string; ref: string }

function cleanNote(note?: string): string | undefined {
  const n = (note ?? "").replace(/[\u0000-\u001f\u007f]/g, " ").replace(/\s+/g, " ").trim().slice(0, 120);
  return n || undefined;
}

export function paymentLink(walletUrl: string, r: PaymentRequest): string {
  const p = new URLSearchParams({ to: r.to, amount: r.amount, token: r.token });
  const note = cleanNote(r.note);
  if (note) p.set("note", note);
  p.set("ref", r.ref);
  return `${walletUrl}#pay?${p.toString()}`;
}

export interface BudgetRequest {
  agent: string;
  /** KPTR a day */
  daily: string;
  /** KPTR per payment (optional) */
  per?: string;
  /** days until the budget ends (default 30, 0 = never) */
  days?: number;
  /** allowed recipients; empty = anyone */
  to?: string[];
  label?: string;
}
export function budgetLink(walletUrl: string, b: BudgetRequest): string {
  const p = new URLSearchParams({ agent: b.agent, daily: b.daily });
  if (b.per) p.set("per", b.per);
  p.set("days", String(b.days ?? 30));
  if (b.to?.length) p.set("to", b.to.join(","));
  const label = cleanNote(b.label);
  if (label) p.set("label", label.slice(0, 40));
  return `${walletUrl}#budget?${p.toString()}`;
}

/** Parses the wallet's fragment: "#pay?..." or "#budget?...". Throws with a reason a person can read. */
export function parseFragment(hash: string, tokens: TokenInfo[]):
  | { kind: "pay"; to: string; amount: string; token: TokenInfo; units: string; note?: string; ref?: string }
  | { kind: "budget"; agent: string; daily: string; per?: string; days: number; to: string[]; label?: string }
  | { kind: "none" } {
  const h = String(hash ?? "").replace(/^#/, "");
  const [kind, qs = ""] = h.split("?");
  const p = new URLSearchParams(qs);
  if (kind === "pay") {
    const to = (p.get("to") ?? "").trim();
    const bad = addressProblem(to);
    if (bad) throw new Error(`recipient: ${bad}`);
    const sym = (p.get("token") ?? "KPTR").toUpperCase();
    const token = tokens.find((t) => t.symbol === sym);
    if (!token) throw new Error(`unknown currency ${sym}`);
    const amount = (p.get("amount") ?? "").trim();
    const units = toUnits(amount, token.decimals);
    const ref = p.get("ref") ?? undefined;
    if (ref && !/^[2-9A-HJKMNP-Z]{6,16}$/.test(ref)) throw new Error("bad request code");
    return { kind: "pay", to, amount: fromUnits(units, token.decimals), token, units, note: cleanNote(p.get("note") ?? undefined), ref };
  }
  if (kind === "budget") {
    const agent = (p.get("agent") ?? "").trim();
    const bad = addressProblem(agent);
    if (bad) throw new Error(`assistant address: ${bad}`);
    const daily = (p.get("daily") ?? "").trim();
    toUnits(daily, 6);
    const per = (p.get("per") ?? "").trim() || undefined;
    if (per) {
      toUnits(per, 6);
      if (BigInt(toUnits(per, 6)) > BigInt(toUnits(daily, 6))) throw new Error("the limit per payment is higher than the daily limit");
    }
    const days = Number(p.get("days") ?? "30");
    if (!Number.isInteger(days) || days < 0 || days > 365) throw new Error("days must be a whole number from 0 to 365");
    const to = (p.get("to") ?? "").split(",").map((s) => s.trim()).filter(Boolean);
    for (const t of to) { const b = addressProblem(t); if (b) throw new Error(`allowed recipient ${t}: ${b}`); }
    if (to.length > 20) throw new Error("at most 20 allowed recipients");
    return { kind: "budget", agent, daily, per, days, to, label: cleanNote(p.get("label") ?? undefined)?.slice(0, 40) };
  }
  return { kind: "none" };
}
