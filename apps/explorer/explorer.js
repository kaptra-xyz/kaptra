/* Kaptra Explorer: a small block explorer for the Kaptra network that reads the
   public endpoints directly (CometBFT RPC and Cosmos REST, both with CORS), with
   no server of its own. Pages: home, blocks, transactions, accounts, validators,
   tokens, exchange pools, launchpad and x402 payments. Text in EN · ES · RU.
   Routes are plain paths (/tx/HASH, /block/12, /account/kptr1...), so the site's
   links like https://explorer.kaptra.xyz/tx/HASH work; nginx falls back to index.html. */
(() => {
  'use strict';
  const C = Object.assign({ rpc: 'https://rpc.kaptra.xyz', rest: 'https://api.kaptra.xyz', chain: 'kaptra-testnet-1', name: 'Kaptra Testnet', site: 'https://kaptra.xyz', review: 'https://tokens.kaptra.xyz' }, window.KAPTRA_EXPLORER || {});
  const PREFIX = 'kptr';
  const LANGS = ['en', 'es', 'ru'];
  const lang = LANGS.includes(document.documentElement.lang) ? document.documentElement.lang : 'en';
  const LI = LANGS.indexOf(lang);
  const LOCALE = { en: 'en-US', es: 'es-ES', ru: 'ru-RU' }[lang];

  // ---------------------------------------------------------------- text
  const T = {
    search_ph: ['Block, transaction, address or token', 'Bloque, transacción, dirección o token', 'Блок, транзакция, адрес или токен'],
    search: ['Search', 'Buscar', 'Найти'],
    home: ['Overview', 'Resumen', 'Обзор'],
    blocks: ['Blocks', 'Bloques', 'Блоки'],
    txs: ['Transactions', 'Transacciones', 'Транзакции'],
    validators: ['Validators', 'Validadores', 'Валидаторы'],
    tokens: ['Tokens', 'Tokens', 'Токены'],
    pools: ['Exchange', 'Exchange', 'Биржа'],
    launchpad: ['Launchpad', 'Launchpad', 'Лаунчпад'],
    x402: ['x402 payments', 'Pagos x402', 'Платежи x402'],
    height: ['Block height', 'Altura del bloque', 'Высота блока'],
    block_time: ['Block time', 'Tiempo de bloque', 'Время блока'],
    active_vals: ['Active validators', 'Validadores activos', 'Активные валидаторы'],
    bonded: ['Staked KPTR', 'KPTR en stake', 'KPTR в залоге'],
    supply: ['KPTR supply', 'Oferta de KPTR', 'Выпущено KPTR'],
    of_max: ['of', 'de', 'из'],
    burned: ['KPTR burned', 'KPTR quemados', 'Сожжено KPTR'],
    reward: ['Block reward', 'Recompensa por bloque', 'Награда за блок'],
    payments: ['x402 payments', 'Pagos x402', 'Платежей x402'],
    latest_blocks: ['Latest blocks', 'Últimos bloques', 'Последние блоки'],
    latest_txs: ['Latest transactions', 'Últimas transacciones', 'Последние транзакции'],
    all: ['View all', 'Ver todo', 'Все'],
    block: ['Block', 'Bloque', 'Блок'],
    hash: ['Hash', 'Hash', 'Хеш'],
    time: ['Time', 'Hora', 'Время'],
    proposer: ['Proposer', 'Proponente', 'Предложил'],
    n_txs: ['Txs', 'Txs', 'Транз.'],
    tx: ['Transaction', 'Transacción', 'Транзакция'],
    type: ['Type', 'Tipo', 'Тип'],
    status: ['Status', 'Estado', 'Статус'],
    success: ['Success', 'Correcta', 'Успешно'],
    failed: ['Failed', 'Fallida', 'Ошибка'],
    fee: ['Fee', 'Comisión', 'Комиссия'],
    gas: ['Gas used / wanted', 'Gas usado / pedido', 'Газ: использовано / запрошено'],
    memo: ['Memo', 'Memo', 'Заметка'],
    signer: ['Signer', 'Firmante', 'Подписал'],
    messages: ['Messages', 'Mensajes', 'Сообщения'],
    events: ['Events', 'Eventos', 'События'],
    raw: ['Raw JSON', 'JSON original', 'Исходный JSON'],
    error: ['Error', 'Error', 'Ошибка'],
    prev: ['Previous', 'Anterior', 'Назад'],
    next: ['Next', 'Siguiente', 'Вперёд'],
    newer: ['Newer', 'Más recientes', 'Новее'],
    older: ['Older', 'Más antiguos', 'Старше'],
    chain: ['Chain ID', 'ID de la red', 'ID сети'],
    app_hash: ['App hash', 'App hash', 'Хеш состояния'],
    no_txs: ['No transactions in this block.', 'No hay transacciones en este bloque.', 'В этом блоке нет транзакций.'],
    nothing: ['Nothing here yet.', 'Aún no hay nada.', 'Пока пусто.'],
    account: ['Account', 'Cuenta', 'Счёт'],
    address: ['Address', 'Dirección', 'Адрес'],
    balances: ['Balances', 'Saldos', 'Баланс'],
    no_balance: ['No tokens on this address.', 'Esta dirección no tiene tokens.', 'На этом адресе нет токенов.'],
    delegations: ['Staking', 'Staking', 'Делегирование'],
    rewards: ['Pending rewards', 'Recompensas pendientes', 'Невыплаченные награды'],
    module_acc: ['Module account', 'Cuenta de módulo', 'Счёт модуля'],
    is_validator: ['This account runs a validator', 'Esta cuenta opera un validador', 'Этот счёт управляет валидатором'],
    history: ['History', 'Historial', 'История'],
    merchant: ['Merchant', 'Comercio', 'Продавец'],
    merchant_stats: ['x402 sales', 'Ventas x402', 'Продажи x402'],
    received: ['Received', 'Recibido', 'Получено'],
    fees_paid: ['Network fees', 'Comisiones de red', 'Комиссии сети'],
    created_tokens: ['Tokens created', 'Tokens creados', 'Созданные токены'],
    moniker: ['Validator', 'Validador', 'Валидатор'],
    power: ['Voting power', 'Poder de voto', 'Вес голоса'],
    commission: ['Commission', 'Comisión', 'Комиссия'],
    uptime: ['Uptime', 'Disponibilidad', 'Аптайм'],
    license: ['License', 'Licencia', 'Лицензия'],
    licensed: ['Licensed', 'Con licencia', 'Есть лицензия'],
    no_license: ['No license', 'Sin licencia', 'Нет лицензии'],
    bonded_st: ['Active', 'Activo', 'Активен'],
    unbonding_st: ['Leaving', 'Saliendo', 'Выходит'],
    unbonded_st: ['Inactive', 'Inactivo', 'Неактивен'],
    jailed: ['Jailed', 'Encarcelado', 'В тюрьме'],
    operator: ['Operator', 'Operador', 'Оператор'],
    owner_acc: ['Owner account', 'Cuenta del dueño', 'Счёт владельца'],
    website: ['Website', 'Sitio web', 'Сайт'],
    details: ['Details', 'Detalles', 'Описание'],
    self_stake: ['Stake', 'Stake', 'Залог'],
    delegators: ['Delegators', 'Delegadores', 'Делегаторы'],
    vals_note: ['Kaptra has no mining. Blocks are made by licensed validators who stake KPTR (proof of stake with a license).', 'Kaptra no tiene minería. Los bloques los producen validadores con licencia que hacen stake de KPTR (prueba de participación con licencia).', 'В Kaptra нет майнинга. Блоки создают валидаторы с лицензией, внёсшие залог в KPTR (доля владения с лицензией).'],
    symbol: ['Token', 'Token', 'Токен'],
    name: ['Name', 'Nombre', 'Название'],
    total_supply: ['Supply', 'Oferta', 'Выпуск'],
    max_supply: ['Max supply', 'Oferta máxima', 'Максимум'],
    creator: ['Creator', 'Creador', 'Создатель'],
    admin: ['Admin', 'Admin', 'Админ'],
    locked: ['Supply frozen', 'Emisión congelada', 'Выпуск заморожен'],
    kaptra_review: ['Kaptra review', 'Revisión de Kaptra', 'Проверка Kaptra'],
    rv_official: ['✓ official Kaptra', '✓ oficial de Kaptra', '✓ официальный Kaptra'],
    rv_verified: ['✓ verified by Kaptra', '✓ verificado por Kaptra', '✓ проверен Kaptra'],
    rv_blocked: ['hidden: breaks the rules', 'oculto: incumple las reglas', 'скрыт: нарушает правила'],
    rv_unverified: ['not verified', 'no verificado', 'не проверен'],
    mintable: ['Can mint more', 'Se puede emitir más', 'Можно выпускать ещё'],
    renounced: ['Admin renounced', 'Admin renunciado', 'Админ отказался от прав'],
    decimals: ['Decimals', 'Decimales', 'Знаков после запятой'],
    denom: ['Denom', 'Denom', 'Деном'],
    holders: ['Top holders', 'Principales tenedores', 'Крупнейшие держатели'],
    share: ['Share', 'Parte', 'Доля'],
    native: ['Native coin', 'Moneda nativa', 'Основная монета'],
    test_usdc: ['Test USDC (testnet only)', 'USDC de prueba (solo testnet)', 'Тестовый USDC (только тестнет)'],
    description: ['Description', 'Descripción', 'Описание'],
    pool: ['Pool', 'Pool', 'Пул'],
    pair: ['Pair', 'Par', 'Пара'],
    reserves: ['Reserves', 'Reservas', 'Резервы'],
    price: ['Price', 'Precio', 'Цена'],
    shares: ['LP shares', 'Participaciones LP', 'Доли LP'],
    swap_fee: ['Swap fee', 'Comisión de intercambio', 'Комиссия обмена'],
    swaps: ['Recent swaps', 'Intercambios recientes', 'Последние обмены'],
    pools_note: ['Pools of the built-in exchange (x·y = k). Trade at', 'Pools del exchange integrado (x·y = k). Opera en', 'Пулы встроенной биржи (x·y = k). Торговать на'],
    launches: ['Launches', 'Lanzamientos', 'Запуски'],
    progress: ['Progress', 'Progreso', 'Прогресс'],
    mcap: ['Market cap', 'Capitalización', 'Капитализация'],
    graduated: ['On the exchange', 'En el exchange', 'На бирже'],
    on_curve: ['On the curve', 'En la curva', 'На кривой'],
    trades: ['Trades', 'Operaciones', 'Сделок'],
    lp_fees: ['Fees collected', 'Comisiones cobradas', 'Собрано комиссий'],
    lp_note: ['Tokens launched on a bonding curve; when the curve sells out the token moves to an exchange pool.', 'Tokens lanzados en una curva de precios; cuando la curva se agota, el token pasa a un pool del exchange.', 'Токены, запущенные на кривой цены; когда кривая распродана, токен переходит в пул биржи.'],
    x402_note: ['Payments for AI services and APIs over HTTP 402. Every invoice is paid once, on chain; the network keeps a fee of', 'Pagos por servicios de IA y APIs con HTTP 402. Cada factura se paga una vez, en la cadena; la red cobra una comisión de', 'Платежи за ИИ-сервисы и API по протоколу HTTP 402. Каждый счёт оплачивается один раз, в блокчейне; сеть берёт комиссию'],
    invoice: ['Invoice', 'Factura', 'Счёт-фактура'],
    payer: ['Payer', 'Pagador', 'Плательщик'],
    agent: ['AI agent', 'Agente IA', 'ИИ-агент'],
    amount: ['Amount', 'Monto', 'Сумма'],
    total_payments: ['Payments', 'Pagos', 'Платежей'],
    ad_sponsored: ['Sponsored', 'Patrocinado', 'Реклама'],
    ad_house: ['Kaptra', 'Kaptra', 'Kaptra'],
    ad_house_t: ['A Kaptra project', 'Un proyecto de Kaptra', 'Проект Kaptra'],
    ad_paid_t: ['Paid ad. The advertiser passed a Kaptra check; this is not investment advice.', 'Anuncio pagado. El anunciante pasó la verificación de Kaptra; no es consejo de inversión.', 'Платная реклама. Рекламодатель прошёл проверку Kaptra; это не инвестиционный совет.'],
    ad_slot: ['Ad', 'Anuncio', 'Реклама'],
    merchant_ph: ['Merchant address kptr1…', 'Dirección del comercio kptr1…', 'Адрес продавца kptr1…'],
    open: ['Open', 'Abrir', 'Открыть'],
    not_found: ['Not found', 'No encontrado', 'Не найдено'],
    not_found_q: ['Nothing matches', 'Nada coincide con', 'Ничего не найдено по запросу'],
    search_help: ['Search by block number, transaction hash (64 hex characters), address kptr1… or kptrvaloper…, or token ticker.', 'Busca por número de bloque, hash de transacción (64 caracteres hex), dirección kptr1… o kptrvaloper…, o ticker del token.', 'Ищите по номеру блока, хешу транзакции (64 шестнадцатеричных символа), адресу kptr1… или kptrvaloper…, или тикеру токена.'],
    node_down: ['The network node did not answer. Try again in a minute.', 'El nodo de la red no respondió. Inténtalo en un minuto.', 'Узел сети не ответил. Попробуйте через минуту.'],
    loading: ['Loading…', 'Cargando…', 'Загрузка…'],
    copy: ['Copy', 'Copiar', 'Копировать'],
    copied: ['Copied', 'Copiado', 'Скопировано'],
    live: ['Live', 'En vivo', 'В реальном времени'],
    testnet_note: ['Test network: coins have no value.', 'Red de prueba: las monedas no tienen valor.', 'Тестовая сеть: монеты ничего не стоят.'],
    api: ['API', 'API', 'API'],
    site: ['Kaptra website', 'Sitio de Kaptra', 'Сайт Kaptra'],
    more: ['Show more', 'Mostrar más', 'Показать ещё'],
    sent: ['Sent', 'Enviado', 'Отправлено'],
    in_: ['In', 'Entrada', 'Отдали'],
    out_: ['Out', 'Salida', 'Получили'],
    from: ['From', 'De', 'От'],
    to: ['To', 'A', 'Кому'],
    burn_ratio: ['Fees burned', 'Comisiones quemadas', 'Сжигается комиссий'],
    supply_cap: ['Capped supply', 'Oferta limitada', 'Ограниченный выпуск'],
  };
  const t = k => (T[k] ? T[k][LI] || T[k][0] : k);

  // names of message types, by the last part of the type URL
  const MSG = {
    MsgSend: ['Send', 'Envío', 'Перевод'], MsgMultiSend: ['Multi-send', 'Envío múltiple', 'Мультиперевод'],
    MsgDelegate: ['Delegate', 'Delegar', 'Делегирование'], MsgUndelegate: ['Undelegate', 'Retirar delegación', 'Отзыв делегирования'],
    MsgBeginRedelegate: ['Redelegate', 'Redelegar', 'Переделегирование'], MsgCreateValidator: ['Create validator', 'Crear validador', 'Создание валидатора'],
    MsgEditValidator: ['Edit validator', 'Editar validador', 'Изменение валидатора'], MsgWithdrawDelegatorReward: ['Claim rewards', 'Cobrar recompensas', 'Получение наград'],
    MsgWithdrawValidatorCommission: ['Claim commission', 'Cobrar comisión', 'Получение комиссии'], MsgVote: ['Vote', 'Votar', 'Голос'],
    MsgSubmitProposal: ['Proposal', 'Propuesta', 'Предложение'], MsgDeposit: ['Deposit', 'Depósito', 'Депозит'], MsgUnjail: ['Unjail', 'Salir de la cárcel', 'Выход из тюрьмы'],
    MsgTransfer: ['IBC transfer', 'Transferencia IBC', 'Перевод IBC'], MsgExec: ['Exec', 'Ejecutar', 'Выполнение'],
    MsgCreateToken: ['Create token', 'Crear token', 'Создание токена'], MsgMint: ['Mint', 'Emitir', 'Выпуск'], MsgBurn: ['Burn', 'Quemar', 'Сжигание'],
    MsgSetMetadata: ['Token info', 'Info del token', 'Данные токена'], MsgDisableMinting: ['Freeze supply', 'Congelar emisión', 'Заморозка выпуска'],
    MsgChangeAdmin: ['Change admin', 'Cambiar admin', 'Смена админа'], MsgRenounceAdmin: ['Renounce admin', 'Renunciar admin', 'Отказ от админа'],
    MsgCreatePool: ['Create pool', 'Crear pool', 'Создание пула'], MsgAddLiquidity: ['Add liquidity', 'Añadir liquidez', 'Добавление ликвидности'],
    MsgRemoveLiquidity: ['Remove liquidity', 'Retirar liquidez', 'Вывод ликвидности'], MsgSwapExactIn: ['Swap', 'Intercambio', 'Обмен'],
    MsgLaunch: ['Launch token', 'Lanzar token', 'Запуск токена'], MsgBuy: ['Buy', 'Compra', 'Покупка'], MsgSell: ['Sell', 'Venta', 'Продажа'],
    MsgPayInvoice: ['x402 payment', 'Pago x402', 'Платёж x402'], MsgAgentPay: ['x402 payment by agent', 'Pago x402 por agente', 'Платёж x402 агентом'],
    MsgGrantAgent: ['Grant AI agent', 'Autorizar agente IA', 'Доступ ИИ-агенту'], MsgRevokeAgent: ['Revoke AI agent', 'Revocar agente IA', 'Отзыв ИИ-агента'],
    MsgAllowValidator: ['License validator', 'Licenciar validador', 'Лицензия валидатору'], MsgRevokeValidator: ['Revoke license', 'Revocar licencia', 'Отзыв лицензии'],
  };
  const msgName = type => {
    const short = String(type || '').split('.').pop();
    if (MSG[short]) return MSG[short][LI];
    return short.replace(/^Msg/, '').replace(/([a-z])([A-Z])/g, '$1 $2') || '?';
  };

  // ---------------------------------------------------------------- helpers
  const $ = s => document.querySelector(s);
  const esc = v => String(v ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
  const NF = new Intl.NumberFormat(LOCALE);
  const num = n => NF.format(n);
  const short = (s, a = 8, b = 6) => (s && s.length > a + b + 1 ? `${s.slice(0, a)}…${s.slice(-b)}` : s || '');
  const enc = encodeURIComponent;

  async function getJSON(url, ms = 12000) {
    const ctl = new AbortController();
    const timer = setTimeout(() => ctl.abort(), ms);
    try {
      const r = await fetch(url, { signal: ctl.signal });
      const j = await r.json().catch(() => null);
      if (!r.ok) { const e = new Error((j && (j.message || j.error)) || `HTTP ${r.status}`); e.status = r.status; throw e; }
      return j;
    } finally { clearTimeout(timer); }
  }
  const rest = (path, params) => getJSON(C.rest + path + (params ? '?' + new URLSearchParams(params) : ''));
  const rpc = async (method, params) => {
    const j = await getJSON(C.rpc + '/' + method + (params ? '?' + new URLSearchParams(params) : ''));
    if (j.error) throw new Error(j.error.data || j.error.message);
    return j.result;
  };

  // ---------- tiny protobuf (only strings, varints and nested messages are needed)
  const te = new TextEncoder(), td = new TextDecoder();
  const pbEnc = fields => { // [[no, 'str'|'int', value]]
    const out = [];
    const varint = n => { n = BigInt(n); while (n > 127n) { out.push(Number(n & 127n) | 128); n >>= 7n; } out.push(Number(n)); };
    for (const [no, kind, v] of fields) {
      if (v === undefined || v === null || v === '' || v === 0) continue;
      if (kind === 'int') { varint(no << 3); varint(v); } else { const b = te.encode(v); varint((no << 3) | 2); varint(b.length); out.push(...b); }
    }
    return new Uint8Array(out);
  };
  const pbDec = buf => {
    const f = {}; let i = 0;
    const varint = () => { let r = 0n, s = 0n, b; do { b = buf[i++]; r |= BigInt(b & 127) << s; s += 7n; } while (b & 128); return r; };
    while (i < buf.length) {
      const key = Number(varint()), no = key >> 3, wt = key & 7;
      let v;
      if (wt === 0) v = varint();
      else if (wt === 2) { const n = Number(varint()); v = buf.subarray(i, i + n); i += n; }
      else if (wt === 1) { i += 8; continue; } else if (wt === 5) { i += 4; continue; } else break;
      (f[no] = f[no] || []).push(v);
    }
    return f;
  };
  const pS = (f, no) => (f[no] ? td.decode(f[no][0]) : '');
  const pI = (f, no) => (f[no] ? f[no][0].toString() : '0');
  const pCoins = (f, no) => (f[no] || []).map(b => { const c = pbDec(b); return { denom: pS(c, 1), amount: pS(c, 2) }; });
  const hex = u8 => [...u8].map(b => b.toString(16).padStart(2, '0')).join('');
  async function abci(path, fields = []) {
    const data = pbEnc(fields);
    const p = { path: JSON.stringify(path) };
    if (data.length) p.data = '0x' + hex(data);
    const r = await rpc('abci_query', p);
    if (r.response.code) throw new Error(r.response.log || 'query failed');
    return pbDec(b64(r.response.value || ''));
  }
  function b64(s) { const bin = atob(s); const u = new Uint8Array(bin.length); for (let i = 0; i < bin.length; i++) u[i] = bin.charCodeAt(i); return u; }
  async function sha256(u8) { return new Uint8Array(await crypto.subtle.digest('SHA-256', u8)); }

  // ---------- bech32 (addresses: account kptr1, operator kptrvaloper1, consensus kptrvalcons1)
  const CS = 'qpzry9x8gf2tvdw0s3jn54khce6mua7l';
  const polymod = v => { const G = [0x3b6a57b2, 0x26508e6d, 0x1ea119fa, 0x3d4233dd, 0x2a1462b3]; let c = 1; for (const x of v) { const b = c >> 25; c = ((c & 0x1ffffff) << 5) ^ x; for (let i = 0; i < 5; i++) if ((b >> i) & 1) c ^= G[i]; } return c; };
  const hrpX = h => [...[...h].map(c => c.charCodeAt(0) >> 5), 0, ...[...h].map(c => c.charCodeAt(0) & 31)];
  const conv = (data, from, to, pad) => { let acc = 0, bits = 0; const out = [], max = (1 << to) - 1; for (const v of data) { acc = (acc << from) | v; bits += from; while (bits >= to) { bits -= to; out.push((acc >> bits) & max); } } if (pad && bits) out.push((acc << (to - bits)) & max); return out; };
  const bechEnc = (hrp, bytes) => { const d = conv(bytes, 8, 5, true); const pm = polymod([...hrpX(hrp), ...d, 0, 0, 0, 0, 0, 0]) ^ 1; const ck = [0, 1, 2, 3, 4, 5].map(i => (pm >> (5 * (5 - i))) & 31); return hrp + '1' + [...d, ...ck].map(x => CS[x]).join(''); };
  const bechDec = s => { s = s.toLowerCase(); const p = s.lastIndexOf('1'); if (p < 1) return null; const hrp = s.slice(0, p); const d = [...s.slice(p + 1)].map(c => CS.indexOf(c)); if (d.some(x => x < 0) || d.length < 7) return null; if (polymod([...hrpX(hrp), ...d]) !== 1) return null; return { hrp, bytes: conv(d.slice(0, -6), 5, 8, false) }; };
  const reprefix = (addr, hrp) => { const d = bechDec(addr); return d ? bechEnc(hrp, d.bytes) : ''; };

  // ---------------------------------------------------------------- tokens and amounts
  const META = {
    ukptr: { sym: 'KPTR', dec: 6, name: 'Kaptra' },
    uusdc: { sym: 'USDC', dec: 6, name: 'USD Coin (test)' },
  };
  let TOKENS = [];
  // verified and blocked tokens on Kaptra's sites (review service, deploy/server-review.sh)
  let REVIEW = { tokens: new Map(), blocked: new Set() };
  const reviewState = d => d === 'ukptr' ? 'official' : REVIEW.blocked.has(d) ? 'blocked' : (REVIEW.tokens.get(d) || {}).status || 'unverified';
  const reviewBadge = d => { const s = reviewState(d); return `<span class="badge ${s === 'blocked' ? 'bad' : s === 'unverified' ? '' : 'ok'}">${t('rv_' + s)}</span>`; };
  async function loadTokens() {
    const rv = fetch(C.review.replace(/\/$/, '') + '/api/review/tokens', { signal: AbortSignal.timeout(4000) }).then(r => r.json()).then(j => {
      REVIEW = { tokens: new Map((j.tokens || []).map(x => [x.denom, x])), blocked: new Set(j.blocked || []) };
    }).catch(() => {});
    await rv;
    try {
      const j = await rest('/kaptra/tokenfactory/v1/tokens', { 'pagination.limit': 500 });
      TOKENS = j.tokens || [];
      for (const tk of TOKENS) META[tk.info.denom] = { sym: tk.symbol, dec: tk.decimals, name: tk.name };
    } catch (e) { /* older nodes: fall back to raw denoms */ }
  }
  const meta = d => META[d] || { sym: d.startsWith('ibc/') ? 'IBC/' + d.slice(4, 10) : d.startsWith('factory/') ? '…/' + d.split('/').pop() + ' (base units)' : d, dec: 0, name: d }; // an unregistered factory coin never looks like USDC or KPTR
  function units(amount, dec, maxFrac) {
    let a; try { a = BigInt(String(amount).split('.')[0]); } catch (e) { return esc(amount); }
    const neg = a < 0n; if (neg) a = -a;
    const base = 10n ** BigInt(dec);
    const int = a / base; let frac = dec ? (a % base).toString().padStart(dec, '0') : '';
    const keep = maxFrac ?? (int >= 1000n ? 2 : int >= 1n ? 4 : 6);
    frac = frac.slice(0, keep).replace(/0+$/, '');
    return (neg ? '-' : '') + NF.format(int) + (frac ? (LOCALE === 'en-US' ? '.' : ',') + frac : '');
  }
  const tokenHref = d => '/token/' + enc(d);
  const coin = (amount, denom, link = true) => {
    const m = meta(denom);
    const s = `<b class="num">${units(amount, m.dec)}</b> `;
    return s + (link ? `<a href="${tokenHref(denom)}">${esc(m.sym)}</a>` : esc(m.sym));
  };
  const coins = list => (list && list.length ? list.map(c => coin(c.amount, c.denom)).join(', ') : '0');
  const parseCoins = s => String(s || '').split(',').map(x => x.trim().match(/^(\d+)(.+)$/)).filter(Boolean).map(m => ({ amount: m[1], denom: m[2] }));

  // ---------------------------------------------------------------- validators (names for proposers)
  let VALS = null; // {list, byCons: hexAddr -> v, byOper}
  async function loadVals(force) {
    if (VALS && !force) return VALS;
    const j = await rest('/cosmos/staking/v1beta1/validators', { 'pagination.limit': 300 });
    const byCons = {}, byOper = {};
    for (const v of j.validators) {
      byOper[v.operator_address] = v;
      try {
        const h = (await sha256(b64(v.consensus_pubkey.key))).subarray(0, 20);
        v.consHex = hex(h).toUpperCase();
        v.valcons = bechEnc(PREFIX + 'valcons', [...h]);
        byCons[v.consHex] = v;
      } catch (e) { /* non-ed25519 keys are not expected */ }
    }
    VALS = { list: j.validators, byCons, byOper };
    return VALS;
  }
  const valLink = v => (v ? `<a href="/validator/${esc(v.operator_address)}">${esc(v.description.moniker || short(v.operator_address))}</a>` : '—');
  const proposer = hexAddr => (VALS && VALS.byCons[hexAddr] ? valLink(VALS.byCons[hexAddr]) : `<span class="mono">${esc(short(hexAddr, 6, 4))}</span>`);

  // ---------------------------------------------------------------- links and bits
  const MODULES = {};
  const addr = (a, len) => {
    if (!a) return '—';
    if (a.startsWith(PREFIX + 'valoper')) { const v = VALS && VALS.byOper[a]; return `<a class="mono" href="/validator/${esc(a)}">${v ? esc(v.description.moniker) : esc(short(a, 14, 6))}</a>`; }
    const label = MODULES[a] ? `<span class="tag">${esc(MODULES[a])}</span> ` : '';
    return `${label}<a class="mono" href="/account/${esc(a)}" title="${esc(a)}">${len === 0 ? esc(a) : esc(short(a, len || 10, 6))}</a>`;
  };
  const txLink = (h, len) => `<a class="mono" href="/tx/${esc(h)}">${len === 0 ? esc(h) : esc(short(h, len || 8, 6))}</a>`;
  const blockLink = h => `<a class="mono" href="/block/${esc(h)}">${num(h)}</a>`;
  const RTF = new Intl.RelativeTimeFormat(LOCALE, { numeric: 'auto', style: 'short' });
  function ago(ts) {
    const d = (Date.now() - new Date(ts).getTime()) / 1000;
    if (!isFinite(d)) return '';
    if (d < 60) return RTF.format(-Math.max(1, Math.round(d)), 'second');
    if (d < 3600) return RTF.format(-Math.round(d / 60), 'minute');
    if (d < 86400) return RTF.format(-Math.round(d / 3600), 'hour');
    return RTF.format(-Math.round(d / 86400), 'day');
  }
  const when = ts => `<time datetime="${esc(ts)}" title="${esc(new Date(ts).toLocaleString(LOCALE))}">${esc(ago(ts))}</time>`;
  const fullTime = ts => `${esc(new Date(ts).toLocaleString(LOCALE))} <span class="muted">(${esc(ago(ts))})</span>`;
  const copyBtn = v => `<button type="button" class="copy" data-copy="${esc(v)}" title="${t('copy')}" aria-label="${t('copy')}">⧉</button>`;
  const okBadge = code => (Number(code) === 0 ? `<span class="badge ok">${t('success')}</span>` : `<span class="badge bad">${t('failed')}</span>`);
  const dl = rows => `<dl class="kv">${rows.filter(Boolean).map(([k, v]) => `<dt>${k}</dt><dd>${v}</dd>`).join('')}</dl>`;
  const table = (head, rows, empty) => rows.length
    ? `<div class="tw"><table><thead><tr>${head.map(h => `<th>${h}</th>`).join('')}</tr></thead><tbody>${rows.map(r => `<tr>${r.map(c => `<td>${c}</td>`).join('')}</tr>`).join('')}</tbody></table></div>`
    : `<p class="empty">${empty || t('nothing')}</p>`;
  const card = (title, body, extra = '') => `<section class="card">${title ? `<div class="card-h"><h2>${title}</h2>${extra}</div>` : ''}${body}</section>`;
  const tiles = list => `<div class="tiles">${list.map(([k, v, s]) => `<div class="tile"><span>${k}</span><b>${v}</b>${s ? `<small>${s}</small>` : ''}</div>`).join('')}</div>`;
  const errBox = e => `<div class="note bad">${t('node_down')}<br><small class="mono">${esc(e && e.message || e)}</small></div>`;

  // ---------------------------------------------------------------- transactions
  // first address-looking value of a message: the signer for every module here
  const signerOf = m => { for (const k of ['sender', 'from_address', 'delegator_address', 'creator', 'buyer', 'seller', 'payer', 'owner', 'agent', 'authority', 'voter', 'proposer', 'validator_address', 'admin']) if (m && typeof m[k] === 'string' && m[k]) return m[k]; for (const v of Object.values(m || {})) if (typeof v === 'string' && v.startsWith(PREFIX + '1')) return v; return ''; };
  const msgTypes = msgs => { const names = (msgs || []).map(m => msgName(m['@type'])); const first = names[0] || '—'; return names.length > 1 ? `${esc(first)} <span class="muted">+${names.length - 1}</span>` : esc(first); };
  const txFee = r => { const f = r.tx && r.tx.auth_info && r.tx.auth_info.fee; return f ? coins(f.amount) : '—'; };
  const txRow = r => [txLink(r.txhash), `<span class="pill">${msgTypes(r.tx && r.tx.body.messages)}</span>`, addr(signerOf(r.tx && r.tx.body.messages[0])), blockLink(r.height), when(r.timestamp), okBadge(r.code)];
  const txHead = () => [t('hash'), t('type'), t('signer'), t('block'), t('time'), t('status')];
  // Newest transactions without a full-index scan. A range query like
  // tx.height>0 makes the node read every transaction ever indexed (14 s at
  // height 65k, and growing), so instead walk the recent block headers (20 per
  // call, cheap) and fetch only blocks that hold transactions, by exact height.
  // Cost depends on how many transactions are shown, not on the chain height.
  async function recentTxs(limit, below) {
    let top = below ? below - 1 : Number((await rpc('status')).sync_info.latest_block_height);
    const found = []; let n = 0, calls = 0;
    while (n < limit && top > 0 && calls < 40) {
      const batch = [];
      for (let i = 0; i < 4 && top > 0; i++) { const min = Math.max(1, top - 19); batch.push(rpc('blockchain', { minHeight: min, maxHeight: top })); top = min - 1; }
      calls += batch.length;
      for (const r of await Promise.all(batch)) for (const m of r.block_metas || []) { const k = Number(m.num_txs); if (k > 0) found.push([Number(m.header.height), k]); }
      found.sort((a, b) => b[0] - a[0]);
      n = 0; for (const [, k] of found) { if (n >= limit) break; n += k; }
    }
    const take = []; n = 0;
    for (const [h, k] of found) { if (n >= limit) break; take.push(h); n += k; }
    const lists = await Promise.all(take.map(h => rest('/cosmos/tx/v1beta1/txs', { query: `tx.height=${h}`, limit: 100 }).then(j => (j.tx_responses || []).reverse())));
    // `next`: older pages continue below this height (1 = nothing older)
    return { list: lists.flat(), next: n >= limit ? take[take.length - 1] : top + 1 };
  }
  // An address query makes the node load every match before sorting, so a busy
  // address (the market bot has 20k+ txs) takes seconds. Look at the last 2000
  // blocks first; only quiet addresses, where that is not enough, go to the
  // full history, and for them the full query is fast.
  async function addrTxs(query, limit, height) {
    if (height > 2000) {
      const r = await searchTxs(`${query} AND tx.height>${height - 2000}`, 1, limit);
      if (r.list.length >= limit) return r;
    }
    return searchTxs(query, 1, limit);
  }
  async function searchTxs(query, page = 1, limit = 20) {
    const j = await rest('/cosmos/tx/v1beta1/txs', { query, order_by: 'ORDER_BY_DESC', page, limit });
    return { list: j.tx_responses || [], total: Number(j.total || (j.pagination && j.pagination.total) || 0) };
  }

  // shows any message as key/value rows; addresses, coins and denoms become links
  function value(k, v) {
    if (v === null || v === undefined || v === '') return '<span class="muted">—</span>';
    if (Array.isArray(v)) {
      if (!v.length) return '<span class="muted">—</span>';
      if (v.every(x => x && typeof x === 'object' && 'denom' in x && 'amount' in x)) return coins(v);
      if (v.every(x => typeof x !== 'object')) return v.map(x => value(k, x)).join(', ');
      return v.map(x => `<div class="sub">${value(k, x)}</div>`).join('');
    }
    if (typeof v === 'object') {
      if ('denom' in v && 'amount' in v && Object.keys(v).length === 2) return coin(v.amount, v.denom);
      if (v['@type'] && v.key) return `<span class="mono small">${esc(v['@type'].split('.').slice(-2).join('.'))} ${esc(short(v.key, 10, 6))}</span>`;
      return dl(Object.entries(v).filter(([kk]) => kk !== '@type').map(([kk, vv]) => [esc(kk), value(kk, vv)]));
    }
    const s = String(v);
    if (s.startsWith(PREFIX + 'valoper1') || s.startsWith(PREFIX + '1')) return addr(s, 0);
    if (/denom/.test(k) && (META[s] || s.startsWith('factory/') || s === 'ukptr')) return `<a href="${tokenHref(s)}">${esc(meta(s).sym)}</a> <span class="muted mono small">${esc(short(s, 18, 8))}</span>`;
    if (/(^|_)(amount|tokens|shares)($|_)/.test(k) && /^\d+$/.test(s) && s.length > 6) return `<span class="num">${num(BigInt(s))}</span>`;
    return `<span class="${/^[0-9A-F]{64}$/i.test(s) ? 'mono' : ''}">${esc(s)}</span>`;
  }
  const msgCard = (m, i) => `<div class="msg"><div class="msg-h"><span class="pill">${esc(msgName(m['@type']))}</span><span class="mono muted small">#${i} ${esc(m['@type'])}</span></div>${dl(Object.entries(m).filter(([k]) => k !== '@type').map(([k, v]) => [esc(k), value(k, v)]))}</div>`;

  // ---------------------------------------------------------------- pages
  const view = $('#view');
  let seq = 0, timer = 0;
  // auto refresh of the open page; a hidden tab asks nothing, and gets fresh data when it is shown again
  let liveFn = null;
  const live = (fn, ms) => { clearInterval(timer); liveFn = fn; timer = setInterval(() => { if (!document.hidden) fn(); }, ms); };
  document.addEventListener('visibilitychange', () => { if (!document.hidden && liveFn) liveFn(); });
  const setTitle = s => { document.title = (s ? s + ' · ' : '') + 'Kaptra Explorer'; };

  // the payments counter searches the whole event index: once a minute is plenty
  let paid = null, paidAt = 0;
  function paidCount() {
    if (paid && Date.now() - paidAt < 60000) return paid;
    paidAt = Date.now();
    return (paid = searchTxs("invoice_paid.merchant EXISTS", 1, 1).catch(() => { paidAt = 0; return { total: 0 }; }));
  }

  async function pageHome(my) {
    setTitle('');
    const draw = async () => {
      const [st, chainRes, txs, emis, pay] = await Promise.all([
        rpc('status'), rpc('blockchain'), recentTxs(10).catch(() => ({ list: [] })),
        abci('/kaptra.emission.v1.Query/Status').catch(() => null),
        paidCount(),
        loadVals().catch(() => null),
      ]);
      if (my !== seq) return;
      const metas = chainRes.block_metas || [];
      const h = Number(st.sync_info.latest_block_height);
      let bt = '—';
      if (metas.length > 1) {
        const a = new Date(metas[0].header.time), b = new Date(metas[metas.length - 1].header.time);
        bt = ((a - b) / 1000 / (metas.length - 1)).toFixed(1) + ' s';
      }
      const active = VALS ? VALS.list.filter(v => v.status === 'BOND_STATUS_BONDED') : [];
      const bondedU = active.reduce((s, v) => s + BigInt(v.tokens), 0n);
      const T1 = [
        [t('height'), num(h), `<span class="dot"></span>${t('live')}`],
        [t('block_time'), bt, ''],
        [t('active_vals'), num(active.length), `<a href="/validators">${t('validators')} →</a>`],
        [t('bonded'), units(bondedU, 6, 0), ''],
      ];
      if (emis) {
        T1.push([t('supply'), units(pS(emis, 2), 6, 0), `${t('of_max')} ${units(pS(emis, 1), 6, 0)} · ${t('supply_cap')}`]);
        T1.push([t('burned'), units(pS(emis, 4), 6, 2), `${t('reward')}: ${units(pS(emis, 7), 6)} KPTR`]);
      }
      T1.push([t('tokens'), num(TOKENS.length + 2), `<a href="/tokens">${t('tokens')} →</a>`]);
      T1.push([t('payments'), num(pay.total || 0), `<a href="/x402">x402 →</a>`]);
      const blocks = metas.slice(0, 10).map(m => [blockLink(m.header.height), proposer(m.header.proposer_address), num(Number(m.num_txs)), when(m.header.time)]);
      view.innerHTML = `
        ${tiles(T1)}
        <div class="two">
          ${card(t('latest_blocks'), table([t('block'), t('proposer'), t('n_txs'), t('time')], blocks), `<a href="/blocks">${t('all')} →</a>`)}
          ${card(t('latest_txs'), table([t('hash'), t('type'), t('block'), t('time')], txs.list.map(r => [txLink(r.txhash), `<span class="pill">${msgTypes(r.tx && r.tx.body.messages)}</span>`, blockLink(r.height), when(r.timestamp)])), `<a href="/txs">${t('all')} →</a>`)}
        </div>`;
    };
    await draw();
    live(() => draw().catch(() => {}), 6000);
  }

  async function pageBlocks(my, q) {
    setTitle(t('blocks'));
    const draw = async () => {
      const st = await rpc('status');
      const top = Number(st.sync_info.latest_block_height);
      const max = Math.min(top, Number(q.get('before')) || top);
      const min = Math.max(1, max - 19);
      const [r] = await Promise.all([rpc('blockchain', { minHeight: min, maxHeight: max }), loadVals().catch(() => null)]);
      if (my !== seq) return;
      const rows = (r.block_metas || []).map(m => [blockLink(m.header.height), `<span class="mono">${short(m.block_id.hash, 10, 6)}</span>`, proposer(m.header.proposer_address), num(Number(m.num_txs)), when(m.header.time)]);
      const nav = `<div class="pager">${max < top ? `<a class="btn" href="/blocks${max + 20 >= top ? '' : '?before=' + (max + 20)}">← ${t('newer')}</a>` : ''}${min > 1 ? `<a class="btn" href="/blocks?before=${min - 1}">${t('older')} →</a>` : ''}</div>`;
      view.innerHTML = card(t('blocks'), table([t('block'), t('hash'), t('proposer'), t('n_txs'), t('time')], rows) + nav);
      return max === top;
    };
    if (await draw()) live(() => draw().catch(() => {}), 6000);
  }

  async function pageBlock(my, h) {
    setTitle(`${t('block')} ${h}`);
    const [b, res] = await Promise.all([rpc('block', { height: h }), rpc('block_results', { height: h }).catch(() => null), loadVals().catch(() => null)]);
    if (my !== seq) return;
    const hd = b.block.header, raw = b.block.data.txs || [];
    const hashes = await Promise.all(raw.map(async x => hex(await sha256(b64(x))).toUpperCase()));
    let decoded = [];
    if (raw.length) { try { decoded = (await rest(`/cosmos/tx/v1beta1/txs/block/${h}`)).txs || []; } catch (e) { /* hashes still work */ } }
    if (my !== seq) return;
    const results = (res && res.txs_results) || [];
    const rows = hashes.map((x, i) => [txLink(x, 12), `<span class="pill">${msgTypes(decoded[i] && decoded[i].body.messages)}</span>`, addr(signerOf(decoded[i] && decoded[i].body.messages[0])), results[i] ? `<span class="num">${num(Number(results[i].gas_used))}</span>` : '—', results[i] ? okBadge(results[i].code) : '—']);
    const n = Number(h);
    view.innerHTML = `
      <div class="page-h"><h1>${t('block')} <span class="num">#${num(n)}</span></h1>
        <div class="pager">${n > 1 ? `<a class="btn" href="/block/${n - 1}">← ${t('prev')}</a>` : ''}<a class="btn" href="/block/${n + 1}">${t('next')} →</a></div></div>
      ${card('', dl([
        [t('hash'), `<span class="mono">${esc(b.block_id.hash)}</span> ${copyBtn(b.block_id.hash)}`],
        [t('time'), fullTime(hd.time)],
        [t('proposer'), proposer(hd.proposer_address)],
        [t('txs'), num(raw.length)],
        [t('chain'), esc(hd.chain_id)],
        [t('app_hash'), `<span class="mono small">${esc(hd.app_hash)}</span>`],
      ]))}
      ${card(t('txs'), table([t('hash'), t('type'), t('signer'), 'Gas', t('status')], rows, t('no_txs')))}`;
  }

  async function pageTxs(my, q) {
    setTitle(t('txs'));
    const below = Math.max(0, Number(q.get('before')) || 0);
    const [r] = await Promise.all([recentTxs(25, below), loadVals().catch(() => null)]);
    if (my !== seq) return;
    const nav = `<div class="pager">${below ? `<a class="btn" href="/txs">← ${t('newer')}</a>` : ''}${r.next > 1 ? `<a class="btn" href="/txs?before=${r.next}">${t('older')} →</a>` : ''}</div>`;
    view.innerHTML = card(t('txs'), table(txHead(), r.list.map(txRow)) + nav);
  }

  async function pageTx(my, hash) {
    setTitle(`${t('tx')} ${short(hash, 6, 4)}`);
    const [j] = await Promise.all([rest('/cosmos/tx/v1beta1/txs/' + hash), loadVals().catch(() => null)]);
    if (my !== seq) return;
    const r = j.tx_response, tx = j.tx || r.tx;
    const msgs = tx.body.messages || [];
    const evs = (r.events || []).filter(e => !['tx', 'coin_spent', 'coin_received'].includes(e.type) || e.attributes.some(a => a.key === 'msg_index'));
    view.innerHTML = `
      <div class="page-h"><h1>${t('tx')}</h1></div>
      ${card('', dl([
        [t('hash'), `<span class="mono">${esc(r.txhash)}</span> ${copyBtn(r.txhash)}`],
        [t('status'), okBadge(r.code) + (r.code ? `<pre class="log">${esc(r.raw_log)}</pre>` : '')],
        [t('block'), blockLink(r.height)],
        [t('time'), fullTime(r.timestamp)],
        [t('signer'), addr(signerOf(msgs[0]), 0)],
        [t('fee'), txFee({ tx })],
        [t('gas'), `<span class="num">${num(Number(r.gas_used))} / ${num(Number(r.gas_wanted))}</span>`],
        tx.body.memo ? [t('memo'), esc(tx.body.memo)] : null,
      ]))}
      ${card(`${t('messages')} <span class="muted">${msgs.length}</span>`, msgs.map(msgCard).join(''))}
      <details class="card"><summary><h2>${t('events')} <span class="muted">${evs.length}</span></h2></summary>
        ${evs.map(e => `<div class="ev"><b>${esc(e.type)}</b>${dl(e.attributes.filter(a => a.key !== 'msg_index').map(a => [esc(a.key), /amount|fee$/.test(a.key) && /^\d+[a-z]/.test(a.value) ? coins(parseCoins(a.value)) : value(a.key, a.value)]))}</div>`).join('')}
      </details>
      <details class="card"><summary><h2>${t('raw')}</h2></summary><pre class="json">${esc(JSON.stringify(j, null, 2))}</pre></details>`;
  }

  async function pageAccount(my, a, q) {
    setTitle(`${t('account')} ${short(a, 8, 4)}`);
    // only a real account address: the hrp part of a bech32 string is not checked by
    // bechDec and the address is printed into the page
    if (!new RegExp('^' + PREFIX + '1[' + CS + ']{38,90}$').test(a) || !bechDec(a)) throw Object.assign(new Error(t('not_found')), { status: 404 });
    const lim = Math.max(1, Math.min(200, Math.floor(Number(q.get('n'))) || 20));
    const tip = rpc('status').then(r => Number(r.sync_info.latest_block_height)).catch(() => 0);
    const [bal, dels, rew, acc, sent, recv, ms] = await Promise.all([
      rest('/cosmos/bank/v1beta1/balances/' + a, { 'pagination.limit': 200 }),
      rest('/cosmos/staking/v1beta1/delegations/' + a).catch(() => ({ delegation_responses: [] })),
      rest(`/cosmos/distribution/v1beta1/delegators/${a}/rewards`).catch(() => null),
      rest('/cosmos/auth/v1beta1/accounts/' + a).catch(() => null),
      tip.then(h => addrTxs(`message.sender='${a}'`, lim, h)).catch(() => ({ list: [], total: 0 })),
      tip.then(h => addrTxs(`transfer.recipient='${a}'`, lim, h)).catch(() => ({ list: [], total: 0 })),
      abci('/kaptra.payments.v1.Query/MerchantStats', [[1, 'str', a]]).catch(() => null),
      loadVals().catch(() => null),
    ]);
    if (my !== seq) return;
    const modName = acc && acc.account && acc.account.name;
    const oper = reprefix(a, PREFIX + 'valoper');
    const isVal = VALS && VALS.byOper[oper];
    const seen = new Set(), hist = [];
    for (const r of [...sent.list, ...recv.list]) if (!seen.has(r.txhash)) { seen.add(r.txhash); hist.push(r); }
    hist.sort((x, y) => Number(y.height) - Number(x.height));
    const histRows = hist.slice(0, lim).map(r => {
      const out = signerOf(r.tx && r.tx.body.messages[0]) === a;
      return [txLink(r.txhash), `<span class="pill">${msgTypes(r.tx && r.tx.body.messages)}</span>`, out ? `<span class="badge out">${t('out_')}</span>` : `<span class="badge in">${t('in_')}</span>`, blockLink(r.height), when(r.timestamp), okBadge(r.code)];
    });
    const more = (sent.total > lim || recv.total > lim) ? `<div class="pager"><a class="btn" href="/account/${esc(a)}?n=${lim * 2}">${t('more')}</a></div>` : '';
    const delRows = (dels.delegation_responses || []).map(d => [valLink(VALS && VALS.byOper[d.delegation.validator_address]) , coin(d.balance.amount, d.balance.denom)]);
    const rewards = rew && rew.total && rew.total.length ? rew.total.map(c => coin(c.amount.split('.')[0], c.denom)).join(', ') : '';
    const mine = TOKENS.filter(tk => tk.info.creator === a);
    let msBox = '';
    const st = ms && ms[1] ? pbDec(ms[1][0]) : null;
    if (st && st[2]) {
      msBox = card(t('merchant_stats'), dl([
        [t('total_payments'), num(BigInt(pI(st, 2)))],
        [t('received'), coins(pCoins(st, 3))],
        [t('fees_paid'), coins(pCoins(st, 4))],
      ]) + `<p><a href="/x402?merchant=${a}">${t('x402')} →</a></p>`);
    }
    view.innerHTML = `
      <div class="page-h"><h1>${t('account')} ${modName ? `<span class="tag">${esc(modName)}</span>` : ''}</h1></div>
      ${card('', dl([
        [t('address'), `<span class="mono">${esc(a)}</span> ${copyBtn(a)}`],
        modName ? [t('module_acc'), esc(modName)] : null,
        isVal ? [t('is_validator'), valLink(isVal)] : null,
        rewards ? [t('rewards'), rewards] : null,
      ]))}
      <div class="two">
        ${card(t('balances'), table([t('symbol'), t('amount')], (bal.balances || []).map(c => [`<a href="${tokenHref(c.denom)}">${esc(meta(c.denom).sym)}</a>`, `<span class="num">${units(c.amount, meta(c.denom).dec, meta(c.denom).dec)}</span>`]), t('no_balance')))}
        ${delRows.length ? card(t('delegations'), table([t('moniker'), t('amount')], delRows)) : mine.length ? '' : '<div></div>'}
        ${mine.length ? card(t('created_tokens'), table([t('symbol'), t('total_supply')], mine.map(tk => [`<a href="${tokenHref(tk.info.denom)}">${esc(tk.symbol)}</a> <span class="muted">${esc(tk.name)}</span>`, coin(tk.supply, tk.info.denom, false)]))) : ''}
      </div>
      ${msBox}
      ${card(t('history'), table([t('hash'), t('type'), '', t('block'), t('time'), t('status')], histRows) + more)}`;
  }

  async function valExtras() {
    const [perm, sign, sp] = await Promise.all([
      abci('/kaptra.permissions.v1.Query/AllowedValidators').catch(() => null),
      rest('/cosmos/slashing/v1beta1/signing_infos', { 'pagination.limit': 300 }).catch(() => null),
      rest('/cosmos/slashing/v1beta1/params').catch(() => null),
    ]);
    const lic = {};
    for (const b of (perm && perm[1]) || []) { const f = pbDec(b); lic[pS(f, 1)] = pS(f, 2); }
    const miss = {};
    for (const s of (sign && sign.info) || []) miss[s.address] = Number(s.missed_blocks_counter || 0);
    const win = Number(sp && sp.params && sp.params.signed_blocks_window) || 0;
    return { lic, miss, win };
  }
  const statusBadge = v => v.jailed ? `<span class="badge bad">${t('jailed')}</span>` : v.status === 'BOND_STATUS_BONDED' ? `<span class="badge ok">${t('bonded_st')}</span>` : v.status === 'BOND_STATUS_UNBONDING' ? `<span class="badge warn">${t('unbonding_st')}</span>` : `<span class="badge">${t('unbonded_st')}</span>`;
  const pct = x => (x * 100).toLocaleString(LOCALE, { maximumFractionDigits: 2 }) + '%';
  const uptime = (v, ex) => (ex.win && v.valcons && v.valcons in ex.miss ? pct(1 - ex.miss[v.valcons] / ex.win) : '—');

  async function pageValidators(my) {
    setTitle(t('validators'));
    const [V, ex] = await Promise.all([loadVals(true), valExtras()]);
    if (my !== seq) return;
    const list = [...V.list].sort((a, b) => (b.status === 'BOND_STATUS_BONDED') - (a.status === 'BOND_STATUS_BONDED') || Number(BigInt(b.tokens) - BigInt(a.tokens) > 0n) - Number(BigInt(b.tokens) - BigInt(a.tokens) < 0n));
    const total = list.filter(v => v.status === 'BOND_STATUS_BONDED').reduce((s, v) => s + Number(v.tokens), 0) || 1;
    const rows = list.map((v, i) => {
      const acct = reprefix(v.operator_address, PREFIX);
      const share = v.status === 'BOND_STATUS_BONDED' ? Number(v.tokens) / total : 0;
      return [String(i + 1), valLink(v), `<span class="num">${units(v.tokens, 6, 0)}</span> <span class="muted">${share ? pct(share) : ''}</span><div class="bar"><i style="width:${(share * 100).toFixed(2)}%"></i></div>`, pct(Number(v.commission.commission_rates.rate)), uptime(v, ex), acct in ex.lic ? `<span class="badge cyan" title="${esc(ex.lic[acct])}">${t('licensed')}</span>` : `<span class="badge">${t('no_license')}</span>`, statusBadge(v)];
    });
    view.innerHTML = `<div class="page-h"><h1>${t('validators')}</h1></div><p class="lead">${t('vals_note')}</p>` +
      card('', table(['#', t('moniker'), t('power'), t('commission'), t('uptime'), t('license'), t('status')], rows));
  }

  async function pageValidator(my, op) {
    const [V, ex, dels] = await Promise.all([loadVals(true), valExtras(), rest(`/cosmos/staking/v1beta1/validators/${op}/delegations`, { 'pagination.limit': 100, 'pagination.count_total': true }).catch(() => null)]);
    if (my !== seq) return;
    const v = V.byOper[op];
    if (!v) throw Object.assign(new Error(t('not_found')), { status: 404 });
    setTitle(v.description.moniker);
    const acct = reprefix(op, PREFIX);
    const d = v.description;
    const delRows = ((dels && dels.delegation_responses) || []).sort((a, b) => Number(b.balance.amount) - Number(a.balance.amount)).map(x => [addr(x.delegation.delegator_address), coin(x.balance.amount, x.balance.denom)]);
    view.innerHTML = `
      <div class="page-h"><h1>${esc(d.moniker)} ${statusBadge(v)}</h1></div>
      ${card('', dl([
        [t('operator'), `<span class="mono">${esc(op)}</span> ${copyBtn(op)}`],
        [t('owner_acc'), addr(acct, 0)],
        [t('license'), acct in ex.lic ? `<span class="badge cyan">${t('licensed')}</span> ${esc(ex.lic[acct])}` : `<span class="badge">${t('no_license')}</span>`],
        [t('self_stake'), coin(v.tokens, 'ukptr')],
        [t('commission'), `${pct(Number(v.commission.commission_rates.rate))} <span class="muted">(max ${pct(Number(v.commission.commission_rates.max_rate))})</span>`],
        [t('uptime'), uptime(v, ex)],
        ['Consensus', `<span class="mono small">${esc(v.valcons || '')}</span>`],
        d.website ? [t('website'), /^https?:\/\//.test(d.website) ? `<a href="${esc(d.website)}" rel="nofollow noopener" target="_blank">${esc(d.website)}</a>` : esc(d.website)] : null,
        d.details ? [t('details'), esc(d.details)] : null,
      ]))}
      ${card(`${t('delegators')} <span class="muted">${num(Number((dels && dels.pagination && dels.pagination.total) || delRows.length))}</span>`, table([t('address'), t('amount')], delRows))}`;
  }

  async function pageTokens(my) {
    setTitle(t('tokens'));
    const [sup] = await Promise.all([rest('/cosmos/bank/v1beta1/supply', { 'pagination.limit': 1000 }), loadTokens()]);
    if (my !== seq) return;
    const S = Object.fromEntries((sup.supply || []).map(c => [c.denom, c.amount]));
    const rows = [
      [`<a href="${tokenHref('ukptr')}">KPTR</a>`, 'Kaptra', `<span class="num">${units(S.ukptr || 0, 6, 0)}</span>`, '1,000,000,000'.replace(/,/g, LOCALE === 'en-US' ? ',' : '.'), `<span class="badge cyan">${t('native')}</span>`, reviewBadge('ukptr')],
      [`<a href="${tokenHref('uusdc')}">USDC</a>`, 'USD Coin', `<span class="num">${units(S.uusdc || 0, 6, 0)}</span>`, '—', `<span class="badge warn">${t('test_usdc')}</span>`, ''],
      ...TOKENS.sort((a, b) => Number(b.info.created_height) - Number(a.info.created_height)).map(tk => [
        `<a href="${tokenHref(tk.info.denom)}">${esc(tk.symbol)}</a>`, esc(tk.name), `<span class="num">${units(tk.supply, tk.decimals, 0)}</span>`,
        tk.info.max_supply && tk.info.max_supply !== '0' ? units(tk.info.max_supply, tk.decimals, 0) : '∞',
        (tk.supply_locked ? `<span class="badge">${t('locked')}</span> ` : '') + addr(tk.info.creator), reviewBadge(tk.info.denom)]),
    ];
    view.innerHTML = `<div class="page-h"><h1>${t('tokens')} <span class="muted">${num(rows.length)}</span></h1></div>` + card('', table([t('symbol'), t('name'), t('total_supply'), t('max_supply'), t('creator'), t('kaptra_review')], rows));
  }

  async function pagesPools() {
    const p = await abci('/kaptra.dex.v1.Query/Pools', [[2, 'int', 500]]);
    return (p[1] || []).map(b => { const f = pbDec(b); return { id: pI(f, 1), a: pS(f, 2), b: pS(f, 3), ra: pS(f, 4), rb: pS(f, 5), shares: pS(f, 6), creator: pS(f, 7) }; });
  }
  const price = (p, inv) => { const ma = meta(p.a), mb = meta(p.b); const x = Number(p.ra) / 10 ** ma.dec, y = Number(p.rb) / 10 ** mb.dec; const r = inv ? x / y : y / x; return isFinite(r) ? r.toLocaleString(LOCALE, { maximumSignificantDigits: 6 }) : '—'; };
  // gogoproto LegacyDec goes over the wire as an integer string scaled by 1e18
  const legacyDec = s => (String(s).includes('.') ? Number(s) : Number(s) / 1e18);
  const pairName = p => `${esc(meta(p.a).sym)} / ${esc(meta(p.b).sym)}`;

  async function pageToken(my, denom) {
    const [sup, owners, pools, lp] = await Promise.all([
      rest('/cosmos/bank/v1beta1/supply/by_denom', { denom }).catch(() => null),
      rest('/cosmos/bank/v1beta1/denom_owners_by_query', { denom, 'pagination.limit': 200 }).catch(() => null),
      pagesPools().catch(() => []),
      denom.startsWith('factory/') ? rest('/kaptra/launchpad/v1/launch', { denom }).catch(() => null) : null,
      TOKENS.length ? null : loadTokens(),
    ]);
    if (my !== seq) return;
    const tk = TOKENS.find(x => x.info.denom === denom);
    const m = meta(denom);
    const supply = (sup && sup.amount && sup.amount.amount) || (tk && tk.supply) || '0';
    if (!tk && !META[denom] && supply === '0') throw Object.assign(new Error(t('not_found')), { status: 404 });
    setTitle(m.sym);
    const list = ((owners && owners.denom_owners) || []).map(o => ({ a: o.address, n: BigInt(o.balance.amount) })).sort((x, y) => (y.n > x.n ? 1 : y.n < x.n ? -1 : 0)).slice(0, 50);
    const sN = Number(supply) || 1;
    const myPools = pools.filter(p => p.a === denom || p.b === denom);
    const L = lp && lp.launch;
    view.innerHTML = `
      <div class="page-h"><h1>${esc(m.sym)} <span class="muted">${esc(tk ? tk.name : m.name)}</span></h1></div>
      ${card('', dl([
        [t('denom'), `<span class="mono">${esc(denom)}</span> ${copyBtn(denom)}`],
        [t('total_supply'), coin(supply, denom, false)],
        tk ? [t('max_supply'), tk.info.max_supply && tk.info.max_supply !== '0' ? coin(tk.info.max_supply, denom, false) : '∞'] : denom === 'ukptr' ? [t('max_supply'), '1,000,000,000 KPTR'] : null,
        [t('decimals'), String(m.dec)],
        tk ? [t('creator'), addr(tk.info.creator, 0)] : null,
        tk ? [t('admin'), tk.admin_renounced ? `<span class="badge">${t('renounced')}</span>` : addr(tk.info.admin, 0)] : null,
        tk ? [t('status'), tk.supply_locked ? `<span class="badge">${t('locked')}</span>` : `<span class="badge warn">${t('mintable')}</span>`] : null,
        tk && tk.description ? [t('description'), esc(tk.description)] : null,
        tk ? [t('kaptra_review'), reviewBadge(denom)] : null,
        denom === 'ukptr' ? [t('status'), `<span class="badge cyan">${t('native')}</span>`] : null,
        denom === 'uusdc' ? [t('status'), `<span class="badge warn">${t('test_usdc')}</span>`] : null,
        L ? [t('launchpad'), `${L.launch.graduated ? `<span class="badge ok">${t('graduated')}</span>` : `<span class="badge warn">${t('on_curve')}</span>`} ${t('progress')} ${pct(Number(lp.progress))} · <a href="/launchpad">${t('launchpad')} →</a>`] : null,
      ]))}
      ${myPools.length ? card(t('pools'), table([t('pool'), t('reserves'), t('price')], myPools.map(p => [`<a href="/pool/${p.id}">#${p.id} ${pairName(p)}</a>`, `${coin(p.ra, p.a)} + ${coin(p.rb, p.b)}`, `1 ${esc(meta(p.a).sym)} = ${price(p)} ${esc(meta(p.b).sym)}`]))) : ''}
      ${card(t('holders'), table(['#', t('address'), t('amount'), t('share')], list.map((o, i) => [String(i + 1), addr(o.a), `<span class="num">${units(o.n, m.dec)}</span>`, pct(Number(o.n) / sN)])))}`;
  }

  async function pagePools(my) {
    setTitle(t('pools'));
    const [pools, params, sw] = await Promise.all([pagesPools(), abci('/kaptra.dex.v1.Query/Params').catch(() => null), searchTxs("message.action='/kaptra.dex.v1.MsgSwapExactIn'", 1, 15).catch(() => ({ list: [] })), TOKENS.length ? null : loadTokens()]);
    if (my !== seq) return;
    const fee = params && params[1] ? legacyDec(pS(pbDec(params[1][0]), 1)) : 0;
    const rows = pools.map(p => [`<a href="/pool/${p.id}">#${p.id}</a>`, `<a href="/pool/${p.id}">${pairName(p)}</a>`, `${coin(p.ra, p.a)}<br>${coin(p.rb, p.b)}`, `1 ${esc(meta(p.a).sym)} = ${price(p)} ${esc(meta(p.b).sym)}`, addr(p.creator)]);
    view.innerHTML = `<div class="page-h"><h1>${t('pools')} <span class="muted">${num(pools.length)}</span></h1></div>
      <p class="lead">${t('pools_note')} <a href="https://dex.kaptra.xyz/">dex.kaptra.xyz</a>.${fee ? ` ${t('swap_fee')}: ${pct(fee)}.` : ''}</p>
      ${card('', table(['ID', t('pair'), t('reserves'), t('price'), t('creator')], rows))}
      ${card(t('swaps'), swapTable(sw.list))}`;
  }
  function swapTable(list) {
    return table([t('hash'), t('in_'), t('out_'), t('signer'), t('time')], list.map(r => {
      const ev = (r.events || []).find(e => e.type === 'swap');
      const at = k => ev && (ev.attributes.find(a => a.key === k) || {}).value;
      return [txLink(r.txhash), coins(parseCoins(at('token_in'))), coins(parseCoins(at('token_out'))), addr(at('sender') || signerOf(r.tx.body.messages[0])), when(r.timestamp)];
    }));
  }

  async function pagePool(my, id) {
    const [pools, sw] = await Promise.all([pagesPools(), searchTxs("message.action='/kaptra.dex.v1.MsgSwapExactIn'", 1, 100).catch(() => ({ list: [] })), TOKENS.length ? null : loadTokens()]);
    if (my !== seq) return;
    const p = pools.find(x => x.id === String(id));
    if (!p) throw Object.assign(new Error(t('not_found')), { status: 404 });
    setTitle(`${t('pool')} #${id}`);
    const mine = sw.list.filter(r => (r.tx.body.messages || []).some(m => (m.routes || []).map(String).includes(String(id)))).slice(0, 25);
    view.innerHTML = `
      <div class="page-h"><h1>${t('pool')} #${esc(id)} <span class="muted">${pairName(p)}</span></h1></div>
      ${card('', dl([
        [t('reserves'), `${coin(p.ra, p.a)} + ${coin(p.rb, p.b)}`],
        [t('price'), `1 ${esc(meta(p.a).sym)} = ${price(p)} ${esc(meta(p.b).sym)}<br>1 ${esc(meta(p.b).sym)} = ${price(p, true)} ${esc(meta(p.a).sym)}`],
        [t('shares'), `<span class="num">${num(BigInt(p.shares || 0))}</span>`],
        [t('creator'), addr(p.creator, 0)],
        [t('pools'), `<a href="https://dex.kaptra.xyz/">dex.kaptra.xyz</a>`],
      ]))}
      ${card(t('swaps'), swapTable(mine))}`;
  }

  async function pageLaunchpad(my) {
    setTitle(t('launchpad'));
    const [L, S] = await Promise.all([rest('/kaptra/launchpad/v1/launches', { 'pagination.limit': 200 }), rest('/kaptra/launchpad/v1/stats').catch(() => null), TOKENS.length ? null : loadTokens()]);
    if (my !== seq) return;
    const list = L.launches || [];
    const rows = list.map(x => [`<a href="${tokenHref(x.launch.denom)}">${esc(x.symbol)}</a> <span class="muted">${esc(x.name)}</span>`,
      `<div class="bar wide"><i style="width:${Math.min(100, Number(x.progress) * 100).toFixed(1)}%"></i></div><small>${pct(Number(x.progress))}</small>`,
      `${Number(x.price).toLocaleString(LOCALE, { maximumSignificantDigits: 4 })} ${esc(meta(x.launch.quote_denom).sym)}`,
      `${Number(x.market_cap).toLocaleString(LOCALE, { maximumFractionDigits: 0 })} ${esc(meta(x.launch.quote_denom).sym)}`,
      num(Number(x.launch.trades)),
      x.launch.graduated ? `<a class="badge ok" href="/pool/${esc(x.launch.pool_id)}">${t('graduated')}</a>` : `<span class="badge warn">${t('on_curve')}</span>`,
      addr(x.launch.creator)]);
    const fees = S && S.fees && S.fees.length ? S.fees.map(f => coin(f.collected, f.denom)).join(', ') : '0';
    view.innerHTML = `<div class="page-h"><h1>${t('launchpad')}</h1></div><p class="lead">${t('lp_note')} <a href="https://launch.kaptra.xyz/">launch.kaptra.xyz</a></p>
      ${S ? tiles([[t('launches'), num(Number(S.launches || 0))], [t('graduated'), num(Number(S.graduated || 0))], [t('lp_fees'), fees], [t('burned'), units(S.kptr_burned || 0, 6, 2)]]) : ''}
      ${card('', table([t('symbol'), t('progress'), t('price'), t('mcap'), t('trades'), t('status'), t('creator')], rows))}`;
  }

  async function pageX402(my, q) {
    setTitle(t('x402'));
    const merchant = (q.get('merchant') || '').trim();
    const page = Math.max(1, Number(q.get('page')) || 1);
    const query = merchant ? `invoice_paid.merchant='${merchant}'` : 'invoice_paid.merchant EXISTS';
    const [r, params, ms] = await Promise.all([
      searchTxs(query, page, 25),
      abci('/kaptra.payments.v1.Query/Params').catch(() => null),
      merchant ? abci('/kaptra.payments.v1.Query/MerchantStats', [[1, 'str', merchant]]).catch(() => null) : null,
      TOKENS.length ? null : loadTokens(),
    ]);
    if (my !== seq) return;
    const bps = params && params[1] ? Number(pI(pbDec(params[1][0]), 1)) : 100;
    const rows = [];
    for (const x of r.list) for (const ev of (x.events || []).filter(e => e.type === 'invoice_paid')) {
      const at = k => (ev.attributes.find(a => a.key === k) || {}).value || '';
      rows.push([txLink(x.txhash), `<span class="mono">${esc(short(at('invoice_id'), 14, 4))}</span>`, addr(at('merchant')), addr(at('payer')), at('agent') ? addr(at('agent')) : '<span class="muted">—</span>', coins(parseCoins(at('amount'))), coins(parseCoins(at('fee'))), when(x.timestamp)]);
    }
    let stats = '';
    if (ms && ms[1]) { const s = pbDec(ms[1][0]); stats = tiles([[t('total_payments'), num(BigInt(pI(s, 2)))], [t('received'), coins(pCoins(s, 3))], [t('fees_paid'), coins(pCoins(s, 4))]]); }
    const pages = Math.ceil(r.total / 25);
    const base = '/x402?' + (merchant ? 'merchant=' + enc(merchant) + '&' : '');
    const nav = `<div class="pager">${page > 1 ? `<a class="btn" href="${base}page=${page - 1}">← ${t('newer')}</a>` : ''}${page < pages ? `<a class="btn" href="${base}page=${page + 1}">${t('older')} →</a>` : ''}</div>`;
    view.innerHTML = `<div class="page-h"><h1>${t('x402')} <span class="muted">${num(r.total)}</span></h1></div>
      <p class="lead">${t('x402_note')} ${pct(bps / 10000)}. <a href="https://pay.kaptra.xyz/">pay.kaptra.xyz</a></p>
      <form class="inline" id="mform"><input name="merchant" value="${esc(merchant)}" placeholder="${t('merchant_ph')}" spellcheck="false"><button>${t('open')}</button></form>
      ${merchant ? `<p>${t('merchant')}: ${addr(merchant, 0)}</p>` : ''}${stats}
      ${card('', table([t('tx'), t('invoice'), t('merchant'), t('payer'), t('agent'), t('amount'), t('fee'), t('time')], rows) + nav)}`;
    $('#mform').addEventListener('submit', e => { e.preventDefault(); const v = e.target.merchant.value.trim(); go('/x402' + (v ? '?merchant=' + enc(v) : '')); });
  }

  function pageNotFound(qs) {
    setTitle(t('not_found'));
    view.innerHTML = card(t('not_found'), `<p>${qs ? `${t('not_found_q')} <b class="mono">${esc(qs)}</b>.` : ''}</p><p class="muted">${t('search_help')}</p>`);
  }

  // ---------------------------------------------------------------- search
  async function search(raw) {
    const s = raw.trim().replace(/^0x/i, '');
    if (!s) return;
    if (/^\d+$/.test(s)) return go('/block/' + s);
    if (/^[0-9a-f]{64}$/i.test(s)) return go('/tx/' + s.toUpperCase());
    const d = bechDec(s);
    if (d && d.hrp === PREFIX + 'valoper') return go('/validator/' + s.toLowerCase());
    if (d && d.hrp === PREFIX + 'valcons') { const V = await loadVals().catch(() => null); const v = V && V.list.find(x => x.valcons === s.toLowerCase()); if (v) return go('/validator/' + v.operator_address); }
    if (d && d.hrp === PREFIX) return go('/account/' + s.toLowerCase());
    if (META[s] || s.startsWith('factory/') || s.startsWith('ibc/')) return go(tokenHref(s));
    if (!TOKENS.length) await loadTokens();
    const up = s.toUpperCase();
    if (up === 'KPTR') return go(tokenHref('ukptr'));
    if (up === 'USDC') return go(tokenHref('uusdc'));
    const tk = TOKENS.find(x => x.symbol.toUpperCase() === up) || TOKENS.find(x => x.name.toUpperCase() === up);
    if (tk) return go(tokenHref(tk.info.denom));
    const V = await loadVals().catch(() => null);
    const v = V && V.list.find(x => x.description.moniker.toLowerCase() === s.toLowerCase());
    if (v) return go('/validator/' + v.operator_address);
    go('/search?q=' + enc(raw.trim()));
  }

  // ---------------------------------------------------------------- ad slots
  // A banner under the header and a line by the search (deploy: review service,
  // admin page tokens.<domain>/admin/ -> Ads). Only a JSON list is fetched;
  // no ad scripts, no cookies, nothing about the visitor leaves the page. Every
  // ad carries a label: "Sponsored" for a paid one, "Kaptra" for our own projects.
  let ADS = [];
  const AD_IMG = C.review.replace(/\/$/, '') + '/api/review/ad-image/';
  function loadAds() {
    fetch(C.review.replace(/\/$/, '') + '/api/review/ads', { signal: AbortSignal.timeout(4000) }).then(r => r.json()).then(j => {
      ADS = (j.ads || []).filter(a => a && /^https:\/\//.test(a.url) && a.text && a.text.en);
      drawAds();
    }).catch(() => {});
  }
  function pickAd(placement) {
    const list = ADS.filter(a => a.placement === placement);
    let r = Math.random() * list.reduce((s, a) => s + (a.weight || 1), 0);
    for (const a of list) { r -= a.weight || 1; if (r < 0) return a; }
    return list[0];
  }
  const adText = (a, k) => (a[k] && (a[k][lang] || a[k].en)) || '';
  function adLink(a) {
    // our own explorer pages open in place, everything else in a new tab, marked sponsored
    let u; try { u = new URL(a.url); } catch (e) { return 'href="#"'; }
    if (u.origin === location.origin) return `href="${esc(u.pathname + u.search)}"`;
    return `href="${esc(u.href)}" target="_blank" rel="${a.kind === 'house' ? 'noopener' : 'sponsored noopener noreferrer'}"`;
  }
  const adLabel = a => `<span class="ad-label${a.kind === 'house' ? ' house' : ''}" title="${esc(t(a.kind === 'house' ? 'ad_house_t' : 'ad_paid_t'))}">${t(a.kind === 'house' ? 'ad_house' : 'ad_sponsored')}</span>`;
  function drawAds() {
    const top = $('#adTop'), side = $('#adSearch');
    const a = pickAd('header');
    if (a) {
      const img = a.image && a.image.startsWith(AD_IMG) ? `<img src="${esc(a.image)}" alt="" loading="lazy" decoding="async">` : '';
      const cta = adText(a, 'cta');
      top.innerHTML = `<a class="ad-box" ${adLink(a)} aria-label="${esc(t('ad_slot') + ': ' + adText(a, 'text'))}">${adLabel(a)}${img}<span class="ad-text">${esc(adText(a, 'text'))}</span>${cta ? `<span class="ad-cta">${esc(cta)} →</span>` : ''}</a>`;
      top.hidden = false;
    } else top.hidden = true;
    const s = pickAd('search');
    if (s) {
      const cta = adText(s, 'cta');
      side.innerHTML = `${adLabel(s)} <a ${adLink(s)}>${esc(adText(s, 'text'))}${cta ? ` <b>${esc(cta)} →</b>` : ''}</a>`;
      side.hidden = false;
    } else side.hidden = true;
  }

  // ---------------------------------------------------------------- router
  const NAV = [['/', 'home'], ['/blocks', 'blocks'], ['/txs', 'txs'], ['/validators', 'validators'], ['/tokens', 'tokens'], ['/pools', 'pools'], ['/launchpad', 'launchpad'], ['/x402', 'x402']];
  function drawNav(path) {
    const sec = '/' + (path.split('/')[1] || '');
    const alias = { '/block': '/blocks', '/tx': '/txs', '/validator': '/validators', '/token': '/tokens', '/pool': '/pools', '/account': '' };
    const cur = alias[sec] ?? sec;
    $('#nav').innerHTML = NAV.map(([h, k]) => `<a href="${h}"${h === cur ? ' aria-current="page"' : ''}>${t(k)}</a>`).join('');
  }
  async function route() {
    const my = ++seq;
    clearInterval(timer); liveFn = null;
    const u = new URL(location.href);
    const path = u.pathname.replace(/\/+$/, '') || '/';
    const q = u.searchParams;
    const parts = path.split('/').filter(Boolean).map(decodeURIComponent);
    drawNav(path);
    if (ADS.length) drawAds(); // a new pick on every page, like a page load
    view.innerHTML = `<div class="loading">${t('loading')}</div>`;
    try {
      const [a, b] = parts;
      if (!a) await pageHome(my);
      else if (a === 'blocks') await pageBlocks(my, q);
      else if (a === 'block' && /^\d+$/.test(b)) await pageBlock(my, b);
      else if (a === 'txs') await pageTxs(my, q);
      else if (a === 'tx' && b) await pageTx(my, b.toUpperCase());
      else if (a === 'account' && b) await pageAccount(my, b, q);
      else if (a === 'address' && b) return go('/account/' + b, true);
      else if (a === 'validators') await pageValidators(my);
      else if (a === 'validator' && b) await pageValidator(my, b);
      else if (a === 'tokens') await pageTokens(my);
      else if (a === 'token' && b) await pageToken(my, parts.slice(1).join('/'));
      else if (a === 'pools') await pagePools(my);
      else if (a === 'pool' && b) await pagePool(my, b);
      else if (a === 'launchpad') await pageLaunchpad(my);
      else if (a === 'x402') await pageX402(my, q);
      else if (a === 'search') pageNotFound(q.get('q'));
      else pageNotFound('');
    } catch (e) {
      if (my !== seq) return;
      if (e.status === 404 || e.status === 400 || /not found/i.test(e.message)) pageNotFound(parts.slice(1).join('/'));
      else view.innerHTML = errBox(e);
    }
  }
  function go(href, replace) {
    if (replace) history.replaceState(null, '', href); else history.pushState(null, '', href);
    route();
    if (!replace) scrollTo(0, 0);
  }

  // ---------------------------------------------------------------- start
  function start() {
    $('#q').placeholder = t('search_ph');
    $('#qbtn').textContent = t('search');
    $('#search').addEventListener('submit', e => { e.preventDefault(); search($('#q').value); $('#q').blur(); });
    document.addEventListener('click', e => {
      const c = e.target.closest('[data-copy]');
      if (c) { navigator.clipboard && navigator.clipboard.writeText(c.dataset.copy); c.textContent = '✓'; c.title = t('copied'); setTimeout(() => { c.textContent = '⧉'; }, 1200); return; }
      const a = e.target.closest('a[href]');
      if (!a || e.defaultPrevented || e.button || e.metaKey || e.ctrlKey || e.shiftKey || a.target) return;
      const h = a.getAttribute('href');
      if (!h.startsWith('/') || h.startsWith('//')) return;
      e.preventDefault();
      go(h);
    });
    addEventListener('popstate', route);
    const home = C.site + (lang === 'en' ? '/' : `/${lang}/`);
    $('#foot').innerHTML = `<span>${esc(C.name)} · <span class="mono">${esc(C.chain)}</span></span><span class="muted">${t('testnet_note')}</span>
      <span><a href="${esc(home)}">${t('site')}</a> · <a href="${esc(C.rpc)}">RPC</a> · <a href="${esc(C.rest)}/cosmos/base/tendermint/v1beta1/node_info">REST</a></span>`;
    // module accounts get a name tag next to their address
    rest('/cosmos/auth/v1beta1/module_accounts').then(j => { for (const a of j.accounts || []) if (a.name && a.base_account) MODULES[a.base_account.address] = a.name; }).catch(() => {});
    loadTokens().finally(route);
    loadAds();
  }
  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', start, { once: true }); else start();
})();
