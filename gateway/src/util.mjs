// Small helpers without dependencies: bech32 check, USDC amounts, JSON store.
import fs from 'node:fs';
import path from 'node:path';

const CHARSET = 'qpzry9x8gf2tvdw0s3jn54khce6mua7l';
function polymod(values) {
  const GEN = [0x3b6a57b2, 0x26508e6d, 0x1ea119fa, 0x3d4233dd, 0x2a1462b3];
  let chk = 1;
  for (const v of values) {
    const b = chk >> 25;
    chk = ((chk & 0x1ffffff) << 5) ^ v;
    for (let i = 0; i < 5; i++) if ((b >> i) & 1) chk ^= GEN[i];
  }
  return chk;
}
const hrpExpand = (hrp) => [...[...hrp].map((c) => c.charCodeAt(0) >> 5), 0, ...[...hrp].map((c) => c.charCodeAt(0) & 31)];

// isAddress checks a bech32 account address with the given prefix (20 or 32 bytes).
export function isAddress(addr, prefix = 'kptr') {
  if (typeof addr !== 'string' || addr.length > 90 || addr !== addr.toLowerCase()) return false;
  const pos = addr.lastIndexOf('1');
  if (pos < 1 || addr.slice(0, pos) !== prefix) return false;
  const data = [...addr.slice(pos + 1)].map((c) => CHARSET.indexOf(c));
  if (data.length < 7 || data.includes(-1)) return false;
  if (polymod([...hrpExpand(prefix), ...data]) !== 1) return false;
  const bits = (data.length - 6) * 5;
  const bytes = Math.floor(bits / 8);
  return bytes === 20 || bytes === 32;
}

export const isEvmAddress = (a) => typeof a === 'string' && /^0x[0-9a-fA-F]{40}$/.test(a);

// toMicro("25.5") -> 25500000n; USDC has 6 decimals on Base and on Kaptra.
export function toMicro(s) {
  const t = String(s ?? '').trim();
  if (!/^\d+(\.\d{1,6})?$/.test(t)) throw new Error('bad amount: ' + s);
  const [i, f = ''] = t.split('.');
  return BigInt(i) * 1_000_000n + BigInt((f + '000000').slice(0, 6));
}
export function fromMicro(v) {
  const n = BigInt(v);
  const f = (n % 1_000_000n).toString().padStart(6, '0').replace(/0+$/, '');
  return (n / 1_000_000n).toString() + (f ? '.' + f : '');
}

// Store keeps the gateway's own bookkeeping (orders, payouts) in one JSON
// file, written atomically. The chain keeps the authoritative books; this file
// only remembers what the service is in the middle of.
export class Store {
  constructor(file) {
    this.file = file;
    this.data = { orders: {}, payouts: {} };
    if (file && fs.existsSync(file)) this.data = { ...this.data, ...JSON.parse(fs.readFileSync(file, 'utf8')) };
  }
  save() {
    if (!this.file) return;
    fs.mkdirSync(path.dirname(this.file), { recursive: true });
    const tmp = this.file + '.tmp';
    fs.writeFileSync(tmp, JSON.stringify(this.data, null, 1), { mode: 0o600 });
    fs.renameSync(tmp, this.file);
  }
  order(id) { return this.data.orders[id]; }
  putOrder(o) { this.data.orders[o.id] = { ...this.data.orders[o.id], ...o, updated: Date.now() }; this.save(); return this.data.orders[o.id]; }
  orders(filter = () => true) { return Object.values(this.data.orders).filter(filter); }
  payout(id) { return this.data.payouts[id]; }
  putPayout(p) { this.data.payouts[p.id] = { ...this.data.payouts[p.id], ...p, updated: Date.now() }; this.save(); return this.data.payouts[p.id]; }
}

// serial runs async jobs one after another (one account sequence on Kaptra,
// one nonce on Base).
export function serial() {
  let tail = Promise.resolve();
  return (fn) => {
    const run = tail.then(fn, fn);
    tail = run.catch(() => {});
    return run;
  };
}
