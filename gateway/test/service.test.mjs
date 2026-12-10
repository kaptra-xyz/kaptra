import test from 'node:test';
import assert from 'node:assert/strict';
import { Gateway } from '../src/service.mjs';
import { Store } from '../src/util.mjs';
import { createServer } from '../src/server.mjs';
import { signForTest } from '../src/stripe.mjs';
import { ADDR } from './helpers.mjs';

const GW_EVM = '0x00000000000000000000000000000000000000aa';

// fakeChain behaves like x/gateway: a deposit can be credited once.
function fakeKaptra() {
  const k = {
    deposits: new Map(), balances: new Map(), queue: [], completed: [], refunded: [], txs: 0,
    async deposit(chain, src) { return k.deposits.get(chain + '/' + src) || null; },
    async confirmDeposit({ chain, sourceTx, recipient, amount }) {
      const key = chain + '/' + sourceTx;
      if (k.deposits.has(key)) return { code: 6, log: 'deposit already credited' };
      k.deposits.set(key, { amount });
      k.balances.set(recipient, (k.balances.get(recipient) || 0n) + BigInt(amount));
      return { code: 0, txhash: 'KTX' + ++k.txs };
    },
    async pendingWithdrawals() { return k.queue.filter((w) => !w.done); },
    async completeWithdrawal(id, hash) { const w = k.queue.find((x) => x.id === id); w.done = true; k.completed.push([id, hash]); return { code: 0 }; },
    async refundWithdrawal(id, note) { const w = k.queue.find((x) => x.id === id); w.done = true; k.refunded.push([id, note]); return { code: 0 }; },
    async params() { return { denom: 'uusdc', operators: ['op'], chains: ['base', 'stripe-test'] }; },
    async stats() { return { denom: 'uusdc', stats: { deposited: '30000000', withdrawn: '5000000', pending: '0' } }; },
  };
  return k;
}

function fakeBase() {
  const b = {
    network: 'base-sepolia', address: GW_EVM, usdc: '0xusdc', reserve: 100_000_000n, receipts: new Map(), sent: [], signed: 0,
    transfers: new Map(),
    async transfersTo(hash) {
      if (!b.transfers.has(hash)) throw new Error('waiting for confirmations');
      return b.transfers.get(hash);
    },
    async balance() { return b.reserve; },
    async signTransfer(to, amount) { b.signed++; return { raw: 'RAW' + b.signed, hash: '0xpay' + b.signed, nonce: b.signed }; },
    async send(raw) { b.sent.push(raw); },
    async receipt(hash) { return b.receipts.get(hash) || null; },
  };
  return b;
}

function setup(config = {}) {
  const kaptra = fakeKaptra(); const base = fakeBase(); const store = new Store(null);
  const calls = [];
  const stripe = {
    key: 'sk_test_x',
    async createOnramp(a) { calls.push(['onramp', a]); return { id: 'cos_' + calls.length, client_secret: 'secret' }; },
    async createTestCheckout(a) { calls.push(['checkout', a]); return { id: 'cs_' + calls.length, url: 'https://checkout.stripe.com/x' }; },
  };
  const gw = new Gateway({ store, stripe, kaptra, base, config: { minUsd: 5, maxUsd: 1000, testCredits: true, publicUrl: 'https://buy.test', prefix: 'kptr', ...config } });
  return { gw, kaptra, base, store, calls };
}

const onrampEvent = (order, status, td, livemode = true) => ({
  type: 'crypto.onramp_session.updated', livemode,
  data: { object: { id: order.stripeId, status, metadata: { order: order.id, kaptra_address: order.address }, transaction_details: td } },
});

test('onramp: paid on Base, credited once', async () => {
  const { gw, kaptra, base, store, calls } = setup();
  await assert.rejects(() => gw.createOrder({ address: 'kptr1bad', amount: '20' }), /not valid/);
  await assert.rejects(() => gw.createOrder({ address: ADDR, amount: '2' }), /between/);
  await assert.rejects(() => gw.createOrder({ address: ADDR, amount: '20.123' }), /between/);
  const r = await gw.createOrder({ address: ADDR, amount: '20', customerIp: '1.1.1.1' });
  assert.equal(r.client_secret, 'secret');
  assert.equal(calls[0][1].depositAddress, GW_EVM);
  const o = store.order(r.id);

  const td = { destination_network: 'base', destination_currency: 'usdc', destination_amount: '19.40', transaction_id: '0xtx1', wallet_address: GW_EVM };
  assert.equal(gw.handleEvent(onrampEvent(o, 'fulfillment_processing', td)), 'paying');
  assert.equal(gw.handleEvent(onrampEvent(o, 'fulfillment_complete', td)), 'paid');
  await gw.creditPaid(); // Base tx not deep enough yet
  assert.equal(store.order(o.id).status, 'paid');

  // what reached the wallet counts, not what Stripe says
  base.transfers.set('0xtx1', [{ sourceTx: '0xtx1:7', amount: 19_400_000n }]);
  await gw.creditPaid();
  assert.equal(gw.orderView(o.id).status, 'credited');
  assert.equal(gw.orderView(o.id).credited, '19.4');
  assert.equal(kaptra.balances.get(ADDR), 19_400_000n);

  // Stripe retries the webhook: nothing changes
  assert.equal(gw.handleEvent(onrampEvent(o, 'fulfillment_complete', td)), 'already');
  // even if our file forgot the order was credited, the chain refuses a second credit
  store.putOrder({ id: o.id, status: 'paid' });
  await gw.creditPaid();
  assert.equal(kaptra.balances.get(ADDR), 19_400_000n);
  assert.equal(store.order(o.id).status, 'credited');
});

test('onramp: wrong wallet, rejected, sandbox', async () => {
  const { gw, store, kaptra } = setup();
  const td = { destination_network: 'base', destination_currency: 'usdc', destination_amount: '10', transaction_id: '0xtx2', wallet_address: '0x0000000000000000000000000000000000000bad' };
  let r = await gw.createOrder({ address: ADDR, amount: '10' });
  assert.equal(gw.handleEvent(onrampEvent(store.order(r.id), 'fulfillment_complete', td)), 'other wallet');
  assert.equal(gw.orderView(r.id).status, 'failed');

  r = await gw.createOrder({ address: ADDR, amount: '10' });
  assert.equal(gw.handleEvent(onrampEvent(store.order(r.id), 'rejected', {})), 'rejected');

  // Stripe sandbox: no real coins move, credited as stripe-test dollars
  r = await gw.createOrder({ address: ADDR, amount: '10' });
  const sandbox = { ...td, wallet_address: GW_EVM, destination_amount: '9.71' };
  assert.equal(gw.handleEvent(onrampEvent(store.order(r.id), 'fulfillment_complete', sandbox, false)), 'paid');
  await gw.creditPaid();
  assert.equal(kaptra.balances.get(ADDR), 9_710_000n);
  assert.ok(kaptra.deposits.has('stripe-test/onramp:' + store.order(r.id).stripeId));
});

test('sandbox events are ignored when test credits are off', async () => {
  const { gw, store } = setup({ testCredits: false });
  const r = await gw.createOrder({ address: ADDR, amount: '10' });
  const td = { destination_network: 'base', destination_currency: 'usdc', destination_amount: '9', wallet_address: GW_EVM };
  assert.equal(gw.handleEvent(onrampEvent(store.order(r.id), 'fulfillment_complete', td, false)), 'test event ignored');
  await assert.rejects(() => gw.createOrder({ address: ADDR, amount: '10', method: 'test-card' }), /off/);
});

test('test card checkout credits stripe-test dollars, live checkout never', async () => {
  const { gw, kaptra, store } = setup();
  const r = await gw.createOrder({ address: ADDR, amount: '25', method: 'test-card' });
  assert.match(r.url, /checkout/);
  const o = store.order(r.id);
  const ev = (livemode) => ({ type: 'checkout.session.completed', livemode, data: { object: { id: o.stripeId, payment_status: 'paid', amount_total: 2500, metadata: { order: o.id, kaptra_address: ADDR } } } });
  assert.equal(gw.handleEvent(ev(true)), 'live ignored');
  assert.equal(gw.handleEvent(ev(false)), 'paid');
  assert.equal(gw.handleEvent(ev(false)), 'already');
  await gw.creditPaid();
  assert.equal(kaptra.balances.get(ADDR), 25_000_000n);
});

test('withdrawals: signed tx saved before sending, resent after a crash, completed when deep', async () => {
  const { gw, kaptra, base, store } = setup();
  kaptra.queue.push({ id: '1', chain: 'base', address: '0x1111111111111111111111111111111111111111', amount: '4000000' });
  await gw.payWithdrawals();
  assert.equal(base.signed, 1);
  assert.equal(store.payout('1').hash, '0xpay1');
  assert.deepEqual(base.sent, ['RAW1']);
  // "crash": the receipt is still unknown, the same raw tx goes out again, nothing new is signed
  await gw.payWithdrawals();
  assert.equal(base.signed, 1);
  assert.deepEqual(base.sent, ['RAW1', 'RAW1']);
  base.receipts.set('0xpay1', { ok: true, deep: false });
  await gw.payWithdrawals();
  assert.equal(kaptra.completed.length, 0);
  base.receipts.set('0xpay1', { ok: true, deep: true });
  await gw.payWithdrawals();
  assert.deepEqual(kaptra.completed, [['1', '0xpay1']]);
  assert.equal(store.payout('1').status, 'done');
});

test('withdrawals: low reserve waits, failed payout and other chains are refunded', async () => {
  const { gw, kaptra, base } = setup();
  base.reserve = 1n;
  kaptra.queue.push({ id: '2', chain: 'base', address: '0x1111111111111111111111111111111111111111', amount: '4000000' });
  await gw.payWithdrawals();
  assert.equal(base.signed, 0);
  base.reserve = 10_000_000n;
  await gw.payWithdrawals();
  base.receipts.set('0xpay1', { ok: false, deep: true });
  await gw.payWithdrawals();
  assert.equal(kaptra.refunded[0][0], '2');
  kaptra.queue.push({ id: '3', chain: 'stripe-test', address: '0x1111111111111111111111111111111111111111', amount: '4000000' });
  await gw.payWithdrawals();
  assert.equal(kaptra.refunded[1][0], '3');
});

test('HTTP: webhook needs a valid signature; info shows the reserve', async () => {
  const { gw, store } = setup();
  const srv = createServer(gw, { webhookSecret: 'whsec_t' }).listen(0);
  const url = `http://127.0.0.1:${srv.address().port}`;
  try {
    const r = await (await fetch(url + '/api/gateway/order', { method: 'POST', body: JSON.stringify({ address: ADDR, amount: '15' }) })).json();
    const o = store.order(r.id);
    const ev = JSON.stringify(onrampEvent(o, 'fulfillment_complete', { destination_network: 'base', destination_currency: 'usdc', destination_amount: '15', transaction_id: '0xt', wallet_address: GW_EVM }));
    let res = await fetch(url + '/api/gateway/stripe-webhook', { method: 'POST', body: ev, headers: { 'stripe-signature': signForTest(ev, 'whsec_other') } });
    assert.equal(res.status, 400);
    assert.equal(store.order(r.id).status, 'created');
    res = await fetch(url + '/api/gateway/stripe-webhook', { method: 'POST', body: ev, headers: { 'stripe-signature': signForTest(ev, 'whsec_t') } });
    assert.equal(res.status, 200);
    assert.equal(store.order(r.id).status, 'paid');
    const view = await (await fetch(url + '/api/gateway/order/' + r.id)).json();
    assert.equal(view.status, 'paid');
    const bad = await fetch(url + '/api/gateway/order', { method: 'POST', body: JSON.stringify({ address: 'x', amount: '15' }) });
    assert.equal(bad.status, 400);
    const info = await (await fetch(url + '/api/gateway/info')).json();
    assert.equal(info.reserve_usdc, '100');
    assert.equal(info.outstanding, '25');
    assert.equal(info.deposit_address, GW_EVM);
  } finally {
    srv.close();
  }
});
