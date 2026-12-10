import test from 'node:test';
import assert from 'node:assert/strict';
import { decodeFunctionData, parseAbi, recoverTypedDataAddress, getAddress } from 'viem';
import { BaseUsdc, UsdcChain, parseUsdcMemo, depositPath } from '../src/baseusdc.mjs';
import { createServer } from '../src/server.mjs';
import { Store } from '../src/util.mjs';
import { ADDR, bech32 } from './helpers.mjs';

const GW = bech32('kptr', new Uint8Array(20).fill(7));
const OTHER = bech32('kptr', new Uint8Array(20).fill(9));
const DENOM = `factory/${GW}/kusdc`;
const MNEMONIC = 'test test test test test test test test test test test junk';
const HOT = '0x59c6995e998f97a5a0044966f0945389dc9e86dae88c7a8412f4603b6b78690d';
const DEST = '0x' + 'ab'.repeat(20);

// a Base stand-in: balances, logs, transactions that get mined when asked
function fakeChain() {
  const real = new UsdcChain({ network: 'base', rpc: 'http://unused', hotKey: HOT, mnemonic: MNEMONIC, confirmations: 3,
    publicClient: {}, walletClient: {} });
  const f = {
    network: 'base', usdc: real.usdc, confirmations: 3n, logRange: 100n, configured: true, hot: real.hot,
    block: 1000n, balances: new Map(), logs: [], sent: [], receipts: new Map(), n: 0,
    depositAccount: (k) => real.depositAccount(k),
    tip: async () => f.block,
    balance: async (a) => f.balances.get(a.toLowerCase()) || 0n,
    transfers: async (addrs, from, to) => {
      if (to - from > 50n) throw new Error('eth_getLogs block range too large');
      const set = new Set(addrs.map((a) => a.toLowerCase()));
      return f.logs.filter((l) => BigInt(l.block) >= from && BigInt(l.block) <= to && set.has(l.to.toLowerCase()));
    },
    signPayout: async (to, amount) => ({ raw: 'raw' + ++f.n, hash: '0xpay' + f.n, kind: 'payout', to, amount }),
    signSweep: async (k, amount) => ({ raw: 'raw' + ++f.n, hash: '0xsweep' + f.n, kind: 'sweep', k, amount }),
    send: async (raw) => { f.sent.push(raw); },
    receipt: async (h) => f.receipts.get(h) || null,
    // helpers for the tests
    credit(addr, amount) { f.balances.set(addr.toLowerCase(), (f.balances.get(addr.toLowerCase()) || 0n) + amount); },
  };
  return f;
}

function fakeKaptra() {
  const k = { key: 'gateway', supplyV: 0n, sent: [], txList: [], memos: new Set(), n: 0 };
  k.supply = async () => k.supplyV;
  k.findByMemo = async (_s, memo) => (k.memos.has(memo) ? { txhash: 'OLD' } : null);
  k.txs = async () => ({ txs: k.txList.splice(0) });
  k.send = async (args, { memo } = {}) => {
    k.sent.push({ args, memo });
    k.memos.add(memo);
    if (args[1] === 'mint') k.supplyV += BigInt(args[2].replace(DENOM, ''));
    if (args[1] === 'burn') k.supplyV -= BigInt(args[2].replace(DENOM, ''));
    return { txhash: 'K' + ++k.n, code: 0 };
  };
  return k;
}

function setup(cfg = {}) {
  const chain = fakeChain(), kaptra = fakeKaptra(), store = new Store(null);
  const u = new BaseUsdc({ store, kaptra, chain, config: { gateway: GW, denom: DENOM, prefix: 'kptr', reserveCheck: true, ...cfg } });
  return { chain, kaptra, store, u };
}

test('memo and deposit path', () => {
  assert.deepEqual(parseUsdcMemo('withdraw base ' + DEST), { address: getAddress(DEST) });
  assert.deepEqual(parseUsdcMemo(' Withdraw BASE ' + DEST.toUpperCase().replace('0X', '0x')), { address: getAddress(DEST) });
  assert.equal(parseUsdcMemo('withdraw trc20 ' + DEST), null);
  assert.equal(parseUsdcMemo('withdraw base 0x12'), null);
  assert.match(depositPath(ADDR), /^m\/44'\/60'\/7'\/\d+'\/\d+'$/);
  assert.equal(depositPath(ADDR), depositPath(ADDR));
  assert.notEqual(depositPath(ADDR), depositPath(OTHER));
});

test('deposit address is fixed per Kaptra address and differs between accounts', () => {
  const { u } = setup();
  const a = u.depositAddress(ADDR).address;
  assert.equal(u.depositAddress(ADDR).address, a);
  assert.notEqual(u.depositAddress(OTHER).address, a);
  const again = setup().u.depositAddress(ADDR).address; // recomputed without the old file
  assert.equal(again, a);
  assert.throws(() => u.depositAddress('kptr1bad'), /not valid/);
});

test('sweep signature is a valid USDC transferWithAuthorization from the deposit address', async () => {
  const captured = [];
  const pub = { readContract: async ({ functionName }) => (functionName === 'name' ? 'USD Coin' : '2') };
  const wallet = { prepareTransactionRequest: async (r) => { captured.push(r); return { ...r, nonce: 4, type: 'eip1559', chainId: 8453, gas: 90000n, maxFeePerGas: 1n, maxPriorityFeePerGas: 1n }; },
    signTransaction: async () => '0x02aa' };
  const c = new UsdcChain({ network: 'base', rpc: 'http://unused', hotKey: HOT, mnemonic: MNEMONIC, publicClient: pub, walletClient: wallet });
  const s = await c.signSweep(ADDR, 5_000_000n);
  assert.equal(s.nonce, 4);
  const { functionName, args } = decodeFunctionData({ abi: parseAbi(['function transferWithAuthorization(address from, address to, uint256 value, uint256 validAfter, uint256 validBefore, bytes32 nonce, uint8 v, bytes32 r, bytes32 s)']), data: captured[0].data });
  assert.equal(functionName, 'transferWithAuthorization');
  const [from, to, value, validAfter, validBefore, nonce, v, r, sig] = args;
  assert.equal(from, c.depositAccount(ADDR).address);
  assert.equal(to, c.hot.address);
  assert.equal(value, 5_000_000n);
  assert.equal(captured[0].to, c.usdc);
  const signer = await recoverTypedDataAddress({
    domain: { name: 'USD Coin', version: '2', chainId: 8453, verifyingContract: c.usdc }, primaryType: 'TransferWithAuthorization',
    types: { TransferWithAuthorization: [{ name: 'from', type: 'address' }, { name: 'to', type: 'address' }, { name: 'value', type: 'uint256' },
      { name: 'validAfter', type: 'uint256' }, { name: 'validBefore', type: 'uint256' }, { name: 'nonce', type: 'bytes32' }] },
    message: { from, to, value, validAfter, validBefore, nonce },
    signature: { r, s: sig, v: BigInt(v) },
  });
  assert.equal(signer, from);
  assert.ok([27, 28].includes(v));
});

test('deposit: waits for confirmations, mints once, sweeps to the hot wallet', async () => {
  const { chain, kaptra, u, store } = setup();
  await u.scanBase(); // first start: cursor at the tip
  const dep = u.depositAddress(ADDR).address;
  chain.logs.push({ id: '0xt1:0', tx: '0xt1', from: DEST, to: dep, amount: 25_000_000n, block: 1001 });
  chain.logs.push({ id: '0xt2:3', tx: '0xt2', from: DEST, to: dep, amount: 500_000n, block: 1001 }); // below the minimum
  chain.credit(dep, 25_500_000n);
  chain.block = 1002n; // 1001 has only 2 confirmations of 3
  await u.scanBase();
  assert.equal(Object.keys(store.data.usdcDeposits).length, 0);
  chain.block = 1003n;
  await u.scanBase();
  await u.scanBase();
  assert.equal(store.data.usdcDeposits['0xt1:0'].status, 'pending');
  assert.equal(store.data.usdcDeposits['0xt2:3'].status, 'ignored');
  await u.mintPending();
  await u.mintPending();
  assert.equal(kaptra.sent.length, 1);
  assert.deepEqual(kaptra.sent[0].args, ['tokenfactory', 'mint', `25000000${DENOM}`, ADDR]);
  assert.equal(kaptra.sent[0].memo, 'usdc:0xt1:0');
  // sweep the whole balance, one transaction at a time
  await u.hotWork();
  assert.equal(store.data.usdcTx.kind, 'sweep');
  assert.equal(chain.sent.length, 1);
  await u.hotWork(); // still in flight: nothing new
  assert.equal(chain.sent.length, 1);
  chain.receipts.set(store.data.usdcTx.hash, { ok: true, deep: true });
  chain.balances.set(dep.toLowerCase(), 0n);
  chain.credit(chain.hot.address, 25_500_000n);
  await u.hotWork();
  assert.equal(store.data.usdcTx, null);
  assert.equal(store.data.usdcAddresses[ADDR].dirty, false);
  const r = await u.reserve({ fresh: true });
  assert.equal(r.backing, 25_500_000n);
  assert.equal(r.tokens, 25_000_000n);
  assert.ok(r.ok);
});

test('wide log ranges shrink until the node accepts them', async () => {
  const { chain, u, store } = setup();
  await u.scanBase();
  const dep = u.depositAddress(ADDR).address;
  chain.block = 1400n;
  chain.logs.push({ id: '0xa:1', tx: '0xa', from: DEST, to: dep, amount: 2_000_000n, block: 1300 });
  await u.scanBase();
  assert.ok(u._range <= 50n);
  while (store.data.usdcCursor.block < 1398) await u.scanBase();
  assert.equal(store.data.usdcDeposits['0xa:1'].status, 'pending');
});

test('no mint without the USDC on Base (reserve check)', async () => {
  const { chain, kaptra, u, store } = setup();
  await u.scanBase();
  const dep = u.depositAddress(ADDR).address;
  chain.logs.push({ id: '0xf:0', tx: '0xf', from: DEST, to: dep, amount: 9_000_000n, block: 1001 });
  chain.block = 1010n;
  await u.scanBase();
  kaptra.supplyV = 5_000_000n; // someone holds KUSDC that is not on Base
  await u.mintPending();
  assert.equal(kaptra.sent.length, 0);
  assert.match(store.data.usdcDeposits['0xf:0'].lastError, /reserve/);
  chain.credit(dep, 9_000_000n);
  chain.credit(chain.hot.address, 5_000_000n);
  await u.mintPending();
  assert.equal(kaptra.sent.length, 1);
});

test('withdrawal: fee, limits, payout, burn after it is final; bad memo is refunded', async () => {
  const { chain, kaptra, u, store } = setup({ withdrawFee: '0.1', maxWithdraw: '200', dailyCap: '1000' });
  chain.credit(chain.hot.address, 500_000_000n);
  kaptra.supplyV = 400_000_000n;
  const tx = (hash, amount, memo, from = ADDR) => ({ txhash: hash, height: '50', code: 0, tx: { body: { memo, messages: [
    { '@type': '/cosmos.bank.v1beta1.MsgSend', from_address: from, to_address: GW, amount: [{ denom: DENOM, amount: String(amount) }] }] } } });
  kaptra.txList.push(tx('W1', 10_000_000, 'withdraw base ' + DEST), tx('W2', 300_000_000, 'withdraw base ' + DEST),
    tx('W3', 5_000_000, 'send it to me', OTHER), tx('W4', 1_050_000, 'withdraw base ' + DEST));
  await u.scanKaptra();
  await u.process();
  await u.process();
  const W = store.data.usdcWithdrawals;
  assert.equal(W.W1.status, 'paying');
  assert.equal(W.W1.payout, '9900000');
  assert.equal(W.W2.status, 'held');
  assert.equal(W.W3.status, 'refunded');
  assert.equal(W.W4.status, 'refunded'); // 1.05 - 0.1 < 1 minimum
  const refund = kaptra.sent.find((s) => s.memo === 'usdc-refund:W3');
  assert.deepEqual(refund.args, ['bank', 'send', 'gateway', OTHER, `5000000${DENOM}`]);

  await u.hotWork();
  assert.equal(store.data.usdcTx.kind, 'payout');
  const h = store.data.usdcTx.hash;
  chain.receipts.set(h, { ok: true, deep: false });
  await u.hotWork();
  assert.equal(W.W1.status, 'paying');
  chain.receipts.set(h, { ok: true, deep: true });
  await u.hotWork();
  assert.equal(W.W1.status, 'burn');
  await u.process();
  assert.equal(W.W1.status, 'done');
  assert.ok(kaptra.sent.some((s) => s.memo === 'usdc-burn:W1' && s.args[2] === `10000000${DENOM}`));

  u.approve('W2');
  await u.process();
  assert.equal(W.W2.status, 'paying');
  await u.hotWork();
  chain.receipts.set(store.data.usdcTx.hash, { ok: false, deep: true });
  await u.hotWork();
  assert.equal(W.W2.status, 'refund');
  await u.process();
  assert.equal(W.W2.status, 'refunded');
});

test('a crash after signing resends the same payout, never a second one', async () => {
  const { chain, u, store } = setup();
  chain.credit(chain.hot.address, 50_000_000n);
  store.data.usdcWithdrawals.X = { id: 'X', status: 'paying', amount: '5000000', payout: '4900000', address: getAddress(DEST), sender: ADDR };
  chain.send = async () => { throw new Error('connection reset'); };
  await u.hotWork();
  const first = store.data.usdcTx;
  assert.ok(first);
  const u2 = new BaseUsdc({ store: new Store(null), kaptra: u.kaptra, chain, config: u.config });
  u2.store.data = JSON.parse(JSON.stringify(store.data));
  u2.store.data.usdcTx.sent = 0;
  const sent = [];
  chain.send = async (raw) => { sent.push(raw); };
  await u2.hotWork();
  assert.deepEqual(sent, [first.raw]);
  assert.equal(chain.n, 1);
});

test('HTTP routes', async () => {
  const { u } = setup();
  const srv = createServer({ info: async () => ({}) }, { usdc: u });
  await new Promise((r) => srv.listen(0, '127.0.0.1', r));
  const url = `http://127.0.0.1:${srv.address().port}/api/gateway/usdc/`;
  try {
    const a = await (await fetch(url + 'address', { method: 'POST', body: JSON.stringify({ address: ADDR }) })).json();
    assert.equal(a.address, u.depositAddress(ADDR).address);
    assert.equal(a.network, 'base');
    const bad = await fetch(url + 'address', { method: 'POST', body: JSON.stringify({ address: 'nope' }) });
    assert.equal(bad.status, 400);
    const i = await (await fetch(url + 'info')).json();
    assert.equal(i.enabled, true);
    assert.equal(i.withdraw_memo, 'withdraw base <0x address>');
    assert.equal((await fetch(url + 'withdrawal/ABC')).status, 404);
    assert.deepEqual((await (await fetch(url + 'deposits/' + ADDR)).json()).deposits, []);
  } finally { srv.close(); }
});
