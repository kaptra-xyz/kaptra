#!/usr/bin/env node
// kaptra-facilitator: runs an x402 facilitator for Kaptra, and optionally for
// USDC on Circle's Arc (x402 "exact" with EIP-3009).
//   KAPTRA_RPC   node RPC (default http://127.0.0.1:26657)
//   PORT         default 4020;  HOST default 127.0.0.1
//   KAPTRA_CLAIMS_DIR  where settlement claims are kept (default ./claims).
//                Every instance settling for the same merchants must share it.
//   KAPTRA_REQUIRE_SETTLEMENT_ID=1  refuse settle requests without extra.settlementId
// Kaptra's main network next to the first one (optional):
//   KAPTRA_MAINNET_RPC            its node; the facilitator refuses a node of another chain
//   KAPTRA_MAINNET_CHAIN_ID       default kaptra-mainnet-1
//   KAPTRA_SPONSOR_MNEMONIC_FILE  key that pays the gas there for agents with dollars and no KPTR
//   KAPTRA_SPONSOR_STATE          where its allowances are remembered (default ./sponsor.json)
//   KAPTRA_SPONSOR_DAILY_KPTR     most KPTR in allowances per 24 hours (default 10)
// Arc (all optional; Arc is off without a key):
//   ARC_NETWORK          eip155:5042002 (testnet, default) or eip155:5042 (mainnet)
//   ARC_RPC              default the network's public RPC
//   ARC_FACILITATOR_KEY  0x private key that pays the gas (or ARC_FACILITATOR_KEY_FILE)
//   ARC_LEDGER           settled Arc payments, one JSON line each (default ./arc-payments.jsonl)
import { readFileSync } from "node:fs";
import { FileClaimStore } from "./claims.js";
import { FeegrantSponsor } from "./sponsor.js";
import { EvmFacilitator, EvmLedger } from "./evm-facilitator.js";
import { ARC_TESTNET, evmNetworkInfo } from "./evm.js";
import { KaptraFacilitator, serveFacilitator } from "./facilitator.js";

const env = process.env;
const rpc = env.KAPTRA_RPC ?? "http://127.0.0.1:26657";
const port = Number(env.PORT ?? 4020);
const host = env.HOST ?? "127.0.0.1";
const claims = new FileClaimStore(env.KAPTRA_CLAIMS_DIR ?? "claims");
const requireSettlementId = env.KAPTRA_REQUIRE_SETTLEMENT_ID === "1";
const f = await KaptraFacilitator.connect(rpc, { claims, requireSettlementId });

const evm: EvmFacilitator[] = [];
const arcKey = (env.ARC_FACILITATOR_KEY ?? (env.ARC_FACILITATOR_KEY_FILE ? readFileSync(env.ARC_FACILITATOR_KEY_FILE, "utf8") : "")).trim();
if (arcKey) {
  const network = env.ARC_NETWORK ?? ARC_TESTNET.network;
  const arcRpc = env.ARC_RPC ?? evmNetworkInfo(network)?.rpc;
  if (!arcRpc) throw new Error(`set ARC_RPC for ${network}`);
  const arc = new EvmFacilitator({
    network, rpc: arcRpc, privateKey: arcKey as `0x${string}`, claims, requireSettlementId,
    ledger: new EvmLedger(env.ARC_LEDGER ?? "arc-payments.jsonl"),
  });
  try {
    await arc.init();
    evm.push(arc);
    console.log(`kaptra-facilitator: ${network} via ${arcRpc}, gas key ${arc.account.address} (${await arc.gasBalance()} wei of native USDC)`);
  } catch (e: any) {
    // Kaptra keeps working if Arc is unreachable at start
    console.error(`kaptra-facilitator: Arc is off: ${e?.shortMessage ?? e?.message ?? e}`);
  }
}
const nets = [f];
const mainRpc = env.KAPTRA_MAINNET_RPC;
if (mainRpc) {
  const want = env.KAPTRA_MAINNET_CHAIN_ID ?? "kaptra-mainnet-1";
  const words = env.KAPTRA_SPONSOR_MNEMONIC_FILE ? readFileSync(env.KAPTRA_SPONSOR_MNEMONIC_FILE, "utf8") : "";
  const open = async () => {
    const sponsor = words.trim() ? await FeegrantSponsor.connect({
      rpc: mainRpc, mnemonic: words, stateFile: env.KAPTRA_SPONSOR_STATE ?? "sponsor.json",
      dailyLimit: BigInt(Math.round(Number(env.KAPTRA_SPONSOR_DAILY_KPTR ?? "10") * 1e6)),
    }) : undefined;
    const m = await KaptraFacilitator.connect(mainRpc, { claims, requireSettlementId, sponsor });
    if (m.chainId !== want) { m.disconnect(); throw new Error(`${mainRpc} is ${m.chainId}, not ${want}`); }
    nets.push(m);
    console.log(`kaptra-facilitator: ${m.network} via ${mainRpc}${sponsor ? `, gas sponsor ${sponsor.address} (${await sponsor.balance()}ukptr)` : ""}`);
  };
  // the first network keeps working while this node is down; try again every 30 s
  const retry = () => open().catch((e: any) => { console.error(`kaptra-facilitator: main network not ready: ${e?.message ?? e}`); setTimeout(retry, 30_000); });
  await retry();
}
await serveFacilitator(nets, port, host, evm);
console.log(`kaptra-facilitator: ${f.network}, fee ${(await f.feeBps()) / 100}%, listening on http://${host}:${port}`);
