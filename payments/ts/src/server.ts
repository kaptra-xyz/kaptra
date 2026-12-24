// Paywall middleware for sellers (AI services, APIs). Works with Express,
// Connect and plain node:http: (req, res, next).
//
//   app.get("/answer", kaptraPaywall({ payTo: "kptr1...", price: { kptr: "0.05" },
//     facilitator: "http://127.0.0.1:4020", network: "cosmos:kaptra-testnet-1" }), handler)
//
// Without a valid PAYMENT-SIGNATURE header the request gets HTTP 402 with the
// price (PAYMENT-REQUIRED header and the same JSON in the body). With one:
//   1. the payment is checked, nothing is charged;
//   2. the handler runs, its answer is held back;
//   3. an error (status 400 and up, or an exception) goes out as it is, uncharged;
//   4. a good answer is paid for on chain, and only then sent, with PAYMENT-RESPONSE.
// So nobody pays for an error, and no answer leaves unpaid. If the payment fails
// at step 4 the answer is dropped. The protocol fee (1%) is kept by the chain.
import { createHash, createHmac, randomBytes, timingSafeEqual } from "node:crypto";
import { join } from "node:path";
import type { IncomingMessage, ServerResponse } from "node:http";
import { ARC_TESTNET, isEvmNetwork, sameAddress, usdcToUnits } from "./evm.js";
import { DOLLARS, KAPTRA_MAINNET, usdToUnits } from "./networks.js";
import { HttpFacilitator } from "./facilitator.js";
import { holdResponse } from "./hold.js";
import { AnswerStore, HEADER_RETRY_KEY, MONEY_BACK, MoneyBackOptions, MoneyBackTerms, StoredAnswer, problemOf, validRetryKey, watchAnswer } from "./moneyback.js";
import { Purchase, RefundWallet, Refunds, openRefundWallet } from "./refund.js";
import {
  Facilitator, HEADER_REQUIRED, HEADER_RESPONSE, HEADER_SIGNATURE, PaymentPayload, PaymentRequired,
  PaymentRequirements, SCHEME, SettleResponse, X402_VERSION, decodeHeader, encodeHeader, kaptraExtra,
  newInvoiceId, validInvoiceId, VerifyResponse,
} from "./x402.js";

export type Price =
  | { usd: string }                  // e.g. "0.05" dollars, taken in KUSDT or KUSDC on the main network
  | { kptr: string }                 // e.g. "0.05" KPTR, turned into ukptr
  | { amount: string; asset: string }; // smallest unit of any bank denom, e.g. USDC over IBC

export interface PaidRequest {
  invoiceId: string;
  payer: string;
  amount: string;
  asset: string;
  /** on Kaptra known before settlement; on an EVM network empty until the payment is settled */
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
  /** "cosmos:<chain-id>"; when omitted: the main network for a { usd } price, else the facilitator's first one */
  network?: string;
  description?: string;
  serviceName?: string;
  mimeType?: string;
  /** seconds the agent has to pay. Default 120. */
  maxTimeoutSeconds?: number;
  /**
   * When the money is taken. "after" (default): once the handler has answered
   * with a status below 400; the answer is held back until the payment is
   * settled. "before": the handler runs only after the payment, and the buyer
   * has paid even if it fails. Use "before" only for answers that can't be held
   * back (event streams, very large files) or work that can't be thrown away,
   * and refuse bad requests with `validate`.
   */
  settle?: "after" | "before";
  /**
   * Promise the buyer money back for a failed purchase, and show it in the 402
   * answer. Off unless you set it. See moneyback.ts for what it covers.
   */
  moneyBack?: MoneyBackOptions;
  /**
   * Checks a request that comes with a payment, before anything is charged:
   * return an error text to answer 400 without taking the money.
   */
  validate?: (req: IncomingMessage) => string | undefined | void | Promise<string | undefined | void>;
  /** called once the payment is settled: after the handler, or before it with settle: "before" */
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

export function priceToAmount(p: Exclude<Price, { usd: string }>): { amount: string; asset: string } {
  if ("kptr" in p) {
    const s = String(p.kptr).trim();
    if (!/^\d+(\.\d{1,6})?$/.test(s)) throw new Error(`bad KPTR price "${s}"`);
    const [i, f = ""] = s.split(".");
    return { amount: (BigInt(i) * 1_000_000n + BigInt(f.padEnd(6, "0"))).toString(), asset: "ukptr" };
  }
  if (!/^\d+$/.test(p.amount)) throw new Error(`bad amount "${p.amount}"`);
  return { amount: p.amount, asset: p.asset };
}

/** What a price can be paid with: a dollar price in either dollar coin, any other price in one coin. */
export const priceOptions = (p: Price): { amount: string; asset: string }[] =>
  "usd" in p ? DOLLARS.map((asset) => ({ amount: usdToUnits(p.usd), asset })) : [priceToAmount(p)];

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

const notCharged = (network: string, payer?: string): SettleResponse => ({ success: false, errorReason: "not_charged", payer, transaction: "", network });

/** Adds PAYMENT-RESPONSE, readable from a browser, next to the headers the handler set. */
function setReceipt(res: ServerResponse, s: SettleResponse): void {
  res.setHeader(HEADER_RESPONSE, encodeHeader(s));
  const exposed = [res.getHeader("access-control-expose-headers") ?? []].flat().map(String).filter((h) => h !== `${HEADER_REQUIRED}, ${HEADER_RESPONSE}`);
  res.setHeader("access-control-expose-headers", [...exposed, `${HEADER_REQUIRED}, ${HEADER_RESPONSE}`].join(", "));
}

/** The facilitator does not know yet whether the payment went through. */
const isPending = (s: SettleResponse) => s.errorReason === "settlement_pending" || /retry with the same settlement ?id/i.test(s.errorMessage ?? "");

export function kaptraPaywall(o: PaywallOptions) {
  const fac: Facilitator = typeof o.facilitator === "string" ? new HttpFacilitator(o.facilitator) : o.facilitator;
  const timeout = o.maxTimeoutSeconds ?? 120;
  let networkP: Promise<string> | undefined;
  // the network fee sponsor of a network, asked from the facilitator; kept for 10 minutes
  const sponsors = new Map<string, { at: number; v: Promise<string | undefined> }>();
  const sponsorOf = (net: string): Promise<string | undefined> => {
    const c = sponsors.get(net);
    if (c && Date.now() - c.at < 600_000) return c.v;
    const v = fac.supported().then((s) => {
      const g = s.kinds.find((k) => k.scheme === SCHEME && k.network === net)?.extra?.feeGranter;
      return typeof g === "string" ? g : undefined;
    }).catch(() => { sponsors.delete(net); return undefined; }); // the price is still valid without it
    sponsors.set(net, { at: Date.now(), v });
    return v;
  };
  const network = () => (networkP ??= o.network ? Promise.resolve(o.network)
    : fac.supported().then((s) => {
      const k = s.kinds.find((k) => k.scheme === SCHEME && k.network.startsWith("cosmos:"));
      if (!k) throw new Error("facilitator does not support Kaptra");
      return k.network;
    }));

  if (!o.payTo && !o.evm?.length) throw new Error("kaptraPaywall: set payTo (Kaptra) or evm (Arc)");
  if (o.payTo && !o.price) throw new Error("kaptraPaywall: price is required with payTo");
  const mb = o.moneyBack;
  if (mb && !mb.dir) throw new Error("kaptraPaywall: moneyBack.dir is required");
  const hours = mb?.hours ?? 24, answerWithin = mb?.answerWithin ?? 120;
  if (!(hours > 0) || !(answerWithin > 0)) throw new Error("kaptraPaywall: moneyBack.hours and moneyBack.answerWithin must be above 0");
  let refunds: Refunds | undefined;
  if (mb && o.settle === "before") {
    if (o.evm?.length) throw new Error('kaptraPaywall: moneyBack with settle: "before" can pay back on Kaptra only; leave out evm');
    if (!mb.refund) throw new Error('kaptraPaywall: moneyBack with settle: "before" needs moneyBack.refund, the wallet that pays refunds');
    const from = mb.refund;
    refunds = new Refunds(join(mb.dir, "refunds"), async () => ("mnemonic" in from ? openRefundWallet(from) : (from as RefundWallet)), fac, sponsorOf);
  }
  const answers = mb && !refunds ? new AnswerStore(join(mb.dir, "answers"), hours) : undefined;
  const terms: MoneyBackTerms | undefined = mb && {
    v: 1, covers: ["error", "no-answer", "empty", ...(o.mimeType ? ["wrong-type" as const] : [])],
    ...(refunds ? { how: "refund", answerWithin } : { how: "charged-after", retryHours: hours }),
  };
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

  const inProgress = new Map<string, Promise<void>>();

  /**
   * Settles, asking again with the same settlement id while the outcome is
   * unknown (facilitator unreachable, transaction not in a block yet). After the
   * payment's own deadline it can't be included any more, so by then the chain
   * has the answer. Undefined: still unknown, the facilitator can't be reached.
   */
  const settleSurely = async (p: PaymentPayload, r: PaymentRequirements, validUntil: number): Promise<SettleResponse | undefined> => {
    const longest = Date.now() + (timeout + 15) * 1000;
    const until = Number.isFinite(validUntil) ? Math.min(longest, (validUntil + 15) * 1000) : longest;
    for (;;) {
      try {
        const s = await fac.settle(p, r);
        if (s.success || !isPending(s)) return s;
      } catch (e: any) {
        console.error(`kaptraPaywall: settle: ${e?.message ?? e}`);
      }
      if (Date.now() >= until) return undefined;
      await new Promise((ok) => setTimeout(ok, 1000));
    }
  };

  const report = async (paid: PaidRequest, req: IncomingMessage) => {
    if (o.webhook) void sendWebhook(o.webhook, { type: "invoice.paid", created: Math.floor(Date.now() / 1000), data: { ...paid } });
    await o.onPaid?.(paid, req);
  };

  const keyOf = (network: string, payTo: string, invoiceId: string) => `${network} ${payTo} ${invoiceId}`;

  /**
   * A buyer who lost a paid answer asks for it again with the key only they
   * know. True: the request has been answered. The price may have changed since,
   * so this comes before the payment is compared with the current one.
   */
  const giveAgain = async (payload: PaymentPayload, retryKey: string, url: string, req: IncomingMessage, res: ServerResponse): Promise<boolean> => {
    const a = payload.accepted;
    const invoiceId = isEvmNetwork(a?.network) ? (payload.payload as any)?.authorization?.nonce : a && kaptraExtra(a)?.invoiceId;
    if (!invoiceId) return false;
    const key = keyOf(a.network, a.payTo, String(invoiceId));
    // the first request may still be running
    for (let p; (p = inProgress.get(key)); ) await p;
    let finished!: () => void;
    inProgress.set(key, new Promise((ok) => (finished = ok)));
    try { return await giveStored(payload, String(invoiceId), key, retryKey, url, req, res); } finally { inProgress.delete(key); finished(); }
  };
  const giveStored = async (payload: PaymentPayload, invoiceId: string, key: string, retryKey: string, url: string, req: IncomingMessage, res: ServerResponse): Promise<boolean> => {
    const a = payload.accepted;
    const st = await answers!.get(key, retryKey);
    if (!st) return false;
    // the same settlement id gets the same outcome: this charges at most once, and usually not at all
    const until = isEvmNetwork(a.network) ? Number((payload.payload as any).authorization.validBefore) : Number(st.requirements.extra?.validUntil);
    const s = await settleSurely(payload, st.requirements, until);
    if (s && !s.success) { await answers!.drop(key); return false; }
    if (!s) {
      setReceipt(res, { success: false, errorReason: "settlement_unknown", transaction: "", network: a.network });
      res.statusCode = 503;
      res.setHeader("content-type", "application/json");
      res.end(JSON.stringify({ error: "the outcome of the payment is not known yet; ask again with the same payment" }));
      return true;
    }
    res.statusCode = st.status;
    for (const [k, h] of Object.entries(st.headers)) res.setHeader(k, h);
    setReceipt(res, s);
    res.end(Buffer.from(st.body, "base64"));
    if (!st.sold) {
      await answers!.sold(key, st).catch((e) => console.error("kaptraPaywall:", e));
      const r = st.requirements;
      await report({ invoiceId, payer: s.payer ?? "", amount: r.amount, asset: r.asset, transaction: s.transaction, network: r.network, resource: url }, req)
        .catch((e) => console.error("kaptraPaywall: onPaid:", e));
    }
    return true;
  };

  return async function paywall(req: IncomingMessage, res: ServerResponse, next: (err?: unknown) => void) {
    try {
      const host = req.headers.host ?? "localhost";
      const url = (o.publicUrl ?? `http://${host}`).replace(/\/$/, "") + (req.url ?? "/");
      const price = o.payTo ? (typeof o.price === "function" ? await o.price(req) : o.price!) : undefined;
      const net = price ? (o.network ?? ("usd" in price ? KAPTRA_MAINNET : await network())) : "";
      const bases = price ? priceOptions(price).map((kp) => ({ scheme: SCHEME, network: net, amount: kp.amount, asset: kp.asset, payTo: o.payTo!, maxTimeoutSeconds: timeout })) : [];
      const feeGranter = bases.some((b) => DOLLARS.includes(b.asset)) ? await sponsorOf(net) : undefined;
      const evmOffers = await evmOptions(req);
      const resource = { url, description: o.description, mimeType: o.mimeType, serviceName: o.serviceName };

      const ask = (error?: string) => {
        const pr: PaymentRequired = {
          x402Version: X402_VERSION, error, resource,
          ...(terms ? { extensions: { [MONEY_BACK]: { info: terms } } } : {}),
          accepts: [
            ...bases.map((b) => ({ ...b, extra: { invoiceId: newInvoiceId(), validUntil: Math.floor(Date.now() / 1000) + timeout, ...(feeGranter ? { feeGranter } : {}) } })),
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

      const rk = req.headers[HEADER_RETRY_KEY.toLowerCase()];
      const retryKey = answers && validRetryKey(rk) ? rk : undefined;
      if (retryKey && (await giveAgain(payload, retryKey, url, req, res))) return;

      if (isEvmNetwork(payload.accepted?.network)) {
        // the whole requirement comes from us; the payer only picks which of our offers
        const a = payload.accepted;
        const offer = evmOffers.find((r) => r.network === a.network && r.amount === a.amount && sameAddress(r.asset, a.asset) && sameAddress(r.payTo, a.payTo));
        if (!offer) return ask("the payment does not match the current price");
        const auth = (payload.payload as any)?.authorization ?? {};
        return await serve({ ...payload, accepted: offer }, offer, String(auth.nonce ?? ""), Number(auth.validBefore), "");
      }
      if (!bases.length) return ask(evmOffers.length ? "this service takes payment on " + evmOffers.map((r) => r.network).join(", ") : "payments are unavailable right now");

      // The price, asset, merchant and network come from us; only the invoice
      // id and its deadline come from the agent's copy of our 402 answer.
      const ex = kaptraExtra(payload.accepted ?? ({} as PaymentRequirements));
      if (!ex || !validInvoiceId(ex.invoiceId)) return ask("missing invoice id");
      const a = payload.accepted;
      const base = bases.find((b) => a.scheme === b.scheme && a.network === b.network && a.amount === b.amount && a.asset === b.asset && a.payTo === b.payTo);
      if (!base) return ask("the payment does not match the current price");
      const txHash = createHash("sha256").update(Buffer.from(String((payload.payload as any)?.transaction ?? ""), "base64")).digest("hex").toUpperCase();
      return await serve(payload, { ...base, extra: { invoiceId: ex.invoiceId, validUntil: ex.validUntil } }, ex.invoiceId, ex.validUntil, txHash);

      async function serve(payment: PaymentPayload, offer: PaymentRequirements, invoiceId: string, validUntil: number, transaction: string): Promise<void> {
        const json = (status: number, error: string, receipt?: SettleResponse) => {
          if (receipt) setReceipt(res, receipt);
          res.statusCode = status;
          res.setHeader("content-type", "application/json");
          res.end(JSON.stringify({ error }));
        };
        const bad = await o.validate?.(req);
        if (bad) return json(400, bad, notCharged(offer.network));

        // One payment sent several times at once runs the handler once here; between
        // instances the facilitator lets only one of them settle.
        const key = keyOf(offer.network, offer.payTo, invoiceId);
        if (inProgress.has(key)) return ask("this payment is already being processed");
        let finished!: () => void;
        inProgress.set(key, new Promise((ok) => (finished = ok)));
        try {
          // A fresh settlement id per request: if the same payment arrives twice
          // (two requests, two instances), only one of them is served.
          const settlementId = o.settlementId ? await o.settlementId(req) : newSettlementId();
          const requirements: PaymentRequirements = { ...offer, extra: { ...offer.extra, settlementId } };
          const paid: PaidRequest = { invoiceId, payer: "", amount: offer.amount, asset: offer.asset, transaction, network: offer.network, resource: url };
          (req as any).kaptraPayment = paid;

          /** Takes the money. Undefined: it failed, and the buyer has been answered. */
          const charge = async (drop?: () => void, onUnknown?: () => void): Promise<SettleResponse | undefined> => {
            const s = await settleSurely(payment, requirements, validUntil);
            if (s?.success) {
              Object.assign(paid, { payer: s.payer ?? paid.payer, transaction: s.transaction || paid.transaction, network: s.network || paid.network });
              return s;
            }
            drop?.();
            if (s) { ask(`${s.errorReason}${s.errorMessage ? ": " + s.errorMessage : ""}`); return undefined; }
            onUnknown?.();
            console.error(`kaptraPaywall: the outcome of payment ${invoiceId} (${offer.network}, transaction ${transaction || "unknown"}) is not known; the answer was not sent`);
            json(503, "the payment was sent but its outcome is not known yet; check the transaction before paying again",
              { success: false, errorReason: "settlement_unknown", payer: paid.payer, transaction, network: offer.network });
            return undefined;
          };
          const announce = () => report(paid, req);
          const payFirst = async () => {
            if (refunds) return await payFirstRefundable(refunds);
            const s = await charge();
            if (!s) return;
            setReceipt(res, s);
            await announce();
            next();
          };
          const payFirstRefundable = async (rf: Refunds) => {
            const purchase: Purchase = { network: offer.network, payTo: offer.payTo, invoiceId, validUntil, amount: offer.amount, asset: offer.asset };
            // checked before it is written down: an invoice paid earlier is not this purchase's to pay back
            const v = await fac.verify(payment, requirements).catch((e: any) => { console.error(`kaptraPaywall: facilitator: ${e?.message ?? e}`); return undefined; });
            if (!v) return json(503, "payments are unavailable right now, nothing was charged", notCharged(offer.network));
            if (!v.isValid) return ask(`${v.invalidReason}${v.invalidMessage ? ": " + v.invalidMessage : ""}`);
            const covered = await rf.start(purchase).catch((e: any) => { console.error(`kaptraPaywall: refund wallet: ${e?.message ?? e}`); return false; });
            if (!covered) {
              console.error(`kaptraPaywall: the refund wallet can't cover ${offer.amount}${offer.asset}; sales are paused until it is topped up`);
              return json(503, "the service can't guarantee a refund right now, nothing was charged", notCharged(offer.network, v.payer));
            }
            let unknown = false;
            const s = await charge(() => {}, () => { unknown = true; });
            if (!s) {
              // an unknown outcome is looked up on chain: if the money did move, it is paid back
              return unknown ? await rf.owe(purchase, undefined, "the outcome of the payment was not known") : await rf.close(purchase);
            }
            setReceipt(res, s);
            const w = watchAnswer(res, { answerWithin, mimeType: o.mimeType, isHead: req.method === "HEAD" });
            void w.outcome.then((why) => (why ? rf.owe(purchase, s.payer, why) : rf.close(purchase)))
              .catch((e) => console.error(`kaptraPaywall: refund of ${invoiceId}: ${e?.message ?? e}`));
            try {
              await announce();
              const run = Promise.resolve((next as () => unknown)());
              let over = false;
              run.catch((e) => { if (over) console.error("kaptraPaywall: the handler failed after its answer:", e); });
              // a handler that never returns must not hold the payment
              await Promise.race([run, w.outcome.then(() => { over = true; })]);
            } catch (e) { w.failed("the service failed"); throw e; }
          };
          if (o.settle === "before") return await payFirst();

          let v: VerifyResponse;
          try { v = await fac.verify(payment, requirements); } catch (e: any) {
            console.error(`kaptraPaywall: facilitator: ${e?.message ?? e}`);
            return json(503, "payments are unavailable right now, nothing was charged", notCharged(offer.network));
          }
          if (!v.isValid) {
            // the seller's own settlement id: this may be a retry of a request paid before a restart
            if (o.settlementId) return await payFirst();
            return ask(`${v.invalidReason}${v.invalidMessage ? ": " + v.invalidMessage : ""}`);
          }
          paid.payer = v.payer ?? "";

          const held = holdResponse(res);
          let failed: unknown;
          try {
            const run: unknown = (next as () => unknown)();
            // an async handler that throws would leave the buyer waiting
            const crash = new Promise<never>((_, no) => { if (run && typeof (run as any).then === "function") (run as Promise<unknown>).then(undefined, no); });
            await Promise.race([held.ended, crash]);
          } catch (e) { failed = e ?? new Error("the handler failed"); }
          if (held.gone()) return held.drop(); // nobody to answer, so nothing to charge for
          if (failed) {
            console.error("kaptraPaywall: the handler failed, nothing was charged:", failed);
            held.drop();
            return json(500, "the service failed, nothing was charged", notCharged(offer.network));
          }
          if (res.statusCode >= 400) {
            setReceipt(res, notCharged(offer.network, v.payer));
            return held.release();
          }
          let stored: StoredAnswer | undefined;
          if (mb) {
            const answer = { status: res.statusCode, headers: { ...res.getHeaders() } as Record<string, string | number | string[]>, body: held.body() };
            let wrong = req.method === "HEAD" ? undefined : problemOf(answer.body.length, res.getHeader("content-type"), o.mimeType);
            try { wrong ??= (await mb.check?.(answer)) || undefined; } catch (e) { console.error("kaptraPaywall: moneyBack.check:", e); wrong = "the answer could not be checked"; }
            if (!wrong && retryKey) {
              try { stored = await answers!.put(key, retryKey, requirements, answer); } catch (e) { console.error("kaptraPaywall: the answer could not be stored:", e); wrong = "the answer could not be stored"; }
            }
            if (wrong) {
              held.drop();
              return json(502, `the service failed (${wrong}), nothing was charged`, notCharged(offer.network, v.payer));
            }
          }
          let unsure = false;
          const s = await charge(held.drop, () => { unsure = true; });
          if (!s) { if (stored && !unsure) await answers!.drop(key); return; }
          setReceipt(res, s);
          held.release();
          if (stored) await answers!.sold(key, stored).catch((e) => console.error("kaptraPaywall:", e));
          await announce().catch((e) => console.error("kaptraPaywall: onPaid:", e));
        } finally {
          inProgress.delete(key);
          finished();
        }
      }
    } catch (e) {
      next(e);
    }
  };
}
