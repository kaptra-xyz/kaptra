// The exchange (x/orderbook) for agents: message codecs, exact curve math of
// the launchpad, and the plan of a token's first orders. A token can be traded
// in the order book from the block it is created in; it does not have to sell
// out its bonding curve first.
import { BinaryReader, BinaryWriter } from "cosmjs-types/binary";

export enum Side { BUY = 1, SELL = 2 }
export enum TimeInForce { GTC = 0, IOC = 1, POST_ONLY = 2 }

const ONE = 10n ** 18n;
/** cosmos.Dec on the wire (an integer × 10^18) -> bigint and back, no floats. */
export const priceToNumber = (p: bigint) => Number(p) / 1e18;
export function priceToString(p: bigint): string {
  const f = (p % ONE).toString().padStart(18, "0").replace(/0+$/, "");
  return (p / ONE).toString() + (f ? "." + f : "");
}
/** "0.0000048" -> bigint × 10^18 */
export function parsePrice(s: string): bigint {
  const t = String(s).trim();
  if (!/^\d+(\.\d+)?$/.test(t)) throw new Error(`bad price "${s}"`);
  const [i, f = ""] = t.split(".");
  return BigInt(i) * ONE + BigInt(f.slice(0, 18).padEnd(18, "0"));
}
const ceilDiv = (a: bigint, b: bigint) => (a + b - 1n) / b;
/** What `quantity` costs at `price`, in quote base units: floor, and rounded up for a buyer. */
export const quoteFor = (quantity: bigint, price: bigint) => (quantity * price) / ONE;
export const quoteForUp = (quantity: bigint, price: bigint) => ceilDiv(quantity * price, ONE);

type Input = BinaryReader | Uint8Array;
const reader = (i: Input) => (i instanceof BinaryReader ? i : new BinaryReader(i));

export interface MsgPlaceOrder { owner: string; baseDenom: string; quoteDenom: string; side: Side; /** × 10^18 */ price: bigint; quantity: string; timeInForce: TimeInForce }
export const MsgPlaceOrderCodec = {
  typeUrl: "/kaptra.orderbook.v1.MsgPlaceOrder",
  encode(m: MsgPlaceOrder, w = BinaryWriter.create()) {
    if (m.owner) w.uint32(10).string(m.owner);
    if (m.baseDenom) w.uint32(18).string(m.baseDenom);
    if (m.quoteDenom) w.uint32(26).string(m.quoteDenom);
    if (m.side) w.uint32(32).int32(m.side);
    w.uint32(42).string(m.price.toString());
    w.uint32(50).string(m.quantity);
    if (m.timeInForce) w.uint32(56).int32(m.timeInForce);
    return w;
  },
  decode(i: Input, length?: number): MsgPlaceOrder {
    const r = reader(i); const end = length === undefined ? r.len : r.pos + length;
    const m = MsgPlaceOrderCodec.fromPartial({});
    while (r.pos < end) {
      const t = r.uint32();
      switch (t >>> 3) {
        case 1: m.owner = r.string(); break; case 2: m.baseDenom = r.string(); break; case 3: m.quoteDenom = r.string(); break;
        case 4: m.side = r.int32(); break; case 5: m.price = BigInt(r.string() || "0"); break; case 6: m.quantity = r.string(); break;
        case 7: m.timeInForce = r.int32(); break; default: r.skipType(t & 7);
      }
    }
    return m;
  },
  fromPartial: (o: Partial<MsgPlaceOrder>): MsgPlaceOrder => ({ owner: "", baseDenom: "", quoteDenom: "", side: Side.BUY, price: 0n, quantity: "0", timeInForce: TimeInForce.GTC, ...o }),
};

/** Cancels every order of `owner` in one market (`all` with both denoms), or the listed ids. */
export interface MsgCancelOrders { owner: string; orderIds: string[]; all: boolean; baseDenom: string; quoteDenom: string }
export const MsgCancelOrdersCodec = {
  typeUrl: "/kaptra.orderbook.v1.MsgCancelOrders",
  encode(m: MsgCancelOrders, w = BinaryWriter.create()) {
    if (m.owner) w.uint32(10).string(m.owner);
    if (m.orderIds.length) { w.uint32(18).fork(); m.orderIds.forEach((id) => w.uint64(BigInt(id))); w.ldelim(); }
    if (m.all) w.uint32(24).bool(true);
    if (m.baseDenom) w.uint32(34).string(m.baseDenom);
    if (m.quoteDenom) w.uint32(42).string(m.quoteDenom);
    return w;
  },
  decode(i: Input, length?: number): MsgCancelOrders {
    const r = reader(i); const end = length === undefined ? r.len : r.pos + length;
    const m = MsgCancelOrdersCodec.fromPartial({});
    while (r.pos < end) {
      const t = r.uint32();
      switch (t >>> 3) {
        case 1: m.owner = r.string(); break;
        case 2: if ((t & 7) === 2) { const e = r.uint32() + r.pos; while (r.pos < e) m.orderIds.push(r.uint64().toString()); } else m.orderIds.push(r.uint64().toString()); break;
        case 3: m.all = r.bool(); break; case 4: m.baseDenom = r.string(); break; case 5: m.quoteDenom = r.string(); break;
        default: r.skipType(t & 7);
      }
    }
    return m;
  },
  fromPartial: (o: Partial<MsgCancelOrders>): MsgCancelOrders => ({ owner: "", orderIds: [], all: false, baseDenom: "", quoteDenom: "", ...o }),
};

// ---------------------------------------------------------------- queries

type Field = { n: number; s?: string; v?: bigint; b?: Uint8Array };
/** Splits a message into its fields; strings and nested messages stay as bytes until asked for. */
function fields(bytes: Uint8Array): Field[] {
  const r = new BinaryReader(bytes); const out: Field[] = [];
  while (r.pos < r.len) {
    const t = r.uint32(), n = t >>> 3;
    if ((t & 7) === 0) out.push({ n, v: r.uint64() });
    else if ((t & 7) === 2) out.push({ n, b: r.bytes() });
    else r.skipType(t & 7);
  }
  return out;
}
const str = (fs: Field[], n: number) => { const f = fs.find((x) => x.n === n); return f?.b ? new TextDecoder().decode(f.b) : ""; };
const num = (fs: Field[], n: number) => fs.find((x) => x.n === n)?.v ?? 0n;
const subs = (fs: Field[], n: number) => fs.filter((x) => x.n === n && x.b).map((x) => fields(x.b!));

export interface OrderbookParams { takerFee: bigint; quoteDenoms: string[]; minNotional: bigint }
export function decodeOrderbookParams(bytes: Uint8Array): OrderbookParams {
  const [p = []] = subs(fields(bytes), 1);
  return { takerFee: BigInt(str(p, 1) || "0"), quoteDenoms: p.filter((f) => f.n === 2 && f.b).map((f) => new TextDecoder().decode(f.b!)), minNotional: BigInt(str(p, 3) || "0") };
}
export interface Level { price: bigint; quantity: bigint }
export interface Book { bids: Level[]; asks: Level[]; trades: number; lastPrice: bigint }
export function encodeQueryBook(base: string, quote: string, depth = 20): Uint8Array {
  return BinaryWriter.create().uint32(10).string(base).uint32(18).string(quote).uint32(24).uint32(depth).finish();
}
export function decodeBook(bytes: Uint8Array): Book {
  const f = fields(bytes);
  const lv = (n: number) => subs(f, n).map((l) => ({ price: BigInt(str(l, 1) || "0"), quantity: BigInt(str(l, 2) || "0") }));
  const [m = []] = subs(f, 3);
  return { bids: lv(1), asks: lv(2), trades: Number(num(m, 7)), lastPrice: BigInt(str(m, 3) || "0") };
}

// ---------------------------------------------------------------- launchpad curve, exactly as x/launchpad/types/curve.go

export interface Curve { virtualQuote: bigint; virtualTokens: bigint; quoteReserve: bigint; tokensSold: bigint; curveSupply: bigint }
/** A trade fee like "0.01" -> × 10^18 */
export const feeRate = (s: string) => parsePrice(s);
const feeOf = (amount: bigint, fee: bigint) => ceilDiv(amount * fee, ONE);
const kOf = (c: Curve) => c.virtualQuote * c.virtualTokens;

/** Price of one base unit now, × 10^18. */
export const curvePrice = (c: Curve) => ((c.virtualQuote + c.quoteReserve) * ONE) / (c.virtualTokens - c.tokensSold);
/** Tokens a buy of `gross` (fee included) returns, and the curve after it. */
export function curveBuy(c: Curve, gross: bigint, fee: bigint): { tokens: bigint; after: Curve } {
  const net = gross - feeOf(gross, fee);
  if (net <= 0n) return { tokens: 0n, after: c };
  const y = c.virtualTokens - c.tokensSold;
  let tokens = y - ceilDiv(kOf(c), c.virtualQuote + c.quoteReserve + net);
  const left = c.curveSupply - c.tokensSold;
  if (tokens > left) tokens = left;
  return { tokens, after: { ...c, quoteReserve: c.quoteReserve + net, tokensSold: c.tokensSold + tokens } };
}
/** What selling `tokens` back to the curve pays now, after the fee. */
export function curveSell(c: Curve, tokens: bigint, fee: bigint): bigint {
  if (tokens <= 0n) return 0n;
  if (tokens > c.tokensSold) tokens = c.tokensSold;
  const y = c.virtualTokens - c.tokensSold;
  let gross = c.virtualQuote + c.quoteReserve - ceilDiv(kOf(c), y + tokens);
  if (gross > c.quoteReserve) gross = c.quoteReserve;
  return gross > 0n ? gross - feeOf(gross, fee) : 0n;
}

export interface LaunchInfo { denom: string; creator: string; quoteDenom: string; name: string; symbol: string; graduated: boolean; createdHeight: number; trades: number; curve: Curve }
/** encodeQueryLaunch takes a denom or a ticker. */
export const encodeQueryLaunch = (denom: string) => BinaryWriter.create().uint32(10).string(denom).finish();
export const encodeQueryLaunches = (status: string, limit: number) => BinaryWriter.create().uint32(10).string(status).uint32(24).uint64(BigInt(limit)).finish();
/** QueryLaunchResponse and QueryLaunchesResponse: the launches are field 1 in both. */
export function decodeLaunches(bytes: Uint8Array): LaunchInfo[] {
  return subs(fields(bytes), 1).map((v) => {
    const [l = []] = subs(v, 1);
    const n = (i: number) => BigInt(str(l, i) || "0");
    return { denom: str(l, 1), creator: str(l, 2), quoteDenom: str(l, 3), name: str(v, 2), symbol: str(v, 3), graduated: num(l, 11) === 1n, createdHeight: Number(num(l, 13)), trades: Number(num(l, 15)),
      curve: { virtualQuote: n(4), virtualTokens: n(5), curveSupply: n(6), quoteReserve: n(8), tokensSold: n(9) } };
  });
}

// ---------------------------------------------------------------- best of two venues

export interface Route { /** the part traded in the order book: an IOC order */ book?: { quantity: bigint; price: bigint; quote: bigint }; /** the part traded on the curve: quote for a buy, tokens for a sell */ curve: bigint; expected: bigint; /** the whole trade on the curve alone, to compare */ curveOnly: bigint }

/**
 * Splits a buy of `quote` between the asks that beat the curve (fees included)
 * and the curve. `curve` is undefined for a token that has left its curve.
 */
export function routeBuy(p: { quote: bigint; book: Book; curve?: Curve; tradeFee: bigint; takerFee: bigint; minNotional: bigint; maxPrice?: bigint }): Route {
  const only = p.curve ? curveBuy(p.curve, p.quote, p.tradeFee).tokens : 0n;
  let left = p.quote, qty = 0n, worst = 0n;
  for (const a of p.book.asks) {
    if (left <= 0n || (p.maxPrice !== undefined && a.price > p.maxPrice)) break;
    // tokens per unit of quote after the fee, against the curve for the whole amount
    if (p.curve && (ONE - p.takerFee) * p.quote <= only * a.price) break;
    const afford = (left * ONE) / a.price, take = afford < a.quantity ? afford : a.quantity;
    if (take <= 0n) break;
    qty += take; worst = a.price;
    left = p.quote - quoteForUp(qty, worst); // the escrow is taken at the limit price
    if (left < 0n) { qty = (p.quote * ONE) / worst; left = 0n; }
  }
  if (qty <= 0n || quoteFor(qty, worst) < p.minNotional) return { curve: p.curve ? p.quote : 0n, expected: only, curveOnly: only };
  const rest = p.curve && left >= p.minNotional ? left : 0n;
  return { book: { quantity: qty, price: worst, quote: quoteForUp(qty, worst) }, curve: rest, curveOnly: only,
    expected: qty - (qty * p.takerFee) / ONE + (rest > 0n ? curveBuy(p.curve!, rest, p.tradeFee).tokens : 0n) };
}

/** The same for a sale of `tokens`: the bids that pay more than the curve, then the curve. */
export function routeSell(p: { tokens: bigint; book: Book; curve?: Curve; tradeFee: bigint; takerFee: bigint; minNotional: bigint; minPrice?: bigint }): Route {
  const only = p.curve ? curveSell(p.curve, p.tokens, p.tradeFee) : 0n;
  let left = p.tokens, got = 0n, worst = 0n;
  for (const b of p.book.bids) {
    if (left <= 0n || (p.minPrice !== undefined && b.price < p.minPrice)) break;
    if (p.curve && b.price * (ONE - p.takerFee) * p.tokens <= only * ONE * ONE) break;
    const take = left < b.quantity ? left : b.quantity;
    got += quoteFor(take, b.price); left -= take; worst = b.price;
  }
  const qty = p.tokens - left;
  if (qty <= 0n || quoteFor(qty, worst) < p.minNotional) return { curve: p.curve ? p.tokens : 0n, expected: only, curveOnly: only };
  const rest = p.curve ? left : 0n;
  return { book: { quantity: qty, price: worst, quote: got }, curve: rest, curveOnly: only,
    expected: got - (got * p.takerFee) / ONE + (rest > 0n ? curveSell(p.curve!, rest, p.tradeFee) : 0n) };
}

// ---------------------------------------------------------------- a token's first orders

export interface ListingOrder { side: Side; price: bigint; quantity: bigint }
export interface ListingOptions {
  /** share of the first buy that is offered for sale, 0-1 (default 0.6) */
  sellShare?: number;
  /** distance of the asks above the curve price (default 0.6%, 2%, 5%): the first one is cheaper than the curve, whose buyers pay a 1% fee */
  asks?: number[];
  /** distance of the bid below the curve price (default 0.5%): better than the curve, whose sellers pay 1% too */
  bid?: number;
}
/** Rounds to 6 significant digits so prices in the book read well. */
export function tidyPrice(p: bigint, up: boolean): bigint {
  const cut = 10n ** BigInt(Math.max(0, p.toString().length - 6));
  return up ? ceilDiv(p, cut) * cut : (p / cut) * cut;
}
const scale = (p: bigint, by: number) => (p * BigInt(Math.round(by * 1e6))) / 1_000_000n;

/**
 * The orders that open a token's market: some of the tokens just bought are
 * offered in steps above the curve price, and `bidQuote` waits just below it.
 * Every order meets the chain's minimum; steps that would not are merged.
 */
export function listingPlan(p: { price: bigint; tokens: bigint; bidQuote: bigint; minNotional: bigint }, o: ListingOptions = {}): ListingOrder[] {
  const share = o.sellShare ?? 0.6, steps = o.asks ?? [0.006, 0.02, 0.05], down = o.bid ?? 0.005;
  if (!(share >= 0 && share <= 1)) throw new Error("sell share must be between 0 and 1");
  if (steps.some((s) => !(s > 0)) || !(down > 0 && down < 1)) throw new Error("asks must be above the price and the bid below it");
  const out: ListingOrder[] = [];
  const sell = scale(p.tokens, share);
  for (let n = steps.length; n > 0; n--) { // fewer steps when the pieces would be under the minimum
    const part = sell / BigInt(n);
    const plan = steps.slice(0, n).map((s) => ({ side: Side.SELL, price: tidyPrice(scale(p.price, 1 + s), true), quantity: part }));
    if (part > 0n && plan.every((x) => quoteFor(x.quantity, x.price) >= p.minNotional)) { out.push(...plan); break; }
  }
  if (p.bidQuote > 0n) {
    const price = tidyPrice(scale(p.price, 1 - down), false);
    const quantity = (p.bidQuote * ONE) / price; // costs at most bidQuote, rounded up
    if (quoteFor(quantity, price) < p.minNotional) throw new Error(`the buy order is under the exchange's minimum of ${p.minNotional} base units`);
    out.push({ side: Side.BUY, price, quantity });
  }
  return out;
}

/** One amount for the whole path: the fee, three quarters of the rest as the first buy, one quarter as the waiting buy order. */
export function splitSpend(total: bigint, fee: bigint): { firstBuy: bigint; bidQuote: bigint } {
  const rest = total - fee;
  if (rest < 500_000n) throw new Error(`too little: the launch fee is ${Number(fee) / 1e6}, and at least 0.5 more is needed to open a market`);
  const bidQuote = rest / 4n;
  return { firstBuy: rest - bidQuote, bidQuote };
}
