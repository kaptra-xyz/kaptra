import { test } from "node:test";
import assert from "node:assert/strict";
import { MsgAgentPayInvoiceCodec, MsgPayInvoiceCodec } from "./proto.js";
import { priceToAmount, signWebhook, verifyWebhook } from "./server.js";
import { decodeHeader, encodeHeader, newInvoiceId, validInvoiceId } from "./x402.js";

test("pay messages round-trip", () => {
  const m = { payer: "kptr1a", merchant: "kptr1b", invoiceId: "inv_1", amount: [{ denom: "ukptr", amount: "5" }], validUntil: 1700000000n };
  assert.deepEqual(MsgPayInvoiceCodec.decode(MsgPayInvoiceCodec.encode(m).finish()), m);
  const a = { agent: "kptr1c", owner: "kptr1a", merchant: "kptr1b", invoiceId: "x", amount: [{ denom: "ibc/USDC", amount: "10" }], validUntil: 9n };
  assert.deepEqual(MsgAgentPayInvoiceCodec.decode(MsgAgentPayInvoiceCodec.encode(a).finish()), a);
});

test("prices", () => {
  assert.deepEqual(priceToAmount({ kptr: "0.05" }), { amount: "50000", asset: "ukptr" });
  assert.deepEqual(priceToAmount({ kptr: "2" }), { amount: "2000000", asset: "ukptr" });
  assert.throws(() => priceToAmount({ kptr: "0.0000001" }));
  assert.deepEqual(priceToAmount({ amount: "10", asset: "ibc/X" }), { amount: "10", asset: "ibc/X" });
});

test("webhook signatures", () => {
  const body = JSON.stringify({ type: "invoice.paid" });
  const h = signWebhook("s3cret", body, 1000);
  assert.ok(verifyWebhook("s3cret", h, body, 300, 1100));
  assert.ok(!verifyWebhook("other", h, body, 300, 1100));
  assert.ok(!verifyWebhook("s3cret", h, body + " ", 300, 1100));
  assert.ok(!verifyWebhook("s3cret", h, body, 300, 2000), "too old");
});

test("headers and invoice ids", () => {
  assert.deepEqual(decodeHeader(encodeHeader({ a: 1 })), { a: 1 });
  assert.equal(decodeHeader("%%%"), undefined);
  const id = newInvoiceId();
  assert.ok(validInvoiceId(id) && id !== newInvoiceId());
  assert.ok(!validInvoiceId("has space") && !validInvoiceId(""));
});
