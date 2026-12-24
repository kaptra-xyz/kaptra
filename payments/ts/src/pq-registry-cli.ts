#!/usr/bin/env node
// Register an EVM address's post-quantum key in Circle's PQ Registry (Arc by default).
//   kaptra-arc-pq status <0x address> [--key-file f]
//   kaptra-arc-pq register --key-file f [--dry-run]
// Environment:
//   EVM_KEY            the address's 0x private key (it sends the transaction and pays the gas)
//   NETWORK            eip155:5042002 (Arc testnet, default) or eip155:5042 (Arc mainnet), or another EVM chain
//   RPC                default the network's public RPC
//   PQ_SCHEME          ML-DSA-44 (default), ML-DSA-65 or ML-DSA-87; used only when the key file is made
//   MAX_FEE            most native units (wei, 18 decimals) the registration may cost, default 0.2 USDC on Arc
// The key file holds the post-quantum seed (made from random bytes if missing). Back it up.
import { writeFileSync } from "node:fs";
import { Address, Hex } from "viem";
import { privateKeyToAccount } from "viem/accounts";
import { ARC_TESTNET, evmNetworkInfo } from "./evm.js";
import { PQ_SCHEMES, PqScheme, loadOrCreatePqKey, pqProofOfControl, pqRegistryStatus, registerPqKey } from "./pq-registry.js";

const args = process.argv.slice(2);
const flag = (n: string) => { const i = args.indexOf(n); return i >= 0 ? args[i + 1] : undefined; };
const cmd = args[0];
const network = process.env.NETWORK ?? ARC_TESTNET.network;
const rpc = process.env.RPC || undefined;
const keyFile = flag("--key-file");
const scheme = (process.env.PQ_SCHEME ?? "ML-DSA-44") as PqScheme;
if (!PQ_SCHEMES[scheme]) { console.error(`unknown PQ_SCHEME ${scheme}`); process.exit(2); }
const explorer = evmNetworkInfo(network)?.explorer;

async function main() {
  if (cmd === "status") {
    const addr = args[1] as Address;
    if (!/^0x[0-9a-fA-F]{40}$/.test(addr ?? "")) throw new Error("usage: kaptra-arc-pq status <0x address> [--key-file f]");
    const key = keyFile ? loadOrCreatePqKey(keyFile, scheme) : undefined;
    console.log(JSON.stringify({ network, account: addr, ...(await pqRegistryStatus({ network, rpc }, addr, key)) }, null, 2));
    return;
  }
  if (cmd === "register") {
    const pk = (process.env.EVM_KEY ?? "").trim() as Hex;
    if (!/^0x[0-9a-fA-F]{64}$/.test(pk)) throw new Error("set EVM_KEY to the address's 0x private key");
    if (!keyFile) throw new Error("--key-file is required (the post-quantum seed is kept there)");
    const key = loadOrCreatePqKey(keyFile, scheme);
    if (key.created) console.error(`new ${key.scheme} key in ${keyFile}: back this file up`);
    const maxFeeWei = BigInt(process.env.MAX_FEE ?? "200000000000000000");
    const r = await registerPqKey({ network, rpc, privateKey: pk, key, maxFeeWei, dryRun: args.includes("--dry-run") });
    const account = privateKeyToAccount(pk).address;
    const proof = pqProofOfControl(key, network, account, r.registry);
    if (r.tx !== "0x" || r.already) writeFileSync(`${keyFile}.proof.json`, JSON.stringify({ ...proof, tx: r.tx, block: r.block }, null, 2) + "\n", { mode: 0o600 });
    console.log(JSON.stringify({
      network, ...r, fee: `${Number(r.fee_native) / 1e18}`,
      explorer: explorer && r.tx !== "0x" ? `${explorer}/tx/${r.tx}` : undefined,
      proof_of_control: `${keyFile}.proof.json`,
    }, null, 2));
    return;
  }
  console.error("usage:\n  kaptra-arc-pq status <0x address> [--key-file f]\n  kaptra-arc-pq register --key-file f [--dry-run]   (EVM_KEY, NETWORK, RPC, PQ_SCHEME, MAX_FEE)");
  process.exit(2);
}
main().catch((e) => { console.error(e?.shortMessage ?? e?.message ?? e); process.exit(1); });
