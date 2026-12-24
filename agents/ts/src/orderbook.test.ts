import { test } from "node:test";
import assert from "node:assert/strict";
import { Book, Curve, MsgCancelOrdersCodec, MsgPlaceOrderCodec, Side, TimeInForce, curveBuy, curvePrice, curveSell, listingPlan, parsePrice, priceToString, quoteFor, quoteForUp, routeBuy, routeSell, splitSpend } from "./orderbook.js";
import { MsgBuyCodec } from "./proto.js";

const fresh: Curve = { virtualQuote: 5_000_000_000n, virtualTokens: 1_073_000_000_000_000n, curveSupply: 793_100_000_000_000n, quoteReserve: 0n, tokensSold: 0n };
const FEE = parsePrice("0.01"), TAKER = parsePrice("0.001");
const none: Book = { bids: [], asks: [], trades: 0, lastPrice: 0n };
const costs = { tradeFee: FEE, takerFee: TAKER, minNotional: 10_000n };

test("messages survive the wire", () => {
  const m = { owner: "kptr1a", baseDenom: "factory/kptr1a/x", quoteDenom: "uusdc", side: Side.SELL, price: parsePrice("0.00000482"), quantity: "123456", timeInForce: TimeInForce.POST_ONLY };
  assert.deepEqual(MsgPlaceOrderCodec.decode(MsgPlaceOrderCodec.encode(m).finish()), m);
  const c = { owner: "kptr1a", orderIds: ["7", "300"], all: true, baseDenom: "b", quoteDenom: "q" };
  assert.deepEqual(MsgCancelOrdersCodec.decode(MsgCancelOrdersCodec.encode(c).finish()), c);
  const b = { buyer: "kptr1a", denom: "d", quoteAmount: "5", minTokensOut: "0" };
  assert.deepEqual(MsgBuyCodec.decode(MsgBuyCodec.encode(b).finish()), b);
  assert.equal(priceToString(parsePrice("0.00000482")), "0.00000482");
});

test("the curve never pays back more than it took", () => {
  const { tokens, after } = curveBuy(fresh, 5_000_000n, FEE);
  assert.ok(tokens > 0n && curvePrice(after) > curvePrice(fresh));
  assert.ok(curveSell(after, tokens, FEE) < 5_000_000n);
});

test("the first orders stand around the price and fit what the agent has", () => {
  const { tokens, after } = curveBuy(fresh, 6_000_000n, FEE), price = curvePrice(after);
  const plan = listingPlan({ price, tokens, bidQuote: 2_000_000n, minNotional: 10_000n });
  const asks = plan.filter((o) => o.side === Side.SELL), bids = plan.filter((o) => o.side === Side.BUY);
  assert.equal(asks.length, 3); assert.equal(bids.length, 1);
  assert.ok(asks.every((o) => o.price > price) && bids[0].price < price);
  assert.ok(asks.reduce((s, o) => s + o.quantity, 0n) <= tokens);
  assert.ok(quoteForUp(bids[0].quantity, bids[0].price) <= 2_000_000n);
  // small pieces are merged, not refused by the chain
  const small = listingPlan({ price, tokens: tokens / 300n, bidQuote: 0n, minNotional: 10_000n });
  assert.equal(small.length, 1); assert.ok(quoteFor(small[0].quantity, small[0].price) >= 10_000n);
});

test("a buyer takes the cheaper offer first and the curve for the rest", () => {
  const { tokens, after } = curveBuy(fresh, 6_000_000n, FEE);
  const asks = listingPlan({ price: curvePrice(after), tokens, bidQuote: 0n, minNotional: 10_000n }).map(({ price, quantity }) => ({ price, quantity }));
  const r = routeBuy({ quote: 5_000_000n, book: { ...none, asks }, curve: after, ...costs });
  assert.equal(r.book?.price, asks[0].price, "only the first offer beats the curve");
  assert.ok(r.curve > 0n && r.book!.quote + r.curve <= 5_000_000n);
  assert.ok(r.expected > r.curveOnly);
  // no offers, or only dear ones: the curve alone
  assert.deepEqual(routeBuy({ quote: 5_000_000n, book: none, curve: after, ...costs }).book, undefined);
  assert.equal(routeBuy({ quote: 5_000_000n, book: { ...none, asks: asks.slice(1) }, curve: after, ...costs }).curve, 5_000_000n);
  // a token that has left its curve trades in the book only
  const g = routeBuy({ quote: 5_000_000n, book: { ...none, asks }, ...costs });
  assert.equal(g.curve, 0n); assert.ok(g.book!.quote <= 5_000_000n);
});

test("a seller takes the better bid first and the curve for the rest", () => {
  const { tokens, after } = curveBuy(fresh, 6_000_000n, FEE);
  const [bid] = listingPlan({ price: curvePrice(after), tokens, bidQuote: 1_000_000n, minNotional: 10_000n }, { sellShare: 0 });
  const r = routeSell({ tokens, book: { ...none, bids: [bid] }, curve: after, ...costs });
  assert.equal(r.book?.quantity, bid.quantity); assert.equal(r.curve, tokens - bid.quantity);
  assert.ok(r.expected > r.curveOnly);
  const low = { ...bid, price: bid.price / 2n };
  assert.equal(routeSell({ tokens, book: { ...none, bids: [low] }, curve: after, ...costs }).book, undefined);
});

test("one amount covers the fee, the first buy and the waiting order", () => {
  assert.deepEqual(splitSpend(10_000_000n, 2_000_000n), { firstBuy: 6_000_000n, bidQuote: 2_000_000n });
  assert.throws(() => splitSpend(2_100_000n, 2_000_000n), /too little/);
});
