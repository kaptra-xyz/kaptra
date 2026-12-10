// Payments through our own payment node (NovaRed gateway API): USDT on Tron
// (TRC20), Solana and BNB Chain (BEP20) in and out of Kaptra.
//
//  in:  every Kaptra address gets its own deposit address per network
//       (account_id = the Kaptra address). The node sends a signed `deposit`
//       callback; we mint the credited amount of our token (factory/<gw>/kusdt)
//       to that address, once per event.
//  out: the user sends the token to the gateway's Kaptra address with the memo
//       "withdraw <network> <address>". We ask the node to pay amount - fee
//       (request_id = kptr-<Kaptra tx hash>, so a retry never pays twice), and
//       burn the tokens once the node reports the payout completed. A failed or
//       cancelled payout, a bad memo or a held payout the admin rejects is sent
//       back to the user.
//
// Only this token is backed by the node. Faucet test dollars never are, so no
// one can pay out real coins with free ones.
import { isAddress, toMicro, fromMicro } from './util.mjs';
import { NETWORKS, verifyCallback, recordEvent, NovaRedError } from './novared.mjs';

const log = (...a) => console.log(new Date().toISOString(), 'node', ...a);
const DAY = 24 * 3600 * 1000;
const RESERVE_TTL = 60_000; // how long one reading of the reserve is reused

const ADDRESS_RE = {
  trc20: /^T[1-9A-HJ-NP-Za-km-z]{33}$/,
  sol: /^[1-9A-HJ-NP-Za-km-z]{32,44}$/,
  bep20: /^0x[0-9a-fA-F]{40}$/,
  polygon: /^0x[0-9a-fA-F]{40}$/,
  erc20: /^0x[0-9a-fA-F]{40}$/,
};

// parseMemo("withdraw trc20 TXyz...") -> { network, address } or null
export function parseMemo(memo) {
  const m = String(memo || '').trim().match(/^withdraw\s+(trc20|sol|bep20|polygon|erc20)\s+(\S+)$/i);
  if (!m) return null;
  const network = m[1].toLowerCase();
  return ADDRESS_RE[network].test(m[2]) ? { network, address: m[2] } : null;
}

// micro("24.000000") -> 24000000n, cutting digits past 6 (never rounds up)
export function micro(s) {
  const t = String(s ?? '0').trim();
  if (!/^\d+(\.\d+)?$/.test(t)) throw new Error('bad amount: ' + s);
  const [i, f = ''] = t.split('.');
  return toMicro(f ? `${i}.${f.slice(0, 6)}` : i);
}

// signedMicro("-1.000000") -> -1000000n; balances on the node may be below zero
export function signedMicro(s) {
  const t = String(s ?? '0').trim();
  return t.startsWith('-') ? -micro(t.slice(1)) : micro(t);
}

export class NodePayments {
  // config: { gateway (Kaptra address of the operator key), denom, fees {trc20, sol, bep20} in USD,
  //   depositFees {trc20, sol, bep20} in USD (the client pays max(node fee, this)), maxWithdraw, dailyCap (USD), minWithdraw, assets (credited assets), prefix, startHeight,
  //   reserveCheck (true: mint and pay out only while every token is backed by USDT on the node), reserveTolerance (USD, default 1),
  //   addressFees {network: USD} (the node charges the project for issuing a new deposit address; the client pays it back on the first deposit there),
  //   newAddressesPerDay (new paid addresses a day, default 20) }
  constructor({ store, kaptra, nova, secret, config }) {
    Object.assign(this, { store, kaptra, nova, secret, config });
    store.data.nodeEvents ||= {};
    store.data.nodeWithdrawals ||= {};
    store.data.nodeCursor ||= { height: Number(config.startHeight || 0) };
    store.data.nodeAddresses ||= {};
  }
  addressFee(network) { return toMicro(String(this.config.addressFees?.[network] || 0)); }
  get enabled() { return Boolean(this.nova?.configured && this.config.denom && this.config.gateway); }

  // networks in use: known to the API and with both fees set (a network without
  // a tariff stays off, so real money never moves at an unknown fee)
  get networks() {
    const has = (m, n) => m?.[n] !== undefined && m[n] !== null && m[n] !== '';
    return Object.keys(NETWORKS).filter((n) => has(this.config.fees, n) && (has(this.config.depositFees, n) || !this.config.depositFees));
  }

  // ------------------------------------------------------------ reserve

  // Every token in circulation must be backed by USDT on the node. The node
  // credits a deposit to the project's balance before it sends the callback,
  // so a real deposit is always backed by the time we mint; a forged callback
  // (a leaked secret) or a node balance that shrank (a manual withdrawal, a
  // payout fee above our tariff) is not, and then nothing is minted or paid out
  // until a person looks. Payouts the node completed but we have not burned yet
  // are left out of the tokens (the node's balance already went down).
  async reserve({ fresh = false } = {}) {
    if (!fresh && this._reserve && Date.now() - this._reserve.at < RESERVE_TTL) return this._reserve;
    const rows = await this.nova.balance();
    let backing = 0n;
    // a network can be below zero: the node charges the project for every new
    // deposit address (1 USD on Polygon and ERC20) before any money arrives there
    for (const r of rows || []) if (r.asset === 'USDT') backing += signedMicro(r.balance ?? '0');
    // address fees the clients have not paid back yet are the operator's cost,
    // not the clients' money: they do not pause the service (bounded by
    // newAddressesPerDay); the first deposit to that address pays them back
    let addressFees = 0n;
    for (const a of Object.values(this.store.data.nodeAddresses)) if (!a.feePaid) addressFees += BigInt(a.fee || 0);
    backing += addressFees;
    const supply = await this.kaptra.supply(this.config.denom);
    let unburned = 0n;
    for (const w of Object.values(this.store.data.nodeWithdrawals)) {
      if (w.status === 'burn' || (w.status === 'sent' && w.nodeStatus === 'completed')) unburned += BigInt(w.amount);
    }
    const tokens = supply - unburned;
    const tolerance = toMicro(String(this.config.reserveTolerance ?? 1));
    this._reserve = { at: Date.now(), backing, addressFees, supply, tokens, tolerance, ok: tokens <= backing + tolerance };
    if (!this._reserve.ok && !this._warned) log('RESERVE CHECK FAILED: tokens', fromMicro(tokens), '> USDT on the node', fromMicro(backing), '- minting and payouts paused');
    this._warned = !this._reserve.ok;
    return this._reserve;
  }

  // ------------------------------------------------------------ deposits

  async depositAddress(address, network) {
    if (!this.enabled) throw userError('Deposits through the payment node are not set up yet');
    if (!isAddress(address, this.config.prefix || 'kptr')) throw userError('Kaptra address is not valid');
    if (!this.networks.includes(network)) throw userError(`Network must be one of: ${this.networks.join(', ')}`);
    const key = `${network}:${address}`;
    const known = this.store.data.nodeAddresses[key];
    const fee = this.addressFee(network);
    const assets = (this.config.assets || ['USDT']).filter((a) => NETWORKS[network].includes(a));
    if (known) return { network, address: known.address, account: address, assets, address_fee: fromMicro(known.feePaid ? 0n : BigInt(known.fee || 0)) };
    if (fee > 0n) {
      // a paid address costs the operator money even if nobody ever deposits:
      // only so many new ones a day
      const day = Date.now() - 86_400_000;
      const today = Object.values(this.store.data.nodeAddresses).filter((a) => a.at > day && BigInt(a.fee || 0) > 0n).length;
      if (today >= Number(this.config.newAddressesPerDay ?? 20)) throw userError(`New ${network} deposit addresses are used up for today, try again tomorrow or pick another network`);
    }
    try {
      const r = await this.nova.depositAddress({ network, account_id: address });
      const charged = r.reused ? 0n : fee;
      this.store.data.nodeAddresses[key] = { address: r.address, at: Date.now(), fee: charged.toString(), feePaid: charged === 0n };
      this.store.save();
      this._reserve = null;
      return { network, address_fee: fromMicro(charged), address: r.address, account: address, assets: (this.config.assets || ['USDT']).filter((a) => NETWORKS[network].includes(a)) };
    } catch (e) {
      if (e instanceof NovaRedError && ['network_disabled', 'bad_network'].includes(e.code)) throw userError(`${network} deposits are not enabled on the payment node yet`);
      throw e;
    }
  }

  // onCallback: verify, record once, answer fast. Minting runs in the loop.
  onCallback(raw, signature) {
    const ev = verifyCallback(raw, signature, this.secret);
    const { duplicate, event } = recordEvent(this.store, ev);
    if (duplicate) return 'duplicate';
    if (ev.event === 'deposit') {
      const assets = this.config.assets || ['USDT'];
      let status = 'pending';
      let note = null;
      if (!assets.includes(ev.asset)) { status = 'ignored'; note = `${ev.asset} is not credited on Kaptra`; }
      else if (!isAddress(ev.account_id || '', this.config.prefix || 'kptr')) { status = 'ignored'; note = 'no Kaptra address on this deposit'; }
      // the client pays the deposit fee: the node's own fee, or our tariff if that is higher
      const got = micro(ev.amount ?? ev.credited ?? '0');
      const afterNode = micro(ev.credited ?? '0');
      const tariff = toMicro(String(this.config.depositFees?.[ev.network] ?? 0));
      let credit = afterNode < got - tariff ? afterNode : got - tariff;
      // the first deposit to a paid address pays its fee back
      const addr = this.store.data.nodeAddresses[`${ev.network}:${ev.account_id}`];
      let addressFee = 0n;
      if (status === 'pending' && addr && !addr.feePaid && BigInt(addr.fee || 0) > 0n && credit > BigInt(addr.fee)) {
        addressFee = BigInt(addr.fee);
        credit -= addressFee;
        this.store.data.nodeAddresses[`${ev.network}:${ev.account_id}`] = { ...addr, feePaid: true, paidBy: ev.event_id };
        this._reserve = null;
      }
      if (status === 'pending' && credit <= 0n) { status = 'ignored'; note = 'nothing left after the deposit fee'; }
      this.store.data.nodeEvents[ev.event_id] = { ...event, status, note, creditMicro: credit > 0n ? credit.toString() : '0', ...(addressFee ? { addressFeeMicro: addressFee.toString() } : {}) };
      this.store.save();
      log('deposit', ev.event_id, ev.credited, ev.asset, ev.network, '->', ev.account_id, status, note || '');
      return status;
    }
    if (ev.event === 'withdrawal') {
      const w = Object.values(this.store.data.nodeWithdrawals).find((x) => x.requestId === ev.request_id);
      if (w) this.putW({ id: w.id, nodeStatus: ev.status, payoutTx: ev.txid || w.payoutTx, nodeError: ev.error || null });
      log('withdrawal', ev.request_id, ev.status, ev.txid || '', ev.error || '');
      return w ? 'noted' : 'unknown withdrawal';
    }
    return 'ignored';
  }

  // onceTx sends a Kaptra transaction at most once per memo, also across a
  // crash between broadcast and saving the result.
  async onceTx(memo, args, fromHeight = 0) {
    const found = await this.kaptra.findByMemo(this.config.gateway, memo, fromHeight);
    if (found) return { txhash: found.txhash, code: 0, again: true };
    return this.kaptra.send(args, { memo });
  }

  async mintPending() {
    for (const ev of Object.values(this.store.data.nodeEvents)) {
      if (ev.event !== 'deposit' || ev.status !== 'pending') continue;
      try {
        const amount = BigInt(ev.creditMicro ?? micro(ev.credited));
        if (this.config.reserveCheck) {
          const found = await this.kaptra.findByMemo(this.config.gateway, `node:${ev.event_id}`);
          if (!found) {
            const r = await this.reserve({ fresh: true });
            if (r.tokens + amount > r.backing + r.tolerance) throw new Error(`waiting: ${fromMicro(amount)} USDT is not on the node yet (reserve check)`);
          }
          this._reserve = null; // the supply changes now
        }
        const r = await this.onceTx(`node:${ev.event_id}`, ['tokenfactory', 'mint', `${amount}${this.config.denom}`, ev.account_id]);
        if (r.code) throw new Error(r.log);
        this.store.data.nodeEvents[ev.event_id] = { ...ev, status: 'credited', kaptraTx: r.txhash };
        this.store.save();
        log('credited', fromMicro(amount), 'to', ev.account_id, r.txhash);
      } catch (e) {
        this.store.data.nodeEvents[ev.event_id] = { ...ev, attempts: (ev.attempts || 0) + 1, lastError: e.message };
        this.store.save();
        log('mint', ev.event_id, e.message);
      }
    }
  }

  // ------------------------------------------------------------ withdrawals

  putW(w) {
    const all = this.store.data.nodeWithdrawals;
    all[w.id] = { ...all[w.id], ...w, updated: Date.now() };
    this.store.save();
    return all[w.id];
  }

  // scan finds new transfers of the token to the gateway on Kaptra.
  async scan() {
    const gw = this.config.gateway;
    const from = this.store.data.nodeCursor.height + 1;
    let page = 1, top = from - 1;
    for (;;) {
      const { txs } = await this.kaptra.txs(`transfer.recipient='${gw}' AND tx.height>=${from}`, { page, limit: 50 });
      for (const t of txs) {
        top = Math.max(top, Number(t.height));
        if (t.code !== 0 || this.store.data.nodeWithdrawals[t.txhash]) continue;
        let amount = 0n, sender = null;
        for (const m of t.tx?.body?.messages || []) {
          if (m['@type'] !== '/cosmos.bank.v1beta1.MsgSend' || m.to_address !== gw) continue;
          for (const c of m.amount || []) if (c.denom === this.config.denom) { amount += BigInt(c.amount); sender ||= m.from_address; }
        }
        if (!amount) continue; // fees, faucet top-ups and other coins are not withdrawals
        const dest = parseMemo(t.tx.body.memo);
        this.putW({ id: t.txhash, sender, amount: amount.toString(), memo: t.tx.body.memo, height: Number(t.height), created: Date.now(),
          ...(dest && this.networks.includes(dest.network) ? { network: dest.network, address: dest.address, status: 'new' }
            : { status: 'refund', reason: `memo must be: withdraw <${this.networks.join('|')}> <address>` }) });
        log('withdrawal request', t.txhash, fromMicro(amount), dest ? `${dest.network} ${dest.address}` : 'bad memo');
      }
      if (txs.length < 50) break;
      page++;
    }
    // stay a few blocks behind the tip of what we saw: a block is final, but
    // the indexer may lag; requests are keyed by hash, so rescans are harmless
    this.store.data.nodeCursor.height = Math.max(this.store.data.nodeCursor.height, top - 5);
    this.store.save();
  }

  paidToday() {
    const since = Date.now() - DAY;
    return Object.values(this.store.data.nodeWithdrawals)
      .filter((w) => ['paying', 'sent', 'burn', 'done'].includes(w.status) && (w.requested || w.updated) > since)
      .reduce((a, w) => a + BigInt(w.payout || 0), 0n);
  }

  async process() {
    for (const w of Object.values(this.store.data.nodeWithdrawals)) {
      try { await this.step(w); } catch (e) { this.putW({ id: w.id, lastError: e.message }); log('withdrawal', w.id, e.message); }
    }
  }

  async step(w) {
    const c = this.config;
    if (w.status === 'new' || w.status === 'approved') {
      const fee = toMicro(String(c.fees?.[w.network] ?? 0));
      const payout = BigInt(w.amount) - fee;
      if (payout < toMicro(String(c.minWithdraw ?? 1))) return this.putW({ id: w.id, status: 'refund', reason: `amount must cover the ${fromMicro(fee)} USDT network fee plus at least ${c.minWithdraw ?? 1}` });
      if (w.status === 'new') {
        const max = toMicro(String(c.maxWithdraw ?? 500));
        const cap = toMicro(String(c.dailyCap ?? 2000));
        if (payout > max || this.paidToday() + payout > cap) {
          log('withdrawal held for approval', w.id, fromMicro(payout));
          return this.putW({ id: w.id, status: 'held', payout: payout.toString(), fee: fee.toString(), reason: payout > max ? 'above the single payout limit' : 'above the daily limit' });
        }
      }
      if (c.reserveCheck && !(await this.reserve()).ok) {
        if (w.lastError !== 'paused: reserve check failed') this.putW({ id: w.id, lastError: 'paused: reserve check failed' });
        return;
      }
      return this.putW({ id: w.id, status: 'paying', payout: payout.toString(), fee: fee.toString(), requestId: 'kptr-' + w.id.toLowerCase(), lastError: null });
    }
    if (w.status === 'paying') {
      if (Date.now() - (w.tried || 0) < 60_000) return;
      this.putW({ id: w.id, tried: Date.now() });
      let r;
      try {
        r = await this.nova.withdraw({ request_id: w.requestId, network: w.network, asset: 'USDT', address: w.address, amount: fromMicro(w.payout) });
      } catch (e) {
        if (e instanceof NovaRedError && ['bad_request', 'bad_asset', 'bad_network', 'withdraw_not_supported'].includes(e.code)) {
          return this.putW({ id: w.id, status: 'refund', reason: `the node refused the payout: ${e.message}` });
        }
        throw e; // insufficient_funds, gateway_unavailable, network errors: try again later with the same request_id
      }
      log('payout requested', w.id, fromMicro(w.payout), 'USDT', w.network, w.address, r.withdrawal?.status);
      return this.putW({ id: w.id, status: 'sent', requested: Date.now(), nodeStatus: r.withdrawal?.status, withdrawalId: r.withdrawal?.withdrawal_id });
    }
    if (w.status === 'sent') {
      let st = w.nodeStatus;
      if (!['completed', 'failed', 'cancelled'].includes(st) && Date.now() - (w.checked || 0) > 60_000) {
        const s = await this.nova.withdrawStatus(w.requestId);
        st = s?.status;
        this.putW({ id: w.id, checked: Date.now(), nodeStatus: st, payoutTx: s?.txid || w.payoutTx, nodeError: s?.error || null });
      }
      if (st === 'completed') return this.putW({ id: w.id, status: 'burn' });
      if (st === 'failed' || st === 'cancelled') return this.putW({ id: w.id, status: 'refund', reason: `payout ${st}${w.nodeError ? ': ' + w.nodeError : ''}` });
      return;
    }
    if (w.status === 'burn') {
      const r = await this.onceTx(`node-burn:${w.id}`, ['tokenfactory', 'burn', `${w.amount}${c.denom}`], w.height);
      if (r.code) throw new Error('burn: ' + r.log);
      log('paid out', w.id, fromMicro(w.payout), 'USDT to', w.address, w.payoutTx || '');
      return this.putW({ id: w.id, status: 'done', burnTx: r.txhash });
    }
    if (w.status === 'refund') {
      if (!w.sender) return this.putW({ id: w.id, status: 'stuck', reason: 'no sender to refund' });
      const r = await this.onceTx(`node-refund:${w.id}`, ['bank', 'send', this.kaptra.key, w.sender, `${w.amount}${c.denom}`], w.height);
      if (r.code) throw new Error('refund: ' + r.log);
      log('refunded', w.id, fromMicro(w.amount), 'to', w.sender, w.reason || '');
      return this.putW({ id: w.id, status: 'refunded', refundTx: r.txhash });
    }
  }

  // admin decisions on held payouts (from the CLI)
  approve(id) { const w = this.store.data.nodeWithdrawals[id]; if (w?.status !== 'held') throw new Error('not held: ' + id); return this.putW({ id, status: 'approved' }); }
  reject(id) { const w = this.store.data.nodeWithdrawals[id]; if (w?.status !== 'held') throw new Error('not held: ' + id); return this.putW({ id, status: 'refund', reason: 'rejected by the admin' }); }

  // ------------------------------------------------------------ info

  async info() {
    const ev = Object.values(this.store.data.nodeEvents);
    const ws = Object.values(this.store.data.nodeWithdrawals);
    return {
      enabled: this.enabled,
      denom: this.config.denom || null,
      gateway_address: this.config.gateway || null,
      networks: this.networks,
      assets: this.config.assets || ['USDT'],
      withdraw_memo: `withdraw <${this.networks.join('|')}> <address>`,
      fees: this.config.fees || {},
      deposit_fees: this.config.depositFees || {},
      address_fees: this.config.addressFees || {},
      max_withdraw: String(this.config.maxWithdraw ?? 500),
      min_withdraw: String(this.config.minWithdraw ?? 1),
      reserve_ok: this.config.reserveCheck ? (this._reserve ? this._reserve.ok : null) : null,
      deposits_credited: ev.filter((e) => e.status === 'credited').length,
      withdrawals_done: ws.filter((w) => w.status === 'done').length,
    };
  }

  withdrawalView(id) {
    const w = this.store.data.nodeWithdrawals[id];
    if (!w) return null;
    return { id: w.id, status: w.status, network: w.network || null, address: w.address || null, amount: fromMicro(w.amount),
      payout: w.payout ? fromMicro(w.payout) : null, payout_tx: w.payoutTx || null, reason: w.reason || null };
  }
}

function userError(msg) { const e = new Error(msg); e.user = true; return e; }
