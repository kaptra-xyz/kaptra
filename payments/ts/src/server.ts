// Paywall middleware for sellers (AI services, APIs). Works with Express,
// Connect and plain node:http: (req, res, next).
//
//   app.get("/answer", kaptraPaywall({ payTo: "kptr1...", price: { kptr: "0.05" },
//     facilitator: "http://127.0.0.1:4020", network: "cosmos:kaptra-testnet-1" }), handler)
//
// Without a valid PAYMENT-SIGNATURE header the request gets HTTP 402 with the
// price (PAYMENT-REQUIRED header and the same JSON in the body). With one, the
// payment is settled on chain first, then the handler runs and the response
// carries PAYMENT-RESPONSE. The protocol fee (1%) is kept by the chain.
import { createHmac, randomBytes, timingSafeEqual } from "node:crypto";
import type { IncomingMessage, ServerResponse } from "node:http";
import { ARC_TESTNET, isEvmNetwork, sameAddress, usdcToUnits } from "./evm.js";
import { HttpFacilitator } from "./facilitator.js";
import {
  Facilitator, HEADER_REQUIRED, HEADER_RESPONSE, HEADER_SIGNATURE, PaymentPayload, PaymentRequired,
  PaymentRequirements, SCHEME, SettleResponse, X402_VERSION, decodeHeader, encodeHeader, kaptraExtra,
  newInvoiceId, validInvoiceId,
} from "./x402.js";

export type Price =
  | { kptr: string }                 // e.g. "0.05" KPTR, turned into ukptr
  | { amount: string; asset: string }; // smallest unit of any bank denom, e.g. USDC over IBC

export interface PaidRequest {
  invoiceId: string;
  payer: string;
  amount: string;
  asset: string;
  transaction: string;
  network: string;
  resource: string;
}

/** A second way to pay: USDC on an EVM network (Arc), x402 "exact" with EIP-3009. */
export interface EvmAccept {
  /** the seller's 0x address there */
  payTo: string;
  /** price in USDC, e.g. "0.01" */
  usdc: string | ((req: IncomingMessage) => string | Promise<string>);
  /** default Arc testnet, eip155:5042002 */
  network?: string;
  /** token and EIP-712 domain; asked from the facilitator when omitted */
  asset?: string; name?: string; version?: string;
}

export interface PaywallOptions {
  /** merchant's kptr1... address that receives the money on Kaptra; omit to take only EVM payments */
  payTo?: string;
  /** the Kaptra price (needed with payTo) */
  price?: Price | ((req: IncomingMessage) => Price | Promise<Price>);
  /** also (or only) accept USDC on Arc */
  evm?: EvmAccept[];
  /** a Facilitator, or the URL of one */
  facilitator: Facilitator | string;
  /** "cosmos:<chain-id>"; asked from the facilitator when omitted */
  network?: string;
  description?: string;
  serviceName?: string;
  mimeType?: string;
  /** seconds the agent has to pay. Default 120. */
  maxTimeoutSeconds?: number;
  /** called after the payment is settled, before the handler runs */
  onPaid?: (p: PaidRequest, req: IncomingMessage) => void | Promise<void>;
  /** POSTs an invoice.paid event, signed with HMAC-SHA256 (see verifyWebhook) */
  webhook?: { url: string; secret: string };
  /**
   * The settlement id for this paid request, at most 64 bytes. Default: a new
   * random id per request. To retry a settlement after your own restart, return
   * an id you stored with the request before settling.
   */
  settlementId?: (req: IncomingMessage) => string | Promise<string>;
  /** public base URL used in resource.url (default from the Host header) */
  publicUrl?: string;
}

export function priceToAmount(p: Price): { amount: string; asset: string } {
  if ("kptr" in p) {
    const s = String(p.kptr).trim();
    if (!/^\d+(\.\d{1,6})?$/.test(s)) throw new Error(`bad KPTR price "${s}"`);
    const [i, f = ""] = s.split(".");
    return { amount: (BigInt(i) * 1_000_000n + BigInt(f.padEnd(6, "0"))).toString(), asset: "ukptr" };
  }
  if (!/^\d+$/.test(p.amount)) throw new Error(`bad amount "${p.amount}"`);
  return { amount: p.amount, asset: p.asset };
}

/** Signs a webhook body: header value "t=<unix>,v1=<hex hmac of `${t}.${body}`>". */
export function signWebhook(secret: string, body: string, t = Math.floor(Date.now() / 1000)): string {
  return `t=${t},v1=${createHmac("sha256", secret).update(`${t}.${body}`).digest("hex")}`;
}

/** Checks the Kaptra-Signature header of a webhook. Refuses events older than toleranceSec. */
export function verifyWebhook(secret: string, header: string | undefined, body: string, toleranceSec = 300, now = Math.floor(Date.now() / 1000)): boolean {
  const m = /^t=(\d+),v1=([0-9a-f]{64})$/.exec(header ?? "");
  if (!m) return false;
  const t = Number(m[1]);
  if (Math.abs(now - t) > toleranceSec) return false;
  const want = Buffer.from(createHmac("sha256", secret).update(`${t}.${body}`).digest("hex"));
  const got = Buffer.from(m[2]);
  return want.length === got.length && timingSafeEqual(want, got);
}

async function sendWebhook(w: { url: string; secret: string }, event: unknown): Promise<void> {
  const body = JSON.stringify(event);
  for (let i = 0; i < 3; i++) {
    try {
      const r = await fetch(w.url, { method: "POST", headers: { "content-type": "application/json", "kaptra-signature": signWebhook(w.secret, body) }, body });
      if (r.ok) return;
    } catch { /* retry */ }
    await new Promise((ok) => setTimeout(ok, 1000 * 2 ** i));
  }
}

/** A fresh settlement id (128 bits). */
export const newSettlementId = () => "stl_" + randomBytes(16).toString("base64url");

export function kaptraPaywall(o: PaywallOptions) {
  const fac: Facilitator = typeof o.facilitator === "string" ? new HttpFacilitator(o.facilitator) : o.facilitator;
  const timeout = o.maxTimeoutSeconds ?? 120;
  let networkP: Promise<string> | undefined;
  const network = () => (networkP ??= o.network ? Promise.resolve(o.network)
    : fac.supported().then((s) => {
      const k = s.kinds.find((k) => k.scheme === SCHEME && k.network.startsWith("cosmos:"));
      if (!k) throw new Error("facilitator does not support Kaptra");
      return k.network;
    }));

  if (!o.payTo && !o.evm?.length) throw new Error("kaptraPaywall: set payTo (Kaptra) or evm (Arc)");
  if (o.payTo && !o.price) throw new Error("kaptraPaywall: price is required with payTo");
  const evmKinds = new Map<string, Promise<{ asset: string; name: string; version: string }>>();
  const evmKind = (a: EvmAccept) => {
    const net = a.network ?? ARC_TESTNET.network;
    if (a.asset && a.name && a.version) return Promise.resolve({ asset: a.asset, name: a.name, version: a.version });
    let k = evmKinds.get(net);
    if (!k) {
      k = fac.supported().then((s) => {
        const x = s.kinds.find((k) => k.scheme === SCHEME && k.network === net)?.extra as any;
        const t = (x?.assets ?? []).find((t: any) => !a.asset || sameAddress(t.asset, a.asset));
        if (!t) throw new Error(`facilitator does not support ${net}`);
        return { asset: t.asset, name: t.name, version: t.version };
      });
      k.catch(() => evmKinds.delete(net));
      evmKinds.set(net, k);
    }
    return k;
  };
  // an EVM offer the facilitator can't serve right now is left out; the others still work
  const evmOptions = async (req: IncomingMessage): Promise<PaymentRequirements[]> =>
    (await Promise.all((o.evm ?? []).map(async (a) => {
      const k = await evmKind(a).catch(() => undefined);
      if (!k) return undefined;
      const usdc = typeof a.usdc === "function" ? await a.usdc(req) : a.usdc;
      return {
        scheme: SCHEME, network: a.network ?? ARC_TESTNET.network, amount: usdcToUnits(usdc), asset: k.asset, payTo: a.payTo,
        maxTimeoutSeconds: timeout, extra: { name: k.name, version: k.version },
      } as PaymentRequirements;
    }))).filter((r): r is PaymentRequirements => r !== undefined);

  return async function paywall(req: IncomingMessage, res: ServerResponse, next: (err?: unknown) => void) {
    try {
      const host = req.headers.host ?? "localhost";
      const url = (o.publicUrl ?? `http://${host}`).replace(/\/$/, "") + (req.url ?? "/");
      const kp = o.payTo ? priceToAmount(typeof o.price === "function" ? await o.price(req) : o.price!) : undefined;
      const base = kp ? { scheme: SCHEME, network: await network(), amount: kp.amount, asset: kp.asset, payTo: o.payTo!, maxTimeoutSeconds: timeout } : undefined;
      const evmOffers = await evmOptions(req);
      const resource = { url, description: o.description, mimeType: o.mimeType, serviceName: o.serviceName };

      const ask = (error?: string) => {
        const pr: PaymentRequired = {
          x402Version: X402_VERSION, error, resource,
          accepts: [
            ...(base ? [{ ...base, extra: { invoiceId: newInvoiceId(), validUntil: Math.floor(Date.now() / 1000) + timeout } }] : []),
            ...evmOffers,
          ],
        };
        res.statusCode = 402;
        res.setHeader("content-type", "application/json");
        res.setHeader(HEADER_REQUIRED, encodeHeader(pr));
        res.setHeader("access-control-expose-headers", `${HEADER_REQUIRED}, ${HEADER_RESPONSE}`);
        res.end(JSON.stringify(pr));
      };

      const header = req.headers[HEADER_SIGNATURE.toLowerCase()] ?? req.headers["x-payment"];
      const payload = decodeHeader<PaymentPayload>(Array.isArray(header) ? header[0] : header);
      if (!payload) return ask(header ? "malformed PAYMENT-SIGNATURE header" : undefined);

      if (isEvmNetwork(payload.accepted?.network)) {
        // the whole requirement comes from us; the payer only picks which of our offers
        const a = payload.accepted;
        const offer = evmOffers.find((r) => r.network === a.network && r.amount === a.amount && sameAddress(r.asset, a.asset) && sameAddress(r.payTo, a.payTo));
        if (!offer) return ask("the payment does not match the current price");
        const settlementId = o.settlementId ? await o.settlementId(req) : newSettlementId();
        const s: SettleResponse = await fac.settle({ ...payload, accepted: offer }, { ...offer, extra: { ...offer.extra, settlementId } });
        if (!s.success) return ask(`${s.errorReason}${s.errorMessage ? ": " + s.errorMessage : ""}`);
        res.setHeader(HEADER_RESPONSE, encodeHeader(s));
        res.setHeader("access-control-expose-headers", `${HEADER_REQUIRED}, ${HEADER_RESPONSE}`);
        const auth = (payload.payload as any)?.authorization ?? {};
        const paid: PaidRequest = { invoiceId: String(auth.nonce ?? ""), payer: s.payer ?? "", amount: offer.amount, asset: offer.asset, transaction: s.transaction, network: s.network, resource: url };
        (req as any).kaptraPayment = paid;
        if (o.webhook) void sendWebhook(o.webhook, { type: "invoice.paid", created: Math.floor(Date.now() / 1000), data: paid });
        if (o.onPaid) await o.onPaid(paid, req);
        return next();
      }
      if (!base) return ask(evmOffers.length ? "this service takes payment on " + evmOffers.map((r) => r.network).join(", ") : "payments are unavailable right now");

      // The price, asset, merchant and network come from us; only the invoice
      // id and its deadline come from the agent's copy of our 402 answer.
      const ex = kaptraExtra(payload.accepted ?? ({} as PaymentRequirements));
      if (!ex || !validInvoiceId(ex.invoiceId)) return ask("missing invoice id");
      const a = payload.accepted;
      if (a.scheme !== base.scheme || a.network !== base.network || a.amount !== base.amount || a.asset !== base.asset || a.payTo !== base.payTo)
        return ask("the payment does not match the current price");
      // A fresh settlement id per request: if the same payment arrives twice
      // (two requests, two instances), only one of them is served.
      const settlementId = o.settlementId ? await o.settlementId(req) : newSettlementId();
      const requirements: PaymentRequirements = { ...base, extra: { invoiceId: ex.invoiceId, validUntil: ex.validUntil, settlementId } };

      const s: SettleResponse = await fac.settle(payload, requirements);
      if (!s.success) return ask(`${s.errorReason}${s.errorMessage ? ": " + s.errorMessage : ""}`);

      res.setHeader(HEADER_RESPONSE, encodeHeader(s));
      res.setHeader("access-control-expose-headers", `${HEADER_REQUIRED}, ${HEADER_RESPONSE}`);
      const paid: PaidRequest = { invoiceId: ex.invoiceId, payer: s.payer ?? "", amount: base.amount, asset: base.asset, transaction: s.transaction, network: s.network, resource: url };
      (req as any).kaptraPayment = paid;
      if (o.webhook) void sendWebhook(o.webhook, { type: "invoice.paid", created: Math.floor(Date.now() / 1000), data: paid });
      if (o.onPaid) await o.onPaid(paid, req);
      next();
    } catch (e) {
      next(e);
    }
  };
}
