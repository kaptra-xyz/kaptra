// x402 v2 "exact" scheme on EVM networks (Circle's Arc first): the payer signs
// an EIP-3009 transferWithAuthorization for USDC, the facilitator submits it
// and pays the gas. This is the standard x402 EVM payload, so any x402 client
// that pays on Base or Arc can pay a Kaptra paywall here, and our agents can
// pay any x402 seller on Arc.
//
//   PaymentRequirements.network = "eip155:<chainId>"   (Arc testnet: eip155:5042002)
//   PaymentRequirements.asset   = the USDC contract     (Arc: 0x3600…0000, 6 decimals)
//   PaymentRequirements.amount  = price in USDC base units (6 decimals)
//   PaymentRequirements.payTo   = the seller's 0x address
//   PaymentRequirements.extra   = { name, version }    (the token's EIP-712 domain)
//   PaymentPayload.payload      = { signature, authorization: { from, to, value, validAfter, validBefore, nonce } }
//
// Kaptra's own chain is not involved: no bridge, no wrapped USDC. The protocol
// fee of the Kaptra chain does not apply here; the seller gets the full amount.
import type { Address, Hex } from "viem";
import type { PaymentRequirements } from "./x402.js";

export interface EvmNetworkInfo {
  network: string;
  chainId: number;
  name: string;
  rpc: string;
  explorer: string;
  usdc: Address;
  testnet: boolean;
}

/** Circle's Arc. Native gas is USDC (18 decimals); the USDC ERC-20 interface has 6. */
export const ARC_TESTNET: EvmNetworkInfo = {
  network: "eip155:5042002", chainId: 5042002, name: "Arc Testnet",
  rpc: "https://rpc.testnet.arc.io", explorer: "https://explorer.testnet.arc.io",
  usdc: "0x3600000000000000000000000000000000000000", testnet: true,
};
export const ARC_MAINNET: EvmNetworkInfo = {
  network: "eip155:5042", chainId: 5042, name: "Arc",
  rpc: "https://rpc.mainnet.arc.io", explorer: "https://explorer.arc.io",
  usdc: "0x3600000000000000000000000000000000000000", testnet: false,
};
export const EVM_NETWORKS: EvmNetworkInfo[] = [ARC_TESTNET, ARC_MAINNET];
export const evmNetworkInfo = (network: string) => EVM_NETWORKS.find((n) => n.network === network);

export const USDC_DECIMALS = 6;

export const isEvmNetwork = (network: string | undefined) => typeof network === "string" && /^eip155:\d+$/.test(network);
export const chainIdOf = (network: string) => {
  if (!isEvmNetwork(network)) throw new Error(`not an EVM network: ${network}`);
  return Number(network.slice("eip155:".length));
};

export interface Eip3009Authorization {
  from: Address;
  to: Address;
  value: string;
  validAfter: string;
  validBefore: string;
  nonce: Hex;
}

export interface EvmExactPayload { signature: Hex; authorization: Eip3009Authorization }

export interface EvmExtra { name: string; version: string; [k: string]: unknown }

export function evmExtra(r: PaymentRequirements): EvmExtra | undefined {
  const e = r.extra as EvmExtra | undefined;
  if (!e || typeof e.name !== "string" || typeof e.version !== "string") return undefined;
  return e;
}

export const TRANSFER_WITH_AUTHORIZATION_TYPES = {
  TransferWithAuthorization: [
    { name: "from", type: "address" },
    { name: "to", type: "address" },
    { name: "value", type: "uint256" },
    { name: "validAfter", type: "uint256" },
    { name: "validBefore", type: "uint256" },
    { name: "nonce", type: "bytes32" },
  ],
} as const;

/** The subset of FiatToken (USDC) the scheme uses. */
export const EIP3009_ABI = [
  { type: "function", name: "name", stateMutability: "view", inputs: [], outputs: [{ type: "string" }] },
  { type: "function", name: "version", stateMutability: "view", inputs: [], outputs: [{ type: "string" }] },
  { type: "function", name: "decimals", stateMutability: "view", inputs: [], outputs: [{ type: "uint8" }] },
  { type: "function", name: "balanceOf", stateMutability: "view", inputs: [{ name: "a", type: "address" }], outputs: [{ type: "uint256" }] },
  { type: "function", name: "authorizationState", stateMutability: "view", inputs: [{ name: "authorizer", type: "address" }, { name: "nonce", type: "bytes32" }], outputs: [{ type: "bool" }] },
  {
    type: "function", name: "transferWithAuthorization", stateMutability: "nonpayable",
    inputs: [
      { name: "from", type: "address" }, { name: "to", type: "address" }, { name: "value", type: "uint256" },
      { name: "validAfter", type: "uint256" }, { name: "validBefore", type: "uint256" }, { name: "nonce", type: "bytes32" },
      { name: "v", type: "uint8" }, { name: "r", type: "bytes32" }, { name: "s", type: "bytes32" },
    ],
    outputs: [],
  },
  {
    type: "event", name: "Transfer", inputs: [
      { name: "from", type: "address", indexed: true }, { name: "to", type: "address", indexed: true }, { name: "value", type: "uint256", indexed: false },
    ],
  },
] as const;

/** "0.05" USDC -> "50000" base units. */
export function usdcToUnits(s: string): string {
  const t = String(s).trim();
  if (!/^\d+(\.\d{1,6})?$/.test(t)) throw new Error(`bad USDC amount "${t}"`);
  const [i, f = ""] = t.split(".");
  return (BigInt(i) * 1_000_000n + BigInt(f.padEnd(6, "0"))).toString();
}

/** "50000" base units -> "0.05". */
export function unitsToUsdc(u: string | bigint): string {
  const n = BigInt(u);
  const i = n / 1_000_000n, f = (n % 1_000_000n).toString().padStart(6, "0").replace(/0+$/, "");
  return f ? `${i}.${f}` : `${i}`;
}

export const sameAddress = (a: string | undefined, b: string | undefined) =>
  typeof a === "string" && typeof b === "string" && a.toLowerCase() === b.toLowerCase();

export const ADDRESS_RE = /^0x[0-9a-fA-F]{40}$/;
export const NONCE_RE = /^0x[0-9a-fA-F]{64}$/;
