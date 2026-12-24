// End-to-end check of the SDK and the MCP wallet on a running localnet:
//   ./scripts/localnet.sh start 2 && node agents/ts/e2e/localnet.mjs
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { ElicitRequestSchema } from "@modelcontextprotocol/sdk/types.js";
import { createServer } from "node:http";
import { KaptraFacilitator, serveFacilitator, kaptraPaywall } from "kaptra-pay";
import { KaptraOwner, KaptraReader, newAgentMnemonic } from "../dist/index.js";

const rpc = process.env.KAPTRA_RPC ?? "http://127.0.0.1:26657";
const home = process.env.KAPTRA_HOME ?? `${process.env.HOME}/.kaptra-localnet/node0`;
const kaptrad = (...a) => execFileSync("kaptrad", [...a, "--home", home, "--keyring-backend", "test"], { encoding: "utf8" }).trim();
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const step = (s) => console.log(`\n=== ${s}`);

const owner = await newAgentMnemonic();
const agent = await newAgentMnemonic();
const shop = kaptrad("keys", "show", "applicant", "-a");
const stranger = kaptrad("keys", "show", "council", "-a");
console.log(`owner ${owner.address}\nagent ${agent.address}\nshop  ${shop}`);

step("Treasury funds the owner with 1000 KPTR");
kaptrad("tx", "bank", "send", "treasury", owner.address, "1000000000ukptr", "--chain-id", "kaptra-local-1", "--gas-prices", "0.0025ukptr", "-y");
await sleep(4000);

step("Owner (SDK) grants the agent 30 KPTR per payment, 100 a day, only to the shop, plus 1 KPTR for gas");
const o = await KaptraOwner.connect({ rpc, mnemonic: owner.mnemonic });
await o.grantAgent(agent.address, { perPaymentKptr: "30", dailyKptr: "100", recipients: [shop], expiresAt: Math.floor(Date.now() / 1000) + 86400, feeAllowanceKptr: "1", label: "e2e" });
console.log("  OK");

step("Agent talks to the MCP wallet");
const transport = new StdioClientTransport({
  command: process.execPath,
  args: [fileURLToPath(new URL("../dist/mcp.js", import.meta.url))],
  env: { ...process.env, KAPTRA_RPC: rpc, KAPTRA_AGENT_MNEMONIC: agent.mnemonic, HOME: mkdtempSync(join(tmpdir(), "mcp-")) },
});
const mcp = new Client({ name: "e2e", version: "0" }, { capabilities: { elicitation: {} } });
let asked = 0, answer = "accept"; // the person who confirms larger payments
mcp.setRequestHandler(ElicitRequestSchema, async (r) => { asked++; console.log(`  ? ${r.params.message.replace(/\n/g, " ")} -> ${answer}`); return answer === "accept" ? { action: answer, content: {} } : { action: answer }; });
await mcp.connect(transport);
const tools = (await mcp.listTools()).tools.map((t) => t.name);
console.log("  tools:", tools.join(", "));
const call = async (name, args = {}) => {
  const r = await mcp.callTool({ name, arguments: args });
  const t = r.content[0].text;
  console.log(`  ${name} ${JSON.stringify(args)} -> ${r.isError ? "" : "ok "}${t.replace(/\s+/g, " ").slice(0, 160)}`);
  return { error: !!r.isError, text: t, json: r.isError ? null : JSON.parse(t) };
};

const info = await call("kaptra_wallet_info");
assert.equal(info.json.owner, owner.address);
assert.equal(info.json.left_today, "100 KPTR");

answer = "decline";
assert.match((await call("kaptra_pay", { recipient: shop, amount_kptr: "25" })).text, /the person said no/);
assert.equal((await call("kaptra_wallet_info")).json.left_today, "100 KPTR");
answer = "accept"; asked = 0;
for (let i = 0; i < 4; i++) assert.equal((await call("kaptra_pay", { recipient: shop, amount_kptr: "25", reference: `order-${i}` })).error, false);
assert.equal(asked, 4);
assert.match((await call("kaptra_pay", { recipient: shop, amount_kptr: "40" })).text, /per-payment limit/);
assert.match((await call("kaptra_pay", { recipient: stranger, amount_kptr: "1" })).text, /recipient/);
assert.match((await call("kaptra_pay", { recipient: shop, amount_kptr: "1" })).text, /remaining limit of 0 KPTR/);
assert.equal((await call("kaptra_check_payment", { recipient: shop, amount_kptr: "1" })).json.ok, false);
const tx = (await call("kaptra_wallet_info")).json;
assert.equal(tx.spent_today, "100 KPTR");

step("Balances");
const r = await KaptraReader.connectReader(rpc);
const agentBal = await r.balance(agent.address);
console.log(`  agent holds ${agentBal} ukptr; owner holds ${await r.balance(owner.address)} ukptr`);
assert.equal(agentBal, "0");

step("x402: the agent pays a paid API through kaptra_fetch_paid");
await o.grantAgent(agent.address, { perPaymentKptr: "30", dailyKptr: "101", recipients: [shop], label: "e2e" }); // 1 KPTR more today
const fac = await KaptraFacilitator.connect(rpc);
const facServer = await serveFacilitator(fac, 4120);
const wall = kaptraPaywall({ payTo: shop, price: { kptr: "0.5" }, facilitator: fac });
const api = createServer((req, res) => wall(req, res, () => res.end(JSON.stringify({ weather: "sunny" })))).listen(4121);
const paidCall = await call("kaptra_fetch_paid", { url: "http://127.0.0.1:4121/weather" });
assert.equal(paidCall.json.status, 200);
assert.equal(paidCall.json.payment.price, "0.5 KPTR");
assert.equal(paidCall.json.payment.ok, true);
assert.match(paidCall.json.body, /sunny/);
assert.match((await call("kaptra_fetch_paid", { url: "http://127.0.0.1:4121/weather", max_kptr: "0.1" })).text, /not paid: price 500000ukptr is above the limit/);
assert.equal((await call("kaptra_wallet_info")).json.spent_today, "100.5 KPTR");
api.close(); facServer.close(); fac.disconnect();

step("Owner revokes; the agent can no longer pay");
await o.revokeAgent(agent.address);
assert.match((await call("kaptra_pay", { recipient: shop, amount_kptr: "1" })).text, /no grant|nobody has granted/);

await mcp.close();
o.disconnect(); r.disconnect();
console.log("\nall checks passed");
