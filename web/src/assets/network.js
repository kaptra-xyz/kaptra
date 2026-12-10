{
  const chain = JSON.parse(document.getElementById('chain-info').textContent);
  const ui = document.getElementById('net-ui').dataset;
  const faucetUrl = document.getElementById('net-ui').dataset.faucet;
  const fmt = n => Number(n).toLocaleString(document.documentElement.lang);

  // live network figures from public RPC and REST
  const setText = (id, v) => { const el = document.getElementById(id); if (el) el.textContent = v; };
  const live = async () => {
    try {
      const st = await fetch(chain.rpc + '/status', { cache: 'no-store' }).then(r => r.json());
      const info = st.result.sync_info;
      setText('st-height', fmt(info.latest_block_height));
      const age = Math.max(0, Math.round((Date.now() - Date.parse(info.latest_block_time)) / 1000));
      document.getElementById('st-dot').className = age < 60 ? 'live-dot on' : 'live-dot';
      setText('st-state', (age < 60 ? ui.online : ui.stale) + ' · ' + ui.ago.replace('{s}', age));
    } catch (e) {
      setText('st-state', ui.offline);
      setText('st-height', '—');
    }
    try {
      const sup = await fetch(chain.rest + '/cosmos/bank/v1beta1/supply/by_denom?denom=' + chain.stakeCurrency.coinMinimalDenom).then(r => r.json());
      setText('st-supply', fmt(Math.round(Number(sup.amount.amount) / 10 ** chain.stakeCurrency.coinDecimals)));
      const vals = await fetch(chain.rest + '/cosmos/staking/v1beta1/validators?status=BOND_STATUS_BONDED&pagination.count_total=true&pagination.limit=1').then(r => r.json());
      setText('st-vals', fmt(vals.pagination.total));
    } catch (e) {
      setText('st-supply', '—');
      setText('st-vals', '—');
    }
  };
  live();
  setInterval(() => { if (!document.hidden) live(); }, 15000);

  // add the chain to Keplr or Leap
  const walletMsg = document.getElementById('wallet-msg');
  const say = (el, text, ok) => { el.textContent = text; el.className = 'msg ' + (ok ? 'ok' : 'err'); };
  document.querySelectorAll('[data-wallet]').forEach(btn => btn.addEventListener('click', async () => {
    const name = btn.dataset.wallet;
    const w = window[name];
    if (!w) { say(walletMsg, ui['no' + name], false); return; }
    try {
      await w.experimentalSuggestChain(chain);
      await w.enable(chain.chainId);
      const key = await w.getKey(chain.chainId);
      say(walletMsg, ui.added.replace('{addr}', key.bech32Address), true);
      const input = document.getElementById('faucet-address');
      if (input && !input.value) input.value = key.bech32Address;
    } catch (e) {
      say(walletMsg, ui.walletErr + ' ' + (e.message || e), false);
    }
  }));

  // faucet
  const form = document.getElementById('faucet-form');
  if (form) form.addEventListener('submit', async ev => {
    ev.preventDefault();
    const msg = document.getElementById('faucet-msg');
    const btn = form.querySelector('button');
    const address = document.getElementById('faucet-address').value.trim();
    if (!new RegExp('^' + chain.bech32Config.bech32PrefixAccAddr + '1[02-9ac-hj-np-z]{38,58}$').test(address)) {
      say(msg, ui.badAddr, false); return;
    }
    btn.disabled = true;
    say(msg, ui.sending, true);
    try {
      const r = await fetch(faucetUrl, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ address }) });
      const data = await r.json().catch(() => ({}));
      if (r.ok && data.ok) {
        msg.textContent = '';
        msg.className = 'msg ok';
        msg.append(ui.sent + ' ');
        const a = document.createElement('a');
        a.href = document.getElementById('net-ui').dataset.explorer + '/tx/' + encodeURIComponent(data.txhash);
        a.textContent = String(data.txhash).slice(0, 12) + '…';
        msg.append(a);
      } else if (r.status === 429) {
        say(msg, ui.limit.replace('{h}', Math.ceil((data.retry_after_seconds || 3600) / 3600)), false);
      } else {
        say(msg, ui.failed + (data.error ? ' (' + data.error + ')' : ''), false);
      }
    } catch (e) {
      say(msg, ui.failed, false);
    }
    btn.disabled = false;
  });
}
