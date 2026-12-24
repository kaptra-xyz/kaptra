// The live feed: reads every new block of the chain, keeps the events that tell
// the agent story (launches, curve trades, x402 payments, budget draws, new
// tokens), names the actors, and keeps a per-actor ledger for the leaderboard.
// Everything comes from public chain data; nothing here can move money.
import { decodeTxRaw } from "@cosmjs/proto-signing";
import { txHash, exitValue } from "./chain.mjs";

// arena:join:<Name> enters the arena; arena:battle:<Name> also signs up for the Robot Battle
const JOIN_RE = /^arena:(join|battle):([A-Za-z0-9][A-Za-z0-9 _.-]{1,23})$/;
const toInt = (s) => { const m = /^(\d+)/.exec(String(s ?? "")); return m ? BigInt(m[1]) : 0n; };
const denomOfCoin = (s) => String(s ?? "").replace(/^\d+/, "");
/** Kinds of players: house agents, bots that entered, keys with an x/agent budget. */
const AGENTS = new Set(["house", "joined", "agent"]);
const creatorOf = (denom) => denom.split("/")[1] ?? "";
const attrs = (ev) => Object.fromEntries((ev.attributes ?? []).map((a) => [a.key, a.value]));

export class Feed {
  /**
   * @param {object} o
   * @param {import("./chain.mjs").Rest} o.rest
   * @param {(addr:string)=>Promise<boolean>} o.isAgentKey  true for keys with an x/agent grant
   * @param {Map<string,{name:string,kind:string}>} o.known  house agents and other named addresses
   * @param {object} o.state  persisted part (lastHeight, items, ledger, joined, symbols)
   */
  constructor(o) {
    this.rest = o.rest; this.isAgentKey = o.isAgentKey; this.known = o.known; this.s = o.state;
    this.s.items ??= []; this.s.ledger ??= {}; this.s.joined ??= {}; this.s.symbols ??= {}; this.s.agentKeys ??= {};
    this.s.prices ??= {}; this.s.quotes ??= {}; this.s.counts ??= { launches: 0, buys: 0, sells: 0, x402: 0, budget: 0, tokens: 0 };
    this.s.counts.book ??= 0; this.s.paths ??= {}; // token -> its way from the owner's budget to trades with other bots
    this.listeners = new Set();
    this.thoughts = new Map(); // tx hash -> { reason, brain }
    this.maxItems = o.maxItems ?? 1500;
  }

  on(fn) { this.listeners.add(fn); return () => this.listeners.delete(fn); }
  /** A house agent says why it sent a transaction; shown next to the event. */
  think(hash, note) {
    this.thoughts.set(hash, note);
    if (this.thoughts.size > 500) this.thoughts.delete(this.thoughts.keys().next().value);
    // the block may already be indexed (the agent waits for inclusion): add the note to those items too
    for (let i = this.s.items.length - 1, n = 0; i >= 0 && n < 80; i--, n++) {
      const it = this.s.items[i];
      if (it.hash === hash && it.actor && this.known.get(it.actor.address)?.kind === "house" && !it.reason) {
        Object.assign(it, { reason: note.reason, brain: note.brain });
        for (const fn of this.listeners) { try { fn(it, "update"); } catch { /* closed */ } }
      }
    }
  }

  actor(addr) {
    if (!addr) return null;
    const k = this.known.get(addr);
    if (k) return { address: addr, name: k.name, kind: k.kind };
    const j = this.s.joined[addr];
    if (j) return { address: addr, name: j.name, kind: "joined" };
    const isAgent = this.s.agentKeys[addr];
    return { address: addr, name: shortAddr(addr), kind: isAgent ? "agent" : "other" };
  }
  async classify(addr) {
    if (!addr || this.known.has(addr) || this.s.joined[addr] || addr in this.s.agentKeys) return;
    try { this.s.agentKeys[addr] = await this.isAgentKey(addr); } catch { /* try later */ }
  }

  /** The ledger row of an address (created on first use). */
  row(addr) {
    return (this.s.ledger[addr] ??= { spent: "0", received: "0", fees: "0", launches: 0, trades: 0, svcIn: "0", svcOut: "0", hold: {}, cost: {}, first: Date.now() });
  }

  /** One buy or sale in USDC, on the curve or on the exchange. */
  ledgerTrade(addr, buy, denom, tokens, quote) {
    const row = this.row(addr); row.trades++;
    const held = BigInt(row.hold[denom] ?? "0"), cost = BigInt(row.cost[denom] ?? "0");
    if (buy) {
      row.spent = (BigInt(row.spent) + quote).toString();
      row.hold[denom] = (held + tokens).toString();
      row.cost[denom] = (cost + quote).toString();
    } else {
      row.received = (BigInt(row.received) + quote).toString();
      const sold = tokens > held ? held : tokens;
      row.hold[denom] = (held - sold).toString();
      row.cost[denom] = (held > 0n ? cost - (cost * sold) / held : 0n).toString();
      if (row.hold[denom] === "0") { delete row.hold[denom]; delete row.cost[denom]; }
    }
  }

  // ---- the path of a token: budget -> launch -> listed -> traded with another bot
  startPath(a, at) {
    if (!AGENTS.has(this.actor(a.creator).kind)) return;
    const step = { hash: at.hash, time: at.time, height: at.height };
    this.s.paths[a.denom] = { denom: a.denom, symbol: a.symbol, creator: a.creator, launch: step, trades: 0, partners: [],
      ...(this.lastDraw?.hash === at.hash ? { budget: { ...step, amount: this.lastDraw.amount } } : {}) };
    const all = Object.keys(this.s.paths);
    if (all.length > 100) delete this.s.paths[all[0]]; // the oldest
  }
  stepPath(denom, step, at, byCreator, partner) {
    const p = this.s.paths[denom];
    if (!p || !byCreator) return;
    p[step] ??= { hash: at.hash, time: at.time, height: at.height, ...(partner ? { with: partner.address } : {}) };
    if (step !== "trade") return;
    p.trades++;
    if (!p.partners.includes(partner.address) && p.partners.length < 50) p.partners.push(partner.address);
  }
  /** Tokens that are on the exchange, newest first, names filled in. */
  paths(limit = 6) {
    return Object.values(this.s.paths).filter((p) => p.list).reverse().slice(0, limit)
      .map((p) => ({ ...p, creator: this.actor(p.creator), partners: p.partners.map((x) => this.actor(x).name), trade: p.trade && { ...p.trade, with: this.actor(p.trade.with) } }));
  }

  async poll(limitBlocks = 40) {
    const st = await this.rest.rpcGet("/status");
    const latest = Number(st.sync_info.latest_block_height);
    const earliest = Number(st.sync_info.earliest_block_height || 1);
    if (!this.s.lastHeight) this.s.lastHeight = Math.max(earliest, latest - (this.backfill ?? 2000)) - 1;
    let h = this.s.lastHeight;
    const to = Math.min(latest, h + limitBlocks);
    for (h = h + 1; h <= to; h++) { await this.block(h); this.s.lastHeight = h; }
    // the chain time the feed has fully read up to (used to close a battle only after its last block)
    if (this.s.lastHeight >= latest) this.s.readTime = st.sync_info.latest_block_time;
    return latest - this.s.lastHeight;
  }

  async block(height) {
    const res = await this.rest.rpcGet(`/block_results?height=${height}`);
    const txr = res.txs_results ?? [];
    if (!txr.length) return;
    const blk = await this.rest.rpcGet(`/block?height=${height}`);
    const raws = blk.block?.data?.txs ?? [];
    const time = blk.block?.header?.time;
    for (let i = 0; i < txr.length; i++) {
      const r = txr[i];
      if (r.code !== 0) continue;
      const hash = raws[i] ? txHash(raws[i]) : "";
      let memo = "";
      try { memo = raws[i] ? decodeTxRaw(Buffer.from(raws[i], "base64")).body.memo : ""; } catch { /* not a standard tx */ }
      const signer = (r.events ?? []).filter((e) => e.type === "tx").map((e) => attrs(e).acc_seq).find(Boolean)?.split("/")[0];
      const join = JOIN_RE.exec(memo.trim());
      if (join && signer) this.join(signer, join[2].trim(), { height, hash, time }, join[1] === "battle");
      const types = new Set((r.events ?? []).map((e) => e.type));
      for (const ev of r.events ?? []) await this.event(ev, { height, hash, time, signer }, types);
    }
  }

  join(addr, name, at, battle = false) {
    if (this.known.has(addr)) return;
    const taken = new Set([...this.known.values()].map((k) => k.name.toLowerCase()).concat(Object.entries(this.s.joined).filter(([a]) => a !== addr).map(([, j]) => j.name.toLowerCase())));
    if (taken.has(name.toLowerCase())) name = `${name} ${addr.slice(-4)}`;
    const was = this.s.joined[addr];
    this.s.joined[addr] = { name, since: was?.since ?? at.time };
    if (battle) return this.push({ kind: "battle-join", actor: this.actor(addr), text: was && was.name !== name ? `signed up for the Robot Battle, now as ${name}` : was ? "signed up for the Robot Battle" : `signed up for the Robot Battle as ${name}`, ...at });
    this.push({ kind: "join", actor: this.actor(addr), text: was ? `renamed itself to ${name}` : `entered the arena as ${name}`, ...at });
  }

  async event(ev, at, types = new Set()) {
    const a = attrs(ev);
    switch (ev.type) {
      case "launchpad_launch": {
        this.s.symbols[a.denom] = a.symbol;
        await this.classify(a.creator);
        const row = this.row(a.creator); row.launches++;
        this.startPath(a, at);
        const fee = 2_000_000n; // the launch fee in uusdc (launchpad params); kept simple: USDC launches only
        if (a.quote === "uusdc") row.fees = (BigInt(row.fees) + fee).toString();
        this.s.counts.launches++;
        return this.push({ kind: "launch", actor: this.actor(a.creator), denom: a.denom, symbol: a.symbol, quoteDenom: a.quote, text: `launched $${a.symbol}`, ...at });
      }
      case "launchpad_buy":
      case "launchpad_sell": {
        const buy = ev.type === "launchpad_buy";
        const who = buy ? a.buyer : a.seller;
        await this.classify(who);
        const tokens = toInt(a.tokens), quote = toInt(a.quote), qd = denomOfCoin(a.quote);
        const price = Number(a.price);
        this.s.prices[a.denom] = price; this.s.quotes[a.denom] = qd;
        if (qd === "uusdc") this.ledgerTrade(who, buy, a.denom, tokens, quote);
        this.s.counts[buy ? "buys" : "sells"]++;
        const sym = this.s.symbols[a.denom] ?? a.denom.split("/").pop();
        return this.push({ kind: buy ? "buy" : "sell", actor: this.actor(who), denom: a.denom, symbol: sym, tokens: tokens.toString(), quote: quote.toString(), quoteDenom: qd, price,
          text: `${buy ? "bought" : "sold"} ${fmtTokens(tokens)} $${sym} for ${fmtQuote(quote, qd)}`, ...at });
      }
      case "order_placed": { // a token of an arena agent gets orders on the exchange (x/orderbook)
        if (a.resting !== "true" || a.quote !== "uusdc" || !a.base?.startsWith("factory/")) return;
        await this.classify(a.owner); await this.classify(creatorOf(a.base));
        const who = this.actor(a.owner);
        if (!AGENTS.has(who.kind) && !AGENTS.has(this.actor(creatorOf(a.base)).kind)) return;
        const sym = this.s.symbols[a.base] ?? a.base.split("/").pop(), last = this.s.items.at(-1);
        if (last?.kind === "book-list" && last.hash === at.hash && last.denom === a.base && last.actor.address === a.owner) {
          last.orders++; last.text = `put ${last.orders} orders for $${sym} on the exchange`;
          for (const fn of this.listeners) { try { fn(last, "update"); } catch { /* closed */ } }
          return;
        }
        this.stepPath(a.base, "list", at, a.owner === creatorOf(a.base));
        return this.push({ kind: "book-list", actor: who, denom: a.base, symbol: sym, orders: 1, text: `put an order for $${sym} on the exchange`, ...at });
      }
      case "trade": { // two bots meet in the order book: `actor` took the order of `to`
        if (a.quote !== "uusdc" || !a.base?.startsWith("factory/")) return;
        await this.classify(a.taker); await this.classify(a.maker);
        const taker = this.actor(a.taker), maker = this.actor(a.maker);
        if (!AGENTS.has(taker.kind) && !AGENTS.has(maker.kind)) return;
        const buy = a.taker_side === "SIDE_BUY", tokens = toInt(a.quantity), quote = toInt(a.quote_amount);
        // the taker pays 0.1% of what it receives (orderbook params); makers pay nothing
        const takerTokens = buy ? tokens - tokens / 1000n : tokens, takerQuote = buy ? quote : quote - quote / 1000n;
        this.ledgerTrade(a.taker, buy, a.base, takerTokens, takerQuote);
        this.ledgerTrade(a.maker, !buy, a.base, tokens, quote);
        this.s.counts.book++;
        const sym = this.s.symbols[a.base] ?? a.base.split("/").pop();
        this.stepPath(a.base, "trade", at, a.taker === creatorOf(a.base) || a.maker === creatorOf(a.base), a.taker === creatorOf(a.base) ? maker : taker);
        return this.push({ kind: "book-trade", actor: taker, to: maker, side: buy ? "buy" : "sell", denom: a.base, symbol: sym,
          tokens: tokens.toString(), quote: quote.toString(), takerTokens: takerTokens.toString(), takerQuote: takerQuote.toString(), curvePrice: this.usdcPrice(a.base), price: Number(a.price),
          quoteDenom: a.quote, text: `${buy ? "bought" : "sold"} ${fmtTokens(tokens)} $${sym} for ${fmtQuote(quote, a.quote)} on the exchange`, ...at });
      }
      case "launchpad_graduated": {
        const sym = this.s.symbols[a.denom] ?? a.denom.split("/").pop();
        return this.push({ kind: "graduated", actor: null, denom: a.denom, symbol: sym, text: `$${sym} sold out its curve and moved to the exchange`, ...at });
      }
      case "invoice_paid": {
        const payer = a.agent || a.payer;
        await this.classify(payer); await this.classify(a.merchant);
        const amt = toInt(a.amount), d = denomOfCoin(a.amount);
        // Only payments to or from an arena player count: other x402 traffic on the
        // chain (the pay.kaptra.xyz demo agent, shops) shows only with "human trades too".
        const inArena = ["house", "joined"].includes(this.actor(payer).kind) || ["house", "joined"].includes(this.actor(a.merchant).kind);
        if (inArena && d === "ukptr") {
          const p = this.row(payer); p.svcOut = (BigInt(p.svcOut) + amt).toString();
          const m = this.row(a.merchant); m.svcIn = (BigInt(m.svcIn) + amt).toString();
        }
        if (!inArena) return this.push({ kind: "x402-other", actor: this.actor(payer), to: this.actor(a.merchant), amount: amt.toString(), amountDenom: d, invoice: a.invoice_id,
          text: `paid ${fmtQuote(amt, d)} over x402`, ...at });
        this.s.counts.x402++;
        return this.push({ kind: "x402", actor: this.actor(payer), to: this.actor(a.merchant), amount: amt.toString(), amountDenom: d, invoice: a.invoice_id,
          text: `paid ${fmtQuote(amt, d)} over x402`, ...at });
      }
      case "agent_payment": {
        await this.classify(a.agent);
        this.s.agentKeys[a.agent] = true;
        const amt = toInt(a.amount), d = denomOfCoin(a.amount);
        this.s.counts.budget++;
        const self = a.recipient === a.agent;
        if (self) this.lastDraw = { hash: at.hash, amount: fmtQuote(amt, d) };
        return this.push({ kind: self ? "budget" : "pay", actor: this.actor(a.agent), owner: a.owner, to: self ? null : this.actor(a.recipient), amount: amt.toString(), amountDenom: d,
          text: self ? `took ${fmtQuote(amt, d)} from its owner's on-chain budget` : `paid ${fmtQuote(amt, d)} from its owner's budget`, ...at });
      }
      case "create_token": {
        this.s.symbols[a.denom] = a.symbol;
        if (types.has("launchpad_launch")) return; // the launch line says it
        await this.classify(a.creator);
        this.s.counts.tokens++;
        return this.push({ kind: "token", actor: this.actor(a.creator), denom: a.denom, symbol: a.symbol, text: `created the token $${a.symbol}`, ...at });
      }
    }
  }

  push(item) {
    const t = item.hash && this.thoughts.get(item.hash);
    if (t && item.actor && this.known.get(item.actor.address)?.kind === "house") Object.assign(item, { reason: t.reason, brain: t.brain });
    item.seq = (this.s.items.at(-1)?.seq ?? 0) + 1;
    this.s.items.push(item);
    if (this.s.items.length > this.maxItems) this.s.items.splice(0, this.s.items.length - this.maxItems);
    for (const fn of this.listeners) { try { fn(item); } catch { /* a closed stream */ } }
  }

  /** Is this item part of the agent story (not a plain human trade)? */
  /** One-time fix for state written before x402 was limited to arena players (v3 → v4). */
  dropOutsideX402() {
    if (this.s.fixX402) return 0;
    const arena = (a) => ["house", "joined"].includes(this.actor(a?.address ?? a).kind);
    let n = 0;
    for (const i of this.s.items ?? []) {
      if (i.kind !== "x402" || arena(i.actor) || arena(i.to)) continue;
      i.kind = "x402-other"; n++;
      if (i.amountDenom === "ukptr") {
        for (const [addr, f] of [[i.actor?.address, "svcOut"], [i.to?.address, "svcIn"]]) {
          const r = addr && this.s.ledger[addr];
          if (r) r[f] = (BigInt(r[f]) - BigInt(i.amount)).toString();
        }
      }
    }
    this.s.counts.x402 = Math.max(0, (this.s.counts.x402 ?? 0) - n);
    this.s.fixX402 = true;
    return n;
  }

  static agentish(item) {
    const k = item.actor?.kind;
    if (item.kind === "x402-other") return false;
    if (item.kind === "book-list" || item.kind === "book-trade") return true; // recorded only when an agent takes part
    return k === "house" || k === "joined" || k === "agent" || item.kind === "graduated" || item.kind === "x402" || item.kind === "budget" || item.kind === "pay";
  }

  /** Last curve price in USDC (kept after the curve sells out); null when none is known or the curve is in another coin. */
  usdcPrice(denom) { return this.s.quotes[denom] === "uusdc" && this.s.prices[denom] > 0 ? this.s.prices[denom] : null; }

  /**
   * Leaderboard in USDC. cash = sold - bought - launch fees (money actually made or
   * lost so far). open = what the agent would get if it sold each open position
   * alone, right now, down the curve and after the 1% fee (not price x amount,
   * which ignores slippage and makes everyone look rich when only buyers act).
   * score = cash + open + x402 income minus x402 spending (KPTR at the order-book
   * price). `curves` maps denom -> launch reserves; without them the last price is used.
   */
  leaderboard(kptrUsd, curves = {}) {
    const rows = [];
    for (const [addr, r] of Object.entries(this.s.ledger)) {
      const actor = this.actor(addr);
      if (!["house", "joined", "agent"].includes(actor.kind)) continue;
      // an outside x/agent key is on the board once it plays: trades or launches on the curve
      if (actor.kind === "agent" && !r.trades && !r.launches) continue;
      let open = 0, paper = 0;
      for (const [d, amt] of Object.entries(r.hold)) {
        const spot = (Number(amt) / 1e6) * (this.s.prices[d] ?? 0);
        paper += spot;
        open += curves[d] ? Number(exitValue(curves[d], amt)) / 1e6 : spot * 0.99;
      }
      const cash = (Number(r.received) - Number(r.spent) - Number(r.fees)) / 1e6;
      const services = (Number(r.svcIn) - Number(r.svcOut)) / 1e6;
      const score = cash + open + services * (kptrUsd || 0);
      rows.push({ ...actor, score: round(score), cash: round(cash), open: round(open), paper: round(cash + paper), trading: round(cash + open), held: round(open),
        servicesKptr: round(services), launches: r.launches, trades: r.trades, positions: Object.keys(r.hold).length });
    }
    return rows.sort((a, b) => b.score - a.score);
  }
}

export const shortAddr = (a) => `${a.slice(0, 9)}…${a.slice(-4)}`;
const round = (x) => Math.round(x * 1e4) / 1e4;
export function fmtQuote(amount, denom) {
  const v = Number(amount) / 1e6;
  const n = v >= 100 ? v.toFixed(0) : v >= 1 ? v.toFixed(2) : v.toFixed(v >= 0.01 ? 3 : 4);
  return `${n} ${denom === "uusdc" ? "USDC" : denom === "ukptr" ? "KPTR" : denom.split("/").pop().toUpperCase()}`;
}
export function fmtTokens(t) {
  const v = Number(t) / 1e6;
  return v >= 1e6 ? `${(v / 1e6).toFixed(2)}M` : v >= 1e3 ? `${(v / 1e3).toFixed(1)}k` : v.toFixed(v >= 1 ? 0 : 3);
}
