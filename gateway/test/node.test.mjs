import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { NovaRed, sign, verifyCallback } from '../src/novared.mjs';
import { NodePayments, parseMemo, micro } from '../src/nodepay.mjs';
import { createServer } from '../src/server.mjs';
import { Store } from '../src/util.mjs';
import { ADDR, bech32 } from './helpers.mjs';

const SECRET = 's3cr3t-key';
const GW = bech32('kptr', new Uint8Array(20).fill(7));
const DENOM = `factory/${GW}/kusdt`;
const TRON = 'TR7NHqjeKQxGTCi8q8ZY4pL8otSzgjLj6t';
const hmac = (s) => crypto.createHmac('sha256', SECRET).update(s).digest('hex');

test('request signature matches the documented openssl recipe', () => {
  const ts = '1764250000', path = '/api/v1/balance', body = '{}';
  let viaOpenssl;
  try {
    viaOpenssl = execFileSync('sh', ['-c', `printf '%s\\nPOST\\n%s\\n%s' "$TS" "$P" "$B" | openssl dgst -sha256 -hmac "$S" | sed 's/^.* //'`],
      { env: { ...process.env, TS: ts, P: path, B: body, S: SECRET } }).toString().trim();
  } catch { viaOpenssl = hmac(`${ts}\nPOST\n${path}\n${body}`); }
  assert.equal(sign(SECRET, ts, path, body), viaOpenssl);
});

test('client sends the signed headers and the exact body', async () => {
  const seen = [];
  const fetchFn = async (url, init) => {
    seen.push({ url, init });
    if (url.endsWith('/deposit/address')) return new Response(JSON.stringify({ ok: true, address: TRON, network: 'trc20', reused: false }));
    return new Response(JSON.stringify({ ok: false, error: 'access_denied', message: 'nope' }), { status: 403 });
  };
  const nova = new NovaRed({ url: 'https://node.example/', key: 'k1', secret: SECRET, fetchFn, now: () => 1764250000_000 });
  const r = await nova.depositAddress({ network: 'trc20', account_id: ADDR });
  assert.equal(r.address, TRON);
  const { url, init } = seen[0];
  assert.equal(url, 'https://node.example/api/v1/deposit/address');
  assert.equal(init.body, JSON.stringify({ network: 'trc20', account_id: ADDR }));
  assert.equal(init.headers['X-Api-Key'], 'k1');
  assert.equal(init.headers['X-Timestamp'], '1764250000');
  assert.equal(init.headers['X-Signature'], hmac(`1764250000\nPOST\n/api/v1/deposit/address\n${init.body}`));
  await assert.rejects(nova.balance(), (e) => e.code === 'access_denied' && e.status === 403);
  assert.throws(() => nova.depositAddress({ network: 'btc', account_id: 'x' }), /network/);
  await assert.rejects(nova.withdraw({ request_id: 'a', network: 'trc20', asset: 'SOL', address: TRON, amount: '1' }), /not paid out/);
});

test('callbacks: signature over the raw body', () => {
  const raw = Buffer.from(JSON.stringify({ event: 'deposit', event_id: 'deposit-1' }));
  assert.equal(verifyCallback(raw, hmac(raw), SECRET).event_id, 'deposit-1');
  assert.throws(() => verifyCallback(raw, hmac(raw).replace(/.$/, '0'), SECRET), /mismatch/);
  assert.throws(() => verifyCallback(raw, 'zz', SECRET), /mismatch/);
  assert.throws(() => verifyCallback(raw, hmac(raw), ''), /not configured/);
});

test('memo and amounts', () => {
  assert.deepEqual(parseMemo(`withdraw trc20 ${TRON}`), { network: 'trc20', address: TRON });
  assert.deepEqual(parseMemo(' Withdraw BEP20 0x' + 'ab'.repeat(20)), { network: 'bep20', address: '0x' + 'ab'.repeat(20) });
  assert.equal(parseMemo('withdraw trc20 0x' + 'ab'.repeat(20)), null);
  assert.equal(parseMemo('hello'), null);
  assert.equal(micro('24.12345678'), 24_123_456n);
  assert.equal(micro('5'), 5_000_000n);
});

// ------------------------------------------------------------ the whole flow with fakes

function fakeKaptra() {
  const k = {
    key: 'gateway', sent: [], chainTxs: [], height: 100,
    async send(args, { memo } = {}) {
      const txhash = 'K' + (k.sent.length + 1);
      k.sent.push({ args, memo, txhash });
      return { txhash, code: 0 };
    },
    async findByMemo(sender, memo) { const t = k.sent.find((s) => s.memo === memo); return t ? { txhash: t.txhash, code: 0 } : null; },
    async txs(query, { page }) {
      const from = Number(query.match(/tx.height>=(\d+)/)[1]);
      return { txs: page === 1 ? k.chainTxs.filter((t) => Number(t.height) >= from) : [] };
    },
  };
  return k;
}
function fakeNova() {
  const n = {
    configured: true, calls: [], status: 'processing', fail: null,
    async depositAddress(b) { n.calls.push(['address', b]); return { address: TRON, network: b.network }; },
    async withdraw(b) {
      n.calls.push(['withdraw', b]);
      if (n.fail) throw n.fail;
      return { ok: true, withdrawal: { request_id: b.request_id, status: 'processing', withdrawal_id: 1 } };
    },
    async withdrawStatus(id) { n.calls.push(['status', id]); return { request_id: id, status: n.status, txid: n.status === 'completed' ? 'tron-tx' : null }; },
  };
  return n;
}
const sendTx = (hash, height, from, amount, memo, denom = DENOM) => ({
  txhash: hash, height: String(height), code: 0,
  tx: { body: { memo, messages: [{ '@type': '/cosmos.bank.v1beta1.MsgSend', from_address: from, to_address: GW, amount: [{ denom, amount: String(amount) }] }] } },
});
function setup(cfg = {}) {
  const kaptra = fakeKaptra(), nova = fakeNova();
  const node = new NodePayments({ store: new Store(null), kaptra, nova, secret: SECRET,
    config: { gateway: GW, denom: DENOM, fees: { trc20: '6', bep20: '1', sol: '1' }, maxWithdraw: '500', dailyCap: '700', ...cfg } });
  return { kaptra, nova, node };
}
const age = (node, id) => { node.store.data.nodeWithdrawals[id].tried = 0; node.store.data.nodeWithdrawals[id].checked = 0; };

test('deposit callback mints once, other assets are only recorded', async () => {
  const { kaptra, node } = setup();
  const ev = { event: 'deposit', event_id: 'deposit-9', network: 'trc20', asset: 'USDT', account_id: ADDR, request_id: null, amount: '25.000000', fee: '1.000000', credited: '24.000000', txid: 't' };
  const raw = Buffer.from(JSON.stringify(ev));
  assert.equal(node.onCallback(raw, hmac(raw)), 'pending');
  assert.equal(node.onCallback(raw, hmac(raw)), 'duplicate');
  await node.mintPending();
  await node.mintPending();
  assert.equal(kaptra.sent.length, 1);
  assert.deepEqual(kaptra.sent[0].args, ['tokenfactory', 'mint', `24000000${DENOM}`, ADDR]);
  assert.equal(kaptra.sent[0].memo, 'node:deposit-9');
  assert.equal(node.store.data.nodeEvents['deposit-9'].status, 'credited');

  const sol = Buffer.from(JSON.stringify({ ...ev, event_id: 'deposit-10', network: 'sol', asset: 'SOL' }));
  assert.equal(node.onCallback(sol, hmac(sol)), 'ignored');
  const stranger = Buffer.from(JSON.stringify({ ...ev, event_id: 'deposit-11', account_id: 'user-77' }));
  assert.equal(node.onCallback(stranger, hmac(stranger)), 'ignored');
  assert.throws(() => node.onCallback(raw, 'bad'), /mismatch/);
});

test('a crash after broadcast does not mint twice', async () => {
  const { kaptra, node } = setup();
  const ev = { event: 'deposit', event_id: 'deposit-5', asset: 'USDT', account_id: ADDR, credited: '3' };
  const raw = Buffer.from(JSON.stringify(ev));
  node.onCallback(raw, hmac(raw));
  kaptra.sent.push({ args: [], memo: 'node:deposit-5', txhash: 'EARLIER' }); // landed, but the result was never saved
  await node.mintPending();
  assert.equal(kaptra.sent.length, 1);
  assert.equal(node.store.data.nodeEvents['deposit-5'].kaptraTx, 'EARLIER');
});

test('withdrawal: request, payout, burn', async () => {
  const { kaptra, nova, node } = setup();
  kaptra.chainTxs.push(sendTx('H1', 101, ADDR, 106_000_000, `withdraw trc20 ${TRON}`));
  kaptra.chainTxs.push(sendTx('H2', 101, ADDR, 5_000_000, 'thanks', 'uusdt')); // faucet dollars are not withdrawals
  await node.scan();
  assert.deepEqual(Object.keys(node.store.data.nodeWithdrawals), ['H1']);
  await node.process(); // new -> paying
  await node.process(); // paying -> sent
  const call = nova.calls.find((c) => c[0] === 'withdraw')[1];
  assert.deepEqual(call, { request_id: 'kptr-h1', network: 'trc20', asset: 'USDT', address: TRON, amount: '100' });
  age(node, 'H1');
  await node.process(); // still processing
  assert.equal(node.store.data.nodeWithdrawals.H1.status, 'sent');
  nova.status = 'completed';
  age(node, 'H1');
  await node.process(); // -> burn
  await node.process(); // burn
  const w = node.store.data.nodeWithdrawals.H1;
  assert.equal(w.status, 'done');
  assert.equal(w.payoutTx, 'tron-tx');
  assert.deepEqual(kaptra.sent.at(-1).args, ['tokenfactory', 'burn', `106000000${DENOM}`]);
  await node.scan(); // rescanning the same block changes nothing
  assert.equal(Object.keys(node.store.data.nodeWithdrawals).length, 1);
  assert.equal(node.withdrawalView('H1').payout, '100');
});

test('withdrawal: bad memo, too small and failed payouts are refunded', async () => {
  const { kaptra, nova, node } = setup();
  kaptra.chainTxs.push(sendTx('B1', 101, ADDR, 10_000_000, 'withdraw please'));
  kaptra.chainTxs.push(sendTx('B2', 101, ADDR, 6_500_000, `withdraw trc20 ${TRON}`));
  kaptra.chainTxs.push(sendTx('B3', 102, ADDR, 20_000_000, `withdraw trc20 ${TRON}`));
  await node.scan();
  for (let i = 0; i < 3; i++) await node.process();
  nova.status = 'failed';
  age(node, 'B3');
  await node.process();
  await node.process();
  for (const id of ['B1', 'B2', 'B3']) assert.equal(node.store.data.nodeWithdrawals[id].status, 'refunded', id);
  const refunds = kaptra.sent.filter((s) => s.args[0] === 'bank');
  assert.equal(refunds.length, 3);
  assert.deepEqual(refunds.find((r) => r.memo === 'node-refund:B3').args, ['bank', 'send', 'gateway', ADDR, `20000000${DENOM}`]);
});

test('withdrawal: a refused address is refunded, a busy node is retried', async () => {
  const { kaptra, nova, node } = setup();
  kaptra.chainTxs.push(sendTx('R1', 101, ADDR, 20_000_000, `withdraw trc20 ${TRON}`));
  await node.scan();
  await node.process();
  nova.fail = Object.assign(new Error('503 gateway_unavailable'), { code: 'gateway_unavailable' });
  await assert.doesNotReject(node.process());
  assert.equal(node.store.data.nodeWithdrawals.R1.status, 'paying');
  const { NovaRedError } = await import('../src/novared.mjs');
  nova.fail = new NovaRedError(400, { error: 'bad_request', message: 'address' });
  age(node, 'R1');
  await node.process();
  await node.process();
  assert.equal(node.store.data.nodeWithdrawals.R1.status, 'refunded');
});

test('withdrawal: large and over-the-day payouts wait for the admin', async () => {
  const { kaptra, nova, node } = setup();
  kaptra.chainTxs.push(sendTx('L1', 101, ADDR, 600_000_000, `withdraw bep20 0x${'ab'.repeat(20)}`));
  kaptra.chainTxs.push(sendTx('L2', 101, ADDR, 400_000_000, `withdraw sol ${'9WzDXwBbmkg8ZTbNMqUxvQRAyrZzDsGYdLVL9zYtAWWM'}`));
  kaptra.chainTxs.push(sendTx('L3', 102, ADDR, 400_000_000, `withdraw sol ${'9WzDXwBbmkg8ZTbNMqUxvQRAyrZzDsGYdLVL9zYtAWWM'}`));
  await node.scan();
  await node.process();
  await node.process();
  const ws = node.store.data.nodeWithdrawals;
  assert.equal(ws.L1.status, 'held');
  assert.equal(ws.L2.status, 'sent');
  assert.equal(ws.L3.status, 'held'); // 399 + 399 > 700 a day
  assert.equal(nova.calls.filter((c) => c[0] === 'withdraw').length, 1);
  node.approve('L1');
  await node.process();
  await node.process();
  assert.equal(ws.L1.status, 'sent');
  assert.equal(nova.calls.filter((c) => c[0] === 'withdraw').at(-1)[1].amount, '599');
  node.reject('L3');
  await node.process();
  assert.equal(ws.L3.status, 'refunded');
});

test('HTTP: deposit address and callback routes', async () => {
  const { node } = setup();
  const srv = createServer({ info: async () => ({}) }, { node }).listen(0, '127.0.0.1');
  await new Promise((r) => srv.once('listening', r));
  const base = `http://127.0.0.1:${srv.address().port}/api/gateway/node`;
  try {
    let r = await fetch(base + '/address', { method: 'POST', body: JSON.stringify({ address: ADDR, network: 'trc20' }) });
    assert.equal(r.status, 200);
    assert.equal((await r.json()).address, TRON);
    r = await fetch(base + '/address', { method: 'POST', body: JSON.stringify({ address: 'cosmos1xyz', network: 'trc20' }) });
    assert.equal(r.status, 400);
    const raw = JSON.stringify({ event: 'deposit', event_id: 'deposit-77', asset: 'USDT', account_id: ADDR, credited: '1' });
    r = await fetch(base + '/callback', { method: 'POST', body: raw, headers: { 'X-Signature': hmac(raw) } });
    assert.equal(r.status, 200);
    assert.equal((await r.json()).result, 'pending');
    r = await fetch(base + '/callback', { method: 'POST', body: raw, headers: { 'X-Signature': '00' } });
    assert.equal(r.status, 403);
    r = await fetch(base + '/info');
    assert.equal((await r.json()).denom, DENOM);
  } finally { srv.close(); }
});

test('deposit fee: the client pays the higher of the node fee and our tariff', async () => {
  const { kaptra, node } = setup({ depositFees: { trc20: '6', bep20: '0.6', sol: '0.6' } });
  const cb = (id, network, amount, credited) => {
    const raw = Buffer.from(JSON.stringify({ event: 'deposit', event_id: id, network, asset: 'USDT', account_id: ADDR, amount, credited }));
    return node.onCallback(raw, hmac(raw));
  };
  cb('d1', 'trc20', '25.000000', '24.000000'); // node took 1, tariff 6 -> 19
  cb('d2', 'trc20', '25.000000', '17.000000'); // node took 8 -> 17
  cb('d3', 'bep20', '10.00000000', '10.00000000'); // node took 0, tariff 0.6 -> 9.4
  assert.equal(cb('d4', 'trc20', '5.000000', '5.000000'), 'ignored'); // less than the fee
  await node.mintPending();
  assert.deepEqual(kaptra.sent.map((s) => s.args[2].replace(DENOM, '')), ['19000000', '17000000', '9400000']);
  assert.equal((await node.info()).deposit_fees.trc20, '6');
});

test('Polygon and Ethereum switch on only with both fees set', async () => {
  const evm = '0x' + 'ab'.repeat(20);
  const off = setup({ depositFees: { trc20: '6', bep20: '0.6', sol: '0.6' } }).node;
  assert.deepEqual(off.networks, ['trc20', 'sol', 'bep20']);
  await assert.rejects(off.depositAddress(ADDR, 'polygon'), /one of/);
  const { kaptra, nova, node } = setup({ fees: { trc20: '6', bep20: '0.6', sol: '0.6', polygon: '0.5', erc20: '8' },
    depositFees: { trc20: '6', bep20: '0.6', sol: '0.6', polygon: '0.5', erc20: '8' } });
  assert.deepEqual(node.networks, ['trc20', 'sol', 'bep20', 'polygon', 'erc20']);
  assert.equal((await node.depositAddress(ADDR, 'erc20')).network, 'erc20');
  assert.deepEqual(parseMemo(`withdraw polygon ${evm}`), { network: 'polygon', address: evm });
  kaptra.chainTxs.push(sendTx('E1', 101, ADDR, 20_000_000, `withdraw erc20 ${evm}`));
  await node.scan(); await node.process(); await node.process();
  const call = nova.calls.find((c) => c[0] === 'withdraw')[1];
  assert.deepEqual(call, { request_id: 'kptr-e1', network: 'erc20', asset: 'USDT', address: evm, amount: '12' });
  // a memo for a network that is off is refunded, not paid
  off.kaptra.chainTxs.push(sendTx('E2', 101, ADDR, 20_000_000, `withdraw polygon ${evm}`));
  await off.scan();
  assert.equal(off.store.data.nodeWithdrawals.E2.status, 'refund');
});

// ------------------------------------------------------------ reserve check (reserve backing)

function reserveSetup() {
  const s = setup({ reserveCheck: true });
  s.nova.rows = [{ network: 'trc20', asset: 'USDT', balance: '0' }, { network: 'sol', asset: 'USDC', balance: '1000' }];
  s.nova.balance = async () => s.nova.rows;
  s.kaptra.supplyNow = 0n;
  s.kaptra.supply = async () => s.kaptra.supplyNow;
  const origSend = s.kaptra.send;
  s.kaptra.send = async (args, opts) => {
    const r = await origSend(args, opts);
    const amt = (a) => BigInt(String(a).match(/^\d+/)[0]);
    if (args[1] === 'mint') s.kaptra.supplyNow += amt(args[2]);
    if (args[1] === 'burn') s.kaptra.supplyNow -= amt(args[2]);
    return r;
  };
  return s;
}

test('reserve: a deposit the node does not hold is not minted (forged callback)', async () => {
  const { kaptra, nova, node } = reserveSetup();
  const ev = { event: 'deposit', event_id: 'deposit-77', network: 'trc20', asset: 'USDT', account_id: ADDR, amount: '1000', credited: '999' };
  const raw = Buffer.from(JSON.stringify(ev));
  assert.equal(node.onCallback(raw, hmac(raw)), 'pending');
  await node.mintPending();
  assert.equal(kaptra.sent.length, 0); // USDC on Solana does not back KUSDT
  assert.match(node.store.data.nodeEvents['deposit-77'].lastError, /reserve check/);
  nova.rows[0].balance = '999.5'; // the real deposit is on the node
  await node.mintPending();
  assert.equal(kaptra.sent.length, 1);
  assert.equal(node.store.data.nodeEvents['deposit-77'].status, 'credited');
  assert.equal(kaptra.supplyNow, 999_000_000n); // what the node credited
});

test('reserve: payouts pause while tokens are not backed, then go on', async () => {
  const { kaptra, nova, node } = reserveSetup();
  kaptra.supplyNow = 300_000_000n; // 300 KUSDT out there
  nova.rows[0].balance = '100';
  kaptra.chainTxs.push(sendTx('P1', 101, ADDR, 50_000_000, `withdraw trc20 ${TRON}`));
  await node.scan();
  await node.process();
  assert.equal(node.store.data.nodeWithdrawals.P1.status, 'new');
  assert.match(node.store.data.nodeWithdrawals.P1.lastError, /reserve/);
  assert.equal((await node.info()).reserve_ok, false);
  nova.rows[0].balance = '300';
  node._reserve = null;
  await node.process();
  await node.process();
  assert.equal(node.store.data.nodeWithdrawals.P1.status, 'sent');
  // completed on the node (its balance went down) but not burned yet: still balanced
  nova.status = 'completed';
  nova.rows[0].balance = '250';
  age(node, 'P1');
  await node.process();
  assert.equal(node.store.data.nodeWithdrawals.P1.status, 'burn');
  assert.equal((await node.reserve({ fresh: true })).ok, true);
  await node.process();
  assert.equal(node.store.data.nodeWithdrawals.P1.status, 'done');
  assert.equal((await node.reserve({ fresh: true })).ok, true);
});

test('reserve: a balance below zero (address fees on the node) counts against the backing', async () => {
  const { kaptra, nova, node } = reserveSetup();
  nova.rows = [{ network: 'trc20', asset: 'USDT', balance: '50' }, { network: 'polygon', asset: 'USDT', balance: '-1.000000' }, { network: 'erc20', asset: 'USDT', balance: '-1.000000' }];
  kaptra.supplyNow = 50_000_000n;
  const r = await node.reserve({ fresh: true });
  assert.equal(r.backing, 48_000_000n);
  assert.equal(r.ok, false); // 2 USD short, tolerance 1
});

test('address fee: the operator carries it until the first deposit, which pays it back', async () => {
  const fees = { trc20: '6', bep20: '0.6', sol: '0.6', polygon: '0.6', erc20: '2' };
  const s = reserveSetup();
  const { kaptra, nova } = s;
  const node = new NodePayments({ store: s.node.store, kaptra, nova, secret: SECRET,
    config: { gateway: GW, denom: DENOM, fees, depositFees: fees, reserveCheck: true, reserveTolerance: '0',
      addressFees: { polygon: '1', erc20: '1' }, newAddressesPerDay: 2 } });
  nova.rows = [{ network: 'polygon', asset: 'USDT', balance: '0' }];
  const a = await node.depositAddress(ADDR, 'polygon');
  assert.equal(a.address_fee, '1');
  nova.rows[0].balance = '-1.000000'; // the node charged the project
  // asking again does not call the node or charge again
  const calls = nova.calls.length;
  assert.equal((await node.depositAddress(ADDR, 'polygon')).address, a.address);
  assert.equal(nova.calls.length, calls);
  let r = await node.reserve({ fresh: true });
  assert.equal(r.addressFees, 1_000_000n);
  assert.equal(r.ok, true); // the operator's cost does not pause payouts
  // the first deposit: 10 USDT, node fee 0, our tariff 0.6, address fee 1 -> 8.4 KUSDT
  const ev = { event: 'deposit', event_id: 'deposit-p1', network: 'polygon', asset: 'USDT', account_id: ADDR, amount: '10', credited: '10' };
  const raw = Buffer.from(JSON.stringify(ev));
  assert.equal(node.onCallback(raw, hmac(raw)), 'pending');
  nova.rows[0].balance = '9.000000';
  await node.mintPending();
  assert.equal(kaptra.supplyNow, 8_400_000n);
  assert.equal(node.store.data.nodeAddresses[`polygon:${ADDR}`].feePaid, true);
  r = await node.reserve({ fresh: true });
  assert.equal(r.addressFees, 0n);
  assert.equal(r.ok, true);
  // a second deposit pays no address fee
  const ev2 = { ...ev, event_id: 'deposit-p2' };
  const raw2 = Buffer.from(JSON.stringify(ev2));
  node.onCallback(raw2, hmac(raw2));
  nova.rows[0].balance = '19.000000';
  await node.mintPending();
  assert.equal(kaptra.supplyNow, 17_800_000n);
});

test('address fee: only so many new paid addresses a day; free networks are not limited', async () => {
  const fees = { trc20: '6', bep20: '0.6', sol: '0.6', polygon: '0.6', erc20: '2' };
  const { node } = setup({ fees, depositFees: fees, addressFees: { polygon: '1', erc20: '1' }, newAddressesPerDay: 1 });
  await node.depositAddress(ADDR, 'polygon');
  await assert.rejects(node.depositAddress(ADDR, 'erc20'), /used up for today/);
  assert.equal((await node.depositAddress(ADDR, 'polygon')).network, 'polygon'); // already issued
  assert.equal((await node.depositAddress(ADDR, 'trc20')).address_fee, '0');
});
