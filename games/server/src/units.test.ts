import { test } from "node:test";
import assert from "node:assert/strict";
import { toBase, toDisplay } from "./amounts.js";
import { signToken, verifyToken } from "./auth.js";
import { MsgCreateDenomCodec } from "./proto.js";

test("amounts", () => {
  assert.equal(toBase("12.5", 2), 1250n);
  assert.equal(toBase("7", 0), 7n);
  assert.throws(() => toBase("1.234", 2));
  assert.throws(() => toBase("-1", 2));
  assert.throws(() => toBase("1.5", 0));
  assert.equal(toDisplay(1250n, 2), "12.5");
  assert.equal(toDisplay(-5n, 2), "-0.05");
  assert.equal(toDisplay(100n, 0), "100");
});

test("tokens", () => {
  const t = signToken("s".repeat(32), "guest:abc");
  assert.equal(verifyToken("s".repeat(32), t)?.p, "guest:abc");
  assert.equal(verifyToken("x".repeat(32), t), null);
  const [b, m] = t.split(".");
  const forged = Buffer.from(JSON.stringify({ p: "guest:other", exp: 9e9 })).toString("base64url");
  assert.equal(verifyToken("s".repeat(32), `${forged}.${m}`), null);
  assert.equal(verifyToken("s".repeat(32), signToken("s".repeat(32), "p", -10)), null);
  assert.ok(b);
});

test("MsgCreateDenom round trip", () => {
  const m = MsgCreateDenomCodec.fromPartial({ sender: "kptr1x", subdenom: "gold", name: "Gold", symbol: "GOLD", decimals: 2, initialSupply: "100000", maxSupply: "0" });
  assert.deepEqual(MsgCreateDenomCodec.decode(MsgCreateDenomCodec.encode(m).finish()), m);
});
