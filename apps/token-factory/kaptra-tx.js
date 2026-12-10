// Minimal, dependency-free transaction builder for Kaptra token factory
// messages: protobuf encoding, REST queries, simulate and broadcast.
// Works in the browser (with Keplr signDirect) and in Node 18+ (tests).

// ---------------------------------------------------------------- protobuf

const te = new TextEncoder();

function varint(n) {
  let v = BigInt(n);
  const out = [];
  while (v > 127n) { out.push(Number(v & 127n) | 128); v >>= 7n; }
  out.push(Number(v));
  return out;
}
function concat(parts) {
  const len = parts.reduce((s, p) => s + p.length, 0);
  const out = new Uint8Array(len);
  let o = 0;
  for (const p of parts) { out.set(p, o); o += p.length; }
  return out;
}
// Each field helper returns bytes; empty / zero values are omitted (proto3).
const tag = (field, wire) => varint((field << 3) | wire);
export function fStr(field, s) {
  if (s === undefined || s === null || s === '') return new Uint8Array();
  return fBytes(field, te.encode(String(s)));
}
export function fBytes(field, b) {
  if (!b || b.length === 0) return new Uint8Array();
  return concat([Uint8Array.from(tag(field, 2)), Uint8Array.from(varint(b.length)), b]);
}
export function fMsg(field, b) { // embedded message, written even when empty
  return concat([Uint8Array.from(tag(field, 2)), Uint8Array.from(varint(b.length)), b]);
}
export function fUint(field, n) {
  if (!n || BigInt(n) === 0n) return new Uint8Array();
  return Uint8Array.from([...tag(field, 0), ...varint(n)]);
}
export function fBool(field, v) { return v ? Uint8Array.from([...tag(field, 0), 1]) : new Uint8Array(); }
const msg = (...fields) => concat(fields);

const coin = (denom, amount) => msg(fStr(1, denom), fStr(2, String(amount)));
const any = (typeUrl, value) => msg(fStr(1, typeUrl), fBytes(2, value));

// ---------------------------------------------------------------- messages

const P = '/kaptra.tokenfactory.v1.';

export const Msgs = {
  createDenom: (m) => any(P + 'MsgCreateDenom', msg(
    fStr(1, m.sender), fStr(2, m.subdenom), fStr(3, m.name), fStr(4, m.symbol),
    fStr(5, m.description), fStr(6, m.uri), fUint(7, m.decimals),
    fStr(8, String(m.initialSupply ?? '0')), fStr(9, String(m.maxSupply ?? '0')),
    fBool(10, m.fixedSupply), fStr(11, m.feeDenom))),
  mint: (m) => any(P + 'MsgMint', msg(fStr(1, m.sender), fMsg(2, coin(m.denom, m.amount)), fStr(3, m.mintTo))),
  burn: (m) => any(P + 'MsgBurn', msg(fStr(1, m.sender), fMsg(2, coin(m.denom, m.amount)))),
  disableMinting: (m) => any(P + 'MsgDisableMinting', msg(fStr(1, m.sender), fStr(2, m.denom))),
  changeAdmin: (m) => any(P + 'MsgChangeAdmin', msg(fStr(1, m.sender), fStr(2, m.denom), fStr(3, m.newAdmin))),
};

const L = '/kaptra.launchpad.v1.';

export const LaunchpadMsgs = {
  launch: (m) => any(L + 'MsgLaunch', msg(
    fStr(1, m.creator), fStr(2, m.subdenom), fStr(3, m.name), fStr(4, m.symbol),
    fStr(5, m.description), fStr(6, m.uri), fStr(7, m.quoteDenom), fStr(8, String(m.initialBuy ?? '0')),
    // v6-launch-supply: own total supply (base units) and the creator's share
    // (cosmos Dec on the wire = integer scaled by 10^18); empty = default / none
    fStr(9, m.totalSupply), fStr(10, m.creatorShare))),
  buy: (m) => any(L + 'MsgBuy', msg(
    fStr(1, m.buyer), fStr(2, m.denom), fStr(3, String(m.quoteAmount)), fStr(4, String(m.minTokensOut ?? '0')))),
  sell: (m) => any(L + 'MsgSell', msg(
    fStr(1, m.seller), fStr(2, m.denom), fStr(3, String(m.tokenAmount)), fStr(4, String(m.minQuoteOut ?? '0')))),
};

// ---------------------------------------------------------------- launchpad curve (mirror of x/launchpad/types/curve.go)

const DEC = 10n ** 18n;
const ceilDiv = (a, b) => (a + b - 1n) / b;
const decToFrac = (s) => { // "0.010000000000000000" -> numerator over 1e18
  const [i, f = ''] = String(s).split('.');
  return BigInt(i) * DEC + BigInt((f + '0'.repeat(18)).slice(0, 18));
};
const feeOf = (amount, fee) => ceilDiv(amount * decToFrac(fee), DEC);

export function curveState(l) {
  const vq = BigInt(l.virtual_quote), vt = BigInt(l.virtual_tokens);
  const q = BigInt(l.quote_reserve || 0), s = BigInt(l.tokens_sold || 0), c = BigInt(l.curve_supply);
  return { vq, vt, q, s, c, k: vq * vt, x: vq + q, y: vt - s, remaining: c - s };
}

// curveBuy(launch, gross, fee) -> { tokensOut, refund } (BigInt)
export function curveBuy(l, gross, fee) {
  const st = curveState(l);
  gross = BigInt(gross);
  if (gross <= 0n || st.remaining <= 0n) return { tokensOut: 0n, refund: gross };
  const net = gross - feeOf(gross, fee);
  if (net <= 0n) return { tokensOut: 0n, refund: gross };
  let out = st.y - ceilDiv(st.k, st.x + net);
  if (out > st.remaining) {
    out = st.remaining;
    const needNet = ceilDiv(st.k, st.y - out) - st.x;
    const oneMinus = DEC - decToFrac(fee);
    let used = ceilDiv(needNet * DEC, oneMinus);
    if (used > gross) used = gross;
    return { tokensOut: out, refund: gross - used };
  }
  return { tokensOut: out > 0n ? out : 0n, refund: 0n };
}

// curveSell(launch, tokens, fee) -> quote out after fee (BigInt)
export function curveSell(l, tokens, fee) {
  const st = curveState(l);
  tokens = BigInt(tokens);
  if (tokens <= 0n || tokens > st.s) return 0n;
  let gross = st.x - ceilDiv(st.k, st.y + tokens);
  if (gross > st.q) gross = st.q;
  if (gross <= 0n) return 0n;
  const out = gross - feeOf(gross, fee);
  return out > 0n ? out : 0n;
}

// ---------------------------------------------------------------- order book

// decProto("0.105") -> "105000000000000000": a cosmos LegacyDec on the wire is
// the integer value * 10^18 as a string.
export function decProto(display) {
  const s = String(display).trim();
  if (!/^\d+(\.\d+)?$/.test(s)) throw new Error('Неверное число: ' + display);
  const [int, frac = ''] = s.split('.');
  return (BigInt(int) * 10n ** 18n + BigInt((frac + '0'.repeat(18)).slice(0, 18) || '0')).toString();
}

const OB = '/kaptra.orderbook.v1.';
export const Side = { BUY: 1, SELL: 2 };
export const TimeInForce = { GTC: 0, IOC: 1, POST_ONLY: 2 };

export const OrderbookMsgs = {
  // price: quote base units per base unit, as a decimal string (raw, not display)
  place: (m) => any(OB + 'MsgPlaceOrder', msg(
    fStr(1, m.owner), fStr(2, m.base), fStr(3, m.quote), fUint(4, m.side),
    fStr(5, decProto(m.price)), fStr(6, String(m.quantity)), fUint(7, m.timeInForce || 0))),
  cancel: (m) => any(OB + 'MsgCancelOrders', msg(
    fStr(1, m.owner),
    (m.ids || []).length ? fBytes(2, Uint8Array.from((m.ids || []).flatMap((id) => varint(id)))) : new Uint8Array(),
    fBool(3, m.all), fStr(4, m.base), fStr(5, m.quote))),
  // stop order: a sell fires when the last price falls to trigger, a buy when it rises to it;
  // then it becomes an order at limit (raw prices, like place)
  stop: (m) => any(OB + 'MsgPlaceStopOrder', msg(
    fStr(1, m.owner), fStr(2, m.base), fStr(3, m.quote), fUint(4, m.side),
    fStr(5, decProto(m.trigger)), fStr(6, decProto(m.limit)), fStr(7, String(m.quantity)), fUint(8, m.timeInForce || 0))),
  cancelStop: (m) => any(OB + 'MsgCancelStopOrders', msg(
    fStr(1, m.owner),
    (m.ids || []).length ? fBytes(2, Uint8Array.from((m.ids || []).flatMap((id) => varint(id)))) : new Uint8Array(),
    fBool(3, m.all), fStr(4, m.base), fStr(5, m.quote))),
};

// ---------------------------------------------------------------- tx

export function txBody(anyMsgs, memo = '') {
  return msg(...anyMsgs.map((a) => fMsg(1, a)), fStr(2, memo));
}

export function authInfo({ pubKey, sequence, feeAmount, feeDenom, gasLimit }) {
  const pk = any('/cosmos.crypto.secp256k1.PubKey', fBytes(1, pubKey));
  const modeInfo = fMsg(2, fMsg(1, fUint(1, 1))); // single { mode: SIGN_MODE_DIRECT }
  const signerInfo = msg(fMsg(1, pk), modeInfo, fUint(3, sequence));
  const fee = msg(fMsg(1, coin(feeDenom, feeAmount)), fUint(2, gasLimit));
  return msg(fMsg(1, signerInfo), fMsg(2, fee));
}

export function signDoc({ bodyBytes, authInfoBytes, chainId, accountNumber }) {
  return msg(fBytes(1, bodyBytes), fBytes(2, authInfoBytes), fStr(3, chainId), fUint(4, accountNumber));
}

export function txRaw({ bodyBytes, authInfoBytes, signature }) {
  // signature is always written, even when empty (needed for simulation)
  return msg(fBytes(1, bodyBytes), fBytes(2, authInfoBytes), fMsg(3, signature || new Uint8Array()));
}

export const toB64 = (b) => btoa(String.fromCharCode(...b));
export const fromB64 = (s) => Uint8Array.from(atob(s), (c) => c.charCodeAt(0));

// ---------------------------------------------------------------- REST

// shown when a wallet has never received coins; kaptra-ui.js adds a faucet link to it
export const NO_ACCOUNT = 'На этом адресе ещё нет монет. Возьмите бесплатные тестовые KPTR и USDC в кране.';

export class Client {
  constructor(rest) { this.rest = rest.replace(/\/$/, ''); }

  async get(path) {
    const r = await fetch(this.rest + path);
    const j = await r.json().catch(() => ({}));
    if (!r.ok) throw new Error(j.message || `HTTP ${r.status}`);
    return j;
  }
  async post(path, body) {
    const r = await fetch(this.rest + path, {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body),
    });
    const j = await r.json().catch(() => ({}));
    if (!r.ok) throw new Error(cleanError(j.message || `HTTP ${r.status}`));
    return j;
  }

  params() { return this.get('/kaptra/tokenfactory/v1/params').then((j) => j.params); }
  // What creating a token costs now: { options: [coin], usd_fee, kptr_market_price }.
  // A chain before v9-usd-fee has no such query: the fixed KPTR fee from params.
  async creationFee() {
    try { return await this.get('/kaptra/tokenfactory/v1/creation_fee'); }
    catch (e) {
      const p = await this.params();
      return { options: p.denom_creation_fee || [], usd_fee: '0', kptr_market_price: false, legacy: true };
    }
  }
  stopOrders(owner) {
    return this.get('/kaptra/orderbook/v1/stop_orders?owner=' + encodeURIComponent(owner)).then((j) => j.stop_orders || []);
  }
  token(denomOrSymbol) {
    return this.get('/kaptra/tokenfactory/v1/token?denom=' + encodeURIComponent(denomOrSymbol)).then((j) => j.token);
  }
  launchpadParams() { return this.get('/kaptra/launchpad/v1/params').then((j) => j.params); }
  launch(denomOrSymbol) {
    return this.get('/kaptra/launchpad/v1/launch?denom=' + encodeURIComponent(denomOrSymbol)).then((j) => j.launch);
  }
  launches({ status = '', offset = 0, limit = 50 } = {}) {
    return this.get('/kaptra/launchpad/v1/launches?' + new URLSearchParams({ status, offset, limit }));
  }
  launchpadStats() { return this.get('/kaptra/launchpad/v1/stats'); }
  tokens({ creator = '', offset = 0, limit = 50 } = {}) {
    const q = new URLSearchParams({ creator, offset, limit });
    return this.get('/kaptra/tokenfactory/v1/tokens?' + q);
  }
  balance(addr, denom) {
    return this.get(`/cosmos/bank/v1beta1/balances/${addr}/by_denom?denom=${encodeURIComponent(denom)}`)
      .then((j) => j.balance?.amount || '0');
  }
  async account(addr) {
    // a new address exists on chain only after it first receives coins
    const j = await this.get('/cosmos/auth/v1beta1/accounts/' + addr).catch((e) => {
      if (/not found/i.test(e.message)) throw new Error(NO_ACCOUNT);
      throw e;
    });
    const a = j.account.base_account || j.account;
    return { accountNumber: a.account_number || '0', sequence: a.sequence || '0' };
  }
  async simulate(txBytes) {
    const j = await this.post('/cosmos/tx/v1beta1/simulate', { tx_bytes: toB64(txBytes) });
    return Number(j.gas_info.gas_used);
  }
  async broadcast(txBytes) {
    const j = await this.post('/cosmos/tx/v1beta1/txs', { tx_bytes: toB64(txBytes), mode: 'BROADCAST_MODE_SYNC' });
    const res = j.tx_response;
    if (res.code !== 0) throw new Error(cleanError(res.raw_log));
    return res.txhash;
  }
  async waitTx(hash, timeoutMs = 30000) {
    const until = Date.now() + timeoutMs;
    while (Date.now() < until) {
      try {
        const j = await this.get('/cosmos/tx/v1beta1/txs/' + hash);
        const res = j.tx_response;
        if (res.code !== 0) throw new Error(cleanError(res.raw_log));
        return res;
      } catch (e) {
        if (!/not found|HTTP 404|HTTP 400/i.test(e.message)) throw e;
      }
      await new Promise((r) => setTimeout(r, 1000));
    }
    throw new Error('Транзакция не попала в блок за 30 секунд: ' + hash);
  }
}

export function cleanError(s) {
  return String(s).replace(/^.*message index: \d+: /, '').replace(/ \[cosmos\/cosmos-sdk.*$/, '').replace(/: unknown request$/, '');
}

// ---------------------------------------------------------------- send

// sendTx builds, simulates, signs and broadcasts a tx.
// signer: { address, pubKey (Uint8Array), signDirect(signDoc) -> {bodyBytes, authInfoBytes, signature} }
export async function sendTx(client, chain, signer, anyMsgs, memo = '') {
  const { accountNumber, sequence } = await client.account(signer.address);
  const bodyBytes = txBody(anyMsgs, memo);
  const simAuth = authInfo({ pubKey: signer.pubKey, sequence, feeAmount: '0', feeDenom: chain.feeDenom, gasLimit: 0 });
  const gasUsed = await client.simulate(txRaw({ bodyBytes, authInfoBytes: simAuth }));
  const gasLimit = Math.ceil(gasUsed * 1.4) + 10000;
  const feeAmount = Math.ceil(gasLimit * chain.gasPrice).toString();
  const authInfoBytes = authInfo({ pubKey: signer.pubKey, sequence, feeAmount, feeDenom: chain.feeDenom, gasLimit });
  const signed = await signer.signDirect({ bodyBytes, authInfoBytes, chainId: chain.chainId, accountNumber });
  const hash = await client.broadcast(txRaw(signed));
  return client.waitTx(hash);
}

// ---------------------------------------------------------------- amounts

// toBase("1.5", 6) -> "1500000"; exact decimal math with BigInt.
export function toBase(display, decimals) {
  const s = String(display).trim().replace(/[\s_]/g, '').replace(',', '.');
  if (!/^\d+(\.\d+)?$/.test(s)) throw new Error('Неверное число: ' + display);
  const [int, frac = ''] = s.split('.');
  if (frac.length > decimals) throw new Error(`Не больше ${decimals} знаков после точки`);
  return (BigInt(int) * 10n ** BigInt(decimals) + BigInt((frac + '0'.repeat(decimals)).slice(0, decimals) || '0')).toString();
}

// fromBase("1500000", 6) -> "1.5"
export function fromBase(base, decimals) {
  const v = BigInt(base || 0);
  if (!decimals) return v.toLocaleString(document.documentElement.lang);
  const d = 10n ** BigInt(decimals);
  const int = (v / d).toLocaleString(document.documentElement.lang);
  const frac = (v % d).toString().padStart(decimals, '0').replace(/0+$/, '');
  return frac ? `${int},${frac}` : int;
}
