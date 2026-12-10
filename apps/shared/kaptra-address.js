/* Kaptra apps: safe sending.
   1. KaptraAddress.check(network, address) tells a mistyped address apart before
      anything is signed: bech32 checksum for kptr1…, base58check for Tron, EIP-55
      for mixed-case 0x… addresses, length for Solana.
   2. KaptraAddress.confirm({...}) shows the full address before a transfer, says
      whether this wallet has sent there before and warns about look-alike
      addresses (address poisoning). Resolves true only when the person confirms.
   3. KaptraAddress.remember(from, network, address) after a transfer went out.
   Load after kaptra-ui.js (defer). Text in EN/ES/RU, picked from <html lang>. */
(() => {
  const lang = ['en', 'es', 'ru'].includes(document.documentElement.lang) ? document.documentElement.lang : 'en';
  const T = {
    en: {
      empty: 'Enter the recipient address.',
      kptrPrefix: 'A Kaptra wallet address starts with kptr1.',
      valoper: 'This is a validator address, not a wallet. Use an address that starts with kptr1.',
      mixedCase: 'The address mixes capital and small letters. Copy it again from the recipient.',
      badChars: 'The address has characters that cannot be in it. Copy it again from the recipient.',
      checksum: 'There is a typo in the address: its check code does not match. A letter is missing, extra or wrong. Copy it again from the recipient.',
      length: 'The address has the wrong length. Copy it again from the recipient.',
      tron: 'This is not a Tron (TRC20) address. It starts with T and has 34 characters.',
      evm: 'This is not an address in this network. It starts with 0x and has 40 more characters.',
      evmZero: 'This is the zero address. Anything sent there is lost forever.',
      sol: 'This is not a Solana address.',
      title: 'Check the recipient',
      network: 'Network',
      to: 'Recipient address',
      compare: 'Compare the start and the end with the address the recipient gave you, character by character.',
      known: n => `You have sent to this address before (${n} ${n === 1 ? 'time' : 'times'}).`,
      fresh: 'You have not sent to this address before. Make sure it is the right one.',
      noCheck: 'This address has no check code (all small letters), so a typo in it cannot be caught. Check it especially carefully.',
      look: a => `Danger: this address looks like one you sent to before (${a}), but it is a different address. Scammers create look-alike addresses and slip them into your history. Copy the address from the recipient again.`,
      unused: 'No transaction has ever been made from or to this address in Kaptra.',
      final: 'A transfer cannot be cancelled or reversed. Only the recipient can send the money back.',
      tick: 'I have checked the address with the recipient',
      ok: 'Confirm and send',
      cancel: 'Cancel',
      amount: 'Amount', fee: 'Fee', receive: 'Recipient gets', mintTitle: 'Mint tokens to another address', withdrawTitle: 'Check the withdrawal address',
    },
    es: {
      empty: 'Indica la dirección del destinatario.',
      kptrPrefix: 'Una dirección de billetera Kaptra empieza por kptr1.',
      valoper: 'Esta es la dirección de un validador, no de una billetera. Usa una dirección que empiece por kptr1.',
      mixedCase: 'La dirección mezcla mayúsculas y minúsculas. Cópiala de nuevo del destinatario.',
      badChars: 'La dirección tiene caracteres que no pueden estar en ella. Cópiala de nuevo del destinatario.',
      checksum: 'Hay un error en la dirección: su código de control no coincide. Falta, sobra o está mal una letra. Cópiala de nuevo del destinatario.',
      length: 'La dirección tiene una longitud incorrecta. Cópiala de nuevo del destinatario.',
      tron: 'Esta no es una dirección de Tron (TRC20). Empieza por T y tiene 34 caracteres.',
      evm: 'Esta no es una dirección de esta red. Empieza por 0x y tiene 40 caracteres más.',
      evmZero: 'Esta es la dirección cero. Lo que se envía ahí se pierde para siempre.',
      sol: 'Esta no es una dirección de Solana.',
      title: 'Revisa el destinatario',
      network: 'Red',
      to: 'Dirección del destinatario',
      compare: 'Compara el inicio y el final con la dirección que te dio el destinatario, carácter por carácter.',
      known: n => `Ya enviaste a esta dirección (${n} ${n === 1 ? 'vez' : 'veces'}).`,
      fresh: 'Nunca enviaste a esta dirección. Asegúrate de que es la correcta.',
      noCheck: 'Esta dirección no tiene código de control (todo en minúsculas), así que un error en ella no se detecta. Revísala con especial cuidado.',
      look: a => `Peligro: esta dirección se parece a una a la que ya enviaste (${a}), pero es otra. Los estafadores crean direcciones parecidas y las cuelan en tu historial. Copia de nuevo la dirección del destinatario.`,
      unused: 'Esta dirección nunca ha hecho ni recibido una transacción en Kaptra.',
      final: 'Una transferencia no se puede cancelar ni revertir. Solo el destinatario puede devolver el dinero.',
      tick: 'He comprobado la dirección con el destinatario',
      ok: 'Confirmar y enviar',
      cancel: 'Cancelar',
      amount: 'Monto', fee: 'Comisión', receive: 'El destinatario recibe', mintTitle: 'Emitir tokens a otra dirección', withdrawTitle: 'Revisa la dirección de retiro',
    },
    ru: {
      empty: 'Укажите адрес получателя.',
      kptrPrefix: 'Адрес кошелька Kaptra начинается с kptr1.',
      valoper: 'Это адрес валидатора, а не кошелька. Нужен адрес, который начинается с kptr1.',
      mixedCase: 'В адресе смешаны большие и маленькие буквы. Скопируйте его у получателя ещё раз.',
      badChars: 'В адресе есть символы, которых в нём быть не может. Скопируйте его у получателя ещё раз.',
      checksum: 'В адресе опечатка: не сходится его контрольный код. Какой-то буквы не хватает, есть лишняя или одна неверная. Скопируйте адрес у получателя ещё раз.',
      length: 'У адреса неверная длина. Скопируйте его у получателя ещё раз.',
      tron: 'Это не адрес в сети Tron (TRC20). Он начинается с T, в нём 34 символа.',
      evm: 'Это не адрес в этой сети. Он начинается с 0x, дальше ещё 40 символов.',
      evmZero: 'Это нулевой адрес. Всё, что туда отправлено, пропадает навсегда.',
      sol: 'Это не адрес в сети Solana.',
      title: 'Проверьте получателя',
      network: 'Сеть',
      to: 'Адрес получателя',
      compare: 'Сверьте начало и конец с адресом, который дал получатель, символ за символом.',
      known: n => `Вы уже отправляли на этот адрес (${n} ${n % 10 >= 2 && n % 10 <= 4 && (n % 100 < 12 || n % 100 > 14) ? 'раза' : 'раз'}).`,
      fresh: 'На этот адрес вы ещё не отправляли. Убедитесь, что он правильный.',
      noCheck: 'У этого адреса нет контрольного кода (все буквы маленькие), поэтому опечатку в нём поймать нельзя. Сверьте его особенно внимательно.',
      look: a => `Осторожно: этот адрес похож на тот, куда вы уже отправляли (${a}), но это другой адрес. Мошенники создают похожие адреса и подбрасывают их в историю переводов. Скопируйте адрес у получателя заново.`,
      unused: 'С этого адреса и на него в Kaptra ещё не было ни одной транзакции.',
      final: 'Перевод нельзя отменить или вернуть. Вернуть деньги может только сам получатель.',
      tick: 'Я сверил адрес с получателем',
      ok: 'Подтвердить и отправить',
      cancel: 'Отмена',
      amount: 'Сумма', fee: 'Комиссия', receive: 'Получатель получит', mintTitle: 'Допечатать токены на другой адрес', withdrawTitle: 'Проверьте адрес для вывода',
    },
  }[lang];

  // ---------- bech32 (kptr1…)
  const CHARSET = 'qpzry9x8gf2tvdw0s3jn54khce6mua7l';
  const polymod = v => {
    const G = [0x3b6a57b2, 0x26508e6d, 0x1ea119fa, 0x3d4233dd, 0x2a1462b3];
    let chk = 1;
    for (const x of v) {
      const b = chk >> 25;
      chk = ((chk & 0x1ffffff) << 5) ^ x;
      for (let i = 0; i < 5; i++) if ((b >> i) & 1) chk ^= G[i];
    }
    return chk;
  };
  const hrpExpand = h => [...[...h].map(c => c.charCodeAt(0) >> 5), 0, ...[...h].map(c => c.charCodeAt(0) & 31)];
  const kptr = (a, prefix = 'kptr') => {
    if (a !== a.toLowerCase() && a !== a.toUpperCase()) return T.mixedCase;
    a = a.toLowerCase();
    const pos = a.lastIndexOf('1');
    const hrp = pos > 0 ? a.slice(0, pos) : '';
    if (hrp.startsWith(prefix + 'val')) return T.valoper;
    if (hrp !== prefix) return T.kptrPrefix;
    const data = [...a.slice(pos + 1)].map(c => CHARSET.indexOf(c));
    if (data.includes(-1)) return T.badChars;
    if (data.length < 7) return T.length;
    if (polymod([...hrpExpand(hrp), ...data]) !== 1) return T.checksum;
    const bytes = Math.floor(((data.length - 6) * 5) / 8);
    if (bytes !== 20 && bytes !== 32) return T.length;
    return null;
  };

  // ---------- base58 (Tron, Solana)
  const B58 = '123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz';
  const b58 = s => {
    let n = 0n;
    for (const c of s) { const i = B58.indexOf(c); if (i < 0) return null; n = n * 58n + BigInt(i); }
    const bytes = [];
    while (n > 0n) { bytes.unshift(Number(n & 255n)); n >>= 8n; }
    return Uint8Array.from([...new Array(s.match(/^1*/)[0].length).fill(0), ...bytes]);
  };
  const sha256 = async b => new Uint8Array(await crypto.subtle.digest('SHA-256', b));
  const tron = async a => {
    if (!/^T[1-9A-HJ-NP-Za-km-z]{33}$/.test(a)) return T.tron;
    const d = b58(a);
    if (!d || d.length !== 25 || d[0] !== 0x41) return T.checksum;
    const h = await sha256(await sha256(d.slice(0, 21)));
    for (let i = 0; i < 4; i++) if (h[i] !== d[21 + i]) return T.checksum;
    return null;
  };
  const sol = a => {
    if (!/^[1-9A-HJ-NP-Za-km-z]{32,44}$/.test(a)) return T.sol;
    const d = b58(a);
    return d && d.length === 32 ? null : T.sol;
  };

  // ---------- keccak-256 for EIP-55 checksums of 0x… addresses
  const RC = ['1', '8082', '800000000000808a', '8000000080008000', '808b', '80000001', '8000000080008081', '8000000000008009', '8a', '88', '80008009', '8000000a',
    '8000808b', '800000000000008b', '8000000000008089', '8000000000008003', '8000000000008002', '8000000000000080', '800a', '800000008000000a',
    '8000000080008081', '8000000000008080', '80000001', '8000000080008008'].map(h => BigInt('0x' + h));
  const ROT = [0, 1, 62, 28, 27, 36, 44, 6, 55, 20, 3, 10, 43, 25, 39, 41, 45, 15, 21, 8, 18, 2, 61, 56, 14];
  const M64 = (1n << 64n) - 1n;
  const rotl = (x, n) => (n ? ((x << BigInt(n)) | (x >> BigInt(64 - n))) & M64 : x);
  const keccak256 = bytes => {
    const rate = 136, A = new Array(25).fill(0n);
    const msg = [...bytes, 0x01]; while (msg.length % rate) msg.push(0); msg[msg.length - 1] |= 0x80;
    for (let o = 0; o < msg.length; o += rate) {
      for (let i = 0; i < rate / 8; i++) { let v = 0n; for (let k = 7; k >= 0; k--) v = (v << 8n) | BigInt(msg[o + i * 8 + k]); A[i] ^= v; }
      for (let r = 0; r < 24; r++) {
        const C = [0, 1, 2, 3, 4].map(x => A[x] ^ A[x + 5] ^ A[x + 10] ^ A[x + 15] ^ A[x + 20]);
        for (let x = 0; x < 5; x++) { const D = C[(x + 4) % 5] ^ rotl(C[(x + 1) % 5], 1); for (let y = 0; y < 25; y += 5) A[x + y] ^= D; }
        const B = new Array(25);
        for (let x = 0; x < 5; x++) for (let y = 0; y < 5; y++) B[y + 5 * ((2 * x + 3 * y) % 5)] = rotl(A[x + 5 * y], ROT[x + 5 * y]);
        for (let x = 0; x < 5; x++) for (let y = 0; y < 25; y += 5) A[x + y] = B[x + y] ^ (~B[((x + 1) % 5) + y] & M64 & B[((x + 2) % 5) + y]);
        A[0] ^= RC[r];
      }
    }
    const out = [];
    for (let i = 0; i < 4; i++) for (let k = 0; k < 8; k++) out.push(Number((A[i] >> BigInt(8 * k)) & 255n));
    return out.map(b => b.toString(16).padStart(2, '0')).join('');
  };
  const evm = a => {
    if (!/^0x[0-9a-fA-F]{40}$/.test(a)) return T.evm;
    if (/^0x0{40}$/.test(a)) return T.evmZero;
    const hex = a.slice(2);
    if (hex === hex.toLowerCase() || hex === hex.toUpperCase()) return null; // no checksum to check
    const h = keccak256([...hex.toLowerCase()].map(c => c.charCodeAt(0)));
    for (let i = 0; i < 40; i++) {
      const c = hex[i];
      if (/[a-f]/i.test(c) && (parseInt(h[i], 16) >= 8 ? c !== c.toUpperCase() : c !== c.toLowerCase())) return T.checksum;
    }
    return null;
  };

  const NETS = {
    kaptra: { name: 'Kaptra', check: a => kptr(a), sum: true },
    trc20: { name: 'Tron (TRC20)', check: tron, sum: true },
    bep20: { name: 'BNB Chain (BEP20)', check: evm, sum: a => /[A-F]/.test(a.slice(2)) && /[a-f]/.test(a.slice(2)) },
    base: { name: 'Base', check: evm, sum: a => /[A-F]/.test(a.slice(2)) && /[a-f]/.test(a.slice(2)) },
    polygon: { name: 'Polygon', check: evm, sum: a => /[A-F]/.test(a.slice(2)) && /[a-f]/.test(a.slice(2)) },
    erc20: { name: 'Ethereum (ERC20)', check: evm, sum: a => /[A-F]/.test(a.slice(2)) && /[a-f]/.test(a.slice(2)) },
    sol: { name: 'Solana', check: sol, sum: false },
  };
  // the error text, or null when the address is fine for that network
  const check = async (network, address) => {
    const a = String(address || '').trim();
    if (!a) return T.empty;
    const n = NETS[network];
    return n ? n.check(a) : null;
  };

  // ---------- where this wallet has sent before (this browser only)
  const KEY = 'kaptra-sent-v1';
  const load = () => { try { return JSON.parse(localStorage.getItem(KEY)) || {}; } catch (e) { return {}; } };
  const norm = (network, a) => (['kaptra', 'base', 'bep20', 'polygon', 'erc20'].includes(network) ? a.toLowerCase() : a);
  const book = (from, network) => load()[`${from || ''}|${network}`] || {};
  const remember = (from, network, address, count = true) => {
    const all = load(), k = `${from || ''}|${network}`, a = norm(network, String(address).trim());
    all[k] = all[k] || {};
    const e = all[k][a] || { n: 0, first: Date.now() };
    if (count) e.n += 1; else e.n = Math.max(e.n, 1);
    e.last = Date.now(); all[k][a] = e;
    try { localStorage.setItem(KEY, JSON.stringify(all)); } catch (e2) {}
  };
  // past transfers known from elsewhere (chain history), without counting them twice
  const seed = (from, network, addresses) => {
    const b = book(from, network);
    for (const a of addresses || []) if (a && !b[norm(network, a)]) remember(from, network, a, false);
  };
  // "similar but different": the part people actually compare (start and end) matches
  const body = (network, a) => (network === 'kaptra' ? a.slice(5) : a.startsWith('0x') ? a.slice(2) : a);
  const lookAlike = (network, a, known) => {
    const x = body(network, a).toLowerCase();
    return known.find(k => {
      const y = body(network, k).toLowerCase();
      return y !== x && (x.slice(0, 4) === y.slice(0, 4) && x.slice(-4) === y.slice(-4));
    });
  };

  // ---------- confirmation window
  const css = `.kx-safe{position:fixed;inset:0;z-index:200;display:grid;place-items:center;background:rgba(5,7,10,.72);backdrop-filter:blur(4px);padding:16px}
.kx-safe-card{width:min(560px,100%);max-height:calc(100vh - 32px);overflow:auto;background:var(--kx-panel,#14181f);border:1px solid var(--kx-line,#262b33);border-radius:14px;padding:22px;color:var(--kx-ink,#eef0f3);box-shadow:0 20px 60px rgba(0,0,0,.5)}
.kx-safe-card h2{margin:0 0 14px;font:700 19px Sora,Inter,sans-serif}
.kx-safe-rows{display:grid;grid-template-columns:auto 1fr;gap:6px 14px;margin:0 0 14px;font-size:14px}
.kx-safe-rows dt{color:var(--kx-soft,#a3a9b3)}.kx-safe-rows dd{margin:0;font-weight:600;text-align:right}
.kx-safe-lbl{color:var(--kx-soft,#a3a9b3);font-size:13px;margin-bottom:6px}
.kx-safe-addr{font:600 17px/1.7 ui-monospace,SFMono-Regular,Menlo,Consolas,monospace;word-break:break-all;background:#0e1116;border:1px solid var(--kx-line,#262b33);border-radius:10px;padding:10px 12px;letter-spacing:.02em}
.kx-safe-addr span{margin-right:.45em}.kx-safe-addr b{color:var(--kx-accent,#ff6a2b)}
.kx-safe-note{font-size:13px;color:var(--kx-soft,#a3a9b3);margin:8px 0 0}
.kx-safe-msg{border-radius:10px;padding:10px 12px;margin:12px 0 0;font-size:14px;line-height:1.45}
.kx-safe-ok{background:rgba(37,196,124,.12);border:1px solid rgba(37,196,124,.4)}
.kx-safe-warn{background:rgba(242,184,75,.12);border:1px solid rgba(242,184,75,.45)}
.kx-safe-bad{background:rgba(255,91,110,.14);border:1px solid rgba(255,91,110,.55);font-weight:600}
.kx-safe-tick{display:flex;gap:10px;align-items:flex-start;margin:14px 0 0;font-size:14px;cursor:pointer}
.kx-safe-tick input{width:18px!important;height:18px;margin:1px 0 0;flex:none;accent-color:var(--kx-accent,#ff6a2b)}
.kx-safe-btns{display:flex;gap:10px;justify-content:flex-end;margin-top:18px;flex-wrap:wrap}
.kx-safe-btns button{min-width:120px;padding:10px 16px;border-radius:9px;font:600 14px Inter,system-ui,sans-serif;cursor:pointer;border:1px solid var(--kx-line,#262b33)}
.kx-safe-yes{background:var(--kx-accent,#ff6a2b);border-color:var(--kx-accent,#ff6a2b)!important;color:#fff}.kx-safe-no{background:transparent;color:var(--kx-ink,#eef0f3)}.kx-safe-btns button:disabled{opacity:.45;cursor:not-allowed}`;
  const esc = s => String(s).replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]);
  // groups of four, the first and last six characters in colour: those are the ones to compare
  const pretty = (network, a) => {
    const pre = network === 'kaptra' ? 'kptr1' : a.startsWith('0x') ? '0x' : '';
    const rest = a.slice(pre.length), hl = 6;
    const chars = [...rest].map((c, i) => (i < hl || i >= rest.length - hl ? `<b>${esc(c)}</b>` : esc(c)));
    const groups = [];
    for (let i = 0; i < chars.length; i += 4) groups.push(`<span>${chars.slice(i, i + 4).join('')}</span>`);
    return (pre ? `<span>${pre}</span>` : '') + groups.join('');
  };

  // confirm({ title, network, from, address, rows: [[label, value]], note, unused })
  // unused: true when the app knows the address has never been used on the chain
  const confirm = opts => new Promise(resolve => {
    const network = opts.network, a = String(opts.address).trim();
    const b = book(opts.from, network), seen = b[norm(network, a)];
    const like = !seen && lookAlike(network, a, Object.keys(b));
    const msgs = [];
    if (like) msgs.push(['bad', T.look(like)]);
    if (seen) msgs.push(['ok', T.known(seen.n || 1)]);
    else msgs.push(['warn', T.fresh]);
    if (opts.unused) msgs.push(['warn', T.unused]);
    const sum = NETS[network]?.sum;
    if (!(typeof sum === 'function' ? sum(a) : sum)) msgs.push(['warn', T.noCheck]);
    if (opts.note) msgs.push(['warn', opts.note]);
    const needTick = !seen || like;
    if (!document.getElementById('kx-safe-css')) { const st = document.createElement('style'); st.id = 'kx-safe-css'; st.textContent = css; document.head.append(st); }
    const rows = [[T.network, NETS[network]?.name || network], ...(opts.rows || [])];
    const box = document.createElement('div');
    box.className = 'kx-safe';
    box.innerHTML = `<div class="kx-safe-card" role="dialog" aria-modal="true" aria-labelledby="kx-safe-h">
      <h2 id="kx-safe-h">${esc(opts.title || T.title)}</h2>
      <dl class="kx-safe-rows">${rows.map(([k, v]) => `<dt>${esc(k)}</dt><dd>${esc(v)}</dd>`).join('')}</dl>
      <div class="kx-safe-lbl">${T.to}</div>
      <div class="kx-safe-addr" translate="no">${pretty(network, a)}</div>
      <div class="kx-safe-note">${T.compare}</div>
      ${msgs.map(([k, t]) => `<div class="kx-safe-msg kx-safe-${k}">${esc(t)}</div>`).join('')}
      <div class="kx-safe-msg kx-safe-warn">${T.final}</div>
      ${needTick ? `<label class="kx-safe-tick"><input type="checkbox" class="kx-safe-chk"> <span>${T.tick}</span></label>` : ''}
      <div class="kx-safe-btns"><button type="button" class="secondary kx-safe-no">${T.cancel}</button><button type="button" class="kx-safe-yes"${needTick ? ' disabled' : ''}>${T.ok}</button></div>
    </div>`;
    const yes = box.querySelector('.kx-safe-yes'), no = box.querySelector('.kx-safe-no'), chk = box.querySelector('.kx-safe-chk');
    const prev = document.activeElement;
    const done = v => { box.remove(); removeEventListener('keydown', key, true); if (prev && prev.focus) prev.focus(); resolve(v); };
    const key = e => {
      if (e.key === 'Escape') { e.preventDefault(); done(false); }
      if (e.key === 'Tab') {
        const f = [...box.querySelectorAll('input,button')].filter(x => !x.disabled);
        const i = f.indexOf(document.activeElement);
        e.preventDefault(); f[(i + (e.shiftKey ? f.length - 1 : 1)) % f.length].focus();
      }
    };
    if (chk) chk.onchange = () => { yes.disabled = !chk.checked; };
    yes.onclick = () => done(true);
    no.onclick = () => done(false);
    box.addEventListener('click', e => { if (e.target === box) done(false); });
    addEventListener('keydown', key, true);
    document.body.append(box);
    (chk || no).focus();
  });

  window.KaptraAddress = { t: T, check, confirm, remember, seed, networks: NETS, _keccak256: keccak256 };
})();
