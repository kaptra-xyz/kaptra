// Hand-written protobuf codecs for kaptra.agent.v1 (see proto/kaptra/agent/v1).
import { BinaryReader, BinaryWriter } from "cosmjs-types/binary";
import { Coin } from "cosmjs-types/cosmos/base/v1beta1/coin";

export interface Grant {
  owner: string;
  agent: string;
  perPaymentLimit: Coin[];
  dailyLimit: Coin[];
  allowedRecipients: string[];
  /** unix seconds, 0 = never */
  expiresAt: bigint;
  label: string;
}
export interface MsgPay { agent: string; owner: string; recipient: string; amount: Coin[]; reference: string }
export interface MsgGrantAgent extends Grant {}
export interface MsgRevokeAgent { owner: string; agent: string }
export interface GrantStatus { grant: Grant; spentToday: Coin[]; remainingToday: Coin[] }

type Input = BinaryReader | Uint8Array;
const reader = (i: Input) => (i instanceof BinaryReader ? i : new BinaryReader(i));
const coins = (w: BinaryWriter, field: number, cs: Coin[]) => cs.forEach((c) => Coin.encode(c, w.uint32((field << 3) | 2).fork()).ldelim());

function encodeGrant(m: Grant, w = BinaryWriter.create()): BinaryWriter {
  if (m.owner) w.uint32(10).string(m.owner);
  if (m.agent) w.uint32(18).string(m.agent);
  coins(w, 3, m.perPaymentLimit);
  coins(w, 4, m.dailyLimit);
  m.allowedRecipients.forEach((r) => w.uint32(42).string(r));
  if (m.expiresAt) w.uint32(48).int64(m.expiresAt);
  if (m.label) w.uint32(58).string(m.label);
  return w;
}
function decodeGrant(input: Input, length?: number): Grant {
  const r = reader(input);
  const end = length === undefined ? r.len : r.pos + length;
  const m = emptyGrant();
  while (r.pos < end) {
    const tag = r.uint32();
    switch (tag >>> 3) {
      case 1: m.owner = r.string(); break;
      case 2: m.agent = r.string(); break;
      case 3: m.perPaymentLimit.push(Coin.decode(r, r.uint32())); break;
      case 4: m.dailyLimit.push(Coin.decode(r, r.uint32())); break;
      case 5: m.allowedRecipients.push(r.string()); break;
      case 6: m.expiresAt = BigInt(r.int64().toString()); break;
      case 7: m.label = r.string(); break;
      default: r.skipType(tag & 7);
    }
  }
  return m;
}
const emptyGrant = (): Grant => ({ owner: "", agent: "", perPaymentLimit: [], dailyLimit: [], allowedRecipients: [], expiresAt: 0n, label: "" });

export const MsgGrantAgentCodec = {
  typeUrl: "/kaptra.agent.v1.MsgGrantAgent",
  encode: (m: MsgGrantAgent, w?: BinaryWriter) => encodeGrant(m, w),
  decode: (i: Input, l?: number) => decodeGrant(i, l) as MsgGrantAgent,
  fromPartial: (o: Partial<MsgGrantAgent>): MsgGrantAgent => ({ ...emptyGrant(), ...o }),
};

export const MsgRevokeAgentCodec = {
  typeUrl: "/kaptra.agent.v1.MsgRevokeAgent",
  encode(m: MsgRevokeAgent, w = BinaryWriter.create()) {
    if (m.owner) w.uint32(10).string(m.owner);
    if (m.agent) w.uint32(18).string(m.agent);
    return w;
  },
  decode(i: Input, length?: number): MsgRevokeAgent {
    const r = reader(i); const end = length === undefined ? r.len : r.pos + length;
    const m = { owner: "", agent: "" };
    while (r.pos < end) { const t = r.uint32(); if (t >>> 3 === 1) m.owner = r.string(); else if (t >>> 3 === 2) m.agent = r.string(); else r.skipType(t & 7); }
    return m;
  },
  fromPartial: (o: Partial<MsgRevokeAgent>): MsgRevokeAgent => ({ owner: "", agent: "", ...o }),
};

export const MsgPayCodec = {
  typeUrl: "/kaptra.agent.v1.MsgPay",
  encode(m: MsgPay, w = BinaryWriter.create()) {
    if (m.agent) w.uint32(10).string(m.agent);
    if (m.owner) w.uint32(18).string(m.owner);
    if (m.recipient) w.uint32(26).string(m.recipient);
    coins(w, 4, m.amount);
    if (m.reference) w.uint32(42).string(m.reference);
    return w;
  },
  decode(i: Input, length?: number): MsgPay {
    const r = reader(i); const end = length === undefined ? r.len : r.pos + length;
    const m: MsgPay = { agent: "", owner: "", recipient: "", amount: [], reference: "" };
    while (r.pos < end) {
      const t = r.uint32();
      switch (t >>> 3) {
        case 1: m.agent = r.string(); break;
        case 2: m.owner = r.string(); break;
        case 3: m.recipient = r.string(); break;
        case 4: m.amount.push(Coin.decode(r, r.uint32())); break;
        case 5: m.reference = r.string(); break;
        default: r.skipType(t & 7);
      }
    }
    return m;
  },
  fromPartial: (o: Partial<MsgPay>): MsgPay => ({ agent: "", owner: "", recipient: "", amount: [], reference: "", ...o }),
};

export function encodeQueryGrant(owner: string, agent: string): Uint8Array {
  return MsgRevokeAgentCodec.encode({ owner, agent }).finish(); // same layout: owner=1, agent=2
}
export function encodeQueryByAddress(addr: string): Uint8Array {
  return BinaryWriter.create().uint32(10).string(addr).finish();
}
export function decodeGrantStatus(bytes: Uint8Array): GrantStatus {
  const r = new BinaryReader(bytes);
  const s: GrantStatus = { grant: emptyGrant(), spentToday: [], remainingToday: [] };
  while (r.pos < r.len) {
    const t = r.uint32();
    switch (t >>> 3) {
      case 1: s.grant = decodeGrant(r, r.uint32()); break;
      case 2: s.spentToday.push(Coin.decode(r, r.uint32())); break;
      case 3: s.remainingToday.push(Coin.decode(r, r.uint32())); break;
      default: r.skipType(t & 7);
    }
  }
  return s;
}
export function decodeGrants(bytes: Uint8Array): Grant[] {
  const r = new BinaryReader(bytes); const out: Grant[] = [];
  while (r.pos < r.len) { const t = r.uint32(); if (t >>> 3 === 1) out.push(decodeGrant(r, r.uint32())); else r.skipType(t & 7); }
  return out;
}

// ---------------------------------------------------------------- kaptra.tokenfactory.v1 and kaptra.launchpad.v1
// Only the fields an agent needs to issue and launch tokens. cosmos.Int and
// cosmos.Dec travel as strings; a Dec is its value times 10^18 written as an integer.

export interface MsgCreateDenom {
  sender: string; subdenom: string; name: string; symbol: string; description: string; uri: string;
  decimals: number; initialSupply: string; maxSupply: string; fixedSupply: boolean;
}
const strField = (w: BinaryWriter, f: number, v: string) => { if (v) w.uint32((f << 3) | 2).string(v); };

export const MsgCreateDenomCodec = {
  typeUrl: "/kaptra.tokenfactory.v1.MsgCreateDenom",
  encode(m: MsgCreateDenom, w = BinaryWriter.create()) {
    strField(w, 1, m.sender); strField(w, 2, m.subdenom); strField(w, 3, m.name); strField(w, 4, m.symbol);
    strField(w, 5, m.description); strField(w, 6, m.uri);
    if (m.decimals) w.uint32(56).uint32(m.decimals);
    strField(w, 8, m.initialSupply || "0"); strField(w, 9, m.maxSupply || "0");
    if (m.fixedSupply) w.uint32(80).bool(true);
    return w;
  },
  decode(i: Input, length?: number): MsgCreateDenom {
    const r = reader(i); const end = length === undefined ? r.len : r.pos + length;
    const m = MsgCreateDenomCodec.fromPartial({});
    while (r.pos < end) {
      const t = r.uint32();
      switch (t >>> 3) {
        case 1: m.sender = r.string(); break; case 2: m.subdenom = r.string(); break; case 3: m.name = r.string(); break;
        case 4: m.symbol = r.string(); break; case 5: m.description = r.string(); break; case 6: m.uri = r.string(); break;
        case 7: m.decimals = r.uint32(); break; case 8: m.initialSupply = r.string(); break; case 9: m.maxSupply = r.string(); break;
        case 10: m.fixedSupply = r.bool(); break; default: r.skipType(t & 7);
      }
    }
    return m;
  },
  fromPartial: (o: Partial<MsgCreateDenom>): MsgCreateDenom => ({ sender: "", subdenom: "", name: "", symbol: "", description: "", uri: "", decimals: 0, initialSupply: "0", maxSupply: "0", fixedSupply: false, ...o }),
};

export interface MsgLaunch {
  creator: string; subdenom: string; name: string; symbol: string; description: string; uri: string;
  quoteDenom: string; initialBuy: string; totalSupply: string; creatorShare: string;
}
export const MsgLaunchCodec = {
  typeUrl: "/kaptra.launchpad.v1.MsgLaunch",
  encode(m: MsgLaunch, w = BinaryWriter.create()) {
    strField(w, 1, m.creator); strField(w, 2, m.subdenom); strField(w, 3, m.name); strField(w, 4, m.symbol);
    strField(w, 5, m.description); strField(w, 6, m.uri); strField(w, 7, m.quoteDenom); strField(w, 8, m.initialBuy || "0");
    strField(w, 9, m.totalSupply); strField(w, 10, m.creatorShare);
    return w;
  },
  decode(i: Input, length?: number): MsgLaunch {
    const r = reader(i); const end = length === undefined ? r.len : r.pos + length;
    const m = MsgLaunchCodec.fromPartial({});
    const keys: (keyof MsgLaunch)[] = ["creator", "subdenom", "name", "symbol", "description", "uri", "quoteDenom", "initialBuy", "totalSupply", "creatorShare"];
    while (r.pos < end) { const t = r.uint32(); const k = keys[(t >>> 3) - 1]; if (k) m[k] = r.string(); else r.skipType(t & 7); }
    return m;
  },
  fromPartial: (o: Partial<MsgLaunch>): MsgLaunch => ({ creator: "", subdenom: "", name: "", symbol: "", description: "", uri: "", quoteDenom: "", initialBuy: "0", totalSupply: "", creatorShare: "", ...o }),
};

/** Encoder and decoder of a message whose fields are all strings, numbered from 1. */
function stringMsg<K extends string>(typeUrl: string, keys: readonly K[], defaults: Partial<Record<K, string>> = {}) {
  type M = Record<K, string>;
  const fromPartial = (o: Partial<M>): M => ({ ...Object.fromEntries(keys.map((k) => [k, ""])), ...defaults, ...o }) as M;
  return {
    typeUrl, fromPartial,
    encode(m: M, w = BinaryWriter.create()) { keys.forEach((k, i) => strField(w, i + 1, m[k])); return w; },
    decode(i: Input, length?: number): M {
      const r = reader(i); const end = length === undefined ? r.len : r.pos + length; const m = fromPartial({});
      while (r.pos < end) { const t = r.uint32(); const k = keys[(t >>> 3) - 1]; if (k && (t & 7) === 2) (m as Record<string, string>)[k] = r.string(); else r.skipType(t & 7); }
      return m;
    },
  };
}
/** Spends quoteAmount of the launch's currency on its curve. */
export const MsgBuyCodec = stringMsg("/kaptra.launchpad.v1.MsgBuy", ["buyer", "denom", "quoteAmount", "minTokensOut"], { quoteAmount: "0", minTokensOut: "0" });
/** Sells tokenAmount back to the curve. */
export const MsgSellCodec = stringMsg("/kaptra.launchpad.v1.MsgSell", ["seller", "denom", "tokenAmount", "minQuoteOut"], { tokenAmount: "0", minQuoteOut: "0" });

/** Reads the string fields of a message by number (responses carry only strings and flags we do not need). */
export function decodeStrings(bytes: Uint8Array): Record<number, string> {
  const r = new BinaryReader(bytes); const out: Record<number, string> = {};
  while (r.pos < r.len) { const t = r.uint32(); if ((t & 7) === 2) out[t >>> 3] = r.string(); else r.skipType(t & 7); }
  return out;
}

export interface TokenFactoryParams { creationFee: Coin[]; reservedSymbols: string[] }
export function decodeTokenFactoryParams(bytes: Uint8Array): TokenFactoryParams {
  const p: TokenFactoryParams = { creationFee: [], reservedSymbols: [] };
  const outer = new BinaryReader(bytes);
  while (outer.pos < outer.len) {
    const t = outer.uint32();
    if (t >>> 3 !== 1) { outer.skipType(t & 7); continue; }
    const end = outer.uint32() + outer.pos;
    while (outer.pos < end) {
      const f = outer.uint32();
      switch (f >>> 3) {
        case 1: p.creationFee.push(Coin.decode(outer, outer.uint32())); break;
        case 3: p.reservedSymbols.push(outer.string()); break;
        default: outer.skipType(f & 7);
      }
    }
  }
  return p;
}

/** QueryCreationFeeResponse (since v9-usd-fee): pay any one option. usdFee has 6 decimals. */
export interface CreationFee { options: Coin[]; usdFee: string; kptrMarketPrice: boolean }
export function decodeCreationFee(bytes: Uint8Array): CreationFee {
  const r = new BinaryReader(bytes);
  const out: CreationFee = { options: [], usdFee: "0", kptrMarketPrice: false };
  while (r.pos < r.len) {
    const t = r.uint32();
    switch (t >>> 3) {
      case 1: out.options.push(Coin.decode(r, r.uint32())); break;
      case 2: out.usdFee = r.string(); break;
      case 3: out.kptrMarketPrice = r.bool(); break;
      default: r.skipType(t & 7);
    }
  }
  return out;
}

export interface LaunchQuote { denom: string; symbol: string; decimals: number; virtualReserve: string; creationFee: string; graduationFee: string }
export interface LaunchpadParams { quotes: LaunchQuote[]; tradeFee: string; /** the standard launch, base units */ totalSupply: string; curveSupply: string; virtualTokens: string }
const decToString = (s: string) => {
  if (!s) return "0";
  const v = s.padStart(19, "0"); const i = v.slice(0, -18).replace(/^0+(?=\d)/, ""); const f = v.slice(-18).replace(/0+$/, "");
  return f ? `${i}.${f}` : i;
};
export function decodeLaunchpadParams(bytes: Uint8Array): LaunchpadParams {
  const p: LaunchpadParams = { quotes: [], tradeFee: "0", totalSupply: "0", curveSupply: "0", virtualTokens: "0" };
  const r = new BinaryReader(bytes);
  while (r.pos < r.len) {
    const t = r.uint32();
    if (t >>> 3 !== 1) { r.skipType(t & 7); continue; }
    const end = r.uint32() + r.pos;
    while (r.pos < end) {
      const f = r.uint32();
      if (f >>> 3 === 1) {
        const qEnd = r.uint32() + r.pos;
        const q: LaunchQuote = { denom: "", symbol: "", decimals: 0, virtualReserve: "0", creationFee: "0", graduationFee: "0" };
        while (r.pos < qEnd) {
          const g = r.uint32();
          switch (g >>> 3) {
            case 1: q.denom = r.string(); break; case 2: q.symbol = r.string(); break; case 3: q.decimals = r.uint32(); break;
            case 4: q.virtualReserve = r.string(); break; case 5: q.creationFee = r.string(); break; case 6: q.graduationFee = r.string(); break;
            default: r.skipType(g & 7);
          }
        }
        p.quotes.push(q);
      } else if (f >>> 3 === 2) p.tradeFee = decToString(r.string());
      else if (f >>> 3 === 6) p.totalSupply = r.string();
      else if (f >>> 3 === 7) p.curveSupply = r.string();
      else if (f >>> 3 === 8) p.virtualTokens = r.string();
      else r.skipType(f & 7);
    }
  }
  return p;
}

export interface TokenInfo { denom: string; creator: string; admin: string; createdHeight: number; name: string; symbol: string; decimals: number; supply: string }
export function encodeQueryTokens(creator: string, offset = 0, limit = 100): Uint8Array {
  const w = BinaryWriter.create(); strField(w, 1, creator);
  if (offset) w.uint32(16).uint64(offset); if (limit) w.uint32(24).uint64(limit);
  return w.finish();
}
export function decodeTokens(bytes: Uint8Array): { tokens: TokenInfo[]; total: number } {
  const r = new BinaryReader(bytes); const out: TokenInfo[] = []; let total = 0;
  while (r.pos < r.len) {
    const t = r.uint32();
    if (t >>> 3 === 2) { total = Number(r.uint64()); continue; }
    if (t >>> 3 !== 1) { r.skipType(t & 7); continue; }
    const end = r.uint32() + r.pos;
    const tok: TokenInfo = { denom: "", creator: "", admin: "", createdHeight: 0, name: "", symbol: "", decimals: 0, supply: "0" };
    while (r.pos < end) {
      const f = r.uint32();
      switch (f >>> 3) {
        case 1: {
          const iEnd = r.uint32() + r.pos;
          while (r.pos < iEnd) {
            const g = r.uint32();
            switch (g >>> 3) {
              case 1: tok.denom = r.string(); break; case 2: tok.creator = r.string(); break; case 3: tok.admin = r.string(); break;
              case 6: tok.createdHeight = Number(r.int64()); break; default: r.skipType(g & 7);
            }
          }
          break;
        }
        case 2: tok.name = r.string(); break; case 3: tok.symbol = r.string(); break; case 6: tok.decimals = r.uint32(); break;
        case 7: tok.supply = r.string(); break; default: r.skipType(f & 7);
      }
    }
    out.push(tok);
  }
  return { tokens: out, total };
}
