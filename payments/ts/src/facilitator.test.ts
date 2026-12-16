// Facilitator checks and settlement claims, against a small in-memory chain.
import { test } from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { sha256 } from "@cosmjs/crypto";
import { toBech32 } from "@cosmjs/encoding";
import { DirectSecp256k1HdWallet, decodeTxRaw } from "@cosmjs/proto-signing";
import { SigningStargateClient } from "@cosmjs/stargate";
import { ml_dsa44 } from "@noble/post-quantum/ml-dsa.js";
import { BaseAccount } from "cosmjs-types/cosmos/auth/v1beta1/auth";
import { QueryAccountRequest, QueryAccountResponse } from "cosmjs-types/cosmos/auth/v1beta1/query";
import { PubKey as KeyBytes } from "cosmjs-types/cosmos/crypto/secp256k1/keys";
import { SimulateRequest, SimulateResponse } from "cosmjs-types/cosmos/tx/v1beta1/service";
import { TxRaw } from "cosmjs-types/cosmos/tx/v1beta1/tx";
import { Any } from "cosmjs-types/google/protobuf/any";
import { FileClaimStore, MemoryClaimStore, canonicalJson, claimKey, intentOf, type ClaimStore } from "./claims.js";
import { paymentRegistry } from "./client.js";
import { KaptraFacilitator, PUBKEY_MLDSA44, PUBKEY_SECP256K1, addressOfPubKey, decodePaymentTx, verifySignature } from "./facilitator.js";
import { MsgPayInvoiceCodec } from "./proto.js";
import type { PaymentPayload, PaymentRequirements } from "./x402.js";

const CHAIN = "kaptra-test-1";
const NET = `cosmos:${CHAIN}`;
const now = () => Math.floor(Date.now() / 1000);
const hashOf = (b: Uint8Array) => createHash("sha256").update(b).digest("hex").toUpperCase();

/** Just enough of a chain: accounts, invoices paid at most once, a block clock. */
class FakeChain {
  accounts = new Map<string, { pubKey?: Any; accountNumber: bigint; sequence: bigint }>();
  paid = new Set<string>();
  txs = new Map<string, { code: number; rawLog: string; height: number }>();
  height = 100;
  time = now();
  gasUsed = 80_000n;
  autoInclude = true;
  broadcasts = 0;

  private include(tx: Uint8Array) {
    const h = hashOf(tx);
    if (this.txs.has(h)) return;
    const d = decodePaymentTx(Buffer.from(tx).toString("base64"));
    const k = `${d.merchant}/${d.invoiceId}`;
    this.height++;
    if (this.paid.has(k)) { this.txs.set(h, { code: 5, rawLog: "invoice already paid", height: this.height }); return; }
    this.paid.add(k);
    const signer = decodeTxRaw(tx).authInfo.signerInfos[0];
    const acct = this.accounts.get(d.payer)!;
    acct.sequence = signer.sequence + 1n;
    acct.pubKey ??= signer.publicKey as Any;
    this.txs.set(h, { code: 0, rawLog: "", height: this.height });
  }

  q = {
    queryAbci: async (path: string, data: Uint8Array) => {
      if (path === "/cosmos.auth.v1beta1.Query/Account") {
        const a = this.accounts.get(QueryAccountRequest.decode(data).address);
        if (!a) throw new Error("account not found");
        const base = BaseAccount.fromPartial({ address: "x", pubKey: a.pubKey, accountNumber: a.accountNumber, sequence: a.sequence });
        return { value: QueryAccountResponse.encode({ account: { typeUrl: "/cosmos.auth.v1beta1.BaseAccount", value: BaseAccount.encode(base).finish() } }).finish() };
      }
      if (path === "/cosmos.tx.v1beta1.Service/Simulate") {
        const tx = SimulateRequest.decode(data).txBytes;
        const d = decodePaymentTx(Buffer.from(tx).toString("base64"));
        if (this.paid.has(`${d.merchant}/${d.invoiceId}`)) throw new Error(`invoice already paid: ${d.invoiceId}`);
        return { value: SimulateResponse.encode(SimulateResponse.fromPartial({ gasInfo: { gasUsed: this.gasUsed, gasWanted: 0n } })).finish() };
      }
      if (path === "/kaptra.payments.v1.Query/Payment") throw new Error("invoice not paid");
      throw new Error(`unexpected query ${path}`);
    },
  };
  comet = {
    broadcastTxSync: async ({ tx }: { tx: Uint8Array }) => {
      this.broadcasts++;
      const h = hashOf(tx);
      if (this.txs.has(h)) return { code: 19, log: "tx already in cache", hash: h };
      if (this.autoInclude) this.include(tx);
      return { code: 0, log: "", hash: h };
    },
  };
  stargate = {
    getTx: async (h: string) => { const t = this.txs.get(h); return t ? { hash: h, ...t } : null; },
    getBlock: async () => ({ header: { height: this.height, time: new Date(this.time * 1000).toISOString() } }),
  };
  includeNow(tx: Uint8Array) { this.include(tx); }
  facilitator(claims: ClaimStore = new MemoryClaimStore(), opts: Record<string, unknown> = {}): KaptraFacilitator {
    return new (KaptraFacilitator as any)(CHAIN, this.comet, this.q, this.stargate, { claims, settleTimeoutMs: 300, pollMs: 10, ...opts });
  }
}

const merchantKey = await DirectSecp256k1HdWallet.generate(12, { prefix: "kptr" });
const MERCHANT = (await merchantKey.getAccounts())[0].address;

async function buyer(chain: FakeChain, accountNumber = 7n) {
  const w = await DirectSecp256k1HdWallet.generate(12, { prefix: "kptr" });
  const address = (await w.getAccounts())[0].address;
  chain.accounts.set(address, { accountNumber, sequence: 0n });
  const signer = await SigningStargateClient.offline(w, { registry: paymentRegistry() });
  return {
    address,
    async pay(invoiceId: string, validUntil: number, o: { sequence?: bigint; amount?: string; gas?: string; granter?: string; accountNumber?: bigint } = {}) {
      const msg = { typeUrl: MsgPayInvoiceCodec.typeUrl, value: MsgPayInvoiceCodec.fromPartial({ payer: address, merchant: MERCHANT, invoiceId, amount: [{ denom: "ukptr", amount: o.amount ?? "1000" }], validUntil: BigInt(validUntil) }) };
      const fee = { amount: [{ denom: "ukptr", amount: "500" }], gas: o.gas ?? "200000", ...(o.granter ? { granter: o.granter } : {}) };
      const raw = await signer.sign(address, [msg], fee, "x402", { accountNumber: o.accountNumber ?? accountNumber, sequence: Number(o.sequence ?? chain.accounts.get(address)!.sequence), chainId: CHAIN });
      return TxRaw.encode(raw).finish();
    },
  };
}

function req(invoiceId: string, validUntil: number, settlementId?: string): PaymentRequirements {
  return { scheme: "exact", network: NET, amount: "1000", asset: "ukptr", payTo: MERCHANT, maxTimeoutSeconds: 60, extra: { invoiceId, validUntil, ...(settlementId ? { settlementId } : {}) } };
}
function payload(tx: Uint8Array, r: PaymentRequirements): PaymentPayload {
  const { settlementId, ...extra } = r.extra as any;
  return { x402Version: 2, accepted: { ...r, extra }, payload: { transaction: Buffer.from(tx).toString("base64") } };
}

test("verify: a valid payment passes, and each broken part is named", async () => {
  const chain = new FakeChain(); const f = chain.facilitator(); const b = await buyer(chain);
  const until = now() + 30, r = req("inv_ok", until);
  const tx = await b.pay("inv_ok", until);
  assert.deepEqual(await f.verify(payload(tx, r), r), { isValid: true, payer: b.address });

  const raw = TxRaw.decode(tx); raw.signatures[0][5] = raw.signatures[0][5] ^ 1;
  assert.equal((await f.verify(payload(TxRaw.encode(raw).finish(), r), r)).invalidReason, "invalid_exact_cosmos_payload_signature");
  assert.equal((await f.verify(payload(await b.pay("inv_ok", until, { accountNumber: 8n }), r), r)).invalidReason, "invalid_exact_cosmos_payload_signature", "wrong account number in the sign doc");
  assert.equal((await f.verify(payload(await b.pay("inv_other", until), r), r)).invalidReason, "invalid_exact_cosmos_payload_invoice_mismatch");
  assert.equal((await f.verify(payload(await b.pay("inv_ok", until, { amount: "999" }), r), r)).invalidReason, "invalid_exact_cosmos_payload_amount_mismatch");
  assert.equal((await f.verify(payload(await b.pay("inv_ok", until, { granter: MERCHANT }), r), r)).invalidReason, "invalid_exact_cosmos_payload_fee");
  chain.gasUsed = 300_000n;
  assert.equal((await f.verify(payload(tx, r), r)).invalidReason, "invalid_exact_cosmos_payload_gas");
  chain.gasUsed = 80_000n;
  chain.accounts.get(b.address)!.sequence = 1n;
  assert.equal((await f.verify(payload(tx, r), r)).invalidReason, "invalid_exact_cosmos_payload_sequence");
  chain.accounts.get(b.address)!.sequence = 0n;
  // the account already has a different key on chain: the key in the tx is refused
  const other = await DirectSecp256k1HdWallet.generate(12, { prefix: "kptr" });
  const otherPk = (await other.getAccounts())[0].pubkey;
  chain.accounts.get(b.address)!.pubKey = Any.fromPartial({ typeUrl: PUBKEY_SECP256K1, value: KeyBytes.encode({ key: otherPk }).finish() });
  assert.equal((await f.verify(payload(tx, r), r)).invalidReason, "invalid_exact_cosmos_payload_signer");
  // accepted must match the server's requirements
  const p = payload(tx, r); p.accepted = { ...p.accepted, amount: "1" };
  assert.equal((await f.verify(p, r)).invalidReason, "invalid_exact_cosmos_payload_accepted_mismatch");
});

test("settle: one payment, two instances, two requests: exactly one is served", async () => {
  const chain = new FakeChain(); const store = new FileClaimStore(mkdtempSync(join(tmpdir(), "claims-")));
  const f1 = chain.facilitator(store), f2 = chain.facilitator(store); const b = await buyer(chain);
  const until = now() + 30; const tx = await b.pay("inv_a", until);
  const r1 = req("inv_a", until, "stl_1"), r2 = req("inv_a", until, "stl_2");
  const [s1, s2] = await Promise.all([f1.settle(payload(tx, r1), r1), f2.settle(payload(tx, r2), r2)]);
  assert.equal([s1, s2].filter((s) => s.success).length, 1);
  const lost = s1.success ? s2 : s1;
  assert.equal(lost.errorReason, "invalid_exact_cosmos_settlement_claimed");
  assert.equal(lost.transaction, "");
  // after inclusion: still refused, and the winner's retry still succeeds
  const winner = s1.success ? r1 : r2, loser = s1.success ? r2 : r1;
  assert.equal((await f2.settle(payload(tx, loser), loser)).errorReason, "invalid_exact_cosmos_settlement_claimed");
  const again = await f2.settle(payload(tx, winner), winner);
  assert.ok(again.success && again.transaction === hashOf(tx));
});

test("settle: the same settlement on two instances gets the same outcome", async () => {
  const chain = new FakeChain(); const store = new MemoryClaimStore();
  const f1 = chain.facilitator(store), f2 = chain.facilitator(store); const b = await buyer(chain);
  const until = now() + 30; const tx = await b.pay("inv_b", until); const r = req("inv_b", until, "stl_same");
  const [s1, s2] = await Promise.all([f1.settle(payload(tx, r), r), f2.settle(payload(tx, r), r)]);
  assert.ok(s1.success && s2.success && s1.transaction === s2.transaction);
});

test("settle: a second transaction for a paid invoice is refused, by the claim and by the chain", async () => {
  const chain = new FakeChain(); const b = await buyer(chain);
  const until = now() + 30; const r = req("inv_c", until, "stl_c");
  const tx1 = await b.pay("inv_c", until);
  assert.ok((await chain.facilitator().settle(payload(tx1, r), r)).success);
  const tx2 = await b.pay("inv_c", until); // next sequence, same invoice
  const r2 = req("inv_c", until, "stl_c2");
  // another facilitator with its own (empty) claim store: the chain still says no
  const s = await chain.facilitator().settle(payload(tx2, r2), r2);
  assert.equal(s.errorReason, "invalid_exact_cosmos_invoice_already_paid");
});

test("settle: crash after claiming, then retry", async () => {
  const chain = new FakeChain(); const store = new MemoryClaimStore(); const b = await buyer(chain);
  const until = now() + 30; const tx = await b.pay("inv_d", until); const r = req("inv_d", until, "stl_d");
  const key = claimKey(NET, MERCHANT, "inv_d");
  // the instance stopped after the claim, before broadcasting
  await store.create(key, { settlementId: "stl_d", intent: intentOf(r), txHash: hashOf(tx), payer: b.address, state: "pending", updatedAt: 0 });
  const f = chain.facilitator(store);
  // still within validUntil, nothing on chain: the retry rebroadcasts... here, nothing gets in before the deadline
  chain.autoInclude = false;
  const s1 = await f.settle(payload(tx, r), r);
  assert.equal(s1.errorReason, "invalid_transaction_state");
  const r2 = req("inv_d", until, "stl_other");
  assert.equal((await f.settle(payload(tx, r2), r2)).errorReason, "invalid_exact_cosmos_settlement_claimed", "pending is never handed to a new claimant");
  // it was included meanwhile (an earlier broadcast got through): the retry reports it
  chain.includeNow(tx);
  const s2 = await f.settle(payload(tx, r), r);
  assert.ok(s2.success && s2.transaction === hashOf(tx));
  assert.equal((await store.get(key))!.state, "settled");
});

test("settle: a pending claim past validUntil with nothing on chain fails for good", async () => {
  const chain = new FakeChain(); const store = new MemoryClaimStore(); const b = await buyer(chain);
  const until = now() + 30; const tx = await b.pay("inv_e", until); const r = req("inv_e", until, "stl_e");
  const key = claimKey(NET, MERCHANT, "inv_e");
  await store.create(key, { settlementId: "stl_e", intent: intentOf(r), txHash: hashOf(tx), payer: b.address, state: "pending", updatedAt: 0 });
  chain.autoInclude = false; chain.time = until + 10;
  const s = await chain.facilitator(store).settle(payload(tx, r), r);
  assert.equal(s.errorReason, "invalid_exact_cosmos_payload_expired");
  assert.equal((await store.get(key))!.state, "failed");
});

test("settle: without a settlement id it is exclusive but not retryable; with requireSettlementId it is refused", async () => {
  const chain = new FakeChain(); const store = new MemoryClaimStore(); const b = await buyer(chain);
  const until = now() + 30; const tx = await b.pay("inv_f", until); const r = req("inv_f", until);
  const f = chain.facilitator(store);
  assert.ok((await f.settle(payload(tx, r), r)).success);
  assert.equal((await f.settle(payload(tx, r), r)).errorReason, "invalid_exact_cosmos_settlement_claimed");
  const strict = chain.facilitator(new MemoryClaimStore(), { requireSettlementId: true });
  assert.equal((await strict.settle(payload(tx, r), r)).errorReason, "invalid_payment_requirements");
});

test("file claim store: of many concurrent creates exactly one wins, and it survives a new store object", async () => {
  const dir = mkdtempSync(join(tmpdir(), "claims-"));
  const key = claimKey(NET, MERCHANT, "inv_g");
  const c = (i: number) => ({ settlementId: `s${i}`, intent: "i", txHash: "H", payer: "p", state: "pending" as const, updatedAt: i });
  const results = await Promise.all(Array.from({ length: 25 }, (_, i) => new FileClaimStore(dir).create(key, c(i))));
  assert.equal(results.filter(Boolean).length, 1);
  const s = new FileClaimStore(dir); const got = (await s.get(key))!;
  await s.update(key, { ...got, state: "settled" });
  assert.equal((await new FileClaimStore(dir).get(key))!.state, "settled");
});

test("canonical JSON sorts keys and drops undefined", () => {
  assert.equal(canonicalJson({ b: 1, a: [true, null, { d: "x", c: undefined }] }), '{"a":[true,null,{"d":"x"}],"b":1}');
});

test("ML-DSA-44 keys: address and signature as the chain computes them", async () => {
  const kp = ml_dsa44.keygen(new Uint8Array(32).fill(7));
  const pk = Any.fromPartial({ typeUrl: PUBKEY_MLDSA44, value: KeyBytes.encode({ key: kp.publicKey }).finish() });
  assert.equal(addressOfPubKey(pk, "kptr"), toBech32("kptr", sha256(kp.publicKey).slice(0, 20)));
  const msg = new TextEncoder().encode("sign doc");
  const sig = ml_dsa44.sign(msg, kp.secretKey, { context: new TextEncoder().encode("kaptra") });
  assert.ok(await verifySignature(pk, msg, sig));
  const noCtx = ml_dsa44.sign(msg, kp.secretKey);
  assert.ok(!(await verifySignature(pk, msg, noCtx)), "the chain signs with context \"kaptra\"");
});
