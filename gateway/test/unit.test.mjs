import test from 'node:test';
import assert from 'node:assert/strict';
import { isAddress, toMicro, fromMicro, Store, serial } from '../src/util.mjs';
import { Stripe, verifyWebhook, signForTest, encodeForm } from '../src/stripe.mjs';

import { ADDR } from './helpers.mjs';

test('kaptra addresses', () => {
  assert.ok(isAddress(ADDR));
  assert.ok(!isAddress(ADDR.slice(0, -1) + (ADDR.endsWith('q') ? 'p' : 'q')));
  assert.ok(!isAddress(ADDR.replace('kptr', 'cosmos')));
  assert.ok(!isAddress(ADDR.toUpperCase()));
  assert.ok(!isAddress(undefined));
});

test('amounts', () => {
  assert.equal(toMicro('25'), 25_000_000n);
  assert.equal(toMicro('0.000001'), 1n);
  assert.equal(toMicro('19.5'), 19_500_000n);
  assert.throws(() => toMicro('1.0000001'));
  assert.throws(() => toMicro('-1'));
  assert.equal(fromMicro(19_500_000n), '19.5');
  assert.equal(fromMicro('1000000'), '1');
});

test('webhook signatures', () => {
  const body = JSON.stringify({ id: 'evt_1', type: 'x' });
  const h = signForTest(body, 'whsec_a');
  assert.equal(verifyWebhook(body, h, 'whsec_a').id, 'evt_1');
  assert.throws(() => verifyWebhook(body, h, 'whsec_b'), /mismatch/);
  assert.throws(() => verifyWebhook(body + ' ', h, 'whsec_a'), /mismatch/);
  assert.throws(() => verifyWebhook(body, signForTest(body, 'whsec_a', 1000), 'whsec_a'), /old/);
  assert.throws(() => verifyWebhook(body, 'garbage', 'whsec_a'), /header/);
  assert.throws(() => verifyWebhook(body, h, ''), /not set/);
});

test('onramp request is locked to USDC on Base and our address', async () => {
  let seen;
  const fake = async (url, init) => { seen = { url, init }; return new Response(JSON.stringify({ id: 'cos_1', client_secret: 'cos_1_secret' }), { status: 200 }); };
  const s = new Stripe({ secretKey: 'sk_test_x', onrampVersion: '2026-11-18.endive', fetchImpl: fake });
  const r = await s.createOnramp({ depositAddress: '0xabc', amountUsd: '20', orderId: 'ord_1', kaptraAddress: ADDR, customerIp: '1.2.3.4' });
  assert.equal(r.client_secret, 'cos_1_secret');
  assert.equal(seen.url, 'https://api.stripe.com/v1/crypto/onramp_sessions');
  assert.equal(seen.init.headers['Stripe-Version'], '2026-11-18.endive');
  const p = new URLSearchParams(seen.init.body);
  assert.equal(p.get('wallet_addresses[base_network]'), '0xabc');
  assert.equal(p.get('lock_wallet_address'), 'true');
  assert.deepEqual(p.getAll('destination_networks[]'), ['base']);
  assert.deepEqual(p.getAll('destination_currencies[]'), ['usdc']);
  assert.equal(p.get('metadata[kaptra_address]'), ADDR);
});

test('test checkout refuses a live key', async () => {
  const s = new Stripe({ secretKey: 'sk_live_x', fetchImpl: async () => { throw new Error('must not call'); } });
  await assert.rejects(() => s.createTestCheckout({ amountCents: 100 }), /test-mode/);
});

test('form encoding of nested arrays', () => {
  const q = new URLSearchParams(encodeForm({ line_items: [{ quantity: 1, price_data: { unit_amount: 500 } }] }));
  assert.equal(q.get('line_items[0][price_data][unit_amount]'), '500');
});

test('store writes atomically and reloads', async (t) => {
  const os = await import('node:os'); const fs = await import('node:fs'); const path = await import('node:path');
  const f = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'gw-')), 'state.json');
  const s = new Store(f);
  s.putOrder({ id: 'a', status: 'paid' });
  s.putPayout({ id: '1', hash: '0x1' });
  const s2 = new Store(f);
  assert.equal(s2.order('a').status, 'paid');
  assert.equal(s2.payout('1').hash, '0x1');
});

test('serial runs one job at a time', async () => {
  const run = serial(); const order = [];
  await Promise.all([1, 2, 3].map((i) => run(async () => { order.push('s' + i); await new Promise((r) => setTimeout(r, 5)); order.push('e' + i); })));
  assert.deepEqual(order, ['s1', 'e1', 's2', 'e2', 's3', 'e3']);
});
