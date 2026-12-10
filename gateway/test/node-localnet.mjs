// Payment node flow against a running local chain (scripts/node-e2e.sh):
// real kaptrad transactions (token, mint, send with memo, burn, refund), the
// node's API faked, its callbacks signed like the real ones.
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { Kaptra } from '../src/kaptra.mjs';
import { Store } from '../src/util.mjs';
import { NodePayments } from '../src/nodepay.mjs';
import { createServer } from '../src/server.mjs';

const { KAPTRA_BIN, KAPTRA_HOME, USER_ADDR, GW_ADDR } = process.env;
const SECRET = 'e2e-secret';
const DENOM = `factory/${GW_ADDR}/kusdt`;
const TRON = 'TR7NHqjeKQxGTCi8q8ZY4pL8otSzgjLj6t';
const kaptra = new Kaptra({ bin: KAPTRA_BIN, home: KAPTRA_HOME, key: 'treasury', chainId: 'kaptra-local-1', node: 'tcp://127.0.0.1:26657', rest: 'http://127.0.0.1:1317' });
const payouts = [];
const nova = {
  configured: true,
  async depositAddress({ network }) { return { address: TRON, network }; },
  async withdraw(b) { payouts.push(b); return { ok: true, withdrawal: { ...b, status: 'processing' } }; },
  async withdrawStatus(id) { return { request_id: id, status: 'completed', txid: 'tron-' + id }; },
};
const node = new NodePayments({ store: new Store(null), kaptra, nova, secret: SECRET,
  config: { gateway: GW_ADDR, denom: DENOM, fees: { trc20: '6', bep20: '1', sol: '1' }, maxWithdraw: '500', dailyCap: '2000' } });
const srv = createServer({ info: async () => ({}) }, { node }).listen(0);
await new Promise((r) => srv.once('listening', r));
const url = `http://127.0.0.1:${srv.address().port}/api/gateway/node`;
const bal = async (a) => kaptra.balance(a, DENOM);
const sh = (...args) => execFileSync(KAPTRA_BIN, [...args, '--keyring-backend', 'test', '--home', KAPTRA_HOME, '--chain-id', 'kaptra-local-1', '--gas', '300000', '--gas-prices', '0.0025ukptr', '-y', '-o', 'json']).toString();
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const until = async (fn, what) => { for (let i = 0; i < 40; i++) { if (await fn()) return; await node.scan(); await node.process(); await sleep(1000); } throw new Error('timeout: ' + what); };

try {
  // deposit address over HTTP
  const a = await (await fetch(url + '/address', { method: 'POST', body: JSON.stringify({ address: USER_ADDR, network: 'trc20' }) })).json();
  assert.equal(a.address, TRON);

  // signed deposit callback, delivered twice
  const raw = JSON.stringify({ event: 'deposit', event_id: 'deposit-e2e-1', network: 'trc20', asset: 'USDT', address: TRON, account_id: USER_ADDR,
    request_id: null, amount: '51.000000', fee: '1.000000', credited: '50.000000', txid: 'tt', confirmations: 20 });
  const sig = crypto.createHmac('sha256', SECRET).update(raw).digest('hex');
  for (let i = 0; i < 2; i++) assert.equal((await fetch(url + '/callback', { method: 'POST', body: raw, headers: { 'X-Signature': sig } })).status, 200);
  await node.mintPending();
  await node.mintPending();
  assert.equal(await bal(USER_ADDR), 50_000_000n, 'minted once');
  console.log('ok deposit: 50 KUSDT minted once');

  // withdrawal: user sends 26 KUSDT with a memo -> 20 USDT paid, 26 burned
  sh('tx', 'bank', 'send', 'validator', GW_ADDR, `26000000${DENOM}`, '--note', `withdraw trc20 ${TRON}`);
  await sleep(6000);
  // and a bad memo -> refund
  sh('tx', 'bank', 'send', 'validator', GW_ADDR, `4000000${DENOM}`, '--note', 'please');
  await until(async () => Object.values(node.store.data.nodeWithdrawals).filter((w) => ['done', 'refunded'].includes(w.status)).length === 2, 'withdrawals settle');
  assert.equal(payouts.length, 1);
  assert.equal(payouts[0].amount, '20');
  assert.equal(payouts[0].address, TRON);
  assert.equal(await bal(USER_ADDR), 24_000_000n, '50 - 26 (4 came back)');
  assert.equal(await bal(GW_ADDR), 0n, 'gateway holds nothing');
  const supply = await kaptra.get(`/cosmos/bank/v1beta1/supply/by_denom?denom=${encodeURIComponent(DENOM)}`);
  assert.equal(supply.amount.amount, '24000000', 'supply = what users hold');
  console.log('ok withdrawal: 20 USDT paid out, 26 KUSDT burned; bad memo refunded');

  // crash safety: forget everything and rescan from the start
  const again = new NodePayments({ store: new Store(null), kaptra, nova, secret: SECRET, config: node.config });
  again.store.data.nodeEvents = JSON.parse(JSON.stringify(node.store.data.nodeEvents));
  for (const e of Object.values(again.store.data.nodeEvents)) e.status = 'pending';
  await again.mintPending();
  assert.equal(await bal(USER_ADDR), 24_000_000n, 'a lost state file does not mint again');
  console.log('ok restart: no second mint');
  console.log('NODE E2E PASSED');
} finally { srv.close(); }
