// End-to-end check on a running localnet:
//   ./scripts/localnet.sh start 2 && node games/ts/e2e/localnet.mjs
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { GameBank, newGameMnemonic } from "../dist/index.js";

const rpc = process.env.KAPTRA_RPC ?? "http://127.0.0.1:26657";
const home = process.env.KAPTRA_HOME ?? `${process.env.HOME}/.kaptra-localnet/node0`;
const bin = process.env.KAPTRAD ?? "kaptrad";
const kaptrad = (...a) => execFileSync(bin, [...a, "--home", home, "--keyring-backend", "test"], { encoding: "utf8" }).trim();
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const step = (s) => console.log(`\n=== ${s}`);

const mnemonic = newGameMnemonic();
const currency = { subdenom: "gold", name: "E2E Game Gold", symbol: "E2EGLD" + Date.now().toString(36).slice(-4).toUpperCase() };
const bank = await GameBank.connect({ rpc, mnemonic, currency, playerGasAllowance: "2000" });
console.log(`game ${bank.address}\ncoin ${bank.denom}`);

step("Treasury gives the game 150 KPTR (100 for the currency, the rest for fees)");
kaptrad("tx", "bank", "send", "treasury", bank.address, "150000000ukptr", "--chain-id", process.env.CHAIN_ID ?? "kaptra-local-1", "--gas-prices", "0.0025ukptr", "-y");
await sleep(5000);
assert.equal(await bank.gas(), 150000000n);

step("The game creates its currency once");
assert.equal(await bank.exists(), false);
assert.equal(await bank.ready(), bank.denom);
assert.equal(await bank.exists(), true);
assert.equal(await bank.ready(), bank.denom);
assert.ok((await bank.gas()) < 50000000n, "the creation fee was charged");

step("Player 42 takes 500 out of the game; the hash is known before the transaction is sent");
const p42 = await bank.walletOf(42);
assert.match(p42, /^kptr1/);
assert.equal(await bank.walletOf(42), p42);
assert.notEqual(await bank.walletOf(43), p42);
let saved;
const out = await bank.payout(42, 500, { ref: "out:1", onSigned: (hash, lastHeight) => { saved = { hash, lastHeight }; } });
assert.equal(saved.hash, out.hash);
assert.equal(await bank.outcome(saved.hash, saved.lastHeight), "done");
assert.equal(await bank.balanceOf(42), 500n);
console.log(`  ${p42} has 500, tx ${out.hash}`);

step("Player 42 brings 200 back (burned from the player's wallet, the game pays the fee)");
const gasBefore = await bank.gas();
await bank.charge(42, 200, { ref: "in:1" });
assert.equal(await bank.balanceOf(42), 300n);
assert.ok((await bank.gas()) < gasBefore, "the game paid the fee");

step("A player can not bring back more than there is, and an empty wallet can not pay");
await assert.rejects(bank.charge(42, 301), /insufficient/i);
await assert.rejects(bank.charge(77, 1), /wallet is empty/);
assert.equal(await bank.balanceOf(42), 300n);

step("Player 42 sends 100 to player 43; several payouts go in one transaction");
await bank.send(42, 43, 100, { ref: "gift" });
assert.equal(await bank.balanceOf(43), 100n);
await bank.payoutMany([{ to: 43, amount: 5 }, { to: 44, amount: 7 }, { to: 42, amount: 1 }]);
assert.deepEqual([await bank.balanceOf(42), await bank.balanceOf(43), await bank.balanceOf(44)], [201n, 105n, 7n]);

step("Payouts asked at the same moment do not collide");
await Promise.all([1, 2, 3].map((i) => bank.payout(50 + i, 10)));
assert.deepEqual(await Promise.all([51, 52, 53].map((i) => bank.balanceOf(i))), [10n, 10n, 10n]);

step("A spent fee allowance (2000 ukptr here) is renewed without the player noticing");
for (let i = 0; i < 6; i++) await bank.charge(42, 1);
assert.equal(await bank.balanceOf(42), 195n);

step("The same words give the same game and the same wallets; only the game can mint");
const again = await GameBank.connect({ rpc, mnemonic, currency });
assert.equal(again.address, bank.address);
assert.equal(await again.walletOf(42), p42);
assert.equal(await again.balanceOf(42), 195n);
const stranger = await GameBank.connect({ rpc, mnemonic: newGameMnemonic(), currency });
assert.equal(await stranger.outcome("AB".repeat(32), 1), "expired");
kaptrad("tx", "bank", "send", "treasury", stranger.address, "1000000ukptr", "--chain-id", process.env.CHAIN_ID ?? "kaptra-local-1", "--gas-prices", "0.0025ukptr", "-y");
await sleep(5000);
const { MsgMintCodec } = await import("../dist/index.js");
await assert.rejects(stranger["submit"](stranger["game"], [{ typeUrl: MsgMintCodec.typeUrl, value: { sender: stranger.address, amount: { denom: bank.denom, amount: "1" }, mintToAddress: stranger.address } }], {}), /unauthorized|admin/i);

step("The node says which network it is; a restarted network would have another first block");
const identity = await bank.identity();
assert.match(identity, /^[a-z0-9-]+:[0-9A-F]{64}$/);
assert.equal(await again.identity(), identity);

step("Two processes with the game's key pay out at the same moment: the stale sequence number is signed again, nothing is lost");
const signedTwice = [];
await Promise.all([
  bank.payout(61, 10, { onSigned: (h, l, replaces) => { if (replaces) signedTwice.push(replaces); } }),
  again.payout(62, 10, { onSigned: (h, l, replaces) => { if (replaces) signedTwice.push(replaces); } }),
  bank.payout(63, 10),
  again.payout(64, 10),
]);
assert.deepEqual(await Promise.all([61, 62, 63, 64].map((i) => bank.balanceOf(i))), [10n, 10n, 10n, 10n]);
console.log(`  signed again ${signedTwice.length} time(s)`);

step("The teller moves money between a game's balance and the wallet and counts it");
const { Teller, MemoryStore } = await import("../dist/teller.js");
const { memoryGame } = await import("../dist/conformance.js");
const game = memoryGame(), ended = [];
game.fund(90, 1000n);
const teller = await Teller.open({ bank, store: new MemoryStore(), game, teller: true, sweepMs: 0, limits: () => ({ max: 500, perPlayerDay: 600 }), onEnd: (op) => ended.push(op) });
assert.equal((await teller.out(90, 501)).refusal, "max");
assert.equal((await teller.out(90, 300)).ok, true);
await teller.idle();
assert.deepEqual([game.balance(90), await bank.balanceOf(90)], [700n, 300n]);
assert.equal((await teller.out(90, 301)).refusal, "player-day");
assert.equal((await teller.in(90, 301)).refusal, "wallet");
assert.equal((await teller.in(90, 100)).ok, true);
await teller.idle();
assert.deepEqual([game.balance(90), await bank.balanceOf(90)], [800n, 200n]);
assert.deepEqual(ended.map((op) => `${op.kind}:${op.state}`), ["out:done", "in:done"]);
const status = await teller.status();
assert.equal(status.connected, true); assert.equal(status.locked, null); assert.equal(status.chain, identity); assert.equal(status.open, 0);
assert.ok(status.gas > 0n && status.height > 0);
console.log(`  status: height ${status.height}, ${status.gas} ukptr left for fees`);
teller.close();

step("A second secret for the players' wallets: the same game, other wallets");
const split = await GameBank.connect({ rpc, mnemonic, playersMnemonic: newGameMnemonic(), currency });
assert.equal(split.address, bank.address);
assert.notEqual(await split.walletOf(42), p42);
await assert.rejects(GameBank.connect({ rpc, mnemonic: "apple banana secretword", currency }), (e) => !/secretword/.test(e.message) && /not valid secret words/.test(e.message));

step("A currency with a ceiling: the network refuses to mint above it");
const capped = await GameBank.connect({ rpc, mnemonic: newGameMnemonic(), currency: { subdenom: "cap", name: "E2E Capped", symbol: "E2ECAP" + Date.now().toString(36).slice(-4).toUpperCase(), maxSupply: 1000 } });
kaptrad("tx", "bank", "send", "treasury", capped.address, "120000000ukptr", "--chain-id", process.env.CHAIN_ID ?? "kaptra-local-1", "--gas-prices", "0.0025ukptr", "-y");
await sleep(5000);
await capped.ready();
await capped.payout(1, 900);
await assert.rejects(capped.payout(1, 101));
await capped.payout(1, 100);
assert.equal(await capped.balanceOf(1), 1000n);

step("A process without the secret sees the same wallets and balances and can not move a coin");
const { WatchBank } = await import("../dist/index.js");
const watch = await WatchBank.connect({ rpc, watchKey: bank.watchKey });
assert.equal(watch.address, bank.address); assert.equal(watch.denom, bank.denom);
assert.equal(await watch.walletOf(42), p42);
assert.equal(await watch.balanceOf(42), await bank.balanceOf(42));
assert.equal(await watch.identity(), identity);
assert.equal(await watch.gas(), await bank.gas());
await assert.rejects(watch.payout(42, 1), /only watches/);
const desk = await Teller.open({ bank: watch, store: new MemoryStore(), game, teller: false, sweepMs: 0 });
assert.equal((await desk.wallet(90)).balance, 200n);
desk.close();

for (const b of [bank, again, stranger, split, capped, watch]) b.disconnect();
console.log("\nALL OK");
