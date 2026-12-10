/* Kaptra wallet page. The 12 words are made and kept in this browser only,
   encrypted with the person's password (wallet-core.js: PBKDF2 + AES-GCM).
   A request from an AI assistant comes in the URL fragment (#pay?... or
   #budget?...), which never reaches any server. Nothing is signed without the
   password and a press on Confirm. */
(() => {
  const C = window.KaptraWalletCore;
  const cfg = window.KAPTRA_WALLET_CONFIG || {};
  const KEY = 'kaptra-wallet-v1';
  const $ = (id) => document.getElementById(id);
  const tokens = C.knownTokens(cfg.kusdtDenom || undefined);
  const explorer = (cfg.explorer || 'https://block.kaptra.xyz').replace(/\/$/, '');

  // ---------- storage
  const loadVault = () => { try { return JSON.parse(localStorage.getItem(KEY) || 'null'); } catch (e) { return null; } };
  const saveVault = (v) => localStorage.setItem(KEY, JSON.stringify(v));

  // ---------- small UI helpers
  const SCREENS = ['intro', 'words', 'verify', 'import', 'password', 'home'];
  const show = (id) => SCREENS.forEach((s) => { $(s).hidden = s !== id; });
  function say(box, kind, text, link) {
    const el = (typeof box === 'string') ? $(box) : box;
    el.innerHTML = '';
    if (!text) return;
    const d = document.createElement('div');
    d.className = 'msg ' + kind;
    const s = document.createElement('span'); s.textContent = text; d.append(s);
    if (link) { d.append(' '); const a = document.createElement('a'); a.href = link.href; a.target = '_blank'; a.rel = 'noopener'; a.textContent = link.text; d.append(a); }
    el.append(d);
  }
  const errText = (e) => {
    const m = String(e && e.message || e);
    if (/wrong password/.test(m)) return 'Неверный пароль.';
    if (/insufficient funds|spendable balance/i.test(m)) return 'Не хватает денег на кошельке (сумма плюс небольшая комиссия сети).';
    if (/does not exist on chain|account .* not found/i.test(m)) return 'На кошельке ещё нет монет для комиссии сети. Получите тестовые монеты и попробуйте снова.';
    if (/Failed to fetch|NetworkError|network/i.test(m)) return 'Нет связи с сетью Kaptra. Проверьте интернет и попробуйте ещё раз.';
    return m;
  };
  // the address with its first and last 6 characters highlighted, so people compare them
  function paintAddr(el, a) {
    el.innerHTML = '';
    const b1 = document.createElement('b'); b1.textContent = a.slice(0, 10);
    const mid = document.createTextNode(a.slice(10, -6));
    const b2 = document.createElement('b'); b2.textContent = a.slice(-6);
    el.append(b1, mid, b2);
  }

  // ---------- request from the assistant
  let request = null;
  function readRequest() {
    request = null;
    $('req').hidden = true;
    if (!location.hash || location.hash.length < 3) return;
    try {
      const r = C.parseFragment(location.hash, tokens);
      if (r.kind === 'none') return;
      request = r;
    } catch (e) {
      $('req').hidden = false; $('reqPay').hidden = true; $('reqBudget').hidden = true; $('reqForm').hidden = true;
      say('reqMsg', 'error', 'Запрос повреждён, его нельзя выполнить: ' + errText(e));
      return;
    }
    $('req').hidden = false; say('reqMsg');
    $('reqOk').disabled = false; $('reqNo').disabled = false; $('reqPass').value = '';
    $('reqPay').hidden = request.kind !== 'pay';
    $('reqBudget').hidden = request.kind !== 'budget';
    if (request.kind === 'pay') {
      $('payAmount').textContent = request.amount;
      $('payToken').textContent = request.token.symbol;
      paintAddr($('payTo'), request.to);
      $('payNote').textContent = request.note || '—';
    } else {
      $('budLabel').textContent = request.label || '';
      paintAddr($('budAgent'), request.agent);
      $('budDaily').textContent = request.daily;
      $('budPer').textContent = request.per ? request.per + ' KPTR' : 'не ограничено отдельно';
      $('budTo').innerHTML = '';
      if (request.to.length) request.to.forEach((t) => { const c = document.createElement('code'); c.className = 'addr'; paintAddr(c, t); $('budTo').append(c, document.createElement('br')); });
      else $('budTo').textContent = 'любому';
      $('budDays').textContent = request.days ? request.days + ' дн.' : 'пока не отключите';
    }
    const v = loadVault();
    $('reqNeedWallet').hidden = !!v;
    $('reqForm').hidden = !v;
    if (v) $('payFrom').textContent = v.address;
  }

  $('reqForm').addEventListener('submit', async (ev) => {
    ev.preventDefault();
    const v = loadVault(); if (!v || !request) return;
    const btn = $('reqOk'); btn.disabled = true; $('reqNo').disabled = true;
    say('reqMsg', 'info', 'Подписываем и отправляем…');
    try {
      const words = await C.unlock(v, $('reqPass').value);
      $('reqPass').value = '';
      let res;
      if (request.kind === 'pay') {
        res = await C.pay(cfg, words, { to: request.to, units: request.units, denom: request.token.denom, ref: request.ref, note: request.note });
        say('reqMsg', 'success', 'Оплачено. Вернитесь в чат и скажите ассистенту: «готово».', { href: explorer + '/tx/' + res.tx, text: res.tx.slice(0, 12) + '…' });
      } else {
        res = await C.grantBudget(cfg, words, request);
        say('reqMsg', 'success', 'Бюджет выдан. Вернитесь в чат: ассистент может платить в пределах лимита.', { href: explorer + '/tx/' + res.tx, text: res.tx.slice(0, 12) + '…' });
      }
      $('reqForm').hidden = true;
      history.replaceState(null, '', location.pathname + location.search);
      request = null;
      refresh();
    } catch (e) {
      say('reqMsg', 'error', errText(e));
      btn.disabled = false;
    }
    $('reqNo').disabled = false;
  });
  $('reqNo').addEventListener('click', () => {
    history.replaceState(null, '', location.pathname + location.search);
    request = null; $('req').hidden = true;
  });

  // ---------- create / import
  let pending = null; // { mnemonic, address } until the password is set
  $('btnCreate').addEventListener('click', async () => {
    pending = await C.generate(12);
    const ol = $('wordList'); ol.innerHTML = '';
    pending.mnemonic.split(' ').forEach((w) => { const li = document.createElement('li'); li.textContent = w; ol.append(li); });
    $('wroteDown').checked = false; $('wordsNext').disabled = true;
    show('words');
  });
  $('btnImport').addEventListener('click', () => { $('importWords').value = ''; say('importMsg'); show('import'); });
  document.querySelectorAll('[data-back]').forEach((b) => b.addEventListener('click', () => { pending = null; show('intro'); }));
  $('wroteDown').addEventListener('change', () => { $('wordsNext').disabled = !$('wroteDown').checked; });

  let checkIdx = [];
  $('wordsNext').addEventListener('click', () => {
    const n = pending.mnemonic.split(' ').length;
    const a = 1 + Math.floor(Math.random() * n); let b;
    do { b = 1 + Math.floor(Math.random() * n); } while (b === a);
    checkIdx = [Math.min(a, b), Math.max(a, b)];
    $('n1').textContent = checkIdx[0]; $('n2').textContent = checkIdx[1];
    $('w1').value = ''; $('w2').value = ''; say('verifyMsg');
    $('wordList').innerHTML = ''; // the words are not on screen while checking
    show('verify');
  });
  $('verifyBack').addEventListener('click', () => {
    const ol = $('wordList'); ol.innerHTML = '';
    pending.mnemonic.split(' ').forEach((w) => { const li = document.createElement('li'); li.textContent = w; ol.append(li); });
    show('words');
  });
  $('verifyNext').addEventListener('click', () => {
    const w = pending.mnemonic.split(' ');
    const ok = $('w1').value.trim().toLowerCase() === w[checkIdx[0] - 1] && $('w2').value.trim().toLowerCase() === w[checkIdx[1] - 1];
    if (!ok) return say('verifyMsg', 'error', 'Слова не совпадают. Проверьте запись на бумаге.');
    show('password');
  });
  $('importNext').addEventListener('click', async () => {
    const m = C.normalize($('importWords').value);
    const n = m.split(' ').length;
    if (n !== 12 && n !== 24) return say('importMsg', 'error', 'Нужно 12 или 24 слова.');
    try { pending = { mnemonic: m, address: await C.addressOf(m) }; }
    catch (e) { return say('importMsg', 'error', 'В словах ошибка: проверьте каждое слово и порядок.'); }
    $('importWords').value = '';
    show('password');
  });
  $('passNext').addEventListener('click', async () => {
    const p1 = $('pass1').value, p2 = $('pass2').value;
    if (p1.length < 8) return say('passMsg', 'error', 'Пароль слишком короткий: нужно не меньше 8 символов.');
    if (p1 !== p2) return say('passMsg', 'error', 'Пароли не совпадают.');
    $('passNext').disabled = true; say('passMsg', 'info', 'Закрываем кошелёк паролем…');
    try {
      saveVault(await C.lock(pending.mnemonic, p1));
      pending = null; $('pass1').value = ''; $('pass2').value = ''; say('passMsg');
      start();
    } catch (e) { say('passMsg', 'error', errText(e)); }
    $('passNext').disabled = false;
  });

  // ---------- the wallet
  async function refresh() {
    const v = loadVault(); if (!v) return;
    try {
      const bs = await C.balances(cfg, v.address);
      const box = $('bal'); box.innerHTML = '';
      bs.forEach((b) => { const s = document.createElement('span'); s.textContent = b.amount; const sm = document.createElement('small'); sm.textContent = b.symbol; s.append(sm); box.append(s); });
    } catch (e) { say('homeMsg', 'error', errText(e)); }
    try {
      const list = await C.budgets(cfg, v.address);
      const box = $('budgets'); box.innerHTML = '';
      if (!list.length) { const s = document.createElement('span'); s.className = 'muted'; s.textContent = 'Пока никому.'; box.append(s); }
      list.forEach((g) => {
        const d = document.createElement('div'); d.className = 'budget';
        const row = document.createElement('div'); row.className = 'row';
        const name = document.createElement('div');
        const t = document.createElement('b'); t.textContent = g.label || g.agent.slice(0, 12) + '…' + g.agent.slice(-6); name.append(t);
        const btn = document.createElement('button'); btn.type = 'button'; btn.className = 'secondary small'; btn.textContent = 'Отключить';
        btn.addEventListener('click', () => revoke(g.agent, btn));
        row.append(name, btn);
        const info = document.createElement('div'); info.className = 'muted';
        const parts = [['В день', g.daily && g.daily + ' KPTR'], ['Осталось сегодня', g.left && g.left + ' KPTR'], ['За платёж', g.per && g.per + ' KPTR'], ['До', g.expires && new Date(g.expires * 1000).toLocaleDateString()]].filter((p) => p[1]);
        parts.forEach(([k, val], i) => { const l = document.createElement('span'); l.textContent = k; info.append(i ? ' · ' : '', l, ': ' + val); });
        d.append(row, info); box.append(d);
      });
    } catch (e) { /* the list is a convenience; balances already showed any network error */ }
  }
  async function revoke(agent, btn) {
    const v = loadVault(); if (!v) return;
    const pass = prompt('Пароль кошелька, чтобы отключить бюджет');
    if (!pass) return;
    btn.disabled = true; say('budMsg', 'info', 'Отключаем…');
    try { const r = await C.revokeBudget(cfg, await C.unlock(v, pass), agent); say('budMsg', 'success', 'Отключено.', { href: explorer + '/tx/' + r.tx, text: r.tx.slice(0, 12) + '…' }); refresh(); }
    catch (e) { say('budMsg', 'error', errText(e)); btn.disabled = false; }
  }
  $('refresh').addEventListener('click', () => { say('homeMsg'); refresh(); });
  $('copyAddr').addEventListener('click', () => {
    const a = loadVault().address;
    if (window.KaptraUI) window.KaptraUI.copy(a); else navigator.clipboard.writeText(a);
  });
  $('faucet').addEventListener('click', async () => {
    const v = loadVault(); const btn = $('faucet'); btn.disabled = true;
    say('homeMsg', 'info', 'Просим тестовые монеты…');
    try {
      const r = await fetch(cfg.faucet || '/api/faucet', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ address: v.address }) });
      const j = await r.json().catch(() => ({}));
      if (!r.ok || !j.ok) throw new Error(j.error || ('HTTP ' + r.status));
      say('homeMsg', 'success', 'Монеты отправлены. Через несколько секунд нажмите «Обновить».');
      setTimeout(refresh, 6000);
    } catch (e) { say('homeMsg', 'error', 'Кран не выдал монеты: ' + errText(e)); }
    btn.disabled = false;
  });
  $('forgetOk').addEventListener('change', () => { $('forget').disabled = !$('forgetOk').checked; });
  $('forget').addEventListener('click', () => { localStorage.removeItem(KEY); location.reload(); });

  function start() {
    const v = loadVault();
    readRequest();
    if (!v) { show('intro'); return; }
    paintAddr($('myAddr'), v.address);
    show('home');
    refresh();
  }
  window.addEventListener('hashchange', readRequest);
  start();
})();
