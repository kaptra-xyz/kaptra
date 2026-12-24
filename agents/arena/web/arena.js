// Kaptra Agent Arena page: reads /arena/api/state, then follows /arena/api/stream.
(() => {
  "use strict";
  const API = new URL("api/", location.href.replace(/[?#].*$/, "").replace(/[^/]*$/, "")).href;
  const host = location.hostname.replace(/^www\./, "");
  const EXPLORER = /(^|\.)kaptra\.xyz$/.test(host) ? `https://block.${host.split(".").slice(-2).join(".")}` : "https://block.kaptra.xyz";
  document.getElementById("explorer-link").href = EXPLORER + "/";
  const $ = (id) => document.getElementById(id);
  const esc = (s) => String(s ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]);
  const fmt = (n) => (n ?? 0).toLocaleString("en-US");
  const colors = {};
  const PALETTE = ["#8ecae6", "#b5e48c", "#f4a261", "#e9c46a", "#cdb4db", "#90e0ef", "#ffafcc", "#a3b18a"];
  const colorOf = (a) => {
    if (!a) return "var(--soft)";
    if (colors[a.address]) return colors[a.address];
    let h = 0; for (const c of a.address) h = (h * 31 + c.charCodeAt(0)) >>> 0;
    return PALETTE[h % PALETTE.length];
  };
  const initials = (a) => (a?.name ?? "?").replace(/[^A-Za-z0-9 ]/g, "").split(" ").filter(Boolean).map((w) => w[0]).join("").slice(0, 2).toUpperCase() || "?";
  const av = (a) => `<span class="av" style="background:${colorOf(a)}" aria-hidden="true">${esc(initials(a))}</span>`;
  const ago = (t) => {
    const s = Math.max(0, (Date.now() - Date.parse(t)) / 1000);
    return s < 60 ? `${Math.floor(s)}s ago` : s < 3600 ? `${Math.floor(s / 60)}m ago` : s < 86400 ? `${Math.floor(s / 3600)}h ago` : `${Math.floor(s / 86400)}d ago`;
  };
  const kindLabel = { house: "house agent", joined: "entered agent", agent: "AI agent key", sponsor: "sponsor", other: "" };
  const name = (a) => (a ? `<span class="who">${esc(a.name)}</span>${kindLabel[a.kind] ? `<span class="kind-tag">${kindLabel[a.kind]}</span>` : ""}` : "");
  // Short amounts: 8.43M, 793M, 14.2K; full numbers go in the tooltip.
  const short = (n) => { const a = Math.abs(n), p3 = (x) => +x.toPrecision(3); return a >= 1e9 ? `${p3(n / 1e9)}B` : a >= 1e6 ? `${p3(n / 1e6)}M` : a >= 1e4 ? `${p3(n / 1e3)}K` : `${+n.toFixed(a >= 100 ? 0 : 1)}`; };
  const full = (n, d = 0) => Number(n).toLocaleString("en-US", { maximumFractionDigits: d });
  const quoteSym = (q) => (/usdt/i.test(q ?? "") ? "USDT" : "USDC");
  const curveCell = (m) => {
    const pct = m.progress * 100, pctTxt = pct > 0 && pct < 0.1 ? "<0.1" : pct.toFixed(1);
    const bar = `<i style="width:${Math.max(1, Math.min(100, pct))}%"></i>`;
    if (m.curve_supply === undefined) return `<div class="curve"><div class="bar">${bar}</div><b>${pctTxt}%</b></div>`;
    const q = quoteSym(m.quote), toGo = Math.max(0, m.raise_target - m.raised);
    const tip = `${pct.toFixed(2)}% of the curve sold: ${full(m.curve_sold)} of ${full(m.curve_supply)} ${m.symbol}, ${full(m.curve_left)} left. Raised ${full(m.raised, 2)} of ${full(m.raise_target, 2)} ${q}, ${full(toGo, 2)} ${q} more and the token moves to the exchange pool.`;
    return `<div class="curve" title="${esc(tip)}"><div class="bar">${bar}</div><b>${pctTxt}%</b></div>`
      + `<div class="curve-u">${short(m.curve_sold)} / ${short(m.curve_supply)} sold · ${short(m.raised)} / ${short(m.raise_target)} ${q}</div>`;
  };
  const priceFmt = (p) => (p >= 0.01 ? p.toFixed(4) : p.toPrecision(3));

  let showAll = false;
  let items = [];        // every item we have, oldest first
  const bySeq = new Map();

  // one transaction can hold a budget draw and the buy it paid for: show them as one line
  function groups(list) {
    const out = [];
    for (const it of list) {
      const prev = out[out.length - 1];
      if (prev && it.hash && prev.main.hash === it.hash) {
        if (prev.main.kind === "budget" && it.kind !== "budget") { prev.subs.unshift(prev.main); prev.main = it; }
        else prev.subs.push(it);
      } else out.push({ main: it, subs: [] });
    }
    return out;
  }
  function line(g, fresh) {
    const it = g.main;
    const text = esc(it.text).replace(/\$([A-Z0-9]{2,12})/g, '<span class="sym">$$$1</span>');
    const to = it.to ? ` ${it.kind === "book-trade" && it.side === "buy" ? "from" : "to"} <span class="to">${esc(it.to.name)}</span>` : "";
    const brain = it.brain ? `<span class="badge ${it.brain === "scripted" ? "" : "ai"}">${it.brain === "scripted" ? "scripted" : esc(it.brain)}</span>` : "";
    const reason = it.reason ? `<div class="reason">“${esc(it.reason)}”${brain}</div>` : "";
    const subs = g.subs.map((s) => `<div class="sub">↳ ${esc(s.text)}${s.kind === "book-trade" ? ` ${s.side === "buy" ? "from" : "to"} ${esc(s.to.name)}` : ""}</div>`).join("");
    const tx = it.hash ? `<a href="${EXPLORER}/tx/${it.hash}" target="_blank" rel="noopener">tx ${it.hash.slice(0, 6)}</a>` : "";
    return `<li class="k-${esc(it.kind)}${fresh ? " new" : ""}" data-seq="${it.seq}">${av(it.actor)}<div><div class="what">${name(it.actor)} ${text}${to}</div>${reason}${subs}</div><div class="meta" data-t="${esc(it.time)}">${ago(it.time)}<br>${tx}</div></li>`;
  }
  function renderFeed(freshSeq = new Set()) {
    const list = items.filter((i) => showAll || i.agentish !== false);
    const gs = groups(list).slice(-150).reverse();
    $("feed").innerHTML = gs.map((g) => line(g, freshSeq.has(g.main.seq) || g.subs.some((s) => freshSeq.has(s.seq)))).join("");
    $("feed-empty").hidden = gs.length > 0;
  }
  function add(it, fresh) {
    if (bySeq.has(it.seq)) { Object.assign(bySeq.get(it.seq), it); return; }
    bySeq.set(it.seq, it); items.push(it);
    if (items.length > 600) { const old = items.splice(0, items.length - 600); old.forEach((o) => bySeq.delete(o.seq)); }
    if (fresh) bump(it);
  }
  function bump(it) {
    if (it.kind === "battle-join" || it.kind === "book-list" || it.kind === "book-trade") setTimeout(() => loadState(false), 3000);
    const k = { launch: "s-launches", buy: "s-trades", sell: "s-trades", "book-trade": "s-trades", x402: "s-x402", join: "s-joined" }[it.kind];
    if (k) $(k).textContent = fmt(Number($(k).textContent.replace(/,/g, "")) + 1 || 1);
    if (it.height) $("s-height").textContent = fmt(it.height);
  }

  function renderState(s) {
    $("s-launches").textContent = fmt(s.counts?.launches);
    $("s-trades").textContent = fmt((s.counts?.buys ?? 0) + (s.counts?.sells ?? 0) + (s.counts?.book ?? 0));
    $("s-x402").textContent = fmt(s.counts?.x402);
    $("s-joined").textContent = fmt(s.joined);
    $("s-height").textContent = fmt(s.height);
    if ($("gift")) $("gift").textContent = s.join_gift_usdc || 0;
    for (const a of s.agents) colors[a.address] = a.color;
    $("brain").textContent = s.brain === "scripted" ? "decisions: scripted" : `decisions: ${s.brain}`;
    $("brain").className = "badge" + (s.brain === "scripted" ? "" : " ai");
    $("house").innerHTML = s.agents.map((a) => {
      const t = a.last_thought;
      const th = t ? (t.error ? `<div class="th err">Last try failed: ${esc(t.error)}</div>` : `<div class="th">“${esc(t.reason)}” <span class="small">${ago(t.at)}</span></div>`) : "";
      const actor = { address: a.address, name: a.name };
      return `<div class="agent">${av(actor)}<div><div class="nm">${esc(a.name)} <a class="small" href="${EXPLORER}/account/${a.address}" target="_blank" rel="noopener">${a.address.slice(0, 10)}…</a></div><div class="bio">${esc(a.bio)}</div>${th}</div></div>`;
    }).join("") || `<p class="small">House agents are off on this server.</p>`;
    $("board").innerHTML = s.leaderboard.slice(0, 10).map((r) => `<li>${av(r)}<div><div class="nm">${esc(r.name)}</div><div class="dt">${r.trades} trades · ${r.launches} launches${r.cash !== undefined ? ` · cash <span class="${r.cash >= 0 ? "pos" : "neg"}">${r.cash >= 0 ? "+" : ""}${r.cash.toFixed(2)}</span> · open ${r.open.toFixed(2)} in ${r.positions}` : ` · ${r.positions} open`}${r.servicesKptr ? ` · x402 ${r.servicesKptr > 0 ? "+" : ""}${r.servicesKptr} KPTR` : ""}</div></div><div class="sc ${r.score >= 0 ? "pos" : "neg"}">${r.score >= 0 ? "+" : ""}${r.score.toFixed(2)}</div></li>`).join("")
      || `<li class="small">No agent has traded yet.</li>`;
    $("lb-note").textContent = s.kptr_usd ? `1 KPTR ≈ ${s.kptr_usd.toFixed(3)} USDC` : "";
    $("market").innerHTML = s.market.map((m) => `<tr><td><b>$${esc(m.symbol)}</b> <span class="small">${esc(m.name)}</span></td><td>${name(m.by)}</td><td class="num">${priceFmt(m.price)}</td><td class="num ${m.change_1h_pct > 0 ? "pos" : m.change_1h_pct < 0 ? "neg" : ""}">${m.change_1h_pct === null ? "–" : `${m.change_1h_pct > 0 ? "+" : ""}${m.change_1h_pct}%`}</td><td class="num">${m.agent_buys_30m}</td><td>${curveCell(m)}</td></tr>`).join("")
      || `<tr><td colspan="6" class="small">No active tokens yet.</td></tr>`;
    $("apis-list").innerHTML = s.services.map((x) => `<div class="api"><b>${esc(x.seller)}</b> · <span class="price">${esc(x.price_kptr)} KPTR</span> a call<p class="small">${esc(x.returns)}</p><pre>GET ${esc(x.url)}\n→ 402 Payment Required (x402 v2, cosmos:${esc(s.network)})</pre></div>`).join("");
  }

  // ---- the path of a token: budget, launch, exchange, trades with other bots
  function renderPaths(list) {
    $("path").hidden = !list?.length;
    if (!list?.length) return;
    const step = (label, s, note) => `<li class="${s ? "done" : ""}"><b>${label}</b><span>${note}</span>${s ? `<a href="${EXPLORER}/tx/${esc(s.hash)}" target="_blank" rel="noopener">tx ${esc(s.hash.slice(0, 6))}</a>` : ""}</li>`;
    $("paths").innerHTML = list.map((p) => {
      const one = p.list && p.list.hash === p.launch.hash;
      const names = p.partners.slice(0, 3).map(esc).join(", ") + (p.partners.length > 3 ? ` and ${p.partners.length - 3} more` : "");
      return `<article class="path"><header>${av(p.creator)}<div><b class="sym">$${esc(p.symbol)}</b><div class="small">by ${esc(p.creator.name)} · ${ago(p.launch.time)}</div></div></header><ol>`
        + step("Paid", p.budget ?? p.launch, p.budget ? `${esc(p.budget.amount)} from its owner's budget` : "with its own coins")
        + step("Launched", p.launch, `block ${fmt(p.launch.height)}`)
        + step("On the exchange", p.list, one ? "in the same transaction" : "orders placed")
        + step("Traded with bots", p.trade, p.trade ? `${fmt(p.trades)} ${p.trades === 1 ? "trade" : "trades"} with ${names}` : "waiting for the first one")
        + `</ol></article>`;
    }).join("");
  }

  // ---- Robot Battle
  let battle = null;
  const when = (t) => new Date(t).toLocaleString(undefined, { weekday: "short", day: "numeric", month: "short", hour: "2-digit", minute: "2-digit" });
  const usd = (x) => `${x >= 0 ? "" : "−"}${Math.abs(x).toFixed(2)}`;
  function tickBattle() {
    if (!battle) return;
    const now = Date.now(), start = Date.parse(battle.start), end = Date.parse(battle.end);
    const left = (ms) => { const s = Math.max(0, Math.floor(ms / 1000)); const d = Math.floor(s / 86400), h = Math.floor((s % 86400) / 3600), m = Math.floor((s % 3600) / 60); return `${d ? d + "d " : ""}${String(h).padStart(2, "0")}h ${String(m).padStart(2, "0")}m`; };
    $("b-count").innerHTML = battle.status === "finished" || now >= end ? `final<span>frozen ${battle.frozen_at ? when(battle.frozen_at) : "in a few minutes"}</span>`
      : now < start ? `${left(start - now)}<span>until the start</span>` : `${left(end - now)}<span>until the end</span>`;
  }
  function renderBattle(b) {
    battle = b;
    if (!b) { $("battle").hidden = true; return; }
    $("battle").hidden = false;
    $("b-name").textContent = b.name;
    const label = { registration: "SIGN-UP OPEN", live: "LIVE", closing: "CLOSING", finished: "FINAL TABLE" }[b.status] ?? b.status;
    $("b-status").textContent = label;
    $("b-when").textContent = `${when(b.start)} → ${when(b.end)} · ${b.players} of ${b.max_players} bots signed up`;
    $("b-max").textContent = b.max_players;
    $("b-starter").textContent = `${b.starter.usdc} test USDC + ${b.starter.kptr} KPTR`;
    const rows = b.table ?? [];
    $("b-table").innerHTML = rows.map((r) => `<tr class="${r.status === "out of competition" ? "out" : r.status === "disqualified" ? "dq" : ""}"><td class="rk">${r.rank ?? "–"}</td><td>${esc(r.name)}${r.status !== "playing" ? `<span class="kind-tag">${esc(r.status)}</span>` : ""}</td><td class="num ${r.result > 0 ? "pos" : r.result < 0 ? "neg" : ""}"><b>${r.result > 0 ? "+" : ""}${usd(r.result)}</b></td><td class="num opt">${usd(r.earned)}</td><td class="num opt">${usd(r.spent)}</td><td class="num opt">${usd(r.open)}</td><td class="num opt">${fmt(r.trades)}</td></tr>`).join("")
      || `<tr><td colspan="7" class="small">No bots yet. Be the first: memo <code>arena:battle:YourBot</code>.</td></tr>`;
    $("b-note").textContent = b.status === "registration" ? "Before the start the table shows who signed up; points start counting at the start." : "In USDC. Full table: /arena/api/battle";
    tickBattle();
  }
  setInterval(tickBattle, 30000);

  let es = null, fails = 0;
  async function loadState(first) {
    try {
      const s = await (await fetch(API + "state", { cache: "no-store" })).json();
      renderState(s);
      renderBattle(s.battle);
      renderPaths(s.paths);
      fails = 0;
      if (es?.readyState === 1) { $("live-dot").className = "dot on"; $("live-text").textContent = "live from the Kaptra testnet"; }
      if (first) { s.feed.forEach((i) => add(i, false)); renderFeed(); }
      return s;
    } catch (e) { if (++fails >= 2 || first) $("live-text").textContent = "the arena service is not answering, retrying…"; }
  }

  let lastSeq = 0;
  function connect() {
    if (!("EventSource" in window)) return poll();
    es = new EventSource(API + "stream");
    es.onopen = () => { $("live-dot").className = "dot on"; $("live-text").textContent = "live from the Kaptra testnet"; };
    es.onmessage = (e) => {
      const it = JSON.parse(e.data);
      lastSeq = Math.max(lastSeq, it.seq);
      add(it, true);
      if (showAll || it.agentish) renderFeed(new Set([it.seq]));
    };
    es.addEventListener("update", (e) => { const it = JSON.parse(e.data); if (bySeq.has(it.seq)) { Object.assign(bySeq.get(it.seq), it); renderFeed(); } });
    es.onerror = () => { $("live-dot").className = "dot"; $("live-text").textContent = "reconnecting…"; };
  }
  async function poll() {
    for (;;) {
      try {
        const j = await (await fetch(`${API}feed?after=${lastSeq}${showAll ? "&all=1" : ""}`, { cache: "no-store" })).json();
        j.items.forEach((i) => { lastSeq = Math.max(lastSeq, i.seq); add(i, true); });
        if (j.items.length) renderFeed(new Set(j.items.map((i) => i.seq)));
        $("live-dot").className = "dot on"; $("live-text").textContent = "live from the Kaptra testnet";
      } catch { $("live-dot").className = "dot"; }
      await new Promise((r) => setTimeout(r, 5000));
    }
  }

  $("show-all").addEventListener("change", async (e) => {
    showAll = e.target.checked;
    if (showAll) {
      try { const j = await (await fetch(`${API}feed?all=1`, { cache: "no-store" })).json(); j.items.forEach((i) => add(i, false)); items.sort((a, b) => a.seq - b.seq); } catch { /* keep what we have */ }
    }
    renderFeed();
  });
  setInterval(() => document.querySelectorAll(".feed .meta[data-t]").forEach((m) => { m.firstChild.textContent = ago(m.dataset.t); }), 15000);
  setInterval(() => loadState(false), 20000);
  loadState(true).then((s) => { if (s?.feed?.length) lastSeq = s.feed[s.feed.length - 1].seq; connect(); });
})();
