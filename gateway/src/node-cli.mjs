#!/usr/bin/env node
// Admin commands for the payment node (run by deploy/server-gateway.sh):
//   node-cli.mjs balance                     balances of the project on the node
//   node-cli.mjs address <net> <kptr1...>    deposit address of a Kaptra account (trc20, sol, bep20)
//   node-cli.mjs list                        recent deposits and withdrawals the service handled
//   node-cli.mjs reserve                     KUSDT in circulation against USDT on the node
//   node-cli.mjs approve|reject <kaptra tx>  decide a held withdrawal (stop the service first)
// Settings come from the environment (/etc/kaptra/gateway.env).
import { NovaRed } from './novared.mjs';
import { signedMicro } from './nodepay.mjs';
import fs from 'node:fs';
import { Store, fromMicro, toMicro } from './util.mjs';

// KEY=VALUE lines read as typed (no shell quoting), the process environment wins
const file = {};
try {
  for (const l of fs.readFileSync(process.env.GATEWAY_ENV || '/etc/kaptra/gateway.env', 'utf8').split('\n')) {
    const m = l.match(/^([A-Z0-9_]+)=(.*)$/);
    if (m) file[m[1]] = m[2];
  }
} catch { /* not readable: environment only */ }
const E = (k, d) => process.env[k] || file[k] || d;
const nova = new NovaRed({ url: E('NODE_API_URL'), key: E('NODE_API_KEY'), secret: E('NODE_API_SECRET') });
const [cmd, a, b] = process.argv.slice(2);
const state = () => new Store(E('GATEWAY_STATE', '/var/lib/kaptra/gateway/state.json'));

try {
  if (cmd === 'balance') {
    const rows = await nova.balance();
    console.log('network  asset  balance           reserved          available');
    for (const r of rows) console.log(`${r.network.padEnd(8)} ${r.asset.padEnd(6)} ${String(r.balance).padEnd(17)} ${String(r.reserved).padEnd(17)} ${r.available}`);
  } else if (cmd === 'address') {
    const r = await nova.depositAddress({ network: a, account_id: b });
    console.log(`${a} deposit address of ${b}: ${r.address}${r.reused ? ' (issued before)' : ' (new)'}`);
  } else if (cmd === 'reserve') {
    const denom = E('NODE_DENOM');
    if (!denom) throw new Error('NODE_DENOM is not set');
    const rest = E('KAPTRA_REST', 'http://127.0.0.1:1317').replace(/\/$/, '');
    const j = await (await fetch(`${rest}/cosmos/bank/v1beta1/supply/by_denom?denom=${encodeURIComponent(denom)}`)).json();
    const supply = BigInt(j?.amount?.amount || 0);
    const usd = (v) => (v < 0n ? '-' + fromMicro(-v) : fromMicro(v));
    let backing = 0n;
    for (const r of await nova.balance()) {
      if (r.asset !== 'USDT') continue;
      const v = signedMicro(r.balance);
      backing += v;
      console.log(`  ${r.network.padEnd(8)} USDT ${r.balance}${v < 0n ? '  (below zero: fees for new deposit addresses)' : ''}`);
    }
    const st = state().data;
    let addressFees = 0n, open = 0;
    for (const x of Object.values(st.nodeAddresses || {})) if (!x.feePaid && BigInt(x.fee || 0) > 0n) { addressFees += BigInt(x.fee); open++; }
    let unburned = 0n;
    for (const w of Object.values(st.nodeWithdrawals || {})) if (w.status === 'burn' || (w.status === 'sent' && w.nodeStatus === 'completed')) unburned += BigInt(w.amount);
    const tokens = supply - unburned;
    const tolerance = toMicro(String(E('NODE_RESERVE_TOLERANCE', '1')));
    console.log(`KUSDT in circulation: ${fromMicro(tokens)}${unburned ? ` (plus ${fromMicro(unburned)} paid out, waiting to be burned)` : ''}`);
    console.log(`USDT on the node:     ${usd(backing)}`);
    if (addressFees) console.log(`Address fees the clients pay back on their first deposit: ${fromMicro(addressFees)} (${open} addresses), counted as covered`);
    console.log(`Tolerance:            ${fromMicro(tolerance)}`);
    const have = backing + addressFees;
    console.log(tokens <= have + tolerance ? (have >= tokens ? `OK: covered, surplus ${usd(have - tokens)} USDT` : `OK: ${fromMicro(tokens - have)} USDT short, within the tolerance the operator covers`)
      : `NOT COVERED: short by ${fromMicro(tokens - have)} USDT. The service does not mint or pay out until this is fixed.`);
  } else if (cmd === 'list') {
    const s = state().data;
    const ev = Object.values(s.nodeEvents || {}).sort((x, y) => x.received - y.received).slice(-20);
    console.log(`Deposits (last ${ev.length}):`);
    for (const e of ev) console.log(`  ${new Date(e.received).toISOString()} ${e.event.padEnd(10)} ${e.network} ${e.amount} ${e.asset} credited ${e.credited ?? '-'} -> ${e.account_id || e.request_id || '-'}  ${e.status || ''} ${e.note || e.lastError || ''}`);
    const ws = Object.values(s.nodeWithdrawals || {}).sort((x, y) => x.created - y.created).slice(-20);
    console.log(`Withdrawals (last ${ws.length}):`);
    for (const w of ws) console.log(`  ${w.id.slice(0, 12)}… ${w.status.padEnd(8)} ${fromMicro(w.amount)} -> ${w.network || '?'} ${w.address || ''} ${w.payoutTx || ''} ${w.reason || w.lastError || ''}`);
  } else if (cmd === 'approve' || cmd === 'reject') {
    const st = state();
    const id = Object.keys(st.data.nodeWithdrawals || {}).find((k) => k.toLowerCase().startsWith(String(a || '').toLowerCase()) && a.length >= 8);
    const w = id && st.data.nodeWithdrawals[id];
    if (!w || w.status !== 'held') throw new Error('no held withdrawal ' + a);
    st.data.nodeWithdrawals[id] = { ...w, status: cmd === 'approve' ? 'approved' : 'refund', reason: cmd === 'reject' ? 'rejected by the admin' : w.reason, updated: Date.now() };
    st.save();
    console.log(`${id}: ${cmd === 'approve' ? 'approved, the service pays it out' : 'rejected, the service sends the tokens back'}`);
  } else {
    console.error('usage: node-cli.mjs balance | reserve | address <trc20|sol|bep20|polygon|erc20> <kptr1...> | list | approve|reject <kaptra tx hash>');
    process.exit(2);
  }
} catch (e) {
  console.error('error:', e.message);
  if (e.code === 'access_denied') console.error('check: this server IP is in the key\'s list on the node, the clock (date -u), key and secret without spaces');
  process.exit(1);
}
