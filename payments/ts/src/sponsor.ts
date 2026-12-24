// Gas sponsor: pays the network fee of an x402 payment for an agent that holds
// dollars (KUSDT/KUSDC) and no KPTR.
//
// How it works, with nothing extra for the agent to call:
//   1. The facilitator publishes the sponsor's address in /supported
//      (extra.feeGranter); the paywall copies it into its 402 answer.
//   2. The agent signs its payment with that address as the fee's granter.
//   3. At settle, after every check of the payment itself has passed, the
//      sponsor gives the agent's key an x/feegrant allowance if it has none
//      (one extra block, first payment only), then the payment is broadcast.
//
// What it can cost: an allowance covers only the two invoice messages, holds
// spendLimit ukptr and expires; a key gets a new one on the same day only after
// its last one paid for real settlements; all allowances together stay under
// dailyLimit. The key is a hot key: keep only a little KPTR on it.
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import { DirectSecp256k1HdWallet } from "@cosmjs/proto-signing";
import { GasPrice, QueryClient, SigningStargateClient, calculateFee } from "@cosmjs/stargate";
import { Comet38Client } from "@cosmjs/tendermint-rpc";
import { AllowedMsgAllowance, BasicAllowance } from "cosmjs-types/cosmos/feegrant/v1beta1/feegrant";
import { QueryAllowanceRequest, QueryAllowanceResponse } from "cosmjs-types/cosmos/feegrant/v1beta1/query";
import { MsgGrantAllowance, MsgRevokeAllowance } from "cosmjs-types/cosmos/feegrant/v1beta1/tx";
import { Timestamp } from "cosmjs-types/google/protobuf/timestamp";
import { DOLLARS } from "./networks.js";
import { MsgAgentPayInvoiceCodec, MsgPayInvoiceCodec } from "./proto.js";

const DAY = 86_400_000;
const BASIC = "/cosmos.feegrant.v1beta1.BasicAllowance";
const ALLOWED = "/cosmos.feegrant.v1beta1.AllowedMsgAllowance";

export interface SponsorOptions {
  rpc: string;
  mnemonic: string;
  /** default 0.0025ukptr */
  gasPrice?: string;
  /** only payments in these denoms are sponsored; default KUSDT and KUSDC */
  denoms?: string[];
  /** smallest sponsored payment, base units; default 1000 ($0.001) */
  minAmount?: bigint;
  /** most ukptr one payment may offer as its fee; default 5000 */
  maxFee?: bigint;
  /** ukptr in one allowance (about 75 payments); default 50000 */
  spendLimit?: bigint;
  /** hours an allowance lives; default 72 */
  hours?: number;
  /** ukptr in all allowances given in 24 hours; default 10000000 (10 KPTR) */
  dailyLimit?: bigint;
  /** settled payments a key must have made since its last allowance to get another within 24 hours; default 5 */
  renewAfter?: number;
  /** where grants are remembered over a restart; default in memory */
  stateFile?: string;
}

interface GrantRecord { t: number; settled: number }

/** What the facilitator needs from a sponsor (a fake one in tests). */
export interface GasSponsor {
  readonly address: string;
  /** Why this payment can't be sponsored, or undefined if it can. */
  refuses(asset: string, amount: string, fee: { denom: string; amount: string }[]): string | undefined;
  /** Makes sure the key has an allowance that covers the fee. Throws if it can't get one. */
  ensure(grantee: string, fee: bigint): Promise<void>;
  /** A sponsored payment was settled. */
  settled(grantee: string): void;
}

export class FeegrantSponsor implements GasSponsor {
  private grants = new Map<string, GrantRecord>();
  private queue: Promise<unknown> = Promise.resolve();
  readonly o: Required<Omit<SponsorOptions, "stateFile" | "mnemonic">> & { stateFile?: string };
  constructor(readonly address: string, private q: Pick<QueryClient, "queryAbci">, private signing: Pick<SigningStargateClient, "simulate" | "signAndBroadcast" | "getBalance">, o: Omit<SponsorOptions, "mnemonic">) {
    this.o = {
      rpc: o.rpc, gasPrice: o.gasPrice ?? "0.0025ukptr", denoms: o.denoms ?? DOLLARS, minAmount: o.minAmount ?? 1000n, maxFee: o.maxFee ?? 5000n,
      spendLimit: o.spendLimit ?? 50_000n, hours: o.hours ?? 72, dailyLimit: o.dailyLimit ?? 10_000_000n, renewAfter: o.renewAfter ?? 5, stateFile: o.stateFile,
    };
    if (o.stateFile && existsSync(o.stateFile)) this.grants = new Map(Object.entries(JSON.parse(readFileSync(o.stateFile, "utf8"))));
  }

  static async connect(o: SponsorOptions): Promise<FeegrantSponsor> {
    const { mnemonic, ...rest } = o;
    const w = await DirectSecp256k1HdWallet.fromMnemonic(mnemonic.trim(), { prefix: "kptr" });
    const comet = await Comet38Client.connect(o.rpc);
    const signing = await SigningStargateClient.createWithSigner(comet, w, { broadcastPollIntervalMs: 500, broadcastTimeoutMs: 20_000 });
    return new FeegrantSponsor((await w.getAccounts())[0].address, new QueryClient(comet), signing, rest);
  }

  balance(): Promise<string> { return this.signing.getBalance(this.address, "ukptr").then((c) => c.amount); }

  refuses(asset: string, amount: string, fee: { denom: string; amount: string }[]): string | undefined {
    if (!this.o.denoms.includes(asset)) return "the gas sponsor covers payments in dollars (KUSDT, KUSDC) only";
    if (BigInt(amount) < this.o.minAmount) return `the gas sponsor covers payments of at least ${this.o.minAmount} base units`;
    if (fee.some((c) => c.denom !== "ukptr") || fee.reduce((a, c) => a + BigInt(c.amount), 0n) > this.o.maxFee) return `the gas sponsor pays at most ${this.o.maxFee}ukptr per payment`;
    return undefined;
  }

  /** What is left of our allowance: undefined when there is none. */
  async left(grantee: string): Promise<bigint | undefined> {
    let v: Uint8Array;
    try {
      v = (await this.q.queryAbci("/cosmos.feegrant.v1beta1.Query/Allowance", QueryAllowanceRequest.encode({ granter: this.address, grantee }).finish())).value;
    } catch (e: any) {
      if (/not found|no allowance/i.test(String(e?.message))) return undefined;
      throw e;
    }
    let any = QueryAllowanceResponse.decode(v).allowance?.allowance;
    if (any?.typeUrl === ALLOWED) any = AllowedMsgAllowance.decode(any.value).allowance;
    if (any?.typeUrl !== BASIC) return 0n;
    const b = BasicAllowance.decode(any.value);
    if (b.expiration && Number(b.expiration.seconds) * 1000 < Date.now() + 5 * 60_000) return 0n;
    return b.spendLimit.filter((c) => c.denom === "ukptr").reduce((a, c) => a + BigInt(c.amount), 0n);
  }

  /** One at a time: keeps the key's sequence in order, and two payments of one new key share a grant. */
  ensure(grantee: string, fee: bigint): Promise<void> {
    const job = this.queue.then(() => this.ensureNow(grantee, fee));
    this.queue = job.catch(() => {});
    return job;
  }

  private async ensureNow(grantee: string, fee: bigint) {
    const left = await this.left(grantee);
    if (left !== undefined && left >= fee) return;
    const now = Date.now();
    for (const [k, r] of this.grants) if (r.t <= now - DAY) this.grants.delete(k);
    const last = this.grants.get(grantee);
    if (last && last.settled < this.o.renewAfter) throw new Error("this key already got a gas allowance today and used it up without enough settled payments");
    if (BigInt(this.count(now) + 1) * this.o.spendLimit > this.o.dailyLimit) throw new Error("the gas sponsor reached its daily limit; pay the gas in KPTR or try later");
    const basic = BasicAllowance.fromPartial({
      spendLimit: [{ denom: "ukptr", amount: this.o.spendLimit.toString() }],
      expiration: Timestamp.fromPartial({ seconds: BigInt(Math.floor(now / 1000 + this.o.hours * 3600)) }),
    });
    const allowance = AllowedMsgAllowance.fromPartial({
      allowance: { typeUrl: BASIC, value: BasicAllowance.encode(basic).finish() },
      allowedMessages: [MsgPayInvoiceCodec.typeUrl, MsgAgentPayInvoiceCodec.typeUrl],
    });
    const msgs: { typeUrl: string; value: unknown }[] = [];
    if (left !== undefined) msgs.push({ typeUrl: "/cosmos.feegrant.v1beta1.MsgRevokeAllowance", value: MsgRevokeAllowance.fromPartial({ granter: this.address, grantee }) });
    msgs.push({ typeUrl: "/cosmos.feegrant.v1beta1.MsgGrantAllowance", value: MsgGrantAllowance.fromPartial({ granter: this.address, grantee, allowance: { typeUrl: ALLOWED, value: AllowedMsgAllowance.encode(allowance).finish() } }) });
    const gas = Math.ceil((await this.signing.simulate(this.address, msgs, "")) * 1.5) + 20_000;
    // Counted before it is sent: a broadcast whose answer is lost may still have given the allowance.
    this.history.push(now);
    this.grants.set(grantee, { t: now, settled: 0 });
    this.save();
    const res = await this.signing.signAndBroadcast(this.address, msgs, calculateFee(gas, GasPrice.fromString(this.o.gasPrice)), "x402 gas");
    if (res.code !== 0) throw new Error(`the gas allowance failed: ${res.rawLog}`);
  }

  private history: number[] = [];
  /** Allowances given in the last 24 hours. */
  private count(now: number): number {
    this.history = this.history.filter((t) => t > now - DAY);
    return Math.max(this.history.length, this.grants.size);
  }

  settled(grantee: string) {
    const r = this.grants.get(grantee);
    if (r) { r.settled++; this.save(); }
  }

  private save() {
    if (!this.o.stateFile) return;
    mkdirSync(dirname(this.o.stateFile), { recursive: true });
    const tmp = `${this.o.stateFile}.tmp-${process.pid}`;
    writeFileSync(tmp, JSON.stringify(Object.fromEntries(this.grants)), { mode: 0o600 });
    renameSync(tmp, this.o.stateFile);
  }
}
