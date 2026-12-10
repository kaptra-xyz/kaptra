// Kaptra side of the gateway: operator transactions through the kaptrad CLI
// (key in a local keyring, like the faucet) and queries over REST.
import { execFile } from 'node:child_process';
import { serial } from './util.mjs';

export class Kaptra {
  constructor({ bin = 'kaptrad', home, key = 'gateway', keyring = 'test', chainId, node, rest, gasPrices = '0.0025ukptr', fetchImpl = fetch, exec = execFile }) {
    Object.assign(this, { bin, home, key, keyring, chainId, node, gasPrices });
    this.rest = rest.replace(/\/$/, '');
    this.fetch = fetchImpl;
    this.exec = exec;
    this.queue = serial();
  }

  run(args) {
    return new Promise((resolve, reject) => {
      this.exec(this.bin, args, { timeout: 60_000, maxBuffer: 4 << 20 }, (err, stdout, stderr) => {
        if (err) return reject(new Error((stderr || err.message).toString().trim().split('\n').pop()));
        resolve(stdout.toString());
      });
    });
  }

  async get(path) {
    const r = await this.fetch(this.rest + path);
    const j = await r.json().catch(() => ({}));
    if (r.status === 404 || j.code === 5) return null;
    if (!r.ok) throw new Error(j.message || `REST HTTP ${r.status}`);
    return j;
  }

  // tx sends one gateway transaction and waits until it is in a block.
  // Returns { txhash, code, log }; code 0 is success.
  tx(sub, ...args) { return this.send(['gateway', sub, ...args]); }

  // send runs `kaptrad tx <args...>` from the operator key (any module), with
  // an optional memo, and waits for the block. A memo lets a caller find the
  // transaction again after a crash (findByMemo).
  send(args, { memo } = {}) {
    return this.queue(async () => {
      let out;
      try {
        out = await this.run([
        'tx', ...args.map(String),
        ...(args[0] === 'bank' ? [] : ['--from', this.key]),
        '--keyring-backend', this.keyring, '--home', this.home,
        '--chain-id', this.chainId, '--node', this.node, ...(memo ? ['--note', memo] : []),
        '--gas', 'auto', '--gas-adjustment', '1.5', '--gas-prices', this.gasPrices, '-y', '-o', 'json',
        ]);
      } catch (e) {
        // --gas auto simulates first: a refused message fails here, before broadcast
        return { txhash: null, code: -1, log: e.message };
      }
      const res = JSON.parse(out.slice(out.indexOf('{')));
      if (res.code) return { txhash: res.txhash, code: res.code, log: res.raw_log };
      return this.waitTx(res.txhash);
    });
  }

  // txs lists transactions matching a CometBFT event query, oldest first.
  async txs(query, { page = 1, limit = 50, desc = false } = {}) {
    const q = new URLSearchParams({ query, page: String(page), limit: String(limit), order_by: desc ? 'ORDER_BY_DESC' : 'ORDER_BY_ASC' });
    const j = await this.get('/cosmos/tx/v1beta1/txs?' + q);
    return { txs: j?.tx_responses || [], total: Number(j?.total || 0) };
  }

  // findByMemo: a successful transaction of `sender` with this memo. With
  // fromHeight it reads every transaction of the sender since that height (a
  // refund or a burn always comes after the request it answers), so it still
  // finds old ones after the service's own books were lost; without it, the
  // last 100.
  async findByMemo(sender, memo, fromHeight = 0) {
    if (!fromHeight) {
      const { txs } = await this.txs(`message.sender='${sender}'`, { limit: 100, desc: true });
      return txs.find((t) => t.tx?.body?.memo === memo && t.code === 0) || null;
    }
    for (let page = 1; page <= 200; page++) {
      const { txs } = await this.txs(`message.sender='${sender}' AND tx.height>=${Number(fromHeight)}`, { page, limit: 100 });
      const hit = txs.find((t) => t.tx?.body?.memo === memo && t.code === 0);
      if (hit) return hit;
      if (txs.length < 100) return null;
    }
    throw new Error('too many transactions to search for ' + memo);
  }

  // supply: total amount of a coin on the chain (minted minus burned)
  supply(denom) {
    return this.get(`/cosmos/bank/v1beta1/supply/by_denom?denom=${encodeURIComponent(denom)}`).then((j) => BigInt(j?.amount?.amount || 0));
  }

  balance(address, denom) {
    return this.get(`/cosmos/bank/v1beta1/balances/${address}/by_denom?denom=${encodeURIComponent(denom)}`).then((j) => BigInt(j?.balance?.amount || 0));
  }

  async waitTx(hash, timeoutMs = 40_000) {
    const until = Date.now() + timeoutMs;
    while (Date.now() < until) {
      const j = await this.get('/cosmos/tx/v1beta1/txs/' + hash).catch(() => null);
      if (j?.tx_response) return { txhash: hash, code: j.tx_response.code, log: j.tx_response.raw_log, height: j.tx_response.height };
      await new Promise((r) => setTimeout(r, 1000));
    }
    throw new Error('transaction not in a block after 40 s: ' + hash);
  }

  confirmDeposit({ chain, sourceTx, recipient, amount, reference }) {
    return this.tx('confirm-deposit', chain, sourceTx, recipient, amount, reference || 'gateway');
  }
  completeWithdrawal(id, destTx) { return this.tx('complete-withdrawal', id, destTx); }
  refundWithdrawal(id, note) { return this.tx('refund-withdrawal', id, note); }

  params() { return this.get('/kaptra/gateway/v1/params').then((j) => j?.params); }
  stats() { return this.get('/kaptra/gateway/v1/stats'); }
  deposit(chain, sourceTx) {
    return this.get(`/kaptra/gateway/v1/deposit?chain=${encodeURIComponent(chain)}&source_tx=${encodeURIComponent(sourceTx)}`).then((j) => j?.deposit || null);
  }
  pendingWithdrawals(afterId = 0) {
    return this.get(`/kaptra/gateway/v1/withdrawals?status=1&after_id=${afterId}&limit=50`).then((j) => j?.withdrawals || []);
  }
}
