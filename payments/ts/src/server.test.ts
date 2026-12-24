// The paywall with a fake facilitator: who gets charged, and who gets an answer.
import assert from "node:assert/strict";
import { IncomingMessage, ServerResponse, createServer, request } from "node:http";
import type { AddressInfo } from "node:net";
import { Readable } from "node:stream";
import { test } from "node:test";
import { PaidRequest, PaywallOptions, kaptraPaywall } from "./server.js";
import { Facilitator, HEADER_RESPONSE, HEADER_SIGNATURE, PaymentRequired, PaymentRequirements, SettleResponse, decodeHeader, encodeHeader } from "./x402.js";

const NET = "cosmos:test-1";

class Fake implements Facilitator {
  settled = new Set<string>();
  asked: string[] = [];
  answers: (SettleResponse | Error)[] = [];
  down = false;
  id = (r: PaymentRequirements) => String((r.extra as any).invoiceId);
  async supported() { return { kinds: [{ x402Version: 2, scheme: "exact", network: NET }], extensions: [], signers: {} } as any; }
  async verify(_p: unknown, r: PaymentRequirements) {
    if (this.down) throw new Error("down");
    return this.settled.has(this.id(r)) ? { isValid: false, invalidReason: "already_paid" } : { isValid: true, payer: "kptr1payer" };
  }
  async settle(_p: unknown, r: PaymentRequirements): Promise<SettleResponse> {
    this.asked.push(String((r.extra as any).settlementId));
    const a = this.answers.shift();
    if (a instanceof Error) throw a;
    if (a) return a;
    this.settled.add(this.id(r));
    return { success: true, payer: "kptr1payer", transaction: "ABC", network: NET };
  }
}

type Handler = (req: IncomingMessage & { kaptraPayment?: PaidRequest }, res: ServerResponse) => unknown;

async function shop(handler: Handler, o: Partial<PaywallOptions> = {}) {
  const fac = new Fake();
  const pw = kaptraPaywall({ payTo: "kptr1shop", price: { kptr: "0.5" }, facilitator: fac, ...o });
  const srv = createServer((q, s) => { s.setHeader("x-app", "1"); void pw(q, s, (e) => { if (e) { s.statusCode = 500; s.end("next(err)"); return; } return handler(q, s) as any; }); });
  await new Promise<void>((ok) => srv.listen(0, "127.0.0.1", ok));
  const url = `http://127.0.0.1:${(srv.address() as AddressInfo).port}/`;
  const header = async () => {
    const pr = (await (await fetch(url)).json()) as PaymentRequired;
    return encodeHeader({ x402Version: 2, accepted: pr.accepts[0], payload: { transaction: "dHg=" } });
  };
  const pay = async (h?: string) => {
    const r = await fetch(url, { headers: { [HEADER_SIGNATURE]: h ?? (await header()) } });
    return { status: r.status, text: await r.text(), headers: r.headers, receipt: decodeHeader<SettleResponse>(r.headers.get(HEADER_RESPONSE)) };
  };
  return { fac, url, header, pay, close: () => { srv.closeAllConnections(); srv.close(); } };
}

const quiet = async <T>(f: () => Promise<T>): Promise<T> => { const e = console.error; console.error = () => {}; try { return await f(); } finally { console.error = e; } };

test("paywall: an error answer goes out uncharged", async () => {
  for (const status of [400, 404, 422, 500, 503]) {
    const s = await shop((_q, r) => { r.writeHead(status, { "x-mine": "1" }); r.end("no"); });
    const a = await s.pay();
    assert.deepEqual([a.status, a.text, a.headers.get("x-mine"), a.receipt?.success, a.receipt?.errorReason], [status, "no", "1", false, "not_charged"]);
    assert.equal(s.fac.asked.length, 0);
    s.close();
  }
});

test("paywall: a handler that throws, at once or later or half way, is not paid", async () => {
  const boom: Handler[] = [
    () => { throw new Error("boom"); },
    async () => { await new Promise((ok) => setTimeout(ok, 5)); throw new Error("boom"); },
    async (_q, r) => { r.setHeader("x-mine", "1"); r.write("half"); throw new Error("boom"); },
  ];
  for (const h of boom) {
    const s = await shop(h);
    const a = await quiet(() => s.pay());
    assert.deepEqual([a.status, a.receipt?.errorReason, a.headers.get("x-mine"), a.headers.get("x-app")], [500, "not_charged", null, "1"]);
    assert.doesNotMatch(a.text, /half|boom/);
    assert.equal(s.fac.asked.length, 0);
    s.close();
  }
});

test("paywall: a good answer is charged first and arrives whole", async () => {
  const seen: PaidRequest[] = [];
  const ways: Handler[] = [
    (_q, r) => { r.setHeader("access-control-expose-headers", "x-mine"); r.setHeader("content-length", "6"); r.end("answer"); },
    (_q, r) => { r.writeHead(200, "Fine", ["x-mine", "1"]); r.write("ans"); r.write(Buffer.from("wer")); assert.ok(r.headersSent); r.end(() => {}); },
    (_q, r) => { Readable.from(["an", "sw", "er"]).pipe(r); },
    (_q, r) => { r.write("616e73", "hex"); r.end("wer", "utf8"); r.end("twice"); },
  ];
  for (const h of ways) {
    const s = await shop(h, { onPaid: (p) => { seen.push(p); throw new Error("the seller's own bug"); } });
    const a = await quiet(() => s.pay());
    assert.deepEqual([a.status, a.text, a.receipt?.success, a.receipt?.transaction], [200, "answer", true, "ABC"]);
    assert.match(a.headers.get("access-control-expose-headers")!, /PAYMENT-RESPONSE/);
    assert.equal(s.fac.settled.size, 1);
    s.close();
  }
  assert.equal(seen.length, ways.length);
  assert.deepEqual([seen[0].payer, seen[0].transaction], ["kptr1payer", "ABC"]);
});

test("paywall: hooks put on the response before and after the paywall still run", async () => {
  const s = await shop((_q, r) => {
    const w = r.writeHead; // as the on-headers package does
    (r as any).writeHead = function (...a: any[]) { r.setHeader("x-late", "1"); return (w as any).apply(this, a); };
    r.write("o");
    (r as any)._implicitHeader(); // as express-session does in its own end()
    r.end("k");
  });
  const a = await s.pay();
  assert.deepEqual([a.text, a.headers.get("x-late")], ["ok", "1"]);
  s.close();
});

test("paywall: when the payment fails, the answer is not given", async () => {
  const s = await shop((_q, r) => { r.setHeader("x-mine", "secret"); r.end("secret"); });
  s.fac.answers = [{ success: false, errorReason: "insufficient_funds", transaction: "", network: NET }];
  const a = await s.pay();
  assert.equal(a.status, 402);
  assert.equal(a.headers.get("x-mine"), null);
  assert.doesNotMatch(a.text, /secret/);
  assert.match(a.text, /insufficient_funds/);
  s.close();
});

test("paywall: an unknown outcome is asked again with the same settlement id", async () => {
  const s = await shop((_q, r) => { r.end("ok"); });
  s.fac.answers = [new Error("socket hang up"), { success: false, errorReason: "invalid_transaction_state", errorMessage: "not included yet; retry with the same settlementId", transaction: "", network: NET }];
  const a = await quiet(() => s.pay());
  assert.equal(a.status, 200);
  assert.deepEqual([s.fac.asked.length, new Set(s.fac.asked).size], [3, 1]);
  s.close();
});

test("paywall: an outcome that stays unknown gives 503, never the answer and never a new price", async () => {
  const s = await shop((_q, r) => { r.end("secret"); }, { maxTimeoutSeconds: -14 }); // gives up after 1 s
  s.fac.answers = Array.from({ length: 9 }, () => new Error("down"));
  const a = await quiet(() => s.pay());
  assert.deepEqual([a.status, a.receipt?.errorReason, a.receipt?.transaction.length], [503, "settlement_unknown", 64]);
  assert.doesNotMatch(a.text, /secret/);
  s.close();
});

test("paywall: one payment sent many times runs the handler once", async () => {
  let runs = 0;
  const s = await shop(async (_q, r) => { runs++; await new Promise((ok) => setTimeout(ok, 50)); r.end("ok"); });
  const h = await s.header();
  const all = await Promise.all([1, 2, 3].map(() => s.pay(h)));
  assert.deepEqual(all.map((a) => a.status).sort(), [200, 402, 402]);
  assert.equal((await s.pay(h)).status, 402);
  assert.equal(runs, 1);
  s.close();
});

test("paywall: a payment not used because of an error can be sent again", async () => {
  let n = 0;
  const s = await shop((_q, r) => { r.statusCode = n++ ? 200 : 503; r.end("x"); });
  const h = await s.header();
  assert.equal((await s.pay(h)).status, 503);
  assert.equal((await s.pay(h)).status, 200);
  assert.equal(s.fac.settled.size, 1);
  s.close();
});

test("paywall: a client that left is not charged", async () => {
  let finished!: () => void;
  const answered = new Promise<void>((ok) => (finished = ok));
  const s = await shop(async (_q, r) => { await new Promise((ok) => r.once("close", ok)); r.end("late"); finished(); });
  const q = request(s.url, { headers: { [HEADER_SIGNATURE]: await s.header() } });
  q.on("error", () => {}); q.end();
  setTimeout(() => q.destroy(), 50);
  await answered;
  await new Promise((ok) => setTimeout(ok, 20));
  assert.equal(s.fac.asked.length, 0);
  s.close();
});

test("paywall: settle before the handler, for streams; validate refuses without charging", async () => {
  let bad = true;
  const s = await shop((_q, r) => { r.write("data: 1\n\n"); r.statusCode = 200; r.end(); }, { settle: "before", validate: () => (bad ? "q is missing" : undefined) });
  const a = await s.pay();
  assert.deepEqual([a.status, JSON.parse(a.text).error, a.receipt?.errorReason, s.fac.asked.length], [400, "q is missing", "not_charged", 0]);
  bad = false;
  const b = await s.pay();
  assert.deepEqual([b.status, b.text, b.receipt?.success], [200, "data: 1\n\n", true]);
  s.close();
});

test("paywall: a stored settlement id still resumes a request paid before a restart", async () => {
  const s = await shop((_q, r) => { r.end("ok"); }, { settlementId: () => "stored" });
  const h = await s.header();
  assert.equal((await s.pay(h)).status, 200);
  assert.equal((await s.pay(h)).status, 200);
  assert.deepEqual(s.fac.asked, ["stored", "stored"]);
  s.close();
});

test("paywall: with the facilitator down nobody is served or charged", async () => {
  const s = await shop((_q, r) => { r.end("secret"); });
  s.fac.down = true;
  const a = await quiet(() => s.pay());
  assert.equal(a.status, 503);
  assert.doesNotMatch(a.text, /secret/);
  s.close();
});
