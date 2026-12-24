import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { AllowedMsgAllowance, BasicAllowance } from "cosmjs-types/cosmos/feegrant/v1beta1/feegrant";
import { QueryAllowanceRequest, QueryAllowanceResponse } from "cosmjs-types/cosmos/feegrant/v1beta1/query";
import { KUSDT } from "./networks.js";
import { FeegrantSponsor, SponsorOptions } from "./sponsor.js";

/** Keeps allowances the way x/feegrant does. */
class FakeFeegrant {
  grants = new Map<string, any>(); sent: string[][] = []; fail = false;
  q: any = { queryAbci: async (_p: string, data: Uint8Array) => {
    const { grantee } = QueryAllowanceRequest.decode(data); const g = this.grants.get(grantee);
    if (!g) throw new Error("fee-grant not found");
    return { value: QueryAllowanceResponse.encode({ allowance: { granter: "s", grantee, allowance: g } }).finish() };
  } };
  signing: any = {
    simulate: async () => 90_000,
    signAndBroadcast: async (_a: string, msgs: any[]) => {
      this.sent.push(msgs.map((m) => m.typeUrl.split(".").pop()));
      if (this.fail) return { code: 5, rawLog: "insufficient funds" };
      for (const m of msgs) if (m.typeUrl.endsWith("MsgRevokeAllowance")) this.grants.delete(m.value.grantee);
        else { assert.ok(!this.grants.has(m.value.grantee), "fee allowance already exists"); this.grants.set(m.value.grantee, m.value.allowance); }
      return { code: 0 };
    },
  };
  spend(grantee: string, left: string) {
    const a = AllowedMsgAllowance.decode(this.grants.get(grantee).value); const b = BasicAllowance.decode(a.allowance!.value);
    b.spendLimit = left === "0" ? [] : [{ denom: "ukptr", amount: left }];
    this.grants.set(grantee, { typeUrl: "/cosmos.feegrant.v1beta1.AllowedMsgAllowance", value: AllowedMsgAllowance.encode({ ...a, allowance: { ...a.allowance!, value: BasicAllowance.encode(b).finish() } }).finish() });
  }
  sponsor(o: Partial<SponsorOptions> = {}) { return new FeegrantSponsor("s", this.q, this.signing, { rpc: "", ...o }); }
}

test("sponsor: only dollar payments of a real size, with a small fee", () => {
  const s = new FakeFeegrant().sponsor(); const fee = [{ denom: "ukptr", amount: "600" }];
  assert.equal(s.refuses(KUSDT, "1000", fee), undefined);
  assert.match(s.refuses("ukptr", "1000", fee)!, /dollars/);
  assert.match(s.refuses(KUSDT, "999", fee)!, /at least/);
  assert.match(s.refuses(KUSDT, "1000", [{ denom: "ukptr", amount: "5001" }])!, /at most/);
  assert.match(s.refuses(KUSDT, "1000", [{ denom: KUSDT, amount: "1" }])!, /at most/);
});

test("sponsor: one allowance for concurrent first payments, for invoice messages only", async () => {
  const c = new FakeFeegrant(); const s = c.sponsor();
  await Promise.all([s.ensure("a", 600n), s.ensure("a", 600n), s.ensure("a", 600n)]);
  assert.deepEqual(c.sent, [["MsgGrantAllowance"]]);
  assert.deepEqual(AllowedMsgAllowance.decode(c.grants.get("a").value).allowedMessages, ["/kaptra.payments.v1.MsgPayInvoice", "/kaptra.payments.v1.MsgAgentPayInvoice"]);
});

test("sponsor: a used-up allowance is renewed the same day only after real settlements, also after a restart", async () => {
  const c = new FakeFeegrant(); const stateFile = join(mkdtempSync(join(tmpdir(), "sponsor-")), "s.json"); const s = c.sponsor({ stateFile });
  await s.ensure("a", 600n); c.spend("a", "100");
  await assert.rejects(s.ensure("a", 600n), /without enough settled/);
  for (let i = 0; i < 4; i++) s.settled("a");
  await assert.rejects(c.sponsor({ stateFile }).ensure("a", 600n), /without enough settled/);
  s.settled("a");
  await c.sponsor({ stateFile }).ensure("a", 600n);
  assert.deepEqual(c.sent.at(-1), ["MsgRevokeAllowance", "MsgGrantAllowance"]);
});

test("sponsor: the daily limit holds for all keys together, and a failed grant is an error", async () => {
  const c = new FakeFeegrant(); const s = c.sponsor({ dailyLimit: 100_000n });
  await s.ensure("a", 600n); await s.ensure("b", 600n);
  await assert.rejects(s.ensure("c", 600n), /daily limit/);
  await s.ensure("a", 600n); // still has its allowance
  const f = new FakeFeegrant(); f.fail = true;
  await assert.rejects(f.sponsor().ensure("a", 600n), /insufficient funds/);
});
