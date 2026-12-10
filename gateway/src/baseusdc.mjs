// Real USDC on Base in and out of Kaptra, without Stripe: the user sends USDC
// from any wallet or exchange to a personal deposit address.
//
//  in:  every Kaptra address gets its own deposit address on Base, derived
//       from the gateway's deposit seed (USDC_DEPOSIT_MNEMONIC) and the Kaptra
//       address, so it is the same after a restart and can be recomputed after
//       the service's own file is lost. The service reads the USDC Transfer
//       logs to those addresses through the Base node (QuickNode), waits for
//       the confirmations and mints our token (factory/<gw>/kusdc) 1:1, once
//       per log. Then it moves the USDC to the hot wallet with a USDC
//       transferWithAuthorization (EIP-3009) signed by the deposit key: the hot
//       wallet pays the gas, deposit addresses never need ETH.
//  out: the user sends KUSDC to the gateway's Kaptra address with the memo
//       "withdraw base 0x...". The hot wallet pays amount - fee in USDC, the
//       tokens are burned once the payout is final on Base. A failed payout, a
//       bad memo or a held payout the admin rejects goes back to the user.
//
// Reserve check: KUSDC in circulation must never exceed the USDC the gateway
// holds on Base (hot wallet + deposit addresses not swept yet). If it does,
// nothing is minted or paid out until a person looks.
//
// The hot wallet sends one Base transaction at a time: it is signed, its hash
// saved, then sent, so a crash resends the same transaction and never pays twice.
import crypto from 'node:crypto';
import { createPublicClient, createWalletClient, http, parseAbi, keccak256, getAddress, encodeFunctionData, parseSignature, toHex } from 'viem';
import { mnemonicToAccount, privateKeyToAccount } from 'viem/accounts';
import { base, baseSepolia } from 'viem/chains';
import { isAddress, isEvmAddress, toMicro, fromMicro } from './util.mjs';
import { USDC } from './base.mjs';

const log = (...a) => console.log(new Date().toISOString(), 'usdc', ...a);
const DAY = 24 * 3600 * 1000;
const RESERVE_TTL = 60_000;
const TRANSFER_TOPIC = keccak256(toHex('Transfer(address,address,uint256)'));

const ABI = parseAbi([
  'function balanceOf(address) view returns (uint256)',
  'function name() view returns (string)',
  'function version() view returns (string)',
  'function transfer(address to, uint256 amount) returns (bool)',
  'function transferWithAuthorization(address from, address to, uint256 value, uint256 validAfter, uint256 validBefore, bytes32 nonce, uint8 v, bytes32 r, bytes32 s)',
]);

// parseMemo("withdraw base 0xabc...") -> { address } or null
export function parseUsdcMemo(memo) {
  const m = String(memo || '').trim().match(/^withdraw\s+base\s+(0x[0-9a-fA-F]{40})$/i);
  return m ? { address: getAddress(m[1].toLowerCase()) } : null;
}

// depositPath: a fixed HD path for a Kaptra address (two hardened 31-bit
// indexes from sha256 of the address, so collisions are out of reach).
export function depositPath(kaptraAddress) {
  const h = crypto.createHash('sha256').update('kaptra-usdc-deposit:' + kaptraAddress).digest();
  const a = h.readUInt32BE(0) & 0x7fffffff, b = h.readUInt32BE(4) & 0x7fffffff;
  return `m/44'/60'/7'/${a}'/${b}'`;
}

// Chain wraps the Base node: logs, balances, signing.
export class UsdcChain {
  constructor({ network = 'base', rpc, hotKey, mnemonic, usdc, confirmations = 5, logRange = 500, publicClient, walletClient }) {
    this.network = network;
    this.chain = network === 'base' ? base : baseSepolia;
    this.usdc = getAddress(usdc || USDC[network]);
    this.confirmations = BigInt(confirmations);
    this.logRange = BigInt(logRange);
    this.mnemonic = mnemonic || null;
    this.hot = hotKey ? privateKeyToAccount(hotKey) : null;
    this.pub = publicClient || createPublicClient({ chain: this.chain, transport: http(rpc, { retryCount: 2, timeout: 20_000 }) });
    this.wallet = walletClient || (this.hot ? createWalletClient({ account: this.hot, chain: this.chain, transport: http(rpc) }) : null);
  }
  get configured() { return Boolean(this.hot && this.mnemonic); }

  depositAccount(kaptraAddress) { return mnemonicToAccount(this.mnemonic, { path: depositPath(kaptraAddress) }); }

  tip() { return this.pub.getBlockNumber(); }
  balance(addr) { return this.pub.readContract({ address: this.usdc, abi: ABI, functionName: 'balanceOf', args: [addr] }); }
  gas() { return this.pub.getBalance({ address: this.hot.address }); }

  // transfers of USDC to any of `addresses` in blocks [from, to]. The node may
  // refuse wide ranges (QuickNode plans differ): the range shrinks until it fits.
  async transfers(addresses, from, to) {
    const out = [];
    for (let i = 0; i < addresses.length; i += 50) {
      const topics = [TRANSFER_TOPIC, null, addresses.slice(i, i + 50).map((a) => '0x' + a.slice(2).toLowerCase().padStart(64, '0'))];
      const logs = await this.pub.request({ method: 'eth_getLogs', params: [{ address: this.usdc, topics, fromBlock: toHex(from), toBlock: toHex(to) }] });
      for (const l of logs) {
        if (l.removed) continue;
        out.push({
          id: `${l.transactionHash.toLowerCase()}:${Number(l.logIndex)}`, tx: l.transactionHash.toLowerCase(),
          from: getAddress('0x' + l.topics[1].slice(26)), to: getAddress('0x' + l.topics[2].slice(26)),
          amount: BigInt(l.data), block: Number(BigInt(l.blockNumber)),
        });
      }
    }
    return out;
  }

  async domain() {
    if (!this._domain) {
      const [name, version] = await Promise.all([
        this.pub.readContract({ address: this.usdc, abi: ABI, functionName: 'name' }),
        this.pub.readContract({ address: this.usdc, abi: ABI, functionName: 'version' }),
      ]);
      this._domain = { name, version, chainId: this.chain.id, verifyingContract: this.usdc };
    }
    return this._domain;
  }

  // sign a hot-wallet transaction calling USDC with `data`; not sent yet
  async signCall(data) {
    const req = await this.wallet.prepareTransactionRequest({ account: this.hot, to: this.usdc, data });
    const raw = await this.wallet.signTransaction(req);
    return { raw, hash: keccak256(raw), nonce: req.nonce };
  }
  signPayout(to, amount) {
    return this.signCall(encodeFunctionData({ abi: ABI, functionName: 'transfer', args: [getAddress(to), amount] }));
  }
  // sweep: the deposit key authorizes the move, the hot wallet sends it
  async signSweep(kaptraAddress, amount) {
    const acc = this.depositAccount(kaptraAddress);
    const message = { from: acc.address, to: this.hot.address, value: amount, validAfter: 0n,
      validBefore: BigInt(Math.floor(Date.now() / 1000) + 7 * 86400), nonce: toHex(crypto.randomBytes(32)) };
    const sig = await acc.signTypedData({
      domain: await this.domain(), primaryType: 'TransferWithAuthorization', message,
      types: { TransferWithAuthorization: [
        { name: 'from', type: 'address' }, { name: 'to', type: 'address' }, { name: 'value', type: 'uint256' },
        { name: 'validAfter', type: 'uint256' }, { name: 'validBefore', type: 'uint256' }, { name: 'nonce', type: 'bytes32' }] },
    });
    const { v, r, s, yParity } = parseSignature(sig);
    const vv = v !== undefined ? Number(v) : 27 + yParity;
    return this.signCall(encodeFunctionData({ abi: ABI, functionName: 'transferWithAuthorization',
      args: [message.from, message.to, message.value, message.validAfter, message.validBefore, message.nonce, vv, r, s] }));
  }
  send(raw) { return this.pub.sendRawTransaction({ serializedTransaction: raw }); }
  async receipt(hash) {
    try {
      const r = await this.pub.getTransactionReceipt({ hash });
      const tip = await this.tip();
      return { ok: r.status === 'success', deep: tip - r.blockNumber + 1n >= this.confirmations };
    } catch { return null; }
  }
}

export class BaseUsdc {
  // config: { gateway, denom, prefix, startBlock, withdrawFee, minDeposit, minWithdraw, maxWithdraw, dailyCap,
  //   reserveCheck, reserveTolerance, sweepMin, paused, startHeight }
  constructor({ store, kaptra, chain, config }) {
    Object.assign(this, { store, kaptra, chain, config });
    const d = store.data;
    d.usdcAddresses ||= {};   // kptr -> { address, path, at, dirty }
    d.usdcDeposits ||= {};    // log id -> { ..., status }
    d.usdcWithdrawals ||= {}; // kaptra tx hash -> { ..., status }
    d.usdcCursor ||= { block: Number(config.startBlock || 0), height: Number(config.startHeight || 0) };
    d.usdcTx ||= null;        // the one hot-wallet transaction in flight
  }
  get enabled() { return Boolean(this.chain?.configured && this.config.denom && this.config.gateway); }
  save() { this.store.save(); }

  // ------------------------------------------------------------ deposits

  depositAddress(kaptraAddress) {
    if (!this.enabled) throw userError('USDC on Base is not set up yet');
    if (!isAddress(kaptraAddress, this.config.prefix || 'kptr')) throw userError('Kaptra address is not valid');
    let a = this.store.data.usdcAddresses[kaptraAddress];
    if (!a) {
      a = { address: this.chain.depositAccount(kaptraAddress).address, path: depositPath(kaptraAddress), at: Date.now() };
      this.store.data.usdcAddresses[kaptraAddress] = a;
      this.save();
      log('new deposit address', a.address, 'for', kaptraAddress);
    }
    return { network: 'base', asset: 'USDC', address: a.address, account: kaptraAddress, usdc_contract: this.chain.usdc,
      min_deposit: String(this.config.minDeposit ?? 1), confirmations: Number(this.chain.confirmations) };
  }

  // scanBase reads new USDC transfers to our deposit addresses
  async scanBase() {
    const byAddr = new Map(Object.entries(this.store.data.usdcAddresses).map(([k, a]) => [a.address.toLowerCase(), k]));
    const final = (await this.chain.tip()) - this.chain.confirmations + 1n;
    const cur = this.store.data.usdcCursor;
    if (!cur.block) { cur.block = Number(final); this.save(); return; } // first start: from now on
    if (!byAddr.size) { cur.block = Math.max(cur.block, Number(final)); this.save(); return; }
    let from = BigInt(cur.block) + 1n;
    let range = this._range || this.chain.logRange;
    for (let rounds = 0; from <= final && rounds < 20; rounds++) {
      const to = from + range - 1n < final ? from + range - 1n : final;
      let found;
      try {
        found = await this.chain.transfers([...byAddr.keys()], from, to);
      } catch (e) {
        if (range > 1n && /range|limit|too many|exceed|10000|block/i.test(e.message + (e.details || ''))) { range = range / 2n || 1n; this._range = range; continue; }
        throw e;
      }
      for (const t of found) {
        if (this.store.data.usdcDeposits[t.id]) continue;
        const kptr = byAddr.get(t.to.toLowerCase());
        const min = toMicro(String(this.config.minDeposit ?? 1));
        const small = t.amount < min;
        this.store.data.usdcDeposits[t.id] = { id: t.id, tx: t.tx, from: t.from, to: t.to, account: kptr, amount: t.amount.toString(), block: t.block,
          received: Date.now(), status: small ? 'ignored' : 'pending', note: small ? `below the minimum ${fromMicro(min)} USDC` : null };
        this.store.data.usdcAddresses[kptr].dirty = true;
        log('deposit', t.id, fromMicro(t.amount), 'USDC', t.from, '->', t.to, kptr, small ? 'ignored (small)' : '');
      }
      cur.block = Number(to);
      this.save();
      from = to + 1n;
    }
  }

  // ------------------------------------------------------------ reserve

  async reserve({ fresh = false } = {}) {
    if (!fresh && this._reserve && Date.now() - this._reserve.at < RESERVE_TTL) return this._reserve;
    let backing = await this.chain.balance(this.chain.hot.address);
    for (const a of Object.values(this.store.data.usdcAddresses)) if (a.dirty) backing += await this.chain.balance(a.address);
    const supply = await this.kaptra.supply(this.config.denom);
    let unburned = 0n; // paid on Base, not burned yet
    for (const w of Object.values(this.store.data.usdcWithdrawals)) if (w.status === 'burn') unburned += BigInt(w.amount);
    const tokens = supply - unburned;
    const tolerance = toMicro(String(this.config.reserveTolerance ?? 0));
    this._reserve = { at: Date.now(), backing, supply, tokens, tolerance, ok: tokens <= backing + tolerance };
    if (!this._reserve.ok && !this._warned) log('RESERVE CHECK FAILED: KUSDC', fromMicro(tokens), '> USDC on Base', fromMicro(backing), '- minting and payouts paused');
    this._warned = !this._reserve.ok;
    return this._reserve;
  }

  async onceTx(memo, args, fromHeight = 0) {
    const found = await this.kaptra.findByMemo(this.config.gateway, memo, fromHeight);
    if (found) return { txhash: found.txhash, code: 0, again: true };
    return this.kaptra.send(args, { memo });
  }

  async mintPending() {
    if (this.config.paused) return;
    for (const d of Object.values(this.store.data.usdcDeposits)) {
      if (d.status !== 'pending') continue;
      try {
        const amount = BigInt(d.amount);
        const memo = `usdc:${d.id}`;
        if (this.config.reserveCheck && !(await this.kaptra.findByMemo(this.config.gateway, memo))) {
          const r = await this.reserve({ fresh: true });
          if (r.tokens + amount > r.backing + r.tolerance) throw new Error('waiting: reserve check');
        }
        this._reserve = null;
        const r = await this.onceTx(memo, ['tokenfactory', 'mint', `${amount}${this.config.denom}`, d.account]);
        if (r.code) throw new Error(r.log);
        this.store.data.usdcDeposits[d.id] = { ...d, status: 'credited', kaptraTx: r.txhash, lastError: null };
        this.save();
        log('credited', fromMicro(amount), 'KUSDC to', d.account, r.txhash);
      } catch (e) {
        this.store.data.usdcDeposits[d.id] = { ...d, attempts: (d.attempts || 0) + 1, lastError: e.message };
        this.save();
        log('mint', d.id, e.message);
      }
    }
  }

  // ------------------------------------------------------------ hot wallet transactions

  // tick: one Base transaction at a time. Returns true while one is in flight.
  async inflight() {
    const t = this.store.data.usdcTx;
    if (!t) return false;
    const rc = await this.chain.receipt(t.hash);
    if (!rc) {
      if (Date.now() - (t.sent || 0) > 30_000) {
        await this.chain.send(t.raw).catch((e) => { if (!/already known|nonce too low|underpriced/i.test(e.message)) throw e; });
        this.store.data.usdcTx = { ...t, sent: Date.now(), tries: (t.tries || 0) + 1 };
        this.save();
      }
      return true;
    }
    if (!rc.deep) return true;
    this.store.data.usdcTx = null;
    if (t.kind === 'payout') {
      const w = this.store.data.usdcWithdrawals[t.id];
      this.putW({ id: t.id, ...(rc.ok ? { status: 'burn', payoutTx: t.hash } : { status: 'refund', reason: 'payout transaction failed on Base ' + t.hash }) });
      if (rc.ok) log('paid', fromMicro(w.payout), 'USDC to', w.address, t.hash);
    } else if (t.kind === 'sweep') {
      const a = this.store.data.usdcAddresses[t.id];
      if (rc.ok && a) {
        const left = await this.chain.balance(a.address);
        this.store.data.usdcAddresses[t.id] = { ...a, dirty: left > 0n, swept: (a.swept || 0) + 1 };
      }
      log(rc.ok ? 'swept' : 'sweep failed', t.id, t.hash);
    }
    this._reserve = null;
    this.save();
    return false;
  }

  async startTx(kind, id, signed) {
    this.store.data.usdcTx = { kind, id, hash: signed.hash, raw: signed.raw, nonce: signed.nonce, signed: Date.now() };
    this.save(); // saved before sending
    await this.chain.send(signed.raw).catch((e) => log('send', kind, id, e.message));
    this.store.data.usdcTx.sent = Date.now();
    this.save();
  }

  async hotWork() {
    if (await this.inflight()) return;
    if (this.config.paused) return;
    // payouts first, then sweeps of credited deposits
    for (const w of Object.values(this.store.data.usdcWithdrawals)) {
      if (w.status !== 'paying') continue;
      if ((await this.chain.balance(this.chain.hot.address)) < BigInt(w.payout)) {
        if (w.lastError !== 'waiting: hot wallet') { this.putW({ id: w.id, lastError: 'waiting: hot wallet' }); log('hot wallet too low for', w.id); }
        continue;
      }
      return this.startTx('payout', w.id, await this.chain.signPayout(w.address, BigInt(w.payout)));
    }
    const sweepMin = toMicro(String(this.config.sweepMin ?? 1));
    const credited = new Set(Object.values(this.store.data.usdcDeposits).filter((d) => d.status === 'credited').map((d) => d.account));
    for (const [kptr, a] of Object.entries(this.store.data.usdcAddresses)) {
      if (!a.dirty || !credited.has(kptr)) continue;
      // a deposit still waiting to be credited stays where the reserve check sees it anyway
      const bal = await this.chain.balance(a.address);
      if (bal < sweepMin) { if (bal === 0n) { this.store.data.usdcAddresses[kptr] = { ...a, dirty: false }; this.save(); } continue; }
      return this.startTx('sweep', kptr, await this.chain.signSweep(kptr, bal));
    }
  }

  // ------------------------------------------------------------ withdrawals

  putW(w) {
    const all = this.store.data.usdcWithdrawals;
    all[w.id] = { ...all[w.id], ...w, updated: Date.now() };
    this.save();
    return all[w.id];
  }

  async scanKaptra() {
    const gw = this.config.gateway;
    const cur = this.store.data.usdcCursor;
    const from = (cur.height || 0) + 1;
    let page = 1, top = from - 1;
    for (;;) {
      const { txs } = await this.kaptra.txs(`transfer.recipient='${gw}' AND tx.height>=${from}`, { page, limit: 50 });
      for (const t of txs) {
        top = Math.max(top, Number(t.height));
        if (t.code !== 0 || this.store.data.usdcWithdrawals[t.txhash]) continue;
        let amount = 0n, sender = null;
        for (const m of t.tx?.body?.messages || []) {
          if (m['@type'] !== '/cosmos.bank.v1beta1.MsgSend' || m.to_address !== gw) continue;
          for (const c of m.amount || []) if (c.denom === this.config.denom) { amount += BigInt(c.amount); sender ||= m.from_address; }
        }
        if (!amount) continue;
        const dest = parseUsdcMemo(t.tx.body.memo);
        this.putW({ id: t.txhash, sender, amount: amount.toString(), memo: t.tx.body.memo, height: Number(t.height), created: Date.now(),
          ...(dest ? { network: 'base', address: dest.address, status: 'new' } : { status: 'refund', reason: 'memo must be: withdraw base <0x address>' }) });
        log('withdrawal request', t.txhash, fromMicro(amount), dest ? dest.address : 'bad memo');
      }
      if (txs.length < 50) break;
      page++;
    }
    cur.height = Math.max(cur.height || 0, top - 5);
    this.save();
  }

  paidToday() {
    const since = Date.now() - DAY;
    return Object.values(this.store.data.usdcWithdrawals)
      .filter((w) => ['paying', 'burn', 'done'].includes(w.status) && (w.started || w.updated) > since)
      .reduce((a, w) => a + BigInt(w.payout || 0), 0n);
  }

  async process() {
    for (const w of Object.values(this.store.data.usdcWithdrawals)) {
      try { await this.step(w); } catch (e) { this.putW({ id: w.id, lastError: e.message }); log('withdrawal', w.id, e.message); }
    }
  }

  async step(w) {
    const c = this.config;
    if (w.status === 'new' || w.status === 'approved') {
      if (c.paused) return;
      const fee = toMicro(String(c.withdrawFee ?? 0.1));
      const payout = BigInt(w.amount) - fee;
      if (payout < toMicro(String(c.minWithdraw ?? 1))) return this.putW({ id: w.id, status: 'refund', reason: `amount must cover the ${fromMicro(fee)} USDC fee plus at least ${c.minWithdraw ?? 1}` });
      if (w.status === 'new') {
        const max = toMicro(String(c.maxWithdraw ?? 200));
        const cap = toMicro(String(c.dailyCap ?? 1000));
        if (payout > max || this.paidToday() + payout > cap) {
          log('withdrawal held for approval', w.id, fromMicro(payout));
          return this.putW({ id: w.id, status: 'held', payout: payout.toString(), fee: fee.toString(), reason: payout > max ? 'above the single payout limit' : 'above the daily limit' });
        }
      }
      if (c.reserveCheck && !(await this.reserve()).ok) {
        if (w.lastError !== 'paused: reserve check failed') this.putW({ id: w.id, lastError: 'paused: reserve check failed' });
        return;
      }
      return this.putW({ id: w.id, status: 'paying', payout: payout.toString(), fee: fee.toString(), started: Date.now(), lastError: null });
    }
    if (w.status === 'burn') {
      const r = await this.onceTx(`usdc-burn:${w.id}`, ['tokenfactory', 'burn', `${w.amount}${c.denom}`], w.height);
      if (r.code) throw new Error('burn: ' + r.log);
      this._reserve = null;
      return this.putW({ id: w.id, status: 'done', burnTx: r.txhash });
    }
    if (w.status === 'refund') {
      if (!w.sender) return this.putW({ id: w.id, status: 'stuck', reason: 'no sender to refund' });
      const r = await this.onceTx(`usdc-refund:${w.id}`, ['bank', 'send', this.kaptra.key, w.sender, `${w.amount}${c.denom}`], w.height);
      if (r.code) throw new Error('refund: ' + r.log);
      log('refunded', w.id, fromMicro(w.amount), 'to', w.sender, w.reason || '');
      return this.putW({ id: w.id, status: 'refunded', refundTx: r.txhash });
    }
  }

  approve(id) { const w = this.store.data.usdcWithdrawals[id]; if (w?.status !== 'held') throw new Error('not held: ' + id); return this.putW({ id, status: 'approved' }); }
  reject(id) { const w = this.store.data.usdcWithdrawals[id]; if (w?.status !== 'held') throw new Error('not held: ' + id); return this.putW({ id, status: 'refund', reason: 'rejected by the admin' }); }

  // ------------------------------------------------------------ info

  async info() {
    const ws = Object.values(this.store.data.usdcWithdrawals);
    const r = this.enabled ? await this.reserve().catch(() => null) : null;
    return {
      enabled: this.enabled, paused: !!this.config.paused,
      network: this.chain?.network || null, usdc_contract: this.chain?.usdc || null,
      denom: this.config.denom || null, gateway_address: this.config.gateway || null,
      withdraw_memo: 'withdraw base <0x address>',
      withdraw_fee: String(this.config.withdrawFee ?? 0.1), min_deposit: String(this.config.minDeposit ?? 1),
      min_withdraw: String(this.config.minWithdraw ?? 1), max_withdraw: String(this.config.maxWithdraw ?? 200),
      confirmations: this.chain ? Number(this.chain.confirmations) : null,
      hot_wallet: this.chain?.hot?.address || null,
      reserve_usdc: r ? fromMicro(r.backing) : null, issued: r ? fromMicro(r.tokens) : null,
      reserve_ok: r ? r.ok : null,
      deposits_credited: Object.values(this.store.data.usdcDeposits).filter((d) => d.status === 'credited').length,
      withdrawals_done: ws.filter((w) => w.status === 'done').length,
    };
  }

  withdrawalView(id) {
    const w = this.store.data.usdcWithdrawals[id];
    if (!w) return null;
    return { id: w.id, status: w.status, network: 'base', address: w.address || null, amount: fromMicro(w.amount),
      payout: w.payout ? fromMicro(w.payout) : null, payout_tx: w.payoutTx || null, reason: w.reason || null };
  }

  depositsOf(kaptraAddress) {
    return Object.values(this.store.data.usdcDeposits).filter((d) => d.account === kaptraAddress).sort((a, b) => b.block - a.block).slice(0, 10)
      .map((d) => ({ base_tx: d.tx, amount: fromMicro(d.amount), status: d.status, kaptra_tx: d.kaptraTx || null, note: d.note || null }));
  }
}

export { isEvmAddress };
function userError(msg) { const e = new Error(msg); e.user = true; return e; }
