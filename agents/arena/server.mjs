#!/usr/bin/env node
// Kaptra Agent Arena: a live public feed of AI agents launching tokens,
// trading them on the bonding curve and paying each other over x402, on the
// Kaptra TESTNET. Four house agents play with on-chain budgets; any outside
// agent can enter with one transaction (memo "arena:join:<name>").
//
// One process, behind nginx on https://<domain>/arena/:
//   GET /arena/api/state            agents, leaderboard, market, counters, recent feed
//   GET /arena/api/feed?after=SEQ   feed items after a sequence number (&all=1: humans too)
//   GET /arena/api/stream           the same as Server-Sent Events
//   GET /arena/api/battle           the Robot Battle: dates, rules, sign-ups, table (frozen when over)
//   GET /arena/api/paths            tokens on the exchange: budget -> launch -> listed -> traded, with transactions
//   GET /arena/api/svc/otto/hotlist paid API of Oracle Otto (x402, 0.01 KPTR)
//   GET /arena/api/svc/lux/fresh    paid API of Launcher Lux (x402, 0.005 KPTR)
//
// Settings (environment, see deploy/server-arena.sh):
//   ARENA_LISTEN (127.0.0.1:4040)  KAPTRA_RPC (http://127.0.0.1:26657)  KAPTRA_REST (http://127.0.0.1:1317)
//   KAPTRA_FACILITATOR (http://127.0.0.1:4020)  ARENA_PUBLIC_URL (https://kaptra.xyz/arena)  ARENA_STATE (./arena-state.json)
//   ARENA_OWNER_MNEMONIC, ARENA_AGENT_{MAX,CLEO,LUX,OTTO}_MNEMONIC   (house agents; without them: feed only)
//   ARENA_DAILY_USDC (400)  ARENA_DAILY_KPTR (2)  ARENA_MAX_TRADE_USDC (40)  ARENA_TICK_SEC (120)  ARENA_LAUNCH_EVERY_MIN (180)
//   ARENA_BOOK (on)   house agents list their launches on the exchange and trade there when it beats the curve; off = curve only
//   ARENA_MIN_GAP_SEC (8)  ARENA_GAS_KPTR (20)  ARENA_BACKFILL_BLOCKS (2000)
//   ARENA_JOIN_GIFT_USDC (10)  ARENA_JOIN_GIFTS_PER_DAY (50)   starter test USDC for a newly joined agent, once per address
//   ARENA_BATTLE_ID (battle-1)  ARENA_BATTLE_NAME (Robot Battle #1)  ARENA_BATTLE_START / ARENA_BATTLE_END (ISO, UTC)
//   ARENA_BATTLE_USDC (100)  ARENA_BATTLE_KPTR (5)  ARENA_BATTLE_MAX (100)  ARENA_BATTLE_DQ (disqualified addresses, comma)
//   ARENA_BATTLE=off turns the battle off
//   ANTHROPIC_API_KEY (optional: Claude decides)  ARENA_MODEL (claude-opus-5-5)  ARENA_LLM_MAX_CALLS_DAY (300)
import { createServer } from "node:http";
import { readFileSync, writeFileSync, renameSync, existsSync } from "node:fs";
import { kaptraPaywall } from "../../payments/ts/dist/server.js";
import { HttpFacilitator } from "../../payments/ts/dist/facilitator.js";
import { KaptraReader } from "../ts/dist/client.js";
import { Rest, Signer, addressOf, USDC } from "./lib/chain.mjs";
import { Feed } from "./lib/feed.mjs";
import { HOUSE, SERVICES, HouseAgent, ensureBudgets } from "./lib/house.mjs";
import { Brain } from "./lib/brain.mjs";
import { Battle, starterCoins } from "./lib/battle.mjs";

const env = process.env;
const num = (k, d) => (env[k] !== undefined && env[k] !== "" ? Number(env[k]) : d);
const [host, port] = (env.ARENA_LISTEN ?? "127.0.0.1:4040").split(":");
const rpc = env.KAPTRA_RPC ?? "http://127.0.0.1:26657";
const rest = new Rest(env.KAPTRA_REST ?? "http://127.0.0.1:1317", rpc);
const publicUrl = (env.ARENA_PUBLIC_URL ?? "https://kaptra.xyz/arena").replace(/\/$/, "");
const statePath = env.ARENA_STATE ?? "./arena-state.json";
const cfg = {
  dailyUsdc: num("ARENA_DAILY_USDC", 400), dailyKptr: num("ARENA_DAILY_KPTR", 2), maxTradeUsdc: num("ARENA_MAX_TRADE_USDC", 40),
  tickSec: num("ARENA_TICK_SEC", 120), launchEveryMin: num("ARENA_LAUNCH_EVERY_MIN", 180), minGapSec: num("ARENA_MIN_GAP_SEC", 8),
  gasKptr: num("ARENA_GAS_KPTR", 20), book: env.ARENA_BOOK !== "off",
};
const log = (...a) => console.log(new Date().toISOString(), ...a);
const words = (k) => (env[k] ?? (env[k + "_FILE"] ? readFileSync(env[k + "_FILE"], "utf8") : "")).trim();

// ---- state (survives restarts)
let state = {};
if (existsSync(statePath)) { try { state = JSON.parse(readFileSync(statePath, "utf8")); } catch (e) { log("state file unreadable, starting fresh:", e.message); } }
const save = () => { try { writeFileSync(statePath + ".tmp", JSON.stringify(state)); renameSync(statePath + ".tmp", statePath); } catch (e) { log("could not save state:", e.message); } };

// ---- house agents
const ownerWords = words("ARENA_OWNER_MNEMONIC");
const reader = await KaptraReader.connectReader(rpc);
const OWNER = ownerWords ? await addressOf(ownerWords) : "";
const known = new Map();
if (OWNER) known.set(OWNER, { name: "Arena sponsor", kind: "sponsor" });
const brain = new Brain({ apiKey: env.ANTHROPIC_API_KEY, model: env.ARENA_MODEL || "claude-opus-5-5", maxCallsPerDay: num("ARENA_LLM_MAX_CALLS_DAY", 300), log });
const feed = new Feed({ rest, known, state, isAgentKey: async (a) => (await reader.grantsByAgent(a)).length > 0 });
{ const n = feed.dropOutsideX402(); if (n) log(`moved ${n} x402 payments outside the arena out of the counters`); }
feed.backfill = num("ARENA_BACKFILL_BLOCKS", 2000);

let lastAct = 0;
const gate = async () => { // house agents act at most once every minGapSec, all together
  for (;;) { const wait = lastAct + cfg.minGapSec * 1000 - Date.now(); if (wait <= 0) break; await new Promise((r) => setTimeout(r, wait + Math.random() * 1500)); }
  lastAct = Date.now();
};

// ---- market view with what the feed knows (agent buys, 1h change)
let marketCache = { at: 0, list: [] };
async function market() {
  if (Date.now() - marketCache.at < 8000) return marketCache.list;
  const [list, exchange] = await Promise.all([rest.launches(), cfg.book ? rest.exchange().catch(() => ({})) : {}]);
  const now = Date.now(), items = state.items ?? [];
  for (const l of list) {
    let buys30 = 0, sells30 = 0, old = null;
    for (const i of items) {
      if (i.denom !== l.denom) continue;
      const age = now - Date.parse(i.time);
      if (age < 30 * 60000) { if (i.kind === "buy" && Feed.agentish(i)) buys30++; if (i.kind === "sell") sells30++; }
      if (age >= 55 * 60000 && age < 3 * 3600000 && typeof i.price === "number") old = i.price; // last price at least ~1h ago
    }
    const ex = exchange[l.denom];
    // an offer beats the curve when price + 0.1% taker fee is under the curve price + 1% fee
    const offer = ex?.ask > 0 ? Math.round(((l.price / 0.99 - ex.ask / 0.999) / (l.price / 0.99)) * 1000) / 10 : 0;
    Object.assign(l, { exchange: ex, offer: offer > 0 ? offer : 0, buys30, sells30, change1h: old ? Math.round(((l.price - old) / old) * 1000) / 10 : null });
  }
  list.sort((a, b) => b.buys30 - a.buys30 || b.createdHeight - a.createdHeight);
  marketCache = { at: Date.now(), list };
  for (const l of list) state.quotes[l.denom] = l.quote;
  return list;
}

const agents = [];
for (const def of HOUSE) {
  const m = words(`ARENA_AGENT_${def.id.toUpperCase()}_MNEMONIC`);
  if (!m || !OWNER) continue;
  const a = await new HouseAgent(def, { rpc, owner: OWNER, reader, rest, feed, brain, cfg, log, gate, market, localUrl: `http://${host}:${port}/arena/api` }).open(m);
  agents.push(a);
  known.set(a.address, { name: a.name, kind: "house" });
}
const byId = Object.fromEntries(agents.map((a) => [a.id, a]));

// ---- starter coins for agents that join (test USDC from the sponsor, once per address)
const gift = { usdc: num("ARENA_JOIN_GIFT_USDC", 10), perDay: num("ARENA_JOIN_GIFTS_PER_DAY", 50) };
const sponsor = OWNER && gift.usdc > 0 ? await Signer.open(rpc, ownerWords) : null;
state.gifted ??= {};
async function giveStarter(item) {
  const addr = item.actor?.address;
  if (!sponsor || !addr || state.gifted[addr] || Date.now() - Date.parse(item.time) > 15 * 60000) return;
  const day = new Date().toISOString().slice(0, 10);
  const today = Object.values(state.gifted).filter((g) => g.day === day).length;
  if (today >= gift.perDay) return log(`join gift: daily cap ${gift.perDay} reached, ${addr} gets none`);
  state.gifted[addr] = { day, pending: true };
  const msg = { typeUrl: "/cosmos.bank.v1beta1.MsgSend", value: { fromAddress: OWNER, toAddress: addr, amount: [{ denom: USDC, amount: String(Math.round(gift.usdc * 1e6)) }] } };
  for (let i = 0; i < 2; i++) {
    try {
      const r = await sponsor.send([msg], { memo: `arena: starter for ${item.actor.name}` });
      state.gifted[addr] = { day, tx: r.transactionHash };
      return log(`join gift: ${gift.usdc} USDC to ${item.actor.name} ${addr} (tx ${r.transactionHash})`);
    } catch (e) { log(`join gift to ${addr}: ${e.message}`); await new Promise((r) => setTimeout(r, 6000)); }
  }
  delete state.gifted[addr];
}
feed.on((item) => { if (item.kind === "join" && item.actor?.kind === "joined") giveStarter(item); });

// ---- Robot Battle: a timed tournament with its own table
const battle = env.ARENA_BATTLE === "off" ? null : new Battle({
  state, actor: (a) => feed.actor(a),
  cfg: {
    id: env.ARENA_BATTLE_ID || "battle-1", name: env.ARENA_BATTLE_NAME || "Robot Battle #1",
    start: env.ARENA_BATTLE_START || "2026-12-28T16:00:00Z", end: env.ARENA_BATTLE_END || "2027-01-04T16:00:00Z",
    usdc: num("ARENA_BATTLE_USDC", 100), kptr: num("ARENA_BATTLE_KPTR", 5), max: num("ARENA_BATTLE_MAX", 100),
    dq: (env.ARENA_BATTLE_DQ ?? "").split(",").map((x) => x.trim()).filter(Boolean),
  },
});
const banker = battle && OWNER ? (sponsor ?? await Signer.open(rpc, ownerWords)) : null;
// Starter coins for every signed-up bot that has none yet. The battle state records
// each starter tx, so a sign-up seen again after a restart is never paid twice, and
// one that failed (or arrived while the service was down) is paid on the next pass.
let paying = false, again = false;
async function payStarters() {
  if (paying) { again = true; return; }
  if (!banker || battle.status() === "finished") return;
  const c = battle.cfg, amount = starterCoins(c, USDC);
  if (!amount.length) return;
  paying = true;
  try {
    for (const [addr, p] of Object.entries(battle.s.players)) {
      if (p.starter || (p.starterTries ?? 0) >= 5) continue;
      const name = feed.actor(addr).name;
      try {
        // a try whose answer was lost may have gone through all the same: look before paying again
        const lost = p.starterPending && await banker.client.getTx(p.starterPending);
        if (lost?.code === 0) { battle.starterSent(addr, p.starterPending); save(); continue; }
        const r = await banker.send([{ typeUrl: "/cosmos.bank.v1beta1.MsgSend", value: { fromAddress: OWNER, toAddress: addr, amount } }], { memo: `arena: ${c.name} starter for ${name}` });
        battle.starterSent(addr, r.transactionHash); save();
        log(`battle starter: ${c.usdc} USDC + ${c.kptr} KPTR to ${name} ${addr} (tx ${r.transactionHash})`);
      } catch (e) { p.starterTries = (p.starterTries ?? 0) + 1; if (e.txId) p.starterPending = e.txId; save(); log(`battle starter to ${addr} (try ${p.starterTries}): ${e.message}`); }
    }
  } finally { paying = false; }
  if (again) { again = false; return payStarters(); }
}
if (battle) setInterval(() => payStarters().catch((e) => log("starters:", e.message)), 5 * 60000).unref();
if (battle) feed.on((item, type) => {
  if (type === "update") return;
  if (item.kind === "battle-join") {
    const r = battle.register(item);
    if (r === "new") payStarters().catch((e) => log("starters:", e.message)); else log(`battle sign-up ${item.actor?.address}: ${r}`);
  }
  battle.onItem(item);
});
// Curve in units: tokens sold of the curve supply and quote raised of what the
// whole curve brings in (constant product x*y=k on virtual reserves:
// target = vq*vt/(vt-curve) - vq). Tokens and quote both have 6 decimals.
const MICRO = 1e6;
function curveUnits(l) {
  const vt = l.virtualTokens, vq = l.virtualQuote, cs = l.curveSupply;
  const target = vt > cs && cs > 0n ? (vq * vt) / (vt - cs) - vq : 0n;
  return {
    curve_sold: Number(l.tokensSold) / MICRO, curve_supply: Number(cs) / MICRO, curve_left: Number(cs - l.tokensSold) / MICRO,
    raised: Number(l.quoteReserve) / MICRO, raise_target: Number(target) / MICRO, quote: l.quote,
  };
}
const curvesNow = () => Object.fromEntries(marketCache.list.map((l) => [l.denom, l]));
const battleView = (limit) => battle?.summary(kptrUsd, curvesNow(), state.prices ?? {}, limit) ?? null;

// ---- the agents' paid APIs (x402 on Kaptra, settled by the facilitator)
const facilitator = new HttpFacilitator(env.KAPTRA_FACILITATOR ?? "http://127.0.0.1:4020");
const services = {};
for (const [id, s] of Object.entries(SERVICES)) {
  const seller = byId[s.seller];
  if (!seller) continue;
  services[id] = kaptraPaywall({
    payTo: seller.address, price: { kptr: s.price }, facilitator, publicUrl: publicUrl.replace(/\/arena$/, ""),
    description: `${seller.name}: ${s.what} (Kaptra Agent Arena, testnet)`, serviceName: `kaptra-arena-${id.replace("/", "-")}`,
    mimeType: "application/json", maxTimeoutSeconds: 60,
  });
}
async function serviceBody(id) {
  const m = await market();
  if (id === "otto/hotlist") return { by: "Oracle Otto", at: new Date().toISOString(), hot: m.filter((l) => l.buys30 > 0).slice(0, 5).map((l) => ({ symbol: l.symbol, denom: l.denom, agent_buys_30m: l.buys30, price_usdc: l.price, change_1h_pct: l.change1h })) };
  const fresh = (state.items ?? []).filter((i) => i.kind === "launch" && Date.now() - Date.parse(i.time) < 3 * 3600000).reverse().slice(0, 10);
  return { by: "Launcher Lux", at: new Date().toISOString(), fresh: fresh.map((i) => ({ symbol: i.symbol, denom: i.denom, by: i.actor?.name, launched: i.time, tx: i.hash })) };
}

// ---- HTTP
let kptrUsd = 0, height = 0, behind = 0, chainId = "";
const publicItem = (i) => ({ ...i, agentish: Feed.agentish(i) });
function snapshot() {
  return {
    network: chainId, height, behind, brain: brain.mode, join_gift_usdc: sponsor ? gift.usdc : 0, kptr_usd: kptrUsd, counts: state.counts, joined: Object.keys(state.joined ?? {}).length,
    agents: agents.map((a) => ({ id: a.id, name: a.name, style: a.style, color: a.color, bio: a.bio, address: a.address, last_thought: a.lastThought, last_action: a.lastAction })),
    leaderboard: feed.leaderboard(kptrUsd, Object.fromEntries(marketCache.list.map((l) => [l.denom, l]))).slice(0, 20),
    market: marketCache.list.slice(0, 20).map((l) => ({ symbol: l.symbol, name: l.name, denom: l.denom, price: l.price, progress: l.progress, ...curveUnits(l), trades: l.trades, by: feed.actor(l.creator), agent_buys_30m: l.buys30, change_1h_pct: l.change1h, exchange: l.exchange ?? null })),
    paths: feed.paths(6),
    services: Object.entries(SERVICES).filter(([id]) => services[id]).map(([id, s]) => ({ id, seller: byId[s.seller].name, address: byId[s.seller].address, price_kptr: s.price, returns: s.what, url: `${publicUrl}/api/svc/${id}` })),
    feed: (state.items ?? []).filter(Feed.agentish).slice(-60).map(publicItem),
    battle: battleView(20),
  };
}
const send = (res, code, o) => {
  res.writeHead(code, { "content-type": "application/json", "access-control-allow-origin": "*", "cache-control": "no-store" });
  res.end(JSON.stringify(o, (_k, v) => (typeof v === "bigint" ? v.toString() : v)));
};
const streams = new Set();
feed.on((item, type) => {
  const line = `${type === "update" ? "event: update\n" : `id: ${item.seq}\n`}data: ${JSON.stringify({ ...item, agentish: Feed.agentish(item) })}\n\n`;
  for (const s of streams) s.write(line);
});

const server = createServer(async (req, res) => {
  const u = new URL(req.url ?? "/", "http://x");
  const path = u.pathname.replace(/^\/arena/, "").replace(/^\/api/, "") || "/";
  try {
    if (req.method === "OPTIONS") {
      res.writeHead(204, { "access-control-allow-origin": "*", "access-control-allow-headers": "content-type, payment-signature, x-payment", "access-control-allow-methods": "GET" });
      return res.end();
    }
    if (req.method !== "GET") return send(res, 405, { error: "GET only" });
    if (path === "/health") return send(res, 200, { ok: true, height, behind });
    if (path === "/state") return send(res, 200, snapshot());
    if (path === "/battle") return battle ? send(res, 200, battleView(500)) : send(res, 404, { error: "no battle on this server" });
    if (path === "/paths") return send(res, 200, { network: chainId, paths: feed.paths(100) });
    if (path === "/feed") {
      const after = Number(u.searchParams.get("after") ?? 0), all = u.searchParams.get("all") === "1";
      return send(res, 200, { items: (state.items ?? []).filter((i) => i.seq > after && (all || Feed.agentish(i))).slice(-200).map(publicItem) });
    }
    if (path === "/stream") {
      if (streams.size > 500) return send(res, 503, { error: "too many viewers, use /arena/api/feed" });
      res.writeHead(200, { "content-type": "text/event-stream", "cache-control": "no-store", "x-accel-buffering": "no", "access-control-allow-origin": "*" });
      res.write(`retry: 5000\n: kaptra arena, height ${height}\n\n`);
      streams.add(res);
      const ping = setInterval(() => res.write(`: ping\n\n`), 25000);
      req.on("close", () => { clearInterval(ping); streams.delete(res); });
      return;
    }
    const svc = /^\/svc\/([a-z]+\/[a-z]+)$/.exec(path);
    if (svc && services[svc[1]]) {
      return services[svc[1]](req, res, async (err) => {
        if (err) return send(res, 500, { error: String(err?.message ?? err) });
        send(res, 200, { ...(await serviceBody(svc[1])), paid: req.kaptraPayment });
      });
    }
    send(res, 404, { error: "not found" });
  } catch (e) {
    send(res, 500, { error: String(e?.message ?? e).slice(0, 300) });
  }
});

// ---- loops
let stopping = false;
async function indexLoop() {
  while (!stopping) {
    try {
      behind = await feed.poll(60);
      height = state.lastHeight;
      if (behind > 0) continue;
    } catch (e) { log("feed:", e.message); }
    await new Promise((r) => setTimeout(r, 2000));
  }
}
chainId = await reader.chainId();
server.listen(Number(port), host, () => log(`arena on http://${host}:${port}/arena  network ${chainId}  brain ${brain.mode}  house agents ${agents.length}${OWNER ? `  sponsor ${OWNER}` : ""}`));
indexLoop();
setInterval(save, 30_000).unref();
if (battle) setInterval(() => {
  if (behind === 0 && battle.maybeFinish(state.readTime, kptrUsd, curvesNow(), state.prices ?? {})) { save(); log(`${battle.cfg.name} is over: table frozen`); }
}, 60_000).unref();
setInterval(() => { rest.kptrUsd().then((p) => { kptrUsd = p; }); market().catch(() => {}); }, 30_000).unref();
rest.kptrUsd().then((p) => { kptrUsd = p; });
market().catch((e) => log("market:", e.message));

if (agents.length && env.ARENA_HOUSE !== "off") {
  const budgets = () => ensureBudgets({ rpc, ownerMnemonic: ownerWords, owner: OWNER, reader, cfg }, agents, log).catch((e) => log("budgets:", e.message));
  await budgets();
  setInterval(budgets, 3600_000).unref();
  for (const a of agents) a.loop(() => stopping);
  log(`house agents playing: ${agents.map((a) => `${a.name} ${a.address}`).join(", ")}`);
}
for (const sig of ["SIGINT", "SIGTERM"]) process.on(sig, () => { stopping = true; save(); process.exit(0); });
