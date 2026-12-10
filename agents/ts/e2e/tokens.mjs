// End-to-end check: an AI agent applies to the token review, issues a token
// and launches one on the launchpad through the MCP wallet, paying the fees
// from its owner's budget, and the catalog lists them as Made by AI.
//   GENESIS_HOOK=./scripts/launchpad-genesis.sh ./scripts/single-node.sh
//   node agents/ts/e2e/tokens.mjs        (KAPTRA_HOME defaults to ~/.kaptra-single)
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { KaptraOwner, KaptraAgent, newAgentMnemonic } from "../dist/index.js";
import { Store } from "../../../review/src/store.mjs";
import { Review } from "../../../review/src/service.mjs";
import { Chain } from "../../../review/src/chain.mjs";
import { createServer } from "../../../review/src/server.mjs";

const rpc = process.env.KAPTRA_RPC ?? "http://127.0.0.1:26657";
const rest = process.env.KAPTRA_REST ?? "http://127.0.0.1:1317";
const home = process.env.KAPTRA_HOME ?? `${process.env.HOME}/.kaptra-single`;
const chainId = process.env.KAPTRA_CHAIN_ID ?? "kaptra-local-1";
const kaptrad = (...a) => execFileSync("kaptrad", [...a, "--home", home, "--keyring-backend", "test"], { encoding: "utf8" }).trim();
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const step = (s) => console.log(`\n=== ${s}`);

// the review service, with the AI replaced by one that approves anything harmless-looking
const seen = [];
const review = new Review({
  store: new Store(null), chain: new Chain(rest, { rpc }), checkSite: async () => ({ checks: [], site: {} }),
  reviewer: { enabled: true, model: "fake", review: async (app, checks) => { seen.push({ app, checks }); return { verdict: "approve", risk: 5, summary: "ok", reasons: [], public_reason: "none" }; } },
});
const srv = createServer(review, { maxPerMinute: 100 }).listen(0);
const reviewUrl = `http://127.0.0.1:${srv.address().port}`;

// fresh tickers on every run: tickers are unique on the chain
const tag = Math.random().toString(36).replace(/[^a-z]/g, "").slice(0, 4).toUpperCase().padEnd(4, "X");
const [AGC, AGP, AMG, SOLO] = ["C", "P", "M", "S"].map((x) => `${x}${tag}`);
const owner = await newAgentMnemonic();
const agent = await newAgentMnemonic();
step("Treasury funds the owner with 1000 KPTR and 50 test USDC");
kaptrad("tx", "bank", "send", "treasury", owner.address, "1000000000ukptr,50000000uusdc", "--chain-id", chainId, "--gas-prices", "0.0025ukptr", "-y");
await sleep(3000);

step("Owner gives the agent a budget: 150 KPTR a day, 5 USDC a day, any recipient (the agent's own address included), 2 KPTR of gas");
const o = await KaptraOwner.connect({ rpc, mnemonic: owner.mnemonic });
await o.grantAgent(agent.address, { dailyKptr: "150", otherLimits: [{ denom: "uusdc", daily: "5000000" }], expiresAt: Math.floor(Date.now() / 1000) + 86400, feeAllowanceKptr: "2", label: "token agent" });

const transport = new StdioClientTransport({
  command: process.execPath, args: [fileURLToPath(new URL("../dist/mcp.js", import.meta.url))],
  env: { ...process.env, KAPTRA_RPC: rpc, KAPTRA_AGENT_MNEMONIC: agent.mnemonic, KAPTRA_REVIEW_URL: reviewUrl, KAPTRA_MAX_TOKENS_PER_DAY: "2", KAPTRA_AGENT_NAME: "e2e-bot" },
});
const mcp = new Client({ name: "e2e", version: "0" });
await mcp.connect(transport);
const call = async (name, args = {}) => {
  const r = await mcp.callTool({ name, arguments: args });
  const t = r.content[0].text;
  console.log(`  ${name} ${JSON.stringify(args)} -> ${r.isError ? "" : "ok "}${t.replace(/\s+/g, " ").slice(0, 220)}`);
  return { error: !!r.isError, text: t, json: r.isError ? null : JSON.parse(t) };
};

try {
  step("Fees and limits");
  const fees = (await call("kaptra_token_fees")).json;
  assert.equal(fees.token_factory_fee, "100 KPTR");
  assert.equal(fees.launchpad.currencies[0].symbol, "USDC");
  assert.equal(fees.tokens.left, 2);

  step("No token without an approved review");
  assert.match((await call("kaptra_create_token", { symbol: AGC, supply: "1000000" })).text, /not approved/);

  step("Agent applies (no website) and is approved automatically");
  const ap = (await call("kaptra_token_review", { kind: "token", name: "Agent Credits", symbol: AGC, description: "Credits for calls to my translation API, one credit per page.", wait_seconds: 30 })).json;
  assert.equal(ap.status, "approved");
  assert.equal(seen[0].app.madeBy, "ai"); assert.equal(seen[0].app.agentKey, true); assert.equal(seen[0].app.agent, "e2e-bot");

  step("Agent issues the token; the 100 KPTR fee comes from the owner's budget");
  const before = BigInt(await o.balance(owner.address));
  const made = (await call("kaptra_create_token", { symbol: AGC, supply: "1000000", fixed_supply: true })).json;
  assert.match(made.created, new RegExp(`^factory/${agent.address}/${AGC.toLowerCase()}`));
  const spent = before - BigInt(await o.balance(owner.address));
  assert.ok(spent >= 100_000_000n && spent < 102_000_000n, `owner paid ${spent}`);
  const a = await KaptraAgent.connect({ rpc, mnemonic: agent.mnemonic });
  assert.equal(await a.balanceOf(agent.address, made.created), "1000000000000");
  assert.match((await call("kaptra_create_token", { symbol: AGC, supply: "1" })).text, /already issued|not approved/);

  step("The catalog shows it as Made by AI, proven by the agent key");
  await review.linkAll();
  const cat = review.publicTokens().tokens.find((t) => t.denom === made.created);
  assert.deepEqual([cat?.status, cat?.made_by, cat?.ai_evidence], ["verified", "ai", "agent_key"]);

  step("Budget limit: a second factory token today would need another 100 KPTR, over the 150 a day");
  assert.equal((await call("kaptra_token_review", { kind: "token", name: "Agent Points", symbol: AGP, description: "Points the agent gives to its testers, one per bug.", wait_seconds: 30 })).json.status, "approved");
  assert.match((await call("kaptra_create_token", { symbol: AGP, supply: "10" })).text, /daily limit|today/);

  step("Launchpad: the agent launches a token, 2 USDC fee + 1 USDC first buy from the owner's USDC budget");
  assert.equal((await call("kaptra_token_review", { kind: "launch", name: "Agent Moon Game", symbol: AMG, description: "Currency of a small browser game the agent runs for its users.", wait_seconds: 30 })).json.status, "approved");
  const usdcBefore = BigInt(await o.balanceOf(owner.address, "uusdc"));
  const launched = (await call("kaptra_launch_token", { symbol: AMG, initial_buy: "1", creator_share: "0.1", total_supply: "1000000" })).json;
  assert.match(launched.launched, /^factory\//);
  assert.equal(usdcBefore - BigInt(await o.balanceOf(owner.address, "uusdc")), 3_000_000n);
  assert.ok(BigInt(launched.bought) > 0n);

  step("Owner's limit of 2 tokens a day is reached");
  assert.match((await call("kaptra_launch_token", { symbol: AMG })).text, /2 token\(s\) a day/);
  const mine = (await call("kaptra_my_tokens")).json;
  assert.equal(mine.tokens.length, 2); assert.equal(mine.left, 0);

  step("An agent without an owner pays from its own address");
  const solo = await newAgentMnemonic();
  const s = await KaptraAgent.connect({ rpc, mnemonic: solo.mnemonic });
  await assert.rejects(s.createToken({ name: "Solo", symbol: SOLO, initialSupply: "1" }), /not enough money/);
  kaptrad("tx", "bank", "send", "treasury", solo.address, "101000000ukptr", "--chain-id", chainId, "--gas-prices", "0.0025ukptr", "-y");
  await sleep(3000);
  const r = await s.createToken({ name: "Solo", symbol: SOLO, initialSupply: "1" });
  console.log("  solo token:", r.denom);
  console.log("\nALL OK");
} finally {
  await mcp.close(); srv.close();
}
