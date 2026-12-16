// End-to-end check of x402 payments on a running localnet:
//   ./scripts/localnet.sh start 2 && node payments/ts/e2e/localnet.mjs
// A seller puts a paywall in front of an API; a buyer key and an agent key
// (paying from its owner's budget) get HTTP 402, pay, and get the answer.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createServer } from "node:http";
import { DirectSecp256k1HdWallet } from "@cosmjs/proto-signing";
import {
  KaptraFacilitator, serveFacilitator, kaptraPaywall, KaptraPayer, wrapFetch, readSettlement, verifyWebhook,
  HttpFacilitator, HEADER_SIGNATURE,
} from "../dist/index.js";

const rpc = process.env.KAPTRA_RPC ?? "http://127.0.0.1:26657";
const home = process.env.KAPTRA_HOME ?? `${process.env.HOME}/.kaptra-localnet/node0`;
const chainId = process.env.KAPTRA_CHAIN_ID ?? "kaptra-local-1";
const kaptrad = (...a) => execFileSync("kaptrad", [...a, "--home", home, "--keyring-backend", "test"], { encoding: "utf8" }).trim();
const tx = (...a) => kaptrad("tx", ...a, "--chain-id", chainId, "--gas", "auto", "--gas-adjustment", "1.5", "--gas-prices", "0.0025ukptr", "-y");
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const step = (s) => console.log(`\n=== ${s}`);
const newKey = async () => { const w = await DirectSecp256k1HdWallet.generate(24, { prefix: "kptr" }); return { mnemonic: w.mnemonic, address: (await w.getAccounts())[0].address }; };
const balance = (a) => BigInt(JSON.parse(kaptrad("query", "bank", "balance", a, "ukptr", "-o", "json")).balance.amount);

const buyer = await newKey(), agent = await newKey();
// PY_SELLER=<kptr address>: the Python seller (payments/python/examples/server.py on :4031) was started with this address
const shop = process.env.PY_SELLER ? { address: process.env.PY_SELLER } : await newKey();
const ownerName = `x402-owner-${Date.now()}`;
const owner = JSON.parse(kaptrad("keys", "add", ownerName, "--output", "json"));
console.log(`buyer ${buyer.address}\nagent ${agent.address} (owner ${owner.address})\nshop  ${shop.address}`);

step("Treasury funds the buyer and the owner with 100 KPTR each");
tx("bank", "multi-send", "treasury", buyer.address, owner.address, "100000000ukptr");
await sleep(4000);

step("Facilitator on :4020 and a seller API with a 0.5 KPTR paywall on :4021");
const fac = await KaptraFacilitator.connect(rpc);
const facServer = await serveFacilitator(fac, 4020);
const sup = await new HttpFacilitator("http://127.0.0.1:4020").supported();
console.log("  supported:", JSON.stringify(sup.kinds));
assert.equal(sup.kinds[0].extra.feeBps, 100);

const hooks = [];
const hookServer = createServer(async (req, res) => {
  let b = ""; for await (const c of req) b += c;
  hooks.push({ ok: verifyWebhook("whsec_test", req.headers["kaptra-signature"], b), body: JSON.parse(b) });
  res.end("ok");
}).listen(4022);

const paywall = kaptraPaywall({
  payTo: shop.address, price: { kptr: "0.5" }, facilitator: "http://127.0.0.1:4020",
  description: "One answer from the demo AI", serviceName: "demo-ai",
  webhook: { url: "http://127.0.0.1:4022/hook", secret: "whsec_test" },
});
const api = createServer((req, res) => paywall(req, res, (err) => {
  if (err) { res.statusCode = 500; return res.end(String(err)); }
  res.setHeader("content-type", "application/json");
  res.end(JSON.stringify({ answer: 42, paidBy: req.kaptraPayment.payer }));
})).listen(4021);
await sleep(200);

step("Without payment the API answers 402 with the price");
const r402 = await fetch("http://127.0.0.1:4021/answer");
assert.equal(r402.status, 402);
const pr = await r402.json();
console.log("  ", JSON.stringify(pr.accepts[0]));
assert.equal(pr.accepts[0].amount, "500000");
assert.equal(pr.accepts[0].network, `cosmos:${chainId}`);

step("Buyer pays from its own account");
const shop0 = balance(shop.address);
const buyerPayer = await KaptraPayer.connect({ rpc, mnemonic: buyer.mnemonic });
let lastPayload;
const spy = (input, init) => { const h = new Headers(init?.headers); if (h.get(HEADER_SIGNATURE)) lastPayload = h.get(HEADER_SIGNATURE); return fetch(input, init); };
const buyerFetch = wrapFetch(spy, buyerPayer, { maxAmount: { ukptr: "1000000" } });
const r1 = await buyerFetch("http://127.0.0.1:4021/answer");
const j1 = await r1.json();
const s1 = readSettlement(r1);
console.log(`  ${r1.status} ${JSON.stringify(j1)} tx ${s1.transaction}`);
assert.equal(r1.status, 200);
assert.equal(j1.paidBy, buyer.address);
assert.equal(balance(shop.address) - shop0, 495000n, "shop gets 99%");

step("Replaying the same payment is refused");
const replay = await fetch("http://127.0.0.1:4021/answer", { headers: { [HEADER_SIGNATURE]: lastPayload } });
const rj = await replay.json();
console.log(`  ${replay.status} ${rj.error.slice(0, 120)}`);
assert.equal(replay.status, 402);
assert.match(rj.error, /^invalid_exact_cosmos_settlement_claimed/, "a new request with an old payment gets a new settlement id: the claim refuses it");

if (process.env.PY_SELLER) {
  // the Python middleware (payments/python/examples/server.py) on :4031, same facilitator and shop
  step("Buyer pays the Python seller");
  const py = await wrapFetch(fetch, buyerPayer, { maxAmount: { ukptr: "1000000" } })("http://127.0.0.1:4031/answer");
  const pj = await py.json();
  console.log(`  ${py.status} ${JSON.stringify(pj)}`);
  assert.equal(py.status, 200);
  assert.equal(pj.paidBy, buyer.address);
  assert.ok(readSettlement(py).success);
}

step("A price above the buyer's limit is not paid");
await assert.rejects(wrapFetch(fetch, buyerPayer, { maxAmount: { ukptr: "100000" } })("http://127.0.0.1:4021/answer"), /above the limit/);
console.log("  refused before paying");

step("Owner gives the agent 1 KPTR a day, only for this shop, and pays its gas");
tx("agent", "grant", agent.address, "--daily-limit", "1000000ukptr", "--allowed-recipients", shop.address, "--from", ownerName);
await sleep(4000);
tx("feegrant", "grant", owner.address, agent.address, "--spend-limit", "1000000ukptr", "--from", ownerName);
await sleep(4000);

step("Agent (no money of its own) pays from the owner's budget");
const agentPayer = await KaptraPayer.connect({ rpc, mnemonic: agent.mnemonic, owner: owner.address });
const agentFetch = wrapFetch(fetch, agentPayer, { maxAmount: { ukptr: "1000000" } });
const owner0 = balance(owner.address);
const r2 = await agentFetch("http://127.0.0.1:4021/answer");
const j2 = await r2.json();
console.log(`  ${r2.status} ${JSON.stringify(j2)}`);
assert.equal(r2.status, 200);
assert.equal(j2.paidBy, owner.address);
const spent = owner0 - balance(owner.address);
console.log(`  owner paid ${spent}ukptr: the price 500000 plus gas through the fee grant`);
assert.ok(spent >= 500000n && spent < 510000n);
assert.equal(balance(agent.address), 0n);

step("Second agent payment fits (1 KPTR a day), the third one is over budget");
assert.equal((await agentFetch("http://127.0.0.1:4021/answer")).status, 200);
const r4 = await agentFetch("http://127.0.0.1:4021/answer").catch((e) => e);
console.log(`  ${r4 instanceof Error ? r4.message : r4.status}`);
assert.ok(r4 instanceof Error || r4.status === 402, "over budget must not be served");

step("On-chain receipts, merchant totals and webhooks");
const stats = await fac.merchantStats(shop.address);
console.log(`  payments ${stats.payments}, received ${stats.received[0].amount}ukptr, fees ${stats.fees[0].amount}ukptr`);
const pyPaid = process.env.PY_SELLER ? 1n : 0n;
assert.equal(stats.payments, 3n + pyPaid);
assert.equal(stats.fees[0].amount, String(15000n + pyPaid * 2500n));
const receipt = await (await fetch(`http://127.0.0.1:4020/payment?merchant=${shop.address}&invoiceId=${hooks[0]?.body.data.invoiceId}`)).json();
console.log(`  receipt: ${JSON.stringify(receipt)}`);
await sleep(500);
console.log(`  webhooks: ${hooks.length}, all signed: ${hooks.every((h) => h.ok)}`);
assert.equal(hooks.length, 3);
assert.ok(hooks.every((h) => h.ok && h.body.type === "invoice.paid"));

const list = await (await fetch(`http://127.0.0.1:4020/merchant/${shop.address}/payments`)).json();
console.log(`  dashboard list: ${list.length} payments, newest ${list[0]?.amount} from ${list[0]?.payer}`);
assert.equal(BigInt(list.length), stats.payments);

buyerPayer.disconnect(); fac.disconnect(); agentPayer.disconnect();
for (const s of [facServer, api, hookServer]) s.close();
console.log("\nx402 e2e: all checks passed");
process.exit(0);
