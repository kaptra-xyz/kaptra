import { test } from "node:test";
import assert from "node:assert/strict";
import { addressProblem, budgetLink, fromUnits, knownTokens, newRef, parseFragment, paymentLink, refMemo, refOf, toUnits } from "./requests.js";

const A = "kptr1sdwyf8x9avvsqceuua5ynappca50xxqur0cpax";

test("addresses", () => {
  assert.equal(addressProblem(A), null);
  assert.match(addressProblem(A.slice(0, -1) + "q")!, /typo/);
  assert.match(addressProblem("kptrvaloper1xyz")!, /validator/);
  assert.match(addressProblem("cosmos1abc")!, /starts with kptr1/);
  assert.match(addressProblem("kptr1Sdwyf8x9avvsqceuua5ynappca50xxqur0cpax")!, /mixes/);
  assert.match(addressProblem("kptr1sdwyf8x9avvsqceuua5ynappca50xxqur0cpab")!, /character/);
  assert.match(addressProblem("kptr1sdwyf8x9avvsqceuua5ynappca50xxqur0cpaxb")!, /typo|character/);
});

test("amounts", () => {
  assert.equal(toUnits("2.5", 6), "2500000");
  assert.equal(fromUnits("2500000", 6), "2.5");
  assert.throws(() => toUnits("0", 6), /more than zero/);
  assert.throws(() => toUnits("1.1234567", 6), /at most 6/);
  assert.throws(() => toUnits("1e3", 6));
});

test("payment link round trip", () => {
  const ref = newRef();
  assert.match(ref, /^[2-9A-HJKMNP-Z]{8}$/);
  const link = paymentLink("https://pay.kaptra.xyz/wallet/", { to: A, amount: "1.25", token: "KPTR", note: "Order\n42  <b>", ref });
  const r = parseFragment(new URL(link).hash, knownTokens());
  assert.equal(r.kind, "pay");
  if (r.kind !== "pay") return;
  assert.equal(r.units, "1250000"); assert.equal(r.note, "Order 42 <b>"); assert.equal(r.ref, ref);
  assert.equal(refOf(refMemo(ref, "x")), ref);
  assert.equal(refOf("hello kaptra-ref:ABC"), undefined);
});

test("usdt only when configured", () => {
  assert.throws(() => parseFragment(`#pay?to=${A}&amount=1&token=USDT`, knownTokens()), /unknown currency/);
  const r = parseFragment(`#pay?to=${A}&amount=1&token=usdt`, knownTokens("factory/kptr1x/kusdt"));
  assert.equal(r.kind === "pay" && r.token.denom, "factory/kptr1x/kusdt");
});

test("budget link", () => {
  const link = budgetLink("https://pay.kaptra.xyz/wallet/", { agent: A, daily: "5", per: "1", days: 7, to: [A], label: "Claude" });
  const b = parseFragment(new URL(link).hash, knownTokens());
  assert.deepEqual(b, { kind: "budget", agent: A, daily: "5", per: "1", days: 7, to: [A], label: "Claude" });
  assert.throws(() => parseFragment(`#budget?agent=${A}&daily=5&days=999`, knownTokens()), /days/);
  assert.equal(parseFragment("#something", knownTokens()).kind, "none");
});
