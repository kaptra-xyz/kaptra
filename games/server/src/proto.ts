// Hand-written protobuf codecs for the kaptra.tokenfactory.v1 messages the game server sends
// (see proto/kaptra/tokenfactory/v1/tx.proto).
import { BinaryReader, BinaryWriter } from "cosmjs-types/binary";
import { Coin } from "cosmjs-types/cosmos/base/v1beta1/coin";

type Input = BinaryReader | Uint8Array;
const reader = (i: Input) => (i instanceof BinaryReader ? i : new BinaryReader(i));

export interface MsgCreateDenom {
  sender: string; subdenom: string; name: string; symbol: string; description: string; uri: string;
  decimals: number; initialSupply: string; maxSupply: string; fixedSupply: boolean;
}
const emptyCreate = (): MsgCreateDenom => ({ sender: "", subdenom: "", name: "", symbol: "", description: "", uri: "", decimals: 0, initialSupply: "0", maxSupply: "0", fixedSupply: false });

export const MsgCreateDenomCodec = {
  typeUrl: "/kaptra.tokenfactory.v1.MsgCreateDenom",
  encode(m: MsgCreateDenom, w = BinaryWriter.create()) {
    if (m.sender) w.uint32(10).string(m.sender);
    if (m.subdenom) w.uint32(18).string(m.subdenom);
    if (m.name) w.uint32(26).string(m.name);
    if (m.symbol) w.uint32(34).string(m.symbol);
    if (m.description) w.uint32(42).string(m.description);
    if (m.uri) w.uint32(50).string(m.uri);
    if (m.decimals) w.uint32(56).uint32(m.decimals);
    w.uint32(66).string(m.initialSupply || "0"); // math.Int is never omitted
    w.uint32(74).string(m.maxSupply || "0");
    if (m.fixedSupply) w.uint32(80).bool(true);
    return w;
  },
  decode(i: Input, length?: number): MsgCreateDenom {
    const r = reader(i); const end = length === undefined ? r.len : r.pos + length;
    const m = emptyCreate();
    while (r.pos < end) {
      const t = r.uint32();
      switch (t >>> 3) {
        case 1: m.sender = r.string(); break;
        case 2: m.subdenom = r.string(); break;
        case 3: m.name = r.string(); break;
        case 4: m.symbol = r.string(); break;
        case 5: m.description = r.string(); break;
        case 6: m.uri = r.string(); break;
        case 7: m.decimals = r.uint32(); break;
        case 8: m.initialSupply = r.string(); break;
        case 9: m.maxSupply = r.string(); break;
        case 10: m.fixedSupply = r.bool(); break;
        default: r.skipType(t & 7);
      }
    }
    return m;
  },
  fromPartial: (o: Partial<MsgCreateDenom>): MsgCreateDenom => ({ ...emptyCreate(), ...o }),
};

export interface MsgMint { sender: string; amount: Coin; mintToAddress: string }
export const MsgMintCodec = {
  typeUrl: "/kaptra.tokenfactory.v1.MsgMint",
  encode(m: MsgMint, w = BinaryWriter.create()) {
    if (m.sender) w.uint32(10).string(m.sender);
    Coin.encode(m.amount, w.uint32(18).fork()).ldelim();
    if (m.mintToAddress) w.uint32(26).string(m.mintToAddress);
    return w;
  },
  decode(i: Input, length?: number): MsgMint {
    const r = reader(i); const end = length === undefined ? r.len : r.pos + length;
    const m: MsgMint = { sender: "", amount: { denom: "", amount: "0" }, mintToAddress: "" };
    while (r.pos < end) {
      const t = r.uint32();
      switch (t >>> 3) {
        case 1: m.sender = r.string(); break;
        case 2: m.amount = Coin.decode(r, r.uint32()); break;
        case 3: m.mintToAddress = r.string(); break;
        default: r.skipType(t & 7);
      }
    }
    return m;
  },
  fromPartial: (o: Partial<MsgMint>): MsgMint => ({ sender: "", amount: { denom: "", amount: "0" }, mintToAddress: "", ...o }),
};
