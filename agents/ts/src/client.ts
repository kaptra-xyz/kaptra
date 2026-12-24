// Kaptra client for AI agents. An agent key holds no money: it pays from its
// owner's balance within the owner's grant (x/agent), and its gas is paid by
// the owner's fee grant.
import { DirectSecp256k1HdWallet, OfflineSigner, Registry } from "@cosmjs/proto-signing";
import { Coin, QueryClient, SigningStargateClient, StargateClient, calculateFee, GasPrice, defaultRegistryTypes, DeliverTxResponse } from "@cosmjs/stargate";
import { Comet38Client } from "@cosmjs/tendermint-rpc";
import { MsgGrantAllowance, MsgRevokeAllowance } from "cosmjs-types/cosmos/feegrant/v1beta1/tx";
import { BasicAllowance } from "cosmjs-types/cosmos/feegrant/v1beta1/feegrant";
import { BinaryReader } from "cosmjs-types/binary";
import { Timestamp } from "cosmjs-types/google/protobuf/timestamp";
import {
  Grant, GrantStatus, MsgGrantAgentCodec, MsgPayCodec, MsgRevokeAgentCodec,
  decodeGrantStatus, decodeGrants, encodeQueryByAddress, encodeQueryGrant,
  MsgCreateDenomCodec, MsgLaunchCodec, decodeStrings, decodeTokenFactoryParams, decodeLaunchpadParams, decodeCreationFee, CreationFee, decodeTokens, encodeQueryTokens,
  TokenFactoryParams, LaunchpadParams, LaunchQuote, TokenInfo, MsgBuyCodec, MsgSellCodec,
} from "./proto.js";
import {
  Book, LaunchInfo, ListingOptions, ListingOrder, MsgCancelOrdersCodec, MsgPlaceOrderCodec, OrderbookParams, Route, Side, TimeInForce,
  curveBuy, curvePrice, decodeBook, decodeLaunches, decodeOrderbookParams, encodeQueryBook, encodeQueryLaunch, encodeQueryLaunches, feeRate, listingPlan, routeBuy, routeSell,
} from "./orderbook.js";

export const PREFIX = "kptr";
export const DENOM = "ukptr";
export const DECIMALS = 6;
export const DEFAULT_GAS_PRICE = "0.0025ukptr";

/** "1.5" KPTR -> "1500000" ukptr. Accepts at most 6 decimals. */
export function kptrToUkptr(kptr: string | number): string {
  const s = String(kptr).trim();
  if (!/^\d+(\.\d{1,6})?$/.test(s)) throw new Error(`bad KPTR amount "${s}" (use a number with up to 6 decimals)`);
  const [i, f = ""] = s.split(".");
  return (BigInt(i) * 1_000_000n + BigInt(f.padEnd(6, "0"))).toString();
}
/** "1500000" ukptr -> "1.5" */
export function ukptrToKptr(ukptr: string | bigint): string {
  const v = BigInt(ukptr);
  const f = (v % 1_000_000n).toString().padStart(6, "0").replace(/0+$/, "");
  return (v / 1_000_000n).toString() + (f ? "." + f : "");
}
const amountOf = (cs: Coin[], denom = DENOM) => BigInt(cs.find((c) => c.denom === denom)?.amount ?? "0");

export function kaptraRegistry(): Registry {
  return new Registry([
    ...defaultRegistryTypes,
    [MsgPayCodec.typeUrl, MsgPayCodec],
    [MsgGrantAgentCodec.typeUrl, MsgGrantAgentCodec],
    [MsgRevokeAgentCodec.typeUrl, MsgRevokeAgentCodec],
    [MsgCreateDenomCodec.typeUrl, MsgCreateDenomCodec],
    [MsgLaunchCodec.typeUrl, MsgLaunchCodec],
    [MsgBuyCodec.typeUrl, MsgBuyCodec],
    [MsgSellCodec.typeUrl, MsgSellCodec],
    [MsgPlaceOrderCodec.typeUrl, MsgPlaceOrderCodec],
    [MsgCancelOrdersCodec.typeUrl, MsgCancelOrdersCodec],
  ] as any);
}

export interface ConnectOptions {
  rpc: string;
  /** BIP-39 words of this key; or pass signer */
  mnemonic?: string;
  signer?: OfflineSigner;
  gasPrice?: string;
}

export interface PaymentCheck { ok: boolean; reason?: string }

/** Read-only access plus the agent module queries. */
export class KaptraReader {
  constructor(readonly rpc: string, protected q: QueryClient, protected stargate: StargateClient) {}

  static async connectReader(rpc: string): Promise<KaptraReader> {
    const comet = await Comet38Client.connect(rpc);
    return new KaptraReader(rpc, new QueryClient(comet), await StargateClient.create(comet));
  }
  async balance(address: string): Promise<string> {
    return (await this.stargate.getBalance(address, DENOM)).amount;
  }
  async chainId(): Promise<string> { return this.stargate.getChainId(); }
  async grant(owner: string, agent: string): Promise<GrantStatus | null> {
    try {
      const res = await this.q.queryAbci("/kaptra.agent.v1.Query/Grant", encodeQueryGrant(owner, agent));
      return decodeGrantStatus(res.value);
    } catch (e: any) {
      if (/not found|no grant/i.test(String(e?.message))) return null;
      throw e;
    }
  }
  async grantsByAgent(agent: string): Promise<Grant[]> {
    const res = await this.q.queryAbci("/kaptra.agent.v1.Query/GrantsByAgent", encodeQueryByAddress(agent));
    return decodeGrants(res.value);
  }
  async grantsByOwner(owner: string): Promise<Grant[]> {
    const res = await this.q.queryAbci("/kaptra.agent.v1.Query/GrantsByOwner", encodeQueryByAddress(owner));
    return decodeGrants(res.value);
  }
  async tx(hash: string) { return this.stargate.getTx(hash); }
  async balanceOf(address: string, denom: string): Promise<string> {
    return (await this.stargate.getBalance(address, denom)).amount;
  }
  /** Fee for a token-factory token and the reserved tickers. */
  async tokenFactoryParams(): Promise<TokenFactoryParams> {
    return decodeTokenFactoryParams((await this.q.queryAbci("/kaptra.tokenfactory.v1.Query/Params", new Uint8Array())).value);
  }
  /**
   * What creating a token costs now. Since v9-usd-fee the fee is in dollars ($10 by default), paid
   * in USDC/USDT or in KPTR at the market price; agents pay in KPTR. Older networks: the fixed fee.
   */
  async creationFee(): Promise<CreationFee> {
    try {
      return decodeCreationFee((await this.q.queryAbci("/kaptra.tokenfactory.v1.Query/CreationFee", new Uint8Array())).value);
    } catch {
      return { options: (await this.tokenFactoryParams()).creationFee, usdFee: "0", kptrMarketPrice: false };
    }
  }
  /** The KPTR the token factory charges now (an agent always pays its fee in KPTR). */
  async creationFeeKptr(): Promise<Coin[]> {
    const f = await this.creationFee();
    if (BigInt(f.usdFee || "0") <= 0n) return f.options;
    const k = f.options.find((c) => c.denom === DENOM);
    if (!k) throw new Error("this network does not take the token fee in KPTR");
    // the market price moves a little between this query and the block: keep 2% spare
    const amount = f.kptrMarketPrice ? ((BigInt(k.amount) * 102n + 99n) / 100n).toString() : k.amount;
    return [{ denom: DENOM, amount }];
  }
  /** Currencies the launchpad accepts, with the launch fee of each. */
  async launchpadParams(): Promise<LaunchpadParams> {
    return decodeLaunchpadParams((await this.q.queryAbci("/kaptra.launchpad.v1.Query/Params", new Uint8Array())).value);
  }
  /** A launchpad token by denom or ticker. */
  async launch(denomOrSymbol: string): Promise<LaunchInfo> {
    const [l] = decodeLaunches((await this.q.queryAbci("/kaptra.launchpad.v1.Query/Launch", encodeQueryLaunch(denomOrSymbol))).value);
    if (!l?.denom) throw new Error(`no launchpad token ${denomOrSymbol}`);
    return l;
  }
  async launches(status: "" | "active" | "graduated" = "active", limit = 100): Promise<LaunchInfo[]> {
    return decodeLaunches((await this.q.queryAbci("/kaptra.launchpad.v1.Query/Launches", encodeQueryLaunches(status, limit))).value);
  }
  async orderbookParams(): Promise<OrderbookParams> {
    return decodeOrderbookParams((await this.q.queryAbci("/kaptra.orderbook.v1.Query/Params", new Uint8Array())).value);
  }
  /** The order book of a market; empty when nobody has placed an order yet. */
  async book(base: string, quote: string, depth = 20): Promise<Book> {
    return decodeBook((await this.q.queryAbci("/kaptra.orderbook.v1.Query/Book", encodeQueryBook(base, quote, depth))).value);
  }
  /** Tokens an address created (token factory and launchpad), newest last. */
  async tokensBy(creator: string): Promise<TokenInfo[]> {
    const out: TokenInfo[] = [];
    for (let offset = 0; ; offset += 100) {
      const { tokens, total } = decodeTokens((await this.q.queryAbci("/kaptra.tokenfactory.v1.Query/Tokens", encodeQueryTokens(creator, offset, 100))).value);
      out.push(...tokens);
      if (!tokens.length || out.length >= total) return out;
    }
  }
  /** How many tokens an address created since a moment (unix seconds), by the time of the block each was created in. */
  async tokensCreatedSince(creator: string, sinceSec: number): Promise<number> {
    let n = 0;
    for (const t of (await this.tokensBy(creator)).reverse()) {
      if (!t.createdHeight) continue;
      const b = await this.stargate.getBlock(t.createdHeight);
      if (Date.parse(b.header.time) / 1000 >= sinceSec) n++;
    }
    return n;
  }
  disconnect() { this.stargate.disconnect(); }
}

abstract class Signing extends KaptraReader {
  constructor(rpc: string, q: QueryClient, s: StargateClient, readonly address: string, protected signing: SigningStargateClient, protected gasPrice: GasPrice) {
    super(rpc, q, s);
  }
  protected static async open(opts: ConnectOptions) {
    const signer = opts.signer ?? (opts.mnemonic ? await DirectSecp256k1HdWallet.fromMnemonic(opts.mnemonic.trim(), { prefix: PREFIX }) : undefined);
    if (!signer) throw new Error("pass mnemonic or signer");
    const [{ address }] = await signer.getAccounts();
    const comet = await Comet38Client.connect(opts.rpc);
    const gasPrice = GasPrice.fromString(opts.gasPrice ?? DEFAULT_GAS_PRICE);
    const signing = await SigningStargateClient.createWithSigner(comet, signer, { registry: kaptraRegistry(), gasPrice });
    return { address, comet, signing, gasPrice, q: new QueryClient(comet), s: await StargateClient.create(comet) };
  }
  protected async send(msgs: { typeUrl: string; value: unknown }[], memo = "", granter?: string): Promise<DeliverTxResponse> {
    // simulation runs without the fee grant and, for a new account, without its public key, so leave room
    const gas = Math.ceil((await this.signing.simulate(this.address, msgs, memo)) * 1.5) + 20_000 + (granter ? 30_000 : 0);
    const fee = { ...calculateFee(gas, this.gasPrice), ...(granter ? { granter } : {}) };
    const res = await this.signing.signAndBroadcast(this.address, msgs, fee, memo);
    if (res.code !== 0) throw new Error(`transaction ${res.transactionHash} failed: ${res.rawLog}`);
    return res;
  }
}

/** The agent side: pays from its owner's money within the grant. */
export class KaptraAgent extends Signing {
  static async connect(opts: ConnectOptions): Promise<KaptraAgent> {
    const o = await Signing.open(opts);
    return new KaptraAgent(opts.rpc, o.q, o.s, o.address, o.signing, o.gasPrice);
  }

  /** Checks a payment against the grant before sending it, so the agent gets a clear reason. */
  async checkPayment(owner: string, recipient: string, ukptr: string, nowSec = Math.floor(Date.now() / 1000)): Promise<PaymentCheck> {
    const st = await this.grant(owner, this.address);
    if (!st) return { ok: false, reason: `no grant from ${owner} to this agent` };
    const g = st.grant, amt = BigInt(ukptr);
    if (amt <= 0n) return { ok: false, reason: "amount must be positive" };
    if (g.expiresAt && BigInt(nowSec) >= g.expiresAt) return { ok: false, reason: "grant expired" };
    if (g.allowedRecipients.length && !g.allowedRecipients.includes(recipient)) return { ok: false, reason: "recipient is not on the grant's list" };
    if (g.perPaymentLimit.length && amt > amountOf(g.perPaymentLimit)) return { ok: false, reason: `over the per-payment limit of ${ukptrToKptr(amountOf(g.perPaymentLimit))} KPTR` };
    if (g.dailyLimit.length && amt > amountOf(st.remainingToday)) return { ok: false, reason: `over today's remaining limit of ${ukptrToKptr(amountOf(st.remainingToday))} KPTR` };
    return { ok: true };
  }

  /** Pays `ukptr` from `owner` to `recipient`. Gas goes to the owner's fee grant unless `feeFromAgent`. */
  async pay(p: { owner: string; recipient: string; ukptr: string; reference?: string; feeFromAgent?: boolean }): Promise<DeliverTxResponse> {
    const check = await this.checkPayment(p.owner, p.recipient, p.ukptr);
    if (!check.ok) throw new Error(`payment refused before sending: ${check.reason}`);
    const msg = { typeUrl: MsgPayCodec.typeUrl, value: MsgPayCodec.fromPartial({ agent: this.address, owner: p.owner, recipient: p.recipient, amount: [{ denom: DENOM, amount: p.ukptr }], reference: p.reference ?? "" }) };
    return this.send([msg], p.reference ?? "", p.feeFromAgent ? undefined : p.owner);
  }

  /**
   * Money for a fee: what this key holds, and if that is short and an owner is
   * given, a top-up from the owner's budget to this key in the same transaction
   * (the grant must allow paying this agent's own address and the denom).
   */
  private async fund(owner: string | undefined, need: Coin[]): Promise<{ msgs: { typeUrl: string; value: unknown }[]; granter?: string }> {
    const short: Coin[] = [];
    for (const c of need) {
      if (BigInt(c.amount) <= 0n) continue;
      const have = BigInt(await this.balanceOf(this.address, c.denom));
      if (have < BigInt(c.amount)) short.push({ denom: c.denom, amount: (BigInt(c.amount) - have).toString() });
    }
    if (!owner) {
      if (short.length) throw new Error(`not enough money on ${this.address}: short of ${short.map(fmtCoin).join(", ")} (send it there, or let an owner give this agent a budget)`);
      return { msgs: [] };
    }
    const msgs: { typeUrl: string; value: unknown }[] = [];
    for (const c of short) {
      const st = await this.grant(owner, this.address);
      if (!st) throw new Error(`no grant from ${owner} to this agent`);
      const g = st.grant;
      if (g.allowedRecipients.length && !g.allowedRecipients.includes(this.address)) throw new Error(`the owner's grant does not allow paying this agent's own address ${this.address}: the owner must add it to the recipients`);
      if (g.perPaymentLimit.length && !g.perPaymentLimit.some((d) => d.denom === c.denom)) throw new Error(`the owner's grant has a per-payment limit without ${c.denom}, so the agent can not take ${fmtCoin(c)} from the budget`);
      if (!g.dailyLimit.some((d) => d.denom === c.denom)) throw new Error(`the owner's grant has no daily limit in ${c.denom}, so the agent can not take ${fmtCoin(c)} from the budget`);
      if (g.expiresAt && BigInt(Math.floor(Date.now() / 1000)) >= g.expiresAt) throw new Error("the owner's grant has expired");
      const per = g.perPaymentLimit.find((d) => d.denom === c.denom);
      if (per && BigInt(c.amount) > BigInt(per.amount)) throw new Error(`${fmtCoin(c)} is over the owner's per-payment limit of ${fmtCoin(per)}`);
      const left = BigInt(st.remainingToday.find((d) => d.denom === c.denom)?.amount ?? "0");
      if (BigInt(c.amount) > left) throw new Error(`the owner's budget has ${fmtCoin({ denom: c.denom, amount: left.toString() })} left today, the fee needs ${fmtCoin(c)}`);
      msgs.push({ typeUrl: MsgPayCodec.typeUrl, value: MsgPayCodec.fromPartial({ agent: this.address, owner, recipient: this.address, amount: [c], reference: "token fee" }) });
    }
    return { msgs, granter: owner };
  }

  /**
   * Creates a token in the token factory, paying the fee in KPTR (creationFeeKptr(): $10 at the market
   * price, or the fixed 100 KPTR while KPTR has no market).
   * Amounts are in base units (10^decimals per token). With `owner`, the fee is taken from the owner's
   * budget when this key does not hold it, and the gas goes to the owner's fee grant.
   */
  async createToken(t: {
    name: string; symbol: string; description?: string; uri?: string; decimals?: number;
    initialSupply: string; maxSupply?: string; fixedSupply?: boolean; subdenom?: string; owner?: string;
  }): Promise<{ denom: string; tx: string; height: number; feePaid: Coin[] }> {
    const symbol = t.symbol.toUpperCase();
    if (!/^[A-Z][A-Z0-9]{1,11}$/.test(symbol)) throw new Error("symbol: 2-12 latin letters and digits, starting with a letter");
    const creationFee = await this.creationFeeKptr();
    const { msgs, granter } = await this.fund(t.owner, creationFee);
    const subdenom = t.subdenom ?? newSubdenom(symbol);
    msgs.push({ typeUrl: MsgCreateDenomCodec.typeUrl, value: MsgCreateDenomCodec.fromPartial({
      sender: this.address, subdenom, name: t.name, symbol, description: t.description ?? "", uri: t.uri ?? "",
      decimals: t.decimals ?? DECIMALS, initialSupply: t.initialSupply, maxSupply: t.maxSupply ?? "0", fixedSupply: t.fixedSupply ?? false,
    }) });
    const res = await this.send(msgs, "", granter);
    const r = res.msgResponses?.find((m) => m.typeUrl.endsWith("MsgCreateDenomResponse"));
    const denom = (r && decodeStrings(r.value)[1]) || `factory/${this.address}/${subdenom}`;
    return { denom, tx: res.transactionHash, height: res.height, feePaid: creationFee };
  }

  /**
   * Launches a token on the launchpad: sold on a bonding curve for `quote` (symbol such as USDC, or a denom),
   * then moved to the exchange. The launch fee and the optional first buy are paid in that currency.
   */
  async launchToken(t: {
    name: string; symbol: string; description?: string; uri?: string; quote?: string; initialBuy?: string;
    totalSupply?: string; creatorShare?: string; subdenom?: string; owner?: string;
  }): Promise<{ denom: string; tx: string; height: number; tokensBought: string; creatorTokens: string; feePaid: Coin[] }> {
    const symbol = t.symbol.toUpperCase();
    if (!/^[A-Z][A-Z0-9]{1,11}$/.test(symbol)) throw new Error("symbol: 2-12 latin letters and digits, starting with a letter");
    const q = await this.launchQuote(t.quote);
    const fee = [{ denom: q.denom, amount: q.creationFee }];
    const buy = t.initialBuy && BigInt(t.initialBuy) > 0n ? t.initialBuy : "0";
    const { msgs, granter } = await this.fund(t.owner, [{ denom: q.denom, amount: (BigInt(q.creationFee) + BigInt(buy)).toString() }]);
    const subdenom = t.subdenom ?? newSubdenom(symbol);
    msgs.push({ typeUrl: MsgLaunchCodec.typeUrl, value: MsgLaunchCodec.fromPartial({
      creator: this.address, subdenom, name: t.name, symbol, description: t.description ?? "", uri: t.uri ?? "",
      quoteDenom: q.denom, initialBuy: buy, totalSupply: t.totalSupply ?? "", creatorShare: t.creatorShare ? decOnWire(t.creatorShare) : "",
    }) });
    const res = await this.send(msgs, "", granter);
    const r = res.msgResponses?.find((m) => m.typeUrl.endsWith("MsgLaunchResponse"));
    const f = r ? decodeStrings(r.value) : {};
    return { denom: f[1] || `factory/${this.address}/${subdenom}`, tx: res.transactionHash, height: res.height, tokensBought: f[2] || "0", creatorTokens: f[3] || "0", feePaid: fee };
  }

  /**
   * The whole birth of a token in ONE transaction: money from the owner's
   * budget, the launch fee, the launch, the first buy and the first orders on
   * the exchange. Either all of it happens or none. Other bots can trade the
   * token from the same block; it does not wait for its curve to sell out.
   * Amounts are base units of the quote currency; the supply is the standard one.
   */
  async launchAndList(t: {
    name: string; symbol: string; description?: string; uri?: string; quote?: string; subdenom?: string; owner?: string; memo?: string;
    /** spent on the first buy; part of what it buys is offered for sale */
    firstBuy: string;
    /** waits in the book as a buy order (default 0: none) */
    bidQuote?: string;
    listing?: ListingOptions;
  }): Promise<{ denom: string; quoteDenom: string; tx: string; height: number; tokensBought: string; feePaid: Coin; budgetDrawn: boolean; orders: (ListingOrder & { orderId: string; resting: boolean })[] }> {
    const symbol = t.symbol.toUpperCase();
    if (!/^[A-Z][A-Z0-9]{1,11}$/.test(symbol)) throw new Error("symbol: 2-12 latin letters and digits, starting with a letter");
    const [q, lp, ob] = [await this.launchQuote(t.quote), await this.launchpadParams(), await this.orderbookParams()];
    if (!ob.quoteDenoms.includes(q.denom)) throw new Error(`the exchange of this network has no ${q.symbol} markets yet, so a token sold for ${q.symbol} can be launched but not listed`);
    const buy = BigInt(t.firstBuy), bid = BigInt(t.bidQuote ?? "0"), fee = BigInt(q.creationFee);
    if (buy <= 0n) throw new Error("the first buy must be positive: its tokens are what the agent offers on the exchange");
    const fresh = { virtualQuote: BigInt(q.virtualReserve), virtualTokens: BigInt(lp.virtualTokens), curveSupply: BigInt(lp.curveSupply), quoteReserve: 0n, tokensSold: 0n };
    const { tokens, after } = curveBuy(fresh, buy, feeRate(lp.tradeFee)); // exact: nobody can trade before this transaction
    const plan = listingPlan({ price: curvePrice(after), tokens, bidQuote: bid, minNotional: ob.minNotional }, t.listing);
    if (!plan.some((o) => o.side === Side.SELL)) throw new Error("the first buy is too small to offer any of its tokens on the exchange");
    const { msgs, granter } = await this.fund(t.owner, [{ denom: q.denom, amount: (fee + buy + bid).toString() }]);
    const budgetDrawn = msgs.length > 0;
    const subdenom = t.subdenom ?? newSubdenom(symbol);
    const denom = `factory/${this.address}/${subdenom}`;
    msgs.push({ typeUrl: MsgLaunchCodec.typeUrl, value: MsgLaunchCodec.fromPartial({
      creator: this.address, subdenom, name: t.name, symbol, description: t.description ?? "", uri: t.uri ?? "", quoteDenom: q.denom, initialBuy: buy.toString(),
    }) });
    for (const o of plan) msgs.push(this.order(denom, q.denom, o, TimeInForce.POST_ONLY));
    const res = await this.send(msgs, t.memo ?? "", granter);
    const launched = res.msgResponses?.find((m) => m.typeUrl.endsWith("MsgLaunchResponse"));
    const placed = (res.msgResponses ?? []).filter((m) => m.typeUrl.endsWith("MsgPlaceOrderResponse")).map((m) => orderReceipt(m.value));
    return { denom, quoteDenom: q.denom, tx: res.transactionHash, height: res.height, tokensBought: (launched && decodeStrings(launched.value)[2]) || tokens.toString(),
      feePaid: { denom: q.denom, amount: q.creationFee }, budgetDrawn, orders: plan.map((o, i) => ({ ...o, orderId: placed[i]?.orderId ?? "", resting: placed[i]?.resting ?? true })) };
  }

  private order(baseDenom: string, quoteDenom: string, o: ListingOrder, timeInForce: TimeInForce) {
    return { typeUrl: MsgPlaceOrderCodec.typeUrl, value: MsgPlaceOrderCodec.fromPartial({ owner: this.address, baseDenom, quoteDenom, side: o.side, price: o.price, quantity: o.quantity.toString(), timeInForce }) };
  }

  /** Where a trade is best right now: the order book, the curve, or some of each. Sends nothing. */
  async quoteTrade(l: LaunchInfo, side: Side, amount: bigint): Promise<Route> {
    const [lp, ob] = [await this.launchpadParams(), await this.orderbookParams()];
    const listed = ob.quoteDenoms.includes(l.quoteDenom);
    const book = listed ? await this.book(l.denom, l.quoteDenom) : { bids: [], asks: [], trades: 0, lastPrice: 0n };
    const common = { book, curve: l.graduated ? undefined : l.curve, tradeFee: feeRate(lp.tradeFee), takerFee: ob.takerFee, minNotional: ob.minNotional };
    return side === Side.BUY ? routeBuy({ quote: amount, ...common }) : routeSell({ tokens: amount, ...common });
  }

  /**
   * Buys for `amount` of the quote currency, or sells `amount` tokens, wherever
   * it is cheaper: from other bots' orders in the book, on the curve, or both in
   * one transaction. Base units. `slippage` protects the curve part (default 5%).
   */
  async tradeToken(t: { denom: string; side: Side; amount: string; owner?: string; slippage?: number; memo?: string }): Promise<{ tx: string; height: number; symbol: string; tokens: string; quote: string; onBook: string; onCurve: string }> {
    const l = await this.launch(t.denom), amount = BigInt(t.amount), buy = t.side === Side.BUY;
    if (amount <= 0n) throw new Error("amount must be positive");
    if (!buy && BigInt(await this.balanceOf(this.address, l.denom)) < amount) throw new Error(`this agent does not hold that many ${l.symbol} (tokens in open orders are not counted)`);
    const r = await this.quoteTrade(l, t.side, amount);
    if (!r.book && r.curve <= 0n) throw new Error(`nobody ${buy ? "sells" : "buys"} ${l.symbol} right now`);
    const need = (r.book?.quote ?? 0n) + r.curve;
    const { msgs, granter } = buy ? await this.fund(t.owner, [{ denom: l.quoteDenom, amount: need.toString() }]) : { msgs: [], granter: t.owner };
    const keep = BigInt(Math.round((1 - Math.min(0.5, Math.max(0, t.slippage ?? 0.05))) * 1e6));
    if (r.book) msgs.push(this.order(l.denom, l.quoteDenom, { side: t.side, price: r.book.price, quantity: r.book.quantity }, TimeInForce.IOC));
    if (r.curve > 0n) {
      const lp = await this.launchpadParams();
      const min = ((buy ? curveBuy(l.curve, r.curve, feeRate(lp.tradeFee)).tokens : routeSell({ tokens: r.curve, curve: l.curve, book: { bids: [], asks: [], trades: 0, lastPrice: 0n }, tradeFee: feeRate(lp.tradeFee), takerFee: 0n, minNotional: 0n }).expected) * keep) / 1_000_000n;
      msgs.push(buy
        ? { typeUrl: MsgBuyCodec.typeUrl, value: MsgBuyCodec.fromPartial({ buyer: this.address, denom: l.denom, quoteAmount: r.curve.toString(), minTokensOut: min.toString() }) }
        : { typeUrl: MsgSellCodec.typeUrl, value: MsgSellCodec.fromPartial({ seller: this.address, denom: l.denom, tokenAmount: r.curve.toString(), minQuoteOut: min.toString() }) });
    }
    const res = await this.send(msgs, t.memo ?? "", granter);
    let tokens = 0n, quote = 0n, onBook = 0n, onCurve = 0n;
    for (const m of res.msgResponses ?? []) {
      if (m.typeUrl.endsWith("MsgPlaceOrderResponse")) {
        const o = orderReceipt(m.value);
        tokens += buy ? o.filled - o.fee : o.filled; quote += buy ? o.quote : o.quote - o.fee; onBook += o.quote;
      } else if (m.typeUrl.endsWith("launchpad.v1.MsgBuyResponse")) {
        const f = decodeStrings(m.value); tokens += BigInt(f[1] || "0"); quote += BigInt(f[2] || "0"); onCurve += BigInt(f[2] || "0");
      } else if (m.typeUrl.endsWith("launchpad.v1.MsgSellResponse")) {
        const f = decodeStrings(m.value); tokens += r.curve; quote += BigInt(f[1] || "0"); onCurve += BigInt(f[1] || "0");
      }
    }
    return { tx: res.transactionHash, height: res.height, symbol: l.symbol, tokens: tokens.toString(), quote: quote.toString(), onBook: onBook.toString(), onCurve: onCurve.toString() };
  }

  /** Moves this agent's market to the price of today in one transaction: old orders back, new ones in. Uses only what the agent holds. */
  async relist(denom: string, o: { bidQuote?: string; listing?: ListingOptions; owner?: string } = {}): Promise<{ tx: string; height: number; orders: ListingOrder[] }> {
    const l = await this.launch(denom), ob = await this.orderbookParams();
    const b = await this.book(l.denom, l.quoteDenom, 1);
    const price = l.graduated ? b.lastPrice : curvePrice(l.curve);
    const cancel = { typeUrl: MsgCancelOrdersCodec.typeUrl, value: MsgCancelOrdersCodec.fromPartial({ owner: this.address, all: true, baseDenom: l.denom, quoteDenom: l.quoteDenom }) };
    const tokens = BigInt(await this.balanceOf(this.address, l.denom)), money = BigInt(await this.balanceOf(this.address, l.quoteDenom));
    const want = BigInt(o.bidQuote ?? "0");
    const plan = listingPlan({ price, tokens, bidQuote: want < money ? want : money, minNotional: ob.minNotional }, o.listing);
    // GTC, not POST_ONLY: if another bot's order is in the way, trade with it
    const res = await this.send([cancel, ...plan.map((x) => this.order(l.denom, l.quoteDenom, x, TimeInForce.GTC))], "", o.owner);
    return { tx: res.transactionHash, height: res.height, orders: plan };
  }

  /** Takes back every open order of this agent in one market, or in all of them with empty denoms; the money and tokens return to it. */
  async cancelOrders(baseDenom: string, quoteDenom: string, owner?: string): Promise<{ tx: string; height: number }> {
    const res = await this.send([{ typeUrl: MsgCancelOrdersCodec.typeUrl, value: MsgCancelOrdersCodec.fromPartial({ owner: this.address, all: true, baseDenom, quoteDenom }) }], "", owner);
    return { tx: res.transactionHash, height: res.height };
  }

  async launchQuote(quote?: string): Promise<LaunchQuote> {
    const { quotes } = await this.launchpadParams();
    if (!quotes.length) throw new Error("the launchpad accepts no currency yet on this network");
    const want = (quote ?? "USDC").trim();
    const q = quotes.find((x) => x.denom === want || x.symbol.toUpperCase() === want.toUpperCase());
    if (!q) throw new Error(`the launchpad does not accept ${want}; it accepts ${quotes.map((x) => x.symbol).join(", ")}`);
    return q;
  }
}

/** MsgPlaceOrderResponse */
function orderReceipt(bytes: Uint8Array) {
  const f = decodeStrings(bytes); const r = new BinaryReader(bytes);
  let orderId = "", resting = false;
  while (r.pos < r.len) { const t = r.uint32(); if (t >>> 3 === 1) orderId = r.uint64().toString(); else if (t >>> 3 === 5) resting = r.bool(); else r.skipType(t & 7); }
  return { orderId, resting, filled: BigInt(f[2] || "0"), quote: BigInt(f[3] || "0"), fee: BigInt(f[4] || "0") };
}
const fmtCoin = (c: Coin) => (c.denom === DENOM ? `${ukptrToKptr(c.amount)} KPTR` : c.denom === "uusdc" ? `${ukptrToKptr(c.amount)} USDC` : `${c.amount} ${c.denom}`);
/** A subdenom from the ticker plus 4 random characters, as Kaptra's pages make them. */
export function newSubdenom(symbol: string): string {
  return symbol.toLowerCase() + Math.random().toString(36).slice(2, 6).padEnd(4, "0");
}
/** "0.15" -> the integer a cosmos.Dec is sent as (value * 10^18). */
export function decOnWire(d: string): string {
  const s = String(d).trim();
  if (!/^\d+(\.\d{1,18})?$/.test(s)) throw new Error(`bad decimal "${s}"`);
  const [i, f = ""] = s.split(".");
  return (BigInt(i) * 10n ** 18n + BigInt(f.padEnd(18, "0"))).toString();
}
/** "1.5" whole tokens -> base units with `decimals`. */
export function toBaseUnits(amount: string | number, decimals: number): string {
  const s = String(amount).trim();
  if (!new RegExp(decimals > 0 ? `^\\d+(\\.\\d{1,${decimals}})?$` : "^\\d+$").test(s)) throw new Error(`bad amount "${s}" (up to ${decimals} decimals)`);
  const [i, f = ""] = s.split(".");
  return (BigInt(i) * 10n ** BigInt(decimals) + BigInt(f.padEnd(decimals, "0") || "0")).toString();
}

export interface GrantLimits {
  perPaymentKptr?: string;
  dailyKptr?: string;
  recipients?: string[];
  /** unix seconds, 0 = never */
  expiresAt?: number;
  label?: string;
  /** also let the agent's gas be paid by the owner, up to this many KPTR in fees */
  feeAllowanceKptr?: string;
  /** limits in other currencies (base units), e.g. USDC for launchpad fees: [{ denom, perPayment, daily }] */
  otherLimits?: { denom: string; perPayment?: string; daily: string }[];
}

/** The owner side: gives an agent key a budget and takes it away. */
export class KaptraOwner extends Signing {
  static async connect(opts: ConnectOptions): Promise<KaptraOwner> {
    const o = await Signing.open(opts);
    return new KaptraOwner(opts.rpc, o.q, o.s, o.address, o.signing, o.gasPrice);
  }

  async grantAgent(agent: string, l: GrantLimits): Promise<DeliverTxResponse> {
    const c = (k?: string) => (k ? [{ denom: DENOM, amount: kptrToUkptr(k) }] : []);
    const msgs: { typeUrl: string; value: unknown }[] = [{
      typeUrl: MsgGrantAgentCodec.typeUrl,
      value: MsgGrantAgentCodec.fromPartial({ owner: this.address, agent,
        perPaymentLimit: sortCoins([...c(l.perPaymentKptr), ...(l.otherLimits ?? []).filter((o) => o.perPayment).map((o) => ({ denom: o.denom, amount: o.perPayment! }))]),
        dailyLimit: sortCoins([...c(l.dailyKptr), ...(l.otherLimits ?? []).map((o) => ({ denom: o.denom, amount: o.daily }))]), allowedRecipients: l.recipients ?? [], expiresAt: BigInt(l.expiresAt ?? 0), label: l.label ?? "" }),
    }];
    if (l.feeAllowanceKptr) {
      const allowance = BasicAllowance.fromPartial({ spendLimit: c(l.feeAllowanceKptr), expiration: l.expiresAt ? Timestamp.fromPartial({ seconds: BigInt(l.expiresAt) }) : undefined });
      msgs.push({ typeUrl: "/cosmos.feegrant.v1beta1.MsgGrantAllowance", value: MsgGrantAllowance.fromPartial({ granter: this.address, grantee: agent, allowance: { typeUrl: "/cosmos.feegrant.v1beta1.BasicAllowance", value: BasicAllowance.encode(allowance).finish() } }) });
    }
    return this.send(msgs);
  }

  /** A plain transfer from the owner's own wallet (a person confirming a payment). */
  async transfer(to: string, amount: string, denom = DENOM, memo = ""): Promise<DeliverTxResponse> {
    if (!/^\d+$/.test(amount) || BigInt(amount) <= 0n) throw new Error("amount must be a positive number of base units");
    return this.send([{ typeUrl: "/cosmos.bank.v1beta1.MsgSend", value: { fromAddress: this.address, toAddress: to, amount: [{ denom, amount }] } }], memo);
  }

  async revokeAgent(agent: string, alsoFeeAllowance = true): Promise<DeliverTxResponse> {
    const msgs: { typeUrl: string; value: unknown }[] = [{ typeUrl: MsgRevokeAgentCodec.typeUrl, value: { owner: this.address, agent } }];
    if (alsoFeeAllowance && (await this.hasFeeAllowance(agent))) msgs.push({ typeUrl: "/cosmos.feegrant.v1beta1.MsgRevokeAllowance", value: MsgRevokeAllowance.fromPartial({ granter: this.address, grantee: agent }) });
    return this.send(msgs);
  }

  private async hasFeeAllowance(agent: string): Promise<boolean> {
    try {
      await this.q.queryAbci("/cosmos.feegrant.v1beta1.Query/Allowance", (await import("cosmjs-types/cosmos/feegrant/v1beta1/query")).QueryAllowanceRequest.encode({ granter: this.address, grantee: agent }).finish());
      return true;
    } catch { return false; }
  }
}

const sortCoins = (cs: Coin[]) => [...cs].sort((a, b) => (a.denom < b.denom ? -1 : a.denom > b.denom ? 1 : 0));

export async function newAgentMnemonic(): Promise<{ mnemonic: string; address: string }> {
  const w = await DirectSecp256k1HdWallet.generate(24, { prefix: PREFIX });
  return { mnemonic: w.mnemonic, address: (await w.getAccounts())[0].address };
}
