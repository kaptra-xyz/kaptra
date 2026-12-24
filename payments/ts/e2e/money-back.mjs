// Money back on a real chain: BIN=/path/to/kaptrad ./scripts/x402-mainnet-e2e.sh money-back.mjs
// A buyer and a refund wallet with dollars and no KPTR; the gas sponsor pays the network fee for both.
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DirectSecp256k1HdWallet } from "@cosmjs/proto-signing";
import { SigningStargateClient, StargateClient } from "@cosmjs/stargate";
import { KUSDT, KaptraPayer, kaptraPaywall, readSettlement, wrapFetch, HEADER_SIGNATURE } from "../dist/index.js";

const { TEST_RPC, MAIN_RPC, MAIN_FUNDER, SPONSOR_WORDS } = process.env;
const FAC = "http://127.0.0.1:4120";
const step = (s) => console.log(`\n=== ${s}`);
const wallet = async (words) => { const w = words ? await DirectSecp256k1HdWallet.fromMnemonic(words, { prefix: "kptr" }) : await DirectSecp256k1HdWallet.generate(24, { prefix: "kptr" }); return { w, words: w.mnemonic, address: (await w.getAccounts())[0].address }; };
const main = await StargateClient.connect(MAIN_RPC);
const bal = async (a, d = KUSDT) => BigInt((await main.getBalance(a, d)).amount);
const send = async (to, coins) => {
  const f = await wallet(MAIN_FUNDER);
  const c = await SigningStargateClient.connectWithSigner(MAIN_RPC, f.w);
  const r = await c.sendTokens(f.address, to, coins, { amount: [{ denom: "ukptr", amount: "1000" }], gas: "300000" });
  assert.equal(r.code, 0, r.rawLog); c.disconnect();
};
const until = async (f, what) => { for (let i = 0; i < 60; i++) { if (await f()) return; await new Promise((r) => setTimeout(r, 500)); } assert.fail(`timed out: ${what}`); };

const shop = await wallet(), till = await wallet(), buyer = await wallet(), sponsor = await wallet(SPONSOR_WORDS);
await send(sponsor.address, [{ denom: "ukptr", amount: "20000000" }]);
await send(buyer.address, [{ denom: KUSDT, amount: "100000" }]);
await send(till.address, [{ denom: KUSDT, amount: "25000" }]);
const dir = mkdtempSync(join(tmpdir(), "money-back-"));
writeFileSync(join(dir, "words"), sponsor.words);
const fac = spawn("node", [new URL("../dist/facilitator-cli.js", import.meta.url).pathname], { stdio: "inherit", env: { ...process.env, KAPTRA_RPC: TEST_RPC, PORT: "4120", KAPTRA_CLAIMS_DIR: join(dir, "claims"), KAPTRA_MAINNET_RPC: MAIN_RPC, KAPTRA_SPONSOR_MNEMONIC_FILE: join(dir, "words"), KAPTRA_SPONSOR_STATE: join(dir, "sponsor.json") } });
process.on("exit", () => { fac.kill(); rmSync(dir, { recursive: true, force: true }); });
for (let i = 0; i < 40 && !(await fetch(`${FAC}/health`).catch(() => null)); i++) await new Promise((r) => setTimeout(r, 250));

const sell = (port, o, handler) => {
  const pw = kaptraPaywall({ payTo: shop.address, price: { usd: "0.01" }, facilitator: FAC, ...o });
  createServer((q, s) => void pw(q, s, (e) => { if (e) { s.statusCode = 500; s.end("failed"); return; } return handler(q, s); })).listen(port);
  return `http://127.0.0.1:${port}/`;
};
const p = await KaptraPayer.connect({ rpc: MAIN_RPC, mnemonic: buyer.words });
const opts = { maxUsd: "0.01", requireMoneyBack: true };

step("Charged after: an empty answer costs nothing");
const empty = sell(4131, { moneyBack: { dir: join(dir, "a") } }, (_q, s) => s.end());
const r1 = await wrapFetch(fetch, p, opts)(empty);
assert.deepEqual([r1.status, readSettlement(r1).errorReason, await bal(buyer.address)], [502, "not_charged", 100_000n]);

step("Charged after: a paid answer lost on the way comes again, without a second payment");
let runs = 0, drop = true;
const good = sell(4132, { moneyBack: { dir: join(dir, "b") } }, (_q, s) => s.end(`answer ${++runs}`));
const lossy = async (i, n) => { const r = await fetch(i, n); if (drop && new Headers(n?.headers).has(HEADER_SIGNATURE)) { drop = false; await r.text(); throw new TypeError("connection lost"); } return r; };
const r2 = await wrapFetch(lossy, p, opts)(good);
assert.deepEqual([r2.status, await r2.text(), runs, await bal(buyer.address)], [200, "answer 1", 1, 90_000n]);

step("Paid first: the service fails, the buyer gets the whole price back; neither side holds KPTR");
let ok = false;
const first = sell(4133, { settle: "before", moneyBack: { dir: join(dir, "c"), refund: { mnemonic: till.words, rpc: MAIN_RPC } } }, async (_q, s) => { if (!ok) throw new Error("the model is down"); s.end("fine"); });
const t = Date.now();
const r3 = await wrapFetch(fetch, p, opts)(first);
assert.equal(r3.status, 500); assert.equal(readSettlement(r3).success, true);
await until(async () => (await bal(buyer.address)) >= 90_000n, "the refund");
console.log(`  back after ${Date.now() - t} ms; the refund wallet paid ${25_000n - (await bal(till.address))} for a price of 10000`);
assert.equal(await bal(buyer.address), 90_000n);
assert.equal(await bal(till.address), 25_000n - 10_101n);
assert.deepEqual([await bal(till.address, "ukptr"), await bal(buyer.address, "ukptr")], [0n, 0n]);
await until(() => readdirSync(join(dir, "c", "refunds")).length === 0, "the list of refunds");

step("Paid first: a good answer stays paid");
ok = true;
const r4 = await wrapFetch(fetch, p, opts)(first);
assert.equal(await r4.text(), "fine");
await new Promise((r) => setTimeout(r, 3000));
assert.equal(await bal(buyer.address), 80_000n);

step("Paid first: with too little in the refund wallet nothing is sold");
ok = false;
await wrapFetch(fetch, p, opts)(first); // the last refund it can pay
await until(async () => (await bal(till.address)) < 10_101n, "the second refund");
await until(async () => (await bal(buyer.address)) === 80_000n, "the second refund arrives");
const r5 = await wrapFetch(fetch, p, opts)(first);
assert.deepEqual([r5.status, readSettlement(r5).errorReason, await bal(buyer.address)], [503, "not_charged", 80_000n]);

console.log("\nmoney back: all good");
process.exit(0);
