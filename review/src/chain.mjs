// What the review service needs from the chain: the token with a given ticker
// (tickers are unique on Kaptra) and who created it.
export class Chain {
  constructor(rest, { fetchImpl = fetch, rpc = '' } = {}) { this.rest = rest.replace(/\/$/, ''); this.rpc = rpc.replace(/\/$/, ''); this.fetch = fetchImpl; }
  async get(p) {
    const r = await this.fetch(this.rest + p, { signal: AbortSignal.timeout(10_000) });
    if (r.status === 404) return null;
    const j = await r.json().catch(() => ({}));
    if (!r.ok) { if (/not found/i.test(j.message || '')) return null; throw new Error(j.message || 'REST ' + r.status); }
    return j;
  }
  // token by denom or ticker; null when there is none
  async token(denomOrSymbol) {
    const j = await this.get('/kaptra/tokenfactory/v1/token?denom=' + encodeURIComponent(denomOrSymbol));
    return j?.token || null;
  }
  // denom of a bank coin that is not a factory token (ukptr, ibc/...): checks it exists
  async supply(denom) {
    const j = await this.get('/cosmos/bank/v1beta1/supply/by_denom?denom=' + encodeURIComponent(denom));
    return j?.amount?.amount || '0';
  }
  // Whether the address is an AI agent's key on the chain: some owner gave it
  // a spending budget in x/agent. That module has no REST route, so this asks
  // the node's RPC directly. null when the RPC is not configured or fails.
  async isAgentKey(address) {
    if (!this.rpc || !/^kptr1[0-9a-z]{38,58}$/.test(address)) return null;
    const a = Buffer.from(address, 'utf8');
    const data = Buffer.concat([Buffer.from([0x0a, a.length]), a]).toString('hex');
    try {
      const r = await this.fetch(`${this.rpc}/abci_query?path=${encodeURIComponent('"/kaptra.agent.v1.Query/GrantsByAgent"')}&data=0x${data}`, { signal: AbortSignal.timeout(10_000) });
      const j = await r.json();
      const resp = j?.result?.response;
      if (!resp || resp.code) return null;
      return Boolean(resp.value); // an empty answer means no grants
    } catch { return null; }
  }
}
