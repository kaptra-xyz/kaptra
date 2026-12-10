// End to end against a running local chain with x/gateway (see
// scripts/gateway-e2e.sh): real kaptrad transactions, fake Stripe and Base.
import assert from 'node:assert/strict';
import { Kaptra } from '../src/kaptra.mjs';
import { Gateway } from '../src/service.mjs';
import { Store } from '../src/util.mjs';
import { createServer } from '../src/server.mjs';
import { signForTest } from '../src/stripe.mjs';

const { KAPTRA_BIN, KAPTRA_HOME, USER_ADDR } = process.env;
const kaptra = new Kaptra({ bin: KAPTRA_BIN, home: KAPTRA_HOME, key: 'treasury', chainId: 'kaptra-local-1', node: 'tcp://127.0.0.1:26657', rest: 'http://127.0.0.1:1317' });
const GW = '0x00000000000000000000000000000000000000aa';
const base = {
  network: 'base-sepolia', address: GW, usdc: '0xusdc', receipts: new Map(), n: 0,
  async transfersTo(h) { return [{ sourceTx: h + ':1', amount: 12_340_000n }]; },
  async balance() { return 1_000_000_000n; },
  async signTransfer() { this.n++; return { raw: 'r', hash: '0xpaid' + this.n, nonce: 1 }; },
  async send() {},
  async receipt(h) { return { ok: true, deep: true }; },
};
const stripe = { key: 'sk_test_x', async createOnramp() { return { id: 'cos_e2e', client_secret: 's' }; } };
const gw = new Gateway({ store: new Store(null), stripe, kaptra, base, config: { minUsd: 1, maxUsd: 1000, testCredits: true, prefix: 'kptr' } });
const srv = createServer(gw, { webhookSecret: 'whsec_e2e' }).listen(0);
const url = `http://127.0.0.1:${srv.address().port}`;
const bal = async () => BigInt((await kaptra.get(`/cosmos/bank/v1beta1/balances/${USER_ADDR}/by_denom?denom=uusdc`)).balance.amount);

try {
  const before = await bal();
  const order = await (await fetch(url + '/api/gateway/order', { method: 'POST', body: JSON.stringify({ address: USER_ADDR, amount: '12.5' }) })).json();
  const ev = JSON.stringify({ type: 'crypto.onramp_session.updated', livemode: true, data: { object: {
    id: 'cos_e2e', status: 'fulfillment_complete', metadata: { order: order.id, kaptra_address: USER_ADDR },
    transaction_details: { destination_network: 'base', destination_currency: 'usdc', destination_amount: '12.34', transaction_id: '0xE2E', wallet_address: GW } } } });
  for (let i = 0; i < 2; i++) { // Stripe retries: the second delivery changes nothing
    const r = await fetch(url + '/api/gateway/stripe-webhook', { method: 'POST', body: ev, headers: { 'stripe-signature': signForTest(ev, 'whsec_e2e') } });
    assert.equal(r.status, 200);
  }
  await gw.creditPaid();
  const v = await (await fetch(url + '/api/gateway/order/' + order.id)).json();
  assert.equal(v.status, 'credited', JSON.stringify(v));
  assert.equal(await bal() - before, 12_340_000n);
  const d = await kaptra.deposit('base', '0xe2e:1');
  assert.equal(d.amount, '12340000');
  // a second confirmation of the same transfer is refused on chain
  const dup = await kaptra.confirmDeposit({ chain: 'base', sourceTx: '0xE2E:1', recipient: USER_ADDR, amount: '1', reference: 'dup' });
  assert.notEqual(dup.code, 0);
  console.log('OK: card purchase credited once on chain:', v.kaptra_tx);

  // withdrawal requested by the user with the CLI (done by the shell script) gets paid
  const pend = await kaptra.pendingWithdrawals();
  assert.equal(pend.length, 1, 'expected one pending withdrawal');
  await gw.payWithdrawals(); // sign + send
  await gw.payWithdrawals(); // receipt deep -> complete on chain
  const w = await kaptra.get('/kaptra/gateway/v1/withdrawal/' + pend[0].id);
  assert.equal(w.withdrawal.status, 'WITHDRAWAL_STATUS_COMPLETED');
  console.log('OK: withdrawal', pend[0].id, 'paid and recorded:', w.withdrawal.dest_tx);
  const info = await (await fetch(url + '/api/gateway/info')).json();
  console.log('info:', JSON.stringify(info));
} finally {
  srv.close();
}
