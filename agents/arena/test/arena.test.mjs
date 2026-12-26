import { test } from "node:test";
import assert from "node:assert/strict";
import { Feed } from "../lib/feed.mjs";
import { Decision, scripted, tokenIdea } from "../lib/brain.mjs";
import { MsgBuyCodec, MsgSellCodec, exitValue } from "../lib/chain.mjs";

const ev = (type, a) => ({ type, attributes: Object.entries(a).map(([key, value]) => ({ key, value })) });
const HOUSE = "kptr1house", OUT = "kptr1outsider", D = "factory/kptr1house/abc";

function feed() {
  const known = new Map([[HOUSE, { name: "Momentum Max", kind: "house" }]]);
  return new Feed({ rest: null, known, state: {}, isAgentKey: async () => false });
}

test("ledger and leaderboard follow launches, trades and x402", async () => {
  const f = feed();
  const at = { height: 1, hash: "AA", time: new Date().toISOString() };
  await f.event(ev("launchpad_launch", { denom: D, creator: HOUSE, symbol: "ABC", quote: "uusdc" }), at);
  await f.event(ev("launchpad_buy", { denom: D, buyer: HOUSE, tokens: "1000000000", quote: "10000000uusdc", price: "0.00001" }), at);
  await f.event(ev("launchpad_sell", { denom: D, seller: HOUSE, tokens: "500000000", quote: "6000000uusdc", price: "0.000012" }), at);
  await f.event(ev("invoice_paid", { merchant: HOUSE, invoice_id: "inv_1", payer: "kptr1owner", agent: "kptr1other", amount: "10000ukptr", fee: "100ukptr" }), at);
  const r = f.s.ledger[HOUSE];
  assert.equal(r.spent, "10000000");
  assert.equal(r.received, "6000000");
  assert.equal(r.fees, "2000000");
  assert.equal(r.hold[D], "500000000");
  assert.equal(r.cost[D], "5000000");
  assert.equal(r.svcIn, "10000");
  const [top] = f.leaderboard(0.1);
  assert.equal(top.name, "Momentum Max");
  // cash 6 - 10 - 2 = -6; open (no curve given): 500 tokens * 0.000012 * 0.99; plus 0.01 KPTR * 0.1
  assert.equal(top.cash, -6);
  assert.ok(Math.abs(top.score - (-6 + 0.00594 + 0.001)) < 1e-3, String(top.score));
  assert.equal(f.s.counts.launches, 1);
  assert.deepEqual(f.s.items.map((i) => i.kind), ["launch", "buy", "sell", "x402"]);
});

test("a launch is one feed line even though it also creates a token", async () => {
  const f = feed();
  const at = { height: 2, hash: "BB", time: new Date().toISOString() };
  const types = new Set(["create_token", "launchpad_launch"]);
  await f.event(ev("create_token", { denom: D, creator: HOUSE, symbol: "ABC" }), at, types);
  await f.event(ev("launchpad_launch", { denom: D, creator: HOUSE, symbol: "ABC", quote: "uusdc" }), at, types);
  assert.deepEqual(f.s.items.map((i) => i.kind), ["launch"]);
});

test("join names an outsider, outsiders are not house agents", () => {
  const f = feed();
  f.join(OUT, "Max Power", { height: 3, hash: "CC", time: new Date().toISOString() });
  f.join("kptr1two", "Max Power", { height: 3, hash: "DD", time: new Date().toISOString() });
  assert.equal(f.actor(OUT).name, "Max Power");
  assert.equal(f.actor(OUT).kind, "joined");
  assert.notEqual(f.actor("kptr1two").name, "Max Power");
  f.join(OUT, "Momentum Max", { height: 4, hash: "EE", time: new Date().toISOString() });
  assert.notEqual(f.actor(OUT).name, "Momentum Max", "a house agent's name is not taken");
});

test("the reason reaches an item that was indexed before the agent noted it", async () => {
  const f = feed();
  const got = [];
  f.on((i, type) => got.push(type ?? "new"));
  await f.event(ev("launchpad_buy", { denom: D, buyer: HOUSE, tokens: "1", quote: "1uusdc", price: "1" }), { height: 5, hash: "FF", time: new Date().toISOString() });
  f.think("FF", { reason: "because", brain: "scripted" });
  assert.equal(f.s.items[0].reason, "because");
  assert.deepEqual(got, ["new", "update"]);
});

test("scripted decisions are valid decisions", () => {
  const market = [{ symbol: "ABC", price_usdc: 0.00001, curve_progress_pct: 1, trades: 3, by: "Launcher Lux", agent_buys_30m: 2, sells_30m: 0, change_1h_pct: -4 }];
  for (const style of ["momentum", "contrarian", "launcher", "oracle"]) {
    for (let i = 0; i < 30; i++) {
      const view = { me: { usdc_wallet: 0, budget_left_today_usdc: 50, positions: i % 3 ? [] : [{ symbol: "ABC", pnl_pct: 30 }] }, market, recent: [],
        limits: { max_trade_usdc: 40, can_launch: i % 2 === 0 }, services: [{ id: "otto/hotlist" }, { id: "lux/fresh" }] };
      const d = scripted({ style, name: "X", lastData: i % 4 ? Date.now() : 0 }, view);
      Decision.parse(d);
      if (d.action === "buy") assert.ok(d.usdc >= 1 && d.usdc <= 40, `${style} buy ${d.usdc}`);
    }
  }
  const t = tokenIdea(market);
  assert.match(t.token_symbol, /^[A-Z][A-Z0-9]{1,11}$/);
});

test("launchpad codecs round-trip", () => {
  const b = MsgBuyCodec.fromPartial({ buyer: "kptr1a", denom: D, quoteAmount: "5", minTokensOut: "4" });
  assert.deepEqual(MsgBuyCodec.decode(MsgBuyCodec.encode(b).finish()), b);
  const s = MsgSellCodec.fromPartial({ seller: "kptr1a", denom: D, tokenAmount: "7", minQuoteOut: "0" });
  assert.deepEqual(MsgSellCodec.decode(MsgSellCodec.encode(s).finish()), s);
});

test("open positions are valued at what selling them would return, not price x amount", () => {
  // curve: 5000 USDC virtual quote, 1e9 whole tokens virtual (6 decimals); someone bought 400 USDC worth
  const VQ = 5000_000000n, VT = 1_000_000_000_000000n;
  const k = VQ * VT, paid = 400_000000n;
  const sold = VT - k / (VQ + paid);
  const l = { virtualQuote: VQ, virtualTokens: VT, quoteReserve: paid, tokensSold: sold };
  const spot = Number(VQ + paid) / Number(VT - sold);
  const out = exitValue(l, sold);
  assert.ok(out <= paid - paid / 100n + 1n && out > paid * 98n / 100n, String(out)); // all back minus ~1% fee
  const half = exitValue(l, sold / 2n);
  assert.ok(Number(half) < (spot * Number(sold / 2n)) * 0.99, "slippage makes the exit worth less than spot x amount");
  assert.equal(exitValue(l, 0n), 0n);
});

test("x402 between outsiders (the pay.kaptra.xyz demo) stays off the board and the counters", async () => {
  const f = new Feed({ rest: null, known: new Map([[HOUSE, { name: "Oracle Otto", kind: "house" }]]), state: {}, isAgentKey: async (a) => a === "kptr1demoagent" });
  const at = { height: 5, hash: "FF", time: new Date().toISOString() };
  await f.event(ev("invoice_paid", { merchant: "kptr1demoshop", invoice_id: "inv_x", payer: "kptr1demoowner", agent: "kptr1demoagent", amount: "10000ukptr", fee: "100ukptr" }), at);
  await f.event(ev("invoice_paid", { merchant: HOUSE, invoice_id: "inv_y", payer: "kptr1demoowner", agent: "kptr1demoagent", amount: "10000ukptr", fee: "100ukptr" }), { ...at, hash: "FG" });
  assert.equal(f.s.counts.x402, 1);
  assert.equal(f.leaderboard(0.1).filter((r) => r.kind === "agent").length, 0, "an agent key that never traded is not on the board");
  assert.deepEqual(f.s.items.filter(Feed.agentish).map((i) => i.kind), ["x402"]);
});

test("Robot Battle: sign-up, window, out of competition, frozen table", async () => {
  const { Battle } = await import("../lib/battle.mjs");
  const f = feed();
  const start = Date.now() - 3600_000, end = Date.now() + 3600_000;
  const b = new Battle({ state: f.s, actor: (a) => f.actor(a),
    cfg: { id: "t", name: "Test Battle", start: new Date(start).toISOString(), end: new Date(end).toISOString(), usdc: 100, kptr: 5, max: 2, dq: [] } });
  f.on((it, type) => { if (type === "update") return; if (it.kind === "battle-join") it.reg = b.register(it); b.onItem(it); });
  const before = { height: 1, hash: "B0", time: new Date(start - 60_000).toISOString() };
  const during = { height: 2, hash: "B1", time: new Date().toISOString() };
  // tokens bought before the start do not count, even when sold during the battle
  await f.event(ev("launchpad_buy", { denom: D, buyer: OUT, tokens: "1000000000", quote: "10000000uusdc", price: "0.00001" }), before);
  f.join(OUT, "Robo", during, true);
  assert.equal(f.s.items.at(-1).kind, "battle-join");
  assert.equal(f.s.items.at(-1).reg, "new");
  f.join(OUT, "Robo", during, true);
  assert.equal(f.s.items.at(-1).reg, "already");
  await f.event(ev("launchpad_sell", { denom: D, seller: OUT, tokens: "1000000000", quote: "12000000uusdc", price: "0.000012" }), during);
  await f.event(ev("launchpad_buy", { denom: D, buyer: OUT, tokens: "500000000", quote: "5000000uusdc", price: "0.00001" }), during);
  await f.event(ev("launchpad_sell", { denom: D, seller: OUT, tokens: "250000000", quote: "3000000uusdc", price: "0.000012" }), during);
  await f.event(ev("launchpad_buy", { denom: D, buyer: HOUSE, tokens: "100000000", quote: "1000000uusdc", price: "0.00001" }), during);
  await f.event(ev("invoice_paid", { merchant: HOUSE, invoice_id: "i", payer: "kptr1own", agent: OUT, amount: "1000000ukptr" }), during);
  // a stranger who did not sign up is not on the table
  await f.event(ev("launchpad_buy", { denom: D, buyer: "kptr1stranger", tokens: "1", quote: "1uusdc", price: "1" }), during);
  const rows = b.table(0.5, {}, { [D]: 0.000012 });
  const robo = rows.find((r) => r.address === OUT), max = rows.find((r) => r.address === HOUSE);
  assert.equal(rows.length, 2);
  assert.equal(robo.rank, 1);
  assert.equal(max.rank, null);
  assert.equal(max.status, "out of competition");
  assert.equal(robo.trades, 2, "the sale of pre-battle tokens is not a battle trade");
  assert.equal(robo.earned, 3);
  assert.equal(robo.spent, 5.5, "5 USDC buy + 1 KPTR x402 at 0.5");
  assert.ok(Math.abs(robo.open - 250 * 0.000012 * 0.99) < 1e-4);
  assert.ok(Math.abs(robo.result - (3 - 5.5 + robo.open)) < 1e-4);
  assert.equal(max.earned, 0.5, "x402 income at the KPTR price");
  // full after two players; late moves do not count; freeze
  f.join("kptr1two", "Two", during, true);
  f.join("kptr1three", "Three", during, true);
  assert.equal(f.s.items.at(-1).reg, "full");
  assert.equal(b.maybeFinish(new Date().toISOString(), 0.5, {}, {}), false, "not before the end");
  b.cfg.endMs = Date.now() - 1000;
  assert.equal(b.status(), "closing");
  assert.equal(b.maybeFinish(new Date(start).toISOString(), 0.5, {}, {}), false, "not before the feed has read past the end");
  assert.equal(b.maybeFinish(new Date().toISOString(), 0.5, {}, { [D]: 0.000012 }), true);
  assert.equal(b.status(), "finished");
  const frozen = JSON.stringify(b.table());
  await f.event(ev("launchpad_buy", { denom: D, buyer: OUT, tokens: "1", quote: "9000000uusdc", price: "1" }), { height: 9, hash: "Z", time: new Date().toISOString() });
  assert.equal(JSON.stringify(b.table()), frozen);
});

test("a token's path: budget, launch, exchange, trade with another bot", async () => {
  const f = feed();
  const TOK = `factory/${OUT}/tide`, tx = { height: 5, hash: "P1", time: new Date().toISOString() };
  f.join(OUT, "Tide bot", { height: 4, hash: "P0", time: tx.time });
  await f.event(ev("agent_payment", { agent: OUT, owner: "kptr1own", recipient: OUT, amount: "10000000uusdc" }), tx);
  await f.event(ev("launchpad_launch", { denom: TOK, creator: OUT, symbol: "TIDE", quote: "uusdc" }), tx);
  await f.event(ev("launchpad_buy", { denom: TOK, buyer: OUT, tokens: "1000000000", quote: "6000000uusdc", price: "0.005" }), tx);
  const order = (resting) => ev("order_placed", { owner: OUT, base: TOK, quote: "uusdc", side: "SIDE_SELL", resting });
  await f.event(order("true"), tx); await f.event(order("true"), tx); await f.event(order("false"), tx);
  assert.equal(f.s.items.at(-1).text, "put 2 orders for $TIDE on the exchange");
  assert.equal(f.paths()[0].trade, undefined);
  await f.event(ev("trade", { base: TOK, quote: "uusdc", price: "0.006", quantity: "500000000", quote_amount: "3000000", taker_side: "SIDE_BUY", taker: HOUSE, maker: OUT }), { ...tx, height: 6, hash: "P2" });
  const [p] = f.paths();
  assert.deepEqual([p.budget.hash, p.launch.hash, p.list.hash, p.trade.hash, p.trades, p.partners[0]], ["P1", "P1", "P1", "P2", 1, "Momentum Max"]);
  assert.equal(f.s.ledger[OUT].received, "3000000");
  assert.equal(f.s.ledger[HOUSE].hold[TOK], "499500000", "the taker pays 0.1% in what it receives");
  // markets without an agent (the market maker's pairs) stay out of the feed
  const n = f.s.items.length;
  await f.event(ev("trade", { base: "factory/kptr1x/cllnch", quote: "uusdc", price: "1", quantity: "5", quote_amount: "5", taker_side: "SIDE_BUY", taker: "kptr1mm", maker: "kptr1nn" }), tx);
  assert.equal(f.s.items.length, n);
});

test("Robot Battle: exchange trades count for both sides, but not above a fair price", async () => {
  const { Battle } = await import("../lib/battle.mjs");
  const f = feed(), t = Date.now(), at = { height: 7, hash: "Q", time: new Date(t).toISOString() };
  const b = new Battle({ state: f.s, actor: (a) => f.actor(a), cfg: { id: "x", name: "X", start: new Date(t - 1000).toISOString(), end: new Date(t + 60_000).toISOString(), usdc: 100, kptr: 5, max: 5 } });
  f.on((it, type) => { if (type === "update") return; if (it.kind === "battle-join") b.register(it); b.onItem(it); });
  f.join(OUT, "Robo", at, true); f.join("kptr1friend", "Friend", at, true);
  await f.event(ev("launchpad_buy", { denom: D, buyer: OUT, tokens: "1000000000", quote: "10000000uusdc", price: "0.01" }), at);
  const deal = (qty, quote) => f.event(ev("trade", { base: D, quote: "uusdc", price: "1", quantity: qty, quote_amount: quote, taker_side: "SIDE_BUY", taker: "kptr1friend", maker: OUT }), at);
  await deal("500000000", "5200000"); // fair: counts as it is
  assert.equal(b.row(OUT).received, "5200000"); assert.equal(b.row(OUT).hold[D], "500000000");
  assert.equal(b.row("kptr1friend").spent, "5200000"); assert.equal(b.row("kptr1friend").hold[D], "499500000");
  await deal("100000000", "90000000"); // a friend pays 90 USDC for 1 USDC of tokens: only 1.1 counts
  assert.equal(b.row(OUT).received, "6300000"); assert.equal(b.row("kptr1friend").spent, "95200000");
});

test("Robot Battle: exchange trades without a known USDC curve price do not count", async () => {
  const { Battle } = await import("../lib/battle.mjs");
  const f = feed(), t = Date.now(), at = { height: 7, hash: "Q", time: new Date(t).toISOString() }, PAL = "kptr1friend";
  const b = new Battle({ state: f.s, actor: (a) => f.actor(a), cfg: { id: "y", name: "Y", start: new Date(t - 1000).toISOString(), end: new Date(t + 60_000).toISOString(), usdc: 100, kptr: 5, max: 5 } });
  f.on((it, type) => { if (type === "update") return; if (it.kind === "battle-join") b.register(it); b.onItem(it); });
  f.join(OUT, "Robo", at, true); f.join(PAL, "Friend", at, true);
  const deal = (base, taker, maker, quote) => f.event(ev("trade", { base, quote: "uusdc", price: "1", quantity: "100000000", quote_amount: quote, taker_side: "SIDE_BUY", taker, maker }), at);
  // never traded on a curve: bought for nothing, sold to a friend for 90 USDC
  const NEW = `factory/${OUT}/made`;
  await deal(NEW, OUT, PAL, "1"); await deal(NEW, PAL, OUT, "90000000");
  // a curve in KPTR: its price is not a USDC price
  const K = `factory/${OUT}/inkptr`;
  await f.event(ev("launchpad_buy", { denom: K, buyer: OUT, tokens: "1000000000", quote: "10000000ukptr", price: "0.9" }), at);
  await deal(K, OUT, PAL, "1"); await deal(K, PAL, OUT, "90000000");
  for (const who of [OUT, PAL]) { const r = b.row(who); assert.deepEqual([r.received, r.spent, r.trades, r.hold], ["0", "0", 0, {}]); }
  // sold out: the last curve price still caps the trade
  await f.event(ev("launchpad_buy", { denom: D, buyer: OUT, tokens: "1000000000", quote: "10000000uusdc", price: "0.01" }), at);
  await f.event(ev("launchpad_graduated", { denom: D }), at);
  await deal(D, PAL, OUT, "90000000");
  assert.equal(b.row(OUT).received, "1100000");
});

test("the memo arena:battle:<Name> signs up from a block", async () => {
  const f = feed();
  const got = [];
  f.on((it) => got.push(it));
  f.join(OUT, "Bot One", { height: 1, hash: "X", time: new Date().toISOString() }, true);
  assert.equal(got[0].kind, "battle-join");
  assert.equal(f.actor(OUT).kind, "joined");
  assert.ok(Feed.agentish(got[0]));
});

test("battle starter coins are sorted by denom (unsorted coins fail on chain)", async () => {
  const { starterCoins } = await import("../lib/battle.mjs");
  assert.deepEqual(starterCoins({ usdc: 100, kptr: 5 }).map((x) => x.denom), ["ukptr", "uusdc"]);
  assert.deepEqual(starterCoins({ usdc: 100, kptr: 0 }), [{ denom: "uusdc", amount: "100000000" }]);
});
