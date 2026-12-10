// Facilitator for Kaptra's x402 "exact" scheme: checks a signed payment
// transaction (verify) and broadcasts it (settle). Anyone can run one; the
// project runs a public one. The protocol fee is taken on chain either way.
import { createServer, IncomingMessage, Server } from "node:http";
import { decodeTxRaw } from "@cosmjs/proto-signing";
import { QueryClient, StargateClient } from "@cosmjs/stargate";
import { Comet38Client } from "@cosmjs/tendermint-rpc";
import { SimulateRequest } from "cosmjs-types/cosmos/tx/v1beta1/service";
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
  if (/already paid|sequence mismatch|tx already exists/i.test(msg)) return "invalid_transaction_state";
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
}

export class KaptraFacilitator implements Facilitator {
  readonly network: string;
  private constructor(readonly chainId: string, private q: QueryClient, private stargate: StargateClient, private opts: FacilitatorOptions) {
    this.network = networkOf(chainId);
  }

  static async connect(rpc: string, opts: FacilitatorOptions = {}): Promise<KaptraFacilitator> {
    const comet = await Comet38Client.connect(rpc);
    const stargate = await StargateClient.create(comet);
    return new KaptraFacilitator(await stargate.getChainId(), new QueryClient(comet), stargate, opts);
  }

  async supported(): Promise<SupportedResponse> {
    return {
      kinds: [{ x402Version: X402_VERSION, scheme: SCHEME, network: this.network, extra: { feeBps: await this.feeBps() } }],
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

  /** Static checks: the payload matches the requirements and the transaction matches both. */
  check(p: PaymentPayload, req: PaymentRequirements, now = Math.floor(Date.now() / 1000)): VerifyResponse & { decoded?: DecodedPayment } {
    const bad = (invalidReason: string, invalidMessage: string, payer?: string) => ({ isValid: false, invalidReason, invalidMessage, payer });
    if (p?.x402Version !== X402_VERSION) return bad("invalid_x402_version", `x402Version must be ${X402_VERSION}`);
    if (req.scheme !== SCHEME || p.accepted?.scheme !== SCHEME) return bad("unsupported_scheme", `only "${SCHEME}"`);
    if (req.network !== this.network || p.accepted.network !== this.network) return bad("invalid_network", `this facilitator settles on ${this.network}`);
    const ex = kaptraExtra(req);
    if (!ex) return bad("invalid_payment_requirements", "extra.invoiceId and extra.validUntil are required");
    let d: DecodedPayment;
    try { d = decodePaymentTx(String(p.payload?.transaction ?? "")); } catch (e: any) { return bad("invalid_payload", e.message); }
    if (d.merchant !== req.payTo) return bad("invalid_exact_cosmos_payload_recipient_mismatch", "payTo differs", d.payer);
    if (d.denom !== req.asset) return bad("invalid_exact_cosmos_payload_asset_mismatch", "asset differs", d.payer);
    if (d.amount !== req.amount) return bad("invalid_exact_cosmos_payload_value_mismatch", "amount differs", d.payer);
    if (d.invoiceId !== ex.invoiceId) return bad("invalid_exact_cosmos_payload_invoice_mismatch", "invoiceId differs", d.payer);
    if (d.validUntil !== ex.validUntil) return bad("invalid_exact_cosmos_payload_valid_until_mismatch", "validUntil differs", d.payer);
    if (d.validUntil + (this.opts.skewSeconds ?? 5) < now) return bad("invalid_exact_cosmos_payload_expired", "the invoice has expired", d.payer);
    if (d.validUntil > now + req.maxTimeoutSeconds + (this.opts.skewSeconds ?? 5)) return bad("invalid_exact_cosmos_payload_valid_until", "validUntil is further away than maxTimeoutSeconds", d.payer);
    return { isValid: true, payer: d.payer, decoded: d };
  }

  async verify(p: PaymentPayload, req: PaymentRequirements): Promise<VerifyResponse> {
    const c = this.check(p, req);
    if (!c.isValid) return { isValid: false, invalidReason: c.invalidReason, invalidMessage: c.invalidMessage, payer: c.payer };
    try {
      // runs the whole transaction (signature, sequence, balance, agent budget, replay) without committing it
      const txBytes = Buffer.from(p.payload.transaction, "base64");
      await this.q.queryAbci("/cosmos.tx.v1beta1.Service/Simulate", SimulateRequest.encode(SimulateRequest.fromPartial({ txBytes })).finish());
    } catch (e: any) {
      const m = String(e?.message ?? e);
      return { isValid: false, invalidReason: reasonOf(m), invalidMessage: m.slice(0, 300), payer: c.payer };
    }
    return { isValid: true, payer: c.payer };
  }

  async settle(p: PaymentPayload, req: PaymentRequirements): Promise<SettleResponse> {
    const fail = (errorReason: string, errorMessage?: string, payer?: string, transaction = ""): SettleResponse =>
      ({ success: false, errorReason, errorMessage, payer, transaction, network: this.network });
    const v = await this.verify(p, req);
    if (!v.isValid) return fail(v.invalidReason ?? "invalid_payload", v.invalidMessage, v.payer);
    try {
      const res = await this.stargate.broadcastTx(Buffer.from(p.payload.transaction, "base64"), this.opts.settleTimeoutMs ?? 30_000, 500);
      if (res.code !== 0) return fail(reasonOf(res.rawLog ?? ""), res.rawLog, v.payer, res.transactionHash);
      return { success: true, payer: v.payer, transaction: res.transactionHash, network: this.network, amount: req.amount };
    } catch (e: any) {
      return fail("unexpected_settle_error", String(e?.message ?? e).slice(0, 300), v.payer);
    }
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
 */
export function serveFacilitator(f: KaptraFacilitator, port: number, host = "127.0.0.1"): Promise<Server> {
  const json = (res: import("node:http").ServerResponse, code: number, o: unknown) => {
    res.writeHead(code, { "content-type": "application/json", "access-control-allow-origin": "*" });
    res.end(JSON.stringify(o, (_k, v) => (typeof v === "bigint" ? v.toString() : v)));
  };
  const server = createServer(async (req, res) => {
    try {
      const u = new URL(req.url ?? "/", "http://x");
      if (req.method === "GET" && u.pathname === "/supported") return json(res, 200, await f.supported());
      if (req.method === "GET" && u.pathname === "/health") return json(res, 200, { ok: true, network: f.network });
      if (req.method === "GET" && u.pathname === "/payment") {
        const p = await f.payment(u.searchParams.get("merchant") ?? "", u.searchParams.get("invoiceId") ?? "");
        return p ? json(res, 200, p) : json(res, 404, { error: "not paid" });
      }
      const mm = /^\/merchant\/([^/]+)(\/payments)?$/.exec(u.pathname);
      if (req.method === "GET" && mm) {
        const addr = decodeURIComponent(mm[1]);
        return json(res, 200, mm[2] ? await f.merchantPayments(addr) : { ...(await f.merchantStats(addr)), feeBps: await f.feeBps() });
      }
      if (req.method === "POST" && (u.pathname === "/verify" || u.pathname === "/settle")) {
        const b = await readJson(req);
        if (!b?.paymentPayload || !b?.paymentRequirements) return json(res, 400, { isValid: false, success: false, invalidReason: "invalid_payload", errorReason: "invalid_payload" });
        const out = u.pathname === "/verify" ? await f.verify(b.paymentPayload, b.paymentRequirements) : await f.settle(b.paymentPayload, b.paymentRequirements);
        return json(res, 200, out);
      }
      json(res, 404, { error: "not found" });
    } catch (e: any) {
      json(res, 500, { error: String(e?.message ?? e) });
    }
  });
  return new Promise((ok) => server.listen(port, host, () => ok(server)));
}

