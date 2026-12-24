// Facilitator for Kaptra's x402 "exact" scheme: checks a signed payment
// transaction (verify) and broadcasts it (settle). Anyone can run one; the
// project runs a public one. The protocol fee is taken on chain either way.
import { createHash, randomBytes } from "node:crypto";
import { createServer, IncomingMessage, Server } from "node:http";
import { Secp256k1, Secp256k1Signature, ripemd160, sha256 } from "@cosmjs/crypto";
import { fromBech32, toBech32 } from "@cosmjs/encoding";
import { ml_dsa44 } from "@noble/post-quantum/ml-dsa.js";
import { BaseAccount } from "cosmjs-types/cosmos/auth/v1beta1/auth";
import { QueryAccountRequest, QueryAccountResponse } from "cosmjs-types/cosmos/auth/v1beta1/query";
import { PubKey as KeyBytes } from "cosmjs-types/cosmos/crypto/secp256k1/keys";
import { SignMode } from "cosmjs-types/cosmos/tx/signing/v1beta1/signing";
import { AuthInfo, Fee, ModeInfo_Single, SignDoc, SignerInfo, TxBody, TxRaw } from "cosmjs-types/cosmos/tx/v1beta1/tx";
import { ContinuousVestingAccount, DelayedVestingAccount, PeriodicVestingAccount, PermanentLockedAccount } from "cosmjs-types/cosmos/vesting/v1beta1/vesting";
import { Any } from "cosmjs-types/google/protobuf/any";
import { decodeTxRaw } from "@cosmjs/proto-signing";
import { QueryClient, StargateClient } from "@cosmjs/stargate";
import { Comet38Client } from "@cosmjs/tendermint-rpc";
import { SimulateRequest, SimulateResponse } from "cosmjs-types/cosmos/tx/v1beta1/service";
import type { EvmFacilitator } from "./evm-facilitator.js";
import { evmNetworkInfo } from "./evm.js";
import type { GasSponsor } from "./sponsor.js";
import { Claim, ClaimStore, MemoryClaimStore, claimKey, intentOf } from "./claims.js";
import {
  MsgAgentPayInvoiceCodec, MsgPayInvoiceCodec, Payment, MerchantStats,
  decodeQueryMerchantStats, decodeQueryParams, decodeQueryPayment, encodeQueryMerchant, encodeQueryPayment,
} from "./proto.js";
import {
  Facilitator, PaymentPayload, PaymentRequirements, SCHEME, SettleResponse, SupportedResponse, VerifyResponse,
  X402_VERSION, kaptraExtra, networkOf,
} from "./x402.js";

export interface DecodedPayment {
  kind: "self" | "agent";
  /** account the money comes from (owner for agent payments) */
  payer: string;
  agent?: string;
  merchant: string;
  invoiceId: string;
  denom: string;
  amount: string;
  validUntil: number;
}

/** Kaptra's x402 profile: the payment is an invoice message the chain pays at most once. */
export const INVOICE_MSGS = [MsgPayInvoiceCodec.typeUrl, MsgAgentPayInvoiceCodec.typeUrl];
export const PUBKEY_SECP256K1 = "/cosmos.crypto.secp256k1.PubKey";
export const PUBKEY_MLDSA44 = "/kaptra.crypto.mldsa44.PubKey";
/** A single invoice payment fits in far less; refuse anything larger. */
export const MAX_TX_BYTES = 16 * 1024;
const MLDSA_CONTEXT = new TextEncoder().encode("kaptra");

export interface InspectedTx { raw: TxRaw; body: TxBody; authInfo: AuthInfo; signerInfo: SignerInfo; fee: Fee }

/** Structural checks of a base64 TxRaw: size, no extensions, one SIGN_MODE_DIRECT signer with a key. */
export function inspectTx(b64: string): InspectedTx {
  const bytes = Buffer.from(b64, "base64");
  if (bytes.length === 0) throw new Error("empty transaction");
  if (bytes.length > MAX_TX_BYTES) throw new Error(`the transaction is larger than ${MAX_TX_BYTES} bytes`);
  const raw = TxRaw.decode(bytes);
  const body = TxBody.decode(raw.bodyBytes);
  const authInfo = AuthInfo.decode(raw.authInfoBytes);
  if (body.extensionOptions.length || body.nonCriticalExtensionOptions.length) throw new Error("extension options are not allowed");
  if (authInfo.signerInfos.length !== 1 || raw.signatures.length !== 1) throw new Error("exactly one signer is required");
  const signerInfo = authInfo.signerInfos[0];
  const single: ModeInfo_Single | undefined = signerInfo.modeInfo?.single;
  if (!single || single.mode !== SignMode.SIGN_MODE_DIRECT) throw new Error("the signer must use SIGN_MODE_DIRECT");
  if (!signerInfo.publicKey?.typeUrl) throw new Error("the signer info must carry the public key");
  if (!authInfo.fee) throw new Error("the transaction has no fee");
  return { raw, body, authInfo, signerInfo, fee: authInfo.fee };
}

const bytesEqual = (a: Uint8Array, b: Uint8Array) => a.length === b.length && a.every((x, i) => x === b[i]);

/** The account address a public key signs for. */
export function addressOfPubKey(pk: Any, prefix: string): string {
  const key = KeyBytes.decode(pk.value).key; // both key types are { bytes key = 1; }
  if (pk.typeUrl === PUBKEY_SECP256K1) return toBech32(prefix, ripemd160(sha256(key)));
  if (pk.typeUrl === PUBKEY_MLDSA44) return toBech32(prefix, sha256(key).slice(0, 20));
  throw new Error(`unsupported key type ${pk.typeUrl}`);
}

/** Checks a SIGN_MODE_DIRECT signature the way the chain does. */
export async function verifySignature(pk: Any, signBytes: Uint8Array, sig: Uint8Array): Promise<boolean> {
  const key = KeyBytes.decode(pk.value).key;
  try {
    if (pk.typeUrl === PUBKEY_SECP256K1) {
      if (sig.length !== 64) return false;
      return await Secp256k1.verifySignature(Secp256k1Signature.fromFixedLength(sig), sha256(signBytes), key);
    }
    if (pk.typeUrl === PUBKEY_MLDSA44) return ml_dsa44.verify(sig, signBytes, key, { context: MLDSA_CONTEXT });
  } catch {
    return false;
  }
  return false;
}

/** The BaseAccount inside the account types a payer can have. */
function baseAccountOf(any: Any): BaseAccount | undefined {
  switch (any.typeUrl) {
    case "/cosmos.auth.v1beta1.BaseAccount": return BaseAccount.decode(any.value);
    case "/cosmos.vesting.v1beta1.ContinuousVestingAccount": return ContinuousVestingAccount.decode(any.value).baseVestingAccount?.baseAccount;
    case "/cosmos.vesting.v1beta1.DelayedVestingAccount": return DelayedVestingAccount.decode(any.value).baseVestingAccount?.baseAccount;
    case "/cosmos.vesting.v1beta1.PeriodicVestingAccount": return PeriodicVestingAccount.decode(any.value).baseVestingAccount?.baseAccount;
    case "/cosmos.vesting.v1beta1.PermanentLockedAccount": return PermanentLockedAccount.decode(any.value).baseVestingAccount?.baseAccount;
  }
  return undefined;
}

/** Decodes the single payment message of a base64 TxRaw. Throws on anything else. */
export function decodePaymentTx(b64: string): DecodedPayment {
  const tx = decodeTxRaw(Buffer.from(b64, "base64"));
  const msgs = tx.body.messages;
  if (msgs.length !== 1) throw new Error("the transaction must hold exactly one payment message");
  const any = msgs[0];
  let d: DecodedPayment;
  if (any.typeUrl === MsgPayInvoiceCodec.typeUrl) {
    const m = MsgPayInvoiceCodec.decode(any.value);
    d = { kind: "self", payer: m.payer, merchant: m.merchant, invoiceId: m.invoiceId, denom: "", amount: "", validUntil: Number(m.validUntil) };
    if (m.amount.length !== 1) throw new Error("exactly one coin expected");
    d.denom = m.amount[0].denom; d.amount = m.amount[0].amount;
  } else if (any.typeUrl === MsgAgentPayInvoiceCodec.typeUrl) {
    const m = MsgAgentPayInvoiceCodec.decode(any.value);
    d = { kind: "agent", payer: m.owner, agent: m.agent, merchant: m.merchant, invoiceId: m.invoiceId, denom: "", amount: "", validUntil: Number(m.validUntil) };
    if (m.amount.length !== 1) throw new Error("exactly one coin expected");
    d.denom = m.amount[0].denom; d.amount = m.amount[0].amount;
  } else {
    throw new Error(`unexpected message ${any.typeUrl}`);
  }
  return d;
}

/** Maps a chain error to an x402 error code. */
function reasonOf(msg: string): string {
  if (/insufficient funds|insufficient fee|spendable balance/i.test(msg)) return "insufficient_funds";
  if (/already paid/i.test(msg)) return "invalid_exact_cosmos_invoice_already_paid";
  if (/sequence mismatch|incorrect account sequence/i.test(msg)) return "invalid_exact_cosmos_payload_sequence";
  if (/tx already exists/i.test(msg)) return "invalid_transaction_state";
  if (/out of gas/i.test(msg)) return "invalid_exact_cosmos_payload_gas";
  if (/invoice expired/i.test(msg)) return "invalid_exact_cosmos_payload_expired";
  if (/signature verification failed|unauthorized/i.test(msg)) return "invalid_exact_cosmos_payload_signature";
  if (/grant|limit|recipient/i.test(msg)) return "invalid_exact_cosmos_payload_agent_budget";
  return "invalid_payload";
}

export interface FacilitatorOptions {
  /** Ignore, as clock skew, this many seconds when checking validUntil. Default 5. */
  skewSeconds?: number;
  /** How long settle waits for the block. Default 30000 ms. */
  settleTimeoutMs?: number;
  /** Poll interval while waiting for inclusion. Default 500 ms. */
  pollMs?: number;
  /**
   * Where claims live. Every instance that settles for the same merchant must
   * share it (FileClaimStore on one host). Default: in memory, one process.
   */
  claims?: ClaimStore;
  /**
   * Refuse settle requests without extra.settlementId, as the x402 Cosmos
   * scheme asks. Off by default so older paywalls keep working: they get a
   * one-off settlement id that is exclusive but can't be retried.
   */
  requireSettlementId?: boolean;
  /** Pays the network fee for agents that hold dollars and no KPTR (sponsor.ts). Off by default. */
  sponsor?: GasSponsor;
}

export class KaptraFacilitator implements Facilitator {
  readonly network: string;
  private claims: ClaimStore;
  private constructor(readonly chainId: string, private comet: Comet38Client, private q: QueryClient, private stargate: StargateClient, private opts: FacilitatorOptions) {
    this.network = networkOf(chainId);
    this.claims = opts.claims ?? new MemoryClaimStore();
  }

  static async connect(rpc: string, opts: FacilitatorOptions = {}): Promise<KaptraFacilitator> {
    const comet = await Comet38Client.connect(rpc);
    const stargate = await StargateClient.create(comet);
    return new KaptraFacilitator(await stargate.getChainId(), comet, new QueryClient(comet), stargate, opts);
  }

  async supported(): Promise<SupportedResponse> {
    return {
      kinds: [{ x402Version: X402_VERSION, scheme: SCHEME, network: this.network, extra: { feeBps: await this.feeBps(), profile: "invoice", invoiceMsg: INVOICE_MSGS, ...(this.opts.sponsor ? { feeGranter: this.opts.sponsor.address } : {}) } }],
      extensions: [],
      signers: {},
    };
  }

  async feeBps(): Promise<number> {
    const r = await this.q.queryAbci("/kaptra.payments.v1.Query/Params", new Uint8Array());
    return decodeQueryParams(r.value).feeBps;
  }

  /** The on-chain receipt of an invoice, or null if it is not paid. */
  async payment(merchant: string, invoiceId: string): Promise<Payment | null> {
    try {
      const r = await this.q.queryAbci("/kaptra.payments.v1.Query/Payment", encodeQueryPayment(merchant, invoiceId));
      return decodeQueryPayment(r.value);
    } catch (e: any) {
      if (/not paid|not found/i.test(String(e?.message))) return null;
      throw e;
    }
  }

  async merchantStats(merchant: string): Promise<MerchantStats> {
    const r = await this.q.queryAbci("/kaptra.payments.v1.Query/MerchantStats", encodeQueryMerchant(merchant));
    return decodeQueryMerchantStats(r.value);
  }

  /** Paid invoices of a merchant, newest first, from the node's transaction index. */
  async merchantPayments(merchant: string, limit = 100): Promise<Record<string, string>[]> {
    if (!/^kptr1[0-9a-z]{38,58}$/.test(merchant)) throw new Error("bad merchant address");
    const txs = await this.stargate.searchTx(`invoice_paid.merchant='${merchant}'`);
    const out: Record<string, string>[] = [];
    for (const tx of txs) {
      for (const ev of tx.events.filter((e) => e.type === "invoice_paid")) {
        const a = Object.fromEntries(ev.attributes.map((x) => [x.key, x.value]));
        if (a.merchant === merchant) out.push({ ...a, transaction: tx.hash, height: String(tx.height) });
      }
    }
    return out.sort((x, y) => Number(y.height) - Number(x.height)).slice(0, limit);
  }

  disconnect() { this.stargate.disconnect(); }

  /** The fee of this transaction is paid by our sponsor. */
  private sponsored(t: InspectedTx): boolean {
    return !!this.opts.sponsor && t.fee.granter === this.opts.sponsor.address;
  }

  /** Static checks: the payload matches the requirements and the transaction matches both. */
  check(p: PaymentPayload, req: PaymentRequirements, now = Math.floor(Date.now() / 1000)): VerifyResponse & { decoded?: DecodedPayment; tx?: InspectedTx } {
    const bad = (invalidReason: string, invalidMessage: string, payer?: string) => ({ isValid: false, invalidReason, invalidMessage, payer });
    if (p?.x402Version !== X402_VERSION) return bad("invalid_x402_version", `x402Version must be ${X402_VERSION}`);
    if (req.scheme !== SCHEME || p.accepted?.scheme !== SCHEME) return bad("unsupported_scheme", `only "${SCHEME}"`);
    if (req.network !== this.network || p.accepted.network !== this.network) return bad("invalid_network", `this facilitator settles on ${this.network}`);
    if (p.accepted.amount !== req.amount || p.accepted.asset !== req.asset || p.accepted.payTo !== req.payTo)
      return bad("invalid_exact_cosmos_payload_accepted_mismatch", "accepted differs from the requirements");
    const splits = (x?: PaymentRequirements) => (x?.extra as any)?.splits;
    if ((Array.isArray(splits(req)) && splits(req).length) || (Array.isArray(splits(p.accepted)) && splits(p.accepted).length))
      return bad("invalid_payment_requirements", "splits are not supported");
    const ex = kaptraExtra(req);
    if (!ex) return bad("invalid_payment_requirements", "extra.invoiceId and extra.validUntil are required");
    let d: DecodedPayment, t: InspectedTx;
    try { t = inspectTx(String(p.payload?.transaction ?? "")); } catch (e: any) { return bad("invalid_exact_cosmos_payload_transaction", e.message); }
    try { d = decodePaymentTx(String(p.payload.transaction)); } catch (e: any) { return bad("invalid_exact_cosmos_payload_message", e.message); }
    if (d.merchant !== req.payTo) return bad("invalid_exact_cosmos_payload_recipient_mismatch", "payTo differs", d.payer);
    if (d.denom !== req.asset || d.amount !== req.amount) return bad("invalid_exact_cosmos_payload_amount_mismatch", "amount or asset differs", d.payer);
    if (d.invoiceId !== ex.invoiceId) return bad("invalid_exact_cosmos_payload_invoice_mismatch", "invoiceId differs", d.payer);
    if (d.validUntil !== ex.validUntil) return bad("invalid_exact_cosmos_payload_valid_until_mismatch", "validUntil differs", d.payer);
    if (d.validUntil + (this.opts.skewSeconds ?? 5) < now) return bad("invalid_exact_cosmos_payload_expired", "the invoice has expired", d.payer);
    if (d.validUntil > now + req.maxTimeoutSeconds + (this.opts.skewSeconds ?? 5)) return bad("invalid_exact_cosmos_payload_valid_until", "validUntil is further away than maxTimeoutSeconds", d.payer);
    const signer = d.kind === "agent" ? d.agent! : d.payer;
    // An agent's fee may be granted by its owner, who pays for the invoice too, or by this facilitator's sponsor; nobody else.
    if (this.sponsored(t)) {
      const no = this.opts.sponsor!.refuses(d.denom, d.amount, t.fee.amount);
      if (no) return bad("invalid_exact_cosmos_payload_fee", no, d.payer);
    } else if (t.fee.granter !== "" && !(d.kind === "agent" && t.fee.granter === d.payer))
      return bad("invalid_exact_cosmos_payload_fee", "a fee granter other than the agent's owner or this facilitator's sponsor is not allowed", d.payer);
    if (t.fee.payer !== "" && t.fee.payer !== signer) return bad("invalid_exact_cosmos_payload_fee", "the fee payer must be the signer", d.payer);
    return { isValid: true, payer: d.payer, decoded: d, tx: t };
  }

  /** The signer's account as stored on chain, or null if it does not exist. */
  async account(address: string): Promise<{ pubKey?: Any; accountNumber: bigint; sequence: bigint } | null> {
    let r;
    try {
      r = await this.q.queryAbci("/cosmos.auth.v1beta1.Query/Account", QueryAccountRequest.encode({ address }).finish());
    } catch (e: any) {
      if (/not found/i.test(String(e?.message))) return null;
      throw e;
    }
    const any = QueryAccountResponse.decode(r.value).account;
    if (!any) return null;
    const base = baseAccountOf(any);
    if (!base) throw new Error(`unsupported account type ${any.typeUrl}`);
    return { pubKey: base.pubKey && base.pubKey.typeUrl ? base.pubKey : undefined, accountNumber: base.accountNumber, sequence: base.sequence };
  }

  /**
   * Static checks plus the chain: the signer's key and signature (a node skips
   * signatures when it simulates, so we check them here), sequence, timeout,
   * then a simulation (balance, agent budget, already-paid invoice) and its gas.
   */
  async verify(p: PaymentPayload, req: PaymentRequirements): Promise<VerifyResponse> {
    const c = this.check(p, req);
    if (!c.isValid) return { isValid: false, invalidReason: c.invalidReason, invalidMessage: c.invalidMessage, payer: c.payer };
    const d = c.decoded!, t = c.tx!;
    const bad = (invalidReason: string, invalidMessage: string): VerifyResponse => ({ isValid: false, invalidReason, invalidMessage, payer: d.payer });
    const signer = d.kind === "agent" ? d.agent! : d.payer;
    try {
      const acct = await this.account(signer);
      if (!acct) return bad("invalid_exact_cosmos_payload_signer", "the signer's account does not exist");
      const pk = t.signerInfo.publicKey!;
      if (pk.typeUrl !== PUBKEY_SECP256K1 && pk.typeUrl !== PUBKEY_MLDSA44) return bad("invalid_exact_cosmos_payload_signer", `unsupported key type ${pk.typeUrl}`);
      if (acct.pubKey) {
        if (acct.pubKey.typeUrl !== pk.typeUrl || !bytesEqual(acct.pubKey.value, pk.value)) return bad("invalid_exact_cosmos_payload_signer", "the key is not the account's key");
      } else if (addressOfPubKey(pk, fromBech32(signer, 90).prefix) !== signer) {
        return bad("invalid_exact_cosmos_payload_signer", "the key does not belong to the signer");
      }
      if (t.signerInfo.sequence < acct.sequence) return bad("invalid_exact_cosmos_payload_sequence", "the transaction was already used");
      const block = await this.stargate.getBlock();
      if (t.body.timeoutHeight > 0n && t.body.timeoutHeight <= BigInt(block.header.height)) return bad("invalid_exact_cosmos_payload_expired", "timeout_height has passed");
      const signBytes = SignDoc.encode({ bodyBytes: t.raw.bodyBytes, authInfoBytes: t.raw.authInfoBytes, chainId: this.chainId, accountNumber: acct.accountNumber }).finish();
      if (!(await verifySignature(pk, signBytes, t.raw.signatures[0]))) return bad("invalid_exact_cosmos_payload_signature", "the signature does not verify");
      // runs the whole transaction (balance, agent budget, already paid) without committing it
      // A sponsored payment is simulated without its fee: the allowance may not exist before settle.
      const txBytes = this.sponsored(t)
        ? TxRaw.encode({ ...t.raw, authInfoBytes: AuthInfo.encode({ ...t.authInfo, fee: Fee.fromPartial({ gasLimit: t.fee.gasLimit }) }).finish() }).finish()
        : Buffer.from(p.payload.transaction, "base64");
      const sim = await this.q.queryAbci("/cosmos.tx.v1beta1.Service/Simulate", SimulateRequest.encode(SimulateRequest.fromPartial({ txBytes })).finish());
      const used = SimulateResponse.decode(sim.value).gasInfo?.gasUsed ?? 0n;
      if (used > t.fee.gasLimit) return bad("invalid_exact_cosmos_payload_gas", `gas used ${used} is above the limit ${t.fee.gasLimit}`);
    } catch (e: any) {
      const m = String(e?.message ?? e);
      return bad(reasonOf(m), m.slice(0, 300));
    }
    return { isValid: true, payer: d.payer };
  }

  /**
   * Settles at most once per invoice: claims (network, payTo, invoiceId) in the
   * shared claim store, broadcasts, and reconciles with the chain. Only the
   * claim's own settlement id gets success. A retry with the same settlement id
   * and requirements returns the claim's outcome.
   */
  async settle(p: PaymentPayload, req: PaymentRequirements): Promise<SettleResponse> {
    const fail = (errorReason: string, errorMessage?: string, payer?: string, transaction = ""): SettleResponse =>
      ({ success: false, errorReason, errorMessage, payer, transaction, network: this.network });
    const ex = kaptraExtra(req);
    if (!ex) return fail("invalid_payment_requirements", "extra.invoiceId and extra.validUntil are required");
    let sid = (req.extra as any)?.settlementId;
    if (sid === undefined) {
      if (this.opts.requireSettlementId) return fail("invalid_payment_requirements", "extra.settlementId is required");
      sid = "auto_" + randomBytes(16).toString("hex"); // a one-off settlement: exclusive, but can't be retried
    }
    if (typeof sid !== "string" || sid.length === 0 || Buffer.byteLength(sid) > 64) return fail("invalid_payment_requirements", "extra.settlementId must be 1..64 bytes");
    let txBytes: Buffer;
    try { txBytes = Buffer.from(String(p?.payload?.transaction ?? ""), "base64"); } catch { return fail("invalid_payload", "bad transaction"); }
    const txHash = createHash("sha256").update(txBytes).digest("hex").toUpperCase();
    const intent = intentOf(req);
    const key = claimKey(this.network, req.payTo, ex.invoiceId);

    for (;;) {
      const c = await this.claims.get(key);
      if (c) {
        if (c.settlementId !== sid || c.intent !== intent || c.txHash !== txHash)
          return fail("invalid_exact_cosmos_settlement_claimed", "this invoice is claimed by another settlement");
        return this.reconcile(key, c, txBytes, ex.validUntil, req);
      }
      const v = await this.verify(p, req);
      if (!v.isValid) return fail(v.invalidReason ?? "invalid_payload", v.invalidMessage, v.payer);
      const sponsored = this.sponsoredSigner(p);
      if (sponsored) {
        try { await this.opts.sponsor!.ensure(sponsored.signer, sponsored.fee); } catch (e: any) {
          console.error(`gas sponsor: ${sponsored.signer}: ${e?.message ?? e}`);
          return fail("fee_sponsor_unavailable", String(e?.message ?? e).slice(0, 200), v.payer);
        }
      }
      const claim: Claim = { settlementId: sid, intent, txHash, payer: v.payer ?? "", state: "pending", updatedAt: Date.now() };
      if (!(await this.claims.create(key, claim))) continue; // another attempt won: look again
      try {
        const res = await this.comet.broadcastTxSync({ tx: txBytes });
        if (res.code !== 0 && !/already in (the )?(mempool|cache)|tx already exists/i.test(res.log ?? "")) {
          await this.claims.update(key, { ...claim, state: "failed", reason: reasonOf(res.log ?? ""), updatedAt: Date.now() });
          return fail(reasonOf(res.log ?? ""), res.log, claim.payer);
        }
      } catch {
        // unknown: the transaction may have reached a node; reconcile decides
      }
      const out = await this.reconcile(key, claim, txBytes, ex.validUntil, req);
      if (out.success && sponsored) this.opts.sponsor!.settled(sponsored.signer);
      return out;
    }
  }

  private sponsoredSigner(p: PaymentPayload): { signer: string; fee: bigint } | undefined {
    const t = inspectTx(String(p.payload.transaction));
    if (!this.sponsored(t)) return undefined;
    const d = decodePaymentTx(String(p.payload.transaction));
    return { signer: d.kind === "agent" ? d.agent! : d.payer, fee: t.fee.amount.reduce((a, c) => a + BigInt(c.amount), 0n) };
  }

  /** Finds the outcome of a claimed transaction on chain and records it. */
  private async reconcile(key: string, c: Claim, txBytes: Uint8Array, validUntil: number, req: PaymentRequirements): Promise<SettleResponse> {
    const done = (s: Claim): SettleResponse => s.state === "settled"
      ? { success: true, payer: s.payer, transaction: s.txHash, network: this.network, amount: req.amount }
      : { success: false, errorReason: s.reason ?? "invalid_transaction_state", payer: s.payer, transaction: "", network: this.network };
    if (c.state !== "pending") return done(c);
    const wait = Math.min(this.opts.settleTimeoutMs ?? 30_000, req.maxTimeoutSeconds * 1000);
    const deadline = Date.now() + wait;
    const poll = this.opts.pollMs ?? 500;
    for (let i = 0; ; i++) {
      const tx = await this.stargate.getTx(c.txHash).catch(() => null);
      if (tx) {
        const s: Claim = tx.code === 0 ? { ...c, state: "settled", updatedAt: Date.now() }
          : { ...c, state: "failed", reason: reasonOf(tx.rawLog ?? ""), updatedAt: Date.now() };
        await this.claims.update(key, s);
        return done(s);
      }
      // No transaction yet. Past validUntil with no receipt, nothing can pay this invoice any more.
      const block = await this.stargate.getBlock().catch(() => null);
      if (block && Date.parse(block.header.time) / 1000 > validUntil) {
        const paid = await this.payment(req.payTo, kaptraExtra(req)!.invoiceId).catch(() => undefined);
        if (paid === null) {
          const s: Claim = { ...c, state: "failed", reason: "invalid_exact_cosmos_payload_expired", updatedAt: Date.now() };
          await this.claims.update(key, s);
          return done(s);
        }
      }
      if (Date.now() >= deadline) break;
      if (i > 0 && i % 10 === 0) await this.comet.broadcastTxSync({ tx: txBytes }).catch(() => {});
      await new Promise((r) => setTimeout(r, poll));
    }
    return { success: false, errorReason: "invalid_transaction_state", errorMessage: "not included yet; retry with the same settlementId", payer: c.payer, transaction: "", network: this.network };
  }
}

/** Talks to a facilitator over HTTP (POST /verify, POST /settle, GET /supported). */
export class HttpFacilitator implements Facilitator {
  constructor(readonly url: string, private headers: Record<string, string> = {}) {}
  private async call<T>(path: string, body?: unknown): Promise<T> {
    const r = await fetch(this.url.replace(/\/$/, "") + path, body === undefined ? { headers: this.headers } : {
      method: "POST", headers: { "content-type": "application/json", ...this.headers }, body: JSON.stringify(body),
    });
    if (!r.ok && r.status !== 400 && r.status !== 402) throw new Error(`facilitator ${path}: HTTP ${r.status}`);
    return (await r.json()) as T;
  }
  verify(paymentPayload: PaymentPayload, paymentRequirements: PaymentRequirements) {
    return this.call<VerifyResponse>("/verify", { x402Version: X402_VERSION, paymentPayload, paymentRequirements });
  }
  settle(paymentPayload: PaymentPayload, paymentRequirements: PaymentRequirements) {
    return this.call<SettleResponse>("/settle", { x402Version: X402_VERSION, paymentPayload, paymentRequirements });
  }
  supported() { return this.call<SupportedResponse>("/supported"); }
}

async function readJson(req: IncomingMessage, limit = 256 * 1024): Promise<any> {
  let size = 0; const parts: Buffer[] = [];
  for await (const c of req) { size += c.length; if (size > limit) throw new Error("body too large"); parts.push(c as Buffer); }
  return JSON.parse(Buffer.concat(parts).toString("utf8"));
}

/**
 * Serves a facilitator over HTTP: POST /verify, POST /settle, GET /supported,
 * GET /payment?merchant=&invoiceId=, GET /merchant/:addr (totals),
 * GET /merchant/:addr/payments (recent payments, for the merchant dashboard).
 * Several Kaptra networks can be served at once: each payment goes to the
 * network it names. The first one is the default for the GET routes (choose
 * another with ?network=cosmos:<chain-id>), and it is listed first in
 * /supported, where paywalls that name no network look. The list may grow
 * while the server runs.
 */
export function serveFacilitator(kaptra: KaptraFacilitator | KaptraFacilitator[], port: number, host = "127.0.0.1", evm: EvmFacilitator[] = []): Promise<Server> {
  const nets = Array.isArray(kaptra) ? kaptra : [kaptra];
  const kaptraOf = (network: unknown) => nets.find((n) => n.network === network);
  const evmOf = (network: unknown) => evm.find((e) => e.network === network);
  const supported = async (): Promise<SupportedResponse> => {
    const all = await Promise.all([
      nets[0].supported(),
      // a second network whose node is down must not hide the first
      ...nets.slice(1).map((n) => n.supported().catch(() => ({ kinds: [], extensions: [], signers: {} }) as SupportedResponse)),
      ...evm.map((e) => e.supported()),
    ]);
    return { kinds: all.flatMap((s) => s.kinds), extensions: [], signers: Object.assign({}, ...all.map((s) => s.signers)) };
  };
  const json = (res: import("node:http").ServerResponse, code: number, o: unknown) => {
    res.writeHead(code, { "content-type": "application/json", "access-control-allow-origin": "*" });
    res.end(JSON.stringify(o, (_k, v) => (typeof v === "bigint" ? v.toString() : v)));
  };
  const server = createServer(async (req, res) => {
    try {
      const u = new URL(req.url ?? "/", "http://x");
      if (req.method === "GET" && u.pathname === "/supported") return json(res, 200, await supported());
      if (req.method === "GET" && u.pathname === "/health") return json(res, 200, { ok: true, network: nets[0].network, networks: [...nets.map((n) => n.network), ...evm.map((e) => e.network)] });
      // payments on EVM networks (Arc), from the facilitator's own ledger: GET /evm/stats, GET /evm/payments
      const em = /^\/evm\/(stats|payments)$/.exec(u.pathname);
      if (req.method === "GET" && em) {
        const net = u.searchParams.get("network") ?? undefined;
        const e = net ? evmOf(net) : evm[0];
        if (!e) return json(res, 404, { error: "no such EVM network here" });
        if (em[1] === "stats") {
          const gas = { address: e.account.address, balance: (await e.gasBalance().catch(() => -1n)).toString() }; // wei of native USDC (18 decimals); -1 = RPC unreachable
          return json(res, 200, { ...(await e.ledger.stats(e.network)), asset: e.assets[0], decimals: 6, explorer: evmNetworkInfo(e.network)?.explorer, gas });
        }
        const limit = Math.max(1, Math.min(200, Number(u.searchParams.get("limit") ?? 50) || 50));
        return json(res, 200, (await e.ledger.recent(e.network, limit)).map(({ resource: _r, ...s }) => s));
      }
      const wanted = u.searchParams.get("network");
      const f = wanted ? kaptraOf(wanted) : nets[0];
      if (req.method === "GET" && !f) return json(res, 404, { error: "no such Kaptra network here" });
      if (req.method === "GET" && f && u.pathname === "/payment") {
        const p = await f.payment(u.searchParams.get("merchant") ?? "", u.searchParams.get("invoiceId") ?? "");
        return p ? json(res, 200, p) : json(res, 404, { error: "not paid" });
      }
      const mm = /^\/merchant\/([^/]+)(\/payments)?$/.exec(u.pathname);
      if (req.method === "GET" && f && mm) {
        const addr = decodeURIComponent(mm[1]);
        return json(res, 200, mm[2] ? await f.merchantPayments(addr) : { ...(await f.merchantStats(addr)), feeBps: await f.feeBps() });
      }
      if (req.method === "POST" && (u.pathname === "/verify" || u.pathname === "/settle")) {
        const b = await readJson(req);
        if (!b?.paymentPayload || !b?.paymentRequirements) return json(res, 400, { isValid: false, success: false, invalidReason: "invalid_payload", errorReason: "invalid_payload" });
        const net = b.paymentRequirements?.network;
        const g: Facilitator = evmOf(net) ?? kaptraOf(net) ?? nets[0]; // an unknown network gets invalid_network from the first
        const out = u.pathname === "/verify" ? await g.verify(b.paymentPayload, b.paymentRequirements) : await g.settle(b.paymentPayload, b.paymentRequirements);
        return json(res, 200, out);
      }
      json(res, 404, { error: "not found" });
    } catch (e: any) {
      json(res, 500, { error: String(e?.message ?? e) });
    }
  });
  return new Promise((ok) => server.listen(port, host, () => ok(server)));
}

