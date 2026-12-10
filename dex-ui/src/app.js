// Kaptra DEX web interface: swaps, pools, liquidity and token listing on the
// kaptra.dex.v1 module, signed with Keplr.
import { Registry } from "@cosmjs/proto-signing";
import { StargateClient, SigningStargateClient, GasPrice, defaultRegistryTypes } from "@cosmjs/stargate";
import { T, MSG, registerDexTypes, toPlain } from "./proto.js";
import { parseUnits, formatUnits, swapOut, minBig, decPercent } from "./math.js";

// ---------- settings ----------

const DEFAULTS = {
  rpc: "http://localhost:26657",
  rest: "http://localhost:1317",
  chainId: "kaptra-local-1",
  chainName: "Kaptra (локальная сеть)",
  slippage: "1",
};
const cfg = { ...DEFAULTS, ...JSON.parse(localStorage.getItem("kaptra-dex-cfg") || "{}") };
const saveCfg = () => localStorage.setItem("kaptra-dex-cfg", JSON.stringify(cfg));

const NATIVE = "ukptr";
const GAS_PRICE = "0.0025" + NATIVE;

const st = {
  client: null,
  signing: null,
  address: "",
  balances: {},
  params: null,
  pools: [],
  positions: [],
  meta: {},
};

// ---------- DOM helpers ----------

const $ = (sel, el = document) => el.querySelector(sel);
const $$ = (sel, el = document) => [...el.querySelectorAll(sel)];
const h = (tag, attrs = {}, ...kids) => {
  const el = document.createElement(tag);
  for (const [k, v] of Object.entries(attrs)) {
    if (k.startsWith("on")) el.addEventListener(k.slice(2), v);
    else if (k === "class") el.className = v;
    else if (v !== false && v != null) el.setAttribute(k, v === true ? "" : v);
  }
  for (const kid of kids.flat()) if (kid != null) el.append(kid.nodeType ? kid : document.createTextNode(kid));
  return el;
};

function toast(text, kind = "info", ms = 6000) {
  const el = h("div", { class: "toast " + kind }, text);
  $("#toasts").append(el);
  setTimeout(() => el.remove(), ms);
}

function setBusy(btn, busy, label) {
  if (busy) {
    btn.dataset.label = btn.textContent;
    btn.textContent = label || "Подождите…";
    btn.disabled = true;
  } else {
    btn.textContent = btn.dataset.label || btn.textContent;
    btn.disabled = false;
  }
}

// ---------- chain access ----------

async function abci(method, reqType, req, respType) {
  const qc = st.client.forceGetQueryClient();
  const data = T(reqType).encode(T(reqType).create(req)).finish();
  const res = await qc.queryAbci(`/kaptra.dex.v1.Query/${method}`, data);
  return toPlain(T(respType), T(respType).decode(res.value));
}

async function connectRpc() {
  st.client = await StargateClient.connect(cfg.rpc);
  const id = await st.client.getChainId();
  if (id !== cfg.chainId) {
    cfg.chainId = id;
    saveCfg();
  }
  $("#net").textContent = id;
  $("#net").classList.add("ok");
}

async function tokenMeta(denom) {
  if (st.meta[denom]) return st.meta[denom];
  let m = { symbol: shortDenom(denom), decimals: 0, name: "", locked: false, renounced: false };
  if (denom === NATIVE) m = { symbol: "KPTR", decimals: 6, name: "Kaptra", native: true };
  else {
    try {
      const md = await st.client.forceGetQueryClient().bank.denomMetadata(denom);
      const top = (md.denomUnits || []).reduce((a, u) => (u.exponent > (a?.exponent ?? -1) ? u : a), null);
      m.decimals = top ? top.exponent : 0;
      m.symbol = md.symbol || (md.display || "").toUpperCase() || m.symbol;
      m.name = md.name || "";
    } catch (_) {
      /* no metadata: show the raw denom */
    }
    if (denom.startsWith("factory/")) try {
      const r = await fetch(`${cfg.rest}/kaptra/tokenfactory/v1/token?denom=${encodeURIComponent(denom)}`);
      if (r.ok) {
        const j = await r.json();
        const t = j.token || j;
        m.locked = !!(t.supply_locked ?? t.minting_disabled);
        m.renounced = !!t.admin_renounced;
      }
    } catch (_) {
      /* tokenfactory REST is optional */
    }
  }
  st.meta[denom] = m;
  return m;
}

function shortDenom(d) {
  if (d.startsWith("factory/")) return d.split("/").pop().toUpperCase();
  if (d.startsWith("ibc/")) return "IBC/" + d.slice(4, 10);
  return d.toUpperCase();
}

const num = (x) => (isFinite(x) ? x.toLocaleString(document.documentElement.lang, { maximumSignificantDigits: 6 }) : "—");
const sym = (d) => st.meta[d]?.symbol ?? shortDenom(d);
const dec = (d) => st.meta[d]?.decimals ?? 0;
const fmt = (d, v, frac) => formatUnits(v, dec(d), frac);
const fmtSym = (d, v, frac) => `${fmt(d, v, frac)} ${sym(d)}`;

function badge(d) {
  const m = st.meta[d] || {};
  if (m.native) return h("span", { class: "badge native", title: "Родная монета сети" }, "родная");
  if (m.locked && m.renounced)
    return h("span", { class: "badge safe", title: "Выпуск новых токенов отключён навсегда, у токена нет администратора" }, "эмиссия заморожена");
  if (m.locked) return h("span", { class: "badge safe", title: "Выпуск новых токенов отключён" }, "эмиссия заморожена");
  return null;
}

async function refresh() {
  if (!st.client) return;
  const [params, pools] = await Promise.all([
    abci("Params", "QueryParamsRequest", {}, "QueryParamsResponse"),
    loadPools(),
  ]);
  st.params = params.params;
  st.pools = pools;
  const denoms = new Set([NATIVE]);
  pools.forEach((p) => (denoms.add(p.denom_a), denoms.add(p.denom_b)));
  if (st.address) {
    const bals = await st.client.getAllBalances(st.address);
    st.balances = Object.fromEntries(bals.map((c) => [c.denom, BigInt(c.amount)]));
    bals.forEach((c) => denoms.add(c.denom));
    const pos = await abci("PositionsByOwner", "QueryPositionsByOwnerRequest", { owner: st.address }, "QueryPositionsByOwnerResponse");
    st.positions = pos.positions;
  }
  await Promise.all([...denoms].map(tokenMeta));
  renderAll();
}

async function loadPools() {
  const all = [];
  let after = 0;
  for (;;) {
    const r = await abci("Pools", "QueryPoolsRequest", { start_after_id: after, limit: 200 }, "QueryPoolsResponse");
    all.push(...r.pools);
    if (r.pools.length < 200) return all;
    after = Number(r.pools[r.pools.length - 1].id);
  }
}

const bal = (d) => st.balances[d] ?? 0n;

// ---------- wallet ----------

function chainInfo() {
  return {
    chainId: cfg.chainId,
    chainName: cfg.chainName,
    rpc: cfg.rpc,
    rest: cfg.rest,
    bip44: { coinType: 118 },
    bech32Config: {
      bech32PrefixAccAddr: "kptr",
      bech32PrefixAccPub: "kptrpub",
      bech32PrefixValAddr: "kptrvaloper",
      bech32PrefixValPub: "kptrvaloperpub",
      bech32PrefixConsAddr: "kptrvalcons",
      bech32PrefixConsPub: "kptrvalconspub",
    },
    currencies: [{ coinDenom: "KPTR", coinMinimalDenom: NATIVE, coinDecimals: 6 }],
    feeCurrencies: [
      { coinDenom: "KPTR", coinMinimalDenom: NATIVE, coinDecimals: 6, gasPriceStep: { low: 0.0025, average: 0.005, high: 0.01 } },
    ],
    stakeCurrency: { coinDenom: "KPTR", coinMinimalDenom: NATIVE, coinDecimals: 6 },
    features: [],
  };
}

async function connectWallet() {
  if (st.address) return; // connected: the button now copies the address (kaptra-ui.js)
  if (!window.keplr) {
    toast("Кошелёк Keplr не найден. Установите расширение Keplr для браузера и обновите страницу.", "error", 10000);
    return;
  }
  const btn = $("#connect");
  setBusy(btn, true, "Подключение…");
  try {
    await window.keplr.experimentalSuggestChain(chainInfo());
    await window.keplr.enable(cfg.chainId);
    const signer = window.keplr.getOfflineSigner(cfg.chainId);
    const [acc] = await signer.getAccounts();
    const registry = new Registry(defaultRegistryTypes);
    registerDexTypes(registry);
    st.signing = await SigningStargateClient.connectWithSigner(cfg.rpc, signer, {
      registry,
      gasPrice: GasPrice.fromString(GAS_PRICE),
    });
    st.address = acc.address;
    btn.disabled = false;
    btn.classList.add("connected");
    if (window.KaptraUI) window.KaptraUI.wallet(btn, acc.address); // short address, copies the full one
    else btn.textContent = acc.address.slice(0, 10) + "…" + acc.address.slice(-4);
    await refresh();
  } catch (e) {
    setBusy(btn, false);
    toast("Не удалось подключить кошелёк: " + e.message, "error");
  }
}

async function send(typeKey, value, okText) {
  if (!st.signing) throw new Error("Сначала подключите кошелёк");
  const msg = { typeUrl: MSG[typeKey], value: { ...value, [typeKey === "CreatePool" ? "creator" : "sender"]: st.address } };
  const res = await st.signing.signAndBroadcast(st.address, [msg], 1.5, "Kaptra DEX");
  if (res.code !== 0) throw new Error(res.rawLog || "транзакция отклонена, код " + res.code);
  toast(okText + " Транзакция " + res.transactionHash.slice(0, 12) + "…", "ok");
  await refresh();
  return res;
}

function niceError(e) {
  const m = String(e.message || e);
  if (m.includes("below the requested minimum")) return "Цена изменилась сильнее допустимого проскальзывания. Обновите котировку или увеличьте допуск.";
  if (m.includes("insufficient funds")) return "Недостаточно средств (с учётом комиссии сети).";
  if (m.includes("already exists")) return "Пул для этой пары уже существует, добавьте ликвидность в него.";
  if (m.includes("quote denom")) return "В паре должен быть KPTR (или другая разрешённая монета котировки).";
  if (m.includes("Request rejected")) return "Подпись отменена в кошельке.";
  return m.length > 300 ? m.slice(0, 300) + "…" : m;
}

// ---------- routing ----------

const poolOf = (id) => st.pools.find((p) => String(p.id) === String(id));
function reserves(p, denomIn) {
  return denomIn === p.denom_a
    ? [BigInt(p.reserve_a), BigInt(p.reserve_b), p.denom_b]
    : [BigInt(p.reserve_b), BigInt(p.reserve_a), p.denom_a];
}

// bestRoute searches routes of up to 3 pools and picks the highest output.
function bestRoute(from, to, amount) {
  let best = null;
  const walk = (denom, amt, path, spot) => {
    if (path.length > 3) return;
    for (const p of st.pools) {
      if (path.includes(String(p.id)) || (p.denom_a !== denom && p.denom_b !== denom)) continue;
      const [rIn, rOut, next] = reserves(p, denom);
      if (rIn === 0n || rOut === 0n) continue;
      const out = swapOut(rIn, rOut, amt, st.params.swap_fee);
      const nspot = spot * (Number(rOut) / Number(rIn));
      const npath = [...path, String(p.id)];
      if (next === to) {
        if (!best || out > best.out) best = { routes: npath, out, spot: nspot };
      } else walk(next, out, npath, nspot);
    }
  };
  walk(from, amount, [], 1);
  return best;
}

// ---------- rendering ----------

function tokenOptions(sel, denoms, value) {
  sel.replaceChildren(...denoms.map((d) => h("option", { value: d, selected: d === value }, sym(d))));
}

function tradableDenoms() {
  const s = new Set();
  st.pools.forEach((p) => (s.add(p.denom_a), s.add(p.denom_b)));
  return [...s].sort((a, b) => (a === NATIVE ? -1 : b === NATIVE ? 1 : sym(a).localeCompare(sym(b))));
}

function renderAll() {
  renderSwap();
  renderPools();
  renderPositions();
  renderList();
}

// --- swap ---
let quoteSeq = 0;

function renderSwap() {
  const denoms = tradableDenoms();
  const from = $("#swap-from"), to = $("#swap-to");
  if (!denoms.length) {
    $("#swap-empty").hidden = false;
    $("#swap-form").hidden = true;
    return;
  }
  $("#swap-empty").hidden = true;
  $("#swap-form").hidden = false;
  const fv = denoms.includes(from.value) ? from.value : NATIVE;
  let tv = denoms.includes(to.value) ? to.value : denoms.find((d) => d !== fv);
  if (tv === fv) tv = denoms.find((d) => d !== fv);
  tokenOptions(from, denoms, fv);
  tokenOptions(to, denoms, tv);
  $("#swap-bal-from").textContent = st.address ? "Баланс: " + fmtSym(fv, bal(fv)) : "";
  $("#swap-bal-to").textContent = st.address ? "Баланс: " + fmtSym(tv, bal(tv)) : "";
  $("#swap-badge-to").replaceChildren(badge(tv) || "");
  quote();
}

async function quote() {
  const seq = ++quoteSeq;
  const from = $("#swap-from").value, to = $("#swap-to").value;
  const info = $("#swap-info"), out = $("#swap-out"), btn = $("#swap-btn");
  out.value = "";
  info.replaceChildren();
  btn.disabled = true;
  btn.textContent = st.address ? "Обменять" : "Подключите кошелёк";
  const amt = parseUnits($("#swap-in").value, dec(from));
  if (!from || !to || from === to || !amt) return;
  const r = bestRoute(from, to, amt);
  if (!r) {
    info.append(h("div", { class: "warn" }, "Нет пула, через который можно обменять эту пару."));
    return;
  }
  let chainOut = r.out;
  try {
    const sim = await abci("SimulateSwap", "QuerySimulateSwapRequest", { denom_in: from, amount_in: amt.toString(), routes: r.routes.map(Number) }, "QuerySimulateSwapResponse");
    chainOut = BigInt(sim.amount_out);
  } catch (e) {
    if (seq !== quoteSeq) return;
    info.append(h("div", { class: "warn" }, niceError(e)));
    return;
  }
  if (seq !== quoteSeq) return;
  out.value = formatUnits(chainOut, dec(to), dec(to)).replace(/\s/g, "");
  const slip = Math.round(parseFloat(cfg.slippage || "1") * 100);
  const minOut = (chainOut * BigInt(10000 - slip)) / 10000n;
  const ideal = (Number(amt) / 10 ** dec(from)) * r.spot;
  const real = Number(chainOut) / 10 ** dec(to);
  const impact = ideal > 0 ? Math.max(0, (1 - real / ideal) * 100) : 0;
  const path = [from];
  r.routes.forEach((id) => path.push(reserves(poolOf(id), path[path.length - 1])[2]));
  const rate = Number(chainOut) / 10 ** dec(to) / (Number(amt) / 10 ** dec(from));
  info.append(
    row("Курс", `1 ${sym(from)} ≈ ${num(rate)} ${sym(to)}`),
    row("Маршрут", path.map(sym).join(" → ")),
    row("Влияние на цену", impact.toFixed(2).replace(".", ",") + " %", impact > 5 ? "bad" : impact > 1 ? "mid" : ""),
    row("Получите не меньше", fmtSym(to, minOut)),
    row("Комиссия пулу", decPercent(st.params.swap_fee) + " за каждый пул"),
  );
  if (!st.address) return;
  if (amt > bal(from)) {
    btn.textContent = "Недостаточно " + sym(from);
    return;
  }
  btn.disabled = false;
  btn.onclick = async () => {
    setBusy(btn, true, "Подпишите в Keplr…");
    try {
      await send("SwapExactIn", {
        denom_in: from, amount_in: amt.toString(), routes: r.routes.map(Number), denom_out: to, min_amount_out: minOut.toString(),
      }, `Обмен выполнен: ${fmt(from, amt)} ${sym(from)} → ${sym(to)}.`);
      $("#swap-in").value = "";
    } catch (e) {
      toast(niceError(e), "error");
    } finally {
      setBusy(btn, false);
      quote();
    }
  };
}

const row = (k, v, cls = "") => h("div", { class: "row" }, h("span", {}, k), h("span", { class: cls }, v));

// --- pools ---

function priceText(p) {
  // price of the non-KPTR side in KPTR (or of A in B)
  const [base, quoteD, rb, rq] = p.denom_a === NATIVE ? [p.denom_b, p.denom_a, p.reserve_b, p.reserve_a] : [p.denom_a, p.denom_b, p.reserve_a, p.reserve_b];
  const price = Number(rq) / 10 ** dec(quoteD) / (Number(rb) / 10 ** dec(base));
  return `1 ${sym(base)} = ${num(price)} ${sym(quoteD)}`;
}

// pairName shows the listed token first and KPTR second.
const pairName = (p) => (p.denom_a === NATIVE ? `${sym(p.denom_b)} / ${sym(p.denom_a)}` : `${sym(p.denom_a)} / ${sym(p.denom_b)}`);

function renderPools() {
  const list = $("#pools-list");
  if (!st.pools.length) {
    list.replaceChildren(h("p", { class: "muted" }, "Пулов пока нет. Разместите первый токен на вкладке «Разместить токен»."));
    return;
  }
  list.replaceChildren(
    h("table", {},
      h("thead", {}, h("tr", {}, h("th", {}, "Пул"), h("th", {}, "Пара"), h("th", {}, "Цена"), h("th", {}, "Ликвидность"), h("th", {}, ""))),
      h("tbody", {}, st.pools.map((p) =>
        h("tr", {},
          h("td", {}, "#" + p.id),
          h("td", {}, h("b", {}, pairName(p)), " ", badge(p.denom_a === NATIVE ? p.denom_b : p.denom_a)),
          h("td", {}, priceText(p)),
          h("td", {}, fmtSym(p.denom_a, p.reserve_a, 2), h("br"), fmtSym(p.denom_b, p.reserve_b, 2)),
          h("td", {}, h("button", { class: "small", onclick: () => openAdd(p) }, "Добавить ликвидность")),
        ),
      )),
    ),
  );
}

// --- positions ---

async function renderPositions() {
  const box = $("#pos-list");
  if (!st.address) {
    box.replaceChildren(h("p", { class: "muted" }, "Подключите кошелёк, чтобы увидеть свою ликвидность."));
    return;
  }
  if (!st.positions.length) {
    box.replaceChildren(h("p", { class: "muted" }, "У вас нет ликвидности в пулах. Добавьте её на вкладке «Пулы» и получайте долю комиссий с каждого обмена."));
    return;
  }
  const cards = [];
  for (const pos of st.positions) {
    const p = poolOf(pos.pool_id);
    if (!p) continue;
    const shares = BigInt(pos.shares), total = BigInt(p.total_shares);
    const a = (shares * BigInt(p.reserve_a)) / total, b = (shares * BigInt(p.reserve_b)) / total;
    const pct = h("input", { type: "range", min: 1, max: 100, value: 100 });
    const lbl = h("span", {}, "100 %");
    const btn = h("button", {}, "Вывести");
    pct.oninput = () => (lbl.textContent = pct.value + " %");
    btn.onclick = async () => {
      const sh = (shares * BigInt(pct.value)) / 100n;
      const slip = BigInt(10000 - Math.round(parseFloat(cfg.slippage || "1") * 100));
      setBusy(btn, true, "Подпишите в Keplr…");
      try {
        await send("RemoveLiquidity", {
          pool_id: Number(p.id), shares: sh.toString(),
          min_amount_a: ((sh * BigInt(p.reserve_a) / total) * slip / 10000n).toString(),
          min_amount_b: ((sh * BigInt(p.reserve_b) / total) * slip / 10000n).toString(),
        }, "Ликвидность выведена.");
      } catch (e) {
        toast(niceError(e), "error");
      } finally {
        setBusy(btn, false);
      }
    };
    cards.push(
      h("div", { class: "card" },
        h("h3", {}, pairName(p), h("span", { class: "muted" }, "  пул #" + p.id)),
        row("Ваша доля пула", num((Number(shares) / Number(total)) * 100) + " %"),
        row("Сейчас стоит", `${fmtSym(p.denom_a, a)} + ${fmtSym(p.denom_b, b)}`),
        h("div", { class: "row" }, h("span", {}, "Вывести"), h("span", {}, pct, " ", lbl)),
        btn,
      ),
    );
  }
  box.replaceChildren(...cards);
}

// --- add liquidity dialog ---

function openAdd(p) {
  const dlg = $("#add-dlg");
  $("#add-title").textContent = `Добавить ликвидность: ${sym(p.denom_a)} / ${sym(p.denom_b)}`;
  const ia = $("#add-a"), ib = $("#add-b");
  $("#add-sym-a").textContent = sym(p.denom_a);
  $("#add-sym-b").textContent = sym(p.denom_b);
  $("#add-bal-a").textContent = st.address ? "Баланс: " + fmtSym(p.denom_a, bal(p.denom_a)) : "";
  $("#add-bal-b").textContent = st.address ? "Баланс: " + fmtSym(p.denom_b, bal(p.denom_b)) : "";
  ia.value = ib.value = "";
  const ra = BigInt(p.reserve_a), rb = BigInt(p.reserve_b);
  ia.oninput = () => {
    const a = parseUnits(ia.value, dec(p.denom_a));
    ib.value = a ? formatUnits((a * rb + ra - 1n) / ra, dec(p.denom_b), dec(p.denom_b)).replace(/\s/g, "") : "";
  };
  ib.oninput = () => {
    const b = parseUnits(ib.value, dec(p.denom_b));
    ia.value = b ? formatUnits((b * ra + rb - 1n) / rb, dec(p.denom_a), dec(p.denom_a)).replace(/\s/g, "") : "";
  };
  const btn = $("#add-btn");
  btn.onclick = async (ev) => {
    ev.preventDefault();
    const a = parseUnits(ia.value, dec(p.denom_a)), b = parseUnits(ib.value, dec(p.denom_b));
    if (!a || !b) return toast("Введите сумму", "error");
    const total = BigInt(p.total_shares);
    const expected = minBig((a * total) / ra, (b * total) / rb);
    const slip = BigInt(10000 - Math.round(parseFloat(cfg.slippage || "1") * 100));
    setBusy(btn, true, "Подпишите в Keplr…");
    try {
      await send("AddLiquidity", {
        pool_id: Number(p.id), max_amount_a: a.toString(), max_amount_b: b.toString(), min_shares: ((expected * slip) / 10000n).toString(),
      }, "Ликвидность добавлена.");
      dlg.close();
    } catch (e) {
      toast(niceError(e), "error");
    } finally {
      setBusy(btn, false);
    }
  };
  dlg.showModal();
}

// --- list a token ---

function renderList() {
  if (!st.params) return;
  $("#list-fee").textContent = fmtSym(st.params.fee_denom, st.params.pool_creation_fee);
  $("#list-fee2").textContent = decPercent(st.params.swap_fee);
  const quotes = st.params.quote_denoms;
  tokenOptions($("#list-quote"), quotes, $("#list-quote").value || NATIVE);
  const sel = $("#list-token");
  const cur = sel.value;
  const own = Object.keys(st.balances).filter((d) => !quotes.includes(d) && bal(d) > 0n);
  if (cur && cur !== "__custom" && !own.includes(cur)) own.unshift(cur);
  sel.replaceChildren(
    ...own.map((d) => h("option", { value: d, selected: d === cur }, `${sym(d)} — ${d}`)),
    h("option", { value: "__custom", selected: cur === "__custom" }, "Другой denom…"),
  );
  listChanged();
}

function listChanged() {
  const sel = $("#list-token");
  $("#list-custom").hidden = sel.value !== "__custom";
  const d = listDenom();
  const q = $("#list-quote").value;
  $("#list-bal-token").textContent = d && st.address ? "Баланс: " + fmtSym(d, bal(d)) : "";
  $("#list-bal-quote").textContent = st.address ? "Баланс: " + fmtSym(q, bal(q)) : "";
  const a = d && parseUnits($("#list-amt").value, dec(d));
  const b = parseUnits($("#list-qamt").value, dec(q));
  const info = $("#list-price");
  if (a && b) info.textContent = `Стартовая цена: 1 ${sym(d)} = ${num(Number(b) / 10 ** dec(q) / (Number(a) / 10 ** dec(d)))} ${sym(q)}`;
  else info.textContent = "";
}

const listDenom = () => ($("#list-token").value === "__custom" ? $("#list-custom").value.trim() : $("#list-token").value);

async function listToken(ev) {
  ev.preventDefault();
  const d = listDenom(), q = $("#list-quote").value;
  if (!d) return toast("Выберите токен", "error");
  await tokenMeta(d);
  const a = parseUnits($("#list-amt").value, dec(d)), b = parseUnits($("#list-qamt").value, dec(q));
  if (!a || !b) return toast("Введите обе суммы", "error");
  const btn = $("#list-btn");
  setBusy(btn, true, "Подпишите в Keplr…");
  try {
    await send("CreatePool", { denom_a: d, amount_a: a.toString(), denom_b: q, amount_b: b.toString() },
      `Токен ${sym(d)} размещён на бирже.`);
    $("#list-amt").value = $("#list-qamt").value = "";
    showTab("pools");
  } catch (e) {
    toast(niceError(e), "error");
  } finally {
    setBusy(btn, false);
  }
}

// ---------- tabs, settings, start ----------

function showTab(name) {
  $$(".tab").forEach((t) => t.classList.toggle("active", t.dataset.tab === name));
  $$("section.panel").forEach((s) => (s.hidden = s.id !== "tab-" + name));
}

function openSettings() {
  const dlg = $("#cfg-dlg");
  for (const k of ["rpc", "rest", "chainId", "slippage"]) $("#cfg-" + k).value = cfg[k];
  dlg.showModal();
}

async function saveSettings(ev) {
  ev.preventDefault();
  for (const k of ["rpc", "rest", "chainId", "slippage"]) cfg[k] = $("#cfg-" + k).value.trim();
  saveCfg();
  $("#cfg-dlg").close();
  location.reload();
}

async function start() {
  $$(".tab").forEach((t) => t.addEventListener("click", () => showTab(t.dataset.tab)));
  $("#connect").addEventListener("click", connectWallet);
  $("#settings").addEventListener("click", openSettings);
  $("#cfg-form").addEventListener("submit", saveSettings);
  $("#swap-in").addEventListener("input", quote);
  $("#swap-from").addEventListener("change", renderSwap);
  $("#swap-to").addEventListener("change", renderSwap);
  $("#swap-flip").addEventListener("click", () => {
    const f = $("#swap-from").value;
    $("#swap-from").value = $("#swap-to").value;
    $("#swap-to").value = f;
    renderSwap();
  });
  $("#swap-max").addEventListener("click", () => {
    const d = $("#swap-from").value;
    let v = bal(d);
    if (d === NATIVE) v = v > 200000n ? v - 200000n : 0n; // keep 0.2 KPTR for fees
    $("#swap-in").value = formatUnits(v, dec(d), dec(d)).replace(/\s/g, "");
    quote();
  });
  $("#list-form").addEventListener("submit", listToken);
  ["#list-token", "#list-quote"].forEach((s) => $(s).addEventListener("change", listChanged));
  ["#list-custom", "#list-amt", "#list-qamt"].forEach((s) => $(s).addEventListener("input", listChanged));
  $("#add-cancel").addEventListener("click", () => $("#add-dlg").close());
  $("#cfg-cancel").addEventListener("click", () => $("#cfg-dlg").close());
  // ?list=<denom> (link from the token issuing page) opens the listing form
  const listParam = new URLSearchParams(location.search).get("list");
  showTab(listParam ? "list" : "swap");
  try {
    await connectRpc();
    await refresh();
    if (listParam) {
      await tokenMeta(listParam);
      const sel = $("#list-token");
      if (![...sel.options].some((o) => o.value === listParam)) sel.prepend(h("option", { value: listParam }, `${sym(listParam)} — ${listParam}`));
      sel.value = listParam;
      listChanged();
    }
    setInterval(() => { if (!document.hidden) refresh().catch(() => {}); }, 15000);
  } catch (e) {
    $("#net").textContent = "нет связи с сетью";
    $("#net").classList.add("bad");
    toast(`Не удалось подключиться к ноде ${cfg.rpc}: ${e.message}. Проверьте адрес в настройках (⚙) и что нода запущена.`, "error", 15000);
  }
}

start();
