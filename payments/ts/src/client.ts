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
  /** Who pays the gas: by default the owner (fee grant) for agents, else the key itself. Pass "" to pay gas yourself. */
  feeGranter?: string;
  gasPrice?: string;
}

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
    return pr.accepts.find((r) => r.scheme === SCHEME && r.network === this.network && kaptraExtra(r) && validInvoiceId(kaptraExtra(r)!.invoiceId));
  }

  /** Signs (does not broadcast) a payment for the requirements. */
  async createPayment(req: PaymentRequirements, resource?: PaymentRequired["resource"]): Promise<PaymentPayload> {
    const ex = kaptraExtra(req);
    if (!ex) throw new Error("requirements without invoiceId/validUntil");
    const amount = [{ denom: req.asset, amount: req.amount }];
    const msg = this.opts.owner
      ? { typeUrl: MsgAgentPayInvoiceCodec.typeUrl, value: MsgAgentPayInvoiceCodec.fromPartial({ agent: this.address, owner: this.opts.owner, merchant: req.payTo, invoiceId: ex.invoiceId, amount, validUntil: BigInt(ex.validUntil) }) }
      : { typeUrl: MsgPayInvoiceCodec.typeUrl, value: MsgPayInvoiceCodec.fromPartial({ payer: this.address, merchant: req.payTo, invoiceId: ex.invoiceId, amount, validUntil: BigInt(ex.validUntil) }) };
    const granter = this.opts.feeGranter ?? this.opts.owner ?? "";
    // simulation runs without the fee grant and, for a new account, without its public key, so leave room
    const gas = Math.ceil((await this.signing.simulate(this.address, [msg], "")) * 1.5) + 20_000 + (granter ? 30_000 : 0);
    const fee = { ...calculateFee(gas, this.gasPrice), ...(granter ? { granter } : {}) };
    const raw = await this.signing.sign(this.address, [msg], fee, "x402");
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
  maxAmount: Record<string, string>;
  /** Final say before paying; return false to refuse. */
  approve?: (req: PaymentRequirements, pr: PaymentRequired) => boolean | Promise<boolean>;
  onPayment?: (info: { requirements: PaymentRequirements; settlement?: SettleResponse; url: string }) => void;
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
  return (async (input: RequestInfo | URL, init?: RequestInit) => {
    const first = await f(input, init);
    if (first.status !== 402) return first;
    const pr = await readPaymentRequired(first);
    if (!pr || pr.x402Version !== X402_VERSION) return first;
    let pick: { p: X402Payer; req: PaymentRequirements } | undefined;
    const why: string[] = [];
    for (const p of payers) {
      const req = p.choose(pr);
      if (!req) { why.push(`no option for ${p.network}`); continue; }
      const cap = capOf(o.maxAmount, req.asset);
      if (cap === undefined) { why.push(`asset ${req.asset} is not allowed`); continue; }
      if (BigInt(req.amount) > BigInt(cap)) { why.push(`price ${req.amount}${req.asset} is above the limit ${cap}${req.asset}`); continue; }
      pick = { p, req }; break;
    }
    if (!pick) throw new PaymentRefused(why.length === 1 && !why[0].startsWith("no option") ? why[0] : `${why.join("; ")} (offered: ${pr.accepts.map((a) => a.network).join(", ")})`);
    const { p, req } = pick;
    if (o.approve && !(await o.approve(req, pr))) throw new PaymentRefused("payment not approved");
    const payload = await p.createPayment(req, pr.resource);
    const headers = new Headers(init?.headers ?? (input instanceof Request ? input.headers : undefined));
    headers.set(HEADER_SIGNATURE, encodeHeader(payload));
    let second: Response;
    try { second = await f(input, { ...init, headers }); } catch (e) { p.refund?.(req); throw e; }
    const settlement = readSettlement(second);
    if (!settlement?.success && second.status === 402) p.refund?.(req);
    o.onPayment?.({ requirements: req, settlement, url: String(input instanceof Request ? input.url : input) });
    return second;
  }) as typeof fetch;
}

export { EvmPayer, SpendBudget, BudgetExceeded, newEvmKey } from "./evm-client.js";
export { ARC_TESTNET, ARC_MAINNET, usdcToUnits, unitsToUsdc } from "./evm.js";
