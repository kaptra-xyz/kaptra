// End-to-end test of x402 payments in USDC on an Arc-like local chain:
// facilitator (EIP-3009 settle), paywall offering Arc, agent with a budget.
//   cd payments/ts && npm run build && npm i --no-save ganache@7 solc@0.8.28 && node e2e/arc/local.mjs
// Nothing touches Arc itself; the local chain uses Arc testnet's chain id.
import assert from "node:assert/strict";
import { readFileSync, mkdtempSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import ganache from "ganache";
import solc from "solc";
import { createPublicClient, createWalletClient, defineChain, http } from "viem";
import { privateKeyToAccount, generatePrivateKey } from "viem/accounts";
import {
  EvmFacilitator, EvmLedger, EvmPayer, SpendBudget, FileClaimStore, kaptraPaywall, wrapFetch, readSettlement, PaymentRefused,
  serveFacilitator, HttpFacilitator, usdcToUnits, BudgetExceeded,
} from "../../dist/index.js";

const here = dirname(fileURLToPath(import.meta.url));
const CHAIN_ID = 5042002, NETWORK = `eip155:${CHAIN_ID}`, PORT = 18545;
const keys = { deployer: generatePrivateKey(), gas: generatePrivateKey(), agent: generatePrivateKey(), seller: generatePrivateKey() };
const acct = Object.fromEntries(Object.entries(keys).map(([k, v]) => [k, privateKeyToAccount(v)]));

const node = ganache.server({
  logging: { quiet: true }, chain: { chainId: CHAIN_ID, hardfork: "shanghai" },
  wallet: { accounts: [keys.deployer, keys.gas].map((secretKey) => ({ secretKey, balance: "0x56BC75E2D63100000" })) },
});
await new Promise((ok, no) => node.listen(PORT, (e) => (e ? no(e) : ok())));
const rpc = `http://127.0.0.1:${PORT}`;
const chain = defineChain({ id: CHAIN_ID, name: "local-arc", nativeCurrency: { name: "USDC", symbol: "USDC", decimals: 18 }, rpcUrls: { default: { http: [rpc] } } });
const pub = createPublicClient({ chain, transport: http(rpc) });
const dep = createWalletClient({ chain, transport: http(rpc), account: acct.deployer });

// compile and deploy the mock USDC
const src = readFileSync(join(here, "MockUSDC.sol"), "utf8");
const out = JSON.parse(solc.compile(JSON.stringify({
  language: "Solidity", sources: { "MockUSDC.sol": { content: src } },
  settings: { evmVersion: "shanghai", outputSelection: { "*": { "*": ["abi", "evm.bytecode.object"] } } },
})));
if (out.errors?.some((e) => e.severity === "error")) throw new Error(JSON.stringify(out.errors));
const c = out.contracts["MockUSDC.sol"].MockUSDC;
const hash = await dep.deployContract({ abi: c.abi, bytecode: "0x" + c.evm.bytecode.object });
const usdc = (await pub.waitForTransactionReceipt({ hash })).contractAddress;
await pub.waitForTransactionReceipt({ hash: await dep.writeContract({ address: usdc, abi: c.abi, functionName: "mint", args: [acct.agent.address, 5_000_000n] }) });
const bal = (a) => pub.readContract({ address: usdc, abi: c.abi, functionName: "balanceOf", args: [a] });

// the facilitator: Arc only here (a stub stands in for Kaptra's)
const dir = mkdtempSync(join(tmpdir(), "arc-e2e-"));
const claims = new FileClaimStore(join(dir, "claims"));
const arc = await new EvmFacilitator({ network: NETWORK, rpc, privateKey: keys.gas, assets: [usdc], claims, ledger: new EvmLedger(join(dir, "arc.jsonl")), chain }).init();
const kaptraStub = { network: "cosmos:kaptra-testnet-1", supported: async () => ({ kinds: [], extensions: [], signers: {} }), feeBps: async () => 100 };
const facSrv = await serveFacilitator(kaptraStub, 0, "127.0.0.1", [arc]);
const facUrl = `http://127.0.0.1:${facSrv.address().port}`;
const sup = await (await fetch(facUrl + "/supported")).json();
assert.equal(sup.kinds[0].network, NETWORK);
assert.equal(sup.kinds[0].extra.assets[0].name, "USDC");

// a seller that takes 0.01 USDC on Arc
const paywall = kaptraPaywall({ facilitator: facUrl, evm: [{ payTo: acct.seller.address, usdc: "0.01", network: NETWORK }], serviceName: "demo" });
const seller = createServer((req, res) => paywall(req, res, (err) => {
  if (err) { res.statusCode = 500; return res.end(String(err)); }
  res.setHeader("content-type", "application/json"); res.end(JSON.stringify({ answer: 42, paidBy: req.kaptraPayment.payer }));
}));
await new Promise((ok) => seller.listen(0, "127.0.0.1", ok));
const api = `http://127.0.0.1:${seller.address().port}/answer`;

// 1) without payment: 402 with an Arc offer
const r402 = await fetch(api);
assert.equal(r402.status, 402);
const pr = await r402.json();
assert.equal(pr.accepts.length, 1);
assert.equal(pr.accepts[0].network, NETWORK);
assert.equal(pr.accepts[0].amount, "10000");
assert.deepEqual([pr.accepts[0].extra.name, pr.accepts[0].extra.version], ["USDC", "2"]);

// 2) the agent pays within its budget (0.05 per payment, 0.025 a day)
const budget = new SpendBudget({ perPayment: BigInt(usdcToUnits("0.05")), daily: BigInt(usdcToUnits("0.025")) }, join(dir, "budget.json"));
const payer = new EvmPayer({ privateKey: keys.agent, network: NETWORK, rpc, budget });
const fetchPaid = wrapFetch(fetch, payer, { maxAmount: { [usdc]: "1000000" } });
const r1 = await fetchPaid(api);
assert.equal(r1.status, 200, await r1.clone().text());
const s1 = readSettlement(r1);
assert.ok(s1.success && /^0x[0-9a-f]{64}$/.test(s1.transaction), JSON.stringify(s1));
assert.equal((await r1.json()).paidBy.toLowerCase(), acct.agent.address.toLowerCase());
assert.equal(await bal(acct.seller.address), 10_000n);
assert.equal(await bal(acct.agent.address), 4_990_000n);
console.log("paid 0.01 USDC, tx", s1.transaction);

// 3) the same signed payment again is not served twice
const pr2 = await (await fetch(api)).json();
const p2 = await payer.createPayment(pr2.accepts[0], pr2.resource);
const hdr = Buffer.from(JSON.stringify(p2)).toString("base64");
const [a, b] = await Promise.all([fetch(api, { headers: { "payment-signature": hdr } }), fetch(api, { headers: { "payment-signature": hdr } })]);
assert.deepEqual([a.status, b.status].sort(), [200, 402]);
const again = await fetch(api, { headers: { "payment-signature": hdr } });
assert.equal(again.status, 402);
assert.equal(await bal(acct.seller.address), 20_000n);
console.log("replay refused:", (await again.json()).error);

// 4) the daily budget stops the third payment (0.02 spent, 0.025 a day)
await assert.rejects(fetchPaid(api), (e) => e instanceof BudgetExceeded && /daily limit/.test(e.message));
assert.equal(await bal(acct.seller.address), 20_000n);
// and the per-asset cap of wrapFetch
const capped = wrapFetch(fetch, new EvmPayer({ privateKey: keys.agent, network: NETWORK, rpc }), { maxAmount: { [usdc]: "100" } });
await assert.rejects(capped(api), PaymentRefused);

// 5) a forged authorization (signed by someone else) is refused
const forger = new EvmPayer({ privateKey: generatePrivateKey(), network: NETWORK, rpc });
const pr3 = await (await fetch(api)).json();
const forged = await forger.createPayment(pr3.accepts[0], pr3.resource);
forged.payload.authorization.from = acct.agent.address;
const v = await new HttpFacilitator(facUrl).verify(forged, pr3.accepts[0]);
assert.equal(v.isValid, false);
assert.equal(v.invalidReason, "invalid_exact_evm_payload_signature");

// 6) the ledger: stats and recent payments
const st = await (await fetch(facUrl + "/evm/stats")).json();
assert.equal(st.payments, 2);
assert.equal(st.volume, "20000");
assert.equal(st.payers, 1);
const recent = await (await fetch(facUrl + "/evm/payments?limit=5")).json();
assert.equal(recent.length, 2);
console.log("stats", JSON.stringify(st));

seller.close(); facSrv.close(); await node.close();
console.log("ARC E2E OK");
