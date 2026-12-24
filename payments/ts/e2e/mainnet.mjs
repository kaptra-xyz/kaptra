// End to end: two Kaptra networks behind one facilitator, dollar prices, and an
// agent that pays with KUSDT only, no KPTR (scripts/x402-mainnet-e2e.sh starts the networks).
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdtempSync, writeFileSync, rmSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DirectSecp256k1HdWallet } from "@cosmjs/proto-signing";
import { SigningStargateClient, StargateClient } from "@cosmjs/stargate";
import { KUSDC, KUSDT, KaptraPayer, SpendBudget, kaptraPaywall, readSettlement, wrapFetch, HttpFacilitator, HEADER_SIGNATURE } from "../dist/index.js";

const { TEST_RPC, MAIN_RPC, TEST_FUNDER, MAIN_FUNDER, SPONSOR_WORDS } = process.env;
const MAIN = "cosmos:kaptra-mainnet-1", FAC = "http://127.0.0.1:4120";
const step = (s) => console.log(`\n=== ${s}`);
const wallet = async (words) => { const w = words ? await DirectSecp256k1HdWallet.fromMnemonic(words, { prefix: "kptr" }) : await DirectSecp256k1HdWallet.generate(24, { prefix: "kptr" }); return { w, words: w.mnemonic, address: (await w.getAccounts())[0].address }; };
const main = await StargateClient.connect(MAIN_RPC);
const bal = async (a, d) => BigInt((await main.getBalance(a, d)).amount);
const send = async (rpc, words, to, coins) => {
  const f = await wallet(words);
  const c = await SigningStargateClient.connectWithSigner(rpc, f.w);
  const r = await c.sendTokens(f.address, to, coins, { amount: [{ denom: "ukptr", amount: "1000" }], gas: "300000" });
  assert.equal(r.code, 0, r.rawLog); c.disconnect();
};
const shop = await wallet(), poor = await wallet(), cusd = await wallet(), rich = await wallet(), tester = await wallet(), sponsor = await wallet(SPONSOR_WORDS);

step("Funding: agents get dollars and no KPTR, the sponsor gets KPTR");
await send(MAIN_RPC, MAIN_FUNDER, sponsor.address, [{ denom: "ukptr", amount: "20000000" }]);
await send(MAIN_RPC, MAIN_FUNDER, poor.address, [{ denom: KUSDT, amount: "100000" }]);
await send(MAIN_RPC, MAIN_FUNDER, cusd.address, [{ denom: KUSDC, amount: "100000" }]);
await send(MAIN_RPC, MAIN_FUNDER, rich.address, [{ denom: KUSDT, amount: "100000" }, { denom: "ukptr", amount: "1000000" }]);
await send(TEST_RPC, TEST_FUNDER, tester.address, [{ denom: "ukptr", amount: "1000000" }]);

step("One facilitator, both networks (the CLI, as on the server)");
const dir = mkdtempSync(join(tmpdir(), "x402-main-"));
writeFileSync(join(dir, "words"), sponsor.words);
const fac = spawn("node", [new URL("../dist/facilitator-cli.js", import.meta.url).pathname], { stdio: "inherit", env: { ...process.env, KAPTRA_RPC: TEST_RPC, PORT: "4120", KAPTRA_CLAIMS_DIR: join(dir, "claims"), KAPTRA_MAINNET_RPC: MAIN_RPC, KAPTRA_SPONSOR_MNEMONIC_FILE: join(dir, "words"), KAPTRA_SPONSOR_STATE: join(dir, "sponsor.json") } });
process.on("exit", () => { fac.kill(); rmSync(dir, { recursive: true, force: true }); });
for (let i = 0; i < 40 && !(await fetch(`${FAC}/health`).catch(() => null)); i++) await new Promise((r) => setTimeout(r, 250));
const sup = await new HttpFacilitator(FAC).supported();
console.log(sup.kinds.map((k) => `  ${k.network} ${JSON.stringify(k.extra.feeGranter ?? "")}`).join("\n"));
assert.notEqual(sup.kinds[0].network, MAIN, "the test network stays first: paywalls without a network keep using it");
assert.equal(sup.kinds[1].network, MAIN);
assert.equal(sup.kinds[1].extra.feeGranter, sponsor.address);

const shopServer = (price, port) => {
  const pw = kaptraPaywall({ payTo: shop.address, price, facilitator: FAC });
  return createServer((q, s) => pw(q, s, (e) => { s.statusCode = e ? 500 : 200; s.end(e ? String(e) : JSON.stringify(q.kaptraPayment)); })).listen(port);
};
const servers = [shopServer({ usd: "0.01" }, 4121), shopServer({ kptr: "0.05" }, 4122)];
const USD = "http://127.0.0.1:4121/", KPTR = "http://127.0.0.1:4122/";

step("A dollar price is offered in KUSDT and KUSDC on the main network");
const pr = await (await fetch(USD)).json();
assert.deepEqual(pr.accepts.map((a) => [a.network, a.asset, a.amount]), [[MAIN, KUSDT, "10000"], [MAIN, KUSDC, "10000"]]);

step("An agent with 0 KPTR pays in KUSDT; the seller gets 99%");
let sent;
const spy = (i, n) => { const h = new Headers(n?.headers).get(HEADER_SIGNATURE); if (h) sent = h; return fetch(i, n); };
const p1 = await KaptraPayer.connect({ rpc: MAIN_RPC, mnemonic: poor.words, budget: new SpendBudget({ perPayment: 10_000n, daily: 40_000n }) });
const buy = wrapFetch(spy, p1, { maxUsd: "0.01" });
let t = Date.now();
const r1 = await buy(USD); const b1 = await r1.text();
assert.equal(r1.status, 200, b1); console.log(`  ${readSettlement(r1).transaction} in ${Date.now() - t} ms (with the first gas allowance)`);
assert.equal(await bal(shop.address, KUSDT), 9900n);
assert.equal(await bal(poor.address, KUSDT), 90000n);
assert.equal(await bal(poor.address, "ukptr"), 0n);
t = Date.now();
const r2 = await buy(USD); assert.equal(r2.status, 200, await r2.text()); console.log(`  second payment ${Date.now() - t} ms`);

step("The same payment sent again is not served");
assert.equal((await fetch(USD, { headers: { [HEADER_SIGNATURE]: sent } })).status, 402);

step("An agent with only KUSDC pays with it, without choosing anything");
const p2 = await KaptraPayer.connect({ rpc: MAIN_RPC, mnemonic: cusd.words });
const r3 = await wrapFetch(fetch, p2, { maxUsd: "0.02" })(USD);
assert.equal(r3.status, 200, await r3.text());
assert.equal(await bal(shop.address, KUSDC), 9900n);

step("A service that fails gets no money, and the same payment is still good once it works");
let broken = true;
const flakyPw = kaptraPaywall({ payTo: shop.address, price: { usd: "0.01" }, facilitator: FAC });
servers.push(createServer((q, s) => flakyPw(q, s, () => { s.statusCode = broken ? 422 : 200; s.end(broken ? "bad request" : "fine"); })).listen(4134));
const c0 = await bal(cusd.address, KUSDC);
let flakySent;
const rf = await wrapFetch((i, n) => { flakySent = new Headers(n?.headers).get(HEADER_SIGNATURE) ?? flakySent; return fetch(i, n); }, p2, { maxUsd: "0.02" })("http://127.0.0.1:4134/");
assert.deepEqual([rf.status, await rf.text(), readSettlement(rf).errorReason], [422, "bad request", "not_charged"]);
await new Promise((r) => setTimeout(r, 3000));
assert.equal(await bal(cusd.address, KUSDC), c0);
broken = false;
const rg = await fetch("http://127.0.0.1:4134/", { headers: { [HEADER_SIGNATURE]: flakySent } });
assert.deepEqual([rg.status, await rg.text(), readSettlement(rg).success], [200, "fine", true]);
assert.equal(await bal(cusd.address, KUSDC), c0 - 10_000n);

step("An agent with KPTR pays its own gas; the sponsor is not used");
const s0 = await bal(sponsor.address, "ukptr");
const p3 = await KaptraPayer.connect({ rpc: MAIN_RPC, mnemonic: rich.words });
assert.equal((await wrapFetch(fetch, p3, { maxUsd: "0.02" })(USD)).status, 200);
assert.equal(await bal(sponsor.address, "ukptr"), s0);
assert.ok((await bal(rich.address, "ukptr")) < 1_000_000n);

step("The local budget and the price cap stop the agent");
await assert.rejects(wrapFetch(fetch, p1, { maxUsd: "0.009" })(USD), /above the limit/);
assert.equal((await buy(USD)).status, 200); assert.equal((await buy(USD)).status, 200);
await assert.rejects(buy(USD), /daily limit/);

step("An old paywall without a network still sells for test KPTR on the first network");
const pt = await KaptraPayer.connect({ rpc: TEST_RPC, mnemonic: tester.words });
const rt = await wrapFetch(fetch, pt, { maxAmount: { ukptr: "50000" } })(KPTR);
const bt = await rt.json(); assert.equal(rt.status, 200); assert.equal(bt.network, sup.kinds[0].network);
await assert.rejects(wrapFetch(fetch, pt, { maxUsd: "1" })(USD), /no option for/, "test money can't buy a dollar service");

step("Totals per network");
const m = await (await fetch(`${FAC}/merchant/${shop.address}?network=${MAIN}`)).json();
const l = await (await fetch(`${FAC}/merchant/${shop.address}/payments?network=${MAIN}`)).json();
const d = await (await fetch(`${FAC}/merchant/${shop.address}`)).json();
assert.equal(Number(m.payments), 7); assert.equal(l.length, 7); assert.equal(Number(d.payments), 1);
assert.equal((await fetch(`${FAC}/merchant/${shop.address}?network=cosmos:nope`)).status, 404);
console.log(`  main: ${m.payments}, test: ${d.payments}; the sponsor spent ${20_000_000n - (await bal(sponsor.address, "ukptr"))}ukptr in all`);

step("An agent spends its owner's dollars within an on-chain limit; the owner has next to no KPTR");
const { KaptraOwner } = await import("../../../agents/ts/dist/client.js");
const boss = await wallet(), helper = await wallet();
await send(MAIN_RPC, MAIN_FUNDER, boss.address, [{ denom: KUSDT, amount: "100000" }, { denom: "ukptr", amount: "3000" }]);
const ow = await KaptraOwner.connect({ rpc: MAIN_RPC, mnemonic: boss.words });
await ow.grantAgent(helper.address, { otherLimits: [{ denom: KUSDT, perPayment: "10000", daily: "10000" }] });
await send(MAIN_RPC, MAIN_FUNDER, helper.address, [{ denom: "ukptr", amount: "1" }]); // the key's account must exist on chain
const p5 = await KaptraPayer.connect({ rpc: MAIN_RPC, mnemonic: helper.words, owner: boss.address });
const r5 = await wrapFetch(fetch, p5, { maxUsd: "0.01" })(USD); const b5 = await r5.text();
assert.equal(r5.status, 200, b5); assert.equal(JSON.parse(b5).payer, boss.address);
await assert.rejects(wrapFetch(fetch, p5, { maxUsd: "0.01" })(USD), /limit/);

step("The MCP wallet on the main network pays with its own dollars");
const { Client } = await import(new URL("../../../agents/ts/node_modules/@modelcontextprotocol/sdk/dist/esm/client/index.js", import.meta.url));
const { StdioClientTransport } = await import(new URL("../../../agents/ts/node_modules/@modelcontextprotocol/sdk/dist/esm/client/stdio.js", import.meta.url));
const mcp = new Client({ name: "e2e", version: "1" });
await mcp.connect(new StdioClientTransport({ command: "node", args: [new URL("../../../agents/ts/dist/mcp.js", import.meta.url).pathname], env: { ...process.env, KAPTRA_NETWORK: "mainnet", KAPTRA_RPC: MAIN_RPC, KAPTRA_AGENT_MNEMONIC_FILE: join(dir, "agent-words"), KAPTRA_DAILY_USD: "0.02" } }));
const ask = async (name, args = {}) => { const r = await mcp.callTool({ name, arguments: args }); return { err: r.isError, t: r.content[0].text, j: r.isError ? undefined : JSON.parse(r.content[0].text) }; };
const i0 = (await ask("kaptra_wallet_info")).j; assert.equal(i0.left_today, "$0.02");
await send(MAIN_RPC, MAIN_FUNDER, i0.agent, [{ denom: KUSDC, amount: "50000" }]);
const m1 = await ask("kaptra_fetch_paid", { url: USD }); assert.ok(!m1.err, m1.t);
assert.deepEqual([m1.j.status, m1.j.payment.price, m1.j.payment.ok], [200, "0.01 KUSDC", true]);
assert.ok((await ask("kaptra_fetch_paid", { url: USD, max_usd: "0.001" })).err);
assert.equal((await ask("kaptra_fetch_paid", { url: USD })).j.status, 200);
assert.match((await ask("kaptra_fetch_paid", { url: USD })).t, /daily limit/);
await mcp.close();

step("The demo API sells its report for real dollars next to the test one");
const env4 = { ...process.env, KAPTRA_RPC: TEST_RPC, KAPTRA_MAINNET_RPC: MAIN_RPC, KAPTRA_FACILITATOR: FAC, DEMO_LISTEN: "127.0.0.1:4123", DEMO_MAINNET_SELLER: shop.address, DEMO_OWNER_MNEMONIC: tester.words, DEMO_AGENT_MNEMONIC: helper.words, DEMO_SELLER_MNEMONIC: shop.words };
const demo = spawn("node", [new URL("../../../agents/ts/demo/server.mjs", import.meta.url).pathname], { env: env4, stdio: "ignore" });
process.on("exit", () => demo.kill());
for (let i = 0; i < 60 && !(await fetch("http://127.0.0.1:4123/demo/health").catch(() => null)); i++) await new Promise((r) => setTimeout(r, 250));
const r6 = await wrapFetch(fetch, p2, { maxUsd: "0.01" })("http://127.0.0.1:4123/demo/api/mainnet-report"); const b6 = await r6.json();
assert.equal(r6.status, 200); assert.equal(b6.network, "kaptra-mainnet-1");
assert.equal((await (await fetch("http://127.0.0.1:4123/demo/api/report")).json()).accepts[0].network, sup.kinds[0].network);

if (process.env.OLD_PAY) { // a folder with the published kaptra-pay 0.2.0 in node_modules
  step("Today's published kaptra-pay 0.2.0 already sells and pays in dollars on the main network, without KPTR");
  const old = await import(`${process.env.OLD_PAY}/node_modules/kaptra-pay/dist/index.js`);
  const pw = old.kaptraPaywall({ payTo: shop.address, network: MAIN, price: { amount: "10000", asset: KUSDT }, facilitator: FAC });
  servers.push(createServer((q, s) => pw(q, s, (e) => { s.statusCode = e ? 500 : 200; s.end(String(e ?? "sold")); })).listen(4124));
  const po = await old.KaptraPayer.connect({ rpc: MAIN_RPC, mnemonic: poor.words, feeGranter: sponsor.address });
  const ro = await old.wrapFetch(fetch, po, { maxAmount: { [KUSDT]: "10000" } })("http://127.0.0.1:4124/");
  assert.equal(await ro.text(), "sold"); assert.equal(await bal(poor.address, "ukptr"), 0n);
}
for (const s of servers) s.close();
console.log("\nx402 mainnet e2e: all checks passed");
process.exit(0);
