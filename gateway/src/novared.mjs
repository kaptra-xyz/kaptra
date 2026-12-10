// Client for our own payment node (NovaRed gateway API v1): deposit addresses
// in USDT TRC20, Solana (SOL/USDT/USDC) and USDT BEP20, balances, payouts, and
// the signed callbacks it sends about deposits and payouts.
//
// Every request is a POST with a JSON body and three headers:
//   X-Api-Key, X-Timestamp (unix seconds), X-Signature =
//   hex HMAC-SHA256(secret, timestamp + "\n" + "POST" + "\n" + path + "\n" + body)
// Callbacks carry X-Signature = hex HMAC-SHA256(secret, raw body) and X-Event-Id.
import crypto from 'node:crypto';

export const NETWORKS = { trc20: ['USDT'], sol: ['SOL', 'USDT', 'USDC'], bep20: ['USDT'], polygon: ['USDT'], erc20: ['USDT'] };
const ID_RE = /^[A-Za-z0-9_.:@#/-]{1,100}$/;

export class NovaRedError extends Error {
  constructor(status, body) {
    super(`${status} ${body?.error || 'error'}${body?.message ? ': ' + body.message : ''}`);
    this.status = status;
    this.code = body?.error;
    this.body = body;
  }
}

export function sign(secret, ts, path, body) {
  return crypto.createHmac('sha256', secret).update(`${ts}\nPOST\n${path}\n${body}`).digest('hex');
}

// verifyCallback checks a callback by its raw body; returns the parsed event or throws.
export function verifyCallback(raw, signature, secret) {
  if (!secret) throw new Error('callback secret not configured');
  const want = crypto.createHmac('sha256', secret).update(raw).digest();
  let got;
  try { got = Buffer.from(String(signature || ''), 'hex'); } catch { got = Buffer.alloc(0); }
  if (got.length !== want.length || !crypto.timingSafeEqual(got, want)) throw new Error('signature mismatch');
  const ev = JSON.parse(raw.toString('utf8'));
  if (!ev || typeof ev !== 'object' || !ev.event_id || !ev.event) throw new Error('not a gateway event');
  return ev;
}

export class NovaRed {
  constructor({ url = '', key, secret, fetchFn = fetch, timeout = 30000, now = () => Date.now() } = {}) {
    this.url = String(url).replace(/\/+$/, '');
    Object.assign(this, { key, secret, fetchFn, timeout, now });
  }
  get configured() { return Boolean(this.url && this.key && this.secret); }

  async call(path, data = {}) {
    if (!this.configured) throw new Error('payment node URL, key and secret are not set');
    const p = '/api/v1/' + path.replace(/^\/+|\/+$/g, '');
    const body = JSON.stringify(data);
    const ts = String(Math.floor(this.now() / 1000));
    const res = await this.fetchFn(this.url + p, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Api-Key': this.key, 'X-Timestamp': ts, 'X-Signature': sign(this.secret, ts, p, body) },
      body,
      signal: AbortSignal.timeout(this.timeout),
    });
    const text = await res.text();
    let j;
    try { j = JSON.parse(text); } catch { throw new NovaRedError(res.status, { error: 'bad_response', message: text.slice(0, 200) || res.statusText }); }
    if (!res.ok || j.ok === false) throw new NovaRedError(res.status, j);
    return j;
  }

  async balance() { return (await this.call('balance', {})).balances; }

  // depositAddress({ network, account_id }) -> permanent address of the account;
  // ({ network, request_id }) -> a fresh address for one order.
  depositAddress({ network, account_id, request_id }) {
    if (!NETWORKS[network]) throw new Error(`network must be one of ${Object.keys(NETWORKS).join(', ')}`);
    if (!account_id && !request_id) throw new Error('account_id or request_id is required');
    for (const v of [account_id, request_id]) if (v != null && !ID_RE.test(v)) throw new Error('bad id: ' + v);
    const body = { network };
    if (account_id) body.account_id = account_id;
    if (request_id) body.request_id = request_id;
    return this.call('deposit/address', body);
  }

  // withdraw pays out for real, without a human in between: callers decide limits.
  // Repeating the same request_id with the same fields is safe (no second payout).
  async withdraw({ request_id, network, asset, address, amount }) {
    if (!NETWORKS[network]?.includes(asset)) throw new Error(`${asset} is not paid out on ${network}`);
    if (!ID_RE.test(request_id || '')) throw new Error('bad request_id');
    if (!/^\d+(\.\d{1,8})?$/.test(String(amount)) || Number(amount) <= 0) throw new Error('bad amount: ' + amount);
    if (!address) throw new Error('address is required');
    return (await this.call('withdraw', { request_id, network, asset, address, amount: String(amount) }));
  }
  async withdrawStatus(request_id) { return (await this.call('withdraw/status', { request_id })).withdrawal; }
}

// Bookkeeping of received callbacks inside the gateway's JSON store: each
// event_id once. Returns { duplicate, event }.
export function recordEvent(store, ev) {
  store.data.nodeEvents ||= {};
  if (store.data.nodeEvents[ev.event_id]) return { duplicate: true, event: store.data.nodeEvents[ev.event_id] };
  const keep = {
    event: ev.event, event_id: ev.event_id, network: ev.network, asset: ev.asset, address: ev.address,
    account_id: ev.account_id ?? null, request_id: ev.request_id ?? null, amount: ev.amount, fee: ev.fee,
    credited: ev.credited ?? null, status: ev.status ?? null, txid: ev.txid ?? null, received: Date.now(),
  };
  store.data.nodeEvents[ev.event_id] = keep;
  store.save();
  return { duplicate: false, event: keep };
}
