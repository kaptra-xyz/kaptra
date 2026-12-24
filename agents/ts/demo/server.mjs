#!/usr/bin/env node
// Public demo: an AI agent pays for an API on its own, over x402, on Kaptra.
//
// One process holds three keys and serves three things (behind nginx on
// https://pay.kaptra.xyz/demo/):
//   GET  /demo/api/report  a paid data API (network report), price DEMO_PRICE_KPTR, x402 paywall
//   GET  /demo/info        free: who sells, who pays, the agent's limits, recent payments
//   GET  /demo/api/mainnet-report  the same API for real dollars (KUSDT/KUSDC) on the main network, when DEMO_MAINNET_SELLER is set
//   POST /demo/run         the demo agent buys one report: 402 -> signs -> facilitator settles -> data
// The agent key holds no money. The demo owner gives it an on-chain budget
// (x/agent): per payment, per day, only to the demo seller. The chain refuses
// anything over it, whatever this process does.
//
// Settings (environment, see deploy/server-agents.sh):
//   KAPTRA_RPC (default http://127.0.0.1:26657)   KAPTRA_FACILITATOR (default http://127.0.0.1:4020)
//   DEMO_LISTEN (default 127.0.0.1:4021)          DEMO_PUBLIC_URL (default https://pay.kaptra.xyz/demo)
//   DEMO_OWNER_MNEMONIC  DEMO_AGENT_MNEMONIC  DEMO_SELLER_MNEMONIC   (or *_FILE)
//   DEMO_PRICE_KPTR (0.01)  DEMO_DAILY_KPTR (20)  DEMO_EXPLORER (https://block.kaptra.xyz)
// Main network (optional): DEMO_MAINNET_SELLER (kptr1... that receives the money; no key here), DEMO_MAINNET_PRICE_USD (0.01), KAPTRA_MAINNET_RPC
// Arc (optional): the same API also takes USDC on Circle's Arc, and POST /demo/run?network=arc
// makes the demo agent pay there from its own Arc key, within a local budget.
//   DEMO_ARC_SELLER (0x address)  DEMO_ARC_AGENT_KEY (0x key, or _FILE)  DEMO_ARC_PRICE_USDC (0.001)
//   DEMO_ARC_DAILY_USDC (0.5)  ARC_NETWORK (eip155:5042002)  ARC_RPC  DEMO_ARC_BUDGET_FILE
import { createServer } from "node:http";
import { readFileSync } from "node:fs";
import { DirectSecp256k1HdWallet } from "@cosmjs/proto-signing";
import { Comet38Client } from "@cosmjs/tendermint-rpc";
import { kaptraPaywall } from "kaptra-pay/server";
import { KaptraPayer, wrapFetch, readPaymentRequired, readSettlement, EvmPayer, SpendBudget, usdcToUnits, unitsToUsdc } from "kaptra-pay/client";
import { evmNetworkInfo, ARC_TESTNET } from "kaptra-pay";
import { HttpFacilitator } from "kaptra-pay/facilitator";
import { KaptraOwner, KaptraReader, kptrToUkptr, ukptrToKptr } from "../dist/client.js";

const env = process.env;
const rpc = env.KAPTRA_RPC ?? "http://127.0.0.1:26657";
const facUrl = env.KAPTRA_FACILITATOR ?? "http://127.0.0.1:4020";
const [host, port] = (env.DEMO_LISTEN ?? "127.0.0.1:4021").split(":");
const publicUrl = (env.DEMO_PUBLIC_URL ?? "https://pay.kaptra.xyz/demo").replace(/\/$/, "");
const explorer = (env.DEMO_EXPLORER ?? "https://block.kaptra.xyz").replace(/\/$/, "");
const price = env.DEMO_PRICE_KPTR ?? "0.01";
const daily = env.DEMO_DAILY_KPTR ?? "20";
const words = (k) => (env[k] ?? (env[k + "_FILE"] ? readFileSync(env[k + "_FILE"], "utf8") : "")).trim();
const addrOf = async (m) => (await (await DirectSecp256k1HdWallet.fromMnemonic(m, { prefix: "kptr" })).getAccounts())[0].address;

const ownerWords = words("DEMO_OWNER_MNEMONIC"), agentWords = words("DEMO_AGENT_MNEMONIC"), sellerWords = words("DEMO_SELLER_MNEMONIC");
if (!ownerWords || !agentWords || !sellerWords) {
  console.error("agent-demo: set DEMO_OWNER_MNEMONIC, DEMO_AGENT_MNEMONIC and DEMO_SELLER_MNEMONIC (or *_FILE)");
  process.exit(1);
}
const OWNER = await addrOf(ownerWords), AGENT = await addrOf(agentWords), SELLER = await addrOf(sellerWords);

// ---- Arc (optional)
const arcNetwork = env.ARC_NETWORK ?? ARC_TESTNET.network;
const arcInfo = evmNetworkInfo(arcNetwork);
const ARC_SELLER = (env.DEMO_ARC_SELLER ?? "").trim();
const arcPrice = env.DEMO_ARC_PRICE_USDC ?? "0.001";
const arcKey = words("DEMO_ARC_AGENT_KEY");
const arcPayer = ARC_SELLER && arcKey ? new EvmPayer({
  privateKey: arcKey, network: arcNetwork, rpc: env.ARC_RPC,
  budget: new SpendBudget({ perPayment: BigInt(usdcToUnits(arcPrice)) * 5n, daily: BigInt(usdcToUnits(env.DEMO_ARC_DAILY_USDC ?? "0.5")), allowPayTo: [ARC_SELLER] },
    env.DEMO_ARC_BUDGET_FILE ?? "/var/lib/kaptra-agent-demo/arc-budget.json"),
}) : undefined;

const comet = await Comet38Client.connect(rpc);
const reader = await KaptraReader.connectReader(rpc);
const facilitator = new HttpFacilitator(facUrl);
const log = (...a) => console.log(new Date().toISOString(), ...a);

async function hasFeeAllowance() {
  const { QueryAllowanceRequest } = await import("cosmjs-types/cosmos/feegrant/v1beta1/query");
  try {
    // reader.q is the QueryClient of KaptraReader (protected in TypeScript only)
    await reader.q.queryAbci("/cosmos.feegrant.v1beta1.Query/Allowance", QueryAllowanceRequest.encode({ granter: OWNER, grantee: AGENT }).finish());
    return true;
  } catch { return false; }
}

// ---- the agent's budget: granted once, topped up when the fee allowance runs out
async function ensureGrant() {
  const st = await reader.grant(OWNER, AGENT);
  const owner = await KaptraOwner.connect({ rpc, mnemonic: ownerWords });
  try {
    const want = kptrToUkptr(daily);
    const ok = st && st.grant.allowedRecipients.length === 1 && st.grant.allowedRecipients[0] === SELLER
      && st.grant.dailyLimit[0]?.amount === want && !st.grant.expiresAt && (await hasFeeAllowance());
    if (!ok) {
      if (st) await owner.revokeAgent(AGENT);
      // no expiry: the daily limit and the single allowed recipient are the guard
      const r = await owner.grantAgent(AGENT, {
        perPaymentKptr: String(Math.max(Number(price) * 5, 0.05)), dailyKptr: daily, recipients: [SELLER],
        label: "kaptra public agent demo", feeAllowanceKptr: "10",
      });
      log(`granted the demo agent ${AGENT}: ${daily} KPTR/day to ${SELLER} (tx ${r.transactionHash})`);
    }
  } finally { owner.disconnect(); }
}

// ---- the seller: a small paid API
const paywall = kaptraPaywall({
  payTo: SELLER, price: { kptr: price }, facilitator, publicUrl: publicUrl.replace(/\/demo$/, ""),
  description: "Kaptra network report: height, block time, validators, x402 totals", serviceName: "kaptra-demo-report",
  mimeType: "application/json", maxTimeoutSeconds: 60,
  evm: ARC_SELLER ? [{ payTo: ARC_SELLER, usdc: arcPrice, network: arcNetwork }] : undefined,
});

// ---- the same API sold for real dollars: only an address here, the money goes straight to it
const MAIN_SELLER = (env.DEMO_MAINNET_SELLER ?? "").trim();
const mainPrice = env.DEMO_MAINNET_PRICE_USD ?? "0.01";
const mainPaywall = MAIN_SELLER ? kaptraPaywall({
  payTo: MAIN_SELLER, price: { usd: mainPrice }, facilitator, publicUrl: publicUrl.replace(/\/demo$/, ""),
  description: "Kaptra main network report: height, block time, validators", serviceName: "kaptra-mainnet-report",
  mimeType: "application/json", maxTimeoutSeconds: 60,
}) : undefined;
let mainComet;
async function mainReport() {
  mainComet ??= await Comet38Client.connect(env.KAPTRA_MAINNET_RPC ?? "http://127.0.0.1:37657");
  return report(mainComet, `${facUrl}/merchant/${MAIN_SELLER}?network=cosmos:kaptra-mainnet-1`, MAIN_SELLER);
}

async function report(c = comet, statsUrl = `${facUrl}/merchant/${SELLER}`, seller = SELLER) {
  const st = await c.status();
  const vals = await c.validatorsAll(st.syncInfo.latestBlockHeight);
  let stats = {};
  try { stats = await (await fetch(statsUrl)).json(); } catch { /* optional */ }
  return {
    network: st.nodeInfo.network,
    height: st.syncInfo.latestBlockHeight,
    block_time: st.syncInfo.latestBlockTime.toISOString(),
    validators: vals.validators.length,
    voting_power: vals.validators.reduce((s, v) => s + Number(v.votingPower), 0),
    demo_seller: { address: seller, ...stats },
    sold_at: new Date().toISOString(),
  };
}

// ---- the agent: one payer, one purchase at a time (keeps the account sequence in order)
let payerP;
const payer = () => (payerP ??= KaptraPayer.connect({ rpc, mnemonic: agentWords, owner: OWNER }).catch((e) => { payerP = undefined; throw e; }));
let busy = Promise.resolve();
const ipRuns = new Map(); // ip -> [timestamps]
const RUNS_PER_IP_HOUR = Number(env.DEMO_RUNS_PER_IP_HOUR ?? 20);

async function runOnce(network = "kaptra") {
  if (network === "arc") return runArc();
  const steps = [];
  const t0 = Date.now();
  const mark = (step, data) => steps.push({ step, ms: Date.now() - t0, ...data });
  const local = `http://${host}:${port}/demo/api/report`;
  const p = await payer();
  // one request, traced: the 402 the agent got, then the paid retry it sent
  const traced = async (input, init) => {
    const paying = new Headers(init?.headers).has("payment-signature");
    if (paying) mark("signed", { agent: AGENT, owner: OWNER, note: "MsgAgentPayInvoice signed by the agent key; money comes from the owner within the on-chain budget" });
    const r = await fetch(input, init);
    if (!paying && r.status === 402) {
      const req = (await readPaymentRequired(r))?.accepts?.[0];
      mark("402", { status: r.status, price: req ? `${ukptrToKptr(req.amount)} KPTR` : undefined, payTo: req?.payTo, invoiceId: req?.extra?.invoiceId, network: req?.network });
    }
    return r;
  };
  let paid;
  const f = wrapFetch(traced, p, { maxAmount: { ukptr: kptrToUkptr(price) }, onPayment: ({ settlement }) => { paid = settlement; } });
  const res = await f(local);
  const s = paid ?? readSettlement(res);
  if (res.status !== 200 || !s?.success) throw new Error(`payment failed: HTTP ${res.status} ${s?.errorReason ?? ""} ${(await res.text()).slice(0, 200)}`);
  mark("settled", { tx: s.transaction, explorer: `${explorer}/tx/${s.transaction}`, payer: s.payer });
  const data = await res.json();
  mark("data", { status: res.status });
  return { ok: true, steps, data, tx: s.transaction, explorer: `${explorer}/tx/${s.transaction}` };
}

// the demo agent pays in USDC on Arc: its own key, the local budget, only to the demo seller
async function runArc() {
  if (!arcPayer) throw new Error("Arc is not set up on this server");
  const steps = [];
  const t0 = Date.now();
  const mark = (step, data) => steps.push({ step, ms: Date.now() - t0, ...data });
  const local = `http://${host}:${port}/demo/api/report`;
  const traced = async (input, init) => {
    const paying = new Headers(init?.headers).has("payment-signature");
    if (paying) mark("signed", { agent: arcPayer.address, note: "EIP-3009 transferWithAuthorization signed by the agent's Arc key, within its daily budget; the facilitator pays the gas" });
    const r = await fetch(input, init);
    if (!paying && r.status === 402) {
      const req = (await readPaymentRequired(r))?.accepts?.find((a) => a.network === arcNetwork);
      mark("402", { status: r.status, price: req ? `${unitsToUsdc(req.amount)} USDC` : undefined, payTo: req?.payTo, network: req?.network });
    }
    return r;
  };
  let paid;
  const f = wrapFetch(traced, arcPayer, { maxAmount: { [arcInfo?.usdc ?? ARC_TESTNET.usdc]: usdcToUnits(arcPrice) }, onPayment: ({ settlement }) => { paid = settlement; } });
  const res = await f(local);
  const s = paid ?? readSettlement(res);
  if (res.status !== 200 || !s?.success) throw new Error(`payment failed: HTTP ${res.status} ${s?.errorReason ?? ""} ${(await res.text()).slice(0, 200)}`);
  const link = `${arcInfo?.explorer ?? ""}/tx/${s.transaction}`;
  mark("settled", { tx: s.transaction, explorer: link, payer: s.payer, network: arcNetwork });
  const data = await res.json();
  mark("data", { status: res.status });
  return { ok: true, network: arcNetwork, steps, data, tx: s.transaction, explorer: link };
}

async function arcInfoBlock() {
  if (!arcPayer) return null;
  let recent = [], stats = null;
  try { recent = (await (await fetch(`${facUrl}/evm/payments?network=${arcNetwork}&limit=10`)).json()); } catch { /* optional */ }
  try { stats = await (await fetch(`${facUrl}/evm/stats?network=${arcNetwork}`)).json(); } catch { /* optional */ }
  const b = arcPayer.budget;
  return {
    network: arcNetwork, name: arcInfo?.name, price: `${arcPrice} USDC`, seller: ARC_SELLER, agent: arcPayer.address,
    agent_balance: await arcPayer.usdcBalance().then((u) => `${unitsToUsdc(u)} USDC`).catch(() => "unknown"),
    budget: { per_payment: `${unitsToUsdc(b.limits.perPayment)} USDC`, daily: `${unitsToUsdc(b.limits.daily)} USDC`, left_today: `${unitsToUsdc(b.left())} USDC`, recipients: [ARC_SELLER] },
    explorer: arcInfo?.explorer, stats, recent,
  };
}

async function info() {
  const st = await reader.grant(OWNER, AGENT);
  let recent = [];
  try { recent = (await (await fetch(`${facUrl}/merchant/${SELLER}/payments`)).json()).slice(0, 10); } catch { /* optional */ }
  return {
    network: `cosmos:${await reader.chainId()}`,
    facilitator: publicUrl.replace(/\/demo$/, "") + "/facilitator",
    resource: `${publicUrl}/api/report`,
    price: `${price} KPTR`,
    seller: SELLER, agent: AGENT, owner: OWNER,
    owner_balance: `${ukptrToKptr(await reader.balance(OWNER))} KPTR`,
    budget: st ? {
      per_payment: st.grant.perPaymentLimit[0] ? `${ukptrToKptr(st.grant.perPaymentLimit[0].amount)} KPTR` : "no limit",
      daily: st.grant.dailyLimit[0] ? `${ukptrToKptr(st.grant.dailyLimit[0].amount)} KPTR` : "no limit",
      spent_today: st.spentToday[0] ? `${ukptrToKptr(st.spentToday[0].amount)} KPTR` : "0 KPTR",
      left_today: st.remainingToday[0] ? `${ukptrToKptr(st.remainingToday[0].amount)} KPTR` : "0 KPTR",
      recipients: st.grant.allowedRecipients,
    } : null,
    recent: recent.map((r) => ({ invoice: r.invoice_id, amount: r.amount, payer: r.payer, agent: r.agent, tx: r.transaction, height: r.height })),
    arc: await arcInfoBlock(),
  };
}

const send = (res, code, o) => {
  res.writeHead(code, { "content-type": "application/json", "access-control-allow-origin": "*", "cache-control": "no-store" });
  res.end(JSON.stringify(o, (_k, v) => (typeof v === "bigint" ? v.toString() : v), 2));
};

const server = createServer(async (req, res) => {
  const u = new URL(req.url ?? "/", "http://x");
  const path = u.pathname.replace(/^\/demo/, "") || "/";
  try {
    if (req.method === "OPTIONS") {
      res.writeHead(204, { "access-control-allow-origin": "*", "access-control-allow-headers": "content-type, payment-signature, x-payment", "access-control-allow-methods": "GET, POST" });
      return res.end();
    }
    if (req.method === "GET" && path === "/api/report") {
      return paywall(req, res, async (err) => {
        if (err) return send(res, 500, { error: String(err?.message ?? err) });
        send(res, 200, { ...(await report()), paid: req.kaptraPayment });
      });
    }
    if (req.method === "GET" && path === "/api/mainnet-report" && mainPaywall) {
      // read the report first: nobody pays for an answer we can't give
      let data; try { data = await mainReport(); } catch (e) { mainComet = undefined; return send(res, 503, { error: "the main network node does not answer, nothing was charged" }); }
      return mainPaywall(req, res, (err) => (err ? send(res, 500, { error: String(err?.message ?? err) }) : send(res, 200, { ...data, paid: req.kaptraPayment })));
    }
    if (req.method === "GET" && path === "/info") return send(res, 200, await info());
    if (req.method === "GET" && path === "/health") return send(res, 200, { ok: true });
    if (req.method === "POST" && path === "/run") {
      // X-Real-IP comes from nginx; a raw CF-Connecting-IP can be typed by anyone calling the server directly
      const ip = String(req.headers["x-real-ip"] ?? req.socket.remoteAddress);
      const now = Date.now(), recent = (ipRuns.get(ip) ?? []).filter((t) => now - t < 3600_000);
      if (recent.length >= RUNS_PER_IP_HOUR) return send(res, 429, { ok: false, error: "too many runs from this address, try again in an hour" });
      recent.push(now); ipRuns.set(ip, recent);
      const net = u.searchParams.get("network") === "arc" ? "arc" : "kaptra";
      const job = busy.then(() => runOnce(net), () => runOnce(net));
      busy = job.catch(() => {});
      try { return send(res, 200, await job); } catch (e) {
        log("run failed:", e?.message ?? e);
        return send(res, 502, { ok: false, error: String(e?.message ?? e).slice(0, 400) });
      }
    }
    send(res, 404, { error: "not found" });
  } catch (e) {
    send(res, 500, { error: String(e?.message ?? e).slice(0, 400) });
  }
});

await ensureGrant().catch((e) => log("could not set the agent's budget yet:", e?.message ?? e));
setInterval(() => ensureGrant().catch((e) => log("grant check:", e?.message ?? e)), 3600_000).unref();
server.listen(Number(port), host, () => log(`agent-demo on http://${host}:${port}/demo  seller ${SELLER}  agent ${AGENT}  owner ${OWNER}${arcPayer ? `  arc agent ${arcPayer.address} -> ${ARC_SELLER}` : ""}`));
