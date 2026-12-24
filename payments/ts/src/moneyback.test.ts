// Money back: what is not charged, what can be fetched again, what is paid back.
import assert from "node:assert/strict";
import { mkdtempSync, readdirSync } from "node:fs";
import { createServer, request } from "node:http";
import type { IncomingMessage, ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { PaymentRefused, X402Payer, wrapFetch } from "./client.js";
import { HEADER_RETRY_KEY, MoneyBackOptions, moneyBackTerms, newRetryKey, problemOf } from "./moneyback.js";
import { RefundWallet, Refunds, grossOf, refundId } from "./refund.js";
import { PaidRequest, PaywallOptions, kaptraPaywall } from "./server.js";
import { Facilitator, HEADER_RESPONSE, HEADER_SIGNATURE, PaymentRequired, PaymentRequirements, SettleResponse, decodeHeader, encodeHeader } from "./x402.js";

const NET = "cosmos:test-1", SHOP = "kptr1shop", BUYER = "kptr1buyer", TILL = "kptr1till";

/** The chain and its facilitator: an invoice is paid once, a settlement id gets one outcome. */
class Chain implements Facilitator {
  paid = new Map<string, { payer: string; amount: string; sid: string }>();
  answers: (SettleResponse | Error)[] = [];
  /** the money moves, but the answer of settle is lost this many times */
  lose = 0;
  /** only for payments to this one */
  loseTo = "";
  key = (payee: string, id: string) => `${payee} ${id}`;
  async supported() { return { kinds: [{ x402Version: 2, scheme: "exact", network: NET, extra: { feeGranter: "kptr1sponsor" } }], extensions: [], signers: {} } as any; }
  async verify(_p: unknown, r: PaymentRequirements) {
    return this.paid.has(this.key(r.payTo, String((r.extra as any).invoiceId))) ? { isValid: false, invalidReason: "already_paid" } : { isValid: true, payer: BUYER };
  }
  async settle(p: any, r: PaymentRequirements): Promise<SettleResponse> {
    const a = this.answers.shift();
    if (a instanceof Error) throw a;
    if (a) return a;
    const e = r.extra as any, k = this.key(r.payTo, e.invoiceId), was = this.paid.get(k), payer = p.payload.from ?? BUYER;
    if (was && was.sid !== e.settlementId) return { success: false, errorReason: "claimed", transaction: "", network: NET };
    this.paid.set(k, { payer, amount: r.amount, sid: e.settlementId });
    if (this.lose > 0 && (!this.loseTo || this.loseTo === r.payTo)) { this.lose--; throw new Error("socket hang up"); }
    return { success: true, payer, transaction: "ABC", network: NET };
  }
}
class Till implements RefundWallet {
  address = TILL; network = NET; signed: PaymentRequirements[] = [];
  constructor(private c: Chain, public funds = 10_000_000n) {}
  async balance() { return this.funds; }
  async feeBps() { return 100; }
  async receipt(payee: string, id: string) { return this.c.paid.get(this.c.key(payee, id)) ?? null; }
  async sign(r: PaymentRequirements) { this.signed.push(r); return { x402Version: 2, accepted: r, payload: { from: TILL } } as any; }
}
const tmp = () => mkdtempSync(join(tmpdir(), "moneyback-"));
const until = async (f: () => boolean) => { for (let i = 0; i < 200 && !f(); i++) await new Promise((ok) => setTimeout(ok, 10)); assert.ok(f(), "timed out"); };
const quiet = async <T>(f: () => Promise<T>): Promise<T> => { const { error, log } = console; console.error = console.log = () => {}; try { return await f(); } finally { console.error = error; console.log = log; } };

type Handler = (req: IncomingMessage & { kaptraPayment?: PaidRequest }, res: ServerResponse) => unknown;
async function shop(handler: Handler, mb: Partial<MoneyBackOptions> | undefined = {}, o: Partial<PaywallOptions> = {}) {
  const chain = new Chain(), till = new Till(chain), dir = tmp(), sold: PaidRequest[] = [];
  const pw = kaptraPaywall({
    payTo: SHOP, price: { kptr: "0.5" }, facilitator: chain, onPaid: (p) => { sold.push({ ...p }); },
    ...(mb ? { moneyBack: { dir, ...(o.settle === "before" ? { refund: till } : {}), ...mb } } : {}), ...o,
  });
  const srv = createServer((q, s) => void pw(q, s, (e) => { if (e) { if (!s.headersSent) s.statusCode = 500; s.end("failed"); return; } return handler(q, s) as any; }));
  await new Promise<void>((ok) => srv.listen(0, "127.0.0.1", ok));
  const url = `http://127.0.0.1:${(srv.address() as AddressInfo).port}/`;
  const offer = async () => (await (await fetch(url)).json()) as PaymentRequired;
  const header = async () => encodeHeader({ x402Version: 2, accepted: (await offer()).accepts[0], payload: { transaction: "dHg=" } });
  const pay = async (h?: string, retryKey?: string) => {
    const r = await fetch(url, { headers: { [HEADER_SIGNATURE]: h ?? (await header()), ...(retryKey ? { [HEADER_RETRY_KEY]: retryKey } : {}) } });
    return { status: r.status, text: await r.text(), headers: r.headers, receipt: decodeHeader<SettleResponse>(r.headers.get(HEADER_RESPONSE)) };
  };
  const refunded = () => [...chain.paid].filter(([k]) => k.startsWith(`${BUYER} refund_`)).map(([, v]) => v);
  return { chain, till, dir, sold, url, offer, header, pay, refunded, close: () => { srv.closeAllConnections(); srv.close(); } };
}

test("money back: off unless the seller sets it, and then an empty answer is charged as before", async () => {
  const s = await shop((_q, r) => { r.end(); }, null as any);
  assert.equal(moneyBackTerms(await s.offer()), undefined);
  assert.deepEqual([(await s.pay()).status, s.chain.paid.size], [200, 1]);
  s.close();
});

test("money back: the 402 answer shows the terms", async () => {
  const a = await shop((_q, r) => { r.end("x"); }, {}, { mimeType: "application/json" });
  assert.deepEqual(moneyBackTerms(await a.offer()), { v: 1, covers: ["error", "no-answer", "empty", "wrong-type"], how: "charged-after", retryHours: 24 });
  a.close();
  const b = await shop((_q, r) => { r.end("x"); }, { answerWithin: 9 }, { settle: "before" });
  assert.deepEqual(moneyBackTerms(await b.offer()), { v: 1, covers: ["error", "no-answer", "empty"], how: "refund", answerWithin: 9 });
  b.close();
});

test("money back: an empty answer, a wrong type and a failed check are not charged", async () => {
  const cases: [Handler, Partial<MoneyBackOptions>, RegExp][] = [
    [(_q, r) => { r.setHeader("content-type", "image/png"); r.end(); }, {}, /empty/],
    [(_q, r) => { r.setHeader("content-type", "text/plain"); r.end("sorry"); }, {}, /text\/plain, not image/],
    [(_q, r) => { r.end("sorry"); }, {}, /no declared type/],
    [(_q, r) => { r.setHeader("content-type", "image/png"); r.end("tiny"); }, { check: (a) => (a.body.length < 100 ? "the picture is too small" : undefined) }, /too small/],
    [(_q, r) => { r.setHeader("content-type", "image/png"); r.end("tiny"); }, { check: () => { throw new Error("bug"); } }, /could not be checked/],
  ];
  for (const [h, mb, why] of cases) {
    const s = await shop(h, mb, { mimeType: "image/*" });
    const a = await quiet(() => s.pay());
    assert.deepEqual([a.status, a.receipt?.errorReason, s.chain.paid.size], [502, "not_charged", 0]);
    assert.match(a.text, why); assert.doesNotMatch(a.text, /sorry|tiny/);
    s.close();
  }
  assert.equal(problemOf(3, "application/json; charset=utf-8", "application/json"), undefined);
});

test("money back: a paid answer can be fetched again with the buyer's key, even after a price change, and only with it", async () => {
  let runs = 0, price = "0.5";
  const s = await shop((_q, r) => { runs++; r.setHeader("x-mine", "1"); r.end(`answer ${runs}`); }, {}, { price: () => ({ kptr: price }) });
  const h = await s.header(), k = newRetryKey();
  assert.equal((await s.pay(h, k)).text, "answer 1");
  await until(() => s.sold.length === 1);
  price = "0.7";
  const again = await s.pay(h, k);
  assert.deepEqual([again.status, again.text, again.headers.get("x-mine"), again.receipt?.success], [200, "answer 1", "1", true]);
  assert.deepEqual([(await s.pay(h, newRetryKey())).status, (await s.pay(h)).status, (await s.pay(h, "short")).status], [402, 402, 402]);
  assert.deepEqual([runs, s.chain.paid.size, s.sold.length], [1, 1, 1]);
  s.close();
});

test("money back: an answer whose payment had an unknown outcome is given on the next try, and reported once", async () => {
  const s = await shop((_q, r) => { r.end("answer"); }, {}, { maxTimeoutSeconds: -14 });
  const h = await s.header(), k = newRetryKey();
  s.chain.lose = 3;
  assert.equal((await quiet(() => s.pay(h, k))).receipt?.errorReason, "settlement_unknown");
  assert.equal(s.sold.length, 0);
  s.chain.lose = 0;
  assert.equal((await s.pay(h, k)).text, "answer"); assert.equal((await s.pay(h, k)).text, "answer");
  await until(() => s.sold.length > 0); assert.equal(s.sold.length, 1); assert.equal(s.chain.paid.size, 1);
  s.close();
});

test("money back: when the payment fails, the kept answer is thrown away", async () => {
  const s = await shop((_q, r) => { r.end("secret"); });
  const h = await s.header(), k = newRetryKey();
  s.chain.answers = [{ success: false, errorReason: "insufficient_funds", transaction: "", network: NET }];
  assert.equal((await s.pay(h, k)).status, 402);
  await until(() => readdirSync(join(s.dir, "answers")).length === 0);
  s.close();
});

test("wrapFetch: a lost answer is asked for again without paying again; requireMoneyBack refuses other sellers", async () => {
  let made = 0;
  const payer: X402Payer = { network: NET, choose: (pr) => pr.accepts[0], createPayment: async (r) => { made++; return { x402Version: 2, accepted: r, payload: { transaction: "dHg=" } } as any; } };
  const s = await shop((_q, r) => { r.end("answer"); });
  let drop = 1, retry: (() => Promise<Response>) | undefined;
  const flaky = (async (i: any, n: any) => { const r = await fetch(i, n); if (new Headers(n?.headers).has(HEADER_SIGNATURE) && drop-- > 0) { await r.text(); throw new TypeError("connection lost"); } return r; }) as typeof fetch;
  const o = { maxAmount: { ukptr: "500000" }, requireMoneyBack: true, onPayment: (i: any) => { retry = i.retry; assert.equal(i.moneyBack.how, "charged-after"); } };
  assert.equal(await (await wrapFetch(flaky, payer, o)(s.url)).text(), "answer");
  assert.equal(await (await retry!()).text(), "answer");
  assert.deepEqual([made, s.chain.paid.size], [1, 1]);
  s.close();
  const plain = await shop((_q, r) => { r.end("x"); }, null as any);
  await assert.rejects(wrapFetch(fetch, payer, o)(plain.url), PaymentRefused);
  plain.close();
});

test("paid first: every way to fail is paid back in full, once", async () => {
  const ways: [string, Handler, number][] = [
    ["error status", (_q, r) => { r.statusCode = 500; r.end("no"); }, 500],
    ["throws", () => { throw new Error("boom"); }, 500],
    ["rejects", async () => { throw new Error("boom"); }, 500],
    ["rejects half way", async (_q, r) => { r.write("half"); throw new Error("boom"); }, 200],
    ["empty", (_q, r) => { r.end(); }, 200],
    ["silent", () => {}, 504],
  ];
  for (const [name, h, status] of ways) await quiet(async () => {
    const s = await shop(h, { answerWithin: 0.1 }, { settle: "before" });
    const a = await s.pay();
    assert.equal(a.status, status, name);
    await until(() => s.refunded().length === 1);
    assert.deepEqual(s.refunded().map((r) => [r.payer, r.amount]), [[TILL, "505050"]], name); // less 1% (5050) that is the full price
    await until(() => readdirSync(join(s.dir, "refunds")).length === 0);
    assert.equal((s.till.signed[0].extra as any).feeGranter, "kptr1sponsor");
    s.close();
  });
});

test("paid first: a whole answer is not paid back, nor a stream the buyer left", async () => {
  const s = await shop((_q, r) => { r.write("one"); setTimeout(() => r.end("two"), 150); }, { answerWithin: 0.1 }, { settle: "before" });
  assert.equal((await s.pay()).text, "onetwo");
  await until(() => readdirSync(join(s.dir, "refunds")).length === 0);
  const q = request(s.url, { headers: { [HEADER_SIGNATURE]: await s.header() } }, (r) => { r.once("data", () => q.destroy()); });
  q.on("error", () => {}); q.end();
  await until(() => s.chain.paid.size === 2);
  await new Promise((ok) => setTimeout(ok, 300));
  assert.deepEqual([s.refunded().length, readdirSync(join(s.dir, "refunds")).length], [0, 0]);
  s.close();
});

test("paid first: nothing is sold that the refund wallet can't pay back, also to two buyers at once", async () => {
  const s = await shop(async (_q, r) => { await new Promise((ok) => setTimeout(ok, 50)); r.end("ok"); }, {}, { settle: "before" });
  s.till.funds = 600_000n; // one refund, not two
  const hs = [await s.header(), await s.header()];
  const got = await quiet(() => Promise.all(hs.map((h) => s.pay(h))));
  assert.deepEqual(got.map((a) => a.status).sort(), [200, 503]);
  assert.equal(got.find((a) => a.status === 503)!.receipt?.errorReason, "not_charged");
  assert.equal(s.chain.paid.size, 1);
  s.close();
});

test("paid first: a payment that fails is not paid back; one with an unknown outcome is, if the money moved", async () => {
  const s = await shop((_q, r) => { r.end("ok"); }, {}, { settle: "before", maxTimeoutSeconds: -14 });
  s.chain.answers = [{ success: false, errorReason: "insufficient_funds", transaction: "", network: NET }];
  assert.equal((await s.pay()).status, 402);
  await until(() => readdirSync(join(s.dir, "refunds")).length === 0);
  assert.equal(s.refunded().length, 0);
  s.chain.lose = 9; s.chain.loseTo = SHOP;
  await quiet(async () => {
    assert.equal((await s.pay()).status, 503);
    await until(() => s.refunded().length === 1);
  });
  s.close();
});

test("refunds: a crash in the middle is paid back after the restart, once, whoever paid the refund's id before", async () => {
  const chain = new Chain(), till = new Till(chain), dir = join(tmp(), "refunds");
  const buy = (n: number, paid = true) => {
    const p = { network: NET, payTo: SHOP, invoiceId: `inv_${n}`, validUntil: Math.floor(Date.now() / 1000) + (paid ? 100 : -100), amount: "500000", asset: "ukptr" };
    if (paid) chain.paid.set(chain.key(SHOP, p.invoiceId), { payer: BUYER, amount: p.amount, sid: "s" });
    return p;
  };
  const open = () => new Refunds(dir, async () => till, chain, async () => undefined, 20);
  const before = open(), [a, b, c] = [buy(1), buy(2), buy(3, false)];
  for (const p of [a, b, c]) assert.equal(await before.start(p), true);
  // someone else has paid the id of the first refund
  chain.paid.set(chain.key(BUYER, refundId(a)), { payer: "kptr1stranger", amount: "1", sid: "x" });
  // the first try of the second refund goes through, but its answer is lost
  await quiet(async () => {
    chain.lose = 1;
    const after = open();
    await after.ready;
    await until(() => after.owed === 0);
  });
  assert.deepEqual(readdirSync(dir), []);
  const ours = [...chain.paid].filter(([, v]) => v.payer === TILL).map(([k]) => k).sort();
  assert.deepEqual(ours, [chain.key(BUYER, refundId(a, 1)), chain.key(BUYER, refundId(b))].sort());
});

test("refunds: the fee on top never leaves the buyer short", () => {
  for (const bps of [0, 1, 100, 999]) for (const n of [1n, 99n, 100n, 1000n, 10_000n, 500_000n, 123_456_789n]) {
    const g = grossOf(n, bps), net = g - (g * BigInt(bps)) / 10_000n;
    assert.ok(net >= n && net <= n + 1n, `${n} at ${bps}`);
  }
});

test("money back: a pay-first paywall needs a refund wallet, and Kaptra", () => {
  const base = { payTo: SHOP, price: { kptr: "1" }, facilitator: new Chain(), settle: "before" as const };
  assert.throws(() => kaptraPaywall({ ...base, moneyBack: { dir: tmp() } }), /refund/);
  assert.throws(() => kaptraPaywall({ ...base, evm: [{ payTo: "0x1", usdc: "1" }], moneyBack: { dir: tmp(), refund: new Till(new Chain()) } }), /Kaptra only/);
});
