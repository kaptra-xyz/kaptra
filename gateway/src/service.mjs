// The gateway's business logic, independent of HTTP: orders, Stripe events,
// crediting deposits on Kaptra and paying withdrawals on Base.
import crypto from 'node:crypto';
import { isAddress, toMicro, fromMicro } from './util.mjs';

const log = (...a) => console.log(new Date().toISOString(), ...a);

export class Gateway {
  // deps: { store, stripe, kaptra, base, config }
  // config: { minUsd, maxUsd, testCredits, publicUrl, prefix }
  constructor({ store, stripe, kaptra, base, config }) {
    Object.assign(this, { store, stripe, kaptra, base, config });
  }

  // ------------------------------------------------------------ orders

  async createOrder({ address, amount, method, customerIp }) {
    const { minUsd = 1, maxUsd = 1000, prefix = 'kptr' } = this.config;
    if (!isAddress(address, prefix)) throw userError('Kaptra address is not valid');
    const usd = Number(amount);
    if (!/^\d+(\.\d{1,2})?$/.test(String(amount)) || usd < minUsd || usd > maxUsd) {
      throw userError(`Amount must be between ${minUsd} and ${maxUsd} USD`);
    }
    const id = 'ord_' + crypto.randomBytes(9).toString('base64url');
    if (method === 'test-card') {
      if (!this.config.testCredits) throw userError('Test card payments are off on this network');
      const cs = await this.stripe.createTestCheckout({
        amountCents: Math.round(usd * 100), orderId: id, kaptraAddress: address,
        successUrl: `${this.config.publicUrl}/?order=${id}`, cancelUrl: `${this.config.publicUrl}/?cancelled=${id}`,
      });
      this.store.putOrder({ id, kind: 'checkout-test', address, amountUsd: String(amount), stripeId: cs.id, status: 'created', created: Date.now() });
      return { id, kind: 'checkout-test', url: cs.url };
    }
    if (!this.base?.address) throw userError('The gateway has no deposit address yet');
    const s = await this.stripe.createOnramp({
      depositAddress: this.base.address, amountUsd: String(amount), orderId: id, kaptraAddress: address, customerIp,
    });
    this.store.putOrder({ id, kind: 'onramp', address, amountUsd: String(amount), stripeId: s.id, status: 'created', created: Date.now() });
    return { id, kind: 'onramp', client_secret: s.client_secret };
  }

  orderView(id) {
    const o = this.store.order(id);
    if (!o) return null;
    return {
      id: o.id, kind: o.kind, status: o.status, address: o.address, amount_usd: o.amountUsd,
      credited: o.creditedMicro ? fromMicro(o.creditedMicro) : null, kaptra_tx: o.kaptraTx || null,
      base_tx: o.baseTx || null, error: o.status === 'failed' ? o.error : null,
    };
  }

  // ------------------------------------------------------------ Stripe events

  findOrder(obj) {
    const byMeta = obj.metadata?.order && this.store.order(obj.metadata.order);
    return byMeta || this.store.orders((o) => o.stripeId === obj.id)[0] || null;
  }

  // handleEvent is idempotent: Stripe retries webhooks.
  handleEvent(ev) {
    const obj = ev.data?.object || {};
    if (ev.type === 'crypto.onramp_session.updated') return this.onOnramp(ev, obj);
    if (ev.type === 'checkout.session.completed') return this.onCheckout(ev, obj);
    return 'ignored';
  }

  ensureOrder(obj, kind) {
    let o = this.findOrder(obj);
    if (!o) {
      // the webhook knows the order (our own metadata) even if our file was lost
      const address = obj.metadata?.kaptra_address;
      if (!isAddress(address, this.config.prefix || 'kptr')) return null;
      o = this.store.putOrder({ id: obj.metadata.order || 'ord_' + obj.id, kind, address, stripeId: obj.id, status: 'created', created: Date.now() });
    }
    return o;
  }

  onOnramp(ev, s) {
    const o = this.ensureOrder(s, 'onramp');
    if (!o) return 'unknown order';
    if (['credited', 'crediting'].includes(o.status)) return 'already';
    if (s.status === 'rejected') { this.store.putOrder({ id: o.id, status: 'failed', error: 'Stripe rejected the purchase' }); return 'rejected'; }
    if (s.status === 'fulfillment_processing') { this.store.putOrder({ id: o.id, status: 'paying' }); return 'paying'; }
    if (s.status !== 'fulfillment_complete') return 'waiting';
    const td = s.transaction_details || {};
    if (td.destination_network !== 'base' || td.destination_currency !== 'usdc') {
      this.store.putOrder({ id: o.id, status: 'failed', error: `delivered ${td.destination_currency} on ${td.destination_network}` });
      return 'wrong asset';
    }
    if (!ev.livemode) {
      // Stripe's sandbox does not move real coins: on a test network the
      // gateway credits the purchase as "stripe-test" dollars.
      if (!this.config.testCredits) return 'test event ignored';
      this.store.putOrder({ id: o.id, status: 'paid', chain: 'stripe-test',
        credits: [{ sourceTx: 'onramp:' + s.id, amount: toMicro(td.destination_amount).toString() }] });
      return 'paid';
    }
    if (String(td.wallet_address || '').toLowerCase() !== String(this.base.address).toLowerCase()) {
      this.store.putOrder({ id: o.id, status: 'failed', error: 'USDC went to another wallet' });
      return 'other wallet';
    }
    this.store.putOrder({ id: o.id, status: 'paid', chain: 'base', baseTx: td.transaction_id });
    return 'paid';
  }

  onCheckout(ev, cs) {
    if (ev.livemode) { log('live checkout event ignored: the gateway sells no USDC through Checkout', cs.id); return 'live ignored'; }
    if (!this.config.testCredits || cs.payment_status !== 'paid') return 'ignored';
    const o = this.ensureOrder(cs, 'checkout-test');
    if (!o) return 'unknown order';
    if (['credited', 'crediting', 'paid'].includes(o.status)) return 'already';
    this.store.putOrder({ id: o.id, status: 'paid', chain: 'stripe-test',
      credits: [{ sourceTx: 'checkout:' + cs.id, amount: (BigInt(cs.amount_total) * 10_000n).toString() }] });
    return 'paid';
  }

  // ------------------------------------------------------------ crediting

  async creditPaid() {
    for (const o of this.store.orders((x) => x.status === 'paid')) {
      try {
        await this.credit(o);
      } catch (e) {
        const attempts = (o.attempts || 0) + 1;
        const waiting = /confirmations|could not be found|not found/i.test(e.message);
        this.store.putOrder({ id: o.id, attempts, lastError: e.message,
          ...(attempts > 360 && !waiting ? { status: 'failed', error: e.message } : {}) });
        if (!waiting) log('credit', o.id, e.message);
      }
    }
  }

  async credit(o) {
    let credits = o.credits;
    if (o.chain === 'base') {
      const found = await this.base.transfersTo(o.baseTx);
      if (!found.length) { this.store.putOrder({ id: o.id, status: 'failed', error: 'no USDC reached the gateway in ' + o.baseTx }); return; }
      credits = found.map((t) => ({ sourceTx: t.sourceTx, amount: t.amount.toString() }));
    }
    let total = 0n, last = null;
    for (const c of credits) {
      const done = await this.kaptra.deposit(o.chain, c.sourceTx);
      if (!done) {
        const r = await this.kaptra.confirmDeposit({ chain: o.chain, sourceTx: c.sourceTx, recipient: o.address, amount: c.amount, reference: o.stripeId || o.id });
        if (r.code && !/already credited/.test(r.log || '')) throw new Error('confirm-deposit: ' + r.log);
        last = r.txhash;
      }
      total += BigInt(c.amount);
    }
    this.store.putOrder({ id: o.id, status: 'credited', creditedMicro: total.toString(), kaptraTx: last || o.kaptraTx, credits });
    log('credited', o.id, fromMicro(total), 'USDC to', o.address);
  }

  // ------------------------------------------------------------ withdrawals

  async payWithdrawals() {
    const queue = await this.kaptra.pendingWithdrawals();
    for (const w of queue) {
      try {
        await this.payOne(w);
      } catch (e) {
        log('withdrawal', w.id, e.message);
      }
    }
  }

  async payOne(w) {
    if (w.chain !== 'base') {
      const r = await this.kaptra.refundWithdrawal(w.id, `the gateway pays out on base only, not ${w.chain}`);
      if (r.code) throw new Error(r.log);
      return;
    }
    let p = this.store.payout(w.id);
    if (!p) {
      const amount = BigInt(w.amount);
      if ((await this.base.balance()) < amount) { log('reserve too low for withdrawal', w.id); return; }
      const s = await this.base.signTransfer(w.address, amount);
      // save before sending: after a crash we resend the same signed tx, never a new one
      p = this.store.putPayout({ id: w.id, hash: s.hash, raw: s.raw, nonce: s.nonce, status: 'signed', to: w.address, amount: w.amount });
    }
    if (p.status === 'done') return;
    const rc = await this.base.receipt(p.hash);
    if (!rc) {
      await this.base.send(p.raw).catch((e) => { if (!/already known|nonce too low/i.test(e.message)) throw e; });
      if (p.status === 'signed') this.store.putPayout({ id: w.id, status: 'sent' });
      return;
    }
    if (!rc.ok) {
      const r = await this.kaptra.refundWithdrawal(w.id, 'payout transaction failed on base ' + p.hash);
      if (r.code) throw new Error(r.log);
      this.store.putPayout({ id: w.id, status: 'refunded' });
      return;
    }
    if (!rc.deep) return;
    const r = await this.kaptra.completeWithdrawal(w.id, p.hash);
    if (r.code && !/not pending/.test(r.log || '')) throw new Error(r.log);
    this.store.putPayout({ id: w.id, status: 'done', raw: undefined });
    log('paid withdrawal', w.id, fromMicro(w.amount), 'USDC to', w.address, p.hash);
  }

  // ------------------------------------------------------------ public info

  async info() {
    const [params, stats, reserve] = await Promise.all([
      this.kaptra.params().catch(() => null),
      this.kaptra.stats().catch(() => null),
      this.base?.address ? this.base.balance().catch(() => null) : null,
    ]);
    const s = stats?.stats;
    const outstanding = s ? BigInt(s.deposited) - BigInt(s.withdrawn) : null;
    return {
      network: this.base?.network || null,
      deposit_address: this.base?.address || null,
      usdc_contract: this.base?.usdc || null,
      denom: stats?.denom || params?.denom || 'uusdc',
      operators: params?.operators || [],
      chains: params?.chains || [],
      paused: !!params?.paused,
      onramp: !!this.stripe?.key,
      test_card: !!this.config.testCredits,
      min_usd: this.config.minUsd, max_usd: this.config.maxUsd,
      publishable_key: this.config.publishableKey || null,
      reserve_usdc: reserve === null ? null : fromMicro(reserve),
      deposited: s ? fromMicro(s.deposited) : null,
      withdrawn: s ? fromMicro(s.withdrawn) : null,
      pending: s ? fromMicro(s.pending) : null,
      outstanding: outstanding === null ? null : fromMicro(outstanding),
    };
  }
}

export function userError(msg) {
  const e = new Error(msg);
  e.user = true;
  return e;
}
