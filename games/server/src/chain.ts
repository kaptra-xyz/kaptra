// Everything that touches the chain: the studio wallet, players' wallets derived
// from it, a batching queue for studio payouts, and players' own transfers.
import { Bip39, EnglishMnemonic, Slip10, Slip10Curve } from "@cosmjs/crypto";
import { DirectSecp256k1Wallet, Registry, makeCosmoshubPath } from "@cosmjs/proto-signing";
import { DeliverTxResponse, GasPrice, QueryClient, SigningStargateClient, StargateClient, calculateFee, defaultRegistryTypes, setupBankExtension } from "@cosmjs/stargate";
import { Comet38Client } from "@cosmjs/tendermint-rpc";
import { BasicAllowance } from "cosmjs-types/cosmos/feegrant/v1beta1/feegrant";
import { MsgGrantAllowance, MsgRevokeAllowance } from "cosmjs-types/cosmos/feegrant/v1beta1/tx";
import { MsgSend } from "cosmjs-types/cosmos/bank/v1beta1/tx";
import { MsgCreateDenomCodec, MsgMintCodec } from "./proto.js";

export const PREFIX = "kptr";
export const FEE_DENOM = "ukptr";
type Msg = { typeUrl: string; value: unknown };

export function registry(): Registry {
  return new Registry([...defaultRegistryTypes, [MsgCreateDenomCodec.typeUrl, MsgCreateDenomCodec], [MsgMintCodec.typeUrl, MsgMintCodec]] as any);
}

/** HD wallets from one mnemonic: index 0 is the studio, 1.. are players. */
export class Keys {
  private constructor(private seed: Uint8Array, private cache = new Map<number, { wallet: DirectSecp256k1Wallet; address: string }>()) {}
  static async fromMnemonic(mnemonic: string) {
    return new Keys(await Bip39.mnemonicToSeed(new EnglishMnemonic(mnemonic.trim())));
  }
  async wallet(index: number) {
    let w = this.cache.get(index);
    if (!w) {
      const { privkey } = Slip10.derivePath(Slip10Curve.Secp256k1, this.seed, makeCosmoshubPath(index));
      const wallet = await DirectSecp256k1Wallet.fromKey(privkey, PREFIX);
      w = { wallet, address: (await wallet.getAccounts())[0].address };
      this.cache.set(index, w);
    }
    return w;
  }
}

interface Op { msgs: Msg[]; resolve: (r: DeliverTxResponse) => void; reject: (e: Error) => void }

export interface ChainOptions { rpc: string; gasPrice: string; batchMs?: number; maxBatch?: number }

export class Chain {
  private queue: Op[] = [];
  private flushing = false;
  private timer: NodeJS.Timeout | null = null;
  private players = new Map<number, SigningStargateClient>();
  private locks = new Map<string, Promise<unknown>>();

  private constructor(
    readonly opts: ChainOptions,
    readonly keys: Keys,
    readonly studio: string,
    private comet: Comet38Client,
    private stargate: StargateClient,
    private studioClient: SigningStargateClient,
    private gasPrice: GasPrice,
    private q = QueryClient.withExtensions(comet, setupBankExtension),
  ) {}

  static async connect(opts: ChainOptions, mnemonic: string): Promise<Chain> {
    const keys = await Keys.fromMnemonic(mnemonic);
    const studio = await keys.wallet(0);
    const comet = await Comet38Client.connect(opts.rpc);
    const gasPrice = GasPrice.fromString(opts.gasPrice);
    const studioClient = await SigningStargateClient.createWithSigner(comet, studio.wallet, { registry: registry(), gasPrice });
    return new Chain(opts, keys, studio.address, comet, await StargateClient.create(comet), studioClient, gasPrice);
  }

  async chainId() { return this.stargate.getChainId(); }
  async balance(address: string, denom: string): Promise<bigint> { return BigInt((await this.stargate.getBalance(address, denom)).amount); }

  /** Display decimals of a denom from its bank metadata (0 if it has none). */
  async decimals(denom: string): Promise<{ decimals: number; symbol: string; name: string }> {
    const m = await this.q.bank.denomMetadata(denom);
    const unit = m.denomUnits.find((u) => u.denom === m.display);
    return { decimals: unit?.exponent ?? 0, symbol: m.symbol || m.display.toUpperCase(), name: m.name };
  }

  /** Sends studio messages; calls made close together share one transaction. */
  studioSend(msgs: Msg[]): Promise<DeliverTxResponse> {
    return new Promise((resolve, reject) => {
      this.queue.push({ msgs, resolve, reject });
      if (this.queue.length >= (this.opts.maxBatch ?? 40)) this.kick(0);
      else this.kick(this.opts.batchMs ?? 800);
    });
  }
  private kick(ms: number) {
    if (this.flushing) return;
    if (this.timer && ms > 0) return;
    if (this.timer) clearTimeout(this.timer);
    this.timer = setTimeout(() => { this.timer = null; void this.flush(); }, ms);
  }
  private async flush() {
    if (this.flushing || !this.queue.length) return;
    this.flushing = true;
    const batch = this.queue.splice(0, this.opts.maxBatch ?? 40);
    try {
      const res = await this.broadcastStudio(batch.flatMap((o) => o.msgs));
      batch.forEach((o) => o.resolve(res));
    } catch (e) {
      // one bad message must not sink the rest: retry them one by one
      if (batch.length === 1) batch[0].reject(e as Error);
      else for (const o of batch) {
        try { o.resolve(await this.broadcastStudio(o.msgs)); } catch (e2) { o.reject(e2 as Error); }
      }
    } finally {
      this.flushing = false;
      if (this.queue.length) this.kick(0);
    }
  }
  private async broadcastStudio(msgs: Msg[]): Promise<DeliverTxResponse> {
    const gas = Math.ceil((await this.studioClient.simulate(this.studio, msgs, "kaptra-game")) * 1.4) + 20_000;
    const res = await this.studioClient.signAndBroadcast(this.studio, msgs, calculateFee(gas, this.gasPrice), "kaptra-game");
    if (res.code !== 0) throw new Error(`transaction ${res.transactionHash} failed: ${res.rawLog}`);
    return res;
  }

  // ---- message builders ----
  sendMsg(from: string, to: string, denom: string, amount: bigint): Msg {
    return { typeUrl: "/cosmos.bank.v1beta1.MsgSend", value: MsgSend.fromPartial({ fromAddress: from, toAddress: to, amount: [{ denom, amount: amount.toString() }] }) };
  }
  grantFeesMsg(player: string, ukptr: bigint): Msg {
    const allowance = { typeUrl: "/cosmos.feegrant.v1beta1.BasicAllowance", value: BasicAllowance.encode(BasicAllowance.fromPartial({ spendLimit: [{ denom: FEE_DENOM, amount: ukptr.toString() }] })).finish() };
    return { typeUrl: "/cosmos.feegrant.v1beta1.MsgGrantAllowance", value: MsgGrantAllowance.fromPartial({ granter: this.studio, grantee: player, allowance }) };
  }
  revokeFeesMsg(player: string): Msg {
    return { typeUrl: "/cosmos.feegrant.v1beta1.MsgRevokeAllowance", value: MsgRevokeAllowance.fromPartial({ granter: this.studio, grantee: player }) };
  }
  createDenomMsg(p: { subdenom: string; name: string; symbol: string; description: string; uri: string; decimals: number; initialSupply: bigint; maxSupply: bigint }): Msg {
    return { typeUrl: MsgCreateDenomCodec.typeUrl, value: MsgCreateDenomCodec.fromPartial({ ...p, sender: this.studio, initialSupply: p.initialSupply.toString(), maxSupply: p.maxSupply.toString(), fixedSupply: false }) };
  }
  mintMsg(denom: string, amount: bigint, to = this.studio): Msg {
    return { typeUrl: MsgMintCodec.typeUrl, value: MsgMintCodec.fromPartial({ sender: this.studio, amount: { denom, amount: amount.toString() }, mintToAddress: to }) };
  }

  /** Runs `fn` after earlier calls with the same key, so one wallet never signs two transactions at once. */
  serial<T>(key: string, fn: () => Promise<T>): Promise<T> {
    const prev = this.locks.get(key) ?? Promise.resolve();
    const next = prev.catch(() => {}).then(fn);
    this.locks.set(key, next);
    void next.finally(() => { if (this.locks.get(key) === next) this.locks.delete(key); }).catch(() => {});
    return next;
  }

  /** A transaction signed by a player's own wallet; gas is paid by the studio's fee grant. */
  async playerSend(index: number, msgs: Msg[], memo: string): Promise<DeliverTxResponse> {
    let client = this.players.get(index);
    if (!client) {
      const { wallet } = await this.keys.wallet(index);
      client = await SigningStargateClient.createWithSigner(this.comet, wallet, { registry: registry(), gasPrice: this.gasPrice });
      this.players.set(index, client);
    }
    const { address } = await this.keys.wallet(index);
    const fee = { ...calculateFee(160_000 * msgs.length, this.gasPrice), granter: this.studio };
    const res = await client.signAndBroadcast(address, msgs, fee, memo);
    if (res.code !== 0) throw new Error(`transaction ${res.transactionHash} failed: ${res.rawLog}`);
    return res;
  }

  disconnect() { this.stargate.disconnect(); }
}
