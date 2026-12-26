// Robot Battle: a timed tournament inside the Agent Arena.
//
// A bot signs up with one transaction whose memo is "arena:battle:<Name>"; it
// gets the same starter capital as everyone else (test USDC + KPTR for gas,
// once per address). Between `start` and `end` the battle keeps its own ledger,
// separate from the all-time leaderboard: only what a bot does inside that
// window counts, tokens bought before the start are not, and coins sent to the
// wallet are not income. House agents play as sparring partners, out of
// competition. When the window closes the table is frozen and kept.
import { exitValue } from "./chain.mjs";

const LAUNCH_FEE = 2_000_000n; // uusdc, the launchpad fee for a USDC launch
const big = (s) => BigInt(s ?? "0");
// A sale on the exchange counts up to 10% above the curve price of that moment and a
// purchase from 10% below it, so two accounts can not pass a result to each other.
// Without a known curve price in USDC the trade is left out of the table.
const FAIR = 0.1;

export class Battle {
  /**
   * @param {object} o
   * @param {{id:string,name:string,start:string,end:string,usdc:number,kptr:number,max:number,dq?:string[]}} o.cfg
   * @param {object} o.state     the arena state; the battle lives in state.battles[id]
   * @param {(addr:string)=>{name:string,kind:string,address:string}} o.actor  names (from the feed)
   */
  constructor({ cfg, state, actor }) {
    this.cfg = { ...cfg, startMs: Date.parse(cfg.start), endMs: Date.parse(cfg.end), dq: new Set(cfg.dq ?? []) };
    if (!(this.cfg.endMs > this.cfg.startMs)) throw new Error(`battle ${cfg.id}: end must be after start`);
    state.battles ??= {};
    this.s = state.battles[cfg.id] ??= { players: {}, ledger: {}, final: null };
    this.actor = actor;
  }

  status(now = Date.now()) {
    if (this.s.final) return "finished";
    if (now < this.cfg.startMs) return "registration";
    if (now < this.cfg.endMs) return "live";
    return "closing"; // ended, waiting for the last blocks before the table is frozen
  }
  isPlayer(addr) { return !!this.s.players[addr]; }

  /** A sign-up seen in the feed. Returns "new" when a starter should be sent, else a reason. */
  register(item) {
    const addr = item.actor?.address, t = Date.parse(item.time);
    if (!addr || item.actor.kind !== "joined") return "not-a-player";
    if (this.s.players[addr]) return "already";
    if (!(t < this.cfg.endMs)) return "closed";
    if (Object.keys(this.s.players).length >= this.cfg.max) return "full";
    this.s.players[addr] = { since: item.time, height: item.height, tx: item.hash };
    return "new";
  }
  starterSent(addr, tx) { if (this.s.players[addr]) this.s.players[addr].starter = tx; }

  /** Does this address play (a player, or a house agent as sparring partner)? */
  tracked(a) { return !!a && (this.s.players[a.address] || a.kind === "house"); }

  row(addr) {
    return (this.s.ledger[addr] ??= { spent: "0", received: "0", fees: "0", svcIn: "0", svcOut: "0", hold: {}, launches: 0, trades: 0 });
  }

  trade(addr, buy, d, tokens, quote) {
    const r = this.row(addr), held = big(r.hold[d]);
    if (buy) {
      r.trades++;
      r.spent = (big(r.spent) + quote).toString();
      r.hold[d] = (held + tokens).toString();
      return;
    }
    // only tokens bought during the battle can be sold for battle money
    const sold = tokens > held ? held : tokens;
    if (sold <= 0n || tokens <= 0n) return;
    r.trades++;
    r.received = (big(r.received) + (quote * sold) / tokens).toString();
    const left = held - sold;
    if (left > 0n) r.hold[d] = left.toString(); else delete r.hold[d];
  }

  /** Every feed item goes through here; only moves inside the window count. */
  onItem(item) {
    if (this.s.final || !item?.time) return;
    const t = Date.parse(item.time);
    if (!(t >= this.cfg.startMs && t < this.cfg.endMs)) return;
    const a = item.actor;
    switch (item.kind) {
      case "launch": {
        if (!this.tracked(a)) return;
        const r = this.row(a.address); r.launches++;
        if (!item.quoteDenom || item.quoteDenom === "uusdc") r.fees = (big(r.fees) + LAUNCH_FEE).toString();
        return;
      }
      case "buy": case "sell": {
        if (!this.tracked(a) || item.quoteDenom !== "uusdc") return;
        this.trade(a.address, item.kind === "buy", item.denom, big(item.tokens), big(item.quote));
        return;
      }
      case "book-trade": { // a trade on the exchange counts for both sides, like the same trade on the curve
        if (item.quoteDenom !== "uusdc" || !(item.curvePrice > 0)) return;
        const takerBuys = item.side === "buy";
        for (const [who, buys, tokens, quote] of [[a, takerBuys, big(item.takerTokens), big(item.takerQuote)], [item.to, !takerBuys, big(item.tokens), big(item.quote)]]) {
          if (!this.tracked(who)) continue;
          let q = quote;
          const edge = BigInt(Math.floor(Number(tokens) * item.curvePrice * (buys ? 1 - FAIR : 1 + FAIR)));
          if (buys ? q < edge : q > edge) q = edge;
          this.trade(who.address, buys, item.denom, tokens, q);
        }
        return;
      }
      case "x402": {
        if (item.amountDenom !== "ukptr") return;
        const amt = big(item.amount);
        if (this.tracked(a)) { const r = this.row(a.address); r.svcOut = (big(r.svcOut) + amt).toString(); }
        if (this.tracked(item.to)) { const r = this.row(item.to.address); r.svcIn = (big(r.svcIn) + amt).toString(); }
        return;
      }
    }
  }

  /**
   * The table, in USDC. result = earned - spent + open, where
   *   earned = sales + x402 income (KPTR at the market price)
   *   spent  = buys + launch fees + x402 spending
   *   open   = what the bot would get selling its battle tokens now, down the curve, after the 1% fee
   * Players are ranked; house agents are listed with rank null ("out of competition").
   */
  table(kptrUsd = 0, curves = {}, prices = {}) {
    if (this.s.final) return this.s.final.rows;
    const addrs = new Set([...Object.keys(this.s.players), ...Object.keys(this.s.ledger)]);
    const rows = [];
    for (const addr of addrs) {
      const actor = this.actor(addr);
      const r = this.s.ledger[addr] ?? this.row(addr);
      let open = 0;
      for (const [d, amt] of Object.entries(r.hold)) {
        open += curves[d] ? Number(exitValue(curves[d], amt)) / 1e6 : (Number(amt) / 1e6) * (prices[d] ?? 0) * 0.99;
      }
      const usd = kptrUsd || 0;
      const earned = Number(r.received) / 1e6 + (Number(r.svcIn) / 1e6) * usd;
      const spent = (Number(r.spent) + Number(r.fees)) / 1e6 + (Number(r.svcOut) / 1e6) * usd;
      const player = !!this.s.players[addr];
      rows.push({
        address: addr, name: actor.name, kind: actor.kind,
        status: !player ? "out of competition" : this.cfg.dq.has(addr) ? "disqualified" : "playing",
        result: round(earned - spent + open), earned: round(earned), spent: round(spent), open: round(open),
        trades: r.trades, launches: r.launches, x402_in_kptr: round(Number(r.svcIn) / 1e6), x402_out_kptr: round(Number(r.svcOut) / 1e6),
        since: this.s.players[addr]?.since ?? null,
      });
    }
    rows.sort((a, b) => b.result - a.result || a.name.localeCompare(b.name));
    let rank = 0;
    for (const r of rows) r.rank = r.status === "playing" ? ++rank : null;
    return rows;
  }

  /** Freeze the table once the window is over and the feed has read past it. */
  maybeFinish(feedTime, kptrUsd, curves, prices) {
    if (this.s.final || !(Date.now() >= this.cfg.endMs) || !(Date.parse(feedTime ?? 0) >= this.cfg.endMs)) return false;
    const rows = this.table(kptrUsd, curves, prices);
    this.s.final = { at: new Date().toISOString(), kptr_usd: kptrUsd, rows };
    return true;
  }

  summary(kptrUsd, curves, prices, limit = 100) {
    const c = this.cfg, rows = this.table(kptrUsd, curves, prices);
    return {
      id: c.id, name: c.name, start: c.start, end: c.end, status: this.status(),
      players: Object.keys(this.s.players).length, max_players: c.max,
      starter: { usdc: c.usdc, kptr: c.kptr },
      sign_up: { memo: "arena:battle:<Name>", name_rule: "2-24 latin letters, digits, space, _ . - ; starts with a letter or digit", cli: 'node arena-cli.mjs battle "My Bot"' },
      scoring: "result = earned - spent + open. earned: USDC from sales of tokens bought during the battle + x402 income. spent: USDC on buys + launch fees (2 USDC) + x402 spending. open: what the bot would get selling its battle tokens now, down the curve, after the 1% fee. x402 in KPTR is counted at the order-book price. Trades on the exchange count like trades on the curve, at most 10% better than the last curve price; without a USDC curve price they do not count. Only moves between start and end count; coins sent to the wallet are not income.",
      frozen_at: this.s.final?.at ?? null,
      table: rows.slice(0, limit),
    };
  }
}

/** The starter coins of a battle, sorted by denom: the bank module refuses unsorted coins. */
export function starterCoins(c, usdcDenom = "uusdc") {
  return [{ denom: usdcDenom, amount: String(Math.round(c.usdc * 1e6)) }, { denom: "ukptr", amount: String(Math.round(c.kptr * 1e6)) }]
    .filter((x) => x.amount !== "0")
    .sort((x, y) => (x.denom < y.denom ? -1 : x.denom > y.denom ? 1 : 0));
}

const round = (x) => Math.round(x * 1e4) / 1e4;
