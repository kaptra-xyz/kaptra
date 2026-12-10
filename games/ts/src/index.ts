// kaptra-game: a game's currency on Kaptra and a wallet for every player.
//
// The game server holds one secret (12 or 24 words). Its first key is the game: it creates the
// currency and is the only one that can mint it. Every player gets a key derived from the same
// words by the player's number, so there is nothing to store per player and no wallet app to
// install. Players never hold KPTR: the game gives each player's key an allowance that pays the
// network fee of the player's own transactions.
//
//   const bank = await GameBank.connect({ rpc, mnemonic, currency: { subdenom: "gold", name: "My Game Gold", symbol: "MGGOLD" } });
//   await bank.ready();                              // creates the currency once (the network charges 100 KPTR)
//   await bank.payout(42, 500, { ref: "out:17" });   // player 42 takes 500 out of the game
//   await bank.charge(42, 200, { ref: "in:18" });    // player 42 brings 200 back into the game
//   await bank.balanceOf(42);                        // 300n
//
// This file has only syntax that Node can strip (no enums, no parameter properties), so a game
// that runs TypeScript directly (node server.ts) can copy it in as it is.
import { Bip39, EnglishMnemonic, Hmac, Random, Secp256k1, Sha512, Slip10, Slip10Curve, Slip10RawIndex, ripemd160, sha256 } from "@cosmjs/crypto";
import { fromHex, toBech32, toHex } from "@cosmjs/encoding";
import { DirectSecp256k1Wallet, Registry, makeCosmoshubPath } from "@cosmjs/proto-signing";
import type { EncodeObject } from "@cosmjs/proto-signing";
import { BroadcastTxError, GasPrice, QueryClient, SigningStargateClient, StargateClient, calculateFee, defaultRegistryTypes, setupFeegrantExtension } from "@cosmjs/stargate";
import type { StdFee } from "@cosmjs/stargate";
import { Comet38Client } from "@cosmjs/tendermint-rpc";
import { secp256k1 } from "@noble/curves/secp256k1.js";
import { BinaryReader, BinaryWriter } from "cosmjs-types/binary";
import { Coin } from "cosmjs-types/cosmos/base/v1beta1/coin";
import { BasicAllowance } from "cosmjs-types/cosmos/feegrant/v1beta1/feegrant";
import { MsgGrantAllowance, MsgRevokeAllowance } from "cosmjs-types/cosmos/feegrant/v1beta1/tx";
import { TxRaw } from "cosmjs-types/cosmos/tx/v1beta1/tx";
import { Any } from "cosmjs-types/google/protobuf/any";

export const PREFIX = "kptr";
export const FEE_DENOM = "ukptr";
export const DEFAULT_GAS_PRICE = "0.0025ukptr";
/** Blocks a signed transaction stays valid. After that it can never be included, so "not found" is final. */
export const VALID_BLOCKS = 40;
/** The largest player number (a hardened-free BIP-32 index). Number 0 is the game itself. */
export const MAX_PLAYER = 2 ** 31 - 1;
/** Times a transaction is signed again when the node refused it for a stale sequence number (another process used the key). */
export const SEQUENCE_RETRIES = 4;

// ---- messages of x/tokenfactory (proto/kaptra/tokenfactory/v1/tx.proto), written by hand ----

export interface MsgCreateDenom { sender: string; subdenom: string; name: string; symbol: string; description: string; uri: string; decimals: number; initialSupply: string; maxSupply: string; fixedSupply: boolean }
export interface MsgMint { sender: string; amount: Coin; mintToAddress: string }
export interface MsgBurn { sender: string; amount: Coin }

const decodeUnsupported = (): never => { throw new Error("kaptra-game does not decode this message"); };

export const MsgCreateDenomCodec = {
  typeUrl: "/kaptra.tokenfactory.v1.MsgCreateDenom",
  encode(m: MsgCreateDenom, w: BinaryWriter = BinaryWriter.create()): BinaryWriter {
    if (m.sender) w.uint32(10).string(m.sender);
    if (m.subdenom) w.uint32(18).string(m.subdenom);
    if (m.name) w.uint32(26).string(m.name);
    if (m.symbol) w.uint32(34).string(m.symbol);
    if (m.description) w.uint32(42).string(m.description);
    if (m.uri) w.uint32(50).string(m.uri);
    if (m.decimals) w.uint32(56).uint32(m.decimals);
    w.uint32(66).string(m.initialSupply || "0");
    w.uint32(74).string(m.maxSupply || "0");
    if (m.fixedSupply) w.uint32(80).bool(true);
    return w;
  },
  decode: decodeUnsupported,
  fromPartial: (o: Partial<MsgCreateDenom>): MsgCreateDenom => ({ sender: "", subdenom: "", name: "", symbol: "", description: "", uri: "", decimals: 0, initialSupply: "0", maxSupply: "0", fixedSupply: false, ...o }),
};

export const MsgMintCodec = {
  typeUrl: "/kaptra.tokenfactory.v1.MsgMint",
  encode(m: MsgMint, w: BinaryWriter = BinaryWriter.create()): BinaryWriter {
    if (m.sender) w.uint32(10).string(m.sender);
    Coin.encode(m.amount, w.uint32(18).fork()).ldelim();
    if (m.mintToAddress) w.uint32(26).string(m.mintToAddress);
    return w;
  },
  decode: decodeUnsupported,
  fromPartial: (o: Partial<MsgMint>): MsgMint => ({ sender: "", amount: { denom: "", amount: "0" }, mintToAddress: "", ...o }),
};

export const MsgBurnCodec = {
  typeUrl: "/kaptra.tokenfactory.v1.MsgBurn",
  encode(m: MsgBurn, w: BinaryWriter = BinaryWriter.create()): BinaryWriter {
    if (m.sender) w.uint32(10).string(m.sender);
    Coin.encode(m.amount, w.uint32(18).fork()).ldelim();
    return w;
  },
  decode: decodeUnsupported,
  fromPartial: (o: Partial<MsgBurn>): MsgBurn => ({ sender: "", amount: { denom: "", amount: "0" }, ...o }),
};

/** Reads `supply` and `admin` out of the answer of /kaptra.tokenfactory.v1.Query/Token. */
function decodeTokenAdmin(bytes: Uint8Array): { denom: string; admin: string } {
  const out = { denom: "", admin: "" };
  const top = new BinaryReader(bytes);
  while (top.pos < top.len) {
    const tag = top.uint32();
    if (tag >>> 3 !== 1 || (tag & 7) !== 2) { top.skipType(tag & 7); continue; }
    const view = new BinaryReader(top.bytes());               // TokenView
    while (view.pos < view.len) {
      const t = view.uint32();
      if (t >>> 3 !== 1 || (t & 7) !== 2) { view.skipType(t & 7); continue; }
      const info = new BinaryReader(view.bytes());            // DenomInfo: 1 denom, 3 admin
      while (info.pos < info.len) {
        const f = info.uint32();
        if (f >>> 3 === 1) out.denom = info.string();
        else if (f >>> 3 === 3) out.admin = info.string();
        else info.skipType(f & 7);
      }
    }
  }
  return out;
}

export function gameRegistry(): Registry {
  return new Registry([
    ...defaultRegistryTypes,
    [MsgCreateDenomCodec.typeUrl, MsgCreateDenomCodec],
    [MsgMintCodec.typeUrl, MsgMintCodec],
    [MsgBurnCodec.typeUrl, MsgBurnCodec],
  ] as any);
}

// ---- helpers ----

/** A whole positive number of the currency's smallest units, as text. */
export function units(amount: bigint | number | string): string {
  const text = typeof amount === "number" ? (Number.isSafeInteger(amount) ? String(amount) : "") : String(amount).trim();
  if (!/^[1-9]\d{0,29}$/.test(text)) throw new Error(`bad amount "${amount}": a whole number above zero is expected`);
  return text;
}

export function playerIndex(player: number): number {
  if (!Number.isInteger(player) || player < 1 || player > MAX_PLAYER) throw new Error(`bad player number "${player}": a whole number from 1 to ${MAX_PLAYER} is expected`);
  return player;
}

/** New words for a game. Keep them secret: whoever has them can mint the currency and move every player's balance. */
export function newGameMnemonic(): string {
  return Bip39.encode(Random.getBytes(32)).toString();
}

// ---- watching without the secret ----
//
// A player's key is the child number <player> of one node of the key tree (m/44'/118'/0'/0), and that last step is of the kind
// that can be made with public keys alone. So the node's PUBLIC key and chain code are enough to work out every player's
// address, and nothing can be signed with them. The watch key carries them, with the game's address and the currency's name:
// a process that has it can show wallets and balances and can not move a coin.
//
// Keep it out of public view all the same: it shows which wallets are the game's players, and together with the private key
// of any ONE player it would give away all of them. Private keys never leave the process that has the secret words.

const seedOf = async (words: string, option: string): Promise<Uint8Array> => {
  let mnemonic: EnglishMnemonic;
  // The words never reach an error's text: an error may end up in a log.
  try { mnemonic = new EnglishMnemonic(String(words).trim().replace(/\s+/g, " ")); }
  catch { throw new Error(`${option}: these are not valid secret words (12 or 24 English words are expected)`); }
  return Bip39.mnemonicToSeed(mnemonic);
};

/** The watch key of a game: "<game address>.<subdenom>.<public key and chain code of the players' node, hex>". Needs the secret words once; the result has no secret in it. */
export async function watchKeyOf(o: { mnemonic: string; playersMnemonic?: string; subdenom: string }): Promise<string> {
  const seed = await seedOf(o.mnemonic, "mnemonic"), playersSeed = o.playersMnemonic ? await seedOf(o.playersMnemonic, "playersMnemonic") : seed;
  const game = await DirectSecp256k1Wallet.fromKey(Slip10.derivePath(Slip10Curve.Secp256k1, seed, makeCosmoshubPath(0)).privkey, PREFIX);
  const node = Slip10.derivePath(Slip10Curve.Secp256k1, playersSeed, [Slip10RawIndex.hardened(44), Slip10RawIndex.hardened(118), Slip10RawIndex.hardened(0), Slip10RawIndex.normal(0)]);
  const pub = Secp256k1.compressPubkey((await Secp256k1.makeKeypair(node.privkey)).pubkey);
  return `${(await game.getAccounts())[0].address}.${o.subdenom}.${toHex(pub)}${toHex(node.chainCode)}`;
}

function parseWatchKey(key: string): { address: string; subdenom: string; pub: Uint8Array; chain: Uint8Array } {
  const [address, subdenom, hex] = String(key).trim().split(".");
  if (!address?.startsWith(PREFIX + "1") || !/^[a-z0-9]{1,44}$/.test(subdenom ?? "") || !/^[0-9a-f]{130}$/.test(hex ?? "")) throw new Error("this is not a watch key (watchKeyOf() or bank.watchKey gives one)");
  return { address, subdenom, pub: fromHex(hex.slice(0, 66)), chain: fromHex(hex.slice(66)) };
}

/** A player's address worked out of the watch key: the same address the secret words give. */
export function watchedWallet(watchKey: string, player: number): string {
  const { pub, chain } = parseWatchKey(watchKey), data = new Uint8Array(37);
  data.set(pub); new DataView(data.buffer).setUint32(33, playerIndex(player));
  const left = BigInt("0x" + toHex(new Hmac(Sha512, chain).update(data).digest().slice(0, 32)));
  const child = secp256k1.Point.BASE.multiply(left).add(secp256k1.Point.fromBytes(pub));
  return toBech32(PREFIX, ripemd160(sha256(child.toBytes(true))));
}

async function networkIdentity(comet: Comet38Client): Promise<string> {
  const chainId = (await comet.status()).nodeInfo.network;
  let first = "";
  try { first = toHex((await comet.block(1)).blockId.hash).toUpperCase(); } catch { /* a pruned node */ }
  return `${chainId}:${first}`;
}

export interface Currency {
  subdenom: string; name: string; symbol: string; decimals?: number; description?: string; uri?: string;
  /** The most that can ever exist, in the smallest units. The network refuses a mint above it. It is set when the currency is created and is a last line of defence: a bug in the game can not print more than this. Default: no limit. */
  maxSupply?: bigint | number | string;
}
export interface GameOptions {
  /** CometBFT RPC of a Kaptra node, e.g. https://rpc.kaptra.xyz */
  rpc: string;
  /** The game's secret words: the key that creates and mints the currency and pays the network fees. */
  mnemonic: string;
  /** Separate secret words for the players' wallets. Default: the game's words. With two secrets a leak of one does not give away the other. */
  playersMnemonic?: string;
  currency: Currency;
  gasPrice?: string;
  /** ukptr of network fees the game pays for one player before the allowance is renewed. Default 1 KPTR. */
  playerGasAllowance?: string;
}
export interface TxOptions {
  /** Goes into the transaction's memo; the game's own id of the operation. */
  ref?: string;
  /**
   * Called with the transaction's hash before it is sent. Save both values: `outcome(hash, lastHeight)` then tells for certain
   * what became of it, even after a crash. It is called again, with the earlier hash in `replaces`, only when the node refused
   * the earlier transaction outright for a stale sequence number: that one can never be included, the new one takes its place.
   */
  onSigned?: (hash: string, lastHeight: number, replaces?: string) => void | Promise<void>;
}
export interface Receipt { hash: string; height: number }
export type Outcome = "done" | "failed" | "pending" | "expired";

type Signer = { address: string; client: SigningStargateClient };
type Feegrant = QueryClient & ReturnType<typeof setupFeegrantExtension>;

export class GameBank {
  readonly rpc: string;
  /** The game's own address: the currency's creator and admin. */
  readonly address: string;
  /** The currency's name on chain: factory/<game address>/<subdenom>. */
  readonly denom: string;
  /** For the game's other processes: enough to show wallets and balances (WatchBank), not enough to move a coin. */
  readonly watchKey: string;
  private readonly currency: Currency;
  private readonly comet: Comet38Client;
  private readonly playersSeed: Uint8Array;
  private readonly game: Signer;
  private readonly query: Feegrant;
  private readonly gasPrice: GasPrice;
  private readonly allowance: string;
  private readonly players = new Map<number, Signer>();
  private readonly funded = new Set<string>();
  private readonly lines = new Map<string, Promise<unknown>>();

  private constructor(o: GameOptions, comet: Comet38Client, playersSeed: Uint8Array, game: Signer, watchKey: string) {
    this.watchKey = watchKey;
    this.rpc = o.rpc; this.comet = comet; this.playersSeed = playersSeed; this.game = game;
    this.address = game.address;
    this.currency = o.currency;
    this.denom = `factory/${game.address}/${o.currency.subdenom}`;
    this.query = QueryClient.withExtensions(comet, setupFeegrantExtension);
    this.gasPrice = GasPrice.fromString(o.gasPrice ?? DEFAULT_GAS_PRICE);
    this.allowance = units(o.playerGasAllowance ?? "1000000");
  }

  static async connect(o: GameOptions): Promise<GameBank> {
    if (!/^[a-z0-9]{1,44}$/.test(o.currency.subdenom)) throw new Error("currency.subdenom: lowercase letters and digits, up to 44");
    if (o.currency.maxSupply !== undefined) units(o.currency.maxSupply);
    const seed = await seedOf(o.mnemonic, "mnemonic");
    const playersSeed = o.playersMnemonic ? await seedOf(o.playersMnemonic, "playersMnemonic") : seed;
    const watchKey = await watchKeyOf({ mnemonic: o.mnemonic, playersMnemonic: o.playersMnemonic, subdenom: o.currency.subdenom });
    const comet = await Comet38Client.connect(o.rpc);
    const game = await GameBank.signer(comet, seed, 0, GasPrice.fromString(o.gasPrice ?? DEFAULT_GAS_PRICE));
    return new GameBank(o, comet, playersSeed, game, watchKey);
  }

  private static async signer(comet: Comet38Client, seed: Uint8Array, index: number, gasPrice: GasPrice): Promise<Signer> {
    const { privkey } = Slip10.derivePath(Slip10Curve.Secp256k1, seed, makeCosmoshubPath(index));
    const wallet = await DirectSecp256k1Wallet.fromKey(privkey, PREFIX);
    const [{ address }] = await wallet.getAccounts();
    const client = await SigningStargateClient.createWithSigner(comet, wallet, { registry: gameRegistry(), gasPrice });
    return { address, client };
  }

  private async player(number: number): Promise<Signer> {
    const index = playerIndex(number);
    let s = this.players.get(index);
    if (!s) { s = await GameBank.signer(this.comet, this.playersSeed, index, this.gasPrice); this.players.set(index, s); }
    return s;
  }

  /** The player's address on Kaptra. Always the same for the same number and the same words. */
  async walletOf(player: number): Promise<string> { return (await this.player(player)).address; }

  private async addressOf(who: number | string): Promise<string> { return typeof who === "number" ? this.walletOf(who) : who; }

  /** The player's (or any address's) balance of the game's currency, in its smallest units. */
  async balanceOf(who: number | string): Promise<bigint> {
    return BigInt((await this.game.client.getBalance(await this.addressOf(who), this.denom)).amount);
  }

  /** KPTR (in ukptr) the game has left to pay network fees. */
  async gas(): Promise<bigint> { return BigInt((await this.game.client.getBalance(this.address, FEE_DENOM)).amount); }

  async height(): Promise<number> { return this.game.client.getHeight(); }

  /**
   * Which network the node belongs to: "<chain id>:<hash of the first block>". A test network that was started anew keeps its
   * name and gets another first block, so the second half tells them apart. It is empty when the node no longer has block 1.
   */
  async identity(): Promise<string> { return networkIdentity(this.comet); }

  /** True when the currency exists on chain and this game is its admin. */
  async exists(): Promise<boolean> {
    const w = BinaryWriter.create(); w.uint32(10).string(this.denom);
    try {
      const res = await this.query.queryAbci("/kaptra.tokenfactory.v1.Query/Token", w.finish());
      const t = decodeTokenAdmin(res.value);
      if (t.denom && t.admin !== this.address) throw new Error(`${this.denom} exists, but its admin is ${t.admin || "nobody"}, not this game`);
      return !!t.denom;
    } catch (e: any) {
      if (/not found/i.test(String(e?.message))) return false;
      throw e;
    }
  }

  /** Creates the currency if it is not there yet (the network charges its creation fee, 100 KPTR by default). Returns its on-chain name. */
  async ready(): Promise<string> {
    if (await this.exists()) return this.denom;
    const c = this.currency;
    await this.submit(this.game, [{ typeUrl: MsgCreateDenomCodec.typeUrl, value: MsgCreateDenomCodec.fromPartial({ sender: this.address, subdenom: c.subdenom, name: c.name, symbol: c.symbol, description: c.description ?? "", uri: c.uri ?? "", decimals: c.decimals ?? 0, maxSupply: c.maxSupply === undefined ? "0" : units(c.maxSupply) }) }], { ref: "create currency" });
    return this.denom;
  }

  /** Out of the game: mints `amount` of the currency to a player (by number) or to any Kaptra address. */
  async payout(who: number | string, amount: bigint | number | string, o: TxOptions = {}): Promise<Receipt> {
    return this.payoutMany([{ to: who, amount }], o);
  }

  /** Several payouts in one transaction: one fee, one block. */
  async payoutMany(list: { to: number | string; amount: bigint | number | string }[], o: TxOptions = {}): Promise<Receipt> {
    if (!list.length) throw new Error("nothing to pay out");
    const msgs: EncodeObject[] = [];
    const fresh: string[] = [];
    for (const item of list) {
      const to = await this.addressOf(item.to);
      msgs.push({ typeUrl: MsgMintCodec.typeUrl, value: { sender: this.address, amount: { denom: this.denom, amount: units(item.amount) }, mintToAddress: to } });
      // A player's key pays no fees itself: the first payout also opens its allowance.
      if (typeof item.to === "number" && !fresh.includes(to) && !(await this.hasAllowance(to))) { fresh.push(to); msgs.push(this.grant(to)); }
    }
    const receipt = await this.submit(this.game, msgs, o);
    fresh.forEach((a) => this.funded.add(a));
    return receipt;
  }

  /** Into the game: burns `amount` of the currency from the player's wallet. Throws if the player has less. */
  async charge(player: number, amount: bigint | number | string, o: TxOptions = {}): Promise<Receipt> {
    const p = await this.player(player), value = units(amount);
    return this.asPlayer(p, [{ typeUrl: MsgBurnCodec.typeUrl, value: { sender: p.address, amount: { denom: this.denom, amount: value } } }], o);
  }

  /** The player sends the game's currency to any Kaptra address (another player, another game, an exchange). */
  async send(player: number, to: number | string, amount: bigint | number | string, o: TxOptions = {}): Promise<Receipt> {
    const p = await this.player(player), recipient = await this.addressOf(to);
    return this.asPlayer(p, [{ typeUrl: "/cosmos.bank.v1beta1.MsgSend", value: { fromAddress: p.address, toAddress: recipient, amount: [{ denom: this.denom, amount: units(amount) }] } }], o);
  }

  /**
   * What became of a transaction whose hash and last height were saved in `onSigned`:
   * done / failed (included, but refused: nothing changed) / pending / expired (never included and never will be).
   */
  async outcome(hash: string, lastHeight: number): Promise<Outcome> {
    const tx = await this.game.client.getTx(hash);
    if (tx) return tx.code === 0 ? "done" : "failed";
    return (await this.height()) > lastHeight ? "expired" : "pending";
  }

  disconnect(): void { this.comet.disconnect(); }

  // ---- inside ----

  private grant(player: string): EncodeObject {
    const allowance = Any.fromPartial({ typeUrl: "/cosmos.feegrant.v1beta1.BasicAllowance", value: BasicAllowance.encode(BasicAllowance.fromPartial({ spendLimit: [{ denom: FEE_DENOM, amount: this.allowance }] })).finish() });
    return { typeUrl: "/cosmos.feegrant.v1beta1.MsgGrantAllowance", value: MsgGrantAllowance.fromPartial({ granter: this.address, grantee: player, allowance }) };
  }

  private async hasAllowance(player: string): Promise<boolean> {
    if (this.funded.has(player)) return true;
    try { await this.query.feegrant.allowance(this.address, player); this.funded.add(player); return true; }
    catch (e: any) { if (/not found|no allowance|NotFound/i.test(String(e?.message))) return false; throw e; }
  }

  /** A player's own transaction; the game pays its fee. A spent allowance is renewed once and the transaction is tried again. */
  private async asPlayer(p: Signer, msgs: EncodeObject[], o: TxOptions): Promise<Receipt> {
    if (!(await this.game.client.getAccount(p.address))) throw new Error("this player's wallet is empty: nothing was ever paid out to it");
    if (!(await this.hasAllowance(p.address))) await this.submit(this.game, [this.grant(p.address)], { ref: "fee allowance" });
    try { return await this.submit(p, msgs, o, this.address); }
    catch (e: any) {
      if (!/fee limit exceeded|fee allowance|basic allowance|insufficient fee/i.test(String(e?.message))) throw e;
      const revoke: EncodeObject = { typeUrl: "/cosmos.feegrant.v1beta1.MsgRevokeAllowance", value: MsgRevokeAllowance.fromPartial({ granter: this.address, grantee: p.address }) };
      await this.submit(this.game, [revoke, this.grant(p.address)], { ref: "fee allowance" });
      return this.submit(p, msgs, o, this.address);
    }
  }

  /** One key signs one transaction at a time, or two would take the same sequence number. */
  private inLine<T>(key: string, job: () => Promise<T>): Promise<T> {
    const next = (this.lines.get(key) ?? Promise.resolve()).then(job, job);
    this.lines.set(key, next.catch(() => undefined));
    return next;
  }

  private async nextBlock(): Promise<void> {
    const from = await this.height();
    for (let i = 0; i < 30 && (await this.height()) <= from; i++) await new Promise((r) => setTimeout(r, 500));
  }

  private submit(by: Signer, msgs: EncodeObject[], o: TxOptions, granter?: string): Promise<Receipt> {
    const memo = o.ref ?? "";
    if (memo.length > 200) throw new Error("ref is longer than 200 characters");
    return this.inLine(by.address, async () => {
      // Another process that signs with the same key makes the node refuse this transaction for a stale sequence number. A
      // transaction refused at the door is in no block and never will be, so it is safe to sign again after the next block.
      // Nothing else is ever signed twice.
      let replaces: string | undefined;
      for (let attempt = 0; ; attempt++) {
        const again = attempt < SEQUENCE_RETRIES;
        let gas: number;
        try { gas = Math.ceil((await by.client.simulate(by.address, msgs, memo)) * 1.5); }
        catch (e: any) { if (again && /account sequence mismatch/i.test(String(e?.message))) { await this.nextBlock(); continue; } throw e; }
        const fee: StdFee = { ...calculateFee(gas, this.gasPrice), ...(granter ? { granter } : {}) };
        const lastHeight = (await this.height()) + VALID_BLOCKS;
        const bytes = TxRaw.encode(await by.client.sign(by.address, msgs, fee, memo, undefined, BigInt(lastHeight))).finish();
        const hash = toHex(sha256(bytes)).toUpperCase();
        if (o.onSigned) await o.onSigned(hash, lastHeight, replaces);
        try {
          const res = await by.client.broadcastTx(bytes);
          if (res.code !== 0) throw new Error(`Kaptra refused the transaction (code ${res.code}): ${res.rawLog ?? ""}`);
          return { hash: res.transactionHash, height: res.height };
        } catch (e: any) {
          if (!(again && e instanceof BroadcastTxError && e.codespace === "sdk" && e.code === 32)) throw e;
          replaces = hash; await this.nextBlock();
        }
      }
    });
  }
}

/**
 * The bank without the secret: for the processes of a game that take players' requests and do not sign. It reads wallets and
 * balances and asks what became of a transaction; it can not mint, burn or send.
 *
 *   const bank = await WatchBank.connect({ rpc, watchKey });      // watchKey: bank.watchKey of the process that has the words
 */
export class WatchBank {
  readonly rpc: string;
  readonly address: string;
  readonly denom: string;
  readonly watchKey: string;
  private readonly comet: Comet38Client;
  private readonly client: StargateClient;

  private constructor(rpc: string, watchKey: string, comet: Comet38Client, client: StargateClient) {
    const { address, subdenom } = parseWatchKey(watchKey);
    this.rpc = rpc; this.watchKey = watchKey; this.comet = comet; this.client = client;
    this.address = address; this.denom = `factory/${address}/${subdenom}`;
  }

  static async connect(o: { rpc: string; watchKey: string }): Promise<WatchBank> {
    parseWatchKey(o.watchKey);
    const comet = await Comet38Client.connect(o.rpc);
    return new WatchBank(o.rpc, o.watchKey, comet, await StargateClient.create(comet));
  }

  async walletOf(player: number): Promise<string> { return watchedWallet(this.watchKey, player); }
  async balanceOf(who: number | string): Promise<bigint> {
    return BigInt((await this.client.getBalance(typeof who === "number" ? watchedWallet(this.watchKey, who) : who, this.denom)).amount);
  }
  async gas(): Promise<bigint> { return BigInt((await this.client.getBalance(this.address, FEE_DENOM)).amount); }
  async height(): Promise<number> { return this.client.getHeight(); }
  async identity(): Promise<string> { return networkIdentity(this.comet); }
  async outcome(hash: string, lastHeight: number): Promise<Outcome> {
    const tx = await this.client.getTx(hash);
    if (tx) return tx.code === 0 ? "done" : "failed";
    return (await this.height()) > lastHeight ? "expired" : "pending";
  }
  async payout(): Promise<never> { throw new Error("this process only watches: it has no key to sign with"); }
  async charge(): Promise<never> { throw new Error("this process only watches: it has no key to sign with"); }
  disconnect(): void { this.comet.disconnect(); }
}
