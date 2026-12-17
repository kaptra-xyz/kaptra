// The paying side on EVM networks (Arc): an agent's 0x key signs EIP-3009
// authorizations for USDC, within limits its owner set (per payment, per day,
// allowed sellers). On Arc there is no x/agent module, so the limits are kept
// by this library next to the key (a small JSON file), not by the chain:
// give the agent's address only as much USDC as you are ready to lose.
import { randomBytes } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import { Address, Hex, createPublicClient, defineChain, http } from "viem";
import { generatePrivateKey, privateKeyToAccount, PrivateKeyAccount } from "viem/accounts";
import {
  ARC_TESTNET, EIP3009_ABI, EvmExactPayload, TRANSFER_WITH_AUTHORIZATION_TYPES, chainIdOf, evmExtra, evmNetworkInfo,
  isEvmNetwork, sameAddress, unitsToUsdc,
} from "./evm.js";
import { PaymentPayload, PaymentRequired, PaymentRequirements, SCHEME, X402_VERSION } from "./x402.js";

export interface SpendLimits {
  /** most USDC base units per payment */
  perPayment: bigint;
  /** most USDC base units in any rolling 24 hours */
  daily: bigint;
  /** sellers this agent may pay; empty = any */
  allowPayTo?: string[];
}

interface SpendRecord { t: number; amount: string; payTo: string; network: string }

/** Rolling 24-hour spending of one key, kept in a file (or in memory). */
export class SpendBudget {
  private mem: SpendRecord[] = [];
  constructor(readonly limits: SpendLimits, private file?: string) {
    if (file && existsSync(file)) {
      try { this.mem = JSON.parse(readFileSync(file, "utf8")).spends ?? []; } catch { this.mem = []; }
    }
  }
  private prune(now: number) { this.mem = this.mem.filter((r) => r.t > now - 86_400_000); }
  spentToday(now = Date.now()): bigint { this.prune(now); return this.mem.reduce((a, r) => a + BigInt(r.amount), 0n); }
  left(now = Date.now()): bigint { const l = this.limits.daily - this.spentToday(now); return l > 0n ? l : 0n; }
  /** Throws if this payment breaks a limit; otherwise counts it. */
  reserve(amount: bigint, payTo: string, network: string, now = Date.now()) {
    const L = this.limits;
    if (amount > L.perPayment) throw new BudgetExceeded(`price ${unitsToUsdc(amount)} USDC is above the per-payment limit ${unitsToUsdc(L.perPayment)} USDC`);
    if (L.allowPayTo?.length && !L.allowPayTo.some((a) => sameAddress(a, payTo))) throw new BudgetExceeded(`seller ${payTo} is not on the allowed list`);
    if (this.spentToday(now) + amount > L.daily) throw new BudgetExceeded(`the daily limit ${unitsToUsdc(L.daily)} USDC would be exceeded (left today ${unitsToUsdc(this.left(now))} USDC)`);
    this.mem.push({ t: now, amount: amount.toString(), payTo, network });
    this.save();
  }
  /** Gives back a reservation that was never settled. */
  release(amount: bigint, payTo: string) {
    const i = this.mem.map((r) => r.amount === amount.toString() && sameAddress(r.payTo, payTo)).lastIndexOf(true);
    if (i >= 0) { this.mem.splice(i, 1); this.save(); }
  }
  private save() {
    if (!this.file) return;
    mkdirSync(dirname(this.file), { recursive: true });
    const tmp = `${this.file}.tmp-${process.pid}`;
    writeFileSync(tmp, JSON.stringify({ spends: this.mem }), { mode: 0o600 });
    renameSync(tmp, this.file);
  }
}

export class BudgetExceeded extends Error {}

export interface EvmPayerOptions {
  privateKey: Hex;
  /** default Arc testnet */
  network?: string;
  rpc?: string;
  /** owner's limits; without them the key may spend its whole balance */
  budget?: SpendBudget;
  /** seconds an authorization stays valid; capped by maxTimeoutSeconds. Default 300. */
  validFor?: number;
}

export class EvmPayer {
  readonly account: PrivateKeyAccount;
  readonly network: string;
  readonly rpc: string;
  constructor(private o: EvmPayerOptions) {
    this.account = privateKeyToAccount(o.privateKey);
    this.network = o.network ?? ARC_TESTNET.network;
    if (!isEvmNetwork(this.network)) throw new Error(`not an EVM network: ${this.network}`);
    this.rpc = o.rpc ?? evmNetworkInfo(this.network)?.rpc ?? "";
  }
  get address(): Address { return this.account.address; }
  get payer(): string { return this.account.address; }
  get budget() { return this.o.budget; }

  choose(pr: PaymentRequired): PaymentRequirements | undefined {
    return pr.accepts.find((r) => r.scheme === SCHEME && r.network === this.network && evmExtra(r) && /^0x[0-9a-fA-F]{40}$/.test(r.payTo));
  }

  /** The key's USDC balance (base units), read from the network. */
  async usdcBalance(asset?: Address): Promise<bigint> {
    const info = evmNetworkInfo(this.network);
    const chain = defineChain({ id: chainIdOf(this.network), name: info?.name ?? this.network, nativeCurrency: { name: "USDC", symbol: "USDC", decimals: 18 }, rpcUrls: { default: { http: [this.rpc] } } });
    const pub = createPublicClient({ chain, transport: http(this.rpc) });
    return pub.readContract({ address: asset ?? info!.usdc, abi: EIP3009_ABI, functionName: "balanceOf", args: [this.address] });
  }

  /** Signs an EIP-3009 authorization for the requirements. Counts it against the budget. */
  async createPayment(req: PaymentRequirements, resource?: PaymentRequired["resource"]): Promise<PaymentPayload> {
    const ex = evmExtra(req);
    if (!ex) throw new Error("requirements without extra.name/version (the token's EIP-712 domain)");
    const now = Math.floor(Date.now() / 1000);
    const validFor = Math.max(10, Math.min(this.o.validFor ?? 300, req.maxTimeoutSeconds || 300));
    const authorization = {
      from: this.address, to: req.payTo as Address, value: req.amount,
      validAfter: String(now - 600), validBefore: String(now + validFor),
      nonce: ("0x" + randomBytes(32).toString("hex")) as Hex,
    };
    this.o.budget?.reserve(BigInt(req.amount), req.payTo, this.network);
    const signature = await this.account.signTypedData({
      domain: { name: ex.name, version: ex.version, chainId: chainIdOf(this.network), verifyingContract: req.asset as Address },
      types: TRANSFER_WITH_AUTHORIZATION_TYPES, primaryType: "TransferWithAuthorization",
      message: { ...authorization, value: BigInt(authorization.value), validAfter: BigInt(authorization.validAfter), validBefore: BigInt(authorization.validBefore) },
    });
    const payload: EvmExactPayload = { signature, authorization };
    return { x402Version: X402_VERSION, resource, accepted: req, payload: payload as unknown as Record<string, any> };
  }

  /** Called when a signed payment was not settled: gives the amount back to today's budget. */
  refund(req: PaymentRequirements) { this.o.budget?.release(BigInt(req.amount), req.payTo); }
}

/** A new random key for an agent on Arc (keep it like a password). */
export function newEvmKey(): { privateKey: Hex; address: Address } {
  const privateKey = generatePrivateKey();
  return { privateKey, address: privateKeyToAccount(privateKey).address };
}
