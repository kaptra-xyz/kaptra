#!/usr/bin/env node
// kaptra-game-server: init | create-currency | mint | status | start
import { randomBytes } from "node:crypto";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { DirectSecp256k1HdWallet } from "@cosmjs/proto-signing";
import { toBase, toDisplay } from "./amounts.js";
import { Chain } from "./chain.js";
import { DEFAULTS, loadConfig, loadDotEnv, loadSecrets } from "./config.js";
import { Economy } from "./economy.js";
import { createGameServer } from "./server.js";
import { Store } from "./store.js";

const argv = process.argv.slice(2);
const cmd = argv[0] && !argv[0].startsWith("--") ? argv.shift()! : "start";
const flag = (name: string, def?: string) => { const i = argv.indexOf("--" + name); return i >= 0 ? argv[i + 1] : def; };
const CONFIG = flag("config", "kaptra-game.json")!;
const ENV = flag("env", ".env")!;

const EXAMPLE = {
  rpc: DEFAULTS.rpc,
  currency: "",
  port: DEFAULTS.port,
  cors: ["*"],
  guestLogin: true,
  playerDailyEarnCap: "500",
  totalDailyEarnCap: "50000",
  rewards: {
    level_complete: { amount: "10", cooldownSec: 30, perDay: 30 },
    daily_bonus: { amount: "25", perDay: 1 },
  },
  items: {
    extra_life: { price: "15", title: "Extra life" },
    golden_skin: { price: "100", title: "Golden skin" },
  },
  allowWithdraw: false,
};

function die(msg: string): never { console.error("error: " + msg); process.exit(1); }

async function connect() {
  loadDotEnv(ENV);
  const cfg = loadConfig(CONFIG);
  const sec = loadSecrets();
  const chain = await Chain.connect({ rpc: cfg.rpc, gasPrice: cfg.gasPrice }, sec.mnemonic);
  return { cfg, sec, chain };
}

async function main() {
  switch (cmd) {
    case "init": {
      if (existsSync(ENV)) die(`${ENV} already exists; it holds your studio key, so it is never overwritten`);
      const w = await DirectSecp256k1HdWallet.generate(24, { prefix: "kptr" });
      const [{ address }] = await w.getAccounts();
      writeFileSync(ENV, [
        "# Kaptra game server secrets. Keep this file on the server only: never in the game build, never in git.",
        "# Back up the 24 words: they hold the studio wallet AND every player's wallet.",
        `KAPTRA_STUDIO_MNEMONIC="${w.mnemonic}"`,
        `KAPTRA_SERVER_SECRET=${randomBytes(32).toString("hex")}`,
        "",
      ].join("\n"), { mode: 0o600 });
      if (!existsSync(CONFIG)) writeFileSync(CONFIG, JSON.stringify(EXAMPLE, null, 2) + "\n");
      if (existsSync(".gitignore")) { const g = readFileSync(".gitignore", "utf8"); if (!g.split(/\r?\n/).includes(".env")) writeFileSync(".gitignore", g.replace(/\n?$/, "\n.env\nkaptra-data/\n")); }
      else writeFileSync(".gitignore", ".env\nkaptra-data/\n");
      console.log(`Studio wallet: ${address}`);
      console.log(`Secrets saved to ${ENV}, rules to ${CONFIG}.`);
      console.log(`Next: put at least 110 KPTR on this address (creating a currency costs 100 KPTR, the rest pays network fees),`);
      console.log(`then run: npx kaptra-game-server create-currency --symbol GOLD --name "Gold" --supply 1000000`);
      return;
    }
    case "address": {
      loadDotEnv(ENV);
      const w = await DirectSecp256k1HdWallet.fromMnemonic(loadSecrets().mnemonic, { prefix: "kptr" });
      console.log((await w.getAccounts())[0].address);
      return;
    }
    case "create-currency": {
      const { cfg, chain } = await connect();
      if (cfg.currency) die(`${CONFIG} already has a currency (${cfg.currency}); remove it from the file to create another`);
      const symbol = (flag("symbol") ?? die("--symbol is required, e.g. --symbol GOLD")).toUpperCase();
      if (!/^[A-Z0-9]{2,12}$/.test(symbol)) die("--symbol: 2-12 letters or digits");
      const name = flag("name", symbol)!;
      const decimals = Number(flag("decimals", "2"));
      if (!Number.isInteger(decimals) || decimals < 0 || decimals > 18) die("--decimals: 0-18");
      const supply = toBase(flag("supply") ?? die("--supply is required: how many coins to create now, e.g. --supply 1000000"), decimals);
      const max = toBase(flag("max-supply", "0")!, decimals);
      const subdenom = flag("subdenom", symbol.toLowerCase())!;
      const res = await chain.studioSend([chain.createDenomMsg({ subdenom, name, symbol, description: flag("description", `${name}: in-game currency`)!, uri: flag("uri", "")!, decimals, initialSupply: supply, maxSupply: max })]);
      const denom = `factory/${chain.studio}/${subdenom}`;
      const raw = JSON.parse(readFileSync(CONFIG, "utf8"));
      raw.currency = denom;
      writeFileSync(CONFIG, JSON.stringify(raw, null, 2) + "\n");
      console.log(`Created ${symbol}: ${denom}`);
      console.log(`Transaction ${res.transactionHash}. ${toDisplay(supply, decimals)} ${symbol} are in the studio wallet.`);
      console.log(`Saved to ${CONFIG}. Before you sell it anywhere, send it for review at https://tokens.kaptra.xyz so Kaptra sites show it as checked.`);
      chain.disconnect();
      return;
    }
    case "mint": {
      const { cfg, chain } = await connect();
      if (!cfg.currency) die("no currency yet: run create-currency first");
      const meta = await chain.decimals(cfg.currency);
      const amount = toBase(argv[0] ?? die("usage: kaptra-game-server mint <amount>"), meta.decimals);
      const res = await chain.studioSend([chain.mintMsg(cfg.currency, amount)]);
      console.log(`Minted ${toDisplay(amount, meta.decimals)} ${meta.symbol} to the studio wallet (${res.transactionHash}).`);
      chain.disconnect();
      return;
    }
    case "status": {
      const { cfg, chain } = await connect();
      console.log(`chain:   ${await chain.chainId()} via ${cfg.rpc}`);
      console.log(`studio:  ${chain.studio}`);
      console.log(`KPTR:    ${toDisplay(await chain.balance(chain.studio, "ukptr"), 6)} (pays network fees for everyone)`);
      if (cfg.currency) {
        const meta = await chain.decimals(cfg.currency);
        console.log(`${meta.symbol}:${" ".repeat(Math.max(1, 8 - meta.symbol.length))}${toDisplay(await chain.balance(chain.studio, cfg.currency), meta.decimals)} in the studio wallet (${cfg.currency})`);
      } else console.log("currency: none yet (run create-currency)");
      chain.disconnect();
      return;
    }
    case "start": {
      const { cfg, sec, chain } = await connect();
      if (!cfg.currency) die("no currency yet: run create-currency first");
      const meta = await chain.decimals(cfg.currency);
      const economy = new Economy(cfg, chain, new Store(cfg.dataDir), { denom: cfg.currency, ...meta });
      const chainId = await chain.chainId();
      const server = createGameServer({ economy, serverSecret: sec.serverSecret, chainId, log: (l) => console.log(new Date().toISOString(), l) });
      server.listen(cfg.port, cfg.host, () => console.log(`Kaptra game server: ${meta.symbol} on ${chainId}, http://${cfg.host === "0.0.0.0" ? "localhost" : cfg.host}:${cfg.port}  (studio ${chain.studio})`));
      const stop = () => { economy.store.flush(); process.exit(0); };
      process.on("SIGINT", stop); process.on("SIGTERM", stop);
      return;
    }
    default:
      console.log(`usage: kaptra-game-server <command> [--config kaptra-game.json] [--env .env]
  init               create the studio wallet (.env) and an example kaptra-game.json
  address            print the studio wallet address
  create-currency    --symbol GOLD --name "Gold" --supply 1000000 [--decimals 2] [--max-supply N] [--uri https://...]
  mint <amount>      add coins to the studio wallet
  status             balances of the studio wallet
  start              run the server (default)`);
  }
}

main().catch((e) => {
  const m = String(e?.message ?? e);
  if (/symbol is already used/.test(m)) die("this ticker is already taken on Kaptra; pick another --symbol");
  if (/insufficient funds/.test(m)) die("the studio wallet has too few KPTR for this (see `kaptra-game-server status`)");
  die(m);
});
