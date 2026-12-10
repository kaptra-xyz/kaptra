// Stripe over plain HTTPS: Crypto Onramp sessions, test-mode Checkout and
// webhook signatures. No SDK: the onramp API is only in preview SDK builds.
import crypto from 'node:crypto';

function form(obj, prefix = '', out = []) {
  for (const [k, v] of Object.entries(obj)) {
    if (v === undefined || v === null) continue;
    const key = prefix ? `${prefix}[${k}]` : k;
    if (Array.isArray(v)) v.forEach((x, i) => (typeof x === 'object' ? form(x, `${key}[${i}]`, out) : out.push([`${key}[]`, String(x)])));
    else if (typeof v === 'object') form(v, key, out);
    else out.push([key, String(v)]);
  }
  return out;
}
export const encodeForm = (obj) => new URLSearchParams(form(obj)).toString();

export class Stripe {
  constructor({ secretKey, onrampVersion, walletKey = 'base_network', fetchImpl = fetch, api = 'https://api.stripe.com' }) {
    this.key = secretKey;
    this.onrampVersion = onrampVersion;
    this.walletKey = walletKey;
    this.fetch = fetchImpl;
    this.api = api;
  }
  get testMode() { return /^(sk|rk)_test_/.test(this.key || ''); }

  async call(method, path, body, version) {
    if (!this.key) throw new Error('STRIPE_SECRET_KEY is not set');
    const headers = { Authorization: 'Bearer ' + this.key };
    if (version) headers['Stripe-Version'] = version;
    if (body) headers['Content-Type'] = 'application/x-www-form-urlencoded';
    const r = await this.fetch(this.api + path, { method, headers, body: body ? encodeForm(body) : undefined });
    const j = await r.json().catch(() => ({}));
    if (!r.ok) {
      const e = new Error(j.error?.message || `Stripe HTTP ${r.status}`);
      e.code = j.error?.code;
      e.status = r.status;
      throw e;
    }
    return j;
  }

  // createOnramp sells USDC on Base, delivered to the gateway's deposit address.
  createOnramp({ depositAddress, amountUsd, orderId, kaptraAddress, customerIp }) {
    return this.call('POST', '/v1/crypto/onramp_sessions', {
      wallet_addresses: { [this.walletKey]: depositAddress },
      lock_wallet_address: true,
      destination_networks: ['base'],
      destination_currencies: ['usdc'],
      destination_network: 'base',
      destination_currency: 'usdc',
      source_currency: 'usd',
      source_amount: amountUsd,
      customer_ip_address: customerIp,
      metadata: { order: orderId, kaptra_address: kaptraAddress },
    }, this.onrampVersion);
  }

  getOnramp(id) { return this.call('GET', '/v1/crypto/onramp_sessions/' + encodeURIComponent(id), null, this.onrampVersion); }

  // createTestCheckout is for test networks only: a card payment in Stripe's
  // test mode that the gateway credits as "stripe-test" dollars.
  async createTestCheckout({ amountCents, orderId, kaptraAddress, successUrl, cancelUrl }) {
    if (!this.testMode) throw new Error('test checkout needs a test-mode key (sk_test_...)');
    return this.call('POST', '/v1/checkout/sessions', {
      mode: 'payment',
      success_url: successUrl,
      cancel_url: cancelUrl,
      client_reference_id: orderId,
      line_items: [{
        quantity: 1,
        price_data: { currency: 'usd', unit_amount: amountCents, product_data: { name: 'Test USDC on Kaptra testnet' } },
      }],
      metadata: { order: orderId, kaptra_address: kaptraAddress },
      payment_intent_data: { metadata: { order: orderId } },
    });
  }
}

// verifyWebhook checks the Stripe-Signature header (t=...,v1=...) and returns
// the parsed event. tolerance in seconds.
export function verifyWebhook(rawBody, header, secret, { tolerance = 300, now = Date.now() / 1000 } = {}) {
  if (!secret) throw new Error('STRIPE_WEBHOOK_SECRET is not set');
  const parts = String(header || '').split(',').map((p) => p.split('='));
  const t = Number(parts.find(([k]) => k === 't')?.[1]);
  const sigs = parts.filter(([k]) => k === 'v1').map(([, v]) => v);
  if (!t || !sigs.length) throw new Error('bad signature header');
  if (Math.abs(now - t) > tolerance) throw new Error('signature too old');
  const expected = crypto.createHmac('sha256', secret).update(`${t}.${rawBody}`).digest();
  const ok = sigs.some((s) => {
    const b = Buffer.from(s, 'hex');
    return b.length === expected.length && crypto.timingSafeEqual(b, expected);
  });
  if (!ok) throw new Error('signature mismatch');
  return JSON.parse(rawBody);
}

export function signForTest(rawBody, secret, t = Math.floor(Date.now() / 1000)) {
  const v1 = crypto.createHmac('sha256', secret).update(`${t}.${rawBody}`).digest('hex');
  return `t=${t},v1=${v1}`;
}
