import assert from "node:assert/strict";
import { test } from "node:test";
import { generatePrivateKey } from "viem/accounts";
import { EvmPayer, SpendBudget, BudgetExceeded } from "./evm-client.js";
import { EvmFacilitator } from "./evm-facilitator.js";
import { ARC_TESTNET, usdcToUnits, unitsToUsdc, chainIdOf, isEvmNetwork } from "./evm.js";
import { PaymentRequirements } from "./x402.js";

const req = (o: Partial<PaymentRequirements> = {}): PaymentRequirements => ({
  scheme: "exact", network: ARC_TESTNET.network, amount: "10000", asset: ARC_TESTNET.usdc,
  payTo: "0x1111111111111111111111111111111111111111", maxTimeoutSeconds: 120, extra: { name: "USDC", version: "2" }, ...o,
});

test("usdc units", () => {
  assert.equal(usdcToUnits("0.01"), "10000");
  assert.equal(usdcToUnits("12"), "12000000");
  assert.equal(unitsToUsdc("10000"), "0.01");
  assert.equal(unitsToUsdc(12_000_000n), "12");
  assert.throws(() => usdcToUnits("0.0000001"));
  assert.equal(chainIdOf("eip155:5042002"), 5042002);
  assert.ok(isEvmNetwork("eip155:5042") && !isEvmNetwork("cosmos:kaptra-1"));
});

test("budget: per payment, daily, allowed sellers", () => {
  const b = new SpendBudget({ perPayment: 50_000n, daily: 100_000n, allowPayTo: ["0x1111111111111111111111111111111111111111"] });
  const ok = "0x1111111111111111111111111111111111111111";
  assert.throws(() => b.reserve(60_000n, ok, "n"), BudgetExceeded);
  assert.throws(() => b.reserve(1n, "0x2222222222222222222222222222222222222222", "n"), BudgetExceeded);
  b.reserve(50_000n, ok, "n"); b.reserve(50_000n, ok, "n");
  assert.throws(() => b.reserve(1n, ok, "n"), /daily limit/);
  b.release(50_000n, ok);
  assert.equal(b.left(), 50_000n);
  assert.equal(b.left(Date.now() + 86_400_001), 100_000n);
});

test("facilitator static checks", async () => {
  const f = new EvmFacilitator({ network: ARC_TESTNET.network, rpc: "http://127.0.0.1:1", privateKey: generatePrivateKey() });
  const payer = new EvmPayer({ privateKey: generatePrivateKey() });
  const p = await payer.createPayment(req());
  assert.equal(f.check(p, req()).isValid, true);
  assert.equal(f.check(p, req({ amount: "20000" })).invalidReason, "invalid_exact_evm_payload_accepted_mismatch");
  assert.equal(f.check({ ...p, accepted: req({ payTo: "0x2222222222222222222222222222222222222222" }) }, req({ payTo: "0x2222222222222222222222222222222222222222" })).invalidReason, "invalid_exact_evm_payload_recipient_mismatch");
  assert.equal(f.check(p, req({ asset: "0x3333333333333333333333333333333333333333" })).invalidReason, "invalid_payment_requirements");
  assert.equal(f.check(p, req({ network: "eip155:1" })).invalidReason, "invalid_network");
  const late = { ...p, payload: { ...p.payload, authorization: { ...p.payload.authorization, validBefore: String(Math.floor(Date.now() / 1000) + 2) } } };
  assert.equal(f.check(late, req()).invalidReason, "invalid_exact_evm_payload_authorization_valid_before");
  assert.equal(f.check({ ...p, payload: { ...p.payload, signature: "0x12" } }, req()).invalidReason, "invalid_exact_evm_payload_signature");
});
