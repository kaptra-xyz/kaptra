#!/usr/bin/env node
// Kaptra USDC gateway service. Settings come from the environment
// (deploy/server-gateway.sh writes them to /etc/kaptra/gateway.env):
//
//   GATEWAY_LISTEN        [127.0.0.1:8091]
//   GATEWAY_STATE         [/var/lib/kaptra/gateway/state.json]
//   GATEWAY_PUBLIC_URL    [https://buy.kaptra.xyz]
//   GATEWAY_MIN_USD, GATEWAY_MAX_USD   [5, 1000]
//   GATEWAY_TEST_CREDITS  [auto]  1 = credit Stripe test-mode payments as "stripe-test"
//                                 dollars (test networks only); auto = on with an sk_test_ key
//   KAPTRA_BIN [kaptrad]  KAPTRA_HOME [/var/lib/kaptra/node0]  KAPTRA_KEY [gateway]
//   KAPTRA_KEYRING [test] KAPTRA_CHAIN_ID [kaptra-testnet-1]
//   KAPTRA_NODE [tcp://127.0.0.1:26657]  KAPTRA_REST [http://127.0.0.1:1317]
//   BASE_NETWORK [base-sepolia] (or base)  BASE_RPC [public RPC]  BASE_CONFIRMATIONS [3]
//   BASE_PRIVATE_KEY      hot wallet: receives USDC from Stripe, pays withdrawals
//   STRIPE_SECRET_KEY, STRIPE_PUBLISHABLE_KEY, STRIPE_WEBHOOK_SECRET
//   STRIPE_ONRAMP_VERSION [2026-11-18.endive]  STRIPE_ONRAMP_WALLET_KEY [base_network]
//   Our payment node (USDT TRC20 / Solana / BEP20, see src/nodepay.mjs):
//   NODE_API_URL  NODE_API_KEY  NODE_API_SECRET
//   NODE_GATEWAY_ADDRESS (Kaptra address of KAPTRA_KEY)  NODE_DENOM (factory/<gateway>/kusdt)
//   NODE_ASSETS [USDT]  NODE_FEE_TRC20 [6]  NODE_FEE_BEP20 [0.6]  NODE_FEE_SOL [0.6] (payouts)
//   NODE_DEPOSIT_FEE_TRC20 [6]  NODE_DEPOSIT_FEE_BEP20 [0.6]  NODE_DEPOSIT_FEE_SOL [0.6] (deposits)
//   NODE_FEE_POLYGON, NODE_DEPOSIT_FEE_POLYGON, NODE_FEE_ERC20, NODE_DEPOSIT_FEE_ERC20: no default, network off until set
//   NODE_MIN_WITHDRAW [1]  NODE_MAX_WITHDRAW [500]  NODE_DAILY_CAP [2000]  NODE_START_HEIGHT [0]
//   NODE_RESERVE_CHECK [1]  mint and pay out only while all KUSDT is backed by USDT on the node
//   NODE_RESERVE_TOLERANCE [1] USD
//   NODE_ADDRESS_FEE_<NET> (what the node charges for a new deposit address, default [0] = off):
//     the client pays it back on the first deposit to that address
//   NODE_NEW_ADDRESSES_PER_DAY [20] new paid deposit addresses a day
//   Real USDC on Base without Stripe (see src/baseusdc.mjs), off until all of these are set:
//   USDC_RPC (Base node URL, e.g. QuickNode)  USDC_HOT_KEY  USDC_DEPOSIT_MNEMONIC  USDC_DENOM (factory/<gateway>/kusdc)
//   USDC_GATEWAY_ADDRESS (Kaptra address of KAPTRA_KEY)  USDC_NETWORK [base]  USDC_CONFIRMATIONS [5]  USDC_LOG_RANGE [500]
//   USDC_START_BLOCK [now]  USDC_START_HEIGHT [0]  USDC_MIN_DEPOSIT [1]  USDC_WITHDRAW_FEE [0.1]  USDC_MIN_WITHDRAW [1]
//   USDC_MAX_WITHDRAW [200]  USDC_DAILY_CAP [1000] (above: held for the admin)  USDC_SWEEP_MIN [1]
//   USDC_RESERVE_CHECK [1]  USDC_RESERVE_TOLERANCE [0]  USDC_PAUSED [0]  USDC_POLL_SECONDS [15]
import http from 'node:http';
import { Store } from './util.mjs';
import { Stripe, verifyWebhook } from './stripe.mjs';
import { Kaptra } from './kaptra.mjs';
import { Base } from './base.mjs';
import { Gateway } from './service.mjs';
import { NovaRed } from './novared.mjs';
import { NodePayments } from './nodepay.mjs';
import { BaseUsdc, UsdcChain } from './baseusdc.mjs';

export function createServer(gw, { webhookSecret, maxPerMinute = 10, node = null, usdc = null } = {}) {
  const hits = new Map();
  const limited = (ip) => {
    const now = Date.now();
    const list = (hits.get(ip) || []).filter((t) => now - t < 60_000);
    list.push(now);
    hits.set(ip, list);
    return list.length > maxPerMinute;
  };
  const send = (res, code, obj) => {
    res.writeHead(code, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' });
    res.end(JSON.stringify(obj));
  };
  const body = (req, max = 1 << 20) => new Promise((resolve, reject) => {
    let size = 0; const chunks = [];
    req.on('data', (c) => { size += c.length; if (size > max) { reject(new Error('too large')); req.destroy(); } else chunks.push(c); });
    req.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
    req.on('error', reject);
  });

  return http.createServer(async (req, res) => {
    const url = new URL(req.url, 'http://x');
    // nginx sets X-Real-IP from Cloudflare's header only for Cloudflare's addresses
    // (real_ip_from); CF-Connecting-IP itself can be typed by anyone who calls
    // the server's IP directly, so it must not pick the rate-limit bucket
    const ip = req.headers['x-real-ip'] || req.socket.remoteAddress;
    try {
      if (req.method === 'GET' && url.pathname === '/api/gateway/info') return send(res, 200, await gw.info());
      if (req.method === 'GET' && url.pathname.startsWith('/api/gateway/order/')) {
        const v = gw.orderView(url.pathname.split('/').pop());
        return v ? send(res, 200, v) : send(res, 404, { error: 'order not found' });
      }
      if (req.method === 'POST' && url.pathname === '/api/gateway/order') {
        if (limited(ip)) return send(res, 429, { error: 'Too many requests, try again in a minute' });
        const j = JSON.parse((await body(req, 4096)) || '{}');
        return send(res, 200, await gw.createOrder({ address: j.address, amount: j.amount, method: j.method, customerIp: ip }));
      }
      if (usdc && url.pathname.startsWith('/api/gateway/usdc/')) {
        const sub = url.pathname.slice('/api/gateway/usdc/'.length);
        if (req.method === 'GET' && sub === 'info') return send(res, 200, await usdc.info());
        if (req.method === 'GET' && sub.startsWith('withdrawal/')) {
          const v = usdc.withdrawalView(sub.split('/').pop().toUpperCase());
          return v ? send(res, 200, v) : send(res, 404, { error: 'withdrawal not found yet' });
        }
        if (req.method === 'GET' && sub.startsWith('deposits/')) return send(res, 200, { deposits: usdc.depositsOf(sub.split('/').pop()) });
        if (req.method === 'POST' && sub === 'address') {
          if (limited(ip)) return send(res, 429, { error: 'Too many requests, try again in a minute' });
          const j = JSON.parse((await body(req, 4096)) || '{}');
          return send(res, 200, usdc.depositAddress(j.address));
        }
        return send(res, 404, { error: 'not found' });
      }
      if (node && url.pathname.startsWith('/api/gateway/node/')) {
        const sub = url.pathname.slice('/api/gateway/node/'.length);
        if (req.method === 'GET' && sub === 'info') return send(res, 200, await node.info());
        if (req.method === 'GET' && sub.startsWith('withdrawal/')) {
          const v = node.withdrawalView(sub.split('/').pop().toUpperCase());
          return v ? send(res, 200, v) : send(res, 404, { error: 'withdrawal not found yet' });
        }
        if (req.method === 'POST' && sub === 'address') {
          if (limited(ip)) return send(res, 429, { error: 'Too many requests, try again in a minute' });
          const j = JSON.parse((await body(req, 4096)) || '{}');
          return send(res, 200, await node.depositAddress(j.address, j.network));
        }
        if (req.method === 'POST' && sub === 'callback') {
          const raw = await body(req, 65536);
          let result;
          try { result = node.onCallback(Buffer.from(raw, 'utf8'), req.headers['x-signature']); } catch (e) { return send(res, 403, { error: e.message }); }
          return send(res, 200, { received: true, result });
        }
        return send(res, 404, { error: 'not found' });
      }
      if (req.method === 'POST' && url.pathname === '/api/gateway/stripe-webhook') {
        const raw = await body(req);
        let ev;
        try { ev = verifyWebhook(raw, req.headers['stripe-signature'], webhookSecret); } catch (e) { return send(res, 400, { error: e.message }); }
        return send(res, 200, { received: true, result: gw.handleEvent(ev) });
      }
      send(res, 404, { error: 'not found' });
    } catch (e) {
      if (e.user) return send(res, 400, { error: e.message });
      console.error(new Date().toISOString(), req.method, url.pathname, e);
      send(res, e.status === 400 ? 400 : 502, { error: e.code === 'crypto_onramp_unsupported_country' ? 'Card purchases are not available in your country yet' : e.message });
    }
  });
}

function loop(name, fn, ms) {
  let busy = false;
  setInterval(async () => {
    if (busy) return;
    busy = true;
    try { await fn(); } catch (e) { console.error(new Date().toISOString(), name, e.message); } finally { busy = false; }
  }, ms);
}

if (import.meta.url === `file://${process.argv[1]}`) {
  const E = (k, d) => (process.env[k] === undefined || process.env[k] === '' ? d : process.env[k]);
  const stripe = new Stripe({
    secretKey: E('STRIPE_SECRET_KEY'), onrampVersion: E('STRIPE_ONRAMP_VERSION', '2026-11-18.endive'),
    walletKey: E('STRIPE_ONRAMP_WALLET_KEY', 'base_network'),
  });
  const network = E('BASE_NETWORK', 'base-sepolia');
  const testCreditsSetting = E('GATEWAY_TEST_CREDITS', 'auto');
  const testCredits = network !== 'base' && (testCreditsSetting === '1' || (testCreditsSetting === 'auto' && stripe.testMode));
  const kaptra = new Kaptra({
    bin: E('KAPTRA_BIN', 'kaptrad'), home: E('KAPTRA_HOME', '/var/lib/kaptra/node0'), key: E('KAPTRA_KEY', 'gateway'),
    keyring: E('KAPTRA_KEYRING', 'test'), chainId: E('KAPTRA_CHAIN_ID', 'kaptra-testnet-1'),
    node: E('KAPTRA_NODE', 'tcp://127.0.0.1:26657'), rest: E('KAPTRA_REST', 'http://127.0.0.1:1317'),
  });
  const pk = E('BASE_PRIVATE_KEY');
  const base = new Base({
    network, rpc: E('BASE_RPC', network === 'base' ? 'https://mainnet.base.org' : 'https://sepolia.base.org'),
    privateKey: pk ? (pk.startsWith('0x') ? pk : '0x' + pk) : undefined, confirmations: Number(E('BASE_CONFIRMATIONS', 3)),
  });
  const gw = new Gateway({
    store: new Store(E('GATEWAY_STATE', '/var/lib/kaptra/gateway/state.json')), stripe, kaptra, base,
    config: {
      minUsd: Number(E('GATEWAY_MIN_USD', 5)), maxUsd: Number(E('GATEWAY_MAX_USD', 1000)), testCredits,
      publicUrl: E('GATEWAY_PUBLIC_URL', 'https://buy.kaptra.xyz').replace(/\/$/, ''),
      publishableKey: E('STRIPE_PUBLISHABLE_KEY'), prefix: 'kptr',
    },
  });
  const nova = new NovaRed({ url: E('NODE_API_URL'), key: E('NODE_API_KEY'), secret: E('NODE_API_SECRET') });
  const node = new NodePayments({
    store: gw.store, kaptra, nova, secret: E('NODE_API_SECRET'),
    config: {
      gateway: E('NODE_GATEWAY_ADDRESS'), denom: E('NODE_DENOM'), prefix: 'kptr',
      assets: E('NODE_ASSETS', 'USDT').split(',').map((s) => s.trim()).filter(Boolean),
      // Polygon and Ethereum have no default tariff: they switch on once both fees are set
      depositFees: { trc20: E('NODE_DEPOSIT_FEE_TRC20', '6'), bep20: E('NODE_DEPOSIT_FEE_BEP20', '0.6'), sol: E('NODE_DEPOSIT_FEE_SOL', '0.6'),
        polygon: E('NODE_DEPOSIT_FEE_POLYGON'), erc20: E('NODE_DEPOSIT_FEE_ERC20') },
      fees: { trc20: E('NODE_FEE_TRC20', '6'), bep20: E('NODE_FEE_BEP20', '0.6'), sol: E('NODE_FEE_SOL', '0.6'),
        polygon: E('NODE_FEE_POLYGON'), erc20: E('NODE_FEE_ERC20') },
      minWithdraw: E('NODE_MIN_WITHDRAW', '1'), maxWithdraw: E('NODE_MAX_WITHDRAW', '500'), dailyCap: E('NODE_DAILY_CAP', '2000'),
      startHeight: Number(E('NODE_START_HEIGHT', 0)),
      reserveCheck: E('NODE_RESERVE_CHECK', '1') !== '0', reserveTolerance: E('NODE_RESERVE_TOLERANCE', '1'),
      addressFees: { trc20: E('NODE_ADDRESS_FEE_TRC20', '0'), bep20: E('NODE_ADDRESS_FEE_BEP20', '0'), sol: E('NODE_ADDRESS_FEE_SOL', '0'),
        polygon: E('NODE_ADDRESS_FEE_POLYGON', '0'), erc20: E('NODE_ADDRESS_FEE_ERC20', '0') },
      newAddressesPerDay: Number(E('NODE_NEW_ADDRESSES_PER_DAY', 20)),
    },
  });
  const hex = (k) => (k ? (k.startsWith('0x') ? k : '0x' + k) : undefined);
  const usdcRpc = E('USDC_RPC');
  const usdc = new BaseUsdc({
    store: gw.store, kaptra,
    chain: usdcRpc ? new UsdcChain({ network: E('USDC_NETWORK', 'base'), rpc: usdcRpc, hotKey: hex(E('USDC_HOT_KEY')), mnemonic: E('USDC_DEPOSIT_MNEMONIC'),
      confirmations: Number(E('USDC_CONFIRMATIONS', 5)), logRange: Number(E('USDC_LOG_RANGE', 500)) }) : null,
    config: {
      gateway: E('USDC_GATEWAY_ADDRESS'), denom: E('USDC_DENOM'), prefix: 'kptr',
      startBlock: Number(E('USDC_START_BLOCK', 0)), startHeight: Number(E('USDC_START_HEIGHT', 0)),
      minDeposit: E('USDC_MIN_DEPOSIT', '1'), withdrawFee: E('USDC_WITHDRAW_FEE', '0.1'), minWithdraw: E('USDC_MIN_WITHDRAW', '1'),
      maxWithdraw: E('USDC_MAX_WITHDRAW', '200'), dailyCap: E('USDC_DAILY_CAP', '1000'), sweepMin: E('USDC_SWEEP_MIN', '1'),
      reserveCheck: E('USDC_RESERVE_CHECK', '1') !== '0', reserveTolerance: E('USDC_RESERVE_TOLERANCE', '0'), paused: E('USDC_PAUSED', '0') === '1',
    },
  });
  const [host, port] = E('GATEWAY_LISTEN', '127.0.0.1:8091').split(':');
  createServer(gw, { webhookSecret: E('STRIPE_WEBHOOK_SECRET'), node, usdc }).listen(Number(port), host, () => {
    console.log(`gateway on ${host}:${port}; Base ${network} deposit ${base.address || '(no key)'}; Stripe ${stripe.key ? (stripe.testMode ? 'test' : 'LIVE') : 'off'}; test credits ${testCredits ? 'on' : 'off'}`);
  });
  loop('credit', () => gw.creditPaid(), 5_000);
  if (base.address) loop('withdraw', () => gw.payWithdrawals(), 15_000);
  if (node.enabled) {
    console.log(`payment node ${nova.url}: token ${node.config.denom}, gateway ${node.config.gateway}`);
    loop('node-mint', () => node.mintPending(), 5_000);
    loop('node-withdraw', async () => { await node.scan(); await node.process(); }, 10_000);
  } else console.log('payment node: off (deploy/server-gateway.sh node-setup)');
  if (usdc.enabled) {
    console.log(`USDC on ${usdc.chain.network}: token ${usdc.config.denom}, hot wallet ${usdc.chain.hot.address}${usdc.config.paused ? ' (PAUSED)' : ''}`);
    const every = Number(E('USDC_POLL_SECONDS', 15)) * 1000; // each round reads the Base node 2-3 times
    loop('usdc-in', async () => { await usdc.scanBase(); await usdc.mintPending(); }, every);
    loop('usdc-out', async () => { await usdc.scanKaptra(); await usdc.process(); await usdc.hotWork(); }, every);
  } else console.log('USDC on Base: off (deploy/server-gateway.sh usdc-setup)');
}
