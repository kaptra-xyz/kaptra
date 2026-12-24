// The paying side: wraps fetch so that an HTTP 402 from a Kaptra paywall is
// paid automatically (within limits you set) and the request is repeated.
//
//   const payer = await KaptraPayer.connect({ rpc, mnemonic, owner }); // owner set = agent key paying from owner's budget
//   const fetchPaid = wrapFetch(fetch, payer, { maxAmount: { ukptr: "1000000" } });
//   const res = await fetchPaid("https://api.example.com/answer");
import { DirectSecp256k1HdWallet, OfflineSigner, Registry } from "@cosmjs/proto-signing";
import { GasPrice, SigningStargateClient, calculateFee, defaultRegistryTypes } from "@cosmjs/stargate";
import { Comet38Client } from "@cosmjs/tendermint-rpc";
import { TxRaw } from "cosmjs-types/cosmos/tx/v1beta1/tx";
import { DOLLARS, usdToUnits } from "./networks.js";
import type { SpendBudget } from "./evm-client.js";
import { HEADER_RETRY_KEY, MoneyBackTerms, moneyBackTerms, newRetryKey } from "./moneyback.js";
import { MsgAgentPayInvoiceCodec, MsgPayInvoiceCodec } from "./proto.js";
import {
  HEADER_REQUIRED, HEADER_RESPONSE, HEADER_SIGNATURE, PaymentPayload, PaymentRequired, PaymentRequirements,
  SCHEME, SettleResponse, X402_VERSION, decodeHeader, encodeHeader, kaptraExtra, networkOf, validInvoiceId,
} from "./x402.js";

export interface PayerOptions {
  rpc: string;
  mnemonic?: string;
  signer?: OfflineSigner;
  /** When set, this key is an agent that pays from owner's budget (x/agent grant). */
  owner?: string;
  /**
   * Who pays the gas. By default: the payer of the invoice when it holds KPTR (for an agent, through its
   * owner's fee grant), else the facilitator's gas sponsor when the seller's 402 names one, so dollars alone
   * are enough. Pass "" to always pay the gas from this key.
   */
  feeGranter?: string;
  gasPrice?: string;
  /**
   * Limits kept by this library for a key that pays its own dollars (KUSDT/KUSDC), per payment and per
   * 24 hours. An owner's grant is enforced by the chain and does not need it.
   */
  budget?: SpendBudget;
}

/** Below this much ukptr the payer can't pay its own gas for sure, and the sponsor is asked. */
const OWN_GAS_UKPTR = 5000n;

export function paymentRegistry(): Registry {
  return new Registry([
    ...defaultRegistryTypes,
    [MsgPayInvoiceCodec.typeUrl, MsgPayInvoiceCodec],
    [MsgAgentPayInvoiceCodec.typeUrl, MsgAgentPayInvoiceCodec],
  ] as any);
}

export class KaptraPayer {
  private constructor(readonly address: string, readonly network: string, private signing: SigningStargateClient, private gasPrice: GasPrice, private opts: PayerOptions) {}

  static async connect(opts: PayerOptions): Promise<KaptraPayer> {
    const signer = opts.signer ?? (opts.mnemonic ? await DirectSecp256k1HdWallet.fromMnemonic(opts.mnemonic.trim(), { prefix: "kptr" }) : undefined);
    if (!signer) throw new Error("pass mnemonic or signer");
    const [{ address }] = await signer.getAccounts();
    const gasPrice = GasPrice.fromString(opts.gasPrice ?? "0.0025ukptr");
    const comet = await Comet38Client.connect(opts.rpc);
    const signing = await SigningStargateClient.createWithSigner(comet, signer, { registry: paymentRegistry(), gasPrice });
    return new KaptraPayer(address, networkOf(await signing.getChainId()), signing, gasPrice, opts);
  }

  /** Whose money is spent. */
  get payer(): string { return this.opts.owner ?? this.address; }

  /** Picks the requirement this payer can pay. */
  choose(pr: PaymentRequired): PaymentRequirements | undefined {
    return this.options(pr)[0];
  }

  /** Every requirement this payer could pay (a dollar price is offered in KUSDT and in KUSDC). */
  options(pr: PaymentRequired): PaymentRequirements[] {
    return pr.accepts.filter((r) => r.scheme === SCHEME && r.network === this.network && kaptraExtra(r) && validInvoiceId(kaptraExtra(r)!.invoiceId));
  }

  async balance(asset: string): Promise<bigint> { return BigInt((await this.signing.getBalance(this.payer, asset)).amount); }

  /** The payer holds enough of the asset. */
  async holds(req: PaymentRequirements): Promise<boolean> {
    return (await this.balance(req.asset)) >= BigInt(req.amount);
  }

  get budget() { return this.opts.budget; }
  private counted(req: PaymentRequirements) { return !!this.opts.budget && !this.opts.owner && DOLLARS.includes(req.asset); }
  refund(req: PaymentRequirements) { if (this.counted(req)) this.opts.budget!.release(BigInt(req.amount), req.payTo); }

  private async granterFor(ex: { [k: string]: unknown }): Promise<string> {
    if (this.opts.feeGranter !== undefined) return this.opts.feeGranter;
    const sponsor = typeof ex.feeGranter === "string" ? ex.feeGranter : "";
    if (sponsor && BigInt((await this.signing.getBalance(this.payer, "ukptr")).amount) < OWN_GAS_UKPTR) return sponsor;
    return this.opts.owner ?? "";
  }

  /** Signs (does not broadcast) a payment for the requirements. */
  async createPayment(req: PaymentRequirements, resource?: PaymentRequired["resource"]): Promise<PaymentPayload> {
    const ex = kaptraExtra(req);
    if (!ex) throw new Error("requirements without invoiceId/validUntil");
    const amount = [{ denom: req.asset, amount: req.amount }];
    const msg = this.opts.owner
      ? { typeUrl: MsgAgentPayInvoiceCodec.typeUrl, value: MsgAgentPayInvoiceCodec.fromPartial({ agent: this.address, owner: this.opts.owner, merchant: req.payTo, invoiceId: ex.invoiceId, amount, validUntil: BigInt(ex.validUntil) }) }
      : { typeUrl: MsgPayInvoiceCodec.typeUrl, value: MsgPayInvoiceCodec.fromPartial({ payer: this.address, merchant: req.payTo, invoiceId: ex.invoiceId, amount, validUntil: BigInt(ex.validUntil) }) };
    const granter = await this.granterFor(ex);
    // simulation runs without the fee grant and, for a new account, without its public key, so leave room
    const gas = Math.ceil((await this.signing.simulate(this.address, [msg], "")) * 1.5) + 20_000 + (granter ? 30_000 : 0);
    const fee = { ...calculateFee(gas, this.gasPrice), ...(granter ? { granter } : {}) };
    const raw = await this.signing.sign(this.address, [msg], fee, "x402");
    if (this.counted(req)) this.opts.budget!.reserve(BigInt(req.amount), req.payTo, this.network);
    return {
      x402Version: X402_VERSION,
      resource,
      accepted: req,
      payload: { transaction: Buffer.from(TxRaw.encode(raw).finish()).toString("base64") },
    };
  }

  disconnect() { this.signing.disconnect(); }
}

export interface WrapOptions {
  /** Highest price paid without asking, per asset (smallest unit). Assets not listed are never paid. */
  maxAmount?: Record<string, string>;
  /** Highest price in dollars, e.g. "0.05": the same as listing KUSDT and KUSDC in maxAmount. */
  maxUsd?: string;
  /** Final say before paying; return false to refuse. */
  approve?: (req: PaymentRequirements, pr: PaymentRequired) => boolean | Promise<boolean>;
  /** Buy only from sellers that promise money back for a failed purchase. */
  requireMoneyBack?: boolean;
  /**
   * `moneyBack`: the seller's terms, if it has any. `retry`: asks for the same paid answer again, without
   * paying again; there when the seller keeps answers. A lost connection is retried without it.
   */
  onPayment?: (info: { requirements: PaymentRequirements; settlement?: SettleResponse; url: string; moneyBack?: MoneyBackTerms; retry?: () => Promise<Response> }) => void;
}

export class PaymentRefused extends Error {}

/** Reads the 402 answer from the PAYMENT-REQUIRED header, falling back to the JSON body. */
export async function readPaymentRequired(res: Response): Promise<PaymentRequired | undefined> {
  const h = decodeHeader<PaymentRequired>(res.headers.get(HEADER_REQUIRED));
  if (h) return h;
  try { return (await res.clone().json()) as PaymentRequired; } catch { return undefined; }
}

export const readSettlement = (res: Response) => decodeHeader<SettleResponse>(res.headers.get(HEADER_RESPONSE));

/** Anything that can pay an x402 answer: KaptraPayer (Kaptra) or EvmPayer (Arc). */
export interface X402Payer {
  readonly network: string;
  choose(pr: PaymentRequired): PaymentRequirements | undefined;
  /** all the options it could pay, best first; without it only choose() is used */
  options?(pr: PaymentRequired): PaymentRequirements[];
  /** used to pick between several options */
  holds?(req: PaymentRequirements): Promise<boolean>;
  createPayment(req: PaymentRequirements, resource?: PaymentRequired["resource"]): Promise<PaymentPayload>;
  /** gives back a budget reservation when the payment was not settled */
  refund?(req: PaymentRequirements): void;
}

/** The cap for an asset; 0x addresses match in any letter case. */
function capOf(maxAmount: Record<string, string>, asset: string): string | undefined {
  if (asset in maxAmount) return maxAmount[asset];
  if (/^0x/i.test(asset)) for (const [k, v] of Object.entries(maxAmount)) if (k.toLowerCase() === asset.toLowerCase()) return v;
  return undefined;
}

/**
 * Wraps fetch: an HTTP 402 is paid by the first payer that can pay one of the
 * offered options (in the order given), then the request is sent again.
 */
export function wrapFetch(f: typeof fetch, payer: X402Payer | X402Payer[], o: WrapOptions): typeof fetch {
  const payers = Array.isArray(payer) ? payer : [payer];
  const caps: Record<string, string> = { ...(o.maxUsd !== undefined ? Object.fromEntries(DOLLARS.map((d) => [d, usdToUnits(o.maxUsd!)])) : {}), ...o.maxAmount };
  return (async (input: RequestInfo | URL, init?: RequestInit) => {
    const first = await f(input, init);
    if (first.status !== 402) return first;
    const pr = await readPaymentRequired(first);
    if (!pr || pr.x402Version !== X402_VERSION) return first;
    const terms = moneyBackTerms(pr);
    if (o.requireMoneyBack && !terms) throw new PaymentRefused("the seller does not promise money back");
    let pick: { p: X402Payer; req: PaymentRequirements } | undefined;
    const why: string[] = [];
    for (const p of payers) {
      const one = p.options ? undefined : p.choose(pr);
      const all = p.options ? p.options(pr) : one ? [one] : [];
      if (!all.length) { why.push(`no option for ${p.network}`); continue; }
      const ok: PaymentRequirements[] = [];
      for (const req of all) {
        const cap = capOf(caps, req.asset);
        if (cap === undefined) why.push(`asset ${req.asset} is not allowed`);
        else if (BigInt(req.amount) > BigInt(cap)) why.push(`price ${req.amount}${req.asset} is above the limit ${cap}${req.asset}`);
        else ok.push(req);
      }
      if (!ok.length) continue;
      let req = ok[0];
      if (ok.length > 1 && p.holds) for (const r of ok) if (await p.holds(r)) { req = r; break; }
      pick = { p, req }; break;
    }
    if (!pick) throw new PaymentRefused(why.length === 1 && !why[0].startsWith("no option") ? why[0] : `${why.join("; ")} (offered: ${pr.accepts.map((a) => a.network).join(", ")})`);
    const { p, req } = pick;
    if (o.approve && !(await o.approve(req, pr))) throw new PaymentRefused("payment not approved");
    const payload = await p.createPayment(req, pr.resource);
    const headers = new Headers(init?.headers ?? (input instanceof Request ? input.headers : undefined));
    headers.set(HEADER_SIGNATURE, encodeHeader(payload));
    // a body that is a stream can be sent only once
    const canRetry = terms?.retryHours !== undefined && !(input instanceof Request && input.body) && !(init?.body instanceof ReadableStream);
    if (canRetry) headers.set(HEADER_RETRY_KEY, newRetryKey());
    const send = () => f(input, { ...init, headers });
    let second: Response;
    for (let i = 0; ; i++) {
      try { second = await send(); break; } catch (e) {
        if (!canRetry || i >= 2 || init?.signal?.aborted) { p.refund?.(req); throw e; }
        await new Promise((ok) => setTimeout(ok, 500 * 2 ** i));
      }
    }
    const settlement = readSettlement(second);
    if (!settlement?.success && second.status === 402) p.refund?.(req);
    o.onPayment?.({ requirements: req, settlement, url: String(input instanceof Request ? input.url : input), moneyBack: terms, retry: canRetry ? send : undefined });
    return second;
  }) as typeof fetch;
}

export { EvmPayer, SpendBudget, BudgetExceeded, newEvmKey } from "./evm-client.js";
export { DOLLARS, KAPTRA_MAINNET, KAPTRA_TESTNET, KUSDC, KUSDT, MAINNET_RPC, TESTNET_RPC, symbolOf, usdToUnits } from "./networks.js";
export { ARC_TESTNET, ARC_MAINNET, usdcToUnits, unitsToUsdc } from "./evm.js";
