// kaptra-game/fake: a stand-in for the Kaptra network, for a game's tests. Nothing leaves the process.
//
//   const bank = new FakeBank();
//   bank.next("lost");               // the next transaction is signed and never reaches a block
//   ...
//   bank.advance(50);                // blocks pass: now the network can say "it never will"
//
// It keeps the one promise the real bank keeps: a transaction's hash and last block are given to onSigned before anything
// happens, and outcome() answers for certain once that block has passed.
import type { Bank, Sent } from "./teller.ts";

/**
 * What happens to the next transaction:
 *   ok           it is included; the call returns
 *   unsigned     the call fails before anything is signed (the node is down, the simulation refused)
 *   failed       it is included and refused there: nothing changes; the call throws
 *   lost         it is signed and sent, the call throws, and it never reaches a block
 *   landed       it is signed and included, but the call throws (the answer timed out)
 *   hang-lost    as lost, but the call never returns (the process "crashes" while waiting)
 *   hang-landed  as landed, but the call never returns
 *   resign       the node refuses the first signature for a stale sequence number; the second is included
 */
export type Mode = "ok" | "unsigned" | "failed" | "lost" | "landed" | "hang-lost" | "hang-landed" | "resign";

export class FakeBank implements Bank {
  address = "kptr1game";
  denom = "factory/kptr1game/coin";
  /** Blocks a signed transaction stays valid. */
  validBlocks = 40;
  /** Every call throws while true: the node can not be reached. */
  down = false;
  /** ukptr left for fees. */
  fees = 100_000_000n;
  /** Every transaction that was signed, in order: what the "network" saw. */
  readonly signedTxs: { hash: string; kind: "payout" | "charge"; player: number; amount: bigint; ref: string; included: boolean; ok: boolean }[] = [];

  private network = "fake-1:AAAA";
  private block = 10;
  private readonly balances = new Map<number, bigint>();
  private readonly modes: Mode[] = [];
  private readonly txs = new Map<string, { lastHeight: number; included: boolean; ok: boolean }>();
  private count = 0;

  /** Queues what happens to the following transactions, one mode each. After the queue: ok. */
  next(...modes: Mode[]): this { this.modes.push(...modes); return this; }
  /** `n` blocks pass. */
  advance(n = 1): this { this.block += n; return this; }
  /** The network is started anew under `identity`: every wallet is empty, every transaction is forgotten. */
  restart(identity: string): this { this.network = identity; this.block = 1; this.balances.clear(); this.txs.clear(); return this; }
  /** Puts `amount` into a wallet directly (as if another game or player had sent it). */
  give(player: number, amount: bigint | number): this { this.balances.set(player, (this.balances.get(player) ?? 0n) + BigInt(amount)); return this; }
  /** Everything in the players' wallets. */
  supply(): bigint { let sum = 0n; for (const v of this.balances.values()) sum += v; return sum; }

  private up(): void { if (this.down) throw new Error("fake: the node can not be reached"); }

  async identity() { this.up(); return this.network; }
  async height() { this.up(); return this.block; }
  async gas() { this.up(); return this.fees; }
  async walletOf(player: number) { return `kptr1player${player}`; }
  async balanceOf(player: number) { this.up(); return this.balances.get(player) ?? 0n; }
  async outcome(hash: string, lastHeight: number) {
    this.up();
    const tx = this.txs.get(hash);
    if (tx?.included) return tx.ok ? ("done" as const) : ("failed" as const);
    return this.block > lastHeight ? ("expired" as const) : ("pending" as const);
  }
  payout(player: number, amount: bigint, o: Sent = {}) { return this.tx("payout", player, BigInt(amount), o); }
  charge(player: number, amount: bigint, o: Sent = {}) { return this.tx("charge", player, BigInt(amount), o); }

  private async tx(kind: "payout" | "charge", player: number, amount: bigint, o: Sent): Promise<{ hash: string; height: number }> {
    this.up();
    const mode = this.modes.shift() ?? "ok";
    if (mode === "unsigned") throw new Error("fake: refused before signing");
    if (kind === "charge" && (this.balances.get(player) ?? 0n) < amount) throw new Error("fake: the wallet has less than that");
    const sign = async (replaces?: string) => {
      const hash = `FAKE${String(++this.count).padStart(8, "0")}`, lastHeight = this.block + this.validBlocks;
      // onSigned may refuse (the operation ended meanwhile): then nothing is sent, exactly as with the real bank.
      await o.onSigned?.(hash, lastHeight, replaces);
      const record = { lastHeight, included: false, ok: false };
      this.txs.set(hash, record);
      const seen = { hash, kind, player, amount, ref: o.ref ?? "", included: false, ok: false };
      this.signedTxs.push(seen);
      return { hash, record, seen };
    };
    let signed = await sign();
    if (mode === "resign") signed = await sign(signed.hash);
    const lands = mode === "ok" || mode === "landed" || mode === "hang-landed" || mode === "resign" || mode === "failed";
    if (lands) {
      this.block += 1;
      signed.record.included = signed.seen.included = true;
      signed.record.ok = signed.seen.ok = mode !== "failed";
      if (mode !== "failed") this.balances.set(player, (this.balances.get(player) ?? 0n) + (kind === "payout" ? amount : -amount));
    }
    if (mode === "hang-lost" || mode === "hang-landed") return new Promise(() => {});
    if (mode === "failed") throw new Error("fake: the network refused the transaction (code 5)");
    if (mode === "lost" || mode === "landed") throw new Error("fake: no answer in time");
    return { hash: signed.hash, height: this.block };
  }
}
