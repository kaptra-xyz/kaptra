// Circle's PQ Registry (December 2026): an EVM address writes "this is my
// post-quantum public key" into an immutable contract, from the address itself,
// without moving funds. The entry is timestamped and append-only, so if today's
// signatures (secp256k1) are ever broken it can serve as evidence of who owned
// the address before the break. It does NOT protect funds and does not make
// USDC quantum-safe; Circle has not committed to any recovery route.
// Contracts: https://github.com/circlefin/evm-key-registry-contracts
//
// The post-quantum key here is made from fresh random bytes, never from the
// 0x key: whoever breaks the 0x key would otherwise get the PQ key as well.
import { randomBytes } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import { ml_dsa44, ml_dsa65, ml_dsa87 } from "@noble/post-quantum/ml-dsa.js";
import { Address, Chain, Hex, createPublicClient, createWalletClient, defineChain, http, keccak256 } from "viem";
import { privateKeyToAccount } from "viem/accounts";
import { chainIdOf, evmNetworkInfo, isEvmNetwork } from "./evm.js";

/** One CREATE2 address on every supported EVM testnet, one on every mainnet (Arc, Base, Ethereum, ...). */
export const PQ_REGISTRY = {
  testnet: "0x316987154ce657B7Fb0BA56F67Fb784966774A5e" as Address,
  mainnet: "0x878231F41DA08c3F5dE43a3dD552634262De2BD8" as Address,
};
/** Hash of the audited runtime bytecode, to check a deployment before using it. */
export const PQ_REGISTRY_CODE_HASH = "0x0edf067849c1e47bb71b401c1d786f1a3750d9bed1df92bce48a9d7277fd27ea";

/** Predefined scheme codes (docs/SCHEMES.md); the payload is the raw FIPS 204 public key. */
export const PQ_SCHEMES = {
  "ML-DSA-44": { code: "0x0000000000000000000000000000000000000000010000000000000000010008" as Hex, alg: ml_dsa44, pkBytes: 1312 },
  "ML-DSA-65": { code: "0x0000000000000000000000000000000000000000010000000000000000020008" as Hex, alg: ml_dsa65, pkBytes: 1952 },
  "ML-DSA-87": { code: "0x0000000000000000000000000000000000000000010000000000000000030008" as Hex, alg: ml_dsa87, pkBytes: 2592 },
} as const;
export type PqScheme = keyof typeof PQ_SCHEMES;
export const PQ_SCHEME_NAMES = Object.keys(PQ_SCHEMES) as PqScheme[];
export const pqSchemeName = (code: string) =>
  PQ_SCHEME_NAMES.find((n) => PQ_SCHEMES[n].code.toLowerCase() === code.toLowerCase());

const REGISTRATION = {
  type: "tuple", name: "record", components: [
    { name: "blockNumber", type: "uint64" }, { name: "timestamp", type: "uint64" },
    { name: "isRevocation", type: "bool" }, { name: "fromEOA", type: "bool" },
    { name: "scheme", type: "bytes32" }, { name: "payload", type: "bytes" },
  ],
} as const;
export const PQ_REGISTRY_ABI = [
  { type: "function", name: "register", stateMutability: "nonpayable", inputs: [{ name: "scheme", type: "bytes32" }, { name: "payload", type: "bytes" }], outputs: [] },
  { type: "function", name: "revoke", stateMutability: "nonpayable", inputs: [], outputs: [] },
  { type: "function", name: "registrationCount", stateMutability: "view", inputs: [{ name: "account", type: "address" }], outputs: [{ name: "count", type: "uint256" }] },
  { type: "function", name: "getRegistration", stateMutability: "view", inputs: [{ name: "account", type: "address" }, { name: "index", type: "uint256" }], outputs: [REGISTRATION] },
] as const;

/** The registry's address for a network: the testnet one for testnets, else the mainnet one. */
export function pqRegistryAddress(network: string): Address {
  const info = evmNetworkInfo(network);
  return info?.testnet === false ? PQ_REGISTRY.mainnet : PQ_REGISTRY.testnet;
}

export interface PqKey { scheme: PqScheme; seed: Hex; publicKey: Uint8Array }

/** The post-quantum key kept in a file (made there, from random bytes, if missing). Back this file up: it is the evidence. */
export function loadOrCreatePqKey(file: string, scheme: PqScheme = "ML-DSA-44"): PqKey & { created: boolean } {
  let created = false;
  if (!existsSync(file)) {
    mkdirSync(dirname(file), { recursive: true });
    const tmp = `${file}.tmp-${process.pid}`;
    const body = { scheme, seed: "0x" + randomBytes(32).toString("hex"), note: "Post-quantum key for Circle's PQ Registry. Keep secret, keep a backup." };
    writeFileSync(tmp, JSON.stringify(body, null, 2) + "\n", { mode: 0o600 });
    renameSync(tmp, file);
    created = true;
  }
  const j = JSON.parse(readFileSync(file, "utf8"));
  if (!PQ_SCHEMES[j.scheme as PqScheme]) throw new Error(`${file}: unknown scheme ${j.scheme}`);
  if (!/^0x[0-9a-fA-F]{64}$/.test(j.seed)) throw new Error(`${file}: seed must be 32 bytes of hex`);
  return { ...pqKeyFromSeed(j.scheme, j.seed), created };
}

export function pqKeyFromSeed(scheme: PqScheme, seed: Hex): PqKey {
  const s = PQ_SCHEMES[scheme];
  const { publicKey } = s.alg.keygen(Buffer.from(seed.slice(2), "hex"));
  if (publicKey.length !== s.pkBytes) throw new Error(`${scheme}: public key is ${publicKey.length} bytes, expected ${s.pkBytes}`);
  return { scheme, seed, publicKey };
}

const toHex = (b: Uint8Array) => ("0x" + Buffer.from(b).toString("hex")) as Hex;

export interface PqRegistryOptions { network: string; rpc?: string; chain?: Chain; registry?: Address }

function clients(o: PqRegistryOptions) {
  if (!isEvmNetwork(o.network)) throw new Error(`not an EVM network: ${o.network}`);
  const info = evmNetworkInfo(o.network);
  const rpc = o.rpc ?? info?.rpc;
  if (!rpc) throw new Error(`no RPC for ${o.network}`);
  const chain = o.chain ?? defineChain({
    id: chainIdOf(o.network), name: info?.name ?? o.network,
    nativeCurrency: { name: "USDC", symbol: "USDC", decimals: 18 }, rpcUrls: { default: { http: [rpc] } },
  });
  return { chain, rpc, registry: o.registry ?? pqRegistryAddress(o.network), pub: createPublicClient({ chain, transport: http(rpc) }) };
}

export interface PqRegistryStatus {
  registry: Address;
  deployed: boolean;
  /** true when the contract's code hash is the audited build */
  audited_build: boolean;
  entries: number;
  active: boolean;
  latest?: { index: number; block: string; time: string; revoked: boolean; scheme: string; payload_hash?: Hex; matches_key?: boolean };
}

/** What the registry holds for an address (and whether the latest entry is this key). */
export async function pqRegistryStatus(o: PqRegistryOptions, account: Address, key?: PqKey): Promise<PqRegistryStatus> {
  const { pub, registry } = clients(o);
  const code = await pub.getCode({ address: registry });
  const deployed = !!code && code !== "0x";
  const base = { registry, deployed, audited_build: deployed && keccak256(code!) === PQ_REGISTRY_CODE_HASH };
  if (!deployed) return { ...base, entries: 0, active: false };
  const n = Number(await pub.readContract({ address: registry, abi: PQ_REGISTRY_ABI, functionName: "registrationCount", args: [account] }));
  if (n === 0) return { ...base, entries: 0, active: false };
  const r = await pub.readContract({ address: registry, abi: PQ_REGISTRY_ABI, functionName: "getRegistration", args: [account, BigInt(n - 1)] });
  const payload = r.payload as Hex;
  return {
    ...base, entries: n, active: !r.isRevocation,
    latest: {
      index: n - 1, block: r.blockNumber.toString(), time: new Date(Number(r.timestamp) * 1000).toISOString(), revoked: r.isRevocation,
      scheme: r.isRevocation ? "revocation" : pqSchemeName(r.scheme) ?? r.scheme,
      payload_hash: r.isRevocation ? undefined : keccak256(payload),
      matches_key: key && !r.isRevocation ? payload.toLowerCase() === toHex(key.publicKey).toLowerCase() && pqSchemeName(r.scheme) === key.scheme : undefined,
    },
  };
}

export interface PqRegisterResult { tx: Hex; block: string; account: Address; registry: Address; scheme: PqScheme; fee_native: string; already?: boolean }

/**
 * Sends register(scheme, publicKey) from the 0x key's own address. The address
 * pays the gas (on Arc: native USDC). Refuses if the estimated fee is above
 * maxFeeWei, and does nothing if the latest entry is already this key.
 */
export async function registerPqKey(o: PqRegistryOptions & { privateKey: Hex; key: PqKey; maxFeeWei?: bigint; dryRun?: boolean }): Promise<PqRegisterResult> {
  const { pub, chain, rpc, registry } = clients(o);
  const account = privateKeyToAccount(o.privateKey);
  const st = await pqRegistryStatus(o, account.address, o.key);
  if (!st.deployed) throw new Error(`no PQ Registry contract at ${registry} on ${o.network}`);
  if (!st.audited_build && !o.registry) throw new Error(`the code at ${registry} is not the audited PQ Registry build`);
  if (st.latest?.matches_key) return { tx: "0x", block: st.latest.block, account: account.address, registry, scheme: o.key.scheme, fee_native: "0", already: true };
  const data = { address: registry, abi: PQ_REGISTRY_ABI, functionName: "register", args: [PQ_SCHEMES[o.key.scheme].code, toHex(o.key.publicKey)] } as const;
  const gas = (await pub.estimateContractGas({ ...data, account })) * 12n / 10n;
  const price = await pub.getGasPrice();
  const fee = gas * price; // the expected cost
  if (o.maxFeeWei !== undefined && fee > o.maxFeeWei) throw new Error(`the fee ${fee} wei is above the limit ${o.maxFeeWei} wei`);
  // the node checks gas limit x max fee per gas (above the current price), not the expected cost
  const fees = await pub.estimateFeesPerGas().catch(() => undefined);
  const reserve = gas * (fees?.maxFeePerGas ?? price);
  const bal = await pub.getBalance({ address: account.address });
  if (bal < reserve) throw new Error(`${account.address} has ${bal} wei for gas; the network wants up to ${reserve} wei on hand (expected cost ${fee} wei)`);
  if (o.dryRun) return { tx: "0x", block: "", account: account.address, registry, scheme: o.key.scheme, fee_native: fee.toString() };
  const wallet = createWalletClient({ chain, transport: http(rpc), account });
  const tx = await wallet.writeContract({ ...data, gas, ...(fees?.maxFeePerGas ? { maxFeePerGas: fees.maxFeePerGas, maxPriorityFeePerGas: fees.maxPriorityFeePerGas } : {}) });
  const rc = await pub.waitForTransactionReceipt({ hash: tx, timeout: 120_000 });
  if (rc.status !== "success") throw new Error(`register reverted: ${tx}`);
  return { tx, block: rc.blockNumber.toString(), account: account.address, registry, scheme: o.key.scheme, fee_native: (rc.gasUsed * rc.effectiveGasPrice).toString() };
}

/**
 * A statement signed with the post-quantum key, binding it to one account,
 * chain and registry (the README asks offchain proofs to bind all three).
 * Keep it with the key: with the registry entry it shows control of both keys.
 */
export function pqProofOfControl(key: PqKey, network: string, account: Address, registry = pqRegistryAddress(network)) {
  const message = `PQRegistry key claim\naccount: ${account.toLowerCase()}\nchain: ${network}\nregistry: ${registry.toLowerCase()}\nscheme: ${key.scheme}`;
  const { secretKey } = PQ_SCHEMES[key.scheme].alg.keygen(Buffer.from(key.seed.slice(2), "hex"));
  const sig = PQ_SCHEMES[key.scheme].alg.sign(new TextEncoder().encode(message), secretKey);
  return { message, signature: toHex(sig) };
}
