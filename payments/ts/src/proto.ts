// Hand-written protobuf codecs for kaptra.payments.v1 (see proto/kaptra/payments/v1).
import { BinaryReader, BinaryWriter } from "cosmjs-types/binary";
import { Coin } from "cosmjs-types/cosmos/base/v1beta1/coin";

export interface MsgPayInvoice { payer: string; merchant: string; invoiceId: string; amount: Coin[]; validUntil: bigint }
export interface MsgAgentPayInvoice { agent: string; owner: string; merchant: string; invoiceId: string; amount: Coin[]; validUntil: bigint }
export interface Payment {
  merchant: string; invoiceId: string; payer: string; agent: string;
  amount: Coin[]; fee: Coin[]; height: bigint; time: bigint;
}
export interface MerchantStats { merchant: string; payments: bigint; received: Coin[]; fees: Coin[] }

type Input = BinaryReader | Uint8Array;
const reader = (i: Input) => (i instanceof BinaryReader ? i : new BinaryReader(i));
const coins = (w: BinaryWriter, field: number, cs: Coin[]) => cs.forEach((c) => Coin.encode(c, w.uint32((field << 3) | 2).fork()).ldelim());
const str = (w: BinaryWriter, field: number, s: string) => { if (s) w.uint32((field << 3) | 2).string(s); };
const i64 = (w: BinaryWriter, field: number, v: bigint) => { if (v) w.uint32(field << 3).int64(v); };
const big = (r: BinaryReader) => BigInt(r.int64().toString());

function decodeFields<T>(input: Input, length: number | undefined, init: T, f: (m: T, field: number, r: BinaryReader) => boolean): T {
  const r = reader(input);
  const end = length === undefined ? r.len : r.pos + length;
  while (r.pos < end) {
    const tag = r.uint32();
    if (!f(init, tag >>> 3, r)) r.skipType(tag & 7);
  }
  return init;
}

const emptyPay = (): MsgPayInvoice => ({ payer: "", merchant: "", invoiceId: "", amount: [], validUntil: 0n });
export const MsgPayInvoiceCodec = {
  typeUrl: "/kaptra.payments.v1.MsgPayInvoice",
  encode(m: MsgPayInvoice, w = BinaryWriter.create()) {
    str(w, 1, m.payer); str(w, 2, m.merchant); str(w, 3, m.invoiceId); coins(w, 4, m.amount); i64(w, 5, m.validUntil);
    return w;
  },
  decode: (i: Input, l?: number): MsgPayInvoice => decodeFields(i, l, emptyPay(), (m, f, r) => {
    switch (f) {
      case 1: m.payer = r.string(); return true;
      case 2: m.merchant = r.string(); return true;
      case 3: m.invoiceId = r.string(); return true;
      case 4: m.amount.push(Coin.decode(r, r.uint32())); return true;
      case 5: m.validUntil = big(r); return true;
    }
    return false;
  }),
  fromPartial: (o: Partial<MsgPayInvoice>): MsgPayInvoice => ({ ...emptyPay(), ...o }),
};

const emptyAgentPay = (): MsgAgentPayInvoice => ({ agent: "", owner: "", merchant: "", invoiceId: "", amount: [], validUntil: 0n });
export const MsgAgentPayInvoiceCodec = {
  typeUrl: "/kaptra.payments.v1.MsgAgentPayInvoice",
  encode(m: MsgAgentPayInvoice, w = BinaryWriter.create()) {
    str(w, 1, m.agent); str(w, 2, m.owner); str(w, 3, m.merchant); str(w, 4, m.invoiceId); coins(w, 5, m.amount); i64(w, 6, m.validUntil);
    return w;
  },
  decode: (i: Input, l?: number): MsgAgentPayInvoice => decodeFields(i, l, emptyAgentPay(), (m, f, r) => {
    switch (f) {
      case 1: m.agent = r.string(); return true;
      case 2: m.owner = r.string(); return true;
      case 3: m.merchant = r.string(); return true;
      case 4: m.invoiceId = r.string(); return true;
      case 5: m.amount.push(Coin.decode(r, r.uint32())); return true;
      case 6: m.validUntil = big(r); return true;
    }
    return false;
  }),
  fromPartial: (o: Partial<MsgAgentPayInvoice>): MsgAgentPayInvoice => ({ ...emptyAgentPay(), ...o }),
};

export function encodeQueryPayment(merchant: string, invoiceId: string): Uint8Array {
  const w = BinaryWriter.create(); str(w, 1, merchant); str(w, 2, invoiceId); return w.finish();
}
export function encodeQueryMerchant(merchant: string): Uint8Array {
  const w = BinaryWriter.create(); str(w, 1, merchant); return w.finish();
}
const emptyPayment = (): Payment => ({ merchant: "", invoiceId: "", payer: "", agent: "", amount: [], fee: [], height: 0n, time: 0n });
function decodePayment(i: Input, l?: number): Payment {
  return decodeFields(i, l, emptyPayment(), (m, f, r) => {
    switch (f) {
      case 1: m.merchant = r.string(); return true;
      case 2: m.invoiceId = r.string(); return true;
      case 3: m.payer = r.string(); return true;
      case 4: m.agent = r.string(); return true;
      case 5: m.amount.push(Coin.decode(r, r.uint32())); return true;
      case 6: m.fee.push(Coin.decode(r, r.uint32())); return true;
      case 7: m.height = big(r); return true;
      case 8: m.time = big(r); return true;
    }
    return false;
  });
}
/** QueryPaymentResponse { payment = 1 } */
export const decodeQueryPayment = (b: Uint8Array): Payment =>
  decodeFields(b, undefined, { p: emptyPayment() }, (m, f, r) => (f === 1 ? ((m.p = decodePayment(r, r.uint32())), true) : false)).p;

/** QueryMerchantStatsResponse { stats = 1 } */
export const decodeQueryMerchantStats = (b: Uint8Array): MerchantStats =>
  decodeFields(b, undefined, { s: { merchant: "", payments: 0n, received: [], fees: [] } as MerchantStats }, (m, f, r) => {
    if (f !== 1) return false;
    m.s = decodeFields(r, r.uint32(), m.s, (s, g, rr) => {
      switch (g) {
        case 1: s.merchant = rr.string(); return true;
        case 2: s.payments = BigInt(rr.uint64().toString()); return true;
        case 3: s.received.push(Coin.decode(rr, rr.uint32())); return true;
        case 4: s.fees.push(Coin.decode(rr, rr.uint32())); return true;
      }
      return false;
    });
    return true;
  }).s;

/** QueryParamsResponse { params = 1 { fee_bps = 1 } } */
export const decodeQueryParams = (b: Uint8Array): { feeBps: number } =>
  decodeFields(b, undefined, { feeBps: 0 }, (m, f, r) => {
    if (f !== 1) return false;
    decodeFields(r, r.uint32(), m, (p, g, rr) => (g === 1 ? ((p.feeBps = rr.uint32()), true) : false));
    return true;
  });
