// End-to-end check of the assistant flow on a running single node:
//   ./scripts/single-node.sh  (or localnet)  then  node agents/ts/e2e/assistant.mjs
// A person who never used crypto: the assistant explains, the wallet is created
// "in the browser" (wallet-core, same code as apps/wallet), the assistant
// prepares a payment link, the person confirms it, the assistant sees it paid.
// Then autopay: the person gives a local assistant key a daily budget by link,
// the assistant pays within it, is refused above it, and the person revokes it.
import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { fileURLToPath } from "node:url";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { KaptraAgent, newAgentMnemonic } from "../dist/index.js";
import * as W from "../dist/wallet-core.js";

const rpc = process.env.KAPTRA_RPC ?? "http://127.0.0.1:26657";
const home = process.env.KAPTRA_HOME ?? `${process.env.HOME}/.kaptra-single`;
const chainId = process.env.CHAIN_ID ?? "kaptra-local-1";
const kaptrad = (...a) => execFileSync("kaptrad", [...a, "--home", home, "--keyring-backend", "test"], { encoding: "utf8" }).trim();
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const step = (s) => console.log(`\n=== ${s}`);
const cfg = { rpc };
const PORT = 4031;

step("The assistant helper starts (no keys)");
const srv = spawn(process.execPath, [fileURLToPath(new URL("../dist/assistant.js", import.meta.url))], {
  env: { ...process.env, KAPTRA_RPC: rpc, PORT: String(PORT), KAPTRA_WALLET_URL: "http://localhost:8099/" }, stdio: ["ignore", "inherit", "inherit"],
});
for (let i = 0; i < 50; i++) { try { if ((await fetch(`http://127.0.0.1:${PORT}/health`)).ok) break; } catch {} await sleep(200); }
const mcp = new Client({ name: "e2e-assistant", version: "0" });
await mcp.connect(new StreamableHTTPClientTransport(new URL(`http://127.0.0.1:${PORT}/mcp`)));
const call = async (name, args = {}) => {
  const r = await mcp.callTool({ name, arguments: args });
  const t = r.content[0].text;
  return { error: !!r.isError, text: t, json: (() => { try { return JSON.parse(t); } catch { return null; } })() };
};
try {
  const tools = (await mcp.listTools()).tools.map((t) => t.name).sort();
  console.log("  tools:", tools.join(", "));
  assert.deepEqual(tools, ["kaptra_autopay_link", "kaptra_balance", "kaptra_budget_status", "kaptra_check_address", "kaptra_explain", "kaptra_open_wallet", "kaptra_payment_status", "kaptra_request_payment"]);
  assert.match(mcp.getInstructions() ?? "", /never ask for, accept or repeat their 12-word/);

  step("«What is crypto?»");
  const ex = await call("kaptra_explain", { topic: "crypto" });
  assert.match(ex.text, /digital money/); console.log("  " + ex.text.split("\n")[1]);

  step("«Can you open a wallet for me?» -> a link; the wallet is made in the browser");
  const ow = await call("kaptra_open_wallet");
  assert.equal(ow.json.link, "http://localhost:8099/");
  const person = await W.generate(12);
  assert.equal(person.mnemonic.split(" ").length, 12);
  const vault = await W.lock(person.mnemonic, "correct horse 1");
  assert.equal(vault.address, person.address);
  assert.ok(!JSON.stringify(vault).includes(person.mnemonic.split(" ")[0] + " " + person.mnemonic.split(" ")[1]), "vault must not hold the words in clear");
  await assert.rejects(W.unlock(vault, "wrong password"), /wrong password/);
  assert.equal(await W.unlock(vault, "correct horse 1"), person.mnemonic);
  console.log("  person", person.address, "(vault locked, wrong password refused)");

  step("Test coins arrive (treasury stands in for the faucet)");
  kaptrad("tx", "bank", "send", "treasury", person.address, "110000000ukptr", "--chain-id", chainId, "--gas-prices", "0.0025ukptr", "-y");
  await sleep(4000);
  const bal = await call("kaptra_balance", { address: person.address });
  assert.equal(bal.json.balances.KPTR, "110"); console.log("  balance", bal.json.balances);

  step("Address checks");
  const shop = kaptrad("keys", "show", "council", "-a");
  assert.equal((await call("kaptra_check_address", { address: shop })).json.valid, true);
  const typo = shop.slice(0, -1) + (shop.endsWith("q") ? "p" : "q");
  const t1 = await call("kaptra_check_address", { address: typo });
  assert.equal(t1.json.valid, false); console.log("  typo:", t1.json.problem);
  assert.equal((await call("kaptra_check_address", { address: "kptrvaloper1abc" })).json.valid, false);
  assert.equal((await call("kaptra_request_payment", { to: typo, amount: "1" })).error, true);

  step("«Pay 2.5 KPTR to the shop for order 1042» -> link -> the person confirms");
  const rq = await call("kaptra_request_payment", { to: shop, amount: "2.5", token: "KPTR", note: "Order 1042" });
  assert.equal(rq.error, false, rq.text);
  console.log("  link:", rq.json.link);
  assert.ok(rq.json.link.startsWith("http://localhost:8099/#pay?"));
  assert.equal((await call("kaptra_payment_status", { ref: rq.json.ref, to: shop })).json.paid, false);
  const parsed = W.parseFragment(new URL(rq.json.link).hash, W.knownTokens());
  assert.equal(parsed.kind, "pay"); assert.equal(parsed.units, "2500000"); assert.equal(parsed.to, shop); assert.equal(parsed.note, "Order 1042");
  const kptrOf = async (a) => (await W.balances(cfg, a)).find((x) => x.symbol === "KPTR").amount;
  const before = Number(await kptrOf(shop));
  const paid = await W.pay(cfg, await W.unlock(vault, "correct horse 1"), parsed);
  console.log("  tx", paid.tx);
  await sleep(1500);
  const st = await call("kaptra_payment_status", { ref: rq.json.ref, to: shop });
  assert.equal(st.json.paid, true, st.text); assert.equal(st.json.amount, "2.5 KPTR"); assert.equal(st.json.from, person.address);
  assert.equal(Math.round((Number(await kptrOf(shop)) - before) * 1e6), 2500000);
  console.log("  assistant sees: paid", st.json.amount, "from", st.json.from);

  step("A tampered link is refused by the wallet");
  assert.throws(() => W.parseFragment("#pay?to=" + typo + "&amount=1&token=KPTR", W.knownTokens()), /typo/);
  assert.throws(() => W.parseFragment("#pay?to=" + shop + "&amount=-1&token=KPTR", W.knownTokens()), /bad amount/);
  assert.throws(() => W.parseFragment("#pay?to=" + shop + "&amount=1&token=BTC", W.knownTokens()), /unknown currency/);

  step("Autopay: a local assistant key gets 5 KPTR a day, 2 per payment, only to the shop, 30 days");
  const agentKey = await newAgentMnemonic();
  const al = await call("kaptra_autopay_link", { agent: agentKey.address, daily_kptr: "5", per_payment_kptr: "2", days: 30, recipients: [shop], label: "Claude on my laptop" });
  assert.equal(al.error, false, al.text); console.log("  link:", al.json.link);
  const b = W.parseFragment(new URL(al.json.link).hash, W.knownTokens());
  assert.equal(b.kind, "budget"); assert.deepEqual(b.to, [shop]); assert.equal(b.label, "Claude on my laptop");
  assert.throws(() => W.parseFragment("#budget?agent=" + agentKey.address + "&daily=1&per=5", W.knownTokens()), /higher than the daily/);
  await W.grantBudget(cfg, await W.unlock(vault, "correct horse 1"), b);
  await sleep(1000);
  const bs = await call("kaptra_budget_status", { owner: person.address });
  assert.equal(bs.json.budgets.length, 1); assert.equal(bs.json.budgets[0].daily, "5 KPTR");
  const listed = await W.budgets(cfg, person.address);
  assert.equal(listed[0].label, "Claude on my laptop"); assert.equal(listed[0].left, "5");

  const ag = await KaptraAgent.connect({ rpc, mnemonic: agentKey.mnemonic });
  await ag.pay({ owner: person.address, recipient: shop, ukptr: "2000000", reference: "coffee" });
  await sleep(1000);
  assert.equal((await W.budgets(cfg, person.address))[0].left, "3");
  console.log("  assistant paid 2 KPTR by itself; 3 KPTR left today");
  assert.equal((await ag.checkPayment(person.address, shop, "2500000")).ok, false); // over per-payment
  const stranger = kaptrad("keys", "show", "treasury", "-a");
  assert.equal((await ag.checkPayment(person.address, stranger, "1000000")).ok, false); // not on the list
  await assert.rejects(ag.pay({ owner: person.address, recipient: stranger, ukptr: "1000000" }));
  console.log("  over the limit and to a stranger: refused by the chain");

  step("The person switches the budget off");
  await W.revokeBudget(cfg, await W.unlock(vault, "correct horse 1"), agentKey.address);
  await sleep(1000);
  assert.equal((await W.budgets(cfg, person.address)).length, 0);
  await assert.rejects(ag.pay({ owner: person.address, recipient: shop, ukptr: "1000000" }));
  console.log("  revoked; the assistant can no longer pay");
  ag.disconnect();

  console.log("\nALL OK");
} finally {
  await mcp.close().catch(() => {});
  srv.kill();
}
process.exit(0);
