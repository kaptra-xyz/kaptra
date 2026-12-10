#!/usr/bin/env node
// Admin commands for USDC on Base (run by deploy/server-gateway.sh):
//   usdc-cli.mjs new-keys                  prints a fresh hot key and deposit seed (KEY=VALUE lines)
//   usdc-cli.mjs check-rpc <url>           the URL answers and is the expected Base network
//   usdc-cli.mjs status                    hot wallet, gas, reserve against KUSDC in circulation
//   usdc-cli.mjs address <kptr1...>        the Base deposit address of a Kaptra account
//   usdc-cli.mjs list                      recent deposits and withdrawals
//   usdc-cli.mjs approve|reject <kaptra tx>  decide a held withdrawal (stop the service first)
// Settings come from /etc/kaptra/gateway.env; the process environment wins.
import fs from 'node:fs';
import { generatePrivateKey, generateMnemonic, english } from 'viem/accounts';
import { createPublicClient, http, formatEther } from 'viem';
import { Store, fromMicro } from './util.mjs';
import { BaseUsdc, UsdcChain } from './baseusdc.mjs';
import { Kaptra } from './kaptra.mjs';

const file = {};
try {
  for (const l of fs.readFileSync(process.env.GATEWAY_ENV || '/etc/kaptra/gateway.env', 'utf8').split('\n')) {
    const m = l.match(/^([A-Z0-9_]+)=(.*)$/);
    if (m) file[m[1]] = m[2];
  }
} catch { /* environment only */ }
const E = (k, d) => process.env[k] || file[k] || d;
const hex = (k) => (k ? (k.startsWith('0x') ? k : '0x' + k) : undefined);
const [cmd, a] = process.argv.slice(2);
const CHAIN_IDS = { base: 8453, 'base-sepolia': 84532 };

function service() {
  const chain = new UsdcChain({ network: E('USDC_NETWORK', 'base'), rpc: E('USDC_RPC'), hotKey: hex(E('USDC_HOT_KEY')), mnemonic: E('USDC_DEPOSIT_MNEMONIC'),
    confirmations: Number(E('USDC_CONFIRMATIONS', 5)) });
  const kaptra = new Kaptra({ rest: E('KAPTRA_REST', 'http://127.0.0.1:1317'), key: E('KAPTRA_KEY', 'gateway') });
  const store = new Store(E('GATEWAY_STATE', '/var/lib/kaptra/gateway/state.json'));
  return new BaseUsdc({ store, kaptra, chain, config: { gateway: E('USDC_GATEWAY_ADDRESS'), denom: E('USDC_DENOM'), prefix: 'kptr',
    reserveTolerance: E('USDC_RESERVE_TOLERANCE', '0') } });
}

try {
  if (cmd === 'new-keys') {
    console.log(`USDC_HOT_KEY=${generatePrivateKey()}`);
    console.log(`USDC_DEPOSIT_MNEMONIC=${generateMnemonic(english, 256)}`);
  } else if (cmd === 'check-rpc') {
    const net = E('USDC_NETWORK', 'base');
    const pub = createPublicClient({ transport: http(a, { timeout: 15_000, retryCount: 0 }) });
    const id = await pub.getChainId();
    if (id !== CHAIN_IDS[net]) throw new Error(`this node is chain ${id}, expected ${net} (${CHAIN_IDS[net]})`);
    const tip = await pub.getBlockNumber();
    console.log(`OK: ${net} (chain ${id}), block ${tip}`);
  } else if (cmd === 'status') {
    const s = service();
    const c = s.chain;
    console.log(`Network:        ${c.network}, USDC contract ${c.usdc}`);
    console.log(`Hot wallet:     ${c.hot.address}`);
    const gas = await c.gas();
    console.log(`  ETH for gas:  ${formatEther(gas)}${gas < 500_000_000_000_000n ? '   <-- LOW: send about 0.002 ETH on Base to this address' : ''}`);
    console.log(`  USDC:         ${fromMicro(await c.balance(c.hot.address))}`);
    const r = await s.reserve({ fresh: true });
    console.log(`USDC held (hot wallet + deposit addresses not swept yet): ${fromMicro(r.backing)}`);
    console.log(`KUSDC in circulation: ${fromMicro(r.tokens)}   (token ${s.config.denom})`);
    console.log(r.ok ? `OK: covered, surplus ${fromMicro(r.backing - r.tokens)} USDC` : `NOT COVERED: short by ${fromMicro(r.tokens - r.backing)} USDC. Minting and payouts are paused.`);
    const st = s.store.data;
    console.log(`Deposit addresses issued: ${Object.keys(st.usdcAddresses || {}).length}; last Base block read: ${st.usdcCursor?.block || '-'}`);
    if (st.usdcTx) console.log(`In flight on Base: ${st.usdcTx.kind} ${st.usdcTx.hash}`);
  } else if (cmd === 'address') {
    // through the running service, so it starts watching the address
    const listen = E('GATEWAY_LISTEN', '127.0.0.1:8091');
    const res = await fetch(`http://${listen}/api/gateway/usdc/address`, { method: 'POST', body: JSON.stringify({ address: a }) });
    const r = await res.json();
    if (!res.ok) throw new Error(r.error || `HTTP ${res.status}`);
    console.log(`Base USDC deposit address of ${a}: ${r.address}`);
  } else if (cmd === 'list') {
    const st = service().store.data;
    const ds = Object.values(st.usdcDeposits || {}).sort((x, y) => x.block - y.block).slice(-20);
    console.log(`Deposits (last ${ds.length}):`);
    for (const d of ds) console.log(`  block ${d.block} ${fromMicro(d.amount)} USDC ${d.from} -> ${d.account} ${d.status} ${d.kaptraTx || ''} ${d.note || d.lastError || ''}`);
    const ws = Object.values(st.usdcWithdrawals || {}).sort((x, y) => x.created - y.created).slice(-20);
    console.log(`Withdrawals (last ${ws.length}):`);
    for (const w of ws) console.log(`  ${w.id.slice(0, 12)}… ${w.status.padEnd(8)} ${fromMicro(w.amount)} -> ${w.address || '?'} ${w.payoutTx || ''} ${w.reason || w.lastError || ''}`);
  } else if (cmd === 'approve' || cmd === 'reject') {
    const s = service();
    const id = Object.keys(s.store.data.usdcWithdrawals || {}).find((k) => a && a.length >= 8 && k.toLowerCase().startsWith(a.toLowerCase()));
    if (!id) throw new Error('no withdrawal ' + a);
    s[cmd](id);
    console.log(`${id}: ${cmd === 'approve' ? 'approved, the service pays it out' : 'rejected, the service sends the tokens back'}`);
  } else {
    console.error('usage: usdc-cli.mjs new-keys | check-rpc <url> | status | address <kptr1...> | list | approve|reject <kaptra tx hash>');
    process.exit(2);
  }
} catch (e) {
  console.error('error:', e.shortMessage || e.message);
  process.exit(1);
}
