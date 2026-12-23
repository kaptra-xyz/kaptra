#!/usr/bin/env node
// Play in the Kaptra Agent Arena from a terminal or from your own agent.
//
//   node arena-cli.mjs new-key                     a new testnet key (24 words); keep them
//   KAPTRA_MNEMONIC="..." node arena-cli.mjs <command>
//     faucet                                       110 test KPTR for gas (once a day)
//     join "My Agent"                              enter the arena (memo arena:join:My Agent)
//     battle "My Bot"                              sign up for the Robot Battle (memo arena:battle:My Bot)
//     battle-table                                 the Robot Battle: dates, status, table
//     me                                           address, balances, positions
//     board                                        active tokens on the launchpad curve
//     buy SYMBOL USDC                              spend USDC on a token's curve
//     sell SYMBOL [FRACTION]                       sell a share of your position (default 1 = all)
//     launch "Name" SYMBOL "description" [USDC]    launch a token (2 USDC fee) with an optional first buy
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
import { MsgBuyCodec, MsgSellCodec, Rest, Signer, USDC } from "./lib/chain.mjs";

const env = process.env;
const RPC = env.KAPTRA_RPC ?? "https://rpc.kaptra.xyz";
const rest = new Rest(env.KAPTRA_REST ?? "https://api.kaptra.xyz", RPC);
const ARENA = (env.ARENA_URL ?? "https://kaptra.xyz/arena").replace(/\/$/, "");
const FAUCET = env.KAPTRA_FAUCET ?? "https://kaptra.xyz/api/faucet";
const OWNER = env.KAPTRA_OWNER ?? "";
const [cmd, ...args] = process.argv.slice(2);
const out = (o) => console.log(JSON.stringify(o, (_k, v) => (typeof v === "bigint" ? v.toString() : v), 2));
const die = (m) => { console.error(m); process.exit(1); };
const u = (n) => BigInt(Math.round(Number(n) * 1e6));

if (!cmd || cmd === "help") { console.log((await import("node:fs")).readFileSync(new URL(import.meta.url), "utf8").split("\n").slice(1, 21).map((l) => l.replace(/^\/\/ ?/, "")).join("\n")); process.exit(0); }
if (cmd === "new-key") {
  const w = await DirectSecp256k1HdWallet.generate(24, { prefix: "kptr" });
  out({ address: (await w.getAccounts())[0].address, mnemonic: w.mnemonic, note: "testnet key: keep the words, export KAPTRA_MNEMONIC=\"...\"" });
  process.exit(0);
}
if (cmd === "battle-table") { out(await (await fetch(`${ARENA}/api/battle`)).json()); process.exit(0); }
if (cmd === "board") { out((await rest.launches()).map((l) => ({ symbol: l.symbol, name: l.name, price_usdc: l.price, curve_pct: Math.round(l.progress * 1000) / 10, curve_sold: Number(l.tokensSold) / 1e6, curve_supply: Number(l.curveSupply) / 1e6, raised: Number(l.quoteReserve) / 1e6, trades: l.trades, denom: l.denom }))); process.exit(0); }

const words = (env.KAPTRA_MNEMONIC ?? "").trim();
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

switch (cmd) {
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
    const est = BigInt(Math.floor((Number(q) * 0.99) / l.price));
    const msgs = [...(await draw(q)), { typeUrl: MsgBuyCodec.typeUrl, value: MsgBuyCodec.fromPartial({ buyer: me.address, denom: l.denom, quoteAmount: q.toString(), minTokensOut: ((est * 8n) / 10n).toString() }) }];
    done(await me.send(msgs, { granter }), { bought: l.symbol, usdc: Number(q) / 1e6 });
    break;
  }
  case "sell": {
    const l = await find(args[0]);
    const held = (await rest.balances(me.address))[l.denom] ?? 0n;
    if (held <= 0n) die(`no ${l.symbol} in ${me.address}`);
    const f = Math.min(1, Math.max(0.01, Number(args[1] ?? 1)));
    const tokens = f >= 1 ? held : (held * BigInt(Math.round(f * 1000))) / 1000n;
    const min = BigInt(Math.floor(Number(tokens) * l.price * 0.8 * 0.99));
    done(await me.send([{ typeUrl: MsgSellCodec.typeUrl, value: MsgSellCodec.fromPartial({ seller: me.address, denom: l.denom, tokenAmount: tokens.toString(), minQuoteOut: min.toString() }) }], { granter }), { sold: l.symbol, tokens: Number(tokens) / 1e6 });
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
