// "Money back": a promise a seller can switch on in the paywall (option moneyBack).
// Off by default. When it is on, the 402 answer says so (extensions
// "kaptra-money-back"), so the buyer knows before paying, and:
//
//   - an empty answer, or one of another type than promised, is not charged,
//     like an error;
//   - an answer that was paid for but lost on the way can be fetched again for
//     some hours, by sending the same request with the same Kaptra-Retry-Key;
//   - with settle: "before", a purchase the service did not complete is paid
//     back by itself (refund.ts).
//
// What it does not cover: an answer the buyer got and did not like.
import { createHash, randomBytes, timingSafeEqual } from "node:crypto";
import { promises as fs } from "node:fs";
import type { ServerResponse } from "node:http";
import { join } from "node:path";
import type { RefundWallet } from "./refund.js";
import type { PaymentRequired, PaymentRequirements } from "./x402.js";

export const MONEY_BACK = "kaptra-money-back";
/** A secret only the buyer knows. The payment itself is public on chain, so it can't prove who bought the answer. */
export const HEADER_RETRY_KEY = "Kaptra-Retry-Key";

export interface MoneyBackOptions {
  /**
   * Folder for paid answers and refunds that are still owed. It must survive a
   * restart, and each running process needs its own.
   */
  dir: string;
  /** How long a paid answer can be fetched again. Default 24 hours. */
  hours?: number;
  /** The seller's own check of a good answer: return what is wrong with it and it is not charged. Not used with settle: "before". */
  check?: (answer: Answer) => string | undefined | void | Promise<string | undefined | void>;
  /** The wallet that pays refunds. Needed with settle: "before", not used otherwise. */
  refund?: RefundWallet | {
    /** words of a separate wallet with a small balance; not the wallet that collects the money */
    mnemonic: string;
    rpc: string;
  };
  /** With settle: "before": seconds in which the answer must begin, else it is refunded. Default 120. */
  answerWithin?: number;
}

export interface Answer { status: number; headers: Record<string, string | number | readonly string[]>; body: Buffer }

export interface MoneyBackTerms {
  v: 1;
  /** what is never charged, or is paid back when the payment comes first */
  covers: ("error" | "no-answer" | "empty" | "wrong-type")[];
  /** the money is taken after the answer, or before it and paid back */
  how: "charged-after" | "refund";
  /** charged-after: hours in which a paid answer can be fetched again */
  retryHours?: number;
  /** refund: seconds in which the answer must begin */
  answerWithin?: number;
}

/** The seller's money-back terms in a 402 answer, or undefined if there are none. */
export function moneyBackTerms(pr: PaymentRequired | undefined): MoneyBackTerms | undefined {
  const t = (pr?.extensions?.[MONEY_BACK] as { info?: MoneyBackTerms } | undefined)?.info;
  return t && t.v === 1 && Array.isArray(t.covers) && (t.how === "charged-after" || t.how === "refund") ? t : undefined;
}

export const newRetryKey = () => randomBytes(32).toString("base64url");
export const validRetryKey = (k: unknown): k is string => typeof k === "string" && /^[\w-]{22,128}$/.test(k);

const essence = (t: unknown) => String(Array.isArray(t) ? t[0] : t ?? "").split(";")[0].trim().toLowerCase();

/** Why an answer with a good status does not count as one. */
export function problemOf(size: number, contentType: unknown, mimeType?: string): string | undefined {
  if (size === 0) return "the answer is empty";
  const want = essence(mimeType);
  if (!want || want === "*/*") return undefined;
  const got = essence(contentType);
  if (got === want || (want.endsWith("/*") && got.startsWith(want.slice(0, -1)))) return undefined;
  return `the answer is ${got || "of no declared type"}, not ${want}`;
}

/** Writes a file so that after a crash it is either the old one or the new one. */
export async function writeDurably(path: string, data: string): Promise<void> {
  const tmp = `${path}.${randomBytes(6).toString("hex")}.tmp`;
  const fh = await fs.open(tmp, "wx", 0o600);
  try { await fh.writeFile(data); await fh.sync(); } finally { await fh.close(); }
  await fs.rename(tmp, path);
}

export interface StoredAnswer {
  /** SHA-256 of the buyer's retry key */
  keyHash: string;
  /** what was to be settled, with its settlement id: asking again gets the same outcome */
  requirements: PaymentRequirements;
  /** the sale is known to be settled and was reported to the seller */
  sold: boolean;
  expires: number;
  status: number;
  headers: Answer["headers"];
  /** base64 */
  body: string;
}

const hashOf = (s: string) => createHash("sha256").update(s).digest("hex");

/** Answers kept so that a buyer who lost one can fetch it again. Saved before the money is taken. */
export class AnswerStore {
  private ready: Promise<unknown>;
  private swept = 0;
  constructor(readonly dir: string, readonly hours: number) { this.ready = fs.mkdir(dir, { recursive: true, mode: 0o700 }); this.ready.catch(() => {}); }
  private path(payment: string) { return join(this.dir, `${hashOf(payment)}.json`); }

  async put(payment: string, retryKey: string, requirements: PaymentRequirements, a: Answer): Promise<StoredAnswer> {
    await this.ready;
    void this.sweep();
    const rec: StoredAnswer = { keyHash: hashOf(retryKey), requirements, sold: false, expires: Date.now() + this.hours * 3_600_000, status: a.status, headers: a.headers, body: a.body.toString("base64") };
    await writeDurably(this.path(payment), JSON.stringify(rec));
    return rec;
  }

  /** The stored answer, only for the one who knows the key. */
  async get(payment: string, retryKey: string): Promise<StoredAnswer | undefined> {
    await this.ready;
    let rec: StoredAnswer;
    try { rec = JSON.parse(await fs.readFile(this.path(payment), "utf8")); } catch (e: any) { if (e?.code === "ENOENT") return undefined; throw e; }
    if (rec.expires < Date.now()) return undefined;
    return timingSafeEqual(Buffer.from(rec.keyHash, "hex"), Buffer.from(hashOf(retryKey), "hex")) ? rec : undefined;
  }

  async sold(payment: string, rec: StoredAnswer): Promise<void> { await writeDurably(this.path(payment), JSON.stringify({ ...rec, sold: true })); }

  async drop(payment: string): Promise<void> { await fs.rm(this.path(payment), { force: true }); }

  /** Deletes what has expired, at most every ten minutes. */
  private async sweep() {
    if (Date.now() - this.swept < 600_000) return;
    this.swept = Date.now();
    const oldest = Date.now() - this.hours * 3_600_000;
    for (const f of await fs.readdir(this.dir).catch(() => [] as string[])) {
      const p = join(this.dir, f);
      const st = await fs.stat(p).catch(() => undefined);
      if (st && st.mtimeMs < oldest) await fs.rm(p, { force: true }).catch(() => {});
    }
  }
}

/**
 * Watches an answer that goes out as it is written (the payment came first).
 * Resolves with undefined when the service has completed it, else with what
 * went wrong. It looks at what the service does, not at the connection: a buyer
 * who hangs up half way through a stream has no claim.
 */
export function watchAnswer(res: ServerResponse, o: { answerWithin: number; mimeType?: string; isHead?: boolean }): { outcome: Promise<string | undefined>; failed(why: string): void } {
  const r = res as any;
  const { write, end, destroy } = r;
  let size = 0, cut = false, hungUp = false, done!: (why: string | undefined) => void;
  const outcome = new Promise<string | undefined>((ok) => (done = ok));
  const count = (chunk: any, enc: any) => {
    if (chunk === undefined || chunk === null || typeof chunk === "function") return;
    size += typeof chunk === "string" ? Buffer.byteLength(chunk, typeof enc === "string" ? (enc as BufferEncoding) : "utf8") : chunk.length;
    if (size) clearTimeout(timer);
  };
  const timer = setTimeout(() => {
    done(`no answer within ${o.answerWithin} seconds`);
    if (res.headersSent) { cut = true; destroy.call(res); return; }
    res.statusCode = 504;
    res.setHeader("content-type", "application/json");
    end.call(res, JSON.stringify({ error: "the service did not answer in time; your payment is being returned" }));
    cut = true; // the late answer goes nowhere
  }, o.answerWithin * 1000);
  outcome.then(() => clearTimeout(timer));
  r.write = function (chunk: any, enc?: any, cb?: any) {
    if (cut) return false;
    count(chunk, enc);
    return write.call(this, chunk, enc, cb);
  };
  r.end = function (chunk?: any, enc?: any, cb?: any) {
    if (cut) return res;
    count(chunk, enc);
    const status = res.statusCode, type = res.getHeader("content-type");
    const out = end.call(this, chunk, enc, cb);
    done(status >= 400 ? `the service answered ${status}` : o.isHead ? undefined : problemOf(size, type, o.mimeType));
    return out;
  };
  r.destroy = function (...a: any[]) {
    if (!hungUp && !cut) done("the service broke off its answer");
    return destroy.apply(this, a);
  };
  res.once("close", () => {
    hungUp = true;
    if (size) done(undefined); // the buyer left a running answer; one that has not begun is still due
  });
  return { outcome, failed: (why) => done(why) };
}
