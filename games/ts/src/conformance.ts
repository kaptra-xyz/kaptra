// kaptra-game/conformance: checks that a game's own store and its own debit/credit keep money whole through every failure.
//
//   import { conformance } from "kaptra-game/conformance";
//   await conformance(async () => ({ store, game: { debit, credit }, balance, fund }));   // throws if anything is lost or doubled
//
// `make` is called before every scenario and must give an EMPTY store and a game with no balances. `fund` puts money into a
// player's balance in the game, `balance` reads it. The scenarios drive a Teller over a FakeBank through crashes, timeouts,
// refusals, two processes at once and a network started anew, and after each one count the money: what is in the game plus
// what is in the wallet must be what the player began with.
import { FakeBank } from "./fake.ts";
import { Teller } from "./teller.ts";
import type { Game, Op, Refusal, Store, TellerOptions } from "./teller.ts";

export interface Harness {
  store: Store; game: Game;
  balance(player: number): bigint | number | Promise<bigint | number>;
  fund(player: number, amount: bigint): void | Promise<void>;
}
export interface Result { name: string; ok: boolean; error?: string }

const P = 7, START = 1000n;
const quiet = () => {};

class Ctx {
  readonly bank = new FakeBank();
  readonly ended: Op[] = [];
  readonly tellers: Teller[] = [];
  h: Harness;
  constructor(h: Harness) { this.h = h; }
  /** A game process. `teller` true: the one that signs. A second call is a second process (or the same one after a crash). */
  async process(o: Partial<TellerOptions> = {}): Promise<Teller> {
    const t = await Teller.open({ bank: this.bank, store: this.h.store, game: this.h.game, teller: true, sweepMs: 0, creatingSec: 0, log: quiet, onEnd: (op) => this.ended.push(op), ...o });
    this.tellers.push(t);
    await t.sweep();
    return t;
  }
  async game(player = P): Promise<bigint> { return BigInt(await this.h.balance(player)); }
  async wallet(player = P): Promise<bigint> { return this.bank.balanceOf(player); }
  async expect(game: bigint, wallet: bigint, what: string): Promise<void> {
    const g = await this.game(), w = await this.wallet();
    if (g !== game || w !== wallet) throw new Error(`${what}: expected ${game} in the game and ${wallet} in the wallet, found ${g} and ${w}`);
  }
  async over(what: string): Promise<void> {
    const open = await this.h.store.open();
    if (open.length) throw new Error(`${what}: ${open.length} operation(s) left unfinished (${open.map((o) => `${o.kind} ${o.state}`).join(", ")})`);
  }
}
function must(condition: unknown, what: string): asserts condition { if (!condition) throw new Error(what); }
async function refused(asked: Promise<{ ok: boolean; refusal?: Refusal }>, refusal: Refusal): Promise<void> {
  const a = await asked;
  must(!a.ok && a.refusal === refusal, `expected the refusal "${refusal}", got ${a.ok ? "an accepted operation" : `"${a.refusal}"`}`);
}
async function accepted(asked: Promise<{ ok: boolean; refusal?: Refusal }>): Promise<void> {
  const a = await asked;
  must(a.ok, `the operation was refused: ${a.refusal}`);
}

type Scenario = [name: string, run: (c: Ctx) => Promise<void>];

export const scenarios: Scenario[] = [
  ["out: the amount leaves the game and is in the wallet", async (c) => {
    const t = await c.process();
    await accepted(t.out(P, 300)); await t.idle();
    await c.expect(700n, 300n, "after the out"); await c.over("after the out");
    must(c.ended.length === 1 && c.ended[0].state === "done", "onEnd was not called once with a done operation");
  }],
  ["in: the amount leaves the wallet and is in the game", async (c) => {
    const t = await c.process();
    await accepted(t.out(P, 300)); await t.idle();
    await accepted(t.in(P, 100)); await t.idle();
    await c.expect(800n, 200n, "after the in"); await c.over("after the in");
  }],
  ["out of more than the player has is refused and changes nothing", async (c) => {
    const t = await c.process();
    await refused(t.out(P, 5000), "funds");
    await c.expect(START, 0n, "after the refusal"); await c.over("after the refusal");
    must(c.bank.signedTxs.length === 0, "a transaction was signed for a refused operation");
  }],
  ["in of more than the wallet has is refused", async (c) => {
    const t = await c.process();
    await refused(t.in(P, 50), "wallet");
    await c.expect(START, 0n, "after the refusal");
  }],
  ["out that fails before signing is returned at once", async (c) => {
    const t = await c.process();
    c.bank.next("unsigned");
    await accepted(t.out(P, 300)); await t.idle();
    await c.expect(START, 0n, "after the failure"); await c.over("after the failure");
  }],
  ["out that the network refuses in a block is returned", async (c) => {
    const t = await c.process();
    c.bank.next("failed");
    await accepted(t.out(P, 300)); await t.idle();
    await c.expect(START, 0n, "after the refusal in the block"); await c.over("after the refusal in the block");
  }],
  ["out that is lost on the way is returned only when the network can say so for certain", async (c) => {
    const t = await c.process();
    c.bank.next("lost");
    await accepted(t.out(P, 300)); await t.idle();
    await c.expect(700n, 0n, "while its last block has not passed");
    await t.sweep();
    await c.expect(700n, 0n, "after a sweep before its last block");
    await refused(t.out(P, 10), "busy");
    c.bank.advance(50); await t.sweep();
    await c.expect(START, 0n, "after its last block"); await c.over("after its last block");
  }],
  ["out that landed although the answer timed out is not returned", async (c) => {
    const t = await c.process();
    c.bank.next("landed");
    await accepted(t.out(P, 300)); await t.idle();
    c.bank.advance(50); await t.sweep();
    await c.expect(700n, 300n, "after the timeout"); await c.over("after the timeout");
  }],
  ["crash after sending an out that landed: the next process ends it, nothing is returned", async (c) => {
    const first = await c.process();
    c.bank.next("hang-landed");
    await accepted(first.out(P, 300));
    const second = await c.process();          // the first one is gone; its call never returned
    c.bank.advance(50); await second.sweep();
    await c.expect(700n, 300n, "after the restart"); await c.over("after the restart");
  }],
  ["crash after sending an out that was lost: the next process returns it once", async (c) => {
    const first = await c.process();
    c.bank.next("hang-lost");
    await accepted(first.out(P, 300));
    const second = await c.process();
    await c.expect(700n, 0n, "before its last block");
    c.bank.advance(50); await second.sweep(); await second.sweep();
    await c.expect(START, 0n, "after the restart"); await c.over("after the restart");
  }],
  ["in that landed although the answer timed out is given once", async (c) => {
    const t = await c.process();
    await accepted(t.out(P, 300)); await t.idle();
    c.bank.next("landed");
    await accepted(t.in(P, 100)); await t.idle();
    await t.sweep(); await t.sweep();
    await c.expect(800n, 200n, "after the timeout"); await c.over("after the timeout");
  }],
  ["in that was lost gives nothing and takes nothing", async (c) => {
    const t = await c.process();
    await accepted(t.out(P, 300)); await t.idle();
    c.bank.next("lost");
    await accepted(t.in(P, 100)); await t.idle();
    c.bank.advance(50); await t.sweep();
    await c.expect(700n, 300n, "after the loss"); await c.over("after the loss");
  }],
  ["credit that fails is tried again until it is given, once", async (c) => {
    const real = c.h.game; let failures = 1;
    const game: Game = { debit: real.debit.bind(real), credit: async (...a) => { if (failures-- > 0) throw new Error("test: the game's database is away"); return real.credit(...a); } };
    const t = await c.process({ game });
    c.bank.next("failed");
    await accepted(t.out(P, 300)); await t.idle();
    await c.expect(700n, 0n, "while the credit has not got through");
    await t.sweep(); await t.sweep();
    await c.expect(START, 0n, "after the credit got through"); await c.over("after the credit got through");
  }],
  ["credit that was written but whose answer was lost is not given twice (credit must be safe to repeat)", async (c) => {
    const real = c.h.game; let failures = 1;
    const game: Game = { debit: real.debit.bind(real), credit: async (...a) => { await real.credit(...a); if (failures-- > 0) throw new Error("test: the answer was lost"); } };
    const t = await c.process({ game });
    await accepted(t.out(P, 300)); await t.idle();
    await accepted(t.in(P, 100)); await t.idle();
    await t.sweep(); await t.sweep();
    await c.expect(800n, 200n, "after the repeated credit"); await c.over("after the repeated credit");
  }],
  ["debit that was written but whose answer was lost is not taken twice (debit must be safe to repeat)", async (c) => {
    const real = c.h.game; let failures = 1;
    const game: Game = { credit: real.credit.bind(real), debit: async (...a) => { const ok = await real.debit(...a); if (failures-- > 0) throw new Error("test: the answer was lost"); return ok; } };
    const t = await c.process({ game });
    const asked = await t.out(P, 300);
    must(asked.ok && asked.pending, "out() must answer that the operation is accepted and pending when the game could not answer the debit");
    await t.sweep(); await t.idle(); await t.sweep();
    await c.expect(700n, 300n, "after the repeated debit"); await c.over("after the repeated debit");
  }],
  ["a transaction signed again for a stale sequence number moves the amount once", async (c) => {
    const t = await c.process();
    c.bank.next("resign");
    await accepted(t.out(P, 300)); await t.idle();
    await c.expect(700n, 300n, "after signing twice"); await c.over("after signing twice");
    must(c.bank.signedTxs.filter((x) => x.included).length === 1, "more than one transaction was included");
    const op = await c.h.store.get(c.ended[0].id);
    must(op && op.earlier.length === 1 && op.earlier[0] === c.bank.signedTxs[0].hash && op.hash === c.bank.signedTxs[1].hash, "the store did not keep the earlier hash beside the present one");
  }],
  ["two processes take requests of different players at the same moment; one teller carries them all out", async (c) => {
    await c.h.fund(P + 1, START);
    const teller = await c.process(), desk = await c.process({ teller: false });
    const asked = await Promise.all([teller.out(P, 300), desk.out(P + 1, 200), desk.out(P, 50), teller.out(P + 1, 60)]);
    must(asked.filter((a) => a.ok).length >= 2, "requests of different players were refused");
    await teller.idle(); await teller.sweep(); await teller.idle(); await teller.sweep();
    await c.over("after both took requests");
    for (const p of [P, P + 1]) must((await c.game(p)) + (await c.wallet(p)) === START, `player ${p}: the money does not add up`);
    must((await c.wallet(P)) >= 300n && (await c.wallet(P + 1)) >= 200n, "an accepted out did not reach the wallet");
    must(c.bank.signedTxs.every((x) => x.included), "a transaction was signed and not included");
  }],
  ["a process that does not sign takes the request; the teller process carries it out", async (c) => {
    const desk = await c.process({ teller: false });
    await accepted(desk.out(P, 300)); await desk.idle();
    await c.expect(700n, 0n, "before the teller looked");
    must(c.bank.signedTxs.length === 0, "a process that is not the teller signed a transaction");
    const teller = await c.process();
    await teller.idle(); await teller.sweep();
    await c.expect(700n, 300n, "after the teller looked"); await c.over("after the teller looked");
  }],
  ["two tellers by mistake: one operation is still sent once", async (c) => {
    const desk = await c.process({ teller: false });
    await accepted(desk.out(P, 300));
    const a = await c.process({ sweepMs: 0 }), b = await c.process({ sweepMs: 0 });
    await Promise.all([a.sweep(), b.sweep()]); await a.idle(); await b.idle();
    await Promise.all([a.sweep(), b.sweep()]);
    await c.expect(700n, 300n, "after both looked"); await c.over("after both looked");
  }],
  ["two processes end the same lost out at the same moment: it is returned once", async (c) => {
    const a = await c.process();
    c.bank.next("lost");
    await accepted(a.out(P, 300)); await a.idle();
    const b = await c.process();
    c.bank.advance(50);
    await Promise.all([a.sweep(), b.sweep()]); await Promise.all([a.sweep(), b.sweep()]);
    await c.expect(START, 0n, "after both ended it"); await c.over("after both ended it");
  }],
  ["an operation nobody signed is given up and returned", async (c) => {
    const desk = await c.process({ teller: false, giveUpSec: -1 });
    await accepted(desk.out(P, 300));
    await desk.sweep();
    await c.expect(START, 0n, "after it was given up"); await c.over("after it was given up");
    const teller = await c.process();
    await teller.idle();
    must(c.bank.signedTxs.length === 0, "a transaction was signed for an operation that was given up");
  }],
  ["fuses: pause, the least and the most, the daily limits, one operation at a time", async (c) => {
    let limits: Record<string, unknown> = { paused: true };
    const t = await c.process({ limits: () => limits });
    await refused(t.out(P, 100), "paused");
    limits = { min: 50, max: 400, perPlayerDay: 500, perDay: 550, perMinute: 100 };
    await refused(t.out(P, 49), "min");
    await refused(t.out(P, 401), "max");
    await refused(t.out(P, 0), "amount");
    await accepted(t.out(P, 400)); await t.idle();
    await refused(t.out(P, 101), "player-day");
    await c.h.fund(P + 1, START);
    await accepted(t.out(P + 1, 150)); await t.idle();
    await refused(t.out(P + 1, 50), "game-day");
    limits = { perMinute: 1 };
    await refused(t.out(P, 1), "rate");
    await c.expect(600n, 400n, "after the fuses"); await c.over("after the fuses");
  }],
  ["a node of another network locks everything: nothing is ended, nothing is returned", async (c) => {
    const t = await c.process();
    c.bank.next("lost");
    await accepted(t.out(P, 300)); await t.idle();
    c.bank.restart("fake-1:BBBB").advance(500);
    const again = await c.process();
    await again.sweep();
    await c.expect(700n, 0n, "on the wrong network");
    must((await c.h.store.open()).length === 1, "the unfinished operation was ended on the wrong network");
    await refused(again.out(P, 10), "locked");
    must((await again.status()).locked, "status() does not say it is locked");
  }],
  ["a network started anew: the owner moves the store and the wallets are minted again", async (c) => {
    const t = await c.process();
    await accepted(t.out(P, 300)); await t.idle();
    await accepted(t.in(P, 50)); await t.idle();
    c.bank.next("hang-lost");
    await accepted(t.out(P, 100));                       // sent and never ended on the old network
    await c.expect(650n, 250n, "on the old network");
    const old = (await c.h.store.identity())!;
    c.bank.restart("fake-1:CCCC");
    const again = await c.process();
    must((await again.status()).locked, "it is not locked after the network was started anew");
    const moved = await again.moveToNewNetwork(old);
    must(moved.players === 1 && moved.amount === 250n, `expected 250 minted again for one player, got ${moved.amount} for ${moved.players}`);
    await c.expect(750n, 250n, "on the new network"); await c.over("on the new network");
    await again.moveToNewNetwork(old);                   // a second call changes nothing
    await c.expect(750n, 250n, "after moving twice");
    await accepted(again.in(P, 250)); await again.idle();
    await c.expect(START, 0n, "after everything came back");
  }],
  ["debit that can not answer yet is asked again later; the operation waits", async (c) => {
    const real = c.h.game; let away = 2;
    const game: Game = { credit: real.credit.bind(real), debit: async (...a) => { if (away-- > 0) throw new Error("test: ask later"); return real.debit(...a); } };
    const t = await c.process({ game });
    const asked = await t.out(P, 300);
    must(asked.ok && asked.pending, "expected an accepted, pending operation");
    await c.expect(START, 0n, "while the game has not answered");
    await refused(t.out(P, 10), "busy");
    await t.sweep(); await t.idle();
    await c.expect(START, 0n, "after the game still could not answer");
    await t.sweep(); await t.idle(); await t.sweep();
    await c.expect(700n, 300n, "after the game answered"); await c.over("after the game answered");
  }],
  ["debit that itself holds the operation, in its own transaction, works the same", async (c) => {
    const real = c.h.game;
    const game: Game = { credit: real.credit.bind(real), debit: async (player, amount, opId) => { const ok = await real.debit(player, amount, opId); if (ok) await c.h.store.hold(opId); return ok; } };
    const t = await c.process({ game });
    await accepted(t.out(P, 300)); await t.idle();
    await refused(t.out(P, 5000), "funds");
    await c.expect(700n, 300n, "after the out"); await c.over("after the out");
  }],
  ["the store ends an operation only as the caller saw it", async (c) => {
    const s = c.h.store, made = await s.create({ kind: "out", player: P, amount: 5n, chain: "x:1" });
    must(typeof made !== "string", "create refused without a guard");
    const id = (made as Op).id;
    must(!(await s.end(id, "undone", true, { state: "held", hash: null })), "ended a new operation as if it were held");
    must(await s.hold(id), "hold failed");
    must(await s.signed(id, "H1", 50, null), "signed failed");
    must(!(await s.end(id, "undone", true, { state: "held", hash: null })), "an operation signed meanwhile was ended by a caller that saw it held");
    must(await s.signed(id, "H2", 60, "H1"), "signing again failed");
    must(!(await s.end(id, "undone", true, { state: "signed", hash: "H1" })), "an answer about the replaced transaction ended the operation");
    must(await s.end(id, "done", false, { state: "signed", hash: "H2" }), "the right ending was refused");
    must(!(await s.end(id, "undone", true, { state: "signed", hash: "H2" })), "ended twice");
  }],
  ["the teller signs at the very moment another process gives the operation up: never both", async (c) => {
    const desk0 = await c.process({ teller: false });
    await accepted(desk0.out(P, 300));
    // The second process reads the operation as held and old; before its ending reaches the store, the teller signs and the
    // transaction lands.
    let once = true;
    const real = c.h.store, stale: Store = Object.create(real);
    stale.open = async (player?: number) => {
      const seen = await real.open(player);
      if (once) {
        once = false;
        c.bank.next("hang-landed");                       // signed and included; the teller has not ended it yet
        await c.process();
        for (let i = 0; i < 200 && (await real.get(seen[0].id))?.state !== "signed"; i++) await new Promise((r) => setTimeout(r, 5));
      }
      return seen;
    };
    const desk = await c.process({ teller: false, giveUpSec: -1, store: stale });
    await desk.sweep(); await desk.sweep();
    await c.expect(700n, 300n, "after the other process tried to give it up");
    const teller = await c.process();
    await teller.sweep();
    await c.expect(700n, 300n, "after the race"); await c.over("after the race");
    must(c.bank.signedTxs.length === 1 && c.bank.signedTxs[0].included, "expected exactly one transaction, included");
  }],
  ["an operation waiting in a live teller's line is not given up; it is when the teller has been gone as long", async (c) => {
    const desk = await c.process({ teller: false, giveUpSec: 0.05 });
    await accepted(desk.out(P, 300));
    await new Promise((r) => setTimeout(r, 80));
    await c.h.store.beat();                              // the teller process is alive, only busy
    await desk.sweep();
    await c.expect(700n, 0n, "while the teller is alive");
    must((await c.h.store.open()).length === 1, "an operation in a live teller's line was given up");
    await new Promise((r) => setTimeout(r, 80));
    await desk.sweep();
    await c.expect(START, 0n, "after the teller was gone"); await c.over("after the teller was gone");
  }],
  ["two requests of one player at the same instant: one is taken, the other is busy", async (c) => {
    const a = await c.process(), b = await c.process({ teller: false });
    const asked = await Promise.all([a.out(P, 300), b.out(P, 300), a.out(P, 300), b.out(P, 300)]);
    must(asked.filter((x) => x.ok).length === 1, `expected one accepted request of four, got ${asked.filter((x) => x.ok).length}`);
    must(asked.every((x) => x.ok || x.refusal === "busy"), "the others were not refused as busy");
    await a.idle(); await a.sweep();
    await c.expect(700n, 300n, "after the burst"); await c.over("after the burst");
  }],
  ["the daily limit of the game holds against requests of the same instant", async (c) => {
    const players = [P, P + 1, P + 2, P + 3];
    for (const p of players.slice(1)) await c.h.fund(p, START);
    const a = await c.process({ limits: () => ({ perDay: 500 }) }), b = await c.process({ teller: false, limits: () => ({ perDay: 500 }) });
    const asked = await Promise.all(players.map((p, i) => (i % 2 ? a : b).out(p, 200)));
    must(asked.filter((x) => x.ok).length === 2, `expected two of four outs of 200 within 500 a day, got ${asked.filter((x) => x.ok).length}`);
    must(asked.every((x) => x.ok || x.refusal === "game-day"), "the others were not refused by the daily limit");
    await a.idle(); await a.sweep(); await a.idle(); await a.sweep();
    await c.over("after the burst");
    must(c.bank.supply() === 400n, `expected 400 in the wallets, found ${c.bank.supply()}`);
  }],
  ["moving to a new network that is interrupted half-way is finished by running it again: everyone gets theirs once", async (c) => {
    const players = [P, P + 1, P + 2];
    for (const p of players.slice(1)) await c.h.fund(p, START);
    const t = await c.process();
    for (const p of players) { await accepted(t.out(p, 100 + p)); await t.idle(); }
    const old = (await c.h.store.identity())!;
    c.bank.restart("fake-1:DDDD");
    let reissues = 0;
    const real = c.h.store, breaking: Store = Object.create(real);
    breaking.create = async (o, guard) => { if (o.kind === "reissue" && ++reissues === 2) throw new Error("test: the process stopped here"); return real.create(o, guard); };
    const first = await c.process({ store: breaking });
    let stopped = false;
    try { await first.moveToNewNetwork(old); } catch { stopped = true; }
    must(stopped, "the interruption did not happen");
    must((await real.identity()) === old, "the store was bound to the new network before everything to mint again was written down");
    for (const p of players) must((await c.wallet(p)) === 0n, "something was minted before the store was bound");
    const second = await c.process();
    await second.moveToNewNetwork(old);
    await second.moveToNewNetwork(old);
    for (const p of players) must((await c.wallet(p)) === BigInt(100 + p) && (await c.game(p)) === START - BigInt(100 + p), `player ${p} did not get exactly what was in the wallet`);
    await c.over("after moving");
  }],
  ["a first run on a node that can not prove its network is refused", async (c) => {
    c.bank.restart("fake-1:");
    let refusedToStart = false;
    try { await c.process(); } catch { refusedToStart = true; }
    must(refusedToStart, "the store was bound to a network without the hash of its first block");
    must((await c.h.store.identity()) === null, "the store was bound");
  }],
  ["a node that later can not prove its network is a warning, not a lock", async (c) => {
    const t = await c.process();
    c.bank.restart("fake-1:");
    const s = await t.status();
    must(!s.locked && s.warning, "expected a warning and no lock");
  }],
  ["'it did not happen' is believed only from a node of the right network, asked at that moment", async (c) => {
    const t = await c.process();
    c.bank.next("lost");
    await accepted(t.out(P, 300)); await t.idle();
    // The same process, no restart: the node behind the address becomes another network, where the transaction "never was".
    c.bank.restart("fake-1:EEEE").advance(500);
    await t.sweep(); await t.sweep();
    await c.expect(700n, 0n, "on the wrong network");
    must((await c.h.store.open()).length === 1, "the operation was ended on the word of another network");
  }],
];

/** Runs every scenario. Throws with the list of what failed; resolves with the results when all passed. */
export async function conformance(make: () => Harness | Promise<Harness>, o: { log?: (line: string) => void; only?: RegExp } = {}): Promise<Result[]> {
  const log = o.log ?? ((line: string) => console.log(line));
  const results: Result[] = [];
  for (const [name, run] of scenarios) {
    if (o.only && !o.only.test(name)) continue;
    const c = new Ctx(await make());
    try {
      await c.h.fund(P, START);
      await run(c);
      // The sum is counted once more for every scenario: nothing appeared, nothing vanished.
      const players = [P, P + 1, P + 2, P + 3];
      let total = 0n, funded = 0n;
      for (const p of players) { const g = await c.game(p); total += g + (await c.wallet(p)); funded += p === P || g > 0n || (await c.wallet(p)) > 0n ? START : 0n; }
      const open = await c.h.store.open();
      if (!open.length && total !== funded) throw new Error(`the money does not add up: ${total} in the game and the wallets, ${funded} was put in`);
      results.push({ name, ok: true }); log(`ok    ${name}`);
    } catch (e) {
      const error = String((e as Error)?.message ?? e);
      results.push({ name, ok: false, error }); log(`FAIL  ${name}\n      ${error}`);
    } finally { c.tellers.forEach((t) => t.close()); }
  }
  const failed = results.filter((r) => !r.ok);
  if (failed.length) throw new Error(`kaptra-game conformance: ${failed.length} of ${results.length} scenarios failed:\n${failed.map((f) => `  ${f.name}: ${f.error}`).join("\n")}`);
  log(`kaptra-game conformance: all ${results.length} scenarios passed`);
  return results;
}

/** A game in memory with debit and credit that are safe to repeat: what a real game does with its own database. For trying things out. */
export function memoryGame(): Harness["game"] & { balance(player: number): bigint; fund(player: number, amount: bigint): void } {
  const balances = new Map<number, bigint>(), seen = new Map<string, boolean>();
  const add = (player: number, amount: bigint) => balances.set(player, (balances.get(player) ?? 0n) + amount);
  return {
    balance: (player) => balances.get(player) ?? 0n,
    fund: (player, amount) => void add(player, amount),
    debit(player, amount, opId) {
      const before = seen.get(`debit:${opId}`);
      if (before !== undefined) return before;
      const ok = (balances.get(player) ?? 0n) >= amount;
      if (ok) add(player, -amount);
      seen.set(`debit:${opId}`, ok);
      return ok;
    },
    credit(player, amount, opId) {
      if (seen.has(`credit:${opId}`)) return;
      seen.set(`credit:${opId}`, true);
      add(player, amount);
    },
  };
}
