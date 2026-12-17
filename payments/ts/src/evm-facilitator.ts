// Facilitator for x402 "exact" on EVM networks (Arc): checks an EIP-3009
// authorization (verify) and submits transferWithAuthorization with its own
// gas key (settle). Each authorization is served at most once: claims in the
// same store as Kaptra's, keyed by (network, payer, nonce).
import { createHash, randomBytes } from "node:crypto";
import { appendFile, mkdir, readFile } from "node:fs/promises";
import { dirname } from "node:path";
import {
  Account, Address, Chain, Hex, PublicClient, WalletClient, createPublicClient, createWalletClient, defineChain, http,
  parseSignature, recoverTypedDataAddress,
} from "viem";
import { privateKeyToAccount } from "viem/accounts";
import { Claim, ClaimStore, MemoryClaimStore, claimKey, intentOf } from "./claims.js";
import {
  ADDRESS_RE, EIP3009_ABI, EvmExactPayload, NONCE_RE, TRANSFER_WITH_AUTHORIZATION_TYPES, chainIdOf, evmExtra,
  evmNetworkInfo, sameAddress,
} from "./evm.js";
import {
  Facilitator, PaymentPayload, PaymentRequirements, SCHEME, SettleResponse, SupportedResponse, VerifyResponse, X402_VERSION,
} from "./x402.js";

export interface EvmSettlement {
  time: number;
  network: string;
  transaction: string;
  block: string;
  payer: string;
  payTo: string;
  asset: string;
  amount: string;
  resource?: string;
}

/** Settled payments, one JSON line each. Read by the stats endpoint, the explorer page and Pulse. */
export class EvmLedger {
  constructor(readonly file?: string, private keep = 5000) {}
  private mem: EvmSettlement[] = [];
  async add(s: EvmSettlement) {
    this.mem.push(s);
    if (this.mem.length > this.keep) this.mem.shift();
    if (this.file) { await mkdir(dirname(this.file), { recursive: true }); await appendFile(this.file, JSON.stringify(s) + "\n", { mode: 0o640 }); }
  }
  async all(): Promise<EvmSettlement[]> {
    if (!this.file) return [...this.mem];
    try {
      return (await readFile(this.file, "utf8")).split("\n").filter(Boolean).flatMap((l) => { try { return [JSON.parse(l) as EvmSettlement]; } catch { return []; } });
    } catch (e: any) { if (e?.code === "ENOENT") return []; throw e; }
  }
  async recent(network?: string, limit = 50) {
    return (await this.all()).filter((s) => !network || s.network === network).slice(-limit).reverse();
  }
  async stats(network?: string, now = Date.now()) {
    const all = (await this.all()).filter((s) => !network || s.network === network);
    const day = all.filter((s) => s.time > now - 86_400_000);
    const week = all.filter((s) => s.time > now - 7 * 86_400_000);
    const sum = (xs: EvmSettlement[]) => xs.reduce((a, s) => a + BigInt(s.amount), 0n).toString();
    const uniq = (xs: EvmSettlement[], k: "payer" | "payTo") => new Set(xs.map((s) => s[k].toLowerCase())).size;
    return {
      network: network ?? "all",
      payments: all.length, volume: sum(all), payers: uniq(all, "payer"), sellers: uniq(all, "payTo"),
      last24h: { payments: day.length, volume: sum(day), payers: uniq(day, "payer") },
      last7d: { payments: week.length, volume: sum(week), payers: uniq(week, "payer") },
      first: all[0]?.time ?? null, last: all[all.length - 1]?.time ?? null,
    };
  }
}

export interface EvmFacilitatorOptions {
  network: string;
  rpc: string;
  /** the gas key that submits transferWithAuthorization (needs native USDC on Arc) */
  privateKey: Hex;
  /** tokens accepted, by address; default: the network's USDC */
  assets?: Address[];
  claims?: ClaimStore;
  ledger?: EvmLedger;
  requireSettlementId?: boolean;
  skewSeconds?: number;
  /** Refuse authorizations valid for longer than this from now. Default 3600 s. */
  maxValiditySeconds?: number;
  confirmTimeoutMs?: number;
  /** for tests: a custom transport target or chain */
  chain?: Chain;
}

const fail = (network: string, errorReason: string, errorMessage?: string, payer?: string, transaction = ""): SettleResponse =>
  ({ success: false, errorReason, errorMessage, payer, transaction, network });

function reasonOf(msg: string): string {
  if (/transfer amount exceeds balance|insufficient/i.test(msg)) return "insufficient_funds";
  if (/authorization is used|authorization is used or canceled|used or canceled/i.test(msg)) return "invalid_exact_evm_nonce_used";
  if (/authorization is expired/i.test(msg)) return "invalid_exact_evm_payload_authorization_valid_before";
  if (/authorization is not yet valid/i.test(msg)) return "invalid_exact_evm_payload_authorization_valid_after";
  if (/invalid signature/i.test(msg)) return "invalid_exact_evm_payload_signature";
  if (/blacklisted|paused/i.test(msg)) return "invalid_transaction_state";
  return "unexpected_settle_error";
}

export class EvmFacilitator implements Facilitator {
  readonly network: string;
  readonly chainId: number;
  readonly account: Account;
  readonly assets: Address[];
  private pub: PublicClient;
  private wallet: WalletClient;
  private claims: ClaimStore;
  readonly ledger: EvmLedger;
  private domains = new Map<string, { name: string; version: string }>();
  /** one transaction at a time from the gas key, so two settles never take the same account nonce */
  private sending: Promise<unknown> = Promise.resolve();

  constructor(private o: EvmFacilitatorOptions) {
    this.network = o.network;
    this.chainId = chainIdOf(o.network);
    const info = evmNetworkInfo(o.network);
    const chain = o.chain ?? defineChain({
      id: this.chainId, name: info?.name ?? o.network,
      nativeCurrency: { name: "USDC", symbol: "USDC", decimals: 18 },
      rpcUrls: { default: { http: [o.rpc] } },
    });
    this.account = privateKeyToAccount(o.privateKey);
    this.pub = createPublicClient({ chain, transport: http(o.rpc) }) as PublicClient;
    this.wallet = createWalletClient({ chain, transport: http(o.rpc), account: this.account });
    const assets = o.assets ?? (info ? [info.usdc] : []);
    if (!assets.length) throw new Error(`no assets configured for ${o.network}`);
    this.assets = assets;
    this.claims = o.claims ?? new MemoryClaimStore();
    this.ledger = o.ledger ?? new EvmLedger();
  }

  /** Checks the RPC serves the expected chain and reads each token's EIP-712 domain. */
  async init(): Promise<this> {
    const id = await this.pub.getChainId();
    if (id !== this.chainId) throw new Error(`the RPC serves chain ${id}, expected ${this.chainId}`);
    for (const a of this.assets) await this.domainOf(a);
    return this;
  }

  async domainOf(asset: Address) {
    const k = asset.toLowerCase();
    let d = this.domains.get(k);
    if (!d) {
      const [name, version] = await Promise.all([
        this.pub.readContract({ address: asset, abi: EIP3009_ABI, functionName: "name" }),
        this.pub.readContract({ address: asset, abi: EIP3009_ABI, functionName: "version" }),
      ]);
      d = { name, version };
      this.domains.set(k, d);
    }
    return d;
  }

  async gasBalance(): Promise<bigint> { return this.pub.getBalance({ address: this.account.address }); }

  async supported(): Promise<SupportedResponse> {
    const info = evmNetworkInfo(this.network);
    return {
      kinds: [{
        x402Version: X402_VERSION, scheme: SCHEME, network: this.network,
        extra: {
          assets: await Promise.all(this.assets.map(async (a) => ({ asset: a, decimals: 6, ...(await this.domainOf(a)) }))),
          feeBps: 0, name: info?.name, explorer: info?.explorer,
        },
      }],
      extensions: [],
      signers: { [`eip155:*`]: [this.account.address] },
    };
  }

  /** Static checks of the payload against the requirements. */
  check(p: PaymentPayload, req: PaymentRequirements, now = Math.floor(Date.now() / 1000)): VerifyResponse & { pl?: EvmExactPayload } {
    const bad = (invalidReason: string, invalidMessage: string, payer?: string) => ({ isValid: false, invalidReason, invalidMessage, payer });
    if (p?.x402Version !== X402_VERSION) return bad("invalid_x402_version", `x402Version must be ${X402_VERSION}`);
    if (req.scheme !== SCHEME || p.accepted?.scheme !== SCHEME) return bad("unsupported_scheme", `only "${SCHEME}"`);
    if (req.network !== this.network || p.accepted.network !== this.network) return bad("invalid_network", `this facilitator settles on ${this.network}`);
    if (!this.assets.some((a) => sameAddress(a, req.asset))) return bad("invalid_payment_requirements", `asset ${req.asset} is not accepted`);
    if (!ADDRESS_RE.test(req.payTo)) return bad("invalid_payment_requirements", "payTo must be a 0x address");
    if (!/^\d+$/.test(req.amount) || BigInt(req.amount) <= 0n) return bad("invalid_payment_requirements", "bad amount");
    if (p.accepted.amount !== req.amount || !sameAddress(p.accepted.asset, req.asset) || !sameAddress(p.accepted.payTo, req.payTo))
      return bad("invalid_exact_evm_payload_accepted_mismatch", "accepted differs from the requirements");
    const pl = p.payload as unknown as EvmExactPayload;
    const a = pl?.authorization;
    if (!a || typeof pl.signature !== "string" || !/^0x[0-9a-fA-F]{130}$/.test(pl.signature)) return bad("invalid_exact_evm_payload_signature", "a 65-byte signature and an authorization are required");
    if (!ADDRESS_RE.test(a.from) || !ADDRESS_RE.test(a.to) || !NONCE_RE.test(a.nonce) || ![a.value, a.validAfter, a.validBefore].every((x) => typeof x === "string" && /^\d{1,78}$/.test(x)))
      return bad("invalid_exact_evm_payload_authorization", "malformed authorization");
    if (!sameAddress(a.to, req.payTo)) return bad("invalid_exact_evm_payload_recipient_mismatch", "authorization.to differs from payTo", a.from);
    if (a.value !== req.amount) return bad("invalid_exact_evm_payload_authorization_value", "authorization.value differs from the amount", a.from);
    const skew = this.o.skewSeconds ?? 5;
    if (BigInt(a.validBefore) < BigInt(now + 6)) return bad("invalid_exact_evm_payload_authorization_valid_before", "the authorization expires too soon", a.from);
    if (BigInt(a.validAfter) > BigInt(now + skew)) return bad("invalid_exact_evm_payload_authorization_valid_after", "the authorization is not valid yet", a.from);
    if (BigInt(a.validBefore) > BigInt(now + (this.o.maxValiditySeconds ?? 3600) + skew)) return bad("invalid_exact_evm_payload_authorization_valid_before", "the authorization is valid for too long", a.from);
    return { isValid: true, payer: a.from, pl };
  }

  async verify(p: PaymentPayload, req: PaymentRequirements): Promise<VerifyResponse> {
    const c = this.check(p, req);
    if (!c.isValid) return { isValid: false, invalidReason: c.invalidReason, invalidMessage: c.invalidMessage, payer: c.payer };
    const { authorization: a, signature } = c.pl!;
    const bad = (invalidReason: string, invalidMessage: string): VerifyResponse => ({ isValid: false, invalidReason, invalidMessage, payer: a.from });
    try {
      const domain = await this.domainOf(req.asset as Address);
      const ex = evmExtra(req);
      if (ex && (ex.name !== domain.name || ex.version !== domain.version)) return bad("invalid_payment_requirements", `the token's EIP-712 domain is ${domain.name}/${domain.version}`);
      const signer = await recoverTypedDataAddress({
        domain: { name: domain.name, version: domain.version, chainId: this.chainId, verifyingContract: req.asset as Address },
        types: TRANSFER_WITH_AUTHORIZATION_TYPES, primaryType: "TransferWithAuthorization",
        message: { from: a.from, to: a.to, value: BigInt(a.value), validAfter: BigInt(a.validAfter), validBefore: BigInt(a.validBefore), nonce: a.nonce },
        signature,
      });
      if (!sameAddress(signer, a.from)) return bad("invalid_exact_evm_payload_signature", "the signature is not from authorization.from");
      const [bal, used] = await Promise.all([
        this.pub.readContract({ address: req.asset as Address, abi: EIP3009_ABI, functionName: "balanceOf", args: [a.from] }),
        this.pub.readContract({ address: req.asset as Address, abi: EIP3009_ABI, functionName: "authorizationState", args: [a.from, a.nonce] }),
      ]);
      if (used) return bad("invalid_exact_evm_nonce_used", "this authorization was already used");
      if (bal < BigInt(a.value)) return bad("insufficient_funds", "the payer's USDC balance is too low");
      await this.pub.simulateContract({ ...this.call(req.asset as Address, c.pl!), account: this.account });
    } catch (e: any) {
      const m = String(e?.shortMessage ?? e?.message ?? e);
      return bad(reasonOf(m), m.slice(0, 300));
    }
    return { isValid: true, payer: a.from };
  }

  private call(asset: Address, pl: EvmExactPayload) {
    const { v, r, s, yParity } = parseSignature(pl.signature);
    const a = pl.authorization;
    return {
      address: asset, abi: EIP3009_ABI, functionName: "transferWithAuthorization" as const,
      args: [a.from, a.to, BigInt(a.value), BigInt(a.validAfter), BigInt(a.validBefore), a.nonce, Number(v ?? BigInt(27 + (yParity ?? 0))), r, s] as const,
    };
  }

  async settle(p: PaymentPayload, req: PaymentRequirements): Promise<SettleResponse> {
    const N = this.network;
    let sid = (req.extra as any)?.settlementId;
    if (sid === undefined) {
      if (this.o.requireSettlementId) return fail(N, "invalid_payment_requirements", "extra.settlementId is required");
      sid = "auto_" + randomBytes(16).toString("hex");
    }
    if (typeof sid !== "string" || sid.length === 0 || Buffer.byteLength(sid) > 64) return fail(N, "invalid_payment_requirements", "extra.settlementId must be 1..64 bytes");
    const c0 = this.check(p, req);
    if (!c0.isValid) return fail(N, c0.invalidReason ?? "invalid_payload", c0.invalidMessage, c0.payer);
    const pl = c0.pl!, a = pl.authorization;
    // the identity of this payment: the signed authorization itself
    const id = createHash("sha256").update(`${a.from.toLowerCase()}|${a.nonce.toLowerCase()}|${pl.signature.toLowerCase()}`).digest("hex").toUpperCase();
    // settlementId and extra.name/version are ours; the intent is the price, asset, payTo and network
    const intent = intentOf({ scheme: req.scheme, network: req.network, amount: req.amount, asset: req.asset.toLowerCase(), payTo: req.payTo.toLowerCase() });
    const key = claimKey(N, a.from.toLowerCase(), a.nonce.toLowerCase());

    for (;;) {
      const c = await this.claims.get(key);
      if (c) {
        if (c.settlementId !== sid || c.intent !== intent || c.txHash !== id) return fail(N, "invalid_exact_evm_settlement_claimed", "this authorization is claimed by another settlement", a.from);
        return this.reconcile(key, c, req, pl);
      }
      const v = await this.verify(p, req);
      if (!v.isValid) return fail(N, v.invalidReason ?? "invalid_payload", v.invalidMessage, v.payer);
      const claim: Claim = { settlementId: sid, intent, txHash: id, payer: a.from, state: "pending", updatedAt: Date.now() };
      if (!(await this.claims.create(key, claim))) continue;
      try {
        const send = () => this.wallet.writeContract({ ...this.call(req.asset as Address, pl), account: this.account, chain: this.wallet.chain });
        const job = this.sending.then(send, send);
        this.sending = job.catch(() => {});
        const hash = await job;
        claim.chainTx = hash;
        await this.claims.update(key, { ...claim, updatedAt: Date.now() });
      } catch (e: any) {
        const m = String(e?.shortMessage ?? e?.message ?? e);
        // nothing was sent if the node refused it; reconcile looks at the nonce anyway
        if (!/timeout|fetch failed|socket|ECONN/i.test(m)) {
          await this.claims.update(key, { ...claim, state: "failed", reason: reasonOf(m), updatedAt: Date.now() });
          return fail(N, reasonOf(m), m.slice(0, 300), a.from);
        }
      }
      return this.reconcile(key, claim, req, pl, (p as any).resource?.url);
    }
  }

  private async reconcile(key: string, c: Claim, req: PaymentRequirements, pl: EvmExactPayload, resource?: string): Promise<SettleResponse> {
    const N = this.network;
    const done = (s: Claim): SettleResponse => s.state === "settled"
      ? { success: true, payer: s.payer, transaction: s.chainTx ?? "", network: N, amount: req.amount }
      : fail(N, s.reason ?? "invalid_transaction_state", undefined, s.payer);
    if (c.state !== "pending") return done(c);
    const deadline = Date.now() + Math.min(this.o.confirmTimeoutMs ?? 30_000, req.maxTimeoutSeconds * 1000);
    for (;;) {
      if (c.chainTx) {
        const r = await this.pub.getTransactionReceipt({ hash: c.chainTx as Hex }).catch(() => null);
        if (r) {
          const s: Claim = r.status === "success" ? { ...c, state: "settled", updatedAt: Date.now() } : { ...c, state: "failed", reason: "invalid_transaction_state", updatedAt: Date.now() };
          await this.claims.update(key, s);
          if (s.state === "settled") {
            await this.ledger.add({
              time: Date.now(), network: N, transaction: c.chainTx, block: r.blockNumber.toString(), payer: pl.authorization.from,
              payTo: req.payTo, asset: req.asset, amount: req.amount, resource,
            }).catch(() => {});
          }
          return done(s);
        }
      } else {
        // unknown whether it was sent: if the nonce is unused and the authorization has expired, nothing can settle it any more
        const used = await this.pub.readContract({ address: req.asset as Address, abi: EIP3009_ABI, functionName: "authorizationState", args: [pl.authorization.from, pl.authorization.nonce] }).catch(() => undefined);
        if (used === false && BigInt(pl.authorization.validBefore) < BigInt(Math.floor(Date.now() / 1000))) {
          const s: Claim = { ...c, state: "failed", reason: "invalid_exact_evm_payload_authorization_valid_before", updatedAt: Date.now() };
          await this.claims.update(key, s);
          return done(s);
        }
      }
      if (Date.now() >= deadline) break;
      await new Promise((ok) => setTimeout(ok, 500));
    }
    return fail(N, "settlement_pending", "not confirmed yet; retry with the same settlement id", c.payer, c.chainTx ?? "");
  }
}
