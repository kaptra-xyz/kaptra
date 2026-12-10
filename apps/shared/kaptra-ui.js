/* Kaptra apps: one top bar for every app, the EN · ES · RU switch and the
   parallax sky behind the page. Load after kaptra-i18n.js, before the app's own
   scripts (both with defer). App logic is untouched: text is translated in the DOM. */
(() => {
  const LANGS = ['en', 'es', 'ru'];
  const root = document.documentElement;
  const app = root.dataset.app || '';
  const D = window.KAPTRA_I18N || {};
  const SITE = 'https://kaptra.xyz';
  const APPS = [
    ['trade', { en: 'Trade', es: 'Trading', ru: 'Торговля' }, 'https://trade.kaptra.xyz/'],
    ['dex', { en: 'Swap', es: 'Swap', ru: 'Обмен' }, 'https://dex.kaptra.xyz/'],
    ['launch', { en: 'Launchpad', es: 'Launchpad', ru: 'Лаунчпад' }, 'https://launch.kaptra.xyz/'],
    ['tokens', { en: 'Create a token', es: 'Crear token', ru: 'Свой токен' }, 'https://tokens.kaptra.xyz/'],
    ['pay', { en: 'Pay', es: 'Pay', ru: 'Pay' }, 'https://pay.kaptra.xyz/'],
    ['buy', { en: 'Buy USDC', es: 'Comprar USDC', ru: 'Купить USDC' }, 'https://buy.kaptra.xyz/'],
    ['explorer', { en: 'Explorer', es: 'Explorador', ru: 'Обозреватель' }, 'https://block.kaptra.xyz/'],
  ];

  // ---------- language: ?lang= > cookie shared with kaptra.xyz > saved > browser > en
  const cookie = (document.cookie.match(/(?:^|; )kaptra_lang=([a-z]{2})/) || [])[1];
  let saved = null;
  try { saved = localStorage.getItem('kaptra-lang'); } catch (e) {}
  const nav = (navigator.languages || [navigator.language || 'en']).map(l => String(l).slice(0, 2).toLowerCase());
  const pick = [new URLSearchParams(location.search).get('lang'), cookie, saved, ...nav].find(l => LANGS.includes(l)) || 'en';
  const lang = pick;
  const remember = l => {
    try { localStorage.setItem('kaptra-lang', l); } catch (e) {}
    const dom = /(^|\.)kaptra\.xyz$/.test(location.hostname) ? ';domain=.kaptra.xyz' : '';
    document.cookie = `kaptra_lang=${l};path=/;max-age=31536000;SameSite=Lax${dom}`;
  };
  remember(lang);
  root.lang = lang;

  // ---------- translation (source text is Russian)
  const idx = lang === 'ru' ? -1 : lang === 'es' ? 1 : 0;
  const CY = /[А-Яа-яЁё]/;
  const keys = Object.keys(D).sort((a, b) => b.length - a.length);
  const letter = c => !!c && /[A-Za-zА-Яа-яЁё0-9]/.test(c);
  const tr = s => {
    if (idx < 0 || !s || !CY.test(s)) return s;
    const t = s.trim(), n = t.replace(/\s+/g, ' ');
    if (D[n]) return s.replace(t, D[n][idx]);
    let out = s;
    for (const k of keys) {
      if (!CY.test(out)) break;
      let from = 0, i;
      while ((i = out.indexOf(k, from)) !== -1) {
        // whole words only, so a short phrase does not match inside a longer word
        if (letter(out[i - 1]) || letter(out[i + k.length])) { from = i + 1; continue; }
        const v = D[k][idx];
        out = out.slice(0, i) + v + out.slice(i + k.length);
        from = i + v.length;
      }
    }
    return out;
  };
  const ATTRS = ['placeholder', 'title', 'aria-label', 'alt'];
  const skip = n => n.parentElement && /^(SCRIPT|STYLE|TEXTAREA)$/.test(n.parentElement.tagName);
  const doText = n => { if (skip(n)) return; const v = tr(n.data); if (v !== n.data) n.data = v; };
  const doEl = el => {
    for (const a of ATTRS) { const v = el.getAttribute(a); if (v && CY.test(v)) el.setAttribute(a, tr(v)); }
    if (el.tagName === 'INPUT' && /^(button|submit)$/.test(el.type) && CY.test(el.value)) el.value = tr(el.value);
  };
  const walk = node => {
    if (node.nodeType === 3) return doText(node);
    if (node.nodeType !== 1) return;
    doEl(node);
    const w = document.createTreeWalker(node, NodeFilter.SHOW_ELEMENT | NodeFilter.SHOW_TEXT);
    for (let n = w.nextNode(); n; n = w.nextNode()) n.nodeType === 3 ? doText(n) : doEl(n);
  };
  if (idx >= 0) {
    document.title = tr(document.title);
    for (const f of ['alert', 'confirm', 'prompt']) {
      const orig = window[f].bind(window);
      window[f] = (msg, ...rest) => orig(typeof msg === 'string' ? tr(msg) : msg, ...rest);
    }
  }

  // ---------- top bar shared by all apps
  const mark = '<svg viewBox="0 0 32 32" aria-hidden="true"><path d="M7 3h11L3 18V7a4 4 0 0 1 4-4z" fill="#ff6a2b"/><path d="M22 3h3a4 4 0 0 1 4 4v18a4 4 0 0 1-4 4H7a4 4 0 0 1-4-4v-3L22 3z" fill="#eef0f3"/></svg>';
  // every app runs on the testnet for now; the chip links to the Mainnet / Testnet page
  const NET = {
    en: ['Testnet', 'Testnet: test KPTR are free and have no value. Mainnet kaptra-mainnet-1 is coming soon.'],
    es: ['Testnet', 'Testnet: los KPTR de prueba son gratis y no tienen valor. La mainnet kaptra-mainnet-1 llega pronto.'],
    ru: ['Testnet', 'Тестовая сеть: тестовые KPTR бесплатные и ничего не стоят. Основная сеть kaptra-mainnet-1 скоро.'],
  }[lang];
  // links to kaptra.xyz pages follow the app language: <a data-kx-site="/networks/">
  const fixSiteLinks = () => document.querySelectorAll('a[data-kx-site]').forEach(a => { a.href = SITE + (lang === 'en' ? '' : '/' + lang) + a.dataset.kxSite; });
  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', fixSiteLinks); else fixSiteLinks();
  const siteHome = SITE + (lang === 'en' ? '/' : `/${lang}/`);
  const bar = document.createElement('div');
  bar.className = 'kx-bar';
  bar.innerHTML = `<div class="kx-bar-in">
    <a class="kx-brand" href="${siteHome}">${mark}<span>kaptra</span></a>
    <div class="kx-apps" role="navigation" aria-label="Kaptra apps">${APPS.map(([id, n, u]) => `<a href="${u}"${id === app ? ' aria-current="page"' : ''}>${n[lang]}</a>`).join('')}</div>
    <a class="kx-net" href="${SITE}${lang === 'en' ? '' : '/' + lang}/networks/" title="${NET[1]}"><span class="kx-net-dot" aria-hidden="true"></span>Testnet</a>
    <div class="kx-langs" role="group" aria-label="Language">${LANGS.map(l => `<button type="button" data-l="${l}"${l === lang ? ' aria-pressed="true"' : ''}>${l.toUpperCase()}</button>`).join('')}</div>
  </div>`;
  bar.addEventListener('click', e => {
    const b = e.target.closest('button[data-l]');
    if (!b || b.dataset.l === lang) return;
    remember(b.dataset.l);
    const u = new URL(location.href); u.searchParams.set('lang', b.dataset.l);
    location.replace(u.href);
  });


  // ---------- wallet address: shown short, copied in full with one click
  // Apps call KaptraUI.wallet(button, address) after Keplr connects: the button then
  // shows kptr1abc…xyz and copies the whole address. Without a button the address
  // goes into the top bar as a chip that copies the same way.
  const WT = {
    en: ['Copy address', 'Copied', 'Your address', 'click to copy'],
    es: ['Copiar dirección', 'Copiada', 'Tu dirección', 'haz clic para copiar'],
    ru: ['Скопировать адрес', 'Скопировано', 'Ваш адрес', 'нажмите, чтобы скопировать'],
  }[lang];
  const copyIcon = '<svg class="kx-copy-ic" viewBox="0 0 16 16" width="14" height="14" aria-hidden="true"><rect x="5.5" y="5.5" width="8" height="8" rx="1.5" fill="none" stroke="currentColor" stroke-width="1.5"/><path d="M10.5 3.5v-.5A1.5 1.5 0 0 0 9 1.5H3A1.5 1.5 0 0 0 1.5 3v6A1.5 1.5 0 0 0 3 10.5h.5" fill="none" stroke="currentColor" stroke-width="1.5"/></svg>';
  const okIcon = '<svg class="kx-copy-ic" viewBox="0 0 16 16" width="14" height="14" aria-hidden="true"><path d="M3 8.5l3 3 7-7" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"/></svg>';
  const copyText = async text => {
    try { await navigator.clipboard.writeText(text); return true; } catch (e) {}
    // older browsers and pages without clipboard permission
    const ta = document.createElement('textarea');
    ta.value = text; ta.setAttribute('readonly', ''); ta.style.cssText = 'position:fixed;top:-1000px;opacity:0';
    document.body.append(ta); ta.select();
    let ok = false; try { ok = document.execCommand('copy'); } catch (e) {}
    ta.remove();
    return ok;
  };
  let toastEl = null, toastT = 0;
  const toast = msg => {
    if (!toastEl) { toastEl = document.createElement('div'); toastEl.className = 'kx-toast'; toastEl.setAttribute('role', 'status'); toastEl.setAttribute('aria-live', 'polite'); document.body.append(toastEl); }
    toastEl.textContent = msg; toastEl.classList.add('kx-show');
    clearTimeout(toastT); toastT = setTimeout(() => toastEl.classList.remove('kx-show'), 2600);
  };
  const shortAddr = a => (a.length > 20 ? a.slice(0, 10) + '…' + a.slice(-6) : a);
  const paint = (el, addr) => {
    el.classList.add('kx-addr-btn');
    el.dataset.kxAddr = addr;
    el.title = `${WT[2]}: ${addr} (${WT[3]})`;
    el.setAttribute('aria-label', `${WT[0]}: ${addr}`);
    el.innerHTML = `<span class="kx-addr-txt">${shortAddr(addr)}</span>${copyIcon}`;
  };
  const onCopy = async e => {
    const el = e.currentTarget, addr = el.dataset.kxAddr;
    if (!addr) return;
    e.preventDefault(); e.stopImmediatePropagation();
    const ok = await copyText(addr);
    if (!ok) { prompt(WT[2], addr); return; }
    el.classList.add('kx-copied');
    el.innerHTML = `<span class="kx-addr-txt">${WT[1]}</span>${okIcon}`;
    toast(`${WT[1]}: ${addr}`);
    clearTimeout(el._kxT);
    el._kxT = setTimeout(() => { el.classList.remove('kx-copied'); if (el.dataset.kxAddr === addr) paint(el, addr); }, 1600);
  };
  let chip = null;
  window.KaptraUI = {
    copy: copyText,
    toast,
    shortAddress: shortAddr,
    wallet(btn, addr) {
      if (!addr) return;
      let el = btn;
      if (!el) {
        if (!chip) {
          chip = document.createElement('button');
          chip.type = 'button'; chip.className = 'kx-wallet';
          bar.querySelector('.kx-langs').before(chip);
        }
        el = chip;
      }
      paint(el, addr);
      el.onclick = onCopy;
    },
  };

  // ---------- 18+ confirmation for apps that trade or issue tokens (once per browser, shared across *.kaptra.xyz)
  const ADULT_APPS = ['dex', 'trade', 'launch', 'buy', 'tokens'];
  const AGE = {
    en: ['Are you 18 or older?', 'Trading, the launchpad, buying USDC/USDT and creating tokens are for adults only: 18+, or the age of majority where you live if higher.', 'I am 18 or older', 'Leave', 'Terms'],
    es: ['¿Tienes 18 años o más?', 'El trading, el launchpad, la compra de USDC/USDT y la creación de tokens son solo para adultos: 18+, o la mayoría de edad de tu país si es mayor.', 'Tengo 18 años o más', 'Salir', 'Términos'],
    ru: ['Вам уже есть 18 лет?', 'Торговля, лаунчпад, покупка USDC/USDT и выпуск токенов доступны только взрослым: с 18 лет или с возраста совершеннолетия в вашей стране, если он выше.', 'Мне есть 18 лет', 'Уйти', 'Условия'],
  };
  const adultOk = () => { try { if (localStorage.getItem('kaptra-adult') === '1') return true; } catch (e) {} return /(?:^|; )kaptra_adult=1/.test(document.cookie); };
  const ageGate = () => {
    if (!ADULT_APPS.includes(app) || adultOk()) return;
    const [q, txt, yes, no, terms] = AGE[lang];
    const legal = SITE + (lang === 'en' ? '' : '/' + lang) + '/legal/#age';
    const box = document.createElement('div');
    box.className = 'kx-age';
    box.innerHTML = `<div class="kx-age-card" role="dialog" aria-modal="true" aria-labelledby="kx-age-q"><h2 id="kx-age-q">${q}</h2><p>${txt} <a href="${legal}">${terms}</a></p><div class="kx-age-btns"><button type="button" class="kx-age-yes">${yes}</button><a class="kx-age-no" href="${siteHome}">${no}</a></div></div>`;
    document.body.append(box);
    document.documentElement.classList.add('kx-age-open');
    const ok = box.querySelector('.kx-age-yes');
    ok.addEventListener('click', () => {
      try { localStorage.setItem('kaptra-adult', '1'); } catch (e) {}
      const dom = /(^|\.)kaptra\.xyz$/.test(location.hostname) ? ';domain=.kaptra.xyz' : '';
      document.cookie = `kaptra_adult=1;path=/;max-age=31536000;SameSite=Lax${dom}`;
      box.remove(); document.documentElement.classList.remove('kx-age-open');
    });
    box.addEventListener('keydown', e => { if (e.key === 'Tab') { e.preventDefault(); (document.activeElement === ok ? box.querySelector('.kx-age-no') : ok).focus(); } });
    ok.focus();
  };

  // ---------- parallax sky: ghost route lines and block stations in three depths
  const sky = document.createElement('div');
  sky.className = 'kx-sky';
  sky.setAttribute('aria-hidden', 'true');
  const rnd = (s => () => (s = (s * 16807) % 2147483647) / 2147483647)(app.length * 977 + 13);
  const colors = ['var(--kx-ink)', 'var(--kx-accent)', 'var(--kx-cyan)', 'var(--kx-green)'];
  const layer = (depth, lines, w, op) => {
    let svg = '';
    for (let i = 0; i < lines; i++) {
      const c = colors[(i + depth) % colors.length];
      let x = rnd() * 1600 - 200, y = rnd() * 1400 - 200, d = `M${x | 0},${y | 0}`, pts = [[x, y]];
      for (let s = 0; s < 4; s++) {
        const len = 120 + rnd() * 320, dir = [[1, 0], [1, 1], [1, -1], [0, 1]][(rnd() * 4) | 0];
        x += dir[0] * len; y += dir[1] * len * (dir[0] ? .7 : 1);
        d += `L${x | 0},${y | 0}`; pts.push([x, y]);
      }
      svg += `<path d="${d}" stroke="${c}" stroke-width="${w}" fill="none" stroke-linejoin="round" stroke-linecap="round"/>`;
      const sq = w * 2.2;
      for (const [px, py] of pts.slice(1, -1)) svg += `<rect x="${(px - sq / 2) | 0}" y="${(py - sq / 2) | 0}" width="${sq | 0}" height="${sq | 0}" rx="${(sq / 4) | 0}" fill="var(--kx-bg)" stroke="${c}" stroke-width="${Math.max(2, w / 2)}"/>`;
    }
    return `<svg class="kx-l" data-depth="${depth}" style="opacity:${op}" viewBox="0 0 1400 1200" preserveAspectRatio="xMidYMid slice">${svg}</svg>`;
  };
  sky.innerHTML = '<div class="kx-grid kx-l" data-depth="0"></div>' + layer(1, 4, 3, .22) + layer(2, 3, 7, .2) + layer(3, 2, 14, .16);

  const reduce = matchMedia('(prefers-reduced-motion: reduce)');
  const SPEED = [0.04, 0.12, 0.24, 0.42];
  let px = 0, py = 0, tx = 0, ty = 0, raf = 0;
  const frame = () => {
    raf = 0;
    px += (tx - px) * 0.08; py += (ty - py) * 0.08;
    const sy = scrollY;
    for (const l of sky.querySelectorAll('.kx-l')) {
      const k = SPEED[+l.dataset.depth];
      l.style.transform = `translate3d(${(px * k * 40).toFixed(1)}px,${(-sy * k + py * k * 40).toFixed(1)}px,0)`;
    }
    if (Math.abs(tx - px) > .002 || Math.abs(ty - py) > .002) raf = requestAnimationFrame(frame);
  };
  const kick = () => { if (!raf && !reduce.matches) raf = requestAnimationFrame(frame); };

  // ---------- "no coins yet" errors get a link to the faucet
  const NO_COINS = /ещё нет монет|has no coins yet|aún no tiene monedas|Не хватает|Not enough|No hay suficiente/;
  const faucetLink = n => {
    const el0 = n.nodeType === 3 ? n.parentElement : n;
    if (!el0 || el0.closest('button, a, .kx-faucet')) return;
    // the whole message, not a word inside it
    const el = el0.closest('.msg, p, li, td, div') || el0;
    if (!NO_COINS.test(el.textContent) || el.querySelector('.kx-faucet')) return;
    const a = document.createElement('a');
    a.className = 'kx-faucet'; a.href = siteHome + 'network/#faucet'; a.target = '_blank'; a.rel = 'noopener';
    a.textContent = ' ' + ({ en: 'Open the faucet', es: 'Abrir el faucet', ru: 'Открыть кран' })[lang] + ' →';
    a.style.cssText = 'color:var(--kx-accent);font-weight:600;white-space:nowrap';
    el.append(a);
  };

  const start = () => {
    new MutationObserver(ms => {
      for (const m of ms) {
        if (m.type === 'characterData') faucetLink(m.target);
        else m.addedNodes.forEach(n => { if (n.nodeType === 3 || (n.nodeType === 1 && !n.classList.contains('kx-faucet'))) faucetLink(n); });
      }
    }).observe(document.body, { subtree: true, childList: true, characterData: true });
    document.body.prepend(sky);
    document.body.prepend(bar);
    if (idx >= 0) {
      walk(document.body);
      new MutationObserver(ms => {
        for (const m of ms) {
          if (m.type === 'characterData') doText(m.target);
          else if (m.type === 'attributes') doEl(m.target);
          else m.addedNodes.forEach(walk);
        }
      }).observe(document.body, { subtree: true, childList: true, characterData: true, attributes: true, attributeFilter: ATTRS });
    }
    root.classList.remove('kx-wait');
    ageGate();
    addEventListener('scroll', kick, { passive: true });
    addEventListener('pointermove', e => { tx = e.clientX / innerWidth - .5; ty = e.clientY / innerHeight - .5; kick(); }, { passive: true });
    kick();
  };
  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', start, { once: true }); else start();
  setTimeout(() => root.classList.remove('kx-wait'), 1500);
})();
