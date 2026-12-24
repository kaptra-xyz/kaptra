// Chain access for the arena: REST/RPC reads, launchpad buy/sell codecs, and
// one signer per agent key (transactions of one key go out one at a time, so
// the account sequence stays in order).
import { createHash } from "node:crypto";
import { DirectSecp256k1HdWallet, Registry } from "@cosmjs/proto-signing";
import { GasPrice, SigningStargateClient, calculateFee, defaultRegistryTypes } from "@cosmjs/stargate";
import { BinaryReader, BinaryWriter } from "cosmjs-types/binary";
import { MsgLaunchCodec, MsgPayCodec, MsgGrantAgentCodec, MsgRevokeAgentCodec } from "../../ts/dist/proto.js";

export const DENOM = "ukptr";
export const USDC = "uusdc";

const str = (w, f, v) => { if (v !== undefined && v !== null && v !== "") w.uint32((f << 3) | 2).string(String(v)); };
const decodeAllStrings = (keys) => (i, length) => {
  const r = i instanceof BinaryReader ? i : new BinaryReader(i);
  const end = length === undefined ? r.len : r.pos + length;
  const m = Object.fromEntries(keys.map((k) => [k, ""]));
  while (r.pos < end) { const t = r.uint32(); const k = keys[(t >>> 3) - 1]; if (k && (t & 7) === 2) m[k] = r.string(); else r.skipType(t & 7); }
  return m;
};

/** kaptra.launchpad.v1.MsgBuy: spend quote_amount of the launch's quote currency on its curve. */
export const MsgBuyCodec = {
  typeUrl: "/kaptra.launchpad.v1.MsgBuy",
  encode(m, w = BinaryWriter.create()) { str(w, 1, m.buyer); str(w, 2, m.denom); str(w, 3, m.quoteAmount || "0"); str(w, 4, m.minTokensOut || "0"); return w; },
  decode: decodeAllStrings(["buyer", "denom", "quoteAmount", "minTokensOut"]),
  fromPartial: (o) => ({ buyer: "", denom: "", quoteAmount: "0", minTokensOut: "0", ...o }),
};
/** kaptra.launchpad.v1.MsgSell: sell token_amount back to the curve. */
export const MsgSellCodec = {
  typeUrl: "/kaptra.launchpad.v1.MsgSell",
  encode(m, w = BinaryWriter.create()) { str(w, 1, m.seller); str(w, 2, m.denom); str(w, 3, m.tokenAmount || "0"); str(w, 4, m.minQuoteOut || "0"); return w; },
  decode: decodeAllStrings(["seller", "denom", "tokenAmount", "minQuoteOut"]),
  fromPartial: (o) => ({ seller: "", denom: "", tokenAmount: "0", minQuoteOut: "0", ...o }),
};

export function arenaRegistry() {
  return new Registry([
    ...defaultRegistryTypes,
    [MsgPayCodec.typeUrl, MsgPayCodec],
    [MsgGrantAgentCodec.typeUrl, MsgGrantAgentCodec],
    [MsgRevokeAgentCodec.typeUrl, MsgRevokeAgentCodec],
    [MsgLaunchCodec.typeUrl, MsgLaunchCodec],
    [MsgBuyCodec.typeUrl, MsgBuyCodec],
    [MsgSellCodec.typeUrl, MsgSellCodec],
  ]);
}

export async function addressOf(mnemonic) {
  const w = await DirectSecp256k1HdWallet.fromMnemonic(mnemonic.trim(), { prefix: "kptr" });
  return (await w.getAccounts())[0].address;
}

export class Rest {
  constructor(rest, rpc) { this.rest = rest.replace(/\/$/, ""); this.rpc = rpc.replace(/\/$/, ""); }
  async get(path) {
    const r = await fetch(this.rest + path, { signal: AbortSignal.timeout(15000) });
    if (!r.ok) throw new Error(`GET ${path}: HTTP ${r.status}`);
    return r.json();
  }
  async rpcGet(path) {
    const r = await fetch(this.rpc + path, { signal: AbortSignal.timeout(20000) });
    if (!r.ok) throw new Error(`RPC ${path}: HTTP ${r.status}`);
    const j = await r.json();
    if (j.error) throw new Error(`RPC ${path}: ${JSON.stringify(j.error).slice(0, 200)}`);
    return j.result;
  }
  async balances(addr) {
    const j = await this.get(`/cosmos/bank/v1beta1/balances/${addr}?pagination.limit=500`);
    return Object.fromEntries((j.balances ?? []).map((c) => [c.denom, BigInt(c.amount)]));
  }
  async launches() {
    const j = await this.get(`/kaptra/launchpad/v1/launches?status=active&limit=200`);
    return (j.launches ?? []).map((v) => ({
      denom: v.launch.denom, creator: v.launch.creator, quote: v.launch.quote_denom, symbol: v.symbol, name: v.name,
      price: Number(v.price), progress: Number(v.progress), marketCap: Number(v.market_cap), trades: Number(v.launch.trades ?? 0),
      tokensSold: BigInt(v.launch.tokens_sold ?? "0"), curveSupply: BigInt(v.launch.curve_supply ?? "0"), virtualQuote: BigInt(v.launch.virtual_quote ?? "0"), virtualTokens: BigInt(v.launch.virtual_tokens ?? "0"),
      quoteReserve: BigInt(v.launch.quote_reserve ?? "0"), createdHeight: Number(v.launch.created_height ?? 0), graduated: !!v.launch.graduated,
    }));
  }
  /** Best offer and bid of every USDC market on the exchange, by token. */
  async exchange() {
    const j = await this.get(`/kaptra/orderbook/v1/markets`);
    return Object.fromEntries((j.markets ?? []).filter((x) => x.market?.quote_denom === USDC).map((x) => [x.market.base_denom, { ask: Number(x.best_ask) || 0, bid: Number(x.best_bid) || 0, trades: Number(x.market.trades ?? 0) }]));
  }
  /** Last KPTR price in USDC from the order book (0 when there is no market). */
  async kptrUsd() {
    try {
      const j = await this.get(`/kaptra/orderbook/v1/markets?pagination.limit=200`);
      const m = (j.markets ?? []).find((x) => x.market?.base_denom === DENOM && x.market?.quote_denom === USDC);
      return m ? Number(m.market.last_price) : 0;
    } catch { return 0; }
  }
}

export const txHash = (b64) => createHash("sha256").update(Buffer.from(b64, "base64")).digest("hex").toUpperCase();

/** One key that signs; transactions are queued so the sequence never races. */
export class Signer {
  static async open(rpc, mnemonic, gasPrice = "0.0025ukptr") {
    const wallet = await DirectSecp256k1HdWallet.fromMnemonic(mnemonic.trim(), { prefix: "kptr" });
    const [{ address }] = await wallet.getAccounts();
    const client = await SigningStargateClient.connectWithSigner(rpc, wallet, { registry: arenaRegistry(), gasPrice: GasPrice.fromString(gasPrice) });
    return new Signer(address, client, GasPrice.fromString(gasPrice));
  }
  constructor(address, client, gasPrice) { this.address = address; this.client = client; this.gasPrice = gasPrice; this.queue = Promise.resolve(); }
  /** Sends msgs; `granter` pays the gas through a fee grant. Throws with the chain's log on failure. */
  send(msgs, { granter, memo = "" } = {}) {
    const job = this.queue.then(async () => {
      const sim = await this.client.simulate(this.address, msgs, memo);
      const gas = Math.ceil(sim * 1.5) + 20_000 + (granter ? 30_000 : 0);
      const fee = { ...calculateFee(gas, this.gasPrice), ...(granter ? { granter } : {}) };
      const res = await this.client.signAndBroadcast(this.address, msgs, fee, memo);
      if (res.code !== 0) throw new Error(`tx ${res.transactionHash} failed: ${res.rawLog}`);
      return res;
    });
    this.queue = job.catch(() => {});
    return job;
  }
}

/**
 * USDC (base units) that selling `tokens` alone would return right now, after the
 * 1% trade fee: the same constant-product math as x/launchpad Launch.Sell.
 */
export function exitValue(l, tokens, feeBps = 100n) {
  tokens = BigInt(tokens);
  if (!l || tokens <= 0n || !l.virtualTokens) return 0n;
  if (tokens > l.tokensSold) tokens = l.tokensSold;
  const k = l.virtualQuote * l.virtualTokens, x = l.virtualQuote + l.quoteReserve, y = l.virtualTokens - l.tokensSold;
  const newX = (k + y + tokens - 1n) / (y + tokens);
  let gross = x - newX;
  if (gross > l.quoteReserve) gross = l.quoteReserve;
  if (gross <= 0n) return 0n;
  return gross - (gross * feeBps + 9999n) / 10000n;
}
