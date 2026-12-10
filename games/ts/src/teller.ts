// kaptra-game/teller: moves a game's currency between the game and the players' wallets on Kaptra, exactly once.
//
// The bank (index.ts) is a tap: it mints and burns. What is hard is everything around it: the game's balance and the wallet
// are two ledgers, and a crash, a timeout or a second process between the two must neither lose money nor double it. The
// teller does that part, so a game does not write it again:
//
//   const teller = await Teller.open({ bank, store, game: { debit, credit }, teller: true });
//   await teller.out(42, 500);     // 500 leave the game for player 42's wallet
//   await teller.in(42, 200);      // 200 come back
//
// The game gives two functions, both safe to call twice with the same operation id:
//   debit(player, amount, opId)  -> true when the amount is taken from the player's balance in the game (now or earlier),
//                                   false when the player does not have it (the operation is dropped, nothing is returned);
//                                   throwing means "I can not say now, ask later": the operation waits and is asked again
//   credit(player, amount, opId, why) -> gives the amount to the player in the game ("in": brought from the wallet,
//                                   "undo": an out that did not happen is returned); throwing means "ask later"
//
// A game whose balances are in the same SQL database can do better than "create, then debit": inside the transaction that
// takes the amount, its debit also moves the operation new -> held (pg.ts: holdSql). Then the balance and the operation
// change together or not at all.
//
// How an operation lives (the store keeps it; every step is one guarded write, so whichever process makes it, it is made once):
//   new     created; for an out the game is asked to debit
//   held    the amount is out of the game's balance (out) / nothing is taken yet (in); waiting to be signed
//   signed  the transaction's hash and the last block that can include it are saved, then it is sent
//   done / undone   the network said for certain; `settled` turns true once the game was told what it is owed
//
// This file imports nothing: it works with any bank that has the methods of `Bank` below and any store that has the methods of
// `Store`. It has only syntax that Node can strip, so a game that runs TypeScript directly can copy it in as it is.

export type OpKind = "out" | "in" | "reissue";
export type OpState = "new" | "held" | "signed" | "done" | "undone";
export interface Op {
  id: string; kind: OpKind; player: number; amount: bigint; state: OpState;
  hash: string | null; lastHeight: number | null;
  /** Hashes of transactions signed for this operation before the present one and refused by the node at the door. Kept for the record. */
  earlier: string[];
  /** False while the game is still owed a credit for this operation. */
  settled: boolean;
  /** The network the operation belongs to (Bank.identity()). */
  chain: string;
  /** Seconds since it was created, by the store's clock. */
  ageSec: number;
}

/** What the teller needs of Kaptra. GameBank has it; FakeBank (fake.ts) stands in for it in tests. */
export interface Bank {
  address: string; denom: string;
  identity(): Promise<string>;
  height(): Promise<number>;
  gas(): Promise<bigint>;
  walletOf(player: number): Promise<string>;
  balanceOf(player: number): Promise<bigint>;
  payout(player: number, amount: bigint, o: Sent): Promise<unknown>;
  charge(player: number, amount: bigint, o: Sent): Promise<unknown>;
  outcome(hash: string, lastHeight: number): Promise<"done" | "failed" | "pending" | "expired">;
}
export interface Sent { ref?: string; onSigned?: (hash: string, lastHeight: number, replaces?: string) => void | Promise<void> }

/** Where operations are kept. Every method is one statement of a database; MemoryStore below and PgStore (pg.ts) are ready. */
export interface Store {
  /** The network this store is bound to, or null when it has never been bound. */
  identity(): Promise<string | null>;
  /** Binds the store to a network when it is bound to `from` now (null: not bound). False when it is bound to something else. */
  bind(identity: string, from: string | null): Promise<boolean>;
  /**
   * Creates an operation. With `guard` it first checks, in the same indivisible step, that the player has no operation that
   * is not over ("busy"), made fewer than `perMinute` in the last minute ("rate"), and, for an out, that the outs of the last
   * 24 hours that were not undone, plus this one, stay within `perPlayerDay` and `perDay`. Two requests at the same instant
   * must not both pass: this is what the limits rest on.
   */
  create(o: { kind: OpKind; player: number; amount: bigint; chain: string }, guard?: Guard): Promise<Op | "busy" | "rate" | "player-day" | "game-day">;
  get(id: string): Promise<Op | null>;
  /** new -> held. */
  hold(id: string): Promise<boolean>;
  /** held -> signed; or, with `replaces`, signed with that hash -> signed with the new one, and the replaced hash is added to `earlier`. */
  signed(id: string, hash: string, lastHeight: number, replaces: string | null): Promise<boolean>;
  /**
   * Ends the operation, but only if it is still exactly as the caller saw it: in the state `seen.state` and with the hash
   * `seen.hash`. A caller that read it as held must not end it once it has been signed meanwhile; an answer about one
   * transaction must not end an operation that now has another. `owed`: the game still has to be told (settled stays false).
   */
  end(id: string, state: "done" | "undone", owed: boolean, seen: { state: OpState; hash: string | null }): Promise<boolean>;
  /** The game was told: settled = true. */
  settle(id: string): Promise<boolean>;
  /** Operations that are not over: not ended, or ended and not settled. Oldest first. */
  open(player?: number): Promise<Op[]>;
  /** The teller process says it is alive. */
  beat(): Promise<void>;
  /** Seconds since the teller process last said so, by the store's clock; null if it never did. */
  beatAgeSec(): Promise<number | null>;
  /** Sums by player, kind and state for one network; for recovery after a network was started anew. */
  totals(chain: string): Promise<{ player: number; kind: OpKind; state: OpState; amount: bigint }[]>;
}

export interface Guard { perMinute?: number; perPlayerDay?: bigint; perDay?: bigint }

export interface Game {
  debit(player: number, amount: bigint, opId: string): boolean | Promise<boolean>;
  credit(player: number, amount: bigint, opId: string, why: "in" | "undo"): void | Promise<void>;
}

/** Fuses. `limits` of the options is called for every operation, so a game can change them while it runs. */
export interface Limits {
  /** No new operations. Those already begun are still brought to their end. */
  paused?: boolean;
  /** The least and the most of one operation. Defaults 1 and no limit. */
  min?: bigint | number; max?: bigint | number;
  /** The most one player takes out in 24 hours. */
  perPlayerDay?: bigint | number;
  /** The most the whole game lets out in 24 hours. If the game has a bug that multiplies its money, this is what the network is spared. */
  perDay?: bigint | number;
  /** Operations of one player in a minute. Default 6. */
  perMinute?: number;
}

export type Refusal = "paused" | "locked" | "amount" | "min" | "max" | "busy" | "rate" | "player-day" | "game-day" | "funds" | "wallet";
/** `pending`: the operation is accepted, but the game could not answer the debit yet; it goes on by itself once it can. Tell the player "in progress", not "failed". */
export type Asked = { ok: true; op: Op; pending?: boolean } | { ok: false; refusal: Refusal };

export interface TellerOptions {
  bank: Bank; store: Store; game: Game;
  /**
   * True in the one process that signs and sends. With several game processes give it to exactly one: two processes that sign
   * with the same key spoil each other's transactions. The others still take requests; the teller process picks them up.
   */
  teller?: boolean;
  limits?: () => Limits | Promise<Limits>;
  /** Called when an operation is over (in the teller process). */
  onEnd?: (op: Op) => void;
  /** Goes before the operation's id in the transaction's memo. Default "game". */
  memo?: string;
  /** How often unfinished operations are looked at, ms. Default 3000. 0: never (call sweep() yourself). */
  sweepMs?: number;
  /** An operation with no signed transaction this many seconds after it began is given up. Default 120. */
  giveUpSec?: number;
  /** A "new" operation younger than this many seconds is still being created by the process that took the request. Default 30. */
  creatingSec?: number;
  /** status().lowGas turns true below this many ukptr. Default 1 KPTR. */
  lowGas?: bigint;
  log?: (message: string) => void;
}

export interface Status {
  /** The last look at the network succeeded. */
  connected: boolean;
  /** Why nothing moves, when the store belongs to another network than the node; else null. */
  locked: string | null;
  /** Something to look at that does not stop the work (the node can not prove which network it is), or null. */
  warning: string | null;
  paused: boolean; teller: boolean;
  /** Seconds since the teller process was last seen; null if never. Growing: nobody signs. */
  tellerSeenSec: number | null;
  chain: string; height: number;
  /** ukptr the game has left for network fees. */
  gas: bigint; lowGas: boolean;
  open: number; oldestSec: number;
}

const big = (v: bigint | number | undefined): bigint | undefined => (v === undefined ? undefined : BigInt(v));

/** Two identities name the same network: the same chain id, and the same first block when both know it. */
export function sameNetwork(a: string, b: string): boolean {
  const [idA, firstA = ""] = a.split(":"), [idB, firstB = ""] = b.split(":");
  return idA === idB && (!firstA || !firstB || firstA === firstB);
}

export class Teller {
  private readonly o: TellerOptions;
  private readonly live = new Set<string>();
  private readonly running = new Set<Promise<unknown>>();
  private timer: ReturnType<typeof setInterval> | undefined;
  private chain = "";
  private checkedAt = 0;
  private lockedWhy: string | null = null;
  private connected = false;
  private sweeping: Promise<void> | null = null;
  private warning: string | null = null;
  private lastStatus: { at: number; status: Status } | null = null;

  private constructor(o: TellerOptions) { this.o = o; }

  /** Binds the store to the bank's network on the first run, checks it on every other, and starts looking after unfinished operations. */
  static async open(o: TellerOptions): Promise<Teller> {
    const t = new Teller(o);
    await t.check(true);
    if (o.teller) await o.store.beat();
    const ms = o.sweepMs ?? 3000;
    if (ms > 0) { t.timer = setInterval(() => void t.sweep().catch((e) => t.log(`sweep: ${t.text(e)}`)), ms); (t.timer as any).unref?.(); }
    void t.sweep().catch((e) => t.log(`sweep: ${t.text(e)}`));
    return t;
  }

  /** The player takes `amount` out of the game into the wallet. */
  out(player: number, amount: bigint | number | string): Promise<Asked> { return this.ask("out", player, amount); }
  /** The player brings `amount` from the wallet into the game. */
  in(player: number, amount: bigint | number | string): Promise<Asked> { return this.ask("in", player, amount); }

  /** The player's wallet: its address, what is in it, and whether an operation of the player is still going. */
  async wallet(player: number): Promise<{ address: string; balance: bigint; busy: boolean }> {
    const [address, balance, open] = await Promise.all([this.o.bank.walletOf(player), this.o.bank.balanceOf(player), this.o.store.open(player)]);
    return { address, balance, busy: open.length > 0 };
  }

  /** `maxAgeMs`: an answer this fresh is given again without asking the network or the store (for a health endpoint that is polled). */
  async status(maxAgeMs = 0): Promise<Status> {
    if (this.lastStatus && Date.now() - this.lastStatus.at < maxAgeMs) return this.lastStatus.status;
    const status = await this.statusNow();
    this.lastStatus = { at: Date.now(), status };
    return status;
  }

  private async statusNow(): Promise<Status> {
    const { bank, store } = this.o;
    let height = 0, gas = 0n;
    try { [height, gas] = await Promise.all([bank.height(), bank.gas()]); await this.check(true); this.connected = true; }
    catch (e) { this.connected = false; this.log(`status: ${this.text(e)}`); }
    const open = await store.open(), limits = await this.limits();
    return {
      connected: this.connected, locked: this.lockedWhy, warning: this.warning, paused: !!limits.paused, teller: !!this.o.teller,
      tellerSeenSec: await store.beatAgeSec(),
      chain: this.chain, height, gas, lowGas: this.connected && gas < (this.o.lowGas ?? 1_000_000n),
      open: open.length, oldestSec: open.reduce((most, op) => Math.max(most, op.ageSec), 0),
    };
  }

  /** Looks at every unfinished operation once and moves on those that can move. Safe to call from any process at any time. */
  sweep(): Promise<void> {
    if (!this.sweeping) this.sweeping = this.sweepOnce().finally(() => { this.sweeping = null; });
    return this.sweeping;
  }

  /** Resolves when nothing this process started is still being sent. For tests and for a clean shutdown. */
  async idle(): Promise<void> { while (this.running.size) await Promise.allSettled([...this.running]); }

  close(): void { if (this.timer) clearInterval(this.timer); this.timer = undefined; }

  // ---- after a network was started anew (a test network may be) ----

  /**
   * What every player had in the wallet on the network the store is bound to, by the store's own records: what went out
   * minus what came back. It does not see what players sent to each other on the network.
   */
  async owed(): Promise<{ player: number; amount: bigint }[]> {
    const from = await this.o.store.identity();
    if (!from) return [];
    return this.net(await this.o.store.totals(from));
  }

  /**
   * Moves the store to the network the bank is connected to now and mints again what the players had in their wallets on the
   * old one. Never called by the teller itself: the game's owner calls it, giving the old network's identity as it stands in
   * status().locked, once they know the old network is gone for good. Safe to run again if it was interrupted.
   */
  async moveToNewNetwork(oldIdentity: string): Promise<{ players: number; amount: bigint }> {
    const { bank, store } = this.o;
    if (!this.o.teller) throw new Error("only the teller process moves the store to a new network");
    const now = await bank.identity(), bound = await store.identity();
    if (!now.split(":")[1]) throw new Error("the node does not give block 1, so it can not prove which network it is: use another node");
    if (bound !== now) {
      if (bound !== oldIdentity) throw new Error(`the store is bound to "${bound}", not to "${oldIdentity}"`);
      if (sameNetwork(oldIdentity, now)) throw new Error("the bank is connected to the same network the store is bound to");
      const left = (await store.open()).filter((op) => op.chain !== now && (op.state === "new" || op.state === "held" || op.state === "signed"));
      // What was not over on the old network can not be asked about any more. An out is returned to the game; an in is dropped
      // (the wallet it would have burned from is restored with the rest).
      for (const op of left) { const held = op.state === "new" ? await this.hold(op, true) : op; if (held) await this.finish(held, false, true); }
      // First the operations that mint again, and only then the binding: while the store is bound to the old network nothing
      // of them is sent, and a run that stopped half-way is finished by the next one, which finds what is already there.
      const have = new Map<number, bigint>();
      for (const t of await store.totals(now)) if (t.kind === "reissue" && t.state !== "undone") have.set(t.player, (have.get(t.player) ?? 0n) + t.amount);
      for (const p of this.net(await store.totals(oldIdentity))) {
        const due = p.amount - (have.get(p.player) ?? 0n);
        if (due <= 0n) continue;
        const op = await store.create({ kind: "reissue", player: p.player, amount: due, chain: now });
        if (typeof op !== "string") await store.hold(op.id);
      }
      if (!(await store.bind(now, oldIdentity))) throw new Error("the store was bound to another network meanwhile");
    }
    this.chain = now; this.lockedWhy = null;
    const todo = (await store.open()).filter((op) => op.kind === "reissue");
    let amount = 0n;
    for (const op of todo) { amount += op.amount; await this.settleOne(op); }
    await this.idle();
    return { players: todo.length, amount };
  }

  // ---- inside ----

  private log(message: string): void { (this.o.log ?? ((m) => console.error(`kaptra-game: ${m}`)))(message); }
  private text(e: unknown): string { return String((e as Error)?.message ?? e); }
  private async limits(): Promise<Limits> { return (await this.o.limits?.()) ?? {}; }

  private net(totals: { player: number; kind: OpKind; state: OpState; amount: bigint }[]): { player: number; amount: bigint }[] {
    const by = new Map<number, bigint>();
    for (const t of totals) {
      if (t.state !== "done") continue;
      by.set(t.player, (by.get(t.player) ?? 0n) + (t.kind === "in" ? -t.amount : t.amount));
    }
    return [...by].filter(([, amount]) => amount > 0n).map(([player, amount]) => ({ player, amount })).sort((a, b) => a.player - b.player);
  }

  /** Is the node still of the network the store is bound to? Asked at most every 30 seconds. A mismatch locks everything. */
  private async check(force = false): Promise<boolean> {
    if (!force && Date.now() - this.checkedAt < 30000) return !this.lockedWhy;
    const now = await this.o.bank.identity(), first = now.split(":")[1];
    let bound = await this.o.store.identity();
    if (bound === null) {
      // The first binding is what everything later is compared with: it is not made on a node that can not prove which network it is.
      if (!first) throw new Error("the node does not give block 1, so it can not prove which network it is: the first run needs a node that keeps it");
      await this.o.store.bind(now, null); bound = await this.o.store.identity();
    }
    this.checkedAt = Date.now();
    if (bound !== null && sameNetwork(bound, now)) {
      const warning = !first && bound.split(":")[1] ? "the node does not give block 1: only the network's name could be checked, not that it is the same ledger" : null;
      if (warning && warning !== this.warning) this.log(`WARNING: ${warning}`);
      this.warning = warning; this.chain = bound; this.lockedWhy = null; return true;
    }
    this.chain = bound ?? "";
    const why = `the operations belong to network "${bound}", the node is of "${now}"`;
    if (this.lockedWhy !== why) this.log(`LOCKED: ${why}. Nothing is sent or ended until the node is of the old network again or the owner calls moveToNewNetwork().`);
    this.lockedWhy = why;
    return false;
  }

  private async ask(kind: "out" | "in", player: number, amount: bigint | number | string): Promise<Asked> {
    const { bank, store, game } = this.o;
    if (!Number.isInteger(player) || player < 1) throw new Error(`bad player number "${player}"`);
    let value: bigint;
    try { value = BigInt(amount); } catch { return { ok: false, refusal: "amount" }; }
    if (value <= 0n) return { ok: false, refusal: "amount" };
    const limits = await this.limits();
    if (limits.paused) return { ok: false, refusal: "paused" };
    if (!(await this.check())) return { ok: false, refusal: "locked" };
    if (value < (big(limits.min) ?? 1n)) return { ok: false, refusal: "min" };
    const max = big(limits.max);
    if (max !== undefined && value > max) return { ok: false, refusal: "max" };
    if (kind === "in" && (await bank.balanceOf(player)) < value) return { ok: false, refusal: "wallet" };

    // One operation of a player at a time and the limits of the minute and of the day are checked by the store together with
    // the creation, in one indivisible step: requests that arrive at the same instant can not all slip through.
    const op = await store.create({ kind, player, amount: value, chain: this.chain }, { perMinute: limits.perMinute ?? 6, perPlayerDay: big(limits.perPlayerDay), perDay: big(limits.perDay) });
    if (typeof op === "string") return { ok: false, refusal: op };
    if (kind === "out") {
      let taken: boolean;
      // The game can not say now (its database is away, the player's data is elsewhere): the operation stays and sweep asks again.
      try { taken = await game.debit(player, value, op.id); }
      catch (e) { this.log(`operation ${op.id}: the game could not answer the debit yet: ${this.text(e)}`); return { ok: true, op, pending: true }; }
      if (!taken) {
        await store.end(op.id, "undone", false, { state: "new", hash: null });
        return { ok: false, refusal: "funds" };
      }
    }
    await store.hold(op.id);
    const held = (await store.get(op.id)) ?? op;
    if (this.o.teller) this.start(held);
    return { ok: true, op: held };
  }

  private start(op: Op): void {
    if (this.live.has(op.id)) return;
    this.live.add(op.id);
    const job = this.send(op).catch((e) => this.log(`operation ${op.id} was not ended: ${this.text(e)}`)).finally(() => { this.live.delete(op.id); this.running.delete(job); });
    this.running.add(job);
  }

  /** Signs and sends the operation's transaction, then ends the operation if the network can already say what became of it. */
  private async send(op: Op): Promise<void> {
    const { bank, store } = this.o, id = op.id;
    const sent: Sent = {
      ref: `${this.o.memo ?? "game"}:${op.kind}:${id}`,
      onSigned: async (hash, lastHeight, replaces) => {
        if (!(await store.signed(id, hash, lastHeight, replaces ?? null))) throw new Error("the operation ended before its transaction was sent");
      },
    };
    let failed = false;
    try { await (op.kind === "in" ? bank.charge(op.player, op.amount, sent) : bank.payout(op.player, op.amount, sent)); }
    catch (e) { failed = true; this.log(`operation ${id} (${op.kind} ${op.amount}): ${this.text(e)}`); }
    const now = await store.get(id);
    if (!now) return;
    // It failed before anything was signed: no transaction exists, so the operation did not happen.
    // (What is minted again after a network was started anew is not given up: it stays held and is tried at the next sweep.)
    if (now.state === "held") { if (failed && now.kind !== "reissue") await this.finish(now, false); return; }
    if (now.state === "signed") await this.ask2(now);
  }

  /** A signed operation: asks the network and ends the operation when the answer is certain. */
  private async ask2(op: Op): Promise<void> {
    const result = await this.o.bank.outcome(op.hash!, op.lastHeight!);
    if (result === "pending") return;
    if (result === "done") return this.finish(op, true);
    // An earlier signature was refused at the door and can not be in a block. It is asked about all the same before anything is
    // returned: if the network says otherwise, the operation happened.
    for (const hash of op.earlier) {
      const before = await this.o.bank.outcome(hash, op.lastHeight!);
      if (before === "pending") return;
      if (before === "done") { this.log(`operation ${op.id}: the earlier transaction ${hash} was included after all`); return this.finish(op, true); }
    }
    await this.finish(op, false);
  }

  /** Ends the operation and tells the game what it is owed. Whoever comes second finds it ended and does nothing. */
  private async finish(op: Op, happened: boolean, networkGone = false): Promise<void> {
    // "It did not happen" about a signed transaction is the one answer that returns money. It is believed only from a node
    // that is, asked this very moment, of the operation's own network.
    if (!happened && op.state === "signed" && !networkGone && !(await this.check(true))) return;
    // An out that did not happen is returned; an in that happened is given. Nothing is owed for an operation that was never held.
    const owed = op.state !== "new" && (op.kind === "out" ? !happened : op.kind === "in" ? happened : false);
    if (!(await this.o.store.end(op.id, happened ? "done" : "undone", owed, { state: op.state, hash: op.hash }))) return;
    // What was to be minted again and was not is still due: a fresh operation takes its place (only the one who ended it gets here).
    if (op.kind === "reissue" && !happened) await this.o.store.create({ kind: "reissue", player: op.player, amount: op.amount, chain: op.chain }).then((again) => (typeof again === "string" ? false : this.o.store.hold(again.id)));
    const ended: Op = { ...op, state: happened ? "done" : "undone", settled: !owed };
    if (owed) await this.pay(ended);
    try { this.o.onEnd?.({ ...ended, settled: true }); } catch (e) { this.log(`onEnd: ${this.text(e)}`); }
  }

  private async pay(op: Op): Promise<void> {
    await this.o.game.credit(op.player, op.amount, op.id, op.kind === "in" ? "in" : "undo");
    await this.o.store.settle(op.id);
  }

  /** Finishes the creation of a "new" operation: the game is asked to debit (again, if it was asked before) and the operation is held. */
  private async hold(op: Op, force = false): Promise<Op | null> {
    const { store, game } = this.o;
    if (!force && op.ageSec < (this.o.creatingSec ?? 30)) return null;
    if (op.kind === "out" && !(await game.debit(op.player, op.amount, op.id))) { await store.end(op.id, "undone", false, { state: "new", hash: null }); return null; }
    await store.hold(op.id);
    const held = await store.get(op.id);
    return held && held.state === "held" ? held : null;
  }

  private async sweepOnce(): Promise<void> {
    if (this.o.teller) await this.o.store.beat();
    const open = await this.o.store.open();
    if (!open.length) return;
    let unlocked = false;
    try { unlocked = await this.check(); this.connected = true; } catch (e) { this.connected = false; this.log(`the network did not answer: ${this.text(e)}`); }
    for (const op of open) {
      if (this.live.has(op.id)) continue;
      // What is already decided is paid whatever the network does; everything else waits for the right network.
      const decided = op.state === "done" || op.state === "undone";
      if (!decided && !unlocked) continue;
      await this.settleOne(op).catch((e) => this.log(`operation ${op.id} was not ended: ${this.text(e)}`));
    }
  }

  private async settleOne(op: Op): Promise<void> {
    const giveUp = this.o.giveUpSec ?? 120;
    if (op.state === "done" || op.state === "undone") {
      if (op.settled) return;
      await this.pay(op);
      try { this.o.onEnd?.({ ...op, settled: true }); } catch (e) { this.log(`onEnd: ${this.text(e)}`); }
      return;
    }
    if (op.state === "new") {
      // The process that took the request stopped half-way. Asking the game again is safe: debit answers the same for the same id.
      const held = await this.hold(op);
      if (!held) return;
      op = held;
    }
    if (op.state === "held") {
      if (this.o.teller) { this.start(op); return; }
      // Nobody signed it for a long time. While the teller process is alive the operation is only waiting in its line and is
      // left alone; it is given up when the teller has not been seen for as long. (If the teller signs at this very moment,
      // the ending below does not go through: the operation is no longer as it was read here.)
      if (op.kind === "reissue" || op.ageSec <= giveUp) return;
      const seen = await this.o.store.beatAgeSec();
      if (seen === null || seen > giveUp) await this.finish(op, false);
      return;
    }
    if (this.o.teller) await this.ask2(op);
  }
}

// ---- a store in memory: for tests and for trying things out. It forgets everything when the process stops. ----

export class MemoryStore implements Store {
  private ops: (Omit<Op, "ageSec"> & { at: number })[] = [];
  private bound: string | null = null;
  private next = 1;
  private beatAt: number | null = null;
  /** The clock, in ms; a test can move it. */
  now: () => number = () => Date.now();

  private view(o: Omit<Op, "ageSec"> & { at: number }): Op { const { at, ...op } = o; return { ...op, earlier: [...op.earlier], ageSec: (this.now() - at) / 1000 }; }
  private find(id: string) { return this.ops.find((o) => o.id === id); }

  async identity() { return this.bound; }
  async bind(identity: string, from: string | null) { if (this.bound !== from) return false; this.bound = identity; return true; }
  async create(o: { kind: OpKind; player: number; amount: bigint; chain: string }, guard?: Guard) {
    if (guard) {
      const mine = this.ops.filter((x) => x.player === o.player), within = (sec: number) => (x: { at: number }) => x.at >= this.now() - sec * 1000;
      const went = (list: typeof this.ops) => list.filter((x) => x.kind === "out" && x.state !== "undone").filter(within(86400)).reduce((sum, x) => sum + x.amount, 0n);
      if (mine.some((x) => !((x.state === "done" || x.state === "undone") && x.settled))) return "busy" as const;
      if (guard.perMinute !== undefined && mine.filter((x) => x.kind !== "reissue").filter(within(60)).length >= guard.perMinute) return "rate" as const;
      if (o.kind === "out" && guard.perPlayerDay !== undefined && went(mine) + o.amount > guard.perPlayerDay) return "player-day" as const;
      if (o.kind === "out" && guard.perDay !== undefined && went(this.ops) + o.amount > guard.perDay) return "game-day" as const;
    }
    const op = { id: String(this.next++), kind: o.kind, player: o.player, amount: o.amount, state: "new" as OpState, hash: null, lastHeight: null, earlier: [] as string[], settled: false, chain: o.chain, at: this.now() };
    this.ops.push(op);
    return this.view(op);
  }
  async get(id: string) { const o = this.find(id); return o ? this.view(o) : null; }
  async hold(id: string) { const o = this.find(id); if (!o || o.state !== "new") return false; o.state = "held"; return true; }
  async signed(id: string, hash: string, lastHeight: number, replaces: string | null) {
    const o = this.find(id);
    if (!o || !(replaces === null ? o.state === "held" : o.state === "signed" && o.hash === replaces)) return false;
    if (replaces !== null) o.earlier = [...o.earlier, replaces];
    o.state = "signed"; o.hash = hash; o.lastHeight = lastHeight; return true;
  }
  async end(id: string, state: "done" | "undone", owed: boolean, seen: { state: OpState; hash: string | null }) {
    const o = this.find(id);
    if (!o || o.state === "done" || o.state === "undone" || o.state !== seen.state || o.hash !== seen.hash) return false;
    o.state = state; o.settled = !owed; return true;
  }
  async settle(id: string) { const o = this.find(id); if (!o || o.settled || (o.state !== "done" && o.state !== "undone")) return false; o.settled = true; return true; }
  async open(player?: number) {
    return this.ops.filter((o) => (player === undefined || o.player === player) && !((o.state === "done" || o.state === "undone") && o.settled)).map((o) => this.view(o));
  }
  async beat() { this.beatAt = this.now(); }
  async beatAgeSec() { return this.beatAt === null ? null : (this.now() - this.beatAt) / 1000; }
  async totals(chain: string) {
    const by = new Map<string, { player: number; kind: OpKind; state: OpState; amount: bigint }>();
    for (const o of this.ops) {
      if (o.chain !== chain) continue;
      const key = `${o.player}/${o.kind}/${o.state}`, row = by.get(key) ?? { player: o.player, kind: o.kind, state: o.state, amount: 0n };
      row.amount += o.amount; by.set(key, row);
    }
    return [...by.values()];
  }
}
