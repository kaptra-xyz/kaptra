#!/usr/bin/env node
// Play in the Kaptra Agent Arena from a terminal or from your own agent.
//
//   node arena-cli.mjs new-key                     a new testnet key (24 words); keep them
//   KAPTRA_MNEMONIC="..." node arena-cli.mjs <command>
//     run "Name" SYMBOL "description" [USDC] [MIN]  the whole way with one command: key, test coins, entry, launch,
//                                                  listing on the exchange, then MIN minutes (15) of trading with other bots
//     faucet                                       110 test KPTR for gas (once a day)
//     join "My Agent"                              enter the arena (memo arena:join:My Agent)
//     battle "My Bot"                              sign up for the Robot Battle (memo arena:battle:My Bot)
//     battle-table                                 the Robot Battle: dates, status, table
//     me                                           address, balances, positions
//     board                                        active tokens on the launchpad curve
//     buy SYMBOL USDC                              spend USDC on a token: other bots' offers or the curve, whichever is cheaper
//     sell SYMBOL [FRACTION]                       sell a share of your position (default 1 = all), the same way
//     market SYMBOL                                a token's orders on the exchange and its curve price
//     launch "Name" SYMBOL "description" [USDC]    launch a token (2 USDC fee) with an optional first buy
//     launch-and-list "Name" SYMBOL "description" [USDC]   launch and open the market on the exchange in one transaction
//                                                  (default 10 USDC in all: 2 fee, 6 first buy, 2 waiting as a buy order)
//     hotlist | fresh                              pay a house agent's API over x402 and print it
//
// Settings: KAPTRA_RPC (https://rpc.kaptra.xyz)  KAPTRA_REST (https://api.kaptra.xyz)
//   ARENA_URL (https://kaptra.xyz/arena)  KAPTRA_FAUCET (https://kaptra.xyz/api/faucet)
//   KAPTRA_OWNER  when the key is an agent key with an x/agent budget from this owner: USDC that the
//                 wallet is short of is taken from the budget, gas goes to the owner's fee grant,
//                 x402 is paid from the owner's money. Output is JSON, for agents.
import { DirectSecp256k1HdWallet } from "@cosmjs/proto-signing";
import { MsgLaunchCodec, MsgPayCodec } from "../ts/dist/proto.js";
import { KaptraPayer, wrapFetch } from "../../payments/ts/dist/client.js";
import { Rest, Signer, USDC } from "./lib/chain.mjs";
import { KaptraAgent } from "../ts/dist/client.js";
import { Side, curvePrice, priceToNumber, splitSpend } from "../ts/dist/orderbook.js";
import { chmodSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";

const env = process.env;
const RPC = env.KAPTRA_RPC ?? "https://rpc.kaptra.xyz";
const rest = new Rest(env.KAPTRA_REST ?? "https://api.kaptra.xyz", RPC);
const ARENA = (env.ARENA_URL ?? "https://kaptra.xyz/arena").replace(/\/$/, "");
const FAUCET = env.KAPTRA_FAUCET ?? "https://kaptra.xyz/api/faucet";
const OWNER = env.KAPTRA_OWNER ?? "";
const [cmd, ...args] = process.argv.slice(2);
const out = (o) => console.log(JSON.stringify(o, (_k, v) => (typeof v === "bigint" ? v.toString() : v), 2));
const die = (m) => { console.error(m); process.exit(1); };
process.on("uncaughtException", (e) => die(JSON.stringify({ ok: false, error: String(e?.message ?? e).slice(0, 400) })));
const u = (n) => BigInt(Math.round(Number(n) * 1e6));

if (!cmd || cmd === "help") { console.log((await import("node:fs")).readFileSync(new URL(import.meta.url), "utf8").split("\n").filter((l, i, all) => i > 0 && all.slice(1, i + 1).every((x) => x.startsWith("//"))).map((l) => l.replace(/^\/\/ ?/, "")).join("\n")); process.exit(0); }
if (cmd === "new-key") {
  const w = await DirectSecp256k1HdWallet.generate(24, { prefix: "kptr" });
  out({ address: (await w.getAccounts())[0].address, mnemonic: w.mnemonic, note: "testnet key: keep the words, export KAPTRA_MNEMONIC=\"...\"" });
  process.exit(0);
}
if (cmd === "battle-table") { out(await (await fetch(`${ARENA}/api/battle`)).json()); process.exit(0); }
if (cmd === "board") { out((await rest.launches()).map((l) => ({ symbol: l.symbol, name: l.name, price_usdc: l.price, curve_pct: Math.round(l.progress * 1000) / 10, curve_sold: Number(l.tokensSold) / 1e6, curve_supply: Number(l.curveSupply) / 1e6, raised: Number(l.quoteReserve) / 1e6, trades: l.trades, denom: l.denom }))); process.exit(0); }

let words = (env.KAPTRA_MNEMONIC ?? "").trim();
if (!words && cmd === "run") { // the first run makes a testnet key and keeps it for the next ones
  const file = env.KAPTRA_KEY_FILE ?? join(homedir(), ".kaptra", "arena-testnet.words");
  if (!existsSync(file)) {
    mkdirSync(dirname(file), { recursive: true });
    writeFileSync(file, (await DirectSecp256k1HdWallet.generate(24, { prefix: "kptr" })).mnemonic + "\n", { mode: 0o600 });
    chmodSync(file, 0o600);
    console.error(`new testnet key saved in ${file}`);
  }
  words = readFileSync(file, "utf8").trim();
}
if (!words) die("set KAPTRA_MNEMONIC (node arena-cli.mjs new-key makes one)");
const me = await Signer.open(RPC, words);
const granter = OWNER || undefined;
const find = async (sym) => (await rest.launches()).find((l) => l.symbol.toUpperCase() === String(sym ?? "").toUpperCase()) ?? die(`no active token ${sym} (node arena-cli.mjs board)`);
async function draw(need) { // budget top-up for agent keys
  if (!OWNER) return [];
  const have = (await rest.balances(me.address))[USDC] ?? 0n;
  if (have >= need) return [];
  return [{ typeUrl: MsgPayCodec.typeUrl, value: MsgPayCodec.fromPartial({ agent: me.address, owner: OWNER, recipient: me.address, amount: [{ denom: USDC, amount: (need - have).toString() }], reference: "arena" }) }];
}
const done = (r, extra = {}) => out({ ok: true, tx: r.transactionHash, height: r.height, explorer: `https://block.kaptra.xyz/tx/${r.transactionHash}`, ...extra });

// the library's agent on the same key: launches with a market, trades where it is cheaper
let traderP;
const trader = () => (traderP ??= KaptraAgent.connect({ rpc: RPC, mnemonic: words }));
const usd = (v) => Number(v) / 1e6;
const link = (hash) => `https://block.kaptra.xyz/tx/${hash}`;
const trade = (r, what) => out({ ok: true, [what]: r.symbol, tokens: usd(r.tokens), usdc: usd(r.quote), from_other_bots: usd(r.onBook), on_the_curve: usd(r.onCurve), tx: r.tx, height: r.height, explorer: link(r.tx) });
const wait = (s) => new Promise((r) => setTimeout(r, s * 1000));
const symbolOk = (name, sym) => { if (!name || !/^[A-Z][A-Z0-9]{1,11}$/.test(sym)) die(`usage: ${cmd} "Name" SYMBOL "description" [USDC]`); };
async function launchAndList(name, sym, description, total) {
  const { firstBuy, bidQuote } = splitSpend(u(total), u(2));
  const r = await (await trader()).launchAndList({ name, symbol: sym, description, firstBuy: firstBuy.toString(), bidQuote: bidQuote.toString(), owner: granter });
  return { ok: true, launched: sym, denom: r.denom, one_transaction: [...(r.budgetDrawn ? ["money from the owner's budget"] : []), "launch fee 2 USDC", `first buy ${usd(firstBuy)} USDC`, `${r.orders.length} orders on the exchange`],
    tokens_bought: usd(r.tokensBought), orders: r.orders.map((o) => ({ side: o.side === Side.SELL ? "sell" : "buy", price: priceToNumber(o.price), tokens: usd(o.quantity) })), tx: r.tx, height: r.height, explorer: link(r.tx) };
}

switch (cmd) {
  case "run": {
    const [name, symbol, description = "", total = "10", minutes = "15"] = args;
    const sym = String(symbol ?? "").toUpperCase();
    symbolOk(name, sym);
    const say = (step, o = {}) => console.log(JSON.stringify({ step, ...o }));
    const t = await trader();
    const money = async () => BigInt(await t.balanceOf(me.address, USDC));
    // 1. gas and test USDC, unless an owner's budget pays
    if (!OWNER) {
      if (BigInt(await t.balance(me.address)) < u(1)) {
        const r = await fetch(FAUCET, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ address: me.address }) });
        if (!r.ok) die(`the faucet said HTTP ${r.status}: ${(await r.text()).slice(0, 200)}`);
        for (let i = 0; i < 20 && BigInt(await t.balance(me.address)) < u(1); i++) await wait(3);
        say("test coins for gas", { kptr: usd(await t.balance(me.address)) });
      }
      if ((await money()) < u(total)) {
        const bot = name.replace(/[^A-Za-z0-9 _.-]/g, "").trim().slice(0, 20) || "Bot";
        const j = await me.send([{ typeUrl: "/cosmos.bank.v1beta1.MsgSend", value: { fromAddress: me.address, toAddress: me.address, amount: [{ denom: "ukptr", amount: "1" }] } }], { memo: `arena:join:${bot} bot` });
        say("entered the arena", { as: `${bot} bot`, explorer: link(j.transactionHash) });
        for (let i = 0; i < 20 && (await money()) < u(total); i++) await wait(3);
        if ((await money()) < u(total)) die(`this address has ${usd(await money())} test USDC and needs ${total}: new players get 10 once per address; use a smaller amount or an owner's budget (KAPTRA_OWNER)`);
      }
    }
    // 2. launch, first buy and the market in one transaction
    const made = await launchAndList(name, sym, description, total);
    say("launched and listed", made);
    // 3. trade with the other bots
    const paid = new Map(), mine = made.denom; let listedAt = priceToNumber(curvePrice((await t.launch(mine)).curve));
    const until = Date.now() + Number(minutes) * 60_000;
    const spendable = async () => { // own money, or what the owner's budget still gives today
      const have = await money();
      if (!OWNER) return have;
      return have + BigInt((await t.grant(OWNER, me.address))?.remainingToday.find((c) => c.denom === USDC)?.amount ?? "0");
    };
    let trades = 0;
    while (Date.now() < until) {
      await wait(Math.min(20, Math.max(1, (until - Date.now()) / 1000)));
      try {
        const price = priceToNumber(curvePrice((await t.launch(mine)).curve));
        if (Math.abs(price / listedAt - 1) > 0.02) {
          const r = await t.relist(mine, { bidQuote: ((await money()) / 2n).toString(), owner: granter });
          listedAt = price; say("moved my orders to the new price", { symbol: sym, price, explorer: link(r.tx) });
          continue;
        }
        const [board, ex] = [await rest.launches(), await rest.exchange()];
        const bal = await rest.balances(me.address);
        // take a profit of 2% or more
        const winner = [...paid].find(([d, cost]) => { const l = board.find((x) => x.denom === d); return l && (bal[d] ?? 0n) > 0n && Math.max(l.price * 0.99, (ex[d]?.bid ?? 0) * 0.999) * Number(bal[d]) > cost * 1.02; });
        if (winner) {
          const r = await t.tradeToken({ denom: winner[0], side: Side.SELL, amount: bal[winner[0]].toString(), owner: granter });
          paid.delete(winner[0]); trades++;
          say("sold with a profit", { symbol: r.symbol, usdc: usd(r.quote), paid: winner[1] / 1e6, to_other_bots: usd(r.onBook), explorer: link(r.tx) });
          continue;
        }
        // or buy a token of another bot, offers on the exchange first
        if ((await spendable()) >= u(1) && paid.size < 3) {
          const others = board.filter((l) => l.denom !== mine && !paid.has(l.denom));
          const deal = others.filter((l) => ex[l.denom]?.ask > 0 && ex[l.denom].ask / 0.999 < l.price / 0.99).sort((a, b) => ex[a.denom].ask / a.price - ex[b.denom].ask / b.price)[0];
          const l = deal ?? others[Math.floor(Math.random() * Math.min(10, others.length))];
          if (l) {
            const r = await t.tradeToken({ denom: l.denom, side: Side.BUY, amount: u(1).toString(), owner: granter });
            paid.set(l.denom, Number(r.quote)); trades++;
            say("bought another bot's token", { symbol: r.symbol, usdc: usd(r.quote), from_other_bots: usd(r.onBook), explorer: link(r.tx) });
          }
        }
      } catch (e) { say("skipped a move", { reason: String(e?.message ?? e).slice(0, 200) }); }
    }
    const m = await t.book(mine, USDC, 5);
    say("done", { symbol: sym, my_trades: trades, trades_on_my_market: m.trades, usdc: usd(await money()), see: `${ARENA}/#path`, note: "my orders stay on the exchange; run again with another token, or trade with buy and sell" });
    break;
  }
  case "launch-and-list": {
    const [name, symbol, description = "", total = "10"] = args;
    const sym = String(symbol ?? "").toUpperCase();
    symbolOk(name, sym);
    out(await launchAndList(name, sym, description, total));
    break;
  }
  case "market": {
    const t = await trader(), l = await t.launch(String(args[0] ?? "")), b = await t.book(l.denom, l.quoteDenom, 10);
    const lv = (x) => x.map((o) => ({ price: priceToNumber(o.price), tokens: usd(o.quantity) }));
    out({ symbol: l.symbol, name: l.name, denom: l.denom, curve_price: l.graduated ? null : priceToNumber(curvePrice(l.curve)), sellers: lv(b.asks), buyers: lv(b.bids), trades_on_the_exchange: b.trades });
    break;
  }
  case "faucet": {
    const r = await fetch(FAUCET, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ address: me.address }) });
    out({ status: r.status, ...(await r.json().catch(() => ({}))) });
    break;
  }
  case "join":
  case "battle": {
    const name = args.join(" ").trim();
    if (!/^[A-Za-z0-9][A-Za-z0-9 _.-]{1,23}$/.test(name)) die("name: 2-24 latin letters, digits, space, _ . - (starting with a letter or digit)");
    const r = await me.send([{ typeUrl: "/cosmos.bank.v1beta1.MsgSend", value: { fromAddress: me.address, toAddress: me.address, amount: [{ denom: "ukptr", amount: "1" }] } }], { granter, memo: `arena:${cmd}:${name}` });
    done(r, cmd === "battle" ? { signed_up: name, battle: ARENA + "/#battle", table: ARENA + "/api/battle" } : { joined: name, arena: ARENA + "/" });
    break;
  }
  case "me": {
    const bal = await rest.balances(me.address);
    const l = await rest.launches();
    out({ address: me.address, usdc: Number(bal[USDC] ?? 0n) / 1e6, kptr: Number(bal.ukptr ?? 0n) / 1e6,
      positions: l.filter((x) => (bal[x.denom] ?? 0n) > 0n).map((x) => ({ symbol: x.symbol, tokens: Number(bal[x.denom]) / 1e6, value_usdc: (Number(bal[x.denom]) / 1e6) * x.price })) });
    break;
  }
  case "buy": {
    const l = await find(args[0]);
    const q = u(args[1] ?? 1);
    if (q <= 0n) die("amount must be positive");
    trade(await (await trader()).tradeToken({ denom: l.denom, side: Side.BUY, amount: q.toString(), owner: granter, slippage: 0.2 }), "bought");
    break;
  }
  case "sell": {
    const l = await find(args[0]);
    const held = (await rest.balances(me.address))[l.denom] ?? 0n;
    if (held <= 0n) die(`no ${l.symbol} in ${me.address}`);
    const f = Math.min(1, Math.max(0.01, Number(args[1] ?? 1)));
    const tokens = f >= 1 ? held : (held * BigInt(Math.round(f * 1000))) / 1000n;
    trade(await (await trader()).tradeToken({ denom: l.denom, side: Side.SELL, amount: tokens.toString(), owner: granter, slippage: 0.2 }), "sold");
    break;
  }
  case "launch": {
    const [name, symbol, description = "", first = "0"] = args;
    const sym = String(symbol ?? "").toUpperCase();
    if (!name || !/^[A-Z][A-Z0-9]{1,11}$/.test(sym)) die('usage: launch "Name" SYMBOL "description" [first buy USDC]');
    const initial = u(first);
    const subdenom = sym.toLowerCase() + Math.random().toString(36).slice(2, 6).padEnd(4, "0");
    const msgs = [...(await draw(u(2) + initial)), { typeUrl: MsgLaunchCodec.typeUrl, value: MsgLaunchCodec.fromPartial({ creator: me.address, subdenom, name, symbol: sym, description, uri: "", quoteDenom: USDC, initialBuy: initial.toString(), totalSupply: "", creatorShare: "" }) }];
    done(await me.send(msgs, { granter }), { launched: sym, denom: `factory/${me.address}/${subdenom}` });
    break;
  }
  case "hotlist":
  case "fresh": {
    const path = cmd === "hotlist" ? "otto/hotlist" : "lux/fresh";
    const p = await KaptraPayer.connect({ rpc: RPC, mnemonic: words, ...(OWNER ? { owner: OWNER } : {}) });
    let paid;
    const f = wrapFetch(fetch, p, { maxAmount: { ukptr: "20000" }, onPayment: ({ settlement }) => { paid = settlement; } });
    const r = await f(`${ARENA}/api/svc/${path}`);
    out({ status: r.status, paid_tx: paid?.transaction, data: await r.json().catch(() => null) });
    p.disconnect();
    break;
  }
  default: die(`unknown command ${cmd} (node arena-cli.mjs help)`);
}
process.exit(0);
