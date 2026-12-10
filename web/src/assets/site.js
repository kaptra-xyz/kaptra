{
  // copy buttons: <button data-copy="#id"> copies the text of the target element
  document.querySelectorAll('[data-copy]').forEach(btn => {
    const label = btn.textContent;
    btn.addEventListener('click', () => {
      const el = document.querySelector(btn.dataset.copy);
      if (!el || !navigator.clipboard) return;
      navigator.clipboard.writeText(el.innerText.trim()).then(() => {
        btn.textContent = btn.dataset.done || '✓';
        setTimeout(() => { btn.textContent = label; }, 1600);
      });
    });
  });

  // click a value in a parameters table to copy it
  document.querySelectorAll('.kvt td:last-child').forEach(td => {
    td.classList.add('copyable');
    td.title = document.documentElement.lang === 'ru' ? 'Нажмите, чтобы скопировать' : document.documentElement.lang === 'es' ? 'Haz clic para copiar' : 'Click to copy';
    td.addEventListener('click', () => {
      navigator.clipboard?.writeText(td.textContent.trim()).then(() => {
        td.style.color = 'var(--green)';
        setTimeout(() => { td.style.color = ''; }, 900);
      });
    });
  });

  // hero slogans: swap every few seconds; instant swap when motion is reduced
  const slogan = document.querySelector('.slogan');
  if (slogan) {
    const list = JSON.parse(slogan.dataset.slogans);
    const span = slogan.querySelector('span');
    const still = matchMedia('(prefers-reduced-motion: reduce)').matches;
    let i = 0;
    setInterval(() => {
      if (document.hidden) return;
      i = (i + 1) % list.length;
      if (still) { span.textContent = list[i]; return; }
      span.classList.add('out');
      setTimeout(() => { span.textContent = list[i]; span.classList.remove('out'); }, 450);
    }, still ? 9000 : 5000);
  }

  // emission chart: payouts per 2-year period, 100M KPTR falling 20% each period
  const bars = document.getElementById('bars');
  if (bars) {
    const periods = Array.from({ length: 10 }, (_, i) => 100 * 0.8 ** i);
    bars.innerHTML = periods.map(v => `<div class="bar" style="height:${(v / periods[0] * 88).toFixed(1)}%"><em>${v >= 10 ? Math.round(v) : v.toFixed(1)}</em></div>`).join('');
    document.getElementById('ticks').innerHTML = periods.map((_, i) => `<span>${i * 2 + 1}–${i * 2 + 2}</span>`).join('');
  }

  // metro map of one agent payment
  const box = document.getElementById('map');
  if (box) {
    const T = JSON.parse(box.dataset.labels);
    const esc = s => String(s).replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
    const reduce = matchMedia('(prefers-reduced-motion: reduce)').matches;
    let anim = 0;
    const C = { red: 'var(--route)', blue: 'var(--cyan)', amber: 'var(--accent)', green: 'var(--green)' };
    const st = (x, y, big) => big
      ? `<rect x="${x - 15}" y="${y - 15}" width="30" height="30" rx="7" fill="var(--bg)" stroke="var(--ink)" stroke-width="6"/>`
      : `<rect x="${x - 10}" y="${y - 10}" width="20" height="20" rx="5" fill="var(--bg)" stroke="var(--ink)" stroke-width="5"/>`;
    const end = (x, y, c) => `<rect x="${x - 4}" y="${y - 14}" width="8" height="28" rx="2" fill="${c}"/>`;
    const label = (x, y, a, k) => `<text x="${x}" y="${y}" text-anchor="${a}">${esc(T[k][0])}</text>` +
      `<text class="sub" x="${x}" y="${y + 19}" text-anchor="${a}">${esc(T[k][1])}</text>`;
    const draw = () => {
      const W = box.clientWidth, H = box.clientHeight, lw = 14;
      let svg = '', route;
      if (W >= 900) {
        const m = 70, y = H * 0.52, span = W - 2 * m, X = u => m + u * span;
        const xa = X(0), xw = X(.24), xf = X(.47), xv = X(.7), xs = X(1);
        const d = Math.min(110, H * 0.27, (xv - xf) * 0.42), L = Math.max(30, (xv - xf) * 0.5 - d * 0.2);
        const xb = Math.min(xs - 10, xv + d + L);
        route = `M${xa},${y}H${xs}`;
        svg += `<path d="M${xv - d - L},${y - d}H${xv - d}L${xv},${y}" fill="none" stroke="${C.green}" stroke-width="${lw}" stroke-linejoin="round"/>`;
        svg += `<path d="M${xb},${y - d}H${xv + d}L${xv},${y}" fill="none" stroke="${C.blue}" stroke-width="${lw}" stroke-linejoin="round"/>`;
        svg += `<path d="M${xf},${y}L${xf + d},${y + d}H${xf + d + L}" fill="none" stroke="${C.amber}" stroke-width="${lw}" stroke-linejoin="round"/>`;
        svg += `<path d="${route}" fill="none" stroke="${C.red}" stroke-width="${lw + 2}" stroke-linecap="round"/>`;
        svg += end(xv - d - L, y - d, C.green) + end(xb, y - d, C.blue) + end(xf + d + L, y + d, C.amber);
        svg += st(xa, y) + st(xw, y) + st(xf, y) + st(xv, y, 1) + st(xs, y, 1);
        svg += label(xa - 10, y - 48, 'start', 'agent');
        svg += label(xw, y + 36, 'middle', 'wallet');
        svg += label(xf - 14, y - 44, 'end', 'fee');
        svg += label(xv, y + 38, 'middle', 'validator');
        svg += label(xs + 10, y - 48, 'end', 'service');
        svg += label(xv - d - L, y - d - 34, 'start', 'reserve');
        svg += label(xb, y - d - 34, 'end', 'council');
        svg += label(xf + d + L + 14, y + d + 5, 'start', 'burn');
      } else {
        const x = 26, [ya, yw, yf, yv, yz] = [24, 150, 276, 540, 680], d = 48, lx = x + 56;
        route = `M${x},${ya}V${yz}`;
        svg += `<path d="M${x},${yf}L${x + d},${yf + d}V${yf + d + 40}" fill="none" stroke="${C.amber}" stroke-width="${lw - 2}" stroke-linejoin="round"/>`;
        svg += `<path d="M${x + d},${yv - d - 44}V${yv - d}L${x},${yv}" fill="none" stroke="${C.green}" stroke-width="${lw - 2}" stroke-linejoin="round"/>`;
        svg += `<path d="M${x + d + 40},${yv + d}H${x + d}L${x},${yv}" fill="none" stroke="${C.blue}" stroke-width="${lw - 2}" stroke-linejoin="round"/>`;
        svg += `<path d="${route}" fill="none" stroke="${C.red}" stroke-width="${lw}" stroke-linecap="round"/>`;
        svg += `<rect x="${x + d - 12}" y="${yf + d + 36}" width="24" height="8" rx="2" fill="${C.amber}"/><rect x="${x + d - 12}" y="${yv - d - 48}" width="24" height="8" rx="2" fill="${C.green}"/><rect x="${x + d + 36}" y="${yv + d - 12}" width="8" height="24" rx="2" fill="${C.blue}"/>`;
        svg += st(x, ya) + st(x, yw) + st(x, yf) + st(x, yv, 1) + st(x, yz, 1);
        svg += label(lx, ya + 5, 'start', 'agent');
        svg += label(lx, yw + 5, 'start', 'wallet');
        svg += label(lx, yf - 8, 'start', 'fee');
        svg += label(x + d + 24, yf + d + 30, 'start', 'burn');
        svg += label(x + d + 24, yv - d - 38, 'start', 'reserve');
        svg += label(lx + 6, yv + 5, 'start', 'validator');
        svg += label(x + d + 58, yv + d - 4, 'start', 'council');
        svg += label(lx, yz + 5, 'start', 'service');
      }
      svg += `<path id="route" d="${route}" fill="none" stroke="none"/><g id="tok"><rect x="-10" y="-10" width="20" height="20" rx="5" fill="var(--accent)" stroke="var(--bg)" stroke-width="3"/></g>`;
      box.innerHTML = `<svg aria-hidden="true">${svg}</svg>`;
      const path = box.querySelector('#route'), tok = box.querySelector('#tok'), len = path.getTotalLength();
      cancelAnimationFrame(anim);
      const place = t => { const p = path.getPointAtLength(t * len); tok.setAttribute('transform', `translate(${p.x},${p.y})`); };
      if (reduce) { place(.6); return; }
      const t0 = performance.now();
      const step = now => { const t = ((now - t0) / 6000) % 1; place(t < .85 ? t / .85 : 1); anim = requestAnimationFrame(step); };
      anim = requestAnimationFrame(step);
    };
    const mapObserver = new ResizeObserver(draw);
    mapObserver.observe(box);
  }

  // the language of this page goes with the visitor to the apps on *.kaptra.xyz
  if (/(^|\.)kaptra\.xyz$/.test(location.hostname)) document.cookie = `kaptra_lang=${document.documentElement.lang};domain=.kaptra.xyz;path=/;max-age=31536000;SameSite=Lax`;

  // parallax: ghost route lines and block stations behind the hero bands drift at
  // three depths on scroll and pointer; the payment map lags a little behind the text
  {
    const bands = [...document.querySelectorAll('.hero, .page-head, .cta')];
    const reduce = matchMedia('(prefers-reduced-motion: reduce)');
    let seed = 7;
    const rnd = () => (seed = (seed * 16807) % 2147483647) / 2147483647;
    const cols = ['var(--px-ink,var(--ink))', 'var(--accent)', 'var(--cyan)', 'var(--green)'];
    const layer = (depth, lines, w, op) => {
      let s = '';
      for (let i = 0; i < lines; i++) {
        const c = cols[(i + depth) % 4];
        let x = rnd() * 1500 - 250, y = rnd() * 650 - 120, d = `M${x | 0},${y | 0}`;
        const pts = [];
        for (let k = 0; k < 4; k++) {
          const len = 110 + rnd() * 300, dir = [[1, 0], [1, 1], [1, -1], [0, 1]][(rnd() * 4) | 0];
          x += dir[0] * len; y += dir[1] * len * (dir[0] ? .6 : .8);
          d += `L${x | 0},${y | 0}`; pts.push([x, y]);
        }
        s += `<path d="${d}" stroke="${c}" stroke-width="${w}" fill="none" stroke-linejoin="round" stroke-linecap="round"/>`;
        const q = w * 2.3;
        pts.slice(0, -1).forEach(([px, py]) => { s += `<rect x="${(px - q / 2) | 0}" y="${(py - q / 2) | 0}" width="${q | 0}" height="${q | 0}" rx="${(q / 4) | 0}" fill="var(--px-fill,var(--bg))" stroke="${c}" stroke-width="${Math.max(2, w / 2) | 0}"/>`; });
      }
      return `<svg class="px-l" data-k="${depth}" style="opacity:${op}" viewBox="0 0 1400 600" preserveAspectRatio="xMidYMid slice">${s}</svg>`;
    };
    bands.forEach((b, i) => {
      seed = 7 + i * 131;
      const sky = document.createElement('div');
      sky.className = 'px-sky';
      sky.setAttribute('aria-hidden', 'true');
      sky.innerHTML = layer(1, 5, 3, .5) + layer(2, 4, 7, .32) + layer(3, 2, 14, .2);
      b.prepend(sky);
    });
    const map = document.getElementById('map'), facts = document.querySelector('.hero .facts');
    const K = [0, .1, .22, .38];
    let raf = 0, mx = 0, my = 0, tx = 0, ty = 0;
    const frame = () => {
      raf = 0;
      mx += (tx - mx) * .08; my += (ty - my) * .08;
      const vh = innerHeight;
      bands.forEach(b => {
        const r = b.getBoundingClientRect();
        if (r.bottom < 0 || r.top > vh) return;
        const off = r.top;
        b.querySelectorAll('.px-l').forEach(l => {
          const k = K[+l.dataset.k];
          l.style.transform = `translate3d(${(mx * k * 50).toFixed(1)}px,${(off * k + my * k * 40).toFixed(1)}px,0)`;
        });
      });
      const sy = Math.min(scrollY, vh);
      if (map) map.style.transform = `translate3d(0,${(sy * .1).toFixed(1)}px,0)`;
      if (facts) facts.style.transform = `translate3d(0,${(-sy * .06).toFixed(1)}px,0)`;
      if (Math.abs(tx - mx) > .002 || Math.abs(ty - my) > .002) raf = requestAnimationFrame(frame);
    };
    const kick = () => { if (!raf && !reduce.matches) raf = requestAnimationFrame(frame); };
    addEventListener('scroll', kick, { passive: true });
    addEventListener('pointermove', e => { if (e.pointerType === 'mouse') { tx = e.clientX / innerWidth - .5; ty = e.clientY / innerHeight - .5; kick(); } }, { passive: true });
    kick();
  }

  // headings materialise from a dot-matrix ghost when they scroll into view
  // (text stays in the DOM; the ghost is an aria-hidden copy; nothing moves under reduced motion)
  if (!matchMedia('(prefers-reduced-motion: reduce)').matches && 'IntersectionObserver' in window) {
    const heads = [...document.querySelectorAll('h1, main h2, .band h2, .lead')].filter(el => !el.closest('.code, footer, .map'));
    const io = new IntersectionObserver(es => es.forEach(e => {
      if (!e.isIntersecting) return;
      io.unobserve(e.target);
      e.target.classList.add('fx-on');
      setTimeout(() => { e.target.classList.remove('fx', 'fx-on'); e.target.querySelector(':scope > .fx-ghost')?.remove(); }, 1600);
    }), { rootMargin: '0px 0px -12% 0px' });
    heads.forEach(el => {
      const g = document.createElement('span');
      g.className = 'fx-ghost';
      g.setAttribute('aria-hidden', 'true');
      g.inert = true;
      g.innerHTML = el.innerHTML;
      el.classList.add('fx');
      el.append(g);
      io.observe(el);
    });
  }
}
