// Refunds for paywalls that take the money first (settle: "before") and promise
// money back. The refund is itself an invoice payment, from the seller's refund
// wallet to the buyer, with an invoice id derived from the purchase. The chain
// pays an invoice at most once, so a purchase can't be refunded twice, whatever
// crashes or is retried; and the gas sponsor covers it, so the refund wallet
// needs no KPTR when it pays back dollars.
//
// The buyer gets the full price: the wallet pays the 1% protocol fee on top.
import { createHash } from "node:crypto";
import { promises as fs } from "node:fs";
import { join } from "node:path";
import { KaptraPayer } from "./client.js";
import { KaptraFacilitator } from "./facilitator.js";
import { writeDurably } from "./moneyback.js";
import { Facilitator, PaymentPayload, PaymentRequirements, SCHEME } from "./x402.js";

/** What refunds need from a wallet (a fake one in tests). */
export interface RefundWallet {
  readonly address: string;
  readonly network: string;
  balance(asset: string): Promise<bigint>;
  /** the protocol fee, basis points */
  feeBps(): Promise<number>;
  /** who paid an invoice, and how much; null if it is not paid */
  receipt(payee: string, invoiceId: string): Promise<{ payer: string; amount: string } | null>;
  sign(req: PaymentRequirements): Promise<PaymentPayload>;
}

export async function openRefundWallet(o: { mnemonic: string; rpc: string }): Promise<RefundWallet> {
  const [payer, chain] = await Promise.all([KaptraPayer.connect(o), KaptraFacilitator.connect(o.rpc)]);
  return {
    address: payer.address, network: payer.network,
    balance: (asset) => payer.balance(asset),
    feeBps: () => chain.feeBps(),
    receipt: async (payee, id) => { const p = await chain.payment(payee, id); return p && { payer: p.payer, amount: p.amount[0]?.amount ?? "0" }; },
    sign: (req) => payer.createPayment(req),
  };
}

/** What has to be paid so that `net` arrives after the protocol fee. */
export function grossOf(net: bigint, feeBps: number): bigint {
  const bps = BigInt(feeBps);
  let g = (net * 10_000n) / (10_000n - bps);
  while (g - (g * bps) / 10_000n < net) g++;
  return g;
}

export interface Purchase { network: string; payTo: string; invoiceId: string; validUntil: number; amount: string; asset: string }

interface Owed extends Purchase {
  /** open: paid or about to be, no outcome yet; owed: to be paid back */
  state: "open" | "owed";
  payer?: string;
  why?: string;
}

/** The invoice id of a purchase's refund. n > 0 only if someone else has paid the ids before it. */
export const refundId = (p: Pick<Purchase, "network" | "payTo" | "invoiceId">, n = 0) =>
  "refund_" + createHash("sha256").update(`${p.network}\n${p.payTo}\n${p.invoiceId}`).digest("base64url") + (n ? `_${n}` : "");

export class Refunds {
  private items = new Map<string, Owed>();
  private wallet?: RefundWallet;
  private opening?: Promise<RefundWallet>;
  private queue: Promise<unknown> = Promise.resolve();
  private timer?: NodeJS.Timeout;
  /** what a crash left behind has been read */
  readonly ready: Promise<void>;

  constructor(readonly dir: string, private open: () => Promise<RefundWallet>, private fac: Facilitator,
    private sponsorOf: (network: string) => Promise<string | undefined>, readonly retryMs = 30_000) {
    this.ready = this.load();
    this.ready.then(() => { if (this.items.size) this.run(); }, (e) => console.error(`refunds: ${e?.message ?? e}`));
  }

  private path(key: string) { return join(this.dir, `${key}.json`); }
  private key(p: Purchase) { return createHash("sha256").update(`${p.network}\n${p.payTo}\n${p.invoiceId}`).digest("hex"); }

  private async load() {
    await fs.mkdir(this.dir, { recursive: true, mode: 0o700 });
    for (const f of await fs.readdir(this.dir)) {
      if (!f.endsWith(".json")) continue;
      const o = JSON.parse(await fs.readFile(join(this.dir, f), "utf8")) as Owed;
      // the process stopped in the middle of this purchase: whoever paid is paid back
      this.items.set(f.slice(0, -5), { ...o, state: "owed", why: o.why ?? "the service stopped during the purchase" });
    }
  }

  private getWallet(): Promise<RefundWallet> {
    if (this.wallet) return Promise.resolve(this.wallet);
    return (this.opening ??= this.open().then((w) => (this.wallet = w)).finally(() => { this.opening = undefined; }));
  }

  /** The wallet can pay this back on top of everything it already may have to. Throws if that can't be found out. */
  private async covers(p: Purchase): Promise<boolean> {
    const w = await this.getWallet();
    if (w.network !== p.network) throw new Error(`the refund wallet is on ${w.network}, the sale on ${p.network}`);
    const [bal, bps] = [await w.balance(p.asset), await w.feeBps()];
    let due = grossOf(BigInt(p.amount), bps);
    for (const o of this.items.values()) if (o.asset === p.asset && o.network === p.network) due += grossOf(BigInt(o.amount), bps);
    return bal >= due;
  }

  /**
   * Before the money is taken: sets the refund aside and writes the purchase down, so that a crash
   * can't lose it. False: the wallet does not hold enough, so the purchase must not go on.
   */
  start(p: Purchase): Promise<boolean> {
    // one at a time, or two purchases could count on the same money
    const job = this.starting.then(() => this.startNow(p));
    this.starting = job.catch(() => {});
    return job;
  }
  private starting: Promise<unknown> = Promise.resolve();

  private async startNow(p: Purchase): Promise<boolean> {
    await this.ready;
    if (!(await this.covers(p))) return false;
    const o: Owed = { ...p, state: "open" };
    this.items.set(this.key(p), o);
    try { await writeDurably(this.path(this.key(p)), JSON.stringify(o)); } catch (e) { this.items.delete(this.key(p)); throw e; }
    return true;
  }

  /** The purchase is complete, or was never paid. */
  async close(p: Purchase): Promise<void> {
    this.items.delete(this.key(p));
    await fs.rm(this.path(this.key(p)), { force: true });
  }

  /** The purchase failed: pay it back, now and until it works. */
  async owe(p: Purchase, payer: string | undefined, why: string): Promise<void> {
    const o: Owed = { ...p, state: "owed", payer, why };
    this.items.set(this.key(p), o);
    // still "open" on disk if this fails, which is paid back after a restart all the same
    await writeDurably(this.path(this.key(p)), JSON.stringify(o)).catch((e) => console.error(`refunds: ${e?.message ?? e}`));
    this.run();
  }

  /** Purchases to be paid back that have not been yet. */
  get owed(): number { return [...this.items.values()].filter((o) => o.state === "owed").length; }

  /** Tries every refund that is due, one after another. */
  run(): Promise<void> {
    clearTimeout(this.timer);
    const job = this.queue.then(async () => {
      for (const [key, o] of [...this.items]) {
        if (o.state !== "owed" || this.items.get(key) !== o) continue;
        try { if (await this.pay(o)) await this.close(o); } catch (e: any) {
          console.error(`refunds: ${o.amount}${o.asset} to ${o.payer ?? "the buyer"} for invoice ${o.invoiceId} is still owed: ${e?.message ?? e}`);
        }
      }
      clearTimeout(this.timer);
      if (this.owed) { this.timer = setTimeout(() => void this.run(), this.retryMs); this.timer.unref(); }
    });
    this.queue = job.catch(() => {});
    return job;
  }

  /** True when nothing is owed any more. */
  private async pay(o: Owed): Promise<boolean> {
    const w = await this.getWallet();
    if (w.network !== o.network) throw new Error(`the refund wallet is on ${w.network}`);
    const paid = await w.receipt(o.payTo, o.invoiceId);
    if (!paid) {
      // the chain takes no payment after validUntil; a minute for its clock
      if (Date.now() / 1000 > o.validUntil + 60) return true;
      throw new Error("the purchase itself is not on chain yet");
    }
    const amount = grossOf(BigInt(o.amount), await w.feeBps()).toString();
    for (let n = 0; n < 20; n++) {
      const invoiceId = refundId(o, n);
      const r = await w.receipt(paid.payer, invoiceId);
      if (r?.payer === w.address) return true;
      if (r) continue; // anyone can pay any invoice id; that is not our refund
      const feeGranter = await this.sponsorOf(o.network);
      const req: PaymentRequirements = {
        scheme: SCHEME, network: o.network, amount, asset: o.asset, payTo: paid.payer, maxTimeoutSeconds: 120,
        extra: { invoiceId, validUntil: Math.floor(Date.now() / 1000) + 120, ...(feeGranter ? { feeGranter } : {}) },
      };
      const s = await this.fac.settle(await w.sign(req), req);
      if (!s.success) throw new Error(`${s.errorReason}${s.errorMessage ? ": " + s.errorMessage : ""}`);
      console.log(`refunds: ${o.amount}${o.asset} returned to ${paid.payer} for invoice ${o.invoiceId} (${o.why}), transaction ${s.transaction}`);
      return true;
    }
    throw new Error("every refund id is taken");
  }
}
