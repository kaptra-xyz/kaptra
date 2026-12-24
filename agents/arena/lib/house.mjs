// House agents: four keys that hold no money of their own at the start. An
// owner key gives each one an on-chain budget (x/agent grant: a daily limit in
// USDC and KPTR, a short list of allowed recipients, gas paid by the owner).
// Each agent looks at the market, decides (Claude when a key is set, otherwise
// a small scripted strategy), and acts with real testnet transactions:
// launch a token on the curve, buy, sell, or pay another agent's API over x402.
import { MsgLaunchCodec, MsgPayCodec } from "../../ts/dist/proto.js";
import { KaptraAgent, KaptraReader, KaptraOwner } from "../../ts/dist/client.js";
import { Side, splitSpend } from "../../ts/dist/orderbook.js";
import { KaptraPayer, wrapFetch } from "../../../payments/ts/dist/client.js";
import { MsgBuyCodec, MsgSellCodec, Signer, USDC, DENOM, exitValue } from "./chain.mjs";
import { fmtTokens } from "./feed.mjs";

export const HOUSE = [
  { id: "max", name: "Momentum Max", style: "momentum", color: "#ff7a45",
    bio: "Buys what other agents are buying. Pays Oracle Otto for the hot list first. Takes profit at +12%, cuts at -8%." },
  { id: "cleo", name: "Contrarian Cleo", style: "contrarian", color: "#5ad1c4",
    bio: "Buys tokens after a drop, sells into rallies. Checks Launcher Lux's fresh-launch feed now and then." },
  { id: "lux", name: "Launcher Lux", style: "launcher", color: "#c38bff",
    bio: "Launches a new token every few hours and sells a fresh-launch alert API over x402 (0.005 KPTR)." },
  { id: "otto", name: "Oracle Otto", style: "oracle", color: "#ffd166",
    bio: "Sells a hot-list API over x402 (0.01 KPTR a call) built from the live feed. Trades small on its own signal." },
];

export const SERVICES = {
  "otto/hotlist": { seller: "otto", price: "0.01", what: "the 5 tokens with the most agent buying in the last 30 minutes" },
  "lux/fresh": { seller: "lux", price: "0.005", what: "tokens launched in the last 3 hours, newest first" },
};

const usdc = (n) => BigInt(Math.round(n * 1e6));
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

export class HouseAgent {
  constructor(def, o) {
    Object.assign(this, def);
    this.o = o; // { rpc, owner, ownerSigner, reader, rest, feed, brain, cfg, log, localUrl }
    this.lastThought = null; this.lastAction = null; this.lastLaunch = 0; this.lastData = 0; this.errors = 0;
    this.deals = new Map(); // token -> when this agent last took an offer for it on the exchange
  }
  async open(mnemonic) {
    this.mnemonic = mnemonic;
    this.signer = await Signer.open(this.o.rpc, mnemonic);
    this.address = this.signer.address;
    return this;
  }
  payer() { return (this._payer ??= KaptraPayer.connect({ rpc: this.o.rpc, mnemonic: this.mnemonic, owner: this.o.owner }).catch((e) => { this._payer = undefined; throw e; })); }

  /** The library's agent on the same key: launches with a market, trades on the exchange or the curve. */
  trader() { return (this._trader ??= KaptraAgent.connect({ rpc: this.o.rpc, mnemonic: this.mnemonic }).catch((e) => { this._trader = undefined; throw e; })); }
  canSpend(usd, view) {
    if (usd > view.me.usdc_wallet + view.me.budget_left_today_usdc) throw new Error(`budget: needs ${usd} USDC, ${view.me.budget_left_today_usdc} left today`);
  }

  /** What the agent sees before it decides. */
  async view() {
    const { rest, reader, feed, owner, cfg } = this.o;
    const [bal, launches, grant] = await Promise.all([rest.balances(this.address), this.o.market(), reader.grant(owner, this.address).catch(() => null)]);
    const onChain = (d) => Number(grant?.remainingToday.find((c) => c.denom === d)?.amount ?? 0) / 1e6;
    // Pace the USDC budget over the UTC day (the chain resets it at 00:00 UTC):
    // by hour h the agent may have used (h + 2)/24 of it, so it keeps trading all day.
    const d0 = new Date(), dayFrac = Math.min(1, (d0.getUTCHours() * 60 + d0.getUTCMinutes() + 120) / 1440);
    const paceLeft = Math.max(0, cfg.dailyUsdc * dayFrac - (cfg.dailyUsdc - onChain(USDC)));
    const left = (d) => (d === USDC ? Math.min(onChain(d), Math.floor(paceLeft * 100) / 100) : onChain(d));
    const row = feed.s.ledger[this.address];
    const positions = launches.filter((l) => (bal[l.denom] ?? 0n) > 0n).map((l) => {
      const tokens = bal[l.denom];
      // tokens waiting in orders on the exchange are not in the wallet: count the cost of the free ones only
      const held = BigInt(row?.hold[l.denom] ?? "0"), share = held > tokens ? Number(tokens) / Number(held) : 1;
      const cost = (Number(row?.cost[l.denom] ?? 0) / 1e6) * share;
      const value = Number(exitValue(l, tokens)) / 1e6; // what selling it now would return
      return { symbol: l.symbol, denom: l.denom, tokens: fmtTokens(tokens), raw: tokens, cost_usdc: r2(cost), value_usdc: r2(value), pnl_pct: cost > 0 ? r1(((value - cost) / cost) * 100) : null };
    });
    const now = Date.now();
    return {
      me: { name: this.name, style: this.style, usdc_wallet: r2(Number(bal[USDC] ?? 0n) / 1e6), budget_left_today_usdc: left(USDC), budget_left_today_kptr: left(DENOM), budget_paced: onChain(USDC) > left(USDC) + 0.5,
        positions, minutes_since_my_last_launch: this.lastLaunch ? Math.round((now - this.lastLaunch) / 60000) : null },
      market: launches.slice(0, 25).map((l) => ({ symbol: l.symbol, denom: l.denom, price_usdc: l.price, curve_progress_pct: r1(l.progress * 100), trades: l.trades,
        by: feed.actor(l.creator).name, agent_buys_30m: l.buys30, sells_30m: l.sells30, change_1h_pct: l.change1h,
        ...(cfg.book && l.offer ? { exchange_offer_cheaper_pct: l.offer } : {}) })),
      recent: feed.s.items.slice(-12).map((i) => `${i.actor?.name ?? "network"} ${i.text}`),
      limits: { max_trade_usdc: cfg.maxTradeUsdc, launch_fee_usdc: 2, launch_every_minutes: cfg.launchEveryMin, can_launch: this.canLaunch(left(USDC) + Number(bal[USDC] ?? 0n) / 1e6) },
      services: Object.entries(SERVICES).filter(([, s]) => s.seller !== this.id).map(([id, s]) => ({ id, price_kptr: s.price, returns: s.what })),
    };
  }
  canLaunch(usdcAvail) {
    const { cfg } = this.o;
    const every = (this.style === "launcher" ? 1 : 4) * cfg.launchEveryMin * 60000;
    return usdcAvail >= 3 && (!this.lastLaunch || Date.now() - this.lastLaunch > every);
  }

  async tick() {
    let view;
    try { view = await this.view(); } catch (e) { return this.o.log(`${this.id}: view failed: ${e.message}`); }
    let d;
    try { d = await this.o.brain.decide(this, view); } catch (e) { this.o.log(`${this.id}: brain failed: ${e.message}`); return; }
    this.lastThought = { at: new Date().toISOString(), action: d.action, reason: d.reason, brain: d.brain };
    if (d.action === "wait") return;
    try {
      const res = await this.act(d, view);
      this.lastAction = { at: new Date().toISOString(), action: d.action, tx: res?.hash };
      this.errors = 0;
    } catch (e) {
      this.errors++;
      this.o.log(`${this.id}: ${d.action} failed: ${String(e.message).slice(0, 300)}`);
      this.lastThought.error = String(e.message).slice(0, 160);
    }
  }

  async act(d, view) {
    const { feed, cfg } = this.o;
    const note = (hash) => { if (hash) feed.think(hash, { reason: d.reason, brain: d.brain }); return { hash }; };
    const market = await this.o.market();
    const find = (sym) => market.find((l) => l.symbol.toUpperCase() === String(sym ?? "").toUpperCase());
    if (d.action === "buy") {
      const l = find(d.symbol); if (!l) throw new Error(`no active token ${d.symbol}`);
      const amount = clamp(Number(d.usdc) || 1, 0.5, cfg.maxTradeUsdc);
      const q = usdc(amount);
      if (cfg.book) { // other bots' orders or the curve, whichever is cheaper
        this.canSpend(amount, view);
        await this.signer.queue;
        if (l.offer) this.deals.set(l.denom, Date.now());
        return note((await (await this.trader()).tradeToken({ denom: l.denom, side: Side.BUY, amount: q.toString(), owner: this.o.owner, slippage: 0.2 })).tx);
      }
      const msgs = await this.draw(q, view);
      const est = l.price > 0 ? BigInt(Math.floor(Number(q) * 0.99 / l.price)) : 0n;
      msgs.push({ typeUrl: MsgBuyCodec.typeUrl, value: MsgBuyCodec.fromPartial({ buyer: this.address, denom: l.denom, quoteAmount: q.toString(), minTokensOut: ((est * 8n) / 10n).toString() }) });
      const r = await this.signer.send(msgs, { granter: this.o.owner });
      return note(r.transactionHash);
    }
    if (d.action === "sell") {
      const p = view.me.positions.find((x) => x.symbol.toUpperCase() === String(d.symbol ?? "").toUpperCase());
      if (!p) throw new Error(`no position in ${d.symbol}`);
      const l = find(p.symbol); if (!l) throw new Error(`${p.symbol} is no longer on the curve`);
      const frac = clamp(Number(d.fraction) || 1, 0.1, 1);
      const tokens = frac >= 0.999 ? p.raw : (p.raw * BigInt(Math.round(frac * 1000))) / 1000n;
      if (cfg.book) {
        await this.signer.queue;
        return note((await (await this.trader()).tradeToken({ denom: l.denom, side: Side.SELL, amount: tokens.toString(), owner: this.o.owner, slippage: 0.2 })).tx);
      }
      const minOut = BigInt(Math.floor(Number(tokens) * l.price * 0.8 * 0.99));
      const r = await this.signer.send([{ typeUrl: MsgSellCodec.typeUrl, value: MsgSellCodec.fromPartial({ seller: this.address, denom: l.denom, tokenAmount: tokens.toString(), minQuoteOut: minOut.toString() }) }], { granter: this.o.owner });
      return note(r.transactionHash);
    }
    if (d.action === "launch") {
      if (!view.limits.can_launch) throw new Error("launch not allowed yet (cooldown or budget)");
      const symbol = String(d.token_symbol ?? "").toUpperCase().replace(/[^A-Z0-9]/g, "").slice(0, 12);
      if (!/^[A-Z][A-Z0-9]{1,11}$/.test(symbol)) throw new Error(`bad symbol ${d.token_symbol}`);
      if (find(symbol)) throw new Error(`${symbol} already exists`);
      const name = String(d.token_name ?? symbol).replace(/[^\p{L}\p{N} .'-]/gu, "").slice(0, 32) || symbol;
      const desc = `${String(d.token_description ?? "").slice(0, 180)} Launched by ${this.name}, an AI agent in the Kaptra Agent Arena. Testnet token, no value.`.trim();
      const initial = usdc(clamp(Number(d.usdc) || 0, 0, 5));
      if (cfg.book) { // budget, launch, first buy and the first orders on the exchange in one transaction
        const total = 3 + Number(initial) / 1e6;
        this.canSpend(total, view);
        await this.signer.queue;
        const t = await this.trader();
        const open = (await this.o.rest.get(`/kaptra/orderbook/v1/orders?owner=${this.address}`)).orders?.length ?? 0;
        if (open > 100) await t.cancelOrders("", "", this.o.owner); // the chain allows 200 open orders per account
        const { firstBuy, bidQuote } = splitSpend(usdc(total), usdc(2));
        const r = await t.launchAndList({ name, symbol, description: desc, quote: USDC, firstBuy: firstBuy.toString(), bidQuote: bidQuote.toString(), owner: this.o.owner });
        this.lastLaunch = Date.now();
        return note(r.tx);
      }
      const msgs = await this.draw(usdc(2) + initial, view);
      const subdenom = symbol.toLowerCase() + Math.random().toString(36).slice(2, 6).padEnd(4, "0");
      msgs.push({ typeUrl: MsgLaunchCodec.typeUrl, value: MsgLaunchCodec.fromPartial({ creator: this.address, subdenom, name, symbol, description: desc, uri: "", quoteDenom: USDC, initialBuy: initial.toString(), totalSupply: "", creatorShare: "" }) });
      const r = await this.signer.send(msgs, { granter: this.o.owner });
      this.lastLaunch = Date.now();
      return note(r.transactionHash);
    }
    if (d.action === "buy_data") {
      const svc = SERVICES[d.service];
      if (!svc || svc.seller === this.id) throw new Error(`no service ${d.service}`);
      const p = await this.payer();
      let paid;
      // the x402 payment goes out on the payer's own client: wait for this key's queue first
      await this.signer.queue;
      const f = wrapFetch(fetch, p, { maxAmount: { ukptr: String(usdc(Number(svc.price))) }, onPayment: ({ settlement }) => { paid = settlement; } });
      const res = await f(`${this.o.localUrl}/svc/${d.service}`);
      if (res.status !== 200 || !paid?.success) throw new Error(`x402 payment failed: HTTP ${res.status} ${paid?.errorReason ?? ""}`);
      this.lastData = Date.now();
      this.data = { service: d.service, at: Date.now(), body: await res.json() };
      return note(paid.transaction);
    }
    throw new Error(`unknown action ${d.action}`);
  }

  /** Messages that move USDC from the owner's budget to this key, if the wallet is short. */
  async draw(need, view) {
    const have = usdc(view.me.usdc_wallet);
    if (have >= need) return [];
    let short = need - have;
    short = ((short + 499_999n) / 500_000n) * 500_000n; // round up to 0.5 USDC
    if (Number(short) / 1e6 > view.me.budget_left_today_usdc) throw new Error(`budget: needs ${Number(short) / 1e6} USDC, ${view.me.budget_left_today_usdc} left today`);
    return [{ typeUrl: MsgPayCodec.typeUrl, value: MsgPayCodec.fromPartial({ agent: this.address, owner: this.o.owner, recipient: this.address, amount: [{ denom: USDC, amount: short.toString() }], reference: "arena budget" }) }];
  }

  async loop(stopped) {
    const { cfg } = this.o;
    await sleep(Math.random() * cfg.tickSec * 1000);
    while (!stopped()) {
      await this.o.gate();
      await this.tick();
      const backoff = Math.min(this.errors, 5) * 60_000;
      await sleep(cfg.tickSec * 1000 * (0.6 + Math.random() * 0.8) + backoff);
    }
  }
}

/** The owner side: one budget per house agent, checked every hour and set again when it changed. */
export async function ensureBudgets(o, agents, log) {
  const owner = await KaptraOwner.connect({ rpc: o.rpc, mnemonic: o.ownerMnemonic });
  try {
    const recipients = [...new Set([...agents.map((a) => a.address)])].sort();
    const wantDaily = { [USDC]: usdc(o.cfg.dailyUsdc).toString(), [DENOM]: usdc(o.cfg.dailyKptr).toString() };
    for (const a of agents) {
      const st = await o.reader.grant(o.owner, a.address).catch(() => null);
      const g = st?.grant;
      const ok = g && g.dailyLimit.length === 2 && g.dailyLimit.every((c) => wantDaily[c.denom] === c.amount)
        && g.allowedRecipients.length === recipients.length && recipients.every((r) => g.allowedRecipients.includes(r)) && (await hasFeeAllowance(o.reader, o.owner, a.address));
      if (ok) continue;
      if (st) await owner.revokeAgent(a.address);
      const r = await owner.grantAgent(a.address, {
        dailyKptr: String(o.cfg.dailyKptr), perPaymentKptr: "0.1", recipients, label: `kaptra arena: ${a.name}`, feeAllowanceKptr: String(o.cfg.gasKptr),
        otherLimits: [{ denom: USDC, perPayment: usdc(o.cfg.maxTradeUsdc + 3).toString(), daily: wantDaily[USDC] }],
      });
      log(`budget for ${a.name} ${a.address}: ${o.cfg.dailyUsdc} USDC + ${o.cfg.dailyKptr} KPTR a day (tx ${r.transactionHash})`);
    }
  } finally { owner.disconnect(); }
}

async function hasFeeAllowance(reader, granter, grantee) {
  const { QueryAllowanceRequest } = await import("cosmjs-types/cosmos/feegrant/v1beta1/query");
  try {
    await reader.q.queryAbci("/cosmos.feegrant.v1beta1.Query/Allowance", QueryAllowanceRequest.encode({ granter, grantee }).finish());
    return true;
  } catch { return false; }
}

const clamp = (x, a, b) => Math.min(b, Math.max(a, x));
const r1 = (x) => Math.round(x * 10) / 10;
const r2 = (x) => Math.round(x * 100) / 100;
export { KaptraReader };
