import { test } from "node:test";
import assert from "node:assert/strict";
import { kptrToUkptr, ukptrToKptr } from "./client.js";
import { MsgPayCodec, decodeGrantStatus } from "./proto.js";
import { BinaryWriter } from "cosmjs-types/binary";
import { Coin } from "cosmjs-types/cosmos/base/v1beta1/coin";

test("KPTR conversions", () => {
  assert.equal(kptrToUkptr("1.5"), "1500000");
  assert.equal(kptrToUkptr("0.000001"), "1");
  assert.equal(ukptrToKptr("1500000"), "1.5");
  assert.equal(ukptrToKptr(100000000n), "100");
  assert.throws(() => kptrToUkptr("1.0000001"));
  assert.throws(() => kptrToUkptr("-1"));
});

test("MsgPay round trip", () => {
  const m = MsgPayCodec.fromPartial({ agent: "a", owner: "o", recipient: "r", amount: [{ denom: "ukptr", amount: "5" }], reference: "x" });
  assert.deepEqual(MsgPayCodec.decode(MsgPayCodec.encode(m).finish()), m);
});

test("grant status decoding skips unknown fields", () => {
  const w = BinaryWriter.create();
  w.uint32(1 << 3 | 2).fork().uint32(10).string("owner").uint32(48).int64(7n).ldelim();
  Coin.encode({ denom: "ukptr", amount: "9" }, w.uint32(3 << 3 | 2).fork()).ldelim();
  w.uint32(99 << 3).uint64(1n);
  const s = decodeGrantStatus(w.finish());
  assert.equal(s.grant.owner, "owner");
  assert.equal(s.grant.expiresAt, 7n);
  assert.deepEqual(s.remainingToday, [{ denom: "ukptr", amount: "9" }]);
});

test("token helpers: decimals on the wire, base units, subdenoms", async () => {
  const { decOnWire, toBaseUnits, newSubdenom } = await import("./client.js");
  assert.equal(decOnWire("0.2"), "200000000000000000");
  assert.equal(decOnWire("0"), "0");
  assert.equal(toBaseUnits("1.5", 6), "1500000");
  assert.equal(toBaseUnits("1000000", 0), "1000000");
  assert.throws(() => toBaseUnits("1.5", 0));
  assert.throws(() => toBaseUnits("1.1234567", 6));
  assert.match(newSubdenom("AGC"), /^agc[a-z0-9]{4}$/);
});

test("token codecs round-trip and params decode", async () => {
  const { BinaryWriter } = await import("cosmjs-types/binary");
  const p = await import("./proto.js");
  const m = p.MsgCreateDenomCodec.fromPartial({ sender: "kptr1x", subdenom: "agc1234", name: "Agent Credits", symbol: "AGC", decimals: 6, initialSupply: "1000000", fixedSupply: true });
  assert.deepEqual(p.MsgCreateDenomCodec.decode(p.MsgCreateDenomCodec.encode(m).finish()), m);
  const l = p.MsgLaunchCodec.fromPartial({ creator: "kptr1x", subdenom: "agc1234", name: "A", symbol: "AGC", quoteDenom: "uusdc", creatorShare: "100000000000000000" });
  assert.deepEqual(p.MsgLaunchCodec.decode(p.MsgLaunchCodec.encode(l).finish()), l);

  // QueryParamsResponse{ params: { quotes: [{uusdc, USDC, 6, 5000000000, 2000000, 300000000}], trade_fee: 0.01 } }
  const q = BinaryWriter.create().uint32(10).string("uusdc").uint32(18).string("USDC").uint32(24).uint32(6)
    .uint32(34).string("5000000000").uint32(42).string("2000000").uint32(50).string("300000000").finish();
  const params = BinaryWriter.create().uint32(10).bytes(q).uint32(18).string("10000000000000000").finish();
  const lp = p.decodeLaunchpadParams(BinaryWriter.create().uint32(10).bytes(params).finish());
  assert.deepEqual(lp, { quotes: [{ denom: "uusdc", symbol: "USDC", decimals: 6, virtualReserve: "5000000000", creationFee: "2000000", graduationFee: "300000000" }], tradeFee: "0.01", totalSupply: "0", curveSupply: "0", virtualTokens: "0" });

  const { Coin } = await import("cosmjs-types/cosmos/base/v1beta1/coin");
  const tfp = BinaryWriter.create().uint32(10).bytes(Coin.encode({ denom: "ukptr", amount: "100000000" }).finish()).uint32(18).string("1000000000000000000").uint32(26).string("BTC").finish();
  assert.deepEqual(p.decodeTokenFactoryParams(BinaryWriter.create().uint32(10).bytes(tfp).finish()), { creationFee: [{ denom: "ukptr", amount: "100000000" }], reservedSymbols: ["BTC"] });
  const cf = BinaryWriter.create().uint32(10).bytes(Coin.encode({ denom: "uusdc", amount: "10000000" }).finish()).uint32(10).bytes(Coin.encode({ denom: "ukptr", amount: "20000000" }).finish()).uint32(18).string("10000000").uint32(24).bool(true).finish();
  assert.deepEqual(p.decodeCreationFee(cf), { options: [{ denom: "uusdc", amount: "10000000" }, { denom: "ukptr", amount: "20000000" }], usdFee: "10000000", kptrMarketPrice: true });

  const info = BinaryWriter.create().uint32(10).string("factory/kptr1x/agc").uint32(18).string("kptr1x").uint32(48).int64(42).finish();
  const view = BinaryWriter.create().uint32(10).bytes(info).uint32(18).string("Agent Credits").uint32(26).string("AGC").uint32(48).uint32(6).uint32(58).string("5").finish();
  const res = p.decodeTokens(BinaryWriter.create().uint32(10).bytes(view).uint32(16).uint64(1).finish());
  assert.deepEqual(res, { total: 1, tokens: [{ denom: "factory/kptr1x/agc", creator: "kptr1x", admin: "", createdHeight: 42, name: "Agent Credits", symbol: "AGC", decimals: 6, supply: "5" }] });
});

test("review client sends made_by ai and filters the catalog", async () => {
  const { KaptraReview } = await import("./review.js");
  const sent: any[] = [];
  const fake = (async (url: string, init?: any) => {
    sent.push({ url, body: init?.body ? JSON.parse(init.body) : null });
    const body = url.endsWith("/tokens") ? { tokens: [{ denom: "a", made_by: "ai" }, { denom: "b", made_by: "human" }, { denom: "c" }] } : { id: "x", status: "checking" };
    return { ok: true, status: 200, json: async () => body } as any;
  }) as any;
  const r = new KaptraReview("https://tokens.example/", fake);
  await r.apply({ owner: "kptr1x", name: "A", symbol: "AGC", description: "credits for my api calls, one per call" });
  assert.equal(sent[0].url, "https://tokens.example/api/review/apply");
  assert.equal(sent[0].body.made_by, "ai"); assert.equal(sent[0].body.kind, "token");
  assert.deepEqual((await r.catalog("ai")).map((t) => t.denom), ["a"]);
  assert.deepEqual((await r.catalog("human")).map((t) => t.denom), ["b", "c"]);
});
