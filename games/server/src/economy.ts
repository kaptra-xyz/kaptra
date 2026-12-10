// The game's rules: who may earn what, what things cost, and players' balances.
import { DeliverTxResponse } from "@cosmjs/stargate";
import { toBase, toDisplay } from "./amounts.js";
import { Chain } from "./chain.js";
import { GameConfig } from "./config.js";
import { Player, Store } from "./store.js";

export class GameError extends Error {
  constructor(readonly status: number, readonly code: string, message: string) { super(message); }
}

export interface Currency { denom: string; decimals: number; symbol: string; name: string }

export interface Receipt { ok: true; tx: string; amount: string; balance: string }

export class Economy {
  private pendingIn = new Map<string, bigint>();
  private pendingOut = new Map<string, bigint>();
  private inflight = new Map<string, Set<Promise<unknown>>>();

  constructor(readonly cfg: GameConfig, readonly chain: Chain, readonly store: Store, readonly currency: Currency) {}

  amount(display: string) { return toBase(display, this.currency.decimals); }
  show(base: bigint) { return toDisplay(base, this.currency.decimals); }

  async player(id: string): Promise<Player> {
    const existing = this.store.get(id);
    if (existing) return existing;
    const index = this.store.reserveIndex();
    const { address } = await this.chain.keys.wallet(index);
    return this.store.put(id, index, address);
  }

  /** On-chain balance plus coins already on their way to the player. */
  async balance(id: string) {
    const p = await this.player(id);
    const onChain = await this.chain.balance(p.address, this.currency.denom);
    const incoming = this.pendingIn.get(id) ?? 0n;
    const outgoing = this.pendingOut.get(id) ?? 0n;
    return { player: id, address: p.address, balance: this.show(onChain + incoming - outgoing), confirmed: this.show(onChain), pending: this.show(incoming - outgoing), symbol: this.currency.symbol };
  }

  private add(map: Map<string, bigint>, id: string, v: bigint) {
    const n = (map.get(id) ?? 0n) + v;
    if (n === 0n) map.delete(id); else map.set(id, n);
  }
  private track<T>(id: string, p: Promise<T>): Promise<T> {
    let s = this.inflight.get(id);
    if (!s) this.inflight.set(id, (s = new Set()));
    s.add(p);
    void p.finally(() => { s!.delete(p); if (!s!.size) this.inflight.delete(id); }).catch(() => {});
    return p;
  }

  /** Pays `amount` from the studio wallet to a player. */
  private async credit(p: Player, amount: bigint): Promise<DeliverTxResponse> {
    const msgs = [this.chain.sendMsg(this.chain.studio, p.address, this.currency.denom, amount)];
    const needGrant = !p.feeGrant;
    if (needGrant) msgs.push(this.chain.grantFeesMsg(p.address, toBase(this.cfg.feeAllowanceKptr, 6)));
    this.add(this.pendingIn, p.id, amount);
    try {
      const res = await this.track(p.id, this.chain.studioSend(msgs));
      if (needGrant) { p.feeGrant = true; this.store.save(); }
      return res;
    } catch (e: any) {
      if (needGrant && /fee allowance already exists/i.test(String(e?.message))) {
        p.feeGrant = true; this.store.save();
        return this.track(p.id, this.chain.studioSend(msgs.slice(0, 1)));
      }
      if (/insufficient funds/i.test(String(e?.message))) throw new GameError(503, "studio_empty", "the studio wallet is out of coins; top it up with `kaptra-game-server mint`");
      throw e;
    } finally {
      this.add(this.pendingIn, p.id, -amount);
    }
  }

  /** A reward from kaptra-game.json, claimed by the game client on behalf of the player. */
  async earn(id: string, reward: string): Promise<Receipt> {
    const rule = this.cfg.rewards[reward];
    if (!rule) throw new GameError(404, "unknown_reward", `no reward "${reward}" in kaptra-game.json`);
    const p = await this.player(id);
    const amount = this.amount(rule.amount);
    const now = Date.now();
    // check and count synchronously so two parallel claims cannot both pass
    const last = p.lastClaim[reward] ?? 0;
    if (rule.cooldownSec && now - last < rule.cooldownSec * 1000) throw new GameError(429, "cooldown", `wait ${Math.ceil((last + rule.cooldownSec * 1000 - now) / 1000)} s before claiming "${reward}" again`);
    const claims = p.claimsToday[reward] ?? 0;
    if (rule.perDay !== undefined && claims >= rule.perDay) throw new GameError(429, "daily_limit", `"${reward}" can be claimed ${rule.perDay} times a day`);
    const earned = BigInt(p.earnedToday);
    if (earned + amount > this.amount(this.cfg.playerDailyEarnCap)) throw new GameError(429, "player_cap", "this player has earned the daily maximum");
    if (this.store.earnedTodayTotal() + amount > this.amount(this.cfg.totalDailyEarnCap)) throw new GameError(429, "game_cap", "the game has paid out its daily maximum");
    p.lastClaim[reward] = now; p.claimsToday[reward] = claims + 1; p.earnedToday = (earned + amount).toString();
    this.store.addEarnedTotal(amount);
    try {
      const res = await this.credit(p, amount);
      return { ok: true, tx: res.transactionHash, amount: this.show(amount), balance: (await this.balance(id)).balance };
    } catch (e) {
      p.lastClaim[reward] = last; p.claimsToday[reward] = claims; p.earnedToday = earned.toString();
      this.store.addEarnedTotal(-amount);
      throw e;
    }
  }

  /** Any amount, called only by the studio's own backend (server secret). */
  async grant(id: string, display: string, reason = ""): Promise<Receipt> {
    const p = await this.player(id);
    const amount = this.amount(display);
    if (amount <= 0n) throw new GameError(400, "bad_amount", "amount must be positive");
    const res = await this.credit(p, amount);
    return { ok: true, tx: res.transactionHash, amount: this.show(amount), balance: (await this.balance(id)).balance, ...(reason ? { reason } : {}) };
  }

  /** Moves coins from the player's wallet to `to` (the studio for purchases). */
  private async debit(id: string, amount: bigint, to: string, memo: string): Promise<Receipt> {
    if (amount <= 0n) throw new GameError(400, "bad_amount", "amount must be positive");
    const p = await this.player(id);
    // coins still on their way in must land before the player can spend them
    await Promise.allSettled([...(this.inflight.get(id) ?? [])]);
    return this.chain.serial("player:" + id, async () => {
      const onChain = await this.chain.balance(p.address, this.currency.denom);
      const out = this.pendingOut.get(id) ?? 0n;
      if (onChain - out < amount) throw new GameError(402, "not_enough", `not enough ${this.currency.symbol}: has ${this.show(onChain - out)}, needs ${this.show(amount)}`);
      if (!p.feeGrant) { await this.chain.studioSend([this.chain.grantFeesMsg(p.address, toBase(this.cfg.feeAllowanceKptr, 6))]).catch(() => {}); p.feeGrant = true; this.store.save(); }
      this.add(this.pendingOut, id, amount);
      try {
        const msg = this.chain.sendMsg(p.address, to, this.currency.denom, amount);
        let res: DeliverTxResponse;
        try {
          res = await this.chain.playerSend(p.index, [msg], memo);
        } catch (e: any) {
          // the fee grant ran out: renew it once and try again
          if (!/fee-grant|fee allowance|allowance|fee limit/i.test(String(e?.message))) throw e;
          await this.chain.studioSend([this.chain.revokeFeesMsg(p.address), this.chain.grantFeesMsg(p.address, toBase(this.cfg.feeAllowanceKptr, 6))])
            .catch(() => this.chain.studioSend([this.chain.grantFeesMsg(p.address, toBase(this.cfg.feeAllowanceKptr, 6))]));
          res = await this.chain.playerSend(p.index, [msg], memo);
        }
        const bal = await this.chain.balance(p.address, this.currency.denom);
        return { ok: true as const, tx: res.transactionHash, amount: this.show(amount), balance: this.show(bal - (this.pendingOut.get(id) ?? 0n) + amount) };
      } finally {
        this.add(this.pendingOut, id, -amount);
      }
    });
  }

  /** Buys an item from kaptra-game.json at its listed price. */
  async buy(id: string, item: string): Promise<Receipt & { item: string }> {
    const it = this.cfg.items[item];
    if (!it) throw new GameError(404, "unknown_item", `no item "${item}" in kaptra-game.json`);
    return { ...(await this.debit(id, this.amount(it.price), this.chain.studio, `buy:${item}`)), item };
  }

  /** Player pays the studio any amount (e.g. a price decided by the studio's backend). */
  async spend(id: string, display: string, reason = ""): Promise<Receipt> {
    return this.debit(id, this.amount(display), this.chain.studio, `spend:${reason}`.slice(0, 200));
  }

  /** Player sends coins out to their own Kaptra wallet (only if the studio allows it). */
  async withdraw(id: string, to: string, display: string): Promise<Receipt> {
    if (!this.cfg.allowWithdraw) throw new GameError(403, "withdraw_off", "this game does not allow withdrawals");
    if (!/^kptr1[02-9ac-hj-np-z]{38,58}$/.test(to)) throw new GameError(400, "bad_address", "not a Kaptra address (kptr1...)");
    return this.debit(id, this.amount(display), to, "withdraw");
  }
}
